-- ============================================================
-- READ-ONLY — confirm migrations/123_whatsapp_number_unique.sql. Run alone, after it.
-- Every row should say ok = true.
-- ============================================================
with checks(n, what, ok) as (
  select 1, 'the migration is in the ledger',
         exists (select 1 from public.schema_migrations where filename = '123_whatsapp_number_unique.sql')
  union all
  select 2, 'the unique index exists, is unique, and covers only rows with a number',
         exists (select 1 from pg_indexes
           where schemaname = 'public' and tablename = 're_org_settings'
             and indexname = 'uniq_re_org_settings_whatsapp_phone_number_id'
             and indexdef ilike 'create unique index%'
             and indexdef ilike '%(whatsapp_phone_number_id)%'
             and indexdef ilike '%where (whatsapp_phone_number_id is not null)%')
  union all
  select 3, 'the index is valid (built, not left half-made)',
         coalesce((select i.indisvalid and i.indisunique from pg_index i
                    where i.indexrelid = 'public.uniq_re_org_settings_whatsapp_phone_number_id'::regclass), false)
  union all
  select 4, 'no number id is held by two workspaces',
         not exists (select 1 from public.re_org_settings where whatsapp_phone_number_id is not null
                      group by whatsapp_phone_number_id having count(*) > 1)
  union all
  select 5, 'no number id has surrounding spaces or is blank',
         not exists (select 1 from public.re_org_settings
                      where whatsapp_phone_number_id is not null
                        and (whatsapp_phone_number_id <> btrim(whatsapp_phone_number_id)
                             or btrim(whatsapp_phone_number_id) = ''))
  union all
  select 6, 'service_role still reads and writes re_org_settings',
         has_table_privilege('service_role', 'public.re_org_settings', 'SELECT')
     and has_table_privilege('service_role', 'public.re_org_settings', 'UPDATE')
     and has_table_privilege('service_role', 'public.re_org_settings', 'INSERT')
  union all
  select 7, 'anon still reads nothing from re_org_settings',
         not has_table_privilege('anon', 'public.re_org_settings', 'SELECT')
          or (select relrowsecurity from pg_class where oid = 'public.re_org_settings'::regclass)
)
select n, what, ok from checks order by n;
