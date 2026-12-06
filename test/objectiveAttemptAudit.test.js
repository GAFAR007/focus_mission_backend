/**
 * WHAT: Verifies server-owned objective marks and durable unsuccessful attempts.
 * WHY: Restart must preserve history without granting XP or finalizing work.
 * HOW: Run real services against a disposable loopback MongoDB replica set.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const studentService = require('../src/services/student.service');
const Mission = require('../src/models/Mission');
const User = require('../src/models/User');
const Subject = require('../src/models/Subject');
const AuditLog = require('../src/models/AuditLog');
const ResultPackage = require('../src/models/ResultPackage');
const SessionLog = require('../src/models/SessionLog');
const uri = process.env.FOCUS_TEST_MONGO_URI;

test('Q5/Q8 restart audits and 60/70 assessment marks remain server-owned', { skip: !uri }, async () => {
  assert.match(uri, /^mongodb:\/\/(127\.0\.0\.1|localhost):\d+\//);
  await mongoose.connect(uri, { dbName: `objective_attempt_test_${Date.now()}` });
  try {
    await require('../src/services/school.service').migrateCurrentSchool();
    const school = await require('../src/services/school.service').currentSchool();
    await require('../src/utils/schoolScope').runInSchool(school._id, async () => {
      const teacher = await User.create({ name: 'Teacher fixture', email: 'teacher@example.invalid', passwordHash: 'fixture', role: 'teacher' });
      const student = await User.create({ name: 'Student fixture', email: 'student@example.invalid', passwordHash: 'fixture', role: 'student' });
      const subject = await Subject.create({ name: 'Business', icon: 'business' });
      const createMission = (count, status = 'published') => Mission.create({ studentId: student._id, subjectId: subject._id, createdBy: teacher._id,
        title: `Objective ${count}`, taskCodes: ['P1'], sessionType: 'morning', status,
        availableOnDate: '2026-09-01', availableOnDay: 'Tuesday',
        questions: Array.from({ length: count }, (_, i) => ({ prompt: `Question ${i}`, options: ['a', 'b', 'c', 'd'], correctIndex: 0 })) });
      const payload = (mission, indexes) => ({ studentId: String(student._id), subjectId: String(subject._id), sessionType: 'morning',
        missionId: String(mission._id), requesterId: String(student._id), requesterRole: 'student',
        completedQuestions: 60, correctAnswers: 60,
        resultEvidence: { questionResponses: indexes.map((selectedIndex, questionIndex) => ({ questionIndex, selectedIndex })) } });
      const xpBefore = (await User.findById(student._id)).xp;
      for (const [size, indexes] of [[5, [0, 0, 1]], [8, [0, 0, 0, 0, 0, 0, 0, 1]], [10, [0, 0, 0, 0, 0, 0, 1, 1, 1, 1]]]) {
        const mission = await createMission(size);
        const attempt = await studentService.completeSession(payload(mission, indexes));
        assert.equal(attempt.retryRequired, true);
        assert.equal(attempt.correctAnswers, indexes.filter(v => v === 0).length);
        const saved = await Mission.findById(mission._id).lean();
        assert.equal(saved.completedAt, null);
        assert.equal(saved.latestResultPackageId, null);
        assert.equal((await User.findById(student._id)).xp, xpBefore);
        assert.equal(await ResultPackage.countDocuments({ missionId: mission._id }), 0);
        assert.equal(await SessionLog.countDocuments({ missionId: mission._id }), 0);
        const audit = await AuditLog.findById(attempt.attemptId).lean();
        assert.equal(audit.type, 'mission_retry_required');
        assert.equal(audit.metadata.questionResponses.length, indexes.length);
        // A new full attempt adds history instead of overwriting the old entry.
        await studentService.completeSession(payload(mission, indexes));
        assert.equal(await AuditLog.countDocuments({ 'metadata.missionId': String(mission._id) }), 2);
      }
      const assessment = await createMission(10);
      await assert.rejects(studentService.completeSession(payload(assessment, [0, 0, 1])), { statusCode: 422 });
      const duplicate = payload(assessment, Array(10).fill(0));
      duplicate.resultEvidence.questionResponses[1].questionIndex = 0;
      await assert.rejects(studentService.completeSession(duplicate), { statusCode: 422 });
      const invalid = payload(assessment, Array(10).fill(0));
      invalid.resultEvidence.questionResponses[9].selectedIndex = 8;
      await assert.rejects(studentService.completeSession(invalid), { statusCode: 422 });
      const missing = payload(assessment, []);
      await assert.rejects(studentService.completeSession(missing), { statusCode: 422 });
      await assert.rejects(studentService.completeSession({ ...payload(assessment, Array(10).fill(0)), requesterId: String(teacher._id) }), { statusCode: 403 });
      const draft = await createMission(10, 'draft');
      await assert.rejects(studentService.completeSession(payload(draft, Array(10).fill(0))), { statusCode: 404 });
      const success = await studentService.completeSession(payload(assessment, [0, 0, 0, 0, 0, 0, 0, 1, 1, 1]));
      assert.equal(success.retryRequired, undefined);
      const result = await ResultPackage.findById(success.resultPackageId).lean();
      assert.equal(result.meta.score.correct, 7);
      assert.equal(result.meta.score.percent, 70);
      assert.ok((await Mission.findById(assessment._id)).completedAt);
      await assert.rejects(studentService.completeSession(payload(assessment, Array(10).fill(0))), { statusCode: 409 });
      assert.equal(await ResultPackage.countDocuments({ missionId: assessment._id }), 1);
      assert.equal(await AuditLog.countDocuments({ type: 'mission_retry_required' }), 6);
    });
  } finally {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
});
