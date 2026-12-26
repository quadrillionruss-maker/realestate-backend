-- ============================================================
-- READ-ONLY — confirm migrations/124_ai_usage_caps.sql. Run alone, after it.
-- Every row should say ok = true.
-- ============================================================
with checks(n, what, ok) as (
  select 1, 'the migration is in the ledger',
         exists (select 1 from public.schema_migrations where filename = '124_ai_usage_caps.sql')
  union all
  select 2, 're_ai_usage exists, keyed by workspace, day and kind',
         exists (select 1 from pg_constraint c
                  where c.conrelid = 'public.re_ai_usage'::regclass and c.contype = 'p'
                    and pg_get_constraintdef(c.oid) ilike '%(organization_id, usage_day, kind)%')
  union all
  select 3, 're_ai_usage_take exists with the signature the application calls',
         exists (select 1 from pg_proc p join pg_namespace s on s.oid = p.pronamespace
                  where s.nspname = 'public' and p.proname = 're_ai_usage_take'
                    and pg_get_function_identity_arguments(p.oid) = 'p_org uuid, p_kind text, p_day date, p_limit integer')
  union all
  select 4, 'service_role may use the table and execute the function',
         has_table_privilege('service_role', 'public.re_ai_usage', 'SELECT')
     and has_table_privilege('service_role', 'public.re_ai_usage', 'INSERT')
     and has_table_privilege('service_role', 'public.re_ai_usage', 'UPDATE')
     and has_function_privilege('service_role', 'public.re_ai_usage_take(uuid, text, date, integer)', 'EXECUTE')
  union all
  select 5, 'anon and authenticated reach neither the table nor the function',
         not has_table_privilege('anon', 'public.re_ai_usage', 'SELECT')
     and not has_table_privilege('anon', 'public.re_ai_usage', 'INSERT')
     and not has_table_privilege('authenticated', 'public.re_ai_usage', 'SELECT')
     and not has_table_privilege('authenticated', 'public.re_ai_usage', 'INSERT')
     and not has_function_privilege('anon', 'public.re_ai_usage_take(uuid, text, date, integer)', 'EXECUTE')
     and not has_function_privilege('authenticated', 'public.re_ai_usage_take(uuid, text, date, integer)', 'EXECUTE')
  union all
  select 6, 'row level security is on for re_ai_usage',
         coalesce((select relrowsecurity from pg_class where oid = 'public.re_ai_usage'::regclass), false)
  union all
  select 7, 'the workspace wipe clears re_ai_usage',
         coalesce((select prosrc ilike '%''re_ai_usage''%' from pg_proc p join pg_namespace s on s.oid = p.pronamespace
                    where s.nspname = 'public' and p.proname = 'admin_wipe_organization'), false)
  union all
  select 8, 'the workspace wipe is still unreachable by the browser keys',
         not has_function_privilege('anon', 'public.admin_wipe_organization(uuid)', 'EXECUTE')
     and not has_function_privilege('authenticated', 'public.admin_wipe_organization(uuid)', 'EXECUTE')
)
select n, what, ok from checks order by n;
