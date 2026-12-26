// routes/index.js — the whole API behind one prefix.
//
// Mounted by server.js, where the order matters:
//
//   app.use(express.json());
//   app.use('/api/re', authenticate, reRoutes);
//
// It must sit AFTER express.json(), or req.body is undefined in every handler
// below. `authenticate` runs in front rather than inside, so a route can never
// be added that forgets it; orgContext then turns req.user into req.orgId.

const express = require('express');
const { orgContext } = require('../middleware/orgContext');
const { twoFactorGate } = require('../middleware/twoFactor');
const { signupGate } = require('../middleware/signupGate');

const router = express.Router();

router.use(orgContext);
// Audit C1-L15: a workspace that requires two-factor sign-in refuses a member without it
// (403 TWO_FACTOR_REQUIRED). /api/auth/* is outside, so they can still switch it on.
// A new sign-up's own workspace waits for the platform operator (migrations/134). Before the
// two-factor gate: somebody waiting for approval has nothing to protect yet.
router.use(signupGate);
router.use(twoFactorGate);

router.use('/projects', require('./projects'));
router.use('/units', require('./units'));
router.use('/customers', require('./customers'));
router.use('/sales-reps', require('./salesReps'));
router.use('/reservations', require('./reservations'));
router.use('/payments', require('./payments'));
router.use('/documents', require('./documents'));
router.use('/tasks', require('./tasks'));
router.use('/dashboard', require('./dashboard'));
router.use('/brief', require('./brief'));
router.use('/promises', require('./promises'));
router.use('/commissions', require('./commissions'));
router.use('/search', require('./search'));
router.use('/imports', require('./imports'));
router.use('/reports', require('./reports'));
router.use('/audit', require('./audit'));
router.use('/settings', require('./settings'));
router.use('/recycle', require('./recycle'));
router.use('/group', require('./group'));
router.use('/hardship-requests', require('./hardshipRequests'));
router.use('/legal-cases', require('./legalCases'));
router.use('/financing-requests', require('./financingRequests'));
router.use('/handover', require('./handover'));
router.use('/contractor-payments', require('./contractorPayments'));
router.use('/community', require('./community'));
router.use('/push', require('./push'));
router.use('/scheduled-messages', require('./scheduledMessages'));
router.use('/client-errors', require('./clientErrors'));
router.use('/attendance', require('./attendance'));
router.use('/logs', require('./logs'));
router.use('/campaigns', require('./campaigns'));
router.use('/analytics', require('./analytics'));
router.use('/ai', require('./ai'));
router.use('/approvals', require('./approvals'));
router.use('/escrow', require('./escrow'));
router.use('/erasure', require('./erasure'));
router.use('/payment-stress', require('./paymentStress'));
router.use('/inquiries', require('./inquiries'));
router.use('/sales-velocity', require('./salesVelocity'));
router.use('/whatsapp', require('./whatsapp'));
router.use('/plan', require('./plan'));

module.exports = router;
