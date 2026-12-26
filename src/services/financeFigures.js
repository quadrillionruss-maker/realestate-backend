// financeFigures.js — THE definition of every shared money figure and unit count.
//
// Payments, Reports, Intelligence, Dashboard, Sales Velocity (and the group dashboard,
// the exports and the assistant) all read their figures from here. A page that needs
// "contracted", "collected", "outstanding" and so on calls this; it does not add up rows.
//
// ── THE DEFINITIONS (per reservation; every total is a sum of reservations) ───
//
//   contracted   the current plan's contract value (restructureService.contractValue:
//                original_total_amount after a restructure, else total_amount), plus
//                what was actually paid on an earlier, superseded term that the current
//                plan does not already include (a rental renewal). Waived amounts do
//                NOT reduce it. A cancelled reservation, and a hold with no plan, is 0.
//   waived       the unpaid part of the current plan's waived installments.
//   applied      cash on the reservation: live payments on any of its plans, less credit
//                moved OUT to another installment (and plus credit moved in), less
//                refunds. A reallocation row is never new money.
//   collected    applied, up to (contracted − waived): the money that pays the contract.
//   credit       applied beyond that. Outstanding is never negative.
//   outstanding  contracted − collected − waived.           ← so the identity
//                contracted = collected + waived + outstanding ALWAYS holds.
//   retained     applied money on a CANCELLED reservation (0 when it was closed as
//                refunded). Cash received, outside the contract figures.
//   cash         all money received and not refunded = collected + credit + retained
//                + unlinked (a payment whose reservation cannot be found).
//   overdue      overdueService.summarizeOverdue, per installment, current active plan
//                of a live non-outright reservation. Credit not yet allocated to an
//                installment does not reduce it; it is reported beside it as
//                unallocated_credit.
//   units        counts of live unit rows by status.
//
// Period figures ("this month", the 12-month chart) use only payments with a KNOWN
// date, not after today, in Africa/Lagos months. A payment whose date is unknown
// (utils/paidDate.js) counts in all-time figures only and is counted as undated.
//
// Pure arithmetic in kobo at the top; load() at the bottom is the only database code.

const { toKobo, toNaira } = require('../utils/money');
const { isUndated } = require('../utils/paidDate');
const { lagosDateOf } = require('../utils/lagosTime');
const { summarizeOverdue, lagosToday, isLiveReceivable } = require('./overdueService');
const { isInstallmentPlan } = require('./saleKind');
const { contractValue, carriedWaivedKobo } = require('./restructureService');

const asArray = (v) => (Array.isArray(v) ? v : v ? [v] : []);
const live = (rows) => asArray(rows).filter((r) => r && !r.deleted_at);
const UNIT_STATUSES = ['available', 'reserved', 'sold'];

// ── Payments → cash movements ──────────────────────────────────────────────

// Refunds Paystack reported, as kobo per payment id (migrations/127). A refund with no
// comparable amount cannot be subtracted; it is counted so a screen can say so.
function refundsByPayment(events) {
  const kobo = new Map();
  let unknown = 0;
  for (const e of events || []) {
    if (e.event_type !== 'refund.processed' || !e.payment_id) continue;
    if (e.amount === null || e.amount === undefined || (e.currency && e.currency !== 'NGN')) { unknown += 1; continue; }
    kobo.set(e.payment_id, (kobo.get(e.payment_id) || 0) + toKobo(e.amount));
  }
  return { kobo, unknown };
}

// Cancelled reservations whose latest closure says the money was refunded (migrations/125).
function refundedClosures(closures) {
  const latest = new Map();
  for (const c of closures || []) {
    if (c.to_status !== 'cancelled') continue;
    const prev = latest.get(c.reservation_id);
    if (!prev || String(c.closed_at || '') >= String(prev.closed_at || '')) latest.set(c.reservation_id, c);
  }
  return new Set([...latest].filter(([, c]) => c.outcome === 'refunded').map(([id]) => id));
}

// ── The ledger ─────────────────────────────────────────────────────────────
// input = {
//   reservations: [{ id, status, property_type, customer_id, sales_rep_id, project_id,
//                    re_installment_plans | plans: [{ id, status, total_amount,
//                      original_total_amount, deleted_at, schedule | re_installment_schedule }] }],
//   payments: live (not voided, not deleted) [{ id, schedule_id, amount, paid_at,
//                    reallocated_from_payment_id }],
//   units: [{ id, project_id, status, list_price }],
//   closures: [], providerEvents: [], projects: [{ id, total_units }]
// }
function buildBook(input, { now = new Date() } = {}) {
  const today = lagosToday(now);
  const reservations = input.reservations || [];
  const payments = (input.payments || []).filter((p) => !p.voided_at && !p.deleted_at);
  const refunds = refundsByPayment(input.providerEvents);
  const refundedRes = refundedClosures(input.closures);

  const rowOwner = new Map(); // schedule id → reservation id
  const plansOf = new Map();
  for (const r of reservations) {
    const plans = live(r.plans || r.re_installment_plans).map((p) => ({ ...p, rows: live(p.schedule || p.re_installment_schedule) }));
    plansOf.set(r.id, plans);
    for (const plan of plans) for (const row of plan.rows) rowOwner.set(row.id, r.id);
  }

  const byId = new Map(payments.map((p) => [p.id, p]));
  const onRow = new Map(); // schedule id → live payments
  const movedOut = new Map(); // source payment id → kobo moved away from it
  for (const p of payments) {
    if (!onRow.has(p.schedule_id)) onRow.set(p.schedule_id, []);
    onRow.get(p.schedule_id).push(p);
    const from = p.reallocated_from_payment_id;
    if (from && byId.has(from)) movedOut.set(from, (movedOut.get(from) || 0) + toKobo(p.amount));
  }

  // What one payment row contributes to the installment it sits on: its amount, less the
  // part moved elsewhere. A moved row whose source is gone is not money.
  const contribution = (p) => {
    if (p.reallocated_from_payment_id && !byId.has(p.reallocated_from_payment_id)) return 0;
    return toKobo(p.amount) - (movedOut.get(p.id) || 0);
  };
  // Refunds belong to the payment the processor took (never to a moved row).
  const refundOf = (p) => (p.reallocated_from_payment_id ? 0 : Math.min(toKobo(p.amount), refunds.kobo.get(p.id) || 0));

  // Cash movements for period figures: each real transfer once, on its own date.
  const cash = [];
  for (const p of payments) {
    if (p.reallocated_from_payment_id) continue;
    const resId = rowOwner.get(p.schedule_id) || null;
    if (resId && refundedRes.has(resId)) continue;
    const kobo = toKobo(p.amount) - refundOf(p);
    if (kobo <= 0) continue;
    cash.push({
      payment_id: p.id,
      reservation_id: resId,
      date: isUndated(p) ? null : lagosDateOf(p.paid_at),
      undated: isUndated(p),
      kobo,
    });
  }

  const rows = [];
  for (const r of reservations) {
    const plans = plansOf.get(r.id);
    const current = plans.filter((p) => p.status !== 'superseded');
    const cancelled = r.status === 'cancelled';

    let applied = 0;
    const appliedByPlan = new Map();
    for (const plan of plans) {
      let kobo = 0;
      for (const row of plan.rows) for (const p of onRow.get(row.id) || []) kobo += contribution(p) - refundOf(p);
      appliedByPlan.set(plan.id, kobo);
      applied += kobo;
    }
    if (refundedRes.has(r.id) && cancelled) applied = 0;
    applied = Math.max(0, applied);

    const ledger = {
      reservation_id: r.id,
      customer_id: r.customer_id || null,
      sales_rep_id: r.sales_rep_id || null,
      project_id: r.project_id || r.re_units?.project_id || null,
      property_type: r.property_type || 'off_plan',
      status: r.status,
      cancelled,
      has_plan: current.length > 0,
      contracted: 0, waived: 0, collected: 0, credit: 0, outstanding: 0,
      retained: cancelled ? applied : 0,
      applied,
      overdue: 0, overdue_count: 0, unallocated_credit: 0,
      open_rows: [], // current-plan installments still awaiting money: { id, due_date, status, kobo }
    };
    rows.push(ledger);
    if (cancelled) continue;

    const restructured = current.some((p) => p.original_total_amount !== null && p.original_total_amount !== undefined);
    let contracted = current.reduce((sum, p) => sum + toKobo(contractValue(p)), 0);
    if (current.length && !restructured) {
      for (const plan of plans) if (plan.status === 'superseded') contracted += Math.max(0, appliedByPlan.get(plan.id) || 0);
    }

    let waived = current.reduce((sum, p) => sum + carriedWaivedKobo(p), 0);
    let unallocated = 0;
    const receivable = [];
    for (const plan of current) {
      for (const row of plan.rows) {
        const due = toKobo(row.amount_due);
        const got = (onRow.get(row.id) || []).reduce((s, p) => s + contribution(p), 0);
        if (row.status === 'waived') waived += Math.max(0, due - got);
        else if (row.status !== 'paid' && due > got) ledger.open_rows.push({ id: row.id, due_date: String(row.due_date).slice(0, 10), status: row.status, kobo: due - got });
        unallocated += Math.max(0, got - due);
        if (isLiveReceivable(plan.status, r.status) && isInstallmentPlan(r)) receivable.push(row);
      }
    }
    waived = Math.min(waived, contracted);
    const collected = Math.min(applied, contracted - waived);
    const overdue = summarizeOverdue(receivable, receivable.flatMap((row) => onRow.get(row.id) || []), { now });

    Object.assign(ledger, {
      contracted, waived, collected,
      credit: applied - collected,
      outstanding: contracted - waived - collected,
      overdue: overdue.kobo,
      overdue_count: overdue.count,
      unallocated_credit: Math.min(unallocated, applied),
    });
  }

  return {
    today,
    rows,
    cash,
    units: input.units || [],
    projects: input.projects || [],
    refunds_without_amount: refunds.unknown,
  };
}

// ── Totals ─────────────────────────────────────────────────────────────────
// scope: { projectId, repIds, reservationId, customerId } — any may be absent.
function inScope(row, scope) {
  if (scope.projectId && row.project_id !== scope.projectId) return false;
  if (scope.repIds && !scope.repIds.includes(row.sales_rep_id)) return false;
  if (scope.customerId && row.customer_id !== scope.customerId) return false;
  if (scope.reservationId && row.reservation_id !== scope.reservationId) return false;
  return true;
}
const narrowed = (scope) => Boolean(scope.projectId || scope.repIds || scope.customerId || scope.reservationId);

function unitsByStatus(units, { projectId = null } = {}) {
  const counted = (units || []).filter((u) => !u.deleted_at && (!projectId || u.project_id === projectId));
  const out = { total: counted.length, available: 0, reserved: 0, sold: 0, other: 0 };
  for (const u of counted) out[UNIT_STATUSES.includes(u.status) ? u.status : 'other'] += 1;
  return out;
}

// The cash movements a scope covers. An unlinked payment belongs to no project or rep,
// so it appears only in the workspace-wide figures.
function cashInScope(book, scope = {}) {
  if (!narrowed(scope)) return book.cash;
  const ids = new Set(book.rows.filter((r) => inScope(r, scope)).map((r) => r.reservation_id));
  return book.cash.filter((c) => c.reservation_id && ids.has(c.reservation_id));
}

// Dated money received from `from` to `to` (Lagos 'YYYY-MM-DD', inclusive; to ≤ today).
function collectedBetween(book, from, to = book.today, scope = {}) {
  const end = to > book.today ? book.today : to;
  let kobo = 0;
  let count = 0;
  for (const c of cashInScope(book, scope)) {
    if (!c.date || c.date < from || c.date > end) continue;
    kobo += c.kobo;
    count += 1;
  }
  return { amount: toNaira(kobo), count };
}

// Month buckets for the last `months` Lagos months, oldest first, every month present.
function monthlyCollected(book, months = 12, scope = {}) {
  const [y, m] = book.today.split('-').map(Number);
  const keys = [];
  for (let i = months - 1; i >= 0; i -= 1) keys.push(new Date(Date.UTC(y, m - 1 - i, 1)).toISOString().slice(0, 7));
  const buckets = new Map(keys.map((k) => [k, { kobo: 0, count: 0 }]));
  for (const c of cashInScope(book, scope)) {
    if (!c.date || c.date > book.today) continue;
    const bucket = buckets.get(c.date.slice(0, 7));
    if (bucket) { bucket.kobo += c.kobo; bucket.count += 1; }
  }
  return keys.map((month) => ({ month, amount: toNaira(buckets.get(month).kobo), count: buckets.get(month).count }));
}

const SUMMED = ['contracted', 'waived', 'collected', 'credit', 'outstanding', 'retained', 'overdue', 'unallocated_credit'];

// Every shared figure for a scope, in naira. The same object wherever it is shown.
function summarize(book, scope = {}) {
  const rows = book.rows.filter((r) => inScope(r, scope));
  const sum = Object.fromEntries(SUMMED.map((k) => [k, 0]));
  let overdueCount = 0;
  let holdsWithoutPlan = 0;
  for (const r of rows) {
    for (const k of SUMMED) sum[k] += r[k];
    overdueCount += r.overdue_count;
    if (!r.cancelled && !r.has_plan) holdsWithoutPlan += 1;
  }
  const cash = cashInScope(book, scope);
  const unlinked = cash.filter((c) => !c.reservation_id).reduce((s, c) => s + c.kobo, 0);
  const undated = cash.filter((c) => c.undated);
  const monthStart = `${book.today.slice(0, 7)}-01`;
  const thisMonth = collectedBetween(book, monthStart, book.today, scope);
  const dated = cash.filter((c) => c.date);

  return {
    as_of: book.today,
    ...Object.fromEntries(SUMMED.map((k) => [k, toNaira(sum[k])])),
    cash_received: toNaira(sum.collected + sum.credit + sum.retained + unlinked),
    unlinked: toNaira(unlinked),
    overdue_count: overdueCount,
    collected_this_month: thisMonth.amount,
    collected_this_month_count: thisMonth.count,
    collected_last_12_months: toNaira(monthlyCollected(book, 12, scope).reduce((s, m) => s + toKobo(m.amount), 0)),
    payments_count: cash.length,
    undated_count: undated.length,
    undated_amount: toNaira(undated.reduce((s, c) => s + c.kobo, 0)),
    first_payment_date: dated.length ? dated.reduce((min, c) => (c.date < min ? c.date : min), dated[0].date) : null,
    reservations_count: rows.filter((r) => !r.cancelled).length,
    holds_without_plan: holdsWithoutPlan,
    refunds_without_amount: book.refunds_without_amount,
    units: unitsByStatus(scope.repIds || scope.customerId || scope.reservationId ? [] : book.units, scope),
  };
}

// For a caller without financial.view: the counts and dates, never a naira figure.
const MONEY_KEYS = [...SUMMED, 'cash_received', 'unlinked', 'collected_this_month', 'collected_last_12_months', 'undated_amount'];
function redactSummary(summary) {
  const out = { ...summary };
  for (const k of MONEY_KEYS) out[k] = null;
  return out;
}

// ── Loading ────────────────────────────────────────────────────────────────
// Every read here is unbounded on purpose: the database client pages it in full
// (utils/pagedFetch.js), so a workspace past "Max rows" is never cut short.

const MISSING_TABLE = ['42P01', 'PGRST205'];
async function optionalRows(query) {
  const { data, error } = await query;
  if (error) {
    if (MISSING_TABLE.includes(error.code)) return [];
    throw error;
  }
  return data || [];
}
async function rowsOf(query) {
  const { data, error } = await query;
  if (error) throw error;
  return data || [];
}

async function load(orgId) {
  const { supabaseAdmin } = require('../middleware/orgContext'); // lazily: the arithmetic above needs no database
  const [reservations, payments, units, projects, closures, providerEvents] = await Promise.all([
    rowsOf(supabaseAdmin.from('re_reservations').select(`
      id, status, property_type, customer_id, sales_rep_id,
      re_units(project_id),
      re_installment_plans(*, re_installment_schedule(id, installment_number, due_date, amount_due, status, deleted_at))
    `).eq('organization_id', orgId)),
    rowsOf(supabaseAdmin.from('re_payments').select('*').eq('organization_id', orgId).is('voided_at', null)),
    rowsOf(supabaseAdmin.from('re_units').select('id, project_id, status, list_price').eq('organization_id', orgId)),
    rowsOf(supabaseAdmin.from('re_projects').select('id, name, total_units').eq('organization_id', orgId)),
    optionalRows(supabaseAdmin.from('re_reservation_closures')
      .select('reservation_id, to_status, outcome, closed_at').eq('organization_id', orgId)),
    optionalRows(supabaseAdmin.from('re_payment_provider_events')
      .select('payment_id, event_type, amount, currency').eq('organization_id', orgId)
      .eq('event_type', 'refund.processed')),
  ]);
  return {
    reservations: reservations.map((r) => ({ ...r, project_id: asArray(r.re_units)[0]?.project_id || null })),
    payments, units, projects, closures, providerEvents,
  };
}

// One buyer's book, without reading the whole workspace (the buyer panel).
async function loadCustomerBook(orgId, customerId, { now = new Date() } = {}) {
  const { supabaseAdmin } = require('../middleware/orgContext');
  const reservations = await rowsOf(supabaseAdmin.from('re_reservations').select(`
    id, status, property_type, customer_id, sales_rep_id,
    re_installment_plans(*, re_installment_schedule(id, installment_number, due_date, amount_due, status, deleted_at))
  `).eq('organization_id', orgId).eq('customer_id', customerId));
  const scheduleIds = reservations.flatMap((r) => asArray(r.re_installment_plans)
    .flatMap((p) => asArray(p.re_installment_schedule).map((row) => row.id)));
  const payments = [];
  for (let i = 0; i < scheduleIds.length; i += 100) {
    payments.push(...await rowsOf(supabaseAdmin.from('re_payments').select('*')
      .eq('organization_id', orgId).is('voided_at', null).in('schedule_id', scheduleIds.slice(i, i + 100))));
  }
  const ids = reservations.map((r) => r.id);
  const [closures, providerEvents] = ids.length ? await Promise.all([
    optionalRows(supabaseAdmin.from('re_reservation_closures')
      .select('reservation_id, to_status, outcome, closed_at').eq('organization_id', orgId).in('reservation_id', ids)),
    optionalRows(supabaseAdmin.from('re_payment_provider_events')
      .select('payment_id, event_type, amount, currency').eq('organization_id', orgId)
      .eq('event_type', 'refund.processed')),
  ]) : [[], []];
  return buildBook({ reservations, payments, closures, providerEvents }, { now });
}

// The overdue (or upcoming) installment rows of a list, with amount_due replaced by what is
// still owed on each after live part-payments, and nothing from a superseded plan or a
// cancelled reservation. For callers that need the rows themselves (the brief, the
// assistant), so their amounts add up to the same figures as every page.
async function netOwedRows(orgId, rows) {
  const { supabaseAdmin } = require('../middleware/orgContext');
  const kept = (rows || []).filter((row) => {
    const plan = row.re_installment_plans;
    return plan?.status !== 'superseded' && plan?.re_reservations?.status !== 'cancelled';
  });
  const paid = new Map();
  for (let i = 0; i < kept.length; i += 100) {
    const payments = await rowsOf(supabaseAdmin.from('re_payments').select('schedule_id, amount')
      .eq('organization_id', orgId).is('voided_at', null).in('schedule_id', kept.slice(i, i + 100).map((r) => r.id)));
    for (const p of payments) paid.set(p.schedule_id, (paid.get(p.schedule_id) || 0) + toKobo(p.amount));
  }
  return kept
    .map((row) => ({ ...row, amount_due: toNaira(Math.max(0, toKobo(row.amount_due) - (paid.get(row.id) || 0))) }))
    .filter((row) => row.amount_due > 0);
}

async function loadBook(orgId, { now = new Date() } = {}) {
  return buildBook(await load(orgId), { now });
}

module.exports = {
  buildBook, summarize, redactSummary, unitsByStatus, cashInScope, collectedBetween, monthlyCollected,
  refundsByPayment, refundedClosures, load, loadBook, loadCustomerBook, netOwedRows, MONEY_KEYS,
};
