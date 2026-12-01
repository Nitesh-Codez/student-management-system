
const db = require("../db");
const cloudinary = require("cloudinary").v2;
const { createClient } = require("@supabase/supabase-js");

// ================= CLOUDINARY (LEGACY) =================
cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
});

// ================= SUPABASE =================
const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

const ASSIGNMENT_BUCKET =
  process.env.SUPABASE_ASSIGNMENT_BUCKET || "assignments";


// ============================================================
// ================= UPLOAD ASSIGNMENT =========================
// ============================================================
async function uploadAssignment(req, res) {
  try {
    const {
      uploader_id,
      uploader_role,
      task_title,
      subject,
      deadline,
      session: selectedSession
    } = req.body;

    const className = req.body.class;

    if (
      !req.file ||
      !uploader_id ||
      !uploader_role ||
      !task_title ||
      !subject ||
      !className
    ) {
      return res.status(400).json({
        success: false,
        message: "Required fields missing"
      });
    }

    if (!["admin", "student"].includes(uploader_role)) {
      return res.status(400).json({
        success: false,
        message: "Invalid uploader role"
      });
    }

    if (uploader_role === "admin" && !deadline) {
      return res.status(400).json({
        success: false,
        message: "Deadline required for admin"
      });
    }

    // ================= SESSION =================
    let session = null;

    // Student → database se session
    if (uploader_role === "student") {
      const { rows } = await db.query(
        "SELECT session FROM students WHERE id = $1",
        [uploader_id]
      );

      if (!rows.length) {
        return res.status(404).json({
          success: false,
          message: "Student not found"
        });
      }

      session = rows[0].session;
    }

    // Admin → frontend se selected session
    if (uploader_role === "admin") {
      if (!selectedSession) {
        return res.status(400).json({
          success: false,
          message: "Session required"
        });
      }

      session = selectedSession;
    }

    // ================= FILE PATH =================
    const fileName = `${Date.now()}-${req.file.originalname}`;

    const folder =
      uploader_role === "admin"
        ? `assignments/admin/class-${className}`
        : `assignments/student/class-${className}`;

    const filePath = `${folder}/${fileName}`;

    // ================= SUPABASE UPLOAD =================
    const { error: uploadError } = await supabase.storage
      .from(ASSIGNMENT_BUCKET)
      .upload(filePath, req.file.buffer, {
        contentType: req.file.mimetype
      });

    if (uploadError) throw uploadError;

    const { data } = supabase.storage
      .from(ASSIGNMENT_BUCKET)
      .getPublicUrl(filePath);

    const publicUrl = data.publicUrl;

    // ================= DATABASE INSERT =================
    const sql = `
      INSERT INTO assignment_uploads
      (
        uploader_id,
        uploader_role,
        student_id,
        task_title,
        subject,
        class,
        deadline,
        file_path,
        status,
        storage_type,
        uploaded_at,
        session
      )
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
      RETURNING *;
    `;

    const values = [
      uploader_id,
      uploader_role,
      uploader_role === "student" ? uploader_id : null,
      task_title,
      subject,
      className,
      uploader_role === "admin" ? deadline : null,
      publicUrl,
      uploader_role === "student" ? "SUBMITTED" : null,
      "supabase",
      new Date(),
      session
    ];

    const { rows } = await db.query(sql, values);

    return res.json({
      success: true,
      message: "Assignment uploaded successfully",
      data: rows[0]
    });

  } catch (err) {
    console.error("UPLOAD ERROR:", err);

    return res.status(500).json({
      success: false,
      message: err.message
    });
  }
}


// ============================================================
// ================= DELETE STUDENT SUBMISSION =================
// ============================================================
async function deleteAssignment(req, res) {
  try {
    const { id } = req.params;

    const { rows } = await db.query(
      `SELECT file_path, session
       FROM assignment_uploads
       WHERE id = $1
       AND uploader_role = 'student'`,
      [id]
    );

    if (!rows.length) {
      return res.status(404).json({
        success: false,
        message: "Submission not found"
      });
    }

    const { file_path, session } = rows[0];

    // Delete file from Supabase
    if (file_path) {
      const marker =
        `/storage/v1/object/public/${ASSIGNMENT_BUCKET}/`;

      try {
        const url = new URL(file_path);
        const objectPath = decodeURIComponent(
          url.pathname.split(marker)[1] || ""
        );

        if (objectPath) {
          const { error } = await supabase.storage
            .from(ASSIGNMENT_BUCKET)
            .remove([objectPath]);

          if (error) console.error("FILE DELETE ERROR:", error);
        }
      } catch (fileError) {
        console.error("FILE PATH ERROR:", fileError);
      }
    }

    await db.query(
      `DELETE FROM assignment_uploads
       WHERE id = $1
       AND session = $2
       AND uploader_role = 'student'`,
      [id, session]
    );

    return res.json({
      success: true,
      message: "Submission deleted successfully"
    });

  } catch (err) {
    console.error("DELETE ERROR:", err);

    return res.status(500).json({
      success: false,
      message: err.message
    });
  }
}


// ============================================================
// ================= GET ASSIGNMENTS BY CLASS ==================
// ================= STUDENT SIDE ==============================
// ============================================================
async function getAssignmentsByClass(req, res) {
  try {
    const { className, studentId } = req.params;

    const sql = `
      SELECT
        a.id,
        a.task_title,
        a.subject,
        a.class,
        a.deadline,
        a.uploaded_at,
        a.file_path AS task_file,
        a.session,

        s.id AS student_submission_id,
        s.uploaded_at AS student_uploaded_at,
        s.file_path AS student_file,
        s.rating,

        CASE
          WHEN s.id IS NOT NULL THEN 'SUBMITTED'
          ELSE 'PENDING'
        END AS status

      FROM assignment_uploads a

      JOIN students st
        ON st.id = $2

      LEFT JOIN assignment_uploads s
        ON s.task_title = a.task_title
       AND s.class = a.class
       AND s.uploader_role = 'student'
       AND s.student_id = $2
       AND s.session = st.session

      WHERE a.uploader_role = 'admin'
        AND a.class = $1
        AND a.session = st.session

      ORDER BY a.uploaded_at DESC
    `;

    const { rows } = await db.query(sql, [
      className,
      studentId
    ]);

    return res.json({
      success: true,
      assignments: rows
    });

  } catch (err) {
    console.error("GET STUDENT ASSIGNMENTS ERROR:", err);

    return res.status(500).json({
      success: false,
      message: err.message
    });
  }
}


// ============================================================
// ================= DELETE ADMIN ASSIGNMENT ===================
// ============================================================
async function deleteAdminAssignment(req, res) {
  const client = await db.connect();
  let transactionStarted = false;

  try {
    const { id } = req.params;

    await client.query("BEGIN");
    transactionStarted = true;

    // 1. Fetch admin assignment
    const { rows } = await client.query(
      `SELECT *
       FROM assignment_uploads
       WHERE id = $1
       AND uploader_role = 'admin'
       FOR UPDATE`,
      [id]
    );

    if (!rows.length) {
      await client.query("ROLLBACK");
      transactionStarted = false;

      return res.status(404).json({
        success: false,
        message: "Admin assignment not found"
      });
    }

    const assignment = rows[0];

    // 2. Fetch submissions of SAME SESSION
    const { rows: submissions } = await client.query(
      `SELECT id, file_path, storage_type
       FROM assignment_uploads
       WHERE uploader_role = 'student'
       AND task_title = $1
       AND class = $2
       AND session = $3`,
      [
        assignment.task_title,
        assignment.class,
        assignment.session
      ]
    );

    // 3. Delete same-session student submissions
    await client.query(
      `DELETE FROM assignment_uploads
       WHERE uploader_role = 'student'
       AND task_title = $1
       AND class = $2
       AND session = $3`,
      [
        assignment.task_title,
        assignment.class,
        assignment.session
      ]
    );

    // 4. Delete admin assignment
    await client.query(
      `DELETE FROM assignment_uploads
       WHERE id = $1
       AND session = $2
       AND uploader_role = 'admin'`,
      [id, assignment.session]
    );

    await client.query("COMMIT");
    transactionStarted = false;

    // 5. Delete Supabase files
    const filesToDelete = [
      assignment,
      ...submissions
    ];

    const marker =
      `/storage/v1/object/public/${ASSIGNMENT_BUCKET}/`;

    const objectPaths = filesToDelete
      .filter(file => file.storage_type === "supabase")
      .map(file => {
        if (!file.file_path) return null;

        try {
          const url = new URL(file.file_path);

          return decodeURIComponent(
            url.pathname.split(marker)[1] || ""
          );
        } catch {
          return null;
        }
      })
      .filter(Boolean);

    if (objectPaths.length) {
      const { error } = await supabase.storage
        .from(ASSIGNMENT_BUCKET)
        .remove([...new Set(objectPaths)]);

      if (error) {
        console.error("SUPABASE DELETE ERROR:", error);
      }
    }

    return res.json({
      success: true,
      message: "Assignment and related submissions deleted successfully",
      session: assignment.session,
      deleted_submissions: submissions.length
    });

  } catch (err) {
    if (transactionStarted) {
      await client.query("ROLLBACK");
    }

    console.error("DELETE ADMIN ASSIGNMENT ERROR:", err);

    return res.status(500).json({
      success: false,
      message: err.message
    });

  } finally {
    client.release();
  }
}


// ============================================================
// ================= GET ADMIN TASKS ===========================
// ============================================================
async function getTasksByClass(req, res) {
  try {
    const { className } = req.params;
    const { session } = req.query;

    if (!session) {
      return res.status(400).json({
        success: false,
        message: "Session required"
      });
    }

    const { rows } = await db.query(
      `
      SELECT
        a.id,
        a.id AS assignment_id,
        a.task_title,
        a.subject,
        a.class,
        a.deadline,
        a.file_path,
        a.uploaded_at AS latest_upload,
        a.session

      FROM assignment_uploads a

      WHERE a.uploader_role = 'admin'
        AND a.class = $1
        AND a.session = $2

      ORDER BY a.uploaded_at DESC
      `,
      [className, session]
    );

    return res.json({
      success: true,
      tasks: rows
    });

  } catch (err) {
    console.error("GET TASKS ERROR:", err);

    return res.status(500).json({
      success: false,
      message: err.message
    });
  }
}


// ============================================================
// ================= GET SUBMISSIONS BY TASK ===================
// ============================================================
async function getSubmissionsByTask(req, res) {
  try {
    const { task_title } = req.params;
    const { class: className, session } = req.query;

    if (!className || !session) {
      return res.status(400).json({
        success: false,
        message: "Class and session required"
      });
    }

    const { rows } = await db.query(
      `
      SELECT
        s.id,
        s.task_title,
        s.subject,
        s.class,
        s.file_path,
        s.uploaded_at,
        s.rating,
        s.session,
        a.deadline,
        st.name AS student_name

      FROM assignment_uploads s

      JOIN students st
        ON st.id = s.student_id

      JOIN assignment_uploads a
        ON a.task_title = s.task_title
       AND a.uploader_role = 'admin'
       AND a.class = s.class
       AND a.session = s.session

      WHERE s.uploader_role = 'student'
        AND s.task_title = $1
        AND s.class = $2
        AND s.session = $3

      ORDER BY s.uploaded_at ASC
      `,
      [task_title, className, session]
    );

    return res.json({
      success: true,
      submissions: rows
    });

  } catch (err) {
    console.error("GET SUBMISSIONS ERROR:", err);

    return res.status(500).json({
      success: false,
      message: err.message
    });
  }
}


// ============================================================
// ================= UPDATE RATING =============================
// ============================================================
async function updateRating(req, res) {
  try {
    const { id } = req.params;
    const { rating } = req.body;

    if (
      rating === undefined ||
      Number(rating) < 0 ||
      Number(rating) > 10
    ) {
      return res.status(400).json({
        success: false,
        message: "Rating must be between 0 and 10"
      });
    }

    // Fetch existing submission session
    const { rows: existing } = await db.query(
      `SELECT session
       FROM assignment_uploads
       WHERE id = $1
       AND uploader_role = 'student'`,
      [id]
    );

    if (!existing.length) {
      return res.status(404).json({
        success: false,
        message: "Submission not found"
      });
    }

    const session = existing[0].session;

    const { rows } = await db.query(
      `
      UPDATE assignment_uploads
      SET rating = $1
      WHERE id = $2
        AND session = $3
        AND uploader_role = 'student'
      RETURNING *
      `,
      [Number(rating), id, session]
    );

    return res.json({
      success: true,
      data: rows[0]
    });

  } catch (err) {
    console.error("UPDATE RATING ERROR:", err);

    return res.status(500).json({
      success: false,
      message: err.message
    });
  }
}


// ============================================================
// ================= EDIT ADMIN ASSIGNMENT =====================
// ============================================================
async function editAssignment(req, res) {
  try {
    const { id } = req.params;

    const {
      task_title,
      subject,
      class: className,
      deadline,
      session
    } = req.body;

    // 1. Fetch existing assignment
    const { rows } = await db.query(
      `SELECT *
       FROM assignment_uploads
       WHERE id = $1
       AND uploader_role = 'admin'`,
      [id]
    );

    if (!rows.length) {
      return res.status(404).json({
        success: false,
        message: "Assignment not found"
      });
    }

    const old = rows[0];

    // 2. Keep old values if not changed
    let filePath = old.file_path;
    let storageType = old.storage_type;

    const updatedSession = session || old.session;

    // 3. Upload new PDF if provided
    if (req.file) {
      const newFileName =
        `${Date.now()}-${req.file.originalname}`;

      const folder =
        `assignments/admin/class-${className || old.class}`;

      const newPath = `${folder}/${newFileName}`;

      const { error } = await supabase.storage
        .from(ASSIGNMENT_BUCKET)
        .upload(newPath, req.file.buffer, {
          contentType: req.file.mimetype
        });

      if (error) throw error;

      const { data } = supabase.storage
        .from(ASSIGNMENT_BUCKET)
        .getPublicUrl(newPath);

      filePath = data.publicUrl;
      storageType = "supabase";
    }

    // 4. Update assignment including session
    const { rows: updated } = await db.query(
      `
      UPDATE assignment_uploads
      SET task_title = $1,
          subject = $2,
          class = $3,
          deadline = $4,
          file_path = $5,
          storage_type = $6,
          session = $7
      WHERE id = $8
      AND uploader_role = 'admin'
      RETURNING *
      `,
      [
        task_title ?? old.task_title,
        subject ?? old.subject,
        className ?? old.class,
        deadline ?? old.deadline,
        filePath,
        storageType,
        updatedSession,
        id
      ]
    );

    // 5. Delete old file after successful update
    if (
      req.file &&
      old.storage_type === "supabase" &&
      old.file_path
    ) {
      try {
        const marker =
          `/storage/v1/object/public/${ASSIGNMENT_BUCKET}/`;

        const url = new URL(old.file_path);

        const objectPath = decodeURIComponent(
          url.pathname.split(marker)[1] || ""
        );

        if (objectPath) {
          const { error } = await supabase.storage
            .from(ASSIGNMENT_BUCKET)
            .remove([objectPath]);

          if (error) {
            console.error("OLD FILE DELETE ERROR:", error);
          }
        }
      } catch (deleteError) {
        console.error("OLD FILE DELETE ERROR:", deleteError);
      }
    }

    return res.json({
      success: true,
      message: "Assignment updated successfully",
      data: updated[0]
    });

  } catch (err) {
    console.error("EDIT ASSIGNMENT ERROR:", err);

    return res.status(500).json({
      success: false,
      message: err.message
    });
  }
}


// ============================================================
// ================= EXPORT ====================================
// ============================================================
module.exports = {
  uploadAssignment,
  deleteAssignment,
  getAssignmentsByClass,
  getTasksByClass,
  editAssignment,
  getSubmissionsByTask,
  updateRating,
  deleteAdminAssignment
};
