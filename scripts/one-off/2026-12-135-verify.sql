-- Read-only check that migrations/135_platform_alerts.sql took effect. One row per check;
-- every "ok" must be true. Changes nothing (re_platform_usage only reads sizes).
with checks(n, what, ok) as (
  select 1, 're_platform_alerts, re_alert_deliveries and re_process_starts exist, with RLS on',
    (select count(*) from pg_class c join pg_namespace s on s.oid = c.relnamespace
      where s.nspname = 'public' and c.relkind = 'r' and c.relrowsecurity
        and c.relname in ('re_platform_alerts', 're_alert_deliveries', 're_process_starts')) = 3
  union all
  select 2, 'service_role can select, insert and update all three',
    bool_and(has_table_privilege('service_role', 'public.' || t, 'SELECT')
         and has_table_privilege('service_role', 'public.' || t, 'INSERT')
         and has_table_privilege('service_role', 'public.' || t, 'UPDATE'))
    from unnest(array['re_platform_alerts', 're_alert_deliveries', 're_process_starts']) t
  union all
  select 3, 'nobody can delete from or truncate any of them (append-only)',
    not bool_or(has_table_privilege(r, 'public.' || t, 'DELETE') or has_table_privilege(r, 'public.' || t, 'TRUNCATE'))
    from unnest(array['re_platform_alerts', 're_alert_deliveries', 're_process_starts']) t,
         unnest(array['service_role', 'anon', 'authenticated']) r
  union all
  select 4, 'anon and authenticated cannot read any of them',
    not bool_or(has_table_privilege(r, 'public.' || t, 'SELECT'))
    from unnest(array['re_platform_alerts', 're_alert_deliveries', 're_process_starts']) t,
         unnest(array['anon', 'authenticated']) r
  union all
  select 5, 'the three functions: service_role may call them, anon and authenticated may not',
    bool_and(has_function_privilege('service_role', f, 'EXECUTE')
         and not has_function_privilege('anon', f, 'EXECUTE')
         and not has_function_privilege('authenticated', f, 'EXECUTE'))
    from unnest(array['public.re_raise_alert(text, text, text, text, text, text)',
                      'public.re_claim_alert_email(uuid, integer)',
                      'public.re_platform_usage()']) f
  union all
  select 6, 'one live alert per key, and one digest per day (partial unique indexes)',
    exists (select 1 from pg_indexes where indexname = 'uniq_re_platform_alerts_live')
    and exists (select 1 from pg_indexes where indexname = 'uniq_re_alert_deliveries_digest_day')
  union all
  select 7, 're_platform_usage answers a database size (Storage may be null only without a storage schema)',
    (public.re_platform_usage() ->> 'db_bytes')::bigint > 0
    and public.re_platform_usage() ? 'storage_bytes'
  union all
  select 8, 'registered in the migrations ledger',
    exists (select 1 from public.schema_migrations where filename = '135_platform_alerts.sql')
)
select n, what, ok from checks order by n;
