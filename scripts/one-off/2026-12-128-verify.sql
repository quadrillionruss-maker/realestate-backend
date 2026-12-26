-- Read-only check that migrations/128_overpayment_counts_once.sql took effect
-- (and that 126's overload carries the same rule). One row per check; every
-- "ok" must be true. Changes nothing.
with
  fns(label, sig) as (values
    ('manual (094 signature)', 'public.re_record_manual_payment(uuid, uuid, numeric, text, text, text, numeric, numeric, boolean, text)'),
    ('manual (126 overload)', 'public.re_record_manual_payment(uuid, uuid, numeric, text, text, text, numeric, numeric, boolean, text, date, text, boolean)'),
    ('paystack (104)', 'public.re_record_paystack_payment(uuid, uuid, numeric, text, timestamptz, numeric, numeric, boolean, text, text)')
  ),
  src as (
    select f.label, f.sig, p.prosrc
      from fns f left join pg_proc p on p.oid = to_regprocedure(f.sig)
  ),
  checks(n, what, ok) as (
    select 1, 'all three payment functions exist',
      (select bool_and(prosrc is not null) from src)
    union all
    select 2, 'all three compute the overpayment as what this payment adds above the amount due',
      (select bool_and(prosrc like '%greatest(0, least(v_amount_kobo, round(v_amount_due * 100)::bigint - v_prior_kobo))%') from src)
    union all
    select 3, 'none still uses prior + amount - due',
      (select bool_and(prosrc not like '%v_prior_kobo + v_amount_kobo - round(v_amount_due%') from src)
    union all
    select 4, 'all three still take the per-reservation payment lock',
      (select bool_and(prosrc like '%pg_advisory_xact_lock(hashtext(''payment:''%') from src)
    union all
    select 5, 'service_role can execute all three; anon and authenticated cannot',
      (select bool_and(has_function_privilege('service_role', sig, 'EXECUTE')
                       and not has_function_privilege('anon', sig, 'EXECUTE')
                       and not has_function_privilege('authenticated', sig, 'EXECUTE')) from src where prosrc is not null)
    union all
    select 6, 'registered in the migrations ledger',
      exists (select 1 from schema_migrations where filename = '128_overpayment_counts_once.sql')
  )
select n, what, ok from checks order by n;
