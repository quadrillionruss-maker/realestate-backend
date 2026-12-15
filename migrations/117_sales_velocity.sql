-- ============================================================
-- SALES VELOCITY INTELLIGENCE — batch B
--
-- The figures are computed when they are read (src/services/salesVelocityRules.js)
-- from what 113 and 116 already record. This adds only what has to be remembered:
--
--   re_velocity_snapshots        aggregate figures as they stood: one row a day for the
--                                trailing 90 days, and one per cohort month once every
--                                inquiry in it is old enough to compare
--   re_velocity_recommendations  a rule-based "investigate X", with the numbers behind it
--   re_velocity_decisions        what a person did with one: accepted, dismissed or
--                                deferred, a reason CODE, who and when
--   re_velocity_narrations       the optional AI rewording of one snapshot (also how the
--                                daily limit is counted)
--   re_org_settings.velocity_ai_narration   off unless a director switches it on
--
-- ── WHAT THESE TABLES HOLD ──────────────────────────────────────────────────
-- Counts, rates, codes and ids of projects and sales reps. No buyer, no inquiry id,
-- no name, phone or email, and no typed text. So the erasure and scrub functions have
-- nothing to remove from them and are NOT replaced here (116's remain the latest);
-- schema.test.js compares what each erasure touches before and after. The workspace
-- wipe does name them, and the workspace move (111) finds them by catalogue.
--
-- All four are written once and never changed: service_role may select and insert,
-- nothing else. A changed decision is a new row. Snapshots are tidied only by
-- re_prune_velocity_snapshots, whose policy is written inside it.
--
-- Safe to re-run.
-- ============================================================

create table if not exists re_velocity_snapshots (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null,
  kind text not null check (kind in ('daily', 'month')),
  period_start date not null,
  period_end date not null,
  generated_on date not null,
  model_version integer not null,
  data jsonb not null,
  created_at timestamptz not null default now(),
  check (period_start <= period_end)
);
-- One per workspace, kind and period: a second run the same day changes nothing.
create unique index if not exists uniq_re_velocity_snapshot
  on re_velocity_snapshots (organization_id, kind, period_start, period_end, model_version);

create table if not exists re_velocity_recommendations (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null,
  rec_key text not null check (length(rec_key) between 1 and 200),
  rec_type text not null check (rec_type in (
    'bottleneck', 'follow_up', 'reservation_payment', 'agent_differences',
    'price_band', 'ageing', 'project_conversion', 'project_demand')),
  subject jsonb not null default '{}'::jsonb,
  evidence jsonb not null default '{}'::jsonb,
  reliability text not null check (reliability in ('high', 'medium', 'low')),
  period_start date not null,
  period_end date not null,
  raised_on date not null,
  model_version integer not null,
  source text not null check (source in ('assess', 'job')),
  created_at timestamptz not null default now()
);
create unique index if not exists uniq_re_velocity_recommendation_day
  on re_velocity_recommendations (organization_id, rec_key, raised_on);

create table if not exists re_velocity_decisions (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null,
  recommendation_id uuid not null references re_velocity_recommendations(id) on delete cascade,
  decision text not null check (decision in ('accepted', 'dismissed', 'deferred')),
  reason_code text not null check (reason_code in (
    'will_investigate', 'already_in_progress',
    'known_explanation', 'data_incomplete', 'not_relevant', 'disagree',
    'waiting_for_data', 'no_capacity', 'revisit_later')),
  -- No foreign key on purpose: removing a user must not require changing a row
  -- that is never changed.
  decided_by uuid not null,
  decided_at timestamptz not null default now()
);
create index if not exists idx_re_velocity_decisions_rec
  on re_velocity_decisions (organization_id, recommendation_id, decided_at desc);

create table if not exists re_velocity_narrations (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null,
  snapshot_id uuid not null,
  status text not null check (status in ('ok', 'failed')),
  body text,
  model text,
  lagos_day date not null,
  created_at timestamptz not null default now(),
  check ((status = 'ok') = (body is not null))
);
create index if not exists idx_re_velocity_narrations_org_day
  on re_velocity_narrations (organization_id, lagos_day);
create index if not exists idx_re_velocity_narrations_snapshot
  on re_velocity_narrations (organization_id, snapshot_id);

alter table re_org_settings add column if not exists velocity_ai_narration boolean not null default false;

-- A decision belongs to a recommendation of the same workspace. On insert only, so the
-- workspace move (which rewrites organization_id on both) is unaffected.
create or replace function re_velocity_decision_guard()
returns trigger
language plpgsql
as $$
begin
  perform 1 from re_velocity_recommendations r
   where r.id = new.recommendation_id and r.organization_id = new.organization_id;
  if not found then raise exception 'VELOCITY_DECISION_NOT_IN_ORG' using errcode = 'P0001'; end if;
  return new;
end;
$$;
drop trigger if exists trg_re_velocity_decision_guard on re_velocity_decisions;
create trigger trg_re_velocity_decision_guard
  before insert on re_velocity_decisions
  for each row execute function re_velocity_decision_guard();

-- Which workspaces the daily job has anything to do for.
create or replace function re_velocity_org_ids()
returns table (organization_id uuid)
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select i.organization_id from re_inquiries i
  union
  select u.organization_id from re_units u where u.deleted_at is null
$$;

-- The one way snapshot rows are removed. The policy is in the body, not passed in:
--   daily rows: every day for 90 days, then the last of each ISO week, gone after 24 months
--   month rows: gone 24 months after the month
create or replace function re_prune_velocity_snapshots(p_today date)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  lagos_today date := (now() at time zone 'Africa/Lagos')::date;
  daily_floor date;
  expiry_floor date;
  thinned integer := 0;
  expired integer := 0;
begin
  if p_today is null or abs(p_today - lagos_today) > 1 then
    raise exception 'p_today (%) is not today in Africa/Lagos (%)', p_today, lagos_today
      using errcode = '22023';
  end if;
  daily_floor  := p_today - 90;
  expiry_floor := (p_today - interval '24 months')::date;

  delete from re_velocity_snapshots where period_end < expiry_floor;
  get diagnostics expired = row_count;

  delete from re_velocity_snapshots s
   where s.kind = 'daily'
     and s.generated_on < daily_floor
     -- only once the whole ISO week is older than the daily window
     and date_trunc('week', s.generated_on::timestamp)::date + 6 < daily_floor
     and exists (
       select 1 from re_velocity_snapshots later
        where later.organization_id = s.organization_id
          and later.kind = 'daily'
          and date_trunc('week', later.generated_on::timestamp) = date_trunc('week', s.generated_on::timestamp)
          and (later.generated_on, later.model_version, later.id) > (s.generated_on, s.model_version, s.id));
  get diagnostics thinned = row_count;

  return jsonb_build_object('expired', expired, 'thinned', thinned);
end;
$$;

-- ── Privileges, verified against the database ──────────────────────────────
alter table re_velocity_snapshots enable row level security;
alter table re_velocity_recommendations enable row level security;
alter table re_velocity_decisions enable row level security;
alter table re_velocity_narrations enable row level security;

do $$
declare
  t text;
  r text;
  p text;
  f text;
  tables text[] := array['re_velocity_snapshots', 're_velocity_recommendations', 're_velocity_decisions', 're_velocity_narrations'];
  functions text[] := array['public.re_velocity_org_ids()', 'public.re_prune_velocity_snapshots(date)'];
begin
  if not exists (select 1 from pg_roles where rolname = 'service_role') then
    raise notice 'service_role absent — not a Supabase database, skipping grants';
    return;
  end if;

  foreach t in array tables loop
    execute format('grant select, insert on public.%I to service_role', t);
    execute format('revoke all on public.%I from anon, authenticated, PUBLIC', t);
    -- A GRANT only adds, and the platform's default privileges have already given
    -- service_role everything on a new public table.
    execute format('revoke update, delete, truncate on public.%I from service_role', t);
  end loop;

  foreach f in array functions loop
    execute format('revoke all on function %s from PUBLIC, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;

  foreach t in array tables loop
    if not has_table_privilege('service_role', 'public.' || t, 'SELECT') or not has_table_privilege('service_role', 'public.' || t, 'INSERT') then
      raise exception 'migration 117: service_role cannot select and insert public.% — the application would fail. Nothing was changed.', t;
    end if;
    foreach p in array array['UPDATE', 'DELETE', 'TRUNCATE'] loop
      if has_table_privilege('service_role', 'public.' || t, p) then
        raise exception 'migration 117: service_role still holds % on public.% after the revoke. Nothing was changed.', p, t;
      end if;
    end loop;
    foreach r in array array['anon', 'authenticated'] loop
      if not exists (select 1 from pg_roles where rolname = r) then continue; end if;
      foreach p in array array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE'] loop
        if has_table_privilege(r, 'public.' || t, p) then
          raise exception 'migration 117: % holds % on public.% — the browser key must reach nothing here. Nothing was changed.', r, p, t;
        end if;
      end loop;
    end loop;
  end loop;

  foreach f in array functions loop
    if not has_function_privilege('service_role', f, 'EXECUTE') then
      raise exception 'migration 117: service_role cannot execute %. Nothing was changed.', f;
    end if;
    foreach r in array array['anon', 'authenticated'] loop
      if not exists (select 1 from pg_roles where rolname = r) then continue; end if;
      if has_function_privilege(r, f, 'EXECUTE') then
        raise exception 'migration 117: % can execute %. Nothing was changed.', r, f;
      end if;
    end loop;
  end loop;

  foreach p in array array['SELECT', 'INSERT', 'UPDATE'] loop
    if not has_column_privilege('service_role', 'public.re_org_settings', 'velocity_ai_narration', p) then
      raise exception 'migration 117: service_role lacks % on re_org_settings.velocity_ai_narration. Nothing was changed.', p;
    end if;
  end loop;
end $$;

-- ── admin_wipe_organization ─────────────────────────────────────────────────
-- The LATEST definition is migrations/113's (039 → 100 → 106 → 113; 116 did not
-- replace it). The only change is the four velocity tables, children before parents.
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
  -- 113: the sales-funnel tables, children before parents. Reached by cascade from
  -- customers, units and reservations as well; named so the wipe guard (schema.test.js)
  -- and its counts do not depend on that.
  -- 117: the sales-velocity tables, children before parents.
  foreach t in array array[
    're_velocity_decisions', 're_velocity_recommendations', 're_velocity_narrations', 're_velocity_snapshots'
  ] loop
    execute format('delete from %I where organization_id = $1', t) using target_org_id;
    get diagnostics n = row_count;
    counts := counts || jsonb_build_object(t, n);
  end loop;

  foreach t in array array[
    're_inquiry_stage_events', 're_inquiries',
    're_reservation_status_events', 're_unit_status_events'
  ] loop
    execute format('delete from %I where organization_id = $1', t) using target_org_id;
    get diagnostics n = row_count;
    counts := counts || jsonb_build_object(t, n);
  end loop;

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
insert into schema_migrations (filename) values ('117_sales_velocity.sql')
  on conflict (filename) do nothing;
