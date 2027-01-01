/**
 * WHAT:
 * student.service assembles dashboard and timetable data, starts subject
 * missions, and records completed mission sessions.
 * WHY:
 * Published assignments remain available across calendar days, while saved
 * results lock each attempt and the timetable retains its lesson context.
 * HOW:
 * Load the active student and timetable context, resolve the correct mission
 * for the scheduled slot, and persist completed session outcomes.
 */
const { missionName, resultMissionName } = require("./missionNaming.service");
const xpJourneyService = require("./xpJourney.service");
const mongoose = require("mongoose");
const Mission = require("../models/Mission");
const AuditLog = require("../models/AuditLog");
const Question = require("../models/Question");
const ResultPackage = require("../models/ResultPackage");
const SessionLog = require("../models/SessionLog");
const Subject = require("../models/Subject");
const Unit = require("../models/Unit");
const Criterion = require("../models/Criterion");
const Target = require("../models/Target");
const Timetable = require("../models/Timetable");
const User = require("../models/User");
const resultService = require("./result.service");
const missionWorkDraftService = require("./missionWorkDraft.service");
const questionEvidenceService = require("./questionEvidence.service");
const standalonePaperSessionService = require("./standalonePaperSession.service");
const subjectCertificationService = require("./subjectCertification.service");
const {
  buildQuestionBankMission,
  serializeMission,
} = require("../utils/missionSerializer");
const {
  calculateRequiredCorrectAnswers,
} = require("../utils/missionPassPolicy");
const { serializeJourney } = require("../utils/userJourney");
const {
  ASSESSMENT_MAX_XP,
  ATTENDANCE_XP,
  DAILY_CHALLENGE_MAX_XP,
  PERFORMANCE_DAILY_CAP,
  STREAK_BADGE_UNLOCK_DAYS,
  STREAK_CONTINUE_THRESHOLD,
  SUBJECT_COMPLETION_BONUS_XP,
  TARGET_DAILY_CAP,
  TARGET_TYPE_FIXED_ASSESSMENT,
  TARGET_TYPE_FIXED_DAILY_MISSION,
  TARGET_WEEKLY_CAP,
  calculateAssessmentXp,
  calculateChallengeXp,
  calculateCompletionPercentage,
  calculatePerformanceXpBeforeStreak,
  calculatePerformanceXpWithStreak,
  clampNumber,
  getCalendarDayDifference,
  getDateKey,
  getNow,
  getWeekKey,
  isAssessmentQuestionCount,
  resolveDailyLoginXp,
  resolveMissionRewardPolicy,
} = require("../utils/xpPolicy");

function createError(statusCode, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function assertStudentSelfAccess({
  requesterId,
  studentId,
}) {
  // WHY: Student reporting endpoints must stay self-serve only so one learner
  // cannot browse another learner's certification or mission evidence.
  if (String(requesterId || "") === String(studentId || "")) {
    return;
  }

  throw createError(
    403,
    "You can only view your own student progress.",
  );
}

function toIsoStringOrNull(value) {
  if (!value) {
    return null;
  }

  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

function buildDefaultSubjectCertificationSummary(subject) {
  return {
    subjectId: String(subject?._id || subject?.id || ""),
    subjectName: String(subject?.name || ""),
    subjectIcon: String(subject?.icon || ""),
    subjectColor: String(subject?.color || ""),
    certificationEnabled: false,
    certificationLabel: String(subject?.certificationLabel || "Course Certification"),
    requiredTaskCodes: [],
    passedTaskCodes: [],
    remainingTaskCodes: [],
    completionPercentage: 0,
    averagePassedScorePercent: 0,
    certificateUnlocked: false,
    awardRecorded: false,
    evidenceRows: [],
  };
}

function buildMissionHistoryStatusLabel({
  missionType,
  resultPackage,
  certificationSummary,
}) {
  if (missionType === "ESSAY_BUILDER") {
    // WHY: Guided Essay Builder work remains completed learning progress, but
    // it is not a standalone qualification pass under the achievement rule.
    return "Completed";
  }

  if (missionType === "THEORY") {
    const reviewStatus = String(resultPackage?.evidence?.reviewStatus || "")
      .trim()
      .toLowerCase();
    if (reviewStatus !== "scored") {
      return "Pending review";
    }
    return certificationSummary?.certificationPassStatus === "passed" ?
      "Passed"
    : "Not passed";
  }

  return "Passed";
}

function buildStudentMissionHistoryItem({
  mission,
  resultPackage,
  certificationSummary,
  unit,
  canonicalObjective,
}) {
  const missionType = String(
    resultPackage?.missionType || mission?.draftFormat || "QUESTIONS",
  )
    .trim()
    .toUpperCase();
  const theoryAverage = Number(
    resultPackage?.evidence?.averageTeacherScorePercent || 0,
  );
  const scorePercent = missionType === "THEORY" ?
    Math.round(theoryAverage)
  : Math.max(
      0,
      Number(
        resultPackage?.meta?.score?.percent ||
          mission?.latestScorePercent ||
          0,
      ),
    );

  return {
    missionId: String(mission?._id || mission?.id || resultPackage?.missionId || ""),
    resultPackageId: String(resultPackage?._id || resultPackage?.id || ""),
    title: resultPackage ? resultMissionName(resultPackage) : missionName(mission),
    missionType,
    taskCodes: Array.isArray(mission?.taskCodes) ? mission.taskCodes : [],
    unitId: String(resultPackage?.meta?.unitId ?? mission?.unitId ?? ""),
    unitTitle: String(resultPackage?.meta?.unitTitle ?? unit?.title ?? ""),
    unitNumber: resultPackage?.meta?.unitNumber ?? unit?.unitNumber ?? null,
    learningObjective: String(resultPackage?.meta?.learningObjective ?? (mission?.learningObjective || canonicalObjective || "")),
    assignedDate: String(
      resultPackage?.meta?.assignedDate ||
        mission?.availableOnDate ||
        "",
    ).trim(),
    submittedAt: toIsoStringOrNull(
      resultPackage?.meta?.submitTime ||
        resultPackage?.createdAt,
    ),
    scorePercent,
    xpAwarded: Math.max(
      0,
      Number(resultPackage?.meta?.xpAwarded || 0),
    ),
    certificationEligible: certificationSummary?.certificationEligible === true,
    certificationCounted: certificationSummary?.certificationCounted === true,
    certificationPassStatus: String(
      certificationSummary?.certificationPassStatus || "not_eligible",
    ),
    statusLabel: buildMissionHistoryStatusLabel({
      missionType,
      resultPackage,
      certificationSummary,
    }),
  };
}

function getCurrentDay() {
  return new Intl.DateTimeFormat("en-US", { weekday: "long" }).format(getNow());
}

function getCurrentDateKey() {
  return getDateKey(getNow());
}

function parseOverrideDateKey(dateKey) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateKey || "").trim());

  if (!match) {
    return null;
  }

  const [, year, month, day] = match;
  // WHY: Use midday for the temporary test override so local timezone
  // formatting cannot push the simulated student date backward or forward.
  const parsed = new Date(
    Number(year),
    Number(month) - 1,
    Number(day),
    12,
    0,
    0,
    0,
  );

  if (
    parsed.getFullYear() !== Number(year) ||
    parsed.getMonth() !== Number(month) - 1 ||
    parsed.getDate() !== Number(day)
  ) {
    return null;
  }

  return parsed;
}

function resolveStudentOverrideDate(studentId) {
  const enabled =
    String(process.env.FOCUS_TEST_DATE_OVERRIDE_ENABLED || "")
      .trim()
      .toLowerCase() === "true";
  const overrideStudentId = String(
    process.env.FOCUS_TEST_DATE_OVERRIDE_STUDENT_ID || "",
  ).trim();
  const overrideDateKey = String(
    process.env.FOCUS_TEST_DATE_OVERRIDE_DATE || "",
  ).trim();

  if (!enabled || !overrideStudentId || !overrideDateKey) {
    return null;
  }

  if (String(studentId || "").trim() !== overrideStudentId) {
    return null;
  }

  return parseOverrideDateKey(overrideDateKey);
}

function getEffectiveNowForStudent(studentId) {
  // WHY: A John-only date override lets production test one scheduled mission
  // end to end without shifting the real classroom date for everyone else.
  return resolveStudentOverrideDate(studentId) || getNow();
}

function getCurrentDayForStudent(studentId) {
  return new Intl.DateTimeFormat("en-US", { weekday: "long" }).format(
    getEffectiveNowForStudent(studentId),
  );
}

function getCurrentDateKeyForStudent(studentId) {
  return getDateKey(getEffectiveNowForStudent(studentId));
}

const WEEKDAY_ORDER = [
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
];

const WEEKDAY_LOOKUP = {
  mon: "Monday",
  monday: "Monday",
  tue: "Tuesday",
  tues: "Tuesday",
  tuesday: "Tuesday",
  wed: "Wednesday",
  weds: "Wednesday",
  wednesday: "Wednesday",
  thu: "Thursday",
  thur: "Thursday",
  thurs: "Thursday",
  thursday: "Thursday",
  fri: "Friday",
  friday: "Friday",
  sat: "Saturday",
  saturday: "Saturday",
  sun: "Sunday",
  sunday: "Sunday",
};
const ESSAY_SUBMISSION_MIN_WORDS = 100;
const ESSAY_SUBMISSION_MAX_WORDS = 500;

function countWords(value) {
  return String(value || "")
    .trim()
    .split(/\s+/)
    .filter(Boolean).length;
}

function buildTheoryResponseMap(theoryResponses) {
  const responsesByIndex = new Map();
  for (const response of Array.isArray(theoryResponses) ? theoryResponses : []) {
    const questionIndex = Number(response?.questionIndex);
    const answerText = String(response?.answerText || "").trim();
    const suppliedWordCount = Number(response?.wordCount);
    if (!Number.isInteger(questionIndex) || questionIndex < 0) {
      continue;
    }
    responsesByIndex.set(questionIndex, {
      answerText,
      wordCount: Number.isInteger(suppliedWordCount)
        ? suppliedWordCount
        : countWords(answerText),
    });
  }
  return responsesByIndex;
}

function validateTheorySubmission(missionQuestions, theoryResponses) {
  const questions = Array.isArray(missionQuestions) ? missionQuestions : [];
  const theoryResponsesByIndex = buildTheoryResponseMap(theoryResponses);

  for (let index = 0; index < questions.length; index += 1) {
    const response = theoryResponsesByIndex.get(index);
    const answerText = String(response?.answerText || "").trim();
    const answerWordCount = countWords(answerText);
    const minimumWords = Math.max(
      1,
      Number(questions[index]?.minWordCount || 0),
    );

    if (!answerText) {
      throw createError(
        422,
        `Theory question ${index + 1} needs a written answer before submission.`,
      );
    }

    if (answerWordCount < minimumWords) {
      // WHY: A saved partial draft is allowed, but final Theory submission must
      // still satisfy every teacher-authored minimum-word requirement.
      throw createError(
        422,
        `Theory question ${index + 1} needs at least ${minimumWords} words before submission.`,
      );
    }
  }
}

function validateEssayBuilderSubmission({
  missionQuestionCount,
  correctAnswers,
  finalEssayText,
}) {
  if (
    missionQuestionCount > 0 &&
    correctAnswers < missionQuestionCount
  ) {
    // WHY: Essay builder is a guided sequence; final submission requires all
    // sentence checks correct before the free-write response is accepted.
    throw createError(
      422,
      "Complete every guided sentence correctly before submitting your final essay response.",
    );
  }

  const submissionWordCount = countWords(String(finalEssayText || "").trim());
  if (submissionWordCount < ESSAY_SUBMISSION_MIN_WORDS) {
    // WHY: Draft autosave may hold an incomplete Essay, while final submission
    // keeps the existing minimum that proves a complete written response.
    throw createError(
      422,
      `Write at least ${ESSAY_SUBMISSION_MIN_WORDS} words in the final essay response before submitting.`,
    );
  }

  if (submissionWordCount > ESSAY_SUBMISSION_MAX_WORDS) {
    // WHY: Server authority must match the student's visible 100-500 range so
    // direct API calls cannot submit an oversized final response.
    throw createError(
      422,
      `Keep the final essay response to ${ESSAY_SUBMISSION_MAX_WORDS} words or fewer before submitting.`,
    );
  }
}

function normalizeWeekday(day) {
  const normalized = String(day || "")
    .trim()
    .toLowerCase()
    .replace(/\./g, "");
  return WEEKDAY_LOOKUP[normalized] || "";
}

function getWeekdayCandidates(day) {
  const canonical = normalizeWeekday(day);
  if (!canonical) {
    return [String(day || "").trim()].filter(Boolean);
  }

  const lower = canonical.toLowerCase();
  const short = canonical.slice(0, 3);
  const candidates = new Set([
    canonical,
    lower,
    short,
    short.toLowerCase(),
    `${short}.`,
    `${short.toLowerCase()}.`,
  ]);
  return Array.from(candidates);
}

function getWeekdaySortIndex(day) {
  return WEEKDAY_ORDER.indexOf(normalizeWeekday(day));
}

async function findTimetableForDay({ studentId, day, populate = false }) {
  const dayCandidates = getWeekdayCandidates(day);
  let dayQuery = Timetable.find({
    studentId,
    day: { $in: dayCandidates },
  });

  if (populate) {
    dayQuery = dayQuery
      .populate("morningSubject")
      .populate("afternoonSubject")
      .populate("morningTeacherId", "name email avatar")
      .populate("afternoonTeacherId", "name email avatar");
  }

  const exactOrAliasMatch = await dayQuery.lean();
  if (exactOrAliasMatch.length > 0) {
    return exactOrAliasMatch[0];
  }

  // WHY: Older seed data can store weekday names in inconsistent formats.
  // Normalized fallback keeps dashboard/session access deterministic in tests.
  let fallbackQuery = Timetable.find({ studentId });
  if (populate) {
    fallbackQuery = fallbackQuery
      .populate("morningSubject")
      .populate("afternoonSubject")
      .populate("morningTeacherId", "name email avatar")
      .populate("afternoonTeacherId", "name email avatar");
  }
  const allEntries = await fallbackQuery.lean();
  const normalizedTarget = normalizeWeekday(day);
  return (
    allEntries.find(
      (entry) => normalizeWeekday(entry.day) === normalizedTarget,
    ) || null
  );
}

function serializeTimetableEntry(timetable) {
  return {
    day: timetable.day,
    room: timetable.room,
    morningMission: timetable.morningSubject,
    afternoonMission: timetable.afternoonSubject,
    morningTeacher: timetable.morningTeacherId || null,
    afternoonTeacher: timetable.afternoonTeacherId || null,
  };
}

function serializeStudent(student) {
  return {
    id: String(student._id),
    name: student.name,
    avatar: student.avatar,
    avatarSeed: student.avatarSeed,
    yearGroup: String(student.yearGroup || ""),
    xp: student.xp,
    streak: student.streak,
    streakBadgeUnlocked: Boolean(student.streakBadgeUnlocked),
    ...serializeJourney(student),
    preferredDifficulty: student.preferredDifficulty,
  };
}

function summarizeDailyPerformance({
  student,
  dateKey,
  sessionLogs,
}) {
  const safeSessionLogs = Array.isArray(sessionLogs) ? sessionLogs : [];
  const legacyAttendanceXp = clampNumber(
    safeSessionLogs.some((session) => Number(session.attendanceXpAwarded || 0) > 0)
      ? ATTENDANCE_XP
      : 0,
    0,
    ATTENDANCE_XP,
  );
  const dailyLoginXp = clampNumber(
    resolveDailyLoginXp({ student, dateKey }),
    0,
    ATTENDANCE_XP,
  );
  const attendanceXp = clampNumber(
    Math.max(dailyLoginXp, legacyAttendanceXp),
    0,
    ATTENDANCE_XP,
  );
  const challengeXp = clampNumber(
    safeSessionLogs.reduce(
      (sum, session) => sum + Number(session.challengeXpAwarded || 0),
      0,
    ),
    0,
    DAILY_CHALLENGE_MAX_XP,
  );
  const assessmentXp = clampNumber(
    safeSessionLogs.reduce(
      (sum, session) => sum + Number(session.assessmentXpAwarded || 0),
      0,
    ),
    0,
    ASSESSMENT_MAX_XP,
  );
  const performanceXpBeforeStreak = calculatePerformanceXpBeforeStreak({
    attendanceXp,
    challengeXp,
    assessmentXp,
  });
  const performanceXpFinal = clampNumber(
    Math.max(
      attendanceXp,
      safeSessionLogs.reduce((maxValue, session) => {
        const cumulative = Number(
          session.performanceXpCumulative ||
            session.performanceXpAwarded ||
            session.xpAwarded ||
            0,
        );
        return Math.max(maxValue, cumulative);
      }, 0),
    ),
    0,
    PERFORMANCE_DAILY_CAP,
  );

  return {
    dailyLoginXp,
    attendanceXp,
    challengeXp,
    assessmentXp,
    performanceXpBeforeStreak,
    performanceXpFinal,
    // WHY: Daily login XP now contributes before any lesson is started, so the
    // awarded-so-far value should mirror the full current performance total.
    performanceXpAwarded: performanceXpFinal,
    subjectCompletionBonusXp: Math.max(
      0,
      safeSessionLogs.reduce(
        (sum, session) => sum + Number(session.subjectCompletionBonusXp || 0),
        0,
      ),
    ),
  };
}

function resolveNextStreakState({
  student,
  dateKey,
  nextPerformanceXpBeforeStreak,
}) {
  const qualified = nextPerformanceXpBeforeStreak >= STREAK_CONTINUE_THRESHOLD;
  const previousStreak = Number(student.streak || 0);
  const previousPerformanceDateKey = String(
    student.lastPerformanceDateKey || "",
  ).trim();

  if (!qualified) {
    return {
      nextStreak: 0,
      nextLastPerformanceDateKey: previousPerformanceDateKey,
      streakBadgeUnlocked: Boolean(student.streakBadgeUnlocked),
    };
  }

  let nextStreak = 1;

  if (previousPerformanceDateKey) {
    const dayDifference = getCalendarDayDifference(dateKey, previousPerformanceDateKey);
    if (dayDifference === 1) {
      nextStreak = previousStreak + 1;
    } else if (dayDifference === 0) {
      // WHY: Multiple sessions can complete in one day; the streak count should
      // not inflate repeatedly for the same date key.
      nextStreak = Math.max(previousStreak, 1);
    }
  }

  return {
    nextStreak,
    nextLastPerformanceDateKey: dateKey,
    streakBadgeUnlocked:
      Boolean(student.streakBadgeUnlocked) || nextStreak >= STREAK_BADGE_UNLOCK_DAYS,
  };
}

async function ensureWeeklyFixedTargets(studentId, dateKey) {
  const weekKey = getWeekKey(dateKey);
  const existingFixedTargets = await Target.find({
    studentId,
    weekKey,
    targetType: {
      $in: [TARGET_TYPE_FIXED_DAILY_MISSION, TARGET_TYPE_FIXED_ASSESSMENT],
    },
  })
    .select("targetType")
    .lean();
  const existingTypes = new Set(
    existingFixedTargets.map((target) => String(target.targetType || "")),
  );
  const toCreate = [];

  if (!existingTypes.has(TARGET_TYPE_FIXED_DAILY_MISSION)) {
    toCreate.push({
      studentId,
      title: "Finish 1 Daily Mission",
      description: "Complete one daily mission this week.",
      status: "pending",
      difficulty: "medium",
      weekKey,
      awardDateKey: dateKey,
      targetType: TARGET_TYPE_FIXED_DAILY_MISSION,
      stars: 0,
      xpAwarded: 0,
    });
  }

  if (!existingTypes.has(TARGET_TYPE_FIXED_ASSESSMENT)) {
    toCreate.push({
      studentId,
      title: "Finish 1 Assessment",
      description: "Complete one assessment mission this week.",
      status: "pending",
      difficulty: "hard",
      weekKey,
      awardDateKey: dateKey,
      targetType: TARGET_TYPE_FIXED_ASSESSMENT,
      stars: 0,
      xpAwarded: 0,
    });
  }

  if (toCreate.length > 0) {
    await Target.create(toCreate);
  }
}

async function getTargetXpSummary(studentId, dateKey) {
  const weekKey = getWeekKey(dateKey);
  const weeklyTargets = await Target.find({ studentId, weekKey }).lean();
  const dailyTargetXp = clampNumber(
    weeklyTargets
      .filter((target) => String(target.awardDateKey || "") === dateKey)
      .reduce((sum, target) => sum + Number(target.xpAwarded || 0), 0),
    0,
    TARGET_DAILY_CAP,
  );
  const weeklyTargetXp = clampNumber(
    weeklyTargets.reduce((sum, target) => sum + Number(target.xpAwarded || 0), 0),
    0,
    TARGET_WEEKLY_CAP,
  );

  return {
    dailyTargetXp,
    weeklyTargetXp,
    weekKey,
  };
}

async function getSubjectProgressData(studentId, session = null) {
  const missions = await Mission.find({
    studentId,
    manualResultOnly: { $ne: true },
    $or: [{ status: "published" }, { status: { $exists: false } }],
  })
    .populate("subjectId", "name icon color")
    .session(session)
    .lean();
  const subjectMap = new Map();

  for (const mission of missions) {
    const totalQuestions = Array.isArray(mission.questions)
      ? mission.questions.length
      : 0;

    if (!isAssessmentQuestionCount(totalQuestions)) {
      continue;
    }

    const subject = mission.subjectId;
    const subjectId = subject && typeof subject === "object"
      ? String(subject._id || "")
      : String(mission.subjectId || "");

    if (!subjectId) {
      continue;
    }

    const existing = subjectMap.get(subjectId) || {
      subjectId,
      subjectName:
        subject && typeof subject === "object" ? String(subject.name || "") : "",
      subjectIcon:
        subject && typeof subject === "object" ? String(subject.icon || "") : "",
      subjectColor:
        subject && typeof subject === "object" ? String(subject.color || "") : "",
      totalAssessments: 0,
      completedAssessments: 0,
      averageScore: 0,
      completionPercentage: 0,
      _scoreSum: 0,
    };

    existing.totalAssessments += 1;
    const hasScore = Number(mission.latestScoreTotal || 0) > 0;
    if (hasScore) {
      existing.completedAssessments += 1;
      existing._scoreSum += clampNumber(mission.latestScorePercent, 0, 100);
    }

    subjectMap.set(subjectId, existing);
  }

  const subjectProgress = Array.from(subjectMap.values())
    .map((entry) => {
      const averageScore = entry.completedAssessments
        ? Math.round(entry._scoreSum / entry.completedAssessments)
        : 0;
      return {
        subjectId: entry.subjectId,
        subjectName: entry.subjectName,
        subjectIcon: entry.subjectIcon,
        subjectColor: entry.subjectColor,
        totalAssessments: entry.totalAssessments,
        completedAssessments: entry.completedAssessments,
        averageScore,
        completionPercentage: calculateCompletionPercentage({
          completedCount: entry.completedAssessments,
          totalCount: entry.totalAssessments,
        }),
      };
    })
    .sort((left, right) => left.subjectName.localeCompare(right.subjectName));

  return {
    subjectProgress,
    subjectProgressById: new Map(
      subjectProgress.map((entry) => [String(entry.subjectId), entry]),
    ),
  };
}

function applySubjectAwardFlags(subjectProgress, student) {
  const awardedSubjectIds = new Set(
    (student.subjectCompletionAwards || []).map((award) =>
      String(award.subjectId || ""),
    ),
  );

  return subjectProgress.map((entry) => ({
    ...entry,
    badgeUnlocked: awardedSubjectIds.has(String(entry.subjectId)),
  }));
}

async function getSubjectReport({
  requesterId,
  studentId,
  subjectId,
}) {
  assertStudentSelfAccess({
    requesterId,
    studentId,
  });

  const [student, subject] = await Promise.all([
    User.findOne({ _id: studentId, role: "student" })
      .select("subjectCompletionAwards")
      .lean(),
    Subject.findById(subjectId).lean(),
  ]);

  if (!student) {
    throw createError(404, "Student not found.");
  }

  if (!subject) {
    throw createError(404, "Subject not found.");
  }

  const [subjectProgressResult, certificationSummaries, resultPackages] = await Promise.all([
    getSubjectProgressData(studentId),
    subjectCertificationService.getStudentCertificationSummaries({
      studentId,
      subjectId,
      applyAwards: false,
    }),
    ResultPackage.find({
      studentId,
      subjectId,
    })
      .sort({ createdAt: -1 })
      .lean(),
  ]);

  const subjectProgress = applySubjectAwardFlags(
    subjectProgressResult.subjectProgress,
    student,
  ).find((entry) => String(entry?.subjectId || "") === String(subjectId)) || null;
  const certification =
    certificationSummaries[0] || buildDefaultSubjectCertificationSummary(subject);

  const missionIds = resultPackages
    .map((resultPackage) => String(resultPackage?.missionId || ""))
    .filter(Boolean);
  const missions = missionIds.length > 0 ?
    await Mission.find({
      _id: { $in: missionIds },
      studentId,
      subjectId,
    }).lean()
  : [];
  const missionById = new Map(
    missions.map((mission) => [String(mission?._id || ""), mission]),
  );

  const [units, criteria] = await Promise.all([
    Unit.find({subjectId}).select("title unitNumber reportLearningObjectives").lean(),
    Criterion.find({subjectId}).select("unitId title description").lean(),
  ]);
  const canonicalByUnitCode = new Map(criteria.map(c => [String(c.unitId)+":"+String(c.title).match(/^([PMD]\d+)(?=$|[\s:–—-])/i)?.[1]?.toUpperCase(), c.description]));

  const unitById = new Map(units.map(unit => [String(unit._id), unit]));
  const missionHistory = await Promise.all(
    resultPackages.map(async (resultPackage) => {
      const mission = missionById.get(String(resultPackage?.missionId || "")) || null;
      const certificationSummary = mission ?
        await subjectCertificationService.getMissionCertificationSummary({
          mission,
          resultPackage,
          subject,
        })
      : {
          certificationEligible: false,
          certificationCounted: false,
          certificationPassStatus: "not_eligible",
        };

      return buildStudentMissionHistoryItem({
        mission,
        resultPackage,
        certificationSummary,
        unit: unitById.get(String(resultPackage?.meta?.unitId ?? mission?.unitId ?? "")),
        canonicalObjective: mission?.taskCodes?.length === 1
          ? canonicalByUnitCode.get(String(mission.unitId)+":"+mission.taskCodes[0]) ||
            unitById.get(String(mission.unitId))?.reportLearningObjectives?.[mission.taskCodes[0]]
          : "",

      });
    }),
  );

  // WHY: History should only show completed subject evidence, so it is built
  // from stored result packages rather than draft/published mission records.
  return {
    subject: {
      id: String(subject?._id || ""),
      name: String(subject?.name || ""),
      icon: String(subject?.icon || ""),
      color: String(subject?.color || ""),
    },
    assessmentProgress: subjectProgress,
    certification,
    missionHistory,
  };
}

async function getStudentResultReport({
  requesterId,
  resultPackageId,
}) {
  const resultPackage = await ResultPackage.findById(resultPackageId)
    .select("studentId")
    .lean();
  if (!resultPackage) {
    throw createError(404, "Result package not found.");
  }

  assertStudentSelfAccess({
    requesterId,
    studentId: String(resultPackage.studentId || ""),
  });

  return resultService.getResultPackageForStudent({
    studentId: String(resultPackage.studentId || ""),
    resultPackageId,
  });
}

async function getDashboard(studentId) {
  const dateKey = getCurrentDateKeyForStudent(studentId);
  await ensureWeeklyFixedTargets(studentId, dateKey);

  const student = await User.findOne({ _id: studentId, role: "student" }).lean();

  if (!student) {
    throw createError(404, "Student not found.");
  }

  const timetable = await findTimetableForDay({
    studentId,
    day: getCurrentDayForStudent(studentId),
    populate: true,
  });

  const recentSessions = await SessionLog.find({ studentId })
    .sort({ createdAt: -1 })
    .limit(5)
    .populate("subjectId")
    .lean();
  const todaySessionLogs = await SessionLog.find({ studentId, dateKey }).lean();
  const [targetSummary, subjectProgressResult, subjectCertification] = await Promise.all([
    getTargetXpSummary(studentId, dateKey),
    getSubjectProgressData(studentId),
    subjectCertificationService.getStudentCertificationSummaries({
      studentId,
      applyAwards: true,
    }),
  ]);
  const todayStandalonePapers =
    await standalonePaperSessionService.listAvailableStandalonePapersForStudent({
      studentId,
      requesterId: studentId,
    });
  const dayPerformance = summarizeDailyPerformance({
    student,
    dateKey,
    sessionLogs: todaySessionLogs,
  });
  const totalDailyXp = clampNumber(
    dayPerformance.performanceXpFinal + targetSummary.dailyTargetXp,
    0,
    PERFORMANCE_DAILY_CAP + TARGET_DAILY_CAP,
  );

  return {
    student: serializeStudent(student),
    dailyXp: {
      dateKey,
      dailyLoginXp: dayPerformance.dailyLoginXp,
      attendanceXp: dayPerformance.attendanceXp,
      challengeXp: dayPerformance.challengeXp,
      assessmentXp: dayPerformance.assessmentXp,
      performanceXp: dayPerformance.performanceXpFinal,
      performanceXpAwarded: dayPerformance.performanceXpAwarded,
      subjectCompletionBonusXp: dayPerformance.subjectCompletionBonusXp,
      performanceXpCap: PERFORMANCE_DAILY_CAP,
      targetXp: targetSummary.dailyTargetXp,
      targetXpCap: TARGET_DAILY_CAP,
      weeklyTargetXp: targetSummary.weeklyTargetXp,
      weeklyTargetXpCap: TARGET_WEEKLY_CAP,
      totalXp: totalDailyXp,
      totalXpCap: PERFORMANCE_DAILY_CAP + TARGET_DAILY_CAP,
      weekKey: targetSummary.weekKey,
    },
    subjectProgress: applySubjectAwardFlags(
      subjectProgressResult.subjectProgress,
      student,
    ),
    subjectCertification,
    xpAchievements: (await xpJourneyService.journey(studentId)).achievements,
    assignedMissions: await listAssignedMissions({ studentId }),
    today: timetable ? serializeTimetableEntry(timetable) : null,
    todayStandalonePapers,
    recentSessions,
  };
}

async function getTimetable(studentId) {
  const timetable = await Timetable.find({ studentId })
    .populate("morningSubject")
    .populate("afternoonSubject")
    .populate("morningTeacherId", "name email avatar")
    .populate("afternoonTeacherId", "name email avatar")
    .lean();

  return timetable
    .sort(
      (left, right) =>
        getWeekdaySortIndex(left.day) - getWeekdaySortIndex(right.day),
    )
    .map(serializeTimetableEntry);
}

function assignedMissionFilter({ studentId, subjectId, sessionType, missionId }) {
  return {
    studentId,
    ...(subjectId ? { subjectId } : {}),
    ...(sessionType ? { sessionType } : {}),
    ...(missionId ? { _id: missionId } : {}),
    isArchived: { $ne: true },
    manualResultOnly: { $ne: true },
    $or: [{ status: "published" }, { status: { $exists: false } }],
  };
}

async function assertMissionOpen(mission, session = null) {
  if (!mission) throw createError(404, "Assigned mission not found.");
  // WHY: Older submissions may predate the latest-result pointer. Never let
  // missing summary metadata reopen their immutable evidence.
  if (mission.completedAt || mission.latestResultPackageId || Number(mission.latestScoreTotal || 0) > 0 ||
      await ResultPackage.exists({ missionId: mission._id }).session(session) ||
      await SessionLog.exists({ missionId: mission._id }).session(session)) {
    throw createError(409, "This mission is completed and locked. Your teacher can request a redo.");
  }
}

async function startSession({ studentId, subjectId, sessionType, missionId, requesterId, requesterRole }) {
  if (requesterRole === "student") assertStudentSelfAccess({ requesterId, studentId });
  const [student, subject] = await Promise.all([
    User.findOne({ _id: studentId, role: "student" }).lean(),
    Subject.findById(subjectId).lean(),
  ]);
  if (!student) throw createError(404, "Student not found.");
  if (!subject) throw createError(404, "Subject not found.");

  // WHY: An explicit assignment is authorized by ownership and publication,
  // never by today's weekday. Question-bank practice still uses its timetable.
  let savedMission = null;
  if (missionId) {
    savedMission = await Mission.findOne(assignedMissionFilter({ studentId, subjectId, sessionType, missionId }))
      .populate("subjectId", "name icon color").lean();
    await assertMissionOpen(savedMission);
  } else {
    const timetable = await findTimetableForDay({ studentId, day: getCurrentDayForStudent(studentId) });
    const scheduled = sessionType === "morning" ? timetable?.morningSubject : timetable?.afternoonSubject;
    if (!scheduled || String(scheduled) !== String(subjectId)) {
      throw createError(403, "No lesson is scheduled for this subject today.");
    }
    const missions = await listAssignedMissions({ studentId, subjectId, sessionType });
    const available = missions.find((item) => item.assignmentStatus !== "completed");
    if (available) return startSession({ studentId, subjectId, sessionType, missionId: available.id });
  }
  if (savedMission) {
    await Mission.updateOne(
      { _id: savedMission._id, startedAt: null, completedAt: null, latestResultPackageId: null },
      { $set: { startedAt: new Date() } },
    );
    savedMission.startedAt ||= new Date();
  }
  const mission = savedMission ? serializeMission(savedMission) : buildQuestionBankMission({
    subject, sessionType, difficulty: student.preferredDifficulty || "medium",
    questions: await Question.find({ subjectId }).sort({ createdAt: -1 }).limit(5).lean(),
  });
  return { startedAt: new Date().toISOString(), studentId, subjectId, sessionType, maxQuestions: mission.questionCount, mission };
}

async function listAssignedMissions({ requesterId, requesterRole, studentId, subjectId, sessionType }) {
  if (requesterRole === "student") assertStudentSelfAccess({ requesterId, studentId });
  const missions = await Mission.find(assignedMissionFilter({ studentId, subjectId, sessionType }))
    .sort({ publishedAt: 1, createdAt: 1 })
    .populate("subjectId", "name icon color").lean();
  const missingIds = missions.filter((mission) => !mission.latestResultPackageId).map((mission) => mission._id);
  // Read-only legacy reconciliation: display old results without rewriting them.
  const results = missingIds.length ? await ResultPackage.find({ studentId, missionId: { $in: missingIds } })
    .select("missionId createdAt").sort({ createdAt: -1 }).lean() : [];
  const legacyLogs = missingIds.length ? await SessionLog.find({ studentId, missionId: { $in: missingIds } })
    .select("missionId createdAt").sort({ createdAt: -1 }).lean() : [];
  const completedDates = new Map(legacyLogs.map((log) => [String(log.missionId), log.createdAt]));
  const byMission = new Map();
  for (const result of results) if (!byMission.has(String(result.missionId))) byMission.set(String(result.missionId), result);
  return missions.map((mission) => {
    const result = byMission.get(String(mission._id));
    return serializeMission({ ...mission,
      latestResultPackageId: mission.latestResultPackageId || result?._id,
      completedAt: mission.completedAt || result?.createdAt || completedDates.get(String(mission._id)),
    });
  });
}

async function recordedRetryResponse(audit, payload, session = null) {
  const meta = audit.metadata || {};
  if (String(meta.subjectId) !== String(payload.subjectId) ||
      (meta.sessionType && meta.sessionType !== payload.sessionType) ||
      !missionWorkDraftService.objectiveResponsesEqual(meta.questionResponses, payload?.resultEvidence?.questionResponses)) {
    throw createError(409, "This attempt id already belongs to different recorded answers. Restart with a new attempt id.");
  }
  const student = await User.findOne({ _id: payload.studentId, role: "student" }).session(session);
  if (!student) throw createError(404, "Student not found.");
  // WHY: Return the same original audit ID and score on network replay, even
  // after another attempt finishes, without creating an extra audit or XP.
  return { retryRequired: true, attemptId: String(audit._id),
    correctAnswers: meta.correctAnswers, completedQuestions: meta.completedQuestions,
    totalQuestions: meta.totalQuestions, scorePercent: meta.scorePercent,
    requiredCorrect: meta.requiredCorrect, student: serializeStudent(student) };
}

function isObjectiveUniqueConflict(error) {
  return Number(error?.code) === 11000 &&
    (/unique_objective_retry_attempt_key|unique_student_mission_work_draft/.test(String(error.message || "")) ||
      (error.keyPattern?.studentId && (error.keyPattern?.missionId || error.keyPattern?.["metadata.missionId"])));
}

async function completeSession(payload) {
  if (payload.requesterRole === "student") assertStudentSelfAccess({ requesterId: payload.requesterId, studentId: payload.studentId });
  const clientAttemptId = missionWorkDraftService.normalizeClientAttemptId(payload?.resultEvidence?.clientAttemptId, { optional: true });
  if (clientAttemptId && (!payload.missionId || payload.requesterRole !== "student")) {
    throw createError(400, "Objective attempt ids require a learner's assigned mission.");
  }
  if (clientAttemptId) await missionWorkDraftService.ensureObjectiveDraftIndexes();
  // WHY: Keyed retries only record answers; don't race-create weekly goals
  // on an unacknowledged/replayed stopped attempt. Legacy behavior is unchanged.
  if (!clientAttemptId) await ensureWeeklyFixedTargets(payload.studentId, getCurrentDateKeyForStudent(payload.studentId));
  const session = await mongoose.startSession();
  let result;
  try {
    // WHY: The mission lock, result, session log and XP must commit together.
    // Concurrent submissions conflict on the mission/draft write and retry as
    // locked, or return the prior keyed audit after a duplicate-key conflict.
    for (let n = 0; n < 3; n++) {
      try {
        await session.withTransaction(async () => { result = await completeSessionInTransaction(payload, session, clientAttemptId); });
        break;
      } catch (error) {
        if (!isObjectiveUniqueConflict(error)) throw error;
        if (clientAttemptId) {
          const prior = await missionWorkDraftService.findRetryAudit({ studentId: payload.studentId, missionId: payload.missionId, attemptId: clientAttemptId });
          if (prior) { result = await recordedRetryResponse(prior, payload); break; }
        }
        if (n === 2) throw error;
      }
    }
  } finally {
    await session.endSession();
  }
  // WHY: A recorded retry never runs completion summaries or certification awards.
  if (result.retryRequired) return result;
  if (clientAttemptId) await ensureWeeklyFixedTargets(payload.studentId, getCurrentDateKeyForStudent(payload.studentId));
  if (result.resultPackageId && payload.missionId) {
    try {
      await missionWorkDraftService.markMissionWorkDraftSubmitted({ studentId: payload.studentId, missionId: payload.missionId, resultPackageId: result.resultPackageId });
      await questionEvidenceService.finalizeMissionEvidence({ studentId: payload.studentId, missionId: payload.missionId, resultPackageId: result.resultPackageId });
    } catch (error) {
      console.error("[mission] submitted_metadata_failed", { missionId: payload.missionId, message: error.message });
    }
  }
  // Summaries and their existing award policy run only after durable completion.
  const [targetSummary, subjectProgressResult, subjectCertification] = await Promise.all([
    getTargetXpSummary(payload.studentId, result.dailyXp.dateKey),
    getSubjectProgressData(payload.studentId),
    subjectCertificationService.getStudentCertificationSummaries({ studentId: payload.studentId, applyAwards: true }),
  ]);
  const updatedStudent = await User.findById(payload.studentId).lean();
  console.info("[mission] completion_committed", { missionId: payload.missionId, resultPackageId: result.resultPackageId });
  return {
    ...result,
    student: serializeStudent(updatedStudent),
    dailyXp: { ...result.dailyXp, targetXp: targetSummary.dailyTargetXp,
      weeklyTargetXp: targetSummary.weeklyTargetXp, weekKey: targetSummary.weekKey,
      totalXp: clampNumber(result.dailyXp.performanceXp + targetSummary.dailyTargetXp, 0, PERFORMANCE_DAILY_CAP + TARGET_DAILY_CAP) },
    subjectProgress: applySubjectAwardFlags(subjectProgressResult.subjectProgress, updatedStudent),
    subjectCertification,
  };
}

async function completeSessionInTransaction(payload, session, clientAttemptId = null) {
  const dateKey = getCurrentDateKeyForStudent(payload.studentId);

  let xpAwarded = 0;
  let completedQuestions = Number.isFinite(Number(payload.completedQuestions))
    ? Number(payload.completedQuestions)
    : 0;
  let correctAnswers = Number.isFinite(Number(payload.correctAnswers))
    ? Number(payload.correctAnswers)
    : 0;
  let scorePercent = 0;
  let challengeXpForSession = 0;
  let assessmentXpForSession = 0;
  let missionQuestionCount = completedQuestions;
  let missionSubjectId = payload.subjectId;
  const missionId = String(payload.missionId || "").trim();
  let completedMission = null;
  let missionToPersist = null;
  let isEssayBuilderMission = false;
  let isTheoryMission = false;
  let theoryReviewPending = false;
  let resultPackageScoreCorrect = 0;
  let resultPackageScoreTotal = 0;

  if (missionId) {
    const mission = await Mission.findOne(assignedMissionFilter({ ...payload, missionId }))
      .session(session).populate("subjectId", "name");
    if (mission && clientAttemptId) {
      if ((mission.draftFormat || "QUESTIONS") !== "QUESTIONS") {
        throw createError(400, "Objective attempt ids apply only to objective questions.");
      }
      const prior = await missionWorkDraftService.findRetryAudit({ studentId: payload.studentId, missionId, attemptId: clientAttemptId, session });
      if (prior) return recordedRetryResponse(prior, payload, session);
    }
    await assertMissionOpen(mission, session);

    if (mission) {
      completedMission = mission;
      const isEssayBuilder = mission.draftFormat === "ESSAY_BUILDER";
      const isTheory = mission.draftFormat === "THEORY";
      isEssayBuilderMission = isEssayBuilder;
      isTheoryMission = isTheory;
      const totalQuestions = Array.isArray(mission.questions)
        ? mission.questions.length
        : 0;
      const rewardPolicy = resolveMissionRewardPolicy({
        draftFormat: mission.draftFormat,
        questionCount: totalQuestions,
      });
      missionSubjectId = String(mission.subjectId || payload.subjectId);

      if (isEssayBuilder) {
        // WHY: Essay builder missions are scored by completed sentences rather
        // than question correctness, so we honor the payload totals.
        missionQuestionCount = Math.max(0, completedQuestions);
        completedQuestions = missionQuestionCount;
        correctAnswers = Math.max(0, Math.min(correctAnswers, completedQuestions));
        scorePercent = completedQuestions > 0
          ? Math.round((correctAnswers / completedQuestions) * 100)
          : 0;
        challengeXpForSession = rewardPolicy.xpReward;
        xpAwarded = challengeXpForSession;
        resultPackageScoreCorrect = correctAnswers;
        resultPackageScoreTotal = missionQuestionCount;
      } else if (isTheory) {
        validateTheorySubmission(
          mission.questions,
          payload?.resultEvidence?.theoryResponses,
        );

        missionQuestionCount = totalQuestions;
        completedQuestions = totalQuestions;

        // WHY: Theory is a teacher-reviewed short-answer mission. Completion
        // stores evidence immediately, but XP remains pending until the
        // teacher finishes manual scoring.
        correctAnswers = 0;
        scorePercent = 0;
        challengeXpForSession = 0;
        assessmentXpForSession = 0;
        xpAwarded = 0;
        theoryReviewPending = true;
        resultPackageScoreCorrect = 0;
        resultPackageScoreTotal = 0;
      } else {
        missionQuestionCount = totalQuestions;
        const responses = payload?.resultEvidence?.questionResponses;
        // WHY: Marks come from the saved answer key, never client-supplied totals.
        if (!Array.isArray(responses) || !responses.length || responses.length > totalQuestions) {
          throw createError(422, "Submit your saved answers before finishing the mission.");
        }
        const seen = new Set();
        const markedResponses = responses.map((response) => {
          const index = response?.questionIndex;
          const selectedIndex = response?.selectedIndex;
          const question = mission.questions[index];
          if (!Number.isInteger(index) || index < 0 || index >= totalQuestions ||
              seen.has(index) || !Number.isInteger(selectedIndex) ||
              selectedIndex < 0 || selectedIndex >= (question?.options?.length || 0)) {
            throw createError(422, "Submit one valid answer for each question in order.");
          }
          seen.add(index);
          return { questionIndex: index, selectedIndex,
            correct: selectedIndex === Number(question.correctIndex) };
        });
        const savedObjectiveResponses = await missionWorkDraftService.validateObjectiveSubmissionDraft({ studentId: payload.studentId, mission, attemptId: clientAttemptId, responses: markedResponses, session });
        const savedByQuestion = new Map(savedObjectiveResponses.map(r=>[r.questionIndex,r]));
        for(const response of markedResponses) {
          const saved=savedByQuestion.get(response.questionIndex);
          if(saved?.answeredAt && saved.selectedIndex===response.selectedIndex) response.answeredAt=saved.answeredAt;
        }
        // Never accept an attempt timestamp supplied by the client.
        payload.resultEvidence = {...payload.resultEvidence,questionResponses:markedResponses};
        completedQuestions = responses.length;
        correctAnswers = markedResponses.filter((response) => response.correct).length;
        scorePercent = Math.round((correctAnswers / totalQuestions) * 100);
        const instantRestart = totalQuestions === 5 || totalQuestions === 8;
        // WHY: A short learning attempt stops at its first mistake; assessments
        // must contain every answer before either a score or retry is returned.
        const ordered = markedResponses.every((response, index) => response.questionIndex === index);
        const validStoppedAttempt = instantRestart && ordered &&
          markedResponses.slice(0, -1).every((response) => response.correct) &&
          markedResponses.at(-1).correct === false;
        if (completedQuestions !== totalQuestions && !validStoppedAttempt) {
          throw createError(422, "Answer every question before finishing this assessment.");
        }
        const requiredCorrect = calculateRequiredCorrectAnswers(totalQuestions);
        const retryRequired = instantRestart
          ? correctAnswers !== totalQuestions
          : requiredCorrect > 0 && correctAnswers < requiredCorrect;
        if (retryRequired) {
          if (instantRestart && !validStoppedAttempt) {
            throw createError(422, "Restart from Question 1 after the first incorrect answer.");
          }
          // WHY: Record the unsuccessful attempt atomically without completing
          // the mission, snapshotting evidence, sending notifications or XP.
          const [audit] = await AuditLog.create([{
            actorId: payload.requesterId || payload.studentId,
            studentId: payload.studentId,
            type: "mission_retry_required",
            message: "Mission attempt recorded; full restart required.",
            metadata: { missionId: String(mission._id), subjectId: String(mission.subjectId?._id || mission.subjectId),
              completedQuestions, totalQuestions, correctAnswers, scorePercent,
              requiredCorrect: instantRestart ? totalQuestions : requiredCorrect,
              questionResponses: markedResponses, startedAt: mission.startedAt,
              sessionType: mission.sessionType,
              ...(clientAttemptId ? { clientAttemptId } : {}),
              submittedAt: new Date(), },
          }], { session });
          // WHY: An acknowledged failed attempt can be retired only as part
          // of the same committed audit transaction, not ahead of delivery.
          await missionWorkDraftService.retireObjectiveAttempt({ studentId: payload.studentId, mission, attemptId: clientAttemptId, session });
          const retryStudent = await User.findOne({ _id: payload.studentId, role: "student" }).session(session);
          return { retryRequired: true, attemptId: String(audit._id),
            correctAnswers, completedQuestions, totalQuestions, scorePercent,
            requiredCorrect: instantRestart ? totalQuestions : requiredCorrect,
            student: serializeStudent(retryStudent), };
        }

        if (rewardPolicy.awardMode === "score_percent") {
          assessmentXpForSession = calculateAssessmentXp(scorePercent);
        } else {
          challengeXpForSession = rewardPolicy.xpReward;
        }
        xpAwarded = challengeXpForSession + assessmentXpForSession;
        resultPackageScoreCorrect = correctAnswers;
        resultPackageScoreTotal = missionQuestionCount;
      }

      missionToPersist = mission;
    }
  } else {
    completedQuestions = Math.max(0, completedQuestions);
    correctAnswers = Math.max(0, Math.min(correctAnswers, completedQuestions));
    missionQuestionCount = completedQuestions;
    scorePercent = completedQuestions > 0
      ? Math.round((correctAnswers / completedQuestions) * 100)
      : 0;

    const rewardPolicy = resolveMissionRewardPolicy({
      draftFormat: "QUESTIONS",
      questionCount: completedQuestions,
    });
    if (rewardPolicy.awardMode === "score_percent") {
      assessmentXpForSession = calculateAssessmentXp(scorePercent);
    } else {
      challengeXpForSession = rewardPolicy.xpReward;
    }
    xpAwarded = challengeXpForSession + assessmentXpForSession;
    resultPackageScoreCorrect = correctAnswers;
    resultPackageScoreTotal = missionQuestionCount;
  }

  if (!isTheoryMission) {
    const requiredCorrectAnswers = calculateRequiredCorrectAnswers(
      missionQuestionCount,
    );
    if (
      requiredCorrectAnswers > 0 &&
      correctAnswers < requiredCorrectAnswers
    ) {
      // WHY: Submission must meet a minimum mastery bar so mission completion
      // reflects understanding for configured mission sizes; below-threshold
      // attempts stay in retry flow.
      throw createError(
        422,
        `You need at least ${requiredCorrectAnswers} correct answers out of ${missionQuestionCount} to submit. Please retry this mission.`,
      );
    }
  }

  if (isEssayBuilderMission) {
    const submissionEssayText = String(
      payload?.resultEvidence
        ?.essayBuilder
        ?.finalEssayText ||
        payload?.resultEvidence
          ?.essayBuilder
          ?.submissionEssayText ||
        "",
    );
    validateEssayBuilderSubmission({
      missionQuestionCount,
      correctAnswers,
      finalEssayText: submissionEssayText,
    });
  }

  if (missionToPersist) {
    if (isTheoryMission) {
      // WHY: Pending theory reviews should not masquerade as auto-scored
      // completion, so the live mission snapshot stays neutral until teacher
      // scoring is finalized.
      missionToPersist.latestScoreCorrect = 0;
      missionToPersist.latestScoreTotal = 0;
      missionToPersist.latestScorePercent = 0;
      missionToPersist.latestXpEarned = 0;
    } else {
      missionToPersist.latestScoreCorrect = correctAnswers;
      missionToPersist.latestScoreTotal = missionQuestionCount;
      missionToPersist.latestScorePercent = scorePercent;
      missionToPersist.latestXpEarned = xpAwarded;
    }
    missionToPersist.completedAt = new Date();
    await missionToPersist.save({ session });
  }

  const student = await User.findOne({ _id: payload.studentId, role: "student" }).session(session);
  const todaySessionLogs = await SessionLog.find({ studentId: payload.studentId, dateKey }).session(session).lean();

  if (!student) {
    throw createError(404, "Student not found.");
  }

  const dayPerformance = summarizeDailyPerformance({
    student,
    dateKey,
    sessionLogs: todaySessionLogs,
  });
  const attendanceXpForSession = 0;
  const nextAttendanceXp = clampNumber(dayPerformance.attendanceXp, 0, ATTENDANCE_XP);
  const nextChallengeXp = clampNumber(
    dayPerformance.challengeXp + challengeXpForSession,
    0,
    DAILY_CHALLENGE_MAX_XP,
  );
  const nextAssessmentXp = clampNumber(
    dayPerformance.assessmentXp + assessmentXpForSession,
    0,
    ASSESSMENT_MAX_XP,
  );
  const nextPerformanceXpBeforeStreak = calculatePerformanceXpBeforeStreak({
    attendanceXp: nextAttendanceXp,
    challengeXp: nextChallengeXp,
    assessmentXp: nextAssessmentXp,
  });
  const streakState = resolveNextStreakState({
    student,
    dateKey,
    nextPerformanceXpBeforeStreak,
  });
  const performanceWithStreak = calculatePerformanceXpWithStreak({
    attendanceXp: nextAttendanceXp,
    challengeXp: nextChallengeXp,
    assessmentXp: nextAssessmentXp,
    streakCount: streakState.nextStreak,
  });
  const nextPerformanceXpCumulative = performanceWithStreak.finalXp;
  const performanceXpAwarded = Math.max(
    0,
    nextPerformanceXpCumulative - dayPerformance.performanceXpFinal,
  );

  let subjectCompletionBonusXp = 0;
  const subjectIdForBonus = String(missionSubjectId || "").trim();
  if (subjectIdForBonus && isAssessmentQuestionCount(missionQuestionCount)) {
    const { subjectProgressById } = await getSubjectProgressData(payload.studentId, session);
    const subjectProgress = subjectProgressById.get(subjectIdForBonus);
    if (!Array.isArray(student.subjectCompletionAwards)) {
      student.subjectCompletionAwards = [];
    }
    const alreadyAwarded = (student.subjectCompletionAwards || []).some(
      (award) => String(award.subjectId || "") === subjectIdForBonus,
    );
    if (
      subjectProgress &&
      subjectProgress.totalAssessments > 0 &&
      subjectProgress.completionPercentage >= 100 &&
      !alreadyAwarded
    ) {
      // WHY: Subject completion bonus should fire once at full completion and
      // remain idempotent for qualification-safe reward history.
      student.subjectCompletionAwards.push({
        subjectId: subjectIdForBonus,
        awardedAt: new Date(),
        bonusXp: SUBJECT_COMPLETION_BONUS_XP,
      });
      subjectCompletionBonusXp = SUBJECT_COMPLETION_BONUS_XP;
    }
  }

  const totalXpAwarded = performanceXpAwarded + subjectCompletionBonusXp;

  const [sessionLog] = await SessionLog.create([{
    studentId: payload.studentId,
    subjectId: payload.subjectId,
    missionId: missionId || null,
    dateKey,
    sessionType: payload.sessionType,
    focusScore: payload.focusScore || 0,
    completedQuestions,
    correctAnswers,
    scorePercent,
    missionQuestionCount,
    attendanceXpAwarded: attendanceXpForSession,
    challengeXpAwarded: challengeXpForSession,
    assessmentXpAwarded: assessmentXpForSession,
    performanceXpBeforeStreak: nextPerformanceXpBeforeStreak,
    performanceXpAwarded,
    performanceXpCumulative: nextPerformanceXpCumulative,
    streakMultiplierApplied: performanceWithStreak.multiplier,
    performanceQualifiedForStreak:
      nextPerformanceXpBeforeStreak >= STREAK_CONTINUE_THRESHOLD,
    targetXpAwarded: 0,
    subjectCompletionBonusXp,
    totalXpAwarded,
    behaviourStatus: payload.behaviourStatus || "steady",
    notes: payload.notes || "",
    xpAwarded: totalXpAwarded,
    createdBy: payload.requesterId || payload.studentId,
  }], { session });

  const resultPackage = await resultService.createResultPackageForCompletion({
    student,
    mission: completedMission,
    sessionLog,
    scoreCorrect: resultPackageScoreCorrect,
    scoreTotal: resultPackageScoreTotal,
    scorePercent: isTheoryMission ? 0 : scorePercent,
    xpAwarded: totalXpAwarded,
    startTime: payload.startTime,
    submitTime: payload.submitTime,
    resultEvidence: payload.resultEvidence,
    session,
  });

  if (resultPackage && completedMission && !isEssayBuilderMission && !isTheoryMission) {
    await missionWorkDraftService.lockObjectiveDraftOnCompletion({ studentId: payload.studentId,
      mission: completedMission, attemptId: clientAttemptId,
      responses: payload.resultEvidence?.questionResponses || [], resultPackageId: resultPackage._id, session });
  }

  // WHY: XP is applied only on explicit completion so rewards remain tied to
  // finished work and deterministic score rules.
  const awarded = await xpJourneyService.applyXp({ studentId: student._id, sourceType: "result", sourceId: String(resultPackage?._id || sessionLog._id), total: totalXpAwarded, session });
  student.xp = awarded.xp;
  student.streak = streakState.nextStreak;
  student.lastPerformanceDateKey = streakState.nextLastPerformanceDateKey;
  student.streakBadgeUnlocked = streakState.streakBadgeUnlocked;
  await student.save({ session });

  return {
    sessionLog,
    dailyXp: {
      dateKey,
      dailyLoginXp: dayPerformance.dailyLoginXp,
      attendanceXp: nextAttendanceXp,
      challengeXp: nextChallengeXp,
      assessmentXp: nextAssessmentXp,
      performanceXp: nextPerformanceXpCumulative,
      performanceXpCap: PERFORMANCE_DAILY_CAP,
      targetXp: 0,
      targetXpCap: TARGET_DAILY_CAP,
      weeklyTargetXp: 0,
      weeklyTargetXpCap: TARGET_WEEKLY_CAP,
      totalXp: clampNumber(
        nextPerformanceXpCumulative,
        0,
        PERFORMANCE_DAILY_CAP + TARGET_DAILY_CAP,
      ),
      totalXpCap: PERFORMANCE_DAILY_CAP + TARGET_DAILY_CAP,
      weekKey: getWeekKey(dateKey),
      performanceXpAwarded,
      subjectCompletionBonusXp,
    },
    student: {
      ...serializeStudent(student),
    },
    resultPackageId: resultPackage ? String(resultPackage._id || "") : "",
    theoryReviewStatus: theoryReviewPending ? "pending_review" : "",
    theoryXpPending: theoryReviewPending,
  };
}

module.exports = {
  buildStudentMissionHistoryItem,
  getDashboard,
  getStudentResultReport,
  getSubjectReport,
  getTimetable,
  listAssignedMissions,
  startSession,
  completeSession,
  validateTheorySubmission,
  validateEssayBuilderSubmission,
};
