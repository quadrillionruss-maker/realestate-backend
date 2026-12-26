-- Read-only check that migrations/130_security_hygiene.sql took effect. One row per
-- check; every "ok" must be true. Changes nothing.
with
  coverage_fn as (select to_regprocedure('public.re_wipe_coverage()') as oid),
  transfer_fn as (select to_regprocedure('public.re_transfer_workspace_owner(uuid, uuid, uuid)') as oid),
  checks(n, what, ok) as (
    select 1, 're_wipe_coverage exists; service_role can execute it, anon and authenticated cannot',
      (select oid is not null from coverage_fn)
      and has_function_privilege('service_role', 'public.re_wipe_coverage()', 'EXECUTE')
      and not has_function_privilege('anon', 'public.re_wipe_coverage()', 'EXECUTE')
      and not has_function_privilege('authenticated', 'public.re_wipe_coverage()', 'EXECUTE')
    union all
    select 2, 'admin_wipe_organization clears every table with an organization_id column (no row below is uncovered)',
      not exists (select 1 from public.re_wipe_coverage() c where not c.covered)
    union all
    select 3, 'admin_wipe_organization still names the tables of 113, 117, 120 and 124',
      (select bool_and(c.named) from public.re_wipe_coverage() c
        where c.table_name in ('re_inquiries', 're_inquiry_stage_events', 're_velocity_snapshots',
                               're_subscription_changes', 're_ai_usage'))
    union all
    select 4, 'team_members and re_branch_access_grants have invite_token_hash',
      exists (select 1 from information_schema.columns where table_schema = 'public'
               and table_name = 'team_members' and column_name = 'invite_token_hash')
      and exists (select 1 from information_schema.columns where table_schema = 'public'
               and table_name = 're_branch_access_grants' and column_name = 'invite_token_hash')
    union all
    select 5, 'every invitation still holding a plain token also has its hash (the backfill ran)',
      not exists (select 1 from public.team_members where invite_token is not null and invite_token_hash is null)
      and not exists (select 1 from public.re_branch_access_grants where invite_token is not null and invite_token_hash is null)
    union all
    select 6, 'each hash matches its plain token where both are present',
      not exists (select 1 from public.team_members where invite_token is not null
                   and invite_token_hash <> encode(sha256(convert_to(invite_token, 'UTF8')), 'hex'))
      and not exists (select 1 from public.re_branch_access_grants where invite_token is not null
                   and invite_token_hash <> encode(sha256(convert_to(invite_token, 'UTF8')), 'hex'))
    union all
    select 7, 'the two hash columns are unique (partial unique indexes present)',
      exists (select 1 from pg_indexes where schemaname = 'public' and indexname = 'uniq_re_team_members_invite_token_hash')
      and exists (select 1 from pg_indexes where schemaname = 'public' and indexname = 'uniq_re_branch_access_invite_token_hash')
    union all
    select 8, 're_transfer_workspace_owner exists; service_role can execute it, anon and authenticated cannot',
      (select oid is not null from transfer_fn)
      and has_function_privilege('service_role', 'public.re_transfer_workspace_owner(uuid, uuid, uuid)', 'EXECUTE')
      and not has_function_privilege('anon', 'public.re_transfer_workspace_owner(uuid, uuid, uuid)', 'EXECUTE')
      and not has_function_privilege('authenticated', 'public.re_transfer_workspace_owner(uuid, uuid, uuid)', 'EXECUTE')
    union all
    select 9, 're_sessions has impersonated_by',
      exists (select 1 from information_schema.columns where table_schema = 'public'
               and table_name = 're_sessions' and column_name = 'impersonated_by')
    union all
    select 10, '130 is registered in schema_migrations',
      exists (select 1 from schema_migrations where filename = '130_security_hygiene.sql')
  )
select n, what, coalesce(ok, false) as ok from checks order by n;
