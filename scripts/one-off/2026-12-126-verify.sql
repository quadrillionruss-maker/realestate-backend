-- Read-only check that migrations/126_payment_received_on.sql took effect.
-- One row per check; every "ok" must be true. Changes nothing.
with
  checks(n, what, ok) as (
    select 1, 're_payments.received_on is a nullable date',
      (select data_type = 'date' and is_nullable = 'YES' from information_schema.columns
        where table_schema = 'public' and table_name = 're_payments' and column_name = 'received_on')
    union all
    select 2, 're_payments.received_reason is nullable text',
      (select data_type = 'text' and is_nullable = 'YES' from information_schema.columns
        where table_schema = 'public' and table_name = 're_payments' and column_name = 'received_reason')
    union all
    select 3, 'the four date rules are in place (reason length; not after recording; over 30 days needs a reason; paid_at on the received date)',
      (select count(*) = 4 from pg_constraint where conrelid = 'public.re_payments'::regclass
        and conname in ('re_payments_received_reason_length', 're_payments_received_not_after_recording',
                        're_payments_received_old_needs_reason', 're_payments_received_matches_paid_at'))
    union all
    select 4, 'the new re_record_manual_payment overload exists',
      to_regprocedure('public.re_record_manual_payment(uuid, uuid, numeric, text, text, text, numeric, numeric, boolean, text, date, text, boolean)') is not null
    union all
    select 5, 'service_role can execute it; anon and authenticated cannot',
      has_function_privilege('service_role', 'public.re_record_manual_payment(uuid, uuid, numeric, text, text, text, numeric, numeric, boolean, text, date, text, boolean)', 'EXECUTE')
      and not has_function_privilege('anon', 'public.re_record_manual_payment(uuid, uuid, numeric, text, text, text, numeric, numeric, boolean, text, date, text, boolean)', 'EXECUTE')
      and not has_function_privilege('authenticated', 'public.re_record_manual_payment(uuid, uuid, numeric, text, text, text, numeric, numeric, boolean, text, date, text, boolean)', 'EXECUTE')
    union all
    select 6, 'the 094 signature is still there (the code deployed before 126 keeps its lock)',
      to_regprocedure('public.re_record_manual_payment(uuid, uuid, numeric, text, text, text, numeric, numeric, boolean, text)') is not null
    union all
    select 7, 'the new overload takes the per-reservation payment lock',
      (select prosrc like '%pg_advisory_xact_lock(hashtext(''payment:''%' from pg_proc
        where oid = to_regprocedure('public.re_record_manual_payment(uuid, uuid, numeric, text, text, text, numeric, numeric, boolean, text, date, text, boolean)'))
    union all
    select 8, 'service_role can read and write both new columns',
      (select bool_and(has_column_privilege('service_role', 'public.re_payments', c, p))
         from unnest(array['received_on', 'received_reason']) c, unnest(array['SELECT', 'INSERT']) p)
    union all
    select 9, 'no existing payment breaks the rules (every constraint validated)',
      not exists (select 1 from pg_constraint where conrelid = 'public.re_payments'::regclass and conname like 're_payments_received_%' and not convalidated)
    union all
    select 10, 'registered in the migrations ledger',
      exists (select 1 from schema_migrations where filename = '126_payment_received_on.sql')
  )
select n, what, ok from checks order by n;
