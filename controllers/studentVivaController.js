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

  const eligibleTopics = cleanTopics.filter(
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

  const hindiMode = isHindiSubjectOrTopic(viva, selectedTopic);
  const languageRule = hindiMode
    ? "LANGUAGE RULE: Write the question cleanly in Hindi (Devanagari script) because this viva/topic is Hindi."
    : "LANGUAGE RULE: Write the question strictly in clear, natural English. Do NOT use Hindi or Hinglish words/fillers (like 'Beta', 'kya hoga', 'batao') unless the assigned topic is explicitly Hindi.";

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

Strict Rules:
1. Stay focused on the Assigned Topic and match the student's class and difficulty.
2. NEVER repeat any previously asked question; if a topic is asked a second time, change the example, number, or angle (max 2 times per topic unless history is reset).
3. SELF-CONTAINED & LOGICAL RULE: Never refer to "given sentences", "following options", or "above figure" unless you actually include those exact sentences, options, or values inside the question itself.
4. COMPLETE QUESTION POLISH RULE: If the Assigned Topic is already a complete question or math problem, keep its meaning intact and polish only its wording so it sounds natural in a viva.
5. Follow helpful notes in the topic (like "Any 1 like this", "change no.", or "4 options") cleanly, without leaking raw notes or meta-instructions like "as an AI".
6. Do NOT invent fake options or non-existent grammar/subject categories (such as "कर्ता सर्वनाम" or "सुख रस") on your own.
7. Ask one clear, natural oral-viva question at a time instead of cramming multiple unrelated sub-questions together.
8. When a topic asks for one item from a multi-item list (such as multiple formulas, metals, or examples), ask for one clear item at a time so the student can answer easily by voice.
9. Use common sense with spoken Hindi, Hinglish, and English phrasing so questions match how a real teacher speaks in an oral viva.
10. Keep math equations, exponents, and Hindi/English text clean and readable without broken symbols or half-cut sentences.
11. Do NOT reveal or hint at the answer or solution inside the question.
12. Verify basic subject logic before asking (for example, do not ask a trick question as a standard fact unless intended, and make sure every question has a clear, answerable point).
13. Respect the student's answer history—if they struggled on a topic earlier, keep the next question fair and clear rather than overly tricky.
14. Keep the question concise and natural to speak aloud in a viva.
15. Return ONLY valid JSON.
`.trim(),
    },
    {
      role: "user",
      content: `
Class: ${viva?.class_name || "N/A"}
Subject: ${viva?.subject || "General"}
Difficulty: ${viva?.difficulty || "Medium"}

Assigned Topic: ${selectedTopic}
Times This Topic Asked So Far: ${topicCounts[selectedTopic] || 0} (Max allowed before exhausting: ${MAX_TOPIC_REPEATS})

Previously asked questions:
${JSON.stringify(previousQuestions)}

Student answer history:
${JSON.stringify(
        safeHistory.map((item) => ({
          topic: item.topic_name,
          question: item.question,
          answer: item.student_answer,
          score: item.score,
        }))
      )}

Generate one fresh, complete viva question for "${selectedTopic}".

Return ONLY valid JSON:
{
  "topic": "${selectedTopic}",
  "question": "Clear, complete question here"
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
    title.includes("math")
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

const evaluateAnswer = async (question, answer, viva) => {
  const rawMax =
    typeof getQuestionMaxScore === "function"
      ? Number(getQuestionMaxScore(viva))
      : Number(viva?.marks_per_question || viva?.question_marks || 10);
  const questionMaxScore =
    Number.isFinite(rawMax) && rawMax > 0 ? rawMax : 10;
  const mathsMode = isMathsSubject(viva);

  const mathsRule = mathsMode
    ? `
11. MATHEMATICS & HUMAN SPOKEN LOGIC RULE: This is a Maths viva. Students speak aloud naturally — mic transcripts will NEVER contain symbols like ×, ÷, θ, π, ², or fractions automatically. Use human common sense to interpret spoken math:
- "upon" / "by" / "over" / "batta" / "bata" = division / fraction (e.g., "-5 upon 4" = -5/4, "1 upon 4" = 1/4, "theta by 360" = θ/360)
- "into" / "times" / "guna" = multiplication (e.g., "into pi r square" = × πr², "2 pi r" = 2πr)
- "square" / "squared" / "ka square" = power 2 (²), "cube" = power 3 (³), "root" / "under root" = square root (√)
- "theta" / "theeta" = θ, "pi" / "pai" = π, "alpha" / "alfa" = α, "beta" / "beeta" = β
- Award FULL marks (${questionMaxScore}) when the spoken math expression, formula, or final answer is mathematically right, even without step-by-step working.`
    : "";

  const messages = [
    {
      role: "system",
      content: `
You are a smart, fair, and encouraging school viva examiner.
Evaluate the student's spoken answer out of ${questionMaxScore} marks.

CRITICAL SPEECH-TO-TEXT (MIC) UNDERSTANDING RULES:
1. The student's answer comes from browser Speech-to-Text (voice mic) in Hinglish / Romanized Hindi, Hindi, or English.
2. Browser mics often misspell Hindi & technical words phonetically! Use human reasoning and decode phonetic similarities before grading:
- "abhi baat samaj" / "avyayi bhav" = अव्ययीभाव समास (Avyayibhav Samas)
- "tatv purush" / "tat purush" / "tathya purush" / "tathya purush samaj" / "tathya purush samas" = तत्पुरुष समास (Tatpurush Samas)
- "bahuvri samaj" / "bahubrihi" = बहुव्रीहि समास (Bahuvrihi Samas)
- "commerdhariy" / "karamdharya" / "karamdharay" / "karm dhaara" / "karmdhara" = कर्मधारय समास (Karmadharaya Samas)
- "nilgai neeli hai jo gay" = नीलगाय (नीली है जो गाय) - valid Karmadharaya example
- "dost rona koy" after "mere to giridhar gopal" = मीराबाई का दोहा "मेरे तो गिरधर गोपाल दूसरो न कोई"
- "pani-dhara" / "panidhara" = पानी की धारा (तत्पुरुष समास)
- "श्रृंगारस / श्रृंगार रस", "करुणारस / करुण रस", "भी वत्स रस / वीभत्स रस", "हास्य रस", "रौद्र रस", "भयानक रस", "वीर रस", "अद्भुत रस", "शांत रस", "वात्सल्य रस", "भक्ति रस" = valid Hindi Rasas!
3. NEVER penalize spelling, punctuation (? vs ।), missing math symbols, or mic transcription distortion when the spoken meaning/phonetics match the right concept!

GRADING & FACTUAL FAIRNESS RULES:
4. Verify standard textbook grammar/facts accurately (e.g., नीलकमल and नील गगन are कर्मधारय समास; 'सुख रस' is not a standard Hindi Rasa — if a student rightly points out a trick/invalid term, award FULL marks!).
5. If the student states the core concept/answer correctly (like naming the right Samas, Ras, formula, or rule) and misses only a secondary part (like an extra example), award at least 60% to 80% of ${questionMaxScore}.
6. If the student gives the right concept + a valid example or exact formula/answer (even if phonetically distorted by mic), award 85% to 100% of ${questionMaxScore}.
7. If the student gives a partially related point, logic, or date/example, award 30% to 50% of ${questionMaxScore}.
8. Award 0 ONLY when the student explicitly says "nahi pata / don't know", leaves it blank, or gives a completely unrelated answer.
9. Keep "feedback" warm, natural, and concise (1–2 short sentences, never use the word "feedback", and match the question's language).
10. Keep "expectedAnswer" short and factually accurate (1 sentence).${mathsRule}

Return ONLY valid JSON.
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

Student Spoken Transcript:
${answer || "[No answer provided]"}

Return ONLY valid JSON:
{
  "score": 8,
  "feedback": "Well done! You identified the concept and example properly.",
  "expectedAnswer": "Short accurate answer.",
  "isCorrect": true
}
`.trim(),
    },
  ];

  let result = null;
  try {
    const content = await callGroq(messages, 550, true);
    const parsed = parseAIResponse(content);
    result =
      parsed && typeof parsed === "object"
        ? parsed.data && typeof parsed.data === "object"
          ? parsed.data
          : parsed
        : null;
  } catch (aiErr) {
    console.error("evaluateAnswer AI fallback triggered:", aiErr?.message);
  }

  if (
    !result ||
    typeof result !== "object" ||
    !Number.isFinite(Number(result.score))
  ) {
    const cleanAns = String(answer || "").trim();
    const isEmpty = !cleanAns || cleanAns.startsWith("[");
    const fallbackScore = isEmpty ? 0 : Math.round(questionMaxScore * 0.4);
    return {
      score: fallbackScore,
      maxScore: questionMaxScore,
      feedback: isEmpty
        ? "No answer was recorded for this question."
        : "Your response was recorded, though automated grading could not be verified.",
      expectedAnswer: "",
      isCorrect: false,
    };
  }

  const clampedScore = Math.min(
    questionMaxScore,
    Math.max(0, Number(result.score))
  );
  const roundedScore = Math.round(clampedScore * 100) / 100;

  const isCorrect = normalizeBoolean(
    result.isCorrect,
    roundedScore >= questionMaxScore * 0.6
  );

  const cleanFeedback =
    String(result.feedback || "")
      .replace(/\bfeedbacks?\b/gi, "")
      .replace(/\s{2,}/g, " ")
      .trim() ||
    (isCorrect
      ? "Good answer! You explained the main point clearly."
      : "Try to state the core concept or answer directly.");

  return {
    score: roundedScore,
    maxScore: questionMaxScore,
    feedback: cleanFeedback,
    expectedAnswer: String(result.expectedAnswer || "").trim(),
    isCorrect,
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
        message: "Viva attempt limit reached",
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
               AND LOWER(TRIM(class_name)) = LOWER(TRIM($2))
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
                message: "Viva attempt limit reached"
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
    try {
        const studentId = getStudentId(req);
        const attemptId = Number(req.params.attemptId);
        const imageBase64 = req.body?.imageBase64 || req.body?.image;
        const questionNumber = Number(req.body?.questionNumber || 0);

        if (
            !studentId ||
            !Number.isInteger(attemptId) ||
            attemptId <= 0 ||
            !imageBase64
        ) {
            return res.status(400).json({
                success: false,
                message: "Valid studentId, attemptId, and imageBase64 are required"
            });
        }

        const attemptCheck = await db.query(
            `SELECT id, viva_id
             FROM student_viva_attempts
             WHERE id = $1 AND student_id = $2`,
            [attemptId, studentId]
        );

        if (!attemptCheck.rows.length) {
            return res.status(404).json({
                success: false,
                message: "Viva attempt not found"
            });
        }

        const uploaded = await uploadSnapshotToAssignmentsBucket({
            attemptId,
            studentId,
            questionNumber,
            imageBase64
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
                uploaded.url
            ]
        );

        return res.status(201).json({
            success: true,
            message: "Snapshot uploaded to assignments bucket",
            snapshot: uploaded
        });
    } catch (error) {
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