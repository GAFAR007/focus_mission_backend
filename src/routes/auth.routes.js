/**
 * WHAT:
 * auth.routes registers public login and access verification, school-gated
 * demo-account lookup, authenticated student-to-teacher switching, and profile routes.
 * WHY:
 * Authentication needs a small dedicated route surface so credentials and
 * profile updates stay separate from subject and progression flows.
 * HOW:
 * Validate incoming auth payloads, protect profile endpoints, and delegate the
 * request handling to auth.controller.
 */
const express = require("express");
const { body, query, param } = require("express-validator");

const accessGateController = require("../controllers/accessGate.controller");
const authController = require("../controllers/auth.controller");
const {
  requireSchoolAccess,
} = require("../middleware/accessGate.middleware");
const { protect, authorizeSourceRoles } = require("../middleware/auth.middleware");
const { validateRequest } = require("../middleware/validate.middleware");

const router = express.Router();

router.post(
  "/access-gate/verify",
  [
    body("code")
      .isString()
      .bail()
      .custom((value) => {
        const code = String(value || "").trim();
        // WHY: A bounded non-empty string rejects malformed traffic without
        // revealing the real access-code length or format.
        return code.length > 0 && code.length <= 256;
      })
      .withMessage("A valid access code is required."),
    validateRequest,
  ],
  accessGateController.verify,
);

router.post(
  "/login",
  [
    body("email").isEmail().withMessage("A valid email is required."),
    body("password")
      .isLength({ min: 8 })
      .withMessage("Password must be at least 8 characters."),
    validateRequest,
  ],
  authController.login,
);

router.post(
  "/password-reset/request",
  [
    body("email").isEmail().withMessage("A valid email is required."),
    validateRequest,
  ],
  authController.requestPasswordResetCode,
);

router.post(
  "/password-reset/confirm",
  [
    body("email").isEmail().withMessage("A valid email is required."),
    body("code")
      .isLength({ min: 6, max: 6 })
      .withMessage("Reset code must be 6 digits."),
    body("newPassword")
      .isLength({ min: 8 })
      .withMessage("Password must be at least 8 characters."),
    validateRequest,
  ],
  authController.confirmPasswordReset,
);

router.get(
  "/demo-accounts",
  [
    requireSchoolAccess,
    query("role")
      .isIn(["student", "teacher", "mentor", "management"])
      .withMessage("role must be student, teacher, mentor, or management."),
    validateRequest,
  ],
  authController.getDemoAccounts,
);

// WHY: The existing student session replaces a second access-code prompt only
// for this narrow switch. It never opens the public staff Quick Fill endpoint.
router.get("/teacher-switch/accounts", protect, authorizeSourceRoles("student"), [
  query("query").isString().bail().trim().isLength({ min: 1, max: 120 })
    .withMessage("Enter up to 120 characters to find a teacher."),
  validateRequest,
], authController.teacherSwitchAccounts);

router.post("/teacher-switch/login", protect, authorizeSourceRoles("student"), [
  body("email").isEmail().withMessage("A valid email is required."),
  body("password").isLength({ min: 8 }).withMessage("Password must be at least 8 characters."),
  validateRequest,
], authController.teacherSwitchLogin);

router.get("/me", protect, authController.me);

// WHY: Identity establishes school scope before any student preference lookup.
router.get("/students/:studentId/seasonal-theme", protect,
  authorizeSourceRoles("student", "teacher", "management"), [
    param("studentId").isMongoId().withMessage("Valid student id is required."),
    validateRequest,
  ], authController.getStudentSeasonalTheme);
router.patch("/students/:studentId/seasonal-theme", protect,
  authorizeSourceRoles("teacher", "management"), [
    param("studentId").isMongoId().withMessage("Valid student id is required."),
    body("theme").isIn(["off", "winter", "kindness", "easter", "christmas", "calm"])
      .withMessage("Choose an available student theme."),
    // WHY: Staff select the maximum motion level independently of decoration.
    body("animationLevel").optional().isIn(["off", "calm", "interactive"])
      .withMessage("Choose Off, Calm or Interactive animations."),
    // WHY: A finite free-only registry prevents arbitrary providers or billing.
    body("voicePack").optional().isIn(["off", "kokoro-free-v1"])
      .withMessage("Choose the free bundled voice pack or Off."),
    validateRequest,
  ], authController.setStudentSeasonalTheme);

router.patch(
  "/me/avatar",
  [
    protect,
    body("avatar").isURL().withMessage("A valid avatar URL is required."),
    body("avatarSeed")
      .trim()
      .notEmpty()
      .withMessage("avatarSeed is required."),
    validateRequest,
  ],
  authController.updateAvatar,
);

module.exports = router;
