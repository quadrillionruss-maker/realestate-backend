// promiseService.js — "I'll transfer on Friday", written down.
//
// This is the most ordinary feature in the product and one of the most
// valuable. A rep calls an overdue buyer; the buyer names a date. Today that
// answer lives in the rep's head or in a WhatsApp thread with their manager,
// and by the following Tuesday nobody remembers it. The follow-up does not
// happen, and the developer finds out a month later.
//
// A promise is a row with a date on it. That is enough for the morning sweep
// to notice that Friday came and went, and for the brief to say the thing that
// actually changes behaviour: not "Mrs Adeyemi is overdue" but "Mrs Adeyemi
// promised to pay by the 15th and hasn't — that is now three days past her own
// date, on top of two missed installments."
//
// One open promise per installment (unique partial index in migrations/003).
// A second call producing a new date supersedes the first rather than stacking
// — which is exactly what "he keeps promising" means operationally, and the
// count of superseded promises is the number worth looking at.

const { supabaseAdmin } = require('../middleware/orgContext');
const { overdueThroughDate } = require('./overdueService');
const { auditSystem } = require('./auditService');
const { parseNaira } = require('../utils/amount');
const { mapWithConcurrency } = require('../utils/concurrency');
const creditScore = require('./creditScoreService');
const outcomes = require('./outcomeService');
const decisionLedger = require('./decisionLedgerService');
const behavioralFingerprint = require('./behavioralFingerprintService');

const AUDIT_CONCURRENCY = 8;

const SELECT = `
  id, customer_id, promised_date, promised_amount, spoke_to, notes, status, resolved_at, created_at,
  re_installment_schedule(
    id, installment_number, due_date, amount_due, status,
    re_installment_plans(
      re_reservations(
        id,
        re_customers(id, full_name, phone, email),
        re_units(unit_number, re_projects(name))
      )
    )
  ),
  users:logged_by(full_name, email)`;

async function listPromises(orgId, { status = null, scheduleId = null, customerId = null } = {}) {
  let query = supabaseAdmin
    .from('re_payment_promises')
    .select(SELECT)
    .eq('organization_id', orgId)
    .order('promised_date', { ascending: true });

  if (status) query = query.eq('status', status);
  if (scheduleId) query = query.eq('schedule_id', scheduleId);
  if (customerId) query = query.eq('customer_id', customerId);

  const { data, error } = await query;
  if (error) throw error;
  return data || [];
}

// Supersedes any promise already open on the same installment, so the row that
// remains is always the buyer's latest word.
async function logPromise(orgId, { scheduleId, promisedDate, promisedAmount, spokeTo, notes, loggedBy }) {
  if (!scheduleId) throw badRequest('schedule_id is required');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(promisedDate || ''))) {
    throw badRequest('promised_date must be YYYY-MM-DD');
  }
  // The amount is optional ("she'll pay on Friday"), but if one is given it follows the one rule.
  promisedAmount = parseNaira(promisedAmount, { field: 'promised_amount', required: false });

  const { data: schedule } = await supabaseAdmin
    .from('re_installment_schedule')
    .select('id, re_installment_plans(re_reservations(id, customer_id))')
    .eq('id', scheduleId)
    .eq('organization_id', orgId)
    .maybeSingle();
  if (!schedule) throw Object.assign(new Error('Installment not found'), { statusCode: 404 });

  const customerId = schedule.re_installment_plans?.re_reservations?.customer_id || null;
  const reservationId = schedule.re_installment_plans?.re_reservations?.id || null;

  const { data: superseded } = await supabaseAdmin
    .from('re_payment_promises')
    .update({ status: 'cancelled', resolved_at: new Date().toISOString() })
    .eq('organization_id', orgId)
    .eq('schedule_id', scheduleId)
    .eq('status', 'open')
    .select('id');

  const { data, error } = await supabaseAdmin
    .from('re_payment_promises')
    .insert({
      organization_id: orgId,
      schedule_id: scheduleId,
      customer_id: customerId,
      promised_date: promisedDate,
      promised_amount: promisedAmount ?? null,
      spoke_to: spokeTo || null,
      notes: notes || null,
      logged_by: loggedBy || null,
    })
    .select(SELECT)
    .single();
  if (error) throw error;

  // SECTION 1 (feature expansion) — outcome database. This promise IS the
  // action; source_entity_id lets sweepBrokenPromises/resolvePromise below
  // close this exact row later without any guessing about which action a
  // resolved promise belongs to.
  if (customerId) {
    await outcomes.recordAction(orgId, {
      customerId, reservationId, actionType: 'promise_recorded',
      sourceEntityType: 're_payment_promises', sourceEntityId: data.id,
    });
    // Decision Ledger — a promise is a real response to whatever
    // recommendation is still open for this buyer (a collections contact, a
    // restructure); closes it as 'promised' rather than leaving it open
    // until the 30-day sweep wrongly marks it 'ignored'.
    await decisionLedger.closeOutcome(orgId, customerId, { outcomeType: 'promised' });
  }

  return { promise: data, superseded: superseded?.length || 0 };
}

async function resolvePromise(orgId, promiseId, status) {
  if (!['kept', 'broken', 'cancelled'].includes(status)) {
    throw badRequest('status must be kept, broken or cancelled');
  }

  const { data, error } = await supabaseAdmin
    .from('re_payment_promises')
    .update({ status, resolved_at: new Date().toISOString() })
    .eq('id', promiseId)
    .eq('organization_id', orgId)
    .select(SELECT)
    .maybeSingle();
  if (error) throw error;

  // SECTION 3 — a manually resolved promise (kept or broken; 'cancelled' is
  // neither, so left alone) is exactly the "promise resolution" the credit
  // score's promise-reliability dimension is meant to catch.
  if (data?.customer_id && (status === 'kept' || status === 'broken')) {
    await creditScore.recompute(orgId, data.customer_id);
    // SECTION 2 (feature expansion) — behavioral fingerprint. Promise
    // reliability moves on every resolution, same trigger as the credit
    // score line above.
    await behavioralFingerprint.recompute(orgId, data.customer_id);
    // SECTION 1 (feature expansion) — outcome database. 'cancelled' (the
    // buyer walked the date back on a later call) is neither kept nor
    // broken and closes nothing here — the same row is left open for
    // whatever the buyer does next, or for the no-response sweep.
    await outcomes.closeBySource(orgId, data.customer_id, 're_payment_promises', promiseId, {
      outcomeType: status === 'kept' ? 'promised_kept' : 'promised_broken',
    });
  }

  return data;
}

// Run every morning before the brief. A promise whose date has passed with the
// installment still unpaid is broken — and a broken promise is a stronger
// signal than an overdue date, because the buyer chose the date themselves.
async function sweepBrokenPromises(orgId = null) {
  // The same 18:00 Lagos cutoff the installments use. A buyer who said "I'll
  // pay Friday" has until close of business Friday, not until Friday began —
  // and a promise judged on a different clock from the installment it covers
  // would produce "promise broken" beside "payment not yet due".
  const cutoff = overdueThroughDate();

  let query = supabaseAdmin
    .from('re_payment_promises')
    .select('id, organization_id, schedule_id, promised_date, customer_id, re_installment_schedule(status)')
    .eq('status', 'open')
    .is('deleted_at', null)
    .lte('promised_date', cutoff);
  if (orgId) query = query.eq('organization_id', orgId);

  const { data, error } = await query;
  if (error) throw error;

  // A promise on an installment that has since been paid is kept, not broken,
  // even if the payment path never saw the promise (a payment recorded against
  // a different installment, a manual status change).
  const broken = [];
  const kept = [];
  for (const row of data || []) {
    (row.re_installment_schedule?.status === 'paid' ? kept : broken).push(row);
  }

  const now = new Date().toISOString();

  if (kept.length) {
    await supabaseAdmin
      .from('re_payment_promises')
      .update({ status: 'kept', resolved_at: now })
      .in('id', kept.map((row) => row.id));
  }

  if (broken.length) {
    await supabaseAdmin
      .from('re_payment_promises')
      .update({ status: 'broken', resolved_at: now })
      .in('id', broken.map((row) => row.id));

    // The status update above is already one bulk write for every broken
    // promise; these audit entries are still one row each, so they at least
    // don't wait on one another — a portfolio with a bad week for collections
    // can break dozens of promises in one sweep.
    await mapWithConcurrency(broken, AUDIT_CONCURRENCY, (row) => auditSystem({
      orgId: row.organization_id,
      actorKind: 'system',
      action: 'promise.broken',
      entityType: 're_payment_promises',
      entityId: row.id,
      summary: `Promise to pay by ${row.promised_date} was not kept`,
      metadata: { schedule_id: row.schedule_id, promised_date: row.promised_date },
    }));
  }

  // SECTION 1 (feature expansion) — outcome database. Same closeBySource
  // path resolvePromise's manual "Mark kept"/"Cancel promise" uses — a
  // promise closed by this sweep and one closed by a human produce the
  // exact same shape of outcome row, whichever path got there first.
  await mapWithConcurrency(kept, AUDIT_CONCURRENCY, (row) => row.customer_id
    ? outcomes.closeBySource(row.organization_id, row.customer_id, 're_payment_promises', row.id, { outcomeType: 'promised_kept' })
    : Promise.resolve());
  await mapWithConcurrency(broken, AUDIT_CONCURRENCY, (row) => row.customer_id
    ? outcomes.closeBySource(row.organization_id, row.customer_id, 're_payment_promises', row.id, { outcomeType: 'promised_broken' })
    : Promise.resolve());

  // SECTION 3 — every promise this sweep just resolved (kept or broken)
  // changed that buyer's promise-reliability dimension. One recompute per
  // buyer, not per promise: a buyer with two promises resolved in the same
  // sweep only needs their score settled once, on the final state.
  const affected = new Map();
  for (const row of [...kept, ...broken]) {
    if (row.customer_id) affected.set(row.customer_id, row.organization_id);
  }
  await mapWithConcurrency([...affected.entries()], AUDIT_CONCURRENCY,
    ([customerId, orgId]) => creditScore.recompute(orgId, customerId));
  // SECTION 2 (feature expansion) — behavioral fingerprint. Same one-per-
  // buyer batching as the credit score recompute just above.
  await mapWithConcurrency([...affected.entries()], AUDIT_CONCURRENCY,
    ([customerId, orgId]) => behavioralFingerprint.recompute(orgId, customerId));

  return { broken: broken.length, kept: kept.length };
}

// Fed to the brief so the AI can say "promised the 15th, still nothing"
// instead of repeating a due date the buyer has already acknowledged.
async function openAndBrokenForBrief(orgId) {
  const { data, error } = await supabaseAdmin
    .from('re_payment_promises')
    .select(`
      promised_date, promised_amount, status, spoke_to,
      re_installment_schedule(installment_number, amount_due,
        re_installment_plans(re_reservations(re_customers(full_name))))`)
    .eq('organization_id', orgId)
    .in('status', ['open', 'broken'])
    .order('promised_date', { ascending: true })
    .limit(40);
  if (error) throw error;

  return (data || []).map((row) => ({
    customer_name: row.re_installment_schedule?.re_installment_plans
      ?.re_reservations?.re_customers?.full_name || 'Unknown buyer',
    promised_date: row.promised_date,
    promised_amount: row.promised_amount != null
      ? Number(row.promised_amount)
      : Number(row.re_installment_schedule?.amount_due || 0),
    status: row.status,
    spoke_to: row.spoke_to || null,
  }));
}

const badRequest = (message) => Object.assign(new Error(message), { statusCode: 400 });

module.exports = {
  listPromises,
  logPromise,
  resolvePromise,
  sweepBrokenPromises,
  openAndBrokenForBrief,
};
