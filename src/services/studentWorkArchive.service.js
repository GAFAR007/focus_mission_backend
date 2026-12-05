/**
 * WHAT: Downloads a student's Task Focus teacher PDF or unit-based evidence ZIP.
 * WHY: Teachers need dated, auditable PDF folders without mixing repeated task
 * codes across units, changing results, or exporting another teacher's work.
 * HOW: Reuse the authorized portfolio loader and existing PDF renderers; package
 * current linked result snapshots and retained uploads in explicit stage folders.
 * Half-term exports separately select submitted, fully marked historical results
 * using the final marking date and configured school calendar, never mission recency.
 */
const JSZip = require('jszip');
const PDFDocument = require('pdfkit');
const { createHash } = require('node:crypto');
const Mission = require('../models/Mission');
const ResultPackage = require('../models/ResultPackage');
const QuestionEvidenceFile = require('../models/QuestionEvidenceFile');
const User = require('../models/User');
const Unit = require('../models/Unit');
const Timetable = require('../models/Timetable');
const { getReportingCalendars } = require('./school.service');
const { missionStage, objectiveEvidence, essayEvidence, theoryEvidence, calculateWeightedScore,
  resolveCriterionWording, resolveReportUnit, selectCurrentEvidenceMissions } = require('./criterionReport.service');
const { loadStudentPortfolio, sortCodes } = require('./studentPowerpoint.service');
const { buildCriterionReportPdf } = require('./criterionReport.service');
const { buildResultReportPdfBuffer } = require('./result.service');
const { openEvidenceDownload } = require('./questionEvidence.service');

const MIME = 'application/zip';
const MAX_ARCHIVE_BYTES = 200 * 1024 * 1024;
const STAGES = Object.freeze([
  { key: 'q5', label: 'Q5', folder: 'Q5 Multiple Choice Question Evidence' },
  { key: 'q8', label: 'Q8', folder: 'Q8 Multiple Choice Question Evidence' },
  { key: 'essay', label: 'Essay', folder: 'Essay Multiple Choice Question Evidence' },
  { key: 'theory', label: 'Theory', folder: 'Theory Evidence' },
  { key: 'assessmentA', label: 'Assessment A', folder: 'Assessment Evidence' },
  { key: 'assessmentB', label: 'Assessment B', folder: 'Assessment Evidence' },
]);
const failure = (statusCode, message, code) => Object.assign(new Error(message), { statusCode, code });
function safePart(value, max = 100) {
  const clean = String(value || '').replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/g, '-').replace(/\s+/g, ' ').trim().slice(0, max).replace(/[. ]+$/g, '');
  return !clean || /^\.+$/.test(clean) ? 'Unnamed' : /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(clean) ? `_${clean}` : clean;
}
function safeFileName(value, max = 160) {
  const clean = safePart(value, 255);
  const extension = /\.[a-z0-9]{1,8}$/i.exec(clean)?.[0] || '';
  // WHY: Keep the original type recognisable even when a long upload name is
  // shortened for a portable ZIP path.
  return extension ? safePart(clean.slice(0, -extension.length), max - extension.length) + extension : safePart(clean, max);
}
function londonDate(date) {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(date);
  const value = type => parts.find(part => part.type === type).value;
  return `${value('year')}-${value('month')}-${value('day')}`;
}
function unitLabel(unit) {
  return unit?.unitNumber ? `Unit ${unit.unitNumber} - ${unit.title}` : unit?.title || 'Unit not assigned';
}

// This small PDF is the dated unit overview or an explicit missing-evidence
// notice. The existing renderers remain authoritative for detailed reports.
function buildOverviewPdf({ student, subject, unit, downloadedOn, reports = [], stage }) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margins: { top: 44, bottom: 44, left: 44, right: 44 }, info: { Title: 'Student Task Focus Work Report', Author: 'Focus Mission' } });
    const chunks = [];
    doc.on('data', chunk => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    doc.font('Helvetica-Bold').fontSize(22).fillColor('#17365D').text('Student Task Focus Work Report');
    doc.moveDown(0.5).font('Helvetica').fontSize(11).fillColor('#17243A');
    for (const line of [student.name, subject.name, unitLabel(unit), `Downloaded: ${downloadedOn} (Europe/London)`]) doc.text(line);
    doc.moveDown();
    if (stage) {
      doc.font('Helvetica-Bold').fontSize(15).text(`${reports[0].taskCode} - ${stage.label}`);
      doc.moveDown(0.5).font('Helvetica').fontSize(11).text(reports[0][stage.key].status === 'not_created'
        ? 'This optional evidence has not been created.'
        : 'No current submitted evidence is available for this stage.');
    } else {
      doc.font('Helvetica').fontSize(10).fillColor('#607493').text('Each criterion folder contains its detailed report and current saved evidence. Pending work is labelled and is not counted as completed.');
      for (const report of reports) {
        if (doc.y > doc.page.height - 150) doc.addPage();
        doc.moveDown().font('Helvetica-Bold').fontSize(14).fillColor('#17365D').text(report.taskCode);
        doc.font('Helvetica').fontSize(10.5).fillColor('#17243A').text(report.criterionWording || 'Learning objective not added yet.');
        const score = report.calculation.status === 'pending' ? 'Pending' : `${report.calculation.overallPercent}%`;
        doc.text(`Overall score: ${score} | ${report.criterionStatus.passed ? 'Passed' : 'Not yet achieved'}`);
        doc.fillColor('#607493').text(`Detailed report: ${report.taskCode}/Focus Work Report.pdf`);
      }
    }
    doc.end();
  });
}

async function loadCurrentEvidence({ teacherId, report, stage, remainingBytes }) {
  const evidence = report[stage.key];
  if (!evidence.resultPackageId) return null;
  // WHY: Recheck exact unit/result links before reading immutable evidence.
  // Refuse moved or mismatched evidence rather than substituting another result.
  const [mission, result] = await Promise.all([
    Mission.findOne({ _id: evidence.missionId, latestResultPackageId: evidence.resultPackageId,
      studentId: report.student.id, subjectId: report.subject.id, unitId: report.unit?.id || null,
      taskCodes: report.taskCode, isArchived: { $ne: true },
      $or: [{ status: 'published' }, { status: { $exists: false } }, { status: 'draft', createdBy: teacherId }],
    }).select('_id').lean(),
    ResultPackage.findOne({ _id: evidence.resultPackageId, missionId: evidence.missionId,
      studentId: report.student.id, subjectId: report.subject.id }).lean(),
  ]);
  if (!mission || !result) throw failure(409, 'Student work changed while preparing the ZIP. Please retry.', 'WORK_ARCHIVE_CHANGED');
  const files = await QuestionEvidenceFile.find({ resultPackageId: result._id, missionId: mission._id,
    studentId: report.student.id, subjectId: report.subject.id, status: 'submitted' }).sort({ questionIndex: 1, _id: 1 }).lean();
  const attachments = [];
  let size = 0;
  for (const file of files) {
    const { stream } = await openEvidenceDownload({ actorId: teacherId, actorRole: 'teacher', evidenceId: String(file._id) });
    const chunks = [];
    for await (const chunk of stream) {
      size += chunk.length;
      // WHY: Bound retained binary evidence in memory; return an explicit error
      // instead of silently dropping uploads from an oversized archive.
      if (size > remainingBytes) throw failure(413, 'This student archive is too large for one download.', 'WORK_ARCHIVE_TOO_LARGE');
      chunks.push(chunk);
    }
    const bytes = Buffer.concat(chunks);
    if (bytes.length !== file.fileSize || createHash('sha256').update(bytes).digest('hex') !== file.fileHash) {
      throw failure(409, 'An original evidence file could not be verified. Please retry.', 'WORK_ARCHIVE_EVIDENCE_UNAVAILABLE');
    }
    attachments.push({ fileName: `Question ${file.questionIndex + 1} - ${safeFileName(file.originalFileName)}`, bytes });
  }
  return { resultPackage: result, attachments };
}

async function buildStudentWorkArchive(portfolio, { teacherId, downloadedAt = new Date(), loadEvidence = loadCurrentEvidence } = {}) {
  const downloadedOn = londonDate(downloadedAt);
  if (!portfolio.reports.length) throw failure(404, 'No Task Focus reports are available for this student yet.', 'WORK_ARCHIVE_EMPTY');
  const units = new Map();
  for (const report of portfolio.reports) {
    const key = `${report.subject.id}:${report.unit?.id || 'unassigned'}`;
    if (!units.has(key)) units.set(key, []);
    units.get(key).push(report);
  }
  const zip = new JSZip();
  let size = 0;
  const folders = new Set();
  function add(folder, fileName, bytes) {
    size += bytes.length;
    if (size > MAX_ARCHIVE_BYTES) throw failure(413, 'This student archive is too large for one download.', 'WORK_ARCHIVE_TOO_LARGE');
    // WHY: Duplicate upload names must not overwrite other evidence bytes.
    const dot = fileName.lastIndexOf('.');
    const stem = dot > 0 ? fileName.slice(0, dot) : fileName;
    const extension = dot > 0 ? fileName.slice(dot) : '';
    let unique = fileName;
    for (let n = 2; folder.file(unique); n++) unique = `${stem} (${n})${extension}`;
    folder.file(unique, bytes, { date: downloadedAt });
  }
  for (const reports of units.values()) {
    const first = reports[0];
    const context = { student: portfolio.student, subject: first.subject, unit: first.unit, downloadedOn };
    const title = [safePart(portfolio.student.name, 60), safePart(first.subject.name, 40),
      first.unit?.unitNumber ? `Unit ${first.unit.unitNumber}` : 'Unit number not assigned', safePart(first.unit?.title || 'Unit not assigned', 80), downloadedOn].join(' - ');
    let folderName = title;
    for (let n = 2; folders.has(folderName); n++) folderName = `${title} (${n})`;
    folders.add(folderName);
    const root = zip.folder(folderName);
    const ordered = sortCodes(reports.map(report => report.taskCode)).map(code => reports.find(report => report.taskCode === code));
    add(root, 'Student Task Focus Work Report.pdf', await buildOverviewPdf({ ...context, reports: ordered }));
    for (const report of ordered) {
      const criterion = root.folder(safePart(report.taskCode));
      add(criterion, 'Focus Work Report.pdf', await buildCriterionReportPdf(report, { copyType: 'teacher' }));
      for (const stage of STAGES) {
        const folder = criterion.folder(stage.folder);
        const data = await loadEvidence({ teacherId, report, stage, remainingBytes: MAX_ARCHIVE_BYTES - size });
        if (data) {
          add(folder, `${stage.label} Evidence.pdf`, await buildResultReportPdfBuffer({ resultPackage: data.resultPackage }));
          for (const file of data.attachments) add(folder, safePart(file.fileName, 200), file.bytes);
        } else {
          add(folder, `${stage.label} - Evidence Status.pdf`, await buildOverviewPdf({ ...context, reports: [report], stage }));
        }
      }
    }
  }
  console.info('[student-work-archive] complete', { units: units.size, criteria: portfolio.reports.length, uncompressedBytes: size });
  return { bytes: await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }),
    fileName: `${safePart(portfolio.student.name, 80)} - Task Focus Work - ${downloadedOn}.zip`, mimeType: MIME };
}
async function exportStudentWorkArchive({ teacherId, studentId }) {
  console.info('[student-work-archive] start');
  const portfolio = await loadStudentPortfolio({ teacherId, studentId });
  return buildStudentWorkArchive(portfolio, { teacherId });
}
async function exportStudentTeacherPdf({ teacherId, studentId }) {
  // WHY: Reuse the same authorized, unit-scoped portfolio as PPTX and ZIP.
  // A teacher copy is a static PDF with no editable answer fields.
  const portfolio = await loadStudentPortfolio({ teacherId, studentId });
  if (!portfolio.reports.length) throw failure(404, 'No Task Focus reports are available for this student yet.', 'WORK_ARCHIVE_EMPTY');
  const downloadedOn = londonDate(new Date());
  return { bytes: await buildCriterionReportPdf(portfolio.reports[0], {
    copyType: 'teacher', reports: portfolio.reports, downloadedOn,
  }), fileName: `${safePart(portfolio.student.name, 80)}-Teacher-copy-${downloadedOn}.pdf`, mimeType: 'application/pdf' };
}
async function markedArchiveContext({ teacherId, studentId }) {
  const [teacher, student] = await Promise.all([
    User.findOne({ _id: teacherId, role: 'teacher', assignedStudents: studentId }).select('_id').lean(),
    User.findOne({ _id: studentId, role: 'student', isArchived: { $ne: true } }).select('name').lean(),
  ]);
  // WHY: A school-scoped ID alone is insufficient; retain assigned-student and
  // timetable-subject ownership for every history export and options request.
  if (!teacher || !student) throw failure(403, 'You can only download work for your assigned students.', 'PORTFOLIO_ACCESS_DENIED');
  const timetable = await Timetable.find({ studentId, $or: [
    { morningTeacherId: teacherId }, { afternoonTeacherId: teacherId },
  ] }).select('morningSubject afternoonSubject morningTeacherId afternoonTeacherId').lean();
  const subjects = [...new Set(timetable.flatMap(row => [
    String(row.morningTeacherId) === String(teacherId) ? String(row.morningSubject || '') : '',
    String(row.afternoonTeacherId) === String(teacherId) ? String(row.afternoonSubject || '') : '',
  ]).filter(Boolean))];
  const units = await Unit.find({ subjectId: { $in: subjects } }).sort({ unitNumber: 1, title: 1, _id: 1 }).select('subjectId title unitNumber').lean();
  return { student, units };
}
async function getMarkedArchiveOptions(args) {
  const { units } = await markedArchiveContext(args);
  return { units: units.map(unit => ({ id: String(unit._id), title: unit.title, unitNumber: unit.unitNumber || null })),
    calendars: await getReportingCalendars() };
}
function markedAtDownload(result, downloadedAt) {
  if (!result.meta?.submitTime) return null;
  const submitted = new Date(result.meta?.submitTime);
  const cutoff = downloadedAt.getTime();
  if (!Number.isFinite(submitted.getTime()) || submitted.getTime() > cutoff ||
      (result.updatedAt && new Date(result.updatedAt).getTime() > cutoff)) return null;
  const evidence = result.evidence || {};
  const questions = Array.isArray(evidence.questions) ? evidence.questions : [];
  const score = result.meta?.score || {};
  const validScore = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100;
  const dates = [];
  if (result.missionType === 'THEORY') {
    // WHY: A partial question review or a zero score is not a missing mark.
    if (evidence.reviewStatus !== 'scored' || !questions.length ||
        !questions.every(question => validScore(question.teacherScorePercent))) return null;
    dates.push(...questions.map(question => question.scoredAt).filter(Boolean));
  } else if (result.missionType === 'ESSAY_BUILDER' || evidence.manualTeacherResult === true || evidence.teacherReviewStatus) {
    if (evidence.teacherReviewStatus !== 'scored' || !(evidence.teacherReview?.scoreTotal > 0) ||
        !validScore(evidence.teacherReview?.scorePercent)) return null;
    if (evidence.teacherReview.scoredAt) dates.push(evidence.teacherReview.scoredAt);
  } else {
    // WHY: Objective work is marked on submission. Require actual marking
    // evidence for every question rather than inferring it from a default 0%.
    if (!(score.total > 0) || !validScore(score.percent) || !questions.length ||
        !questions.every(question => typeof question.correctness === 'boolean' || typeof question.isCorrect === 'boolean' ||
          (Number.isFinite(question.pointsEarned) && Number.isFinite(question.maxPoints) &&
            question.maxPoints > 0 && question.pointsEarned >= 0 && question.pointsEarned <= question.maxPoints))) return null;
    dates.push(submitted);
  }
  const marked = dates.length ? dates.map(value => new Date(value)) : [new Date(result.updatedAt || submitted)];
  if (marked.some(date => !Number.isFinite(date.getTime()) || date.getTime() > cutoff)) return null;
  return new Date(Math.max(submitted.getTime(), ...marked.map(date => date.getTime())));
}
function markedActivity(result, mission) {
  if (result.missionType === 'THEORY') return 'Theory';
  if (result.missionType === 'ESSAY_BUILDER') return 'Essay';
  // WHY: Use the submitted question snapshot for history, not a later edited
  // mission's question count; retain other configured activity titles.
  const stage = missionStage({ ...mission, draftFormat: 'QUESTIONS', questions: result.evidence?.questions || [] });
  return ({ q5: 'Q5', q8: 'Q8', assessment: 'Assessment' })[stage] || safePart(result.meta?.missionTitle || 'Objective');
}
function buildMarkedWorkSummaryPdf({ student, unit, halfTerm, academicYear, calendarRevision, downloadedAt, entries }) {
  const ukDate = value => new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London' }).format(new Date(value));
  const reports = sortCodes(entries.map(entry => entry.taskCode)).map(taskCode => {
    const eligible = entries.filter(entry => entry.taskCode === taskCode);
    // WHY: Reuse the existing teacher-copy payload helpers with historical
    // snapshots already authorized for this period. Loading today's live
    // criterion report would leak later work or hide an earlier submitted redo.
    const snapshots = eligible.map(entry => ({ ...entry.mission,
      _id: entry.result.missionId, latestResultPackageId: entry.result._id,
      evidenceCurrentExcluded: false, draftFormat: entry.result.missionType,
      questions: entry.result.evidence?.questions || [],
      taskFocusAssignedAt: entry.markedAt, availableOnDate: entry.markedAt,
      createdAt: entry.result.meta?.submitTime,
    }));
    const selected = selectCurrentEvidenceMissions(snapshots, taskCode);
    const source = mission => eligible.find(entry => String(entry.result._id) === String(mission?.latestResultPackageId))?.result;
    const q5 = objectiveEvidence('Q5 Daily', selected.q5, source(selected.q5));
    const q8 = objectiveEvidence('Q8 Revision', selected.q8, source(selected.q8));
    const essay = essayEvidence(selected.essay, source(selected.essay));
    const theory = theoryEvidence(selected.theory, source(selected.theory));
    const assessmentA = objectiveEvidence('Assessment A', selected.assessmentA, source(selected.assessmentA));
    const assessmentB = objectiveEvidence('Assessment B', selected.assessmentB, source(selected.assessmentB));
    const wording = resolveCriterionWording(selected, taskCode, eligible[0].result.meta?.subject || 'Subject',
      unit.criteria?.find(item => item.code === taskCode)?.description);
    const essaySource = source(selected.essay)?.evidence;
    // WHY: Missing feedback uses the saved Learn First instructions, never
    // fabricated teacher advice; the original feedback stays authoritative.
    const essayLearnFirst = essaySource?.learnFirst || essaySource?.essayLearnFirst;
    if (!essay.teacherComment && essayLearnFirst) essay.teacherComment = `Learn First:\n${essayLearnFirst}`;
    theory.questions.forEach((question, index) => {
      const learnFirst = source(selected.theory)?.evidence?.questions?.[index]?.learnFirst;
      if (!question.teacherComment && learnFirst) question.teacherComment = `Learn First:\n${learnFirst}`;
    });
    return {
      student, unit, subject: { name: eligible[0].result.meta?.subject || 'Subject' }, taskCode,
      title: `${eligible[0].result.meta?.subject || 'Subject'} - ${unit.title}`,
      criterionWording: wording.text, criterionWordingAvailable: wording.available,
      q5, q8, essay, theory, assessmentA, assessmentB,
      calculation: calculateWeightedScore({ q5: q5.percent, q8: q8.percent, essay: essay.percent,
        theory: theory.percent, assessmentA: assessmentA.percent }),
      // WHY: A period-limited report must not claim a full qualification status
      // from partial evidence or borrow qualifying work outside its half-term.
      criterionStatus: { passed: false, reason: `Evidence marked in ${halfTerm.name} only. Scores use the latest marked result per stage in this period. Pending means no eligible result for that stage in this period. Every eligible attempt is retained in the activity folders and marking record. Full criterion and certification status remains available in Focus Mission.` },
      markedWork: eligible.map(entry => ({ activity: entry.activity, resultId: String(entry.result._id),
        submittedOn: ukDate(entry.result.meta.submitTime), markedOn: ukDate(entry.markedAt) })),
    };
  });
  // WHY: Task Focus reports retain the established teacher-copy design;
  // individual activity PDFs separately retain the saved result-report design.
  return buildCriterionReportPdf(reports[0], {
    reports, copyType: 'teacher', downloadedOn: ukDate(downloadedAt),
    reportingPeriod: `${halfTerm.name} - ${academicYear}`,
    reportingDates: `${ukDate(halfTerm.startDate)} to ${ukDate(halfTerm.endDate)}`,
    calendarLabel: calendarRevision === 0
      ? `England default calendar: ${academicYear === '2026-2027' ? 'teaching plans and Essex 2026/27' : academicYear === '2027-2028' ? 'Essex 2027/28' : 'predicted dates'}`
      : `School calendar revision ${calendarRevision}`,
  });
}
async function buildMarkedStudentWorkArchive({ student, unit, halfTerm, academicYear, calendarRevision, results, missions,
  downloadedAt = new Date(), loadAttachments = async () => [] }) {
  const entries = [];
  for (const result of results) {
    const mission = missions.find(item => String(item._id) === String(result.missionId));
    const markedAt = markedAtDownload(result, downloadedAt);
    // WHY: Recheck result ownership at packaging, even after the scoped query.
    if (!mission || String(mission.unitId) !== String(unit._id) ||
        String(result.studentId) !== String(student._id) ||
        String(result.subjectId) !== String(unit.subjectId) || !markedAt) continue;
    const markedOn = londonDate(markedAt);
    // WHY: The owner now reports course activity by final marking day. Late
    // reviews belong to the marking half-term; preserve submission separately.
    if (markedOn < halfTerm.startDate || markedOn > halfTerm.endDate) continue;
    const codes = sortCodes(result.meta?.taskCodes?.length ? result.meta.taskCodes : mission.taskCodes || []);
    for (const taskCode of codes.filter(code => /^[PMD]\d+$/.test(code))) entries.push({ taskCode, activity: markedActivity(result, mission), mission, result, markedAt });
  }
  if (!entries.length) throw failure(404, 'No submitted and marked work for this half-term.', 'MARKED_WORK_EMPTY');
  entries.sort((a, b) => a.markedAt - b.markedAt || String(a.result._id).localeCompare(String(b.result._id)));
  const zip = new JSZip();
  const title = [safePart(student.name, 60), unit.unitNumber ? `Unit ${unit.unitNumber}` : 'Unit number not assigned',
    safePart(unit.title, 80), halfTerm.name, londonDate(downloadedAt)].join(' - ');
  const root = zip.folder(title);
  let size = 0;
  function add(folder, name, bytes) {
    size += bytes.length;
    if (size > MAX_ARCHIVE_BYTES) throw failure(413, 'This student archive is too large for one download.', 'WORK_ARCHIVE_TOO_LARGE');
    const extension = /\.[^.]+$/.exec(name)?.[0] || '';
    const stem = extension ? name.slice(0, -extension.length) : name;
    let unique = name;
    for (let n = 2; folder.file(unique); n++) unique = `${stem} (${n})${extension}`;
    folder.file(unique, bytes, { date: downloadedAt });
  }
  const context = { student, unit, halfTerm, academicYear, calendarRevision, downloadedAt };
  add(root, 'Student Task Focus Work Report.pdf', await buildMarkedWorkSummaryPdf({ ...context, entries }));
  for (const taskCode of sortCodes(entries.map(entry => entry.taskCode))) {
    const eligible = entries.filter(entry => entry.taskCode === taskCode);
    // WHY: Construct folders only after eligibility, with at least one PDF in
    // every criterion and activity. No placeholders for unsubmitted work.
    const criterion = root.folder(`${taskCode} ${halfTerm.name}`);
    add(criterion, 'Focus Work Report.pdf', await buildMarkedWorkSummaryPdf({ ...context, entries: eligible }));
    for (const entry of eligible) {
      const folder = criterion.folder(entry.activity);
      // WHY: Older snapshots may omit evidence.format while preserving the
      // authoritative missionType. Render their answers without changing data.
      const resultPackage = { ...entry.result, evidence: { ...entry.result.evidence,
        format: entry.result.evidence?.format || entry.result.missionType } };
      add(folder, `Marked ${entry.activity} result.pdf`, await buildResultReportPdfBuffer({ resultPackage, markedAt: entry.markedAt, reportContext: context }));
      for (const file of await loadAttachments(entry.result, MAX_ARCHIVE_BYTES - size)) add(folder, safeFileName(file.fileName), file.bytes);
    }
  }
  console.info('[marked-work-archive] complete', { criteria: new Set(entries.map(entry => entry.taskCode)).size, files: entries.length, uncompressedBytes: size });
  return { bytes: await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }), fileName: `${title}.zip`, mimeType: MIME };
}
async function exportMarkedStudentWorkArchive({ teacherId, studentId, unitId, academicYear, halfTerm: halfTermName, calendarRevision, downloadedAt = new Date() }) {
  const { student, units } = await markedArchiveContext({ teacherId, studentId });
  const selectedUnit = units.find(item => String(item._id) === String(unitId));
  if (!selectedUnit) throw failure(403, 'Select a unit from your assigned subjects.', 'MARKED_UNIT_ACCESS_DENIED');
  const calendar = (await getReportingCalendars()).find(item => item.academicYear === academicYear);
  const halfTerm = calendar?.halfTerms.find(item => item.name === halfTermName);
  if (!halfTerm) throw failure(409, 'Management must configure school half-term dates for this academic year.', 'SCHOOL_CALENDAR_NOT_CONFIGURED');
  if (calendar.revision !== Number(calendarRevision)) throw failure(409, 'School dates changed. Reopen Download Task Focus Report and try again.', 'SCHOOL_CALENDAR_CHANGED');
  // WHY: Reuse the existing unit/objective resolver for saved curriculum and
  // teacher wording only; answers and marking remain strictly period-scoped.
  const unit = await resolveReportUnit(selectedUnit.subjectId, String(selectedUnit._id), undefined, { teacherId, studentId });
  const missions = await Mission.find({ studentId, subjectId: unit.subjectId, unitId: unit._id,
    $or: [{ status: 'published' }, { status: { $exists: false } }, { status: 'draft', createdBy: teacherId }],
  }).select('_id unitId taskCodes draftFormat title criterionWording assessmentSequenceByTaskCode teacherNote draftJson.criterionWording draftJson.criterionTitle draftJson.essayQuestion draftJson.question draftJson.prompt draftJson.builder.title').lean();
  // WHY: Retain every submitted attempt, including older/archived missions;
  // latestResultPackageId would lose earlier half-term evidence after a redo.
  const results = await ResultPackage.find({ studentId, subjectId: unit.subjectId,
    missionId: { $in: missions.map(mission => mission._id) },
    // WHY: Earlier submissions can be marked in this half-term. Keep them in
    // the candidate history; the finalized marking timestamp determines exact
    // London-day membership below, including daylight-saving boundaries.
    'meta.submitTime': { $lte: downloadedAt },
  }).sort({ 'meta.submitTime': 1, _id: 1 }).lean();
  async function loadAttachments(result, remainingBytes) {
    const files = await QuestionEvidenceFile.find({ studentId, subjectId: unit.subjectId,
      missionId: result.missionId, resultPackageId: result._id, status: 'submitted' }).sort({ questionIndex: 1, _id: 1 }).lean();
    const attachments = [];
    let size = 0;
    for (const file of files) {
      const { stream } = await openEvidenceDownload({ actorId: teacherId, actorRole: 'teacher', evidenceId: String(file._id) });
      const chunks = [];
      for await (const chunk of stream) {
        size += chunk.length;
        if (size > remainingBytes) throw failure(413, 'This student archive is too large for one download.', 'WORK_ARCHIVE_TOO_LARGE');
        chunks.push(chunk);
      }
      const bytes = Buffer.concat(chunks);
      if (bytes.length !== file.fileSize || createHash('sha256').update(bytes).digest('hex') !== file.fileHash) throw failure(409, 'An original evidence file could not be verified. Please retry.', 'WORK_ARCHIVE_EVIDENCE_UNAVAILABLE');
      attachments.push({ fileName: `Question ${file.questionIndex + 1} - ${file.originalFileName}`, bytes });
    }
    return attachments;
  }
  return buildMarkedStudentWorkArchive({ student, unit, halfTerm, academicYear, calendarRevision: calendar.revision, results, missions, downloadedAt, loadAttachments });
}
module.exports = { exportStudentTeacherPdf, MIME, STAGES, safePart, safeFileName, londonDate, buildOverviewPdf, loadCurrentEvidence, buildStudentWorkArchive, exportStudentWorkArchive,
  markedAtDownload, markedActivity, getMarkedArchiveOptions, buildMarkedWorkSummaryPdf, buildMarkedStudentWorkArchive, exportMarkedStudentWorkArchive };
