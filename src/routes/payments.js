const express = require('express');
const rateLimit = require('express-rate-limit');
const { toKobo, toNaira } = require('../utils/money');
const { parseNaira } = require('../utils/amount');
const { supabaseAdmin } = require('../middleware/orgContext');
const { requirePermission, can, isOwnRecordsOnly, salesRepIdsFor, MATCHES_NOTHING } = require('../middleware/rbac');
const { initInstallmentPayment, paymentLinkQuote, recordManualPayment, reallocateOverpayment, voidPayment, staffPaymentLinkFailure, loadReviewFlags, markPaymentReviewed, isMissingColumn, dateCoveredInstallment } = require('../services/paystackService');
const clientErrors = require('../services/clientErrorService');
const { onPaymentRecorded } = require('../services/paymentEvents');
const { generateReceipt } = require('../services/receiptService');
const { getDownloadUrl } = require('../services/documentService');
const { audit } = require('../services/auditService');
const { dateRangeBounds, isBareDate, lagosTodayDate } = require('../utils/lagosTime');
const { UNDATED_PAID_AT } = require('../utils/paidDate');
const approvals = require('../services/approvalService');
const finance = require('../services/financeFigures');
const router = express.Router();

// A receipt render runs Chromium (pdfAdapter.js), on a renderer every workspace
// shares. Keyed by WORKSPACE, not by user: the thing being protected is the shared
// renderer, and a workspace with ten staff is still one workspace (audit C1-M10).
// 60 per 15 minutes is far above a real office re-sending receipts by hand; bulk
// receipts are not done through this route.
const receiptLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `receipt:${req.orgId || req.ip}`,
  message: { error: 'Too many receipts generated for this workspace. Wait a few minutes and try again.' },
});

const PAYMENT_METHODS = ['paystack', 'bank_transfer', 'cash', 'pos'];
const SCHEDULE_STATUSES = ['pending', 'paid', 'overdue', 'waived'];

// The columns GET / returns, named — not `*`. A new column on re_payments is
// then private until somebody decides a caller should see it, instead of public
// the day it is added (which is how `reviewed_by`, a user id, would have reached
// every role that can read payments). Left out on purpose: `organization_id`
// (the caller's own, and nothing reads it), `idempotency_key` (a client's retry
// token, not part of the payment) and `deleted_at` / `deleted_by` (the soft-delete
// stamp — always null on a live row, and a user id when it is not).
//
// Grouped by the migration that added them, because a database that has not
// applied one must still serve the page: the list steps down past a missing
// column (42703) instead of failing, the way loadReviewFlags does.
const PAYMENT_LIST_BASE = [
  'id', 'schedule_id', 'amount', 'paystack_reference', 'method', 'paid_at', 'created_at',
  'overpayment', 'reallocated_from_payment_id', 'voided_at', 'void_reason', 'payer_name',
  'vat_rate', 'vat_amount', 'vat_inclusive',
];
const PAYMENT_LIST_M104 = ['provider_currency', 'review_reason'];
// The date a manual payment was received and, when more than 30 days back, why
// (migrations/126, audit C1-M9). paid_at is that date; created_at is when it was recorded.
const PAYMENT_LIST_M126 = ['received_on', 'received_reason'];
// What Paystack reported after the charge — refunded, disputed and so on
// (migrations/127, audit C3-M2). A flag for a person; the payment is not voided.
const PAYMENT_LIST_M127 = ['provider_status', 'provider_status_at'];
// `reviewed_at` is what draws "Reviewed" instead of "Needs review", so every
// reader gets it. `reviewed_by` is WHO — only a person who may review sees it.
function paymentListColumnSets(canSeeReviewer) {
  const m105 = canSeeReviewer ? ['reviewed_at', 'reviewed_by'] : ['reviewed_at'];
  return [
    [...PAYMENT_LIST_BASE, ...PAYMENT_LIST_M104, ...m105, ...PAYMENT_LIST_M126, ...PAYMENT_LIST_M127],
    [...PAYMENT_LIST_BASE, ...PAYMENT_LIST_M104, ...m105, ...PAYMENT_LIST_M126],
    [...PAYMENT_LIST_BASE, ...PAYMENT_LIST_M104, ...m105],
    [...PAYMENT_LIST_BASE, ...PAYMENT_LIST_M104],
    PAYMENT_LIST_BASE,
  ];
}

// Most recent first. Capped rather than paginated for v1 — a developer with
// 500 buyers reviews this month's money, not three years of it.
router.get('/', requirePermission('payments.read'), async (req, res, next) => {
  try {
    const limit = Math.min(Number(req.query.limit) || 100, 500);

    // !inner on the chain down to re_reservations is what makes the
    // sales_rep_id filter below actually narrow the top-level rows rather
    // than being silently ignored — same requirement routes/dashboard.js's
    // identical filter already depends on.
    // re_units is !inner here (unlike the plain select elsewhere) only because
    // the project_id filter below needs it to actually narrow the top-level
    // rows — same reasoning as the sales_rep_id !inner chain above it.
    const embed = 're_installment_schedule!inner(installment_number, due_date, amount_due, status, re_installment_plans!inner(re_reservations!inner(sales_rep_id, re_customers(full_name), re_units!inner(project_id, unit_number, re_projects(name)))))';
    const buildQuery = (columns) => supabaseAdmin
      .from('re_payments')
      .select(`${columns.join(', ')}, ${embed}`)
      .eq('organization_id', req.orgId)
      .order('paid_at', { ascending: false })
      .limit(limit);
    // Filters below are written once against this holder and applied to
    // whichever column set ends up serving the request.
    const filters = [];

    // A Sales Executive sees payment STATUS for their own buyers only — the
    // permission grant (permissions.js) opens this route to sales_rep, and
    // this is the row-level half of "sees payment status, cannot record
    // payment": re_reservations.sales_rep_id references re_sales_reps(id),
    // not users(id), so the filter is the same two-step lookup used
    // everywhere else a rep's own book is scoped.
    if (isOwnRecordsOnly(req.orgRole)) {
      const repIds = await salesRepIdsFor(req);
      filters.push((q) => q.in(
        're_installment_schedule.re_installment_plans.re_reservations.sales_rep_id',
        repIds.length ? repIds : [MATCHES_NOTHING]
      ));
    }

    if (req.query.project_id) {
      filters.push((q) => q.eq('re_installment_schedule.re_installment_plans.re_reservations.re_units.project_id', req.query.project_id));
    }
    if (req.query.method) filters.push((q) => q.eq('method', req.query.method));
    // paid_at is a timestamptz and a bare "YYYY-MM-DD" is a calendar day, which
    // here means a LAGOS day (utils/lagosTime.dateRangeBounds): "from 1 Dec"
    // starts at 00:00 Lagos and "to 30 Dec" runs to the end of 30 Dec Lagos.
    // Read as midnight UTC it would drop the first hour of `from` and cut `to`
    // off an hour into its own day. A caller that passed a full timestamp is
    // trusted as-is.
    const bounds = dateRangeBounds(req.query.from, req.query.to);
    if (bounds.gte) filters.push((q) => q.gte('paid_at', bounds.gte));
    if (bounds.lt) filters.push((q) => q.lt('paid_at', bounds.lt));
    if (bounds.lte) filters.push((q) => q.lte('paid_at', bounds.lte));

    // Most complete column set first; a missing column (migration 104 / 105 not
    // applied yet) steps down to the next instead of failing the page.
    let data = null;
    let lastError = null;
    for (const columns of paymentListColumnSets(can(req, 'payments.review'))) {
      const result = await filters.reduce((q, apply) => apply(q), buildQuery(columns));
      if (!result.error) { data = result.data; lastError = null; break; }
      lastError = result.error;
      if (!isMissingColumn(result.error)) break;
    }
    if (lastError) throw lastError;
    res.json(data);
  } catch (e) { next(e); }
});

// The installment schedule itself — what a "record a payment" screen is
// actually browsing. Before this existed, the only way to find the schedule id
// you needed was to open a customer and read it out of their nested history,
// which is why recording a payment required Postman.
router.get('/summary', requirePermission('payments.schedule'), async (req, res, next) => {
  try {
    const projectId = req.query.project_id || null;
    const book = await finance.loadBook(req.orgId);
    let repIds = null;
    if (isOwnRecordsOnly(req.orgRole)) {
      const ids = await salesRepIdsFor(req);
      repIds = ids.length ? ids : [MATCHES_NOTHING];
    }
    const scope = { projectId, repIds };
    const money = can(req, 'financial.view');
    const figures = finance.summarize(book, scope);
    // Per reservation, for the buyer list: what is still owed after credit, the credit
    // itself, and credit received but not yet put on an installment.
    const byReservation = {};
    for (const row of book.rows) {
      if (row.cancelled || (projectId && row.project_id !== projectId)) continue;
      if (repIds && !repIds.includes(row.sales_rep_id)) continue;
      byReservation[row.reservation_id] = {
        outstanding: money ? row.outstanding / 100 : null,
        overdue: money ? row.overdue / 100 : null,
        credit: money ? row.credit / 100 : null,
        unallocated_credit: money ? row.unallocated_credit / 100 : null,
      };
    }
    res.json({ figures: money ? figures : finance.redactSummary(figures), by_reservation: byReservation });
  } catch (e) { next(e); }
});

router.get('/schedule', requirePermission('payments.schedule'), async (req, res, next) => {
  try {
    let query = supabaseAdmin
      .from('re_installment_schedule')
      .select(`
        id, installment_number, due_date, amount_due, status, paid_at, plan_id,
        re_installment_plans!inner(
          id, status, reservation_id, total_amount, number_of_installments,
          re_reservations!inner(
            id, status, escalation_stage,
            re_customers(id, full_name, phone, email),
            re_units!inner(project_id, unit_number, re_projects(id, name))
          )
        )`)
      .eq('organization_id', req.orgId)
      // A restructured reservation's OLD plan is 'superseded', not deleted —
      // its rows (some paid, some waived by the restructure) still exist and
      // would otherwise sit right alongside the new plan's rows under the
      // same reservation. Every caller of this route reasons about "what is
      // currently owed", which is exactly what the superseded plan's rows
      // are not, so they are excluded here rather than by every caller
      // separately.
      .eq('re_installment_plans.status', 'active')
      .order('due_date', { ascending: true });
    // `limit=all` is every row (the client pages it); a number is a page of that size.
    if (req.query.limit !== 'all') query = query.limit(Math.min(Number(req.query.limit) || 200, 1000));
    // A cancelled sale owes nothing. Asking for one reservation or buyer by id still shows
    // its history.
    if (!req.query.reservation_id && !req.query.customer_id) {
      query = query.neq('re_installment_plans.re_reservations.status', 'cancelled');
    }

    if (req.query.status) {
      if (!SCHEDULE_STATUSES.includes(req.query.status)) {
        return res.status(400).json({ error: `status must be one of: ${SCHEDULE_STATUSES.join(', ')}` });
      }
      query = query.eq('status', req.query.status);
    }
    if (req.query.reservation_id) {
      query = query.eq('re_installment_plans.reservation_id', req.query.reservation_id);
    }
    if (req.query.customer_id) {
      query = query.eq('re_installment_plans.re_reservations.customer_id', req.query.customer_id);
    }
    if (req.query.due_before) query = query.lte('due_date', req.query.due_before);
    if (req.query.project_id) {
      query = query.eq('re_installment_plans.re_reservations.re_units.project_id', req.query.project_id);
    }

    // A Sales Executive browses their own buyers' schedule only — same
    // two-step re_sales_reps lookup as every other own-book filter, applied
    // here because this is the "record a payment" / "check status" screen a
    // rep is now allowed to open read-only (permissions.js: payments.schedule).
    if (isOwnRecordsOnly(req.orgRole)) {
      const repIds = await salesRepIdsFor(req);
      query = query.in(
        're_installment_plans.re_reservations.sales_rep_id',
        repIds.length ? repIds : [MATCHES_NOTHING]
      );
    }

    const { data, error } = await query;
    if (error) throw error;

    // How much of each installment is already covered. Partial payment is
    // normal here — a buyer sends ₦400k of a ₦500k due — and a screen that
    // cannot show it invites someone to record the ₦100k balance as a full one.
    const ids = (data || []).map((row) => row.id);
    const paidBySchedule = new Map();
    if (ids.length) {
      // Chunked rather than one .in() call carrying up to this route's own
      // 1000-row limit — a single request with that many ids risks a
      // gateway or URL-length failure, which would silently make the error
      // below the ONLY thing standing between a failed lookup and every
      // installment rendering as fully outstanding (amount_paid: 0).
      const CHUNK_SIZE = 100;
      for (let i = 0; i < ids.length; i += CHUNK_SIZE) {
        const chunk = ids.slice(i, i + CHUNK_SIZE);
        const { data: payments, error: paymentsErr } = await supabaseAdmin
          .from('re_payments')
          .select('schedule_id, amount')
          .eq('organization_id', req.orgId)
          .in('schedule_id', chunk)
          .is('voided_at', null);
        // A silently swallowed error here used to mean every installment
        // rendered as fully outstanding (amount_paid: 0) — exactly the
        // condition that invites double-billing a buyer who already paid.
        if (paymentsErr) throw paymentsErr;
        // Summed in kobo (integers), not naira floats. A float difference
        // such as 2083333.33 - 1000000.1 = 1083333.2300000002 is pre-filled
        // into the Record payment form, fails the amount field's
        // step="0.01" check, and the browser then refuses to submit without
        // the handler ever running (F-011).
        for (const payment of payments || []) {
          paidBySchedule.set(
            payment.schedule_id,
            (paidBySchedule.get(payment.schedule_id) || 0) + toKobo(payment.amount || 0)
          );
        }
      }
    }

    // "Needs review" badges for the installments in this response — read
    // separately because the column may not exist yet (loadReviewFlags steps
    // down and never throws), so the schedule can never fail on a flag.
    const flagsBySchedule = await loadReviewFlags(req.orgId, ids);

    res.json((data || []).map((row) => {
      const paidKobo = paidBySchedule.get(row.id) || 0;
      const dueKobo = toKobo(row.amount_due || 0);
      return {
        ...row,
        amount_paid: toNaira(paidKobo),
        amount_outstanding: toNaira(Math.max(0, dueKobo - paidKobo)),
        flagged_payments: flagsBySchedule.get(row.id) || [],
      };
    }));
  } catch (e) { next(e); }
});

// What the confirm step shows before a link is made: the amount the link will be
// for, or why one cannot be made (keys not set up), with nothing created yet.
router.get('/:scheduleId/link-preview', requirePermission('payments.init'), async (req, res, next) => {
  try {
    const { outstandingKobo } = await paymentLinkQuote(req.orgId, req.params.scheduleId);
    res.json({ amount: toNaira(outstandingKobo) });
  } catch (err) {
    const failure = staffPaymentLinkFailure(err);
    if (!failure) return next(err);
    res.status(failure.status).json({ success: false, code: failure.code, error: failure.message });
  }
});

// Paystack link for one installment, charging whatever is still outstanding.
router.post('/:scheduleId/init', requirePermission('payments.init'), async (req, res, next) => {
  try {
    const { customer_email, expected_amount } = req.body || {};
    if (!customer_email) return res.status(400).json({ error: 'customer_email is required' });

    // Same as routes/portal.js's own init call — without it, Paystack sends
    // the buyer to its own generic success page instead of back to their
    // portal, which is how a buyer talks themselves into paying twice on a
    // schedule row that still visually reads as unpaid.
    const env = require('../config/env');
    const callbackUrl = env.appUrl
      ? `${env.appUrl}/portal.html?paid=${encodeURIComponent(req.params.scheduleId)}`
      : null;

    let result;
    try {
      result = await initInstallmentPayment(req.orgId, req.params.scheduleId, customer_email,
        { callbackUrl, expectedAmount: Number.isFinite(Number(expected_amount)) ? Number(expected_amount) : null });
    } catch (err) {
      const failure = staffPaymentLinkFailure(err);
      if (!failure) throw err;
      console.warn('[payments] payment link failed:', err.message);
      clientErrors.reportServerError({ req, err, statusCode: failure.status }).catch(() => {});
      return res.status(failure.status).json({ success: false, code: failure.code, error: failure.message });
    }

    audit(req, {
      action: 'payment.initiated',
      entityType: 're_installment_schedule',
      entityId: req.params.scheduleId,
      summary: `Payment link generated for ₦${Number(result.amount).toLocaleString('en-NG')}`,
      metadata: { reference: result.reference, amount: result.amount, email: customer_email },
    });

    res.json(result);
  } catch (e) { next(e); }
});

// Offline payment: bank transfer, cash or POS. Bank transfer is how most
// Nigerian off-plan installments actually arrive, so this is not a fallback
// path — it is the common one.
router.post('/:scheduleId/record', requirePermission('payments.record'), async (req, res, next) => {
  try {
    // received_on: the Lagos date the money arrived (C1-M9) — today if absent;
    // never in the future; more than 30 days back needs payments.backdate and
    // received_reason. Checked in recordManualPayment and again in the database.
    const { amount, method, reference, payer_name, received_on, received_reason } = req.body || {};
    // ONE amount rule (utils/amount.js, cleanup item 1): a plain decimal — digits, one dot, two
    // decimals, no exponent/sign/space — between 0.01 and the ceiling. Judged before anything is
    // read, so "5e26" is a 400 here and can never reach the database function's bigint cast.
    // (Throws AmountError → errorHandler answers 400 with code INVALID_AMOUNT.)
    const numericAmount = parseNaira(amount, { field: 'amount' });
    if (method && !PAYMENT_METHODS.includes(method)) {
      return res.status(400).json({ error: `method must be one of: ${PAYMENT_METHODS.join(', ')}` });
    }

    // The UI hides a waived row and a superseded plan's own rows (both are a
    // normal, common state after restructureService.restructure runs), but
    // nothing at the API stopped a payment being recorded against either —
    // the schedule_id is still a valid row in this org either way.
    const { data: target, error: targetErr } = await supabaseAdmin
      .from('re_installment_schedule')
      .select('id, status, plan_id, re_installment_plans(status)')
      .eq('id', req.params.scheduleId)
      .eq('organization_id', req.orgId)
      .maybeSingle();
    if (targetErr) throw targetErr;
    if (!target) return res.status(404).json({ error: 'Installment not found' });
    if (target.status === 'waived') {
      return res.status(409).json({
        error: 'This installment was waived when the plan was restructured — payment cannot be recorded against it.',
      });
    }
    if (target.re_installment_plans && target.re_installment_plans.status !== 'active') {
      return res.status(409).json({
        error: 'This installment belongs to a plan that is no longer active — payment cannot be recorded against it.',
      });
    }

    // Upper limit: never more than the buyer still owes on this reservation.
    // re_payments.amount is an unbounded numeric, so nothing else stops a
    // mistyped ₦5,000,000,000 (or the 5e+27 seen in BROWSER-TEST-1). The
    // check itself runs inside recordManualPayment, in the same transaction
    // as the insert and under a per-reservation advisory lock
    // (migrations/094) — checked here, two concurrent requests both passed.
    // AUDIT FIX (FE4) — set by the frontend (offline-queue.js's buildEntry,
    // and every direct submitter of this form) at the moment the buyer's
    // payment form is submitted, and replayed verbatim on any retry —
    // recordManualPayment rejects a second insert carrying the same key.
    const idempotencyKey = String(req.headers['x-idempotency-key'] || '').trim().slice(0, 100) || null;

    let payment;
    try {
      payment = await recordManualPayment(req.orgId, req.params.scheduleId, {
        amount: numericAmount, method, reference, payerName: payer_name, idempotencyKey,
        receivedOn: received_on, receivedReason: received_reason,
        mayBackdate: can(req, 'payments.backdate'),
      });
    } catch (err) {
      if (err.code === 'BALANCE_EXCEEDED') return res.status(400).json({ error: err.message });
      throw err;
    }

    // Receipt, commission, buyer notification, promise resolution and the
    // audit entry — the same work a Paystack payment triggers, because which
    // door the money came through is not the buyer's concern. Awaited so the
    // response can tell the operator whether the buyer was actually emailed
    // rather than leaving them to guess.
    const effects = await onPaymentRecorded({
      orgId: req.orgId,
      paymentId: payment.id,
      source: 'manual',
      actor: req.user,
      overpayment: payment.overpayment,
    });

    res.status(201).json({ ...payment, effects });
  } catch (e) { next(e); }
});

// Moves an existing overpayment onto a different installment, without
// treating the credit as a second real-world transfer — see
// paystackService.reallocateOverpayment for why this is not just another
// call to /record.
router.post('/:paymentId/reallocate', requirePermission('payments.reallocate'), async (req, res, next) => {
  try {
    const { to_schedule_id } = req.body || {};
    if (!to_schedule_id) return res.status(400).json({ error: 'to_schedule_id is required' });

    // reallocateOverpayment only checks that both the source payment and the
    // target schedule row belong to THIS ORG — nothing stops the credit from
    // one buyer's overpaid installment being moved onto a completely
    // different buyer's schedule row (a mistyped or copy-pasted id). Checked
    // here, before any money moves, against the SAME chain the rest of the
    // product reasons about ownership through: schedule → plan → reservation.
    const [{ data: sourceChain, error: sourceErr }, { data: targetChain, error: targetErr }] = await Promise.all([
      supabaseAdmin
        .from('re_payments')
        .select('id, re_installment_schedule(re_installment_plans(reservation_id, re_reservations(customer_id)))')
        .eq('id', req.params.paymentId)
        .eq('organization_id', req.orgId)
        .maybeSingle(),
      supabaseAdmin
        .from('re_installment_schedule')
        .select('id, re_installment_plans(reservation_id, re_reservations(customer_id))')
        .eq('id', to_schedule_id)
        .eq('organization_id', req.orgId)
        .maybeSingle(),
    ]);
    if (sourceErr) throw sourceErr;
    if (targetErr) throw targetErr;
    if (!sourceChain) return res.status(404).json({ error: 'Payment not found' });
    if (!targetChain) return res.status(404).json({ error: 'Installment not found' });

    const sourceCustomerId = sourceChain.re_installment_schedule?.re_installment_plans?.re_reservations?.customer_id;
    const targetCustomerId = targetChain.re_installment_plans?.re_reservations?.customer_id;
    if (!sourceCustomerId || !targetCustomerId || sourceCustomerId !== targetCustomerId) {
      return res.status(409).json({
        error: 'This credit and the target installment belong to different buyers — reallocation refused.',
      });
    }

    const payment = await reallocateOverpayment(req.orgId, req.params.paymentId, to_schedule_id);

    // The same post-payment work as any other payment, except that no money
    // arrived: onPaymentRecorded sends the buyer nothing and makes no receipt for
    // a moved-credit row. Commission still applies — the payment the credit came
    // from earned none on it, so applying it now earns it (audit C1-M7).
    const effects = await onPaymentRecorded({
      orgId: req.orgId,
      paymentId: payment.id,
      source: 'manual',
      actor: req.user,
      overpayment: payment.overpayment,
    });

    res.status(201).json({ ...payment, effects });
  } catch (e) { next(e); }
});

// A flagged payment (re_payments.review_reason — e.g. a Paystack charge in a
// currency other than NGN) has been looked at. Owner or sales director. The
// flag and the payment are untouched; reviewed_at / reviewed_by are added
// beside them (migrations/105), and the audit entry names the payment and the
// reviewer — never the buyer.
router.post('/:paymentId/review', requirePermission('payments.review'), async (req, res, next) => {
  try {
    const payment = await markPaymentReviewed(req.orgId, req.params.paymentId, req.userId);

    audit(req, {
      action: 'payment.reviewed',
      entityType: 're_payments',
      entityId: payment.id,
      summary: `Flagged payment ${String(payment.id).slice(0, 8)} (₦${Number(payment.amount).toLocaleString('en-NG')}) marked reviewed by ${req.user?.email || 'a team member'}`,
      metadata: { review_reason: payment.review_reason, reviewed_by: req.userId || null, schedule_id: payment.schedule_id },
    });

    res.json({ id: payment.id, reviewed_at: payment.reviewed_at, reviewed_by: payment.reviewed_by });
  } catch (e) { next(e); }
});

// Correcting a payment entered with the wrong amount — not a delete, and not
// an edit of the original row (see paystackService.voidPayment for why): the
// mistake stays visible, it just stops counting. Owner/Sales Director-gated
// for the same reason voiding stays at that tier and not collections': this
// is a direct, unilateral change to what a buyer is recorded as owing.
router.post('/:paymentId/void', requirePermission('payments.void'), async (req, res, next) => {
  try {
    const reason = String(req.body?.reason || '').trim();
    if (!reason) return res.status(400).json({ error: 'A reason is required.' });

    // AUDIT FIX (F1) — captured BEFORE voidPayment() runs. voidPayment
    // (via paystackService.voidDownstreamEffects) already voids this
    // payment's commission internally; re-running that same UPDATE here
    // afterward matched zero rows (already 'void'), so `commission` was
    // always null and reversalData.commission_id below was always null too
    // — Undo could never restore the rep's commission. This is a SELECT,
    // not an UPDATE: voiding it is voidPayment's job, not this route's.
    const { data: commission, error: commissionLookupErr } = await supabaseAdmin
      .from('re_commissions')
      .select('id, amount')
      .eq('payment_id', req.params.paymentId)
      .eq('organization_id', req.orgId)
      .neq('status', 'void')
      .maybeSingle();
    if (commissionLookupErr) throw commissionLookupErr;

    const payment = await voidPayment(req.orgId, req.params.paymentId, reason);

    // Verify voidPayment's internal commission void actually took, rather
    // than repeating the write ourselves (that duplicate write is what
    // broke reversalData in the first place — see the comment above).
    let commissionVoidFailed = false;
    if (commission) {
      const { data: stillLive } = await supabaseAdmin
        .from('re_commissions')
        .select('id')
        .eq('id', commission.id)
        .neq('status', 'void')
        .maybeSingle();
      if (stillLive) {
        console.error('[payments] commission still live after voidPayment for payment', payment.id, ':', commission.id);
        commissionVoidFailed = true;
      }
    }

    // A receipt already handed out for this payment must stop being served —
    // a real receipt number and amount for money now explicitly recorded as
    // never having arrived. re_documents.status has no 'voided'/'superseded'
    // value in its check constraint (pending|generated|sent|signed), and
    // adding one is a migration, out of scope for this fix — so this reuses
    // 'pending' (the same value a not-yet-generated document carries) and
    // clears storage_path: portalService.js only shows a buyer documents
    // where status='generated', and documentService.getDownloadUrl gates a
    // download on storage_path being set, so both are covered without a
    // schema change.
    const { data: staleReceipt, error: receiptErr } = await supabaseAdmin
      .from('re_documents')
      .update({ status: 'pending', storage_path: null, generated_at: null })
      .eq('organization_id', req.orgId)
      .eq('payment_id', payment.id)
      .eq('doc_type', 'receipt')
      .eq('status', 'generated')
      .select('id')
      .maybeSingle();
    if (receiptErr) {
      console.error('[payments] failed to supersede the receipt for voided payment', payment.id, ':', receiptErr.message);
    }

    audit(req, {
      action: 'payment.voided',
      entityType: 're_payments',
      entityId: payment.id,
      summary: `₦${Number(payment.amount).toLocaleString('en-NG')} payment voided — ${reason}`
        + (commission ? `; commission of ₦${Number(commission.amount).toLocaleString('en-NG')} voided with it` : '')
        + (commissionVoidFailed ? '; WARNING: commission void FAILED — still live, needs manual review' : '')
        + (staleReceipt ? '; its receipt was superseded' : ''),
      metadata: {
        reason, amount: payment.amount, schedule_id: payment.schedule_id,
        commission_voided: commission?.id || null,
        commission_void_failed: commissionVoidFailed,
        receipt_superseded: staleReceipt?.id || null,
      },
      // FEATURE — system log with undo. Undo restores the payment
      // (voided_at/void_reason cleared, schedule recomputed) and, if a
      // commission was voided alongside it, restores that to 'accrued' —
      // not necessarily whatever finer-grained status (approved/paid) it
      // held before, since reconstructing that exactly is a bigger
      // undertaking than recovering from an accidental void warrants. See
      // undoService.js's own header on this trade-off.
      reversible: true,
      reversalData: { schedule_id: payment.schedule_id, commission_id: commission?.id || null },
    });

    res.json({
      ...payment,
      commission_voided: Boolean(commission),
      commission_void_failed: commissionVoidFailed,
      receipt_superseded: Boolean(staleReceipt),
    });
  } catch (e) { next(e); }
});

// Writing off an installment the developer has decided not to collect — a
// goodwill gesture, a dispute settled another way, a bad debt finally
// accepted. Requires a reason: unlike a payment, there is no receipt behind
// this to explain later why the money stopped being owed. Owner only — even
// a Sales Director cannot write off debt.
// ── Payments imported without a date ───────────────────────────────────────
// A history import that gave no date is stored as "date unknown" (utils/paidDate.js):
// counted in all-time totals, left out of every period figure. These list them and let
// an owner or director supply the real date, once.
router.get('/undated', requirePermission('payments.backdate'), async (req, res, next) => {
  try {
    const { data, error } = await supabaseAdmin
      .from('re_payments')
      .select(`
        id, amount, method, paid_at,
        re_installment_schedule(installment_number, re_installment_plans(re_reservations(
          re_customers(full_name), re_units(unit_number, project_id, re_projects(name)))))`)
      .eq('organization_id', req.orgId)
      .eq('paid_at', UNDATED_PAID_AT)
      .is('voided_at', null)
      .order('id');
    if (error) throw error;
    res.json((data || []).map((p) => {
      const row = p.re_installment_schedule;
      const reservation = row?.re_installment_plans?.re_reservations;
      return {
        id: p.id,
        amount: Number(p.amount),
        installment_number: row?.installment_number ?? null,
        buyer: reservation?.re_customers?.full_name || null,
        unit_number: reservation?.re_units?.unit_number || null,
        project: reservation?.re_units?.re_projects?.name || null,
      };
    }));
  } catch (e) { next(e); }
});

router.post('/undated/dates', requirePermission('payments.backdate'), async (req, res, next) => {
  try {
    const { ids, paid_on: paidOn } = req.body || {};
    if (!Array.isArray(ids) || !ids.length || ids.length > 500 || !ids.every((id) => typeof id === 'string' && id)) {
      return res.status(400).json({ error: 'ids must be a list of 1 to 500 payment ids.' });
    }
    if (!isBareDate(paidOn) || paidOn < '1990-01-01' || paidOn > lagosTodayDate()) {
      return res.status(400).json({ error: 'paid_on must be a real date (YYYY-MM-DD) that is not in the future.' });
    }
    // Noon UTC is the same calendar day in Lagos. The `paid_at = marker` filter is what
    // makes this one-way: a payment that has a date is never changed.
    const { data: dated, error } = await supabaseAdmin
      .from('re_payments')
      .update({ paid_at: `${paidOn}T12:00:00.000Z` })
      .eq('organization_id', req.orgId)
      .in('id', ids)
      .eq('paid_at', UNDATED_PAID_AT)
      .is('voided_at', null)
      .select('id, schedule_id, amount');
    if (error) throw error;

    for (const scheduleId of [...new Set((dated || []).map((p) => p.schedule_id))]) {
      await dateCoveredInstallment(req.orgId, scheduleId);
    }
    if (dated?.length) {
      audit(req, {
        action: 'payment.dated',
        entityType: 're_payments',
        entityId: dated[0].id,
        summary: `Added the payment date ${paidOn} to ${dated.length} imported payment(s)`,
        metadata: { count: dated.length, paid_on: paidOn },
      });
    }
    res.json({ updated: dated?.length || 0, skipped: ids.length - (dated?.length || 0) });
  } catch (e) { next(e); }
});

router.patch('/:scheduleId/waive', requirePermission('payments.waive'), async (req, res, next) => {
  try {
    const reason = String(req.body?.reason || '').trim();
    if (!reason) return res.status(400).json({ error: 'A reason is required.' });

    const { data: schedule, error: findErr } = await supabaseAdmin
      .from('re_installment_schedule')
      .select('id, status, amount_due, installment_number')
      .eq('id', req.params.scheduleId)
      .eq('organization_id', req.orgId)
      .maybeSingle();
    if (findErr) throw findErr;
    if (!schedule) return res.status(404).json({ error: 'Installment not found' });
    if (schedule.status === 'paid') {
      return res.status(409).json({ error: 'This installment is already paid — nothing to waive.' });
    }

    const { data, error } = await supabaseAdmin
      .from('re_installment_schedule')
      .update({ status: 'waived' })
      .eq('id', req.params.scheduleId)
      .eq('organization_id', req.orgId)
      .select()
      .single();
    if (error) throw error;

    audit(req, {
      action: 'installment.waived',
      entityType: 're_installment_schedule',
      entityId: req.params.scheduleId,
      summary: `Installment ${schedule.installment_number} (₦${Number(schedule.amount_due).toLocaleString('en-NG')}) waived — ${reason}`,
      metadata: { reason, amount_due: schedule.amount_due, was_status: schedule.status },
      // FEATURE — system log with undo. AUDIT FIX (F13) — re-waiving an
      // already-waived installment (two owners, a retry) is a no-op write,
      // not a new reversal-worthy event; without this guard it produced a
      // second reversible entry for one underlying state, and undoing that
      // second entry would match zero rows but still get marked "reversed"
      // — a misleading double "Undone" trail for debt that was only ever
      // waived once.
      reversible: schedule.status !== 'waived',
      reversalData: { previous_status: schedule.status },
    });

    res.json(data);
  } catch (e) { next(e); }
});

// SECTION 4 — bulk-waive the NEXT overdue installment for every buyer in a
// selection. Same underlying write as PATCH /:scheduleId/waive above (one
// row, owner only) run once per buyer — this route's own job is choosing
// WHICH row that is, and previewing the total before anything is written.
// dry_run mirrors imports.js's own preview-then-commit shape ("show me what
// this will do before I commit to it").
router.post('/bulk-waive-next-overdue', requirePermission('payments.waive'), async (req, res, next) => {
  try {
    const customerIds = Array.isArray(req.body?.customer_ids) ? req.body.customer_ids : [];
    const reason = String(req.body?.reason || '').trim();
    const dryRun = req.body?.dry_run !== false;
    if (!customerIds.length) return res.status(400).json({ error: 'customer_ids is required.' });
    if (!dryRun && !reason) return res.status(400).json({ error: 'A reason is required.' });

    const { data: reservations, error } = await supabaseAdmin
      .from('re_reservations')
      .select(`
        customer_id,
        re_customers(full_name),
        re_installment_plans(
          status,
          re_installment_schedule(id, due_date, amount_due, status)
        )`)
      .eq('organization_id', req.orgId)
      .in('customer_id', customerIds)
      .neq('status', 'cancelled');
    if (error) throw error;

    // One target per buyer: the earliest-due overdue row across every live
    // reservation they hold, on their currently ACTIVE plan only — a
    // superseded plan's own rows are already 'waived' by the restructure
    // that superseded it (CLAUDE.md's "Renegotiating a plan"), so this can
    // never pick a row that isn't real, live debt.
    const targets = new Map(); // customer_id -> { scheduleId, amount, buyerName, dueDate }
    for (const reservation of reservations || []) {
      const plans = Array.isArray(reservation.re_installment_plans)
        ? reservation.re_installment_plans
        : [reservation.re_installment_plans].filter(Boolean);
      const activePlan = plans.find((p) => p.status === 'active');
      for (const row of activePlan?.re_installment_schedule || []) {
        if (row.status !== 'overdue') continue;
        const existing = targets.get(reservation.customer_id);
        if (!existing || row.due_date < existing.dueDate) {
          targets.set(reservation.customer_id, {
            scheduleId: row.id,
            amount: Number(row.amount_due || 0),
            buyerName: reservation.re_customers?.full_name || 'Unknown buyer',
            dueDate: row.due_date,
          });
        }
      }
    }

    const rows = [...targets.entries()].map(([customerId, t]) => ({ customer_id: customerId, ...t }));
    const totalAmount = rows.reduce((sum, r) => sum + r.amount, 0);
    const skippedCount = customerIds.length - rows.length;

    if (dryRun) {
      return res.json({
        rows: rows.map((r) => ({ customer_id: r.customer_id, buyer_name: r.buyerName, amount: r.amount, due_date: r.dueDate })),
        total_amount: totalAmount,
        skipped_count: skippedCount,
      });
    }

    // AUDIT FIX (P8) — one UPDATE ... WHERE id IN (...) rather than N
    // sequential single-row UPDATEs, one per buyer in the selection. The
    // extra .eq('status', 'overdue') guard (redundant with the SELECT above
    // filtering to 'overdue' already, absent from the old per-row loop too)
    // means .select('id') hands back exactly which rows this statement
    // actually touched, so a row that raced to some other status between
    // the SELECT and this UPDATE is not logged as waived when it was not.
    const scheduleIds = rows.map((r) => r.scheduleId);
    const { data: waivedRows, error: waiveErr } = await supabaseAdmin
      .from('re_installment_schedule')
      .update({ status: 'waived' })
      .in('id', scheduleIds)
      .eq('organization_id', req.orgId)
      .eq('status', 'overdue')
      .select('id');
    if (waiveErr) throw waiveErr;

    const waivedIds = new Set((waivedRows || []).map((w) => w.id));
    const waived = rows.filter((r) => waivedIds.has(r.scheduleId));

    for (const r of waived) {
      audit(req, {
        action: 'installment.waived',
        entityType: 're_installment_schedule',
        entityId: r.scheduleId,
        summary: `Installment (₦${r.amount.toLocaleString('en-NG')}) waived for ${r.buyerName} — bulk: ${reason}`,
        metadata: { reason, amount_due: r.amount, bulk: true },
        // FEATURE — system log with undo. Every row reaching this point was
        // filtered to status === 'overdue' above (line ~501) — that is the
        // one and only previous_status a bulk waive here can ever restore.
        reversible: true,
        reversalData: { previous_status: 'overdue' },
      });

      // PROMPT 8 — Unified Approval/Workflow Engine. One row per waived
      // installment, same granularity as the audit() call just above — a
      // bulk waive has no separate request/decide step (routes/payments.js's
      // own header comment above this route), so this is written already
      // resolved. Fire-and-forget like audit() itself: recordResolved never
      // throws.
      approvals.recordResolved(req.orgId, {
        requestType: 'bulk_waive', entityType: 're_installment_schedule', entityId: r.scheduleId, actorUserId: req.userId,
      });
    }

    res.json({
      waived_count: waived.length,
      total_amount: waived.reduce((sum, r) => sum + r.amount, 0),
      skipped_count: skippedCount + (rows.length - waived.length),
    });
  } catch (e) { next(e); }
});

// Re-render a receipt. Idempotent — it writes back to the same document row,
// each render at its own versioned storage path — so this doubles as "the
// buyer lost it, send it again" without producing a second receipt for one
// payment, and without the earlier render's exact bytes being lost.
router.post('/:id/receipt', receiptLimiter, requirePermission('payments.receipt'), async (req, res, next) => {
  try {
    const result = await generateReceipt(req.orgId, req.params.id);
    if (result.notFound) return res.status(404).json({ error: 'Payment not found' });
    if (result.movedCredit) {
      return res.status(409).json({
        error: 'This is credit moved from an earlier payment, not money received. The receipt is on the original payment.',
      });
    }

    audit(req, {
      action: result.was_regeneration ? 'receipt.regenerated' : 'receipt.generated',
      entityType: 're_payments',
      entityId: req.params.id,
      summary: `Receipt ${result.receipt_number} ${result.was_regeneration ? 'regenerated' : 'generated'}`,
      metadata: {
        document_id: result.document.id,
        previous_storage_path: result.previous_storage_path || undefined,
      },
    });

    res.json({
      document: result.document,
      download_url: result.download_url,
      file_name: result.file_name,
      receipt_number: result.receipt_number,
    });
  } catch (e) { next(e); }
});

router.get('/:id/receipt', requirePermission('payments.receipt'), async (req, res, next) => {
  try {
    const { data: doc } = await supabaseAdmin
      .from('re_documents')
      .select('id, status')
      .eq('organization_id', req.orgId)
      .eq('payment_id', req.params.id)
      .eq('doc_type', 'receipt')
      .maybeSingle();

    if (!doc) return res.status(404).json({ error: 'No receipt has been generated for this payment yet.' });

    const result = await getDownloadUrl(req.orgId, doc.id);
    if (result.notGenerated) return res.status(409).json({ error: 'That receipt is still being generated.' });
    res.json({ ...result, document_id: doc.id });
  } catch (e) { next(e); }
});

module.exports = router;
