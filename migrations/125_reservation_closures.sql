-- ============================================================
-- CLOSING A RESERVATION THAT HAS MONEY ON IT (pre-pilot audit C1-M8)
--
-- Until now any seller — a Sales Executive included — could move a reservation
-- to "cancelled" or "completed" with one PATCH, whatever had been paid. A
-- cancellation frees the unit; a completion marks it sold. With a buyer's money
-- on the reservation, either one is a decision about that money: was it
-- refunded, kept, moved to another unit? Nobody was asked, and nothing recorded
-- the answer.
--
-- The ruling: once ANY money is recorded on a reservation, a Sales Executive
-- can no longer cancel or complete it. Only an owner or a sales director can,
-- and only by stating an outcome — refunded, forfeited or transferred — and a
-- reason. Archta records the outcome; it never moves money. No refund is made
-- by this or by anything else in the product.
--
--   re_reservation_money(org, reservation)
--       The ONE definition of "money recorded on this reservation", used by the
--       status change below and by the API's pre-check (GET
--       /reservations/:id/closure-check), so the screen and the rule cannot
--       disagree. In kobo arithmetic, returned as naira:
--         money_recorded      every live (not voided, not deleted) payment on any
--                             of the reservation's plans — superseded ones too,
--                             the money still arrived — except credit moved from
--                             another payment ON THIS SAME reservation (already
--                             counted once at its source). Credit moved in from
--                             the same buyer's OTHER reservation counts here.
--         escrow_held         every live escrow holding on the reservation
--                             (migrations/096): money the buyer paid into a
--                             third party's custody. Reported apart, never added
--                             to money_recorded — a holding may point at a
--                             payment that is the same money.
--         balance_outstanding what the active plan still says is owed (non-waived
--                             installments, floored at zero each) — the 094
--                             definition.
--
--   re_change_reservation_status(org, reservation, to_status, may_close_with_money,
--                                outcome, reason, actor)
--       The whole status change in ONE transaction, under the same per-reservation
--       advisory lock the payment functions take (094, 104) — so a payment being
--       recorded and a cancellation cannot interleave: whichever runs second sees
--       the other's committed result. It:
--         1. refuses a closing move (to cancelled/completed) or a re-opening move
--            (from cancelled/completed) when money is recorded and the caller may
--            not (may_close_with_money is the API's permission answer,
--            reservations.closeWithMoney — owner and sales director only);
--         2. for a closing move with money: requires a reason (10–1000 characters)
--            and, for a cancellation, an outcome;
--         3. changes the reservation, then the unit, exactly as the route did
--            (cancelled → available; completed → sold, or available for a rental;
--            otherwise reserved);
--         4. writes the closure record when money was recorded.
--       Moving to the status a reservation already has changes nothing and
--       touches no unit (it used to set the unit "available" again on a repeated
--       cancel, even when another reservation had taken the unit since).
--
--   re_reservation_closures
--       One row per closing move made with money recorded: from, to, outcome
--       (cancellations only), reason, the three figures as they stood, who, when.
--       Written once: service_role may select and insert, nothing else. A second
--       close after a re-open is a second row.
--
-- Errors (SQLSTATE P0001 unless stated), read by routes/reservations.js:
--   STATUS_INVALID           to_status is not one of the four
--   RESERVATION_NOT_FOUND    (P0002) no live reservation with that id in that org
--   CLOSE_NEEDS_DIRECTOR     money recorded and the caller may not close/re-open;
--                            DETAIL carries money_recorded|escrow_held in kobo
--   CLOSE_REASON_REQUIRED    closing with money and no 10-character reason
--   CLOSE_OUTCOME_REQUIRED   cancelling with money and no valid outcome
--   23505                    the one-live-reservation-per-unit index, as before
--
-- Deleting the reservation deletes its closures through the foreign key (a
-- referential action runs as the table's owner, so the revoke does not stand in
-- its way); the workspace wipe and the buyer hard-delete rely on that, and so
-- does the wipe guard in schema.test.js.
--
-- Contains free text (reason) that a person may type a buyer's name into. The
-- erasure scrub must clear it — added in the erasure batch (D), which replaces
-- the erasure functions and must run after this migration.
--
-- Safe to re-run.
-- ============================================================

create table if not exists re_reservation_closures (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null,
  reservation_id uuid not null references re_reservations(id) on delete cascade,
  from_status text not null check (from_status in ('reserved', 'confirmed', 'cancelled', 'completed')),
  to_status text not null check (to_status in ('cancelled', 'completed')),
  outcome text check (outcome in ('refunded', 'forfeited', 'transferred')),
  reason text not null,
  money_recorded numeric(14,2) not null default 0 check (money_recorded >= 0),
  escrow_held numeric(14,2) not null default 0 check (escrow_held >= 0),
  balance_outstanding numeric(14,2) not null default 0 check (balance_outstanding >= 0),
  closed_by uuid references users(id) on delete set null,
  closed_at timestamptz not null default now(),
  constraint re_reservation_closure_changes_status check (from_status <> to_status),
  constraint re_reservation_closure_outcome_matches check ((to_status = 'cancelled') = (outcome is not null)),
  constraint re_reservation_closure_reason_length check (char_length(btrim(reason)) between 10 and 1000),
  constraint re_reservation_closure_has_money check (money_recorded > 0 or escrow_held > 0)
);

create index if not exists idx_re_reservation_closures_res
  on re_reservation_closures (reservation_id, closed_at desc);
create index if not exists idx_re_reservation_closures_org
  on re_reservation_closures (organization_id, closed_at desc);

alter table re_reservation_closures enable row level security;

-- ── The one definition of "money recorded on this reservation" ──────────────
create or replace function re_reservation_money(p_org_id uuid, p_reservation_id uuid)
returns table (money_recorded numeric, escrow_held numeric, balance_outstanding numeric)
language plpgsql
stable
as $$
declare
  v_money_kobo   bigint;
  v_escrow_kobo  bigint := 0;
  v_balance_kobo bigint;
begin
  select coalesce(sum(round(pm.amount * 100)), 0)::bigint
    into v_money_kobo
    from re_payments pm
    join re_installment_schedule s on s.id = pm.schedule_id
    join re_installment_plans p on p.id = s.plan_id
   where p.reservation_id = p_reservation_id
     and pm.organization_id = p_org_id
     and pm.voided_at is null
     and pm.deleted_at is null
     and not exists (
       select 1
         from re_payments src
         join re_installment_schedule ss on ss.id = src.schedule_id
         join re_installment_plans sp on sp.id = ss.plan_id
        where src.id = pm.reallocated_from_payment_id
          and sp.reservation_id = p_reservation_id
     );

  -- Escrow tracking is migrations/096; read dynamically so this function works
  -- (reporting no escrow) on a database that has not run it.
  if to_regclass('public.re_escrow_holdings') is not null then
    execute 'select coalesce(sum(round(h.amount_held * 100)), 0)::bigint
               from re_escrow_holdings h
              where h.reservation_id = $1 and h.organization_id = $2 and h.deleted_at is null'
      into v_escrow_kobo
      using p_reservation_id, p_org_id;
  end if;

  select coalesce(sum(greatest(0, round(s.amount_due * 100)::bigint - paid.kobo)), 0)::bigint
    into v_balance_kobo
    from re_installment_schedule s
    join re_installment_plans p on p.id = s.plan_id
    cross join lateral (
      select coalesce(sum(round(x.amount * 100)), 0)::bigint as kobo
        from re_payments x
       where x.schedule_id = s.id
         and x.voided_at is null
         and x.deleted_at is null
    ) paid
   where p.reservation_id = p_reservation_id
     and p.organization_id = p_org_id
     and p.status = 'active'
     and p.deleted_at is null
     and s.status <> 'waived'
     and s.deleted_at is null;

  money_recorded := v_money_kobo / 100.0;
  escrow_held := v_escrow_kobo / 100.0;
  balance_outstanding := v_balance_kobo / 100.0;
  return next;
end;
$$;

-- ── The status change, locked, checked and recorded in one transaction ──────
create or replace function re_change_reservation_status(
  p_org_id               uuid,
  p_reservation_id       uuid,
  p_to_status            text,
  p_may_close_with_money boolean,
  p_outcome              text,
  p_reason               text,
  p_actor                uuid
)
returns jsonb
language plpgsql
as $$
declare
  v_res          re_reservations;
  v_from         text;
  v_money        record;
  v_has_money    boolean;
  v_closing      boolean;
  v_reopening    boolean;
  v_unit_status  text;
  v_outcome      text;
  v_reason       text := nullif(btrim(coalesce(p_reason, '')), '');
  v_closure_id   uuid;
begin
  if p_to_status is null or p_to_status not in ('reserved', 'confirmed', 'cancelled', 'completed') then
    raise exception 'STATUS_INVALID' using errcode = 'P0001';
  end if;

  -- Same key as re_record_manual_payment / re_record_paystack_payment: a payment
  -- on this reservation and this status change run one after the other.
  perform pg_advisory_xact_lock(hashtext('payment:' || p_reservation_id::text));

  select * into v_res
    from re_reservations
   where id = p_reservation_id
     and organization_id = p_org_id
     and deleted_at is null
   for update;
  if not found then
    raise exception 'RESERVATION_NOT_FOUND' using errcode = 'P0002';
  end if;
  v_from := v_res.status;

  select * into v_money from re_reservation_money(p_org_id, p_reservation_id);
  v_has_money := v_money.money_recorded > 0 or v_money.escrow_held > 0;

  -- Nothing to change: leave the reservation and, above all, the unit alone.
  if v_from = p_to_status then
    return jsonb_build_object(
      'changed', false, 'reservation', to_jsonb(v_res), 'from_status', v_from, 'unit_status', null,
      'money_recorded', v_money.money_recorded, 'escrow_held', v_money.escrow_held,
      'balance_outstanding', v_money.balance_outstanding, 'closure_id', null, 'outcome', null);
  end if;

  v_closing := p_to_status in ('cancelled', 'completed');
  v_reopening := v_from in ('cancelled', 'completed') and p_to_status in ('reserved', 'confirmed');

  if v_has_money and (v_closing or v_reopening) and not coalesce(p_may_close_with_money, false) then
    raise exception 'CLOSE_NEEDS_DIRECTOR'
      using errcode = 'P0001',
            detail = round(v_money.money_recorded * 100)::bigint::text || '|' || round(v_money.escrow_held * 100)::bigint::text;
  end if;

  if v_has_money and v_closing then
    if v_reason is null or char_length(v_reason) < 10 or char_length(v_reason) > 1000 then
      raise exception 'CLOSE_REASON_REQUIRED' using errcode = 'P0001';
    end if;
    if p_to_status = 'cancelled' then
      v_outcome := nullif(btrim(coalesce(p_outcome, '')), '');
      if v_outcome is null or v_outcome not in ('refunded', 'forfeited', 'transferred') then
        raise exception 'CLOSE_OUTCOME_REQUIRED' using errcode = 'P0001';
      end if;
    end if;
  end if;

  -- The one-live-reservation-per-unit index raises 23505 here, as it always did.
  update re_reservations
     set status = p_to_status
   where id = p_reservation_id
     and organization_id = p_org_id
  returning * into v_res;

  v_unit_status := case
    when p_to_status = 'cancelled' then 'available'
    when p_to_status = 'completed' then case when v_res.property_type = 'rental' then 'available' else 'sold' end
    else 'reserved'
  end;

  update re_units
     set status = v_unit_status
   where id = v_res.unit_id
     and organization_id = p_org_id;

  if v_has_money and v_closing then
    insert into re_reservation_closures (
      organization_id, reservation_id, from_status, to_status, outcome, reason,
      money_recorded, escrow_held, balance_outstanding, closed_by
    ) values (
      p_org_id, p_reservation_id, v_from, p_to_status, v_outcome, v_reason,
      v_money.money_recorded, v_money.escrow_held, v_money.balance_outstanding, p_actor
    )
    returning id into v_closure_id;
  end if;

  return jsonb_build_object(
    'changed', true, 'reservation', to_jsonb(v_res), 'from_status', v_from, 'unit_status', v_unit_status,
    'money_recorded', v_money.money_recorded, 'escrow_held', v_money.escrow_held,
    'balance_outstanding', v_money.balance_outstanding, 'closure_id', v_closure_id, 'outcome', v_outcome);
end;
$$;

-- ── Privileges, verified against the database ──────────────────────────────
do $$
declare
  t text := 're_reservation_closures';
  r text;
  p text;
  fns text[] := array[
    'public.re_reservation_money(uuid, uuid)',
    'public.re_change_reservation_status(uuid, uuid, text, boolean, text, text, uuid)'
  ];
  f text;
begin
  -- Postgres grants EXECUTE on a new function to PUBLIC; Supabase's defaults add
  -- anon and authenticated. Only the API (service_role) calls these.
  foreach f in array fns loop
    execute format('revoke execute on function %s from public', f);
    if exists (select 1 from pg_roles where rolname = 'anon') then
      execute format('revoke execute on function %s from anon', f);
    end if;
    if exists (select 1 from pg_roles where rolname = 'authenticated') then
      execute format('revoke execute on function %s from authenticated', f);
    end if;
  end loop;

  if not exists (select 1 from pg_roles where rolname = 'service_role') then
    raise notice 'service_role absent — not a Supabase database, skipping grants';
    return;
  end if;

  foreach f in array fns loop
    execute format('grant execute on function %s to service_role', f);
    if not has_function_privilege('service_role', f, 'EXECUTE') then
      raise exception 'migration 125: service_role cannot execute % — the application would fail. Nothing was changed.', f;
    end if;
    foreach r in array array['anon', 'authenticated'] loop
      if exists (select 1 from pg_roles where rolname = r) and has_function_privilege(r, f, 'EXECUTE') then
        raise exception 'migration 125: % can execute % — the browser key must reach nothing here. Nothing was changed.', r, f;
      end if;
    end loop;
  end loop;

  execute format('grant select, insert on public.%I to service_role', t);
  execute format('revoke all on public.%I from anon, authenticated, PUBLIC', t);
  -- A GRANT only adds, and the platform's default privileges have already given
  -- service_role everything on a new public table.
  execute format('revoke update, delete, truncate on public.%I from service_role', t);

  if not has_table_privilege('service_role', 'public.' || t, 'SELECT') or not has_table_privilege('service_role', 'public.' || t, 'INSERT') then
    raise exception 'migration 125: service_role cannot select and insert public.% — the application would fail. Nothing was changed.', t;
  end if;
  foreach p in array array['UPDATE', 'DELETE', 'TRUNCATE'] loop
    if has_table_privilege('service_role', 'public.' || t, p) then
      raise exception 'migration 125: service_role still holds % on public.% after the revoke. Nothing was changed.', p, t;
    end if;
  end loop;
  foreach r in array array['anon', 'authenticated'] loop
    if not exists (select 1 from pg_roles where rolname = r) then continue; end if;
    foreach p in array array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE'] loop
      if has_table_privilege(r, 'public.' || t, p) then
        raise exception 'migration 125: % holds % on public.% — the browser key must reach nothing here. Nothing was changed.', r, p, t;
      end if;
    end loop;
  end loop;

  -- The function updates these two as the API always did; make sure it still can.
  foreach t in array array['re_reservations', 're_units'] loop
    if not has_table_privilege('service_role', 'public.' || t, 'UPDATE') then
      raise exception 'migration 125: service_role lacks UPDATE on public.% — status changes would fail. Nothing was changed.', t;
    end if;
  end loop;
end $$;

-- Self-registers in the migrations ledger (migrations/082).
insert into schema_migrations (filename) values ('125_reservation_closures.sql')
  on conflict (filename) do nothing;
