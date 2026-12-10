-- ============================================================
-- ONE-OFF, READ-ONLY — step 3 of 3: confirm the codex-audit wipe.
--
-- Run alone, after step 2. Expected:
--   every "should be" row says ok = true (rows 1 and 6 cover BOTH emails: the account and the audit's
--   own invited test member, codex-audit-second-20261208@example.com)
--   and the two re_admin_actions rows are present (the platform's trace; it is meant to stay).
-- ============================================================

with ids as (
  select '5e0cdc66-896d-4f52-975e-baa4c9ec2ab4'::uuid as solo_id,
         '251f8f1f-d5a7-4bb3-89f3-7c2bde784f55'::uuid as team_id,
         'codex-audit-20261207-final2@example.com'::text as email,
         'codex-audit-second-20261208@example.com'::text as email2
),
leftover as (
  select o.relname,
         (xpath('/row/n/text()', r))[1]::text::bigint as n
    from (select c.relname::text as relname
            from pg_class c
            join pg_namespace ns on ns.oid = c.relnamespace
            join pg_attribute a on a.attrelid = c.oid and a.attname = 'organization_id' and not a.attisdropped
           where ns.nspname = 'public' and c.relkind in ('r', 'p')) o
    cross join lateral unnest(xpath('/table/row', query_to_xml(
      format($q$select count(*) as n from public.%I
                 where organization_id in ('5e0cdc66-896d-4f52-975e-baa4c9ec2ab4', '251f8f1f-d5a7-4bb3-89f3-7c2bde784f55')$q$, o.relname), false, false, ''))) as r
)
select 1 as ord, 'user is gone (the account, by email and by id)' as what,
       not exists (select 1 from public.users u, ids where lower(u.email) = ids.email or u.id = ids.solo_id) as ok, null::text as detail
union all
select 2, 'team is gone, with its memberships',
       not exists (select 1 from public.teams t, ids where t.id = ids.team_id)
       and not exists (select 1 from public.team_members m, ids where m.team_id = ids.team_id), null
union all
select 3, 'no campaign left in either workspace',
       not exists (select 1 from public.re_campaigns c, ids where c.organization_id in (ids.solo_id, ids.team_id)), null
union all
select 4, 'no table holds a row under either id',
       coalesce((select sum(n) from leftover), 0) = 0,
       (select string_agg(relname || ':' || n, ', ') from leftover where n > 0)
union all
select 5, 'the platform trace is there (expected: 2 rows, kept on purpose)',
       (select count(*) from public.re_admin_actions a, ids where a.target_org_id in (ids.solo_id, ids.team_id)) >= 2,
       (select count(*)::text from public.re_admin_actions a, ids where a.target_org_id in (ids.solo_id, ids.team_id))
union all
select 6, 'the second email is gone everywhere: no user, no member or invite row in any team',
       not exists (select 1 from public.users u, ids where lower(u.email) = ids.email2)
       and not exists (select 1 from public.team_members m, ids where lower(coalesce(m.invited_email, '')) = ids.email2),
       (select string_agg(m.team_id::text || ' [' || m.status || ']', ', ') from public.team_members m, ids where lower(coalesce(m.invited_email, '')) = ids.email2)
union all
select 7, 'no member row of any kind remains in the wiped team',
       not exists (select 1 from public.team_members m, ids where m.team_id = ids.team_id),
       null
order by ord;
