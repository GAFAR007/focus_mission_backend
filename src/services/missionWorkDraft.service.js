/**
 * WHAT:
 * missionWorkDraft.service reads and saves unfinished objective, Theory and Essay Builder
 * work for the authenticated learner.
 * WHY:
 * Browser refreshes and interrupted connections must not erase written work,
 * but autosave must never award XP, score evidence, or complete a mission.
 * HOW:
 * Authorize the mission against the server-owned student id, normalize only
 * format-appropriate fields, merge partial Theory responses, and upsert one
 * isolated MissionWorkDraft record.
 */
const mongoose = require("mongoose");
const { createHash } = require("node:crypto");
const Mission = require("../models/Mission");
const AuditLog = require("../models/AuditLog");
const ResultPackage = require("../models/ResultPackage");
const SessionLog = require("../models/SessionLog");
const MissionWorkDraft = require("../models/MissionWorkDraft");

const EDITABLE_MISSION_TYPES = new Set(["QUESTIONS", "THEORY", "ESSAY_BUILDER"]);

function createError(statusCode, message, code = "MISSION_WORK_DRAFT_ERROR") {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.code = code;
  return error;
}

function countWords(value) {
  return String(value || "")
    .trim()
    .split(/\s+/)
    .filter(Boolean).length;
}

function normalizeTheoryResponses(value, questionCount) {
  if (value === undefined) {
    return null;
  }
  if (!Array.isArray(value)) {
    throw createError(400, "theoryResponses must be an array.", "INVALID_DRAFT");
  }

  const byIndex = new Map();
  for (const item of value) {
    const questionIndex = Number(item?.questionIndex);
    if (
      !Number.isInteger(questionIndex) ||
      questionIndex < 0 ||
      questionIndex >= questionCount
    ) {
      // WHY: Question indexes must be checked against the saved mission so a
      // client cannot attach arbitrary response slots to qualification work.
      throw createError(
        400,
        "A theory response contains an invalid questionIndex.",
        "INVALID_DRAFT",
      );
    }
    const answerText = String(item?.answerText || "");
    if (answerText.length > 20000) {
      throw createError(400, "A theory answer is too long.", "INVALID_DRAFT");
    }
    byIndex.set(questionIndex, {
      questionIndex,
      answerText,
      wordCount: countWords(answerText),
      updatedAt: new Date(),
    });
  }
  return [...byIndex.values()].sort(
    (left, right) => left.questionIndex - right.questionIndex,
  );
}

function essaySentenceMap(mission) {
  const sentences = Array.isArray(mission?.draftJson?.sentences)
    ? mission.draftJson.sentences
    : Array.isArray(mission?.draftJson?.builder?.sentences)
    ? mission.draftJson.builder.sentences
    : [];
  return new Map(
    sentences.map((sentence, index) => [
      String(sentence?.id || `s${index + 1}`).trim(),
      new Map(
        (Array.isArray(sentence?.parts) ? sentence.parts : [])
          .filter((part) => part?.type === "blank")
          .map((part) => [
            String(part?.blankId || "").trim(),
            part?.options && typeof part.options === "object"
              ? Object.keys(part.options).map((key) => String(key).toUpperCase())
              : [],
          ]),
      ),
    ]),
  );
}

function normalizeEssayBuilder(value, mission) {
  if (value === undefined) {
    return null;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw createError(400, "essayBuilder must be an object.", "INVALID_DRAFT");
  }

  const allowedSentences = essaySentenceMap(mission);
  const selectedAnswers = [];
  const seen = new Set();
  for (const item of Array.isArray(value.selectedAnswers)
    ? value.selectedAnswers
    : []) {
    const sentenceId = String(item?.sentenceId || "").trim();
    const blankId = String(item?.blankId || "").trim();
    const selectedOption = String(item?.selectedOption || "")
      .trim()
      .toUpperCase();
    const optionKeys = allowedSentences.get(sentenceId)?.get(blankId) || [];
    if (!sentenceId || !blankId || !optionKeys.includes(selectedOption)) {
      // WHY: Guided answers are validated against the authored mission rather
      // than trusting client-created sentence, blank, or option identifiers.
      throw createError(
        400,
        "Essay Builder progress does not match this mission.",
        "INVALID_DRAFT",
      );
    }
    const key = `${sentenceId}:${blankId}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    selectedAnswers.push({ sentenceId, blankId, selectedOption });
  }

  const currentSentenceIndex = Number(value.currentSentenceIndex || 0);
  const sentenceCount = allowedSentences.size;
  if (
    !Number.isInteger(currentSentenceIndex) ||
    currentSentenceIndex < 0 ||
    currentSentenceIndex > Math.max(0, sentenceCount)
  ) {
    throw createError(
      400,
      "currentSentenceIndex is outside this mission.",
      "INVALID_DRAFT",
    );
  }

  const finalEssayText = String(value.finalEssayText || "");
  if (finalEssayText.length > 100000) {
    throw createError(400, "The final essay draft is too long.", "INVALID_DRAFT");
  }

  return {
    selectedAnswers,
    currentSentenceIndex,
    finalEssayText,
    finalEssayWordCount: countWords(finalEssayText),
    updatedAt: new Date(),
  };
}

function normalizeClientAttemptId(value, { optional = false } = {}) {
  if (value === undefined && optional) return null;
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/.test(value)) {
    throw createError(400, "A valid objective attempt id is required.", "INVALID_ATTEMPT_ID");
  }
  return value;
}

function objectiveResponsesEqual(left, right) {
  if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length ||
      [...left, ...right].some(r => !r || !Number.isInteger(r.questionIndex) || !Number.isInteger(r.selectedIndex))) return false;
  const positions = new Map(left.map(r => [r.questionIndex, r.selectedIndex]));
  return positions.size === left.length && new Set(right.map(r=>r.questionIndex)).size === right.length &&
    right.every(r=>positions.has(r.questionIndex) && positions.get(r.questionIndex) === r.selectedIndex);
}

function normalizeObjectiveAttempt(value, mission) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw createError(400, "objectiveAttempt must be an object.", "INVALID_DRAFT");
  }
  const attemptId = normalizeClientAttemptId(value.attemptId);
  const questions = Array.isArray(mission.questions) ? mission.questions : [];
  const total = questions.length;
  const shortMission = total === 5 || total === 8;
  const seen = new Set();
  if (!Array.isArray(value.responses) || value.responses.length > total || value.responses.length > 60) {
    throw createError(400, "Objective responses must match this mission.", "INVALID_DRAFT");
  }
  const responses = value.responses.map((response, i) => {
    const { questionIndex, selectedIndex } = response || {};
    const question = questions[questionIndex];
    if (!Number.isInteger(questionIndex) || questionIndex < 0 || questionIndex >= total || seen.has(questionIndex) ||
        !Number.isInteger(selectedIndex) || selectedIndex < 0 || selectedIndex >= (question?.options?.length || 0) ||
        selectedIndex > 3 || (shortMission && questionIndex !== i)) {
      throw createError(400, "Objective responses contain invalid question or option indexes.", "INVALID_DRAFT");
    }
    seen.add(questionIndex);
    // WHY: Short-learning missions stop at the first mistake. Allow that
    // actual picked answer to save before the retry is recorded, but never
    // accept a later answer (or disclose the correct answer) in a snapshot.
    if (shortMission && i < value.responses.length - 1 && selectedIndex !== Number(question.correctIndex)) {
      throw createError(400, "Restart this learning mission after an incorrect answer.", "INVALID_DRAFT");
    }
    return { questionIndex, selectedIndex };
  });
  const currentQuestionIndex = value.currentQuestionIndex;
  if (!Number.isInteger(currentQuestionIndex) || currentQuestionIndex < 0 || currentQuestionIndex > total ||
      (!responses.length && currentQuestionIndex !== 0) ||
      (currentQuestionIndex === total && responses.length !== total) ||
      (shortMission && responses.length > 0 &&
        (currentQuestionIndex < responses.length - 1 || currentQuestionIndex > responses.length))) {
    throw createError(400, "currentQuestionIndex is outside the saved objective progress.", "INVALID_DRAFT");
  }
  // Only ungraded ten-question assessments may replace choices. Older clients
  // without a revision continue to use append-only objective autosaves.
  const revision = value.revision;
  if (revision !== undefined && (total !== 10 || !Number.isInteger(revision) || revision < 1 || revision > 2147483647)) {
    throw createError(400, "Invalid assessment revision.", "INVALID_DRAFT");
  }
  return { attemptId, responses, currentQuestionIndex, ...(revision === undefined ? {} : { revision }) };
}

function retryAuditFilter(studentId, missionId, attemptId) {
  return { studentId, type: "mission_retry_required", "metadata.missionId": String(missionId), "metadata.clientAttemptId": attemptId };
}

async function findRetryAudit({ studentId, missionId, attemptId, session = null }) {
  if (!attemptId) return null;
  return AuditLog.findOne(retryAuditFilter(studentId, missionId, attemptId)).session(session).lean();
}

async function ensureObjectiveDraftIndexes() {
  // WHY: Await the unique indexes before accepting a keyed attempt, including
  // immediately after backend startup. Historical audits have no key and are
  // outside the partial unique index.
  await Promise.all([MissionWorkDraft.init(), AuditLog.init()]);
}

function sameRecordedAnswer(a, b) {
  return a.questionIndex === b.questionIndex && a.selectedIndex === b.selectedIndex;
}

function serializeObjectiveAttempt(value, {includeDates=false}={}) {
  if (!value?.attemptId) return null;
  return { attemptId: String(value.attemptId),
    responses: (value.responses || []).map(r => ({ questionIndex: Number(r.questionIndex), selectedIndex: Number(r.selectedIndex), ...(includeDates && r.answeredAt ? {answeredAt:r.answeredAt} : {}) })),
    currentQuestionIndex: Number(value.currentQuestionIndex || 0), ...(Number.isInteger(value.revision) && value.revision > 0 ? {revision: value.revision} : {}) };
}

async function assertObjectiveMissionOpen(mission, session) {
  if (mission.completedAt || mission.latestResultPackageId || Number(mission.latestScoreTotal || 0) > 0 ||
      await ResultPackage.exists({ missionId: mission._id, studentId: mission.studentId }).session(session) ||
      await SessionLog.exists({ missionId: mission._id, studentId: mission.studentId }).session(session)) {
    throw createError(409, "Submitted mission work can no longer be edited.", "DRAFT_ALREADY_SUBMITTED");
  }
}

async function saveObjectiveSnapshot({ studentId, missionId, payload }) {
  await ensureObjectiveDraftIndexes();
  const session = await mongoose.startSession();
  try {
    let saved;
    for (let n = 0; n < 3; n++) {
      try {
        await session.withTransaction(async () => {
          const { mission, missionType } = await loadOwnedMission({ studentId, missionId, session });
          if (missionType !== "QUESTIONS") throw createError(400, "Objective work is only available for objective missions.", "INVALID_DRAFT");
          await assertObjectiveMissionOpen(mission, session);
          const incoming = normalizeObjectiveAttempt(payload?.objectiveAttempt, mission);
          if (await findRetryAudit({ studentId, missionId, attemptId: incoming.attemptId, session })) {
            throw createError(409, "This stopped attempt is already recorded. Start a new attempt.", "OBJECTIVE_ATTEMPT_RETIRED");
          }
          let draft = await MissionWorkDraft.findOne({ studentId, missionId }).session(session);
          if (draft?.status === "submitted") throw createError(409, "Submitted mission work can no longer be edited.", "DRAFT_ALREADY_SUBMITTED");
          if (!draft) draft = new MissionWorkDraft({ studentId, missionId, subjectId: mission.subjectId, missionType });
          const current = serializeObjectiveAttempt(draft.objectiveAttempt,{includeDates:true});
          if (current && current.attemptId !== incoming.attemptId) {
            throw createError(409, "A different objective attempt is already saved. Reload this mission.", "OBJECTIVE_ATTEMPT_CONFLICT");
          }
          if (current && mission.questions.length === 10 && incoming.revision !== undefined) {
            const oldRevision = current.revision || 0;
            if (incoming.revision <= oldRevision) {
              if (incoming.revision === oldRevision && objectiveResponsesEqual(current.responses, incoming.responses) &&
                  current.currentQuestionIndex === incoming.currentQuestionIndex) {
                saved = serializeMissionWorkDraft(draft, mission); return;
              }
              throw createError(409, "Assessment progress is newer. Reload this mission.", "OBJECTIVE_ATTEMPT_CONFLICT");
            }
            const incomingIndices = new Set(incoming.responses.map(r => r.questionIndex));
            if (current.responses.some(r => !incomingIndices.has(r.questionIndex))) {
              throw createError(409, "Assessment progress is newer. Reload this mission.", "OBJECTIVE_ATTEMPT_CONFLICT");
            }
            // Newer revisions may change choices and revisit an earlier question
            // but may not erase answered work or revive retired/submitted attempts.
          } else if (current) {
            const incomingByIndex = new Map(incoming.responses.map(r => [r.questionIndex, r]));
            const currentByIndex = new Map(current.responses.map(r => [r.questionIndex, r]));
            if (incoming.responses.some(r=>currentByIndex.has(r.questionIndex) && !sameRecordedAnswer(r,currentByIndex.get(r.questionIndex)))) {
              throw createError(409, "An answer in this attempt is already saved. Reload to restore it.", "OBJECTIVE_ANSWER_CONFLICT");
            }
            if (current.responses.some(r=>!incomingByIndex.has(r.questionIndex))) {
              // WHY: A delayed older snapshot may be safely acknowledged if it
              // contains only already saved identical answers. Never shrink work.
              if (incoming.responses.every(r=>currentByIndex.has(r.questionIndex))) {
                saved = serializeMissionWorkDraft(draft, mission);
                return;
              }
              throw createError(409, "Objective progress is newer on the server. Reload this mission.", "OBJECTIVE_ATTEMPT_CONFLICT");
            }
            // Same answers arriving out of order must not move a learner back
            // from a more advanced saved view.
            if (objectiveResponsesEqual(current.responses, incoming.responses) &&
                current.currentQuestionIndex >= incoming.currentQuestionIndex) {
              saved = serializeMissionWorkDraft(draft, mission);
              return;
            }
          }
          if (current?.revision && incoming.revision === undefined) incoming.revision = current.revision;
          // Use server save time only. Replays and unchanged answers retain their original time;
          // an older saved answer without a timestamp stays unknown.
          const previousByIndex = new Map((current?.responses || []).map(r=>[r.questionIndex,r]));
          const savedAt = new Date();
          incoming.responses = incoming.responses.map(r=>{
            const previous=previousByIndex.get(r.questionIndex);
            return {...r,answeredAt:previous && sameRecordedAnswer(previous,r) ? previous.answeredAt || null : savedAt};
          });
          draft.objectiveAttempt = incoming;
          draft.version = Number(draft.version || 0) + 1;
          await draft.save({ session });
          saved = serializeMissionWorkDraft(draft, mission);
        });
        return saved;
      } catch (error) {
        // WHY: Competing first saves/submit can hit the unique draft index.
        // Retry the whole isolated read/write so the winning state is respected.
        if (Number(error?.code) !== 11000 || n === 2) throw error;
      }
    }
  } finally { await session.endSession(); }
}

async function validateObjectiveSubmissionDraft({ studentId, mission, attemptId, responses, session }) {
  if (!attemptId) return [];
  const draft = await MissionWorkDraft.findOne({ studentId, missionId: mission._id }).session(session).lean();
  const current = serializeObjectiveAttempt(draft?.objectiveAttempt,{includeDates:true});
  if (!current) return [];
  const submitted = new Map(responses.map(r=>[r.questionIndex,r]));
  // WHY: The retry key identifies exactly one saved answer history. Never
  // let a delayed or mismatched key overwrite another active attempt.
  if (current.attemptId !== attemptId || current.responses.some(r=>!submitted.has(r.questionIndex) || !sameRecordedAnswer(r,submitted.get(r.questionIndex)))) {
    throw createError(409, "Objective progress has changed. Reload the saved attempt.", "OBJECTIVE_ATTEMPT_CONFLICT");
  }
  return current.responses;
}

async function retireObjectiveAttempt({ studentId, mission, attemptId, session }) {
  if (!attemptId) return;
  let draft = await MissionWorkDraft.findOne({ studentId, missionId: mission._id }).session(session);
  if (!draft) draft = new MissionWorkDraft({ studentId, missionId: mission._id, subjectId: mission.subjectId?._id || mission.subjectId, missionType: "QUESTIONS" });
  if (draft.status === "submitted" || (draft.objectiveAttempt?.attemptId && draft.objectiveAttempt.attemptId !== attemptId)) {
    throw createError(409, "Objective progress has changed. Reload the saved attempt.", "OBJECTIVE_ATTEMPT_CONFLICT");
  }
  // WHY: Audit + retirement are one transaction. Writing the draft even if
  // absent gives concurrent autosaves the same unique-document conflict point.
  draft.objectiveAttempt = null;
  draft.version = Number(draft.version || 0) + 1;
  await draft.save({ session });
}

async function lockObjectiveDraftOnCompletion({ studentId, mission, attemptId, responses, resultPackageId, session }) {
  let draft = await MissionWorkDraft.findOne({ studentId, missionId: mission._id }).session(session);
  if (!draft) draft = new MissionWorkDraft({ studentId, missionId: mission._id, subjectId: mission.subjectId?._id || mission.subjectId, missionType: "QUESTIONS" });
  if (attemptId) draft.objectiveAttempt = { attemptId, responses: responses.map(r=>({ questionIndex:r.questionIndex, selectedIndex:r.selectedIndex, answeredAt:r.answeredAt || null })), currentQuestionIndex: mission.questions.length };
  // WHY: Persist the submitted lock inside the same transaction as immutable
  // result creation; even legacy objective final submissions fence a raced save.
  draft.status = "submitted";
  draft.submittedAt = new Date();
  draft.resultPackageId = resultPackageId;
  draft.version = Number(draft.version || 0) + 1;
  await draft.save({ session });
}

function serializeMissionWorkDraft(draft, mission = null) {
  const source = draft?.toObject ? draft.toObject() : draft || {};
  return {
    id: String(source._id || source.id || ""),
    studentId: String(source.studentId || ""),
    missionId: String(source.missionId || mission?._id || ""),
    subjectId: String(source.subjectId || mission?.subjectId || ""),
    missionType: String(source.missionType || mission?.draftFormat || ""),
    objectiveAttempt: serializeObjectiveAttempt(source.objectiveAttempt),
    theoryResponses: Array.isArray(source.theoryResponses)
      ? source.theoryResponses.map((item) => ({
          questionIndex: Number(item.questionIndex || 0),
          answerText: String(item.answerText || ""),
          wordCount: Number(item.wordCount || 0),
          updatedAt: item.updatedAt ? new Date(item.updatedAt).toISOString() : null,
        }))
      : [],
    essayBuilder: {
      selectedAnswers: Array.isArray(source?.essayBuilder?.selectedAnswers)
        ? source.essayBuilder.selectedAnswers.map((item) => ({
            sentenceId: String(item.sentenceId || ""),
            blankId: String(item.blankId || ""),
            selectedOption: String(item.selectedOption || ""),
          }))
        : [],
      currentSentenceIndex: Number(
        source?.essayBuilder?.currentSentenceIndex || 0,
      ),
      finalEssayText: String(source?.essayBuilder?.finalEssayText || ""),
      finalEssayWordCount: Number(
        source?.essayBuilder?.finalEssayWordCount || 0,
      ),
      updatedAt: source?.essayBuilder?.updatedAt
        ? new Date(source.essayBuilder.updatedAt).toISOString()
        : null,
    },
    status: String(source.status || "in_progress"),
    version: Number(source.version || 1),
    submittedAt: source.submittedAt
      ? new Date(source.submittedAt).toISOString()
      : null,
    updatedAt: source.updatedAt ? new Date(source.updatedAt).toISOString() : null,
  };
}

async function loadOwnedMission({ studentId, missionId, session = null }) {
  const query = Mission.findOne({
    _id: missionId,
    studentId,
    manualResultOnly: { $ne: true },
    isArchived: { $ne: true },
    $or: [{ status: "published" }, { status: { $exists: false } }],
  });
  const mission = await (session ? query.session(session) : query).lean();
  if (!mission) {
    throw createError(
      404,
      "Mission not found for this student.",
      "MISSION_NOT_FOUND",
    );
  }

  const missionType = String(mission.draftFormat || "QUESTIONS").trim().toUpperCase();
  if (!EDITABLE_MISSION_TYPES.has(missionType)) {
    throw createError(
      400,
      "Saved work is only available for objective, Theory and Essay Builder missions.",
      "DRAFT_NOT_SUPPORTED",
    );
  }
  return { mission, missionType };
}

async function getMissionWorkDraft({ studentId, missionId }) {
  console.info("[mission-draft] read_start", { studentId, missionId });
  const { mission, missionType } = await loadOwnedMission({ studentId, missionId });
  const draft = await MissionWorkDraft.findOne({ studentId, missionId }).lean();
  console.info("[mission-draft] read_complete", {
    studentId,
    missionId,
    found: Boolean(draft),
  });
  return serializeMissionWorkDraft(
    draft || {
      studentId,
      missionId,
      subjectId: mission.subjectId,
      missionType,
      theoryResponses: [],
      essayBuilder: {},
      status: "in_progress",
      version: 1,
    },
    mission,
  );
}

// Keep incorrect essay choices as immutable, school-scoped audit events.
async function recordIncorrectEssayChoice({ studentId, mission, attempt }) {
  if (attempt === undefined) return;
  const attemptId = normalizeClientAttemptId(attempt?.attemptId);
  const sentenceId = String(attempt?.sentenceId || "").trim();
  const blankId = String(attempt?.blankId || "").trim();
  const selectedOption = String(attempt?.selectedOption || "").trim().toUpperCase();
  const sentences = mission?.draftJson?.sentences || mission?.draftJson?.builder?.sentences || [];
  const sentenceIndex = sentences.findIndex((item, i) => String(item?.id || `s${i + 1}`).trim() === sentenceId);
  const part = sentences[sentenceIndex]?.parts?.find(item => item?.type === "blank" && String(item.blankId).trim() === blankId);
  const correctOption = String(part?.correctOption || part?.correctKey || "A").trim().toUpperCase();
  if (!part || !Object.prototype.hasOwnProperty.call(part.options || {}, selectedOption) || selectedOption === correctOption) {
    throw createError(400, "The incorrect choice does not match this essay.", "INVALID_DRAFT");
  }
  // Deterministic _id uses the existing unique primary key; a retry never creates a second event.
  const id = new mongoose.Types.ObjectId(createHash("sha256").update(JSON.stringify([String(mission.schoolId), String(studentId), String(mission._id), attemptId])).digest("hex").slice(0,24));
  const metadata = { missionId: String(mission._id), clientAttemptId: attemptId, sentenceId, sentenceIndex, blankId, selectedOption };
  try {
    await AuditLog.create({ _id: id, studentId, actorId: studentId, type: "essay_choice_incorrect", message: "Incorrect guided essay choice; retry current sentence.", metadata });
  } catch (error) {
    if (error.code !== 11000) throw error;
    const existing = await AuditLog.findOne({ _id: id, studentId, type: "essay_choice_incorrect" }).lean();
    if (!existing || ["missionId","clientAttemptId","sentenceId","blankId","selectedOption"].some(key => existing.metadata?.[key] !== metadata[key])) {
      throw createError(409, "This attempt identifier is already in use.", "ATTEMPT_CONFLICT");
    }
  }
}

async function saveMissionWorkDraft({ studentId, missionId, payload }) {
  console.info("[mission-draft] save_start", { studentId, missionId });
  const { mission, missionType } = await loadOwnedMission({ studentId, missionId });
  if (missionType === "QUESTIONS") {
    if (payload?.theoryResponses !== undefined || payload?.essayBuilder !== undefined) throw createError(400, "Submit only objective draft work for this mission.", "INVALID_DRAFT");
    return saveObjectiveSnapshot({ studentId, missionId, payload });
  }
  if (payload?.objectiveAttempt !== undefined) throw createError(400, "Objective work is only available for objective missions.", "INVALID_DRAFT");
  if (mission.latestResultPackageId) {
    // WHY: The immutable ResultPackage is the final submission boundary. Even
    // if a draft status update was interrupted, submitted work stays locked.
    throw createError(
      409,
      "Submitted mission work can no longer be edited.",
      "DRAFT_ALREADY_SUBMITTED",
    );
  }
  const theoryResponses = normalizeTheoryResponses(
    payload?.theoryResponses,
    Array.isArray(mission.questions) ? mission.questions.length : 0,
  );
  const essayBuilder = normalizeEssayBuilder(payload?.essayBuilder, mission);

  if (missionType === "THEORY" && theoryResponses === null) {
    throw createError(400, "theoryResponses are required.", "INVALID_DRAFT");
  }
  if (missionType === "ESSAY_BUILDER" && essayBuilder === null) {
    throw createError(400, "essayBuilder is required.", "INVALID_DRAFT");
  }

  let draft = await MissionWorkDraft.findOne({ studentId, missionId });
  if (draft?.status === "submitted") {
    throw createError(
      409,
      "Submitted mission work can no longer be edited.",
      "DRAFT_ALREADY_SUBMITTED",
    );
  }
  if (!draft) {
    draft = new MissionWorkDraft({
      studentId,
      missionId,
      subjectId: mission.subjectId,
      missionType,
    });
  }

  if (theoryResponses !== null) {
    const merged = new Map(
      (draft.theoryResponses || []).map((item) => [Number(item.questionIndex), item]),
    );
    for (const response of theoryResponses) {
      merged.set(response.questionIndex, response);
    }
    draft.theoryResponses = [...merged.values()].sort(
      (left, right) => Number(left.questionIndex) - Number(right.questionIndex),
    );
  }
  if (payload?.essayBuilder?.incorrectAttempt !== undefined) {
    if (missionType !== "ESSAY_BUILDER") throw createError(400, "Incorrect essay choices require an Essay Builder mission.", "INVALID_DRAFT");
    await recordIncorrectEssayChoice({ studentId, mission, attempt: payload.essayBuilder.incorrectAttempt });
  }
  if (essayBuilder !== null) {
    draft.essayBuilder = essayBuilder;
  }
  draft.version = Number(draft.version || 0) + 1;
  await draft.save();

  console.info("[mission-draft] save_complete", {
    studentId,
    missionId,
    missionType,
    version: draft.version,
  });
  return serializeMissionWorkDraft(draft, mission);
}

async function markMissionWorkDraftSubmitted({ studentId, missionId, resultPackageId }) {
  // WHY: The draft is marked submitted only after ResultPackage creation has
  // succeeded, so a failed final submission never destroys editable work.
  await MissionWorkDraft.findOneAndUpdate(
    { studentId, missionId, status: "in_progress" },
    {
      $set: {
        status: "submitted",
        submittedAt: new Date(),
        resultPackageId,
      },
      $inc: { version: 1 },
    },
  );
}

module.exports = {
  countWords,
  getMissionWorkDraft,
  markMissionWorkDraftSubmitted,
  normalizeEssayBuilder,
  normalizeClientAttemptId,
  normalizeObjectiveAttempt,
  objectiveResponsesEqual,
  findRetryAudit,
  ensureObjectiveDraftIndexes,
  validateObjectiveSubmissionDraft,
  retireObjectiveAttempt,
  lockObjectiveDraftOnCompletion,
  normalizeTheoryResponses,
  saveMissionWorkDraft,
  serializeMissionWorkDraft,
};
