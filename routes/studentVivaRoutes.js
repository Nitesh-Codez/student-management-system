
const express = require("express");
const router = express.Router();

const studentViva = require("../controllers/studentVivaController");

// ======================================================
// STUDENT VIVA ROUTES
// ======================================================

// Get available vivas
router.get(
    "/available",
    studentViva.getAvailableVivas
);

// Start viva
router.post(
    "/:id/start",
    studentViva.startViva
);

// Submit answer and get AI evaluation
router.post(
    "/attempt/:attemptId/answer",
    studentViva.submitVivaAnswer
);

// Generate next AI question
router.get(
    "/attempt/:attemptId/next",
    studentViva.getNextQuestion
);

// Complete viva
router.post(
    "/attempt/:attemptId/submit",
    studentViva.completeViva
);

// Student viva history
router.get(
    "/history",
    studentViva.getVivaHistory
);

// Detailed viva report
router.get(
    "/report/:attemptId",
    studentViva.getVivaReport
);

router.post("/attempt/:attemptId/snapshot", studentViva.uploadVivaSnapshot);
router.delete("/attempt/:attemptId/snapshots", studentViva.deleteVivaSnapshots);

module.exports = router;
