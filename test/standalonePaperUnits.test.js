/**
 * WHAT: Verifies learner-specific unit assignment on existing Test/Exam papers.
 * WHY: Teacher browsing and metadata changes must preserve qualification and sitting evidence.
 * HOW: Use real scoped models, services and authenticated HTTP with disposable loopback fixtures.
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
const Paper = require('../src/models/StandalonePaper');
const Sitting = require('../src/models/StandalonePaperSession');
const service = require('../src/services/standalonePaper.service');
const app = require('../src/app');
const player = require('../src/services/standalonePaperSession.service');
const uri = process.env.FOCUS_TEST_MONGO_URI;

test('unit browsing and explicit assignment retain learner, school, ownership and historical evidence', { skip: !uri }, async t => {
  assert.match(uri, /^mongodb:\/\/(127\.0\.0\.1|localhost):\d+\//);
  await mongoose.connect(uri, { dbName: `paper_units_${Date.now()}` });
  let server;
  try {
    await schools.migrateCurrentSchool();
    const school = await schools.currentSchool();
    await runInSchool(school._id, async () => {
      const student = await User.create({ name: 'Synthetic Learner A', email: 'a@fixture.invalid', role: 'student', passwordHash: 'fixture' });
      const otherStudent = await User.create({ name: 'Synthetic Learner B', email: 'b@fixture.invalid', role: 'student', passwordHash: 'fixture' });
      const teacher = await User.create({ name: 'Synthetic Teacher', email: 'teacher@fixture.invalid', role: 'teacher', passwordHash: 'fixture', assignedStudents: [student._id, otherStudent._id], subjectSpecialty: 'Business' });
      const otherTeacher = await User.create({ name: 'Other Teacher', email: 'other@fixture.invalid', role: 'teacher', passwordHash: 'fixture', assignedStudents: [student._id], subjectSpecialty: 'Business' });
      const subject = await Subject.create({ name: 'Business', icon: 'business' });
      const unrelated = await Subject.create({ name: 'Sport', icon: 'sport' });
      const unit = await Unit.create({ subjectId: subject._id, unitNumber: 11, title: 'Business Online' });
      const nextUnit = await Unit.create({ subjectId: subject._id, unitNumber: 12, title: 'Business Operations' });
      const inactive = await Unit.create({ subjectId: subject._id, unitNumber: 13, title: 'Archived', isActive: false });
      const reportUnit = await Unit.create({ subjectId: subject._id, unitNumber: 14, title: 'Unit 14', isActive: false, reportTaskCodes: ['P5'] });
      const invalid = await Unit.create({ subjectId: unrelated._id, unitNumber: 1, title: 'Other qualification' });
      const context = { teacherId: String(teacher._id), studentId: String(student._id), subjectId: String(subject._id) };
      server = app.listen(0, '127.0.0.1');
      await new Promise(resolve => server.once('listening', resolve));
      const token = user => jwt.sign({ sub: String(user._id) }, process.env.JWT_SECRET || 'development-secret');
      const request = async (path, { method = 'GET', body, user = teacher, auth = true } = {}) => {
        const result = await fetch(`http://127.0.0.1:${server.address().port}/api/teacher${path}`, {
          method, headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: `Bearer ${token(user)}` } : {}) },
          ...(body ? { body: JSON.stringify(body) } : {}),
        });
        return { status: result.status, body: await result.json() };
      };
      await t.test('active and numbered report units, with HTTP auth and subject ownership enforced', async () => {
        const path = `/standalone-papers/${student._id}/subjects/${subject._id}/units`;
        const result = await request(path);
        assert.equal(result.status, 200, JSON.stringify(result.body));
        assert.deepEqual(result.body.units.map(u => u.unitNumber), [11, 12, 14]);
        assert.deepEqual(result.body.units.map(u => u.title), ['Business Online', 'Business Operations', 'Unit 14']);
        assert.equal((await request(path, { user: student })).status, 403);
        assert.equal((await request(path, { auth: false })).status, 401);
        assert.equal((await request(`/standalone-papers/${student._id}/subjects/${unrelated._id}/units`)).status, 403);
        await User.updateOne({ _id: otherTeacher._id }, { $set: { assignedStudents: [] } });
        assert.equal((await request(path, { user: otherTeacher })).status, 403);
      });
      for (const paperKind of ['TEST', 'EXAM']) {
        const payload = { studentId: context.studentId, subjectId: context.subjectId, paperKind,
          title: `Synthetic ${paperKind}`, targetDate: '2026-11-19', sessionType: 'morning', durationMinutes: 30,
          items: [{ itemType: 'FILL_GAP', prompt: 'The file is _____.', expectedAnswer: 'index.html', acceptedAnswers: ['index.html'], options: ['index.html', 'home.html', 'about.html', 'contact.html'] }] };
        const draft = await service.createStandalonePaper({ teacherId: context.teacherId, payload });
        const other = await service.createStandalonePaper({ teacherId: context.teacherId, payload: { ...payload, studentId: String(otherStudent._id) } });
        const patch = { method: 'PATCH', body: { studentId: context.studentId, unitId: String(unit._id), expectedUnitId: '' } };
        const path = `/standalone-papers/${draft.id}/unit`;
        await t.test(`${paperKind}: reject wrong learner, teacher, school, unit and stale tab`, async () => {
          assert.equal((await request(path, { ...patch, body: { ...patch.body, studentId: String(otherStudent._id) } })).status, 403);
          assert.equal((await request(path, { ...patch, user: otherTeacher })).status, 403);
          assert.equal((await request(path, { ...patch, body: { ...patch.body, unitId: String(invalid._id) } })).status, 400);
          assert.equal((await request(path, { ...patch, body: { ...patch.body, unitId: String(inactive._id) } })).status, 400);
          assert.equal((await request(path, { ...patch, body: { ...patch.body, unitId: 'invalid' } })).status, 422);
          assert.equal((await request(path, { ...patch, body: { ...patch.body, expectedUnitId: undefined } })).status, 422);
          await assert.rejects(runInSchool(new mongoose.Types.ObjectId(), () => service.assignStandalonePaperUnit({ ...context, paperId: draft.id, unitId: String(unit._id), expectedUnitId: '' })), /not found/);
          assert.equal((await Paper.findById(draft.id).lean()).unitAssignmentHistory.length, 0);
        });
        await t.test(`${paperKind}: explicit unit save is audited, preserves published content and other learners`, async () => {
          // WHY: Published fixture isolates assignment metadata from existing timetable publishing checks.
          await Paper.updateOne({ _id: draft.id }, { $set: { status: 'published', recoveryDate: '2020-01-01', publishedAt: new Date('2026-11-01') } });
          const access = { studentId: context.studentId, requesterId: context.studentId, paperId: draft.id };
          const started = await player.startStandalonePaperSession(access);
          const sessionAccess = { ...access, sessionId: started.session.id };
          await player.saveStandalonePaperSessionProgress({ ...sessionAccess, payload: { itemIndex: 0, textAnswer: 'index.html' } });
          await player.submitStandalonePaperSession(sessionAccess);
          const sitting = await Sitting.findById(started.session.id);
          assert.ok(sitting.resultPackageId, 'the finalized attempt has a real result package');
          const evidence = JSON.stringify(await Sitting.findById(sitting._id).lean());
          const before = await Paper.findById(draft.id).lean();
          const result = await request(path, patch);
          assert.equal(result.status, 200, JSON.stringify(result.body));
          assert.equal(result.body.paper.unitId, String(unit._id));
          assert.equal(result.body.paper.unit.unitNumber, 11);
          assert.equal(result.body.paper.status, 'published');
          assert.deepEqual(result.body.paper.items, draft.items);
          assert.equal((await Paper.findById(other.id).lean()).unitId, null);
          assert.equal(JSON.stringify(await Sitting.findById(sitting._id).lean()), evidence);
          const after = await Paper.findById(draft.id).lean();
          assert.deepEqual(after.items, before.items); assert.deepEqual(after.publishedAt, before.publishedAt);
          assert.equal(after.unitAssignmentHistory.length, 1);
          assert.equal(String(after.unitAssignmentHistory[0].teacherId), context.teacherId);
          assert.equal((await request(path, patch)).status, 409, 'stale tab cannot overwrite');
          assert.equal((await request(path, { ...patch, body: { ...patch.body, expectedUnitId: String(unit._id) } })).status, 200);
          assert.equal((await Paper.findById(draft.id).lean()).unitAssignmentHistory.length, 1, 'no-op is not a new assignment');
          await Sitting.updateOne({ _id: sitting._id }, { $set: { status: 'active' } });
          assert.equal((await request(path, { ...patch, body: { ...patch.body, unitId: String(nextUnit._id), expectedUnitId: String(unit._id) } })).status, 409);
          await Sitting.updateOne({ _id: sitting._id }, { $set: { status: 'submitted' } });
          assert.equal((await request(path, { ...patch, body: { ...patch.body, unitId: '', expectedUnitId: String(unit._id) } })).status, 200);
          assert.equal((await Paper.findById(draft.id).lean()).unitId, null);
          assert.equal((await Paper.findById(draft.id).lean()).unitAssignmentHistory.length, 2);
          const reportEvidence = JSON.stringify(await Sitting.findById(sitting._id).lean());
          const reportAssignment = await request(path, { ...patch, body: { ...patch.body, unitId: String(reportUnit._id) } });
          assert.equal(reportAssignment.status, 200, JSON.stringify(reportAssignment.body));
          assert.equal(reportAssignment.body.paper.unit.unitNumber, 14);
          assert.deepEqual((await Paper.findById(draft.id).lean()).items, before.items);
          assert.equal((await Paper.findById(draft.id).lean()).status, 'published');
          assert.equal((await Unit.findById(reportUnit._id).lean()).isActive, false, 'assignment must not activate curriculum progression');
          assert.equal(JSON.stringify(await Sitting.findById(sitting._id).lean()), reportEvidence);
          assert.deepEqual((await service.listStandalonePapers({ teacherId: context.teacherId, studentId: context.studentId, paperKind })).map(p => p.id), [draft.id]);
        });
      }
    });
  } finally {
    if (server) await new Promise(resolve => server.close(resolve));
    await mongoose.connection.dropDatabase(); await mongoose.disconnect();
  }
});
