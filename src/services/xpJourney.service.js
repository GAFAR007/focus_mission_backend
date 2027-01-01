/**
 * WHAT: Applies auditable XP corrections and returns school-scoped rankings.
 * WHY: Existing balances are authoritative, rewards must be idempotent and
 * weekly history must never be fabricated from old results.
 * HOW: Source totals, balance deltas and first achievements share a transaction.
 * Rankings use current balances plus dated deltas and deterministic ID ties.
 */
const mongoose = require('mongoose');
const User = require('../models/User');
const School = require('../models/School');
const XpSource = require('../models/XpSource');
const XpTransaction = require('../models/XpTransaction');
const XpAchievement = require('../models/XpAchievement');
const { schoolId } = require('../utils/schoolScope');
const { getWeekBounds } = require('../utils/xpPolicy');
const MILESTONES = Object.freeze([500, 1000, 1500, 3000, 5000, 6000, 10000]);
// WHY: Existing service queries inside an award operation must participate in
// its transaction too, including reads used to calculate caps and score deltas.
mongoose.set('transactionAsyncLocalStorage', true);
function transactional(fn) {
  return async function(...args) {
    if (mongoose.connection.readyState !== 1) return fn(...args);
    if (mongoose.transactionAsyncLocalStorage?.getStore()?.session) return fn(...args);
    // WHY: Two concurrent first requests can race on a unique source/request
    // key before either sees a prior record. Retry the whole transaction so the
    // loser reads the committed record instead of repeating the award.
    for (let attempt = 0; ; attempt += 1) {
      try { return await mongoose.connection.transaction(() => fn(...args)); }
      catch (error) {
        const idempotencyConflict = error.code === 11000 && (error.keyPattern?.sourceId || error.keyPattern?.requestKey);
        if (!idempotencyConflict || attempt >= 2) throw error;
      }
    }
  };
}
async function applyXp({ studentId, sourceType, sourceId, total, previousTotal = 0, session = null, now = new Date() }) {
  session ||= mongoose.transactionAsyncLocalStorage?.getStore()?.session;
  if (!session?.inTransaction()) throw new Error('XP awards require an active transaction.');
  if (!Number.isFinite(total) || total < 0 || !sourceId) throw new Error('Invalid XP source total.');
  const student = await User.findOne({ _id: studentId, role: 'student' }).session(session);
  if (!student) throw Object.assign(new Error('Student not found.'), { statusCode: 404 });
  const key = { studentId: student._id, sourceType, sourceId: String(sourceId) };
  const source = await XpSource.findOne(key).session(session);
  // WHY: A pre-launch result may already be included in User.xp. Its previous
  // award is a baseline, never a newly earned transaction.
  const oldTotal = source ? source.total : previousTotal;
  const amount = Math.max(-Number(student.xp || 0), total - oldTotal);
  const revision = (source?.revision || 0) + 1;
  if (source && total === oldTotal) return student;
  await XpSource.updateOne(key, { $set: { total, revision } }, { upsert: true, session });
  if (amount !== 0) {
    await XpTransaction.create([{ ...key, amount, revision, earnedAt: now }], { session });
    student.xp = Number(student.xp || 0) + amount;
    await student.save({ session });
  }
  for (const threshold of MILESTONES) {
    if (student.xp < threshold) continue;
    await XpAchievement.updateOne({ studentId: student._id, threshold }, { $setOnInsert: {
      achievedAt: now, recordedAt: now, isLegacy: false,
    } }, { upsert: true, session });
  }
  return student;
}
function privateName(name) {
  const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
  return parts.length > 1 ? `${parts[0]} ${Array.from(parts.at(-1))[0]}.` : (parts[0] || 'Student');
}
async function journey(studentId) {
  const student = await User.findOne({ _id: studentId, role: 'student' }).select('xp').lean();
  if (!student) throw Object.assign(new Error('Student not found.'), { statusCode: 404 });
  const achievements = await XpAchievement.find({ studentId }).sort({ threshold: 1 }).select('threshold achievedAt recordedAt isLegacy -_id').lean();
  return { totalXp: student.xp, goalXp: 6000, achievements };
}
const Unit = require('../models/Unit');
const Subject = require('../models/Subject');
const Mission = require('../models/Mission');
const Criterion = require('../models/Criterion');
const StudentProgress = require('../models/StudentProgress');
const ResultPackage = require('../models/ResultPackage');
const StandalonePaper = require('../models/StandalonePaper');
const StandalonePaperSession = require('../models/StandalonePaperSession');
const id = value => String(value?._id || value || '');
const codeOf = title => String(title || '').match(/^([PMD]\d+)(?=$|[\s:–—-])/i)?.[1]?.toUpperCase();
const codes = raw => [...new Set((raw || []).map(x => String(x).toUpperCase()).filter(x => /^[PMD]\d+$/.test(x)))];
function unavailable() { return Object.assign(new Error('Unit or criterion not available.'), {statusCode:404}); }
async function leaderboardUnits(actor) {
  const participants = actor.role === 'student' ? [actor._id] : actor.role === 'management' ? null : (actor.assignedStudents || []);
  const filter = participants ? {studentId:{$in:participants}} : {};
  const [missions, progress, papers] = await Promise.all([
    Mission.find({...filter, unitId:{$ne:null}, status:'published', isArchived:{$ne:true}}).select('unitId taskCodes').lean(),
    StudentProgress.find(filter).select('unitId').lean(),
    StandalonePaper.find({...filter, unitId:{$ne:null}}).select('unitId').lean()
  ]);
  const ids = [...new Set([...missions,...progress,...papers].map(m => id(m.unitId)).filter(Boolean))];
  const [units, criteria, subjects] = await Promise.all([
    Unit.find({_id:{$in:ids}}).select('subjectId title unitNumber reportTaskCodes').sort({unitNumber:1,title:1}).lean(),
    Criterion.find({unitId:{$in:ids}}).select('title unitId').lean(),
    Subject.find({}).select('name').lean()
  ]);
  const subjectNames = new Map(subjects.map(s=>[id(s),s.name]));
  return units.map(unit=>({id:id(unit),subject:subjectNames.get(id(unit.subjectId)) || 'Subject',
    title:unit.title,unitNumber:unit.unitNumber || null,criteria:codes([...unit.reportTaskCodes||[],...criteria.filter(c=>id(c.unitId)===id(unit)).map(c=>codeOf(c.title)),...missions.filter(m=>id(m.unitId)===id(unit)).flatMap(m=>m.taskCodes||[])])
      .sort((a,b)=>'PMD'.indexOf(a[0])-'PMD'.indexOf(b[0])||Number(a.slice(1))-Number(b.slice(1)))}));
}
async function unitLeaderboard({unitId, criterion, period, start, end, students}) {
  const studentIds = students.map(s=>s._id);
  const [missions, progress, criteria, papers] = await Promise.all([
    Mission.find({unitId,studentId:{$in:studentIds}}).select('studentId subjectId unitId').lean(),
    StudentProgress.find({unitId,studentId:{$in:studentIds}}).select('studentId criterionId').lean(),
    Criterion.find({unitId}).select('title').lean(),
    StandalonePaper.find({unitId,studentId:{$in:studentIds}}).select('studentId').lean()
  ]);
  const missionById = new Map(missions.map(m=>[id(m),m]));
  const criterionById = new Map(criteria.map(c=>[id(c),codeOf(c.title)]));
  const paperById = new Map(papers.map(p=>[id(p),p]));
  const [missionResults, sessions] = await Promise.all([
    ResultPackage.find({missionId:{$in:missions.map(m=>m._id)},studentId:{$in:studentIds}}).select('studentId missionId meta.taskCodes').lean(),
    StandalonePaperSession.find({paperId:{$in:papers.map(p=>p._id)},studentId:{$in:studentIds},resultPackageId:{$ne:null}}).select('paperId studentId resultPackageId').lean()
  ]);
  // Only use the result snapshot's sole task code for criterion credit, not a
  // mission that may have been edited. Multi-criterion work counts at unit level.
  const sources = new Map();
  for (const r of missionResults) {
    if (id(missionById.get(id(r.missionId))?.studentId)!==id(r.studentId)) continue;
    const taskCodes = codes(r.meta?.taskCodes);
    if (!criterion || taskCodes.length===1 && taskCodes[0]===criterion)
      sources.set('result:'+id(r),id(r.studentId));
  }
  for (const p of progress) if (!criterion || criterionById.get(id(p.criterionId))===criterion)
    sources.set('criterion:'+id(p),id(p.studentId));
  if (!criterion) for (const session of sessions) if (id(paperById.get(id(session.paperId))?.studentId)===id(session.studentId))
    sources.set('result:'+id(session.resultPackageId),id(session.studentId));
  const sourceIds = [...sources.keys()].map(key=>key.split(':')[1]);
  const filter = {studentId:{$in:studentIds}, sourceType:{$in:['result','criterion']},sourceId:{$in:sourceIds}};
  if (period==='weekly') filter.earnedAt={$gte:start,$lte:end};
  const ledger= await XpTransaction.aggregate([{$match:filter},{$group:{_id:{studentId:'$studentId',sourceId:'$sourceId',sourceType:'$sourceType'},xp:{$sum:'$amount'}}}]);
  const totals=new Map();
  for (const row of ledger) {
    const owner=id(row._id.studentId);
    if (sources.get(row._id.sourceType+':'+row._id.sourceId)!==owner) continue;
    totals.set(owner,(totals.get(owner)||0)+row.xp);
  }
  return totals;
}
async function leaderboard({ userId, period = 'overall', unitId = null, criterion = null, now = new Date() }) {
  const actor = await User.findById(userId).lean();
  if (!actor || actor.isArchived) throw Object.assign(new Error('Access denied.'), { statusCode: 403 });
  const school = await School.findOne({ _id: schoolId(), active: true }).lean();
  if (!school) throw Object.assign(new Error('School not available.'), { statusCode: 403 });
  const { start, end } = getWeekBounds(now);
  const units = await leaderboardUnits(actor);
  const selected = unitId ? units.find(unit=>unit.id===String(unitId)) : null;
  if ((unitId && !selected) || (criterion && !selected?.criteria.includes(criterion))) throw unavailable();
  const students = await User.find({ role: 'student', isArchived: { $ne: true }, isPlaceholder: { $ne: true } }).select('name xp avatar').lean();
  const scopedTotals = selected ? await unitLeaderboard({unitId:selected.id,criterion,period,start,end,students}) : null;
  const weekly = await XpTransaction.aggregate([
    { $match: { earnedAt: { $gte: start, $lte: end } } },
    { $group: { _id: '$studentId', xp: { $sum: '$amount' }, lastActivity: { $max: '$earnedAt' } } },
  ]);
  const weekById = new Map(weekly.map(row => [String(row._id), row]));
  const awards = await XpAchievement.find({ studentId: { $in: students.map(s => s._id) } }).select('studentId threshold').lean();
  const highest = new Map();
  for (const award of awards) highest.set(String(award.studentId), Math.max(highest.get(String(award.studentId)) || 0, award.threshold));
  const rows = students.filter(student=>!scopedTotals || scopedTotals.has(id(student))).map(student => {
    const id = String(student._id);
    // WHY: Teachers/mentors retain their assigned-student full-name boundary.
    const maySeeFullName = actor.role === 'management' || (['teacher', 'mentor'].includes(actor.role) && actor.assignedStudents?.some(value => String(value) === id));
    return { id, name: maySeeFullName ? student.name : privateName(student.name), totalXp: student.xp,
      // Profile pictures are available only to the learner or already-authorized staff, never masked peers.
      ...((maySeeFullName || id === String(userId)) && student.avatar ? {avatar: student.avatar} : {}),
      weeklyXp: weekById.get(id)?.xp || 0, milestone: highest.get(id) || 0, isYou: id === String(userId),
      ...(scopedTotals ? {totalXp:0,weeklyXp:0,milestone:0,scopedXp:scopedTotals.get(id)} : {}) };
  });
  const field = scopedTotals ? 'scopedXp' : period === 'weekly' ? 'weeklyXp' : 'totalXp';
  rows.sort((a, b) => b[field] - a[field] || a.id.localeCompare(b.id));
  // WHY: IDs are only used internally for deterministic ties; the response
  // exposes no masked peer identifiers, emails, or contact/profile metadata.
  return { period, units, unitId:selected?.id || null, criterion, trackingStartedAt: school.xpTrackingStartedAt, weekStart: start, weekEnd: end,
    partialWeek: school.xpTrackingStartedAt > start,
    myRank: rows.findIndex(row => row.isYou) + 1 || null,
    entries: rows.map(({ id, ...row }, index) => ({ ...row, rank: index + 1 })) };
}
module.exports = { applyXp, transactional, journey, leaderboard, privateName, MILESTONES };
