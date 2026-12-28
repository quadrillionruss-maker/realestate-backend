// escrowService.js — money held by a third party, recorded and monitored.
//
// ── THE HARD RULE ──────────────────────────────────────────────────────────
// Archta RECORDS escrow. It never receives, holds, transfers or controls
// those funds. This file therefore imports nothing that can move money or
// message anyone — no paystackService, no notificationService — and
// src/test/logic.test.js asserts exactly that by reading this file's own
// require() list. A holding is a note that a lawyer (or solicitor, or other
// authorised third party) says they hold ₦X for a buyer; a release is a note
// that they say they paid some of it out. Every escrow screen carries
// DISCLAIMER below, verbatim.
//
// ── WHAT THE DATABASE OWNS (migrations/096) ────────────────────────────────
// The release ceiling, status and released_total are enforced and derived by
// trigger, not here. This file never computes a status and never sums
// releases to decide whether one is allowed — it inserts, and turns the
// trigger's refusal into a 409 a person can read. Two concurrent releases
// cannot both slip under the ceiling, because the trigger locks the holding.
//
// ── WHO SEES WHAT ──────────────────────────────────────────────────────────
// Route gates live in permissions.js (escrow.read / escrow.manage). Two row
// and content rules live here, because they need the database:
//   * a Sales Executive sees only holdings on their own reservations
//     (rbac.salesRepIdsFor — re_sales_reps ids, never users ids)
//   * without financial.view (Documentation) every naira figure is null and
//     the custodian's files cannot be downloaded, since they show amounts
const { supabaseAdmin } = require('../middleware/orgContext');
const { can, salesRepIdsFor, isOwnRecordsOnly, MATCHES_NOTHING } = require('../middleware/rbac');
const { audit } = require('./auditService');
const { toKobo, toNaira } = require('../utils/money');
const amountRule = require('../utils/amount');
const { uploadPrivateMedia, createSignedUrl } = require('./documentStorage');
const { safeUploadName } = require('../utils/pdfFileName');

const DISCLAIMER = 'Archta records this information only. It does not hold or move these funds.';

const CUSTODIAN_TYPES = ['lawyer', 'solicitor', 'other'];
const STATUSES = ['held', 'partially_released', 'released'];
const DOC_KINDS = ['custodian_confirmation', 'release_proof', 'other'];

const httpError = (statusCode, message) => Object.assign(new Error(message), { statusCode });

const HOLDING_COLUMNS = `
  id, reservation_id, payment_id, custodian_name, custodian_type, custodian_firm,
  custodian_contact, custodian_account_ref, amount_held, released_total, received_on,
  transaction_ref, status, notes, created_by, created_at, updated_at`;

const RESERVATION_EMBED = (inner) => `
  re_reservations!inner(id, status, sales_rep_id,
    re_customers(id, full_name),
    re_units${inner ? '!inner' : ''}(id, unit_number, project_id, re_projects(id, name)))`;

const RELEASE_COLUMNS = 'id, amount, released_on, recipient, reference, notes, recorded_by, created_at, voided_at, void_reason, voided_by';

function seesMoney(req) {
  return can(req, 'financial.view');
}

const trimOrNull = (value) => {
  const text = value == null ? '' : String(value).trim();
  return text ? text : null;
};

// An escrow figure is a plain decimal of naira above zero, two decimals at most, under the shared
// ceiling (utils/amount.js — the one rule every amount in the product follows). A 400, never a 500.
function parseAmount(value, field = 'amount') {
  return amountRule.parseNaira(value, { field });
}

function parseDate(value, field) {
  const text = String(value || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text) || Number.isNaN(Date.parse(text))) {
    throw httpError(400, `${field} must be a date (YYYY-MM-DD).`);
  }
  return text;
}

// The trigger errors (migrations/096) as an HTTP answer. Anything else is a
// real failure and propagates as itself.
function translateDbError(error) {
  const message = String(error?.message || '');
  if (message.includes('ESCROW_RELEASE_EXCEEDS_HELD')) {
    return httpError(409, 'That release would take the total released past the amount held. '
      + 'Check the figure, or void an earlier release that was entered wrongly.');
  }
  if (message.includes('ESCROW_RELEASE_IMMUTABLE')) return httpError(409, 'A recorded release cannot be edited. Void it and record it again.');
  if (message.includes('ESCROW_RELEASE_ALREADY_VOIDED')) return httpError(409, 'That release is already voided.');
  if (message.includes('ESCROW_RESERVATION_NOT_IN_ORG')) return httpError(404, 'Reservation not found.');
  if (message.includes('ESCROW_HOLDING_NOT_IN_ORG')) return httpError(404, 'Escrow holding not found.');
  return error;
}

// Pure: strips every naira figure from a shaped holding. Exported so the
// "Documentation never sees a naira figure" rule is unit-testable offline.
function redactHolding(holding) {
  if (!holding) return holding;
  const out = { ...holding, amount_held: null, released_total: null, outstanding: null, amounts_hidden: true };
  if (Array.isArray(holding.releases)) {
    out.releases = holding.releases.map((r) => ({ ...r, amount: null }));
  }
  if (holding.payment) out.payment = { ...holding.payment, amount: null };
  return out;
}

// Pure: the list's headline numbers. Voided releases never count — the
// database's released_total already excludes them; this only adds up.
function totalsFor(holdings) {
  const round2 = (n) => Math.round(n * 100) / 100;
  const held = round2(holdings.reduce((t, h) => t + Number(h.amount_held || 0), 0));
  const released = round2(holdings.reduce((t, h) => t + Number(h.released_total || 0), 0));
  return { count: holdings.length, amount_held: held, released, outstanding: round2(held - released) };
}

function shapeHolding(row) {
  const reservation = row.re_reservations || {};
  const unit = reservation.re_units || {};
  const project = unit.re_projects || {};
  const { re_reservations: _drop, ...rest } = row;
  return {
    ...rest,
    outstanding: Math.round((Number(row.amount_held || 0) - Number(row.released_total || 0)) * 100) / 100,
    reservation: { id: reservation.id || row.reservation_id, status: reservation.status || null },
    customer: reservation.re_customers ? { id: reservation.re_customers.id, full_name: reservation.re_customers.full_name } : null,
    unit: unit.id ? { id: unit.id, unit_number: unit.unit_number } : null,
    project: project.id ? { id: project.id, name: project.name } : null,
  };
}

// A Sales Executive's row filter, or null for everyone else.
async function repFilter(req) {
  if (!isOwnRecordsOnly(req.orgRole)) return null;
  const ids = await salesRepIdsFor(req);
  return ids.length ? ids : [MATCHES_NOTHING];
}

// ── List ───────────────────────────────────────────────────────────────────
async function listHoldings(req, { projectId, status, custodian } = {}) {
  if (status && !STATUSES.includes(status)) throw httpError(400, `status must be one of: ${STATUSES.join(', ')}`);

  let query = supabaseAdmin
    .from('re_escrow_holdings')
    .select(`${HOLDING_COLUMNS}, ${RESERVATION_EMBED(Boolean(projectId))}`)
    .eq('organization_id', req.orgId)
    // No limit: the totals below are summed from these rows (the client pages them in full).
    .order('received_on', { ascending: false });

  if (status) query = query.eq('status', status);
  if (custodian) query = query.ilike('custodian_name', `%${String(custodian).trim()}%`);
  if (projectId) query = query.eq('re_reservations.re_units.project_id', projectId);

  const reps = await repFilter(req);
  if (reps) query = query.in('re_reservations.sales_rep_id', reps);

  const { data, error } = await query;
  if (error) throw error;

  const holdings = (data || []).map(shapeHolding);
  const money = seesMoney(req);
  return {
    disclaimer: DISCLAIMER,
    holdings: money ? holdings : holdings.map(redactHolding),
    totals: money ? totalsFor(holdings) : null,
  };
}

// The row itself, scoped to this org and (for a rep) their own book.
async function loadHolding(req, id) {
  let query = supabaseAdmin
    .from('re_escrow_holdings')
    .select(`${HOLDING_COLUMNS}, ${RESERVATION_EMBED(false)}`)
    .eq('organization_id', req.orgId)
    .eq('id', id);
  const reps = await repFilter(req);
  if (reps) query = query.in('re_reservations.sales_rep_id', reps);

  const { data, error } = await query.maybeSingle();
  if (error) throw error;
  if (!data) throw httpError(404, 'Escrow holding not found.');
  return data;
}

// ── Detail ─────────────────────────────────────────────────────────────────
async function getHolding(req, id) {
  const row = await loadHolding(req, id);

  const [releasesRes, docsRes, paymentRes] = await Promise.all([
    supabaseAdmin.from('re_escrow_releases').select(RELEASE_COLUMNS)
      .eq('organization_id', req.orgId).eq('holding_id', id)
      .order('released_on', { ascending: true }).order('created_at', { ascending: true }),
    supabaseAdmin.from('re_escrow_documents')
      .select('id, release_id, doc_kind, file_name, content_type, uploaded_by, created_at')
      .eq('organization_id', req.orgId).eq('holding_id', id)
      .order('created_at', { ascending: false }),
    row.payment_id
      ? supabaseAdmin.from('re_payments')
        .select('id, amount, paid_at, method, paystack_reference, voided_at')
        .eq('organization_id', req.orgId).eq('id', row.payment_id).maybeSingle()
      : Promise.resolve({ data: null, error: null }),
  ]);
  for (const r of [releasesRes, docsRes, paymentRes]) if (r.error) throw r.error;

  const holding = {
    ...shapeHolding(row),
    releases: releasesRes.data || [],
    documents: docsRes.data || [],
    // A linked payment that has since been voided or deleted is shown as
    // such — the escrow record does not follow it, it just says so.
    payment: paymentRes.data || (row.payment_id ? { id: row.payment_id, missing: true } : null),
  };

  return {
    disclaimer: DISCLAIMER,
    can_download_documents: seesMoney(req),
    holding: seesMoney(req) ? holding : redactHolding(holding),
  };
}

// The small "Held in escrow" line on the buyer panel and reservation view.
// One query for any number of reservations; reservations a rep cannot see
// were already filtered out by the screen that asks.
async function summaryForReservations(req, reservationIds) {
  const ids = (reservationIds || []).filter(Boolean);
  if (!ids.length) return [];

  let query = supabaseAdmin
    .from('re_escrow_holdings')
    .select(`id, reservation_id, custodian_name, amount_held, released_total, status, ${RESERVATION_EMBED(false)}`)
    .eq('organization_id', req.orgId)
    .in('reservation_id', ids);
  const reps = await repFilter(req);
  if (reps) query = query.in('re_reservations.sales_rep_id', reps);

  const { data, error } = await query;
  if (error) throw error;

  const money = seesMoney(req);
  return (data || []).map((row) => {
    const item = {
      id: row.id,
      reservation_id: row.reservation_id,
      custodian_name: row.custodian_name,
      status: row.status,
      amount_held: Number(row.amount_held),
      released_total: Number(row.released_total),
      outstanding: Math.round((Number(row.amount_held) - Number(row.released_total)) * 100) / 100,
    };
    return money ? item : { ...item, amount_held: null, released_total: null, outstanding: null, amounts_hidden: true };
  });
}

// A payment linked to a holding must be this org's and on this reservation.
async function assertPaymentOnReservation(orgId, paymentId, reservationId) {
  const { data, error } = await supabaseAdmin
    .from('re_payments')
    .select('id, re_installment_schedule!inner(re_installment_plans!inner(reservation_id))')
    .eq('organization_id', orgId)
    .eq('id', paymentId)
    .maybeSingle();
  if (error) throw error;
  const linkedReservation = data?.re_installment_schedule?.re_installment_plans?.reservation_id;
  if (!data || linkedReservation !== reservationId) {
    throw httpError(400, 'payment_id must be a payment recorded on this reservation.');
  }
}

// ── Create ─────────────────────────────────────────────────────────────────
async function createHolding(req, body = {}) {
  const reservationId = trimOrNull(body.reservation_id);
  if (!reservationId) throw httpError(400, 'reservation_id is required — every escrow holding belongs to a reservation.');
  const custodianName = trimOrNull(body.custodian_name);
  if (!custodianName) throw httpError(400, 'custodian_name is required.');
  const custodianType = body.custodian_type || 'lawyer';
  if (!CUSTODIAN_TYPES.includes(custodianType)) {
    throw httpError(400, `custodian_type must be one of: ${CUSTODIAN_TYPES.join(', ')}`);
  }
  // The amount is judged before anything is read (utils/amount.js): a 400 that touches no table.
  const amountHeld = parseAmount(body.amount_held, 'amount_held');

  const { data: reservation, error: resErr } = await supabaseAdmin
    .from('re_reservations').select('id')
    .eq('organization_id', req.orgId).eq('id', reservationId).maybeSingle();
  if (resErr) throw resErr;
  if (!reservation) throw httpError(404, 'Reservation not found.');

  const paymentId = trimOrNull(body.payment_id);
  if (paymentId) await assertPaymentOnReservation(req.orgId, paymentId, reservationId);

  const { data, error } = await supabaseAdmin
    .from('re_escrow_holdings')
    .insert({
      organization_id: req.orgId,
      reservation_id: reservationId,
      payment_id: paymentId,
      custodian_name: custodianName,
      custodian_type: custodianType,
      custodian_firm: trimOrNull(body.custodian_firm),
      custodian_contact: trimOrNull(body.custodian_contact),
      custodian_account_ref: trimOrNull(body.custodian_account_ref),
      amount_held: amountHeld,
      received_on: parseDate(body.received_on, 'received_on'),
      transaction_ref: trimOrNull(body.transaction_ref),
      notes: trimOrNull(body.notes),
      created_by: req.userId || null,
    })
    .select('id, reservation_id, amount_held, status, custodian_name')
    .single();
  if (error) throw translateDbError(error);

  audit(req, {
    action: 'escrow.holding_created',
    entityType: 're_escrow_holdings',
    entityId: data.id,
    summary: `Recorded ₦${amountHeld.toLocaleString('en-NG')} held in escrow by ${custodianName}`,
    metadata: { reservation_id: reservationId, custodian_type: custodianType, amount_held: amountHeld, payment_id: paymentId },
  });

  return data;
}

// Custodian details and notes only. amount_held is deliberately not
// editable: a wrong figure is the owner deleting the holding (recoverable,
// audited) and recording it again — the same "never edit a financial fact"
// rule a payment follows.
const EDITABLE = ['custodian_name', 'custodian_type', 'custodian_firm', 'custodian_contact',
  'custodian_account_ref', 'transaction_ref', 'notes'];

async function updateHolding(req, id, body = {}) {
  await loadHolding(req, id);
  if (body.amount_held !== undefined || body.status !== undefined || body.reservation_id !== undefined) {
    throw httpError(400, 'amount_held, status and reservation_id cannot be edited. Status follows the releases.');
  }
  const updates = {};
  for (const field of EDITABLE) {
    if (body[field] !== undefined) updates[field] = trimOrNull(body[field]);
  }
  if ('custodian_name' in updates && !updates.custodian_name) throw httpError(400, 'custodian_name cannot be empty.');
  if ('custodian_type' in updates && !CUSTODIAN_TYPES.includes(updates.custodian_type)) {
    throw httpError(400, `custodian_type must be one of: ${CUSTODIAN_TYPES.join(', ')}`);
  }
  if (!Object.keys(updates).length) throw httpError(400, 'No editable fields provided.');

  const { data, error } = await supabaseAdmin
    .from('re_escrow_holdings').update(updates)
    .eq('organization_id', req.orgId).eq('id', id)
    .select('id').single();
  if (error) throw translateDbError(error);

  audit(req, {
    action: 'escrow.holding_updated',
    entityType: 're_escrow_holdings',
    entityId: id,
    summary: `Updated escrow holding details (${Object.keys(updates).join(', ')})`,
    metadata: { fields: Object.keys(updates) },
  });
  return data;
}

// ── Releases ───────────────────────────────────────────────────────────────
async function recordRelease(req, holdingId, body = {}) {
  // Judged before the holding is read (utils/amount.js): a 400 that touches no table.
  const amount = parseAmount(body.amount);
  const holding = await loadHolding(req, holdingId);
  const recipient = trimOrNull(body.recipient);
  if (!recipient) throw httpError(400, 'recipient is required.');

  const { data, error } = await supabaseAdmin
    .from('re_escrow_releases')
    .insert({
      organization_id: req.orgId,
      holding_id: holdingId,
      amount,
      released_on: parseDate(body.released_on, 'released_on'),
      recipient,
      reference: trimOrNull(body.reference),
      notes: trimOrNull(body.notes),
      recorded_by: req.userId || null,
    })
    .select(RELEASE_COLUMNS)
    .single();
  if (error) throw translateDbError(error);

  audit(req, {
    action: 'escrow.release_recorded',
    entityType: 're_escrow_releases',
    entityId: data.id,
    summary: `Recorded ₦${amount.toLocaleString('en-NG')} released from escrow by ${holding.custodian_name} to ${recipient}`,
    metadata: { holding_id: holdingId, amount, recipient, reference: data.reference },
  });

  return data;
}

async function voidRelease(req, holdingId, releaseId, reason) {
  await loadHolding(req, holdingId);
  const why = trimOrNull(reason);
  if (!why) throw httpError(400, 'A reason is required to void a release.');

  const { data: release, error: findErr } = await supabaseAdmin
    .from('re_escrow_releases').select('id, amount, recipient, voided_at')
    .eq('organization_id', req.orgId).eq('holding_id', holdingId).eq('id', releaseId)
    .maybeSingle();
  if (findErr) throw findErr;
  if (!release) throw httpError(404, 'Release not found.');
  if (release.voided_at) throw httpError(409, 'That release is already voided.');

  const { data, error } = await supabaseAdmin
    .from('re_escrow_releases')
    .update({ voided_at: new Date().toISOString(), void_reason: why, voided_by: req.userId || null })
    .eq('organization_id', req.orgId).eq('id', releaseId).is('voided_at', null)
    .select(RELEASE_COLUMNS)
    .maybeSingle();
  if (error) throw translateDbError(error);
  if (!data) throw httpError(409, 'That release is already voided.');

  audit(req, {
    action: 'escrow.release_voided',
    entityType: 're_escrow_releases',
    entityId: releaseId,
    summary: `Voided a ₦${Number(release.amount).toLocaleString('en-NG')} escrow release to ${release.recipient} — ${why}`,
    metadata: { holding_id: holdingId, amount: Number(release.amount), reason: why },
  });

  return data;
}

// ── Documents ──────────────────────────────────────────────────────────────
// Same private bucket, same type sniffing and 6MB ceiling as a snagging
// photo (documentStorage.uploadPrivateMedia); the row stores a path, and a
// download is a short-lived signed URL minted on request.
async function attachDocument(req, holdingId, body = {}) {
  await loadHolding(req, holdingId);
  const docKind = body.doc_kind || 'other';
  if (!DOC_KINDS.includes(docKind)) throw httpError(400, `doc_kind must be one of: ${DOC_KINDS.join(', ')}`);
  if (!body.content || !body.content_type) throw httpError(400, 'content (base64) and content_type are required.');

  const releaseId = trimOrNull(body.release_id);
  if (releaseId) {
    const { data: release, error } = await supabaseAdmin
      .from('re_escrow_releases').select('id')
      .eq('organization_id', req.orgId).eq('holding_id', holdingId).eq('id', releaseId).maybeSingle();
    if (error) throw error;
    if (!release) throw httpError(400, 'release_id must be a release on this holding.');
  }

  const buffer = Buffer.from(String(body.content).replace(/^data:[^;]+;base64,/, ''), 'base64');
  if (!buffer.length) throw httpError(400, 'content is not valid base64.');

  const storagePath = await uploadPrivateMedia(
    `${req.orgId}/escrow/${holdingId}/${Date.now()}`, buffer, body.content_type);

  const fileName = trimOrNull(body.file_name);
  const { data, error } = await supabaseAdmin
    .from('re_escrow_documents')
    .insert({
      organization_id: req.orgId,
      holding_id: holdingId,
      release_id: releaseId,
      doc_kind: docKind,
      file_name: fileName ? fileName.slice(0, 200) : null,
      content_type: body.content_type,
      storage_path: storagePath,
      uploaded_by: req.userId || null,
    })
    .select('id, release_id, doc_kind, file_name, content_type, created_at')
    .single();
  if (error) throw error;

  audit(req, {
    action: 'escrow.document_attached',
    entityType: 're_escrow_documents',
    entityId: data.id,
    summary: `Attached ${docKind.replace(/_/g, ' ')} to an escrow holding`,
    metadata: { holding_id: holdingId, release_id: releaseId, doc_kind: docKind },
  });
  return data;
}

async function documentDownloadUrl(req, holdingId, documentId) {
  if (!seesMoney(req)) {
    throw httpError(403, 'Escrow documents show amounts, which this role cannot see.');
  }
  await loadHolding(req, holdingId);
  const { data, error } = await supabaseAdmin
    .from('re_escrow_documents').select('id, storage_path, file_name')
    .eq('organization_id', req.orgId).eq('holding_id', holdingId).eq('id', documentId).maybeSingle();
  if (error) throw error;
  if (!data) throw httpError(404, 'Document not found.');
  const fileName = safeUploadName(data.file_name, 'Escrow document');
  return { download_url: await createSignedUrl(data.storage_path, { fileName }), file_name: fileName };
}


// ── What is "in escrow", for every total that counts collected money ───────────
//
// A holding says a custodian holds ₦X of a buyer's money. Whether that payment is
// also in re_payments is the developer's bookkeeping, and the holding links to it
// only optionally (payment_id) — never to an instalment. So the question "how much
// of what we call collected is actually still with a custodian?" has a matched
// part and an unmatched part, and this file is the only place that decides which.
//
// ASSUMPTION (flagged for the audit): EVERY release counts as accessible to the
// developer. `recipient` is free text, so a release to someone other than the
// developer — a regulator's fee, the buyer — still reduces what is "in escrow".
// The held amount is therefore `amount_held − released_total` and nothing finer.
// If that proves wrong, this is the one line to change (`outstandingKobo`).
//
// Matching, per holding, oldest first:
//   1. payment_id set  → that payment only, capped at its amount (less what other
//      holdings already took from it). A linked payment that is voided, deleted,
//      a reallocation row or on another reservation matches nothing: the money is
//      not recorded as collected, so there is nothing to deduct.
//   2. payment_id null → live payments on the SAME reservation made in the month
//      of received_on (Lagos), in paid_at order, until the holding is covered.
//   Whatever is left is `unmatched` — shown as "In escrow (not matched to a
//   recorded payment)", NEVER deducted from anything.
//
// Money here is integer kobo; callers convert at the edge. Pure: no database.
// lagosMonthOf is the shared definition (utils/lagosTime.js) — the dashboard, the
// group dashboard and the forecast bucket months with the same function, so a
// payment cannot be in one month here and another there.
const { lagosMonthOf } = require('../utils/lagosTime');

const UNMATCHED_LABEL = 'In escrow (not matched to a recorded payment)';

const outstandingKobo = (holding) =>
  Math.max(0, toKobo(holding.amount_held) - toKobo(holding.released_total));

// holdings: live rows { id, reservation_id, payment_id, amount_held, released_total, received_on }
// payments: live (not voided) real cash { id, reservation_id, amount, paid_at } —
//           reallocation rows must already be excluded (credit moved, not money).
function allocateEscrow(holdings, payments) {
  const byReservation = new Map();
  for (const p of payments || []) {
    if (!byReservation.has(p.reservation_id)) byReservation.set(p.reservation_id, []);
    byReservation.get(p.reservation_id).push(p);
  }
  for (const list of byReservation.values()) {
    list.sort((a, b) => String(a.paid_at).localeCompare(String(b.paid_at)) || String(a.id).localeCompare(String(b.id)));
  }

  const used = new Map(); // payment id → kobo already claimed by an earlier holding
  const rows = [];
  const ordered = [...(holdings || [])].sort((a, b) =>
    String(a.received_on).localeCompare(String(b.received_on)) || String(a.id).localeCompare(String(b.id)));

  for (const h of ordered) {
    const total = outstandingKobo(h);
    if (total <= 0) continue; // fully released: nothing is held any more
    let left = total;
    const matched = [];
    const take = (p) => {
      if (left <= 0) return;
      const room = toKobo(p.amount) - (used.get(p.id) || 0);
      const kobo = Math.min(left, room);
      if (kobo <= 0) return;
      used.set(p.id, (used.get(p.id) || 0) + kobo);
      left -= kobo;
      matched.push({ payment_id: p.id, month: lagosMonthOf(p.paid_at), kobo });
    };

    const candidates = byReservation.get(h.reservation_id) || [];
    if (h.payment_id) {
      const linked = candidates.find((p) => p.id === h.payment_id);
      if (linked) take(linked);
    } else {
      const month = String(h.received_on).slice(0, 7);
      for (const p of candidates) {
        if (lagosMonthOf(p.paid_at) === month) take(p);
      }
    }
    rows.push({ holding_id: h.id, reservation_id: h.reservation_id, outstanding_kobo: total, matched, unmatched_kobo: left });
  }

  const sumOf = (pick) => rows.reduce((n, r) => n + pick(r), 0);
  return {
    rows,
    outstanding_kobo: sumOf((r) => r.outstanding_kobo),
    unmatched_kobo: sumOf((r) => r.unmatched_kobo),
    matched_kobo: sumOf((r) => r.outstanding_kobo - r.unmatched_kobo),
  };
}

// Live holdings that still hold something, optionally narrowed to a project or to
// a Sales Executive's reservations. `deleted_at is null` is asked for explicitly
// (the live filter also applies): a soft-deleted holding is never in escrow.
// A database without migration 096 has no such table — that is "nothing held".
async function loadHeldHoldings(orgId, { projectId = null, repIds = null } = {}) {
  let query = supabaseAdmin
    .from('re_escrow_holdings')
    .select('id, reservation_id, payment_id, amount_held, released_total, received_on, re_reservations!inner(sales_rep_id, re_units!inner(project_id))')
    .eq('organization_id', orgId)
    .is('deleted_at', null)
    .in('status', ['held', 'partially_released']);
  if (projectId) query = query.eq('re_reservations.re_units.project_id', projectId);
  if (Array.isArray(repIds)) query = query.in('re_reservations.sales_rep_id', repIds.length ? repIds : [MATCHES_NOTHING]);
  const { data, error } = await query;
  if (error) {
    if (error.code === '42P01' || error.code === 'PGRST205') return [];
    throw error;
  }
  return (data || []).map(({ re_reservations: _drop, ...h }) => h);
}

const chunk = (list, size) => {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
};

// Live real-cash payments for a set of reservations, as allocateEscrow wants them.
async function loadPaymentsForReservations(orgId, reservationIds) {
  if (!reservationIds.length) return [];
  const planToReservation = new Map();
  for (const ids of chunk(reservationIds, 150)) {
    const { data, error } = await supabaseAdmin
      .from('re_installment_plans').select('id, reservation_id').eq('organization_id', orgId).in('reservation_id', ids);
    if (error) throw error;
    for (const p of data || []) planToReservation.set(p.id, p.reservation_id);
  }
  const scheduleToReservation = new Map();
  for (const ids of chunk([...planToReservation.keys()], 150)) {
    const { data, error } = await supabaseAdmin
      .from('re_installment_schedule').select('id, plan_id').eq('organization_id', orgId).in('plan_id', ids);
    if (error) throw error;
    for (const s of data || []) scheduleToReservation.set(s.id, planToReservation.get(s.plan_id));
  }
  const payments = [];
  for (const ids of chunk([...scheduleToReservation.keys()], 150)) {
    const { data, error } = await supabaseAdmin
      .from('re_payments')
      .select('id, schedule_id, amount, paid_at, reallocated_from_payment_id')
      .eq('organization_id', orgId).is('voided_at', null).in('schedule_id', ids);
    if (error) throw error;
    for (const p of data || []) {
      if (p.reallocated_from_payment_id) continue; // moved credit, not money
      payments.push({ id: p.id, reservation_id: scheduleToReservation.get(p.schedule_id), amount: p.amount, paid_at: p.paid_at });
    }
  }
  return payments;
}

// The position a "collected" total should footnote. `month` is 'YYYY-MM' (Lagos);
// pass it for a "this month" figure. Figures are naira. Never throws on a missing
// migration, and a failure here must not take the figure it footnotes down with it
// — callers treat a rejection as "no footnote".
async function escrowPosition(orgId, { projectId = null, repIds = null, month = null } = {}) {
  const holdings = await loadHeldHoldings(orgId, { projectId, repIds });
  const empty = { in_escrow_total: 0, in_escrow_matched: 0, in_escrow_unmatched: 0, in_escrow_matched_in_month: 0, unmatched_label: UNMATCHED_LABEL };
  if (!holdings.length) return empty;
  const payments = await loadPaymentsForReservations(orgId, [...new Set(holdings.map((h) => h.reservation_id))]);
  const alloc = allocateEscrow(holdings, payments);
  const inMonth = month
    ? alloc.rows.reduce((n, r) => n + r.matched.filter((m) => m.month === month).reduce((k, m) => k + m.kobo, 0), 0)
    : 0;
  return {
    in_escrow_total: toNaira(alloc.outstanding_kobo),
    in_escrow_matched: toNaira(alloc.matched_kobo),
    in_escrow_unmatched: toNaira(alloc.unmatched_kobo),
    in_escrow_matched_in_month: toNaira(inMonth),
    unmatched_label: UNMATCHED_LABEL,
  };
}

// For the callers that group by something else (per project in the group and
// investor views): one load, then a position per reservation set.
async function escrowAllocationFor(orgId, opts = {}) {
  const holdings = await loadHeldHoldings(orgId, opts);
  if (!holdings.length) return { rows: [], outstanding_kobo: 0, unmatched_kobo: 0, matched_kobo: 0 };
  const payments = await loadPaymentsForReservations(orgId, [...new Set(holdings.map((h) => h.reservation_id))]);
  return allocateEscrow(holdings, payments);
}

module.exports = {
  DISCLAIMER, CUSTODIAN_TYPES, STATUSES, DOC_KINDS,
  listHoldings, getHolding, summaryForReservations,
  createHolding, updateHolding, recordRelease, voidRelease,
  attachDocument, documentDownloadUrl,
  // pure, exported for tests
  redactHolding, totalsFor, translateDbError, parseAmount,
  allocateEscrow, outstandingKobo, lagosMonthOf, UNMATCHED_LABEL,
  // loaders for the "of which in escrow" lines and the forecast
  loadHeldHoldings, escrowPosition, escrowAllocationFor,
};
