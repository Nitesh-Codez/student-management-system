
const express = require("express");
const router = express.Router();

const {
  createForm,
  getAllForms,
  getFormById,
  updateForm,
  deleteForm,
  submitResponse,
  getFormResponses,
  deleteResponse
} = require("../controllers/adminFormsController");

// Admin routes
router.post("/", createForm);
router.get("/", getAllForms);
router.get("/:id", getFormById);
router.put("/:id", updateForm);
router.delete("/:id", deleteForm);

// Public form submission
router.post("/:id/submit", submitResponse);

// Admin response management
router.get("/:id/responses", getFormResponses);
router.delete("/responses/:responseId", deleteResponse);

module.exports = router;
