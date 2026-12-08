-- ============================================================
-- RECORD A MANUAL PAYMENT UNDER A PER-RESERVATION LOCK
--
-- POST /payments/:scheduleId/record refuses any amount above what the
-- buyer still owes on the reservation. Checked in Node, that limit had a
-- race: two requests arriving together both read the same balance, both
-- passed, and both inserted — e.g. two ₦1.5m entries against a ₦2m
-- balance. supabase-js talks to PostgREST, where every call is its own
-- transaction, so a lock taken in one call is gone before the next one
-- runs. The lock, the balance check and the insert therefore have to be
-- ONE call: this function.
--
-- pg_advisory_xact_lock is transaction-scoped: held until this function's
-- transaction commits or rolls back, then released automatically — no
-- unlock to forget, nothing left held if the request dies. Keyed on the
-- RESERVATION (hashtext('payment:' || reservation_id)), so a second request
-- for the same reservation waits here and then sees the first one's
-- committed row in its own balance; payments on other reservations never
-- wait on each other. A database-level lock, because the API runs as
-- several processes on Render and an in-process mutex would protect
-- nothing across them.
--
-- The balance is the same figure the Payments panel shows as "Remaining":
-- the reservation's plan (the one this installment belongs to — the route
-- has already refused waived installments and inactive plans), every
-- non-waived, live installment's amount_due minus its live, non-voided
-- payments, floored at zero per installment, in kobo. The overpayment
-- written onto the row is computed under the same lock, so two concurrent
-- part payments cannot both believe they settled the installment exactly.
--
-- Errors, read by paystackService.recordManualPayment:
--   AMOUNT_NOT_POSITIVE    amount is null or <= 0
--   INSTALLMENT_NOT_FOUND  no live installment with that id in that org
--   BALANCE_EXCEEDED       amount > balance; DETAIL carries the balance in kobo
--   23505                  the unique indexes on paystack_reference and
--                          idempotency_key, exactly as a plain insert raised them
-- ============================================================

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

  v_excess_kobo := v_prior_kobo + v_amount_kobo - round(v_amount_due * 100)::bigint;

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

-- service_role only. Postgres grants EXECUTE on a new function to PUBLIC by
-- default, and Supabase's default privileges add anon and authenticated;
-- this API never calls it as either, so it is withdrawn from all three.
do $$
begin
  revoke execute on function re_record_manual_payment(uuid, uuid, numeric, text, text, text, numeric, numeric, boolean, text) from public;
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke execute on function re_record_manual_payment(uuid, uuid, numeric, text, text, text, numeric, numeric, boolean, text) from anon;
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    revoke execute on function re_record_manual_payment(uuid, uuid, numeric, text, text, text, numeric, numeric, boolean, text) from authenticated;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'service_role') then
    raise notice 'service_role absent — not a Supabase database, skipping grant';
    return;
  end if;
  grant execute on function re_record_manual_payment(uuid, uuid, numeric, text, text, text, numeric, numeric, boolean, text) to service_role;
end $$;

-- Self-registers in the migrations ledger (migrations/082) so the Health
-- tab's "applied" status is a straight lookup, not a hand-maintained map.
insert into schema_migrations (filename) values ('094_payment_record_lock.sql')
  on conflict (filename) do nothing;
