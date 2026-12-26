-- ============================================================
-- Functions in schema public are callable by the server only (production check P5).
--
-- Postgres gives EXECUTE on a new function to PUBLIC, and Supabase's default privileges add
-- anon and authenticated. Migrations that only said "grant execute ... to service_role"
-- therefore left their functions callable through /rest/v1/rpc by anyone holding the anon
-- key, several of them SECURITY DEFINER (so they run past RLS).
--
-- What this does, for EVERY function, procedure and aggregate in public:
--   1. revokes EXECUTE from PUBLIC, anon and authenticated;
--   2. keeps EXECUTE for service_role — and ONLY where service_role could already call it.
--      Some internals are deliberately closed to service_role as well (the erasure scrub,
--      re_move_workspace, …: reachable only from the SECURITY DEFINER entry points). A
--      blanket grant would reopen them.
--   3. changes the default privileges, so a function created later by this same role starts
--      closed to PUBLIC, anon and authenticated and open to service_role;
--   4. checks the result with has_function_privilege and raises (changing nothing) if wrong.
--
-- Triggers are unaffected: firing a trigger does not check EXECUTE.
--
-- The PUBLIC default can only be removed for a role as a whole, not for one schema, so (3)
-- also affects functions this role creates elsewhere. Schema "extensions" is given PUBLIC
-- back, so an extension installed later behaves as before.
--
-- Default privileges belong to the role that runs this (postgres in the SQL editor). A
-- function created by a different role is not covered by them, so every later migration must
-- still revoke explicitly (src/test/functionPrivileges.test.js fails if one does not).
--
-- Order: after 135. Safe to re-run.
-- ============================================================

do $$
declare
  f record;
  had_service boolean;
  problems text;
begin
  if not exists (select 1 from pg_roles where rolname = 'service_role')
     or not exists (select 1 from pg_roles where rolname = 'anon')
     or not exists (select 1 from pg_roles where rolname = 'authenticated') then
    raise notice 'Supabase roles absent — not a Supabase database, skipping';
    return;
  end if;

  -- ── Existing functions ────────────────────────────────────────────────────
  for f in
    select p.oid, p.oid::regprocedure::text as sig
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public'
  loop
    had_service := has_function_privilege('service_role', f.oid, 'EXECUTE');
    execute format('revoke execute on routine %s from public, anon, authenticated', f.sig);
    if had_service then
      execute format('grant execute on routine %s to service_role', f.sig);
    end if;
  end loop;

  -- ── Functions created from now on ─────────────────────────────────────────
  alter default privileges revoke execute on functions from public;
  alter default privileges revoke execute on functions from anon, authenticated;
  alter default privileges in schema public revoke execute on functions from anon, authenticated;
  alter default privileges in schema public grant execute on functions to service_role;
  if exists (select 1 from pg_namespace where nspname = 'extensions') then
    alter default privileges in schema extensions grant execute on functions to public;
  end if;

  -- ── Verify against the database ───────────────────────────────────────────
  -- Extension members may be owned by a role this one cannot revoke from; they are
  -- reported, not fatal.
  select string_agg(p.oid::regprocedure::text || ' → ' || r.role, '; ' order by p.proname, r.role)
    into problems
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    cross join (values ('anon'), ('authenticated'), ('public')) r(role)
   where n.nspname = 'public'
     and has_function_privilege(r.role, p.oid, 'EXECUTE')
     and not exists (select 1 from pg_depend d
                      where d.classid = 'pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e');
  if problems is not null then
    raise exception 'migration 136: still executable: %. Nothing was changed.', problems;
  end if;
end $$;

-- Self-registers in the migrations ledger (migrations/082).
insert into schema_migrations (filename) values ('136_function_execute_privileges.sql')
  on conflict (filename) do nothing;
