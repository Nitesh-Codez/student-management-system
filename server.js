const express = require("express");
const cors = require("cors");
const path = require("path");
require("dotenv").config();

// ==================== ROUTES ====================
const authRoutes = require("./routes/authRoutes");
const studentRoutes = require("./routes/studentRoutes");
const attendanceRoutes = require("./routes/attendanceRoutes");
const feesRoutes = require("./routes/feesRoutes");
const marksRoutes = require("./routes/marksRoutes");
const studyMaterialRoutes = require("./routes/studyMaterialRoutes");
const newMarksRoutes = require("./routes/newMarksRoutes");
const feedbackRoutes = require("./routes/feedbackRoutes");
const assignmentRoutes = require("./routes/assignmentRoutes");
const meetingRoutes = require("./routes/meetingRoutes");
const studentsProfileRoute = require("./routes/studentsProfileRoute");
const teacherAssignmentsRoutes = require("./routes/teacherAssignmentsRoutes");
const teacherRoutes = require("./routes/teacherRoutes");
const resultRoutes = require("./routes/resultRoutes");
const quizRoutes = require("./routes/quizRoutes.js");
const dropRoutes = require("./routes/dropRoutes.js");
const examRoutes = require("./routes/examRoutes.js");
const studentStarsRoutes = require("./routes/studentStarsRoutes");
const academicRoutes = require("./routes/academicDocumentRoutes.js");
const holidayRoutes = require("./routes/holidayRoutes");
const aiInterviewRoutes = require("./routes/aiInterviewRoutes.js");
const adminVivaRoutes = require("./routes/adminVivaRoutes");
const studentVivaRoutes = require("./routes/studentVivaRoutes");
const adminFormsRoutes = require("./routes/adminFormsRoutes");

// ==================== DB INIT ====================
const db = require("./db");

const app = express();

// ==================== MIDDLEWARE ====================
app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// ==================== TEST ====================
app.get("/", (req, res) => {
  res.send("Server is running!");
});

// ==================== ROUTES ====================
app.use("/api/auth", authRoutes);
app.use("/api/students", studentRoutes);
app.use("/api/attendance", attendanceRoutes);
app.use("/api/fees", feesRoutes);
app.use("/api/marks", marksRoutes);
app.use("/api/study-material", studyMaterialRoutes);
app.use("/api/new-marks", newMarksRoutes);
app.use("/api/feedback", feedbackRoutes);
app.use("/api/assignments", assignmentRoutes);
app.use("/api/meeting", meetingRoutes);
app.use("/api/students", studentsProfileRoute);
app.use("/api/teachers", teacherRoutes);
app.use("/api/teacher-assignments", teacherAssignmentsRoutes);
app.use("/api/results", resultRoutes);
app.use("/api/quiz", quizRoutes);
app.use("/api/drop", dropRoutes);
app.use("/api/student-stars", studentStarsRoutes);
app.use("/api/exam", examRoutes);
app.use("/api/exams-details", academicRoutes);
app.use("/api/holidays", holidayRoutes);
app.use("/api/interview", aiInterviewRoutes);
app.use("/api/admin/viva", adminVivaRoutes);
app.use("/api/student/viva", studentVivaRoutes);
app.use("/api/admin-forms", adminFormsRoutes);


// ==================== TTS ROUTE (FOR AVATAR LIP-SYNC) ====================
app.post("/api/tts", async (req, res) => {
  try {
    const text = String(req.body?.text || "").trim();
    const language = String(req.body?.language || "en-IN");

    if (!text) {
      return res.status(400).json({
        success: false,
        message: "Text is required",
      });
    }

    if (text.length > 4096) {
      return res.status(400).json({
        success: false,
        message: "Text is too long",
      });
    }

    const apiKey = (process.env.OPENAI_API_KEY || "").trim();

    if (!apiKey) {
      return res.status(500).json({
        success: false,
        message: "OPENAI_API_KEY is missing",
      });
    }

    const instructions = language.startsWith("hi")
      ? "Speak clearly and naturally in Hindi. Use a friendly, professional teacher-like tone."
      : "Speak clearly and naturally in English. Use a friendly, professional teacher-like tone.";

    const response = await fetch(
      "https://api.openai.com/v1/audio/speech",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: "gpt-4o-mini-tts",
          voice: "marin",
          input: text,
          instructions,
          response_format: "mp3",
        }),
      }
    );

    if (!response.ok) {
      const errorText = await response.text();
      console.error("OpenAI TTS API Error:", response.status, errorText);

      return res.status(502).json({
        success: false,
        message: "OpenAI TTS generation failed",
      });
    }

    const audioBuffer = Buffer.from(
      await response.arrayBuffer()
    );

    res.setHeader("Content-Type", "audio/mpeg");
    res.setHeader("Content-Length", audioBuffer.length);
    res.setHeader("Cache-Control", "no-store");

    return res.status(200).send(audioBuffer);

  } catch (err) {
    console.error("TTS route error:", err);

    return res.status(500).json({
      success: false,
      message: "TTS generation failed",
    });
  }
});

// ==================== STATIC FILES ====================
app.use("/uploads", express.static(path.join(__dirname, "uploads")));
app.use(
  "/private_uploads",
  express.static(path.join(__dirname, "private_uploads"))
);

// ==================== 404 ====================
app.use((req, res) => {
  res.status(404).json({ success: false, message: "Route not found" });
});

// ==================== START SERVER ====================
const PORT = process.env.PORT || 5000;
app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});