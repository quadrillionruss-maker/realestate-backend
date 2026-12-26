-- Read-only check that migrations/118_outright_sales.sql took effect.
-- One row per check; every "ok" must be true. Changes nothing.
with
  checks(n, what, ok) as (
    select 1, 're_org_settings.outright_pay_by_days is integer, not null, default 14',
      (select data_type = 'integer' and is_nullable = 'NO' and column_default = '14' from information_schema.columns
        where table_schema = 'public' and table_name = 're_org_settings' and column_name = 'outright_pay_by_days')
    union all
    select 2, 'the pay-by window accepts 7, 14 and 30 only (check constraint)',
      exists (select 1 from pg_constraint c where c.conrelid = 'public.re_org_settings'::regclass and c.contype = 'c'
               and pg_get_constraintdef(c.oid) like '%outright_pay_by_days%' and pg_get_constraintdef(c.oid) like '%7%' and pg_get_constraintdef(c.oid) like '%14%' and pg_get_constraintdef(c.oid) like '%30%')
    union all
    select 3, 're_outright_discounts exists',
      to_regclass('public.re_outright_discounts') is not null
    union all
    select 4, 'service_role can select and insert it',
      has_table_privilege('service_role', 'public.re_outright_discounts', 'SELECT') and has_table_privilege('service_role', 'public.re_outright_discounts', 'INSERT')
    union all
    select 5, 'service_role cannot update, delete or truncate it (append-only)',
      (select bool_and(not has_table_privilege('service_role', 'public.re_outright_discounts', p)) from unnest(array['UPDATE', 'DELETE', 'TRUNCATE']) p)
    union all
    select 6, 'anon, authenticated and PUBLIC hold nothing on it',
      (select bool_and(not has_table_privilege(r, 'public.re_outright_discounts', p))
         from unnest(array['anon', 'authenticated', 'public']) r, unnest(array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) p)
    union all
    select 7, 'service_role can read and write re_org_settings.outright_pay_by_days',
      (select bool_and(has_column_privilege('service_role', 'public.re_org_settings', 'outright_pay_by_days', p)) from unnest(array['SELECT', 'INSERT', 'UPDATE']) p)
    union all
    select 8, 'row level security is on, with no policy',
      (select relrowsecurity from pg_class where oid = 'public.re_outright_discounts'::regclass)
      and not exists (select 1 from pg_policies where schemaname = 'public' and tablename = 're_outright_discounts')
    union all
    select 9, 'one discount per reservation (unique index)',
      exists (select 1 from pg_indexes where schemaname = 'public' and indexname = 'uniq_re_outright_discount_reservation')
    union all
    select 10, 'the four consistency constraints are in place (only a real discount; adds up; percent range; "other" needs text)',
      (select count(*) = 4 from pg_constraint where conrelid = 'public.re_outright_discounts'::regclass
        and conname in ('re_outright_discount_is_a_discount', 're_outright_discount_adds_up', 're_outright_discount_percent_range', 're_outright_discount_other_needs_text'))
    union all
    select 11, 'a discount is deleted with its reservation (foreign key cascades)',
      exists (select 1 from pg_constraint where conrelid = 'public.re_outright_discounts'::regclass and contype = 'f' and confdeltype = 'c'
               and confrelid = 'public.re_reservations'::regclass)
    union all
    select 12, 'it holds no column that names a buyer (no name, phone or email)',
      not exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 're_outright_discounts'
                   and column_name in ('customer_id', 'full_name', 'phone', 'email'))
    union all
    select 13, 'registered in the migrations ledger',
      exists (select 1 from schema_migrations where filename = '118_outright_sales.sql')
  )
select n, what, ok from checks order by n;
