// salesFunnel.js — the vocabulary of the sales funnel: its stages, the controlled
// lists a staff member picks from, and the one placeholder number.
//
// Pure data. No database, no Express, nothing that reads the clock. The same lists
// are written as CHECK constraints in migrations/113_sales_funnel_foundation.sql
// (the sources list was replaced by migrations/116_sales_funnel_decisions.sql);
// the tests parse those files and fail if the two ever differ, so a value cannot
// exist in one place and be refused in the other.
//
// ── THE SIX STAGES ──────────────────────────────────────────────────────────
// The KEYS are fixed. A workspace may rename how a stage reads on screen and may
// switch off the two optional middle stages; no metric ever reads a label.
//
//   inquiry          staff-recorded   someone showed interest
//   qualified        staff-recorded   OPTIONAL  budget / intent confirmed
//   inspection       staff-recorded   OPTIONAL  they saw the property
//   reservation      DERIVED          a live reservation exists (re_reservations)
//   initial_payment  DERIVED          its live payments reach the workspace's minimum
//                                     (default: any payment) — services/funnelRules.js
//   completed        DERIVED          the reservation's status is 'completed'
//
// A DERIVED stage is never typed in and never copied into the stage-event table.
// The books already say whether it happened, and a second copy is a second answer:
// a cancelled or deleted reservation would leave the copy standing. Staff move an
// inquiry through the three recorded stages; everything after that is read from the
// reservation, its payments and its status.

const STAGES = [
  { key: 'inquiry', label: 'Inquiry', recorded: true, optional: false },
  { key: 'qualified', label: 'Qualified', recorded: true, optional: true },
  { key: 'inspection', label: 'Inspection', recorded: true, optional: true },
  { key: 'reservation', label: 'Reservation', recorded: false, optional: false },
  { key: 'initial_payment', label: 'Initial payment', recorded: false, optional: false },
  { key: 'completed', label: 'Completed sale', recorded: false, optional: false },
];
const STAGE_KEYS = STAGES.map((s) => s.key);
const RECORDED_STAGE_KEYS = STAGES.filter((s) => s.recorded).map((s) => s.key);   // inquiry, qualified, inspection
const OPTIONAL_STAGE_KEYS = STAGES.filter((s) => s.optional).map((s) => s.key);   // qualified, inspection

// An event row's stage_key: the three recorded stages plus the terminal 'lost'.
const EVENT_KEYS = [...RECORDED_STAGE_KEYS, 'lost'];

// Where an inquiry came from. A controlled list, because a free-text source
// ("IG", "instagram", "Instagram ad") can never be counted.
const SOURCES = [
  { value: 'referral', label: 'Referral' },
  { value: 'instagram', label: 'Instagram' },
  { value: 'facebook', label: 'Facebook' },
  { value: 'whatsapp', label: 'WhatsApp' },
  { value: 'phone_call', label: 'Phone call' },
  { value: 'website', label: 'Website' },
  { value: 'walk_in', label: 'Walk-in' },
  { value: 'event', label: 'Event or expo' },
  { value: 'agent', label: 'Agent or broker' },
  { value: 'other', label: 'Other' },
];
const SOURCE_VALUES = SOURCES.map((s) => s.value);

// Why an inquiry was lost, and what the person objected to. CODES, never free
// text: a code can be counted by a later diagnosis, and a free-text note about a
// prospect is personal data the erasure scrub would have to find. The detail goes
// into an ordinary activity note, which the scrub already covers.
const LOSS_REASONS = [
  { value: 'price_too_high', label: 'Price too high' },
  { value: 'financing_unavailable', label: 'Could not get financing' },
  { value: 'chose_competitor', label: 'Chose another developer' },
  { value: 'location', label: 'Location' },
  { value: 'not_ready', label: 'Not ready to buy yet' },
  { value: 'unreachable', label: 'Could not be reached' },
  { value: 'unit_unavailable', label: 'Unit no longer available' },
  { value: 'no_longer_interested', label: 'No longer interested' },
  { value: 'other', label: 'Other' },
];
const LOSS_REASON_VALUES = LOSS_REASONS.map((r) => r.value);

const OBJECTIONS = [
  { value: 'price', label: 'Price' },
  { value: 'payment_plan', label: 'Payment plan' },
  { value: 'location', label: 'Location' },
  { value: 'trust_developer', label: 'Trust in the developer' },
  { value: 'title_documents', label: 'Title or documents' },
  { value: 'timing', label: 'Timing' },
  { value: 'competitor', label: 'A competing offer' },
  { value: 'financing', label: 'Financing' },
  { value: 'other', label: 'Other' },
];
const OBJECTION_VALUES = OBJECTIONS.map((o) => o.value);

// Why an inquiry or one of its stage entries was voided. Voiding is the only
// correction there is (nothing is edited or deleted), and a code keeps personal
// text out of a record that is never removed.
const VOID_REASONS = [
  { value: 'entered_in_error', label: 'Entered in error' },
  { value: 'duplicate', label: 'Duplicate' },
  { value: 'wrong_stage', label: 'Wrong stage' },
  { value: 'wrong_date', label: 'Wrong date' },
];
const VOID_REASON_VALUES = VOID_REASONS.map((r) => r.value);

// Where a stage event came from. 'backfill' is reserved for rows a migration
// wrote about the past; nothing in this product writes one today.
const EVENT_SOURCES = ['staff', 'system', 'backfill'];

// How far back a staff member may date a stage ("I met them on Tuesday"). Beyond
// this the timestamp is a recollection, not a record, and a time-to-reservation
// figure built on it would be fiction.
const MAX_BACKDATE_DAYS = 30;

const MAX_LABEL_LENGTH = 40;

// ── NDPR: prospects ─────────────────────────────────────────────────────────
// PLACEHOLDER, pending legal advice — the same standing as ERASURE_RETENTION_YEARS.
// An inquiry that was lost, or has had no activity for this many months, and whose
// person has no reservation at all, is put in front of the owner as an ordinary
// erasure request (src/services/inquiryService.js). Nothing is ever deleted by the
// job itself: the owner approves, previews and carries it out, like any other.
// 0 switches the review off. Set with PROSPECT_RETENTION_MONTHS (config/env.js).
const DEFAULT_PROSPECT_RETENTION_MONTHS = 24;
// At most this many review requests are filed per workspace per run, so switching
// the setting on cannot bury an owner's queue in one morning.
const RETENTION_REVIEW_BATCH = 25;

// What the staff form asks the person logging an inquiry to attest to. One
// sentence, shown beside the checkbox. The privacy notice itself is
// frontend/privacy.html, whose wording is not edited here.
const NOTICE_ATTESTATION = 'I have told this person how their details will be used and where to read the privacy notice.';

module.exports = {
  STAGES, STAGE_KEYS, RECORDED_STAGE_KEYS, OPTIONAL_STAGE_KEYS, EVENT_KEYS,
  SOURCES, SOURCE_VALUES, LOSS_REASONS, LOSS_REASON_VALUES, OBJECTIONS, OBJECTION_VALUES,
  VOID_REASONS, VOID_REASON_VALUES, EVENT_SOURCES, MAX_BACKDATE_DAYS, MAX_LABEL_LENGTH,
  DEFAULT_PROSPECT_RETENTION_MONTHS, RETENTION_REVIEW_BATCH, NOTICE_ATTESTATION,
};
