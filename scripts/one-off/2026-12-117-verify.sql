-- Read-only check that migrations/117_sales_velocity.sql took effect.
-- One row per check; every "ok" must be true. Changes nothing.
with
  t(tbl) as (values
    ('re_velocity_snapshots'), ('re_velocity_recommendations'), ('re_velocity_decisions'), ('re_velocity_narrations')),
  f(fn) as (values
    ('public.re_velocity_org_ids()'), ('public.re_prune_velocity_snapshots(date)')),
  checks(n, what, ok) as (
    select 1, 'the four tables exist',
      (select count(*) = 4 from information_schema.tables i join t on i.table_name = t.tbl where i.table_schema = 'public')
    union all
    select 2, 're_org_settings.velocity_ai_narration is boolean, not null, default false',
      (select data_type = 'boolean' and is_nullable = 'NO' and column_default = 'false' from information_schema.columns
        where table_schema = 'public' and table_name = 're_org_settings' and column_name = 'velocity_ai_narration')
    union all
    select 3, 'service_role can select and insert all four',
      (select bool_and(has_table_privilege('service_role', 'public.' || tbl, p)) from t, unnest(array['SELECT', 'INSERT']) p)
    union all
    select 4, 'service_role cannot update, delete or truncate any of them',
      (select bool_and(not has_table_privilege('service_role', 'public.' || tbl, p)) from t, unnest(array['UPDATE', 'DELETE', 'TRUNCATE']) p)
    union all
    select 5, 'anon, authenticated and PUBLIC hold nothing on them',
      (select bool_and(not has_table_privilege(r, 'public.' || tbl, p))
         from t, unnest(array['anon', 'authenticated', 'public']) r, unnest(array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) p)
    union all
    select 6, 'row level security is on for all four, with no policy',
      (select bool_and(c.relrowsecurity) from pg_class c join t on c.oid = ('public.' || t.tbl)::regclass)
      and not exists (select 1 from pg_policies p join t on p.tablename = t.tbl where p.schemaname = 'public')
    union all
    select 7, 'the two functions: service_role can execute, anon and authenticated cannot',
      (select bool_and(has_function_privilege('service_role', fn, 'EXECUTE')
                       and not has_function_privilege('anon', fn, 'EXECUTE')
                       and not has_function_privilege('authenticated', fn, 'EXECUTE')) from f)
    union all
    select 8, 'both functions are security definer',
      (select bool_and(p.prosecdef) from f join pg_proc p on p.oid = f.fn::regprocedure)
    union all
    select 9, 'the decision guard trigger is installed and enabled',
      exists (select 1 from pg_trigger where tgname = 'trg_re_velocity_decision_guard'
               and tgrelid = 'public.re_velocity_decisions'::regclass and tgenabled <> 'D')
    union all
    select 10, 'one snapshot per period and one recommendation per day (unique indexes)',
      (select count(*) = 2 from pg_indexes where schemaname = 'public'
        and indexname in ('uniq_re_velocity_snapshot', 'uniq_re_velocity_recommendation_day'))
    union all
    select 11, 'the workspace wipe clears all four',
      (select bool_and(pg_get_functiondef('public.admin_wipe_organization(uuid)'::regprocedure) like '%''' || tbl || '''%') from t)
    union all
    select 12, 'the workspace wipe still clears the funnel tables of 113',
      pg_get_functiondef('public.admin_wipe_organization(uuid)'::regprocedure) like '%''re_inquiry_stage_events'', ''re_inquiries''%'
      and pg_get_functiondef('public.admin_wipe_organization(uuid)'::regprocedure) like '%''re_reservation_status_events'', ''re_unit_status_events''%'
    union all
    select 13, 'the workspace wipe: anon and authenticated cannot execute it',
      not has_function_privilege('anon', 'public.admin_wipe_organization(uuid)', 'EXECUTE')
      and not has_function_privilege('authenticated', 'public.admin_wipe_organization(uuid)', 'EXECUTE')
    union all
    select 14, 'the erasure functions are still 116''s (an anonymous inquiry is kept)',
      pg_get_functiondef('public.re_erase_buyer_partial(uuid, uuid, date)'::regprocedure) like '%re_anonymise_inquiries%'
      and pg_get_functiondef('public.re_hard_delete_buyer(uuid, uuid)'::regprocedure) like '%re_anonymise_inquiries%'
    union all
    select 15, 'none of the four has a column that points at a buyer or an inquiry',
      not exists (select 1 from information_schema.columns c join t on c.table_name = t.tbl
                   where c.table_schema = 'public' and c.column_name in ('customer_id', 'inquiry_id', 'reservation_id', 'full_name', 'phone', 'email'))
    union all
    select 16, 'registered in the migrations ledger',
      exists (select 1 from schema_migrations where filename = '117_sales_velocity.sql')
  )
select n, what, ok from checks order by n;
