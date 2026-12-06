/**
 * WHAT: Tests reference persistence, permissions and exported hyperlink parts.
 * WHY: Named sources must not cross student/school boundaries or rewrite results.
 * HOW: Use web URL rejection cases, real OOXML and disposable scoped Mongo fixtures.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const JSZip = require('jszip');
const { XMLParser, XMLValidator } = require('fast-xml-parser');
const service = require('../src/services/questionReference.service');
const ppt = require('../src/services/studentPowerpoint.service');
const { runInSchool } = require('../src/utils/schoolScope');
const School = require('../src/models/School');
const User = require('../src/models/User');
const Subject = require('../src/models/Subject');
const Mission = require('../src/models/Mission');
const Timetable = require('../src/models/Timetable');
const ResultPackage = require('../src/models/ResultPackage');
const app = require('../src/app');

test('named sources validate web-only URLs without fetching them', () => {
  for (const url of ['javascript:alert(1)', 'data:text/html,test', 'file:///tmp/a', 'https://user:password@example.org', 'https://example.org/a b', 'example.org', 'https://']) {
    assert.throws(() => service.validateReference('Source', url), { code: 'INVALID_REFERENCE_LINK' });
  }
  for (const name of ['', ' ', 'x'.repeat(161), {}]) assert.throws(() => service.validateReference(name, 'https://example.org'), { code: 'INVALID_REFERENCE' });
  assert.deepEqual(service.validateReference(' A source ', ' https://example.org/a?q=one&b=two '), {name:'A source',url:'https://example.org/a?q=one&b=two'});
});

test('Essay and Theory references are editable text with question-specific external links', async () => {
  const sample = { student:{name:'Reference Preview'}, reports:[{taskCode:'P1',subject:{name:'Business'},unit:{title:'Online Business'},criterionWording:'Explain online business',essay:{finalEssayText:'My answer stays editable.'},essaySupport:ppt.feedbackSection('', 'Actual teaching'),
    essayReferences:[{name:'Online business source',url:'https://example.org/essay?a=1&b=2',addedByRole:'student'}],
    theoryQuestions:[{questionIndex:0,prompt:'Explain a benefit',studentAnswer:'Customers can order any time.',support:ppt.feedbackSection('Teacher advice',''),references:[{name:'Theory source',url:'https://example.org/theory',addedByRole:'teacher'}]}]}]};
  const bytes = await ppt.buildStudentPowerpoint(sample);
  const zip = await JSZip.loadAsync(bytes);
  const files = Object.keys(zip.files).filter(name=>/^ppt\/slides\/slide\d+\.xml$/.test(name));
  assert.equal(files.length,4);
  for (const [slide,target] of [[3,'https://example.org/essay?a=1&amp;b=2'],[4,'https://example.org/theory']]) {
    const xml = await zip.file(`ppt/slides/slide${slide}.xml`).async('string');
    const rel = await zip.file(`ppt/slides/_rels/slide${slide}.xml.rels`).async('string');
    assert.equal(XMLValidator.validate(xml), true);
    assert.equal(XMLValidator.validate(rel), true);
    // WHY: Both the whole reference object and its editable text open the same source.
    assert.equal((xml.match(/<a:hlinkClick/g)||[]).length,2);
    assert.match(rel,/TargetMode="External"/); assert.ok(rel.includes(target));
    assert.ok(xml.includes('Reference: ')); assert.ok(!xml.includes('<p:grpSp>'));
    assert.ok(xml.includes(slide === 3 ? 'My answer stays editable.' : 'Customers can order any time.'));
    assert.ok(xml.includes(slide === 3 ? 'Learn First instructions' : 'Teacher feedback'));
    const parser = new XMLParser({ignoreAttributes:false,attributeNamePrefix:'@'});
    const tree = parser.parse(xml)['p:sld']['p:cSld']['p:spTree'];
    const shapes = [tree['p:sp']].flat();
    const reference = shapes.find(shape => shape['p:nvSpPr']['p:cNvPr']['@name'].startsWith('Reference: '));
    assert.ok(reference['p:nvSpPr']['p:cNvSpPr']['@txBox'], 'Reference is an editable text box');
    const run = reference['p:txBody']['a:p']['a:r'];
    assert.equal(run['a:t']['#text'],slide === 3 ? 'Reference: Online business source' : 'Reference: Theory source');
    assert.equal(reference['p:nvSpPr']['p:cNvPr']['a:hlinkClick']['@r:id'],'reference1', 'The reference object uses the same source as its text');
    assert.equal(run['a:rPr']['a:hlinkClick']['@r:id'],'reference1', 'Hyperlink belongs to the editable text run');
    assert.equal(run['a:rPr']['@u'],'sng');
    assert.ok([tree['p:pic']].flat().every(pic=>!pic['p:nvPicPr']['p:cNvPr']['a:hlinkClick']), 'References are not flattened into clickable pictures');
    assert.ok(!rel.includes(slide === 3 ? 'https://example.org/theory' : 'https://example.org/essay'), 'Another question source must not leak into this slide');
  }
  if (process.env.FOCUS_REFERENCE_SAMPLE_PATH) await require('node:fs/promises').writeFile(process.env.FOCUS_REFERENCE_SAMPLE_PATH,bytes);
});

test('many references continue within their question slides without clipping answers or teaching', () => {
  const refs=Array.from({length:7},(_,i)=>({name:`Source ${i}`,url:`https://example.org/${i}`,addedByRole:'student'}));
  const answer='My original answer. '.repeat(30);
  const teaching='Saved teaching. '.repeat(40).trim();
  const slides=ppt.portfolioSlides({student:{name:'Student'},reports:[{taskCode:'P2',subject:{name:'Business'},unit:{title:'Unit 11'},criterionWording:'Describe the business',essay:{finalEssayText:answer},essaySupport:ppt.feedbackSection('',teaching),essayReferences:refs,theoryQuestions:[]}]}).slice(2);
  assert.equal(slides.map(s=>s.answer.text).join(''),answer);
  assert.equal(slides.map(s=>s.sections.find(x=>x.name==='Learn First instructions').text).join(''),teaching);
  assert.deepEqual(slides.flatMap(s=>s.references.map(x=>x.hyperlink)),refs.map(r=>r.url));
  assert.deepEqual(slides.flatMap(s=>s.references.map(x=>x.text)),refs.map(r=>`Reference: ${r.name}`));
  // WHY: Footer links finish before the separate student/page footer at y=674.
  for(const slide of slides) for(const ref of slide.references) assert.ok(ref.y+ref.h<=670);
  for(const slide of slides) for(const item of slide.sections) assert.ok(item.y+item.h<=720);
});

test('native reference names escape markup and unsafe links are omitted without losing answers', async () => {
  const sample={student:{name:'Reference safety'},reports:[{taskCode:'M1',subject:{name:'Business'},unit:{title:'Unit 11'},criterionWording:'Compare businesses',essay:{finalEssayText:'My saved answer stays exact.'},essaySupport:ppt.feedbackSection('Keep this feedback.',''),essayReferences:[
    {name:'A & B <source> "quoted"',url:'https://example.org/a?x=1&y=2',addedByRole:'teacher'},
    {name:'Unsafe',url:'javascript:alert(1)',addedByRole:'student'},
  ],theoryQuestions:[]}]};
  const zip=await JSZip.loadAsync(await ppt.buildStudentPowerpoint(sample));
  const text=await zip.file('ppt/slides/slide3.xml').async('string');
  assert.equal(XMLValidator.validate(text),true);
  assert.ok(text.includes('A &amp; B &lt;source&gt; &quot;quoted&quot;'));
  assert.ok(text.includes('My saved answer stays exact.'));
  assert.ok(!text.includes('Unsafe'));
  const rel=await zip.file('ppt/slides/_rels/slide3.xml.rels').async('string');
  assert.ok(rel.includes('https://example.org/a?x=1&amp;y=2'));
  assert.ok(!rel.includes('javascript:'));
});

const uri=process.env.FOCUS_TEST_MONGO_URI;
test('student and teacher references persist with ownership, submission and school boundaries', {skip:!uri}, async t=>{
  assert.match(uri,/^mongodb:\/\/(127\.0\.0\.1|localhost):\d+\//);
  await mongoose.connect(uri,{dbName:`references_${Date.now()}`});let server;
  try {
    const school=await School.create({name:'References school',xpTrackingStartedAt:new Date()});
    const scoped=fn=>runInSchool(school._id,fn);
    const f=await scoped(async()=>{
      const make=(name,role)=>User.create({name,role,email:`${name}@fixture.invalid`,passwordHash:'synthetic'});
      const student=await make('ReferenceStudent','student');const other=await make('OtherStudent','student');
      const teacher=await User.create({name:'ReferenceTeacher',role:'teacher',email:'teacher@fixture.invalid',passwordHash:'synthetic',assignedStudents:[student._id]});
      const stranger=await make('StrangerTeacher','teacher');const subject=await Subject.create({name:'Reference Business',icon:'business'});
      await Timetable.create({studentId:student._id,day:'Monday',morningSubject:subject._id,afternoonSubject:subject._id,morningTeacherId:teacher._id});
      const mission=await Mission.create({studentId:student._id,subjectId:subject._id,createdBy:teacher._id,title:'Theory',sessionType:'morning',status:'published',draftFormat:'THEORY',questions:[0,1].map(i=>({id:`q${i}`,prompt:`Question ${i}`,answerMode:'short_answer',learningText:'Learn first',options:[],correctIndex:-1}))});
      const essay=await Mission.create({studentId:student._id,subjectId:subject._id,createdBy:teacher._id,title:'Essay',sessionType:'morning',status:'published',draftFormat:'ESSAY_BUILDER'});
      return {student,other,teacher,stranger,subject,mission,essay};
    });
    const foreignSchool=await School.create({name:'Other references school',xpTrackingStartedAt:new Date()});
    const foreign=await runInSchool(foreignSchool._id,()=>User.create({name:'ForeignTeacher',role:'teacher',email:'foreign@fixture.invalid',passwordHash:'synthetic'}));
    server=app.listen(0,'127.0.0.1');await new Promise(resolve=>server.once('listening',resolve));
    async function request(user,method='GET',question=0,body,referenceId='',mission=f.mission) {
      return fetch(`http://127.0.0.1:${server.address().port}/api/${user.role}/missions/${mission._id}/questions/${question}/references${referenceId?'/'+referenceId:''}`,{method,headers:{Authorization:`Bearer ${jwt.sign({sub:String(user._id),role:user.role},process.env.JWT_SECRET||'development-secret')}`,'Content-Type':'application/json'},...(body?{body:JSON.stringify(body)}:{})});
    }
    await t.test('only assigned student and timetable teacher may access',async()=>{
      for(const user of [f.other,f.stranger,foreign]) assert.ok([403,404].includes((await request(user)).status));
      assert.equal((await request(f.student,'POST',9,{name:'Source',url:'https://example.org'})).status,404);
      assert.equal((await request(f.student,'POST',0,{name:'Source',url:'javascript:alert(1)'})).status,400);
    });
    let studentRef,teacherRef;
    await t.test('add/reload per question and prevent removing another author source',async()=>{
      for(const user of [f.student,f.teacher]) {
        const response=await request(user,'POST',0,{name:user.role+' source',url:'https://example.org/'+user.role});
        assert.equal(response.status,200,await response.clone().text());
        const data=await response.json();if(user.role==='student') studentRef=data.references[0];else teacherRef=data.references[1];
      }
      assert.equal((await (await request(f.student)).json()).references.length,2);
      assert.equal((await (await request(f.student,'GET',1)).json()).references.length,0);
      assert.equal((await request(f.student,'DELETE',0,null,teacherRef.id)).status,403);
      assert.equal((await request(f.teacher,'DELETE',0,null,studentRef.id)).status,403);
      assert.equal((await request(f.student,'POST',0,{name:'Essay source',url:'https://example.org/essay'},'',f.essay)).status,200);
      assert.equal((await request(f.student,'POST',1,{name:'Wrong essay question',url:'https://example.org'},'',f.essay)).status,404);
    });
    await t.test('submitted student links lock while teacher additions preserve submitted answers',async()=>{
      const result=await scoped(async()=>{
        const result=await ResultPackage.create({studentId:f.student._id,teacherId:f.teacher._id,subjectId:f.subject._id,missionId:f.mission._id,missionType:'THEORY',meta:{studentName:f.student.name,studentId:String(f.student._id),missionTitle:'Theory',submitTime:new Date()},evidence:{questions:[{studentAnswer:'Unchanged answer'}]}});
        await Mission.updateOne({_id:f.mission._id},{latestResultPackageId:result._id});return result.toObject();
      });
      assert.equal((await request(f.student,'POST',0,{name:'Late source',url:'https://example.org'})).status,409);
      assert.equal((await request(f.student,'DELETE',0,null,studentRef.id)).status,409);
      assert.equal((await (await request(f.student)).json()).editable,false);
      assert.equal((await request(f.teacher,'POST',1,{name:'Review source',url:'https://example.org/review'})).status,200);
      assert.equal((await request(f.teacher,'DELETE',0,null,teacherRef.id)).status,200);
      assert.deepEqual(await scoped(()=>ResultPackage.findById(result._id).lean()),result);
    });
    await t.test('cap remains 20 under concurrent writes and question ids prevent reordered links',async()=>{
      const calls=Array.from({length:24},(_,i)=>request(f.teacher,'POST',1,{name:`Source ${i}`,url:`https://example.org/${i}`}));
      const responses=await Promise.all(calls);assert.equal(responses.filter(r=>r.status===200).length,19);
      assert.equal(responses.filter(r=>r.status===409).length,5);
      await scoped(()=>Mission.updateOne({_id:f.mission._id},{$set:{'questions.1.id':'replacement-question'}}));
      assert.equal((await (await request(f.teacher,'GET',1)).json()).references.length,0);
      assert.equal((await request(f.teacher,'POST',1,{name:'Replacement question source',url:'https://example.org/new'})).status,200);
    });
  } finally {if(server) await new Promise(resolve=>server.close(resolve));await mongoose.connection.dropDatabase();await mongoose.disconnect();}
});
