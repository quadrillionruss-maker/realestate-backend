// whatsappConsentService.js — whether a buyer has agreed to be messaged on WhatsApp.
//
// A stored phone number is not consent. re_customers carries a consent status
// (migrations/115): 'not_recorded' for every existing and every imported buyer,
// 'granted' when somebody records that the buyer agreed (how, when, and who
// recorded it), 'withdrawn' when they did not or no longer do. Automated sends
// need 'granted' (whatsappPolicy.decideSend, applied by notificationService at
// the moment of sending). Withdrawn and the older whatsapp_opt_out flag are one
// state: setting either sets the other — here, and in the database by trigger.
//
// Three ways the status changes, and every one writes the audit log (who, when,
// old value, new value — never the free-text note, which is about a person):
//   recordConsent    one buyer, a member of staff
//   recordBulk       many buyers, one attestation by a member of staff
//   recordBuyerReply the buyer themselves, by texting STOP or START
const { supabaseAdmin } = require('../middleware/orgContext');
const { audit, auditSystem } = require('./auditService');
const { can, isOwnRecordsOnly } = require('../middleware/rbac');
const policy = require('./whatsappPolicy');

const BULK_MAX = 500;
const bad = (message, statusCode = 400, extra = {}) => Object.assign(new Error(message), { statusCode, ...extra });

const COLUMNS = 'id, full_name, whatsapp_opt_out, whatsapp_consent_status, whatsapp_consent_method, created_by_user_id';

const consentFields = (row) => ({
  id: row.id,
  whatsapp_consent_status: row.whatsapp_consent_status,
  whatsapp_consent_at: row.whatsapp_consent_at ?? null,
  whatsapp_consent_method: row.whatsapp_consent_method ?? null,
  whatsapp_consent_note: row.whatsapp_consent_note ?? null,
  whatsapp_consent_recorded_by: row.whatsapp_consent_recorded_by ?? null,
  whatsapp_consent_recorded_at: row.whatsapp_consent_recorded_at ?? null,
  whatsapp_opt_out: row.whatsapp_opt_out,
});
const RETURNED = 'id, whatsapp_opt_out, whatsapp_consent_status, whatsapp_consent_at, whatsapp_consent_method, '
  + 'whatsapp_consent_note, whatsapp_consent_recorded_by, whatsapp_consent_recorded_at';

// ── Reading one buyer's record ───────────────────────────────────────────
// With the name of whoever recorded it (users.full_name), which the buyer row
// itself only holds as an id. Same visibility rule as recordConsent: a Sales
// Executive reaches only the buyers they added.
async function getConsent(req, customerId) {
  const { data, error } = await supabaseAdmin
    .from('re_customers').select(`${RETURNED}, created_by_user_id`)
    .eq('id', customerId).eq('organization_id', req.orgId).is('deleted_at', null).maybeSingle();
  if (error) throw error;
  if (!data || (isOwnRecordsOnly(req.orgRole) && data.created_by_user_id !== req.userId)) throw bad('Customer not found', 404);

  let recordedByName = null;
  if (data.whatsapp_consent_recorded_by) {
    const { data: user } = await supabaseAdmin
      .from('users').select('full_name, email').eq('id', data.whatsapp_consent_recorded_by).maybeSingle();
    recordedByName = user?.full_name || user?.email || null;
  }
  return { ...consentFields(data), recorded_by_name: recordedByName };
}

// ── One buyer, by staff ──────────────────────────────────────────────────
async function recordConsent(req, customerId, input) {
  const parsed = policy.validateConsentInput(input || {});
  if (parsed.error) throw bad(parsed.error);
  const { status, method, note, obtainedAt } = parsed.value;

  const { data: current, error } = await supabaseAdmin
    .from('re_customers').select(COLUMNS)
    .eq('id', customerId).eq('organization_id', req.orgId).is('deleted_at', null).maybeSingle();
  if (error) throw error;
  // A Sales Executive reaches only the buyers they added; anyone else's is "not found",
  // the same answer a buyer in another workspace gets.
  if (!current || (isOwnRecordsOnly(req.orgRole) && current.created_by_user_id !== req.userId)) {
    throw bad('Customer not found', 404);
  }

  const before = policy.effectiveConsent(current);
  // Taking a buyer back from 'withdrawn' reverses an opt-out, which is a
  // director's call (customers.whatsappOptOut) wherever it is made from.
  if (before === 'withdrawn' && status === 'granted' && !can(req, 'customers.whatsappOptOut')) {
    throw bad('This buyer has opted out of WhatsApp messages. Only the owner or a sales director can record that they have agreed again.', 403);
  }

  const now = new Date().toISOString();
  const { data: updated, error: updateError } = await supabaseAdmin
    .from('re_customers')
    .update({
      whatsapp_consent_status: status,
      whatsapp_opt_out: status === 'withdrawn',
      whatsapp_consent_at: obtainedAt,
      whatsapp_consent_method: method,
      whatsapp_consent_note: note,
      whatsapp_consent_recorded_by: req.userId,
      whatsapp_consent_recorded_at: now,
    })
    .eq('id', customerId).eq('organization_id', req.orgId).is('deleted_at', null)
    .select(RETURNED).maybeSingle();
  if (updateError) throw updateError;
  if (!updated) throw bad('Customer not found', 404);

  audit(req, {
    action: 'customer.whatsapp_consent_changed',
    entityType: 're_customers',
    entityId: customerId,
    summary: `WhatsApp consent for ${current.full_name}: ${before} → ${status}`,
    metadata: { old_status: before, new_status: status, method, obtained_at: obtainedAt, has_note: Boolean(note) },
  });
  return consentFields(updated);
}

// ── Many buyers, one attestation ─────────────────────────────────────────
// The attestation is the point: a member of staff states, in the fixed words of
// BULK_ATTESTATION_TEXT, that these buyers agreed. Their id, the time, the
// words and the buyers are in the audit log; each buyer's own row records
// method 'bulk_attestation', the user and the time. Only buyers who are
// 'not_recorded' are touched: a buyer who withdrew stays withdrawn (a bulk list
// cannot un-opt-out anyone), and one already granted keeps the record of how.
async function recordBulk(req, { customerIds, attest, obtainedAt }) {
  if (attest !== true) throw bad('Confirm the attestation to record consent in bulk.');
  const ids = [...new Set((Array.isArray(customerIds) ? customerIds : []).map(String))];
  if (!ids.length) throw bad('Choose at least one buyer.');
  if (ids.length > BULK_MAX) throw bad(`Record at most ${BULK_MAX} buyers at a time.`);

  const parsed = policy.validateConsentInput(
    { status: 'granted', method: 'bulk_attestation', obtained_at: obtainedAt },
    { bulk: true });
  if (parsed.error) throw bad(parsed.error);

  const now = new Date().toISOString();
  const batchId = require('crypto').randomUUID();
  const note = `Staff attestation, batch ${batchId.slice(0, 8)}`;

  // The conditional UPDATE is the whole guard: org, live, not opted out, still 'not_recorded'.
  const { data: changed, error } = await supabaseAdmin
    .from('re_customers')
    .update({
      whatsapp_consent_status: 'granted',
      whatsapp_opt_out: false,
      whatsapp_consent_at: parsed.value.obtainedAt,
      whatsapp_consent_method: 'bulk_attestation',
      whatsapp_consent_note: note,
      whatsapp_consent_recorded_by: req.userId,
      whatsapp_consent_recorded_at: now,
    })
    .in('id', ids)
    .eq('organization_id', req.orgId)
    .is('deleted_at', null)
    .eq('whatsapp_opt_out', false)
    .eq('whatsapp_consent_status', 'not_recorded')
    .select('id, full_name');
  if (error) throw error;

  const recorded = changed || [];
  audit(req, {
    action: 'customer.whatsapp_consent_bulk_recorded',
    entityType: 're_customers',
    summary: `Staff attested that ${recorded.length} buyer${recorded.length === 1 ? '' : 's'} agreed to WhatsApp messages`,
    metadata: {
      batch_id: batchId, attestation: policy.BULK_ATTESTATION_TEXT, requested: ids.length,
      recorded: recorded.length, skipped: ids.length - recorded.length,
    },
  });
  for (let i = 0; i < recorded.length; i += 25) {
    await Promise.all(recorded.slice(i, i + 25).map((c) => audit(req, {
      action: 'customer.whatsapp_consent_changed',
      entityType: 're_customers',
      entityId: c.id,
      summary: `WhatsApp consent for ${c.full_name}: not_recorded → granted`,
      metadata: { old_status: 'not_recorded', new_status: 'granted', method: 'bulk_attestation', batch_id: batchId },
    })));
  }

  return { batch_id: batchId, requested: ids.length, recorded: recorded.length, skipped: ids.length - recorded.length };
}

// ── The buyer, by replying STOP or START ─────────────────────────────────
// STOP: withdrawn. START: granted, by their own message — the one case where
// the buyer is the person who recorded it (recorded_by stays null).
async function recordBuyerReply(orgId, customerId, kind) {
  const withdraw = kind === 'stop';
  const now = new Date().toISOString();
  const { data: before } = await supabaseAdmin
    .from('re_customers').select('whatsapp_opt_out, whatsapp_consent_status, full_name')
    .eq('id', customerId).eq('organization_id', orgId).maybeSingle();
  const old = policy.effectiveConsent(before);

  const { error } = await supabaseAdmin
    .from('re_customers')
    .update({
      whatsapp_consent_status: withdraw ? 'withdrawn' : 'granted',
      whatsapp_opt_out: withdraw,
      whatsapp_consent_at: now,
      whatsapp_consent_method: 'whatsapp_reply',
      whatsapp_consent_note: null,
      whatsapp_consent_recorded_by: null,
      whatsapp_consent_recorded_at: now,
    })
    .eq('id', customerId).eq('organization_id', orgId);
  if (error) throw error;

  await auditSystem({
    orgId, actorKind: 'system',
    action: 'customer.whatsapp_consent_changed', entityType: 're_customers', entityId: customerId,
    summary: `WhatsApp consent for ${before?.full_name || 'a buyer'}: ${old} → ${withdraw ? 'withdrawn' : 'granted'} (buyer replied ${withdraw ? 'STOP' : 'START'})`,
    metadata: { old_status: old, new_status: withdraw ? 'withdrawn' : 'granted', method: 'whatsapp_reply' },
  });
}

module.exports = { BULK_MAX, getConsent, recordConsent, recordBulk, recordBuyerReply };
