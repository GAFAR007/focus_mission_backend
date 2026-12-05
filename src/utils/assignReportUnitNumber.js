/**
 * WHAT: Reviews and assigns historical subject reports to an explicit unit.
 * WHY: Existing evidence needs a unit owner without changing marks or progression.
 * HOW: Default to read-only counts; require explicit school, subject, expected
 * count and a private backup before a transactional metadata-only assignment.
 */
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const mongoose = require('mongoose');
const { BSON } = require('mongodb');
const Subject = require('../models/Subject');
const Unit = require('../models/Unit');
const Mission = require('../models/Mission');
const Draft = require('../models/CriterionReportDraft');
const { runInSchool } = require('./schoolScope');
const { saveNumberedReportUnit } = require('../services/reportUnit.service');

function argumentsFor(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    if (key === '--apply') options.apply = true;
    else if (['--school', '--subject', '--number', '--expected-unassigned', '--backup'].includes(key)) {
      if (!argv[i + 1] || argv[i + 1].startsWith('--')) throw Error(`Missing value for ${key}.`);
      options[key.slice(2)] = argv[++i];
    } else throw Error('Unknown migration argument.');
  }
  if (!mongoose.isValidObjectId(options.school) || !mongoose.isValidObjectId(options.subject)) {
    throw Error('Explicit --school and --subject IDs are required.');
  }
  options.number = Number(options.number);
  if (!Number.isInteger(options.number) || options.number < 1 || options.number > 9999) {
    throw Error('Explicit --number from 1 to 9999 is required.');
  }
  if (options.apply && (!options.backup || !/^\d+$/.test(options['expected-unassigned'] || ''))) {
    throw Error('--apply requires --backup and --expected-unassigned from the reviewed dry run.');
  }
  return options;
}

async function assignReportUnitNumber(options) {
  return runInSchool(options.school, async () => {
    const subject = await Subject.findById(options.subject).lean();
    if (!subject) throw Error('Subject does not belong to the specified school.');
    const scope = { subjectId: subject._id };
    const [missions, drafts, units] = await Promise.all([
      Mission.find(scope).sort({ _id: 1 }).lean(),
      Draft.find(scope).sort({ _id: 1 }).lean(),
      Unit.find(scope).sort({ _id: 1 }).lean(),
    ]);
    const unassigned = missions.filter(mission => !mission.unitId).length;
    const summary = { subject: subject.name, unitNumber: options.number,
      missions: missions.length, unassigned, reportDrafts: drafts.length, existingUnits: units.length };
    if (!options.apply) return { mode: 'dry-run', ...summary };
    if (Number(options['expected-unassigned']) !== unassigned) throw Error('Unassigned count changed. Review a new dry run.');
    const indexes = await Unit.collection.indexes();
    if (!indexes.some(index => index.unique && index.key.subjectId === 1 && index.key.baseOrder === 1 && index.key.title === 1)) {
      throw Error('Required existing Unit unique index is missing; no indexes were installed.');
    }
    // WHY: No application auto-indexing or public backup artifacts during a live assignment.
    const backupPath = path.resolve(options.backup);
    await fs.mkdir(path.dirname(backupPath), { recursive: true, mode: 0o700 });
    const backup = BSON.EJSON.stringify({ savedAt: new Date(), schoolId: options.school,
      subject, missions, drafts, units }, { relaxed: false });
    await fs.writeFile(backupPath, backup, { flag: 'wx', mode: 0o600 });
    const saved = await saveNumberedReportUnit({ subject, unitNumber: options.number,
      assignUnassigned: true, expectedUnassignedMissions: unassigned });
    const after = await Mission.find(scope).sort({ _id: 1 }).lean();
    const priorById = new Map(missions.map(mission => [String(mission._id), mission]));
    let verified = 0;
    for (const current of after) {
      const previous = priorById.get(String(current._id));
      if (!previous) continue; // New work outside the reviewed transaction is not rewritten.
      const expected = { ...previous, unitId: previous.unitId || new mongoose.Types.ObjectId(saved.unitId) };
      if (BSON.EJSON.stringify(current, { relaxed: false }) !== BSON.EJSON.stringify(expected, { relaxed: false })) {
        throw Error('Assignment completed but concurrent mission changes require a verification review. Preserve the backup.');
      }
      verified++;
    }
    if (verified !== missions.length) {
      throw Error('Assignment completed but a mission was removed concurrently. Review the private backup.');
    }
    return { mode: 'applied', ...summary, ...saved, verifiedMissions: verified,
      backupSha256: crypto.createHash('sha256').update(backup).digest('hex') };
  });
}

if (require.main === module) {
  require('dotenv').config({ quiet: true });
  (async () => {
    const options = argumentsFor(process.argv.slice(2));
    if (!process.env.MONGODB_URI) throw Error('MONGODB_URI is required.');
    await mongoose.connect(process.env.MONGODB_URI, { autoIndex: false, autoCreate: false, serverSelectionTimeoutMS: 15000 });
    try { console.log(JSON.stringify(await assignReportUnitNumber(options), null, 2)); }
    finally { await mongoose.disconnect(); }
  })().catch(error => { console.error(error.code || 'REPORT_UNIT_MIGRATION_FAILED', error.message); process.exitCode = 1; });
}
module.exports = { argumentsFor, assignReportUnitNumber };
