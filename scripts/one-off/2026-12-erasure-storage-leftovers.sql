-- ============================================================
-- READ-ONLY. How many stored files erasure and account deletion left behind before
-- migration 129 and the batch D code (audit C1-M6). Changes nothing.
--
-- Run AFTER migrations/129 is applied (it calls re_buyer_storage_prefixes, which 129
-- adds), in the Supabase SQL editor, as one statement (the editor shows only the last
-- result, which is why it is one). Bucket names are the defaults; if RE_DOCUMENTS_BUCKET,
-- RE_MEDIA_BUCKET, RE_BACKUPS_BUCKET or RE_PUBLIC_ASSETS_BUCKET are set on the server,
-- edit the names below to match.
--
-- READING THE RESULT (one row per kind; counts only, no names or paths)
--   anonymised_buyer_files   files still in the folders of buyers already anonymised:
--                            older renders of their documents and voided receipts'
--                            files, which anonymisation before 129 did not remove
--   orphan_workspace_files   files under a workspace id that is neither a team nor a
--                            user any more (a workspace wiped before batch D), per bucket
--   orphan_logos / orphan_avatars / orphan_construction
--                            the same, for logos, profile photos and construction photos
--   backups_older_than_1_day backup ZIPs the new daily expiry will remove on its first run
-- No rows, or zeros, means nothing was left. Removing what is found is a separate,
-- deliberate step (Parked in the batch D report).
-- ============================================================
with anonymised_prefixes as (
  select c.id as customer_id, x.p
    from public.re_customers c
   cross join lateral unnest(public.re_buyer_storage_prefixes(c.organization_id, c.id)) as x(p)
   where c.anonymised_at is not null
),
live_ids as (
  select id::text as id from public.teams
  union
  select id::text from public.users
),
first_segment as (
  select o.bucket_id, o.name, split_part(o.name, '/', 1) as seg1, split_part(o.name, '/', 2) as seg2, o.created_at
    from storage.objects o
   where o.bucket_id in ('re-documents', 're-media', 're-backups', 'public-assets')
)
select 'anonymised_buyer_files' as kind, 're-documents' as bucket,
       count(o.id) as files, count(distinct ap.customer_id) as owners
  from anonymised_prefixes ap
  join storage.objects o on o.bucket_id = 're-documents' and o.name like ap.p || '%'
union all
select 'orphan_workspace_files', f.bucket_id, count(*), count(distinct f.seg1)
  from first_segment f
 where f.bucket_id in ('re-documents', 're-media', 're-backups')
   and f.seg1 ~ '^[0-9a-fA-F-]{36}$'
   and f.seg1 not in (select id from live_ids)
 group by f.bucket_id
union all
select 'orphan_logos', f.bucket_id, count(*), count(distinct f.seg2)
  from first_segment f
 where f.bucket_id = 'public-assets' and f.seg1 = 'logos'
   and f.seg2 not in (select id from live_ids)
 group by f.bucket_id
union all
select 'orphan_avatars', f.bucket_id, count(*), count(distinct f.seg2)
  from first_segment f
 where f.bucket_id = 'public-assets' and f.seg1 = 'avatars'
   and f.seg2 not in (select id::text from public.users)
 group by f.bucket_id
union all
select 'orphan_construction', f.bucket_id, count(*), count(distinct f.seg2)
  from first_segment f
 where f.bucket_id = 're-media' and f.seg1 = 'construction'
   and f.seg2 not in (select id::text from public.re_projects)
 group by f.bucket_id
union all
select 'backups_older_than_1_day', f.bucket_id, count(*), count(distinct f.seg1)
  from first_segment f
 where f.bucket_id = 're-backups' and f.name ~ '/backup-\d{4}-\d{2}-\d{2}-\d{13}\.zip$'
   and f.created_at < now() - interval '1 day'
 group by f.bucket_id
order by 1, 2;
