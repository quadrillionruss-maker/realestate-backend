-- Read-only check that migrations/116_sales_funnel_decisions.sql took effect.
-- One row per check; every "ok" must be true. Changes nothing.
with
  cols(tbl, col) as (values
    ('re_inquiries', 'anonymised_at'), ('re_inquiries', 'budget'), ('re_inquiries', 'interest_unit_type_key'),
    ('re_org_settings', 'funnel_min_initial_amount'), ('re_org_settings', 'funnel_min_initial_percent')),
  entry(fn) as (values
    ('public.re_buyer_scrub_preview(uuid, uuid)'),
    ('public.re_erase_buyer_partial(uuid, uuid, date)'),
    ('public.re_hard_delete_buyer(uuid, uuid)')),
  checks(n, what, ok) as (
    select 1, 'five new columns exist',
      (select count(*) = 5 from information_schema.columns c join cols on c.table_name = cols.tbl and c.column_name = cols.col
        where c.table_schema = 'public')
    union all
    select 2, 're_inquiries.customer_id is now nullable',
      (select is_nullable = 'YES' from information_schema.columns
        where table_schema = 'public' and table_name = 're_inquiries' and column_name = 'customer_id')
    union all
    select 3, 'the five new constraints are in place',
      (select count(*) = 5 from pg_constraint where conname in (
        're_inquiries_budget_positive', 're_inquiries_anonymous', 're_inquiries_anonymous_no_text',
        're_inquiries_source_check', 're_org_settings_funnel_min_initial'))
    union all
    select 4, 'phone_call is an accepted source',
      (select pg_get_constraintdef(oid) like '%phone_call%' from pg_constraint where conname = 're_inquiries_source_check')
    union all
    select 5, 'the freeze trigger is installed and enabled',
      exists (select 1 from pg_trigger where tgname = 'trg_re_inquiry_freeze' and tgrelid = 'public.re_inquiries'::regclass and tgenabled <> 'D')
    union all
    select 6, 'both erasure paths keep an anonymous inquiry',
      pg_get_functiondef('public.re_erase_buyer_partial(uuid, uuid, date)'::regprocedure) like '%re_anonymise_inquiries%'
      and pg_get_functiondef('public.re_hard_delete_buyer(uuid, uuid)'::regprocedure) like '%re_anonymise_inquiries%'
      and pg_get_functiondef('public.re_buyer_scrub_preview(uuid, uuid)'::regprocedure) like '%inquiries_anonymised%'
    union all
    select 7, 'the person guard allows an anonymised inquiry',
      pg_get_functiondef('public.re_inquiry_guard()'::regprocedure) like '%new.customer_id is not null%'
    union all
    select 8, 'erasure functions: service_role can execute, anon and authenticated cannot',
      (select bool_and(has_function_privilege('service_role', fn, 'EXECUTE')
                       and not has_function_privilege('anon', fn, 'EXECUTE')
                       and not has_function_privilege('authenticated', fn, 'EXECUTE')) from entry)
    union all
    select 9, 'the anonymise helper: nobody can execute it directly, service_role included',
      not has_function_privilege('service_role', 'public.re_anonymise_inquiries(uuid, uuid)', 'EXECUTE')
      and not has_function_privilege('anon', 'public.re_anonymise_inquiries(uuid, uuid)', 'EXECUTE')
      and not has_function_privilege('authenticated', 'public.re_anonymise_inquiries(uuid, uuid)', 'EXECUTE')
    union all
    select 10, 're_inquiries: service_role can select, insert, update — not delete or truncate',
      has_table_privilege('service_role', 'public.re_inquiries', 'SELECT')
      and has_table_privilege('service_role', 'public.re_inquiries', 'INSERT')
      and has_table_privilege('service_role', 'public.re_inquiries', 'UPDATE')
      and not has_table_privilege('service_role', 'public.re_inquiries', 'DELETE')
      and not has_table_privilege('service_role', 'public.re_inquiries', 'TRUNCATE')
    union all
    select 11, 're_inquiries: anon and authenticated hold nothing',
      (select bool_and(not has_table_privilege(r, 'public.re_inquiries', p))
         from unnest(array['anon', 'authenticated']) r, unnest(array['SELECT', 'INSERT', 'UPDATE', 'DELETE']) p)
    union all
    select 12, 'the new columns: service_role can read and write them',
      (select bool_and(has_column_privilege('service_role', 'public.' || tbl, col, p))
         from cols, unnest(array['SELECT', 'INSERT', 'UPDATE']) p)
    union all
    select 13, 'the new re_inquiries columns: anon and authenticated hold nothing',
      (select bool_and(not has_column_privilege(r, 'public.' || tbl, col, p))
         from cols, unnest(array['anon', 'authenticated']) r, unnest(array['SELECT', 'INSERT', 'UPDATE']) p
        where tbl = 're_inquiries')
    union all
    select 14, 'no inquiry has lost its person without being anonymised',
      not exists (select 1 from re_inquiries where (customer_id is null) <> (anonymised_at is not null))
    union all
    select 15, 'registered in the migrations ledger',
      exists (select 1 from schema_migrations where filename = '116_sales_funnel_decisions.sql')
  )
select n, what, ok from checks order by n;
