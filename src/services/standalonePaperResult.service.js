/**
 * WHAT: Read-only teacher delivery resolution and completed sitting PDF export.
 * WHY: A saved attempt must remain downloadable before or during marking without
 * leaking another learner's evidence or substituting an edited paper draft.
 * HOW: Use tenant-scoped models, assigned-learner checks and explicit attempt IDs;
 * render stored snapshots and responses with the existing PDFKit dependency.
 */
const PDFDocument = require('pdfkit');
const path = require('node:path');
const Paper = require('../models/StandalonePaper');
const Sitting = require('../models/StandalonePaperSession');
const Result = require('../models/ResultPackage');
const User = require('../models/User');
const Subject = require('../models/Subject');
const fail = (statusCode, message) => Object.assign(new Error(message), { statusCode });
const same = (a, b) => String(a || '') === String(b || '');
const recorded = value => typeof value === 'number' && Number.isFinite(value);

async function loadDelivery({ teacherId, paperId, studentId, sessionId }) {
  const paper = await Paper.findById(paperId).lean();
  if (!paper) throw fail(404, 'Standalone paper not found.');
  if (!same(paper.teacherId, teacherId) || (studentId && !same(paper.studentId, studentId))) {
    throw fail(403, 'You do not have access to this learner and paper.');
  }
  const teacher = await User.findOne({ _id: teacherId, role: 'teacher' }).lean();
  if (!teacher?.assignedStudents?.some(id => same(id, paper.studentId))) {
    throw fail(403, 'This learner is not assigned to you.');
  }
  const student = await User.findOne({ _id: paper.studentId, role: 'student', isArchived: { $ne: true } }).lean();
  if (!student) throw fail(404, 'Student not found.');
  // WHY: Paper, learner and teacher must all agree. Never fall back to a title,
  // date or subject match, which can select a different sitting or learner.
  const filter = { paperId: paper._id, studentId: paper.studentId, teacherId };
  if (sessionId) filter._id = sessionId;
  const session = await Sitting.findOne(filter).sort({ createdAt: -1, _id: -1 }).lean();
  if (sessionId && !session) throw fail(404, 'Attempt not found for this learner and paper.');
  const subject = await Subject.findById(paper.subjectId).select('name').lean();
  return { paper, session, student, subjectName: subject?.name || '' };
}

async function loadResult(args) {
  const { paper, session, student, subjectName } = await loadDelivery(args);
  if (args.blank) {
    if (session || paper.status !== 'published') throw fail(409, 'Blank worksheets require a published paper with no saved attempt.');
    return { blank: true, progress: true, name: student.name, title: paper.title,
      subject: subjectName, unit: '', legacy: false, overall: null,
      paperKind: paper.paperKind,
      questions: paper.items.map(q => ({ prompt: q.prompt, type: q.itemType,
        options: q.options || [], answer: '', minWordCount: q.minWordCount, imageDataUrl: q.imageDataUrl || '',
        imageDescription: q.imageDescription || '' })) };
  }
  // WHY: Downloads never create a session or auto-submit an unfinished sitting.
  if (!session || (!args.progress && (!['submitted', 'time_expired'].includes(session.status) || !session.submittedAt))) {
    throw fail(409, 'No completed submission is available for this attempt.');
  }
  const result = session.resultPackageId ? await Result.findOne({
    _id: session.resultPackageId, studentId: session.studentId, teacherId: session.teacherId,
  }).lean() : null;
  if (result && !same(result.evidence?.paperId, session.paperId)) throw fail(409, 'Saved result does not match this paper.');
  // WHY: Older active sittings did not store snapshots. A still-published paper
  // whose last update predates the sitting is verifiably unchanged; otherwise
  // only persisted result evidence is safe. Never use a current editable draft.
  const unchangedPublished = paper.status === 'published' && paper.updatedAt && session.startedAt &&
    new Date(paper.updatedAt).getTime() <= new Date(session.startedAt).getTime();
  const snapshot = session.paperSnapshot || (unchangedPublished ? paper : null);
  const evidence = result?.evidence || {};
  const original = snapshot?.items || evidence.questions;
  if (!Array.isArray(original) || !original.length) throw fail(409, 'The original question snapshot is unavailable for this attempt.');
  const responses = new Map((session.responses || []).map(r => [r.itemIndex, r]));
  const questions = original.map((q, index) => {
    const response = responses.get(index) || {};
    const options = Array.isArray(q.options) ? q.options : Object.values(q.options || {});
    const selected = response.selectedOptionIndex;
    const answer = q.itemType === 'OBJECTIVE'
      ? (Number.isInteger(selected) && selected >= 0 && selected < options.length ? `${String.fromCharCode(65 + selected)}. ${options[selected]}` : '')
      : String(response.textAnswer ?? '');
    const saved = evidence.questions?.[index];
    const mark = q.itemType === 'THEORY' ? response.teacherScorePercent : saved?.pointsEarned;
    return { prompt: q.prompt ?? q.questionText ?? '', type: q.itemType, options, answer,
      imageDataUrl: q.imageDataUrl || '', imageDescription: q.imageDescription || '',
      minWordCount: q.minWordCount || q.minimumWordCount,
      mark: recorded(mark) ? `${mark}${q.itemType === 'THEORY' ? '%' : ` / ${saved.maxPoints}`}` : 'Not yet marked',
      feedback: response.teacherFeedback || '', correctness: saved?.correctness };
  });
  return { session, questions, progress: args.progress === true, name: result?.meta?.studentName || student.name,
    title: snapshot?.title || result?.meta?.missionTitle || 'Saved paper',
    subject: result?.meta?.subject || subjectName, unit: snapshot?.unitTitle || result?.meta?.unitTitle || '',
    legacy: !snapshot, overall: evidence.reviewStatus === 'scored' && recorded(evidence.overallScorePercent) ? evidence.overallScorePercent : null };
}

function renderResult(data) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 48, bufferPages: true });
    // WHY: Embed a licensed Unicode font so saved punctuation and symbols print faithfully.
    doc.font(path.join(__dirname, '../../data/DejaVuSans.ttf'));
    const colors = { navy: '#17365D', brand: '#2563EB', ink: '#17243A', muted: '#607493', pale: '#EEF5FF', border: '#D7E2F0' };
    // WHY: Match the existing result/Essay Builder/Theory exports' blue stripe,
    // section hierarchy and answer panels, while retaining greyscale contrast.
    const stripe = () => {
      doc.save().rect(0, 0, doc.page.width, 10).fill(colors.brand).restore();
    };
    stripe();
    doc.on('pageAdded', () => {
      stripe();
      doc.fontSize(8).fillColor(colors.muted).text('FOCUS MISSION | ' + (data.progress ? 'Student worksheet' : 'Teacher result'), 48, 28);
      doc.x = 48; doc.y = 55; doc.fillColor(colors.ink).fontSize(11);
    });
    const chunks = []; doc.on('data', c => chunks.push(c)); doc.on('end', () => resolve(Buffer.concat(chunks))); doc.on('error', reject);
    try {
      doc.save().roundedRect(48, 44, 499, 82, 10).fill(colors.navy).restore();
      doc.fontSize(8).fillColor('#FFFFFF').text('FOCUS MISSION', 64, 56);
      doc.fontSize(18).text(data.progress ? 'Student progress worksheet' : 'Student result', 64, 74);
      doc.fontSize(9).text(data.blank ? 'Blank printable worksheet' : data.progress ? 'Saved work - student copy' : 'Saved work - teacher copy', 64, 103);
      doc.x = 48; doc.y = 140;
      doc.fillColor(colors.ink).fontSize(12).text([data.name, data.subject, data.unit].filter(Boolean).join(' | '));
      doc.text(`${data.title} (${data.paperKind || data.session.paperKind})`);
      if (!data.blank) {
      doc.fontSize(10).text(`Attempt ${data.session.attemptNumber} | ID ${data.session._id}`);
      doc.text(data.session.submittedAt ? `Submitted: ${new Date(data.session.submittedAt).toISOString()} (UTC)` : `In progress - ${data.questions.filter(q => q.answer.trim()).length} of ${data.questions.length} answered`);
      doc.text(`Saved status: ${data.session.status}`);
      doc.text(`Answered ${data.questions.filter(q => q.answer.trim()).length} of ${data.questions.length} questions`);
      if (data.session.submittedReason === 'time_expired' || data.session.status === 'time_expired') doc.text('Submitted when time expired. Unanswered questions are shown below.');
      } else {
        doc.fontSize(11).text(`Not started - 0 of ${data.questions.length} answered`);
        doc.text('Blank worksheet - no saved attempt');
      }
      if (!data.progress) {
      const mc = data.questions.filter(q => q.type === 'OBJECTIVE');
      doc.text(`Multiple-choice result: ${mc.length && mc.every(q => typeof q.correctness === 'boolean') ? `${mc.filter(q => q.correctness).length} / ${mc.length}` : 'Not yet marked'}`);
      doc.text(`Overall result: ${data.overall === null ? 'Not yet marked' : `${data.overall}%`}`);
      }
      if (data.legacy) doc.text('Historical evidence: images not retained in the original saved result cannot be reproduced.');
      data.questions.forEach((q, index) => {
        const lines = q.type === 'THEORY' ? Math.min(16, Math.max(6, Math.ceil((q.minWordCount || 60) / 10))) : 2;
        const handwritingHeight = data.progress && !q.answer.trim() && q.type !== 'OBJECTIVE' ? lines * 22 : 0;
        let picture;
        if (q.imageDataUrl) {
          if (!/^data:image\/(png|jpeg);base64,/.test(q.imageDataUrl) || q.imageDataUrl.length > 700000) throw fail(409, 'Stored question image is invalid.');
          picture = doc.openImage(Buffer.from(q.imageDataUrl.split(',')[1], 'base64'));
        }
        const pictureScale = picture ? Math.min(1, 480 / picture.width, 180 / picture.height) : 0;
        const pictureHeight = picture ? picture.height * pictureScale + 28 : 0;
        doc.fontSize(11);
        const promptHeight = doc.heightOfString(q.prompt, { width: 499 });
        const optionHeight = q.options.reduce((sum, choice) => sum + doc.heightOfString(choice, { width: 480 }) + 3, 0);
        const required = Math.min(690, 90 + promptHeight + optionHeight + handwritingHeight + pictureHeight);
        if (doc.y + required > 770) doc.addPage();
        doc.moveDown(0.6);
        const headingY = doc.y;
        doc.save().roundedRect(48, headingY, 499, 26, 5).fill(colors.pale).restore();
        doc.fontSize(11).fillColor(colors.navy).text(`Question ${index + 1} (${({ OBJECTIVE: 'Multiple choice', THEORY: 'Written answer', FILL_GAP: 'Fill the gap' })[q.type] || q.type})`, 58, headingY + 6);
        doc.x = 48; doc.y = headingY + 34;
        doc.fillColor(colors.ink).fontSize(11).text(q.prompt, { width: 499 });
        if (picture) {
          if (doc.y + pictureHeight > 770) {
            doc.addPage();
            doc.fontSize(10).text(`Question ${index + 1} - image continued`);
          }
          // WHY: The measured prompt/image/options block moves together when it fits.
          doc.moveDown(0.5);
          doc.image(picture, 48, doc.y, { width: picture.width * pictureScale, height: picture.height * pictureScale });
          doc.y += picture.height * pictureScale + 8;
        }
        if (q.imageDescription) { doc.fontSize(9).fillColor(colors.muted).text(q.imageDescription); doc.moveDown(0.5); }
        doc.fontSize(11).fillColor(colors.ink).strokeColor(colors.ink);
        q.options.forEach((choice, i) => {
          if (doc.y > 750) doc.addPage();
          const y = doc.y;
          if (data.progress) {
            doc.rect(48, y + 2, 9, 9).stroke();
            if (q.answer.startsWith(`${String.fromCharCode(65 + i)}. `)) {
              doc.moveTo(49, y + 6).lineTo(52, y + 9).lineTo(56, y + 3).stroke();
            }
          }
          doc.text(`${String.fromCharCode(65 + i)}. ${choice}`, data.progress ? 65 : 48, y, { width: data.progress ? 480 : 499 });
          doc.x = 48;
        });
        doc.moveDown(0.5).fontSize(9).fillColor(colors.navy).text('SAVED ANSWER');
        doc.fontSize(11).fillColor(colors.ink).text(q.answer.trim() ? q.answer : 'Not answered', { width: 499, lineGap: 2 });
        if (data.progress && !q.answer.trim() && q.type !== 'OBJECTIVE') {
          for (let line = 0; line < lines; line++) {
            if (doc.y > 750) doc.addPage();
            doc.y += 22; doc.lineWidth(0.5).moveTo(48, doc.y).lineTo(547, doc.y).stroke();
          }
        }
        if (!data.progress) {
          doc.text(`Mark: ${q.mark}`);
          if (q.feedback) doc.text(`Feedback: ${q.feedback}`);
        }
      });
      const pages = doc.bufferedPageRange();
      for (let i = 0; i < pages.count; i++) {
        doc.switchToPage(i);
        const savedBottom = doc.page.margins.bottom;
        doc.page.margins.bottom = 18;
        doc.save().moveTo(48, 794).lineTo(547, 794).lineWidth(0.6).strokeColor(colors.border).stroke().restore();
        doc.fontSize(8).fillColor(colors.muted).text(`Focus Mission | ${data.progress ? 'Student worksheet' : 'Teacher result'}`, 48, 805, { lineBreak: false });
        doc.text(`Page ${i + 1} of ${pages.count}`, 430, 805, { width: 117, align: 'right', lineBreak: false });
        doc.page.margins.bottom = savedBottom;
      }
      doc.end();
    } catch (error) { reject(error); doc.destroy(); }
  });
}
async function exportResult(args) {
  const data = await loadResult(args);
  const safe = text => String(text).replace(/[^a-zA-Z0-9_-]+/g, '-').slice(0, 65);
  if (data.blank) return { bytes: await renderResult(data), filename: `blank-${safe(data.name)}-${safe(data.title)}.pdf` };
  return { bytes: await renderResult(data), filename: `${args.progress ? 'progress' : 'result'}-${safe(data.name)}-${safe(data.title)}-attempt-${data.session.attemptNumber}-${data.session._id}.pdf` };
}
module.exports = { loadDelivery, loadResult, renderResult, exportResult };
