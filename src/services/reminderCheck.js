// reminderCheck.js — is an automated reminder that was written earlier still true?
//
// A reminder can wait: for the buyer's usual paying time, or for quiet hours to end. In
// between, the buyer may pay, be waived, be given a pause, promise a date, opt out, or
// the sale may be cancelled. So what is owed is worked out AGAIN at the moment of sending,
// and a reminder that no longer matches it is dropped, not sent and not rewritten. The next
// morning's run writes a fresh one if there is still something to say.
//
// Used by the sweep that sends queued messages (scheduledMessageService), and by the two
// senders before they send or queue (collectionsAgent, overdueAlerts). A message a member
// of staff wrote and scheduled is theirs, not a reminder: it is not checked here.
const { supabaseAdmin } = require('../middleware/orgContext');
const finance = require('./financeFigures');
const { isInstallmentPlan } = require('./saleKind');
const { isPastDue } = require('./overdueService');
const { isWithdrawn } = require('../config/documentTypes');
const { toKobo } = require('../utils/money');

const PAYMENT_TEMPLATES = new Set(['collections_agent_followup', 'reminder_before_due', 'reminder_after_missed']);
const SIGNATURE_TEMPLATES = new Set(['document_agent_reminder']);

const asArray = (value) => (Array.isArray(value) ? value : value ? [value] : []);

// 'payment', 'signature' or null (not a reminder this file judges).
function kindOf(row) {
  if (PAYMENT_TEMPLATES.has(row.template)) return 'payment';
  if (SIGNATURE_TEMPLATES.has(row.template)) return 'signature';
  // A collections follow-up queued before messages carried a template: nobody wrote it.
  if (!row.template && !row.created_by && (row.source || 'staff') === 'staff') return 'payment';
  return null;
}

const no = (reason) => ({ ok: false, reason });

async function read(query) {
  const { data, error } = await query;
  if (error) throw error;
  return data;
}

function pauseRunning(request, now) {
  if (request.status !== 'approved') return false;
  const from = request.applied_at || request.reviewed_at;
  if (!from) return false;
  const until = new Date(from);
  until.setUTCMonth(until.getUTCMonth() + Number(request.pause_months || 0));
  return until > now;
}

// Whether a payment reminder may go now.
//   scheduleId      the one installment it names (the SMS reminders); without it the
//                   reminder is about everything this buyer has overdue (collections)
//   reservationId   the sale it was written about, if known
//   basis           { owed_kobo, due_date } as it stood when the words were written
//   since           when it was written: used when there is no basis
// Answers { ok: true, owedKobo } or { ok: false, reason }. A read that fails throws.
async function checkPayment(orgId, { customerId, scheduleId = null, reservationId = null, basis = null, since = null, now = new Date() }) {
  const customer = await read(supabaseAdmin
    .from('re_customers')
    .select('id, whatsapp_opt_out, erasure_partial_at, anonymised_at')
    .eq('id', customerId).eq('organization_id', orgId).maybeSingle());
  if (!customer) return no('buyer_gone');
  if (customer.whatsapp_opt_out || customer.erasure_partial_at || customer.anonymised_at) return no('opted_out');

  const reservations = await read(supabaseAdmin
    .from('re_reservations')
    .select(`
      id, status, property_type,
      re_installment_plans(status, re_installment_schedule(id, due_date, amount_due, status))
    `)
    .eq('organization_id', orgId).eq('customer_id', customerId)) || [];

  if (reservationId) {
    const about = reservations.find((r) => r.id === reservationId);
    if (!about || about.status === 'cancelled') return no('sale_cancelled');
  }

  const all = [];
  for (const reservation of reservations) {
    for (const plan of asArray(reservation.re_installment_plans)) {
      for (const row of plan.re_installment_schedule || []) all.push({ row, plan, reservation });
    }
  }

  let relevant;
  if (scheduleId) {
    const found = all.find((entry) => entry.row.id === scheduleId);
    if (!found) return no('installment_gone');
    if (found.reservation.status === 'cancelled') return no('sale_cancelled');
    if (found.plan.status === 'superseded') return no('plan_changed');
    if (found.row.status === 'waived') return no('waived');
    relevant = [found];
  } else {
    relevant = all.filter((entry) => entry.row.status === 'overdue' && isInstallmentPlan(entry.reservation));
  }

  const owed = await finance.netOwedRows(orgId, relevant.map(({ row, plan, reservation }) => ({
    ...row, re_installment_plans: { status: plan.status, re_reservations: { status: reservation.status } },
  })));
  const owedKobo = owed.reduce((sum, row) => sum + toKobo(row.amount_due), 0);
  if (!owedKobo) return no('nothing_owed');

  const owedIds = new Set(owed.map((row) => row.id));
  const owing = relevant.filter((entry) => owedIds.has(entry.row.id));

  const pauses = await read(supabaseAdmin
    .from('re_hardship_requests')
    .select('status, pause_months, applied_at, reviewed_at')
    .eq('organization_id', orgId)
    .in('reservation_id', [...new Set(owing.map((entry) => entry.reservation.id))])) || [];
  if (pauses.some((request) => pauseRunning(request, now))) return no('paused');

  const promises = await read(supabaseAdmin
    .from('re_payment_promises')
    .select('promised_date')
    .eq('organization_id', orgId).eq('customer_id', customerId).eq('status', 'open')) || [];
  if (promises.some((promise) => !isPastDue(promise.promised_date, now))) return no('promised');

  if (basis && basis.owed_kobo != null) {
    if (Number(basis.owed_kobo) !== owedKobo) return no('amount_changed');
  } else if (since) {
    const payments = await read(supabaseAdmin
      .from('re_payments')
      .select('created_at')
      .eq('organization_id', orgId).is('voided_at', null)
      .in('schedule_id', all.map((entry) => entry.row.id))) || [];
    if (payments.some((p) => Date.parse(p.created_at) > Date.parse(since))) return no('payment_since');
  }
  if (basis && basis.due_date && scheduleId
    && String(relevant[0].row.due_date).slice(0, 10) !== String(basis.due_date).slice(0, 10)) {
    return no('date_changed');
  }

  return { ok: true, owedKobo };
}

// Whether a "please sign" reminder may go now.
async function checkSignature(orgId, documentId) {
  const doc = await read(supabaseAdmin
    .from('re_documents')
    .select('id, doc_type, signed_at, superseded_at, re_reservations(status)')
    .eq('id', documentId).eq('organization_id', orgId).maybeSingle());
  if (!doc) return no('document_gone');
  if (isWithdrawn(doc.doc_type)) return no('document_withdrawn');
  if (doc.signed_at) return no('already_signed');
  if (doc.superseded_at) return no('document_replaced');
  if (asArray(doc.re_reservations)[0]?.status === 'cancelled') return no('sale_cancelled');
  return { ok: true };
}

// A row of re_scheduled_messages about to be sent. { ok: true } for one this file does not judge.
async function checkQueued(row, now = new Date()) {
  const kind = kindOf(row);
  if (kind === 'signature' && row.related_id) return checkSignature(row.organization_id, row.related_id);
  if (kind !== 'payment') return { ok: true };
  return checkPayment(row.organization_id, {
    customerId: row.customer_id,
    scheduleId: row.related_type === 're_installment_schedule' ? row.related_id : null,
    reservationId: row.related_type === 're_reservations' ? row.related_id : null,
    basis: row.basis || null,
    since: row.created_at || null,
    now,
  });
}

module.exports = { checkQueued, checkPayment, checkSignature, kindOf, PAYMENT_TEMPLATES, SIGNATURE_TEMPLATES };
