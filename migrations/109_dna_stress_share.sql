-- ============================================================
-- DEVELOPER DNA — share of rated buyers at Elevated or Critical
--
-- One nullable column beside avg_credit_score (migrations/077), which is NOT
-- touched: it keeps its history and its cross-workspace benchmark.
--
-- stress_elevated_share is the fraction (0.0000 – 1.0000) of this workspace's
-- RATED buyers — Stable, Watch, Elevated or Critical, from each buyer's latest
-- fresh Payment Stress snapshot — who are Elevated or Critical.
-- developerDnaService.computeStressShare leaves it NULL when fewer than 10 buyers
-- are rated (the same data floor as the revenue forecast), so a handful of
-- buyers is never shown as a percentage, and a peer without a value is simply
-- excluded from the platform average (developerDnaService.getPeerBenchmark).
--
-- Insufficient Data is not on the scale and is excluded from the denominator.
-- Like every Payment Stress figure it DESCRIBES payment behaviour on record; it
-- is not a prediction, and the thresholds behind it are untuned
-- (config/paymentStress.js).
--
-- No backfill: history starts at the first snapshot, and the column fills in at
-- the next weekly recompute. Safe to re-run.
-- ============================================================

alter table re_developer_dna add column if not exists stress_elevated_share numeric(5, 4);

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 're_developer_dna_stress_elevated_share_check') then
    alter table re_developer_dna
      add constraint re_developer_dna_stress_elevated_share_check
      check (stress_elevated_share is null or (stress_elevated_share >= 0 and stress_elevated_share <= 1));
  end if;
end $$;

-- Self-registers in the migrations ledger (migrations/082).
insert into schema_migrations (filename) values ('109_dna_stress_share.sql')
  on conflict (filename) do nothing;
