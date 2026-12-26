// routes/salesVelocity.js — Sales Velocity Intelligence, batch B. The HTTP layer over
// salesVelocityService.js.
//
//   GET  /sales-velocity/overview            ?from&to   every figure           salesVelocity.read
//   GET  /sales-velocity/drilldown           ?key&from&to  the records behind one
//   GET  /sales-velocity/narration           the optional AI wording (never an error)
//   POST /sales-velocity/assess              snapshot and recommend now        salesVelocity.assess
//   POST /sales-velocity/recommendations/:id/decision  { decision, reason }    salesVelocity.assess
//   PUT  /sales-velocity/settings            { ai_narration }                  funnel.configure
//
// Agent figures (salesVelocity.readAgents) are removed inside the service, from the
// overview and from the drill-down alike. The workspace is req.orgId and nothing else.
//
// "Assess now" is limited like Payment Stress's: once per interval per workspace, read
// from the audit log (shared by every process) as well as held in memory.

const express = require('express');
const rateLimit = require('express-rate-limit');
const { supabaseAdmin } = require('../middleware/orgContext');
const { requirePermission } = require('../middleware/rbac');
const { requireFeature } = require('../middleware/entitlements');
const velocity = require('../services/salesVelocityService');
const cfg = require('../config/salesVelocity');

const router = express.Router();

const MIN_INTERVAL_MS = cfg.ASSESS_NOW_MIN_INTERVAL_MINUTES * 60 * 1000;
const running = new Set();
const lastRunAt = new Map();

// The overview reads a whole workspace; generous for a person, a wall for a loop.
const readLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 240,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.userId || req.ip,
  message: { error: 'Too many requests for these figures. Wait a few minutes and try again.' },
});

router.get('/overview', requirePermission('salesVelocity.read'), requireFeature('salesVelocity'), readLimiter, async (req, res, next) => {
  try { res.json(await velocity.overview(req, req.query)); } catch (e) { next(e); }
});

router.get('/drilldown', requirePermission('salesVelocity.read'), requireFeature('salesVelocity'), readLimiter, async (req, res, next) => {
  try { res.json(await velocity.drilldown(req, req.query)); } catch (e) { next(e); }
});

router.get('/narration', requirePermission('salesVelocity.read'), requireFeature('salesVelocity'), readLimiter, async (req, res, next) => {
  try { res.json(await velocity.narration(req)); } catch (e) { next(e); }
});

function tooSoon(res, remainingMs) {
  const seconds = Math.max(1, Math.ceil(remainingMs / 1000));
  res.set('Retry-After', String(seconds));
  return res.status(429).json({
    error: `Sales velocity was assessed a moment ago. You can run it again in ${Math.ceil(seconds / 60)} minute(s).`,
    code: 'ASSESS_RATE_LIMITED',
    retry_after_seconds: seconds,
  });
}

router.post('/assess', requirePermission('salesVelocity.assess'), requireFeature('salesVelocity'), async (req, res, next) => {
  const orgId = req.orgId;
  if (running.has(orgId)) {
    return res.status(409).json({ error: 'An assessment is already running for this workspace.', code: 'ASSESS_RUNNING' });
  }
  running.add(orgId);
  try {
    const now = Date.now();
    const local = lastRunAt.get(orgId);
    if (local && now - local < MIN_INTERVAL_MS) return tooSoon(res, MIN_INTERVAL_MS - (now - local));
    const { data: recent, error } = await supabaseAdmin.from('re_audit_log').select('created_at')
      .eq('organization_id', orgId).eq('action', 'sales_velocity.assessed')
      .gte('created_at', new Date(now - MIN_INTERVAL_MS).toISOString())
      .order('created_at', { ascending: false }).limit(1);
    if (error) throw error;
    if (recent && recent[0]) return tooSoon(res, Date.parse(recent[0].created_at) + MIN_INTERVAL_MS - now);

    const result = await velocity.assess(req);
    lastRunAt.set(orgId, Date.now());
    res.json(result);
  } catch (e) { next(e); } finally { running.delete(orgId); }
});

router.post('/recommendations/:id/decision', requirePermission('salesVelocity.assess'), requireFeature('salesVelocity'), async (req, res, next) => {
  try { res.status(201).json(await velocity.decide(req, req.params.id, req.body)); } catch (e) { next(e); }
});

router.put('/settings', requirePermission('funnel.configure'), requireFeature('salesVelocity'), async (req, res, next) => {
  try { res.json(await velocity.saveSettings(req, req.body)); } catch (e) { next(e); }
});

module.exports = router;
// Exposed for tests: the in-process guards are state, and a test has to reset them.
module.exports._resetForTests = () => { running.clear(); lastRunAt.clear(); };
