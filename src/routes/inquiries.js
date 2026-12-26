// routes/inquiries.js — the funnel's staff form: log an inquiry, move it between
// stages, mark it lost, correct it, and name the stages (Sales Velocity
// Intelligence, batch A). All of it is inquiryService.js; this file is the HTTP layer.
//
//   GET  /inquiries/config                    stage names, controlled lists, the notice sentence
//   PUT  /inquiries/config                    rename / switch off optional stages   funnel.configure
//   GET  /inquiries                           ?status=open|lost|all &stage &project_id &assigned_rep_id &customer_id
//   POST /inquiries                           log one (the notice must be attested)
//   GET  /inquiries/:id                       with its stage history and linked reservations
//   PATCH /inquiries/:id                      project, source, interest; assigning needs inquiries.assign
//   POST /inquiries/:id/stage                 { stage: 'qualified'|'inspection', entered_at?, objection? }
//   POST /inquiries/:id/lost                  { loss_reason, objection?, entered_at? }
//   POST /inquiries/:id/events/:eventId/void  { reason }  — the latest stage entry only (this reopens a lost one)
//   POST /inquiries/:id/void                  { reason }
//
// Who may do what is permissions.js ('inquiries.read' / '.write' / '.assign',
// 'funnel.configure'); which inquiries a Sales Executive sees is inquiryService.js.
// Nothing here deletes: a correction is a void, with a coded reason.
const express = require('express');
const rateLimit = require('express-rate-limit');
const { requirePermission } = require('../middleware/rbac');
const { requireFeature } = require('../middleware/entitlements');
const inquiries = require('../services/inquiryService');

const router = express.Router();

// A form, not a bulk door: generous for a person, a wall for a script.
const writeLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 300,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.userId || req.ip,
  message: { error: 'Too many inquiry changes. Wait a few minutes and try again.' },
});

router.get('/config', requirePermission('inquiries.read'), async (req, res, next) => {
  try { res.json(await inquiries.describe(req.orgId)); } catch (e) { next(e); }
});

router.put('/config', requirePermission('funnel.configure'), requireFeature('inquiries', { readsOpen: true }), writeLimiter, async (req, res, next) => {
  try { res.json(await inquiries.saveConfig(req, req.body)); } catch (e) { next(e); }
});

router.get('/', requirePermission('inquiries.read'), async (req, res, next) => {
  try {
    res.json(await inquiries.list(req, {
      status: req.query.status,
      stage: req.query.stage,
      projectId: req.query.project_id,
      assignedRepId: req.query.assigned_rep_id,
      customerId: req.query.customer_id,
      limit: req.query.limit,
      offset: req.query.offset,
    }));
  } catch (e) { next(e); }
});

router.post('/', requirePermission('inquiries.write'), requireFeature('inquiries', { readsOpen: true }), writeLimiter, async (req, res, next) => {
  try { res.status(201).json(await inquiries.log(req, req.body)); } catch (e) { next(e); }
});

router.get('/:id', requirePermission('inquiries.read'), async (req, res, next) => {
  try { res.json(await inquiries.detail(req, req.params.id)); } catch (e) { next(e); }
});

router.patch('/:id', requirePermission('inquiries.write'), requireFeature('inquiries', { readsOpen: true }), writeLimiter, async (req, res, next) => {
  try { res.json(await inquiries.update(req, req.params.id, req.body)); } catch (e) { next(e); }
});

router.post('/:id/stage', requirePermission('inquiries.write'), requireFeature('inquiries', { readsOpen: true }), writeLimiter, async (req, res, next) => {
  try { res.status(201).json(await inquiries.recordStage(req, req.params.id, req.body)); } catch (e) { next(e); }
});

router.post('/:id/lost', requirePermission('inquiries.write'), requireFeature('inquiries', { readsOpen: true }), writeLimiter, async (req, res, next) => {
  try { res.status(201).json(await inquiries.markLost(req, req.params.id, req.body)); } catch (e) { next(e); }
});

router.post('/:id/events/:eventId/void', requirePermission('inquiries.write'), requireFeature('inquiries', { readsOpen: true }), writeLimiter, async (req, res, next) => {
  try { res.json(await inquiries.voidEvent(req, req.params.id, req.params.eventId, req.body?.reason)); } catch (e) { next(e); }
});

router.post('/:id/void', requirePermission('inquiries.write'), requireFeature('inquiries', { readsOpen: true }), writeLimiter, async (req, res, next) => {
  try { res.json(await inquiries.voidInquiry(req, req.params.id, req.body?.reason)); } catch (e) { next(e); }
});

module.exports = router;
