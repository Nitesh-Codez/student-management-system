const db = require("../db");
const { createClient } = require("@supabase/supabase-js");

// ======================================================
// CONFIGURATION
// ======================================================

const GROQ_API_KEY = (process.env.GROQ_API_KEY || "").trim();
const GROQ_MODEL = (
    process.env.GROQ_MODEL || "openai/gpt-oss-20b"
).trim();

const DEFAULT_MAX_SCORE = 10;
const MAX_QUESTIONS = 50;
const MAX_ANSWER_LENGTH = 5000;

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

    return Number.isInteger(studentId) && studentId > 0
        ? studentId
        : null;
};

const getQuestionMaxScore = (viva) => {
    const perQ = Number(viva?.marks_per_question ?? viva?.question_marks);
    if (Number.isFinite(perQ) && perQ > 0) {
        return Math.round(perQ * 100) / 100;
    }

    const totalMarks = Number(viva?.total_marks ?? viva?.max_marks);
    const totalQ = Number(viva?.total_questions);
    if (Number.isFinite(totalMarks) && totalMarks > 0 && Number.isInteger(totalQ) && totalQ > 0) {
        return Math.round((totalMarks / totalQ) * 100) / 100;
    }

    return DEFAULT_MAX_SCORE;
};

const sendError = (res, error, message) => {
    console.error(message, error?.message || error);

    const status = Number(error?.status);

    if ([429, 500, 502, 503, 504].includes(status)) {
        return res.status(503).json({
            success: false,
            message: "AI service is temporarily unavailable. Please try again."
        });
    }

    return res.status(500).json({
        success: false,
        message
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
    imageBase64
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
    const filePath = `viva-snapshots/student-${studentId}/attempt-${attemptId}/q${questionNumber || 0}-${Date.now()}.jpg`;

    const { error: uploadError } = await supabase.storage
        .from(BUCKET)
        .upload(filePath, buffer, {
            contentType: "image/jpeg",
            upsert: false
        });

    if (uploadError) {
        throw new Error(uploadError.message || "Supabase upload failed");
    }

    const { data: publicUrlData } = supabase.storage
        .from(BUCKET)
        .getPublicUrl(filePath);

    return {
        path: filePath,
        url: publicUrlData?.publicUrl || ""
    };
};

const deleteSnapshotsFromAssignmentsBucket = async (paths = []) => {
    const validPaths = (Array.isArray(paths) ? paths : [])
        .map((p) => String(p || "").trim())
        .filter(Boolean);

    if (!validPaths.length) {
        return { deletedCount: 0, paths: [] };
    }

    const { error } = await supabase.storage
        .from(BUCKET)
        .remove(validPaths);

    if (error) {
        throw new Error(error.message || "Failed to delete photos from bucket");
    }

    return {
        deletedCount: validPaths.length,
        paths: validPaths
    };
};

// ======================================================
// GROQ AI SERVICE
// ======================================================

const callGroq = async (messages, maxTokens = 900, expectJson = false) => {
    if (!GROQ_API_KEY) {
        throw new Error("GROQ_API_KEY is missing");
    }

    for (let attempt = 0; attempt < 2; attempt++) {
        const controller = new AbortController();
        const timeout = setTimeout(
            () => controller.abort(),
            30000
        );

        try {
            const payload = {
                model: GROQ_MODEL,
                messages,
                temperature: 0.6,
                max_tokens: maxTokens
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
                        Authorization: `Bearer ${GROQ_API_KEY}`
                    },
                    body: JSON.stringify(payload),
                    signal: controller.signal
                }
            );

            const data = await response.json().catch(() => ({}));

            if (!response.ok) {
                const error = new Error(
                    data?.error?.message || "Groq API failed"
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
        } finally {
            clearTimeout(timeout);
        }
    }

    throw new Error("Empty Groq response");
};

// ======================================================
// JSON PARSER
// ======================================================

const parseAIResponse = (content) => {
    const cleaned = content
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
// GET ADMIN TOPICS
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
        .map(row => row.topic_name?.trim())
        .filter(Boolean);

    if (!topics.length) {
        throw new Error("No topics assigned to this viva");
    }

    return topics;
};

// ======================================================
// GENERATE AI QUESTION
// ======================================================

const generateQuestion = async (viva, topics, history = []) => {
    const topicCounts = {};

    topics.forEach(topic => {
        topicCounts[topic] = 0;
    });

    history.forEach(item => {
        if (topicCounts[item.topic_name] !== undefined) {
            topicCounts[item.topic_name]++;
        }
    });

    const minCount = Math.min(...Object.values(topicCounts));

    const availableTopics = topics.filter(
        topic => topicCounts[topic] === minCount
    );

    const selectedTopic = availableTopics[
        Math.floor(Math.random() * availableTopics.length)
    ];

    const previousQuestions = history.map(
        item => item.question
    );

    const messages = [
        {
            role: "system",
            content: `
You are an experienced school teacher conducting an oral viva.

Generate exactly ONE educational viva question.

Rules:
1. Ask only about the provided topic.
2. Match the student's class and difficulty.
3. Never repeat previous questions.
4. Ask clear and natural questions.
5. Do not provide the answer.
6. Return only valid JSON.
`
        },
        {
            role: "user",
            content: `
Class: ${viva.class_name}
Subject: ${viva.subject}
Difficulty: ${viva.difficulty}

Assigned Topic: ${selectedTopic}

Previously asked questions:
${JSON.stringify(previousQuestions)}

Student answer history:
${JSON.stringify(history.map(item => ({
                question: item.question,
                answer: item.student_answer,
                score: item.score
            })))}

Generate one fresh question from the assigned topic.

Return:
{
    "topic": "${selectedTopic}",
    "question": "Generated question"
}
`
        }
    ];

    const content = await callGroq(messages, 900, true);
    const result = parseAIResponse(content);

    const matchedTopic =
        topics.find(
            topic =>
                topic.toLowerCase() ===
                String(result.topic || "").trim().toLowerCase()
        ) || selectedTopic;

    const question = String(result.question || "").trim();

    if (!question || question.length > 1000) {
        throw new Error("Invalid AI generated question");
    }

    const repeated = previousQuestions.some(
        previous =>
            previous.trim().toLowerCase() === question.toLowerCase()
    );

    if (repeated) {
        throw new Error("AI generated a repeated question");
    }

    return {
        topic: matchedTopic,
        question
    };
};

// ======================================================
// EVALUATE STUDENT ANSWER (FAIR GRADING + EXPECTED ANSWER)
// ======================================================

const evaluateAnswer = async (question, answer, viva) => {
    const questionMaxScore = getQuestionMaxScore(viva);

    const messages = [
        {
            role: "system",
            content: `
You are a friendly, encouraging, and fair school viva examiner.

Evaluate the student's answer out of ${questionMaxScore}.

Rules:
1. Avoid overly strict grading or exact-wording demands.
2. If the student gives a related, relevant, or partially correct point (even without exact textbook wording), award fair partial marks (for example, around 25% to 45% of ${questionMaxScore} when a relevant concept or related point is mentioned).
3. Accept short, spoken, or simple answers if the core idea is understandable.
4. Only award 0 if the answer is completely empty or completely off-topic/unrelated.
5. Feedback must be short, friendly, and constructive like a helpful viva teacher.
6. Also provide "expectedAnswer": a concise, clear model/correct answer for the student to learn from.

Return ONLY valid JSON.
`
        },
        {
            role: "user",
            content: `
Class: ${viva.class_name}
Subject: ${viva.subject}
Difficulty: ${viva.difficulty}
Maximum Marks for this Question: ${questionMaxScore}

Question:
${question}

Student Answer:
${answer || "[No answer provided]"}

Return:
{
    "score": 3,
    "feedback": "Good related attempt! You touched on the key idea; adding a bit more detail will boost your score.",
    "expectedAnswer": "Concise accurate answer for this question.",
    "isCorrect": true
}
`
        }
    ];

    const content = await callGroq(messages, 900, true);
    const result = parseAIResponse(content);

    const score = Number(result.score);

    if (
        !Number.isFinite(score) ||
        score < 0 ||
        score > questionMaxScore ||
        typeof result.feedback !== "string" ||
        typeof result.isCorrect !== "boolean"
    ) {
        throw new Error("Invalid AI evaluation");
    }

    return {
        score: Math.round(score * 100) / 100,
        maxScore: questionMaxScore,
        feedback: result.feedback.trim(),
        expectedAnswer: String(result.expectedAnswer || "").trim(),
        isCorrect: result.isCorrect
    };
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
            question_max_score: getQuestionMaxScore(row),
            total_max_score:
                Math.round(
                    getQuestionMaxScore(row) *
                        (Number(row.total_questions) || 0) *
                        100
                ) / 100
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
            `SELECT a.*, v.total_marks, v.marks_per_question
             FROM student_viva_attempts a
             JOIN admin_vivas v ON v.id = a.viva_id
             WHERE a.viva_id = $1
               AND a.student_id = $2
               AND a.status = 'In Progress'
             ORDER BY a.id DESC
             LIMIT 1`,
            [vivaId, studentId]
        );

        if (existing.rows.length) {
            const attempt = existing.rows[0];
            const perQMax = getQuestionMaxScore(attempt);

            return res.json({
                success: true,
                message: "Existing viva resumed",
                attemptId: attempt.id,
                question: attempt.current_question,
                topic: attempt.current_topic,
                questionNumber: attempt.current_question_number,
                totalQuestions: attempt.total_questions,
                questionMaxScore: perQMax,
                totalMaxScore:
                    Math.round(perQMax * Number(attempt.total_questions) * 100) /
                    100,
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
        const perQMax = getQuestionMaxScore(viva);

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
            questionMaxScore: perQMax,
            totalMaxScore:
                Math.round(perQMax * totalQuestions * 100) / 100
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
                v.total_marks,
                v.marks_per_question,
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
        const questionMaxScore = getQuestionMaxScore(attempt);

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
                questionMaxScore,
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

        try {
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
        } catch {
            // Table optional if not yet created; bucket upload already succeeded
        }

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
            try {
                const rows = await db.query(
                    `SELECT storage_path
                     FROM viva_proctor_snapshots
                     WHERE attempt_id = $1`,
                    [attemptId]
                );
                paths = rows.rows.map((r) => r.storage_path).filter(Boolean);
            } catch {
                // ignore if table absent
            }
        }

        if (!paths.length && Number.isInteger(attemptId) && attemptId > 0) {
            const folderPrefix = `viva-snapshots`;
            const { data: listed } = await supabase.storage
                .from(BUCKET)
                .list(folderPrefix, { limit: 200 });

            if (Array.isArray(listed)) {
                paths = listed
                    .filter((f) => f?.name)
                    .map((f) => `${folderPrefix}/${f.name}`);
            }
        }

        const result = await deleteSnapshotsFromAssignmentsBucket(paths);

        if (Number.isInteger(attemptId) && attemptId > 0 && result.paths.length) {
            await db.query(
                `DELETE FROM viva_proctor_snapshots
                 WHERE attempt_id = $1 AND storage_path = ANY($2::text[])`,
                [attemptId, result.paths]
            ).catch(() => {});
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
                v.class_name,
                v.difficulty,
                v.total_marks,
                v.marks_per_question,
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
        const perQMax = getQuestionMaxScore(attempt);

        if (attempt.current_question) {
            return res.json({
                success: true,
                resumed: true,
                completed: false,
                question: attempt.current_question,
                topic: attempt.current_topic,
                questionNumber: attempt.current_question_number,
                totalQuestions: attempt.total_questions,
                questionMaxScore: perQMax
            });
        }

        const nextNumber =
            Number(attempt.attempted_questions) + 1;

        if (nextNumber > Number(attempt.total_questions)) {
            return res.json({
                success: true,
                completed: true,
                message: "All questions answered"
            });
        }

        const historyResult = await db.query(
            `SELECT
                question_number,
                topic_name,
                question,
                student_answer,
                score,
                feedback,
                is_correct
             FROM student_viva_answers
             WHERE attempt_id = $1
             ORDER BY question_number ASC`,
            [attemptId]
        );

        const topics = await getVivaTopics(attempt.viva_id);

        const nextQuestion = await generateQuestion(
            attempt,
            topics,
            historyResult.rows
        );

        client = await db.connect();
        await client.query("BEGIN");

        const saved = await client.query(
            `UPDATE student_viva_attempts
             SET current_question = $1,
                 current_topic = $2,
                 current_question_number = $3
             WHERE id = $4
               AND student_id = $5
               AND status = 'In Progress'
               AND current_question IS NULL
               AND attempted_questions = $6
             RETURNING *`,
            [
                nextQuestion.question,
                nextQuestion.topic,
                nextNumber,
                attemptId,
                studentId,
                Number(attempt.attempted_questions)
            ]
        );

        if (!saved.rows.length) {
            const latest = await client.query(
                `SELECT *
                 FROM student_viva_attempts
                 WHERE id = $1 AND student_id = $2`,
                [attemptId, studentId]
            );

            await client.query("COMMIT");

            const current = latest.rows[0];

            if (!current) {
                return res.status(404).json({
                    success: false,
                    message: "Attempt not found"
                });
            }

            return res.json({
                success: true,
                resumed: true,
                completed: false,
                question: current.current_question,
                topic: current.current_topic,
                questionNumber: current.current_question_number,
                totalQuestions: current.total_questions,
                questionMaxScore: perQMax
            });
        }

        await client.query("COMMIT");

        return res.json({
            success: true,
            resumed: false,
            completed: false,
            message: "New AI question generated",
            question: nextQuestion.question,
            topic: nextQuestion.topic,
            questionNumber: nextNumber,
            totalQuestions: attempt.total_questions,
            questionMaxScore: perQMax
        });

    } catch (error) {
        if (client) {
            await client.query("ROLLBACK").catch(() => {});
        }

        return sendError(res, error, "Unable to generate next question");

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
            `SELECT a.*, v.total_marks, v.marks_per_question
             FROM student_viva_attempts a
             JOIN admin_vivas v ON v.id = a.viva_id
             WHERE a.id = $1 AND a.student_id = $2
             FOR UPDATE OF a`,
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
        const perQMax = getQuestionMaxScore(attempt);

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

        const maxScore = Math.round(totalQuestions * perQMax * 100) / 100;

        return res.json({
            success: true,
            message: "Viva submitted successfully",
            attemptId,
            status: "Completed",
            answeredQuestions,
            unansweredQuestions: totalQuestions - answeredQuestions,
            totalQuestions,
            questionMaxScore: perQMax,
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
                v.difficulty,
                v.total_marks,
                v.marks_per_question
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

        let snapshots = [];
        try {
            const snapRes = await db.query(
                `SELECT id, question_number, storage_path, public_url, created_at
                 FROM viva_proctor_snapshots
                 WHERE attempt_id = $1
                 ORDER BY id ASC`,
                [attemptId]
            );
            snapshots = snapRes.rows;
        } catch {
            snapshots = [];
        }

        const attempt = attemptResult.rows[0];
        const answers = answersResult.rows;
        const perQMax = getQuestionMaxScore(attempt);

        const totalQuestions = Number(attempt.total_questions);
        const totalScore =
            Math.round(
                answers.reduce((sum, item) => sum + Number(item.score || 0), 0) *
                    100
            ) / 100;
        const maxScore = Math.round(totalQuestions * perQMax * 100) / 100;

        return res.json({
            success: true,
            report: {
                attempt,
                answers,
                snapshots,
                totalQuestions,
                answeredQuestions: answers.length,
                questionMaxScore: perQMax,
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