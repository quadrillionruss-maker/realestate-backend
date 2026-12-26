-- Read-only check that migrations/131_plan_limits_atomic.sql took effect. One row per
-- check; every "ok" must be true. Changes nothing (re_plan_usage is a read, and is asked
-- only about a workspace id that cannot exist).
with
  usage_fn as (select to_regprocedure('public.re_plan_usage(uuid, text)') as oid),
  write_fn as (select to_regprocedure('public.re_plan_write(uuid, text, integer, integer, jsonb, uuid)') as oid),
  checks(n, what, ok) as (
    select 1, 're_plan_usage exists; service_role can execute it, anon and authenticated cannot',
      (select oid is not null from usage_fn)
      and has_function_privilege('service_role', 'public.re_plan_usage(uuid, text)', 'EXECUTE')
      and not has_function_privilege('anon', 'public.re_plan_usage(uuid, text)', 'EXECUTE')
      and not has_function_privilege('authenticated', 'public.re_plan_usage(uuid, text)', 'EXECUTE')
    union all
    select 2, 're_plan_write exists; service_role can execute it, anon and authenticated cannot',
      (select oid is not null from write_fn)
      and has_function_privilege('service_role', 'public.re_plan_write(uuid, text, integer, integer, jsonb, uuid)', 'EXECUTE')
      and not has_function_privilege('anon', 'public.re_plan_write(uuid, text, integer, integer, jsonb, uuid)', 'EXECUTE')
      and not has_function_privilege('authenticated', 'public.re_plan_write(uuid, text, integer, integer, jsonb, uuid)', 'EXECUTE')
    union all
    select 3, 're_plan_write takes the advisory lock before it counts',
      (select position('pg_advisory_xact_lock' in prosrc) between 1 and position('re_plan_usage' in prosrc)
         from pg_proc where oid = (select oid from write_fn))
    union all
    select 4, 'an empty workspace counts 0 buyers, 0 projects and 1 staff seat',
      public.re_plan_usage('00000000-0000-0000-0000-000000000131', 'buyers') = 0
      and public.re_plan_usage('00000000-0000-0000-0000-000000000131', 'projects') = 0
      and public.re_plan_usage('00000000-0000-0000-0000-000000000131', 'staff') = 1
    union all
    select 5, 'registered in the migrations ledger',
      exists (select 1 from public.schema_migrations where filename = '131_plan_limits_atomic.sql')
  )
select n, what, ok from checks order by n;
