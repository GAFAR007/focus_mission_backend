/**
 * WHAT:
 * student.routes registers dashboard, timetable, and mission session routes
 * for learners and supporting staff.
 * WHY:
 * Student-facing operations need one clear protected route surface so lesson
 * access, mission starts, and completions stay consistent.
 * HOW:
 * Apply auth, validate route and body data, then delegate student workflow
 * logic to student.controller.
 */
const express = require("express");
const multer = require("multer");
const { schoolBoundMiddleware } = require("../middleware/school.middleware");
const { body, param, query } = require("express-validator");

const studentController = require("../controllers/student.controller");
const helperController = require('../controllers/learningHelper.controller');
const {
  authorizeRoles,
  protect,
} = require("../middleware/auth.middleware");
const { validateRequest } = require("../middleware/validate.middleware");

const router = express.Router();
const questionEvidenceUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
});

router.use(protect);

// WHY: Helper navigation is bounded, read-only, and always uses the token owner.
// Unknown keys are rejected so speech cannot become an arbitrary text endpoint.
const helperNavigation = [
  authorizeRoles('student'),
  query('view').optional().isIn(['home', 'subjects', 'today', 'progress', 'subject', 'unit', 'criterion', 'work', 'attempts', 'activity', 'attempt', 'improve', 'learn', 'next']),
  query('subjectId').optional().isMongoId(),
  query('unitId').optional().matches(/^(?:[a-f0-9]{24}|unassigned)$/i),
  query('criterion').optional().matches(/^(?:[PMD]\d+|criterion_[a-f0-9]{24})$/i),
  query('activityId').optional().isMongoId(),
  query('resultId').optional().isMongoId(),
  query('speaker').optional().isIn(['robot', 'santa', 'pip', 'fern', 'snowdrop']),
  query('offset').optional().isInt({ min: 0, max: 10000 }),
  query().custom(value => Object.keys(value).every(key => ['view', 'subjectId', 'unitId', 'criterion', 'activityId', 'resultId', 'offset', 'speaker'].includes(key))),
  validateRequest,
];
router.get('/helper', helperNavigation, helperController.getPage);
router.post('/helper/speech', helperNavigation, body().custom(value => !value || !Object.keys(value).length), validateRequest, helperController.speakPage);

router.get(
  "/dashboard/:studentId",
  [
    authorizeRoles("student", "teacher", "mentor"),
    param("studentId").isMongoId().withMessage("Valid studentId is required."),
    validateRequest,
  ],
  studentController.getDashboard,
);

router.get(
  "/timetable/:studentId",
  [
    authorizeRoles("student", "teacher", "mentor"),
    param("studentId").isMongoId().withMessage("Valid studentId is required."),
    validateRequest,
  ],
  studentController.getTimetable,
);

router.get(
  "/subjects/:studentId/:subjectId/report",
  [
    authorizeRoles("student"),
    param("studentId").isMongoId().withMessage("Valid studentId is required."),
    param("subjectId").isMongoId().withMessage("Valid subjectId is required."),
    validateRequest,
  ],
  studentController.getSubjectReport,
);

// Self-only unit navigation and combined editable student copy.
router.get('/subjects/:subjectId/results-units', [
  authorizeRoles('student'), param('subjectId').isMongoId(), validateRequest,
], studentController.getOwnUnitResults);
router.get('/subjects/:subjectId/units/:unitId/student-copy.pptx', [
  authorizeRoles('student'), param('subjectId').isMongoId(), param('unitId').isMongoId(), validateRequest,
], studentController.exportOwnUnitPowerpoint);

// Revision drafts are private to the authenticated owner of the saved result.
router.get('/results/:resultPackageId/improvement-draft', [
  authorizeRoles('student'), param('resultPackageId').isMongoId(), validateRequest,
], studentController.getImprovementDraft);
router.put('/results/:resultPackageId/improvement-draft', [
  authorizeRoles('student'), param('resultPackageId').isMongoId(),
  body('answers').isArray({max:100}), body().custom(value => Object.keys(value||{}).every(key=>key==='answers')), validateRequest,
], studentController.saveImprovementDraft);

// WHY: Student copies are authorized against the logged-in result owner.
router.get('/results/:resultPackageId/student-copy.pptx', [
  authorizeRoles('student'), param('resultPackageId').isMongoId(), validateRequest,
], studentController.exportOwnStudentPowerpoint);

router.get(
  "/results/:resultPackageId",
  [
    authorizeRoles("student"),
    param("resultPackageId")
      .isMongoId()
      .withMessage("Valid resultPackageId is required."),
    validateRequest,
  ],
  studentController.getResultReport,
);

router.get(
  "/missions/assigned/:studentId",
  [
    authorizeRoles("student", "teacher", "mentor"),
    param("studentId").isMongoId().withMessage("Valid studentId is required."),
    query("subjectId").optional().isMongoId().withMessage("Valid subjectId is required."),
    query("sessionType")
      .optional()
      .isIn(["morning", "afternoon"])
      .withMessage("Session type must be morning or afternoon."),
    validateRequest,
  ],
  studentController.listAssignedMissions,
);

router.get(
  "/missions/:missionId/essay-context",
  [authorizeRoles("student"), param("missionId").isMongoId(), validateRequest],
  studentController.getEssayContext,
);

router.get(
  "/missions/:missionId/learning-context",
  [authorizeRoles("student"), param("missionId").isMongoId(), validateRequest],
  studentController.getMissionLearningContext,
);

router.get(
  "/missions/:missionId/work-draft",
  [
    authorizeRoles("student"),
    param("missionId").isMongoId().withMessage("Valid missionId is required."),
    validateRequest,
  ],
  studentController.getMissionWorkDraft,
);

router.put(
  "/missions/:missionId/work-draft",
  [
    authorizeRoles("student"),
    param("missionId").isMongoId().withMessage("Valid missionId is required."),
    body("theoryResponses")
      .optional()
      .isArray({ max: 10 })
      .withMessage("theoryResponses must include up to 10 entries."),
    body("theoryResponses.*.questionIndex")
      .optional()
      .isInt({ min: 0, max: 9 })
      .withMessage("questionIndex must be between 0 and 9."),
    body("theoryResponses.*.answerText")
      .optional()
      .isString()
      .withMessage("answerText must be text."),
    body("essayBuilder")
      .optional()
      .isObject()
      .withMessage("essayBuilder must be an object."),
    body("essayBuilder.selectedAnswers")
      .optional()
      .isArray({ max: 240 })
      .withMessage("selectedAnswers must include up to 240 entries."),
    body("essayBuilder.currentSentenceIndex")
      .optional()
      .isInt({ min: 0, max: 60 })
      .withMessage("currentSentenceIndex must be between 0 and 60."),
    body("essayBuilder.finalEssayText")
      .optional()
      .isString()
      .withMessage("finalEssayText must be text."),
    body("objectiveAttempt").optional().isObject().withMessage("objectiveAttempt must be an object."),
    body("objectiveAttempt.attemptId").optional().isString().isLength({min:1,max:120}).withMessage("attemptId must be text."),
    body("objectiveAttempt.responses").optional().isArray({max:60}).withMessage("Objective responses must include up to 60 entries."),
    body("objectiveAttempt.revision").optional().isInt({min:1,max:2147483647}).withMessage("Revision must be a positive integer."),
    body("objectiveAttempt.currentQuestionIndex").optional().isInt({min:0,max:60}).withMessage("currentQuestionIndex must be between 0 and 60."),
    body().custom((value) => {
      if (value?.theoryResponses === undefined && value?.essayBuilder === undefined && value?.objectiveAttempt === undefined) {
        throw new Error("Objective, Theory or Essay Builder draft work is required.");
      }
      return true;
    }),
    validateRequest,
  ],
  studentController.saveMissionWorkDraft,
);

router.get(
  "/missions/:missionId/question-evidence",
  [
    authorizeRoles("student"),
    param("missionId").isMongoId().withMessage("Valid missionId is required."),
    validateRequest,
  ],
  studentController.listMissionQuestionEvidence,
);

router.post(
  "/missions/:missionId/questions/:questionIndex/evidence-file",
  [
    authorizeRoles("student"),
    param("missionId").isMongoId().withMessage("Valid missionId is required."),
    param("questionIndex")
      .isInt({ min: 0, max: 59 })
      .withMessage("questionIndex must be between 0 and 59."),
    validateRequest,
  ],
  schoolBoundMiddleware(questionEvidenceUpload.single("evidenceFile")),
  studentController.uploadMissionQuestionEvidence,
);

router.delete(
  "/missions/:missionId/questions/:questionIndex/evidence-file",
  [
    authorizeRoles("student"),
    param("missionId").isMongoId().withMessage("Valid missionId is required."),
    param("questionIndex")
      .isInt({ min: 0, max: 59 })
      .withMessage("questionIndex must be between 0 and 59."),
    validateRequest,
  ],
  studentController.removeMissionQuestionEvidence,
);

router.get(
  "/question-evidence/:evidenceId/download",
  [
    authorizeRoles("student"),
    param("evidenceId").isMongoId().withMessage("Valid evidenceId is required."),
    validateRequest,
  ],
  studentController.downloadQuestionEvidence,
);

router.get(
  "/standalone-papers/:studentId",
  [
    authorizeRoles("student"),
    param("studentId").isMongoId().withMessage("Valid studentId is required."),
    validateRequest,
  ],
  studentController.listStandalonePapers,
);

router.post(
  "/standalone-papers/:paperId/start",
  [
    authorizeRoles("student"),
    param("paperId").isMongoId().withMessage("Valid paperId is required."),
    body("studentId").isMongoId().withMessage("Valid studentId is required."),
    validateRequest,
  ],
  studentController.startStandalonePaperSession,
);

router.get(
  "/standalone-paper-sessions/:sessionId/:studentId",
  [
    authorizeRoles("student"),
    param("sessionId").isMongoId().withMessage("Valid sessionId is required."),
    param("studentId").isMongoId().withMessage("Valid studentId is required."),
    validateRequest,
  ],
  studentController.getStandalonePaperSession,
);

router.patch(
  "/standalone-paper-sessions/:sessionId/progress",
  [
    authorizeRoles("student"),
    param("sessionId").isMongoId().withMessage("Valid sessionId is required."),
    body("studentId").isMongoId().withMessage("Valid studentId is required."),
    body("itemIndex")
      .isInt({ min: 0, max: 59 })
      .withMessage("itemIndex must be between 0 and 59."),
    body("selectedOptionIndex")
      .optional({ nullable: true })
      .isInt({ min: -1, max: 3 })
      .withMessage("selectedOptionIndex must be between -1 and 3."),
    body("textAnswer")
      .optional()
      .isString()
      .withMessage("textAnswer must be a string."),
    body("flagged")
      .optional()
      .isBoolean()
      .withMessage("flagged must be a boolean."),
    body("currentItemIndex")
      .optional()
      .isInt({ min: 0, max: 59 })
      .withMessage("currentItemIndex must be between 0 and 59."),
    validateRequest,
  ],
  studentController.saveStandalonePaperSessionProgress,
);

router.post(
  "/standalone-paper-sessions/:sessionId/heartbeat",
  [
    authorizeRoles("student"),
    param("sessionId").isMongoId().withMessage("Valid sessionId is required."),
    body("studentId").isMongoId().withMessage("Valid studentId is required."),
    validateRequest,
  ],
  studentController.recordStandalonePaperHeartbeat,
);

router.post(
  "/standalone-paper-sessions/:sessionId/integrity",
  [
    authorizeRoles("student"),
    param("sessionId").isMongoId().withMessage("Valid sessionId is required."),
    body("studentId").isMongoId().withMessage("Valid studentId is required."),
    body("eventType")
      .isIn([
        "page_hidden",
        "window_blur",
        "fullscreen_exit",
        "route_leave",
        "app_backgrounded",
        "manual_back_attempt",
      ])
      .withMessage("eventType is not supported."),
    body("detail")
      .optional()
      .isString()
      .withMessage("detail must be a string."),
    validateRequest,
  ],
  studentController.recordStandalonePaperIntegrityEvent,
);

router.post(
  "/standalone-paper-sessions/:sessionId/submit",
  [
    authorizeRoles("student"),
    param("sessionId").isMongoId().withMessage("Valid sessionId is required."),
    body("studentId").isMongoId().withMessage("Valid studentId is required."),
    validateRequest,
  ],
  studentController.submitStandalonePaperSession,
);

router.post(
  "/session/start",
  [
    authorizeRoles("student", "teacher"),
    body("studentId").isMongoId().withMessage("Valid studentId is required."),
    body("subjectId").isMongoId().withMessage("Valid subjectId is required."),
    body("sessionType")
      .isIn(["morning", "afternoon"])
      .withMessage("Session type must be morning or afternoon."),
    body("missionId")
      .optional()
      .isMongoId()
      .withMessage("missionId must be a valid mission id."),
    validateRequest,
  ],
  studentController.startSession,
);

router.post(
  "/session/complete",
  [
    authorizeRoles("student", "teacher"),
    body("studentId").isMongoId().withMessage("Valid studentId is required."),
    body("subjectId").isMongoId().withMessage("Valid subjectId is required."),
    body("sessionType")
      .isIn(["morning", "afternoon"])
      .withMessage("Session type must be morning or afternoon."),
    body("missionId")
      .optional()
      .isMongoId()
      .withMessage("missionId must be a valid mission id."),
    body("focusScore")
      .optional()
      .isInt({ min: 0, max: 100 })
      .withMessage("Focus score must be between 0 and 100."),
    body("correctAnswers")
      .optional()
      .isInt({ min: 0, max: 60 })
      .withMessage("correctAnswers must be between 0 and 60."),
    body("completedQuestions")
      .optional()
      .isInt({ min: 0, max: 60 })
      .withMessage("Completed questions must be between 0 and 60."),
    body("startTime")
      .optional()
      .isISO8601()
      .withMessage("startTime must be a valid ISO timestamp."),
    body("submitTime")
      .optional()
      .isISO8601()
      .withMessage("submitTime must be a valid ISO timestamp."),
    body("resultEvidence")
      .optional()
      .isObject()
      .withMessage("resultEvidence must be an object."),
    body("resultEvidence.clientAttemptId").optional().isString().isLength({min:1,max:120}).withMessage("clientAttemptId must be text."),
    body("resultEvidence.questionResponses")
      .optional()
      .isArray({ max: 60 })
      .withMessage("questionResponses must include up to 60 entries."),
    body("resultEvidence.questionResponses.*.questionIndex")
      .optional()
      .isInt({ min: 0, max: 59 })
      .withMessage("questionIndex must be between 0 and 59."),
    body("resultEvidence.questionResponses.*.selectedIndex")
      .optional()
      .isInt({ min: 0, max: 3 })
      .withMessage("selectedIndex must be between 0 and 3."),
    body("resultEvidence.theoryResponses")
      .optional()
      .isArray({ max: 10 })
      .withMessage("theoryResponses must include up to 10 entries."),
    body("resultEvidence.theoryResponses.*.questionIndex")
      .optional()
      .isInt({ min: 0, max: 9 })
      .withMessage("theory questionIndex must be between 0 and 9."),
    body("resultEvidence.theoryResponses.*.answerText")
      .optional()
      .isString()
      .withMessage("theory answerText must be a string."),
    body("resultEvidence.theoryResponses.*.wordCount")
      .optional()
      .isInt({ min: 0, max: 5000 })
      .withMessage("theory wordCount must be between 0 and 5000."),
    body("resultEvidence.essayBuilder")
      .optional()
      .isObject()
      .withMessage("essayBuilder evidence must be an object."),
    body("resultEvidence.essayBuilder.sentenceResponses")
      .optional()
      .isArray({ max: 60 })
      .withMessage("sentenceResponses must include up to 60 entries."),
    body("resultEvidence.essayBuilder.sentenceResponses.*.sentenceId")
      .optional()
      .isString()
      .withMessage("sentenceId must be a string."),
    body("resultEvidence.essayBuilder.sentenceResponses.*.blankSelections")
      .optional()
      .isArray({ max: 40 })
      .withMessage("blankSelections must include up to 40 entries."),
    body(
      "resultEvidence.essayBuilder.sentenceResponses.*.blankSelections.*.blankId",
    )
      .optional()
      .isString()
      .withMessage("blankId must be a string."),
    body(
      "resultEvidence.essayBuilder.sentenceResponses.*.blankSelections.*.selectedOption",
    )
      .optional()
      .isIn(["A", "B", "C", "D"])
      .withMessage("selectedOption must be A, B, C, or D."),
    validateRequest,
  ],
  studentController.completeSession,
);

// WHY: Validate shape before services authorize the school, student and lesson.
router.get('/missions/:missionId/questions/:questionIndex/references', [
  authorizeRoles('student'), param('missionId').isMongoId(),
  param('questionIndex').isInt({ min: 0, max: 9 }), validateRequest,
], studentController.getQuestionReference);
router.post('/missions/:missionId/questions/:questionIndex/references', [
  authorizeRoles('student'), param('missionId').isMongoId(),
  param('questionIndex').isInt({ min: 0, max: 9 }),
  body('name').isString().trim().isLength({ min: 1, max: 160 }),
  body('url').isString().trim().isLength({ min: 1, max: 2048 }), validateRequest,
], studentController.addQuestionReference);
router.delete('/missions/:missionId/questions/:questionIndex/references/:referenceId', [
  authorizeRoles('student'), param('missionId').isMongoId(),
  param('questionIndex').isInt({ min: 0, max: 9 }), param('referenceId').isMongoId(), validateRequest,
], studentController.removeQuestionReference);

module.exports = router;
