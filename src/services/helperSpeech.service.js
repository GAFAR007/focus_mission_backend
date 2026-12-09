/**
 * WHAT: Bounded private free speech for server-authored helper responses.
 * WHY: Personal results must never enter public audio storage or paid APIs;
 * optional inference must not take capacity away from learning requests.
 * HOW: One disposable Kokoro worker, one inference at a time, per-student
 * in-memory TTL cache, deadlines, and graceful text-only failure.
 */
const { fork } = require('node:child_process');
const path = require('node:path');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
let worker, ready, busy = false, serial = 0, idle;
const cache = new Map();
const unavailable = () => Object.assign(new Error('Speech is taking a break. Your learning information is still available.'), { statusCode: 503, code: 'HELPER_SPEECH_UNAVAILABLE' });

function stopWorker() {
  clearTimeout(idle);
  worker?.kill('SIGKILL');
  worker = undefined; ready = undefined;
}
function hasCapacity() {
  // WHY: Do not start a model in a small container. No hosting upgrade is ever
  // purchased automatically; text remains usable on resource-limited instances.
  let limit = os.totalmem();
  for (const file of ['/sys/fs/cgroup/memory.max', '/sys/fs/cgroup/memory/memory.limit_in_bytes']) {
    try { const n = Number(fs.readFileSync(file, 'utf8').trim()); if (Number.isFinite(n) && n > 0) limit = Math.min(limit, n); } catch (_) { /* Non-cgroup host or another cgroup version. */ }
  }
  return limit >= 1024 ** 3;
}
function isSpeechAvailable(env = process.env, capacity = hasCapacity) {
  // WHY: Render stays text-only without an inference package, model download,
  // memory probe or worker. Other hosts must opt in and have spare capacity.
  return env.RENDER !== 'true' && !env.RENDER_SERVICE_ID
    && env.HELPER_SPEECH_ENABLED === 'true' && env.HELPER_SPEECH_DISABLED !== 'true'
    && capacity();
}
async function getWorker() {
  if (!isSpeechAvailable()) throw unavailable();
  if (!worker) {
    worker = fork(path.join(__dirname, '../utils/helperSpeechWorker.js'), [], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], execArgv: ['--max-old-space-size=256'], env: { ...process.env, OMP_NUM_THREADS: '1', ORT_NUM_THREADS: '1' } });
    const child = worker;
    ready = new Promise((resolve, reject) => {
      const timeout = setTimeout(() => { stopWorker(); reject(unavailable()); }, 90000);
      child.once('error', () => { clearTimeout(timeout); reject(unavailable()); });
      child.once('exit', () => { clearTimeout(timeout); if (worker === child) { worker = undefined; ready = undefined; } reject(unavailable()); });
      child.once('message', msg => { clearTimeout(timeout); msg.ready ? resolve(child) : reject(unavailable()); });
    });
  }
  return ready;
}
// WHY: These identities match the reviewed offline Christmas voice registry.
// Only fixed supportive dialogue is available; clients cannot submit scripts.
const voices = Object.freeze({ robot: 'bf_isabella', santa: 'bm_george', pip: 'am_puck', fern: 'bf_emma', snowdrop: 'af_heart' });
function scriptFor(page, speaker = 'robot') {
  if (!voices[speaker]) throw unavailable();
  if (speaker === 'robot') return { text: page.text.slice(0, 900), voice: voices.robot };
  if (page.theme !== 'christmas' || page.animationLevel !== 'interactive' || !['celebrate', 'support'].includes(page.emotion)) throw unavailable();
  const text = page.emotion === 'celebrate'
    ? (speaker === 'santa' ? 'Ho, ho, ho! Your teacher has confirmed this achievement. Well done!' : 'Your teacher has confirmed this achievement. You can be proud of that!')
    : 'Learning takes practice. Take your time, and try one small step.';
  return { text, voice: voices[speaker] };
}
async function speak({ studentId, page, speaker = 'robot' }) {
  // WHY: Clients cannot submit arbitrary text or another student's identity.
  // page is built afresh by the authorized read-only reporting service.
  if (!page.voiceApproved) throw Object.assign(unavailable(), { statusCode: 403, code: 'HELPER_VOICE_NOT_APPROVED' });
  if (!isSpeechAvailable()) throw unavailable();
  const { text, voice } = scriptFor(page, speaker);
  const key = crypto.createHash('sha256').update(`${studentId}|${voice}|${text}`).digest('hex');
  const hit = cache.get(key);
  if (hit && hit.until > Date.now()) return hit.value;
  if (busy) throw unavailable();
  busy = true;
  clearTimeout(idle);
  try {
    const child = await getWorker();
    const current = ++serial;
    const value = await new Promise((resolve, reject) => {
      const finish = (error, value) => {
        clearTimeout(timeout); child.off('message', onMessage); child.off('exit', onExit);
        error ? reject(error) : resolve(value);
      };
      const onExit = () => finish(unavailable());
      const onMessage = msg => { if (msg.serial === current) finish(msg.error ? unavailable() : null, msg); };
      const timeout = setTimeout(() => { finish(unavailable()); stopWorker(); }, 45000);
      child.on('message', onMessage); child.once('exit', onExit);
      child.send({ serial: current, text, voice });
    });
    delete value.serial;
    value.text = text;
    for (const [k, entry] of cache) if (entry.until < Date.now()) cache.delete(k);
    // WHY: Limit private RAM use. Cache entries never persist on disk or expose
    // URLs and are keyed to a single authenticated student, not text alone.
    if (cache.size >= 24) cache.delete(cache.keys().next().value);
    cache.set(key, { until: Date.now() + 600000, value });
    return value;
  } finally {
    busy = false;
    idle = setTimeout(stopWorker, 180000); idle.unref();
  }
}
module.exports = { speak, stopWorker, hasCapacity, isSpeechAvailable, unavailable, scriptFor };
