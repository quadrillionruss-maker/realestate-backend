// routes/group.js — the group owner's consolidated view across branches.
//
// Deliberately NOT scoped by req.orgId/orgContext the way every other route
// in this file is: a group spans several organization_id values by design,
// and "which branches" is answered by parent_organizations.owner_id, not by
// whichever single workspace this browser happens to be switched into right
// now. req.userId (set by orgContext from the same authenticated user) is
// what every handler here actually keys off.
const express = require('express');
const { requirePermission } = require('../middleware/rbac');
const { requireFeature } = require('../middleware/entitlements');
const group = require('../services/groupService');
const invites = require('../services/inviteService');
const auth = require('../services/authService');
const { audit } = require('../services/auditService');
const { ROLE_LABELS } = require('../services/permissions');
const router = express.Router();

// Branch-manager actions taken from the group screen are recorded in the
// BRANCH's own audit log — that is the workspace whose team changed — not in
// whichever workspace the group owner's browser happens to be switched into.
function auditInBranch(req, teamId, entry) {
  return audit({
    orgId: teamId, userId: req.userId, user: req.user,
    headers: req.headers, ip: req.ip, socket: req.socket,
  }, entry);
}

// A caller who owns no group and holds no branch grant gets an honest "you
// don't have one" rather than a 403 — this isn't a permission the caller
// lacks, it's a concept that simply doesn't apply to most people, same as
// `workspaces` on GET /auth/me being empty for a solo account. Owner and
// grantee share this one route; group.getDashboard decides which, if either,
// applies and the response's own is_group_owner/is_branch_viewer say which.
router.get('/dashboard', async (req, res, next) => {
  try {
    // The consolidated view is the enterprise feature, checked against each GROUP's plan inside
    // getDashboard (audit C1-L3) — never the workspace this browser has selected. Asked AFTER the
    // lookup so a person with no group (almost everybody) still gets the empty answer the sidebar
    // relies on instead of a 403 — and so each branch's own data, which is never gated, is untouched.
    const dashboard = await group.getDashboard(req.userId);
    if (!dashboard) {
      return res.json({ is_group_owner: false, is_branch_viewer: false, groups: [], branches: [], totals: null });
    }
    res.json(dashboard);
  } catch (e) { next(e); }
});

// Creating and reshaping a group is owner-level by nature — the same person
// who could turn their own solo workspace into a team is the one who may
// fold that workspace into (or out of) a group above it.
router.post('/', requirePermission('group.manage'), requireFeature('groupDashboards'), async (req, res, next) => {
  try {
    const created = await group.createGroup(req.userId, req.body?.name);
    res.status(201).json(created);
  } catch (e) { next(e); }
});

// Group-scoped writes below check the GROUP's plan inside groupService (audit C1-L3), after the
// caller's control of the group and branch is established — not the selected workspace's plan.
// Create a branch (migrations/137): a new workspace, owned by the caller and already in their
// group, and — when an email is given — the ordinary team invitation to manage it. The branch
// is kept if the invitation fails, and the answer says so: it can be sent again.
router.post('/branches/new', requirePermission('group.manage'), async (req, res, next) => {
  try {
    const result = await group.createBranch({
      userId: req.userId, userEmail: req.user.email, currentOrgId: req.orgId,
      groupId: req.body?.group_id, input: req.body || {},
    });
    const { branch, wanted, created } = result;
    if (!created) return res.status(200).json({ branch, created: false });

    await auditInBranch(req, branch.id, {
      action: 'group.branch_created',
      entityType: 'teams',
      entityId: branch.id,
      summary: `Branch "${branch.name}" created from the group dashboard`,
      metadata: { group_id: branch.group_id, location: branch.location },
    });

    let invitation = null;
    let inviteError = null;
    if (wanted.managerEmail) {
      try {
        const sent = await invites.createInvite({
          orgId: branch.id, inviterRole: 'owner', inviterUserId: req.userId, inviterEmail: req.user.email,
          email: auth.normalizeEmail(wanted.managerEmail), role: 'branch_manager', teamName: branch.name,
        });
        await group.rememberInvitedName(sent.member.id, wanted.managerName);
        invitation = { member_id: sent.member.id, email: wanted.managerEmail, emailed: sent.emailed, invite_url: sent.invite_url };
        await auditInBranch(req, branch.id, {
          action: 'team.invited',
          entityType: 'team_members',
          entityId: sent.member.id,
          summary: `Invited ${wanted.managerEmail} as ${ROLE_LABELS.branch_manager} from the group dashboard`,
          metadata: { email: wanted.managerEmail, role: 'branch_manager', emailed: sent.emailed, via: 'group' },
        });
      } catch (err) {
        console.warn('[group] the branch was made but its manager invitation was not:', err.message);
        inviteError = err.statusCode && err.statusCode < 500 ? err.message : 'The invitation could not be sent. Try again from the branch.';
      }
    }
    res.status(201).json({ branch, created: true, invitation, invite_error: inviteError });
  } catch (e) { next(e); }
});

router.post('/branches/:teamId/archive', requirePermission('group.manage'), async (req, res, next) => {
  try {
    const result = await group.archiveBranch(req.userId, req.params.teamId, req.orgId);
    await auditInBranch(req, req.params.teamId, {
      action: 'group.branch_archived',
      entityType: 'teams',
      entityId: req.params.teamId,
      summary: `Branch "${result.name}" archived from the group dashboard`,
      metadata: { invitations_withdrawn: result.invitations_withdrawn },
    });
    res.json(result);
  } catch (e) { next(e); }
});

// The group owner withdrawing a manager invitation nobody has opened.
router.delete('/branches/:teamId/invitations/:memberId', requirePermission('group.manage'), async (req, res, next) => {
  try {
    const result = await group.revokeManagerInvitation(req.userId, req.params.teamId, req.params.memberId);
    await auditInBranch(req, req.params.teamId, {
      action: 'team.invite_withdrawn',
      entityType: 'team_members',
      entityId: result.id,
      summary: `Withdrew the ${ROLE_LABELS.branch_manager} invitation to ${result.email}`,
      metadata: { email: result.email, via: 'group' },
    });
    res.json(result);
  } catch (e) { next(e); }
});

router.post('/branches', requirePermission('group.manage'), async (req, res, next) => {
  try {
    const { group_id: groupId, team_id: teamId } = req.body || {};
    if (!groupId || !teamId) {
      return res.status(400).json({ error: 'group_id and team_id are required.' });
    }
    const branch = await group.attachBranch(req.userId, groupId, teamId);
    res.json(branch);
  } catch (e) { next(e); }
});

router.delete('/branches/:teamId', requirePermission('group.manage'), async (req, res, next) => {
  try {
    const result = await group.detachBranch(req.userId, req.params.teamId);
    await auditInBranch(req, req.params.teamId, {
      action: 'group.branch_removed',
      entityType: 'teams',
      entityId: req.params.teamId,
      summary: 'This workspace was removed from its group. Its records and members are unchanged.',
      metadata: { invitations_withdrawn: result.invitations_withdrawn },
    });
    res.json(result);
  } catch (e) { next(e); }
});

// Per-user branch access — a group owner handing one named person read
// access to one named branch's numbers, without making them a member of
// that branch's own team_members. Same owner-level gate as every other
// group-shaping route above.
router.get('/access', requirePermission('group.manage'), async (req, res, next) => {
  try {
    res.json(await group.listBranchGrants(req.userId));
  } catch (e) { next(e); }
});

router.post('/branches/:teamId/access', requirePermission('group.manage'), async (req, res, next) => {
  try {
    const { user_id: userId, email } = req.body || {};
    if (!userId && !email) return res.status(400).json({ error: 'user_id or email is required.' });
    const grant = await group.grantBranchAccess(req.userId, req.params.teamId, { userId, email }, { orgId: req.orgId });
    const invited = grant.status === 'invited';
    auditInBranch(req, req.params.teamId, {
      action: invited ? 'group.access_invited' : 'group.access_granted',
      entityType: 're_branch_access_grants',
      entityId: grant.id,
      summary: invited
        ? `Sent ${grant.invited_email} a link for read access to this branch's figures`
        : "Gave an account read access to this branch's figures",
      metadata: invited ? { email: grant.invited_email, emailed: grant.emailed } : { user_id: grant.user_id },
    });
    res.status(201).json(grant);
  } catch (e) { next(e); }
});

router.delete('/access/invitations/:grantId', requirePermission('group.manage'), async (req, res, next) => {
  try {
    res.json(await group.revokeInvitation(req.userId, req.params.grantId));
  } catch (e) { next(e); }
});

router.delete('/branches/:teamId/access/:userId', requirePermission('group.manage'), async (req, res, next) => {
  try {
    const result = await group.revokeBranchAccess(req.userId, req.params.teamId, req.params.userId);
    res.json(result);
  } catch (e) { next(e); }
});

// ── Branch managers (migrations/097) ─────────────────────────────────────
// The group owner (MD) inviting into a specific branch — a full team invite
// through inviteService, the same seven-day link, pending row, claim at
// registration and ten-workspace cap as any other. Acts as that branch's
// owner, which group ownership already implies (attachBranch requires the
// group owner to own each branch they fold in).
router.post('/branches/:teamId/invite', requirePermission('group.manage'), async (req, res, next) => {
  try {
    const team = await group.assertOwnsBranch(req.userId, req.params.teamId);
    await group.assertGroupFeature(team.parent_organization_id, req.userId, 'groupDashboards', { write: true });
    const email = auth.normalizeEmail(req.body?.email);
    if (!email) return res.status(400).json({ error: 'email is required' });

    const result = await invites.createInvite({
      orgId: team.id,
      inviterRole: 'owner',
      inviterUserId: req.userId,
      inviterEmail: req.user.email,
      email,
      role: req.body?.role || 'branch_manager',
      teamName: team.name,
    });

    auditInBranch(req, team.id, {
      action: 'team.invited',
      entityType: 'team_members',
      entityId: result.member.id,
      summary: `Invited ${email} as ${ROLE_LABELS[result.invited_role] || result.invited_role} from the group dashboard`,
      metadata: { email, role: result.invited_role, emailed: result.emailed, via: 'group' },
    });
    res.status(201).json(result);
  } catch (e) { next(e); }
});

router.get('/branches/:teamId/managers', requirePermission('group.manage'), async (req, res, next) => {
  try {
    const team = await group.assertOwnsBranch(req.userId, req.params.teamId);
    res.json({ branch_id: team.id, branch_name: team.name, managers: await group.listBranchManagers(team.id) });
  } catch (e) { next(e); }
});

router.patch('/branches/:teamId/managers/:memberId', requirePermission('group.manage'), async (req, res, next) => {
  try {
    const team = await group.assertOwnsBranch(req.userId, req.params.teamId);
    await group.assertGroupFeature(team.parent_organization_id, req.userId, 'groupDashboards', { write: true });
    const result = await group.setBranchManagerPermissions(team.id, req.params.memberId, req.body?.permissions);
    auditInBranch(req, team.id, {
      action: 'team.branch_permissions_updated',
      entityType: 'team_members',
      entityId: req.params.memberId,
      summary: 'Branch Manager permissions updated from the group dashboard',
      metadata: { before: result.before, after: result.after },
    });
    res.json({ id: result.id, permissions: result.permissions });
  } catch (e) { next(e); }
});

module.exports = router;
