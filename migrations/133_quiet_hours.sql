-- ============================================================
-- Pre-pilot audit, Phase 3, Batch F, item 18 (audit C2-L1) — quiet hours and the
-- per-buyer daily cap on automated messages.
--
-- The rule (the owner's ruling): no automated message reaches a buyer between 20:00 and
-- 08:00 Lagos; one that would is held and goes at 08:00. The hours are configurable per
-- workspace. Receipts, replies to a buyer's own message, the STOP/START confirmation and
-- anything a person sends are not automated and are never held. At most 2 automated
-- messages from the agents and reminders reach one buyer in one Lagos day.
--
-- What this adds:
--   re_org_settings.quiet_hours_enabled / _start / _end   on, 20, 8 by default — so every
--       existing workspace gets the ruling's defaults the moment this is applied.
--   re_scheduled_messages: channel, subject, template, related_type, related_id, source,
--       capped. A held message is a row here (source 'quiet_hours'), sent by the existing
--       hourly sweep (scheduledMessageService) once the quiet hours end. Reusing this table
--       means a held message is already cancelled and scrubbed when its buyer is erased,
--       and already cleared by the workspace wipe. A rep's own scheduled message stays
--       source 'staff', channel 'whatsapp', exactly as before.
--   re_notifications: customer_id, automated — so "how many automated messages has this
--       buyer had today" is one indexed count, whatever the message was related to.
--
-- re_buyer_scrub is REPLACED: this is 129's definition (the current one), plus the two
-- sections marked 133 (a held email's subject is cleared; a notification is matched by its
-- customer_id too). 129 must run before this file, which numeric order guarantees. The
-- entry points that call it (re_buyer_scrub_preview, re_erase_buyer_partial,
-- re_anonymise_buyer, re_hard_delete_buyer) call it by name and are not replaced, nor is
-- admin_wipe_organization (124 stays the current wipe). No new table.
--
-- Until this is applied the application runs without quiet hours or the cap, exactly as
-- before (notificationService reads the settings and finds no column).
--
-- Safe to re-run.
-- ============================================================

-- ── Workspace settings ──────────────────────────────────────────────────────
alter table re_org_settings add column if not exists quiet_hours_enabled boolean not null default true;
alter table re_org_settings add column if not exists quiet_hours_start smallint not null default 20;
alter table re_org_settings add column if not exists quiet_hours_end smallint not null default 8;
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 're_org_settings_quiet_hours_check') then
    alter table re_org_settings add constraint re_org_settings_quiet_hours_check
      check (quiet_hours_start between 0 and 23 and quiet_hours_end between 0 and 23);
  end if;
end $$;

-- ── The queue: re_scheduled_messages ────────────────────────────────────────
alter table re_scheduled_messages add column if not exists channel text not null default 'whatsapp';
alter table re_scheduled_messages add column if not exists subject text;
alter table re_scheduled_messages add column if not exists template text;
alter table re_scheduled_messages add column if not exists related_type text;
alter table re_scheduled_messages add column if not exists related_id uuid;
alter table re_scheduled_messages add column if not exists source text not null default 'staff';
alter table re_scheduled_messages add column if not exists capped boolean not null default false;
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 're_scheduled_messages_channel_check') then
    alter table re_scheduled_messages add constraint re_scheduled_messages_channel_check
      check (channel in ('whatsapp', 'email', 'sms'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 're_scheduled_messages_source_check') then
    alter table re_scheduled_messages add constraint re_scheduled_messages_source_check
      check (source in ('staff', 'quiet_hours'));
  end if;
end $$;

-- ── The count: re_notifications ─────────────────────────────────────────────
alter table re_notifications add column if not exists customer_id uuid;
alter table re_notifications add column if not exists automated boolean not null default false;
create index if not exists idx_re_notifications_automated_buyer_day
  on re_notifications(organization_id, customer_id, created_at)
  where automated and status = 'sent';

-- re_buyer_scrub — 129's, plus the sections marked 133.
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
  -- 133: a message held for quiet hours can be an email, with a subject of its own.
  update re_scheduled_messages
     set message = ph, subject = null, status = case when status = 'pending' then 'cancelled' else status end
   where organization_id = p_org and customer_id = p_customer
     and (message <> ph or status = 'pending' or subject is not null);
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
     -- 133: a send now names its buyer (customer_id), whatever it was related to.
     and (recipient ~* pat or coalesce(subject, '') ~* pat or body ~* pat or related_id = p_customer
          or customer_id = p_customer);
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

-- ── Privileges, re-asserted and checked against the database ─────────────────
do $$
declare
  r text;
begin
  if not exists (select 1 from pg_roles where rolname = 'service_role') then
    raise notice 'service_role absent — not a Supabase database, skipping grants';
    return;
  end if;

  -- The scrub is an internal (migrations/100): reachable only from the SECURITY DEFINER
  -- entry points, which run as its owner. Nobody calls it over the API.
  execute 'revoke all on function public.re_buyer_scrub(uuid, uuid) from public, anon, authenticated, service_role';
  foreach r in array array['service_role', 'anon', 'authenticated'] loop
    if not exists (select 1 from pg_roles where rolname = r) then continue; end if;
    if has_function_privilege(r, 'public.re_buyer_scrub(uuid, uuid)', 'EXECUTE') then
      raise exception 'migration 133: % can execute re_buyer_scrub — it must be reachable only from the erasure functions. Nothing was changed.', r;
    end if;
  end loop;

  -- The columns the server writes and reads.
  if not has_column_privilege('service_role', 'public.re_scheduled_messages', 'channel', 'INSERT')
     or not has_column_privilege('service_role', 'public.re_notifications', 'customer_id', 'INSERT')
     or not has_column_privilege('service_role', 'public.re_org_settings', 'quiet_hours_enabled', 'UPDATE') then
    raise exception 'migration 133: service_role cannot write the new columns';
  end if;
end $$;

-- Self-registers in the migrations ledger (migrations/082).
insert into schema_migrations (filename) values ('133_quiet_hours.sql')
  on conflict (filename) do nothing;
