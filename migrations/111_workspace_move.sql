-- ============================================================
-- SOLO → TEAM: move EVERY row, in one transaction, or move none
--
-- ── THE PROBLEM ────────────────────────────────────────────────────────────
-- A solo workspace is addressed by the user's own id; a team by the team's. So
-- converting one rewrites organization_id everywhere. POST /settings/team did that
-- from Node, one PostgREST call per table, over a hand-written list
-- (ORG_SCOPED_TABLES) of 15 tables. Two defects:
--   1. 67 tables carry organization_id. The other 52 — escrow, messages,
--      activities, hardship and financing requests, legal cases, handover, the
--      decision ledger, AI conversations, reconciliation, approvals, campaigns,
--      community, contractors, referrals, settings keyed by the old id… — stayed
--      behind under an id nobody is a member of any more. The rows survive; the
--      screens go blank.
--   2. Each table was its own request, and an error on one was recorded in a
--      `failed` list and skipped. A conversion could be half done, with no way
--      back, and the caller still got a 201.
--
-- ── WHAT THIS ADDS ─────────────────────────────────────────────────────────
-- re_move_workspace(from, to)        the mover. Introspects pg_catalog for every
--                                    base table with an organization_id column — it
--                                    names none — and moves them all, parents before
--                                    children (foreign-key depth), in the caller's
--                                    transaction. Any failure raises and undoes all of
--                                    it. Refuses a target that already holds rows, so
--                                    it can never merge two workspaces. Internal:
--                                    executable by nobody but its owner.
-- re_convert_solo_to_team(user,name,logo)
--                                    the one thing the API may call. Creates the team
--                                    and the owner's membership, calls the mover for
--                                    THAT user's own solo workspace only, and sets the
--                                    company name — all one transaction. A leaked key
--                                    can convert a user who has no team; it cannot
--                                    point rows at an arbitrary id.
-- re_escrow_release_guard            amended, see below.
--
-- ── WHAT IS NOT MOVED, ON PURPOSE ──────────────────────────────────────────
--   re_admin_actions.target_org_id  an operator's trace of what was done to a
--                                   workspace; it is a record, not workspace data
--   teams, team_members, users, parent_organizations, re_branch_access_grants
--                                   identity and group structure, not workspace data
--   re_cron_runs, re_processed_whatsapp_messages, re_sentiment_cache,
--   re_campaign_deliveries, re_joint_sale_parties
--                                   no organization_id of their own (global, or
--                                   reached through their parent row)
-- schema.test.js lists exactly these and fails if a table with organization_id is
-- ever not covered, or a new table without one is not classified.
--
-- ── THE ESCROW GUARD ───────────────────────────────────────────────────────
-- migrations/096 makes a release's organization_id immutable, which is right and
-- would have made a workspace with escrow impossible to convert. It is amended to
-- allow a change of organization_id only when BOTH hold: the mover has switched on
-- the transaction-local flag archta.workspace_move, and the release's holding is
-- already in the new organization (the mover goes parents first). Anything else
-- still raises ESCROW_RELEASE_IMMUTABLE. The flag is a GUC that PostgREST cannot
-- set (set_config is not exposed); it is off again before the function returns.
--
-- ── IT CHECKS ITSELF ───────────────────────────────────────────────────────
-- After granting, the migration asks the database (has_function_privilege) and
-- RAISES if PUBLIC, anon or authenticated can execute either function, if
-- service_role can execute the mover, or cannot execute the converter. A failed
-- run changes nothing.
--
-- Safe to re-run.
-- ============================================================

-- ── The escrow release guard: 096's, plus the one narrow exception ──────────
create or replace function re_escrow_release_guard()
returns trigger
language plpgsql
as $$
declare
  v_moving boolean := coalesce(current_setting('archta.workspace_move', true), '') = 'on';
begin
  if tg_op = 'INSERT' then
    perform 1 from re_escrow_holdings
     where id = new.holding_id and organization_id = new.organization_id;
    if not found then
      raise exception 'ESCROW_HOLDING_NOT_IN_ORG' using errcode = 'P0001';
    end if;
    return new;
  end if;

  -- A workspace move changes organization_id and nothing else, and only to the
  -- organization the release's holding is already in.
  if new.organization_id is distinct from old.organization_id then
    if not v_moving then
      raise exception 'ESCROW_RELEASE_IMMUTABLE' using errcode = 'P0001';
    end if;
    perform 1 from re_escrow_holdings
     where id = new.holding_id and organization_id = new.organization_id;
    if not found then
      raise exception 'ESCROW_HOLDING_NOT_IN_ORG' using errcode = 'P0001';
    end if;
  end if;

  if new.holding_id is distinct from old.holding_id
     or new.amount is distinct from old.amount
     or new.released_on is distinct from old.released_on
     or new.recipient is distinct from old.recipient
     or new.reference is distinct from old.reference
     or new.notes is distinct from old.notes
     or new.recorded_by is distinct from old.recorded_by
     or new.created_at is distinct from old.created_at then
    raise exception 'ESCROW_RELEASE_IMMUTABLE' using errcode = 'P0001';
  end if;

  if old.voided_at is not null and (
       new.voided_at is distinct from old.voided_at
       or new.void_reason is distinct from old.void_reason
       or new.voided_by is distinct from old.voided_by) then
    raise exception 'ESCROW_RELEASE_ALREADY_VOIDED' using errcode = 'P0001';
  end if;

  return new;
end;
$$;

-- ── The mover ───────────────────────────────────────────────────────────────
create or replace function re_move_workspace(p_from uuid, p_to uuid)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  t text;
  n bigint;
  total bigint := 0;
  checked integer := 0;
  occupied boolean;
  counts jsonb := '{}'::jsonb;
  tables text[];
begin
  if p_from is null or p_to is null then
    raise exception 'WORKSPACE_MOVE_NULL' using errcode = 'P0001';
  end if;
  if p_from = p_to then
    raise exception 'WORKSPACE_MOVE_SAME' using errcode = 'P0001';
  end if;

  -- One move per source at a time: a second click waits, then finds nothing.
  perform pg_advisory_xact_lock(hashtextextended('re_move_workspace:' || p_from::text, 0));

  -- Every base table in public with an organization_id column, parents before
  -- children by foreign-key depth (a self reference is ignored; the depth is capped
  -- so a cycle cannot loop). Not a list anybody maintains.
  select array_agg(relname order by depth, relname) into tables from (
    with recursive org_tables as (
      select c.oid, c.relname
        from pg_class c
        join pg_namespace ns on ns.oid = c.relnamespace
        join pg_attribute a on a.attrelid = c.oid and a.attname = 'organization_id' and not a.attisdropped
       where ns.nspname = 'public' and c.relkind in ('r', 'p')
    ),
    edges as (
      select k.conrelid as child, k.confrelid as parent
        from pg_constraint k
       where k.contype = 'f' and k.conrelid <> k.confrelid
         and k.conrelid in (select oid from org_tables)
         and k.confrelid in (select oid from org_tables)
    ),
    walk(oid, depth) as (
      select oid, 0 from org_tables
      union all
      select e.child, w.depth + 1 from edges e join walk w on w.oid = e.parent where w.depth < 25
    )
    select o.relname, max(w.depth) as depth
      from org_tables o join walk w on w.oid = o.oid
     group by o.relname
  ) ordered;

  if tables is null or array_length(tables, 1) < 1 then
    raise exception 'WORKSPACE_MOVE_NO_TABLES: no table with organization_id found' using errcode = 'P0001';
  end if;

  -- Never merge two workspaces: the target must be empty everywhere.
  foreach t in array tables loop
    execute format('select exists (select 1 from public.%I where organization_id = $1)', t) into occupied using p_to;
    if occupied then
      raise exception 'WORKSPACE_MOVE_TARGET_NOT_EMPTY: % already holds rows in %', p_to, t using errcode = 'P0001';
    end if;
  end loop;

  perform set_config('archta.workspace_move', 'on', true);

  foreach t in array tables loop
    execute format('update public.%I set organization_id = $1 where organization_id = $2', t) using p_to, p_from;
    get diagnostics n = row_count;
    checked := checked + 1;
    if n > 0 then
      counts := counts || jsonb_build_object(t, n);
      total := total + n;
    end if;
  end loop;

  perform set_config('archta.workspace_move', 'off', true);

  return jsonb_build_object('moved', counts, 'rows', total, 'tables_checked', checked);
end;
$$;

-- ── The converter ───────────────────────────────────────────────────────────
create or replace function re_convert_solo_to_team(p_user uuid, p_name text, p_logo_url text default null)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_team uuid;
  v_name text := btrim(coalesce(p_name, ''));
  v_move jsonb;
begin
  if p_user is null or v_name = '' then
    raise exception 'TEAM_CONVERT_BAD_INPUT' using errcode = 'P0001';
  end if;
  perform 1 from users where id = p_user;
  if not found then raise exception 'TEAM_CONVERT_NO_SUCH_USER' using errcode = 'P0002'; end if;

  perform pg_advisory_xact_lock(hashtextextended('re_convert_solo_to_team:' || p_user::text, 0));

  -- The same rule the route states: only a workspace that is not already a team
  -- (an active membership is what makes the caller's workspace a team).
  perform 1 from team_members where user_id = p_user and status = 'active';
  if found then raise exception 'TEAM_ALREADY_EXISTS' using errcode = 'P0001'; end if;

  insert into teams (name, owner_id, logo_url) values (v_name, p_user, p_logo_url) returning id into v_team;
  insert into team_members (team_id, user_id, role, status) values (v_team, p_user, 'owner', 'active');

  v_move := re_move_workspace(p_user, v_team);

  -- The settings row moved with everything else (it is keyed by organization_id);
  -- this sets the company name on it, creating it if the workspace never had one.
  insert into re_org_settings (organization_id, company_name) values (v_team, v_name)
    on conflict (organization_id) do update set company_name = excluded.company_name;

  return jsonb_build_object('team_id', v_team, 'moved', v_move->'moved', 'rows', v_move->'rows', 'tables_checked', v_move->'tables_checked');
end;
$$;

-- ── Who may run them, and proof ─────────────────────────────────────────────
do $$
declare
  r text;
begin
  if not exists (select 1 from pg_roles where rolname = 'service_role') then
    raise notice 'service_role absent — not a Supabase database, skipping grants';
    return;
  end if;

  revoke all on function public.re_move_workspace(uuid, uuid) from public, anon, authenticated, service_role;
  revoke all on function public.re_convert_solo_to_team(uuid, text, text) from public, anon, authenticated;
  grant execute on function public.re_convert_solo_to_team(uuid, text, text) to service_role;

  foreach r in array array['anon', 'authenticated', 'service_role'] loop
    if not exists (select 1 from pg_roles where rolname = r) then continue; end if;
    if has_function_privilege(r, 'public.re_move_workspace(uuid, uuid)', 'EXECUTE') then
      raise exception 'migration 111: % can still execute re_move_workspace — it must be callable by its owner only. Nothing was changed.', r;
    end if;
    if r <> 'service_role' and has_function_privilege(r, 'public.re_convert_solo_to_team(uuid, text, text)', 'EXECUTE') then
      raise exception 'migration 111: % can execute re_convert_solo_to_team. Nothing was changed.', r;
    end if;
  end loop;
  if has_function_privilege('public', 'public.re_move_workspace(uuid, uuid)', 'EXECUTE')
     or has_function_privilege('public', 'public.re_convert_solo_to_team(uuid, text, text)', 'EXECUTE') then
    raise exception 'migration 111: PUBLIC can still execute a workspace-move function. Nothing was changed.';
  end if;
  if not has_function_privilege('service_role', 'public.re_convert_solo_to_team(uuid, text, text)', 'EXECUTE') then
    raise exception 'migration 111: service_role cannot execute re_convert_solo_to_team — the API could not convert a workspace. Nothing was changed.';
  end if;
end $$;

-- Self-registers in the migrations ledger (migrations/082).
insert into schema_migrations (filename) values ('111_workspace_move.sql')
  on conflict (filename) do nothing;
