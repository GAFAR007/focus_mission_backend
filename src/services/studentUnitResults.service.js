// Read-only unit navigation. Every record is scoped to the authenticated
// student and subject; repeated task codes are never used as unit identities.
const User = require('../models/User');
const Subject = require('../models/Subject');
const Unit = require('../models/Unit');
const Criterion = require('../models/Criterion');
const StudentProgress = require('../models/StudentProgress');
const Mission = require('../models/Mission');
const ResultPackage = require('../models/ResultPackage');
const StandalonePaper = require('../models/StandalonePaper');
const StandalonePaperSession = require('../models/StandalonePaperSession');
const Timetable = require('../models/Timetable');
const certification = require('./subjectCertification.service');
const {isAssessmentQuestionCount, calculateCompletionPercentage, clampNumber} = require('../utils/xpPolicy');
const id = x => String(x?._id || x || '');
const codeOf = x => String(x?.title || '').match(/^([PMD]\d+)(?=$|[\s:–—-])/i)?.[1].toUpperCase() || '';
function fail(statusCode, message) { return Object.assign(new Error(message), { statusCode }); }
const unitKey = x => id(x) || 'unassigned';
function savedUnitResults({units, criteria, progress, missions, results, papers, sessions, evaluations}) {
  const missionById = new Map(missions.map(m => [id(m), m]));
  const paperById = new Map(papers.map(p => [id(p), p]));
  const paperByResult = new Map(sessions.map(s => [id(s.resultPackageId), paperById.get(id(s.paperId))]));
  const knownUnits = new Set(units.map(id));
  const resultUnit = result => {
    const owner = missionById.get(id(result.missionId)) || paperByResult.get(id(result));
    const key = unitKey(owner?.unitId);
    return knownUnits.has(key) ? key : 'unassigned';
  };
  const grouped = units.map(u => ({...u, key:id(u)}));
  if (results.some(r => resultUnit(r) === 'unassigned') || missions.some(m => !knownUnits.has(unitKey(m.unitId)))) {
    grouped.push({key:'unassigned', title:'Unit not assigned', reportTaskCodes:[]});
  }
  return grouped.map(unit => {
    const scopedMissions = missions.filter(m => unit.key === 'unassigned' ? !knownUnits.has(unitKey(m.unitId)) : unitKey(m.unitId) === unit.key);
    const scopedResults = results.filter(r => resultUnit(r) === unit.key);
    const scopedCriteria = criteria.filter(c => id(c.unitId) === unit.key);
    const configured = certification.normalizeTaskCodes([...(unit.reportTaskCodes || []), ...scopedCriteria.map(codeOf)]);
    const recorded = certification.normalizeTaskCodes(scopedMissions.flatMap(m => m.taskCodes || []));
    const codes = configured.length ? configured : recorded;
    const scopedIds = new Set(scopedMissions.map(id));
    const summary = certification.buildSubjectCertificationSummary({settingsContext:{requiredTaskCodes:codes, certificationEnabled:true},
      evaluations:evaluations.filter(e => scopedIds.has(e.missionId))});
    const passed = new Set(summary.passedTaskCodes);
    const statuses = codes.map(code => {
      const criterion = scopedCriteria.find(c => codeOf(c) === code);
      const state = criterion && progress.find(p => id(p.unitId) === unit.key && id(p.criterionId) === id(criterion))?.criterionState;
      const row = summary.evidenceRows.find(r => r.taskCode === code);
      const assigned = scopedMissions.filter(m => (m.taskCodes || []).map(c=>String(c).toUpperCase()).includes(code));
      const started = assigned.some(m => m.startedAt || scopedResults.some(r=>id(r.missionId)===id(m)));
      const status = state === 'approved' || passed.has(code) ? 'passed'
        : state === 'submitted' || row?.status === 'pending_review' ? 'pending_review'
        : state && state !== 'learning_required' || started || (row && row.status !== 'not_started') ? 'in_progress' : 'not_started';
      return {code, status,
        learningObjectives: [...new Set([
          ...assigned.map(m => String(m.learningObjective || "").trim()),
          String(criterion?.description || unit.reportLearningObjectives?.[code] || "").trim(),
        ].filter(Boolean))]};

    });
    const currentPowerpointResults = scopedResults.filter(r => {
      const m = missionById.get(id(r.missionId));
      return unit.key !== 'unassigned' && m && !m.isArchived && !m.evidenceCurrentExcluded && !m.manualResultOnly &&
        id(m.latestResultPackageId) === id(r) && ['THEORY','ESSAY_BUILDER'].includes(r.missionType);
    });
    // Same assessment definition as the existing student subject report,
    // restricted to this exact unit. No subject-wide award is inferred.
    const assessments = scopedMissions.filter(m => !m.manualResultOnly && isAssessmentQuestionCount(Array.isArray(m.questions) ? m.questions.length : 0));
    const completed = assessments.filter(m => Number(m.latestScoreTotal || 0) > 0);
    const assessmentProgress = assessments.length ? {
      totalAssessments: assessments.length,
      completedAssessments: completed.length,
      averageScore: completed.length ? Math.round(completed.reduce((sum,m) => sum + clampNumber(m.latestScorePercent,0,100),0) / completed.length) : 0,
      completionPercentage: calculateCompletionPercentage({completedCount:completed.length,totalCount:assessments.length}),
    } : null;
    return {id:unit.key, title:unit.title, unitNumber:unit.unitNumber || null, assessmentProgress,
      criteria:statuses, resultIds:scopedResults.map(id),
      powerpointResultIds:currentPowerpointResults.map(id)};
  });
}
async function getOwnUnitResults({studentId, subjectId}) {
  const [student, subject, timetable, missions, results] = await Promise.all([
    User.findOne({_id:studentId,role:'student',isArchived:{$ne:true}}).select('_id').lean(),
    Subject.findById(subjectId).lean(),
    Timetable.exists({studentId,$or:[{morningSubject:subjectId},{afternoonSubject:subjectId}]}),
    Mission.find({studentId,subjectId,$or:[{status:'published'},{status:{$exists:false}}]}).lean(),
    ResultPackage.find({studentId,subjectId}).lean(),
  ]);
  if (!student || !subject || (!timetable && !missions.length && !results.length)) throw fail(404,'Subject not available.');
  const [units,criteria,progress,papers,sessions] = await Promise.all([
    Unit.find({subjectId}).sort({baseOrder:1,title:1}).lean(),
    Criterion.find({subjectId}).select('title description unitId').lean(),
    StudentProgress.find({studentId,subjectId}).select('unitId criterionId criterionState').lean(),
    StandalonePaper.find({studentId,subjectId}).select('unitId').lean(),
    StandalonePaperSession.find({studentId,resultPackageId:{$in:results.map(r=>r._id)}}).select('paperId resultPackageId').lean(),
  ]);
  const byId = new Map(results.map(r=>[id(r),r]));
  const evaluations = await Promise.all(missions.filter(m=>!m.isArchived && !m.evidenceCurrentExcluded && !m.manualResultOnly && byId.has(id(m.latestResultPackageId))).map(async mission => {
    const resultPackage = byId.get(id(mission.latestResultPackageId));
    return {...await certification.getMissionCertificationSummary({mission,resultPackage,subject}),
      missionId:id(mission),resultPackageId:id(resultPackage),missionType:mission.draftFormat,
      completedAt:resultPackage.meta?.submitTime || resultPackage.createdAt};
  }));
  return {subjectName:subject.name,units:savedUnitResults({units,criteria,progress,missions,results,papers,sessions,evaluations})};
}
module.exports = {getOwnUnitResults,savedUnitResults};
