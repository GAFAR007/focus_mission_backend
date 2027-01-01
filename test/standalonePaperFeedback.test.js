/**
 * WHAT: Checks immediate objective feedback for Test and Exam sittings.
 * WHY: Learners need accurate feedback without exposing keys or auto-marking theory.
 * HOW: Save wrong/right answers, reopen and heartbeat isolated student attempts.
 */
const test=require('node:test'),assert=require('node:assert/strict'),mongoose=require('mongoose');
const {runInSchool}=require('../src/utils/schoolScope');
const Paper=require('../src/models/StandalonePaper');
const User=require('../src/models/User');
const Subject=require('../src/models/Subject');
const player=require('../src/services/standalonePaperSession.service');
const uri=process.env.FOCUS_TEST_MONGO_URI;
test('Test and Exam return saved-choice correctness while theory stays unmarked', {skip:!uri},async()=>{
 assert.match(uri,/^mongodb:\/\/(127\.0\.0\.1|localhost):\d+\//);
 await mongoose.connect(uri,{dbName:`paper_feedback_${Date.now()}`});
 try {await runInSchool(new mongoose.Types.ObjectId(),async()=>{
 const student=await User.create({name:'Learner',email:'learner@fixture.invalid',role:'student',passwordHash:'fixture'});
 const teacher=await User.create({name:'Teacher',email:'teacher@fixture.invalid',role:'teacher',passwordHash:'fixture'});
 const subject=await Subject.create({name:'Business',icon:'business'});
 for(const paperKind of ['TEST','EXAM']){
 const paper=await Paper.create({teacherId:teacher._id,studentId:student._id,subjectId:subject._id,paperKind,sessionType:'morning',title:paperKind,status:'published',targetDate:'2020-01-01',recoveryDate:'2020-01-01',durationMinutes:30,items:[{itemType:'OBJECTIVE',prompt:'Choose',options:['Alpha','Beta','Gamma','Delta'],correctIndex:2},{itemType:'THEORY',prompt:'Explain',expectedAnswer:'Teacher marking only',minWordCount:12}]});
 const access={studentId:String(student._id),requesterId:String(student._id),paperId:String(paper._id)};
 const start=await player.startStandalonePaperSession(access);
 assert.equal(start.session.responses[0].isCorrect,null);
 assert.equal(start.paper.items[0].correctIndex,undefined);
 const sitting={...access,sessionId:start.session.id};
 let result=await player.saveStandalonePaperSessionProgress({...sitting,payload:{itemIndex:0,selectedOptionIndex:1,isCorrect:true}});
 assert.equal(result.session.responses[0].isCorrect,false);
 assert.equal((await player.recordStandalonePaperHeartbeat(sitting)).session.responses[0].isCorrect,false);
 assert.equal((await player.startStandalonePaperSession(access)).session.responses[0].isCorrect,false);
 result=await player.saveStandalonePaperSessionProgress({...sitting,payload:{itemIndex:0,selectedOptionIndex:2}});
 assert.equal(result.session.responses[0].isCorrect,true);
 assert.equal((await player.getStandalonePaperSessionForStudent(sitting)).session.responses[0].isCorrect,true);
 result=await player.saveStandalonePaperSessionProgress({...sitting,payload:{itemIndex:1,textAnswer:'A learner response waiting for the teacher to mark it.'}});
 assert.equal(result.session.responses[1].isCorrect,null);
 assert.equal(result.session.responses[1].teacherScorePercent,null);
 result=await player.saveStandalonePaperSessionProgress({...sitting,payload:{itemIndex:0,selectedOptionIndex:-1}});
 assert.equal(result.session.responses[0].isCorrect,null);
 assert.equal(result.paper.items[1].expectedAnswer,undefined);
 await assert.rejects(player.getStandalonePaperSessionForStudent({...sitting,requesterId:String(teacher._id)}),/own/);
 const submitted=await player.submitStandalonePaperSession(sitting);
 const Result=require('../src/models/ResultPackage');
 const pending=await Result.findById(submitted.resultPackageId).lean();
 assert.equal(pending.evidence.markedAt,null);
 await player.scoreStandalonePaperSession({teacherId:String(teacher._id),sessionId:sitting.sessionId,payload:{reviews:[{itemIndex:1,scorePercent:80,feedback:"Good"}]}});
 const marked=await Result.findById(submitted.resultPackageId).lean();
 assert.ok(marked.evidence.markedAt);assert.equal(marked.evidence.reviewStatus,"scored");

 }
 });}finally{await mongoose.connection.dropDatabase();await mongoose.disconnect();}
});


test('formal locks saved choices, only flags permit return, and practice keeps stable shuffled evidence', {skip:!uri}, async()=>{
 await mongoose.connect(uri,{dbName:`paper_modes_${Date.now()}`});
 try {await runInSchool(new mongoose.Types.ObjectId(),async()=>{
  const student=await User.create({name:'Learner',email:'learner@mode.invalid',role:'student',passwordHash:'fixture'});
  const teacher=await User.create({name:'Teacher',email:'teacher@mode.invalid',role:'teacher',passwordHash:'fixture'});
  const subject=await Subject.create({name:'Business',icon:'business'});
  const items=Array.from({length:3},(_,i)=>({itemType:'OBJECTIVE',prompt:'Question '+i,options:['Alpha','Beta','Gamma','Delta'],correctIndex:2}));
  const create=mode=>Paper.create({teacherId:teacher._id,studentId:student._id,subjectId:subject._id,paperKind:'TEST',paperMode:mode,
    shuffleQuestions:mode==='practice',shuffleOptions:mode==='practice',sessionType:'morning',title:mode,status:'published',targetDate:'2020-01-01',recoveryDate:'2020-01-01',durationMinutes:30,items});
  for(const mode of ['formal','practice']){
    const paper=await create(mode);
    const access={studentId:String(student._id),requesterId:String(student._id),paperId:String(paper._id)};
    const start=await player.startStandalonePaperSession(access);
    assert.equal(start.paper.paperMode,mode);
    const sitting={...access,sessionId:start.session.id};
    const save=(itemIndex,selectedOptionIndex,flagged=false,currentItemIndex=itemIndex)=>player.saveStandalonePaperSessionProgress({...sitting,payload:{itemIndex,selectedOptionIndex,flagged,currentItemIndex}});
    if(mode==='formal'){
      await assert.rejects(save(2,1),/flagged/);
      const flagged=await save(0,-1,true);assert.equal(flagged.session.responses[0].flagged,true);
      await save(1,-1);
      const one=await save(1,1);
      assert.equal(one.session.responses[1].isCorrect,null);
      assert.equal(one.session.responses[1].practiceCorrectIndex,null);
      await assert.rejects(save(1,2),/locked/);
      await save(0,-1,true);
      const zero=await save(0,2);
      assert.equal(zero.session.responses[0].flagged,false);
      await assert.rejects(save(1,-1),/flagged|locked/);
      const heartbeat=await player.recordStandalonePaperHeartbeat(sitting);
      assert.equal(heartbeat.session.responses[0].isCorrect,null);
      assert.equal(heartbeat.paper.items[0].correctIndex,undefined);
      assert.equal(heartbeat.paper.items[0].expectedAnswer,undefined);
    } else {
      const correct=start.paper.items[0].options.indexOf('Gamma');
      const wrong=(correct+1)%4;
      const first=await save(0,wrong);
      assert.equal(first.session.responses[0].isCorrect,false);
      assert.equal(first.session.responses[0].practiceCorrectIndex,correct);
      const second=await save(0,correct);
      assert.equal(second.session.responses[0].isCorrect,true);
      await save(0,correct); // identical transport retry, no duplicate count
      await save(0,wrong); // a different real attempt
      const reopened=await player.getStandalonePaperSessionForStudent(sitting);
      assert.deepEqual(reopened.paper.items,start.paper.items);
      const Session=require('../src/models/StandalonePaperSession');
      const saved=await Session.findById(sitting.sessionId).lean();
      assert.deepEqual(saved.responses[0].practiceAttempts.map(a=>a.correct),[false,true,false]);
      assert.equal(saved.responses[0].practiceAttempts[1].originalOptionIndex,2);
      assert.equal(reopened.session.responses[0].practiceAttempts,undefined);
      const submitted=await player.submitStandalonePaperSession(sitting);
      const Result=require('../src/models/ResultPackage');
      const result=await Result.findById(submitted.resultPackageId).lean();
      assert.equal(result.evidence.paperMode,'practice');
      assert.equal(result.evidence.questions[0].practiceAttempts.length,3);
      assert.ok(result.evidence.questions[0].practiceAttempts.every(a=>a.answeredAt));assert.ok(result.evidence.markedAt);
    }
  }
 });}finally{await mongoose.connection.dropDatabase();await mongoose.disconnect();}
});
