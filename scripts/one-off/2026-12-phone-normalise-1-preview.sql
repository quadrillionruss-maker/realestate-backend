-- ============================================================
-- ONE-OFF, READ-ONLY — step 1 of 3: what normalising the EXISTING buyer phone numbers would do.
--
-- Run this alone, from this file (do not save it as a snippet). It changes nothing.
-- Needs migrations/114 applied first (it uses public.re_phone_parse, the SQL twin of
-- frontend/phone.js, and the two columns re_customers.phone_e164 / phone_status).
--
-- THE NUMBERS ARE NOT REWRITTEN. `phone` — what the person typed — is never touched by any of
-- the three steps. Step 2 fills in only the two columns beside it, for rows that do not have
-- them yet (a buyer added after migration 114 already does).
--
-- READ THESE ROWS (section by section, ord 1 → 6):
--   1  TOKEN         copy the value in `detail` into step 2 (and 3). Step 2 refuses to run without
--                    it, and refuses again if any buyer's phone number was added, edited or removed
--                    after this ran: it is a fingerprint of every phone number this preview read.
--   2  OUTCOME       how many buyers fall in each state, and how many rows step 2 would change.
--                    "no number" rows (blank phone) and anonymised buyers are left exactly as they are.
--   3  WORKSPACE     the same, per workspace.
--   4  SHARED        one normalised number held by more than one buyer in the SAME workspace:
--                    two spellings of one number that the old, text-based matching missed. Often a
--                    couple or a family; sometimes a duplicate buyer. Nothing here merges them.
--   5  INVALID       every number that is not valid and so will never be sent to, with the reason.
--                    Masked: only the last four digits are shown. Buyer ids are the first 8 characters.
--   6  END           confirms the list in 5 was not cut off.
-- Soft-deleted buyers are counted too (a restored buyer must not come back unnormalised).
-- ============================================================

with checks as (
  select
    (to_regprocedure('public.re_phone_parse(text)') is not null
     and exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 're_customers' and column_name = 'phone_status')
     and exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 're_customers' and column_name = 'phone_e164')) as ready
),
src as (
  select c.id, c.organization_id, c.phone, c.deleted_at, c.phone_status, c.phone_e164,
         p.kind, p.digits, p.reason,
         case p.kind when 'nigerian' then 'valid_ng' when 'international' then 'international_unverified' else 'invalid' end as want_status,
         case when p.digits is not null then '+' || p.digits end as want_e164
    from public.re_customers c
    cross join lateral public.re_phone_parse(c.phone) p
   where c.phone is not null and p.kind <> 'empty' and c.anonymised_at is null
),
tok as (
  select left(md5(coalesce(string_agg(id::text || ':' || md5(phone), ',' order by id), '')), 12) as token, count(*) as n from src
),
sections as (
  select 1 as ord, 'TOKEN' as section,
         (select case when ready then 'paste this into step 2 and step 3' else 'STOP — apply migration 114 first (re_phone_parse or the two columns are missing)' end from checks) as item,
         (select n from tok) as n,
         (select token from tok) as detail
  union all
  select 2, 'OUTCOME', want_status || '  (' || count(*) filter (where phone_status is distinct from want_status or phone_e164 is distinct from want_e164) || ' would change)', count(*), null
    from src group by want_status
  union all
  select 2, 'OUTCOME', 'rows step 2 would change, in total', count(*) filter (where phone_status is distinct from want_status or phone_e164 is distinct from want_e164), null from src
  union all
  select 2, 'OUTCOME', 'no number on file (blank) or anonymised: left as they are',
         (select count(*) from public.re_customers c where c.anonymised_at is not null or c.phone is null or not exists (select 1 from public.re_phone_parse(c.phone) q where q.kind <> 'empty')), null
  union all
  select 3, 'WORKSPACE', left(s.organization_id::text, 8) || coalesce('  ' || t.name, ''), count(*),
         count(*) filter (where s.want_status = 'valid_ng') || ' valid NG, '
         || count(*) filter (where s.want_status = 'international_unverified') || ' international, '
         || count(*) filter (where s.want_status = 'invalid') || ' invalid'
    from src s left join public.teams t on t.id = s.organization_id
   group by s.organization_id, t.name
  union all
  select 4, 'SHARED', left(g.organization_id::text, 8) || '  ' || '••••' || right(g.want_e164, 4), g.n,
         g.n || ' buyers (' || g.deleted || ' soft-deleted), ids ' || g.ids
    from (select organization_id, want_e164, count(*) as n, count(*) filter (where deleted_at is not null) as deleted,
                 string_agg(left(id::text, 8), ', ' order by id) as ids
            from src where want_e164 is not null
           group by organization_id, want_e164 having count(*) > 1) g
  union all
  select 5, 'INVALID', left(organization_id::text, 8) || '  buyer ' || left(id::text, 8) || '  ••••' || right(regexp_replace(phone, '[^0-9]', '', 'g'), 4),
         null, reason || case when deleted_at is not null then '  (soft-deleted)' else '' end
    from (select * from src where want_status = 'invalid' order by organization_id, id limit 1000) i
  union all
  select 6, 'END', 'invalid numbers in total (section 5 lists at most 1000)', count(*) filter (where want_status = 'invalid'), null from src
)
select ord, section, item, n, detail from sections order by ord, item;
