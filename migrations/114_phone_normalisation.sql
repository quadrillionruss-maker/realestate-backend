-- ============================================================
-- PHONE NUMBERS — ONE NORMAL FORM AND A VALIDITY STATE, NEXT TO WHAT WAS ENTERED
--
-- re_customers.phone holds whatever a person typed: 0803 123 4567, +234 803…, 234(0)803…,
-- or a typo. Five separate pieces of code each had their own idea of "a phone number",
-- the loosest of them (the browser's waNumber) accepted any 13 digits, and the send path
-- accepted anything with digits in it. This adds the two columns the one shared reader
-- (frontend/phone.js, src/utils/phone.js) fills in, so every other part of the product can
-- match, filter and refuse on stored facts instead of re-guessing.
--
--   phone          UNCHANGED. Exactly what was entered. Nothing here ever edits it.
--   phone_e164     the one normal form, "+2348031234567" (a Nigerian number) or
--                  "+447700900123" (another country). NULL when there is no number or
--                  the number is not valid. (Migration 115 adds the same column; either
--                  file may run first.)
--   phone_status   valid_ng                 a valid Nigerian number: 234 + 10 digits, the
--                                            first of the ten 7, 8 or 9
--                  international_unverified a plausible number from another country,
--                                            written with + or 00 and 9–15 digits
--                  invalid                  neither. NEVER sent to.
--                  NULL                     no number on file — or a row that has not been
--                                            normalised yet (see below).
--
-- ── THE DATABASE KEEPS THE TWO IN STEP ─────────────────────────────────────
-- A BEFORE INSERT OR UPDATE OF phone trigger derives both columns from `phone` with
-- public.re_phone_parse, an SQL port of parsePhone() in frontend/phone.js. So a buyer
-- added by the form, the import wizard, the history import, the WhatsApp bot, an approved
-- contact change from the portal, or anything written later, can never carry a stale or
-- missing normal form, and no application path has to remember to set it. The two
-- implementations are tested against each other on every run (schema.test.js): the same
-- inputs, including numbers from every country, must give the same answer. Change them
-- together or the test fails.
--
-- A buyer being erased: erasure clears `phone`, which re-derives both columns to NULL, and the
-- trigger also clears them whenever anonymised_at is set, so no normalised copy of a number
-- outlives the number (NDPR, migrations/100).
--
-- ── EXISTING ROWS ARE NOT TOUCHED HERE ─────────────────────────────────────
-- This migration adds columns and a trigger and rewrites NO existing buyer. Rows that
-- already exist keep phone_status NULL until they are next edited, or until the one-off
-- scripts are run on purpose (scripts/one-off/2026-12-phone-normalise-1-preview.sql,
-- -2-apply.sql, -3-verify.sql: read-only preview, a guarded apply that writes only
-- these two columns, and a check). Until then nothing reads these columns as a
-- guarantee: sending and matching parse `phone` itself.
--
-- Safe to re-run.
-- ============================================================

alter table re_customers add column if not exists phone_e164 text;
alter table re_customers add column if not exists phone_status text;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 're_customers_phone_status_check') then
    alter table re_customers add constraint re_customers_phone_status_check
      check (phone_status is null or phone_status in ('valid_ng', 'international_unverified', 'invalid'));
  end if;
  -- A number is stored only when it is valid, and only valid numbers have one.
  if not exists (select 1 from pg_constraint where conname = 're_customers_phone_e164_shape') then
    alter table re_customers add constraint re_customers_phone_e164_shape
      check (phone_e164 is null or (phone_e164 ~ '^\+[1-9][0-9]{8,14}$' and phone_status in ('valid_ng', 'international_unverified'))) not valid;
  end if;
end $$;

-- ── The reader, ported ─────────────────────────────────────────────────────
-- kind: 'nigerian' | 'international' | 'invalid' | 'empty'.  reason: the same stable codes as
-- frontend/phone.js's MESSAGES ('letters', 'bad_characters', 'ng_length', 'ng_prefix',
-- 'no_country_code', 'intl_short', 'intl_long', 'intl_leading_zero', 'empty').
-- digits: country code + number, no "+", for a valid number; NULL otherwise.
create or replace function public.re_phone_parse(raw text, out kind text, out digits text, out reason text)
language plpgsql
immutable
as $$
declare
  o text;
  body text;
  d text;
  had_plus boolean;
  explicit_intl boolean;
  rest text;
  -- JavaScript's \s, spelled out: Postgres's [[:space:]] leaves out the non-breaking space
  -- and the other Unicode spaces a spreadsheet export is full of.
  ws constant text := '[:space:]\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff';
begin
  kind := 'invalid';
  o := regexp_replace(coalesce(raw, ''), '^[' || ws || ']+|[' || ws || ']+$', '', 'g');
  if o = '' then kind := 'empty'; reason := 'empty'; return; end if;
  if o ~ '[A-Za-z]' then reason := 'letters'; return; end if;

  had_plus := left(o, 1) = '+';
  body := case when had_plus then substr(o, 2) else o end;
  if body ~ ('[^0-9' || ws || '().\/-]') then reason := 'bad_characters'; return; end if;

  -- "234(0)803…", "+44 (0)7700…" — the bracketed trunk zero after a STATED country code, dropped
  -- before the brackets are stripped. Never applied to a number that does not state one.
  body := regexp_replace(body, '[' || ws || ']+', '', 'g');
  if had_plus or body ~ '^(00|234)' then
    body := regexp_replace(body, '^((?:00)?[0-9]{1,3})\(0\)', '\1');
  end if;
  d := regexp_replace(body, '[^0-9]', '', 'g');
  if d = '' then kind := 'empty'; reason := 'empty'; return; end if;

  explicit_intl := had_plus;
  if not had_plus and left(d, 2) = '00' then d := substr(d, 3); explicit_intl := true; end if;

  if explicit_intl then
    if left(d, 1) = '0' then reason := 'intl_leading_zero'; return; end if;
    if left(d, 3) = '234' then
      rest := substr(d, 4);
      if length(rest) = 11 and left(rest, 1) = '0' then rest := substr(rest, 2); end if;
      if length(rest) <> 10 then reason := 'ng_length'; return; end if;
      if rest !~ '^[789][0-9]{9}$' then reason := 'ng_prefix'; return; end if;
      kind := 'nigerian'; digits := '234' || rest; return;
    end if;
    if length(d) < 9 then reason := 'intl_short'; return; end if;
    if length(d) > 15 then reason := 'intl_long'; return; end if;
    kind := 'international'; digits := d; return;
  end if;

  -- No "+" and no "00": it has to be a Nigerian number, in one of its forms.
  if left(d, 3) = '234' then
    rest := substr(d, 4);
    if length(rest) = 11 and left(rest, 1) = '0' then rest := substr(rest, 2); end if;
    if length(rest) <> 10 then reason := 'ng_length'; return; end if;
    if rest !~ '^[789][0-9]{9}$' then reason := 'ng_prefix'; return; end if;
    kind := 'nigerian'; digits := '234' || rest; return;
  end if;
  if left(d, 1) = '0' then
    rest := substr(d, 2);
    if length(rest) <> 10 then reason := 'ng_length'; return; end if;
    if rest !~ '^[789][0-9]{9}$' then reason := 'ng_prefix'; return; end if;
    kind := 'nigerian'; digits := '234' || rest; return;
  end if;
  if length(d) = 10 then
    if d !~ '^[789][0-9]{9}$' then reason := 'ng_prefix'; return; end if;
    kind := 'nigerian'; digits := '234' || d; return;
  end if;
  reason := 'no_country_code';
end;
$$;

-- The status a stored row should carry for a number as entered.
create or replace function public.re_phone_status(raw text)
returns text
language sql
immutable
as $$
  select case p.kind
           when 'nigerian' then 'valid_ng'
           when 'international' then 'international_unverified'
           when 'invalid' then 'invalid'
           else null
         end
    from public.re_phone_parse(raw) p;
$$;

create or replace function public.re_phone_e164(raw text)
returns text
language sql
immutable
as $$
  select case when p.digits is not null then '+' || p.digits end
    from public.re_phone_parse(raw) p;
$$;

-- ── The trigger ────────────────────────────────────────────────────────────
create or replace function public.re_customers_phone_derive()
returns trigger
language plpgsql
as $$
begin
  if new.anonymised_at is not null then
    new.phone_e164 := null;
    new.phone_status := null;
  else
    new.phone_e164 := public.re_phone_e164(new.phone);
    new.phone_status := public.re_phone_status(new.phone);
  end if;
  return new;
end;
$$;

drop trigger if exists trg_re_customers_phone_derive on re_customers;
create trigger trg_re_customers_phone_derive
  before insert or update of phone on re_customers
  for each row execute function public.re_customers_phone_derive();

-- ── Grants ─────────────────────────────────────────────────────────────────
-- Pure functions, but `public` is callable through PostgREST by anon unless revoked, and there
-- is no reason for anyone but the application to reach them.
do $$
declare
  f text;
begin
  if not exists (select 1 from pg_roles where rolname = 'service_role') then
    raise notice 'service_role absent — not a Supabase database, skipping grants';
    return;
  end if;
  foreach f in array array['re_phone_parse(text)', 're_phone_status(text)', 're_phone_e164(text)', 're_customers_phone_derive()'] loop
    execute format('revoke all on function public.%s from public, anon, authenticated', f);
    execute format('grant execute on function public.%s to service_role', f);
  end loop;
end $$;

-- Self-registers in the migrations ledger (migrations/082).
insert into schema_migrations (filename) values ('114_phone_normalisation.sql')
  on conflict (filename) do nothing;
