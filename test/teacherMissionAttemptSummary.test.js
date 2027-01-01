/**
 * WHAT: Teacher-only recorded attempt summary for objective missions.
 * WHY: A stopped attempt must count reached questions only; legacy total-only
 * results must not invent question positions, and teacher reads stay scoped.
 * HOW: Pure fixtures plus real teacher endpoint on a unique disposable local
 * replica database with repeated stopped/retry and completed attempts.
 */
const assert = require('node:assert/strict');
const test = require('node:test');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const { summarizeAttempts, submissionDates } = require('../src/services/missionAttemptSummary.service');
const studentService = require('../src/services/student.service');
const schoolService = require('../src/services/school.service');
const { runInSchool } = require('../src/utils/schoolScope');
const School = require('../src/models/School');
const User = require('../src/models/User');
const Subject = require('../src/models/Subject');
const Mission = require('../src/models/Mission');
const AuditLog = require('../src/models/AuditLog');
const ResultPackage = require('../src/models/ResultPackage');
const SessionLog = require('../src/models/SessionLog');
const app = require('../src/app');

const objectiveQuestions = size => Array.from({ length: size }, (_, i) => ({
  prompt: `Original fixture question ${i + 1}`, options: ['correct', 'wrong', 'other', 'extra'], correctIndex: 0,
}));

function retry(id, responses, total = 5) {
  return { _id: id, metadata: { totalQuestions: total, completedQuestions: responses.length, questionResponses: responses } };
}
const mark = (questionIndex, correct) => ({ questionIndex, correct });

test('submission and marking dates use actual saved evidence and leave unknown marking dates unknown',()=>{
 const submittedAt="2026-12-16T09:30:00.000Z",markedAt="2026-12-18T13:00:00.000Z";
 assert.deepEqual(submissionDates({missionType:"THEORY",meta:{submitTime:submittedAt},evidence:{reviewStatus:"pending_review"}}),{submittedAt,markedAt:null,markingStatus:"not_marked"});
 assert.deepEqual(submissionDates({missionType:"THEORY",meta:{submitTime:submittedAt},evidence:{reviewStatus:"scored",questions:[{scoredAt:markedAt}]}}),{submittedAt,markedAt,markingStatus:"teacher_marked"});
 assert.equal(submissionDates({missionType:"THEORY",meta:{submitTime:submittedAt},updatedAt:markedAt,evidence:{reviewStatus:"scored",questions:[{}]}}).markedAt,null);
 assert.equal(submissionDates({missionType:"ESSAY_BUILDER",meta:{submitTime:submittedAt},evidence:{teacherReviewStatus:"scored",teacherReview:{scoredAt:markedAt}}}).markedAt,markedAt);
 const summary=summarizeAttempts({_id:"test",questions:objectiveQuestions(5)},[{_id:"r",metadata:{submittedAt,completedQuestions:1,totalQuestions:5,questionResponses:[{questionIndex:0,correct:false,answeredAt:"2026-12-16T09:29:00Z"}]}}],[]);
 assert.equal(summary.attemptHistory[0].questionDates[0],"2026-12-16T09:29:00.000Z");
 assert.equal(summary.attemptHistory[0].submittedAt,null);
});
test('aggregate counts only actual marked positions; two identical retries remain separate records', () => {
  const mission = { _id: 'fixture', questions: objectiveQuestions(5) };
  const a = [mark(0, true), mark(1, false)];
  const result = summarizeAttempts(mission, [retry('one', a), retry('two', a), retry('three', [mark(0, false)])], []);
  assert.equal(result.recordedAttempts, 3);
  assert.equal(result.retryAttempts, 3);
  assert.equal(result.stoppedAttempts, 3);
  assert.equal(result.submissionAttempts, 0);
  assert.deepEqual(result.mostMissedQuestionIndexes, [1]);
  assert.deepEqual(result.questions.map(q => [q.attempted,q.correct,q.missed]), [[3,2,1],[2,0,2],[0,0,0],[0,0,0],[0,0,0]]);
  assert.equal(result.attemptsWithMissingQuestionEvidence, 0);
});

test('old total-only result, malformed marks and position changes stay partial; ties retained', () => {
  const mission = { _id: 'fixture', questions: objectiveQuestions(5), completedAt: new Date() };
  const retries = [retry('a', [mark(0,false)]), retry('b', [mark(0,true),mark(1,false)]), retry('c', [mark(0,true),mark(2,'false')], 8)];
  const submissions = [{_id:'legacy', evidence:{legacyBackfill:true,format:'QUESTIONS',questions:[{attempted:true,correctness:false}]}}, {_id:'manual',evidence:{manualTeacherResult:true}}];
  const r = summarizeAttempts(mission,retries,submissions);
  assert.equal(r.recordedAttempts,4);
  assert.equal(r.submissionAttempts,1);
  assert.equal(r.attemptsWithMissingQuestionEvidence,2);
  assert.equal(r.differentQuestionCounts,true);
  assert.deepEqual(r.mostMissedQuestionIndexes,[0,1]);
  assert.equal(r.questions.length,8);
  assert.equal(r.questions[2].attempted,0);
  const incomplete = summarizeAttempts(mission,[],[]);
  assert.equal(incomplete.recordedAttempts,0);
  assert.equal(incomplete.completionWithoutResult,true);
  assert.deepEqual(incomplete.mostMissedQuestionIndexes,[]);
});

const uri = process.env.FOCUS_TEST_MONGO_URI;
test('real teacher endpoint counts saved retries and final submission, keeps assignments and school boundaries, and does not mutate', {skip:!uri}, async () => {
  assert.match(uri,/^mongodb:\/\/(127\.0\.0\.1|localhost):\d+\//);
  const database = `teacher_attempt_summary_${process.pid}_${Date.now()}`;
  await mongoose.connect(uri,{dbName:database});
  let server;
  try {
    await schoolService.migrateCurrentSchool();
    const school = await schoolService.currentSchool();
    const fixture = await runInSchool(school._id, async () => {
      const student = await User.create({name:'Synthetic learner',email:'learner@example.invalid',role:'student',passwordHash:'fixture'});
      const unassigned = await User.create({name:'Synthetic other learner',email:'other@example.invalid',role:'student',passwordHash:'fixture'});
      const teacher = await User.create({name:'Synthetic teacher',email:'teacher@example.invalid',role:'teacher',passwordHash:'fixture',assignedStudents:[student._id],subjectSpecialty:'Business'});
      const wrongTeacher = await User.create({name:'Synthetic wrong subject teacher',email:'wrongteacher@example.invalid',role:'teacher',passwordHash:'fixture',assignedStudents:[student._id],subjectSpecialty:'English'});
      const subject = await Subject.create({name:'Business',icon:'business'});
      await Subject.create({name:'English',icon:'book'});
      const createMission = (learner=student, count=5, status='published') => Mission.create({ studentId:learner._id, subjectId:subject._id, createdBy:teacher._id,title:'Synthetic objective mission',taskCodes:['P1'],sessionType:'morning',status,availableOnDate:'2026-09-01',availableOnDay:'Tuesday',questions:objectiveQuestions(count)});
      const completed = await createMission();
      const unfinished = await createMission();
      const empty = await createMission();
      const draft = await createMission(student,5,'draft');
      const otherMission = await createMission(unassigned);
      const payload = (mission,indexes) => ({ studentId:String(student._id),subjectId:String(subject._id),sessionType:'morning',missionId:String(mission._id),requesterId:String(student._id),requesterRole:'student',completedQuestions:indexes.length,correctAnswers:0,resultEvidence:{questionResponses:indexes.map((selectedIndex,questionIndex)=>({questionIndex,selectedIndex}))} });
      assert.equal((await studentService.completeSession(payload(unfinished,[0,1]))).retryRequired,true);
      assert.equal((await studentService.completeSession(payload(completed,[0,1]))).retryRequired,true);
      assert.equal((await studentService.completeSession(payload(completed,[0,1]))).retryRequired,true);
      const success = await studentService.completeSession(payload(completed,[0,0,0,0,0]));
      assert.ok(success.resultPackageId);
      const theoryQuestions=[1,2].map(i=>({prompt:"Theory question "+i,answerMode:"short_answer",expectedAnswer:"Example",minWordCount:10}));
      const theory=await Mission.create({studentId:student._id,subjectId:subject._id,createdBy:teacher._id,title:"Theory original",sessionType:"morning",
        draftFormat:"THEORY",status:"published",taskCodes:["P1"],questions:theoryQuestions});
      const original=await ResultPackage.create({studentId:student._id,subjectId:subject._id,teacherId:teacher._id,missionId:theory._id,missionType:"THEORY",
        meta:{studentName:"Synthetic learner",studentId:String(student._id),missionTitle:"Original",submitTime:new Date(),score:{correct:0,total:0,percent:0}},
        evidence:{reviewStatus:"pending_review",questions:theoryQuestions.map(q=>({questionText:q.prompt,teacherScorePercent:null}))}});
      await Mission.updateOne({_id:theory._id},{$set:{latestResultPackageId:original._id}});
      const revised=await Mission.create({studentId:student._id,subjectId:subject._id,createdBy:teacher._id,title:"Theory revised",sessionType:"morning",
        draftFormat:"THEORY",status:"published",taskCodes:["P1"],questions:theoryQuestions,assignmentRootId:theory._id,assignmentAttempt:2,redoOfMissionId:theory._id,redoOfResultPackageId:original._id});
      const improved=await ResultPackage.create({studentId:student._id,subjectId:subject._id,teacherId:teacher._id,missionId:revised._id,missionType:"THEORY",
        meta:{studentName:"Synthetic learner",studentId:String(student._id),missionTitle:"Revised",submitTime:new Date(),score:{correct:80,total:100,percent:80}},
        evidence:{reviewStatus:"scored",questions:theoryQuestions.map(q=>({questionText:q.prompt,teacherScorePercent:80,scoredAt:"2026-12-18T13:00:00Z",teacherFeedback:"Improved detail"}))}});
      await Mission.updateOne({_id:revised._id},{$set:{latestResultPackageId:improved._id}});
      const essay=await Mission.create({studentId:student._id,subjectId:subject._id,createdBy:teacher._id,title:"Essay",sessionType:"morning",draftFormat:"ESSAY_BUILDER",
        status:"published",taskCodes:["P1"],questions:[],draftJson:{sentences:[{id:"s1",role:"Introduction",parts:[{type:"blank",blankId:"b1",correctOption:"A",options:{A:"Correct",B:"Wrong"}}]}]}});
      await AuditLog.create({studentId:student._id,actorId:student._id,type:"essay_choice_incorrect",message:"Incorrect choice",metadata:{missionId:String(essay._id),sentenceId:"s1",blankId:"b1"}});
      await ResultPackage.create({studentId:student._id,subjectId:subject._id,teacherId:teacher._id,missionId:essay._id,missionType:"ESSAY_BUILDER",
        meta:{studentName:"Synthetic learner",studentId:String(student._id),missionTitle:"Essay",submitTime:new Date()},
        evidence:{perSentence:[{sentenceId:"s1",blankSelections:[{blankId:"b1",isCorrect:true,chosenOptionLetter:"A"}]}]}});
      return {student,unassigned,teacher,wrongTeacher,completed,unfinished,empty,draft,otherMission,subject,theory,revised,essay};
    });
    const otherSchool = await School.create({name:'Isolated fixture school',active:true,xpTrackingStartedAt:new Date()});
    const crossTeacher = await runInSchool(otherSchool._id,async()=>User.create({name:'Cross teacher',email:'cross@example.invalid',role:'teacher',passwordHash:'fixture'}));
    // Insert a deliberately cross-scoped synthetic audit fixture via raw collection;
    // only the teacher's school records must count, despite matching metadata IDs.
    await AuditLog.collection.insertOne({schoolId:otherSchool._id,actorId:crossTeacher._id,studentId:fixture.student._id,type:'mission_retry_required',message:'synthetic isolation sentinel',metadata:{missionId:String(fixture.completed._id),subjectId:String(fixture.subject._id),completedQuestions:1,totalQuestions:5,questionResponses:[mark(0,false)]},createdAt:new Date(),updatedAt:new Date()});
    const before = await runInSchool(school._id,async()=>({audit:await AuditLog.countDocuments({}),results:await ResultPackage.countDocuments({}),sessions:await SessionLog.countDocuments({}),mission:await Mission.findById(fixture.completed._id).lean(),xp:(await User.findById(fixture.student._id)).xp}));
    server=app.listen(0,'127.0.0.1');await new Promise(resolve=>server.once('listening',resolve));
    const token=(user,role=user.role)=>jwt.sign({sub:String(user._id),role},process.env.JWT_SECRET||'development-secret');
    const request=async(user,student,mission,role)=>{
      const response=await fetch(`http://127.0.0.1:${server.address().port}/api/teacher/students/${student._id}/missions/${mission._id}/attempt-summary`,{headers:user?{Authorization:`Bearer ${token(user,role)}`}:{}});
      return {status:response.status,body:await response.json()};
    };
    const pending=await request(fixture.teacher,fixture.student,fixture.unfinished);
    assert.equal(pending.status,200,JSON.stringify(pending.body));
    assert.equal(pending.body.summary.recordedAttempts,1);
    assert.equal(pending.body.summary.submissionAttempts,0);
    assert.deepEqual(pending.body.summary.questions.map(q=>[q.attempted,q.missed]),[[1,0],[1,1],[0,0],[0,0],[0,0]]);
    const completed=await request(fixture.teacher,fixture.student,fixture.completed);
    assert.equal(completed.status,200,JSON.stringify(completed.body));
    const summary=completed.body.summary;
    assert.equal(summary.recordedAttempts,3);
    assert.equal(summary.retryAttempts,2);
    assert.equal(summary.stoppedAttempts,2);
    assert.equal(summary.submissionAttempts,1);
    assert.equal(summary.attemptsWithMissingQuestionEvidence,0);
    assert.deepEqual(summary.mostMissedQuestionIndexes,[1]);
    assert.deepEqual(summary.questions.map(q=>[q.attempted,q.correct,q.missed]),[[3,3,0],[3,1,2],[1,1,0],[1,1,0],[1,1,0]]);
    assert.equal(JSON.stringify(summary).includes('selectedIndex'),false);
    assert.equal(JSON.stringify(summary).includes('selectedAnswer'),false);
    assert.deepEqual(summary.attemptHistory[0].marks,["correct","incorrect","not_reached","not_reached","not_reached"]);
    assert.equal(summary.questions[1].firstReachedCorrect,false);
    assert.equal(summary.questions[2].firstRunCorrect,null);
    assert.equal(summary.questions[2].notReached,2);
    const theoryAnalytics=await request(fixture.teacher,fixture.student,fixture.revised);
    assert.equal(theoryAnalytics.status,200,JSON.stringify(theoryAnalytics.body));
    assert.equal(theoryAnalytics.body.summary.unmarkedRevisions,1);
    assert.deepEqual(theoryAnalytics.body.summary.attemptHistory.map(a=>[a.kind,a.score]),[["unmarked_revision",null],["marked",80]]);
    assert.equal(theoryAnalytics.body.summary.questions[0].firstScore,80);
    assert.equal(theoryAnalytics.body.summary.attemptHistory[0].markedAt,null);assert.equal(theoryAnalytics.body.summary.attemptHistory[1].markedAt,"2026-12-18T13:00:00.000Z");
    const essayAnalytics=await request(fixture.teacher,fixture.student,fixture.essay);
    assert.equal(essayAnalytics.status,200,JSON.stringify(essayAnalytics.body));
    assert.equal(essayAnalytics.body.summary.questions[0].missed,1);
    assert.equal(essayAnalytics.body.summary.questions[0].completed,true);
    const empty=await request(fixture.teacher,fixture.student,fixture.empty);assert.equal(empty.status,200);assert.equal(empty.body.summary.recordedAttempts,0);assert.deepEqual(empty.body.summary.mostMissedQuestionIndexes,[]);
    assert.equal((await request(fixture.teacher,fixture.student,fixture.draft)).status,404);
    assert.equal((await request(fixture.teacher,fixture.unassigned,fixture.otherMission)).status,403);
    assert.equal((await request(fixture.teacher,fixture.student,fixture.otherMission)).status,404);
    assert.equal((await request(fixture.wrongTeacher,fixture.student,fixture.completed)).status,404);
    assert.equal((await request(fixture.student,fixture.student,fixture.completed,'teacher')).status,403);
    assert.equal((await request(crossTeacher,fixture.student,fixture.completed)).status,403);
    assert.equal((await request(null,fixture.student,fixture.completed)).status,401);
    const after = await runInSchool(school._id,async()=>({audit:await AuditLog.countDocuments({}),results:await ResultPackage.countDocuments({}),sessions:await SessionLog.countDocuments({}),mission:await Mission.findById(fixture.completed._id).lean(),xp:(await User.findById(fixture.student._id)).xp}));
    assert.deepEqual(after,before);
  } finally {
    if(server) await new Promise(resolve=>server.close(resolve));
    // Dedicated temporary database only; never use or drop the replica's defaults.
    assert.equal(mongoose.connection.name,database);
    await mongoose.connection.dropDatabase();await mongoose.disconnect();
  }
});
