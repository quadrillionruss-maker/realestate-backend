// jobGuard.js — who may start the scheduled jobs, and why a refusal says what it says.
//
// PURE: no env.js, no database, no timers, nothing happens when this file is required.
// jobs/daily.js asks it; server.js is the only caller that is ever allowed to say yes.
//
// Why this exists (the 2026-12-20 incident). jobs/daily.js used to start node-cron the
// moment anything required it. A one-line syntax check, `node -e "require('./src/jobs/daily')"`,
// run under the local .env, which points at PRODUCTION, registered every schedule against the
// production database for two minutes. Three things made that possible, and this file is
// the answer to the second one:
//
//   1. importing the module started the jobs                -> daily.js no longer does
//   2. the only brake was an opt-out nobody had set         -> jobs start only when server.js
//      (RE_DISABLE_CRON), and that brake read exactly          says so, by name, and anything else
//      'true'                                                  is refused out loud
//   3. env.js read ./.env whatever else was configured      -> env.js now honours DOTENV_CONFIG_PATH

const path = require('path');

// The one file that may start jobs. Not a config value: a script must not be able to start
// production jobs by setting an environment variable.
const SERVER_ENTRY = path.resolve(__dirname, '..', '..', 'server.js');

// The production Supabase project(s), from the one place the refs are written (projectRefs.js).
// Used only to make a message sharper; it never grants anything.
const { PRODUCTION_REFS: PRODUCTION_SUPABASE_REFS, isProductionUrl } = require('./projectRefs');

// An off-switch must fail SAFE: a typo that leaves jobs on is worse than a value that turns
// them off. 'true' (any case), '1', 'yes' and 'on' all disable; anything else, including
// an empty string, leaves the default (on) alone. 'false' and '0' are plainly not "on".
const ON = /^(true|1|yes|on)$/i;
function flagOn(raw) {
  return ON.test(String(raw === undefined || raw === null ? '' : raw).trim());
}

function samePath(a, b) {
  const x = path.resolve(a);
  const y = path.resolve(b);
  return process.platform === 'win32' ? x.toLowerCase() === y.toLowerCase() : x === y;
}

function isServerEntry(entryPoint) {
  return typeof entryPoint === 'string' && entryPoint !== '' && samePath(entryPoint, SERVER_ENTRY);
}

function pointsAtProduction(supabaseUrl) {
  return isProductionUrl(supabaseUrl);
}

// null → this caller may start the jobs.
// { code, quiet, message } → it may not. `quiet` is the ordinary "switched off" case, which is
// expected and only logged; every other refusal is a programming error and must be loud.
function jobsStartRefusal({ entryPoint, disableFlag, supabaseUrl } = {}) {
  if (flagOn(disableFlag)) {
    return { code: 'disabled', quiet: true, message: 'RE_DISABLE_CRON is set' };
  }
  if (!isServerEntry(entryPoint)) {
    const who = entryPoint ? path.basename(String(entryPoint)) : 'an anonymous caller (node -e, a REPL, a script or a test)';
    const prod = pointsAtProduction(supabaseUrl)
      ? ' This process has loaded the PRODUCTION database configuration, so starting jobs here would run them against real customers.'
      : '';
    return {
      code: 'not-server-entry',
      quiet: false,
      message: `scheduled jobs start only from server.js, and the caller is ${who}.${prod} `
        + 'To run a job once, call its function (for example runDailyJob) against staging instead.',
    };
  }
  return null;
}

// Not a refusal: a loud warning for the one case that is allowed but almost never intended, the
// real server started on a developer machine (NODE_ENV is not production) with the production
// database in its .env. The deployed server already runs the jobs, and a second copy sends
// every scheduled message and campaign twice.
function launchWarning({ nodeEnv, supabaseUrl } = {}) {
  if (!pointsAtProduction(supabaseUrl)) return null;
  if (String(nodeEnv || '').toLowerCase() === 'production') return null;
  return 'starting scheduled jobs against the PRODUCTION database while NODE_ENV is '
    + `"${nodeEnv || 'unset'}". The deployed server already runs them; a second copy sends scheduled `
    + 'messages and campaigns twice. On a developer machine set RE_DISABLE_CRON=true.';
}

module.exports = { SERVER_ENTRY, PRODUCTION_SUPABASE_REFS, flagOn, isServerEntry, pointsAtProduction, jobsStartRefusal, launchWarning };
