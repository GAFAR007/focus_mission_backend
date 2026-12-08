/**
 * WHAT: Tests staff-owned student themes through real authenticated HTTP routes.
 * WHY: Presentation settings must preserve assignment, role and school privacy.
 * HOW: Use synthetic accounts in two schools in a disposable local database.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const { runInSchool } = require('../src/utils/schoolScope');
const School = require('../src/models/School');
const User = require('../src/models/User');
const app = require('../src/app');
const uri = process.env.FOCUS_TEST_MONGO_URI;

test('student seasonal themes remain staff controlled and school scoped', { skip: !uri }, async t => {
  assert.match(uri, /^mongodb:\/\/(127\.0\.0\.1|localhost):\d+\//);
  await mongoose.connect(uri, { dbName: `seasonal_themes_${Date.now()}` });
  let server;
  try {
    const schools = await School.create([{ name: 'Theme A', xpTrackingStartedAt: new Date() }, { name: 'Theme B', xpTrackingStartedAt: new Date() }]);
    const make = (school, name, role, extra = {}) => runInSchool(school._id, () => User.create({
      name, email: `${name}@theme.invalid`, role, passwordHash: 'synthetic-hash', ...extra,
    }));
    const student = await make(schools[0], 'learner', 'student', { xp: 45 });
    const peer = await make(schools[0], 'peer', 'student');
    const teacher = await make(schools[0], 'teacher', 'teacher', { assignedStudents: [student._id] });
    const unassigned = await make(schools[0], 'unassigned', 'teacher');
    const manager = await make(schools[0], 'manager', 'management');
    const mentor = await make(schools[0], 'mentor', 'mentor', { assignedStudents: [student._id] });
    const foreign = await make(schools[1], 'foreign', 'student');
    server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    const request = async (actor, id = student._id, body) => {
      const token = actor && jwt.sign({ sub: String(actor._id), role: actor.role }, process.env.JWT_SECRET || 'development-secret');
      const response = await fetch(`http://127.0.0.1:${server.address().port}/api/auth/students/${id}/seasonal-theme`, {
        method: body ? 'PATCH' : 'GET', headers: { 'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      return { status: response.status, body: await response.json() };
    };
    await t.test('starts off, and only the learner may read their own preference', async () => {
      assert.deepEqual((await request(student)).body, { theme: 'off', animationLevel: 'calm', voicePack: 'off' });
      assert.equal((await request(null)).status, 401);
      assert.equal((await request(peer)).status, 403);
      assert.equal((await request(student, student._id, { theme: 'christmas' })).status, 403);
      assert.equal((await request(mentor)).status, 403);
    });
    await t.test('assigned teachers and management can read and save every supported theme', async () => {
      for (const theme of ['winter', 'kindness', 'easter', 'christmas', 'calm', 'off']) {
        const actor = theme === 'easter' ? manager : teacher;
        const result = await request(actor, student._id, { theme, seasonalThemeUpdatedBy: peer._id });
        assert.equal(result.status, 200, JSON.stringify(result));
        assert.deepEqual((await request(student)).body, { theme, animationLevel: 'calm', voicePack: 'off' });
        const saved = await runInSchool(schools[0]._id, () => User.findById(student._id).lean());
        assert.equal(String(saved.seasonalThemeUpdatedBy), String(actor._id));
        assert.ok(saved.seasonalThemeUpdatedAt instanceof Date);
        assert.equal(saved.xp, 45);
      }
    });
    await t.test('staff set motion ceilings and older clients preserve them', async () => {
      for (const animationLevel of ['off', 'calm', 'interactive']) {
        const result = await request(teacher, student._id, { theme: 'christmas', animationLevel });
        assert.equal(result.status, 200);
        assert.deepEqual(result.body, { theme: 'christmas', animationLevel, voicePack: 'off' });
        assert.deepEqual((await request(student)).body, { theme: 'christmas', animationLevel, voicePack: 'off' });
        assert.deepEqual((await request(manager, student._id, { theme: 'winter' })).body, { theme: 'winter', animationLevel, voicePack: 'off' });
      }
      for (const animationLevel of ['unknown', '', true, null]) {
        assert.equal((await request(manager, student._id, { theme: 'christmas', animationLevel })).status, 422);
      }
      assert.equal((await request(student, student._id, { theme: 'christmas', animationLevel: 'interactive' })).status, 403);
      await request(manager, student._id, { theme: 'off', animationLevel: 'calm', voicePack: 'off' });
    });
    await t.test('only management approves the free pack; older teacher clients preserve it', async () => {
      assert.equal((await request(teacher, student._id, {theme: 'christmas', voicePack:'kokoro-free-v1'})).status, 403);
      assert.equal((await request(manager, student._id, {theme: 'christmas', voicePack:'paid-provider'})).status, 422);
      const approved = await request(manager, student._id, {theme:'christmas', voicePack:'kokoro-free-v1'});
      assert.equal(approved.status, 200);
      assert.equal(approved.body.voicePack, 'kokoro-free-v1');
      assert.equal((await request(teacher, student._id, {theme:'winter'})).body.voicePack, 'kokoro-free-v1');
      assert.equal((await request(student)).body.voicePack, 'kokoro-free-v1');
      assert.equal((await request(student, student._id, {theme:'christmas', voicePack:'off'})).status, 403);
      await request(manager, student._id, {theme:'off', voicePack:'off'});
    });
    await t.test('unassigned teachers cannot read or change a preference', async () => {
      assert.equal((await request(unassigned)).status, 403);
      assert.equal((await request(unassigned, student._id, { theme: 'calm' })).status, 403);
      assert.equal((await request(teacher, peer._id, { theme: 'calm' })).status, 403);
    });
    await t.test('cross-school ids and non-student targets stay inaccessible', async () => {
      assert.equal((await request(manager, foreign._id)).status, 404);
      assert.equal((await request(manager, foreign._id, { theme: 'winter' })).status, 404);
      assert.equal((await request(manager, teacher._id, { theme: 'calm' })).status, 404);
    });
    await t.test('invalid ids and unsupported themes are rejected without a write', async () => {
      assert.equal((await request(manager, 'invalid')).status, 422);
      for (const theme of ['unknown', '', true, null]) {
        assert.equal((await request(manager, student._id, { theme })).status, 422);
      }
      assert.deepEqual((await request(student)).body, { theme: 'off', animationLevel: 'calm', voicePack: 'off' });
    });
    await t.test('archived learners cannot be configured', async () => {
      await runInSchool(schools[0]._id, () => User.updateOne({ _id: peer._id }, { $set: { isArchived: true } }));
      assert.equal((await request(manager, peer._id, { theme: 'easter' })).status, 404);
    });
  } finally {
    if (server) await new Promise(resolve => server.close(resolve));
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
});
