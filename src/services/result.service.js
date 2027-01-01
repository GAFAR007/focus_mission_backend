/**
 * WHAT:
 * result.service owns mission/paper result package creation, retrieval, theory
 * score finalization, screenshot storage, send actions, and email retry
 * processing and marked-review PDF evidence.
 * WHY:
 * Mission evidence and teacher-uploaded paper assessments must remain
 * auditable and reliably deliverable even when an email channel fails
 * transiently.
 * HOW:
 * Build immutable result packages at completion, store send logs per action,
 * attempt in-app/email delivery, and retry pending email sends on an interval.
 */

const { resultMissionName } = require("./missionNaming.service");
const xpJourneyService = require("./xpJourney.service");
const path = require("path");
const Mission = require("../models/Mission");
const PDFDocument = require("pdfkit");
const ResultPackage = require("../models/ResultPackage");
const ResultScreenshot = require("../models/ResultScreenshot");
const SessionLog = require("../models/SessionLog");
const SendLog = require("../models/SendLog");
const Subject = require("../models/Subject");
const { resolveReportUnit } = require("./criterionReport.service");
const Timetable = require("../models/Timetable");
const User = require("../models/User");
const questionEvidenceService = require("./questionEvidence.service");
const subjectCertificationService = require("./subjectCertification.service");
const { serializeMission } = require("../utils/missionSerializer");
const {
  normalizeTeacherSubjectSpecialties,
  teacherCanTeachSubjectName,
} = require("../utils/teacherSubjectSpecialties");
const { resolveMissionRewardPolicy } = require("../utils/xpPolicy");

let retryWorkerHandle = null;
let retryWorkerRunning = false;
const THEORY_REVIEW_PENDING = "pending_review";
const THEORY_REVIEW_SCORED = "scored";
const THEORY_XP_MAX_FALLBACK = 50;
const THEORY_FEEDBACK_MAX_LENGTH = 1000;
const MANUAL_REVIEW_FEEDBACK_MAX_LENGTH = 1000;
const MANUAL_REVIEW_SCORE_TOTALS = [10, 30, 50, 100];
const PAPER_RESULT_XP_MAX = 30;
const RESULT_KIND_MISSION = "mission";
const RESULT_KIND_PAPER_ASSESSMENT = "paper_assessment";

function createError(statusCode, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function getCurrentDateKey() {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function parseDateKey(dateKey) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateKey || "").trim());
  if (!match) {
    throw createError(400, "targetDate must use YYYY-MM-DD format.");
  }

  const [, year, month, day] = match;
  const parsed = new Date(Number(year), Number(month) - 1, Number(day));
  if (
    parsed.getFullYear() !== Number(year) ||
    parsed.getMonth() !== Number(month) - 1 ||
    parsed.getDate() !== Number(day)
  ) {
    throw createError(400, "targetDate is not a valid calendar date.");
  }

  return parsed;
}

function getWeekdayFromDateKey(dateKey) {
  return new Intl.DateTimeFormat("en-US", { weekday: "long" }).format(
    parseDateKey(dateKey),
  );
}

function normalizeLessonResultTargetDate(dateKey) {
  const normalizedDateKey = String(dateKey || "").trim();
  parseDateKey(normalizedDateKey);

  if (normalizedDateKey > getCurrentDateKey()) {
    // WHY: Teachers can upload offline work after the lesson, but creating a
    // completed manual result for a future class would break audit trust.
    throw createError(
      400,
      "Paper result uploads can only be created for today or a past lesson date.",
    );
  }

  return normalizedDateKey;
}

function countWords(value) {
  return String(value || "")
    .trim()
    .split(/\s+/)
    .filter(Boolean).length;
}

function normalizeForMatch(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function collectSubjectIdsForTeacherTimetables({
  timetables,
  teacherId,
}) {
  const subjectIds = new Set();
  const normalizedTeacherId = String(teacherId || "").trim();

  for (const timetable of Array.isArray(timetables) ? timetables : []) {
    if (
      String(timetable?.morningTeacherId || "").trim() === normalizedTeacherId
    ) {
      const subjectId = String(timetable?.morningSubject || "").trim();
      if (subjectId) {
        subjectIds.add(subjectId);
      }
    }

    if (
      String(timetable?.afternoonTeacherId || "").trim() === normalizedTeacherId
    ) {
      const subjectId = String(timetable?.afternoonSubject || "").trim();
      if (subjectId) {
        subjectIds.add(subjectId);
      }
    }
  }

  return [...subjectIds];
}

function resolveMissionXpMax(mission) {
  return Number(
    resolveMissionRewardPolicy({
      draftFormat: mission?.draftFormat,
      questionCount: Array.isArray(mission?.questions) ? mission.questions.length : 0,
    }).xpReward || THEORY_XP_MAX_FALLBACK,
  );
}

function toOptionLetter(index) {
  const normalizedIndex = Number(index);
  if (!Number.isInteger(normalizedIndex)) {
    return "";
  }
  const letters = ["A", "B", "C", "D"];
  return letters[normalizedIndex] || "";
}

function buildOptionMap(options) {
  const safeOptions = Array.isArray(options) ?
      options
    : [];
  return {
    A: String(
      safeOptions[0] || "",
    ).trim(),
    B: String(
      safeOptions[1] || "",
    ).trim(),
    C: String(
      safeOptions[2] || "",
    ).trim(),
    D: String(
      safeOptions[3] || "",
    ).trim(),
  };
}

function buildBlankOptionMap(options) {
  const safeOptions =
    options &&
    typeof options ===
      "object" ?
      options
    : {};
  return {
    A: String(
      safeOptions.A || "",
    ).trim(),
    B: String(
      safeOptions.B || "",
    ).trim(),
    C: String(
      safeOptions.C || "",
    ).trim(),
    D: String(
      safeOptions.D || "",
    ).trim(),
  };
}

function normalizeText(value) {
  return String(value || "")
    .replace(/\s+/g, " ")
    .trim();
}

function buildLessonLabel(sessionType) {
  return String(sessionType || "").trim().toLowerCase() === "afternoon"
    ? "Afternoon"
    : "Morning";
}

function buildStandalonePaperResultTitle({
  subjectName,
  sessionType,
}) {
  const lessonLabel = buildLessonLabel(sessionType);
  return `${String(subjectName || "Lesson").trim() || "Lesson"} ${lessonLabel} Paper Assessment`;
}

function isWordChar(value) {
  return /[A-Za-z0-9]/.test(
    String(value || ""),
  );
}

function joinSentenceSegments(
  segments,
) {
  let result = "";
  for (const segmentRaw of (
    Array.isArray(segments)
  ) ?
    segments
  : []) {
    const segment = String(
      segmentRaw || "",
    ).trim();
    if (!segment) {
      continue;
    }
    if (!result) {
      result = segment;
      continue;
    }
    const leftChar =
      result[result.length - 1];
    const rightChar = segment[0];
    const needsSpace =
      isWordChar(leftChar) &&
      isWordChar(rightChar);
    result = `${result}${needsSpace ? " " : ""}${segment}`;
  }
  return normalizeText(
    result.replace(
      /\s+([,.;:!?])/g,
      "$1",
    ),
  );
}

function normalizeEmail(email) {
  return String(email || "")
    .trim()
    .toLowerCase();
}

function getFileExtension(fileName) {
  return path.extname(String(fileName || "").trim()).toLowerCase();
}

function resolveUploadedResultEvidenceMimeType(file) {
  const rawMimeType = String(file?.mimetype || "").trim().toLowerCase();
  const extension = getFileExtension(file?.originalname);

  if (rawMimeType.startsWith("image/")) {
    return rawMimeType;
  }

  if (rawMimeType === "application/pdf") {
    return rawMimeType;
  }

  if (extension === ".pdf") {
    return "application/pdf";
  }

  if (extension === ".png") {
    return "image/png";
  }

  if (extension === ".jpg" || extension === ".jpeg") {
    return "image/jpeg";
  }

  if (extension === ".webp") {
    return "image/webp";
  }

  if (extension === ".bmp") {
    return "image/bmp";
  }

  return rawMimeType;
}

function normalizeManualResultReviewPayload({
  scoreCorrect,
  scoreTotal,
  teacherFeedback,
}) {
  const normalizedScoreTotal = Number(scoreTotal);
  if (!MANUAL_REVIEW_SCORE_TOTALS.includes(normalizedScoreTotal)) {
    throw createError(
      400,
      "scoreTotal must be one of 10, 30, 50, or 100.",
    );
  }

  const normalizedScoreCorrect = Number(scoreCorrect);
  if (
    !Number.isInteger(normalizedScoreCorrect) ||
    normalizedScoreCorrect < 0 ||
    normalizedScoreCorrect > normalizedScoreTotal
  ) {
    throw createError(
      400,
      "scoreCorrect must be a whole number between 0 and scoreTotal.",
    );
  }

  const normalizedTeacherFeedback = String(teacherFeedback || "").trim();
  if (normalizedTeacherFeedback.length > MANUAL_REVIEW_FEEDBACK_MAX_LENGTH) {
    throw createError(
      400,
      `teacherFeedback must be ${MANUAL_REVIEW_FEEDBACK_MAX_LENGTH} characters or fewer.`,
    );
  }

  return {
    scoreCorrect: normalizedScoreCorrect,
    scoreTotal: normalizedScoreTotal,
    teacherFeedback: normalizedTeacherFeedback,
  };
}

function resolveMissionType(mission) {
  if (mission?.draftFormat === "ESSAY_BUILDER") {
    return "ESSAY_BUILDER";
  }
  if (mission?.draftFormat === "THEORY") {
    return "THEORY";
  }
  return "QUESTIONS";
}

function buildPendingManualResultEvidence({
  mission,
  teacherId,
}) {
  const missionType = resolveMissionType(mission);
  const createdAt = new Date().toISOString();
  let baseEvidence;

  if (mission?.manualResultOnly === true) {
    baseEvidence = {
      format: "QUESTIONS",
      questionsAnsweredCount: 0,
      totalPointsEarned: 0,
      totalPointsPossible: 0,
      questions: [],
      legacyBackfill: false,
      legacyBackfillReason: "",
    };
  } else if (missionType === "ESSAY_BUILDER") {
    baseEvidence = buildLegacyEssayEvidence({
      draftJson: mission?.draftJson || {},
    });
  } else if (missionType === "THEORY") {
    baseEvidence = buildLegacyTheoryEvidence({
      missionQuestions: mission?.questions || [],
      scoreTotal: 0,
      scorePercent: 0,
      xpAwarded: 0,
      xpMax: resolveMissionXpMax(mission),
    });
  } else {
    baseEvidence = buildLegacyQuestionEvidence({
      missionQuestions: mission?.questions || [],
      scoreCorrect: 0,
      scoreTotal: 0,
    });
  }

  return {
    ...baseEvidence,
    manualTeacherResult: true,
    manualTeacherResultStatus: "pending_review",
    manualTeacherResultSource:
      mission?.manualResultOnly === true ? "lesson_slot_fallback" : "mission_upload",
    manualTeacherResultReason:
      mission?.manualResultOnly === true
        ? "Teacher uploaded offline work because no published mission existed for this lesson slot."
        : "Teacher uploaded offline work because no digital result was available for this mission.",
    manualTeacherResultCreatedAt: createdAt,
    manualTeacherResultCreatedBy: String(teacherId || ""),
    manualTeacherResultLessonContext: {
      sessionType: String(mission?.sessionType || "").trim(),
      assignedDate: String(mission?.availableOnDate || "").trim(),
      subject: String(mission?.subjectId?.name || "").trim(),
    },
    teacherReviewStatus: "pending",
    legacyBackfill: false,
    legacyBackfillReason: "",
  };
}

function buildPendingStandalonePaperResultEvidence({
  teacherId,
  subjectName,
  sessionType,
  assignedDate,
}) {
  const createdAt = new Date().toISOString();

  return {
    format: "QUESTIONS",
    questionsAnsweredCount: 0,
    totalPointsEarned: 0,
    totalPointsPossible: 0,
    questions: [],
    manualTeacherResult: true,
    manualTeacherResultStatus: "pending_review",
    manualTeacherResultSource: RESULT_KIND_PAPER_ASSESSMENT,
    manualTeacherResultReason:
      "Teacher uploaded a paper-based classroom assessment that was completed outside the mission flow.",
    manualTeacherResultCreatedAt: createdAt,
    manualTeacherResultCreatedBy: String(teacherId || ""),
    manualTeacherResultLessonContext: {
      sessionType: String(sessionType || "").trim(),
      assignedDate: String(assignedDate || "").trim(),
      subject: String(subjectName || "").trim(),
    },
    teacherReviewStatus: "pending",
    legacyBackfill: false,
    legacyBackfillReason: "",
  };
}

function resolveStoredResultKind({
  storedResultKind,
  mission,
}) {
  if (
    String(storedResultKind || "").trim() === RESULT_KIND_PAPER_ASSESSMENT ||
    mission?.manualResultOnly === true
  ) {
    return RESULT_KIND_PAPER_ASSESSMENT;
  }

  return RESULT_KIND_MISSION;
}

function serializeMissionResultHistoryEntry(mission) {
  const serializedMission = serializeMission(mission);
  const resultPackageId = String(
    serializedMission.latestResultPackageId || "",
  ).trim();

  if (!resultPackageId) {
    return null;
  }

  if (mission?.manualResultOnly === true) {
    return {
      id: resultPackageId,
      resultPackageId,
      resultKind: RESULT_KIND_PAPER_ASSESSMENT,
      missionId: "",
      title: String(
        mission.title || "Paper Assessment",
      ).trim(),
      teacherNote: "",
      sourceUnitText: "",
      sourceRawText: "",
      sourceFileName: "",
      sourceFileType: "",
      draftFormat: "QUESTIONS",
      essayMode: "",
      draftJson: null,
      source: RESULT_KIND_PAPER_ASSESSMENT,
      status: RESULT_KIND_PAPER_ASSESSMENT,
      sessionType: String(serializedMission.sessionType || "").trim(),
      difficulty: "",
      taskCodes: Array.isArray(serializedMission.taskCodes)
        ? serializedMission.taskCodes
        : [],
      xpReward: PAPER_RESULT_XP_MAX,
      xpEarned: Number(serializedMission.xpEarned || 0),
      questionCount: 0,
      scoreCorrect: Number(serializedMission.scoreCorrect || 0),
      scoreTotal: Number(serializedMission.scoreTotal || 0),
      scorePercent: Number(serializedMission.scorePercent || 0),
      latestResultPackageId: resultPackageId,
      aiModel: null,
      createdAt: serializedMission.createdAt || null,
      publishedAt: null,
      availableOnDate: serializedMission.availableOnDate || null,
      availableOnDay: serializedMission.availableOnDay || null,
      subject: serializedMission.subject || null,
      questions: [],
      hasTeacherCopy: false,
    };
  }

  return {
    ...serializedMission,
    id: resultPackageId,
    resultPackageId,
    resultKind: RESULT_KIND_MISSION,
    missionId: String(serializedMission.id || "").trim(),
    latestResultPackageId: resultPackageId,
    hasTeacherCopy: true,
  };
}

function serializeStandalonePaperResultHistoryEntry(resultPackage) {
  const lessonContext =
    resultPackage?.evidence &&
    typeof resultPackage.evidence === "object" &&
    resultPackage.evidence.manualTeacherResultLessonContext &&
    typeof resultPackage.evidence.manualTeacherResultLessonContext === "object"
      ? resultPackage.evidence.manualTeacherResultLessonContext
      : {};
  const subject =
    resultPackage?.subjectId &&
    typeof resultPackage.subjectId === "object"
      ? {
          id: String(
            resultPackage.subjectId._id || resultPackage.subjectId.id || "",
          ).trim(),
          name: String(resultPackage.subjectId.name || "").trim(),
          icon: String(resultPackage.subjectId.icon || "").trim(),
          color: String(resultPackage.subjectId.color || "").trim(),
        }
      : null;
  const assignedDate = String(
    resultPackage?.meta?.assignedDate || lessonContext.assignedDate || "",
  ).trim();
  const sessionType = String(lessonContext.sessionType || "").trim();
  const subjectName = String(
    resultPackage?.meta?.subject || lessonContext.subject || subject?.name || "",
  ).trim();
  const title =
    String(resultPackage?.meta?.missionTitle || "").trim() ||
    buildStandalonePaperResultTitle({
      subjectName,
      sessionType,
    });
  const taskCodes = Array.isArray(resultPackage?.meta?.taskCodes)
    ? resultPackage.meta.taskCodes
    : [];
  const createdAt = resultPackage?.createdAt
    ? new Date(resultPackage.createdAt).toISOString()
    : null;
  const updatedAt = resultPackage?.updatedAt
    ? new Date(resultPackage.updatedAt).toISOString()
    : null;

  return {
    unitId: String(resultPackage?.meta?.unitId || ""),
    unitTitle: String(resultPackage?.meta?.unitTitle || ""),
    unitNumber: resultPackage?.meta?.unitNumber ?? null,
    learningObjective: String(resultPackage?.meta?.learningObjective || ""),
    paperMode: String(resultPackage?.evidence?.paperMode || ""),
    isStandalonePaper: resultPackage?.evidence?.format === "STANDALONE_PAPER",
    id: String(resultPackage?._id || resultPackage?.id || "").trim(),
    resultPackageId: String(resultPackage?._id || resultPackage?.id || "").trim(),
    resultKind: RESULT_KIND_PAPER_ASSESSMENT,
    missionId: "",
    title,
    teacherNote: "",
    sourceUnitText: "",
    sourceRawText: "",
    sourceFileName: "",
    sourceFileType: "",
    draftFormat: "QUESTIONS",
    essayMode: "",
    draftJson: null,
    source: RESULT_KIND_PAPER_ASSESSMENT,
    status: RESULT_KIND_PAPER_ASSESSMENT,
    sessionType,
    difficulty: "",
    taskCodes,
    xpReward: PAPER_RESULT_XP_MAX,
    xpEarned: Number(resultPackage?.meta?.xpAwarded || 0),
    questionCount: 0,
    scoreCorrect: Number(resultPackage?.meta?.score?.correct || 0),
    scoreTotal: Number(resultPackage?.meta?.score?.total || 0),
    scorePercent: Number(resultPackage?.meta?.score?.percent || 0),
    latestResultPackageId: String(
      resultPackage?._id || resultPackage?.id || "",
    ).trim(),
    aiModel: null,
    createdAt,
    publishedAt: null,
    availableOnDate: assignedDate || null,
    availableOnDay: "",
    subject,
    questions: [],
    hasTeacherCopy: false,
    updatedAt,
  };
}

function sortResultHistoryEntries(entries) {
  return [...entries].sort((left, right) => {
    const leftDate = String(
      left.availableOnDate || left.createdAt || "",
    ).trim();
    const rightDate = String(
      right.availableOnDate || right.createdAt || "",
    ).trim();
    // WHY: This service runs in Node.js, so string ordering must use
    // localeCompare rather than Dart's compareTo API.
    const byDate = rightDate.localeCompare(leftDate);
    if (byDate !== 0) {
      return byDate;
    }

    const leftCreated = String(left.createdAt || "").trim();
    const rightCreated = String(right.createdAt || "").trim();
    const byCreated = rightCreated.localeCompare(leftCreated);
    if (byCreated !== 0) {
      return byCreated;
    }

    return String(left.title || "")
      .toLowerCase()
      .localeCompare(String(right.title || "").toLowerCase());
  });
}

async function storeTeacherEvidenceUpload({
  resultPackage,
  teacherId,
  file,
}) {
  if (
    !file ||
    !Buffer.isBuffer(file.buffer)
  ) {
    throw createError(
      400,
      "Work evidence file is required.",
    );
  }

  const mimeType = resolveUploadedResultEvidenceMimeType(file);
  const isSupportedEvidenceFile =
    mimeType.startsWith("image/") || mimeType === "application/pdf";
  if (!isSupportedEvidenceFile) {
    throw createError(
      400,
      "Work evidence must be a PDF or image file.",
    );
  }

  const screenshot =
    await ResultScreenshot.create(
      {
        resultPackageId:
          resultPackage._id,
        missionId:
          resultPackage.missionId,
        studentId:
          resultPackage.studentId,
        uploadedBy: teacherId,
        fileName: String(
          file.originalname || "",
        ).trim(),
        mimeType,
        byteSize:
          Number(
            file.size || 0,
          ) || file.buffer.length,
        data: file.buffer,
      },
    );
  const screenshotUrl = `/api/teacher/results/screenshots/${String(screenshot._id)}`;
  const existingEvidence =
    resultPackage.evidence &&
    typeof resultPackage.evidence === "object"
      ? { ...resultPackage.evidence }
      : {};
  const existingTeacherUploads = Array.isArray(existingEvidence.teacherUploads)
    ? existingEvidence.teacherUploads
        .map((item) => (item && typeof item === "object" ? { ...item } : null))
        .filter(Boolean)
    : [];
  const uploadedAt = new Date(screenshot.createdAt).toISOString();
  const nextUpload = {
    id: String(screenshot._id),
    fileName: String(screenshot.fileName || "").trim(),
    mimeType: String(mimeType || "").trim(),
    byteSize: Number(screenshot.byteSize || 0),
    uploadedAt,
    uploadedBy: String(teacherId || ""),
    url: screenshotUrl,
  };

  resultPackage.evidence = {
    ...existingEvidence,
    teacherUploads: [
      nextUpload,
      ...existingTeacherUploads.filter(
        (item) => String(item?.id || "").trim() !== nextUpload.id,
      ),
    ].slice(0, 10),
    latestTeacherUploadUrl: screenshotUrl,
    latestTeacherUploadMimeType: nextUpload.mimeType,
    latestTeacherUploadFileName: nextUpload.fileName,
    latestTeacherUploadAt: uploadedAt,
  };
  resultPackage.markModified("evidence");
  await resultPackage.save();

  return {
    screenshot,
    screenshotUrl,
  };
}

function isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(
    normalizeEmail(email),
  );
}

function normalizeRecipients({
  teacherEmail,
  recipients,
}) {
  const unique = new Set();
  const ordered = [];
  const addEmail = (email) => {
    const normalized = normalizeEmail(email);
    if (
      !normalized ||
      !isValidEmail(normalized) ||
      unique.has(normalized)
    ) {
      return;
    }
    unique.add(normalized);
    ordered.push(normalized);
  };

  // WHY: Teacher default email must always be included so result dispatch
  // cannot omit the responsible classroom owner.
  addEmail(teacherEmail);
  for (const recipient of (
    Array.isArray(recipients)
  ) ?
    recipients
  : []) {
    addEmail(recipient);
  }

  return ordered;
}

function buildQuestionEvidence({
  missionQuestions,
  questionResponses,
}) {
  const selectedByIndex = new Map();
  const answeredAtByIndex = new Map();
  for (const response of (
    Array.isArray(questionResponses)
  ) ?
    questionResponses
  : []) {
    const questionIndex = Number(
      response?.questionIndex,
    );
    const selectedIndex = Number(
      response?.selectedIndex,
    );
    if (
      Number.isInteger(questionIndex) &&
      questionIndex >= 0 &&
      Number.isInteger(selectedIndex)
    ) {
      if (response?.answeredAt) answeredAtByIndex.set(questionIndex,response.answeredAt);
      selectedByIndex.set(
        questionIndex,
        selectedIndex,
      );
    }
  }

  const perQuestion = (
    Array.isArray(missionQuestions)
  ) ?
    missionQuestions.map(
      (question, index) => {
        const options = Array.isArray(
          question?.options,
        ) ?
            question.options.map(
              (option) =>
                String(
                  option || "",
                ).trim(),
            )
          : [];
        const selectedIndex = selectedByIndex.has(index) ?
            Number(
              selectedByIndex.get(
                index,
              ),
            )
          : -1;
        const selectedAnswer =
          selectedIndex >= 0 &&
          selectedIndex <
            options.length ?
            options[selectedIndex]
          : "";
        const optionMap =
          buildOptionMap(options);
        const selectedOptionLetter = toOptionLetter(
          selectedIndex,
        );
        const remainingOptions =
          options.filter(
            (
              _value,
              optionIndex,
            ) =>
              optionIndex !==
              selectedIndex,
          );
        const correctness =
          selectedIndex ===
          Number(
            question?.correctIndex,
          );
        const correctIndex = Number(
          question?.correctIndex,
        );
        const correctAnswer =
          correctIndex >= 0 &&
          correctIndex <
            options.length ?
            options[correctIndex]
          : "";
        const correctOptionLetter = toOptionLetter(
          correctIndex,
        );
        const maxPoints = 1;
        const pointsEarned =
          correctness ? 1 : 0;

        return {
          questionText: String(
            question?.prompt || "",
          ).trim(),
          options: optionMap,
          selectedOptionLetter,
          selectedAnswer,
          correctOptionLetter,
          correctAnswer,
          remainingOptions,
          correctness,
          answeredAt: answeredAtByIndex.get(index) || null,
          maxPoints,
          pointsEarned,
          attempted:
            selectedAnswer.length > 0,
        };
      },
    )
  : [];
  const totalPointsEarned =
    perQuestion.reduce(
      (sum, question) =>
        sum +
        Number(
          question?.pointsEarned || 0,
        ),
      0,
    );
  const totalPointsPossible =
    perQuestion.reduce(
      (sum, question) =>
        sum +
        Number(
          question?.maxPoints || 0,
        ),
      0,
    );
  const questionsAnsweredCount =
    perQuestion.filter(
      (question) =>
        question?.attempted === true,
    ).length;

  return {
    format: "QUESTIONS",
    questionsAnsweredCount,
    totalPointsEarned,
    totalPointsPossible,
    questions: perQuestion,
  };
}

function buildTheoryEvidence({
  missionQuestions,
  theoryResponses,
  xpMax = THEORY_XP_MAX_FALLBACK,
}) {
  const responseByIndex = new Map();
  for (const response of Array.isArray(theoryResponses) ? theoryResponses : []) {
    const questionIndex = Number(response?.questionIndex);
    const answerText = String(response?.answerText || "");
    const suppliedWordCount = Number(response?.wordCount || 0);
    if (!Number.isInteger(questionIndex) || questionIndex < 0) {
      continue;
    }
    responseByIndex.set(questionIndex, {
      answerText,
      wordCount: suppliedWordCount > 0 ? suppliedWordCount : countWords(answerText),
    });
  }

  const perQuestion = Array.isArray(missionQuestions)
    ? missionQuestions.map((question, index) => {
        const response = responseByIndex.get(index);
        // WHY: Written qualification evidence must preserve the learner's
        // exact submitted spelling, spacing, capitalization, and line breaks.
        const studentAnswer = String(response?.answerText || "");
        const studentWordCount = countWords(studentAnswer);
        const minimumWordCount = Math.max(
          1,
          Number(question?.minWordCount || 0),
        );
        const attempted = studentAnswer.trim().length > 0;
        const meetsMinimumWords = attempted && studentWordCount >= minimumWordCount;

        return {
          questionText: String(question?.prompt || "").trim(),
          learnFirst: String(question?.learningText || "").trim(),
          expectedAnswer: String(
            question?.expectedAnswer || question?.explanation || "",
          ).trim(),
          minimumWordCount,
          studentAnswer,
          // WHY: Evidence word counts are derived from the submitted text on
          // the server instead of trusting a client-supplied summary.
          studentWordCount,
          meetsMinimumWords,
          attempted,
          teacherScorePercent: null,
          teacherFeedback: "",
          scoredBy: "",
          scoredAt: null,
        };
      })
    : [];

  return {
    format: "THEORY",
    reviewStatus: THEORY_REVIEW_PENDING,
    questionsAnsweredCount: perQuestion.filter((question) => question?.attempted).length,
    completedResponsesCount: perQuestion.filter(
      (question) => question?.meetsMinimumWords === true,
    ).length,
    totalQuestions: perQuestion.length,
    averageTeacherScorePercent: 0,
    xpAwarded: 0,
    xpMax: Math.max(0, Number(xpMax || THEORY_XP_MAX_FALLBACK)),
    questions: perQuestion,
  };
}

function normalizeTheoryReviewPayload({
  questions,
  expectedCount,
}) {
  if (!Array.isArray(questions) || questions.length !== expectedCount) {
    throw createError(
      400,
      `Theory scoring must include exactly ${expectedCount} question score entries.`,
    );
  }

  const normalized = new Map();
  for (const question of questions) {
    const questionIndex = Number(question?.questionIndex);
    const teacherScorePercent = Number(question?.teacherScorePercent);
    const teacherFeedback = String(question?.teacherFeedback || "").trim();

    if (
      !Number.isInteger(questionIndex) ||
      questionIndex < 0 ||
      questionIndex >= expectedCount
    ) {
      throw createError(
        400,
        "Each theory questionIndex must match an existing question.",
      );
    }

    if (normalized.has(questionIndex)) {
      throw createError(
        400,
        "Theory scoring payload includes duplicate question indexes.",
      );
    }

    if (
      !Number.isInteger(teacherScorePercent) ||
      teacherScorePercent < 0 ||
      teacherScorePercent > 100
    ) {
      throw createError(
        400,
        "Each theory teacherScorePercent must be an integer between 0 and 100.",
      );
    }

    if (teacherFeedback.length > THEORY_FEEDBACK_MAX_LENGTH) {
      throw createError(
        400,
        `Theory teacherFeedback must be ${THEORY_FEEDBACK_MAX_LENGTH} characters or fewer.`,
      );
    }

    normalized.set(questionIndex, {
      questionIndex,
      teacherScorePercent,
      teacherFeedback,
    });
  }

  return normalized;
}

function buildTheoryScoreOutcome({
  scoredQuestions,
  xpMax = THEORY_XP_MAX_FALLBACK,
}) {
  const scores = Array.isArray(scoredQuestions)
    ? scoredQuestions.map((question) => Number(question?.teacherScorePercent || 0))
    : [];
  const questionCount = scores.length;
  const averageTeacherScorePercent = questionCount > 0
    ? scores.reduce((sum, value) => sum + value, 0) / questionCount
    : 0;
  const roundedScorePercent = Math.round(averageTeacherScorePercent);
  const earnedXp = Math.round(
    (averageTeacherScorePercent / 100) * Math.max(0, Number(xpMax || THEORY_XP_MAX_FALLBACK)),
  );

  return {
    averageTeacherScorePercent,
    roundedScorePercent,
    earnedXp,
  };
}

function resolveMissionScoreSnapshot(
  mission,
) {
  const fallbackTotal =
    mission?.draftFormat ===
    "ESSAY_BUILDER" ?
      Number(
        mission?.draftJson?.targets
          ?.targetSentenceCount || 0,
      )
    : Array.isArray(mission?.questions) ?
      mission.questions.length
    : 0;
  const scoreTotal = Math.max(
    0,
    Number(
      mission?.latestScoreTotal ||
        fallbackTotal ||
        0,
    ),
  );
  const scoreCorrect = Math.max(
    0,
    Math.min(
      Number(
        mission?.latestScoreCorrect ||
          0,
      ),
      scoreTotal,
    ),
  );
  const scorePercent =
    scoreTotal > 0 ?
      Math.round(
        (scoreCorrect / scoreTotal) * 100,
      )
    : 0;

  return {
    scoreCorrect,
    scoreTotal,
    scorePercent,
  };
}

function buildLegacyQuestionEvidence({
  missionQuestions,
  scoreCorrect,
  scoreTotal,
}) {
  const questions = Array.isArray(
    missionQuestions,
  ) ?
      missionQuestions
    : [];
  const normalizedTotal = Math.max(
    questions.length,
    Number(scoreTotal || 0),
  );
  const normalizedCorrect = Math.max(
    0,
    Math.min(
      Number(scoreCorrect || 0),
      normalizedTotal,
    ),
  );

  const perQuestion = questions.map(
    (question, index) => {
      const options = Array.isArray(
        question?.options,
      ) ?
          question.options.map(
            (option) =>
              String(option || "").trim(),
          )
        : [];
      const optionMap =
        buildOptionMap(options);
      const correctIndex = Number(
        question?.correctIndex,
      );
      const correctOptionLetter =
        toOptionLetter(correctIndex);
      const correctAnswer =
        correctIndex >= 0 &&
        correctIndex <
          options.length ?
          options[correctIndex]
        : "";
      const reconstructedCorrect =
        index < normalizedCorrect;

      return {
        questionText: String(
          question?.prompt || "",
        ).trim(),
        options: optionMap,
        selectedOptionLetter:
          reconstructedCorrect ?
            correctOptionLetter
          : "",
        selectedAnswer:
          reconstructedCorrect ?
            correctAnswer
          : "",
        correctOptionLetter,
        correctAnswer,
        remainingOptions:
          options.filter(
            (
              _value,
              optionIndex,
            ) =>
              optionIndex !==
              correctIndex,
          ),
        correctness:
          reconstructedCorrect,
        maxPoints: 1,
        pointsEarned:
          reconstructedCorrect ? 1 : 0,
        attempted:
          index <
          Number(scoreTotal || 0),
        legacySelectionUnavailable:
          true,
      };
    },
  );

  return {
    format: "QUESTIONS",
    questionsAnsweredCount: Math.min(
      Number(scoreTotal || 0),
      normalizedTotal,
    ),
    totalPointsEarned: normalizedCorrect,
    totalPointsPossible:
      normalizedTotal,
    questions: perQuestion,
    legacyBackfill: true,
    legacyBackfillReason:
      "This result package was reconstructed from saved mission score totals.",
  };
}

function buildLegacyTheoryEvidence({
  missionQuestions,
  scoreTotal,
  scorePercent = 0,
  xpAwarded = 0,
  xpMax = THEORY_XP_MAX_FALLBACK,
}) {
  const questions = Array.isArray(missionQuestions) ? missionQuestions : [];
  const attemptedCount = Math.min(Number(scoreTotal || 0), questions.length);
  const normalizedXpAwarded = Math.max(0, Number(xpAwarded || 0));
  const normalizedScorePercent = Math.max(
    0,
    Math.min(100, Number(scorePercent || 0)),
  );
  const reviewStatus = normalizedXpAwarded > 0 || normalizedScorePercent > 0
    ? THEORY_REVIEW_SCORED
    : THEORY_REVIEW_PENDING;

  return {
    format: "THEORY",
    reviewStatus,
    questionsAnsweredCount: attemptedCount,
    completedResponsesCount: attemptedCount,
    totalQuestions: questions.length,
    averageTeacherScorePercent: reviewStatus === THEORY_REVIEW_SCORED
      ? normalizedScorePercent
      : 0,
    xpAwarded: normalizedXpAwarded,
    xpMax: Math.max(0, Number(xpMax || THEORY_XP_MAX_FALLBACK)),
    questions: questions.map((question, index) => ({
      questionText: String(question?.prompt || "").trim(),
      learnFirst: String(question?.learningText || "").trim(),
      expectedAnswer: String(
        question?.expectedAnswer || question?.explanation || "",
      ).trim(),
      minimumWordCount: Math.max(1, Number(question?.minWordCount || 0)),
      studentAnswer: "",
      studentWordCount: 0,
      meetsMinimumWords: index < attemptedCount,
      attempted: index < attemptedCount,
      teacherScorePercent: null,
      teacherFeedback: "",
      scoredBy: "",
      scoredAt: null,
      legacySelectionUnavailable: true,
    })),
    legacyBackfill: true,
    legacyBackfillReason:
      "This theory result package was reconstructed from saved mission totals; original written responses were not preserved.",
  };
}

function buildLegacyEssayEvidence({
  draftJson,
}) {
  const baseEvidence =
    buildEssayEvidence({
      draftJson: draftJson || {},
      essayBuilderEvidence: {},
    });

  return {
    ...baseEvidence,
    legacyBackfill: true,
    legacyBackfillReason:
      "This result package was reconstructed from saved mission totals; original blank selections were not preserved.",
  };
}

function mapEssaySelectionsBySentence(
  sentenceResponses,
) {
  const bySentenceId = new Map();
  for (const sentenceResponse of (
    Array.isArray(
      sentenceResponses,
    )
  ) ?
    sentenceResponses
  : []) {
    const sentenceId = String(
      sentenceResponse?.sentenceId || "",
    ).trim();
    if (!sentenceId) {
      continue;
    }
    const blankSelections = new Map();
    for (const blankSelection of (
      Array.isArray(
        sentenceResponse?.blankSelections,
      )
    ) ?
      sentenceResponse.blankSelections
    : []) {
      const blankId = String(
        blankSelection?.blankId || "",
      ).trim();
      const selectedOption = String(
        blankSelection?.selectedOption || "",
      )
        .trim()
        .toUpperCase();
      if (
        blankId &&
        ["A", "B", "C", "D"].includes(
          selectedOption,
        )
      ) {
        blankSelections.set(
          blankId,
          selectedOption,
        );
      }
    }
    bySentenceId.set(
      sentenceId,
      blankSelections,
    );
  }
  return bySentenceId;
}

function buildEssaySentenceOutput(
  sentence,
  selectionMap,
) {
  const buffer = [];
  const blankEvidence = [];
  for (const part of (
    Array.isArray(
      sentence?.parts,
    )
  ) ?
    sentence.parts
  : []) {
    if (
      part &&
      part.type === "blank"
    ) {
      const blankId = String(
        part.blankId || "",
      ).trim();
      const selectedOption = String(
        selectionMap.get(blankId) || "",
      )
        .trim()
        .toUpperCase();
      const options =
        buildBlankOptionMap(
          part?.options,
        );
      const correctOptionLetter = String(
        part?.correctOption || part?.correctKey || "",
      )
        .trim()
        .toUpperCase();
      const normalizedCorrectOption =
        ["A", "B", "C", "D"].includes(
          correctOptionLetter,
        ) ?
          correctOptionLetter
        : "";
      const selectedText = String(
        options[
          selectedOption
        ] || "",
      ).trim();
      const correctText = String(
        options[
          normalizedCorrectOption
        ] || "",
      ).trim();
      buffer.push(selectedText);
      blankEvidence.push({
        blankId,
        hint: String(
          part?.hint || "",
        ).trim(),
        options,
        chosenOptionLetter:
          selectedOption,
        chosenOptionText:
          selectedText,
        correctOptionLetter:
          normalizedCorrectOption,
        correctOptionText:
          correctText,
        isCorrect:
          selectedOption &&
          normalizedCorrectOption ?
            selectedOption ===
            normalizedCorrectOption
          : false,
      });
      continue;
    }

    buffer.push(
      String(part?.value || ""),
    );
  }

  return {
    blanks: blankEvidence,
    fullSentenceOutput:
      joinSentenceSegments(
        buffer,
      ),
  };
}

function buildEssayEvidence({
  draftJson,
  essayBuilderEvidence,
}) {
  const sentenceResponsesById =
    mapEssaySelectionsBySentence(
      essayBuilderEvidence?.sentenceResponses,
    );
  const sentenceEvidence = [];
  const sentences = Array.isArray(
    draftJson?.sentences,
  ) ?
      draftJson.sentences
    : Array.isArray(draftJson?.builder?.sentences) ?
      draftJson.builder.sentences
    : [];

  for (const sentence of sentences) {
    const sentenceId = String(
      sentence?.id || "",
    ).trim();
    const selectionMap =
      sentenceResponsesById.get(
        sentenceId,
      ) || new Map();
    const built =
      buildEssaySentenceOutput(
        sentence,
        selectionMap,
      );
    sentenceEvidence.push({
      sentenceId,
      role: String(
        sentence?.role || "",
      ).trim(),
      learnFirstBullets: (
        Array.isArray(
          sentence?.learnFirst?.bullets,
        )
      ) ?
          sentence.learnFirst.bullets
            .map((bullet) =>
              String(
                bullet || "",
              ).trim(),
            )
            .filter(Boolean)
        : [],
      blankSelections:
        built.blanks,
      fullSentenceOutput:
        built.fullSentenceOutput,
    });
  }

  const submittedFinalEssayText = essayBuilderEvidence?.finalEssayText;
  const finalEssayText = submittedFinalEssayText !== undefined &&
      submittedFinalEssayText !== null &&
      String(submittedFinalEssayText).trim().length > 0
    ? String(submittedFinalEssayText)
    : normalizeText(
        sentenceEvidence
          .map(
            (item) =>
              item.fullSentenceOutput,
          )
          .join(" "),
      );
  const finalWordCount = countWords(finalEssayText);
  const blankCompletionCount = Number(
    essayBuilderEvidence?.blankCompletedCount ||
      sentenceEvidence.reduce(
        (sum, sentence) =>
          sum +
          sentence.blankSelections
            .filter(
              (
                blankSelection,
              ) =>
                String(
                  blankSelection.chosenOptionLetter ||
                    "",
                ).trim(),
            )
            .length,
        0,
      ),
  );
  const blankTargetCount = Number(
    essayBuilderEvidence?.blankTargetCount ||
      draftJson?.targets
        ?.targetBlankCount ||
      draftJson?.builder
        ?.targetBlankCount ||
      0,
  );

  return {
    format: "ESSAY_BUILDER",
    mode: String(
      draftJson?.mode || "",
    ).trim(),
    perSentence:
      sentenceEvidence,
    finalEssayText,
    finalWordCount,
    blankCompletionCount,
    blankTargetCount,
  };
}

function serializeSendLog(sendLog) {
  return {
    id: String(
      sendLog._id ||
        sendLog.id ||
        "",
    ),
    resultPackageId: String(
      sendLog.resultPackageId || "",
    ),
    sentBy: String(
      sendLog.sentBy || "",
    ),
    sentAt: sendLog.sentAt ?
        new Date(
          sendLog.sentAt,
        ).toISOString()
      : null,
    recipients: Array.isArray(
      sendLog.recipients,
    ) ?
      sendLog.recipients
    : [],
    channelsAttempted: {
      inApp:
        sendLog?.channelsAttempted
          ?.inApp === true,
      email:
        sendLog?.channelsAttempted
          ?.email === true,
    },
    channelStatus: {
      inApp: {
        status: String(
          sendLog?.channelStatus
            ?.inApp?.status ||
            "not_requested",
        ),
        failureReason: String(
          sendLog?.channelStatus
            ?.inApp
            ?.failureReason || "",
        ),
      },
      email: {
        status: String(
          sendLog?.channelStatus
            ?.email?.status ||
            "not_requested",
        ),
        failureReason: String(
          sendLog?.channelStatus
            ?.email
            ?.failureReason || "",
        ),
      },
    },
    failureReason: String(
      sendLog.failureReason || "",
    ),
    screenshotUrl: String(
      sendLog.screenshotUrl || "",
    ),
    emailRetry: {
      pending:
        sendLog?.emailRetry
          ?.pending === true,
      retryCount: Number(
        sendLog?.emailRetry
          ?.retryCount || 0,
      ),
      maxRetries: Number(
        sendLog?.emailRetry
          ?.maxRetries || 0,
      ),
      nextRetryAt:
        sendLog?.emailRetry
          ?.nextRetryAt ?
          new Date(
            sendLog.emailRetry
              .nextRetryAt,
          ).toISOString()
        : null,
      lastAttemptAt:
        sendLog?.emailRetry
          ?.lastAttemptAt ?
          new Date(
            sendLog.emailRetry
              .lastAttemptAt,
          ).toISOString()
        : null,
    },
  };
}

async function missionCurriculum(mission) {
  const unitId = String(mission?.unitId || "");
  const subjectId = mission?.subjectId?._id || mission?.subjectId;
  const unit = unitId && subjectId ? await resolveReportUnit(subjectId, unitId).catch(error => {
    if (error.statusCode === 404) return null;
    throw error;
  }) : null;
  return {
    unitId: unit ? unitId : "",
    unitTitle: String(unit?.title || ""),
    unitNumber: unit?.unitNumber ?? null,
    learningObjective: String(mission?.learningObjective || ((mission?.taskCodes || []).length === 1 ? unit?.criteria.find(c => c.code === mission.taskCodes[0])?.canonicalObjective : "") || "").trim(),
  };
}

function serializeResultPackage(
  resultPackage,
  sendLogs = [],
) {
  return {
    id: String(
      resultPackage._id ||
        resultPackage.id ||
        "",
    ),
    studentId: String(
      resultPackage.studentId || "",
    ),
    teacherId: String(
      resultPackage.teacherId || "",
    ),
    resultKind: String(
      resultPackage.resultKind || RESULT_KIND_MISSION,
    ),
    missionId: String(
      resultPackage.missionId || "",
    ),
    missionType: String(
      resultPackage.missionType || "",
    ),
    meta: {
      ...resultPackage.meta,
      startTime:
        resultPackage?.meta
          ?.startTime ?
          new Date(
            resultPackage.meta
              .startTime,
          ).toISOString()
        : null,
      submitTime:
        resultPackage?.meta
          ?.submitTime ?
          new Date(
            resultPackage.meta
              .submitTime,
          ).toISOString()
        : null,
    },
    evidence: resultPackage.evidence || {},
    latestSendStatus: String(
      resultPackage.latestSendStatus ||
        "not_sent",
    ),
    createdAt: resultPackage.createdAt ?
        new Date(
          resultPackage.createdAt,
        ).toISOString()
      : null,
    updatedAt: resultPackage.updatedAt ?
        new Date(
          resultPackage.updatedAt,
        ).toISOString()
      : null,
    certification:
      resultPackage?.certification &&
      typeof resultPackage.certification === "object" ?
        resultPackage.certification
      : null,
    sendLogs: sendLogs.map(
      serializeSendLog,
    ),
  };
}

async function serializeResultPackageWithCertification(
  resultPackage,
  sendLogs = [],
) {
  let certification = null;
  let curriculum = {};
  const questionEvidenceFiles = resultPackage?._id
    ? await questionEvidenceService.questionEvidenceForResultPackage(
        resultPackage._id,
      )
    : [];
  let resolvedResultKind = String(
    resultPackage?.resultKind || RESULT_KIND_MISSION,
  ).trim();
  const missionId = String(
    resultPackage?.missionId || "",
  ).trim();

  if (missionId) {
    const mission = await Mission.findById(
      missionId,
    )
      .populate(
        "subjectId",
        "name icon color certificationEnabled requiredCertificationTaskCodes certificationLabel",
      )
      .lean();

    if (mission) {
      // Legacy results may recover exact linked mission context, never a guessed unit.
      curriculum = await missionCurriculum(mission);
      resolvedResultKind = resolveStoredResultKind({
        storedResultKind: resolvedResultKind,
        mission,
      });
      certification =
        await subjectCertificationService.getMissionCertificationSummary(
          {
            mission,
            resultPackage,
            subject:
              mission?.subjectId &&
              typeof mission.subjectId === "object" ?
                mission.subjectId
              : null,
          },
        );
    }
  }

  return serializeResultPackage(
    {
      ...resultPackage,
      resultKind: resolvedResultKind || RESULT_KIND_MISSION,
      meta: { ...curriculum, ...resultPackage.meta },
      certification,
      evidence: {
        ...(resultPackage?.evidence || {}),
        questionEvidenceFiles: questionEvidenceFiles.length > 0
          ? questionEvidenceFiles
          : resultPackage?.evidence?.questionEvidenceFiles || [],
      },
    },
    sendLogs,
  );
}

async function assertTeacherAccess(
  teacherId,
  resultPackage,
) {
  if (
    String(
      resultPackage?.teacherId || "",
    ) === String(teacherId)
  ) {
    return;
  }

  const mission = await Mission.findById(
    resultPackage.missionId,
  )
    .select("createdBy")
    .lean();
  if (
    mission &&
    String(
      mission.createdBy || "",
    ) === String(teacherId)
  ) {
    return;
  }

  const teacher = await User.findById(
    teacherId,
  )
    .select("role assignedStudents subjectSpecialty subjectSpecialties")
    .lean();
  const assignedStudents = Array.isArray(
    teacher?.assignedStudents,
  ) ?
      teacher.assignedStudents.map(
        (value) => String(value || "").trim(),
      )
    : [];

  if (
    teacher &&
    String(teacher.role || "") === "teacher" &&
    assignedStudents.includes(
      String(resultPackage?.studentId || "").trim(),
    )
  ) {
    const timetableEntries = await Timetable.find({
      studentId: resultPackage.studentId,
      $or: [
        { morningTeacherId: teacherId },
        { afternoonTeacherId: teacherId },
      ],
    })
      .select(
        "morningSubject afternoonSubject morningTeacherId afternoonTeacherId",
      )
      .lean();
    let accessibleSubjectIds = collectSubjectIdsForTeacherTimetables({
      timetables: timetableEntries,
      teacherId,
    });

    if (accessibleSubjectIds.length === 0) {
      const subjectSpecialties = normalizeTeacherSubjectSpecialties({
        primarySubjectSpecialty: teacher.subjectSpecialty,
        subjectSpecialties: teacher.subjectSpecialties,
      });

      if (subjectSpecialties.length > 0) {
        const matchingSubjects = await Subject.find({})
          .select("_id name")
          .lean();
        accessibleSubjectIds = matchingSubjects
          .filter(
            (subject) => teacherCanTeachSubjectName({ teacher, subjectName: subject.name }),
          )
          .map((subject) => String(subject._id || "").trim())
          .filter(Boolean);
      }
    }

    // WHY: Read-only teacher result access must stay inside the teacher's live
    // subject boundary for that learner, not just the broader assigned-student list.
    if (
      accessibleSubjectIds.includes(
        String(resultPackage?.subjectId || "").trim(),
      )
    ) {
      return;
    }
  }

  throw createError(
    403,
    "You do not have access to this result package.",
  );
}

async function assertStudentAccess(
  studentId,
  resultPackage,
) {
  // WHY: Student result routes must stay self-service only so learners can
  // review their own evidence without exposing another student's report.
  if (
    String(
      resultPackage?.studentId || "",
    ) === String(studentId || "")
  ) {
    return;
  }

  throw createError(
    403,
    "You do not have access to this result package.",
  );
}

async function assertManagementAccess(
  managementId,
  resultPackage,
) {
  const managementUser =
    await User.findById(
      managementId,
    )
      .select("role")
      .lean();

  if (
    !managementUser ||
    String(
      managementUser.role || "",
    ) !== "management"
  ) {
    throw createError(
      403,
      "Management access is required.",
    );
  }

  // WHY: Management is the setup/reporting authority in MVP, so result-package
  // review must follow the management role boundary directly rather than a
  // separate assignedStudents cache that can drift behind live onboarding.
  const activeStudentExists = await User.exists({
    _id: resultPackage?.studentId,
    role: "student",
    isArchived: { $ne: true },
  });

  if (!activeStudentExists) {
    throw createError(
      404,
      "Student not found.",
    );
  }
}

function resolveLatestSendStatus(
  sendLog,
) {
  const inAppStatus = String(
    sendLog?.channelStatus
      ?.inApp?.status ||
      "not_requested",
  );
  const emailStatus = String(
    sendLog?.channelStatus
      ?.email?.status ||
      "not_requested",
  );

  if (
    emailStatus ===
    "pending_retry"
  ) {
    return "email_pending_retry";
  }
  if (emailStatus === "fail") {
    return inAppStatus === "success" ?
        "partial_failure"
      : "email_failed";
  }
  if (emailStatus === "success") {
    return "email_sent";
  }
  if (inAppStatus === "success") {
    return "in_app_sent";
  }
  return "not_sent";
}

function escapeHtml(value) {
  return String(value || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function escapeHtmlWithSafeLinks(value) {
  const text = String(value || "");
  const links = questionEvidenceService.detectSafeLinks(text);
  if (links.length === 0) {
    return escapeHtml(text);
  }
  let cursor = 0;
  const output = [];
  for (const link of links) {
    output.push(escapeHtml(text.slice(cursor, link.start)));
    output.push(
      `<a href="${escapeHtml(link.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(link.text)}</a>`,
    );
    cursor = link.end;
  }
  output.push(escapeHtml(text.slice(cursor)));
  return output.join("");
}

function buildResultSourceLabel(resultPackage) {
  return String(resultPackage?.resultKind || "").trim() ===
    RESULT_KIND_PAPER_ASSESSMENT
    ? "Assessment"
    : "Mission";
}

function buildFullResultReportText({
  resultPackage,
  screenshotUrl = "",
}) {
  const meta =
    resultPackage?.meta || {};
  const score =
    meta?.score || {};
  const evidence =
    resultPackage?.evidence || {};
  const sourceLabel = buildResultSourceLabel(resultPackage);
  const lines = [
    "Focus Mission Full Result Report",
    "================================",
    "",
    `Student: ${String(meta.studentName || "").trim()}`,
    `Student ID: ${String(meta.studentId || "").trim()}`,
    `Teacher ID: ${String(meta.teacherId || "").trim()}`,
    `${sourceLabel}: ${resultMissionName(resultPackage)}`,
    `${sourceLabel} ID: ${String(meta.missionId || "").trim()}`,
    `Subject: ${String(meta.subject || "").trim()}`,
    ...(meta.unitTitle ? [`Unit: ${meta.unitTitle}`] : []),
    ...(meta.learningObjective ? [`Learning objective: ${meta.learningObjective}`] : []),
    `Task Codes: ${Array.isArray(meta.taskCodes) ? meta.taskCodes.join(", ") : ""}`,
    `Assigned Date: ${String(meta.assignedDate || "").trim()}`,
    `Start Time: ${meta.startTime ? new Date(meta.startTime).toISOString() : ""}`,
    `Submit Time: ${meta.submitTime ? new Date(meta.submitTime).toISOString() : ""}`,
    `Duration Seconds: ${Number(meta.durationSeconds || 0)}`,
    `Score: ${Number(score.correct || 0)}/${Number(score.total || 0)} (${Number(score.percent || 0)}%)`,
    `XP Awarded: ${Number(meta.xpAwarded || 0)}`,
    `Format: ${String(evidence.format || resultPackage?.missionType || "").trim()}`,
  ];

  if (screenshotUrl) {
    lines.push(
      `Evidence URL: ${String(screenshotUrl).trim()}`,
    );
  }

  const triesToComplete = Number(
    evidence?.triesToComplete ||
      evidence?.completionAttemptNumber ||
      0,
  );
  if (triesToComplete > 0) {
    lines.push(
      `Tries To Complete: ${triesToComplete}`,
    );
  }

  lines.push("", "Evidence", "--------");

  if (
    String(
      evidence?.format || "",
    ).toUpperCase() ===
    "QUESTIONS"
  ) {
    lines.push(
      `Questions Answered: ${Number(evidence.questionsAnsweredCount || 0)}`,
      `Points: ${Number(evidence.totalPointsEarned || 0)}/${Number(evidence.totalPointsPossible || 0)}`,
      "",
    );

    const questions =
      Array.isArray(
        evidence?.questions,
      ) ?
        evidence.questions
      : [];
    questions.forEach(
      (question, index) => {
        const options =
          question?.options &&
          typeof question.options ===
            "object" ?
            question.options
          : {};
        lines.push(
          `Q${index + 1}: ${String(question?.questionText || "").trim()}`,
          `A) ${String(options.A || "").trim()}`,
          `B) ${String(options.B || "").trim()}`,
          `C) ${String(options.C || "").trim()}`,
          `D) ${String(options.D || "").trim()}`,
          `Correct: ${String(question?.correctOptionLetter || "").trim()}) ${String(question?.correctAnswer || "").trim()}`,
          `Selected: ${String(question?.selectedOptionLetter || "").trim()}) ${String(question?.selectedAnswer || "").trim()}`,
          `Result: ${question?.correctness ? "Correct" : "Incorrect"}`,
          `Points: ${Number(question?.pointsEarned || 0)}/${Number(question?.maxPoints || 0)}`,
          "",
        );
      },
    );
    return lines
      .filter(
        (line) =>
          line !== undefined &&
          line !== null,
      )
      .join("\n");
  }

  if (
    String(
      evidence?.format || "",
    ).toUpperCase() ===
    "THEORY"
  ) {
    lines.push(
      `Review Status: ${String(evidence.reviewStatus || THEORY_REVIEW_PENDING).trim()}`,
      `Average Teacher Score: ${Number(evidence.averageTeacherScorePercent || 0)}%`,
      `XP Awarded: ${Number(evidence.xpAwarded || 0)}/${Number(evidence.xpMax || THEORY_XP_MAX_FALLBACK)}`,
      `Questions Answered: ${Number(evidence.questionsAnsweredCount || 0)}/${Number(evidence.totalQuestions || 0)}`,
      `Responses Meeting Minimum Words: ${Number(evidence.completedResponsesCount || 0)}/${Number(evidence.totalQuestions || 0)}`,
      "",
    );

    const questions = Array.isArray(evidence?.questions) ? evidence.questions : [];
    questions.forEach((question, index) => {
      lines.push(
        `Q${index + 1}: ${String(question?.questionText || "").trim()}`,
        `Learn First: ${String(question?.learnFirst || "").trim()}`,
        `Expected Answer: ${String(question?.expectedAnswer || "").trim()}`,
        `Minimum Words: ${Number(question?.minimumWordCount || 0)}`,
        `Student Words: ${Number(question?.studentWordCount || 0)}`,
        `Student Answer: ${String(question?.studentAnswer || "").trim()}`,
        `Minimum Met: ${question?.meetsMinimumWords ? "Yes" : "No"}`,
        `Teacher Score: ${question?.teacherScorePercent === null || question?.teacherScorePercent === undefined ? "-" : `${Number(question?.teacherScorePercent || 0)}/100`}`,
        `Teacher Feedback: ${String(question?.teacherFeedback || "").trim() || "-"}`,
        "",
      );
    });

    return lines
      .filter(
        (line) =>
          line !== undefined &&
          line !== null,
      )
      .join("\n");
  }

  if (
    String(
      evidence?.format || "",
    ).toUpperCase() ===
    "ESSAY_BUILDER"
  ) {
    lines.push(
      `Mode: ${String(evidence?.mode || "").trim()}`,
      `Word Count: ${Number(evidence?.finalWordCount || 0)}`,
      `Blank Completion: ${Number(evidence?.blankCompletionCount || 0)}/${Number(evidence?.blankTargetCount || 0)}`,
      "",
    );
    const perSentence = Array.isArray(
      evidence?.perSentence,
    ) ?
        evidence.perSentence
      : [];
    perSentence.forEach(
      (sentence, index) => {
        lines.push(
          `Sentence ${index + 1}: ${String(sentence?.role || "").trim()}`,
        );
        const bullets = Array.isArray(
          sentence?.learnFirstBullets,
        ) ?
            sentence.learnFirstBullets
          : [];
        if (bullets.length) {
          lines.push("Learn First:");
          bullets.forEach(
            (bullet) => {
              lines.push(
                `- ${String(bullet || "").trim()}`,
              );
            },
          );
        }

        const blankSelections =
          Array.isArray(
            sentence?.blankSelections,
          ) ?
            sentence.blankSelections
          : [];
        blankSelections.forEach(
          (blank, blankIndex) => {
            const options =
              blank?.options &&
              typeof blank.options ===
                "object" ?
                blank.options
              : {};
            lines.push(
              `Blank ${blankIndex + 1}${blank?.blankId ? ` (${String(blank.blankId).trim()})` : ""}:`,
              `Hint: ${String(blank?.hint || "").trim()}`,
              `A) ${String(options.A || "").trim()}`,
              `B) ${String(options.B || "").trim()}`,
              `C) ${String(options.C || "").trim()}`,
              `D) ${String(options.D || "").trim()}`,
              `Correct: ${String(blank?.correctOptionLetter || "").trim()}) ${String(blank?.correctOptionText || "").trim()}`,
              `Selected: ${String(blank?.chosenOptionLetter || "").trim()}) ${String(blank?.chosenOptionText || "").trim()}`,
              `Result: ${blank?.isCorrect ? "Correct" : "Incorrect"}`,
            );
          },
        );
        lines.push(
          `Sentence Output: ${String(sentence?.fullSentenceOutput || "").trim()}`,
          "",
        );
      },
    );

    lines.push(
      "Final Essay",
      "-----------",
      String(
        evidence?.finalEssayText || "",
      ).trim(),
      "",
    );
  }

  return lines
    .filter(
      (line) =>
        line !== undefined &&
        line !== null,
    )
    .join("\n");
}

function buildResultAttachmentName(
  resultPackage,
  extension = "txt",
) {
  const missionTitle = resultMissionName(resultPackage)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  const missionId = String(
    resultPackage?.meta?.missionId ||
      resultPackage?._id ||
      "",
  )
    .replace(/[^a-zA-Z0-9]+/g, "")
    .slice(0, 12);
  const safeTitle =
    missionTitle || "result";
  const safeId = missionId || "report";
  const normalizedExtension = String(
    extension || "txt",
  )
    .replace(/[^a-z0-9]+/gi, "")
    .toLowerCase();
  return `focus-mission-${safeTitle}-${safeId}.${normalizedExtension || "txt"}`;
}

// WHAT: Render half-term ZIP PDFs using the saved HTML report's card layout.
// WHY: A compact plain-text dump hides answer choices, feedback and chronology.
// HOW: Draw the same navy/green/amber answer states from immutable evidence,
// with measured, split-safe cards and a term/year footer on every PDF page.
function buildTermResultReportPdf({ resultPackage, markedAt, reportContext, reportEntries, reportTitle, includeEvidence = true }) {
  return new Promise((resolve, reject) => {
    const c = { navy: '#1F315D', muted: '#68789C', surface: '#F5F7FB', border: '#DCE3ED',
      green: '#217A47', greenFill: '#EAF7EE', greenBorder: '#72B98A',
      amber: '#9A4E0B', amberFill: '#FFF1DF', amberBorder: '#D58A43', accent: '#3156D3' };
    const doc = new PDFDocument({ size: 'A4', margin: 36, bufferPages: true,
      info: { Title: reportTitle || `${resultMissionName(resultPackage)} - Result Report`, Author: 'Focus Mission' } });
    const chunks = [];
    doc.on('data', chunk => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks))); doc.on('error', reject);
    const width = doc.page.width - 72, bottom = doc.page.height - 52;
    let y = 36;
    const text = value => String(value ?? '').trim();
    const uk = (value, time = false) => {
      if (!value) return 'Not recorded';
      const date = new Date(value);
      return Number.isFinite(date.getTime()) ? new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Europe/London', day: '2-digit', month: '2-digit', year: 'numeric',
        ...(time ? { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' } : {}),
      }).format(date) : text(value);
    };
    const studentName = text(reportContext.student?.name || resultPackage?.meta?.studentName) || 'Student';
    const possessive = name => /s$/i.test(name) ? `${name}'` : `${name}'s`;
    const term = `${reportContext.halfTerm.name} - ${reportContext.academicYear}`;
    const unit = reportContext.unit;
    const unitName = unit.unitNumber ? `Unit ${unit.unitNumber} - ${unit.title}` : unit.title;
    const newPage = () => { doc.addPage(); y = 36; };
    function measure(block, value = block.text) {
      doc.font(block.bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(block.size || 10.5);
      return doc.heightOfString(value || ' ', { width: width - 52, lineGap: 3 }) + (block.label ? 14 : 0) + 18;
    }
    function card(input, { border = c.border } = {}) {
      const queue = input.filter(b => text(b.text)).map(b => ({ ...b, text: text(b.text) }));
      const full = queue.reduce((sum, b) => sum + measure(b) + 6, 24);
      // WHY: Keep normal question cards intact; long answers/feedback continue
      // across pages at readable type size instead of shrinking or clipping.
      if (full <= bottom - 36 && y + full > bottom) newPage();
      while (queue.length) {
        if (bottom - y < 100) newPage();
        let available = bottom - y - 24;
        const pageBlocks = [];
        while (queue.length && available > 42) {
          const block = queue[0], height = measure(block);
          if (height + 6 <= available) {
            pageBlocks.push({ ...block, height }); queue.shift(); available -= height + 6;
          } else {
            // WHY: Binary-search the rendered prefix, including unbroken URLs,
            // so a single long paragraph cannot overflow into the footer.
            let lo = 0, hi = block.text.length;
            while (lo < hi) {
              const mid = Math.ceil((lo + hi) / 2);
              if (measure(block, block.text.slice(0, mid)) + 6 <= available) lo = mid;
              else hi = mid - 1;
            }
            const space = block.text.lastIndexOf(' ', lo);
            if (space > lo / 2) lo = space;
            if (!lo) break;
            const head = block.text.slice(0, lo), tail = block.text.slice(lo).trimStart();
            pageBlocks.push({ ...block, text: head, height: measure(block, head) });
            queue[0] = { ...block, text: tail, label: block.label ? `${block.label} (continued)` : '' };
            if (!tail) queue.shift();
            break;
          }
        }
        if (!pageBlocks.length) { newPage(); continue; }
        const height = pageBlocks.reduce((sum, b) => sum + b.height + 6, 18);
        doc.roundedRect(36, y, width, height, 13).fillAndStroke('#FFFFFF', border);
        let rowY = y + 12;
        for (const b of pageBlocks) {
          doc.roundedRect(48, rowY, width - 24, b.height, 8).fillAndStroke(b.fill || '#FFFFFF', b.border || b.fill || '#FFFFFF');
          if (b.label) doc.font('Helvetica-Bold').fontSize(8).fillColor(b.labelColor || c.muted)
            .text(b.label.toUpperCase(), 62, rowY + 8, { width: width - 52, lineBreak: false });
          doc.font(b.bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(b.size || 10.5).fillColor(b.color || c.navy)
            .text(b.text, 62, rowY + (b.label ? 22 : 8), { width: width - 52, lineGap: 3 });
          if (b.link) doc.link(48, rowY, width - 24, b.height, b.link);
          rowY += b.height + 6;
        }
        y += height + 12;
        if (queue.length) newPage();
      }
    }
    function metadata(pairs) {
      for (let index = 0; index < pairs.length; index += 3) {
        const row = pairs.slice(index, index + 3), boxWidth = (width - 16) / 3;
        doc.font('Helvetica-Bold').fontSize(9.5);
        const height = Math.max(...row.map(([, value]) => doc.heightOfString(text(value) || '-', { width: boxWidth - 20 }))) + 34;
        if (y + height > bottom) newPage();
        row.forEach(([label, value], column) => {
          const x = 36 + column * (boxWidth + 8);
          doc.roundedRect(x, y, boxWidth, height, 9).fill(c.surface);
          doc.font('Helvetica-Bold').fontSize(7.5).fillColor(c.muted).text(label.toUpperCase(), x + 10, y + 9, { width: boxWidth - 20 });
          doc.font('Helvetica-Bold').fontSize(9.5).fillColor(c.navy).text(text(value) || '-', x + 10, y + 23, { width: boxWidth - 20 });
        });
        y += height + 8;
      }
      y += 6;
    }
    const good = { fill: c.greenFill, border: c.greenBorder, labelColor: c.green };
    const wrong = { fill: c.amberFill, border: c.amberBorder, labelColor: c.amber };
    function references(refs) {
      const blocks = [];
      for (const ref of Array.isArray(refs) ? refs : []) {
        // WHY: Preserve clickable references without fetching or executing URLs.
        let url; try { url = new URL(ref.url); } catch { continue; }
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) continue;
        blocks.push({ label: 'Reference', text: `${text(ref.name) || 'Source'}\n${url.href}`, color: c.accent, fill: c.surface, link: url.href });
      }
      return blocks;
    }
    function support(feedback, learnFirst) {
      return text(feedback) ? [{ label: 'Teacher feedback', text: feedback, fill: c.surface }]
        : text(learnFirst) ? [{ label: 'Learn First', text: learnFirst, fill: c.surface }] : [];
    }
    function options(question, name) {
      const source = question.options || {};
      const values = Array.isArray(source) ? Object.fromEntries(source.map((value, i) => [String.fromCharCode(65 + i), value])) : source;
      const selected = text(question.selectedOptionLetter || question.chosenOptionLetter).toUpperCase();
      const correct = text(question.correctOptionLetter).toUpperCase();
      const selectedText = text(question.selectedAnswer || question.chosenOptionText);
      const correctText = text(question.correctAnswer || question.correctOptionText || question.expectedAnswer);
      const isCorrect = question.correctness === true || question.isCorrect === true;
      if (!Object.values(values).some(value => text(value))) {
        return [{ label: `${possessive(name)} answer${isCorrect ? ' - Correct' : ''}`, text: selectedText || 'No answer recorded.', ...(isCorrect ? good : wrong) },
          ...(!isCorrect && correctText ? [{ label: 'Correct answer', text: correctText, ...good }] : [])];
      }
      return Object.entries(values).filter(([, value]) => text(value)).map(([letter, value]) => {
        const picked = selected ? letter === selected : selectedText && text(value) === selectedText;
        const right = correct ? letter === correct : correctText && text(value) === correctText;
        return { label: `${letter}${picked ? ` - ${possessive(name.split(/\s+/)[0])} answer` : ''}${right ? ' - Correct answer' : ''}`,
          text: value, ...(right ? good : picked ? wrong : { fill: c.surface }) };
      });
    }
    const entries = reportEntries || [{ result: resultPackage, markedAt }];
    card([{ label: reportTitle ? 'Task Focus work report' : 'Student result report', text: reportTitle || resultMissionName(resultPackage), size: 22, bold: true },
      { text: `${studentName}\n${unitName}\n${term}`, color: c.muted },
      { label: 'Marked period', text: `${uk(reportContext.halfTerm.startDate)} to ${uk(reportContext.halfTerm.endDate)} inclusive (Europe/London)`, fill: c.surface },
      { label: 'Downloaded', text: `${uk(reportContext.downloadedAt)} (Europe/London)`, fill: c.surface },
      { text: reportContext.calendarRevision === 0
        ? `England default calendar: ${reportContext.academicYear === '2026-2027' ? 'teaching plans and Essex 2026/27' : reportContext.academicYear === '2027-2028' ? 'Essex 2027/28' : 'predicted dates'}`
        : `School calendar revision: ${reportContext.calendarRevision}`, size: 8.5, color: c.muted }]);
    for (const entry of entries) {
      const r = entry.result, meta = r.meta || {}, evidence = r.evidence || {};
      const name = text(meta.studentName) || studentName;
      const questions = Array.isArray(evidence.questions) ? evidence.questions : [];
      const review = evidence.teacherReview;
      const percent = r.missionType === 'THEORY' && questions.length
        ? questions.reduce((sum, q) => sum + Number(q.teacherScorePercent || 0), 0) / questions.length
        : review?.scorePercent ?? meta.score?.percent ?? 0;
      const score = Math.round(percent * 10) / 10;
      card([{ label: entry.taskCode ? `${entry.taskCode} - ${entry.activity}` : 'Marked result', text: resultMissionName(r), size: 17, bold: true },
        { text: `Score: ${review?.scoreCorrect ?? meta.score?.correct ?? 0}/${review?.scoreTotal ?? meta.score?.total ?? 0} (${score}%)     XP: ${meta.xpAwarded ?? 0}`, color: c.accent, bold: true }]);
      metadata([['Student', name], ['Subject', meta.subject], ['Task focus', entry.taskCode || (meta.taskCodes || []).join(', ')],
        ['Type', r.missionType], ['Tries', evidence.triesToComplete || evidence.completionAttemptNumber || 1], ['Assigned date', uk(meta.assignedDate)],
        ['Started', uk(meta.startTime, true)], ['Submitted on', uk(meta.submitTime, true)], ['Marked on', uk(entry.markedAt, true)],
        ['Duration', `${Math.floor((meta.durationSeconds || 0) / 60)} min ${(meta.durationSeconds || 0) % 60} sec`], ['Half-term', reportContext.halfTerm.name], ['Academic year', reportContext.academicYear]]);
      card([{ label: 'Audit record', text: `Submitted on: ${uk(meta.submitTime)}\nMarked on: ${uk(entry.markedAt)}\nResult: ${r._id}`, size: 8.5, color: c.muted }]);
      if (!includeEvidence) continue;
      for (const [index, q] of questions.entries()) {
        const written = r.missionType === 'THEORY' || ['THEORY', 'FILL_GAP'].includes(q.itemType);
        const blocks = [{ label: `Question ${index + 1}${q.teacherScorePercent != null ? ` - ${q.teacherScorePercent}%` : ''}`, text: q.questionText || 'Question', bold: true, size: 11.5 }];
        if (written) blocks.push({ label: `${possessive(name)} answer`, text: text(q.studentAnswer) || 'No answer recorded.', fill: c.surface },
          ...(text(q.expectedAnswer) ? [{ label: 'Correct answer', text: q.expectedAnswer, ...good }] : []), ...support(q.teacherFeedback, q.learnFirst));
        else blocks.push(...options(q, name));
        blocks.push(...references(q.references), ...references((evidence.questionReferences || []).filter(ref => ref.questionIndex === index)));
        for (const file of (evidence.questionEvidenceFiles || []).filter(f => f.questionIndex === index)) {
          blocks.push({ label: 'Uploaded evidence', text: `${file.originalFileName || 'Document'}\nOriginal file retained in this activity folder.`, fill: c.surface });
        }
        card(blocks);
      }
      for (const [index, sentence] of (evidence.perSentence || []).entries()) {
        card([{ label: `Sentence ${index + 1} - ${sentence.role || 'Detail'}`, text: sentence.fullSentenceOutput || 'No sentence recorded.', bold: true },
          ...(sentence.blankSelections || []).flatMap(blank => options(blank, name)),
          ...support(sentence.teacherFeedback, (sentence.learnFirstBullets || []).join('\n'))]);
      }
      if (text(evidence.finalEssayText)) card([{ label: `${possessive(name)} answer - Final essay`, text: evidence.finalEssayText, fill: c.surface },
        ...support(review?.teacherFeedback, evidence.learnFirst || evidence.essayLearnFirst),
        ...references(evidence.references), ...references((evidence.questionReferences || []).filter(ref => ref.questionIndex === 0))]);
      else if (text(review?.teacherFeedback)) card(support(review.teacherFeedback, ''));
      if (evidence.legacySelectionUnavailable || evidence.legacyBackfill) card([{ text: 'Original answer selections may not have been saved in this older record. Saved marks are retained.', color: c.muted }]);
    }
    const pages = doc.bufferedPageRange();
    for (let page = pages.start; page < pages.start + pages.count; page++) {
      doc.switchToPage(page);
      // WHY: Footers live below the content margin; temporarily reserve that
      // area explicitly so PDFKit does not create a blank continuation page.
      const marginBottom = doc.page.margins.bottom;
      doc.page.margins.bottom = 0;
      doc.font('Helvetica').fontSize(8).fillColor(c.muted).text(`${studentName} | ${term} | Page ${page + 1} of ${pages.count}`, 36, doc.page.height - 32,
        { width, lineBreak: false });
      doc.page.margins.bottom = marginBottom;
    }
    doc.end();
  });
}

function buildResultReportPdfBuffer({
  resultPackage,
  markedAt = null,
  screenshotUrl = "",
  reportContext = null,
  reportEntries,
  reportTitle,
  includeEvidence,
}) {
  // WHY: Only half-term ZIPs opt into the HTML-matched layout; existing email
  // and single-report downloads retain their current contract and renderer.
  if (reportContext) return buildTermResultReportPdf({ resultPackage, markedAt, reportContext, reportEntries, reportTitle, includeEvidence });
  return new Promise(
    (resolve, reject) => {
      // WHY: Keep submitted and marked days distinct and readable in UK time,
      // irrespective of the server timezone. Archive supplies final marking day.
      const ukDate = value => {
        if (!value) return '';
        const date = new Date(value);
        // WHY: Legacy metadata may contain a free-text assigned date. Preserve
        // that text rather than failing the entire evidence download.
        return Number.isFinite(date.getTime()) ? new Intl.DateTimeFormat('en-GB', {
          timeZone: 'Europe/London', day: '2-digit', month: '2-digit', year: 'numeric',
        }).format(date) : String(value);
      };
      const doc = new PDFDocument({
        size: "A4",
        margins: {
          top: 40,
          bottom: 40,
          left: 40,
          right: 40,
        },
      });
      const chunks = [];
      doc.on("data", (chunk) => {
        chunks.push(chunk);
      });
      doc.on("error", reject);
      doc.on("end", () => {
        resolve(Buffer.concat(chunks));
      });

      const meta =
        resultPackage?.meta ||
        {};
      const score =
        meta?.score || {};
      const evidence =
        resultPackage?.evidence ||
        {};
      const sourceLabel = buildResultSourceLabel(resultPackage);
      const colors = {
        brand: "#2563eb",
        heading: "#1d4ed8",
        text: "#111827",
        muted: "#6b7280",
        line: "#dbeafe",
        good: "#16a34a",
        bad: "#dc2626",
        warn: "#d97706",
        info: "#0ea5e9",
      };
      const contentWidth =
        doc.page.width -
        doc.page.margins.left -
        doc.page.margins.right;
      const pageBottom =
        () =>
          doc.page.height -
          doc.page.margins.bottom;

      const drawPageStripe = () => {
        doc.save();
        doc
          .rect(
            0,
            0,
            doc.page.width,
            12,
          )
          .fill(colors.brand);
        doc.restore();
      };

      const ensureSpace = (
        requiredHeight = 24,
      ) => {
        if (
          doc.y + requiredHeight >
          pageBottom()
        ) {
          doc.addPage();
        }
      };

      const sectionTitle = (
        title,
      ) => {
        ensureSpace(34);
        doc.moveDown(0.2);
        doc
          .font("Helvetica-Bold")
          .fontSize(14)
          .fillColor(colors.heading)
          .text(
            String(title || ""),
          );
        doc
          .moveTo(
            doc.page.margins.left,
            doc.y + 2,
          )
          .lineTo(
            doc.page.width -
              doc.page.margins.right,
            doc.y + 2,
          )
          .strokeColor(colors.line)
          .lineWidth(1)
          .stroke();
        doc.moveDown(0.5);
      };

      const keyValue = (
        label,
        value,
      ) => {
        ensureSpace(18);
        const normalizedValue = String(
          value ?? "",
        ).trim() || "-";
        const rowStartY = doc.y;
        const labelX =
          doc.page.margins.left;
        const labelWidth = 132;
        const valueX =
          labelX + labelWidth + 8;
        doc
          .font("Helvetica-Bold")
          .fontSize(10)
          .fillColor(colors.heading)
          .text(`${String(label || "").trim()}:`, labelX, rowStartY, {
            width: labelWidth,
          });
        const labelBottomY = doc.y;
        doc
          .font("Helvetica")
          .fontSize(10)
          .fillColor(colors.text)
          .text(normalizedValue, valueX, rowStartY, {
            width:
              contentWidth -
              labelWidth -
              8,
          });
        // WHY: Force row cursor to the lower of label/value blocks so long or
        // empty values never overlap the next metadata row.
        doc.y = Math.max(
          labelBottomY,
          doc.y,
        );
      };

      const writeLine = ({
        text = "",
        color = colors.text,
        size = 10,
        bold = false,
        indent = 0,
      }) => {
        ensureSpace(16);
        doc
          .font(
            bold ?
              "Helvetica-Bold"
            : "Helvetica",
          )
          .fontSize(size)
          .fillColor(color)
          .text(
            String(text || ""),
            doc.page.margins.left +
              indent,
            doc.y,
            {
              width:
                contentWidth -
                indent,
            },
          );
      };

      const writeResultPill = (
        label,
        isGood,
      ) => {
        ensureSpace(20);
        const text = String(
          label || "",
        ).trim();
        const x =
          doc.page.margins.left;
        const y = doc.y;
        const width =
          Math.min(
            contentWidth,
            doc.widthOfString(
              text,
              {
                font:
                  "Helvetica-Bold",
                size: 9,
              },
            ) + 16,
          );
        const height = 16;
        doc.save();
        doc
          .roundedRect(
            x,
            y,
            width,
            height,
            8,
          )
          .fill(
            isGood ?
              "#dcfce7"
            : "#fee2e2",
          );
        doc.restore();
        doc
          .font("Helvetica-Bold")
          .fontSize(9)
          .fillColor(
            isGood ?
              colors.good
            : colors.bad,
          )
          .text(
            text,
            x + 8,
            y + 4,
            {
              width: width - 12,
            },
          );
        doc.y = y + height + 4;
      };

      const evidenceFilesByQuestion = new Map();
      for (const file of Array.isArray(evidence.questionEvidenceFiles)
        ? evidence.questionEvidenceFiles
        : []) {
        const questionIndex = Number(file?.questionIndex);
        if (!Number.isInteger(questionIndex)) continue;
        const files = evidenceFilesByQuestion.get(questionIndex) || [];
        files.push(file);
        evidenceFilesByQuestion.set(questionIndex, files);
      }
      const extractedEvidenceText = (file) => {
        const content = file?.extractedContent || {};
        const lines = [];
        const addBlock = (block) => {
          if (block?.text) lines.push(String(block.text));
          for (const item of block?.items || []) lines.push(`- ${item}`);
          for (const row of block?.rows || []) lines.push(row.join(" | "));
        };
        for (const block of content.blocks || []) addBlock(block);
        for (const page of content.pages || []) {
          lines.push(`Page ${page.pageNumber}`);
          for (const block of page.blocks || []) addBlock(block);
        }
        for (const slide of content.slides || []) {
          lines.push(`Slide ${slide.slideNumber}: ${slide.title || ""}`);
          for (const block of slide.blocks || []) addBlock(block);
        }
        for (const sheet of content.sheets || []) {
          lines.push(`Sheet: ${sheet.name || ""}`);
          for (const row of (sheet.rows || []).slice(0, 30)) {
            lines.push((row.cells || []).map((cell) =>
              cell && typeof cell === "object"
                ? cell.hyperlink
                  ? `${cell.displayedValue || cell.text || ""} (${cell.hyperlink})`
                  : cell.formula
                    ? `${cell.displayedValue || cell.text || ""} (=${cell.formula})`
                    : cell.displayedValue || cell.text || ""
                : String(cell ?? ""),
            ).join(" | "));
          }
        }
        return lines.join("\n").slice(0, 6000);
      };
      const writeQuestionEvidence = (questionIndex) => {
        for (const file of evidenceFilesByQuestion.get(questionIndex) || []) {
          writeLine({
            text: `Uploaded evidence: ${String(file.originalFileName || "Document")} (${String(file.detectedType || "file").toUpperCase()})`,
            color: colors.heading,
            bold: true,
            indent: 10,
          });
          writeLine({
            text: `Uploaded: ${String(file.uploadedAt || "-")} | SHA-256: ${String(file.fileHash || "-")}`,
            color: colors.muted,
            indent: 10,
          });
          writeLine({
            text: extractedEvidenceText(file) ||
              String(file.extractionError || "Preview unavailable; original retained."),
            color: colors.text,
            indent: 10,
          });
        }
      };

      doc.on("pageAdded", () => {
        drawPageStripe();
        // WHY: New pages keep the same branded top stripe and spacing so
        // multi-page evidence remains visually consistent and readable.
        doc.y =
          doc.page.margins.top + 8;
      });

      drawPageStripe();
      doc.save();
      doc
        .roundedRect(
          doc.page.margins.left,
          26,
          contentWidth,
          72,
          12,
        )
        .fill(colors.brand);
      doc.restore();
      doc
        .font("Helvetica-Bold")
        .fontSize(18)
        .fillColor("#ffffff")
        .text(
          "Focus Mission Full Result Report",
          doc.page.margins.left + 14,
          44,
          { width: contentWidth - 28 },
        );
      doc
        .font("Helvetica")
        .fontSize(10)
        .fillColor("#dbeafe")
        .text(
          `Generated: ${ukDate(new Date())} (Europe/London)`,
          doc.page.margins.left + 14,
          70,
          { width: contentWidth - 28 },
        );
      doc.y = 110;

      sectionTitle("Meta");
      keyValue(
        "Student",
        String(
          meta.studentName || "",
        ).trim(),
      );
      keyValue(
        "Student ID",
        String(
          meta.studentId || "",
        ).trim(),
      );
      keyValue(
        "Teacher ID",
        String(
          meta.teacherId || "",
        ).trim(),
      );
      keyValue(
        sourceLabel,
        resultMissionName(resultPackage),
      );
      keyValue(
        `${sourceLabel} ID`,
        String(
          meta.missionId || "",
        ).trim(),
      );
      keyValue(
        "Subject",
        String(
          meta.subject || "",
        ).trim(),
      );
      keyValue(
        "Task Codes",
        Array.isArray(
          meta.taskCodes,
        ) ?
          meta.taskCodes.join(", ")
        : "",
      );
      keyValue(
        "Assigned Date",
        ukDate(meta.assignedDate),
      );
      keyValue(
        "Start Time",
        meta.startTime ? new Intl.DateTimeFormat('en-GB', {
          timeZone: 'Europe/London', day: '2-digit', month: '2-digit', year: 'numeric',
          hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
        }).format(new Date(meta.startTime)) + ' (Europe/London)' : "",
      );
      keyValue("Submitted on (UK)", ukDate(meta.submitTime));
      if (markedAt) keyValue("Marked on (UK)", ukDate(markedAt));
      keyValue(
        "Duration (seconds)",
        Number(
          meta.durationSeconds || 0,
        ),
      );
      keyValue(
        "Score",
        `${Number(score.correct || 0)}/${Number(score.total || 0)} (${Number(score.percent || 0)}%)`,
      );
      keyValue(
        "XP Awarded",
        Number(meta.xpAwarded || 0),
      );
      keyValue(
        "Format",
        String(
          evidence.format ||
            resultPackage
              ?.missionType ||
            "",
        ).trim(),
      );
      // WHY: A marked Essay/manual result must carry the teacher's actual
      // review in its portable evidence PDF, not just the original auto score.
      if (evidence.teacherReviewStatus === "scored" && evidence.teacherReview) {
        const review = evidence.teacherReview;
        keyValue("Teacher Mark", `${review.scoreCorrect ?? "-"}/${review.scoreTotal} (${review.scorePercent}%)`);
        keyValue("Teacher Feedback", String(review.teacherFeedback || "").trim() || "-");
        if (!markedAt) keyValue("Marked on (UK)", ukDate(review.scoredAt));
      }
      if (screenshotUrl) {
        keyValue(
          "Evidence URL",
          String(screenshotUrl).trim(),
        );
      }

      sectionTitle("Evidence");

      if (
        String(
          evidence?.format || "",
        ).toUpperCase() ===
        "QUESTIONS"
      ) {
        keyValue(
          "Questions Answered",
          Number(
            evidence.questionsAnsweredCount ||
              0,
          ),
        );
        keyValue(
          "Points",
          `${Number(evidence.totalPointsEarned || 0)}/${Number(evidence.totalPointsPossible || 0)}`,
        );
        doc.moveDown(0.4);

        const questions =
          Array.isArray(
            evidence?.questions,
          ) ?
            evidence.questions
          : [];
        questions.forEach(
          (
            question,
            index,
          ) => {
            const options =
              question?.options &&
              typeof question.options ===
                "object" ?
                question.options
              : {};
            writeLine({
              text: `Q${index + 1}: ${String(question?.questionText || "").trim()}`,
              size: 11,
              bold: true,
              color: colors.heading,
            });
            writeLine({
              text: `A) ${String(options.A || "").trim()}`,
              color: colors.muted,
              indent: 10,
            });
            writeLine({
              text: `B) ${String(options.B || "").trim()}`,
              color: colors.muted,
              indent: 10,
            });
            writeLine({
              text: `C) ${String(options.C || "").trim()}`,
              color: colors.muted,
              indent: 10,
            });
            writeLine({
              text: `D) ${String(options.D || "").trim()}`,
              color: colors.muted,
              indent: 10,
            });
            writeLine({
              text: `Correct: ${String(question?.correctOptionLetter || "").trim()}) ${String(question?.correctAnswer || "").trim()}`,
              color: colors.good,
              bold: true,
              indent: 10,
            });
            writeLine({
              text: `Selected: ${String(question?.selectedOptionLetter || "").trim()}) ${String(question?.selectedAnswer || "").trim()}`,
              color:
                question?.correctness ?
                  colors.info
                : colors.warn,
              bold: true,
              indent: 10,
            });
            writeResultPill(
              `Result: ${question?.correctness ? "Correct" : "Incorrect"}`,
              question?.correctness ===
                true,
            );
            writeLine({
              text: `Points: ${Number(question?.pointsEarned || 0)}/${Number(question?.maxPoints || 0)}`,
              color: colors.text,
              indent: 10,
            });
            writeQuestionEvidence(index);
            doc.moveDown(0.5);
          },
        );
      } else if (
        String(
          evidence?.format || "",
        ).toUpperCase() ===
        "THEORY"
      ) {
        keyValue(
          "Review Status",
          String(
            evidence.reviewStatus || THEORY_REVIEW_PENDING,
          ).trim(),
        );
        keyValue(
          "Average Teacher Score",
          `${Number(evidence.averageTeacherScorePercent || 0)}%`,
        );
        keyValue(
          "XP Awarded",
          `${Number(evidence.xpAwarded || 0)}/${Number(evidence.xpMax || THEORY_XP_MAX_FALLBACK)}`,
        );
        keyValue(
          "Questions Answered",
          `${Number(evidence.questionsAnsweredCount || 0)}/${Number(evidence.totalQuestions || 0)}`,
        );
        keyValue(
          "Responses Meeting Minimum Words",
          `${Number(evidence.completedResponsesCount || 0)}/${Number(evidence.totalQuestions || 0)}`,
        );
        doc.moveDown(0.4);

        const questions = Array.isArray(evidence?.questions)
          ? evidence.questions
          : [];
        questions.forEach((question, index) => {
          writeLine({
            text: `Q${index + 1}: ${String(question?.questionText || "").trim()}`,
            size: 11,
            bold: true,
            color: colors.heading,
          });
          writeLine({
            text: `Learn First: ${String(question?.learnFirst || "").trim()}`,
            color: colors.text,
            indent: 10,
          });
          writeLine({
            text: `Expected Answer: ${String(question?.expectedAnswer || "").trim()}`,
            color: colors.good,
            bold: true,
            indent: 10,
          });
          writeLine({
            text: `Minimum Words: ${Number(question?.minimumWordCount || 0)}`,
            color: colors.muted,
            indent: 10,
          });
          writeLine({
            text: `Student Words: ${Number(question?.studentWordCount || 0)}`,
            color: colors.info,
            indent: 10,
          });
          writeLine({
            text: `Student Answer: ${String(question?.studentAnswer || "").trim()}`,
            color: colors.text,
            indent: 10,
          });
          writeLine({
            text: `Teacher Score: ${question?.teacherScorePercent === null || question?.teacherScorePercent === undefined ? "-" : `${Number(question?.teacherScorePercent || 0)}/100`}`,
            color: colors.info,
            bold: true,
            indent: 10,
          });
          writeLine({
            text: `Teacher Feedback: ${String(question?.teacherFeedback || "").trim() || "-"}`,
            color: colors.text,
            indent: 10,
          });
          writeResultPill(
            `Minimum Met: ${question?.meetsMinimumWords ? "Yes" : "No"}`,
            question?.meetsMinimumWords === true,
          );
          writeQuestionEvidence(index);
          doc.moveDown(0.5);
        });
      } else if (
        String(
          evidence?.format || "",
        ).toUpperCase() ===
        "ESSAY_BUILDER"
      ) {
        keyValue(
          "Mode",
          String(
            evidence?.mode || "",
          ).trim(),
        );
        keyValue(
          "Word Count",
          Number(
            evidence?.finalWordCount ||
              0,
          ),
        );
        keyValue(
          "Blank Completion",
          `${Number(evidence?.blankCompletionCount || 0)}/${Number(evidence?.blankTargetCount || 0)}`,
        );
        doc.moveDown(0.4);

        const sentences =
          Array.isArray(
            evidence?.perSentence,
          ) ?
            evidence.perSentence
          : [];
        sentences.forEach(
          (
            sentence,
            sentenceIndex,
          ) => {
            doc
              .fontSize(11)
              .fillColor("#0f172a")
              .text(
                `Sentence ${sentenceIndex + 1} (${String(sentence?.role || "").trim()})`,
              );
            const bullets =
              Array.isArray(
              sentence?.learnFirstBullets,
              ) ?
                sentence.learnFirstBullets
              : [];
            if (bullets.length) {
              writeLine({
                text: "Learn First:",
                bold: true,
                color: colors.warn,
                indent: 10,
              });
              bullets.forEach(
                (bullet) => {
                  writeLine({
                    text: `- ${String(bullet || "").trim()}`,
                    color: colors.text,
                    indent: 18,
                  });
                },
              );
            }

            const blanks =
              Array.isArray(
                sentence?.blankSelections,
              ) ?
                sentence.blankSelections
              : [];
            blanks.forEach(
              (
                blank,
                blankIndex,
              ) => {
                const options =
                blank?.options &&
                  typeof blank.options ===
                    "object" ?
                    blank.options
                  : {};
                writeLine({
                  text: `Blank ${blankIndex + 1}${blank?.blankId ? ` (${String(blank.blankId).trim()})` : ""}:`,
                  bold: true,
                  color: colors.info,
                  indent: 10,
                });
                writeLine({
                  text: `Hint: ${String(blank?.hint || "").trim()}`,
                  color: colors.muted,
                  indent: 18,
                });
                writeLine({
                  text: `A) ${String(options.A || "").trim()}`,
                  color: colors.muted,
                  indent: 18,
                });
                writeLine({
                  text: `B) ${String(options.B || "").trim()}`,
                  color: colors.muted,
                  indent: 18,
                });
                writeLine({
                  text: `C) ${String(options.C || "").trim()}`,
                  color: colors.muted,
                  indent: 18,
                });
                writeLine({
                  text: `D) ${String(options.D || "").trim()}`,
                  color: colors.muted,
                  indent: 18,
                });
                writeLine({
                  text: `Correct: ${String(blank?.correctOptionLetter || "").trim()}) ${String(blank?.correctOptionText || "").trim()}`,
                  color: colors.good,
                  bold: true,
                  indent: 18,
                });
                writeLine({
                  text: `Selected: ${String(blank?.chosenOptionLetter || "").trim()}) ${String(blank?.chosenOptionText || "").trim()}`,
                  color:
                    blank?.isCorrect ?
                      colors.info
                    : colors.warn,
                  bold: true,
                  indent: 18,
                });
                writeResultPill(
                  `Result: ${blank?.isCorrect ? "Correct" : "Incorrect"}`,
                  blank?.isCorrect ===
                    true,
                );
              },
            );
            writeLine({
              text: `Sentence Output: ${String(sentence?.fullSentenceOutput || "").trim()}`,
              color: colors.text,
              bold: true,
              indent: 10,
            });
            doc.moveDown(0.5);
          },
        );

        sectionTitle("Final Essay");
        writeLine({
          text: String(
            evidence?.finalEssayText ||
              "",
          ).trim(),
          color: colors.text,
        });
      }

      // WHY: PDF attachment gives teachers a shareable full-page artifact that
      // mirrors result-report evidence beyond short email summary text.
      doc.end();
    },
  );
}

async function sendResultEmail({
  recipients,
  resultPackage,
  screenshotUrl = "",
}) {
  const subject = `Focus Mission Result: ${resultMissionName(resultPackage)}`;
  const fullReportText =
    buildFullResultReportText({
      resultPackage,
      screenshotUrl,
    });
  const htmlContent = `<div style="font-family: Arial, Helvetica, sans-serif; white-space: pre-wrap;">${escapeHtmlWithSafeLinks(fullReportText)}</div>`;
  const attachmentName =
    buildResultAttachmentName(
      resultPackage,
      "pdf",
    );
  const attachmentContent =
    (
      await buildResultReportPdfBuffer(
        {
          resultPackage,
          screenshotUrl,
        },
      )
    ).toString("base64");

  const brevoApiKey = String(
    process.env.BREVO_API_KEY || "",
  ).trim();
  if (brevoApiKey) {
    const brevoSenderEmail = normalizeEmail(
      process.env.BREVO_SENDER_EMAIL,
    );
    const brevoSenderName = String(
      process.env.BREVO_SENDER_NAME ||
        "Focus Mission",
    ).trim();
    if (!isValidEmail(brevoSenderEmail)) {
      throw createError(
        503,
        "BREVO_SENDER_EMAIL is missing or invalid.",
      );
    }

    const brevoResponse = await fetch(
      "https://api.brevo.com/v3/smtp/email",
      {
        method: "POST",
        headers: {
          "Content-Type":
            "application/json",
          accept: "application/json",
          "api-key": brevoApiKey,
        },
        body: JSON.stringify({
          sender: {
            email:
              brevoSenderEmail,
            name: brevoSenderName,
          },
          to: recipients.map(
            (email) => ({
              email,
            }),
          ),
          subject,
          textContent: fullReportText,
          htmlContent,
          attachment: [
            {
              name: attachmentName,
              content:
                attachmentContent,
            },
          ],
          params: {
            resultPackageId: String(
              resultPackage._id,
            ),
            screenshotUrl: String(
              screenshotUrl || "",
            ).trim(),
          },
        }),
      },
    );
    if (!brevoResponse.ok) {
      const text =
        await brevoResponse.text();
      throw createError(
        502,
        `Brevo returned ${brevoResponse.status}: ${text || "empty response"}`,
      );
    }
    return;
  }

  const webhookUrl = String(
    process.env.RESULT_EMAIL_WEBHOOK_URL ||
      "",
  ).trim();
  if (!webhookUrl) {
    throw createError(
      503,
      "Email provider is not configured.",
    );
  }

  // WHY: Keep webhook fallback for existing environments while supporting
  // direct Brevo transport when BREVO_API_KEY is configured.
  const response = await fetch(
    webhookUrl,
    {
      method: "POST",
      headers: {
        "Content-Type":
          "application/json",
      },
      body: JSON.stringify({
        to: recipients,
        subject,
        body: fullReportText,
        resultPackageId: String(
          resultPackage._id,
        ),
      }),
    },
  );
  if (!response.ok) {
    const text = await response.text();
    throw createError(
      502,
      `Email provider returned ${response.status}: ${text || "empty response"}`,
    );
  }
}

function calculateNextRetryAt(
  retryCount,
) {
  const minutes = Math.min(
    30,
    Math.max(
      2,
      2 * (retryCount + 1),
    ),
  );
  return new Date(
    Date.now() +
      minutes * 60 * 1000,
  );
}

async function createResultPackageForCompletion({
  student,
  mission,
  sessionLog,
  scoreCorrect,
  scoreTotal,
  scorePercent,
  xpAwarded,
  startTime,
  submitTime,
  resultEvidence,
  session = null,
}) {
  if (!mission) {
    return null;
  }

  const missionType =
    mission.draftFormat === "ESSAY_BUILDER" ?
      "ESSAY_BUILDER"
    : mission.draftFormat === "THEORY" ?
      "THEORY"
    : "QUESTIONS";
  const parsedStartTime =
    startTime ?
      new Date(startTime)
    : null;
  const safeStartTime =
    parsedStartTime &&
    !Number.isNaN(
      parsedStartTime.getTime(),
    ) ?
      parsedStartTime
    : null;
  const safeSubmitTime =
    submitTime &&
    !Number.isNaN(
      new Date(submitTime).getTime(),
    ) ?
      new Date(submitTime)
    : new Date();
  const durationSeconds =
    safeStartTime ?
      Math.max(
        0,
        Math.round(
          (safeSubmitTime.getTime() -
            safeStartTime.getTime()) /
            1000,
        ),
      )
    : 0;
  const previousAttemptCount =
    await ResultPackage.countDocuments({
      missionId: mission._id,
      studentId: mission.studentId,
    }).session(session);
  const completionAttemptNumber =
    Math.max(
      Number(mission.assignmentAttempt || 1),
      Number(
        previousAttemptCount || 0,
      ) + 1,
    );
  const questionEvidenceFiles =
    await questionEvidenceService.draftQuestionEvidenceForMission({
      studentId: mission.studentId,
      missionId: mission._id,
    });
  const submittedQuestionEvidenceSnapshot = questionEvidenceFiles.map(
    (file) => ({
      ...file,
      // WHY: The ResultPackage snapshot is created at the submission boundary.
      // Its immutable copy must describe submitted evidence even though the
      // mutable metadata rows are linked immediately after package creation.
      status: "submitted",
    }),
  );
  const evidence = missionType === "ESSAY_BUILDER"
    ? buildEssayEvidence({
        draftJson:
          mission.draftJson || {},
        essayBuilderEvidence:
          resultEvidence
            ?.essayBuilder ||
          {},
      })
    : missionType === "THEORY"
    ? buildTheoryEvidence({
        missionQuestions:
          mission.questions || [],
        theoryResponses:
          resultEvidence
            ?.theoryResponses ||
          [],
        xpMax: resolveMissionXpMax(mission),
      })
    : buildQuestionEvidence({
        missionQuestions:
          mission.questions || [],
        questionResponses:
          resultEvidence
            ?.questionResponses ||
          [],
      });
  const evidenceWithAttempt =
    {
      ...evidence,
      completionAttemptNumber,
      triesToComplete:
        completionAttemptNumber,
      questionEvidenceFiles: submittedQuestionEvidenceSnapshot,
    };

  const [resultPackage] =
    await ResultPackage.create(
      [{
        studentId: mission.studentId,
        teacherId:
          mission.createdBy || null,
        resultKind: RESULT_KIND_MISSION,
        missionId: mission._id,
        sessionLogId:
          sessionLog._id,
        subjectId:
          mission.subjectId &&
          typeof mission.subjectId ===
            "object" ?
            mission.subjectId._id
          : mission.subjectId,
        missionType,
        meta: {
          ...await missionCurriculum(mission),
          studentName: String(
            student?.name || "",
          ).trim(),
          studentId: String(
            student?._id || "",
          ),
          teacherId: String(
            mission.createdBy || "",
          ),
          missionId: String(
            mission._id || "",
          ),
          missionTitle: String(
            mission.title || "",
          ).trim(),
          subject: String(
            mission?.subjectId?.name ||
              "",
          ).trim(),
          taskCodes: Array.isArray(
            mission.taskCodes,
          ) ?
            mission.taskCodes
          : [],
          assignedDate: String(
            mission.availableOnDate || "",
          ).trim(),
          startTime:
            safeStartTime,
          submitTime:
            safeSubmitTime,
          durationSeconds,
          score: {
            correct:
              Number(
                scoreCorrect || 0,
              ),
            total: Number(
              scoreTotal || 0,
            ),
            percent:
              Number(
                scorePercent || 0,
              ),
          },
          xpAwarded: Number(
            xpAwarded || 0,
          ),
        },
        evidence:
          evidenceWithAttempt,
        latestSendStatus:
          "not_sent",
      }],
      { session },
    );

  // WHY: Mission summary cards need one quick lookup id for the latest result.
  await Mission.findByIdAndUpdate(
    mission._id,
    {
      latestResultPackageId:
        resultPackage._id,
    },
    { session },
  );

  if (!session) {
    try {
      await questionEvidenceService.finalizeMissionEvidence({
        studentId: mission.studentId,
        missionId: mission._id,
        resultPackageId: resultPackage._id,
      });
    } catch (error) {
      // WHY: The ResultPackage already contains immutable evidence ids. A
      // secondary metadata-link failure is logged for repair instead of falsely
      // telling the learner that their completed submission failed.
      console.error("[question-evidence] finalize_failed", {
        missionId: String(mission._id || ""),
        resultPackageId: String(resultPackage._id || ""),
        message: String(error?.message || error),
      });
    }
  }

  return resultPackage;
}

async function ensureResultPackageForMission({
  teacherId,
  missionId,
}) {
  const mission = await Mission.findById(
    missionId,
  )
    .populate("subjectId", "name")
    .lean();
  if (!mission) {
    throw createError(
      404,
      "Mission not found.",
    );
  }
  if (
    String(
      mission.createdBy || "",
    ) !== String(teacherId || "")
  ) {
    throw createError(
      403,
      "You do not have access to this mission.",
    );
  }

  const linkedResultPackageId = String(
    mission.latestResultPackageId ||
      "",
  ).trim();
  if (linkedResultPackageId) {
    const linked =
      await ResultPackage.findById(
        linkedResultPackageId,
      )
        .select("_id")
        .lean();
    if (linked) {
      return {
        resultPackageId: String(
          linked._id,
        ),
        created: false,
      };
    }
  }

  // WHY: Older missions may have a saved result package that was never linked
  // on the mission document, so we recover it before creating anything new.
  const existing =
    await ResultPackage.findOne({
      missionId: mission._id,
      studentId: mission.studentId,
    })
      .sort({ createdAt: -1 })
      .select("_id")
      .lean();
  if (existing) {
    await Mission.findByIdAndUpdate(
      mission._id,
      {
        latestResultPackageId:
          existing._id,
      },
    );
    return {
      resultPackageId: String(
        existing._id,
      ),
      created: false,
    };
  }

  const scoreSnapshot =
    resolveMissionScoreSnapshot(
      mission,
    );
  const xpAwarded = Math.max(
    0,
    Number(
      mission.latestXpEarned || 0,
    ),
  );
  if (
    scoreSnapshot.scoreTotal <= 0 &&
    xpAwarded <= 0
  ) {
    return {
      resultPackageId: "",
      created: false,
      reason:
        "mission_not_completed",
    };
  }

  const student = await User.findById(
    mission.studentId,
  )
    .select("name")
    .lean();
  const sessionLog =
    await SessionLog.findOne({
      missionId: mission._id,
      studentId: mission.studentId,
    })
      .sort({ createdAt: -1 })
      .lean();
  const submitTime =
    sessionLog?.createdAt ?
      new Date(
        sessionLog.createdAt,
      )
    : mission.updatedAt ?
      new Date(mission.updatedAt)
    : mission.createdAt ?
      new Date(mission.createdAt)
    : new Date();
  const missionType =
    mission.draftFormat === "ESSAY_BUILDER" ?
      "ESSAY_BUILDER"
    : mission.draftFormat === "THEORY" ?
      "THEORY"
    : "QUESTIONS";
  const previousAttemptCount =
    await ResultPackage.countDocuments({
      missionId: mission._id,
      studentId: mission.studentId,
    });
  const completionAttemptNumber =
    Math.max(
      1,
      Number(
        previousAttemptCount || 0,
      ) + 1,
    );
  const evidence = missionType === "ESSAY_BUILDER"
    ? buildLegacyEssayEvidence({
        draftJson:
          mission.draftJson || {},
      })
    : missionType === "THEORY"
    ? buildLegacyTheoryEvidence({
        missionQuestions:
          mission.questions || [],
        scoreTotal:
          scoreSnapshot.scoreTotal,
        scorePercent:
          scoreSnapshot.scorePercent,
        xpAwarded,
        xpMax: resolveMissionXpMax(mission),
      })
    : buildLegacyQuestionEvidence({
        missionQuestions:
          mission.questions || [],
        scoreCorrect:
          scoreSnapshot.scoreCorrect,
        scoreTotal:
          scoreSnapshot.scoreTotal,
      });
  const evidenceWithAttempt = {
    ...evidence,
    completionAttemptNumber,
    triesToComplete:
      completionAttemptNumber,
  };

  const resultPackage =
    await ResultPackage.create({
      studentId: mission.studentId,
      teacherId:
        mission.createdBy || null,
      resultKind: RESULT_KIND_MISSION,
      missionId: mission._id,
      sessionLogId:
        sessionLog?._id || null,
      subjectId:
        mission.subjectId &&
        typeof mission.subjectId ===
          "object" ?
          mission.subjectId._id
        : mission.subjectId,
      missionType,
      meta: {
        ...await missionCurriculum(mission),
        studentName: String(
          student?.name || "",
        ).trim(),
        studentId: String(
          mission.studentId || "",
        ),
        teacherId: String(
          mission.createdBy || "",
        ),
        missionId: String(
          mission._id || "",
        ),
        missionTitle: String(
          mission.title || "",
        ).trim(),
        subject: String(
          mission?.subjectId?.name ||
            "",
        ).trim(),
        taskCodes: Array.isArray(
          mission.taskCodes,
        ) ?
          mission.taskCodes
        : [],
        assignedDate: String(
          mission.availableOnDate || "",
        ).trim(),
        startTime: null,
        submitTime,
        durationSeconds: 0,
        score: {
          correct:
            scoreSnapshot.scoreCorrect,
          total:
            scoreSnapshot.scoreTotal,
          percent:
            scoreSnapshot.scorePercent,
        },
        xpAwarded,
      },
      evidence:
        evidenceWithAttempt,
      latestSendStatus:
        "not_sent",
    });

  await Mission.findByIdAndUpdate(
    mission._id,
    {
      latestResultPackageId:
        resultPackage._id,
    },
  );

  return {
    resultPackageId: String(
      resultPackage._id,
    ),
    created: true,
  };
}

async function resolveStandalonePaperResultContext({
  teacherId,
  studentId,
  subjectId,
  sessionType,
  targetDate,
}) {
  const normalizedSessionType = String(sessionType || "").trim().toLowerCase();
  if (!["morning", "afternoon"].includes(normalizedSessionType)) {
    throw createError(400, "sessionType must be morning or afternoon.");
  }

  const normalizedDateKey = normalizeLessonResultTargetDate(targetDate);
  const targetDay = getWeekdayFromDateKey(normalizedDateKey);
  const [teacher, student, subject, timetable] = await Promise.all([
    User.findOne({ _id: teacherId, role: "teacher" })
      .select("name")
      .lean(),
    User.findOne({
      _id: studentId,
      role: "student",
      isArchived: { $ne: true },
    })
      .select("name")
      .lean(),
    Subject.findById(subjectId)
      .select("name")
      .lean(),
    Timetable.findOne({
      studentId,
      day: targetDay,
    }).lean(),
  ]);

  if (!teacher) {
    throw createError(404, "Teacher not found.");
  }

  if (!student) {
    throw createError(404, "Student not found.");
  }

  if (!subject) {
    throw createError(404, "Subject not found.");
  }

  if (!timetable) {
    throw createError(
      403,
      "This student does not have a timetable entry for that lesson date.",
    );
  }

  const scheduledSubjectId =
    normalizedSessionType === "morning"
      ? timetable.morningSubject
      : timetable.afternoonSubject;
  const scheduledTeacherId =
    normalizedSessionType === "morning"
      ? timetable.morningTeacherId
      : timetable.afternoonTeacherId;

  if (!scheduledSubjectId || String(scheduledSubjectId) !== String(subjectId)) {
    throw createError(
      403,
      "Paper results can only be uploaded for the subject scheduled in that lesson slot.",
    );
  }

  if (!scheduledTeacherId || String(scheduledTeacherId) !== String(teacherId)) {
    throw createError(
      403,
      "Only the teacher assigned to that lesson slot can upload this paper result.",
    );
  }

  return {
    teacher,
    student,
    subject,
    normalizedSessionType,
    normalizedDateKey,
    targetDay,
  };
}

async function createManualResultPackageFromUpload({
  teacherId,
  missionId,
  file,
}) {
  const mission = await Mission.findById(
    missionId,
  )
    .populate("subjectId", "name")
    .lean();
  if (!mission) {
    throw createError(
      404,
      "Mission not found.",
    );
  }
  if (
    String(
      mission.createdBy || "",
    ) !== String(teacherId || "")
  ) {
    throw createError(
      403,
      "You do not have access to this mission.",
    );
  }

  const linkedResultPackageId = String(
    mission.latestResultPackageId || "",
  ).trim();
  if (linkedResultPackageId) {
    const existingLinked =
      await ResultPackage.findById(
        linkedResultPackageId,
      ).lean();
    if (existingLinked) {
      const sendLogs = await SendLog.find({
        resultPackageId: existingLinked._id,
      })
        .sort({ createdAt: -1 })
        .limit(20)
        .lean();

      return {
        success: true,
        created: false,
        resultPackage: await serializeResultPackageWithCertification(
          existingLinked,
          sendLogs,
        ),
      };
    }
  }

  // WHY: Older missions may already have a saved result package that was never
  // linked back onto the mission document, so reuse it instead of creating a
  // second audit record for the same mission submission.
  const existing =
    await ResultPackage.findOne({
      missionId: mission._id,
      studentId: mission.studentId,
    })
      .sort({ createdAt: -1 })
      .lean();
  if (existing) {
    await Mission.findByIdAndUpdate(
      mission._id,
      {
        latestResultPackageId: existing._id,
      },
    );
    const sendLogs = await SendLog.find({
      resultPackageId: existing._id,
    })
      .sort({ createdAt: -1 })
      .limit(20)
      .lean();

    return {
      success: true,
      created: false,
      resultPackage: await serializeResultPackageWithCertification(
        existing,
        sendLogs,
      ),
    };
  }

  const student = await User.findById(
    mission.studentId,
  )
    .select("name")
    .lean();
  if (!student) {
    throw createError(
      404,
      "Student not found for this mission.",
    );
  }

  const missionType = resolveMissionType(
    mission,
  );
  const evidence =
    buildPendingManualResultEvidence({
      mission,
      teacherId,
    });
  const resultPackage =
    await ResultPackage.create({
      studentId: mission.studentId,
      teacherId:
        mission.createdBy || teacherId,
      resultKind: RESULT_KIND_MISSION,
      missionId: mission._id,
      sessionLogId: null,
      subjectId:
        mission.subjectId &&
        typeof mission.subjectId ===
          "object" ?
          mission.subjectId._id
        : mission.subjectId,
      missionType,
      meta: {
        ...await missionCurriculum(mission),
        studentName: String(
          student?.name || "",
        ).trim(),
        studentId: String(
          mission.studentId || "",
        ),
        teacherId: String(
          mission.createdBy || teacherId || "",
        ),
        missionId: String(
          mission._id || "",
        ),
        missionTitle: String(
          mission.title || "",
        ).trim(),
        subject: String(
          mission?.subjectId?.name || "",
        ).trim(),
        taskCodes: Array.isArray(
          mission.taskCodes,
        ) ?
          mission.taskCodes
        : [],
        assignedDate: String(
          mission.availableOnDate || "",
        ).trim(),
        startTime: null,
        submitTime: new Date(),
        durationSeconds: 0,
        score: {
          correct: 0,
          total: 0,
          percent: 0,
        },
        xpAwarded: 0,
      },
      evidence,
      latestSendStatus:
        "not_sent",
    });

  await storeTeacherEvidenceUpload({
    resultPackage,
    teacherId,
    file,
  });

  await Mission.findByIdAndUpdate(
    mission._id,
    {
      latestResultPackageId:
        resultPackage._id,
    },
  );

  console.info("[result] manual result package created", {
    missionId: String(mission._id || ""),
    resultPackageId: String(resultPackage._id || ""),
    teacherId: String(teacherId || ""),
    studentId: String(mission.studentId || ""),
    missionType,
  });

  return {
    success: true,
    created: true,
    resultPackage: await serializeResultPackageWithCertification(
      resultPackage.toObject(),
      [],
    ),
  };
}

async function createLessonManualResultPackageFromUpload({
  teacherId,
  studentId,
  subjectId,
  sessionType,
  targetDate,
  file,
}) {
  const context = await resolveStandalonePaperResultContext({
    teacherId,
    studentId,
    subjectId,
    sessionType,
    targetDate,
  });
  const evidence = buildPendingStandalonePaperResultEvidence({
    teacherId,
    subjectName: context.subject.name,
    sessionType: context.normalizedSessionType,
    assignedDate: context.normalizedDateKey,
  });
  const resultPackage = await ResultPackage.create({
    studentId,
    teacherId,
    resultKind: RESULT_KIND_PAPER_ASSESSMENT,
    missionId: null,
    sessionLogId: null,
    subjectId,
    missionType: "QUESTIONS",
    meta: {
      studentName: String(context.student?.name || "").trim(),
      studentId: String(studentId || "").trim(),
      teacherId: String(teacherId || "").trim(),
      missionId: "",
      missionTitle: buildStandalonePaperResultTitle({
        subjectName: context.subject.name,
        sessionType: context.normalizedSessionType,
      }),
      subject: String(context.subject.name || "").trim(),
      taskCodes: [],
      assignedDate: context.normalizedDateKey,
      startTime: null,
      submitTime: new Date(),
      durationSeconds: 0,
      score: {
        correct: 0,
        total: 0,
        percent: 0,
      },
      xpAwarded: 0,
    },
    evidence,
    latestSendStatus: "not_sent",
  });

  await storeTeacherEvidenceUpload({
    resultPackage,
    teacherId,
    file,
  });

  console.info("[result] standalone paper result package created", {
    resultPackageId: String(resultPackage._id || ""),
    teacherId: String(teacherId || ""),
    studentId: String(studentId || ""),
    subjectId: String(subjectId || ""),
    sessionType: context.normalizedSessionType,
    targetDate: context.normalizedDateKey,
  });

  return {
    success: true,
    created: true,
    resultPackage: await serializeResultPackageWithCertification(
      resultPackage.toObject(),
      [],
    ),
  };
}

async function getResultPackageForTeacher({
  teacherId,
  resultPackageId,
}) {
  const resultPackage =
    await ResultPackage.findById(
      resultPackageId,
    ).lean();
  if (!resultPackage) {
    throw createError(
      404,
      "Result package not found.",
    );
  }

  await assertTeacherAccess(
    teacherId,
    resultPackage,
  );
  const sendLogs =
    await SendLog.find({
      resultPackageId,
    })
      .sort({
        createdAt: -1,
      })
      .limit(20)
      .lean();
  return serializeResultPackageWithCertification(
    resultPackage,
    sendLogs,
  );
}

async function getResultPackageForManagement({
  managementId,
  resultPackageId,
}) {
  const resultPackage =
    await ResultPackage.findById(
      resultPackageId,
    ).lean();
  if (!resultPackage) {
    throw createError(
      404,
      "Result package not found.",
    );
  }

  await assertManagementAccess(
    managementId,
    resultPackage,
  );
  const sendLogs =
    await SendLog.find({
      resultPackageId,
    })
      .sort({
        createdAt: -1,
      })
      .limit(20)
      .lean();
  return serializeResultPackageWithCertification(
    resultPackage,
    sendLogs,
  );
}

async function getResultPackageForStudent({
  studentId,
  resultPackageId,
}) {
  const resultPackage =
    await ResultPackage.findById(
      resultPackageId,
    ).lean();
  if (!resultPackage) {
    throw createError(
      404,
      "Result package not found.",
    );
  }

  await assertStudentAccess(
    studentId,
    resultPackage,
  );

  // WHY: Student result reports are read-only and do not need delivery history,
  // so we return the shared serialized package shape with an empty send log list.
  const report = await serializeResultPackageWithCertification(resultPackage, []);
  // WHY: The result is already verified as belonging to this student. Append
  // only minimal aggregate retry counts without altering the saved evidence.
  try {
    const analytics = await require('./studentResultAttemptAnalytics.service').studentResultAttemptAnalytics(resultPackage);
    return { ...report, evidence: { ...report.evidence, studentAttemptAnalytics: analytics } };
  } catch (_) {
    // An unavailable historical audit must never prevent opening the result.
    return { ...report, evidence: { ...report.evidence, studentAttemptAnalytics: { available: false, note: 'Attempt history is temporarily unavailable.' } } };
  }
}

async function scoreTheoryResultPackage({
  teacherId,
  resultPackageId,
  questions,
}) {
  const resultPackage = await ResultPackage.findById(resultPackageId);
  if (!resultPackage) {
    throw createError(
      404,
      "Result package not found.",
    );
  }

  await assertTeacherAccess(
    teacherId,
    resultPackage.toObject(),
  );

  if (String(resultPackage.missionType || "").toUpperCase() !== "THEORY") {
    throw createError(
      400,
      "Only theory result packages can be teacher-scored.",
    );
  }

  const mission = await Mission.findById(resultPackage.missionId)
    .select("xpReward latestResultPackageId")
    .lean();
  if (!mission) {
    throw createError(
      404,
      "Mission not found for this result package.",
    );
  }

  const evidence =
    resultPackage.evidence &&
    typeof resultPackage.evidence === "object"
      ? { ...resultPackage.evidence }
      : {};
  const evidenceQuestions = Array.isArray(evidence.questions)
    ? evidence.questions
    : [];

  if (evidence.legacyBackfill === true) {
    throw createError(
      400,
      "Legacy theory result packages cannot be teacher-scored because the original written answers are unavailable.",
    );
  }

  if (!evidenceQuestions.length) {
    throw createError(
      400,
      "Theory result package does not contain question evidence to score.",
    );
  }

  const normalizedScores = normalizeTheoryReviewPayload({
    questions,
    expectedCount: evidenceQuestions.length,
  });
  const scoredAt = new Date().toISOString();
  const scoredQuestions = evidenceQuestions.map((question, index) => {
    const normalizedScore = normalizedScores.get(index);
    return {
      ...question,
      teacherScorePercent: normalizedScore.teacherScorePercent,
      teacherFeedback: normalizedScore.teacherFeedback,
      scoredBy: String(teacherId || ""),
      scoredAt,
    };
  });
  const xpMax = Math.max(
    0,
    Number(resolveMissionXpMax(mission) || evidence?.xpMax || THEORY_XP_MAX_FALLBACK),
  );
  const scoreOutcome = buildTheoryScoreOutcome({
    scoredQuestions,
    xpMax,
  });
  const previousXpAwarded = Math.max(
    0,
    Number(resultPackage?.meta?.xpAwarded || 0),
  );
  const xpDelta = scoreOutcome.earnedXp - previousXpAwarded;
  const roundedAveragePercent = scoreOutcome.roundedScorePercent;
  const storedAveragePercent = Number(
    scoreOutcome.averageTeacherScorePercent.toFixed(1),
  );

  resultPackage.meta = {
    ...(resultPackage.meta || {}),
    score: {
      correct: roundedAveragePercent,
      total: 100,
      percent: roundedAveragePercent,
    },
    xpAwarded: scoreOutcome.earnedXp,
  };
  resultPackage.evidence = {
    ...evidence,
    manualTeacherResultStatus:
      evidence?.manualTeacherResult === true ? "scored" : evidence?.manualTeacherResultStatus,
    reviewStatus: THEORY_REVIEW_SCORED,
    averageTeacherScorePercent: storedAveragePercent,
    xpAwarded: scoreOutcome.earnedXp,
    xpMax,
    questions: scoredQuestions,
  };
  resultPackage.markModified("meta");
  resultPackage.markModified("evidence");
  await resultPackage.save();

  await Mission.findByIdAndUpdate(
    resultPackage.missionId,
    {
      latestScoreCorrect: roundedAveragePercent,
      latestScoreTotal: 100,
      latestScorePercent: roundedAveragePercent,
      latestXpEarned: scoreOutcome.earnedXp,
      latestResultPackageId: resultPackage._id,
    },
  );

  if (resultPackage.sessionLogId) {
    await SessionLog.findByIdAndUpdate(
      resultPackage.sessionLogId,
      {
        correctAnswers: roundedAveragePercent,
        scorePercent: roundedAveragePercent,
        completedQuestions: evidenceQuestions.length,
        missionQuestionCount: evidenceQuestions.length,
        xpAwarded: scoreOutcome.earnedXp,
        totalXpAwarded: scoreOutcome.earnedXp,
      },
    );
  }

  await xpJourneyService.applyXp({ studentId: resultPackage.studentId, sourceType: "result", sourceId: String(resultPackage._id), total: scoreOutcome.earnedXp, previousTotal: scoreOutcome.earnedXp - xpDelta });

  await subjectCertificationService.getStudentCertificationSummaries({
    studentId: String(resultPackage.studentId || ""),
    subjectId: String(resultPackage.subjectId || ""),
    applyAwards: true,
  });

  console.info("[theory] result package scored", {
    resultPackageId: String(resultPackage._id || ""),
    missionId: String(resultPackage.missionId || ""),
    teacherId: String(teacherId || ""),
    averageTeacherScorePercent: storedAveragePercent,
    earnedXp: scoreOutcome.earnedXp,
    xpDelta,
  });

  const sendLogs = await SendLog.find({
    resultPackageId: resultPackage._id,
  })
    .sort({ createdAt: -1 })
    .limit(20)
    .lean();

  return {
    success: true,
    resultPackage: await serializeResultPackageWithCertification(
      resultPackage.toObject(),
      sendLogs,
    ),
    mission: {
      id: String(resultPackage.missionId || ""),
      latestScorePercent: roundedAveragePercent,
      latestXpEarned: scoreOutcome.earnedXp,
    },
  };
}

async function scoreManualResultPackage({
  teacherId,
  resultPackageId,
  scoreCorrect,
  scoreTotal,
  teacherFeedback,
}) {
  const resultPackage = await ResultPackage.findById(resultPackageId);
  if (!resultPackage) {
    throw createError(404, "Result package not found.");
  }

  await assertTeacherAccess(teacherId, resultPackage.toObject());

  if (String(resultPackage.missionType || "").toUpperCase() === "THEORY") {
    throw createError(
      400,
      "Use theory review scoring for theory result packages.",
    );
  }

  const missionId = String(resultPackage.missionId || "").trim();
  const mission = missionId
    ? await Mission.findById(missionId)
        .select("draftFormat questions latestResultPackageId manualResultOnly")
        .lean()
    : null;
  const resultKind = resolveStoredResultKind({
    storedResultKind: resultPackage.resultKind,
    mission,
  });
  const isPaperAssessment = resultKind === RESULT_KIND_PAPER_ASSESSMENT;
  if (!isPaperAssessment && !mission) {
    throw createError(
      404,
      "Mission not found for this result package.",
    );
  }

  const normalizedReview = normalizeManualResultReviewPayload({
    scoreCorrect,
    scoreTotal,
    teacherFeedback,
  });
  const scorePercent = normalizedReview.scoreTotal > 0
    ? Math.round(
        (normalizedReview.scoreCorrect / normalizedReview.scoreTotal) * 100,
      )
    : 0;
  const xpMax = isPaperAssessment ? PAPER_RESULT_XP_MAX : resolveMissionXpMax(mission);
  const earnedXp = Math.round((scorePercent / 100) * Math.max(0, xpMax));
  const previousXpAwarded = Math.max(0, Number(resultPackage?.meta?.xpAwarded || 0));
  const xpDelta = earnedXp - previousXpAwarded;
  const scoredAt = new Date().toISOString();
  const existingEvidence =
    resultPackage.evidence &&
    typeof resultPackage.evidence === "object"
      ? { ...resultPackage.evidence }
      : {};

  resultPackage.meta = {
    ...(resultPackage.meta || {}),
    score: {
      correct: normalizedReview.scoreCorrect,
      total: normalizedReview.scoreTotal,
      percent: scorePercent,
    },
    xpAwarded: earnedXp,
  };
  resultPackage.evidence = {
    ...existingEvidence,
    manualTeacherResultStatus:
      existingEvidence?.manualTeacherResult === true ? "scored" : existingEvidence?.manualTeacherResultStatus,
    teacherReviewStatus: "scored",
    teacherReview: {
      reviewType: "manual_score",
      scoreCorrect: normalizedReview.scoreCorrect,
      scoreTotal: normalizedReview.scoreTotal,
      scorePercent,
      teacherFeedback: normalizedReview.teacherFeedback,
      scoredBy: String(teacherId || ""),
      scoredAt,
    },
  };
  resultPackage.markModified("meta");
  resultPackage.markModified("evidence");
  await resultPackage.save();

  if (missionId) {
    await Mission.findByIdAndUpdate(missionId, {
      latestScoreCorrect: normalizedReview.scoreCorrect,
      latestScoreTotal: normalizedReview.scoreTotal,
      latestScorePercent: scorePercent,
      latestXpEarned: earnedXp,
      latestResultPackageId: resultPackage._id,
    });
  }

  if (resultPackage.sessionLogId) {
    await SessionLog.findByIdAndUpdate(resultPackage.sessionLogId, {
      // WHY: Manual review scores can use point totals like /30 or /100, so we
      // only update the percentage/XP summary here and preserve the original
      // raw answer counts recorded at submission time.
      scorePercent,
      xpAwarded: earnedXp,
      totalXpAwarded: earnedXp,
    });
  }

  await xpJourneyService.applyXp({ studentId: resultPackage.studentId, sourceType: "result", sourceId: String(resultPackage._id), total: earnedXp, previousTotal: earnedXp - xpDelta });

  await subjectCertificationService.getStudentCertificationSummaries({
    studentId: String(resultPackage.studentId || ""),
    subjectId: String(resultPackage.subjectId || ""),
    applyAwards: true,
  });

  console.info("[result] manual score saved", {
    resultPackageId: String(resultPackage._id || ""),
    missionId,
    resultKind,
    teacherId: String(teacherId || ""),
    scoreCorrect: normalizedReview.scoreCorrect,
    scoreTotal: normalizedReview.scoreTotal,
    scorePercent,
    earnedXp,
    xpDelta,
  });

  const sendLogs = await SendLog.find({
    resultPackageId: resultPackage._id,
  })
    .sort({ createdAt: -1 })
    .limit(20)
    .lean();

  return {
    success: true,
    resultPackage: await serializeResultPackageWithCertification(
      resultPackage.toObject(),
      sendLogs,
    ),
    mission: {
      id: missionId,
      latestScorePercent: scorePercent,
      latestXpEarned: earnedXp,
    },
  };
}

async function sendResultPackage({
  teacherId,
  resultPackageId,
  recipients,
  channels,
  screenshotUrl = "",
}) {
  const resultPackage =
    await ResultPackage.findById(
      resultPackageId,
    );
  if (!resultPackage) {
    throw createError(
      404,
      "Result package not found.",
    );
  }

  await assertTeacherAccess(
    teacherId,
    resultPackage.toObject(),
  );
  const teacher = await User.findOne(
    {
      _id: teacherId,
      role: "teacher",
    },
  )
    .select("email")
    .lean();
  if (!teacher) {
    throw createError(
      404,
      "Teacher not found.",
    );
  }

  const inAppRequested =
    channels?.inApp === true;
  const emailRequested =
    channels?.email === true;
  if (
    !inAppRequested &&
    !emailRequested
  ) {
    throw createError(
      400,
      "Select at least one send channel.",
    );
  }

  const normalizedRecipients =
    normalizeRecipients({
      teacherEmail: teacher.email,
      recipients,
    });
  const channelStatus = {
    inApp: {
      status: inAppRequested ?
          "success"
        : "not_requested",
      failureReason: "",
    },
    email: {
      status: emailRequested ?
          "fail"
        : "not_requested",
      failureReason: "",
    },
  };
  const now = new Date();
  const sendLog = new SendLog({
    resultPackageId:
      resultPackage._id,
    sentBy: teacherId,
    sentAt: now,
    recipients:
      normalizedRecipients,
    channelsAttempted: {
      inApp: inAppRequested,
      email: emailRequested,
    },
    channelStatus,
    screenshotUrl: String(
      screenshotUrl || "",
    ).trim(),
    emailRetry: {
      pending: false,
      retryCount: 0,
      maxRetries: 3,
      nextRetryAt: null,
      lastAttemptAt:
        emailRequested ?
          now
        : null,
    },
  });

  if (emailRequested) {
    try {
      if (
        !normalizedRecipients.length
      ) {
        throw createError(
          400,
          "No valid email recipients were provided.",
        );
      }
      await sendResultEmail({
        recipients:
          normalizedRecipients,
        resultPackage,
        screenshotUrl,
      });
      sendLog.channelStatus.email = {
        status: "success",
        failureReason: "",
      };
    } catch (error) {
      sendLog.channelStatus.email = {
        status: "pending_retry",
        failureReason: String(
          error?.message ||
            "Email send failed.",
        ),
      };
      sendLog.emailRetry.pending = true;
      sendLog.emailRetry.retryCount = 1;
      sendLog.emailRetry.nextRetryAt =
        calculateNextRetryAt(1);
      sendLog.failureReason = String(
        error?.message ||
          "Email send failed.",
      );
    }
  }

  resultPackage.latestSendStatus =
    resolveLatestSendStatus(sendLog);
  await Promise.all([
    sendLog.save(),
    resultPackage.save(),
  ]);

  return {
    sendLog: serializeSendLog(
      sendLog.toObject(),
    ),
  };
}

async function processPendingEmailRetries() {
  if (retryWorkerRunning) {
    return {
      processed: 0,
    };
  }

  retryWorkerRunning = true;
  try {
    const now = new Date();
    const pendingLogs =
      await SendLog.find({
        "emailRetry.pending": true,
        "emailRetry.nextRetryAt": {
          $lte: now,
        },
        "channelStatus.email.status":
          "pending_retry",
      })
        .sort({
          "emailRetry.nextRetryAt": 1,
        })
        .limit(20);

    let processed = 0;
    for (const sendLog of pendingLogs) {
      const resultPackage =
        await ResultPackage.findById(
          sendLog.resultPackageId,
        );
      if (!resultPackage) {
        sendLog.channelStatus.email = {
          status: "fail",
          failureReason:
            "Result package missing during retry.",
        };
        sendLog.emailRetry.pending =
          false;
        sendLog.failureReason =
          "Result package missing during retry.";
        await sendLog.save();
        processed += 1;
        continue;
      }

      try {
        await sendResultEmail({
          recipients:
            sendLog.recipients || [],
          resultPackage,
          screenshotUrl:
            sendLog.screenshotUrl,
        });
        sendLog.channelStatus.email = {
          status: "success",
          failureReason: "",
        };
        sendLog.emailRetry.pending =
          false;
        sendLog.emailRetry.nextRetryAt =
          null;
        sendLog.emailRetry.lastAttemptAt =
          now;
        sendLog.failureReason = "";
      } catch (error) {
        const nextRetryCount =
          Number(
            sendLog?.emailRetry
              ?.retryCount || 0,
          ) + 1;
        const maxRetries = Number(
          sendLog?.emailRetry
            ?.maxRetries || 3,
        );

        sendLog.emailRetry.retryCount =
          nextRetryCount;
        sendLog.emailRetry.lastAttemptAt =
          now;
        sendLog.failureReason = String(
          error?.message ||
            "Email retry failed.",
        );

        if (
          nextRetryCount >=
          maxRetries
        ) {
          sendLog.channelStatus.email = {
            status: "fail",
            failureReason:
              sendLog.failureReason,
          };
          sendLog.emailRetry.pending =
            false;
          sendLog.emailRetry.nextRetryAt =
            null;
        } else {
          sendLog.channelStatus.email = {
            status: "pending_retry",
            failureReason:
              sendLog.failureReason,
          };
          sendLog.emailRetry.pending =
            true;
          sendLog.emailRetry.nextRetryAt =
            calculateNextRetryAt(
              nextRetryCount,
            );
        }
      }

      await Promise.all([
        sendLog.save(),
        ResultPackage.findByIdAndUpdate(
          resultPackage._id,
          {
            latestSendStatus:
              resolveLatestSendStatus(
                sendLog,
              ),
          },
        ),
      ]);
      processed += 1;
    }

    return { processed };
  } finally {
    retryWorkerRunning = false;
  }
}

function startResultEmailRetryWorker() {
  if (retryWorkerHandle) {
    return;
  }

  const intervalMs = Math.max(
    30000,
    Number(
      process.env
        .RESULT_EMAIL_RETRY_INTERVAL_MS || 60000,
    ),
  );
  retryWorkerHandle = setInterval(
    () => {
      require("./school.service").forEachActiveSchool(processPendingEmailRetries).catch(
        (error) => {
          console.error(
            "[result] email retry worker failed",
            {
              message:
                error?.message,
            },
          );
        },
      );
    },
    intervalMs,
  );
  if (
    typeof retryWorkerHandle.unref ===
    "function"
  ) {
    retryWorkerHandle.unref();
  }
}

async function uploadResultScreenshot({
  teacherId,
  resultPackageId,
  file,
}) {
  const resultPackage =
    await ResultPackage.findById(resultPackageId);
  if (!resultPackage) {
    throw createError(
      404,
      "Result package not found.",
    );
  }

  await assertTeacherAccess(
    teacherId,
    resultPackage.toObject(),
  );
  const uploadedEvidence =
    await storeTeacherEvidenceUpload({
      resultPackage,
      teacherId,
      file,
    });
  const screenshot = uploadedEvidence.screenshot;
  const screenshotUrl = uploadedEvidence.screenshotUrl;

  return {
    screenshot: {
      id: String(
        screenshot._id,
      ),
      resultPackageId: String(
        screenshot.resultPackageId,
      ),
      screenshotUrl,
      uploadedBy: String(
        screenshot.uploadedBy,
      ),
      uploadedAt: new Date(
        screenshot.createdAt,
      ).toISOString(),
      byteSize: Number(
        screenshot.byteSize || 0,
      ),
      mimeType: screenshot.mimeType,
      fileName: String(screenshot.fileName || "").trim(),
    },
  };
}

async function getResultScreenshotForTeacher({
  teacherId,
  screenshotId,
}) {
  const screenshot =
    await ResultScreenshot.findById(
      screenshotId,
    ).lean();
  if (!screenshot) {
    throw createError(
      404,
      "Result screenshot not found.",
    );
  }
  const resultPackage =
    await ResultPackage.findById(
      screenshot.resultPackageId,
    ).lean();
  if (!resultPackage) {
    throw createError(
      404,
      "Result package not found for screenshot.",
    );
  }

  await assertTeacherAccess(
    teacherId,
    resultPackage,
  );
  return screenshot;
}

module.exports = {
  buildEssayEvidence,
  buildResultReportPdfBuffer,
  buildTheoryEvidence,
  createResultPackageForCompletion,
  ensureResultPackageForMission,
  createManualResultPackageFromUpload,
  createLessonManualResultPackageFromUpload,
  escapeHtmlWithSafeLinks,
  serializeMissionResultHistoryEntry,
  serializeStandalonePaperResultHistoryEntry,
  sortResultHistoryEntries,
  getResultPackageForStudent,
  getResultPackageForManagement,
  getResultPackageForTeacher,
  scoreTheoryResultPackage: xpJourneyService.transactional(scoreTheoryResultPackage),
  scoreManualResultPackage: xpJourneyService.transactional(scoreManualResultPackage),
  sendResultPackage,
  processPendingEmailRetries,
  startResultEmailRetryWorker,
  uploadResultScreenshot,
  getResultScreenshotForTeacher,
};
