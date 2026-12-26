-- ============================================================
-- PLANS, LIMITS, FEATURE FLAGS AND MANUAL BILLING — migration 120
--
-- Every workspace has a plan. The plan decides how much a workspace can hold (limits) and
-- which features it can use (flags); config/plans.js is the only place either is written.
-- Billing is MANUAL: an operator records plan changes in the admin area. Nothing here talks
-- to Paystack or any billing provider.
--
-- ── WHAT THIS CHANGES ───────────────────────────────────────────────────────
-- 1. re_subscriptions (052) is EXTENDED, not replaced: it already is "what a workspace pays
--    Archta", one row per subscription PERIOD (ended_at null = current). New columns:
--      billing_period, period_amount, status, renewal_date, grace_until,
--      founding_lock, locked_amount, limit_overrides, feature_overrides, updated_at
--    monthly_amount keeps its meaning: one month's worth, which is what MRR counts (an annual
--    plan is period_amount / 12). A plan, period or price change ends the current row and
--    starts a new one, so the 12-month MRR trend keeps what was true each month; anything
--    else (status, dates, overrides) edits the current row in place and is recorded in the
--    ledger below.
-- 2. The plan CHECK was ('founder','starter','growth','scale','enterprise'). It is now
--    ('pilot','starter','growth','enterprise'):
--      * 'founder' was a TIER; it is now a price lock (founding_lock + locked_amount) on
--        whatever plan the customer is on. A row that held it becomes 'growth' with the lock
--        set at its monthly_amount.
--      * 'scale' was never used by any code path; a row that held it becomes 'growth'.
--      * 'pilot' is new: every feature, no limits, no expiry, amount 0 (enforced by a CHECK).
--    Nothing in the application ever wrote either old value (adminService only reads this
--    table; schema.test.js was the only writer), so on a database nobody has written to by
--    hand this converts nothing. If it does convert a row it says so (NOTICE).
-- 3. A workspace with NO current row is a pilot. That is how every existing and every new
--    workspace defaults to pilot without a row being written for each one. (So a workspace
--    can never "lose" a plan by a row going missing in the wrong direction: the only way to
--    leave pilot is an operator writing a paid row.)
-- 4. At most ONE current row per workspace (unique partial index). If the table already holds
--    two current rows for one workspace this migration stops and says so, rather than
--    choosing which one to end.
-- 5. organization_id still has NO foreign key, and none was added: it points at a team for a
--    team workspace and at the user for a solo one, so there is no single table to reference
--    (the same reason every other org-scoped table has none), and a subscription record has
--    to outlive the workspace being wiped for the same reason re_admin_actions does.
-- 6. re_subscription_changes: the change ledger — who, when, from, to, reason. Written once and
--    never changed: service_role may select and insert, nothing else. An operator's change
--    and its ledger row are written by ONE function (re_change_subscription) in ONE
--    transaction, under a per-workspace lock, so neither can exist without the other and the
--    founding-lock cap cannot be passed by two simultaneous requests.
-- 7. admin_wipe_organization names the new table (CLAUDE.md: a new org-scoped table means a
--    line in that function; schema.test.js "wipe guard" fails otherwise).
--
-- Safe to re-run.
-- ============================================================

-- ── 1. re_subscriptions: the new columns ────────────────────────────────────
alter table re_subscriptions add column if not exists billing_period text not null default 'monthly';
alter table re_subscriptions add column if not exists period_amount numeric(14,2) not null default 0;
alter table re_subscriptions add column if not exists status text not null default 'active';
alter table re_subscriptions add column if not exists renewal_date date;
alter table re_subscriptions add column if not exists grace_until date;
alter table re_subscriptions add column if not exists founding_lock boolean not null default false;
alter table re_subscriptions add column if not exists locked_amount numeric(14,2);
alter table re_subscriptions add column if not exists limit_overrides jsonb not null default '{}'::jsonb;
alter table re_subscriptions add column if not exists feature_overrides jsonb not null default '{}'::jsonb;
alter table re_subscriptions add column if not exists updated_at timestamptz not null default now();

-- ── 2. The plan CHECK: founder / scale out, pilot in ────────────────────────
do $$
declare
  c record;
  converted integer;
begin
  -- Whatever the old constraint was called, it is the one that names 'founder'.
  for c in
    select conname from pg_constraint
     where conrelid = 'public.re_subscriptions'::regclass and contype = 'c'
       and pg_get_constraintdef(oid) ilike '%founder%'
  loop
    execute format('alter table re_subscriptions drop constraint %I', c.conname);
  end loop;

  -- The two retired values. 'founder' keeps its price as a lock; 'scale' simply becomes growth.
  update re_subscriptions
     set founding_lock = (monthly_amount > 0),
         locked_amount = case when monthly_amount > 0 then monthly_amount end,
         plan = 'growth'
   where plan = 'founder';
  get diagnostics converted = row_count;
  if converted > 0 then raise notice 'migration 120: % founder row(s) became growth with a founding-customer price lock', converted; end if;

  update re_subscriptions set plan = 'growth' where plan = 'scale';
  get diagnostics converted = row_count;
  if converted > 0 then raise notice 'migration 120: % scale row(s) became growth', converted; end if;

  -- A row written before this migration billed monthly, and monthly_amount WAS the price.
  update re_subscriptions set period_amount = monthly_amount
   where period_amount = 0 and monthly_amount > 0;
end $$;

alter table re_subscriptions drop constraint if exists re_subscriptions_plan_check;
alter table re_subscriptions add constraint re_subscriptions_plan_check
  check (plan in ('pilot', 'starter', 'growth', 'enterprise'));

alter table re_subscriptions drop constraint if exists re_subscriptions_billing_period_check;
alter table re_subscriptions add constraint re_subscriptions_billing_period_check
  check (billing_period in ('monthly', 'annual'));

alter table re_subscriptions drop constraint if exists re_subscriptions_status_check;
alter table re_subscriptions add constraint re_subscriptions_status_check
  check (status in ('active', 'grace', 'lapsed'));

alter table re_subscriptions drop constraint if exists re_subscriptions_period_amount_check;
alter table re_subscriptions add constraint re_subscriptions_period_amount_check
  check (period_amount >= 0);

-- A pilot pays nothing and never expires; the database says so, not just the code.
alter table re_subscriptions drop constraint if exists re_subscriptions_pilot_free;
alter table re_subscriptions add constraint re_subscriptions_pilot_free
  check (plan <> 'pilot' or (monthly_amount = 0 and period_amount = 0 and status = 'active'
                             and renewal_date is null and founding_lock = false));

alter table re_subscriptions drop constraint if exists re_subscriptions_founding_lock_amount;
alter table re_subscriptions add constraint re_subscriptions_founding_lock_amount
  check (founding_lock = false or (locked_amount is not null and locked_amount > 0));

alter table re_subscriptions drop constraint if exists re_subscriptions_overrides_are_objects;
alter table re_subscriptions add constraint re_subscriptions_overrides_are_objects
  check (jsonb_typeof(limit_overrides) = 'object' and jsonb_typeof(feature_overrides) = 'object');

-- ── 3. One current row per workspace ────────────────────────────────────────
do $$
begin
  if exists (select 1 from re_subscriptions where ended_at is null group by organization_id having count(*) > 1) then
    raise exception 'migration 120: a workspace has more than one current (ended_at is null) re_subscriptions row. '
      'End all but the right one by hand, then run this again. Nothing was changed.';
  end if;
end $$;

create unique index if not exists uniq_re_subscriptions_one_current
  on re_subscriptions (organization_id) where ended_at is null;

-- Admin Health: every current row that is not a pilot, by renewal date.
create index if not exists idx_re_subscriptions_renewal
  on re_subscriptions (renewal_date) where ended_at is null and plan <> 'pilot';
-- The founding-lock cap counts these.
create index if not exists idx_re_subscriptions_founding
  on re_subscriptions (organization_id) where ended_at is null and founding_lock;

-- ── 4. The change ledger ────────────────────────────────────────────────────
create table if not exists re_subscription_changes (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null,
  subscription_id uuid,
  change_type text not null check (change_type in ('admin_change', 'status_sync')),
  -- Who: 'admin' or 'admin:<name the operator typed>' (the admin dashboard is one shared
  -- secret, so there is no account to name), or 'system' for the daily job.
  changed_by text not null check (length(btrim(changed_by)) between 1 and 120),
  reason text not null check (length(btrim(reason)) between 1 and 1000),
  from_state jsonb not null,
  to_state jsonb not null,
  changed_fields text[] not null default '{}',
  created_at timestamptz not null default now()
);
create index if not exists idx_re_subscription_changes_org
  on re_subscription_changes (organization_id, created_at desc);

-- ── 5. The one function that writes a plan change and its ledger row ────────
-- p_next is the COMPLETE next state, already validated by planRules.buildChange (the
-- application is the validator; the table CHECKs above are the backstop). Under a lock keyed
-- on the workspace it: reads the current row, decides whether this starts a new period
-- (plan, billing_period or monthly_amount changed) or edits in place, enforces the founding
-- lock cap, writes, and writes the ledger row. Returns { unchanged, new_period, subscription }.
create or replace function re_change_subscription(
  p_org uuid,
  p_next jsonb,
  p_change_type text,
  p_changed_by text,
  p_reason text,
  p_founding_cap integer
) returns jsonb
language plpgsql
set search_path = public, pg_temp
as $$
declare
  v_old re_subscriptions%rowtype;
  v_has_old boolean := false;
  v_from jsonb;
  v_to jsonb;
  v_changed text[];
  v_new_period boolean := false;
  v_held integer;
  v_row re_subscriptions%rowtype;
begin
  if p_org is null then raise exception 'p_org is required' using errcode = '22023'; end if;

  -- Per-workspace, then (only if a lock is being newly taken) the global founding lock, always
  -- in that order, so two requests can never wait on each other.
  perform pg_advisory_xact_lock(hashtextextended('re_subscription:' || p_org::text, 0));

  select * into v_old from re_subscriptions where organization_id = p_org and ended_at is null for update;
  v_has_old := found;

  v_to := jsonb_build_object(
    'plan', p_next->>'plan',
    'billing_period', p_next->>'billing_period',
    'period_amount', (p_next->>'period_amount')::numeric,
    'monthly_amount', (p_next->>'monthly_amount')::numeric,
    'status', p_next->>'status',
    'renewal_date', p_next->>'renewal_date',
    'grace_until', p_next->>'grace_until',
    'founding_lock', coalesce((p_next->>'founding_lock')::boolean, false),
    'locked_amount', (p_next->>'locked_amount')::numeric,
    'limit_overrides', coalesce(p_next->'limit_overrides', '{}'::jsonb),
    'feature_overrides', coalesce(p_next->'feature_overrides', '{}'::jsonb));

  if v_has_old then
    v_from := jsonb_build_object(
      'plan', v_old.plan, 'billing_period', v_old.billing_period, 'period_amount', v_old.period_amount,
      'monthly_amount', v_old.monthly_amount, 'status', v_old.status, 'renewal_date', v_old.renewal_date,
      'grace_until', v_old.grace_until, 'founding_lock', v_old.founding_lock, 'locked_amount', v_old.locked_amount,
      'limit_overrides', v_old.limit_overrides, 'feature_overrides', v_old.feature_overrides);
  else
    -- No current row IS a pilot (see the header).
    v_from := jsonb_build_object(
      'plan', 'pilot', 'billing_period', 'monthly', 'period_amount', 0, 'monthly_amount', 0, 'status', 'active',
      'renewal_date', null, 'grace_until', null, 'founding_lock', false, 'locked_amount', null,
      'limit_overrides', '{}'::jsonb, 'feature_overrides', '{}'::jsonb);
  end if;

  select coalesce(array_agg(k order by k), '{}') into v_changed
    from jsonb_object_keys(v_to) k
   where (v_to -> k) is distinct from (v_from -> k);

  -- Nothing to record: an operator saving a form unchanged leaves no ledger noise.
  if coalesce(array_length(v_changed, 1), 0) = 0 then
    return jsonb_build_object('unchanged', true, 'new_period', false,
      'subscription', case when v_has_old then to_jsonb(v_old) else null end);
  end if;

  if (v_to->>'founding_lock')::boolean and not (v_from->>'founding_lock')::boolean then
    perform pg_advisory_xact_lock(hashtextextended('re_subscription_founding_lock', 0));
    select count(*) into v_held from re_subscriptions
     where ended_at is null and founding_lock and organization_id <> p_org;
    if v_held >= p_founding_cap then
      raise exception 'founding_lock_cap_reached: % workspace(s) already hold the founding-customer lock and the cap is %', v_held, p_founding_cap
        using errcode = 'P0001';
    end if;
  end if;

  v_new_period := (not v_has_old)
    or v_changed && array['plan', 'billing_period', 'monthly_amount'];

  if v_has_old and not v_new_period then
    update re_subscriptions set
      status = v_to->>'status',
      renewal_date = nullif(v_to->>'renewal_date', '')::date,
      grace_until = nullif(v_to->>'grace_until', '')::date,
      period_amount = (v_to->>'period_amount')::numeric,
      founding_lock = (v_to->>'founding_lock')::boolean,
      locked_amount = nullif(v_to->>'locked_amount', '')::numeric,
      limit_overrides = v_to->'limit_overrides',
      feature_overrides = v_to->'feature_overrides',
      updated_at = now()
     where id = v_old.id
     returning * into v_row;
  else
    if v_has_old then
      update re_subscriptions set ended_at = now(), updated_at = now() where id = v_old.id;
    end if;
    insert into re_subscriptions (
      organization_id, plan, billing_period, period_amount, monthly_amount, status, renewal_date,
      grace_until, founding_lock, locked_amount, limit_overrides, feature_overrides)
    values (
      p_org, v_to->>'plan', v_to->>'billing_period', (v_to->>'period_amount')::numeric,
      (v_to->>'monthly_amount')::numeric, v_to->>'status', nullif(v_to->>'renewal_date', '')::date,
      nullif(v_to->>'grace_until', '')::date, (v_to->>'founding_lock')::boolean,
      nullif(v_to->>'locked_amount', '')::numeric, v_to->'limit_overrides', v_to->'feature_overrides')
    returning * into v_row;
  end if;

  insert into re_subscription_changes (organization_id, subscription_id, change_type, changed_by, reason, from_state, to_state, changed_fields)
  values (p_org, v_row.id, p_change_type, p_changed_by, p_reason, v_from, v_to, v_changed);

  return jsonb_build_object('unchanged', false, 'new_period', v_new_period, 'subscription', to_jsonb(v_row));
end;
$$;

-- ── 6. Privileges, verified against the database ────────────────────────────
alter table re_subscription_changes enable row level security;

do $$
declare
  r text;
  p text;
  f text := 'public.re_change_subscription(uuid, jsonb, text, text, text, integer)';
begin
  if not exists (select 1 from pg_roles where rolname = 'service_role') then
    raise notice 'service_role absent — not a Supabase database, skipping grants';
    return;
  end if;

  -- The ledger: written once, never changed. A GRANT only adds, and the platform's default
  -- privileges have already given service_role everything on a new public table.
  grant select, insert on public.re_subscription_changes to service_role;
  revoke all on public.re_subscription_changes from anon, authenticated, PUBLIC;
  revoke update, delete, truncate on public.re_subscription_changes from service_role;

  -- The subscription itself: the function above updates and inserts as the caller, so
  -- service_role keeps select/insert/update (052) and still may not be reached by the browser key.
  grant select, insert, update on public.re_subscriptions to service_role;
  revoke all on public.re_subscriptions from anon, authenticated;

  execute format('revoke all on function %s from PUBLIC, anon, authenticated', f);
  execute format('grant execute on function %s to service_role', f);

  if not has_table_privilege('service_role', 'public.re_subscription_changes', 'SELECT')
     or not has_table_privilege('service_role', 'public.re_subscription_changes', 'INSERT') then
    raise exception 'migration 120: service_role cannot select and insert public.re_subscription_changes. Nothing was changed.';
  end if;
  foreach p in array array['UPDATE', 'DELETE', 'TRUNCATE'] loop
    if has_table_privilege('service_role', 'public.re_subscription_changes', p) then
      raise exception 'migration 120: service_role still holds % on public.re_subscription_changes after the revoke. Nothing was changed.', p;
    end if;
  end loop;
  foreach r in array array['anon', 'authenticated'] loop
    if not exists (select 1 from pg_roles where rolname = r) then continue; end if;
    foreach p in array array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE'] loop
      if has_table_privilege(r, 'public.re_subscription_changes', p)
         or has_table_privilege(r, 'public.re_subscriptions', p) then
        raise exception 'migration 120: % holds % on a plan table — the browser key must reach nothing here. Nothing was changed.', r, p;
      end if;
    end loop;
    if has_function_privilege(r, f, 'EXECUTE') then
      raise exception 'migration 120: % can execute re_change_subscription. Nothing was changed.', r;
    end if;
  end loop;
  if not has_function_privilege('service_role', f, 'EXECUTE') then
    raise exception 'migration 120: service_role cannot execute re_change_subscription. Nothing was changed.';
  end if;
end $$;

-- ── 7. admin_wipe_organization ──────────────────────────────────────────────
-- The LATEST definition is migrations/117's (039 → 100 → 106 → 113 → 117; 118 did not replace
-- it). The only change is re_subscription_changes in the list of tables cleared by name.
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
insert into schema_migrations (filename) values ('120_plans.sql')
  on conflict (filename) do nothing;
