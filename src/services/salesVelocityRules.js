// salesVelocityRules.js — every Sales Velocity figure, as pure functions (batch B).
//
// No database, no Express, nothing that reads the clock: `now` is always passed in. How
// an inquiry counts is funnelRules.js (reached-or-beyond, live events, the initial
// payment) — this file adds the figures on top and never restates those rules.
//
// ── WHAT THE FIGURES COUNT ─────────────────────────────────────────────────
//   Cohort        inquiries whose FIRST LIVE stage entry falls in the period (Lagos days).
//                 Voided inquiries, and inquiries of a deleted buyer, are not in it.
//                 Anonymised inquiries (after an erasure) are.
//   Reservations  only those LINKED to a cohort inquiry. Rentals are left out. A
//                 reservation brought in by an import (or made before 113, 'unknown') is
//                 left out of every conversion and time figure, and counted so.
//   Cancelled     never a reservation reached, never a completed sale.
//   Unit          the inquiry, not the person.
//
// Every figure carries `drill`, a key into `model.sets`, which holds the ids behind it —
// so a number on screen can always be opened to the records it counts.

const cfg = require('../config/salesVelocity');
const funnelCfg = require('../config/salesFunnel');
const rules = require('./funnelRules');
const { toKobo, toNaira } = require('../utils/money');
const { lagosDateOf, lagosDayStartInstant, addDays, isBareDate } = require('../utils/lagosTime');

const DAY_MS = 86_400_000;
const WILSON_Z = 1.96;

// ═══ Periods (Africa/Lagos calendar days) ═════════════════════════════════

const daysInclusive = (from, to) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS) + 1;

// { from, to } as bare Lagos days, or { error }. Default: the last 90 days up to today.
function resolvePeriod({ from, to } = {}, now) {
  const today = lagosDateOf(now);
  const end = to === undefined || to === null || to === '' ? today : String(to);
  if (!isBareDate(end)) return { error: '"to" must be a date as YYYY-MM-DD.' };
  const start = from === undefined || from === null || from === '' ? addDays(end, -(cfg.DEFAULT_PERIOD_DAYS - 1)) : String(from);
  if (!isBareDate(start)) return { error: '"from" must be a date as YYYY-MM-DD.' };
  if (start > end) return { error: '"from" must not be after "to".' };
  if (end > today) return { error: '"to" cannot be in the future.' };
  if (daysInclusive(start, end) > cfg.MAX_PERIOD_DAYS) return { error: 'The period can be at most three years.' };
  return { from: start, to: end };
}

const previousPeriod = ({ from, to }) => {
  const length = daysInclusive(from, to);
  return { from: addDays(from, -length), to: addDays(from, -1) };
};

const nextMonthStart = (monthStart) => {
  const [y, m] = monthStart.split('-').map(Number);
  return new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 10);
};
// The calendar months (first day) from the one containing `from` to the one containing `to`.
function monthsBetween(from, to) {
  const out = [];
  for (let m = `${from.slice(0, 7)}-01`; m <= to; m = nextMonthStart(m)) out.push(m);
  return out;
}
// The last `count` cohort months ending with the one containing `today`, oldest first.
function recentMonths(today, count) {
  const out = [];
  let m = `${today.slice(0, 7)}-01`;
  for (let i = 0; i < count; i += 1) {
    out.unshift(m);
    m = `${addDays(m, -1).slice(0, 7)}-01`;
  }
  return out;
}

// ═══ Evidence ═════════════════════════════════════════════════════════════

// The Wilson score interval: honest about small samples, never below 0 or above 1.
function wilson(numerator, denominator, z = WILSON_Z) {
  if (!(denominator > 0)) return null;
  const p = numerator / denominator;
  const z2 = z * z;
  const centre = p + z2 / (2 * denominator);
  const margin = z * Math.sqrt((p * (1 - p)) / denominator + z2 / (4 * denominator * denominator));
  const scale = 1 + z2 / denominator;
  return { low: Math.max(0, (centre - margin) / scale), high: Math.min(1, (centre + margin) / scale) };
}

function reliability(n, minimum = cfg.MIN_COHORT) {
  if (!(n >= minimum)) return 'insufficient';
  if (n >= cfg.RELIABILITY.high) return 'high';
  if (n >= cfg.RELIABILITY.medium) return 'medium';
  return 'low';
}

// A conversion. Below the minimum evidence there is no rate and no interval — only the
// two counts and the sentence saying why.
function proportion(numerator, denominator, { minimum = cfg.MIN_COHORT, message = cfg.MESSAGES.conversion } = {}) {
  const sufficient = denominator >= minimum && denominator > 0;
  return {
    numerator,
    denominator,
    rate: sufficient ? numerator / denominator : null,
    interval: sufficient ? wilson(numerator, denominator) : null,
    reliability: sufficient ? reliability(denominator, minimum) : 'insufficient',
    message: sufficient ? null : message,
  };
}

const overlaps = (a, b) => Boolean(a && b && a.low <= b.high && b.low <= a.high);

const mean = (list) => (list.length ? list.reduce((s, x) => s + x, 0) / list.length : null);
function median(list) {
  if (!list.length) return null;
  const sorted = [...list].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}
const round1 = (n) => (n === null || n === undefined ? null : Math.round(n * 10) / 10);
const percent = (rate) => (rate === null || rate === undefined ? null : Math.round(rate * 1000) / 10);

// Days from inquiry to reservation over a list of durations in ms.
function timeSummary(durationsMs, minimum) {
  const sufficient = durationsMs.length >= minimum;
  return {
    count: durationsMs.length,
    average_days: sufficient ? round1(mean(durationsMs) / DAY_MS) : null,
    median_days: sufficient ? round1(median(durationsMs) / DAY_MS) : null,
    reliability: sufficient ? reliability(durationsMs.length, minimum) : 'insufficient',
    message: sufficient ? null : cfg.MESSAGES.time,
  };
}

// ═══ Price bands: tertiles of the workspace's own unit prices ═════════════
// The boundaries are the prices at the first and second third, in kobo. A value AT a
// boundary belongs to the band below. null when there are not enough distinct values.
function tertiles(values) {
  const sorted = values.map((v) => toKobo(v)).filter((v) => v > 0).sort((a, b) => a - b);
  if (sorted.length < 3) return null;
  const low = sorted[Math.ceil(sorted.length / 3) - 1];
  const mid = sorted[Math.ceil((2 * sorted.length) / 3) - 1];
  if (sorted[0] === sorted[sorted.length - 1]) return null;
  return { low_max: low, mid_max: mid };
}
function bandOf(value, bands) {
  const kobo = value === null || value === undefined || value === '' ? 0 : toKobo(value);
  if (!bands || !(kobo > 0)) return null;
  if (kobo <= bands.low_max) return 'low';
  if (kobo <= bands.mid_max) return 'mid';
  return 'high';
}

// ═══ Preparing the records ════════════════════════════════════════════════

// A reservation with whether, and when, its live payments reached the minimum.
function decorateReservation(reservation, minimum) {
  const paid = rules.initialPayment(reservation.payments, rules.minimumInitialKobo(minimum, reservation.unit?.list_price));
  return { ...reservation, initial_payment_reached: paid.reached, initial_payment_at: paid.at };
}

const isRental = (r) => r.property_type === 'rental';
const isExcludedOrigin = (r) => r.created_via !== 'app';   // 'import' and 'unknown'

// Every inquiry that counts, with its eligible reservations and derived facts.
function prepare(data) {
  const reservations = (data.reservations || []).map((r) => decorateReservation(r, data.minimum));
  const eligible = reservations.filter((r) => !isRental(r) && !isExcludedOrigin(r));
  const byInquiry = new Map();
  for (const r of eligible) {
    if (!r.inquiry_id) continue;
    if (!byInquiry.has(r.inquiry_id)) byInquiry.set(r.inquiry_id, []);
    byInquiry.get(r.inquiry_id).push(r);
  }
  const inquiries = [];
  let deletedBuyer = 0;
  for (const row of data.inquiries || []) {
    if (row.voided_at) continue;
    if (row.buyer_deleted) { deletedBuyer += 1; continue; }
    const first = rules.firstEnteredAt(row.events);
    if (!first) continue;
    const linked = byInquiry.get(row.id) || [];
    const live = linked.filter((r) => r.status !== 'cancelled')
      .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
    inquiries.push({
      ...row,
      reservations: linked,
      live_reservations: live,
      start: first,
      start_date: lagosDateOf(first),
    });
  }
  return { inquiries, reservations, eligible, deleted_buyer_inquiries: deletedBuyer };
}

const inPeriod = (date, period) => date !== null && date >= period.from && date <= period.to;
const cohortOf = (inquiries, period) => inquiries.filter((i) => inPeriod(i.start_date, period));
const isMature = (inquiry, now) => Date.parse(inquiry.start) <= now.getTime() - cfg.MATURITY_DAYS * DAY_MS;

const reachedKeys = (inquiry, stages) => rules.reachedStages(rules.evidenceFor(inquiry), stages);

// The stage a conversion to 'reservation' is divided by: Qualified, or — switched off —
// the Inquiry count.
const qualifiedKey = (stages) => (stages.find((s) => s.key === 'qualified')?.enabled ? 'qualified' : 'inquiry');

// inquiry → reservation over a set of inquiries (the headline conversion, and every split of it).
function reservationConversion(inquiries, stages, options) {
  const base = qualifiedKey(stages);
  let denominator = 0;
  let numerator = 0;
  const ids = [];
  const reservedIds = [];
  for (const inquiry of inquiries) {
    const reached = reachedKeys(inquiry, stages);
    if (!reached.includes(base)) continue;
    denominator += 1;
    ids.push(inquiry.id);
    if (reached.includes('reservation')) { numerator += 1; reservedIds.push(inquiry.id); }
  }
  return { ...proportion(numerator, denominator, options), ids, reservedIds };
}

// ═══ The funnel ═══════════════════════════════════════════════════════════

// buildFunnel's counts turned into stage-to-stage conversions and drop-off.
function conversionsOf(funnelStages, options) {
  return funnelStages.filter((s) => s.previous_key).map((s) => ({
    from_key: s.previous_key,
    to_key: s.key,
    from_label: funnelStages.find((x) => x.key === s.previous_key).label,
    to_label: s.label,
    dropped: s.previous_count - s.count,
    ...proportion(s.count, s.previous_count, options),
  }));
}

// The weakest stage-to-stage conversion among those with enough evidence. Completed sale
// is left out: an off-plan sale completes when its plan does, years later, so it would
// always be "weakest" and would say nothing. At least two conversions must be comparable.
function findBottleneck(funnelStages) {
  const candidates = conversionsOf(funnelStages)
    .filter((c) => c.to_key !== 'completed' && c.rate !== null)
    .sort((a, b) => a.rate - b.rate);
  if (candidates.length < 2) return { found: false, message: cfg.MESSAGES.bottleneck, candidates: candidates.length };
  const [weakest, next] = candidates;
  if (weakest.rate >= 1) return { found: false, message: 'Every stage with enough records converted completely in this period.', candidates: candidates.length };
  return {
    found: true,
    ...weakest,
    clearly_weakest: !overlaps(weakest.interval, next.interval),
    next_weakest: { from_key: next.from_key, to_key: next.to_key, from_label: next.from_label, to_label: next.to_label, rate: next.rate },
  };
}

// Each inquiry measured for exactly MATURITY_DAYS from its first entry, so two periods
// are compared at the same age. Only inquiries at least that old are in it. Completed is
// left out (it has no dated evidence for older records).
function windowFunnel(cohort, stages, now) {
  const window = cfg.MATURITY_DAYS * DAY_MS;
  const mature = cohort.filter((i) => isMature(i, now));
  const limited = mature.map((i) => {
    const cutoff = Date.parse(i.start) + window;
    const within = (at) => at !== null && at !== undefined && Date.parse(at) <= cutoff;
    return {
      ...i,
      events: (i.events || []).filter((e) => within(e.entered_at)),
      reservations: (i.reservations || []).filter((r) => within(r.created_at)).map((r) => ({
        ...r,
        status: r.status === 'completed' ? 'confirmed' : r.status,
        initial_payment_reached: r.initial_payment_reached && within(r.initial_payment_at),
      })),
    };
  });
  const funnel = rules.buildFunnel(limited, stages.map((s) => (s.key === 'completed' ? { ...s, enabled: false } : s)));
  return { inquiries: mature.length, not_yet_mature: cohort.length - mature.length, stages: funnel.stages, conversions: conversionsOf(funnel.stages) };
}

// ═══ Inventory: replayed from the unit status history ═════════════════════

const eventOrder = (a, b) => (Date.parse(a.changed_at) - Date.parse(b.changed_at)) || (Number(a.seq) - Number(b.seq));

function unitHistories(unitEvents) {
  const map = new Map();
  let from = null;
  for (const e of [...(unitEvents || [])].sort(eventOrder)) {
    if (!map.has(e.unit_id)) map.set(e.unit_id, []);
    map.get(e.unit_id).push(e);
    const t = Date.parse(e.changed_at);
    if (from === null || t < from) from = t;
  }
  return { byUnit: map, from };
}

// The unit's state just before-or-at an instant; null when its history had not begun.
function stateAt(history, instant) {
  let state = null;
  for (const e of history || []) {
    if (Date.parse(e.changed_at) > instant) break;
    state = state || { status: null, deleted: false };
    if (e.change_kind === 'deleted') state.deleted = true;
    else if (e.change_kind === 'restored') state.deleted = false;
    state.status = e.to_status;
  }
  return state;
}

// Absorption over [start, end). Inventory = units AVAILABLE at the start. "Sold" = of
// those, units marked Sold inside the window and still sold at its end (a cancelled sale
// is not a sale). "Initial payment" = of those, units whose live reservation reached its
// initial payment inside the window (the practical sale).
function absorptionWindow({ units, histories, reservations }, startMs, endMs) {
  if (histories.from === null || startMs < histories.from) {
    return { available_history: false, message: cfg.MESSAGES.absorption, eligible: null, sold: null, practical: null, rate: null, practical_rate: null, reliability: 'insufficient' };
  }
  const eligible = units.filter((u) => {
    const s = stateAt(histories.byUnit.get(u.id), startMs);
    return s && !s.deleted && s.status === 'available';
  });
  const eligibleIds = new Set(eligible.map((u) => u.id));
  const sold = eligible.filter((u) => {
    const history = histories.byUnit.get(u.id);
    const flipped = history.some((e) => e.change_kind === 'status' && e.to_status === 'sold' && e.from_status && e.from_status !== 'sold'
      && Date.parse(e.changed_at) > startMs && Date.parse(e.changed_at) <= endMs);
    return flipped && stateAt(history, endMs).status === 'sold';
  });
  const practicalIds = [...new Set(reservations
    .filter((r) => r.status !== 'cancelled' && r.initial_payment_at && eligibleIds.has(r.unit?.id)
      && Date.parse(r.initial_payment_at) >= startMs && Date.parse(r.initial_payment_at) < endMs)
    .map((r) => r.unit.id))];
  const enough = eligible.length >= cfg.MIN_INVENTORY;
  const soldOtherwise = units.filter((u) => !eligibleIds.has(u.id) && (histories.byUnit.get(u.id) || []).some((e) => (
    e.change_kind === 'status' && e.to_status === 'sold' && e.from_status && e.from_status !== 'sold'
    && Date.parse(e.changed_at) > startMs && Date.parse(e.changed_at) <= endMs))).length;
  return {
    available_history: true,
    eligible: eligible.length,
    sold: sold.length,
    practical: practicalIds.length,
    sold_not_available_at_start: soldOtherwise,
    rate: enough ? sold.length / eligible.length : null,
    practical_rate: enough ? practicalIds.length / eligible.length : null,
    reliability: enough ? reliability(eligible.length, cfg.MIN_INVENTORY) : 'insufficient',
    message: enough ? null : cfg.MESSAGES.absorption_small,
    eligible_ids: eligible.map((u) => u.id),
    sold_ids: sold.map((u) => u.id),
    practical_ids: practicalIds,
  };
}

// Since when a unit that is available now has been available, or null when the record
// cannot say (its history begins with the backfill row: we only saw it was available).
function availableSince(history) {
  let since = null;
  let available = false;
  let deleted = false;
  let status = null;
  for (const e of history || []) {
    if (e.change_kind === 'deleted') deleted = true;
    else if (e.change_kind === 'restored') deleted = false;
    status = e.to_status;
    const now = !deleted && status === 'available';
    if (now && !available) since = e.source === 'backfill' ? null : Date.parse(e.changed_at);
    if (!now) since = null;
    available = now;
  }
  return available ? since : null;
}

function ageSummary(rows) {
  const known = rows.filter((r) => r.days !== null);
  const sufficient = known.length >= cfg.MIN_AGEING_UNITS;
  return {
    available: rows.length,
    known: known.length,
    unknown: rows.length - known.length,
    median_days: sufficient ? round1(median(known.map((r) => r.days))) : null,
    oldest_days: known.length ? Math.max(...known.map((r) => r.days)) : null,
    reliability: sufficient ? reliability(known.length, cfg.MIN_AGEING_UNITS) : 'insufficient',
    message: sufficient ? null : cfg.MESSAGES.ageing,
  };
}

// ═══ Follow-up (approximate) ══════════════════════════════════════════════
// Activities are logged against a buyer, not an inquiry, so this can only say whether
// SOMETHING was logged about the person in the days after a date.
function activityDates(activities) {
  const map = new Map();
  for (const a of activities || []) {
    if (!map.has(a.customer_id)) map.set(a.customer_id, []);
    map.get(a.customer_id).push(lagosDateOf(a.created_at));
  }
  return map;
}
function followUp(inquiries, dateOfInquiry, byCustomer, today) {
  let eligible = 0;
  let followed = 0;
  for (const inquiry of inquiries) {
    const date = dateOfInquiry(inquiry);
    if (!date || !inquiry.customer_id || addDays(date, cfg.FOLLOW_UP_DAYS) > today) continue;
    eligible += 1;
    const until = addDays(date, cfg.FOLLOW_UP_DAYS);
    if ((byCustomer.get(inquiry.customer_id) || []).some((d) => d >= date && d <= until)) followed += 1;
  }
  return { ...proportion(followed, eligible, { message: 'Not enough inquiries to say how consistently they are followed up.' }), within_days: cfg.FOLLOW_UP_DAYS, approximate: true };
}

// ═══ Labels ═══════════════════════════════════════════════════════════════

const sourceLabel = (value) => funnelCfg.SOURCES.find((s) => s.value === value)?.label || 'Not recorded';
const codeLabel = (list, value) => list.find((s) => s.value === value)?.label || 'Not recorded';
const titleCase = (text) => String(text).replace(/\b\w/g, (c) => c.toUpperCase());
const typeKey = (text) => (text ? rules.normaliseUnitType(text) : '') || '';
const typeLabel = (key) => (key ? titleCase(key) : 'Not recorded');

function groupBy(list, keyOf) {
  const map = new Map();
  for (const item of list) {
    const key = keyOf(item);
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(item);
  }
  return map;
}

// ═══ The model ════════════════════════════════════════════════════════════
// data: { now, stages, minimum, inquiries, reservations, units, unitEvents, activities,
//         projects, reps } — already narrowed to what the caller may see.
function buildModel(data, period) {
  const now = data.now;
  const today = lagosDateOf(now);
  const stages = data.stages;
  const sets = {};
  const drill = (key, { inquiries, reservations, units }) => {
    sets[key] = { ...(inquiries ? { inquiries } : {}), ...(reservations ? { reservations } : {}), ...(units ? { units } : {}) };
    return key;
  };
  const strip = (conversion, key) => {
    const { ids, reservedIds, ...rest } = conversion;
    return { ...rest, drill: drill(key, { inquiries: ids }), drill_converted: drill(`${key}:converted`, { inquiries: reservedIds }) };
  };

  const prepared = prepare(data);
  const cohort = cohortOf(prepared.inquiries, period);
  const cohortIds = new Set(cohort.map((i) => i.id));
  const mature = cohort.filter((i) => isMature(i, now));
  const units = data.units || [];
  const unitById = new Map(units.map((u) => [u.id, u]));
  const projectName = new Map((data.projects || []).map((p) => [p.id, p.name]));
  const priceBands = tertiles(units.map((u) => u.list_price));
  const activity = activityDates(data.activities);

  // ── Funnel ────────────────────────────────────────────────────────────
  const funnel = rules.buildFunnel(cohort, stages);
  const reachedByStage = new Map(funnel.stages.map((s) => [s.key, []]));
  for (const inquiry of cohort) for (const key of reachedKeys(inquiry, stages)) reachedByStage.get(key)?.push(inquiry.id);
  const funnelStages = funnel.stages.map((s) => ({ ...s, drill: drill(`stage:${s.key}`, { inquiries: reachedByStage.get(s.key) }) }));
  const conversions = conversionsOf(funnel.stages).map((c) => ({ ...c, drill: `stage:${c.from_key}`, drill_converted: `stage:${c.to_key}` }));

  // ── A. Inquiry to reservation ─────────────────────────────────────────
  const headline = strip(reservationConversion(cohort, stages), 'conversion');

  // ── B. Reservation to payment (per reservation, not per inquiry) ──────
  const eligible = prepared.eligible.filter((r) => r.inquiry_id && cohortIds.has(r.inquiry_id));
  const outcomeOf = (r) => (r.status === 'cancelled' ? 'cancelled' : (r.initial_payment_reached || r.status === 'completed' ? 'paid' : 'pending'));
  const paymentBlock = (list, key) => {
    const split = groupBy(list, outcomeOf);
    const ids = (name) => (split.get(name) || []).map((r) => r.id);
    return {
      eligible: list.length,
      paid: ids('paid').length,
      cancelled: ids('cancelled').length,
      pending: ids('pending').length,
      ...proportion(ids('paid').length, list.length, { message: cfg.MESSAGES.reservation_payment }),
      drill: drill(`${key}:eligible`, { reservations: list.map((r) => r.id) }),
      drill_paid: drill(`${key}:paid`, { reservations: ids('paid') }),
      drill_cancelled: drill(`${key}:cancelled`, { reservations: ids('cancelled') }),
      drill_pending: drill(`${key}:pending`, { reservations: ids('pending') }),
    };
  };
  const reservationToPayment = {
    ...paymentBlock(eligible, 'r2p'),
    expiry_tracked: false,
    by_sale_type: ['off_plan', 'outright'].map((type) => ({
      key: type,
      label: type === 'off_plan' ? 'Off-plan' : 'Outright',
      ...paymentBlock(eligible.filter((r) => r.property_type === type), `r2p:${type}`),
    })),
  };

  // ── Completed sales and paid reservations, per inquiry ─────────────────
  const countOf = (key) => funnelStages.find((s) => s.key === key)?.count ?? 0;

  // ── C. Time to reservation ────────────────────────────────────────────
  const timed = [];
  const undatable = [];
  for (const inquiry of cohort) {
    const first = inquiry.live_reservations[0];
    if (!first) continue;
    const ms = rules.timeToReservationMs(inquiry.events, first.created_at);
    if (ms === null) undatable.push(inquiry.id);
    else timed.push({ inquiry, reservation: first, unit: unitById.get(first.unit?.id) || first.unit || {}, ms });
  }
  const timeSplit = (name, keyOf, labelOf) => [...groupBy(timed, keyOf)].map(([key, list]) => ({
    key: key ?? '',
    label: labelOf(key),
    ...timeSummary(list.map((t) => t.ms), cfg.MIN_TIMED_SPLIT),
    drill: drill(`time:${name}:${key ?? ''}`, { inquiries: list.map((t) => t.inquiry.id) }),
  })).sort((a, b) => String(a.label).localeCompare(String(b.label)));
  const timeToReservation = {
    ...timeSummary(timed.map((t) => t.ms), cfg.MIN_TIMED),
    drill: drill('time', { inquiries: timed.map((t) => t.inquiry.id) }),
    undatable: undatable.length,
    by_source: timeSplit('source', (t) => t.inquiry.source, (k) => sourceLabel(k)),
    by_project: timeSplit('project', (t) => t.unit.project_id || null, (k) => projectName.get(k) || 'Not recorded'),
    by_property_type: timeSplit('type', (t) => typeKey(t.unit.unit_type), typeLabel),
    by_price_band: timeSplit('band', (t) => bandOf(t.unit.list_price, priceBands), (k) => cfg.PRICE_BANDS.find((b) => b.key === k)?.label || 'No price'),
    by_agent: timeSplit('agent', (t) => t.inquiry.assigned_rep_id || null, (k) => k || 'Unassigned'),
  };

  // ── D. Absorption ─────────────────────────────────────────────────────
  const histories = unitHistories(data.unitEvents);
  // Inventory is the workspace's even when the funnel is narrowed to one person's book.
  const stockReservations = data.inventory_reservations
    ? prepare({ ...data, inquiries: [], reservations: data.inventory_reservations }).eligible
    : prepared.eligible;
  const inventory = { units, histories, reservations: stockReservations };
  const windowFor = (fromDate, toExclusiveDate) => absorptionWindow(inventory,
    Date.parse(lagosDayStartInstant(fromDate)),
    Math.min(Date.parse(lagosDayStartInstant(toExclusiveDate)), now.getTime()));
  const publish = (w, key) => {
    const { eligible_ids: e, sold_ids: s, practical_ids: p, ...rest } = w;
    if (!w.available_history) return rest;
    return { ...rest, drill: drill(`${key}:eligible`, { units: e }), drill_sold: drill(`${key}:sold`, { units: s }), drill_practical: drill(`${key}:practical`, { units: p }) };
  };
  const absorption = {
    history_from: histories.from === null ? null : lagosDateOf(histories.from),
    period: publish(windowFor(period.from, addDays(period.to, 1)), 'absorption'),
    months: monthsBetween(period.from, period.to).slice(-12).map((month) => ({
      month,
      partial: nextMonthStart(month) > today,
      ...publish(windowFor(month, nextMonthStart(month)), `absorption:${month}`),
    })),
  };

  // ── E. Ageing (what is available now) ─────────────────────────────────
  const sizeBands = tertiles(units.map((u) => u.size_sqm));
  const aged = units.filter((u) => u.status === 'available').map((u) => {
    const since = availableSince(histories.byUnit.get(u.id));
    return { unit: u, days: since === null ? null : Math.max(0, Math.floor((now.getTime() - since) / DAY_MS)) };
  });
  const ageBlock = (rows, key) => ({ ...ageSummary(rows), drill: drill(key, { units: rows.map((r) => r.unit.id) }) });
  const ageGroups = (name, keyOf, labelOf) => [...groupBy(aged, (r) => keyOf(r.unit))].map(([key, rows]) => ({
    key: key ?? '', label: labelOf(key), ...ageBlock(rows, `ageing:${name}:${key ?? ''}`),
  })).sort((a, b) => (b.median_days ?? -1) - (a.median_days ?? -1) || String(a.label).localeCompare(String(b.label)));
  const ageing = {
    ...ageBlock(aged, 'ageing'),
    buckets: cfg.AGE_BUCKETS.map((bucket, i) => {
      const min = i ? cfg.AGE_BUCKETS[i - 1].max : -1;
      const rows = aged.filter((r) => r.days !== null && r.days > min && r.days <= bucket.max);
      return { key: bucket.key, label: bucket.label, units: rows.length, drill: drill(`ageing:bucket:${bucket.key}`, { units: rows.map((r) => r.unit.id) }) };
    }),
    by_project: ageGroups('project', (u) => u.project_id, (k) => projectName.get(k) || 'Not recorded'),
    by_property_type: ageGroups('type', (u) => typeKey(u.unit_type), typeLabel),
    by_bedrooms: ageGroups('bedrooms', (u) => u.bedrooms ?? null, (k) => (k === null ? 'Not recorded' : `${k} bedroom${k === 1 ? '' : 's'}`)),
    by_price_band: ageGroups('band', (u) => bandOf(u.list_price, priceBands), (k) => cfg.PRICE_BANDS.find((b) => b.key === k)?.label || 'No price'),
    by_size_band: ageGroups('size', (u) => bandOf(u.size_sqm, sizeBands), (k) => (k ? { low: 'Smaller third', mid: 'Middle third', high: 'Larger third' }[k] : 'No size')),
  };

  // ── G. Property type: what was asked for, and what was reserved ────────
  const reservedInCohort = cohort.flatMap((i) => i.live_reservations);
  const interest = (name, keyOf, labelOf, reservedKeyOf) => {
    const asked = groupBy(cohort, keyOf);
    const reserved = groupBy(reservedInCohort, (r) => reservedKeyOf(unitById.get(r.unit?.id) || r.unit || {}));
    const keys = new Set([...asked.keys(), ...reserved.keys()]);
    return [...keys].map((key) => ({
      key: key ?? '',
      label: labelOf(key),
      inquiries: (asked.get(key) || []).length,
      drill_inquiries: drill(`${name}:${key ?? ''}:inquiries`, { inquiries: (asked.get(key) || []).map((i) => i.id) }),
      conversion: strip(reservationConversion(asked.get(key) || [], stages), `${name}:${key ?? ''}`),
      reservations: (reserved.get(key) || []).length,
      drill_reservations: drill(`${name}:${key ?? ''}:reservations`, { reservations: (reserved.get(key) || []).map((r) => r.id) }),
    })).sort((a, b) => String(a.label).localeCompare(String(b.label)));
  };
  const propertyTypes = {
    by_unit_type: interest('unit_type',
      (i) => (i.interest_unit_type_key ? typeKey(i.interest_unit_type_key) : ''),
      (k) => (k === 'other' ? 'Other' : typeLabel(k)),
      (u) => typeKey(u.unit_type)),
    by_bedrooms: interest('bedrooms',
      (i) => i.interest_bedrooms ?? null,
      (k) => (k === null ? 'Not recorded' : `${k} bedroom${k === 1 ? '' : 's'}`),
      (u) => u.bedrooms ?? null),
  };

  // ── H. Price bands ────────────────────────────────────────────────────
  const budgeted = cohort.filter((i) => i.budget !== null && i.budget !== undefined && Number(i.budget) > 0);
  const coverage = cohort.length ? budgeted.length / cohort.length : 0;
  const bandsConvert = budgeted.length >= cfg.MIN_COHORT && coverage >= cfg.MIN_BUDGET_COVERAGE;
  const priceBandView = {
    available: priceBands !== null,
    message: priceBands === null ? 'Not enough differently priced units to form price bands.' : null,
    thresholds: priceBands ? { low_max: toNaira(priceBands.low_max), mid_max: toNaira(priceBands.mid_max) } : null,
    budget_coverage: { with_budget: budgeted.length, inquiries: cohort.length, share: cohort.length ? coverage : null, minimum_with_budget: cfg.MIN_COHORT, minimum_share: cfg.MIN_BUDGET_COVERAGE },
    conversion_shown: bandsConvert,
    conversion_message: bandsConvert ? null : cfg.MESSAGES.price_bands,
    bands: priceBands ? cfg.PRICE_BANDS.map((band) => {
      const inBand = units.filter((u) => bandOf(u.list_price, priceBands) === band.key);
      const reserved = reservedInCohort.filter((r) => bandOf((unitById.get(r.unit?.id) || r.unit || {}).list_price, priceBands) === band.key);
      const asked = budgeted.filter((i) => bandOf(i.budget, priceBands) === band.key);
      return {
        key: band.key,
        label: band.label,
        units: inBand.length,
        drill_units: drill(`band:${band.key}:units`, { units: inBand.map((u) => u.id) }),
        available: inBand.filter((u) => u.status === 'available').length,
        drill_available: drill(`band:${band.key}:available`, { units: inBand.filter((u) => u.status === 'available').map((u) => u.id) }),
        reservations: reserved.length,
        drill_reservations: drill(`band:${band.key}:reservations`, { reservations: reserved.map((r) => r.id) }),
        inquiries_with_budget: asked.length,
        drill_inquiries: drill(`band:${band.key}:inquiries`, { inquiries: asked.map((i) => i.id) }),
        conversion: bandsConvert ? strip(reservationConversion(asked, stages), `band:${band.key}`) : null,
      };
    }) : [],
  };

  // ── Projects (spec 3.7) ───────────────────────────────────────────────
  const projectRows = [...projectName.keys()].map((id) => {
    const asked = cohort.filter((i) => i.project_id === id);
    const projectUnits = units.filter((u) => u.project_id === id);
    const w = absorptionWindow({ units: projectUnits, histories, reservations: stockReservations },
      Date.parse(lagosDayStartInstant(period.from)), Math.min(Date.parse(lagosDayStartInstant(addDays(period.to, 1))), now.getTime()));
    return {
      project_id: id,
      name: projectName.get(id),
      inquiries: asked.length,
      drill_inquiries: drill(`project:${id}:inquiries`, { inquiries: asked.map((i) => i.id) }),
      conversion: strip(reservationConversion(asked, stages), `project:${id}`),
      absorption: publish(w, `project:${id}:absorption`),
      units: projectUnits.length,
      available: projectUnits.filter((u) => u.status === 'available').length,
      sold: projectUnits.filter((u) => u.status === 'sold').length,
    };
  }).sort((a, b) => b.inquiries - a.inquiries || String(a.name).localeCompare(String(b.name)));
  classifyProjects(projectRows);

  // ── F. Agents ─────────────────────────────────────────────────────────
  const agents = agentView({ cohort, mature, stages, activity, today, drill, strip, projectName, data });

  // ── Bottleneck (on inquiries old enough to have moved) ─────────────────
  const matureFunnel = rules.buildFunnel(mature, stages);
  const bottleneck = findBottleneck(matureFunnel.stages);
  if (bottleneck.found) {
    Object.assign(bottleneck, bottleneckEvidence({ bottleneck, mature, stages, activity, today, drill, projectName }));
  }
  bottleneck.basis = { inquiries: mature.length, at_least_days_old: cfg.MATURITY_DAYS };

  // ── Attribution and exclusions ────────────────────────────────────────
  const madeInPeriod = prepared.reservations.filter((r) => !isRental(r) && inPeriod(lagosDateOf(r.created_at), period));
  const appMade = madeInPeriod.filter((r) => !isExcludedOrigin(r));
  const attribution = {
    attributed: appMade.filter((r) => r.inquiry_id).length,
    unattributed: appMade.filter((r) => !r.inquiry_id).length,
    imported_or_unknown_excluded: madeInPeriod.filter(isExcludedOrigin).length,
    drill_attributed: drill('attribution:attributed', { reservations: appMade.filter((r) => r.inquiry_id).map((r) => r.id) }),
    drill_unattributed: drill('attribution:unattributed', { reservations: appMade.filter((r) => !r.inquiry_id).map((r) => r.id) }),
    drill_excluded: drill('attribution:excluded', { reservations: madeInPeriod.filter(isExcludedOrigin).map((r) => r.id) }),
    deleted_buyer_inquiries_excluded: prepared.deleted_buyer_inquiries,
  };

  // ── The same age for both sides of a comparison ────────────────────────
  const earlier = previousPeriod(period);
  const comparison = {
    window_days: cfg.MATURITY_DAYS,
    current: { ...period, ...windowFunnel(cohort, stages, now) },
    previous: { ...earlier, ...windowFunnel(cohortOf(prepared.inquiries, earlier), stages, now) },
  };

  const model = {
    period: { ...period, days: daysInclusive(period.from, period.to) },
    today,
    counted_in: funnel.counted_in,
    overview: {
      inquiries: { value: countOf('inquiry'), drill: 'stage:inquiry' },
      qualified: stages.find((s) => s.key === 'qualified')?.enabled ? { value: countOf('qualified'), drill: 'stage:qualified' } : null,
      reservations: { value: countOf('reservation'), drill: 'stage:reservation' },
      paid_reservations: { value: countOf('initial_payment'), drill: 'stage:initial_payment' },
      completed_sales: { value: countOf('completed'), drill: 'stage:completed' },
      inquiry_to_reservation: headline,
      reservation_to_payment: reservationToPayment,
      time_to_reservation: { count: timeToReservation.count, average_days: timeToReservation.average_days, median_days: timeToReservation.median_days, reliability: timeToReservation.reliability, message: timeToReservation.message, drill: 'time' },
    },
    funnel: { stages: funnelStages, conversions, implicit_qualified_passes: funnel.implicit_qualified_passes },
    bottleneck,
    comparison,
    time_to_reservation: timeToReservation,
    inventory: {
      units: units.length,
      available: { value: units.filter((u) => u.status === 'available').length, drill: drill('units:available', { units: units.filter((u) => u.status === 'available').map((u) => u.id) }) },
      sold: { value: units.filter((u) => u.status === 'sold').length, drill: drill('units:sold', { units: units.filter((u) => u.status === 'sold').map((u) => u.id) }) },
      absorption,
      ageing,
    },
    property_types: propertyTypes,
    price_bands: priceBandView,
    projects: projectRows,
    agents,
    attribution,
  };
  model.explanations = explain(model);
  return { model, sets };
}

// ═══ Projects ═════════════════════════════════════════════════════════════
// A project is classified only against enough evidence: at least MIN_PROJECTS projects
// with a sufficient conversion, and a difference from the OTHERS that the intervals
// support. Anything else is left unclassified.
function classifyProjects(rows) {
  const judged = rows.filter((r) => r.conversion.rate !== null);
  const volumes = judged.map((r) => r.inquiries);
  const middle = median(volumes);
  for (const row of rows) {
    row.classification = null;
    if (row.conversion.rate === null || judged.length < cfg.MIN_PROJECTS) {
      row.classification_message = 'Not enough evidence to classify this project.';
      continue;
    }
    const others = judged.filter((r) => r !== row);
    const numerator = others.reduce((s, r) => s + r.conversion.numerator, 0);
    const denominator = others.reduce((s, r) => s + r.conversion.denominator, 0);
    const rest = numerator / denominator;
    const higher = row.conversion.interval.low > rest;
    const lower = row.conversion.interval.high < rest;
    const busy = row.inquiries >= middle;
    if (busy && higher) row.classification = 'strong';
    else if (busy && lower) row.classification = 'conversion_bottleneck';
    else if (!busy && higher) row.classification = 'demand_generation';
    row.compared_with_rate = rest;
    row.classification_message = row.classification ? null : 'No clear difference from the other projects.';
  }
  return rows;
}
const CLASSIFICATION_LABELS = {
  strong: 'Strong demand and conversion',
  conversion_bottleneck: 'Potential conversion bottleneck',
  demand_generation: 'Possible demand-generation problem',
};

// ═══ Agents ═══════════════════════════════════════════════════════════════
// Attribution is to the rep the inquiry is assigned to NOW. Lead mix is always shown
// beside the numbers, so a rep handed better leads is not read as a better rep.
function agentView({ cohort, mature, stages, activity, today, drill, strip, projectName, data }) {
  const byRep = groupBy(cohort, (i) => i.assigned_rep_id || null);
  const names = new Map((data.reps || []).map((r) => [r.id, r.name]));
  const matureByRep = groupBy(mature, (i) => i.assigned_rep_id || null);

  const rows = [...byRep].map(([repId, list]) => {
    const key = `agent:${repId || 'none'}`;
    const counts = { qualified: [], inspection: [], reservation: [], initial_payment: [], completed: [] };
    for (const inquiry of list) {
      // Reached-or-beyond, even for a stage the workspace has switched off.
      const evidence = rules.evidenceFor(inquiry);
      const reached = rules.reachedStages(evidence, funnelCfg.STAGES.map((s) => ({ key: s.key, enabled: true })));
      for (const stage of Object.keys(counts)) if (reached.includes(stage)) counts[stage].push(inquiry.id);
    }
    const times = list.map((i) => (i.live_reservations[0] ? rules.timeToReservationMs(i.events, i.live_reservations[0].created_at) : null)).filter((t) => t !== null);
    const mine = matureByRep.get(repId) || [];
    const reservedMature = mine.filter((i) => reachedKeys(i, stages).includes('reservation'));
    const matureConversion = proportion(reservedMature.length, mine.length, { minimum: cfg.MIN_AGENT_INQUIRIES, message: cfg.MESSAGES.agents });
    const sources = [...groupBy(list, (i) => i.source)].map(([source, l]) => ({ label: sourceLabel(source), count: l.length })).sort((a, b) => b.count - a.count);
    const projects = [...groupBy(list, (i) => i.project_id || null)].map(([id, l]) => ({ label: id ? projectName.get(id) || 'Not recorded' : 'Not decided', count: l.length })).sort((a, b) => b.count - a.count);
    const stageCell = (stage) => ({ value: counts[stage].length, drill: drill(`${key}:${stage}`, { inquiries: counts[stage] }) });
    return {
      rep_id: repId,
      name: repId ? names.get(repId) || 'Sales rep' : 'Unassigned',
      assigned: { value: list.length, drill: drill(`${key}:assigned`, { inquiries: list.map((i) => i.id) }) },
      qualified: stageCell('qualified'),
      inspections: stageCell('inspection'),
      reservations: stageCell('reservation'),
      paid_reservations: stageCell('initial_payment'),
      completed: stageCell('completed'),
      conversion: strip(reservationConversion(list, stages), key),
      mature_conversion: { ...matureConversion, drill: drill(`${key}:mature`, { inquiries: mine.map((i) => i.id) }) },
      time: timeSummary(times, cfg.MIN_TIMED_SPLIT),
      follow_up: followUp(list, (i) => i.start_date, activity, today),
      lead_mix: {
        sources,
        projects,
        with_budget: list.filter((i) => Number(i.budget) > 0).length,
        inquiries: list.length,
      },
      rank: null,
    };
  });

  const rankable = rows.filter((r) => r.rep_id && r.mature_conversion.rate !== null);
  const canRank = rankable.length >= cfg.MIN_AGENTS;
  let clear = false;
  if (canRank) {
    rankable.sort((a, b) => b.mature_conversion.rate - a.mature_conversion.rate);
    rankable.forEach((r, i) => { r.rank = i + 1; });
    clear = !overlaps(rankable[0].mature_conversion.interval, rankable[rankable.length - 1].mature_conversion.interval);
  }
  rows.sort((a, b) => (a.rank ?? 1e9) - (b.rank ?? 1e9) || (a.rep_id ? 0 : 1) - (b.rep_id ? 0 : 1) || a.name.localeCompare(b.name));
  return {
    attribution: 'as currently assigned',
    ranked: canRank,
    clear_differences: clear,
    message: canRank ? (clear ? null : 'The differences between these agents are within what chance could produce.') : cfg.MESSAGES.agents,
    rows,
  };
}

// ═══ Bottleneck evidence: only what the records say ═══════════════════════

function bottleneckEvidence({ bottleneck, mature, stages, activity, today, drill, projectName }) {
  const { from_key: fromKey, to_key: toKey } = bottleneck;
  const reachedFrom = mature.filter((i) => reachedKeys(i, stages).includes(fromKey));
  const advanced = reachedFrom.filter((i) => reachedKeys(i, stages).includes(toKey));
  const advancedIds = new Set(advanced.map((i) => i.id));
  const stalled = reachedFrom.filter((i) => !advancedIds.has(i.id));
  const lost = stalled.filter((i) => rules.liveEvents(i.events).some((e) => e.stage_key === 'lost'));

  const codes = (list, pick, labels) => {
    const counts = new Map();
    for (const inquiry of list) {
      for (const code of new Set(rules.liveEvents(inquiry.events).map(pick).filter(Boolean))) {
        counts.set(code, (counts.get(code) || 0) + 1);
      }
    }
    return [...counts].map(([code, count]) => ({ code, label: codeLabel(labels, code), count })).sort((a, b) => b.count - a.count);
  };

  // Dates of the two ends, where the record has them.
  const stageDate = (inquiry, key) => {
    if (key === 'inquiry') return inquiry.start;
    if (key === 'qualified' || key === 'inspection') return rules.stageEnteredAt(inquiry.events, key);
    if (key === 'reservation') return inquiry.live_reservations[0]?.created_at || null;
    return inquiry.live_reservations.map((r) => r.initial_payment_at).filter(Boolean).sort()[0] || null;
  };
  const gaps = advanced.map((i) => {
    const a = stageDate(i, fromKey);
    const b = stageDate(i, toKey);
    return a && b ? (Date.parse(b) - Date.parse(a)) / DAY_MS : null;
  }).filter((d) => d !== null && d >= 0);

  const byProject = [...groupBy(reachedFrom.filter((i) => i.project_id), (i) => i.project_id)]
    .map(([id, list]) => ({ label: projectName.get(id) || 'Not recorded', ...proportion(list.filter((i) => advancedIds.has(i.id)).length, list.length) }))
    .filter((r) => r.rate !== null);
  const byAgent = [...groupBy(reachedFrom.filter((i) => i.assigned_rep_id), (i) => i.assigned_rep_id)]
    .map(([id, list]) => ({ rep_id: id, ...proportion(list.filter((i) => advancedIds.has(i.id)).length, list.length, { minimum: cfg.MIN_AGENT_INQUIRIES }) }))
    .filter((r) => r.rate !== null);

  return {
    drill: drill('bottleneck:from', { inquiries: reachedFrom.map((i) => i.id) }),
    drill_stalled: drill('bottleneck:stalled', { inquiries: stalled.map((i) => i.id) }),
    evidence: {
      stalled: stalled.length,
      marked_lost: lost.length,
      still_open: stalled.length - lost.length,
      loss_reasons: codes(stalled, (e) => (e.stage_key === 'lost' ? e.loss_reason : null), funnelCfg.LOSS_REASONS),
      objections: codes(stalled, (e) => e.objection, funnelCfg.OBJECTIONS),
      median_days_between: gaps.length >= cfg.MIN_TIMED_SPLIT ? round1(median(gaps)) : null,
      follow_up: followUp(stalled, (i) => lagosDateOf(stageDate(i, fromKey)), activity, today),
      by_project: byProject.length >= cfg.MIN_PROJECTS ? byProject : [],
      by_agent: byAgent.length >= cfg.MIN_PROJECTS ? byAgent : [],
    },
  };
}

// ═══ Explanations: what, on what evidence, over when, how sure, what to do ═

const asPercent = (rate) => `${percent(rate)}%`;
// "01 Oct 2026", as the rest of the product writes a day. The input is already a Lagos calendar day.
const readableDay = (iso) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' });
// A new workspace has one of everything: "1 inquiry", not "1 inquiries".
const counted = (n, one, many) => `${n} ${n === 1 ? one : many}`;

function explain(model) {
  const period = `${readableDay(model.period.from)} to ${readableDay(model.period.to)}`;
  const out = {};
  const headline = model.overview.inquiry_to_reservation;
  out.inquiry_to_reservation = {
    detected: headline.rate === null ? headline.message : `${asPercent(headline.rate)} of qualified inquiries reached a reservation.`,
    evidence: `${headline.numerator} of ${headline.denominator} inquiries made in the period, counting only reservations linked to them.`,
    period,
    reliability: headline.reliability,
    action: headline.rate === null ? 'Keep logging inquiries and link each reservation to its inquiry.' : 'Compare it with the previous period and see where the funnel loses most.',
  };
  const r2p = model.overview.reservation_to_payment;
  out.reservation_to_payment = {
    detected: r2p.rate === null ? r2p.message : `${asPercent(r2p.rate)} of reservations reached their initial payment.`,
    evidence: `${r2p.paid} paid, ${r2p.cancelled} cancelled, ${r2p.pending} still pending, of ${r2p.eligible}. Reservation expiry is not tracked.`,
    period,
    reliability: r2p.reliability,
    action: r2p.pending ? 'Follow up the reservations that are still pending.' : 'Nothing is waiting on a first payment.',
  };
  const time = model.time_to_reservation;
  out.time_to_reservation = {
    detected: time.average_days === null ? time.message : `An inquiry that converts takes ${time.average_days} days on average to reserve.`,
    evidence: `${time.count} converted inquiries, measured from their first recorded stage${time.undatable ? `; ${time.undatable} could not be dated` : ''}.`,
    period,
    reliability: time.reliability,
    action: time.average_days === null ? 'No action until there are more reservations.' : 'Look at the slowest sources and projects first.',
  };
  const b = model.bottleneck;
  out.bottleneck = {
    detected: b.found
      ? `Potential bottleneck: only ${asPercent(b.rate)} of inquiries at ${b.from_label} reached ${b.to_label}. It is the weakest conversion stage${b.clearly_weakest ? '' : `, though not clearly weaker than ${b.next_weakest.from_label} to ${b.next_weakest.to_label}`}.`
      : b.message,
    evidence: b.found
      ? `${b.numerator} of ${b.denominator} inquiries at least ${cfg.MATURITY_DAYS} days old. This shows where inquiries stop, not why.`
      : `${b.basis.inquiries} inquiries at least ${cfg.MATURITY_DAYS} days old.`,
    period,
    reliability: b.found ? b.reliability : 'insufficient',
    action: b.found ? `Investigate the ${b.from_label.toLowerCase()} to ${b.to_label.toLowerCase()} step: objections, follow-up and pricing.` : 'No action until there is more evidence.',
  };
  const abs = model.inventory.absorption.period;
  out.absorption = {
    detected: abs.rate === null ? abs.message : `${asPercent(abs.practical_rate)} of the units available at the start received an initial payment. Marked sold (completed by staff): ${asPercent(abs.rate)}.`,
    evidence: abs.available_history ? `${abs.practical} with an initial payment and ${abs.sold} marked sold, of ${abs.eligible} available at the start.` : `Unit status history begins ${model.inventory.absorption.history_from || 'when units are recorded'}.`,
    period,
    reliability: abs.reliability,
    action: abs.rate === null ? 'Choose a period that starts after the history begins.' : 'Compare projects to find the slow ones.',
  };
  const age = model.inventory.ageing;
  out.ageing = {
    detected: age.median_days === null ? age.message : `The median available unit has been available for ${age.median_days} days.`,
    evidence: `${age.available} available units; ${age.known} with a known start date, ${age.unknown} without.`,
    period: `as at ${readableDay(model.today)}`,
    reliability: age.reliability,
    action: 'Age alone does not show weak demand; check inquiries and price before acting.',
  };
  const cover = model.price_bands.budget_coverage;
  out.price_bands = {
    detected: model.price_bands.conversion_shown ? 'Conversion by price band is based on the budget each inquiry gave.' : model.price_bands.conversion_message,
    evidence: `${cover.with_budget} of ${cover.inquiries} inquiries carry a budget (${cover.share === null ? '—' : asPercent(cover.share)}). Conversion is shown when at least ${cfg.MIN_COHORT} do and they are at least ${asPercent(cfg.MIN_BUDGET_COVERAGE)} of inquiries. Bands are thirds of your own unit prices.`,
    period,
    reliability: model.price_bands.conversion_shown ? reliability(cover.with_budget) : 'insufficient',
    action: model.price_bands.conversion_shown ? 'A lower conversion in a band does not by itself show it is overpriced.' : 'Ask for a budget when logging inquiries.',
  };
  out.agents = {
    detected: model.agents.ranked ? (model.agents.message || 'Agents differ in how often their inquiries reserve.') : model.agents.message,
    evidence: `Inquiries at least ${cfg.MATURITY_DAYS} days old, attributed to the rep they are assigned to now.`,
    period,
    reliability: model.agents.ranked ? (model.agents.clear_differences ? 'medium' : 'low') : 'insufficient',
    action: 'Read the lead mix before comparing people.',
  };
  return out;
}

// ═══ Recommendations: "investigate X", with the evidence ══════════════════

// From a whole-workspace model. No name of anyone appears: an agent is not named, and a
// project is identified by id and named when shown.
function recommendationsFrom(model) {
  const out = [];
  const add = (recKey, recType, subject, evidence, level) => out.push({ rec_key: recKey, rec_type: recType, subject, evidence, reliability: level });

  const b = model.bottleneck;
  if (b.found) {
    add(`bottleneck:${b.from_key}>${b.to_key}`, 'bottleneck', { from: b.from_label, to: b.to_label },
      { numerator: b.numerator, denominator: b.denominator, rate: b.rate, stalled: b.evidence.stalled, marked_lost: b.evidence.marked_lost, objections: b.evidence.objections.slice(0, 3) }, b.reliability);
    const fu = b.evidence.follow_up;
    if (fu.rate !== null && fu.rate < 0.5) {
      add(`follow_up:${b.from_key}`, 'follow_up', { from: b.from_label },
        { numerator: fu.numerator, denominator: fu.denominator, rate: fu.rate, within_days: fu.within_days, approximate: true }, fu.reliability);
    }
  }
  const r2p = model.overview.reservation_to_payment;
  if (r2p.rate !== null && r2p.interval.high < 0.5) {
    add('reservation_payment', 'reservation_payment', {},
      { numerator: r2p.paid, denominator: r2p.eligible, rate: r2p.rate, pending: r2p.pending, cancelled: r2p.cancelled }, r2p.reliability);
  }
  if (model.agents.ranked && model.agents.clear_differences) {
    const ranked = model.agents.rows.filter((r) => r.rank !== null);
    const top = ranked[0].mature_conversion;
    const bottom = ranked[ranked.length - 1].mature_conversion;
    add('agents:differences', 'agent_differences', {},
      { agents: ranked.length, highest_rate: top.rate, lowest_rate: bottom.rate, highest_of: top.denominator, lowest_of: bottom.denominator }, 'medium');
  }
  if (model.price_bands.conversion_shown) {
    const overall = model.overview.inquiry_to_reservation.rate;
    for (const band of model.price_bands.bands) {
      const c = band.conversion;
      if (c && c.rate !== null && overall !== null && c.interval.high < overall) {
        add(`price_band:${band.key}`, 'price_band', { band: band.label },
          { numerator: c.numerator, denominator: c.denominator, rate: c.rate, overall_rate: overall, available_units: band.available }, c.reliability);
      }
    }
  }
  for (const group of model.inventory.ageing.by_property_type) {
    if (group.median_days !== null && group.median_days >= cfg.SLOW_MOVING_DAYS && group.key) {
      add(`ageing:${group.key}`, 'ageing', { unit_type: group.label },
        { median_days: group.median_days, available: group.available, known: group.known }, group.reliability);
    }
  }
  for (const project of model.projects) {
    if (project.classification === 'conversion_bottleneck' || project.classification === 'demand_generation') {
      add(`project:${project.project_id}:${project.classification}`, project.classification === 'conversion_bottleneck' ? 'project_conversion' : 'project_demand',
        { project_id: project.project_id },
        { numerator: project.conversion.numerator, denominator: project.conversion.denominator, rate: project.conversion.rate, others_rate: project.compared_with_rate, inquiries: project.inquiries }, project.conversion.reliability);
    }
  }
  return out;
}

// The words for a stored recommendation. Built when shown, from the codes and numbers.
function describeRecommendation(row, { projectNames = new Map() } = {}) {
  const e = row.evidence || {};
  const s = row.subject || {};
  const pct = (r) => (r === null || r === undefined ? '—' : asPercent(r));
  const project = () => projectNames.get(s.project_id) || 'a project';
  switch (row.rec_type) {
    case 'bottleneck':
      return {
        title: `Investigate the low ${String(s.from).toLowerCase()}-to-${String(s.to).toLowerCase()} conversion.`,
        detail: `Potential bottleneck: ${e.numerator} of ${e.denominator} reached ${s.to} (${pct(e.rate)}). ${e.stalled} stopped there, ${e.marked_lost} of them marked lost.`,
      };
    case 'follow_up':
      return {
        title: `Examine follow-up after ${String(s.from).toLowerCase()}.`,
        detail: `An activity was logged within ${e.within_days} days for ${e.numerator} of ${e.denominator} inquiries that stopped there (${pct(e.rate)}, approximate).`,
      };
    case 'reservation_payment':
      return {
        title: 'Investigate reservations that have not made an initial payment.',
        detail: `${e.numerator} of ${e.denominator} reservations reached it (${pct(e.rate)}); ${e.pending} are pending and ${e.cancelled} cancelled.`,
      };
    case 'agent_differences':
      return {
        title: 'Investigate differences in conversion across agents.',
        detail: `Across ${e.agents} agents it runs from ${pct(e.lowest_rate)} to ${pct(e.highest_rate)}. Read each agent's lead mix before drawing a conclusion.`,
      };
    case 'price_band':
      return {
        title: `Review the performance of ${String(s.band).toLowerCase()} priced inventory.`,
        detail: `${e.numerator} of ${e.denominator} inquiries with a budget in that band reserved (${pct(e.rate)}, against ${pct(e.overall_rate)} overall). This does not by itself show it is overpriced.`,
      };
    case 'ageing':
      return {
        title: `Review slow-moving inventory: ${s.unit_type}.`,
        detail: `The median available unit of this type has been available ${e.median_days} days (${e.known} of ${e.available} with a known start).`,
      };
    case 'project_conversion':
      return {
        title: `Investigate conversion on ${project()}.`,
        detail: `Many inquiries, ${pct(e.rate)} reservation conversion against ${pct(e.others_rate)} on the other projects.`,
      };
    case 'project_demand':
      return {
        title: `Look at demand generation for ${project()}.`,
        detail: `It converts well (${pct(e.rate)} against ${pct(e.others_rate)}) but has few inquiries (${e.inquiries}).`,
      };
    default:
      return { title: 'Recommendation', detail: '' };
  }
}

// ═══ Snapshots: aggregates only ═══════════════════════════════════════════
// Built field by field: nothing reaches a stored row by being copied along, so no name,
// phone or email (and no inquiry or reservation id) can.

const counts = (p) => (p ? { numerator: p.numerator, denominator: p.denominator, rate: p.rate, reliability: p.reliability } : null);

function snapshotData(model) {
  return {
    v: cfg.MODEL_VERSION,
    counted_in: model.counted_in,
    funnel: model.funnel.stages.map((s) => ({ key: s.key, count: s.count })),
    implicit_qualified_passes: model.funnel.implicit_qualified_passes,
    inquiry_to_reservation: counts(model.overview.inquiry_to_reservation),
    reservation_to_payment: {
      ...counts(model.overview.reservation_to_payment),
      paid: model.overview.reservation_to_payment.paid,
      cancelled: model.overview.reservation_to_payment.cancelled,
      pending: model.overview.reservation_to_payment.pending,
    },
    time_to_reservation: { count: model.time_to_reservation.count, average_days: model.time_to_reservation.average_days },
    bottleneck: model.bottleneck.found ? {
      from: model.bottleneck.from_key,
      to: model.bottleneck.to_key,
      ...counts(model.bottleneck),
      stalled: model.bottleneck.evidence.stalled,
      marked_lost: model.bottleneck.evidence.marked_lost,
      objections: model.bottleneck.evidence.objections.map((o) => ({ code: o.code, count: o.count })),
      loss_reasons: model.bottleneck.evidence.loss_reasons.map((o) => ({ code: o.code, count: o.count })),
    } : null,
    inventory: {
      units: model.inventory.units,
      available: model.inventory.available.value,
      sold: model.inventory.sold.value,
      absorption: {
        eligible: model.inventory.absorption.period.eligible,
        sold: model.inventory.absorption.period.sold,
        practical: model.inventory.absorption.period.practical,
        rate: model.inventory.absorption.period.rate,
        practical_rate: model.inventory.absorption.period.practical_rate,
        reliability: model.inventory.absorption.period.reliability,
      },
      ageing: { available: model.inventory.ageing.available, known: model.inventory.ageing.known, median_days: model.inventory.ageing.median_days },
    },
    budget_coverage: model.price_bands.budget_coverage,
    price_bands: model.price_bands.bands.map((b) => ({ key: b.key, units: b.units, reservations: b.reservations, conversion: counts(b.conversion) })),
    projects: model.projects.map((p) => ({ project_id: p.project_id, inquiries: p.inquiries, conversion: counts(p.conversion), classification: p.classification })),
    // Absent from a model narrowed for a role that may not compare reps.
    agents: (model.agents?.rows || []).map((a) => ({ rep_id: a.rep_id, assigned: a.assigned.value, conversion: counts(a.conversion), mature: counts(a.mature_conversion), rank: a.rank })),
    attribution: {
      attributed: model.attribution.attributed,
      unattributed: model.attribution.unattributed,
      imported_or_unknown_excluded: model.attribution.imported_or_unknown_excluded,
    },
  };
}

// The stored funnel of one cohort month, measured at the same age as every other month.
function monthSnapshotData(prepared, stages, month, now) {
  const period = { from: month, to: addDays(nextMonthStart(month), -1) };
  const result = windowFunnel(cohortOf(prepared.inquiries, period), stages, now);
  return {
    v: cfg.MODEL_VERSION,
    window_days: cfg.MATURITY_DAYS,
    inquiries: result.inquiries,
    funnel: result.stages.map((s) => ({ key: s.key, count: s.count })),
  };
}
// The first day on which every inquiry of a month is at least MATURITY_DAYS old.
const monthMatureOn = (month) => addDays(nextMonthStart(month), cfg.MATURITY_DAYS);

// ═══ Narration ════════════════════════════════════════════════════════════

// The default text, complete by itself: what an AI narration would be a rewording of.
function ruleNarrative(data, period) {
  const lines = [];
  const pct = (r) => asPercent(r);
  const label = (key) => funnelCfg.STAGES.find((s) => s.key === key)?.label.toLowerCase() || key;
  const stage = (key) => data.funnel.find((s) => s.key === key)?.count ?? 0;
  lines.push(`Between ${readableDay(period.from)} and ${readableDay(period.to)}, ${counted(stage('inquiry'), 'inquiry was', 'inquiries were')} recorded: ${stage('reservation')} reached a reservation and ${stage('initial_payment')} made the initial payment.`);
  const c = data.inquiry_to_reservation;
  lines.push(c.rate === null ? cfg.MESSAGES.conversion : `${pct(c.rate)} of qualified inquiries reserved (${c.numerator} of ${c.denominator}, ${c.reliability} reliability).`);
  if (data.bottleneck) {
    lines.push(`The weakest step is ${label(data.bottleneck.from)} to ${label(data.bottleneck.to)} at ${pct(data.bottleneck.rate)}: a potential bottleneck, not an established cause.`);
  }
  const r = data.reservation_to_payment;
  if (r.rate !== null) lines.push(`${pct(r.rate)} of reservations reached their initial payment; ${r.pending} are still pending and ${r.cancelled} were cancelled.`);
  if (data.time_to_reservation.average_days !== null) lines.push(`Converting inquiries took ${data.time_to_reservation.average_days} days on average.`);
  const a = data.inventory.absorption;
  if (a.rate !== null && a.rate !== undefined) lines.push(`${a.practical} of ${a.eligible} units available at the start of the period received an initial payment (${pct(a.practical_rate)}); marked sold: ${a.sold} (${pct(a.rate)}).`);
  lines.push(`${data.inventory.available} of ${data.inventory.units} units are available now.`);
  return lines.join(' ');
}

// What may be sent to a model: numbers and fixed codes. Nothing typed by anyone — no
// name, project name, unit type, stage label or id — and no group smaller than the
// minimum evidence.
function narrationPayload(data, period) {
  const big = (p) => (p && p.denominator >= cfg.MIN_COHORT ? { numerator: p.numerator, denominator: p.denominator, rate: p.rate, reliability: p.reliability } : null);
  const enough = (list) => (list || []).filter((x) => x.count >= cfg.MIN_COHORT).map((x) => ({ code: x.code, count: x.count }));
  const stageCount = (s) => ({ stage: funnelCfg.STAGE_KEYS.includes(s.key) ? s.key : null, count: s.count });
  return {
    period: { from: period.from, to: period.to },
    counted_in: 'inquiries',
    funnel: data.funnel.map(stageCount),
    inquiry_to_reservation: big(data.inquiry_to_reservation),
    reservation_to_payment: big(data.reservation_to_payment),
    time_to_reservation_days: data.time_to_reservation.count >= cfg.MIN_COHORT ? data.time_to_reservation.average_days : null,
    potential_bottleneck: data.bottleneck && data.bottleneck.denominator >= cfg.MIN_COHORT ? {
      from: data.bottleneck.from,
      to: data.bottleneck.to,
      rate: data.bottleneck.rate,
      objections: enough(data.bottleneck.objections),
      loss_reasons: enough(data.bottleneck.loss_reasons),
    } : null,
    inventory: {
      units: data.inventory.units,
      available: data.inventory.available,
      sold: data.inventory.sold,
      initial_payment_absorption_rate: data.inventory.absorption.eligible >= cfg.MIN_COHORT ? data.inventory.absorption.practical_rate : null,
      marked_sold_absorption_rate: data.inventory.absorption.eligible >= cfg.MIN_COHORT ? data.inventory.absorption.rate : null,
    },
    price_bands: data.price_bands.map((b) => ({ band: b.key, conversion: big(b.conversion) })).filter((b) => b.conversion),
    projects: data.projects.map((p) => big(p.conversion)).filter(Boolean)
      .map((conversion, i) => ({ project: `Project ${i + 1}`, conversion })),
  };
}

module.exports = {
  resolvePeriod, previousPeriod, monthsBetween, recentMonths, nextMonthStart, monthMatureOn,
  wilson, reliability, proportion, overlaps, median, mean, timeSummary,
  tertiles, bandOf, decorateReservation, prepare, cohortOf, isMature,
  reservationConversion, conversionsOf, findBottleneck, windowFunnel,
  unitHistories, stateAt, absorptionWindow, availableSince, followUp, activityDates,
  classifyProjects, CLASSIFICATION_LABELS, buildModel, recommendationsFrom, describeRecommendation,
  snapshotData, monthSnapshotData, ruleNarrative, narrationPayload,
};
