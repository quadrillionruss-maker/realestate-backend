// requestContext.js — what the current request is, readable anywhere below it.
//
// Audit C1-M13 (Phase 3, Batch E). A platform administrator can open a workspace as
// its owner (adminService.impersonateWorkspace). Everything done in that session must
// be recorded as the administrator's, not the owner's — and the audit log is written
// from dozens of places (audit(req, …), auditSystem(…) inside services, account
// helpers) that do not all have `req`. So middleware/auth.js runs the rest of an
// impersonated request inside this AsyncLocalStorage, and auditService.write asks
// here who is really acting. Promise chains and fire-and-forget writes started by
// the request inherit it; nothing else does.
//
// Only an impersonated request is wrapped. An ordinary request has no context, and
// impersonation() answers null.

const { AsyncLocalStorage } = require('async_hooks');

const storage = new AsyncLocalStorage();

function run(context, fn) {
  return storage.run(Object.freeze({ ...context }), fn);
}

function current() {
  return storage.getStore() || null;
}

// { by: 'platform_admin', owner_user_id, owner_email, expires_at } or null.
function impersonation() {
  const ctx = storage.getStore();
  return (ctx && ctx.impersonation) || null;
}

module.exports = { run, current, impersonation };
