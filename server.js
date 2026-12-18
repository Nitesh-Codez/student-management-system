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


const { MsEdgeTTS, OUTPUT_FORMAT } = require("msedge-tts");

// ==================== FREE TTS ROUTE (NO API KEY NEEDED) ====================
app.post("/api/tts", async (req, res) => {
  try {
    const text = String(req.body?.text || "").trim();
    const preferHindi = Boolean(req.body?.preferHindi);
    const gender = String(req.body?.assistant?.gender || "male").toLowerCase();

    if (!text) {
      return res.status(400).json({ success: false, message: "Text is required" });
    }

    // Free Indian Neural Voices
    const voice = preferHindi
      ? gender === "female"
        ? "hi-IN-SwaraNeural"
        : "hi-IN-MadhurNeural"
      : gender === "female"
      ? "en-IN-NeerjaNeural"
      : "en-IN-PrabhatNeural";

    const tts = new MsEdgeTTS();
    await tts.setMetadata(voice, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);

    const { audioStream } = tts.toStream(text);
    const chunks = [];

    audioStream.on("data", (chunk) => chunks.push(chunk));
    audioStream.on("end", () => {
      const audioBuffer = Buffer.concat(chunks);
      res.setHeader("Content-Type", "audio/mpeg");
      res.setHeader("Content-Length", audioBuffer.length);
      res.setHeader("Cache-Control", "no-store");
      return res.status(200).send(audioBuffer);
    });
    audioStream.on("error", (err) => {
      console.error("Edge TTS stream error:", err);
      if (!res.headersSent) {
        return res.status(500).json({ success: false, message: "TTS failed" });
      }
    });
  } catch (err) {
    console.error("TTS route error:", err);
    if (!res.headersSent) {
      return res.status(500).json({ success: false, message: "TTS generation failed" });
    }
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