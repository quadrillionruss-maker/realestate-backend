// appendOnlyTables.js — the tables whose rows are never removed by the application.
//
// "Nothing is ever deleted" (CLAUDE.md) is a promise about evidence: a payment, an
// audit entry, a recommendation and what a human did with it, a forecast as it stood
// on the day. For a long time that was true only because the application never
// calls delete. The database enforced nothing: on Supabase the platform's default
// privileges hand service_role every privilege on every new table, and a GRANT only
// adds. Migration 107 revokes DELETE and TRUNCATE on the first list; migration 106
// does the same, and UPDATE too, for the second.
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

const APPEND_ONLY_TABLES = [
  're_audit_log',
  're_payments',
  're_decision_ledger',
  're_action_outcomes',
  're_forecast_snapshots',
];

const IMMUTABLE_TABLES = [
  're_payment_stress_snapshots',
];

module.exports = { APPEND_ONLY_TABLES, IMMUTABLE_TABLES };
