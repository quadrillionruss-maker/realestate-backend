-- ============================================================
-- PAYMENT STRESS INTELLIGENCE — one category per buyer
--
-- Stable / Watch / Elevated / Critical / Insufficient Data, decided by rules
-- (config/paymentStress.js, labelled untuned) from six signals in the buyer's own
-- payment history. src/services/paymentStressService.js writes these from the
-- 07:00 job and reads them for the Buyers list, the buyer drawer, At Risk, the
-- Command Center brief and the forecast card.
--
-- It DESCRIBES payment behaviour; it predicts nothing. Nothing here is a
-- probability or a percentage.
--
-- ── WHAT THIS MIGRATION DOES ───────────────────────────────────────────────
--   1. re_payment_stress_snapshots — one row per buyer per Lagos day, only for
--      buyers with an open balance. The same shape as migrations/098: a unique
--      index makes "once a day" true under a race, and the service reads 23505 as
--      "already taken". History starts at the first snapshot and is never
--      backfilled.
--   2. 'stress_review' becomes a valid decision-ledger recommendation_type and a
--      valid action-outcome action_type (migrations/089, 073). The ledger row is
--      written when a human completes or dismisses the review task Archta filed,
--      so an untouched task never reads as "followed".
--   3. NDPR. A buyer's payment-stress assessment is a profile derived from their
--      behaviour, not a financial record, so partial erasure DELETES it
--      (re_erase_buyer_partial) and the erasure preview counts it
--      (re_buyer_scrub_preview) — the preview and the real thing cannot disagree.
--      A hard delete removes it through the foreign key.
--   4. admin_wipe_organization names the table (the rule in CLAUDE.md: a new
--      org-scoped table means a line in that function), though the NOT NULL
--      ON DELETE CASCADE from re_customers would already reach it.
--
-- No deleted_at: a snapshot is derived, not authored, and there is no restore.
-- The only things that remove one are erasure and the workspace wipe, both
-- SECURITY DEFINER functions. service_role holds neither UPDATE nor DELETE (an
-- explicit revoke below, because Supabase's default privileges grant both).
--
-- The evidence column holds counts and days only — never a name, never a naira
-- figure.
--
-- Safe to re-run.
-- ============================================================

create table if not exists re_payment_stress_snapshots (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null,
  -- NOT NULL + ON DELETE CASCADE: deleting the buyer deletes their assessments.
  customer_id uuid not null references re_customers(id) on delete cascade,
  generated_at timestamptz not null default now(),
  -- The Lagos calendar day, so "one per day" is an index on a plain date.
  generated_on date not null,
  category text not null check (category in ('stable', 'watch', 'elevated', 'critical', 'insufficient_data')),
  -- Insufficient Data has no points: the absence of a rating is not a score of 0.
  points integer check (points is null or points >= 0),
  evidence jsonb not null default '{}'::jsonb,
  constraint re_payment_stress_points_match_category check ((category = 'insufficient_data') = (points is null))
);

-- One row per buyer per Lagos day. Migrations/110 replaces this with one per day PER
-- RULE-SET VERSION (uniq_re_payment_stress_per_day_version), so a rating can be
-- regenerated beside an older one. Re-running THIS file after 110 must not bring the
-- old index back, so it is only created while the newer one does not exist.
do $$
begin
  if not exists (select 1 from pg_indexes where schemaname = current_schema() and indexname = 'uniq_re_payment_stress_per_day_version') then
    create unique index if not exists uniq_re_payment_stress_per_day
      on re_payment_stress_snapshots (organization_id, customer_id, generated_on);
  end if;
end $$;

-- "Latest snapshot for these buyers" and the trend look-back.
create index if not exists idx_re_payment_stress_customer
  on re_payment_stress_snapshots (customer_id, generated_on desc);
-- "Who is Elevated or Critical right now" (the brief and the forecast card).
create index if not exists idx_re_payment_stress_org_day
  on re_payment_stress_snapshots (organization_id, generated_on desc, category);

alter table re_payment_stress_snapshots enable row level security;
drop policy if exists "org members access re_payment_stress_snapshots" on re_payment_stress_snapshots;

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'service_role') then
    raise notice 'service_role absent — not a Supabase database, skipping grants';
    return;
  end if;

  grant select, insert on public.re_payment_stress_snapshots to service_role;
  revoke all on public.re_payment_stress_snapshots from anon, authenticated;
  -- A GRANT only adds. On Supabase the platform's default privileges have already
  -- given service_role everything on a new public table, so without this explicit
  -- revoke "no update, no delete" is a claim in a comment and not a fact (found by
  -- running the real thing on staging: a service-role delete succeeded). The
  -- history is append-only; the erasure functions are SECURITY DEFINER and need none.
  revoke update, delete, truncate on public.re_payment_stress_snapshots from service_role;
end $$;

-- ── 2. The ledger and outcome types ─────────────────────────────────────────
-- Both CHECKs were written inline, so Postgres named them <table>_<column>_check.
-- Dropped and re-added with the new value; the schema test inserts a stress_review
-- row into each, so a constraint that kept its old definition cannot pass.
alter table re_decision_ledger drop constraint if exists re_decision_ledger_recommendation_type_check;
alter table re_decision_ledger add constraint re_decision_ledger_recommendation_type_check
  check (recommendation_type in (
    'collections_timing', 'channel_choice', 'escalation',
    'restructure', 'hardship', 'document_action', 'stress_review'
  ));

alter table re_action_outcomes drop constraint if exists re_action_outcomes_action_type_check;
alter table re_action_outcomes add constraint re_action_outcomes_action_type_check
  check (action_type in (
    'whatsapp_sent', 'email_sent', 'call_logged', 'promise_recorded',
    'agent_followup', 'campaign_sent', 'restructure_offered', 'stress_review'
  ));

-- ── 3. NDPR: partial erasure deletes the buyer's assessments ────────────────
-- The preview runs the scrub and rolls it back; the count is read inside that
-- subtransaction (a local variable survives the rollback), so the preview shows
-- the number the real erasure removes.
create or replace function re_buyer_scrub_preview(p_org uuid, p_customer uuid)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  counts jsonb := '{}'::jsonb;
  snapshots integer;
begin
  begin
    counts := re_buyer_scrub(p_org, p_customer);
    select count(*) into snapshots from re_payment_stress_snapshots
     where organization_id = p_org and customer_id = p_customer;
    counts := counts || jsonb_build_object('payment_stress_snapshots', snapshots);
    raise exception 'dry run' using errcode = 'P0900';
  exception when sqlstate 'P0900' then
    null;  -- local variables survive the rollback; the table changes do not
  end;
  return counts;
end;
$$;

-- PARTIAL erasure: the buyer has financial records that must be retained. Same
-- as migrations/100, plus: their payment-stress assessments are deleted.
create or replace function re_erase_buyer_partial(p_org uuid, p_customer uuid, p_anonymise_after date)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  scrub jsonb;
  n integer;
begin
  perform 1 from re_customers where id = p_customer and organization_id = p_org for update;
  if not found then raise exception 'buyer not found' using errcode = 'P0002'; end if;

  scrub := re_buyer_scrub(p_org, p_customer);

  -- A behavioural profile derived from the buyer's payments, not a financial
  -- record the retention rule names. Gone now; the job never assesses an erased
  -- buyer again (erasure_partial_at is set just below).
  delete from re_payment_stress_snapshots where organization_id = p_org and customer_id = p_customer;
  get diagnostics n = row_count;
  scrub := scrub || jsonb_build_object('payment_stress_snapshots', n);

  update re_customers
     set whatsapp_opt_out = true,
         marketing_opt_out = true,
         portal_token_version = coalesce(portal_token_version, 0) + 1,   -- every portal link stops working
         erasure_partial_at = coalesce(erasure_partial_at, now()),
         erasure_anonymise_after = p_anonymise_after
   where id = p_customer and organization_id = p_org;

  return jsonb_build_object('mode', 'partial', 'scrubbed', scrub, 'anonymise_after', p_anonymise_after);
end;
$$;

-- ── 4. admin_wipe_organization ──────────────────────────────────────────────
-- migrations/100's version, unchanged except for one line in the table list.
create or replace function admin_wipe_organization(target_org_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  counts jsonb := '{}'::jsonb;
  n integer;
  t text;
begin
  delete from re_reservations where organization_id = target_org_id;
  get diagnostics n = row_count; counts := counts || jsonb_build_object('re_reservations', n);

  delete from re_customers where organization_id = target_org_id;
  get diagnostics n = row_count; counts := counts || jsonb_build_object('re_customers', n);

  delete from re_units where organization_id = target_org_id;
  get diagnostics n = row_count; counts := counts || jsonb_build_object('re_units', n);

  delete from re_sales_reps where organization_id = target_org_id;
  get diagnostics n = row_count; counts := counts || jsonb_build_object('re_sales_reps', n);

  delete from re_projects where organization_id = target_org_id;
  get diagnostics n = row_count; counts := counts || jsonb_build_object('re_projects', n);

  delete from re_payment_promises where organization_id = target_org_id;
  get diagnostics n = row_count; counts := counts || jsonb_build_object('re_payment_promises', n);

  delete from re_plan_recommendations where organization_id = target_org_id;
  get diagnostics n = row_count; counts := counts || jsonb_build_object('re_plan_recommendations', n);

  delete from re_forecasts where organization_id = target_org_id;
  get diagnostics n = row_count; counts := counts || jsonb_build_object('re_forecasts', n);

  delete from re_document_templates where organization_id = target_org_id;
  get diagnostics n = row_count; counts := counts || jsonb_build_object('re_document_templates', n);

  delete from re_agent_actions where organization_id = target_org_id;
  get diagnostics n = row_count; counts := counts || jsonb_build_object('re_agent_actions', n);

  delete from re_market_intel_reports where organization_id = target_org_id;
  get diagnostics n = row_count; counts := counts || jsonb_build_object('re_market_intel_reports', n);

  delete from re_ai_briefs where organization_id = target_org_id;
  get diagnostics n = row_count; counts := counts || jsonb_build_object('re_ai_briefs', n);

  delete from re_tasks where organization_id = target_org_id;
  get diagnostics n = row_count; counts := counts || jsonb_build_object('re_tasks', n);

  delete from re_notifications where organization_id = target_org_id;
  get diagnostics n = row_count; counts := counts || jsonb_build_object('re_notifications', n);

  delete from re_org_settings where organization_id = target_org_id;
  get diagnostics n = row_count; counts := counts || jsonb_build_object('re_org_settings', n);

  -- re_attendance / re_log_entries / re_campaigns reference users(id) with no
  -- ON DELETE clause, so left behind they make `delete from users` fail.
  delete from re_attendance where organization_id = target_org_id;
  get diagnostics n = row_count; counts := counts || jsonb_build_object('re_attendance', n);

  delete from re_log_entries where organization_id = target_org_id;
  get diagnostics n = row_count; counts := counts || jsonb_build_object('re_log_entries', n);

  delete from re_campaigns where organization_id = target_org_id;
  get diagnostics n = row_count; counts := counts || jsonb_build_object('re_campaigns', n);

  -- The tables 039 missed. Children before parents where a foreign key
  -- exists (feedback → conversations, items → runs).
  foreach t in array array[
    're_payment_stress_snapshots',
    're_ai_feedback', 're_ai_conversations', 're_ai_proactive_insights',
    're_decision_ledger', 're_action_outcomes',
    're_reconciliation_items', 're_reconciliation_runs',
    're_approval_requests',
    're_subscriptions', 're_feature_events', 're_client_errors',
    're_recovery_playbook', 're_developer_dna',
    're_email_templates', 're_receipt_templates',
    're_push_notifications', 're_push_subscriptions', 're_sessions'
  ] loop
    execute format('delete from %I where organization_id = $1', t) using target_org_id;
    get diagnostics n = row_count;
    counts := counts || jsonb_build_object(t, n);
  end loop;

  delete from team_members where team_id = target_org_id;
  get diagnostics n = row_count; counts := counts || jsonb_build_object('team_members', n);

  delete from teams where id = target_org_id;
  get diagnostics n = row_count; counts := counts || jsonb_build_object('teams', n);

  -- Last, deliberately: the permanent record, for a workspace that no longer
  -- has anything left for it to be a record OF.
  delete from re_audit_log where organization_id = target_org_id;
  get diagnostics n = row_count; counts := counts || jsonb_build_object('re_audit_log', n);

  return counts;
end;
$$;

-- Self-registers in the migrations ledger (migrations/082).
insert into schema_migrations (filename) values ('106_payment_stress.sql')
  on conflict (filename) do nothing;
