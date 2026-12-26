// routes/admin.js — the platform operator's view across every workspace.
//
// NOT mounted under routes/index.js: that router applies orgContext, whose
// entire job is picking ONE organization_id to filter every query by. Every
// route here does the opposite on purpose — no org filter, all of them. So
// this file is mounted directly in server.js, before authenticate/orgContext
// ever run, gated by its own middleware instead (adminAuth, below).
//
// Thin HTTP layer only — every query lives in adminService.js, same
// convention as the rest of this codebase.

const crypto = require('crypto');
const express = require('express');
const rateLimit = require('express-rate-limit');
const env = require('../config/env');
const adminService = require('../services/adminService');
const onboarding = require('../services/onboardingService');
const clientErrors = require('../services/clientErrorService');
const aiEvaluation = require('../services/aiEvaluationService');
const planAdmin = require('../services/planAdminService');
const signups = require('../services/signupService');
const { assessProxyChain } = require('../middleware/proxyCheck');

const router = express.Router();

// ── Auth ─────────────────────────────────────────────────────────────────
// Ten wrong secrets in fifteen minutes from one IP is already generous for a
// value nobody should ever be guessing at — this is a single shared secret
// with access to every workspace on the platform, not a per-account password
// with its own lockout. Independent of the global 600/15min limiter in
// server.js, which is sized for ordinary API traffic, not a credential this
// sensitive.
//
// TASK 3 AUDIT FIX (Important #9) — this budget used to apply to EVERY
// request, authenticated or not: loading Overview → Workspaces → Users →
// Health alone burned 4+ of the 10 slots, and a real admin browsing their
// own dashboard could 429 themselves out of it mid-investigation.
// skipSuccessfulRequests only counts requests that did NOT get a 2xx — a
// correctly authenticated call (every normal click) costs nothing against
// this budget; only a wrong secret (401) does, which is exactly what needs
// throttling.
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  message: { success: false, error: 'Too many attempts. Wait a few minutes and try again.' },
});

function timingSafeStringEqual(a, b) {
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  // timingSafeEqual throws on mismatched length rather than just returning
  // false — padding both to the longer length keeps the comparison itself
  // constant-time instead of leaking length via an early throw/return.
  const len = Math.max(bufA.length, bufB.length, 1);
  const padA = Buffer.alloc(len); bufA.copy(padA);
  const padB = Buffer.alloc(len); bufB.copy(padB);
  // AUDIT FIX (Security #3) — computed into a variable and returned via a
  // plain `&&`, not `crypto.timingSafeEqual(...) && bufA.length === ...`:
  // that ordering would short-circuit on a length mismatch WITHOUT ever
  // calling timingSafeEqual, which is exactly the length-dependent timing
  // difference the padding above exists to hide. Both branches now do the
  // same work regardless of which input arrived.
  const contentMatches = crypto.timingSafeEqual(padA, padB);
  return bufA.length === bufB.length && contentMatches;
}

// TASK 3 AUDIT FIX (Important #10) — a weak-but-present secret used to be
// silently usable; this makes it behave exactly like an absent one. See
// env.js's own comment on env.adminSecretIsWeak for why boot itself isn't
// blocked over it.
function adminFeatureUnavailable(res) {
  res.status(503).json({ success: false, error: 'Admin dashboard is not configured on this server.' });
}

function adminAuth(req, res, next) {
  if (!env.adminSecret || env.adminSecretIsWeak) {
    return adminFeatureUnavailable(res);
  }

  const header = req.headers.authorization || '';
  const [scheme, token] = header.split(' ');
  if (scheme !== 'Bearer' || !token || !timingSafeStringEqual(token, env.adminSecret)) {
    return res.status(401).json({ success: false, error: 'Invalid admin credentials.' });
  }
  next();
}

// A dedicated login endpoint so the frontend's password field has something
// to POST to and get a clean 200/401 from, rather than probing a random GET
// route to test the secret it was just handed. Applied BEFORE adminAuth (it
// IS the auth check) but still behind authLimiter.
router.post('/login', authLimiter, (req, res) => {
  if (!env.adminSecret || env.adminSecretIsWeak) {
    return adminFeatureUnavailable(res);
  }
  const { secret } = req.body || {};
  if (!secret || !timingSafeStringEqual(secret, env.adminSecret)) {
    return res.status(401).json({ success: false, error: 'Incorrect secret.' });
  }
  res.json({ success: true });
});

router.use(authLimiter, adminAuth);

const wrap = (fn) => (req, res, next) => fn(req, res, next).catch(next);

router.get('/overview', wrap(async (req, res) => {
  res.json(await adminService.overview());
}));

router.get('/workspaces', wrap(async (req, res) => {
  res.json(await adminService.listWorkspaces());
}));

router.get('/users', wrap(async (req, res) => {
  res.json(await adminService.listUsers());
}));

router.post('/users/:id/reset-password', wrap(async (req, res) => {
  res.json(await adminService.resetUserPassword(req.params.id));
}));

router.delete('/users/:id', wrap(async (req, res) => {
  res.json(await adminService.hardDeleteUser(req.params.id));
}));

router.post('/workspaces/:id/impersonate', wrap(async (req, res) => {
  res.json(await adminService.impersonateWorkspace(req.params.id));
}));

router.post('/workspaces/:id/send-test-brief', wrap(async (req, res) => {
  res.json(await adminService.sendTestBrief(req.params.id));
}));

// The portal's "Powered by Archta" line. Body: { show_powered_by: boolean }.
router.patch('/workspaces/:id/branding', wrap(async (req, res) => {
  res.json(await adminService.setPoweredBy(req.params.id, (req.body || {}).show_powered_by));
}));

router.post('/workspaces/:id/reset-brief-cache', wrap(async (req, res) => {
  res.json(await adminService.resetBriefCache(req.params.id));
}));

router.get('/agents', wrap(async (req, res) => {
  const { org, agent, outcome } = req.query;
  res.json(await adminService.agentActionsLog({ orgId: org || null, agentName: agent || null, outcome: outcome || null }));
}));

router.get('/notifications', wrap(async (req, res) => {
  res.json(await adminService.notificationStats());
}));

router.get('/health', wrap(async (req, res) => {
  res.json(await adminService.health());
}));

// Audit C2-L11 — check the OpenAI model again (after changing OPENAI_BRIEF_MODEL or the
// key and redeploying, or when OpenAI was unreachable at boot). Read-only at OpenAI:
// GET /v1/models/<model>, no prompt sent. Answers the same shape Health shows.
// Batch I — platform alerts (migrations/135, services/platformAlerts.js): what is open,
// acknowledged and recently resolved, whether email and the dead-man's switch are working;
// run the checks now; acknowledge one. Never a link, a token or buyer data in any of it.
router.get('/alerts', wrap(async (req, res) => {
  res.json(await require('../services/platformAlerts').list());
}));

router.post('/alerts/check', wrap(async (req, res) => {
  const r = await require('../services/platformAlerts').runCycle({ doPing: false });
  res.json({ available: r.available, firing: r.raised, opened: r.opened, emailed: r.emailed, resolved: r.resolved, failed_checks: r.failed_checks, errors: r.errors.length });
}));

// Body: actor (optional, the name the operator signs with).
router.post('/alerts/:id/acknowledge', wrap(async (req, res) => {
  res.json(await require('../services/platformAlerts').acknowledge({ id: req.params.id, actor: req.body?.actor }));
}));

router.post('/ai-model-check', wrap(async (req, res) => {
  res.json(await require('../services/aiModelCheck').checkModel());
}));

// AUDIT FIX (AD7) — the sidebar used to show a static "Archta Admin" label
// with nothing distinguishing one deploy from the next, so "did my change
// actually ship" had no answer short of checking Render directly.
router.get('/version', wrap(async (req, res) => {
  res.json(adminService.version());
}));

// Audit C1-M15 — whether TRUST_PROXY_HOPS matches the proxies in front, judged
// from this request (middleware/proxyCheck.js). The address is the caller's own.
router.get('/proxy-check', wrap(async (req, res) => {
  res.json({ ...assessProxyChain({ forwardedFor: req.headers['x-forwarded-for'], hops: env.trustProxyHops, ip: req.ip }), your_address_as_seen: req.ip || null });
}));

// What this process is still doing: requests being answered and background work that outlives its
// request (utils/inflight.js). Counts only. The e2e harnesses wait for zero before they delete a
// workspace, so a receipt render finishing late does not write into a workspace that is already gone.
router.get('/background', wrap(async (req, res) => {
  res.json(require('../utils/inflight').snapshot());
}));

router.get('/migrations', wrap(async (req, res) => {
  res.json(await adminService.migrationStatus());
}));

// AI Evaluation System — runs tests/ai-evaluation/cases.js against a
// reserved, synthetic eval workspace (aiEvaluationService.js's own header
// explains why a GET here is safe despite writing rows) and reports
// pass/fail per case with the actual answer produced. Rarely called —
// gated behind an explicit "Run AI evaluation" button in the admin
// dashboard's Health tab, not fetched on every tab load, since each run
// costs real OpenAI calls.
router.get('/ai-evaluation', wrap(async (req, res) => {
  res.json(await aiEvaluation.runEvaluation());
}));

router.get('/revenue', wrap(async (req, res) => {
  res.json(await adminService.revenue());
}));

// ── Plans (migrations/120; services/planAdminService.js) ────────────────────
// Billing is manual: the operator records plan changes, dates and payments here. Every change
// needs a reason and lands in the insert-only ledger.
router.get('/plans', wrap(async (req, res) => {
  res.json(await planAdmin.catalog());
}));

// Expiring within 14 days, in grace, or lapsed — the Health tab's list.
router.get('/plan-health', wrap(async (req, res) => {
  res.json(await planAdmin.healthList());
}));

router.get('/workspaces/:id/plan', wrap(async (req, res) => {
  res.json(await planAdmin.getWorkspacePlan(req.params.id));
}));

// Body: any of plan, billing_period, renewal_date, status, grace_until, amount, founding_lock,
// locked_amount, limit_overrides, feature_overrides — plus `reason` (required) and `actor` (the
// name the operator signs the change with, optional).
router.put('/workspaces/:id/plan', wrap(async (req, res) => {
  const body = req.body || {};
  res.json(await planAdmin.changePlan(req.params.id, body, { reason: body.reason, actorLabel: body.actor }));
}));

router.get('/workspaces/:id/plan/ledger', wrap(async (req, res) => {
  res.json(await planAdmin.listLedger(req.params.id, { limit: req.query.limit }));
}));

// ── Sign-ups (migrations/134; services/signupService.js) ───────────────────
// A new sign-up's workspace waits here. Approving assigns the pilot plan; rejecting needs a
// reason (kept for the platform team, never shown to the applicant) and blocks the address.
// Every decision and every lifted block is written to re_admin_actions.
router.get('/signups/summary', wrap(async (req, res) => {
  res.json(await signups.summary());
}));

router.get('/signups', wrap(async (req, res) => {
  res.json(await signups.list({ status: req.query.status || 'pending', limit: req.query.limit }));
}));

// Body: actor (optional, the name the operator signs with).
router.post('/signups/:userId/approve', wrap(async (req, res) => {
  res.json(await signups.decide({ userId: req.params.userId, decision: 'approved', actor: req.body?.actor }));
}));

// Body: reason (required), actor (optional).
router.post('/signups/:userId/reject', wrap(async (req, res) => {
  res.json(await signups.decide({ userId: req.params.userId, decision: 'rejected', reason: req.body?.reason, actor: req.body?.actor }));
}));

router.get('/signup-blocks', wrap(async (req, res) => {
  res.json(await signups.listBlocks({ limit: req.query.limit }));
}));

// Body: reason (required), actor (optional).
router.post('/signup-blocks/:id/lift', wrap(async (req, res) => {
  res.json(await signups.liftBlock({ id: req.params.id, reason: req.body?.reason, actor: req.body?.actor }));
}));

router.get('/feature-usage', wrap(async (req, res) => {
  res.json(await adminService.featureUsage());
}));

router.get('/workspaces/:id/onboarding', wrap(async (req, res) => {
  res.json(await onboarding.checklist(req.params.id));
}));

router.get('/client-errors', wrap(async (req, res) => {
  res.json(await clientErrors.list());
}));

// The admin dashboard reporting ITS OWN bugs, same as the operator app does
// (routes/clientErrors.js) — a different route because there is no staff
// JWT / org context here to attach (adminAuth is a single shared secret,
// not a session), so orgId/userId are simply omitted; migrations/054 makes
// both columns nullable for exactly this case.
// AUDIT FIX (AD10) — admin.js no longer sends `screen` separately; it is the
// fragment of `url` (everything from '#' on), so it is derived here instead
// of carrying the same value twice over the wire. Malformed/relative `url`
// values fail `new URL()` — caught rather than 400ing a report over the one
// field that is least essential to it.
function screenFromUrl(url) {
  try {
    return new URL(url).hash || null;
  } catch {
    return null;
  }
}

router.post('/client-errors', wrap(async (req, res) => {
  const { message, stack, url, user_agent } = req.body || {};
  if (!message) return res.status(400).json({ error: 'message is required' });
  await clientErrors.report({ app: 'admin', message, stack, screen: screenFromUrl(url), url, userAgent: user_agent });
  res.status(201).json({ reported: true });
}));

router.post('/client-errors/resolve', wrap(async (req, res) => {
  const { ids } = req.body || {};
  if (!Array.isArray(ids) || !ids.length) return res.status(400).json({ error: 'ids must be a non-empty array' });
  await clientErrors.resolve(ids);
  res.json({ resolved: ids.length });
}));

module.exports = router;
