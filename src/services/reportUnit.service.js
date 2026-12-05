/**
 * WHAT: Saves numbered report units and explicitly links unassigned evidence.
 * WHY: Historical missions predate unit links; assigning a number must preserve
 * results, comments and the frozen curriculum progression rules.
 * HOW: Use the existing unique Unit key and one transaction for metadata links.
 * Callers authorize the teacher or supply an explicitly approved migration scope.
 */
const mongoose = require('mongoose');
const Unit = require('../models/Unit');
const Mission = require('../models/Mission');
const CriterionReportDraft = require('../models/CriterionReportDraft');

function fail(message) {
  throw Object.assign(new Error(message), { statusCode: 409, code: 'UNIT_NUMBER_CONFLICT' });
}
function codes(values) {
  return [...new Set(values.map(v => String(v).trim().toUpperCase()).filter(v => /^[PMD]\d+$/.test(v)))];
}
async function saveNumberedReportUnit({ subject, unitNumber, studentId, assignUnassigned = false, expectedUnassignedMissions }) {
  const number = Number(unitNumber);
  if (!Number.isInteger(number) || number < 1 || number > 9999) {
    throw Object.assign(new Error('Use a unit number from 1 to 9999.'), { statusCode: 400, code: 'INVALID_UNIT_NUMBER' });
  }
  const subjectId = subject._id;
  const evidenceScope = { subjectId, ...(studentId ? { studentId } : {}) };
  const title = `Unit ${number}`;
  // WHY: Retrying a concurrent creation relies on the existing unique key.
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await mongoose.connection.transaction(async session => {
        const matches = await Unit.find({ subjectId, $or: [{ unitNumber: number }, { title }] }).session(session).lean();
        if (matches.length > 1) fail('This unit number belongs to conflicting saved units. Ask management to resolve them.');
        let unit = matches[0];
        const missions = await Mission.find(evidenceScope).select('unitId taskCodes certificationRequiredTaskCodesSnapshot').session(session).lean();
        // WHY: A reviewed migration must stop if new unassigned work appeared
        // after its private backup. Normal teacher requests do not set this guard.
        if (expectedUnassignedMissions !== undefined &&
            missions.filter(mission => !mission.unitId).length !== expectedUnassignedMissions) {
          fail('Unassigned work changed after the migration review. Take a fresh backup and review again.');
        }
        const taskCodes = codes([...(subject.requiredCertificationTaskCodes || []),
          ...missions.flatMap(m => [...(m.taskCodes || []), ...(m.certificationRequiredTaskCodesSnapshot || [])])]);
        if (!unit) {
          // A report-only unit cannot change the active progression sequence.
          [unit] = await Unit.create([{ subjectId, title, unitNumber: number,
            baseOrder: 0, isActive: false, reportTaskCodes: taskCodes }], { session });
        } else {
          if (unit.unitNumber && unit.unitNumber !== number) fail('The saved unit title and number conflict.');
          await Unit.updateOne({ _id: unit._id }, { $set: { unitNumber: number },
            $addToSet: { reportTaskCodes: { $each: taskCodes } } }, { session, runValidators: true });
        }
        let linkedMissions = 0;
        let linkedDrafts = 0;
        if (assignUnassigned) {
          const drafts = await CriterionReportDraft.find({ ...evidenceScope,
            $or: [{ legacyUnitId: null }, { 'unitDrafts.unassigned': { $exists: true } }],
          }).session(session).lean();
          for (const draft of drafts) {
            const unassigned = draft.unitDrafts?.unassigned;
            const legacyText = draft.criterionWording || draft.essayTeacherComment || draft.essayNextTime ||
              draft.theoryQuestionComments?.some(item => item.comment);
            if ((unassigned || (!draft.legacyUnitId && legacyText)) && draft.unitDrafts?.[String(unit._id)]) {
              fail('Both this unit and unassigned work have saved comments. Resolve their ownership before linking.');
            }
            await CriterionReportDraft.updateOne({ _id: draft._id }, {
              $set: { ...(!draft.legacyUnitId ? { legacyUnitId: unit._id } : {}),
                ...(unassigned ? { [`unitDrafts.${unit._id}`]: unassigned } : {}) },
              ...(unassigned ? { $unset: { 'unitDrafts.unassigned': '' } } : {}),
            }, { session });
          }
          linkedDrafts = drafts.length;
          const linked = await Mission.updateMany({ ...evidenceScope, unitId: null },
            { $set: { unitId: unit._id } }, { session, timestamps: false });
          linkedMissions = linked.modifiedCount;
        }
        return { unitId: String(unit._id), linkedMissions, linkedDrafts };
      });
    } catch (error) {
      if (error.code !== 11000 || attempt === 2) throw error;
    }
  }
}
module.exports = { saveNumberedReportUnit };
