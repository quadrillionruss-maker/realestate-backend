-- ============================================================
-- CREATE BRANCH — a group owner makes a new branch from the group dashboard, and a branch
-- can be archived or removed from its group without losing anything.
--
-- A branch is what it always was (migrations/021): an ordinary `teams` row whose own id is its
-- organization_id, pointed at a group by parent_organization_id, owned through team_members.
-- Nothing here adds a second ownership or membership system.
--
--   teams.location               free text, optional ("Abuja", "Lekki office").
--   teams.archived_at / _by      the branch is archived: out of the group roll-up and the
--                                workspace switcher, every row of it kept. Cleared by restore.
--   teams.removed_from_group_id  the group a branch was removed from, so the dashboard can still
--        / removed_from_group_at name it as "Removed from group". No figures are read for it.
--   teams.creation_key           the browser's key for one "Create branch" submission, so a
--                                double click makes one branch.
--   team_members.invited_name    the manager's name as the owner typed it, shown while the
--                                invitation is waiting. The account's own name replaces it.
--
--   re_create_branch(...)        the branch, its owner membership and its settings row in ONE
--                                transaction, under a lock on the owner: no team without an
--                                owner, no half-made branch. It refuses
--                                  GROUP_NOT_FOUND   not a group of this person's
--                                  NEEDS_TEAM        the owner is still a solo account: a first
--                                                    membership would hide their own workspace
--                                  WORKSPACE_CAP     the per-person workspace limit
--                                  BRANCH_LIMIT      the plan's branch limit (passed in by the
--                                                    server, which decides it; null = none)
--                                  DUPLICATE_NAME    a live branch of the group has the name
--
-- No table is added, so there is nothing to classify in src/config/appendOnlyTables.js and
-- nothing for admin_wipe_organization or the erasure functions to change; nothing has to run
-- last. Idempotent. SECURITY INVOKER, service_role only, checked below with
-- has_function_privilege. Run after 136.
-- ============================================================

alter table public.teams add column if not exists location text;
alter table public.teams add column if not exists archived_at timestamptz;
alter table public.teams add column if not exists archived_by uuid references public.users(id) on delete set null;
alter table public.teams add column if not exists removed_from_group_id uuid
  references public.parent_organizations(id) on delete set null;
alter table public.teams add column if not exists removed_from_group_at timestamptz;
alter table public.teams add column if not exists creation_key text;
alter table public.team_members add column if not exists invited_name text;

create unique index if not exists uniq_teams_owner_creation_key
  on public.teams (owner_id, creation_key) where creation_key is not null;

create or replace function public.re_create_branch(
  p_owner uuid,
  p_group uuid,
  p_name text,
  p_location text,
  p_company_name text,
  p_brand_name text,
  p_accent text,
  p_key text,
  p_max_branches integer,
  p_max_workspaces integer
)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_team uuid;
  v_used integer;
begin
  -- One submission at a time for this owner: the checks below and the insert are one step.
  perform pg_advisory_xact_lock(hashtextextended('re_create_branch:' || p_owner::text, 0));

  if not exists (select 1 from parent_organizations g where g.id = p_group and g.owner_id = p_owner) then
    raise exception 'GROUP_NOT_FOUND' using errcode = 'P0001';
  end if;

  if p_key is not null then
    select id into v_team from teams where owner_id = p_owner and creation_key = p_key;
    if v_team is not null then
      return jsonb_build_object('created', false, 'team_id', v_team);
    end if;
  end if;

  if not exists (select 1 from team_members where user_id = p_owner and status = 'active') then
    raise exception 'NEEDS_TEAM' using errcode = 'P0001';
  end if;

  if p_max_workspaces is not null then
    select count(*) into v_used from team_members where user_id = p_owner and status = 'active';
    if v_used >= p_max_workspaces then
      raise exception 'WORKSPACE_CAP' using errcode = 'P0001';
    end if;
  end if;

  if p_max_branches is not null then
    select count(*) into v_used from teams where parent_organization_id = p_group and archived_at is null;
    if v_used >= p_max_branches then
      raise exception 'BRANCH_LIMIT' using errcode = 'P0001',
        detail = jsonb_build_object('used', v_used, 'max', p_max_branches)::text;
    end if;
  end if;

  if exists (select 1 from teams
              where parent_organization_id = p_group and archived_at is null
                and lower(name) = lower(p_name)) then
    raise exception 'DUPLICATE_NAME' using errcode = 'P0001';
  end if;

  insert into teams (name, owner_id, parent_organization_id, location, creation_key)
  values (p_name, p_owner, p_group, p_location, p_key)
  returning id into v_team;

  insert into team_members (team_id, user_id, role, status)
  values (v_team, p_owner, 'owner', 'active');

  insert into re_org_settings (organization_id, company_name, brand_display_name, brand_accent_color)
  values (v_team, p_company_name, p_brand_name, p_accent);

  return jsonb_build_object('created', true, 'team_id', v_team);
end $$;

-- Guarded for a database without the Supabase roles; on Supabase all three exist.
do $$
declare
  f constant text := 'public.re_create_branch(uuid, uuid, text, text, text, text, text, text, integer, integer)';
  r text;
begin
  execute 'revoke all on function ' || f || ' from public';
  foreach r in array array['anon', 'authenticated'] loop
    if not exists (select 1 from pg_roles where rolname = r) then continue; end if;
    execute format('revoke all on function %s from %I', f, r);
    if has_function_privilege(r, f, 'execute') then
      raise exception 'migration 137: % can execute re_create_branch. Nothing was changed.', r;
    end if;
  end loop;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    execute 'grant execute on function ' || f || ' to service_role';
    if not has_function_privilege('service_role', f, 'execute') then
      raise exception 'migration 137: service_role cannot execute re_create_branch';
    end if;
  end if;
end $$;

-- Self-registers in the migrations ledger (migrations/082).
insert into schema_migrations (filename) values ('137_group_branches.sql')
  on conflict (filename) do nothing;
