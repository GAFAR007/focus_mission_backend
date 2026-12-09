/**
 * WHAT: Read-only, own-student learning navigation for the existing Helper.
 * WHY: Spoken summaries must describe saved evidence without starting work,
 * creating progress, awarding XP, exposing drafts or making assessment decisions.
 * HOW: Read school-scoped records with lean queries, reuse certification's
 * non-awarding report, and render bounded deterministic pages and follow-ups.
 */
const User = require('../models/User');
const Timetable = require('../models/Timetable');
const Subject = require('../models/Subject');
const Unit = require('../models/Unit');
const Criterion = require('../models/Criterion');
const StudentProgress = require('../models/StudentProgress');
const LearningContent = require('../models/LearningContent');
const Mission = require('../models/Mission');
const ResultPackage = require('../models/ResultPackage');
const { getStudentCertificationSummaries } = require('./subjectCertification.service');
const { missionName, resultMissionName } = require('./missionNaming.service');

const views = new Set(['home', 'subjects', 'today', 'progress', 'subject', 'unit', 'criterion', 'work', 'attempts', 'activity', 'attempt', 'improve', 'learn', 'next']);
const id = value => String(value?._id || value || '');
const clean = (value, max = 400) => String(value || '').replace(/\s+/g, ' ').trim().slice(0, max);
const fail = () => { throw Object.assign(new Error('This learning information is not available to you.'), { statusCode: 404, code: 'HELPER_RECORD_UNAVAILABLE' }); };
const codeOf = criterion => /^([PMD]\d+)\b/i.exec(criterion.title)?.[1]?.toUpperCase() || `criterion_${id(criterion)}`;
const words = { off: 'Let’s take one small step.', calm: 'Let’s take one small step.', winter: 'A fresh start, one small step at a time.', kindness: 'Be kind to yourself as you learn.', easter: 'Let’s grow your confidence, one step at a time.', christmas: 'A little Christmas encouragement for your learning.' };

function resultState(result) {
  if (!result) return { status: 'Not started', score: null };
  const e = result.evidence || {};
  if (result.missionType === 'THEORY') {
    const marked = e.reviewStatus === 'scored';
    return { status: marked ? 'Marked' : 'Awaiting marking', score: marked && Number.isFinite(e.averageTeacherScorePercent) ? e.averageTeacherScorePercent : null };
  }
  if (result.missionType === 'ESSAY_BUILDER') {
    const marked = e.teacherReviewStatus === 'scored';
    return { status: marked ? 'Marked' : 'Submitted', score: marked && Number.isFinite(e.teacherReview?.scorePercent) ? e.teacherReview.scorePercent : null };
  }
  return { status: 'Marked', score: Number(result.meta?.score?.total) > 0 && Number.isFinite(result.meta?.score?.percent) ? result.meta.score.percent : null };
}

async function loadSnapshot(studentId, { subjectId, view } = {}) {
  console.info('[helper] read start', { subjectSelected: Boolean(subjectId) });
  // WHY: No getDashboard/start/ensureProgress call: even a GET in those legacy
  // workflows can initialize records. The helper never invokes a write path.
  const [student, timetable, ownedMissions, results] = await Promise.all([
    User.findOne({ _id: studentId, role: 'student' }).select('name xp streak studentSeasonalTheme studentSeasonalAnimationLevel studentChristmasVoicePack').lean(),
    Timetable.find({ studentId }).lean(),
    Mission.find({ studentId, $or: [{ status: 'published' }, { status: { $exists: false } }] })
      .select('subjectId unitId title taskCodes draftFormat questionCount assessmentSequenceByTaskCode assignmentRootId assignmentAttempt startedAt completedAt latestResultPackageId isArchived manualResultOnly publishedAt createdAt sessionType availableOnDate questions.learningText').sort({ publishedAt: 1, createdAt: 1 }).lean(),
    // WHY: Draw each page without loading complete evidence bundles into RAM.
    ResultPackage.find({ studentId, ...(subjectId ? { subjectId } : {}) })
      .select('subjectId missionId missionType resultKind createdAt meta.missionTitle meta.subject meta.taskCodes meta.submitTime meta.score evidence.reviewStatus evidence.averageTeacherScorePercent evidence.teacherReviewStatus evidence.teacherReview.scorePercent evidence.questions.teacherFeedback evidence.questions.teacherComment' + (view === 'improve' ? ' evidence.teacherReview.comment evidence.teacherReview.feedback' : ''))
      .sort({ 'meta.submitTime': 1, createdAt: 1 }).lean(),
  ]);
  if (!student) fail();
  const subjectIds = [...new Set([...timetable.flatMap(t => [t.morningSubject, t.afternoonSubject]), ...ownedMissions.map(m => m.subjectId), ...results.map(r => r.subjectId)].filter(Boolean).map(id))];
  // WHY: Enrollment/evidence ownership is checked before loading any subject's
  // units; an arbitrary subject ID must not disclose another learner's course.
  if (subjectId && !subjectIds.includes(subjectId)) fail();
  const subjects = await Subject.find({ _id: { $in: subjectIds } }).sort({ name: 1 }).lean();
  const [units, criteria, progress, learning, certifications] = subjectId ? await Promise.all([
    Unit.find({ subjectId }).sort({ baseOrder: 1, title: 1 }).lean(),
    Criterion.find({ subjectId }).sort({ baseOrder: 1, title: 1 }).lean(),
    StudentProgress.find({ studentId, subjectId }).select('criterionId criterionState').lean(),
    LearningContent.find({ subjectId, status: 'approved' }).select('criterionId summary').lean(),
    // WHY: Results and navigation do not need the full certification report.
    ['subject', 'unit', 'criterion'].includes(view)
      ? getStudentCertificationSummaries({ studentId, subjectId, applyAwards: false }) : [],
  ]) : [[], [], [], [], []];
  console.info('[helper] read complete', { subjectCount: subjects.length });
  return { student, timetable, subjects, units, criteria, progress, learning, certifications, missions: ownedMissions, results };
}

function renderPage(s, input = {}) {
  const c = { view: views.has(input.view) ? input.view : 'home', ...(input.subjectId ? { subjectId: input.subjectId } : {}), ...(input.unitId ? { unitId: input.unitId } : {}), ...(input.criterion ? { criterion: input.criterion } : {}), ...(input.activityId ? { activityId: input.activityId } : {}), ...(input.resultId ? { resultId: input.resultId } : {}), offset: Math.max(0, Number(input.offset) || 0) };
  const name = clean(s.student.name, 80).split(' ')[0] || 'there';
  const theme = s.student.studentSeasonalTheme || 'off';
  const page = { title: 'Your learning helper', text: '', context: c, theme, animationLevel: s.student.studentSeasonalAnimationLevel || 'calm', voiceApproved: s.student.studentChristmasVoicePack === 'kokoro-free-v1', emotion: 'listening', items: [], actions: [], breadcrumbs: [], progress: null };
  const action = (label, target) => ({ label, context: { ...c, offset: 0, ...target } });
  const list = entries => {
    // WHY: Three entries plus More keeps choices at four. The modal's Back
    // control restores the previous page without another competing list action.
    page.items = entries.slice(c.offset, c.offset + 3);
    if (c.offset + 3 < entries.length) page.actions.push(action('More', { offset: c.offset + 3 }));
  };
  if (c.view === 'home') {
    page.text = `Hello, ${name}! ${words[theme] || words.calm} Would you like to check your progress or find your next activity?`;
    page.emotion = 'wave';
    page.actions = [['My progress', 'progress'], ['What should I do next?', 'next'], ["Today’s lessons", 'today'], ['My subjects', 'subjects']].map(([label, view]) => action(label, { view }));
    return page;
  }
  if (c.view === 'subjects' || c.view === 'progress') {
    page.title = c.view === 'progress' ? 'My progress' : 'My subjects';
    page.text = c.view === 'progress' ? `Your saved XP is ${s.student.xp || 0}. Choose a subject to explore its results and certification separately.` : 'Choose one of your own subjects. We’ll look at one small part at a time.';
    list(s.subjects.map(subject => action(subject.name, { view: 'subject', subjectId: id(subject), unitId: '', criterion: '', activityId: '', resultId: '' })));
    return page;
  }
  if (c.view === 'today') {
    page.title = 'Today’s lessons';
    const day = new Intl.DateTimeFormat('en-GB', { weekday: 'long', timeZone: 'Europe/London' }).format(new Date());
    const rows = s.timetable.filter(t => t.day.toLowerCase() === day.toLowerCase());
    const lessons = rows.flatMap(t => [['Morning', t.morningSubject], ['Afternoon', t.afternoonSubject]]).map(([slot, subject]) => ({ slot, subject: s.subjects.find(x => id(x) === id(subject)) })).filter(x => x.subject);
    page.text = lessons.length ? `Here are your recorded lessons for ${day}. Choose a subject when you’re ready.` : 'There are no lessons recorded for today. You can still check your subjects.';
    list(lessons.map(x => action(`${x.slot}: ${x.subject.name}`, { view: 'subject', subjectId: id(x.subject) })));
    if (!lessons.length) page.actions.push(action('My subjects', { view: 'subjects' }));
    return page;
  }
  const subject = s.subjects.find(x => id(x) === c.subjectId);
  if (c.subjectId && !subject) fail();
  const allMissions = s.missions.filter(m => !c.subjectId || id(m.subjectId) === c.subjectId);
  const submitted = mission => s.results.some(r => id(r.missionId) === id(mission)) || mission.completedAt || mission.latestResultPackageId;
  const available = allMissions.filter(m => !m.isArchived && !m.manualResultOnly && !submitted(m));
  if (c.view === 'next') {
    page.title = 'Your next step';
    // WHY: Reuse the teacher's published/created order and prioritize work
    // already started. Never infer prerequisites from P/M/D numbers.
    const next = available.find(m => m.startedAt) || available[0];
    page.text = next ? `You have ${next.startedAt ? 'started' : 'a teacher-assigned activity'}: ${clean(missionName(next), 150)}. Open it to follow its learning steps.` : 'There is no unfinished published mission recorded here. You can review saved work or ask your teacher about the next lesson.';
    if (next) page.actions.push({ label: 'Continue my work', openMissionId: id(next) });
    page.actions.push(action('My subjects', { view: 'subjects', subjectId: '', unitId: '', criterion: '' }));
    return page;
  }
  if (!subject) fail();
  page.breadcrumbs.push(subject.name);
  const subjectMissions = allMissions;
  const cert = s.certifications.find(x => x.subjectId === c.subjectId);
  const resultByMission = mission => s.results.filter(r => id(r.missionId) === id(mission));
  const unitEntries = s.units.map(u => ({ ...u, key: id(u) }));
  if (subjectMissions.some(m => !m.unitId) || s.results.some(r => !subjectMissions.some(m => id(m) === id(r.missionId)))) unitEntries.push({ key: 'unassigned', title: 'Work without a recorded unit', reportTaskCodes: [] });
  if (c.view === 'subject') {
    page.title = subject.name;
    const scored = s.results.map(resultState).filter(x => x.score !== null);
    const latest = scored.at(-1);
    const current = available.find(m => m.startedAt) || available[0];
    const currentUnit = current && s.units.find(u => id(u) === id(current.unitId));
    page.text = `${clean(cert?.certificationLabel || 'Your subject record', 120)}${currentUnit ? ` — ${clean(currentUnit.title, 100)}` : ''}. ${latest ? `Your latest marked result is ${Math.round(latest.score)}%.` : 'There is no marked score recorded yet.'} Choose what you’d like to explore.`;
    page.metrics = [
      { label: 'Recorded submissions', value: s.results.length },
      { label: 'Awaiting marking', value: s.results.filter(r => resultState(r).status === 'Awaiting marking').length },
      { label: 'Submitted essays', value: s.results.filter(r => resultState(r).status === 'Submitted').length },
      { label: 'Marked results', value: scored.length },
      { label: 'Average marked score', value: scored.length ? `${Math.round(scored.reduce((total, row) => total + row.score, 0) / scored.length)}%` : 'Not recorded' },
      { label: 'Achieved certification criteria', value: cert?.passedTaskCodes?.length ?? 'Not recorded' },
    ];
    if (cert?.certificationEnabled) page.progress = { label: 'Certification', percent: cert.completionPercentage };
    page.actions = [action('View my units', { view: 'unit', unitId: '' }), action('My completed work', { view: 'work', unitId: '', criterion: '' }), action('How can I improve?', { view: 'improve', unitId: '', criterion: '' }), action('What should I do next?', { view: 'next' })];
    return page;
  }
  const unit = c.unitId ? unitEntries.find(u => u.key === c.unitId) : null;
  if (c.unitId && !unit) fail();
  if (unit) page.breadcrumbs.push(unit.title);
  if (c.view === 'unit' && !unit) {
    page.title = 'Your units';
    page.text = unitEntries.length ? 'Choose a recorded unit to see its configured criteria.' : 'No unit has been recorded for this subject yet. Your saved activities are still available.';
    list(unitEntries.map(u => action(clean(u.title), { view: 'unit', unitId: u.key, criterion: '' })));
    if (!unitEntries.length) page.actions.push(action('My work', { view: 'work' }));
    return page;
  }
  const missions = subjectMissions.filter(m => !unit || (id(m.unitId) || 'unassigned') === unit.key);
  const criteria = s.criteria.filter(x => !unit || id(x.unitId) === unit.key);
  const codes = [...new Set([...(unit?.reportTaskCodes || []), ...criteria.map(codeOf), ...missions.flatMap(m => m.taskCodes || [])])];
  const criterion = criteria.find(x => codeOf(x) === c.criterion);
  if (c.criterion && !codes.includes(c.criterion)) fail();
  const matched = missions.filter(m => !c.criterion || (m.taskCodes || []).includes(c.criterion));
  const results = s.results.filter(r => matched.some(m => id(m) === id(r.missionId)) || (!subjectMissions.some(m => id(m) === id(r.missionId)) && (!unit || unit.key === 'unassigned') && (!c.criterion || (r.meta?.taskCodes || []).includes(c.criterion))));
  function status(code) {
    const exact = criteria.find(x => codeOf(x) === code);
    const p = exact && s.progress.find(x => id(x.criterionId) === id(exact));
    if (p?.criterionState === 'approved') return 'Achieved';
    if (p?.criterionState === 'revision_requested') return 'Needs improvement';
    if (p?.criterionState === 'submitted') return 'Awaiting marking';
    const row = cert?.evidenceRows?.find(x => x.taskCode === code);
    // WHY: Subject certification can aggregate repeated P1 codes. Only report
    // achievement inside a unit when its exact evidence belongs to that unit.
    const proofIds = [row?.theoryMissionId, row?.assessmentAMissionId].filter(Boolean);
    if (row?.status === 'passed' && (!unit || (proofIds.length && proofIds.every(proof => missions.some(m => id(m) === proof))))) return 'Achieved';
    const work = missions.filter(m => (m.taskCodes || []).includes(code));
    if (work.some(m => resultByMission(m).some(r => resultState(r).status === 'Awaiting marking'))) return 'Awaiting marking';
    if (work.some(m => resultByMission(m).some(r => resultState(r).status === 'Submitted'))) return 'Submitted';
    if (work.some(m => m.startedAt || submitted(m)) || (p && p.criterionState !== 'learning_required')) return 'In progress';
    return 'Not started';
  }
  if (c.view === 'unit') {
    page.title = unit.title;
    page.text = codes.length ? 'These are the criteria recorded for this unit. Submitting work and achieving a criterion are different steps.' : 'No criteria have been configured for this unit yet.';
    list(codes.map(code => ({ ...action(criteria.find(x => codeOf(x) === code)?.title || code, { view: 'criterion', criterion: code }), status: status(code) })));
    return page;
  }
  if (c.criterion) page.breadcrumbs.push(criterion?.title || c.criterion);
  if (c.view === 'criterion') {
    page.title = criterion?.title || c.criterion;
    page.text = `${clean(page.title, 100)}: ${status(c.criterion)}. There ${results.length === 1 ? 'is 1 recorded submission' : `are ${results.length} recorded submissions`}. Choose a detail to explore.`;
    page.emotion = status(c.criterion) === 'Achieved' ? 'celebrate' : 'listening';
    page.actions = [action('My attempts', { view: 'attempts' }), action('My work', { view: 'work' }), action('What did I learn?', { view: 'learn' }), action('How can I improve?', { view: 'improve' })];
    return page;
  }
  if (c.view === 'learn') {
    page.title = 'What you are learning';
    const approved = criterion && s.learning.find(l => id(l.criterionId) === id(criterion));
    page.text = clean(approved?.summary || criterion?.description || (matched[0]?.questions?.[0]?.learningText), 650) || 'No approved learning explanation has been recorded here yet. Open your activity to follow its Learn First section.';
    page.actions = [action('My work', { view: 'work' })];
    return page;
  }
  if (c.view === 'improve') {
    page.title = 'Your next small improvement';
    const latest = (c.activityId ? results.filter(r => id(r.missionId) === c.activityId) : results).at(-1);
    const e = latest && resultState(latest).status === 'Marked' ? latest.evidence || {} : {};
    const feedback = [e.teacherReview?.comment, e.teacherReview?.feedback, ...(e.questions || []).map(q => q.teacherFeedback || q.teacherComment)].map(x => clean(x, 700)).filter(Boolean);
    page.text = feedback[0] ? `Your teacher’s recorded feedback: ${feedback[0]}` : results.some(r => resultState(r).status === 'Awaiting marking') ? 'Your work is waiting for marking. Your teacher’s feedback will help you choose what to practise next.' : 'No teacher feedback has been recorded here yet. Review Learn First, then explain the idea in your own words before returning to your activity.';
    page.emotion = 'support';
    page.actions = [action('Review Learn First', { view: 'learn' }), action('My work', { view: 'work' }), action('My attempts', { view: 'attempts' })];
    return page;
  }
  if (c.view === 'work') {
    page.title = 'Your activities';
    const papers = results.filter(r => !subjectMissions.some(m => id(m) === id(r.missionId)));
    page.text = matched.length || papers.length ? 'Choose an activity to see its saved work. An activity result does not automatically mean a criterion is achieved.' : 'There are no published activities recorded for this selection yet.';
    list([...matched.map(m => ({ ...action(clean(missionName(m), 140), { view: 'activity', activityId: id(m) }), status: resultByMission(m).length ? resultState(resultByMission(m).at(-1)).status : m.startedAt ? 'In progress' : 'Not started' })), ...papers.map(r => ({ ...action(clean(resultMissionName(r), 140), { view: 'attempt', resultId: id(r), activityId: '' }), ...resultState(r) }))]);
    return page;
  }
  const activity = c.activityId ? matched.find(m => id(m) === c.activityId) : null;
  if (c.activityId && !activity) fail();
  const attempts = activity ? results.filter(r => id(r.missionId) === id(activity) || matched.some(m => m.assignmentRootId && id(m.assignmentRootId) === id(activity.assignmentRootId || activity) && id(m) === id(r.missionId))) : results;
  if (activity) page.breadcrumbs.push(clean(missionName(activity), 70));
  if (c.view === 'activity') {
    if (!activity) fail();
    page.title = clean(missionName(activity), 160);
    const latest = attempts.at(-1);
    const state = resultState(latest);
    page.text = `${latest ? state.status : activity.startedAt ? 'In progress' : 'Not started'}. ${state.score !== null ? `Latest marked score: ${Math.round(state.score)}%.` : 'No marked score recorded yet.'} Follow the activity’s learning steps when you open it.`;
    if (!activity.isArchived && !activity.manualResultOnly) page.actions.push({ label: submitted(activity) ? 'Open saved result' : 'Open my activity', ...(latest ? { openResultId: id(latest) } : { openMissionId: id(activity) }) });
    page.actions.push(action('My attempts', { view: 'attempts' }), action('How can I improve?', { view: 'improve' }));
    return page;
  }
  if (c.view === 'attempts') {
    page.title = 'Recorded attempts';
    const scored = attempts.map(resultState).filter(x => x.score !== null);
    page.text = `${attempts.length} recorded submission${attempts.length === 1 ? '' : 's'}. `;
    // WHY: Only compare attempts of the same activity, never scores from Q5,
    // Theory and Essay as if they were retries of an identical assessment.
    page.text += activity && scored.length > 1 ? `First marked score: ${scored[0].score}%. Latest: ${scored.at(-1).score}%. Best: ${Math.max(...scored.map(x => x.score))}%.` : 'Choose a saved attempt. Different activities are shown separately; one result does not establish an improvement trend.';
    list(attempts.map((r, i) => ({ ...action(`${i + 1}. ${clean(resultMissionName(r), 100)}`, { view: 'attempt', resultId: id(r) }), status: resultState(r).status, score: resultState(r).score, date: r.meta?.submitTime || r.createdAt })));
    return page;
  }
  if (c.view === 'attempt') {
    const result = attempts.find(r => id(r) === c.resultId);
    if (!result) fail();
    const state = resultState(result);
    page.title = 'Saved attempt';
    page.text = `${clean(resultMissionName(result), 140)}. ${state.status}.${state.score !== null ? ` Recorded score: ${state.score}%.` : ' A marked score has not been recorded.'}`;
    page.actions = [{ label: 'View saved work and feedback', openResultId: id(result) }, action('All attempts', { view: 'attempts' })];
    page.items = [{ label: 'Submitted', date: result.meta?.submitTime || result.createdAt }];
    return page;
  }
  fail();
}

async function getPage(studentId, context) {
  const snapshot = await loadSnapshot(studentId, context);
  return renderPage(snapshot, context);
}
module.exports = { getPage, renderPage, resultState };
