-- Read-only check that migrations/119_portal_brand.sql took effect.
-- One row per check; every "ok" must be true. Changes nothing.
with
  checks(n, what, ok) as (
    select 1, 're_org_settings.brand_display_name exists (text, nullable)',
      (select data_type = 'text' and is_nullable = 'YES' from information_schema.columns
        where table_schema = 'public' and table_name = 're_org_settings' and column_name = 'brand_display_name')
    union all
    select 2, 're_org_settings.brand_accent_color exists (text, nullable)',
      (select data_type = 'text' and is_nullable = 'YES' from information_schema.columns
        where table_schema = 'public' and table_name = 're_org_settings' and column_name = 'brand_accent_color')
    union all
    select 3, 're_org_settings.show_powered_by is boolean, not null, default true',
      (select data_type = 'boolean' and is_nullable = 'NO' and column_default = 'true' from information_schema.columns
        where table_schema = 'public' and table_name = 're_org_settings' and column_name = 'show_powered_by')
    union all
    select 4, 'the accent-colour and display-name constraints are installed',
      (select count(*) = 2 from pg_constraint
        where conrelid = 'public.re_org_settings'::regclass
          and conname in ('re_org_settings_brand_accent_color_check', 're_org_settings_brand_display_name_check'))
    union all
    select 5, 'no existing workspace was switched off ("Powered by" is on for every row)',
      not exists (select 1 from re_org_settings where show_powered_by is not true)
    union all
    select 6, 'service_role still reads and writes re_org_settings',
      has_table_privilege('service_role', 'public.re_org_settings', 'SELECT')
      and has_table_privilege('service_role', 'public.re_org_settings', 'UPDATE')
    union all
    select 7, 'anon, authenticated and PUBLIC still hold nothing on re_org_settings',
      (select bool_and(not has_table_privilege(r, 'public.re_org_settings', p))
         from unnest(array['anon', 'authenticated', 'public']) r, unnest(array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) p)
    union all
    select 8, 'row level security is still on for re_org_settings, with no policy',
      (select relrowsecurity from pg_class where oid = 'public.re_org_settings'::regclass)
      and not exists (select 1 from pg_policies where schemaname = 'public' and tablename = 're_org_settings')
    union all
    select 9, 'registered in the migrations ledger',
      exists (select 1 from schema_migrations where filename = '119_portal_brand.sql')
  )
select n, what, ok from checks order by n;
