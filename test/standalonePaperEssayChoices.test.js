/**
 * WHAT: Verifies optional A-D support on Test and Exam essay-builder gaps.
 * WHY: Choices must survive import and teacher saves without changing the
 * existing text-answer marking, hiding writing, or exposing teacher keys.
 * HOW: Exercise real services/models with synthetic loopback database records.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { runInSchool } = require('../src/utils/schoolScope');
const User = require('../src/models/User');
const Subject = require('../src/models/Subject');
const Paper = require('../src/models/StandalonePaper');
const teacherService = require('../src/services/standalonePaper.service');
const player = require('../src/services/standalonePaperSession.service');
const uri = process.env.FOCUS_TEST_MONGO_URI;
const options = [
  'HomePage.html', 'index.html', 'AboutPage.html', 'ContactBusiness.html',
];
const item = {
  itemType: 'FILL_GAP',
  learningText: 'Read the filename in the Home link.',
  prompt: 'The href names _____.',
  options,
  expectedAnswer: 'HomePage.html',
  acceptedAnswers: ['HomePage.html'],
};
const source = `Business essay builder
UNIT TEXT: Check the original Home link before answering.
Fill Gap 1
Learn First: Read the filename in the Home link.
Prompt: The href names _____.
Options:
A) HomePage.html
B) index.html
C) AboutPage.html
D) ContactBusiness.html
Expected Answer: HomePage.html
Accepted Answers: HomePage.html
Explanation: The current href names HomePage.html.`;

test('essay choices import, persist, resume and mark as text in Test and Exam', {
  skip: !uri,
}, async () => {
  assert.match(uri, /^mongodb:\/\/(127\.0\.0\.1|localhost):\d+\//);
  await mongoose.connect(uri, { dbName: `essay_choices_${Date.now()}` });
  try {
    await runInSchool(new mongoose.Types.ObjectId(), async () => {
      const student = await User.create({
        name: 'Synthetic learner', email: 'essay-learner@fixture.invalid',
        role: 'student', passwordHash: 'fixture',
      });
      const teacher = await User.create({
        name: 'Synthetic teacher', email: 'essay-teacher@fixture.invalid',
        role: 'teacher', passwordHash: 'fixture', assignedStudents: [student._id],
        subjectSpecialty: 'Business', subjectSpecialties: ['Business'],
      });
      const subject = await Subject.create({ name: 'Business', icon: 'business' });
      const teacherId = String(teacher._id);
      for (const paperKind of ['TEST', 'EXAM']) {
        const payload = {
          studentId: String(student._id), subjectId: String(subject._id),
          paperKind, sessionType: 'morning', title: 'Synthetic essay choices',
          targetDate: '2020-01-01', durationMinutes: 30, items: [item],
        };
        for (const heading of ['Fill Gap 1', 'Question 1']) {
          const imported = await teacherService.uploadStandalonePaperSourceDraft({
            teacherId,
            payload: { ...payload, importKind: 'ESSAY' },
            file: {
              originalname: 'essay.txt', mimetype: 'text/plain',
              buffer: Buffer.from(source.replace('Fill Gap 1', heading)),
            },
          });
          assert.equal(imported.draftReadiness.status, 'ready');
          assert.equal(imported.prefilledPaper.items[0].itemType, 'FILL_GAP');
          assert.deepEqual(imported.prefilledPaper.items[0].options, options);
        }
        const draft = await teacherService.createStandalonePaper({ teacherId, payload });
        assert.deepEqual(draft.items[0].options, options);
        const updated = await teacherService.updateStandalonePaper({
          teacherId, paperId: draft.id, payload: { items: draft.items },
        });
        assert.deepEqual(updated.items[0].options, options);
        // WHY: Publish synthetic fixtures directly to isolate response behavior
        // from timetable approval, which has its own integration coverage.
        await Paper.updateOne({ _id: draft.id }, {
          $set: { status: 'published', recoveryDate: '2020-01-01' },
        });
        const access = {
          studentId: String(student._id), requesterId: String(student._id),
          paperId: draft.id,
        };
        const started = await player.startStandalonePaperSession(access);
        assert.deepEqual(started.paper.items[0].options, options);
        assert.equal(started.paper.items[0].expectedAnswer, undefined);
        assert.equal(started.paper.items[0].correctIndex, undefined);
        const sitting = { ...access, sessionId: started.session.id };
        await player.saveStandalonePaperSessionProgress({
          ...sitting, payload: { itemIndex: 0, textAnswer: options[0] },
        });
        const resumed = await player.startStandalonePaperSession(access);
        assert.equal(resumed.session.responses[0].textAnswer, options[0]);
        // WHY: The selected text is the answer; a forged objective index cannot
        // change fill-gap marking or replace a student's written response.
        await player.saveStandalonePaperSessionProgress({
          ...sitting,
          payload: { itemIndex: 0, textAnswer: 'index.html', selectedOptionIndex: 0 },
        });
        const wrong = await player.submitStandalonePaperSession(sitting);
        assert.equal(wrong.session.autoScorePercent, 0);
        await assert.rejects(teacherService.updateStandalonePaper({
          teacherId, paperId: draft.id, payload: { items: [item] },
        }), /unpublished/);
        const second = await teacherService.createStandalonePaper({ teacherId, payload });
        await Paper.updateOne({ _id: second.id }, {
          $set: { status: 'published', recoveryDate: '2020-01-01' },
        });
        const next = await player.startStandalonePaperSession({
          ...access, paperId: second.id,
        });
        const nextAccess = { ...access, paperId: second.id, sessionId: next.session.id };
        await player.saveStandalonePaperSessionProgress({
          ...nextAccess, payload: { itemIndex: 0, textAnswer: options[0] },
        });
        const correct = await player.submitStandalonePaperSession(nextAccess);
        assert.equal(correct.session.autoScorePercent, 100);
        for (const invalid of [options.slice(0, 3), ['wrong', 'other', 'another', 'last']]) {
          await assert.rejects(teacherService.createStandalonePaper({
            teacherId, payload: { ...payload, items: [{ ...item, options: invalid }] },
          }), /four options|accepted answer/);
        }
        const legacy = await teacherService.createStandalonePaper({
          teacherId, payload: { ...payload, items: [{ ...item, options: [] }] },
        });
        assert.deepEqual(legacy.items[0].options, []);
      }
    });
  } finally {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
});
