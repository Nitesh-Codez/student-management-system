const db = require("../db");
const { createClient } = require("@supabase/supabase-js");
const cloudinary = require("cloudinary").v2;

// ================= SUPABASE (SERVER SIDE) =================
const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY // ✅ MUST
);

const SUPABASE_STUDY_BUCKET =
  process.env.SUPABASE_STUDY_BUCKET || "study-materials";


// ================= CLOUDINARY (OLD DATA ONLY) =================
cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
});



// ================= UPLOAD (ONLY SUPABASE) =================
async function uploadStudyMaterial(req, res) {
  const { title, class_name, subject } = req.body;

  if (!title || !class_name || !subject || !req.file) {
    return res.status(400).json({
      success: false,
      message: "Details missing!",
    });
  }

  try {
    const fileName = `${Date.now()}-${req.file.originalname}`;
    const filePath = `class-${class_name}/${fileName}`;

    // 1️⃣ Upload to Supabase
    const { error } = await supabase.storage
      .from(SUPABASE_STUDY_BUCKET)
      .upload(filePath, req.file.buffer, {
        contentType: req.file.mimetype,
        upsert: false,
      });

    if (error) throw error;

    // 2️⃣ Get public URL
    const {
      data: { publicUrl },
    } = supabase.storage.from(SUPABASE_STUDY_BUCKET).getPublicUrl(filePath);

    // 3️⃣ Save in DB
    const sql = `
      INSERT INTO study_material
      (title, class_name, subject, file_path, storage_type)
      VALUES ($1, $2, $3, $4, 'supabase')
    `;

    await db.query(sql, [title, class_name, subject, publicUrl]);

    res.json({
      success: true,
      message: "Supabase me upload ho gaya 🔥",
      url: publicUrl,
    });
  } catch (err) {
    console.error("UPLOAD ERROR:", err);
    res.status(500).json({
      success: false,
      message: err.message,
    });
  }
}

// ================= FETCH (BOTH CLOUDS) =================
async function getMaterialByClass(req, res) {
  try {
    const sql = `
      SELECT *
      FROM study_material
      WHERE class_name = $1
      ORDER BY uploaded_at DESC
    `;

    const { rows } = await db.query(sql, [req.params.className]);

    res.json({
      success: true,
      materials: rows,
    });
  } catch (err) {
    console.error("FETCH ERROR:", err);
    res.status(500).json({
      success: false,
      message: err.message,
    });
  }
}


// ================= DELETE (AUTO DETECT CLOUD) =================

async function deleteMaterial(req, res) {
  try {
    const { id } = req.params;

    // 1. Fetch material
    const { rows } = await db.query(
      `SELECT file_path, storage_type
       FROM study_material
       WHERE id = $1`,
      [id]
    );

    if (!rows.length) {
      return res.status(404).json({
        success: false,
        message: "Material not found"
      });
    }

    const { file_path, storage_type } = rows[0];

    // 2. Delete from Supabase
    if (storage_type === "supabase" && file_path) {
      const marker =
        `/storage/v1/object/public/${SUPABASE_STUDY_BUCKET}/`;

      const url = new URL(file_path);
      const filePath = url.pathname.split(marker)[1];

      if (filePath) {
        const { error } = await supabase.storage
          .from(SUPABASE_STUDY_BUCKET)
          .remove([decodeURIComponent(filePath)]);

        if (error) throw error;
      }
    }

    // 3. Delete from old Cloudinary
    else if (storage_type === "cloudinary" && file_path) {
      const publicId = file_path
        .split("/upload/")[1]
        ?.replace(/^v\d+\//, "")
        ?.replace(/\.[^/.]+$/, "");

      if (publicId) {
        const result = await cloudinary.uploader.destroy(
          publicId,
          { resource_type: "auto" }
        );

        if (result.result !== "ok" &&
            result.result !== "not found") {
          throw new Error("Cloudinary file deletion failed");
        }
      }
    }

    // 4. Delete database record
    await db.query(
      `DELETE FROM study_material WHERE id = $1`,
      [id]
    );

    return res.json({
      success: true,
      message: "Study material deleted successfully"
    });

  } catch (err) {
    console.error("DELETE ERROR:", err);

    return res.status(500).json({
      success: false,
      message: err.message
    });
  }
}


// ================= EDIT STUDY MATERIAL =================

async function editStudyMaterial(req, res) {
  try {
    const { id } = req.params;
    const { title, class_name, subject } = req.body;

    // 1. Existing material fetch
    const { rows } = await db.query(
      `SELECT * FROM study_material WHERE id = $1`,
      [id]
    );

    if (!rows.length) {
      return res.status(404).json({
        success: false,
        message: "Material not found"
      });
    }

    const old = rows[0];

    let filePath = old.file_path;
    let storageType = old.storage_type;

    // 2. New PDF upload (if provided)
    if (req.file) {
      const fileName = `${Date.now()}-${req.file.originalname}`;
      const folder = `class-${class_name || old.class_name}`;
      const newPath = `${folder}/${fileName}`;

      const { error } = await supabase.storage
        .from(SUPABASE_STUDY_BUCKET)
        .upload(newPath, req.file.buffer, {
          contentType: req.file.mimetype,
          upsert: false
        });

      if (error) throw error;

      const { data } = supabase.storage
        .from(SUPABASE_STUDY_BUCKET)
        .getPublicUrl(newPath);

      filePath = data.publicUrl;
      storageType = "supabase";
    }

    // 3. Update database
    const { rows: updated } = await db.query(
      `UPDATE study_material
       SET title = $1,
           class_name = $2,
           subject = $3,
           file_path = $4,
           storage_type = $5
       WHERE id = $6
       RETURNING *`,
      [
        title ?? old.title,
        class_name ?? old.class_name,
        subject ?? old.subject,
        filePath,
        storageType,
        id
      ]
    );

    // 4. Delete old file after successful update
    if (req.file && old.file_path) {
      try {
        if (old.storage_type === "supabase") {
          const marker =
            `/storage/v1/object/public/${SUPABASE_STUDY_BUCKET}/`;

          const oldPath = new URL(old.file_path)
            .pathname.split(marker)[1];

          if (oldPath) {
            const { error } = await supabase.storage
              .from(SUPABASE_STUDY_BUCKET)
              .remove([oldPath]);

            if (error) console.error("Old file delete error:", error);
          }
        }

        // Old Cloudinary file
        else if (old.storage_type === "cloudinary") {
          const publicId = old.file_path
            .split("/upload/")[1]
            ?.replace(/^v\d+\//, "")
            ?.replace(/\.[^/.]+$/, "");

          if (publicId) {
            await cloudinary.uploader.destroy(publicId, {
              resource_type: "auto"
            });
          }
        }
      } catch (deleteError) {
        console.error("OLD FILE DELETE ERROR:", deleteError);
      }
    }

    res.json({
      success: true,
      message: "Study material updated successfully",
      data: updated[0]
    });

  } catch (err) {
    console.error("EDIT MATERIAL ERROR:", err);

    res.status(500).json({
      success: false,
      message: err.message
    });
  }
}


// ================= ADD STUDY VIDEO =================

async function addStudyVideo(req, res) {
  try {
    const { title, class_name, subject, video_url } = req.body;

    if (!title || !class_name || !subject || !video_url) {
      return res.status(400).json({
        success: false,
        message: "All fields are required"
      });
    }

    const { rows } = await db.query(
      `INSERT INTO study_material
       (title, class_name, subject, video_url)
       VALUES ($1, $2, $3, $4)
       RETURNING *`,
      [title, class_name, subject, video_url]
    );

    res.status(201).json({
      success: true,
      message: "Video added successfully",
      video: rows[0]
    });

  } catch (err) {
    console.error("ADD VIDEO ERROR:", err);

    res.status(500).json({
      success: false,
      message: err.message
    });
  }
}
// ================= FETCH STUDY VIDEOS =================

async function getStudyVideosByClass(req, res) {
  try {
    const { rows } = await db.query(
      `SELECT *
       FROM study_material
       WHERE class_name = $1
       AND video_url IS NOT NULL
       ORDER BY uploaded_at DESC`,
      [req.params.className]
    );

    res.json({
      success: true,
      videos: rows
    });

  } catch (err) {
    console.error("FETCH VIDEO ERROR:", err);

    res.status(500).json({
      success: false,
      message: err.message
    });
  }
}
module.exports = {
  uploadStudyMaterial,
  getMaterialByClass,
  deleteMaterial,
  editStudyMaterial,
  addStudyVideo,
  getStudyVideosByClass
};