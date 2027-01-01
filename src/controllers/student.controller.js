/**
 * WHAT:
 * student.controller exposes dashboard, timetable, and mission session
 * handlers for learners.
 * WHY:
 * Student-facing requests need a focused controller layer so mission and
 * timetable flows stay separate from progression and teacher authoring logic.
 * HOW:
 * Delegate to student.service and return the serialized dashboard, timetable,
 * start-session, and complete-session payloads.
 */
const studentPowerpointService = require("../services/studentPowerpoint.service");
const studentService = require("../services/student.service");
const missionWorkDraftService = require("../services/missionWorkDraft.service");
const essayContextService = require("../services/essayContext.service");
const questionReferenceService = require("../services/questionReference.service");
const questionEvidenceService = require("../services/questionEvidence.service");
const standalonePaperSessionService = require("../services/standalonePaperSession.service");

async function getDashboard(req, res, next) {
  try {
    if (req.user.role === "student" && String(req.user.id) !== String(req.params.studentId)) {
      return res.status(403).json({ success: false, message: "You can only view your own missions.", code: "STUDENT_ACCESS_DENIED" });
    }
    const dashboard = await studentService.getDashboard(req.params.studentId);
    res.json(dashboard);
  } catch (error) {
    next(error);
  }
}

async function getTimetable(req, res, next) {
  try {
    const timetable = await studentService.getTimetable(req.params.studentId);
    res.json({ timetable });
  } catch (error) {
    next(error);
  }
}

async function getSubjectReport(req, res, next) {
  try {
    const report = await studentService.getSubjectReport({
      requesterId: req.user.id,
      studentId: req.params.studentId,
      subjectId: req.params.subjectId,
    });
    res.json(report);
  } catch (error) {
    next(error);
  }
}

async function getImprovementDraft(req,res,next) {
  try {
    res.setHeader('Cache-Control','private, no-store');
    res.json(await require('../services/studentImprovement.service').getDraft({studentId:req.user.id,resultPackageId:req.params.resultPackageId}));
  } catch (error) { next(error); }
}
async function saveImprovementDraft(req,res,next) {
  try {
    res.setHeader('Cache-Control','private, no-store');
    res.json(await require('../services/studentImprovement.service').saveDraft({studentId:req.user.id,resultPackageId:req.params.resultPackageId,answers:req.body.answers}));
  } catch (error) { next(error); }
}
async function getOwnUnitResults(req,res,next) {
  try {
    res.setHeader('Cache-Control','private, no-store');
    res.json(await require('../services/studentUnitResults.service').getOwnUnitResults({studentId:req.user.id,subjectId:req.params.subjectId}));
  } catch (error) { next(error); }
}
async function exportOwnUnitPowerpoint(req,res,next) {
  try {
    const exported = await studentPowerpointService.exportOwnUnitPowerpoint({studentId:req.user.id,subjectId:req.params.subjectId,unitId:req.params.unitId});
    res.setHeader('Content-Type',exported.mimeType);
    res.setHeader('Content-Disposition',`attachment; filename="${exported.fileName}"`);
    res.setHeader('Cache-Control','private, no-store');
    res.send(exported.bytes);
  } catch (error) { next(error); }
}

async function exportOwnStudentPowerpoint(req, res, next) {
  try {
    const exported = await studentPowerpointService.exportOwnStudentPowerpoint({
      studentId: req.user.id, resultPackageId: req.params.resultPackageId,
    });
    res.setHeader('Content-Type', exported.mimeType);
    res.setHeader('Content-Disposition', `attachment; filename="${exported.fileName}"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.send(exported.bytes);
  } catch (error) { next(error); }
}

async function getResultReport(req, res, next) {
  try {
    const resultPackage = await studentService.getStudentResultReport({
      requesterId: req.user.id,
      resultPackageId: req.params.resultPackageId,
    });
    res.json({ resultPackage });
  } catch (error) {
    next(error);
  }
}

async function listAssignedMissions(req, res, next) {
  try {
    const missions = await studentService.listAssignedMissions({
      requesterId: req.user.id,
      requesterRole: req.user.role,
      studentId: req.params.studentId,
      subjectId: req.query.subjectId,
      sessionType: req.query.sessionType,
    });
    res.json({ missions });
  } catch (error) {
    next(error);
  }
}

async function startSession(req, res, next) {
  try {
    const session = await studentService.startSession({ ...req.body, requesterId: req.user.id, requesterRole: req.user.role });
    res.status(201).json(session);
  } catch (error) {
    next(error);
  }
}

async function completeSession(req, res, next) {
  try {
    const result = await studentService.completeSession({ ...req.body, requesterId: req.user.id, requesterRole: req.user.role });
    res.status(201).json(result);
  } catch (error) {
    next(error);
  }
}

async function getEssayContext(req, res, next) {
  try {
    res.json({ essayContext: await essayContextService.getEssayContext({
      actorId: req.user.id, actorRole: "student", missionId: req.params.missionId,
    }) });
  } catch (error) { next(error); }
}

async function getMissionLearningContext(req, res, next) {
  try {
    res.json({ essayContext: await essayContextService.getEssayContext({
      actorId: req.user.id, actorRole: "student", missionId: req.params.missionId,
      missionLearningContext: true,
    }) });
  } catch (error) { next(error); }
}

async function getMissionWorkDraft(req, res, next) {
  try {
    const workDraft = await missionWorkDraftService.getMissionWorkDraft({
      // WHY: Draft ownership comes from the verified token. A client cannot
      // select another learner by supplying a studentId in the request body.
      studentId: req.user.id,
      missionId: req.params.missionId,
    });
    res.json({ workDraft });
  } catch (error) {
    next(error);
  }
}

async function saveMissionWorkDraft(req, res, next) {
  try {
    const workDraft = await missionWorkDraftService.saveMissionWorkDraft({
      studentId: req.user.id,
      missionId: req.params.missionId,
      payload: req.body,
    });
    res.json({ workDraft });
  } catch (error) {
    next(error);
  }
}

async function listMissionQuestionEvidence(req, res, next) {
  try {
    const evidenceFiles = await questionEvidenceService.listMissionQuestionEvidence({
      actorId: req.user.id,
      actorRole: "student",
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
      actorRole: "student",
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
      actorRole: "student",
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
      actorRole: "student",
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

async function listStandalonePapers(req, res, next) {
  try {
    const papers = await standalonePaperSessionService.listAvailableStandalonePapersForStudent({
      studentId: req.params.studentId,
      requesterId: req.user.id,
    });
    res.json({ papers });
  } catch (error) {
    next(error);
  }
}

async function startStandalonePaperSession(req, res, next) {
  try {
    const result = await standalonePaperSessionService.startStandalonePaperSession({
      studentId: req.body.studentId,
      requesterId: req.user.id,
      paperId: req.params.paperId,
    });
    res.status(201).json(result);
  } catch (error) {
    next(error);
  }
}

async function getStandalonePaperSession(req, res, next) {
  try {
    const result = await standalonePaperSessionService.getStandalonePaperSessionForStudent({
      studentId: req.params.studentId,
      requesterId: req.user.id,
      sessionId: req.params.sessionId,
    });
    res.json(result);
  } catch (error) {
    next(error);
  }
}

async function saveStandalonePaperSessionProgress(req, res, next) {
  try {
    const result = await standalonePaperSessionService.saveStandalonePaperSessionProgress({
      studentId: req.body.studentId,
      requesterId: req.user.id,
      sessionId: req.params.sessionId,
      payload: req.body,
    });
    res.json(result);
  } catch (error) {
    next(error);
  }
}

async function recordStandalonePaperHeartbeat(req, res, next) {
  try {
    const result = await standalonePaperSessionService.recordStandalonePaperHeartbeat({
      studentId: req.body.studentId,
      requesterId: req.user.id,
      sessionId: req.params.sessionId,
    });
    res.json(result);
  } catch (error) {
    next(error);
  }
}

async function recordStandalonePaperIntegrityEvent(req, res, next) {
  try {
    const result = await standalonePaperSessionService.recordStandalonePaperIntegrityEvent({
      studentId: req.body.studentId,
      requesterId: req.user.id,
      sessionId: req.params.sessionId,
      payload: req.body,
    });
    res.json(result);
  } catch (error) {
    next(error);
  }
}

async function submitStandalonePaperSession(req, res, next) {
  try {
    const result = await standalonePaperSessionService.submitStandalonePaperSession({
      studentId: req.body.studentId,
      requesterId: req.user.id,
      sessionId: req.params.sessionId,
    });
    res.status(201).json(result);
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
  getImprovementDraft,
  saveImprovementDraft,
  getOwnUnitResults,
  exportOwnUnitPowerpoint,
  exportOwnStudentPowerpoint,
  getQuestionReference, addQuestionReference, removeQuestionReference,
  getDashboard,
  getResultReport,
  getSubjectReport,
  getTimetable,
  listAssignedMissions,
  startSession,
  completeSession,
  getMissionWorkDraft,
  getEssayContext,
  getMissionLearningContext,
  saveMissionWorkDraft,
  listMissionQuestionEvidence,
  uploadMissionQuestionEvidence,
  removeMissionQuestionEvidence,
  downloadQuestionEvidence,
  listStandalonePapers,
  startStandalonePaperSession,
  getStandalonePaperSession,
  saveStandalonePaperSessionProgress,
  recordStandalonePaperHeartbeat,
  recordStandalonePaperIntegrityEvent,
  submitStandalonePaperSession,
};
