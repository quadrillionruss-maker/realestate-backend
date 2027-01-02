// routes/auth.js — the login flow. Mounted at /api/auth, OUTSIDE the
// `authenticate` middleware, because these are the endpoints you call when you
// do not yet have a token.
//
// It replaces the previous front door, which asked a property developer to
// paste a JWT minted from a terminal by someone else. `npm run token` still
// exists and still works — it is a debugging tool now rather than the only way
// in, exactly as CLAUDE.md said it would become "once a login service exists."
//
// The token this issues is the same HS256 token the rest of the API already
// accepts. src/middleware/auth.js did not change.

const express = require('express');
const rateLimit = require('express-rate-limit');
const packageJson = require('../../package.json');
const { buildNumber } = require('../utils/buildInfo');
const env = require('../config/env');
const { authenticate, refuseWhileImpersonating } = require('../middleware/auth');
const { supabaseAdmin } = require('../middleware/orgContext');
const auth = require('../services/authService');
const invites = require('../services/inviteService');
const { uploadUserAvatar, removeReplacedPublicAssets } = require('../services/documentStorage');
const { ROLE_LABELS, actionsFor, normalizeRole } = require('../services/permissions');
const { workspaceRequiresTwoFactor } = require('../middleware/twoFactor');
const { signupStateFor, refreshSignup } = require('../middleware/signupGate');
const signups = require('../services/signupService');
const entitlements = require('../services/entitlements');
const {
  getGroupsOwnedBy, getBranchesGrantedTo,
  findGrantByToken, describeGrant, assertGrantForRegistration, acceptGrant,
} = require('../services/groupService');
const { auditSystem } = require('../services/auditService');

const router = express.Router();

// AUDIT FIX (C4) — every consequential action in this file (email change,
// password change, 2FA enable/disable, backup code use, avatar update) used
// to leave no audit trail at all: routes/auth.js never called audit() or
// auditSystem() anywhere. auditSystem() rather than the more common
// audit(req, ...) helper, because that one reads req.orgId, which nothing
// upstream of this router ever sets (this router runs BEFORE
// orgContext.js — CLAUDE.md's own "Request pipeline" section) — and because
// a security event on this ACCOUNT belongs in every workspace it's an
// active member of, not just whichever one happens to be selected in the
// browser right now (see authService.activeOrgIdsFor's own header).
async function auditAccountAction(user, { action, summary, metadata = {} }) {
  for (const orgId of await auth.activeOrgIdsFor(user.id)) {
    auditSystem({
      orgId,
      actorKind: 'user',
      actorEmail: user.email,
      action,
      entityType: 'users',
      entityId: user.id,
      summary,
      metadata,
    });
  }
}

// Credential endpoints get their own budget. The global limiter (600 per 15
// minutes) is generous enough to be useless against password guessing.
const credentialLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  // Successful logins should not count towards a lockout: a busy office behind
  // one NAT would otherwise lock itself out by working normally.
  skipSuccessfulRequests: true,
  message: { success: false, error: 'Too many attempts. Wait fifteen minutes and try again.' },
});

// An avatar is a handful of uploads a year, not traffic — same ceiling as the
// team logo upload (routes/settings.js), just keyed by the caller's own id.
const avatarLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.user?.id || req.ip,
  message: { error: 'Too many uploads. Wait a few minutes and try again.' },
});

// SECTION 3 — resolves req.tokenHash (set by middleware/auth.js) to the
// re_sessions row it belongs to. null is a normal answer, not an error: the
// lazy upsert that creates the row is fire-and-forget, so the very first
// request on a brand new token can reach here before its own row exists.
async function currentSessionId(tokenHash) {
  if (!tokenHash) return null;
  const { data } = await supabaseAdmin
    .from('re_sessions')
    .select('id')
    .eq('token_hash', tokenHash)
    .maybeSingle();
  return data?.id || null;
}

// What the sign-in screen needs to know before anyone types anything: whether
// to draw a Google button, whether to offer a sign-up tab, and the
// version/build shown in the drawing-ref corner of the gate panel.
router.get('/config', (_req, res) => {
  res.json({
    google_client_id: env.auth.googleClientId || null,
    allow_registration: env.auth.allowRegistration,
    min_password_length: auth.MIN_PASSWORD_LENGTH,
    app_version: packageJson.version,
    // Read lazily, once, at the first request (utils/buildInfo.js): never a child process at import.
    build_number: buildNumber(),
  });
});

// Using a branch access link, with the branch's own audit entry.
async function acceptGrantAndRecord(token, user) {
  const result = await acceptGrant({ token, userId: user.id });
  if (!result.already_member) {
    await auditSystem({
      orgId: result.branch_id,
      actorKind: 'user',
      actorEmail: user.email,
      action: 'group.access_accepted',
      entityType: 're_branch_access_grants',
      summary: `${user.email} opened their link and can now read this branch's figures`,
    });
  }
  return result;
}

// Before anything is created: an invitation link that is wrong, expired, used or meant
// for another address is refused here. An invited address registering WITHOUT the link is
// not refused (audit C2-L7): the account is made and joins nothing until the link is used.
// The same page serves a team invitation and a branch access link (groupService).
// Shared by POST /register and the account-creating branch of POST /google, so
// signing up with Google is held to the same rule (audit C1-H4).
async function checkRegistrationLink(email, inviteToken) {
  const token = inviteToken ? String(inviteToken) : null;
  const accessLink = token && !(await invites.findByToken(token)) ? await findGrantByToken(token) : null;
  if (accessLink) await assertGrantForRegistration(accessLink, email);
  const invitation = await invites.invitationForRegistration({ email, token: accessLink ? null : token });
  return { token, accessLink, invitation };
}

// An account created from an invitation link joins that workspace, and only that one, in
// the same request. An email address alone never gives a seat. The account is kept if
// joining fails (the link can be opened again once signed in).
async function joinFromRegistrationLink(user, { token, accessLink, invitation }) {
  const joinedWorkspaces = [];
  let inviteError = null;
  if (invitation) {
    try {
      const joined = await invites.acceptInvite({ token, userId: user.id });
      joinedWorkspaces.push({ team_id: joined.team_id, role: joined.role });
      await auditSystem({
        orgId: joined.team_id,
        actorKind: 'user',
        actorEmail: user.email,
        action: 'team.invite_accepted',
        entityType: 'team_members',
        summary: `${user.email} accepted their invite and joined as ${ROLE_LABELS[joined.role] || joined.role}`,
        metadata: { role: joined.role },
      });
    } catch (err) {
      console.warn('[invite] account created but the invitation could not be accepted:', err.message);
      inviteError = err.message;
    }
  }

  let grantedBranch = null;
  if (accessLink) {
    try {
      grantedBranch = (await acceptGrantAndRecord(token, user)).branch_name;
    } catch (err) {
      console.warn('[invite] account created but the access link could not be used:', err.message);
      inviteError = err.message;
    }
  }
  return {
    joined_workspaces: joinedWorkspaces,
    ...(grantedBranch ? { granted_branch: grantedBranch } : {}),
    ...(inviteError ? { invite_error: inviteError } : {}),
  };
}

// Sign-up approval (migrations/134). An account made WITH an invitation or branch access link
// is 'invited' — it joins someone's approved workspace, is never in the queue and never gated.
// Anyone else is 'pending'. A blocked address (a rejected sign-up) is refused with the same
// sentence as closed sign-up, so a stranger cannot learn that an address was rejected; the
// block does not stand in the way of an invitation. The throttle counts accounts actually
// made (credentialLimiter skips successful requests, so it never limited sign-ups).
const CLOSED_MESSAGE = 'Sign-up is closed. Ask your administrator for an invite.';
const invitedBy = (link) => Boolean(link && (link.invitation || link.accessLink));

async function admitNewAccount(email, link, ip) {
  if (invitedBy(link)) return { signupStatus: 'invited', signupIp: ip };
  if (await signups.isBlocked(email)) throw Object.assign(new Error(CLOSED_MESSAGE), { statusCode: 403 });
  signups.assertCanSignUp(ip);
  return { signupStatus: 'pending', signupIp: ip };
}

// After the account exists: count it, and put an applicant in the queue (the operator's
// notice is not awaited — it must not slow the sign-up down, and it never throws).
// `admittedAs` is what admitNewAccount decided: before 134 the stored status always reads
// 'approved', and an invited account must still not count.
async function afterNewAccount(user, signupStatus, ip, method, admittedAs = signupStatus) {
  // An account made from an invitation or access link was never throttled, so it is not counted.
  if (admittedAs !== 'invited') signups.signupThrottle.record(ip);
  if (signupStatus !== 'pending') return;
  const recorded = await signups.recordApplication({ user, ip, method });
  if (recorded && recorded.notice) recorded.notice.catch(() => {});
}

router.post('/register', credentialLimiter, async (req, res, next) => {
  try {
    const { email, password, full_name, company_name, accepted_terms: acceptedTerms, invite_token: inviteToken } = req.body || {};
    const link = await checkRegistrationLink(auth.normalizeEmail(email), inviteToken);
    const admitted = await admitNewAccount(auth.normalizeEmail(email), link, req.ip);
    const result = await auth.register({ email, password, full_name, company_name, acceptedTerms, ...admitted });
    await afterNewAccount({ ...result.user, company_name: result.user.company_name || company_name || null }, result.signup_status, req.ip, 'password', admitted.signupStatus);

    // A brand new account is a solo workspace (organization_id = user id), so
    // its settings row can be seeded now and the Settings screen is never empty.
    await supabaseAdmin
      .from('re_org_settings')
      .upsert({ organization_id: result.user.id, company_name: company_name || null },
              { onConflict: 'organization_id' });

    const joined = await joinFromRegistrationLink(result.user, link);

    // No confirmation email — see authService.register. The account is
    // immediately usable; the browser signs in with the token below.
    res.status(201).json({ ...result, ...joined });
  } catch (e) { next(e); }
});

router.post('/login', credentialLimiter, async (req, res, next) => {
  try {
    const { email, password } = req.body || {};
    res.json(await auth.login({ email, password }));
  } catch (e) { next(e); }
});

// SECTION 2 — second step of login when POST /login above answered
// requires_2fa: true. Shares credentialLimiter's budget with /login and
// /register — a code guess is exactly the same class of attempt a password
// guess is.
router.post('/login/2fa', credentialLimiter, async (req, res, next) => {
  try {
    const { partial_token: partialToken, code } = req.body || {};
    if (!partialToken || !code) {
      return res.status(400).json({ error: 'partial_token and code are required.' });
    }
    const result = await auth.loginWithTotp({ partialToken, code });
    if (result.used_backup_code) {
      // AUDIT FIX (C4) — a backup code is single-use and burned the moment
      // it's used (authService.loginWithTotp's own comment); the account
      // owner should be able to see in the audit trail that one was spent
      // and, from the remaining count shown in Settings, when they're
      // running low.
      await auditAccountAction(result.user, {
        action: 'user.backup_code_used',
        summary: `${result.user.email} signed in using a 2FA backup code.`,
      });
    }
    res.json(result);
  } catch (e) { next(e); }
});

// ── SECTION 2 — 2FA management ──────────────────────────────────────────────
// Audit C1-L15: open to every staff role (it used to be the owner's only). It is an
// account property, not an action on a workspace's data, so it is not a permissions.js
// entry. An owner can REQUIRE it for their workspace (PUT /settings/security,
// middleware/twoFactor.js).

// The workspaces this person is in that require 2FA (their own solo workspace included).
// Turning 2FA off while one of them requires it would only lock them out of it.
async function workspacesRequiringTwoFactor(user) {
  const ids = [...new Set([user.id, ...(user.memberships || []).map((m) => m.team_id)].filter(Boolean))];
  const required = [];
  for (const id of ids) {
    if (await workspaceRequiresTwoFactor(id)) required.push(id);
  }
  return required;
}

router.post('/2fa/setup', authenticate, credentialLimiter, async (req, res, next) => {
  try {
    if (refuseWhileImpersonating(req, res, 'change two-factor sign-in')) return;
    // The current password (audit C1-M1); refused while 2FA is already on.
    const result = await auth.setupTotp(req.user.id, req.user.email, { currentPassword: req.body?.current_password });
    res.json(result);
  } catch (e) { next(e); }
});

router.post('/2fa/verify', authenticate, credentialLimiter, async (req, res, next) => {
  try {
    if (refuseWhileImpersonating(req, res, 'change two-factor sign-in')) return;
    const result = await auth.verifyTotpSetup(req.user.id, req.body?.code);
    await auditAccountAction(req.user, {
      action: 'user.2fa_enabled',
      summary: `${req.user.email} enabled two-factor authentication.`,
    });
    res.json(result);
  } catch (e) { next(e); }
});

router.post('/2fa/disable', authenticate, credentialLimiter, async (req, res, next) => {
  try {
    if (refuseWhileImpersonating(req, res, 'change two-factor sign-in')) return;
    if ((await workspacesRequiringTwoFactor(req.user)).length) {
      return res.status(409).json({
        error: 'A workspace you belong to requires two-factor sign-in, so it cannot be turned off. '
          + 'If you are its owner, stop requiring it first (Settings → Team → Security).',
        code: 'TWO_FACTOR_REQUIRED_BY_WORKSPACE',
      });
    }
    await auth.disableTotp(req.user.id, {
      currentPassword: req.body?.current_password,
      code: req.body?.code,
    });
    await auditAccountAction(req.user, {
      action: 'user.2fa_disabled',
      summary: `${req.user.email} disabled two-factor authentication.`,
    });
    res.status(204).end();
  } catch (e) { next(e); }
});

// Google Identity Services runs in the browser and hands it an ID token; the
// browser posts that here. The token is verified against Google's published
// keys server-side — see authService.verifyGoogleIdToken.
//
// Audit C1-H4: held to the password sign-in's rules — the lockout, 2FA (answers
// requires_2fa + partial_token, finished at POST /login/2fa), Terms acceptance
// for a new account (400 TERMS_REQUIRED until `accepted_terms: true` is sent),
// the invitation rule for a new account, and never a link to an existing
// account by email (409 GOOGLE_LINK_REQUIRED). `invite_token` is read only when
// an account is created; an existing account accepts its link after sign-in.
router.post('/google', credentialLimiter, async (req, res, next) => {
  try {
    const credential = req.body?.credential || req.body?.id_token;
    let link = null;
    let admitted = null;
    const result = await auth.loginWithGoogle(credential, {
      acceptedTerms: req.body?.accepted_terms,
      beforeCreate: async (email) => {
        link = await checkRegistrationLink(email, req.body?.invite_token);
        admitted = await admitNewAccount(email, link, req.ip);
        return admitted;
      },
    });
    if (result.requires_2fa) {
      return res.json({ requires_2fa: true, partial_token: result.partial_token });
    }
    let joined = {};
    if (result.created) {
      await supabaseAdmin
        .from('re_org_settings')
        .upsert({ organization_id: result.user.id }, { onConflict: 'organization_id' });
      if (link) joined = await joinFromRegistrationLink(result.user, link);
      await afterNewAccount(result.user, result.signup_status, req.ip, 'google', admitted && admitted.signupStatus);
    }
    res.json({
      token: result.token, user: result.user, created: Boolean(result.created),
      ...(result.created ? { signup_status: result.signup_status } : {}),
      ...joined,
    });
  } catch (e) { next(e); }
});

// Linking Google to the signed-in account: the current password and, with 2FA
// on, a current code — see authService.linkGoogle. Same budget as a sign-in.
router.post('/me/google', authenticate, credentialLimiter, async (req, res, next) => {
  try {
    if (refuseWhileImpersonating(req, res, 'link a Google account for sign-in')) return;
    const result = await auth.linkGoogle(req.user.id, {
      idToken: req.body?.credential,
      currentPassword: req.body?.current_password,
      code: req.body?.code,
    });
    if (!result.already_linked) {
      await auditAccountAction(req.user, {
        action: 'user.google_linked',
        summary: `${req.user.email} linked a Google account for sign-in.`,
      });
    }
    res.json(result);
  } catch (e) { next(e); }
});

router.delete('/me/google', authenticate, credentialLimiter, async (req, res, next) => {
  try {
    if (refuseWhileImpersonating(req, res, 'unlink a Google account')) return;
    const result = await auth.unlinkGoogle(req.user.id, { currentPassword: req.body?.current_password });
    if (result.unlinked) {
      await auditAccountAction(req.user, {
        action: 'user.google_unlinked',
        summary: `${req.user.email} unlinked their Google account.`,
      });
    }
    res.json(result);
  } catch (e) { next(e); }
});

// Disabled for now: this deployment's Resend account can only deliver to its
// own owner, so a self-service reset email would never reach an actual buyer
// or developer. No token is generated and nothing is emailed — the frontend
// shows this same message without ever calling the endpoint, but it answers
// identically if called directly, so there is no working path around it
// either. authService.requestPasswordReset/resetPassword are left intact
// (unused for now) to make turning this back on later a small change rather
// than a rebuild, once Resend is on a paid plan.
router.post('/forgot-password', credentialLimiter, (_req, res) => {
  res.json({ message: 'Please contact support to reset your password.' });
});

router.post('/reset-password', credentialLimiter, async (req, res, next) => {
  try {
    const { token, password } = req.body || {};
    res.json(await auth.resetPassword({ token, password }));
  } catch (e) { next(e); }
});

// ── Invites ──────────────────────────────────────────────────────────────
// Preview is unauthenticated on purpose: somebody who clicks a link while
// signed out needs to see "Adron Homes invited you as a Sales Executive"
// BEFORE being asked to sign in or register — that is the one sentence that
// makes the next step make sense.
router.get('/invite/:token', credentialLimiter, async (req, res, next) => {
  try {
    const row = await invites.findByToken(req.params.token);
    const grant = row ? null : await findGrantByToken(req.params.token);
    res.json(grant ? await describeGrant(grant) : invites.describeInvite(row));
  } catch (e) { next(e); }
});

// ── Authenticated ──────────────────────────────────────────────────────────
// `authenticate` is applied per-route rather than to the router, because
// everything above must remain reachable without a token.

router.get('/me', authenticate, async (req, res, next) => {
  try {
    const { data, error } = await supabaseAdmin
      .from('users')
      .select('id, email, full_name, company_name, avatar_url, created_at, last_login_at, email_verified_at, totp_enabled, google_sub')
      .eq('id', req.user.id)
      .maybeSingle();
    if (error) throw error;
    if (!data) return res.status(404).json({ error: 'User not found' });
    // Whether Google is linked, never the Google identity itself.
    const googleLinked = Boolean(data.google_sub);
    delete data.google_sub;

    const role = normalizeRole(req.user.role);

    // Every workspace this person can switch into — the sidebar switcher's
    // whole data source, so it needs no call of its own. req.user.memberships
    // (set by middleware/auth.js) is empty for a solo account, in which case
    // there is nothing to switch between and the UI simply does not draw one.
    let workspaces = [];
    if (req.user.memberships?.length) {
      const teamIds = req.user.memberships.map((m) => m.team_id);
      const { data: teams } = await supabaseAdmin
        .from('teams').select('id, name').in('id', teamIds);
      const nameById = new Map((teams || []).map((t) => [t.id, t.name]));

      workspaces = req.user.memberships.map((m) => ({
        team_id: m.team_id,
        name: nameById.get(m.team_id) || 'Workspace',
        role: m.role,
        role_label: ROLE_LABELS[m.role] || m.role,
        is_current: m.team_id === req.user.team_id,
      }));
    }

    // The sidebar's group link needs to know only whether one exists, not
    // its contents — GET /group/dashboard is the real read. Fetched here so
    // it costs no extra round trip, same reasoning as `workspaces` above.
    const groups = await getGroupsOwnedBy(req.user.id);
    // Someone who owns no group of their own but has been explicitly granted
    // one or more branches (groupService.grantBranchAccess) needs the same
    // sidebar link shown for a different reason — is_branch_viewer, not
    // is_group_owner. Skipped entirely when the caller already owns a group,
    // since ownership is strictly the wider access (see getDashboard).
    const grantedBranches = groups.length ? [] : await getBranchesGrantedTo(req.user.id);

    await refreshSignup(req.user);
    res.json({
      ...data,
      // The org scope the token resolves to, so the UI can label a team
      // workspace differently from a solo one without a second call.
      organization_id: req.user.team_id || req.user.id,
      is_team: Boolean(req.user.team_id),
      role,
      role_label: ROLE_LABELS[role] || role,
      // What THIS role may do, resolved once here so the browser draws the
      // same model the server enforces rather than a second copy of the
      // rules maintained by hand in screens.js.
      // For a branch_manager this includes the owner's toggles for this
      // branch (migrations/097); for every other role they are ignored.
      permissions: actionsFor(role, req.user.branch_permissions),
      workspaces,
      is_group_owner: groups.length > 0,
      is_branch_viewer: grantedBranches.length > 0,
      groups,
      // Informational only — nothing in the app gates on this any more.
      email_verified: Boolean(req.user.email_verified_at),
      // A password-less account signed up with Google and has nothing to
      // "change"; the Settings screen shows "Set a password" instead.
      has_password: Boolean((await auth.findUserByEmail(data.email))?.password_hash),
      google_linked: googleLinked,
      // SECTION 1 — the PUBLIC half of the VAPID pair, safe to hand to the
      // browser (it's what PushManager.subscribe() signs against). Absent
      // → the frontend never shows the permission banner at all, the same
      // "missing key, feature quietly unavailable" shape every other
      // optional provider in this product already degrades by.
      vapid_public_key: env.vapid.publicKey || null,
      // SECTION 3 — lets the Sessions screen mark one row "This device"
      // without the client ever having to compute or send a token hash
      // itself. null only if migration 047 has not run yet or the lazy
      // upsert in middleware/auth.js has not landed this specific request's
      // row yet (a race that resolves itself on the very next request).
      current_session_id: await currentSessionId(req.tokenHash),
      // The workspace's plan, status and which features are on — so the browser can draw a
      // lock without a call of its own. Presentation only: every gate re-checks on the server
      // (services/entitlements.js). Null if it could not be read; the app then shows no locks.
      plan: await entitlements.summaryForMe(req.user.team_id || req.user.id),
      // Audit C1-L15: whether the CURRENT workspace requires two-factor sign-in, and so
      // whether this person is locked out of it until they switch theirs on (every
      // /api/re request answers 403 TWO_FACTOR_REQUIRED meanwhile).
      require_2fa: await workspaceRequiresTwoFactor(req.user.team_id || req.user.id).catch(() => false),
      two_factor_required: !data.totp_enabled
        && await workspaceRequiresTwoFactor(req.user.team_id || req.user.id).catch(() => false),
      // Sign-up approval (migrations/134): signup_pending / signup_rejected are true only while
      // the CURRENT workspace is this person's own and still waiting (or refused) — the app then
      // shows the waiting screen instead of the workspace (every /api/re request is a 403).
      ...signupStateFor(req.user),
      // Audit C1-M13: drives the banner. Never true for the owner's own session.
      impersonation: req.impersonation
        ? { active: true, expires_at: req.impersonation.expires_at, owner_email: req.impersonation.owner_email }
        : { active: false },
    });
  } catch (e) { next(e); }
});

// Accepting an invite requires an account — a not-yet-registered invitee is
// routed to register first (frontend), and registering WITH the link joins in the
// same request (see POST /register above). This route covers the rest: somebody
// who already has an account, signed in, clicking the link. The signed-in account's
// own address must be the one the invitation was sent to (audit C1-L14) — the link
// alone is not a credential any account can spend; see inviteService.acceptInvite.
router.post('/invite/accept', authenticate, async (req, res, next) => {
  try {
    if (refuseWhileImpersonating(req, res, 'accept an invitation')) return;
    const token = req.body?.token;
    const grant = (await invites.findByToken(token)) ? null : await findGrantByToken(token);
    if (grant) {
      const used = await acceptGrantAndRecord(token, req.user);
      // A branch access link is an invitation too (migrations/134): an applicant still waiting
      // who uses one leaves the sign-up queue, or the branch they were given would stay shut.
      if (req.user.signup_status === 'pending') await signups.markInvited(req.user.id);
      return res.json(used);
    }

    const result = await invites.acceptInvite({
      token: req.body?.token,
      userId: req.user.id,
    });

    // AUDIT FIX (C5) — routes/settings.js's POST /team/invite already logs
    // 'team.invited' the moment an invite is sent; nothing logged the other
    // half of that story — someone actually joining. Written straight into
    // the invited team's own audit log (auditSystem, not audit(req, ...) —
    // this router has no req.orgId to read, see auditAccountAction's own
    // header above), and skipped on an idempotent re-click of the same
    // link (already_member: true) — that click did not just add a new
    // member to log.
    // Staff are never pending: an applicant still waiting who joins a workspace by invitation
    // leaves the sign-up queue (migrations/134). A no-op for anyone else; never throws.
    if (req.user.signup_status === 'pending') await signups.markInvited(req.user.id);

    if (!result.already_member) {
      await auditSystem({
        orgId: result.team_id,
        actorKind: 'user',
        actorEmail: req.user.email,
        action: 'team.invite_accepted',
        entityType: 'team_members',
        summary: `${req.user.email} accepted their invite and joined as ${ROLE_LABELS[result.role] || result.role}`,
        metadata: { role: result.role },
      });
    }

    res.json(result);
  } catch (e) { next(e); }
});

router.patch('/me', authenticate, async (req, res, next) => {
  try {
    const { full_name, company_name, email, password, current_password } = req.body || {};
    // Audit C1-M13: the owner's sign-in email and password are theirs alone. A name or
    // company name may still be corrected (attributed to the administrator).
    if ((email !== undefined || password !== undefined) && refuseWhileImpersonating(req, res, 'change the sign-in email or password')) return;
    const updates = {};
    if (full_name !== undefined) updates.full_name = full_name || null;
    if (company_name !== undefined) updates.company_name = company_name || null;

    // Audit C1-L14: keyed on the signed-in account's id, and compared with the address
    // stored NOW. The token's email claim is the address it was minted under; after an
    // email change in another session it names an address this account no longer has
    // (or, later, another account's), so it is never used to find the account.
    const account = (email !== undefined || password !== undefined) ? await auth.findUserById(req.user.id) : null;
    if ((email !== undefined || password !== undefined) && !account) return res.status(404).json({ error: 'User not found' });
    const currentEmail = account ? account.email : req.user.email;

    const wantsEmailChange = email !== undefined && auth.normalizeEmail(email) !== currentEmail;
    const wantsPasswordChange = password !== undefined;

    // Changing the address you sign in with, or the password itself, requires
    // proving you know the current password first — a borrowed laptop with an
    // open session cannot silently hand the account to a different email or
    // lock the owner out. Checked once, shared by both: an account with no
    // password yet (Google sign-up) is setting one, not changing one, and has
    // nothing to prove either way.
    const existing = account;
    if (wantsEmailChange || wantsPasswordChange) {
      if (existing?.password_hash) {
        if (!current_password) {
          return res.status(400).json({ error: 'Enter your current password to continue.' });
        }
        if (!(await auth.verifyPassword(current_password, existing.password_hash))) {
          return res.status(401).json({ error: 'Current password is incorrect.' });
        }
      }
    }

    if (wantsEmailChange) {
      const normalized = auth.normalizeEmail(email);
      auth.assertValidEmail(normalized);
      const dupe = await auth.findUserByEmail(normalized);
      if (dupe && dupe.id !== req.user.id) {
        return res.status(409).json({ error: 'An account with that email already exists.' });
      }
      updates.email = normalized;
    }

    if (wantsPasswordChange) {
      if (String(password).length < auth.MIN_PASSWORD_LENGTH) {
        return res.status(400).json({ error: `Password must be at least ${auth.MIN_PASSWORD_LENGTH} characters.` });
      }
      updates.password_hash = await auth.hashPassword(password);
    }

    if (!Object.keys(updates).length) {
      return res.status(400).json({ error: 'No updatable fields provided' });
    }

    const { data, error } = await supabaseAdmin
      .from('users')
      .update(updates)
      .eq('id', req.user.id)
      .select('id, email, full_name, company_name, avatar_url')
      .maybeSingle();
    // 23505 = the email uniqueness check above raced with another request
    // changing to the same address between the check and this write.
    if (error?.code === '23505') {
      return res.status(409).json({ error: 'An account with that email already exists.' });
    }
    if (error) throw error;
    if (!data) return res.status(404).json({ error: 'User not found' });

    // AUDIT FIX (C4) — logged separately (both can change in one request):
    // an account takeover attempt looks exactly like a legitimate change of
    // either right up until someone checks the trail for it.
    if (wantsEmailChange) {
      await auditAccountAction(req.user, {
        action: 'user.email_changed',
        summary: `Sign-in email changed from ${currentEmail} to ${data.email}.`,
        metadata: { previous_email: currentEmail, new_email: data.email },
      });
    }
    if (wantsPasswordChange) {
      await auditAccountAction(req.user, {
        action: 'user.password_changed',
        summary: `${data.email} changed their password.`,
      });
    }

    // Changing the sign-in email or password ends every other session.
    // Somebody who changes either because they think a device is compromised
    // expects exactly that, and without it the old token keeps working for
    // the rest of its 30 days.
    //
    // A fresh token is returned so the caller stays signed in — they are the
    // one who asked for this. The browser swaps it in silently.
    if (updates.password_hash || updates.email) {
      const version = await auth.bumpTokenVersion(req.user.id);
      return res.json({
        ...data,
        token: auth.issueToken({ ...data, token_version: version ?? 0 }),
        sessions_ended: true,
      });
    }

    res.json(data);
  } catch (e) { next(e); }
});

// Base64 in a JSON body rather than multipart, same tradeoff as a team logo
// (routes/settings.js POST /logo) and unit media: no upload middleware, no
// new dependency, for an image someone changes a handful of times a year.
// AUDIT FIX (S5) — checked here, at the route boundary, in addition to
// documentStorage.uploadUserAvatar's own LOGO_TYPES/magic-byte check below:
// an explicit allow-list rejects an SVG (or anything else) with a clear 400
// before a base64 payload is even decoded, rather than relying solely on the
// storage layer to catch it.
const ALLOWED_AVATAR_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);

router.post('/me/avatar', authenticate, avatarLimiter, async (req, res, next) => {
  try {
    const { content, content_type } = req.body || {};
    if (!content || !content_type) {
      return res.status(400).json({ error: 'content (base64) and content_type are required' });
    }
    if (!ALLOWED_AVATAR_TYPES.has(content_type)) {
      return res.status(400).json({ error: 'Unsupported image type. Use JPEG, PNG or WebP.' });
    }

    const base64 = String(content).replace(/^data:[^;]+;base64,/, '');
    const buffer = Buffer.from(base64, 'base64');
    if (!buffer.length) return res.status(400).json({ error: 'content is not valid base64' });

    const stored = await uploadUserAvatar(req.user.id, buffer, content_type);

    const { data, error } = await supabaseAdmin
      .from('users')
      .update({ avatar_url: stored.url })
      .eq('id', req.user.id)
      .select('avatar_url')
      .single();
    if (error) throw error;

    // Audit C2-L3: the photo this one replaced is deleted, not left at its public
    // address. Best effort, after the save; never fails the upload.
    await removeReplacedPublicAssets(`avatars/${req.user.id}`, stored.path, [data.avatar_url]);

    await auditAccountAction(req.user, {
      action: 'user.avatar_updated',
      summary: `${req.user.email} updated their profile photo.`,
    });

    res.json({ avatar_url: data.avatar_url });
  } catch (e) { next(e); }
});

// "Sign out" in the browser only ever cleared localStorage — the token
// itself kept working for the rest of its 30 days if it had been copied
// anywhere else (a stolen laptop, a shared machine, a support ticket pasting
// a header). This is the lightweight "end my other sessions" the product
// otherwise only offered via a full password change. Bumping token_version
// ends every session including this one, so a fresh token is returned in the
// same response — the caller asked to sign out of everywhere ELSE, not to be
// immediately logged out of the request they just made.
router.post('/logout', authenticate, async (req, res, next) => {
  try {
    // It would end the owner's own sessions and hand back an ordinary 30-day token.
    if (refuseWhileImpersonating(req, res, 'sign the owner out of their devices')) return;
    const version = await auth.bumpTokenVersion(req.user.id);
    res.json({
      token: auth.issueToken({ id: req.user.id, email: req.user.email, token_version: version ?? 0 }),
      sessions_ended: true,
    });
  } catch (e) { next(e); }
});

// ── SECTION 3 — session visibility and management ───────────────────────────
// A session is created lazily by middleware/auth.js the first time a token
// is actually used, so this list is "every device that has made at least
// one request since 047 shipped", not "every token ever issued" — a token
// nobody has used yet has no row to show.
router.get('/sessions', authenticate, async (req, res, next) => {
  try {
    const [{ data, error }, currentId] = await Promise.all([
      supabaseAdmin
        .from('re_sessions')
        .select('id, device_info, ip_address, created_at, last_used_at')
        .eq('user_id', req.user.id)
        .is('revoked_at', null)
        .order('last_used_at', { ascending: false }),
      currentSessionId(req.tokenHash),
    ]);
    if (error) throw error;

    res.json((data || []).map((s) => ({ ...s, is_current: s.id === currentId })));
  } catch (e) { next(e); }
});

// Revokes one session — the row itself has to belong to the caller (there
// is no "revoke someone else's session" here, even for an owner; that is a
// different feature, team removal, and already exists via
// bumpTokenVersion). Revoking the CURRENT session is allowed on purpose —
// that is exactly what the sign-out button calls, per its own comment in
// frontend/realestate.js.
router.delete('/sessions/:id', authenticate, async (req, res, next) => {
  try {
    // An administrator may end their own impersonation session (sign out), and no other.
    if (req.impersonation && req.params.id !== await currentSessionId(req.tokenHash)
      && refuseWhileImpersonating(req, res, 'end the owner\'s other sessions')) return;
    const { data, error } = await supabaseAdmin
      .from('re_sessions')
      .update({ revoked_at: new Date().toISOString() })
      .eq('id', req.params.id)
      .eq('user_id', req.user.id)
      .is('revoked_at', null)
      .select('id')
      .maybeSingle();
    if (error) throw error;
    if (!data) return res.status(404).json({ error: 'Session not found' });
    res.status(204).end();
  } catch (e) { next(e); }
});

// "Sign out all other devices" — every OTHER live session for this user,
// current one excluded so the click does not also sign the caller out of
// the tab they clicked it from.
router.delete('/sessions', authenticate, async (req, res, next) => {
  try {
    if (refuseWhileImpersonating(req, res, 'end the owner\'s other sessions')) return;
    const currentId = await currentSessionId(req.tokenHash);
    let query = supabaseAdmin
      .from('re_sessions')
      .update({ revoked_at: new Date().toISOString() })
      .eq('user_id', req.user.id)
      .is('revoked_at', null);
    if (currentId) query = query.neq('id', currentId);

    const { data, error } = await query.select('id');
    if (error) throw error;
    res.json({ revoked: (data || []).length });
  } catch (e) { next(e); }
});

module.exports = router;
