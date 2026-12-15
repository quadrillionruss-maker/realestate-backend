-- ============================================================
-- ONE-OFF, READ-ONLY — step 3 of 3: confirm the phone normalisation.
--
-- Run alone, after step 2, from this file. Paste the same TOKEN as in step 2 (it is only used for
-- check 6). Every row should say ok = true. Check 6 is the one that can legitimately say false on a
-- live workspace: it compares the fingerprint of every buyer's ORIGINAL phone number with the one
-- step 1 took. Step 2 itself proved, in its own transaction, that it changed none; a difference here
-- means someone added or edited a buyer's number since step 1, which is normal on production.
-- ============================================================

with p as (select 'PASTE-THE-TOKEN-FROM-STEP-1-HERE'::text as token),
src as (
  select c.id, c.organization_id, c.phone, c.phone_status, c.phone_e164, c.anonymised_at,
         q.kind, q.digits,
         case q.kind when 'nigerian' then 'valid_ng' when 'international' then 'international_unverified' else 'invalid' end as want_status,
         case when q.digits is not null then '+' || q.digits end as want_e164
    from public.re_customers c cross join lateral public.re_phone_parse(c.phone) q
   where c.phone is not null and q.kind <> 'empty' and c.anonymised_at is null
),
tok as (select left(md5(coalesce(string_agg(id::text || ':' || md5(phone), ',' order by id), '')), 12) as token, count(*) as n from src)
select 1 as ord, 'migration 114 is in place (function, both columns, trigger)' as what,
       to_regprocedure('public.re_phone_parse(text)') is not null
       and (select count(*) from information_schema.columns where table_schema = 'public' and table_name = 're_customers' and column_name in ('phone_status', 'phone_e164')) = 2
       and exists (select 1 from pg_trigger where tgname = 'trg_re_customers_phone_derive' and tgrelid = 'public.re_customers'::regclass and not tgisinternal) as ok,
       null::text as detail
union all
select 2, 'every buyer with a number has the state its number gives',
       (select count(*) from src where phone_status is distinct from want_status) = 0,
       (select count(*) from src where phone_status is distinct from want_status) || ' differ'
union all
select 3, 'every buyer with a number has the normal form its number gives (and invalid ones have none)',
       (select count(*) from src where phone_e164 is distinct from want_e164) = 0,
       (select count(*) from src where phone_e164 is distinct from want_e164) || ' differ'
union all
select 4, 'no buyer without a number, or an anonymised one, carries a state or a normal form',
       not exists (select 1 from public.re_customers c
                    where (c.phone_status is not null or c.phone_e164 is not null)
                      and (c.anonymised_at is not null or c.phone is null or not exists (select 1 from public.re_phone_parse(c.phone) q where q.kind <> 'empty'))),
       (select count(*) from public.re_customers c
                    where (c.phone_status is not null or c.phone_e164 is not null)
                      and (c.anonymised_at is not null or c.phone is null or not exists (select 1 from public.re_phone_parse(c.phone) q where q.kind <> 'empty'))) || ' stray'
union all
select 5, 'no invalid number has a normal form, so nothing can match or send to it',
       not exists (select 1 from public.re_customers where phone_status = 'invalid' and phone_e164 is not null), null
union all
select 6, 'the original phone numbers are the ones step 1 read (fingerprint equal)',
       (select token from tok) = (select token from p),
       'now ' || (select token from tok) || ' over ' || (select n from tok) || ' buyers; step 1 gave ' || (select token from p)
union all
select 7, 'outcome today: valid Nigerian / international / invalid', true,
       (select count(*) filter (where phone_status = 'valid_ng') || ' / ' || count(*) filter (where phone_status = 'international_unverified') || ' / ' || count(*) filter (where phone_status = 'invalid') from src)
order by ord;
