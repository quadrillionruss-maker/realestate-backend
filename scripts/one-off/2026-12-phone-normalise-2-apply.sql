-- ============================================================
-- ONE-OFF — step 2 of 3: fill in the normalised phone and its state for EXISTING buyers.
--
-- Run step 1 first, read it, then paste its TOKEN below and run this file on its own (do not
-- save it as a snippet). Needs migrations/114.
--
-- ── WHAT IT CHANGES ────────────────────────────────────────────────────────
-- re_customers.phone_e164 and re_customers.phone_status — nothing else, on no other table.
-- `phone`, `organization_id` and every other column are left exactly as they were: the script
-- takes a fingerprint of (id, phone) and of (id, organization_id) before and after, inside the
-- same transaction, and undoes everything if either differs.
--
-- ── HOW IT STAYS INSIDE THE RULES ──────────────────────────────────────────
--   * Tenant isolation: the update runs once per workspace, each statement filtered on that
--     workspace's own organization_id, and each row is derived from its OWN phone number only.
--     No row is ever compared with, copied from or moved to another workspace; nothing joins
--     across them. (Running as the SQL editor's owner role bypasses row-level security, as every
--     one-off here does; that is why the per-workspace filter and the fingerprints are explicit.)
--   * Append-only tables: none is touched. This updates re_customers only, which is not one of
--     the append-only tables (migrations/107, 112), and it deletes nothing. No audit row, message
--     or notification is written — a backfill is not a buyer-facing event.
--   * Erased buyers: anonymised buyers are skipped (their normal form must stay empty).
--   * The migration-114 trigger fires only on INSERT or UPDATE OF phone; this never updates
--     `phone`, so the trigger does not run and cannot re-derive anything differently.
--
-- ── IT REFUSES TO RUN ──────────────────────────────────────────────────────
--   * until the token below has been pasted from step 1 ("run step 1 first");
--   * if any buyer's phone number was added, edited or removed since step 1 (the token no
--     longer matches): run step 1 again;
--   * if migration 114 is not applied (the function, the two columns, or the trigger).
--
-- ── IDEMPOTENT ─────────────────────────────────────────────────────────────
-- It only touches a row whose two columns differ from what its phone number says they should be.
-- Run it twice and the second run changes 0 rows (it says so). It is one transaction: any error
-- or failed check undoes everything and changes nothing.
-- ============================================================

do $apply$
declare
  v_token constant text := 'PASTE-THE-TOKEN-FROM-STEP-1-HERE';

  v_now_token text;
  v_n_scope bigint;
  v_phone_before text;
  v_phone_after text;
  v_org_before text;
  v_org_after text;
  v_rows_before bigint;
  v_rows_after bigint;
  v_org uuid;
  v_changed bigint;
  v_changed_total bigint := 0;
  v_workspaces bigint := 0;
  v_bad bigint;
begin
  -- ── 1. Refuse unless the preview was run and still describes the data ─────
  if v_token = 'PASTE-THE-TOKEN-FROM-STEP-1-HERE' or v_token is null or btrim(v_token) = '' then
    raise exception 'STOP: step 1 has not been run. Run 2026-12-phone-normalise-1-preview.sql, read it, paste its TOKEN into this file, then run this. Nothing was changed.';
  end if;
  if to_regprocedure('public.re_phone_parse(text)') is null
     or not exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 're_customers' and column_name = 'phone_status')
     or not exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 're_customers' and column_name = 'phone_e164') then
    raise exception 'STOP: migration 114 is not applied (re_phone_parse or the phone_e164 / phone_status columns are missing). Nothing was changed.';
  end if;
  if not exists (select 1 from pg_trigger where tgname = 'trg_re_customers_phone_derive' and tgrelid = 'public.re_customers'::regclass and not tgisinternal) then
    raise exception 'STOP: the migration-114 trigger is missing, so buyers added after this would not be normalised. Apply migration 114. Nothing was changed.';
  end if;

  select left(md5(coalesce(string_agg(c.id::text || ':' || md5(c.phone), ',' order by c.id), '')), 12), count(*)
    into v_now_token, v_n_scope
    from public.re_customers c cross join lateral public.re_phone_parse(c.phone) p
   where c.phone is not null and p.kind <> 'empty' and c.anonymised_at is null;
  if v_now_token is distinct from v_token then
    raise exception 'STOP: the phone numbers changed since step 1 ran (token % now, % in this file; % buyers in scope). Run step 1 again and paste the new token. Nothing was changed.', v_now_token, v_token, v_n_scope;
  end if;

  -- ── 2. Fingerprint what must not change ───────────────────────────────────
  select md5(coalesce(string_agg(id::text || ':' || coalesce(phone, '<null>'), ',' order by id), '')),
         md5(coalesce(string_agg(id::text || ':' || organization_id::text, ',' order by id), '')),
         count(*)
    into v_phone_before, v_org_before, v_rows_before
    from public.re_customers;

  -- ── 3. One workspace at a time, each row from its own phone number ────────
  for v_org in
    select distinct c.organization_id from public.re_customers c
     where c.phone is not null and c.anonymised_at is null
     order by 1
  loop
    update public.re_customers c
       set phone_e164 = w.want_e164,
           phone_status = w.want_status
      from (select s.id,
                   case when q.digits is not null then '+' || q.digits end as want_e164,
                   case q.kind when 'nigerian' then 'valid_ng' when 'international' then 'international_unverified' else 'invalid' end as want_status
              from public.re_customers s cross join lateral public.re_phone_parse(s.phone) q
             where s.organization_id = v_org
               and s.phone is not null and s.anonymised_at is null and q.kind <> 'empty') w
     where c.id = w.id
       and c.organization_id = v_org
       and (c.phone_e164 is distinct from w.want_e164 or c.phone_status is distinct from w.want_status);
    get diagnostics v_changed = row_count;
    if v_changed > 0 then
      v_workspaces := v_workspaces + 1;
      v_changed_total := v_changed_total + v_changed;
    end if;
  end loop;

  -- ── 4. Prove nothing else moved, in the same transaction ──────────────────
  select md5(coalesce(string_agg(id::text || ':' || coalesce(phone, '<null>'), ',' order by id), '')),
         md5(coalesce(string_agg(id::text || ':' || organization_id::text, ',' order by id), '')),
         count(*)
    into v_phone_after, v_org_after, v_rows_after
    from public.re_customers;
  if v_phone_after <> v_phone_before then
    raise exception 'UNDONE: a buyer''s original phone number changed during the run. Nothing was changed.';
  end if;
  if v_org_after <> v_org_before or v_rows_after <> v_rows_before then
    raise exception 'UNDONE: buyers moved workspace or the number of buyers changed during the run. Nothing was changed.';
  end if;
  select count(*) into v_bad
    from public.re_customers c cross join lateral public.re_phone_parse(c.phone) p
   where c.phone is not null and c.anonymised_at is null and p.kind <> 'empty'
     and (c.phone_e164 is distinct from (case when p.digits is not null then '+' || p.digits end)
          or c.phone_status is distinct from (case p.kind when 'nigerian' then 'valid_ng' when 'international' then 'international_unverified' else 'invalid' end));
  if v_bad > 0 then
    raise exception 'UNDONE: % buyers still do not match their phone number after the update. Nothing was changed.', v_bad;
  end if;

  if v_changed_total = 0 then
    raise notice 'DONE. Nothing to change: all % buyers with a number already carry their normalised form (this is what a second run looks like).', v_n_scope;
  else
    raise notice 'DONE. % buyers updated across % workspaces (of % buyers with a number). phone, organization_id and every other column unchanged. Now run step 3.', v_changed_total, v_workspaces, v_n_scope;
  end if;
end
$apply$;
