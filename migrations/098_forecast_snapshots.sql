-- ============================================================
-- PREDICTIVE REVENUE INTELLIGENCE — FORECAST SNAPSHOTS
--
-- What a forecast SAID on a given day, kept so that months later "how
-- accurate was it" has an answer that was not rewritten in hindsight.
-- src/services/forecastService.js writes these (first view of the day, and
-- the 1st-of-month run in jobs/daily.js) and reads them back for
-- GET /reports/revenue-forecast/accuracy.
--
-- ONE ROW = ONE PROJECT × ONE MONTH × ONE GENERATION DAY. The workspace
-- figure for a month is the sum of its projects' rows, so a project's
-- numbers can never disagree with the total they roll into.
--
-- ── THE THREE FIGURES THIS TABLE KEEPS SEPARATE ────────────────────────
--   scheduled_amount   contracted receivables: installments the active
--                      plans say fall due in the period (waived excluded)
--   expected_amount    probability-weighted cash the model expects to
--                      COLLECT in the period. INCLUDES projected_recovery,
--                      so it compares like-for-like with real cash
--   (actual cash)      is deliberately NOT a column — see below
-- best_amount / worst_amount are the same quantity as expected_amount
-- under the best and worst scenarios.
--
-- overdue_exposure is a STOCK as at generated_on (what was past due that
-- day, net of part-payments), repeated on each of that project's rows;
-- projected_recovery is the FLOW the model expects to collect from that
-- stock inside this particular period, and is already inside
-- expected_amount.
--
-- ── WHY ACTUAL COLLECTIONS ARE NOT STORED ──────────────────────────────
-- re_payments is the only source of truth for cash received. A second
-- copy here would go stale the moment a payment is voided (migrations/008)
-- — and a voided payment must stop counting as collected. The forecast
-- side is different: it cannot be recomputed later (the schedule, buyer
-- history and overdue book have all moved on), so that is the half worth
-- freezing. Variance is computed on read: live payments for a COMPLETED
-- period against the last snapshot taken on or before its first day.
--
-- ── WHAT THE DATABASE ENFORCES ─────────────────────────────────────────
--   * one snapshot per workspace + project + period + generation day
--     (partial on deleted_at is null, like every uniqueness rule since
--     migrations/005 — a deleted row must not block its replacement). The
--     "first view each day" rule is therefore not just a check in Node:
--     two requests racing to take it cannot both succeed.
--   * amounts are never negative; a period ends on or after it starts.
--
-- Soft delete: deleted_at, cascaded from the project in
-- src/services/softDelete.js, so accuracy stays like-for-like when a
-- project (and with it that project's payments) leaves the live set.
--
-- Money is naira numeric(14,2), like every other money column here.
-- Safe to re-run.
-- ============================================================

create table if not exists re_forecast_snapshots (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null,
  project_id uuid not null references re_projects(id) on delete cascade,
  generated_at timestamptz not null default now(),
  -- The Lagos calendar day it was generated, so "one per day" is an index
  -- on a plain date rather than on a timestamp's time zone.
  generated_on date not null,
  period_start date not null,
  period_end date not null,
  methodology_version text not null,
  scheduled_amount numeric(14,2) not null default 0 check (scheduled_amount >= 0),
  expected_amount numeric(14,2) not null default 0 check (expected_amount >= 0),
  best_amount numeric(14,2) not null default 0 check (best_amount >= 0),
  worst_amount numeric(14,2) not null default 0 check (worst_amount >= 0),
  overdue_exposure numeric(14,2) not null default 0 check (overdue_exposure >= 0),
  projected_recovery numeric(14,2) not null default 0 check (projected_recovery >= 0),
  -- false = "Based on contractual schedule only": expected is the schedule,
  -- best = worst = expected, and projected_recovery is 0.
  data_sufficient boolean not null,
  -- Buyers whose history fed the model when this was generated (0 when
  -- data_sufficient is false and nothing was learned from history).
  data_points_used integer not null default 0 check (data_points_used >= 0),
  -- Enough to reproduce the calculation: the model's constants, the pooled
  -- on-time rate, buyer and payment counts, and the mode used.
  assumptions jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  deleted_at timestamptz,
  deleted_by uuid,
  constraint re_forecast_snapshots_period_order check (period_end >= period_start)
);

create unique index if not exists uniq_re_forecast_snapshot_day
  on re_forecast_snapshots (organization_id, project_id, period_start, generated_on)
  where deleted_at is null;

-- The accuracy read: "the latest snapshot for this period taken on or
-- before its first day" is `where organization_id = ? and period_start = ?
-- and generated_on <= ? order by generated_on desc`.
create index if not exists idx_re_forecast_snapshots_lookup
  on re_forecast_snapshots (organization_id, period_start, generated_on desc)
  where deleted_at is null;

-- "Was a snapshot already taken today?" — the first-view-of-the-day check.
create index if not exists idx_re_forecast_snapshots_day
  on re_forecast_snapshots (organization_id, generated_on)
  where deleted_at is null;

-- RLS enabled with no policies: deny-by-default, so the anon key reads
-- nothing even if it leaks (docs/DATABASE.md).
alter table re_forecast_snapshots enable row level security;
drop policy if exists "org members access re_forecast_snapshots" on re_forecast_snapshots;

-- No DELETE privilege: nothing in this product removes a snapshot, it
-- soft-deletes (with its project) and can be restored.
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'service_role') then
    raise notice 'service_role absent — not a Supabase database, skipping grants';
    return;
  end if;

  grant select, insert, update on public.re_forecast_snapshots to service_role;
  revoke all on public.re_forecast_snapshots from anon, authenticated;
end $$;

-- Self-registers in the migrations ledger (migrations/082) so the Health
-- tab's "applied" status is a straight lookup, not a hand-maintained map.
insert into schema_migrations (filename) values ('098_forecast_snapshots.sql')
  on conflict (filename) do nothing;
