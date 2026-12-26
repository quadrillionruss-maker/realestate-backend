// twoFactor.js — "this workspace requires two-factor sign-in" (audit C1-L15,
// migrations/132_require_two_factor.sql).
//
// Mounted on /api/re after orgContext (routes/index.js). A member whose own account
// has 2FA on (users.totp_enabled, read by middleware/auth.js in the same users read it
// already makes) always passes. A member without it is refused every workspace request
// with 403 TWO_FACTOR_REQUIRED while their CURRENT workspace's re_org_settings.require_2fa
// is true. /api/auth/* is outside this gate on purpose: GET /auth/me and the /auth/2fa/*
// setup routes are exactly how they switch it on.
//
// The setting is read per workspace and cached for 30 seconds in this process, so a
// change made on another instance takes up to 30 seconds to apply there (the instance
// that saved it applies it at once: invalidate()). Missing column (132 not applied yet)
// reads as "not required", because nothing can have switched it on. Any other read
// error refuses the request (503): this is a security setting, and a workspace that
// requires 2FA must not be opened by a database hiccup.

const { supabaseAdmin } = require('./orgContext');

const TTL_MS = 30_000;
const cache = new Map(); // orgId -> { value, at }

const isMissingColumn = (error) => error && (error.code === '42703' || error.code === 'PGRST204'
  || /require_2fa/.test(String(error.message || '')) && /column|schema cache/i.test(String(error.message || '')));

async function workspaceRequiresTwoFactor(orgId) {
  if (!orgId) return false;
  const hit = cache.get(orgId);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.value;
  const { data, error } = await supabaseAdmin
    .from('re_org_settings')
    .select('require_2fa')
    .eq('organization_id', orgId)
    .maybeSingle();
  if (error && !isMissingColumn(error)) throw error;
  const value = Boolean(!error && data?.require_2fa);
  cache.set(orgId, { value, at: Date.now() });
  return value;
}

function invalidate(orgId) { cache.delete(orgId); }

const REQUIRED_MESSAGE = 'This workspace requires two-factor sign-in. Switch it on from your account '
  + '(your name, bottom left) to continue.';

async function twoFactorGate(req, res, next) {
  if (req.user?.totp_enabled === true) return next();
  try {
    if (!(await workspaceRequiresTwoFactor(req.orgId))) return next();
  } catch (err) {
    console.error('[2fa] could not read the workspace\'s two-factor setting, refusing the request:', err.message);
    return res.status(503).json({ error: 'Could not verify this workspace\'s sign-in rules. Try again shortly.' });
  }
  return res.status(403).json({ error: REQUIRED_MESSAGE, code: 'TWO_FACTOR_REQUIRED' });
}

module.exports = { twoFactorGate, workspaceRequiresTwoFactor, invalidate, REQUIRED_MESSAGE, TTL_MS };
