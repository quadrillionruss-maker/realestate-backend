-- Read-only check that migrations/133_quiet_hours.sql took effect. One row per check;
-- every "ok" must be true. Changes nothing.
with checks(n, what, ok) as (
  select 1, 're_org_settings quiet hours columns: on, 20, 8 by default, not null',
    (select count(*) from information_schema.columns
      where table_schema = 'public' and table_name = 're_org_settings' and is_nullable = 'NO'
        and ((column_name = 'quiet_hours_enabled' and column_default = 'true')
          or (column_name = 'quiet_hours_start' and column_default = '20')
          or (column_name = 'quiet_hours_end' and column_default = '8'))) = 3
  union all
  select 2, 'the hours are constrained to 0–23',
    exists (select 1 from pg_constraint where conname = 're_org_settings_quiet_hours_check')
  union all
  select 3, 're_scheduled_messages has channel, subject, template, related_type, related_id, source, capped',
    (select count(*) from information_schema.columns
      where table_schema = 'public' and table_name = 're_scheduled_messages'
        and column_name in ('channel', 'subject', 'template', 'related_type', 'related_id', 'source', 'capped')) = 7
  union all
  select 4, 'channel and source are constrained',
    (select count(*) from pg_constraint
      where conname in ('re_scheduled_messages_channel_check', 're_scheduled_messages_source_check')) = 2
  union all
  select 5, 'a rep''s own scheduled message keeps its meaning: source staff, channel whatsapp by default',
    (select count(*) from information_schema.columns
      where table_schema = 'public' and table_name = 're_scheduled_messages' and is_nullable = 'NO'
        and ((column_name = 'source' and column_default like '''staff''%')
          or (column_name = 'channel' and column_default like '''whatsapp''%'))) = 2
  union all
  select 6, 're_notifications has customer_id and automated (not null, default false), and the count index',
    (select count(*) from information_schema.columns
      where table_schema = 'public' and table_name = 're_notifications'
        and (column_name = 'customer_id' or (column_name = 'automated' and is_nullable = 'NO' and column_default = 'false'))) = 2
    and exists (select 1 from pg_indexes where schemaname = 'public' and indexname = 'idx_re_notifications_automated_buyer_day')
  union all
  select 7, 'service_role can write the new columns',
    has_column_privilege('service_role', 'public.re_scheduled_messages', 'channel', 'INSERT')
    and has_column_privilege('service_role', 'public.re_notifications', 'customer_id', 'INSERT')
    and has_column_privilege('service_role', 'public.re_org_settings', 'quiet_hours_enabled', 'UPDATE')
  union all
  select 8, 're_buyer_scrub is the 133 version and nobody can call it directly',
    position('133' in (select prosrc from pg_proc where proname = 're_buyer_scrub' and pronamespace = 'public'::regnamespace)) > 0
    and not has_function_privilege('service_role', 'public.re_buyer_scrub(uuid, uuid)', 'EXECUTE')
    and not has_function_privilege('anon', 'public.re_buyer_scrub(uuid, uuid)', 'EXECUTE')
    and not has_function_privilege('authenticated', 'public.re_buyer_scrub(uuid, uuid)', 'EXECUTE')
  union all
  select 9, 'registered in the migrations ledger',
    exists (select 1 from public.schema_migrations where filename = '133_quiet_hours.sql')
)
select n, what, ok from checks order by n;
