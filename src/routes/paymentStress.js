// paymentStress.js — "Assess now": run the Payment Stress assessment for THIS
// workspace on demand, instead of waiting for the 07:00 job.
//
// It exists because the category is empty everywhere until a morning job has
// run: a pilot workspace would otherwise look at blank screens for up to a day.
//
//   POST /api/re/payment-stress/assess     owner and sales director
//
// It is the daily job's own path — paymentStressService.computeAndStoreForOrg —
// so it has the same rules, not a parallel set:
//   * one snapshot per buyer per Lagos day (a second run the same day adds nothing);
//   * only buyers with an open balance;
//   * a buyer's FIRST snapshot is a baseline and files no task, so switching this on
//     never buries a workspace in tasks about buyers who were already that way.
//
// The workspace is req.orgId and nothing else: no id is read from the body or the
// query, so there is no way to assess somebody else's.
//
// Limited to once per ASSESS_NOW_MIN_INTERVAL_MINUTES per workspace. The API runs
// as several processes, so the limit is read from the audit log (durable, shared)
// as well as held in memory per process, and a run already in flight in this
// process is refused rather than doubled. Only a SUCCESSFUL run starts the clock:
// a failed one can be retried.
//
// The audit entry carries counts and the caller's own email, never a buyer's name.

const express = require('express');
const { supabaseAdmin } = require('../middleware/orgContext');
const { requirePermission } = require('../middleware/rbac');
const { requireFeature } = require('../middleware/entitlements');
const { audit } = require('../services/auditService');
const paymentStress = require('../services/paymentStressService');
const cfg = require('../config/paymentStress');
const router = express.Router();

const MIN_INTERVAL_MS = cfg.ASSESS_NOW_MIN_INTERVAL_MINUTES * 60 * 1000;
const running = new Set();      // workspaces with a run in flight, in this process
const lastRunAt = new Map();    // workspace → ms of its last successful run, in this process

function tooSoon(res, remainingMs) {
  const seconds = Math.max(1, Math.ceil(remainingMs / 1000));
  res.set('Retry-After', String(seconds));
  return res.status(429).json({
    error: `Payment stress was assessed a moment ago. You can run it again in ${Math.ceil(seconds / 60)} minute(s).`,
    code: 'ASSESS_RATE_LIMITED',
    retry_after_seconds: seconds,
  });
}

router.post('/assess', requirePermission('paymentStress.assess'), requireFeature('paymentStress', { readsOpen: true }), async (req, res, next) => {
  const orgId = req.orgId;
  if (running.has(orgId)) {
    return res.status(409).json({ error: 'An assessment is already running for this workspace.', code: 'ASSESS_RUNNING' });
  }
  running.add(orgId);
  try {
    const now = Date.now();
    const local = lastRunAt.get(orgId);
    if (local && now - local < MIN_INTERVAL_MS) return tooSoon(res, MIN_INTERVAL_MS - (now - local));

    const { data: recent, error: recentError } = await supabaseAdmin
      .from('re_audit_log')
      .select('created_at')
      .eq('organization_id', orgId)
      .eq('action', 'payment_stress.assessed')
      .gte('created_at', new Date(now - MIN_INTERVAL_MS).toISOString())
      .order('created_at', { ascending: false })
      .limit(1);
    if (recentError) throw recentError;
    if (recent && recent[0]) {
      return tooSoon(res, Date.parse(recent[0].created_at) + MIN_INTERVAL_MS - now);
    }

    const result = await paymentStress.computeAndStoreForOrg(orgId);
    lastRunAt.set(orgId, Date.now());

    await audit(req, {
      action: 'payment_stress.assessed',
      entityType: 'payment_stress',
      summary: `Payment stress assessed on demand: ${result.assessed} buyer(s) with an open balance, `
        + `${result.inserted} new snapshot(s), ${result.tasks_filed} review task(s) filed`,
      metadata: { assessed: result.assessed, inserted: result.inserted, tasks_filed: result.tasks_filed, by_category: result.by_category },
    });

    res.json(result);
  } catch (e) { next(e); } finally { running.delete(orgId); }
});

module.exports = router;
// Exposed for tests: the in-process guards are state, and a test has to reset them.
module.exports._resetForTests = () => { running.clear(); lastRunAt.clear(); };
