/**
 * WHAT: Read-only aggregation of saved objective-mission attempts for staff.
 * WHY: Failed/stopped learning attempts are durable audit events, not completed
 * evidence packages. Reaching only Question 3 must never count Q4/Q5 as wrong.
 * HOW: Use scoped queries after teacher authority is established; count each
 * saved retry and objective submission, and only count explicitly marked
 * answer positions. Never infer question correctness from aggregate marks.
 */
const AuditLog = require('../models/AuditLog');
const ResultPackage = require('../models/ResultPackage');
const MissionWorkDraft = require('../models/MissionWorkDraft');
const Mission = require('../models/Mission');

const boundedQuestionCount = value => Number.isInteger(value) && value >= 0 && value <= 60 ? value : 0;

// Dates come from immutable evidence, not a generic document updatedAt.
function validDate(value) { if(!value) return null; const date=new Date(value); return Number.isFinite(date.getTime())?date.toISOString():null; }
function submissionDates(r) {
  const e=r.evidence || {}, submittedAt=validDate(r.meta?.submitTime);
  let markedAt=null, markingStatus="not_marked";
  if(r.missionType==="THEORY") {
    if(e.reviewStatus==="scored") {
      const dates=(e.questions||[]).map(q=>validDate(q.scoredAt));
      markedAt=dates.length && dates.every(Boolean) ? dates.sort().at(-1) : null;
      markingStatus=markedAt?"teacher_marked":"date_unavailable";
    }
  } else if(r.missionType==="ESSAY_BUILDER") {
    if(e.teacherReviewStatus==="scored") {
      markedAt=validDate(e.teacherReview?.scoredAt);
      markingStatus=markedAt?"teacher_marked":"date_unavailable";
    }
  } else if(e.format==="QUESTIONS" && !e.legacyBackfill && !e.legacySelectionUnavailable && (e.questions||[]).length && e.questions.every(q=>typeof q.correctness==="boolean")) {
    markedAt=submittedAt;
    markingStatus=markedAt?"auto_marked":"date_unavailable";
  } else {
    markingStatus="date_unavailable";
  }
  return {submittedAt,markedAt,markingStatus};
}
/** Pure aggregation permits focused fixture tests without database writes. */
function summarizeAttempts(mission, retries, submissions, draft = null) {
  const currentQuestionCount = boundedQuestionCount(mission.questions?.length);
  let questionCount = currentQuestionCount;
  let retryAttempts = 0;
  let stoppedAttempts = 0;
  let submissionAttempts = 0;
  let attemptsWithMissingQuestionEvidence = 0;
  let differentQuestionCounts = false;
  const counts = new Map();
  const attempts = [];
  const seenRetryIds = new Set();
  const seenSubmissionIds = new Set();
  function recordAnswers(rows, expectedCount, recordedTotal, getPosition, getMark, attempt) {
    const seen = new Set();
    const marks = {};
    attempt.marks = marks;
    attempt.questionDates = {};
    let missing = false;
    const total = boundedQuestionCount(recordedTotal);
    if (total && total !== currentQuestionCount) differentQuestionCounts = true;
    questionCount = Math.max(questionCount, total);
    if (!Array.isArray(rows) || !rows.length) {
      attempt.partialEvidence = true;
      attemptsWithMissingQuestionEvidence++;
      return;
    }
    for (let i = 0; i < rows.length; i++) {
      const index = getPosition(rows[i], i);
      const mark = getMark(rows[i]);
      // WHY: An unattempted or malformed entry is not a miss. Only explicitly
      // recorded boolean marks contribute, once per position per saved attempt.
      if (!Number.isInteger(index) || index < 0 || index >= 60 || (total && index >= total) || seen.has(index)) {
        missing = true;
        continue;
      }
      if (typeof mark !== 'boolean') {
        missing = true;
        continue;
      }
      seen.add(index);
      marks[index] = mark;
      const date=validDate(rows[i]?.answeredAt); if(date) attempt.questionDates[index]=date;
      questionCount = Math.max(questionCount, index + 1);
      const row = counts.get(index) || { attempted: 0, correct: 0, missed: 0 };
      row.attempted++;
      if (mark) row.correct++; else row.missed++;
      counts.set(index, row);
    }
    if (missing || !seen.size || (Number.isInteger(expectedCount) && seen.size !== expectedCount)) {
      attempt.partialEvidence = true;
      attemptsWithMissingQuestionEvidence++;
    }
  }
  for (const retry of retries || []) {
    const id = String(retry?._id || '');
    if (!id || seenRetryIds.has(id)) continue;
    seenRetryIds.add(id);
    retryAttempts++;
    const meta = retry.metadata || {};
    if (Number.isInteger(meta.completedQuestions) && Number.isInteger(meta.totalQuestions) &&
        meta.completedQuestions >= 0 && meta.totalQuestions > meta.completedQuestions) stoppedAttempts++;
    const attempt={id,kind:"retry",recordedAt:meta.submittedAt||retry.createdAt||null, savedAt:validDate(meta.submittedAt||retry.createdAt), markingStatus:"auto_marked", markedAt:validDate(meta.submittedAt||retry.createdAt),
      totalQuestions:boundedQuestionCount(meta.totalQuestions),partialEvidence:false,
      stoppedEarly: Number(meta.completedQuestions)<Number(meta.totalQuestions)};
    attempts.push(attempt);
    recordAnswers(meta.questionResponses, meta.completedQuestions, meta.totalQuestions,
      response => response?.questionIndex, response => response?.correct, attempt);
  }
  for (const result of submissions || []) {
    const id = String(result?._id || '');
    const evidence = result?.evidence || {};
    if (!id || seenSubmissionIds.has(id) || evidence.manualTeacherResult === true) continue;
    seenSubmissionIds.add(id);
    submissionAttempts++;
    const attempt={id,kind:"submission",recordedAt:result.meta?.submitTime||result.createdAt||null,...submissionDates(result),
      totalQuestions:Array.isArray(evidence.questions)?evidence.questions.length:0,partialEvidence:false,marks:{}};
    attempts.push(attempt);
    // WHY: Legacy backfill assigns correctness positions from only a total;
    // that reconstruction does not establish which question was missed.
    if (evidence.legacyBackfill === true || evidence.legacySelectionUnavailable === true ||
        evidence.format !== 'QUESTIONS') {
      attempt.partialEvidence=true;
      attemptsWithMissingQuestionEvidence++;
      continue;
    }
    const rows = evidence.questions;
    recordAnswers(rows, evidence.questionsAnsweredCount, Array.isArray(rows) ? rows.length : 0,
      (_response, index) => index,
      response => response?.attempted === true && response?.legacySelectionUnavailable !== true
        ? response.correctness : null, attempt);
  }
  attempts.sort((a,b)=>a.recordedAt&&b.recordedAt ? new Date(a.recordedAt)-new Date(b.recordedAt) : 0);
  const firstRecorded = attempts[0];
  const questions = Array.from({ length: questionCount }, (_, questionIndex) => {
    const row = counts.get(questionIndex) || { attempted:0,correct:0,missed:0 };
    const firstReached = attempts.find(a=>typeof a.marks[questionIndex]==="boolean");
    return {questionIndex,...row,
      firstReachedCorrect:firstReached?.marks[questionIndex] ?? null,
      firstRunCorrect:firstRecorded?.marks[questionIndex] ?? null,
      // A documented stopped attempt is not a wrong answer to a later item.
      notReached:attempts.filter(a=>a.stoppedEarly&&!a.partialEvidence&&questionIndex<a.totalQuestions&&a.marks[questionIndex]===undefined).length,
      prompt:differentQuestionCounts?"":String(mission.questions?.[questionIndex]?.prompt||""),
    };
  });
  const history=attempts.map((a,i)=>({
    attemptNumber:i+1,kind:a.kind,recordedAt:a.recordedAt,submittedAt:a.submittedAt||(!a.stoppedEarly&&a.kind==="retry"?a.savedAt:null),savedAt:a.stoppedEarly?a.savedAt:null,markedAt:a.markedAt||null,markingStatus:a.markingStatus,questionDates:a.questionDates||{},partialEvidence:a.partialEvidence,
    correct:Object.values(a.marks).filter(mark=>mark===true).length,
    incorrect:Object.values(a.marks).filter(mark=>mark===false).length,
    marks:Array.from({length:a.totalQuestions||questionCount},(_,index)=>
      typeof a.marks[index]==="boolean" ? (a.marks[index]?"correct":"incorrect")
        : a.stoppedEarly&&!a.partialEvidence?"not_reached":"unknown"),
  }));
  const currentDraft=draft?.status==="in_progress"&&draft.objectiveAttempt?.responses?.length
    ? {answeredCount:draft.objectiveAttempt.responses.length,updatedAt:draft.updatedAt||null} : null;
  const maxMisses = Math.max(0, ...questions.map(q => q.missed));
  return {
    missionId: String(mission._id),
    recordedAttempts: retryAttempts + submissionAttempts,
    retryAttempts,
    stoppedAttempts,
    submissionAttempts,
    attemptsWithMissingQuestionEvidence,
    completionWithoutResult: Boolean(mission.completedAt || mission.latestResultPackageId || Number(mission.latestScoreTotal || 0) > 0) && submissionAttempts === 0,
    differentQuestionCounts,
    mostMissedQuestionIndexes: maxMisses ? questions.filter(q => q.missed === maxMisses).map(q => q.questionIndex) : [],
    questions,
    attemptHistory:history,
    currentDraft,
    historyScope: 'recorded_only',
  };
}

async function getSummaryForAuthorizedMission(mission) {
  // WHY: Caller supplies the school-scoped, teacher-authorized mission document;
  // neither student nor mission IDs originate from an untrusted secondary query.
  const missionId = String(mission._id);
  const subjectId = String(mission.subjectId);
  const studentId = mission.studentId;
  const [retries, submissions,draft] = await Promise.all([
    AuditLog.find({ studentId, type: 'mission_retry_required',
      'metadata.missionId': missionId, 'metadata.subjectId': subjectId })
      .select('_id createdAt metadata.submittedAt metadata.completedQuestions metadata.totalQuestions metadata.questionResponses').sort({createdAt:1,_id:1})
      .lean(),
    ResultPackage.find({ studentId, missionId: mission._id, subjectId: mission.subjectId,
      missionType: 'QUESTIONS', 'evidence.manualTeacherResult': { $ne: true },
      $or: [{ resultKind: 'mission' }, { resultKind: { $exists: false } }] })
      .select('_id createdAt meta.submitTime evidence.format evidence.manualTeacherResult evidence.legacyBackfill evidence.legacySelectionUnavailable evidence.questionsAnsweredCount evidence.questions.attempted evidence.questions.correctness evidence.questions.answeredAt evidence.questions.legacySelectionUnavailable').sort({createdAt:1,_id:1})
      .lean(),
    MissionWorkDraft.findOne({studentId,missionId:mission._id,subjectId:mission.subjectId,status:"in_progress"}).select("status objectiveAttempt.responses updatedAt").lean(),
  ]);
  const summary = summarizeAttempts(mission, retries, submissions,draft);
  console.info('[teacher] objective mission attempt summary', {
    recordedAttempts: summary.recordedAttempts,
    missingQuestionEvidence: summary.attemptsWithMissingQuestionEvidence,
  });
  return summary;
}

async function getEssaySummaryForAuthorizedMission(mission) {
  const studentId=mission.studentId, missionId=String(mission._id);
  const [wrong,draft,results]=await Promise.all([
    AuditLog.find({studentId,type:"essay_choice_incorrect","metadata.missionId":missionId}).select("_id createdAt metadata.sentenceId metadata.blankId metadata.sentenceIndex").sort({createdAt:1,_id:1}).lean(),
    MissionWorkDraft.findOne({studentId,missionId:mission._id,subjectId:mission.subjectId}).select("essayBuilder.selectedAnswers status updatedAt").lean(),
    ResultPackage.find({studentId,missionId:mission._id,subjectId:mission.subjectId,missionType:"ESSAY_BUILDER","evidence.manualTeacherResult":{$ne:true}}).select("_id missionType createdAt meta.submitTime evidence.perSentence evidence.legacyBackfill evidence.teacherReviewStatus evidence.teacherReview.scoredAt").sort({createdAt:-1}).lean()
  ]);
  const sentences=mission.draftJson?.sentences||mission.draftJson?.builder?.sentences||[];
  const latest=results[0];
  const selected=new Map((draft?.essayBuilder?.selectedAnswers||[]).map(b=>[String(b.sentenceId)+":"+String(b.blankId),String(b.selectedOption||b.optionKey||"")]));
  const questions=sentences.map((sentence,index)=>{
    const sentenceId=String(sentence.id||`s${index+1}`), blanks=(sentence.parts||[]).filter(p=>p.type==="blank");
    const misses=wrong.filter(a=>a.metadata?.sentenceId===sentenceId).length;
    const submitted=latest?.evidence?.perSentence?.find(s=>s.sentenceId===sentenceId);
    const completed=blanks.length>0 && (submitted?.blankSelections?.length===blanks.length
      ? submitted.blankSelections.every(b=>b.isCorrect===true)
      : blanks.every(b=>selected.get(sentenceId+":"+String(b.blankId))===String(b.correctOption||b.correctKey||"A")));
    return {questionIndex:index,prompt:String(sentence.role||`Guided sentence ${index+1}`),missed:misses,
      correct:completed?1:0,attempted:misses+(completed?1:0),firstReachedCorrect:null,
      firstRunCorrect:null,notReached:0,completed};
  });
  const max=Math.max(0,...questions.map(q=>q.missed));
  return {missionId,format:"ESSAY_BUILDER",recordedAttempts:wrong.length,retryAttempts:wrong.length,
    submissionAttempts:results.length,questions,mostMissedQuestionIndexes:max?questions.filter(q=>q.missed===max).map(q=>q.questionIndex):[],
    attemptHistory:[],dateHistory:results.slice().reverse().map((r,i)=>({attemptNumber:i+1,kind:"submission",...submissionDates(r)})),
    choiceDateHistory:wrong.map(a=>({questionIndex:Number.isInteger(a.metadata?.sentenceIndex)?a.metadata.sentenceIndex:sentences.findIndex(s=>String(s.id)===a.metadata?.sentenceId),answeredAt:validDate(a.createdAt)})),historyScope:"recorded_essay_mistakes",currentDraft:draft?.status==="in_progress"?{answeredCount:questions.filter(q=>q.completed).length}:null};
}

// A redo is linked to an original assignment. An unmarked revision is an
// intervention, not a zero. Never compare different question text or criteria.
async function getTheorySummaryForAuthorizedMission(mission) {
  const root=mission.assignmentRootId||mission._id;
  const relatives=await Mission.find({studentId:mission.studentId,subjectId:mission.subjectId,
    unitId:mission.unitId||null,draftFormat:"THEORY",isArchived:{$ne:true},
    $or:[{_id:root},{assignmentRootId:root}]}).select("_id taskCodes questions redoOfResultPackageId redoReviewStatusAtRequest assignmentAttempt latestResultPackageId createdAt").sort({assignmentAttempt:1,createdAt:1}).lean();
  const codes=(mission.taskCodes||[]).slice().sort().join(",");
  const chain=relatives.filter(m=>(m.taskCodes||[]).slice().sort().join(",")===codes);
  const results=await ResultPackage.find({studentId:mission.studentId,subjectId:mission.subjectId,
    missionId:{$in:chain.map(m=>m._id)},missionType:"THEORY","evidence.manualTeacherResult":{$ne:true}})
    .select("_id missionId missionType createdAt meta.submitTime evidence.reviewStatus evidence.questions.scoredAt evidence.questions.teacherScorePercent evidence.questions.questionText evidence.questions.teacherFeedback evidence.questions.nextTime").sort({createdAt:1,_id:1}).lean();
  const requested=new Map(chain.filter(m=>m.redoOfResultPackageId).map(m=>[String(m.redoOfResultPackageId),m.redoReviewStatusAtRequest||"unknown"]));
  const history=results.map((r,i)=>{
    const marked=r.evidence?.reviewStatus==="scored";
    const revised=requested.has(String(r._id));
    const requestStatus=requested.get(String(r._id));
    const beforeMark=revised && (requestStatus==="pending_review" || (requestStatus==="unknown"&&!marked));
    const marks=(r.evidence?.questions||[]).map(q=>marked && typeof q.teacherScorePercent==="number"?q.teacherScorePercent:null);
    const scored=marks.filter(m=>m!==null);
    return {attemptNumber:i+1,kind:revised?(beforeMark?"unmarked_revision":"marked_revision"):(marked?"marked":"awaiting_mark"),
      recordedAt:r.meta?.submitTime||r.createdAt,...submissionDates(r),score:scored.length?Math.round(scored.reduce((a,b)=>a+b,0)/scored.length):null,marks};
  });
  const questions=(mission.questions||[]).map((q,index)=>{
    const scores=results.map(r=>r.evidence?.reviewStatus==="scored" && r.evidence?.questions?.[index]?.questionText===q.prompt ? r.evidence.questions[index].teacherScorePercent : null).filter(v=>typeof v==="number");
    return {questionIndex:index,prompt:String(q.prompt||""),firstScore:scores[0]??null,latestScore:scores.at(-1)??null,markedCount:scores.length,
      feedback:results.map(r=>r.evidence?.questions?.[index]).filter(row=>row?.questionText===q.prompt && String(row.teacherFeedback||row.nextTime||"").trim()).map(row=>String(row.teacherFeedback||row.nextTime))};
  });
  return {missionId:String(mission._id),format:"THEORY",recordedAttempts:results.length,
    submissionAttempts:results.length,retryAttempts:requested.size,
    unmarkedRevisions:history.filter(a=>a.kind==="unmarked_revision").length,
    awaitingMark:history.filter(a=>a.kind==="awaiting_mark").length,
    pendingRevision:chain.some(m=>m.redoOfResultPackageId&&!m.latestResultPackageId),
    questions,attemptHistory:history,historyScope:"teacher_marked_only"};
}

module.exports = { submissionDates, summarizeAttempts, getSummaryForAuthorizedMission,getEssaySummaryForAuthorizedMission,getTheorySummaryForAuthorizedMission };
