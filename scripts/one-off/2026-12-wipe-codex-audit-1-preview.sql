-- ============================================================
-- ONE-OFF, READ-ONLY — step 1 of 3: what the wipe of the codex-audit test account will remove.
--
-- Account:  codex-audit-20261207-final2@example.com   (decided: disposable)
-- Solo id:  5e0cdc66-896d-4f52-975e-baa4c9ec2ab4      (the workspace it had before converting)
-- Team id:  251f8f1f-d5a7-4bb3-89f3-7c2bde784f55      (the workspace it converted into)
--
-- Run this alone in the production SQL editor. It changes nothing. Read every row: if anything
-- here is not what you expect (a membership elsewhere, a campaign you do not recognise), do not
-- run step 2 — it would stop on its own for the membership, but not for the campaign.
--
-- OTHER MEMBER ROWS. Step 2 tolerates exactly one kind: status 'invited' AND an address of the
-- shape codex-audit-…@example.com (the audit's own test invite). This preview lists every other
-- member row with a verdict, says whether each invited address also has a user account (with its
-- memberships, teams and any data under its id), and ends with a VERDICT row that applies step 2's
-- own rules: "WILL PROCEED" or "WILL STOP: …". If the verdict says STOP, step 2 will refuse too.
-- ============================================================

with ids as (
  select '5e0cdc66-896d-4f52-975e-baa4c9ec2ab4'::uuid as solo_id,
         '251f8f1f-d5a7-4bb3-89f3-7c2bde784f55'::uuid as team_id,
         'codex-audit-20261207-final2@example.com'::text as email,
         '^codex-audit-[a-z0-9._+-]+@example\.com$'::text as pat,
         array['re_sessions', 're_push_subscriptions', 're_push_notifications']::text[] as incidental
),
-- every member row of the team other than the account being wiped, judged exactly as step 2 judges it
others as (
  select row_number() over (order by m.joined_at, m.id) as n,
         m.id, m.user_id, m.role, m.status, m.invited_email, u.email as user_email,
         lower(coalesce(m.invited_email, u.email)) as em,
         case when m.status <> 'invited' then 'STOPS: not an invite (status ' || m.status || ')'
              when m.invited_email is null and u.email is null then 'STOPS: no email, cannot be recognised'
              when (m.invited_email is not null and lower(m.invited_email) !~ ids.pat)
                or (u.email is not null and lower(u.email) !~ ids.pat) then 'STOPS: not a codex-audit-…@example.com address'
              else 'tolerated (invited, codex-audit address)' end as verdict
    from public.team_members m
    left join public.users u on u.id = m.user_id
    cross join ids
   where m.team_id = ids.team_id and m.user_id is distinct from ids.solo_id
),
-- user accounts behind the tolerated invited rows (by the row's user id or by its address)
second as (
  select distinct u.id, u.email
    from public.users u, ids
   where (u.id in (select o.user_id from others o where o.user_id is not null)
          or lower(u.email) in (select o.em from others o where o.em is not null))
     and exists (select 1 from others o where o.verdict like 'tolerated%' and (o.user_id = u.id or o.em = lower(u.email)))
),
-- rows under each user id in every table carrying organization_id
raw as (
  select o.relname,
         ((xpath('/row/org/text()', r))[1]::text)::uuid as org,
         ((xpath('/row/n/text()', r))[1]::text)::bigint as n
    from (select c.relname::text as relname
            from pg_class c
            join pg_namespace ns on ns.oid = c.relnamespace
            join pg_attribute a on a.attrelid = c.oid and a.attname = 'organization_id' and not a.attisdropped
           where ns.nspname = 'public' and c.relkind in ('r', 'p')) o
    cross join lateral unnest(xpath('/table/row', query_to_xml(
      format($q$select organization_id as org, count(*) as n
                  from public.%I
                 where organization_id in ('5e0cdc66-896d-4f52-975e-baa4c9ec2ab4', '251f8f1f-d5a7-4bb3-89f3-7c2bde784f55')
                    or organization_id in (select u.id from public.users u
                         where u.id in (select m.user_id from public.team_members m
                                         where m.team_id = '251f8f1f-d5a7-4bb3-89f3-7c2bde784f55' and m.user_id is not null
                                           and m.user_id <> '5e0cdc66-896d-4f52-975e-baa4c9ec2ab4')
                            or lower(u.email) in (select lower(m.invited_email) from public.team_members m
                                         where m.team_id = '251f8f1f-d5a7-4bb3-89f3-7c2bde784f55' and m.invited_email is not null
                                           and lower(m.invited_email) <> 'codex-audit-20261207-final2@example.com'))
                 group by organization_id$q$, o.relname), false, false, ''))) as r
),
second_state as (
  select s.id, s.email,
         (select count(*) from public.teams t where t.owner_id = s.id) as teams_owned,
         (select count(*) from public.team_members m, ids
           where (m.user_id = s.id or lower(coalesce(m.invited_email, '')) = lower(s.email))
             and not (m.team_id = ids.team_id and m.status = 'invited')) as other_memberships,
         (select coalesce(string_agg(r.relname || ':' || r.n, ', '), '') from raw r, ids
           where r.org = s.id and not (r.relname = any (ids.incidental))) as own_data,
         (select coalesce(string_agg(r.relname || ':' || r.n, ', '), '') from raw r, ids
           where r.org = s.id and r.relname = any (ids.incidental)) as login_artefacts
    from second s
),
problems as (
  select 'member row ' || o.n || ' (' || coalesce(o.user_email, o.invited_email, '?') || '): ' || o.verdict as p from others o where o.verdict like 'STOPS%'
  union all
  select 'invited address ' || coalesce(s.email, s.id::text) || ' has a user account that owns a team' from second_state s where s.teams_owned > 0
  union all
  select 'invited address ' || coalesce(s.email, s.id::text) || ' has ' || s.other_memberships || ' other membership/invite row(s)' from second_state s where s.other_memberships > 0
  union all
  select 'invited address ' || coalesce(s.email, s.id::text) || ' owns data under its own id (' || s.own_data || ')' from second_state s where s.own_data <> ''
  union all
  select 'the account itself: ' || w.p from (
    select 'no user with that email' as p where not exists (select 1 from public.users u, ids where lower(u.email) = ids.email)
    union all
    select 'the email belongs to id ' || u.id || ', not the solo id' from public.users u, ids where lower(u.email) = ids.email and u.id <> ids.solo_id
    union all
    select 'the team does not exist or is owned by someone else' from ids where not exists (select 1 from public.teams t where t.id = ids.team_id and t.owner_id = ids.solo_id)
    union all
    select 'the user belongs to ' || count(*) || ' other team(s)' from public.team_members m, ids where m.user_id = ids.solo_id and m.team_id <> ids.team_id having count(*) > 0
  ) w
),
facts as (
  select 1 as ord, 'user' as what,
         coalesce((select u.id::text || ' · ' || u.email || ' · created ' || u.created_at::text
                     from public.users u, ids where u.email = ids.email), '(NO SUCH USER)') as detail
  union all
  select 2, 'user id matches the solo id',
         coalesce((select (u.id = ids.solo_id)::text from public.users u, ids where u.email = ids.email), 'n/a')
  union all
  select 3, 'team',
         coalesce((select t.id::text || ' · "' || t.name || '" · owner ' || coalesce(t.owner_id::text, 'none') || ' · created ' || t.created_at::text
                     from public.teams t, ids where t.id = ids.team_id), '(NO SUCH TEAM)')
  union all
  select 4, 'members of the team (every status)',
         coalesce((select string_agg(coalesce(u.email, m.invited_email, '?') || ' [' || m.role || ', ' || m.status || ']', '; ' order by m.joined_at)
                     from public.team_members m left join public.users u on u.id = m.user_id, ids where m.team_id = ids.team_id), '(none)')
  union all
  select 4 + o.n::numeric / 100, 'other member row ' || o.n,
         coalesce(o.user_email, o.invited_email, '?') || ' [' || o.role || ', ' || o.status || '] → ' || o.verdict
    from others o
  union all
  select 4.5, 'other member rows in the team', (select count(*) from others)::text
  union all
  select 4.6, 'invited addresses that also have a user account',
         coalesce((select string_agg(s.email, '; ') from second s), '(none)')
  union all
  select 4.7, 'user account ' || coalesce(s.email, s.id::text),
         'id ' || s.id || ' · teams owned ' || s.teams_owned || ' · other memberships/invites ' || s.other_memberships
           || ' · data under its own id: ' || coalesce(nullif(s.own_data, ''), '(none)')
           || ' · login artefacts (ignored, cascade away): ' || coalesce(nullif(s.login_artefacts, ''), '(none)')
           || ' → ' || case when s.teams_owned = 0 and s.other_memberships = 0 and s.own_data = '' then 'will be DELETED with the wipe' else 'STOPS the wipe' end
    from second_state s
  union all
  select 5, 'this user''s memberships in ANY team (every status)',
         coalesce((select string_agg(m.team_id::text || ' [' || m.role || ', ' || m.status || ']', '; ')
                     from public.team_members m, ids where m.user_id = (select u.id from public.users u where u.email = ids.email)), '(none)')
  union all
  select 6, 'campaigns created by this user or in either workspace',
         coalesce((select string_agg(c.id::text || ' · "' || c.name || '" · org ' || c.organization_id::text || ' · ' || c.status, '; ')
                     from public.re_campaigns c, ids
                    where c.organization_id in (ids.solo_id, ids.team_id)
                       or c.created_by = (select u.id from public.users u where u.email = ids.email)), '(none)')
  union all
  select 7, 'admin_wipe_organization exists',
         (to_regprocedure('public.admin_wipe_organization(uuid)') is not null)::text
  union all
  select 8, 'VERDICT — step 2 (the wipe) with these rules',
         case when (select count(*) from problems) = 0 then 'WILL PROCEED'
              else 'WILL STOP: ' || (select string_agg(p, ' | ') from problems) end
),
counts as (
  select 10 as ord,
         'rows in ' || r.relname || ' under ' ||
           case when r.org = '5e0cdc66-896d-4f52-975e-baa4c9ec2ab4' then 'the SOLO id'
                when r.org = '251f8f1f-d5a7-4bb3-89f3-7c2bde784f55' then 'the TEAM id'
                else 'the INVITED USER''S id ' || r.org::text end as what,
         r.n::text as detail
    from raw r
)
select what, detail from (
  select ord, what, detail from facts
  union all
  select ord, what, detail from counts
) x
order by ord, what;
