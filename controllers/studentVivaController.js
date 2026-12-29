const db = require("../db");
const { createClient } = require("@supabase/supabase-js");

// ======================================================
// CONFIGURATION
// ======================================================

const GROQ_API_KEY = (process.env.GROQ_API_KEY || "").trim();

const GROQ_MODELS = (
  process.env.GROQ_MODELS ||
  [
    process.env.GROQ_PRIMARY_MODEL || "openai/gpt-oss-20b",
    process.env.GROQ_SECONDARY_MODEL || "qwen/qwen3.8-27b",
    process.env.GROQ_TERTIARY_MODEL || "openai/gpt-oss-120b",
    process.env.GROQ_QUATERNARY_MODEL || "allam-2-7b",
  ].join(",")
)
  .split(",")
  .map((model) => model.trim())
  .filter(Boolean);

const GROQ_VISION_MODEL =
  process.env.GROQ_VISION_MODEL || "qwen/qwen3.8-27b";

const DEFAULT_MAX_SCORE = 10;
const MAX_QUESTIONS = 50;
const MAX_ANSWER_LENGTH = 5000;

const MAX_TOPIC_REPEATS = Math.max(
  1,
  Number(process.env.MAX_TOPIC_REPEATS || 3)
);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

const BUCKET = "assignments";
// ======================================================
// COMMON HELPERS
// ======================================================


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
// COMPLETE GROQ AI VIVA SERVICE
// TEXT + IMAGE QUESTIONS | MODEL ROTATION | RETRY
// INTELLIGENT QUESTION GENERATION | FAIR EVALUATION
// ======================================================

// Required existing backend dependencies:
// - db: PostgreSQL connection (db.query)
// - Node.js with global fetch and AbortController
// - GROQ_API_KEY in environment variables





// ======================================================
// COMMON HELPERS
// ======================================================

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


const extractJsonObjectSafe = (parsed) => {
  if (!parsed) return null;

  if (typeof parsed === "object" && !Array.isArray(parsed)) {
    return parsed.data && typeof parsed.data === "object"
      ? parsed.data
      : parsed;
  }

  if (typeof parsed === "string") {
    try {
      return parseAIResponse(parsed);
    } catch {
      return null;
    }
  }

  return null;
};


const normalizeSpokenTranscriptForEval = (rawText) => {
  const cleaned = String(rawText || "")
    .replace(/\bmoney\s+in\s+muscle\s+power\b/gi, "money and muscle power")
    .replace(/\bwoman\s+got\s+the\s+jobs\s+for\s+journalist\b/gi, "women got jobs as journalists")
    .replace(/\s+/g, " ")
    .trim();

  if (!cleaned) return "";

  const tokens = cleaned.split(" ");
  const deduped = [];

  for (const token of tokens) {
    const previous = deduped[deduped.length - 1];

    if (
      previous &&
      previous.toLowerCase() === token.toLowerCase()
    ) {
      continue;
    }

    deduped.push(token);
  }

  return deduped.join(" ");
};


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


const isMathsSubject = (viva) => {
  const combined = `${viva?.subject || ""} ${viva?.title || ""}`.toLowerCase();

  return (
    combined.includes("math") ||
    combined.includes("ganit") ||
    combined.includes("गणित")
  );
};


const isSstSubject = (viva) => {
  const combined = `${viva?.subject || ""} ${viva?.title || ""}`.toLowerCase();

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


const isClass12Chemistry = (viva) => {
  const className = String(viva?.class_name || "").toLowerCase();
  const subject = String(viva?.subject || "").toLowerCase();

  return (
    (className.includes("12") || className.includes("xii")) &&
    (subject.includes("chemistry") || subject.includes("रसायन"))
  );
};


const getQuestionMaxScoreSafe = (viva) => {
  const raw = Number(
    viva?.marks_per_question ||
    viva?.question_marks ||
    viva?.max_marks ||
    10
  );

  return Number.isFinite(raw) && raw > 0 ? raw : 10;
};


// ======================================================
// IMAGE URL HELPERS
// ======================================================

const extractImageUrls = (text) => {
  const matches = String(text || "").match(/https?:\/\/[^\s"'<>]+/gi) || [];

  const urls = [];

  for (let value of matches) {
    value = value.replace(/[),.;!?]+$/g, "");

    try {
      const parsed = new URL(value);

      // Only allow publicly hosted HTTPS images.
      if (parsed.protocol !== "https:") continue;

      if (
        parsed.hostname === "localhost" ||
        parsed.hostname === "127.0.0.1" ||
        parsed.hostname === "0.0.0.0" ||
        parsed.hostname.endsWith(".local")
      ) {
        continue;
      }

      if (!urls.includes(parsed.href)) {
        urls.push(parsed.href);
      }
    } catch {
      // Ignore invalid URLs.
    }
  }

  return urls.slice(0, 3);
};


const removeImageUrlsFromTopic = (topic) => {
  return String(topic || "")
    .replace(/https?:\/\/[^\s"'<>]+/gi, "")
    .replace(/\s+/g, " ")
    .trim();
};


// ======================================================
// GROQ AI SERVICE
// TEXT MODEL ROTATION + IMAGE VISION MODEL + RETRY
// ======================================================

const callGroq = async (
  messages,
  maxTokens = 450,
  expectJson = false,
  options = {}
) => {
  if (!GROQ_API_KEY) {
    throw new Error("GROQ_API_KEY is missing");
  }

  const imageUrls = Array.isArray(options?.imageUrls)
    ? options.imageUrls.slice(0, 3)
    : [];

  const isVisionRequest = imageUrls.length > 0;

  const models = isVisionRequest
    ? [GROQ_VISION_MODEL]
    : GROQ_MODELS;

  if (!models.length) {
    throw new Error("No Groq models configured");
  }

  let lastError = new Error("Empty Groq response");

  for (const modelName of models) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const controller = new AbortController();

      const timeout = setTimeout(
        () => controller.abort(),
        45000
      );

      try {
        const requestMessages = messages.map((message) => ({
          ...message,
        }));

        // Attach images to the final user message.
        if (isVisionRequest) {
          const lastUserIndex = requestMessages
            .map((message) => message.role)
            .lastIndexOf("user");

          if (lastUserIndex === -1) {
            throw new Error("Vision request requires a user message");
          }

          const lastUserMessage = requestMessages[lastUserIndex];

          const textContent =
            typeof lastUserMessage.content === "string"
              ? lastUserMessage.content
              : Array.isArray(lastUserMessage.content)
                  .map((part) => part?.text || "")
                  .join("\n");

          lastUserMessage.content = [
            {
              type: "text",
              text: textContent,
            },
            ...imageUrls.map((url) => ({
              type: "image_url",
              image_url: {
                url,
              },
            })),
          ];
        }

        const payload = {
          model: modelName,
          messages: requestMessages,
          temperature: 0.3,
          max_tokens: maxTokens,
        };

        if (expectJson) {
          payload.response_format = {
            type: "json_object",
          };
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
            data?.error?.message ||
            `Groq API failed (${response.status})`
          );

          error.status = response.status;
          throw error;
        }

        const message = data?.choices?.[0]?.message;
        let content = "";

        if (
          typeof message?.content === "string" &&
          message.content.trim()
        ) {
          content = message.content.trim();
        } else if (Array.isArray(message?.content)) {
          content = message.content
            .map((part) =>
              typeof part === "string"
                ? part
                : part?.text || ""
            )
            .join(" ")
            .trim();
        }

        if (content) {
          return content;
        }

        lastError = new Error(
          `Empty Groq response from ${modelName}`
        );
      } catch (error) {
        lastError = error;

        const status = error?.status || 0;

        const isTransient =
          error?.name === "AbortError" ||
          status === 429 ||
          status === 500 ||
          status === 502 ||
          status === 503 ||
          status === 504;

        if (!isTransient) {
          break;
        }

        if (attempt === 0) {
          await sleep(500);
        }
      } finally {
        clearTimeout(timeout);
      }
    }
  }

  throw lastError;
};


// ======================================================
// DATABASE: GET ADMIN TOPICS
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


// ======================================================
// DATABASE: GET ATTEMPT HISTORY
// ======================================================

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
// QUESTION GENERATION
// INTELLIGENT TOPIC SELECTION + IMAGE UNDERSTANDING
// ======================================================

const generateQuestion = async (
  viva,
  topics,
  history = []
) => {
  const cleanTopics = Array.isArray(topics)
    ? topics.map((topic) => String(topic || "").trim()).filter(Boolean)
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
    const historyTopic = String(item?.topic_name || "").trim();

    const matchedTopic = cleanTopics.find(
      (topic) =>
        topic.toLowerCase() === historyTopic.toLowerCase()
    );

    if (matchedTopic) {
      topicCounts[matchedTopic]++;
    }
  });

  // First cover every topic at least once.
  const unaskedTopics = cleanTopics.filter(
    (topic) => (topicCounts[topic] || 0) === 0
  );

  const eligibleTopics =
    unaskedTopics.length > 0
      ? unaskedTopics
      : cleanTopics.filter(
          (topic) =>
            (topicCounts[topic] || 0) < MAX_TOPIC_REPEATS
        );

  const pool = eligibleTopics.length
    ? eligibleTopics
    : cleanTopics;

  const minimumCount = Math.min(
    ...pool.map((topic) => topicCounts[topic] || 0)
  );

  const availableTopics = pool.filter(
    (topic) => (topicCounts[topic] || 0) === minimumCount
  );

  const selectedTopic =
    availableTopics[
      Math.floor(Math.random() * availableTopics.length)
    ];

  const timesAsked = topicCounts[selectedTopic] || 0;

  const imageUrls = extractImageUrls(selectedTopic);
  const cleanTopic = removeImageUrlsFromTopic(selectedTopic);

  const previousQuestions = safeHistory
    .map((item) => String(item?.question || "").trim())
    .filter(Boolean);

  const previousLower = new Set(
    previousQuestions.map((question) =>
      question.toLowerCase()
    )
  );

  const hindiMode = isHindiSubjectOrTopic(
    viva,
    cleanTopic
  );

  const languageRule = hindiMode
    ? "Write the question in clear Hindi using Devanagari script."
    : "Write the question in clear, natural English. Do not use Hindi or Hinglish.";

  const chemistryMode = isClass12Chemistry(viva);

  const messages = [
    {
      role: "system",
      content: `
You are an experienced school teacher and intelligent oral viva examiner.

Your task is to generate exactly ONE high-quality question from the assigned topic.

LANGUAGE:
${languageRule}

STUDENT CONTEXT:
- Match the student's class, subject and difficulty.
- Use age-appropriate school-level language.
- Keep the question natural to speak aloud.

TOPIC RULES:
1. Stay strictly within the assigned topic.
2. Preserve all important details, numbers, equations and examples supplied by the admin.
3. Follow admin instructions as instructions, not as question text.
4. Never expose internal admin notes to the student.
5. Never invent facts, options, data or syllabus categories.
6. Ask exactly one assessable question.
7. If the topic contains multiple items, select one item unless the admin explicitly asks for multiple items.
8. If the admin asks for a particular quantity, follow that quantity exactly.
9. If the assigned topic is already a complete question, preserve its meaning and difficulty.
10. Do not give away the answer in the question.

IMAGE RULES:
1. If an image is provided, inspect its actual visual content.
2. Understand the admin instruction and use the image as the question source.
3. Do not assume what the image contains before examining it.
4. If the admin asks to identify something, ask about the actual visible item.
5. If the admin asks for a calculation, use the visible values accurately.
6. If the image contains text, read it carefully.
7. Do not invent details that cannot be seen.
8. If the image is unclear or unreadable, return taskType "image_unclear" and explain this briefly in the question field.
9. Never ask the student to describe an image when the admin has asked a specific question about it.

QUESTION QUALITY:
- Make every question self-contained.
- Do not say "above image", "this figure", "given data" or "following options" without including the required content or presenting the image.
- For fill-in-the-blanks, create an actual blank.
- For rearrangement, provide genuinely shuffled words.
- For stories, narrate a short story and ask one relevant question.
- Do not turn simple identification questions into long explanations.
- Never repeat a previous question or the same learning objective with superficial wording changes.
- Use a fresh example or angle when the topic is repeated.
- Keep mathematical notation readable. Use Unicode superscripts and subscripts where possible.

CLASS 12 CHEMISTRY:
${chemistryMode
  ? `
This is Class 12 Chemistry.
Give priority to admin-assigned:
- Name Reactions
- Oxidation Numbers
- Coordination Compound IUPAC Naming
- Important Reactions
- Organic Conversions
- Numericals

Respect the assigned topic and admin instructions.
Use attempt history to avoid repeating already tested concepts or question groups.
Do not invent reactions or chemical facts.
`
  : `
Do not apply Class 12 Chemistry-specific priority rules.
`}

OUTPUT:
Return ONLY valid JSON with these fields:
{
  "topic": "Assigned topic",
  "question": "One complete question",
  "taskType": "text | image_identification | image_calculation | image_reading | image_grammar | image_diagram | image_unclear | other",
  "imageDescription": "Brief description of relevant image content, or empty string",
  "expectedAnswer": "Short correct model answer for internal evaluation"
}

Do not include Markdown or text outside JSON.
      `.trim(),
    },
    {
      role: "user",
      content: `
Class: ${viva?.class_name || "N/A"}
Subject: ${viva?.subject || "General"}
Difficulty: ${viva?.difficulty || "Medium"}

Assigned Topic:
${cleanTopic || selectedTopic}

Times this topic has been asked:
${timesAsked}

Previous questions in this attempt:
${JSON.stringify(previousQuestions)}

Admin-provided image URLs:
${imageUrls.length ? imageUrls.join("\n") : "No image attached"}

Generate exactly one fresh question.

Return only the required JSON object.
      `.trim(),
    },
  ];

  let lastError = null;

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const content = await callGroq(
        messages,
        900,
        true,
        {
          imageUrls,
        }
      );

      const result = parseAIResponse(content);

      const question = String(
        result?.question || ""
      ).trim();

      if (!question || question.length > 1500) {
        throw new Error("AI generated an invalid question");
      }

      if (previousLower.has(question.toLowerCase())) {
        throw new Error("AI generated a repeated question");
      }

      const matchedTopic =
        cleanTopics.find(
          (topic) =>
            topic.toLowerCase() ===
            String(result?.topic || "").trim().toLowerCase()
        ) || selectedTopic;

      return {
        topic: matchedTopic,
        question,

        // Store these fields with the question in your database.
        imageUrl: imageUrls[0] || null,
        imageUrls,

        taskType: String(
          result?.taskType || (imageUrls.length ? "other" : "text")
        ),

        imageDescription: String(
          result?.imageDescription || ""
        ).trim(),

        expectedAnswer: String(
          result?.expectedAnswer || ""
        ).trim(),
      };
    } catch (error) {
      lastError = error;

      console.error(
        `generateQuestion attempt ${attempt + 1} failed:`,
        error?.message
      );
    }
  }

  // No unrelated hardcoded fallback question.
  throw new Error(
    `Question generation failed: ${lastError?.message || "Unknown error"}`
  );
};


// ======================================================
// ANSWER EVALUATION
// FAIR MARKING + PARTIAL MARKS + IMAGE CONTEXT
// ======================================================

const evaluateAnswer = async (
  question,
  answer,
  viva,
  options = {}
) => {
  const questionMaxScore = getQuestionMaxScoreSafe(viva);

  const mathsMode = isMathsSubject(viva);
  const sstMode = isSstSubject(viva);

  const normalizedAnswer =
    normalizeSpokenTranscriptForEval(answer);

  const cleanAnswer = String(
    normalizedAnswer || answer || ""
  ).trim();

  const isEmpty =
    !cleanAnswer ||
    cleanAnswer === "[No answer provided]";

  const imageUrls = [
    ...new Set([
      ...(Array.isArray(options?.imageUrls)
        ? options.imageUrls
        : []),
      ...(options?.imageUrl ? [options.imageUrl] : []),
    ]),
  ]
    .filter((url) => {
      try {
        return new URL(url).protocol === "https:";
      } catch {
        return false;
      }
    })
    .slice(0, 3);

  if (isEmpty) {
    return {
      score: 0,
      maxScore: questionMaxScore,
      feedback: "No answer was recorded for this question.",
      expectedAnswer: String(options?.expectedAnswer || "").trim(),
      isCorrect: false,
      requiresReview: false,
    };
  }

  const mathsRule = mathsMode
    ? `
MATHEMATICS RULES:
- Interpret spoken mathematical expressions using context.
- "upon", "by", "over", "batta", "bata" may indicate division or fractions.
- "into", "times", "guna" may indicate multiplication.
- "square" means power 2.
- "cube" means power 3.
- "root" or "under root" means square root.
- Recognize theta as θ, pi as π, alpha as α and beta as β.
- Accept mathematically equivalent expressions.
- Do not guess unclear expressions.
- A correct final answer may receive full marks if steps were not requested.
- If steps are explicitly requested, evaluate the working too.
- Award partial marks for correct intermediate steps even if the final answer is wrong.
`
    : "";

  const sstRule = sstMode
    ? `
SOCIAL SCIENCE RULES:
- Evaluate using standard school-level syllabus knowledge.
- Accept valid syllabus terminology and equivalent expressions.
- Recognize speech-to-text variations where the intended term is clear.
- If the student gives a correct concept but misses the requested angle, award proportional partial credit.
- Distinguish factual errors from incomplete oral phrasing.
`
    : "";

  const vocabularyRule = `
VOCABULARY RULES:
- Accept correct meanings in Hindi, English and Hinglish.
- Accept Roman Hindi spelling variations.
- Evaluate meaning, not exact wording.
- A correct synonym or translation is sufficient for a simple word-meaning question.
- Do not demand a full sentence for a simple meaning question.
- For vocabulary questions, write expectedAnswer in Hindi meaning.
- Feedback for vocabulary questions should also confirm the meaning in Hindi.
`;

  const imageContext = imageUrls.length
    ? `
IMAGE CONTEXT:
The original question includes one or more images.
Inspect the provided image(s) before evaluating.
Use the actual visual content to understand the question.
Do not invent image details.
If the image is unreadable or unavailable, set requiresReview to true.
`
    : "";

  const referenceAnswer = String(
    options?.expectedAnswer || ""
  ).trim();

  const messages = [
    {
      role: "system",
      content: `
You are a strict but fair school viva examiner.

Evaluate the student's spoken answer out of ${questionMaxScore} marks.

Your most important responsibility is to award marks fairly and accurately.

STUDENT ANSWER:
The answer may come from browser Speech-to-Text.
It may contain English, Hindi, Hinglish, Romanized Hindi, pronunciation errors,
incomplete words, repetitions and missing punctuation.

Do not penalize spelling or pronunciation when the intended meaning is clear.
Do not assume unclear words are correct.
If the transcript cannot be understood reliably, request manual review.

QUESTION UNDERSTANDING:
1. Read the complete question.
2. Identify exactly what the student was asked.
3. Identify every required component.
4. Evaluate only what the question asks.
5. Do not award marks merely because an answer is related to the subject.

PARTIAL MARKING:
1. Award marks for each relevant and correct component.
2. Do not give zero when the student demonstrates relevant correct knowledge.
3. A correct concept without explanation deserves partial marks if explanation was required.
4. A correct definition without an example deserves definition marks.
5. A correct example with an incomplete definition deserves example marks.
6. For multi-part questions, assess each part separately.
7. For calculations, award marks for correct working even if the final answer is incorrect.
8. Do not award marks for missing or incorrect components.
9. Do not award marks for unrelated facts or random subject-related terms.
10. Do not award extra marks for repetition.

ZERO MARKS:
Give zero only when the answer is blank, explicitly says "I don't know",
is entirely incorrect or unrelated, or contains no identifiable correct information.

FACTUAL VALIDATION:
- Use the student's class, subject, topic and school-level syllabus.
- Accept academically valid alternative answers.
- Do not invent facts, formulas, definitions or examples.
- Do not mark a correct answer wrong because of different wording.
- For Hindi Samas, recognize all six commonly taught types:
  अव्ययीभाव, तत्पुरुष, कर्मधारय, द्वंद्व, द्विगु और बहुव्रीहि.
- Accept valid examples even if they differ from your expected example.
- A wrong example must not invalidate an otherwise correct definition.

SPEECH RECOGNITION:
- Interpret phonetic errors using the question's context.
- Examples:
  "abhi baat samaj" may mean अव्ययीभाव समास.
  "tatv purush" may mean तत्पुरुष समास.
  "bahuvri samaj" may mean बहुव्रीहि समास.
  "commerdhariy" may mean कर्मधारय समास.
  "money in muscle power" may mean money and muscle power.
- These are examples, not forced replacements.
- Never confuse similar-sounding but different answers.

FEEDBACK:
- Keep feedback natural, warm and concise.
- Use 1–2 short sentences.
- Describe only what the student actually answered.
- Mention what was correct and what was missing or incorrect.
- Never claim the student explained something they did not mention.
- Do not use the word "feedback" inside the feedback message.

EXPECTED ANSWER:
- Provide a short, factually accurate model answer.
- Include all essential parts required by the question.
- Do not add unrelated explanations.
- If a trusted reference answer is supplied, use it as guidance but verify its accuracy.

SCORING:
- Score proportionally according to the importance of each component.
- A fully correct answer can receive full marks.
- A partially correct answer must receive appropriate partial marks.
- Do not use fixed percentage ranges for every question.
- Do not give 8 or 9 marks when major components are missing.
- Never give zero when relevant correct knowledge is demonstrated.
- Keep score and correctness consistent.

UNCERTAINTY:
- If the transcript is genuinely unclear, set requiresReview to true.
- Do not treat uncertainty as proof that the student is wrong.
- Do not invent an answer to fill gaps.

${vocabularyRule}

${mathsRule}

${sstRule}

${imageContext}

OUTPUT:
Return ONLY valid JSON:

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

Question:
${question}

Task type:
${options?.taskType || "text"}

Image description from question generation:
${options?.imageDescription || "Not provided"}

Reference answer (internal evaluation guidance):
${referenceAnswer || "No reference answer supplied. Independently determine the correct answer."}

Maximum marks:
${questionMaxScore}

Student spoken transcript:
${normalizedAnswer || "[No answer provided]"}

Evaluate the answer fairly using the complete question and any attached image.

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
    const content = await callGroq(
      messages,
      1200,
      true,
      {
        imageUrls,
      }
    );

    const parsed = parseAIResponse(content);

    result =
      extractJsonObjectSafe(parsed) ||
      extractJsonObjectSafe(content);
  } catch (error) {
    console.error(
      "evaluateAnswer AI error:",
      error?.message
    );
  }

  if (
    !result ||
    typeof result !== "object" ||
    !Number.isFinite(Number(result.score))
  ) {
    return {
      score: 0,
      maxScore: questionMaxScore,
      feedback:
        "Your answer could not be evaluated reliably and requires manual review.",
      expectedAnswer: referenceAnswer,
      isCorrect: false,
      requiresReview: true,
    };
  }

  const rawScore = Number(result.score);

  const clampedScore = Math.min(
    questionMaxScore,
    Math.max(0, rawScore)
  );

  const roundedScore =
    Math.round(clampedScore * 100) / 100;

  const requiresReview = normalizeBoolean(
    result.requiresReview,
    false
  );

  // Keep correctness consistent with the awarded score.
  const isCorrect =
    roundedScore >= questionMaxScore * 0.6;

  const cleanFeedback = String(
    result.feedback || ""
  )
    .replace(/\bfeedbacks?\b/gi, "")
    .replace(/\s{2,}/g, " ")
    .trim();

  return {
    score: roundedScore,
    maxScore: questionMaxScore,

    feedback:
      cleanFeedback ||
      (roundedScore > 0
        ? "You answered part of the question correctly. Complete the remaining points."
        : "Try to understand the main requirement of the question."),

    expectedAnswer: String(
      result.expectedAnswer || referenceAnswer || ""
    ).trim(),

    isCorrect: roundedScore > 0 && isCorrect,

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