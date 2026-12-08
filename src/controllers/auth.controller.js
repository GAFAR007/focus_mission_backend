/**
 * WHAT:
 * auth.controller exposes login, school-gated demo-account, and current-user
 * profile handlers.
 * WHY:
 * Authentication, quick-fill login helpers, and profile updates need a thin
 * controller layer so request parsing stays separate from credential and
 * journey logic.
 * HOW:
 * Delegate to auth.service and return stable JSON payloads for login,
 * demo-account lookup, student-authorised teacher switching, me, and avatar updates.
 */
const authService = require("../services/auth.service");

async function login(req, res, next) {
  try {
    const result = await authService.login(req.body);
    res.json(result);
  } catch (error) {
    next(error);
  }
}

async function getDemoAccounts(req, res, next) {
  try {
    const accounts = await authService.listDemoAccounts({
      role: req.query.role,
      accessGroup: req.schoolAccess.accessGroup,
    });
    res.json({ accounts });
  } catch (error) {
    next(error);
  }
}

async function teacherSwitchAccounts(req, res, next) {
  try {
    const accounts = await authService.listTeacherSwitchAccounts({ query: req.query.query });
    res.json({ accounts });
  } catch (error) { next(error); }
}

async function teacherSwitchLogin(req, res, next) {
  try {
    // WHY: Pass credentials only; role and school are enforced server-side.
    const result = await authService.loginTeacherFromStudent({
      email: req.body.email, password: req.body.password,
    });
    res.json(result);
  } catch (error) { next(error); }
}

async function me(req, res, next) {
  try {
    const user = await authService.getCurrentUser(req.user.id);
    res.json({ user });
  } catch (error) {
    next(error);
  }
}

async function updateAvatar(req, res, next) {
  try {
    const user = await authService.updateAvatar(req.user.id, req.body);
    res.json({ user });
  } catch (error) {
    next(error);
  }
}

async function requestPasswordResetCode(req, res, next) {
  try {
    const result = await authService.requestPasswordResetCode(req.body);
    res.json(result);
  } catch (error) {
    next(error);
  }
}

async function confirmPasswordReset(req, res, next) {
  try {
    const result = await authService.confirmPasswordReset(req.body);
    res.json(result);
  } catch (error) {
    next(error);
  }
}

async function getStudentSeasonalTheme(req, res, next) {
  try {
    // WHY: Visible student pages must see staff changes on their next refresh.
    res.set("Cache-Control", "no-store");
    res.json(await authService.getStudentSeasonalTheme(req.user.id, req.params.studentId));
  } catch (error) { next(error); }
}

async function setStudentSeasonalTheme(req, res, next) {
  try {
    // WHY: Pass only validated presentation choices; clients cannot supply updater identity.
    res.json(await authService.setStudentSeasonalTheme(req.user.id, req.params.studentId, req.body.theme, req.body.animationLevel, req.body.voicePack));
  } catch (error) { next(error); }
}

module.exports = {
  getStudentSeasonalTheme,
  setStudentSeasonalTheme,
  login,
  teacherSwitchAccounts,
  teacherSwitchLogin,
  getDemoAccounts,
  me,
  updateAvatar,
  requestPasswordResetCode,
  confirmPasswordReset,
};
