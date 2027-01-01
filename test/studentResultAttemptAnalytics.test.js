const assert=require('node:assert/strict');
const test=require('node:test');
const mongoose=require('mongoose');
const {objectiveAnalytics,paperAnalytics,essayAnalytics,studentResultAttemptAnalytics}=require('../src/services/studentResultAttemptAnalytics.service');
const {runInSchool}=require('../src/utils/schoolScope');
const schoolService=require('../src/services/school.service');
const User=require('../src/models/User');
const Subject=require('../src/models/Subject');
const Mission=require('../src/models/Mission');
const AuditLog=require('../src/models/AuditLog');
const ResultPackage=require('../src/models/ResultPackage');
const studentService=require('../src/services/student.service');
const uri=process.env.FOCUS_TEST_MONGO_URI;
const questions=Array.from({length:5},(_,i)=>({questionText:'Fictional question '+(i+1),attempted:true,correctness:true}));
const result={_id:'submission',missionId:'mission',evidence:{format:'QUESTIONS',questions,questionsAnsweredCount:5}};
const retry={_id:'retry',createdAt:new Date('2027-01-01T11:00:00Z'),metadata:{completedQuestions:3,totalQuestions:5,questionResponses:[{questionIndex:0,correct:true},{questionIndex:1,correct:true},{questionIndex:2,correct:false}]}};
test('objective retry counts do not treat not-reached questions as wrong and preserve recorded repeats',()=>{
  const stats=objectiveAnalytics(result,[retry,retry],[result]);
  assert.equal(stats.recordedAttempts,2);
  assert.equal(stats.questions[0].retries,1);
  assert.equal(stats.questions[0].incorrect,0);
  assert.equal(stats.questions[2].retries,1);
  assert.equal(stats.questions[2].incorrect,1);
  assert.equal(stats.questions[3].retries,0);
  assert.equal(stats.questions[3].incorrect,0);
  assert.equal(objectiveAnalytics({...result,evidence:{...result.evidence,legacyBackfill:true}},[],[result]).available,false);
});
test('paper practice selection retries and untracked questions remain distinguishable; Formal has no practice stats',()=>{
  const stats=paperAnalytics({evidence:{paperMode:'practice',questions:[{itemType:'OBJECTIVE',practiceAttempts:[{correct:false},{correct:false},{correct:true}]},{itemType:'THEORY'},{itemType:'OBJECTIVE',practiceAttempts:[]}]}});
  assert.deepEqual(stats.questions.map(q=>[q.index,q.retries,q.incorrect]),[[0,2,2],[2,null,null]]);
  assert.equal(stats.partial,true);
  assert.deepEqual(paperAnalytics({evidence:{paperMode:'formal',questions:[]}}).questions,[]);
});
test('essay retries count distinct recorded incorrect choices by real sentence and blank ID',()=>{
  const stats=essayAnalytics({evidence:{perSentence:[{sentenceId:'s1',blankSelections:[{blankId:'b1'}]},{sentenceId:'s2',blankSelections:[{blankId:'b2'}]}]}},[
    {_id:'1',metadata:{sentenceId:'s1',blankId:'b1'}},{_id:'1',metadata:{sentenceId:'s1',blankId:'b1'}},{_id:'2',metadata:{sentenceId:'s1',blankId:'b1'}},{_id:'3',metadata:{sentenceId:'s1',blankId:'wrong'}},
  ]);
  assert.deepEqual(stats.questions.map(q=>q.retries),[2,0]);
});
test('student report analytics isolate the owner, selected result, and cutoff in real database', {skip:!uri}, async()=>{
  assert.match(uri,/^mongodb:\/\/(127\.0\.0\.1|localhost):\d+\//);
  await mongoose.connect(uri,{dbName:'focus_student_attempts_'+process.pid+'_'+Date.now()});
  try {
    await schoolService.migrateCurrentSchool();
    const school=await schoolService.currentSchool();
    await runInSchool(school._id,async()=>{
      const student=await User.create({name:'Fictional student',email:'one@example.invalid',role:'student',passwordHash:'fixture'});
      const other=await User.create({name:'Other fictional student',email:'two@example.invalid',role:'student',passwordHash:'fixture'});
      const teacher=await User.create({name:'Fictional teacher',email:'teacher@example.invalid',role:'teacher',passwordHash:'fixture'});
      const subject=await Subject.create({name:'Business',icon:'book'});
      const mission=await Mission.create({studentId:student._id,subjectId:subject._id,createdBy:teacher._id,title:'Q5',taskCodes:['P1'],sessionType:'morning',status:'published',availableOnDate:'2027-01-01',availableOnDay:'Friday',questions:questions.map((q,i)=>({id:'q'+i,prompt:q.questionText,options:['A','B','C','D'],correctIndex:0}))});
      const meta={...retry.metadata,missionId:String(mission._id),subjectId:String(subject._id)};
      await AuditLog.create({studentId:student._id,actorId:student._id,type:'mission_retry_required',message:'Fictional retry',metadata:{...meta,clientAttemptId:'test-1'},createdAt:new Date('2027-01-01T10:00:00Z')});
      const saved=await ResultPackage.create({studentId:student._id,teacherId:teacher._id,missionId:mission._id,subjectId:subject._id,missionType:'QUESTIONS',meta:{studentName:student.name,studentId:String(student._id),missionTitle:'Q5',subject:'Business',submitTime:new Date('2027-01-01T11:00:00Z'),score:{correct:5,total:5,percent:100}},evidence:result.evidence,createdAt:new Date('2027-01-01T11:00:00Z')});
      await AuditLog.create({studentId:other._id,actorId:other._id,type:'mission_retry_required',message:'Other learner',metadata:{...meta,clientAttemptId:'test-2'},createdAt:new Date('2027-01-01T10:00:00Z')});
      await AuditLog.create({studentId:student._id,actorId:student._id,type:'mission_retry_required',message:'Later retry',metadata:{...meta,clientAttemptId:'test-3'},createdAt:new Date('2027-01-01T12:00:00Z')});
      const aggregate=await studentResultAttemptAnalytics(saved.toObject());
      assert.equal(aggregate.recordedAttempts,2);
      assert.equal(aggregate.questions[2].incorrect,1);
      assert.equal(aggregate.questions[3].incorrect,0);
      const report=await studentService.getStudentResultReport({requesterId:String(student._id),resultPackageId:String(saved._id)});
      assert.equal(report.evidence.studentAttemptAnalytics.recordedAttempts,2);
      assert.equal((await ResultPackage.findById(saved._id)).evidence.studentAttemptAnalytics,undefined);
      await assert.rejects(studentService.getStudentResultReport({requesterId:String(other._id),resultPackageId:String(saved._id)}));
    });
  } finally {await mongoose.connection.dropDatabase();await mongoose.disconnect();}
});
