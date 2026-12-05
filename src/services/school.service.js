/**
 * WHAT: Migrates the existing school and resolves trusted authentication scope.
 * WHY: Existing IDs/balances must survive while every new account has a tenant.
 * HOW: Run an idempotent startup migration before listening; resolve school from
 * persisted identity, never a client-provided school or role. Owns migration
 * access and versioned calendars; owner-approved England defaults fill missing years.
 */
const mongoose = require('mongoose');
const fs = require('node:fs');
const path = require('node:path');
const School = require('../models/School');
const { runInSchool, scopeError, schoolId } = require('../utils/schoolScope');
const DEFAULT_KEY = 'legacy-current-school-v1';
async function currentSchool() {
  const school = await School.findOne({ migrationKey: DEFAULT_KEY, active: true }).lean();
  if (!school?.migrationCompletedAt) throw scopeError('School migration is not ready.');
  return school;
}
async function resolveIdentitySchool(filter) {
  // WHY: Only authentication may resolve an identity before its school is known.
  // No account details from this lookup are returned to a client.
  const users = mongoose.model('User').collection;
  let identity = await users.findOne(filter, { projection: { schoolId: 1, createdAt: 1 } });
  if (!identity) return currentSchool();
  if (identity.schoolId == null) {
    const school = await currentSchool();
    // A fallback is only for records that predate the completed migration, and
    // only while this is the sole school (including inactive schools). New
    // unassigned accounts and multi-school ambiguity must fail closed.
    const schools = await School.find({}).select('_id').limit(2).lean();
    const isLegacy = !identity.createdAt ||
      new Date(identity.createdAt) <= new Date(school.migrationCompletedAt);
    if (schools.length !== 1 || String(schools[0]._id) !== String(school._id) || !isLegacy) {
      throw scopeError('This account requires an explicit school assignment.');
    }
    await users.updateOne({ _id: identity._id, schoolId: null }, { $set: { schoolId: school._id } });
    // Re-read a concurrent assignment rather than overwriting or assuming it.
    identity = await users.findOne({ _id: identity._id }, { projection: { schoolId: 1 } });
    if (!identity) throw scopeError('This account is no longer available.');
  }
  const school = await School.findOne({ _id: identity.schoolId, active: true }).lean();
  if (!school) throw scopeError('This account has no active school.');
  return school;
}
async function migrateCurrentSchool() {
  for (const name of fs.readdirSync(path.join(__dirname, '../models')).filter(name => name.endsWith('.js'))) require(`../models/${name}`);
  // WHY: Indexes exist before concurrent servers can create the singleton school.
  for (const model of Object.values(mongoose.models)) await model.init();
  const existing = await School.findOne({ migrationKey: DEFAULT_KEY }).lean();
  if (existing?.migrationCompletedAt) return existing;
  // Never attach legacy records to a guessed default once other schools exist.
  if (await School.countDocuments({ migrationKey: { $ne: DEFAULT_KEY } }) > 0) {
    throw scopeError('Legacy school migration requires a single configured school.');
  }
  const school = await School.findOneAndUpdate({ migrationKey: DEFAULT_KEY }, { $setOnInsert: {
    name: 'Current School', active: true, xpTrackingStartedAt: new Date(),
  } }, { upsert: true, new: true });
  if (school.migrationCompletedAt) return school;
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      for (const model of Object.values(mongoose.models)) {
        if (!model.schema.path('schoolId')) continue;
        await model.collection.updateMany({ schoolId: null }, { $set: { schoolId: school._id } }, { session });
      }
      const User = mongoose.model('User');
      await User.collection.updateMany({ schoolId: school._id, xpOpeningBalance: { $exists: false } }, [{ $set: {
        xpOpeningBalance: { $ifNull: ['$xp', 0] }, xpTrackingStartedAt: school.xpTrackingStartedAt,
      } }], { session });
      // WHY: Existing milestone dates are unknown: record observation, not a
      // fabricated historical crossing date. These records never award XP.
      const students = User.collection.find({ role: 'student', schoolId: school._id }, { session });
      for await (const student of students) {
        for (const threshold of [500, 1000, 1500, 3000, 5000, 6000, 10000]) {
          if (Number(student.xp || 0) < threshold) continue;
          await mongoose.model('XpAchievement').collection.updateOne({ studentId: student._id, threshold }, { $setOnInsert: {
            schoolId: school._id, studentId: student._id, threshold, achievedAt: null,
            recordedAt: school.xpTrackingStartedAt, isLegacy: true,
          } }, { upsert: true, session });
        }
      }
      await School.updateOne({ _id: school._id }, { $set: { migrationCompletedAt: new Date() } }, { session });
    });
  } finally { await session.endSession(); }
  console.info('[school] Current school migration complete; identities and balances preserved.');
  return school;
}
async function forEachActiveSchool(fn) {
  const schools = await School.find({ active: true }).lean();
  for (const school of schools) await runInSchool(school._id, fn);
}
const HALF_TERMS = Object.freeze(['Autumn 1', 'Autumn 2', 'Spring 1', 'Spring 2', 'Summer 1', 'Summer 2']);
const calendarError = (statusCode, message, code = 'SCHOOL_CALENDAR_INVALID') => Object.assign(new Error(message), { statusCode, code });
function validateReportingCalendar(academicYear, halfTerms) {
  const match = /^(20\d{2})-(20\d{2})$/.exec(String(academicYear || ''));
  if (!match || Number(match[2]) !== Number(match[1]) + 1) throw calendarError(400, 'Use an academic year such as 2026-2027.');
  if (!Array.isArray(halfTerms) || halfTerms.length !== HALF_TERMS.length) throw calendarError(400, 'Set all six school half-terms.');
  let previousEnd = '';
  return HALF_TERMS.map(name => {
    const entries = halfTerms.filter(item => item?.name === name);
    if (entries.length !== 1) throw calendarError(400, 'Each school half-term must appear once.');
    const { startDate, endDate } = entries[0];
    const validDate = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
      Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
    // WHY: Dates are inclusive UK calendar dates, with gaps for school holidays.
    // Ordered non-overlapping periods prevent one result entering two exports.
    if (!validDate(startDate) || !validDate(endDate) || startDate > endDate || startDate <= previousEnd ||
        startDate < `${match[1]}-08-01` || endDate > `${match[2]}-08-31`) {
      throw calendarError(400, 'Use valid, ordered, non-overlapping dates within the selected academic year.');
    }
    previousEnd = endDate;
    return { name, startDate, endDate };
  });
}
// WHAT: Supply the owner's secondary-school defaults without fabricating a
// management save or overwriting a saved school calendar. Revision 0 is default.
// WHY: The six download periods must work before management customizes dates.
// HOW: Published Essex dates for 2026/27 and 2027/28; the supplied teaching plans
// override the 2026 Autumn 1 student start. Autumn 2 begins on the council's
// 2 November date: a plan starting teaching on 9 November is not a school break.
// Other years are explicitly labelled predictions.
// Sources: https://www.essex.gov.uk/schools-and-learning/schools/essex-school-terms-and-holidays/academic-year-2026-2027
// https://www.essex.gov.uk/sites/default/files/2026-03/School%20Term%20Dates%202027%20to%202028.pdf
function defaultReportingCalendar(year) {
  const published = {
    2026: [['2026-09-07','2026-10-23'],['2026-11-02','2026-12-18'],['2027-01-04','2027-02-12'],['2027-02-22','2027-03-25'],['2027-04-12','2027-05-28'],['2027-06-07','2027-07-21']],
    2027: [['2027-09-01','2027-10-22'],['2027-11-01','2027-12-17'],['2028-01-04','2028-02-11'],['2028-02-21','2028-03-31'],['2028-04-18','2028-05-26'],['2028-06-05','2028-07-21']],
  };
  const date = (y, month, day) => new Date(Date.UTC(y, month - 1, day));
  const shift = (d, days) => new Date(d.getTime() + days * 86400000);
  const before = (d, weekday) => shift(d, -((d.getUTCDay() - weekday + 7) % 7));
  const after = (d, weekday) => shift(d, (weekday - d.getUTCDay() + 7) % 7);
  const weekday = d => [0,6].includes(d.getUTCDay()) ? after(d, 1) : d;
  const key = d => d.toISOString().slice(0,10);
  // WHY: Easter moves each year. A fixed March/April date would eventually put
  // holidays inside a reporting period. Gregorian computus supplies an estimate,
  // not a claim about an unpublished council calendar or individual INSET days.
  const next = year + 1, a = next % 19, b = Math.floor(next / 100), c = next % 100;
  const d = Math.floor(b / 4), e = b % 4, f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3), h = (19*a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4), k = c % 4, l = (32 + 2*e + 2*i - h - k) % 7;
  const m = Math.floor((a + 11*h + 22*l) / 451), n = h + l - 7*m + 114;
  const easter = date(next, Math.floor(n / 31), n % 31 + 1);
  const springEnd = shift(easter, easter.getUTCMonth() === 3 && easter.getUTCDate() >= 10 ? -16 : -3);
  const octoberBreak = before(date(year,10,31),1);
  const februaryBreak = before(date(next,2,15),1);
  const mayBreak = before(date(next,5,31),1);
  let summerEnd = date(next,7,22);
  while ([0,6].includes(summerEnd.getUTCDay())) summerEnd = shift(summerEnd,-1);
  const predicted = [
    [weekday(date(year,9,1)),shift(octoberBreak,-3)],
    [shift(octoberBreak,7),before(date(year,12,20),5)],
    [weekday(date(next,1,4)),shift(februaryBreak,-3)],
    [shift(februaryBreak,7),springEnd],
    [shift(springEnd,18),shift(mayBreak,-3)],
    [shift(mayBreak,7),summerEnd],
  ].map(range => range.map(key));
  const academicYear = `${year}-${next}`;
  return { academicYear, revision: 0, updatedAt: null,
    halfTerms: validateReportingCalendar(academicYear, (published[year] || predicted)
      .map(([startDate,endDate],index)=>({name:HALF_TERMS[index],startDate,endDate}))) };
}
async function getReportingCalendars(now = new Date()) {
  const school = await School.findOne({ _id: schoolId(), active: true }).select('reportingCalendars').lean();
  if (!school) throw scopeError('This account has no active school.');
  const saved = school.reportingCalendars || {};
  const parts = new Intl.DateTimeFormat('en-GB', {timeZone:'Europe/London',year:'numeric',month:'numeric'}).formatToParts(now);
  const year = Number(parts.find(p=>p.type==='year').value);
  const current = Number(parts.find(p=>p.type==='month').value) >= 9 ? year : year - 1;
  const calendars = new Map();
  // WHY: Advance automatically each September, retaining earlier default years
  // for historical exports. No writes, scheduled resets or erased overrides.
  for (let start = 2025; start <= Math.min(2098, current + 1); start++) {
    const calendar = defaultReportingCalendar(start);
    calendars.set(calendar.academicYear, calendar);
  }
  for (const [academicYear,value] of Object.entries(saved)) {
    calendars.set(academicYear, {academicYear,revision:value.revision,
      halfTerms:value.halfTerms,updatedAt:value.updatedAt});
  }
  return [...calendars.values()].sort((a,b)=>b.academicYear.localeCompare(a.academicYear));
}
async function saveReportingCalendar({ managementId, academicYear, halfTerms, expectedRevision }) {
  // WHY: The original persisted management identity, not an assumed role or
  // client school ID, owns calendar configuration.
  const manager = await mongoose.model('User').findOne({ _id: managementId, role: 'management' }).select('_id').lean();
  if (!manager) throw scopeError('Only school management can change half-term dates.');
  const normalized = validateReportingCalendar(academicYear, halfTerms);
  if (!Number.isInteger(expectedRevision) || expectedRevision < 0) throw calendarError(400, 'Reload the school calendar before saving.');
  const field = `reportingCalendars.${academicYear}`;
  const changed = await School.updateOne({ _id: schoolId(), active: true,
    [`${field}.revision`]: expectedRevision === 0 ? { $exists: false } : expectedRevision,
  }, { $set: { [field]: { halfTerms: normalized, revision: expectedRevision + 1,
    updatedAt: new Date(), updatedBy: manager._id } } }, { runValidators: true });
  // WHY: Do not silently overwrite another management user's date changes.
  if (!changed.modifiedCount) throw calendarError(409, 'School dates changed. Reload the calendar and try again.', 'SCHOOL_CALENDAR_CHANGED');
  console.info('[school-calendar] saved', { academicYear, revision: expectedRevision + 1 });
  return getReportingCalendars();
}
module.exports = { defaultReportingCalendar, HALF_TERMS, validateReportingCalendar, getReportingCalendars, saveReportingCalendar,
  migrateCurrentSchool, currentSchool, resolveIdentitySchool, forEachActiveSchool };
