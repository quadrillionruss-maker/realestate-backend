// rbac.js — the Express half of the permission model.
//
// src/services/permissions.js holds the rules and knows nothing about HTTP.
// This file is the thin adapter: it reads req.orgRole (set by orgContext) and
// turns a `false` into a 403 with a sentence somebody can act on.
//
// It also owns the two ROW-level scopes, because both need a database read
// and both are asked for on nearly every request a sales rep makes:
//
//   salesRepIdsFor(req)  which re_sales_reps rows are this user
//   scopeReservations()  the .in() that follows from it
//
// ── WHY re_sales_reps AND NOT users ────────────────────────────────────────
// "A sales rep's own reservations" is the single most consequential detail in
// this whole model, and the obvious reading of it is wrong.
// re_reservations.sales_rep_id and re_commissions.sales_rep_id reference
// re_sales_reps(id) — NOT users(id). re_sales_reps is its own table with its
// own id and a user_id pointing at the person. So filtering
// `sales_rep_id = req.userId` matches nothing at all, and a rep would see an
// empty product; filtering nothing would show them the whole company's book.
// The correct filter is two steps: find the re_sales_reps rows for this user
// in this org, then filter by `sales_rep_id in (those ids)`.
//
// Matched on user_id, not on email. The existing workload/reassign code in
// routes/settings.js matches reps to people by email address, which breaks
// silently the first time somebody changes theirs — a rep would keep their
// reservations and lose their identity, or worse, inherit somebody else's.

const { canAccess, denialMessage, normalizeRole } = require('../services/permissions');
const { supabaseAdmin } = require('./orgContext');

// can(req, 'financial.view') — the one way a handler asks a permission
// question about the caller. It carries the branch manager's toggles
// (req.orgBranchPermissions) along with the role; calling canAccess with
// req.orgRole alone would silently answer as if every toggle were at its
// default.
function can(req, action) {
  return canAccess(req.orgRole, action, req.orgBranchPermissions);
}

// requirePermission('payments.waive') — mounted per route, after orgContext.
function requirePermission(action) {
  return function (req, res, next) {
    if (!can(req, action)) {
      return res.status(403).json({
        success: false,
        code: 'forbidden',
        error: denialMessage(req.orgRole, action),
      });
    }
    next();
  };
}

// The same check inside a handler, for the routes that branch on the request
// body rather than the path — PATCH /commissions/status is 'approved' for a
// sales director and 'paid' for the owner alone, and that cannot be a
// middleware because it depends on what was posted.
function assertPermission(req, res, action) {
  if (can(req, action)) return true;
  res.status(403).json({
    success: false,
    code: 'forbidden',
    error: denialMessage(req.orgRole, action),
  });
  return false;
}

// Which re_sales_reps rows are this caller, in this org. Cached on the request
// because a single handler can need it three times (list, count, filter) and
// it never changes mid-request.
//
// Returns [] for somebody who has never been tagged as a rep — which is a real
// and correct state, not an error: a sales executive invited this morning has
// a team_members row and no re_sales_reps row until an owner adds them. They
// see nothing rather than everything, which is the safe direction.
async function salesRepIdsFor(req) {
  if (req._salesRepIds) return req._salesRepIds;

  let ids = [];
  try {
    const { data, error } = await supabaseAdmin
      .from('re_sales_reps')
      .select('id')
      .eq('organization_id', req.orgId)
      .eq('user_id', req.userId);
    if (error) throw error;
    ids = (data || []).map((row) => row.id);
  } catch (err) {
    // Log the message only, never the raw driver error — see CLAUDE.md on
    // .detail/.hint quoting row values into Render's log retention.
    console.warn('[rbac] could not resolve sales rep identity:', err.message);
  }

  req._salesRepIds = ids;
  return ids;
}

// True when this role only ever sees rows it owns. Everything else in the
// product reads "can they open this screen"; this reads "how much of it".
function isOwnRecordsOnly(role) {
  return normalizeRole(role) === 'sales_rep';
}

// A uuid that cannot match anything, used to make an `.in()` return zero rows
// rather than being dropped. Supabase's `.in('col', [])` is not reliably an
// empty result across versions, and "the filter silently did nothing" on a
// permission filter is the worst possible failure mode.
const MATCHES_NOTHING = '00000000-0000-0000-0000-000000000000';

// ── Is this record in the caller's own book? (audit C1-M5) ──────────────────
// The list and detail routes filter a Sales Executive to their own book; the
// routes that reach a record BY ID from somewhere else — the per-record audit
// trail, a document download, the project timeline — used to apply nothing, so
// a colleague's sale (buyer's name, amount, receipt) was one id away.
//
// A record is in the book when it leads to one of the caller's reservations
// (re_reservations.sales_rep_id is one of salesRepIdsFor — never the user id
// itself) or to a buyer they entered (re_customers.created_by_user_id, the rule
// routes/customers.js applies). How each table leads there is BOOK_LINKS; a
// table not listed is outside every book unless OPEN_TO_EVERY_ROLE names it.
// Every other role sees the whole workspace, so this is true for them.
const OPEN_TO_EVERY_ROLE = new Set(['re_units', 're_projects', 're_construction_milestones']);
const BOOK_LINKS = {
  re_reservations: { self: 'reservation' },
  re_customers: { self: 'customer' },
  re_installment_plans: { reservation: 'reservation_id' },
  re_installment_schedule: { via: ['re_installment_plans', 'plan_id'] },
  re_payments: { via: ['re_installment_schedule', 'schedule_id'] },
  re_payment_promises: { customer: 'customer_id', via: ['re_installment_schedule', 'schedule_id'] },
  re_documents: { reservation: 'reservation_id' },
  re_commissions: { salesRep: 'sales_rep_id', reservation: 'reservation_id' },
  re_hardship_requests: { reservation: 'reservation_id', customer: 'customer_id' },
  re_financing_requests: { reservation: 'reservation_id', customer: 'customer_id' },
  re_legal_cases: { reservation: 'reservation_id', customer: 'customer_id' },
  re_handover_checklists: { reservation: 'reservation_id' },
  re_snagging_items: { via: ['re_handover_checklists', 'checklist_id'] },
  re_escrow_holdings: { reservation: 'reservation_id' },
  re_escrow_releases: { via: ['re_escrow_holdings', 'holding_id'] },
  re_escrow_documents: { via: ['re_escrow_holdings', 'holding_id'] },
  re_messages: { customer: 'customer_id' },
  re_activities: { customer: 'customer_id' },
  re_scheduled_messages: { customer: 'customer_id' },
  re_community_posts: { customer: 'customer_id' },
  re_inquiries: { customer: 'customer_id', creator: 'created_by_user_id' },
  re_tasks: { assignee: 'assigned_to' },
};

async function ownsReservation(req, reservationId) {
  if (!reservationId) return false;
  const repIds = await salesRepIdsFor(req);
  if (!repIds.length) return false;
  const { data, error } = await supabaseAdmin
    .from('re_reservations').select('sales_rep_id')
    .eq('organization_id', req.orgId).eq('id', reservationId).maybeSingle();
  if (error) throw error;
  return Boolean(data && repIds.includes(data.sales_rep_id));
}

async function ownsCustomer(req, customerId) {
  if (!customerId) return false;
  const { data, error } = await supabaseAdmin
    .from('re_customers').select('created_by_user_id')
    .eq('organization_id', req.orgId).eq('id', customerId).maybeSingle();
  if (error) throw error;
  return Boolean(data && data.created_by_user_id === req.userId);
}

async function inOwnBook(req, type, id, depth = 0) {
  if (!isOwnRecordsOnly(req.orgRole)) return true;
  if (OPEN_TO_EVERY_ROLE.has(type)) return true;
  const link = BOOK_LINKS[type];
  if (!link || !id || depth > 4) return false;
  if (link.self === 'reservation') return ownsReservation(req, id);
  if (link.self === 'customer') return ownsCustomer(req, id);

  const columns = [link.reservation, link.customer, link.salesRep, link.assignee, link.creator, link.via && link.via[1]].filter(Boolean);
  const { data, error } = await supabaseAdmin
    .from(type).select(columns.join(', '))
    .eq('organization_id', req.orgId).eq('id', id).maybeSingle();
  if (error) throw error;
  if (!data) return false;
  if (link.salesRep && (await salesRepIdsFor(req)).includes(data[link.salesRep])) return true;
  if (link.assignee && data[link.assignee] === req.userId) return true;
  if (link.creator && data[link.creator] === req.userId) return true;
  if (link.reservation && await ownsReservation(req, data[link.reservation])) return true;
  if (link.customer && await ownsCustomer(req, data[link.customer])) return true;
  if (link.via && data[link.via[1]]) return inOwnBook(req, link.via[0], data[link.via[1]], depth + 1);
  return false;
}

// Of these reservation and buyer ids, the ones in the caller's book — for
// screening a list (the project timeline) in two reads rather than one per row.
// null for a role that sees the whole workspace.
async function ownIdsAmong(req, { reservationIds = [], customerIds = [] } = {}) {
  if (!isOwnRecordsOnly(req.orgRole)) return null;
  const chunk = (list) => {
    const ids = [...new Set(list.filter(Boolean))];
    const out = [];
    for (let i = 0; i < ids.length; i += 150) out.push(ids.slice(i, i + 150));
    return out;
  };
  const reservations = new Set();
  const customers = new Set();
  const repIds = await salesRepIdsFor(req);
  if (repIds.length) {
    for (const ids of chunk(reservationIds)) {
      const { data, error } = await supabaseAdmin
        .from('re_reservations').select('id')
        .eq('organization_id', req.orgId).in('id', ids).in('sales_rep_id', repIds);
      if (error) throw error;
      for (const row of data || []) reservations.add(row.id);
    }
  }
  for (const ids of chunk(customerIds)) {
    const { data, error } = await supabaseAdmin
      .from('re_customers').select('id')
      .eq('organization_id', req.orgId).in('id', ids).eq('created_by_user_id', req.userId);
    if (error) throw error;
    for (const row of data || []) customers.add(row.id);
  }
  return { reservations, customers };
}

module.exports = {
  can,
  requirePermission,
  assertPermission,
  salesRepIdsFor,
  isOwnRecordsOnly,
  MATCHES_NOTHING,
  inOwnBook,
  ownIdsAmong,
  BOOK_LINKS,
  OPEN_TO_EVERY_ROLE,
};
