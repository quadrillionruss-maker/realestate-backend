-- ============================================================
-- PAYMENT STRESS — a snapshot per day PER RULE-SET
--
-- re_payment_stress_snapshots (migrations/106) is append-only: service_role can
-- insert and select, never update or delete (106, 107). Its unique index allowed
-- one row per buyer per Lagos day.
--
-- The rules changed (config/paymentStress.js MODEL_VERSION 2 adds the
-- missed_installments signal). Before it, a buyer with four unpaid past-due
-- installments could be written down as Stable. Those ratings are stored, they are
-- wrong, they cannot be edited, and today's row for each buyer would also block
-- writing the corrected one until tomorrow's run.
--
-- This lets the corrected rating be written BESIDE the old one, the same day:
-- uniqueness becomes (organization, buyer, Lagos day, rule-set version), the
-- version being evidence.v (rows from before the field are version 1).
--
--   * nothing is deleted or updated — the old ratings stay, as history of what the
--     product said at the time;
--   * every reader prefers the newest rule-set for a day, and ignores an older
--     rule-set's row as a baseline for a trend, a "moved up" task or a hardship
--     recommendation (paymentStressService.rowVersion);
--   * one rule-set still writes at most one row per buyer per day, so the daily
--     job and "Assess now" stay idempotent.
--
-- Until this is applied the new code still works: the corrected row cannot be
-- inserted beside today's old one, the service says so in the log, and the next
-- day's run writes it normally.
--
-- The new index is created BEFORE the old one is dropped, so there is no moment
-- without uniqueness. Both steps are safe to re-run. The table's privileges are not
-- touched, and the migration checks that they are still 106/107's.
-- ============================================================

create unique index if not exists uniq_re_payment_stress_per_day_version
  on re_payment_stress_snapshots (organization_id, customer_id, generated_on, (coalesce(evidence ->> 'v', '1')));

drop index if exists uniq_re_payment_stress_per_day;

do $$
declare
  p text;
  r text;
begin
  if not exists (select 1 from pg_roles where rolname = 'service_role') then
    raise notice 'service_role absent — not a Supabase database, nothing to verify';
    return;
  end if;
  -- 106/107's promise still holds: this migration changed an index, nothing else.
  foreach p in array array['UPDATE', 'DELETE', 'TRUNCATE'] loop
    if has_table_privilege('service_role', 'public.re_payment_stress_snapshots', p) then
      raise exception 'migration 110: service_role holds % on public.re_payment_stress_snapshots — migrations 106/107 promised it does not.', p;
    end if;
  end loop;
  foreach r in array array['anon', 'authenticated'] loop
    if not exists (select 1 from pg_roles where rolname = r) then continue; end if;
    foreach p in array array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE'] loop
      if has_table_privilege(r, 'public.re_payment_stress_snapshots', p) then
        raise exception 'migration 110: % holds % on public.re_payment_stress_snapshots', r, p;
      end if;
    end loop;
  end loop;
end $$;

-- Self-registers in the migrations ledger (migrations/082).
insert into schema_migrations (filename) values ('110_payment_stress_model_version.sql')
  on conflict (filename) do nothing;
