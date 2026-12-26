// middleware/entitlements.js — the Express adapter for services/entitlements.js, the way
// rbac.js is for permissions.js. Mount it AFTER requirePermission (role first, then plan):
//
//   router.post('/', requirePermission('escrow.manage'), requireFeature('escrow'), handler)
//
// A refusal is a 403 with a stable machine code the browser can switch on:
//   { code: 'plan_feature_locked', feature, reason: 'plan' | 'override' | 'lapsed', required_plan }
//   { code: 'plan_limit_reached',  limit,   reason: 'limit' | 'lapsed', used, max }
// and an `error` sentence written for the person who sees it.

const entitlements = require('../services/entitlements');

const isRead = (req) => req.method === 'GET' || req.method === 'HEAD';

// requireFeature('salesVelocity')                    gate every method (an analytic view)
// requireFeature('escrow', { readsOpen: true })     gate writes only — the records already
//                                                    held stay readable on any plan (a
//                                                    downgrade never hides data)
function requireFeature(feature, { readsOpen = false, action } = {}) {
  return async function planFeatureGate(req, res, next) {
    try {
      const reading = isRead(req);
      if (reading && readsOpen) return next();
      const verdict = await entitlements.checkFeature(req.orgId, feature, {
        write: !reading, role: req.orgRole, branchPermissions: req.orgBranchPermissions, action,
      });
      if (!verdict.allowed) {
        return res.status(403).json(entitlements.denialBody({ ...verdict, code: verdict.code || 'plan_feature_locked' }));
      }
      next();
    } catch (e) { next(e); }
  };
}

// requireRoom('projects') — refuses a NEW record of this kind when the plan has no room.
// For a body-dependent count (an import) the handler calls entitlements.checkAdd itself.
function requireRoom(limit, { adding = 1 } = {}) {
  return async function planLimitGate(req, res, next) {
    try {
      const verdict = await entitlements.checkAdd(req.orgId, limit, { adding });
      if (!verdict.allowed) return res.status(403).json(entitlements.denialBody(verdict));
      next();
    } catch (e) { next(e); }
  };
}

module.exports = { requireFeature, requireRoom };
