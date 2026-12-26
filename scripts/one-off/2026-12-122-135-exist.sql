-- Read-only. Run in the Supabase SQL editor (staging, then production when you get there).
-- One row per object that migrations 122-135 added, with ok or MISSING, MISSING rows first.
--   table     the table exists
--   column    the column exists (every column of every new table, plus each added column)
--   function  a function of that name with that many input arguments exists
--   index     the index exists on that table
--   body      the live definition of a function that a later migration REPLACED contains the
--             marker only the newest version has (so a re-run of an older file shows up here)
-- Generated from the migration files themselves (src/test/schema.test.js applies them in
-- PGlite); 151 rows. The same list is src/config/requiredSchema.js's source of truth.
with want(migration, kind, obj, detail) as (values
    (122, 'column', 'users', 'totp_last_step'),
    (123, 'index', 're_org_settings', 'uniq_re_org_settings_whatsapp_phone_number_id'),
    (124, 'body', 'admin_wipe_organization', 're_ai_usage'),
    (124, 'column', 're_ai_usage', 'calls'),
    (124, 'column', 're_ai_usage', 'kind'),
    (124, 'column', 're_ai_usage', 'organization_id'),
    (124, 'column', 're_ai_usage', 'updated_at'),
    (124, 'column', 're_ai_usage', 'usage_day'),
    (124, 'function', 're_ai_usage_take', '4'),
    (124, 'table', 're_ai_usage', ''),
    (125, 'column', 're_reservation_closures', 'balance_outstanding'),
    (125, 'column', 're_reservation_closures', 'closed_at'),
    (125, 'column', 're_reservation_closures', 'closed_by'),
    (125, 'column', 're_reservation_closures', 'escrow_held'),
    (125, 'column', 're_reservation_closures', 'from_status'),
    (125, 'column', 're_reservation_closures', 'id'),
    (125, 'column', 're_reservation_closures', 'money_recorded'),
    (125, 'column', 're_reservation_closures', 'organization_id'),
    (125, 'column', 're_reservation_closures', 'outcome'),
    (125, 'column', 're_reservation_closures', 'reason'),
    (125, 'column', 're_reservation_closures', 'reservation_id'),
    (125, 'column', 're_reservation_closures', 'to_status'),
    (125, 'function', 're_change_reservation_status', '7'),
    (125, 'function', 're_reservation_money', '2'),
    (125, 'index', 're_reservation_closures', 'idx_re_reservation_closures_org'),
    (125, 'index', 're_reservation_closures', 'idx_re_reservation_closures_res'),
    (125, 'table', 're_reservation_closures', ''),
    (126, 'column', 're_payments', 'received_on'),
    (126, 'column', 're_payments', 'received_reason'),
    (126, 'function', 're_record_manual_payment', '13'),
    (127, 'column', 're_payment_provider_events', 'amount'),
    (127, 'column', 're_payment_provider_events', 'currency'),
    (127, 'column', 're_payment_provider_events', 'due_at'),
    (127, 'column', 're_payment_provider_events', 'event_key'),
    (127, 'column', 're_payment_provider_events', 'event_type'),
    (127, 'column', 're_payment_provider_events', 'id'),
    (127, 'column', 're_payment_provider_events', 'organization_id'),
    (127, 'column', 're_payment_provider_events', 'payment_id'),
    (127, 'column', 're_payment_provider_events', 'provider'),
    (127, 'column', 're_payment_provider_events', 'provider_event_status'),
    (127, 'column', 're_payment_provider_events', 'received_at'),
    (127, 'column', 're_payment_provider_events', 'reservation_id'),
    (127, 'column', 're_payment_provider_events', 'resolution'),
    (127, 'column', 're_payment_provider_events', 'transaction_reference'),
    (127, 'column', 're_payments', 'provider_status'),
    (127, 'column', 're_payments', 'provider_status_at'),
    (127, 'function', 're_record_provider_event', '11'),
    (127, 'index', 're_payment_provider_events', 'idx_re_payment_provider_events_payment'),
    (127, 'index', 're_payment_provider_events', 'idx_re_payment_provider_events_ref'),
    (127, 'index', 're_payment_provider_events', 'idx_re_payment_provider_events_res'),
    (127, 'index', 're_payment_provider_events', 'uniq_re_payment_provider_events_key'),
    (127, 'table', 're_payment_provider_events', ''),
    (128, 'body', 're_record_manual_payment', 'migrations/128'),
    (128, 'body', 're_record_paystack_payment', 'migrations/128'),
    (129, 'function', 're_buyer_storage_prefixes', '2'),
    (130, 'column', 're_branch_access_grants', 'invite_token_hash'),
    (130, 'column', 're_sessions', 'impersonated_by'),
    (130, 'column', 'team_members', 'invite_token_hash'),
    (130, 'function', 're_transfer_workspace_owner', '3'),
    (130, 'function', 're_wipe_coverage', '0'),
    (130, 'index', 're_branch_access_grants', 'uniq_re_branch_access_invite_token_hash'),
    (130, 'index', 'team_members', 'uniq_re_team_members_invite_token_hash'),
    (131, 'function', 're_plan_usage', '2'),
    (131, 'function', 're_plan_write', '6'),
    (132, 'column', 're_org_settings', 'require_2fa'),
    (133, 'body', 're_buyer_scrub', '133:'),
    (133, 'column', 're_notifications', 'automated'),
    (133, 'column', 're_notifications', 'customer_id'),
    (133, 'column', 're_org_settings', 'quiet_hours_enabled'),
    (133, 'column', 're_org_settings', 'quiet_hours_end'),
    (133, 'column', 're_org_settings', 'quiet_hours_start'),
    (133, 'column', 're_scheduled_messages', 'capped'),
    (133, 'column', 're_scheduled_messages', 'channel'),
    (133, 'column', 're_scheduled_messages', 'related_id'),
    (133, 'column', 're_scheduled_messages', 'related_type'),
    (133, 'column', 're_scheduled_messages', 'source'),
    (133, 'column', 're_scheduled_messages', 'subject'),
    (133, 'column', 're_scheduled_messages', 'template'),
    (133, 'index', 're_notifications', 'idx_re_notifications_automated_buyer_day'),
    (134, 'column', 're_signup_blocks', 'created_at'),
    (134, 'column', 're_signup_blocks', 'email_hash'),
    (134, 'column', 're_signup_blocks', 'email_hint'),
    (134, 'column', 're_signup_blocks', 'id'),
    (134, 'column', 're_signup_blocks', 'lift_reason'),
    (134, 'column', 're_signup_blocks', 'lifted_at'),
    (134, 'column', 're_signup_blocks', 'reason'),
    (134, 'column', 're_signup_requests', 'admin_email_error'),
    (134, 'column', 're_signup_requests', 'admin_email_status'),
    (134, 'column', 're_signup_requests', 'applicant_email_error'),
    (134, 'column', 're_signup_requests', 'applicant_email_status'),
    (134, 'column', 're_signup_requests', 'company_name'),
    (134, 'column', 're_signup_requests', 'created_at'),
    (134, 'column', 're_signup_requests', 'decided_at'),
    (134, 'column', 're_signup_requests', 'decision'),
    (134, 'column', 're_signup_requests', 'email'),
    (134, 'column', 're_signup_requests', 'full_name'),
    (134, 'column', 're_signup_requests', 'id'),
    (134, 'column', 're_signup_requests', 'ip'),
    (134, 'column', 're_signup_requests', 'method'),
    (134, 'column', 're_signup_requests', 'reason'),
    (134, 'column', 're_signup_requests', 'user_id'),
    (134, 'column', 'users', 'signup_decided_at'),
    (134, 'column', 'users', 'signup_ip'),
    (134, 'column', 'users', 'signup_status'),
    (134, 'function', 're_decide_signup', '6'),
    (134, 'index', 're_signup_blocks', 'uniq_re_signup_blocks_live'),
    (134, 'index', 're_signup_requests', 'idx_re_signup_requests_decided'),
    (134, 'index', 're_signup_requests', 'idx_re_signup_requests_pending'),
    (134, 'index', 're_signup_requests', 'uniq_re_signup_requests_user'),
    (134, 'index', 'users', 'idx_users_signup_pending'),
    (134, 'table', 're_signup_blocks', ''),
    (134, 'table', 're_signup_requests', ''),
    (135, 'column', 're_alert_deliveries', 'alert_id'),
    (135, 'column', 're_alert_deliveries', 'created_at'),
    (135, 'column', 're_alert_deliveries', 'digest_day'),
    (135, 'column', 're_alert_deliveries', 'error'),
    (135, 'column', 're_alert_deliveries', 'id'),
    (135, 'column', 're_alert_deliveries', 'kind'),
    (135, 'column', 're_alert_deliveries', 'status'),
    (135, 'column', 're_platform_alerts', 'acknowledged_at'),
    (135, 'column', 're_platform_alerts', 'acknowledged_by'),
    (135, 'column', 're_platform_alerts', 'alert_key'),
    (135, 'column', 're_platform_alerts', 'detail'),
    (135, 'column', 're_platform_alerts', 'email_error'),
    (135, 'column', 're_platform_alerts', 'email_status'),
    (135, 'column', 're_platform_alerts', 'emailed_at'),
    (135, 'column', 're_platform_alerts', 'first_seen_at'),
    (135, 'column', 're_platform_alerts', 'id'),
    (135, 'column', 're_platform_alerts', 'kind'),
    (135, 'column', 're_platform_alerts', 'last_seen_at'),
    (135, 'column', 're_platform_alerts', 'occurrences'),
    (135, 'column', 're_platform_alerts', 'resolved_at'),
    (135, 'column', 're_platform_alerts', 'scope'),
    (135, 'column', 're_platform_alerts', 'severity'),
    (135, 'column', 're_platform_alerts', 'status'),
    (135, 'column', 're_platform_alerts', 'title'),
    (135, 'column', 're_process_starts', 'id'),
    (135, 'column', 're_process_starts', 'instance_id'),
    (135, 'column', 're_process_starts', 'started_at'),
    (135, 'column', 're_process_starts', 'version'),
    (135, 'function', 're_claim_alert_email', '2'),
    (135, 'function', 're_platform_usage', '0'),
    (135, 'function', 're_raise_alert', '6'),
    (135, 'index', 're_alert_deliveries', 'idx_re_alert_deliveries_recent'),
    (135, 'index', 're_alert_deliveries', 'uniq_re_alert_deliveries_digest_day'),
    (135, 'index', 're_platform_alerts', 'idx_re_platform_alerts_recent'),
    (135, 'index', 're_platform_alerts', 'uniq_re_platform_alerts_live'),
    (135, 'index', 're_process_starts', 'idx_re_process_starts_recent'),
    (135, 'table', 're_alert_deliveries', ''),
    (135, 'table', 're_platform_alerts', ''),
    (135, 'table', 're_process_starts', '')
)
select w.migration,
       w.kind,
       w.obj as object,
       w.detail,
       case when (
         case w.kind
           when 'table' then to_regclass('public.' || quote_ident(w.obj)) is not null
           when 'column' then exists (select 1 from information_schema.columns c
                                      where c.table_schema = 'public' and c.table_name = w.obj and c.column_name = w.detail)
           when 'function' then exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                                        where n.nspname = 'public' and p.proname = w.obj and p.pronargs = w.detail::int)
           when 'index' then exists (select 1 from pg_indexes i
                                     where i.schemaname = 'public' and i.tablename = w.obj and i.indexname = w.detail)
           when 'body' then exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                                    where n.nspname = 'public' and p.proname = w.obj and position(w.detail in p.prosrc) > 0)
         end
       ) then 'ok' else 'MISSING' end as status
  from want w
 order by (case when (
         case w.kind
           when 'table' then to_regclass('public.' || quote_ident(w.obj)) is not null
           when 'column' then exists (select 1 from information_schema.columns c
                                      where c.table_schema = 'public' and c.table_name = w.obj and c.column_name = w.detail)
           when 'function' then exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                                        where n.nspname = 'public' and p.proname = w.obj and p.pronargs = w.detail::int)
           when 'index' then exists (select 1 from pg_indexes i
                                     where i.schemaname = 'public' and i.tablename = w.obj and i.indexname = w.detail)
           when 'body' then exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                                    where n.nspname = 'public' and p.proname = w.obj and position(w.detail in p.prosrc) > 0)
         end
       ) then 1 else 0 end), w.migration, w.kind, w.obj, w.detail;
