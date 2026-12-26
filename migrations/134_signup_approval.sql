-- ============================================================
-- Pre-pilot audit, Phase 3, Batch H — sign-up approval.
--
-- A new sign-up's own workspace waits for the platform operator to approve it. Until then
-- the person can sign in, but every workspace request answers 403 SIGNUP_PENDING
-- (src/middleware/signupGate.js). The operator approves or rejects from the admin
-- dashboard; a rejection stores a reason and blocks the address.
--
-- What this adds:
--   users.signup_status        'approved' | 'pending' | 'rejected' | 'invited'. Added with
--       default 'approved', which makes EVERY EXISTING ACCOUNT APPROVED, then the default is
--       switched to 'pending': an insert that does not name the status is pending, never
--       approved. 'invited' = created from an invitation or branch access link (never in the
--       queue, never gated).
--   users.signup_ip, users.signup_decided_at
--   re_signup_requests         one row per applicant: what the operator sees (name, email,
--       company, time, IP), the decision and its reason, and whether the two emails went.
--       Platform-level (no organization_id, like re_admin_actions); it goes with the account
--       (ON DELETE CASCADE from users), so neither the wipe nor erasure has to name it.
--   re_signup_blocks           a rejected address, as a SHA-256 hash of the normalised email
--       (computed by the server) plus a masked hint and the reason. No foreign key: a block
--       outlives the account, which is its whole point. A lifted block keeps its row.
--   re_decide_signup(...)      approve or reject one pending applicant in one transaction:
--       (approval also assigns the pilot plan: an explicit re_subscriptions row and its ledger entry)
--       the status, the request's decision, the block, and the re_admin_actions entry.
--
-- Both tables are append-only for the application (no DELETE, no TRUNCATE; UPDATE stays,
-- a decision and a lifted block are updates). A cascade from users still removes a request:
-- referential actions run as the table owner, not as service_role.
--
-- Nothing here replaces admin_wipe_organization or any erasure function. No workspace table
-- (no organization_id column) is added. Until this is applied the application behaves as
-- before: every account is treated as approved (the session read retries without the column).
--
-- Safe to re-run.
-- ============================================================

-- ── users: the status the gate reads ───────────────────────────────────────────
alter table users add column if not exists signup_status text not null default 'approved';
alter table users alter column signup_status set default 'pending';
alter table users add column if not exists signup_ip text;
alter table users add column if not exists signup_decided_at timestamptz;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'users_signup_status_check') then
    alter table users add constraint users_signup_status_check
      check (signup_status in ('approved', 'pending', 'rejected', 'invited'));
  end if;
end $$;

create index if not exists idx_users_signup_pending on users(created_at) where signup_status = 'pending';

-- ── The queue ─────────────────────────────────────────────────────────────────
create table if not exists re_signup_requests (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references users(id) on delete cascade,
  email text not null,
  full_name text,
  company_name text,
  ip text,
  -- 'google' or 'password': how the account was made.
  method text not null default 'password',
  created_at timestamptz not null default now(),
  -- null while pending; 'approved' | 'rejected' | 'invited' (joined a workspace by invitation
  -- before anyone decided).
  decision text,
  decided_at timestamptz,
  -- Required for a rejection. Kept for the platform team; never shown to the applicant.
  reason text,
  -- 'sent' | 'failed' | 'skipped' — the operator's notice, then the applicant's email.
  admin_email_status text,
  admin_email_error text,
  applicant_email_status text,
  applicant_email_error text,
  constraint re_signup_requests_decision_check check (decision is null or decision in ('approved', 'rejected', 'invited')),
  constraint re_signup_requests_reason_check check (decision is distinct from 'rejected' or length(btrim(coalesce(reason, ''))) > 0)
);

create unique index if not exists uniq_re_signup_requests_user on re_signup_requests(user_id);
create index if not exists idx_re_signup_requests_pending on re_signup_requests(created_at) where decision is null;
create index if not exists idx_re_signup_requests_decided on re_signup_requests(decided_at desc) where decision is not null;

-- ── Blocked addresses ─────────────────────────────────────────────────────────
create table if not exists re_signup_blocks (
  id uuid primary key default gen_random_uuid(),
  -- hex SHA-256 of the lower-cased, trimmed address (authService.normalizeEmail).
  email_hash text not null,
  -- 'j•••@gmail.com': enough for the operator to recognise it, not the address.
  email_hint text,
  reason text not null,
  created_at timestamptz not null default now(),
  lifted_at timestamptz,
  lift_reason text,
  constraint re_signup_blocks_hash_check check (email_hash ~ '^[0-9a-f]{64}$')
);

-- One live block per address; a lifted one stays as history.
create unique index if not exists uniq_re_signup_blocks_live on re_signup_blocks(email_hash) where lifted_at is null;

alter table re_signup_requests enable row level security;
alter table re_signup_blocks enable row level security;

-- ── The decision, in one transaction ──────────────────────────────────────────
-- p_decision 'approved' | 'rejected'. A rejection needs a reason and the address's hash.
-- Raises signup_not_pending when the account is not pending (already decided, joined by
-- invitation, or an account from before this migration), and signup_not_found.
create or replace function re_decide_signup(
  p_user uuid,
  p_decision text,
  p_reason text,
  p_email_hash text,
  p_email_hint text,
  p_actor text
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  u record;
  why text := nullif(btrim(coalesce(p_reason, '')), '');
  now_ts timestamptz := now();
  sub_id uuid;
begin
  if p_decision not in ('approved', 'rejected') then
    raise exception 'signup_bad_decision';
  end if;
  if p_decision = 'rejected' and why is null then
    raise exception 'signup_reason_required';
  end if;
  if p_decision = 'rejected' and (p_email_hash is null or p_email_hash !~ '^[0-9a-f]{64}$') then
    raise exception 'signup_bad_hash';
  end if;

  select id, email, signup_status into u from users where id = p_user for update;
  if not found then raise exception 'signup_not_found'; end if;
  if u.signup_status <> 'pending' then raise exception 'signup_not_pending'; end if;

  update users set signup_status = p_decision, signup_decided_at = now_ts where id = p_user;

  -- The request row normally exists; one is made if it does not (a pending account whose
  -- request insert failed), so the decision is never lost.
  insert into re_signup_requests (user_id, email, decision, decided_at, reason)
  values (p_user, u.email, p_decision, now_ts, why)
  on conflict (user_id) do update
     set decision = excluded.decision, decided_at = excluded.decided_at, reason = excluded.reason;

  if p_decision = 'rejected' then
    insert into re_signup_blocks (email_hash, email_hint, reason)
    values (p_email_hash, p_email_hint, why)
    on conflict (email_hash) where lifted_at is null do nothing;
  end if;

  -- The pilot plan is assigned here, on approval, as an explicit row with its ledger entry.
  -- (No row also reads as a pilot — migrations/120 — which re_change_subscription treats as
  -- "nothing to record"; this makes the assignment a fact.) Same per-workspace lock as
  -- re_change_subscription, and only when the workspace has no current plan row.
  if p_decision = 'approved' then
    perform pg_advisory_xact_lock(hashtextextended('re_subscription:' || p_user::text, 0));
    if not exists (select 1 from re_subscriptions where organization_id = p_user and ended_at is null) then
      insert into re_subscriptions (organization_id, plan, billing_period, period_amount, monthly_amount, status,
                                    renewal_date, grace_until, founding_lock, locked_amount, limit_overrides, feature_overrides)
      values (p_user, 'pilot', 'monthly', 0, 0, 'active', null, null, false, null, '{}'::jsonb, '{}'::jsonb)
      returning id into sub_id;
      insert into re_subscription_changes (organization_id, subscription_id, change_type, changed_by, reason,
                                           from_state, to_state, changed_fields)
      values (p_user, sub_id, 'admin_change', left('admin:sign-up approval', 120), 'Sign-up approved: pilot plan assigned',
              jsonb_build_object('plan', null, 'status', 'pending_approval'),
              jsonb_build_object('plan', 'pilot', 'billing_period', 'monthly', 'period_amount', 0, 'monthly_amount', 0,
                                 'status', 'active', 'renewal_date', null, 'grace_until', null, 'founding_lock', false,
                                 'locked_amount', null, 'limit_overrides', '{}'::jsonb, 'feature_overrides', '{}'::jsonb),
              array['plan', 'status']);
    end if;
  end if;

  insert into re_admin_actions (action, target_org_id, target_user_email, summary, metadata)
  values ('signup.' || p_decision, p_user, u.email,
          case when p_decision = 'approved'
               then 'Sign-up approved' || case when sub_id is not null then '; pilot plan assigned' else '' end
               else 'Sign-up rejected: ' || left(why, 400) end,
          jsonb_build_object('by', coalesce(nullif(btrim(coalesce(p_actor, '')), ''), 'admin'),
                             'plan_assigned', sub_id is not null));

  return jsonb_build_object('user_id', p_user, 'decision', p_decision, 'decided_at', now_ts,
                            'plan_assigned', sub_id is not null);
end;
$$;

-- ── Privileges, re-asserted and checked against the database ─────────────────
do $$
declare
  t text;
  r text;
  append_only text[] := array['re_signup_requests', 're_signup_blocks'];
begin
  if not exists (select 1 from pg_roles where rolname = 'service_role') then
    raise notice 'service_role absent — not a Supabase database, skipping grants';
    return;
  end if;

  grant select, insert, update on public.re_signup_requests to service_role;
  grant select, insert, update on public.re_signup_blocks to service_role;
  foreach t in array append_only loop
    execute format('revoke all on public.%I from anon, authenticated', t);
    execute format('revoke delete, truncate on public.%I from service_role, anon, authenticated, PUBLIC', t);
  end loop;

  execute 'revoke all on function public.re_decide_signup(uuid, text, text, text, text, text) from public, anon, authenticated';
  execute 'grant execute on function public.re_decide_signup(uuid, text, text, text, text, text) to service_role';

  -- Verify against the database, not against what the statements above were meant to do.
  foreach t in array append_only loop
    if not has_table_privilege('service_role', 'public.' || t, 'SELECT')
       or not has_table_privilege('service_role', 'public.' || t, 'INSERT')
       or not has_table_privilege('service_role', 'public.' || t, 'UPDATE') then
      raise exception 'migration 134: service_role cannot read and write %', t;
    end if;
    foreach r in array array['service_role', 'anon', 'authenticated'] loop
      if not exists (select 1 from pg_roles where rolname = r) then continue; end if;
      if has_table_privilege(r, 'public.' || t, 'DELETE') or has_table_privilege(r, 'public.' || t, 'TRUNCATE') then
        raise exception 'migration 134: % can still delete from %', r, t;
      end if;
      if r <> 'service_role' and (has_table_privilege(r, 'public.' || t, 'SELECT')
          or has_table_privilege(r, 'public.' || t, 'INSERT') or has_table_privilege(r, 'public.' || t, 'UPDATE')) then
        raise exception 'migration 134: % can reach %', r, t;
      end if;
    end loop;
  end loop;

  if not has_function_privilege('service_role', 'public.re_decide_signup(uuid, text, text, text, text, text)', 'EXECUTE') then
    raise exception 'migration 134: service_role cannot call re_decide_signup';
  end if;
  foreach r in array array['anon', 'authenticated'] loop
    if not exists (select 1 from pg_roles where rolname = r) then continue; end if;
    if has_function_privilege(r, 'public.re_decide_signup(uuid, text, text, text, text, text)', 'EXECUTE') then
      raise exception 'migration 134: % can call re_decide_signup', r;
    end if;
  end loop;

  if not has_column_privilege('service_role', 'public.users', 'signup_status', 'UPDATE')
     or not has_column_privilege('service_role', 'public.users', 'signup_ip', 'INSERT') then
    raise exception 'migration 134: service_role cannot write the new users columns';
  end if;
end $$;

-- Self-registers in the migrations ledger (migrations/082).
insert into schema_migrations (filename) values ('134_signup_approval.sql')
  on conflict (filename) do nothing;
