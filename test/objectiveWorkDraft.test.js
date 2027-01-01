/**
 * WHAT: Objective autosave and retry-key idempotency end-to-end tests.
 * WHY: A dropped connection must not lose picked answers, revive retired
 * retries, duplicate audits or reopen completed evidence.
 * HOW: Real authenticated HTTP on a uniquely named disposable local MongoDB
 * replica database; synthetic owner, another learner, and teacher only.
 */
const assert=require('node:assert/strict');const test=require('node:test');
const mongoose=require('mongoose');const jwt=require('jsonwebtoken');
const {runInSchool}=require('../src/utils/schoolScope');
const schoolService=require('../src/services/school.service');
const User=require('../src/models/User');const Subject=require('../src/models/Subject');const Mission=require('../src/models/Mission');
const AuditLog=require('../src/models/AuditLog');const SessionLog=require('../src/models/SessionLog');const ResultPackage=require('../src/models/ResultPackage');const MissionWorkDraft=require('../src/models/MissionWorkDraft');
const {normalizeObjectiveAttempt}=require('../src/services/missionWorkDraft.service');const app=require('../src/app');
const questions=n=>Array.from({length:n},(_,i)=>({prompt:`Synthetic question ${i+1}`,options:['A','B','C','D'],correctIndex:0}));
const responses=indexes=>indexes.map((selectedIndex,questionIndex)=>({questionIndex,selectedIndex}));
const objective=(attemptId,indexes,currentQuestionIndex=Math.max(0,indexes.length-1))=>({objectiveAttempt:{attemptId,responses:responses(indexes),currentQuestionIndex}});

test('objective snapshots validate exact positions, sequential learning mistakes and current index',()=>{
  const m={questions:questions(5)};
  assert.deepEqual(normalizeObjectiveAttempt(objective('valid-1',[0,1],1).objectiveAttempt,m),objective('valid-1',[0,1],1).objectiveAttempt);
  for(const invalid of [objective('invalid key',[],0),objective('a',[0,1,0],2),objective('a',[4],0),objective('a',[],1),objective('a',[0],5),{objectiveAttempt:{attemptId:'a',responses:[{questionIndex:2,selectedIndex:0}],currentQuestionIndex:0}},{objectiveAttempt:{attemptId:'a',responses:[{questionIndex:0,selectedIndex:0},{questionIndex:0,selectedIndex:0}],currentQuestionIndex:1}}]){
    assert.throws(()=>normalizeObjectiveAttempt(invalid.objectiveAttempt,m));
  }
  assert.doesNotThrow(()=>normalizeObjectiveAttempt(objective('assessment-A',[1,1,1],2).objectiveAttempt,{questions:questions(10)}));
});
const uri=process.env.FOCUS_TEST_MONGO_URI;
test('objective answer autosave, concurrent retry idempotency, restored progress, and completion lock on real routes',{skip:!uri},async()=>{
  assert.match(uri,/^mongodb:\/\/(127\.0\.0\.1|localhost):\d+\//);
  const db=`objective_draft_${process.pid}_${Date.now()}`;await mongoose.connect(uri,{dbName:db});let server;
  try{
    await schoolService.migrateCurrentSchool();const school=await schoolService.currentSchool();
    const f=await runInSchool(school._id,async()=>{
      const student=await User.create({name:'Synthetic student',email:'draft@example.invalid',role:'student',passwordHash:'fixture'});
      const other=await User.create({name:'Other synthetic student',email:'other@example.invalid',role:'student',passwordHash:'fixture'});
      const teacher=await User.create({name:'Synthetic teacher',email:'teacher@example.invalid',role:'teacher',passwordHash:'fixture'});
      const subject=await Subject.create({name:'Business',icon:'business'});
      const mission=(n,status='published',assigned=student)=>Mission.create({studentId:assigned._id,subjectId:subject._id,createdBy:teacher._id,title:`Synthetic Q${n}`,taskCodes:['P1'],sessionType:'morning',status,availableOnDate:'2026-09-01',availableOnDay:'Tuesday',questions:questions(n)});
      return {student,other,teacher,subject,q5:await mission(5),q8:await mission(8),q10:await mission(10),assessmentEditable:await mission(10),noDraft:await mission(5),raceDraft:await mission(5),raceFinal:await mission(5),draft:await mission(5,'draft'),otherMission:await mission(5,'published',other)};
    });
    server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));const base=`http://127.0.0.1:${server.address().port}/api/student`;
    const auth=user=>jwt.sign({sub:String(user._id),role:user.role},process.env.JWT_SECRET||'development-secret');
    async function request(path,method='GET',body,user=f.student){const r=await fetch(base+path,{method,headers:{Authorization:`Bearer ${auth(user)}`,'Content-Type':'application/json'},...(body?{body:JSON.stringify(body)}:{})});return {status:r.status,body:await r.json()};}
    const path=mission=>`/missions/${mission._id}/work-draft`;
    const submit=(mission,attemptId,indexes)=>request('/session/complete','POST',{studentId:String(f.student._id),subjectId:String(f.subject._id),sessionType:'morning',missionId:String(mission._id),completedQuestions:indexes.length,correctAnswers:60,resultEvidence:{questionResponses:responses(indexes),...(attemptId?{clientAttemptId:attemptId}:{})}});
    const state=()=>runInSchool(school._id,async()=>({xp:(await User.findById(f.student._id)).xp,audit:await AuditLog.countDocuments({type:'mission_retry_required'}),results:await ResultPackage.countDocuments({}),sessions:await SessionLog.countDocuments({}),mission:await Mission.findById(f.q5._id).lean()}));
    const before=await state();
    let r=await request(path(f.q5));assert.equal(r.status,200,JSON.stringify(r.body));assert.equal(r.body.workDraft.objectiveAttempt,null);
    r=await request(path(f.q5),'PUT',objective('first',[],0));assert.equal(r.status,200,JSON.stringify(r.body));
    r=await request(path(f.q5),'PUT',objective('first',[0],0));assert.equal(r.status,200,JSON.stringify(r.body));assert.deepEqual(r.body.workDraft.objectiveAttempt,objective('first',[0],0).objectiveAttempt);
    const firstSavedAt=await runInSchool(school._id,async()=> (await MissionWorkDraft.findOne({missionId:f.q5._id}).lean()).objectiveAttempt.responses[0].answeredAt);assert.ok(firstSavedAt instanceof Date);
    r=await request(path(f.q5),'PUT',objective('first',[0,1],1));assert.equal(r.status,200,JSON.stringify(r.body));
    let restored=await request(path(f.q5));assert.deepEqual(restored.body.workDraft.objectiveAttempt,objective('first',[0,1],1).objectiveAttempt);
    const stale=await request(path(f.q5),'PUT',objective('first',[0],0));assert.equal(stale.status,200);assert.deepEqual(stale.body.workDraft.objectiveAttempt,restored.body.workDraft.objectiveAttempt);
    assert.equal((await request(path(f.q5),'PUT',objective('first',[1],0))).status,409);
    assert.equal((await request(path(f.q5),'PUT',objective('first',[0,1,0],2))).status,400);
    assert.equal((await request(path(f.q5),'PUT',objective('different',[],0))).status,409);
    assert.equal((await request(path(f.q5),'PUT',objective('first',[0,4],1))).status,400);
    assert.equal((await request(path(f.otherMission),'PUT',objective('other',[],0))).status,404);
    assert.equal((await request(path(f.draft),'PUT',objective('draft',[],0))).status,404);
    assert.equal((await request(path(f.q5),'GET',null,f.other)).status,404);
    assert.equal((await request(path(f.q5),'GET',null,f.teacher)).status,403);
    assert.deepEqual(await state(),before,'autosave must not create an audit/result/log/XP or mutate mission');
    const parallel=await Promise.all([submit(f.q5,'first',[0,1]),submit(f.q5,'first',[0,1]),submit(f.q5,'first',[0,1])]);
    for(const reply of parallel){assert.equal(reply.status,201,JSON.stringify(reply.body));assert.equal(reply.body.retryRequired,true);assert.equal(reply.body.attemptId,parallel[0].body.attemptId)}
    assert.equal((await state()).audit,1);
    const firstAudit=await runInSchool(school._id,async()=>AuditLog.findOne({"metadata.clientAttemptId":"first"}).lean());
    assert.equal(new Date(firstAudit.metadata.questionResponses[0].answeredAt).getTime(),firstSavedAt.getTime());assert.ok(firstAudit.metadata.questionResponses[1].answeredAt);
    assert.equal((await state()).xp,before.xp);
    assert.equal((await state()).results,before.results);
    const retired=await request(path(f.q5));assert.equal(retired.body.workDraft.objectiveAttempt,null);
    assert.equal((await request(path(f.q5),'PUT',objective('first',[0,1],1))).status,409);
    assert.equal((await submit(f.q5,'first',[0,0,0,0,0])).status,409);
    r=await request(path(f.q5),'PUT',objective('second',[],0));assert.equal(r.status,200,JSON.stringify(r.body));
    r=await request(path(f.q5),'PUT',objective('second',[0,1],1));assert.equal(r.status,200);
    const replay=await submit(f.q5,'first',[0,1]);assert.equal(replay.status,201);assert.equal(replay.body.attemptId,parallel[0].body.attemptId);
    restored=await request(path(f.q5));assert.equal(restored.body.workDraft.objectiveAttempt.attemptId,'second');
    const second=await submit(f.q5,'second',[0,1]);assert.equal(second.status,201);assert.notEqual(second.body.attemptId,replay.body.attemptId);assert.equal((await state()).audit,2);
    assert.equal((await request(path(f.q5))).body.workDraft.objectiveAttempt,null);
    r=await request(path(f.q5),'PUT',objective('third',[0,0,0,0,0],5));assert.equal(r.status,200,JSON.stringify(r.body));
    const final=await submit(f.q5,'third',[0,0,0,0,0]);assert.equal(final.status,201,JSON.stringify(final.body));assert.ok(final.body.resultPackageId);
    const finalResult=await runInSchool(school._id,async()=>ResultPackage.findById(final.body.resultPackageId).lean());assert.equal(finalResult.evidence.questions.filter(q=>q.answeredAt).length,5);
    const finished=await request(path(f.q5));assert.equal(finished.body.workDraft.status,'submitted');assert.equal(finished.body.workDraft.objectiveAttempt.attemptId,'third');assert.equal((await request(path(f.q5),'PUT',objective('third',[0,0,0,0,0],5))).status,409);
    const oldReplay=await submit(f.q5,'first',[0,1]);assert.equal(oldReplay.status,201,JSON.stringify(oldReplay.body));assert.equal(oldReplay.body.attemptId,replay.body.attemptId);
    const completedState=await state();assert.equal(completedState.audit,2);assert.equal(completedState.results,1);assert.equal(completedState.sessions,1);assert.ok(completedState.mission.completedAt);assert.ok(completedState.xp>=before.xp);
    // Q8 stops immediately; Q10 saves even failed chosen answers until full assessment.
    r=await request(path(f.q8),'PUT',objective('q8a',[0,0,1],2));assert.equal(r.status,200,JSON.stringify(r.body));assert.equal((await request(path(f.q8),'PUT',objective('q8a',[0,0,1,0],3))).status,400);
    r=await request(path(f.q10),'PUT',objective('q10a',[1,1,1,0],3));assert.equal(r.status,200,JSON.stringify(r.body));
    r=await request(path(f.q10),'PUT',objective('q10a',[1,1,1,0,0,0,1,1,0,0],10));assert.equal(r.status,200);
    const assessment=await submit(f.q10,'q10a',[1,1,1,0,0,0,1,1,0,0]);assert.equal(assessment.status,201,JSON.stringify(assessment.body));assert.equal(assessment.body.retryRequired,true);assert.equal(assessment.body.correctAnswers,5);
    // New assessment revisions allow replacing choices without weakening Q5/Q8.
    const editable=(rev,answers,index)=>({objectiveAttempt:{...objective('edit-assessment',answers,index).objectiveAttempt,revision:rev}});
    const firstEdit=await request(path(f.assessmentEditable),'PUT',editable(1,[1],0));assert.equal(firstEdit.status,200,JSON.stringify(firstEdit.body));
    const secondEdit=await request(path(f.assessmentEditable),'PUT',editable(2,[0,1],1));assert.equal(secondEdit.status,200,JSON.stringify(secondEdit.body));
    const revisit=await request(path(f.assessmentEditable),'PUT',editable(3,[0,0],0));assert.equal(revisit.status,200,JSON.stringify(revisit.body));
    assert.equal((await request(path(f.assessmentEditable),'PUT',editable(2,[0,1],1))).status,409);
    assert.equal((await request(path(f.assessmentEditable),'PUT',editable(3,[0,0],0))).status,200);
    assert.equal((await request(path(f.assessmentEditable),'PUT',editable(4,[0],0))).status,409);
    const updated=await request(path(f.assessmentEditable));assert.equal(updated.body.workDraft.objectiveAttempt.revision,3);assert.deepEqual(updated.body.workDraft.objectiveAttempt.responses,responses([0,0]));
    const finalChoices=[0,0,0,0,0,0,0,1,1,1];
    const savedFinal=await request(path(f.assessmentEditable),'PUT',editable(4,finalChoices,9));assert.equal(savedFinal.status,200,JSON.stringify(savedFinal.body));
    assert.equal((await submit(f.assessmentEditable,'edit-assessment',[1,0,0,0,0,0,0,1,1,1])).status,409);
    const finalEdited=await submit(f.assessmentEditable,'edit-assessment',finalChoices);assert.equal(finalEdited.status,201,JSON.stringify(finalEdited.body));assert.ok(finalEdited.body.resultPackageId);assert.equal(await runInSchool(school._id, async()=> (await Mission.findById(f.assessmentEditable._id).lean()).latestScoreCorrect),7);
    assert.equal((await request(path(f.assessmentEditable),'PUT',editable(5,[0,0,0,0,0,0,0,0,1,1],7))).status,409);
    const legacyA=await submit(f.q8,null,[0,0,1]);const legacyB=await submit(f.q8,null,[0,0,1]);assert.equal(legacyA.status,201);assert.equal(legacyB.status,201);assert.notEqual(legacyA.body.attemptId,legacyB.body.attemptId);
    // A valid stopped attempt must persist if the first autosave failed or
    // never reached the server. Even concurrent lost-response replay is one audit.
    const withoutDraft=await Promise.all([submit(f.noDraft,'no-draft',[1]),submit(f.noDraft,'no-draft',[1])]);
    for(const reply of withoutDraft){assert.equal(reply.status,201,JSON.stringify(reply.body));assert.equal(reply.body.retryRequired,true);assert.equal(reply.body.attemptId,withoutDraft[0].body.attemptId)}
    assert.equal((await request(path(f.noDraft))).body.workDraft.objectiveAttempt,null);
    assert.equal((await request(path(f.noDraft),'PUT',objective('no-draft',[1],0))).status,409);
    assert.equal((await request(path(f.noDraft),'PUT',objective('new-no-draft',[],0))).status,200);
    // If first autosave and stopped retry race, either the save precedes the
    // acknowledgement or receives 409; retired work cannot reappear afterwards.
    const race=await Promise.all([request(path(f.raceDraft),'PUT',objective('race',[1],0)),submit(f.raceDraft,'race',[1])]);
    assert.ok([200,409].includes(race[0].status),JSON.stringify(race[0].body));assert.equal(race[1].status,201,JSON.stringify(race[1].body));
    assert.equal((await request(path(f.raceDraft))).body.workDraft.objectiveAttempt,null);
    const finalRace=await Promise.all([request(path(f.raceFinal),'PUT',objective('final-race',[0],0)),submit(f.raceFinal,'final-race',[0,0,0,0,0])]);
    assert.ok([200,409].includes(finalRace[0].status));assert.equal(finalRace[1].status,201,JSON.stringify(finalRace[1].body));
    assert.equal((await request(path(f.raceFinal))).body.workDraft.status,'submitted');
    await runInSchool(school._id,async()=>{assert.equal(await MissionWorkDraft.countDocuments({studentId:f.student._id,missionId:f.q5._id}),1);assert.equal(await AuditLog.countDocuments({'metadata.clientAttemptId':'first'}),1);});
  }finally{if(server)await new Promise(r=>server.close(r));assert.equal(mongoose.connection.name,db);await mongoose.connection.dropDatabase();await mongoose.disconnect();}
});
