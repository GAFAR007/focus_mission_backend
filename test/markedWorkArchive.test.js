/**
 * WHAT: Verifies school calendars and marked evidence ZIPs by marking half-term.
 * WHY: Late marking must move to the marking term; partial work, empty folders
 * and other students, units or schools must never enter an evidence download.
 * HOW: Inspect real PDF/ZIP bytes and authenticated disposable Mongo fixtures.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const JSZip = require('jszip');
const { PDFParse } = require('pdf-parse');
const fs = require('node:fs/promises');
const app = require('../src/app');
const archive = require('../src/services/studentWorkArchive.service');
const calendars = require('../src/services/school.service');
const { runInSchool } = require('../src/utils/schoolScope');
const School = require('../src/models/School');
const User = require('../src/models/User');
const Subject = require('../src/models/Subject');
const Unit = require('../src/models/Unit');
const Timetable = require('../src/models/Timetable');
const Mission = require('../src/models/Mission');
const ResultPackage = require('../src/models/ResultPackage');
// Synthetic dates exercise the rules; never seed these as a school's calendar.
const periods = [
  ['Autumn 1','2026-09-01','2026-10-23'], ['Autumn 2','2026-11-02','2026-12-18'],
  ['Spring 1','2027-01-04','2027-02-12'], ['Spring 2','2027-02-22','2027-03-26'],
  ['Summer 1','2027-04-12','2027-05-28'], ['Summer 2','2027-06-07','2027-07-23'],
].map(([name,startDate,endDate]) => ({name,startDate,endDate}));
const downloadedAt = new Date('2026-12-05T12:00:00Z');
function result(type, submitted, evidence = {}) {
  return { _id: new mongoose.Types.ObjectId(), missionType:type, updatedAt:new Date('2026-12-04T10:00:00Z'),
    meta:{studentName:'Grace Wesson',studentId:'student',missionTitle:type,subject:'Business',taskCodes:['P1'],submitTime:new Date(submitted),score:{correct:0,total:5,percent:0}},
    evidence:type==='QUESTIONS' ? {questions:Array.from({length:5},(_,i)=>({questionText:`Question ${i+1}`,selectedAnswer:'Submitted answer',correctness:false})),...evidence}
      : type==='THEORY' ? {reviewStatus:'scored',questions:[{questionText:'Explain online business.',studentAnswer:'An online shop reaches customers.',teacherScorePercent:0,teacherFeedback:'Add an example.',scoredAt:'2026-11-10T12:00:00Z'}],...evidence}
      : {finalEssayText:'A business can sell online at any time.',teacherReviewStatus:'scored',teacherReview:{scoreCorrect:80,scoreTotal:100,scorePercent:80,teacherFeedback:'Good explanation.',scoredAt:'2026-11-20T12:00:00Z'},...evidence} };
}
async function pdfText(bytes) { const p=new PDFParse({data:bytes});try{return(await p.getText()).text;}finally{await p.destroy();} }
function assertNonempty(zip) {
  const names=Object.keys(zip.files);
  for(const name of names) if(zip.files[name].dir) assert.ok(names.some(other=>other.startsWith(name)&&!zip.files[other].dir),`Empty folder ${name}`);
}
test('calendar requires all six unique ordered inclusive periods with real dates',()=>{
  assert.deepEqual(calendars.validateReportingCalendar('2026-2027',[...periods].reverse()),periods);
  for(const [year,terms] of [ ['2026-2028',periods], ['2026-2027',periods.slice(1)], ['2026-2027',periods.map((p,i)=>i===1?periods[0]:p)],
    ['2026-2027',periods.map((p,i)=>i===1?{...p,startDate:periods[0].endDate}:p)],
    ['2026-2027',periods.map((p,i)=>i===2?{...p,startDate:'2027-02-30'}:p)],
    ['2026-2027',periods.map((p,i)=>i===0?{...p,startDate:'2025-09-01'}:p)],
    ['2026-2027',periods.map((p,i)=>i===5?{...p,endDate:'2027-09-01'}:p)],
  ]) assert.throws(()=>calendars.validateReportingCalendar(year,terms),{code:'SCHOOL_CALENDAR_INVALID'});
});
test('England defaults match supplied Autumn plans and published council dates, with valid predicted years',()=>{
  const current=calendars.defaultReportingCalendar(2026);
  assert.equal(current.revision,0);
  assert.deepEqual(current.halfTerms,[
    ['Autumn 1','2026-09-07','2026-10-23'],['Autumn 2','2026-11-02','2026-12-18'],
    ['Spring 1','2027-01-04','2027-02-12'],['Spring 2','2027-02-22','2027-03-25'],
    ['Summer 1','2027-04-12','2027-05-28'],['Summer 2','2027-06-07','2027-07-21'],
  ].map(([name,startDate,endDate])=>({name,startDate,endDate})));
  const next=calendars.defaultReportingCalendar(2027);
  assert.equal(next.halfTerms[2].endDate,'2028-02-11');
  assert.equal(next.halfTerms[3].endDate,'2028-03-31');
  assert.equal(next.halfTerms[4].startDate,'2028-04-18');
  assert.equal(next.halfTerms[5].endDate,'2028-07-21');
  for(let year=2025;year<=2098;year++) {
    const calendar=calendars.defaultReportingCalendar(year);
    assert.deepEqual(calendars.validateReportingCalendar(calendar.academicYear,calendar.halfTerms),calendar.halfTerms);
  }
});
test('fully marked accepts zero but rejects pending, partial, invalid or future marks',()=>{
  for(const type of ['QUESTIONS','THEORY','ESSAY_BUILDER']) assert.ok(archive.markedAtDownload(result(type,'2026-09-02'),downloadedAt));
  const cases=[result('THEORY','2026-09-02',{reviewStatus:'pending'}),result('THEORY','2026-09-02',{questions:[{teacherScorePercent:80},{}]}),
    result('THEORY','2026-09-02',{questions:[{teacherScorePercent:80,scoredAt:'2026-12-06'}]}),
    result('ESSAY_BUILDER','2026-09-02',{teacherReviewStatus:'pending'}),
    result('QUESTIONS','2026-09-02',{manualTeacherResult:true,teacherReviewStatus:'pending'}),
    result('QUESTIONS','2026-09-02',{questions:[{}]}), result('QUESTIONS','2026-09-02',{questions:[{pointsEarned:NaN,maxPoints:5}]}),result('QUESTIONS','2026-12-06')];
  const noSubmission=result('QUESTIONS','2026-09-02');delete noSubmission.meta.submitTime;cases.push(noSubmission);
  const modifiedAfter=result('THEORY','2026-09-02');modifiedAfter.updatedAt=new Date('2026-12-06');cases.push(modifiedAfter);
  for(const item of cases) assert.equal(archive.markedAtDownload(item,downloadedAt),null);
});
test('November 4 objective Q5, Q8 and Assessment results all enter the default Autumn 2 ZIP',async()=>{
  const student={_id:'s',name:'Synthetic Student'},unit={_id:'u',subjectId:'b',unitNumber:11,title:'Business Online'};
  const results=[5,8,10].map(count=>{
    const r=result('QUESTIONS','2026-11-04T10:00:00Z',{format:'QUESTIONS',questions:Array.from({length:count},(_,i)=>({
      questionText:`${count}-question activity - question ${i+1}`,options:{A:'First choice',B:'Second choice',C:'Third choice',D:'Fourth choice'},
      selectedOptionLetter:'B',selectedAnswer:'Second choice',correctOptionLetter:'B',correctAnswer:'Second choice',correctness:true,pointsEarned:1,maxPoints:1,
    }))});
    Object.assign(r,{studentId:'s',subjectId:'b',missionId:`m${count}`});r.meta.missionTitle=`P1 ${count}-question activity`;r.meta.studentName=student.name;
    r.meta.score={correct:count,total:count,percent:100};return r;
  });
  const missions=results.map(r=>({_id:r.missionId,unitId:'u',taskCodes:['P1']}));
  const halfTerm=calendars.defaultReportingCalendar(2026).halfTerms[1];
  const output=await archive.buildMarkedStudentWorkArchive({student,unit,halfTerm,academicYear:'2026-2027',calendarRevision:0,results,missions,downloadedAt});
  const zip=await JSZip.loadAsync(output.bytes);assertNonempty(zip);
  for(const [index,activity] of ['Q5','Q8','Assessment'].entries()) {
    const name=Object.keys(zip.files).find(p=>p.endsWith(`/${activity}/Marked ${activity} result.pdf`));assert.ok(name);
    const value=await pdfText(await zip.file(name).async('nodebuffer'));
    assert.ok(value.includes(`${[5,8,10][index]}-question activity - question ${[5,8,10][index]}`),'Every original question is retained');
    assert.ok(value.includes('First choice'));assert.ok(value.toLowerCase().includes("synthetic's answer"));
    assert.ok(value.includes('Autumn 2 - 2026-2027'));assert.ok(value.includes('04/11/2026'));
  }
});
test('term PDF keeps lengthy written answers, feedback and references with a footer on every page',async()=>{
  const r=result('THEORY','2026-11-19T13:39:00Z',{questions:[{questionText:'Explain why cost matters.',
    studentAnswer:`ANSWER START ${'The website needs reliable hosting and secure payments. '.repeat(350)} ANSWER END`,
    expectedAnswer:'Consider setup and ongoing costs.',teacherScorePercent:70,
    teacherFeedback:`FEEDBACK START ${'Explain affordability and give a relevant example. '.repeat(300)} FEEDBACK END`,
    references:[{name:'Reliable reference',url:'https://example.org/cost'}],scoredAt:'2026-12-04T10:00:00Z'}]});
  const {buildResultReportPdfBuffer}=require('../src/services/result.service');
  const bytes=await buildResultReportPdfBuffer({resultPackage:r,markedAt:new Date('2026-12-04'),reportContext:{
    student:{name:'Grace Wesson'},unit:{unitNumber:11,title:'Business Online'},halfTerm:periods[1],academicYear:'2026-2027',calendarRevision:1,downloadedAt}});
  const p=new PDFParse({data:bytes});try{
    const content=await p.getText();
    assert.ok(content.pages.length>3);
    for(const page of content.pages)assert.ok(page.text.includes('Autumn 2 - 2026-2027'),'Every page identifies its term');
    for(const value of ['ANSWER START','ANSWER END','FEEDBACK START','FEEDBACK END','Correct answer','Teacher feedback','Reliable reference'])
      assert.ok(content.text.toLowerCase().includes(value.toLowerCase()),value);
    assert.ok(bytes.toString('latin1').includes('/Subtype /Link'));assert.ok(bytes.toString('latin1').includes('https://example.org/cost'));
  }finally{await p.destroy();}
});
test('Task Focus ZIP report reuses teacher-copy cards and paginates long answers without changing evidence',async()=>{
  const r=result('THEORY','2026-10-20T10:00:00Z',{questions:[{questionText:'Explain business costs.',
    studentAnswer:`ANSWER START ${'Reliable hosting costs money and supports online sales. '.repeat(350)} ANSWER END`,
    teacherScorePercent:70,teacherFeedback:`FEEDBACK START ${'Explain the cost with an example. '.repeat(300)} FEEDBACK END`,
    scoredAt:'2026-11-10T12:00:00Z'}],averageTeacherScorePercent:70});
  r.missionId='mission';
  const entries=[{taskCode:'P3',activity:'Theory',result:r,markedAt:new Date('2026-11-10T12:00:00Z'),
    mission:{_id:'mission',criterionWording:'Explain how online businesses operate.'}}];
  const before=JSON.stringify(entries);
  const bytes=await archive.buildMarkedWorkSummaryPdf({student:{name:'Grace Wesson'},unit:{unitNumber:11,title:'Business Online'},
    halfTerm:periods[1],academicYear:'2026-2027',calendarRevision:1,downloadedAt,entries});
  assert.equal(JSON.stringify(entries),before,'Formatting must not mutate saved result or mission evidence');
  const p=new PDFParse({data:bytes});try{
    const content=await p.getText();
    for(const page of content.pages) {
      assert.ok(page.text.includes('Autumn 2 - 2026-2027'),'Each page identifies its half-term');
      assert.match(page.text,/Page \d+ of \d+/);
    }
    for(const value of ['FOCUS MISSION','LEARNING OBJECTIVE','Results overview','Essay evidence','Theory evidence',
      'Assessment evidence','P3 score calculation','ANSWER START','ANSWER END','FEEDBACK START','FEEDBACK END',
      'Submitted on: 20/10/2026','Marked on: 10/11/2026','Explain how online businesses operate.','Half-term evidence only'])
      assert.ok(content.text.toLowerCase().replace(/\s+/g,'').includes(value.toLowerCase().replace(/\s+/g,'')),value);
    assert.ok(bytes.toString('latin1').includes('/BaseFont /Helvetica'),'Existing selectable teacher-report typography');
    assert.ok(!bytes.toString('latin1').includes('/Subtype /Image'),'Report remains selectable text, not a whole-page screenshot');
  }finally{await p.destroy();}
});
test('later P/M/D codes and additional configured activities create only populated folders',async()=>{
  const student={_id:'s',name:'Synthetic'},unit={_id:'u',subjectId:'b',unitNumber:11,title:'Online'};
  const r=result('QUESTIONS','2026-09-10');Object.assign(r,{studentId:'s',subjectId:'b',missionId:'m'});
  r.meta.taskCodes=['D3','M4','P10'];r.evidence.questions=Array.from({length:10},()=>({correctness:true,selectedAnswer:'Example',questionText:'Assess the example'}));
  const m={_id:'m',unitId:'u',taskCodes:['P1'],title:'Assessment'};
  const options={student,unit,halfTerm:periods[0],academicYear:'2026-2027',calendarRevision:1,results:[r],missions:[m],downloadedAt};
  const zip=await JSZip.loadAsync((await archive.buildMarkedStudentWorkArchive(options)).bytes);assertNonempty(zip);
  const files=Object.keys(zip.files).filter(n=>!zip.files[n].dir);
  assert.equal(files.length,7);assert.ok(!files.some(n=>n.includes('/P1 ')));
  for(const code of ['P10','M4','D3'])assert.ok(files.some(n=>n.includes(`/${code} Autumn 1/Assessment/Marked Assessment result.pdf`)));
  const other={...r,evidence:{questions:[{correctness:true}]},meta:{...r.meta,missionTitle:'Configured activity'}};
  const otherZip=await JSZip.loadAsync((await archive.buildMarkedStudentWorkArchive({...options,results:[other]})).bytes);
  assert.ok(Object.keys(otherZip.files).some(n=>n.endsWith('/Configured activity/Marked Configured activity result.pdf')));
  await assert.rejects(archive.buildMarkedStudentWorkArchive({...options,results:[{...r,studentId:'foreign'}]}),{code:'MARKED_WORK_EMPTY'});
});
test('final theory question marking day controls UK half-term even for earlier submissions',async()=>{
  const student={_id:'s',name:'Synthetic'},unit={_id:'u',subjectId:'b',unitNumber:11,title:'Online'};
  const r=result('THEORY','2026-08-01T10:00:00Z',{questions:[
    {teacherScorePercent:80,scoredAt:'2026-08-31T22:30:00Z'},
    {teacherScorePercent:70,scoredAt:'2026-08-31T23:30:00Z'},
  ]});Object.assign(r,{studentId:'s',subjectId:'b',missionId:'m'});
  assert.equal(archive.markedAtDownload(r,downloadedAt).toISOString(),'2026-08-31T23:30:00.000Z');
  const options={student,unit,halfTerm:periods[0],academicYear:'2026-2027',calendarRevision:1,
    results:[r],missions:[{_id:'m',unitId:'u',taskCodes:['P1']}],downloadedAt};
  const zip=await JSZip.loadAsync((await archive.buildMarkedStudentWorkArchive(options)).bytes);
  assertNonempty(zip);
  const text=await pdfText(await zip.file(Object.keys(zip.files).find(n=>n.endsWith('/Student Task Focus Work Report.pdf'))).async('nodebuffer'));
  assert.ok(text.includes('Submitted on: 01/08/2026'));
  assert.ok(text.includes('Marked on: 01/09/2026'));
  r.evidence.questions[1].scoredAt='2026-08-31T22:45:00Z';
  await assert.rejects(archive.buildMarkedStudentWorkArchive(options),{code:'MARKED_WORK_EMPTY'});
});
const uri=process.env.FOCUS_TEST_MONGO_URI;
test('same student and unit export separate marked Autumn 1 and Autumn 2 ZIPs without writes',{skip:!uri},async t=>{
  assert.match(uri,/^mongodb:\/\/(127\.0\.0\.1|localhost):\d+\//);
  await mongoose.connect(uri,{dbName:`marked_half_terms_${Date.now()}`});let server;
  try {
    const school=await School.create({name:'Half-term fixture school',xpTrackingStartedAt:new Date()});
    const scoped=fn=>runInSchool(school._id,fn);
    const f=await scoped(async()=>{
      const make=(name,role)=>User.create({name,role,email:`${name.replace(/ /g,'')}@fixture.invalid`,passwordHash:'synthetic'});
      const student=await make('Grace Wesson','student'),other=await make('Other Student','student'),manager=await make('Calendar Manager','management');
      const teacher=await User.create({name:'Report Teacher',role:'teacher',email:'teacher@fixture.invalid',passwordHash:'synthetic',assignedStudents:[student._id]});
      const stranger=await make('Other Teacher','teacher');
      const subject=await Subject.create({name:'Business',icon:'business'}),hidden=await Subject.create({name:'Private Subject',icon:'sport'});
      const unit=await Unit.create({subjectId:subject._id,title:'Business Online',unitNumber:11});
      const wrongUnit=await Unit.create({subjectId:subject._id,title:'Different Unit',unitNumber:12});
      const hiddenUnit=await Unit.create({subjectId:hidden._id,title:'Private Unit',unitNumber:13});
      await Timetable.create({studentId:student._id,day:'Monday',morningSubject:subject._id,afternoonSubject:hidden._id,morningTeacherId:teacher._id,afternoonTeacherId:stranger._id});
      const results=[],missions=[];
      async function add(type,submitted,evidence={},overrides={}) {
        const r=result(type,submitted,evidence);const questions=r.evidence.questions||[];
        const mission=await Mission.create({studentId:student._id,subjectId:subject._id,unitId:unit._id,createdBy:teacher._id,title:`P1 ${type}`,sessionType:'morning',status:'published',taskCodes:['P1'],draftFormat:type,questions:type==='ESSAY_BUILDER'?[]:Array.from({length:type==='THEORY'?2:Math.max(1,questions.length)},(_,i)=>({prompt:`Question ${i+1}`,answerMode:type==='THEORY'?'short_answer':'multiple_choice',options:type==='THEORY'?[]:['A','B','C','D'],correctIndex:type==='THEORY'?-1:0})),...overrides});
        r.studentId=mission.studentId;r.subjectId=mission.subjectId;r.teacherId=teacher._id;r.missionId=mission._id;
        r.meta.missionId=String(mission._id);r.meta.studentId=String(mission.studentId);
        r.meta.missionTitle=mission.title;
        if(type==='ESSAY_BUILDER')r.meta.score={correct:80,total:100,percent:80};
        else if(type==='QUESTIONS'){const correct=questions.filter(q=>q.correctness).length;r.meta.score={correct,total:questions.length,percent:Math.round(correct/questions.length*100)};}
        await ResultPackage.create(r);await ResultPackage.collection.updateOne({_id:r._id},{$set:{updatedAt:r.updatedAt}});
        results.push(r);missions.push(mission.toObject());return {r,mission};
      }
      const q5=await add('QUESTIONS','2026-09-10T10:00:00Z');
      // WHY: This archived, non-latest result must remain exportable after redo.
      const redo = await ResultPackage.create({...q5.r,_id:new mongoose.Types.ObjectId(),evidence:{manualTeacherResult:true,teacherReviewStatus:'pending'}});
      await Mission.updateOne({_id:q5.mission._id},{$set:{isArchived:true,latestResultPackageId:redo._id}});
      const theory=await add('THEORY','2026-10-20T10:00:00Z');
      const q8=await add('QUESTIONS','2026-11-04T10:00:00Z',{questions:Array.from({length:8},(_,i)=>({questionText:`Q8 marker ${i}`,selectedAnswer:'Autumn two response',correctness:true}))});
      const essay=await add('ESSAY_BUILDER','2026-11-12T10:00:00Z',{finalEssayText:'AUTUMN TWO ESSAY: My business sells online.'});
      await add('THEORY','2026-09-12',{reviewStatus:'pending'});
      await add('THEORY','2026-09-12',{questions:[{teacherScorePercent:70},{}]});
      await add('QUESTIONS','2026-09-12',{manualTeacherResult:true,teacherReviewStatus:'pending'});
      await add('THEORY','2026-09-12',{questions:[{teacherScorePercent:80,scoredAt:'2026-12-06'}]});
      await add('QUESTIONS','2026-10-26'); // holiday gap
      await add('QUESTIONS','2026-09-12',{}, {unitId:wrongUnit._id});
      await add('QUESTIONS','2026-09-12',{}, {subjectId:hidden._id,unitId:hiddenUnit._id});
      await add('QUESTIONS','2026-09-12',{}, {studentId:other._id});
      return {student,other,manager,teacher,stranger,subject,unit,wrongUnit,hiddenUnit,q5,theory,q8,essay,results,missions};
    });
    server=app.listen(0,'127.0.0.1');await new Promise(resolve=>server.once('listening',resolve));
    async function request(user,path,method='GET',body) {
      return fetch(`http://127.0.0.1:${server.address().port}/api/${path}`,{method,headers:{...(user?{Authorization:`Bearer ${jwt.sign({sub:String(user._id),role:user.role},process.env.JWT_SECRET||'development-secret')}`} : {}),'Content-Type':'application/json'},...(body?{body:JSON.stringify(body)}:{})});
    }
    const opts=`teacher/students/${f.student._id}/marked-work-options`;
    const calendarPath='teacher/school-reporting-calendars';
    const url=(halfTerm='Autumn 1',unit=f.unit._id,revision=1)=>`teacher/students/${f.student._id}/marked-task-focus-work.zip?${new URLSearchParams({unitId:String(unit),academicYear:'2026-2027',halfTerm,calendarRevision:revision})}`;
    await t.test('missing school calendars use defaults and only management can save overrides',async()=>{
      const empty=await request(f.teacher,calendarPath);
      assert.equal(empty.status,200);
      assert.equal(empty.headers.get('cache-control'),'private, no-store');
      const defaults=(await empty.json()).calendars;
      assert.equal(defaults.find(c=>c.academicYear==='2026-2027').revision,0);
      assert.equal(defaults.find(c=>c.academicYear==='2026-2027').halfTerms[1].startDate,'2026-11-02');
      assert.equal((await request(null,calendarPath)).status,401);
      assert.equal((await request(f.student,calendarPath)).status,403);
      assert.deepEqual((await (await request(f.teacher,opts)).json()).calendars,defaults);
      assert.equal((await request(f.teacher,url())).status,409);
      const defaultExport=await request(f.teacher,url('Autumn 2',f.unit._id,0));
      assert.equal(defaultExport.status,200);
      const defaultZip=await JSZip.loadAsync(await defaultExport.arrayBuffer());
      assertNonempty(defaultZip);
      assert.ok(Object.keys(defaultZip.files).some(p=>p.endsWith('/Marked Theory result.pdf')));
      assert.ok(Object.keys(defaultZip.files).some(p=>p.endsWith('/Marked Q8 result.pdf')),'November 4 belongs to Autumn 2, not a holiday gap');
      const defaultSummary=await pdfText(await defaultZip.file(Object.keys(defaultZip.files).find(p=>p.endsWith('/Student Task Focus Work Report.pdf'))).async('nodebuffer'));
      assert.ok(defaultSummary.includes('England default calendar: teaching plans and Essex 2026/27'));
      assert.equal((await scoped(()=>School.findById(school._id).lean())).reportingCalendars,undefined,'Defaults do not pretend management saved them');
      const body={expectedRevision:0,halfTerms:periods};
      assert.equal((await request(f.teacher,'management/school-reporting-calendars/2026-2027','PUT',body)).status,403);
      const response=await request(f.manager,'management/school-reporting-calendars/2026-2027','PUT',body);
      assert.equal(response.status,200,await response.clone().text());
      assert.equal((await response.json()).calendars.find(c=>c.academicYear==='2026-2027').revision,1);
      assert.equal((await request(f.manager,'management/school-reporting-calendars/2026-2027','PUT',body)).status,409);
      const options=await (await request(f.teacher,opts)).json();
      assert.deepEqual(options.units.map(u=>u.unitNumber),[11,12]);assert.deepEqual(options.calendars.find(c=>c.academicYear==='2026-2027').halfTerms.map(p=>p.name),calendars.HALF_TERMS);
      const ownCalendar=await request(f.teacher,`${calendarPath}?schoolId=${new mongoose.Types.ObjectId()}`);
      assert.equal(ownCalendar.status,200);
      assert.deepEqual((await ownCalendar.json()).calendars,options.calendars);
      assert.equal(options.calendars.find(c=>c.academicYear==='2026-2027').halfTerms[0].startDate,periods[0].startDate);
      assert.equal(options.calendars.find(c=>c.academicYear==='2026-2027').halfTerms[0].endDate,periods[0].endDate);
    });
    const snapshot=async()=>JSON.stringify(await Promise.all(Object.values(mongoose.models).map(model=>model.collection.find({}).sort({_id:1}).toArray())));
    const before=await snapshot();
    assert.equal((await request(f.teacher,calendarPath)).status,200);
    for(const [index,activities,ids] of [[0,['Q5'],[f.q5.r._id]],[1,['Q8','Theory','Essay'],[f.q8.r._id,f.theory.r._id,f.essay.r._id]]]) {
      await t.test(`${periods[index].name} ZIP has exactly its activities marked in that half-term`,async()=>{
        const output=await scoped(()=>archive.exportMarkedStudentWorkArchive({teacherId:f.teacher._id,studentId:f.student._id,unitId:f.unit._id,academicYear:'2026-2027',halfTerm:periods[index].name,calendarRevision:1,downloadedAt}));
        const root=`Grace Wesson - Unit 11 - Business Online - ${periods[index].name} - 2026-12-05`;
        assert.equal(output.fileName,root+'.zip');const zip=await JSZip.loadAsync(output.bytes);assertNonempty(zip);
        const files=Object.keys(zip.files).filter(name=>!zip.files[name].dir);
        assert.deepEqual(files,[`${root}/Student Task Focus Work Report.pdf`,`${root}/P1 ${periods[index].name}/Focus Work Report.pdf`,...activities.map(a=>`${root}/P1 ${periods[index].name}/${a}/Marked ${a} result.pdf`)]);
        for(const file of files) assert.ok((await zip.file(file).async('nodebuffer')).length>500);
        const activityText=await pdfText(await zip.file(files.at(-1)).async('nodebuffer'));
        assert.ok(activityText.includes(index===0?'Submitted answer':'AUTUMN TWO ESSAY'));
        assert.ok(activityText.includes('Submitted on:'));
        assert.ok(activityText.includes('Marked on:'));
        if(index===1) {
          const theoryText=await pdfText(await zip.file(files.find(p=>p.endsWith('/Marked Theory result.pdf'))).async('nodebuffer'));
          assert.ok(theoryText.includes('20/10/2026'));
          assert.ok(theoryText.includes('10/11/2026'));
          assert.ok(theoryText.includes('Add an example.'));
        }
        const summary=await pdfText(await zip.file(files[0]).async('nodebuffer'));
        for(const id of ids) assert.ok(summary.includes(String(id)));
        for(const r of f.results.filter(r=>!ids.some(id=>String(id)===String(r._id)))) assert.ok(!summary.includes(String(r._id)));
        const detail=await pdfText(await zip.file(files[1]).async('nodebuffer'));
        for(const text of [summary,detail]) {
          for(const label of ['FOCUS MISSION','LEARNING OBJECTIVE','Results overview','Essay evidence','Theory evidence','Assessment evidence','P1 score calculation'])
            assert.ok(text.replace(/\s+/g,'').includes(label.replace(/\s+/g,'')),`Existing teacher-copy design: ${label}`);
          assert.ok(text.includes(`${periods[index].name} - 2026-2027`));
          assert.ok(text.includes('HALF-TERM EVIDENCE ONLY'),'Period report does not invent full qualification status');
        }
        assert.equal(detail.includes('AUTUMN TWO ESSAY'),index===1);
        assert.ok(summary.includes('DOWNLOADED'));assert.ok(summary.includes('05/12/2026'));
        assert.ok(summary.includes('MARKED PERIOD'));
        if(index===1) {
          assert.ok(detail.includes('Submitted on: 20/10/2026'));
          assert.ok(detail.includes('Marked on: 10/11/2026'),'Later marking belongs to Autumn 2');
        } else assert.ok(!detail.includes('10/11/2026'));
        if(process.env.FOCUS_HALF_TERM_VERIFY_DIR) {await fs.mkdir(process.env.FOCUS_HALF_TERM_VERIFY_DIR,{recursive:true});await fs.writeFile(`${process.env.FOCUS_HALF_TERM_VERIFY_DIR}/${output.fileName}`,output.bytes);for(const file of files) await fs.writeFile(`${process.env.FOCUS_HALF_TERM_VERIFY_DIR}/${periods[index].name}-${file.split('/').pop()}`,await zip.file(file).async('nodebuffer'));}
      });
    }
    await t.test('marking day uses London boundaries and duplicate attempts keep unique files',async()=>{
      const first=f.q5.r;const boundary={...first,_id:new mongoose.Types.ObjectId(),meta:{...first.meta,submitTime:new Date('2026-08-31T23:30:00Z')}};
      const last={...first,_id:new mongoose.Types.ObjectId(),meta:{...first.meta,submitTime:new Date('2026-10-23T22:59:00Z')}};
      const outside={...first,_id:new mongoose.Types.ObjectId(),meta:{...first.meta,submitTime:new Date('2026-10-23T23:01:00Z')}};
      const out=await archive.buildMarkedStudentWorkArchive({student:f.student,unit:f.unit,halfTerm:periods[0],academicYear:'2026-2027',calendarRevision:1,results:[boundary,last,outside],missions:f.missions,downloadedAt});
      const zip=await JSZip.loadAsync(out.bytes);assertNonempty(zip);
      const paths=Object.keys(zip.files).filter(n=>/Marked Q5 result/.test(n));assert.equal(paths.length,2);assert.ok(paths.some(n=>n.endsWith('result (2).pdf')));
      const text=await pdfText(await zip.file(Object.keys(zip.files).find(n=>n.endsWith('/Student Task Focus Work Report.pdf'))).async('nodebuffer'));
      assert.ok(!text.includes(String(outside._id)));
    });
    await t.test('empty half-term, invalid input, stale dates and unauthorized scopes fail explicitly',async()=>{
      const empty=await request(f.teacher,url('Spring 1'));assert.equal(empty.status,404);assert.equal((await empty.json()).message,'No submitted and marked work for this half-term.');
      assert.equal((await request(f.teacher,url('Autumn 1',f.hiddenUnit._id))).status,403);
      assert.equal((await request(f.teacher,url('Autumn 1',f.unit._id,2))).status,409);
      assert.equal((await request(f.teacher,url('Autumn'))).status,422);
      assert.equal((await request(f.teacher,url('Autumn 1','bad'))).status,422);
      assert.equal((await request(null,opts)).status,401);assert.equal((await request(f.student,opts)).status,403);assert.equal((await request(f.stranger,opts)).status,403);
      assert.equal((await request(f.teacher,opts.replace(String(f.student._id),String(f.other._id)))).status,403);
    });
    await t.test('September rollover supplies new defaults while preserving saved school dates and old years',async()=>{
      const beforeSeptember=await scoped(()=>calendars.getReportingCalendars(new Date('2028-08-31T22:30:00Z')));
      const afterSeptember=await scoped(()=>calendars.getReportingCalendars(new Date('2028-08-31T23:30:00Z')));
      assert.ok(!beforeSeptember.some(c=>c.academicYear==='2029-2030'));
      assert.ok(afterSeptember.some(c=>c.academicYear==='2029-2030'&&c.revision===0));
      const saved=afterSeptember.find(c=>c.academicYear==='2026-2027');
      assert.equal(saved.revision,1);assert.deepEqual(saved.halfTerms,periods);
      assert.ok(afterSeptember.some(c=>c.academicYear==='2025-2026'));
    });
    await t.test('download headers expose the exact server filename and ZIP bytes',async()=>{
      const response=await request(f.teacher,url());assert.equal(response.status,200);
      assert.equal(response.headers.get('content-type'),'application/zip');
      assert.equal(response.headers.get('access-control-expose-headers'),'Content-Disposition');
      assert.ok(response.headers.get('content-disposition').includes('Grace%20Wesson%20-%20Unit%2011'));
      const zip=await JSZip.loadAsync(await response.arrayBuffer());assertNonempty(zip);
    });
    assert.equal(await snapshot(),before,'Calendar reads and exports must not mutate results, progression, XP or calendar');
    await t.test('calendar and work cannot cross the school boundary',async()=>{
      const foreign=await School.create({name:'Other School',xpTrackingStartedAt:new Date()});
      await runInSchool(foreign._id,async()=>{
        assert.ok((await calendars.getReportingCalendars()).every(c=>c.revision===0),'Another school receives defaults, never this school override');
        await assert.rejects(archive.getMarkedArchiveOptions({teacherId:f.teacher._id,studentId:f.student._id}),{statusCode:403});
        await assert.rejects(calendars.saveReportingCalendar({managementId:f.manager._id,academicYear:'2026-2027',halfTerms:periods,expectedRevision:0}));
      });
    });
  } finally {if(server)await new Promise(resolve=>server.close(resolve));await mongoose.connection.dropDatabase();await mongoose.disconnect();}
});
