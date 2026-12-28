// routes/portal.js — the buyer-facing API. Mounted at /api/portal, OUTSIDE
// the staff `authenticate` middleware, because a buyer holds a portal link and
// not a staff token.
//
// The two tokens are not interchangeable in either direction: a portal token
// carries `aud: 're-portal'`, which src/middleware/auth.js never accepts, and
// a staff token has no audience claim, which portalService pins. That is the
// whole security boundary and it is worth stating plainly.
//
// Everything below scopes to the customer resolved FROM THE TOKEN. No handler
// takes a customer id from the URL or the body, because the moment one does,
// changing a digit in a link shows you someone else's payment history.

const express = require('express');
const rateLimit = require('express-rate-limit');
const portal = require('../services/portalService');
const { getDownloadUrl } = require('../services/documentService');
const { contentDisposition } = require('../utils/pdfFileName');
const { initInstallmentPayment } = require('../services/paystackService');
const { auditSystem } = require('../services/auditService');
const hardship = require('../services/hardshipService');
const messages = require('../services/messageService');
const financing = require('../services/financingService');
const exchangeRates = require('../services/exchangeRateService');
const handover = require('../services/handoverService');
const community = require('../services/communityService');
const satisfactionSurvey = require('../services/satisfactionSurveyService');
const referrals = require('../services/referralService');
const portalNotifications = require('../services/portalNotificationService');
const featureUsage = require('../services/featureUsageService');
const clientErrors = require('../services/clientErrorService');
const erasure = require('../services/erasureService');
const statements = require('../services/statementService');
const contactChange = require('../services/contactChangeService');
const linkRequests = require('../services/portalLinkRequestService');
const { PRIVACY_NOTICE_VERSION } = require('../services/ndprPolicy');

const router = express.Router();

// Keyed by the token's own customer id rather than IP: the global 600/15min
// limiter (server.js) is loose enough to let one buyer session, or a stolen
// link, hammer payment initialization — a real Paystack transaction — far
// beyond normal use. Bounded here independently of how many other requests
// that IP happens to be making.
const payLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.customer?.id || req.ip,
  message: { error: 'Too many payment attempts. Wait a few minutes and try again.' },
});

// The token arrives as a bearer header (the page reads it out of the URL
// fragment once, then keeps it in memory — the fragment is never sent to a
// server, which is why the link is in the hash and not the query string).
// The header is the ONLY accepted form, deliberately — a query-string
// fallback would put this same highly privileged token into server, proxy
// and CDN access logs, and into the Referer header of any third-party
// resource the page loads, defeating the entire point of keeping it out of
// the URL in the first place.
async function portalAuth(req, res, next) {
  try {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    req.customer = await portal.verifyPortalToken(token);
    next();
  } catch (err) {
    // Deliberate throws (no token, expired, revoked) already carry
    // statusCode: 401 — errorHandler reads that straight through. Anything
    // without one (a transient Supabase error inside verifyPortalToken) is
    // exactly the kind of internal detail that must NOT be reported to a
    // buyer as if their link were invalid, and must be redacted in
    // production like every other unexpected failure in this app.
    next(err);
  }
}

// ── "My link has expired" — the ONE route here that needs no valid link ─────
// Registered before portalAuth on purpose: the caller's link is expired or
// revoked, which is exactly what portalAuth refuses. It is still identified by
// that link (see portalLinkRequestService), never by anything typed, so it
// cannot be used to ask "is this person a buyer?". Every call gets the same 202
// whatever happened, and the work runs after the response so timing says
// nothing either. Per IP, hourly: a person with a dead link needs one try.
const linkRequestLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests. Please try again later, or contact the sales office directly.' },
});

router.post('/request-link', linkRequestLimiter, (req, res) => {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  res.status(202).json({ received: true, message: linkRequests.LINK_REQUEST_MESSAGE });
  // handle() never throws or rejects; the catch is belt and braces.
  linkRequests.handle(token).catch(() => {});
});

router.use(portalAuth);

// A statement is a headless-Chromium render, the heaviest thing a buyer can ask
// this API for, and a real buyer wants one a few times a year. Same per-buyer
// keying as the payment limiter above rather than per IP.
const statementLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 8,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.customer?.id || req.ip,
  message: { error: 'Too many statement downloads. Wait a few minutes and try again.' },
});

// Privacy acknowledgement and erasure requests are low-volume, one-off acts; a
// tight per-buyer budget costs a real buyer nothing and stops a script filling
// the owner's approval queue.
const privacyLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 12,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.customer?.id || req.ip,
  message: { error: 'Too many attempts. Wait a few minutes and try again.' },
});

// Audit C1-L13 — every other write a buyer can make. Each used to rely on the global
// limit alone (600 per 15 minutes per IP), so one portal link, or a script holding a
// stolen one, could post hundreds of messages, forum posts or hardship requests into a
// workspace's queues. Per buyer, keyed like the limiters above, with budgets no real
// buyer comes near: a hardship or financing request is a once-in-a-while act (one
// shared budget for both), a conversation is a few dozen messages at most.
function buyerWriteLimiter(max, message) {
  return rateLimit({
    windowMs: 15 * 60 * 1000,
    max,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => req.customer?.id || req.ip,
    message: { error: message },
  });
}
const requestLimiter = buyerWriteLimiter(6, 'Too many requests sent. Wait a few minutes and try again.');
const messageLimiter = buyerWriteLimiter(30, 'Too many messages. Wait a few minutes and try again.');
const communityLimiter = buyerWriteLimiter(30, 'Too many community actions. Wait a few minutes and try again.');
const notificationReadLimiter = buyerWriteLimiter(120, 'Too many requests. Wait a few minutes and try again.');
const surveyLimiter = buyerWriteLimiter(6, 'Too many survey submissions. Wait a few minutes and try again.');

// A genuinely broken screen can re-render (and re-throw) on every retry or
// route change — bounded so that doesn't turn into a flood, not because a
// real buyer is expected to ever get near this. Same budget and reasoning
// as the operator app's own reporter (routes/clientErrors.js); a buyer's
// bearer token has aud:'re-portal', which the operator route's staff
// `authenticate` middleware rejects outright, so this page needs its own
// route rather than reusing that one — see portal.js's own comment on why
// the two tokens are not interchangeable in either direction.
const clientErrorLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.customer?.id || req.ip,
  message: { error: 'Too many error reports.' },
});

router.post('/client-errors', clientErrorLimiter, async (req, res, next) => {
  try {
    const { message, stack, screen, url, user_agent } = req.body || {};
    if (!message) return res.status(400).json({ error: 'message is required' });

    // A buyer is not a `users` row, so userId is always null here — the
    // same nullable column an error that fires before any session exists at
    // all already needs (see migrations/054's own comment on that).
    await clientErrors.report({
      orgId: req.customer.organization_id,
      userId: null,
      app: 'portal',
      message, stack, screen, url, userAgent: user_agent,
    });
    res.status(201).json({ reported: true });
  } catch (e) { next(e); }
});

router.get('/me', async (req, res, next) => {
  try {
    featureUsage.track(req.customer.organization_id, 'portal_opened');
    const account = await portal.loadPortalAccount(req.customer);
    // NDPR: whether this buyer has acknowledged the current privacy notice, and
    // where any erasure request of theirs stands.
    account.privacy = portal.privacyState(req.customer);
    account.erasure = await erasure.statusForBuyer(req.customer);
    account.contact_change = await contactChange.statusForBuyer(req.customer);
    res.json(account);
  } catch (e) { next(e); }
});

// The buyer acknowledges the privacy notice they were shown. They must name
// the version, so an acknowledgement of an old notice cannot be recorded
// against a newer one.
router.post('/consent', privacyLimiter, async (req, res, next) => {
  try {
    if (req.body?.notice_version !== PRIVACY_NOTICE_VERSION) {
      return res.status(409).json({ error: 'The privacy notice has been updated. Please reload this page and read the current version.' });
    }
    res.json(await portal.recordConsent(req.customer));
  } catch (e) { next(e); }
});

// A buyer asks for their personal data to be erased. This only RECORDS the
// request in the owner's approval queue; nothing is erased until the owner
// approves and carries it out.
router.post('/erasure-request', privacyLimiter, async (req, res, next) => {
  try {
    res.status(201).json(await erasure.requestErasure(req.customer));
  } catch (e) { next(e); }
});

// A buyer asks to change the phone or email on their record. It only RECORDS a
// request in the approval queue (owner or sales director decides); nothing on
// the buyer's record changes until then, and the proposed values are not
// written to the audit log.
const contactChangeLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.customer?.id || req.ip,
  message: { error: 'Too many attempts. Wait a few minutes and try again.' },
});

router.post('/contact-change', contactChangeLimiter, async (req, res, next) => {
  try {
    const body = req.body || {};
    await contactChange.requestChange(req.customer, { email: body.email, phone: body.phone });
    res.status(201).json(await contactChange.statusForBuyer(req.customer));
  } catch (e) {
    // errorHandler replaces every 5xx message with "Something went wrong." in
    // production, which would hide this buyer-facing sentence (the same trap
    // the pay route answers inline) — so this one is answered here.
    if (e.code === 'CONTACT_CHANGE_UNAVAILABLE') return res.status(503).json({ success: false, code: e.code, error: e.message });
    next(e);
  }
});

router.get('/documents/:id/download', async (req, res, next) => {
  try {
    await portal.assertOwnsDocument(req.customer, req.params.id);
    const result = await getDownloadUrl(req.customer.organization_id, req.params.id);
    if (result.notFound) return res.status(404).json({ error: 'Document not found' });
    if (result.notGenerated) return res.status(409).json({ error: 'That document is not ready yet.' });

    // Worth recording: a buyer downloading their own allocation letter is
    // exactly the kind of fact a later dispute turns on.
    auditSystem({
      orgId: req.customer.organization_id,
      actorKind: 'portal',
      actorEmail: req.customer.email,
      action: 'document.downloaded',
      entityType: 're_documents',
      entityId: req.params.id,
      summary: `${req.customer.full_name} downloaded a document from the buyer portal`,
    });

    res.json(result);
  } catch (e) { next(e); }
});

// A buyer paying their own installment without anyone having to send them a
// link is the point of the whole portal. The amount is decided server-side
// from the schedule row — the browser does not get to say what it owes.
router.post('/pay/:scheduleId', payLimiter, async (req, res, next) => {
  try {
    await portal.assertOwnsSchedule(req.customer, req.params.scheduleId);

    const email = req.customer.email || req.body?.email;
    if (!email) {
      return res.status(400).json({ error: 'Paystack needs an email address for the receipt. Add one and try again.' });
    }

    // Send them back to the portal, not to Paystack's default page. `?paid=1`
    // is what tells the page to show "awaiting confirmation" instead of the
    // same unpaid row the buyer just paid — which is how a buyer talks
    // themselves into paying twice.
    const env = require('../config/env');
    const callbackUrl = env.appUrl
      ? `${env.appUrl}/portal.html?paid=${encodeURIComponent(req.params.scheduleId)}`
      : null;

    let result;
    try {
      result = await initInstallmentPayment(
        req.customer.organization_id,
        req.params.scheduleId,
        email,
        { callbackUrl }
      );
    } catch (err) {
      // A buyer is never shown provider configuration text ("Paystack is not
      // configured", a rejected key, an unreadable workspace key). They get
      // what they can act on. It is answered here and not thrown, because
      // errorHandler replaces every 5xx message with "Something went wrong."
      // in production — the friendly sentence would never reach them. The real
      // reason still goes to the server log and to the admin error feed.
      const failure = portal.buyerPaymentFailure(err);
      if (!failure) throw err;
      console.warn('[portal] online payment unavailable:', err.message);
      clientErrors.reportServerError({ req, err, statusCode: 503 }).catch(() => {});
      return res.status(503).json({ success: false, code: failure.code, error: failure.message });
    }

    auditSystem({
      orgId: req.customer.organization_id,
      actorKind: 'portal',
      actorEmail: req.customer.email,
      action: 'payment.initiated',
      entityType: 're_installment_schedule',
      entityId: req.params.scheduleId,
      summary: `${req.customer.full_name} started a payment of ₦${Number(result.amount).toLocaleString('en-NG')} from the buyer portal`,
      metadata: { reference: result.reference, amount: result.amount },
    });

    res.json(result);
  } catch (e) { next(e); }
});

// The buyer's statement of account for one reservation — rebuilt from the live
// ledger on every request, never stored (statementService.js). The reservation
// must be the token's own buyer's, and a cancelled one is not shown on this page
// so it is not offered here either; both read as 404, never as "exists but not
// yours".
router.get('/statement/:reservationId', statementLimiter, async (req, res, next) => {
  try {
    await portal.assertOwnsReservation(req.customer, req.params.reservationId);
    const result = await statements.generateStatement(req.customer.organization_id, req.params.reservationId, {
      customerId: req.customer.id,
      excludeCancelled: true,
    });
    if (result.notFound) return res.status(404).json({ error: 'Reservation not found' });

    auditSystem({
      orgId: req.customer.organization_id,
      actorKind: 'portal',
      actorEmail: req.customer.email,
      action: 'statement.downloaded',
      entityType: 're_reservations',
      entityId: req.params.reservationId,
      summary: `${req.customer.full_name} downloaded a statement of account from the buyer portal`,
    });

    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': contentDisposition(result.filename),
      'Cache-Control': 'no-store',
    }).send(result.pdf);
  } catch (e) {
    // The renderer being unavailable is a 5xx, whose message errorHandler would
    // hide in production — a buyer is told to try again instead of "Something
    // went wrong".
    if (e.code === 'STATEMENT_UNAVAILABLE') {
      clientErrors.reportServerError({ req, err: e.cause || e, statusCode: 503 }).catch(() => {});
      return res.status(503).json({ success: false, code: e.code, error: e.message });
    }
    next(e);
  }
});

// FEATURE — payment pause / hardship mode. The eligibility rule ("has no
// existing pending or approved request, has never had an approved one
// before") is checked again here, server-side, even though the buyer
// portal's own UI already hides the button in the same case — that hiding
// is presentation only, the same rule every other permission check in this
// product follows.
router.post('/hardship-request/:reservationId', requestLimiter, async (req, res, next) => {
  try {
    await portal.assertOwnsReservation(req.customer, req.params.reservationId);
    const data = await hardship.requestPause(req.customer, req.params.reservationId, {
      reason: req.body?.reason,
      pauseMonths: req.body?.pause_months,
    });
    res.status(201).json(data);
  } catch (e) { next(e); }
});

// ── Messages ─────────────────────────────────────────────────────────────
// One thread per BUYER (re_messages.customer_id), not per reservation —
// :reservationId in the URL only proves this buyer actually owns something
// here, matching every other portal route's shape.
router.get('/messages/:reservationId', async (req, res, next) => {
  try {
    await portal.assertOwnsReservation(req.customer, req.params.reservationId);
    const data = await messages.listForCustomer(req.customer.organization_id, req.customer.id);
    await messages.markRead(req.customer.organization_id, req.customer.id, 'buyer');
    res.json(data);
  } catch (e) { next(e); }
});

router.post('/messages/:reservationId', messageLimiter, async (req, res, next) => {
  try {
    await portal.assertOwnsReservation(req.customer, req.params.reservationId);
    const data = await messages.sendFromBuyer(req.customer, req.body?.message);
    res.status(201).json(data);
  } catch (e) { next(e); }
});

// FEATURE — bank financing. Eligibility (30% paid, credit score above 40)
// is re-checked server-side inside financingService.requestFinancing even
// though the portal UI already hides the button in the same case — the
// same "hiding is presentation only" rule every gate in this product follows.
router.post('/financing-request/:reservationId', requestLimiter, async (req, res, next) => {
  try {
    await portal.assertOwnsReservation(req.customer, req.params.reservationId);
    const data = await financing.requestFinancing(req.customer, req.params.reservationId, {
      bankName: req.body?.bank_name,
      amountRequested: req.body?.amount_requested,
      notes: req.body?.notes,
    });
    res.status(201).json(data);
  } catch (e) { next(e); }
});

// SECTION 10 — display only (see exchangeRateService.js's own file
// comment). Cached in memory for 6 hours; this route just serves whatever
// that cache currently holds, never fetching on the buyer's own request.
router.get('/exchange-rates', async (req, res, next) => {
  try {
    res.json(await exchangeRates.getRates());
  } catch (e) { next(e); }
});

// SECTION 11 — the buyer's Handover tab logs a defect. The checklist is normally
// one the sales office created; for a completed (non-rental) unit with none,
// handoverService.logSnag opens one with created_by NULL, which can never be
// signed off or certified until staff take it over. There is still no route here
// that creates a checklist directly.
// Per buyer: a snag can carry a base64 photo and, for a unit with no checklist
// yet, opens one — neither should be spammable.
const snagLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.customer?.id || req.ip,
  message: { error: 'Too many snagging reports. Wait a few minutes and try again.' },
});

router.post('/handover/:reservationId/snag', snagLimiter, async (req, res, next) => {
  try {
    await portal.assertOwnsReservation(req.customer, req.params.reservationId);
    const body = req.body || {};
    const data = await handover.logSnag(req.customer, req.params.reservationId, {
      description: body.description,
      photo: body.photo, // { content, contentType } — optional
    });
    res.status(201).json(data);
  } catch (e) { next(e); }
});

// SECTION 13 — the buyer community forum. assertBuyerInProject
// (communityService.js) is the boundary: knowing a project's id is not
// enough, a buyer must actually hold a unit there.
router.get('/community/:projectId', async (req, res, next) => {
  try {
    if (!(await community.assertBuyerInProject(req.customer, req.params.projectId))) {
      return res.status(404).json({ error: 'Project not found' });
    }
    res.json(await community.listPosts(req.customer.organization_id, req.params.projectId));
  } catch (e) { next(e); }
});

router.post('/community/:projectId', communityLimiter, async (req, res, next) => {
  try {
    const data = await community.createPost(req.customer, req.params.projectId, req.body?.content);
    res.status(201).json(data);
  } catch (e) { next(e); }
});

// SECTION 19 — same membership gate as the posts themselves; a buyer can
// only see the leaderboard for a project they are actually part of.
router.get('/community/:projectId/referral-leaderboard', async (req, res, next) => {
  try {
    if (!(await community.assertBuyerInProject(req.customer, req.params.projectId))) {
      return res.status(404).json({ error: 'Project not found' });
    }
    res.json(await referrals.projectReferralLeaderboard(req.customer.organization_id, req.params.projectId));
  } catch (e) { next(e); }
});

router.post('/community/post/:postId/reply', communityLimiter, async (req, res, next) => {
  try {
    const data = await community.createReply(req.customer, req.params.postId, req.body?.content);
    res.status(201).json(data);
  } catch (e) { next(e); }
});

router.delete('/community/post/:postId', communityLimiter, async (req, res, next) => {
  try {
    const result = await community.deleteOwnPost(req.customer, req.params.postId);
    if (result.notFound) return res.status(404).json({ error: 'Post not found' });
    res.json(result);
  } catch (e) { next(e); }
});

// TASK 3 AUDIT FIX (Important #13) — a buyer flagging someone ELSE's post
// for staff review. Files a task and an audit entry; never deletes or hides
// anything itself (moderateDelete/setPinned above remain the only actions
// that do).
router.post('/community/post/:postId/report', communityLimiter, async (req, res, next) => {
  try {
    const data = await community.reportPost(req.customer, req.params.postId, req.body?.reason);
    res.status(201).json(data);
  } catch (e) { next(e); }
});

// ── SECTION 20 — the portal bell ────────────────────────────────────────
router.get('/notifications/:reservationId', async (req, res, next) => {
  try {
    await portal.assertOwnsReservation(req.customer, req.params.reservationId);
    const result = await portalNotifications.listForCustomer(req.customer.organization_id, req.customer.id, {
      limit: Number(req.query.limit) || 20,
    });
    res.json(result);
  } catch (e) { next(e); }
});

router.post('/notifications/:reservationId/:id/read', notificationReadLimiter, async (req, res, next) => {
  try {
    await portal.assertOwnsReservation(req.customer, req.params.reservationId);
    await portalNotifications.markRead(req.customer.organization_id, req.customer.id, req.params.id);
    res.status(204).end();
  } catch (e) { next(e); }
});

// SECTION 18 — the survey page's own submit. No auth beyond the portal
// token every route here already requires; assertOwnsReservation is what
// stops a buyer submitting scores against a reservation that isn't theirs.
router.post('/survey/:reservationId', surveyLimiter, async (req, res, next) => {
  try {
    await portal.assertOwnsReservation(req.customer, req.params.reservationId);
    const result = await satisfactionSurvey.submit(req.customer.organization_id, req.params.reservationId, req.customer.id, {
      overallScore: req.body?.overall_score,
      constructionQualityScore: req.body?.construction_quality_score,
      salesExperienceScore: req.body?.sales_experience_score,
      comments: req.body?.comments,
    });
    if (result.notFound) {
      return res.status(404).json({ error: 'No survey is waiting for this reservation.' });
    }
    res.json(result.survey);
  } catch (e) { next(e); }
});

module.exports = router;
