// paystackEventService.js — refunds and disputes Paystack reports after a charge
// (pre-pilot audit C3-M2, migrations/127).
//
// The webhook used to act on charge.success alone. A refund made from the
// Paystack dashboard, or a buyer's chargeback, left Archta saying the money was
// received, the installment paid and the commission earned.
//
// The ruling, and what this file does:
//   * record the event   — one re_payment_provider_events row per distinct event
//                          (a redelivery is the same row, so it is a no-op);
//   * flag the payment    — re_payments.provider_status, derived in SQL from every
//                          event for the payment's reference (re_record_provider_event);
//   * file an owner task  — once per event, assigned to the workspace owner, linked
//                          to the reservation, saying what Paystack reported and
//                          what a person may want to do about it;
//   * NEVER void, never change an installment or a commission. Whether the money
//     really left the account, and what the sale does next, is a person's call.
//
// Only refund.processed and charge.dispute.create / .remind / .resolve are handled.
// The payload's customer block (name, email) and card details are never read.
//
// Paystack payload fields read (from Paystack's published webhook examples — not
// yet checked against a live delivery; staging has no Paystack account):
//   refund.processed         data.transaction_reference, data.refund_reference, data.id,
//                            data.amount (kobo), data.currency, data.status
//   charge.dispute.*         data.id, data.transaction.reference, data.refund_amount
//                            (kobo), data.transaction.amount, data.currency, data.status,
//                            data.resolution, data.dueAt / data.due_at
// Every read tolerates the field being absent.
//
// Test mode: a delivery with data.domain === 'test' is ignored when NODE_ENV is
// production (refuseTestModeEvent), for every event type, charge.success included.

const env = require('../config/env');
const { supabaseAdmin } = require('../middleware/orgContext');
const { auditSystem } = require('./auditService');
const { toKobo, toNaira } = require('../utils/money');
const { lagosDateOf } = require('../utils/lagosTime');
const { lagosToday } = require('./overdueService');
const { isRealEstateReference, parseInstallmentReference } = require('./paystackService');

const REFUND_EVENTS = new Set(['refund.processed']);
const DISPUTE_EVENTS = new Set(['charge.dispute.create', 'charge.dispute.remind', 'charge.dispute.resolve']);
const HANDLED_EVENTS = new Set([...REFUND_EVENTS, ...DISPUTE_EVENTS]);

const MAX_KEY = 200;
const MAX_TEXT = 64;

// PostgREST PGRST202 / Postgres 42883: migrations/127 has not been applied.
function isMissingFunction(err) {
  return err?.code === 'PGRST202' || err?.code === '42883';
}

function inProduction() {
  return env.nodeEnv === 'production';
}

// A test-mode delivery reaching a production server is refused, whatever it says.
function refuseTestModeEvent(event) {
  return inProduction() && String(event?.data?.domain || '').toLowerCase() === 'test';
}

function cleanText(value, max = MAX_TEXT) {
  if (value === null || value === undefined) return null;
  const s = String(value).trim();
  return s ? s.slice(0, max) : null;
}

// Paystack amounts are kobo integers. Anything that is not a non-negative
// integer is "unknown", never a guess.
function koboToNaira(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || !Number.isInteger(n)) return null;
  return toNaira(n);
}

function isoOrNull(value) {
  if (!value) return null;
  const t = Date.parse(value);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

// Reads what this file needs from a refund or dispute event. Pure. null for an
// event this file does not handle, or one with no transaction reference.
function describeEvent(event) {
  const type = event?.event;
  if (!HANDLED_EVENTS.has(type)) return null;
  const data = event?.data || {};
  const tx = data.transaction && typeof data.transaction === 'object' ? data.transaction : {};
  const reference = cleanText(data.transaction_reference || tx.reference || data.reference, MAX_KEY);
  if (!reference) return null;

  const currencyRaw = cleanText(data.currency || tx.currency, 8);
  const currency = currencyRaw && /^[A-Za-z]{3}$/.test(currencyRaw) ? currencyRaw.toUpperCase() : null;
  const status = cleanText(data.status);
  const resolution = cleanText(data.resolution);

  if (REFUND_EVENTS.has(type)) {
    const refundId = cleanText(data.refund_reference || data.id, 80);
    const amount = koboToNaira(data.amount);
    // Without a refund id, the reference and amount identify it: two refunds of
    // the same amount on one charge would then read as one (flagged in the report).
    const key = refundId
      ? `refund:${refundId}`
      : `refund:${reference}:${amount === null ? 'unknown' : toKobo(amount)}`;
    return {
      kind: 'refund', eventType: type, reference, amount, currency, status, resolution: null,
      dueAt: null, refundId, disputeId: null, eventKey: key.slice(0, MAX_KEY),
    };
  }

  const disputeId = cleanText(data.id, 80);
  const amount = koboToNaira(data.refund_amount ?? tx.amount);
  const key = `dispute:${disputeId || reference}:${type}:${status || ''}:${resolution || ''}`;
  return {
    kind: 'dispute', eventType: type, reference, amount, currency, status, resolution,
    dueAt: isoOrNull(data.dueAt || data.due_at), refundId: null, disputeId, eventKey: key.slice(0, MAX_KEY),
  };
}

function nairaText(amount, currency) {
  if (amount === null || amount === undefined) return 'an amount Paystack did not state';
  const figure = Number(amount).toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return currency && currency !== 'NGN' ? `${currency} ${figure}` : `₦${figure}`;
}

// The owner task for one event: title (also the dedupe key, so it names the
// event) and notes. Pure. `paymentId` null = no payment recorded for the reference.
function taskFor(desc, { paymentId = null, paymentVoided = false } = {}) {
  const money = nairaText(desc.amount, desc.currency);
  const ref = desc.reference;
  const unchanged = paymentId
    ? 'Archta has not changed anything: the payment still counts as received, its installment still reads as paid and any commission on it stands.'
    : 'Archta has no recorded payment for this Paystack reference, so nothing in the buyer\'s account was ever credited for it. Check the buyer\'s balance.';
  const voidHow = paymentVoided
    ? 'The payment was already voided in Archta.'
    : 'If the money has left your account, void the payment in Payments → History and give the refund as the reason: that reopens the installment and voids the commission. If only part went back, void it and record what you kept as a new payment.';

  if (desc.kind === 'refund') {
    return {
      title: `Paystack refund — ${money} on ${ref}${desc.refundId ? ` (refund ${desc.refundId})` : ''}`,
      notes: [
        `Paystack reports a refund of ${money} processed on this card payment (reference ${ref}).`,
        unchanged,
        paymentId ? voidHow : '',
      ].filter(Boolean).join('\n\n'),
      dueDate: null,
    };
  }

  const due = desc.dueAt ? lagosDateOf(desc.dueAt) : null;
  if (desc.eventType === 'charge.dispute.resolve') {
    const res = String(desc.resolution || '').toLowerCase();
    if (res === 'merchant-accepted') {
      return {
        title: `Paystack dispute lost — ${money} returned to the buyer on ${ref}`,
        notes: [
          `Paystack resolved the buyer's dispute on this card payment (reference ${ref}) in the buyer's favour: ${money} goes back to them.`,
          unchanged,
          paymentId ? voidHow : '',
        ].filter(Boolean).join('\n\n'),
        dueDate: null,
      };
    }
    if (res === 'declined') {
      return {
        title: `Paystack dispute won — ${ref}`,
        notes: [
          `Paystack declined the buyer's dispute on this card payment (reference ${ref}): the money stays with you.`,
          'Nothing in Archta needs to change. Close this task once you have read it.',
        ].join('\n\n'),
        dueDate: null,
      };
    }
    return {
      title: `Paystack dispute resolved (${desc.resolution || 'no resolution given'}) — ${ref}`,
      notes: [
        `Paystack reports the dispute on this card payment (reference ${ref}) as resolved${desc.resolution ? `, resolution "${desc.resolution}"` : ''}. Check in your Paystack dashboard whether the money went back to the buyer.`,
        unchanged,
        paymentId ? voidHow : '',
      ].filter(Boolean).join('\n\n'),
      dueDate: null,
    };
  }

  const respond = due
    ? `Respond in your Paystack dashboard by ${due} with the receipt, the allocation letter or other proof of the sale, or Paystack may decide for the buyer.`
    : 'Respond in your Paystack dashboard with the receipt, the allocation letter or other proof of the sale, or Paystack may decide for the buyer.';
  if (desc.eventType === 'charge.dispute.remind') {
    return {
      title: `Paystack dispute still awaiting your response — ${ref}${desc.disputeId ? ` (dispute ${desc.disputeId})` : ''}`,
      notes: [`Paystack is reminding you about the buyer's dispute of ${money} on this card payment (reference ${ref}).`, respond, unchanged].join('\n\n'),
      dueDate: due,
    };
  }
  return {
    title: `Paystack dispute opened — ${money} on ${ref}${desc.disputeId ? ` (dispute ${desc.disputeId})` : ''}`,
    notes: [`A buyer has disputed ${money} on this card payment with their bank (reference ${ref}).`, respond, unchanged].join('\n\n'),
    dueDate: due,
  };
}

async function workspaceOwnerId(orgId) {
  const { data, error } = await supabaseAdmin.from('teams').select('owner_id').eq('id', orgId).maybeSingle();
  if (error) throw error;
  // A solo workspace has no teams row: its organization_id IS the owner's user id.
  return data?.owner_id || orgId;
}

// Files the task unless one with this title already exists in ANY status (a done
// or dismissed task still means a person has seen it), the reconciliation rule.
// Returns true when this call filed it. Throws on a read or write failure, so the
// webhook answers 500 and Paystack delivers again.
async function ensureOwnerTask(orgId, reservationId, task) {
  const { data: existing, error: readErr } = await supabaseAdmin
    .from('re_tasks').select('id').eq('organization_id', orgId).eq('source', 'ai').eq('title', task.title).limit(1);
  if (readErr) throw readErr;
  if (existing && existing.length) return false;

  const { error } = await supabaseAdmin.from('re_tasks').insert({
    organization_id: orgId,
    assigned_to: await workspaceOwnerId(orgId),
    related_reservation_id: reservationId,
    title: task.title,
    notes: task.notes,
    due_date: task.dueDate || lagosToday(),
    source: 'ai',
  });
  if (error) {
    if (error.code === '23505') return false; // another delivery filed it a moment ago
    throw error;
  }
  return true;
}

const STATUS_WORDS = {
  refunded: 'refunded in full',
  partially_refunded: 'partly refunded',
  disputed: 'disputed',
  dispute_won: 'dispute won',
  dispute_lost: 'dispute lost',
  dispute_resolved: 'dispute resolved',
};

// One verified event. Returns what happened; throws on a failure worth a retry.
//   { owned:false, outcome:'unhandled'|'not_ours' }
//   { owned:true,  outcome:'unparseable'|'unknown_schedule'|'org_mismatch' }
//   { owned:true,  outcome:'recorded'|'duplicate'|'recorded_without_127', orgId, ... }
async function handleProviderEvent(event, verification = null) {
  const desc = describeEvent(event);
  if (!desc) return { owned: false, outcome: 'unhandled' };
  if (!isRealEstateReference(desc.reference)) return { owned: false, outcome: 'not_ours' };

  const parsed = parseInstallmentReference(desc.reference);
  if (!parsed) return { owned: true, outcome: 'unparseable' };

  const { data: schedule, error: scheduleErr } = await supabaseAdmin
    .from('re_installment_schedule')
    .select('id, organization_id, re_installment_plans(reservation_id)')
    .eq('id', parsed.scheduleId)
    .maybeSingle();
  if (scheduleErr) throw scheduleErr;
  const plan = Array.isArray(schedule?.re_installment_plans) ? schedule.re_installment_plans[0] : schedule?.re_installment_plans;
  if (!schedule || !plan?.reservation_id) return { owned: true, outcome: 'unknown_schedule' };

  // Same binding as charge.success (settlePaystackCharge): a workspace's own key
  // proves the sender holds THAT workspace's secret, nothing about another's.
  const orgId = schedule.organization_id;
  const matchedOrgId = verification?.matchedOrgId ?? null;
  if (matchedOrgId && matchedOrgId !== orgId) return { owned: true, outcome: 'org_mismatch' };
  const reservationId = plan.reservation_id;

  const { data: payment, error: paymentErr } = await supabaseAdmin
    .from('re_payments')
    .select('id, voided_at')
    .eq('organization_id', orgId)
    .eq('paystack_reference', desc.reference)
    .maybeSingle();
  if (paymentErr) throw paymentErr;

  let outcome;
  let inserted = false;
  let providerStatus = null;
  let previousStatus = null;
  const { data: rpcData, error: rpcErr } = await supabaseAdmin.rpc('re_record_provider_event', {
    p_org_id: orgId,
    p_reservation_id: reservationId,
    p_payment_id: payment?.id || null,
    p_event_type: desc.eventType,
    p_event_key: desc.eventKey,
    p_reference: desc.reference,
    p_amount: desc.amount,
    p_currency: desc.currency,
    p_event_status: desc.status,
    p_resolution: desc.resolution,
    p_due_at: desc.dueAt,
  });
  if (rpcErr && isMissingFunction(rpcErr)) {
    // Before migrations/127: nothing to record the event in and no column to
    // flag. The owner task (deduplicated by its title) and the audit entry are
    // still written, so the refund or dispute is not silent.
    console.warn('[paystack-events] re_record_provider_event missing — apply migrations/127; filing the task only');
    outcome = 'recorded_without_127';
  } else if (rpcErr) {
    throw rpcErr;
  } else {
    const result = Array.isArray(rpcData) ? rpcData[0] : rpcData;
    inserted = Boolean(result?.inserted);
    providerStatus = result?.provider_status || null;
    previousStatus = result?.previous_status || null;
    outcome = inserted ? 'recorded' : 'duplicate';
  }

  // Once per event: written when THIS call recorded it, before the task, so a
  // task failure (500, Paystack delivers again) cannot lose the audit entry.
  // Before 127 there is no event row, so the task's own first filing decides.
  const writeAudit = () => auditSystem({
    orgId,
    action: desc.kind === 'refund' ? 'webhook.paystack_refund' : 'webhook.paystack_dispute',
    entityType: 're_payments',
    entityId: payment?.id || null,
    summary: desc.kind === 'refund'
      ? `Paystack reported a refund of ${nairaText(desc.amount, desc.currency)} on ${desc.reference} — recorded and flagged for the owner; the payment was not voided`
      : `Paystack reported ${desc.eventType.replace('charge.dispute.', 'dispute ')} on ${desc.reference} — recorded and flagged for the owner; the payment was not voided`,
    metadata: {
      reference: desc.reference,
      event_type: desc.eventType,
      amount: desc.amount,
      currency: desc.currency,
      payment_id: payment?.id || null,
      provider_status: providerStatus,
      previous_status: previousStatus,
      event_recorded: outcome !== 'recorded_without_127',
    },
  });
  if (inserted) await writeAudit();

  // Filed on a duplicate delivery too: if an earlier attempt recorded the event
  // and then failed before the task, the retry files it. The title makes it once.
  const task = taskFor(desc, { paymentId: payment?.id || null, paymentVoided: Boolean(payment?.voided_at) });
  const taskFiled = await ensureOwnerTask(orgId, reservationId, task);
  if (outcome === 'recorded_without_127' && taskFiled) await writeAudit();

  return {
    owned: true, outcome, orgId, reservationId, paymentId: payment?.id || null,
    providerStatus, previousStatus, taskFiled, eventType: desc.eventType,
  };
}

module.exports = {
  HANDLED_EVENTS,
  STATUS_WORDS,
  describeEvent,
  taskFor,
  refuseTestModeEvent,
  handleProviderEvent,
  ensureOwnerTask,
};
