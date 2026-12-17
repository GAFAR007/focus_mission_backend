/**
 * WHAT: Tests teacher exports and student handouts using synthetic data.
 * WHY: Saved answers, permissions and paper state must survive read-only export.
 * HOW: Use disposable MongoDB and extract the actual PDF output.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const mongoose = require('mongoose');
const { PDFParse } = require('pdf-parse');
const { runInSchool } = require('../src/utils/schoolScope');
const User = require('../src/models/User');
const Subject = require('../src/models/Subject');
const School = require('../src/models/School');
const Paper = require('../src/models/StandalonePaper');
const Sitting = require('../src/models/StandalonePaperSession');
const Result = require('../src/models/ResultPackage');
const service = require('../src/services/standalonePaperResult.service');
const delivery = require('../src/services/standalonePaperSession.service');
const id = () => new mongoose.Types.ObjectId();
const uri = process.env.FOCUS_TEST_MONGO_URI;
async function pdfText(bytes) {
  const parser = new PDFParse({ data: bytes });
  try { const parsed = await parser.getText();
    assert.match(parsed.text, new RegExp(`Page ${parsed.total} of ${parsed.total}`), 'footer must not create extra pages');
    return parsed.text; } finally { await parser.destroy(); }
}
test('Test and Exam handouts and results preserve work and authorization', { skip: !uri }, async () => {
  assert.match(uri, /^mongodb:\/\/(127\.0\.0\.1|localhost):\d+\//);
  await mongoose.connect(uri, { dbName: `synthetic_pdf_${Date.now()}` });
  const school = id(), teacher = id(), student = id(), other = id(), subject = id();
  try {
    await School.collection.insertOne({ _id: school, name: 'Synthetic PDF School', active: true });
    await User.collection.insertMany([
      { _id: teacher, schoolId: school, email: 'teacher@fixture.invalid', role: 'teacher', name: 'Fixture Teacher', assignedStudents: [student] },
      { _id: student, schoolId: school, email: 'alex@fixture.invalid', role: 'student', name: 'Alex Example' },
      { _id: other, schoolId: school, email: 'other@fixture.invalid', role: 'student', name: 'Other Fixture' },
    ]);
    await Subject.collection.insertOne({ _id: subject, schoolId: school, name: 'Digital Skills' });
    await runInSchool(school, async () => {
      for (const kind of ['TEST', 'EXAM']) {
        const paperId = id(), sessionId = id(), resultId = id();
        const items = [
          { itemType: 'OBJECTIVE', prompt: 'Which device is used to type?', options: ['Keyboard', 'Monitor', 'Speaker', 'Printer'], correctIndex: 0, explanation: 'SECRET_KEY' },
          { itemType: 'THEORY', prompt: 'Explain how you would save a document.', expectedAnswer: 'SECRET_KEY', minWordCount: 20 },
          { itemType: 'OBJECTIVE', prompt: 'Which icon would you use to open a folder?', imageDescription: 'A folder icon.', imageDataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAHgAAABGCAIAAACIdsdYAAAAz0lEQVR4nO3XwQ2DMBAAQdpI/4WSDoIFzhrEzPsk3+3P205iW73AWwgdEToidEToiNARoSNCR4SOHIT+rNPcnxE6MhS6WWXto/8mdEToiNARoSNCR4SOCB2574fliYSOXA39e4Z9IJTQcwgdEToidEToiNARoSNCR4SOCB0ROiJ0ROiI0BGhI0JHhI4IHRE6InRE6IjQEaEjQkeEjggdEToidEToiNARoSNCR4SOCB0ROiJ0ZE5oBgkdOR+aWYSOCB0ROiJ0ROiI0BGhI0JHvm/PD9JiUNOMAAAAAElFTkSuQmCC', options: ['Folder', 'Speaker', 'Battery', 'Clock'], correctIndex: 0 },
          { itemType: 'THEORY', prompt: 'Describe how you would check that your work was saved.', expectedAnswer: 'SECRET_KEY', minWordCount: 30 },
          { itemType: 'FILL_GAP', prompt: 'A useful name for a saved file is ____.', acceptedAnswers: ['SECRET_KEY'] },
        ];
        const paper = { _id: paperId, teacherId: teacher, studentId: student, subjectId: subject, schoolId: school,
          paperKind: kind, title: 'Digital Skills Practice', status: 'published', sessionType: 'morning', targetDate: '2026-12-17', items };
        await Paper.collection.insertOne(paper);
        const access = { teacherId: teacher, paperId, studentId: student };
        const blank = await service.exportResult({ ...access, progress: true, blank: true });
        assert.match(await pdfText(blank.bytes), /Not started - 0 of 5 answered/);
        assert.doesNotMatch(await pdfText(blank.bytes), /SECRET_KEY|Mark:|Feedback:|Overall result|Attempt 1/);
        assert.equal(await Sitting.countDocuments({ paperId }), 0);
        await assert.rejects(service.exportResult(access), /No completed/);
        const sitting = { _id: sessionId, schoolId: school, paperId, teacherId: teacher, studentId: student, subjectId: subject,
          paperKind: kind, paperSnapshot: paper, attemptNumber: 2, status: 'active', startedAt: new Date(),
          targetDate: paper.targetDate, sessionType: 'morning', totalItems: 5, answeredCount: 3,
          responses: [{ itemIndex: 0, itemType: 'OBJECTIVE', selectedOptionIndex: 1 },
            { itemIndex: 1, itemType: 'THEORY', textAnswer: 'I choose Save As, type my filename,\nand press Save.', teacherScorePercent: null },
            { itemIndex: 4, itemType: 'FILL_GAP', textAnswer: 'My class notes' }] };
        await Sitting.collection.insertOne(sitting);
        const attempt = { ...access, sessionId };
        // Exercise the shipping route and bearer middleware, including student rejection.
        const express = require('express');
        const jwt = require('jsonwebtoken');
        const app = express();
        app.use('/teacher', require('../src/routes/teacher.routes'));
        app.use((error, req, res, next) => res.status(error.statusCode || 500).json({ message: error.message }));
        const server = await new Promise(resolve => { const running = app.listen(0, '127.0.0.1', () => resolve(running)); });
        try {
          const url = `http://127.0.0.1:${server.address().port}/teacher/standalone-papers/${paperId}/students/${student}/attempts/${sessionId}/progress.pdf`;
          assert.equal((await fetch(url)).status, 401);
          const token = who => jwt.sign({ sub: String(who) }, process.env.JWT_SECRET || 'development-secret');
          assert.equal((await fetch(url, { headers: { Authorization: `Bearer ${token(student)}` } })).status, 403);
          const authorized = await fetch(url, { headers: { Authorization: `Bearer ${token(teacher)}` } });
          assert.equal(authorized.status, 200);
          assert.equal(authorized.headers.get('cache-control'), 'private, no-store');
          assert.match(await pdfText(Buffer.from(await authorized.arrayBuffer())), /I choose Save As/);
        } finally { await new Promise(resolve => server.close(resolve)); }

        // Legacy active work may use an unchanged published paper, never a draft.
        await Sitting.collection.updateOne({ _id: sessionId }, { $unset: { paperSnapshot: '' } });
        await Paper.collection.updateOne({ _id: paperId }, { $set: { updatedAt: new Date('2026-01-01') } });
        assert.match(await pdfText((await service.exportResult({ ...attempt, progress: true })).bytes), /I choose Save As/);
        await Paper.collection.updateOne({ _id: paperId }, { $set: { updatedAt: new Date(Date.now() + 10000) } });
        await assert.rejects(service.exportResult({ ...attempt, progress: true }), /original question snapshot/);
        await Sitting.collection.updateOne({ _id: sessionId }, { $set: { paperSnapshot: paper } });
        const before = JSON.stringify(await Sitting.findById(sessionId).lean());
        const inProgress = await service.exportResult({ ...attempt, progress: true });
        assert.ok(inProgress.bytes.includes(Buffer.from('/Subtype /Image')));
        assert.match(await pdfText(inProgress.bytes), /In progress - 3 of 5 answered/);
        assert.match(await pdfText(inProgress.bytes), /I choose Save As/);
        assert.doesNotMatch(await pdfText(inProgress.bytes), /SECRET_KEY|Mark:|Feedback:|Overall result/);
        assert.equal(JSON.stringify(await Sitting.findById(sessionId).lean()), before);
        assert.equal((await delivery.getLatestStandalonePaperSessionForTeacher(access)).id, String(sessionId));
        await assert.rejects(service.exportResult({ ...attempt, blank: true }), /Blank worksheets/);
        await assert.rejects(service.exportResult(attempt), /No completed/);
        for (const wrong of [{ studentId: other }, { teacherId: other }, { sessionId: id() }, { paperId: id() }]) {
          await assert.rejects(service.exportResult({ ...attempt, progress: true, ...wrong }));
        }
        await assert.rejects(runInSchool(id(), () => service.exportResult({ ...attempt, progress: true })), /not found/);
        await User.collection.updateOne({ _id: teacher }, { $set: { assignedStudents: [] } });
        await assert.rejects(service.exportResult({ ...attempt, progress: true }), /not assigned/);
        await User.collection.updateOne({ _id: teacher }, { $set: { assignedStudents: [student] } });
        await Sitting.collection.insertOne({ ...sitting, _id: id(), studentId: other, createdAt: new Date(Date.now() + 10000) });
        assert.equal((await delivery.getLatestStandalonePaperSessionForTeacher(access)).id, String(sessionId));
        await Sitting.collection.updateOne({ _id: sessionId }, { $set: { 'responses.1.textAnswer': 'Resumed saved answer' } });
        assert.match(await pdfText((await service.exportResult({ ...attempt, progress: true })).bytes), /Resumed saved answer/);
        await Paper.collection.updateOne({ _id: paperId }, { $set: { 'items.0.prompt': 'EDITED_DRAFT' } });
        assert.doesNotMatch(await pdfText((await service.exportResult({ ...attempt, progress: true })).bytes), /EDITED_DRAFT/);
        const completedResponses = [...sitting.responses,
          { itemIndex: 2, itemType: 'OBJECTIVE', selectedOptionIndex: 0 },
          { itemIndex: 3, itemType: 'THEORY', textAnswer: 'I reopen the file and read it.', teacherScorePercent: null }];
        await Sitting.collection.updateOne({ _id: sessionId }, { $set: { status: 'submitted', submittedAt: new Date('2026-12-17T10:30:00Z'), responses: completedResponses, resultPackageId: resultId } });
        await Result.collection.insertOne({ _id: resultId, schoolId: school, studentId: student, teacherId: teacher,
          meta: { studentName: 'Alex Example', subject: 'Digital Skills', missionTitle: paper.title },
          evidence: { paperId: String(paperId), reviewStatus: 'pending_review', overallScorePercent: 0,
            questions: items.map((q, i) => ({ ...q, correctness: i !== 0, pointsEarned: i === 0 ? 0 : 1, maxPoints: 1 })) } });
        const submitted = await service.exportResult({ ...attempt, progress: true });
        assert.doesNotMatch(await pdfText(submitted.bytes), /Mark:|Feedback:|Overall result|SECRET_KEY/);
        const unmarked = await pdfText((await service.exportResult(attempt)).bytes);
        assert.match(unmarked, /Overall result: Not yet marked/);
        assert.match(unmarked, /Mark: Not yet marked/);
        assert.match(unmarked, /Multiple-choice result: 1 \/ 2/);
        await Sitting.collection.updateOne({ _id: sessionId }, { $set: { 'responses.1.teacherScorePercent': 0, 'responses.1.teacherFeedback': 'PRIVATE_FEEDBACK' } });
        const partial = await pdfText((await service.exportResult(attempt)).bytes);
        assert.match(partial, /Mark: 0%/); assert.match(partial, /PRIVATE_FEEDBACK/); assert.match(partial, /Not yet marked/);
        assert.doesNotMatch(await pdfText((await service.exportResult({ ...attempt, progress: true })).bytes), /PRIVATE_FEEDBACK/);
        await Result.collection.updateOne({ _id: resultId }, { $set: { 'evidence.reviewStatus': 'scored', 'evidence.overallScorePercent': 65 } });
        assert.match(await pdfText((await service.exportResult(attempt)).bytes), /Overall result: 65%/);
        await Sitting.collection.updateOne({ _id: sessionId }, { $set: { status: 'time_expired', submittedReason: 'time_expired' } });
        assert.match(await pdfText((await service.exportResult(attempt)).bytes), /time expired/);
        const readAll = async () => JSON.stringify(await Promise.all([Paper.findById(paperId).lean(), Sitting.findById(sessionId).lean(), Result.findById(resultId).lean()]));
        const allBefore = await readAll();
        await service.exportResult(attempt); await service.exportResult({ ...attempt, progress: true });
        assert.equal(await readAll(), allBefore);
        if (kind === 'TEST' && process.env.FOCUS_PDF_SAMPLE_DIR) {
          await fs.mkdir(process.env.FOCUS_PDF_SAMPLE_DIR, { recursive: true });
          for (const [name, bytes] of [['01-completed-unmarked.pdf', submitted.bytes], ['02-in-progress.pdf', inProgress.bytes], ['03-not-started-blank-worksheet.pdf', blank.bytes]]) {
            await fs.writeFile(`${process.env.FOCUS_PDF_SAMPLE_DIR}/${name}`, bytes);
          }
        }
      }
    });
  } finally { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); }
});
