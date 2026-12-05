/**
 * WHAT: Verifies roster activity dates and teacher access for term filters.
 * WHY: Pending saves and reviews count as updates without counting profile
 * edits, archived evidence, hidden subjects, or another school's work.
 * HOW: Use authenticated synthetic fixtures in an explicit disposable loopback
 * Mongo database and verify the metadata reader never changes stored records.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const app = require('../src/app');
const service = require('../src/services/teacher.service');
const { runInSchool } = require('../src/utils/schoolScope');
const School = require('../src/models/School');
const User = require('../src/models/User');
const Subject = require('../src/models/Subject');
const Timetable = require('../src/models/Timetable');
const Mission = require('../src/models/Mission');
const ResultPackage = require('../src/models/ResultPackage');
const MissionWorkDraft = require('../src/models/MissionWorkDraft');
const CriterionReportDraft = require('../src/models/CriterionReportDraft');

const uri = process.env.FOCUS_TEST_MONGO_URI;
test('teacher roster latest work metadata is scoped, UK-dated and read-only', { skip: !uri }, async t => {
  assert.match(uri, /^mongodb:\/\/(127\.0\.0\.1|localhost):\d+\//);
  await mongoose.connect(uri, { dbName: `work_updates_${Date.now()}` });
  let server;
  try {
    const school = await School.create({ name: 'Activity fixture school', xpTrackingStartedAt: new Date() });
    const scoped = fn => runInSchool(school._id, fn);
    const f = await scoped(async () => {
      const student = await User.create({ name: 'Activity Student', role: 'student', email: 'student@fixture.invalid', passwordHash: 'synthetic' });
      const other = await User.create({ name: 'Other Student', role: 'student', email: 'other@fixture.invalid', passwordHash: 'synthetic' });
      const teacher = await User.create({ name: 'Activity Teacher', role: 'teacher', email: 'teacher@fixture.invalid', passwordHash: 'synthetic', assignedStudents: [student._id] });
      const otherTeacher = await User.create({ name: 'Other Teacher', role: 'teacher', email: 'otherteacher@fixture.invalid', passwordHash: 'synthetic' });
      const subject = await Subject.create({ name: 'Business', icon: 'business', certificationEnabled: true, requiredCertificationTaskCodes: ['P1'] });
      const hidden = await Subject.create({ name: 'Sport', icon: 'sport' });
      await Timetable.create({ studentId: student._id, day: 'Monday', morningSubject: subject._id, afternoonSubject: hidden._id, morningTeacherId: teacher._id, afternoonTeacherId: otherTeacher._id });
      const makeMission = async (overrides = {}) => {
        const mission = await Mission.create({ studentId: student._id, subjectId: subject._id, createdBy: teacher._id, title: 'Pending Theory work', sessionType: 'morning', status: 'published', taskCodes: ['P1'], draftFormat: 'THEORY', questions: [0, 1].map(index => ({ prompt: `Explain example ${index + 1}`, answerMode: 'short_answer', options: [], correctIndex: -1 })), ...overrides });
        await Mission.collection.updateOne({ _id: mission._id }, { $set: { updatedAt: new Date('2026-01-02T10:00:00Z') } });
        return mission;
      };
      const mission = await makeMission();
      // WHY: A newer pending save must count even though no criterion is passed.
      const draft = await MissionWorkDraft.create({ studentId: student._id, subjectId: subject._id, missionId: mission._id, missionType: 'THEORY' });
      await MissionWorkDraft.collection.updateOne({ _id: draft._id }, { $set: { updatedAt: new Date('2026-08-31T23:30:00Z') } });
      for (const overrides of [{ isArchived: true }, { evidenceCurrentExcluded: true }, { status: 'draft', createdBy: otherTeacher._id }, { subjectId: hidden._id }, { studentId: other._id }, { taskCodes: [] }]) {
        const excluded = await makeMission(overrides);
        await Mission.collection.updateOne({ _id: excluded._id }, { $set: { updatedAt: new Date('2026-12-05T10:00:00Z') } });
      }
      return { student, other, teacher, subject, mission, draft };
    });
    const args = { teacherId: f.teacher._id, studentId: f.student._id };
    const updates = () => scoped(() => service.getStudentWorkUpdates(args));
    const key = String(f.subject._id);
    await t.test('unfinished work uses London September at the UTC August boundary', async () => {
      assert.deepEqual(await updates(), { [key]: { latestWorkUpdatedAt: '2026-08-31T23:30:00.000Z', latestWorkUpdatedOn: '2026-09-01' } });
    });
    await t.test('latest result review and report draft override older saves without writes', async () => {
      await scoped(async () => {
        const result = await ResultPackage.create({ studentId: f.student._id, subjectId: f.subject._id, teacherId: f.teacher._id, missionId: f.mission._id, missionType: 'THEORY', meta: { studentName: f.student.name, studentId: String(f.student._id), missionTitle: f.mission.title, submitTime: new Date('2026-09-01') }, evidence: { teacherReviewStatus: 'pending' } });
        await ResultPackage.collection.updateOne({ _id: result._id }, { $set: { updatedAt: new Date('2026-10-01T10:00:00Z') } });
        await Mission.updateOne({ _id: f.mission._id }, { latestResultPackageId: result._id }, { timestamps: false });
      });
      assert.equal((await updates())[key].latestWorkUpdatedOn, '2026-10-01');
      await scoped(async () => {
        const report = await CriterionReportDraft.create({ studentId: f.student._id, subjectId: f.subject._id, taskCode: 'P1', updatedBy: f.teacher._id, essayTeacherComment: 'Explain your example.' });
        await CriterionReportDraft.collection.updateOne({ _id: report._id }, { $set: { updatedAt: new Date('2026-12-01T10:00:00Z') } });
      });
      const snapshot = async () => JSON.stringify(await Promise.all([User, Mission, ResultPackage, MissionWorkDraft, CriterionReportDraft].map(model => model.collection.find({}).sort({ _id: 1 }).toArray())));
      const before = await snapshot();
      assert.equal((await updates())[key].latestWorkUpdatedOn, '2026-12-01');
      assert.equal(await snapshot(), before, 'Metadata must not write progression, awards, drafts or results');
    });
    const foreignSchool = await School.create({ name: 'Foreign fixture school', xpTrackingStartedAt: new Date() });
    const foreign = await runInSchool(foreignSchool._id, () => User.create({ name: 'Foreign Student', role: 'student', email: 'foreign@fixture.invalid', passwordHash: 'synthetic' }));
    server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    const request = (id, user = f.teacher) => fetch(`http://127.0.0.1:${server.address().port}/api/teacher/students/${id}/certification`, { headers: user ? { Authorization: `Bearer ${jwt.sign({ sub: String(user._id), role: user.role }, process.env.JWT_SECRET || 'development-secret')}` } : {} });
    await t.test('API attaches optional metadata without changing certification totals', async () => {
      const response = await request(f.student._id);
      assert.equal(response.status, 200);
      const { certifications } = await response.json();
      const summary = certifications.find(item => item.subjectId === key);
      assert.equal(summary.latestWorkUpdatedOn, '2026-12-01');
      assert.equal(summary.latestWorkUpdatedAt, '2026-12-01T10:00:00.000Z');
      assert.equal(summary.completionPercentage, 0);
      assert.deepEqual(summary.passedTaskCodes, []);
    });
    await t.test('API requires teacher login and assigned same-school students', async () => {
      assert.equal((await request(f.student._id, null)).status, 401);
      assert.equal((await request(f.student._id, f.student)).status, 403);
      assert.equal((await request(f.other._id)).status, 403);
      assert.equal((await request(foreign._id)).status, 403);
      assert.equal((await request('invalid')).status, 422);
    });
  } finally {
    if (server) await new Promise(resolve => server.close(resolve));
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
});
