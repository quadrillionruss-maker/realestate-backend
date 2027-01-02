# Create branch: what exists today and what is reused

Written 2026-12-27, before any code was changed. Read from `migrations/021, 093, 097, 111, 121, 130, 134`,
`routes/group.js`, `services/groupService.js`, `services/inviteService.js`, `middleware/auth.js`,
`routes/settings.js` (team), `services/permissions.js`, `services/entitlements.js`, `config/plans.js`,
`services/brandingService.js`, `services/softDelete.js`, `services/adminService.js`.

## How it works today

- **Group**: a `parent_organizations` row with `owner_id`. Ownership of the group is checked by id, not by the
  permission matrix.
- **Branch**: an ordinary `teams` row with `parent_organization_id`. Its `organization_id` is its own id, so its
  data is isolated by the same filter as every other workspace.
- **Control of a branch**: the group owner must ALSO hold an active `owner` row in that branch's `team_members`
  (`groupService.controlledBranch` / `stillOwned`).
- **Membership**: `team_members`, picked per request by `X-Workspace-Id` in `middleware/auth.js`.
- **Invitations**: `inviteService.createInvite` (hashed token, 7 days, ten-workspace cap, staff limit,
  `branchManagers` plan feature, "must be a branch" for the Branch Manager role). Accepted by
  `acceptInvite` or at registration; cancelled by setting the pending row to `removed` and clearing the token.
- **Permissions**: `permissions.js` only. Group actions are `group.manage` (owner). Branch Manager is base set
  plus toggles, never anything group-wide.
- **Plan**: `groupDashboards` and `branchManagers` are Enterprise (pilot has everything). A group's plan is its
  branches' (`groupService.branchesFeature`). There is **no** limit on the number of branches today.

## What Create branch reuses

| Need | Existing mechanism |
|---|---|
| The branch | a `teams` row linked by `parent_organization_id`, same as Add branch |
| Ownership | an active `owner` row in `team_members` for the group owner |
| Who may create | `group.manage` plus `parent_organizations.owner_id` |
| Plan | `entitlements` through `groupService.assertGroupFeature`; the branch limit is a new value in `config/plans.js` |
| Manager invitation | `inviteService.createInvite`, role `branch_manager`, unchanged rules |
| Revoke | the same "pending row becomes removed, token cleared" that Settings uses |
| Company name, portal brand | the branch's own `re_org_settings` row |
| Audit | `auditService.audit` |
| Archive / restore | the existing Bin screen and `routes/recycle.js` |

**No second ownership, membership or permission system is needed.** Nothing is added to the permission matrix.

## What is new (needs migration 137)

- `teams`: `location`, `archived_at`, `archived_by`, `removed_from_group_id`, `removed_from_group_at`,
  `creation_key` (double-click protection).
- `team_members.invited_name` (the manager's name, if given).
- `re_create_branch()`: team, owner membership and settings row in one transaction, under a per-owner lock.

## Traps found while reading, and how each is handled

1. **A solo owner who got a team membership would lose sight of their solo data.** `middleware/auth.js` never
   selects the personal workspace while any membership exists. So Create branch requires the owner to have turned
   their own workspace into a team first, and the database function refuses otherwise.
2. **Ten workspaces per person** already applies to everyone, so it also caps branches (your own workspace counts).
3. **A workspace with no plan row is a pilot** (everything unlocked). A new branch has no row, like any new
   workspace. So that such a branch cannot keep a downgraded group creating branches, group *changes* are judged
   on the branches that do have a plan row, when any has one.
4. **A copied logo must be a copied file.** Replacing a logo deletes the old file, so pointing the branch at the
   source's file would break the branch's logo later.
