-- ============================================================
-- THE DATE A MANUAL PAYMENT WAS RECEIVED (pre-pilot audit C1-M9)
--
-- A bank transfer is often recorded days after it arrived: somebody reads the
-- statement on Monday. Until now a manual payment's paid_at was the moment it
-- was typed in, and that is what the receipt prints as "Date Received", what the
-- credit score compares with the due date, what the monthly "collected" figures
-- bucket by, and what the reminders and the overdue sweep act on. A buyer who
-- paid on the due date was scored late because the office was slow.
--
-- The ruling: "Date received" defaults to today, is never in the future, and may
-- be up to 30 days back. Further back needs an owner or a sales director, and a
-- reason. The recording time is kept separately.
--
-- How:
--   re_payments.paid_at       becomes the date the money was received, for a
--                             manual payment recorded through this function: now()
--                             when received today, otherwise 12:00 Lagos on the day
--                             received (a time inside the day in every timezone, and
--                             before the 18:00 due cutoff, so a payment received ON
--                             the due date reads on time). Every reader of paid_at —
--                             receipt, credit score, reminders, monthly figures,
--                             statements, the portal — therefore uses the received
--                             date without being changed. A Paystack payment's
--                             paid_at was already Paystack's own time (104).
--   re_payments.created_at    unchanged: when the row was recorded. Already there
--                             (001), never written by the application.
--   re_payments.received_on   the Lagos date entered (NULL for Paystack payments,
--                             imports and every row from before this migration).
--   re_payments.received_reason  why a date more than 30 days back was used
--                             (required then); free text, 10–500 characters.
--
-- Rules the DATABASE holds, whatever writes the row:
--   * received_on is never after the Lagos date the row was recorded;
--   * more than 30 days before the recording date needs a reason;
--   * paid_at falls on received_on (Lagos), so the two cannot disagree.
--
-- re_record_manual_payment gains an overload with three more arguments
-- (p_received_on, p_received_reason, p_may_backdate). The 094 signature is LEFT
-- in place, unchanged, so the code deployed before this migration keeps its
-- lock until the new code ships; it records today's date, as it always did.
-- No defaults on the new arguments: with defaults, a ten-argument call would
-- match both and PostgREST would refuse it as ambiguous. p_may_backdate is the
-- API's permission answer (payments.backdate — owner and sales director).
--
-- Errors (SQLSTATE P0001), in addition to 094's:
--   RECEIVED_IN_FUTURE       received_on after today (Lagos); DETAIL = today
--   RECEIVED_TOO_OLD         more than 30 days back and the caller may not;
--                            DETAIL = the earliest date they may use
--   RECEIVED_REASON_REQUIRED more than 30 days back without a 10-character reason,
--                            or a reason over 500 characters
--
-- Contains free text (received_reason). The erasure batch (D) scrubs it.
-- Safe to re-run.
-- ============================================================

alter table re_payments add column if not exists received_on date;
alter table re_payments add column if not exists received_reason text;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 're_payments_received_reason_length') then
    alter table re_payments add constraint re_payments_received_reason_length
      check (received_reason is null or char_length(btrim(received_reason)) between 10 and 500);
  end if;
  if not exists (select 1 from pg_constraint where conname = 're_payments_received_not_after_recording') then
    alter table re_payments add constraint re_payments_received_not_after_recording
      check (received_on is null or received_on <= (created_at at time zone 'Africa/Lagos')::date);
  end if;
  if not exists (select 1 from pg_constraint where conname = 're_payments_received_old_needs_reason') then
    alter table re_payments add constraint re_payments_received_old_needs_reason
      check (received_on is null or received_reason is not null
             or received_on >= (created_at at time zone 'Africa/Lagos')::date - 30);
  end if;
  if not exists (select 1 from pg_constraint where conname = 're_payments_received_matches_paid_at') then
    alter table re_payments add constraint re_payments_received_matches_paid_at
      check (received_on is null or (paid_at at time zone 'Africa/Lagos')::date = received_on);
  end if;
end $$;

create or replace function re_record_manual_payment(
  p_org_id          uuid,
  p_schedule_id     uuid,
  p_amount          numeric,
  p_method          text,
  p_reference       text,
  p_payer_name      text,
  p_vat_rate        numeric,
  p_vat_amount      numeric,
  p_vat_inclusive   boolean,
  p_idempotency_key text,
  p_received_on     date,
  p_received_reason text,
  p_may_backdate    boolean
)
returns re_payments
language plpgsql
as $$
declare
  v_plan_id        uuid;
  v_reservation_id uuid;
  v_amount_due     numeric;
  v_amount_kobo    bigint;
  v_balance_kobo   bigint;
  v_prior_kobo     bigint;
  v_excess_kobo    bigint;
  v_today          date := (now() at time zone 'Africa/Lagos')::date;
  v_received       date;
  v_reason         text := nullif(btrim(coalesce(p_received_reason, '')), '');
  v_paid_at        timestamptz;
  v_row            re_payments;
begin
  if p_amount is null or p_amount <= 0 then
    raise exception 'AMOUNT_NOT_POSITIVE' using errcode = 'P0001';
  end if;

  -- The date received: today by default, never in the future, 30 days back for
  -- anyone who may record a payment, further back only with may_backdate and a reason.
  v_received := coalesce(p_received_on, v_today);
  if v_received > v_today then
    raise exception 'RECEIVED_IN_FUTURE' using errcode = 'P0001', detail = v_today::text;
  end if;
  if v_reason is not null and char_length(v_reason) > 500 then
    raise exception 'RECEIVED_REASON_REQUIRED' using errcode = 'P0001';
  end if;
  if v_received < v_today - 30 then
    if not coalesce(p_may_backdate, false) then
      raise exception 'RECEIVED_TOO_OLD' using errcode = 'P0001', detail = (v_today - 30)::text;
    end if;
    if v_reason is null or char_length(v_reason) < 10 then
      raise exception 'RECEIVED_REASON_REQUIRED' using errcode = 'P0001';
    end if;
  end if;
  v_paid_at := case
    when v_received = v_today then now()
    else (v_received::timestamp + time '12:00') at time zone 'Africa/Lagos'
  end;

  select s.plan_id, p.reservation_id, s.amount_due
    into v_plan_id, v_reservation_id, v_amount_due
    from re_installment_schedule s
    join re_installment_plans p on p.id = s.plan_id
   where s.id = p_schedule_id
     and s.organization_id = p_org_id
     and s.deleted_at is null;
  if not found then
    raise exception 'INSTALLMENT_NOT_FOUND' using errcode = 'P0002';
  end if;

  -- Serialize every manual payment on this reservation from here to commit
  -- (the same key as 094, 104 and 125).
  perform pg_advisory_xact_lock(hashtext('payment:' || v_reservation_id::text));

  v_amount_kobo := round(p_amount * 100)::bigint;

  select coalesce(sum(greatest(0, round(s.amount_due * 100)::bigint - paid.kobo)), 0)
    into v_balance_kobo
    from re_installment_schedule s
    cross join lateral (
      select coalesce(sum(round(pm.amount * 100)), 0)::bigint as kobo
        from re_payments pm
       where pm.schedule_id = s.id
         and pm.voided_at is null
         and pm.deleted_at is null
    ) paid
   where s.organization_id = p_org_id
     and s.plan_id = v_plan_id
     and s.status <> 'waived'
     and s.deleted_at is null;

  if v_amount_kobo > v_balance_kobo then
    raise exception 'BALANCE_EXCEEDED'
      using errcode = 'P0001', detail = v_balance_kobo::text;
  end if;

  select coalesce(sum(round(amount * 100)), 0)::bigint
    into v_prior_kobo
    from re_payments
   where schedule_id = p_schedule_id
     and voided_at is null
     and deleted_at is null;

  -- Only what THIS payment adds above the amount due: once the installment is
  -- covered, a further payment is excess in full, never the earlier excess again
  -- (prior + amount - due counted it twice; see migrations/128).
  v_excess_kobo := v_amount_kobo - greatest(0, least(v_amount_kobo, round(v_amount_due * 100)::bigint - v_prior_kobo));

  insert into re_payments (
    organization_id, schedule_id, amount, method, paystack_reference, overpayment,
    payer_name, vat_rate, vat_amount, vat_inclusive, idempotency_key,
    paid_at, received_on, received_reason
  ) values (
    p_org_id, p_schedule_id, p_amount, coalesce(p_method, 'bank_transfer'),
    nullif(btrim(p_reference), ''),
    case when v_excess_kobo > 0 then v_excess_kobo / 100.0 else 0 end,
    nullif(btrim(p_payer_name), ''),
    p_vat_rate, p_vat_amount, p_vat_inclusive,
    nullif(p_idempotency_key, ''),
    v_paid_at, v_received, v_reason
  )
  returning * into v_row;

  return v_row;
end;
$$;

-- service_role only, verified. Postgres grants EXECUTE on a new function to
-- PUBLIC; Supabase's defaults add anon and authenticated.
do $$
declare
  f text := 'public.re_record_manual_payment(uuid, uuid, numeric, text, text, text, numeric, numeric, boolean, text, date, text, boolean)';
  r text;
  c text;
begin
  execute format('revoke execute on function %s from public', f);
  foreach r in array array['anon', 'authenticated'] loop
    if exists (select 1 from pg_roles where rolname = r) then
      execute format('revoke execute on function %s from %I', f, r);
    end if;
  end loop;

  if not exists (select 1 from pg_roles where rolname = 'service_role') then
    raise notice 'service_role absent — not a Supabase database, skipping grants';
    return;
  end if;

  execute format('grant execute on function %s to service_role', f);
  if not has_function_privilege('service_role', f, 'EXECUTE') then
    raise exception 'migration 126: service_role cannot execute % — payments would fail. Nothing was changed.', f;
  end if;
  foreach r in array array['anon', 'authenticated'] loop
    if exists (select 1 from pg_roles where rolname = r) and has_function_privilege(r, f, 'EXECUTE') then
      raise exception 'migration 126: % can execute % — the browser key must reach nothing here. Nothing was changed.', r, f;
    end if;
  end loop;
  foreach c in array array['received_on', 'received_reason'] loop
    if not has_column_privilege('service_role', 'public.re_payments', c, 'SELECT') then
      raise exception 'migration 126: service_role cannot read re_payments.% — the ledger would fail. Nothing was changed.', c;
    end if;
  end loop;
end $$;

-- Self-registers in the migrations ledger (migrations/082).
insert into schema_migrations (filename) values ('126_payment_received_on.sql')
  on conflict (filename) do nothing;
