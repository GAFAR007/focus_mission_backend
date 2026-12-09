/**
 * WHAT: Student-only read and speech handlers for the existing Helper.
 * WHY: Identity comes from authentication, never from a requested student ID.
 * HOW: Validate navigation in routes, call read-only services, and prohibit
 * browser/proxy caching of private academic text and generated audio.
 */
const helper = require('../services/learningHelper.service');
const speech = require('../services/helperSpeech.service');
async function getPage(req, res, next) {
  try {
    res.set('Cache-Control', 'private, no-store');
    const page = await helper.getPage(req.user.id, req.query);
    // WHY: Do not request a second snapshot for speech on a text-only host.
    res.json({ ...page, voiceApproved: page.voiceApproved && speech.isSpeechAvailable() });
  } catch (error) { next(error); }
}
async function speakPage(req, res, next) {
  try {
    res.set('Cache-Control', 'private, no-store');
    if (!speech.isSpeechAvailable()) throw speech.unavailable();
    const page = await helper.getPage(req.user.id, req.query);
    res.json(await speech.speak({ studentId: req.user.id, page, speaker: req.query.speaker }));
  } catch (error) { next(error); }
}
module.exports = { getPage, speakPage };
