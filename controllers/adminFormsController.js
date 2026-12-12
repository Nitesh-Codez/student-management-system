
const pool = require("../db");

// =====================================
// 1. CREATE FORM
// =====================================
exports.createForm = async (req, res) => {
  try {
    const { title, description, questions } = req.body;

    if (!title || !questions || !Array.isArray(questions)) {
      return res.status(400).json({
        success: false,
        message: "Title and questions are required"
      });
    }

    const result = await pool.query(
      `INSERT INTO admin_forms
       (title, description, questions)
       VALUES ($1, $2, $3)
       RETURNING *`,
      [title, description || "", JSON.stringify(questions)]
    );

    res.status(201).json({
      success: true,
      message: "Form created successfully",
      form: result.rows[0]
    });

  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};


// =====================================
// 2. GET ALL FORMS
// =====================================
exports.getAllForms = async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT 
        f.*,
        COUNT(r.id)::INTEGER AS total_responses
      FROM admin_forms f
      LEFT JOIN admin_form_responses r
      ON f.id = r.form_id
      GROUP BY f.id
      ORDER BY f.created_at DESC
    `);

    res.json({
      success: true,
      forms: result.rows
    });

  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};


// =====================================
// 3. GET SINGLE FORM
// =====================================
exports.getFormById = async (req, res) => {
  try {
    const { id } = req.params;

    const result = await pool.query(
      "SELECT * FROM admin_forms WHERE id = $1",
      [id]
    );

    if (!result.rows.length) {
      return res.status(404).json({
        success: false,
        message: "Form not found"
      });
    }

    res.json({
      success: true,
      form: result.rows[0]
    });

  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};


// =====================================
// 4. UPDATE FORM
// =====================================
exports.updateForm = async (req, res) => {
  try {
    const { id } = req.params;
    const { title, description, questions, is_active } = req.body;

    const result = await pool.query(
      `UPDATE admin_forms
       SET title = COALESCE($1, title),
           description = COALESCE($2, description),
           questions = COALESCE($3::jsonb, questions),
           is_active = COALESCE($4, is_active)
       WHERE id = $5
       RETURNING *`,
      [
        title ?? null,
        description ?? null,
        questions !== undefined ? JSON.stringify(questions) : null,
        is_active ?? null,
        id
      ]
    );

    if (!result.rows.length) {
      return res.status(404).json({
        success: false,
        message: "Form not found"
      });
    }

    res.json({
      success: true,
      message: "Form updated successfully",
      form: result.rows[0]
    });

  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};


// =====================================
// 5. DELETE FORM + RESPONSES
// =====================================
exports.deleteForm = async (req, res) => {
  try {
    const { id } = req.params;

    const result = await pool.query(
      "DELETE FROM admin_forms WHERE id = $1 RETURNING id",
      [id]
    );

    if (!result.rows.length) {
      return res.status(404).json({
        success: false,
        message: "Form not found"
      });
    }

    res.json({
      success: true,
      message: "Form and all its responses deleted successfully"
    });

  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};


// =====================================
// 6. SUBMIT FORM RESPONSE
// =====================================
exports.submitResponse = async (req, res) => {
  try {
    const { id } = req.params;
    const { respondent_name, answers } = req.body;

    if (!answers || typeof answers !== "object" || Array.isArray(answers)) {
      return res.status(400).json({
        success: false,
        message: "Valid answers are required"
      });
    }

    const form = await pool.query(
      "SELECT id, questions FROM admin_forms WHERE id = $1 AND is_active = TRUE",
      [id]
    );

    if (!form.rows.length) {
      return res.status(404).json({
        success: false,
        message: "Form not found or inactive"
      });
    }

    const questions = form.rows[0].questions;

    const questionIds = new Set(questions.map(q => String(q.id)));

    for (const key of Object.keys(answers)) {
      if (!questionIds.has(key)) {
        return res.status(400).json({
          success: false,
          message: `Invalid question ID: ${key}`
        });
      }
    }

    const missingRequired = questions.some(q =>
      q.required &&
      (
        answers[q.id] === undefined ||
        answers[q.id] === null ||
        answers[q.id] === "" ||
        (Array.isArray(answers[q.id]) && answers[q.id].length === 0)
      )
    );

    if (missingRequired) {
      return res.status(400).json({
        success: false,
        message: "Please answer all required questions"
      });
    }

    const result = await pool.query(
      `INSERT INTO admin_form_responses
       (form_id, respondent_name, answers)
       VALUES ($1, $2, $3)
       RETURNING id, form_id, submitted_at`,
      [id, respondent_name || null, JSON.stringify(answers)]
    );

    res.status(201).json({
      success: true,
      message: "Response submitted successfully",
      response: result.rows[0]
    });

  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};


// =====================================
// 7. GET FORM RESPONSES
// =====================================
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
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};


// =====================================
// 8. DELETE INDIVIDUAL RESPONSE
// =====================================
exports.deleteResponse = async (req, res) => {
  try {
    const { responseId } = req.params;

    const result = await pool.query(
      `DELETE FROM admin_form_responses
       WHERE id = $1
       RETURNING id`,
      [responseId]
    );

    if (!result.rows.length) {
      return res.status(404).json({
        success: false,
        message: "Response not found"
      });
    }

    res.json({
      success: true,
      message: "Response deleted successfully"
    });

  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};
