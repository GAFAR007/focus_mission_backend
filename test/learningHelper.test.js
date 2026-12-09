/**
 * WHAT: Helper evidence accuracy, privacy and zero-write regression coverage.
 * WHY: A UI companion must never mutate qualification or student records.
 * HOW: Pure status fixtures plus authenticated routes in disposable local Mongo,
 * comparing every fixture collection byte-for-byte before and after navigation.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const { resultState, renderPage } = require('../src/services/learningHelper.service');
const School = require('../src/models/School');
const User = require('../src/models/User');
const Subject = require('../src/models/Subject');
const Unit = require('../src/models/Unit');
const Criterion = require('../src/models/Criterion');
const StudentProgress = require('../src/models/StudentProgress');
const Timetable = require('../src/models/Timetable');
const Mission = require('../src/models/Mission');
const Result = require('../src/models/ResultPackage');
const { runInSchool } = require('../src/utils/schoolScope');
const app = require('../src/app');
test('submission, marking and achievement remain separate; zero is a real score', () => {
  assert.deepEqual(resultState({ missionType: 'THEORY', evidence: { reviewStatus: 'pending_review', averageTeacherScorePercent: 0 } }), { status: 'Awaiting marking', score: null });
  assert.deepEqual(resultState({ missionType: 'THEORY', evidence: { reviewStatus: 'scored', averageTeacherScorePercent: 0 } }), { status: 'Marked', score: 0 });
  assert.equal(resultState({ missionType: 'ESSAY_BUILDER', evidence: {} }).status, 'Submitted');
  assert.equal(resultState({ missionType: 'QUESTIONS', meta: { score: { total: 0, percent: 0 } } }).score, null);
});
test('theme wording follows active theme without a fabricated achievement', () => {
  for (const theme of ['winter', 'kindness', 'easter', 'calm', 'off', 'future']) {
    const page = renderPage({student:{ name:'Learner Example',studentSeasonalTheme:theme } });
    assert.match(page.text,/Hello, Learner/);
    assert.doesNotMatch(page.text,/Christmas|Santa|100%|achieved/);
    assert.equal(page.actions.length,4);
  }
});
test('helper navigation never changes records and denies other learners and drafts', {skip:!process.env.FOCUS_TEST_MONGO_URI}, async () => {
  await mongoose.connect(process.env.FOCUS_TEST_MONGO_URI,{dbName:`helper_${Date.now()}`});
  let server;
  try {
    const school=await School.create({name:'Helper synthetic school',xpTrackingStartedAt:new Date()});
    const scoped=fn=>runInSchool(school._id,fn);
    const f=await scoped(async()=>{
      const student=await User.create({name:'Ava Example',email:'ava@helper.invalid',passwordHash:'synthetic',role:'student',xp:123,studentSeasonalTheme:'winter',studentChristmasVoicePack:'kokoro-free-v1'});
      const other=await User.create({name:'Other Learner',email:'other@helper.invalid',passwordHash:'synthetic',role:'student'});
      const teacher=await User.create({name:'Teacher',email:'teacher@helper.invalid',passwordHash:'synthetic',role:'teacher'});
      const subject=await Subject.create({name:'Business',icon:'business'});
      const secret=await Subject.create({name:'Private subject',icon:'lock'});
      await Timetable.create({studentId:student._id,day:'Thursday',morningSubject:subject._id,afternoonSubject:subject._id});
      await Timetable.create({studentId:other._id,day:'Thursday',morningSubject:secret._id,afternoonSubject:secret._id});
      const unit=await Unit.create({subjectId:subject._id,title:'Unit 11',unitNumber:11,reportTaskCodes:['P1','D2']});
      const second=await Unit.create({subjectId:subject._id,title:'Unit 12',unitNumber:12,reportTaskCodes:['P1']});
      const criterion=await Criterion.create({subjectId:subject._id,unitId:unit._id,title:'P1 Business types',requiredWordCount:100});
      await StudentProgress.create({studentId:student._id,subjectId:subject._id,unitId:unit._id,criterionId:criterion._id,criterionState:'submitted'});
      const mission=await Mission.create({studentId:student._id,subjectId:subject._id,unitId:unit._id,createdBy:teacher._id,title:'P1 Theory',draftFormat:'THEORY',sessionType:'afternoon',status:'published',taskCodes:['P1'],questions:[0,1].map(i=>({prompt:`Question ${i}`,options:[],answerMode:'short_answer'}))});
      await Mission.create({studentId:student._id,subjectId:subject._id,unitId:unit._id,createdBy:teacher._id,title:'SECRET TEACHER DRAFT',draftFormat:'ESSAY_BUILDER',sessionType:'afternoon',status:'draft',taskCodes:['P1'],questions:[]});
      const result=await Result.create({studentId:student._id,subjectId:subject._id,missionId:mission._id,missionType:'THEORY',meta:{studentName:'Ava Example',studentId:String(student._id),missionTitle:mission.title,submitTime:new Date()},evidence:{reviewStatus:'pending_review',questions:[]}});
      return {student,other,teacher,subject,secret,unit,second,mission,result};
    });
    const dump=()=>scoped(async()=>JSON.stringify(await Promise.all([User,Timetable,Subject,Unit,Criterion,StudentProgress,Mission,Result].map(model=>model.find({}).sort({_id:1}).lean()))));
    const before=await dump();
    server=app.listen(0,'127.0.0.1');await new Promise(resolve=>server.once('listening',resolve));
    const request=async(query='',user=f.student,method='GET',body)=>{
      const response=await fetch(`http://127.0.0.1:${server.address().port}/api/student/helper${method==='POST'?'/speech':''}?${query}`,{method,headers:{Authorization:`Bearer ${jwt.sign({sub:String(user._id)},process.env.JWT_SECRET||'development-secret')}`,'Content-Type':'application/json'},...(body?{body:JSON.stringify(body)}:{})});
      return {status:response.status,data:await response.json()};
    };
    const home = await request();
    assert.equal(home.status,200);
    assert.equal(home.data.voiceApproved,false);
    const context=`subjectId=${f.subject._id}&unitId=${f.unit._id}&criterion=P1`;
    for(const view of ['subject','unit','criterion','work','attempts','learn','improve','next']) {
      const response=await request(`${context}&view=${view}`);
      assert.equal(response.status,200,`${view}: ${JSON.stringify(response.data)}`);
      assert.doesNotMatch(JSON.stringify(response.data),/SECRET TEACHER DRAFT/);
    }
    const unitPage=await request(`${context}&view=unit`);
    assert.equal(unitPage.data.items.find(x=>x.label==='P1 Business types').status,'Awaiting marking');
    const second=await request(`subjectId=${f.subject._id}&unitId=${f.second._id}&view=unit`);
    assert.equal(second.data.items.find(x=>x.label==='P1').status,'Not started');
    assert.equal((await request(`${context}&view=criterion`,f.other)).status,404);
    assert.equal((await request(`subjectId=${f.secret._id}&view=subject`)).status,404);
    assert.equal((await request('',f.teacher)).status,403);
    assert.equal((await request('text=Arbitrary%20speech',f.student,'POST',{})).status,422);
    assert.equal((await request('',f.student,'POST',{text:'Not a guided response'})).status,422);
    assert.equal((await request('',f.student,'POST',{})).status,503);
    assert.equal(await dump(),before,'Helper routes must leave all student, curriculum, evidence and progress records unchanged.');
  } finally {if(server)await new Promise(resolve=>server.close(resolve));await mongoose.connection.dropDatabase();await mongoose.disconnect();}
});

test('companion speech is fixed, distinct and restricted to genuine context', () => {
  const { scriptFor, speak } = require('../src/services/helperSpeech.service');
  const primary=scriptFor({text:'A saved response.',theme:'winter',emotion:'listening'});
  assert.equal(primary.voice,'bf_isabella');
  for (const [speaker,voice] of Object.entries({santa:'bm_george',pip:'am_puck',fern:'bf_emma',snowdrop:'af_heart'})) {
    assert.equal(scriptFor({theme:'christmas',animationLevel:'interactive',emotion:'support'},speaker).voice,voice);
    assert.throws(()=>scriptFor({theme:'winter',animationLevel:'interactive',emotion:'celebrate'},speaker));
    assert.throws(()=>scriptFor({theme:'christmas',animationLevel:'calm',emotion:'celebrate'},speaker));
    assert.throws(()=>scriptFor({theme:'christmas',animationLevel:'interactive',emotion:'listening'},speaker));
  }
  return assert.rejects(speak({studentId:'synthetic',page:{text:'Not approved',voiceApproved:false}}),e=>e.statusCode===403);
});
test('Render cannot start the speech worker even when explicitly enabled', () => {
  const { isSpeechAvailable } = require('../src/services/helperSpeech.service');
  const mustNotCheckCapacity = () => { throw new Error('Unexpected memory probe'); };
  assert.equal(isSpeechAvailable({ RENDER: 'true', HELPER_SPEECH_ENABLED: 'true' }, mustNotCheckCapacity), false);
  assert.equal(isSpeechAvailable({ RENDER_SERVICE_ID: 'test', HELPER_SPEECH_ENABLED: 'true' }, mustNotCheckCapacity), false);
  assert.equal(isSpeechAvailable({}, mustNotCheckCapacity), false);
  assert.equal(isSpeechAvailable({ HELPER_SPEECH_ENABLED: 'true' }, () => false), false);
});
test('list choices stay bounded and same-activity trends use recorded attempts', () => {
  const snapshot={student:{name:'Ava'},subjects:[{_id:'business',name:'Business'}],units:[{_id:'11',title:'Unit 11',reportTaskCodes:['P1']}],criteria:[],progress:[],certifications:[],learning:[],timetable:[],missions:[{_id:'q5',subjectId:'business',unitId:'11',title:'P1 Objective Q5',taskCodes:['P1'],draftFormat:'QUESTIONS'},{_id:'theory',subjectId:'business',unitId:'11',title:'P1 Theory',taskCodes:['P1'],draftFormat:'THEORY'}],results:[60,80,100].map((score,i)=>({_id:String(i),missionId:'q5',subjectId:'business',missionType:'QUESTIONS',meta:{missionTitle:'Q5',score:{total:5,percent:score}}}))};
  snapshot.results.push({_id:'pending',missionId:'theory',subjectId:'business',missionType:'THEORY',evidence:{reviewStatus:'pending_review',averageTeacherScorePercent:0}});
  const page=renderPage(snapshot,{view:'attempts',subjectId:'business',unitId:'11',criterion:'P1',activityId:'q5'});
  assert.match(page.text,/First marked score: 60%\. Latest: 100%\. Best: 100%/);
  assert.equal(page.items.length,3);
  assert.doesNotMatch(renderPage(snapshot,{view:'attempts',subjectId:'business',unitId:'11',criterion:'P1'}).text,/First marked score/);
  const many=renderPage({...snapshot,subjects:Array.from({length:8},(_,i)=>({_id:String(i),name:`Subject ${i}`}))},{view:'subjects'});
  assert.equal(many.items.length+many.actions.length,4);
  assert.equal(many.actions[0].context.offset,3);
  assert.throws(()=>renderPage(snapshot,{view:'activity',subjectId:'business'}));
});
