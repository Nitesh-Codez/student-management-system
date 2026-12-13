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

// Forms routes
router.post("/create", createForm);
router.get("/all-forms", getAllForms);
router.get("/form/:id", getFormById);
router.put("/update/:id", updateForm);
router.delete("/delete/:id", deleteForm);

// Responses routes
router.post("/form/:id/submit", submitResponse);
router.get("/form/:id/responses", getFormResponses);
router.delete("/response/:responseId", deleteResponse);

module.exports = router;