-- ============================================================
-- Branch access by link. Extends 093_branch_access_grants.sql.
--
-- A group owner used to name an email address and whichever account held it was given read
-- access at once. Sign-up verifies no email, so somebody who registered the address first
-- received the access. Now the owner creates a PENDING row holding a seven-day token, and
-- only opening that link turns it into access: the same rules as a team invitation
-- (utils/invites.js, groupService.js).
--
-- Existing grants are left exactly as they are: every one is 'active' with its account.
--
-- Safe to re-run.
-- ============================================================

-- A pending invitation has no account yet.
alter table re_branch_access_grants alter column user_id drop not null;

alter table re_branch_access_grants add column if not exists invited_email text;
alter table re_branch_access_grants add column if not exists invite_token text;
alter table re_branch_access_grants add column if not exists invite_expires_at timestamptz;

alter table re_branch_access_grants drop constraint if exists re_branch_access_grants_status_check;
alter table re_branch_access_grants add constraint re_branch_access_grants_status_check
  check (status in ('invited', 'active', 'revoked'));

-- Access always names the account that holds it, whatever the application does.
alter table re_branch_access_grants drop constraint if exists re_branch_access_grants_holder_check;
alter table re_branch_access_grants add constraint re_branch_access_grants_holder_check
  check (status <> 'active' or user_id is not null);

create unique index if not exists uniq_re_branch_access_invite_token
  on re_branch_access_grants(invite_token) where invite_token is not null;
-- One waiting invitation per address per branch: inviting again replaces its token.
create unique index if not exists uniq_re_branch_access_invite_email
  on re_branch_access_grants(team_id, invited_email) where status = 'invited';

insert into schema_migrations (filename) values ('121_branch_access_links.sql')
  on conflict (filename) do nothing;
