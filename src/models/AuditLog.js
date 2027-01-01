/**
 * WHAT:
 * AuditLog stores progression-related events that must remain traceable over
 * time.
 * WHY:
 * Focus Mission tracks qualification progress, so important transitions such as
 * submission and reset actions must be auditable instead of existing only in
 * transient API responses.
 * HOW:
 * Persist one event per action with actor, student, criterion, event type, and
 * optional metadata for later review.
 */

const mongoose = require("mongoose");

const auditLogSchema = new mongoose.Schema(
  {
    actorId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
      index: true,
    },
    studentId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    criterionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Criterion",
      // WHY: Mission retries can be timetable work without a criterion record;
      // existing criterion progression events still require their criterion.
      required: function () { return !["mission_retry_required", "essay_choice_incorrect"].includes(this.type); },
      default: null,
      index: true,
    },
    type: {
      type: String,
      enum: [
        "criterion_submitted",
        "mission_retry_required",
        "essay_choice_incorrect",
        "learning_check_reset",
        "criterion_approved",
        "revision_requested",
      ],
      required: true,
      index: true,
    },
    message: {
      type: String,
      required: true,
      trim: true,
    },
    metadata: {
      type: mongoose.Schema.Types.Mixed,
      default: {},
      // WHY: Audit metadata needs to remain flexible so future progression
      // events can record supporting context without schema churn.
    },
  },
  {
    timestamps: true,
  },
);

auditLogSchema.index({ studentId: 1, criterionId: 1, createdAt: -1 });

require("../utils/schoolScope").schoolScopedSchema(auditLogSchema);
// WHY: New clients retry a stopped-answer request after uncertain network
// delivery. One stable key per school/student/mission must produce one audit,
// while historical or genuine separate attempts retain distinct records.
auditLogSchema.index({ schoolId: 1, studentId: 1, "metadata.missionId": 1, "metadata.clientAttemptId": 1 }, {
  unique: true, name: "unique_objective_retry_attempt_key",
  partialFilterExpression: { type: "mission_retry_required", "metadata.clientAttemptId": { $type: "string" } },
});

module.exports = mongoose.model("AuditLog", auditLogSchema);
