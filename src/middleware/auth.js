// auth.js — verifies the bearer token and populates req.user.
//
// Standalone: this service owns its authentication and imports nothing from
// any other codebase. It does not issue tokens — it verifies them — so a
// session minted by whatever service handles login is accepted here as long
// as both sides share JWT_SECRET.
//
// The contract it produces is what orgContext consumes:
//   req.user = { id, email, team_id, role }

const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const env = require('../config/env');
const { supabaseAdmin } = require('./orgContext');
const { callerIp } = require('../services/auditService');
const { IMPERSONATION_MARK, IMPERSONATION_TTL_SECONDS } = require('../services/authService');
const requestContext = require('../utils/requestContext');

// A minute of clock skew between the signing and the checking.
const IMPERSONATION_SKEW_SECONDS = 60;
const IMPERSONATED_DEVICE = 'Archta administrator (impersonating)';

// SECTION 3 — session visibility. Hashed, never the raw token: this table
// is readable from GET /auth/sessions, and a token_hash is useless to
// anyone without the original bearer token, where the token itself would
// not be.
function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

// A short "Browser on OS" string, parsed once at session creation and never
// re-parsed. Heuristic, not a real UA-parsing library — good enough for "is
// this the session on my phone or my laptop", which is the whole job.
function parseDeviceInfo(userAgent) {
  const ua = String(userAgent || '');
  if (!ua) return 'Unknown device';

  let browser = 'Unknown browser';
  if (/Edg\//.test(ua)) browser = 'Edge';
  else if (/OPR\//.test(ua)) browser = 'Opera';
  else if (/Chrome\//.test(ua) && !/Chromium/.test(ua)) browser = 'Chrome';
  else if (/CriOS\//.test(ua)) browser = 'Chrome';
  else if (/Firefox\//.test(ua)) browser = 'Firefox';
  else if (/Version\/.*Safari\//.test(ua) || /Safari\//.test(ua)) browser = 'Safari';

  let os = 'Unknown OS';
  if (/Windows/.test(ua)) os = 'Windows';
  else if (/iPhone|iPad|iPod/.test(ua)) os = 'iOS';
  else if (/Mac OS X/.test(ua)) os = 'macOS';
  else if (/Android/.test(ua)) os = 'Android';
  else if (/Linux/.test(ua)) os = 'Linux';

  return `${browser} on ${os}`;
}

async function authenticate(req, res, next) {
  const header = req.headers.authorization;

  if (!header || !header.startsWith('Bearer ')) {
    return res.status(401).json({ success: false, error: 'Access denied. No token provided.' });
  }

  const token = header.slice('Bearer '.length).trim();
  if (!token) {
    return res.status(401).json({ success: false, error: 'Access denied. Malformed token.' });
  }

  let decoded;
  try {
    // Pin the algorithm. Without this, a token with alg:none — or RS256 using
    // a public key as the HMAC secret — would verify.
    decoded = jwt.verify(token, env.jwt.secret, { algorithms: ['HS256'] });
  } catch (err) {
    if (err.name === 'TokenExpiredError') {
      return res.status(401).json({ success: false, error: 'Token expired. Please log in again.' });
    }
    return res.status(401).json({ success: false, error: 'Invalid token.' });
  }

  // A portal link is signed with the same secret but carries aud:'re-portal'.
  // It must never be accepted as a staff session — that is the whole boundary
  // between "a buyer holding a forwarded link" and "an operator".
  if (decoded.aud) {
    return res.status(401).json({ success: false, error: 'This token is not valid for the operator API.' });
  }

  // ── An administrator's impersonation token (audit C1-M13) ──────────────
  // Marked by adminService.impersonateWorkspace and never longer than 30 minutes. A
  // marked token whose lifetime is longer, or whose mark is anything else, is refused
  // outright: the mark is what makes everything done with it the administrator's.
  let impersonation = null;
  if (decoded.imp !== undefined) {
    const lifetime = Number(decoded.exp) - Number(decoded.iat);
    if (decoded.imp !== IMPERSONATION_MARK || !Number.isFinite(lifetime)
      || lifetime > IMPERSONATION_TTL_SECONDS + IMPERSONATION_SKEW_SECONDS) {
      return res.status(401).json({ success: false, error: 'This administrator session is not valid.' });
    }
    impersonation = { by: IMPERSONATION_MARK, expires_at: new Date(Number(decoded.exp) * 1000).toISOString() };
  }

  // `sub` is the standard JWT claim and what Supabase Auth issues; `id` is
  // what hand-rolled auth services commonly use. Accept either so this API
  // works with whichever one is put in front of it.
  const userId = decoded.id || decoded.sub;
  if (!userId) {
    return res.status(401).json({ success: false, error: 'Token is missing a subject.' });
  }

  // ── Session invalidation ───────────────────────────────────────────────
  // A verified signature only proves the token was issued by us; it says
  // nothing about whether the session should still exist. Without this check a
  // sales executive fired on Monday keeps full API access for the remaining 30
  // days of their token, from any machine, and changing their password does not
  // revoke it either.
  //
  // `tv` is compared against users.token_version (migrations/004). Bumping that
  // column kills every token ever issued to that user at once. A token minted
  // before 004 has no `tv` claim and is treated as 0, so deploying this does
  // not sign the whole company out.
  //
  // It costs one indexed primary-key read per request. If that ever matters,
  // cache it — do not remove it.
  let tokenVersionOk = true;
  let emailVerifiedAt = null;
  // The account's address as stored now (audit C1-L14), not the token's email claim,
  // which is the address the token was minted under and can be stale.
  let storedEmail = null;
  // Whether this account has two-factor sign-in on (audit C1-L15): read in the same
  // users read, for middleware/twoFactor.js's "this workspace requires 2FA" gate.
  let totpEnabled = false;
  // Sign-up approval (migrations/134): read in the same users read, for middleware/signupGate.js.
  // Absent on a database without 134, which reads as approved (nobody can be pending there).
  let signupStatus = 'approved';
  try {
    // email_verified_at rides along in the same read the session check already
    // needs, so gating on verification costs no extra round trip.
    const ACCOUNT_COLUMNS = 'token_version, email_verified_at, email, totp_enabled';
    const readAccount = (columns) => supabaseAdmin
      .from('users')
      .select(columns)
      .eq('id', userId)
      .maybeSingle();
    let { data: account, error } = await readAccount(`${ACCOUNT_COLUMNS}, signup_status`);
    // Only the 134 column is missing: read again without it, so the token_version check below
    // never fails open just because one migration has not been applied yet.
    if (error && (error.code === '42703' || error.code === 'PGRST204') && /signup_status/.test(String(error.message || ''))) {
      ({ data: account, error } = await readAccount(ACCOUNT_COLUMNS));
    }

    if (error) {
      // 42703/42P01 = undefined column/table: a database that has not run
      // 004 yet. Fail OPEN only for that specific, known-safe case, because
      // the alternative is a deploy that locks every user out before anyone
      // can apply the migration that would fix it. Anything else — a
      // timeout, a dropped connection, an exhausted pool — is transient, not
      // a schema gap, and must fail CLOSED: this check exists to guarantee a
      // revoked session dies immediately, and failing open here defeats that
      // guarantee under exactly the load conditions it matters most.
      if (error.code === '42703' || error.code === '42P01') {
        console.warn('[auth] token_version unavailable, skipping session check:', error.message);
      } else {
        console.error('[auth] session check failed, refusing the request:', error.message);
        return res.status(503).json({ success: false, error: 'Could not verify this session. Try again shortly.' });
      }
    } else if (!account) {
      // The user was deleted. A signature from a deleted account is not a
      // session.
      return res.status(401).json({ success: false, error: 'This account no longer exists.' });
    } else {
      emailVerifiedAt = account.email_verified_at || null;
      storedEmail = account.email || null;
      totpEnabled = account.totp_enabled === true;
      if (typeof account.signup_status === 'string' && account.signup_status) signupStatus = account.signup_status;
      if (Number(decoded.tv || 0) !== Number(account.token_version || 0)) {
        tokenVersionOk = false;
      }
    }
  } catch (err) {
    // Same transient category as a non-schema query error above — fail closed.
    console.error('[auth] session check threw, refusing the request:', err.message);
    return res.status(503).json({ success: false, error: 'Could not verify this session. Try again shortly.' });
  }

  if (!tokenVersionOk) {
    return res.status(401).json({
      success: false,
      error: 'This session has been ended. Please sign in again.',
    });
  }

  // ── Which workspace is this request in? ─────────────────────────────────
  // Team membership decides the org scope (team_id ?? user id — see
  // orgContext). Deployments without a team_members table are treated as
  // solo accounts rather than failing: this service must stand on its own.
  //
  // A person can now belong to more than one workspace, which changed the
  // shape of this lookup. It used to be `.maybeSingle()` — which does not
  // merely pick one of several rows, it ERRORS on more than one, so the first
  // time anybody was invited to a second team every request they made would
  // have failed. It is a list now, and the request picks from it.
  //
  // THE TOKEN STILL CARRIES NO ORG SCOPE, deliberately (see
  // authService.issueToken: id, email, tv, and nothing else). Putting a
  // workspace id in the JWT would mean a stale token keeps resolving to a
  // workspace somebody has been removed from until it expires, and it would
  // break the audience boundary the whole auth model rests on. So the choice
  // travels per request, in a header the browser sends, and is VALIDATED
  // against live membership here — a header naming a workspace this user is
  // not an active member of is ignored, not honoured.
  let teamId = null;
  let role = null;
  let branchPermissions = null;
  let memberships = [];
  try {
    // branch_permissions (migrations/097) rides along with the role. On a
    // database that has not run 097 yet the column is missing (42703): retry
    // without it rather than falling through to the "no team_members table"
    // branch below, which would sign every team member into an empty solo
    // workspace. No branch_manager row can exist before 097 either, so
    // nothing is lost by the narrower read.
    const membershipQuery = (columns) => supabaseAdmin
      .from('team_members')
      .select(columns)
      .eq('user_id', userId)
      .eq('status', 'active')
      .order('joined_at', { ascending: true });
    // teams(archived_at): an archived branch is not a place to work (migrations/137).
    let { data: rows, error } = await membershipQuery('team_id, role, branch_permissions, teams(archived_at)');
    if (error && ['42703', 'PGRST200', 'PGRST204'].includes(error.code)) {
      ({ data: rows, error } = await membershipQuery('team_id, role, branch_permissions'));
    }
    if (error && error.code === '42703') {
      ({ data: rows, error } = await membershipQuery('team_id, role'));
    }

    if (error) {
      // Mirrors the token_version check above, exactly: 42703/42P01 =
      // undefined column/table, a deployment with no team_members table at
      // all, which this service must still run against as a solo account
      // (see CLAUDE.md's "Org scoping"). Anything else — a timeout, a
      // dropped connection, an exhausted pool — is transient, not a schema
      // gap, and must fail CLOSED: silently falling through to "solo
      // account" here sets teamId/role to null, which orgContext then reads
      // as req.orgId = user.id and req.orgRole = 'owner' — quietly demoting
      // a real team member to a solo-workspace owner on nothing more than a
      // hiccup, and (worse) handing them an owner-shaped view of a workspace
      // that is actually only their own.
      if (error.code === '42703' || error.code === '42P01') {
        console.warn('[auth] team_members table unavailable, treating as solo account:', error.message);
      } else {
        console.error('[auth] team lookup failed, refusing the request:', error.message);
        return res.status(503).json({ success: false, error: 'Could not verify this session. Try again shortly.' });
      }
    } else {
      const all = rows || [];
      memberships = all.filter((m) => !m.teams?.archived_at).map(({ teams: _state, ...m }) => m);
      // Only archived branches left. NOT the solo-account path below: that would hand a
      // branch's staff an empty workspace of their own as its owner.
      // One call stays open: accepting an invitation is how such a person gets a workspace again.
      const accepting = /\/auth\/invite\/accept\/?$/.test(String(req.originalUrl || '').split('?')[0]);
      if (all.length && !memberships.length && !accepting) {
        return res.status(403).json({
          success: false,
          code: 'BRANCH_ARCHIVED',
          error: 'This branch has been archived by your company. Ask the owner to restore it. Nothing in it has been deleted.',
        });
      }
    }
  } catch (err) {
    // Same transient category as a non-schema query error above — fail closed.
    console.error('[auth] team lookup threw, refusing the request:', err.message);
    return res.status(503).json({ success: false, error: 'Could not verify this session. Try again shortly.' });
  }

  if (memberships.length) {
    const requested = String(req.headers['x-workspace-id'] || '').trim();
    // Falls back to the OLDEST active membership rather than erroring. A
    // missing header is the normal case for any client that predates the
    // switcher, and a header naming a workspace they have left is the normal
    // case for a browser holding a stale selection — neither is worth a 400,
    // and both have an obviously correct answer.
    const chosen = (requested && memberships.find((m) => m.team_id === requested)) || memberships[0];
    teamId = chosen.team_id;
    role = chosen.role;
    branchPermissions = chosen.branch_permissions || null;
  }

  // SECTION 3 — session revocation. Checked BEFORE next() so a session
  // ended from another tab/device (DELETE /auth/sessions/:id) stops working
  // on its very next request, the same "a valid signature is not a live
  // session" guarantee token_version already gives every token this user
  // has ever held — this one just scopes to a single token instead of all
  // of them.
  const tokenHash = hashToken(token);
  try {
    const { data: session, error: sessionError } = await supabaseAdmin
      .from('re_sessions')
      .select('revoked_at')
      .eq('token_hash', tokenHash)
      .maybeSingle();

    if (sessionError) {
      // 42703/42P01 = migration 047 not yet applied — same fail-open shape
      // as the token_version/team_members checks above for exactly the
      // same reason: a database mid-deploy must not lock every user out.
      if (sessionError.code !== '42703' && sessionError.code !== '42P01') {
        console.error('[auth] session lookup failed, refusing the request:', sessionError.message);
        return res.status(503).json({ success: false, error: 'Could not verify this session. Try again shortly.' });
      }
    } else if (session?.revoked_at) {
      return res.status(401).json({ success: false, error: 'This session has been ended. Please sign in again.' });
    } else {
      // Fire-and-forget: never blocks the request, never fails it — a
      // dropped write here costs one stale last_used_at, not a 500 on
      // every single API call. device_info is only ever set on the INSERT
      // branch (a device does not change mid-session); ip_address and
      // last_used_at are refreshed every time regardless.
      const orgIdForSession = teamId || userId;
      const sessionRow = {
        token_hash: tokenHash,
        user_id: userId,
        organization_id: orgIdForSession,
        device_info: impersonation ? IMPERSONATED_DEVICE : parseDeviceInfo(req.headers['user-agent']),
        ip_address: callerIp(req),
        last_used_at: new Date().toISOString(),
        // Audit C1-M13: the owner's Sessions list shows this one as the administrator's.
        ...(impersonation ? { impersonated_by: IMPERSONATION_MARK } : {}),
      };
      recordSession(sessionRow);
    }
  } catch (err) {
    console.error('[auth] session check threw, refusing the request:', err.message);
    return res.status(503).json({ success: false, error: 'Could not verify this session. Try again shortly.' });
  }

  if (impersonation) impersonation = { ...impersonation, owner_user_id: userId, owner_email: storedEmail || decoded.email || null };

  req.user = {
    id: userId,
    email: storedEmail || decoded.email || null,
    team_id: teamId,
    role,
    // The owner's toggles for a branch_manager in THIS workspace (migrations/
    // 097); read only by permissions.canAccess, and only for that role.
    branch_permissions: branchPermissions,
    // Every workspace this person can switch into, resolved once here so
    // /auth/me can render the switcher without a second membership read.
    memberships,
    // Read by orgContext, which is what actually blocks the API for an
    // unverified address. Set here so there is one users lookup, not two.
    email_verified_at: emailVerifiedAt,
    totp_enabled: totpEnabled,
    // 'approved' | 'pending' | 'rejected' | 'invited' — read by middleware/signupGate.js and /auth/me.
    signup_status: signupStatus,
  };
  // SECTION 3 — so a route can identify (and revoke) THIS request's own
  // session without the client ever having to know or send its id — see
  // GET /auth/me's current_session_id and the sign-out flow that uses it.
  req.tokenHash = tokenHash;
  // Audit C1-M13: set only for an administrator's impersonation token. The rest of the
  // request runs inside requestContext, so every audit entry written below it — by a
  // route or by a service — names the administrator (auditService.write).
  req.impersonation = impersonation;

  if (impersonation) return requestContext.run({ impersonation }, () => next());
  next();
}

// Fire-and-forget: never blocks the request, never fails it. The marked column
// (impersonated_by, migrations/130) is dropped and the row written without it on a
// database that does not have it yet.
function recordSession(row) {
  const upsert = (fields) => supabaseAdmin
    .from('re_sessions')
    .upsert(fields, { onConflict: 'token_hash', ignoreDuplicates: false });
  Promise.resolve(upsert(row))
    .then((result) => {
      const error = result && result.error;
      if (error && row.impersonated_by && ['42703', 'PGRST204'].includes(error.code)) {
        const { impersonated_by: _dropped, ...rest } = row;
        return upsert(rest);
      }
      if (error) console.warn('[auth] could not record session activity:', error.message);
      return null;
    })
    .catch((err) => console.warn('[auth] could not record session activity:', err.message));
}

// Audit C1-M13: what an administrator's impersonation session may never do — the
// owner's password, email, 2FA, sign-in methods, sessions and ownership. Answers 403
// and returns true when it refused; the route returns at once.
function refuseWhileImpersonating(req, res, what) {
  if (!req.impersonation) return false;
  res.status(403).json({
    success: false,
    code: 'IMPERSONATION_FORBIDDEN',
    error: `An administrator session cannot ${what}. Only the account owner can, signed in as themselves.`,
  });
  return true;
}

module.exports = { authenticate, refuseWhileImpersonating, IMPERSONATED_DEVICE };
