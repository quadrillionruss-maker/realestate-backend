// appendOnlyTables.js — the tables whose rows are never removed by the application.
//
// "Nothing is ever deleted" (CLAUDE.md) is a promise about evidence: a payment, an
// audit entry, a recommendation and what a human did with it, a forecast as it stood
// on the day. For a long time that was true only because the application never
// calls delete. The database enforced nothing: on Supabase the platform's default
// privileges hand service_role every privilege on every new table, and a GRANT only
// adds. Migrations 107 and 112 revoke DELETE and TRUNCATE on the first list;
// migration 106 does the same, and UPDATE too, for the second.
//
// ── WHEN YOU ADD A TABLE ───────────────────────────────────────────────────
// src/test/schema.test.js classifies EVERY table in the public schema as one of:
//   APPEND_ONLY        listed here, and refused DELETE and TRUNCATE by the database
//   IMMUTABLE          listed here, and refused UPDATE as well
//   DELETABLE          listed in schema.test.js — rows may legitimately be removed
// A table that is in none of them fails the schema test, so a new table has to be
// chosen deliberately instead of inheriting "everything" from the platform. If it is
// append-only, add it here AND to the migration that revokes (the test compares the
// migration's own list with this one).
//
// UPDATE stays allowed on the first list on purpose: a payment is voided and
// reviewed, an outcome is closed in place, an audit entry is marked reversed.

// Which migration revoked DELETE and TRUNCATE for which tables. schema.test.js
// parses each file's own list and compares it with the one here, so the two cannot
// drift. APPEND_ONLY_TABLES is the union.
const APPEND_ONLY_BY_MIGRATION = {
  '107_append_only_privileges.sql': [
    're_audit_log',
    're_payments',
    're_decision_ledger',
    're_action_outcomes',
    're_forecast_snapshots',
  ],
  // Ten records the application never removes (evidence, or what an agent did)...
  '112_append_only_extended.sql': [
    're_notifications',
    're_commissions',
    're_escrow_holdings',
    're_escrow_releases',
    're_escrow_documents',
    're_payment_promises',
    're_documents',
    're_messages',
    're_activities',
    're_agent_actions',
    // ...and five whose own migrations said "select and insert only" and never
    // made it true (the platform's default privileges gave service_role the rest).
    're_ai_conversations',
    're_ai_feedback',
    're_reconciliation_runs',
    're_reconciliation_items',
    're_admin_actions',
  ],
  // The sales funnel (Sales Velocity Intelligence, batch A): an inquiry and the stage
  // history that says when it moved. A void is an UPDATE, so UPDATE stays; nothing is
  // ever removed by the application (the erasure and wipe functions are SECURITY DEFINER).
  '113_sales_funnel_foundation.sql': [
    're_inquiries',
    're_inquiry_stage_events',
  ],
  // Sign-up approval (Phase 3, Batch H). Platform-level, not workspace tables: a decision
  // and a lifted block are updates; a request goes with its account by cascade.
  '134_signup_approval.sql': [
    're_signup_requests',
    're_signup_blocks',
  ],
  // Platform alerts (Phase 3, Batch I). Platform-level: an alert is acknowledged and resolved
  // in place, a delivery records its outcome; none is ever deleted.
  '135_platform_alerts.sql': [
    're_platform_alerts',
    're_alert_deliveries',
    're_process_starts',
  ],
};

const APPEND_ONLY_TABLES = Object.values(APPEND_ONLY_BY_MIGRATION).flat();

const IMMUTABLE_TABLES = [
  're_payment_stress_snapshots',
  // Facts written by a database trigger (migrations/113): when a unit or a reservation
  // changed status, was soft-deleted or restored. Nobody corrects one, so no UPDATE.
  're_unit_status_events',
  're_reservation_status_events',
  // Sales Velocity (migrations/117): a snapshot as it stood, a recommendation as it was
  // raised, a person's decision on it, an AI rewording. A changed decision is a new row.
  're_velocity_snapshots',
  're_velocity_recommendations',
  're_velocity_decisions',
  're_velocity_narrations',
  // Outright sales (migrations/118): the record of a price agreed below list — list price,
  // agreed price, reason, who set it and when. One per reservation, written once. A different
  // price is a different sale, so there is no UPDATE.
  're_outright_discounts',
  // Plans (migrations/120): every plan change an operator or the daily job made — who, when,
  // from, to, why. Written once by re_change_subscription; a correction is a new entry.
  're_subscription_changes',
  // Reservation closures (migrations/125): a cancellation or completion made with
  // money recorded — outcome, reason, the figures as they stood, who and when.
  // Written once by re_change_reservation_status; a second close is a new row.
  're_reservation_closures',
  // Paystack refunds and disputes (migrations/127): what the processor reported
  // after a charge. A fact as Paystack sent it; a later stage is a new row.
  're_payment_provider_events',
];

// UPDATE is deliberately NOT refused on any APPEND_ONLY table. It is held by
// service_role on all of them, including the five in migration 112 that were
// meant to be select/insert only. Refusing it — and guarding which columns may
// change — is parked until after the pilot; see the note in migration 112.
//
// Not in either list, on purpose: re_portal_notifications (a feed for the buyer,
// not evidence; a prune job may want to delete from it) and every table that is
// DELETABLE in schema.test.js.

module.exports = { APPEND_ONLY_TABLES, APPEND_ONLY_BY_MIGRATION, IMMUTABLE_TABLES };
