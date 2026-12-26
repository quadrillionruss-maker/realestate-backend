// launchGuard.js — may THIS process serve requests (and, for a script, write) against THIS database?
//
// PURE: no env.js, no database, no timers; the caller passes the environment in.
//
// Why (cleanup item 4, after the 2026-12-20 cron incident). The local .env points at the
// PRODUCTION database. `npm start` on a developer machine therefore booted the whole API
// against real customers' data, and (until jobGuard) scheduled their jobs too, with only a
// warning. Production is a server on a recognised host; a laptop that loaded production
// credentials is almost always a mistake. So:
//
//   process loaded the production database configuration
//     AND is not on a recognised production host
//     AND RE_ALLOW_LOCAL_PRODUCTION is not exactly "true"        → refuse to start.
//
// "Recognised production host" is a platform that tells the process so itself. Render sets
// RENDER=true (and RENDER_SERVICE_ID) in every service it runs, and render.yaml is the only
// deploy this repository describes. NODE_ENV is deliberately NOT a marker: it is a value anybody
// can type into a local .env. Another host needs its marker added to HOST_MARKERS (one line), or
// RE_ALLOW_LOCAL_PRODUCTION=true set there.
//
// The override is a permission, so it fails CLOSED: only the word "true" (any case) grants it.
// "1", "yes", "on", a typo, an empty value all leave the refusal in force. (jobGuard.flagOn,
// an off-switch, fails the other way on purpose.)

const { isProductionUrl } = require('./projectRefs');

const HOST_MARKERS = [
  { name: 'RENDER', value: 'true' },
  { name: 'RENDER_SERVICE_ID', value: null },   // null: any non-empty value
];

function isRecognisedProductionHost(vars = {}) {
  return HOST_MARKERS.some(({ name, value }) => {
    const v = String(vars[name] === undefined || vars[name] === null ? '' : vars[name]).trim();
    return value === null ? v !== '' : v.toLowerCase() === value;
  });
}

function localProductionAllowed(vars = {}) {
  return String(vars.RE_ALLOW_LOCAL_PRODUCTION === undefined ? '' : vars.RE_ALLOW_LOCAL_PRODUCTION).trim().toLowerCase() === 'true';
}

// null → fine. Otherwise { code, message }: the sentence to print before exiting.
function launchRefusal({ supabaseUrl, vars = {} } = {}) {
  if (!isProductionUrl(supabaseUrl)) return null;
  if (isRecognisedProductionHost(vars)) return null;
  if (localProductionAllowed(vars)) return null;
  return {
    code: 'local-production',
    message: 'refusing to start. This process loaded the PRODUCTION database configuration (SUPABASE_URL is the '
      + 'production project) and is not running on a recognised production host (Render). Started here it would '
      + "answer from real customers' data on this machine and, with scheduled jobs on, send their messages a second "
      + 'time. To work against staging, start the server with DOTENV_CONFIG_PATH=.env.staging, PORT=4001 and '
      + 'RE_DISABLE_CRON=true (CLAUDE.md, "Testing and environments"). If you really mean to run production here, '
      + 'set RE_ALLOW_LOCAL_PRODUCTION=true for this one command.',
  };
}

// The override was used: not a refusal, but never silent. null when it does not apply.
function localProductionWarning({ supabaseUrl, vars = {} } = {}) {
  if (!isProductionUrl(supabaseUrl) || isRecognisedProductionHost(vars) || !localProductionAllowed(vars)) return null;
  return 'RE_ALLOW_LOCAL_PRODUCTION=true: this process is using the PRODUCTION database and is not on a recognised '
    + 'production host. Everything it writes is real customers\' data.';
}

module.exports = { HOST_MARKERS, isRecognisedProductionHost, localProductionAllowed, launchRefusal, localProductionWarning };
