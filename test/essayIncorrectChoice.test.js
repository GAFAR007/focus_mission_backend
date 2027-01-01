const assert=require('node:assert/strict');
const test=require('node:test');
const mongoose=require('mongoose');
const {runInSchool}=require('../src/utils/schoolScope');
const School=require('../src/models/School');
const User=require('../src/models/User');
const Subject=require('../src/models/Subject');
const Mission=require('../src/models/Mission');
const AuditLog=require('../src/models/AuditLog');
const ResultPackage=require('../src/models/ResultPackage');
const {saveMissionWorkDraft,getMissionWorkDraft}=require('../src/services/missionWorkDraft.service');
const uri=process.env.FOCUS_TEST_MONGO_URI;
test('wrong essay selections are immutable, idempotent, scoped to the learner and preserve earlier correct sentences',{skip:!uri},async()=>{
  assert.match(uri,/^mongodb:\/\/(127\.0\.0\.1|localhost):\d+\//);
  const db='essay_incorrect_'+process.pid+'_'+Date.now();
  await mongoose.connect(uri,{dbName:db});
  try{
    const school=await School.create({name:'Synthetic essay school',xpTrackingStartedAt:new Date()});
    await runInSchool(school._id,async()=>{
      const student=await User.create({name:'Student',email:'student@example.invalid',role:'student',passwordHash:'fixture'});
      const other=await User.create({name:'Other',email:'other@example.invalid',role:'student',passwordHash:'fixture'});
      const teacher=await User.create({name:'Teacher',email:'teacher@example.invalid',role:'teacher',passwordHash:'fixture'});
      const subject=await Subject.create({name:'Mathematics',icon:'math'});
      const sentences=[1,2].map(i=>({id:'s'+i,parts:[{type:'text',value:'Example '},{type:'blank',blankId:'b'+i,options:{A:'correct',B:'incorrect',C:'also incorrect'},correctOption:'A'}]}));
      const mission=await Mission.create({studentId:student._id,subjectId:subject._id,createdBy:teacher._id,title:'Essay',sessionType:'morning',availableOnDate:'2026-09-01',draftFormat:'ESSAY_BUILDER',questions:[],taskCodes:['P1'],status:'published',draftJson:{sentences}});
      const selectedAnswers=[{sentenceId:'s1',blankId:'b1',selectedOption:'A'}];
      const save=(id,option='B',owner=student)=>saveMissionWorkDraft({studentId:owner._id,missionId:mission._id,payload:{essayBuilder:{selectedAnswers,currentSentenceIndex:1,finalEssayText:'',incorrectAttempt:{attemptId:id,sentenceId:'s2',blankId:'b2',selectedOption:option}}}});
      const a=await save('retry-one'); assert.deepEqual(a.essayBuilder.selectedAnswers,selectedAnswers);
      await save('retry-one'); assert.equal(await AuditLog.countDocuments({type:'essay_choice_incorrect'}),1);
      await save('retry-two','C'); assert.equal(await AuditLog.countDocuments({type:'essay_choice_incorrect'}),2);
      await assert.rejects(save('retry-one','C'),{statusCode:409});
      await assert.rejects(save('correct','A'),{statusCode:400});
      await assert.rejects(save('other','B',other),{statusCode:404});
      assert.equal(await AuditLog.countDocuments({type:'essay_choice_incorrect'}),2);
      const events=await AuditLog.find({type:'essay_choice_incorrect'}).lean();
      assert.ok(events.every(a=>a.metadata.sentenceId==='s2'&&a.metadata.blankId==='b2'&&a.metadata.sentenceIndex===1));
      const restored=await getMissionWorkDraft({studentId:student._id,missionId:mission._id}); assert.deepEqual(restored.essayBuilder.selectedAnswers,selectedAnswers);
      assert.equal(await ResultPackage.countDocuments({}),0);
      assert.equal((await User.findById(student._id)).xp,student.xp);
    });
  }finally{assert.equal(mongoose.connection.name,db);await mongoose.connection.dropDatabase();await mongoose.disconnect();}
});
