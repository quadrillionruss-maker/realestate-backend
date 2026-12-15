// funnelRules.js — how the sales funnel counts (Sales Velocity Intelligence).
//
// Pure. No database, no Express, nothing that reads the clock. The inquiry screen
// uses the initial-payment rule below today; the funnel figures (batch B) must be
// built from these same functions, so there is one definition of each.
//
// ── THE DEFINITIONS ────────────────────────────────────────────────────────
//   Duration start    the entered_at of the inquiry's FIRST LIVE (non-voided) stage
//                     event. Never re_inquiries.inquired_at.
//   Voided            a voided event counts for nothing; a voided inquiry is in no
//                     count at all.
//   Reached a stage   there is evidence for that stage OR for any later one.
//   Switched off      a stage a workspace switched off is left out, and the next
//                     stage's denominator is the previous ENABLED stage.
//   Implicit pass     an inquiry that reached Reservation with no live 'qualified'
//                     entry. Counted and shown, so the reader knows how much of the
//                     Qualified figure was inferred.
//   Unit of counting  the inquiry, not the person. Every figure says so.
//   Initial payment   the first moment the reservation's live payments add up to the
//                     workspace's minimum (default: any payment). The date is only
//                     given when every payment up to that moment was recorded about
//                     when it happened (the 36-hour rule paymentStressService uses):
//                     an imported or back-entered payment proves the stage was
//                     reached, not when.

const cfg = require('../config/salesFunnel');
const { toKobo } = require('../utils/money');
const { isPromptlyRecorded } = require('./paymentStressService');

const COUNTED_IN = 'inquiries';

// The one normalised form of a unit type ("  Terrace   DUPLEX " → "terrace duplex").
// migrations/116 applies the same rule to rows logged before it.
const normaliseUnitType = (text) => String(text ?? '').replace(/\s+/g, ' ').trim().toLowerCase();

// ── Stage events ───────────────────────────────────────────────────────────
const liveEvents = (events) => (events || []).filter((e) => e && !e.voided_at);

function earliest(events) {
  let best = null;
  for (const e of events) {
    const t = Date.parse(e.entered_at);
    if (!Number.isNaN(t) && (best === null || t < best)) best = t;
  }
  return best === null ? null : new Date(best).toISOString();
}

const firstEnteredAt = (events) => earliest(liveEvents(events));
const stageEnteredAt = (events, stageKey) => earliest(liveEvents(events).filter((e) => e.stage_key === stageKey));

// null when it cannot be said: no live event, no reservation date, or a reservation
// dated before the inquiry's first entry (an inquiry written down after the fact).
function timeToReservationMs(events, reservedAt) {
  const start = firstEnteredAt(events);
  const end = Date.parse(reservedAt);
  if (!start || Number.isNaN(end)) return null;
  const ms = end - Date.parse(start);
  return ms >= 0 ? ms : null;
}

// ── Initial payment ────────────────────────────────────────────────────────

// setting: { type: 'none'|'amount'|'percent', value }. Returns the minimum in kobo,
// 0 for "any payment", or null when a percentage cannot be worked out because the
// unit has no price.
function minimumInitialKobo(setting, listPrice) {
  if (!setting || setting.type === 'none' || !setting.type) return 0;
  if (setting.type === 'amount') return toKobo(setting.value);
  const price = Number(listPrice);
  if (!(price > 0)) return null;
  // Integer arithmetic: a percentage has two decimals, so it is a count of basis points.
  const basisPoints = BigInt(Math.round(Number(setting.value) * 100));
  return Number((BigInt(toKobo(price)) * basisPoints + 9999n) / 10000n);
}

// payments: one reservation's. Voided ones and reallocation rows (credit moved
// between installments, not new money) are ignored here, whatever the caller sends.
function initialPayment(payments, minimumKobo) {
  const none = { reached: false, at: null };
  if (minimumKobo === null || minimumKobo === undefined) return none;
  const counted = (payments || [])
    .filter((p) => p && !p.voided_at && !p.reallocated_from_payment_id && toKobo(p.amount) > 0)
    .sort((a, b) => Date.parse(a.paid_at) - Date.parse(b.paid_at));
  let total = 0;
  let prompt = true;
  for (const p of counted) {
    total += toKobo(p.amount);
    prompt = prompt && isPromptlyRecorded(p);
    if (total >= Math.max(minimumKobo, 1)) return { reached: true, at: prompt ? p.paid_at : null };
  }
  return none;
}

// ── Stages reached and the funnel counts ───────────────────────────────────

// An inquiry with its live stage events and linked reservations → the set of stage
// keys there is direct evidence for. A cancelled reservation and a rental are not a
// sale (inquiryService.positionOf says the same).
function evidenceFor(inquiry) {
  const keys = new Set(liveEvents(inquiry.events).map((e) => e.stage_key).filter((k) => k !== 'lost'));
  const live = (inquiry.reservations || []).filter((r) => r.status !== 'cancelled' && r.property_type !== 'rental');
  if (live.length) keys.add('reservation');
  if (live.some((r) => r.initial_payment_reached)) keys.add('initial_payment');
  if (live.some((r) => r.status === 'completed')) keys.add('completed');
  return keys;
}

// Evidence for a later stage counts for every earlier one. Returns the ENABLED stage
// keys reached. Every inquiry reached 'inquiry': that is what it is.
function reachedStages(evidence, stages) {
  const order = cfg.STAGE_KEYS;
  const furthest = Math.max(0, ...order.map((k, i) => (evidence.has(k) ? i : -1)));
  return stages.filter((s) => s.enabled && order.indexOf(s.key) <= furthest).map((s) => s.key);
}

// Counts per stage. No rates: batch B decides when there is enough to show one.
// stages: inquiryService.resolveStageConfig().
function buildFunnel(inquiries, stages) {
  const enabled = stages.filter((s) => s.enabled);
  const counted = (inquiries || []).filter((i) => i && !i.voided_at);
  const counts = new Map(enabled.map((s) => [s.key, 0]));
  let implicit = 0;
  for (const inquiry of counted) {
    const reached = reachedStages(evidenceFor(inquiry), stages);
    for (const key of reached) counts.set(key, counts.get(key) + 1);
    if (reached.includes('reservation') && !stageEnteredAt(inquiry.events, 'qualified')) implicit += 1;
  }
  return {
    counted_in: COUNTED_IN,
    stages: enabled.map((s, i) => ({
      key: s.key,
      label: s.label,
      count: counts.get(s.key),
      // The denominator of this stage's conversion: the previous enabled stage.
      previous_key: i ? enabled[i - 1].key : null,
      previous_count: i ? counts.get(enabled[i - 1].key) : null,
    })),
    implicit_qualified_passes: enabled.some((s) => s.key === 'qualified') ? implicit : null,
  };
}

module.exports = {
  COUNTED_IN, normaliseUnitType, liveEvents, firstEnteredAt, stageEnteredAt, timeToReservationMs,
  minimumInitialKobo, initialPayment, evidenceFor, reachedStages, buildFunnel,
};
