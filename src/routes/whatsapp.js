// routes/whatsapp.js — the WhatsApp automation switch, its connection test, and
// per-buyer consent. Mounted at /api/re/whatsapp.
//
// Connecting the workspace's own number (the token, phone number id, account id)
// is PUT /settings/whatsapp and stays owner-only (settings.write). What lives
// here is what you do with a connection that exists:
//   GET  /whatsapp/automation             the status the Settings card draws
//   POST /whatsapp/test                   send one real test message
//   PUT  /whatsapp/automation             switch automatic sending on or off
//   GET  /whatsapp/consent-options        the "how did they agree" list + the bulk wording
//   GET  /whatsapp/consent/:customerId    one buyer's consent record, with who recorded it
//   PUT  /whatsapp/consent/:customerId    record one buyer's consent (or withdrawal)
//   POST /whatsapp/consent/bulk           record many, on a staff attestation
// Every route is org-scoped through req.orgId; a customer id from another
// workspace is a 404, never a read or a write.

const express = require('express');
const rateLimit = require('express-rate-limit');
const { requirePermission } = require('../middleware/rbac');
const { requireFeature } = require('../middleware/entitlements');
const automation = require('../services/whatsappAutomationService');
const consent = require('../services/whatsappConsentService');
const policy = require('../services/whatsappPolicy');
const { isUuid } = require('../services/auditService');
const notify = require('../services/notificationService');
const router = express.Router();

// The test sends a real message from the workspace's number: a person hammering
// the button is spending the developer's WhatsApp quality rating.
const testLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `wa-test:${req.userId || 'anon'}`,
  message: { error: 'Too many test messages. Wait a few minutes and try again.' },
});

router.get('/automation', requirePermission('whatsapp.automation'), requireFeature('whatsapp'), async (req, res, next) => {
  try { res.json(await automation.getState(req.orgId)); } catch (e) { next(e); }
});

router.post('/test', requirePermission('whatsapp.automation'), requireFeature('whatsapp'), testLimiter, async (req, res, next) => {
  try {
    const result = await notify.sendTestWhatsApp({ orgId: req.orgId, to: String(req.body?.to || '') });
    if (result.valid) await automation.recordTestSuccess(req.orgId, req);
    res.json({ ...result, state: await automation.getState(req.orgId) });
  } catch (e) { next(e); }
});

router.put('/automation', requirePermission('whatsapp.automation'), requireFeature('whatsapp'), async (req, res, next) => {
  try {
    if (typeof req.body?.enabled !== 'boolean') return res.status(400).json({ error: 'enabled must be true or false.' });
    if (req.body.enabled) {
      await automation.enable(req.orgId, req);
    } else {
      await automation.disable(req.orgId, { reason: 'Switched off by a member of staff.', req });
    }
    res.json(await automation.getState(req.orgId));
  } catch (e) {
    if (e.code === 'AUTOMATION_BLOCKED') return res.status(409).json({ error: e.message, code: e.code, blockers: e.blockers || [] });
    next(e);
  }
});

router.get('/consent-options', requirePermission('customers.whatsappConsent'), (req, res) => {
  res.json({
    // A person can pick any of these but "bulk_attestation", which only the bulk record sets.
    methods: policy.CONSENT_METHODS.filter((m) => m.value !== 'bulk_attestation'),
    bulk_attestation_text: policy.BULK_ATTESTATION_TEXT,
    bulk_max: consent.BULK_MAX,
    note_max: policy.NOTE_MAX,
  });
});

// Registered BEFORE '/consent/:customerId' so "bulk" is never read as a customer id.
router.post('/consent/bulk', requirePermission('customers.whatsappConsentBulk'), async (req, res, next) => {
  try {
    res.json(await consent.recordBulk(req, {
      customerIds: req.body?.customer_ids,
      attest: req.body?.attest,
      obtainedAt: req.body?.obtained_at,
    }));
  } catch (e) { next(e); }
});

router.get('/consent/:customerId', requirePermission('customers.whatsappConsent'), async (req, res, next) => {
  try {
    if (!isUuid(req.params.customerId)) return res.status(404).json({ error: 'Customer not found' });
    res.json(await consent.getConsent(req, req.params.customerId));
  } catch (e) { next(e); }
});

router.put('/consent/:customerId', requirePermission('customers.whatsappConsent'), async (req, res, next) => {
  try {
    if (!isUuid(req.params.customerId)) return res.status(404).json({ error: 'Customer not found' });
    res.json(await consent.recordConsent(req, req.params.customerId, {
      status: req.body?.status,
      method: req.body?.method,
      note: req.body?.note,
      obtained_at: req.body?.obtained_at,
    }));
  } catch (e) { next(e); }
});

module.exports = router;
