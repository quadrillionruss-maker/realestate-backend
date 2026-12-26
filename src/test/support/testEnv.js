// testEnv.js — the environment the offline unit suites run in (cleanup item 8, 2026-12-20).
//
// The five unit suites (logic, funnel, velocity, brand, plans) used to start with
//
//     process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost:54321';
//
// which keeps whatever the shell exports. A shell that exports the production project's URL (a
// developer who sourced .env, a CI variable) made `npm test` build its Supabase client against
// production. The suites stub the network, so nothing should have reached it, but "nothing should"
// is not a guard. Now:
//   • the exported URL names the PRODUCTION project → the process stops with a message that says
//     what to unset, before any suite code runs;
//   • anything else (staging, a mistyped host, nothing) → SUPABASE_URL is forced to the local
//     placeholder. The suites never need a real database, so there is nothing to keep.
//
// Pure apart from the environment it is given. scripts/run-tests.js applies the same judgement
// to the runner's own environment, so a bad shell fails the run once, up front, not suite by suite.

const { isProductionUrl } = require('../../config/projectRefs');

const LOCAL_SUPABASE_URL = 'http://localhost:54321';

// → null when the environment is safe to run the suites in; otherwise the sentence to print.
function refusal(env = process.env) {
  if (!isProductionUrl(env.SUPABASE_URL)) return null;
  return 'Refusing to run the unit suites: SUPABASE_URL in this shell names the PRODUCTION Supabase project. '
    + 'The suites need no database and force a local URL, so nothing here would be sent there; but a shell that '
    + 'exports the production URL is how a data-writing script gets pointed at it. Unset SUPABASE_URL '
    + '(PowerShell: Remove-Item Env:SUPABASE_URL; bash: unset SUPABASE_URL) and run again.';
}

// Judges, then forces. Exits the process (code 1) on a production URL unless `exit` is replaced.
function apply(env = process.env, { exit = process.exit, log = console.error } = {}) {
  const problem = refusal(env);
  if (problem) {
    log(problem);
    exit(1);
    return false;
  }
  env.SUPABASE_URL = LOCAL_SUPABASE_URL;
  return true;
}

module.exports = { LOCAL_SUPABASE_URL, refusal, apply };
