// routes/erasure.js — the owner's side of a buyer's erasure request.
//
// Deciding (approve / reject, with a reason) goes through the approval queue's
// own POST /approvals/:id/approve|reject, which delegates to
// erasureService.decide — one queue, one door for every kind of request. What
// is here is the rest of the owner's path: the queue of erasure requests with
// the buyer's name, the preview, and the single irreversible action.
//
// Every route is 'erasure.review' (owner only, permissions.js). A sales
// director can see that a request exists in the shared approvals queue; they
// cannot reach any of this.
const express = require('express');
const rateLimit = require('express-rate-limit');
const { requirePermission } = require('../middleware/rbac');
const erasure = require('../services/erasureService');

const router = express.Router();

// The preview runs a dry-run scrub of the whole workspace's free text; bounded
// so a stuck client cannot hammer it. Per user, not per IP.
const previewLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.userId || req.ip,
  message: { error: 'Too many previews. Wait a few minutes and try again.' },
});

router.get('/queue', requirePermission('erasure.review'), async (req, res, next) => {
  try {
    res.json(await erasure.queue(req.orgId));
  } catch (e) { next(e); }
});

router.get('/:id/preview', requirePermission('erasure.review'), previewLimiter, async (req, res, next) => {
  try {
    res.json(await erasure.previewFor(req.orgId, req.params.id));
  } catch (e) { next(e); }
});

// Irreversible. The body must say so — a bare POST does nothing.
router.post('/:id/execute', requirePermission('erasure.review'), async (req, res, next) => {
  try {
    if (req.body?.confirm !== true) {
      return res.status(400).json({ error: 'Confirm that you have read the preview and that this cannot be undone.' });
    }
    res.json(await erasure.execute(req, req.params.id));
  } catch (e) { next(e); }
});

module.exports = router;
