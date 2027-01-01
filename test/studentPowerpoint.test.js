/**
 * WHAT: Checks section-editable PowerPoint exports and teacher access boundaries.
 * WHY: Downloaded work must preserve student answers, actual teaching and unit
 * isolation without flattening slides or mutating qualification progress.
 * HOW: Inspect the real OOXML package and use authenticated disposable Mongo
 * fixtures when FOCUS_TEST_MONGO_URI is explicitly configured for localhost.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const JSZip = require('jszip');
const { XMLValidator } = require('fast-xml-parser');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const service = require('../src/services/studentPowerpoint.service');
const { runInSchool } = require('../src/utils/schoolScope');
const School = require('../src/models/School');
const User = require('../src/models/User');
const Subject = require('../src/models/Subject');
const Timetable = require('../src/models/Timetable');
const Unit = require('../src/models/Unit');
const Mission = require('../src/models/Mission');
const ResultPackage = require('../src/models/ResultPackage');
const QuestionEvidenceFile = require('../src/models/QuestionEvidenceFile');
const archiveService = require('../src/services/studentWorkArchive.service');
const { PDFParse } = require('pdf-parse');
const { createHash } = require('node:crypto');
const app = require('../src/app');

function report(answer = 'My original words & <example>.') {
  return { taskCode: 'P1', subject: { name: 'Business' }, unit: { title: 'Unit 11' },
    criterionWording: 'Explain online business.', essay: { finalEssayText: answer },
    essaySupport: service.feedbackSection('Keep your example and explain the benefit.', 'Hidden learning'),
    theoryQuestions: [{ questionIndex: 0, prompt: 'Why offer an online shop?', studentAnswer: 'Customers can buy at any time.',
      support: service.feedbackSection('', 'Think about customer opening hours.') }] };
}
test('criteria order is numerical Pass, Merit, Distinction including later codes', () => {
  assert.deepEqual(service.sortCodes(['D2','P10','M4','P2','M1','P1','D1','P1']), ['P1','P2','P10','M1','M4','D1','D2']);
});
test('support preserves teacher feedback or actual saved Learn First instructions', () => {
  const mission = { questions: [{ learningText: 'Question learning', correctAnswer: 'Do not reveal this' }],
    draftJson: { builder: { sentences: [{ learnFirst: { title: 'Start here', bullets: ['Teaching bullet'] }, answer: 'Do not reveal this either' }] } } };
  assert.equal(service.learnFirstText(mission, 0), 'Question learning');
  assert.equal(service.learnFirstText(mission), 'Start here\n\nTeaching bullet\n\nQuestion learning');
  assert.equal(service.learnFirstText({ draftJson: { sentences: [{ learnFirst: { title: 'Legacy teaching', bullets: ['Legacy instruction'] } }] } }), 'Legacy teaching\n\nLegacy instruction');
  assert.deepEqual(service.feedbackSection('', service.learnFirstText(mission, 0)), { label: 'LEARN FIRST', text: 'Question learning' });
  assert.deepEqual(service.feedbackSection('Teacher wording', 'Learning', 'Add an example'), { label: 'TEACHER FEEDBACK', text: 'Teacher wording\n\nNext time: Add an example' });
  assert.equal(service.feedbackSection('', 'Learning', 'Keep this advice').label, 'TEACHER FEEDBACK');
  assert.equal(service.feedbackSection('', '').text, 'Learn First instructions have not been added for this task.');
});
test('long answers and support paginate losslessly rather than clipping', () => {
  const answer = ('My exact answer.\nSecond line, with café and £20. ').repeat(100);
  const comment = 'Actual saved support. '.repeat(100);
  const sample = report(answer);
  sample.essaySupport.text = comment;
  sample.theoryQuestions = [];
  const slides = service.portfolioSlides({ student: { name: 'Preview Student' }, reports: [sample] }).slice(2);
  assert.ok(slides.length > 1);
  assert.equal(slides.map(slide => slide.answer.text).join(''), answer);
  assert.equal(slides.map(slide => slide.sections.find(section => section.name === 'Teacher feedback').text).join(''), comment);
});
test('references stay in a compact footer without splitting ordinary feedback or replacing image space', () => {
  const sample = report();
  const feedback = 'You identified that Amazon operates online and that products are delivered to customers. However, the answer does not explain enough about how Amazon actually operates online. Next time, explain that customers can search and browse products, compare items, place orders, make payments online and have products delivered.';
  sample.essaySupport.text = feedback;
  sample.essayReferences = [{ name: 'Further reading: About Amazon UK - Amazon Stores', url: 'https://example.org/amazon', addedByRole: 'teacher' }];
  sample.theoryQuestions = [];
  const slides = service.portfolioSlides({ student: { name: 'Preview Student' }, reports: [sample], copyLabel: 'Student copy' }).slice(2);
  assert.equal(slides.length, 1, 'A reference must not create a near-empty feedback continuation');
  const slide = slides[0];
  assert.equal(slide.sections.find(item => item.name === 'Teacher feedback').text, feedback);
  assert.equal(slide.answer.text, sample.essay.finalEssayText);
  assert.ok(slide.improvement);
  assert.ok(slide.sections.some(item => item.name === 'Own example or evidence area'));
  assert.ok(!slide.sections.some(item => item.kind === 'reference'));
  assert.equal(slide.references[0].text, `Reference: ${sample.essayReferences[0].name}`);
  assert.equal(slide.references[0].hyperlink, sample.essayReferences[0].url);
  assert.ok(slide.references[0].y >= 640);
  assert.ok(slide.references[0].y + slide.references[0].h <= 670);
});
test('long source names and reference overflow remain complete and clear of editable work and the page footer', () => {
  const sample = report('Exact student answer.');
  sample.essayReferences = Array.from({length: 20}, (_, index) => ({name: `${index} ${'W'.repeat(157)}`, url: `https://example.org/source?item=${index}&view=full`}));
  sample.theoryQuestions = [];
  const slides = service.portfolioSlides({student: {name: 'Preview Student'}, reports: [sample], copyLabel: 'Student copy'}).slice(2);
  assert.deepEqual(slides.flatMap(slide => slide.references.map(ref => ref.hyperlink)), sample.essayReferences.map(ref => ref.url));
  assert.deepEqual(slides.flatMap(slide => slide.references.map(ref => ref.text.replaceAll('\n', ''))), sample.essayReferences.map(ref => `Reference: ${ref.name}`), 'Never shorten a source name to fit');
  assert.equal(slides.map(slide => slide.answer.text).join(''), 'Exact student answer.');
  for (const slide of slides) {
    let bottom = 0;
    for (const ref of slide.references) {
      assert.ok(ref.y >= bottom);
      assert.ok(ref.y + ref.h <= 670);
      for (const item of slide.sections.filter(item => ['Improvement area','Own example or evidence area'].includes(item.name))) {
        assert.ok(item.h > 60);
        assert.ok(item.y + item.h < ref.y);
      }
      assert.ok(slide.improvement.y + slide.improvement.h < ref.y);
      bottom = ref.y + ref.h;
    }
  }
});
test('footer references are native editable PowerPoint hyperlinks attached to the correct question', async () => {
  const sample = report();
  sample.essayReferences = [{name: 'Essay source & details', url: 'https://example.org/essay?a=1&b=2'}];
  sample.theoryQuestions[0].references = [{name: 'Theory source', url: 'https://example.org/theory'}];
  const zip = await JSZip.loadAsync(await service.buildStudentPowerpoint({student: {name: 'Preview Student'}, reports: [sample], copyLabel: 'Student copy'}));
  for (const [number, label, target, excluded] of [[3, 'Essay source &amp; details', 'https://example.org/essay?a=1&amp;b=2', 'https://example.org/theory'], [4, 'Theory source', 'https://example.org/theory', 'https://example.org/essay']]) {
    const slide = await zip.file(`ppt/slides/slide${number}.xml`).async('string');
    const rels = await zip.file(`ppt/slides/_rels/slide${number}.xml.rels`).async('string');
    assert.equal(XMLValidator.validate(slide), true);
    assert.equal(XMLValidator.validate(rels), true);
    assert.ok(slide.includes(`Reference: ${label}`));
    assert.match(slide, /<p:cNvPr[^>]+name="Reference:[^"]+">\s*<a:hlinkClick r:id="reference1"/);
    assert.match(slide, /<a:rPr[^>]*>[^]*?<a:hlinkClick r:id="reference1"/);
    assert.ok(rels.includes(`Target="${target}" TargetMode="External"`));
    assert.ok(!rels.includes(excluded));
    assert.ok(slide.includes('My improved answer (editable)'));
    assert.ok(slide.includes('Teacher feedback') || slide.includes('Learn First instructions'));
    assert.ok(slide.includes('Own example or evidence area'));
    assert.ok(!slide.includes('Reference card:'));
  }
  const instructions = await zip.file('ppt/slides/slide2.xml').async('string');
  assert.ok(instructions.includes('OPEN MY REFERENCES'));
  assert.ok(instructions.includes('right-click the reference and choose Open Hyperlink'));
});
test('real PowerPoint contains independent named PNG sections and native answer text', async () => {
  const bytes = await service.buildStudentPowerpoint({ student: { name: 'Preview Student' }, reports: [report()] });
  const zip = await JSZip.loadAsync(bytes);
  const slides = Object.keys(zip.files).filter(name => /^ppt\/slides\/slide\d+\.xml$/.test(name));
  assert.equal(slides.length, 4);
  for (const name of Object.keys(zip.files).filter(name => /\.(xml|rels)$/.test(name))) {
    assert.equal(XMLValidator.validate(await zip.file(name).async('string')), true, name);
  }
  const essay = await zip.file('ppt/slides/slide3.xml').async('string');
  assert.equal((essay.match(/<p:pic>/g) || []).length, 6);
  assert.equal((essay.match(/<p:sp>/g) || []).length, 1);
  assert.equal((essay.match(/<p:grpSp>/g) || []).length, 0);
  for (const name of ['Original answer panel','Improvement area','Teacher feedback','Own example or evidence area','Student answer (editable)']) assert.ok(essay.includes(name), name);
  assert.ok(essay.includes('My original words &amp; &lt;example&gt;.'));
  assert.ok(!essay.includes('Hidden learning'));
  const theory = await zip.file('ppt/slides/slide4.xml').async('string');
  assert.ok(theory.includes('Learn First instructions'));
  assert.ok(theory.includes('Think about customer opening hours.'));
  for (const name of Object.keys(zip.files).filter(name => /\.png$/.test(name))) {
    const png = await zip.file(name).async('nodebuffer');
    assert.equal(png.subarray(1,4).toString(), 'PNG');
    assert.ok(png.readUInt32BE(16) < 1920 || png.readUInt32BE(20) < 1080, 'No flattened full slide image');
  }
});

test('own student copy uses submitted teaching and cannot expose later mission drafts or another attempt references', () => {
  const result={id:'original-result',missionType:'ESSAY_BUILDER',meta:{studentName:'Student',missionTitle:'Saved title',taskCodes:['P1']},evidence:{finalEssayText:'Exact original answer'}};
  const mission={latestResultPackageId:'later-result',draftJson:{criterionWording:'Private new draft wording',sentences:[{learnFirst:{bullets:['Private unpublished teaching']}}]},questionReferences:[{questionIndex:0,name:'Later attempt source',url:'https://example.org/later'}]};
  const copy=service.resultPortfolio(result,mission);
  assert.equal(copy.reports[0].criterionWording,'Saved title');
  assert.deepEqual(copy.reports[0].essayReferences,[]);
  assert.ok(!copy.reports[0].essaySupport.text.includes('Private unpublished teaching'));
  assert.equal(copy.reports[0].essay.finalEssayText,'Exact original answer');
});

const uri = process.env.FOCUS_TEST_MONGO_URI;
test('authenticated export isolates assigned students, subjects, schools and units without writes', { skip: !uri }, async t => {
  assert.match(uri, /^mongodb:\/\/(127\.0\.0\.1|localhost):\d+\//);
  await mongoose.connect(uri, { dbName: `student_pptx_${Date.now()}` });
  let server;
  try {
    const school = await School.create({ name: 'PowerPoint fixture school', xpTrackingStartedAt: new Date() });
    const scoped = fn => runInSchool(school._id, fn);
    const f = await scoped(async () => {
      const makeUser = (name, role) => User.create({ name, role, email: `${name.replace(/ /g,'')}@fixture.invalid`, passwordHash: 'synthetic' });
      const student = await makeUser('Preview Student', 'student');
      const other = await makeUser('Unassigned Student', 'student');
      const teacher = await User.create({ name: 'Preview Teacher', role: 'teacher', email: 'teacher@fixture.invalid', passwordHash: 'synthetic', assignedStudents: [student._id] });
      const subject = await Subject.create({ name: 'Business', icon: 'business', requiredCertificationTaskCodes: ['P1','M1','D2'] });
      const hidden = await Subject.create({ name: 'Hidden Subject', icon: 'hidden' });
      await Timetable.create({ studentId: student._id, day: 'Monday', morningSubject: subject._id, afternoonSubject: hidden._id, morningTeacherId: teacher._id });
      for (const number of [11,12]) {
        const unit = await Unit.create({ subjectId: subject._id, title: number === 11 ? 'Business Online' : 'Business Growth', unitNumber: number, reportTaskCodes: number === 11 ? ['P1','P2','P3','P4','P5','P6','P7','M1','M2','M3','D1','D2'] : ['P1'] });
        const mission = await Mission.create({ studentId: student._id, subjectId: subject._id, unitId: unit._id, createdBy: teacher._id, title: `Unit ${number} essay`, sessionType: 'morning', status: 'published', taskCodes: ['P1'], taskFocusAssignedAt: new Date(), draftFormat: 'ESSAY_BUILDER', questions: [],
          questionReferences: [{questionIndex:0,name:`Unit ${number} saved reference`,url:`https://example.org/unit${number}`,addedBy:student._id,addedByRole:'student'}],
          draftJson: { builder: { sentences: [{ learnFirst: { title: 'Learn First', bullets: [`Actual Unit ${number} teaching`] } }] } } });
        const result = await ResultPackage.create({ studentId: student._id, subjectId: subject._id, teacherId: teacher._id, missionId: mission._id, missionType: 'ESSAY_BUILDER', meta: { studentName: student.name, studentId: String(student._id), missionTitle: mission.title, submitTime: new Date() }, evidence: { finalEssayText: `Exact Unit ${number} student answer.`, finalWordCount: 5, perSentence: [{ learnFirstBullets: [`Submitted Unit ${number} teaching snapshot`] }], teacherReviewStatus: 'scored', teacherReview: { scoreCorrect: 80, scoreTotal: 100, scorePercent: 80, teacherFeedback: number === 11 ? 'Saved Unit 11 feedback.' : '' } } });
        await Mission.updateOne({ _id: mission._id }, { latestResultPackageId: result._id });
        if (number === 11) {
          for (const [label,count,sequence] of [['Q5',5,''],['Q8',8,''],['Assessment A',10,'A'],['Assessment B',10,'B']]) {
            const questions = Array.from({length:count}, (_,index) => ({prompt:`${label} question ${index+1}`,options:['A','B','C','D'],correctIndex:0}));
            const objective = await Mission.create({studentId:student._id,subjectId:subject._id,unitId:unit._id,createdBy:teacher._id,title:label,sessionType:'morning',status:'published',taskCodes:['P1'],taskFocusAssignedAt:new Date(),draftFormat:'QUESTIONS',questions,assessmentSequenceByTaskCode:sequence?{P1:sequence}:{}});
            const objectiveResult = await ResultPackage.create({studentId:student._id,subjectId:subject._id,teacherId:teacher._id,missionId:objective._id,missionType:'QUESTIONS',meta:{studentName:student.name,studentId:String(student._id),missionTitle:label,subject:'Business',taskCodes:['P1'],submitTime:new Date(),score:{correct:count,total:count,percent:100}},evidence:{questions:questions.map(q=>({questionText:q.prompt,options:q.options,selectedIndex:0,correctIndex:0,isCorrect:true}))}});
            await Mission.updateOne({_id:objective._id},{latestResultPackageId:objectiveResult._id,latestScoreTotal:count,latestScorePercent:100});
          }
        }
        if (number === 12) {
          const questions = [0,1].map(index => ({ prompt: `Theory question ${index + 1}`, answerMode: 'short_answer', learningText: `Current learning ${index + 1}`, options: [], correctIndex: -1 }));
          const theory = await Mission.create({ studentId: student._id, subjectId: subject._id, unitId: unit._id, createdBy: teacher._id, title: 'Unit 12 theory', sessionType: 'morning', status: 'published', taskCodes: ['P1'], taskFocusAssignedAt: new Date(), draftFormat: 'THEORY', questions });
          const theoryResult = await ResultPackage.create({ studentId: student._id, subjectId: subject._id, teacherId: teacher._id, missionId: theory._id, missionType: 'THEORY', meta: { studentName: student.name, studentId: String(student._id), missionTitle: theory.title, submitTime: new Date() }, evidence: { questions: questions.map((q,index) => ({ questionText: q.prompt, studentAnswer: `Original theory answer ${index + 1}`, learnFirst: `Submitted theory learning ${index + 1}`, teacherFeedback: index === 1 ? 'Actual question 2 feedback' : '' })) } });
          await Mission.updateOne({ _id: theory._id }, { latestResultPackageId: theoryResult._id });
          const original = await archiveService.buildOverviewPdf({student:{name:student.name},subject:{name:subject.name},unit,downloadedOn:'2026-12-05',reports:[]});
          for (let index=0;index<2;index++) {
            const upload = new mongoose.mongo.GridFSBucket(mongoose.connection.db,{bucketName:'questionEvidence'}).openUploadStream('same-name.pdf');
            await new Promise((resolve,reject)=>{upload.on('finish',resolve);upload.on('error',reject);upload.end(original);});
            await QuestionEvidenceFile.create({originalFileName:'same-name.pdf',mimeType:'application/pdf',detectedType:'pdf',fileSize:original.length,fileHash:createHash('sha256').update(original).digest('hex'),storageFileId:upload.id,uploadedBy:student._id,uploadedByRole:'student',studentId:student._id,subjectId:subject._id,missionId:theory._id,questionId:'q1',questionIndex:0,resultPackageId:theoryResult._id,status:'submitted'});
          }
        }
      }
      return { student, other, teacher };
    });
    const foreignSchool = await School.create({ name: 'Other fixture school', xpTrackingStartedAt: new Date() });
    const foreignStudent = await runInSchool(foreignSchool._id, () => User.create({ name: 'Foreign Student', role: 'student', email: 'foreign@fixture.invalid', passwordHash: 'synthetic' }));
    const before = await scoped(async () => ({ users: await User.find().lean(), missions: await Mission.find().lean(), results: await ResultPackage.find().lean() }));
    server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    async function request(studentId, user = f.teacher, resource = 'consolidation.pptx') {
      return fetch(`http://127.0.0.1:${server.address().port}/api/teacher/students/${studentId}/${resource}`, { headers: user ? { Authorization: `Bearer ${jwt.sign({ sub: String(user._id), role: user.role }, process.env.JWT_SECRET || 'development-secret')}` } : {} });
    }
    await t.test('requires signed-in teacher and a valid, assigned, same-school student', async () => {
      for (const [id,user,status] of [[f.student._id,null,401],[f.student._id,f.student,403],['invalid',f.teacher,422],[f.other._id,f.teacher,403],[foreignStudent._id,f.teacher,403]]) {
        for (const resource of ['consolidation.pptx','task-focus-work.zip','teacher-copy.pdf']) {
          const response = await request(id,user,resource);
          assert.equal(response.status,status,await response.text());
        }
      }
    });
    await t.test('downloads only current authorized work, preserving two different P1 units and feedback fallback', async () => {
      const response = await request(f.student._id);
      assert.equal(response.status,200);
      assert.equal(response.headers.get('content-type'), service.MIME);
      assert.match(response.headers.get('content-disposition'), /\.pptx"$/);
      assert.match(response.headers.get('cache-control'), /no-store/);
      const zip = await JSZip.loadAsync(Buffer.from(await response.arrayBuffer()));
      const pages = await Promise.all(Object.keys(zip.files).filter(name => /^ppt\/slides\/slide\d+\.xml$/.test(name)).map(name => zip.file(name).async('string')));
      const text = pages.join('\n');
      assert.ok(text.includes('Student copy'));assert.ok(text.includes('My improved answer (editable)'));
      for (const expected of ['Exact Unit 11 student answer.','Exact Unit 12 student answer.','Saved Unit 11 feedback.','Submitted Unit 12 teaching snapshot','Original theory answer 1','Submitted theory learning 1','Original theory answer 2','Actual question 2 feedback']) assert.ok(text.includes(expected), expected);
      assert.ok(!text.includes('Actual Unit 11 teaching'));
      assert.ok(!text.includes('Current learning'));
      assert.ok(!text.includes('Submitted theory learning 2'));
      assert.ok(!text.includes('Hidden Subject'));
      const relationships=(await Promise.all(Object.keys(zip.files).filter(name=>/^ppt\/slides\/_rels\//.test(name)&&!zip.files[name].dir).map(name=>zip.file(name).async('string')))).join('');
      for(const number of [11,12]) assert.ok(relationships.includes(`https://example.org/unit${number}`), 'Saved mission references reach the downloadable PowerPoint');
      const after = await scoped(async () => ({ users: await User.find().lean(), missions: await Mission.find().lean(), results: await ResultPackage.find().lean() }));
      assert.deepEqual(after,before);
    });
    await t.test('teacher copy is a static PDF covering both exact units without changing records', async () => {
      const response=await request(f.student._id,f.teacher,'teacher-copy.pdf');
      assert.equal(response.status,200,await response.clone().text());
      assert.equal(response.headers.get('content-type'),'application/pdf');
      assert.match(response.headers.get('cache-control'),/no-store/);
      const bytes=Buffer.from(await response.arrayBuffer());
      assert.ok(bytes.subarray(0,5).equals(Buffer.from('%PDF-')));
      assert.ok(!bytes.includes(Buffer.from('/AcroForm')));
      const { PDFParse }=require('pdf-parse');const parser=new PDFParse({data:bytes});
      let text;try{text=(await parser.getText()).text;}finally{await parser.destroy();}
      for(const expected of ['Teacher copy','Business Online','Business Growth','Exact Unit 11 student answer.','Exact Unit 12 student answer.','Saved Unit 11 feedback.','Original theory answer 1','Downloaded:']) assert.ok(text.includes(expected),expected);
      assert.ok(!text.includes('Hidden Subject'));
      assert.deepEqual(await scoped(async()=>({users:await User.find().lean(),missions:await Mission.find().lean(),results:await ResultPackage.find().lean()})),before);
      if(process.env.FOCUS_TEACHER_PDF_SAMPLE_PATH) await require('node:fs/promises').writeFile(process.env.FOCUS_TEACHER_PDF_SAMPLE_PATH,bytes);
    });
    await t.test('PDF ZIP includes dated unit roots, exact folder names, PDFs, both assessments and original uploads without writes',async()=>{
      const response=await request(f.student._id,f.teacher,'task-focus-work.zip');
      assert.equal(response.status,200);
      assert.equal(response.headers.get('content-type'),'application/zip');
      assert.match(response.headers.get('cache-control'),/no-store/);
      assert.match(response.headers.get('content-disposition'),/\.zip$/);
      const bytes=Buffer.from(await response.arrayBuffer());
      const zip=await JSZip.loadAsync(bytes);
      const roots=Object.keys(zip.files).filter(name=>zip.files[name].dir&&name.split('/').length===2);
      assert.equal(roots.length,2);
      for(const number of [11,12]) {
        const root=roots.find(name=>name.includes(`Unit ${number}`));
        assert.match(root,/^Preview Student - Business - Unit \d+ - Business (Online|Growth) - \d{4}-\d{2}-\d{2}\/$/);
        assert.ok(zip.file(root+'Student Task Focus Work Report.pdf'));
        for(const stage of new Set(archiveService.STAGES.map(s=>s.folder))) assert.ok(zip.files[root+'P1/'+stage+'/']);
        const parser=new PDFParse({data:await zip.file(root+'P1/Focus Work Report.pdf').async('nodebuffer')});
        try { const text=(await parser.getText()).text; assert.ok(text.includes(`Exact Unit ${number} student answer.`)); assert.ok(!text.includes(`Exact Unit ${number===11?12:11} student answer.`)); }
        finally {await parser.destroy();}
      }
      const root11=roots.find(name=>name.includes('Unit 11'));
      for(const code of ['P1','P2','P3','P4','P5','P6','P7','M1','M2','M3','D1','D2']) assert.ok(zip.file(root11+code+'/Focus Work Report.pdf'),code);
      for(const name of ['Q5 Multiple Choice Question Evidence/Q5 Evidence.pdf','Q8 Multiple Choice Question Evidence/Q8 Evidence.pdf','Essay Multiple Choice Question Evidence/Essay Evidence.pdf','Assessment Evidence/Assessment A Evidence.pdf','Assessment Evidence/Assessment B Evidence.pdf']) assert.ok(zip.file(root11+'P1/'+name),name);
      const root12=roots.find(name=>name.includes('Unit 12'));
      for(const name of ['Theory Evidence.pdf','Question 1 - same-name.pdf','Question 1 - same-name (2).pdf']) assert.ok(zip.file(root12+'P1/Theory Evidence/'+name),name);
      for(const entry of Object.values(zip.files).filter(entry=>!entry.dir)) assert.equal((await entry.async('nodebuffer')).subarray(0,5).toString(),'%PDF-');
      assert.deepEqual(await scoped(async()=>({users:await User.find().lean(),missions:await Mission.find().lean(),results:await ResultPackage.find().lean()})),before);
      if(process.env.FOCUS_ARCHIVE_SAMPLE_PATH) await require('node:fs/promises').writeFile(process.env.FOCUS_ARCHIVE_SAMPLE_PATH,bytes);
    });
    await t.test('editable teacher copy is scoped to exactly one unit and criterion', async () => {
      const mission=await scoped(()=>Mission.findOne({title:'Unit 11 essay'}).lean());
      const resource=`subjects/${mission.subjectId}/task-focus/P1/student-copy.pptx?unitId=${mission.unitId}`;
      const response=await request(f.student._id,f.teacher,resource);
      assert.equal(response.status,200,await response.clone().text());
      const zip=await JSZip.loadAsync(Buffer.from(await response.arrayBuffer()));
      const text=(await Promise.all(Object.keys(zip.files).filter(name=>/^ppt\/slides\/slide\d+\.xml$/.test(name)).map(name=>zip.file(name).async('string')))).join('');
      assert.ok(text.includes('Student copy'));assert.ok(text.includes('Exact Unit 11 student answer.'));
      assert.ok(!text.includes('Exact Unit 12 student answer.'));
      assert.ok(text.includes('Saved Unit 11 feedback.'));
      assert.equal((await request(f.other._id,f.teacher,resource)).status,403);
    });
    await t.test('student downloads only their own exact result with editable text and linked references', async () => {
      async function own(resultId,user) {
        return fetch(`http://127.0.0.1:${server.address().port}/api/student/results/${resultId}/student-copy.pptx`,{headers:user?{Authorization:`Bearer ${jwt.sign({sub:String(user._id),role:user.role},process.env.JWT_SECRET||'development-secret')}`}:{}});
      }
      for(const title of ['Unit 11 essay','Unit 12 theory']) {
        const mission=await scoped(()=>Mission.findOne({title}).lean());
        const response=await own(mission.latestResultPackageId,f.student);
        assert.equal(response.status,200,await response.clone().text());
        assert.equal(response.headers.get('content-type'),service.MIME);assert.match(response.headers.get('cache-control'),/no-store/);
        const bytes=Buffer.from(await response.arrayBuffer());const zip=await JSZip.loadAsync(bytes);
        const text=(await Promise.all(Object.keys(zip.files).filter(name=>/^ppt\/slides\/slide\d+\.xml$/.test(name)).map(name=>zip.file(name).async('string')))).join('');
        assert.ok(text.includes('Student answer (editable)'));assert.ok(text.includes('My improved answer (editable)'));assert.ok(text.includes('Student copy'));
        assert.ok(!text.includes('Hidden Subject'));
        if(title.includes('essay')) {
          assert.ok(text.includes('Exact Unit 11 student answer.'));assert.ok(text.includes('Saved Unit 11 feedback.'));
          const rels=(await Promise.all(Object.keys(zip.files).filter(name=>/slides\/_rels\/.*rels$/.test(name)).map(name=>zip.file(name).async('string')))).join('');
          assert.ok(rels.includes('https://example.org/unit11'));
          if(process.env.FOCUS_STUDENT_COPY_SAMPLE_PATH) await require('node:fs/promises').writeFile(process.env.FOCUS_STUDENT_COPY_SAMPLE_PATH,bytes);
        } else {
          assert.ok(text.includes('Original theory answer 1'));assert.ok(text.includes('Submitted theory learning 1'));
          assert.ok(!text.includes('My first P1 answer'));
        }
        for(const [user,status] of [[null,401],[f.other,403],[foreignStudent,404],[f.teacher,403]]) {
          assert.equal((await own(mission.latestResultPackageId,user)).status,status);
        }
      }
      assert.deepEqual(await scoped(async()=>({users:await User.find().lean(),missions:await Mission.find().lean(),results:await ResultPackage.find().lean()})),before);
    });
    await t.test('student unit exports stay self-only and never combine identical P1 codes',async()=>{
      const eleven=await scoped(()=>Mission.findOne({title:'Unit 11 essay'}).lean());
      const twelve=await scoped(()=>Mission.findOne({title:'Unit 12 theory'}).lean());
      async function own(path,user) {
        return fetch(`http://127.0.0.1:${server.address().port}/api/student/subjects/${eleven.subjectId}/${path}`,{headers:user?{Authorization:`Bearer ${jwt.sign({sub:String(user._id),role:user.role},process.env.JWT_SECRET||'development-secret')}`}:{}});
      }
      const index=await own('results-units',f.student);
      assert.equal(index.status,200,await index.clone().text());
      const {units}=await index.json();
      assert.deepEqual(units.find(u=>u.unitNumber===11).criteria.map(c=>c.code),['P1','P2','P3','P4','P5','P6','P7','M1','M2','M3','D1','D2']);
      assert.deepEqual(units.find(u=>u.unitNumber===12).criteria.map(c=>c.code),['P1']);
      assert.deepEqual(units.find(u=>u.unitNumber===11).assessmentProgress,{totalAssessments:2,completedAssessments:2,averageScore:100,completionPercentage:100});
      assert.equal(units.find(u=>u.unitNumber===12).assessmentProgress,null);
      assert.ok(units.find(u=>u.unitNumber===11).resultIds.includes(String(eleven.latestResultPackageId)));
      assert.ok(!units.find(u=>u.unitNumber===11).resultIds.includes(String(twelve.latestResultPackageId)));
      for(const [mission,expected,excluded] of [[eleven,'Exact Unit 11 student answer.','Exact Unit 12 student answer.'],[twelve,'Original theory answer 1','Exact Unit 11 student answer.']]){
        const path=`units/${mission.unitId}/student-copy.pptx`;
        const response=await own(path,f.student);
        assert.equal(response.status,200,await response.clone().text());
        assert.match(response.headers.get('cache-control'),/no-store/);
        const zip=await JSZip.loadAsync(Buffer.from(await response.arrayBuffer()));
        const text=(await Promise.all(Object.keys(zip.files).filter(name=>/^ppt\/slides\/slide\d+\.xml$/.test(name)).map(name=>zip.file(name).async('string')))).join('');
        assert.ok(text.includes(expected));assert.ok(!text.includes(excluded));
        assert.ok(text.includes('My improved answer (editable)'));assert.ok(text.includes('Student answer (editable)'));
        assert.ok(!text.includes('(editable) (editable)'));
        // Only student answers and improvement fields remain native text;
        // references stay clickable image sections.
        assert.ok(!/Reference:[^"]*\(editable\)/.test(text));
        for(const [user,status] of [[null,401],[f.other,404],[foreignStudent,404],[f.teacher,403]]) assert.equal((await own(path,user)).status,status);
      }
      assert.deepEqual(await scoped(async()=>({users:await User.find().lean(),missions:await Mission.find().lean(),results:await ResultPackage.find().lean()})),before);
    });
    await t.test('private improvement saves are self-only and never change result or presentation',async()=>{
      const mission=await scoped(()=>Mission.findOne({title:'Unit 12 theory'}).lean());
      const resultId=mission.latestResultPackageId;
      const url=`http://127.0.0.1:${server.address().port}/api/student/results/${resultId}/improvement-draft`;
      const req=(user,answers)=>fetch(url,{method:answers===undefined?'GET':'PUT',headers:{...(user?{Authorization:`Bearer ${jwt.sign({sub:String(user._id),role:user.role},process.env.JWT_SECRET||'development-secret')}`}:{}),'Content-Type':'application/json'},...(answers===undefined?{}:{body:JSON.stringify({answers})})});
      const original=await scoped(()=>ResultPackage.findById(resultId).lean());
      assert.equal((await req(f.student)).status,200);
      const saved=await req(f.student,[{index:0,text:'My separate improved practice answer.'}]);
      assert.equal(saved.status,200,await saved.clone().text());
      assert.deepEqual((await(await req(f.student)).json()).answers,[{index:0,text:'My separate improved practice answer.'}]);
      assert.equal((await req(f.student,[{index:99,text:'invalid'}])).status,422);
      for(const [user,status] of [[null,401],[f.other,403],[foreignStudent,404],[f.teacher,403]]){
        assert.equal((await req(user)).status,status);
        assert.equal((await req(user,[{index:0,text:'unauthorized'}])).status,status);
      }
      const response=await fetch(`http://127.0.0.1:${server.address().port}/api/student/subjects/${mission.subjectId}/units/${mission.unitId}/student-copy.pptx`,{headers:{Authorization:`Bearer ${jwt.sign({sub:String(f.student._id),role:'student'},process.env.JWT_SECRET||'development-secret')}`}});
      assert.equal(response.status,200);
      const zip=await JSZip.loadAsync(Buffer.from(await response.arrayBuffer()));
      const xml=(await Promise.all(Object.keys(zip.files).filter(name=>/^ppt\/slides\/slide\d+\.xml$/.test(name)).map(name=>zip.file(name).async('string')))).join('');
      assert.match(xml,/Original theory answer 1/);
      assert.doesNotMatch(xml,/My separate improved practice answer/);
      assert.deepEqual(await scoped(()=>ResultPackage.findById(resultId).lean()),original);
      assert.deepEqual(await scoped(async()=>({users:await User.find().lean(),missions:await Mission.find().lean(),results:await ResultPackage.find().lean()})),before);
      // Save blank clears only the private draft text.
      assert.equal((await req(f.student,[])).status,200);
      assert.deepEqual((await(await req(f.student)).json()).answers,[]);
    });
    await t.test('pending redo exports a status PDF and excludes older answers and uploads',async()=>{
      await scoped(async()=>{
        const old=await Mission.findOne({draftFormat:'THEORY'}).lean();
        const {_id,createdAt,updatedAt,__v,latestResultPackageId,...fields}=old;
        await Mission.create({...fields,title:'Pending theory redo',taskFocusAssignedAt:new Date(Date.now()+1000),questions:old.questions});
      });
      const response=await request(f.student._id,f.teacher,'task-focus-work.zip');
      assert.equal(response.status,200);
      const zip=await JSZip.loadAsync(Buffer.from(await response.arrayBuffer()));
      const theoryFiles=Object.keys(zip.files).filter(name=>name.includes('Unit 12')&&name.includes('/Theory Evidence/')&&!zip.files[name].dir);
      assert.equal(theoryFiles.length,1);
      assert.ok(theoryFiles[0].endsWith('/Theory - Evidence Status.pdf'));
    });
  } finally {
    if (server) await new Promise(resolve => server.close(resolve));
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
});
