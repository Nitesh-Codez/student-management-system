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
            .map((part) => (typeof part === "string" ? part : part?.text || ""))
            .join(" ")
            .trim();
        }

        if (content) return content;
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

        if (!isTransient) break;
        if (attempt === 0) await sleep(350);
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
// SUBJECT & VOCABULARY HELPERS
// ======================================================

const isEnglishCommunicationViva = (viva) => {
  const combined = `${viva?.subject || ""} ${viva?.title || ""}`.toLowerCase();
  return (
    combined.includes("english communication") ||
    combined.includes("vocabulary")
  );
};

const isHindiSubjectOrTopic = (viva, topicText = "") => {
  if (isEnglishCommunicationViva(viva)) return false;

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

const parseVocabEntries = (topicText = "") => {
  const text = String(topicText || "")
    .replace(/ask only 1 at a time[^.]*/gi, " ")
    .replace(/\s+/g, " ")
    .trim();

  const regex =
    /\b\d+\s+([A-Za-z][A-Za-z\s/→-]{1,40}?)\s+(?:–|-)?\s*([\u0900-\u097F][\u0900-\u097F\s/–-]*?)(?=\s+\d+\s+|$)/g;

  const entries = [];
  let match;
  while ((match = regex.exec(text)) !== null) {
    const english = match[1].trim().replace(/[–-]+$/, "").trim();
    const hindi = match[2].split("–")[0].trim();
    if (english && hindi) {
      entries.push({ english, hindi });
    }
  }
  return entries;
};

const buildVocabQuestion = (topicText, previousQuestions = []) => {
  const entries = parseVocabEntries(topicText);
  if (!entries.length) return null;

  const prevLower = previousQuestions.map((q) => String(q || "").toLowerCase());
  const unused = entries.filter(
    (e) =>
      !prevLower.some(
        (q) =>
          q.includes(e.english.toLowerCase()) ||
          q.includes(e.hindi.toLowerCase())
      )
  );

  const pool = unused.length ? unused : entries;
  const pick = pool[Math.floor(Math.random() * pool.length)];

  return Math.random() > 0.5
    ? `Can you tell me the Hindi meaning of "${pick.english}"?`
    : `What do we call "${pick.hindi}" in English?`;
};

const buildFallbackQuestion = (
  topic,
  previousQuestions = [],
  index = 1,
  viva = null
) => {
  const cleanTopic = String(topic || "General Topic").trim();
  const vocabQ = buildVocabQuestion(cleanTopic, previousQuestions);
  if (vocabQ) return vocabQ;

  const shortTopic = cleanTopic.slice(0, 80);
  const isHindi = isHindiSubjectOrTopic(viva, shortTopic);

  const candidates = isHindi
    ? [
        `${shortTopic} — इसके बारे में मुख्य नियम या अवधारणा स्पष्ट रूप से बताइए।`,
        `${shortTopic} से जुड़ा एक उदाहरण और उसका महत्व समझाइए।`,
        `${shortTopic} के मुख्य बिंदु या प्रकार सरल शब्दों में बताइए।`,
        `${shortTopic} को लेकर एक व्यावहारिक प्रश्न का उत्तर स्पष्ट कीजिए।`,
      ]
    : [
        `Explain the core concept or rule behind ${shortTopic} clearly.`,
        `Give one clear example of ${shortTopic} and explain why it matters.`,
        `State the key types or main points of ${shortTopic} concisely.`,
        `Answer a practical viva question based on ${shortTopic}.`,
      ];

  const fresh = candidates.find(
    (q) =>
      !previousQuestions.some(
        (p) => String(p || "").trim().toLowerCase() === q.toLowerCase()
      )
  );

  return (
    fresh ||
    (isHindi
      ? `${shortTopic} (प्रश्न ${index}): इसका मुख्य अर्थ और उदाहरण बताइए।`
      : `${shortTopic} (Question ${index}): State its main meaning and give an example.`)
  );
};

// ======================================================
// GENERATE AI QUESTION
// ======================================================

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

  const previousQuestions = safeHistory
    .map((item) => String(item?.question || "").trim())
    .filter(Boolean);

  if (
    isEnglishCommunicationViva(viva) ||
    /ask only 1 at a time/i.test(selectedTopic)
  ) {
    const vocabQ = buildVocabQuestion(selectedTopic, previousQuestions);
    if (vocabQ) {
      return {
        topic: "Vocabulary Challenge",
        question: vocabQ,
      };
    }
  }

  const hindiMode = isHindiSubjectOrTopic(viva, selectedTopic);
  const languageRule = hindiMode
    ? "LANGUAGE RULE: Write the question cleanly in Hindi (Devanagari script) because this viva/topic is Hindi."
    : "LANGUAGE RULE: Write the question strictly in clear, natural English. Do NOT use Hindi, Hinglish, or French words.";

  const previousLower = new Set(
    previousQuestions.map((q) => q.trim().toLowerCase())
  );

  const messages = [
    {
      role: "system",
      content: `
You are an experienced Indian school teacher conducting an oral viva.
Generate EXACTLY ONE short, self-contained viva question.
${languageRule}
Never dump lists or instructions. Return ONLY valid JSON.
`.trim(),
    },
    {
      role: "user",
      content: `
Class: ${viva?.class_name || "N/A"}
Subject: ${viva?.subject || "General"}
Difficulty: ${viva?.difficulty || "Medium"}
Assigned Topic: ${selectedTopic.slice(0, 600)}
Times Asked: ${timesAsked}
Previously asked questions: ${JSON.stringify(previousQuestions.slice(-15))}

Return ONLY valid JSON:
{
  "topic": "Short topic label",
  "question": "One short, clear spoken viva question"
}
`.trim(),
    },
  ];

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const content = await callGroq(messages, 250, true);
      const result = parseAIResponse(content);
      const question = String(result?.question || "").trim();

      const looksLikeDump =
        /ask only 1 at a time/i.test(question) ||
        question.length > 260 ||
        /\b1\s+\w+.*\b2\s+\w+.*\b3\s+\w+/s.test(question);

      if (question && !looksLikeDump && !previousLower.has(question.toLowerCase())) {
        return {
          topic: String(result?.topic || selectedTopic).slice(0, 80),
          question,
        };
      }
    } catch (err) {
      console.error(`generateQuestion attempt ${attempt + 1} failed:`, err?.message);
    }
  }

  return {
    topic: String(selectedTopic).slice(0, 80),
    question: buildFallbackQuestion(
      selectedTopic,
      previousQuestions,
      safeHistory.length + 1,
      viva
    ),
  };
};

// ======================================================
// EVALUATE STUDENT ANSWER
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

const evaluateAnswer = async (question, answer, viva) => {
  const questionMaxScore = DEFAULT_MAX_SCORE;
  const cleanAns = String(answer || "").trim();

  const messages = [
    {
      role: "system",
      content: `
You are a strict but fair school viva examiner.
Evaluate the student's spoken answer out of ${questionMaxScore} marks.
Accept minor STT/spelling/pronunciation errors if the intended meaning is clear.
Never use the word "feedback" inside feedback.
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
    {
      role: "user",
      content: `
Subject: ${viva?.subject || "English Communication"}
Class: ${viva?.class_name || "N/A"}
Question: ${question}
Student Answer: ${cleanAns || "[No answer provided]"}
`.trim(),
    },
  ];

  let result = null;
  try {
    const content = await callGroq(messages, 500, true);
    result = parseAIResponse(content);
  } catch (err) {
    console.error("evaluateAnswer fallback:", err?.message);
  }

  const rawScore = Number(result?.score);
  const score = Number.isFinite(rawScore)
    ? Math.round(Math.min(questionMaxScore, Math.max(0, rawScore)) * 100) / 100
    : 0;

  return {
    score,
    maxScore: questionMaxScore,
    feedback:
      String(result?.feedback || "")
        .replace(/\bfeedbacks?\b/gi, "")
        .trim() ||
      (score > 0
        ? "Good attempt. Keep your answer clear and concise."
        : "Try to state the exact meaning clearly."),
    expectedAnswer: String(result?.expectedAnswer || "").trim(),
    isCorrect: normalizeBoolean(result?.isCorrect, score >= questionMaxScore * 0.6),
    requiresReview: normalizeBoolean(result?.requiresReview, false),
  };
};

// ======================================================
// 1. GET AVAILABLE VIVAS
// ======================================================

exports.getAvailableVivas = async (req, res) => {
  try {
    const studentId = getStudentId(req);
    if (!studentId) {
      return res.status(400).json({ success: false, message: "Valid student ID required" });
    }

    const className = await getStudentClass(studentId);
    if (!className) {
      return res.status(404).json({ success: false, message: "Student class not found" });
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
      return res.status(400).json({ success: false, message: "Invalid student or viva ID" });
    }

    const className = await getStudentClass(studentId);
    if (!className) {
      return res.status(404).json({ success: false, message: "Student class not found" });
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
      return res.status(404).json({ success: false, message: "Viva unavailable or expired" });
    }

    const viva = vivaResult.rows[0];
    const totalQuestions = Number(viva.total_questions);

    if (!Number.isInteger(totalQuestions) || totalQuestions < 1 || totalQuestions > MAX_QUESTIONS) {
      return res.status(400).json({ success: false, message: "Invalid question configuration" });
    }

    const topics = await getVivaTopics(vivaId);
    const firstQuestion = await generateQuestion(viva, topics, []);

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
      return res.status(404).json({ success: false, message: "Viva is no longer available" });
    }

    const count = await client.query(
      `SELECT COUNT(*)::INTEGER AS total
       FROM student_viva_attempts
       WHERE viva_id = $1 AND student_id = $2`,
      [vivaId, studentId]
    );

    if (Number(count.rows[0].total) >= Number(lockedViva.rows[0].attempt_limit)) {
      await client.query("ROLLBACK");
      return res.status(403).json({ success: false, message: "Your Viva Already Done!" });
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
      [vivaId, studentId, totalQuestions, firstQuestion.question, firstQuestion.topic]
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
    if (client) await client.query("ROLLBACK").catch(() => {});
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
      return res.status(400).json({ success: false, message: "Invalid student or attempt ID" });
    }

    if (typeof answer !== "string" || !answer.trim() || answer.trim().length > MAX_ANSWER_LENGTH) {
      return res.status(400).json({ success: false, message: "Invalid answer" });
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
      return res.status(404).json({ success: false, message: "Active viva attempt not found" });
    }

    const attempt = result.rows[0];
    if (!attempt.current_question) {
      return res.status(400).json({ success: false, message: "No pending question" });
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
      return res.status(409).json({ success: false, message: "Question already submitted or changed" });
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
           total_score = COALESCE(total_score, 0) + $1,
           current_question = NULL,
           current_topic = NULL,
           current_question_number = NULL
       WHERE id = $2 AND student_id = $3
       RETURNING *`,
      [evaluation.score, attemptId, studentId]
    );

    await client.query("COMMIT");

    const totalQuestions = Number(attempt.total_questions) || 0;
    const hasMoreQuestions = questionNumber < totalQuestions;

    return res.json({
      success: true,
      message: "Answer evaluated successfully",
      questionNumber,
      evaluation,
      savedAnswer: saved.rows[0],
      attempt: updatedAttempt.rows[0],
      hasMoreQuestions,
      completed: !hasMoreQuestions,
    });
  } catch (error) {
    if (client) await client.query("ROLLBACK").catch(() => {});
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
  const rawStudentId = getStudentId(req) ?? req.body?.studentId ?? req.body?.student_id;
  const studentId = Number(rawStudentId);
  const imageBase64 = req.body?.imageBase64 || req.body?.image;
  const questionNumber = Number(req.body?.questionNumber || 0);

  try {
    if (!Number.isInteger(studentId) || studentId <= 0 || !Number.isInteger(attemptId) || attemptId <= 0 || !imageBase64) {
      return res.status(400).json({ success: false, message: "Valid studentId, attemptId, and imageBase64 are required" });
    }

    const attemptCheck = await db.query(
      `SELECT id, viva_id FROM student_viva_attempts WHERE id = $1 AND student_id = $2`,
      [attemptId, studentId]
    );

    if (!attemptCheck.rows.length) {
      return res.status(404).json({ success: false, message: "Viva attempt not found" });
    }

    const uploaded = await uploadSnapshotToAssignmentsBucket({
      attemptId,
      studentId,
      questionNumber,
      imageBase64,
    });

    await db.query(
      `INSERT INTO viva_proctor_snapshots
       (attempt_id, student_id, viva_id, question_number, storage_path, public_url)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [attemptId, studentId, attemptCheck.rows[0].viva_id, questionNumber, uploaded.path, uploaded.url]
    );

    return res.status(201).json({
      success: true,
      message: "Snapshot uploaded to assignments bucket",
      snapshot: uploaded,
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
        `SELECT storage_path FROM viva_proctor_snapshots WHERE attempt_id = $1`,
        [attemptId]
      );
      paths = rows.rows.map((r) => r.storage_path).filter(Boolean);
    }

    const result = await deleteSnapshotsFromAssignmentsBucket(paths);

    if (Number.isInteger(attemptId) && attemptId > 0 && result.paths.length) {
      await db.query(
        `DELETE FROM viva_proctor_snapshots WHERE attempt_id = $1 AND storage_path = ANY($2::text[])`,
        [attemptId, result.paths]
      );
    }

    return res.json({
      success: true,
      message: "Snapshots deleted from assignments bucket",
      ...result,
    });
  } catch (error) {
    return sendError(res, error, "Unable to delete snapshots");
  }
};

// ======================================================
// 4. GET NEXT QUESTION (/next)
// ======================================================

exports.getNextQuestion = async (req, res) => {
  let client;

  try {
    const studentId = getStudentId(req);
    const attemptId = Number(req.params.attemptId);

    if (!studentId || !Number.isInteger(attemptId) || attemptId <= 0) {
      return res.status(400).json({ success: false, message: "Invalid student or attempt ID" });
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
         AND a.student_id = $2`,
      [attemptId, studentId]
    );

    if (!result.rows.length) {
      return res.status(404).json({ success: false, message: "Viva attempt not found" });
    }

    const attempt = result.rows[0];
    const totalQuestions = Number(attempt.total_questions) || 0;
    const attemptedCount = Number(attempt.attempted_questions) || 0;
    const currentNum = Number(attempt.current_question_number) || 0;

    if (attempt.status === "Completed" || (totalQuestions > 0 && attemptedCount >= totalQuestions)) {
      await db.query(
        `UPDATE student_viva_attempts
         SET status = 'Completed',
             current_question = NULL,
             completed_at = COALESCE(completed_at, NOW())
         WHERE id = $1`,
        [attemptId]
      );
      return res.json({ success: true, completed: true, done: true });
    }

    if (attempt.current_question && attempt.current_question_number) {
      const safeQ = String(attempt.current_question).trim();
      const isDump = safeQ.length > 260 || /ask only 1 at a time/i.test(safeQ);
      if (!isDump) {
        return res.json({
          success: true,
          completed: false,
          done: false,
          question: safeQ,
          topic: String(attempt.current_topic || attempt.subject || "").slice(0, 80),
          questionNumber: Number(attempt.current_question_number),
          totalQuestions,
        });
      }
    }

    const history = await getAttemptHistory(attemptId);
    const topics = await getVivaTopics(attempt.viva_id);
    const nextQuestionData = await generateQuestion(attempt, topics, history);

    const nextQuestionNumber =
      totalQuestions > 0
        ? Math.min(totalQuestions, Math.max(attemptedCount + 1, currentNum + 1))
        : attemptedCount + 1;

    client = await db.connect();
    await client.query("BEGIN");

    const updatedAttemptRes = await client.query(
      `UPDATE student_viva_attempts
       SET current_question = $1,
           current_topic = $2,
           current_question_number = $3
       WHERE id = $4 AND student_id = $5 AND status = 'In Progress'
       RETURNING *`,
      [
        nextQuestionData.question,
        String(nextQuestionData.topic || attempt.subject || "").slice(0, 80),
        nextQuestionNumber,
        attemptId,
        studentId,
      ]
    );

    await client.query("COMMIT");
    const updated = updatedAttemptRes.rows[0] || attempt;

    return res.json({
      success: true,
      completed: false,
      done: false,
      question: updated.current_question || nextQuestionData.question,
      topic: updated.current_topic || nextQuestionData.topic,
      questionNumber: Number(updated.current_question_number) || nextQuestionNumber,
      totalQuestions,
    });
  } catch (error) {
    if (client) await client.query("ROLLBACK").catch(() => {});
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

    if (!studentId || !Number.isInteger(attemptId) || attemptId <= 0) {
      return res.status(400).json({ success: false, message: "Invalid student or attempt ID" });
    }

    client = await db.connect();
    await client.query("BEGIN");

    const attemptResult = await client.query(
      `SELECT * FROM student_viva_attempts WHERE id = $1 AND student_id = $2 FOR UPDATE`,
      [attemptId, studentId]
    );

    if (!attemptResult.rows.length) {
      await client.query("ROLLBACK");
      return res.status(404).json({ success: false, message: "Viva attempt not found" });
    }

    const attempt = attemptResult.rows[0];
    if (attempt.status === "Completed") {
      await client.query("COMMIT");
      return res.json({ success: true, message: "Viva already submitted", attemptId, status: "Completed" });
    }

    const answersResult = await client.query(
      `SELECT COUNT(*)::INTEGER AS answered_questions, COALESCE(SUM(score), 0) AS total_score
       FROM student_viva_answers WHERE attempt_id = $1`,
      [attemptId]
    );

    const answeredQuestions = Number(answersResult.rows[0].answered_questions);
    const totalQuestions = Number(attempt.total_questions);
    const totalScore = Math.round(Number(answersResult.rows[0].total_score) * 100) / 100;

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
      [answeredQuestions, totalScore, attemptId, studentId]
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
      percentage: maxScore > 0 ? Math.round((totalScore / maxScore) * 10000) / 100 : 0,
      attempt: updated.rows[0],
    });
  } catch (error) {
    if (client) await client.query("ROLLBACK").catch(() => {});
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
      return res.status(400).json({ success: false, message: "Valid student ID required" });
    }

    const result = await db.query(
      `SELECT a.*, v.title, v.subject, v.class_name
       FROM student_viva_attempts a
       JOIN admin_vivas v ON v.id = a.viva_id
       WHERE a.student_id = $1
       ORDER BY a.started_at DESC`,
      [studentId]
    );

    return res.json({ success: true, total: result.rows.length, history: result.rows });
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

    if (!studentId || !Number.isInteger(attemptId) || attemptId <= 0) {
      return res.status(400).json({ success: false, message: "Invalid student or attempt ID" });
    }

    const attemptResult = await db.query(
      `SELECT a.*, v.title, v.subject, v.class_name, v.difficulty
       FROM student_viva_attempts a
       JOIN admin_vivas v ON v.id = a.viva_id
       WHERE a.id = $1 AND a.student_id = $2`,
      [attemptId, studentId]
    );

    if (!attemptResult.rows.length) {
      return res.status(404).json({ success: false, message: "Viva report not found" });
    }

    const answersResult = await db.query(
      `SELECT * FROM student_viva_answers WHERE attempt_id = $1 ORDER BY question_number ASC`,
      [attemptId]
    );

    const snapRes = await db.query(
      `SELECT id, question_number, storage_path, public_url, created_at
       FROM viva_proctor_snapshots WHERE attempt_id = $1 ORDER BY id ASC`,
      [attemptId]
    );

    const attempt = attemptResult.rows[0];
    const answers = answersResult.rows;
    const snapshots = snapRes.rows;
    const totalQuestions = Number(attempt.total_questions);
    const totalScore =
      Math.round(answers.reduce((sum, item) => sum + Number(item.score || 0), 0) * 100) / 100;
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
        percentage: maxScore > 0 ? Math.round((totalScore / maxScore) * 10000) / 100 : 0,
      },
    });
  } catch (error) {
    return sendError(res, error, "Unable to fetch viva report");
  }
};