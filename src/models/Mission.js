/**
 * WHAT:
 * Mission stores teacher-authored or bank-backed lesson activities assigned to
 * a student for a specific subject, date, and timetable slot.
 * WHY:
 * The current mission flow is still active while the frozen criterion-based
 * progression system is being built, so this model needs explicit boundaries.
 * HOW:
 * Save date-scoped draft and published missions with teach-first question
 * content so teachers can prepare work ahead of the scheduled lesson.
 */
const mongoose = require("mongoose");

// WHY: References are attributed question metadata, separate from immutable
// answers/results; teachers may add sources during review without rescoring.
const questionReferenceSchema = new mongoose.Schema({
  questionIndex: { type: Number, required: true, min: 0, max: 9 },
  questionId: { type: String, default: "", maxlength: 160 },
  name: { type: String, required: true, maxlength: 160 },
  url: { type: String, required: true, maxlength: 2048 },
  addedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  addedByRole: { type: String, enum: ["student", "teacher"], required: true },
  addedAt: { type: Date, default: Date.now },
});

const missionQuestionSchema = new mongoose.Schema(
  {
    id: {
      type: String,
      default: "",
      trim: true,
      maxlength: 160,
      // WHY: Question evidence must follow the authored question through
      // draft edits instead of relying only on a changeable list position.
    },
    answerMode: {
      type: String,
      enum: ["multiple_choice", "short_answer"],
      default: "multiple_choice",
      trim: true,
      // WHY: Theory missions use teacher-reviewed short answers while the
      // standard mission flow still uses multiple-choice questions.
    },
    learningText: {
      type: String,
      default: "",
      trim: true,
      // WHY: Missions teach before questioning so the student answers from
      // taught content instead of being tested on untaught knowledge.
    },
    // WHY: Optional pictures support every question format without changing answers.
    imageDataUrl: { type: String, default: "", maxlength: 700000 },
    imageDescription: { type: String, default: "", maxlength: 6000 },
    learningVideoUrl: {
      type: String,
      default: "",
      trim: true,
      maxlength: 300,
      // WHY: Supporting media is optional and teacher-selected; an empty
      // default keeps every existing mission document backward compatible.
    },
    learningVideoPlacement: {
      type: String,
      enum: ["beforeLearnFirst", "afterLearnFirst", "afterExplanation"],
      default: "afterLearnFirst",
      // WHY: Learn First remains the default anchor while still allowing the
      // teacher to place optional support before learning or after feedback.
    },
    prompt: {
      type: String,
      required: true,
      trim: true,
    },
    options: {
      type: [String],
      default: [],
      validate: {
        validator(value) {
          if (this.answerMode === "short_answer") {
            // WHY: Theory questions are written responses, so they do not store
            // A/B/C/D options in persistence.
            return Array.isArray(value) && value.length === 0;
          }
          return Array.isArray(value) && value.length === 4;
        },
        message:
          "Mission questions must include exactly four answer options unless they are short-answer theory questions.",
      },
    },
    correctIndex: {
      type: Number,
      default: -1,
      validate: {
        validator(value) {
          if (this.answerMode === "short_answer") {
            return Number(value) === -1;
          }
          return Number.isInteger(value) && value >= 0 && value <= 3;
        },
        message:
          "Mission questions must use a correctIndex between 0 and 3 unless they are short-answer theory questions.",
      },
    },
    explanation: {
      type: String,
      default: "",
      trim: true,
    },
    expectedAnswer: {
      type: String,
      default: "",
      trim: true,
      // WHY: Theory answers need teacher-authored success criteria so result
      // review stays auditable without forcing brittle auto-marking.
    },
    minWordCount: {
      type: Number,
      min: 0,
      max: 500,
      default: 0,
      // WHY: Teachers set a short-answer word expectation per theory question
      // so students know the minimum depth required before progression.
    },
    allowStudentUpload: {
      type: Boolean,
      default: false,
      // WHY: File permission is authored per question. Historical missions
      // remain safely disabled without requiring a data migration.
    },
  },
  { _id: false },
);

const missionSchema = new mongoose.Schema(
  {
    questionReferences: { type: [questionReferenceSchema], default: [] },
    studentId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    subjectId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Subject",
      required: true,
      index: true,
    },
    // WHY: Identical Task Focus codes in different units must not share reports.
    // Missing historical links remain unassigned until explicitly reconciled.
    unitId: { type: mongoose.Schema.Types.ObjectId, ref: "Unit", default: null },
    // Teacher-confirmed mission learning objective; not a replacement for canonical curriculum wording.
    learningObjective: { type: String, trim: true, default: "", maxlength: 5000 },
    sessionType: {
      type: String,
      enum: ["morning", "afternoon"],
      required: true,
    },
    title: {
      type: String,
      required: true,
      trim: true,
    },
    teacherNote: {
      type: String,
      default: "",
      trim: true,
    },
    sourceUnitText: {
      type: String,
      default: "",
      trim: true,
    },
    sourceRawText: {
      type: String,
      default: "",
      trim: true,
      // WHY: Teachers need to re-open the exact full extracted upload text
      // later (not only a task-scoped subset) when editing or regenerating.
    },
    sourceFileName: {
      type: String,
      default: "",
      trim: true,
    },
    sourceFileType: {
      type: String,
      default: "",
      trim: true,
    },
    draftFormat: {
      type: String,
      enum: ["QUESTIONS", "THEORY", "ESSAY_BUILDER"],
      default: "QUESTIONS",
      // WHY: Daily missions can be standard questions, fast-focus theory
      // checks, or essay-builder drafts, and the frontend must know which
      // rendering path to use.
    },
    essayMode: {
      type: String,
      enum: ["NORMAL", "STRETCH_15", "STRETCH_20"],
      default: null,
      // WHY: Essay builder missions use a fixed teacher-selected matrix mode so
      // generated sentence/word targets remain explicit and auditable.
    },
    draftJson: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
      // WHY: Essay builder drafts store the Groq JSON payload as-is so the
      // student experience can render the exact A/B/C/D sentence structure.
    },
    source: {
      type: String,
      enum: ["groq", "bank"],
      default: "groq",
    },
    status: {
      type: String,
      enum: ["draft", "published"],
      default: "draft",
      index: true,
      // WHY: Teacher review must happen before a student can access AI-assisted
      // content, so missions cannot skip the draft state.
    },
    isArchived: {
      type: Boolean,
      default: false,
      index: true,
      // WHY: Archive hides an unapproved draft without destroying its content
      // or its assessment A/B audit metadata.
    },
    archivedAt: {
      type: Date,
      default: null,
    },
    archivedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
      // WHY: Draft archive actions are teacher-owned and must remain
      // attributable if recovery/audit tooling is added later.
    },
    aiModel: {
      type: String,
      default: "",
      trim: true,
    },
    publishedAt: {
      type: Date,
      default: null,
    },
    availableOnDate: {
      type: String,
      default: "",
      trim: true,
      index: true,
      // WHY: Preserve original lesson context without expiring unfinished work.
    },
    availableOnDay: {
      type: String,
      default: "",
      trim: true,
    },
    difficulty: {
      type: String,
      enum: ["easy", "medium", "hard"],
      default: "medium",
    },
    taskCodes: {
      type: [String],
      default: [],
      validate: {
        validator(value) {
          return (
            Array.isArray(value) &&
            value.length <= 8 &&
            value.every((item) => /^[PMD]\d+$/i.test(String(item || "").trim()))
          );
        },
        message: "Task codes must be like P1, P2, M1, or D1.",
      },
      // WHY: Teachers need explicit task targeting (for example P1/P2) so the
      // generated mission assesses the selected qualification criteria.
    },
    taskFocusAssignedAt: {
      type: Date,
      default: null,
      index: true,
      // WHY: New-term pathway reporting needs a reliable workflow boundary
      // without guessing a term date or modifying historical tagged missions.
    },
    assessmentSequenceByTaskCode: {
      type: Map,
      of: {
        type: String,
        enum: ["A", "B"],
      },
      default: {},
      // WHY: A/B is optional per task code, so sequence identity must remain
      // auditable even when a teacher later edits the human-facing title.
    },
    certificationPlanId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "StudentCertificationPlan",
      default: null,
      // WHY: Certification evidence must point back to the exact active plan
      // version the teacher used when authoring the mission.
    },
    certificationPlanVersion: {
      type: Number,
      min: 0,
      default: 0,
      // WHY: Version snapshots stop later plan edits from silently changing the
      // qualification meaning of already-assigned missions.
    },
    certificationPlanSource: {
      type: String,
      enum: ["none", "teacher_plan", "subject_template"],
      default: "none",
      trim: true,
      // WHY: Older missions may still fall back to subject templates, so the
      // snapshot must record which certification source was active.
    },
    certificationLabelSnapshot: {
      type: String,
      default: "",
      trim: true,
    },
    certificationRequiredTaskCodesSnapshot: {
      type: [String],
      default: [],
      validate: {
        validator(value) {
          return (
            Array.isArray(value) &&
            value.every((item) => /^[PMD]\d+$/i.test(String(item || "").trim()))
          );
        },
        message:
          "certificationRequiredTaskCodesSnapshot must use task codes like P1, P2, M1, or D1.",
      },
      // WHY: Mission-level snapshots preserve the exact required objective set
      // used at author time even if the live student plan changes later.
    },
    xpReward: {
      type: Number,
      min: 10,
      max: 50,
      default: 20,
      // WHY: Teacher-authored missions should carry an explicit reward so the
      // earned XP matches the planned effort instead of always using one fixed value.
    },
    manualResultOnly: {
      type: Boolean,
      default: false,
      index: true,
      // WHY: Teacher-uploaded offline results need a lesson-linked mission id
      // for audit history without surfacing as a playable student mission.
    },
    latestScoreCorrect: {
      type: Number,
      min: 0,
      default: 0,
      // WHY: Assigned-mission progress needs a persisted correct-answer count
      // so teacher dashboards can show score state without recomputing from text.
    },
    latestScoreTotal: {
      type: Number,
      min: 0,
      default: 0,
      // WHY: Persisting score denominator keeps score labels stable (for
      // example 0/8) even before a student has completed the mission.
    },
    latestScorePercent: {
      type: Number,
      min: 0,
      max: 100,
      default: 0,
    },
    latestXpEarned: {
      type: Number,
      min: 0,
      default: 0,
      // WHY: XP for assigned missions is score-based, so each mission must
      // keep the last earned XP value for panel and card progress rendering.
    },
    // Assignment lifecycle is independent of the original lesson date.
    startedAt: { type: Date, default: null },
    completedAt: { type: Date, default: null },
    assignmentRootId: { type: mongoose.Schema.Types.ObjectId, ref: "Mission", default: null },
    assignmentAttempt: { type: Number, min: 1, default: 1 },
    latestResultPackageId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "ResultPackage",
      default: null,
      // WHY: Teachers need one-click access to the newest auditable result
      // package linked to this mission from the session dashboard.
    },
    questions: {
      type: [missionQuestionSchema],
      default: [],
      validate: {
        validator(value) {
          if (this.draftFormat === "ESSAY_BUILDER") {
            return Array.isArray(value);
          }
          if (this.draftFormat === "THEORY") {
            // WHY: Theory is intentionally a short fast-focus format, so saved
            // drafts must remain between 2 and 5 short-answer questions.
            return Array.isArray(value) && value.length >= 2 && value.length <= 5;
          }
          return Array.isArray(value) && value.length > 0 && value.length <= 10;
        },
        message:
          "Mission must include 2 to 5 theory questions or 1 to 10 standard questions.",
      },
      // WHY: Missions stay intentionally bounded so the flow remains suitable
      // for attention support and does not overwhelm the learner.
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    reusedFromMissionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Mission",
      default: null,
      // WHY: A server-owned source link makes copy actions auditable and lets
      // persistence reject accidental double-click duplicates safely.
    },
    redoOfMissionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Mission",
      default: null,
      index: true,
      // WHY: Redo attempts must retain an auditable link to the completed
      // mission whose content was copied without changing that old mission.
    },
    // Freeze the review state at the instant a teacher requests a revision.
    redoReviewStatusAtRequest: {type:String,enum:["pending_review","scored","unknown"],default:"unknown"},
    redoOfResultPackageId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "ResultPackage",
      default: null,
      // WHY: The exact submitted evidence that seeded editable redo work must
      // remain identifiable while its score and feedback stay historical.
    },
    evidenceCurrentExcluded: {
      type: Boolean,
      default: false,
      index: true,
      // WHY: A moved-out mission remains in history but must not continue to
      // win current-stage report selection under its incorrect task focus.
    },
    evidenceMovedFromTaskCode: {
      type: String,
      default: "",
      uppercase: true,
      trim: true,
      match: /^$|^[PMD]\d+$/,
    },
    evidenceMovedToTaskCode: {
      type: String,
      default: "",
      uppercase: true,
      trim: true,
      match: /^$|^[PMD]\d+$/,
    },
    evidenceMovedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    evidenceMovedAt: {
      type: Date,
      default: null,
    },
    evidenceReclassificationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "EvidenceReclassification",
      default: null,
      index: true,
    },
  },
  {
    timestamps: true,
  },
);

missionSchema.index({
  studentId: 1,
  subjectId: 1,
  sessionType: 1,
  status: 1,
  isArchived: 1,
  createdAt: -1,
});

missionSchema.index(
  {
    createdBy: 1,
    studentId: 1,
    reusedFromMissionId: 1,
    availableOnDate: 1,
    sessionType: 1,
  },
  {
    unique: true,
    partialFilterExpression: {
      reusedFromMissionId: { $type: "objectId" },
    },
    name: "unique_reused_mission_target_slot",
  },
);

missionSchema.index(
  { redoOfResultPackageId: 1 },
  {
    unique: true,
    partialFilterExpression: {
      redoOfResultPackageId: { $type: "objectId" },
    },
    name: "unique_redo_source_result",
  },
);

require("../utils/schoolScope").schoolScopedSchema(missionSchema);

module.exports = mongoose.model("Mission", missionSchema);
