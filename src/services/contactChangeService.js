// contactChangeService.js — a buyer asks, from the portal, to change their own
// phone number or email.
//
// ── Why it is a REQUEST ───────────────────────────────────────────────────
// A portal link is a bearer credential: it gets forwarded, left in a WhatsApp
// thread, opened on a family phone. Receipts, payment reminders and the next
// portal link are all sent to the contact details on the buyer's record, so if
// the link alone could change them, whoever held a link could quietly point a
// buyer's money correspondence somewhere else. A notice to the OLD address does
// not help either while mail delivery is limited (CLAUDE.md, "Sign-up and
// sign-in"). So nothing changes until a person says so:
//
//   1. The buyer proposes a new phone and/or email.        requestChange()
//      → a pending `contact_change` row in the approval queue
//        (re_approval_requests, migrations/103) carrying ONLY the proposed
//        value(s) in `payload` — never the current one.
//   2. The owner or a sales director approves or rejects.  decide()
//      (`contacts.review`, permissions.js). They are shown the current and the
//      proposed value side by side (enrichPending) and told to confirm with the
//      buyer on the contact already on file. Approving writes the new value to
//      the buyer's record; rejecting writes nothing.
//   3. Either way the payload is stripped to the field NAMES the moment the
//      request is decided, so no unapproved value is kept.
//
// The buyer's portal link is not touched by any of this: it stays valid, the
// request does not bump portal_token_version.
//
// ── What reaches the audit log ────────────────────────────────────────────
// Field names and the request id, never a value and never a name — the audit
// log keeps every entry permanently (NDPR, CLAUDE.md), so a phone number or an
// email written there could never be taken back out.
//
// ── Erasure ───────────────────────────────────────────────────────────────
// A buyer being erased must not leave a proposed phone or email sitting in the
// queue: erasureService.execute calls discardPendingFor() first.

const { supabaseAdmin, supabaseRaw } = require('../middleware/orgContext');
const approvals = require('./approvalService');
const { normalizeNigerianPhone } = require('./notificationService');
const { audit, auditSystem } = require('./auditService');

const REQUEST_TYPE = 'contact_change';
// Its own entity type — not 're_customers', which an erasure request uses — so a
// pending contact change and a pending erasure of the same buyer never block
// each other under the queue's one-pending-per-entity index.
const ENTITY_TYPE = 'contact_change';
const FIELDS = ['email', 'phone'];
const MIGRATION_HINT = 'Changing contact details needs migration 103_portal_contact_change.sql applied to this database.';

const httpError = (statusCode, message, extra = {}) => Object.assign(new Error(message), { statusCode, ...extra });
const shortId = (id) => String(id).slice(0, 8);

function isMissingMigration(err) {
  const code = String(err?.code || '');
  // 23514: the request_type check does not yet allow 'contact_change'.
  return code === '42703' || code === '23514' || code === 'PGRST204';
}

// ── Validation ────────────────────────────────────────────────────────────
function normaliseEmail(raw) {
  const text = String(raw ?? '').trim().toLowerCase();
  if (!text || text.length > 254) return null;
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(text) ? text : null;
}

// Stored as +<country code><number>. Nigerian local forms (0803…, 803…) become
// +234…; anything else must already carry its country code (+44…, 0044…) — a
// foreign number starting with 0 would otherwise be read as a Nigerian one.
function normalisePhone(raw) {
  const text = String(raw ?? '').trim();
  if (!/^[+\d][\d\s().-]*$/.test(text)) return null;
  const digits = normalizeNigerianPhone(text);
  return digits && /^\d{10,15}$/.test(digits) ? `+${digits}` : null;
}

const fieldsOf = (payload) => {
  if (!payload || typeof payload !== 'object') return [];
  if (Array.isArray(payload.fields)) return payload.fields.filter((f) => FIELDS.includes(f));
  return FIELDS.filter((f) => payload[f] != null);
};

// ── The buyer's side ──────────────────────────────────────────────────────

// The latest request this buyer made, as the portal shows it. Never throws on
// "no request" or a database that has not had 103 applied.
async function statusForBuyer(customer) {
  const { data, error } = await supabaseRaw
    .from('re_approval_requests')
    .select('*')
    .eq('organization_id', customer.organization_id)
    .eq('request_type', REQUEST_TYPE)
    .eq('entity_id', customer.id)
    .order('requested_at', { ascending: false })
    .limit(1);
  if (error) {
    if (isMissingMigration(error) || error.code === '42P01') return { state: 'none' };
    throw error;
  }
  const row = (data || [])[0];
  if (!row) return { state: 'none' };
  const base = { fields: fieldsOf(row.payload), requested_at: row.requested_at };
  if (row.status === 'pending') return { state: 'pending', ...base };
  const decidedAt = row.approvals_received?.[0]?.decided_at || null;
  if (row.status === 'approved') return { state: 'approved', ...base, decided_at: decidedAt };
  return { state: 'rejected', ...base, decided_at: decidedAt, reason: row.rejection_reason || row.decision_reason || null };
}

// `input` is { email?, phone? } as typed by the buyer. Returns the buyer-facing
// status. Every refusal is a 4xx written for a person.
async function requestChange(customer, input = {}) {
  if (customer.anonymised_at || customer.erasure_partial_at) {
    throw httpError(409, 'This account has been closed at your request, so its contact details can no longer be changed.');
  }

  const payload = {};
  if (input.email != null && String(input.email).trim() !== '') {
    const email = normaliseEmail(input.email);
    if (!email) throw httpError(400, 'Enter a valid email address.');
    if (email === normaliseEmail(customer.email)) throw httpError(400, 'That is already the email address on your account.');
    payload.email = email;
  }
  if (input.phone != null && String(input.phone).trim() !== '') {
    const phone = normalisePhone(input.phone);
    if (!phone) throw httpError(400, 'Enter a valid phone number, with the country code if it is not a Nigerian number.');
    if (phone === normalisePhone(customer.phone)) throw httpError(400, 'That is already the phone number on your account.');
    payload.phone = phone;
  }
  if (!fieldsOf(payload).length) throw httpError(400, 'Enter a new email address or a new phone number.');

  let row;
  try {
    row = await approvals.openRequest(customer.organization_id, {
      requestType: REQUEST_TYPE,
      entityType: ENTITY_TYPE,
      entityId: customer.id,
      payload,
    });
  } catch (err) {
    if (err.code === '23505') {
      throw httpError(409, 'You already have a request waiting for review. Your developer will confirm it with you.', { state: 'pending' });
    }
    if (isMissingMigration(err)) throw httpError(503, 'Changing contact details is not available yet. Please contact your developer.', { code: 'CONTACT_CHANGE_UNAVAILABLE' });
    throw err;
  }

  const fields = fieldsOf(payload);
  await auditSystem({
    orgId: customer.organization_id,
    actorKind: 'buyer',
    action: 'contact_change.requested',
    entityType: 're_customers',
    entityId: customer.id,
    summary: `Buyer #${shortId(customer.id)} asked to change their ${fields.join(' and ')}`,
    metadata: { request_id: row.id, fields },
  });

  // Best effort, never part of the request: the queue is the record, a push is
  // only the nudge.
  try {
    const push = require('./pushService');
    await push.notifyByRole(customer.organization_id, ['owner', 'sales_director'], {
      title: 'A buyer asked to change their contact details',
      body: 'Review it in Approvals before anything is changed.',
      url: '/#/approvals',
    });
  } catch (err) {
    console.warn('[contact-change] could not notify staff:', err.message);
  }

  return { state: 'pending', fields, requested_at: row.requested_at };
}

// ── The staff side ────────────────────────────────────────────────────────

// Adds what an approver needs to decide — who, what is on file now, what is
// proposed — to the contact_change rows of the pending queue, and strips the raw
// payload from the row. Only ever called for a caller who holds
// contacts.review; every other row passes through untouched.
async function enrichPending(orgId, rows) {
  const mine = rows.filter((r) => r.request_type === REQUEST_TYPE);
  if (!mine.length) return rows;
  const { data: customers } = await supabaseAdmin
    .from('re_customers')
    .select('id, full_name, email, phone')
    .eq('organization_id', orgId)
    .in('id', mine.map((r) => r.entity_id));
  const byId = new Map((customers || []).map((c) => [c.id, c]));
  return rows.map((r) => {
    if (r.request_type !== REQUEST_TYPE) return r;
    const { payload, ...rest } = r;
    const buyer = byId.get(r.entity_id) || null;
    const fields = fieldsOf(payload);
    return {
      ...rest,
      contact_change: {
        buyer_name: buyer ? buyer.full_name : null,
        changes: fields.map((field) => ({
          field,
          current: buyer ? buyer[field] || null : null,
          proposed: payload[field] || null,
        })),
      },
    };
  });
}

// Approve or reject a pending request (called from routes/approvals.js after it
// has checked contacts.review). Claimed first, so two approvers cannot both
// decide it; a failure to write the buyer's record puts the request back.
async function decide(req, row, { approve, reason }) {
  const note = String(reason || '').trim().slice(0, 300) || null;
  const fields = fieldsOf(row.payload);
  if (!fields.length) throw httpError(409, 'This request carries no change to apply.');

  const decidedAt = new Date().toISOString();
  const { data: claimed, error: claimErr } = await supabaseRaw
    .from('re_approval_requests')
    .update({
      status: approve ? 'approved' : 'rejected',
      rejection_reason: approve ? null : note,
      decision_reason: note,
      approvals_received: [{ role: row.current_approver_role, user_id: req.userId || null, decision: approve ? 'approved' : 'rejected', decided_at: decidedAt }],
    })
    .eq('id', row.id).eq('organization_id', req.orgId).eq('status', 'pending')
    .select('id').maybeSingle();
  if (claimErr) throw claimErr;
  if (!claimed) throw httpError(409, 'This request has already been decided.');

  const putBack = () => supabaseRaw.from('re_approval_requests')
    .update({ status: 'pending', rejection_reason: null, decision_reason: null, approvals_received: [] })
    .eq('id', row.id).eq('organization_id', req.orgId);

  if (approve) {
    const { data: buyer, error: buyerErr } = await supabaseAdmin
      .from('re_customers')
      .select('id, anonymised_at, erasure_partial_at')
      .eq('id', row.entity_id).eq('organization_id', req.orgId).maybeSingle();
    if (buyerErr) { await putBack(); throw buyerErr; }
    if (!buyer) { await putBack(); throw httpError(404, 'That buyer no longer exists.'); }
    if (buyer.anonymised_at || buyer.erasure_partial_at) {
      await putBack();
      throw httpError(409, 'This buyer has been erased, so their contact details cannot be changed. Reject the request.');
    }

    const patch = {};
    for (const field of fields) patch[field] = row.payload[field];
    const { error: updErr } = await supabaseAdmin
      .from('re_customers').update(patch)
      .eq('id', row.entity_id).eq('organization_id', req.orgId).is('deleted_at', null);
    if (updErr) { await putBack(); throw updErr; }
  }

  // Whatever was decided, the proposed values are not kept: approved ones are on
  // the buyer's record now, rejected ones are discarded.
  await supabaseRaw.from('re_approval_requests')
    .update({ payload: { fields } })
    .eq('id', row.id).eq('organization_id', req.orgId);

  await audit(req, {
    action: approve ? 'contact_change.approved' : 'contact_change.rejected',
    entityType: 're_customers',
    entityId: row.entity_id,
    summary: `Contact change for buyer #${shortId(row.entity_id)} ${approve ? 'approved' : 'rejected'} (${fields.join(', ')})`,
    metadata: { request_id: row.id, fields },
  });

  return { id: row.id, status: approve ? 'approved' : 'rejected', fields };
}

// Called by erasureService.execute before it erases anything: a pending request
// is rejected and its proposed values dropped, so no phone or email the buyer
// typed outlives their erasure. Returns how many it closed.
async function discardPendingFor(orgId, customerId) {
  const { data, error } = await supabaseRaw
    .from('re_approval_requests')
    .select('id, payload')
    .eq('organization_id', orgId).eq('request_type', REQUEST_TYPE)
    .eq('entity_id', customerId);
  if (error) {
    if (isMissingMigration(error) || error.code === '42P01') return 0;
    throw error;
  }
  let closed = 0;
  for (const row of data || []) {
    const { error: updErr } = await supabaseRaw
      .from('re_approval_requests')
      // Only a still-pending row changes status; a decided one only loses any value it held.
      .update({ payload: { fields: fieldsOf(row.payload) } })
      .eq('id', row.id).eq('organization_id', orgId);
    if (updErr) throw updErr;
  }
  const { data: pending } = await supabaseRaw
    .from('re_approval_requests')
    .update({
      status: 'rejected',
      rejection_reason: 'The buyer asked for their data to be erased.',
      decision_reason: 'The buyer asked for their data to be erased.',
    })
    .eq('organization_id', orgId).eq('request_type', REQUEST_TYPE)
    .eq('entity_id', customerId).eq('status', 'pending')
    .select('id');
  closed = (pending || []).length;
  return closed;
}

module.exports = {
  REQUEST_TYPE, ENTITY_TYPE,
  normaliseEmail, normalisePhone, fieldsOf,
  statusForBuyer, requestChange, enrichPending, decide, discardPendingFor,
};
