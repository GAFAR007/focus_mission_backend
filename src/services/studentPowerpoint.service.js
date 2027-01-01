/**
 * WHAT: Exports authorized consolidation and editable student PowerPoint copies.
 * WHY: Students must edit their own answers and remove support sections without
 * deleting a flattened page or changing qualification records in the app.
 * HOW: Reuse authorized unit reports, render separate named PNG sections with
 * the existing PDF tools, and package those beside native answer and linked
 * reference text boxes, attached to their own Essay or Theory question.
 * Layout follows Grace_Wesson_Unit_11_Business_Online.pptx, supplied by the owner.
 */
const PDFDocument = require('pdfkit');
const { PDFParse } = require('pdf-parse');
const JSZip = require('jszip');
const { createHash } = require('node:crypto');
const User = require('../models/User');
const Timetable = require('../models/Timetable');
const Subject = require('../models/Subject');
const Mission = require('../models/Mission');
const ResultPackage = require('../models/ResultPackage');
const Unit = require('../models/Unit');
const resultService = require('./result.service');
const { referencesFor, validateReference } = require('./questionReference.service');
const reportService = require('./criterionReport.service');

const MIME = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
const A = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const P = 'http://schemas.openxmlformats.org/presentationml/2006/main';
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PKG = 'http://schemas.openxmlformats.org/package/2006/relationships';
const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const COLORS = { bg: '#F4F7FB', navy: '#182E50', blue: '#3864C5', muted: '#607493', line: '#D7E2EF' };
const xml = value => String(value ?? '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]);
const emu = value => Math.round(value * 9525);
const fail = (statusCode, message, code) => Object.assign(new Error(message), { statusCode, code });

function sortCodes(values) {
  return [...new Set(values)].sort((left, right) => {
    const a = /^([PMD])(\d+)$/.exec(left);
    const b = /^([PMD])(\d+)$/.exec(right);
    if (!a || !b) return left.localeCompare(right);
    return 'PMD'.indexOf(a[1]) - 'PMD'.indexOf(b[1]) || Number(a[2]) - Number(b[2]);
  });
}

function splitText(value, width, height, fontSize = 18) {
  const text = String(value || '');
  if (!text) return [''];
  const measure = new PDFDocument({ autoFirstPage: false });
  measure.font('Helvetica').fontSize(fontSize);
  const pages = [];
  let remaining = text;
  // WHY: Paginate the complete original wording, preserving whitespace and
  // spelling. Shrinking or truncating long answers would lose student evidence.
  while (remaining) {
    let low = 1;
    let high = remaining.length;
    let fit = 1;
    while (low <= high) {
      const middle = Math.floor((low + high) / 2);
      if (measure.heightOfString(remaining.slice(0, middle), { width, lineGap: 4 }) <= height) {
        fit = middle;
        low = middle + 1;
      } else high = middle - 1;
    }
    if (fit < remaining.length) {
      const boundary = remaining.slice(0, fit).search(/\s+\S*$/);
      if (boundary > fit / 2) fit = boundary + 1;
      // Preserve a complete Unicode code point at the page boundary.
      if (/[\uD800-\uDBFF]/.test(remaining[fit - 1])) fit--;
    }
    pages.push(remaining.slice(0, fit));
    remaining = remaining.slice(fit);
  }
  measure.end();
  return pages;
}

function learnFirstText(mission, questionIndex) {
  if (!mission) return '';
  if (questionIndex !== undefined) return String(mission.questions?.[questionIndex]?.learningText || '').trim();
  const builder = mission.draftJson?.builder || mission.draftJson?.essayBuilder || {};
  const sentences = Array.isArray(mission.draftJson?.sentences) ? mission.draftJson.sentences : (builder.sentences || []);
  return [...new Set([
    ...(sentences.flatMap(sentence => [
      sentence.learnFirst?.title || '', ...(sentence.learnFirst?.bullets || []),
    ])),
    ...(mission.questions || []).map(question => question.learningText || ''),
  ].map(value => String(value).trim()).filter(Boolean))].join('\n\n');
}

function feedbackSection(comment, learning, nextTime = '') {
  // WHY: Feedback belongs to the teacher. Missing feedback uses only saved
  // Learn First teaching, clearly labelled; never generate an answer or review.
  if (String(comment || '').trim() || String(nextTime || '').trim()) return {
    label: 'TEACHER FEEDBACK',
    text: [String(comment || '').trim(), String(nextTime || '').trim() ? `Next time: ${nextTime}` : ''].filter(Boolean).join('\n\n'),
  };
  return {
    label: 'LEARN FIRST',
    text: String(learning || '').trim() || 'Learn First instructions have not been added for this task.',
  };
}

async function loadStudentPortfolio({ teacherId, studentId, subjectId: selectedSubjectId, unitId: selectedUnitId, taskCode: selectedTaskCode }) {
  console.info('[student-powerpoint] load_start');
  const [teacher, student] = await Promise.all([
    User.findOne({ _id: teacherId, role: 'teacher', assignedStudents: studentId }).select('_id').lean(),
    User.findOne({ _id: studentId, role: 'student', isArchived: { $ne: true } }).select('name').lean(),
  ]);
  // WHY: The route's role and school middleware is necessary but not sufficient:
  // a guessed learner ID must never export another teacher's student records.
  if (!teacher || !student) throw fail(403, 'You can only download work for your assigned students.', 'PORTFOLIO_ACCESS_DENIED');
  const timetable = await Timetable.find({ studentId, $or: [
    { morningTeacherId: teacherId }, { afternoonTeacherId: teacherId },
  ] }).select('morningTeacherId afternoonTeacherId morningSubject afternoonSubject').lean();
  const subjectIds = [...new Set(timetable.flatMap(entry => [
    String(entry.morningTeacherId) === String(teacherId) ? String(entry.morningSubject || '') : '',
    String(entry.afternoonTeacherId) === String(teacherId) ? String(entry.afternoonSubject || '') : '',
  ]).filter(Boolean))];
  const subjects = await Subject.find({ _id: { $in: subjectIds.filter(id => !selectedSubjectId || id === String(selectedSubjectId)) } }).sort({ name: 1 }).select('name').lean();
  const reports = [];
  for (const subject of subjects) {
    const subjectId = String(subject._id);
    const navigation = await reportService.getReportNavigation({ teacherId, studentId, subjectId });
    for (const unit of navigation.units) {
      if (selectedUnitId !== undefined && String(unit.id || 'unassigned') !== selectedUnitId) continue;
      for (const taskCode of sortCodes(unit.criteria.map(criterion => criterion.code))) {
        if (selectedTaskCode && taskCode !== selectedTaskCode) continue;
        // WHY: Explicit unit IDs prevent the same P1 from mixing two units.
        // Reuse current-attempt selection, comments and scoring without writes.
        const report = await reportService.getCriterionDraftReport({ teacherId, studentId, subjectId, unitId: unit.id || 'unassigned', taskCode });
        const ids = [report.essay.missionId, report.theory.missionId].filter(Boolean);
        const missions = ids.length ? await Mission.find({
          _id: { $in: ids }, studentId, subjectId, unitId: unit.id || null,
          taskCodes: taskCode, isArchived: { $ne: true },
          $or: [{ status: 'published' }, { status: { $exists: false } }, { status: 'draft', createdBy: teacherId }],
        }).select('questions draftJson draftFormat questionReferences').lean() : [];
        const missionFor = id => missions.find(mission => String(mission._id) === String(id));
        const resultIds = [report.essay.resultPackageId, report.theory.resultPackageId].filter(Boolean);
        const results = resultIds.length ? await ResultPackage.find({
          _id: { $in: resultIds }, missionId: { $in: ids }, studentId, subjectId,
        }).select('missionId evidence.questions.learnFirst evidence.perSentence.learnFirstBullets').lean() : [];
        function learningFor(missionId, questionIndex) {
          const result = results.find(item => String(item.missionId) === String(missionId));
          // WHY: Submitted teaching snapshots preserve what the learner actually
          // saw, even if the teacher has since edited the current mission draft.
          const saved = questionIndex === undefined
            ? (result?.evidence?.perSentence || []).flatMap(sentence => sentence.learnFirstBullets || []).join('\n\n')
            : String(result?.evidence?.questions?.[questionIndex]?.learnFirst || '');
          return saved.trim() || learnFirstText(missionFor(missionId), questionIndex);
        }
        const theoryMission = missionFor(report.theory.missionId);
        const questions = report.theory.questions.length ? report.theory.questions :
          (theoryMission?.questions || []).map((question, index) => ({ questionIndex: index, prompt: question.prompt, studentAnswer: '', teacherComment: '' }));
        reports.push({ ...report,
          essayReferences: referencesFor(missionFor(report.essay.missionId) || {}, 0),
          essaySupport: feedbackSection(report.essay.teacherComment, learningFor(report.essay.missionId), report.essay.nextTime),
          theoryQuestions: questions.map(question => ({ ...question,
            references: referencesFor(theoryMission || {}, question.questionIndex),
            support: feedbackSection(question.teacherComment, learningFor(report.theory.missionId, question.questionIndex)),
          })),
        });
      }
    }
  }
  console.info('[student-powerpoint] load_complete', { subjects: subjects.length, criteria: reports.length });
  return { student: { id: String(student._id), name: student.name }, reports };
}

function section(name, x, y, w, h, label = '', text = '', kind = 'panel') {
  return { name, x, y, w, h, label, text, kind };
}

function portfolioSlides({ student, reports, copyLabel }) {
  const slides = [];
  const footer = (page, subject = '') => section('Student and page footer', 52, 674, 1176, 40, '', `${student.name.toUpperCase()}  ${subject.toUpperCase()}  STUDENT PROJECT`, 'footer');
  slides.push({ sections: [
    section('Project label', 76, 76, 310, 44, '', 'MY LEARNING PROJECT', 'tag'),
    section('Title', 76, 156, 1128, 84, '', copyLabel || 'Consolidation Sheets', 'title'),
    section('Student profile', 80, 320, 1120, 64, '', student.name, 'subtitle'),
    section('Project introduction', 76, 420, 1128, 120, '', 'I will use feedback to improve my answers and add new work as I finish each criterion.'),
    footer(1),
  ] });
  slides.push({ sections: [
    section('Title', 76, 54, 1128, 86, '', 'How to use my presentation', 'title'),
    section('Editing guidance', 76, 188, 540, 150, 'EDIT MY ANSWERS', 'Click my answer text to write in my own words.'),
    section('Feedback guidance', 664, 188, 540, 150, 'READ MY SUPPORT', 'Use teacher feedback, or Learn First instructions when feedback is not available.'),
    section('Replacement guidance', 76, 386, 540, 150, 'REPLACE A SECTION', 'Select a support image to delete it, then add my own images or expand my answer.'),
    section('Reference guidance', 664, 386, 540, 150, 'OPEN MY REFERENCES', 'Click a reference in Slide Show. While editing, right-click the reference and choose Open Hyperlink.'),
    footer(2),
  ] });
  if (!reports.length) slides.push({ sections: [
    section('Title', 76, 54, 1128, 86, '', 'My learning work', 'title'),
    section('Available work', 76, 210, 1128, 220, 'MY SUBJECTS', 'No report criteria are available for your current timetable yet.'),
    footer(3),
  ] });
  function addWork(report, title, question, answer, support, references = []) {
    const safe = references.map(ref => {
      try { return { ...ref, ...validateReference(ref.name, ref.url) }; } catch { return null; }
    }).filter(Boolean);
    const answers = splitText(answer, 520, 205);
    const prompts = splitText(question, 1120, 52, 17);
    // WHY: A source belongs in the footer, not in the feedback/image space.
    // Keep the full support capacity so a short reference cannot force the
    // last sentence of feedback onto an otherwise empty continuation slide.
    const comments = splitText(support.text, 484, 240);
    const referenceMeasure = new PDFDocument({ autoFirstPage: false });
    referenceMeasure.font('Helvetica').fontSize(12);
    const count = Math.max(answers.length, prompts.length, comments.length, Math.ceil(safe.length / 2));
    for (let page = 0; page < count; page++) {
      const pageReferences = safe.slice(page * 2, page * 2 + 2).map(ref => {
        const lines = [];
        let line = '';
        // WHY: PowerPoint wraps long unbroken names differently from PDFKit.
        // Explicit measured lines leave a font-metric margin, keeping every
        // character visible without spilling into the next link or page footer.
        for (const character of `Reference: ${ref.name}`) {
          if (line && referenceMeasure.widthOfString(line + character) > 1100) {
            const boundary = line.search(/\s+\S*$/);
            const end = boundary > line.length / 2 ? boundary + 1 : line.length;
            lines.push(line.slice(0, end));
            line = line.slice(end);
          }
          line += character;
        }
        if (line) lines.push(line);
        return { name: `Reference: ${ref.name} (editable)`, text: lines.join('\n'), hyperlink: ref.url,
          x: 72, w: 1134, h: lines.length * 18 + 4, fontSize: 900, color: '3864C5' };
      });
      let referenceY = 670 - pageReferences.reduce((height, ref) => height + ref.h, 0);
      const lowerPanelBottom = Math.min(640, referenceY - 12);
      for (const ref of pageReferences) { ref.y = referenceY; referenceY += ref.h; }
      slides.push({ sections: [
        section('Heading and learning objective', 0, 0, 1280, 150, `${report.taskCode}   ${title}${page ? ' (continued)' : ''}`, prompts[page] || '', 'header'),
        section('Original answer panel', 72, 158, 576, 292, 'MY ORIGINAL ANSWER (EDITABLE)'),
        section('Improvement area', 72, 466, 576, lowerPanelBottom - 466, 'MY IMPROVED ANSWER'),
        section(support.label === 'TEACHER FEEDBACK' ? 'Teacher feedback' : 'Learn First instructions', 670, 158, 536, 322, support.label, comments[page] || '', 'support'),
        // WHY: Keep a separate replaceable image area even when sources exist.
        // Long source names wrap upwards above the footer without covering it.
        section('Own example or evidence area', 670, 496, 536, lowerPanelBottom - 496, 'MY OWN EXAMPLE OR EVIDENCE'),
        footer(slides.length + 1, `${report.subject.name}  ${report.unit?.title || 'Unit not assigned'}`),
      ], references: pageReferences, answer: { text: answers[page] || '', x: 94, y: 207, w: 532, h: 224 }, improvement: copyLabel ? { text: ' ', name: 'My improved answer (editable)', x: 94, y: 515, w: 532, h: lowerPanelBottom - 535 } : null, context: `${report.subject.name} / ${report.unit?.title || 'Unit not assigned'} / ${report.taskCode}` });
    }
  }
  for (const report of reports) {
    if (report.includeEssay !== false) addWork(report, report.taskCode === 'My work' ? 'My first answer' : `My first ${report.taskCode} answer`, `Learning objective: ${report.criterionWording}`, report.essay.finalEssayText, report.essaySupport, report.essayReferences);
    for (const question of report.theoryQuestions) addWork(report,
      question.title || `My ${report.taskCode} Theory answer ${question.questionIndex + 1}`,
      `Learning objective: ${report.criterionWording}\nQuestion: ${question.prompt}`,
      question.studentAnswer, question.support, question.references);
  }
  // WHY: An explicit refusal preserves all evidence if a portfolio is too large.
  // Never silently stop adding slides or return a partially completed file.
  if (slides.length > 1500) throw fail(413, 'This portfolio is too large for one PowerPoint download.', 'PORTFOLIO_TOO_LARGE');
  return slides;
}

function drawSection(doc, item, pageNumber) {
  const { w, h, kind, label, text } = item;
  doc.rect(0, 0, w, h).fill(COLORS.bg);
  if (kind === 'header') {
    doc.rect(0, 0, w, 14).fill(COLORS.blue);
    doc.font('Helvetica-Bold').fontSize(32).fillColor(COLORS.navy).text(label, 76, 36, { width: w - 152, lineBreak: false });
    doc.font('Helvetica').fontSize(17).fillColor(COLORS.navy).text(text, 80, 86, { width: w - 160, lineGap: 3 });
  } else if (kind === 'footer') {
    doc.moveTo(0, 2).lineTo(w, 2).strokeColor(COLORS.line).stroke();
    doc.font('Helvetica-Bold').fontSize(12).fillColor(COLORS.muted).text(text, 12, 14, { width: w - 70, lineBreak: false });
    doc.text(String(pageNumber).padStart(2, '0'), w - 42, 14, { width: 30 });
  } else if (['title', 'subtitle', 'tag'].includes(kind)) {
    if (kind === 'tag') doc.roundedRect(1, 1, w - 2, h - 2, 4).fill('#DDE8FC');
    doc.font('Helvetica-Bold').fontSize(kind === 'title' ? 42 : kind === 'subtitle' ? 28 : 16)
      .fillColor(kind === 'title' ? COLORS.navy : COLORS.blue).text(text, kind === 'tag' ? 16 : 0, 10, { width: w - 24 });
  } else if (kind === 'reference_link') {
    // Same compact footer text, rendered as a clickable picture for unit copies.
    doc.font('Helvetica').fontSize(12).fillColor(COLORS.blue).text(text, 2, 1, { width: w - 4, lineGap: 1 });
  } else if (kind === 'reference') {
    doc.roundedRect(1, 1, w - 2, h - 2, 20).fillAndStroke('#FFFFFF', COLORS.line);
    doc.font('Helvetica-Bold').fontSize(11).fillColor(COLORS.blue).text(label, 20, 14, { width: w - 40 });
    doc.font('Helvetica');
    let size = 16;
    while (size > 12 && doc.fontSize(size).heightOfString(text, { width: w - 44 }) > h - 42) size--;
    doc.fontSize(size).fillColor(COLORS.blue).text(text, 20, 38, { width: w - 44 });
  } else {
    doc.roundedRect(1, 1, w - 2, h - 2, 20).fillAndStroke(kind === 'support' ? '#EAF7F3' : '#FFFFFF', COLORS.line);
    if (label) doc.font('Helvetica-Bold').fontSize(15).fillColor(kind === 'support' ? '#078773' : COLORS.blue).text(label, 20, 18, { width: w - 40 });
    if (text) doc.font('Helvetica').fontSize(18).fillColor(COLORS.navy).text(text, 20, label ? 54 : 28, { width: w - 44, lineGap: 4 });
  }
}

async function renderSections(sections) {
  const doc = new PDFDocument({ autoFirstPage: false, margin: 0, compress: true });
  const chunks = [];
  const complete = new Promise((resolve, reject) => { doc.on('data', chunk => chunks.push(chunk)); doc.on('end', () => resolve(Buffer.concat(chunks))); doc.on('error', reject); });
  for (const item of sections) { doc.addPage({ size: [item.w, item.h], margin: 0 }); drawSection(doc, item, item.pageNumber); }
  doc.end();
  const parser = new PDFParse({ data: await complete });
  try {
    const result = await parser.getScreenshot({ scale: 1.5, imageDataUrl: false });
    if (result.pages.length !== sections.length) throw fail(500, 'PowerPoint sections could not be rendered completely.', 'PORTFOLIO_RENDER_ERROR');
    return result.pages.map(page => Buffer.from(page.data));
  } finally { await parser.destroy(); }
}

const group = '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>';
const relXml = relations => XML + `<Relationships xmlns="${PKG}">${relations.map(([id, type, target, external]) => `<Relationship Id="${id}" Type="${R}/${type}" Target="${xml(target)}"${external ? ' TargetMode="External"' : ''}/>`).join('')}</Relationships>`;
function picture(item, id, rel, hyperlinkRel) {
  return `<p:pic><p:nvPicPr><p:cNvPr id="${id}" name="${xml(item.name)}" descr="${xml([item.label, item.text].filter(Boolean).join('\n'))}">${hyperlinkRel ? `<a:hlinkClick r:id="${hyperlinkRel}" tooltip="${xml(item.hyperlink)}"/>` : ''}</p:cNvPr><p:cNvPicPr/><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="${rel}"/><a:stretch><a:fillRect/></a:stretch></p:blipFill><p:spPr><a:xfrm><a:off x="${emu(item.x)}" y="${emu(item.y)}"/><a:ext cx="${emu(item.w)}" cy="${emu(item.h)}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>`;
}
function answerShape(answer, id, hyperlinkRel = null) {
  // WHY: Answers and references are native, independent text boxes. A real
  // run-level hyperlink survives editing/copying text in PowerPoint; deleting
  // a support image never deletes student writing or its reference text.
  // WHY: The shape also owns the hyperlink so PowerPoint exposes Open Hyperlink
  // when the whole reference object is selected, as well as its text runs.
  const shapeLink = hyperlinkRel ? `<a:hlinkClick r:id="${hyperlinkRel}" tooltip="${xml(answer.hyperlink)}"/>` : '';
  const size = answer.fontSize || 1350;
  return `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${xml(answer.name || 'Student answer (editable)')}">${shapeLink}</p:cNvPr><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="${emu(answer.x)}" y="${emu(answer.y)}"/><a:ext cx="${emu(answer.w)}" cy="${emu(answer.h)}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/><a:ln><a:noFill/></a:ln></p:spPr><p:txBody><a:bodyPr wrap="square" lIns="0" rIns="0" tIns="0" bIns="0"><a:noAutofit/></a:bodyPr><a:lstStyle/>${String(answer.text).split('\n').map(line => `<a:p><a:pPr><a:lnSpc><a:spcPct val="120000"/></a:lnSpc></a:pPr><a:r><a:rPr lang="en-GB" sz="${size}"${hyperlinkRel ? ' u="sng"' : ''}><a:solidFill><a:srgbClr val="${answer.color || '182E50'}"/></a:solidFill><a:latin typeface="Arial"/>${hyperlinkRel ? `<a:hlinkClick r:id="${hyperlinkRel}" tooltip="${xml(answer.hyperlink)}"/>` : ''}</a:rPr><a:t xml:space="preserve">${xml(line)}</a:t></a:r><a:endParaRPr lang="en-GB" sz="${size}"/></a:p>`).join('')}</p:txBody></p:sp>`;
}

async function buildStudentPowerpoint(portfolio) {
  const slides = portfolioSlides(portfolio);
  if (portfolio.imageReferences) {
    for (const slide of slides) {
      for (const reference of slide.references || []) slide.sections.push({
        ...reference, name: reference.name.replace(/ \(editable\)$/,''), kind:'reference_link',
      });
      slide.references = [];
    }
  }
  const zip = new JSZip();
  const unique = [];
  const byHash = new Map();
  for (const [index, slide] of slides.entries()) for (const item of slide.sections) {
    item.pageNumber = index + 1;
    // WHY: Reuse identical empty panels without repeating their image bytes;
    // only a footer's pixels depend on its slide number.
    const hash = createHash('sha256').update(JSON.stringify({ ...item, x: 0, y: 0, pageNumber: item.kind === 'footer' ? item.pageNumber : 0 })).digest('hex');
    if (!byHash.has(hash)) { byHash.set(hash, unique.length + 1); unique.push(item); }
    item.imageId = byHash.get(hash);
  }
  // WHY: Small rendering batches bound canvas memory for long portfolios.
  for (let start = 0; start < unique.length; start += 16) {
    const images = await renderSections(unique.slice(start, start + 16));
    images.forEach((bytes, index) => zip.file(`ppt/media/image${start + index + 1}.png`, bytes));
  }
  const overrides = [];
  const presentationRels = [['master', 'slideMaster', 'slideMasters/slideMaster1.xml']];
  for (const [index, slide] of slides.entries()) {
    const number = index + 1;
    const relations = [['layout', 'slideLayout', '../slideLayouts/slideLayout1.xml']];
    let body = '';
    for (const [imageIndex, item] of slide.sections.entries()) {
      const rel = `image${imageIndex + 1}`;
      relations.push([rel, 'image', `../media/image${item.imageId}.png`]);
      const hyperlinkRel = item.hyperlink ? `hyperlink${imageIndex + 1}` : null;
      if (hyperlinkRel) relations.push([hyperlinkRel, 'hyperlink', item.hyperlink, true]);
      body += picture(item, imageIndex + 2, rel, hyperlinkRel);
    }
    if (slide.answer) body += answerShape(slide.answer, slide.sections.length + 2);
    // WHY: The student copy includes a native writing area for improvements;
    // feedback/support images remain separate and individually replaceable.
    if (slide.improvement) body += answerShape(slide.improvement, slide.sections.length + 3);
    for (const [referenceIndex, reference] of (slide.references || []).entries()) {
      const rel = `reference${referenceIndex + 1}`;
      relations.push([rel, 'hyperlink', reference.hyperlink, true]);
      body += answerShape(reference, slide.sections.length + 4 + referenceIndex, rel);
    }
    zip.file(`ppt/slides/slide${number}.xml`, XML + `<p:sld xmlns:p="${P}" xmlns:a="${A}" xmlns:r="${R}"><p:cSld name="${xml(slide.context || (index ? 'How to use my presentation' : 'Consolidation Sheets'))}"><p:bg><p:bgPr><a:solidFill><a:srgbClr val="F4F7FB"/></a:solidFill><a:effectLst/></p:bgPr></p:bg><p:spTree>${group}${body}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>`);
    zip.file(`ppt/slides/_rels/slide${number}.xml.rels`, relXml(relations));
    presentationRels.push([`slide${number}`, 'slide', `slides/slide${number}.xml`]);
    overrides.push([`/ppt/slides/slide${number}.xml`, 'application/vnd.openxmlformats-officedocument.presentationml.slide+xml']);
  }
  zip.file('_rels/.rels', relXml([['document', 'officeDocument', 'ppt/presentation.xml']]));
  zip.file('ppt/presentation.xml', XML + `<p:presentation xmlns:p="${P}" xmlns:a="${A}" xmlns:r="${R}"><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="master"/></p:sldMasterIdLst><p:sldIdLst>${slides.map((_, index) => `<p:sldId id="${256 + index}" r:id="slide${index + 1}"/>`).join('')}</p:sldIdLst><p:sldSz cx="12192000" cy="6858000"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>`);
  zip.file('ppt/_rels/presentation.xml.rels', relXml(presentationRels));
  zip.file('ppt/slideMasters/slideMaster1.xml', XML + `<p:sldMaster xmlns:p="${P}" xmlns:a="${A}" xmlns:r="${R}"><p:cSld><p:spTree>${group}</p:spTree></p:cSld><p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/><p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="layout"/></p:sldLayoutIdLst><p:txStyles><p:titleStyle/><p:bodyStyle/><p:otherStyle/></p:txStyles></p:sldMaster>`);
  zip.file('ppt/slideMasters/_rels/slideMaster1.xml.rels', relXml([['layout', 'slideLayout', '../slideLayouts/slideLayout1.xml'], ['theme', 'theme', '../theme/theme1.xml']]));
  zip.file('ppt/slideLayouts/slideLayout1.xml', XML + `<p:sldLayout xmlns:p="${P}" xmlns:a="${A}" type="blank" preserve="1"><p:cSld name="Consolidation"><p:spTree>${group}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>`);
  zip.file('ppt/slideLayouts/_rels/slideLayout1.xml.rels', relXml([['master', 'slideMaster', '../slideMasters/slideMaster1.xml']]));
  const colors = { dk1: '182E50', lt1: 'FFFFFF', dk2: '607493', lt2: 'F4F7FB', accent1: '3864C5', accent2: '078773', accent3: 'DDE8FC', accent4: 'EAF7F3', accent5: 'D7E2EF', accent6: '607493', hlink: '3864C5', folHlink: '3864C5' };
  zip.file('ppt/theme/theme1.xml', XML + `<a:theme xmlns:a="${A}" name="Consolidation"><a:themeElements><a:clrScheme name="Consolidation">${Object.entries(colors).map(([name, color]) => `<a:${name}><a:srgbClr val="${color}"/></a:${name}>`).join('')}</a:clrScheme><a:fontScheme name="Arial"><a:majorFont><a:latin typeface="Arial"/><a:ea typeface=""/><a:cs typeface=""/></a:majorFont><a:minorFont><a:latin typeface="Arial"/><a:ea typeface=""/><a:cs typeface=""/></a:minorFont></a:fontScheme><a:fmtScheme name="Consolidation"><a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst><a:lnStyleLst>${[1,2,3].map(() => '<a:ln w="9525"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:prstDash val="solid"/></a:ln>').join('')}</a:lnStyleLst><a:effectStyleLst>${[1,2,3].map(() => '<a:effectStyle><a:effectLst/></a:effectStyle>').join('')}</a:effectStyleLst><a:bgFillStyleLst>${[1,2,3].map(() => '<a:solidFill><a:schemeClr val="phClr"/></a:solidFill>').join('')}</a:bgFillStyleLst></a:fmtScheme></a:themeElements></a:theme>`);
  overrides.push(['/ppt/presentation.xml', 'application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml'], ['/ppt/slideMasters/slideMaster1.xml', 'application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml'], ['/ppt/slideLayouts/slideLayout1.xml', 'application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml'], ['/ppt/theme/theme1.xml', 'application/vnd.openxmlformats-officedocument.theme+xml']);
  zip.file('[Content_Types].xml', XML + `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/>${overrides.map(([name, type]) => `<Override PartName="${name}" ContentType="${type}"/>`).join('')}</Types>`);
  console.info('[student-powerpoint] build_complete', { slides: slides.length });
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

async function exportCriterionStudentPowerpoint(args) {
  // WHY: Resolve the exact unit through the existing authorized report service;
  // repeated P1 codes must never make this button export another unit's work.
  const report = await reportService.getCriterionDraftReport(args);
  const portfolio = await loadStudentPortfolio({ ...args, taskCode: report.taskCode,
    unitId: report.unit?.id || 'unassigned' });
  if (portfolio.reports.length !== 1) throw fail(404, 'This Task Focus is no longer available. Reload the report.', 'STUDENT_COPY_NOT_FOUND');
  return { bytes: await buildStudentPowerpoint({ ...portfolio, copyLabel: 'Student copy' }),
    fileName: `${report.student.name}-${report.unit?.title || 'Unassigned'}-${report.taskCode}-Student-copy.pptx`.replace(/[^a-z0-9.-]+/gi, '-'), mimeType: MIME };
}

function resultPortfolio(result, mission = {}, unit = null) {
  const evidence = result.evidence || {};
  const essay = result.missionType === 'ESSAY_BUILDER';
  const theory = result.missionType === 'THEORY';
  const taskCode = (result.meta?.taskCodes || []).join(', ') || 'My work';
  // WHY: Use the exact authorized result snapshot, including its saved teaching.
  // Current mission references are included only for that same saved attempt.
  const current = String(mission.latestResultPackageId || '') === String(result.id || result._id || '');
  const refs = index => current ? referencesFor(mission, index) : [];
  const report = { taskCode, subject: { name: result.meta?.subject || 'Subject' },
    unit, criterionWording: evidence.criterionWording || result.meta?.missionTitle || 'My submitted work',
    includeEssay: essay, essay: { finalEssayText: String(evidence.finalEssayText || '') },
    essaySupport: feedbackSection(evidence.teacherReview?.teacherFeedback,
      (evidence.perSentence || []).flatMap(sentence => sentence.learnFirstBullets || []).join('\n\n')),
    essayReferences: refs(0),
    theoryQuestions: essay ? [] : (evidence.questions || []).map((question, index) => ({
      questionIndex: index, title: `${theory ? 'Theory question' : 'Question'} ${index + 1}`,
      prompt: question.questionText || question.prompt || '',
      studentAnswer: String(question.studentAnswer ?? question.selectedAnswer ??
        (Number.isInteger(question.selectedIndex) ? question.options?.[question.selectedIndex] ?? '' : '')),
      support: feedbackSection(question.teacherFeedback, question.learnFirst || ''), references: refs(index),
    })),
  };
  return { student: { name: result.meta?.studentName || 'Student' }, reports: [report], copyLabel: 'Student copy' };
}

async function exportOwnStudentPowerpoint({ studentId, resultPackageId }) {
  // WHY: Reuse the student's result permission boundary. Never impersonate its
  // teacher or expose private report drafts through a student download.
  const result = await resultService.getResultPackageForStudent({ studentId, resultPackageId });
  if (!['THEORY', 'ESSAY_BUILDER'].includes(result.missionType)) {
    throw fail(400, 'Editable student copies are available for Essay and Theory results.', 'STUDENT_COPY_UNAVAILABLE');
  }
  const mission = await Mission.findOne({ _id: result.missionId, studentId }).select('questions draftFormat latestResultPackageId questionReferences unitId subjectId').lean();
  const unit = mission?.unitId ? await Unit.findOne({ _id: mission.unitId, subjectId: mission.subjectId }).select('title unitNumber').lean() : null;
  return { bytes: await buildStudentPowerpoint(resultPortfolio(result, mission || {}, unit)),
    fileName: `${result.meta?.studentName || 'Student'}-${result.meta?.missionTitle || 'Result'}-Student-copy.pptx`.replace(/[^a-z0-9.-]+/gi, '-'), mimeType: MIME };
}

// Student-only combined export: no teacher draft/report loader, no caller-
 // supplied student identity. Only the exact saved evidence for this unit.
async function exportOwnUnitPowerpoint({ studentId, subjectId, unitId }) {
  const {units,subjectName} = await require('./studentUnitResults.service').getOwnUnitResults({studentId,subjectId});
  const unit = units.find(item => item.id === unitId);
  if (!unit || !unit.powerpointResultIds.length) throw fail(404,'No saved Theory or Essay work is available for this unit.','STUDENT_COPY_UNAVAILABLE');
  const reports = [];
  let studentName = 'Student';
  for (const resultPackageId of unit.powerpointResultIds) {
    const result = await resultService.getResultPackageForStudent({studentId,resultPackageId});
    if (!['THEORY','ESSAY_BUILDER'].includes(result.missionType)) continue;
    const mission = await Mission.findOne({_id:result.missionId,studentId,subjectId,unitId,latestResultPackageId:resultPackageId,isArchived:{$ne:true},evidenceCurrentExcluded:{$ne:true},manualResultOnly:{$ne:true}}).select('questions taskCodes draftFormat latestResultPackageId questionReferences unitId subjectId').lean();
    if (!mission) continue;
    studentName = result.meta?.studentName || studentName;
    const snapshot = {...result,meta:{...result.meta,taskCodes:result.meta?.taskCodes?.length ? result.meta.taskCodes : mission.taskCodes, subject:result.meta?.subject || subjectName}};
    const portfolio = resultPortfolio(snapshot,mission,unit);
    reports.push(...portfolio.reports);
  }
  if (!reports.length) throw fail(404,'No saved work is available for this unit.','STUDENT_COPY_UNAVAILABLE');
  const ordered = sortCodes(reports.map(r=>r.taskCode));
  reports.sort((a,b)=>ordered.indexOf(a.taskCode)-ordered.indexOf(b.taskCode));
  const title = unit.unitNumber ? `Unit ${unit.unitNumber} - ${unit.title}` : unit.title;
  return {bytes: await buildStudentPowerpoint({student:{name:studentName},reports,copyLabel:title,imageReferences:true}),
    fileName:`${studentName}-${title}-Student-copy.pptx`.replace(/[^a-z0-9.-]+/gi,'-'),mimeType:MIME};
}
async function exportStudentPowerpoint(args) {
  const portfolio = await loadStudentPortfolio(args);
  return { bytes: await buildStudentPowerpoint({ ...portfolio, copyLabel: 'Student copy' }), fileName: `${portfolio.student.name}-Student-copy.pptx`.replace(/[^a-z0-9.-]+/gi, '-'), mimeType: MIME };
}
module.exports = { exportOwnUnitPowerpoint, exportCriterionStudentPowerpoint, exportOwnStudentPowerpoint, resultPortfolio, MIME, sortCodes, splitText, learnFirstText, feedbackSection, portfolioSlides, loadStudentPortfolio, buildStudentPowerpoint, exportStudentPowerpoint };
