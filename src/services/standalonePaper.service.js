/**
 * WHAT:
 * standalonePaper.service owns teacher-authored standalone Test and Exam draft
 * workflows that sit outside daily missions and assessment mode.
 * WHY:
 * The mission schema only supports one draft format at a time, so mixed-format
 * standalone papers need a separate service boundary, persistence model, and
 * import parser.
 * HOW:
 * Validate teacher ownership, parse uploaded source files into mixed paper
 * items, save/update/delete standalone drafts, and serialize a stable response
 * shape for the teacher frontend.
 */
const { normalizeQuestionImage } = require("./questionImage.service");
const Subject = require("../models/Subject");
const mongoose = require("mongoose");
const Unit = require("../models/Unit");
const {resolveReportUnit} = require("./criterionReport.service");
const StandalonePaperSession = require("../models/StandalonePaperSession");
const StandalonePaper = require("../models/StandalonePaper");
const User = require("../models/User");
const Timetable = require("../models/Timetable");
const StudentCertificationPlan = require("../models/StudentCertificationPlan");
const {
  extractTextFromUploadedSource,
} = require("./sourceExtraction.service");
const {
  teacherCanTeachSubjectName,
} = require("../utils/teacherSubjectSpecialties");

function createError(statusCode, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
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

function countWords(value) {
  return String(value || "")
    .trim()
    .split(/\s+/)
    .filter(Boolean).length;
}

function normalizeImportedTextBlock(value) {
  return String(value || "")
    .replace(/\u00a0/g, " ")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

function normalizePaperModeSettings(payload, existing = {}) {
  const paperMode = String(payload.paperMode ?? existing.paperMode ?? "legacy").trim().toLowerCase();
  if (!["legacy","practice","formal"].includes(paperMode)) throw createError(400,"Choose Practice or Formal mode.");
  for (const key of ["shuffleQuestions","shuffleOptions"]) {
    if (payload[key] !== undefined && typeof payload[key] !== "boolean") throw createError(400,key+" must be boolean.");
  }
  return {paperMode,shuffleQuestions:payload.shuffleQuestions ?? existing.shuffleQuestions ?? false,
    shuffleOptions:payload.shuffleOptions ?? existing.shuffleOptions ?? false};
}

function normalizeStandalonePaperKind(value, { required = true } = {}) {
  const normalized = String(value || "")
    .trim()
    .toUpperCase();

  if (!normalized) {
    if (required) {
      throw createError(400, "paperKind is required.");
    }
    return "";
  }

  if (!["TEST", "EXAM"].includes(normalized)) {
    throw createError(400, "paperKind must be TEST or EXAM.");
  }

  return normalized;
}

function normalizeStandalonePaperSessionType(value, { required = true } = {}) {
  const normalized = String(value || "")
    .trim()
    .toLowerCase();

  if (!normalized) {
    if (required) {
      throw createError(400, "sessionType is required.");
    }
    return "";
  }

  if (!["morning", "afternoon"].includes(normalized)) {
    throw createError(400, "sessionType must be morning or afternoon.");
  }

  return normalized;
}

function normalizeStandaloneItemType(value, { required = true } = {}) {
  const normalized = String(value || "")
    .trim()
    .toUpperCase();

  if (!normalized) {
    if (required) {
      throw createError(400, "itemType is required.");
    }
    return "";
  }

  if (["OBJECTIVE", "MULTIPLE_CHOICE", "MULTIPLE CHOICE"].includes(normalized)) {
    return "OBJECTIVE";
  }

  if (
    [
      "FILL_GAP",
      "FILL GAP",
      "FILL-IN-THE-GAP",
      "FILL IN THE GAP",
      "GAP",
    ].includes(normalized)
  ) {
    return "FILL_GAP";
  }

  if (
    ["THEORY", "SHORT_ANSWER", "SHORT ANSWER", "WRITTEN"].includes(normalized)
  ) {
    return "THEORY";
  }

  throw createError(
    400,
    "itemType must be OBJECTIVE, FILL_GAP, or THEORY.",
  );
}

function normalizeStandaloneImportKind(value, { required = false } = {}) {
  const normalized = String(value || "")
    .trim()
    .toUpperCase();

  if (!normalized) {
    if (required) {
      throw createError(400, "importKind is required.");
    }
    return "";
  }

  if (["ESSAY", "FILL_GAP", "FILL GAP", "FILL-GAP"].includes(normalized)) {
    return "FILL_GAP";
  }

  if (["OBJECTIVE", "THEORY"].includes(normalized)) {
    return normalized;
  }

  throw createError(
    400,
    "importKind must be OBJECTIVE, THEORY, or ESSAY.",
  );
}

function standaloneImportKindLabel(value) {
  const normalized = normalizeStandaloneImportKind(value, { required: false });

  if (normalized === "FILL_GAP") {
    return "essay/fill-gap";
  }

  if (normalized === "THEORY") {
    return "theory";
  }

  if (normalized === "OBJECTIVE") {
    return "objective";
  }

  return "standalone paper";
}

function normalizeDateKey(value) {
  const normalized = String(value || "").trim();

  if (!normalized) {
    return "";
  }

  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(normalized);

  if (!match) {
    throw createError(400, "targetDate must use YYYY-MM-DD format.");
  }

  const parsed = new Date(
    Number(match[1]),
    Number(match[2]) - 1,
    Number(match[3]),
  );

  if (
    parsed.getFullYear() !== Number(match[1]) ||
    parsed.getMonth() !== Number(match[2]) - 1 ||
    parsed.getDate() !== Number(match[3])
  ) {
    throw createError(400, "targetDate is not a valid calendar date.");
  }

  return normalized;
}

function normalizeDurationMinutes(value) {
  if (value === undefined || value === null || String(value).trim() === "") {
    return 0;
  }

  const parsed = Number(value);

  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 600) {
    throw createError(400, "durationMinutes must be between 0 and 600.");
  }

  return parsed;
}

function parseStandaloneAcceptedAnswers(value) {
  if (Array.isArray(value)) {
    return dedupeTextList(value.map((item) => String(item || "").trim()));
  }

  return dedupeTextList(
    String(value || "")
      .split(/[,;\n]/)
      .map((item) => item.trim()),
  );
}

function parseImportedOptionList(rawOptions) {
  const optionsByLetter = new Map();
  const optionLines = String(rawOptions || "")
    .split("\n")
    .map((line) => line.trim())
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

  const normalizedCorrect = normalizeForMatch(normalizedAnswer);

  return options.findIndex(
    (option) => normalizeForMatch(option) === normalizedCorrect,
  );
}

function extractImportedPaperTitle(sourceText) {
  const firstMarkerMatch =
    /(?:^|\n)\s*(?:UNIT TEXT|Question\s+\d+|Objective\s+\d+|Fill\s*Gap\s+\d+|Gap\s+\d+|Theory\s+\d+)/im.exec(
      String(sourceText || ""),
    );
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
    /(?:^|\n)\s*UNIT TEXT\s*:?\s*([\s\S]*?)(?=\n\s*(?:Question|Objective|Fill\s*Gap|Gap|Theory)\s+\d+\s*:?\s*|\s*$)/i.exec(
      normalizedSourceText,
    );

  if (unitTextMatch) {
    return normalizeImportedTextBlock(unitTextMatch[1]);
  }

  const firstQuestionMatch =
    /(?:^|\n)\s*(?:Question|Objective|Fill\s*Gap|Gap|Theory)\s+\d+\s*:?\s*/im.exec(
      normalizedSourceText,
    );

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

function splitImportedPaperBlocks(sourceText) {
  const normalizedSourceText = String(sourceText || "");
  const blockPattern =
    /(?:^|\n)\s*(Question|Objective|Fill\s*Gap|Gap|Theory)\s+(\d+)\s*:?\s*/gim;
  const matches = [];
  let match;

  while ((match = blockPattern.exec(normalizedSourceText)) !== null) {
    matches.push({
      heading: String(match[1] || "").trim(),
      number: Number(match[2]),
      index: match.index,
      contentStart: blockPattern.lastIndex,
    });
  }

  return matches.map((item, index) => {
    const nextIndex =
      index + 1 < matches.length ? matches[index + 1].index : normalizedSourceText.length;

    return {
      heading: item.heading,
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
    /(?:^|\n)\s*(Type|Learn First|Prompt|Options|Correct Answer|Explanation|Expected Answer|Accepted Answers|Minimum Word Count)\s*:?\s*/gim;
  const matches = [];
  let match;

  while ((match = labelPattern.exec(normalizedBody)) !== null) {
    matches.push({
      label: String(match[1] || "").trim().toLowerCase(),
      start: match.index,
      contentStart: labelPattern.lastIndex,
    });
  }

  if (matches.length === 0) {
    return {};
  }

  const sections = {};

  for (let index = 0; index < matches.length; index += 1) {
    const current = matches[index];
    const nextStart = index + 1 < matches.length ? matches[index + 1].start : normalizedBody.length;
    sections[current.label] = normalizeImportedTextBlock(
      normalizedBody.slice(current.contentStart, nextStart),
    );
  }

  return sections;
}

function inferImportedItemType({ heading, sections, prompt, importKind }) {
  const explicitType = String(sections.type || "").trim();

  if (explicitType) {
    try {
      return normalizeStandaloneItemType(explicitType);
    } catch (_error) {
      // WHY: Imported files are often inconsistent with labels, so item type
      // detection should fall back to structure-based heuristics.
    }
  }

  const normalizedHeading = normalizeForMatch(heading);

  if (normalizedHeading.includes("fill gap") || normalizedHeading === "gap") {
    return "FILL_GAP";
  }

  if (normalizedHeading.includes("theory")) {
    return "THEORY";
  }

  // WHY: Essay uploads can label sentence-builder gaps as Question 1. Their
  // optional A-D support must not turn the gap into an objective-only item.
  if (importKind === "FILL_GAP" && /{blank}|_{3,}/i.test(String(prompt || ""))) {
    return "FILL_GAP";
  }

  if (normalizeImportedTextBlock(sections.options)) {
    return "OBJECTIVE";
  }

  const normalizedPrompt = String(prompt || "");

  if (/{blank}/i.test(normalizedPrompt) || /_{3,}/.test(normalizedPrompt)) {
    return "FILL_GAP";
  }

  if (/\bfill\s+in\s+the\s+gap\b/i.test(normalizedPrompt)) {
    return "FILL_GAP";
  }

  if (normalizeImportedTextBlock(sections["minimum word count"])) {
    return "THEORY";
  }

  if (normalizeImportedTextBlock(sections["accepted answers"])) {
    return "FILL_GAP";
  }

  if (normalizeImportedTextBlock(sections["expected answer"])) {
    return "THEORY";
  }

  return "OBJECTIVE";
}

function buildImportedUnitTextFallbackFromItems(items) {
  const uniqueLearningBlocks = [];

  for (const item of Array.isArray(items) ? items : []) {
    const learningText = normalizeImportedTextBlock(item?.learningText);

    if (!learningText || uniqueLearningBlocks.includes(learningText)) {
      continue;
    }

    uniqueLearningBlocks.push(learningText);
  }

  return uniqueLearningBlocks.join("\n\n").trim();
}

function parseImportedMinimumWordCount(value) {
  const match = String(value || "").match(/\d+/);

  if (!match) {
    return 0;
  }

  return Number(match[0]);
}


function normalizeStandalonePaperItems(items) {
  if (!Array.isArray(items) || items.length === 0) {
    throw createError(400, "Standalone papers must include at least one item.");
  }

  if (items.length > 60) {
    throw createError(400, "Standalone papers can include up to 60 items.");
  }

  // WHY: Leave room for question text below MongoDB's document limit.
  if (items.reduce((n, item) => n + String(item?.imageDataUrl || "").length, 0) > 8 * 1024 * 1024) {
    throw createError(400, "Pictures in one paper must total less than 6 MB before encoding.");
  }
  return items.map((item, index) => {
    const image = normalizeQuestionImage(item);
    const itemLabel = `Item ${index + 1}`;
    const itemType = normalizeStandaloneItemType(item?.itemType);
    const learningText = String(item?.learningText || "").trim();
    const prompt = String(item?.prompt || "").trim();
    const explanation = String(item?.explanation || "").trim();

    if (!prompt) {
      throw createError(400, `${itemLabel} prompt is required.`);
    }

    if (itemType === "OBJECTIVE") {
      const options = Array.isArray(item?.options)
        ? item.options.map((value) => String(value || "").trim())
        : [];
      const correctIndex = Number(item?.correctIndex);

      if (options.length !== 4 || options.some((option) => !option)) {
        throw createError(
          400,
          `${itemLabel} objective items need exactly four options.`,
        );
      }

      if (!Number.isInteger(correctIndex) || correctIndex < 0 || correctIndex > 3) {
        throw createError(
          400,
          `${itemLabel} objective items need a correct answer between A and D.`,
        );
      }

      return {
        ...image,
        itemType,
        learningText,
        prompt,
        options,
        correctIndex,
        expectedAnswer: "",
        acceptedAnswers: [],
        explanation,
        minWordCount: 0,
      };
    }

    if (itemType === "FILL_GAP") {
      const expectedAnswer = String(item?.expectedAnswer || "").trim();
      const acceptedAnswers = parseStandaloneAcceptedAnswers(
        item?.acceptedAnswers,
      );
      const resolvedAcceptedAnswers = acceptedAnswers.length > 0
        ? acceptedAnswers
        : expectedAnswer
        ? [expectedAnswer]
        : [];

      if (!expectedAnswer) {
        throw createError(400, `${itemLabel} fill-gap items need an answer key.`);
      }

      if (resolvedAcceptedAnswers.length === 0) {
        throw createError(
          400,
          `${itemLabel} fill-gap items need at least one accepted answer.`,
        );
      }

      const suppliedOptions = Array.isArray(item?.options)
        ? item.options.map((value) => String(value || "").trim())
        : [];
      const options = suppliedOptions.some(Boolean) ? suppliedOptions : [];
      // WHY: Optional essay choices must be complete and include an accepted
      // answer. Marking still uses the saved text, never a client answer index.
      if (
        options.length &&
        (options.length !== 4 || options.some((value) => !value))
      ) {
        throw createError(400, `${itemLabel} essay choices need exactly four options.`);
      }
      if (
        options.length &&
        !options.some((option) => resolvedAcceptedAnswers.some(
          (answer) => normalizeForMatch(answer) === normalizeForMatch(option),
        ))
      ) {
        throw createError(400, `${itemLabel} essay choices must include an accepted answer.`);
      }
      return {
        ...image,
        itemType,
        learningText,
        prompt,
        options,
        correctIndex: -1,
        expectedAnswer,
        acceptedAnswers: resolvedAcceptedAnswers,
        explanation,
        minWordCount: 0,
      };
    }

    const expectedAnswer = String(item?.expectedAnswer || "").trim();
    const minWordCount = Number(item?.minWordCount || 0);

    if (!expectedAnswer) {
      throw createError(400, `${itemLabel} theory items need an expected answer.`);
    }

    if (
      !Number.isInteger(minWordCount) ||
      minWordCount < 0 ||
      minWordCount > 1000
    ) {
      throw createError(
        400,
        `${itemLabel} theory min word count must be between 0 and 1000.`,
      );
    }

    return {
      ...image,
      itemType,
      learningText,
      prompt,
      options: [],
      correctIndex: -1,
      expectedAnswer,
      acceptedAnswers: [],
      explanation,
      minWordCount,
    };
  });
}

function parseImportedStandalonePaperFromText(sourceText, { importKind = "" } = {}) {
  const title = extractImportedPaperTitle(sourceText);
  let unitText = extractImportedUnitText(sourceText);
  const blocks = splitImportedPaperBlocks(sourceText);
  const parsedItems = [];
  const errors = [];
  let usedLearningFallbackForUnitText = false;
  const normalizedImportKind = normalizeStandaloneImportKind(importKind, {
    required: false,
  });
  let matchingBlockCount = 0;

  if (blocks.length === 0) {
    errors.push("No structured Test or Exam items were found in the uploaded file.");
  }

  for (const block of blocks) {
    const itemLabel = `${block.heading} ${block.number || parsedItems.length + 1}`;
    const sections = extractImportedQuestionSections(block.body);
    const learningText = normalizeImportedTextBlock(sections["learn first"]);
    const prompt = normalizeImportedTextBlock(sections.prompt);
    const explanation = normalizeImportedTextBlock(sections.explanation);
    const itemType = inferImportedItemType({
      heading: block.heading,
      sections,
      prompt,
      importKind: normalizedImportKind,
    });

    if (normalizedImportKind && itemType !== normalizedImportKind) {
      continue;
    }

    matchingBlockCount += 1;

    if (!prompt) {
      errors.push(`${itemLabel} is missing Prompt.`);
      continue;
    }

    if (itemType === "OBJECTIVE") {
      const options = parseImportedOptionList(sections.options);
      const correctIndex = resolveImportedCorrectIndex(
        sections["correct answer"],
        options,
      );

      if (options.length !== 4 || options.some((option) => !option)) {
        errors.push(`${itemLabel} needs exactly four imported answer options.`);
        continue;
      }

      if (!Number.isInteger(correctIndex) || correctIndex < 0 || correctIndex > 3) {
        errors.push(`${itemLabel} is missing a usable Correct Answer.`);
        continue;
      }

      parsedItems.push({
        itemType,
        learningText,
        prompt,
        options,
        correctIndex,
        expectedAnswer: "",
        acceptedAnswers: [],
        explanation,
        minWordCount: 0,
      });
      continue;
    }

    if (itemType === "FILL_GAP") {
      const expectedAnswer = normalizeImportedTextBlock(
        sections["expected answer"] || sections["correct answer"],
      );
      const acceptedAnswers = parseStandaloneAcceptedAnswers(
        sections["accepted answers"] || expectedAnswer,
      );

      if (!expectedAnswer) {
        errors.push(`${itemLabel} is missing Expected Answer.`);
        continue;
      }

      parsedItems.push({
        itemType,
        learningText,
        prompt,
        // WHY: Preserve supplied A-D choices instead of silently discarding
        // the essay-builder support when importing a Test or Exam draft.
        options: sections.options ? parseImportedOptionList(sections.options) : [],
        correctIndex: -1,
        expectedAnswer,
        acceptedAnswers: acceptedAnswers.length > 0
          ? acceptedAnswers
          : [expectedAnswer],
        explanation,
        minWordCount: 0,
      });
      continue;
    }

    const expectedAnswer = normalizeImportedTextBlock(
      sections["expected answer"] || sections["correct answer"],
    );

    if (!expectedAnswer) {
      errors.push(`${itemLabel} is missing Expected Answer.`);
      continue;
    }

    parsedItems.push({
      itemType,
      learningText,
      prompt,
      options: [],
      correctIndex: -1,
      expectedAnswer,
      acceptedAnswers: [],
      explanation,
      minWordCount: parseImportedMinimumWordCount(sections["minimum word count"]),
    });
  }

  if (!unitText && parsedItems.length > 0) {
    // WHY: Imported classroom files often omit a dedicated UNIT TEXT block, so
    // the saved paper should still keep the readable teaching guidance that was
    // actually supplied in the item-level Learn First sections.
    unitText = buildImportedUnitTextFallbackFromItems(parsedItems);
    usedLearningFallbackForUnitText = unitText.length > 0;
  }

  if (!unitText) {
    errors.push("No UNIT TEXT section was found before the imported items.");
  }

  if (blocks.length > 0 && matchingBlockCount === 0 && normalizedImportKind) {
    errors.push(
      `No structured ${standaloneImportKindLabel(normalizedImportKind)} items were found in the uploaded file.`,
    );
  }

  let normalizedItems = [];

  if (errors.length === 0 && parsedItems.length > 0) {
    try {
      normalizedItems = normalizeStandalonePaperItems(parsedItems);
    } catch (error) {
      errors.push(
        String(
          error?.message || "The imported standalone paper could not be validated.",
        ),
      );
    }
  }

  return {
    title,
    unitText,
    items: normalizedItems,
    blockCount: matchingBlockCount,
    importKind: normalizedImportKind,
    usedLearningFallbackForUnitText,
    errors: dedupeTextList(errors),
  };
}

function buildImportedStandalonePaperReadiness(parsedPaper) {
  const detectedSignals = [];
  const warningNotes = [];
  const missingRequirements = dedupeTextList(parsedPaper.errors);
  const importedItemCount = parsedPaper.items.length;
  const hasMissingRequirements = missingRequirements.length > 0;
  const importLabel = standaloneImportKindLabel(parsedPaper.importKind);

  if (parsedPaper.unitText) {
    detectedSignals.push(
      `Unit text section detected (${countWords(parsedPaper.unitText)} words).`,
    );
  }

  if (parsedPaper.blockCount > 0) {
    detectedSignals.push(
      `${parsedPaper.blockCount} structured item block${
        parsedPaper.blockCount === 1 ? "" : "s"
      } detected.`,
    );
  }

  if (parsedPaper.usedLearningFallbackForUnitText) {
    warningNotes.push(
      "No separate UNIT TEXT section was found, so Unit text was rebuilt from the imported Learn First content.",
    );
  }

  if (importedItemCount > 0 && !hasMissingRequirements) {
    detectedSignals.push(
      `${importedItemCount} standalone paper item${
        importedItemCount === 1 ? "" : "s"
      } imported without AI.`,
    );
  }

  if (importedItemCount > 0 && hasMissingRequirements) {
    warningNotes.push(
      "Some item sections were readable, but no standalone paper draft was populated because the import file is incomplete.",
    );
  }

  const status = hasMissingRequirements ? "needs_attention" : "ready";
  const summary =
    status === "ready"
      ? `The uploaded file was parsed directly into a standalone ${importLabel} draft without AI.`
      : parsedPaper.blockCount === 0
      ? parsedPaper.importKind
        ? `Populate draft could not find a structured ${importLabel} set in this file, so no draft was imported.`
        : "Populate draft could not find a structured Test or Exam item set in this file, so no draft was imported."
      : importedItemCount > 0
      ? "Populate draft stopped because at least one imported item section was incomplete, so no standalone paper draft was populated."
      : "Populate draft could not import this file cleanly, so no standalone paper draft was populated.";

  return {
    status,
    summary,
    detectedSignals: dedupeTextList(detectedSignals),
    missingRequirements,
    warningNotes: dedupeTextList(warningNotes),
  };
}

async function assertTeacherOwnsStandalonePaperContext({
  teacherId,
  studentId,
  subjectId,
}) {
  const [teacher, student, subject] = await Promise.all([
    User.findOne({ _id: teacherId, role: "teacher" })
      .select("assignedStudents subjectSpecialty subjectSpecialties")
      .lean(),
    User.findOne({
      _id: studentId,
      role: "student",
      isArchived: { $ne: true },
    })
      .select("name")
      .lean(),
    Subject.findById(subjectId)
      .select("name icon color")
      .lean(),
  ]);

  if (!teacher) {
    throw createError(404, "Teacher not found.");
  }

  const assignedStudentIds = Array.isArray(teacher.assignedStudents)
    ? teacher.assignedStudents.map((value) => String(value || "").trim())
    : [];

  if (!assignedStudentIds.includes(String(studentId || "").trim())) {
    throw createError(
      403,
      "Teachers can only create standalone papers for assigned students.",
    );
  }

  if (!student) {
    throw createError(404, "Student not found.");
  }

  if (!subject) {
    throw createError(404, "Subject not found.");
  }

  if (!teacherCanTeachSubjectName({ teacher, subjectName: subject.name })) {
    throw createError(
      403,
      "Teachers can only create standalone papers for their own subject.",
    );
  }

  return { student, subject };
}

async function assertTeacherOwnsAssignedStudent({
  teacherId,
  studentId,
}) {
  const [teacher, student] = await Promise.all([
    User.findOne({ _id: teacherId, role: "teacher" })
      .select("assignedStudents")
      .lean(),
    User.findOne({
      _id: studentId,
      role: "student",
      isArchived: { $ne: true },
    })
      .select("name")
      .lean(),
  ]);

  if (!teacher) {
    throw createError(404, "Teacher not found.");
  }

  const assignedStudentIds = Array.isArray(teacher.assignedStudents)
    ? teacher.assignedStudents.map((value) => String(value || "").trim())
    : [];

  if (!assignedStudentIds.includes(String(studentId || "").trim())) {
    throw createError(
      403,
      "Teachers can only view standalone papers for assigned students.",
    );
  }

  if (!student) {
    throw createError(404, "Student not found.");
  }

  return student;
}

async function loadStandalonePaperForTeacher({
  teacherId,
  paperId,
}) {
  const paper = await StandalonePaper.findById(paperId)
    .populate("subjectId", "name icon color")
    .populate("unitId", "title unitNumber")
    .lean();

  if (!paper) {
    throw createError(404, "Standalone paper not found.");
  }

  if (String(paper.teacherId || "") !== String(teacherId || "")) {
    throw createError(403, "You do not have access to this standalone paper.");
  }

  return paper;
}

function serializeStandalonePaper(paper) {
  const unit = paper?.unitId?.title ? {
    id: String(paper.unitId._id), title: paper.unitId.title,
    unitNumber: paper.unitId.unitNumber || null,
  } : null;
  const subject = paper?.subjectId &&
    typeof paper.subjectId === "object" &&
    paper.subjectId !== null
    ? {
        id: String(paper.subjectId._id || paper.subjectId.id || ""),
        name: String(paper.subjectId.name || "").trim(),
        icon: String(paper.subjectId.icon || "").trim(),
        color: String(paper.subjectId.color || "").trim(),
      }
    : null;
  const items = Array.isArray(paper?.items)
    ? paper.items.map((item) => ({
        imageDataUrl: String(item?.imageDataUrl || ""),
        imageDescription: String(item?.imageDescription || ""),
        itemType: String(item?.itemType || "").trim(),
        learningText: String(item?.learningText || "").trim(),
        prompt: String(item?.prompt || "").trim(),
        options: Array.isArray(item?.options)
          ? item.options.map((value) => String(value || "").trim())
          : [],
        correctIndex: Number(item?.correctIndex ?? -1),
        expectedAnswer: String(item?.expectedAnswer || "").trim(),
        acceptedAnswers: Array.isArray(item?.acceptedAnswers)
          ? item.acceptedAnswers.map((value) => String(value || "").trim())
          : [],
        explanation: String(item?.explanation || "").trim(),
        minWordCount: Number(item?.minWordCount || 0),
      }))
    : [];

  return {
    id: String(paper?._id || paper?.id || "").trim(),
    teacherId: String(paper?.teacherId || "").trim(),
    studentId: String(paper?.studentId || "").trim(),
    unitId: String(paper?.unitId?._id || paper?.unitId || ""),
    unit,
    taskCodes: paper?.taskCodes || [],
    learningObjective: String(paper?.learningObjective || ""),
    ...normalizePaperModeSettings({},paper),
    paperKind: normalizeStandalonePaperKind(paper?.paperKind, { required: false }),
    sessionType: normalizeStandalonePaperSessionType(paper?.sessionType, {
      required: false,
    }),
    title: String(paper?.title || "").trim(),
    teacherNote: String(paper?.teacherNote || "").trim(),
    sourceUnitText: String(paper?.sourceUnitText || "").trim(),
    sourceRawText: String(paper?.sourceRawText || "").trim(),
    sourceFileName: String(paper?.sourceFileName || "").trim(),
    sourceFileType: String(paper?.sourceFileType || "").trim(),
    status: String(paper?.status || "draft").trim(),
    targetDate: String(paper?.targetDate || "").trim(),
    allowExitAndResume: paper?.allowExitAndResume === true,
    durationMinutes: Number(paper?.durationMinutes || 0),
    createdAt: paper?.createdAt || null,
    updatedAt: paper?.updatedAt || null,
    publishedAt: paper?.publishedAt || null,
    itemCount: items.length,
    items,
    subject,
  };
}

async function listStandalonePapers({
  teacherId,
  studentId,
  paperKind,
}) {
  await assertTeacherOwnsAssignedStudent({
    teacherId,
    studentId,
  });

  const filter = {
    teacherId,
    studentId,
  };

  if (String(paperKind || "").trim()) {
    filter.paperKind = normalizeStandalonePaperKind(paperKind);
  }

  const papers = await StandalonePaper.find(filter)
    .populate("subjectId", "name icon color")
    .populate("unitId", "title unitNumber")
    .sort({ updatedAt: -1, createdAt: -1 })
    .lean();

  return papers.map((paper) => serializeStandalonePaper(paper));
}

function standalonePaperUnitFilter(subjectId) {
  // WHY: Numbered report units intentionally remain inactive for curriculum
  // progression, but teachers can still link standalone assessments to them.
  // Ordinary archived units have no report task codes and stay unavailable.
  return { subjectId, $or: [
    { isActive: { $ne: false } },
    { unitNumber: { $gte: 1 }, "reportTaskCodes.0": { $exists: true } },
  ] };
}

async function listStandalonePaperUnits({ teacherId, studentId, subjectId }) {
  await assertTeacherOwnsStandalonePaperContext({ teacherId, studentId, subjectId });
  // WHY: Subject -> Unit is the existing qualification curriculum. Never infer
  // a unit number from filenames or create units while browsing assessments.
  const units = await Unit.find(standalonePaperUnitFilter(subjectId)).sort({ unitNumber: 1, baseOrder: 1, title: 1 }).lean();
  return Promise.all(units.map(async unit => ({ id: String(unit._id), title: unit.title,
    unitNumber: unit.unitNumber || null, criteria: (await resolveReportUnit(subjectId,unit._id,null,{teacherId,studentId})).criteria })));
}

async function reusableSubjectIds({ teacherId, studentId }) {
  await assertTeacherOwnsAssignedStudent({ teacherId, studentId });
  const [teacher, timetable, plans] = await Promise.all([
    User.findById(teacherId).select("subjectSpecialty subjectSpecialties assignedStudents").lean(),
    Timetable.find({ studentId }).select("morningSubject afternoonSubject").lean(),
    StudentCertificationPlan.find({ studentId, isActive: true }).select("subjectId").lean(),
  ]);
  // WHY: The selected learner's saved timetable or active qualification plan
  // establishes subject enrolment; the teacher's specialty alone does not.
  const enrolled = [...new Set([
    ...timetable.flatMap(slot => [slot.morningSubject, slot.afternoonSubject]),
    ...plans.map(plan => plan.subjectId),
  ].filter(Boolean).map(String))];
  const subjects = await Subject.find({ _id: { $in: enrolled } }).select("name").lean();
  return { teacher, subjectIds: subjects.filter(subject =>
    teacherCanTeachSubjectName({ teacher, subjectName: subject.name })).map(subject => subject._id) };
}

async function listReusableStandalonePapers({ teacherId, studentId }) {
  const { teacher, subjectIds } = await reusableSubjectIds({ teacherId, studentId });
  const students = await User.find({ _id: { $in: teacher.assignedStudents },
    role: "student", isArchived: { $ne: true } }).select("_id").lean();
  const papers = await StandalonePaper.find({ teacherId, studentId: { $in: students.map(s => s._id) },
    subjectId: { $in: subjectIds } })
    .select("title paperKind status sessionType updatedAt unitId subjectId items.itemType")
    .populate("subjectId", "name icon color").populate("unitId", "title unitNumber").lean();
  // WHY: Numeric curriculum order keeps Unit 2 before Unit 11. Every saved
  // variation remains selectable, including papers originally made for others.
  papers.sort((a, b) => (a.subjectId?.name || "").localeCompare(b.subjectId?.name || "") ||
    (a.unitId?.unitNumber ?? Infinity) - (b.unitId?.unitNumber ?? Infinity) ||
    (a.unitId?.title || "").localeCompare(b.unitId?.title || "") ||
    a.title.localeCompare(b.title) || String(a._id).localeCompare(String(b._id)));
  // WHY: Browsing variations does not need source learner identities, answers,
  // answer keys, private pictures or complete imported documents.
  return papers.map(paper => ({ id: String(paper._id), title: paper.title,
    paperKind: paper.paperKind, status: paper.status, sessionType: paper.sessionType,
    updatedAt: paper.updatedAt, itemCount: paper.items.length,
    unitId: String(paper.unitId?._id || ""),
    unit: paper.unitId ? { id: String(paper.unitId._id), title: paper.unitId.title,
      unitNumber: paper.unitId.unitNumber ?? null } : null,
    subject: { id: String(paper.subjectId._id), name: paper.subjectId.name,
      icon: paper.subjectId.icon, color: paper.subjectId.color } }));
}

async function reuseStandalonePaper({ teacherId, paperId, studentId, expectedUpdatedAt }) {
  const source = await loadStandalonePaperForTeacher({ teacherId, paperId });
  const subjectId = String(source.subjectId?._id || source.subjectId);
  await assertTeacherOwnsStandalonePaperContext({ teacherId, studentId: String(source.studentId), subjectId });
  const { subjectIds } = await reusableSubjectIds({ teacherId, studentId });
  if (!subjectIds.some(id => String(id) === subjectId)) {
    throw createError(403, "Choose a paper for a subject this learner studies and you teach.");
  }
  // WHY: A changed source must be reviewed again before this explicit copy.
  if (!expectedUpdatedAt || new Date(expectedUpdatedAt).getTime() !== new Date(source.updatedAt).getTime()) {
    throw createError(409, "The source paper changed. Refresh papers and choose its current variation.");
  }
  const unitId = source.unitId?._id || source.unitId || null;
  if (unitId && !await Unit.exists({ _id: unitId, ...standalonePaperUnitFilter(subjectId) })) {
    throw createError(409, "The source unit is unavailable. Update its unit assignment before reusing it.");
  }
  // WHY: Only authored content is copied. Draft status and an unset lesson date
  // require teacher review; publish/recovery dates, sittings and results stay behind.
  const content = serializeStandalonePaper(source);
  const created = await StandalonePaper.create({ teacherId, studentId, subjectId, unitId, taskCodes:source.taskCodes||[], learningObjective:source.learningObjective||"", ...normalizePaperModeSettings({},source),
    paperKind: content.paperKind, sessionType: content.sessionType, title: content.title,
    teacherNote: content.teacherNote, sourceUnitText: content.sourceUnitText,
    sourceRawText: content.sourceRawText, sourceFileName: content.sourceFileName,
    sourceFileType: content.sourceFileType, items: content.items,
    durationMinutes: content.durationMinutes, targetDate: "", status: "draft",
    reusedFromPaperId: source._id, reusedFromUpdatedAt: source.updatedAt });
  return serializeStandalonePaper(await loadStandalonePaperForTeacher({ teacherId, paperId: created._id }));
}

async function assignStandalonePaperUnit({ teacherId, paperId, studentId, unitId, expectedUnitId }) {
  const existing = await loadStandalonePaperForTeacher({ teacherId, paperId });
  if (String(existing.studentId) !== String(studentId)) {
    throw createError(403, "This paper does not belong to the selected learner.");
  }
  const subjectId = String(existing.subjectId?._id || existing.subjectId);
  await assertTeacherOwnsStandalonePaperContext({ teacherId, studentId, subjectId });
  const nextId = String(unitId || "").trim();
  const previousId = String(existing.unitId?._id || existing.unitId || "");
  // WHY: Assignment requires an explicit current value so a stale teacher tab
  // cannot silently overwrite another authorized unit-assignment decision.
  if (typeof expectedUnitId !== "string" || expectedUnitId !== previousId) {
    throw createError(409, "The paper's unit changed. Refresh papers and try again.");
  }
  if (nextId && (!mongoose.isValidObjectId(nextId) ||
      !await Unit.exists({ _id: nextId, ...standalonePaperUnitFilter(subjectId) }))) {
    throw createError(400, "Select a saved unit from this learner's subject qualification.");
  }
  if (nextId === previousId) return serializeStandalonePaper(existing);
  // WHY: A sitting in progress must keep its original assignment context.
  if (await StandalonePaperSession.exists({ paperId, status: "active" })) {
    throw createError(409, "Wait until the active student sitting finishes before changing its unit.");
  }
  // WHY: This is assignment metadata only. Never update question content,
  // sessions, marks, result packages, other learners or the shared Unit record.
  const saved = await StandalonePaper.findOneAndUpdate({
    _id: paperId, teacherId, studentId, unitId: previousId || null,
  }, {
    $set: { unitId: nextId || null, taskCodes: [], learningObjective: "" },
    $push: { unitAssignmentHistory: {
      previousUnitId: previousId || null, unitId: nextId || null,
      teacherId, occurredAt: new Date(),
    } },
  }, { new: true, runValidators: true })
    .populate("subjectId", "name icon color")
    .populate("unitId", "title unitNumber")
    .lean();
  if (!saved) throw createError(409, "The paper changed. Refresh papers and try again.");
  console.info("[standalone-paper] unit_assigned", { paperId: String(paperId),
    studentId: String(studentId), teacherId: String(teacherId), unitId: nextId });
  return serializeStandalonePaper(saved);
}

async function normalizePaperCurriculum(payload, existing, subjectId) {
  const previous = String(existing?.unitId?._id || existing?.unitId || "");
  const unitId = payload.unitId === undefined ? previous : String(payload.unitId || "").trim();
  const unitChanged = unitId !== previous;
  const rawCodes = payload.taskCodes ?? (unitChanged ? [] : existing?.taskCodes) ?? [];
  if(!Array.isArray(rawCodes)) throw createError(400,"Select valid Task Focus criteria.");
  const taskCodes=[...new Set(rawCodes.map(code=>String(code).trim().toUpperCase()))];
  if(taskCodes.some(code=>!/^[PMD]\d+$/.test(code))||taskCodes.length>12) throw createError(400,"Select valid Task Focus criteria.");
  if(!unitId) {
    if(taskCodes.length) throw createError(400,"Choose the unit before its learning objectives.");
    return {unitId:null,taskCodes:[],learningObjective:""};
  }
  if(!mongoose.isValidObjectId(unitId)||!await Unit.exists({_id:unitId,...standalonePaperUnitFilter(subjectId)}))
    throw createError(400,"Select an existing unit for this subject.");
  const unit=await resolveReportUnit(subjectId,unitId);
  if(taskCodes.some(code=>!unit.criteria.some(c=>c.code===code))) throw createError(400,"Choose objectives from this exact unit.");
  const learningObjective=taskCodes.map(code=>unit.criteria.find(c=>c.code===code)?.canonicalObjective||"").filter(Boolean).join("\n");
  return {unitId,taskCodes,learningObjective};
}

async function createStandalonePaper({
  teacherId,
  payload,
}) {
  const studentId = String(payload.studentId || "").trim();
  const subjectId = String(payload.subjectId || "").trim();
  const paperKind = normalizeStandalonePaperKind(payload.paperKind);
  const sessionType = normalizeStandalonePaperSessionType(payload.sessionType);
  const title = String(payload.title || "").trim();
  const teacherNote = String(payload.teacherNote || "").trim();
  const sourceUnitText = String(payload.sourceUnitText || "").trim();
  const sourceRawText = String(payload.sourceRawText || "").trim();
  const sourceFileName = String(payload.sourceFileName || "").trim();
  const sourceFileType = String(payload.sourceFileType || "").trim();
  const targetDate = normalizeDateKey(payload.targetDate);
  const durationMinutes = normalizeDurationMinutes(payload.durationMinutes);
  const items = normalizeStandalonePaperItems(payload.items);

  if (!title) {
    throw createError(400, "Standalone paper title is required.");
  }

  const { subject } = await assertTeacherOwnsStandalonePaperContext({
    teacherId,
    studentId,
    subjectId,
  });

  const curriculum = await normalizePaperCurriculum(payload,{},subjectId);
  const created = await StandalonePaper.create({
    ...curriculum,
    teacherId,
    studentId,
    subjectId,
    ...normalizePaperModeSettings(payload),
    paperKind,
    sessionType,
    title,
    teacherNote,
    sourceUnitText,
    sourceRawText,
    sourceFileName,
    sourceFileType,
    targetDate,
    durationMinutes,
    status: "draft",
    items,
  });

  const saved = await StandalonePaper.findById(created._id)
    .populate("subjectId", "name icon color")
    .populate("unitId", "title unitNumber")
    .lean();

  console.info("[standalone-paper] created", {
    paperId: String(created._id || ""),
    teacherId: String(teacherId || ""),
    studentId,
    subjectId,
    paperKind,
    itemCount: items.length,
  });

  return serializeStandalonePaper(saved || { ...created.toObject(), subjectId: subject });
}

async function updateStandalonePaper({
  teacherId,
  paperId,
  payload,
}) {
  const existing = await loadStandalonePaperForTeacher({
    teacherId,
    paperId,
  });

  const studentId = String(existing.studentId || "").trim();
  const subjectId = String(existing.subjectId?._id || existing.subjectId || "").trim();

  await assertTeacherOwnsStandalonePaperContext({
    teacherId,
    studentId,
    subjectId,
  });

  // Accommodation updates do not change the paper contents or the sitting.
  if (Object.hasOwn(payload, "allowExitAndResume")) {
    if (Object.keys(payload).length !== 1 || typeof payload.allowExitAndResume !== "boolean") {
      throw createError(400, "Update allowExitAndResume separately as a boolean.");
    }
    const updated = await StandalonePaper.findOneAndUpdate(
      { _id: paperId, teacherId, studentId },
      { $set: { allowExitAndResume: payload.allowExitAndResume } },
      { new: true },
    ).populate("subjectId", "name icon color").populate("unitId", "title unitNumber").lean();
    if (!updated) throw createError(404, "Standalone paper not found.");
    return serializeStandalonePaper(updated);
  }

  const nextPaperKind = String(payload.paperKind || existing.paperKind || "").trim()
    ? normalizeStandalonePaperKind(payload.paperKind || existing.paperKind)
    : normalizeStandalonePaperKind(existing.paperKind);
  const nextSessionType = String(
    payload.sessionType !== undefined ? payload.sessionType : existing.sessionType,
  ).trim()
    ? normalizeStandalonePaperSessionType(
        payload.sessionType !== undefined ? payload.sessionType : existing.sessionType,
      )
    : normalizeStandalonePaperSessionType(existing.sessionType);

  if (nextPaperKind !== normalizeStandalonePaperKind(existing.paperKind)) {
    throw createError(400, "paperKind cannot be changed after the draft is created.");
  }

  if (String(existing.status || "").trim() === "published") {
    throw createError(
      409,
      "Published standalone papers must be unpublished before they can be edited.",
    );
  }

  const nextTitle = String(
    payload.title !== undefined ? payload.title : existing.title,
  ).trim();

  if (!nextTitle) {
    throw createError(400, "Standalone paper title is required.");
  }

  const items = normalizeStandalonePaperItems(
    payload.items !== undefined ? payload.items : existing.items,
  );

  const curriculum = await normalizePaperCurriculum(payload,existing,subjectId);
  const previousUnitId=String(existing.unitId?._id||existing.unitId||"");
  const changesUnit=String(curriculum.unitId||"")!==previousUnitId;
  if(changesUnit && await StandalonePaperSession.exists({paperId,status:"active"})) throw createError(409,"Wait until the active student sitting finishes.");
  const update = {
    ...curriculum,    ...normalizePaperModeSettings(payload,existing),
    sessionType: nextSessionType,
    title: nextTitle,
    teacherNote: String(
      payload.teacherNote !== undefined ? payload.teacherNote : existing.teacherNote,
    ).trim(),
    sourceUnitText: String(
      payload.sourceUnitText !== undefined
        ? payload.sourceUnitText
        : existing.sourceUnitText,
    ).trim(),
    sourceRawText: String(
      payload.sourceRawText !== undefined
        ? payload.sourceRawText
        : existing.sourceRawText,
    ).trim(),
    sourceFileName: String(
      payload.sourceFileName !== undefined
        ? payload.sourceFileName
        : existing.sourceFileName,
    ).trim(),
    sourceFileType: String(
      payload.sourceFileType !== undefined
        ? payload.sourceFileType
        : existing.sourceFileType,
    ).trim(),
    targetDate: normalizeDateKey(
      payload.targetDate !== undefined ? payload.targetDate : existing.targetDate,
    ),
    durationMinutes: normalizeDurationMinutes(
      payload.durationMinutes !== undefined
        ? payload.durationMinutes
        : existing.durationMinutes,
    ),
    items,
  };

  if(changesUnit){
    const saved=await StandalonePaper.findOneAndUpdate({_id:paperId,teacherId,unitId:previousUnitId||null,status:"draft"},
      {$set:update,$push:{unitAssignmentHistory:{previousUnitId:previousUnitId||null,unitId:curriculum.unitId,teacherId,occurredAt:new Date()}}},
      {new:true,runValidators:true});
    if(!saved) throw createError(409,"The draft changed. Refresh before saving.");
  } else await StandalonePaper.findByIdAndUpdate(paperId, update);

  const saved = await StandalonePaper.findById(paperId)
    .populate("subjectId", "name icon color")
    .populate("unitId", "title unitNumber")
    .lean();

  console.info("[standalone-paper] updated", {
    paperId: String(paperId || ""),
    teacherId: String(teacherId || ""),
    itemCount: items.length,
  });

  return serializeStandalonePaper(saved);
}

async function deleteStandalonePaper({
  teacherId,
  paperId,
}) {
  const existing = await loadStandalonePaperForTeacher({
    teacherId,
    paperId,
  });

  if (String(existing.status || "").trim() !== "draft") {
    throw createError(400, "Only draft standalone papers can be deleted.");
  }

  await StandalonePaper.findByIdAndDelete(paperId);

  console.info("[standalone-paper] deleted", {
    paperId: String(paperId || ""),
    teacherId: String(teacherId || ""),
  });

  return { success: true, paperId: String(paperId || "") };
}

async function uploadStandalonePaperSourceDraft({
  teacherId,
  payload,
  file,
}) {
  const studentId = String(payload.studentId || "").trim();
  const subjectId = String(payload.subjectId || "").trim();
  const paperKind = normalizeStandalonePaperKind(payload.paperKind);
  const sessionType = normalizeStandalonePaperSessionType(payload.sessionType);
  const title = String(payload.title || "").trim();
  const targetDate = normalizeDateKey(payload.targetDate);
  const { subject } = await assertTeacherOwnsStandalonePaperContext({
    teacherId,
    studentId,
    subjectId,
  });
  const extractedSource = await extractTextFromUploadedSource(file, {
    minCharacters: 20,
  });
  const parsedPaper = parseImportedStandalonePaperFromText(
    extractedSource.extractedText,
    {
      importKind: payload.importKind,
    },
  );
  const draftReadiness = buildImportedStandalonePaperReadiness(parsedPaper);

  const prefilledPaper =
    draftReadiness.status === "ready"
      ? serializeStandalonePaper({
          id: "",
          teacherId,
          studentId,
          subjectId: subject,
          paperKind,
          sessionType,
          title:
            title ||
            parsedPaper.title ||
            `${subject.name} ${paperKind === "EXAM" ? "Exam" : "Test"}`,
          teacherNote: "",
          sourceUnitText: parsedPaper.unitText,
          sourceRawText: extractedSource.extractedText,
          sourceFileName: extractedSource.fileName,
          sourceFileType: extractedSource.mimeType,
          status: "draft",
          targetDate,
          durationMinutes: 0,
          createdAt: null,
          updatedAt: null,
          publishedAt: null,
          items: parsedPaper.items,
        })
      : null;

  return {
    fileName: extractedSource.fileName,
    mimeType: extractedSource.mimeType,
    sourceKind: extractedSource.sourceKind,
    extractedText: extractedSource.extractedText,
    extractedCharacterCount: extractedSource.extractedCharacterCount,
    draftReadiness,
    prefilledPaper,
  };
}

// Atomically add pictures to one reviewed, unpublished teacher draft.
async function addStandaloneDraftPictures({ teacherId, paperId, payload }) {
  const expected = payload?.expectedUpdatedAt;
  const pictures = payload?.pictures;
  if (typeof expected !== "string" ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(expected) ||
      !Number.isFinite(Date.parse(expected)) ||
      new Date(expected).toISOString() !== expected ||
      !Array.isArray(pictures) || pictures.length < 1 || pictures.length > 60) {
    throw createError(400, "A valid draft revision and 1–60 pictures are required.");
  }
  const paper = await loadStandalonePaperForTeacher({ teacherId, paperId });
  const conflict = () => createError(409, "The draft changed or is no longer eligible. Refresh the preview.");
  if (paper.status !== "draft" || paper.publishedAt != null ||
      paper.updatedAt?.toISOString?.() !== expected) throw conflict();

  const filter = { _id: paper._id, teacherId, status: "draft", publishedAt: null,
    updatedAt: new Date(expected) };
  const now = new Date(Math.max(Date.now(), Date.parse(expected) + 1));
  const changes = { updatedAt: now };
  const seen = new Set();
  let total = paper.items.reduce((sum, item) => sum + String(item.imageDataUrl || "").length, 0);
  for (const picture of pictures) {
    const index = picture?.itemIndex;
    if (!Number.isInteger(index) || index < 0 || index >= paper.items.length || seen.has(index)) {
      throw createError(400, "Each picture must identify one unique, existing question.");
    }
    seen.add(index);
    const previous = paper.items[index];
    if (previous.imageDataUrl || previous.imageDescription) throw conflict();
    const image = normalizeQuestionImage(picture);
    if (!image.imageDataUrl) throw createError(400, "Each entry must include a picture.");
    total += image.imageDataUrl.length;
    const path = "items." + index + ".";
    // Keep an independent atomic emptiness check as well as the draft revision check.
    filter[path + "imageDataUrl"] = { $in: ["", null] };
    filter[path + "imageDescription"] = { $in: ["", null] };
    changes[path + "imageDataUrl"] = image.imageDataUrl;
    changes[path + "imageDescription"] = image.imageDescription;
    changes[path + "imageUpdatedAt"] = now;
    changes[path + "imageUpdatedBy"] = teacherId;
  }
  if (total > 8 * 1024 * 1024) throw createError(400, "Pictures in one paper exceed the encoded limit.");
  const updated = await StandalonePaper.findOneAndUpdate(filter, { $set: changes },
    { new: true, runValidators: true, timestamps: false })
    .populate("subjectId", "name icon color").populate("unitId", "title unitNumber").lean();
  if (!updated) throw conflict();
  return serializeStandalonePaper(updated);
}

async function updateStandalonePaperImage({ teacherId, paperId, itemIndex, payload }) {
  const paper = await loadStandalonePaperForTeacher({ teacherId, paperId });
  const index = Number(itemIndex);
  if (!Number.isInteger(index) || index < 0 || index >= paper.items.length) {
    throw createError(400, "Choose an existing question.");
  }
  const image = normalizeQuestionImage(payload);
  const total = paper.items.reduce((n, item, i) => n + (i === index ? image.imageDataUrl : String(item.imageDataUrl || "")).length, 0);
  if (total > 8 * 1024 * 1024) throw createError(400, "Pictures in one paper must total less than 6 MB before encoding.");
  // WHY: Published papers accept image-only corrections. Never rewrite items,
  // answers, marks or sitting state; reject concurrent teacher edits.
  const updated = await StandalonePaper.findOneAndUpdate(
    { _id: paper._id, updatedAt: paper.updatedAt },
    { $set: {
      [`items.${index}.imageDataUrl`]: image.imageDataUrl,
      [`items.${index}.imageDescription`]: image.imageDescription,
      [`items.${index}.imageUpdatedAt`]: new Date(),
      [`items.${index}.imageUpdatedBy`]: teacherId,
    } }, { new: true, runValidators: true },
  ).populate("subjectId", "name icon color").populate("unitId", "title unitNumber").lean();
  if (!updated) throw createError(409, "The paper changed. Refresh it before saving the picture.");
  return serializeStandalonePaper(updated);
}

module.exports = {
  listReusableStandalonePapers,
  reuseStandalonePaper,
  listStandalonePaperUnits,
  assignStandalonePaperUnit,
  normalizeQuestionImage,
  addStandaloneDraftPictures,
  updateStandalonePaperImage,
  listStandalonePapers,
  createStandalonePaper,
  updateStandalonePaper,
  deleteStandalonePaper,
  uploadStandalonePaperSourceDraft,
  serializeStandalonePaper,
};
