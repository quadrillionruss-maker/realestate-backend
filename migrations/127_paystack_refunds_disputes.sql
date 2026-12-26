-- ============================================================
-- PAYSTACK REFUNDS AND DISPUTES (pre-pilot audit C3-M2)
--
-- The webhook acted on charge.success and nothing else. A refund made from the
-- Paystack dashboard, or a buyer's chargeback, left Archta saying the money was
-- received, the installment paid and the commission earned, with no trace that
-- the processor had taken the money back.
--
-- The ruling: record the event, flag the payment, file an owner task. NEVER
-- void automatically: whether the money really left, and what the sale does
-- next, is a person's decision. Handle refund.processed and charge.dispute.*
-- idempotently.
--
--   re_payment_provider_events   one row per distinct refund or dispute event
--                                Paystack reported for one of this workspace's
--                                REINST- references. Written once (select and
--                                insert only for service_role). No customer data
--                                from the payload is stored: no name, email,
--                                card BIN or last four digits.
--   re_payments.provider_status  what the processor says happened to the money
--                                since: refunded, partially_refunded, disputed,
--                                dispute_won, dispute_lost, dispute_resolved;
--                                NULL = nothing reported. Derived by the function
--                                below from every event for the payment's reference.
--   re_payments.provider_status_at when it last changed.
--
-- review_reason (104) is not touched: 105 says it is never edited.
--
-- re_record_provider_event(...) inserts the event (a repeat of the same event
-- key is a no-op that says so) and, when the charge was recorded as a payment,
-- locks that payment row and derives its provider_status from all of its
-- events, so two deliveries at once cannot leave a stale status behind.
--
-- Which status wins when there are several events:
--   an open dispute > a lost dispute > refunded in full > partly refunded
--   > a won dispute > a dispute resolved some other way.
-- Paystack's resolve "merchant-accepted" means the merchant accepted the
-- buyer's claim (the money goes back): dispute_lost. "declined" means the
-- claim was declined (the money stays): dispute_won.
-- A refund amount that is missing, or in another currency, cannot be compared
-- with the payment, so it reads as a partial refund at least.
--
-- Deleting the reservation deletes its events through the foreign key; the
-- workspace wipe and the buyer hard-delete rely on that, and so does the wipe
-- guard in schema.test.js. Deleting a payment (only the wipe and erasure ever
-- do) leaves the event and clears payment_id.
--
-- No free text a person types. Contains no personal data.
-- Safe to re-run.
-- ============================================================

alter table re_payments add column if not exists provider_status text;
alter table re_payments add column if not exists provider_status_at timestamptz;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 're_payments_provider_status_valid') then
    alter table re_payments add constraint re_payments_provider_status_valid
      check (provider_status is null or provider_status in
        ('refunded', 'partially_refunded', 'disputed', 'dispute_won', 'dispute_lost', 'dispute_resolved'));
  end if;
end $$;

create table if not exists re_payment_provider_events (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null,
  reservation_id uuid not null references re_reservations(id) on delete cascade,
  payment_id uuid references re_payments(id) on delete set null,
  provider text not null default 'paystack' check (provider in ('paystack')),
  event_type text not null check (event_type in
    ('refund.processed', 'charge.dispute.create', 'charge.dispute.remind', 'charge.dispute.resolve')),
  event_key text not null check (char_length(event_key) between 1 and 200),
  transaction_reference text not null check (char_length(transaction_reference) between 1 and 200),
  amount numeric(14,2) check (amount is null or amount >= 0),
  currency text check (currency is null or currency ~ '^[A-Z]{3}$'),
  provider_event_status text check (provider_event_status is null or char_length(provider_event_status) <= 64),
  resolution text check (resolution is null or char_length(resolution) <= 64),
  due_at timestamptz,
  received_at timestamptz not null default now()
);

-- One row per event per workspace: Paystack retries, and a refund or a dispute
-- stage reported twice is one fact.
create unique index if not exists uniq_re_payment_provider_events_key
  on re_payment_provider_events (organization_id, provider, event_key);
create index if not exists idx_re_payment_provider_events_ref
  on re_payment_provider_events (organization_id, transaction_reference, received_at);
create index if not exists idx_re_payment_provider_events_res
  on re_payment_provider_events (reservation_id);
create index if not exists idx_re_payment_provider_events_payment
  on re_payment_provider_events (payment_id);

alter table re_payment_provider_events enable row level security;

-- ── Record one event, and derive the payment's status ──────────────────────
-- Errors (SQLSTATE P0001 unless stated):
--   PROVIDER_EVENT_INVALID   an event type this table does not hold, or no key/reference
--   RESERVATION_NOT_FOUND    (P0002) no reservation with that id in that org
--   PAYMENT_NOT_FOUND        (P0002) p_payment_id given but not this org's payment
--                            for this reference
create or replace function re_record_provider_event(
  p_org_id uuid,
  p_reservation_id uuid,
  p_payment_id uuid,
  p_event_type text,
  p_event_key text,
  p_reference text,
  p_amount numeric,
  p_currency text,
  p_event_status text,
  p_resolution text,
  p_due_at timestamptz
) returns jsonb
language plpgsql
set search_path = public, pg_temp
as $$
declare
  v_event_id uuid;
  v_inserted boolean := false;
  v_payment re_payments%rowtype;
  v_amount_kobo bigint;
  v_refund_kobo bigint;
  v_refund_unknown boolean;
  v_resolve text;
  v_resolved boolean;
  v_open boolean;
  v_dispute text;
  v_status text;
begin
  if p_event_type is null or p_event_type not in
     ('refund.processed', 'charge.dispute.create', 'charge.dispute.remind', 'charge.dispute.resolve')
     or nullif(btrim(coalesce(p_event_key, '')), '') is null
     or nullif(btrim(coalesce(p_reference, '')), '') is null then
    raise exception 'PROVIDER_EVENT_INVALID';
  end if;

  -- Soft-deleted or not: the money moved either way.
  perform 1 from re_reservations where id = p_reservation_id and organization_id = p_org_id;
  if not found then
    raise exception 'RESERVATION_NOT_FOUND' using errcode = 'P0002';
  end if;

  if p_payment_id is not null then
    select * into v_payment from re_payments
      where id = p_payment_id and organization_id = p_org_id and paystack_reference = p_reference
      for update;
    if not found then
      raise exception 'PAYMENT_NOT_FOUND' using errcode = 'P0002';
    end if;
  end if;

  insert into re_payment_provider_events (
    organization_id, reservation_id, payment_id, provider, event_type, event_key,
    transaction_reference, amount, currency, provider_event_status, resolution, due_at
  ) values (
    p_org_id, p_reservation_id, p_payment_id, 'paystack', p_event_type, btrim(p_event_key),
    btrim(p_reference),
    case when p_amount is null or p_amount < 0 then null else round(p_amount, 2) end,
    case when upper(btrim(coalesce(p_currency, ''))) ~ '^[A-Z]{3}$' then upper(btrim(p_currency)) else null end,
    left(nullif(btrim(coalesce(p_event_status, '')), ''), 64),
    left(nullif(btrim(coalesce(p_resolution, '')), ''), 64),
    p_due_at
  )
  on conflict (organization_id, provider, event_key) do nothing
  returning id into v_event_id;

  v_inserted := v_event_id is not null;
  if not v_inserted then
    select id into v_event_id from re_payment_provider_events
      where organization_id = p_org_id and provider = 'paystack' and event_key = btrim(p_event_key);
  end if;

  if p_payment_id is null then
    return jsonb_build_object('inserted', v_inserted, 'event_id', v_event_id,
      'payment_id', null, 'provider_status', null, 'previous_status', null);
  end if;

  -- Every event for this payment's reference, including any recorded before the
  -- payment itself was.
  v_amount_kobo := round(v_payment.amount * 100)::bigint;

  select coalesce(sum(round(e.amount * 100)::bigint) filter (where e.currency is null or e.currency = 'NGN'), 0),
         coalesce(bool_or(e.amount is null or (e.currency is not null and e.currency <> 'NGN')), false)
    into v_refund_kobo, v_refund_unknown
    from re_payment_provider_events e
    where e.organization_id = p_org_id and e.transaction_reference = v_payment.paystack_reference
      and e.event_type = 'refund.processed';

  select e.resolution into v_resolve
    from re_payment_provider_events e
    where e.organization_id = p_org_id and e.transaction_reference = v_payment.paystack_reference
      and e.event_type = 'charge.dispute.resolve'
    order by e.received_at desc, e.id desc
    limit 1;
  v_resolved := found;

  select exists (
    select 1 from re_payment_provider_events e
    where e.organization_id = p_org_id and e.transaction_reference = v_payment.paystack_reference
      and e.event_type in ('charge.dispute.create', 'charge.dispute.remind')
  ) into v_open;

  v_dispute := case
    when v_resolved and lower(coalesce(v_resolve, '')) = 'merchant-accepted' then 'dispute_lost'
    when v_resolved and lower(coalesce(v_resolve, '')) = 'declined' then 'dispute_won'
    when v_resolved then 'dispute_resolved'
    when v_open then 'disputed'
    else null
  end;

  v_status := case
    when v_dispute = 'disputed' then 'disputed'
    when v_dispute = 'dispute_lost' then 'dispute_lost'
    when v_amount_kobo > 0 and v_refund_kobo >= v_amount_kobo then 'refunded'
    when v_refund_kobo > 0 or v_refund_unknown then 'partially_refunded'
    else v_dispute
  end;

  if v_status is distinct from v_payment.provider_status then
    update re_payments
       set provider_status = v_status, provider_status_at = now()
     where id = v_payment.id;
  end if;

  return jsonb_build_object('inserted', v_inserted, 'event_id', v_event_id,
    'payment_id', v_payment.id, 'provider_status', v_status,
    'previous_status', v_payment.provider_status);
end;
$$;

do $$
declare
  t text := 're_payment_provider_events';
  f text := 'public.re_record_provider_event(uuid, uuid, uuid, text, text, text, numeric, text, text, text, timestamptz)';
  r text;
  p text;
  c text;
begin
  -- Postgres grants EXECUTE on a new function to PUBLIC; Supabase's defaults add
  -- anon and authenticated. Only the API (service_role) calls it.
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
    raise exception 'migration 127: service_role cannot execute % — refunds and disputes would not be recorded. Nothing was changed.', f;
  end if;
  foreach r in array array['anon', 'authenticated'] loop
    if exists (select 1 from pg_roles where rolname = r) and has_function_privilege(r, f, 'EXECUTE') then
      raise exception 'migration 127: % can execute % — the browser key must reach nothing here. Nothing was changed.', r, f;
    end if;
  end loop;

  execute format('grant select, insert on public.%I to service_role', t);
  execute format('revoke all on public.%I from anon, authenticated, PUBLIC', t);
  -- A GRANT only adds, and the platform's default privileges have already given
  -- service_role everything on a new public table.
  execute format('revoke update, delete, truncate on public.%I from service_role', t);

  if not has_table_privilege('service_role', 'public.' || t, 'SELECT') or not has_table_privilege('service_role', 'public.' || t, 'INSERT') then
    raise exception 'migration 127: service_role cannot select and insert public.% — the application would fail. Nothing was changed.', t;
  end if;
  foreach p in array array['UPDATE', 'DELETE', 'TRUNCATE'] loop
    if has_table_privilege('service_role', 'public.' || t, p) then
      raise exception 'migration 127: service_role still holds % on public.% after the revoke. Nothing was changed.', p, t;
    end if;
  end loop;
  foreach r in array array['anon', 'authenticated'] loop
    if not exists (select 1 from pg_roles where rolname = r) then continue; end if;
    foreach p in array array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE'] loop
      if has_table_privilege(r, 'public.' || t, p) then
        raise exception 'migration 127: % holds % on public.% — the browser key must reach nothing here. Nothing was changed.', r, p, t;
      end if;
    end loop;
  end loop;

  -- The function flags the payment; the ledger reads the flag.
  if not has_table_privilege('service_role', 'public.re_payments', 'UPDATE') then
    raise exception 'migration 127: service_role lacks UPDATE on public.re_payments — payments could not be flagged. Nothing was changed.';
  end if;
  foreach c in array array['provider_status', 'provider_status_at'] loop
    if not has_column_privilege('service_role', 'public.re_payments', c, 'SELECT') then
      raise exception 'migration 127: service_role cannot read re_payments.% — the ledger would fail. Nothing was changed.', c;
    end if;
  end loop;
end $$;

-- Self-registers in the migrations ledger (migrations/082).
insert into schema_migrations (filename) values ('127_paystack_refunds_disputes.sql')
  on conflict (filename) do nothing;
