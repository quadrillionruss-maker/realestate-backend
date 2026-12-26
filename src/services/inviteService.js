// inviteService.js — bringing somebody into a workspace, and the rules that
// stop that from being a way in.
//
// The old flow was one upsert: type an address, get a row. It had no token, no
// expiry, and no email — an invited person had to be told out of band that
// they had been invited, then register with exactly the right address and hope.
//
// This one issues a signed-in-a-link invitation that expires in seven days,
// records the role it was issued for, and refuses to make anybody a member of
// an eleventh workspace.
//
// ── THE LINK IS THE ONLY WAY IN ─────────────────────────────────────────────
// An email address never grants a seat on its own. Sign-up verifies no address,
// so "somebody registered with that address" (or "an account with that address
// already exists") proves nothing about who owns it. Every invitation, to a new
// person or to an existing account, is a pending row that grants nothing until
// its token is presented. The link is emailed AND returned to whoever created
// it, because on this deployment the email may never arrive.
//
// ── ON THE TOKEN ───────────────────────────────────────────────────────────
// An opaque 32-byte random value. Not a JWT: a JWT would be self-validating and
// therefore impossible to revoke by deleting the row, and revoking an invite by
// withdrawing it is exactly what an owner expects "cancel invite" to mean.
//
// Stored HASHED (audit C2-L8, migrations/130): team_members.invite_token_hash holds
// its sha256, and invite_token stays null for every new invitation, so a read of the
// table — a backup, a support query — yields no usable link. Invitations made before
// this code hold the plain value (migrations/130 backfilled their hash); they keep
// working, looked up by hash or plain value, until they expire, and the daily job then
// removes the plain value (utils/invites.clearExpiredPlainTokens). Before 130 is
// applied the plain token is written as before (withHashFallback).
//
// ── THE LINK IS NOT A BEARER CREDENTIAL FOR ANY ACCOUNT ─────────────────────
// Audit C1-L14: accepting needs the link AND an account signed in with the address the
// invitation was sent to. A forwarded link, or one read over someone's shoulder, cannot
// put a different account into the workspace.

const crypto = require('crypto');
const env = require('../config/env');
const { supabaseAdmin } = require('../middleware/orgContext');
const notify = require('./notificationService');
const entitlements = require('./entitlements');
const {
  ROLE_LABELS, canInviteRole, INVITABLE_ROLES,
  MAX_WORKSPACES_PER_USER, wouldExceedWorkspaceCap, isDowngrade, memberChangeRefusal,
} = require('./permissions');
const {
  INVITE_TTL_DAYS, inviteExpiresAt, inviteIsLive, findByInviteToken, storedTokenFields, CLEARED_TOKEN_FIELDS, withHashFallback,
} = require('../utils/invites');

const badRequest = (message) => Object.assign(new Error(message), { statusCode: 400 });
const forbidden = (message) => Object.assign(new Error(message), { statusCode: 403 });

function newToken() {
  return crypto.randomBytes(32).toString('hex');
}

function inviteUrl(token) {
  return `${env.appUrl || ''}/index.html#/accept-invite?token=${token}`;
}

// How many workspaces this person is already in or already invited to.
//
// Pending invites that can still be accepted COUNT. The requirement is "reject the invite to the
// eleventh", which only means anything if an unaccepted invite occupies a
// slot — otherwise eleven invites could all be sent and the eleventh person to
// click would be the one refused, having already been told they were welcome.
//
// Matched by user_id when they have an account and by invited_email when they
// do not, because a not-yet-registered invitee has no id to count by.
async function workspaceCountFor({ userId, email }) {
  const teamIds = new Set();

  if (userId) {
    const { data, error } = await supabaseAdmin
      .from('team_members')
      .select('team_id, status, invite_expires_at, joined_at')
      .eq('user_id', userId)
      .in('status', ['active', 'invited']);
    if (error) throw error;
    for (const row of data || []) if (row.status === 'active' || inviteIsLive(row)) teamIds.add(row.team_id);
  }

  if (email) {
    const { data, error } = await supabaseAdmin
      .from('team_members')
      .select('team_id, status, invite_expires_at, joined_at')
      .eq('invited_email', email)
      .in('status', ['active', 'invited']);
    if (error) throw error;
    for (const row of data || []) if (row.status === 'active' || inviteIsLive(row)) teamIds.add(row.team_id);
  }

  return teamIds;
}

// ── Send an invite ─────────────────────────────────────────────────────────
// Returns the row plus how the email went, so the UI can say "invited, but we
// could not email them — here is the link" rather than implying delivery that
// did not happen.
async function createInvite({ orgId, inviterRole, inviterUserId, inviterEmail, email, role, teamName }) {
  if (!email) throw badRequest('email is required');

  if (!INVITABLE_ROLES.includes(role)) {
    throw badRequest(`role must be one of: ${INVITABLE_ROLES.join(', ')}`);
  }
  if (!canInviteRole(inviterRole, role)) {
    // Named specifically rather than generically: the one case a director
    // hits is trying to appoint another director, and "only the chairman can"
    // is the actual answer.
    throw forbidden(role === 'sales_director' || role === 'branch_manager'
      ? `Only the workspace owner can invite a ${ROLE_LABELS[role]}.`
      : `${ROLE_LABELS[inviterRole] || 'This role'} cannot invite a ${ROLE_LABELS[role] || role}.`);
  }

  // A Branch Manager is a plan feature (config/plans.js says which plan), and manages a
  // BRANCH — a workspace that belongs to a group (migrations/021); in a standalone workspace
  // the role would mean nothing the Head of Sales role does not already cover. The PLAN is
  // asked first, the same order PATCH /settings/team/:id uses (role, plan, then structure):
  // answering "make this a branch first" to a plan that does not include the role sends the
  // owner off to build a group for something they would still be refused.
  if (role === 'branch_manager') {
    await entitlements.assertFeature(orgId, 'branchManagers');
    await assertIsBranch(orgId);
  }

  // Self-invite at a lower role is how somebody would otherwise demote
  // themselves without another owner's say-so — canInviteRole above already
  // allows an owner to hand out any role including one beneath their own, so
  // this is a second, narrower check specifically for the self-referential
  // case. Checked before the account lookup below: this refusal has nothing
  // to do with whether the address already has an account.
  if (inviterEmail && email.toLowerCase() === inviterEmail.toLowerCase() && isDowngrade(inviterRole, role)) {
    throw forbidden('You cannot invite yourself at a lower role than your current one. '
      + 'To change your own role, ask another owner to do it.');
  }

  const auth = require('./authService');
  const existing = await auth.findUserByEmail(email);

  // ── The ten-workspace cap ────────────────────────────────────────────────
  // Checked BEFORE the row is written. Re-inviting somebody who is already in
  // this workspace must not be refused by their own existing membership, so
  // this workspace is discounted from their total.
  const teamIds = await workspaceCountFor({ userId: existing?.id || null, email });
  teamIds.delete(orgId);
  if (wouldExceedWorkspaceCap(teamIds.size)) {
    throw Object.assign(
      new Error(`${email} already belongs to ${MAX_WORKSPACES_PER_USER} workspaces, which is the maximum. `
        + 'They will need to leave one before joining another.'),
      { statusCode: 409 }
    );
  }

  // ── What is already there ─────────────────────────────────────────────────
  const members = await membersOf(orgId);
  const mine = (m) => (existing && m.user_id === existing.id)
    || String(m.invited_email || '').toLowerCase() === email.toLowerCase();

  // Somebody already in this workspace is changed under Settings → Team, where the rules
  // about who may re-role whom are enforced. Inviting them again must never be a way round
  // those rules (it could demote an owner).
  if (members.some((m) => m.status === 'active' && mine(m))) {
    throw Object.assign(
      new Error(`${email} is already in this workspace. Change their role under Settings → Team.`),
      { statusCode: 409 }
    );
  }
  // Replacing a waiting invitation is changing it: an invitation the owner issued to a
  // protected role stays the owner's to change.
  for (const pending of members.filter((m) => m.status === 'invited' && mine(m))) {
    const refusal = memberChangeRefusal(inviterRole, pending.invited_role || pending.role, { role });
    if (refusal) throw forbidden(refusal);
  }

  // ── The plan ──────────────────────────────────────────────────────────────
  // A NEW staff seat needs room under the plan's staff limit — but an address that already
  // holds one here (an invitation that can still be accepted) is being re-invited, not added.
  // Checked before anything is written, so a refused invite leaves no row behind.
  const takesSeat = !members.some((m) => m.status === 'invited' && mine(m) && inviteIsLive(m));
  const seat = takesSeat ? await entitlements.checkAdd(orgId, 'staff') : null;
  if (seat && !seat.allowed) throw entitlements.denialError(seat);

  const token = newToken();
  const expiresAt = new Date(Date.now() + INVITE_TTL_DAYS * 86_400_000).toISOString();

  // A pending row grants exactly nothing: auth.js counts only 'active' membership. It has no
  // user_id until the link is used.
  const memberPayload = {
    team_id: orgId,
    user_id: null,
    invited_email: email,
    role,
    invited_role: role,
    status: 'invited',
    ...storedTokenFields(token),
    invite_expires_at: expiresAt,
  };

  // The pending-invite uniqueness rule is a partial index (user_id IS NULL), which PostgREST
  // cannot infer from `onConflict`, so the existing row is resolved here. A row with no
  // user_id is reused first (the index covers it, withdrawn ones included); otherwise a
  // removed member's own row is reused and unlinked from their account until the link is used.
  const reusable = members.find((m) => !m.user_id && mine(m)) || members.find((m) => m.status !== 'active' && mine(m));
  const plainWrite = (fields) => (reusable
    ? supabaseAdmin.from('team_members').update(fields).eq('id', reusable.id).eq('team_id', orgId).select().single()
    : supabaseAdmin.from('team_members').insert(fields).select().single());
  // A write that takes a seat is counted and made under one lock (audit C1-L4, migrations/131),
  // so two invitations sent at the limit cannot both get one.
  const write = async (fields) => {
    if (!takesSeat) return plainWrite(fields);
    const r = await entitlements.writeWithinLimit(orgId, 'staff', {
      rows: [fields], updateId: reusable ? reusable.id : null, verdict: seat,
      fallback: async () => { const p = await plainWrite(fields); return { data: p.data ? [p.data] : [], error: p.error }; },
    });
    return r.error ? r : { data: r.data[0] || null, error: null };
  };
  const { data, error } = await withHashFallback(write, memberPayload, { invite_token: token });
  if (error) throw error;

  const emailed = await sendInviteEmail({ orgId, to: email, role, token, teamName });

  return {
    member: withoutToken(data),
    invited_role: role,
    expires_at: expiresAt,
    emailed: emailed.status,
    // For the person who just created it (and was allowed to), to send on themselves. It is
    // not readable afterwards: no list returns it and the email log does not store it.
    invite_url: inviteUrl(token),
  };
}

// Every row of this workspace's team, whatever its state.
async function membersOf(teamId) {
  const { data, error } = await supabaseAdmin
    .from('team_members')
    .select('id, user_id, invited_email, role, invited_role, status, invite_expires_at, joined_at')
    .eq('team_id', teamId);
  if (error) throw error;
  return data || [];
}

// Is this account an ACTIVE member of this workspace? A solo workspace has no team_members
// rows: its id is its owner's user id, and the owner is its one member. Anything else needs an
// active row (an invitation, a removed member and another workspace's member are not). Throws
// on a read error — never answers "yes" by default.
const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
async function isActiveMember(orgId, userId) {
  if (!orgId || !userId || !UUID_SHAPE.test(String(userId))) return false;
  if (String(userId) === String(orgId)) return true;
  const { data, error } = await supabaseAdmin
    .from('team_members').select('id')
    .eq('team_id', orgId).eq('user_id', userId).eq('status', 'active')
    .limit(1);
  if (error) throw error;
  return (data || []).length > 0;
}

function withoutToken(row) {
  if (!row) return row;
  const { invite_token, invite_token_hash, ...rest } = row;
  return rest;
}

async function assertIsBranch(teamId) {
  const { data, error } = await supabaseAdmin
    .from('teams').select('id, parent_organization_id').eq('id', teamId).maybeSingle();
  if (error) throw error;
  if (!data || !data.parent_organization_id) {
    throw badRequest('A Branch Manager can only be invited into a workspace that is a branch of a group.');
  }
}

async function sendInviteEmail({ orgId, to, role, token, teamName }) {
  const workspace = teamName || 'a workspace on Archta';
  const label = ROLE_LABELS[role] || role;
  const intro = `You have been invited to join ${workspace} as ${label}.`;

  return notify.sendEmail({
    orgId,
    to,
    subject: `You have been invited to ${workspace}`,
    html: notify.emailShell({
      heading: `Join as ${label}`,
      intro: `${intro} Open the link below to accept — it works once and expires in ${INVITE_TTL_DAYS} days.`,
      ctaLabel: 'Accept the invitation',
      ctaUrl: inviteUrl(token),
      footer: 'If you were not expecting this, ignore it — nothing happens until you open the link.',
    }),
    text: `${intro} ${inviteUrl(token)}`,
    // The stored copy must not carry the link: the email log is readable by people who may
    // not issue this role, and the link IS the seat.
    logText: `${intro} [invitation link not stored]`,
    template: 'team_invite',
  }).catch((err) => {
    // The row is already written. An unreachable mail provider must not undo
    // an invite that has, as far as the workspace is concerned, been issued.
    console.warn('[invite] invitation email failed:', err.message);
    return { status: 'failed' };
  });
}

// ── Look an invite up ──────────────────────────────────────────────────────
// Used by the unauthenticated preview screen, so somebody who clicks a link
// while signed out can be shown "Adron Homes invited you as a Sales Executive"
// before being asked to register.
const INVITE_COLUMNS = 'id, team_id, user_id, role, invited_role, invited_email, status, invite_expires_at, joined_at, teams(name)';

// By the link's hash, then (transition) its plain value. `field`/`value` say which
// column matched, so the single-use write below is conditioned on that same column.
async function lookupToken(token) {
  return findByInviteToken(supabaseAdmin, 'team_members', INVITE_COLUMNS, token);
}

async function findByToken(token) {
  return (await lookupToken(token)).row;
}

function describeInvite(row) {
  if (!row) return { valid: false, reason: 'not_found' };
  const expired = row.status === 'invited' && !inviteIsLive(row);
  const expires = inviteExpiresAt(row);

  return {
    valid: !expired && row.status !== 'removed',
    reason: expired ? 'expired' : row.status === 'removed' ? 'withdrawn' : null,
    email: row.invited_email,
    role: row.invited_role || row.role,
    role_label: ROLE_LABELS[row.invited_role || row.role] || null,
    team_name: row.teams?.name || null,
    already_active: row.status === 'active',
    expires_at: expires === null ? null : new Date(expires).toISOString(),
  };
}

// Why this row cannot be accepted, as an error, or nothing.
function assertAcceptable(row) {
  if (!row) throw badRequest('That invitation link is not valid, or has already been used. Ask for a new one.');
  const summary = describeInvite(row);
  if (summary.reason === 'withdrawn') throw forbidden('That invitation has been withdrawn.');
  if (summary.reason === 'expired') {
    throw badRequest(`That invitation expired${summary.expires_at ? ` on ${summary.expires_at.slice(0, 10)}` : ''}. Ask for a new one.`);
  }
}

// ── Accept ─────────────────────────────────────────────────────────────────
// Links a real user onto the pending row and flips it live. Enforced: single use,
// expiry, the workspace cap — and (audit C1-L14) that the signed-in account's own
// address, read from the database rather than the token, is the one the invitation
// was sent to. The link alone is not a credential any account can spend.
async function acceptInvite({ token, userId }) {
  const match = await lookupToken(token);
  const row = match.row;
  assertAcceptable(row);

  const account = await require('./authService').findUserById(userId);
  if (!account) throw forbidden('Sign in to accept this invitation.');
  const userEmail = String(account.email || '').toLowerCase();
  if (!row.invited_email || String(row.invited_email).toLowerCase() !== userEmail) {
    throw forbidden('This invitation was sent to a different email address. Sign in with that address to accept it, '
      + 'or ask whoever invited you to send a new invitation to this one.');
  }

  // A link kept on a row that is already active (issued before invitations were all pending).
  if (row.status === 'active') {
    if (row.user_id !== userId) throw forbidden('That invitation has already been accepted by someone else.');
    await clearToken(row.id, match);
    return { joined: true, already_member: true, team_id: row.team_id, role: row.role };
  }

  const teamIds = await workspaceCountFor({ userId, email: userEmail });
  teamIds.delete(row.team_id);
  if (wouldExceedWorkspaceCap(teamIds.size)) {
    throw Object.assign(
      new Error(`You already belong to ${MAX_WORKSPACES_PER_USER} workspaces, which is the maximum. `
        + 'Leave one before joining another.'),
      { statusCode: 409 }
    );
  }

  const { data: own, error: ownError } = await supabaseAdmin
    .from('team_members').select('id, status').eq('team_id', row.team_id).eq('user_id', userId).maybeSingle();
  if (ownError) throw ownError;
  if (own && own.status === 'active') {
    throw Object.assign(new Error('You are already in that workspace.'), { statusCode: 409 });
  }

  // SINGLE USE: the token is spent by one conditional write, so of two requests with the
  // same link only one finds it still there.
  const { data: spent, error: spendError } = await withHashFallback((fields) => supabaseAdmin
    .from('team_members')
    .update(fields)
    .eq('id', row.id)
    .eq(match.field, match.value)
    .eq('status', 'invited')
    .select('id'), { ...CLEARED_TOKEN_FIELDS, invite_expires_at: null });
  if (spendError) throw spendError;
  if (!spent || !spent.length) throw badRequest('That invitation link has already been used. Ask for a new one.');

  const role = row.invited_role || row.role;
  const membership = { role, status: 'active', joined_at: new Date().toISOString() };
  if (own) {
    // Somebody who was removed and is coming back keeps their one row (team_id, user_id);
    // the invitation row is retired.
    const revived = await withHashFallback((fields) => supabaseAdmin.from('team_members').update(fields).eq('id', own.id),
      { ...membership, invited_role: role, ...CLEARED_TOKEN_FIELDS, invite_expires_at: null });
    if (revived.error) throw revived.error;
    const retired = await supabaseAdmin.from('team_members').update({ status: 'removed' }).eq('id', row.id);
    if (retired.error) throw retired.error;
  } else {
    const { error } = await supabaseAdmin.from('team_members').update({ ...membership, user_id: userId }).eq('id', row.id);
    if (error) throw error;
  }

  return { joined: true, already_member: false, team_id: row.team_id, role };
}

async function clearToken(memberId, match = null) {
  const { error } = await withHashFallback((fields) => {
    let q = supabaseAdmin.from('team_members').update(fields).eq('id', memberId);
    if (match && match.field) q = q.eq(match.field, match.value);
    return q;
  }, { ...CLEARED_TOKEN_FIELDS, invite_expires_at: null });
  if (error) throw error;
}

// ── Registration ───────────────────────────────────────────────────────────
// Asked BEFORE an account is created.
//   with a token     the invitation must be live, unused and addressed to this email;
//                    it is returned, to be accepted once the account exists.
//   without a token  nothing to check (audit C2-L7, the user's ruling): a waiting
//                    invitation no longer blocks registering with that address. The
//                    account is created and joins nothing — the seat still needs the
//                    link, opened while signed in with the invited address
//                    (acceptInvite) — and the owner can cancel or re-send the
//                    invitation from Settings → Team.
async function invitationForRegistration({ email, token }) {
  if (token) {
    const row = await findByToken(token);
    assertAcceptable(row);
    if (row.status !== 'invited' || row.user_id) {
      throw badRequest('That invitation link has already been used. Ask for a new one.');
    }
    if (String(row.invited_email || '').toLowerCase() !== email) {
      throw forbidden('That invitation was sent to a different email address. Register with that address, or ask for a new invitation.');
    }
    return row;
  }
  return null;
}

// ── Ownership ──────────────────────────────────────────────────────────────
// Audit C1-L14. One transaction (migrations/130, re_transfer_workspace_owner): the
// team row and both memberships are locked, the new owner promoted, the old one made
// Head of Sales, and teams.owner_id moved — which notifications, tasks and the
// administrator's impersonation read as "the owner" and which the old two-write path
// never updated at all. Returns { ok: true, to_user_id } or { ok: false, code } with
// code team_not_found | member_not_found | member_not_active | already_owner |
// caller_not_owner. Before 130 is applied the old path runs, with every write checked
// and teams.owner_id moved as well.
const TRANSFER_FUNCTION_MISSING = (error) => Boolean(error) && (error.code === 'PGRST202' || error.code === '42883');

async function transferOwnership({ teamId, fromUserId, toMemberId }) {
  const { data, error } = await supabaseAdmin.rpc('re_transfer_workspace_owner', {
    p_team: teamId, p_from_user: fromUserId, p_to_member: toMemberId,
  });
  if (!error) return data || { ok: false, code: 'team_not_found' };
  if (!TRANSFER_FUNCTION_MISSING(error)) throw error;

  console.warn('[team] re_transfer_workspace_owner is missing (migrations/130 not applied): transferring in separate writes');
  const { data: target, error: targetErr } = await supabaseAdmin
    .from('team_members').select('id, user_id, role, status').eq('id', toMemberId).eq('team_id', teamId).maybeSingle();
  if (targetErr) throw targetErr;
  if (!target) return { ok: false, code: 'member_not_found' };
  if (target.status !== 'active' || !target.user_id) return { ok: false, code: 'member_not_active' };
  if (target.role === 'owner') return { ok: false, code: 'already_owner' };
  const { data: caller, error: callerErr } = await supabaseAdmin
    .from('team_members').select('id').eq('team_id', teamId).eq('user_id', fromUserId)
    .eq('role', 'owner').eq('status', 'active').limit(1).maybeSingle();
  if (callerErr) throw callerErr;
  if (!caller) return { ok: false, code: 'caller_not_owner' };

  // Promote first: a failure between the writes leaves two owners, not none.
  const promoted = await supabaseAdmin.from('team_members').update({ role: 'owner' }).eq('id', target.id).eq('team_id', teamId);
  if (promoted.error) throw promoted.error;
  const demoted = await supabaseAdmin.from('team_members').update({ role: 'sales_director' }).eq('id', caller.id).eq('team_id', teamId);
  if (demoted.error) throw demoted.error;
  const moved = await supabaseAdmin.from('teams').update({ owner_id: target.user_id }).eq('id', teamId);
  if (moved.error) throw moved.error;
  return { ok: true, to_user_id: target.user_id, from_member_id: caller.id };
}

module.exports = {
  INVITE_TTL_DAYS,
  isActiveMember,
  transferOwnership,
  createInvite,
  findByToken,
  describeInvite,
  acceptInvite,
  invitationForRegistration,
  withoutToken,
  workspaceCountFor,
  inviteUrl,
  assertIsBranch,
};
