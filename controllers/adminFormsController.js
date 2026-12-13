const pool = require("../db");

// 1. CREATE FORM
exports.createForm = async (req, res) => {
  try {
    const { title, description, questions, allow_multiple } = req.body;

    if (!title || !Array.isArray(questions) || questions.length === 0) {
      return res.status(400).json({
        success: false,
        message: "Title and questions are required"
      });
    }

    const allowMultipleVal =
      allow_multiple === undefined ? true : Boolean(allow_multiple);

    const result = await pool.query(
      `INSERT INTO admin_forms (title, description, questions, allow_multiple)
       VALUES ($1, $2, $3::jsonb, $4)
       RETURNING *`,
      [
        title.trim(),
        description || "",
        JSON.stringify(questions),
        allowMultipleVal
      ]
    );

    res.status(201).json({
      success: true,
      message: "Form created successfully",
      form: result.rows[0]
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// 2. GET ALL FORMS
exports.getAllForms = async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT
        f.*,
        COUNT(r.id)::INTEGER AS total_responses
      FROM admin_forms f
      LEFT JOIN admin_form_responses r ON f.id = r.form_id
      GROUP BY f.id
      ORDER BY f.created_at DESC
    `);

    res.json({
      success: true,
      forms: result.rows
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// 3. GET SINGLE FORM (also supports ?respondentKey=... to check already_filled)
exports.getFormById = async (req, res) => {
  try {
    const { id } = req.params;
    const respondentKey = String(req.query?.respondentKey || "").trim();

    const result = await pool.query(
      "SELECT * FROM admin_forms WHERE id = $1",
      [id]
    );

    if (!result.rows.length) {
      return res.status(404).json({ success: false, message: "Form not found" });
    }

    const form = result.rows[0];
    let alreadyFilled = false;

    if (form.allow_multiple === false && respondentKey) {
      const existing = await pool.query(
        `SELECT id FROM admin_form_responses
         WHERE form_id = $1 AND respondent_key = $2
         LIMIT 1`,
        [id, respondentKey]
      );
      alreadyFilled = existing.rows.length > 0;
    }

    res.json({
      success: true,
      form,
      already_filled: alreadyFilled
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// 4. UPDATE FORM
exports.updateForm = async (req, res) => {
  try {
    const { id } = req.params;
    const { title, description, questions, is_active, allow_multiple } = req.body;

    const result = await pool.query(
      `UPDATE admin_forms
       SET title = COALESCE($1, title),
           description = COALESCE($2, description),
           questions = COALESCE($3::jsonb, questions),
           is_active = COALESCE($4, is_active),
           allow_multiple = COALESCE($5, allow_multiple)
       WHERE id = $6
       RETURNING *`,
      [
        title ?? null,
        description ?? null,
        questions !== undefined ? JSON.stringify(questions) : null,
        is_active ?? null,
        allow_multiple ?? null,
        id
      ]
    );

    if (!result.rows.length) {
      return res.status(404).json({ success: false, message: "Form not found" });
    }

    res.json({
      success: true,
      message: "Form updated successfully",
      form: result.rows[0]
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// 5. DELETE FORM
exports.deleteForm = async (req, res) => {
  try {
    const { id } = req.params;

    const result = await pool.query(
      "DELETE FROM admin_forms WHERE id = $1 RETURNING id",
      [id]
    );

    if (!result.rows.length) {
      return res.status(404).json({ success: false, message: "Form not found" });
    }

    res.json({
      success: true,
      message: "Form deleted successfully"
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// 6. SUBMIT RESPONSE (enforces is_active & allow_multiple = false)
exports.submitResponse = async (req, res) => {
  try {
    const { id } = req.params;
    const { respondent_name, respondent_key, answers } = req.body;

    if (!answers || typeof answers !== "object" || Array.isArray(answers)) {
      return res.status(400).json({
        success: false,
        message: "Valid answers object is required"
      });
    }

    const formRes = await pool.query(
      "SELECT id, is_active, allow_multiple FROM admin_forms WHERE id = $1",
      [id]
    );

    if (!formRes.rows.length) {
      return res.status(404).json({ success: false, message: "Form not found" });
    }

    const form = formRes.rows[0];

    if (form.is_active === false) {
      return res.status(403).json({
        success: false,
        message: "This form is closed for responses"
      });
    }

    const cleanKey = String(respondent_key || "").trim() || null;

    if (form.allow_multiple === false && cleanKey) {
      const dup = await pool.query(
        `SELECT id FROM admin_form_responses
         WHERE form_id = $1 AND respondent_key = $2
         LIMIT 1`,
        [id, cleanKey]
      );
      if (dup.rows.length > 0) {
        return res.status(409).json({
          success: false,
          already_filled: true,
          message: "You have already filled this form"
        });
      }
    }

    const result = await pool.query(
      `INSERT INTO admin_form_responses (form_id, respondent_name, respondent_key, answers)
       VALUES ($1, $2, $3, $4::jsonb)
       RETURNING id, form_id, respondent_name, respondent_key, answers, submitted_at`,
      [id, respondent_name || "Anonymous", cleanKey, JSON.stringify(answers)]
    );

    res.status(201).json({
      success: true,
      message: "Response submitted successfully",
      response: result.rows[0]
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// 7. GET FORM RESPONSES
exports.getFormResponses = async (req, res) => {
  try {
    const { id } = req.params;

    const result = await pool.query(
      `SELECT *
       FROM admin_form_responses
       WHERE form_id = $1
       ORDER BY submitted_at DESC`,
      [id]
    );

    res.json({
      success: true,
      total: result.rows.length,
      responses: result.rows
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// 8. DELETE RESPONSE
exports.deleteResponse = async (req, res) => {
  try {
    const { responseId } = req.params;

    const result = await pool.query(
      "DELETE FROM admin_form_responses WHERE id = $1 RETURNING id",
      [responseId]
    );

    if (!result.rows.length) {
      return res.status(404).json({ success: false, message: "Response not found" });
    }

    res.json({
      success: true,
      message: "Response deleted successfully"
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};