'use strict';

// migrationGate.js — what the API does when its database is behind the code (services/schemaGuard.js
// decides that; this file decides what a request and /health see).
//
//   • migrationGate()   a request to the API gets 503 "Database update pending (migration N)" — in
//                       production (or wherever RE_ENFORCE_MIGRATION_GATE is on), never anywhere else.
//   • healthHandler()   /health reports the schema state in every environment, and answers 503 where
//                       the gate is enforced, so the platform does not route to an instance whose
//                       database is behind.
//
// Never gated: /health itself (it always answers; its STATUS CODE is the signal, 503 only on a definite
// "behind" where enforced), /api/admin (the operator must be able to see why), the static app, and
// anything that is not under /api/. Fails open on every doubt (schemaGuard.isBlocking: only a definite
// 'behind' refuses) and entirely with RE_SKIP_MIGRATION_GATE=true.
//
// Pure of module state: the guard and the settings are passed in, so the tests drive both with a bare
// Express app and no database.

const schemaGuard = require('../services/schemaGuard');

const EXEMPT_PREFIXES = ['/api/admin'];

function settingsFrom(env) {
  const s = (env && env.schemaGuard) || {};
  return { production: Boolean(s.enforce), skip: Boolean(s.skip) };
}

// The body a refused request gets. Only a definite 'behind' is ever refused; the "starting" body is
// kept for a caller that is handed some other state, and is never produced by the gate itself.
function refusalBody(state) {
  if (state.status === 'behind') {
    return {
      status: 503,
      body: {
        success: false,
        error: schemaGuard.pendingMessage(state.pending),
        code: 'MIGRATION_PENDING',
        migration: (state.pending || [])[0] || null,
        pending: state.pending || [],
      },
      retryAfter: '30',
    };
  }
  return {
    status: 503,
    body: { success: false, error: 'The service is starting. Please try again in a moment.', code: 'STARTING' },
    retryAfter: '5',
  };
}

function migrationGate({ guard = schemaGuard.guard(), env }) {
  const settings = settingsFrom(env);
  return function gate(req, res, next) {
    const p = req.path || '';
    if (!settings.production || settings.skip) return next();
    if (!p.startsWith('/api/') || EXEMPT_PREFIXES.some((x) => p === x || p.startsWith(x + '/'))) return next();

    // The verdict is read from memory; the refresh, when it is due, runs beside the request.
    guard.check().catch(() => {});
    const state = guard.getState();
    if (!schemaGuard.isBlocking(state, settings)) return next();

    const r = refusalBody(state);
    res.set('Retry-After', r.retryAfter);
    return res.status(r.status).json(r.body);
  };
}

// probe: async () => boolean — the existing database check (a table this service owns).
function healthHandler({ guard = schemaGuard.guard(), env, probe, waitMs = 4000 }) {
  const settings = settingsFrom(env);
  const WAIT_MS = waitMs;
  return async function health(_req, res) {
    let database = 'ok';
    try { if (!(await probe())) database = 'error'; } catch { database = 'error'; }

    // Never let a slow look at the registry make the health check itself time out.
    await Promise.race([guard.check().catch(() => {}), new Promise((r) => setTimeout(r, WAIT_MS).unref())]);
    const state = guard.getState();
    const blocking = schemaGuard.isBlocking(state, settings);
    const behind = state.status === 'behind';

    let status = 'ok';
    if (database !== 'ok') status = 'degraded';
    else if (blocking) status = 'migration_pending';
    else if (behind) status = 'degraded';

    const body = { status, schema: state.status === 'checking' ? 'checking' : state.status, pending_migrations: state.pending || [] };
    if (behind && settings.skip) body.gate = 'skipped';
    res.status(database === 'ok' && !blocking ? 200 : 503).json(body);
  };
}

module.exports = { migrationGate, healthHandler, refusalBody };
