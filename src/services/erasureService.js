// erasureService.js — a buyer's right to erasure under the NDPA (NDPR).
//
// The one deliberate, irreversible path in a product whose whole premise is
// "nothing is ever deleted" (softDelete.js). It lives next to softDelete.js,
// uses the same unfiltered client for the same reason — it has to see rows the
// live filter hides, soft-deleted payments included — and is reachable only
// through an owner-approved request.
//
// ── The flow ───────────────────────────────────────────────────────────────
//   1. The buyer asks, from the portal.        requestErasure()   → a pending
//      request in the approval queue (re_approval_requests, type 'erasure').
//   2. The owner decides, with a reason.       decide()           → approved or
//      rejected. Approving authorises; it erases nothing.
//   3. The owner reads the preview.            preview()          → exactly what
//      goes now, what stays and until when, what happens afterwards.
//   4. The owner carries it out.               execute()          → hard delete,
//      or partial erasure, chosen by the data, not by the caller.
//   5. Later, with no one asking.              anonymiseDue()     → the daily
//      job anonymises a partially-erased buyer once the retention period ends,
//      and deletes their stored PDFs (receipts, letters, escrow files, snag
//      photos) from Storage — every earlier render of each and a voided
//      receipt's file too, by the buyer's folders (migrations/129) — and clears
//      the signature image and signing IP captured on their documents, and that
//      IP from the signing's audit entry (migrations/102). During retention no
//      file and no signature is touched. A hard delete removes the same folders.
//
// ── Who may do what ────────────────────────────────────────────────────────
// Steps 2–4 are 'erasure.review', owner only (permissions.js, enforced by the
// routes). This file does not re-check role; it is the mechanism, not the gate.
//
// ── Why the erasing is SQL ─────────────────────────────────────────────────
// Every write that changes personal data is a database function
// (migrations/100): one call, one transaction, so an erasure never half
// happens, and the rules run under the schema tests. This file decides which
// function to call, passes the retention date in, tidies Storage afterwards,
// and writes the audit entry — which carries counts and a mode, never a name,
// a phone number or an email.
//
// The retention period is ERASURE_RETENTION_YEARS, a PLACEHOLDER pending legal
// advice (config/env.js, ndprPolicy.js).

const { supabaseRaw } = require('../middleware/orgContext');
const env = require('../config/env');
const approvals = require('./approvalService');
const policy = require('./ndprPolicy');
const { audit, auditSystem } = require('./auditService');
const { removePrivateObjects, removeObjectsUnder } = require('./documentStorage');
const contactChange = require('./contactChangeService');

const MIGRATION_HINT = 'Erasure needs migration 100_ndpr_compliance.sql applied to this database.';
const ANONYMISE_BATCH = 200;

function httpError(statusCode, message, extra = {}) {
  return Object.assign(new Error(message), { statusCode, ...extra });
}

const shortId = (id) => String(id).slice(0, 8);

function isMissingMigration(err) {
  const code = String(err?.code || '');
  return code === 'PGRST202' || code === '42883' || code === '42703' || code === '42P01';
}

async function rpc(name, args) {
  const { data, error } = await supabaseRaw.rpc(name, args);
  if (error) {
    if (isMissingMigration(error)) throw httpError(503, MIGRATION_HINT);
    throw error;
  }
  return data;
}

// ── Step 1: the buyer asks ─────────────────────────────────────────────────

// The buyer's own view of where their request stands. Never throws on an
// absent table row — a buyer with no request is simply { state: 'none' }.
async function statusForBuyer(customer) {
  if (customer.anonymised_at || customer.erasure_partial_at) {
    return { state: 'carried_out' };
  }
  const { data, error } = await supabaseRaw
    .from('re_approval_requests')
    .select('id, status, requested_at, rejection_reason, decision_reason, executed_at')
    .eq('organization_id', customer.organization_id)
    .eq('request_type', 'erasure')
    .eq('entity_id', customer.id)
    .order('requested_at', { ascending: false })
    .limit(1);
  if (error) {
    if (isMissingMigration(error)) return { state: 'none' };
    throw error;
  }
  const row = (data || [])[0];
  if (!row) return { state: 'none' };
  if (row.status === 'pending') return { state: 'pending', requested_at: row.requested_at };
  if (row.status === 'approved') return { state: 'approved', requested_at: row.requested_at };
  return {
    state: 'rejected',
    requested_at: row.requested_at,
    reason: row.rejection_reason || row.decision_reason || null,
  };
}

async function requestErasure(customer) {
  if (customer.anonymised_at || customer.erasure_partial_at) {
    throw httpError(409, 'Your data has already been erased as far as the law allows.');
  }
  const status = await statusForBuyer(customer);
  if (status.state === 'pending' || status.state === 'approved') {
    throw httpError(409, 'You already have an erasure request in progress.', { state: status.state });
  }
  try {
    const row = await approvals.openRequest(customer.organization_id, {
      requestType: 'erasure',
      entityType: 're_customers',
      entityId: customer.id,
    });
    await auditSystem({
      orgId: customer.organization_id,
      actorKind: 'buyer',
      action: 'erasure.requested',
      entityType: 're_customers',
      entityId: customer.id,
      summary: `Buyer #${shortId(customer.id)} requested erasure of their personal data`,
      metadata: { request_id: row.id },
    });
    return { state: 'pending', requested_at: row.requested_at };
  } catch (err) {
    if (err.code === '23505') throw httpError(409, 'You already have an erasure request in progress.', { state: 'pending' });
    if (isMissingMigration(err)) throw httpError(503, MIGRATION_HINT);
    throw err;
  }
}

// A buyer or prospect asked by phone, in person or on WhatsApp: staff open the same
// request the portal opens. It only OPENS it — the owner alone approves, previews and
// carries it out (erasure.review). Whoever may see the person (the route has checked)
// may ask; nobody but the owner decides. The audit entry names the person by id only.
async function requestErasureByStaff(req, customer) {
  if (customer.anonymised_at || customer.erasure_partial_at) {
    throw httpError(409, 'This person\'s data has already been erased as far as the law allows.');
  }
  const status = await statusForBuyer({ ...customer, organization_id: req.orgId });
  if (status.state === 'pending' || status.state === 'approved') {
    throw httpError(409, 'An erasure request for this person is already in progress.', { state: status.state });
  }
  try {
    const row = await approvals.openRequest(req.orgId, {
      requestType: 'erasure',
      entityType: 're_customers',
      entityId: customer.id,
      requestedBy: req.userId || null,
      payload: { origin: 'staff' },
    });
    await audit(req, {
      action: 'erasure.requested',
      entityType: 're_customers',
      entityId: customer.id,
      summary: `Erasure of buyer #${shortId(customer.id)}'s personal data requested by staff on their behalf`,
      metadata: { request_id: row.id, origin: 'staff' },
    });
    return { state: 'pending', requested_at: row.requested_at };
  } catch (err) {
    if (err.code === '23505') throw httpError(409, 'An erasure request for this person is already in progress.', { state: 'pending' });
    if (isMissingMigration(err)) throw httpError(503, MIGRATION_HINT);
    throw err;
  }
}

// ── Step 2: the owner decides ──────────────────────────────────────────────

async function getErasureRequest(orgId, requestId) {
  const row = await approvals.getById(orgId, requestId);
  if (!row || row.request_type !== 'erasure') throw httpError(404, 'Erasure request not found');
  return row;
}

function validReason(reason) {
  const text = String(reason || '').trim();
  if (text.length < policy.MIN_DECISION_REASON_LENGTH) {
    throw httpError(400, 'A reason is required, so there is a record of why this was decided.');
  }
  return text.slice(0, policy.MAX_DECISION_REASON_LENGTH);
}

async function decide(req, row, { approve, reason }) {
  const text = validReason(reason);
  const status = approve ? 'approved' : 'rejected';
  const { data, error } = await supabaseRaw
    .from('re_approval_requests')
    .update({
      status,
      decision_reason: text,
      rejection_reason: approve ? null : text,
      approvals_received: [{
        role: 'owner', user_id: req.userId || null, decision: status, decided_at: new Date().toISOString(),
      }],
    })
    .eq('id', row.id)
    .eq('organization_id', req.orgId)
    .eq('status', 'pending')
    .select()
    .maybeSingle();
  if (error) throw error;
  if (!data) throw httpError(409, 'This request has already been decided.');

  // The reason is the owner's own typed text and stays on the request row; the
  // audit entry says what happened, not why, so it can never carry a name.
  audit(req, {
    action: approve ? 'erasure.approved' : 'erasure.rejected',
    entityType: 're_customers',
    entityId: row.entity_id,
    summary: `Erasure request for buyer #${shortId(row.entity_id)} ${status}`,
    metadata: { request_id: row.id },
  });
  return data;
}

// ── Step 3: what would happen ──────────────────────────────────────────────

async function loadBuyer(orgId, customerId) {
  const { data, error } = await supabaseRaw
    .from('re_customers')
    .select('id, full_name, erasure_partial_at, anonymised_at')
    .eq('id', customerId)
    .eq('organization_id', orgId)
    .maybeSingle();
  if (error) throw error;
  return data;
}

async function computePreview(orgId, customerId) {
  const buyer = await loadBuyer(orgId, customerId);
  if (!buyer) throw httpError(404, 'This buyer no longer exists, so there is nothing left to erase.');
  const [footprint, scrub] = await Promise.all([
    rpc('re_buyer_erasure_footprint', { p_org: orgId, p_customer: customerId }),
    rpc('re_buyer_scrub_preview', { p_org: orgId, p_customer: customerId }),
  ]);
  const preview = policy.buildPreview({ footprint, scrub, years: env.erasure.retentionYears });
  return {
    ...preview,
    buyer: { id: buyer.id, full_name: buyer.full_name, reference: `buyer #${shortId(buyer.id)}`, already_partially_erased: Boolean(buyer.erasure_partial_at) },
    footprint,
  };
}

// For the owner's queue: requests awaiting a decision and approved ones not
// yet carried out, each with the buyer's name (the owner is the one person
// entitled to it here). Nothing in the response is cached anywhere.
async function queue(orgId) {
  const { data, error } = await supabaseRaw
    .from('re_approval_requests')
    .select('id, status, requested_at, decision_reason, executed_at, entity_id, payload')
    .eq('organization_id', orgId)
    .eq('request_type', 'erasure')
    .or('status.eq.pending,and(status.eq.approved,executed_at.is.null)')
    .order('requested_at', { ascending: true });
  if (error) {
    if (isMissingMigration(error)) return [];
    throw error;
  }
  const ids = [...new Set((data || []).map((r) => r.entity_id))];
  const names = new Map();
  if (ids.length) {
    const { data: buyers, error: buyersErr } = await supabaseRaw
      .from('re_customers').select('id, full_name').eq('organization_id', orgId).in('id', ids);
    if (buyersErr) throw buyersErr;
    for (const b of buyers || []) names.set(b.id, b.full_name);
  }
  return (data || []).map((r) => ({
    id: r.id,
    status: r.status,
    requested_at: r.requested_at,
    decision_reason: r.decision_reason,
    // Who asked: the buyer from the portal (no payload), staff on their behalf, or the
    // retention review of a long-quiet prospect. A label, never the person's data.
    origin: r.payload?.origin || 'buyer',
    buyer: { id: r.entity_id, full_name: names.get(r.entity_id) || null, reference: `buyer #${shortId(r.entity_id)}` },
  }));
}

async function previewFor(orgId, requestId) {
  const row = await getErasureRequest(orgId, requestId);
  if (row.status === 'rejected') throw httpError(409, 'This request was rejected; there is nothing to preview.');
  if (row.executed_at) throw httpError(409, 'This request has already been carried out.');
  return { request: { id: row.id, status: row.status, requested_at: row.requested_at }, ...(await computePreview(orgId, row.entity_id)) };
}

// ── Step 4: carry it out ───────────────────────────────────────────────────

// The Storage objects that belong to a buyer who is about to be hard deleted.
// By definition they have no documents or escrow files (that is what made
// them eligible); what is left is snag photos, which are private objects keyed
// from their handover checklists.
async function storagePathsForBuyer(orgId, customerId) {
  const { data: reservations, error } = await supabaseRaw
    .from('re_reservations').select('id').eq('organization_id', orgId).eq('customer_id', customerId);
  if (error) throw error;
  const reservationIds = (reservations || []).map((r) => r.id);
  if (!reservationIds.length) return [];

  const { data: checklists, error: checklistErr } = await supabaseRaw
    .from('re_handover_checklists').select('id').eq('organization_id', orgId).in('reservation_id', reservationIds);
  if (checklistErr) throw checklistErr;
  const checklistIds = (checklists || []).map((c) => c.id);
  if (!checklistIds.length) return [];

  const { data: items, error: itemsErr } = await supabaseRaw
    .from('re_snagging_items').select('photo_url').eq('organization_id', orgId)
    .in('checklist_id', checklistIds).not('photo_url', 'is', null);
  if (itemsErr) throw itemsErr;
  return (items || []).map((i) => i.photo_url);
}

// Every Storage folder that holds a file of this buyer's (migrations/129): each
// of their documents' folders, so older renders and a voided receipt's file go
// too, plus their reservation, escrow and snag folders. Ids only. Until 129 is
// applied the function is missing and only the paths a row points at are
// removed, as before.
async function storagePrefixesForBuyer(orgId, customerId) {
  const { data, error } = await supabaseRaw.rpc('re_buyer_storage_prefixes', { p_org: orgId, p_customer: customerId });
  if (error) {
    if (isMissingMigration(error)) return [];
    throw error;
  }
  return Array.isArray(data) ? data : [];
}

async function execute(req, requestId) {
  const row = await getErasureRequest(req.orgId, requestId);
  if (row.status !== 'approved') throw httpError(409, 'Approve the request before carrying it out.');
  if (row.executed_at) throw httpError(409, 'This request has already been carried out.');

  // Claim it first. Two clicks, or two owners, cannot both run it: the second
  // update matches no row.
  const { data: claimed, error: claimErr } = await supabaseRaw
    .from('re_approval_requests')
    .update({ executed_at: new Date().toISOString() })
    .eq('id', row.id).eq('organization_id', req.orgId).is('executed_at', null)
    .select('id').maybeSingle();
  if (claimErr) {
    if (isMissingMigration(claimErr)) throw httpError(503, MIGRATION_HINT);
    throw claimErr;
  }
  if (!claimed) throw httpError(409, 'This request has already been carried out.');

  const release = () => supabaseRaw.from('re_approval_requests')
    .update({ executed_at: null }).eq('id', row.id).eq('organization_id', req.orgId);

  const customerId = row.entity_id;
  let mode;
  let outcome;
  let retentionUntilDate = null;
  let storage = { removed: 0, failed: [] };
  let folders = { removed: 0, failed: [] };

  try {
    // A phone number or email the buyer proposed from the portal and nobody has
    // decided yet must not outlive their erasure (migrations/103).
    await contactChange.discardPendingFor(req.orgId, customerId);

    const preview = await computePreview(req.orgId, customerId);
    mode = preview.mode;
    retentionUntilDate = preview.retention.until;

    if (mode === 'hard_delete') {
      // Read before the delete: afterwards the rows that name the folders are gone.
      const paths = await storagePathsForBuyer(req.orgId, customerId);
      const prefixes = await storagePrefixesForBuyer(req.orgId, customerId);
      outcome = await rpc('re_hard_delete_buyer', { p_org: req.orgId, p_customer: customerId });
      // After the database commit, never before: a file that outlives its row
      // is a leak we can report; a row that outlives its file is a broken record.
      storage = await removePrivateObjects(paths);
      folders = await removeObjectsUnder(prefixes);
      if (folders.failed.length) {
        console.error(`[erasure] buyer ${shortId(customerId)}: ${folders.failed.length} storage folder(s) could not be cleared: ${folders.failed.join(', ')}`);
      }
    } else {
      outcome = await rpc('re_erase_buyer_partial', {
        p_org: req.orgId, p_customer: customerId, p_anonymise_after: retentionUntilDate,
      });
    }
  } catch (err) {
    await release();
    // The records changed between the preview and the click.
    if (err.code === 'P0901') {
      throw httpError(409, 'A payment or other financial record now exists for this buyer. Open the preview again.');
    }
    throw err;
  }

  // Counts and a mode — never a name, phone or email.
  const result = {
    mode,
    retention_until: retentionUntilDate,
    scrubbed: outcome.scrubbed || {},
    deleted: outcome.deleted || null,
    // Rows kept without the person (migrations/116): sales inquiries.
    anonymised: outcome.anonymised || null,
    storage_removed: storage.removed + folders.removed,
    storage_failed: storage.failed.length,
    storage_folders_failed: folders.failed.length,
  };
  await supabaseRaw.from('re_approval_requests')
    .update({ execution_result: result }).eq('id', row.id).eq('organization_id', req.orgId);

  await audit(req, {
    action: 'buyer.erased',
    entityType: 're_customers',
    entityId: customerId,
    summary: mode === 'hard_delete'
      ? `Buyer #${shortId(customerId)} permanently deleted${row.payload?.origin === 'prospect_retention' ? ' after a retention review' : ' at their request'}`
      : `Buyer #${shortId(customerId)} partially erased at their request; identity retained until ${retentionUntilDate}`,
    metadata: { request_id: row.id, ...result },
  });

  return result;
}

// ── Step 5: the daily job ──────────────────────────────────────────────────

// UTC, to agree with current_date inside re_anonymise_buyer.
const utcToday = () => new Date().toISOString().slice(0, 10);

async function anonymiseDue({ batch = ANONYMISE_BATCH } = {}) {
  const { data, error } = await supabaseRaw
    .from('re_customers')
    .select('id, organization_id')
    .is('anonymised_at', null)
    .not('erasure_anonymise_after', 'is', null)
    .lte('erasure_anonymise_after', utcToday())
    .limit(batch);
  if (error) {
    if (isMissingMigration(error)) return { due: 0, anonymised: 0, failed: 0, files_removed: 0, files_failed: 0 };
    throw error;
  }

  let anonymised = 0;
  let failed = 0;
  let filesRemoved = 0;
  let filesFailed = 0;
  for (const buyer of data || []) {
    try {
      const outcome = await rpc('re_anonymise_buyer', { p_org: buyer.organization_id, p_customer: buyer.id });
      // The database has already cleared every path that pointed at these
      // files (migrations/101) and handed them back; the objects go only now,
      // after that commit. Whatever Storage refuses is named in the log — the
      // paths are ids, not personal data — so it can be removed by hand.
      const storage = await removePrivateObjects(outcome.storage_paths || []);
      if (storage.failed.length) {
        console.error(`[erasure] buyer ${shortId(buyer.id)}: ${storage.failed.length} stored file(s) could not be removed: ${storage.failed.join(', ')}`);
      }
      // Then everything else in the buyer's folders (migrations/129): older
      // renders of each document and the file of a voided receipt, which no row
      // points at any more. The anonymisation has committed, so a failure here is
      // reported, never counted as a failed anonymisation.
      let folders = { removed: 0, failed: [] };
      try {
        folders = await removeObjectsUnder(await storagePrefixesForBuyer(buyer.organization_id, buyer.id));
      } catch (err) {
        folders = { removed: 0, failed: ['(could not read the folders)'] };
        console.error(`[erasure] buyer ${shortId(buyer.id)}: could not read their storage folders:`, err.message);
      }
      if (folders.failed.length) {
        console.error(`[erasure] buyer ${shortId(buyer.id)}: ${folders.failed.length} storage folder(s) could not be cleared: ${folders.failed.join(', ')}`);
      }
      filesRemoved += storage.removed + folders.removed;
      filesFailed += storage.failed.length;
      await auditSystem({
        orgId: buyer.organization_id,
        action: 'buyer.anonymised',
        entityType: 're_customers',
        entityId: buyer.id,
        summary: `Buyer #${shortId(buyer.id)} anonymised: the retention period has ended`,
        metadata: {
          files_removed: storage.removed + folders.removed,
          files_failed: storage.failed.length,
          folders_failed: folders.failed.length,
          documents_cleared: outcome.documents_cleared || 0,
          signatures_cleared: outcome.signatures_cleared || 0,
          audit_ips_cleared: outcome.audit_ips_cleared || 0,
        },
      });
      anonymised += 1;
    } catch (err) {
      failed += 1;
      // message only — a driver error's detail can quote the row.
      console.error(`[erasure] could not anonymise buyer ${shortId(buyer.id)}:`, err.message);
    }
  }
  return { due: (data || []).length, anonymised, failed, files_removed: filesRemoved, files_failed: filesFailed };
}

module.exports = {
  statusForBuyer,
  requestErasure,
  requestErasureByStaff,
  decide,
  queue,
  previewFor,
  execute,
  anonymiseDue,
  getErasureRequest,
};
