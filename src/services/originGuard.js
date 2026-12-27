// originGuard.js — tells the platform operator about requests the CORS check refused.
//
// server.js answers 403 "Origin not allowed" and, before this, recorded nothing: a buyer on the
// portal could be locked out with nobody told. Every refusal now goes to the admin error feed
// (clientErrorService.reportRefusedOrigin), and one on the buyer portal, signing or sign-in
// routes also raises a platform alert (migrations/135).
//
// WHAT IS KEPT: the Origin reduced to scheme://host[:port], the method, and the ROUTE PATTERN
// ('/api/sign/:token'). Never the URL, a header, a cookie, a token or a body. CORS runs before
// routing, so the pattern is found by walking the routers' own tables; a path that matches no
// route is kept only as '<mount>/(unmatched)'.
//
// ANYBODY CAN SEND ANY ORIGIN, so everything here is bounded: the feed has its own row cap; one
// origin touches the alert store at most once per ALERT_TOUCH_MS; at most
// MAX_ALERT_ORIGINS_PER_HOUR different origins get an alert of their own (APP_URL's always
// does), and the rest share one. Counters are in memory, per instance.

const clientErrors = require('./clientErrorService');

const HOUR_MS = 60 * 60 * 1000;
const LIMITS = Object.freeze({
  ALERT_TOUCH_MS: 10 * 60 * 1000,
  MAX_ALERT_ORIGINS_PER_HOUR: 3,
  ORIGIN_QUIET_MS: 24 * HOUR_MS,
});
const ALERT_MOUNTS = ['/api/auth', '/api/portal', '/api/sign'];
const METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
const OTHER_KEY = 'origin_refused:other';

let config = { allowedOrigins: new Set(), appUrl: '', mounts: [] };
const touched = new Map();   // alert key -> when it last reached the store
let ownAlerts = [];          // [{ key, at }] origins given their own alert in the last hour
let lastLogAt = 0;

function configure({ allowedOrigins, appUrl = '', mounts = [] }) {
  config = { allowedOrigins: new Set(allowedOrigins), appUrl, mounts };
}

function reset() {
  touched.clear();
  ownAlerts = [];
  lastLogAt = 0;
}

// Attacker-supplied text: only something shaped like an origin is kept.
function safeOrigin(value) {
  const text = String(value || '');
  if (text === 'null') return 'null';
  const m = /^(https?|capacitor|chrome-extension|moz-extension):\/\/(\[[0-9a-f:.]+\]|[a-z0-9._-]+)(:\d{1,5})?$/i.exec(text);
  return m && text.length <= 100 ? text.toLowerCase() : '(malformed origin)';
}

// Walk an Express router for the pattern `path` would match. Reads only; runs no handler.
function matchIn(stack, path, method) {
  for (const layer of stack) {
    if (layer.route) {
      const handles = method === 'OPTIONS' || layer.route.methods[method.toLowerCase()] || layer.route.methods._all;
      if (handles && layer.regexp.exec(path)) return typeof layer.route.path === 'string' ? layer.route.path : null;
    } else if (layer.handle && layer.handle.stack) {
      const m = layer.regexp.exec(path);
      if (!m) continue;
      let prefix = m[0].replace(/\/$/, '');
      (layer.keys || []).forEach((key, i) => { if (m[i + 1]) prefix = prefix.replace(`/${m[i + 1]}`, `/:${key.name}`); });
      const inner = matchIn(layer.handle.stack, path.slice(m[0].replace(/\/$/, '').length) || '/', method);
      if (inner !== null) return `${prefix.toLowerCase()}${inner === '/' ? '' : inner}`;
    }
  }
  return null;
}

// → { mount, pattern }
function routeFor(path, method) {
  const clean = String(path || '/').split('?')[0];
  for (const [mount, router] of config.mounts) {
    const lower = clean.toLowerCase();
    if (lower !== mount && !lower.startsWith(`${mount}/`)) continue;
    let inner = null;
    try { inner = matchIn(router.stack, clean.slice(mount.length) || '/', method); } catch (e) { inner = null; }
    if (inner === null) return { mount, pattern: `${mount}/(unmatched)` };
    return { mount, pattern: `${mount}${inner === '/' ? '' : inner}` };
  }
  if (clean === '/health') return { mount: null, pattern: '/health' };
  return { mount: null, pattern: '(not an API route)' };
}

function appUrlParts() {
  try { const u = new URL(config.appUrl); return { origin: u.origin, host: u.host }; } catch (e) { return null; }
}

// For the start-up warning and Admin → Health. `problem` is null when there is nothing to say.
function appUrlStatus() {
  if (!config.appUrl) return { set: false, allowed: null, problem: null };
  const parts = appUrlParts();
  if (!parts || parts.origin === 'null') {
    return { set: true, allowed: false, problem: 'APP_URL is not a valid web address, so the links built from it will not work.' };
  }
  if (config.allowedOrigins.has(parts.origin)) return { set: true, allowed: true, problem: null };
  return {
    set: true,
    allowed: false,
    problem: `APP_URL's origin ${parts.origin} is not on the CORS allow-list, so the app served from it would be refused. Add it to ALLOWED_ORIGINS or fix APP_URL.`,
  };
}

function alertFor(origin, now) {
  const app = appUrlParts();
  const appUrl = app ? app.host : 'not set';
  let key = `origin_refused:${origin}`;
  ownAlerts = ownAlerts.filter((a) => now - a.at < HOUR_MS);
  if (!ownAlerts.some((a) => a.key === key)) {
    if ((!app || origin !== app.origin) && ownAlerts.length >= LIMITS.MAX_ALERT_ORIGINS_PER_HOUR) key = OTHER_KEY;
    else ownAlerts.push({ key, at: now });
  }
  const base = { key, kind: 'origin_refused', severity: 'critical', scope: 'database' };
  if (key === OTHER_KEY) {
    return { ...base, severity: 'warning', title: 'Requests from several other origins are being refused',
      detail: `More origins were refused on the portal, signing or sign-in than are alerted one by one. APP_URL is ${appUrl}. Admin → Errors lists them (CORS).` };
  }
  return { ...base, title: `Requests from ${origin} are being refused`,
    detail: `Requests from ${origin} are being refused. APP_URL is ${appUrl}. Add the origin to ALLOWED_ORIGINS or fix APP_URL.` };
}

// → a promise that always resolves, for tests; the request never waits for it.
function record({ origin, path, method }, { now = Date.now(), send } = {}) {
  const clean = safeOrigin(origin);
  const verb = METHODS.has(method) ? method : 'OPTIONS';
  const { mount, pattern } = routeFor(path, verb);
  const route = `${verb} ${pattern}`;
  if (now - lastLogAt >= 60 * 1000) {
    lastLogAt = now;
    console.warn(`CORS: refused origin ${clean} on ${route} (logged at most once a minute; Admin → Errors counts them)`);
  }
  const work = [clientErrors.reportRefusedOrigin({ origin: clean, route }, { now })];
  // A malformed Origin is not a browser of ours: the feed records it, nobody is emailed.
  if (ALERT_MOUNTS.includes(mount) && clean !== '(malformed origin)') {
    const alert = alertFor(clean, now);
    if (!(now - touched.get(alert.key) < LIMITS.ALERT_TOUCH_MS)) {
      if (touched.size >= 100) touched.clear();
      touched.set(alert.key, now);
      work.push(require('./platformAlerts').raiseNow(alert, send ? { send } : {}));
    }
  }
  return Promise.all(work).catch(() => []);
}

// Express error middleware, mounted straight after cors(). Records, then passes the 403 on.
function recordRefusals(err, req, res, next) {
  if (err && err.refusedOrigin !== undefined) {
    try {
      const method = req.method === 'OPTIONS' ? String(req.headers['access-control-request-method'] || 'OPTIONS').toUpperCase() : req.method;
      err.logPath = routeFor(req.path, METHODS.has(method) ? method : 'OPTIONS').pattern;
      record({ origin: err.refusedOrigin, path: req.path, method });
    } catch (e) { err.logPath = '(refused origin)'; }
  }
  next(err);
}

// Alert keys of origins this server does allow: an open alert for one of them is over.
function allowedAlertKeys() {
  return [...config.allowedOrigins].map((o) => `origin_refused:${safeOrigin(o)}`);
}

module.exports = { configure, reset, record, recordRefusals, routeFor, safeOrigin, appUrlStatus, allowedAlertKeys, LIMITS };
