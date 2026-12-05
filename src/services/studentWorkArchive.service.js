/**
 * WHAT: Downloads a student's Task Focus teacher PDF or unit-based evidence ZIP.
 * WHY: Teachers need dated, auditable PDF folders without mixing repeated task
 * codes across units, changing results, or exporting another teacher's work.
 * HOW: Reuse the authorized portfolio loader and existing PDF renderers; package
 * current linked result snapshots and retained uploads in explicit stage folders.
 */
const JSZip = require('jszip');
const PDFDocument = require('pdfkit');
const { createHash } = require('node:crypto');
const Mission = require('../models/Mission');
const ResultPackage = require('../models/ResultPackage');
const QuestionEvidenceFile = require('../models/QuestionEvidenceFile');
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
module.exports = { exportStudentTeacherPdf, MIME, STAGES, safePart, safeFileName, londonDate, buildOverviewPdf, loadCurrentEvidence, buildStudentWorkArchive, exportStudentWorkArchive };
