/**
 * WHAT: Verifies criterion LO and teacher learning links in real essay routes.
 * WHY: Guidance must match its Task Focus and survive reopening without leaking
 * teacher comments, crossing schools, or changing learner work/progression.
 * HOW: Exercise authenticated HTTP routes against a disposable loopback Mongo.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const School = require('../src/models/School');
const User = require('../src/models/User');
const Subject = require('../src/models/Subject');
const Mission = require('../src/models/Mission');
const Unit = require('../src/models/Unit');
const Criterion = require('../src/models/Criterion');
const CriterionReportDraft = require('../src/models/CriterionReportDraft');
const { runInSchool } = require('../src/utils/schoolScope');
const { normalizeLearningResourceUrl } = require('../src/services/essayContext.service');
const app = require('../src/app');
const uri = process.env.FOCUS_TEST_MONGO_URI;

test('learning links reject executable, credentialed, malformed and oversized URLs', () => {
  for (const url of ['javascript:alert(1)', 'data:text/html,test', 'file:///etc/passwd',
    'https://name:secret@example.test', 'not a url', `https://example.test/${'a'.repeat(2048)}`]) {
    assert.equal(normalizeLearningResourceUrl(url), '');
    assert.throws(() => normalizeLearningResourceUrl(url, { strict: true }), { statusCode: 400 });
  }
  assert.equal(normalizeLearningResourceUrl(' https://example.test/lesson?q=1#part '), 'https://example.test/lesson?q=1#part');
  assert.equal(normalizeLearningResourceUrl(''), '');
});

test('essay LO, teacher link and access boundaries persist through normal HTTP workflows', { skip: !uri }, async t => {
  assert.match(uri, /^mongodb:\/\/(127\.0\.0\.1|localhost):\d+\//);
  await mongoose.connect(uri, { dbName: `essay_context_${Date.now()}` });
  let server;
  try {
    const school = await School.create({ name: 'Essay fixture school', xpTrackingStartedAt: new Date() });
    const fixture = await runInSchool(school._id, async () => {
      const createUser = (name, role) => User.create({ name, email: `${name}@fixture.invalid`, passwordHash: 'synthetic', role });
      const teacher = await createUser('teacher', 'teacher');
      const student = await createUser('student', 'student');
      const otherStudent = await createUser('other-student', 'student');
      const otherTeacher = await createUser('other-teacher', 'teacher');
      const subject = await Subject.create({ name: 'DSA', icon: 'code' });
      const draftJson = { mode: 'NORMAL', targets: { targetWordMin: 100, targetWordMax: 500 },
        sentences: [{ id: 's1', role: 'Introduction', parts: [], imageDataUrl: '', imageDescription: '', allowStudentUpload: false, learnFirst: { title: 'Learn', bullets: ['One', 'Two', 'Three'] } }],
        criterionWording: 'Older essay wording' };
      const mission = await Mission.create({ studentId: student._id, subjectId: subject._id,
        createdBy: teacher._id, title: 'Essay', sessionType: 'morning', availableOnDate: '2020-01-01',
        draftFormat: 'ESSAY_BUILDER', questions: [], taskCodes: ['P1'], status: 'draft', draftJson });
      for (const [taskCode, criterionWording] of [['P1', 'Explain how a business uses a website.'], ['M2', 'Analyse the benefits of an online presence.'], ['D2', 'Evaluate the impact of security on customer trust.']]) {
        await CriterionReportDraft.create({ studentId: student._id, subjectId: subject._id,
          taskCode, criterionWording, updatedBy: teacher._id, essayTeacherComment: 'PRIVATE MARKING COMMENT' });
      }
      return { teacher, student, otherStudent, otherTeacher, subject, mission, draftJson };
    });
    server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    const base = `http://127.0.0.1:${server.address().port}/api`;
    const token = user => jwt.sign({ sub: String(user._id), role: user.role }, process.env.JWT_SECRET || 'development-secret');
    async function request(path, { user = fixture.teacher, method = 'GET', body } = {}) {
      const response = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json',
        ...(user ? { Authorization: `Bearer ${token(user)}` } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
      return { status: response.status, body: await response.json() };
    }
    const route = role => `/${role}/missions/${fixture.mission._id}/essay-context`;
    const update = body => request(`/teacher/missions/${fixture.mission._id}`, { method: 'PATCH', body });
    await t.test('teacher preview uses the exact per-code LO and can preview another selected criterion', async () => {
      const result = await request(route('teacher') + '?taskCodes=M2,D2,P7');
      assert.equal(result.status, 200, JSON.stringify(result.body));
      assert.deepEqual(result.body.essayContext.learningOutcomes, [
        { taskCode: 'M2', text: 'Analyse the benefits of an online presence.', available: true },
        { taskCode: 'D2', text: 'Evaluate the impact of security on customer trust.', available: true },
        { taskCode: 'P7', text: '', available: false },
      ]);
      assert.ok(!JSON.stringify(result.body).includes('PRIVATE MARKING COMMENT'));
      assert.equal((await request(route('student'), { user: fixture.student })).status, 404);
      assert.equal((await request(route('teacher') + '?taskCodes=invalid')).status, 400);
    });
    await t.test('save, publish and reopen keep the link and all original essay scaffolding', async () => {
      const saved = await update({ draftJson: { ...fixture.draftJson, learningResourceUrl: 'https://example.test/essay' }, status: 'published' });
      assert.equal(saved.status, 200, JSON.stringify(saved.body));
      const result = await request(route('student') + '?taskCodes=D2', { user: fixture.student });
      assert.equal(result.status, 200, JSON.stringify(result.body));
      assert.deepEqual(result.body.essayContext.learningOutcomes, [{ taskCode: 'P1', text: 'Explain how a business uses a website.', available: true }]);
      assert.equal(result.body.essayContext.learningResourceUrl, 'https://example.test/essay');
      await runInSchool(school._id, async () => {
        const reopened = await Mission.findById(fixture.mission._id).lean();
        assert.deepEqual(reopened.draftJson.sentences, fixture.draftJson.sentences);
        assert.deepEqual(reopened.draftJson.targets, fixture.draftJson.targets);
        assert.equal((await User.findById(fixture.student._id)).xp, 0);
      });
    });
    await t.test('updated LO wording is read fresh and multi-code wording stays matched', async () => {
      await runInSchool(school._id, () => CriterionReportDraft.updateOne({ taskCode: 'P1' }, { $set: { criterionWording: 'Updated P1 learning objective.' } }));
      const saved = await update({ taskCodes: ['P1', 'M2'] });
      assert.equal(saved.status, 200, JSON.stringify(saved.body));
      const result = await request(route('student'), { user: fixture.student });
      assert.equal(result.body.essayContext.learningOutcomes[0].text, 'Updated P1 learning objective.');
      assert.equal(result.body.essayContext.learningOutcomes[1].text, 'Analyse the benefits of an online presence.');
      const missing = await request(route('teacher') + '?taskCodes=P6,P7');
      assert.ok(missing.body.essayContext.learningOutcomes.every(item => !item.available && item.text === ''));
    });
    await t.test('legacy current evidence provides LO without assigning multi-code wording to a different criterion', async () => {
      await runInSchool(school._id, () => Mission.create({ studentId: fixture.student._id, subjectId: fixture.subject._id,
        createdBy: fixture.teacher._id, title: 'Legacy theory', sessionType: 'morning', status: 'published',
        draftFormat: 'THEORY', questions: [1, 2].map(i => ({ prompt: `Explain item ${i}`, answerMode: 'short_answer', options: [], correctIndex: -1 })), taskCodes: ['P6'], taskFocusAssignedAt: new Date(),
        draftJson: { criterionWording: 'Describe the costs of running a website.' } }));
      const result = await request(route('teacher') + '?taskCodes=P6,P7');
      assert.equal(result.body.essayContext.learningOutcomes[0].text, 'Describe the costs of running a website.');
      assert.equal(result.body.essayContext.learningOutcomes[1].available, false);
    });
    await t.test('malicious URL save fails without replacing the previous valid link; teachers can remove a link', async () => {
      const bad = await update({ draftJson: { ...fixture.draftJson, learningResourceUrl: 'javascript:alert(1)' } });
      assert.equal(bad.status, 400, JSON.stringify(bad.body));
      assert.equal((await request(route('student'), { user: fixture.student })).body.essayContext.learningResourceUrl, 'https://example.test/essay');
      assert.equal((await update({ draftJson: { ...fixture.draftJson, learningResourceUrl: '' } })).status, 200);
      assert.equal((await request(route('student'), { user: fixture.student })).body.essayContext.learningResourceUrl, '');
    });
    await t.test('context reads leave saved student work and progression untouched', async () => {
      const path = `/student/missions/${fixture.mission._id}/work-draft`;
      const saved = await request(path, { user: fixture.student, method: 'PUT', body: {
        essayBuilder: { selectedAnswers: [], currentSentenceIndex: 0, finalEssayText: 'My exact saved essay stays unchanged.' } } });
      assert.equal(saved.status, 200, JSON.stringify(saved.body));
      await request(route('student'), { user: fixture.student });
      const reopened = await request(path, { user: fixture.student });
      assert.equal(reopened.body.workDraft.essayBuilder.finalEssayText, 'My exact saved essay stays unchanged.');
      assert.equal(reopened.body.workDraft.status, 'in_progress');
      assert.equal(reopened.body.workDraft.version, saved.body.workDraft.version);
    });
    await t.test('student learning context shows exact unit and same-code objective without cross-unit or cross-learner access', async () => {
      const { theory, objective, missing } = await runInSchool(school._id, async () => {
        const unit11 = await Unit.create({subjectId:fixture.subject._id,title:'Business online',unitNumber:11,reportTaskCodes:['P1','P2']});
        const unit12 = await Unit.create({subjectId:fixture.subject._id,title:'Business offline',unitNumber:12,reportTaskCodes:['P1']});
        await Criterion.create({subjectId:fixture.subject._id,unitId:unit11._id,title:'P1',description:'Explain online trading.',requiredWordCount:60});
        await Criterion.create({subjectId:fixture.subject._id,unitId:unit12._id,title:'P1',description:'Explain offline trading.',requiredWordCount:60});
        const create = (format, unit, code) => Mission.create({
          studentId:fixture.student._id,subjectId:fixture.subject._id,unitId:unit._id,createdBy:fixture.teacher._id,
          title:'Learning context test',draftFormat:format,status:'published',sessionType:'morning',taskCodes:[code],
          questions:[1,2].map(i=>({prompt:'Fixture question '+i,answerMode:format==='THEORY'?'short_answer':'multiple_choice',
            options:format==='THEORY'?[]:['A','B','C','D'],correctIndex:format==='THEORY'?-1:0})),
        });
        return {theory:await create('THEORY',unit11,'P1'),objective:await create('QUESTIONS',unit12,'P1'),missing:await create('THEORY',unit11,'P2')};
      });
      const path=m=>`/student/missions/${m._id}/learning-context`;
      const first=await request(path(theory),{user:fixture.student});assert.equal(first.status,200,JSON.stringify(first.body));assert.equal(first.body.essayContext.unitNumber,11);assert.equal(first.body.essayContext.unitTitle,'Business online');assert.deepEqual(first.body.essayContext.learningOutcomes,[{taskCode:'P1',text:'Explain online trading.',available:true}]);
      const second=await request(path(objective),{user:fixture.student});assert.equal(second.status,200,JSON.stringify(second.body));assert.equal(second.body.essayContext.unitNumber,12);assert.equal(second.body.essayContext.learningOutcomes[0].text,'Explain offline trading.');
      const unavailable=await request(path(missing),{user:fixture.student});assert.equal(unavailable.status,200,JSON.stringify(unavailable.body));assert.equal(unavailable.body.essayContext.learningOutcomes[0].available,false);
      assert.equal((await request(path(theory),{user:fixture.otherStudent})).status,404);
      assert.equal((await request(path(theory),{user:fixture.teacher})).status,403);
      assert.equal((await request(path(theory),{user:null})).status,401);
      assert.ok(!JSON.stringify(first.body).includes('PRIVATE MARKING COMMENT'));
      assert.equal((await request(`/student/missions/${theory._id}/essay-context`,{user:fixture.student})).status,404);
    });
    await t.test('existing draft picks a saved unit and saves explicit objective without regenerating questions', async () => {
      const {draft, unit11, unit12, wrongSubjectUnit} = await runInSchool(school._id, async () => {
        const unit11 = await Unit.findOne({subjectId:fixture.subject._id, unitNumber:11});
        const unit12 = await Unit.findOne({subjectId:fixture.subject._id, unitNumber:12});
        const unrelated = await Subject.create({name:"Other subject",icon:"book"});
        const wrongSubjectUnit = await Unit.create({subjectId:unrelated._id,title:"Other subject unit",unitNumber:3,reportTaskCodes:["P1"]});
        const draft = await Mission.create({studentId:fixture.student._id,subjectId:fixture.subject._id,createdBy:fixture.teacher._id,
          title:"Existing Objective draft",sessionType:"morning",availableOnDate:"2020-01-01",draftFormat:"QUESTIONS",
          questions:[{id:"q1",prompt:"Original question",learningText:"Original guidance",options:["A","B","C","D"],correctIndex:0}],taskCodes:["P2"],status:"draft"});
        return {draft,unit11,unit12,wrongSubjectUnit};
      });
      const path = `/teacher/missions/${draft._id}`;
      const patch = body => request(path,{method:"PATCH",body});
      assert.equal((await patch({unitId:String(wrongSubjectUnit._id),learningObjective:"Other subject wording"})).status,404);
      const saved = await patch({unitId:String(unit11._id),learningObjective:"Describe one benefit of online trading."});
      assert.equal(saved.status,200,JSON.stringify(saved.body));
      assert.equal(saved.body.mission.unitId,String(unit11._id));
      assert.equal(saved.body.mission.learningObjective,"Describe one benefit of online trading.");
      assert.equal(saved.body.mission.questions[0].prompt,"Original question");
      assert.equal(saved.body.mission.questions[0].learningText,"Original guidance");
      await runInSchool(school._id, async () => {
        const {resolveReportUnit} = require("../src/services/criterionReport.service");
        const first = await resolveReportUnit(fixture.subject._id,unit11._id,null,{teacherId:fixture.teacher._id,studentId:fixture.student._id});
        const second = await resolveReportUnit(fixture.subject._id,unit12._id,null,{teacherId:fixture.teacher._id,studentId:fixture.student._id});
        assert.ok(first.criteria.find(c=>c.code==="P2").canonicalObjective === "Describe one benefit of online trading.");
        assert.ok(!second.criteria.find(c=>c.code==="P1").wordingOptions.includes("Describe one benefit of online trading."));
      });
      assert.equal((await patch({unitId:String(unit12._id),taskCodes:["P2"]})).status,400);
      assert.equal((await patch({status:"published"})).status,200);
      const context = await request(`/student/missions/${draft._id}/learning-context`,{user:fixture.student});
      assert.equal(context.status,200,JSON.stringify(context.body));
      assert.equal(context.body.missionLearningContext?.unitNumber ?? context.body.learningContext?.unitNumber ?? context.body.essayContext?.unitNumber,11);
      assert.deepEqual(context.body.missionLearningContext?.learningOutcomes ?? context.body.learningContext?.learningOutcomes ?? context.body.essayContext?.learningOutcomes,[{taskCode:"P2",text:"Describe one benefit of online trading.",available:true}]);
      assert.equal((await request(`/student/missions/${draft._id}/learning-context`,{user:fixture.otherStudent})).status,404);
      const related = await runInSchool(school._id, () => Mission.create({
        studentId:fixture.student._id,subjectId:fixture.subject._id,unitId:unit11._id,createdBy:fixture.teacher._id,
        title:"Theory for the same P2",sessionType:"morning",draftFormat:"THEORY",status:"published",
        questions:[1,2].map(i=>({prompt:"Different theory question "+i,answerMode:"short_answer",expectedAnswer:"Answer",minWordCount:20})),taskCodes:["P2"]
      }));
      const relatedContext = await request(`/student/missions/${related._id}/learning-context`,{user:fixture.student});
      assert.equal(relatedContext.body.essayContext.learningOutcomes[0].text,"Describe one benefit of online trading.");
      // Q8, Assessment and Essay Builder also use the exact same P2 curriculum.
      for (const [format,count] of [["QUESTIONS",8],["QUESTIONS",10],["ESSAY_BUILDER",0]]) {
        const other = await runInSchool(school._id,()=>Mission.create({
          studentId:fixture.student._id,subjectId:fixture.subject._id,unitId:unit11._id,createdBy:fixture.teacher._id,
          title:format+" shared objective "+count,sessionType:"morning",draftFormat:format,status:"published",
          questions:Array.from({length:count},(_,i)=>({prompt:"Independent question "+i,options:["A","B","C","D"],correctIndex:0})),
          taskCodes:["P2"]
        }));
        const ctx=await request(`/student/missions/${other._id}/learning-context`,{user:fixture.student});
        assert.equal(ctx.status,200,JSON.stringify(ctx.body));
        assert.equal(ctx.body.essayContext.learningOutcomes[0].text,"Describe one benefit of online trading.");
      }

      assert.equal((await patch({unitId:String(unit11._id),learningObjective:"Different wording"})).body.mission.learningObjective,"Describe one benefit of online trading.");
      await runInSchool(school._id, () => Mission.updateOne({_id:draft._id},{$set:{startedAt:new Date()}}));
      assert.equal((await patch({unitId:String(unit12._id),taskCodes:["P1"],learningObjective:"Other wording"})).status,409);
    });
    await t.test('authentication, role, ownership, archive and school boundaries fail closed', async () => {
      assert.equal((await request(route('student'), { user: null })).status, 401);
      assert.equal((await request(route('teacher'), { user: fixture.student })).status, 403);
      assert.equal((await request(route('student'), { user: fixture.otherStudent })).status, 404);
      assert.equal((await request(route('teacher'), { user: fixture.otherTeacher })).status, 404);
      const otherSchool = await School.create({ name: 'Other school', xpTrackingStartedAt: new Date() });
      const other = await runInSchool(otherSchool._id, () => User.create({ name: 'Cross school teacher', email: 'cross@fixture.invalid', passwordHash: 'synthetic', role: 'teacher' }));
      assert.equal((await request(route('teacher'), { user: other })).status, 404);
      await runInSchool(school._id, () => Mission.updateOne({ _id: fixture.mission._id }, { $set: { isArchived: true } }));
      assert.equal((await request(route('student'), { user: fixture.student })).status, 404);
      assert.equal((await request(route('teacher'))).status, 404);
    });
  } finally {
    if (server) await new Promise(resolve => server.close(resolve));
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
});
