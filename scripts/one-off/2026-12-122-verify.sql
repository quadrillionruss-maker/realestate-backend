-- ============================================================
-- READ-ONLY — confirm migrations/122_totp_replay_guard.sql. Run alone, after it.
-- Every row should say ok = true.
-- ============================================================
with checks(n, what, ok) as (
  select 1, 'the migration is in the ledger',
         exists (select 1 from public.schema_migrations where filename = '122_totp_replay_guard.sql')
  union all
  select 2, 'users.totp_last_step exists as bigint and may be empty',
         exists (select 1 from information_schema.columns
           where table_schema = 'public' and table_name = 'users' and column_name = 'totp_last_step'
             and data_type = 'bigint' and is_nullable = 'YES')
  union all
  select 3, 'service_role can read and write it',
         has_column_privilege('service_role', 'public.users', 'totp_last_step', 'SELECT')
     and has_column_privilege('service_role', 'public.users', 'totp_last_step', 'UPDATE')
  union all
  select 4, 'row level security is still on for users (deny-by-default for anon)',
         (select relrowsecurity from pg_class where oid = 'public.users'::regclass)
)
select n, what, ok from checks order by n;
