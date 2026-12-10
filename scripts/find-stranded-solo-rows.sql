-- ============================================================
-- READ-ONLY. Finds rows stranded under an old SOLO user id after a conversion to
-- a team (the defect migrations/111 fixes).
--
-- Before 111, POST /settings/team moved only 15 of the 67 tables that carry
-- organization_id, and carried on past a table that failed. A workspace converted
-- before 111 may therefore still hold rows under the owner's own user id — in
-- escrow, messages, activities, hardship and financing requests, legal cases,
-- handover, the decision ledger, AI conversations, reconciliation, approvals,
-- campaigns, community, contractors, referrals, and the rest. Nobody is a member
-- of that id any more, so those rows are invisible.
--
-- Paste the whole file into the Supabase SQL editor and run it (it is one SELECT;
-- the editor shows only the last result, which is why it is one). It changes
-- nothing. It reads the table list from the catalogue, so it covers tables added
-- after it was written.
--
-- WHICH IDS ARE "OLD SOLO IDS": a user id that
--   (a) owns a team (teams.owner_id), or
--   (b) is named as previous_organization_id in a 'team.created' audit entry.
-- Both are evidence of a conversion. (a) alone can include a person who converted,
-- left, and later started again as a solo account — which is why the result shows
-- whether the user is still an active member of a team, and how many of the rows
-- were created BEFORE the conversion (created_before_conversion). Rows created
-- before the conversion are stranded for certain; rows created after it under the
-- user id mean the person went back to working solo, and need a human look.
--
-- READING THE RESULT
--   table_name                the table holding the stranded rows
--   old_solo_id / owner_email whose solo workspace they were
--   team_ids                  the team(s) that user owns now (where the rows belong)
--   converted_at              earliest conversion evidence
--   rows                      rows found under the old id in that table
--   created_before_conversion rows with created_at earlier than converted_at (NULL
--                             where the table has no created_at)
--   still_team_member         the user has an active team membership today
-- No rows back = nothing stranded.
--
-- This only finds. Moving them is not one statement: the team already holds the
-- rows made since the conversion, and a straight move can collide with a unique
-- index (settings, templates, one-row-per-workspace tables). Decide per case.
-- ============================================================

with candidates as (
  select u.id as old_id,
         min(ev.at) as converted_at
    from (
      select t.owner_id as id, t.created_at as at
        from public.teams t
       where t.owner_id is not null
      union all
      select (a.metadata ->> 'previous_organization_id')::uuid, a.created_at
        from public.re_audit_log a
       where a.action = 'team.created'
         and a.metadata ->> 'previous_organization_id' ~ '^[0-9a-fA-F-]{36}$'
    ) ev
    join public.users u on u.id = ev.id
   group by u.id
),
org_tables as (
  select c.relname::text as table_name,
         exists (select 1 from pg_attribute ca
                  where ca.attrelid = c.oid and ca.attname = 'created_at' and not ca.attisdropped) as has_created_at
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    join pg_attribute a on a.attrelid = c.oid and a.attname = 'organization_id' and not a.attisdropped
   where n.nspname = 'public' and c.relkind in ('r', 'p')
),
found as (
  select o.table_name,
         o.has_created_at,
         (xpath('/row/org/text()', r))[1]::text::uuid as old_id,
         (xpath('/row/n/text()', r))[1]::text::bigint as rows,
         nullif((xpath('/row/before/text()', r))[1]::text, '')::bigint as created_before_ids
    from org_tables o
    cross join lateral unnest(xpath('/table/row', query_to_xml(
      format(
        'select s.organization_id as org, count(*) as n, ' ||
        case when o.has_created_at
          then 'count(*) filter (where s.created_at < c.converted_at)'
          else 'null::bigint' end ||
        ' as before
           from public.%I s
           join (select old_id, converted_at from (
                   select u.id as old_id, min(ev.at) as converted_at from (
                     select t.owner_id as id, t.created_at as at from public.teams t where t.owner_id is not null
                     union all
                     select (a.metadata ->> ''previous_organization_id'')::uuid, a.created_at
                       from public.re_audit_log a
                      where a.action = ''team.created'' and a.metadata ->> ''previous_organization_id'' ~ ''^[0-9a-fA-F-]{36}$''
                   ) ev join public.users u on u.id = ev.id group by u.id) q) c
             on c.old_id = s.organization_id
          group by s.organization_id', o.table_name),
      false, false, ''))) as r
)
select f.table_name,
       f.old_id                                         as old_solo_id,
       u.email                                          as owner_email,
       (select string_agg(t.id::text, ', ') from public.teams t where t.owner_id = f.old_id) as team_ids,
       c.converted_at,
       f.rows,
       f.created_before_ids                             as created_before_conversion,
       exists (select 1 from public.team_members m
                where m.user_id = f.old_id and m.status = 'active') as still_team_member
  from found f
  join candidates c on c.old_id = f.old_id
  join public.users u on u.id = f.old_id
 order by f.rows desc, f.table_name, f.old_id;
