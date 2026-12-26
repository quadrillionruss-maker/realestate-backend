-- ============================================================
-- OUTRIGHT SALES — a pay-by window, and a record of every discount
--
-- An outright sale is one lump sum due by a "pay-by" date (the plan's single schedule row's
-- due_date). Until now it was treated as an installment that could fall overdue; it is not
-- one (src/services/saleKind.js). This adds the two things that must be remembered:
--
--   re_org_settings.outright_pay_by_days
--       How many days from the sale the reservation form pre-fills as the pay-by date: 7, 14
--       or 30, default 14. Changing it never touches an existing reservation — the date is
--       already stored on that sale's schedule row, which this migration does not read.
--
--   re_outright_discounts
--       When an outright sale is priced below the unit's list price, ONE row says by how
--       much, why, and who set the price: list price, agreed price, discount amount and
--       percentage, a reason CODE (the wording lives in src/config/outrightSale.js, so it can
--       be reworded without touching a row), the person's own words (required, 10+
--       characters, when the reason is "other"), the approver and when. The person who sets
--       the price IS the approver; a second-person approval is not built (parked).
--
-- ── WHAT THE TABLE GUARANTEES ──────────────────────────────────────────────
--   * one row per reservation (unique), and only for a real discount (agreed < list);
--   * the amounts are internally consistent to the kobo: discount = list - agreed;
--   * "other" without a 10-character explanation is refused by the database, not only by the API;
--   * written once and never changed: service_role may select and insert, nothing else.
--     A discount is the evidence of a price somebody agreed; a different price is a different
--     sale. (Same shape as the velocity tables of 117.)
--
-- Deleting the reservation deletes its discount through the foreign key: a referential action
-- runs as the table's owner, so the revoke below does not stand in its way (the buyer erasure
-- hard-delete and the workspace wipe both rely on that, as they do for escrow rows).
-- The wipe guard in schema.test.js is satisfied by the same chain.
--
-- Contains free text (reason_text). It is a business reason, not buyer data, but a person may
-- type a name into it. The erasure scrub does not reach it — see the parked item in the report.
--
-- Safe to re-run.
-- ============================================================

alter table re_org_settings
  add column if not exists outright_pay_by_days integer not null default 14
    check (outright_pay_by_days in (7, 14, 30));

create table if not exists re_outright_discounts (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null,
  reservation_id uuid not null references re_reservations(id) on delete cascade,
  unit_id uuid not null,
  list_price numeric(14,2) not null check (list_price > 0),
  agreed_price numeric(14,2) not null check (agreed_price >= 0),
  discount_amount numeric(14,2) not null,
  discount_percent numeric(7,4) not null,
  reason_code text not null check (length(btrim(reason_code)) between 1 and 60),
  reason_text text check (reason_text is null or char_length(reason_text) <= 500),
  approved_by uuid references users(id) on delete set null,
  approved_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  constraint re_outright_discount_is_a_discount check (agreed_price < list_price),
  constraint re_outright_discount_adds_up check (discount_amount = list_price - agreed_price),
  constraint re_outright_discount_percent_range check (discount_percent > 0 and discount_percent <= 100),
  constraint re_outright_discount_other_needs_text
    check (reason_code <> 'other' or char_length(btrim(coalesce(reason_text, ''))) >= 10)
);

create unique index if not exists uniq_re_outright_discount_reservation
  on re_outright_discounts (reservation_id);
create index if not exists idx_re_outright_discounts_org
  on re_outright_discounts (organization_id, approved_at desc);

alter table re_outright_discounts enable row level security;

-- ── Privileges, verified against the database ──────────────────────────────
do $$
declare
  t text := 're_outright_discounts';
  r text;
  p text;
begin
  if not exists (select 1 from pg_roles where rolname = 'service_role') then
    raise notice 'service_role absent — not a Supabase database, skipping grants';
    return;
  end if;

  execute format('grant select, insert on public.%I to service_role', t);
  execute format('revoke all on public.%I from anon, authenticated, PUBLIC', t);
  -- A GRANT only adds, and the platform's default privileges have already given
  -- service_role everything on a new public table.
  execute format('revoke update, delete, truncate on public.%I from service_role', t);

  if not has_table_privilege('service_role', 'public.' || t, 'SELECT') or not has_table_privilege('service_role', 'public.' || t, 'INSERT') then
    raise exception 'migration 118: service_role cannot select and insert public.% — the application would fail. Nothing was changed.', t;
  end if;
  foreach p in array array['UPDATE', 'DELETE', 'TRUNCATE'] loop
    if has_table_privilege('service_role', 'public.' || t, p) then
      raise exception 'migration 118: service_role still holds % on public.% after the revoke. Nothing was changed.', p, t;
    end if;
  end loop;
  foreach r in array array['anon', 'authenticated'] loop
    if not exists (select 1 from pg_roles where rolname = r) then continue; end if;
    foreach p in array array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE'] loop
      if has_table_privilege(r, 'public.' || t, p) then
        raise exception 'migration 118: % holds % on public.% — the browser key must reach nothing here. Nothing was changed.', r, p, t;
      end if;
    end loop;
  end loop;

  foreach p in array array['SELECT', 'INSERT', 'UPDATE'] loop
    if not has_column_privilege('service_role', 'public.re_org_settings', 'outright_pay_by_days', p) then
      raise exception 'migration 118: service_role lacks % on re_org_settings.outright_pay_by_days. Nothing was changed.', p;
    end if;
  end loop;
end $$;

-- Self-registers in the migrations ledger (migrations/082).
insert into schema_migrations (filename) values ('118_outright_sales.sql')
  on conflict (filename) do nothing;
