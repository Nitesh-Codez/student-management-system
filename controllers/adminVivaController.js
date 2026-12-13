const db = require("../db");

// ======================================================
// ADMIN VIVA CONTROLLER
// ======================================================

// ======================================================
// COMMON HELPERS
// ======================================================

const normalizeTopics = (topics) => {
    if (!Array.isArray(topics) || topics.length === 0) {
        throw new Error("At least one topic is required");
    }

    const extracted = topics.map((t) => {
        if (typeof t === "string") return t.trim();
        if (t && typeof t === "object") {
            return String(t.topic_name ?? t.topicName ?? t.name ?? "").trim();
        }
        return "";
    });

    const cleanTopics = extracted.filter(Boolean);

    if (
        cleanTopics.length === 0 ||
        cleanTopics.length !== extracted.length ||
        new Set(cleanTopics).size !== cleanTopics.length
    ) {
        throw new Error("Invalid or duplicate topics");
    }

    return cleanTopics;
};

const validateVivaSettings = ({
    totalQuestions,
    duration,
    attemptLimit,
    difficulty
}) => {
    if (
        !Number.isInteger(totalQuestions) ||
        totalQuestions < 1 ||
        totalQuestions > 50 ||
        !Number.isInteger(duration) ||
        duration < 1 ||
        !Number.isInteger(attemptLimit) ||
        attemptLimit < 1
    ) {
        throw new Error("Invalid viva settings");
    }

    if (!["Easy", "Medium", "Hard", "Mixed"].includes(difficulty)) {
        throw new Error("Invalid difficulty");
    }
};

// ======================================================
// 1. CREATE VIVA
// ======================================================

exports.createViva = async (req, res) => {
    let client;

    try {
        const {
            title,
            className,
            class_name,
            subject,
            description,
            topics,
            startDate,
            start_date,
            endDate,
            end_date,
            totalQuestions,
            total_questions,
            durationMinutes,
            duration_minutes,
            difficulty = "Mixed",
            attemptLimit,
            attempt_limit,
            status = "Active"
        } = req.body;

        const finalClassName = (className || class_name || "").trim();
        const finalSubject = (subject || "").trim();
        const finalStartDate = startDate || start_date;
        const finalEndDate = endDate || end_date;

        const finalTotalQuestions = Number(totalQuestions ?? total_questions ?? 10);
        const finalDuration = Number(durationMinutes ?? duration_minutes ?? 10);
        const finalAttemptLimit = Number(attemptLimit ?? attempt_limit ?? 1);

        if (
            typeof title !== "string" ||
            !title.trim() ||
            !finalClassName ||
            !finalSubject ||
            !finalStartDate ||
            !finalEndDate
        ) {
            return res.status(400).json({
                success: false,
                message: "Please provide all required viva details"
            });
        }

        if (finalClassName.length > 30 || finalSubject.length > 100) {
            return res.status(400).json({
                success: false,
                message: "Class name or subject exceeds database column limit"
            });
        }

        let cleanTopics;
        try {
            cleanTopics = normalizeTopics(topics);
        } catch (topicErr) {
            return res.status(400).json({
                success: false,
                message: topicErr.message || "Invalid topics"
            });
        }

        if (new Date(finalEndDate) < new Date(finalStartDate)) {
            return res.status(400).json({
                success: false,
                message: "End date cannot be before start date"
            });
        }

        try {
            validateVivaSettings({
                totalQuestions: finalTotalQuestions,
                duration: finalDuration,
                attemptLimit: finalAttemptLimit,
                difficulty
            });
        } catch (valErr) {
            return res.status(400).json({
                success: false,
                message: valErr.message || "Invalid viva settings"
            });
        }

        if (!["Draft", "Active", "Inactive"].includes(status)) {
            return res.status(400).json({
                success: false,
                message: "Invalid status"
            });
        }

        client = await db.connect();
        await client.query("BEGIN");

        const vivaResult = await client.query(
            `INSERT INTO admin_vivas (
                title,
                class_name,
                subject,
                description,
                start_date,
                end_date,
                total_questions,
                duration_minutes,
                difficulty,
                attempt_limit,
                status,
                created_by
            )
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
            RETURNING *`,
            [
                title.trim(),
                finalClassName,
                finalSubject,
                typeof description === "string" && description.trim()
                    ? description.trim()
                    : null,
                finalStartDate,
                finalEndDate,
                finalTotalQuestions,
                finalDuration,
                difficulty,
                finalAttemptLimit,
                status,
                req.user?.id ?? null
            ]
        );

        const vivaId = vivaResult.rows[0].id;

        for (const topic of cleanTopics) {
            await client.query(
                `INSERT INTO admin_viva_topics (viva_id, topic_name)
                 VALUES ($1, $2)`,
                [vivaId, topic]
            );
        }

        await client.query("COMMIT");

        return res.status(201).json({
            success: true,
            message: "Viva created successfully",
            viva: {
                ...vivaResult.rows[0],
                topics: cleanTopics
            },
            topics: cleanTopics
        });
    } catch (error) {
        if (client) {
            await client.query("ROLLBACK").catch(() => {});
        }

        console.error("Create Viva Error:", error);

        return res.status(500).json({
            success: false,
            message: "Unable to create viva",
            error: error.message
        });
    } finally {
        if (client) client.release();
    }
};

// ======================================================
// 2. GET ALL VIVAS
// ======================================================

exports.getAllVivas = async (req, res) => {
    try {
        const result = await db.query(
            `SELECT
                v.*,
                COALESCE(
                    ARRAY_AGG(DISTINCT t.topic_name)
                    FILTER (WHERE t.id IS NOT NULL),
                    '{}'
                ) AS topics,
                COUNT(DISTINCT a.student_id)::INTEGER
                    AS students_attempted
             FROM admin_vivas v
             LEFT JOIN admin_viva_topics t
                ON t.viva_id = v.id
             LEFT JOIN student_viva_attempts a
                ON a.viva_id = v.id
             GROUP BY v.id
             ORDER BY v.created_at DESC`
        );

        return res.json({
            success: true,
            vivas: result.rows
        });
    } catch (error) {
        console.error("Get All Vivas:", error);

        return res.status(500).json({
            success: false,
            message: "Unable to fetch vivas"
        });
    }
};

// ======================================================
// 3. GET SINGLE VIVA
// ======================================================

exports.getVivaById = async (req, res) => {
    try {
        const vivaId = Number(req.params.id);
        if (!Number.isInteger(vivaId) || vivaId <= 0) {
            return res.status(400).json({
                success: false,
                message: "Invalid viva ID"
            });
        }

        const result = await db.query(
            `SELECT
                v.*,
                COALESCE(
                    JSON_AGG(
                        JSON_BUILD_OBJECT(
                            'id', t.id,
                            'topic_name', t.topic_name
                        )
                    ) FILTER (WHERE t.id IS NOT NULL),
                    '[]'
                ) AS topics
             FROM admin_vivas v
             LEFT JOIN admin_viva_topics t
                ON t.viva_id = v.id
             WHERE v.id = $1
             GROUP BY v.id`,
            [vivaId]
        );

        if (!result.rows.length) {
            return res.status(404).json({
                success: false,
                message: "Viva not found"
            });
        }

        return res.json({
            success: true,
            viva: result.rows[0]
        });
    } catch (error) {
        console.error("Get Viva:", error);

        return res.status(500).json({
            success: false,
            message: "Unable to fetch viva"
        });
    }
};

// ======================================================
// 4. UPDATE VIVA
// ======================================================

exports.updateViva = async (req, res) => {
    let client;

    try {
        const vivaId = Number(req.params.id);
        if (!Number.isInteger(vivaId) || vivaId <= 0) {
            return res.status(400).json({
                success: false,
                message: "Invalid viva ID"
            });
        }

        const {
            title,
            className,
            class_name,
            subject,
            description,
            topics,
            startDate,
            start_date,
            endDate,
            end_date,
            totalQuestions,
            total_questions,
            durationMinutes,
            duration_minutes,
            difficulty,
            attemptLimit,
            attempt_limit,
            status
        } = req.body;

        const finalClassName = String(className ?? class_name ?? "").trim();
        const finalSubject = String(subject ?? "").trim();
        const finalStartDate = startDate ?? start_date;
        const finalEndDate = endDate ?? end_date;

        const rawStatus = String(status ?? "Draft").trim();
        const finalStatus = rawStatus === "Closed" ? "Inactive" : rawStatus;

        const finalTotalQuestions = Number(totalQuestions ?? total_questions);
        const finalDuration = Number(durationMinutes ?? duration_minutes);
        const finalAttemptLimit = Number(attemptLimit ?? attempt_limit);

        if (
            typeof title !== "string" ||
            !title.trim() ||
            !finalClassName ||
            !finalSubject ||
            !finalStartDate ||
            !finalEndDate
        ) {
            return res.status(400).json({
                success: false,
                message: "Complete viva details are required"
            });
        }

        if (finalClassName.length > 30 || finalSubject.length > 100) {
            return res.status(400).json({
                success: false,
                message: "Class name or subject exceeds database column limit"
            });
        }

        let cleanTopics;
        try {
            cleanTopics = normalizeTopics(topics);
        } catch (topicErr) {
            return res.status(400).json({
                success: false,
                message: topicErr.message || "At least one topic is required"
            });
        }

        const startObj = new Date(finalStartDate);
        const endObj = new Date(finalEndDate);

        if (Number.isNaN(startObj.getTime()) || Number.isNaN(endObj.getTime())) {
            return res.status(400).json({
                success: false,
                message: "Invalid start or end date"
            });
        }

        if (endObj < startObj) {
            return res.status(400).json({
                success: false,
                message: "End date cannot be before start date"
            });
        }

        if (!["Draft", "Active", "Inactive"].includes(finalStatus)) {
            return res.status(400).json({
                success: false,
                message: "Status must be Draft, Active, or Inactive"
            });
        }

        try {
            validateVivaSettings({
                totalQuestions: finalTotalQuestions,
                duration: finalDuration,
                attemptLimit: finalAttemptLimit,
                difficulty
            });
        } catch (validationErr) {
            return res.status(400).json({
                success: false,
                message: validationErr.message || "Invalid viva settings"
            });
        }

        client = await db.connect();
        await client.query("BEGIN");

        const existing = await client.query(
            `SELECT id FROM admin_vivas
             WHERE id = $1
             FOR UPDATE`,
            [vivaId]
        );

        if (!existing.rows.length) {
            await client.query("ROLLBACK");
            return res.status(404).json({
                success: false,
                message: "Viva not found"
            });
        }

        const updated = await client.query(
            `UPDATE admin_vivas
             SET title = $1,
                 class_name = $2,
                 subject = $3,
                 description = $4,
                 start_date = $5,
                 end_date = $6,
                 total_questions = $7,
                 duration_minutes = $8,
                 difficulty = $9,
                 attempt_limit = $10,
                 status = $11,
                 updated_at = NOW()
             WHERE id = $12
             RETURNING *`,
            [
                title.trim(),
                finalClassName,
                finalSubject,
                typeof description === "string" && description.trim()
                    ? description.trim()
                    : null,
                finalStartDate,
                finalEndDate,
                finalTotalQuestions,
                finalDuration,
                difficulty,
                finalAttemptLimit,
                finalStatus,
                vivaId
            ]
        );

        await client.query(
            `DELETE FROM admin_viva_topics
             WHERE viva_id = $1`,
            [vivaId]
        );

        for (const topic of cleanTopics) {
            await client.query(
                `INSERT INTO admin_viva_topics (viva_id, topic_name)
                 VALUES ($1, $2)`,
                [vivaId, topic]
            );
        }

        await client.query("COMMIT");

        return res.status(200).json({
            success: true,
            message: "Viva updated successfully",
            viva: {
                ...updated.rows[0],
                topics: cleanTopics
            },
            topics: cleanTopics
        });
    } catch (error) {
        if (client) {
            await client.query("ROLLBACK").catch(() => {});
        }

        console.error("Update Viva Error:", error);

        if (error?.code === "23514") {
            return res.status(400).json({
                success: false,
                message: "Invalid status value for viva check constraint",
                error: error.message
            });
        }

        return res.status(500).json({
            success: false,
            message: "Unable to update viva",
            error: error.message
        });
    } finally {
        if (client) client.release();
    }
};
// ======================================================
// 5. ACTIVATE / DEACTIVATE VIVA
// ======================================================

exports.toggleVivaStatus = async (req, res) => {
    try {
        const { status } = req.body;

        if (!["Active", "Inactive"].includes(status)) {
            return res.status(400).json({
                success: false,
                message: "Status must be Active or Inactive"
            });
        }

        const result = await db.query(
            `UPDATE admin_vivas
             SET status = $1,
                 updated_at = NOW()
             WHERE id = $2
             RETURNING *`,
            [status, req.params.id]
        );

        if (!result.rows.length) {
            return res.status(404).json({
                success: false,
                message: "Viva not found"
            });
        }

        return res.json({
            success: true,
            message: `Viva ${status.toLowerCase()} successfully`,
            viva: result.rows[0]
        });
    } catch (error) {
        console.error("Toggle Viva:", error);

        return res.status(500).json({
            success: false,
            message: "Unable to update viva status"
        });
    }
};

// ======================================================
// 6. DELETE VIVA
// ======================================================

exports.deleteViva = async (req, res) => {
    try {
        const result = await db.query(
            `DELETE FROM admin_vivas v
             WHERE v.id = $1
             AND NOT EXISTS (
                 SELECT 1
                 FROM student_viva_attempts a
                 WHERE a.viva_id = v.id
             )
             RETURNING v.id`,
            [req.params.id]
        );

        if (!result.rows.length) {
            return res.status(409).json({
                success: false,
                message: "Viva not found or students have already attempted it"
            });
        }

        return res.json({
            success: true,
            message: "Viva deleted successfully"
        });
    } catch (error) {
        console.error("Delete Viva:", error);

        return res.status(500).json({
            success: false,
            message: "Unable to delete viva"
        });
    }
};

// ======================================================
// 7. GET STUDENT-WISE RESULTS
// ======================================================

exports.getVivaResults = async (req, res) => {
    try {
        const result = await db.query(
            `SELECT
                a.*,
                s.name AS student_name
             FROM student_viva_attempts a
             LEFT JOIN students s
                ON s.id = a.student_id
             WHERE a.viva_id = $1
             ORDER BY a.started_at DESC`,
            [req.params.id]
        );

        return res.json({
            success: true,
            results: result.rows
        });
    } catch (error) {
        console.error("Viva Results:", error);

        return res.status(500).json({
            success: false,
            message: "Unable to fetch viva results"
        });
    }
};