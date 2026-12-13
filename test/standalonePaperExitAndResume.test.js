const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { runInSchool } = require('../src/utils/schoolScope');
const Paper = require('../src/models/StandalonePaper');
const Sitting = require('../src/models/StandalonePaperSession');
const User = require('../src/models/User');
const Subject = require('../src/models/Subject');
const teacherService = require('../src/services/standalonePaper.service');
const studentService = require('../src/services/standalonePaperSession.service');
const uri = process.env.FOCUS_TEST_MONGO_URI;

test('teacher opt-in preserves the existing attempt; other exams still lock', { skip: !uri }, async () => {
  assert.match(uri, /^mongodb:\/\/(127\.0\.0\.1|localhost):\d+\//);
  await mongoose.connect(uri, { dbName: 'exit_resume_' + Date.now() });
  const id = () => new mongoose.Types.ObjectId();
  const school = id(), teacher = id(), student = id(), subject = id();
  const scheduled = '2020-01-01';
  try {
    await User.collection.insertMany([
      { _id: teacher, schoolId: school, role: 'teacher', email: 'teacher@fixture.invalid', assignedStudents: [student], subjectSpecialties: ['Business'] },
      { _id: student, schoolId: school, role: 'student', email: 'student@fixture.invalid' },
    ]);
    await Subject.collection.insertOne({ _id: subject, schoolId: school, name: 'Business' });
    await runInSchool(school, async () => {
      const fixture = { schoolId: school, teacherId: teacher, studentId: student, subjectId: subject,
        paperKind: 'EXAM', sessionType: 'morning', targetDate: scheduled };
      const makePaper = () => Paper.create({ ...fixture, title: 'Fixture', status: 'published',
        items: [{ itemType: 'OBJECTIVE', prompt: 'Choose A', options: ['A', 'B', 'C', 'D'], correctIndex: 0 }] });
      const accommodation = await makePaper();
      const strict = await makePaper();
      const deadline = new Date(Date.now() + 600000);
      const makeSession = (paperId) => Sitting.create({ ...fixture, paperId, status: 'active',
        endsAt: deadline, responses: [{ itemIndex: 0, itemType: 'OBJECTIVE', selectedOptionIndex: 0 }] });
      const sitting = await makeSession(accommodation._id);
      const strictSitting = await makeSession(strict._id);
      const studentContext = { studentId: String(student), requesterId: String(student) };
      const update = { teacherId: teacher, paperId: accommodation._id, payload: { allowExitAndResume: true } };
      await assert.rejects(teacherService.updateStandalonePaper({ ...update, teacherId: id() }), /access/);
      assert.equal((await teacherService.updateStandalonePaper(update)).allowExitAndResume, true);
      const leave = (sessionId) => studentService.recordStandalonePaperIntegrityEvent({
        ...studentContext, sessionId, payload: { eventType: 'page_hidden' },
      });
      await leave(sitting._id);
      const left = await leave(sitting._id);
      assert.equal(left.session.status, 'active');
      assert.equal(left.session.integrityEvents.length, 2);
      assert.equal((await leave(strictSitting._id)).session.status, 'locked');
      assert.equal((await studentService.listAvailableStandalonePapersForStudent(studentContext)).length, 1);
      const open = () => studentService.startStandalonePaperSession({ ...studentContext, paperId: accommodation._id });
      const next = await open();
      assert.equal(next.session.id, String(sitting._id));
      assert.equal(next.session.responses[0].selectedOptionIndex, 0);
      assert.equal(new Date(next.session.endsAt).getTime(), deadline.getTime());
      await teacherService.updateStandalonePaper({ ...update, payload: { allowExitAndResume: false } });
      await assert.rejects(open(), /scheduled date/);
      await teacherService.updateStandalonePaper(update);
      await Sitting.updateOne({ _id: sitting._id }, { $set: { status: 'submitted' } });
      assert.equal((await studentService.listAvailableStandalonePapersForStudent(studentContext)).length, 0);
      await assert.rejects(open(), /scheduled date/);
    });
  } finally {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
});
