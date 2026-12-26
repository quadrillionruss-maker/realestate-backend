// routes/audit.js — reading the record. There is no route that writes it from
// a client, and no route that edits or deletes it at all: a log the operator
// can alter is not evidence, and evidence is the point (see auditService).

const express = require('express');
const rateLimit = require('express-rate-limit');
const { supabaseAdmin } = require('../middleware/orgContext');
const { can, requirePermission, inOwnBook } = require('../middleware/rbac');
const { redactMoney, textHasMoney } = require('../utils/moneyRedaction');
const { toCsv } = require('../utils/csv');
const { readAllRows, orderRows } = require('../utils/paging');
const { audit } = require('../services/auditService');
const undoService = require('../services/undoService');
const { redactLinkTokens } = require('../utils/linkTokens');
const router = express.Router();

// FEATURE — system log with undo. 10 per day per WORKSPACE (the product
// spec's own words), not per user like every other limiter in this
// file — keyed on req.orgId so it caps the whole team's undo activity
// together, the same way a single accidental-bulk-action recovery tool
// should be bounded regardless of who on the team is doing the clicking.
// AUDIT FIX (Security #5 / NF10) — skipFailedRequests means a 404/400 (a
// bad id, "already undone", "not reversible") never touches the budget —
// an owner probing which entries are undoable, or a UI double-click, no
// longer burns through this tiny daily allowance without ever succeeding.
// This limiter is also now mounted AFTER requirePermission('audit.undo')
// on the route below (it used to run first): counting a request that was
// going to be rejected anyway meant any workspace member with zero undo
// permission could send ten throwaway requests and exhaust the OWNER's
// entire daily budget before the owner ever needed it.
const undoLimiter = rateLimit({
  windowMs: 24 * 60 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  skipFailedRequests: true,
  keyGenerator: (req) => req.orgId,
  message: { error: 'Undo is limited to 10 per day for this workspace. Try again tomorrow.' },
});

// FEATURE — a full CSV of the audit log is the single most sensitive export
// this product offers (every action, every actor, every IP, back to day
// one); owner-only (see permissions.js) and rate-limited hard enough that
// even a compromised owner session can only walk away with it a handful of
// times a day. 24h is a first for this codebase — every other limiter here
// (see reports.js's exportLimiter) is a 15-minute window at a much higher
// count, because none of them is "the whole history of the workspace" the
// way this one is.
const auditExportLimiter = rateLimit({
  windowMs: 24 * 60 * 60 * 1000,
  max: 3,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.userId || req.ip,
  message: { error: 'Audit log export is limited to 3 per day. Try again tomorrow.' },
});

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Audit rows on these entity types can carry naira figures in their own
// summary/metadata text (a payment void, a waived amount, a price change, a
// commission total) — the same class of number customers.js/units.js/
// reservations.js already strip from their own direct views for a role
// without financial.view. The audit trail is a second door into the same
// numbers and has to be gated the same way.
const FINANCIAL_ENTITY_TYPES = new Set([
  're_payments', 're_commissions', 're_installment_schedule', 're_units', 're_installment_plans',
  // Records that are nothing but an amount and its story (audit C1-M4).
  're_payment_promises', 're_contractor_payments', 're_financing_requests',
  're_escrow_holdings', 're_escrow_releases', 're_escrow_documents',
]);

// Pure — no database, no Express — so the offline suite can assert on it
// directly. Documentation still gets the row (they may see non-financial
// history for an entity), just with the money-carrying fields removed for
// entity types that carry money.
//
// Every OTHER entity type is screened by content (audit C1-M4): a reservation's
// trail is mostly status changes, but its "created" entry carries the plan
// total, an outright sale's carries the agreed and list price, and a tenancy
// renewal's summary quotes the monthly rent in naira. A summary that quotes a
// figure is withheld whole; metadata and the undo snapshot lose every
// money-named value (utils/moneyRedaction.js).
function redactFinancialAuditRows(rows, canSeeFinancial) {
  if (canSeeFinancial) return rows;
  return (rows || []).map((row) => {
    if (FINANCIAL_ENTITY_TYPES.has(row.entity_type)) {
      const out = { ...row, summary: null, metadata: {} };
      if ('reversal_data' in row) out.reversal_data = null;
      return out;
    }
    const out = {
      ...row,
      summary: textHasMoney(row.summary) ? null : row.summary,
      metadata: redactMoney(row.metadata),
    };
    if ('reversal_data' in row) out.reversal_data = redactMoney(row.reversal_data);
    return out;
  });
}

router.get('/', requirePermission('audit.read'), async (req, res, next) => {
  try {
    // Floored as well as capped — a negative or zero limit reached Postgres
    // unvalidated. actor_id/entity_id are validated as UUID-shaped rather
    // than left to surface as an opaque 500 on a typo'd query string.
    const limit = Math.max(1, Math.min(Number(req.query.limit) || 100, 500));
    if (req.query.actor_id && !UUID_RE.test(req.query.actor_id)) {
      return res.status(400).json({ error: 'actor_id must be a valid id.' });
    }
    if (req.query.entity_id && !UUID_RE.test(req.query.entity_id)) {
      return res.status(400).json({ error: 'entity_id must be a valid id.' });
    }

    let query = supabaseAdmin
      .from('re_audit_log')
      .select('*')
      .eq('organization_id', req.orgId)
      .order('created_at', { ascending: false })
      .limit(limit);

    if (req.query.action) query = query.eq('action', req.query.action);
    if (req.query.entity_type) query = query.eq('entity_type', req.query.entity_type);
    if (req.query.entity_id) query = query.eq('entity_id', req.query.entity_id);
    if (req.query.actor_id) query = query.eq('actor_id', req.query.actor_id);
    if (req.query.from) query = query.gte('created_at', req.query.from);
    if (req.query.to) query = query.lte('created_at', req.query.to);

    const { data, error } = await query;
    if (error) throw error;
    // GET / (audit.read) is DIRECTORS-only (owner + sales_director), and
    // both of those roles already have financial.view — no content gate
    // needed here; see GET /entity/:type/:id below, which documentation can
    // also reach.
    res.json(data);
  } catch (e) { next(e); }
});

// Everything that ever happened to one record — the query an actual dispute
// starts with: "show me this reservation's history". Every authenticated role
// may look up ONE entity's own trail; the bulk log above (GET /) is where the
// director/owner-only line is drawn.
router.get('/entity/:type/:id', requirePermission('audit.readEntity'), async (req, res, next) => {
  try {
    if (!UUID_RE.test(req.params.id)) return res.status(400).json({ error: 'id must be a valid id.' });
    // A Sales Executive reads the trail of their own book only — the same line
    // the buyer and reservation screens draw (audit C1-M5). Not found rather
    // than refused: a refusal would confirm the record exists.
    if (!(await inOwnBook(req, req.params.type, req.params.id))) {
      return res.status(404).json({ error: 'Not found' });
    }
    const { data, error } = await supabaseAdmin
      .from('re_audit_log')
      .select('*')
      .eq('organization_id', req.orgId)
      .eq('entity_type', req.params.type)
      .eq('entity_id', req.params.id)
      .order('created_at', { ascending: false });
    if (error) throw error;

    // Documentation must never see a naira figure (CLAUDE.md's RBAC notes) —
    // audit.readEntity is granted to every role including documentation, and
    // this route otherwise returns raw summary/metadata text with no gate at
    // all.
    res.json(redactFinancialAuditRows(data, can(req, 'financial.view')));
  } catch (e) { next(e); }
});

// The notification outbox lives here rather than under its own prefix because
// it answers the same question in a different register: not "who did this"
// but "what did we actually send the buyer, and did it arrive".
router.get('/notifications', requirePermission('audit.read'), async (req, res, next) => {
  try {
    let query = supabaseAdmin
      .from('re_notifications')
      .select('*')
      .eq('organization_id', req.orgId)
      .order('created_at', { ascending: false })
      .limit(Math.max(1, Math.min(Number(req.query.limit) || 100, 500)));

    if (req.query.channel) query = query.eq('channel', req.query.channel);
    if (req.query.status) query = query.eq('status', req.query.status);

    const { data, error } = await query;
    if (error) throw error;
    // Rows stored before links were stripped at write time still hold them.
    res.json((data || []).map((row) => ({ ...row, body: redactLinkTokens(row.body) })));
  } catch (e) { next(e); }
});

// Every entry, newest first. Read in pages (utils/paging.js) — one request stopped
// at PostgREST's "Max rows" (1,000), so a busy workspace's "complete record" ended
// at its thousandth entry with nothing saying so (audit C1-H3). Only the columns
// the file shows, so a large log is not held in memory with its undo snapshots.
async function loadAuditExportRows(orgId) {
  const rows = await readAllRows(() => supabaseAdmin
    .from('re_audit_log')
    .select('id, created_at, actor_email, actor_kind, action, entity_type, entity_id, summary, ip')
    .eq('organization_id', orgId));
  return orderRows(rows, 'created_at', { ascending: false });
}

// Owner only. No filters — a partial export invites the question "what was
// left out and why", and the whole point of this button is a complete record
// a developer can hand to a lawyer or a regulator unedited.
router.get('/export', auditExportLimiter, requirePermission('audit.export'), async (req, res, next) => {
  try {
    const rows = await loadAuditExportRows(req.orgId);
    const stamp = new Date().toISOString().slice(0, 10);

    // audit.export is owner-only and owner always has financial.view, so
    // unlike GET /entity/:type/:id above this needs no redactFinancialAuditRows
    // pass — there is no role reachable here that this would ever hide
    // something from.
    audit(req, {
      action: 'audit.exported',
      entityType: 're_audit_log',
      summary: `Exported ${rows.length} audit log row(s) to CSV`,
      metadata: { rows: rows.length },
    });

    res
      .type('text/csv; charset=utf-8')
      .attachment(`archta-audit-log-${stamp}.csv`)
      .send(toCsv([
        ['Timestamp', 'created_at'],
        ['User', (r) => r.actor_email || r.actor_kind],
        ['Action', 'action'],
        ['Entity type', 'entity_type'],
        ['Entity ID', (r) => r.entity_id || ''],
        ['Changes summary', (r) => r.summary || ''],
        ['IP address', (r) => r.ip || ''],
      ], rows));
  } catch (e) { next(e); }
});

// FEATURE — system log with undo. Owner only (audit.undo, permissions.js) —
// several of the actions this can reverse are themselves owner-gated.
router.patch('/:id/undo', requirePermission('audit.undo'), undoLimiter, async (req, res, next) => {
  try {
    const result = await undoService.undo(req, req.params.id);
    if (result.notFound) return res.status(404).json({ error: 'Audit entry not found' });
    res.json(result);
  } catch (e) { next(e); }
});

module.exports = router;
// Attached to the exported router purely for the offline test suite —
// see reservations.js's identical pattern for stripFinancials. The same
// UUID_RE pattern (copied, not imported, to keep each route file
// self-contained) also guards project_id in reports.js and dashboard.js.
module.exports.redactFinancialAuditRows = redactFinancialAuditRows;
module.exports.FINANCIAL_ENTITY_TYPES = FINANCIAL_ENTITY_TYPES;
module.exports.UUID_RE = UUID_RE;
module.exports.loadAuditExportRows = loadAuditExportRows;
