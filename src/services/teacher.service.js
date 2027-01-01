/**
 * WHAT:
 * teacher.service handles teacher-owned timetable, mission, and criterion
 * authoring workflows.
 * WHY:
 * Stage 7 keeps AI as a draft-only assistant, so teachers need one service
 * boundary that enforces subject ownership, review-before-save, and safe
 * approval of criterion content.
 * HOW:
 * Validate teacher authority, generate unsaved drafts with Groq, and only
 * persist approved learning content and blocks when the teacher explicitly
 * approves the draft. Read existing work timestamps for teacher roster filters
 * without changing qualification evidence or using account activity dates.
 */
const { missionDisplayName, missionName } = require("./missionNaming.service");
const { normalizeQuestionImage, normalizeMissionPictures, assertPictureBudget } = require("./questionImage.service");
const { normalizeLearningResourceUrl } = require("./essayContext.service");
const { resolveReportUnit } = require("./criterionReport.service");
const xpJourneyService = require("./xpJourney.service");
const bcrypt = require("bcryptjs");
const Block = require("../models/Block");
const Criterion = require("../models/Criterion");
const LearningContent = require("../models/LearningContent");
const Mission = require("../models/Mission");
const ResultPackage = require("../models/ResultPackage");
const MissionWorkDraft = require("../models/MissionWorkDraft");
const CriterionReportDraft = require("../models/CriterionReportDraft");
const SessionCoverAssignment = require("../models/SessionCoverAssignment");
const SessionLog = require("../models/SessionLog");
const StudentProgress = require("../models/StudentProgress");
const Subject = require("../models/Subject");
const Timetable = require("../models/Timetable");
const Unit = require("../models/Unit");
const User = require("../models/User");
const {
  generateLearningAndBlocksWithGroq,
  generateEssayBuilderDraft,
  generateMissionWithGroq,
  planUnitFromSourceWithGroq,
} = require("./groq.service");
const {
  ensureResultPackageForMission,
  serializeMissionResultHistoryEntry,
  serializeStandalonePaperResultHistoryEntry,
  sortResultHistoryEntries,
} = require("./result.service");
const subjectCertificationService = require("./subjectCertification.service");
const missionAttemptSummaryService = require("./missionAttemptSummary.service");
const {
  extractTextFromUploadedSource,
} = require("./sourceExtraction.service");
const { serializeMission } = require("../utils/missionSerializer");
const { serializeJourney } = require("../utils/userJourney");
const { normalizeStudentYearGroup } = require("../utils/studentYearGroup");
const {
  normalizeTeacherSubjectSpecialties,
  teacherCanTeachSubjectName,
} = require("../utils/teacherSubjectSpecialties");
const {
  clampNumber,
  getDateKey,
  getNow,
  resolveMissionRewardPolicy,
} = require("../utils/xpPolicy");
const {
  DEFAULT_LEARNING_VIDEO_PLACEMENT,
  normalizeLearningVideoPlacement,
  parseYouTubeVideoUrl,
} = require("../utils/youtubeVideo");

const RECENT_MISSIONS_HISTORY_LIMIT = 50;
const TEACHER_RESULTS_HISTORY_LIMIT = 60;
const ASSESSMENT_QUESTION_COUNT = 10;
const MAX_ASSESSMENT_DRAFTS_PER_TASK_CODE = 2;
const THEORY_QUESTION_COUNT_MIN = 2;
const THEORY_QUESTION_COUNT_MAX = 5;
const WEEKDAY_OPTIONS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"];

function createError(statusCode, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function normalizeEmail(value) {
  return String(value || "")
    .trim()
    .toLowerCase();
}

function serializeUser(user) {
  const subjectSpecialties = normalizeTeacherSubjectSpecialties({
    primarySubjectSpecialty: user?.subjectSpecialty,
    subjectSpecialties: user?.subjectSpecialties,
  });

  return {
    id: String(user?._id || ""),
    name: String(user?.name || ""),
    email: String(user?.email || ""),
    role: String(user?.role || ""),
    subjectSpecialty: subjectSpecialties.length === 0 ? "" : subjectSpecialties[0],
    subjectSpecialties,
    yearGroup: normalizeStudentYearGroup(user?.yearGroup),
    isPlaceholder: Boolean(user?.isPlaceholder),
    avatar: String(user?.avatar || ""),
    avatarSeed: String(user?.avatarSeed || ""),
    xp: Number(user?.xp || 0),
    streak: Number(user?.streak || 0),
    streakBadgeUnlocked: Boolean(user?.streakBadgeUnlocked),
    firstLoginAt: user?.firstLoginAt || null,
    lastLoginAt: user?.lastLoginAt || null,
    loginDayCount: Number(user?.loginDayCount || 0),
    daysSinceFirstLogin: 0,
    preferredDifficulty: String(user?.preferredDifficulty || ""),
    assignedStudents: Array.isArray(user?.assignedStudents)
      ? user.assignedStudents.map((value) => String(value || ""))
      : [],
  };
}

function getCurrentDay() {
  return new Intl.DateTimeFormat("en-US", { weekday: "long" }).format(getNow());
}

function getCurrentDateKey() {
  return getDateKey(getNow());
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

function assertDateIsTodayOrFuture(dateKey) {
  if (String(dateKey) < getCurrentDateKey()) {
    throw createError(
      400,
      "Teachers can only prepare missions for today or an upcoming class date.",
    );
  }
}

function normalizeForMatch(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function dedupeTextList(items) {
  const unique = [];

  for (const item of Array.isArray(items) ? items : []) {
    const value = String(item || "").trim();
    if (!value || unique.includes(value)) {
      continue;
    }
    unique.push(value);
  }

  return unique;
}

function collectSubjectIdsForTeacherTimetables({ timetables, teacherId }) {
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

function isPlaceholderOption(value) {
  return ["a", "b", "c", "d"].includes(normalizeForMatch(value));
}

function countWords(value) {
  return String(value || "")
    .trim()
    .split(/\s+/)
    .filter(Boolean).length;
}

function countSentenceLikeParts(value) {
  return String(value || "")
    .split(/[.!?]\s+|\n+/)
    .map((part) => String(part || "").trim())
    .filter(Boolean).length;
}

function countPatternMatches(value, pattern) {
  const matches = String(value || "").match(pattern);
  return Array.isArray(matches) ? matches.length : 0;
}

function parseTaskCodeUploadField(value) {
  if (Array.isArray(value)) {
    return normalizeTaskCodes(value);
  }

  const rawValue = String(value || "").trim();
  if (!rawValue) {
    return [];
  }

  try {
    const parsed = JSON.parse(rawValue);
    if (Array.isArray(parsed)) {
      return normalizeTaskCodes(parsed);
    }
  } catch (_error) {
    // WHY: Multipart form fields arrive as strings, so a non-JSON value should
    // still fall back to comma-separated parsing instead of failing silently.
  }

  return normalizeTaskCodes(rawValue.split(","));
}

function normalizeUploadMode(value) {
  const normalized = String(value || "ai_draft")
    .trim()
    .toLowerCase();

  return normalized === "populate_draft" ? "populate_draft" : "ai_draft";
}

function normalizeImportedTextBlock(value) {
  return String(value || "")
    .replace(/\u00a0/g, " ")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

function extractImportedMissionTitle(sourceText) {
  const firstMarkerMatch =
    /(?:^|\n)\s*(?:UNIT TEXT|Question\s+\d+|Sentence\s+\d+|Target Words)/im.exec(String(sourceText || ""));
  const titleRegion = firstMarkerMatch
    ? String(sourceText || "").slice(0, firstMarkerMatch.index)
    : String(sourceText || "");
  const titleLines = titleRegion
    .split(/\n+/)
    .map((line) => String(line || "").trim())
    .filter(Boolean)
    .filter(
      (line) =>
        !/^student copy$/i.test(line) &&
        !/^teacher copy$/i.test(line) &&
        !/^questions?$/i.test(line),
    );

  return titleLines.length > 0 ? titleLines[titleLines.length - 1] : "";
}

function extractImportedUnitText(sourceText) {
  const normalizedSourceText = String(sourceText || "");
  const unitTextMatch =
    /(?:^|\n)\s*UNIT TEXT\s*:?\s*([\s\S]*?)(?=\n\s*(?:Question\s+\d+|Sentence\s+\d+|Target Words|Target Sentences|Target Blanks)\s*:?\s*|\s*$)/i.exec(
      normalizedSourceText,
    );

  if (unitTextMatch) {
    return normalizeImportedTextBlock(unitTextMatch[1]);
  }

  const firstQuestionMatch =
    /(?:^|\n)\s*Question\s+\d+\s*:?\s*/im.exec(normalizedSourceText);

  if (!firstQuestionMatch) {
    return "";
  }

  const preQuestionLines = normalizedSourceText
    .slice(0, firstQuestionMatch.index)
    .split(/\n+/)
    .map((line) => String(line || "").trim())
    .filter(Boolean);

  if (preQuestionLines.length <= 1) {
    return "";
  }

  return normalizeImportedTextBlock(preQuestionLines.slice(1).join("\n"));
}

function splitImportedQuestionBlocks(sourceText) {
  const normalizedSourceText = String(sourceText || "");
  const questionPattern = /(?:^|\n)\s*Question\s+(\d+)\s*:?\s*/gim;
  const matches = [];
  let match;

  while ((match = questionPattern.exec(normalizedSourceText)) !== null) {
    matches.push({
      number: Number(match[1]),
      index: match.index,
      contentStart: questionPattern.lastIndex,
    });
  }

  return matches.map((item, index) => {
    const nextIndex =
      index + 1 < matches.length ? matches[index + 1].index : normalizedSourceText.length;

    return {
      number: item.number,
      body: normalizeImportedTextBlock(
        normalizedSourceText.slice(item.contentStart, nextIndex),
      ),
    };
  });
}

function extractImportedQuestionSections(questionBody) {
  const normalizedBody = String(questionBody || "");
  const labelPattern =
    /(?:^|\n)\s*(Learn First|Prompt|Options|Correct Answer|Explanation|Expected Answer|Minimum Word Count)[ \t]*:?[ \t]*/gim;
  const matches = [];
  let match;

  while ((match = labelPattern.exec(normalizedBody)) !== null) {
    matches.push({
      label: String(match[1] || "").trim().toLowerCase(),
      start: match.index,
      contentStart: labelPattern.lastIndex,
    });
  }

  return matches.reduce((sections, item, index) => {
    const nextStart =
      index + 1 < matches.length ? matches[index + 1].start : normalizedBody.length;
    return {
      ...sections,
      [item.label]: normalizeImportedTextBlock(
        normalizedBody.slice(item.contentStart, nextStart),
      ),
    };
  }, {});
}

function parseImportedOptionList(rawOptions) {
  const optionsByLetter = new Map();
  const optionLines = String(rawOptions || "")
    .split(/\n+/)
    .map((line) => String(line || "").trim())
    .filter(Boolean);

  for (const line of optionLines) {
    const lineMatch = /^([A-D])[\).:\-]\s*(.+)$/i.exec(line);

    if (!lineMatch) {
      continue;
    }

    optionsByLetter.set(
      lineMatch[1].trim().toUpperCase(),
      normalizeImportedTextBlock(lineMatch[2]),
    );
  }

  if (optionsByLetter.size < 4) {
    const compactOptionsText = String(rawOptions || "")
      .replace(/\n+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    const inlinePattern = /([A-D])[\).:\-]\s*([\s\S]*?)(?=(?:\s+[A-D][\).:\-]\s)|$)/gi;
    let inlineMatch;

    while ((inlineMatch = inlinePattern.exec(compactOptionsText)) !== null) {
      const optionLetter = inlineMatch[1].trim().toUpperCase();

      if (optionsByLetter.has(optionLetter)) {
        continue;
      }

      optionsByLetter.set(
        optionLetter,
        normalizeImportedTextBlock(inlineMatch[2]),
      );
    }
  }

  return ["A", "B", "C", "D"].map((letter) => optionsByLetter.get(letter) || "");
}

function resolveImportedCorrectIndex(correctAnswer, options) {
  const normalizedAnswer = normalizeImportedTextBlock(correctAnswer);

  if (!normalizedAnswer) {
    return -1;
  }

  const leadingLetterMatch =
    /^(?:option\s+)?\(?([A-D])\)?(?:[\).:\-]|\s|$)/i.exec(normalizedAnswer);

  if (leadingLetterMatch) {
    return ["A", "B", "C", "D"].indexOf(leadingLetterMatch[1].toUpperCase());
  }

  const resolvedIndex = options.findIndex(
    (option) => normalizeForMatch(option) === normalizeForMatch(normalizedAnswer),
  );

  return resolvedIndex;
}

function resolveImportedTheoryExpectedAnswer({ sections, options }) {
  const explicitExpectedAnswer = normalizeImportedTextBlock(
    sections["expected answer"],
  );

  if (explicitExpectedAnswer) {
    return explicitExpectedAnswer;
  }

  const correctIndex = resolveImportedCorrectIndex(sections["correct answer"], options);

  if (correctIndex >= 0 && correctIndex < options.length) {
    return options[correctIndex];
  }

  return normalizeImportedTextBlock(sections["correct answer"]);
}

function parseImportedMinimumWordCount(value) {
  const match = String(value || "").match(/\d+/);

  if (!match) {
    return null;
  }

  return Number(match[0]);
}

function parseImportedWordRange(value) {
  const normalized = String(value || "")
    .replace(/[–—]/g, "-")
    .trim();
  const rangeMatch = normalized.match(/(\d+)\s*-\s*(\d+)/);

  if (rangeMatch) {
    const first = Number(rangeMatch[1]);
    const second = Number(rangeMatch[2]);
    return {
      min: Math.min(first, second),
      max: Math.max(first, second),
    };
  }

  const singleValue = parseImportedMinimumWordCount(normalized);
  if (singleValue == null) {
    return null;
  }

  return {
    min: singleValue,
    max: singleValue,
  };
}

function splitImportedEssaySentenceBlocks(sourceText) {
  const normalizedSourceText = String(sourceText || "");
  const sentencePattern =
    /(?:^|\n)\s*Sentence\s+(\d+)(?:\s*[·:\-]\s*([^\n]+))?\s*/gim;
  const matches = [];
  let match;

  while ((match = sentencePattern.exec(normalizedSourceText)) !== null) {
    matches.push({
      number: Number(match[1]),
      role: normalizeImportedTextBlock(match[2]),
      index: match.index,
      contentStart: sentencePattern.lastIndex,
    });
  }

  return matches.map((item, index) => {
    const nextIndex =
      index + 1 < matches.length ? matches[index + 1].index : normalizedSourceText.length;

    return {
      number: item.number,
      role: item.role,
      body: normalizeImportedTextBlock(
        normalizedSourceText.slice(item.contentStart, nextIndex),
      ),
    };
  });
}

function extractImportedEssaySentenceSections(sentenceBody) {
  const normalizedBody = String(sentenceBody || "");
  const labelPattern =
    /(?:^|\n)\s*(Unit Text|Learn First Title|Learn First Bullet\s+\d+|Sentence Preview|Blank\s+\d+)[ \t]*:?[ \t]*/gim;
  const matches = [];
  let match;

  while ((match = labelPattern.exec(normalizedBody)) !== null) {
    matches.push({
      label: String(match[1] || "").trim(),
      normalizedLabel: String(match[1] || "").trim().toLowerCase(),
      start: match.index,
      contentStart: labelPattern.lastIndex,
    });
  }

  return matches.reduce(
    (sections, item, index) => {
      const nextStart =
        index + 1 < matches.length ? matches[index + 1].start : normalizedBody.length;
      const content = normalizeImportedTextBlock(
        normalizedBody.slice(item.contentStart, nextStart),
      );

      if (item.normalizedLabel === "unit text") {
        return {
          ...sections,
          unitText: content,
        };
      }

      if (item.normalizedLabel === "learn first title") {
        return {
          ...sections,
          learnFirstTitle: content,
        };
      }

      if (item.normalizedLabel.startsWith("learn first bullet")) {
        return {
          ...sections,
          learnFirstBullets: [...sections.learnFirstBullets, content],
        };
      }

      if (item.normalizedLabel === "sentence preview") {
        return {
          ...sections,
          sentencePreview: content,
        };
      }

      if (item.normalizedLabel.startsWith("blank ")) {
        return {
          ...sections,
          blankBlocks: [
            ...sections.blankBlocks,
            {
              number:
                parseImportedMinimumWordCount(item.normalizedLabel) ||
                sections.blankBlocks.length + 1,
              body: content,
            },
          ],
        };
      }

      return sections;
    },
    {
      unitText: "",
      learnFirstTitle: "",
      learnFirstBullets: [],
      sentencePreview: "",
      blankBlocks: [],
    },
  );
}

function extractImportedEssayBlankSections(blankBody) {
  const normalizedBody = String(blankBody || "");
  const labelPattern = /(?:^|\n)\s*(Hint|Correct Answer)[ \t]*:?[ \t]*/gim;
  const matches = [];
  let match;

  while ((match = labelPattern.exec(normalizedBody)) !== null) {
    matches.push({
      label: String(match[1] || "").trim().toLowerCase(),
      start: match.index,
      contentStart: labelPattern.lastIndex,
    });
  }

  return matches.reduce((sections, item, index) => {
    const nextStart =
      index + 1 < matches.length ? matches[index + 1].start : normalizedBody.length;

    return {
      ...sections,
      [item.label]: normalizeImportedTextBlock(
        normalizedBody.slice(item.contentStart, nextStart),
      ),
    };
  }, {});
}

function resolveImportedCorrectOption(correctAnswer, options) {
  const correctIndex = resolveImportedCorrectIndex(correctAnswer, options);

  if (!Number.isInteger(correctIndex) || correctIndex < 0 || correctIndex > 3) {
    return "";
  }

  return ["A", "B", "C", "D"][correctIndex];
}

function buildImportedUnitTextFallbackFromEssaySentences(sentences) {
  const uniqueSections = [];

  for (const sentence of Array.isArray(sentences) ? sentences : []) {
    const explicitUnitText = normalizeImportedTextBlock(sentence?.unitText);
    if (explicitUnitText && !uniqueSections.includes(explicitUnitText)) {
      uniqueSections.push(explicitUnitText);
    }
  }

  if (uniqueSections.length > 0) {
    return uniqueSections.join("\n\n").trim();
  }

  for (const sentence of Array.isArray(sentences) ? sentences : []) {
    const bullets = Array.isArray(sentence?.learnFirstBullets)
      ? sentence.learnFirstBullets
      : [];
    for (const bullet of bullets) {
      const normalizedBullet = normalizeImportedTextBlock(bullet);
      if (!normalizedBullet || uniqueSections.includes(normalizedBullet)) {
        continue;
      }
      uniqueSections.push(normalizedBullet);
    }
  }

  return uniqueSections.join("\n\n").trim();
}

// WHY: Review fields are transient UI data, never persisted as a mission. Both
// file and paste use the same section/option parsers; incomplete fields remain
// visible for a teacher to repair before the existing import/save validation.
function importedReviewField(label, prefix, value) {
  return { label, prefix, value: String(value || "") };
}

function parseImportedEssayDraftFromText({
  sourceText,
  parsedTitle,
  unitText,
  essayMode,
  reviewFields,
}) {
  const sentenceBlocks = splitImportedEssaySentenceBlocks(sourceText);
  const errors = [];
  const parsedSentences = [];
  let usedLearningFallbackForUnitText = false;

  if (sentenceBlocks.length === 0) {
    errors.push(
      "No structured Sentence sections were found in the uploaded file.",
    );
  }

  for (const sentenceBlock of sentenceBlocks) {
    const sentenceLabel =
      `Sentence ${sentenceBlock.number || parsedSentences.length + 1}`;
    const sections = extractImportedEssaySentenceSections(sentenceBlock.body);
    const learnFirstTitle =
      normalizeImportedTextBlock(sections.learnFirstTitle) || "LEARN FIRST";
    const learnFirstBullets = sections.learnFirstBullets
      .map((bullet) => normalizeImportedTextBlock(bullet))
      .filter(Boolean);
    const sentencePreview = normalizeImportedTextBlock(sections.sentencePreview);
    reviewFields.push(
      importedReviewField(`${sentenceLabel} · Role`, `${sentenceLabel}:`, sentenceBlock.role),
      importedReviewField(`${sentenceLabel} · Unit text`, "Unit Text:", sections.unitText),
      importedReviewField(`${sentenceLabel} · Learn First title`, "Learn First Title:", sections.learnFirstTitle),
      ...Array.from({ length: Math.max(3, learnFirstBullets.length) }, (_, index) =>
        importedReviewField(`${sentenceLabel} · Learn First bullet ${index + 1}`,
          `Learn First Bullet ${index + 1}:`, learnFirstBullets[index])),
      importedReviewField(`${sentenceLabel} · Sentence Preview`, "Sentence Preview:", sentencePreview),
    );
    for (const blank of sections.blankBlocks.length ? sections.blankBlocks : [{ number: 1, body: "" }]) {
      const blankSections = extractImportedEssayBlankSections(blank.body);
      const options = parseImportedOptionList(blank.body);
      reviewFields.push(
        importedReviewField(`${sentenceLabel} · Blank ${blank.number} hint`,
          `Blank ${blank.number}:\nHint:`, String(blankSections.hint || "").split(/\n\s*A[).:\-]/)[0]),
        ...options.map((value, index) => importedReviewField(
          `${sentenceLabel} · Blank ${blank.number} option ${"ABCD"[index]}`, `${"ABCD"[index]})`, value)),
        importedReviewField(`${sentenceLabel} · Blank ${blank.number} correct answer`,
          "Correct Answer:", blankSections["correct answer"]),
      );
    }


    if (learnFirstBullets.length < 3) {
      errors.push(`${sentenceLabel} needs at least 3 Learn First bullets.`);
      continue;
    }

    if (!sentencePreview) {
      errors.push(`${sentenceLabel} is missing Sentence Preview.`);
      continue;
    }

    if (!sections.blankBlocks.length) {
      errors.push(`${sentenceLabel} needs at least one Blank section.`);
      continue;
    }

    const blankEntries = [];
    let hasBlankError = false;

    for (const blankBlock of sections.blankBlocks) {
      const blankLabel =
        `${sentenceLabel} blank ${blankBlock.number || blankEntries.length + 1}`;
      const blankSections = extractImportedEssayBlankSections(blankBlock.body);
      const options = parseImportedOptionList(blankBlock.body);
      const correctOption = resolveImportedCorrectOption(
        blankSections["correct answer"],
        options,
      );

      if (options.length !== 4 || options.some((option) => !option)) {
        errors.push(`${blankLabel} needs exactly four imported answer options.`);
        hasBlankError = true;
        continue;
      }

      if (!correctOption) {
        errors.push(`${blankLabel} is missing a usable Correct Answer.`);
        hasBlankError = true;
        continue;
      }

      blankEntries.push({
        type: "blank",
        blankId: `s${sentenceBlock.number || parsedSentences.length + 1}b${
          blankBlock.number || blankEntries.length + 1
        }`,
        hint: normalizeImportedTextBlock(blankSections.hint),
        options: {
          A: options[0],
          B: options[1],
          C: options[2],
          D: options[3],
        },
        correctOption,
      });
    }

    if (hasBlankError) {
      continue;
    }

    const previewParts = sentencePreview
      .split(/(_{2,})/)
      .filter((part) => String(part || "").length > 0);
    const placeholderCount = previewParts.filter((part) => /^_{2,}$/.test(part)).length;

    if (placeholderCount !== blankEntries.length) {
      errors.push(
        `${sentenceLabel} has ${placeholderCount} preview blank${
          placeholderCount === 1 ? "" : "s"
        } but ${blankEntries.length} imported Blank section${
          blankEntries.length === 1 ? "" : "s"
        }.`,
      );
      continue;
    }

    const parts = [];
    let blankCursor = 0;

    for (const part of previewParts) {
      if (/^_{2,}$/.test(part)) {
        parts.push(blankEntries[blankCursor]);
        blankCursor += 1;
        continue;
      }

      parts.push({
        type: "text",
        value: part,
      });
    }

    parsedSentences.push({
      id: `s${sentenceBlock.number || parsedSentences.length + 1}`,
      role:
        normalizeImportedTextBlock(sentenceBlock.role) ||
        `sentence_${sentenceBlock.number || parsedSentences.length + 1}`,
      unitText: normalizeImportedTextBlock(sections.unitText),
      learnFirstTitle,
      learnFirstBullets,
      parts,
    });
  }

  if (!unitText && parsedSentences.length > 0) {
    unitText = buildImportedUnitTextFallbackFromEssaySentences(parsedSentences);
    usedLearningFallbackForUnitText = unitText.length > 0;
  }

  if (!unitText) {
    errors.push(
      "No UNIT TEXT section was found before the imported essay draft.",
    );
  }

  const normalizedEssayMode = normalizeEssayMode(essayMode || "NORMAL");
  const defaultWordRange = parseImportedWordRange(
    /(?:^|\n)\s*Target Words\s*:?\s*([^\n]+)/im.exec(String(sourceText || ""))?.[1],
  ) || {
    min: 80,
    max: 120,
  };
  const explicitTargetSentenceCount = parseImportedMinimumWordCount(
    /(?:^|\n)\s*Target Sentences\s*:?\s*([^\n]+)/im.exec(String(sourceText || ""))?.[1],
  );
  const explicitTargetBlankCount = parseImportedMinimumWordCount(
    /(?:^|\n)\s*Target Blanks\s*:?\s*([^\n]+)/im.exec(String(sourceText || ""))?.[1],
  );
  const actualBlankCount = parsedSentences.reduce(
    (total, sentence) =>
      total +
      sentence.parts.filter((part) => part && part.type === "blank").length,
    0,
  );
  const targetSentenceCount =
    explicitTargetSentenceCount || parsedSentences.length;
  const targetBlankCount = explicitTargetBlankCount || actualBlankCount;

  if (
    explicitTargetSentenceCount &&
    parsedSentences.length > 0 &&
    explicitTargetSentenceCount !== parsedSentences.length
  ) {
    errors.push(
      `Target Sentences says ${explicitTargetSentenceCount}, but ${parsedSentences.length} sentence sections were imported.`,
    );
  }

  if (
    explicitTargetBlankCount &&
    actualBlankCount > 0 &&
    explicitTargetBlankCount !== actualBlankCount
  ) {
    errors.push(
      `Target Blanks says ${explicitTargetBlankCount}, but ${actualBlankCount} blanks were imported from the file.`,
    );
  }

  return {
    title: parsedTitle,
    reviewFields,
    unitText,
    questions: [],
    draftJson:
      errors.length === 0
        ? {
            type: "ESSAY_BUILDER",
            mode: normalizedEssayMode,
            targets: {
              targetWordMin: defaultWordRange.min,
              targetWordMax: defaultWordRange.max,
              targetSentenceCount,
              targetBlankCount,
            },
            sentences: parsedSentences.map((sentence) => ({
              id: sentence.id,
              role: sentence.role,
              learnFirst: {
                title: sentence.learnFirstTitle,
                bullets: sentence.learnFirstBullets,
              },
              parts: sentence.parts,
            })),
          }
        : null,
    questionBlockCount: sentenceBlocks.length,
    structuredBlockCount: sentenceBlocks.length,
    structuredBlockLabel: "sentence",
    importedItemCount: parsedSentences.length,
    usedLearningFallbackForUnitText,
    errors: dedupeTextList(errors),
  };
}

function buildImportedUnitTextFallbackFromQuestions(questions) {
  const uniqueLearningBlocks = [];

  for (const question of Array.isArray(questions) ? questions : []) {
    const learningText = normalizeImportedTextBlock(question?.learningText);

    if (!learningText || uniqueLearningBlocks.includes(learningText)) {
      continue;
    }

    uniqueLearningBlocks.push(learningText);
  }

  return uniqueLearningBlocks.join("\n\n").trim();
}

function parseImportedMissionFromText({ sourceText, draftFormat, essayMode }) {
  const normalizedDraftFormat = normalizeDraftFormat(draftFormat);
  const parsedTitle = extractImportedMissionTitle(sourceText);
  const reviewFields = [
    importedReviewField("Assessment title", "", parsedTitle),
    importedReviewField("Unit text", "UNIT TEXT:", extractImportedUnitText(sourceText)),
  ];
  if (normalizedDraftFormat === "ESSAY_BUILDER") {
    for (const label of ["Target Words", "Target Sentences", "Target Blanks"]) {
      const value = new RegExp(`(?:^|\\n)\\s*${label}\\s*:?\\s*([^\\n]+)`, "im").exec(sourceText)?.[1];
      reviewFields.push(importedReviewField(label, `${label}:`, value));
    }
  }

  let unitText = extractImportedUnitText(sourceText);
  const questionBlocks = splitImportedQuestionBlocks(sourceText);
  const parsedQuestions = [];
  const errors = [];
  let usedLearningFallbackForUnitText = false;

  if (normalizedDraftFormat === "ESSAY_BUILDER") {
    return parseImportedEssayDraftFromText({
      sourceText,
      parsedTitle,
      unitText,
      essayMode,
      reviewFields,
    });
  }

  if (questionBlocks.length === 0) {
    errors.push(
      "No structured Question sections were found in the uploaded file.",
    );
  }

  for (const questionBlock of questionBlocks) {
    const questionLabel = `Question ${questionBlock.number || parsedQuestions.length + 1}`;
    const sections = extractImportedQuestionSections(questionBlock.body);
    const learningText = normalizeImportedTextBlock(sections["learn first"]);
    const prompt = normalizeImportedTextBlock(sections.prompt);
    const explanation = normalizeImportedTextBlock(sections.explanation);
    reviewFields.push(
      importedReviewField(`${questionLabel} · Learn First`, `${questionLabel}:\nLearn First:`, learningText),
      importedReviewField(`${questionLabel} · Prompt`, "Prompt:", prompt),
    );
    if (normalizedDraftFormat === "THEORY") {
      reviewFields.push(
        importedReviewField(`${questionLabel} · Expected Answer`, "Expected Answer:",
          resolveImportedTheoryExpectedAnswer({ sections, options: parseImportedOptionList(sections.options) })),
        importedReviewField(`${questionLabel} · Minimum Word Count`, "Minimum Word Count:", sections["minimum word count"] || "12"),
      );
    } else {
      reviewFields.push(...parseImportedOptionList(sections.options).map((value, index) =>
        importedReviewField(`${questionLabel} · Option ${"ABCD"[index]}`,
          `${index === 0 ? "Options:\n" : ""}${"ABCD"[index]})`, value)));
      reviewFields.push(importedReviewField(`${questionLabel} · Correct Answer`, "Correct Answer:", sections["correct answer"]));
    }
    reviewFields.push(importedReviewField(`${questionLabel} · Explanation`, "Explanation:", explanation));


    if (!learningText) {
      errors.push(`${questionLabel} is missing Learn First.`);
      continue;
    }

    if (!prompt) {
      errors.push(`${questionLabel} is missing Prompt.`);
      continue;
    }

    if (normalizedDraftFormat === "THEORY") {
      const options = parseImportedOptionList(sections.options);
      const expectedAnswer = resolveImportedTheoryExpectedAnswer({
        sections,
        options,
      });
      const minimumWordCount =
        parseImportedMinimumWordCount(sections["minimum word count"]) || 12;

      if (!expectedAnswer) {
        errors.push(
          `${questionLabel} is missing Expected Answer or Correct Answer.`,
        );
        continue;
      }

      parsedQuestions.push({
        answerMode: "short_answer",
        learningText,
        prompt,
        options: [],
        correctIndex: -1,
        explanation,
        expectedAnswer,
        minWordCount: minimumWordCount,
      });
      continue;
    }

    const options = parseImportedOptionList(sections.options);
    if (options.length !== 4 || options.some((option) => !option)) {
      errors.push(`${questionLabel} needs exactly four imported answer options.`);
      continue;
    }

    const correctIndex = resolveImportedCorrectIndex(
      sections["correct answer"],
      options,
    );

    if (!Number.isInteger(correctIndex) || correctIndex < 0 || correctIndex > 3) {
      errors.push(`${questionLabel} is missing a usable Correct Answer.`);
      continue;
    }

    parsedQuestions.push({
      learningText,
      prompt,
      options,
      correctIndex,
      explanation,
    });
  }

  if (!unitText && parsedQuestions.length > 0) {
    // WHY: Some imported classroom exports contain question blocks only. Using
    // the uploaded Learn First content is safer than leaving Unit text empty,
    // and still keeps Populate draft as a pure file import with no AI rewrite.
    unitText = buildImportedUnitTextFallbackFromQuestions(parsedQuestions);
    usedLearningFallbackForUnitText = unitText.length > 0;
  }

  if (!unitText) {
    // WHY: Imported drafts still need a clean unit-text area so teachers can
    // review exactly what teaching content was parsed out of the upload.
    errors.push(
      "No UNIT TEXT section was found before the imported questions.",
    );
  }

  let normalizedQuestions = [];

  if (errors.length === 0 && parsedQuestions.length > 0) {
    try {
      normalizedQuestions = normalizeQuestions(parsedQuestions, {
        draftFormat: normalizedDraftFormat,
      });
    } catch (error) {
      errors.push(
        String(error?.message || "The imported draft could not be validated."),
      );
    }
  }

  return {
    title: parsedTitle,
    reviewFields,
    unitText,
    questions: normalizedQuestions,
    draftJson: null,
    questionBlockCount: questionBlocks.length,
    structuredBlockCount: questionBlocks.length,
    structuredBlockLabel: "question",
    importedItemCount: normalizedQuestions.length,
    usedLearningFallbackForUnitText,
    errors: dedupeTextList(errors),
  };
}

function buildImportedDraftReadiness({ parsedDraft, draftFormat }) {
  const normalizedDraftFormat = normalizeDraftFormat(draftFormat);
  const detectedSignals = [];
  const warningNotes = [];
  const missingRequirements = dedupeTextList(parsedDraft.errors);
  const importedQuestionCount =
    normalizedDraftFormat === "ESSAY_BUILDER"
      ? Number(
          parsedDraft.importedItemCount ||
            parsedDraft?.draftJson?.targets?.targetSentenceCount ||
            (Array.isArray(parsedDraft?.draftJson?.sentences)
              ? parsedDraft.draftJson.sentences.length
              : 0),
        )
      : parsedDraft.questions.length;
  const hasMissingRequirements = missingRequirements.length > 0;
  const structuredBlockCount = Number(
    parsedDraft.structuredBlockCount || parsedDraft.questionBlockCount || 0,
  );
  const structuredBlockLabel =
    normalizedDraftFormat === "ESSAY_BUILDER"
      ? "sentence"
      : parsedDraft.structuredBlockLabel || "question";
  const importedItemLabel =
    normalizedDraftFormat === "ESSAY_BUILDER"
      ? "essay sentence"
      : normalizedDraftFormat === "THEORY"
      ? "theory"
      : "question";

  if (parsedDraft.unitText) {
    detectedSignals.push(
      `Unit text section detected (${countWords(parsedDraft.unitText)} words).`,
    );
  }

  if (structuredBlockCount > 0) {
    detectedSignals.push(
      `${structuredBlockCount} structured ${structuredBlockLabel} block${
        structuredBlockCount === 1 ? "" : "s"
      } detected.`,
    );
  }

  if (parsedDraft.usedLearningFallbackForUnitText) {
    warningNotes.push(
      "No separate UNIT TEXT section was found, so Unit text was rebuilt from the imported Learn First content.",
    );
  }

  if (importedQuestionCount > 0 && !hasMissingRequirements) {
    detectedSignals.push(
      `${importedQuestionCount} ${importedItemLabel} draft item${
        importedQuestionCount === 1 ? "" : "s"
      } imported without AI.`,
    );
  }

  if (importedQuestionCount > 0 && hasMissingRequirements) {
    // WHY: Populate draft is a strict file import. If any question block is
    // incomplete, the teacher should see that nothing was populated yet rather
    // than reading a partial-success message.
    warningNotes.push(
      "Some question sections were readable, but no draft was populated because the import file is incomplete.",
    );
  }

  if (
    structuredBlockCount > 0 &&
    importedQuestionCount > 0 &&
    structuredBlockCount !== importedQuestionCount &&
    missingRequirements.length === 0
  ) {
    warningNotes.push(
      `The imported file included extra ${structuredBlockLabel} text that was not needed after validation.`,
    );
  }

  const status = hasMissingRequirements ? "needs_attention" : "ready";
  const summary =
    status === "ready"
      ? normalizedDraftFormat === "ESSAY_BUILDER"
        ? "The uploaded file was parsed directly into an essay draft without AI."
        : normalizedDraftFormat === "THEORY"
        ? "The uploaded file was parsed directly into a theory draft without AI."
        : "The uploaded file was parsed directly into a question draft without AI."
      : structuredBlockCount === 0
      ? normalizedDraftFormat === "ESSAY_BUILDER"
        ? "Populate draft could not find a structured essay sentence set in this file, so no draft was imported."
        : "Populate draft could not find a structured question set in this file, so no draft was imported."
      : importedQuestionCount > 0
      ? normalizedDraftFormat === "ESSAY_BUILDER"
        ? "Populate draft stopped because at least one imported sentence section was incomplete, so no draft was populated."
        : "Populate draft stopped because at least one imported question section was incomplete, so no draft was populated."
      : "Populate draft could not import this file cleanly, so no draft was populated.";

  return {
    status,
    summary,
    detectedSignals: dedupeTextList(detectedSignals),
    missingRequirements,
    warningNotes: dedupeTextList(warningNotes),
  };
}

function buildImportedUnitPlan({
  subjectName,
  payload,
  draftFormat,
  parsedDraft,
}) {
  const normalizedDraftFormat = normalizeDraftFormat(draftFormat);
  const importedQuestionCount =
    normalizedDraftFormat === "ESSAY_BUILDER"
      ? Number(
          parsedDraft.importedItemCount ||
            parsedDraft?.draftJson?.targets?.targetSentenceCount ||
            (Array.isArray(parsedDraft?.draftJson?.sentences)
              ? parsedDraft.draftJson.sentences.length
              : 0),
        )
      : parsedDraft.questions.length;
  const fallbackQuestionCount =
    normalizedDraftFormat === "ESSAY_BUILDER"
      ? 10
      : normalizedDraftFormat === "THEORY"
      ? THEORY_QUESTION_COUNT_MIN
      : 5;
  const suggestedQuestionCount =
    importedQuestionCount > 0
      ? importedQuestionCount
      : fallbackQuestionCount;

  return {
    unitTitle: parsedDraft.title || `${subjectName} imported draft`,
    unitSummary:
      importedQuestionCount > 0
        ? "Imported directly from the uploaded file without AI rewriting."
        : "Uploaded file extracted for direct draft import review.",
    keyPoints: dedupeTextList([
      parsedDraft.unitText
        ? "Unit text section detected from the uploaded file."
        : "",
      Number(parsedDraft.structuredBlockCount || parsedDraft.questionBlockCount || 0) > 0
        ? `${Number(parsedDraft.structuredBlockCount || parsedDraft.questionBlockCount || 0)} structured ${
            normalizedDraftFormat === "ESSAY_BUILDER" ? "sentence" : "question"
          } blocks detected.`
        : "",
      importedQuestionCount > 0
        ? `${importedQuestionCount} draft items validated for direct import.`
        : "",
    ]).slice(0, 6),
    suggestedMissionTitle:
      String(payload.title || "").trim() ||
      parsedDraft.title ||
      `${subjectName} Mission`,
    suggestedTeacherNote: "",
    suggestedQuestionCount,
    suggestedXpReward: resolveMissionRewardPolicy({
      draftFormat: normalizedDraftFormat,
      questionCount: suggestedQuestionCount,
    }).xpReward,
    aiModel: null,
  };
}

async function buildImportedMissionFromSource({
  teacherId,
  subject,
  extractedSource,
  payload,
  parsedDraft,
}) {
  const studentId = String(payload.studentId || "").trim();
  const targetDate = String(payload.targetDate || "").trim();

  if (!studentId || !targetDate) {
    return null;
  }

  const draftFormat = normalizeDraftFormat(payload.draftFormat);
  const normalizedTaskCodes = parseTaskCodeUploadField(payload.taskCodes);
  assertNewBusinessTaskFocus({
    subjectName: subject.name,
    taskCodes: normalizedTaskCodes,
  });
  const difficulty =
    ["easy", "medium", "hard"].includes(String(payload.difficulty || "").trim().toLowerCase())
      ? String(payload.difficulty || "").trim().toLowerCase()
      : "medium";
  const availability = await assertTeacherOwnsScheduledLesson({
    teacherId,
    studentId,
    subjectId: String(subject._id),
    sessionType: String(payload.sessionType || "").trim().toLowerCase(),
    targetDate,
  });
  const missionDraftId = String(payload.missionDraftId || "").trim();
  const importedItemCount =
    draftFormat === "ESSAY_BUILDER"
      ? Number(
          parsedDraft.importedItemCount ||
            parsedDraft?.draftJson?.targets?.targetSentenceCount ||
            (Array.isArray(parsedDraft?.draftJson?.sentences)
              ? parsedDraft.draftJson.sentences.length
              : 0),
        )
      : parsedDraft.questions.length;
  const resolvedEssayMode =
    draftFormat === "ESSAY_BUILDER"
      ? normalizeEssayMode(
          payload.essayMode ||
            parsedDraft?.draftJson?.mode ||
            "NORMAL",
          { required: true },
        )
      : null;
  const assessmentCreationMetadata = missionDraftId
    ? { title: "", assessmentSequenceByTaskCode: {} }
    : await resolveAssessmentDraftCreationMetadata({
        teacherId,
        studentId,
        subjectId: String(subject._id),
        draftFormat,
        questionCount: importedItemCount,
        taskCodes: normalizedTaskCodes,
      });
  const title = missionDisplayName({
    title: assessmentCreationMetadata.title || String(payload.title || "").trim() || parsedDraft.title,
    type: draftFormat, taskCodes: normalizedTaskCodes,
    questionCount: importedItemCount, subject: subject.name,
  });
  const baseMission = {
    id: "",
    title,
    teacherNote: "",
    sourceUnitText: parsedDraft.unitText,
    sourceRawText: extractedSource.extractedText,
    draftFormat,
    essayMode: resolvedEssayMode,
    draftJson:
      draftFormat === "ESSAY_BUILDER" ? parsedDraft.draftJson || null : null,
    source: "bank",
    status: "draft",
    aiModel: "",
    sessionType: String(payload.sessionType || "").trim().toLowerCase(),
    availableOnDate: availability.availableOnDate,
    availableOnDay: availability.availableOnDay,
    difficulty,
    taskCodes: normalizedTaskCodes,
    assessmentSequenceByTaskCode:
      assessmentCreationMetadata.assessmentSequenceByTaskCode,
    sourceFileName: extractedSource.fileName,
    sourceFileType: extractedSource.mimeType,
    questions: draftFormat === "ESSAY_BUILDER" ? [] : parsedDraft.questions,
    subjectId: subject,
    createdAt: new Date(),
    publishedAt: null,
  };

  if (missionDraftId) {
    // WHY: Re-importing onto an existing draft should stay review-first. The
    // teacher still decides whether to save the imported content over the draft.
    return serializeMission(baseMission);
  }

  const [student, teacher] = await Promise.all([
    User.findOne({ _id: studentId, role: "student" }).lean(),
    User.findOne({ _id: teacherId, role: "teacher" }).lean(),
  ]);

  if (!student) {
    throw createError(404, "Student not found.");
  }

  if (!teacher) {
    throw createError(404, "Teacher not found.");
  }

  const certificationSnapshot = await loadMissionCertificationSnapshot({
    studentId: String(student._id),
    subjectId: String(subject._id),
  });

  const mission = await Mission.create({
    studentId: student._id,
    subjectId: subject._id,
    sessionType: baseMission.sessionType,
    title: baseMission.title,
    teacherNote: baseMission.teacherNote,
    sourceUnitText: baseMission.sourceUnitText,
    sourceRawText: baseMission.sourceRawText,
    draftFormat: baseMission.draftFormat,
    essayMode: baseMission.essayMode,
    draftJson: baseMission.draftJson,
    source: "bank",
    status: "draft",
    aiModel: "",
    availableOnDate: baseMission.availableOnDate,
    availableOnDay: baseMission.availableOnDay,
    difficulty: baseMission.difficulty,
    taskCodes: normalizedTaskCodes,
    taskFocusAssignedAt: resolveTaskFocusAssignedAt({
      taskCodes: normalizedTaskCodes,
    }),
    assessmentSequenceByTaskCode:
      baseMission.assessmentSequenceByTaskCode,
    ...certificationSnapshot,
    xpReward: resolveMissionRewardPolicy({
      draftFormat,
      questionCount: importedItemCount,
    }).xpReward,
    sourceFileName: baseMission.sourceFileName,
    sourceFileType: baseMission.sourceFileType,
    questions: baseMission.questions,
    createdBy: teacher._id,
  });

  const savedMission = await Mission.findById(mission._id)
    .populate("subjectId", "name icon color")
    .lean();

  return serializeMission(savedMission);
}

function buildMissionSourceReadinessSummary({
  status,
  missingRequirements,
  warningNotes,
  draftFormat,
}) {
  if (status === "ready" && warningNotes.length === 0) {
    if (draftFormat === "ESSAY_BUILDER") {
      return "The uploaded file is ready to prefill an essay-builder draft with Learn First guidance.";
    }

    if (draftFormat === "THEORY") {
      return "The uploaded file is ready to prefill a theory draft with Learn First guidance and teacher review answers.";
    }

    return "The uploaded file is ready to prefill a question draft with Learn First guidance.";
  }

  if (missingRequirements.length > 0) {
    return "The upload needs a few missing teaching details before it can reliably prefill the full draft.";
  }

  return "The upload is usable, but review the notes below before you publish the draft.";
}

function inspectUploadedMissionSource({
  sourceText,
  draftFormat,
  taskCodes,
}) {
  const normalizedDraftFormat = normalizeDraftFormat(draftFormat);
  const normalizedTaskCodes = normalizeTaskCodes(taskCodes);
  const detectedSignals = [];
  const missingRequirements = [];
  const warningNotes = [];
  const wordCount = countWords(sourceText);
  const sentenceCount = countSentenceLikeParts(sourceText);
  const questionSignalCount = countPatternMatches(
    sourceText,
    /(?:^|\n)\s*(?:q(?:uestion)?\s*\d+|[0-9]+\.)|[?]/gim,
  );
  const instructionSignalCount = countPatternMatches(
    sourceText,
    /\b(?:choose|select|explain|describe|state|identify|compare|write|complete|calculate|answer)\b/gi,
  );
  const optionSignalCount = countPatternMatches(
    sourceText,
    /(?:^|\n)\s*[A-D][\).:-]\s+\S+/gm,
  );

  if (wordCount >= 80) {
    detectedSignals.push(
      `Readable source text extracted (${wordCount} words).`,
    );
  }

  if (wordCount >= 120 && sentenceCount >= 3) {
    detectedSignals.push(
      "Enough teaching text was found to build Learn First guidance.",
    );
  } else {
    // WHY: Learn First must be grounded in real uploaded lesson content so the
    // mission does not test facts that were never taught first.
    missingRequirements.push(
      "Add more clear unit teaching text so Learn First can be written from the upload.",
    );
  }

  if (questionSignalCount > 0 || instructionSignalCount > 0) {
    detectedSignals.push(
      "Question or instruction cues were detected in the uploaded file.",
    );
  } else {
    warningNotes.push(
      "No clear question prompts or instructions were detected. Groq can still draft from the lesson text, but review every prompt carefully.",
    );
  }

  if (normalizedDraftFormat === "QUESTIONS" && optionSignalCount > 0) {
    detectedSignals.push(
      "Answer-option structure was detected for objective drafting.",
    );
  }

  if (normalizedDraftFormat === "QUESTIONS" && optionSignalCount === 0) {
    warningNotes.push(
      "No A/B/C/D answer options were detected. The answer choices will be drafted from the uploaded lesson text.",
    );
  }

  if (normalizedTaskCodes.length > 0) {
    const matchedTaskCodes = normalizedTaskCodes.filter((taskCode) =>
      new RegExp(`\\b${taskCode}\\b`, "i").test(sourceText),
    );

    if (matchedTaskCodes.length > 0) {
      detectedSignals.push(
        `Task-focus text detected for ${matchedTaskCodes.join(", ")}.`,
      );
    }

    if (matchedTaskCodes.length !== normalizedTaskCodes.length) {
      warningNotes.push(
        "Some selected task codes were not found in the uploaded text. Check the task focus before publishing.",
      );
    }
  }

  const dedupedMissingRequirements =
    dedupeTextList(missingRequirements);
  const dedupedWarningNotes = dedupeTextList(warningNotes);
  const status =
    dedupedMissingRequirements.length > 0 ? "needs_attention" : "ready";

  return {
    status,
    summary: buildMissionSourceReadinessSummary({
      status,
      missingRequirements: dedupedMissingRequirements,
      warningNotes: dedupedWarningNotes,
      draftFormat: normalizedDraftFormat,
    }),
    detectedSignals: dedupeTextList(detectedSignals),
    missingRequirements: dedupedMissingRequirements,
    warningNotes: dedupedWarningNotes,
  };
}

function normalizeQuestionCount(value, { draftFormat = "QUESTIONS" } = {}) {
  const parsed = Number(value);
  const normalizedDraftFormat = String(draftFormat || "QUESTIONS")
    .trim()
    .toUpperCase();

  if (!Number.isInteger(parsed)) {
    throw createError(400, "Question count must be a whole number.");
  }

  if (normalizedDraftFormat === "ESSAY_BUILDER") {
    // WHY: Essay builder does not use the question count contract, so the
    // request should not fail just because the teacher switched formats.
    return parsed > 0 ? parsed : 5;
  }

  if (normalizedDraftFormat === "THEORY") {
    if (
      parsed < THEORY_QUESTION_COUNT_MIN ||
      parsed > THEORY_QUESTION_COUNT_MAX
    ) {
      throw createError(400, "Theory question count must be between 2 and 5.");
    }

    return parsed;
  }

  if (![5, 8, 10].includes(parsed)) {
    throw createError(400, "Question count must be 5, 8, or 10.");
  }

  return parsed;
}

function normalizeTaskCodes(taskCodes) {
  if (taskCodes === undefined) {
    return [];
  }

  if (!Array.isArray(taskCodes)) {
    throw createError(400, "Task codes must be provided as an array.");
  }

  if (taskCodes.length > 8) {
    throw createError(400, "Select up to 8 task codes.");
  }

  const normalized = taskCodes
    .map((value) => String(value || "").trim().toUpperCase())
    .filter(Boolean);

  if (!normalized.every((value) => /^[PMD]\d+$/.test(value))) {
    throw createError(400, "Task codes must be like P1, P2, M1, or D1.");
  }

  return [...new Set(normalized)];
}

function isBusinessSubjectName(subjectName) {
  return String(subjectName || "").trim().toLowerCase() === "business";
}

function assertNewBusinessTaskFocus({ subjectName, taskCodes }) {
  if (isBusinessSubjectName(subjectName) && taskCodes.length === 0) {
    // WHY: Business pathway reporting must reflect the teacher's explicit
    // academic intent. The server must never infer P1/P2 from mission text.
    throw createError(
      400,
      "Choose at least one Task Focus for this Business mission.",
    );
  }
}

function resolveTaskFocusAssignedAt({
  taskCodes,
  existingAssignedAt = null,
}) {
  if (existingAssignedAt) {
    return existingAssignedAt;
  }

  // WHY: This marker identifies missions created or deliberately tagged in
  // the new workflow without applying a guessed calendar term to old history.
  return taskCodes.length > 0 ? getNow() : null;
}

function countAssessmentDraftsByTaskCode(drafts) {
  const counts = {};

  for (const draft of Array.isArray(drafts) ? drafts : []) {
    const taskCodes = Array.isArray(draft?.taskCodes)
      ? draft.taskCodes
          .map((value) => String(value || "").trim().toUpperCase())
          .filter((value) => /^[PMD]\d+$/.test(value))
      : [];

    // WHY: One assessment can target several codes under the existing task
    // focus rules, but duplicate values on one record must count only once.
    for (const taskCode of new Set(taskCodes)) {
      counts[taskCode] = Number(counts[taskCode] || 0) + 1;
    }
  }

  return counts;
}

async function listAssessmentDraftCounts(teacherId, studentId, subjectId, unitId) {
  const normalizedStudentId = String(studentId || "").trim();
  const normalizedSubjectId = String(subjectId || "").trim();

  if (!normalizedStudentId || !normalizedSubjectId) {
    throw createError(
      400,
      "Student and subject are required to count assessment drafts.",
    );
  }

  const assessmentDrafts = await Mission.find({
    createdBy: teacherId,
    studentId: normalizedStudentId,
    subjectId: normalizedSubjectId,
    ...(unitId !== undefined ? {unitId:unitId || null} : {}),
    status: "draft",
    // WHY: Archived assessments intentionally remain in A/B allocation
    // history so hiding a draft cannot silently create a replacement identity.
    draftFormat: "QUESTIONS",
    manualResultOnly: { $ne: true },
    "questions.9": { $exists: true },
    "questions.10": { $exists: false },
  })
    .select("taskCodes")
    .lean();

  return {
    counts: countAssessmentDraftsByTaskCode(assessmentDrafts),
    maxDraftsPerTaskCode: MAX_ASSESSMENT_DRAFTS_PER_TASK_CODE,
  };
}

async function resolveAssessmentDraftCreationMetadata({
  teacherId,
  studentId,
  subjectId,
  unitId,
  draftFormat,
  questionCount,
  taskCodes,
}) {
  const normalizedDraftFormat = normalizeDraftFormat(draftFormat);
  const normalizedTaskCodes = normalizeTaskCodes(taskCodes);
  const isAssessmentDraft =
    normalizedDraftFormat === "QUESTIONS" &&
    Number(questionCount) === ASSESSMENT_QUESTION_COUNT;

  if (!isAssessmentDraft || normalizedTaskCodes.length === 0) {
    return {
      title: "",
      assessmentSequenceByTaskCode: {},
    };
  }

  const availability = await listAssessmentDraftCounts(
    teacherId,
    studentId,
    subjectId,
    unitId,
  );
  const blockedTaskCodes = normalizedTaskCodes.filter(
    (taskCode) =>
      Number(availability.counts[taskCode] || 0) >=
      MAX_ASSESSMENT_DRAFTS_PER_TASK_CODE,
  );

  if (blockedTaskCodes.length > 0) {
    const existingCounts = blockedTaskCodes
      .map(
        (taskCode) =>
          `${taskCode} already has ${Number(
            availability.counts[taskCode] || 0,
          )} assessment drafts`,
      )
      .join("; ");
    // WHY: Assessment B is optional and count one is valid. Only a third (or
    // later legacy overflow) is rejected at the server-owned creation boundary.
    throw createError(
      409,
      `${existingCounts}. No additional assessment draft can be created for ${
        blockedTaskCodes.length === 1 ? "this task focus" : "these task focuses"
      }.`,
    );
  }

  const assessmentSequenceByTaskCode = normalizedTaskCodes.reduce(
    (sequences, taskCode) => ({
      ...sequences,
      [taskCode]: Number(availability.counts[taskCode] || 0) === 0 ? "A" : "B",
    }),
    {},
  );
  const title = normalizedTaskCodes
    .map(
      (taskCode) =>
        `${taskCode} Assessment ${assessmentSequenceByTaskCode[taskCode]}`,
    )
    .join(" + ");

  return {
    title,
    assessmentSequenceByTaskCode,
  };
}

function normalizeDraftFormat(value) {
  const normalized = String(value || "").trim().toUpperCase();

  if (!normalized) {
    return "QUESTIONS";
  }

  // WHY: Draft format must be explicit so the backend can safely switch
  // generation paths without guessing the teacher's intent.
  if (!["QUESTIONS", "THEORY", "ESSAY_BUILDER"].includes(normalized)) {
    throw createError(
      400,
      "Draft format must be QUESTIONS, THEORY, or ESSAY_BUILDER.",
    );
  }

  return normalized;
}

async function loadMissionCertificationSnapshot({ studentId, subjectId }) {
  const settingsContext =
    await subjectCertificationService.getStudentSubjectCertificationContext({
      studentId,
      subjectId,
    });

  return subjectCertificationService.buildMissionCertificationSnapshot(
    settingsContext,
  );
}

const ESSAY_MODE_OPTIONS = ["NORMAL", "STRETCH_15", "STRETCH_20"];

function normalizeEssayMode(value, { required = false } = {}) {
  const normalized = String(value || "").trim().toUpperCase();
  if (!normalized) {
    if (required) {
      throw createError(
        400,
        "essayMode is required when draftFormat is ESSAY_BUILDER.",
      );
    }
    return "NORMAL";
  }

  // WHY: Essay mode selects the teacher's fixed daily matrix workload, so only
  // approved mode keys can drive the AI generation prompt.
  if (!ESSAY_MODE_OPTIONS.includes(normalized)) {
    throw createError(
      400,
      "Essay mode must be NORMAL, STRETCH_15, or STRETCH_20.",
    );
  }

  return normalized;
}

function resolveUploadedDraftQuestionCount({
  requestedQuestionCount,
  suggestedQuestionCount,
  draftFormat,
}) {
  if (requestedQuestionCount !== undefined && requestedQuestionCount !== null) {
    const rawRequested = String(requestedQuestionCount).trim();
    if (rawRequested) {
      return Number(rawRequested);
    }
  }

  const normalizedDraftFormat = normalizeDraftFormat(draftFormat);
  if (normalizedDraftFormat === "THEORY") {
    return THEORY_QUESTION_COUNT_MAX;
  }

  return Number(suggestedQuestionCount || 5);
}

function buildTheoryQuestionsFromGenerated(questions) {
  return normalizeQuestions(
    (Array.isArray(questions) ? questions : []).map((question, index) => {
      const options = Array.isArray(question?.options)
        ? question.options.map((option) => String(option || "").trim())
        : [];
      const correctIndex = Number(question?.correctIndex);
      const correctAnswer = Number.isInteger(correctIndex) &&
          correctIndex >= 0 &&
          correctIndex < options.length
        ? options[correctIndex]
        : "";

      return {
        id: String(question?.id || `question-${index + 1}`).trim(),
        answerMode: "short_answer",
        learningText: String(
          question?.learningText || question?.explanation || "",
        ).trim(),
        prompt: String(question?.prompt || "").trim(),
        expectedAnswer: String(
          correctAnswer || question?.explanation || "",
        ).trim(),
        minWordCount: 12,
        explanation: String(question?.explanation || "").trim(),
        options: [],
        correctIndex: -1,
      };
    }),
    { draftFormat: "THEORY" },
  );
}

function normalizeQuestionLearningVideo(question, index) {
  const rawUrl = String(question?.learningVideoUrl || "").trim();
  const placement = normalizeLearningVideoPlacement(
    question?.learningVideoPlacement,
  );

  if (!rawUrl) {
    return {
      learningVideoUrl: "",
      learningVideoPlacement:
        placement || DEFAULT_LEARNING_VIDEO_PLACEMENT,
    };
  }

  // WHY: Only a parsed YouTube video ID may be persisted; arbitrary iframe
  // markup or unsupported hosts must never reach the student renderer.
  const parsedVideo = rawUrl.length <= 300
    ? parseYouTubeVideoUrl(rawUrl)
    : null;
  if (!parsedVideo) {
    throw createError(
      400,
      `Question ${index + 1} needs a valid YouTube learning-video URL.`,
    );
  }

  if (!placement) {
    throw createError(
      400,
      `Question ${index + 1} has an unsupported learning-video placement.`,
    );
  }

  return {
    learningVideoUrl: parsedVideo.canonicalUrl,
    learningVideoPlacement: placement,
  };
}

function normalizeQuestions(
  questions,
  { draftFormat = "QUESTIONS" } = {},
) {
  const normalizedDraftFormat = normalizeDraftFormat(draftFormat);

  if (!Array.isArray(questions) || questions.length < 1 || questions.length > 10) {
    throw createError(400, "Mission drafts must include between 1 and 10 questions.");
  }
  assertPictureBudget(questions);
  const questionIds = questions.map((question, index) =>
    String(question?.id || `question-${index + 1}`).trim(),
  );
  if (
    questionIds.some((id) => !id || id.length > 160) ||
    new Set(questionIds).size !== questionIds.length
  ) {
    // WHY: File evidence is keyed to this stable value. Duplicate or invalid
    // ids could make one upload appear against a different authored question.
    throw createError(400, "Mission questions must have unique stable ids.");
  }

  if (normalizedDraftFormat === "THEORY") {
    if (
      questions.length < THEORY_QUESTION_COUNT_MIN ||
      questions.length > THEORY_QUESTION_COUNT_MAX
    ) {
      throw createError(
        400,
        "Theory drafts must include between 2 and 5 questions.",
      );
    }

    return questions.map((question, index) => {
      const learningText = String(question?.learningText || "").trim();
      const prompt = String(question?.prompt || "").trim();
      const expectedAnswer = String(question?.expectedAnswer || "").trim();
      const minWordCount = Number(question?.minWordCount);
      const explanation = String(question?.explanation || "").trim();
      const learningVideo = normalizeQuestionLearningVideo(question, index);

      if (!learningText) {
        throw createError(
          400,
          `Theory question ${index + 1} needs Learn First guidance.`,
        );
      }

      if (!prompt) {
        throw createError(400, `Theory question ${index + 1} needs a prompt.`);
      }

      if (!expectedAnswer) {
        throw createError(
          400,
          `Theory question ${index + 1} needs an expected answer for teacher review.`,
        );
      }

      if (!Number.isInteger(minWordCount) || minWordCount < 1 || minWordCount > 500) {
        throw createError(
          400,
          `Theory question ${index + 1} needs a minimum word count between 1 and 500.`,
        );
      }

      return {
        id: questionIds[index],
        answerMode: "short_answer",
        learningText,
        ...learningVideo,
        ...normalizeQuestionImage(question),
        prompt,
        options: [],
        correctIndex: -1,
        explanation,
        expectedAnswer,
        minWordCount,
        allowStudentUpload: question?.allowStudentUpload === true,
      };
    });
  }

  return questions.map((question, index) => {
    const learningText = String(question?.learningText || "").trim();
    const prompt = String(question?.prompt || "").trim();
    const options = Array.isArray(question?.options)
      ? question.options.map((option) => String(option || "").trim())
      : [];
    const correctIndex = Number(question?.correctIndex);
    const explanation = String(question?.explanation || "").trim();
    const learningVideo = normalizeQuestionLearningVideo(question, index);

    if (!learningText) {
      throw createError(
        400,
        `Question ${index + 1} needs a short teaching note before the question.`,
      );
    }

    if (!prompt) {
      throw createError(400, `Question ${index + 1} needs a prompt.`);
    }

    if (options.length !== 4 || options.some((option) => !option)) {
      throw createError(
        400,
        `Question ${index + 1} needs exactly four answer options.`,
      );
    }

    if (options.some((option) => isPlaceholderOption(option))) {
      throw createError(
        400,
        `Question ${index + 1} needs full answer options, not placeholder letters.`,
      );
    }

    if (new Set(options.map(normalizeForMatch)).size !== 4) {
      throw createError(
        400,
        `Question ${index + 1} needs four distinct answer options.`,
      );
    }

    if (!Number.isInteger(correctIndex) || correctIndex < 0 || correctIndex > 3) {
      throw createError(
        400,
        `Question ${index + 1} must have a correct answer between 0 and 3.`,
      );
    }

    return {
      id: questionIds[index],
      answerMode: "multiple_choice",
      learningText,
      ...learningVideo,
      ...normalizeQuestionImage(question),
      prompt,
      options,
      correctIndex,
      explanation,
      expectedAnswer: "",
      minWordCount: 0,
      allowStudentUpload: question?.allowStudentUpload === true,
    };
  });
}

function copyMissionQuestion(question) {
  const questionId = String(question?.id || "");
  return {
    ...(questionId ? { id: questionId } : {}),
    answerMode: String(question?.answerMode || "multiple_choice"),
    learningText: String(question?.learningText || ""),
    ...(question?.imageDataUrl || question?.imageDescription
      ? normalizeQuestionImage(question) : {}),
    learningVideoUrl: String(question?.learningVideoUrl || ""),
    learningVideoPlacement: String(
      question?.learningVideoPlacement || DEFAULT_LEARNING_VIDEO_PLACEMENT,
    ),
    prompt: String(question?.prompt || ""),
    options: Array.isArray(question?.options)
      ? question.options.map((option) => String(option || ""))
      : [],
    correctIndex: Number(question?.correctIndex),
    explanation: String(question?.explanation || ""),
    expectedAnswer: String(question?.expectedAnswer || ""),
    minWordCount: Number(question?.minWordCount || 0),
    ...(question?.allowStudentUpload === true
      ? { allowStudentUpload: true }
      : {}),
  };
}

function shuffledCopy(items, random = Math.random) {
  const shuffled = [...items];

  for (let index = shuffled.length - 1; index > 0; index -= 1) {
    const randomValue = Number(random());
    const boundedRandom = Number.isFinite(randomValue)
      ? Math.min(Math.max(randomValue, 0), 0.999999999999)
      : 0;
    const replacementIndex = Math.floor(boundedRandom * (index + 1));
    [shuffled[index], shuffled[replacementIndex]] = [
      shuffled[replacementIndex],
      shuffled[index],
    ];
  }

  if (
    shuffled.length > 1 &&
    shuffled.every((item, index) => item === items[index])
  ) {
    // WHY: One bounded rotation guarantees a visible alternative without an
    // unbounded retry loop when randomness happens to return the same order.
    shuffled.push(shuffled.shift());
  }

  return shuffled;
}

function shuffleMissionQuestions(
  questions,
  {
    shuffleQuestionOrder = false,
    shuffleAnswerOptions = false,
    random = Math.random,
  } = {},
) {
  let copiedQuestions = (Array.isArray(questions) ? questions : []).map(
    copyMissionQuestion,
  );

  if (shuffleQuestionOrder) {
    // WHY: Each whole question object moves as one unit so its teaching text,
    // optional video, prompt, explanation, and correct answer stay together.
    copiedQuestions = shuffledCopy(copiedQuestions, random);
  }

  if (shuffleAnswerOptions) {
    copiedQuestions = copiedQuestions.map((question) => {
      if (
        question.answerMode === "short_answer" ||
        question.options.length < 2
      ) {
        return question;
      }

      const answerOptions = question.options.map((text, index) => ({
        text,
        isCorrect: index === question.correctIndex,
      }));
      const shuffledOptions = shuffledCopy(answerOptions, random);

      return {
        ...question,
        options: shuffledOptions.map((option) => option.text),
        // WHY: Correctness travels with the option value, then a new index is
        // derived for the persisted A/B/C/D order used by student scoring.
        correctIndex: shuffledOptions.findIndex((option) => option.isCorrect),
      };
    });
  }

  return copiedQuestions;
}

function cloneJsonValue(value) {
  if (value === undefined || value === null) {
    return null;
  }

  return JSON.parse(JSON.stringify(value));
}

function haveDraftOptionsChanged(previousQuestion, nextQuestion) {
  const previousOptions = Array.isArray(previousQuestion?.options)
    ? previousQuestion.options
    : [];
  const nextOptions = Array.isArray(nextQuestion?.options)
    ? nextQuestion.options
    : [];

  if (previousOptions.length !== nextOptions.length) {
    return true;
  }

  return nextOptions.some(
    (option, index) =>
      normalizeForMatch(option) !==
      normalizeForMatch(previousOptions[index]),
  );
}

function hasDraftCorrectAnswerChanged(previousQuestion, nextQuestion) {
  const previousOptions = Array.isArray(previousQuestion?.options)
    ? previousQuestion.options
    : [];
  const nextOptions = Array.isArray(nextQuestion?.options)
    ? nextQuestion.options
    : [];
  const previousCorrectIndex = Number(previousQuestion?.correctIndex);
  const nextCorrectIndex = Number(nextQuestion?.correctIndex);
  const previousCorrectAnswer =
    Number.isInteger(previousCorrectIndex) &&
    previousCorrectIndex >= 0 &&
    previousCorrectIndex < previousOptions.length ?
      previousOptions[previousCorrectIndex]
    : "";
  const nextCorrectAnswer =
    Number.isInteger(nextCorrectIndex) &&
    nextCorrectIndex >= 0 &&
    nextCorrectIndex < nextOptions.length ?
      nextOptions[nextCorrectIndex]
    : "";

  return (
    previousCorrectIndex !== nextCorrectIndex ||
    normalizeForMatch(previousCorrectAnswer) !==
      normalizeForMatch(nextCorrectAnswer)
  );
}

function enforceLearnFirstReviewDependencies(
  previousQuestions,
  nextQuestions,
  { draftFormat = "QUESTIONS" } = {},
) {
  const normalizedDraftFormat = normalizeDraftFormat(draftFormat);
  const compareCount = Math.min(
    Array.isArray(previousQuestions) ? previousQuestions.length : 0,
    Array.isArray(nextQuestions) ? nextQuestions.length : 0,
  );

  for (let index = 0; index < compareCount; index += 1) {
    const previousQuestion = previousQuestions[index] || {};
    const nextQuestion = nextQuestions[index] || {};
    const previousLearningText = normalizeForMatch(
      previousQuestion.learningText,
    );
    const nextLearningText = normalizeForMatch(nextQuestion.learningText);

    if (
      !previousLearningText ||
      !nextLearningText ||
      previousLearningText === nextLearningText
    ) {
      continue;
    }

    // WHY: Once the teaching note changes, the linked question must be revised
    // too, otherwise the student can see stale prompts and answers that no
    // longer match the updated instruction.
    if (
      normalizeForMatch(previousQuestion.prompt) ===
      normalizeForMatch(nextQuestion.prompt)
    ) {
      throw createError(
        400,
        normalizedDraftFormat === "THEORY" ?
          `Theory question ${index + 1} changed Learn First, so the prompt must be updated too.`
        : `Question ${index + 1} changed Learn First, so the prompt must be updated too.`,
      );
    }

    if (normalizedDraftFormat === "THEORY") {
      if (
        normalizeForMatch(previousQuestion.expectedAnswer) ===
        normalizeForMatch(nextQuestion.expectedAnswer)
      ) {
        throw createError(
          400,
          `Theory question ${index + 1} changed Learn First, so the expected answer must be updated too.`,
        );
      }
      continue;
    }

    if (!haveDraftOptionsChanged(previousQuestion, nextQuestion)) {
      throw createError(
        400,
        `Question ${index + 1} changed Learn First, so the answer options must be updated too.`,
      );
    }

    if (!hasDraftCorrectAnswerChanged(previousQuestion, nextQuestion)) {
      throw createError(
        400,
        `Question ${index + 1} changed Learn First, so the correct answer must be updated too.`,
      );
    }
  }
}

function normalizeLearningSections(sections) {
  if (!Array.isArray(sections) || sections.length < 2) {
    throw createError(400, "Learning content must include at least two sections.");
  }

  return sections.map((section, index) => {
    const body = String(section?.body || "").trim();

    if (!body) {
      throw createError(
        400,
        `Learning section ${index + 1} needs body text.`,
      );
    }

    return {
      heading: String(section?.heading || `Section ${index + 1}`).trim(),
      body,
      baseOrder: index,
    };
  });
}

function normalizeLearningCheckBlocks(blocks, taughtText) {
  if (!Array.isArray(blocks) || blocks.length < 3) {
    throw createError(400, "LearningCheck must include at least three blocks.");
  }

  return blocks.map((block, index) => {
    const prompt = String(block?.prompt || "").trim();
    const options = Array.isArray(block?.options)
      ? block.options.map((option) => String(option || "").trim()).filter(Boolean)
      : [];
    const correctIndex = Number(block?.correctIndex);

    if (!prompt) {
      throw createError(
        400,
        `LearningCheck block ${index + 1} needs a prompt.`,
      );
    }

    if (options.length !== 4) {
      throw createError(
        400,
        `LearningCheck block ${index + 1} needs exactly four options.`,
      );
    }

    if (options.some((option) => isPlaceholderOption(option))) {
      throw createError(
        400,
        `LearningCheck block ${index + 1} uses placeholder answers.`,
      );
    }

    if (new Set(options.map(normalizeForMatch)).size !== 4) {
      throw createError(
        400,
        `LearningCheck block ${index + 1} needs four distinct options.`,
      );
    }

    if (!Number.isInteger(correctIndex) || correctIndex < 0 || correctIndex > 3) {
      throw createError(
        400,
        `LearningCheck block ${index + 1} needs a correctIndex between 0 and 3.`,
      );
    }

    // WHY: Knowledge-check answers must come from taught content, not outside
    // knowledge, so the approval boundary validates the learning-to-check link.
    if (!normalizeForMatch(taughtText).includes(normalizeForMatch(options[correctIndex]))) {
      throw createError(
        400,
        `LearningCheck block ${index + 1} tests content that is not explicitly taught.`,
      );
    }

    return {
      type: "multipleChoice",
      phase: "learningCheck",
      prompt,
      options,
      correctIndex,
      generatedSentence: "",
      baseOrder: index,
      isRequired: true,
    };
  });
}

function normalizeEssayBuilderBlocks(blocks, requiredWordCount) {
  if (!Array.isArray(blocks) || blocks.length < 3) {
    throw createError(400, "EssayBuilder must include at least three blocks.");
  }

  const normalized = blocks.map((block, index) => {
    const prompt = String(block?.prompt || "").trim();
    const generatedSentence = String(block?.generatedSentence || "").trim();
    const type = String(block?.type || "").trim() || "sentenceBuilder";

    if (!prompt) {
      throw createError(
        400,
        `EssayBuilder block ${index + 1} needs a prompt.`,
      );
    }

    if (!generatedSentence) {
      throw createError(
        400,
        `EssayBuilder block ${index + 1} needs a generatedSentence.`,
      );
    }

    return {
      type,
      phase: "essayBuilder",
      prompt,
      options: [],
      correctIndex: -1,
      generatedSentence,
      baseOrder: index,
      isRequired: true,
    };
  });

  const generatedWordCount = normalized.reduce(
    (sum, block) => sum + countWords(block.generatedSentence),
    0,
  );

  // WHY: EssayBuilder drafts must already be sufficient for the criterion word
  // threshold so the teacher is reviewing a usable scaffold, not an empty shell.
  if (generatedWordCount < requiredWordCount) {
    throw createError(
      400,
      `EssayBuilder draft only supports ${generatedWordCount} words, below the required ${requiredWordCount}.`,
    );
  }

  return normalized;
}

function normalizeApprovedCriterionDraft(payload, criterion) {
  const learningContentTitle = String(payload?.learningContent?.title || "").trim();

  if (!learningContentTitle) {
    throw createError(400, "Learning content title is required.");
  }

  const sections = normalizeLearningSections(payload?.learningContent?.sections);
  const taughtText = sections.map((section) => section.body).join(" ");

  return {
    learningContent: {
      title: learningContentTitle,
      summary: String(payload?.learningContent?.summary || "").trim(),
      sections,
    },
    learningCheckBlocks: normalizeLearningCheckBlocks(
      payload?.learningCheckBlocks,
      taughtText,
    ),
    essayBuilderBlocks: normalizeEssayBuilderBlocks(
      payload?.essayBuilderBlocks,
      criterion.requiredWordCount,
    ),
  };
}

function serializeCriterionDraft({
  criterion,
  subject,
  unit,
  learningContent,
  learningCheckBlocks,
  essayBuilderBlocks,
  aiModel = null,
}) {
  return {
    criterion: {
      id: String(criterion._id || criterion.id),
      title: criterion.title,
      description: criterion.description,
      requiredWordCount: criterion.requiredWordCount,
      learningPassRate: criterion.learningPassRate,
    },
    subject: subject
      ? {
          id: String(subject._id || subject.id),
          name: subject.name,
          icon: subject.icon,
          color: subject.color,
        }
      : null,
    unit: unit
      ? {
          id: String(unit._id || unit.id),
          title: unit.title,
          description: unit.description,
          baseOrder: unit.baseOrder,
        }
      : null,
    source: "groq",
    aiModel,
    learningContent,
    learningCheckBlocks,
    essayBuilderBlocks,
  };
}

async function loadCriterionAuthoringContext(criterionId) {
  const criterion = await Criterion.findById(criterionId).lean();

  if (!criterion) {
    throw createError(404, "Criterion not found.");
  }

  const [subject, unit] = await Promise.all([
    Subject.findById(criterion.subjectId).lean(),
    Unit.findById(criterion.unitId).lean(),
  ]);

  if (!subject || !unit) {
    throw createError(404, "Criterion subject or unit could not be loaded.");
  }

  return { criterion, subject, unit };
}

async function assertTeacherOwnsCriterionSubject(teacherId, context) {
  const teacher = await User.findOne({
    _id: teacherId,
    role: "teacher",
  })
    .select("name subjectSpecialty subjectSpecialties")
    .lean();

  if (!teacher) {
    throw createError(404, "Teacher not found.");
  }

  if (!teacherCanTeachSubjectName({ teacher, subjectName: context.subject.name })) {
    throw createError(
      403,
      "Only the teacher responsible for this subject can generate or approve this criterion draft.",
    );
  }

  return teacher;
}

async function assertCriterionApprovalIsSafe(criterionId) {
  const startedProgress = await StudentProgress.findOne({
    criterionId,
    $or: [
      { learningCompletedAt: { $ne: null } },
      { attemptsUsed: { $gt: 0 } },
      { essayBuilderUnlockedAt: { $ne: null } },
      { wordCount: { $gt: 0 } },
      { submittedAt: { $ne: null } },
      { approvedAt: { $ne: null } },
      { revisionRequestedAt: { $ne: null } },
      { xpAwarded: { $gt: 0 } },
      { completed: true },
      { criterionState: { $ne: "learning_required" } },
      { learningStatus: { $ne: "pending" } },
    ],
  })
    .select("_id")
    .lean();

  // WHY: Approving a new shared criterion draft after students have started it
  // would silently change an assessed pathway mid-progress, so approval stops here.
  if (startedProgress) {
    throw createError(
      409,
      "This criterion already has learner progress, so the draft cannot be approved safely.",
    );
  }
}

async function assertTeacherOwnsScheduledLesson({
  teacherId,
  studentId,
  subjectId,
  sessionType,
  targetDate,
}) {
  assertDateIsTodayOrFuture(targetDate);
  const targetDay = getWeekdayFromDateKey(targetDate);
  const timetable = await Timetable.findOne({
    studentId,
    day: targetDay,
  }).lean();

  if (!timetable) {
    throw createError(
      403,
      "This student does not have a timetable entry for that date, so no mission can be created.",
    );
  }

  const scheduledSubjectId =
    sessionType === "morning" ? timetable.morningSubject : timetable.afternoonSubject;
  const scheduledTeacherId =
    sessionType === "morning"
      ? timetable.morningTeacherId
      : timetable.afternoonTeacherId;

  if (!scheduledSubjectId || String(scheduledSubjectId) !== String(subjectId)) {
    throw createError(
      403,
      "Teachers can only generate missions for the subject scheduled in that lesson slot on the selected date.",
    );
  }

  if (!scheduledTeacherId || String(scheduledTeacherId) !== String(teacherId)) {
    throw createError(
      403,
      "Only the teacher assigned to this student's subject on the selected date can generate that mission.",
    );
  }

  return {
    availableOnDay: targetDay,
    availableOnDate: targetDate,
  };
}

async function listStudents(teacherId) {
  const teacher = await User.findOne({
    _id: teacherId,
    role: "teacher",
  })
    .select("assignedStudents")
    .lean();

  if (!teacher) {
    throw createError(404, "Teacher not found.");
  }

  const assignedStudentIds = Array.isArray(teacher.assignedStudents)
    ? teacher.assignedStudents
        .map((studentId) => String(studentId || "").trim())
        .filter(Boolean)
    : [];

  if (assignedStudentIds.length === 0) {
    // WHY: Teachers should only bootstrap into students they actually own. An
    // empty list is a valid state and should render the frontend empty-state
    // instead of leaking other students into the picker.
    return [];
  }

  return User.find({
    _id: { $in: assignedStudentIds },
    role: "student",
    isArchived: { $ne: true },
  })
    .sort({ name: 1 })
    .select(
      "name schoolId role avatar avatarSeed xp streak preferredDifficulty firstLoginAt lastLoginAt loginDayCount yearGroup",
    )
    .lean();
}

async function createStudent({
  teacherId,
  payload,
}) {
  const teacher = await User.findOne({
    _id: teacherId,
    role: "teacher",
  })
    .select("assignedStudents")
    .lean();

  if (!teacher) {
    throw createError(404, "Teacher not found.");
  }

  const name = String(payload?.name || "").trim();
  const email = normalizeEmail(payload?.email);
  const password = String(payload?.password || "");
  const yearGroup = normalizeStudentYearGroup(payload?.yearGroup);

  if (!name) {
    throw createError(400, "Name is required.");
  }

  if (!email || !email.includes("@")) {
    throw createError(400, "Valid email is required.");
  }

  if (password.length < 8) {
    // WHY: Teacher-created student accounts need the same minimum password
    // floor as management-created users so classroom onboarding does not
    // create weak credentials.
    throw createError(400, "Password must be at least 8 characters.");
  }

  const existingUser = await User.findOne({ email })
    .select("_id")
    .lean();
  if (existingUser) {
    throw createError(409, "A user with this email already exists.");
  }

  const passwordHash = await bcrypt.hash(password, 10);
  const createdUser = await User.create({
    name,
    email,
    passwordHash,
    role: "student",
    subjectSpecialty: "",
    yearGroup,
    isPlaceholder: false,
  });

  // WHY: A teacher-created learner must be assigned immediately so the teacher
  // can open that student in the same workspace without waiting for management.
  await User.findByIdAndUpdate(teacherId, {
    $addToSet: { assignedStudents: createdUser._id },
  });

  // WHY: Management owns timetable setup for every learner, so teacher-created
  // students must also appear in management caseloads without requiring a
  // manual reassignment step after classroom onboarding.
  await User.updateMany(
    { role: "management" },
    {
      $addToSet: {
        assignedStudents: createdUser._id,
      },
    },
  );

  console.info("[teacher] student_created", {
    teacherId: String(teacherId || ""),
    studentId: String(createdUser._id || ""),
  });

  const freshUser = await User.findById(createdUser._id).lean();
  return serializeUser(freshUser || createdUser);
}

async function updateStudentYearGroup({
  teacherId,
  studentId,
  payload,
}) {
  const teacher = await User.findOne({
    _id: teacherId,
    role: "teacher",
    assignedStudents: studentId,
  })
    .select("_id")
    .lean();

  if (!teacher) {
    throw createError(403, "Teachers can only update year groups for assigned students.");
  }

  const yearGroup = normalizeStudentYearGroup(payload?.yearGroup);
  const updatedStudent = await User.findOneAndUpdate(
    {
      _id: studentId,
      role: "student",
      isArchived: { $ne: true },
    },
    {
      yearGroup,
    },
    {
      new: true,
    },
  ).lean();

  if (!updatedStudent) {
    throw createError(404, "Student not found.");
  }

  console.info("[teacher] student_year_group_updated", {
    teacherId: String(teacherId || ""),
    studentId: String(updatedStudent._id || ""),
    yearGroup,
  });

  return serializeUser(updatedStudent);
}

async function listSubjects(teacherId) {
  const teacher = await User.findOne({
    _id: teacherId,
    role: "teacher",
  })
    .select("assignedStudents subjectSpecialty subjectSpecialties")
    .lean();

  if (!teacher) {
    throw createError(404, "Teacher not found.");
  }

  const assignedStudentIds = Array.isArray(teacher.assignedStudents)
    ? teacher.assignedStudents
        .map((studentId) => String(studentId || "").trim())
        .filter(Boolean)
    : [];

  if (assignedStudentIds.length > 0) {
    const timetableEntries = await Timetable.find({
      studentId: { $in: assignedStudentIds },
      $or: [
        { morningTeacherId: teacherId },
        { afternoonTeacherId: teacherId },
      ],
    })
      .select(
        "morningSubject afternoonSubject morningTeacherId afternoonTeacherId",
      )
      .lean();
    const subjectIds = collectSubjectIdsForTeacherTimetables({
      timetables: timetableEntries,
      teacherId,
    });

    if (subjectIds.length > 0) {
      // WHY: The timetable is the live ownership source for teacher lesson
      // slots, so teacher subject access should prefer actual timetable
      // assignments over free-text specialty labels.
      return Subject.find({
        _id: { $in: subjectIds },
      })
        .sort({ name: 1 })
        .select("name icon color")
        .lean();
    }
  }

  const subjectSpecialties = normalizeTeacherSubjectSpecialties({
    primarySubjectSpecialty: teacher.subjectSpecialty,
    subjectSpecialties: teacher.subjectSpecialties,
  });
  if (subjectSpecialties.length === 0) {
    // WHY: Teachers should only edit timetable slots for their own subject.
    // Returning an empty list is safer than exposing the full subject catalog
    // when a teacher account has no specialty configured.
    return [];
  }

  const subjects = await Subject.find({})
    .sort({ name: 1 })
    .select("name icon color")
    .lean();

  return subjects.filter(
    (subject) => teacherCanTeachSubjectName({ teacher, subjectName: subject.name }),
  );
}

async function resolveTeacherSubjectIdsForStudent({
  teacher,
  teacherId,
  studentId,
}) {
  const timetableEntries = await Timetable.find({
    studentId,
    $or: [
      { morningTeacherId: teacherId },
      { afternoonTeacherId: teacherId },
    ],
  })
    .select(
      "morningSubject afternoonSubject morningTeacherId afternoonTeacherId",
    )
    .lean();
  const subjectIds = collectSubjectIdsForTeacherTimetables({
    timetables: timetableEntries,
    teacherId,
  });

  if (subjectIds.length > 0) {
    return subjectIds;
  }

  const subjectSpecialties = normalizeTeacherSubjectSpecialties({
    primarySubjectSpecialty: teacher?.subjectSpecialty,
    subjectSpecialties: teacher?.subjectSpecialties,
  });
  if (subjectSpecialties.length === 0) {
    return [];
  }

  const matchingSubjects = await Subject.find({})
    .select("_id name")
    .lean();

  return matchingSubjects
    .filter(
      (subject) => teacherCanTeachSubjectName({ teacher, subjectName: subject.name }),
    )
    .map((subject) => String(subject._id || "").trim())
    .filter(Boolean);
}

async function createTimetable(payload) {
  return Timetable.create(payload);
}

async function assertTeacherOwnsStudent(teacherId, studentId) {
  const teacher = await User.findOne({
    _id: teacherId,
    role: "teacher",
  })
    .select("assignedStudents subjectSpecialty subjectSpecialties")
    .lean();

  if (!teacher) {
    throw createError(404, "Teacher not found.");
  }

  const assignedStudentIds = Array.isArray(teacher.assignedStudents)
    ? teacher.assignedStudents.map((value) => String(value || "").trim())
    : [];

  // WHY: Teacher reads and edits must stay scoped to the teacher's own caseload.
  if (!assignedStudentIds.includes(String(studentId))) {
    throw createError(403, "Teachers can only access assigned students.");
  }

  return teacher;
}

function serializeTimetableEntry(entry) {
  return {
    day: String(entry.day || ""),
    room: String(entry.room || ""),
    morningMission: entry.morningSubject,
    afternoonMission: entry.afternoonSubject,
    morningTeacher: entry.morningTeacherId || null,
    afternoonTeacher: entry.afternoonTeacherId || null,
  };
}

async function getStudentWorkUpdates({ teacherId, studentId }) {
  const teacher = await assertTeacherOwnsStudent(teacherId, studentId);
  const subjectIds = await resolveTeacherSubjectIdsForStudent({
    teacher, teacherId, studentId,
  });
  // WHY: Activity metadata uses the same current-work and timetable boundaries
  // as teacher reports. Account/profile updates are not learning updates.
  const missions = await Mission.find({
    studentId, subjectId: { $in: subjectIds },
    isArchived: { $ne: true },
    evidenceCurrentExcluded: { $ne: true },
    "taskCodes.0": { $exists: true },
    $or: [
      { status: "published" },
      { status: { $exists: false } },
      { status: "draft", createdBy: teacherId },
    ],
  }).select("_id subjectId createdAt updatedAt latestResultPackageId").lean();
  const [results, workDrafts, reportDrafts] = await Promise.all([
    ResultPackage.find({ studentId, subjectId: { $in: subjectIds },
      _id: { $in: missions.map(mission => mission.latestResultPackageId).filter(Boolean) },
    }).select("subjectId updatedAt createdAt meta.submitTime").lean(),
    MissionWorkDraft.find({ studentId, subjectId: { $in: subjectIds },
      missionId: { $in: missions.map(mission => mission._id) } })
      .select("subjectId updatedAt").lean(),
    CriterionReportDraft.find({ studentId, subjectId: { $in: subjectIds } })
      .select("subjectId updatedAt").lean(),
  ]);
  const updates = {};
  const londonDate = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit",
  });
  for (const row of [...missions, ...results, ...workDrafts, ...reportDrafts]) {
    const date = new Date(row.updatedAt || row.meta?.submitTime || row.createdAt || NaN);
    if (!Number.isFinite(date.getTime())) continue;
    const key = String(row.subjectId);
    if (!updates[key] || date > new Date(updates[key].latestWorkUpdatedAt)) {
      // WHY: BST can move a late UTC save into the next UK reporting term.
      const parts = londonDate.formatToParts(date);
      const part = type => parts.find(item => item.type === type).value;
      updates[key] = {
        latestWorkUpdatedAt: date.toISOString(),
        latestWorkUpdatedOn: `${part("year")}-${part("month")}-${part("day")}`,
      };
    }
  }
  // WHY: Sorting/filtering is read-only and must never award XP or alter passes.
  return updates;
}

async function updateTimetableSlot({ teacherId, studentId, payload }) {
  const day = String(payload.day || "").trim();
  const sessionType = String(payload.sessionType || "")
    .trim()
    .toLowerCase();
  const subjectId = String(payload.subjectId || "").trim();
  const room = String(payload.room || "").trim();

  if (!WEEKDAY_OPTIONS.includes(day)) {
    throw createError(400, "Timetable day must be Monday to Friday.");
  }

  if (!["morning", "afternoon"].includes(sessionType)) {
    throw createError(400, "sessionType must be morning or afternoon.");
  }

  if (!room) {
    throw createError(400, "Room is required.");
  }

  const teacher = await assertTeacherOwnsStudent(teacherId, studentId);
  const subject = await Subject.findById(subjectId)
    .select("name icon color")
    .lean();

  if (!subject) {
    throw createError(404, "Subject not found.");
  }

  // WHY: Teachers may only place their own specialty into a slot. Management
  // remains responsible for assigning other teachers or unrelated subjects.
  if (!teacherCanTeachSubjectName({ teacher, subjectName: subject.name })) {
    throw createError(
      403,
      "Teachers can only add or edit timetable subjects that match their own specialty.",
    );
  }

  const timetable = await Timetable.findOne({
    studentId,
    day,
  });

  if (!timetable) {
    // WHY: The timetable schema requires both weekday slots. Management owns
    // the initial weekday setup, while teachers safely refine an existing slot.
    throw createError(
      409,
      "Management must create this weekday timetable before teachers edit lesson slots.",
    );
  }

  if (sessionType === "morning") {
    const assignedTeacherId = String(timetable.morningTeacherId || "").trim();
    if (assignedTeacherId && assignedTeacherId !== String(teacherId)) {
      throw createError(403, "Morning lesson is already assigned to another teacher.");
    }
    timetable.morningSubject = subjectId;
    timetable.morningTeacherId = teacherId;
  } else {
    const assignedTeacherId = String(timetable.afternoonTeacherId || "").trim();
    if (assignedTeacherId && assignedTeacherId !== String(teacherId)) {
      throw createError(403, "Afternoon lesson is already assigned to another teacher.");
    }
    timetable.afternoonSubject = subjectId;
    timetable.afternoonTeacherId = teacherId;
  }

  timetable.room = room;
  await timetable.save();

  const saved = await Timetable.findById(timetable._id)
    .populate("morningSubject", "name icon color")
    .populate("afternoonSubject", "name icon color")
    .populate("morningTeacherId", "name email avatar subjectSpecialty subjectSpecialties")
    .populate("afternoonTeacherId", "name email avatar subjectSpecialty subjectSpecialties")
    .lean();

  return serializeTimetableEntry(saved);
}

async function getStudentMissionAttemptSummary({ teacherId, studentId, missionId }) {
  const teacher = await assertTeacherOwnsStudent(teacherId, studentId);
  const subjectIds = await resolveTeacherSubjectIdsForStudent({ teacher, teacherId, studentId });
  if (!subjectIds.length) throw createError(403, "Teachers can only view attempts for their assigned subjects.");
  // WHY: The existing pathway's teacher/student/subject boundary gates both
  // unfinished and completed objective missions. Never trust the requested ID
  // by itself, nor consult audit/result storage before authority is verified.
  const mission = await Mission.findOne({
    _id: missionId, studentId, subjectId: { $in: subjectIds },
    manualResultOnly: { $ne: true }, isArchived: { $ne: true },
    $or: [{ status: "published" }, { status: { $exists: false } }],
  }).select("_id studentId subjectId unitId learningObjective taskCodes assignmentRootId draftFormat questions draftJson completedAt latestResultPackageId latestScoreTotal").lean();
  if (!mission) throw createError(404, "Assigned mission not found.");
  if (mission.draftFormat==="ESSAY_BUILDER") return missionAttemptSummaryService.getEssaySummaryForAuthorizedMission(mission);
  if (mission.draftFormat==="THEORY") return missionAttemptSummaryService.getTheorySummaryForAuthorizedMission(mission);
  if ((mission.draftFormat || "QUESTIONS") !== "QUESTIONS") {
    throw createError(400, "Recorded question attempts are available for objective missions only.");
  }
  return missionAttemptSummaryService.getSummaryForAuthorizedMission(mission);
}

async function listStudentResults({
  teacherId,
  studentId,
}) {
  const teacher = await assertTeacherOwnsStudent(teacherId, studentId);
  const subjectIds = await resolveTeacherSubjectIdsForStudent({
    teacher,
    teacherId,
    studentId,
  });

  if (subjectIds.length === 0) {
    // WHY: Result history should stay limited to subjects the teacher owns for
    // this learner rather than widening access when no valid subject scope is found.
    return [];
  }

  const [missions, standalonePaperResults] = await Promise.all([
    Mission.find({
      studentId,
      subjectId: { $in: subjectIds },
      $or: [
        { manualResultOnly: true },
        { status: "published" },
        { status: { $exists: false } },
      ],
      latestResultPackageId: {
        $exists: true,
        $ne: null,
      },
    })
      .sort({
        publishedAt: -1,
        createdAt: -1,
      })
      .limit(TEACHER_RESULTS_HISTORY_LIMIT)
      .populate("subjectId", "name icon color")
      .lean(),
    ResultPackage.find({
      studentId,
      subjectId: { $in: subjectIds },
      resultKind: "paper_assessment",
      missionId: null,
    })
      .sort({ createdAt: -1 })
      .limit(TEACHER_RESULTS_HISTORY_LIMIT)
      .populate("subjectId", "name icon color")
      .lean(),
  ]);

  console.info("[teacher] list student results", {
    teacherId: String(teacherId || ""),
    studentId: String(studentId || ""),
    subjectCount: subjectIds.length,
    missionResultCount: missions.length,
    standalonePaperResultCount: standalonePaperResults.length,
  });

  return sortResultHistoryEntries([
    ...missions
      .map(serializeMissionResultHistoryEntry)
      .filter(Boolean),
    ...standalonePaperResults
      .map(serializeStandalonePaperResultHistoryEntry)
      .filter(Boolean),
  ]).slice(0, TEACHER_RESULTS_HISTORY_LIMIT);
}

async function createSessionLog(payload) {
  const teacherId = String(payload.createdBy || "").trim();
  const studentId = String(payload.studentId || "").trim();
  const subjectId = String(payload.subjectId || "").trim();
  const dateKey = String(payload.dateKey || getCurrentDateKey()).trim();
  const sessionType = String(payload.sessionType || "")
    .trim()
    .toLowerCase();
  parseDateKey(dateKey);

  if (dateKey > getCurrentDateKey()) {
    throw createError(400, "Session logs cannot be saved for future lesson dates.");
  }

  if (!["morning", "afternoon"].includes(sessionType)) {
    throw createError(400, "sessionType must be morning or afternoon.");
  }

  const teacher = await assertTeacherOwnsStudent(teacherId, studentId);
  const requestKey = require('../utils/xpRequestKey').xpRequestKey(payload.requestKey, teacherId);
  if (requestKey) {
    const prior = await SessionLog.findOne({ requestKey }).lean();
    if (prior) {
      if (String(prior.studentId) !== studentId) throw createError(409, "This request key belongs to another session.");
      return { sessionLog: prior, student: serializeUser(await User.findById(prior.studentId).lean()) };
    }
  }

  const timetable = await Timetable.findOne({
    studentId,
    day: getWeekdayFromDateKey(dateKey),
  })
    .select(
      "morningSubject afternoonSubject morningTeacherId afternoonTeacherId",
    )
    .lean();

  if (!timetable) {
    throw createError(409, "No timetable entry exists for that student and date.");
  }

  const scheduledSubjectId =
    sessionType === "morning" ? timetable.morningSubject : timetable.afternoonSubject;
  const scheduledTeacherId =
    sessionType === "morning"
      ? timetable.morningTeacherId
      : timetable.afternoonTeacherId;

  if (!scheduledSubjectId || String(scheduledSubjectId) !== subjectId) {
    throw createError(
      403,
      "Teachers can only log the subject that is scheduled for that lesson slot.",
    );
  }

  if (!scheduledTeacherId || String(scheduledTeacherId) !== teacherId) {
    throw createError(
      403,
      "Only the scheduled teacher can log that lesson session.",
    );
  }

  const activeCoverAssignment = await SessionCoverAssignment.findOne({
    studentId,
    dateKey,
    sessionType,
    isActive: true,
  })
    .select("_id")
    .lean();

  if (activeCoverAssignment) {
    // WHY: Once management records mentor cover, the lesson audit must come
    // from the mentor cover flow so management sees the real conductor.
    throw createError(
      409,
      "A mentor cover assignment exists for this lesson slot, so the session must be logged from the mentor cover flow.",
    );
  }

  const manualXpAwarded = Number.isFinite(Number(payload.xpAwarded))
    ? clampNumber(Number(payload.xpAwarded), 0, 50)
    : 0;
  const attendanceXpAwarded = 0;
  const totalXpAwarded = manualXpAwarded;

  const sessionLog = await SessionLog.create({
    ...payload,
    requestKey,
    studentId,
    subjectId,
    sessionType,
    dateKey,
    createdBy: teacher._id,
    plannedTeacherId: teacher._id,
    conductedByStaffId: teacher._id,
    coverAssignmentId: null,
    attendanceXpAwarded,
    challengeXpAwarded: 0,
    assessmentXpAwarded: 0,
    performanceXpBeforeStreak: attendanceXpAwarded,
    performanceXpAwarded: attendanceXpAwarded,
    performanceXpCumulative: attendanceXpAwarded,
    streakMultiplierApplied: 1,
    performanceQualifiedForStreak: false,
    targetXpAwarded: manualXpAwarded,
    subjectCompletionBonusXp: 0,
    totalXpAwarded,
    xpAwarded: totalXpAwarded,
  });

  const student = await xpJourneyService.applyXp({ studentId, sourceType: "manual_session", sourceId: String(sessionLog._id), total: totalXpAwarded });


  return {
    sessionLog,
    student: student
      ? {
          id: String(student._id),
          name: student.name,
          xp: student.xp,
          streak: student.streak,
          ...serializeJourney(student),
        }
      : null,
  };
}

async function generateLearningAndBlocksDraft(teacherId, payload) {
  const context = await loadCriterionAuthoringContext(payload.criterionId);
  await assertTeacherOwnsCriterionSubject(teacherId, context);

  // WHY: AI can draft criterion content, but it must stay unsaved until the
  // teacher explicitly approves the returned structure.
  const generated = await generateLearningAndBlocksWithGroq({
    subjectName: context.subject.name,
    unitTitle: context.unit.title,
    criterionTitle: context.criterion.title,
    criterionDescription: context.criterion.description,
    requiredWordCount: context.criterion.requiredWordCount,
    learningPassRate: context.criterion.learningPassRate,
    unitText: String(payload.unitText || "").trim(),
  });

  return serializeCriterionDraft({
    criterion: context.criterion,
    subject: context.subject,
    unit: context.unit,
    learningContent: generated.learningContent,
    learningCheckBlocks: generated.learningCheckBlocks,
    essayBuilderBlocks: generated.essayBuilderBlocks,
    aiModel: generated.aiModel,
  });
}

async function buildUploadedMissionFromSource({
  teacherId,
  subject,
  extractedSource,
  unitPlan,
  payload,
}) {
  const studentId = String(payload.studentId || "").trim();
  const targetDate = String(payload.targetDate || "").trim();

  if (!studentId || !targetDate) {
    return null;
  }

  const draftFormat = normalizeDraftFormat(payload.draftFormat);
  const questionCount = resolveUploadedDraftQuestionCount({
    requestedQuestionCount: payload.questionCount,
    suggestedQuestionCount: unitPlan.suggestedQuestionCount,
    draftFormat,
  });
  const essayMode = draftFormat === "ESSAY_BUILDER"
    ? normalizeEssayMode(payload.essayMode || "NORMAL", { required: true })
    : normalizeEssayMode(payload.essayMode);
  const missionPayload = {
    studentId,
    subjectId: String(subject._id),
    sessionType: String(payload.sessionType || "").trim().toLowerCase(),
    targetDate,
    title: missionDisplayName({
      title: payload.title, type: draftFormat,
      taskCodes: parseTaskCodeUploadField(payload.taskCodes), questionCount,
      subject: subject.name,
    }),
    unitText: extractedSource.extractedText,
    sourceRawText: extractedSource.extractedText,
    draftFormat,
    essayMode,
    difficulty: String(payload.difficulty || "medium").trim() || "medium",
    questionCount,
    taskCodes: parseTaskCodeUploadField(payload.taskCodes),
    sourceFileName: extractedSource.fileName,
    sourceFileType: extractedSource.mimeType,
    missionDraftId: String(payload.missionDraftId || "").trim(),
  };

  if (missionPayload.missionDraftId) {
    // WHY: Re-uploading onto an existing draft should refresh that draft in
    // place instead of silently creating another saved draft record.
    return previewMission(teacherId, missionPayload);
  }

  return generateMission(teacherId, missionPayload);
}

async function extractSourcePlan(teacherId, payload) {
  const [teacher, subject] = await Promise.all([
    User.findOne({ _id: teacherId, role: "teacher" })
      .select("name subjectSpecialty subjectSpecialties")
      .lean(),
    Subject.findById(payload.subjectId).lean(),
  ]);

  if (!teacher) {
    throw createError(404, "Teacher not found.");
  }

  if (!subject) {
    throw createError(404, "Subject not found.");
  }

  const studentId = String(payload.studentId || "").trim();
  const targetDate = String(payload.targetDate || "").trim();
  const hasStudentContext = studentId.length > 0 && targetDate.length > 0;

  if (hasStudentContext) {
    // WHY: Source uploads inside the mission builder belong to a specific
    // timetable slot, so ownership should follow the scheduled lesson just like
    // mission generation instead of depending on a free-text specialty label.
    await assertTeacherOwnsScheduledLesson({
      teacherId,
      studentId,
      subjectId: String(subject._id),
      sessionType: String(payload.sessionType || "").trim().toLowerCase(),
      targetDate,
    });
  } else if (
    !teacherCanTeachSubjectName({ teacher, subjectName: subject.name })
  ) {
    // WHY: When no specific student/date slot is provided, the safer fallback
    // is still the teacher's canonical subject specialty.
    throw createError(
      403,
      "Teachers can only upload and plan source material for their own subject.",
    );
  }

  console.info("[teacher] source_plan_upload_start", {
    teacherId: String(teacherId),
    subjectId: String(subject._id),
    sessionType: String(payload.sessionType || "").trim().toLowerCase(),
    uploadMode: normalizeUploadMode(payload.uploadMode),
    hasStudentContext,
  });

  const previewOnly = payload.previewOnly === true || payload.previewOnly === "true";
  const uploadMode = normalizeUploadMode(payload.uploadMode);
  if (previewOnly && uploadMode !== "populate_draft") {
    throw createError(400, "Text population is available through Populate, not AI draft.");
  }
  const extractedSource = await extractTextFromUploadedSource(payload.file,
    previewOnly ? { minCharacters: 0 } : {});
  if (previewOnly && !extractedSource.extractedText.trim()) {
    throw createError(422, "Paste some assessment content before choosing Populate from Text.");
  }
  if (previewOnly && extractedSource.extractedText.length > 100000) {
    throw createError(422, "This text is too long. Paste one assessment at a time (up to 100,000 characters).");
  }
  let unitPlan;
  let prefilledMission = null;
  let resolvedDraftReadiness;
  let populationPreview = null;

  if (uploadMode === "populate_draft") {
    const parsedDraft = parseImportedMissionFromText({
      sourceText: extractedSource.extractedText,
      draftFormat: payload.draftFormat,
      essayMode: payload.essayMode,
    });
    if (previewOnly) {
      // WHY: A parse preview must never create drafts or consume assessment A/B
      // slots. It retains recognised fields even when strict import is not ready.
      if (parsedDraft.reviewFields.length > 500) {
        throw createError(422, "Too many sections were found. Paste one assessment at a time.");
      }
      populationPreview = { fields: parsedDraft.reviewFields };
      if (!parsedDraft.title) parsedDraft.errors.unshift("No assessment title was detected. Add a title above UNIT TEXT.");
      // WHY: The existing builder requires 80 characters of Unit text on save.
      // Report it while pasted fields are still editable, not after applying.
      if (parsedDraft.unitText && parsedDraft.unitText.length < 80) {
        parsedDraft.errors.push(`Unit text needs at least 80 characters before this draft can be saved; ${parsedDraft.unitText.length} were found. Add more teaching content.`);
      }

      if (parsedDraft.structuredBlockCount === 0) {
        parsedDraft.errors.push(normalizeDraftFormat(payload.draftFormat) === "ESSAY_BUILDER"
          ? "Essay Builder needs Sentence sections, Learn First bullets, Sentence Preview and Blank answer options. A plain essay prompt or marking rubric cannot fill this structure."
          : "No usable questions could be extracted. Use Question 1, Learn First and Prompt headings, followed by Options and Correct Answer for Objective, or Expected Answer for Theory.");
      }
      if (normalizeDraftFormat(payload.draftFormat) === "QUESTIONS" && /(?:^|\n)\s*Expected Answer\s*:/i.test(extractedSource.extractedText)
          && !/(?:^|\n)\s*Options\s*:/i.test(extractedSource.extractedText)) {
        parsedDraft.errors.push("This looks like Theory content. Choose Populate theory, or add A–D options and a Correct Answer for each objective question.");
      }
    }
    unitPlan = buildImportedUnitPlan({
      subjectName: subject.name,
      payload,
      draftFormat: payload.draftFormat,
      parsedDraft,
    });
    resolvedDraftReadiness = buildImportedDraftReadiness({
      parsedDraft,
      draftFormat: payload.draftFormat,
    });

    if (resolvedDraftReadiness.status === "ready" && !previewOnly) {
      prefilledMission = await buildImportedMissionFromSource({
        teacherId,
        subject,
        extractedSource,
        payload,
        parsedDraft,
      });
    }
  } else {
    unitPlan = await planUnitFromSourceWithGroq({
      subjectName: subject.name,
      sessionType: payload.sessionType,
      sourceText: extractedSource.extractedText,
      fileName: extractedSource.fileName,
    });
    const draftReadiness = inspectUploadedMissionSource({
      sourceText: extractedSource.extractedText,
      draftFormat: payload.draftFormat,
      taskCodes: parseTaskCodeUploadField(payload.taskCodes),
    });
    resolvedDraftReadiness = draftReadiness;

    if (draftReadiness.status === "ready") {
      try {
        prefilledMission = await buildUploadedMissionFromSource({
          teacherId,
          subject,
          extractedSource,
          unitPlan,
          payload,
        });
      } catch (error) {
        const statusCode = Number(error?.statusCode || 0);

        if ([400, 422, 502].includes(statusCode)) {
          resolvedDraftReadiness = inspectUploadedMissionSource({
            sourceText: extractedSource.extractedText,
            draftFormat: payload.draftFormat,
            taskCodes: parseTaskCodeUploadField(payload.taskCodes),
          });
          resolvedDraftReadiness = {
            ...resolvedDraftReadiness,
            status: "needs_attention",
            missingRequirements: dedupeTextList([
              ...resolvedDraftReadiness.missingRequirements,
              String(error.message || "").trim() ||
                "The uploaded file still needs a bit more lesson detail before the draft can be built.",
            ]),
          };
          resolvedDraftReadiness = {
            ...resolvedDraftReadiness,
            summary: buildMissionSourceReadinessSummary({
              status: resolvedDraftReadiness.status,
              missingRequirements: resolvedDraftReadiness.missingRequirements,
              warningNotes: resolvedDraftReadiness.warningNotes,
              draftFormat: payload.draftFormat,
            }),
          };
          console.warn("[teacher] source_plan_prefill_skipped", {
            teacherId: String(teacherId),
            subjectId: String(subject._id),
            reason: String(error.message || ""),
          });
        } else {
          throw error;
        }
      }
    }
  }

  if (previewOnly) {
    const readable = (value) => String(value).replace(/uploaded file|import file|this file|the file/g, "pasted text");
    resolvedDraftReadiness.missingRequirements = resolvedDraftReadiness.missingRequirements.map(readable);
    resolvedDraftReadiness.warningNotes = resolvedDraftReadiness.warningNotes.map(readable);
    resolvedDraftReadiness.summary = resolvedDraftReadiness.status === "ready"
      ? "Content populated. Review the fields, then apply to the builder."
      : "Recognised fields are shown below. Complete the missing content, then check again. Nothing has been saved.";
  }

  console.info("[teacher] source_plan_upload_complete", {
    teacherId: String(teacherId),
    subjectId: String(subject._id),
    uploadMode,
    readinessStatus: resolvedDraftReadiness.status,
    missingRequirementCount:
      resolvedDraftReadiness.missingRequirements.length,
    prefilledMission: Boolean(prefilledMission),
  });

  return {
    ...extractedSource,
    subject: {
      id: String(subject._id),
      name: subject.name,
      icon: subject.icon,
      color: subject.color,
    },
    unitPlan,
    draftReadiness: resolvedDraftReadiness,
    ...(populationPreview ? { populationPreview } : {}),
    prefilledMission,
  };
}

async function extractCriterionSourcePlan(teacherId, payload) {
  const context = await loadCriterionAuthoringContext(payload.criterionId);
  await assertTeacherOwnsCriterionSubject(teacherId, context);

  const extractedSource = await extractTextFromUploadedSource(payload.file);
  const unitPlan = await planUnitFromSourceWithGroq({
    subjectName: context.subject.name,
    sessionType: "unit",
    sourceText: extractedSource.extractedText,
    fileName: extractedSource.fileName,
  });

  return {
    ...extractedSource,
    criterion: {
      id: String(context.criterion._id),
      title: context.criterion.title,
    },
    subject: {
      id: String(context.subject._id),
      name: context.subject.name,
      icon: context.subject.icon,
      color: context.subject.color,
    },
    unit: {
      id: String(context.unit._id),
      title: context.unit.title,
      description: context.unit.description,
      baseOrder: context.unit.baseOrder,
    },
    unitPlan,
  };
}

async function approveLearningAndBlocks(teacherId, payload) {
  const context = await loadCriterionAuthoringContext(payload.criterionId);
  const teacher = await assertTeacherOwnsCriterionSubject(teacherId, context);
  await assertCriterionApprovalIsSafe(payload.criterionId);

  const normalizedDraft = normalizeApprovedCriterionDraft(payload, context.criterion);

  await Promise.all([
    Block.deleteMany({ criterionId: context.criterion._id }),
  ]);

  const learningContent = await LearningContent.create({
    subjectId: context.subject._id,
    unitId: context.unit._id,
    criterionId: context.criterion._id,
    title: normalizedDraft.learningContent.title,
    summary: normalizedDraft.learningContent.summary,
    sections: normalizedDraft.learningContent.sections,
    status: "approved",
    source: "ai",
    createdBy: teacherId,
    approvedBy: teacherId,
    approvedAt: new Date(),
  });

  const createdBlocks = await Block.create([
    ...normalizedDraft.learningCheckBlocks.map((block) => ({
      ...block,
      subjectId: context.subject._id,
      unitId: context.unit._id,
      criterionId: context.criterion._id,
    })),
    ...normalizedDraft.essayBuilderBlocks.map((block) => ({
      ...block,
      subjectId: context.subject._id,
      unitId: context.unit._id,
      criterionId: context.criterion._id,
    })),
  ]);

  return serializeCriterionDraft({
    criterion: context.criterion,
    subject: context.subject,
    unit: context.unit,
    learningContent: {
      title: learningContent.title,
      summary: learningContent.summary,
      sections: learningContent.sections,
    },
    learningCheckBlocks: createdBlocks
      .filter((block) => block.phase === "learningCheck")
      .sort((left, right) => left.baseOrder - right.baseOrder)
      .map((block) => ({
        type: block.type,
        phase: block.phase,
        prompt: block.prompt,
        options: block.options,
        correctIndex: block.correctIndex,
        generatedSentence: block.generatedSentence,
        baseOrder: block.baseOrder,
        isRequired: block.isRequired,
      })),
    essayBuilderBlocks: createdBlocks
      .filter((block) => block.phase === "essayBuilder")
      .sort((left, right) => left.baseOrder - right.baseOrder)
      .map((block) => ({
        type: block.type,
        phase: block.phase,
        prompt: block.prompt,
        options: block.options,
        correctIndex: block.correctIndex,
        generatedSentence: block.generatedSentence,
        baseOrder: block.baseOrder,
        isRequired: block.isRequired,
      })),
  });
}

async function generateMission(teacherId, payload) {
  const [student, teacher, subject] = await Promise.all([
    User.findOne({ _id: payload.studentId, role: "student" }).lean(),
    User.findOne({ _id: teacherId, role: "teacher" }).lean(),
    Subject.findById(payload.subjectId).lean(),
  ]);

  if (!student) {
    throw createError(404, "Student not found.");
  }

  if (!teacher) {
    throw createError(404, "Teacher not found.");
  }

  if (!subject) {
    throw createError(404, "Subject not found.");
  }

  const availability = await assertTeacherOwnsScheduledLesson({
    teacherId,
    studentId: payload.studentId,
    subjectId: payload.subjectId,
    sessionType: payload.sessionType,
    targetDate: payload.targetDate || getCurrentDateKey(),
  });

  const draftFormat = normalizeDraftFormat(payload.draftFormat);
  const essayMode = draftFormat === "ESSAY_BUILDER"
    ? normalizeEssayMode(payload.essayMode, { required: true })
    : normalizeEssayMode(payload.essayMode);
  const questionCount = normalizeQuestionCount(payload.questionCount || 5, {
    draftFormat,
  });
  const xpReward = resolveMissionRewardPolicy({
    draftFormat,
    questionCount,
  }).xpReward;
  const normalizedTaskCodes = normalizeTaskCodes(payload.taskCodes);
  assertNewBusinessTaskFocus({
    subjectName: subject.name,
    taskCodes: normalizedTaskCodes,
  });
  const learningSetup = await normalizeMissionLearningSetup({
    subjectId: subject._id, studentId: student._id, teacherId,
    unitId: payload.unitId, learningObjective: payload.learningObjective, taskCodes: normalizedTaskCodes,
  });
  const assessmentCreationMetadata =
    await resolveAssessmentDraftCreationMetadata({
      teacherId,
      studentId: payload.studentId,
      subjectId: payload.subjectId,
      unitId: learningSetup.unitId,
      draftFormat,
      questionCount,
      taskCodes: normalizedTaskCodes,
    });
  const unitText = payload.unitText.trim();
  const draftBase = {
    title: assessmentCreationMetadata.title || payload.title.trim(),
    subjectName: subject.name,
    sessionType: payload.sessionType,
    studentName: student.name,
    difficulty: payload.difficulty || "medium",
    questionCount,
    taskCodes: normalizedTaskCodes,
    unitText,
    mode: essayMode,
    teacherId,
    missionDraftId: String(payload.missionDraftId || "").trim(),
    allowOverflowBlanks: essayMode === "STRETCH_20",
  };

  // WHY: Draft format determines the Groq generation path (questions vs essay builder)
  // so daily missions stay aligned to the teacher's intended experience.
  const generated = draftFormat === "ESSAY_BUILDER"
    ? await generateEssayBuilderDraft(draftBase)
    : await generateMissionWithGroq(draftBase);
  const normalizedQuestions = draftFormat === "ESSAY_BUILDER"
    ? []
    : draftFormat === "THEORY"
    ? buildTheoryQuestionsFromGenerated(generated.questions || [])
    : normalizeQuestions(generated.questions || [], { draftFormat });
  const certificationSnapshot = await loadMissionCertificationSnapshot({
    studentId: String(student._id),
    subjectId: String(subject._id),
  });

  const mission = await Mission.create({
    studentId: student._id,
    subjectId: subject._id,
    ...learningSetup,
    sessionType: payload.sessionType,
    title: missionDisplayName({
      title: assessmentCreationMetadata.title || payload.title,
      type: draftFormat, taskCodes: normalizedTaskCodes,
      questionCount: normalizedQuestions.length, subject: subject.name,
    }),
    teacherNote: generated.teacherNote,
    sourceUnitText: unitText,
    sourceRawText: String(payload.sourceRawText || payload.unitText || "").trim(),
    draftFormat,
    essayMode: draftFormat === "ESSAY_BUILDER" ? essayMode : null,
    draftJson: generated.draftJson || null,
    source: "groq",
    status: "draft",
    aiModel: generated.aiModel,
    availableOnDate: availability.availableOnDate,
    availableOnDay: availability.availableOnDay,
    difficulty: payload.difficulty || "medium",
    taskCodes: normalizedTaskCodes,
    taskFocusAssignedAt: resolveTaskFocusAssignedAt({
      taskCodes: normalizedTaskCodes,
    }),
    assessmentSequenceByTaskCode:
      assessmentCreationMetadata.assessmentSequenceByTaskCode,
    ...certificationSnapshot,
    xpReward,
    sourceFileName: String(payload.sourceFileName || "").trim(),
    sourceFileType: String(payload.sourceFileType || "").trim(),
    questions: normalizedQuestions,
    createdBy: teacher._id,
  });

  const shared = await normalizeMissionLearningSetup({
    subjectId:subject._id, unitId:mission.unitId, learningObjective:mission.learningObjective,
    taskCodes:mission.taskCodes, teacherId, studentId:student._id, persistCanonical:true,
  });
  if (mission.learningObjective !== shared.learningObjective) {
    mission.learningObjective = shared.learningObjective;
    await mission.save();
  }
  const savedMission = await Mission.findById(mission._id)
    .populate("subjectId", "name icon color")
    .lean();

  return serializeMission(savedMission);
}

async function previewMission(teacherId, payload) {
  const [student, teacher, subject] = await Promise.all([
    User.findOne({ _id: payload.studentId, role: "student" }).lean(),
    User.findOne({ _id: teacherId, role: "teacher" }).lean(),
    Subject.findById(payload.subjectId).lean(),
  ]);

  if (!student) {
    throw createError(404, "Student not found.");
  }

  if (!teacher) {
    throw createError(404, "Teacher not found.");
  }

  if (!subject) {
    throw createError(404, "Subject not found.");
  }

  const availability = await assertTeacherOwnsScheduledLesson({
    teacherId,
    studentId: payload.studentId,
    subjectId: payload.subjectId,
    sessionType: payload.sessionType,
    targetDate: payload.targetDate || getCurrentDateKey(),
  });

  const draftFormat = normalizeDraftFormat(payload.draftFormat);
  const essayMode = draftFormat === "ESSAY_BUILDER"
    ? normalizeEssayMode(payload.essayMode, { required: true })
    : normalizeEssayMode(payload.essayMode);
  const questionCount = normalizeQuestionCount(payload.questionCount || 5, {
    draftFormat,
  });
  const xpReward = resolveMissionRewardPolicy({
    draftFormat,
    questionCount,
  }).xpReward;
  const normalizedTaskCodes = normalizeTaskCodes(payload.taskCodes);
  assertNewBusinessTaskFocus({
    subjectName: subject.name,
    taskCodes: normalizedTaskCodes,
  });
  const learningSetup = await normalizeMissionLearningSetup({
    subjectId: subject._id, studentId: student._id, teacherId,
    unitId: payload.unitId, learningObjective: payload.learningObjective, taskCodes: normalizedTaskCodes,
  });
  const unitText = payload.unitText.trim();
  const draftBase = {
    title: payload.title.trim(),
    subjectName: subject.name,
    sessionType: payload.sessionType,
    studentName: student.name,
    difficulty: payload.difficulty || "medium",
    questionCount,
    taskCodes: normalizedTaskCodes,
    unitText,
    mode: essayMode,
    teacherId,
    missionDraftId: String(payload.missionDraftId || "").trim(),
    allowOverflowBlanks: essayMode === "STRETCH_20",
  };
  // WHY: Preview must mirror the same draft format as the final generation
  // so the teacher reviews exactly what Groq will produce.
  const generated = draftFormat === "ESSAY_BUILDER"
    ? await generateEssayBuilderDraft(draftBase)
    : await generateMissionWithGroq(draftBase);
  const normalizedQuestions = draftFormat === "ESSAY_BUILDER"
    ? []
    : draftFormat === "THEORY"
    ? buildTheoryQuestionsFromGenerated(generated.questions || [])
    : normalizeQuestions(generated.questions || [], { draftFormat });

  return serializeMission({
    id: "",
    ...learningSetup,
    title: missionDisplayName({
      title: payload.title, type: draftFormat, taskCodes: normalizedTaskCodes,
      questionCount: normalizedQuestions.length, subject: subject.name,
    }),
    teacherNote: generated.teacherNote,
    sourceUnitText: unitText,
    sourceRawText: String(payload.sourceRawText || payload.unitText || "").trim(),
    draftFormat,
    essayMode: draftFormat === "ESSAY_BUILDER" ? essayMode : null,
    draftJson: generated.draftJson || null,
    source: "groq",
    status: "draft",
    aiModel: generated.aiModel,
    sessionType: payload.sessionType,
    availableOnDate: availability.availableOnDate,
    availableOnDay: availability.availableOnDay,
    difficulty: payload.difficulty || "medium",
    taskCodes: normalizedTaskCodes,
    xpReward,
    sourceFileName: String(payload.sourceFileName || "").trim(),
    sourceFileType: String(payload.sourceFileType || "").trim(),
    questions: normalizedQuestions,
    subjectId: subject,
    createdAt: new Date(),
    publishedAt: null,
  });
}

async function listDraftMissions(teacherId, studentId) {
  const missions = await Mission.find({
    createdBy: teacherId,
    studentId,
    status: "draft",
    isArchived: { $ne: true },
    manualResultOnly: { $ne: true },
  })
    .sort({ updatedAt: -1, createdAt: -1 })
    .populate("subjectId", "name icon color")
    .lean();

  return missions.map(serializeMission);
}

async function getStudentMissionPathway({
  teacherId,
  studentId,
  subjectId = "",
}) {
  console.info("[teacher] mission_pathway_start", {
    teacherId: String(teacherId || ""),
    studentId: String(studentId || ""),
    subjectId: String(subjectId || ""),
  });

  const teacher = await assertTeacherOwnsStudent(teacherId, studentId);
  const teacherSubjectIds = await resolveTeacherSubjectIdsForStudent({
    teacher,
    teacherId,
    studentId,
  });
  const normalizedSubjectId = String(subjectId || "").trim();

  if (!normalizedSubjectId) {
    throw createError(400, "A subject is required to view mission pathways.");
  }

  if (
    !teacherSubjectIds.includes(normalizedSubjectId)
  ) {
    // WHY: The selected learner alone is not enough authority; pathway rows
    // must also remain inside the teacher's owned timetable subjects.
    throw createError(
      403,
      "Teachers can only view pathways for their assigned subjects.",
    );
  }

  const scopedSubjectIds = [normalizedSubjectId];
  const student = await User.findOne({
    _id: studentId,
    role: "student",
    isArchived: { $ne: true },
  }).lean();

  if (!student) {
    throw createError(404, "Student not found.");
  }

  const [missions, certifications] = await Promise.all([
    Mission.find({
      studentId,
      subjectId: { $in: scopedSubjectIds },
      manualResultOnly: { $ne: true },
      isArchived: { $ne: true },
      taskFocusAssignedAt: { $exists: true, $ne: null },
      "taskCodes.0": { $exists: true },
      $or: [
        { status: "draft", createdBy: teacherId },
        { status: "published" },
        { status: { $exists: false } },
      ],
    })
      // WHY: The API returns a deterministic chronology; the UI applies the
      // frozen Q5 -> Q8 -> Essay -> Theory -> Assessment learning-stage order.
      .sort({ availableOnDate: 1, createdAt: 1, _id: 1 })
      .populate("subjectId", "name icon color")
      .lean(),
    subjectCertificationService.getStudentCertificationSummaries({
      studentId,
      subjectId: normalizedSubjectId,
      // WHY: Viewing a pathway must never award or alter qualification state.
      applyAwards: false,
    }),
  ]);

  console.info("[teacher] mission_pathway_complete", {
    teacherId: String(teacherId || ""),
    studentId: String(studentId || ""),
    subjectCount: scopedSubjectIds.length,
    missionCount: missions.length,
  });

  const units = await Unit.find({subjectId:normalizedSubjectId}).lean();
  const unitById = new Map(units.map(unit => [String(unit._id), unit]));
  const curriculum = new Map(await Promise.all(units.map(async unit =>
    [String(unit._id), await resolveReportUnit(normalizedSubjectId,unit._id)])));
  const latestIds = missions.map(m=>m.latestResultPackageId).filter(Boolean);
  const results = await ResultPackage.find({_id:{$in:latestIds},studentId,subjectId:normalizedSubjectId}).lean();
  const resultsById = new Map(results.map(r=>[String(r._id),r]));
  const evidenceByUnit = new Map();
  for (const mission of missions) {
    const key = String(mission.unitId || "");
    if (!evidenceByUnit.has(key)) evidenceByUnit.set(key,[]);
    if (!mission.latestResultPackageId || mission.evidenceCurrentExcluded) continue;
    const evaluation = await subjectCertificationService.getMissionCertificationSummary({
      mission,resultPackage:resultsById.get(String(mission.latestResultPackageId)),subject:mission.subjectId
    });
    evidenceByUnit.get(key).push(evaluation);
  }
  const pathwayCertifications = [];
  for (const [unitId,evaluations] of evidenceByUnit) {
    const parent = certifications[0];
    if (!parent) continue;
    const unitRows = subjectCertificationService.buildSubjectCertificationSummary({
      settingsContext:{...parent, requiredTaskCodes:parent.requiredTaskCodes},
      evaluations
    });
    pathwayCertifications.push({...parent,evidenceRows:unitRows.evidenceRows.map(row=>({...row,unitId}))});
  }
  return {
    student: serializeUser(student),
    missions: missions.map(mission => {
      const key = String(mission.unitId || "");
      const unit = unitById.get(key);
      const canonical = mission.taskCodes?.length === 1
        ? curriculum.get(key)?.criteria.find(c=>c.code===mission.taskCodes[0])?.canonicalObjective : "";
      return {...serializeMission(mission),unitTitle:unit?.title||"", unitNumber:unit?.unitNumber??null,
        learningObjective:canonical||mission.learningObjective||""};
    }),
    certifications:pathwayCertifications,
  };
}

async function reuseMissionDraft(teacherId, missionId, payload) {
  const targetStudentId = String(payload?.targetStudentId || "").trim();
  const targetDate = String(payload?.targetDate || "").trim();
  const sessionType = String(payload?.sessionType || "")
    .trim()
    .toLowerCase();

  const sourceMission = await Mission.findOne({
    _id: missionId,
    createdBy: teacherId,
    $or: [{status:"draft"},{status:"published"},{status:{$exists:false}}],
    isArchived: { $ne: true },
    manualResultOnly: { $ne: true },
  }).lean();

  if (!sourceMission) {
    throw createError(404, "Reusable mission not found.");
  }

  if (!targetStudentId) {
    throw createError(400, "A target student is required.");
  }

  if (String(sourceMission.studentId) === targetStudentId) {
    throw createError(400, "Choose a different student for this new draft.");
  }

  if (!["morning", "afternoon"].includes(sessionType)) {
    throw createError(400, "Session type must be morning or afternoon.");
  }

  // An assigned source belongs to the teacher's own caseload. Do not allow
  // a formerly assigned learner's mission to be fetched through a guessed ID.
  if (sourceMission.status !== "draft") {
    await assertTeacherOwnsStudent(teacherId, sourceMission.studentId);
  }
  // WHY: Reuse must never broaden roster access; both the source creator and
  // target learner stay inside the existing teacher assignment boundary.
  await assertTeacherOwnsStudent(teacherId, targetStudentId);
  const targetStudent = await User.findOne({
    _id: targetStudentId,
    role: "student",
    isArchived: { $ne: true },
  }).lean();

  if (!targetStudent) {
    throw createError(404, "Target student not found.");
  }

  const subjectId = String(sourceMission.subjectId || "");
  // WHY: Student-specific dates cannot be copied from the source mission; the
  // target learner's own subject and teacher slot remains authoritative.
  const availability = await assertTeacherOwnsScheduledLesson({
    teacherId,
    studentId: targetStudentId,
    subjectId,
    sessionType,
    targetDate,
  });

  const duplicate = await Mission.findOne({
    createdBy: teacherId,
    studentId: targetStudentId,
    reusedFromMissionId: sourceMission._id,
    availableOnDate: availability.availableOnDate,
    sessionType,
  })
    .select("_id")
    .lean();

  if (duplicate) {
    // WHY: Repeated taps must not silently assign equivalent draft copies to
    // the same learner and timetable slot.
    throw createError(
      409,
      "This mission has already been reused for that student and lesson slot.",
    );
  }

  const draftFormat = normalizeDraftFormat(sourceMission.draftFormat);
  const sourceQuestions = Array.isArray(sourceMission.questions)
    ? sourceMission.questions
    : [];
  const normalizedTaskCodes = normalizeTaskCodes(sourceMission.taskCodes);
  const assessmentCreationMetadata =
    await resolveAssessmentDraftCreationMetadata({
      teacherId,
      studentId: targetStudentId,
      subjectId,
      unitId: sourceMission.unitId || null,
      draftFormat,
      questionCount: sourceQuestions.length,
      taskCodes: normalizedTaskCodes,
    });
  const certificationSnapshot = await loadMissionCertificationSnapshot({
    studentId: targetStudentId,
    subjectId,
  });
  const questions = draftFormat === "QUESTIONS"
    ? shuffleMissionQuestions(sourceQuestions, {
        shuffleQuestionOrder: payload?.shuffleQuestionOrder === true,
        shuffleAnswerOptions: payload?.shuffleAnswerOptions === true,
    })
    : sourceQuestions.map(copyMissionQuestion);
  const rewardQuestionCount = draftFormat === "ESSAY_BUILDER"
    ? Number(sourceMission?.draftJson?.targets?.targetSentenceCount || 0)
    : sourceQuestions.length;
  const xpReward = resolveMissionRewardPolicy({
    draftFormat,
    questionCount: rewardQuestionCount,
  }).xpReward;

  const namingSubject = await Subject.findById(subjectId).select("name").lean();

  try {
    const createdMission = await Mission.create({
      studentId: targetStudentId,
      subjectId,
      unitId: sourceMission.unitId || null,
      learningObjective: sourceMission.learningObjective || "",
      sessionType,
      title: assessmentCreationMetadata.title || missionName(sourceMission, namingSubject?.name || ""),
      teacherNote: sourceMission.teacherNote,
      sourceUnitText: sourceMission.sourceUnitText,
      sourceRawText: sourceMission.sourceRawText,
      sourceFileName: sourceMission.sourceFileName,
      sourceFileType: sourceMission.sourceFileType,
      draftFormat,
      essayMode: draftFormat === "ESSAY_BUILDER"
        ? sourceMission.essayMode
        : null,
      draftJson: cloneJsonValue(sourceMission.draftJson),
      source: sourceMission.source,
      status: "draft",
      aiModel: sourceMission.aiModel,
      publishedAt: null,
      availableOnDate: availability.availableOnDate,
      availableOnDay: availability.availableOnDay,
      difficulty: sourceMission.difficulty,
      taskCodes: normalizedTaskCodes,
      taskFocusAssignedAt: resolveTaskFocusAssignedAt({
        taskCodes: normalizedTaskCodes,
      }),
      assessmentSequenceByTaskCode:
        assessmentCreationMetadata.assessmentSequenceByTaskCode,
      ...certificationSnapshot,
      xpReward,
      latestScoreCorrect: 0,
      latestScoreTotal: 0,
      latestScorePercent: 0,
      latestXpEarned: 0,
      latestResultPackageId: null,
      questions,
      createdBy: teacherId,
      reusedFromMissionId: sourceMission._id,
    });

    const savedMission = await Mission.findById(createdMission._id)
      .populate("subjectId", "name icon color")
      .lean();

    console.info("[teacher] mission_draft_reused", {
      teacherId: String(teacherId || ""),
      sourceMissionId: String(sourceMission._id || ""),
      targetMissionId: String(createdMission._id || ""),
      targetStudentId,
      targetDate: availability.availableOnDate,
      sessionType,
      shuffledQuestions:
        draftFormat === "QUESTIONS" && payload?.shuffleQuestionOrder === true,
      shuffledAnswers:
        draftFormat === "QUESTIONS" && payload?.shuffleAnswerOptions === true,
    });

    return serializeMission(savedMission);
  } catch (error) {
    if (Number(error?.code) === 11000) {
      throw createError(
        409,
        "This mission has already been reused for that student and lesson slot.",
      );
    }
    throw error;
  }
}

async function listRecentMissions(teacherId, studentId) {
  const missions = await Mission.find({
    createdBy: teacherId,
    studentId,
    manualResultOnly: { $ne: true },
    $or: [{ status: "published" }, { status: { $exists: false } }],
  })
    .sort({ publishedAt: -1, createdAt: -1 })
    // WHY: Teachers need mission history visibility for sending result reports
    // from previously assigned work, not only the latest five rows.
    .limit(RECENT_MISSIONS_HISTORY_LIMIT)
    .populate("subjectId", "name icon color")
    .lean();

  // WHY: Historical missions completed before the result-package rollout can be
  // missing latestResultPackageId. We backfill/link them here so teachers can
  // still send results from old assigned missions.
  await Promise.all(
    missions.map(async (mission) => {
      if (
        mission?.latestResultPackageId ||
        (
          Number(
            mission?.latestScoreTotal || 0,
          ) <= 0 &&
          Number(
            mission?.latestXpEarned || 0,
          ) <= 0
        )
      ) {
        return;
      }

      try {
        const ensured =
          await ensureResultPackageForMission(
            {
              teacherId,
              missionId: String(
                mission?._id || "",
              ),
            },
          );
        if (
          ensured?.resultPackageId
        ) {
          mission.latestResultPackageId =
            ensured.resultPackageId;
        }
      } catch (error) {
        console.warn(
          "[results] backfill skipped for mission",
          {
            missionId: String(
              mission?._id || "",
            ),
            teacherId: String(
              teacherId || "",
            ),
            reason: String(
              error?.message || "",
            ),
          },
        );
      }
    }),
  );

  return missions.map(serializeMission);
}

// A saved unit is a school-scoped curriculum record, never inferred from a P/M/D code.
async function normalizeMissionLearningSetup({ subjectId, unitId, learningObjective, taskCodes, teacherId, studentId, persistCanonical = false }) {
  const id = String(unitId || "").trim();
  if (learningObjective != null && typeof learningObjective !== "string") {
    throw createError(400, "Learning objective must be text.");
  }
  let objective = String(learningObjective || "").trim();
  if (objective.length > 5000) throw createError(400, "Learning objective must be at most 5000 characters.");
  if (id) {
    const unit = await resolveReportUnit(subjectId, id, null, { teacherId, studentId });
    if (!unit) throw createError(400, "Choose a saved unit for this subject.");
    const configured = new Set(unit.criteria.map(item => item.code));
    if (configured.size && (taskCodes || []).some(code => !configured.has(code))) {
      throw createError(400, "Choose Task Focus criteria from the selected unit.");
    }
    if ((taskCodes || []).length === 1) {
      const code = taskCodes[0];
      const canonical = unit.criteria.find(item => item.code === code)?.canonicalObjective || "";
      if (canonical) {
        // An existing criterion has one shared objective, not a new one per format.
        objective = canonical;
      } else if (objective && persistCanonical && configured.has(code)) {
        const field = `reportLearningObjectives.${code}`;
        // Only establish missing wording; a concurrent save cannot overwrite it.
        await Unit.updateOne({_id:id, subjectId, $or:[{[field]:{$exists:false}},{[field]:""}]},
          {$set:{[field]:objective}});
        const refreshed = await resolveReportUnit(subjectId,id);
        objective = refreshed?.criteria.find(item => item.code === code)?.canonicalObjective || objective;
      }
    }
  }
  return { unitId: id || null, learningObjective: objective };
}

async function updateMission(teacherId, missionId, payload) {
  const mission = await Mission.findOne({
    _id: missionId,
    createdBy: teacherId,
    isArchived: { $ne: true },
  });

  if (!mission) {
    throw createError(404, "Mission not found.");
  }

  const previousDraftFormat = String(mission.draftFormat || "QUESTIONS").trim()
    .toUpperCase();
  const previousQuestions = Array.isArray(mission.questions)
    ? mission.questions.map((question) => ({
        learningText: String(question?.learningText || ""),
        prompt: String(question?.prompt || ""),
        options: Array.isArray(question?.options) ? [...question.options] : [],
        correctIndex: Number(question?.correctIndex),
        expectedAnswer: String(question?.expectedAnswer || ""),
      }))
    : [];

  if (payload.sessionType !== undefined || payload.targetDate !== undefined) {
    const nextSessionType = String(
      payload.sessionType || mission.sessionType || "",
    )
      .trim()
      .toLowerCase();
    const nextTargetDate = String(
      payload.targetDate || mission.availableOnDate || getCurrentDateKey(),
    ).trim();

    if (!["morning", "afternoon"].includes(nextSessionType)) {
      throw createError(400, "Session type must be morning or afternoon.");
    }

    // WHY: Rescheduling a mission must obey the student's timetable ownership
    // boundary so teachers can only move missions to valid slots for their subject.
    const availability = await assertTeacherOwnsScheduledLesson({
      teacherId,
      studentId: String(mission.studentId),
      subjectId: String(mission.subjectId),
      sessionType: nextSessionType,
      targetDate: nextTargetDate,
    });

    mission.sessionType = nextSessionType;
    mission.availableOnDate = availability.availableOnDate;
    mission.availableOnDay = availability.availableOnDay;
  }

  if (payload.title !== undefined) {
    const title = String(payload.title || "").trim();

    if (!title) {
      throw createError(400, "Mission title is required.");
    }

    mission.title = title;
  }

  if (payload.teacherNote !== undefined) {
    mission.teacherNote = String(payload.teacherNote || "").trim();
  }

  if (payload.sourceUnitText !== undefined) {
    mission.sourceUnitText = String(payload.sourceUnitText || "").trim();
  }

  if (payload.sourceRawText !== undefined) {
    mission.sourceRawText = String(payload.sourceRawText || "").trim();
  }

  if (payload.difficulty !== undefined) {
    if (!["easy", "medium", "hard"].includes(payload.difficulty)) {
      throw createError(400, "Difficulty must be easy, medium, or hard.");
    }

    mission.difficulty = payload.difficulty;
  }

  if (payload.taskCodes !== undefined) {
    // WHY: Task targeting is teacher-authored intent, so updates should keep a
    // validated canonical list instead of raw unchecked values.
    const normalizedTaskCodes = normalizeTaskCodes(payload.taskCodes);
    if (mission.taskFocusAssignedAt && normalizedTaskCodes.length === 0) {
      const subject = await Subject.findById(mission.subjectId)
        .select("name")
        .lean();
      assertNewBusinessTaskFocus({
        subjectName: subject?.name,
        taskCodes: normalizedTaskCodes,
      });
    }
    mission.taskCodes = normalizedTaskCodes;
    mission.taskFocusAssignedAt = resolveTaskFocusAssignedAt({
      taskCodes: normalizedTaskCodes,
      existingAssignedAt: mission.taskFocusAssignedAt,
    });
  }

  if (payload.unitId !== undefined || payload.learningObjective !== undefined ||
      (mission.unitId && payload.taskCodes !== undefined)) {
    const setup = await normalizeMissionLearningSetup({
      subjectId: mission.subjectId, studentId: mission.studentId, teacherId,
      unitId: payload.unitId === undefined ? mission.unitId : payload.unitId,
      learningObjective: payload.learningObjective === undefined ? mission.learningObjective : payload.learningObjective,
      taskCodes: mission.taskCodes,
    });
    const changesContext = String(mission.unitId || "") !== String(setup.unitId || "") ||
      String(mission.learningObjective || "") !== setup.learningObjective;
    if (changesContext && (mission.startedAt || mission.completedAt || mission.latestResultPackageId ||
       Number(mission.latestScoreTotal || 0) > 0)) {
      throw createError(409, "This mission already contains student work. Keep its original unit and objective.");
    }
    mission.unitId = setup.unitId;
    mission.learningObjective = setup.learningObjective;
  }

  if (payload.xpReward !== undefined) {
    // WHY: Mission rewards now come from one backend-owned policy so stored XP
    // cannot drift away from the draft format and question count.
    mission.xpReward = resolveMissionRewardPolicy({
      draftFormat: mission.draftFormat,
      questionCount: Array.isArray(mission.questions) ? mission.questions.length : 0,
    }).xpReward;
  }

  if (payload.sourceFileName !== undefined) {
    mission.sourceFileName = String(payload.sourceFileName || "").trim();
  }

  if (payload.sourceFileType !== undefined) {
    mission.sourceFileType = String(payload.sourceFileType || "").trim();
  }

  if (payload.draftFormat !== undefined) {
    // WHY: Teachers can switch a saved draft into essay-builder mode before
    // publishing, so updates must persist the selected format explicitly.
    mission.draftFormat = normalizeDraftFormat(payload.draftFormat);
    mission.essayMode = mission.draftFormat === "ESSAY_BUILDER"
      ? normalizeEssayMode(payload.essayMode)
      : null;
    mission.xpReward = resolveMissionRewardPolicy({
      draftFormat: mission.draftFormat,
      questionCount: mission.questions.length,
    }).xpReward;
    if (mission.draftFormat === "ESSAY_BUILDER" && payload.questions === undefined) {
      mission.questions = [];
    }
  }

  if (payload.essayMode !== undefined) {
    mission.essayMode = mission.draftFormat === "ESSAY_BUILDER"
      ? normalizeEssayMode(payload.essayMode, { required: true })
      : null;
  }

  if (payload.draftJson !== undefined) {
    // WHY: Essay-builder publishing depends on the saved draft JSON, so this
    // update path must preserve the teacher-reviewed sentence scaffold.
    mission.draftJson =
      payload.draftJson &&
      typeof payload.draftJson === "object" ?
        normalizeMissionPictures(payload.draftJson)
      : null;
    if (mission.draftJson?.learningResourceUrl !== undefined) {
      // WHY: Validate links at the write boundary, including non-Flutter clients.
      mission.draftJson.learningResourceUrl = normalizeLearningResourceUrl(
        mission.draftJson.learningResourceUrl, { strict: true },
      );
    }
  }

  if (payload.questions !== undefined) {
    if (mission.draftFormat === "ESSAY_BUILDER") {
      // WHY: Essay builder missions do not store question lists, so updates
      // should keep questions empty without failing validation.
      mission.questions = Array.isArray(payload.questions)
        ? payload.questions
        : [];
    } else {
      const normalizedQuestions = normalizeQuestions(payload.questions, {
        draftFormat: mission.draftFormat,
      });
      if (previousDraftFormat === mission.draftFormat) {
        // WHY: Teachers can revise Learn First, but the saved prompt and answer
        // set must be revised in the same save so student-facing content stays
        // aligned with the updated teaching note.
        enforceLearnFirstReviewDependencies(
          previousQuestions,
          normalizedQuestions,
          { draftFormat: mission.draftFormat },
        );
      }
      mission.questions = normalizedQuestions;
    }
  }

  mission.xpReward = resolveMissionRewardPolicy({
    draftFormat: mission.draftFormat,
    questionCount: Array.isArray(mission.questions) ? mission.questions.length : 0,
  }).xpReward;

  if (mission.draftFormat === "ESSAY_BUILDER") {
    mission.essayMode = normalizeEssayMode(mission.essayMode || "NORMAL");
    mission.xpReward = resolveMissionRewardPolicy({
      draftFormat: mission.draftFormat,
      questionCount: Array.isArray(mission.questions) ? mission.questions.length : 0,
    }).xpReward;
  }

  if (!mission.latestResultPackageId) {
    // WHY: Draft mission edits should keep certification intent aligned to the
    // current active plan until the mission produces evidence. After evidence
    // exists, the original snapshot must stay frozen for audit.
    const certificationSnapshot = await loadMissionCertificationSnapshot({
      studentId: String(mission.studentId),
      subjectId: String(mission.subjectId),
    });
    mission.certificationPlanId = certificationSnapshot.certificationPlanId;
    mission.certificationPlanVersion =
      certificationSnapshot.certificationPlanVersion;
    mission.certificationPlanSource =
      certificationSnapshot.certificationPlanSource;
    mission.certificationLabelSnapshot =
      certificationSnapshot.certificationLabelSnapshot;
    mission.certificationRequiredTaskCodesSnapshot =
      certificationSnapshot.certificationRequiredTaskCodesSnapshot;
  }

  if (payload.status !== undefined) {
    if (!["draft", "published"].includes(payload.status)) {
      throw createError(400, "Status must be draft or published.");
    }

    mission.status = payload.status;
    if (payload.status === "published") {
      mission.publishedAt = mission.publishedAt || new Date();
      mission.availableOnDate = mission.availableOnDate || getCurrentDateKey();
      mission.availableOnDay = mission.availableOnDay || getCurrentDay();
    } else {
      mission.publishedAt = null;
    }
  }

  const namingSubject = await Subject.findById(mission.subjectId).select("name").lean();
  mission.title = missionName(mission, namingSubject?.name || "");

  if (!mission.startedAt && !mission.completedAt && !mission.latestResultPackageId && !Number(mission.latestScoreTotal || 0)) {
    const shared = await normalizeMissionLearningSetup({
      subjectId:mission.subjectId, unitId:mission.unitId, learningObjective:mission.learningObjective,
      taskCodes:mission.taskCodes, teacherId, studentId:mission.studentId, persistCanonical:true,
    });
    mission.learningObjective = shared.learningObjective;
  }
  await mission.save();

  const savedMission = await Mission.findById(mission._id)
    .populate("subjectId", "name icon color")
    .lean();

  return serializeMission(savedMission);
}

function assertMissionCanBeManagedAsDraft(mission, actionLabel) {
  // WHY: A mission that was published or produced result evidence is no
  // longer disposable draft content, even if its status was later reset.
  const hasResultEvidence =
    Boolean(mission?.publishedAt) ||
    Boolean(mission?.latestResultPackageId) ||
    Number(mission?.latestScoreTotal || 0) > 0 ||
    Number(mission?.latestXpEarned || 0) > 0;

  if (mission?.status !== "draft" || hasResultEvidence) {
    throw createError(
      400,
      `Only uncompleted draft missions can be ${actionLabel}.`,
    );
  }
}

function buildTeacherStudentDraftRecordFilter(teacherId, studentId, missionId) {
  // WHY: A mission id alone is not enough authority; management actions must
  // match the signed-in creator and the student currently visible in the UI.
  return {
    _id: missionId,
    createdBy: teacherId,
    studentId,
    isArchived: { $ne: true },
    manualResultOnly: { $ne: true },
  };
}

function buildUncompletedDraftMutationFilter(teacherId, studentId, missionId) {
  // WHY: Recheck the evidence boundary in the atomic write/delete query so a
  // concurrent publish or result save cannot be archived or deleted.
  return {
    ...buildTeacherStudentDraftRecordFilter(teacherId, studentId, missionId),
    status: "draft",
    publishedAt: null,
    latestResultPackageId: null,
    $and: [
      {
        $or: [
          { latestScoreTotal: { $lte: 0 } },
          { latestScoreTotal: { $exists: false } },
        ],
      },
      {
        $or: [
          { latestXpEarned: { $lte: 0 } },
          { latestXpEarned: { $exists: false } },
        ],
      },
    ],
  };
}

async function archiveMission(teacherId, studentId, missionId) {
  console.info("[teacher] mission_draft_archive_start", {
    teacherId: String(teacherId || ""),
    studentId: String(studentId || ""),
    missionId: String(missionId || ""),
  });

  const mission = await Mission.findOne(
    buildTeacherStudentDraftRecordFilter(teacherId, studentId, missionId),
  ).lean();

  if (!mission) {
    throw createError(404, "Mission not found.");
  }

  assertMissionCanBeManagedAsDraft(mission, "archived");

  const archiveTime = getNow();
  const archive = await Mission.updateOne(
    buildUncompletedDraftMutationFilter(teacherId, studentId, missionId),
    {
      $set: {
        isArchived: true,
        archivedAt: archiveTime,
        archivedBy: teacherId,
      },
    },
  );

  if (!archive.modifiedCount) {
    throw createError(409, "Draft mission could not be archived.");
  }

  console.info("[teacher] mission_draft_archive_complete", {
    teacherId: String(teacherId || ""),
    studentId: String(studentId || ""),
    missionId: String(missionId || ""),
  });

  return { missionId: String(missionId) };
}

async function deleteMission(teacherId, studentId, missionId) {
  const mission = await Mission.findOne(
    buildTeacherStudentDraftRecordFilter(teacherId, studentId, missionId),
  ).lean();

  if (!mission) {
    throw createError(404, "Mission not found.");
  }

  assertMissionCanBeManagedAsDraft(mission, "deleted");

  const deletion = await Mission.deleteOne(
    buildUncompletedDraftMutationFilter(teacherId, studentId, missionId),
  );

  if (!deletion.deletedCount) {
    throw createError(409, "Draft mission could not be deleted.");
  }

  return { missionId: String(missionId) };
}

async function reextractMissionSource(teacherId, missionId) {
  const mission = await Mission.findOne({
    _id: missionId,
    createdBy: teacherId,
  });

  if (!mission) {
    throw createError(404, "Mission not found.");
  }

  const existingRaw = String(mission.sourceRawText || "").trim();
  if (existingRaw.length >= 80) {
    const savedMission = await Mission.findById(mission._id)
      .populate("subjectId", "name icon color")
      .lean();
    return serializeMission(savedMission);
  }

  const sourceUnitText = String(mission.sourceUnitText || "").trim();
  const questionFallback = (Array.isArray(mission.questions) ? mission.questions : [])
    .map((question) => {
      const learningText = String(question.learningText || "").trim();
      const prompt = String(question.prompt || "").trim();
      return [learningText, prompt].filter(Boolean).join("\n");
    })
    .filter(Boolean)
    .join("\n\n");

  const recoveredRawText = [sourceUnitText, questionFallback]
    .filter(Boolean)
    .join("\n\n")
    .trim();

  // WHY: Old drafts created before raw-text persistence still need one-click
  // recovery. We reconstruct from saved draft content so teachers do not have
  // to reupload manually unless recovery is truly impossible.
  if (recoveredRawText.length < 80) {
    throw createError(
      422,
      "Could not recover full source text from this draft. Upload the source file once to restore it.",
    );
  }

  mission.sourceRawText = recoveredRawText;
  await mission.save();

  const savedMission = await Mission.findById(mission._id)
    .populate("subjectId", "name icon color")
    .lean();
  return serializeMission(savedMission);
}

module.exports = {
  getStudentWorkUpdates,
  createStudent,
  updateStudentYearGroup,
  listStudents,
  listSubjects,
  listStudentResults,
  createTimetable,
  updateTimetableSlot,
  createSessionLog: xpJourneyService.transactional(createSessionLog),
  generateLearningAndBlocksDraft,
  approveLearningAndBlocks,
  extractSourcePlan,
  extractCriterionSourcePlan,
  generateMission,
  previewMission,
  listDraftMissions,
  getStudentMissionPathway,
  reuseMissionDraft,
  shuffleMissionQuestions,
  listAssessmentDraftCounts,
  countAssessmentDraftsByTaskCode,
  resolveAssessmentDraftCreationMetadata,
  assertNewBusinessTaskFocus,
  resolveTaskFocusAssignedAt,
  listRecentMissions,
  getStudentMissionAttemptSummary,
  updateMission,
  archiveMission,
  deleteMission,
  reextractMissionSource,
};
