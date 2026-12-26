// softDelete.js — nothing in this product is ever really deleted.
//
// A developer who removes a buyer who has paid ₦15m across eighteen months must
// not be one click away from losing that, and in a dispute "we deleted it" is
// not an answer anybody wants to give a lawyer. So a delete stamps deleted_at,
// the row leaves every read the application makes, and it stays in the database
// and in the audit log permanently.
//
// ── THE RULE EVERY READ FOLLOWS ────────────────────────────────────────────
//   .is('deleted_at', null)
//
// It is one line, it is easy to forget, and forgetting it means deleted buyers
// reappearing in a list. `live()` exists so the filter has a name worth reading
// and so a grep for it finds every place that reads domain data.
//
// ── WHAT CANNOT BE DELETED, AND WHY ────────────────────────────────────────
// re_audit_log and re_notifications have no deleted_at column at all. They are
// records of what happened and what was sent; a nullable deleted_at on either
// would imply the evidence can be withdrawn, which is the opposite of why they
// exist. Nothing here can touch them.
//
// ── CASCADES ───────────────────────────────────────────────────────────────
// Postgres FK cascades are on the HARD delete path, which nothing uses any
// more, so a soft delete cascades through the CHILDREN map below instead. It is
// explicit on purpose: deleting a buyer should take their reservations with
// them, and deleting a project should not silently erase a year of payments
// without saying how many rows it touched.

// supabaseRaw, not supabaseAdmin: this module is the one place that has to SEE
// deleted rows. supabaseAdmin auto-filters them out (see orgContext), which
// would make listDeleted return nothing and restore find nothing.
const { supabaseRaw: supabaseAdmin } = require('../middleware/orgContext');
const { audit } = require('./auditService');
const entitlements = require('./entitlements');

// The deletable tables a plan counts. Neither is a child of another in CHILDREN, so restoring
// one row brings back exactly one counted record (asserted in plans.test.js).
const LIMITED_TABLES = { re_customers: 'buyers', re_projects: 'projects' };

// Every table that carries deleted_at. Anything not here has no soft-delete
// concept and cannot be reached through this module.
const DELETABLE = new Set([
  're_projects', 're_units', 're_customers', 're_sales_reps', 're_reservations',
  're_installment_plans', 're_installment_schedule', 're_payments', 're_documents',
  're_tasks', 're_commissions', 're_payment_promises', 're_ai_briefs',
  // Escrow (migrations/096): only a holding is deleted directly (recycle.js
  // 'escrow'). Its releases are never deleted on their own — a wrong release
  // is voided — they leave and come back with their holding.
  're_escrow_holdings',
]);

// What a delete takes with it, and the column that links child to parent.
// Depth-first, so the deepest rows are stamped before the row they hang off —
// which means a failure part-way through leaves children deleted under a live
// parent (recoverable and visible) rather than a live child under a deleted
// parent (invisible and orphaned).
// AUDIT FIX (D1) — the tables added below (migrations/083) are real children
// of a project, a buyer, a reservation or a joint sale that shipped after
// this map was first written and were never added to it: deleting the
// parent left them live forever, visible through every screen and export
// that reads them directly (src/routes/reports.js's community CSV export was
// a live example — see orgContext.js's SOFT_DELETABLE comment). Deliberately
// NOT extended to re_attendance, re_log_entries, re_campaigns,
// re_email_templates, re_receipt_templates, re_push_subscriptions,
// re_sessions, re_recovery_playbook, re_developer_dna, re_feature_events or
// re_ai_conversations — none of them are children of a project, a buyer or a
// reservation (they key off organization_id or user_id alone), so there is
// no parent delete here for them to cascade from; re_ai_conversations is
// additionally documented (migrations/078) as a permanent record, same
// reasoning as re_audit_log.
const CHILDREN = {
  // re_forecast_snapshots (migrations/098) leave and return with their
  // project, so the accuracy view compares a forecast that included a
  // project's installments against actual payments that include them too.
  re_projects: [['re_units', 'project_id'], ['re_community_posts', 'project_id'], ['re_forecast_snapshots', 'project_id']],
  re_units: [['re_reservations', 'unit_id']],
  re_customers: [
    ['re_reservations', 'customer_id'], ['re_payment_promises', 'customer_id'],
    ['re_legal_cases', 'customer_id'], ['re_financing_requests', 'customer_id'],
    ['re_hardship_requests', 'customer_id'], ['re_messages', 'customer_id'],
    ['re_scheduled_messages', 'customer_id'], ['re_community_posts', 'customer_id'],
    ['re_customer_referrals', 'referring_customer_id'], ['re_customer_referrals', 'referred_customer_id'],
  ],
  re_reservations: [
    ['re_installment_plans', 'reservation_id'],
    ['re_documents', 'reservation_id'],
    ['re_commissions', 'reservation_id'],
    ['re_tasks', 'related_reservation_id'],
    ['re_legal_cases', 'reservation_id'],
    ['re_financing_requests', 'reservation_id'],
    ['re_hardship_requests', 'reservation_id'],
    ['re_satisfaction_surveys', 'reservation_id'],
    ['re_joint_sales', 'reservation_id'],
    ['re_escrow_holdings', 'reservation_id'],
  ],
  re_escrow_holdings: [['re_escrow_releases', 'holding_id'], ['re_escrow_documents', 'holding_id']],
  re_installment_plans: [['re_installment_schedule', 'plan_id']],
  re_installment_schedule: [['re_payments', 'schedule_id'], ['re_payment_promises', 'schedule_id']],
  re_payments: [['re_commissions', 'payment_id']],
  re_joint_sales: [['re_joint_sale_parties', 'joint_sale_id']],
  re_community_posts: [['re_community_replies', 'post_id']],
};

// Applies the live filter. Use it on every read of a deletable table:
//   live(supabaseAdmin.from('re_customers').select('*')).eq('organization_id', orgId)
const live = (query) => query.is('deleted_at', null);

// ── Delete ─────────────────────────────────────────────────────────────────
// Returns { deleted: { table: count } }, so the caller can tell the operator
// what actually happened rather than "done".
async function softDelete(req, table, id, { reason = null } = {}) {
  if (!DELETABLE.has(table)) {
    throw Object.assign(new Error(`${table} cannot be deleted.`), { statusCode: 400 });
  }

  // re_units is deliberately not in CHILDREN below a reservation — deleting a
  // buyer's reservation must not delete the unit itself, which can outlive
  // any number of reservations. But nothing else releases it either: a
  // deleted reservation's unit used to stay 'reserved'/'sold' forever, with
  // no route anywhere in the product able to set it back — PATCH /units/:id
  // deliberately refuses to touch status, precisely to stop a unit being
  // sold twice. Selected here, before the cascade runs, from the reservation
  // being deleted.
  const { data: row, error: findError } = await supabaseAdmin
    .from(table)
    .select(table === 're_reservations' ? 'id, unit_id, status' : 'id')
    .eq('id', id)
    .eq('organization_id', req.orgId)
    .is('deleted_at', null)
    .maybeSingle();
  if (findError) throw findError;
  if (!row) return { notFound: true };

  // Deleting a buyer cascades through reservations, but the unit belongs to
  // inventory rather than to the buyer. Collect those unit ids before the
  // child rows are stamped so a deleted reservation cannot hold a unit in
  // `reserved` forever.
  //
  // A CANCELLED reservation is skipped: it no longer holds its unit (the
  // one-live-reservation index in migrations/005 excludes it), so that unit
  // may since have been reserved by a different buyer. Releasing it here
  // would mark someone else's unit `available` under their live reservation.
  let releasedUnitIds = [];
  if (table === 're_customers') {
    const { data: reservations, error: reservationError } = await supabaseAdmin
      .from('re_reservations')
      .select('unit_id')
      .eq('customer_id', id)
      .eq('organization_id', req.orgId)
      .is('deleted_at', null)
      .neq('status', 'cancelled')
      .not('unit_id', 'is', null);
    if (reservationError) throw reservationError;
    releasedUnitIds = [...new Set((reservations || []).map((r) => r.unit_id))];
  } else if (table === 're_reservations' && row.unit_id && row.status !== 'cancelled') {
    releasedUnitIds = [row.unit_id];
  }

  const stamp = { deleted_at: new Date().toISOString(), deleted_by: req.userId || null };
  const deleted = {};

  await cascade(table, [id], req.orgId, stamp, deleted);

  if (releasedUnitIds.length) {
    await supabaseAdmin
      .from('re_units')
      .update({ status: 'available' })
      .in('id', releasedUnitIds)
      .eq('organization_id', req.orgId);
  }

  const total = Object.values(deleted).reduce((sum, n) => sum + n, 0);

  audit(req, {
    action: `${table.replace(/^re_/, '')}.deleted`,
    entityType: table,
    entityId: id,
    summary: `Soft-deleted 1 ${table.replace(/^re_/, '').replace(/s$/, '')} and ${total - 1} related record(s)`
      + (reason ? ` — ${reason}` : ''),
    metadata: { deleted, reason, recoverable: true },
  });

  return { deleted, total };
}

async function cascade(table, ids, orgId, stamp, tally) {
  if (!ids.length) return;

  // Children first, so nothing is ever live underneath a deleted parent.
  for (const [childTable, foreignKey] of CHILDREN[table] || []) {
    const { data: children } = await supabaseAdmin
      .from(childTable)
      .select('id')
      .in(foreignKey, ids)
      .eq('organization_id', orgId)
      .is('deleted_at', null);

    await cascade(childTable, (children || []).map((c) => c.id), orgId, stamp, tally);
  }

  const { data, error } = await supabaseAdmin
    .from(table)
    .update(stamp)
    .in('id', ids)
    .eq('organization_id', orgId)
    .is('deleted_at', null)
    .select('id');
  if (error) throw error;

  tally[table] = (tally[table] || 0) + (data?.length || 0);
}

// ── Impact preview ─────────────────────────────────────────────────────────
// Same walk as cascade(), but read-only — no update, no audit entry — so a
// delete's confirmation dialog can say "this removes 1 buyer, 1 reservation,
// 12 installments and 4 payments" instead of the generic, id-blind text it
// used to fall back to.
async function previewImpact(orgId, table, id) {
  if (!DELETABLE.has(table)) {
    throw Object.assign(new Error(`${table} cannot be deleted.`), { statusCode: 400 });
  }

  const { data: row, error } = await supabaseAdmin
    .from(table)
    .select('id')
    .eq('id', id)
    .eq('organization_id', orgId)
    .is('deleted_at', null)
    .maybeSingle();
  if (error) throw error;
  if (!row) return { notFound: true };

  const counted = {};
  await countCascade(table, [id], orgId, counted);

  return { counted, total: Object.values(counted).reduce((sum, n) => sum + n, 0) };
}

async function countCascade(table, ids, orgId, tally) {
  if (!ids.length) return;

  tally[table] = (tally[table] || 0) + ids.length;

  for (const [childTable, foreignKey] of CHILDREN[table] || []) {
    const { data: children } = await supabaseAdmin
      .from(childTable)
      .select('id')
      .in(foreignKey, ids)
      .eq('organization_id', orgId)
      .is('deleted_at', null);

    await countCascade(childTable, (children || []).map((c) => c.id), orgId, tally);
  }
}

// ── Restore ────────────────────────────────────────────────────────────────
// The reason soft delete is worth having. Restores the row and everything that
// went down with it, matched on the same deleted_at instant — so restoring a
// buyer does not resurrect a reservation that had been deleted separately a
// month earlier.
async function restore(req, table, id) {
  if (!DELETABLE.has(table)) {
    throw Object.assign(new Error(`${table} cannot be restored.`), { statusCode: 400 });
  }

  const { data: row } = await supabaseAdmin
    .from(table)
    .select('id, deleted_at')
    .eq('id', id)
    .eq('organization_id', req.orgId)
    .not('deleted_at', 'is', null)
    .maybeSingle();

  if (!row) return { notFound: true };

  // A restore may not take the workspace past its plan's limit (403 plan_limit_reached).
  // Asked before anything is written. Payments, voids and reads are not gated.
  if (LIMITED_TABLES[table]) await entitlements.assertCanRestore(req.orgId, LIMITED_TABLES[table]);

  // Deleting a buyer or reservation releases its unit (softDelete above), so
  // by restore time the unit may have been reserved for somebody else.
  // Restoring the old reservation regardless used to fail part-way through
  // on uniq_re_active_reservation_per_unit — after the buyer row itself was
  // already restored. So the conflict is checked BEFORE anything is written:
  // a reservation whose unit is no longer free stays in the bin with its
  // whole subtree (plan, schedule, payments, documents …), the buyer and
  // everything else comes back, and the caller gets a warning naming the
  // unit. The payment history is not lost — it is restorable later, from
  // the bin, once the unit is free again.
  const blocked = await findBlockedReservations(table, id, req.orgId, row.deleted_at);

  if (table === 're_reservations' && blocked.length) {
    // Restoring a reservation is restoring its claim on the unit; without
    // the unit there is nothing to restore.
    throw Object.assign(new Error(blocked[0].warning.replace(/^Buyer restored, but their/, 'Cannot restore this reservation:')), { statusCode: 409 });
  }

  const exclude = {};
  if (blocked.length) {
    exclude.re_reservations = new Set(blocked.map((b) => b.id));
    await collectSubtree('re_reservations', blocked.map((b) => b.id), req.orgId, row.deleted_at, exclude);
  }

  const restored = {};
  await uncascade(table, [id], req.orgId, row.deleted_at, restored, exclude);

  const warnings = blocked.map((b) => b.warning);

  audit(req, {
    action: `${table.replace(/^re_/, '')}.restored`,
    entityType: table,
    entityId: id,
    summary: `Restored from deletion, with ${Object.values(restored).reduce((s, n) => s + n, 0) - 1} related record(s)`
      + (blocked.length ? `; ${blocked.length} reservation(s) left in the bin because the unit is no longer free` : ''),
    metadata: {
      restored,
      deleted_at: row.deleted_at,
      ...(blocked.length ? { reservations_left_deleted: blocked.map((b) => ({ id: b.id, unit_id: b.unit_id })) } : {}),
    },
  });

  return { restored, warnings };
}

// Reservations that came down with this delete and still claim a unit
// (anything but cancelled — a cancelled reservation holds nothing), whose
// unit is no longer free for them.
//
// "Free" means no OTHER live reservation claims the unit and the unit itself
// still exists. Deliberately not `re_units.status === 'available'`: data
// deleted before the release-on-delete fix left units stuck at 'reserved'
// with nobody holding them (the audit's unit A-001), and requiring
// 'available' would strand exactly those restores forever.
async function findBlockedReservations(table, id, orgId, deletedAt) {
  if (table !== 're_customers' && table !== 're_reservations') return [];

  const { data: reservations, error } = await supabaseAdmin
    .from('re_reservations')
    .select('id, unit_id, status')
    .eq(table === 're_customers' ? 'customer_id' : 'id', id)
    .eq('organization_id', orgId)
    .eq('deleted_at', deletedAt)
    .neq('status', 'cancelled')
    .not('unit_id', 'is', null);
  if (error) throw error;

  const blocked = [];
  for (const reservation of reservations || []) {
    const { data: unit, error: unitErr } = await supabaseAdmin
      .from('re_units')
      .select('id, unit_number, deleted_at')
      .eq('id', reservation.unit_id)
      .eq('organization_id', orgId)
      .maybeSingle();
    if (unitErr) throw unitErr;
    const label = unit?.unit_number || 'unit';

    if (!unit || unit.deleted_at) {
      blocked.push({
        ...reservation,
        warning: `Buyer restored, but their previous unit ${label} has been removed from inventory.`,
      });
      continue;
    }

    const { data: holders, error: holderErr } = await supabaseAdmin
      .from('re_reservations')
      .select('id')
      .eq('unit_id', reservation.unit_id)
      .eq('organization_id', orgId)
      .is('deleted_at', null)
      .in('status', ['reserved', 'confirmed', 'completed'])
      .neq('id', reservation.id)
      .limit(1);
    if (holderErr) throw holderErr;

    if (holders?.length) {
      blocked.push({
        ...reservation,
        warning: `Buyer restored, but their previous unit ${label} is now reserved by someone else.`,
      });
    }
  }
  return blocked;
}

// Every row under `ids` that went down in the same delete, gathered into
// `acc` (table → Set of ids) so uncascade can leave the whole subtree
// deleted. Rows reachable by two parents — a payment promise is a child of
// both the buyer and the schedule, a legal case of both the buyer and the
// reservation — are caught here through their reservation-side parent, so
// restoring the buyer cannot bring back a promise against a schedule that is
// still in the bin.
async function collectSubtree(table, ids, orgId, deletedAt, acc) {
  if (!ids.length) return;
  for (const [childTable, foreignKey] of CHILDREN[table] || []) {
    const { data: children, error } = await supabaseAdmin
      .from(childTable)
      .select('id')
      .in(foreignKey, ids)
      .eq('organization_id', orgId)
      .eq('deleted_at', deletedAt);
    if (error) throw error;
    const childIds = (children || []).map((c) => c.id);
    if (!childIds.length) continue;
    acc[childTable] = acc[childTable] || new Set();
    childIds.forEach((cid) => acc[childTable].add(cid));
    await collectSubtree(childTable, childIds, orgId, deletedAt, acc);
  }
}

async function uncascade(table, ids, orgId, deletedAt, tally, exclude = {}) {
  if (exclude[table]) ids = ids.filter((rowId) => !exclude[table].has(rowId));
  if (!ids.length) return;

  const { data, error } = await supabaseAdmin
    .from(table)
    .update({ deleted_at: null, deleted_by: null })
    .in('id', ids)
    .eq('organization_id', orgId)
    .eq('deleted_at', deletedAt)
    .select('id');
  if (error) throw error;

  tally[table] = (tally[table] || 0) + (data?.length || 0);

  for (const [childTable, foreignKey] of CHILDREN[table] || []) {
    const { data: children } = await supabaseAdmin
      .from(childTable)
      .select('id')
      .in(foreignKey, ids)
      .eq('organization_id', orgId)
      .eq('deleted_at', deletedAt);

    await uncascade(childTable, (children || []).map((c) => c.id), orgId, deletedAt, tally, exclude);
  }

  // Re-claim the unit for each reservation that came back. Every restored
  // reservation passed findBlockedReservations, so no one else holds its
  // unit; the status is set outright (not only from 'available'), which
  // also repairs a unit left stale at 'reserved' by a pre-fix delete.
  if (table === 're_reservations') {
    const { data: reservations, error: resErr } = await supabaseAdmin
      .from('re_reservations')
      .select('unit_id, status')
      .eq('organization_id', orgId)
      .in('id', ids)
      .is('deleted_at', null)
      .in('status', ['reserved', 'confirmed', 'completed'])
      .not('unit_id', 'is', null);
    if (resErr) throw resErr;
    for (const reservation of reservations || []) {
      const { error: unitErr } = await supabaseAdmin
        .from('re_units')
        .update({ status: reservation.status === 'completed' ? 'sold' : 'reserved' })
        .eq('id', reservation.unit_id)
        .eq('organization_id', orgId)
        .is('deleted_at', null);
      if (unitErr) throw unitErr;
    }
  }
}

// ── The bin ────────────────────────────────────────────────────────────────
// Recently deleted rows, so "restore" is something an operator can find
// unaided rather than a support request.
async function listDeleted(orgId, table, limit = 100) {
  if (!DELETABLE.has(table)) {
    throw Object.assign(new Error(`${table} has no deleted rows to list.`), { statusCode: 400 });
  }

  const { data, error } = await supabaseAdmin
    .from(table)
    .select('*')
    .eq('organization_id', orgId)
    .not('deleted_at', 'is', null)
    .order('deleted_at', { ascending: false })
    .limit(Math.min(limit, 300));
  if (error) throw error;
  return data || [];
}

module.exports = { live, softDelete, restore, listDeleted, previewImpact, DELETABLE, CHILDREN, LIMITED_TABLES };
