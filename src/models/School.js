/**
 * WHAT: Persists school identity, XP tracking start and school reporting dates.
 * WHY: Account boundaries and history coverage must survive deployments.
 * HOW: A unique migration key identifies today's school; versioned academic
 * calendars store management-approved dates without changing progression.
 */
const mongoose = require('mongoose');
const calendarSchema = new mongoose.Schema({
  halfTerms: { type: [new mongoose.Schema({
    name: { type: String, required: true, enum: ['Autumn 1', 'Autumn 2', 'Spring 1', 'Spring 2', 'Summer 1', 'Summer 2'] },
    startDate: { type: String, required: true },
    endDate: { type: String, required: true },
  }, { _id: false })], required: true },
  revision: { type: Number, required: true, min: 1 },
  updatedAt: { type: Date, required: true },
  updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
}, { _id: false });
const schema = new mongoose.Schema({
  name: { type: String, required: true, trim: true },
  active: { type: Boolean, default: true },
  migrationKey: { type: String },
  xpTrackingStartedAt: { type: Date, required: true },
  migrationCompletedAt: Date,
  // WHY: Missing calendars stay unconfigured; never invent school half-terms.
  reportingCalendars: { type: Map, of: calendarSchema, default: undefined },
}, { timestamps: true });
schema.index({ migrationKey: 1 }, { unique: true, sparse: true });
module.exports = mongoose.model('School', schema);
