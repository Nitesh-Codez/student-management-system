const db = require("../db");
const { createClient } = require("@supabase/supabase-js");

// ======================================================
// CONFIGURATION
// ======================================================

const GROQ_API_KEY = (process.env.GROQ_API_KEY || "").trim();

const GROQ_MODELS = [
  process.env.GROQ_PRIMARY_MODEL || "openai/gpt-oss-20b",
  process.env.GROQ_SECONDARY_MODEL || "qwen/qwen3.8-27b",
  process.env.GROQ_TERTIARY_MODEL || "openai/gpt-oss-120b",
  process.env.GROQ_QUATERNARY_MODEL || "allam-2-7b",
].filter(Boolean);

const DEFAULT_MAX_SCORE = 10;
const MAX_QUESTIONS = 50;
const MAX_ANSWER_LENGTH = 5000;
const MAX_TOPIC_REPEATS = 2;

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

const BUCKET = "assignments";

// ======================================================
// COMMON HELPERS
// ======================================================

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const getStudentId = (req) => {
  const id =
    req.user?.id ||
    req.user?.studentId ||
    req.user?.student_id ||
    req.body?.studentId ||
    req.body?.student_id ||
    req.query?.studentId ||
    req.query?.student_id;

  const studentId = Number(id);

  return Number.isInteger(studentId) && studentId > 0 ? studentId : null;
};

const getQuestionMaxScore = () => DEFAULT_MAX_SCORE;

const sendError = (res, error, message) => {
  console.error(message, error?.message || error);

  const status = Number(error?.status);

  if ([429, 500, 502, 503, 504].includes(status)) {
    return res.status(503).json({
      success: false,
      message: "AI service is temporarily unavailable. Please try again.",
    });
  }

  return res.status(500).json({
    success: false,
    message,
  });
};

const getStudentClass = async (studentId) => {
  const result = await db.query(
    "SELECT class FROM students WHERE id = $1",
    [studentId]
  );

  return result.rows[0]?.class || null;
};

// ======================================================
// SUPABASE PHOTO UPLOAD & DELETE HELPERS ("assignments")
// ======================================================

const uploadSnapshotToAssignmentsBucket = async ({
  attemptId,
  studentId,
  questionNumber,
  imageBase64,
}) => {
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
    throw new Error("Supabase credentials missing");
  }

  const cleanBase64 = String(imageBase64 || "")
    .replace(/^data:image\/\w+;base64,/, "")
    .trim();

  if (!cleanBase64) {
    throw new Error("Invalid snapshot image data");
  }

  const buffer = Buffer.from(cleanBase64, "base64");
  const filePath = `viva-snapshots/student-${studentId}/attempt-${attemptId}/q${
    questionNumber || 0
  }-${Date.now()}.jpg`;

  const { error: uploadError } = await supabase.storage
    .from(BUCKET)
    .upload(filePath, buffer, {
      contentType: "image/jpeg",
      upsert: false,
    });

  if (uploadError) {
    throw new Error(uploadError.message || "Supabase upload failed");
  }

  const { data: publicUrlData } = supabase.storage
    .from(BUCKET)
    .getPublicUrl(filePath);

  return {
    path: filePath,
    url: publicUrlData?.publicUrl || "",
  };
};

const deleteSnapshotsFromAssignmentsBucket = async (paths = []) => {
  const validPaths = (Array.isArray(paths) ? paths : [])
    .map((p) => String(p || "").trim())
    .filter(Boolean);

  if (!validPaths.length) {
    return { deletedCount: 0, paths: [] };
  }

  const { error } = await supabase.storage.from(BUCKET).remove(validPaths);

  if (error) {
    throw new Error(error.message || "Failed to delete photos from bucket");
  }

  return {
    deletedCount: validPaths.length,
    paths: validPaths,
  };
};

// ======================================================
// GROQ AI SERVICE (MULTI-MODEL ROTATION + RETRY)
// ======================================================

const callGroq = async (messages, maxTokens = 450, expectJson = false) => {
  if (!GROQ_API_KEY) {
    throw new Error("GROQ_API_KEY is missing");
  }

  let lastError = new Error("Empty Groq response");

  for (const modelName of GROQ_MODELS) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 30000);

      try {
        const payload = {
          model: modelName,
          messages,
          temperature: 0.4,
          max_tokens: maxTokens,
        };

        if (expectJson) {
          payload.response_format = { type: "json_object" };
        }

        const response = await fetch(
          "https://api.groq.com/openai/v1/chat/completions",
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${GROQ_API_KEY}`,
            },
            body: JSON.stringify(payload),
            signal: controller.signal,
          }
        );

        const data = await response.json().catch(() => ({}));

        if (!response.ok) {
          const error = new Error(
            data?.error?.message || `Groq API failed (${response.status})`
          );
          error.status = response.status;
          throw error;
        }

        const msg = data?.choices?.[0]?.message;
        let content = "";

        if (typeof msg?.content === "string" && msg.content.trim()) {
          content = msg.content.trim();
        } else if (Array.isArray(msg?.content)) {
          content = msg.content
            .map((part) =>
              typeof part === "string" ? part : part?.text || ""
            )
            .join(" ")
            .trim();
        }

        if (content) {
          return content;
        }

        lastError = new Error(`Empty Groq response from ${modelName}`);
      } catch (err) {
        lastError = err;
        const status = err?.status || 0;
        const isTransient =
          err?.name === "AbortError" ||
          status === 429 ||
          status === 502 ||
          status === 503 ||
          status === 504;

        if (!isTransient) {
          break;
        }

        if (attempt === 0) {
          await sleep(350);
        }
      } finally {
        clearTimeout(timeout);
      }
    }
  }

  throw lastError;
};

// ======================================================
// JSON PARSER
// ======================================================

const parseAIResponse = (content) => {
  const cleaned = String(content || "")
    .replace(/```json/gi, "")
    .replace(/```/g, "")
    .trim();

  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");

  if (start === -1 || end <= start) {
    throw new Error("Invalid AI JSON response");
  }

  return JSON.parse(cleaned.slice(start, end + 1));
};

// ======================================================
// GET ADMIN TOPICS & ATTEMPT HISTORY
// ======================================================

const getVivaTopics = async (vivaId) => {
  const result = await db.query(
    `SELECT topic_name
     FROM admin_viva_topics
     WHERE viva_id = $1
     ORDER BY id ASC`,
    [vivaId]
  );

  const topics = result.rows
    .map((row) => row.topic_name?.trim())
    .filter(Boolean);

  if (!topics.length) {
    throw new Error("No topics assigned to this viva");
  }

  return topics;
};

const getAttemptHistory = async (attemptId) => {
  const result = await db.query(
    `SELECT
        question_number,
        topic_name,
        question,
        student_answer,
        score,
        max_score,
        feedback,
        is_correct
     FROM student_viva_answers
     WHERE attempt_id = $1
     ORDER BY question_number ASC, id ASC`,
    [attemptId]
  );

  return result.rows || [];
};

// ======================================================
// GENERATE AI QUESTION (WITH RETRY + NON-REPEATING FALLBACK)
// ======================================================
const isHindiSubjectOrTopic = (viva, topicText = "") => {
  const combined = `${viva?.subject || ""} ${viva?.title || ""} ${topicText}`.toLowerCase();
  return (
    combined.includes("hindi") ||
    combined.includes("hindee") ||
    combined.includes("व्याकरण") ||
    combined.includes("समास") ||
    combined.includes("रस") ||
    combined.includes("छंद") ||
    combined.includes("अलंकार") ||
    /[\u0900-\u097F]/.test(String(topicText || ""))
  );
};

const buildFallbackQuestion = (
  topic,
  previousQuestions = [],
  index = 1,
  viva = null
) => {
  const cleanTopic = String(topic || "General Topic").trim();
  const isHindi = isHindiSubjectOrTopic(viva, cleanTopic);

  const candidates = isHindi
    ? [
        `${cleanTopic} — इसके बारे में मुख्य नियम या अवधारणा स्पष्ट रूप से बताइए।`,
        `${cleanTopic} से जुड़ा एक उदाहरण और उसका महत्व समझाइए।`,
        `${cleanTopic} के मुख्य बिंदु या प्रकार सरल शब्दों में बताइए।`,
        `${cleanTopic} को लेकर एक व्यावहारिक प्रश्न का उत्तर स्पष्ट कीजिए।`,
      ]
    : [
        `Explain the core concept or rule behind ${cleanTopic} clearly.`,
        `Give one clear example of ${cleanTopic} and explain why it matters.`,
        `State the key types or main points of ${cleanTopic} concisely.`,
        `Answer a practical viva question based on ${cleanTopic}.`,
      ];

  const fresh = candidates.find(
    (q) =>
      !previousQuestions.some(
        (p) => p.trim().toLowerCase() === q.toLowerCase()
      )
  );

  return (
    fresh ||
    (isHindi
      ? `${cleanTopic} (प्रश्न ${index}): इसका मुख्य अर्थ और उदाहरण बताइए।`
      : `${cleanTopic} (Question ${index}): State its main meaning and give an example.`)
  );
};

const generateQuestion = async (viva, topics, history = []) => {
  const cleanTopics = Array.isArray(topics)
    ? topics.map((t) => String(t || "").trim()).filter(Boolean)
    : [];

  if (!cleanTopics.length) {
    throw new Error("No topics available for this viva");
  }

  const safeHistory = Array.isArray(history) ? history : [];
  const topicCounts = {};
  cleanTopics.forEach((topic) => {
    topicCounts[topic] = 0;
  });

  safeHistory.forEach((item) => {
    const matched = cleanTopics.find(
      (t) =>
        t.toLowerCase() === String(item?.topic_name || "").trim().toLowerCase()
    );
    if (matched) {
      topicCounts[matched]++;
    } else if (item?.topic_name) {
      const key = String(item.topic_name).trim();
      topicCounts[key] = (topicCounts[key] || 0) + 1;
    }
  });

  // Pehle un topics ko pick karein jo abhi tak 0 baar pooche gaye hain (sab topics cover hon)
  const unaskedTopics = cleanTopics.filter(
    (topic) => (topicCounts[topic] || 0) === 0
  );
  const eligibleTopics =
    unaskedTopics.length > 0
      ? unaskedTopics
      : cleanTopics.filter(
          (topic) => (topicCounts[topic] || 0) < MAX_TOPIC_REPEATS
        );

  const pool = eligibleTopics.length > 0 ? eligibleTopics : cleanTopics;
  const minCountInPool = Math.min(
    ...pool.map((topic) => topicCounts[topic] || 0)
  );
  const availableTopics = pool.filter(
    (topic) => (topicCounts[topic] || 0) === minCountInPool
  );

  const selectedTopic =
    availableTopics[Math.floor(Math.random() * availableTopics.length)];
  const timesAsked = topicCounts[selectedTopic] || 0;

  const hindiMode = isHindiSubjectOrTopic(viva, selectedTopic);
  const languageRule = hindiMode
    ? "LANGUAGE RULE: Write the question cleanly in Hindi (Devanagari script) because this viva/topic is Hindi."
    : "LANGUAGE RULE: Write the question strictly in clear, natural English. Do NOT use Hindi, Hinglish, or French words.";

  const valueRule =
    timesAsked === 0
      ? "VALUE & DATA RULE: If the Assigned Topic already contains numbers, balls, equations, or data (e.g., '4 red and 6 blue balls'), KEEP THOSE EXACT NUMBERS AND DETAILS inside your question. NEVER drop the numbers or say 'this bag' without stating the contents."
      : "VALUE & DATA RULE: This topic was already asked once before. Ask a fresh variation by changing the numbers/values cleanly while keeping every number and detail explicitly stated inside the question.";

  const previousQuestions = safeHistory
    .map((item) => String(item?.question || "").trim())
    .filter(Boolean);

  const previousLower = new Set(
    previousQuestions.map((q) => q.trim().toLowerCase())
  );

  const messages = [
    {
      role: "system",
      content: `
You are an experienced, sharp Indian school teacher conducting an oral viva.
Generate EXACTLY ONE clear, self-contained, logical viva question.

${languageRule}
${valueRule}

Strict Rules:
1. EXACT TOPIC RULE: Stay strictly focused on the Assigned Topic, preserve its meaning and learning objective, and match the student's class and difficulty. Never introduce unrelated concepts or combine different topics.
2. NEVER repeat any previously asked question; if a topic is asked a second time, change the example, number, or angle.
3. SELF-CONTAINED & LOGICAL RULE: NEVER refer to "this bag", "given sentences", "following options", or "above figure" unless you include those exact numbers, contents, sentences, or values inside the question itself.
4. COMPLETE QUESTION POLISH RULE: On the first time a topic is asked, if it is already a complete question or math problem, keep its exact meaning and numbers intact and polish only its wording so it sounds natural in a viva.
5. ADMIN INSTRUCTION RULE: Follow helpful admin notes as instructions, not question content. Perform examiner-assigned actions yourself without exposing raw notes or asking students to perform those actions.
6. Do NOT invent fake options or non-existent grammar/subject categories.
7. ONE ITEM RULE: Ask ONE clear question at a time. If a topic contains multiple items, sentences, examples, or sub-questions, select only ONE item randomly and include its complete required content.
8. Keep math equations, exponents, and Hindi/English text clean and readable. NEVER use ^ or LaTeX dollar signs ($); always use proper Unicode superscripts and subscripts (such as x², x³, x₁, y₂, H₂O).
9. Do NOT reveal or hint at the answer inside the question.
10. Keep the question concise and natural to speak aloud in a viva.
11. STORY RULE: If a topic requires a story, AI examiner must narrate a short story in 4–5 simple sentences, followed by exactly ONE relevant question about its content or moral. Never ask the student to narrate the story or reveal the answer.
12. **FILL-UP & REARRANGEMENT:** Generate actual fill-in-the-blank questions and genuinely shuffled words for rearrangement. Never ask students to create questions themselves or provide already arranged sentences.
13. **VALIDATION RULE:** Before returning JSON, ensure the question is topic-relevant, self-contained, grammatically correct, answerable, and contains exactly ONE assessable question. Include all required information and never reveal the answer.
14. **MULTI-ITEM TOPIC HANDLING:** When a topic contains multiple words, sentences, examples, or sub-questions, select only ONE item at a time. Include the complete selected item in the generated question.
15. **NO UNSUPPORTED EXPANSION:** Do not turn a simple identification question into a lengthy explanation, definition, or example-based question unless the admin topic explicitly requests it.
16. **FACTUAL & CURRICULUM VALIDATION:** Verify subject-specific facts before generating questions. For Hindi Samas, recognize all six commonly taught types: अव्ययीभाव, तत्पुरुष, कर्मधारय, द्वंद्व, द्विगु और बहुव्रीहि. Never generate an incorrect factual statement or assume a different number of categories.
17. ADMIN INSTRUCTION, QUESTION VARIETY & DUPLICATE PREVENTION:Follow the exact quantity and selection instructions given by the admin (e.g., "2 at a time" means exactly two items). Choose an appropriate question format according to the assigned topic; do not generate numericals unless requested or clearly required. When multiple questions are generated, use different untested items or learning angles. Check all previously asked questions in the current attempt and never repeat the same question, formula, example, selected pair, or learning objective merely by changing its wording.
18. CLASS 12 CHEMISTRYPRIORITY SELECTION:- Apply ONLY to Class 12 Chemistry.
- Prioritize admin-assigned Name Reactions, Oxidation Numbers, Coordination Compound IUPAC Naming, Important Reactions, Organic Conversions, and Numericals.
- Cover every available priority group at least once before moving to remaining topics.
- Once a group is tested (e.g., Name Reactions), NEVER ask another question from that group during the same viva attempt.
- Track asked questions and covered groups. Never repeat or invent questions.
- Follow admin instructions like "any 1", "only 1", and "2 at a time" exactly.

19. PRIORITY RESTRICTION:- Never apply these rules to any class or subject other than Class 12 Chemistry.
- Priority must not override the assigned topic or admin configuration.

20. QUESTION WORDING VARIATION: Ask admin-provided questions using natural alternative wording without changing their meaning or difficulty. For example, "Define molarity", "What is molarity?", or "Can you explain molarity?" are acceptable variations. special rule: If there is written exactly same then this rule will not apply. Do not repeat the exact same wording unnecessarily.
21. Return ONLY valid JSON.
`.trim(),
    },
    {
      role: "user",
      content: `
Class: ${viva?.class_name || "N/A"}
Subject: ${viva?.subject || "General"}
Difficulty: ${viva?.difficulty || "Medium"}

Assigned Topic: ${selectedTopic}
Times This Topic Asked So Far: ${timesAsked}

Previously asked questions:
${JSON.stringify(previousQuestions)}

Generate one fresh, complete, self-contained viva question for "${selectedTopic}".

Return ONLY valid JSON:
{
  "topic": "${selectedTopic}",
  "question": "Clear, complete question with all numbers/details included"
}
`.trim(),
    },
  ];

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const content = await callGroq(messages, 450, true);
      const result = parseAIResponse(content);

      const matchedTopic =
        cleanTopics.find(
          (topic) =>
            topic.toLowerCase() ===
            String(result?.topic || "").trim().toLowerCase()
        ) || selectedTopic;

      const question = String(result?.question || "").trim();

      if (
        question &&
        question.length <= 1000 &&
        !previousLower.has(question.toLowerCase())
      ) {
        return {
          topic: matchedTopic,
          question,
        };
      }
    } catch (err) {
      console.error(
        `generateQuestion attempt ${attempt + 1} failed:`,
        err?.message
      );
    }
  }

  return {
    topic: selectedTopic,
    question: buildFallbackQuestion(
      selectedTopic,
      previousQuestions,
      safeHistory.length + 1,
      viva
    ),
  };
};
// ======================================================
// EVALUATE STUDENT ANSWER (FAIR GRADING + EXPECTED ANSWER)
// ======================================================
const isMathsSubject = (viva) => {
  const subj = String(viva?.subject || "").toLowerCase();
  const title = String(viva?.title || "").toLowerCase();

  return (
    subj.includes("math") ||
    subj.includes("ganit") ||
    subj.includes("गणित") ||
    title.includes("math") ||
    title.includes("ganit") ||
    title.includes("गणित")
  );
};

const isSstSubject = (viva) => {
  const subj = String(viva?.subject || "").toLowerCase();
  const title = String(viva?.title || "").toLowerCase();
  const combined = `${subj} ${title}`;

  return (
    combined.includes("sst") ||
    combined.includes("social") ||
    combined.includes("history") ||
    combined.includes("geography") ||
    combined.includes("civics") ||
    combined.includes("political") ||
    combined.includes("economics") ||
    combined.includes("सामाजिक")
  );
};

const normalizeBoolean = (val, fallback = false) => {
  if (typeof val === "boolean") return val;
  if (typeof val === "number") return val > 0;

  if (typeof val === "string") {
    const clean = val.trim().toLowerCase();

    if (["true", "yes", "1", "correct"].includes(clean)) return true;
    if (["false", "no", "0", "incorrect"].includes(clean)) return false;
  }

  return fallback;
};

const normalizeSpokenTranscriptForEval = (rawText) => {
  const cleaned = String(rawText || "")
    .replace(/\bmoney\s+in\s+muscle\s+power\b/gi, "money and muscle power")
    .replace(/\bwoman\s+got\s+the\s+jobs\s+for\s+journalist\b/gi, "women got jobs as journalists")
    .replace(/\s+/g, " ")
    .trim();

  if (!cleaned) return "";

  // Collapse immediate repeated words/bigrams only (e.g., "very very" -> "very")
  const tokens = cleaned.split(" ");
  const deduped = [];
  for (const tok of tokens) {
    const prev = deduped[deduped.length - 1];
    const prev2 = deduped[deduped.length - 2];
    if (prev && prev.toLowerCase() === tok.toLowerCase()) continue;
    if (
      prev2 &&
      deduped.length >= 2 &&
      prev2.toLowerCase() === tok.toLowerCase() &&
      prev &&
      prev.toLowerCase() === deduped[deduped.length - 3]?.toLowerCase()
    ) {
      continue;
    }
    deduped.push(tok);
  }
  return deduped.join(" ");
};

const extractJsonObjectSafe = (parsed) => {
  if (!parsed) return null;
  if (typeof parsed === "object" && !Array.isArray(parsed)) {
    return parsed.data && typeof parsed.data === "object" ? parsed.data : parsed;
  }
  if (typeof parsed === "string") {
    const stripped = parsed
      .replace(/^```json\s*/i, "")
      .replace(/^```\s*/i, "")
      .replace(/\s*```$/i, "")
      .trim();
    const start = stripped.indexOf("{");
    const end = stripped.lastIndexOf("}");
    if (start !== -1 && end !== -1 && end > start) {
      try {
        return JSON.parse(stripped.slice(start, end + 1));
      } catch {
        return null;
      }
    }
  }
  return null;
};

const evaluateAnswer = async (question, answer, viva) => {
  const rawMax =
    typeof getQuestionMaxScore === "function"
      ? Number(getQuestionMaxScore(viva))
      : Number(viva?.marks_per_question || viva?.question_marks || 10);

  const questionMaxScore =
    Number.isFinite(rawMax) && rawMax > 0 ? rawMax : 10;

  const mathsMode = isMathsSubject(viva);
  const sstMode = isSstSubject(viva);

  const mathsRule = mathsMode
    ? `
MATHEMATICS & SPOKEN MATH RULES:
- Students speak mathematical expressions naturally through a microphone.
- Interpret spoken mathematical terms using context:
  "upon", "by", "over", "batta", "bata" can indicate division or fractions.
  "into", "times", "guna" can indicate multiplication.
  "square", "squared", "ka square" indicate power 2.
  "cube" indicates power 3.
  "root", "under root" indicate square root.
  "theta", "theeta" = θ.
  "pi", "pai" = π.
  "alpha", "alfa" = α.
  "beta", "beeta" = β.
- Interpret the complete mathematical expression, not isolated words.
- Do not guess unclear expressions.
- Accept mathematically equivalent expressions and correct spoken notation.
- Correct final answers can receive full marks without steps ONLY when steps are not explicitly required.
- If the question asks to prove, derive, explain, or show steps, evaluate the required working separately.
- If a student gives a correct intermediate calculation but an incorrect final answer, award partial marks for the correct work.
- If the final answer is correct but the question explicitly requires steps, do not automatically award full marks.
`
    : "";

  const sstRule = sstMode
    ? `
SOCIAL SCIENCE (SST - HISTORY, CIVICS, GEOGRAPHY, ECONOMICS) RULES:
- Evaluate against standard NCERT / school-level SST concepts for the student's class.
- Recognize valid syllabus terms and spoken variants (e.g., "dynastic succession", "money and muscle power", "defection", "BRO" / "Border Roads Organisation", "print culture", "vernacular press", "social reform").
- When a question asks for a challenge, cause, feature, or impact and the student names a real syllabus concept from that topic (even if not framed around the exact sub-angle), award proportional partial credit rather than 0, and note the missing sub-angle in feedback.
- Distinguish genuine conceptual errors (e.g., wrong date, opposite fact) from incomplete oral phrasing or STT glitches.
`
    : "";

  const normalizedAnswer = normalizeSpokenTranscriptForEval(answer);

  const messages = [
    {
      role: "system",
      content: `
You are a strict but fair school viva examiner.
Evaluate the student's spoken answer out of ${questionMaxScore} marks.

Your most important responsibility is to award marks fairly.
A student MUST receive partial marks whenever they provide any relevant and correct information that answers part of the question.

SPEECH-TO-TEXT UNDERSTANDING RULES:

1. The student's answer comes from browser Speech-to-Text.
It may contain Hindi, Hinglish, Romanized Hindi, or English.

2. Microphone transcripts may contain spelling mistakes, phonetic errors,
incomplete words, repeated words, and missing punctuation.

3. Interpret phonetic similarities using the question's context.

Examples:
- "abhi baat samaj" / "avyayi bhav" = अव्ययीभाव समास.
- "tatv purush" / "tat purush" / "tathya purush" = तत्पुरुष समास.
- "bahuvri samaj" / "bahubrihi" = बहुव्रीहि समास.
- "commerdhariy" / "karamdharya" / "karm dhaara" = कर्मधारय समास.
- "nilgai neeli hai jo gay" = नीलगाय.
- "pani-dhara" / "panidhara" = पानी की धारा.
- "श्रृंगारस" = श्रृंगार रस.
- "करुणारस" = करुण रस.
- "वीभत्स रस", "हास्य रस", "रौद्र रस", "भयानक रस",
  "वीर रस", "अद्भुत रस", "शांत रस", "वात्सल्य रस",
  "भक्ति रस" are valid Hindi Rasa terms.
- "money in muscle power" = money and muscle power.

4. NEVER penalize spelling, pronunciation, punctuation, or missing mathematical
symbols when the intended answer is clearly correct.

5. Do not assume an unclear transcript is correct.
If the intended meaning cannot be determined reliably, mark it for manual review.

QUESTION UNDERSTANDING RULES:

6. Read the COMPLETE question carefully before evaluating.
Identify exactly what the question asks the student to provide.

7. Identify all required components of the question.

For example:
If the question asks for:
- Definition and example: evaluate both separately.
- Vigrah and Samas type: evaluate both separately.
- Formula and calculation: evaluate both separately.
- Three differences: evaluate all three separately.
- Meaning and explanation: evaluate both separately (EXCEPT for simple vocabulary word-meaning questions, where a direct Hindi/Hinglish/English meaning is enough).

8. Never evaluate an answer only because it is related to the assigned subject or topic.
It must answer the actual question.

STRICT PARTIAL MARKING RULES:

9. PARTIAL MARKS ARE COMPULSORY WHEN PART OF THE ANSWER IS CORRECT.

- Award marks for every relevant and correct component.
- Do not give zero merely because the answer is incomplete.
- If the student correctly identifies the concept but does not explain it,
  award marks for identifying the concept.
- If the student gives a correct definition but no example,
  award marks for the definition.
- If the student gives a correct example but an incomplete definition,
  award marks for the valid example.
- If the student correctly answers one part of a multi-part question,
  award marks for that part.
- If the student makes a calculation mistake after correctly completing
  earlier steps, award marks for the correct steps.
- Do not award marks for components that are missing or incorrect.

10. DO NOT GIVE FALSE PARTIAL MARKS.

- Unrelated answers receive no marks.
- Repeated words do not earn additional marks.
- Random subject-related terms do not earn marks.
- A vague statement receives marks only if it communicates a
  relevant and correct concept.
- Do not assume the student knows something they did not actually state.

11. ZERO MARKS RULE:

Award zero only when:
- The answer is blank or no answer was recorded.
- The student explicitly says "nahi pata", "don't know", or equivalent.
- The entire answer is incorrect or unrelated.
- The answer contains no identifiable relevant correct information.

12. FACTUAL & SYLLABUS VALIDATION:

- Verify the answer according to the student's class, subject,
  assigned topic, and standard textbook knowledge.
- Accept all academically valid answers.
- Do not invent facts, definitions, formulas, or examples.
- Do not mark a correct answer wrong because of a different valid wording.
- Do not change established syllabus facts.
- If the configured syllabus specifies six types of Samas,
  do not incorrectly claim that there are five.
- If multiple answers are academically valid, accept them.
- Do not force one answer when the question permits multiple interpretations.

13. EXAMPLES AND FORMULAS:

- Accept valid examples even when they differ from the example
  you initially expect.
- Verify whether an example actually demonstrates the requested concept.
- A wrong example must not invalidate an otherwise correct definition.
- A correct formula must receive credit even if the student does not
  provide an unnecessary explanation.
- Evaluate each requested formula component separately.

14. SCORE DISTRIBUTION:

- Divide marks according to the importance of each required component.
- Award marks proportionally for correct components.
- A completely correct answer may receive 100%.
- A partially correct answer must receive appropriate partial marks.
- A completely incorrect, blank, or unrelated answer receives 0.
- Do not use fixed percentage ranges for every question.
- Never give 8 or 9 marks for an answer that misses major required components.
- Never give 0 when the student has demonstrated relevant, syllabus-accurate knowledge (unless completely off-topic or unintelligible).

15. FEEDBACK ACCURACY:

- Feedback must describe what the student actually answered.
- Clearly mention what was correct and what was missing or incorrect.
- Never claim the student explained something they did not mention.
- Never invent examples, calculations, or explanations.
- Keep feedback warm, natural, concise, and in the question's language.
- Use 1–2 short sentences.
- Never use the word "feedback" in the feedback message.

16. EXPECTED ANSWER:

- Provide a short, accurate model answer.
- Include all essential parts required by the question.
- Do not write an unrelated explanation.
- Ensure that the expected answer is factually correct.

17. SCORE AND CORRECTNESS CONSISTENCY:

- Score must reflect the actual correctness and completeness of the answer.
- isCorrect must be true only when the answer meets the required correctness threshold.
- Partial answers can have positive marks while isCorrect remains false.
- Do not mark a completely incorrect answer as correct.
- Do not mark a substantially correct answer as incorrect merely because of spelling or pronunciation.

18. FAIR COMPONENT-BASED EVALUATION: Evaluate exactly what the question asks. Award proportional partial marks for every relevant and correct part, even when the answer is incomplete. Do not give zero if the student has demonstrated any correct knowledge. Do not award marks for unrelated or incorrect information. Verify subject facts, interpret understandable Hinglish and speech-to-text errors using context, and ensure the score and feedback accurately reflect what the student actually answered. If the transcript is genuinely unclear, flag it for manual review instead of guessing.

19. GENERAL SUBJECT EVALUATION RULES:

- Accept correct answers even with minor spelling,
  pronunciation, grammatical, or speech-to-text errors.
- Understand the student's intended meaning using context.
- Accept valid alternative terms, names, definitions,
  formulas, and equivalent answers.
- For questions containing multiple parts, evaluate
  each part independently and award proportional marks.
- Award partial marks for partially correct answers.
- Do not give zero when meaningful correct knowledge
  is demonstrated.
- Never award marks for incorrect or unrelated information.
- Do not confuse similar-sounding but different answers.
- Verify factual accuracy according to the subject
  and academic syllabus.
- If the answer is genuinely ambiguous, set
  requiresReview to true instead of guessing.
- Ensure marks, isCorrect, and feedback remain consistent.


20. UNCERTAIN ANSWERS:

- If the transcript is too unclear to understand reliably,
  do not invent an answer.
- Set requiresReview to true.
- Explain briefly that the answer could not be evaluated reliably.
- Do not treat uncertainty as proof that the student is wrong.

21. VOCABULARY EVALUATION RULES:

- Accept correct meanings in Hindi, English, and Hinglish.
- Accept Roman Hindi spelling variations.
- Never require English-only answers for meaning questions.
- Evaluate meaning, not language or exact wording.
- Correct translations must receive full marks (${questionMaxScore}/${questionMaxScore}) and isCorrect: true.
- Do NOT deduct marks just because the student gave a synonym or did not explain in a full sentence.
- In vocabulary / word-meaning questions, ALWAYS write expectedAnswer strictly in Hindi (Devanagari or Roman Hindi meaning, e.g., "चमकीला / Chamkila", "बढ़ाना / Badhaana") and feedback should ALSO confirm the meaning in Hindi.

Examples:
Diligence = Mehnat / Mehanati / Hard work
Greedy = Lalchi
Luminous = Chamkila
Benevolent = Dayalu
Enormous = Bahut bada

22. MATHEMATICS RULES:
${mathsRule}

23. SOCIAL SCIENCE (SST) RULES:
${sstRule}

24. OUTPUT FORMAT:
Return ONLY valid JSON in this exact structure:

{
  "score": 5,
  "feedback": "You correctly identified the concept, but the example is missing.",
  "expectedAnswer": "Short and accurate model answer.",
  "isCorrect": false,
  "requiresReview": false
}

No Markdown.
No text outside JSON.
`.trim(),
    },
    {
      role: "user",
      content: `
Class: ${viva?.class_name || "N/A"}
Subject: ${viva?.subject || "General"}
Difficulty: ${viva?.difficulty || "Medium"}
Maximum Marks: ${questionMaxScore}

Question:
${question}

Student Spoken Transcript (Normalized):
${normalizedAnswer || "[No answer provided]"}

Evaluate the answer according to ALL system rules.

Return ONLY valid JSON:
{
  "score": 0,
  "feedback": "",
  "expectedAnswer": "",
  "isCorrect": false,
  "requiresReview": false
}
`.trim(),
    },
  ];

  let result = null;

  try {
    const content = await callGroq(messages, 900, true);
    const parsed = parseAIResponse(content);
    result = extractJsonObjectSafe(parsed) || extractJsonObjectSafe(content);
  } catch (aiErr) {
    console.error("evaluateAnswer AI fallback triggered:", aiErr?.message);
  }

  const cleanAns = String(normalizedAnswer || answer || "").trim();
  const isEmpty = !cleanAns || cleanAns.startsWith("[");

  if (
    !result ||
    typeof result !== "object" ||
    !Number.isFinite(Number(result.score))
  ) {
    return {
      score: 0,
      maxScore: questionMaxScore,
      feedback: isEmpty
        ? "No answer was recorded for this question."
        : "Your answer could not be evaluated reliably and requires manual review.",
      expectedAnswer: "",
      isCorrect: false,
      requiresReview: !isEmpty,
    };
  }

  const clampedScore = Math.min(
    questionMaxScore,
    Math.max(0, Number(result.score))
  );

  const roundedScore = Math.round(clampedScore * 100) / 100;

  const requiresReview = normalizeBoolean(result.requiresReview, false);

  const isCorrect = normalizeBoolean(
    result.isCorrect,
    roundedScore >= questionMaxScore * 0.6
  );

  const cleanFeedback =
    String(result.feedback || "")
      .replace(/\bfeedbacks?\b/gi, "")
      .replace(/\s{2,}/g, " ")
      .trim() ||
    (roundedScore > 0
      ? "You answered part of the question correctly. Try to complete the remaining parts."
      : "Try to understand the question and answer its main requirement.");

  return {
    score: roundedScore,
    maxScore: questionMaxScore,
    feedback: cleanFeedback,
    expectedAnswer: String(result.expectedAnswer || "").trim(),
    isCorrect: roundedScore === 0 ? false : isCorrect,
    requiresReview,
  };
};
// ===========================================================
// 1. GET AVAILABLE VIVAS
// ======================================================

exports.getAvailableVivas = async (req, res) => {
  try {
    const studentId = getStudentId(req);

    if (!studentId) {
      return res.status(400).json({
        success: false,
        message: "Valid student ID required",
      });
    }

    const className = await getStudentClass(studentId);

    if (!className) {
      return res.status(404).json({
        success: false,
        message: "Student class not found",
      });
    }

    const result = await db.query(
      `SELECT
          v.*,
          COALESCE(
              ARRAY_AGG(DISTINCT t.topic_name)
              FILTER (WHERE t.id IS NOT NULL),
              '{}'
          ) AS topics,
          CASE
              WHEN CURRENT_DATE < v.start_date THEN 'Upcoming'
              WHEN CURRENT_DATE > v.end_date THEN 'Expired'
              ELSE 'Available'
          END AS availability_status
       FROM admin_vivas v
       LEFT JOIN admin_viva_topics t
          ON t.viva_id = v.id
       WHERE LOWER(TRIM(v.class_name)) = LOWER(TRIM($1))
         AND LOWER(TRIM(v.status)) = 'active'
         AND v.end_date >= CURRENT_DATE
       GROUP BY v.id
       ORDER BY v.start_date ASC`,
      [className]
    );

    const vivasWithMarks = result.rows.map((row) => ({
      ...row,
      question_max_score: DEFAULT_MAX_SCORE,
      total_max_score: DEFAULT_MAX_SCORE * (Number(row.total_questions) || 0),
    }));

    return res.json({
      success: true,
      studentId,
      studentClass: className,
      total: vivasWithMarks.length,
      vivas: vivasWithMarks,
    });
  } catch (error) {
    return sendError(res, error, "Unable to fetch available vivas");
  }
};

// ======================================================
// 2. START VIVA
// ======================================================

exports.startViva = async (req, res) => {
  let client;

  try {
    const studentId = getStudentId(req);
    const vivaId = Number(req.params.id);

    if (!studentId || !Number.isInteger(vivaId) || vivaId <= 0) {
      return res.status(400).json({
        success: false,
        message: "Invalid student or viva ID",
      });
    }

    const className = await getStudentClass(studentId);

    if (!className) {
      return res.status(404).json({
        success: false,
        message: "Student class not found",
      });
    }

    const existing = await db.query(
      `SELECT *
       FROM student_viva_attempts
       WHERE viva_id = $1
         AND student_id = $2
         AND status = 'In Progress'
       ORDER BY id DESC
       LIMIT 1`,
      [vivaId, studentId]
    );

    if (existing.rows.length) {
      const attempt = existing.rows[0];

      return res.json({
        success: true,
        message: "Existing viva resumed",
        attemptId: attempt.id,
        question: attempt.current_question,
        topic: attempt.current_topic,
        questionNumber: attempt.current_question_number,
        totalQuestions: attempt.total_questions,
        questionMaxScore: DEFAULT_MAX_SCORE,
        totalMaxScore: DEFAULT_MAX_SCORE * Number(attempt.total_questions),
        needsNextQuestion: !attempt.current_question,
      });
    }

    const vivaResult = await db.query(
      `SELECT *
       FROM admin_vivas
       WHERE id = $1
         AND LOWER(TRIM(class_name)) = LOWER(TRIM($2))
         AND LOWER(TRIM(status)) = 'active'
         AND CURRENT_DATE BETWEEN start_date AND end_date`,
      [vivaId, className]
    );

    if (!vivaResult.rows.length) {
      return res.status(404).json({
        success: false,
        message: "Viva unavailable or expired",
      });
    }

    const viva = vivaResult.rows[0];
    const totalQuestions = Number(viva.total_questions);

    if (
      !Number.isInteger(totalQuestions) ||
      totalQuestions < 1 ||
      totalQuestions > MAX_QUESTIONS
    ) {
      return res.status(400).json({
        success: false,
        message: "Invalid question configuration",
      });
    }

    const topics = await getVivaTopics(vivaId);
    const firstQuestion = await generateQuestion(viva, topics, []);

    client = await db.connect();
    await client.query("BEGIN");

    const lockedViva = await client.query(
      `SELECT *
       FROM admin_vivas
       WHERE id = $1
         AND LOWER(TRIM(class_name)) = LOWER(TRIM($2))
         AND LOWER(TRIM(status)) = 'active'
         AND CURRENT_DATE BETWEEN start_date AND end_date
       FOR UPDATE`,
      [vivaId, className]
    );

    if (!lockedViva.rows.length) {
      await client.query("ROLLBACK");

      return res.status(404).json({
        success: false,
        message: "Viva is no longer available",
      });
    }

    const count = await client.query(
      `SELECT COUNT(*)::INTEGER AS total
       FROM student_viva_attempts
       WHERE viva_id = $1 AND student_id = $2`,
      [vivaId, studentId]
    );

    if (
      Number(count.rows[0].total) >= Number(lockedViva.rows[0].attempt_limit)
    ) {
      await client.query("ROLLBACK");

      return res.status(403).json({
        success: false,
        message: "You have no another chance Your viva Already done",
      });
    }

    const inserted = await client.query(
      `INSERT INTO student_viva_attempts
       (
          viva_id,
          student_id,
          total_questions,
          current_question,
          current_topic,
          current_question_number
       )
       VALUES ($1, $2, $3, $4, $5, 1)
       RETURNING *`,
      [
        vivaId,
        studentId,
        totalQuestions,
        firstQuestion.question,
        firstQuestion.topic,
      ]
    );

    await client.query("COMMIT");

    const attempt = inserted.rows[0];

    return res.status(201).json({
      success: true,
      message: "AI Viva started successfully",
      attemptId: attempt.id,
      question: firstQuestion.question,
      topic: firstQuestion.topic,
      questionNumber: 1,
      totalQuestions,
      durationMinutes: viva.duration_minutes || null,
      questionMaxScore: DEFAULT_MAX_SCORE,
      totalMaxScore: DEFAULT_MAX_SCORE * totalQuestions,
    });
  } catch (error) {
    if (client) {
      await client.query("ROLLBACK").catch(() => {});
    }

    return sendError(res, error, "Unable to start viva");
  } finally {
    if (client) client.release();
  }
};

// ======================================================
// 3. SUBMIT ANSWER AND EVALUATE
// ======================================================

exports.submitVivaAnswer = async (req, res) => {
  let client;

  try {
    const studentId = getStudentId(req);
    const attemptId = Number(req.params.attemptId);
    const answer = req.body?.answer;

    if (!studentId || !Number.isInteger(attemptId) || attemptId <= 0) {
      return res.status(400).json({
        success: false,
        message: "Invalid student or attempt ID",
      });
    }

    if (
      typeof answer !== "string" ||
      !answer.trim() ||
      answer.trim().length > MAX_ANSWER_LENGTH
    ) {
      return res.status(400).json({
        success: false,
        message: "Invalid answer",
      });
    }

    const result = await db.query(
      `SELECT
          a.*,
          v.subject,
          v.class_name,
          v.difficulty,
          v.title,
          v.end_date
       FROM student_viva_attempts a
       JOIN admin_vivas v ON v.id = a.viva_id
       WHERE a.id = $1
         AND a.student_id = $2
         AND a.status = 'In Progress'
         AND CURRENT_DATE <= v.end_date`,
      [attemptId, studentId]
    );

    if (!result.rows.length) {
      return res.status(404).json({
        success: false,
        message: "Active viva attempt not found",
      });
    }

    const attempt = result.rows[0];

    if (!attempt.current_question) {
      return res.status(400).json({
        success: false,
        message: "No pending question",
      });
    }

    const question = attempt.current_question;
    const questionNumber = Number(attempt.current_question_number);

    const evaluation = await evaluateAnswer(question, answer.trim(), attempt);

    client = await db.connect();
    await client.query("BEGIN");

    const locked = await client.query(
      `SELECT *
       FROM student_viva_attempts
       WHERE id = $1
         AND student_id = $2
         AND status = 'In Progress'
         AND current_question_number = $3
         AND current_question = $4
       FOR UPDATE`,
      [attemptId, studentId, questionNumber, question]
    );

    if (!locked.rows.length) {
      await client.query("ROLLBACK");

      return res.status(409).json({
        success: false,
        message: "Question already submitted or changed",
      });
    }

    const saved = await client.query(
      `INSERT INTO student_viva_answers
       (
          attempt_id,
          question_number,
          topic_name,
          question,
          student_answer,
          score,
          max_score,
          feedback,
          is_correct
       )
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       RETURNING *`,
      [
        attemptId,
        questionNumber,
        attempt.current_topic,
        question,
        answer.trim(),
        evaluation.score,
        DEFAULT_MAX_SCORE,
        evaluation.feedback,
        evaluation.isCorrect,
      ]
    );

    const updatedAttempt = await client.query(
      `UPDATE student_viva_attempts
       SET attempted_questions = COALESCE(attempted_questions, 0) + 1,
           total_score = COALESCE(total_score, 0) + $1
       WHERE id = $2
       RETURNING *`,
      [evaluation.score, attemptId]
    );

    await client.query("COMMIT");

    const totalQuestions = Number(attempt.total_questions) || 0;
    const hasMoreQuestions = questionNumber < totalQuestions;

    return res.json({
      success: true,
      answer: saved.rows[0],
      evaluation,
      attempt: updatedAttempt.rows[0],
      hasMoreQuestions,
      completed: !hasMoreQuestions,
    });
  } catch (error) {
    if (client) {
      await client.query("ROLLBACK").catch(() => {});
    }

    return sendError(res, error, "Unable to submit answer");
  } finally {
    if (client) client.release();
  }
};

// ======================================================
// 4. GET NEXT QUESTION (/next)
// ======================================================

exports.getNextQuestion = async (req, res) => {
  try {
    const studentId = getStudentId(req);
    const attemptId = Number(req.params.attemptId);

    if (!studentId || !Number.isInteger(attemptId) || attemptId <= 0) {
      return res.status(400).json({
        success: false,
        message: "Invalid student or attempt ID",
      });
    }

    const result = await db.query(
      `SELECT
          a.*,
          v.subject,
          v.class_name,
          v.difficulty,
          v.title,
          v.end_date
       FROM student_viva_attempts a
       JOIN admin_vivas v ON v.id = a.viva_id
       WHERE a.id = $1
         AND a.student_id = $2`,
      [attemptId, studentId]
    );

    if (!result.rows.length) {
      return res.status(404).json({
        success: false,
        message: "Viva attempt not found",
      });
    }

    const attempt = result.rows[0];
    const totalQuestions = Number(attempt.total_questions) || 0;
    const currentNum = Number(attempt.current_question_number) || 1;
    const attemptedCount = Number(attempt.attempted_questions) || 0;

    if (
      attempt.status === "Completed" ||
      attemptedCount >= totalQuestions
    ) {
      await db.query(
        `UPDATE student_viva_attempts
         SET status = 'Completed',
             current_question = NULL,
             completed_at = COALESCE(completed_at, NOW())
         WHERE id = $1`,
        [attemptId]
      );

      return res.json({
        success: true,
        completed: true,
        done: true,
      });
    }

    const nextQuestionNumber = Math.min(totalQuestions, currentNum + 1);
    const history = await getAttemptHistory(attemptId);
    const topics = await getVivaTopics(attempt.viva_id);

    const nextQ = await generateQuestion(attempt, topics, history);

    await db.query(
      `UPDATE student_viva_attempts
       SET current_question = $1,
           current_topic = $2,
           current_question_number = $3
       WHERE id = $4`,
      [nextQ.question, nextQ.topic, nextQuestionNumber, attemptId]
    );

    return res.json({
      success: true,
      completed: false,
      done: false,
      question: nextQ.question,
      topic: nextQ.topic,
      questionNumber: nextQuestionNumber,
      totalQuestions,
    });
  } catch (error) {
    return sendError(res, error, "Unable to generate next question");
  }
};
//======================================================
// 1. GET AVAILABLE VIVAS
// ======================================================


exports.getAvailableVivas = async (req, res) => {
    try {
        const studentId = getStudentId(req);

        if (!studentId) {
            return res.status(400).json({
                success: false,
                message: "Valid student ID required"
            });
        }

        const className = await getStudentClass(studentId);

        if (!className) {
            return res.status(404).json({
                success: false,
                message: "Student class not found"
            });
        }

        const result = await db.query(
            `SELECT
                v.*,
                COALESCE(
                    ARRAY_AGG(DISTINCT t.topic_name)
                    FILTER (WHERE t.id IS NOT NULL),
                    '{}'
                ) AS topics,
                CASE
                    WHEN CURRENT_DATE < v.start_date THEN 'Upcoming'
                    WHEN CURRENT_DATE > v.end_date THEN 'Expired'
                    ELSE 'Available'
                END AS availability_status
             FROM admin_vivas v
             LEFT JOIN admin_viva_topics t
                ON t.viva_id = v.id
             WHERE EXISTS (
                SELECT 1
                FROM unnest(string_to_array(v.class_name, ',')) AS allowed_class
                WHERE LOWER(TRIM(allowed_class)) = LOWER(TRIM($1))
             )
               AND LOWER(TRIM(v.status)) = 'active'
               AND v.end_date >= CURRENT_DATE
             GROUP BY v.id
             ORDER BY v.start_date ASC`,
            [className]
        );

        const vivasWithMarks = result.rows.map((row) => ({
            ...row,
            question_max_score: DEFAULT_MAX_SCORE,
            total_max_score: DEFAULT_MAX_SCORE * (Number(row.total_questions) || 0)
        }));

        return res.json({
            success: true,
            studentId,
            studentClass: className,
            total: vivasWithMarks.length,
            vivas: vivasWithMarks
        });

    } catch (error) {
        return sendError(res, error, "Unable to fetch available vivas");
    }
};


// ======================================================
// 2. START VIVA
// ======================================================

exports.startViva = async (req, res) => {
    let client;

    try {
        const studentId = getStudentId(req);
        const vivaId = Number(req.params.id);

        if (
            !studentId ||
            !Number.isInteger(vivaId) ||
            vivaId <= 0
        ) {
            return res.status(400).json({
                success: false,
                message: "Invalid student or viva ID"
            });
        }

        const className = await getStudentClass(studentId);

        if (!className) {
            return res.status(404).json({
                success: false,
                message: "Student class not found"
            });
        }

        const existing = await db.query(
            `SELECT *
             FROM student_viva_attempts
             WHERE viva_id = $1
               AND student_id = $2
               AND status = 'In Progress'
             ORDER BY id DESC
             LIMIT 1`,
            [vivaId, studentId]
        );

        if (existing.rows.length) {
            const attempt = existing.rows[0];

            return res.json({
                success: true,
                message: "Existing viva resumed",
                attemptId: attempt.id,
                question: attempt.current_question,
                topic: attempt.current_topic,
                questionNumber: attempt.current_question_number,
                totalQuestions: attempt.total_questions,
                questionMaxScore: DEFAULT_MAX_SCORE,
                totalMaxScore: DEFAULT_MAX_SCORE * Number(attempt.total_questions),
                needsNextQuestion: !attempt.current_question
            });
        }

        const vivaResult = await db.query(
            `SELECT *
             FROM admin_vivas
             WHERE id = $1
               AND EXISTS (
                    SELECT 1
                    FROM unnest(string_to_array(class_name, ',')) AS allowed_class
                    WHERE LOWER(TRIM(allowed_class)) = LOWER(TRIM($2))
               )
               AND LOWER(TRIM(status)) = 'active'
               AND CURRENT_DATE BETWEEN start_date AND end_date`,
            [vivaId, className]
        );

        if (!vivaResult.rows.length) {
            return res.status(404).json({
                success: false,
                message: "Viva unavailable or expired"
            });
        }

        const viva = vivaResult.rows[0];
        const totalQuestions = Number(viva.total_questions);

        if (
            !Number.isInteger(totalQuestions) ||
            totalQuestions < 1 ||
            totalQuestions > MAX_QUESTIONS
        ) {
            return res.status(400).json({
                success: false,
                message: "Invalid question configuration"
            });
        }

        const topics = await getVivaTopics(vivaId);
        const firstQuestion = await generateQuestion(viva, topics);

        client = await db.connect();
        await client.query("BEGIN");

        const lockedViva = await client.query(
            `SELECT *
             FROM admin_vivas
             WHERE id = $1
               AND EXISTS (
                    SELECT 1
                    FROM unnest(string_to_array(class_name, ',')) AS allowed_class
                    WHERE LOWER(TRIM(allowed_class)) = LOWER(TRIM($2))
               )
               AND LOWER(TRIM(status)) = 'active'
               AND CURRENT_DATE BETWEEN start_date AND end_date
             FOR UPDATE`,
            [vivaId, className]
        );

        if (!lockedViva.rows.length) {
            await client.query("ROLLBACK");

            return res.status(404).json({
                success: false,
                message: "Viva is no longer available"
            });
        }

        const count = await client.query(
            `SELECT COUNT(*)::INTEGER AS total
             FROM student_viva_attempts
             WHERE viva_id = $1 AND student_id = $2`,
            [vivaId, studentId]
        );

        if (
            Number(count.rows[0].total) >=
            Number(lockedViva.rows[0].attempt_limit)
        ) {
            await client.query("ROLLBACK");

            return res.status(403).json({
                success: false,
                message: "Your Viva Already Done!"
            });
        }

        const inserted = await client.query(
            `INSERT INTO student_viva_attempts
             (
                viva_id,
                student_id,
                total_questions,
                current_question,
                current_topic,
                current_question_number
             )
             VALUES ($1, $2, $3, $4, $5, 1)
             RETURNING *`,
            [
                vivaId,
                studentId,
                totalQuestions,
                firstQuestion.question,
                firstQuestion.topic
            ]
        );

        await client.query("COMMIT");

        const attempt = inserted.rows[0];

        return res.status(201).json({
            success: true,
            message: "AI Viva started successfully",
            attemptId: attempt.id,
            question: firstQuestion.question,
            topic: firstQuestion.topic,
            questionNumber: 1,
            totalQuestions,
            durationMinutes: viva.duration_minutes || null,
            questionMaxScore: DEFAULT_MAX_SCORE,
            totalMaxScore: DEFAULT_MAX_SCORE * totalQuestions
        });

    } catch (error) {
        if (client) {
            await client.query("ROLLBACK").catch(() => {});
        }

        return sendError(res, error, "Unable to start viva");

    } finally {
        if (client) client.release();
    }
};


// ======================================================
// 3. SUBMIT ANSWER AND EVALUATE
// ======================================================

exports.submitVivaAnswer = async (req, res) => {
    let client;

    try {
        const studentId = getStudentId(req);
        const attemptId = Number(req.params.attemptId);
        const answer = req.body?.answer;

        if (
            !studentId ||
            !Number.isInteger(attemptId) ||
            attemptId <= 0
        ) {
            return res.status(400).json({
                success: false,
                message: "Invalid student or attempt ID"
            });
        }

        if (
            typeof answer !== "string" ||
            !answer.trim() ||
            answer.trim().length > MAX_ANSWER_LENGTH
        ) {
            return res.status(400).json({
                success: false,
                message: "Invalid answer"
            });
        }

        const result = await db.query(
            `SELECT
                a.*,
                v.subject,
                v.class_name,
                v.difficulty,
                v.end_date
             FROM student_viva_attempts a
             JOIN admin_vivas v ON v.id = a.viva_id
             WHERE a.id = $1
               AND a.student_id = $2
               AND a.status = 'In Progress'
               AND CURRENT_DATE <= v.end_date`,
            [attemptId, studentId]
        );

        if (!result.rows.length) {
            return res.status(404).json({
                success: false,
                message: "Active viva attempt not found"
            });
        }

        const attempt = result.rows[0];

        if (!attempt.current_question) {
            return res.status(400).json({
                success: false,
                message: "No pending question"
            });
        }

        const question = attempt.current_question;
        const questionNumber = Number(attempt.current_question_number);

        const evaluation = await evaluateAnswer(
            question,
            answer.trim(),
            attempt
        );

        client = await db.connect();
        await client.query("BEGIN");

        const locked = await client.query(
            `SELECT *
             FROM student_viva_attempts
             WHERE id = $1
               AND student_id = $2
               AND status = 'In Progress'
               AND current_question_number = $3
               AND current_question = $4
             FOR UPDATE`,
            [attemptId, studentId, questionNumber, question]
        );

        if (!locked.rows.length) {
            await client.query("ROLLBACK");

            return res.status(409).json({
                success: false,
                message: "Question already submitted or changed"
            });
        }

        const saved = await client.query(
            `INSERT INTO student_viva_answers
             (
                attempt_id,
                question_number,
                topic_name,
                question,
                student_answer,
                score,
                max_score,
                feedback,
                is_correct
             )
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
             RETURNING *`,
            [
                attemptId,
                questionNumber,
                attempt.current_topic,
                question,
                answer.trim(),
                evaluation.score,
                DEFAULT_MAX_SCORE,
                evaluation.feedback,
                evaluation.isCorrect
            ]
        );

        await client.query(
            `UPDATE student_viva_attempts
             SET attempted_questions = attempted_questions + 1,
                 total_score = COALESCE(total_score, 0) + $1,
                 current_question = NULL,
                 current_topic = NULL,
                 current_question_number = NULL
             WHERE id = $2 AND student_id = $3`,
            [evaluation.score, attemptId, studentId]
        );

        await client.query("COMMIT");

        return res.json({
            success: true,
            message: "Answer evaluated successfully",
            questionNumber,
            evaluation,
            savedAnswer: saved.rows[0],
            nextQuestionAvailable:
                questionNumber < Number(attempt.total_questions)
        });

    } catch (error) {
        if (client) {
            await client.query("ROLLBACK").catch(() => {});
        }

        return sendError(res, error, "Unable to evaluate answer");

    } finally {
        if (client) client.release();
    }
};

// ======================================================
// 3B. UPLOAD PROCTOR SNAPSHOT TO SUPABASE ("assignments")
// ======================================================
exports.uploadVivaSnapshot = async (req, res) => {
  const attemptId = Number(req.params.attemptId);
  const rawStudentId =
    getStudentId(req) ?? req.body?.studentId ?? req.body?.student_id;
  const studentId = Number(rawStudentId);
  const imageBase64 = req.body?.imageBase64 || req.body?.image;
  const questionNumber = Number(req.body?.questionNumber || 0);

  console.log("[SNAPSHOT_REQUEST_RECEIVED]", {
    attemptId,
    studentId,
    questionNumber,
    hasImage: Boolean(imageBase64),
    at: new Date().toISOString(),
  });

  try {
    if (
      !Number.isInteger(studentId) ||
      studentId <= 0 ||
      !Number.isInteger(attemptId) ||
      attemptId <= 0 ||
      !imageBase64
    ) {
      console.warn("[SNAPSHOT_UPLOAD_FAILED]", {
        stage: "VALIDATION",
        attemptId,
        studentId,
        hasImage: Boolean(imageBase64),
      });
      return res.status(400).json({
        success: false,
        message: "Valid studentId, attemptId, and imageBase64 are required",
      });
    }

    const attemptCheck = await db.query(
      `SELECT id, viva_id
       FROM student_viva_attempts
       WHERE id = $1 AND student_id = $2`,
      [attemptId, studentId]
    );

    if (!attemptCheck.rows.length) {
      console.warn("[SNAPSHOT_UPLOAD_FAILED]", {
        stage: "ATTEMPT_NOT_FOUND",
        attemptId,
        studentId,
      });
      return res.status(404).json({
        success: false,
        message: "Viva attempt not found",
      });
    }

    console.log("[ATTEMPT_VALIDATED]", {
      attemptId,
      studentId,
      vivaId: attemptCheck.rows[0].viva_id,
    });

    const uploaded = await uploadSnapshotToAssignmentsBucket({
      attemptId,
      studentId,
      questionNumber,
      imageBase64,
    });

    console.log("[SUPABASE_UPLOAD_SUCCESS]", {
      attemptId,
      studentId,
      path: uploaded?.path,
    });

    await db.query(
      `INSERT INTO viva_proctor_snapshots
       (attempt_id, student_id, viva_id, question_number, storage_path, public_url)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        attemptId,
        studentId,
        attemptCheck.rows[0].viva_id,
        questionNumber,
        uploaded.path,
        uploaded.url,
      ]
    );

    console.log("[DATABASE_INSERT_SUCCESS]", {
      attemptId,
      studentId,
      questionNumber,
    });

    return res.status(201).json({
      success: true,
      message: "Snapshot uploaded to assignments bucket",
      snapshot: uploaded,
    });
  } catch (error) {
    console.error("[SNAPSHOT_UPLOAD_FAILED]", {
      attemptId,
      studentId,
      questionNumber,
      error: error?.message || error,
    });
    return sendError(res, error, "Unable to upload proctor snapshot");
  }
};

// ======================================================
// 3C. DELETE PROCTOR SNAPSHOTS FROM SUPABASE ("assignments")
// ======================================================

exports.deleteVivaSnapshots = async (req, res) => {
    try {
        const attemptId = Number(req.params.attemptId);
        let paths = Array.isArray(req.body?.paths) ? req.body.paths : [];

        if (!paths.length && Number.isInteger(attemptId) && attemptId > 0) {
            const rows = await db.query(
                `SELECT storage_path
                 FROM viva_proctor_snapshots
                 WHERE attempt_id = $1`,
                [attemptId]
            );
            paths = rows.rows.map((r) => r.storage_path).filter(Boolean);
        }

        const result = await deleteSnapshotsFromAssignmentsBucket(paths);

        if (Number.isInteger(attemptId) && attemptId > 0 && result.paths.length) {
            await db.query(
                `DELETE FROM viva_proctor_snapshots
                 WHERE attempt_id = $1 AND storage_path = ANY($2::text[])`,
                [attemptId, result.paths]
            );
        }

        return res.json({
            success: true,
            message: "Snapshots deleted from assignments bucket",
            ...result
        });
    } catch (error) {
        return sendError(res, error, "Unable to delete snapshots");
    }
};

// ======================================================
// 4. GET NEXT QUESTION
// ======================================================

exports.getNextQuestion = async (req, res) => {
    let client;

    try {
        const studentId = getStudentId(req);
        const attemptId = Number(req.params.attemptId);

        if (
            !studentId ||
            !Number.isInteger(attemptId) ||
            attemptId <= 0
        ) {
            return res.status(400).json({
                success: false,
                message: "Invalid student or attempt ID"
            });
        }

        const result = await db.query(
            `SELECT
                a.*,
                v.subject,
                v.title,
                v.class_name,
                v.difficulty,
                v.end_date
             FROM student_viva_attempts a
             JOIN admin_vivas v ON v.id = a.viva_id
             WHERE a.id = $1
               AND a.student_id = $2
               AND a.status = 'In Progress'
               AND CURRENT_DATE <= v.end_date`,
            [attemptId, studentId]
        );

        if (!result.rows.length) {
            return res.status(404).json({
                success: false,
                message: "Active attempt not found"
            });
        }

        const attempt = result.rows[0];
        const attemptedCount = Number(attempt.attempted_questions || 0);
        const totalQuestions = Number(attempt.total_questions || 0);

        if (totalQuestions > 0 && attemptedCount >= totalQuestions) {
            return res.json({
                success: true,
                completed: true,
                done: true,
                questionNumber: totalQuestions,
                totalQuestions
            });
        }

        if (attempt.current_question && attempt.current_question_number) {
            return res.json({
                success: true,
                completed: false,
                question: attempt.current_question,
                topic: attempt.current_topic || attempt.subject || "",
                questionNumber: Number(attempt.current_question_number),
                totalQuestions
            });
        }

        const topics = await getVivaTopics(attempt.viva_id);

        const historyRes = await db.query(
            `SELECT
                topic_name,
                question,
                student_answer,
                score
             FROM student_viva_answers
             WHERE attempt_id = $1
             ORDER BY question_number ASC, id ASC`,
            [attemptId]
        );

        const nextQuestionData = await generateQuestion(
            attempt,
            topics,
            historyRes.rows || []
        );

        const nextQuestionNumber = attemptedCount + 1;

        client = await db.connect();
        await client.query("BEGIN");

        const locked = await client.query(
            `SELECT *
             FROM student_viva_attempts
             WHERE id = $1
               AND student_id = $2
               AND status = 'In Progress'
             FOR UPDATE`,
            [attemptId, studentId]
        );

        if (!locked.rows.length) {
            await client.query("ROLLBACK");
            return res.status(404).json({
                success: false,
                message: "Active attempt not found"
            });
        }

        const updatedAttemptRes = await client.query(
            `UPDATE student_viva_attempts
             SET current_question = $1,
                 current_topic = $2,
                 current_question_number = $3
             WHERE id = $4 AND student_id = $5
             RETURNING *`,
            [
                nextQuestionData.question,
                nextQuestionData.topic,
                nextQuestionNumber,
                attemptId,
                studentId
            ]
        );

        await client.query("COMMIT");

        const updated = updatedAttemptRes.rows[0];

        return res.json({
            success: true,
            completed: false,
            question: updated.current_question,
            topic: updated.current_topic,
            questionNumber: Number(updated.current_question_number),
            totalQuestions
        });
    } catch (error) {
        if (client) {
            await client.query("ROLLBACK").catch(() => {});
        }

        return sendError(res, error, "Unable to fetch next question");
    } finally {
        if (client) client.release();
    }
};

// ======================================================
// 5. COMPLETE VIVA
// ======================================================

exports.completeViva = async (req, res) => {
    let client;

    try {
        const studentId = getStudentId(req);
        const attemptId = Number(req.params.attemptId);

        if (
            !studentId ||
            !Number.isInteger(attemptId) ||
            attemptId <= 0
        ) {
            return res.status(400).json({
                success: false,
                message: "Invalid student or attempt ID"
            });
        }

        client = await db.connect();
        await client.query("BEGIN");

        const attemptResult = await client.query(
            `SELECT *
             FROM student_viva_attempts
             WHERE id = $1 AND student_id = $2
             FOR UPDATE`,
            [attemptId, studentId]
        );

        if (!attemptResult.rows.length) {
            await client.query("ROLLBACK");

            return res.status(404).json({
                success: false,
                message: "Viva attempt not found"
            });
        }

        const attempt = attemptResult.rows[0];

        if (attempt.status === "Completed") {
            await client.query("COMMIT");

            return res.json({
                success: true,
                message: "Viva already submitted",
                attemptId,
                status: "Completed"
            });
        }

        if (attempt.status !== "In Progress") {
            await client.query("ROLLBACK");

            return res.status(400).json({
                success: false,
                message: "Viva is not active"
            });
        }

        const answersResult = await client.query(
            `SELECT
                COUNT(*)::INTEGER AS answered_questions,
                COALESCE(SUM(score), 0) AS total_score
             FROM student_viva_answers
             WHERE attempt_id = $1`,
            [attemptId]
        );

        const answeredQuestions = Number(
            answersResult.rows[0].answered_questions
        );

        const totalQuestions = Number(attempt.total_questions);

        const totalScore =
            Math.round(Number(answersResult.rows[0].total_score) * 100) / 100;

        const updated = await client.query(
            `UPDATE student_viva_attempts
             SET status = 'Completed',
                 attempted_questions = $1,
                 total_score = $2,
                 current_question = NULL,
                 current_topic = NULL,
                 current_question_number = NULL,
                 completed_at = NOW()
             WHERE id = $3 AND student_id = $4
             RETURNING *`,
            [
                answeredQuestions,
                totalScore,
                attemptId,
                studentId
            ]
        );

        await client.query("COMMIT");

        const maxScore = totalQuestions * DEFAULT_MAX_SCORE;

        return res.json({
            success: true,
            message: "Viva submitted successfully",
            attemptId,
            status: "Completed",
            answeredQuestions,
            unansweredQuestions: totalQuestions - answeredQuestions,
            totalQuestions,
            questionMaxScore: DEFAULT_MAX_SCORE,
            totalScore,
            maxScore,
            percentage: maxScore > 0
                ? Math.round((totalScore / maxScore) * 10000) / 100
                : 0,
            attempt: updated.rows[0]
        });

    } catch (error) {
        if (client) {
            await client.query("ROLLBACK").catch(() => {});
        }

        return sendError(res, error, "Unable to complete viva");

    } finally {
        if (client) client.release();
    }
};

// ======================================================
// 6. STUDENT VIVA HISTORY
// ======================================================

exports.getVivaHistory = async (req, res) => {
    try {
        const studentId = getStudentId(req);

        if (!studentId) {
            return res.status(400).json({
                success: false,
                message: "Valid student ID required"
            });
        }

        const result = await db.query(
            `SELECT
                a.*,
                v.title,
                v.subject,
                v.class_name
             FROM student_viva_attempts a
             JOIN admin_vivas v ON v.id = a.viva_id
             WHERE a.student_id = $1
             ORDER BY a.started_at DESC`,
            [studentId]
        );

        return res.json({
            success: true,
            total: result.rows.length,
            history: result.rows
        });

    } catch (error) {
        return sendError(res, error, "Unable to fetch viva history");
    }
};

// ======================================================
// 7. GET VIVA REPORT (WITH SNAPSHOTS FOR ADMIN/REVIEW)
// ======================================================

exports.getVivaReport = async (req, res) => {
    try {
        const studentId = getStudentId(req);
        const attemptId = Number(req.params.attemptId);

        if (
            !studentId ||
            !Number.isInteger(attemptId) ||
            attemptId <= 0
        ) {
            return res.status(400).json({
                success: false,
                message: "Invalid student or attempt ID"
            });
        }

        const attemptResult = await db.query(
            `SELECT
                a.*,
                v.title,
                v.subject,
                v.class_name,
                v.difficulty
             FROM student_viva_attempts a
             JOIN admin_vivas v ON v.id = a.viva_id
             WHERE a.id = $1 AND a.student_id = $2`,
            [attemptId, studentId]
        );

        if (!attemptResult.rows.length) {
            return res.status(404).json({
                success: false,
                message: "Viva report not found"
            });
        }

        const answersResult = await db.query(
            `SELECT *
             FROM student_viva_answers
             WHERE attempt_id = $1
             ORDER BY question_number ASC`,
            [attemptId]
        );

        const snapRes = await db.query(
            `SELECT id, question_number, storage_path, public_url, created_at
             FROM viva_proctor_snapshots
             WHERE attempt_id = $1
             ORDER BY id ASC`,
            [attemptId]
        );

        const attempt = attemptResult.rows[0];
        const answers = answersResult.rows;
        const snapshots = snapRes.rows;

        const totalQuestions = Number(attempt.total_questions);
        const totalScore =
            Math.round(
                answers.reduce((sum, item) => sum + Number(item.score || 0), 0) *
                    100
            ) / 100;
        const maxScore = totalQuestions * DEFAULT_MAX_SCORE;

        return res.json({
            success: true,
            report: {
                attempt,
                answers,
                snapshots,
                totalQuestions,
                answeredQuestions: answers.length,
                questionMaxScore: DEFAULT_MAX_SCORE,
                totalScore,
                maxScore,
                percentage: maxScore > 0
                    ? Math.round((totalScore / maxScore) * 10000) / 100
                    : 0
            }
        });

    } catch (error) {
        return sendError(res, error, "Unable to fetch viva report");
    }
};