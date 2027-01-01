/**
 * WHAT:
 * MissionWorkDraft stores one learner's unfinished objective, Theory or Essay Builder work.
 * WHY:
 * Refreshes and later sessions must restore editable work without turning a
 * save action into scored, completed, or qualification evidence.
 * HOW:
 * Keep one versioned draft per student and mission, with format-specific
 * response fields and an explicit in-progress/submitted lifecycle.
 */
const mongoose = require("mongoose");

const theoryResponseSchema = new mongoose.Schema(
  {
    questionIndex: { type: Number, required: true, min: 0, max: 9 },
    answerText: { type: String, default: "", maxlength: 20000 },
    wordCount: { type: Number, default: 0, min: 0, max: 5000 },
    updatedAt: { type: Date, default: Date.now },
  },
  { _id: false },
);

const blankSelectionSchema = new mongoose.Schema(
  {
    sentenceId: { type: String, required: true, trim: true, maxlength: 120 },
    blankId: { type: String, required: true, trim: true, maxlength: 120 },
    selectedOption: {
      type: String,
      enum: ["A", "B", "C", "D"],
      required: true,
    },
  },
  { _id: false },
);

const objectiveResponseSchema = new mongoose.Schema({
  questionIndex: { type: Number, required: true, min: 0, max: 59 },
  selectedIndex: { type: Number, required: true, min: 0, max: 3 },
  answeredAt: { type: Date, default: null },
}, { _id: false });

const objectiveAttemptSchema = new mongoose.Schema({
  attemptId: { type: String, required: true, trim: true, maxlength: 120 },
  responses: { type: [objectiveResponseSchema], default: [] },
  currentQuestionIndex: { type: Number, required: true, min: 0, max: 60 },
  revision: { type: Number, min: 1, max: 2147483647 },
}, { _id: false });

const missionWorkDraftSchema = new mongoose.Schema(
  {
    studentId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    missionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Mission",
      required: true,
      index: true,
    },
    subjectId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Subject",
      required: true,
      index: true,
    },
    missionType: {
      type: String,
      enum: ["QUESTIONS", "THEORY", "ESSAY_BUILDER"],
      required: true,
    },
    // WHY: An objective snapshot is unscored work, not a result or audit event.
    objectiveAttempt: { type: objectiveAttemptSchema, default: null },
    theoryResponses: {
      type: [theoryResponseSchema],
      default: [],
    },
    essayBuilder: {
      selectedAnswers: { type: [blankSelectionSchema], default: [] },
      currentSentenceIndex: { type: Number, default: 0, min: 0, max: 60 },
      finalEssayText: { type: String, default: "", maxlength: 100000 },
      finalEssayWordCount: { type: Number, default: 0, min: 0, max: 20000 },
      updatedAt: { type: Date, default: null },
    },
    status: {
      type: String,
      enum: ["in_progress", "submitted"],
      default: "in_progress",
      index: true,
    },
    version: { type: Number, default: 1, min: 1 },
    submittedAt: { type: Date, default: null },
    resultPackageId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "ResultPackage",
      default: null,
    },
  },
  { timestamps: true },
);

missionWorkDraftSchema.index(
  { studentId: 1, missionId: 1 },
  { unique: true, name: "unique_student_mission_work_draft" },
);

require("../utils/schoolScope").schoolScopedSchema(missionWorkDraftSchema);

module.exports = mongoose.model("MissionWorkDraft", missionWorkDraftSchema);
