/**
 * WHAT: Saves named web references for individual Theory and Essay questions.
 * WHY: Learners and reviewing teachers need attributable sources without editing
 * submitted answers, scores, progression, or immutable ResultPackages.
 * HOW: Authorize the school-scoped mission and lesson, validate web-only links,
 * and atomically append/remove only the actor's own reference metadata.
 */
const mongoose = require('mongoose');
const Mission = require('../models/Mission');
const User = require('../models/User');
const Timetable = require('../models/Timetable');
const fail = (statusCode, message, code) => Object.assign(new Error(message), { statusCode, code });

function validateReference(name, url) {
  if (typeof name !== 'string' || !name.trim() || name.trim().length > 160 ||
      typeof url !== 'string' || url.trim().length > 2048) {
    throw fail(400, 'Enter a reference name (up to 160 characters) and a web link.', 'INVALID_REFERENCE');
  }
  let parsed;
  try { parsed = new URL(url.trim()); } catch { /* Validation below rejects malformed links. */ }
  // WHY: Links are never fetched by the server; browser/export links must not
  // execute javascript, data, file, or credential-bearing URLs.
  if (!parsed || !['https:', 'http:'].includes(parsed.protocol) || !parsed.hostname ||
      parsed.username || parsed.password || /[\u0000-\u0020\u007f]/.test(url.trim())) {
    throw fail(400, 'Use a full http or https link without spaces or login details.', 'INVALID_REFERENCE_LINK');
  }
  return { name: name.trim(), url: parsed.href };
}

function referencesFor(mission, questionIndex) {
  const questionId = mission.draftFormat === 'THEORY' ? String(mission.questions?.[questionIndex]?.id || '') : '';
  return (mission.questionReferences || []).filter(ref => ref.questionIndex === questionIndex &&
    (!questionId || ref.questionId === questionId)).map(ref => ({
    id: String(ref._id), name: ref.name, url: ref.url,
    addedBy: String(ref.addedBy), addedByRole: ref.addedByRole,
    addedAt: ref.addedAt,
  }));
}

async function context({ actorId, actorRole, missionId, questionIndex, write = false }) {
  if (!mongoose.isValidObjectId(missionId) || !Number.isInteger(questionIndex) || questionIndex < 0 || questionIndex > 9) {
    throw fail(400, 'A valid mission and question are required.', 'INVALID_REFERENCE_QUESTION');
  }
  const mission = await Mission.findOne({ _id: missionId, isArchived: { $ne: true },
    draftFormat: { $in: ['THEORY', 'ESSAY_BUILDER'] } }).lean();
  if (!mission || (mission.draftFormat === 'THEORY' ? !mission.questions?.[questionIndex] : questionIndex !== 0)) {
    throw fail(404, 'Essay or Theory question not found.', 'REFERENCE_QUESTION_NOT_FOUND');
  }
  // WHY: Being the author alone does not grant access after lesson ownership changes.
  if (actorRole === 'teacher') {
    const [teacher, lesson] = await Promise.all([
      User.exists({ _id: actorId, role: 'teacher', assignedStudents: mission.studentId }),
      Timetable.exists({ studentId: mission.studentId, $or: [
        { morningTeacherId: actorId, morningSubject: mission.subjectId },
        { afternoonTeacherId: actorId, afternoonSubject: mission.subjectId },
      ] }),
    ]);
    if (!teacher || !lesson) throw fail(403, 'You can only manage references for your assigned students and subjects.', 'REFERENCE_ACCESS_DENIED');
  } else if (actorRole !== 'student' || String(mission.studentId) !== String(actorId) ||
      mission.manualResultOnly || !['published', undefined].includes(mission.status)) {
    throw fail(403, 'You can only manage references for your own published questions.', 'REFERENCE_ACCESS_DENIED');
  }
  // WHY: Submission still locks the learner's work. Teacher additions remain
  // explicitly attributed review metadata, never a change to submitted answers.
  if (write && actorRole === 'student' && mission.latestResultPackageId) {
    throw fail(409, 'This work has been submitted. References are now read only.', 'REFERENCE_SUBMITTED');
  }
  return mission;
}

async function getQuestionReferences(args) {
  const mission = await context(args);
  return { references: referencesFor(mission, args.questionIndex),
    editable: args.actorRole === 'teacher' || !mission.latestResultPackageId };
}

async function addQuestionReference(args) {
  const value = validateReference(args.name, args.url);
  const mission = await context({ ...args, write: true });
  const questionId = mission.draftFormat === 'THEORY' ? String(mission.questions[args.questionIndex].id || '') : '';
  const reference = { ...value, questionIndex: args.questionIndex, questionId,
    addedBy: args.actorId, addedByRole: args.actorRole, addedAt: new Date() };
  const match = { _id: mission._id, isArchived: { $ne: true }, draftFormat: mission.draftFormat, ...(args.actorRole === 'student' ? { latestResultPackageId: null } : {}),
    // WHY: Enforce the per-question cap atomically, including concurrent requests.
    $expr: { $lt: [{ $size: { $filter: { input: { $ifNull: ['$questionReferences', []] }, as: 'ref',
      cond: { $and: [{ $eq: ['$$ref.questionIndex', args.questionIndex] }, { $eq: [{ $ifNull: ['$$ref.questionId', ''] }, questionId] }] } } } }, 20] } };
  if (args.actorRole === 'student') match.status = mission.status || { $exists: false };
  if (questionId) match[`questions.${args.questionIndex}.id`] = questionId;
  const updated = await Mission.findOneAndUpdate(match, { $push: { questionReferences: reference } }, { new: true, runValidators: true }).lean();
  if (!updated) throw fail(409, 'References changed or this question already has 20 references. Reload and try again.', 'REFERENCE_CONFLICT');
  console.info('[question-reference] added', { role: args.actorRole, questionIndex: args.questionIndex });
  return { references: referencesFor(updated, args.questionIndex), editable: args.actorRole === 'teacher' || !updated.latestResultPackageId };
}

async function removeQuestionReference(args) {
  const mission = await context({ ...args, write: true });
  const reference = referencesFor(mission, args.questionIndex).find(ref => ref.id === args.referenceId);
  if (!reference || reference.addedBy !== String(args.actorId)) {
    throw fail(403, 'You can only remove references you added.', 'REFERENCE_ACCESS_DENIED');
  }
  const updated = await Mission.findOneAndUpdate({ _id: mission._id,
    ...(args.actorRole === 'student' ? { latestResultPackageId: null } : {}) },
  { $pull: { questionReferences: { _id: args.referenceId, addedBy: args.actorId } } }, { new: true }).lean();
  if (!updated) throw fail(409, 'This work has been submitted. Reload the report.', 'REFERENCE_SUBMITTED');
  console.info('[question-reference] removed', { role: args.actorRole, questionIndex: args.questionIndex });
  return { references: referencesFor(updated, args.questionIndex), editable: args.actorRole === 'teacher' || !updated.latestResultPackageId };
}
module.exports = { validateReference, referencesFor, getQuestionReferences, addQuestionReference, removeQuestionReference };
