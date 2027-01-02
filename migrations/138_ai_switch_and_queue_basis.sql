-- ============================================================
-- Buyer safety — a per-workspace switch for the AI features, and what a queued
-- payment reminder was written about.
--
--   re_org_settings.ai_enabled        FALSE by default, for every workspace, existing
--       ones included. Nothing is sent to a model until the owner switches it on
--       (services/aiSettings.js, asked inside aiUsage.takeModelCall).
--
--   re_scheduled_messages.basis       what the message said was owed when it was queued:
--       {"owed_kobo": 12345600, "due_date": "2027-01-04"}. Amounts and a date only —
--       no name, phone or text, so erasure and the workspace wipe need no change.
--       services/reminderCheck.js compares it with what is owed at the moment of sending.
--
--   re_scheduled_messages.cancel_reason   why the sweep dropped a queued message instead
--       of sending it (a fixed code: 'nothing_owed', 'waived', 'paused', 'promised', …).
--
-- Apply BEFORE deploying the code that reads them (config/requiredSchema.js names them,
-- so the schema guard says so if it is not).
--
-- Safe to re-run.
-- ============================================================

alter table re_org_settings add column if not exists ai_enabled boolean not null default false;

alter table re_scheduled_messages add column if not exists basis jsonb;
alter table re_scheduled_messages add column if not exists cancel_reason text;

-- ── Privileges, checked against the database ────────────────────────────────
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'service_role') then
    raise notice 'service_role absent — not a Supabase database, skipping grant checks';
    return;
  end if;
  if not has_column_privilege('service_role', 'public.re_org_settings', 'ai_enabled', 'UPDATE')
     or not has_column_privilege('service_role', 'public.re_scheduled_messages', 'basis', 'INSERT')
     or not has_column_privilege('service_role', 'public.re_scheduled_messages', 'cancel_reason', 'UPDATE') then
    raise exception 'migration 138: service_role cannot write the new columns';
  end if;
end $$;

-- Self-registers in the migrations ledger (migrations/082).
insert into schema_migrations (filename) values ('138_ai_switch_and_queue_basis.sql')
  on conflict (filename) do nothing;
