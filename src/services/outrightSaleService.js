// outrightSaleService.js — everything that is specific to an outright sale.
//
// An outright sale is one lump sum due by a pay-by date (saleKind.js is the rule that says
// it is not an installment plan and can never be overdue). This file owns:
//
//   * the pay-by window — the workspace setting (7, 14 or 30 days) and the date a sale carries;
//   * the discount — a price below list needs a reason, and is recorded once, forever;
//   * the status of a sale (Awaiting payment / Part paid / Paid / Past pay-by date), computed
//     the same way for every screen that shows it;
//   * the pay-by sweep — when the date passes with a balance, a TASK for the rep and one for
//     collections, and nothing else. Never an email, a text, an escalation or a release of the
//     unit: whether to chase a cash buyer is a person's decision.
//
// The sweep and the status loaders read the same tables as everything else; they add no
// definition of "paid" or "due" of their own (overdueService owns the 18:00 cutoff, money.js
// the kobo arithmetic).

const { supabaseAdmin } = require('../middleware/orgContext');
const { auditSystem, audit } = require('./auditService');
const { lagosToday, overdueThroughDate } = require('./overdueService');
const { outrightStatus, isOutright } = require('./saleKind');
const { toKobo, toNaira } = require('../utils/money');
const { addDays, isBareDate } = require('../utils/lagosTime');
const { mapWithConcurrency } = require('../utils/concurrency');
const cfg = require('../config/outrightSale');

const SWEEP_CONCURRENCY = 8;
// PostgREST carries `in (...)` in the URL; a few hundred uuids is the safe ceiling.
const IN_CHUNK = 150;

const badRequest = (message, code) => Object.assign(new Error(message), { statusCode: 400, code });

const chunks = (list, size = IN_CHUNK) => {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
};

// Column or table not there yet (the migration has not been applied): the feature degrades to
// its defaults instead of failing a sale.
const isMissingSchema = (err) => Boolean(err) && ['42703', '42P01', 'PGRST204', 'PGRST205'].includes(err.code);

// ── The pay-by window ──────────────────────────────────────────────────────

function validatePayByDays(value) {
  const n = Number(value);
  if (!Number.isInteger(n) || !cfg.PAY_BY_DAY_OPTIONS.includes(n)) {
    throw badRequest(`outright_pay_by_days must be one of: ${cfg.PAY_BY_DAY_OPTIONS.join(', ')}.`, 'PAY_BY_DAYS_INVALID');
  }
  return n;
}

async function getPayByDays(orgId) {
  const { data, error } = await supabaseAdmin
    .from('re_org_settings').select('outright_pay_by_days').eq('organization_id', orgId).maybeSingle();
  if (error) {
    if (isMissingSchema(error)) return cfg.DEFAULT_PAY_BY_DAYS;
    throw error;
  }
  const n = Number(data?.outright_pay_by_days);
  return cfg.PAY_BY_DAY_OPTIONS.includes(n) ? n : cfg.DEFAULT_PAY_BY_DAYS;
}

// What the reservation form pre-fills. `today` is the Lagos day; the pay-by date is that many
// calendar days on.
async function getDefaults(orgId, { now = new Date() } = {}) {
  const payByDays = await getPayByDays(orgId);
  const today = lagosToday(now);
  return {
    pay_by_days: payByDays,
    pay_by_date: addDays(today, payByDays),
    today,
    pay_by_day_options: cfg.PAY_BY_DAY_OPTIONS,
    max_pay_by_days_ahead: cfg.MAX_PAY_BY_DAYS_AHEAD,
    discount_reasons: cfg.DISCOUNT_REASONS.map(({ code, label, requiresText }) => ({ code, label, requires_text: requiresText })),
    min_reason_text_length: cfg.MIN_REASON_TEXT_LENGTH,
  };
}

// The pay-by date for a new sale: what the person chose, or the workspace default. A pay-by
// date in the past would make the sale "past pay-by" the moment it was made.
async function resolvePayBy(orgId, requested, { now = new Date() } = {}) {
  const today = lagosToday(now);
  if (requested === undefined || requested === null || requested === '') {
    return addDays(today, await getPayByDays(orgId));
  }
  if (!isBareDate(requested)) throw badRequest('Pay by must be a date (YYYY-MM-DD).', 'PAY_BY_INVALID');
  if (requested < today) throw badRequest('Pay by cannot be in the past.', 'PAY_BY_IN_PAST');
  if (requested > addDays(today, cfg.MAX_PAY_BY_DAYS_AHEAD)) {
    throw badRequest(`Pay by cannot be more than ${cfg.MAX_PAY_BY_DAYS_AHEAD} days away. A longer arrangement is an installment plan.`, 'PAY_BY_TOO_FAR');
  }
  return requested;
}

async function setPayByDays(orgId, value) {
  const days = validatePayByDays(value);
  const { error } = await supabaseAdmin
    .from('re_org_settings').upsert({ organization_id: orgId, outright_pay_by_days: days }, { onConflict: 'organization_id' });
  if (error) throw error;
  return days;
}

// ── The discount ───────────────────────────────────────────────────────────

// Pure. Is the agreed price below the list price, and by how much? Kobo throughout; the
// percentage is to four places, from integers. A unit with no list price cannot be discounted.
function assessPrice({ listPrice, agreedPrice }) {
  if (listPrice === null || listPrice === undefined) return { discounted: false };
  const listKobo = toKobo(listPrice);
  const agreedKobo = toKobo(agreedPrice);
  if (!(listKobo > 0) || !(agreedKobo < listKobo)) return { discounted: false, list_price: toNaira(listKobo), agreed_price: toNaira(agreedKobo) };
  const discountKobo = listKobo - agreedKobo;
  return {
    discounted: true,
    list_price: toNaira(listKobo),
    agreed_price: toNaira(agreedKobo),
    discount_amount: toNaira(discountKobo),
    discount_percent: Math.round((discountKobo * 1_000_000) / listKobo) / 10_000,
  };
}

// Pure. A reason from the fixed list; "Other" needs the person's own words. Throws a 400.
function validateReason(input) {
  const code = String(input?.code ?? input?.discount_reason ?? '').trim();
  const reason = cfg.DISCOUNT_REASONS.find((r) => r.code === code);
  if (!code) {
    throw badRequest('This price is below the unit\'s list price. Choose a reason for the discount.', 'DISCOUNT_REASON_REQUIRED');
  }
  if (!reason) {
    throw badRequest(`discount_reason must be one of: ${cfg.DISCOUNT_REASONS.map((r) => r.code).join(', ')}.`, 'DISCOUNT_REASON_INVALID');
  }
  const text = String(input?.text ?? input?.discount_reason_text ?? '').trim();
  if (reason.requiresText && text.length < cfg.MIN_REASON_TEXT_LENGTH) {
    throw badRequest(`"${reason.label}" needs an explanation of at least ${cfg.MIN_REASON_TEXT_LENGTH} characters.`, 'DISCOUNT_REASON_TEXT_REQUIRED');
  }
  if (text.length > cfg.MAX_REASON_TEXT_LENGTH) {
    throw badRequest(`The explanation is limited to ${cfg.MAX_REASON_TEXT_LENGTH} characters.`, 'DISCOUNT_REASON_TEXT_TOO_LONG');
  }
  return { code: reason.code, label: reason.label, text: text || null };
}

// Writes the one discount row for a reservation and its audit entry. A failure throws: a
// discounted sale with no record of why must not exist, so the caller unwinds the sale.
async function recordDiscount(req, { reservationId, unitId, assessment, reason }) {
  const { data, error } = await supabaseAdmin.from('re_outright_discounts').insert({
    organization_id: req.orgId,
    reservation_id: reservationId,
    unit_id: unitId,
    list_price: assessment.list_price,
    agreed_price: assessment.agreed_price,
    discount_amount: assessment.discount_amount,
    discount_percent: assessment.discount_percent,
    reason_code: reason.code,
    reason_text: reason.text,
    approved_by: req.userId || null,
    approved_at: new Date().toISOString(),
  }).select().single();
  if (error) throw error;

  await audit(req, {
    action: 'reservation.discount_recorded',
    entityType: 're_reservations',
    entityId: reservationId,
    summary: `Outright sale priced ${assessment.discount_percent}% below list `
      + `(₦${assessment.agreed_price.toLocaleString('en-NG')} against ₦${assessment.list_price.toLocaleString('en-NG')}) — ${reason.label}`,
    metadata: {
      reservation_id: reservationId, unit_id: unitId,
      list_price: assessment.list_price, agreed_price: assessment.agreed_price,
      discount_amount: assessment.discount_amount, discount_percent: assessment.discount_percent,
      reason_code: reason.code, has_reason_text: Boolean(reason.text),
    },
  });
  return data;
}

// The discount on a reservation, scoped to the workspace (a reservation id from another
// workspace reads as "none"). Null if the table is not there yet or nothing was discounted.
async function getDiscount(orgId, reservationId) {
  const { data, error } = await supabaseAdmin
    .from('re_outright_discounts')
    .select('id, reservation_id, unit_id, list_price, agreed_price, discount_amount, discount_percent, reason_code, reason_text, approved_by, approved_at')
    .eq('organization_id', orgId).eq('reservation_id', reservationId).maybeSingle();
  if (error) {
    if (isMissingSchema(error)) return null;
    throw error;
  }
  return data ? presentDiscount(data, await approverNames([data])) : null;
}

function presentDiscount(row, approvers = new Map()) {
  const reason = cfg.DISCOUNT_REASONS.find((r) => r.code === row.reason_code);
  return {
    ...row,
    reason_label: reason ? reason.label : row.reason_code,
    approved_by_name: approvers.get(row.approved_by) || null,
  };
}

// Who set the price, by name. A person who has since left is simply unnamed.
async function approverNames(rows) {
  const ids = [...new Set(rows.map((r) => r.approved_by).filter(Boolean))];
  if (!ids.length) return new Map();
  const { data, error } = await supabaseAdmin.from('users').select('id, full_name, email').in('id', ids);
  if (error) return new Map();
  return new Map((data || []).map((u) => [u.id, u.full_name || u.email || null]));
}

// Several reservations at once, for the lists. Map<reservationId, discount>.
async function discountsFor(orgId, reservationIds) {
  const out = new Map();
  for (const ids of chunks([...new Set(reservationIds)])) {
    const { data, error } = await supabaseAdmin
      .from('re_outright_discounts')
      .select('id, reservation_id, unit_id, list_price, agreed_price, discount_amount, discount_percent, reason_code, reason_text, approved_by, approved_at')
      .eq('organization_id', orgId).in('reservation_id', ids);
    if (error) {
      if (isMissingSchema(error)) return out;
      throw error;
    }
    const approvers = await approverNames(data || []);
    for (const row of data || []) out.set(row.reservation_id, presentDiscount(row, approvers));
  }
  return out;
}

// ── The status of a sale ───────────────────────────────────────────────────

// Map<reservationId, outrightStatus> for the OUTRIGHT reservations among `reservations`
// ([{ id, property_type, status }]). Anything else is simply absent from the map. A cancelled
// reservation has no status; a completed one reads Paid.
async function statusesFor(orgId, reservations, { now = new Date() } = {}) {
  const out = new Map();
  const outright = (reservations || []).filter(isOutright);
  if (!outright.length) return out;
  const byId = new Map(outright.map((r) => [r.id, r]));

  const plans = [];
  for (const ids of chunks([...byId.keys()])) {
    const { data, error } = await supabaseAdmin
      .from('re_installment_plans')
      .select('id, reservation_id, status, re_installment_schedule(id, amount_due, due_date, status)')
      .eq('organization_id', orgId).eq('status', 'active').in('reservation_id', ids);
    if (error) throw error;
    plans.push(...(data || []));
  }

  const scheduleIds = plans.flatMap((p) => (p.re_installment_schedule || []).map((s) => s.id));
  const paidKobo = new Map();
  for (const ids of chunks(scheduleIds)) {
    const { data, error } = await supabaseAdmin
      .from('re_payments').select('schedule_id, amount')
      .eq('organization_id', orgId).is('voided_at', null).in('schedule_id', ids);
    if (error) throw error;
    for (const p of data || []) paidKobo.set(p.schedule_id, (paidKobo.get(p.schedule_id) || 0) + toKobo(p.amount));
  }

  for (const plan of plans) {
    const reservation = byId.get(plan.reservation_id);
    if (!reservation) continue;
    const rows = plan.re_installment_schedule || [];
    // The plan has exactly one row; a waived one is a debt the product has said is not owed.
    const row = rows.find((r) => r.status !== 'waived') || null;
    if (!row) { out.set(reservation.id, null); continue; }
    out.set(reservation.id, outrightStatus({
      amountDue: row.amount_due,
      paid: toNaira(paidKobo.get(row.id) || 0),
      payBy: row.due_date,
      now,
      cancelled: reservation.status === 'cancelled',
    }));
  }
  return out;
}

// A reservation row with its status attached, for any list.
async function attachStatuses(orgId, reservations, opts) {
  const statuses = await statusesFor(orgId, reservations, opts);
  for (const r of reservations || []) {
    if (isOutright(r)) r.outright_status = statuses.get(r.id) || null;
  }
  return reservations;
}

// The workspace's open outright sales by status — the dashboard card. `repIds` narrows to a
// Sales Executive's own book; `projectId` to one project. Counts always; money only when
// `withMoney` (Documentation sees no naira figure).
async function bookSummary(orgId, { repIds = null, projectId = null, withMoney = true, now = new Date() } = {}) {
  let query = supabaseAdmin
    .from('re_reservations')
    .select('id, property_type, status, sales_rep_id, re_units!inner(project_id)')
    .eq('organization_id', orgId)
    .eq('property_type', 'outright')
    .in('status', ['reserved', 'confirmed']);
  if (projectId) query = query.eq('re_units.project_id', projectId);
  if (repIds) query = query.in('sales_rep_id', repIds);
  const { data, error } = await query;
  if (error) throw error;

  const statuses = await statusesFor(orgId, data || [], { now });
  const summary = {};
  for (const key of Object.keys(cfg.OUTRIGHT_STATUS)) {
    if (key === 'paid') continue; // a paid sale is completed, not "open"
    summary[key] = { label: cfg.OUTRIGHT_STATUS[key].label, count: 0, balance: withMoney ? 0 : null };
  }
  for (const status of statuses.values()) {
    if (!status || !summary[status.key]) continue;
    summary[status.key].count += 1;
    if (withMoney) summary[status.key].balance = toNaira(toKobo(summary[status.key].balance) + toKobo(status.balance));
  }
  return summary;
}

// ── The pay-by sweep ───────────────────────────────────────────────────────
// Run by the daily job. For each outright sale whose pay-by date has passed (the same 18:00
// cutoff as everything else, so a sale due today is not "past" until 18:00) and that still has
// a balance, file two staff tasks, once:
//   * one for the rep who made the sale (assigned to them), if the sale has a rep;
//   * one for collections (unassigned — tasks carry no role, so the title names the team).
// "Once" is remembered by the task itself: a task with the same title in ANY status blocks a
// new one, so closing the task does not bring it back tomorrow, and running the job twice
// creates nothing. The pay-by date is in the title, so a sale whose date is later moved is a
// new occasion. It sends nothing to anyone and changes no reservation, unit or schedule row.

const money = (n) => `₦${Number(n || 0).toLocaleString('en-NG', { maximumFractionDigits: 2 })}`;

function taskTitles({ buyer, where, payBy }) {
  const tail = `${buyer} — ${where} (pay-by ${payBy})`;
  return {
    rep: `Outright sale past its pay-by date: ${tail}`,
    collections: `Collections — outright sale past its pay-by date: ${tail}`,
  };
}

async function sweepPastPayBy(orgId = null, { now = new Date() } = {}) {
  const through = overdueThroughDate(now);
  const today = lagosToday(now);

  let query = supabaseAdmin
    .from('re_installment_schedule')
    .select(`
      id, organization_id, due_date, amount_due, status,
      re_installment_plans!inner(
        id, status, reservation_id,
        re_reservations!inner(
          id, status, property_type, sales_rep_id,
          re_customers(full_name),
          re_units(unit_number, re_projects(name)),
          re_sales_reps(user_id)
        )
      )`)
    .in('status', ['pending', 'overdue'])
    .lte('due_date', through)
    .eq('re_installment_plans.status', 'active')
    .eq('re_installment_plans.re_reservations.property_type', 'outright')
    .in('re_installment_plans.re_reservations.status', ['reserved', 'confirmed']);
  if (orgId) query = query.eq('organization_id', orgId);

  const { data, error } = await query;
  if (error) throw error;
  // An archived branch has nobody to act on a task (workspaceState.js).
  const archived = data?.length
    ? await require('./workspaceState').archivedOrNone('re-outright-pay-by')
    : new Set();
  const rows = (data || []).filter((r) => !archived.has(r.organization_id));
  if (!rows.length) return { evaluated: 0, past_pay_by: 0, tasks_filed: 0 };

  // What each has paid so far, live payments only.
  const paidKobo = new Map();
  for (const ids of chunks(rows.map((r) => r.id))) {
    const { data: pays, error: payErr } = await supabaseAdmin
      .from('re_payments').select('schedule_id, amount').is('voided_at', null).in('schedule_id', ids);
    if (payErr) throw payErr;
    for (const p of pays || []) paidKobo.set(p.schedule_id, (paidKobo.get(p.schedule_id) || 0) + toKobo(p.amount));
  }

  let pastPayBy = 0;
  let tasksFiled = 0;

  await mapWithConcurrency(rows, SWEEP_CONCURRENCY, async (row) => {
    const balanceKobo = toKobo(row.amount_due) - (paidKobo.get(row.id) || 0);
    if (balanceKobo <= 0) return; // paid in full (the row has simply not been flipped yet)
    pastPayBy += 1;

    const plan = Array.isArray(row.re_installment_plans) ? row.re_installment_plans[0] : row.re_installment_plans;
    const reservation = Array.isArray(plan.re_reservations) ? plan.re_reservations[0] : plan.re_reservations;
    const buyer = reservation.re_customers?.full_name || 'Buyer';
    const where = [reservation.re_units?.re_projects?.name, reservation.re_units?.unit_number && `Unit ${reservation.re_units.unit_number}`]
      .filter(Boolean).join(' ') || 'unit';
    const payBy = String(row.due_date).slice(0, 10);
    const titles = taskTitles({ buyer, where, payBy });
    const orgOfRow = row.organization_id;
    const repUserId = reservation.re_sales_reps?.user_id || null;

    const wanted = [{ kind: 'collections', title: titles.collections, assignedTo: null }];
    if (repUserId) wanted.push({ kind: 'rep', title: titles.rep, assignedTo: repUserId });

    // Which of these already exist, in any status.
    const { data: existing, error: existingErr } = await supabaseAdmin
      .from('re_tasks').select('title')
      .eq('organization_id', orgOfRow).eq('related_reservation_id', reservation.id)
      .in('title', wanted.map((w) => w.title));
    if (existingErr) throw existingErr;
    const have = new Set((existing || []).map((t) => t.title));

    const notes = `${money(toNaira(balanceKobo))} is still to be paid on this outright sale. The pay-by date was `
      + `${payBy}. This is a cash sale, not a missed installment: nothing has been sent to the buyer and the unit is `
      + 'still held for them. Decide whether to follow up, extend the date or release the unit.';

    let filledHere = 0;
    for (const w of wanted) {
      if (have.has(w.title)) continue;
      const { error: insertErr } = await supabaseAdmin.from('re_tasks').insert({
        organization_id: orgOfRow,
        title: w.title,
        notes,
        due_date: today,
        assigned_to: w.assignedTo,
        related_reservation_id: reservation.id,
        source: 'ai',
      });
      if (insertErr) {
        // 23505: another run filed it between our check and our insert — exactly what must not duplicate.
        if (insertErr.code !== '23505') throw insertErr;
        continue;
      }
      filledHere += 1;
    }
    if (!filledHere) return;
    tasksFiled += filledHere;

    await auditSystem({
      orgId: orgOfRow,
      actorKind: 'system',
      action: 'outright.past_pay_by_flagged',
      entityType: 're_reservations',
      entityId: reservation.id,
      summary: `Outright sale is past its pay-by date (${payBy}) with a balance — ${filledHere} task(s) filed; nothing sent to the buyer`,
      metadata: { pay_by: payBy, balance: toNaira(balanceKobo), tasks: filledHere },
    });
  });

  return { evaluated: rows.length, past_pay_by: pastPayBy, tasks_filed: tasksFiled };
}

module.exports = {
  getPayByDays, getDefaults, resolvePayBy, setPayByDays, validatePayByDays,
  assessPrice, validateReason, recordDiscount, getDiscount, discountsFor,
  statusesFor, attachStatuses, bookSummary, sweepPastPayBy, taskTitles,
};
