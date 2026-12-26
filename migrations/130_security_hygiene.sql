-- ============================================================
-- Pre-pilot audit, Phase 3, Batch E — security and hygiene. Four independent parts;
-- nothing here replaces admin_wipe_organization or an erasure function, and no table
-- is added (so neither the wipe nor src/config/appendOnlyTables.js changes).
--
--   1. re_wipe_coverage() (audit C1-M16). Which workspace tables admin_wipe_organization
--      clears, read from the live catalogue: a table with an organization_id column
--      is covered when the function's own source names it, or when a NOT NULL
--      ON DELETE CASCADE foreign key chain reaches it from one that is (the rule
--      src/test/schema.test.js's "wipe guard" applies offline, and the Phase 1
--      production query P8). Re-running an older migration on its own (113, 117,
--      120…) silently puts back an older, shorter wipe; this lets
--      scripts/append-only-verify.js (mode `wipe`) see that on a real database over
--      the API. Read-only; service_role only.
--
--   2. Invitation links stored hashed (audit C2-L8). team_members and
--      re_branch_access_grants gain invite_token_hash (sha256 hex of the token). The
--      server stops storing the plain token for new invitations and looks a link up
--      by its hash, falling back to the plain value for invitations made before this
--      code. Existing waiting invitations are backfilled here and keep working until
--      they expire; the daily job then clears the plain value (inviteService).
--
--   3. re_transfer_workspace_owner (audit C1-L14). Moving ownership used to be two
--      separate REST writes (promote, then demote), so a failure between them left
--      two owners, and teams.owner_id — which notifications, tasks and impersonation
--      read as "the owner" — was never moved at all. One function, one transaction,
--      row locks on the team and both memberships.
--
--   4. re_sessions.impersonated_by (audit C1-M13). A session opened with an
--      administrator's impersonation token is marked, so the owner's Sessions list
--      and anyone reading the table can tell it apart from the owner's own.
--
-- Idempotent. Every grant is checked with has_function_privilege; the migration
-- raises (and changes nothing) if one is wrong.
-- ============================================================

-- ── 1. Wipe coverage ───────────────────────────────────────────────────────
create or replace function public.re_wipe_coverage()
returns table (table_name text, named boolean, covered boolean)
language sql
stable
security invoker
set search_path = pg_catalog, public
as $$
  with recursive
  wipe as (
    -- Comments stripped first: a table named only in a comment is not cleared.
    select regexp_replace(regexp_replace(coalesce(string_agg(p.prosrc, ' '), ''),
             '--[^\n]*', '', 'g'), '/\*.*?\*/', '', 'g') as src
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace and n.nspname = 'public'
     where p.proname = 'admin_wipe_organization'
  ),
  org_tables as (
    select distinct c.relname::text as t
      from pg_attribute a
      join pg_class c on c.oid = a.attrelid and c.relkind in ('r', 'p')
      join pg_namespace n on n.oid = c.relnamespace and n.nspname = 'public'
     where a.attname = 'organization_id' and a.attnum > 0 and not a.attisdropped
  ),
  named as (
    select o.t from org_tables o, wipe w where w.src ~ ('\m' || o.t || '\M')
  ),
  cascades as (
    select cl.relname::text as child, pcl.relname::text as parent
      from pg_constraint con
      join pg_class cl on cl.oid = con.conrelid
      join pg_namespace n on n.oid = cl.relnamespace and n.nspname = 'public'
      join pg_class pcl on pcl.oid = con.confrelid
     where con.contype = 'f' and con.confdeltype = 'c'
       and not exists (select 1 from unnest(con.conkey) k
                         join pg_attribute a on a.attrelid = con.conrelid and a.attnum = k
                        where not a.attnotnull)
  ),
  reach(t) as (
    select t from named
    union
    select c.child from cascades c join reach r on c.parent = r.t
  )
  select o.t,
         exists (select 1 from named x where x.t = o.t),
         exists (select 1 from reach x where x.t = o.t)
    from org_tables o
   order by 1;
$$;

-- ── 2. Invitation links, hashed ────────────────────────────────────────────
alter table public.team_members add column if not exists invite_token_hash text;
alter table public.re_branch_access_grants add column if not exists invite_token_hash text;

-- The same sha256 hex the server computes (inviteService.hashInviteToken). Only rows
-- that still hold a plain token and have no hash yet; a second run changes nothing.
update public.team_members
   set invite_token_hash = encode(sha256(convert_to(invite_token, 'UTF8')), 'hex')
 where invite_token is not null and invite_token_hash is null;
update public.re_branch_access_grants
   set invite_token_hash = encode(sha256(convert_to(invite_token, 'UTF8')), 'hex')
 where invite_token is not null and invite_token_hash is null;

create unique index if not exists uniq_re_team_members_invite_token_hash
  on public.team_members (invite_token_hash) where invite_token_hash is not null;
create unique index if not exists uniq_re_branch_access_invite_token_hash
  on public.re_branch_access_grants (invite_token_hash) where invite_token_hash is not null;

-- ── 3. Owner transfer in one transaction ───────────────────────────────────
-- Returns { ok: true, to_user_id, from_member_id, previous_owner_id } or
-- { ok: false, code } with code one of: team_not_found, member_not_found,
-- member_not_active, already_owner, caller_not_owner. Never raises for a refusal, so
-- the route can answer each in words; any other failure rolls the whole thing back.
create or replace function public.re_transfer_workspace_owner(p_team uuid, p_from_user uuid, p_to_member uuid)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_owner uuid;
  v_to    record;
  v_from  uuid;
begin
  -- The team row first: two transfers of one workspace serialise here.
  select owner_id into v_owner from teams where id = p_team for update;
  if not found then return jsonb_build_object('ok', false, 'code', 'team_not_found'); end if;

  select id, user_id, role, status into v_to
    from team_members where id = p_to_member and team_id = p_team for update;
  if not found then return jsonb_build_object('ok', false, 'code', 'member_not_found'); end if;
  if v_to.status <> 'active' or v_to.user_id is null then
    return jsonb_build_object('ok', false, 'code', 'member_not_active');
  end if;
  if v_to.role = 'owner' then return jsonb_build_object('ok', false, 'code', 'already_owner'); end if;

  select id into v_from
    from team_members
   where team_id = p_team and user_id = p_from_user and role = 'owner' and status = 'active'
   for update;
  if not found then return jsonb_build_object('ok', false, 'code', 'caller_not_owner'); end if;

  update team_members set role = 'owner' where id = v_to.id;
  -- The outgoing owner becomes Head of Sales, as the route always did.
  update team_members set role = 'sales_director' where id = v_from;
  update teams set owner_id = v_to.user_id where id = p_team;

  return jsonb_build_object('ok', true, 'to_user_id', v_to.user_id,
                            'from_member_id', v_from, 'previous_owner_id', v_owner);
end $$;

-- ── 4. Impersonated sessions are marked ────────────────────────────────────
alter table public.re_sessions add column if not exists impersonated_by text;

-- ── Privileges ─────────────────────────────────────────────────────────────
do $$
declare
  f text;
  r text;
begin
  if not exists (select 1 from pg_roles where rolname = 'service_role') then
    raise notice 'service_role absent — not a Supabase database, skipping grants';
    return;
  end if;

  foreach f in array array['re_wipe_coverage()', 're_transfer_workspace_owner(uuid, uuid, uuid)'] loop
    execute format('revoke all on function public.%s from public, anon, authenticated', f);
    execute format('grant execute on function public.%s to service_role', f);
    if not has_function_privilege('service_role', 'public.' || f, 'EXECUTE') then
      raise exception 'migration 130: service_role cannot execute %', f;
    end if;
    foreach r in array array['anon', 'authenticated'] loop
      if not exists (select 1 from pg_roles where rolname = r) then continue; end if;
      if has_function_privilege(r, 'public.' || f, 'EXECUTE') then
        raise exception 'migration 130: % can execute %. Nothing was changed.', r, f;
      end if;
    end loop;
  end loop;
end $$;

-- Self-registers in the migrations ledger (migrations/082).
insert into schema_migrations (filename) values ('130_security_hygiene.sql')
  on conflict (filename) do nothing;
