/**
 * WHAT:
 * teacher.controller exposes teacher routes for timetable actions, mission
 * authoring, criterion draft approval, and SessionLog analytics.
 * WHY:
 * Stage 7 needs explicit request handlers so AI-generated criterion drafts stay
 * behind teacher-only routes and review-before-save boundaries while dashboards
 * can read chart-ready outcomes from deterministic session logs.
 * HOW:
 * Delegate request payloads to teacher.service and return stable JSON
 * responses for the frontend, plus aggregate SessionLog metrics directly for
 * teacher analytics views. Attach authorized work activity metadata to the
 * existing certification response for presentation-only roster filters.
 */
const mongoose = require("mongoose");
const SessionLog = require("../models/SessionLog");
const resultService = require("../services/result.service");
const resultEvidenceActionService = require("../services/resultEvidenceAction.service");
const questionReferenceService = require("../services/questionReference.service");
const questionEvidenceService = require("../services/questionEvidence.service");
const standalonePaperService = require("../services/standalonePaper.service");
const standalonePaperSessionService = require("../services/standalonePaperSession.service");
const subjectCertificationService = require("../services/subjectCertification.service");
const teacherService = require("../services/teacher.service");
const criterionReportService = require("../services/criterionReport.service");
const essayContextService = require("../services/essayContext.service");
const studentPowerpointService = require("../services/studentPowerpoint.service");
const studentWorkArchiveService = require("../services/studentWorkArchive.service");
const schoolService = require("../services/school.service");

const DATE_KEY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function createError(statusCode, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function buildAnalyticsMatch(req) {
  const studentId = String(req.params.id || "").trim();
  if (!mongoose.Types.ObjectId.isValid(studentId)) {
    throw createError(400, "Valid student id is required.");
  }

  const from = String(req.query.from || "").trim();
  const to = String(req.query.to || "").trim();

  if (from && !DATE_KEY_PATTERN.test(from)) {
    throw createError(400, "from must use YYYY-MM-DD format.");
  }

  if (to && !DATE_KEY_PATTERN.test(to)) {
    throw createError(400, "to must use YYYY-MM-DD format.");
  }

  if (from && to && from > to) {
    throw createError(400, "from cannot be later than to.");
  }

  const match = {
    studentId: new mongoose.Types.ObjectId(studentId),
  };

  if (from || to) {
    // WHY: dateKey is persisted in YYYY-MM-DD format, so lexical range filters
    // stay deterministic without re-reading all historical session logs.
    match.dateKey = {};
    if (from) {
      match.dateKey.$gte = from;
    }
    if (to) {
      match.dateKey.$lte = to;
    }
  }

  return match;
}

async function getEssayContext(req, res, next) {
  try {
    res.json({ essayContext: await essayContextService.getEssayContext({
      actorId: req.user.id, actorRole: "teacher", missionId: req.params.missionId,
      taskCodes: req.query.taskCodes,
    }) });
  } catch (error) { next(error); }
}

async function getStudents(req, res, next) {
  try {
    const students = await teacherService.listStudents(req.user.id);
    res.json({ students });
  } catch (error) {
    next(error);
  }
}

async function createStudent(req, res, next) {
  try {
    const user = await teacherService.createStudent({
      teacherId: req.user.id,
      payload: req.body,
    });
    res.status(201).json({ user });
  } catch (error) {
    next(error);
  }
}

async function updateStudentYearGroup(req, res, next) {
  try {
    const user = await teacherService.updateStudentYearGroup({
      teacherId: req.user.id,
      studentId: req.params.id,
      payload: req.body,
    });
    res.json({ user });
  } catch (error) {
    next(error);
  }
}

async function getSubjects(req, res, next) {
  try {
    const subjects = await teacherService.listSubjects(req.user.id);
    res.json({ subjects });
  } catch (error) {
    next(error);
  }
}

async function getStudentResults(req, res, next) {
  try {
    const results = await teacherService.listStudentResults({
      teacherId: req.user.id,
      studentId: req.params.id,
    });
    res.json({ results, missions: results });
  } catch (error) {
    next(error);
  }
}

async function getStudentMissionPathway(req, res, next) {
  try {
    const pathway = await teacherService.getStudentMissionPathway({
      teacherId: req.user.id,
      studentId: req.params.id,
      subjectId: req.query.subjectId,
    });
    res.json(pathway);
  } catch (error) {
    next(error);
  }
}

async function getReportNavigation(req, res, next) {
  try {
    res.json(await criterionReportService.getReportNavigation({
      teacherId: req.user.id, studentId: req.params.id, subjectId: req.params.subjectId,
    }));
  } catch (error) { next(error); }
}

async function exportCriterionStudentPowerpoint(req, res, next) {
  try {
    const exported = await studentPowerpointService.exportCriterionStudentPowerpoint({
      teacherId: req.user.id, studentId: req.params.id, subjectId: req.params.subjectId,
      unitId: req.query.unitId, taskCode: req.params.taskCode,
    });
    res.setHeader('Content-Type', exported.mimeType);
    res.setHeader('Content-Disposition', `attachment; filename="${exported.fileName}"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.send(exported.bytes);
  } catch (error) { next(error); }
}

async function exportStudentPowerpoint(req, res, next) {
  try {
    // WHY: A malformed ID must never reach the evidence queries. Teacher and
    // school ownership are enforced by middleware and the export service.
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      throw createError(400, "Valid student id is required.");
    }
    const exported = await studentPowerpointService.exportStudentPowerpoint({
      teacherId: req.user.id, studentId: req.params.id,
    });
    res.setHeader("Content-Type", exported.mimeType);
    res.setHeader("Content-Length", String(exported.bytes.length));
    res.setHeader("Content-Disposition", `attachment; filename="${exported.fileName}"`);
    // WHY: Downloaded qualification work must not be cached by shared proxies.
    res.setHeader("Cache-Control", "private, no-store");
    res.send(exported.bytes);
  } catch (error) { next(error); }
}

async function exportStudentWorkArchive(req, res, next) {
  try {
    // WHY: Validate before querying qualification records; the service also
    // enforces teacher assignment, timetable ownership and exact unit scope.
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      throw createError(400, "Valid student id is required.");
    }
    const exported = await studentWorkArchiveService.exportStudentWorkArchive({
      teacherId: req.user.id, studentId: req.params.id,
    });
    res.setHeader("Content-Type", exported.mimeType);
    res.setHeader("Content-Length", String(exported.bytes.length));
    res.setHeader("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(exported.fileName)}`);
    res.setHeader("Cache-Control", "private, no-store");
    res.send(exported.bytes);
  } catch (error) { next(error); }
}

async function getMarkedWorkArchiveOptions(req, res, next) {
  try { res.json(await studentWorkArchiveService.getMarkedArchiveOptions({ teacherId: req.user.id, studentId: req.params.id })); }
  catch (error) { next(error); }
}
// WHAT: Read the authenticated school's exact reporting dates for roster buttons.
// WHY: Teachers must not guess half-term dates or gain calendar-write authority.
// HOW: Reuse the existing school-scoped calendar service without client school IDs.
async function getSchoolReportingCalendars(req, res, next) {
  try {
    const calendars = await schoolService.getReportingCalendars();
    res.setHeader('Cache-Control', 'private, no-store');
    res.json({ calendars });
  } catch (error) { next(error); }
}
async function exportMarkedStudentWorkArchive(req, res, next) {
  try {
    const exported = await studentWorkArchiveService.exportMarkedStudentWorkArchive({
      teacherId: req.user.id, studentId: req.params.id,
      unitId: req.query.unitId, academicYear: req.query.academicYear,
      halfTerm: req.query.halfTerm, calendarRevision: req.query.calendarRevision,
    });
    res.setHeader('Content-Type', exported.mimeType);
    res.setHeader('Content-Length', String(exported.bytes.length));
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(exported.fileName)}`);
    // WHY: Flutter web must use the server's exact dated ZIP filename across
    // the API origin, rather than guessing the date on the teacher's device.
    res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition');
    res.setHeader('Cache-Control', 'private, no-store');
    res.send(exported.bytes);
  } catch (error) { next(error); }
}

async function exportStudentTeacherPdf(req, res, next) {
  try {
    const exported = await studentWorkArchiveService.exportStudentTeacherPdf({
      teacherId: req.user.id, studentId: req.params.id,
    });
    res.setHeader('Content-Type', exported.mimeType);
    res.setHeader('Content-Disposition', `attachment; filename="${exported.fileName.replace(/[^a-z0-9.-]+/gi, '-')}"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.send(exported.bytes);
  } catch (error) { next(error); }
}

async function saveReportUnitNumber(req, res, next) {
  try {
    res.json(await criterionReportService.saveReportUnitNumber({
      teacherId: req.user.id, studentId: req.params.id, subjectId: req.params.subjectId,
      unitNumber: req.body.unitNumber, assignUnassigned: req.body.assignUnassigned === true,
    }));
  } catch (error) { next(error); }
}

async function getCriterionDraftReport(req, res, next) {
  try {
    const report = await criterionReportService.getCriterionDraftReport({
      teacherId: req.user.id,
      studentId: req.params.id,
      subjectId: req.params.subjectId,
      taskCode: req.params.taskCode,
      unitId: req.query.unitId,
    });
    res.json({ report });
  } catch (error) {
    next(error);
  }
}

async function saveCriterionDraftReport(req, res, next) {
  try {
    const report = await criterionReportService.saveCriterionReportDraft({
      teacherId: req.user.id,
      studentId: req.params.id,
      subjectId: req.params.subjectId,
      taskCode: req.params.taskCode,
      unitId: req.query.unitId,
      payload: req.body,
    });
    res.json({ report });
  } catch (error) {
    next(error);
  }
}

async function exportCriterionDraftReportPdf(req, res, next) {
  try {
    const exported = await criterionReportService.exportCriterionDraftReportPdf({
      teacherId: req.user.id,
      studentId: req.params.id,
      subjectId: req.params.subjectId,
      taskCode: req.params.taskCode,
      unitId: req.query.unitId,
      copyType: req.query.copy,
    });
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Length", String(exported.pdf.length));
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="${exported.fileName}"`,
    );
    res.send(exported.pdf);
  } catch (error) {
    next(error);
  }
}

async function createTimetable(req, res, next) {
  try {
    const timetable = await teacherService.createTimetable(req.body);
    res.status(201).json({ timetable });
  } catch (error) {
    next(error);
  }
}

async function updateTimetableSlot(req, res, next) {
  try {
    const timetable = await teacherService.updateTimetableSlot({
      teacherId: req.user.id,
      studentId: req.params.id,
      payload: req.body,
    });
    res.json({ timetable });
  } catch (error) {
    next(error);
  }
}

async function createSessionLog(req, res, next) {
  try {
    const result = await teacherService.createSessionLog({
      ...req.body,
      requestKey: req.get("Idempotency-Key") || req.body.requestKey,
      createdBy: req.user.id,
    });
    res.status(201).json(result);
  } catch (error) {
    next(error);
  }
}

async function generateLearningAndBlocksDraft(req, res, next) {
  try {
    const draft = await teacherService.generateLearningAndBlocksDraft(
      req.user.id,
      req.body,
    );
    res.json({ draft });
  } catch (error) {
    next(error);
  }
}

async function extractSourcePlan(req, res, next) {
  try {
    const draft = await teacherService.extractSourcePlan(req.user.id, {
      ...req.body,
      file: req.file,
    });
    res.json({ draft });
  } catch (error) {
    next(error);
  }
}

async function extractCriterionSourcePlan(req, res, next) {
  try {
    const draft = await teacherService.extractCriterionSourcePlan(req.user.id, {
      ...req.body,
      file: req.file,
    });
    res.json({ draft });
  } catch (error) {
    next(error);
  }
}

async function approveLearningAndBlocks(req, res, next) {
  try {
    const draft = await teacherService.approveLearningAndBlocks(
      req.user.id,
      req.body,
    );
    res.status(201).json({ draft });
  } catch (error) {
    next(error);
  }
}

async function generateMission(req, res, next) {
  try {
    const mission = await teacherService.generateMission(req.user.id, req.body);
    res.status(201).json({ mission });
  } catch (error) {
    next(error);
  }
}

async function previewMission(req, res, next) {
  try {
    const mission = await teacherService.previewMission(req.user.id, req.body);
    res.json({ mission });
  } catch (error) {
    next(error);
  }
}

async function getStudentMissionAttemptSummary(req, res, next) {
  try {
    const summary = await teacherService.getStudentMissionAttemptSummary({
      teacherId: req.user.id,
      studentId: req.params.id,
      missionId: req.params.missionId,
    });
    res.json({ summary });
  } catch (error) { next(error); }
}

async function getRecentMissions(req, res, next) {
  try {
    const missions = await teacherService.listRecentMissions(
      req.user.id,
      req.params.studentId,
    );
    res.json({ missions });
  } catch (error) {
    next(error);
  }
}

async function getDraftMissions(req, res, next) {
  try {
    const missions = await teacherService.listDraftMissions(
      req.user.id,
      req.params.studentId,
    );
    res.json({ missions });
  } catch (error) {
    next(error);
  }
}

async function getAssessmentDraftCounts(req, res, next) {
  try {
    const availability = await teacherService.listAssessmentDraftCounts(
      req.user.id,
      req.params.studentId,
      req.query.subjectId,
    );
    res.json(availability);
  } catch (error) {
    next(error);
  }
}

async function reuseMissionDraft(req, res, next) {
  try {
    const mission = await teacherService.reuseMissionDraft(
      req.user.id,
      req.params.missionId,
      req.body,
    );
    res.status(201).json({ mission });
  } catch (error) {
    next(error);
  }
}

async function updateMission(req, res, next) {
  try {
    const mission = await teacherService.updateMission(
      req.user.id,
      req.params.missionId,
      req.body,
    );
    res.json({ mission });
  } catch (error) {
    next(error);
  }
}

async function deleteMission(req, res, next) {
  try {
    const deleted = await teacherService.deleteMission(
      req.user.id,
      req.query.studentId,
      req.params.missionId,
    );
    res.json({
      success: true,
      missionId: deleted.missionId,
    });
  } catch (error) {
    next(error);
  }
}

async function archiveMission(req, res, next) {
  try {
    const archived = await teacherService.archiveMission(
      req.user.id,
      req.body.studentId,
      req.params.missionId,
    );
    res.json({
      success: true,
      missionId: archived.missionId,
    });
  } catch (error) {
    next(error);
  }
}

async function getStandalonePapers(req, res, next) {
  try {
    const papers = await standalonePaperService.listStandalonePapers({
      teacherId: req.user.id,
      studentId: req.params.studentId,
      paperKind: req.query.paperKind,
    });
    res.json({ papers });
  } catch (error) {
    next(error);
  }
}

async function getStandalonePaperUnits(req, res, next) {
  try {
    const units = await standalonePaperService.listStandalonePaperUnits({
      teacherId: req.user.id, studentId: req.params.studentId,
      subjectId: req.params.subjectId,
    });
    res.json({ units });
  } catch (error) { next(error); }
}

async function getReusableStandalonePapers(req, res, next) {
  try {
    const papers = await standalonePaperService.listReusableStandalonePapers({
      teacherId: req.user.id, studentId: req.params.studentId,
    });
    res.json({ papers });
  } catch (error) { next(error); }
}

async function reuseStandalonePaper(req, res, next) {
  try {
    const paper = await standalonePaperService.reuseStandalonePaper({
      teacherId: req.user.id, paperId: req.params.paperId,
      studentId: req.body.studentId, expectedUpdatedAt: req.body.expectedUpdatedAt,
    });
    res.status(201).json({ paper });
  } catch (error) { next(error); }
}

async function assignStandalonePaperUnit(req, res, next) {
  try {
    // WHY: Scope and the expected prior assignment are explicit inputs; the
    // service verifies ownership before changing assignment metadata only.
    const paper = await standalonePaperService.assignStandalonePaperUnit({
      teacherId: req.user.id, paperId: req.params.paperId,
      studentId: req.body.studentId, unitId: req.body.unitId,
      expectedUnitId: req.body.expectedUnitId,
    });
    res.json({ paper });
  } catch (error) { next(error); }
}

async function createStandalonePaper(req, res, next) {
  try {
    const paper = await standalonePaperService.createStandalonePaper({
      teacherId: req.user.id,
      payload: req.body,
    });
    res.status(201).json({ paper });
  } catch (error) {
    next(error);
  }
}

async function updateStandalonePaper(req, res, next) {
  try {
    const paper = await standalonePaperService.updateStandalonePaper({
      teacherId: req.user.id,
      paperId: req.params.paperId,
      payload: req.body,
    });
    res.json({ paper });
  } catch (error) {
    next(error);
  }
}

async function addStandaloneDraftPictures(req, res, next) {
  try {
    const paper = await standalonePaperService.addStandaloneDraftPictures({
      teacherId: req.user.id, paperId: req.params.paperId, payload: req.body,
    });
    res.json({ paper });
  } catch (error) { next(error); }
}

async function updateStandalonePaperImage(req, res, next) {
  try {
    const paper = await standalonePaperService.updateStandalonePaperImage({
      teacherId: req.user.id, paperId: req.params.paperId,
      itemIndex: req.params.itemIndex, payload: req.body,
    });
    res.json({ paper });
  } catch (error) { next(error); }
}

async function deleteStandalonePaper(req, res, next) {
  try {
    const deleted = await standalonePaperService.deleteStandalonePaper({
      teacherId: req.user.id,
      paperId: req.params.paperId,
    });
    res.json(deleted);
  } catch (error) {
    next(error);
  }
}

async function uploadStandalonePaperSourceDraft(req, res, next) {
  try {
    const uploaded = await standalonePaperService.uploadStandalonePaperSourceDraft({
      teacherId: req.user.id,
      payload: req.body,
      file: req.file,
    });
    res.status(201).json(uploaded);
  } catch (error) {
    next(error);
  }
}

async function publishStandalonePaper(req, res, next) {
  try {
    const result = await standalonePaperSessionService.publishStandalonePaper({
      teacherId: req.user.id,
      paperId: req.params.paperId,
    });
    const paper = standalonePaperService.serializeStandalonePaper(result.paper);
    res.json({ paper });
  } catch (error) {
    next(error);
  }
}

async function unpublishStandalonePaper(req, res, next) {
  try {
    const result = await standalonePaperSessionService.unpublishStandalonePaper({
      teacherId: req.user.id,
      paperId: req.params.paperId,
    });
    const paper = standalonePaperService.serializeStandalonePaper(result.paper);
    res.json({ paper });
  } catch (error) {
    next(error);
  }
}

async function downloadStandaloneBlankWorksheet(req, res, next) {
  return downloadStandalonePaperResult(req, res, next, true, true);
}

async function downloadStandalonePaperProgress(req, res, next) {
  return downloadStandalonePaperResult(req, res, next, true);
}

async function downloadStandalonePaperResult(req, res, next, progress = false, blank = false) {
  try {
    const { bytes, filename } = await require('../services/standalonePaperResult.service').exportResult({
      teacherId: req.user.id, paperId: req.params.paperId,
      studentId: req.params.studentId, sessionId: req.params.sessionId, progress, blank,
    });
    res.set('Cache-Control', 'private, no-store');
    res.type('application/pdf').attachment(filename).send(bytes);
  } catch (error) { next(error); }
}

async function getLatestStandalonePaperSession(req, res, next) {
  try {
    const session = await standalonePaperSessionService.getLatestStandalonePaperSessionForTeacher({
      teacherId: req.user.id,
      paperId: req.params.paperId,
    });
    res.json({ session });
  } catch (error) {
    next(error);
  }
}

async function reinstateStandalonePaper(req, res, next) {
  try {
    const result = await standalonePaperSessionService.reinstateStandalonePaper({
      teacherId: req.user.id, paperId: req.params.paperId,
    });
    res.json(result);
  } catch (error) { next(error); }
}

async function resetStandalonePaperSession(req, res, next) {
  try {
    const result = await standalonePaperSessionService.resetStandalonePaperSession({
      teacherId: req.user.id,
      sessionId: req.params.sessionId,
    });
    res.json(result);
  } catch (error) {
    next(error);
  }
}

async function scoreStandalonePaperSession(req, res, next) {
  try {
    const result = await standalonePaperSessionService.scoreStandalonePaperSession({
      teacherId: req.user.id,
      sessionId: req.params.sessionId,
      payload: req.body,
    });
    res.json(result);
  } catch (error) {
    next(error);
  }
}

async function reextractMissionSource(req, res, next) {
  try {
    const mission = await teacherService.reextractMissionSource(
      req.user.id,
      req.params.missionId,
    );
    res.json({ mission });
  } catch (error) {
    next(error);
  }
}

async function getStudentDailyTrend(req, res, next) {
  try {
    const match = buildAnalyticsMatch(req);
    const trend = await SessionLog.aggregate([
      { $match: match },
      {
        $group: {
          _id: "$dateKey",
          totalXp: { $sum: { $ifNull: ["$totalXpAwarded", 0] } },
          performanceXp: { $sum: { $ifNull: ["$performanceXpAwarded", 0] } },
          targetXp: { $sum: { $ifNull: ["$targetXpAwarded", 0] } },
        },
      },
      { $sort: { _id: 1 } },
      {
        $project: {
          _id: 0,
          date: "$_id",
          totalXp: 1,
          performanceXp: 1,
          targetXp: 1,
        },
      },
    ]);

    res.json(
      trend.map((point) => ({
        date: String(point.date || ""),
        totalXp: Math.round(Number(point.totalXp || 0)),
        performanceXp: Math.round(Number(point.performanceXp || 0)),
        targetXp: Math.round(Number(point.targetXp || 0)),
      })),
    );
  } catch (error) {
    next(error);
  }
}

async function getStudentSessionBreakdown(req, res, next) {
  try {
    const match = buildAnalyticsMatch(req);
    const breakdown = await SessionLog.aggregate([
      { $match: match },
      {
        $group: {
          _id: "$sessionType",
          totalXp: { $sum: { $ifNull: ["$totalXpAwarded", 0] } },
          avgScore: { $avg: { $ifNull: ["$scorePercent", 0] } },
          avgFocus: { $avg: { $ifNull: ["$focusScore", 0] } },
          sessions: { $sum: 1 },
        },
      },
      {
        $addFields: {
          sortOrder: {
            $cond: [{ $eq: ["$_id", "morning"] }, 0, 1],
          },
        },
      },
      { $sort: { sortOrder: 1 } },
      {
        $project: {
          _id: 0,
          sessionType: "$_id",
          totalXp: 1,
          avgScore: 1,
          avgFocus: 1,
          sessions: 1,
        },
      },
    ]);

    res.json(
      breakdown.map((item) => ({
        sessionType: String(item.sessionType || ""),
        totalXp: Math.round(Number(item.totalXp || 0)),
        avgScore: Math.round(Number(item.avgScore || 0)),
        avgFocus: Math.round(Number(item.avgFocus || 0)),
        sessions: Math.round(Number(item.sessions || 0)),
      })),
    );
  } catch (error) {
    next(error);
  }
}

async function getStudentSubjectAnalytics(req, res, next) {
  try {
    const match = buildAnalyticsMatch(req);
    const analytics = await SessionLog.aggregate([
      { $match: match },
      {
        $group: {
          _id: "$subjectId",
          totalXp: { $sum: { $ifNull: ["$totalXpAwarded", 0] } },
          avgScore: { $avg: { $ifNull: ["$scorePercent", 0] } },
          sessions: { $sum: 1 },
        },
      },
      { $sort: { sessions: -1, totalXp: -1 } },
      {
        $project: {
          _id: 0,
          subjectId: { $toString: "$_id" },
          totalXp: 1,
          avgScore: 1,
          sessions: 1,
        },
      },
    ]);

    res.json(
      analytics.map((item) => ({
        subjectId: String(item.subjectId || ""),
        totalXp: Math.round(Number(item.totalXp || 0)),
        avgScore: Math.round(Number(item.avgScore || 0)),
        sessions: Math.round(Number(item.sessions || 0)),
      })),
    );
  } catch (error) {
    next(error);
  }
}

async function getStudentCertification(
  req,
  res,
  next,
) {
  try {
    const updates = await teacherService.getStudentWorkUpdates({
      teacherId: req.user.id,
      studentId: req.params.id,
    });
    const certifications =
      await subjectCertificationService.getStudentCertificationSummaries(
        {
          studentId: req.params.id,
          applyAwards: true,
        },
      );
    res.json({
      certifications: certifications.map(summary => ({
        ...summary,
        ...updates[summary.subjectId],
      })),
    });
  } catch (error) {
    next(error);
  }
}

async function updateStudentCertificationPlan(req, res, next) {
  try {
    const certification =
      await subjectCertificationService.updateTeacherStudentCertificationPlan({
        teacherId: req.user.id,
        studentId: req.params.id,
        subjectId: req.params.subjectId,
        payload: req.body,
      });
    res.json({ certification });
  } catch (error) {
    next(error);
  }
}

async function getStudentBehaviourTrend(req, res, next) {
  try {
    const match = buildAnalyticsMatch(req);
    const behaviourTrend = await SessionLog.aggregate([
      { $match: match },
      {
        $group: {
          _id: { $ifNull: ["$behaviourStatus", "steady"] },
          count: { $sum: 1 },
        },
      },
      { $sort: { count: -1, _id: 1 } },
      {
        $project: {
          _id: 0,
          behaviourStatus: "$_id",
          count: 1,
        },
      },
    ]);

    res.json(
      behaviourTrend.map((item) => ({
        behaviourStatus: String(item.behaviourStatus || ""),
        count: Math.round(Number(item.count || 0)),
      })),
    );
  } catch (error) {
    next(error);
  }
}

async function getResultPackage(req, res, next) {
  try {
    const resultPackage =
      await resultService.getResultPackageForTeacher({
        teacherId: req.user.id,
        resultPackageId: req.params.resultPackageId,
      });
    res.json({ resultPackage });
  } catch (error) {
    next(error);
  }
}

async function createResultRedo(req, res, next) {
  try {
    const redo = await resultEvidenceActionService.createRedo({
      teacherId: req.user.id,
      resultPackageId: req.params.resultPackageId,
    });
    res.status(201).json({ success: true, redo });
  } catch (error) {
    next(error);
  }
}

async function previewResultMove(req, res, next) {
  try {
    const { preview } = await resultEvidenceActionService.buildMovePreview({
      teacherId: req.user.id,
      resultPackageId: req.params.resultPackageId,
      targetTaskCode: req.body.targetTaskCode,
    });
    res.status(200).json({ success: true, preview });
  } catch (error) {
    next(error);
  }
}

async function moveResultTaskFocus(req, res, next) {
  try {
    const move = await resultEvidenceActionService.moveEvidence({
      teacherId: req.user.id,
      resultPackageId: req.params.resultPackageId,
      targetTaskCode: req.body.targetTaskCode,
      replaceTargetEvidence: req.body.replaceTargetEvidence === true,
      reason: req.body.reason,
    });
    res.status(201).json({ success: true, move });
  } catch (error) {
    next(error);
  }
}

async function createManualResultPackage(req, res, next) {
  try {
    const created =
      await resultService.createManualResultPackageFromUpload({
        teacherId: req.user.id,
        missionId: req.params.missionId,
        file: req.file,
      });
    res.status(201).json(created);
  } catch (error) {
    next(error);
  }
}

async function createLessonManualResultPackage(req, res, next) {
  try {
    const created =
      await resultService.createLessonManualResultPackageFromUpload({
        teacherId: req.user.id,
        studentId: req.body.studentId,
        subjectId: req.body.subjectId,
        sessionType: req.body.sessionType,
        targetDate: req.body.targetDate,
        file: req.file,
      });
    res.status(201).json(created);
  } catch (error) {
    next(error);
  }
}

async function scoreTheoryResultPackage(req, res, next) {
  try {
    const scored = await resultService.scoreTheoryResultPackage({
      teacherId: req.user.id,
      resultPackageId: req.params.resultPackageId,
      questions: req.body.questions,
    });
    res.status(200).json(scored);
  } catch (error) {
    next(error);
  }
}

async function scoreManualResultPackage(req, res, next) {
  try {
    const scored = await resultService.scoreManualResultPackage({
      teacherId: req.user.id,
      resultPackageId: req.params.resultPackageId,
      scoreCorrect: req.body.scoreCorrect,
      scoreTotal: req.body.scoreTotal,
      teacherFeedback: req.body.teacherFeedback,
    });
    res.status(200).json(scored);
  } catch (error) {
    next(error);
  }
}

async function sendResultPackage(req, res, next) {
  try {
    const sent = await resultService.sendResultPackage({
      teacherId: req.user.id,
      resultPackageId: req.params.resultPackageId,
      recipients: req.body.recipients,
      channels: req.body.channels,
      screenshotUrl: req.body.screenshotUrl,
    });
    res.status(201).json(sent);
  } catch (error) {
    next(error);
  }
}

async function uploadResultScreenshot(req, res, next) {
  try {
    const uploaded =
      await resultService.uploadResultScreenshot({
        teacherId: req.user.id,
        resultPackageId: req.params.resultPackageId,
        file: req.file,
      });
    res.status(201).json(uploaded);
  } catch (error) {
    next(error);
  }
}

async function getResultScreenshot(req, res, next) {
  try {
    const screenshot =
      await resultService.getResultScreenshotForTeacher({
        teacherId: req.user.id,
        screenshotId: req.params.screenshotId,
      });

    const screenshotData = Buffer.isBuffer(screenshot.data)
      ? screenshot.data
      : Buffer.from(
          screenshot?.data?.data || screenshot?.data?.buffer || [],
        );
    res.setHeader("Content-Type", screenshot.mimeType || "image/png");
    res.setHeader("Content-Length", String(screenshotData.length));
    res.setHeader(
      "Content-Disposition",
      `inline; filename="${screenshot.fileName || `${screenshot._id}.png`}"`,
    );
    res.send(screenshotData);
  } catch (error) {
    next(error);
  }
}

async function listMissionQuestionEvidence(req, res, next) {
  try {
    const evidenceFiles = await questionEvidenceService.listMissionQuestionEvidence({
      actorId: req.user.id,
      actorRole: "teacher",
      missionId: req.params.missionId,
    });
    res.json({ evidenceFiles });
  } catch (error) {
    next(error);
  }
}

async function uploadMissionQuestionEvidence(req, res, next) {
  try {
    const evidenceFile = await questionEvidenceService.uploadQuestionEvidence({
      actorId: req.user.id,
      actorRole: "teacher",
      missionId: req.params.missionId,
      questionIndex: Number(req.params.questionIndex),
      file: req.file,
      append: req.body?.append === "true",
    });
    res.status(201).json({ evidenceFile });
  } catch (error) {
    next(error);
  }
}

async function removeMissionQuestionEvidence(req, res, next) {
  try {
    const result = await questionEvidenceService.removeDraftQuestionEvidence({
      actorId: req.user.id,
      actorRole: "teacher",
      missionId: req.params.missionId,
      questionIndex: Number(req.params.questionIndex),
      evidenceId: req.query.evidenceId,
    });
    res.json(result);
  } catch (error) {
    next(error);
  }
}

async function downloadQuestionEvidence(req, res, next) {
  try {
    const { record, stream } = await questionEvidenceService.openEvidenceDownload({
      actorId: req.user.id,
      actorRole: "teacher",
      evidenceId: req.params.evidenceId,
    });
    res.setHeader("Content-Type", record.mimeType || "application/octet-stream");
    res.setHeader("Content-Length", String(record.fileSize || 0));
    res.setHeader(
      "Content-Disposition",
      `attachment; filename*=UTF-8''${encodeURIComponent(record.originalFileName)}`,
    );
    stream.once("error", next);
    stream.pipe(res);
  } catch (error) {
    next(error);
  }
}


async function getQuestionReference(req, res, next) {
  try {
    const result = await questionReferenceService.getQuestionReferences({
      actorId: req.user.id, actorRole: req.user.role,
      missionId: req.params.missionId, questionIndex: Number(req.params.questionIndex),
      referenceId: req.params.referenceId, name: req.body?.name, url: req.body?.url,
    });
    res.json({ success: true, ...result });
  } catch (error) { next(error); }
}

async function addQuestionReference(req, res, next) {
  try {
    const result = await questionReferenceService.addQuestionReference({
      actorId: req.user.id, actorRole: req.user.role,
      missionId: req.params.missionId, questionIndex: Number(req.params.questionIndex),
      referenceId: req.params.referenceId, name: req.body?.name, url: req.body?.url,
    });
    res.json({ success: true, ...result });
  } catch (error) { next(error); }
}

async function removeQuestionReference(req, res, next) {
  try {
    const result = await questionReferenceService.removeQuestionReference({
      actorId: req.user.id, actorRole: req.user.role,
      missionId: req.params.missionId, questionIndex: Number(req.params.questionIndex),
      referenceId: req.params.referenceId, name: req.body?.name, url: req.body?.url,
    });
    res.json({ success: true, ...result });
  } catch (error) { next(error); }
}

module.exports = {
  getReusableStandalonePapers,
  reuseStandalonePaper,
  getSchoolReportingCalendars,
  getMarkedWorkArchiveOptions,
  exportMarkedStudentWorkArchive,
  exportStudentTeacherPdf,
  exportCriterionStudentPowerpoint,
  getQuestionReference, addQuestionReference, removeQuestionReference,
  getEssayContext,
  createStudent,
  updateStudentYearGroup,
  getStudents,
  getSubjects,
  getStudentResults,
  getStudentMissionPathway,
  getStudentMissionAttemptSummary,
  getReportNavigation,
  exportStudentPowerpoint,
  exportStudentWorkArchive,
  saveReportUnitNumber,
  getCriterionDraftReport,
  saveCriterionDraftReport,
  exportCriterionDraftReportPdf,
  getStudentCertification,
  updateStudentCertificationPlan,
  createTimetable,
  updateTimetableSlot,
  createSessionLog,
  generateLearningAndBlocksDraft,
  approveLearningAndBlocks,
  extractSourcePlan,
  extractCriterionSourcePlan,
  generateMission,
  previewMission,
  getDraftMissions,
  getAssessmentDraftCounts,
  reuseMissionDraft,
  getRecentMissions,
  updateMission,
  archiveMission,
  deleteMission,
  getStandalonePapers,
  getStandalonePaperUnits,
  assignStandalonePaperUnit,
  createStandalonePaper,
  updateStandalonePaper,
  addStandaloneDraftPictures,
  updateStandalonePaperImage,
  deleteStandalonePaper,
  uploadStandalonePaperSourceDraft,
  publishStandalonePaper,
  unpublishStandalonePaper,
  downloadStandaloneBlankWorksheet,
  downloadStandalonePaperProgress,
  downloadStandalonePaperResult,
  getLatestStandalonePaperSession,
  reinstateStandalonePaper,
  resetStandalonePaperSession,
  scoreStandalonePaperSession,
  reextractMissionSource,
  getStudentDailyTrend,
  getStudentSessionBreakdown,
  getStudentSubjectAnalytics,
  getStudentBehaviourTrend,
  getResultPackage,
  createResultRedo,
  previewResultMove,
  moveResultTaskFocus,
  createManualResultPackage,
  createLessonManualResultPackage,
  scoreTheoryResultPackage,
  scoreManualResultPackage,
  sendResultPackage,
  uploadResultScreenshot,
  getResultScreenshot,
  listMissionQuestionEvidence,
  uploadMissionQuestionEvidence,
  removeMissionQuestionEvidence,
  downloadQuestionEvidence,
};
