// clientErrorService.js — the write side lives behind an authenticated
// operator-app route (routes/index.js's /client-errors); the read/triage
// side is the platform admin dashboard only (routes/admin.js).
//
// Truncated defensively here rather than rejected by a DB check constraint
// (migrations/054 has none on these columns) — this is telemetry generated
// by code, not a form a human fills in, so there is no useful "please
// shorten your stack trace" UX to send back. A report that's merely long
// should still be recorded, just capped.

const { supabaseRaw } = require('../middleware/orgContext');
const { redactSecrets, safePath } = require('../utils/linkTokens');

const MAX_MESSAGE = 1000;
const MAX_STACK = 4000;
const MAX_SHORT = 500;

// Cut to length, and never with a token in it: a page's address, a message or a stack can carry one.
const trunc = (value, max) => (value == null ? null : redactSecrets(String(value)).slice(0, max));

async function report({ orgId, userId, app, message, stack, screen, url, userAgent }) {
  const { error } = await supabaseRaw.from('re_client_errors').insert({
    organization_id: orgId || null,
    user_id: userId || null,
    app: ['operator', 'admin', 'portal', 'server'].includes(app) ? app : 'operator',
    message: trunc(message, MAX_MESSAGE) || '(no message)',
    stack: trunc(stack, MAX_STACK),
    screen: trunc(screen, MAX_SHORT),
    url: trunc(url, MAX_SHORT),
    user_agent: trunc(userAgent, MAX_SHORT),
  });
  if (error) throw error;
}

// Last 30 days, raw rows — the admin dashboard groups these by
// (app, screen, message) itself for display, same as adminService.featureUsage
// aggregates client-side rather than pre-computing a second shape server-side.
async function list() {
  const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();

  // AUDIT FIX (P7) — bounded only by the 30-day window before this, unlike
  // every comparable "recent activity" list elsewhere in the admin surface
  // (adminService.agentActionsLog, routes/logs.js's own GET /), both of
  // which cap at 500. A platform having a genuinely bad day (a client bug
  // firing repeatedly across many sessions) had no ceiling here.
  const { data: rows, error } = await supabaseRaw
    .from('re_client_errors')
    .select('id, organization_id, user_id, app, message, stack, screen, url, user_agent, created_at, resolved_at')
    .gte('created_at', since)
    .order('created_at', { ascending: false })
    .limit(2000);
  if (error) throw error;

  const orgIds = [...new Set((rows || []).map((r) => r.organization_id).filter(Boolean))];
  const userIds = [...new Set((rows || []).map((r) => r.user_id).filter(Boolean))];
  const [{ data: teams }, { data: users }] = await Promise.all([
    orgIds.length ? supabaseRaw.from('teams').select('id, name').in('id', orgIds) : Promise.resolve({ data: [] }),
    userIds.length ? supabaseRaw.from('users').select('id, full_name, email').in('id', userIds) : Promise.resolve({ data: [] }),
  ]);
  const teamById = new Map((teams || []).map((t) => [t.id, t.name]));
  const userById = new Map((users || []).map((u) => [u.id, u.full_name || u.email]));

  return (rows || []).map((r) => ({
    ...r,
    org_name: r.organization_id ? (teamById.get(r.organization_id) || userById.get(r.organization_id) || r.organization_id) : null,
    user_name: r.user_id ? (userById.get(r.user_id) || r.user_id) : null,
  }));
}

async function resolve(ids) {
  const { error } = await supabaseRaw
    .from('re_client_errors')
    .update({ resolved_at: new Date().toISOString() })
    .in('id', ids)
    .is('resolved_at', null);
  if (error) throw error;
}

// ── Server-side (5xx) errors ───────────────────────────────────────────────
// errorHandler.js calls this for every 5xx. Rows land in the same table the
// admin error feed already reads, tagged app = 'server' (migrations/099).
//
// PII: only err.message is stored — never the stack, never a driver's
// .details/.hint (which can quote row values; CLAUDE.md "Data retention").
// Even a message can echo a caller-supplied value ('invalid input syntax for
// type uuid: "…"'), so emails and long digit runs are masked. The route is
// stored as its matched PATTERN ('/api/re/payments/:paymentId/record'), never
// req.originalUrl, so ids and query strings never reach the table.
//
// NOTHING HERE THROWS and nothing is awaited by the caller: the response must
// not wait on, or fail because of, the error feed.
//
// Flood control, in memory (per instance — good enough for a guard whose job
// is to stop a failing route writing thousands of identical rows):
//   · the same (route, message) is written at most once per DEDUPE_WINDOW_MS;
//     repeats inside it are only counted, and the count is logged.
//   · across ALL errors, at most GLOBAL_MAX_PER_WINDOW rows per window.
//   · the fingerprint map is bounded so it cannot itself grow without limit.
const DEDUPE_WINDOW_MS = 10 * 60 * 1000;
const GLOBAL_MAX_PER_WINDOW = 30;
const MAX_FINGERPRINTS = 500;

const seen = new Map(); // fingerprint -> { at, suppressed }
let windowStart = 0;
let windowCount = 0;

function scrubMessage(message) {
  return redactSecrets(String(message == null ? '' : message))
    .replace(/[^\s@"'<>]+@[^\s@"'<>]+\.[^\s@"'<>]+/g, '[email]')
    .replace(/\d{7,}/g, '[number]')
    .slice(0, MAX_MESSAGE);
}

// '/api/re/payments/:paymentId/record' when Express matched a route;
// otherwise the path with anything id-shaped masked.
function routePattern(req) {
  try {
    if (req && req.route && req.route.path != null) {
      // A route's own pattern ('/:token'), never the values in it.
      return `${req.baseUrl || ''}${typeof req.route.path === 'string' ? req.route.path : ''}`.slice(0, MAX_SHORT);
    }
    const path = String((req && (req.path || '')) || '').split('?')[0];
    return safePath(path)
      .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, ':id')
      .replace(/\/\d+(?=\/|$)/g, '/:n')
      .slice(0, MAX_SHORT);
  } catch (e) {
    return '';
  }
}

// ── Refused origins (CORS) ─────────────────────────────────────────────────
// services/originGuard.js calls this for every request server.js refused. Same table and feed
// (app = 'server'), shown as "CORS <method> <route pattern>". One row per (origin, route) per
// DEDUPE_WINDOW_MS; later refusals are counted and written into that row's message, at most
// once per COUNT_FLUSH_MS (and once more by a timer, so the last count is not lost).
//
// It has its OWN row cap: anybody can send any Origin, and sharing GLOBAL_MAX_PER_WINDOW would
// let a bot use it up and hide real server errors.
const ORIGIN_MAX_ROWS_PER_WINDOW = 20;
const COUNT_FLUSH_MS = 30 * 1000;
const refusals = new Map(); // key -> { at, count, written, flushedAt, id, message, timer }
let originWindowStart = 0;
let originWindowCount = 0;

const refusalMessage = (origin, count) => `Refused origin ${origin} : ${count} ${count === 1 ? 'request' : 'requests'} in 10 minutes. `
  + 'If it is ours, add it to ALLOWED_ORIGINS or fix APP_URL.';

async function flushRefusal(entry, origin, now) {
  if (entry.timer) { clearTimeout(entry.timer); entry.timer = null; }
  if (!entry.id || entry.written === entry.count) return;
  entry.written = entry.count;
  entry.flushedAt = now;
  const { error } = await supabaseRaw.from('re_client_errors')
    .update({ message: refusalMessage(origin, entry.count) }).eq('id', entry.id);
  if (error) throw error;
}

// `origin` and `route` are already reduced by originGuard (scheme and host; a route pattern).
// Always resolves: { recorded, reason?, count? }.
async function reportRefusedOrigin({ origin, route }, { now = Date.now() } = {}) {
  try {
    const clean = scrubMessage(origin);
    const screen = `CORS ${route}`.slice(0, MAX_SHORT);
    const key = `${clean}|${screen}`;
    const prior = refusals.get(key);
    if (prior && now - prior.at < DEDUPE_WINDOW_MS) {
      prior.count += 1;
      if (now - prior.flushedAt >= COUNT_FLUSH_MS) await flushRefusal(prior, clean, now);
      else if (!prior.timer) {
        prior.timer = setTimeout(() => flushRefusal(prior, clean, Date.now()).catch(() => {}), COUNT_FLUSH_MS);
        if (prior.timer.unref) prior.timer.unref();
      }
      return { recorded: false, reason: 'duplicate', count: prior.count };
    }
    if (now - originWindowStart > DEDUPE_WINDOW_MS) { originWindowStart = now; originWindowCount = 0; }
    if (originWindowCount >= ORIGIN_MAX_ROWS_PER_WINDOW) return { recorded: false, reason: 'rate-limited' };
    originWindowCount += 1;
    if (refusals.size >= MAX_FINGERPRINTS) refusals.delete(refusals.keys().next().value);
    const entry = { at: now, count: 1, written: 1, flushedAt: now, id: null, timer: null };
    refusals.set(key, entry);

    const { data, error } = await supabaseRaw.from('re_client_errors').insert({
      organization_id: null, user_id: null, app: 'server', message: refusalMessage(clean, 1),
      stack: null, screen, url: null, user_agent: null,
    }).select('id').single();
    if (error) throw error;
    entry.id = data && data.id;
    return { recorded: true, count: 1 };
  } catch (e) {
    console.warn('[server-errors] could not record a refused origin:', e && e.message);
    return { recorded: false, reason: 'failed' };
  }
}

function resetServerErrorState() {
  for (const entry of refusals.values()) if (entry.timer) clearTimeout(entry.timer);
  refusals.clear();
  originWindowStart = 0;
  originWindowCount = 0;
  seen.clear();
  windowStart = 0;
  windowCount = 0;
}

// The write shared by request errors and job warnings, so both sit behind the
// same dedupe and the same flood cap. Always resolves.
async function recordServerRow({ screen, message, rowMessage, orgId, userId, url }, now) {
  try {
    const fingerprint = `${screen}|${message}`;

    if (now - windowStart > DEDUPE_WINDOW_MS) { windowStart = now; windowCount = 0; }

    const prior = seen.get(fingerprint);
    if (prior && now - prior.at < DEDUPE_WINDOW_MS) {
      prior.suppressed += 1;
      return { recorded: false, reason: 'duplicate' };
    }
    if (windowCount >= GLOBAL_MAX_PER_WINDOW) return { recorded: false, reason: 'rate-limited' };

    if (seen.size >= MAX_FINGERPRINTS) {
      for (const [key, value] of seen) { if (now - value.at >= DEDUPE_WINDOW_MS) seen.delete(key); }
      if (seen.size >= MAX_FINGERPRINTS) seen.delete(seen.keys().next().value);
    }
    seen.set(fingerprint, { at: now, suppressed: 0 });
    windowCount += 1;

    const { error } = await supabaseRaw.from('re_client_errors').insert({
      organization_id: orgId || null,
      user_id: userId || null,
      app: 'server',
      message: rowMessage.slice(0, MAX_MESSAGE),
      stack: null,
      screen,
      url: url || null,
      user_agent: null,
    });
    if (error) throw error;
    return { recorded: true };
  } catch (e) {
    // e.message only — a driver error's details can quote row values.
    console.warn('[server-errors] could not record a server error:', e && e.message);
    return { recorded: false, reason: 'failed' };
  }
}

// Returns a promise that always resolves: { recorded: boolean, reason? }.
async function reportServerError({ req, err, statusCode }, { now = Date.now() } = {}) {
  try {
    const message = scrubMessage((err && err.message) || 'Server error');
    const screen = `${(req && req.method) || 'GET'} ${routePattern(req)}`.trim().slice(0, MAX_SHORT);
    return await recordServerRow({
      screen, message,
      rowMessage: `${statusCode || 500}: ${message}`,
      orgId: req && req.orgId, userId: req && req.userId, url: routePattern(req),
    }, now);
  } catch (e) {
    console.warn('[server-errors] could not record a server error:', e && e.message);
    return { recorded: false, reason: 'failed' };
  }
}

// A scheduled job saying something is wrong that is not an exception — a
// Paystack list cut short, say. Same table, same feed (app = 'server'), shown
// as "JOB <name>" where a request error shows its route. `message` is written
// by the caller and must carry no buyer data; it is scrubbed like any other.
// Never throws, always resolves.
async function reportJobWarning(job, message, { now = Date.now(), orgId = null } = {}) {
  try {
    const clean = scrubMessage(message);
    return await recordServerRow({
      screen: `JOB ${String(job || 'unknown')}`.slice(0, MAX_SHORT), message: clean,
      rowMessage: `warning: ${clean}`, orgId, userId: null, url: null,
    }, now);
  } catch (e) {
    console.warn('[server-errors] could not record a job warning:', e && e.message);
    return { recorded: false, reason: 'failed' };
  }
}

// A process-level event (audit C1-M11): an unhandled rejection the process survived,
// or the uncaught exception it is about to exit on (utils/processGuards.js). Only the
// one-line description that file builds — never the rejected value itself — masked
// again here, under the same dedupe and flood limits as every server error. Never throws.
async function reportProcessEvent(kind, summary, { now = Date.now() } = {}) {
  try {
    const clean = scrubMessage(summary);
    return await recordServerRow({
      screen: `PROCESS ${String(kind || 'event')}`.slice(0, MAX_SHORT), message: clean,
      rowMessage: `${String(kind || 'event')}: ${clean}`, orgId: null, userId: null, url: null,
    }, now);
  } catch (e) {
    console.warn('[server-errors] could not record a process event:', e && e.message);
    return { recorded: false, reason: 'failed' };
  }
}

module.exports = {
  report, list, resolve, reportServerError, reportJobWarning, reportProcessEvent, reportRefusedOrigin,
  resetServerErrorState, scrubMessage,
  SERVER_ERROR_LIMITS: { DEDUPE_WINDOW_MS, GLOBAL_MAX_PER_WINDOW, MAX_FINGERPRINTS, ORIGIN_MAX_ROWS_PER_WINDOW, COUNT_FLUSH_MS },
};
