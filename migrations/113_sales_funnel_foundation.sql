-- ============================================================
-- SALES FUNNEL — THE DATA FOUNDATION (Sales Velocity Intelligence, batch A)
--
-- Until now the product could say who bought and what they paid. It could not say
-- who ASKED and never bought, when anyone first showed interest, when a unit stopped
-- being available, or when a reservation was cancelled or completed: no stage was
-- ever timestamped, and the only statuses were the latest ones. A conversion rate
-- cannot be built on that without inventing history. This migration starts keeping
-- it. It computes nothing and predicts nothing (batch B reads it).
--
-- ── WHAT THIS ADDS ─────────────────────────────────────────────────────────
--   1. re_inquiries              one row per person's interest in a project: who, where
--                                it came from, who it is assigned to, and the staff
--                                attestation that the person was given the privacy
--                                notice. No free text on it, on purpose.
--   2. re_inquiry_stage_events   when each RECORDED stage was entered (inquiry,
--                                qualified, inspection) or the inquiry was lost, with
--                                a coded loss reason and objection so the evidence a
--                                later diagnosis needs starts accumulating now. One
--                                live event per stage per inquiry (a unique index), so
--                                a double click cannot count twice. Voided, never edited.
--                                The inquiry's own status / current_stage / last_stage_at
--                                are DERIVED from these events by a trigger and cannot
--                                drift from them.
--   3. re_unit_status_events     every change of a unit's status, soft-delete and
--      re_reservation_status_events   restore, written by a DATABASE trigger so no code
--                                path (the status route, an outright sale paying off, an
--                                undo, a restore, an import, an erasure releasing a unit)
--                                can forget to. History BEGINS at this migration:
--                                every existing row gets one 'backfill' row stamped now,
--                                meaning "known to be in this state from here on" and
--                                nothing about how long it had been. Nothing is invented.
--   4. re_reservations.inquiry_id   the inquiry a reservation came from. This link is
--                                what makes a conversion rate a COHORT (of the people who
--                                asked in March, how many reserved) instead of a division
--                                of two unrelated monthly totals.
--      re_reservations.created_via  'app' | 'import' | 'unknown'. A history import writes
--                                created_at = the import time and no rep, so its rows look
--                                like a rush of sales on one day; this lets a metric leave
--                                them out. Existing rows are 'app' only where the audit log
--                                has the reservation.created entry the app writes, and
--                                'unknown' otherwise — never guessed to be an import.
--   5. re_org_settings.funnel_stage_config   per-workspace stage names and which of the
--                                two optional stages are switched on.
--   6. NDPR. A prospect has no contract behind their data. Inquiry rows and their stage
--      history are DELETED by hard delete and by partial erasure (they are a sales
--      profile, not a financial record — the same call migrations/106 made for payment
--      stress), the preview counts them, and the workspace wipe names them. The five
--      functions below are replaced for that, each starting from its LATEST definition
--      (see "THE REPLACED FUNCTIONS").
--
-- ── WHAT IS NOT STORED ─────────────────────────────────────────────────────
-- The three later stages (reservation, initial payment, completed sale) are NOT
-- copied into re_inquiry_stage_events. The reservation, its payments and its status
-- already say whether they happened; a copy would go on saying so after a
-- cancellation or a void. They are read from those records.
--
-- ── PROTECTION ─────────────────────────────────────────────────────────────
-- re_inquiries and re_inquiry_stage_events are APPEND-ONLY: service_role may insert,
-- select and update (a void is an update) and may not delete or truncate. The two
-- status-event tables are IMMUTABLE: select and insert only. Every revoke is verified
-- with has_table_privilege afterwards and the migration raises, changing nothing, if it
-- did not take. The erasure and wipe functions are SECURITY DEFINER and are how rows
-- here are ever removed. An event row's facts cannot be edited even with UPDATE
-- (trigger), and may only change organization_id under the workspace-move flag that
-- migrations/111 introduced.
--
-- A new table must be classified (src/config/appendOnlyTables.js and the list in
-- src/test/schema.test.js); the workspace move (111) finds these by itself, since it
-- reads the catalogue for organization_id.
--
-- Safe to re-run.
-- ============================================================

-- ── 1. re_inquiries ─────────────────────────────────────────────────────────
create table if not exists re_inquiries (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null,
  -- The person. Deleting them (erasure) deletes their inquiries.
  customer_id uuid not null references re_customers(id) on delete cascade,
  project_id uuid references re_projects(id) on delete set null,
  -- What they are looking for, when they said. Both optional.
  interest_unit_type text,
  interest_bedrooms integer check (interest_bedrooms is null or interest_bedrooms >= 0),
  source text check (source is null or source in (
    'referral', 'instagram', 'facebook', 'whatsapp', 'website', 'walk_in', 'event', 'agent', 'other'
  )),
  -- A re_sales_reps id, NOT a users id (the same trap CLAUDE.md warns of for reservations).
  assigned_rep_id uuid references re_sales_reps(id) on delete set null,
  created_by_user_id uuid references users(id) on delete set null,
  -- When they first asked. Staff may date it up to 30 days back; the service enforces
  -- that, the database only refuses a date in the future.
  inquired_at timestamptz not null default now(),
  -- DERIVED from the stage events by trigger (below). Never written by the application.
  status text not null default 'open' check (status in ('open', 'lost')),
  current_stage text not null default 'inquiry' check (current_stage in ('inquiry', 'qualified', 'inspection')),
  last_stage_at timestamptz not null default now(),
  -- NDPR: the staff member attests the person was told how their details are used.
  -- Not a consent, and not a legal determination of what the lawful basis is.
  notice_given_at timestamptz not null,
  notice_given_by_user_id uuid references users(id) on delete set null,
  created_at timestamptz not null default now(),
  voided_at timestamptz,
  void_reason text check (void_reason is null or void_reason in ('entered_in_error', 'duplicate', 'wrong_stage', 'wrong_date')),
  voided_by_user_id uuid references users(id) on delete set null,
  constraint re_inquiries_void_pair check ((voided_at is null) = (void_reason is null)),
  constraint re_inquiries_not_future check (inquired_at <= created_at + interval '5 minutes')
);

-- One open, live inquiry per person per project (a null project counts as one project).
create unique index if not exists uniq_re_inquiries_open_per_project
  on re_inquiries (customer_id, coalesce(project_id, '00000000-0000-0000-0000-000000000000'::uuid))
  where status = 'open' and voided_at is null;
create index if not exists idx_re_inquiries_org_status on re_inquiries (organization_id, status, inquired_at desc);
create index if not exists idx_re_inquiries_customer on re_inquiries (customer_id);
create index if not exists idx_re_inquiries_rep on re_inquiries (assigned_rep_id) where assigned_rep_id is not null;
create index if not exists idx_re_inquiries_org_project on re_inquiries (organization_id, project_id);

-- ── 2. re_inquiry_stage_events ──────────────────────────────────────────────
create table if not exists re_inquiry_stage_events (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null,
  inquiry_id uuid not null references re_inquiries(id) on delete cascade,
  stage_key text not null check (stage_key in ('inquiry', 'qualified', 'inspection', 'lost')),
  -- When it happened (staff may date it up to 30 days back) versus when it was written down.
  entered_at timestamptz not null,
  recorded_at timestamptz not null default now(),
  recorded_by_user_id uuid references users(id) on delete set null,
  source text not null default 'staff' check (source in ('staff', 'system', 'backfill')),
  -- Codes, not text: countable later, and nothing personal in a row that is never removed.
  loss_reason text check (loss_reason is null or loss_reason in (
    'price_too_high', 'financing_unavailable', 'chose_competitor', 'location', 'not_ready',
    'unreachable', 'unit_unavailable', 'no_longer_interested', 'other'
  )),
  objection text check (objection is null or objection in (
    'price', 'payment_plan', 'location', 'trust_developer', 'title_documents', 'timing',
    'competitor', 'financing', 'other'
  )),
  voided_at timestamptz,
  void_reason text check (void_reason is null or void_reason in ('entered_in_error', 'duplicate', 'wrong_stage', 'wrong_date')),
  voided_by_user_id uuid references users(id) on delete set null,
  constraint re_inquiry_stage_lost_has_reason check ((stage_key = 'lost') = (loss_reason is not null)),
  constraint re_inquiry_stage_void_pair check ((voided_at is null) = (void_reason is null)),
  constraint re_inquiry_stage_not_future check (entered_at <= recorded_at + interval '5 minutes')
);

-- One LIVE event per stage per inquiry: a replayed click, a retry or two staff members
-- pressing the same button cannot count an inquiry twice. A voided one steps aside, so
-- a wrong entry can be corrected by voiding it and entering the right one.
create unique index if not exists uniq_re_inquiry_stage_live
  on re_inquiry_stage_events (inquiry_id, stage_key) where voided_at is null;
create index if not exists idx_re_inquiry_stage_org on re_inquiry_stage_events (organization_id, stage_key, entered_at);

-- ── 3. Unit and reservation status history ──────────────────────────────────
create table if not exists re_unit_status_events (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null,
  unit_id uuid not null references re_units(id) on delete cascade,
  change_kind text not null check (change_kind in ('status', 'deleted', 'restored')),
  from_status text,
  to_status text,
  changed_at timestamptz not null default now(),
  source text not null default 'trigger' check (source in ('trigger', 'backfill'))
);
create index if not exists idx_re_unit_status_events_unit on re_unit_status_events (unit_id, changed_at);
create index if not exists idx_re_unit_status_events_org on re_unit_status_events (organization_id, changed_at);

create table if not exists re_reservation_status_events (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null,
  reservation_id uuid not null references re_reservations(id) on delete cascade,
  change_kind text not null check (change_kind in ('status', 'deleted', 'restored')),
  from_status text,
  to_status text,
  changed_at timestamptz not null default now(),
  source text not null default 'trigger' check (source in ('trigger', 'backfill'))
);
create index if not exists idx_re_reservation_status_events_res on re_reservation_status_events (reservation_id, changed_at);
create index if not exists idx_re_reservation_status_events_org on re_reservation_status_events (organization_id, changed_at);

-- Two changes in one transaction share a changed_at (now() is the transaction's start),
-- so "what was this unit's status at time T" needs a deterministic order underneath it.
-- seq is that order: read history by (changed_at, seq), never by the random uuid id.
alter table re_unit_status_events add column if not exists seq bigint generated always as identity;
alter table re_reservation_status_events add column if not exists seq bigint generated always as identity;

-- ── 4. The reservation's link to its inquiry, and where it came from ───────
alter table re_reservations add column if not exists inquiry_id uuid references re_inquiries(id) on delete set null;
create index if not exists idx_re_reservations_inquiry on re_reservations (inquiry_id) where inquiry_id is not null;

-- created_via is added and backfilled ONCE. Re-running this file must not reclassify a
-- reservation a later release marked 'import', which a bare UPDATE here would do.
do $$
begin
  if not exists (select 1 from information_schema.columns
                  where table_schema = current_schema() and table_name = 're_reservations' and column_name = 'created_via') then
    alter table re_reservations add column created_via text not null default 'app'
      check (created_via in ('app', 'import', 'unknown'));
    -- The app writes a reservation.created audit entry for every reservation it creates;
    -- the history import writes none. Absence proves nothing (the audit write is
    -- best-effort), so it is 'unknown', never 'import'.
    update re_reservations r set created_via = 'unknown'
     where not exists (select 1 from re_audit_log a
                        where a.entity_id = r.id and a.action = 'reservation.created');
  end if;
end $$;

-- ── 5. Per-workspace stage names ────────────────────────────────────────────
alter table re_org_settings add column if not exists funnel_stage_config jsonb not null default '{}'::jsonb;

-- ── 6. Guards and derivations ───────────────────────────────────────────────
-- An inquiry's customer, project and rep belong to the same workspace as the inquiry.
-- Not fired by a change of organization_id alone, so the workspace move is unaffected.
create or replace function re_inquiry_guard()
returns trigger
language plpgsql
as $$
begin
  perform 1 from re_customers where id = new.customer_id and organization_id = new.organization_id;
  if not found then raise exception 'INQUIRY_CUSTOMER_NOT_IN_ORG' using errcode = 'P0001'; end if;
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
drop trigger if exists trg_re_inquiry_guard on re_inquiries;
create trigger trg_re_inquiry_guard
  before insert or update of customer_id, project_id, assigned_rep_id on re_inquiries
  for each row execute function re_inquiry_guard();

-- The first stage event, written with the inquiry itself so the two cannot disagree.
create or replace function re_inquiry_first_event()
returns trigger
language plpgsql
as $$
begin
  insert into re_inquiry_stage_events (organization_id, inquiry_id, stage_key, entered_at, recorded_by_user_id, source)
  values (new.organization_id, new.id, 'inquiry', new.inquired_at, new.created_by_user_id, 'staff');
  return new;
end;
$$;
drop trigger if exists trg_re_inquiry_first_event on re_inquiries;
create trigger trg_re_inquiry_first_event
  after insert on re_inquiries
  for each row execute function re_inquiry_first_event();

-- A stage event belongs to an inquiry in the same workspace; its facts never change
-- (only a void is written); and organization_id changes only under the workspace move.
-- One thing is allowed to change a person's reference: deleting that person. The foreign
-- keys are ON DELETE SET NULL, and the database's own SET NULL is an UPDATE this guard
-- sees, so a reference may become NULL, and only NULL, once the user it named is gone.
-- (A hand-written UPDATE that nulls it while the user still exists is still refused.)
create or replace function re_inquiry_event_guard()
returns trigger
language plpgsql
as $$
declare
  v_moving boolean := coalesce(current_setting('archta.workspace_move', true), '') = 'on';
  v_recorder_gone boolean;
  v_voider_gone boolean;
begin
  if tg_op = 'INSERT' then
    perform 1 from re_inquiries where id = new.inquiry_id and organization_id = new.organization_id;
    if not found then raise exception 'INQUIRY_EVENT_NOT_IN_ORG' using errcode = 'P0001'; end if;
    return new;
  end if;

  if new.organization_id is distinct from old.organization_id then
    if not v_moving then raise exception 'INQUIRY_EVENT_IMMUTABLE' using errcode = 'P0001'; end if;
    perform 1 from re_inquiries where id = new.inquiry_id and organization_id = new.organization_id;
    if not found then raise exception 'INQUIRY_EVENT_NOT_IN_ORG' using errcode = 'P0001'; end if;
  end if;

  v_recorder_gone := old.recorded_by_user_id is not null and new.recorded_by_user_id is null
    and not exists (select 1 from users where id = old.recorded_by_user_id);
  v_voider_gone := old.voided_by_user_id is not null and new.voided_by_user_id is null
    and not exists (select 1 from users where id = old.voided_by_user_id);

  if new.inquiry_id is distinct from old.inquiry_id
     or new.stage_key is distinct from old.stage_key
     or new.entered_at is distinct from old.entered_at
     or new.recorded_at is distinct from old.recorded_at
     or (new.recorded_by_user_id is distinct from old.recorded_by_user_id and not v_recorder_gone)
     or new.source is distinct from old.source
     or new.loss_reason is distinct from old.loss_reason
     or new.objection is distinct from old.objection then
    raise exception 'INQUIRY_EVENT_IMMUTABLE' using errcode = 'P0001';
  end if;

  if old.voided_at is not null and (
       new.voided_at is distinct from old.voided_at
       or new.void_reason is distinct from old.void_reason
       or (new.voided_by_user_id is distinct from old.voided_by_user_id and not v_voider_gone)) then
    raise exception 'INQUIRY_EVENT_ALREADY_VOIDED' using errcode = 'P0001';
  end if;
  return new;
end;
$$;
drop trigger if exists trg_re_inquiry_event_guard on re_inquiry_stage_events;
create trigger trg_re_inquiry_event_guard
  before insert or update on re_inquiry_stage_events
  for each row execute function re_inquiry_event_guard();

-- The inquiry's status, stage and last-stage time are whatever its LIVE events say.
create or replace function re_inquiry_refresh_pointer()
returns trigger
language plpgsql
as $$
declare
  v_id uuid := coalesce(new.inquiry_id, old.inquiry_id);
begin
  update re_inquiries i
     set status = case when exists (
           select 1 from re_inquiry_stage_events e
            where e.inquiry_id = i.id and e.voided_at is null and e.stage_key = 'lost') then 'lost' else 'open' end,
         current_stage = coalesce((
           select e.stage_key from re_inquiry_stage_events e
            where e.inquiry_id = i.id and e.voided_at is null and e.stage_key <> 'lost'
            order by case e.stage_key when 'inspection' then 3 when 'qualified' then 2 else 1 end desc
            limit 1), 'inquiry'),
         last_stage_at = coalesce((
           select max(e.entered_at) from re_inquiry_stage_events e
            where e.inquiry_id = i.id and e.voided_at is null), i.inquired_at)
   where i.id = v_id;
  return null;
end;
$$;
drop trigger if exists trg_re_inquiry_refresh_pointer on re_inquiry_stage_events;
create trigger trg_re_inquiry_refresh_pointer
  after insert or update of voided_at on re_inquiry_stage_events
  for each row execute function re_inquiry_refresh_pointer();

-- A reservation's inquiry is the same person's, in the same workspace, and not voided.
-- Only fired when inquiry_id is written, so the erasure's SET NULL and the workspace
-- move are unaffected.
create or replace function re_reservation_inquiry_guard()
returns trigger
language plpgsql
as $$
begin
  if new.inquiry_id is null then return new; end if;
  perform 1 from re_inquiries i
   where i.id = new.inquiry_id and i.organization_id = new.organization_id
     and i.customer_id = new.customer_id and i.voided_at is null;
  if not found then raise exception 'RESERVATION_INQUIRY_MISMATCH' using errcode = 'P0001'; end if;
  return new;
end;
$$;
drop trigger if exists trg_re_reservation_inquiry_guard on re_reservations;
create trigger trg_re_reservation_inquiry_guard
  before insert or update of inquiry_id on re_reservations
  for each row execute function re_reservation_inquiry_guard();

-- ── 7. Status history, written by the database ─────────────────────────────
-- SECURITY DEFINER so the insert does not depend on who changed the row (an erasure
-- function releasing a unit runs as the owner). search_path pinned.
create or replace function re_unit_status_event_fn()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if tg_op = 'INSERT' then
    insert into re_unit_status_events (organization_id, unit_id, change_kind, from_status, to_status)
    values (new.organization_id, new.id, 'status', null, new.status);
    return new;
  end if;
  if new.status is distinct from old.status then
    insert into re_unit_status_events (organization_id, unit_id, change_kind, from_status, to_status)
    values (new.organization_id, new.id, 'status', old.status, new.status);
  end if;
  if old.deleted_at is null and new.deleted_at is not null then
    insert into re_unit_status_events (organization_id, unit_id, change_kind, from_status, to_status)
    values (new.organization_id, new.id, 'deleted', old.status, new.status);
  elsif old.deleted_at is not null and new.deleted_at is null then
    insert into re_unit_status_events (organization_id, unit_id, change_kind, from_status, to_status)
    values (new.organization_id, new.id, 'restored', old.status, new.status);
  end if;
  return new;
end;
$$;
drop trigger if exists trg_re_unit_status_ins on re_units;
create trigger trg_re_unit_status_ins
  after insert on re_units
  for each row execute function re_unit_status_event_fn();
drop trigger if exists trg_re_unit_status_upd on re_units;
create trigger trg_re_unit_status_upd
  after update of status, deleted_at on re_units
  for each row
  when (old.status is distinct from new.status or old.deleted_at is distinct from new.deleted_at)
  execute function re_unit_status_event_fn();

create or replace function re_reservation_status_event_fn()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if tg_op = 'INSERT' then
    insert into re_reservation_status_events (organization_id, reservation_id, change_kind, from_status, to_status)
    values (new.organization_id, new.id, 'status', null, new.status);
    return new;
  end if;
  if new.status is distinct from old.status then
    insert into re_reservation_status_events (organization_id, reservation_id, change_kind, from_status, to_status)
    values (new.organization_id, new.id, 'status', old.status, new.status);
  end if;
  if old.deleted_at is null and new.deleted_at is not null then
    insert into re_reservation_status_events (organization_id, reservation_id, change_kind, from_status, to_status)
    values (new.organization_id, new.id, 'deleted', old.status, new.status);
  elsif old.deleted_at is not null and new.deleted_at is null then
    insert into re_reservation_status_events (organization_id, reservation_id, change_kind, from_status, to_status)
    values (new.organization_id, new.id, 'restored', old.status, new.status);
  end if;
  return new;
end;
$$;
drop trigger if exists trg_re_reservation_status_ins on re_reservations;
create trigger trg_re_reservation_status_ins
  after insert on re_reservations
  for each row execute function re_reservation_status_event_fn();
drop trigger if exists trg_re_reservation_status_upd on re_reservations;
create trigger trg_re_reservation_status_upd
  after update of status, deleted_at on re_reservations
  for each row
  when (old.status is distinct from new.status or old.deleted_at is distinct from new.deleted_at)
  execute function re_reservation_status_event_fn();

-- The honest backfill: one row per existing live row, stamped now, source 'backfill'.
-- It says "this is the state we first saw", not when it began.
insert into re_unit_status_events (organization_id, unit_id, change_kind, from_status, to_status, changed_at, source)
select u.organization_id, u.id, 'status', null, u.status, now(), 'backfill'
  from re_units u
 where u.deleted_at is null
   and not exists (select 1 from re_unit_status_events e where e.unit_id = u.id);

insert into re_reservation_status_events (organization_id, reservation_id, change_kind, from_status, to_status, changed_at, source)
select r.organization_id, r.id, 'status', null, r.status, now(), 'backfill'
  from re_reservations r
 where r.deleted_at is null
   and not exists (select 1 from re_reservation_status_events e where e.reservation_id = r.id);

-- ── 8. Privileges ───────────────────────────────────────────────────────────
alter table re_inquiries enable row level security;
alter table re_inquiry_stage_events enable row level security;
alter table re_unit_status_events enable row level security;
alter table re_reservation_status_events enable row level security;

do $$
declare
  t text;
  r text;
  p text;
  -- UPDATE stays (a void is an update); DELETE and TRUNCATE go.
  append_only text[] := array['re_inquiries', 're_inquiry_stage_events'];
  -- Facts written by a trigger: no UPDATE either.
  immutable text[] := array['re_unit_status_events', 're_reservation_status_events'];
begin
  if not exists (select 1 from pg_roles where rolname = 'service_role') then
    raise notice 'service_role absent — not a Supabase database, skipping grants';
    return;
  end if;

  -- A GRANT only adds, and on Supabase the platform's default privileges have already given
  -- service_role everything on a new public table, so each restriction is an explicit
  -- REVOKE and is verified below against the database itself.
  grant select, insert, update on public.re_inquiries to service_role;
  grant select, insert, update on public.re_inquiry_stage_events to service_role;
  grant select, insert on public.re_unit_status_events to service_role;
  grant select, insert on public.re_reservation_status_events to service_role;

  foreach t in array append_only || immutable loop
    execute format('revoke all on public.%I from anon, authenticated', t);
    execute format('revoke delete, truncate on public.%I from service_role, anon, authenticated, PUBLIC', t);
  end loop;
  foreach t in array immutable loop
    execute format('revoke update on public.%I from service_role, anon, authenticated, PUBLIC', t);
  end loop;

  -- Verify against the database, not against what the REVOKE was meant to do.
  foreach t in array append_only || immutable loop
    foreach r in array array['service_role', 'anon', 'authenticated'] loop
      if not exists (select 1 from pg_roles where rolname = r) then continue; end if;
      foreach p in array array['DELETE', 'TRUNCATE'] loop
        if has_table_privilege(r, 'public.' || t, p) then
          raise exception 'migration 113: % still holds % on public.% after the revoke — the privilege is inherited through a role membership or was granted by another role. Nothing was changed. Inspect pg_class.relacl and pg_auth_members.', r, p, t;
        end if;
      end loop;
    end loop;
    foreach r in array array['anon', 'authenticated'] loop
      if not exists (select 1 from pg_roles where rolname = r) then continue; end if;
      if has_table_privilege(r, 'public.' || t, 'SELECT') or has_table_privilege(r, 'public.' || t, 'INSERT') then
        raise exception 'migration 113: % can read or write public.% — the browser key must reach nothing here. Nothing was changed.', r, t;
      end if;
    end loop;
    if not has_table_privilege('service_role', 'public.' || t, 'SELECT') or not has_table_privilege('service_role', 'public.' || t, 'INSERT') then
      raise exception 'migration 113: service_role cannot select and insert public.% — the application would fail. Nothing was changed.', t;
    end if;
  end loop;
  foreach t in array immutable loop
    foreach r in array array['service_role', 'anon', 'authenticated'] loop
      if not exists (select 1 from pg_roles where rolname = r) then continue; end if;
      if has_table_privilege(r, 'public.' || t, 'UPDATE') then
        raise exception 'migration 113: % still holds UPDATE on public.% after the revoke. Nothing was changed.', r, t;
      end if;
    end loop;
  end loop;
  foreach t in array append_only loop
    if not has_table_privilege('service_role', 'public.' || t, 'UPDATE') then
      raise exception 'migration 113: service_role lost UPDATE on public.% — a void could not be written. Nothing was changed.', t;
    end if;
  end loop;

  -- 107 and 112's tables must be exactly as they were: nothing here may have loosened them.
  foreach t in array array['re_audit_log', 're_payments', 're_decision_ledger', 're_action_outcomes', 're_forecast_snapshots'] loop
    foreach p in array array['DELETE', 'TRUNCATE'] loop
      if has_table_privilege('service_role', 'public.' || t, p) then
        raise exception 'migration 113: service_role holds % on public.% — migration 107 has not taken effect. Nothing was changed. Apply 107 first.', p, t;
      end if;
    end loop;
  end loop;
end $$;

-- ── THE REPLACED FUNCTIONS ──────────────────────────────────────────────────
-- Each starts from the LATEST definition in migrations/096–112, found by searching every
-- file for the function's name (not by remembering which file changed it last):
--   admin_wipe_organization      106   (039 → 100 → 106)
--   re_erase_buyer_partial       106   (100 → 106)
--   re_buyer_scrub_preview       106   (100 → 106)
--   re_hard_delete_buyer         100   (never changed since)
--   re_buyer_scrub               100   NOT replaced: an inquiry holds no free text
--   re_anonymise_buyer           102   NOT replaced: nothing here holds a name once the
--                                      buyer's own row is anonymised
--   re_buyer_erasure_footprint   100   NOT replaced: inquiries are not a financial record
--   re_escrow_release_guard      111   not touched by this migration
-- Only the lines marked "113:" differ from those definitions. schema.test.js compares
-- the tables each one touches before and after, and fails if one was dropped.

-- ============================================================
-- 1. admin_wipe_organization — 106's, plus the four tables above
-- ============================================================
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

-- ============================================================
-- 2. re_buyer_scrub_preview — 106's, plus the two counts
-- ============================================================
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
  inquiry_events integer;
begin
  begin
    counts := re_buyer_scrub(p_org, p_customer);
    select count(*) into snapshots from re_payment_stress_snapshots
     where organization_id = p_org and customer_id = p_customer;
    counts := counts || jsonb_build_object('payment_stress_snapshots', snapshots);
    -- 113
    select count(*) into inquiries from re_inquiries where organization_id = p_org and customer_id = p_customer;
    select count(*) into inquiry_events from re_inquiry_stage_events e
     where e.organization_id = p_org and e.inquiry_id in (select id from re_inquiries where customer_id = p_customer and organization_id = p_org);
    counts := counts || jsonb_build_object('inquiries', inquiries, 'inquiry_stage_events', inquiry_events);
    raise exception 'dry run' using errcode = 'P0900';
  exception when sqlstate 'P0900' then
    null;  -- local variables survive the rollback; the table changes do not
  end;
  return counts;
end;
$$;

-- ============================================================
-- 3. re_erase_buyer_partial — 106's, plus deleting the buyer's inquiries
-- ============================================================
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

  -- 113: a prospect's sales profile (where they came from, who worked them, why they
  -- were lost), not a financial record. Stage events go with their inquiry (cascade);
  -- a reservation they led to keeps its row and loses only the link (ON DELETE SET NULL).
  select count(*) into n from re_inquiry_stage_events e
   where e.organization_id = p_org and e.inquiry_id in (select id from re_inquiries where customer_id = p_customer and organization_id = p_org);
  scrub := scrub || jsonb_build_object('inquiry_stage_events', n);
  delete from re_inquiries where customer_id = p_customer and organization_id = p_org;
  get diagnostics n = row_count;
  scrub := scrub || jsonb_build_object('inquiries', n);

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

-- ============================================================
-- 4. re_hard_delete_buyer — 100's, plus deleting the buyer's inquiries
-- ============================================================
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

  -- 113: the prospect's inquiries (their stage events cascade). Before the reservations
  -- so a reservation's link is gone with them, not left to a SET NULL on a row about to
  -- be deleted anyway.
  delete from re_inquiries where customer_id = p_customer and organization_id = p_org;
  get diagnostics n_inq = row_count;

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
      're_agent_actions', n_actions, 're_inquiries', n_inq, 'units_released', released),
    'footprint', fp
  );
end;
$$;

-- create or replace keeps each function's privileges; they are re-asserted and
-- checked against the database anyway, because the entry points are SECURITY DEFINER
-- and must be reachable by service_role and by nobody a browser holds a key for.
do $$
declare
  f text;
  r text;
begin
  if not exists (select 1 from pg_roles where rolname = 'service_role') then
    raise notice 'service_role absent — not a Supabase database, skipping grants';
    return;
  end if;

  foreach f in array array[
    're_buyer_scrub_preview(uuid, uuid)',
    're_erase_buyer_partial(uuid, uuid, date)',
    're_hard_delete_buyer(uuid, uuid)',
    'admin_wipe_organization(uuid)'
  ] loop
    execute format('revoke all on function public.%s from public, anon, authenticated', f);
    execute format('grant execute on function public.%s to service_role', f);
    if not has_function_privilege('service_role', 'public.' || f, 'EXECUTE') then
      raise exception 'migration 113: service_role cannot execute %', f;
    end if;
    foreach r in array array['anon', 'authenticated'] loop
      if not exists (select 1 from pg_roles where rolname = r) then continue; end if;
      if has_function_privilege(r, 'public.' || f, 'EXECUTE') then
        raise exception 'migration 113: % can execute % — it must be reachable by service_role only. Nothing was changed.', r, f;
      end if;
    end loop;
  end loop;
end $$;

-- Self-registers in the migrations ledger (migrations/082).
insert into schema_migrations (filename) values ('113_sales_funnel_foundation.sql')
  on conflict (filename) do nothing;
