// projectRefs.js — which Supabase project is which. The ONE place the two refs are written down.
//
// PURE: no env.js, no database, no timers, nothing happens when this file is required, so
// jobGuard.js, the launch guard, the staging isolation, every e2e harness and every script
// can read it without starting anything.
//
// Why a constant of its own. The production ref used to be pasted as a literal into ten
// harnesses (each as its own PROD_REF) plus jobGuard.js, and each paste is a place the refusal
// "this is not a staging database" could drift out of step with the others. A new harness
// copies a neighbour; a copy of the literal is how the next drift starts. src/test/guards.test.js
// scans the repository and fails if a literal copy of either ref appears anywhere but here.
//
// A ref is not a secret (it is in every request the browser makes to Supabase and in
// frontend/vercel.json). It is a name, used to tell the two projects apart.

const PRODUCTION_REF = 'zerxjalgbsftiwhtiaim';
const STAGING_REF = 'dezqbruqahtprowlbbxb';

// The refs the process must refuse to treat as anything but production.
const PRODUCTION_REFS = [PRODUCTION_REF];

const lower = (url) => String(url === undefined || url === null ? '' : url).toLowerCase();

// Substring on purpose, as every harness check was: a project is named by its ref whether the
// value is https://<ref>.supabase.co, a pooler host (postgres.<ref>) or a bare ref.
function isProductionUrl(url) {
  const text = lower(url);
  return PRODUCTION_REFS.some((ref) => text.includes(ref));
}

function isStagingUrl(url) {
  return lower(url).includes(STAGING_REF);
}

// What a staging harness must never reach: the dev server on :4000 (whose .env is production),
// the deployed API host, and the production project itself. `vercel` adds the deployed frontend,
// which the browser-driven harnesses also refuse.
function productionEscapePattern({ vercel = false } = {}) {
  const parts = ['localhost:4000', 'onrender\\.com'];
  if (vercel) parts.push('vercel\\.app');
  parts.push(PRODUCTION_REF);
  return new RegExp(parts.join('|'));
}

// The refusal every staging harness makes at start: it must have an .env.staging whose
// SUPABASE_URL is present and is not the production project. Returns the problem as a sentence,
// or null when the URL is fine. The caller prints it and exits.
function stagingUrlProblem(url) {
  if (!url) return '.env.staging has no SUPABASE_URL.';
  if (isProductionUrl(url)) return 'SUPABASE_URL in .env.staging is the PRODUCTION project, not a staging one.';
  return null;
}

module.exports = {
  PRODUCTION_REF, STAGING_REF, PRODUCTION_REFS,
  isProductionUrl, isStagingUrl, productionEscapePattern, stagingUrlProblem,
};
