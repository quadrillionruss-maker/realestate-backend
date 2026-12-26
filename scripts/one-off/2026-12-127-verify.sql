-- Read-only check that migrations/127_paystack_refunds_disputes.sql took effect.
-- One row per check; every "ok" must be true. Changes nothing.
with
  checks(n, what, ok) as (
    select 1, 're_payments.provider_status and provider_status_at exist and are nullable',
      (select count(*) = 2 and bool_and(is_nullable = 'YES') from information_schema.columns
        where table_schema = 'public' and table_name = 're_payments' and column_name in ('provider_status', 'provider_status_at'))
    union all
    select 2, 'provider_status holds only the six known values',
      exists (select 1 from pg_constraint where conrelid = 'public.re_payments'::regclass
        and conname = 're_payments_provider_status_valid' and convalidated)
    union all
    select 3, 're_payment_provider_events exists with row level security on',
      (select relrowsecurity from pg_class where oid = to_regclass('public.re_payment_provider_events'))
    union all
    select 4, 'one row per event per workspace (unique on organization_id, provider, event_key)',
      exists (select 1 from pg_indexes where schemaname = 'public' and tablename = 're_payment_provider_events'
        and indexname = 'uniq_re_payment_provider_events_key' and indexdef like '%UNIQUE%')
    union all
    select 5, 'events go with their reservation (NOT NULL, ON DELETE CASCADE)',
      exists (select 1 from pg_constraint c
        join pg_attribute a on a.attrelid = c.conrelid and a.attnum = any (c.conkey)
        where c.conrelid = 'public.re_payment_provider_events'::regclass and c.contype = 'f'
          and c.confrelid = 'public.re_reservations'::regclass and c.confdeltype = 'c'
          and a.attname = 'reservation_id' and a.attnotnull)
    union all
    select 6, 'service_role may select and insert events, and nothing else',
      has_table_privilege('service_role', 'public.re_payment_provider_events', 'SELECT')
      and has_table_privilege('service_role', 'public.re_payment_provider_events', 'INSERT')
      and not has_table_privilege('service_role', 'public.re_payment_provider_events', 'UPDATE')
      and not has_table_privilege('service_role', 'public.re_payment_provider_events', 'DELETE')
      and not has_table_privilege('service_role', 'public.re_payment_provider_events', 'TRUNCATE')
    union all
    select 7, 'anon and authenticated hold nothing on the events table',
      (select bool_and(not has_table_privilege(r, 'public.re_payment_provider_events', p))
         from unnest(array['anon', 'authenticated']) r, unnest(array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) p)
    union all
    select 8, 're_record_provider_event exists; service_role can execute it, anon and authenticated cannot',
      to_regprocedure('public.re_record_provider_event(uuid, uuid, uuid, text, text, text, numeric, text, text, text, timestamptz)') is not null
      and has_function_privilege('service_role', 'public.re_record_provider_event(uuid, uuid, uuid, text, text, text, numeric, text, text, text, timestamptz)', 'EXECUTE')
      and not has_function_privilege('anon', 'public.re_record_provider_event(uuid, uuid, uuid, text, text, text, numeric, text, text, text, timestamptz)', 'EXECUTE')
      and not has_function_privilege('authenticated', 'public.re_record_provider_event(uuid, uuid, uuid, text, text, text, numeric, text, text, text, timestamptz)', 'EXECUTE')
    union all
    select 9, 'the function never voids: it does not write voided_at',
      (select prosrc not like '%voided_at%' from pg_proc
        where oid = to_regprocedure('public.re_record_provider_event(uuid, uuid, uuid, text, text, text, numeric, text, text, text, timestamptz)'))
    union all
    select 10, 'service_role can still update re_payments and read the two new columns',
      has_table_privilege('service_role', 'public.re_payments', 'UPDATE')
      and has_column_privilege('service_role', 'public.re_payments', 'provider_status', 'SELECT')
      and has_column_privilege('service_role', 'public.re_payments', 'provider_status_at', 'SELECT')
    union all
    select 11, 'registered in the migrations ledger',
      exists (select 1 from schema_migrations where filename = '127_paystack_refunds_disputes.sql')
  )
select n, what, ok from checks order by n;
