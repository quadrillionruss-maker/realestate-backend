// overdueService.js — what "overdue" means, and the one place that decides it.
//
// ── THE CUTOFF ─────────────────────────────────────────────────────────────
// An installment due on a date is due by **18:00 Africa/Lagos on that date**.
// Close of business, not midnight.
//
// This used to be undefined, and undefined was expensive in both directions.
// A buyer who transferred at 4pm on their due date could be reported late by a
// server whose clock had already rolled over; and a "due date" nobody could
// state precisely is not a term you can hold anybody to. So it is stated, in
// one function, and the sweep, the brief, the alerts, the reminders and the
// promise tracker all read it from here.
//
// The hour is configurable (RE_DUE_CUTOFF_HOUR) because a developer may run to
// different hours, but it is a single number for the whole workspace: two
// cutoffs is the same as none.
//
// ── WHY 18:00 AND NOT MIDNIGHT ─────────────────────────────────────────────
// Midnight would make an installment paid at 23:50 on its due date "on time"
// and one paid at 00:05 the next morning two weeks late in the arithmetic, for
// fifteen minutes of difference. A business-hours cutoff matches how the
// deadline is actually communicated, and leaves the whole working day to pay.
//
// ── TWO SWEEPS ─────────────────────────────────────────────────────────────
// jobs/daily.js runs markOverdue at 18:05 as well as at 07:00. Without the
// evening run, an installment that missed its 6pm deadline would keep reading
// as "pending" for another thirteen hours, and a rep looking at the screen at
// 7pm would be told the money was still coming.
//
// Idempotent: re-running changes nothing.

const { supabaseAdmin } = require('../middleware/orgContext');
const env = require('../config/env');
const { mapWithConcurrency } = require('../utils/concurrency');
const { toKobo, toNaira } = require('../utils/money');
const { isInstallmentPlan, reservationOfScheduleRow } = require('./saleKind');

const RECOMPUTE_CONCURRENCY = 8;

// Close of business, Lagos. 0–23.
const DUE_CUTOFF_HOUR = env.overdue.cutoffHour;

const LAGOS = 'Africa/Lagos';

// Dates and hours are read in Africa/Lagos, never in the server's timezone. On
// a UTC host just past midnight it is still yesterday in Lagos, and an
// installment due today must not be reported overdue to a CEO opening the app
// at 7am. Intl rather than a hardcoded +1 — the offset is not this file's
// business even though Nigeria has never observed DST.
function lagosParts(when = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: LAGOS,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit',
    hour12: false,
  }).formatToParts(when);

  const get = (type) => parts.find((p) => p.type === type)?.value || '00';

  return {
    date: `${get('year')}-${get('month')}-${get('day')}`,
    // Intl renders midnight as "24" in some engines under hour12:false.
    hour: Number(get('hour')) % 24,
    minute: Number(get('minute')),
  };
}

function lagosToday(when = new Date()) {
  return lagosParts(when).date;
}

// The latest due_date whose cutoff has now passed.
//
// Before 18:00 the answer is yesterday — today's installments still have the
// rest of the working day. From 18:00 the answer is today.
//
// This is the whole cutoff, expressed as the one value every overdue query
// needs, so no caller has to reimplement the comparison and get it subtly
// different.
function overdueThroughDate(when = new Date()) {
  const { date, hour } = lagosParts(when);
  if (hour >= DUE_CUTOFF_HOUR) return date;
  return new Date(Date.parse(`${date}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
}

// True once `dueDate` (YYYY-MM-DD) is past its cutoff. Exported for the brief
// and for anything reporting on a single row.
function isPastDue(dueDate, when = new Date()) {
  if (!dueDate) return false;
  return String(dueDate).slice(0, 10) <= overdueThroughDate(when);
}

// Human wording, so the deadline reaches the buyer the same way the system
// applies it. "30 Jul 2026 by 6:00 PM".
function describeDue(dueDate) {
  const label = DUE_CUTOFF_HOUR === 12 ? '12 noon'
    : DUE_CUTOFF_HOUR === 0 ? 'midnight'
    : DUE_CUTOFF_HOUR > 12 ? `${DUE_CUTOFF_HOUR - 12}pm`
    : `${DUE_CUTOFF_HOUR}am`;

  if (!dueDate) return `by ${label}`;
  const formatted = new Date(`${String(dueDate).slice(0, 10)}T12:00:00Z`)
    .toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
  return `${formatted} by ${label}`;
}

// orgId is optional: the cron sweeps every org, the smoke test scopes to one.
// Soft-deleted rows are left alone — a deleted installment is not overdue,
// it is not there.
//
// An OUTRIGHT sale is never marked overdue (saleKind.js): its one row is a pay-by date, not an
// installment, and a cash buyer who has not paid yet has missed nothing. The rows are chosen
// here, in JS, because PostgREST cannot filter an UPDATE on a joined table; the UPDATE itself
// then names the ids and re-checks `status = 'pending'`, so a payment that lands between the
// two steps still wins.
const MARK_CHUNK = 200;

async function markOverdue(orgId = null, { now = new Date() } = {}) {
  let candidatesQuery = supabaseAdmin
    .from('re_installment_schedule')
    .select('id, re_installment_plans(re_reservations(property_type))')
    .eq('status', 'pending')
    .is('deleted_at', null)
    .lte('due_date', overdueThroughDate(now));
  if (orgId) candidatesQuery = candidatesQuery.eq('organization_id', orgId);

  const { data: candidates, error: candidatesError } = await candidatesQuery;
  if (candidatesError) throw candidatesError;

  const ids = (candidates || [])
    .filter((row) => isInstallmentPlan(reservationOfScheduleRow(row)))
    .map((row) => row.id);

  const data = [];
  for (let i = 0; i < ids.length; i += MARK_CHUNK) {
    const { data: flipped, error } = await supabaseAdmin
      .from('re_installment_schedule')
      .update({ status: 'overdue' })
      .in('id', ids.slice(i, i + MARK_CHUNK))
      .eq('status', 'pending')
      .select('id, organization_id, re_installment_plans(re_reservations(customer_id))');
    if (error) throw error;
    data.push(...(flipped || []));
  }

  // THE BUG — every row this sweep just flipped changes that buyer's credit
  // score (payment-consistency and default-history both read overdue rows
  // directly, creditScoreService.js), but creditScoreService.recompute() was
  // previously only ever called from a payment, a promise resolving, or a
  // hardship approval. A buyer who simply stopped paying — no payment, no
  // promise, no hardship request logged against them — never triggered any
  // of those, so their score sat at whatever it last was (the re_customers
  // default of 100, for a buyer who had never triggered a computation at
  // all) no matter how many installments piled up underneath it. This is
  // what actually closes that gap. One recompute per buyer, not per row.
  //
  // Required lazily: creditScoreService itself requires overdueService (for
  // isPastDue), so a top-level require here would be circular.
  const creditScore = require('./creditScoreService');
  const affected = new Map();
  for (const row of data || []) {
    const customerId = row.re_installment_plans?.re_reservations?.customer_id;
    if (customerId) affected.set(customerId, row.organization_id);
  }
  await mapWithConcurrency([...affected.entries()], RECOMPUTE_CONCURRENCY,
    ([customerId, oid]) => creditScore.recompute(oid, customerId));

  // SECTION 1 — push, owner + collections officer, one notification per org
  // per sweep rather than one per buyer: a bad morning with a dozen buyers
  // freshly overdue should read as one alert to act on, not a dozen
  // separate pushes. Required lazily for the same reason creditScoreService
  // is above — pushService has no reverse dependency on this file, but
  // keeping every cross-service require in this function lazy is one
  // consistent rule rather than two different ones for two different
  // modules.
  const pushService = require('./pushService');
  const buyersByOrg = new Map(); // orgId -> count of newly-overdue buyers
  for (const orgId of affected.values()) {
    buyersByOrg.set(orgId, (buyersByOrg.get(orgId) || 0) + 1);
  }
  await Promise.all([...buyersByOrg.entries()].map(([oid, count]) =>
    pushService.notifyByRole(oid, ['owner', 'collections'], {
      title: 'New overdue buyer' + (count > 1 ? 's' : ''),
      body: count === 1 ? '1 buyer just went overdue.' : `${count} buyers just went overdue.`,
      url: '/#/payments?tab=overdue',
    })));

  return data.length;
}

// ── THE OVERDUE FIGURE — one definition, every consumer ────────────────────
// The dashboard's "Overdue" tile and the revenue forecast's overdue exposure are
// the same number or one of them is wrong. They used to differ: the tile summed
// the gross amount_due of rows the 07:00/18:05 sweep had already flipped to
// 'overdue', so a ₦120k part-payment on a ₦400k installment still read ₦400k
// owed, and a 'pending' row past the 6pm cutoff (sweep not yet run) was missed.
//
// An installment is overdue money when it is not paid or waived AND is either
// marked 'overdue' or still 'pending' past its cutoff. What is owed on it is
// amount_due minus every LIVE payment applied to it (voided ones are never
// passed in), floored at zero — an overpaid row owes nothing, it does not
// offset another row. Whether the row belongs at all (an active plan, a
// reservation that is not cancelled) is isLiveReceivable's question.

// `throughDate` is overdueThroughDate(now): the latest due date whose cutoff has passed.
function isOpenPastDue(row, throughDate) {
  if (!row) return false;
  return row.status === 'overdue'
    || (row.status === 'pending' && String(row.due_date).slice(0, 10) <= throughDate);
}

// A superseded plan's rows are history, not receivables; a cancelled
// reservation's rows are no longer owed.
function isLiveReceivable(planStatus, reservationStatus) {
  return planStatus === 'active' && reservationStatus !== 'cancelled';
}

// Kobo still owed on one installment that is past due; 0 for anything else.
function overdueKobo(row, paidKobo, throughDate) {
  if (!row || row.status === 'paid' || row.status === 'waived') return 0;
  if (!isOpenPastDue(row, throughDate)) return 0;
  return Math.max(0, toKobo(row.amount_due) - (paidKobo || 0));
}

// rows: eligible schedule rows [{ id, due_date, amount_due, status }]
// payments: LIVE payments [{ schedule_id, amount }]
// Returns { count, kobo, amount (naira), rows: [{ id, due_date, age_days, kobo }] };
// count is the number of installments that still owe something.
function summarizeOverdue(rows, payments, { now = new Date() } = {}) {
  const throughDate = overdueThroughDate(now);
  const today = lagosToday(now);
  const paid = new Map();
  for (const p of payments || []) paid.set(p.schedule_id, (paid.get(p.schedule_id) || 0) + toKobo(p.amount));
  const out = [];
  let kobo = 0;
  for (const row of rows || []) {
    const owed = overdueKobo(row, paid.get(row.id), throughDate);
    if (owed <= 0) continue;
    const due = String(row.due_date).slice(0, 10);
    const age = Math.max(1, Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${due}T00:00:00Z`)) / 86_400_000));
    out.push({ id: row.id, due_date: due, age_days: age, kobo: owed });
    kobo += owed;
  }
  return { count: out.length, kobo, amount: toNaira(kobo), rows: out };
}

// summarizeOverdue, once per group — the dashboard's at-risk list needs "what
// does THIS buyer owe past due" and must get the same answer the Overdue tile
// and the forecast get, not its own gross sum of amount_due. Each row is
// summarised by the same function against the same live payments, then folded
// by key, so per-buyer figures add up to the tile's.
// keyOf(row) -> group key. Returns Map<key, summarizeOverdue result>.
function summarizeOverdueBy(rows, payments, keyOf, { now = new Date() } = {}) {
  const groups = new Map();
  for (const row of rows || []) {
    const key = keyOf(row);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  const out = new Map();
  for (const [key, groupRows] of groups) {
    const ids = new Set(groupRows.map((r) => r.id));
    out.set(key, summarizeOverdue(groupRows, (payments || []).filter((p) => ids.has(p.schedule_id)), { now }));
  }
  return out;
}

module.exports = {
  summarizeOverdueBy,
  markOverdue,
  isOpenPastDue,
  isLiveReceivable,
  overdueKobo,
  summarizeOverdue,
  lagosToday,
  lagosParts,
  overdueThroughDate,
  isPastDue,
  describeDue,
  DUE_CUTOFF_HOUR,
};
