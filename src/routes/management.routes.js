/**
 * WHAT:
 * management.routes registers management-only setup, archive recovery, and
 * reporting endpoints.
 * WHY:
 * Management needs result visibility, student setup tools, and timetable
 * editing without inheriting teacher publishing or send-result permissions.
 * HOW:
 * Protect all routes, require the original management role, validate ids, then
 * delegate to management.controller, including school half-term settings.
 */
const express = require("express");
const {
  body,
  param,
  query,
} = require("express-validator");

const managementController = require("../controllers/management.controller");
const {
  authorizeSourceRoles,
  protect,
} = require("../middleware/auth.middleware");
const {
  validateRequest,
} = require("../middleware/validate.middleware");

const router = express.Router();

router.use(
  protect,
  authorizeSourceRoles("management"),
);

// WHY: Only the original management role may configure school reporting dates.
router.get('/school-reporting-calendars', managementController.getSchoolReportingCalendars);
router.put('/school-reporting-calendars/:academicYear', [
  param('academicYear').matches(/^20\d{2}-20\d{2}$/),
  body('halfTerms').isArray({ min: 6, max: 6 }),
  body('expectedRevision').isInt({ min: 0 }),
  validateRequest,
], managementController.saveSchoolReportingCalendar);

router.post(
  "/users",
  [
    body("name")
      .notEmpty()
      .withMessage(
        "Name is required.",
      ),
    body("email")
      .isEmail()
      .withMessage(
        "Valid email is required.",
      ),
    body("password")
      .isLength({ min: 8 })
      .withMessage(
        "Password must be at least 8 characters.",
      ),
    body("role")
      .isIn(["student", "teacher"])
      .withMessage(
        "Role must be student or teacher.",
      ),
    body("subjectSpecialty")
      .optional()
      .isString()
      .withMessage(
        "subjectSpecialty must be text.",
      ),
    body("subjectSpecialties")
      .optional()
      .isArray()
      .withMessage(
        "subjectSpecialties must be an array.",
      ),
    body("subjectSpecialties.*")
      .optional()
      .isString()
      .withMessage(
        "subjectSpecialties entries must be text.",
      ),
    body("yearGroup")
      .optional()
      .isString()
      .withMessage(
        "yearGroup must be text.",
      ),
    validateRequest,
  ],
  managementController.createUser,
);

router.get(
  "/students",
  managementController.getStudents,
);

router.patch(
  "/students/:studentId/archive",
  [
    param("studentId")
      .isMongoId()
      .withMessage(
        "Valid studentId is required.",
      ),
    validateRequest,
  ],
  managementController.archiveStudent,
);

router.patch(
  "/students/:studentId/year-group",
  [
    param("studentId")
      .isMongoId()
      .withMessage(
        "Valid studentId is required.",
      ),
    body("yearGroup")
      .optional()
      .isString()
      .withMessage(
        "yearGroup must be text.",
      ),
    validateRequest,
  ],
  managementController.updateStudentYearGroup,
);

router.patch(
  "/students/:studentId/unarchive",
  [
    param("studentId")
      .isMongoId()
      .withMessage(
        "Valid studentId is required.",
      ),
    validateRequest,
  ],
  managementController.unarchiveStudent,
);

router.get(
  "/subjects",
  managementController.listSubjects,
);

router.get(
  "/teachers",
  managementController.listTeachers,
);

router.patch(
  "/teachers/:teacherId/subjects",
  [
    param("teacherId")
      .isMongoId()
      .withMessage(
        "Valid teacherId is required.",
      ),
    body("subjectSpecialty")
      .isString()
      .trim()
      .notEmpty()
      .withMessage(
        "subjectSpecialty is required.",
      ),
    body("subjectSpecialties")
      .optional()
      .isArray()
      .withMessage(
        "subjectSpecialties must be an array.",
      ),
    body("subjectSpecialties.*")
      .optional()
      .isString()
      .withMessage(
        "subjectSpecialties entries must be text.",
      ),
    validateRequest,
  ],
  managementController.updateTeacherSubjects,
);

router.get(
  "/subjects/:subjectId/certification",
  [
    param("subjectId")
      .isMongoId()
      .withMessage(
        "Valid subjectId is required.",
      ),
    validateRequest,
  ],
  managementController.getSubjectCertificationSettings,
);

router.patch(
  "/subjects/:subjectId/certification",
  [
    param("subjectId")
      .isMongoId()
      .withMessage(
        "Valid subjectId is required.",
      ),
    body("certificationEnabled")
      .isBoolean()
      .withMessage(
        "certificationEnabled must be true or false.",
      ),
    body("requiredCertificationTaskCodes")
      .optional()
      .isArray()
      .withMessage(
        "requiredCertificationTaskCodes must be an array.",
      ),
    body("requiredCertificationTaskCodes.*")
      .optional()
      .isString()
      .matches(/^[PMD]\d+$/i)
      .withMessage(
        "Certification task codes must look like P1, P2, M1, or D1.",
      ),
    body("certificationLabel")
      .optional()
      .isString()
      .withMessage(
        "certificationLabel must be text.",
      ),
    validateRequest,
  ],
  managementController.updateSubjectCertificationSettings,
);

router.get(
  "/students/:studentId/certification",
  [
    param("studentId")
      .isMongoId()
      .withMessage(
        "Valid studentId is required.",
      ),
    validateRequest,
  ],
  managementController.getStudentCertification,
);

router.get(
  "/students/:studentId/day-plan",
  [
    param("studentId")
      .isMongoId()
      .withMessage(
        "Valid studentId is required.",
      ),
    query("date")
      .optional()
      .matches(/^\d{4}-\d{2}-\d{2}$/)
      .withMessage(
        "date must be in YYYY-MM-DD format.",
      ),
    validateRequest,
  ],
  managementController.getStudentDayPlan,
);

router.put(
  "/students/:studentId/covers",
  [
    param("studentId")
      .isMongoId()
      .withMessage(
        "Valid studentId is required.",
      ),
    body("dateKey")
      .matches(/^\d{4}-\d{2}-\d{2}$/)
      .withMessage(
        "dateKey must be in YYYY-MM-DD format.",
      ),
    body("sessionType")
      .isIn(["morning", "afternoon"])
      .withMessage(
        "sessionType must be morning or afternoon.",
      ),
    body("coverStaffId")
      .isMongoId()
      .withMessage(
        "Valid coverStaffId is required.",
      ),
    body("reason")
      .optional()
      .isString()
      .withMessage(
        "reason must be text.",
      ),
    validateRequest,
  ],
  managementController.saveStudentSessionCoverAssignment,
);

router.patch(
  "/students/:studentId/covers/remove",
  [
    param("studentId")
      .isMongoId()
      .withMessage(
        "Valid studentId is required.",
      ),
    body("dateKey")
      .matches(/^\d{4}-\d{2}-\d{2}$/)
      .withMessage(
        "dateKey must be in YYYY-MM-DD format.",
      ),
    body("sessionType")
      .isIn(["morning", "afternoon"])
      .withMessage(
        "sessionType must be morning or afternoon.",
      ),
    validateRequest,
  ],
  managementController.removeStudentSessionCoverAssignment,
);

router.get(
  "/students/:studentId/results",
  [
    param("studentId")
      .isMongoId()
      .withMessage(
        "Valid studentId is required.",
      ),
    validateRequest,
  ],
  managementController.getStudentResults,
);

router.get(
  "/students/:studentId/targets",
  [
    param("studentId")
      .isMongoId()
      .withMessage(
        "Valid studentId is required.",
      ),
    query("date")
      .optional()
      .matches(/^\d{4}-\d{2}-\d{2}$/)
      .withMessage(
        "date must be in YYYY-MM-DD format.",
      ),
    validateRequest,
  ],
  managementController.getStudentTargets,
);

router.put(
  "/students/:studentId/timetable",
  [
    param("studentId")
      .isMongoId()
      .withMessage(
        "Valid studentId is required.",
      ),
    body("day")
      .isString()
      .trim()
      .isIn([
        "Monday",
        "Tuesday",
        "Wednesday",
        "Thursday",
        "Friday",
      ])
      .withMessage(
        "day must be Monday to Friday.",
      ),
    body("room")
      .isString()
      .trim()
      .notEmpty()
      .withMessage(
        "room is required.",
      ),
    body("morningSubjectId")
      .isMongoId()
      .withMessage(
        "Valid morningSubjectId is required.",
      ),
    body("afternoonSubjectId")
      .isMongoId()
      .withMessage(
        "Valid afternoonSubjectId is required.",
      ),
    body("morningTeacherId")
      .optional({ nullable: true, checkFalsy: true })
      .isMongoId()
      .withMessage(
        "morningTeacherId must be a valid teacher id.",
      ),
    body("afternoonTeacherId")
      .optional({ nullable: true, checkFalsy: true })
      .isMongoId()
      .withMessage(
        "afternoonTeacherId must be a valid teacher id.",
      ),
    validateRequest,
  ],
  managementController.saveStudentTimetableEntry,
);

router.get(
  "/results/:resultPackageId",
  [
    param("resultPackageId")
      .isMongoId()
      .withMessage(
        "Valid resultPackageId is required.",
      ),
    validateRequest,
  ],
  managementController.getResultPackage,
);

module.exports = router;
