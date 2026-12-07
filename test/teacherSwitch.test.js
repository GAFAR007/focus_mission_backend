/**
 * WHAT: Exercises temporary teacher sign-in from an authenticated student.
 * WHY: Removing a second school gate must preserve credentials, role and school boundaries.
 * HOW: Call real routes against two schools in a disposable loopback database.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { runInSchool } = require('../src/utils/schoolScope');
const School = require('../src/models/School');
const User = require('../src/models/User');
const app = require('../src/app');
const uri = process.env.FOCUS_TEST_MONGO_URI;

test('student teacher switch remains school scoped and password protected', { skip: !uri }, async t => {
  assert.match(uri, /^mongodb:\/\/(127\.0\.0\.1|localhost):\d+\//);
  await mongoose.connect(uri, { dbName: `teacher_switch_${Date.now()}` });
  let server;
  try {
    const schools = await School.create([
      { name: 'Switch School A', xpTrackingStartedAt: new Date() },
      { name: 'Switch School B', xpTrackingStartedAt: new Date() },
    ]);
    const password = 'synthetic-password';
    const passwordHash = await bcrypt.hash(password, 4);
    const make = (school, name, email, role, extra = {}) => runInSchool(school._id, () =>
      User.create({ name, email, role, passwordHash, ...extra }));
    const student = await make(schools[0], 'Learner', 'learner@fixture.invalid', 'student');
    const teacher = await make(schools[0], 'Raz Teacher', 'raz@fixture.invalid', 'teacher');
    await make(schools[0], 'Raz Archived', 'raz-archived@fixture.invalid', 'teacher', { isArchived: true });
    const manager = await make(schools[0], 'Raz Manager', 'manager@fixture.invalid', 'management');
    await make(schools[1], 'Raz Other', 'raz-other@fixture.invalid', 'teacher');
    for (let i = 0; i < 6; i++) await make(schools[0], `Robert ${i}`, `robert${i}@fixture.invalid`, 'teacher');
    const tokenFor = user => jwt.sign({ sub: String(user._id), role: user.role }, process.env.JWT_SECRET || 'development-secret');
    server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    const base = `http://127.0.0.1:${server.address().port}/api/auth`;
    const request = async (path, { auth = tokenFor(student), body } = {}) => {
      const response = await fetch(base + path, { method: body ? 'POST' : 'GET', headers: {
        'Content-Type': 'application/json', ...(auth ? { Authorization: `Bearer ${auth}` } : {}),
      }, ...(body ? { body: JSON.stringify(body) } : {}) });
      return { status: response.status, body: await response.json() };
    };
    await t.test('requires a real student session for both endpoints', async () => {
      for (const path of ['/teacher-switch/accounts?query=r', '/teacher-switch/login']) {
        const body = path.endsWith('login') ? { email: teacher.email, password } : undefined;
        assert.equal((await request(path, { auth: '', body })).status, 401);
        assert.equal((await request(path, { auth: tokenFor(teacher), body })).status, 403);
        assert.equal((await request(path, { auth: tokenFor(manager), body })).status, 403);
      }
    });
    await t.test('prefixes r ra raz show only active same-school teachers with minimal fields', async () => {
      for (const query of ['r', 'ra', 'RAZ']) {
        const result = await request(`/teacher-switch/accounts?query=${query}`);
        assert.equal(result.status, 200, JSON.stringify(result.body));
        assert.ok(result.body.accounts.length <= 5);
        assert.ok(result.body.accounts.some(account => account.email === teacher.email));
        for (const account of result.body.accounts) {
          assert.deepEqual(Object.keys(account).sort(), ['email', 'name', 'role']);
          assert.equal(account.role, 'teacher');
          assert.ok(!account.email.includes('other') && !account.email.includes('archived'));
        }
      }
      assert.equal((await request('/teacher-switch/accounts?query=ro')).body.accounts.length, 5);
      assert.deepEqual((await request('/teacher-switch/accounts?query=.*')).body.accounts, []);
      assert.equal((await request('/teacher-switch/accounts?query=')).status, 422);
    });
    await t.test('wrong password, other schools, archived and non-teachers cannot switch', async () => {
      for (const [email, enteredPassword] of [
        [teacher.email, 'incorrect-password'], ['raz-other@fixture.invalid', password],
        ['raz-archived@fixture.invalid', password], [manager.email, password], [student.email, password],
      ]) {
        const result = await request('/teacher-switch/login', { body: {
          email, password: enteredPassword, role: 'teacher', schoolId: String(schools[1]._id),
        } });
        assert.ok([401, 403].includes(result.status), JSON.stringify(result));
        assert.equal(result.body.token, undefined);
      }
    });
    await t.test('valid credentials issue teacher access without changing the student token', async () => {
      const result = await request('/teacher-switch/login', { body: { email: teacher.email, password } });
      assert.equal(result.status, 200, JSON.stringify(result.body));
      assert.equal(result.body.user.role, 'teacher');
      assert.equal(result.body.user.schoolId, String(schools[0]._id));
      assert.equal((await request('/me', { auth: result.body.token })).body.user.id, String(teacher._id));
      assert.equal((await request('/me')).body.user.id, String(student._id));
      assert.equal((await request('/demo-accounts', { auth: '' })).status, 403);
    });
  } finally {
    if (server) await new Promise(resolve => server.close(resolve));
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
});
