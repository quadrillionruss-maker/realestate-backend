#!/usr/bin/env node
// regenerate-payment-stress.js — one-off: write today's Payment Stress snapshot under
// the CURRENT rules for every buyer who has one from older rules.
//
//   RE_REGEN_CONFIRM=<supabase-host>:<YYYY-MM-DD> npm run regenerate:payment-stress
//   … -- --org <organization-uuid>        just one workspace
//
// WHY: the rules changed (config/paymentStress.js MODEL_VERSION 2 adds the
// missed-installments signal). Snapshots are append-only and never edited, so the
// ratings already stored under the old rules stay — correctly — as history. But a
// buyer with four unpaid installments who was written down as Stable this morning
// would keep reading Stable until tomorrow's 07:00 run. This runs the same
// assessment the daily job and "Assess now" run (paymentStressService.
// computeAndStoreForOrg), which writes the new-rules row BESIDE the old one.
//
// NEEDS migrations/110 (the unique index per rule-set version). Without it the
// insert is refused and each workspace logs "keep today's snapshot from older
// rules" — nothing is written and nothing breaks; apply 110 and run it again.
//
// What it does NOT do: edit or delete a snapshot; file review tasks (a rating from
// older rules is not a baseline, so nobody counts as having "moved up"); touch any
// payment, installment or buyer. Safe to re-run: a second run the same day inserts
// nothing.
//
// Writes rows, so it refuses to run unless the confirmation names the database host
// AND today's date (the same two-word rule `npm run smoke` uses) — a confirmation
// left exported in a shell goes stale on its own. Run it against staging first.

const { supabaseAdmin } = require('../src/middleware/orgContext');
const { computeAndStoreForOrg } = require('../src/services/paymentStressService');
const { mapWithConcurrency } = require('../src/utils/concurrency');
const { lagosToday } = require('../src/services/overdueService');
const env = require('../src/config/env');

const CONCURRENCY = 3;

async function main() {
  const host = new URL(env.supabase.url).host;
  const expected = `${host}:${lagosToday()}`;
  if (process.env.RE_REGEN_CONFIRM !== expected) {
    console.error(`\n  This writes Payment Stress snapshots to ${host}.\n  If that is the database you mean, confirm with:\n\n      RE_REGEN_CONFIRM=${expected} npm run regenerate:payment-stress\n`);
    process.exitCode = 1;
    return;
  }

  const argIndex = process.argv.indexOf('--org');
  let orgIds;
  if (argIndex > -1) {
    orgIds = [process.argv[argIndex + 1]].filter(Boolean);
    if (!orgIds.length) { console.error('--org needs an organization id'); process.exitCode = 1; return; }
  } else {
    const { data, error } = await supabaseAdmin.rpc('distinct_reservation_org_ids');
    if (error) throw error;
    orgIds = (data || []).map((r) => r.organization_id);
  }
  console.log(`[regenerate] ${orgIds.length} workspace(s) on ${host}`);

  const totals = { assessed: 0, inserted: 0, blocked: 0, failed: 0 };
  await mapWithConcurrency(orgIds, CONCURRENCY, async (orgId) => {
    try {
      const r = await computeAndStoreForOrg(orgId);
      totals.assessed += r.assessed; totals.inserted += r.inserted; totals.blocked += r.blocked_by_older_snapshot || 0;
      if (r.inserted || r.blocked_by_older_snapshot) {
        console.log(`[regenerate] ${orgId}: ${r.inserted} written, ${r.blocked_by_older_snapshot || 0} blocked by an older-rules row (${JSON.stringify(r.by_category)})`);
      }
    } catch (err) {
      totals.failed += 1;
      console.error(`[regenerate] ${orgId} failed: ${err.message}`);
    }
  });
  console.log(`\n[regenerate] done. ${totals.assessed} buyers assessed, ${totals.inserted} snapshot(s) written, ${totals.blocked} blocked (apply migrations/110), ${totals.failed} workspace(s) failed.`);
  if (totals.failed) process.exitCode = 1;
}

main().catch((err) => { console.error('[regenerate] fatal:', err.message); process.exitCode = 1; });
