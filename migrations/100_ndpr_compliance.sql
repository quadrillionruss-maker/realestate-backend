-- ============================================================
-- NDPR / NDPA compliance — buyer consent, erasure requests, erasure
-- execution, and a complete admin workspace wipe.
--
-- Four parts, one file, because they are one feature:
--
--   1. re_customers consent + erasure state (columns, not a new table).
--   2. re_approval_requests learns the 'erasure' request type, and records
--      the owner's reason and when the erasure was carried out.
--   3. The erasure functions. They are database functions, not a sequence of
--      calls from Node, for the reason admin_wipe_organization (039) is: a
--      plpgsql body is ONE transaction, so an erasure either fully happens or
--      leaves the buyer exactly as they were — never half-erased. They also
--      run under PGlite in `npm run test:schema`, so the rules are tested
--      against the real engine rather than described.
--   4. admin_wipe_organization replaced by a version that clears EVERY table
--      carrying organization_id (the 039 version predated ~45 of them and
--      relied on foreign keys that, for a handful, did not cascade — see the
--      list in the loop below). A schema test now fails if a future table is
--      left out.
--
-- ── The erasure model (decided by the owner of the product; the retention
--    figure is a PLACEHOLDER pending legal advice) ──────────────────────────
--   * A buyer with NO payments, receipts, letters, escrow holdings or legal
--     cases (the last two added as a conservative reading) — live,
--     voided or soft-deleted — is HARD DELETED, along with their reservations
--     and everything hanging off them. Units they held are released.
--   * A buyer WITH such records gets a PARTIAL erasure now: personal free text
--     is scrubbed everywhere, portal links are revoked, marketing is switched
--     off. Identity fields (name, phone, email) stay on the financial record
--     until the retention period ends; then re_anonymise_buyer clears them.
--     Existing receipt / allocation-letter PDFs are never touched.
--   * The retention period is NOT in this file. Node computes the date and
--     passes it in (config/env.js, ERASURE_RETENTION_YEARS).
--   * The audit log keeps every entry. A buyer's name, email and phone inside
--     a summary / metadata is replaced with "buyer #<first 8 of id>".
--
-- ── What the free-text scrub can and cannot do ────────────────────────────
-- Text that is linked to a buyer by a column (messages, notes, hardship and
-- financing text …) is replaced wholesale. Text that is not (notifications,
-- audit summaries, AI conversations, tasks, briefs) is matched against the
-- buyer's full name, email and phone in their stored forms, case-insensitively.
-- A mention by first name only, or by a phone in a format never stored, is not
-- found. The preview says so; nothing here pretends otherwise.
--
-- Safe to re-run.
-- ============================================================

-- ── 1. Consent and erasure state on the buyer ───────────────────────────────
alter table re_customers add column if not exists consent_given_at timestamptz;
alter table re_customers add column if not exists consent_notice_version text;
alter table re_customers add column if not exists consent_source text;
-- Honoured by campaignService for every channel. whatsapp_opt_out (028) keeps
-- doing what it did for the agents; this is the broader, bulk-message switch.
alter table re_customers add column if not exists marketing_opt_out boolean not null default false;
alter table re_customers add column if not exists erasure_partial_at timestamptz;
alter table re_customers add column if not exists erasure_anonymise_after date;
alter table re_customers add column if not exists anonymised_at timestamptz;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 're_customers_consent_source_check') then
    alter table re_customers add constraint re_customers_consent_source_check
      check (consent_source is null or consent_source in ('portal', 'staff'));
  end if;
end $$;

-- The daily job's "who is due" query.
create index if not exists idx_re_customers_anonymise_due
  on re_customers (erasure_anonymise_after)
  where anonymised_at is null and erasure_anonymise_after is not null;

-- ── 2. The approval queue learns 'erasure' ──────────────────────────────────
alter table re_approval_requests drop constraint if exists re_approval_requests_request_type_check;
alter table re_approval_requests add constraint re_approval_requests_request_type_check
  check (request_type in (
    'payment_plan_modification', 'restructure', 'hardship', 'financing',
    'joint_sale', 'bulk_waive', 'undo_action', 'erasure'
  ));
-- Both an approval and a rejection carry a reason; rejection_reason (092)
-- keeps meaning "why it was refused", this is the owner's note either way.
alter table re_approval_requests add column if not exists decision_reason text;
-- Approving an erasure authorises it; it does not carry it out. The owner does
-- that separately, after seeing the preview. These two columns hold no
-- personal data — counts and a mode — and they are what lets the queue show
-- "approved, not yet carried out" and keeps a record once a hard-deleted
-- buyer's row no longer exists.
alter table re_approval_requests add column if not exists executed_at timestamptz;
alter table re_approval_requests add column if not exists execution_result jsonb;

-- ── 3. Erasure functions ────────────────────────────────────────────────────

-- The strings that identify a buyer inside free text.
create or replace function re_buyer_needles(p_org uuid, p_customer uuid)
returns text[]
language plpgsql
stable
as $$
declare
  c record;
  digits text;
  found_needles text[] := '{}';
begin
  select full_name, email, phone into c
    from re_customers where id = p_customer and organization_id = p_org;
  if not found then return '{}'; end if;

  if c.full_name is not null and c.full_name <> 'Erased buyer' then
    found_needles := found_needles || btrim(c.full_name);
  end if;
  if c.email is not null then
    found_needles := found_needles || lower(btrim(c.email));
  end if;
  digits := regexp_replace(coalesce(c.phone, ''), '\D', '', 'g');
  if length(digits) >= 10 then
    found_needles := found_needles || array[
      btrim(c.phone), right(digits, 10), '234' || right(digits, 10),
      '0' || right(digits, 10), '+234' || right(digits, 10)
    ];
  end if;

  -- Under four characters would shred unrelated text ("Al", "Ann").
  return coalesce((select array_agg(distinct n) from unnest(found_needles) n where length(n) >= 4), '{}');
end;
$$;

-- One alternation, longest first, every regex metacharacter escaped.
create or replace function re_buyer_redact_pattern(p_needles text[])
returns text
language sql
immutable
as $$
  select string_agg(regexp_replace(n, '([.^$*+?()\[\]{}|\\])', '\\\1', 'g'), '|' order by length(n) desc)
    from unnest(p_needles) n
$$;

create or replace function re_redact_text(p_text text, p_pattern text, p_with text)
returns text
language sql
immutable
as $$
  select case when p_text is null or p_pattern is null then p_text
              else regexp_replace(p_text, p_pattern, p_with, 'gi') end
$$;

-- jsonb is redacted through its text form. If that ever produced something
-- that is not JSON, the value is replaced rather than left holding the data.
create or replace function re_redact_jsonb(p_json jsonb, p_pattern text, p_with text)
returns jsonb
language plpgsql
immutable
as $$
begin
  if p_json is null or p_pattern is null then return p_json; end if;
  return regexp_replace(p_json::text, p_pattern, p_with, 'gi')::jsonb;
exception when others then
  return jsonb_build_object('redacted', true);
end;
$$;

-- What a buyer's erasure would touch that the scrub does not: money, legal
-- paperwork and structure. "financial" is the set of records that must be
-- RETAINED, and any of them forces partial erasure instead of a hard delete:
-- payments, documents (receipts, letters, deeds), escrow holdings and — beyond
-- the three the owner named — legal cases, which are a legal record, not
-- housekeeping. Counts everything, soft-deleted rows included —
-- a voided or deleted payment is still a financial fact.
create or replace function re_buyer_erasure_footprint(p_org uuid, p_customer uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  pays integer; last_pay timestamptz;
  docs integer; last_doc timestamptz;
  esc integer; last_esc timestamptz;
  res integer; plans integer; sched integer; comm integer; legal integer; snag integer;
  refs integer; ledger integer; outcomes integer; handovers integer;
begin
  select count(*), max(p.paid_at) into pays, last_pay
    from re_payments p
    join re_installment_schedule s on s.id = p.schedule_id
    join re_installment_plans pl on pl.id = s.plan_id
    join re_reservations r on r.id = pl.reservation_id
   where r.customer_id = p_customer and r.organization_id = p_org;

  select count(*), max(d.created_at) into docs, last_doc
    from re_documents d join re_reservations r on r.id = d.reservation_id
   where r.customer_id = p_customer and r.organization_id = p_org;

  select count(*), max(h.created_at) into esc, last_esc
    from re_escrow_holdings h join re_reservations r on r.id = h.reservation_id
   where r.customer_id = p_customer and r.organization_id = p_org;

  select count(*) into res from re_reservations where customer_id = p_customer and organization_id = p_org;

  select count(*) into plans
    from re_installment_plans pl join re_reservations r on r.id = pl.reservation_id
   where r.customer_id = p_customer and r.organization_id = p_org;

  select count(*) into sched
    from re_installment_schedule s
    join re_installment_plans pl on pl.id = s.plan_id
    join re_reservations r on r.id = pl.reservation_id
   where r.customer_id = p_customer and r.organization_id = p_org;

  select count(*) into comm
    from re_commissions c join re_reservations r on r.id = c.reservation_id
   where r.customer_id = p_customer and r.organization_id = p_org;

  select count(*) into legal from re_legal_cases where customer_id = p_customer and organization_id = p_org;

  select count(*) into snag
    from re_snagging_items si
    join re_handover_checklists hc on hc.id = si.checklist_id
    join re_reservations r on r.id = hc.reservation_id
   where r.customer_id = p_customer and r.organization_id = p_org and si.photo_url is not null;

  select count(*) into handovers
    from re_handover_checklists hc join re_reservations r on r.id = hc.reservation_id
   where r.customer_id = p_customer and r.organization_id = p_org;

  select count(*) into refs from re_customer_referrals
   where organization_id = p_org and (referring_customer_id = p_customer or referred_customer_id = p_customer);
  select count(*) into ledger from re_decision_ledger where customer_id = p_customer and organization_id = p_org;
  select count(*) into outcomes from re_action_outcomes where customer_id = p_customer and organization_id = p_org;

  return jsonb_build_object(
    'financial', jsonb_build_object(
      'payments', pays, 'documents', docs, 'escrow_holdings', esc, 'legal_cases', legal,
      'last_record_at', greatest(last_pay, last_doc, last_esc)
    ),
    'related', jsonb_build_object(
      'reservations', res, 'installment_plans', plans, 'installment_rows', sched,
      'commissions', comm, 'legal_cases', legal, 'handover_checklists', handovers,
      'snag_photos', snag, 'referrals', refs, 'decision_ledger', ledger, 'action_outcomes', outcomes
    )
  );
end;
$$;

-- The scrub. Replaces personal free text; keeps every row. Returns how many
-- rows of each kind it changed. Used by all three erasure paths, and — inside
-- a subtransaction that is then rolled back — by the preview, so the preview
-- and the real thing cannot disagree.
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

-- What the scrub WOULD change, without changing it: it runs, reports, and is
-- rolled back with a deliberate error that is caught here.
create or replace function re_buyer_scrub_preview(p_org uuid, p_customer uuid)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  counts jsonb := '{}'::jsonb;
begin
  begin
    counts := re_buyer_scrub(p_org, p_customer);
    raise exception 'dry run' using errcode = 'P0900';
  exception when sqlstate 'P0900' then
    null;  -- local variables survive the rollback; the table changes do not
  end;
  return counts;
end;
$$;

-- PARTIAL erasure: the buyer has financial records that must be retained.
create or replace function re_erase_buyer_partial(p_org uuid, p_customer uuid, p_anonymise_after date)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  scrub jsonb;
begin
  perform 1 from re_customers where id = p_customer and organization_id = p_org for update;
  if not found then raise exception 'buyer not found' using errcode = 'P0002'; end if;

  scrub := re_buyer_scrub(p_org, p_customer);

  update re_customers
     set whatsapp_opt_out = true,
         marketing_opt_out = true,
         portal_token_version = coalesce(portal_token_version, 0) + 1,   -- every portal link stops working
         erasure_partial_at = coalesce(erasure_partial_at, now()),
         erasure_anonymise_after = p_anonymise_after
   where id = p_customer and organization_id = p_org;

  return jsonb_build_object('mode', 'partial', 'scrubbed', scrub, 'anonymise_after', p_anonymise_after);
end;
$$;

-- Called by the daily job once erasure_anonymise_after has passed.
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
begin
  select erasure_partial_at, erasure_anonymise_after, anonymised_at into c
    from re_customers where id = p_customer and organization_id = p_org for update;
  if not found then raise exception 'buyer not found' using errcode = 'P0002'; end if;
  if c.anonymised_at is not null then return jsonb_build_object('mode', 'already_anonymised'); end if;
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

  update re_customers
     set full_name = 'Erased buyer', email = null, phone = null, anonymised_at = now()
   where id = p_customer and organization_id = p_org;

  return jsonb_build_object('mode', 'anonymised', 'scrubbed', scrub, 'payer_names_cleared', payers);
end;
$$;

-- HARD delete: only a buyer with no financial footprint at all. The check is
-- repeated here, inside the transaction, because the preview may be hours old.
create or replace function re_hard_delete_buyer(p_org uuid, p_customer uuid)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  fp jsonb;
  scrub jsonb;
  n_res integer;
  n_cust integer;
  n_promises integer;
  n_actions integer;
  released integer;
begin
  perform 1 from re_customers where id = p_customer and organization_id = p_org for update;
  if not found then raise exception 'buyer not found' using errcode = 'P0002'; end if;

  fp := re_buyer_erasure_footprint(p_org, p_customer);
  if (fp->'financial'->>'payments')::int + (fp->'financial'->>'documents')::int
     + (fp->'financial'->>'escrow_holdings')::int + (fp->'financial'->>'legal_cases')::int > 0 then
    raise exception 'buyer has financial records and cannot be hard deleted' using errcode = 'P0901';
  end if;

  -- Names are found through the customer row, so the scrub goes first.
  scrub := re_buyer_scrub(p_org, p_customer);

  -- A reservation that was holding a unit lets it go (a cancelled one never
  -- held it — migrations/005 — and may since belong to someone else).
  update re_units set status = 'available'
   where organization_id = p_org
     and id in (select unit_id from re_reservations
                 where customer_id = p_customer and organization_id = p_org
                   and status <> 'cancelled' and deleted_at is null and unit_id is not null);
  get diagnostics released = row_count;

  -- SET NULL, not CASCADE, off the customer: these would otherwise survive.
  delete from re_payment_promises where customer_id = p_customer and organization_id = p_org;
  get diagnostics n_promises = row_count;
  delete from re_agent_actions where customer_id = p_customer and organization_id = p_org;
  get diagnostics n_actions = row_count;

  -- RESTRICT off the customer; plans, schedules, handover, legal cases and the
  -- rest cascade from here.
  delete from re_reservations where customer_id = p_customer and organization_id = p_org;
  get diagnostics n_res = row_count;
  delete from re_customers where id = p_customer and organization_id = p_org;
  get diagnostics n_cust = row_count;

  return jsonb_build_object(
    'mode', 'hard_delete',
    'scrubbed', scrub,
    'deleted', jsonb_build_object(
      're_customers', n_cust, 're_reservations', n_res, 're_payment_promises', n_promises,
      're_agent_actions', n_actions, 'units_released', released),
    'footprint', fp
  );
end;
$$;

-- ── 4. admin_wipe_organization — every table, not most ──────────────────────
-- Replaces migrations/039's version. Same first half (the ordered deletes the
-- RESTRICT foreign keys require); the second half is new: every other table
-- that carries organization_id, named, so that a table whose foreign key to a
-- wiped parent is SET NULL, nullable or absent does not survive the wipe.
-- Audit of the 039 version found these were NOT cleared by it, nor by any
-- cascade it triggered:
--   re_decision_ledger (customer_id nullable), re_ai_feedback (SET NULL),
--   re_ai_conversations / re_push_* / re_sessions (cascade from users only),
--   re_action_outcomes, re_approval_requests, re_reconciliation_runs and
--   _items, re_subscriptions, re_feature_events, re_client_errors,
--   re_recovery_playbook, re_developer_dna, re_ai_proactive_insights,
--   re_email_templates, re_receipt_templates.
-- Every other org-scoped table is covered by a NOT NULL ON DELETE CASCADE chain
-- from re_reservations / re_customers / re_projects, which
-- src/test/schema.test.js verifies from the catalogue, not from this comment.
create or replace function admin_wipe_organization(target_org_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  counts jsonb := '{}'::jsonb;
  n integer;
  t text;
begin
  delete from re_reservations where organization_id = target_org_id;
  get diagnostics n = row_count; counts := counts || jsonb_build_object('re_reservations', n);

  delete from re_customers where organization_id = target_org_id;
  get diagnostics n = row_count; counts := counts || jsonb_build_object('re_customers', n);

  delete from re_units where organization_id = target_org_id;
  get diagnostics n = row_count; counts := counts || jsonb_build_object('re_units', n);

  delete from re_sales_reps where organization_id = target_org_id;
  get diagnostics n = row_count; counts := counts || jsonb_build_object('re_sales_reps', n);

  delete from re_projects where organization_id = target_org_id;
  get diagnostics n = row_count; counts := counts || jsonb_build_object('re_projects', n);

  delete from re_payment_promises where organization_id = target_org_id;
  get diagnostics n = row_count; counts := counts || jsonb_build_object('re_payment_promises', n);

  delete from re_plan_recommendations where organization_id = target_org_id;
  get diagnostics n = row_count; counts := counts || jsonb_build_object('re_plan_recommendations', n);

  delete from re_forecasts where organization_id = target_org_id;
  get diagnostics n = row_count; counts := counts || jsonb_build_object('re_forecasts', n);

  delete from re_document_templates where organization_id = target_org_id;
  get diagnostics n = row_count; counts := counts || jsonb_build_object('re_document_templates', n);

  delete from re_agent_actions where organization_id = target_org_id;
  get diagnostics n = row_count; counts := counts || jsonb_build_object('re_agent_actions', n);

  delete from re_market_intel_reports where organization_id = target_org_id;
  get diagnostics n = row_count; counts := counts || jsonb_build_object('re_market_intel_reports', n);

  delete from re_ai_briefs where organization_id = target_org_id;
  get diagnostics n = row_count; counts := counts || jsonb_build_object('re_ai_briefs', n);

  delete from re_tasks where organization_id = target_org_id;
  get diagnostics n = row_count; counts := counts || jsonb_build_object('re_tasks', n);

  delete from re_notifications where organization_id = target_org_id;
  get diagnostics n = row_count; counts := counts || jsonb_build_object('re_notifications', n);

  delete from re_org_settings where organization_id = target_org_id;
  get diagnostics n = row_count; counts := counts || jsonb_build_object('re_org_settings', n);

  -- re_attendance / re_log_entries / re_campaigns reference users(id) with no
  -- ON DELETE clause, so left behind they make `delete from users` fail.
  delete from re_attendance where organization_id = target_org_id;
  get diagnostics n = row_count; counts := counts || jsonb_build_object('re_attendance', n);

  delete from re_log_entries where organization_id = target_org_id;
  get diagnostics n = row_count; counts := counts || jsonb_build_object('re_log_entries', n);

  delete from re_campaigns where organization_id = target_org_id;
  get diagnostics n = row_count; counts := counts || jsonb_build_object('re_campaigns', n);

  -- The tables 039 missed. Children before parents where a foreign key
  -- exists (feedback → conversations, items → runs).
  foreach t in array array[
    're_ai_feedback', 're_ai_conversations', 're_ai_proactive_insights',
    're_decision_ledger', 're_action_outcomes',
    're_reconciliation_items', 're_reconciliation_runs',
    're_approval_requests',
    're_subscriptions', 're_feature_events', 're_client_errors',
    're_recovery_playbook', 're_developer_dna',
    're_email_templates', 're_receipt_templates',
    're_push_notifications', 're_push_subscriptions', 're_sessions'
  ] loop
    execute format('delete from %I where organization_id = $1', t) using target_org_id;
    get diagnostics n = row_count;
    counts := counts || jsonb_build_object(t, n);
  end loop;

  delete from team_members where team_id = target_org_id;
  get diagnostics n = row_count; counts := counts || jsonb_build_object('team_members', n);

  delete from teams where id = target_org_id;
  get diagnostics n = row_count; counts := counts || jsonb_build_object('teams', n);

  -- Last, deliberately: the permanent record, for a workspace that no longer
  -- has anything left for it to be a record OF.
  delete from re_audit_log where organization_id = target_org_id;
  get diagnostics n = row_count; counts := counts || jsonb_build_object('re_audit_log', n);

  return counts;
end;
$$;

-- ── Grants ──────────────────────────────────────────────────────────────────
-- These functions delete and rewrite personal data. A Supabase function in
-- `public` is callable through PostgREST by anon unless that is revoked, and
-- 039 granted execute to service_role without ever revoking it from PUBLIC —
-- so the wipe is revoked here too.
--
-- The entry points are SECURITY DEFINER (search_path pinned) because
-- service_role deliberately holds no delete on re_approval_requests,
-- re_forecast_snapshots and the escrow tables, and no update on several
-- tables the scrub rewrites; run as the caller, the wipe would fail on its
-- first such table in production while passing under the test's superuser.
-- That is safe only because execute is revoked from everyone but
-- service_role, which is a server-side key and never reaches a browser.
do $$
declare
  f text;
begin
  if not exists (select 1 from pg_roles where rolname = 'service_role') then
    raise notice 'service_role absent — not a Supabase database, skipping grants';
    return;
  end if;

  foreach f in array array[
    're_buyer_erasure_footprint(uuid, uuid)',
    're_buyer_scrub_preview(uuid, uuid)',
    're_erase_buyer_partial(uuid, uuid, date)',
    're_anonymise_buyer(uuid, uuid)',
    're_hard_delete_buyer(uuid, uuid)',
    'admin_wipe_organization(uuid)'
  ] loop
    execute format('revoke all on function public.%s from public, anon, authenticated', f);
    execute format('grant execute on function public.%s to service_role', f);
  end loop;

  -- Internals: reachable only from the SECURITY DEFINER entry points above
  -- (which run as the owner), by nobody over the API.
  foreach f in array array[
    're_buyer_needles(uuid, uuid)',
    're_buyer_redact_pattern(text[])',
    're_redact_text(text, text, text)',
    're_redact_jsonb(jsonb, text, text)',
    're_buyer_scrub(uuid, uuid)'
  ] loop
    execute format('revoke all on function public.%s from public, anon, authenticated, service_role', f);
  end loop;
end $$;

-- Self-registers in the migrations ledger (migrations/082) so the Health
-- tab's "applied" status is a straight lookup, not a hand-maintained map.
insert into schema_migrations (filename) values ('100_ndpr_compliance.sql')
  on conflict (filename) do nothing;
