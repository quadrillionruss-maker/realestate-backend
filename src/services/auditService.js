// auditService.js — who did what, when, from where.
//
// Allocation and payment disputes in Nigerian property development end up in
// front of lawyers. "Who recorded this ₦5m, and when" has to be answerable
// from the system rather than from someone's memory of a Tuesday.
//
// TWO PROPERTIES THIS FILE GUARANTEES:
//
// 1. Writing the log never fails the action being logged. A payment that was
//    recorded and then failed to audit is still a payment; throwing here would
//    turn a bookkeeping problem into a lost transaction. Failures are warned
//    to stderr and swallowed.
//
// 2. Entries are append-only from the application's side. Nothing in this
//    service updates or deletes re_audit_log, and no route exposes a way to.
//    A log the operator can edit is not evidence.

const { supabaseAdmin } = require('../middleware/orgContext');
const requestContext = require('../utils/requestContext');

// The caller's address as Express resolves it: server.js sets `trust proxy` to
// the number of proxies in front (TRUST_PROXY_HOPS), so req.ip is the address
// the nearest trusted proxy saw. Audit C1-M3: this used to take the LEFTMOST
// X-Forwarded-For entry, which is whatever the client wrote — so the IP on an
// audit entry, a session and a buyer's signature evidence could be any address
// the caller chose. The rate limiter always used req.ip; now everything does.
function callerIp(req) {
  return req.ip || req.socket?.remoteAddress || null;
}

// Fire-and-forget from a route handler:
//   audit(req, { action: 'payment.record', entityType: 're_payments', ... })
// Not awaited by most callers on purpose — the response should not wait on a
// second round trip to write history.
// FEATURE — system log with undo. reversible/reversalData are optional and
// default to "not reversible" — every existing call site that doesn't pass
// them keeps writing exactly what it always has. Only the handful of
// action types undoService.js actually knows how to reverse ever pass
// reversible:true, and reversalData is that same handler's own before-state
// snapshot (see undoService.js's REVERSIBLE_ACTIONS for the full list and
// each one's own header for what it stores and why).
function audit(req, { action, entityType, entityId = null, summary = null, metadata = {}, reversible = false, reversalData = null }) {
  return write({
    orgId: req.orgId,
    actorId: req.userId || null,
    actorEmail: req.user?.email || null,
    actorKind: 'user',
    ip: callerIp(req),
    action,
    entityType,
    entityId,
    summary,
    metadata,
    reversible,
    reversalData,
  });
}

// For work with no HTTP caller behind it: the 07:00 cron, the Paystack
// webhook, the AI brief. actorKind is what distinguishes them in the UI.
function auditSystem({
  orgId,
  actorKind = 'system',
  action,
  entityType,
  entityId = null,
  summary = null,
  metadata = {},
  actorEmail = null,
  reversible = false,
  reversalData = null,
}) {
  return write({
    orgId,
    actorId: null,
    actorEmail,
    actorKind,
    ip: null,
    action,
    entityType,
    entityId,
    summary,
    metadata,
    reversible,
    reversalData,
  });
}

// Audit C1-M13: inside a platform administrator's impersonation session, an entry
// that would name the owner as the person acting names the administrator instead —
// "admin impersonating <owner>", actor kind 'admin', no actor id — and keeps the owner
// it was done as in metadata.impersonation. Applied here, at the one write, so every
// caller (audit(req, …) in a route, auditSystem(…) with actorKind 'user' inside a
// service) is covered without knowing about it.
function attributeImpersonation(entry) {
  const imp = requestContext.impersonation();
  if (!imp || entry.actorKind !== 'user') return entry;
  return {
    ...entry,
    actorKind: 'admin',
    actorId: null,
    actorEmail: `admin impersonating ${imp.owner_email || 'the workspace owner'}`,
    metadata: {
      ...(entry.metadata || {}),
      impersonation: { by: imp.by, owner_user_id: imp.owner_user_id || entry.actorId || null, owner_email: imp.owner_email || null },
    },
  };
}

async function write(rawEntry) {
  if (!rawEntry.orgId || !rawEntry.action || !rawEntry.entityType) return;
  const entry = attributeImpersonation(rawEntry);

  try {
    await supabaseAdmin.from('re_audit_log').insert({
      organization_id: entry.orgId,
      actor_id: entry.actorId,
      actor_email: entry.actorEmail,
      actor_kind: entry.actorKind,
      action: entry.action,
      entity_type: entry.entityType,
      // A caller that passes a non-UUID (a Paystack reference, say) would
      // otherwise fail the insert on type, taking the whole entry with it.
      entity_id: isUuid(entry.entityId) ? entry.entityId : null,
      summary: entry.summary,
      metadata: entry.metadata || {},
      ip: entry.ip,
      reversible: Boolean(entry.reversible),
      reversal_data: entry.reversalData || null,
    });
  } catch (err) {
    console.warn(`[audit] could not record ${entry.action}:`, err.message);
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (value) => typeof value === 'string' && UUID.test(value);

module.exports = { audit, auditSystem, callerIp, isUuid, attributeImpersonation };
