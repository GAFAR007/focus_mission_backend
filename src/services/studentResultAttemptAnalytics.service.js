/** Student-owned, result-scoped attempt analytics. Never return another learner's
 * records, draft, answers, IDs, or teacher-only audit detail. Counts come only
 * from immutable recorded events on/before this result's creation. */
const AuditLog = require('./../models/AuditLog');
const ResultPackage = require('./../models/ResultPackage');
const Mission = require('./../models/Mission');
const {summarizeAttempts} = require('./missionAttemptSummary.service');

const MAX_ROWS = 1000;
const unavailable = note => ({available:false, note, questions:[]});
const list = v => Array.isArray(v) ? v : [];
const number = v => Number.isInteger(v) && v >= 0 ? v : null;
const isLegacy = e => e?.legacyBackfill === true || e?.legacySelectionUnavailable === true || e?.manualTeacherResult === true;

// Teacher's existing audited objective aggregation is reused with this
// selected result's frozen question positions, not today's editable mission.
function objectiveAnalytics(result, retries, submissions) {
  const e=result.evidence||{}, frozen=list(e.questions);
  if (isLegacy(e) || !frozen.length) return unavailable('Detailed attempt history is not available for this result.');
  const matched=rows=>list(rows).length===frozen.length && list(rows).every((q,i)=>String(q.questionText||'')===String(frozen[i].questionText||''));
  const safeSubmissions=submissions.filter(r=>!isLegacy(r.evidence)&&matched(r.evidence?.questions));
  // Invalid historical counts must not be mapped to these question positions.
  const safeRetries=retries.filter(r=>Number(r.metadata?.totalQuestions)===frozen.length);
  const summary=summarizeAttempts({_id:result.missionId,questions:frozen.map(q=>({prompt:q.questionText}))},safeRetries,safeSubmissions,null);
  const partial=summary.attemptsWithMissingQuestionEvidence>0||safeRetries.length!==retries.length||safeSubmissions.length!==submissions.length||retries.length>MAX_ROWS||submissions.length>MAX_ROWS;
  return {available:summary.recordedAttempts>0,kind:'objective',recordedAttempts:summary.recordedAttempts,partial,
    questions:summary.questions.slice(0,frozen.length).map(q=>({index:q.questionIndex,attempts:q.attempted,retries:Math.max(0,q.attempted-1),incorrect:q.missed,correct:q.correct,firstTryCorrect:q.firstReachedCorrect})),
    note:'Recorded answers up to this submission. Repeated answers include questions revisited after a restart; incorrect answers are counted separately. Not-reached questions are not incorrect.'};
}
function paperAnalytics(result) {
  const e=result.evidence||{};
  if(e.paperMode==='formal') return {available:true,kind:'formal',questions:[],note:'Formal objective answers are locked after selection; practice retries are not recorded.'};
  if(e.paperMode!=='practice') return unavailable('Practice retry tracking was not enabled for this paper.');
  const questions=list(e.questions).flatMap((q,index)=>{
    if(q.itemType!=='OBJECTIVE') return [];
    const attempts=list(q.practiceAttempts).filter(a=>typeof a.correct==='boolean');
    return [{index,attempts:attempts.length||null,retries:attempts.length?attempts.length-1:null,incorrect:attempts.length?attempts.filter(a=>!a.correct).length:null,correct:attempts.length?attempts.filter(a=>a.correct).length:null,firstTryCorrect:attempts[0]?.correct??null}];
  });
  return {available:questions.length>0,kind:'practice',recordedAttempts:questions.reduce((n,q)=>n+(q.attempts||0),0),partial:questions.some(q=>q.attempts===null),questions,note:'Recorded option selections in this practice sitting only.'};
}
function essayAnalytics(result, wrong) {
  const e=result.evidence||{}, sentences=list(e.perSentence);
  if(isLegacy(e)||!sentences.length) return unavailable('Detailed guided-sentence attempt history is not available.');
  const unique=new Map(wrong.map(w=>[String(w._id||''),w]));
  const questions=sentences.map((s,index)=>{
    const ids=new Set(list(s.blankSelections).map(b=>String(b.blankId||'')));
    const retries=[...unique.values()].filter(a=>String(a.metadata?.sentenceId||'')===String(s.sentenceId||'')&&ids.has(String(a.metadata?.blankId||''))).length;
    return {index,retries,incorrect:retries,attempts:null,correct:null,firstTryCorrect:null};
  });
  return {available:true,kind:'essay',questions,partial:wrong.length>MAX_ROWS,note:'Recorded incorrect guided choices triggered a sentence retry; earlier unrecorded choices cannot be reconstructed.'};
}
async function studentResultAttemptAnalytics(result) {
  const e=result.evidence||{};
  if(result.resultKind==='paper_assessment') return paperAnalytics(result);
  if(isLegacy(e)||!result.studentId||!result.missionId||!result.createdAt) return unavailable('Detailed attempt history is not available for this result.');
  const cutoff=new Date(result.createdAt);
  if(!Number.isFinite(cutoff.getTime())) return unavailable('The submission date is unavailable.');
  // Student access has already been asserted by getResultPackageForStudent.
  // Keep all supplementary reads explicitly scoped to the same learner, subject
  // and assigned mission. The underlying models also apply school isolation.
  const studentId=result.studentId, missionId=String(result.missionId), subjectId=result.subjectId;
  if(result.missionType==='QUESTIONS') {
    const [retries,submissions]=await Promise.all([
      AuditLog.find({studentId,type:'mission_retry_required','metadata.missionId':missionId,'metadata.subjectId':String(subjectId),createdAt:{$lte:cutoff}})
        .select('_id createdAt metadata.submittedAt metadata.completedQuestions metadata.totalQuestions metadata.questionResponses').sort({createdAt:1,_id:1}).limit(MAX_ROWS+1).lean(),
      ResultPackage.find({studentId,missionId:result.missionId,subjectId,missionType:'QUESTIONS',createdAt:{$lte:cutoff},'evidence.manualTeacherResult':{$ne:true},$or:[{resultKind:'mission'},{resultKind:{$exists:false}}]})
        .select('_id createdAt meta.submitTime evidence.format evidence.manualTeacherResult evidence.legacyBackfill evidence.legacySelectionUnavailable evidence.questionsAnsweredCount evidence.questions.questionText evidence.questions.attempted evidence.questions.correctness evidence.questions.answeredAt evidence.questions.legacySelectionUnavailable').sort({createdAt:1,_id:1}).limit(MAX_ROWS+1).lean()
    ]);
    return objectiveAnalytics(result,retries,submissions);
  }
  if(result.missionType==='ESSAY_BUILDER') {
    const wrong=await AuditLog.find({studentId,type:'essay_choice_incorrect','metadata.missionId':missionId,createdAt:{$lte:cutoff}})
      .select('_id createdAt metadata.sentenceId metadata.blankId').sort({createdAt:1,_id:1}).limit(MAX_ROWS+1).lean();
    return essayAnalytics(result,wrong);
  }
  if(result.missionType==='THEORY') {
    const assigned=await Mission.findOne({_id:result.missionId,studentId,subjectId}).select('_id assignmentRootId taskCodes').lean();
    if(!assigned) return unavailable('Revision history is unavailable for this result.');
    const root=assigned.assignmentRootId||assigned._id;
    const revisions=await Mission.find({studentId,subjectId,assignmentRootId:root,redoOfResultPackageId:{$ne:null},createdAt:{$lte:cutoff}})
      .select('assignmentRootId taskCodes redoOfResultPackageId redoReviewStatusAtRequest').limit(MAX_ROWS+1).lean();
    const codes=list(assigned.taskCodes).slice().sort().join(',');
    const matching=revisions.filter(r=>r.redoOfResultPackageId&&list(r.taskCodes).slice().sort().join(',')===codes);
    return {available:true,kind:'theory',questions:[],revisions:matching.length,unmarkedRevisions:matching.filter(r=>r.redoReviewStatusAtRequest==='pending_review').length,partial:revisions.length>MAX_ROWS,note:'Teacher-requested revisions leading to this submission. These are whole written submissions, not incorrect question attempts.'};
  }
  return unavailable('Attempt history is unavailable for this activity.');
}
module.exports={studentResultAttemptAnalytics,objectiveAnalytics,paperAnalytics,essayAnalytics};
