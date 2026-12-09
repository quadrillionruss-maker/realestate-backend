-- ============================================================
-- ESCROW TRACKING — RECORD-KEEPING ONLY
--
-- Money a buyer paid into a third party's custody (a lawyer, a solicitor,
-- another authorised third party) rather than to the developer. Archta
-- RECORDS that holding and the releases made against it. It never
-- receives, holds, transfers or controls those funds: nothing in this
-- migration, and nothing in src/services/escrowService.js, touches
-- Paystack or any bank. frontend/terms.html's "not an escrow provider"
-- stays true.
--
-- Three tables:
--
--   re_escrow_holdings   one custodian holding, always against a
--                        reservation (project and buyer come from it)
--   re_escrow_releases   money the custodian released; partial releases
--                        are several rows. Never edited, never deleted —
--                        a mistake is VOIDED with a reason, the same rule
--                        re_payments follows (migrations/008)
--   re_escrow_documents  custodian confirmations and proofs of release,
--                        stored in the private re-documents bucket via
--                        documentStorage.uploadPrivateMedia — a link
--                        table, not new re_documents doc_types, so these
--                        files never appear in the Documents screen or
--                        its generate/bulk-generate flows
--
-- Money is naira numeric(14,2), like every other money column here.
--
-- ── WHAT THE DATABASE ENFORCES, NOT THE CODE ───────────────────────────
--   * live releases (not voided, not deleted) never sum past amount_held
--   * amount_held cannot be lowered below what has already been released
--   * holdings.status and released_total are DERIVED from the releases by
--     trigger; whatever a caller writes into them is overwritten
--   * a release's facts are immutable; voiding is one-way and needs a reason
--   * a holding's reservation belongs to the same organization
--
-- Concurrency: the release trigger takes a row lock on the parent holding
-- (SELECT … FOR UPDATE) before summing, so two releases posted at the same
-- moment are serialized and the second one sees the first. supabase-js
-- inserts are one PostgREST transaction each, and the trigger runs inside
-- that transaction, so no RPC is needed (contrast migrations/094).
--
-- Soft delete: deleted_at on all three, cascaded explicitly in
-- src/services/softDelete.js (reservation → holding → releases and
-- documents). A release only ever gets deleted_at through its holding's
-- cascade, and is restored with it.
--
-- Safe to re-run.
-- ============================================================

create table if not exists re_escrow_holdings (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null,
  reservation_id uuid not null references re_reservations(id) on delete cascade,
  -- Optional pointer at the re_payments row the buyer's payment was
  -- recorded as, when it was. No amount is copied from it.
  payment_id uuid references re_payments(id) on delete set null,
  custodian_name text not null check (length(btrim(custodian_name)) > 0),
  custodian_type text not null default 'lawyer'
    check (custodian_type in ('lawyer', 'solicitor', 'other')),
  custodian_firm text,
  custodian_contact text,
  custodian_account_ref text,
  amount_held numeric(14,2) not null check (amount_held > 0),
  received_on date not null,
  transaction_ref text,
  status text not null default 'held'
    check (status in ('held', 'partially_released', 'released')),
  released_total numeric(14,2) not null default 0,
  notes text,
  created_by uuid references users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  deleted_by uuid
);

create table if not exists re_escrow_releases (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null,
  holding_id uuid not null references re_escrow_holdings(id) on delete cascade,
  amount numeric(14,2) not null check (amount > 0),
  released_on date not null,
  recipient text not null check (length(btrim(recipient)) > 0),
  reference text,
  notes text,
  recorded_by uuid references users(id) on delete set null,
  created_at timestamptz not null default now(),
  voided_at timestamptz,
  void_reason text,
  voided_by uuid references users(id) on delete set null,
  deleted_at timestamptz,
  deleted_by uuid,
  constraint re_escrow_releases_void_reason
    check (voided_at is null or length(btrim(coalesce(void_reason, ''))) > 0)
);

create table if not exists re_escrow_documents (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null,
  holding_id uuid not null references re_escrow_holdings(id) on delete cascade,
  -- Set when the file is the proof for one specific release.
  release_id uuid references re_escrow_releases(id) on delete set null,
  doc_kind text not null default 'other'
    check (doc_kind in ('custodian_confirmation', 'release_proof', 'other')),
  file_name text,
  content_type text,
  storage_path text not null,
  uploaded_by uuid references users(id) on delete set null,
  created_at timestamptz not null default now(),
  deleted_at timestamptz,
  deleted_by uuid
);

create index if not exists idx_re_escrow_holdings_org
  on re_escrow_holdings(organization_id, received_on desc) where deleted_at is null;
create index if not exists idx_re_escrow_holdings_reservation
  on re_escrow_holdings(reservation_id) where deleted_at is null;
create index if not exists idx_re_escrow_releases_holding
  on re_escrow_releases(holding_id);
create index if not exists idx_re_escrow_documents_holding
  on re_escrow_documents(holding_id) where deleted_at is null;

-- ── Holding: org check, derived status/total, amount floor ─────────────
create or replace function re_escrow_holding_derive()
returns trigger
language plpgsql
as $$
declare
  v_released numeric;
begin
  if tg_op = 'INSERT' or new.reservation_id is distinct from old.reservation_id
     or new.organization_id is distinct from old.organization_id then
    perform 1 from re_reservations
     where id = new.reservation_id and organization_id = new.organization_id;
    if not found then
      raise exception 'ESCROW_RESERVATION_NOT_IN_ORG' using errcode = 'P0001';
    end if;
  end if;

  if tg_op = 'INSERT' then
    v_released := 0;
  else
    select coalesce(sum(amount), 0) into v_released
      from re_escrow_releases
     where holding_id = new.id and voided_at is null and deleted_at is null;
  end if;

  if new.amount_held < v_released then
    raise exception 'ESCROW_RELEASE_EXCEEDS_HELD'
      using errcode = 'P0001', detail = v_released::text;
  end if;

  new.released_total := v_released;
  new.status := case
    when v_released = 0 then 'held'
    when v_released < new.amount_held then 'partially_released'
    else 'released'
  end;
  new.updated_at := now();
  return new;
end;
$$;

drop trigger if exists trg_re_escrow_holding_derive on re_escrow_holdings;
create trigger trg_re_escrow_holding_derive
  before insert or update on re_escrow_holdings
  for each row execute function re_escrow_holding_derive();

-- ── Release: immutable facts, one-way void ─────────────────────────────
create or replace function re_escrow_release_guard()
returns trigger
language plpgsql
as $$
begin
  if tg_op = 'INSERT' then
    perform 1 from re_escrow_holdings
     where id = new.holding_id and organization_id = new.organization_id;
    if not found then
      raise exception 'ESCROW_HOLDING_NOT_IN_ORG' using errcode = 'P0001';
    end if;
    return new;
  end if;

  if new.holding_id is distinct from old.holding_id
     or new.organization_id is distinct from old.organization_id
     or new.amount is distinct from old.amount
     or new.released_on is distinct from old.released_on
     or new.recipient is distinct from old.recipient
     or new.reference is distinct from old.reference
     or new.notes is distinct from old.notes
     or new.recorded_by is distinct from old.recorded_by
     or new.created_at is distinct from old.created_at then
    raise exception 'ESCROW_RELEASE_IMMUTABLE' using errcode = 'P0001';
  end if;

  if old.voided_at is not null and (
       new.voided_at is distinct from old.voided_at
       or new.void_reason is distinct from old.void_reason
       or new.voided_by is distinct from old.voided_by) then
    raise exception 'ESCROW_RELEASE_ALREADY_VOIDED' using errcode = 'P0001';
  end if;

  return new;
end;
$$;

drop trigger if exists trg_re_escrow_release_guard on re_escrow_releases;
create trigger trg_re_escrow_release_guard
  before insert or update on re_escrow_releases
  for each row execute function re_escrow_release_guard();

-- After any release change: lock the holding, then touch it so its own
-- trigger re-derives status/total and refuses an over-release. Raising
-- here rolls back the release statement that caused it.
create or replace function re_escrow_release_rollup()
returns trigger
language plpgsql
as $$
begin
  perform 1 from re_escrow_holdings where id = new.holding_id for update;
  update re_escrow_holdings set updated_at = now() where id = new.holding_id;
  return null;
end;
$$;

drop trigger if exists trg_re_escrow_release_rollup on re_escrow_releases;
create trigger trg_re_escrow_release_rollup
  after insert or update on re_escrow_releases
  for each row execute function re_escrow_release_rollup();

-- ── RLS: enabled, no policies (deny-by-default, see docs/DATABASE.md) ───
alter table re_escrow_holdings enable row level security;
alter table re_escrow_releases enable row level security;
alter table re_escrow_documents enable row level security;

-- No DELETE privilege on any of the three: nothing in this product removes
-- an escrow row, it soft-deletes (holdings, documents) or voids (releases).
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'service_role') then
    raise notice 'service_role absent — not a Supabase database, skipping grants';
    return;
  end if;

  grant select, insert, update on public.re_escrow_holdings to service_role;
  grant select, insert, update on public.re_escrow_releases to service_role;
  grant select, insert, update on public.re_escrow_documents to service_role;
  revoke all on public.re_escrow_holdings from anon, authenticated;
  revoke all on public.re_escrow_releases from anon, authenticated;
  revoke all on public.re_escrow_documents from anon, authenticated;
end $$;

-- Self-registers in the migrations ledger (migrations/082).
insert into schema_migrations (filename) values ('096_escrow_tracking.sql')
  on conflict (filename) do nothing;
