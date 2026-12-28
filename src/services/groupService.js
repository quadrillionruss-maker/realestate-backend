// groupService.js — the group owner's consolidated read across branches.
//
// Every branch stays exactly as isolated as it always was: nothing here lets
// a branch's own screens see another branch's rows, and no per-branch query
// anywhere else in the app changes shape because this file exists. This is
// the one deliberate exception — a group owner reading the SUM of several
// organization_id scopes they themselves own — and it is scoped by
// parent_organizations.owner_id, never by anything the caller can pass in.
//
// The math mirrors src/routes/reports.js's investor report exactly (same
// gross_development_value / contracted_value / collected_total /
// receivables_overdue definitions), just aggregated over several
// organization_id values (branches) instead of several project_id values
// within one. A branch owner's own investor report and the group owner's
// per-branch row for that same branch should always agree.
const crypto = require('crypto');
const { supabaseAdmin } = require('../middleware/orgContext');
const {
  INVITE_TTL_DAYS, inviteExpiresAt, inviteIsLive, findByInviteToken, storedTokenFields, CLEARED_TOKEN_FIELDS, withHashFallback,
} = require('../utils/invites');
const escrow = require('./escrowService');
const finance = require('./financeFigures');
const entitlements = require('./entitlements');
const { lagosToday } = require('./overdueService');
const { monthStartOfDate } = require('../utils/lagosTime');

const round2 = (value) => Math.round(Number(value) * 100) / 100;
const sum = (rows, key) => rows.reduce((total, row) => total + Number(row[key] || 0), 0);

// ── Control of a branch (audit C1-M12) ─────────────────────────────────────
// Owning the GROUP is not enough to act on one of its branches: the group owner must still OWN
// the branch itself — an active 'owner' row in that branch's team_members. Ownership can move
// (re_transfer_workspace_owner) or end (removal, an administrator's delete); from that moment
// the previous group owner has no say over the branch: no figures, no invitations, no manager
// toggles, no access links, and the read access they handed out stops counting too. The branch's
// own (new) owner is the one who may take it out of the group.

// [{ team_id, owner_id }] → the Set of team ids where that owner_id is still an active owner.
async function stillOwned(pairs) {
  const teamIds = [...new Set(pairs.map((p) => p.team_id).filter(Boolean))];
  if (!teamIds.length) return new Set();
  const { data, error } = await supabaseAdmin
    .from('team_members').select('team_id, user_id')
    .in('team_id', teamIds).eq('role', 'owner').eq('status', 'active');
  if (error) throw error;
  const held = new Set((data || []).map((m) => `${m.team_id}:${m.user_id}`));
  return new Set(pairs.filter((p) => held.has(`${p.team_id}:${p.owner_id}`)).map((p) => p.team_id));
}

// teams with the columns of migrations/137, or without them on a database that has not had it.
const COLUMN_MISSING = new Set(['42703', 'PGRST204']);
async function teamsSelect(columns, later, apply) {
  let result = await apply(supabaseAdmin.from('teams').select(`${columns}, ${later}`));
  if (result.error && COLUMN_MISSING.has(result.error.code)) result = await apply(supabaseAdmin.from('teams').select(columns));
  return result;
}

async function ownsBranchNow(userId, teamId) {
  return (await stillOwned([{ team_id: teamId, owner_id: userId }])).has(teamId);
}

// The one check behind every group action on ONE branch: the branch is in a group, the caller
// owns that group, and the caller still owns the branch. Anything else reads as "not found".
async function controlledBranch(userId, teamId, {
  notInGroup = 'This workspace is not part of a group.', notFound = 'Group not found.',
} = {}) {
  const { data: team, error: teamErr } = await teamsSelect('id, name, parent_organization_id', 'archived_at',
    (q) => q.eq('id', teamId).maybeSingle());
  if (teamErr) throw teamErr;
  if (!team || !team.parent_organization_id) throw fail(notInGroup, 404);
  if (team.archived_at) throw fail('This branch is archived. Restore it from the Bin first.', 409);

  const { data: group, error: groupErr } = await supabaseAdmin
    .from('parent_organizations').select('id, owner_id').eq('id', team.parent_organization_id).maybeSingle();
  if (groupErr) throw groupErr;
  if (!group || group.owner_id !== userId) throw fail(notFound, 404);
  if (!(await ownsBranchNow(userId, teamId))) throw fail(notFound, 404);
  return { team, group };
}

// ── The group's plan (audit C1-L3) ─────────────────────────────────────────
// A group has no subscription of its own, and the workspace a browser happens to have selected
// says nothing about a group. A group's plan is its branches': it has a feature when at least
// one of its branches (those its owner still owns) is on a plan that includes it — one Enterprise
// subscription covers the group. Returns the first allowing verdict, else the first refusal.
async function branchesFeature(branchIds, feature, { write = false } = {}) {
  let refusal = null;
  for (const id of [...new Set(branchIds)]) {
    const verdict = await entitlements.checkFeature(id, feature, { write });
    if (verdict.allowed) return verdict;
    refusal = refusal || verdict;
  }
  return refusal;
}

// The branches of one group that its owner still owns.
async function controlledBranchIds(groupId, ownerId) {
  const { data, error } = await teamsSelect('id', 'archived_at', (q) => q.eq('parent_organization_id', groupId));
  if (error) throw error;
  const owned = await stillOwned((data || []).filter((t) => !t.archived_at).map((t) => ({ team_id: t.id, owner_id: ownerId })));
  return [...owned];
}

// Throws the plan refusal (403) unless the group has the feature. `alsoTeamId` counts a
// workspace about to join the group (attaching the first branch of a new group).
async function assertGroupFeature(groupId, ownerId, feature, { write = true, alsoTeamId = null } = {}) {
  const ids = await controlledBranchIds(groupId, ownerId);
  if (alsoTeamId) ids.push(alsoTeamId);
  const verdict = await branchesFeature(ids, feature, { write });
  if (!verdict) throw fail('Group not found.', 404);   // a group with no branch of its owner's
  if (!verdict.allowed) throw entitlements.denialError({ ...verdict, code: verdict.code || 'plan_feature_locked' });
  return verdict;
}

const emptyTotals = () => ({
  branches: 0, total_buyers: 0, gross_development_value: 0,
  contracted_value: 0, collected_total: 0, collected_this_month: 0,
  receivables_outstanding: 0, receivables_overdue: 0,
  // Footnotes to the collected figures, never part of them (escrowService).
  collected_total_in_escrow: 0, collected_this_month_in_escrow: 0,
  in_escrow_total: 0, in_escrow_unmatched: 0,
  waived: 0, credit: 0, retained_from_cancelled: 0,
});

// A person can in principle own more than one group; every branch under
// every group they own rolls into one consolidated read. There is no
// "just this group" scope because nothing in the product currently needs to
// tell two groups apart from the owner's own seat — see GET /group/dashboard.
async function getGroupsOwnedBy(userId) {
  const { data, error } = await supabaseAdmin
    .from('parent_organizations')
    .select('id, name, created_at')
    .eq('owner_id', userId)
    .order('created_at', { ascending: true });
  if (error) throw error;
  return data || [];
}

// A person who has been explicitly granted one or more branches (see
// grantBranchAccess below) but does not own the group itself. Defensive
// against a branch that has since left its group: a grant's own group_id
// must still match the branch's CURRENT parent_organization_id, not just
// whatever it was at grant time — same reasoning as the migration's header.
//
// Audit C1-M12: a grant is the group owner's to give, so it counts only while that group owner
// still owns the branch. Once the branch's ownership moves, the grant stops showing anything.
async function getBranchesGrantedTo(userId) {
  const { data, error } = await supabaseAdmin
    .from('re_branch_access_grants')
    .select('team_id, group_id, teams(id, name, parent_organization_id), parent_organizations(name, owner_id)')
    .eq('user_id', userId)
    .eq('status', 'active');
  if (error) throw error;
  const closed = await require('./workspaceState').archivedWorkspaceIds();
  const current = (data || []).filter((row) => row.teams && row.teams.parent_organization_id === row.group_id && !closed.has(row.team_id));
  const owned = await stillOwned(current.map((row) => ({ team_id: row.team_id, owner_id: row.parent_organizations?.owner_id })));
  return current
    .filter((row) => owned.has(row.team_id))
    .map((row) => ({
      team_id: row.team_id,
      name: row.teams.name,
      group_id: row.group_id,
      group_name: row.parent_organizations?.name || null,
    }));
}

// Audit C1-L3: keeps only the groups whose plan includes the dashboard (branchesFeature), and
// their branches. `branchRows` carry parent_organization_id. Throws the plan refusal when there
// are branches but no group of them has the feature.
async function entitledGroups(groups, branchRows) {
  const allowed = new Set();
  let refusal = null;
  for (const g of groups) {
    const ids = branchRows.filter((b) => b.parent_organization_id === g.id).map((b) => b.id);
    if (!ids.length) continue;
    const verdict = await branchesFeature(ids, 'groupDashboards', { write: false });
    if (verdict.allowed) allowed.add(g.id); else refusal = refusal || verdict;
  }
  if (refusal && !allowed.size) throw entitlements.denialError({ ...refusal, code: refusal.code || 'plan_feature_locked' });
  return {
    groups: groups.filter((g) => allowed.has(g.id) || !branchRows.some((b) => b.parent_organization_id === g.id)),
    branchRows: branchRows.filter((b) => allowed.has(b.parent_organization_id)),
  };
}

// The math shared by both a group owner's full roll-up and a grantee's
// narrower one — same gross_development_value / contracted_value /
// collected_total / receivables_overdue definitions either way, so a branch's
// own investor report, the owner's per-branch row and a grantee's per-branch
// row for that same branch can never disagree with each other.
async function buildDashboard(groups, branchRows, now = new Date()) {
  if (!branchRows.length) return { groups, branches: [], totals: emptyTotals() };

  const branchIds = branchRows.map((b) => b.id);
  // "This month" is the Africa/Lagos month, the same one escrow matches
  // payments to and the dashboard uses. It used to be UTC (`new Date()
  // .toISOString()`), so in the first hour of a Lagos month this read the
  // previous month, and a payment at 00:30 Lagos on the 1st (23:30 UTC the day
  // before) was counted in the month that had just ended.
  const today = lagosToday(now);
  const monthStart = monthStartOfDate(today);

  // Each branch's money and units come from financeFigures, the same arithmetic the
  // branch's own Payments, Reports and Intelligence show.
  const [unitsRes, customersRes, books] = await Promise.all([
    supabaseAdmin.from('re_units').select('organization_id, list_price').in('organization_id', branchIds),
    supabaseAdmin.from('re_customers').select('organization_id, id').in('organization_id', branchIds),
    Promise.all(branchIds.map((id) => finance.loadBook(id, { now }))),
  ]);
  for (const r of [unitsRes, customersRes]) {
    if (r.error) throw r.error;
  }

  const units = unitsRes.data || [];
  const customers = customersRes.data || [];

  // "Of which in escrow": money a custodian still holds, footnoting the collected
  // figures below WITHOUT changing them. A branch whose position cannot be read
  // simply gets no footnote — it must not take the dashboard down.
  const month = monthStart.slice(0, 7);
  const positions = await Promise.all(branchRows.map((b) => escrow.escrowPosition(b.id, { month }).catch((err) => {
    console.warn('[group] could not read escrow position:', err.message);
    return null;
  })));

  const branches = branchRows.map((branch, index) => {
    const position = positions[index];
    const branchUnits = units.filter((u) => u.organization_id === branch.id);
    const branchCustomers = customers.filter((c) => c.organization_id === branch.id);
    const figures = finance.summarize(books[index]);

    return {
      branch_id: branch.id,
      name: branch.name,
      total_buyers: branchCustomers.length,
      gross_development_value: round2(sum(branchUnits, 'list_price')),
      contracted_value: figures.contracted,
      collected_total: figures.cash_received,
      collected_this_month: figures.collected_this_month,
      receivables_outstanding: figures.outstanding,
      receivables_overdue: figures.overdue,
      waived: figures.waived,
      credit: figures.credit,
      retained_from_cancelled: figures.retained,
      units: figures.units,
      collected_total_in_escrow: position ? position.in_escrow_matched : 0,
      collected_this_month_in_escrow: position ? position.in_escrow_matched_in_month : 0,
      in_escrow_total: position ? position.in_escrow_total : 0,
      in_escrow_unmatched: position ? position.in_escrow_unmatched : 0,
      in_escrow_unmatched_label: escrow.UNMATCHED_LABEL,
    };
  });

  const totals = branches.reduce((totals, row) => ({
    branches: totals.branches + 1,
    total_buyers: totals.total_buyers + row.total_buyers,
    gross_development_value: round2(totals.gross_development_value + row.gross_development_value),
    contracted_value: round2(totals.contracted_value + row.contracted_value),
    collected_total: round2(totals.collected_total + row.collected_total),
    collected_this_month: round2(totals.collected_this_month + row.collected_this_month),
    receivables_outstanding: round2(totals.receivables_outstanding + row.receivables_outstanding),
    receivables_overdue: round2(totals.receivables_overdue + row.receivables_overdue),
    collected_total_in_escrow: round2(totals.collected_total_in_escrow + row.collected_total_in_escrow),
    collected_this_month_in_escrow: round2(totals.collected_this_month_in_escrow + row.collected_this_month_in_escrow),
    in_escrow_total: round2(totals.in_escrow_total + row.in_escrow_total),
    in_escrow_unmatched: round2(totals.in_escrow_unmatched + row.in_escrow_unmatched),
    waived: round2(totals.waived + row.waived),
    credit: round2(totals.credit + row.credit),
    retained_from_cancelled: round2(totals.retained_from_cancelled + row.retained_from_cancelled),
  }), emptyTotals());

  return { groups, branches, totals };
}

// GET /group/dashboard's one entry point. An owner sees every branch under
// every group they own (unchanged from before grants existed); someone with
// no group of their own but one or more explicit grants sees only the
// branches named in those grants, possibly spanning groups they do not own
// at all. The two are mutually exclusive by construction — ownership is
// always the wider access, so an owner who also happens to hold a grant on
// one of their own branches gains nothing from it.
async function getDashboard(userId, now = new Date()) {
  const ownedGroups = await getGroupsOwnedBy(userId);
  if (ownedGroups.length) {
    const groupIds = ownedGroups.map((g) => g.id);
    const { data: attached, error } = await teamsSelect('id, name, parent_organization_id', 'location, archived_at',
      (q) => q.in('parent_organization_id', groupIds));
    if (error) throw error;
    // Audit C1-M12: only the branches this group owner still owns.
    const owned = await stillOwned((attached || []).map((b) => ({ team_id: b.id, owner_id: userId })));
    const mine = (attached || []).filter((b) => owned.has(b.id));
    const scoped = await entitledGroups(ownedGroups, mine.filter((b) => !b.archived_at));
    const dashboard = await buildDashboard(scoped.groups, scoped.branchRows, now);
    // Names and states only for the other two: nothing is read from inside them.
    const about = (b) => ({ branch_id: b.id, name: b.name, location: b.location || null });
    return {
      is_group_owner: true, is_branch_viewer: false, ...dashboard,
      branches: await withBranchState(dashboard.branches, scoped.branchRows, now),
      archived_branches: mine.filter((b) => b.archived_at).map((b) => ({ ...about(b), state: 'archived', archived_at: b.archived_at })),
      removed_branches: await removedBranches(groupIds),
    };
  }

  const granted = await getBranchesGrantedTo(userId);
  if (!granted.length) return null;

  const grantedGroupIds = [...new Set(granted.map((g) => g.group_id))];
  const { data: groupRows, error: groupErr } = await supabaseAdmin
    .from('parent_organizations')
    .select('id, name, created_at')
    .in('id', grantedGroupIds);
  if (groupErr) throw groupErr;

  const branchRows = granted.map((g) => ({ id: g.team_id, name: g.name, parent_organization_id: g.group_id }));
  const scoped = await entitledGroups(groupRows || [], branchRows);
  const dashboard = await buildDashboard(scoped.groups, scoped.branchRows, now);
  return { is_group_owner: false, is_branch_viewer: true, ...dashboard };
}

// ── Branch access ──────────────────────────────────────────────────────────
// AN EMAIL ADDRESS ALONE NEVER GIVES ACCESS: sign-up does not prove the address is the
// person's. Naming an email creates a PENDING row holding a seven-day token, and only opening
// that link turns it into access (migrations/121). The rules are a team invitation's: single
// use, expiry, creating an account with the link needs the invited address, and (audit
// C1-L14) using it signed in needs an account with that address. The link is stored as its
// sha256 (audit C2-L8, migrations/130), never as itself — see inviteService.

const LINKS_MISSING = 'Branch access links need migrations/121_branch_access_links.sql. Apply it, then send the link again.';
// PostgREST says these when a column of 121 does not exist yet.
const linkColumnsMissing = (error) => Boolean(error) && ['42703', 'PGRST204'].includes(error.code);
const fail = (message, statusCode) => Object.assign(new Error(message), { statusCode });
const NOT_VALID = 'That invitation link is not valid, or has already been used. Ask for a new one.';

async function ownedBranch(granterId, teamId) {
  return controlledBranch(granterId, teamId);
}

// By account id (API only; the app sends an email, which goes through a link). An id names one
// particular account, so there is no address to be claimed by somebody else.
async function grantExistingAccount(granterId, group, teamId, userId) {
  const { data: user, error: userErr } = await supabaseAdmin.from('users').select('id').eq('id', userId).maybeSingle();
  if (userErr) throw userErr;
  if (!user) throw fail('No Archta account found for that person yet.', 404);

  // Re-granting after a revoke re-activates the existing row rather than adding another.
  const { data: rows, error: existingErr } = await supabaseAdmin
    .from('re_branch_access_grants').select('id, status').eq('team_id', teamId).eq('user_id', userId);
  if (existingErr) throw existingErr;
  const existing = (rows || []).find((r) => r.status === 'active') || (rows || [])[0];

  const columns = 'id, group_id, team_id, user_id, status, created_at';
  const write = existing
    ? supabaseAdmin.from('re_branch_access_grants')
      .update({ status: 'active', revoked_at: null, granted_by: granterId, group_id: group.id }).eq('id', existing.id)
    : supabaseAdmin.from('re_branch_access_grants')
      .insert({ group_id: group.id, team_id: teamId, user_id: userId, granted_by: granterId, status: 'active' });
  const { data, error } = await write.select(columns).single();
  if (error) throw error;
  return data;
}

async function inviteToBranch(granterId, group, team, email, orgId) {
  const address = String(email || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)) throw fail('A valid email address is required.', 400);

  const token = crypto.randomBytes(32).toString('hex');
  const expiresAt = new Date(Date.now() + INVITE_TTL_DAYS * 86400000).toISOString();
  const link = { ...storedTokenFields(token), invite_expires_at: expiresAt, granted_by: granterId, group_id: group.id };

  const { data: waiting, error: waitingErr } = await supabaseAdmin
    .from('re_branch_access_grants').select('id')
    .eq('team_id', team.id).eq('invited_email', address).eq('status', 'invited').maybeSingle();
  // Never fall back to granting by address: without the columns there is no invitation at all.
  if (linkColumnsMissing(waitingErr)) throw fail(LINKS_MISSING, 503);
  if (waitingErr) throw waitingErr;

  const write = (fields) => (waiting
    ? supabaseAdmin.from('re_branch_access_grants').update(fields).eq('id', waiting.id)
    : supabaseAdmin.from('re_branch_access_grants')
      .insert({ ...fields, team_id: team.id, invited_email: address, status: 'invited' })).select('id').single();
  const { data, error } = await withHashFallback(write, link, { invite_token: token });
  if (linkColumnsMissing(error)) throw fail(LINKS_MISSING, 503);
  if (error) throw error;

  const notify = require('./notificationService');
  const url = require('./inviteService').inviteUrl(token);
  const what = `You have been given read access to ${team.name}'s figures on Archta.`;
  const sent = await notify.sendEmail({
    orgId,
    to: address,
    subject: `Access to ${team.name}`,
    html: notify.emailShell({
      heading: 'Branch access', intro: what, ctaLabel: 'Open the invitation', ctaUrl: url,
      footer: `This link works once and expires in ${INVITE_TTL_DAYS} days.`,
    }),
    text: `${what} Open this link: ${url}`,
    logText: `Branch access invitation for ${team.name} [invitation link not stored]`,
    template: 'branch_access_invite',
    relatedType: 're_branch_access_grants',
    relatedId: data.id,
  });

  return {
    id: data.id, team_id: team.id, status: 'invited', invited_email: address, expires_at: expiresAt,
    emailed: sent?.status, invite_url: url,
  };
}

// Owner-only (routes/group.js gates every one of these behind requirePermission('group.manage')).
// Read access to ONE branch's numbers on the group dashboard — not a role, not a team_members
// row, nothing its holder can act on inside that branch.
async function grantBranchAccess(granterId, teamId, { userId, email } = {}, { orgId = teamId } = {}) {
  const { team, group } = await ownedBranch(granterId, teamId);
  await assertGroupFeature(group.id, granterId, 'groupDashboards', { write: true });   // C1-L3
  if (userId) return grantExistingAccount(granterId, group, teamId, userId);
  return inviteToBranch(granterId, group, team, email, orgId);
}

// ── The link ───────────────────────────────────────────────────────────────
// By the link's hash, then (transition) its plain value; `field`/`value` say which matched.
async function lookupGrantToken(token) {
  try {
    return await findByInviteToken(supabaseAdmin, 're_branch_access_grants',
      'id, group_id, team_id, status, invited_email, invite_expires_at', token);
  } catch (err) {
    if (linkColumnsMissing(err)) return { row: null, field: null, value: null };
    throw err;
  }
}

async function findGrantByToken(token) {
  return (await lookupGrantToken(token)).row;
}

// Why a link cannot be used ('withdrawn' or 'expired'), with the branch it is for.
async function linkState(row) {
  const { data: team, error } = await teamsSelect('id, name, parent_organization_id', 'archived_at',
    (q) => q.eq('id', row.team_id).maybeSingle());
  if (error) throw error;
  // A branch detached from the group takes its waiting invitations with it, and so does a branch
  // its group owner no longer owns (audit C1-M12): the link was theirs to send.
  let withdrawn = row.status !== 'invited' || !team || team.parent_organization_id !== row.group_id || Boolean(team.archived_at);
  if (!withdrawn) {
    const { data: group, error: groupErr } = await supabaseAdmin
      .from('parent_organizations').select('owner_id').eq('id', row.group_id).maybeSingle();
    if (groupErr) throw groupErr;
    withdrawn = !group || !(await ownsBranchNow(group.owner_id, row.team_id));
  }
  return { team, reason: withdrawn ? 'withdrawn' : inviteIsLive(row) ? null : 'expired' };
}

// The same shape inviteService.describeInvite gives, so one page serves both.
async function describeGrant(row) {
  if (!row) return { valid: false, reason: 'not_found' };
  const { team, reason } = await linkState(row);
  const expires = inviteExpiresAt(row);
  return {
    valid: !reason,
    reason,
    kind: 'branch_access',
    email: row.invited_email,
    role_label: 'a read-only viewer of branch figures',
    team_name: team?.name || null,
    already_active: false,
    expires_at: expires === null ? null : new Date(expires).toISOString(),
  };
}

async function assertGrantAcceptable(row) {
  if (!row) throw fail(NOT_VALID, 400);
  const { team, reason } = await linkState(row);
  if (reason === 'withdrawn') throw fail('That invitation has been withdrawn.', 403);
  if (reason === 'expired') throw fail('That invitation expired. Ask for a new one.', 400);
  return team;
}

async function assertGrantForRegistration(row, email) {
  await assertGrantAcceptable(row);
  if (String(row.invited_email || '').toLowerCase() !== email) {
    throw fail('That invitation was sent to a different email address. Register with that address, or ask for a new invitation.', 403);
  }
}

async function acceptGrant({ token, userId }) {
  const match = await lookupGrantToken(token);
  const row = match.row;
  const team = await assertGrantAcceptable(row);

  // Audit C1-L14: the signed-in account's own address (from the database) must be the
  // one the link was sent to. A forwarded link does not give a different account access.
  const account = await require('./authService').findUserById(userId);
  if (!account || !row.invited_email || String(row.invited_email).toLowerCase() !== String(account.email || '').toLowerCase()) {
    throw fail('This invitation was sent to a different email address. Sign in with that address to use it, or ask for a new invitation to this one.', 403);
  }

  const { data: held, error: heldErr } = await supabaseAdmin
    .from('re_branch_access_grants').select('id')
    .eq('team_id', row.team_id).eq('user_id', userId).eq('status', 'active').maybeSingle();
  if (heldErr) throw heldErr;

  // SINGLE USE: one conditional write spends the token, so of two requests with the same link
  // only one finds it still there. Somebody who already has this access uses the link up too.
  const outcome = held
    ? { status: 'revoked', revoked_at: new Date().toISOString() }
    : { status: 'active', user_id: userId };
  const { data: spent, error } = await withHashFallback((fields) => supabaseAdmin
    .from('re_branch_access_grants')
    .update(fields)
    .eq('id', row.id)
    .eq(match.field, match.value)
    .eq('status', 'invited')
    .select('id'), { ...outcome, ...CLEARED_TOKEN_FIELDS, invite_expires_at: null });
  if (error) throw error;
  if (!spent || !spent.length) throw fail(NOT_VALID, 400);

  return { joined: true, already_member: Boolean(held), kind: 'branch_access', branch_id: row.team_id, branch_name: team.name };
}

// Withdrawing an invitation nobody has opened yet.
async function revokeInvitation(granterId, grantId) {
  const { data: row, error: rowErr } = await supabaseAdmin
    .from('re_branch_access_grants').select('id, group_id, team_id, status').eq('id', grantId).maybeSingle();
  if (rowErr) throw rowErr;
  const { data: group, error: groupErr } = row
    ? await supabaseAdmin.from('parent_organizations').select('owner_id').eq('id', row.group_id).maybeSingle()
    : { data: null, error: null };
  if (groupErr) throw groupErr;
  if (!row || row.status !== 'invited' || !group || group.owner_id !== granterId
    || !(await ownsBranchNow(granterId, row.team_id))) {   // C1-M12
    throw fail('No waiting invitation found.', 404);
  }

  const { error } = await withHashFallback((fields) => supabaseAdmin
    .from('re_branch_access_grants')
    .update(fields)
    .eq('id', row.id).eq('status', 'invited'),
  { status: 'revoked', revoked_at: new Date().toISOString(), ...CLEARED_TOKEN_FIELDS, invite_expires_at: null });
  if (error) throw error;
  return { id: row.id, team_id: row.team_id, status: 'revoked' };
}

async function revokeBranchAccess(granterId, teamId, userId) {
  await controlledBranch(granterId, teamId);

  const { data, error } = await supabaseAdmin
    .from('re_branch_access_grants')
    .update({ status: 'revoked', revoked_at: new Date().toISOString() })
    .eq('team_id', teamId).eq('user_id', userId).eq('status', 'active')
    .select('id')
    .maybeSingle();
  if (error) throw error;
  if (!data) throw Object.assign(new Error('No active grant found for that user on this branch.'), { statusCode: 404 });
  return { id: data.id, team_id: teamId, user_id: userId, status: 'revoked' };
}

// Every active grant across every group the caller owns — the management
// list behind routes/group.js's GET /access. Joined for display so the
// frontend needs no second lookup per row.
async function listBranchGrants(granterId) {
  const ownedGroups = await getGroupsOwnedBy(granterId);
  if (!ownedGroups.length) return [];

  const groupIds = ownedGroups.map((g) => g.id);
  // The table has TWO foreign keys to users (user_id, granted_by —
  // migrations/093), so a bare users(...) embed is ambiguous and PostgREST
  // refuses the whole query: "more than one relationship was found". That
  // took down the group dashboard for every group owner. Name the one meant.
  const columns = 'id, team_id, user_id, group_id, status, created_at, teams(name), users!re_branch_access_grants_user_id_fkey(full_name, email)';
  const read = (select, statuses) => supabaseAdmin
    .from('re_branch_access_grants')
    .select(select)
    .in('group_id', groupIds)
    .in('status', statuses)
    .order('created_at', { ascending: false });
  let { data, error } = await read(`${columns}, invited_email, invite_expires_at`, ['active', 'invited']);
  // Before migrations/121 there are no invitations to list; the dashboard must still open.
  if (linkColumnsMissing(error)) ({ data, error } = await read(columns, ['active']));
  if (error) throw error;

  // C1-M12: only the branches the caller still owns; the rest are no longer theirs to manage.
  const owned = await stillOwned((data || []).map((row) => ({ team_id: row.team_id, owner_id: granterId })));
  const closed = await require('./workspaceState').archivedWorkspaceIds();
  return (data || []).filter((row) => owned.has(row.team_id) && !closed.has(row.team_id)).map((row) => ({
    id: row.id,
    team_id: row.team_id,
    branch_name: row.teams?.name || null,
    user_id: row.user_id,
    user_name: row.users?.full_name || null,
    user_email: row.users?.email || row.invited_email || null,
    status: row.status,
    invitation_expired: row.status === 'invited' && !inviteIsLive(row),
    group_id: row.group_id,
    created_at: row.created_at,
  }));
}

// Creates a group owned by the caller. A branch is attached later, one at a
// time, through attachBranch — not accepted here as a list — so each attach
// can be validated against that specific team's own membership.
async function createGroup(userId, name) {
  const trimmed = String(name || '').trim();
  if (!trimmed) throw Object.assign(new Error('A group needs a name.'), { statusCode: 400 });

  const { data, error } = await supabaseAdmin
    .from('parent_organizations')
    .insert({ name: trimmed, owner_id: userId })
    .select('id, name, created_at')
    .single();
  if (error) throw error;
  return data;
}

// Folds an EXISTING workspace the caller already owns into a group they
// already own. Both ownership facts are checked here — owning the group
// alone is not enough to pull in a workspace somebody else runs, and owning
// the workspace alone is not enough to attach it to somebody else's group.
async function attachBranch(userId, groupId, teamId) {
  const { data: group, error: groupErr } = await supabaseAdmin
    .from('parent_organizations').select('id, owner_id').eq('id', groupId).maybeSingle();
  if (groupErr) throw groupErr;
  if (!group || group.owner_id !== userId) {
    throw Object.assign(new Error('Group not found.'), { statusCode: 404 });
  }

  const { data: membership, error: memberErr } = await supabaseAdmin
    .from('team_members').select('role, status')
    .eq('team_id', teamId).eq('user_id', userId).maybeSingle();
  if (memberErr) throw memberErr;
  if (!membership || membership.status !== 'active' || membership.role !== 'owner') {
    throw Object.assign(new Error('You must be the owner of a workspace to add it as a branch.'), { statusCode: 403 });
  }
  // C1-L3: the group's plan (its branches, counting the one joining), not the selected workspace's.
  await assertGroupFeature(groupId, userId, 'groupDashboards', { write: true, alsoTeamId: teamId });

  if ((await require('./workspaceState').archivedWorkspaceIds()).has(teamId)) {
    throw fail('This branch is archived. Restore it from the Bin first.', 409);
  }
  await assertBranchRoom(groupId, userId, teamId);

  const write = (fields) => supabaseAdmin
    .from('teams')
    .update(fields)
    .eq('id', teamId)
    .select('id, name, parent_organization_id')
    .single();
  let { data, error } = await write({ parent_organization_id: groupId, removed_from_group_id: null, removed_from_group_at: null });
  if (error && COLUMN_MISSING.has(error.code)) ({ data, error } = await write({ parent_organization_id: groupId }));
  if (error) throw error;
  return data;
}

// Reversible, same as everything else in this product — a branch that
// leaves a group keeps every buyer, payment and document exactly as they
// were; only the roll-up stops counting it.
//
// Audit C1-M12: the BRANCH's current owner decides — the group owner while they still own it,
// and after its ownership moves, the new owner (who used to be unable to leave the group). A
// group owner who no longer owns the branch cannot.
async function detachBranch(userId, teamId) {
  const { data: team, error: teamErr } = await teamsSelect('id, parent_organization_id', 'archived_at',
    (q) => q.eq('id', teamId).maybeSingle());
  if (teamErr) throw teamErr;
  if (!team || !team.parent_organization_id) {
    throw Object.assign(new Error('This workspace is not part of a group.'), { statusCode: 404 });
  }
  if (!(await ownsBranchNow(userId, teamId))) {
    throw Object.assign(new Error('Group not found.'), { statusCode: 404 });
  }
  if (team.archived_at) throw fail('This branch is archived. Restore it from the Bin first.', 409);

  const write = (fields) => supabaseAdmin.from('teams').update(fields).eq('id', teamId);
  let { error } = await write({
    parent_organization_id: null,
    removed_from_group_id: team.parent_organization_id,
    removed_from_group_at: new Date().toISOString(),
  });
  if (error && COLUMN_MISSING.has(error.code)) ({ error } = await write({ parent_organization_id: null }));
  if (error) throw error;
  // A Branch Manager manages a branch: an invitation to be one has nothing left to lead to.
  const withdrawn = await withdrawInvitations(teamId, { managersOnly: true });
  return { id: teamId, parent_organization_id: null, invitations_withdrawn: withdrawn };
}

// ── Create, archive, restore (migrations/137) ──────────────────────────────
// A branch is a workspace like any other. Creating one here is the same three rows a person
// would have made by hand — the team, their owner membership, its settings — already linked to
// the group, written by one database function so a failure leaves none of them.

const LIMIT_TEXT = 120;
const BRANCH_EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const NEEDS_137 = 'Creating, archiving and restoring branches needs migrations/137_group_branches.sql. Apply it, then try again.';

// One typed line: spaces tidied, no control characters, not too long.
function typedLine(value, label) {
  const text = String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
  if (/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/.test(text)) {
    throw fail(`${label} has characters that cannot be shown. Type it again.`, 400);
  }
  if (text.length > LIMIT_TEXT) throw fail(`${label} is too long — ${LIMIT_TEXT} characters at most.`, 400);
  return text;
}

function readBranchInput(input = {}, ownerEmail = '') {
  const name = typedLine(input.name, 'The branch name');
  if (!name) throw fail('Give the branch a name.', 400);
  if (!/[\p{L}\p{N}]/u.test(name)) throw fail('The branch name needs at least one letter or number.', 400);
  const location = typedLine(input.location, 'The location') || null;
  const managerName = typedLine(input.manager_name, "The manager's name") || null;
  const managerEmail = String(input.manager_email || '').trim().toLowerCase() || null;
  if (managerName && !managerEmail) throw fail("Give the manager's email too, or leave their name empty.", 400);
  if (managerEmail && (!BRANCH_EMAIL.test(managerEmail) || managerEmail.length > 254)) {
    throw fail(`"${managerEmail.slice(0, 80)}" is not an email address.`, 400);
  }
  if (managerEmail && managerEmail === String(ownerEmail || '').toLowerCase()) {
    throw fail('That is your own address. You already own the branch — leave the manager fields empty.', 400);
  }
  const key = String(input.key || '').trim();
  return { name, location, managerName, managerEmail, key: /^[\w-]{8,100}$/.test(key) ? key : null };
}

const planName = (plan) => require('../config/plans').PLANS[plan]?.label || 'current';

function limitRefusal(allowance, used) {
  const message = allowance.max
    ? `Your ${planName(allowance.plan)} plan allows ${allowance.max} branches and this group has ${used}. Archive a branch, or contact Archta to move to a larger plan.`
    : `Your ${planName(allowance.plan)} plan does not include creating branches. Contact Archta to move to a larger plan.`;
  return entitlements.denialError({ allowed: false, code: 'plan_limit_reached', limit: 'branches', reason: 'limit',
    plan: allowance.plan, used, max: allowance.max, message });
}

// Throws when the group's plan has no room for one more live branch. → the allowance.
async function assertBranchRoom(groupId, ownerId, joiningTeamId = null) {
  const ids = (await controlledBranchIds(groupId, ownerId)).filter((id) => id !== joiningTeamId);
  // The first branch of a new group is judged on the workspace that is joining it.
  const allowance = await entitlements.groupAllowance(ids.length ? ids : [joiningTeamId], 'branches');
  if (!allowance) return { allowed: true, max: null, plan: null };
  if (!allowance.allowed) throw entitlements.denialError({ ...allowance, code: allowance.code || 'plan_feature_locked' });
  if (allowance.max !== null && ids.length >= allowance.max) throw limitRefusal(allowance, ids.length);
  return allowance;
}

// The company's own name and portal look, from the owner's longest-standing branch (else the
// workspace they are in). Buyers, units, payments, people and keys are not read at all.
async function branchDefaults(userId, groupId, currentOrgId) {
  const { data: rows, error } = await teamsSelect('id, created_at', 'archived_at', (q) => q.eq('parent_organization_id', groupId));
  if (error) throw error;
  const ids = (rows || []).filter((t) => !t.archived_at)
    .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at))).map((t) => t.id);
  if (currentOrgId) ids.push(currentOrgId);
  let sourceId = null;
  for (const id of ids) {
    if (await ownsBranchNow(userId, id)) { sourceId = id; break; }
  }

  let settings = null;
  if (sourceId) {
    const read = (columns) => supabaseAdmin.from('re_org_settings').select(columns).eq('organization_id', sourceId).maybeSingle();
    let result = await read('company_name, brand_display_name, brand_accent_color');
    if (result.error && COLUMN_MISSING.has(result.error.code)) result = await read('company_name');
    if (result.error) throw result.error;
    settings = result.data;
  }
  const { data: owner, error: ownerError } = await supabaseAdmin
    .from('users').select('company_name, brand_company_name').eq('id', userId).maybeSingle();
  if (ownerError) throw ownerError;
  return {
    sourceId,
    companyName: settings?.company_name || owner?.brand_company_name || owner?.company_name || null,
    brandName: settings?.brand_display_name || null,
    accent: settings?.brand_accent_color || null,
  };
}

// The logo is copied, never shared: changing or removing it in one branch leaves the other's.
// A logo is a default, so failing to copy it does not fail the branch.
async function copyLogo(sourceId, teamId) {
  if (!sourceId) return;
  try {
    const url = await require('./brandingService').resolveLogoUrl(sourceId);
    const copied = url ? await require('./documentStorage').copyTeamLogo(url, teamId) : null;
    if (!copied) return;
    const { error } = await supabaseAdmin.from('teams').update({ logo_url: copied.url }).eq('id', teamId);
    if (error) throw error;
  } catch (err) {
    console.warn('[group] the logo was not copied to the new branch:', err.message);
  }
}

async function createBranch({ userId, userEmail, currentOrgId, groupId, input }) {
  const wanted = readBranchInput(input, userEmail);

  const owned = await getGroupsOwnedBy(userId);
  const group = groupId ? owned.find((g) => g.id === groupId) : owned.length === 1 ? owned[0] : null;
  if (!group) throw fail(groupId ? 'Group not found.' : 'Choose the group this branch belongs to.', groupId ? 404 : 400);

  // The plan, before anything is written: the dashboard itself, then how many branches.
  const ids = await controlledBranchIds(group.id, userId);
  const judged = ids.length ? ids : [currentOrgId];
  const allowance = await entitlements.groupAllowance(judged, 'branches');
  if (!allowance) throw fail('Group not found.', 404);
  if (!allowance.allowed) throw entitlements.denialError({ ...allowance, code: allowance.code || 'plan_feature_locked' });

  // The invitation is checked now too, so a branch is not made for an invite that cannot be sent.
  if (wanted.managerEmail) {
    const manager = await branchesFeature(judged, 'branchManagers', { write: true });
    if (manager && !manager.allowed) throw entitlements.denialError({ ...manager, code: manager.code || 'plan_feature_locked' });
  }

  const defaults = await branchDefaults(userId, group.id, currentOrgId);
  const { MAX_WORKSPACES_PER_USER } = require('./permissions');
  const { data, error } = await supabaseAdmin.rpc('re_create_branch', {
    p_owner: userId, p_group: group.id, p_name: wanted.name, p_location: wanted.location,
    p_company_name: defaults.companyName, p_brand_name: defaults.brandName, p_accent: defaults.accent,
    p_key: wanted.key, p_max_branches: allowance.max, p_max_workspaces: MAX_WORKSPACES_PER_USER,
  });
  if (error) {
    if (['PGRST202', '42883'].includes(error.code)) throw fail(NEEDS_137, 503);
    const said = String(error.message || '');
    if (said === 'NEEDS_TEAM') {
      throw Object.assign(fail('Your own workspace is still a solo account. Turn it into a team first (Settings → Team & reps), then create the branch. Nothing was created.', 409), { code: 'needs_team' });
    }
    if (said === 'WORKSPACE_CAP') throw fail(`You already belong to ${MAX_WORKSPACES_PER_USER} workspaces, which is the maximum. Nothing was created.`, 409);
    if (said === 'DUPLICATE_NAME') throw fail(`This group already has a branch called "${wanted.name}".`, 409);
    if (said === 'GROUP_NOT_FOUND') throw fail('Group not found.', 404);
    if (said === 'BRANCH_LIMIT') {
      let used = allowance.max;
      try { ({ used } = JSON.parse(error.details || '{}')); } catch (_) { /* keep the ceiling */ }
      throw limitRefusal(allowance, used);
    }
    throw error;
  }

  if (data.created) await copyLogo(defaults.sourceId, data.team_id);
  return {
    created: Boolean(data.created),
    branch: { id: data.team_id, name: wanted.name, location: wanted.location, group_id: group.id },
    wanted,
  };
}

// The name as typed, kept on the waiting invitation. Cosmetic: never fails the invitation.
async function rememberInvitedName(memberId, name) {
  if (!name) return;
  const { error } = await supabaseAdmin.from('team_members').update({ invited_name: name }).eq('id', memberId);
  if (error) console.warn('[group] could not keep the invited name:', error.message);
}

// Every invitation still waiting on a workspace stops working. → how many.
async function withdrawInvitations(teamId, { managersOnly = false, memberId = null } = {}) {
  let query = supabaseAdmin.from('team_members').select('id, role, invited_role, invited_email')
    .eq('team_id', teamId).eq('status', 'invited');
  if (memberId) query = query.eq('id', memberId);
  const { data, error } = await query;
  if (error) throw error;
  const rows = (data || []).filter((m) => !managersOnly || (m.invited_role || m.role) === 'branch_manager');
  for (const row of rows) {
    const { error: writeError } = await withHashFallback((fields) => supabaseAdmin.from('team_members')
      .update(fields).eq('id', row.id).eq('team_id', teamId).eq('status', 'invited'),
    { status: 'removed', ...CLEARED_TOKEN_FIELDS, invite_expires_at: null });
    if (writeError) throw writeError;
  }
  return memberId ? rows[0] || null : rows.length;
}

async function revokeManagerInvitation(userId, teamId, memberId) {
  await controlledBranch(userId, teamId, { notInGroup: 'Branch not found.', notFound: 'Branch not found.' });
  const row = await withdrawInvitations(teamId, { managersOnly: true, memberId });
  if (!row) throw fail('No waiting invitation found.', 404);
  return { id: row.id, team_id: teamId, email: row.invited_email, status: 'revoked' };
}

async function archiveBranch(userId, teamId, currentOrgId) {
  const { team } = await controlledBranch(userId, teamId, { notInGroup: 'Branch not found.', notFound: 'Branch not found.' });
  if (teamId === currentOrgId) {
    throw fail('You are working in this branch now. Switch to another workspace, then archive it.', 409);
  }
  const { error } = await supabaseAdmin.from('teams')
    .update({ archived_at: new Date().toISOString(), archived_by: userId }).eq('id', teamId);
  if (error) {
    if (COLUMN_MISSING.has(error.code)) throw fail(NEEDS_137, 503);
    throw error;
  }
  const withdrawn = await withdrawInvitations(teamId);
  return { id: teamId, name: team.name, state: 'archived', invitations_withdrawn: withdrawn };
}

// The archived branches of this person's groups, for the Bin.
async function listArchivedBranches(userId) {
  const groups = await getGroupsOwnedBy(userId);
  if (!groups.length) return [];
  const { data, error } = await supabaseAdmin.from('teams')
    .select('id, name, location, parent_organization_id, archived_at')
    .in('parent_organization_id', groups.map((g) => g.id))
    .not('archived_at', 'is', null);
  if (error) {
    if (COLUMN_MISSING.has(error.code)) return [];
    throw error;
  }
  const owned = await stillOwned((data || []).map((t) => ({ team_id: t.id, owner_id: userId })));
  return (data || []).filter((t) => owned.has(t.id))
    .sort((a, b) => String(b.archived_at).localeCompare(String(a.archived_at)))
    .map((t) => ({ id: t.id, name: t.name, location: t.location || null, deleted_at: t.archived_at }));
}

async function restoreBranch(userId, teamId) {
  const branch = (await listArchivedBranches(userId)).find((b) => b.id === teamId);
  if (!branch) throw fail('No archived branch with that id.', 404);
  const { data: team, error } = await supabaseAdmin.from('teams').select('id, parent_organization_id').eq('id', teamId).maybeSingle();
  if (error) throw error;

  // Coming back takes a place. A plan that no longer includes branches does not hold what
  // already exists hostage; only a plan with a number of branches can be full.
  const ids = await controlledBranchIds(team.parent_organization_id, userId);
  const allowance = ids.length ? await entitlements.groupAllowance(ids, 'branches') : null;
  if (allowance?.allowed && allowance.max > 0 && ids.length >= allowance.max) throw limitRefusal(allowance, ids.length);

  const { error: writeError } = await supabaseAdmin.from('teams').update({ archived_at: null, archived_by: null }).eq('id', teamId);
  if (writeError) throw writeError;
  return { id: teamId, name: branch.name, state: 'active' };
}

// Each live branch with its location, who manages it, and whether an invitation is waiting.
async function withBranchState(branches, branchRows, now) {
  if (!branches.length) return branches;
  const read = (columns) => supabaseAdmin.from('team_members').select(columns)
    .in('team_id', branches.map((b) => b.branch_id)).in('status', ['active', 'invited']);
  const columns = 'id, team_id, role, invited_role, status, invited_email, invite_expires_at, joined_at, users(full_name, email)';
  let { data, error } = await read(`${columns}, invited_name`);
  if (error && COLUMN_MISSING.has(error.code)) ({ data, error } = await read(columns));
  if (error) throw error;

  return branches.map((branch) => {
    const managers = (data || []).filter((m) => m.team_id === branch.branch_id
      && (m.status === 'active' ? m.role : m.invited_role || m.role) === 'branch_manager');
    const joined = managers.find((m) => m.status === 'active');
    const waiting = managers.filter((m) => m.status === 'invited');
    const open = waiting.find((m) => inviteIsLive(m, now.getTime())) || waiting[0];
    const live = Boolean(open) && inviteIsLive(open, now.getTime());
    return {
      ...branch,
      location: branchRows.find((b) => b.id === branch.branch_id)?.location || null,
      state: !joined && live ? 'invitation_pending' : 'active',
      manager: joined ? { name: joined.users?.full_name || null, email: joined.users?.email || null } : null,
      invitation: open ? { member_id: open.id, email: open.invited_email, name: open.invited_name || null, expired: !live } : null,
    };
  });
}

// Branches taken out of these groups: named, so the owner can see where they went.
async function removedBranches(groupIds) {
  const { data, error } = await supabaseAdmin.from('teams')
    .select('id, name, parent_organization_id, removed_from_group_at')
    .in('removed_from_group_id', groupIds);
  if (error) {
    if (COLUMN_MISSING.has(error.code)) return [];
    throw error;
  }
  // One that has since joined a group again is that group's branch, not a removed one.
  return (data || []).filter((t) => !t.parent_organization_id)
    .map((t) => ({ branch_id: t.id, name: t.name, state: 'removed', removed_at: t.removed_from_group_at }));
}

// ── Branch managers (migrations/097) ─────────────────────────────────────
// A branch manager is an ordinary team_members row in ONE branch, invited
// through inviteService like every other role. These helpers only let the
// group owner do, from the group screen, what the branch's own owner can do
// from its team settings: invite into that branch, and configure a branch
// manager's toggles. Ownership is checked the same way every other group
// route checks it — parent_organizations.owner_id — never from the caller's
// currently selected workspace.
async function assertOwnsBranch(userId, teamId) {
  const { team } = await controlledBranch(userId, teamId, { notInGroup: 'Branch not found.', notFound: 'Branch not found.' });
  return team;
}

async function listBranchManagers(teamId) {
  const { branchToggleCatalog } = require('./permissions');
  const { data, error } = await supabaseAdmin
    .from('team_members')
    .select('id, status, invited_email, branch_permissions, users(id, email, full_name)')
    .eq('team_id', teamId)
    .or('role.eq.branch_manager,invited_role.eq.branch_manager')
    .neq('status', 'removed');
  if (error) throw error;
  return (data || []).map((m) => ({
    id: m.id,
    status: m.status,
    email: m.users?.email || m.invited_email,
    full_name: m.users?.full_name || null,
    permissions: branchToggleCatalog(m.branch_permissions),
  }));
}

// Merges the owner's edit over what is stored, after permissions.js has
// validated every key against the fixed whitelist. Only a branch_manager row
// in THIS team can be changed — the team id comes from the route, the row id
// from the body, and both must match.
async function setBranchManagerPermissions(teamId, memberId, input) {
  const { validateBranchToggles, branchToggleCatalog } = require('./permissions');
  const checked = validateBranchToggles(input);
  if (checked.error) throw Object.assign(new Error(checked.error), { statusCode: 400 });

  const { data: member, error: findErr } = await supabaseAdmin
    .from('team_members').select('id, role, invited_role, branch_permissions')
    .eq('id', memberId).eq('team_id', teamId).maybeSingle();
  if (findErr) throw findErr;
  if (!member || (member.role !== 'branch_manager' && member.invited_role !== 'branch_manager')) {
    throw Object.assign(new Error('Branch manager not found in this branch.'), { statusCode: 404 });
  }

  const before = member.branch_permissions || {};
  const next = { ...before, ...checked.value };
  const { error } = await supabaseAdmin
    .from('team_members').update({ branch_permissions: next })
    .eq('id', memberId).eq('team_id', teamId);
  if (error) throw error;
  return { id: memberId, before, after: next, permissions: branchToggleCatalog(next) };
}

module.exports = {
  readBranchInput, createBranch, rememberInvitedName, revokeManagerInvitation,
  archiveBranch, restoreBranch, listArchivedBranches,
  getGroupsOwnedBy, getDashboard, createGroup, attachBranch, detachBranch,
  getBranchesGrantedTo, grantBranchAccess, revokeBranchAccess, listBranchGrants,
  findGrantByToken, describeGrant, assertGrantForRegistration, acceptGrant, revokeInvitation,
  assertOwnsBranch, listBranchManagers, setBranchManagerPermissions,
  assertGroupFeature, stillOwned,
};
