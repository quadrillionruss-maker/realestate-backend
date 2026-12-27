// errorHandler.js — the last middleware in the stack.
//
// Every route in this service ends with `catch (e) { next(e) }`, so this is
// where those land. Services attach `statusCode` to errors they raise
// deliberately (404 for a missing installment, 409 for one already paid);
// anything without one is an unexpected failure and becomes a 500.

const env = require('../config/env');
const { redactSecrets, safePath } = require('../utils/linkTokens');
const clientErrors = require('../services/clientErrorService');
const schemaGuard = require('../services/schemaGuard');

// Fire-and-forget: the response never waits on the admin error feed, and
// nothing the feed does can throw out of here (reportServerError never
// rejects; the try/catch covers a synchronous surprise). See that function
// for what is stored (message only) and how floods are limited.
function recordServerError(req, err, statusCode) {
  try {
    clientErrors.reportServerError({ req, err, statusCode }).catch(() => {});
  } catch (e) { /* the error feed must never break error handling */ }
}

const UPSTREAM_NETWORK_CODES = new Set([
  'ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET',
]);

// Two shapes reach here: a thrown undici TypeError (message 'fetch failed',
// the real reason on .cause), and supabase-js's plain error object, which
// flattens the same failure into message 'TypeError: fetch failed' with an
// empty SQLSTATE code. Deliberately narrow — a deliberate statusCode always
// wins, and a real Postgres error always carries a code.
// A timeout is the same outage from the other side: orgContext.js aborts
// any Supabase request that runs past SUPABASE_TIMEOUT_MS, which surfaces
// as an AbortError (thrown) or 'AbortError: This operation was aborted'
// (supabase-js's flattened object). Seen in the BROWSER-TEST-1 run, where
// POST /reservations returned it as a 400 with the raw text.
function isUpstreamUnavailable(err) {
  if (!err || err.statusCode || err.status) return false;
  if (err.cause && UPSTREAM_NETWORK_CODES.has(err.cause.code)) return true;
  if (err.name === 'AbortError' || err.name === 'TimeoutError') return true;
  return typeof err.message === 'string'
    && /^((TypeError: )?fetch failed|AbortError: .*aborted.*|TimeoutError: .*)$/.test(err.message)
    && !err.code;
}

function errorHandler(err, req, res, next) {
  // A prior handler (e.g. reports.js's CSV export, which streams headers
  // before the body) may already have started writing the response. Calling
  // res.status().json() again in that state throws ERR_HTTP_HEADERS_SENT —
  // Express's own documented escape hatch is to delegate to the default
  // handler via next(err) instead of writing a second response.
  if (res.headersSent) return next(err);

  // body-parser's own rejection of an oversized body (F-013). Its default
  // message, "request entity too large", tells an operator nothing they can
  // act on; say what to do instead.
  if (err.type === 'entity.too.large') {
    console.warn(`[${new Date().toISOString()}] ${req.method} ${safePath(req.originalUrl)} → 413: body exceeded ${err.limit} bytes`);
    return res.status(413).json({
      success: false,
      error: 'That upload is too large. Images must be under 6MB (logos and photos of yourself under 2MB) — resize or compress it and try again.',
    });
  }

  // A dependency the API cannot reach (Supabase, a provider) surfaces from
  // undici as a bare `TypeError: fetch failed` — F-001, where registration
  // returned that raw text as a 500. It is a temporary outage, not a bug in
  // the request, so answer with a stable 503 the client can tell to retry.
  if (isUpstreamUnavailable(err)) {
    console.error(`[${new Date().toISOString()}] ${req.method} ${safePath(req.originalUrl)} → 503: upstream unreachable (${err.cause?.code || redactSecrets(err.message)})`);
    recordServerError(req, err, 503);
    res.set('Retry-After', '30');
    return res.status(503).json({
      success: false,
      error: 'The service is temporarily unavailable. Please try again in a moment.',
    });
  }

  // The database is behind the code: a query named a table, column or function that one of
  // migrations 122+ creates (services/schemaGuard.js knows which, from config/requiredSchema.js) and
  // the database does not have it. That is not a bug in the request: say which migration is pending,
  // and have the guard look again soon. An object the manifest does not know stays an ordinary error.
  const pendingObject = schemaGuard.migrationForError(err);
  if (pendingObject) {
    const message = schemaGuard.pendingMessage([pendingObject.migration]);
    console.error(`[${new Date().toISOString()}] ${req.method} ${safePath(req.originalUrl)} → 503: ${message}`);
    try { schemaGuard.guard().noteMissing(pendingObject.migration); } catch (e) { /* never in the way of the answer */ }
    recordServerError(req, err, 503);
    res.set('Retry-After', '30');
    return res.status(503).json({ success: false, error: message, code: 'MIGRATION_PENDING', migration: pendingObject.migration });
  }

  // Numbers only. supabase-js's Storage errors carry statusCode as a STRING,
  // sometimes a word ('InvalidRequest'), which res.status() cannot send.
  const statusCode = Number(err.statusCode) || Number(err.status) || 500;

  // Always log server-side with enough context to find it in Render's logs.
  // err.logPath (a refused origin) replaces the URL, which can carry a signing or invite token.
  console.error(`[${new Date().toISOString()}] ${req.method} ${err.logPath || safePath(req.originalUrl)} → ${statusCode}: ${redactSecrets(err.message)}`);
  // Routes throughout this codebase throw supabase-js's plain
  // {message, details, hint, code} object, not an Error instance — it has no
  // .stack, so logging err.stack alone silently logs "undefined" for the most
  // common class of 500 here. err.code is a Postgres SQLSTATE (never row
  // data, unlike .details/.hint, which must never be logged — see CLAUDE.md's
  // "Data retention" section), so it's what's left to log when there's no
  // stack.
  if (statusCode >= 500) {
    console.error(redactSecrets(err.stack) || `code=${err.code || 'n/a'}`);
    recordServerError(req, err, statusCode);
  }

  // 4xx messages are written for the caller and are safe to return.
  // 5xx messages can carry internals (a Postgres error, a stack frame), so in
  // production they are replaced — the detail is in the log above. The one
  // exception is an error raised on purpose with a publicMessage written for
  // the person reading it (a missing Storage bucket, by name).
  const body = { success: false, error: statusCode >= 500 ? err.publicMessage || 'Something went wrong.' : err.message };

  // A rule refused on purpose names itself (NOTICE_REQUIRED, INQUIRY_EXISTS, BALANCE_EXCEEDED), so a
  // caller can tell "this person is already in the workspace" from any other 409 without reading
  // prose. Only 4xx, and only an application code: a Postgres SQLSTATE ('23505', 'P0001') has no
  // underscore and never matches, so a driver's own code is not handed to the browser.
  if (statusCode < 500 && typeof err.code === 'string' && /^[A-Z][A-Z0-9]*(_[A-Z0-9]+)+$/.test(err.code)) body.code = err.code;

  // A plan refusal (services/entitlements.js denialError) carries its machine code and the
  // feature / limit it concerns, so the browser can say "this is in Growth" or "you are at 300
  // of 300 buyers" without parsing prose: plan_feature_locked / plan_limit_reached.
  if (statusCode < 500 && err.planDenial) {
    Object.assign(body, require('../services/entitlements').denialBody(err.planDenial));
    body.error = err.message;
  }

  // Audit C1-L11: the internals go back to the caller only with RE_DEBUG_ERRORS=true.
  // It used to be "whenever NODE_ENV is not production", so a server started without
  // NODE_ENV (or with a typo in it) handed every caller the Postgres message and the stack.
  if (statusCode >= 500 && env.debugErrors) {
    body.error = err.message;
    body.stack = err.stack;
  }

  res.status(statusCode).json(body);
}

// throw createError(404, 'Unit not found')
function createError(statusCode, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function notFound(req, res) {
  // Same reflector concern as the CORS rejection message above: this is an
  // unauthenticated path, and req.originalUrl is attacker-controlled input.
  // Log it server-side only, without query or token segments (safePath); the response body stays a constant string.
  console.warn(`[${new Date().toISOString()}] 404: ${req.method} ${safePath(req.originalUrl)}`);
  res.status(404).json({ success: false, error: 'Not found.' });
}

module.exports = { errorHandler, createError, notFound, isUpstreamUnavailable };
