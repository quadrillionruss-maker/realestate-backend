-- ============================================================
-- RECORD A PAYSTACK PAYMENT UNDER THE SAME PER-RESERVATION LOCK AS A MANUAL ONE
--
-- Until now the webhook computed a payment's overpayment in Node — read the
-- installment's prior payments, add the new amount, subtract what was due —
-- and inserted in a second call. supabase-js talks to PostgREST, where every
-- call is its own transaction, so that read and that insert were never one
-- unit. A webhook racing a manual bank-transfer record on the same
-- installment could therefore read the same "prior" figure as the manual
-- path, and the two overpayments (each correct on its own) summed to less than
-- the real excess: money recorded, credit unexplained.
--
-- This function is the webhook's counterpart to re_record_manual_payment
-- (migrations/094): the SAME advisory lock, keyed on the RESERVATION
-- (hashtext('payment:' || reservation_id)), so the two doors serialise against
-- each other — a webhook and a manual record on one reservation cannot
-- interleave, and each sees the other's committed row when it computes its own
-- overpayment. One call, one transaction.
--
-- What it deliberately does NOT do: refuse. A Paystack charge has already
-- settled — the buyer's money has moved — so exceeding the plan balance is
-- recorded as an overpayment, never rejected (CLAUDE.md, "Payments": the
-- webhook records what Paystack settled). The only refusals are the ones that
-- are not payments at all: a non-positive amount, or an installment that does
-- not exist in that organization.
--
-- The reference is the idempotency key: Paystack retries, and two deliveries
-- can arrive at once. `on conflict` names the same partial unique index as
-- migrations/005 (uniq_re_payments_paystack_reference), so even if some
-- other writer took a different lock the database refuses the second row.
-- The function RETURNS WHETHER IT INSERTED, because the caller must run the
-- receipt / commission / notification / audit chain exactly once per real
-- payment and a concurrent duplicate must find out that it lost.
--
-- Review flag. A charge in a currency other than NGN is still money and is
-- still recorded — but the installment schedule is in naira, so the figure
-- cannot be trusted to mean what the schedule means. `review_reason` marks the
-- row for a human, `provider_currency` keeps what Paystack said. Both are null
-- on every ordinary payment. Nothing is converted and nothing is rejected.
--
-- Errors, read by paystackService.handleRealEstateCharge:
--   23514  (check_violation) amount is null or <= 0 — a malformed event, which
--          fails identically on every retry (routes/webhooks.js treats the
--          code as permanent and answers 200 rather than 500)
--   P0002  INSTALLMENT_NOT_FOUND  no live installment with that id in that org
--
-- Returns jsonb: { inserted: boolean, payment_id: uuid, overpayment: numeric }.
-- ============================================================

alter table re_payments add column if not exists provider_currency text;
alter table re_payments add column if not exists review_reason text;

create index if not exists idx_re_payments_review
  on re_payments (organization_id)
  where review_reason is not null and deleted_at is null;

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

  v_excess_kobo := v_prior_kobo + v_amount_kobo - round(v_amount_due * 100)::bigint;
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

-- service_role only — same as 094.
do $$
begin
  revoke execute on function re_record_paystack_payment(uuid, uuid, numeric, text, timestamptz, numeric, numeric, boolean, text, text) from public;
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke execute on function re_record_paystack_payment(uuid, uuid, numeric, text, timestamptz, numeric, numeric, boolean, text, text) from anon;
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    revoke execute on function re_record_paystack_payment(uuid, uuid, numeric, text, timestamptz, numeric, numeric, boolean, text, text) from authenticated;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'service_role') then
    raise notice 'service_role absent — not a Supabase database, skipping grant';
    return;
  end if;
  grant execute on function re_record_paystack_payment(uuid, uuid, numeric, text, timestamptz, numeric, numeric, boolean, text, text) to service_role;
end $$;

insert into schema_migrations (filename) values ('104_paystack_payment_lock.sql')
  on conflict (filename) do nothing;
