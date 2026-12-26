-- Read-only check that migrations/134_signup_approval.sql took effect. One row per
-- check; every "ok" must be true. Changes nothing. Shows counts only, never an address.
with checks(n, what, ok) as (
  select 1, 'users.signup_status exists: text, not null, default ''pending'', with its check constraint',
    exists (select 1 from information_schema.columns
             where table_schema = 'public' and table_name = 'users' and column_name = 'signup_status'
               and is_nullable = 'NO' and column_default like '''pending''%')
    and exists (select 1 from pg_constraint where conname = 'users_signup_status_check')
  union all
  select 2, 'every account that existed before this migration is approved (none pending without a request row)',
    not exists (select 1 from public.users u
                 where u.signup_status = 'pending'
                   and not exists (select 1 from public.re_signup_requests r where r.user_id = u.id))
  union all
  select 3, 're_signup_requests and re_signup_blocks exist, with RLS on',
    coalesce((select bool_and(relrowsecurity) from pg_class
               where relname in ('re_signup_requests', 're_signup_blocks') and relkind = 'r'), false)
    and (select count(*) from pg_class where relname in ('re_signup_requests', 're_signup_blocks') and relkind = 'r') = 2
  union all
  select 4, 'service_role can select, insert and update both tables',
    has_table_privilege('service_role', 'public.re_signup_requests', 'SELECT')
    and has_table_privilege('service_role', 'public.re_signup_requests', 'INSERT')
    and has_table_privilege('service_role', 'public.re_signup_requests', 'UPDATE')
    and has_table_privilege('service_role', 'public.re_signup_blocks', 'SELECT')
    and has_table_privilege('service_role', 'public.re_signup_blocks', 'INSERT')
    and has_table_privilege('service_role', 'public.re_signup_blocks', 'UPDATE')
  union all
  select 5, 'nobody can delete from or truncate either table (append-only)',
    not (has_table_privilege('service_role', 'public.re_signup_requests', 'DELETE')
      or has_table_privilege('service_role', 'public.re_signup_requests', 'TRUNCATE')
      or has_table_privilege('service_role', 'public.re_signup_blocks', 'DELETE')
      or has_table_privilege('service_role', 'public.re_signup_blocks', 'TRUNCATE')
      or has_table_privilege('anon', 'public.re_signup_requests', 'DELETE')
      or has_table_privilege('authenticated', 'public.re_signup_blocks', 'DELETE'))
  union all
  select 6, 'anon and authenticated cannot read either table',
    not (has_table_privilege('anon', 'public.re_signup_requests', 'SELECT')
      or has_table_privilege('authenticated', 'public.re_signup_requests', 'SELECT')
      or has_table_privilege('anon', 'public.re_signup_blocks', 'SELECT')
      or has_table_privilege('authenticated', 'public.re_signup_blocks', 'SELECT'))
  union all
  select 7, 're_decide_signup: service_role may call it, anon and authenticated may not',
    has_function_privilege('service_role', 'public.re_decide_signup(uuid, text, text, text, text, text)', 'EXECUTE')
    and not has_function_privilege('anon', 'public.re_decide_signup(uuid, text, text, text, text, text)', 'EXECUTE')
    and not has_function_privilege('authenticated', 'public.re_decide_signup(uuid, text, text, text, text, text)', 'EXECUTE')
  union all
  select 8, 'one live block per address (partial unique index) and one request per account',
    exists (select 1 from pg_indexes where indexname = 'uniq_re_signup_blocks_live')
    and exists (select 1 from pg_indexes where indexname = 'uniq_re_signup_requests_user')
  union all
  select 9, 're_signup_requests goes with its account (ON DELETE CASCADE from users)',
    exists (select 1 from pg_constraint c
             where c.conrelid = 'public.re_signup_requests'::regclass and c.contype = 'f'
               and c.confrelid = 'public.users'::regclass and c.confdeltype = 'c')
  union all
  select 10, 'registered in the migrations ledger',
    exists (select 1 from public.schema_migrations where filename = '134_signup_approval.sql')
)
select n, what, ok from checks order by n;
