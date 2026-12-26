// stagingGuard.js — a process on the STAGING database must not carry production's secrets.
//
// PURE: it works on plain objects the caller hands in; env.js applies it to process.env.
//
// Why (cleanup item 6, after the 2026-12-20 cron incident). A staging server is "the app with
// .env.staging", but a process also inherits whatever its shell exports, and until the incident
// env.js read ./.env (production) underneath the staging file. A staging process that quietly
// holds production's CREDENTIALS_ENCRYPTION_KEY (it can then decrypt nothing, or worse, encrypt
// with it), VAPID keys, Resend/OpenAI/Paystack/Termii keys, the dead-man's-switch URL or the
// operator's alert address can push a notification, bill an API or ping a monitor as production.
//
// What it does when SUPABASE_URL is the staging project:
//   · every variable in PRODUCTION_ONLY is removed from the process unless the staging file
//     itself defines it (then the FILE's value is what the process gets, whatever the shell says)
//     or the launcher named it in RE_STAGING_OWN_ENV because it is passing its own on purpose
//     (a test harness stubbing a provider);
//   · HEALTHCHECK_PING_URL and ADMIN_NOTIFY_EMAIL are removed even when the file defines them,
//     with a loud warning: pings and alert emails are production's, and a staging process
//     must neither ping the production monitor nor email the operator as if it were production.
// On any other database nothing changes.

const { isStagingUrl } = require('./projectRefs');

// Names (or prefixes ending in "_") that belong to the production deployment.
const PRODUCTION_ONLY = [
  'CREDENTIALS_ENCRYPTION_KEY', 'HEALTHCHECK_PING_URL', 'ADMIN_NOTIFY_EMAIL',
  'VAPID_', 'RESEND_', 'OPENAI_', 'PAYSTACK_', 'TERMII_', 'WHATSAPP_',
];

// Never allowed on staging, even from the staging file.
const NEVER_ON_STAGING = ['HEALTHCHECK_PING_URL', 'ADMIN_NOTIFY_EMAIL'];

const matches = (name) => PRODUCTION_ONLY.some((p) => (p.endsWith('_') ? name.startsWith(p) : name === p));

const ownNames = (vars) => new Set(String(vars.RE_STAGING_OWN_ENV || '').split(',').map((s) => s.trim()).filter(Boolean));

// Mutates `vars` (process.env in env.js). `fileValues` is what the staging file defines
// (dotenv's `parsed`). → { staging, removed: [names], replaced: [names], disabled: [names], warnings: [lines] };
// never contains a value.
function isolateStaging(vars, fileValues = {}) {
  const result = { staging: false, removed: [], replaced: [], disabled: [], warnings: [] };
  if (!isStagingUrl(vars.SUPABASE_URL)) return result;
  result.staging = true;

  const own = ownNames(vars);
  for (const name of Object.keys(vars).filter(matches).sort()) {
    const present = String(vars[name] === undefined ? '' : vars[name]) !== '';
    if (NEVER_ON_STAGING.includes(name)) {
      if (present) result.disabled.push(name);
      delete vars[name];
      continue;
    }
    // The launcher named it: a harness passing its own value (or an empty one) on purpose.
    if (own.has(name)) continue;
    if (Object.prototype.hasOwnProperty.call(fileValues, name)) {
      if (vars[name] !== fileValues[name]) { vars[name] = fileValues[name]; result.replaced.push(name); }
      continue;
    }
    if (present) result.removed.push(name);
    delete vars[name];
  }

  if (result.disabled.length) {
    result.warnings.push(`WARNING: this process is on the STAGING database and ${result.disabled.join(' and ')} ${result.disabled.length > 1 ? 'were' : 'was'} set. `
      + 'Pings and alert emails belong to production: they are disabled in this process. Remove them from the staging environment.');
  }
  if (result.removed.length) {
    result.warnings.push(`This process is on the STAGING database; ${result.removed.join(', ')} came from the shell, not the staging file, `
      + 'and were removed so staging cannot use production\'s keys.');
  }
  if (result.replaced.length) {
    result.warnings.push(`This process is on the STAGING database; ${result.replaced.join(', ')} in the shell differed from the staging file, and the file's value is used.`);
  }
  return result;
}

// For a launcher (a test harness) building the environment of the server it spawns on staging:
// a copy of `base` with every production-only variable removed, then `overrides` applied, with
// the production-only names among the overrides declared in RE_STAGING_OWN_ENV so the server's
// own isolation keeps exactly those. Never mutates `base`.
function stagingChildEnv(base, overrides = {}) {
  const env = { ...base };
  for (const name of Object.keys(env)) if (matches(name)) delete env[name];
  const own = Object.keys(overrides).filter(matches);
  // A test server on staging refuses to run against a database that is behind the code (/health 503
  // and a 503 naming the migration on every request), so a staging database missing migrations 130-135
  // is a loud stop at start-up, not a run of "passes" that never touched the new columns (20 Dec 2026).
  // A launcher that really means otherwise says so in its overrides.
  Object.assign(env, { RE_ENFORCE_MIGRATION_GATE: 'true' }, overrides);
  if (own.length) env.RE_STAGING_OWN_ENV = own.join(',');
  else delete env.RE_STAGING_OWN_ENV;
  return env;
}

module.exports = { PRODUCTION_ONLY, NEVER_ON_STAGING, isProductionOnly: matches, isolateStaging, stagingChildEnv };
