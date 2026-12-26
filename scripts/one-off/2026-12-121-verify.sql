-- ============================================================
-- READ-ONLY — confirm migrations/121_branch_access_links.sql. Run alone, after it.
-- Every row should say ok = true.
-- ============================================================
with checks(n, what, ok) as (
  select 1, 'the migration is in the ledger',
         exists (select 1 from public.schema_migrations where filename = '121_branch_access_links.sql')
  union all
  select 2, 'the three link columns exist',
         (select count(*) = 3 from information_schema.columns
           where table_schema = 'public' and table_name = 're_branch_access_grants'
             and column_name in ('invited_email', 'invite_token', 'invite_expires_at'))
  union all
  select 3, 'a pending invitation may have no account',
         (select is_nullable = 'YES' from information_schema.columns
           where table_schema = 'public' and table_name = 're_branch_access_grants' and column_name = 'user_id')
  union all
  select 4, 'active access always names an account',
         exists (select 1 from pg_constraint where conname = 're_branch_access_grants_holder_check')
  union all
  select 5, 'one link per token, one waiting invitation per address per branch',
         (select count(*) = 2 from pg_indexes where schemaname = 'public'
           and indexname in ('uniq_re_branch_access_invite_token', 'uniq_re_branch_access_invite_email'))
  union all
  select 6, 'existing access is untouched: every active grant still names its account',
         not exists (select 1 from public.re_branch_access_grants where status = 'active' and user_id is null)
)
select n, what, ok from checks order by n;
