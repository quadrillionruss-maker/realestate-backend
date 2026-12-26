// routes/plan.js — the workspace's own plan, read-only: GET /api/re/plan.
//
// The "Plan and usage" screen: plan, billing period, renewal date, status, usage against each
// limit with the 80% warning, and which features each plan unlocks. NO checkout, NO payment
// button, NO write route — plans are set by the platform operator (routes/admin.js), and this
// router takes no workspace id at all: it answers for req.orgId and nothing else, so one
// workspace can never read another's plan or ledger through it.
const express = require('express');
const { requirePermission } = require('../middleware/rbac');
const entitlements = require('../services/entitlements');
const plans = require('../config/plans');
const rules = require('../services/planRules');

const router = express.Router();

router.get('/', requirePermission('plan.read'), async (req, res, next) => {
  try {
    const description = await entitlements.describe(req.orgId, { fresh: true });
    res.json({
      ...description,
      // The ladder, for "Unlocked on Growth" — names and prices as data, no way to buy.
      catalog: plans.PLAN_ORDER.filter((p) => p !== 'pilot').map((key) => ({
        key,
        label: plans.PLANS[key].label,
        description: plans.PLANS[key].description,
        support_label: plans.PLANS[key].supportLabel,
        limits: plans.PLANS[key].limits,
        monthly: plans.displayPrice(key, 'monthly'),
        annual: plans.displayPrice(key, 'annual'),
      })),
    });
  } catch (e) { next(e); }
});

// How many more buyers the import wizard may add — the wizard's preview asks this BEFORE it
// writes anything, so a file that will not fit is refused whole and says why. Takes no id:
// it answers for req.orgId. The server re-checks on the import itself (a client can skip
// this call); this only lets the screen say so first.
router.get('/room/buyers', requirePermission('imports.write'), async (req, res, next) => {
  try {
    const ctx = await entitlements.getContext(req.orgId, { fresh: true });
    const max = ctx.limits.buyers;
    const lapsed = ctx.status.status === 'lapsed';
    let used = null;
    let room = null;
    if (max !== null) {
      used = (await entitlements.usageFor(req.orgId)).buyers;
      room = Math.max(0, max - used);
    }
    res.json({ limit: 'buyers', plan_label: rules.planLabel(ctx.subscription.plan), max, used, room, lapsed });
  } catch (e) { next(e); }
});

module.exports = router;
