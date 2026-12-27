// processGuards.js — what the process does with an error nobody caught (audit C1-M11).
//
// An UNHANDLED REJECTION is a promise that failed with nobody listening: a fire-and-
// forget audit write, a notification send, a background render. It used to call
// process.exit(1), so one missing .catch() anywhere took the whole API down and every
// request in flight with it — a recorded payment included. It is now logged with what
// can safely be said about it, counted, and filed in the admin error feed
// (re_client_errors, app 'server', shown in the admin dashboard), and the process keeps
// serving. The count since boot and the last one's time are on Admin → Health.
//
// An UNCAUGHT EXCEPTION still exits (code 1). That is a synchronous throw that unwound
// the whole stack: the code that threw never finished, so state it was half-way
// through changing cannot be trusted. Render restarts the process. It is reported to
// the feed first, for at most EXIT_REPORT_WAIT_MS.
//
// What is logged: an Error's name, message and stack; for anything else, its type, and
// a `message` / `code` only if they are strings. Never the value itself — a rejected
// supabase-js error object carries `details` and `hint`, which can quote a row's values
// (a buyer's email, a phone number), and logs are retained. Messages go through the
// same masking the error feed uses (emails, long digit runs).

const EXIT_REPORT_WAIT_MS = 1500;
const MAX_TEXT = 500;

const state = {
  started_at: new Date().toISOString(),
  unhandled_rejections: 0,
  last_unhandled_rejection_at: null,
  last_unhandled_rejection: null,   // the masked one-line description, never a value
};

const { redactSecrets } = require('./linkTokens');

function mask(text) {
  try { return require('../services/clientErrorService').scrubMessage(text); } catch { return String(text || ''); }
}

// { summary, stack } — summary is one line, masked; stack only for a real Error.
function describe(value) {
  if (value instanceof Error) {
    const code = typeof value.code === 'string' ? ` [${value.code}]` : '';
    return { summary: mask(`${value.name || 'Error'}${code}: ${String(value.message || '').slice(0, MAX_TEXT)}`), stack: value.stack || null };
  }
  if (value && typeof value === 'object') {
    const kind = (value.constructor && value.constructor.name) || 'object';
    const code = typeof value.code === 'string' ? ` [${value.code}]` : '';
    const message = typeof value.message === 'string' ? `: ${value.message.slice(0, MAX_TEXT)}` : '';
    return { summary: mask(`non-Error ${kind}${code}${message}`), stack: null };
  }
  return { summary: `non-Error ${value === null ? 'null' : typeof value}`, stack: null };
}

async function defaultReport(kind, summary) {
  return require('../services/clientErrorService').reportProcessEvent(kind, summary);
}

function snapshot() {
  return { ...state };
}

// install({ proc, exit, report, log }) — the defaults are the real process; tests pass fakes.
function install({
  proc = process,
  exit = (code) => process.exit(code),
  report = defaultReport,
  log = console,
  waitMs = EXIT_REPORT_WAIT_MS,
} = {}) {
  function onUnhandledRejection(reason) {
    const { summary, stack } = describe(reason);
    state.unhandled_rejections += 1;
    state.last_unhandled_rejection_at = new Date().toISOString();
    state.last_unhandled_rejection = summary;
    log.error(`[process] unhandled rejection #${state.unhandled_rejections} since ${state.started_at} — logged and reported; the process keeps running: ${summary}`);
    if (stack) log.error(redactSecrets(stack));
    try {
      Promise.resolve(report('unhandledRejection', summary)).catch(() => {});
    } catch { /* reporting must never throw out of here */ }
  }

  function onUncaughtException(err) {
    const { summary, stack } = describe(err);
    log.error(`[process] uncaught exception — exiting so the platform restarts a clean process: ${summary}`);
    if (stack) log.error(redactSecrets(stack));
    let done = false;
    const finish = () => { if (!done) { done = true; exit(1); } };
    const timer = setTimeout(finish, waitMs);
    if (timer && timer.unref) timer.unref();
    try {
      Promise.resolve(report('uncaughtException', summary)).catch(() => {}).then(() => { clearTimeout(timer); finish(); });
    } catch { clearTimeout(timer); finish(); }
  }

  proc.on('unhandledRejection', onUnhandledRejection);
  proc.on('uncaughtException', onUncaughtException);
  return { onUnhandledRejection, onUncaughtException };
}

module.exports = { install, describe, snapshot, EXIT_REPORT_WAIT_MS };
