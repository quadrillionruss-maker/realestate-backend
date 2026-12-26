-- ============================================================
-- AN OVERPAYMENT COUNTS ONCE (found while testing the pre-pilot Batch C fixes)
--
-- re_record_manual_payment (094) and re_record_paystack_payment (104) wrote a
-- payment's overpayment as
--
--     prior payments on the installment + this payment - amount due
--
-- which is right only while the installment is not yet covered. Once earlier
-- payments already exceed what is due, the formula counts that earlier excess a
-- second time: on a ₦500,000 installment, a ₦600,000 payment records ₦100,000
-- over (right), and a later ₦100,000 payment records ₦200,000 over — twice the
-- money it brought. Overpayment is credit: reallocation (POST /payments/:id/
-- reallocate) spends it onto another installment, so the inflated figure could
-- mark an installment paid with money nobody sent, and receipts, the portal and
-- the payments export state it.
--
-- The rule now, in both functions (and in 126's overload, and in Node):
--
--     excess = this payment - whatever of it the installment still needed
--            = amount - max(0, min(amount, due - prior))
--
-- equal to the old figure while the installment is being covered, and never
-- more than the payment itself.
--
-- Both functions are copied from their CURRENT definitions (094 and 104 — no
-- later migration redefines either) with that one line changed. CREATE OR
-- REPLACE keeps their privileges; they are verified again below.
--
-- Rows already written are NOT changed: an inflated overpayment may already have
-- been reallocated, and what to do about that is a person's decision. The
-- read-only scripts/one-off/2026-12-128-overpayment-check.sql lists them.
--
-- Safe to re-run.
-- ============================================================

-- ── Manual payments: 094's function, the formula corrected ──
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
  p_idempotency_key text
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
  v_row            re_payments;
begin
  if p_amount is null or p_amount <= 0 then
    raise exception 'AMOUNT_NOT_POSITIVE' using errcode = 'P0001';
  end if;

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

  -- Serialize every manual payment on this reservation from here to commit.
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

  -- Only what THIS payment adds above the amount due (migrations/128).
  v_excess_kobo := v_amount_kobo - greatest(0, least(v_amount_kobo, round(v_amount_due * 100)::bigint - v_prior_kobo));

  insert into re_payments (
    organization_id, schedule_id, amount, method, paystack_reference, overpayment,
    payer_name, vat_rate, vat_amount, vat_inclusive, idempotency_key
  ) values (
    p_org_id, p_schedule_id, p_amount, coalesce(p_method, 'bank_transfer'),
    nullif(btrim(p_reference), ''),
    case when v_excess_kobo > 0 then v_excess_kobo / 100.0 else 0 end,
    nullif(btrim(p_payer_name), ''),
    p_vat_rate, p_vat_amount, p_vat_inclusive,
    nullif(p_idempotency_key, '')
  )
  returning * into v_row;

  return v_row;
end;
$$;


-- ── Paystack payments: 104's function, the formula corrected ──
create or replace function re_record_paystack_payment(
  p_org_id        uuid,
  p_schedule_id   uuid,
  p_amount        numeric,
  p_reference     text,
  p_paid_at       timestamptz,
  p_vat_rate      numeric,
  p_vat_amount    numeric,
  p_vat_inclusive boolean,
  p_currency      text default null,
  p_review_reason text default null
)
returns jsonb
language plpgsql
as $$
declare
  v_reservation_id uuid;
  v_amount_due     numeric;
  v_amount_kobo    bigint;
  v_prior_kobo     bigint;
  v_excess_kobo    bigint;
  v_overpayment    numeric;
  v_id             uuid;
  v_existing       re_payments;
begin
  if p_amount is null or p_amount <= 0 then
    raise exception 'AMOUNT_NOT_POSITIVE' using errcode = '23514';
  end if;
  if p_reference is null or btrim(p_reference) = '' then
    raise exception 'REFERENCE_REQUIRED' using errcode = '23514';
  end if;

  select p.reservation_id, s.amount_due
    into v_reservation_id, v_amount_due
    from re_installment_schedule s
    join re_installment_plans p on p.id = s.plan_id
   where s.id = p_schedule_id
     and s.organization_id = p_org_id
     and s.deleted_at is null;
  if not found then
    raise exception 'INSTALLMENT_NOT_FOUND' using errcode = 'P0002';
  end if;

  -- The same lock, the same key as re_record_manual_payment.
  perform pg_advisory_xact_lock(hashtext('payment:' || v_reservation_id::text));

  -- A delivery that lost the race (or a Paystack retry) finds the winner's
  -- committed row here and reports "not inserted".
  select * into v_existing
    from re_payments
   where paystack_reference = p_reference
     and method = 'paystack'
     and deleted_at is null;
  if found then
    return jsonb_build_object('inserted', false, 'payment_id', v_existing.id, 'overpayment', v_existing.overpayment);
  end if;

  v_amount_kobo := round(p_amount * 100)::bigint;

  -- Computed under the lock, so a manual payment that committed a moment ago
  -- is already in this sum, and one that comes next will see this row.
  select coalesce(sum(round(amount * 100)), 0)::bigint
    into v_prior_kobo
    from re_payments
   where schedule_id = p_schedule_id
     and voided_at is null
     and deleted_at is null;

  -- Only what THIS payment adds above the amount due (migrations/128).
  v_excess_kobo := v_amount_kobo - greatest(0, least(v_amount_kobo, round(v_amount_due * 100)::bigint - v_prior_kobo));
  v_overpayment := case when v_excess_kobo > 0 then v_excess_kobo / 100.0 else 0 end;

  insert into re_payments (
    organization_id, schedule_id, amount, method, paystack_reference, paid_at, overpayment,
    vat_rate, vat_amount, vat_inclusive, provider_currency, review_reason
  ) values (
    p_org_id, p_schedule_id, p_amount, 'paystack', p_reference, coalesce(p_paid_at, now()), v_overpayment,
    p_vat_rate, p_vat_amount, p_vat_inclusive, nullif(btrim(p_currency), ''), nullif(btrim(p_review_reason), '')
  )
  on conflict (paystack_reference)
    where paystack_reference is not null and method = 'paystack' and deleted_at is null
  do nothing
  returning id into v_id;

  if v_id is null then
    -- Lost to a writer that did not take our lock: the index refused the row.
    select * into v_existing
      from re_payments
     where paystack_reference = p_reference and method = 'paystack' and deleted_at is null;
    return jsonb_build_object('inserted', false, 'payment_id', v_existing.id, 'overpayment', v_existing.overpayment);
  end if;

  return jsonb_build_object('inserted', true, 'payment_id', v_id, 'overpayment', v_overpayment);
end;
$$;


-- service_role only, verified (create or replace kept the grants; this proves it).
do $$
declare
  fns text[] := array[
    'public.re_record_manual_payment(uuid, uuid, numeric, text, text, text, numeric, numeric, boolean, text)',
    'public.re_record_paystack_payment(uuid, uuid, numeric, text, timestamptz, numeric, numeric, boolean, text, text)'
  ];
  f text;
  r text;
begin
  foreach f in array fns loop
    execute format('revoke execute on function %s from public', f);
    foreach r in array array['anon', 'authenticated'] loop
      if exists (select 1 from pg_roles where rolname = r) then
        execute format('revoke execute on function %s from %I', f, r);
      end if;
    end loop;
  end loop;

  if not exists (select 1 from pg_roles where rolname = 'service_role') then
    raise notice 'service_role absent — not a Supabase database, skipping grants';
    return;
  end if;

  foreach f in array fns loop
    execute format('grant execute on function %s to service_role', f);
    if not has_function_privilege('service_role', f, 'EXECUTE') then
      raise exception 'migration 128: service_role cannot execute % — payments would fail. Nothing was changed.', f;
    end if;
    foreach r in array array['anon', 'authenticated'] loop
      if exists (select 1 from pg_roles where rolname = r) and has_function_privilege(r, f, 'EXECUTE') then
        raise exception 'migration 128: % can execute % — the browser key must reach nothing here. Nothing was changed.', r, f;
      end if;
    end loop;
  end loop;
end $$;

-- Self-registers in the migrations ledger (migrations/082).
insert into schema_migrations (filename) values ('128_overpayment_counts_once.sql')
  on conflict (filename) do nothing;
