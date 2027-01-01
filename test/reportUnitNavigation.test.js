/**
 * WHAT: Exercises numbered report units, exact criterion isolation and migration.
 * WHY: Repeated P/M/D codes must never mix evidence or teacher comments.
 * HOW: Use real authenticated routes and transactions in disposable local Mongo.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { argumentsFor, assignReportUnitNumber } = require('../src/utils/assignReportUnitNumber');
const School = require('../src/models/School');
const User = require('../src/models/User');
const Subject = require('../src/models/Subject');
const Timetable = require('../src/models/Timetable');
const Unit = require('../src/models/Unit');
const Criterion = require('../src/models/Criterion');
const Mission = require('../src/models/Mission');
const ResultPackage = require('../src/models/ResultPackage');
const Draft = require('../src/models/CriterionReportDraft');
const { runInSchool } = require('../src/utils/schoolScope');
const { saveNumberedReportUnit } = require('../src/services/reportUnit.service');
const app = require('../src/app');
const uri = process.env.FOCUS_TEST_MONGO_URI;

test('migration arguments require explicit scope, number and backup', () => {
  assert.throws(() => argumentsFor([]), /school/);
  assert.throws(() => argumentsFor(['--school', String(new mongoose.Types.ObjectId()), '--subject', String(new mongoose.Types.ObjectId()), '--number', '11', '--apply']), /backup/);
});

test('numbered reports preserve evidence, permissions and unit ownership', { skip: !uri }, async t => {
  assert.match(uri, /^mongodb:\/\/(127\.0\.0\.1|localhost):\d+\//);
  await mongoose.connect(uri, { dbName: `report_units_${Date.now()}` });
  let server;
  try {
    await Promise.all([Unit.init(), Draft.init()]);
    const school = await School.create({ name: 'Report fixture school', xpTrackingStartedAt: new Date() });
    const f = await runInSchool(school._id, async () => {
      const teacher = await User.create({ name: 'Teacher', email: 'teacher@fixture.invalid', role: 'teacher', passwordHash: 'synthetic' });
      const student = await User.create({ name: 'Student', email: 'student@fixture.invalid', role: 'student', passwordHash: 'synthetic' });
      const stranger = await User.create({ name: 'Other teacher', email: 'other@fixture.invalid', role: 'teacher', passwordHash: 'synthetic' });
      const subject = await Subject.create({ name: 'Business', icon: 'business', requiredCertificationTaskCodes: ['P1', 'P2', 'M2', 'D1'] });
      await Timetable.create({ studentId: student._id, day: 'Monday', morningSubject: subject._id, afternoonSubject: subject._id, morningTeacherId: teacher._id, afternoonTeacherId: teacher._id });
      const mission = await Mission.create({ studentId: student._id, subjectId: subject._id, createdBy: teacher._id,
        title: 'Original P2 essay', sessionType: 'morning', status: 'published', taskCodes: ['P2'],
        taskFocusAssignedAt: new Date(), draftFormat: 'ESSAY_BUILDER', questions: [] });
      const result = await ResultPackage.create({ studentId: student._id, subjectId: subject._id, teacherId: teacher._id, missionId: mission._id,
        missionType: 'ESSAY_BUILDER', meta: { studentName: 'Student', studentId: String(student._id), missionTitle: mission.title, submitTime: new Date() },
        evidence: { finalEssayText: 'Original Unit 11 essay.', finalWordCount: 5, teacherReviewStatus: 'scored', teacherReview: { scoreCorrect: 80, scoreTotal: 100, scorePercent: 80 } } });
      await Mission.updateOne({ _id: mission._id }, { latestResultPackageId: result._id });
      await Draft.create({ studentId: student._id, subjectId: subject._id, taskCode: 'P2', criterionWording: 'Original P2 LO', essayTeacherComment: 'Legacy Unit 11 comment', updatedBy: teacher._id });
      return { teacher, student, stranger, subject, mission, result };
    });
    const scoped = fn => runInSchool(school._id, fn);
    const beforeMission = await scoped(() => Mission.findById(f.mission._id).lean());
    const beforeResult = await scoped(() => ResultPackage.findById(f.result._id).lean());
    server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    const base = `http://127.0.0.1:${server.address().port}/api/teacher/students/${f.student._id}/subjects/${f.subject._id}`;
    async function req(path, { method = 'GET', body, user = f.teacher, binary = false, studentId = f.student._id } = {}) {
      const response = await fetch(base.replace(String(f.student._id), String(studentId)) + path, { method, headers: { 'Content-Type': 'application/json', ...(user ? { Authorization: `Bearer ${jwt.sign({ sub: String(user._id), role: user.role }, process.env.JWT_SECRET || 'development-secret')}` } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
      return { status: response.status, body: binary ? Buffer.from(await response.arrayBuffer()) : await response.json() };
    }
    let unit11;
    await t.test('explicit Business migration is atomic, idempotent and preserves marks and timestamps', async () => {
      await assert.rejects(scoped(() => saveNumberedReportUnit({ subject: f.subject, unitNumber: 11, assignUnassigned: true, expectedUnassignedMissions: 2 })), /Unassigned work changed/);
      assert.equal(await scoped(() => Unit.countDocuments({})), 0);
      const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'report-unit-migration-'));
      t.after(() => fs.rm(directory, { recursive: true, force: true }));
      const options = { school: String(school._id), subject: String(f.subject._id), number: 11 };
      const preview = await assignReportUnitNumber(options);
      assert.equal(preview.mode, 'dry-run');
      assert.equal(preview.unassigned, 1);
      assert.equal(await scoped(() => Unit.countDocuments({})), 0);
      const backup = path.join(directory, 'before.ejson');
      const saved = await assignReportUnitNumber({ ...options, apply: true, backup, 'expected-unassigned': '1' });
      assert.equal(saved.mode, 'applied');
      assert.equal(saved.verifiedMissions, 1);
      assert.equal((await fs.stat(backup)).mode & 0o777, 0o600);
      assert.equal(JSON.parse(await fs.readFile(backup, 'utf8')).missions.length, 1);
      unit11 = saved.unitId;
      assert.equal(saved.linkedMissions, 1);
      assert.equal(saved.linkedDrafts, 1);
      const again = await scoped(() => saveNumberedReportUnit({ subject: f.subject, unitNumber: 11, assignUnassigned: true }));
      assert.equal(again.unitId, unit11);
      assert.equal(again.linkedMissions, 0);
      const after = await scoped(() => Mission.findById(f.mission._id).lean());
      assert.equal(String(after.unitId), unit11);
      delete after.unitId;
      delete beforeMission.unitId;
      assert.deepEqual(after, beforeMission);
      assert.deepEqual(await scoped(() => ResultPackage.findById(f.result._id).lean()), beforeResult);
      assert.equal((await scoped(() => User.findById(f.student._id))).xp, 0);
      assert.equal((await scoped(() => Unit.findById(unit11))).isActive, false);
    });
    await t.test('navigation uses saved units and distinct grouped criterion codes', async () => {
      const nav = await req('/report-navigation');
      assert.equal(nav.status, 200, JSON.stringify(nav.body));
      assert.equal(nav.body.units[0].title, 'Unit 11');
      assert.deepEqual(nav.body.units[0].criteria.map(c => [c.code, c.group]), [['P1','Pass'],['P2','Pass'],['M2','Merit'],['D1','Distinction']]);
      const report = await req(`/task-focus/P2/draft-report?unitId=${unit11}`);
      assert.equal(report.body.report.title, 'Business – Unit 11');
      assert.equal(report.body.report.essay.finalEssayText, 'Original Unit 11 essay.');
      assert.equal(report.body.report.essay.teacherComment, 'Legacy Unit 11 comment');
      assert.equal((await req('/task-focus/P2/draft-report')).body.report.unit.id, unit11);
    });
    let unit12;
    await t.test('simultaneous unit saves reuse one inactive report unit', async () => {
      const responses = await Promise.all([req('/report-units', { method: 'POST', body: { unitNumber: 12 } }), req('/report-units', { method: 'POST', body: { unitNumber: 12 } })]);
      for (const r of responses) assert.equal(r.status, 200, JSON.stringify(r.body));
      unit12 = responses[0].body.unitId;
      assert.equal(responses[1].body.unitId, unit12);
      assert.equal(await scoped(() => Unit.countDocuments({ unitNumber: 12 })), 1);
      await scoped(() => Criterion.create({ subjectId: f.subject._id, unitId: unit12, title: 'P2', description: 'Official Unit 12 P2 description', requiredWordCount: 100 }));
      const report = await req(`/task-focus/P2/draft-report?unitId=${unit12}`);
      assert.equal(report.body.report.hasSubmittedEvidence, false);
      assert.equal(report.body.report.criterionWording, 'Official Unit 12 P2 description');
      assert.equal(report.body.report.essay.finalEssayText, '');
      const nav = await req('/report-navigation');
      assert.deepEqual(nav.body.units.find(u => u.id === unit12).criteria.map(c => c.code), ['P1','P2','M2','D1']);
    });
    await t.test('all configured objectives and saved wording remain available without learner evidence', async () => {
      const codes = ['P1','P2','P3','P4','P5','P6','P7','M1','M2','M3','D1','D2'];
      const { learner, source } = await scoped(async () => {
        await Unit.updateOne({ _id: unit11 }, { reportTaskCodes: codes });
        const learner = await User.create({ name: 'No work learner', email: 'no-work@fixture.invalid', role: 'student', passwordHash: 'synthetic' });
        const source = await User.create({ name: 'Private source learner', email: 'source@fixture.invalid', role: 'student', passwordHash: 'synthetic' });
        await Timetable.create({ studentId: learner._id, day: 'Monday', morningSubject: f.subject._id, afternoonSubject: f.subject._id, morningTeacherId: f.teacher._id, afternoonTeacherId: f.teacher._id });
        for (const code of ['P1','P2','P3','P4','P5']) {
          await Draft.create({ studentId: source._id, subjectId: f.subject._id, taskCode: code,
            legacyUnitId: unit11, criterionWording: `${code} saved teacher objective`,
            essayTeacherComment: 'PRIVATE SOURCE COMMENT', updatedBy: f.teacher._id });
        }
        await Draft.create({ studentId: learner._id, subjectId: f.subject._id, taskCode: 'P3',
          legacyUnitId: unit11, criterionWording: 'Selected learner P3 override', updatedBy: f.teacher._id });
        await Draft.create({ studentId: f.stranger._id, subjectId: f.subject._id, taskCode: 'P2',
          legacyUnitId: unit11, criterionWording: 'OTHER TEACHER PRIVATE WORDING', updatedBy: f.stranger._id });
        await Draft.updateOne({ studentId: source._id, taskCode: 'P2' }, { $set: { [`unitDrafts.${unit12}`]: {
          criterionWording: 'OTHER UNIT WORDING', updatedBy: f.teacher._id, updatedAt: new Date(),
        } } });
        return { learner, source };
      });
      const before = await scoped(() => Draft.find({}).sort({ _id: 1 }).lean());
      const nav = await req('/report-navigation', { studentId: learner._id });
      assert.equal(nav.status, 200, JSON.stringify(nav.body));
      const unit = nav.body.units.find(u => u.id === unit11);
      assert.equal(unit.workCount, 0);
      assert.deepEqual(unit.criteria.map(c => c.code), codes);
      for (const code of ['P1','P2','P3','P4','P5']) {
        assert.ok(unit.criteria.find(c => c.code === code).wordingOptions.includes(`${code} saved teacher objective`));
      }
      const p2 = unit.criteria.find(c => c.code === 'P2');
      assert.ok(p2.wordingOptions.includes('Original P2 LO'));
      assert.equal(p2.wordingOptions.length, new Set(p2.wordingOptions).size);
      assert.equal(unit.criteria.find(c => c.code === 'D2').description, '');
      assert.deepEqual(unit.criteria.find(c => c.code === 'D2').wordingOptions, []);
      const serialized = JSON.stringify(nav.body);
      for (const privateValue of ['PRIVATE SOURCE COMMENT', 'OTHER TEACHER PRIVATE WORDING', 'Private source learner', String(source._id)]) {
        assert.ok(!serialized.includes(privateValue), privateValue);
      }
      assert.ok(!JSON.stringify(unit).includes('OTHER UNIT WORDING'));
      const emptyReport = await req(`/task-focus/P2/draft-report?unitId=${unit11}`, { studentId: learner._id });
      assert.equal(emptyReport.status, 200, JSON.stringify(emptyReport.body));
      assert.equal(emptyReport.body.report.criterionWording, p2.description);
      assert.equal(emptyReport.body.report.criterionWordingAvailable, true);
      assert.equal(emptyReport.body.report.hasSubmittedEvidence, false);
      assert.equal(emptyReport.body.report.essay.finalEssayText, '');
      assert.equal(emptyReport.body.report.essay.teacherComment, '');
      const override = await req(`/task-focus/P3/draft-report?unitId=${unit11}`, { studentId: learner._id });
      assert.equal(override.body.report.criterionWording, 'Selected learner P3 override');
      const canonical = nav.body.units.find(u => u.id === unit12).criteria.find(c => c.code === 'P2');
      assert.equal(canonical.description, 'Official Unit 12 P2 description');
      assert.ok(canonical.wordingOptions.includes('OTHER UNIT WORDING'));
      const missing = await req(`/task-focus/D2/draft-report?unitId=${unit11}`, { studentId: learner._id });
      assert.equal(missing.status, 200, JSON.stringify(missing.body));
      assert.equal(missing.body.report.criterionWordingAvailable, false);
      assert.deepEqual(await scoped(() => Draft.find({}).sort({ _id: 1 }).lean()), before);
    });
    await t.test('P2/M2 and same-code reports in separate units keep independent comments and LO', async () => {
      const save = (id, code, comment) => req(`/task-focus/${code}/draft-report?unitId=${id}`, { method: 'PUT', body: { criterionWording: `${comment} LO`, essayTeacherComment: comment, essayNextTime: '', theoryQuestionComments: [] } });
      for (const [id,code,comment] of [[unit12,'P2','Unit 12 P2'],[unit11,'M2','Unit 11 M2'],[unit11,'P2','Unit 11 P2']]) {
        const result = await save(id,code,comment); assert.equal(result.status, 200, JSON.stringify(result.body));
      }
      for (const [id,code,wording] of [[unit12,'P2','Unit 12 P2 LO'],[unit11,'M2','Unit 11 M2 LO'],[unit11,'P2','Unit 11 P2 LO']]) {
        const result = await req(`/task-focus/${code}/draft-report?unitId=${id}`);
        assert.equal(result.body.report.criterionWording, wording);
      }
      const raw = await scoped(() => Draft.findOne({ taskCode: 'P2' }).lean());
      assert.equal(raw.essayTeacherComment, 'Legacy Unit 11 comment');
      assert.equal(raw.unitDrafts[unit12].essayTeacherComment, 'Unit 12 P2');
      const unassigned = await save('unassigned','P2','Unassigned P2');
      assert.equal(unassigned.status, 200, JSON.stringify(unassigned.body));
      assert.equal((await req(`/task-focus/P2/draft-report?unitId=${unit11}`)).body.report.criterionWording, 'Unit 11 P2 LO');
      assert.equal((await req('/task-focus/P2/draft-report?unitId=unassigned')).body.report.criterionWording, 'Unassigned P2 LO');
      assert.equal((await req('/task-focus/P2/draft-report')).status, 409);
    });
    await t.test('Task Focus pathway includes the exact unit and shared objective', async () => {
      const {getStudentMissionPathway} = require('../src/services/teacher.service');
      await scoped(()=>User.updateOne({_id:f.teacher._id},{$addToSet:{assignedStudents:f.student._id}}));
      const data = await scoped(() => getStudentMissionPathway({teacherId:f.teacher._id,studentId:f.student._id,subjectId:f.subject._id}));
      const original = data.missions.find(m=>m.id===String(f.mission._id));
      assert.equal(original.unitId,unit11);
      assert.equal(original.unitTitle,'Unit 11');
      assert.ok(data.missions.every(m=>m.unitId !== unit12 || m.unitTitle === 'Unit 12'));
    });
    await t.test('exports retain exact selected unit and both PDF copy routes', async () => {
      for (const copy of ['teacher','student']) {
        const response = await req(`/task-focus/P2/draft-report.pdf?unitId=${unit11}&copy=${copy}`, { binary: true });
        assert.equal(response.status, 200, response.body.toString());
        assert.equal(response.body.subarray(0,4).toString(), '%PDF');
      }
    });
    await t.test('link conflicts roll back, and new unassigned comments move without reassigning old ownership', async () => {
      // Both Unit 12/P2 and unassigned P2 already have distinct saved comments.
      const conflicted = await req('/report-units', { method: 'POST', body: { unitNumber: 12, assignUnassigned: true } });
      assert.equal(conflicted.status, 409, JSON.stringify(conflicted.body));
      assert.equal((await req('/task-focus/P2/draft-report?unitId=unassigned')).body.report.criterionWording, 'Unassigned P2 LO');
      assert.equal((await req(`/task-focus/P2/draft-report?unitId=${unit12}`)).body.report.criterionWording, 'Unit 12 P2 LO');
      const saved = await req('/report-units', { method: 'POST', body: { unitNumber: 13, assignUnassigned: true } });
      assert.equal(saved.status, 200, JSON.stringify(saved.body));
      const raw = await scoped(() => Draft.findOne({ taskCode: 'P2' }).lean());
      assert.equal(String(raw.legacyUnitId), unit11);
      assert.equal(raw.unitDrafts.unassigned, undefined);
      assert.equal(raw.unitDrafts[saved.body.unitId].criterionWording, 'Unassigned P2 LO');
      assert.equal(raw.essayTeacherComment, 'Legacy Unit 11 comment');
    });
    await t.test('invalid units, code, student roles, school and teacher permissions fail closed', async () => {
      assert.equal((await req('/report-navigation', { user: null })).status, 401);
      assert.equal((await req('/report-navigation', { user: f.student })).status, 403);
      assert.equal((await req('/report-navigation', { user: f.stranger })).status, 403);
      assert.equal((await req('/report-units', { method: 'POST', body: { unitNumber: 0 } })).status, 422);
      assert.equal((await req('/report-units', { method: 'POST', body: { unitNumber: 13, assignUnassigned: 'true' } })).status, 422);
      assert.equal((await req('/task-focus/P2/draft-report?unitId=broken')).status, 422);
      assert.equal((await req(`/task-focus/P2/draft-report?unitId=${new mongoose.Types.ObjectId()}`)).status, 404);
      assert.equal((await req(`/task-focus/P99/draft-report?unitId=${unit11}`)).status, 400);
      const other = await School.create({ name: 'Other fixture school', xpTrackingStartedAt: new Date() });
      const otherTeacher = await runInSchool(other._id, () => User.create({ name: 'Other school', email: 'cross@fixture.invalid', role: 'teacher', passwordHash: 'synthetic' }));
      assert.equal((await req('/report-navigation', { user: otherTeacher })).status, 404);
    });
  } finally {
    if (server) await new Promise(resolve => server.close(resolve));
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
});
