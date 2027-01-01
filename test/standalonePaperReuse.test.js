/**
 * WHAT: Verifies subject-scoped Test/Exam browsing and explicit draft reuse.
 * WHY: Reuse must keep learner evidence private and publication teacher-controlled.
 * HOW: Exercise authenticated HTTP and real school-scoped Mongo fixtures on loopback.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const { runInSchool } = require('../src/utils/schoolScope');
const schools = require('../src/services/school.service');
const User = require('../src/models/User');
const Subject = require('../src/models/Subject');
const Unit = require('../src/models/Unit');
const Timetable = require('../src/models/Timetable');
const Plan = require('../src/models/StudentCertificationPlan');
const Paper = require('../src/models/StandalonePaper');
const Sitting = require('../src/models/StandalonePaperSession');
const service = require('../src/services/standalonePaper.service');
const app = require('../src/app');
const player = require('../src/services/standalonePaperSession.service');
const uri = process.env.FOCUS_TEST_MONGO_URI;

test('available subject variations create independent teacher-reviewed drafts', { skip: !uri }, async t => {
  assert.match(uri, /^mongodb:\/\/(127\.0\.0\.1|localhost):\d+\//);
  await mongoose.connect(uri, { dbName: `paper_reuse_${Date.now()}` });
  let server;
  try {
    await schools.migrateCurrentSchool();
    const school = await schools.currentSchool();
    await runInSchool(school._id, async () => {
      const learner = name => User.create({ name, email: `${name}@fixture.invalid`, role: 'student', passwordHash: 'fixture' });
      const sourceStudent = await learner('source');
      const target = await learner('target');
      const outsider = await learner('outsider');
      const teacher = await User.create({ name: 'Teacher', email: 'teacher@fixture.invalid', role: 'teacher', passwordHash: 'fixture',
        assignedStudents: [sourceStudent._id, target._id], subjectSpecialty: 'Business' });
      const otherTeacher = await User.create({ name: 'Other', email: 'other@fixture.invalid', role: 'teacher', passwordHash: 'fixture',
        assignedStudents: [sourceStudent._id, target._id], subjectSpecialty: 'Business' });
      const subject = await Subject.create({ name: 'Business', icon: 'business' });
      const sport = await Subject.create({ name: 'Sport', icon: 'sport' });
      const unit2 = await Unit.create({ subjectId: subject._id, unitNumber: 2, title: 'Unit Two' });
      const unit11 = await Unit.create({ subjectId: subject._id, unitNumber: 11, title: 'Unit Eleven', isActive: false, reportTaskCodes: ['P5'] });
      await Timetable.create({ studentId: target._id, day: 'Monday', morningSubject: subject._id, afternoonSubject: sport._id,
        morningTeacherId: teacher._id });
      const content = { teacherId: teacher._id, studentId: sourceStudent._id, subjectId: subject._id, paperKind: 'TEST',
        sessionType: 'morning', title: 'Variation A', targetDate: '2020-01-01', teacherNote: 'Review this paper',
        durationMinutes: 20, sourceUnitText: 'Read first', sourceRawText: 'Original imported source',
        sourceFileName: 'synthetic.txt', items: [
          { itemType: 'OBJECTIVE', prompt: 'Choose', options: ['A', 'B', 'C', 'D'], correctIndex: 2 },
          { itemType: 'FILL_GAP', prompt: 'The page is ____.', options: ['index.html', 'x', 'y', 'z'],
            expectedAnswer: 'index.html', acceptedAnswers: ['index.html'], imageDescription: 'Source code' },
          { itemType: 'THEORY', prompt: 'Explain', expectedAnswer: 'Browser check', minWordCount: 30 },
        ] };
      const testPaper = await Paper.create({ ...content, unitId: unit11._id });
      const exam = await Paper.create({ ...content, title: 'Variation B', paperKind: 'EXAM', unitId: unit2._id,
        status: 'published', publishedAt: new Date(), recoveryDate: '2020-01-01' });
      await Paper.create({ ...content, teacherId: otherTeacher._id, title: 'Private other teacher' });
      await Paper.create({ ...content, studentId: outsider._id, title: 'Unassigned source learner' });
      await Paper.create({ ...content, subjectId: sport._id, title: 'Wrong teacher specialty' });
      const access = { studentId: String(sourceStudent._id), requesterId: String(sourceStudent._id), paperId: String(exam._id) };
      const started = await player.startStandalonePaperSession(access);
      await player.submitStandalonePaperSession({ ...access, sessionId: started.session.id });
      const sittingBefore = JSON.stringify(await Sitting.findById(started.session.id).lean());
      const before = JSON.stringify(await Paper.findById(exam._id).lean());
      server = app.listen(0, '127.0.0.1');
      await new Promise(resolve => server.once('listening', resolve));
      const request = async (path, { method = 'GET', body, user = teacher, auth = true } = {}) => {
        const response = await fetch(`http://127.0.0.1:${server.address().port}/api/teacher${path}`, { method,
          headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: `Bearer ${jwt.sign({ sub: String(user._id) }, process.env.JWT_SECRET || 'development-secret')}` } : {}) },
          ...(body ? { body: JSON.stringify(body) } : {}) });
        return { status: response.status, body: await response.json() };
      };
      const catalogPath = `/standalone-papers/${target._id}/available`;
      await t.test('empty learner library still lists numeric-unit-ordered variations without private content', async () => {
        assert.equal(await Paper.countDocuments({ studentId: target._id }), 0);
        const result = await request(catalogPath);
        assert.equal(result.status, 200, JSON.stringify(result.body));
        assert.deepEqual(result.body.papers.map(p => p.id), [String(exam._id), String(testPaper._id)]);
        assert.deepEqual(result.body.papers.map(p => p.unit.unitNumber), [2, 11]);
        for (const p of result.body.papers) {
          assert.equal(p.itemCount, 3); assert.equal(p.studentId, undefined); assert.equal(p.items, undefined);
          assert.equal(p.sourceRawText, undefined);
        }
        assert.equal((await request(catalogPath, { auth: false })).status, 401);
        assert.equal((await request(catalogPath, { user: target })).status, 403);
        assert.equal((await request(`/standalone-papers/${outsider._id}/available`)).status, 403);
      });
      const copy = source => request(`/standalone-papers/${source._id}/reuse`, { method: 'POST',
        body: { studentId: String(target._id), expectedUpdatedAt: source.updatedAt.toISOString() } });
      await t.test('both kinds copy reviewed content and unit, leaving source and all sitting evidence untouched', async () => {
        for (const source of [testPaper, exam]) {
          const result = await copy(source);
          assert.equal(result.status, 201, JSON.stringify(result.body));
          const saved = await Paper.findById(result.body.paper.id).lean();
          assert.notEqual(String(saved._id), String(source._id));
          assert.equal(String(saved.studentId), String(target._id));
          assert.equal(String(saved.unitId), String(source.unitId));
          assert.equal(saved.status, 'draft'); assert.equal(saved.publishedAt, null);
          assert.equal(saved.targetDate, ''); assert.equal(saved.recoveryDate, '');
          assert.equal(saved.recoveryHistory.length, 0); assert.equal(saved.unitAssignmentHistory.length, 0);
          assert.equal(saved.paperKind, source.paperKind); assert.deepEqual(saved.items, source.toObject().items);
          assert.equal(String(saved.reusedFromPaperId), String(source._id));
          assert.equal(saved.reusedFromUpdatedAt.getTime(), source.updatedAt.getTime());
          assert.equal(await Sitting.countDocuments({ paperId: saved._id }), 0);
        }
        assert.equal(JSON.stringify(await Paper.findById(exam._id).lean()), before);
        assert.equal(JSON.stringify(await Sitting.findById(started.session.id).lean()), sittingBefore);
        assert.equal((await Unit.findById(unit11._id).lean()).isActive, false, 'reusing a report unit must not activate curriculum progression');
      });
      await t.test('stale source, unassigned target, other owner, school, and non-enrolled subject are rejected without a copy', async () => {
        const count = await Paper.countDocuments();
        assert.equal((await request(`/standalone-papers/${exam._id}/reuse`, { method: 'POST', body: {
          studentId: String(target._id), expectedUpdatedAt: '2000-01-01T00:00:00.000Z' } })).status, 409);
        assert.equal((await request(`/standalone-papers/${exam._id}/reuse`, { method: 'POST', user: otherTeacher,
          body: { studentId: String(target._id), expectedUpdatedAt: exam.updatedAt.toISOString() } })).status, 403);
        assert.equal((await request(`/standalone-papers/${exam._id}/reuse`, { method: 'POST', body: {
          studentId: String(outsider._id), expectedUpdatedAt: exam.updatedAt.toISOString() } })).status, 403);
        await assert.rejects(runInSchool(new mongoose.Types.ObjectId(), () => service.listReusableStandalonePapers({ teacherId: teacher._id, studentId: target._id })), /not found/);
        await Timetable.deleteMany({ studentId: target._id });
        assert.deepEqual((await request(catalogPath)).body.papers, []);
        assert.equal((await copy(exam)).status, 403);
        assert.equal(await Paper.countDocuments(), count);
      });
      await t.test('active qualification enrolment also makes the subject available; inactive plans do not', async () => {
        const plan = await Plan.create({ studentId: target._id, subjectId: subject._id, requiredTaskCodes: ['P1'],
          version: 1, createdBy: teacher._id, updatedBy: teacher._id });
        assert.ok((await request(catalogPath)).body.papers.length >= 2);
        await Plan.updateOne({ _id: plan._id }, { $set: { isActive: false } });
        assert.deepEqual((await request(catalogPath)).body.papers, []);
      });
      await t.test('teacher saves a new Practice draft, updates mode and preserves independently reused settings', async () => {
        const payload={...content, studentId:String(target._id),subjectId:String(subject._id),
          title:"Mode settings fixture",targetDate:"2027-01-01",paperMode:"practice",shuffleQuestions:true,shuffleOptions:true};
        const created=await request('/standalone-papers',{method:'POST',body:payload});
        assert.equal(created.status,201,JSON.stringify(created.body));
        assert.equal(created.body.paper.paperMode,"practice");
        assert.equal(created.body.paper.shuffleQuestions,true);
        const paperId=created.body.paper.id;
        const updated=await request(`/standalone-papers/${paperId}`,{method:'PATCH',body:{paperMode:"formal",shuffleOptions:false}});
        assert.equal(updated.status,200,JSON.stringify(updated.body));
        assert.equal(updated.body.paper.paperMode,"formal");
        assert.equal(updated.body.paper.shuffleQuestions,true);
        assert.equal(updated.body.paper.shuffleOptions,false);
        const refused=await request(`/standalone-papers/${paperId}`,{method:'PATCH',body:{paperMode:"unknown"}});
        assert.equal(refused.status,400);
        const persisted=await Paper.findById(paperId).lean();
        assert.equal(persisted.paperMode,"formal");
        const blocked=await request(`/standalone-papers/${paperId}/publish`,{method:'POST'});
        assert.equal(blocked.status,400,JSON.stringify(blocked.body));
        assert.match(JSON.stringify(blocked.body),/existing unit/i);
        await Unit.updateOne({_id:unit11._id},{$set:{"reportLearningObjectives.P5":"Explain online selling"}});
        const assigned=await request(`/standalone-papers/${paperId}`,{method:'PATCH',body:{unitId:String(unit11._id),taskCodes:["P5"]}});
        assert.equal(assigned.status,200,JSON.stringify(assigned.body));
        assert.equal(assigned.body.paper.unitId,String(unit11._id));
        assert.equal(assigned.body.paper.learningObjective,"Explain online selling");
        assert.equal((await request(`/standalone-papers/${paperId}/publish`,{method:'POST'})).status,200);
        // Isolated recovery date permits starting the fixture independent of today's timetable.
        await Paper.updateOne({_id:paperId},{$set:{recoveryDate:"2020-01-01",targetDate:"2020-01-01"}});
        const currentAccess={studentId:String(target._id),requesterId:String(target._id),paperId};
        const started=await player.startStandalonePaperSession(currentAccess);
        assert.equal(started.paper.unitId,String(unit11._id));
        assert.equal(started.paper.unitNumber,11);
        assert.equal(started.paper.learningObjective,"Explain online selling");
        const submitted=await player.submitStandalonePaperSession({...currentAccess,sessionId:started.session.id});
        const Result=require('../src/models/ResultPackage');
        const result=await Result.findById(submitted.resultPackageId).lean();
        assert.equal(result.meta.unitId,String(unit11._id));
        assert.equal(result.meta.learningObjective,"Explain online selling");

      });
    });
  } finally {
    if (server) await new Promise(resolve => server.close(resolve));
    await mongoose.connection.dropDatabase(); await mongoose.disconnect();
  }
});
