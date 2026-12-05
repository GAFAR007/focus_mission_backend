/**
 * WHAT: Reads the learning objectives and teacher learning link for an essay.
 * WHY: Students need the same criterion wording as the teacher report, without
 * access to private report comments or changes to qualification progression.
 * HOW: Authorize the saved mission, read its student/subject/task report wording,
 * and reuse the existing wording resolver. Never fetch learning URLs on the server.
 */
const Mission = require("../models/Mission");
const CriterionReportDraft = require("../models/CriterionReportDraft");
const { resolveCriterionWording, selectCurrentEvidenceMissions, scopedReportDraft, resolveReportUnit } = require("./criterionReport.service");

function error(statusCode, message, code) {
  return Object.assign(new Error(message), { statusCode, code });
}

function normalizeLearningResourceUrl(value, { strict = false } = {}) {
  const text = String(value || "").trim();
  if (!text) return "";
  try {
    const url = new URL(text);
    if (text.length <= 2048 && ["http:", "https:"].includes(url.protocol) &&
        url.hostname && !url.username && !url.password) return text;
  } catch { /* Invalid URLs remain plain unavailable data on legacy reads. */ }
  // WHY: A teacher link must never execute script/data/file URLs in a learner's browser.
  if (strict) throw error(400, "Use a full http or https learning link (up to 2048 characters).", "INVALID_LEARNING_LINK");
  return "";
}

async function getEssayContext({ actorId, actorRole, missionId, taskCodes }) {
  if (!["teacher", "student"].includes(actorRole)) {
    throw error(403, "Essay access denied.", "ESSAY_ACCESS_DENIED");
  }
  // WHY: School scope is also applied by the existing Mongoose school plugin.
  // Knowing a mission ID cannot grant access to another teacher or learner.
  const mission = await Mission.findOne({
    _id: missionId,
    ...(actorRole === "teacher" ? { createdBy: actorId } : {
      studentId: actorId,
      manualResultOnly: { $ne: true },
      $or: [{ status: "published" }, { status: { $exists: false } }],
    }),
    isArchived: { $ne: true },
    draftFormat: "ESSAY_BUILDER",
  }).lean();
  if (!mission) throw error(404, "Essay mission not found.", "ESSAY_NOT_FOUND");
  const codes = [...new Set((actorRole === "teacher" && taskCodes !== undefined
    ? String(taskCodes).split(",") : mission.taskCodes || [])
    .map((code) => String(code).trim().toUpperCase()).filter(Boolean))];
  if (codes.length > 8 || codes.some((code) => !/^[PMD]\d+$/.test(code))) {
    throw error(400, "Select valid Task Focus codes.", "INVALID_TASK_FOCUS");
  }
  const [reports, evidence] = await Promise.all([
    CriterionReportDraft.find({
      studentId: mission.studentId, subjectId: mission.subjectId,
      taskCode: { $in: codes },
    }).select("taskCode criterionWording legacyUnitId unitDrafts").lean(),
    Mission.find({
      studentId: mission.studentId, subjectId: mission.subjectId,
      unitId: mission.unitId || null,
      taskCodes: { $in: codes }, taskFocusAssignedAt: { $exists: true, $ne: null },
      manualResultOnly: { $ne: true }, isArchived: { $ne: true },
      $or: [{ status: "draft", createdBy: mission.createdBy },
        { status: "published" }, { status: { $exists: false } }],
    }).select("taskCodes taskFocusAssignedAt availableOnDate createdAt draftFormat questionCount questions._id evidenceCurrentExcluded assessmentSequenceByTaskCode criterionWording draftJson.criterionWording draftJson.criterionTitle").lean(),
  ]);
  const unit = await resolveReportUnit(mission.subjectId, mission.unitId);
  const byCode = new Map(reports.map((report) => [report.taskCode, scopedReportDraft(report, mission.unitId)?.criterionWording]));
  return {
    learningOutcomes: codes.map((taskCode) => {
      // WHY: Reuse the report's current-evidence selection, but never assign a
      // legacy single wording to several criteria without a per-code override.
      const candidates = evidence.filter((item) => item.taskCodes?.length === 1 &&
        item.taskCodes[0] === taskCode);
      const selected = selectCurrentEvidenceMissions(candidates, taskCode);
      if (!Object.values(selected).some(Boolean) && mission.taskCodes?.length === 1 &&
          mission.taskCodes[0] === taskCode) selected.essay = mission;
      const wording = resolveCriterionWording(selected, taskCode, "", byCode.get(taskCode) || unit?.criteria.find(item => item.code === taskCode)?.description);
      return { taskCode, text: wording.available ? wording.text : "", available: wording.available };
    }),
    learningResourceUrl: normalizeLearningResourceUrl(mission.draftJson?.learningResourceUrl),
  };
}

module.exports = { getEssayContext, normalizeLearningResourceUrl };
