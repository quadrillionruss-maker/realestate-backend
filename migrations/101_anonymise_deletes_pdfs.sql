-- ============================================================
-- NDPR — when the retention period ends, the stored PDFs go too.
--
-- migrations/100's re_anonymise_buyer cleared a buyer's name, phone and email
-- but, by the owner's first decision, left the receipts and allocation letters
-- they were printed on untouched — which still carried the name. Decided since:
-- once the retention period has ended and a buyer is anonymised, their stored
-- files are deleted and their storage paths cleared. During retention nothing
-- is regenerated, redacted or removed; that has not changed.
--
-- This replaces re_anonymise_buyer. The function cannot delete from Storage —
-- that is an HTTP call — so it does the half that must be one transaction with
-- the anonymisation: it clears every storage path that points at one of the
-- buyer's files, and RETURNS those paths. erasureService.anonymiseDue removes
-- the objects after the commit and reports any it could not (a file that
-- outlives its row is a leak we can name; a row that outlives its file would
-- be a broken record).
--
-- What is covered, all in the private documents bucket:
--   * re_documents.storage_path / signed_storage_path / file_url — receipts,
--     allocation letters, deeds, agreements, powers of attorney;
--   * re_escrow_documents — the row is soft-deleted and its path emptied
--     (storage_path is NOT NULL, and a custodian's file with no file is not a
--     record worth showing);
--   * re_snagging_items.photo_url.
-- The document ROWS stay: a payment still points at its receipt, the legal
-- timeline still lists the letter. A download of a cleared one answers "not
-- generated" (documentService.getDownloadUrl) rather than failing.
--
-- NOT cleared here, and flagged in CLAUDE.md: re_documents.signature_data and
-- signed_ip, the buyer's captured signature and IP on a signed document.
--
-- Safe to re-run. 100 is already applied on staging, so this is its own file.
-- ============================================================

create or replace function re_anonymise_buyer(p_org uuid, p_customer uuid)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  c record;
  scrub jsonb;
  payers integer;
  paths text[];
  n_docs integer;
  n_escrow integer;
  n_snags integer;
begin
  select erasure_partial_at, erasure_anonymise_after, anonymised_at into c
    from re_customers where id = p_customer and organization_id = p_org for update;
  if not found then raise exception 'buyer not found' using errcode = 'P0002'; end if;
  if c.anonymised_at is not null then
    return jsonb_build_object('mode', 'already_anonymised', 'storage_paths', '[]'::jsonb);
  end if;
  if c.erasure_partial_at is null or c.erasure_anonymise_after is null or c.erasure_anonymise_after > current_date then
    raise exception 'retention period has not ended' using errcode = 'P0902';
  end if;

  -- Once more, while the name is still there to be found: anything written
  -- about this buyer since the partial erasure (a payment, a note) is caught.
  scrub := re_buyer_scrub(p_org, p_customer);

  update re_payments set payer_name = null
   where payer_name is not null and organization_id = p_org
     and schedule_id in (
       select s.id from re_installment_schedule s
         join re_installment_plans pl on pl.id = s.plan_id
         join re_reservations r on r.id = pl.reservation_id
        where r.customer_id = p_customer and r.organization_id = p_org);
  get diagnostics payers = row_count;

  -- ── The stored files ──
  select coalesce(array_agg(distinct p) filter (where p is not null and p <> ''), '{}') into paths from (
    select unnest(array[d.storage_path, d.signed_storage_path]) as p
      from re_documents d join re_reservations r on r.id = d.reservation_id
     where r.customer_id = p_customer and r.organization_id = p_org
    union all
    select e.storage_path
      from re_escrow_documents e
      join re_escrow_holdings h on h.id = e.holding_id
      join re_reservations r on r.id = h.reservation_id
     where r.customer_id = p_customer and r.organization_id = p_org
    union all
    select si.photo_url
      from re_snagging_items si
      join re_handover_checklists hc on hc.id = si.checklist_id
      join re_reservations r on r.id = hc.reservation_id
     where r.customer_id = p_customer and r.organization_id = p_org
  ) all_paths;

  update re_documents set storage_path = null, signed_storage_path = null, file_url = null
   where organization_id = p_org
     and reservation_id in (select id from re_reservations where customer_id = p_customer and organization_id = p_org)
     and (storage_path is not null or signed_storage_path is not null or file_url is not null);
  get diagnostics n_docs = row_count;

  update re_escrow_documents set storage_path = '', deleted_at = coalesce(deleted_at, now())
   where organization_id = p_org and storage_path <> ''
     and holding_id in (
       select h.id from re_escrow_holdings h join re_reservations r on r.id = h.reservation_id
        where r.customer_id = p_customer and r.organization_id = p_org);
  get diagnostics n_escrow = row_count;

  update re_snagging_items set photo_url = null
   where organization_id = p_org and photo_url is not null
     and checklist_id in (
       select hc.id from re_handover_checklists hc join re_reservations r on r.id = hc.reservation_id
        where r.customer_id = p_customer and r.organization_id = p_org);
  get diagnostics n_snags = row_count;

  update re_customers
     set full_name = 'Erased buyer', email = null, phone = null, anonymised_at = now()
   where id = p_customer and organization_id = p_org;

  return jsonb_build_object(
    'mode', 'anonymised',
    'scrubbed', scrub,
    'payer_names_cleared', payers,
    'documents_cleared', n_docs,
    'escrow_documents_cleared', n_escrow,
    'snag_photos_cleared', n_snags,
    'storage_paths', to_jsonb(paths)
  );
end;
$$;

-- CREATE OR REPLACE keeps the grants 100 set; restated so this file stands on
-- its own and a database that somehow lost them gets them back.
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'service_role') then
    raise notice 'service_role absent — not a Supabase database, skipping grants';
    return;
  end if;
  revoke all on function public.re_anonymise_buyer(uuid, uuid) from public, anon, authenticated;
  grant execute on function public.re_anonymise_buyer(uuid, uuid) to service_role;
end $$;

-- Self-registers in the migrations ledger (migrations/082) so the Health
-- tab's "applied" status is a straight lookup, not a hand-maintained map.
insert into schema_migrations (filename) values ('101_anonymise_deletes_pdfs.sql')
  on conflict (filename) do nothing;
