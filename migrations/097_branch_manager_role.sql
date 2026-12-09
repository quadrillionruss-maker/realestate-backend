-- ============================================================
-- BRANCH MANAGER — a sixth team role, for a branch inside a group
--
-- A group (migrations/021) is several branch workspaces, each an ordinary
-- `teams` row whose id is its own organization_id. A branch manager is a
-- FULL member of exactly one such branch — a team_members row, invited and
-- accepted through src/services/inviteService.js like every other role —
-- not a read-only re_branch_access_grants row (migrations/093). Because
-- every query in the API filters on that one branch's organization_id,
-- membership is the isolation: nothing here can reach another branch, the
-- group dashboard (keyed by parent_organizations.owner_id), or any
-- organisation-wide setting.
--
-- What a branch manager may do is decided in src/services/permissions.js
-- alone: a fixed base set, plus a fixed whitelist of toggles the owner turns
-- on or off per manager. `branch_permissions` stores only those toggles'
-- booleans; unknown keys are ignored when read, and no toggle can name an
-- action outside the whitelist, so nothing written here can widen access
-- beyond what permissions.js allows. Null/absent keys fall back to the
-- whitelist's own conservative defaults.
--
-- Constraint changes follow migrations/016's shape: drop-if-exists → add.
-- Every existing value stays valid, so no backfill is needed.
--
-- Safe to re-run.
-- ============================================================

alter table team_members drop constraint if exists team_members_role_check;
alter table team_members
  add constraint team_members_role_check
  check (role in ('owner','sales_director','sales_rep','collections','documentation','branch_manager'));

alter table team_members drop constraint if exists team_members_invited_role_check;
alter table team_members
  add constraint team_members_invited_role_check
  check (invited_role is null or invited_role in
    ('owner','sales_director','sales_rep','collections','documentation','branch_manager'));

alter table team_members
  add column if not exists branch_permissions jsonb not null default '{}'::jsonb;

alter table team_members drop constraint if exists team_members_branch_permissions_object;
alter table team_members
  add constraint team_members_branch_permissions_object
  check (jsonb_typeof(branch_permissions) = 'object');

-- Self-registers in the migrations ledger (migrations/082).
insert into schema_migrations (filename) values ('097_branch_manager_role.sql')
  on conflict (filename) do nothing;
