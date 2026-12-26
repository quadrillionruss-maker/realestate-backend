// writeGuard.js — the gate every script that WRITES to "whatever database .env names" goes through.
//
// One helper, so a script cannot forget half of it. A script that connects with the repo's own
// credentials (backfill-credit-scores, regenerate-payment-stress, anything added later) must,
// before it opens a connection:
//
//   1. refuse the PRODUCTION database unless the person really means it:
//        - on a recognised production host (a Render shell) it may; anywhere else it needs
//          RE_ALLOW_LOCAL_PRODUCTION=true, the same override the server uses (launchGuard);
//   2. refuse unless a confirmation names the database host AND today's date (Lagos), as
//        <CONFIRM_VAR>=<supabase-host>:<YYYY-MM-DD>
//      so a confirmation left exported in a shell goes stale on its own (the rule `npm run smoke`
//      and regenerate-payment-stress have always used).
//
// Both are checked for a staging database too: the second one is what stops a script written for
// staging from running against whatever .env names by accident.
//
// Pure apart from process.exitCode and console in guardWrites(); writeRefusal() is the testable part.

const path = require('path');
const { isProductionUrl } = require(path.join('..', '..', 'src', 'config', 'projectRefs'));
const launchGuard = require(path.join('..', '..', 'src', 'config', 'launchGuard'));
const { lagosDateOf } = require(path.join('..', '..', 'src', 'utils', 'lagosTime'));

function hostOf(url) {
  try { return new URL(url).host; } catch { return String(url || '(no SUPABASE_URL)'); }
}

// → null (go ahead) or the text to print.
//   script      the npm script / file name, for the message
//   what        what it writes, in a few words ("Payment Stress snapshots")
//   confirmVar  the environment variable that carries the confirmation
//   command     what to type, for the message (defaults to `npm run <script>`)
function writeRefusal({ script, what, confirmVar, supabaseUrl, vars = process.env, now = new Date(), command } = {}) {
  const host = hostOf(supabaseUrl);
  if (isProductionUrl(supabaseUrl)
    && !launchGuard.isRecognisedProductionHost(vars)
    && !launchGuard.localProductionAllowed(vars)) {
    return `\n  ${script}: refusing. SUPABASE_URL is the PRODUCTION project (${host}) and this is not a recognised production host.\n`
      + '  This writes real customers\' data. Run it against staging (DOTENV_CONFIG_PATH=.env.staging), or, if you mean production,\n'
      + `  set RE_ALLOW_LOCAL_PRODUCTION=true as well as ${confirmVar}.\n`;
  }
  const expected = `${host}:${lagosDateOf(now)}`;
  if (vars[confirmVar] !== expected) {
    return `\n  This writes ${what} to ${host}.\n  If that is the database you mean, confirm with:\n\n      ${confirmVar}=${expected} ${command || `npm run ${script}`}\n`;
  }
  return null;
}

// For a script's main(): prints the refusal and sets the exit code, returning false.
function guardWrites(options) {
  const refusal = writeRefusal(options);
  if (refusal) {
    console.error(refusal);
    process.exitCode = 1;
    return false;
  }
  const warning = launchGuard.localProductionWarning({ supabaseUrl: options.supabaseUrl, vars: options.vars || process.env });
  if (warning) console.warn(`\n  !  ${warning}\n`);
  return true;
}

module.exports = { writeRefusal, guardWrites, hostOf };
