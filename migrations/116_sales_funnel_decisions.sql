-- ============================================================
-- SALES FUNNEL — THE DECISIONS ON BATCH A
-- (integrity, budget, unit type, anonymous inquiries, minimum initial payment)
--
-- Apply AFTER 113 (and 114, 115). Safe to re-run.
--
-- ── WHAT CHANGES ───────────────────────────────────────────────────────────
--   1. re_inquiries.inquired_at, notice_given_at and customer_id are FROZEN by a
--      trigger. The one exception is the erasure removing the person from an inquiry
--      (below). Nothing else may change them, the application included.
--   2. Erasure now KEEPS an anonymous inquiry row instead of deleting it: customer_id
--      is removed, the typed unit-type text is cleared, and the source, project, stage
--      dates, coded loss reason and objection, rep, budget, bedrooms and normalised
--      unit type stay. The stage history stays with it. Funnel figures therefore do
--      not shrink when somebody is erased.
--        NOT touched: re_reservations.inquiry_id. A partially erased buyer keeps their
--      reservation (a financial record, with their name on it until anonymisation),
--      and it keeps pointing at its now-anonymous inquiry, or the conversion it
--      records would disappear. A hard delete removes the reservation, so nothing
--      links an anonymous row to anyone.
--   3. re_inquiries.budget (naira, optional) and interest_unit_type_key (the
--      normalised unit type; interest_unit_type keeps the text as typed).
--   4. 'phone_call' joins the inquiry sources.
--   5. re_org_settings: an optional minimum initial payment, as a naira amount OR a
--      percentage of the unit's list price. Both empty (the default) = any payment.
--
-- ── FUNCTIONS REPLACED ─────────────────────────────────────────────────────
-- Each starts from the definition installed by migrations/113, the latest one
-- (114 and 115 redefine none of them):
--   re_buyer_scrub_preview, re_erase_buyer_partial, re_hard_delete_buyer
--   re_inquiry_guard (113's own: it must allow an inquiry with no person)
-- admin_wipe_organization is NOT replaced: it deletes by organization_id, which an
-- anonymous row still carries, and this migration adds no table.
-- Only the lines marked "116:" differ.
--
-- RE-RUNNING: run 116 again after any re-run of 113. 113 alone would put back its
-- own versions of the four functions above (the whole set, in order, is correct).
-- ============================================================

-- ── 1. Columns ─────────────────────────────────────────────────────────────
alter table re_inquiries alter column customer_id drop not null;
alter table re_inquiries add column if not exists anonymised_at timestamptz;
-- What they said they can spend. Optional. Price bands are worked out when read,
-- from the workspace's own unit prices; no band is ever stored.
alter table re_inquiries add column if not exists budget numeric(14,2);
alter table re_inquiries add column if not exists interest_unit_type_key text;

alter table re_org_settings add column if not exists funnel_min_initial_amount numeric(14,2);
alter table re_org_settings add column if not exists funnel_min_initial_percent numeric(5,2);

-- ── 2. Constraints ─────────────────────────────────────────────────────────
alter table re_inquiries drop constraint if exists re_inquiries_budget_positive;
alter table re_inquiries add constraint re_inquiries_budget_positive check (budget is null or budget > 0);

-- No person means anonymised, and anonymised means no person. No inquiry can lose its
-- person by accident and keep looking like a live one.
alter table re_inquiries drop constraint if exists re_inquiries_anonymous;
alter table re_inquiries add constraint re_inquiries_anonymous check ((customer_id is null) = (anonymised_at is not null));
alter table re_inquiries drop constraint if exists re_inquiries_anonymous_no_text;
alter table re_inquiries add constraint re_inquiries_anonymous_no_text check (anonymised_at is null or interest_unit_type is null);

-- 116: 'phone_call' added. The list is config/salesFunnel.js's, in the same order.
alter table re_inquiries drop constraint if exists re_inquiries_source_check;
alter table re_inquiries add constraint re_inquiries_source_check check (source is null or source in (
  'referral', 'instagram', 'facebook', 'whatsapp', 'phone_call', 'website', 'walk_in', 'event', 'agent', 'other'
));

alter table re_org_settings drop constraint if exists re_org_settings_funnel_min_initial;
alter table re_org_settings add constraint re_org_settings_funnel_min_initial check (
  (funnel_min_initial_amount is null or funnel_min_initial_amount > 0)
  and (funnel_min_initial_percent is null or (funnel_min_initial_percent > 0 and funnel_min_initial_percent <= 100))
  and (funnel_min_initial_amount is null or funnel_min_initial_percent is null)
);

-- Rows logged before this migration get their normalised unit type the same way the
-- service computes it: the text, trimmed, single-spaced, lower-cased, if the workspace
-- has units of that type, else 'other'.
update re_inquiries i
   set interest_unit_type_key = case when exists (
         select 1 from re_units u
          where u.organization_id = i.organization_id and u.deleted_at is null
            and lower(btrim(regexp_replace(u.unit_type, '\s+', ' ', 'g'))) = lower(btrim(regexp_replace(i.interest_unit_type, '\s+', ' ', 'g'))))
       then lower(btrim(regexp_replace(i.interest_unit_type, '\s+', ' ', 'g')))
       else 'other' end
 where i.interest_unit_type_key is null and i.interest_unit_type is not null and btrim(i.interest_unit_type) <> '';

-- ── 3. The person guard, now allowing an inquiry with no person ─────────────
create or replace function re_inquiry_guard()
returns trigger
language plpgsql
as $$
begin
  if new.customer_id is not null then   -- 116: an anonymised inquiry has none
    perform 1 from re_customers where id = new.customer_id and organization_id = new.organization_id;
    if not found then raise exception 'INQUIRY_CUSTOMER_NOT_IN_ORG' using errcode = 'P0001'; end if;
  end if;
  if new.project_id is not null then
    perform 1 from re_projects where id = new.project_id and organization_id = new.organization_id;
    if not found then raise exception 'INQUIRY_PROJECT_NOT_IN_ORG' using errcode = 'P0001'; end if;
  end if;
  if new.assigned_rep_id is not null then
    perform 1 from re_sales_reps where id = new.assigned_rep_id and organization_id = new.organization_id;
    if not found then raise exception 'INQUIRY_REP_NOT_IN_ORG' using errcode = 'P0001'; end if;
  end if;
  return new;
end;
$$;

-- ── 4. The frozen facts ────────────────────────────────────────────────────
-- When they asked, when they were told how their details are used, and who they are.
-- The ONLY change allowed is the erasure removing the person, and it must satisfy all
-- of: the transaction-local flag the erasure functions set; running as the function's
-- owner (never as a role the API or a browser connects as, so setting the flag by hand
-- is not enough); person -> none; and the row marked anonymised in the same statement.
-- inquired_at and notice_given_at have no exception at all.
--
-- The solo-to-team move (migrations/111) changes organization_id only, and the scrub
-- (re_buyer_scrub) does not touch this table, so neither needs an exception: the
-- trigger is not even fired by the move.
create or replace function re_inquiry_freeze()
returns trigger
language plpgsql
as $$
begin
  if new.inquired_at is distinct from old.inquired_at
     or new.notice_given_at is distinct from old.notice_given_at then
    raise exception 'INQUIRY_FACTS_FROZEN' using errcode = 'P0001';
  end if;
  if old.anonymised_at is not null and new.anonymised_at is distinct from old.anonymised_at then
    raise exception 'INQUIRY_FACTS_FROZEN' using errcode = 'P0001';
  end if;
  if new.customer_id is distinct from old.customer_id and not (
       new.customer_id is null
       and new.anonymised_at is not null
       and coalesce(current_setting('archta.inquiry_erasure', true), '') = 'on'
       and current_user not in ('service_role', 'anon', 'authenticated')
     ) then
    raise exception 'INQUIRY_FACTS_FROZEN' using errcode = 'P0001';
  end if;
  return new;
end;
$$;
drop trigger if exists trg_re_inquiry_freeze on re_inquiries;
create trigger trg_re_inquiry_freeze
  before update of inquired_at, notice_given_at, customer_id, anonymised_at on re_inquiries
  for each row execute function re_inquiry_freeze();

-- ── 5. Erasure keeps an anonymous inquiry ──────────────────────────────────
-- One function, so the two erasure paths cannot do it differently.
create or replace function re_anonymise_inquiries(p_org uuid, p_customer uuid)
returns integer
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  n integer;
begin
  perform set_config('archta.inquiry_erasure', 'on', true);
  update re_inquiries
     set customer_id = null, anonymised_at = now(), interest_unit_type = null
   where customer_id = p_customer and organization_id = p_org;
  get diagnostics n = row_count;
  perform set_config('archta.inquiry_erasure', 'off', true);
  return n;
end;
$$;

-- re_buyer_scrub_preview — 113's; 116: the inquiries are counted as anonymised, not
-- removed, and the stage history (which stays) is no longer counted.
create or replace function re_buyer_scrub_preview(p_org uuid, p_customer uuid)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  counts jsonb := '{}'::jsonb;
  snapshots integer;
  inquiries integer;
begin
  begin
    counts := re_buyer_scrub(p_org, p_customer);
    select count(*) into snapshots from re_payment_stress_snapshots
     where organization_id = p_org and customer_id = p_customer;
    counts := counts || jsonb_build_object('payment_stress_snapshots', snapshots);
    -- 116
    select count(*) into inquiries from re_inquiries where organization_id = p_org and customer_id = p_customer;
    counts := counts || jsonb_build_object('inquiries_anonymised', inquiries);
    raise exception 'dry run' using errcode = 'P0900';
  exception when sqlstate 'P0900' then
    null;  -- local variables survive the rollback; the table changes do not
  end;
  return counts;
end;
$$;

-- re_erase_buyer_partial — 113's; 116: anonymise the inquiries instead of deleting them.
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

  -- 116: the person is removed from their inquiries; the anonymous history stays.
  n := re_anonymise_inquiries(p_org, p_customer);
  scrub := scrub || jsonb_build_object('inquiries_anonymised', n);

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

-- re_hard_delete_buyer — 113's; 116: anonymise the inquiries before the person goes
-- (the foreign key would otherwise cascade-delete them).
create or replace function re_hard_delete_buyer(p_org uuid, p_customer uuid)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  fp jsonb;
  scrub jsonb;
  n_res integer;
  n_cust integer;
  n_inq integer;
  n_promises integer;
  n_actions integer;
  released integer;
begin
  perform 1 from re_customers where id = p_customer and organization_id = p_org for update;
  if not found then raise exception 'buyer not found' using errcode = 'P0002'; end if;

  fp := re_buyer_erasure_footprint(p_org, p_customer);
  if (fp->'financial'->>'payments')::int + (fp->'financial'->>'documents')::int
     + (fp->'financial'->>'escrow_holdings')::int + (fp->'financial'->>'legal_cases')::int > 0 then
    raise exception 'buyer has financial records and cannot be hard deleted' using errcode = 'P0901';
  end if;

  -- Names are found through the customer row, so the scrub goes first.
  scrub := re_buyer_scrub(p_org, p_customer);

  -- A reservation that was holding a unit lets it go (a cancelled one never
  -- held it — migrations/005 — and may since belong to someone else).
  update re_units set status = 'available'
   where organization_id = p_org
     and id in (select unit_id from re_reservations
                 where customer_id = p_customer and organization_id = p_org
                   and status <> 'cancelled' and deleted_at is null and unit_id is not null);
  get diagnostics released = row_count;

  -- SET NULL, not CASCADE, off the customer: these would otherwise survive.
  delete from re_payment_promises where customer_id = p_customer and organization_id = p_org;
  get diagnostics n_promises = row_count;
  delete from re_agent_actions where customer_id = p_customer and organization_id = p_org;
  get diagnostics n_actions = row_count;

  -- 116: kept, without the person. Before the delete of the customer row below.
  n_inq := re_anonymise_inquiries(p_org, p_customer);

  -- RESTRICT off the customer; plans, schedules, handover, legal cases and the
  -- rest cascade from here.
  delete from re_reservations where customer_id = p_customer and organization_id = p_org;
  get diagnostics n_res = row_count;
  delete from re_customers where id = p_customer and organization_id = p_org;
  get diagnostics n_cust = row_count;

  return jsonb_build_object(
    'mode', 'hard_delete',
    'scrubbed', scrub,
    'deleted', jsonb_build_object(
      're_customers', n_cust, 're_reservations', n_res, 're_payment_promises', n_promises,
      're_agent_actions', n_actions, 'units_released', released),
    'anonymised', jsonb_build_object('re_inquiries', n_inq),
    'footprint', fp
  );
end;
$$;

-- ── 6. Privileges, re-asserted and checked against the database ─────────────
do $$
declare
  f text;
  r text;
  p text;
  c record;
begin
  if not exists (select 1 from pg_roles where rolname = 'service_role') then
    raise notice 'service_role absent — not a Supabase database, skipping grants';
    return;
  end if;

  -- The erasure entry points: SECURITY DEFINER, service_role and nobody else.
  foreach f in array array[
    're_buyer_scrub_preview(uuid, uuid)',
    're_erase_buyer_partial(uuid, uuid, date)',
    're_hard_delete_buyer(uuid, uuid)'
  ] loop
    execute format('revoke all on function public.%s from public, anon, authenticated', f);
    execute format('grant execute on function public.%s to service_role', f);
    if not has_function_privilege('service_role', 'public.' || f, 'EXECUTE') then
      raise exception 'migration 116: service_role cannot execute %', f;
    end if;
    foreach r in array array['anon', 'authenticated'] loop
      if not exists (select 1 from pg_roles where rolname = r) then continue; end if;
      if has_function_privilege(r, 'public.' || f, 'EXECUTE') then
        raise exception 'migration 116: % can execute % — it must be reachable by service_role only. Nothing was changed.', r, f;
      end if;
    end loop;
  end loop;

  -- The helper is only ever called from inside the two functions above, which run as
  -- its owner. NOBODY else may execute it, service_role included: called on its own it
  -- would strip a person from their inquiries with no erasure behind it.
  execute 'revoke all on function public.re_anonymise_inquiries(uuid, uuid) from public, anon, authenticated, service_role';
  foreach r in array array['service_role', 'anon', 'authenticated'] loop
    if not exists (select 1 from pg_roles where rolname = r) then continue; end if;
    if has_function_privilege(r, 'public.re_anonymise_inquiries(uuid, uuid)', 'EXECUTE') then
      raise exception 'migration 116: % can execute re_anonymise_inquiries — nothing outside the erasure functions may. Nothing was changed.', r;
    end if;
  end loop;

  -- A new column takes its table's privileges. Prove it rather than assume it.
  foreach p in array array['DELETE', 'TRUNCATE'] loop
    if has_table_privilege('service_role', 'public.re_inquiries', p) then
      raise exception 'migration 116: service_role holds % on public.re_inquiries. Nothing was changed. Apply 113 first.', p;
    end if;
  end loop;
  foreach p in array array['SELECT', 'INSERT', 'UPDATE'] loop
    if not has_table_privilege('service_role', 'public.re_inquiries', p) then
      raise exception 'migration 116: service_role lacks % on public.re_inquiries — the application would fail. Nothing was changed.', p;
    end if;
  end loop;
  for c in
    select * from (values
      ('re_inquiries', 'anonymised_at'), ('re_inquiries', 'budget'), ('re_inquiries', 'interest_unit_type_key'),
      ('re_org_settings', 'funnel_min_initial_amount'), ('re_org_settings', 'funnel_min_initial_percent')
    ) as v(tbl, col)
  loop
    foreach p in array array['SELECT', 'INSERT', 'UPDATE'] loop
      if not has_column_privilege('service_role', 'public.' || c.tbl, c.col, p) then
        raise exception 'migration 116: service_role lacks % on %.%. Nothing was changed.', p, c.tbl, c.col;
      end if;
      foreach r in array array['anon', 'authenticated'] loop
        if not exists (select 1 from pg_roles where rolname = r) then continue; end if;
        if has_column_privilege(r, 'public.' || c.tbl, c.col, p) and c.tbl = 're_inquiries' then
          raise exception 'migration 116: % has % on %.% — the browser key must reach nothing here. Nothing was changed.', r, p, c.tbl, c.col;
        end if;
      end loop;
    end loop;
  end loop;
end $$;

-- Self-registers in the migrations ledger (migrations/082).
insert into schema_migrations (filename) values ('116_sales_funnel_decisions.sql')
  on conflict (filename) do nothing;
