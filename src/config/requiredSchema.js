'use strict';

// What migrations 122 onward added that the application reads or writes, by name.
// The schema guard (services/schemaGuard.js) compares this against the live database
// (schema_migrations plus PostgREST's own description of the database), so a code deploy that is
// ahead of the schema is named instead of surfacing as 400s and a generic 503.
//
// Per migration:
//   tables     a table the migration created, with every column it has
//   columns    a column it added to a table an earlier migration created
//   functions  a function it created or replaced (checked by name; PostgREST lists /rpc/<name>)
// Things PostgREST does not describe (indexes, triggers, the BODY of a function a later file
// replaced) are not here; scripts/one-off/2026-12-122-135-exist.sql checks those from the SQL editor.
//
// src/test/schemaGuard.test.js applies the migrations one at a time in PGlite and fails if this
// list and what each migration really added ever differ. A new migration that adds a table, column
// or function therefore needs an entry here — the test says which. Migrations below
// FIRST_CHECKED_MIGRATION are not listed: they predate the guard and every database that matters
// has long had them (the registry check still covers a missing FILE at any number).

const FIRST_CHECKED_MIGRATION = 122;

const REQUIRED_SCHEMA = [
  {
    n: 122,
    file: '122_totp_replay_guard.sql',
    tables: {},
    columns: {
      users: ['totp_last_step'],
    },
    functions: [],
  },
  {
    n: 123,
    file: '123_whatsapp_number_unique.sql',
    tables: {},
    columns: {},
    functions: [],
  },
  {
    n: 124,
    file: '124_ai_usage_caps.sql',
    tables: {
      re_ai_usage: ['calls', 'kind', 'organization_id', 'updated_at', 'usage_day'],
    },
    columns: {},
    functions: ['re_ai_usage_take'],
  },
  {
    n: 125,
    file: '125_reservation_closures.sql',
    tables: {
      re_reservation_closures: ['balance_outstanding', 'closed_at', 'closed_by', 'escrow_held', 'from_status', 'id', 'money_recorded', 'organization_id', 'outcome', 'reason', 'reservation_id', 'to_status'],
    },
    columns: {},
    functions: ['re_change_reservation_status', 're_reservation_money'],
  },
  {
    n: 126,
    file: '126_payment_received_on.sql',
    tables: {},
    columns: {
      re_payments: ['received_on', 'received_reason'],
    },
    functions: ['re_record_manual_payment'],
  },
  {
    n: 127,
    file: '127_paystack_refunds_disputes.sql',
    tables: {
      re_payment_provider_events: ['amount', 'currency', 'due_at', 'event_key', 'event_type', 'id', 'organization_id', 'payment_id', 'provider', 'provider_event_status', 'received_at', 'reservation_id', 'resolution', 'transaction_reference'],
    },
    columns: {
      re_payments: ['provider_status', 'provider_status_at'],
    },
    functions: ['re_record_provider_event'],
  },
  {
    n: 128,
    file: '128_overpayment_counts_once.sql',
    tables: {},
    columns: {},
    functions: [],
  },
  {
    n: 129,
    file: '129_erasure_completeness.sql',
    tables: {},
    columns: {},
    functions: ['re_buyer_storage_prefixes'],
  },
  {
    n: 130,
    file: '130_security_hygiene.sql',
    tables: {},
    columns: {
      re_branch_access_grants: ['invite_token_hash'],
      re_sessions: ['impersonated_by'],
      team_members: ['invite_token_hash'],
    },
    functions: ['re_transfer_workspace_owner', 're_wipe_coverage'],
  },
  {
    n: 131,
    file: '131_plan_limits_atomic.sql',
    tables: {},
    columns: {},
    functions: ['re_plan_usage', 're_plan_write'],
  },
  {
    n: 132,
    file: '132_require_two_factor.sql',
    tables: {},
    columns: {
      re_org_settings: ['require_2fa'],
    },
    functions: [],
  },
  {
    n: 133,
    file: '133_quiet_hours.sql',
    tables: {},
    columns: {
      re_notifications: ['automated', 'customer_id'],
      re_org_settings: ['quiet_hours_enabled', 'quiet_hours_end', 'quiet_hours_start'],
      re_scheduled_messages: ['capped', 'channel', 'related_id', 'related_type', 'source', 'subject', 'template'],
    },
    functions: [],
  },
  {
    n: 134,
    file: '134_signup_approval.sql',
    tables: {
      re_signup_blocks: ['created_at', 'email_hash', 'email_hint', 'id', 'lift_reason', 'lifted_at', 'reason'],
      re_signup_requests: ['admin_email_error', 'admin_email_status', 'applicant_email_error', 'applicant_email_status', 'company_name', 'created_at', 'decided_at', 'decision', 'email', 'full_name', 'id', 'ip', 'method', 'reason', 'user_id'],
    },
    columns: {
      users: ['signup_decided_at', 'signup_ip', 'signup_status'],
    },
    functions: ['re_decide_signup'],
  },
  {
    n: 135,
    file: '135_platform_alerts.sql',
    tables: {
      re_alert_deliveries: ['alert_id', 'created_at', 'digest_day', 'error', 'id', 'kind', 'status'],
      re_platform_alerts: ['acknowledged_at', 'acknowledged_by', 'alert_key', 'detail', 'email_error', 'email_status', 'emailed_at', 'first_seen_at', 'id', 'kind', 'last_seen_at', 'occurrences', 'resolved_at', 'scope', 'severity', 'status', 'title'],
      re_process_starts: ['id', 'instance_id', 'started_at', 'version'],
    },
    columns: {},
    functions: ['re_claim_alert_email', 're_platform_usage', 're_raise_alert'],
  },
  {
    n: 136,
    file: '136_function_execute_privileges.sql',
    tables: {},
    columns: {},
    functions: [],
  },
  {
    n: 137,
    file: '137_group_branches.sql',
    tables: {},
    columns: {
      teams: ['location', 'archived_at', 'archived_by', 'removed_from_group_id', 'removed_from_group_at', 'creation_key'],
      team_members: ['invited_name'],
    },
    functions: ['re_create_branch'],
  },
  {
    n: 138,
    file: '138_ai_switch_and_queue_basis.sql',
    tables: {},
    columns: { re_org_settings: ['ai_enabled'], re_scheduled_messages: ['basis', 'cancel_reason'] },
    functions: [],
  },
];

module.exports = { FIRST_CHECKED_MIGRATION, REQUIRED_SCHEMA };
