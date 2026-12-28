// restructureService.js — renegotiating a payment plan without losing anything.
//
// A buyer misses three installments and the developer negotiates a revised
// schedule rather than cancelling: monthly to quarterly, a three-month
// moratorium, a longer tail. This happens constantly in Nigerian off-plan
// sales, and before this the only route through the product was to cancel the
// reservation and re-enter it — which threw away the payment history, the
// receipts' references, and the buyer's allocation.
//
// ── WHAT A RESTRUCTURE DOES ────────────────────────────────────────────────
//   1. reads how much has actually been paid against the current plan
//   2. creates a NEW plan for the REMAINING balance, on the new terms
//   3. marks the old plan 'superseded' and points it at the new one
//   4. waives the old plan's unpaid rows so they stop counting as owed
//   5. leaves every paid row and every payment exactly where it was
//
// ── WHY THE NEW PLAN'S TOTAL IS THE BALANCE, NOT THE CONTRACT ──────────────
// installmentService guarantees the schedule sums to the plan total to the
// kobo. That invariant is tested, load-bearing, and worth more than the
// convenience of keeping the contract value in `total_amount`. So the new plan
// covers only what is left, and the contract value survives in two columns:
//
//     original_total_amount = carried_amount_paid + total_amount
//
// Anything reporting contract value reads original_total_amount ?? total_amount
// (see contractValue below), so nothing has to know whether a plan has ever
// been restructured.
//
// ── WHY THE OLD ROWS ARE WAIVED, NOT DELETED ───────────────────────────────
// 'waived' is already in the schedule's status check constraint and is already
// excluded from every outstanding and overdue query. Deleting the rows would
// break the receipts that reference them. Waiving keeps the paper trail and
// stops the double count, which is exactly what is wanted.

const { supabaseAdmin } = require('../middleware/orgContext');
const { createPlanWithSchedule, buildSchedule } = require('./installmentService');
const { audit } = require('./auditService');
const outcomes = require('./outcomeService');
const decisionLedger = require('./decisionLedgerService');
const projectTimeline = require('./projectTimelineService');
const approvals = require('./approvalService');

const { toKobo, toNaira } = require('../utils/money');

// Decision Ledger — restructuring here is atomic (offer and completion in
// one call, this file's own SECTION 1 comment below); there is no separate
// "propose, buyer/owner accepts or declines" step to compare a recommendation
// against. Rather than skip the trigger or always record was_override:false,
// this asks a narrower, honest question instead: was the payment history
// actually calling for a restructure at the moment a human did one? A small,
// deterministic rule — same "explainable rules, no model call" style
// aiBrief.js's own fallback brief uses.
function computeRestructureRecommendation(overdueCount) {
  if (overdueCount >= 2) {
    return { action: 'restructure', reason: `${overdueCount} overdue installments on the current plan.` };
  }
  return { action: 'hold', reason: 'Fewer than 2 overdue installments — the payment history does not obviously call for a restructure.' };
}

// The contract value of a plan, restructured or not. One helper so reporting
// never has to branch on it.
const contractValue = (plan) =>
  Number(plan?.original_total_amount ?? plan?.total_amount ?? 0);

// ── Waived money ───────────────────────────────────────────────────────────
// A waived amount is never billed again. A restructure leaves it out of the new
// plan, so on a restructured plan what was waived before is the part of the
// contract that was neither carried as paid nor rescheduled. Derived, not stored.
function carriedWaivedKobo(plan) {
  if (plan?.original_total_amount === null || plan?.original_total_amount === undefined) return 0;
  if (plan.carried_amount_paid === null || plan.carried_amount_paid === undefined) return 0;
  return Math.max(0, toKobo(plan.original_total_amount) - toKobo(plan.carried_amount_paid) - toKobo(plan.total_amount));
}

// Everything waived on a contract: carried from earlier restructures, plus the
// unpaid part of the current plan's waived installments. A superseded plan's
// 'waived' rows were set aside by the restructure and are not counted here.
// paidByRow: Map of schedule id → kobo of live payments on that row.
function waivedKobo(plans, paidByRow = new Map()) {
  let kobo = 0;
  for (const plan of plans || []) {
    if (!plan || plan.status === 'superseded') continue;
    kobo += carriedWaivedKobo(plan);
    for (const row of plan.re_installment_schedule || []) {
      if (row.status === 'waived') kobo += Math.max(0, toKobo(row.amount_due) - (paidByRow.get(row.id) || 0));
    }
  }
  return kobo;
}

// Everything the restructure needs to know, and the same numbers the preview
// shows — so what an operator is shown is what actually happens.
async function assess(orgId, reservationId) {
  const { data: reservation, error } = await supabaseAdmin
    .from('re_reservations')
    .select(`
      id, status, property_type,
      re_customers(id, full_name),
      re_units(unit_number, list_price, project_id, re_projects(name)),
      re_installment_plans(
        id, status, total_amount, original_total_amount, carried_amount_paid,
        number_of_installments, frequency, start_date,
        re_installment_schedule(id, installment_number, due_date, amount_due, status)
      )`)
    .eq('id', reservationId)
    .eq('organization_id', orgId)
    .maybeSingle();

  if (error) throw error;
  if (!reservation) return { notFound: true };

  const plans = Array.isArray(reservation.re_installment_plans)
    ? reservation.re_installment_plans
    : [reservation.re_installment_plans].filter(Boolean);

  const current = plans.find((p) => p.status !== 'superseded');
  if (!current) {
    return { noPlan: true, reservation };
  }

  const schedule = current.re_installment_schedule || [];
  const scheduleIds = schedule.map((row) => row.id);

  // Paid is read from the PAYMENTS, not from row status: a part-paid row is
  // still 'pending' but its money is real and must be carried forward.
  //
  // reallocated_from_payment_id rows are excluded — same reasoning as
  // receiptService and portalService's identical calculation. A reallocated
  // row is the SAME money as its source payment, just moved onto a different
  // schedule row; counting both would double the credit whenever the source
  // and its reallocation target both fall on the plan being restructured,
  // understating exactly how much the buyer still owes by the moved amount.
  let paidKobo = 0;
  const paidByRow = new Map();
  if (scheduleIds.length) {
    // A failed read must stop here: read as "nothing paid", it would re-bill the whole contract.
    const { data: payments, error: payError } = await supabaseAdmin
      .from('re_payments')
      .select('schedule_id, amount, reallocated_from_payment_id')
      .in('schedule_id', scheduleIds)
      .is('voided_at', null);
    if (payError) throw payError;
    for (const p of payments || []) paidByRow.set(p.schedule_id, (paidByRow.get(p.schedule_id) || 0) + toKobo(p.amount));
    paidKobo = (payments || [])
      .filter((p) => !p.reallocated_from_payment_id)
      .reduce((sum, p) => sum + toKobo(p.amount), 0);
  }

  const contractKobo = toKobo(contractValue(current));
  // Carried forward includes anything a PREVIOUS restructure already carried,
  // or a second restructure would forget the first one's payments.
  const alreadyCarriedKobo = toKobo(current.carried_amount_paid);
  const totalPaidKobo = alreadyCarriedKobo + paidKobo;
  const waived = Math.min(waivedKobo([current], paidByRow), Math.max(0, contractKobo - totalPaidKobo));
  const remainingKobo = Math.max(0, contractKobo - totalPaidKobo - waived);

  return {
    reservation,
    current,
    schedule,
    paid_on_this_plan: toNaira(paidKobo),
    total_paid: toNaira(totalPaidKobo),
    contract_value: toNaira(contractKobo),
    waived: toNaira(waived),
    remaining: toNaira(remainingKobo),
    unpaid_rows: schedule.filter((r) => r.status !== 'paid').length,
    paid_rows: schedule.filter((r) => r.status === 'paid').length,
  };
}

// Credit a restructure has used up (pilot audit B4). The restructure carries each
// payment forward WHOLE, including any part above its installment, so that part is
// already inside the new plan's smaller total: offering it again would take it off
// the balance twice. Derived from the plan, so plans restructured before this rule
// are covered and no payment row is rewritten.
//
// Not used up: a payment recorded AFTER the restructure (a late card payment on an
// old installment was never carried), and anything on a rental, whose renewal
// supersedes a plan and carries nothing.
// → Set of the payment ids among `paymentIds` whose credit is spent.
async function creditUsedByRestructure(orgId, paymentIds) {
  if (!paymentIds.length) return new Set();
  const { data, error } = await supabaseAdmin
    .from('re_payments')
    .select('id, created_at, re_installment_schedule(re_installment_plans(status, restructured_at, re_reservations(property_type)))')
    .eq('organization_id', orgId)
    .in('id', paymentIds);
  // A failed read is not "not restructured": it would offer the credit again.
  if (error) throw error;
  return new Set((data || []).filter(carriedIntoNewPlan).map((p) => p.id));
}

function carriedIntoNewPlan(payment) {
  const plan = payment?.re_installment_schedule?.re_installment_plans;
  if (!plan || plan.status !== 'superseded') return false;
  if (plan.re_reservations?.property_type === 'rental') return false;
  if (!payment.created_at || !plan.restructured_at) return true;
  return Date.parse(payment.created_at) <= Date.parse(plan.restructured_at);
}

// `preview` builds the proposed schedule WITHOUT writing anything, so the
// operator sees the actual dates and amounts before agreeing them with a buyer
// on the phone. Same function that will build the real thing.
function preview(remaining, { numberOfInstallments, frequency, startDate }) {
  return buildSchedule({
    totalAmount: remaining,
    numberOfInstallments,
    frequency,
    startDate,
  });
}

async function restructure(req, reservationId, {
  numberOfInstallments,
  frequency = 'monthly',
  startDate,
  reason = null,
}) {
  const orgId = req.orgId;
  const state = await assess(orgId, reservationId);

  if (state.notFound) return { notFound: true };
  if (state.noPlan) {
    throw Object.assign(
      new Error('This reservation has no payment plan to restructure. Create one instead.'),
      { statusCode: 409 }
    );
  }
  if (state.remaining <= 0) {
    throw Object.assign(
      new Error('This plan is fully paid or waived — there is nothing left to reschedule.'),
      { statusCode: 409 }
    );
  }
  if (state.reservation.status === 'cancelled') {
    throw Object.assign(
      new Error('This reservation is cancelled. Reinstate it before restructuring the plan.'),
      { statusCode: 409 }
    );
  }
  // AUDIT FIX (F2) — an outright reservation always has a one-row plan due
  // immediately (paymentEvents.js: "An outright reservation always has a
  // one-row plan due immediately"), and full payment of that single row
  // triggers completeOutrightSale — reservation -> 'completed', unit ->
  // 'sold', allocation letter generated — all in the same request the
  // payment lands in. Restructuring that single row into an installment
  // plan mid-flight lets a lump-sum sale be spread out after the fact with
  // no path back: the unit can already be 'sold' by the time this runs, and
  // there is no rental-style renewal counterpart for "undo an outright
  // completion that shouldn't have happened yet." Blocked entirely, same as
  // rentals below.
  if (state.reservation.property_type === 'outright') {
    throw Object.assign(
      new Error('This is an outright sale. It cannot be restructured into an installment plan.'),
      { statusCode: 409 }
    );
  }
  // Rentals have their own renegotiation path (rentalService.renewTenancy)
  // for a reason: it deliberately carries forward NO balance or
  // original_total_amount, because a lease renewal is a fresh term, not a
  // renegotiation of a debt. Restructuring a rental through this path would
  // set both anyway, corrupting the monthly-rent figure everything else
  // derives from (total_amount / number_of_installments) and leaving
  // tenancy_end_date pointing at a date the new schedule no longer agrees
  // with.
  if (state.reservation.property_type === 'rental') {
    throw Object.assign(
      new Error('This is a rental. Use "Renew tenancy" instead of restructuring a lease term.'),
      { statusCode: 409 }
    );
  }

  const old = state.current;

  // Validate the new terms BEFORE touching anything, so a bad request cannot
  // leave a superseded plan with no replacement — which would read to the
  // dashboard as a buyer who owes nothing.
  preview(state.remaining, { numberOfInstallments, frequency, startDate });

  // The old plan goes first. The unique index allows only one ACTIVE plan per
  // reservation, so the new insert would be refused while the old one is still
  // active.
  const { error: supersedeError } = await supabaseAdmin
    .from('re_installment_plans')
    .update({
      status: 'superseded',
      restructured_at: new Date().toISOString(),
      restructure_reason: reason,
    })
    .eq('id', old.id)
    .eq('organization_id', orgId);
  if (supersedeError) throw supersedeError;

  // Unpaid rows stop being owed. Paid rows and their payments are untouched.
  //
  // Fetched WITH each row's own current status, not just its id — a rollback
  // below needs to restore each row to what it actually was. Blanket-setting
  // every waived row back to 'pending' would relabel one that was genuinely
  // 'overdue' before this attempt as merely pending, until the next sweep (up
  // to ~12 hours) quietly re-marks it — a real, if temporary, data regression
  // on the one path (a failed restructure) that is supposed to leave nothing
  // changed at all.
  const { data: toWaive, error: toWaiveError } = await supabaseAdmin
    .from('re_installment_schedule')
    .select('id, status')
    .eq('plan_id', old.id)
    .eq('organization_id', orgId)
    .in('status', ['pending', 'overdue']);
  if (toWaiveError) {
    await supabaseAdmin.from('re_installment_plans')
      .update({ status: 'active', restructured_at: null, restructure_reason: null }).eq('id', old.id);
    throw toWaiveError;
  }

  if (toWaive?.length) {
    const { error: waiveError } = await supabaseAdmin
      .from('re_installment_schedule')
      .update({ status: 'waived' })
      .in('id', toWaive.map((r) => r.id));
    if (waiveError) throw waiveError;
  }

  let created;
  let linked;
  try {
    created = await createPlanWithSchedule(orgId, {
      reservationId,
      totalAmount: state.remaining,
      numberOfInstallments,
      frequency,
      startDate,
    });

    // Record what the contract was and what has been paid into it, so the
    // new plan alone answers "how much did this buyer agree to, and how far
    // in are they" without walking the chain. Deliberately inside the SAME
    // try as the plan creation above: a failure here used to throw past the
    // rollback entirely, leaving a new plan that DOES exist but is missing
    // original_total_amount — which contractValue() reads as "never
    // restructured" and falls back to total_amount, the REMAINING balance
    // only. That silently understates the contract for as long as that plan
    // lives, exactly the class of financial drift this codebase does not
    // tolerate, so a failure here now unwinds exactly like a schedule-build
    // failure does.
    const { data: linkedRow, error: linkError } = await supabaseAdmin
      .from('re_installment_plans')
      .update({
        original_total_amount: state.contract_value,
        carried_amount_paid: state.total_paid,
      })
      .eq('id', created.plan.id)
      .eq('organization_id', orgId)
      .select()
      .single();
    if (linkError) throw linkError;
    linked = linkedRow;
  } catch (err) {
    // Put it back. A reservation whose only plan is superseded looks, to every
    // aggregate in the product, like a buyer with no obligations left — and a
    // new plan sitting there with no original_total_amount corrupts the
    // contract-value invariant for good, so both failure points unwind the
    // same way: undo the new plan entirely (it is seconds old and nobody has
    // ever seen it — same reasoning routes/reservations.js's own rollback
    // uses for a hard delete rather than a soft one), then restore the old
    // plan and its waived rows exactly as they were.
    if (created?.plan?.id) {
      await supabaseAdmin.from('re_installment_schedule').delete().eq('plan_id', created.plan.id);
      await supabaseAdmin.from('re_installment_plans').delete().eq('id', created.plan.id);
    }

    await supabaseAdmin
      .from('re_installment_plans')
      .update({ status: 'active', restructured_at: null, restructure_reason: null })
      .eq('id', old.id);

    if (toWaive?.length) {
      // Each row back to its OWN prior status — not a blanket 'pending'.
      await Promise.all(toWaive.map((row) =>
        supabaseAdmin.from('re_installment_schedule').update({ status: row.status }).eq('id', row.id)
      ));
    }
    throw err;
  }

  await supabaseAdmin
    .from('re_installment_plans')
    .update({ superseded_by: created.plan.id })
    .eq('id', old.id)
    .eq('organization_id', orgId);

  // A renegotiated schedule is a change to the commercial terms of a sale. It
  // is exactly the kind of thing a buyer later says they never agreed to.
  audit(req, {
    action: 'plan.restructured',
    entityType: 're_installment_plans',
    entityId: created.plan.id,
    summary: `Plan restructured for ${state.reservation.re_customers?.full_name || 'buyer'}: `
      + `₦${state.remaining.toLocaleString('en-NG')} over ${numberOfInstallments} ${frequency} installments `
      + `from ${startDate}${reason ? ` — ${reason}` : ''}`,
    metadata: {
      reservation_id: reservationId,
      superseded_plan_id: old.id,
      new_plan_id: created.plan.id,
      contract_value: state.contract_value,
      already_paid: state.total_paid,
      waived_amount: state.waived,
      rescheduled: state.remaining,
      waived_rows: toWaive?.length || 0,
      previous_terms: {
        number_of_installments: old.number_of_installments,
        frequency: old.frequency,
        start_date: old.start_date,
      },
      reason,
    },
  });

  // SECTION 7 (feature expansion) — longitudinal project timeline.
  if (state.reservation.re_units?.project_id) {
    await projectTimeline.logEvent(orgId, state.reservation.re_units.project_id, 'restructure', {
      reservation_id: reservationId, customer_id: state.reservation.re_customers?.id || null,
      customer_name: state.reservation.re_customers?.full_name || null,
      rescheduled_amount: state.remaining,
    });
  }

  // SECTION 1 (feature expansion) — outcome database. Offering and
  // completing a restructure is one atomic action in this product (there is
  // no separate "propose, buyer accepts/declines" step to hang
  // restructure_offered on by itself), so the action row is created and
  // closed as 'restructured' in the same call — attribution_method is
  // 'direct_source_link' via recordAction+closeBySource against the new
  // plan's own id, not a guess.
  if (state.reservation.re_customers?.id) {
    const restructureAction = await outcomes.recordAction(orgId, {
      customerId: state.reservation.re_customers.id,
      reservationId,
      actionType: 'restructure_offered',
      sourceEntityType: 're_installment_plans',
      sourceEntityId: created.plan.id,
    });
    if (restructureAction) {
      await outcomes.closeBySource(
        orgId, state.reservation.re_customers.id, 're_installment_plans', created.plan.id,
        { outcomeType: 'restructured' }
      );
    }

    // Decision Ledger — see computeRestructureRecommendation's own header
    // for why this asks "was the data calling for a restructure" rather than
    // literal propose-then-decline, which this product does not have.
    // state.schedule is the OLD plan's own schedule, fetched by assess()
    // before it was superseded above.
    const overdueCount = state.schedule.filter((row) => row.status === 'overdue').length;
    const recommendation = computeRestructureRecommendation(overdueCount);
    await decisionLedger.recordDecision(orgId, {
      customerId: state.reservation.re_customers.id,
      reservationId,
      projectId: state.reservation.re_units?.project_id || null,
      recommendationType: 'restructure',
      archtaRecommendation: { action: recommendation.action, reason: recommendation.reason, overdue_count: overdueCount },
      humanDecision: { action: 'restructured', user_id: req.userId },
      wasOverride: recommendation.action !== 'restructure',
    });
  }

  // PROMPT 8 — Unified Approval/Workflow Engine. Restructure has no
  // separate request/decide step (this file's own computeRestructureRecommendation
  // comment above, and migrations/092's header) — written already resolved,
  // the acting director/owner recorded as both requester and approver.
  await approvals.recordResolved(orgId, {
    requestType: 'restructure', entityType: 're_reservations', entityId: reservationId, actorUserId: req.userId,
  });

  return {
    plan: linked,
    schedule: created.schedule,
    superseded_plan_id: old.id,
    carried_amount_paid: state.total_paid,
    contract_value: state.contract_value,
    waived_rows: toWaive?.length || 0,
  };
}

module.exports = {
  assess, preview, restructure, contractValue, carriedWaivedKobo, waivedKobo,
  creditUsedByRestructure, carriedIntoNewPlan,
  // Exported for logic.test.js — pure, no database, directly unit-testable.
  computeRestructureRecommendation,
};
