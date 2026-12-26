-- 2026-12-logo-hosts-preview.sql — READ ONLY. Run from the file in the Supabase SQL editor.
--
-- Pre-pilot audit C2-L9: a workspace logo must now be a file in Archta's own
-- public-assets bucket (RE_PUBLIC_ASSETS_BUCKET, default "public-assets") on this
-- project's own Storage host. Once the change is deployed, a logo stored anywhere else
-- is no longer shown: not in the app, not on the buyer portal or signing page, and not
-- on a generated receipt, letter or statement. Nothing is deleted or rewritten; the
-- owner uploads the logo again (Settings → Team, or the logo box) to have it back.
--
-- This shows how many workspaces that affects, BEFORE deploying. One row per place a
-- logo can live and per host, with how many logos sit there and whether the path is the
-- own bucket's. The host is printed, never the full address.
--
--   source          teams.logo_url | re_org_settings.logo_url | users.brand_logo_url
--   host            the logo's host (or "(not https)")
--   in_own_bucket   true when the path is /storage/v1/object/public/public-assets/…
--                   Your own project's host is <project-ref>.supabase.co; a row with that
--                   host and in_own_bucket = true is unaffected. Every other row is a logo
--                   that will stop showing.
--   logos           how many
--
-- If RE_PUBLIC_ASSETS_BUCKET is set to something other than public-assets in Render,
-- change the bucket name in the pattern below to match.

with logos as (
  select 'teams.logo_url' as source, logo_url as url from teams where logo_url is not null and logo_url <> ''
  union all
  select 're_org_settings.logo_url', logo_url from re_org_settings where logo_url is not null and logo_url <> ''
  union all
  select 'users.brand_logo_url', brand_logo_url from users where brand_logo_url is not null and brand_logo_url <> ''
)
select
  source,
  case when url ~* '^https://' then lower(substring(url from '^https://([^/:?#]+)')) else '(not https)' end as host,
  (url ~* '^https://[^/?#]+/storage/v1/object/public/public-assets/[^?#]+$'
     and url !~* '(\.\./|/\./|%2e|%2f|\\)') as in_own_bucket,
  count(*) as logos
from logos
group by 1, 2, 3
order by 1, 3, 4 desc;
