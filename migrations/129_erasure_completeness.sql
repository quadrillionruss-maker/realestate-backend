-- ============================================================
-- NDPR — erasure reaches everything that names the buyer (audit C1-M6, Phase 2 item 8).
--
-- What erasure used to leave behind, and what this does about it:
--
--   1. The project timeline (re_project_events, migrations/079) stores
--      customer_name in event_data, and no erasure function touched it. The
--      scrub now replaces the name on every event about the buyer (by their id,
--      or by one of their reservations) with "buyer #<first 8 of the id>" — the
--      same token the audit log gets — and redacts their name, email or phone
--      wherever else an event's data holds it. Amounts and dates stay: the
--      timeline is the project's history, and without the name it is nobody's.
--
--   2. Free text added since migration 100 that a person may type a buyer's name
--      into: why a sale with money on it was closed (re_reservation_closures.reason,
--      125), why a payment was recorded as received more than 30 days back
--      (re_payments.received_reason, 126), why an outright price was discounted
--      (re_outright_discounts.reason_text, 118). Each becomes "Removed at the
--      buyer's request." — long enough for every one of their length checks.
--      re_payment_provider_events (127) holds no personal data. The WhatsApp
--      consent note is cleared by migration 115's trigger, and a pending contact
--      change by erasureService, as before.
--
--   3. Stored files. Every render of a document is a new timestamped file and the
--      row keeps only the latest path; voiding a payment blanks its receipt's path
--      and leaves the file. Anonymisation (migrations/102) removed only the files a
--      row still pointed at, so older versions and voided receipts stayed in
--      Storage for good. Every file of a buyer lives under a folder named by one of
--      their ids, so re_buyer_storage_prefixes returns those folders —
--        <org>/<document>/  and  <org>/receipts/<document>/   every document of their
--                                                            reservations, voided and
--                                                            soft-deleted ones too
--        <org>/<reservation>/                                 financing letters, handover
--                                                            certificates, demand letters
--        <org>/escrow/<holding>/                              custodian files
--        <org>/snags/<checklist>/                             snag photos
--      — and erasureService removes everything under them after the database step
--      commits (hard delete: read before the delete; anonymisation: read after it).
--      During retention no file is touched, as before.
--
--   4. Buyers erased before this migration: the scrub is run again for each of them
--      (idempotent), and an event naming a buyer who is no longer on record at all
--      (hard deleted) loses the name by its customer_id.
--
-- re_buyer_scrub is replaced (its current definition is 100's; this is that one plus
-- the sections marked 129). The entry points that call it — re_buyer_scrub_preview
-- (116), re_erase_buyer_partial (116), re_anonymise_buyer (102), re_hard_delete_buyer
-- (116) — call it by name and are NOT replaced; nor is admin_wipe_organization (124
-- stays the current wipe). No new table. Workspace wipes, backup ZIPs and groups are
-- handled in the application (adminService, backupService).
--
-- Safe to re-run.
-- ============================================================

-- re_buyer_scrub — 100's, plus the sections marked 129.
create or replace function re_buyer_scrub(p_org uuid, p_customer uuid)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  pat text;
  nm text := 'buyer #' || left(p_customer::text, 8);
  ph text := '[erased at the buyer''s request]';   -- 20+ chars: re_hardship_requests.reason is length-checked
  gone text := '[erased]';
  -- 129: one sentence for the reasons a person typed about this buyer's money or
  -- sale. 10+ characters: every one of those columns has a minimum length.
  rr text := 'Removed at the buyer''s request.';
  n integer;
  counts jsonb := '{}'::jsonb;
begin
  pat := coalesce(re_buyer_redact_pattern(re_buyer_needles(p_org, p_customer)), '(?!)');

  -- ── Linked to the buyer by a column: replaced wholesale ──────────────────
  update re_messages set message = ph
   where organization_id = p_org and customer_id = p_customer and message <> ph;
  get diagnostics n = row_count; counts := counts || jsonb_build_object('messages', n);

  update re_activities set notes = ph
   where organization_id = p_org and customer_id = p_customer and notes <> ph;
  get diagnostics n = row_count; counts := counts || jsonb_build_object('activities', n);

  update re_hardship_requests set reason = ph
   where organization_id = p_org and customer_id = p_customer and reason <> ph;
  get diagnostics n = row_count; counts := counts || jsonb_build_object('hardship_requests', n);

  update re_financing_requests set notes = ph
   where organization_id = p_org and customer_id = p_customer and notes is not null and notes <> ph;
  get diagnostics n = row_count; counts := counts || jsonb_build_object('financing_requests', n);

  -- A scheduled message that has not gone out must not go out after erasure.
  update re_scheduled_messages
     set message = ph, status = case when status = 'pending' then 'cancelled' else status end
   where organization_id = p_org and customer_id = p_customer and (message <> ph or status = 'pending');
  get diagnostics n = row_count; counts := counts || jsonb_build_object('scheduled_messages', n);

  update re_community_posts set content = ph
   where organization_id = p_org and customer_id = p_customer and content <> ph;
  get diagnostics n = row_count; counts := counts || jsonb_build_object('community_posts', n);

  update re_community_replies set content = ph
   where organization_id = p_org and customer_id = p_customer and content <> ph;
  get diagnostics n = row_count; counts := counts || jsonb_build_object('community_replies', n);

  update re_portal_notifications set body = ph
   where organization_id = p_org and customer_id = p_customer and body is not null and body <> ph;
  get diagnostics n = row_count; counts := counts || jsonb_build_object('portal_notifications', n);

  update re_satisfaction_surveys set comments = null
   where organization_id = p_org and customer_id = p_customer and comments is not null;
  get diagnostics n = row_count; counts := counts || jsonb_build_object('survey_comments', n);

  update re_payment_promises set spoke_to = null, notes = case when notes is null then null else ph end
   where organization_id = p_org and customer_id = p_customer and (spoke_to is not null or (notes is not null and notes <> ph));
  get diagnostics n = row_count; counts := counts || jsonb_build_object('promise_notes', n);

  -- 129: why a sale with money on it was closed (migrations/125), why a payment was
  -- recorded as received more than 30 days back (126), why an outright price was
  -- discounted (118). The outcome, the dates and every figure stay.
  update re_reservation_closures set reason = rr
   where organization_id = p_org and reason <> rr
     and reservation_id in (select id from re_reservations where customer_id = p_customer and organization_id = p_org);
  get diagnostics n = row_count; counts := counts || jsonb_build_object('closure_reasons', n);

  update re_payments set received_reason = rr
   where organization_id = p_org and received_reason is not null and received_reason <> rr
     and schedule_id in (
       select s.id from re_installment_schedule s
         join re_installment_plans pl on pl.id = s.plan_id
         join re_reservations r on r.id = pl.reservation_id
        where r.customer_id = p_customer and r.organization_id = p_org);
  get diagnostics n = row_count; counts := counts || jsonb_build_object('received_reasons', n);

  update re_outright_discounts set reason_text = rr
   where organization_id = p_org and reason_text is not null and reason_text <> rr
     and reservation_id in (select id from re_reservations where customer_id = p_customer and organization_id = p_org);
  get diagnostics n = row_count; counts := counts || jsonb_build_object('discount_reasons', n);

  -- 129: the project timeline (migrations/079). An event about this buyer — by their
  -- id, or by one of their reservations — loses the name; any event whose data holds
  -- their name, email or phone is redacted like the audit log. Amounts and dates stay.
  update re_project_events e
     set event_data = re_redact_jsonb(
           case when e.event_data ? 'customer_name'
                 and (e.event_data->>'customer_id' = p_customer::text
                      or e.event_data->>'reservation_id' in (
                           select r.id::text from re_reservations r
                            where r.customer_id = p_customer and r.organization_id = p_org))
                then jsonb_set(e.event_data, '{customer_name}', to_jsonb(nm))
                else e.event_data end,
           pat, nm)
   where e.organization_id = p_org
     and ((e.event_data ? 'customer_name'
           and coalesce(e.event_data->>'customer_name', '') not in ('', nm)
           and (e.event_data->>'customer_id' = p_customer::text
                or e.event_data->>'reservation_id' in (
                     select r.id::text from re_reservations r
                      where r.customer_id = p_customer and r.organization_id = p_org)))
          or e.event_data::text ~* pat);
  get diagnostics n = row_count; counts := counts || jsonb_build_object('project_events', n);

  -- ── Not linked by a column: found by what the text says ──────────────────
  -- The delivery record survives (it is evidence that something was sent);
  -- who it was sent to and what it said does not.
  update re_notifications
     set recipient = gone, subject = case when subject is null then null else gone end, body = gone
   where organization_id = p_org and not (recipient = gone and body = gone)
     and (recipient ~* pat or coalesce(subject, '') ~* pat or body ~* pat or related_id = p_customer);
  get diagnostics n = row_count; counts := counts || jsonb_build_object('notifications', n);

  update re_ai_conversations
     set question = re_redact_text(question, pat, nm),
         answer = re_redact_text(answer, pat, nm),
         context_snapshot = re_redact_jsonb(context_snapshot, pat, nm)
   where organization_id = p_org
     and (question ~* pat or answer ~* pat or context_snapshot::text ~* pat);
  get diagnostics n = row_count; counts := counts || jsonb_build_object('ai_conversations', n);

  update re_ai_feedback
     set question = re_redact_text(question, pat, nm), answer = re_redact_text(answer, pat, nm)
   where organization_id = p_org and (question ~* pat or answer ~* pat);
  get diagnostics n = row_count; counts := counts || jsonb_build_object('ai_feedback', n);

  update re_ai_proactive_insights
     set message = re_redact_text(message, pat, nm), question = re_redact_text(question, pat, nm)
   where organization_id = p_org and (message ~* pat or question ~* pat);
  get diagnostics n = row_count; counts := counts || jsonb_build_object('ai_insights', n);

  update re_ai_briefs
     set summary = re_redact_text(summary, pat, nm), payload = re_redact_jsonb(payload, pat, nm)
   where organization_id = p_org and (summary ~* pat or payload::text ~* pat);
  get diagnostics n = row_count; counts := counts || jsonb_build_object('briefs', n);

  update re_tasks
     set title = re_redact_text(title, pat, nm), notes = re_redact_text(notes, pat, nm)
   where organization_id = p_org and (title ~* pat or coalesce(notes, '') ~* pat);
  get diagnostics n = row_count; counts := counts || jsonb_build_object('tasks', n);

  update re_agent_actions set outcome = re_redact_text(outcome, pat, nm)
   where organization_id = p_org and outcome ~* pat;
  get diagnostics n = row_count; counts := counts || jsonb_build_object('agent_actions', n);

  update re_decision_ledger
     set archta_recommendation = re_redact_jsonb(archta_recommendation, pat, nm),
         human_decision = re_redact_jsonb(human_decision, pat, nm)
   where organization_id = p_org and customer_id = p_customer
     and (coalesce(archta_recommendation::text, '') ~* pat or coalesce(human_decision::text, '') ~* pat);
  get diagnostics n = row_count; counts := counts || jsonb_build_object('decision_ledger', n);

  -- The audit log keeps every entry. Names become "buyer #<id>". An undo
  -- snapshot that holds the buyer's details is dropped, and the entry is no
  -- longer reversible — undoing it would write the personal data back.
  update re_audit_log
     set summary = re_redact_text(summary, pat, nm),
         metadata = re_redact_jsonb(metadata, pat, nm),
         reversal_data = case when coalesce(reversal_data::text, '') ~* pat then null else reversal_data end,
         reversible = case when coalesce(reversal_data::text, '') ~* pat then false else reversible end
   where organization_id = p_org
     and (coalesce(summary, '') ~* pat or metadata::text ~* pat or coalesce(reversal_data::text, '') ~* pat);
  get diagnostics n = row_count; counts := counts || jsonb_build_object('audit_entries', n);

  return counts;
end;
$$;

-- The Storage folders that hold a buyer's files. Ids only; no personal data.
create or replace function re_buyer_storage_prefixes(p_org uuid, p_customer uuid)
returns text[]
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  with res as (
    select id from re_reservations where customer_id = p_customer and organization_id = p_org
  )
  select coalesce(array_agg(distinct x.p order by x.p), '{}'::text[]) from (
    select p_org::text || '/' || r.id::text || '/' as p from res r
    union all
    select p_org::text || '/' || d.id::text || '/' from re_documents d
     where d.organization_id = p_org and d.reservation_id in (select id from res)
    union all
    select p_org::text || '/receipts/' || d.id::text || '/' from re_documents d
     where d.organization_id = p_org and d.reservation_id in (select id from res)
    union all
    select p_org::text || '/escrow/' || h.id::text || '/' from re_escrow_holdings h
     where h.organization_id = p_org and h.reservation_id in (select id from res)
    union all
    select p_org::text || '/snags/' || hc.id::text || '/' from re_handover_checklists hc
     where hc.organization_id = p_org and hc.reservation_id in (select id from res)
  ) x
$$;

-- ── Buyers erased before this migration ─────────────────────────────────────
do $$
declare
  c record;
  n_buyers integer := 0;
  n_orphan integer;
begin
  for c in
    select id, organization_id from re_customers
     where erasure_partial_at is not null or anonymised_at is not null
  loop
    perform re_buyer_scrub(c.organization_id, c.id);
    n_buyers := n_buyers + 1;
  end loop;

  update re_project_events e
     set event_data = jsonb_set(e.event_data, '{customer_name}',
                                to_jsonb('buyer #' || left(e.event_data->>'customer_id', 8)))
   where e.event_data ? 'customer_name'
     and coalesce(e.event_data->>'customer_name', '') <> ''
     and coalesce(e.event_data->>'customer_id', '') <> ''
     and e.event_data->>'customer_name' <> 'buyer #' || left(e.event_data->>'customer_id', 8)
     and not exists (select 1 from re_customers rc where rc.id::text = e.event_data->>'customer_id');
  get diagnostics n_orphan = row_count;

  raise notice 'migration 129: scrubbed again for % erased buyer(s); % timeline event(s) of buyers no longer on record lost the name',
    n_buyers, n_orphan;
end $$;

-- ── Privileges, re-asserted and checked against the database ─────────────────
do $$
declare
  r text;
  f text;
begin
  if not exists (select 1 from pg_roles where rolname = 'service_role') then
    raise notice 'service_role absent — not a Supabase database, skipping grants';
    return;
  end if;

  -- The scrub is an internal (migrations/100): reachable only from the SECURITY
  -- DEFINER entry points, which run as its owner. Nobody calls it over the API.
  execute 'revoke all on function public.re_buyer_scrub(uuid, uuid) from public, anon, authenticated, service_role';
  foreach r in array array['service_role', 'anon', 'authenticated'] loop
    if not exists (select 1 from pg_roles where rolname = r) then continue; end if;
    if has_function_privilege(r, 'public.re_buyer_scrub(uuid, uuid)', 'EXECUTE') then
      raise exception 'migration 129: % can execute re_buyer_scrub — it must be reachable only from the erasure functions. Nothing was changed.', r;
    end if;
  end loop;

  -- The folders function: the server calls it, nobody else.
  execute 'revoke all on function public.re_buyer_storage_prefixes(uuid, uuid) from public, anon, authenticated';
  execute 'grant execute on function public.re_buyer_storage_prefixes(uuid, uuid) to service_role';
  if not has_function_privilege('service_role', 'public.re_buyer_storage_prefixes(uuid, uuid)', 'EXECUTE') then
    raise exception 'migration 129: service_role cannot execute re_buyer_storage_prefixes';
  end if;
  foreach r in array array['anon', 'authenticated'] loop
    if not exists (select 1 from pg_roles where rolname = r) then continue; end if;
    if has_function_privilege(r, 'public.re_buyer_storage_prefixes(uuid, uuid)', 'EXECUTE') then
      raise exception 'migration 129: % can execute re_buyer_storage_prefixes. Nothing was changed.', r;
    end if;
  end loop;

  -- The entry points still answer to service_role, and to nobody else.
  foreach f in array array[
    're_buyer_scrub_preview(uuid, uuid)', 're_erase_buyer_partial(uuid, uuid, date)',
    're_anonymise_buyer(uuid, uuid)', 're_hard_delete_buyer(uuid, uuid)'
  ] loop
    if not has_function_privilege('service_role', 'public.' || f, 'EXECUTE') then
      raise exception 'migration 129: service_role cannot execute %', f;
    end if;
    foreach r in array array['anon', 'authenticated'] loop
      if not exists (select 1 from pg_roles where rolname = r) then continue; end if;
      if has_function_privilege(r, 'public.' || f, 'EXECUTE') then
        raise exception 'migration 129: % can execute %. Nothing was changed.', r, f;
      end if;
    end loop;
  end loop;
end $$;

-- Self-registers in the migrations ledger (migrations/082).
insert into schema_migrations (filename) values ('129_erasure_completeness.sql')
  on conflict (filename) do nothing;
