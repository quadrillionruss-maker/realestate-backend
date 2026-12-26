-- Read-only check that migrations/125_reservation_closures.sql took effect.
-- One row per check; every "ok" must be true. Changes nothing.
with
  checks(n, what, ok) as (
    select 1, 're_reservation_closures exists',
      to_regclass('public.re_reservation_closures') is not null
    union all
    select 2, 'service_role can select and insert it',
      has_table_privilege('service_role', 'public.re_reservation_closures', 'SELECT')
      and has_table_privilege('service_role', 'public.re_reservation_closures', 'INSERT')
    union all
    select 3, 'service_role cannot update, delete or truncate it (written once)',
      (select bool_and(not has_table_privilege('service_role', 'public.re_reservation_closures', p))
         from unnest(array['UPDATE', 'DELETE', 'TRUNCATE']) p)
    union all
    select 4, 'anon, authenticated and PUBLIC hold nothing on it',
      (select bool_and(not has_table_privilege(r, 'public.re_reservation_closures', p))
         from unnest(array['anon', 'authenticated', 'public']) r, unnest(array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) p)
    union all
    select 5, 'row level security is on, with no policy',
      (select relrowsecurity from pg_class where oid = 'public.re_reservation_closures'::regclass)
      and not exists (select 1 from pg_policies where schemaname = 'public' and tablename = 're_reservation_closures')
    union all
    select 6, 'the four rule constraints are in place (status changes; outcome iff cancelled; reason 10-1000; money recorded)',
      (select count(*) = 4 from pg_constraint where conrelid = 'public.re_reservation_closures'::regclass
        and conname in ('re_reservation_closure_changes_status', 're_reservation_closure_outcome_matches',
                        're_reservation_closure_reason_length', 're_reservation_closure_has_money'))
    union all
    select 7, 'a closure is deleted with its reservation (NOT NULL foreign key, on delete cascade)',
      exists (select 1 from pg_constraint where conrelid = 'public.re_reservation_closures'::regclass and contype = 'f'
               and confdeltype = 'c' and confrelid = 'public.re_reservations'::regclass)
      and (select is_nullable = 'NO' from information_schema.columns
            where table_schema = 'public' and table_name = 're_reservation_closures' and column_name = 'reservation_id')
    union all
    select 8, 'service_role can execute re_reservation_money and re_change_reservation_status',
      has_function_privilege('service_role', 'public.re_reservation_money(uuid, uuid)', 'EXECUTE')
      and has_function_privilege('service_role', 'public.re_change_reservation_status(uuid, uuid, text, boolean, text, text, uuid)', 'EXECUTE')
    union all
    select 9, 'anon and authenticated cannot execute either function',
      (select bool_and(not has_function_privilege(r, f, 'EXECUTE'))
         from unnest(array['anon', 'authenticated']) r,
              unnest(array['public.re_reservation_money(uuid, uuid)',
                           'public.re_change_reservation_status(uuid, uuid, text, boolean, text, text, uuid)']) f)
    union all
    select 10, 'the status change takes the per-reservation payment lock',
      (select prosrc like '%pg_advisory_xact_lock(hashtext(''payment:''%' from pg_proc where proname = 're_change_reservation_status')
    union all
    select 11, 'it holds no column that names a buyer (no name, phone or email)',
      not exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 're_reservation_closures'
                   and column_name in ('customer_id', 'full_name', 'phone', 'email'))
    union all
    select 12, 'registered in the migrations ledger',
      exists (select 1 from schema_migrations where filename = '125_reservation_closures.sql')
  )
select n, what, ok from checks order by n;
