-- Read-only check that migrations/132_require_two_factor.sql took effect. One row per
-- check; every "ok" must be true. Changes nothing.
with checks(n, what, ok) as (
  select 1, 're_org_settings.require_2fa exists: boolean, not null, default false',
    exists (select 1 from information_schema.columns
             where table_schema = 'public' and table_name = 're_org_settings' and column_name = 'require_2fa'
               and data_type = 'boolean' and is_nullable = 'NO' and column_default = 'false')
  union all
  select 2, 'service_role can read and write the column',
    has_column_privilege('service_role', 'public.re_org_settings', 'require_2fa', 'SELECT')
    and has_column_privilege('service_role', 'public.re_org_settings', 'require_2fa', 'UPDATE')
  union all
  select 3, 'registered in the migrations ledger',
    exists (select 1 from public.schema_migrations where filename = '132_require_two_factor.sql')
)
select n, what, ok from checks order by n;
