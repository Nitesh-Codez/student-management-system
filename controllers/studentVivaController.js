const db = require("../db");

// ======================================================
// CONFIGURATION
// ======================================================

const GROQ_API_KEY = (process.env.GROQ_API_KEY || "").trim();
const GROQ_MODEL = (
    process.env.GROQ_MODEL || "openai/gpt-oss-20b"
).trim();

const MAX_SCORE = 10;
const MAX_ANSWER_LENGTH = 5000;
const MAX_QUESTION_LENGTH = 1000;
const MAX_QUESTIONS = 50;

// ======================================================
// COMMON HELPERS
// ======================================================

const getStudentId = (req) => {
    const id =
        req.user?.id ||
        req.body?.studentId ||
        req.body?.student_id ||
        req.query?.studentId ||
        req.query?.student_id;

    if (!id || !Number.isInteger(Number(id)) || Number(id) <= 0) {
        return null;
    }

    return Number(id);
};

const getStudentClass = async (studentId) => {
    const result = await db.query(
        "SELECT class FROM students WHERE id = $1",
        [studentId]
    );

    return result.rows[0]?.class || null;
};

const rollback = async (client) => {
    if (!client) return;

    try {
        await client.query("ROLLBACK");
    } catch (error) {
        console.error("Rollback error:", error.message);
    }
};

const isRetryableAIError = (error) => {
    const status = Number(error?.status || error?.code);
    return [429, 500, 502, 503, 504].includes(status);
};

const handleControllerError = (res, error, message) => {
    console.error(message, {
        message: error?.message,
        status: error?.status,
        code: error?.code
    });

    if (isRetryableAIError(error)) {
        return res.status(503).json({
            success: false,
            message: "AI service is temporarily busy. Please try again.",
            code: "AI_SERVICE_UNAVAILABLE"
        });
    }

    return res.status(500).json({
        success: false,
        message,
        error: error?.message
    });
};

// ======================================================
// GROQ GENERATION & PARSING
// ======================================================

const extractGroqText = (data) => {
    const msg = data?.choices?.[0]?.message;
    if (!msg) return "";

    if (typeof msg.content === "string" && msg.content.trim()) {
        return msg.content.trim();
    }

    if (Array.isArray(msg.content)) {
        const joined = msg.content
            .map((part) => (typeof part === "string" ? part : part?.text || ""))
            .join(" ")
            .trim();
        if (joined) return joined;
    }

    if (typeof data?.choices?.[0]?.text === "string" && data.choices[0].text.trim()) {
        return data.choices[0].text.trim();
    }

    return "";
};

const generateContent = async (messages, maxTokens = 800) => {
    if (!GROQ_API_KEY) {
        throw new Error("GROQ_API_KEY is not configured on backend");
    }

    for (let attempt = 0; attempt < 2; attempt++) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 15000);

        try {
            const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Authorization: `Bearer ${GROQ_API_KEY}`
                },
                body: JSON.stringify({
    model: GROQ_MODEL,
    messages,
    temperature: 0.5,
    max_completion_tokens: maxTokens,
    include_reasoning: false,
    response_format: {
        type: "json_object"
    }
}),
                signal: controller.signal
            });

            const data = await res.json().catch(() => ({}));
            if (!res.ok) {
                const err = new Error(data?.error?.message || `Groq HTTP ${res.status}`);
                err.status = res.status;
                throw err;
            }

            const text = extractGroqText(data);
            if (text) {
                return text;
            }
        } finally {
            clearTimeout(timer);
        }
    }

    throw new Error("Groq returned an empty response");
};

const extractJSON = (text) => {
    if (typeof text !== "string" || !text.trim()) {
        throw new Error("Empty AI response");
    }

    const cleaned = text
        .replace(/```json/gi, "")
        .replace(/```/g, "")
        .trim();

    const startObj = cleaned.indexOf("{");
    const endObj = cleaned.lastIndexOf("}");
    const startArr = cleaned.indexOf("[");
    const endArr = cleaned.lastIndexOf("]");

    let rawSlice = "";
    if (startArr !== -1 && endArr > startArr && (startObj === -1 || startArr < startObj)) {
        rawSlice = cleaned.slice(startArr, endArr + 1);
    } else if (startObj !== -1 && endObj > startObj) {
        rawSlice = cleaned.slice(startObj, endObj + 1);
    } else {
        throw new Error("Invalid AI JSON response");
    }

    try {
        return JSON.parse(rawSlice);
    } catch {
        throw new Error("AI returned malformed JSON");
    }
};

// ======================================================
// VALIDATE GENERATED QUESTION
// ======================================================

const validateQuestion = (data, topics) => {
    if (
        typeof data?.topic !== "string" ||
        typeof data?.question !== "string"
    ) {
        throw new Error("AI returned invalid question structure");
    }

    const matchedTopic = topics.find(
        (topic) =>
            topic.trim().toLowerCase() ===
            data.topic.trim().toLowerCase()
    );

    const question = data.question.trim();

    if (!matchedTopic) {
        throw new Error("AI generated a topic outside admin configuration");
    }

    if (!question || question.length > MAX_QUESTION_LENGTH) {
        throw new Error("Invalid generated question");
    }

    return {
        topic: matchedTopic,
        question
    };
};

// ======================================================
// GET ADMIN CONFIGURED TOPICS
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
        throw new Error("No topics configured for this viva");
    }

    return topics;
};

// ======================================================
// GENERATE FIRST QUESTION
// ======================================================

const generateFirstQuestion = async (viva, topics) => {
    const messages = [
        {
            role: "system",
            content:
                "You are an experienced school teacher conducting a real conversational oral viva. Return ONLY valid JSON."
        },
        {
            role: "user",
            content: `
CLASS: ${viva.class_name}
SUBJECT: ${viva.subject}
DIFFICULTY: ${viva.difficulty}

ADMIN CONFIGURED TOPICS:
${JSON.stringify(topics)}

Generate ONLY ONE first viva question using one of the configured topics.
Return ONLY valid JSON:
{
    "topic": "Exact configured topic",
    "question": "Your generated question"
}
`.trim()
        }
    ];

    const raw = await generateContent(messages, 450);
    return validateQuestion(extractJSON(raw), topics);
};

// ======================================================
// GENERATE NEXT CONVERSATIONAL QUESTION
// ======================================================

const generateNextQuestion = async (
    viva,
    topics,
    history,
    previousQuestion,
    previousTopic
) => {
    const usedQuestions = history.map((item) => item.question);
    const answeredTopics = history.map((item) => item.topic_name);

    const messages = [
        {
            role: "system",
            content:
                "You are an intelligent school teacher conducting a real-time conversational oral viva. Return ONLY valid JSON."
        },
        {
            role: "user",
            content: `
Class: ${viva.class_name}
Subject: ${viva.subject}
Difficulty: ${viva.difficulty}

ADMIN CONFIGURED TOPICS:
${JSON.stringify(topics)}

PREVIOUS QUESTION:
${previousQuestion}

PREVIOUS TOPIC:
${previousTopic}

STUDENT'S COMPLETE PREVIOUS ANSWERS AND EVALUATIONS:
${JSON.stringify(history)}

ALREADY ASKED QUESTIONS:
${JSON.stringify(usedQuestions)}

TOPICS ALREADY COVERED:
${JSON.stringify(answeredTopics)}

Generate EXACTLY ONE next question based on the student's previous response and configured topics.
Return ONLY valid JSON:
{
    "topic": "Exact configured topic",
    "question": "New conversational viva question"
}
`.trim()
        }
    ];

    const raw = await generateContent(messages, 500);
    return validateQuestion(extractJSON(raw), topics);
};

// ======================================================
// EVALUATE SINGLE ANSWER
// ======================================================

const evaluateAnswer = async (question, answer, viva) => {
    const messages = [
        {
            role: "system",
            content:
                "You are an experienced school teacher evaluating a student's viva answer out of 10. Return ONLY valid JSON."
        },
        {
            role: "user",
            content: `
Class: ${viva.class_name}
Subject: ${viva.subject}
Difficulty: ${viva.difficulty}

QUESTION:
${question}

STUDENT ANSWER:
${answer}

Score between 0 and 10. Give partial marks for partially correct answers, 0 for unrelated answers, and fair marks for short accurate answers.
Return ONLY valid JSON:
{
    "score": 0,
    "feedback": "Constructive feedback",
    "isCorrect": false
}
`.trim()
        }
    ];

    const raw = await generateContent(messages, 450);
    const data = extractJSON(raw);
    const score = Number(data.score);

    if (
        !Number.isFinite(score) ||
        score < 0 ||
        score > MAX_SCORE ||
        typeof data.feedback !== "string" ||
        !data.feedback.trim() ||
        typeof data.isCorrect !== "boolean"
    ) {
        throw new Error("Invalid AI evaluation");
    }

    return {
        score: Math.round(score * 100) / 100,
        feedback: data.feedback.trim(),
        isCorrect: data.isCorrect
    };
};

// ======================================================
// EVALUATE ALL Q&A IN ONE BATCH
// ======================================================

const evaluateBatchAnswers = async (qaItems, viva, configuredTopics = []) => {
    const messages = [
        {
            role: "system",
            content:
                "You are an experienced school teacher grading a student's complete viva. Each item is scored from 0 to 10. Return ONLY valid JSON."
        },
        {
            role: "user",
            content: `
Class: ${viva.class_name || "10th"}
Subject: ${viva.subject || "General"}
Difficulty: ${viva.difficulty || "Medium"}
Configured Topics: ${JSON.stringify(configuredTopics)}

Evaluate every question-answer pair below:
${JSON.stringify(qaItems)}

Rules:
1. Return an array of length ${qaItems.length}, one object per item in exact order.
2. "score" must be a number between 0 and 10 (partial marks allowed; 0 for unrelated/empty).
3. "feedback" must be short, clear, and constructive.
4. "isCorrect" must be boolean (true if substantially correct).

Return ONLY valid JSON in this exact format:
{
    "evaluations": [
        {
            "question_number": 1,
            "score": 7,
            "feedback": "Good explanation.",
            "isCorrect": true
        }
    ]
}
`.trim()
        }
    ];

    const raw = await generateContent(messages, Math.max(600, qaItems.length * 180));
    const parsed = extractJSON(raw);
    const list = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.evaluations)
        ? parsed.evaluations
        : null;

    if (!list || list.length !== qaItems.length) {
        throw new Error("Batch evaluation count mismatch");
    }

    return list.map((item, idx) => {
        const rawScore = Number(item?.score);
        const safeScore = Number.isFinite(rawScore)
            ? Math.max(0, Math.min(MAX_SCORE, Math.round(rawScore * 100) / 100))
            : 0;

        return {
            question_number: qaItems[idx].question_number,
            score: safeScore,
            feedback:
                typeof item?.feedback === "string" && item.feedback.trim()
                    ? item.feedback.trim()
                    : "Answer recorded.",
            isCorrect:
                typeof item?.isCorrect === "boolean"
                    ? item.isCorrect
                    : safeScore >= 6
        };
    });
};

// ======================================================
// NORMALIZE SUBMITTED Q&A PAYLOAD
// ======================================================

const normalizeSubmittedQa = (body = {}, defaultTopic = "General") => {
    if (Array.isArray(body.qa) && body.qa.length > 0) {
        return body.qa.map((item, index) => ({
            question_number: Number(item?.question_number) || index + 1,
            topic_name: String(item?.topic || item?.topic_name || defaultTopic).trim() || defaultTopic,
            question: String(item?.question || "").trim(),
            answer: String(item?.answer ?? item?.student_answer ?? "").trim()
        }));
    }

    const questions = Array.isArray(body.questions) ? body.questions : [];
    const answers = Array.isArray(body.answers) ? body.answers : [];
    const len = Math.max(questions.length, answers.length);

    const pairs = [];
    for (let i = 0; i < len; i++) {
        pairs.push({
            question_number: i + 1,
            topic_name: defaultTopic,
            question: String(questions[i] ?? "").trim(),
            answer: String(answers[i] ?? "").trim()
        });
    }
    return pairs;
};

// ======================================================
// 1. GET AVAILABLE VIVAS
// ======================================================

exports.getAvailableVivas = async (req, res) => {
    try {
        const studentId = getStudentId(req);

        if (!studentId) {
            return res.status(400).json({
                success: false,
                message: "Valid studentId is required"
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
             WHERE LOWER(TRIM(v.class_name)) =
                   LOWER(TRIM($1))
               AND LOWER(TRIM(v.status)) = 'active'
               AND v.end_date >= CURRENT_DATE
             GROUP BY v.id
             ORDER BY v.start_date ASC`,
            [String(className)]
        );

        return res.json({
            success: true,
            studentId,
            studentClass: className,
            total: result.rows.length,
            vivas: result.rows
        });
    } catch (error) {
        return handleControllerError(
            res, error, "Unable to fetch available vivas"
        );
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
                message: "Viva is unavailable or expired"
            });
        }

        const viva = vivaResult.rows[0];
        const quantity = Number(viva.total_questions);

        if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_QUESTIONS) {
            return res.status(400).json({
                success: false,
                message: "Invalid viva question quantity"
            });
        }

        const topics = await getVivaTopics(vivaId);
        const firstQuestion = await generateFirstQuestion(viva, topics);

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
                message: "Viva is unavailable or expired"
            });
        }

        const countResult = await client.query(
            `SELECT COUNT(*)::INTEGER AS attempts
             FROM student_viva_attempts
             WHERE viva_id = $1
               AND student_id = $2`,
            [vivaId, studentId]
        );

        if (Number(countResult.rows[0].attempts) >= Number(lockedViva.rows[0].attempt_limit)) {
            await client.query("ROLLBACK");
            return res.status(403).json({
                success: false,
                message: "Viva attempt limit reached"
            });
        }

        const attemptResult = await client.query(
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
                quantity,
                firstQuestion.question,
                firstQuestion.topic
            ]
        );

        await client.query("COMMIT");

        return res.status(201).json({
            success: true,
            message: "AI Viva started successfully",
            attemptId: attemptResult.rows[0].id,
            question: firstQuestion.question,
            topic: firstQuestion.topic,
            questionNumber: 1,
            totalQuestions: quantity
        });
    } catch (error) {
        if (client) {
            await rollback(client);
        }
        return handleControllerError(
            res, error, "Unable to start viva"
        );
    } finally {
        if (client) client.release();
    }
};

// ======================================================
// 3. SUBMIT SINGLE ANSWER AND EVALUATE
// ======================================================

// ======================================================
// GROQ CONFIGURATION
// ======================================================



const GROQ_API_URL =
    "https://api.groq.com/openai/v1/chat/completions";


// ======================================================
// COMMON GROQ JSON REQUEST
// ======================================================

async function groqJSON(systemPrompt, userPrompt, maxTokens = 700) {

    if (!GROQ_API_KEY) {
        const error = new Error("GROQ_API_KEY is missing");
        error.code = "GROQ_CONFIG_MISSING";
        throw error;
    }

    const controller = new AbortController();

    const timeout = setTimeout(() => {
        controller.abort();
    }, 25000);

    try {

        const response = await fetch(GROQ_API_URL, {
            method: "POST",

            headers: {
                "Authorization": `Bearer ${GROQ_API_KEY}`,
                "Content-Type": "application/json"
            },

            signal: controller.signal,

            body: JSON.stringify({
                model: GROQ_MODEL,

                messages: [
                    {
                        role: "system",
                        content: systemPrompt
                    },
                    {
                        role: "user",
                        content: userPrompt
                    }
                ],

                temperature: 0.3,
                max_completion_tokens: maxTokens,
                reasoning_effort: "low",

                response_format: {
                    type: "json_object"
                }
            })
        });

        const responseText = await response.text();

        let data;

        try {
            data = JSON.parse(responseText);
        } catch {
            data = { raw: responseText };
        }

        if (!response.ok) {

            const error = new Error(
                data?.error?.message ||
                `Groq API failed with status ${response.status}`
            );

            error.code = "GROQ_API_ERROR";
            error.status = response.status;

            throw error;
        }

        const content = data?.choices?.[0]?.message?.content;

        if (!content || typeof content !== "string") {
            const error = new Error("Groq returned empty response");
            error.code = "GROQ_EMPTY_RESPONSE";
            throw error;
        }

        let parsed;

        try {

            const cleaned = content
                .replace(/^```json\s*/i, "")
                .replace(/^```\s*/i, "")
                .replace(/\s*```$/, "")
                .trim();

            parsed = JSON.parse(cleaned);

        } catch {

            const error = new Error(
                "Groq returned invalid JSON response"
            );

            error.code = "GROQ_INVALID_JSON";
            throw error;
        }

        return parsed;

    } catch (error) {

        if (error.name === "AbortError") {
            error.code = "GROQ_TIMEOUT";
            error.message = "Groq request timed out";
        }

        throw error;

    } finally {
        clearTimeout(timeout);
    }
}


// ======================================================
// NORMALIZE ADMIN TOPICS
// Supports string and object topic formats
// ======================================================

function normalizeVivaTopics(topics) {

    if (!Array.isArray(topics)) {
        return [];
    }

    return topics
        .map(topic => {

            if (typeof topic === "string") {
                return topic.trim();
            }

            return String(
                topic.topic_name ||
                topic.topic ||
                topic.name ||
                topic.title ||
                ""
            ).trim();

        })
        .filter(Boolean);
}


// ======================================================
// 1. EVALUATE STUDENT ANSWER USING GROQ
// ======================================================

async function evaluateAnswerWithGroq(
    question,
    studentAnswer,
    attempt
) {

    const maxScore = Number(MAX_SCORE) || 10;

    const systemPrompt = `
You are an experienced school viva examiner.

Evaluate a student's spoken or written answer fairly.

Rules:
1. Evaluate only according to the given question.
2. Consider the student's class, subject and difficulty.
3. Accept correct answers even if wording is different.
4. Give partial marks for partially correct answers.
5. Do not require exact textbook wording.
6. Do not penalize minor grammar or spelling mistakes if meaning is clear.
7. Do not award marks for unrelated answers.
8. Never invent facts.
9. Give short, constructive feedback.
10. Return only valid JSON.

Required JSON format:

{
  "score": 0,
  "isCorrect": false,
  "feedback": "Short evaluation feedback"
}

Score must be between 0 and ${maxScore}.
`;

    const userPrompt = JSON.stringify({

        subject: attempt.subject || "General",

        class: attempt.class_name || "Not specified",

        difficulty: attempt.difficulty || "Medium",

        question,

        studentAnswer,

        maximumMarks: maxScore

    });

    const result = await groqJSON(
        systemPrompt,
        userPrompt,
        500
    );

    const rawScore = Number(result.score);

    if (!Number.isFinite(rawScore)) {
        throw new Error("Invalid score returned by Groq");
    }

    const score = Math.round(
        Math.min(maxScore, Math.max(0, rawScore)) * 10
    ) / 10;

    return {

        score,

        maxScore,

        isCorrect:
            typeof result.isCorrect === "boolean"
                ? result.isCorrect
                : score >= maxScore * 0.6,

        feedback:
            String(
                result.feedback ||
                "Your answer has been evaluated."
            ).slice(0, 1000)

    };
}


// ======================================================
// 2. GENERATE NEXT QUESTION USING GROQ
// Works for first question also when history is empty.
// ======================================================

async function generateNextQuestionWithGroq(
    attempt,
    topics,
    history = []
) {

    const topicNames = normalizeVivaTopics(topics);

    if (!topicNames.length) {
        throw new Error(
            "No active viva topics found for this examination"
        );
    }

    const previousHistory = Array.isArray(history)
        ? history
        : [];

    const previouslyAsked = previousHistory.map(item => ({
        question: item.question,
        topic: item.topic_name
    }));

    const usedTopics = new Set(
        previouslyAsked.map(item =>
            String(item.topic || "").toLowerCase()
        )
    );

    const unusedTopics = topicNames.filter(topic =>
        !usedTopics.has(topic.toLowerCase())
    );

    // Prefer topics not previously covered.
    const availableTopics = unusedTopics.length
        ? unusedTopics
        : topicNames;

    const systemPrompt = `
You are Smart Students Classes AI Viva Examiner.

Generate exactly ONE new viva question.

Rules:
1. Ask only one question.
2. Use the given subject and admin-approved topics.
3. Match the student's class and difficulty.
4. Use simple, clear language.
5. Make questions appropriate for oral examination.
6. Never repeat a previously asked question.
7. Prefer topics that have not been covered.
8. Do not generate answers or explanations.
9. Do not ask multiple questions in one response.
10. Return valid JSON only.

Required format:

{
  "question": "Your question here",
  "topic": "Exact topic name from the provided list"
}
`;

    const userPrompt = JSON.stringify({

        subject: attempt.subject,

        class: attempt.class_name,

        difficulty: attempt.difficulty || "Medium",

        allowedTopics: availableTopics,

        previouslyAsked,

        totalQuestions: Number(attempt.total_questions),

        answeredQuestions: previousHistory.length,

        nextQuestionNumber: previousHistory.length + 1

    });

    // Retry once if Groq generates a repeated question.
    for (let attemptNo = 0; attemptNo < 2; attemptNo++) {

        const result = await groqJSON(
            systemPrompt,
            userPrompt,
            500
        );

        const question = String(
            result.question || ""
        ).trim();

        if (!question || question.length > 600) {
            throw new Error("Invalid question generated by Groq");
        }

        const normalizedQuestion = question
            .toLowerCase()
            .replace(/[^\p{L}\p{N}]+/gu, " ")
            .trim();

        const isDuplicate = previouslyAsked.some(item => {

            const oldQuestion = String(item.question || "")
                .toLowerCase()
                .replace(/[^\p{L}\p{N}]+/gu, " ")
                .trim();

            return oldQuestion === normalizedQuestion;

        });

        if (isDuplicate) {
            continue;
        }

        const requestedTopic = String(
            result.topic || ""
        ).trim();

        const matchedTopic = topicNames.find(topic =>
            topic.toLowerCase() === requestedTopic.toLowerCase()
        );

        return {

            question,

            topic: matchedTopic || availableTopics[0]

        };
    }

    throw new Error(
        "Groq generated a repeated question. Please retry."
    );
}
