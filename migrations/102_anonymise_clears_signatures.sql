-- ============================================================
-- NDPR — at the end of retention, the captured signature and IP go too.
--
-- migrations/101 deleted a buyer's stored PDFs and cleared their paths when the
-- retention period ends and the buyer is anonymised, but left two columns on
-- re_documents that hold personal data of their own: signature_data (a drawn
-- signature as a PNG data URL, or the name the buyer typed) and signed_ip (the
-- address the signing request came from). Decided since: they go in the same
-- step as the PDFs, and only then.
--
--   * During retention nothing changes. Partial erasure (migrations/100) does
--     not touch them, and neither does anything else before anonymisation.
--   * At anonymisation both are set to NULL on every re_documents row of the
--     buyer's reservations — superseded versions too, because a regeneration
--     keeps the old row's signature as its own record (documentService, SECTION
--     10) and that copy is just as much the buyer's.
--   * signed_at, signature_type and status stay: that a document was signed,
--     when, and by which method, is the record; what the signature looked like
--     and where it came from is the personal part. A signed document whose
--     signature has been cleared still reads as signed.
--   * The count is returned as signatures_cleared, next to documents_cleared.
--
--   * The same address is also written into the audit entry for the signing
--     (action 'document.signed', entity re_documents, metadata.signed_ip —
--     documentService.applySignature). At the same step the signed_ip KEY is
--     removed from that metadata for every document of the buyer's reservations.
--     The entry itself stays, and so does every other key in it (signature_type
--     and whatever else), and its summary — "<type> signed by the buyer" — never
--     held a name. Entries for other documents are not touched. The count is
--     returned as audit_ips_cleared.
--   * re_audit_log.ip (the caller's address on an entry written for a staff
--     request) is a different column and is not touched: it is the staff member's,
--     and the signing entry is written by the system with ip = null.
--
-- This replaces re_anonymise_buyer again (CREATE OR REPLACE; 101 is applied on
-- staging, so this is its own file). Safe to re-run.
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
  n_sigs integer;
  n_audit_ips integer;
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

  -- The captured signature and signing IP. Same rows as above, but a row can
  -- hold them with no stored file at all (the PDF already gone), so this is its
  -- own statement rather than part of the paths update's predicate.
  update re_documents set signature_data = null, signed_ip = null
   where organization_id = p_org
     and reservation_id in (select id from re_reservations where customer_id = p_customer and organization_id = p_org)
     and (signature_data is not null or signed_ip is not null);
  get diagnostics n_sigs = row_count;

  -- The audit entry for the signing holds the same address. Only the key goes;
  -- the entry, its summary and every other metadata key stay. Keyed by the
  -- document, so it also reaches a document a later step soft-deleted.
  update re_audit_log set metadata = metadata - 'signed_ip'
   where organization_id = p_org
     and action = 'document.signed' and entity_type = 're_documents'
     and metadata ? 'signed_ip'
     and entity_id in (
       select d.id from re_documents d
         join re_reservations r on r.id = d.reservation_id
        where r.customer_id = p_customer and r.organization_id = p_org and d.organization_id = p_org);
  get diagnostics n_audit_ips = row_count;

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
    'signatures_cleared', n_sigs,
    'audit_ips_cleared', n_audit_ips,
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
insert into schema_migrations (filename) values ('102_anonymise_clears_signatures.sql')
  on conflict (filename) do nothing;
