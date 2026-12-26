// paymentStressService.js — ONE category per buyer describing how payment
// behaviour has been going: Stable, Watch, Elevated, Critical, or Insufficient
// Data.
//
// It DESCRIBES, it does not predict. No model, no probability, no percentage, no
// "likely to default". Every threshold is in config/paymentStress.js, labelled
// untuned.
//
// ── ONE CATEGORY, NOT A FOURTH SCORE ───────────────────────────────────────
// credit_score (per buyer), default_risk_score (per reservation) and the
// behavioural fingerprint all still exist — the forecast, the collections
// ladders, financing eligibility, campaigns and the AI assistant read them. They
// are NOT inputs to this category's rules: default risk already contains payment
// trend, timing and promises, so using it here would count the same behaviour
// twice. The six signals below are computed from the raw history. The old
// numbers appear only as evidence lines under the category (see
// routes/customers.js), never as a separate rating beside it.
//
// ── THE SEVEN SIGNALS ──────────────────────────────────────────────────────
//   missed_installments installments past due that still owe money (a FACT)
//   delays              days-late rising across the last installments
//   partial_payments    installments paid in part or in pieces
//   consistency         on-time share, recent three against the three before
//   broken_promises     promises to pay that were broken, last 180 days
//   communication_gaps  logged contact attempts with no reply
//   restructuring       restructures and hardship requests, last 12 months
//
// ── MISSED INSTALLMENTS ARE FACTS, NOT TRENDS ──────────────────────────────
// The other six read a pattern and need history to see one. This one reads what is
// owed right now, through overdueService.summarizeOverdue — the same count and age
// the dashboard's Overdue figures use, with reallocated credit counted as paid.
// So: (1) a buyer with any missed installment can never read Stable; (2) such a
// buyer is never Insufficient Data — "not enough history to see a trend" must not
// hide a payment that was due and did not arrive; (3) it carries a category floor
// (config MISSED) because one signal's points alone cannot carry a buyer who has
// stopped paying; (4) "N days overdue" is shown beside every category, always from
// the same definition.
//
// ── WHAT COUNTS AS EVIDENCE ────────────────────────────────────────────────
// * "Past due" is overdueService.isPastDue and nothing else. This file has no
//   cutoff hour and compares no due date to "today" of its own: a second
//   definition of overdue is how a product ends up with two answers.
// * A payment's TIMING counts only if it was entered about when it happened
//   (MAX_RECORDING_LAG_HOURS). The history import writes paid_at = the due date,
//   which would read as perfectly on time; a clerk entering last month's transfer
//   today would read as late. Those installments still count as resolved, but
//   their timing is left out, and a buyer whose history is mostly such records
//   reads Insufficient Data rather than a number made of nothing.
// * After a restructure, the delay, partial and consistency signals read the
//   ACTIVE plan only (the abandoned plan's terms no longer apply). The
//   restructuring signal carries the previous 12 months.
// * A promise that is not yet due is "open" and never counted. A cancelled
//   promise was withdrawn, not broken.
// * Silence is not a finding: communication gaps read "unknown" when nobody
//   logged an attempt, so a team that does not log calls is not punished for it.
//
// Dates are Lagos days throughout (utils/lagosTime).
//
// Snapshots (migrations/106) are one row per buyer per Lagos day, only for buyers
// with an open balance, written by the 07:00 job. History starts at the first
// snapshot and is never backfilled.
//
// Instrumentation (tasks, ledger, outcomes) never throws: a failure there must
// not cost the snapshot, and the snapshot must not cost the morning job.

const { supabaseAdmin } = require('../middleware/orgContext');
const cfg = require('../config/paymentStress');
const {
  lagosToday, isPastDue, isLiveReceivable, summarizeOverdue, summarizeOverdueBy, overdueThroughDate,
} = require('./overdueService');
const { lagosDateOf, addDays, lagosDayStartInstant } = require('../utils/lagosTime');
const { toKobo } = require('../utils/money');
const decisionLedger = require('./decisionLedgerService');
const outcomes = require('./outcomeService');
const { auditSystem } = require('./auditService');
const { isInstallmentPlan } = require('./saleKind');
const { mapWithConcurrency } = require('../utils/concurrency');

const asArray = (value) => (Array.isArray(value) ? value : value ? [value] : []);
const daysBetweenDates = (laterDay, earlierDay) =>
  Math.round((Date.parse(`${laterDay}T00:00:00Z`) - Date.parse(`${earlierDay}T00:00:00Z`)) / 86_400_000);

const TASK_PREFIX = 'Review payment stress';
const SELECT_CHUNK = 150;
const PAGE = 1000;

// ═══════════════════════════════════════════════════════════════════════════
// PURE MODEL — no database, no clock of its own
// ═══════════════════════════════════════════════════════════════════════════

// Was this payment entered about when it happened?
function isPromptlyRecorded(payment) {
  if (!payment || !payment.paid_at || !payment.created_at) return false;
  const lagHours = (Date.parse(payment.created_at) - Date.parse(payment.paid_at)) / 3_600_000;
  if (Number.isNaN(lagHours)) return false;
  return lagHours <= cfg.MAX_RECORDING_LAG_HOURS; // a negative lag (future-dated) is not backdated
}

// One record per non-waived installment of the buyer's ACTIVE plans, in due order.
//   resolved   it has reached its due date (paid, or past due per overdueService)
//   timed      its timing can be trusted (see the header)
//   days_late  whole Lagos days after the due date it was settled, or has been late so far
//   partial    paid in part or in pieces
function evaluateInstallments(buyer, paymentsBySchedule, now, today) {
  const rows = [];
  for (const reservation of asArray(buyer.reservations)) {
    if (reservation.status === 'cancelled') continue;
    // An outright sale is a pay-by date, not an installment: no timing evidence either way (saleKind.js).
    if (!isInstallmentPlan(reservation)) continue;
    for (const plan of asArray(reservation.plans)) {
      if ((plan.status || 'active') !== 'active') continue;
      for (const row of asArray(plan.schedule)) {
        if (row.status === 'waived') continue;
        const dueKobo = toKobo(row.amount_due);
        const payments = (paymentsBySchedule.get(row.id) || [])
          .slice().sort((a, b) => String(a.paid_at).localeCompare(String(b.paid_at)));
        const allPrompt = payments.every(isPromptlyRecorded);
        const paidKobo = payments.reduce((sum, p) => sum + toKobo(p.amount), 0);

        if (row.status === 'paid') {
          let cumulative = 0;
          let settle = null;
          for (const p of payments) {
            cumulative += toKobo(p.amount);
            if (cumulative >= dueKobo) { settle = p; break; }
          }
          const timed = Boolean(settle) && allPrompt;
          const daysLate = timed ? Math.max(0, daysBetweenDates(lagosDateOf(settle.paid_at), String(row.due_date).slice(0, 10))) : null;
          rows.push({
            due_date: String(row.due_date).slice(0, 10), id: row.id, open: false, resolved: true, timed,
            days_late: daysLate, on_time: timed ? daysLate === 0 : null,
            partial: timed && payments.length >= 2 && toKobo(payments[0].amount) < dueKobo,
          });
        } else if (isPastDue(row.due_date, now)) {
          // Unpaid and past its due date: late so far, whatever the sweep has got to.
          rows.push({
            due_date: String(row.due_date).slice(0, 10), id: row.id, open: true, resolved: true, timed: true,
            days_late: Math.max(0, daysBetweenDates(today, String(row.due_date).slice(0, 10))), on_time: false,
            partial: allPrompt && paidKobo > 0 && paidKobo < dueKobo,
          });
        } else {
          rows.push({ due_date: String(row.due_date).slice(0, 10), id: row.id, open: true, resolved: false, timed: false });
        }
      }
    }
  }
  return rows.sort((a, b) => a.due_date.localeCompare(b.due_date) || String(a.id).localeCompare(String(b.id)));
}

function signalDelays(timedRows) {
  if (timedRows.length < cfg.MIN_TIMED_INSTALLMENTS) return { state: 'unknown' };
  const values = timedRows.slice(-cfg.DELAYS.window).map((r) => r.days_late);
  let run = 1;
  for (let i = values.length - 1; i > 0 && values[i - 1] < values[i]; i -= 1) run += 1;
  const latest = values[values.length - 1];
  let state = 'clear';
  if (run >= cfg.DELAYS.min_run && latest >= cfg.DELAYS.strong_latest_days) state = 'strong';
  else if (run >= cfg.DELAYS.min_run && latest >= cfg.DELAYS.present_latest_days) state = 'present';
  return { state, rising_run: run, latest_days_late: latest };
}

function signalPartial(timedRows) {
  if (timedRows.length < cfg.MIN_TIMED_INSTALLMENTS) return { state: 'unknown' };
  const window = timedRows.slice(-cfg.PARTIAL.window);
  const count = window.filter((r) => r.partial).length;
  const state = count >= cfg.PARTIAL.strong_count ? 'strong' : count >= cfg.PARTIAL.present_count ? 'present' : 'clear';
  return { state, partial_count: count, of_last: window.length };
}

function signalConsistency(timedRows) {
  if (timedRows.length < cfg.CONSISTENCY.min_timed) return { state: 'unknown' };
  const g = cfg.CONSISTENCY.group;
  const last = timedRows.slice(-g);
  const before = timedRows.slice(-2 * g, -g);
  const onTime = (rows) => rows.filter((r) => r.on_time).length;
  const drop = onTime(before) - onTime(last);
  const state = drop >= cfg.CONSISTENCY.strong_drop ? 'strong' : drop >= cfg.CONSISTENCY.present_drop ? 'present' : 'clear';
  return { state, on_time_last: onTime(last), on_time_before: onTime(before), group: g };
}

function signalPromises(promises, today) {
  const resolved = asArray(promises).filter((p) => p.status === 'kept' || p.status === 'broken');
  if (!resolved.length) return { state: 'unknown' };
  const floor = addDays(today, -cfg.PROMISES.window_days);
  const broken = resolved.filter((p) => p.status === 'broken'
    && (lagosDateOf(p.resolved_at) || String(p.promised_date || '').slice(0, 10)) >= floor).length;
  const state = broken >= cfg.PROMISES.strong_count ? 'strong' : broken >= cfg.PROMISES.present_count ? 'present' : 'clear';
  return { state, broken_count: broken, window_days: cfg.PROMISES.window_days };
}

function signalCommunication(activities, messages, today) {
  const dayOf = (row) => lagosDateOf(row.created_at) || '';
  const floor60 = addDays(today, -cfg.COMMUNICATION.strong_window_days);
  const floor30 = addDays(today, -cfg.COMMUNICATION.present_window_days);
  const logged = asArray(activities).filter((a) => a.outcome);
  const inbound = asArray(messages);
  const noAnswer = (floor) => logged.filter((a) => a.outcome === 'no_answer' && dayOf(a) >= floor).length;
  const responses = (floor) => logged.filter((a) => a.outcome !== 'no_answer' && dayOf(a) >= floor).length
    + inbound.filter((m) => dayOf(m) >= floor).length;
  const noAnswer60 = noAnswer(floor60);
  const responses60 = responses(floor60);
  if (noAnswer60 + responses60 === 0) return { state: 'unknown' };
  const noAnswer30 = noAnswer(floor30);
  let state = 'clear';
  if (noAnswer60 >= cfg.COMMUNICATION.strong_no_answers && responses60 === 0) state = 'strong';
  else if (noAnswer30 >= cfg.COMMUNICATION.present_no_answers && responses(floor30) === 0) state = 'present';
  return { state, no_answers_30: noAnswer30, no_answers_60: noAnswer60, replies_60: responses60 };
}

// Restructures are read from EVERY plan (a superseded plan is where the date lives);
// hardship requests of any outcome count — asking is the signal.
function signalRestructuring(buyer, hardship, today) {
  const floor = addDays(today, -cfg.RESTRUCTURING.window_days);
  let restructuredOn = null;
  let events = 0;
  for (const reservation of asArray(buyer.reservations)) {
    if (reservation.status === 'cancelled') continue;
    for (const plan of asArray(reservation.plans)) {
      const day = lagosDateOf(plan.restructured_at);
      if (day && day >= floor) {
        events += 1;
        if (!restructuredOn || day > restructuredOn) restructuredOn = day;
      }
    }
  }
  events += asArray(hardship).filter((h) => (lagosDateOf(h.created_at) || '') >= floor).length;
  const state = events >= cfg.RESTRUCTURING.strong_count ? 'strong' : events >= cfg.RESTRUCTURING.present_count ? 'present' : 'clear';
  return { signal: { state, events, window_days: cfg.RESTRUCTURING.window_days }, restructuredOn };
}

// The overdue summary for one buyer: every non-waived installment of their ACTIVE
// plans on live (not cancelled) reservations, against every LIVE payment — a
// reallocation row included, because it is credit that really was applied to that
// installment (the timing signals leave it out; this is about money owed).
function overdueSummaryFor(buyer, livePaymentsBySchedule, now) {
  const rows = [];
  const payments = [];
  for (const reservation of asArray(buyer.reservations)) {
    if (!isInstallmentPlan(reservation)) continue; // a cash buyer who has not paid yet is not in arrears
    for (const plan of asArray(reservation.plans)) {
      if (!isLiveReceivable(plan.status || 'active', reservation.status)) continue;
      for (const row of asArray(plan.schedule)) {
        rows.push(row);
        for (const p of asArray(livePaymentsBySchedule.get(row.id))) payments.push({ schedule_id: row.id, amount: p.amount });
      }
    }
  }
  return summarizeOverdue(rows, payments, { now });
}

function signalMissed(summary) {
  const count = summary.count;
  const oldest = summary.rows.reduce((max, r) => Math.max(max, r.age_days), 0);
  const m = cfg.MISSED;
  let state = 'clear';
  if (count >= m.strong_count || oldest > m.strong_days) state = 'strong';
  else if (count >= m.present_count) state = 'present';
  const floorElevated = count >= m.elevated_floor_count || (count > 0 && oldest >= m.elevated_floor_days);
  return { state, missed_count: count, oldest_days_overdue: oldest, floor: floorElevated ? 'elevated' : null };
}

function categoryFor(points) {
  if (points >= cfg.CATEGORY_MIN_POINTS.critical) return 'critical';
  if (points >= cfg.CATEGORY_MIN_POINTS.elevated) return 'elevated';
  if (points >= cfg.CATEGORY_MIN_POINTS.watch) return 'watch';
  return 'stable';
}

// Assess one buyer. Returns null when the buyer has no open balance (nothing to assess).
function assessBuyer(buyer, state, ctx) {
  const { now, today } = ctx;
  const rows = evaluateInstallments(buyer, state.paymentsBySchedule, now, today);
  if (!rows.some((r) => r.open)) return null;

  const resolved = rows.filter((r) => r.resolved);
  const timed = resolved.filter((r) => r.timed);
  const restructuring = signalRestructuring(buyer, state.hardshipByCustomer.get(buyer.id), today);

  const missed = signalMissed(overdueSummaryFor(buyer, state.livePaymentsBySchedule || state.paymentsBySchedule, now));

  const signals = {
    missed_installments: missed,
    delays: signalDelays(timed),
    partial_payments: signalPartial(timed),
    consistency: signalConsistency(timed),
    broken_promises: signalPromises(state.promisesByCustomer.get(buyer.id), today),
    communication_gaps: signalCommunication(state.activitiesByCustomer.get(buyer.id), state.messagesByCustomer.get(buyer.id), today),
    restructuring: restructuring.signal,
  };
  const raw = Object.values(signals).reduce((sum, s) => sum + (cfg.POINTS[s.state] || 0), 0);
  // The floor lifts the points to the category's own minimum, so points and category
  // never disagree anywhere they are read (sorting, the brief, the ledger).
  const points = missed.floor ? Math.max(raw, cfg.CATEGORY_MIN_POINTS[missed.floor]) : raw;
  // The six trend signals decide whether there is enough HISTORY. A missed
  // installment is not history, so it neither counts toward that floor nor is
  // blocked by it.
  const known = Object.entries(signals).filter(([name, s]) => name !== 'missed_installments' && s.state !== 'unknown').length;
  const sufficient = missed.state !== 'clear' || (timed.length >= cfg.MIN_TIMED_INSTALLMENTS && known >= cfg.MIN_KNOWN_SIGNALS);

  return {
    customer_id: buyer.id,
    reservation_id: asArray(buyer.reservations).find((r) => r.status !== 'cancelled' && asArray(r.plans)
      .some((p) => (p.status || 'active') === 'active' && asArray(p.schedule).some((s) => s.status === 'pending' || s.status === 'overdue')))?.id || null,
    category: sufficient ? categoryFor(points) : 'insufficient_data',
    points: sufficient ? points : null,
    // Counts and days only: no names, no naira.
    evidence: {
      v: cfg.MODEL_VERSION,
      timed_installments: timed.length,
      resolved_installments: resolved.length,
      untimed_installments: resolved.length - timed.length,
      known_signals: known,
      points: sufficient ? points : null,
      floor: missed.floor,
      signals,
      restructured_on: restructuring.restructuredOn,
    },
  };
}

// state → Map(customerId → assessment) for every buyer with an open balance.
function buildStressModel(state, { now = new Date() } = {}) {
  const today = lagosToday(now);
  const out = new Map();
  for (const buyer of state.buyers) {
    const assessment = assessBuyer(buyer, state, { now, today });
    if (assessment) out.set(buyer.id, assessment);
  }
  return out;
}

// Short counts-only phrases for the signals that fired, strongest first.
function describeEvidence(evidence) {
  const s = (evidence && evidence.signals) || {};
  const lines = [];
  const add = (sig, text) => { if (sig && (sig.state === 'present' || sig.state === 'strong')) lines.push({ strong: sig.state === 'strong', text }); };
  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  add(s.missed_installments, `${plural(s.missed_installments && s.missed_installments.missed_count, 'installment')} unpaid past due, the oldest ${s.missed_installments && s.missed_installments.oldest_days_overdue} ${s.missed_installments && s.missed_installments.oldest_days_overdue === 1 ? 'day' : 'days'} overdue`);
  add(s.delays, `paid later each time across the last ${s.delays && s.delays.rising_run} installments (latest ${s.delays && s.delays.latest_days_late} days late)`);
  add(s.broken_promises, `${plural(s.broken_promises && s.broken_promises.broken_count, 'promise')} to pay broken in the last ${s.broken_promises && s.broken_promises.window_days} days`);
  add(s.partial_payments, `${plural(s.partial_payments && s.partial_payments.partial_count, 'installment')} paid in part, of the last ${s.partial_payments && s.partial_payments.of_last}`);
  add(s.consistency, `on time ${s.consistency && s.consistency.on_time_last} of the last ${s.consistency && s.consistency.group}, against ${s.consistency && s.consistency.on_time_before} of the ${s.consistency && s.consistency.group} before`);
  add(s.communication_gaps, `${plural(s.communication_gaps && s.communication_gaps.no_answers_60, 'logged attempt')} to reach the buyer with no reply`);
  add(s.restructuring, `${plural(s.restructuring && s.restructuring.events, 'restructure or hardship request')} in the last 12 months`);
  return lines.sort((a, b) => Number(b.strong) - Number(a.strong)).map((l) => l.text);
}

// ═══════════════════════════════════════════════════════════════════════════
// GATHER — one pass over a workspace
// ═══════════════════════════════════════════════════════════════════════════

async function pagedSelect(build) {
  const rows = [];
  for (let offset = 0; ; offset += PAGE) {
    const { data, error } = await build().range(offset, offset + PAGE - 1);
    if (error) throw error;
    rows.push(...(data || []));
    if (!data || data.length < PAGE) break;
  }
  return rows;
}

const chunk = (list, size) => {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
};
const groupBy = (rows, key) => {
  const map = new Map();
  for (const row of rows) {
    const k = row[key];
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(row);
  }
  return map;
};

async function gatherStressState(orgId, now = new Date()) {
  const today = lagosToday(now);

  const reservations = await pagedSelect(() => supabaseAdmin
    .from('re_reservations')
    .select(`id, customer_id, status, property_type,
      re_customers(id, full_name, erasure_partial_at, anonymised_at),
      re_installment_plans(id, status, restructured_at,
        re_installment_schedule(id, due_date, amount_due, status))`)
    .eq('organization_id', orgId)
    .neq('status', 'cancelled')
    .order('id', { ascending: true }));

  const buyers = new Map();
  for (const r of reservations) {
    const customer = r.re_customers;
    if (!customer || customer.erasure_partial_at || customer.anonymised_at) continue; // erased buyers are never assessed
    // An outright sale is never part of a buyer's payment behaviour (saleKind.js): a buyer whose
    // only open reservation is a cash sale is simply not assessed.
    if (!isInstallmentPlan(r)) continue;
    if (!buyers.has(customer.id)) buyers.set(customer.id, { id: customer.id, name: customer.full_name, reservations: [] });
    buyers.get(customer.id).reservations.push({
      id: r.id, status: r.status,
      plans: asArray(r.re_installment_plans).map((p) => ({
        id: p.id, status: p.status, restructured_at: p.restructured_at, schedule: asArray(p.re_installment_schedule),
      })),
    });
  }

  // Only buyers with an open balance need the rest.
  const open = [...buyers.values()].filter((b) => b.reservations.some((r) => r.status !== 'cancelled'
    && r.plans.some((p) => (p.status || 'active') === 'active'
      && p.schedule.some((s) => s.status === 'pending' || s.status === 'overdue'))));
  const customerIds = open.map((b) => b.id);
  const scheduleIds = open.flatMap((b) => b.reservations.flatMap((r) => r.plans
    .filter((p) => (p.status || 'active') === 'active').flatMap((p) => p.schedule.map((s) => s.id))));

  const paymentsBySchedule = new Map();
  const livePaymentsBySchedule = new Map();
  for (const ids of chunk(scheduleIds, SELECT_CHUNK)) {
    const rows = await pagedSelect(() => supabaseAdmin
      .from('re_payments')
      .select('id, schedule_id, amount, paid_at, created_at, reallocated_from_payment_id')
      .eq('organization_id', orgId)
      .in('schedule_id', ids)
      .is('voided_at', null)
      .order('id', { ascending: true }));
    for (const [k, list] of groupBy(rows, 'schedule_id')) {
      livePaymentsBySchedule.set(k, list);
      // TIMING evidence leaves a reallocation row out: it is credit MOVED, stamped
      // with whenever staff did it. MONEY owed (the missed signal) keeps it in.
      const timing = list.filter((p) => !p.reallocated_from_payment_id);
      if (timing.length) paymentsBySchedule.set(k, timing);
    }
  }

  const promisesByCustomer = new Map();
  const activitiesByCustomer = new Map();
  const messagesByCustomer = new Map();
  const hardshipByCustomer = new Map();
  const commsFrom = lagosDayStartInstant(addDays(today, -cfg.COMMUNICATION.strong_window_days));
  const hardshipFrom = lagosDayStartInstant(addDays(today, -cfg.RESTRUCTURING.window_days));

  for (const ids of chunk(customerIds, SELECT_CHUNK)) {
    const [promises, activities, messages, hardship] = await Promise.all([
      pagedSelect(() => supabaseAdmin.from('re_payment_promises')
        .select('id, customer_id, status, resolved_at, promised_date')
        .eq('organization_id', orgId).in('customer_id', ids).order('id', { ascending: true })),
      pagedSelect(() => supabaseAdmin.from('re_activities')
        .select('id, customer_id, outcome, created_at')
        .eq('organization_id', orgId).in('customer_id', ids).gte('created_at', commsFrom).order('id', { ascending: true })),
      pagedSelect(() => supabaseAdmin.from('re_messages')
        .select('id, customer_id, created_at')
        .eq('organization_id', orgId).in('customer_id', ids).eq('sender_type', 'buyer')
        .gte('created_at', commsFrom).order('id', { ascending: true })),
      pagedSelect(() => supabaseAdmin.from('re_hardship_requests')
        .select('id, customer_id, status, created_at')
        .eq('organization_id', orgId).in('customer_id', ids).gte('created_at', hardshipFrom).order('id', { ascending: true })),
    ]);
    for (const [k, v] of groupBy(promises, 'customer_id')) promisesByCustomer.set(k, v);
    for (const [k, v] of groupBy(activities, 'customer_id')) activitiesByCustomer.set(k, v);
    for (const [k, v] of groupBy(messages, 'customer_id')) messagesByCustomer.set(k, v);
    for (const [k, v] of groupBy(hardship, 'customer_id')) hardshipByCustomer.set(k, v);
  }

  return { today, buyers: open, paymentsBySchedule, livePaymentsBySchedule, promisesByCustomer, activitiesByCustomer, messagesByCustomer, hardshipByCustomer };
}

// ═══════════════════════════════════════════════════════════════════════════
// SNAPSHOTS
// ═══════════════════════════════════════════════════════════════════════════

// Which rule-set wrote a row (evidence.v; rows from before the field are version 1).
const rowVersion = (row) => Number(row && row.evidence && row.evidence.v) || 1;
// Newest day first; on the same day the newest rule-set first (a regenerated row
// sits beside the one it replaces — see config MODEL_VERSION).
const sortedTrim = (rows) => rows.slice().sort((a, b) =>
  String(b.generated_on).localeCompare(String(a.generated_on)) || rowVersion(b) - rowVersion(a));

function taskTitle(category, name) {
  return `${TASK_PREFIX} — ${cfg.CATEGORY_LABELS[category]}: ${name}`;
}

async function fileReviewTask(orgId, buyer, assessment, previousCategory, today) {
  try {
    const title = taskTitle(assessment.category, buyer.name || 'buyer');
    const reasons = describeEvidence(assessment.evidence);
    const notes = `Payment stress moved from ${cfg.CATEGORY_LABELS[previousCategory]} to ${cfg.CATEGORY_LABELS[assessment.category]}`
      + (reasons.length ? `: ${reasons.join('; ')}.` : '.')
      + ' This describes payment behaviour on record; it is not a prediction. Review the account and decide what, if anything, to do.';
    const { data, error } = await supabaseAdmin.from('re_tasks').insert({
      organization_id: orgId, title, notes, due_date: today,
      related_reservation_id: assessment.reservation_id, source: 'ai',
    }).select('id').single();
    if (error) {
      // 23505 = uniq_re_tasks_open_ai_title (migrations/013): the same task is already open.
      if (error.code !== '23505') console.warn('[payment-stress] could not file review task:', error.message);
      return null;
    }
    await auditSystem({
      orgId, actorKind: 'system', action: 'payment_stress.flagged', entityType: 're_tasks', entityId: data.id,
      // Name-free on purpose: the audit log is permanent.
      summary: `Payment stress for buyer #${String(buyer.id).slice(0, 8)} moved to ${cfg.CATEGORY_LABELS[assessment.category]} — review task filed`,
      metadata: { category: assessment.category, points: assessment.points },
    });
    return data.id;
  } catch (err) {
    console.warn('[payment-stress] could not file review task:', err.message);
    return null;
  }
}

// Called by the 07:00 job, in each workspace's own turn, BEFORE the brief so the
// brief reads today's categories. Idempotent per Lagos day.
async function computeAndStoreForOrg(orgId, { now = new Date() } = {}) {
  const state = await gatherStressState(orgId, now);
  const model = buildStressModel(state, { now });
  const today = state.today;
  const ids = [...model.keys()];
  const result = { assessed: model.size, inserted: 0, tasks_filed: 0, by_category: {}, blocked_by_older_snapshot: 0 };
  if (!ids.length) return result;

  // What is already on file for today (a re-run) and what each buyer was before today.
  // Only rows written by THIS rule-set count for both: a snapshot from older rules is
  // not "already done today" (it gets regenerated beside it) and is not a baseline
  // (a change of rules is not a change in the buyer, so it files no "moved up" task).
  const existingToday = new Set();
  const previous = new Map();
  for (const part of chunk(ids, SELECT_CHUNK)) {
    const rows = await pagedSelect(() => supabaseAdmin.from('re_payment_stress_snapshots')
      .select('customer_id, generated_on, category, evidence')
      .eq('organization_id', orgId).in('customer_id', part)
      .gte('generated_on', addDays(today, -cfg.PREVIOUS_LOOKBACK_DAYS)).order('id', { ascending: true }));
    for (const row of sortedTrim(rows)) {
      if (rowVersion(row) < cfg.MODEL_VERSION) continue;
      if (row.generated_on === today) existingToday.add(row.customer_id);
      else if (!previous.has(row.customer_id)) previous.set(row.customer_id, row.category);
    }
  }

  const toInsert = ids.filter((id) => !existingToday.has(id)).map((id) => {
    const a = model.get(id);
    return { organization_id: orgId, customer_id: id, generated_on: today, category: a.category, points: a.points, evidence: a.evidence };
  });
  const written = [];
  for (const part of chunk(toInsert, 300)) {
    const { error } = await supabaseAdmin.from('re_payment_stress_snapshots').insert(part);
    if (!error) { written.push(...part); continue; }
    if (error.code !== '23505') throw error;
    // A concurrent run took some of these: keep the ones it did not.
    for (const row of part) {
      const one = await supabaseAdmin.from('re_payment_stress_snapshots').insert(row);
      if (!one.error) written.push(row);
      else if (one.error.code !== '23505') throw one.error;
    }
  }
  // A unique violation on a buyer with no current-version row today is not a race:
  // it is today's OLDER-rules snapshot, which only migrations/110 lets a new one sit
  // beside. Say so once, rather than leaving a stale rating for a day with no word.
  const writtenIds = new Set(written.map((r) => r.customer_id));
  result.blocked_by_older_snapshot = toInsert.filter((r) => !writtenIds.has(r.customer_id)).length;
  if (result.blocked_by_older_snapshot) {
    console.warn(`[payment-stress] ${result.blocked_by_older_snapshot} buyer(s) keep today's snapshot from older rules until tomorrow's run — apply migrations/110 to regenerate it today`);
  }
  result.inserted = written.length;
  for (const row of written) result.by_category[row.category] = (result.by_category[row.category] || 0) + 1;

  // A buyer who has just MOVED UP into Elevated or Critical gets one review task.
  // The first snapshot is a baseline, not a change: with nothing earlier to
  // compare against, nobody is flagged, so switching this on does not bury a
  // workspace in tasks about buyers who were already that way.
  const byId = new Map(state.buyers.map((b) => [b.id, b]));
  const movers = written
    .filter((row) => (row.category === 'elevated' || row.category === 'critical') && previous.has(row.customer_id)
      && cfg.CATEGORY_RANK[row.category] > cfg.CATEGORY_RANK[previous.get(row.customer_id)])
    .sort((a, b) => cfg.CATEGORY_RANK[b.category] - cfg.CATEGORY_RANK[a.category] || (b.points || 0) - (a.points || 0))
    .slice(0, cfg.MAX_TASKS_PER_RUN);
  await mapWithConcurrency(movers, 4, async (row) => {
    const taskId = await fileReviewTask(orgId, byId.get(row.customer_id), model.get(row.customer_id), previous.get(row.customer_id), today);
    if (taskId) result.tasks_filed += 1;
  });
  return result;
}

// ═══════════════════════════════════════════════════════════════════════════
// READS
// ═══════════════════════════════════════════════════════════════════════════

// The overdue FACT shown beside every category: how many installments are past due
// and unpaid, and the age in Lagos days of the oldest. Counts and days only, never
// a naira figure. It is overdueService.summarizeOverdue — the same definition the
// dashboard's Overdue figures use (the 18:00 cutoff, part-payments subtracted,
// voided payments out, reallocated credit in) — read LIVE, so it is today's fact
// even when the snapshot beside it is a day or two old.
// Map(customerId → { days_overdue, missed_installments }); 0 and 0 means nothing is overdue.
async function overdueFactsFor(orgId, customerIds, now = new Date()) {
  const through = overdueThroughDate(now);
  const out = new Map(customerIds.map((id) => [id, { days_overdue: 0, missed_installments: 0 }]));
  for (const ids of chunk(customerIds, SELECT_CHUNK)) {
    const rows = await pagedSelect(() => supabaseAdmin
      .from('re_installment_schedule')
      .select('id, due_date, amount_due, status, re_installment_plans!inner(status, re_reservations!inner(customer_id, status, property_type))')
      .eq('organization_id', orgId)
      .in('status', ['pending', 'overdue'])
      .lte('due_date', through)
      .eq('re_installment_plans.status', 'active')
      .in('re_installment_plans.re_reservations.customer_id', ids)
      .order('id', { ascending: true }));
    const live = rows.filter((r) => {
      const reservation = r.re_installment_plans && r.re_installment_plans.re_reservations;
      return reservation && isInstallmentPlan(reservation) && isLiveReceivable(r.re_installment_plans.status, reservation.status);
    });
    const payments = [];
    for (const part of chunk(live.map((r) => r.id), SELECT_CHUNK)) {
      payments.push(...await pagedSelect(() => supabaseAdmin.from('re_payments')
        .select('id, schedule_id, amount')
        .eq('organization_id', orgId).in('schedule_id', part).is('voided_at', null)
        .order('id', { ascending: true })));
    }
    const byBuyer = summarizeOverdueBy(live, payments, (r) => r.re_installment_plans.re_reservations.customer_id, { now });
    for (const [customerId, summary] of byBuyer) {
      out.set(customerId, {
        days_overdue: summary.rows.reduce((max, r) => Math.max(max, r.age_days), 0),
        missed_installments: summary.count,
      });
    }
  }
  return out;
}

// Kept for callers that only want the days.
async function overdueDaysFor(orgId, customerIds, now = new Date()) {
  const facts = await overdueFactsFor(orgId, customerIds, now);
  return new Map([...facts].map(([id, f]) => [id, f.days_overdue]));
}

// Map(customerId → { category, label, as_of, points, evidence, trend, previous, days_overdue, missed_installments })
// for the buyers who have a FRESH snapshot. Anyone else is simply absent
// ("not assessed yet"). `withTrend` loads the earlier snapshots too.
async function getForCustomers(orgId, customerIds, { now = new Date(), withTrend = false } = {}) {
  const today = lagosToday(now);
  const freshFloor = addDays(today, -cfg.FRESH_DAYS);
  const lookback = withTrend ? addDays(today, -(cfg.FRESH_DAYS + cfg.TREND_LOOKBACK_DAYS)) : freshFloor;
  const result = new Map();

  for (const ids of chunk([...new Set(customerIds)], SELECT_CHUNK)) {
    const rows = await pagedSelect(() => supabaseAdmin.from('re_payment_stress_snapshots')
      .select('customer_id, generated_on, category, points, evidence')
      .eq('organization_id', orgId).in('customer_id', ids).gte('generated_on', lookback)
      .order('id', { ascending: true }));
    for (const [customerId, list] of groupBy(rows, 'customer_id')) {
      const ordered = sortedTrim(list);
      const latest = ordered[0];
      if (!latest || latest.generated_on < freshFloor) continue;
      const entry = {
        category: latest.category, label: cfg.CATEGORY_LABELS[latest.category], as_of: latest.generated_on,
        points: latest.points, evidence: latest.evidence, trend: null, previous: null,
      };
      if (withTrend) {
        // An earlier snapshot at least TREND_MIN_DAYS_APART before this one, written by
        // the same rules, or no trend at all.
        const baselineCeiling = addDays(latest.generated_on, -cfg.TREND_MIN_DAYS_APART);
        const base = ordered.find((r) => r.generated_on <= baselineCeiling && rowVersion(r) === rowVersion(latest));
        if (base) {
          entry.previous = { category: base.category, label: cfg.CATEGORY_LABELS[base.category], as_of: base.generated_on };
          if (base.category !== 'insufficient_data' && latest.category !== 'insufficient_data') {
            const diff = cfg.CATEGORY_RANK[latest.category] - cfg.CATEGORY_RANK[base.category];
            entry.trend = diff > 0 ? 'worse' : diff < 0 ? 'better' : 'same';
          }
        }
      }
      result.set(customerId, entry);
    }
  }

  // Every category carries the overdue fact, so "Stable" is never read as "nothing
  // is late" and "Insufficient data" is never read as "this buyer is fine".
  if (result.size) {
    const facts = await overdueFactsFor(orgId, [...result.keys()], now);
    for (const [id, entry] of result) {
      const f = facts.get(id) || { days_overdue: 0, missed_installments: 0 };
      entry.days_overdue = f.days_overdue;
      entry.missed_installments = f.missed_installments;
    }
  }
  return result;
}

// The latest FRESH snapshot of every assessed buyer in a workspace:
// Map(customerId → { customer_id, generated_on, category, points, evidence }).
// Every workspace-wide read below (the brief and forecast card, the assistant's
// context, Developer DNA, campaign audiences, the custom report) goes through this
// one function, so "who is Elevated right now" has one answer.
async function latestForOrg(orgId, { now = new Date() } = {}) {
  const today = lagosToday(now);
  const rows = await pagedSelect(() => supabaseAdmin.from('re_payment_stress_snapshots')
    .select('customer_id, generated_on, category, points, evidence')
    .eq('organization_id', orgId).gte('generated_on', addDays(today, -cfg.FRESH_DAYS))
    .order('id', { ascending: true }));
  const latest = new Map();
  for (const row of sortedTrim(rows)) if (!latest.has(row.customer_id)) latest.set(row.customer_id, row);
  return latest;
}

// How many assessed buyers sit in each category — the assistant's context and
// Developer DNA read this. Counts only.
async function categoryDistribution(orgId, { now = new Date() } = {}) {
  const counts = Object.fromEntries(cfg.CATEGORIES.map((c) => [c, 0]));
  for (const row of (await latestForOrg(orgId, { now })).values()) counts[row.category] += 1;
  return counts;
}

// The share of RATED buyers (Stable, Watch, Elevated, Critical — Insufficient Data
// is not on the scale) who are Elevated or Critical. Null below the data floor:
// a handful of buyers is never shown as a percentage.
async function elevatedShare(orgId, { now = new Date() } = {}) {
  const counts = await categoryDistribution(orgId, { now });
  const rated = counts.stable + counts.watch + counts.elevated + counts.critical;
  if (rated < cfg.DNA_MIN_RATED_BUYERS) return { rated, share: null };
  return { rated, share: Math.round(((counts.elevated + counts.critical) / rated) * 10000) / 10000 };
}

// The category a buyer had BEFORE a given Lagos day: the latest snapshot dated
// earlier than `beforeDay`, no more than PREVIOUS_LOOKBACK_DAYS before it. The
// hardship recommendation reads this, not today's: the restructuring signal counts
// a hardship request, so a snapshot taken after the buyer asked would be partly
// made of the request being recommended on. Null when there is none.
async function categoryBefore(orgId, customerId, beforeDay) {
  const { data, error } = await supabaseAdmin.from('re_payment_stress_snapshots')
    .select('generated_on, category, evidence')
    .eq('organization_id', orgId).eq('customer_id', customerId)
    .lt('generated_on', beforeDay).gte('generated_on', addDays(beforeDay, -cfg.PREVIOUS_LOOKBACK_DAYS))
    .order('generated_on', { ascending: false });
  if (error) throw error;
  // Older-rules snapshots are not used: before the missed-installments signal a buyer
  // with unpaid installments could read Stable, and a hardship recommendation must not
  // rest on that.
  const row = sortedTrim(data || []).find((r) => rowVersion(r) >= cfg.MODEL_VERSION);
  return row ? { category: row.category, label: cfg.CATEGORY_LABELS[row.category], as_of: row.generated_on } : null;
}

// Elevated and Critical buyers, worst first — the Command Center brief and the
// forecast card ("Buyers needing attention"). Names are resolved here, after the
// category, and are never sent to a model.
async function buyersNeedingAttention(orgId, { limit = 5, now = new Date() } = {}) {
  const latest = await latestForOrg(orgId, { now });
  const flagged = [...latest.values()]
    .filter((r) => r.category === 'elevated' || r.category === 'critical')
    .sort((a, b) => cfg.CATEGORY_RANK[b.category] - cfg.CATEGORY_RANK[a.category] || (b.points || 0) - (a.points || 0))
    .slice(0, limit);
  if (!flagged.length) return [];

  const ids = flagged.map((r) => r.customer_id);
  const [{ data: customers }, { data: reservations }] = await Promise.all([
    supabaseAdmin.from('re_customers').select('id, full_name').eq('organization_id', orgId).in('id', ids),
    supabaseAdmin.from('re_reservations')
      .select('customer_id, re_units(unit_number, re_projects(name))')
      .eq('organization_id', orgId).in('customer_id', ids).in('status', ['reserved', 'confirmed']),
  ]);
  const nameOf = new Map((customers || []).map((c) => [c.id, c.full_name]));
  const unitOf = new Map();
  for (const r of reservations || []) if (!unitOf.has(r.customer_id)) unitOf.set(r.customer_id, r.re_units);
  return flagged.map((r) => ({
    customer_id: r.customer_id,
    customer_name: nameOf.get(r.customer_id) || 'Unknown buyer',
    unit_number: (unitOf.get(r.customer_id) || {}).unit_number || null,
    project: ((unitOf.get(r.customer_id) || {}).re_projects || {}).name || null,
    category: r.category,
    category_label: cfg.CATEGORY_LABELS[r.category],
    reasons: describeEvidence(r.evidence).slice(0, 2),
  }));
}

// ═══════════════════════════════════════════════════════════════════════════
// PRUNING (migrations/108)
// ═══════════════════════════════════════════════════════════════════════════

// The one sanctioned removal of old snapshots: daily rows for 90 Lagos days, then
// one per buyer per week up to 24 months, then none. The policy lives in the SQL
// function (a caller cannot widen it); this passes only today's Lagos date, which
// the function checks against its own clock. Platform-wide, so called once per
// run of the 07:00 job, not per workspace. Returns counts; never throws — a
// database that has not run 108 yet is "skipped", not an error, so a deploy
// ahead of the migration does not break the morning job.
async function pruneSnapshots({ now = new Date() } = {}) {
  try {
    const { data, error } = await supabaseAdmin.rpc('re_prune_payment_stress_snapshots', { p_today: lagosToday(now) });
    if (error) {
      if (error.code === 'PGRST202' || error.code === '42883') return { skipped: true, reason: 'migration 108 not applied', expired: 0, thinned: 0 };
      throw error;
    }
    return { skipped: false, expired: Number(data && data.expired) || 0, thinned: Number(data && data.thinned) || 0 };
  } catch (err) {
    console.warn('[payment-stress] could not prune snapshots:', err.message);
    return { skipped: true, reason: 'failed', expired: 0, thinned: 0 };
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// INSTRUMENTATION — what a human did with the task Archta filed
// ═══════════════════════════════════════════════════════════════════════════

const isStressTask = (task) => Boolean(task && task.source === 'ai' && String(task.title || '').startsWith(`${TASK_PREFIX} —`));

// The recommendation is the task; the human's decision is what they did with it.
// Done = followed. Dismissed = overrode. Recorded when they decide, so an
// untouched task never reads as "followed". Never throws.
async function recordTaskDecision(orgId, task, newStatus) {
  try {
    if (!isStressTask(task) || (newStatus !== 'done' && newStatus !== 'dismissed')) return null;
    if (!task.related_reservation_id) return null;
    const { data: reservation } = await supabaseAdmin.from('re_reservations')
      .select('id, customer_id').eq('id', task.related_reservation_id).eq('organization_id', orgId).maybeSingle();
    if (!reservation || !reservation.customer_id) return null;
    const category = /— (Elevated|Critical):/.exec(task.title);
    const followed = newStatus === 'done';
    const row = await decisionLedger.recordDecision(orgId, {
      customerId: reservation.customer_id, reservationId: reservation.id,
      recommendationType: 'stress_review',
      archtaRecommendation: { action: 'review_account', category: category ? category[1].toLowerCase() : null },
      humanDecision: { action: followed ? 'reviewed_account' : 'dismissed_review' },
      wasOverride: !followed,
    });
    // A completed review is an action whose effect (does money follow?) the
    // outcomes table can then attribute.
    if (followed) {
      await outcomes.recordAction(orgId, {
        customerId: reservation.customer_id, reservationId: reservation.id, actionType: 'stress_review',
        sourceEntityType: 're_tasks', sourceEntityId: task.id,
      });
    }
    return row;
  } catch (err) {
    console.warn('[payment-stress] could not record the review decision:', err.message);
    return null;
  }
}

// Audit C3-M4 (the paged buyer list): which of this workspace's buyers currently carry a
// category — the latest snapshot within the freshness window, the same rule getForCustomers
// applies one buyer at a time. Map customer_id → category, for filtering a list server-side
// before it is paged; and an empty map says "nothing assessed yet".
async function currentCategories(orgId, { now = new Date() } = {}) {
  const freshFloor = addDays(lagosToday(now), -cfg.FRESH_DAYS);
  const rows = await pagedSelect(() => supabaseAdmin.from('re_payment_stress_snapshots')
    .select('id, customer_id, generated_on, category, v:evidence->v')
    .eq('organization_id', orgId).gte('generated_on', freshFloor)
    .order('id', { ascending: true }));
  // Only the rules version is read from the evidence (sortedTrim's tie-break), not the whole of it.
  const slim = rows.map((r) => ({ ...r, evidence: { v: r.v } }));
  const out = new Map();
  for (const [customerId, list] of groupBy(slim, 'customer_id')) {
    const latest = sortedTrim(list)[0];
    if (latest) out.set(customerId, latest.category);
  }
  return out;
}

module.exports = {
  // pure
  buildStressModel, assessBuyer, evaluateInstallments, isPromptlyRecorded, categoryFor, describeEvidence,
  signalDelays, signalPartial, signalConsistency, signalPromises, signalCommunication, signalRestructuring,
  // io
  gatherStressState, computeAndStoreForOrg, getForCustomers, currentCategories, buyersNeedingAttention, overdueDaysFor, overdueFactsFor,
  signalMissed, overdueSummaryFor,
  latestForOrg, categoryDistribution, elevatedShare, categoryBefore, pruneSnapshots,
  recordTaskDecision, isStressTask,
  TASK_PREFIX, taskTitle,
  CATEGORIES: cfg.CATEGORIES, CATEGORY_LABELS: cfg.CATEGORY_LABELS, CATEGORY_RANK: cfg.CATEGORY_RANK,
};
