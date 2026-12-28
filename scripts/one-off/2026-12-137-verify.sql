-- Read-only check for migrations/137_group_branches.sql. Run in the SQL editor after applying it.
-- Every row must read ok = true.
select 1 as n, 'the seven new columns exist' as what,
       count(*) = 7 as ok,
       string_agg(table_name || '.' || column_name, ', ' order by table_name, column_name) as detail
  from information_schema.columns
 where table_schema = 'public'
   and ((table_name = 'teams' and column_name in
          ('location', 'archived_at', 'archived_by', 'removed_from_group_id', 'removed_from_group_at', 'creation_key'))
     or (table_name = 'team_members' and column_name = 'invited_name'))
union all
select 2, 'one branch per submission: the unique index exists',
       count(*) = 1, max(indexdef)
  from pg_indexes where schemaname = 'public' and indexname = 'uniq_teams_owner_creation_key'
union all
select 3, 're_create_branch: service_role only',
       count(*) = 1
         and bool_and(not has_function_privilege('anon', p.oid, 'execute'))
         and bool_and(not has_function_privilege('authenticated', p.oid, 'execute'))
         and bool_and(not has_function_privilege('public', p.oid, 'execute'))
         and bool_and(has_function_privilege('service_role', p.oid, 'execute'))
         and bool_and(not p.prosecdef),
       max(p.oid::regprocedure::text)
  from pg_proc p join pg_namespace ns on ns.oid = p.pronamespace
 where ns.nspname = 'public' and p.proname = 're_create_branch'
union all
select 4, 'recorded in schema_migrations', count(*) = 1, max(filename)
  from schema_migrations where filename = '137_group_branches.sql'
union all
select 5, 'no workspace without an owner was made by it',
       count(*) = 0, string_agg(t.id::text, ', ')
  from teams t
 where t.creation_key is not null
   and not exists (select 1 from team_members m
                    where m.team_id = t.id and m.role = 'owner' and m.status = 'active')
order by n;
