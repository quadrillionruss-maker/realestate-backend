// routes/escrow.js — escrow tracking, record-keeping only (migrations/096).
//
// Thin HTTP layer over src/services/escrowService.js. Every response that
// describes escrow carries `disclaimer`: Archta records this information
// only; it does not hold or move these funds. Nothing reachable from here
// calls Paystack, a bank, or sends a message.
//
// Gates: escrow.read (every role, row- and figure-filtered in the service)
// and escrow.manage (owner, sales director). Deleting a holding is the
// recycle bin's job (DELETE /recycle/escrow/:id, owner only) like every other
// delete in this API; a release is never deleted, only voided.
const express = require('express');
const { requirePermission } = require('../middleware/rbac');
const { requireFeature } = require('../middleware/entitlements');
const escrow = require('../services/escrowService');

const router = express.Router();

router.get('/', requirePermission('escrow.read'), async (req, res, next) => {
  try {
    res.json(await escrow.listHoldings(req, {
      projectId: req.query.project_id || null,
      status: req.query.status || null,
      custodian: req.query.custodian || null,
    }));
  } catch (e) { next(e); }
});

// ?reservation_ids=a,b,c — the buyer panel and reservation view's summary.
router.get('/summary', requirePermission('escrow.read'), async (req, res, next) => {
  try {
    const ids = String(req.query.reservation_ids || '').split(',').map((s) => s.trim()).filter(Boolean).slice(0, 200);
    res.json({ disclaimer: escrow.DISCLAIMER, holdings: await escrow.summaryForReservations(req, ids) });
  } catch (e) { next(e); }
});

router.get('/:id', requirePermission('escrow.read'), async (req, res, next) => {
  try {
    res.json(await escrow.getHolding(req, req.params.id));
  } catch (e) { next(e); }
});

router.post('/', requirePermission('escrow.manage'), requireFeature('escrow', { readsOpen: true }), async (req, res, next) => {
  try {
    res.status(201).json(await escrow.createHolding(req, req.body || {}));
  } catch (e) { next(e); }
});

router.patch('/:id', requirePermission('escrow.manage'), requireFeature('escrow', { readsOpen: true }), async (req, res, next) => {
  try {
    res.json(await escrow.updateHolding(req, req.params.id, req.body || {}));
  } catch (e) { next(e); }
});

router.post('/:id/releases', requirePermission('escrow.manage'), requireFeature('escrow', { readsOpen: true }), async (req, res, next) => {
  try {
    res.status(201).json(await escrow.recordRelease(req, req.params.id, req.body || {}));
  } catch (e) { next(e); }
});

router.post('/:id/releases/:releaseId/void', requirePermission('escrow.manage'), requireFeature('escrow', { readsOpen: true }), async (req, res, next) => {
  try {
    res.json(await escrow.voidRelease(req, req.params.id, req.params.releaseId, req.body?.reason));
  } catch (e) { next(e); }
});

router.post('/:id/documents', requirePermission('escrow.manage'), requireFeature('escrow', { readsOpen: true }), async (req, res, next) => {
  try {
    res.status(201).json(await escrow.attachDocument(req, req.params.id, req.body || {}));
  } catch (e) { next(e); }
});

router.get('/:id/documents/:documentId/download', requirePermission('escrow.read'), async (req, res, next) => {
  try {
    res.json(await escrow.documentDownloadUrl(req, req.params.id, req.params.documentId));
  } catch (e) { next(e); }
});

module.exports = router;
