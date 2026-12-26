-- ============================================================
-- A STORED DAILY ALLOWANCE OF AI CALLS PER WORKSPACE — migration 124 (audit #19, C2-M5)
--
-- Nine features call the model (the assistant, the brief, plan recommendations, project
-- summaries, the AI sales forecast, market intelligence, the Sales Velocity narration, and
-- two reads of every inbound buyer message). Before this, the only ceiling was an in-memory
-- rate limiter on some routes, counted per process and reset by a restart, and none at all on
-- the inbound-message reads. services/aiUsage.js now asks re_ai_usage_take before each call;
-- the allowance per kind is in src/config/aiCaps.js. A workspace past it gets the rule-based
-- answer each feature already gives without an API key.
--
-- ── WHAT THIS CHANGES ───────────────────────────────────────────────────────
-- 1. re_ai_usage: one row per workspace, Lagos day and kind, holding the calls taken. A
--    counter, not evidence: rows may be removed (schema.test.js lists it as DELETABLE).
--    organization_id has no foreign key, as everywhere (a team or a user id).
-- 2. re_ai_usage_take(org, kind, day, limit): takes one call if fewer than limit were taken,
--    in ONE statement (insert … on conflict … do update … where calls < limit), so two
--    processes cannot both take the last one. Returns the call number taken, or NULL when
--    the allowance is used up. The day is computed in Node (Lagos) and passed in.
-- 3. Privileges: service_role may use the table and execute the function; anon and
--    authenticated reach neither. Verified below with has_table_privilege.
-- 4. admin_wipe_organization names re_ai_usage. COPIED FROM migrations/120 (the latest
--    definition: 039 → 100 → 106 → 113 → 117 → 120); the only change is that one table.
--    A later migration that replaces the wipe must copy THIS one.
--
-- Until this runs, AI calls are made exactly as before and are not counted
-- (aiUsage.js reads the missing function as "not applied yet" and logs it once).
--
-- Safe to re-run.
-- ============================================================

-- ── 1. The counters ─────────────────────────────────────────────────────────
create table if not exists re_ai_usage (
  organization_id uuid not null,
  usage_day date not null,
  kind text not null,
  calls integer not null default 0 check (calls >= 0),
  updated_at timestamptz not null default now(),
  primary key (organization_id, usage_day, kind)
);

comment on table re_ai_usage is
  'AI model calls taken per workspace, Lagos day and kind (migrations/124). The allowance is in src/config/aiCaps.js; services/aiUsage.js takes a call through re_ai_usage_take.';

-- ── 2. Take one call, atomically ────────────────────────────────────────────
create or replace function re_ai_usage_take(p_org uuid, p_kind text, p_day date, p_limit integer)
returns integer
language plpgsql
set search_path = public, pg_temp
as $fn$
declare
  v_calls integer;
begin
  if p_org is null or p_kind is null or p_day is null or p_limit is null or p_limit < 1 then
    return null;
  end if;
  insert into re_ai_usage as u (organization_id, usage_day, kind, calls)
  values (p_org, p_day, p_kind, 1)
  on conflict (organization_id, usage_day, kind)
  do update set calls = u.calls + 1, updated_at = now()
     where u.calls < p_limit
  returning u.calls into v_calls;
  -- No row returned: the conflict update was refused by its WHERE (the allowance is used up).
  return v_calls;
end;
$fn$;

-- ── 3. Privileges, verified against the database ────────────────────────────
alter table re_ai_usage enable row level security;

do $$
declare
  r text;
  p text;
  f text := 'public.re_ai_usage_take(uuid, text, date, integer)';
begin
  if not exists (select 1 from pg_roles where rolname = 'service_role') then
    raise notice 'service_role absent — not a Supabase database, skipping grants';
    return;
  end if;

  grant select, insert, update, delete on public.re_ai_usage to service_role;
  revoke all on public.re_ai_usage from anon, authenticated, PUBLIC;
  execute format('revoke all on function %s from PUBLIC, anon, authenticated', f);
  execute format('grant execute on function %s to service_role', f);

  foreach p in array array['SELECT', 'INSERT', 'UPDATE'] loop
    if not has_table_privilege('service_role', 'public.re_ai_usage', p) then
      raise exception 'migration 124: service_role lacks % on public.re_ai_usage.', p;
    end if;
  end loop;
  if not has_function_privilege('service_role', f, 'EXECUTE') then
    raise exception 'migration 124: service_role cannot execute re_ai_usage_take.';
  end if;
  foreach r in array array['anon', 'authenticated'] loop
    if not exists (select 1 from pg_roles where rolname = r) then continue; end if;
    foreach p in array array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE'] loop
      if has_table_privilege(r, 'public.re_ai_usage', p) then
        raise exception 'migration 124: % holds % on public.re_ai_usage — the browser key must reach nothing here.', r, p;
      end if;
    end loop;
    if has_function_privilege(r, f, 'EXECUTE') then
      raise exception 'migration 124: % can execute re_ai_usage_take.', r;
    end if;
  end loop;
end $$;

-- ── 4. admin_wipe_organization ──────────────────────────────────────────────
-- The LATEST definition is migrations/120's (039 → 100 → 106 → 113 → 117 → 120). The only
-- change is re_ai_usage in the list of tables cleared by name.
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
    're_subscription_changes', 're_subscriptions', 're_feature_events', 're_client_errors',
    're_recovery_playbook', 're_developer_dna',
    're_email_templates', 're_receipt_templates',
    're_push_notifications', 're_push_subscriptions', 're_sessions',
    -- 124: the daily AI-call counters.
    're_ai_usage'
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
insert into schema_migrations (filename) values ('124_ai_usage_caps.sql')
  on conflict (filename) do nothing;
