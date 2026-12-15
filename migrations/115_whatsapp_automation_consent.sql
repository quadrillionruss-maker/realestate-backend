-- ============================================================
-- WhatsApp: automation off by default, per-buyer consent, one phone form.
--
-- DECISIONS (the owner's, recorded here so they are not relitigated):
--   * Every developer connects their OWN WhatsApp Business number. There is no
--     shared Archta number and no fallback to one (the WHATSAPP_TOKEN /
--     WHATSAPP_PHONE_NUMBER_ID environment variables are gone — code, not schema).
--   * Automatic sending is OFF for every workspace until someone with the right
--     permission switches it on, and it can only be switched on after a real test
--     message has gone through the CURRENT connection.
--   * A stored phone number is not consent. A buyer receives an automated
--     WhatsApp message only if their consent is 'granted'.
--
-- WHAT THIS ADDS (columns only — no new table, so nothing new to classify for
-- append-only, the workspace wipe or the erasure functions' table lists):
--
--   re_org_settings
--     whatsapp_automation_enabled        the switch. NOT NULL DEFAULT false, so every
--                                        existing workspace is OFF the moment this
--                                        runs. ADD COLUMN IF NOT EXISTS never touches
--                                        an existing value, so re-running this file
--                                        after someone has enabled it does not turn it off.
--     whatsapp_automation_enabled_at/_by who switched it on, and when
--     whatsapp_automation_disabled_at/_reason   the last time it went off, and why
--     whatsapp_test_succeeded_at         last successful test send on the CURRENT
--                                        connection (cleared on any connection change)
--     whatsapp_connection_changed_at     last time the token / number / account changed
--
--   re_customers
--     whatsapp_consent_status            'not_recorded' (default, every existing and
--                                        imported buyer) | 'granted' | 'withdrawn'
--     whatsapp_consent_at                when the buyer gave (or withdrew) it
--     whatsapp_consent_method            how: verbal | written_form | whatsapp_reply |
--                                        email | web_form | bulk_attestation | other
--     whatsapp_consent_note              short free text ("said yes at the site visit")
--     whatsapp_consent_recorded_by       the user who recorded it (null: the buyer did,
--                                        by replying STOP / START)
--     whatsapp_consent_recorded_at       when it was recorded
--     phone_e164                         the phone in ONE form (+2348031234567),
--                                        written by the application through
--                                        frontend/phone.js; NULL when the number
--                                        fails validation. `phone` keeps exactly what
--                                        was entered. Existing rows are NOT rewritten
--                                        (see scripts/whatsapp-phone-audit.sql).
--
-- WITHDRAWN AND OPT-OUT ARE THE SAME THING, enforced here and not only in code:
-- the trigger below keeps whatsapp_opt_out and 'withdrawn' in step on every path
-- (the STOP reply, a director's switch, an erasure) — including the erasure
-- functions, which this file does not touch and so cannot drift from.
--
-- ERASURE (NDPR, migrations/100): the same trigger clears whatsapp_consent_note and
-- phone_e164 when a buyer is anonymised (anonymised_at is set), and the note when
-- a partial erasure starts (it is free text a person typed about the buyer). It is
-- a trigger rather than a fourth CREATE OR REPLACE of re_erase_buyer_partial /
-- re_anonymise_buyer / re_hard_delete_buyer because those three have been replaced
-- by 100, 101, 102, 106 and 113 and other work is changing them; a trigger on the
-- table covers whichever version is installed. A hard delete removes the row, so
-- there is nothing to clear. schema.test.js runs all three against these columns.
--
-- Idempotent; safe to re-run.
-- ============================================================

-- ── re_org_settings ───────────────────────────────────────────────────────
alter table re_org_settings add column if not exists whatsapp_automation_enabled boolean not null default false;
alter table re_org_settings add column if not exists whatsapp_automation_enabled_at timestamptz;
alter table re_org_settings add column if not exists whatsapp_automation_enabled_by uuid;
alter table re_org_settings add column if not exists whatsapp_automation_disabled_at timestamptz;
alter table re_org_settings add column if not exists whatsapp_automation_disabled_reason text;
alter table re_org_settings add column if not exists whatsapp_test_succeeded_at timestamptz;
alter table re_org_settings add column if not exists whatsapp_connection_changed_at timestamptz;

-- ── re_customers ──────────────────────────────────────────────────────────
alter table re_customers add column if not exists whatsapp_consent_status text not null default 'not_recorded';
alter table re_customers add column if not exists whatsapp_consent_at timestamptz;
alter table re_customers add column if not exists whatsapp_consent_method text;
alter table re_customers add column if not exists whatsapp_consent_note text;
alter table re_customers add column if not exists whatsapp_consent_recorded_by uuid;
alter table re_customers add column if not exists whatsapp_consent_recorded_at timestamptz;
alter table re_customers add column if not exists phone_e164 text;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 're_customers_whatsapp_consent_status_check') then
    alter table re_customers add constraint re_customers_whatsapp_consent_status_check
      check (whatsapp_consent_status in ('not_recorded', 'granted', 'withdrawn'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 're_customers_whatsapp_consent_method_check') then
    alter table re_customers add constraint re_customers_whatsapp_consent_method_check
      check (whatsapp_consent_method is null or whatsapp_consent_method in
        ('verbal', 'written_form', 'whatsapp_reply', 'email', 'web_form', 'bulk_attestation', 'other'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 're_customers_whatsapp_consent_note_len') then
    alter table re_customers add constraint re_customers_whatsapp_consent_note_len
      check (whatsapp_consent_note is null or char_length(whatsapp_consent_note) <= 300);
  end if;
end $$;

-- A buyer who had already opted out is 'withdrawn' from the start, so the two
-- never disagree on day one. Only rows still at the default are touched, so a
-- re-run never overwrites a status somebody has since recorded.
update re_customers
   set whatsapp_consent_status = 'withdrawn'
 where whatsapp_opt_out and whatsapp_consent_status = 'not_recorded';

-- ── The trigger ───────────────────────────────────────────────────────────
-- BEFORE UPDATE, so the row that lands is already consistent.
--   1. opt-out switched on            → status 'withdrawn'
--   2. status switched to 'withdrawn' → opt-out on
--   3. opt-out switched off while the status is still 'withdrawn'
--                                      → 'not_recorded' (consent has to be recorded
--                                        again on purpose; it is never assumed back)
--   4. anonymised                      → the note and the normalised phone go
--   5. partial erasure begins          → the note goes
create or replace function re_customers_whatsapp_consent_sync()
returns trigger
language plpgsql
as $$
begin
  if new.whatsapp_opt_out and not coalesce(old.whatsapp_opt_out, false) then
    new.whatsapp_consent_status := 'withdrawn';
  elsif new.whatsapp_consent_status = 'withdrawn' and old.whatsapp_consent_status is distinct from 'withdrawn' then
    new.whatsapp_opt_out := true;
  elsif coalesce(old.whatsapp_opt_out, false) and not new.whatsapp_opt_out
        and new.whatsapp_consent_status = 'withdrawn' then
    new.whatsapp_consent_status := 'not_recorded';
  end if;

  if new.anonymised_at is not null and old.anonymised_at is null then
    new.whatsapp_consent_note := null;
    new.phone_e164 := null;
  end if;
  if new.erasure_partial_at is not null and old.erasure_partial_at is null then
    new.whatsapp_consent_note := null;
  end if;
  return new;
end;
$$;

drop trigger if exists trg_re_customers_whatsapp_consent_sync on re_customers;
create trigger trg_re_customers_whatsapp_consent_sync
  before update on re_customers
  for each row execute function re_customers_whatsapp_consent_sync();

-- ── Self-registration ─────────────────────────────────────────────────────
insert into schema_migrations (filename) values ('115_whatsapp_automation_consent.sql')
  on conflict (filename) do nothing;
