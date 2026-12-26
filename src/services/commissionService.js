// commissionService.js — what each sales rep has earned, and on what.
//
// Nigerian property sales are commission-driven, and on installment sales the
// commission is usually paid PROGRESSIVELY: a slice of each payment as it
// lands, not a lump sum at reservation. A developer who paid full commission
// the day a unit was reserved, on a buyer who then defaulted at installment 3,
// has paid out money that never arrived. So the unit of accrual here is the
// PAYMENT, not the reservation.
//
// THREE DECISIONS WORTH KNOWING:
//
// 1. The rate is COPIED onto the commission row at accrual time. Raising a
//    rep's rate must not silently rewrite what they earned last quarter.
//
// 2. The rate itself comes from the RESERVATION (re_reservations.commission_rate,
//    migrations/020), not the rep's current re_sales_reps.commission_rate — it is
//    snapshotted once, when the reservation is created (routes/reservations.js),
//    so a rate change made between a reservation's creation and one of its later
//    installments does not change what that installment pays out. A deal sold at
//    5% keeps paying 5% for its whole life, restructures and rental renewals
//    included, since both keep the same reservation row. A reservation created
//    before migrations/020 (or with no snapshot for any other reason) falls back
//    to the rep's current rate, matching exactly what accrual did before this
//    existed.
//
// 3. `unique (payment_id)` in migrations/003 is the idempotency lock. The
//    payment path can be re-entered — a replayed Paystack webhook, a manual
//    re-record — without a rep being paid twice for the same money.

const { supabaseAdmin } = require('../middleware/orgContext');
const { isInstallmentPlan } = require('./saleKind');
const { lagosToday } = require('./overdueService');
const { lagosDateOf, monthStartOfDate, dateRangeBounds } = require('../utils/lagosTime');
const { auditSystem } = require('./auditService');
// AUDIT FIX (F7) — leaderboard's own "contracted" figure now reads contract
// value the same way restructureService.js itself defines it, rather than a
// restructured plan's raw total_amount (which is only the remaining
// BALANCE — see that file's own header).
const { contractValue } = require('./restructureService');
const escrow = require('./escrowService');
const { toKobo, toNaira } = require('../utils/money');

const round2 = (value) => Math.round(Number(value) * 100) / 100;
// One naira figure plus another, added in kobo (money.js) so a long running
// total never drifts: each step is exact, and round2 on the result is a no-op.
const addNaira = (a, b) => toNaira(toKobo(a || 0) + toKobo(b || 0));

// Called from paymentEvents after a payment lands. Never throws: a commission
// that failed to accrue is a reconcilable bookkeeping gap, while a payment
// that 500s because of one is lost money.
async function accrueForPayment({ orgId, payment, reservation, salesRep }) {
  try {
    if (!salesRep?.id) return { accrued: false, reason: 'no sales rep on the reservation' };

    const rate = Number(reservation.commission_rate ?? salesRep.commission_rate ?? 0);
    if (!(rate > 0)) return { accrued: false, reason: 'rep has no commission rate set' };

    // Capped at what was actually due, not the full amount transferred — a
    // buyer who sends ₦5m against a ₦500k installment should not pay the rep
    // commission on the ₦4.5m sitting as an unresolved credit.
    //
    // Audit C1-M7 (Phase 2 item 9, your ruling M7): money applied LATER from
    // that credit earns commission. A reallocation row (reallocated_from_payment_id)
    // used to be skipped outright, on the belief that its money had been accrued
    // on the payment it came from — but that payment's base is exactly the
    // line below, which leaves the credit out. So a buyer who prepaid three
    // installments in one transfer earned the rep commission on one. Now the
    // reallocation row accrues on what it applies (its amount less any credit
    // it leaves over in turn), on the reservation its installment belongs to.
    // Across a payment and every reallocation of its credit the bases add up to
    // the money actually applied, never more: each row's base leaves out exactly
    // the credit the next row spends, and one credit can be spent only once
    // (unique reallocated_from_payment_id, migrations/007). Kobo, not naira floats.
    const baseKobo = Math.max(0, toKobo(payment.amount || 0) - toKobo(payment.overpayment || 0));
    if (!(baseKobo > 0)) return { accrued: false, reason: 'payment has no amount' };
    const base = toNaira(baseKobo);
    const commissionAmount = toNaira(Math.round((baseKobo * rate) / 100));

    const { data, error } = await supabaseAdmin
      .from('re_commissions')
      .insert({
        organization_id: orgId,
        sales_rep_id: salesRep.id,
        reservation_id: reservation.id,
        payment_id: payment.id,
        rate,
        base_amount: base,
        amount: commissionAmount,
      })
      .select()
      .single();

    // 23505 = already accrued for this payment. That is the lock doing its
    // job, not an error.
    if (error?.code === '23505') return { accrued: false, reason: 'already accrued' };
    if (error) throw error;

    // No req in scope this deep in the payment pipeline (Paystack webhooks
    // land here with no HTTP request behind them at all) — auditSystem is the
    // form that takes an orgId directly rather than reading it off req.
    auditSystem({
      orgId,
      action: 'commission.accrued',
      entityType: 're_commissions',
      entityId: data.id,
      summary: `₦${commissionAmount.toLocaleString('en-NG')} commission accrued for ${salesRep.id} at ${rate}%`
        + (payment.reallocated_from_payment_id ? ' on credit applied from an earlier payment' : ''),
      metadata: {
        sales_rep_id: salesRep.id, reservation_id: reservation.id, payment_id: payment.id, rate, base_amount: base,
        ...(payment.reallocated_from_payment_id ? { applied_credit_from_payment_id: payment.reallocated_from_payment_id } : {}),
      },
    });

    return { accrued: true, commission: data };
  } catch (err) {
    console.warn('[commission] accrual failed:', err.message);
    return { accrued: false, reason: err.message };
  }
}

// Per-rep totals: what they have earned, what is still owed, what has been
// paid out. This is the number an admin team currently keeps in a spreadsheet
// and reconciles by hand every month.
async function summaryByRep(orgId, { from = null, to = null } = {}) {
  let query = supabaseAdmin
    .from('re_commissions')
    .select('sales_rep_id, amount, base_amount, status, created_at, re_sales_reps(id, commission_rate, active, users(id, full_name, email))')
    .eq('organization_id', orgId);

  if (from) query = query.gte('created_at', from);
  if (to) query = query.lte('created_at', to);

  const { data, error } = await query;
  if (error) throw error;

  const byRep = new Map();
  for (const row of data || []) {
    const rep = row.re_sales_reps;
    const key = row.sales_rep_id;
    const entry = byRep.get(key) || {
      sales_rep_id: key,
      name: rep?.users?.full_name || rep?.users?.email || 'Unassigned',
      email: rep?.users?.email || null,
      commission_rate: Number(rep?.commission_rate || 0),
      active: rep?.active !== false,
      earned: 0,
      accrued: 0,   // earned but not yet approved for payout
      approved: 0,  // approved, not yet paid
      paid: 0,
      collected_base: 0,
      entries: 0,
    };

    const amount = Number(row.amount || 0);
    if (row.status !== 'void') {
      entry.earned = addNaira(entry.earned, amount);
      entry.collected_base = addNaira(entry.collected_base, row.base_amount);
      entry.entries += 1;
      if (row.status === 'paid') entry.paid = addNaira(entry.paid, amount);
      else if (row.status === 'approved') entry.approved = addNaira(entry.approved, amount);
      else entry.accrued = addNaira(entry.accrued, amount);
    }

    byRep.set(key, entry);
  }

  return [...byRep.values()]
    .map((entry) => ({
      ...entry,
      earned: round2(entry.earned),
      accrued: round2(entry.accrued),
      approved: round2(entry.approved),
      paid: round2(entry.paid),
      outstanding: round2(addNaira(entry.accrued, entry.approved)),
      collected_base: round2(entry.collected_base),
    }))
    .sort((a, b) => b.earned - a.earned);
}

// A sales director's weekly-meeting screen: who is bringing in reservations,
// whose portfolio is going bad. Everything here already existed in the data —
// it had simply never been put on a page.
async function repPerformance(orgId, { now = new Date() } = {}) {
  const [reps, reservations, commissions] = await Promise.all([
    supabaseAdmin
      .from('re_sales_reps')
      .select('id, active, commission_rate, users(id, full_name, email)')
      .eq('organization_id', orgId),
    supabaseAdmin
      .from('re_reservations')
      .select(`
        id, sales_rep_id, status, created_at, property_type,
        re_units(list_price),
        re_installment_plans(
          status, total_amount,
          re_installment_schedule(status, amount_due)
        )`)
      .eq('organization_id', orgId),
    supabaseAdmin
      .from('re_commissions')
      .select('sales_rep_id, amount, status')
      .eq('organization_id', orgId),
  ]);

  for (const result of [reps, reservations, commissions]) {
    if (result.error) throw result.error;
  }

  // "This month" is the Lagos month, and a reservation's created_at is a UTC
  // timestamp: the day it belongs to is its LAGOS day (a deal logged at 00:30
  // Lagos on the 1st arrives as 23:30 UTC on the last).
  const monthStartIso = monthStartOfDate(lagosToday(now));

  const rows = (reps.data || []).map((rep) => {
    const mine = (reservations.data || []).filter((r) => r.sales_rep_id === rep.id);

    let overdueInstallments = 0;
    let overdueAmount = 0;
    let portfolioValue = 0;
    let collected = 0;
    const buyersAtRisk = new Set();

    for (const reservation of mine) {
      // AUDIT FIX (F6) — a restructured reservation has more than one
      // re_installment_plans row (the old one, superseded, plus the new
      // active one); [0] picked whichever happened to sort first rather
      // than the one that's actually still owed, silently mixing a paid-off
      // OLD plan's figures into "what this rep's book currently looks
      // like". Explicitly the active plan, or none if this reservation
      // hasn't been given one yet (falls back to the unit's list price
      // below, same as before).
      const plans = Array.isArray(reservation.re_installment_plans)
        ? reservation.re_installment_plans
        : [reservation.re_installment_plans].filter(Boolean);
      const plan = plans.find((p) => p?.status === 'active') || null;

      portfolioValue = addNaira(portfolioValue, plan?.total_amount || reservation.re_units?.list_price);

      const schedule = plan?.re_installment_schedule || [];
      for (const row of schedule) {
        if (row.status === 'paid') collected = addNaira(collected, row.amount_due);
        // A cash sale awaiting its pay-by date is not an overdue installment (saleKind.js).
        if (row.status === 'overdue' && isInstallmentPlan(reservation)) {
          overdueInstallments += 1;
          overdueAmount = addNaira(overdueAmount, row.amount_due);
          buyersAtRisk.add(reservation.id);
        }
      }
    }

    const earned = (commissions.data || [])
      .filter((c) => c.sales_rep_id === rep.id && c.status !== 'void')
      .reduce((sum, c) => addNaira(sum, c.amount), 0);

    return {
      sales_rep_id: rep.id,
      name: rep.users?.full_name || rep.users?.email || 'Unnamed rep',
      email: rep.users?.email || null,
      active: rep.active !== false,
      commission_rate: Number(rep.commission_rate || 0),
      reservations_total: mine.length,
      reservations_this_month: mine.filter((r) => (lagosDateOf(r.created_at) || '') >= monthStartIso).length,
      reservations_completed: mine.filter((r) => r.status === 'completed').length,
      reservations_cancelled: mine.filter((r) => r.status === 'cancelled').length,
      portfolio_value: round2(portfolioValue),
      collected: round2(collected),
      // The retention number: a rep who sells well and collects badly is a
      // different problem from one who does neither.
      collection_rate: portfolioValue > 0 ? Math.round((collected / portfolioValue) * 100) : 0,
      overdue_installments: overdueInstallments,
      overdue_amount: round2(overdueAmount),
      buyers_at_risk: buyersAtRisk.size,
      commission_earned: round2(earned),
    };
  });

  return rows.sort((a, b) => b.collected - a.collected);
}

// FEATURE — the sales rep leaderboard (Reports screen). Deliberately its own
// function rather than repPerformance with an extra parameter: this scopes
// EVERY figure on a rep's row — contracted value, collected, collection
// rate, default rate, commission earned — to the reservations they created
// inside the chosen period ("deals closed" this period), not their whole
// career book. "How is what you sold this quarter doing" is a different,
// more useful question on a leaderboard than "how is your portfolio doing
// all-time", which repPerformance already answers elsewhere.
//
// default_rate mirrors forecastService's org-wide default_rate_percent
// definition exactly (share of installments that have actually come due —
// paid or overdue — and were overdue), so a rep's number on this screen
// means the same thing as the org-wide figure on the forecast card.
async function leaderboard(orgId, { from = null, to = null, projectId = null } = {}) {
  let reservationsQuery = supabaseAdmin
    .from('re_reservations')
    .select(`
      id, sales_rep_id, created_at, property_type,
      re_units(list_price, project_id),
      re_installment_plans(
        status, total_amount, original_total_amount,
        re_installment_schedule(status, amount_due)
      )`)
    .eq('organization_id', orgId)
    .neq('status', 'cancelled');
  // The period is typed as calendar days (the Reports presets send a bare
  // 'YYYY-MM-01'); those are Lagos days, not midnight UTC.
  const bounds = dateRangeBounds(from, to);
  if (bounds.gte) reservationsQuery = reservationsQuery.gte('created_at', bounds.gte);
  if (bounds.lt) reservationsQuery = reservationsQuery.lt('created_at', bounds.lt);
  if (bounds.lte) reservationsQuery = reservationsQuery.lte('created_at', bounds.lte);

  const [reps, reservationsRes] = await Promise.all([
    supabaseAdmin
      .from('re_sales_reps')
      .select('id, active, users(id, full_name, email)')
      .eq('organization_id', orgId),
    reservationsQuery,
  ]);
  for (const result of [reps, reservationsRes]) {
    if (result.error) throw result.error;
  }

  // Filtered in JS rather than with a nested !inner filter: re_units here is
  // a to-one embed selected alongside plan data the rest of this function
  // already loops over, so narrowing the array once, up front, is simpler
  // than reshaping the select for one caller (the reports leaderboard card)
  // out of leaderboard's several.
  const allReservations = reservationsRes.data || [];
  const reservations = projectId
    ? allReservations.filter((r) => r.re_units && r.re_units.project_id === projectId)
    : allReservations;
  const reservationIds = reservations.map((r) => r.id);

  // Scoped to reservations already inside the period, via re_commissions'
  // own reservation_id (migrations/003) — a rep's commission_earned on this
  // screen only ever counts what was actually earned on the deals being
  // shown, never their whole career total.
  let commissions = [];
  if (reservationIds.length) {
    const { data, error } = await supabaseAdmin
      .from('re_commissions')
      .select('sales_rep_id, amount, status')
      .eq('organization_id', orgId)
      .in('reservation_id', reservationIds);
    if (error) throw error;
    commissions = data || [];
  }

  // "Of which in escrow", per rep: what a custodian still holds on this rep's
  // reservations, footnoting total_collected without changing it. Unreadable →
  // no footnote; it must not take the leaderboard down.
  const heldByReservation = new Map();
  try {
    const alloc = await escrow.escrowAllocationFor(orgId, {});
    for (const row of alloc.rows) {
      const entry = heldByReservation.get(row.reservation_id) || { matched: 0, total: 0 };
      entry.matched += row.outstanding_kobo - row.unmatched_kobo;
      entry.total += row.outstanding_kobo;
      heldByReservation.set(row.reservation_id, entry);
    }
  } catch (err) {
    console.warn('[leaderboard] could not read escrow position:', err.message);
  }

  const rows = (reps.data || []).map((rep) => {
    const mine = reservations.filter((r) => r.sales_rep_id === rep.id);
    const heldKobo = mine.reduce((n, r) => n + (heldByReservation.get(r.id)?.matched || 0), 0);

    let portfolioValue = 0;
    let collected = 0;
    let dueEvents = 0;
    let overdueEvents = 0;

    for (const reservation of mine) {
      const plans = Array.isArray(reservation.re_installment_plans)
        ? reservation.re_installment_plans
        : [reservation.re_installment_plans].filter(Boolean);
      const activePlan = plans.find((p) => p.status === 'active') || plans[0];

      // AUDIT FIX (F7) — contractValue() reads original_total_amount first,
      // so a restructured deal's true contract value is used here, not the
      // active plan's total_amount, which is only what's left to pay.
      portfolioValue = addNaira(portfolioValue, activePlan ? contractValue(activePlan) : reservation.re_units?.list_price);

      // AUDIT FIX (F7) — every plan this reservation has ever had, not just
      // the current one: a restructure supersedes the OLD plan but its paid
      // rows stay exactly as they happened (restructureService.js's own
      // header), and this rep's "collected"/default-rate figures were
      // silently dropping every installment paid before the restructure.
      for (const plan of plans) {
        for (const row of plan?.re_installment_schedule || []) {
          if (row.status === 'paid') {
            collected = addNaira(collected, row.amount_due);
            // The default rate is a rate of INSTALLMENTS paid late or not at all; a lump-sum
            // outright sale is money collected, but it is not an installment event (saleKind.js).
            if (isInstallmentPlan(reservation)) dueEvents += 1;
          } else if (row.status === 'overdue' && isInstallmentPlan(reservation)) { dueEvents += 1; overdueEvents += 1; }
        }
      }
    }

    const earned = commissions
      .filter((c) => c.sales_rep_id === rep.id && c.status !== 'void')
      .reduce((total, c) => addNaira(total, c.amount), 0);

    return {
      sales_rep_id: rep.id,
      name: rep.users?.full_name || rep.users?.email || 'Unnamed rep',
      active: rep.active !== false,
      deals_closed: mine.length,
      total_contracted: round2(portfolioValue),
      total_collected: round2(collected),
      // Footnote to total_collected, never part of it (escrowService).
      of_which_in_escrow: round2(heldKobo / 100),
      collection_rate: portfolioValue > 0 ? Math.round((collected / portfolioValue) * 100) : 0,
      default_rate: dueEvents > 0 ? Math.round((overdueEvents / dueEvents) * 100) : 0,
      commission_earned: round2(earned),
    };
  });

  return rows.sort((a, b) => b.total_collected - a.total_collected);
}

module.exports = { accrueForPayment, summaryByRep, repPerformance, leaderboard, round2 };
