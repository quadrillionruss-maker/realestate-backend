const express = require('express');
const rateLimit = require('express-rate-limit');
const { isUpstreamUnavailable } = require('../middleware/errorHandler');
const { supabaseAdmin } = require('../middleware/orgContext');
const { can, requirePermission, isOwnRecordsOnly, salesRepIdsFor, MATCHES_NOTHING } = require('../middleware/rbac');
const { createPlanWithSchedule } = require('../services/installmentService');
const { lagosToday } = require('../services/overdueService');
const { assess, preview, restructure } = require('../services/restructureService');
const { assessTenancy, renewTenancy } = require('../services/rentalService');
const { audit } = require('../services/auditService');
const planRecommendations = require('../services/planRecommendationService');
const handover = require('../services/handoverService');
const defaultRisk = require('../services/defaultRiskService');
const jointSale = require('../services/jointSaleService');
const projectTimeline = require('../services/projectTimelineService');
const statements = require('../services/statementService');
const clientErrors = require('../services/clientErrorService');
const { contentDisposition } = require('../utils/pdfFileName');
const inquiryService = require('../services/inquiryService');
const outrightSale = require('../services/outrightSaleService');
const { isOutright } = require('../services/saleKind');
const closures = require('../services/reservationClosureService');
const { parseNaira, AmountError } = require('../utils/amount');
const router = express.Router();

// A statement is a headless-Chromium render — same reasoning, and same budget
// shape, as documents.js's generateLimiter.
const statementLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.userId || req.ip,
  message: { error: 'Too many statement downloads. Wait a few minutes and try again.' },
});

// Documentation has reservations.read (permissions.js) — "which unit, which
// installment, its status and date, no naira figure" — but this list route
// never applied financial.view's strip, unlike the identical rule
// routes/customers.js already enforces on the single-buyer view. Mutates in
// place; matches customers.js's stripFinancials exactly, just applied per
// row of a list instead of once per buyer.
function stripFinancials(reservation) {
  if (reservation.re_units) reservation.re_units.list_price = null;
  // A percentage-based leak of the same class list_price/total_amount are —
  // migrations/020 added this column to re_reservations, and select('*')
  // returns it to documentation same as everything else unless stripped here.
  reservation.commission_rate = null;
  const plans = Array.isArray(reservation.re_installment_plans)
    ? reservation.re_installment_plans
    : [reservation.re_installment_plans].filter(Boolean);
  for (const plan of plans) plan.total_amount = null;
}

const RESERVATION_STATUSES = ['reserved', 'confirmed', 'cancelled', 'completed'];

// Off-plan and outright are the product's original two, and stay the default
// so every existing integration and every existing reservation is unaffected.
// Rental is additive: a third kind of reservation, not a replacement for the
// other two.
const PROPERTY_TYPES = ['off_plan', 'outright', 'rental'];

router.get('/', requirePermission('reservations.read'), async (req, res, next) => {
  try {
    // Unbounded until now — every reservation ever made, on every load of
    // this screen, for a developer years into selling several projects.
    const limit = Math.min(Number(req.query.limit) || 500, 2000);

    let query = supabaseAdmin
      .from('re_reservations')
      // id was missing from this embed — frontend/screens.js's reservations
      // table builds its buyer link from customer.id (data-open-buyer), so
      // every row here rendered a link to openCustomer('') that 400'd every
      // one of the buyer drawer's fetches. re_customers.id is never null (a
      // uuid primary key); this was a query-projection gap, not orphaned
      // data — confirmed against production, see CLAUDE.md's "Known gap" note.
      // re_units is !inner (unlike the plain select it started as) only
      // because the project_id filter below needs it to actually narrow the
      // top-level rows, not just the embedded object — same requirement as
      // the sales_rep_id !inner filter further down.
      .select('*, re_customers(id, full_name, phone), re_units!inner(unit_number, list_price, project_id, re_projects(name)), re_installment_plans(id, total_amount, number_of_installments), re_joint_sales(id)')
      .eq('organization_id', req.orgId)
      .order('created_at', { ascending: false })
      .limit(limit);

    if (req.query.status) query = query.eq('status', req.query.status);
    if (req.query.property_type) query = query.eq('property_type', req.query.property_type);
    if (req.query.project_id) query = query.eq('re_units.project_id', req.query.project_id);

    // A Sales Executive sees only their own book — everyone else who can
    // open this screen at all (owner, sales director, documentation) sees
    // every reservation.
    if (isOwnRecordsOnly(req.orgRole)) {
      const repIds = await salesRepIdsFor(req);
      query = query.in('sales_rep_id', repIds.length ? repIds : [MATCHES_NOTHING]);
    }

    const { data, error } = await query;
    if (error) throw error;

    // An outright sale carries ONE status — Awaiting payment / Part paid / Paid / Past pay-by date —
    // the same words the buyer drawer, dashboard and reports use (outrightSaleService.statusesFor).
    // A failure costs the labels, never the list.
    try {
      await outrightSale.attachStatuses(req.orgId, data || []);
    } catch (err) {
      console.warn('[reservations] could not attach outright statuses:', err.message);
    }

    if (!can(req, 'financial.view')) {
      for (const reservation of data || []) {
        stripFinancials(reservation);
        if (reservation.outright_status) {
          reservation.outright_status = { ...reservation.outright_status, amount_due: null, amount_paid: null, balance: null };
        }
      }
    }

    res.json(data);
  } catch (e) { next(e); }
});

// Create reservation (+ optional installment plan) in one call.
// Body: { unit_id, customer_id, sales_rep_id?, property_type?,
//         tenancy_start_date?, tenancy_end_date?,
//         plan?: { total_amount, number_of_installments, frequency, start_date } }
//
// DOUBLE ALLOCATION is the failure this endpoint exists to prevent — selling
// one unit to two buyers is the sin that costs a Nigerian developer their
// reputation. Reading the unit's status and then inserting would leave a
// window where two simultaneous requests both read 'available'. So the unit is
// CLAIMED with a conditional UPDATE: Postgres applies the status='available'
// predicate under row lock, exactly one caller gets a row back, and the loser
// gets a 409. A partial unique index (migrations/001) backs this up.
//
// A RENTAL is not a different endpoint. Its monthly-rent schedule is an
// installment plan in every sense installmentService already understands one
// — total_amount = monthly rent × months, number_of_installments = months,
// frequency = 'monthly'. The frontend does that multiplication before it
// calls here (screens.js), so this handler never needs to know "rent" as a
// concept distinct from "plan".
// SECTION 7 — smart payment plan AI. Gated the same as creating the
// reservation itself: whoever may build a plan may ask for a suggested one.
// Every call is logged (re_plan_recommendations), whether or not the rep
// goes on to use it — see planRecommendationService.recommendPlan.
router.post('/plan-recommendation', requirePermission('reservations.create'), async (req, res, next) => {
  try {
    res.status(201).json(await planRecommendations.recommendPlan(req));
  } catch (e) { next(e); }
});

// Records whether the suggestion was actually used. `reservation_id` is only
// meaningful (and only stored) when accepted:true — see recordDecision.
router.patch('/plan-recommendations/:id', requirePermission('reservations.create'), async (req, res, next) => {
  try {
    const { accepted, reservation_id: reservationId } = req.body || {};
    if (typeof accepted !== 'boolean') return res.status(400).json({ error: 'accepted (true/false) is required.' });
    const updated = await planRecommendations.recordDecision(req.orgId, req.params.id, accepted, reservationId || null);
    if (!updated) return res.status(404).json({ error: 'Recommendation not found.' });
    res.json(updated);
  } catch (e) { next(e); }
});

// What the reservation form needs to offer an outright sale: the workspace's pay-by window and
// the date it gives today, the allowed windows, and the fixed list of discount reasons (the UI
// keeps no copy of that list). Anyone who may create a reservation may read it.
router.get('/outright-defaults', requirePermission('reservations.create'), async (req, res, next) => {
  try {
    res.json({ ...(await outrightSale.getDefaults(req.orgId)), can_discount: can(req, 'reservations.discount') });
  } catch (e) { next(e); }
});

router.post('/', requirePermission('reservations.create'), async (req, res, next) => {
  try {
    const { unit_id, customer_id, plan } = req.body || {};
    let { sales_rep_id } = req.body || {};
    const property_type = req.body?.property_type || 'off_plan';
    const tenancy_start_date = req.body?.tenancy_start_date || null;
    const tenancy_end_date = req.body?.tenancy_end_date || null;
    let outrightAssessment = null;
    let outrightReason = null;

    // A Sales Executive's own reservations are what makes them theirs — the
    // filter above reads sales_rep_id, so a rep who could set it to anything
    // (a colleague's id, or leave it blank) could hand their own sale away or
    // vanish it from their own book. Their identity wins over whatever the
    // request sent, and if they have no re_sales_reps row yet — invited but
    // not yet tagged as a rep by an owner or director — there is nothing to
    // attach the sale to.
    if (isOwnRecordsOnly(req.orgRole)) {
      const repIds = await salesRepIdsFor(req);
      if (!repIds.length) {
        return res.status(403).json({
          error: 'You have not been set up as a sales rep yet — ask an owner or the Head of Sales to add you.',
        });
      }
      [sales_rep_id] = repIds;
    }

    if (!unit_id || !customer_id) {
      return res.status(400).json({ error: 'unit_id and customer_id are required' });
    }
    if (!PROPERTY_TYPES.includes(property_type)) {
      return res.status(400).json({ error: `property_type must be one of: ${PROPERTY_TYPES.join(', ')}` });
    }
    if (property_type === 'rental' && !tenancy_start_date) {
      return res.status(400).json({ error: 'A rental reservation needs a tenancy_start_date.' });
    }
    if (tenancy_end_date && tenancy_start_date && tenancy_end_date <= tenancy_start_date) {
      return res.status(400).json({ error: 'tenancy_end_date must be after tenancy_start_date.' });
    }
    // The plan's money, judged before the unit is read or claimed (utils/amount.js, cleanup item
    // 1): a plain decimal, never "5e26", never negative, never past the ceiling. Absent stays
    // absent so the older "needs a total_amount" refusals below keep their wording.
    if (plan && typeof plan === 'object' && plan.total_amount != null) {
      plan.total_amount = parseNaira(plan.total_amount, { field: 'total_amount' });
    }

    const [{ data: unit }, { data: customer }] = await Promise.all([
      supabaseAdmin.from('re_units').select('id, status, list_price, project_id')
        .eq('id', unit_id).eq('organization_id', req.orgId).maybeSingle(),
      supabaseAdmin.from('re_customers').select('id, full_name, blacklisted, blacklist_reason')
        .eq('id', customer_id).eq('organization_id', req.orgId).maybeSingle(),
    ]);

    if (!unit) return res.status(404).json({ error: 'Unit not found' });
    if (!customer) return res.status(404).json({ error: 'Customer not found' });
    // SECTION 7 — checked before the unit is claimed below, so a blacklisted
    // buyer never locks a unit out from under someone else while this 409s.
    if (customer.blacklisted) {
      return res.status(409).json({
        error: `This buyer is blacklisted — ${customer.blacklist_reason || 'no reason given'}. `
          + 'You can unblacklist them from their profile before proceeding.',
      });
    }

    // Fetched WITH commission_rate, not just id — the rate is snapshotted onto
    // the reservation below (migrations/020) so a later change to this rep's
    // rate does not change what THIS deal pays out on installments still to
    // come, same reasoning as commissionService's per-payment copy, just at
    // the reservation instead of the payment.
    let repCommissionRate = null;
    if (sales_rep_id) {
      const { data: rep } = await supabaseAdmin.from('re_sales_reps').select('id, commission_rate')
        .eq('id', sales_rep_id).eq('organization_id', req.orgId).maybeSingle();
      if (!rep) return res.status(404).json({ error: 'Sales rep not found' });
      repCommissionRate = rep.commission_rate;
    }

    // FEATURE — outright sales. property_type 'outright' used to mean
    // nothing beyond a label: a plan was optional, and "no plan" meant the
    // buyer's payment happened entirely off the books, untracked, with no
    // way to ever record it in Archta (the buyer drawer's own fallback text
    // for this case is literally "Outright purchase — no installment
    // plan."). An outright sale now always gets a real, one-row plan due
    // immediately — reusing the entire existing installment/payment/
    // commission/receipt machinery for free — rather than a second,
    // parallel payment-recording path with none of that behind it. The one
    // installment IS the full price, so "the buyer pays once" falls out of
    // number_of_installments=1 rather than needing its own enforcement.
    // paymentEvents.js is what then fires the allocation letter and
    // completes the reservation the moment that one row is paid.
    if (property_type === 'outright') {
      if (!plan || plan.total_amount == null) {
        return res.status(400).json({ error: 'An outright sale needs a total_amount.' });
      }
      // AUDIT FIX (F6) — an outright sale auto-completes the moment its one
      // installment is paid (paymentEvents.completeOutrightSale): the unit
      // is marked sold and a legally significant allocation letter is
      // auto-generated with no further review. Pricing it below the unit's
      // own list price with no one senior involved would let that whole
      // cascade run on a discount nobody approved. A Sales Executive
      // pricing below list is refused here; an owner or Head of Sales
      // creating (or approving) the deal themselves IS the confirmation —
      // the same reservations.reassign/jointSale asymmetry already used
      // elsewhere in this file for a decision a rep may see but not make.
      //
      // Pricing below list is a director-level decision (reservations.discount: owner and Sales
      // Director — permissions.js decides, not this file), and the person who sets the price is
      // the approver. It needs a reason from the fixed list, and "Other" needs the person's own
      // words; the record is written once the reservation exists (below).
      outrightAssessment = outrightSale.assessPrice({ listPrice: unit.list_price, agreedPrice: plan.total_amount });
      if (outrightAssessment.discounted) {
        if (!can(req, 'reservations.discount')) {
          return res.status(403).json({
            error: `This price (₦${Number(plan.total_amount).toLocaleString('en-NG')}) is below the unit's list price `
              + `(₦${Number(unit.list_price).toLocaleString('en-NG')}). An owner or the Head of Sales must create or `
              + 'approve a discounted outright sale.',
          });
        }
        outrightReason = outrightSale.validateReason({
          code: req.body?.discount_reason, text: req.body?.discount_reason_text,
        });
      }
      plan.number_of_installments = 1;
      plan.frequency = 'monthly'; // irrelevant to a single installment; installmentService still wants a value
      // The pay-by date IS the one installment's due date. A person may set it per sale (the form
      // pre-fills it from the workspace's pay-by window); with none, the window decides. The
      // older plan.start_date is still honoured as the same thing.
      plan.start_date = await outrightSale.resolvePayBy(
        req.orgId, req.body?.pay_by ?? plan.pay_by ?? plan.start_date);
    }

    // Reject bad plan input before touching the unit, so a validation error
    // can't leave a unit reserved with no reservation behind it.
    if (plan) {
      const { total_amount, number_of_installments, start_date } = plan;
      if (total_amount == null || number_of_installments == null || !start_date) {
        return res.status(400).json({
          error: 'plan requires total_amount, number_of_installments and start_date',
        });
      }
    }

    // Which inquiry (if any) this reservation came from. Resolved BEFORE the unit
    // is claimed so a refusal here never leaves a unit reserved. undefined = link
    // to the buyer's one open, fitting inquiry if there is exactly one; null = "not
    // from an inquiry"; an id = that inquiry. A rental never auto-links (a tenancy
    // is not a sale). Without migration 113 this is simply no link.
    let inquiryLink = { inquiryId: null, auto: false };
    const requestedInquiry = req.body?.inquiry_id;
    if (property_type === 'rental' && requestedInquiry === undefined) {
      inquiryLink = { inquiryId: null, auto: false };
    } else {
      inquiryLink = await inquiryService.resolveInquiryForReservation(req, {
        customerId: customer_id, projectId: unit.project_id || null, requested: requestedInquiry,
      });
    }

    const { data: claimed, error: claimErr } = await supabaseAdmin
      .from('re_units')
      .update({ status: 'reserved' })
      .eq('id', unit_id)
      .eq('organization_id', req.orgId)
      .eq('status', 'available')
      .select('id');
    if (claimErr) throw claimErr;

    if (!claimed || claimed.length === 0) {
      return res.status(409).json({
        error: `Unit is already ${unit.status}. Double allocation blocked.`,
      });
    }

    const releaseUnit = () =>
      supabaseAdmin.from('re_units').update({ status: 'available' }).eq('id', unit_id);

    let reservation;
    try {
      const { data, error } = await supabaseAdmin
        .from('re_reservations')
        .insert({
          organization_id: req.orgId, unit_id, customer_id, sales_rep_id: sales_rep_id || null,
          commission_rate: repCommissionRate,
          property_type, tenancy_start_date, tenancy_end_date,
          ...(inquiryLink.inquiryId ? { inquiry_id: inquiryLink.inquiryId } : {}),
        })
        .select()
        .single();
      if (error) throw error;
      reservation = data;
    } catch (err) {
      await releaseUnit();
      // 23505 = the partial unique index caught a live reservation we didn't
      // see, i.e. the same double-allocation attempt from a different angle.
      if (err.code === '23505') {
        return res.status(409).json({ error: 'Unit already has an active reservation. Double allocation blocked.' });
      }
      throw err;
    }

    // The record of a price agreed below list. Written BEFORE the plan, and unwound with the
    // reservation if it fails: a discounted sale with no record of why must not exist.
    let discountRecord = null;
    if (outrightAssessment?.discounted) {
      try {
        discountRecord = await outrightSale.recordDiscount(req, {
          reservationId: reservation.id, unitId: unit_id, assessment: outrightAssessment, reason: outrightReason,
        });
      } catch (err) {
        await supabaseAdmin.from('re_reservations').delete().eq('id', reservation.id).eq('organization_id', req.orgId);
        await releaseUnit();
        return next(err);
      }
    }

    let planResult = null;
    if (plan) {
      try {
        planResult = await createPlanWithSchedule(req.orgId, {
          reservationId: reservation.id,
          totalAmount: plan.total_amount,
          numberOfInstallments: plan.number_of_installments,
          frequency: plan.frequency,
          startDate: plan.start_date,
        });
      } catch (err) {
        // Unwind fully: a reservation with a broken payment plan is worse than
        // no reservation, because the schedule is what everything else counts.
        // A hard delete, not a soft one — this row is seconds old, has no
        // children, and nobody has ever seen it; softDelete.js's cascade
        // machinery exists for records that were real, not for undoing a
        // request that didn't finish. Audited anyway, so "a reservation was
        // created and destroyed in the same request" has a trace rather than
        // being the one hard delete in this product with none.
        await supabaseAdmin.from('re_reservations').delete().eq('id', reservation.id);
        await releaseUnit();
        audit(req, {
          action: 'reservation.rollback',
          entityType: 're_reservations',
          entityId: reservation.id,
          summary: `Reservation for unit ${unit_id} rolled back — plan creation failed: ${err.message}`,
          metadata: { unit_id, customer_id, reason: err.message },
        });
        // installmentService's own validation (bad total_amount, a start_date
        // that doesn't parse) throws a plain Error with a message written for
        // this response. A raw Postgres/PostgREST error always carries a
        // `.code` — forwarding ITS message would hand the caller a constraint
        // or column name from the schema instead of something they can act on.
        // A database outage or timeout has no `.code` either, so without
        // this check it was returned as a 400 carrying the raw driver text
        // ("AbortError: This operation was aborted"). It is the server's
        // problem, not the request's: hand it to errorHandler for a 503.
        if (isUpstreamUnavailable(err)) return next(err);
        return res.status(400).json({
          error: err.code && !(err instanceof AmountError) ? 'Could not build the installment schedule' : err.message,
        });
      }
    }

    // Who allocated which unit to whom is the single most disputed fact in
    // Nigerian off-plan sales. It gets written down.
    audit(req, {
      action: 'reservation.created',
      entityType: 're_reservations',
      entityId: reservation.id,
      summary: property_type === 'rental'
        ? `Unit let to a tenant${planResult ? ` at ₦${(plan.total_amount / plan.number_of_installments).toLocaleString('en-NG')}/month` : ''}`
        : `Unit reserved for a buyer${planResult ? ` on a ${plan.number_of_installments}-installment plan` : ' (no payment plan)'}`,
      metadata: {
        unit_id,
        customer_id,
        sales_rep_id: sales_rep_id || null,
        inquiry_id: inquiryLink.inquiryId || null,
        property_type,
        tenancy_start_date,
        tenancy_end_date,
        plan: planResult ? {
          total_amount: plan.total_amount,
          number_of_installments: plan.number_of_installments,
          frequency: plan.frequency || 'monthly',
          start_date: plan.start_date,
        } : null,
        // An outright sale's one due date is its pay-by date.
        pay_by: property_type === 'outright' && planResult ? plan.start_date : undefined,
        discount_percent: discountRecord ? discountRecord.discount_percent : undefined,
      },
    });

    // SECTION 7 (feature expansion) — longitudinal project timeline.
    if (unit.project_id) {
      await projectTimeline.logEvent(req.orgId, unit.project_id, 'reservation_created', {
        reservation_id: reservation.id, customer_id, customer_name: customer.full_name || null, property_type,
        plan_total_amount: planResult ? plan.total_amount : null,
      });
    }

    res.status(201).json({
      reservation, plan: planResult,
      pay_by: property_type === 'outright' && planResult ? plan.start_date : null,
      discount: discountRecord,
      inquiry_linked: inquiryLink.inquiryId ? { id: inquiryLink.inquiryId, auto: inquiryLink.auto } : null,
    });
  } catch (e) { next(e); }
});

// The detail of one outright sale: its status (Awaiting payment / Part paid / Paid / Past pay-by
// date) and, if it was priced below list, the discount record — list price, agreed price, amount
// and percentage, the reason, who set the price and when. Same boundary as every :id route here:
// a Sales Executive reads their own sale only, and the naira figures need financial.view.
router.get('/:id/outright', requirePermission('reservations.read'), async (req, res, next) => {
  try {
    const { data: reservation, error } = await supabaseAdmin
      .from('re_reservations')
      .select('id, status, property_type, sales_rep_id')
      .eq('id', req.params.id).eq('organization_id', req.orgId).maybeSingle();
    if (error) throw error;
    if (!reservation) return res.status(404).json({ error: 'Reservation not found' });
    if (isOwnRecordsOnly(req.orgRole)) {
      const repIds = await salesRepIdsFor(req);
      if (!reservation.sales_rep_id || !repIds.includes(reservation.sales_rep_id)) {
        return res.status(404).json({ error: 'Reservation not found' });
      }
    }
    if (!isOutright(reservation)) return res.status(404).json({ error: 'This is not an outright sale.' });

    const withMoney = can(req, 'financial.view');
    const status = (await outrightSale.statusesFor(req.orgId, [reservation])).get(reservation.id) || null;
    res.json({
      reservation_id: reservation.id,
      status: status && !withMoney ? { ...status, amount_due: null, amount_paid: null, balance: null } : status,
      discount: withMoney ? await outrightSale.getDiscount(req.orgId, reservation.id) : null,
    });
  } catch (e) { next(e); }
});

// The reservation a status change or its pre-check is about, with the Sales
// Executive boundary applied: a rep may act on their own sale, never a
// colleague's (a colleague's reads as not found, as on the list above).
async function loadForStatusChange(req) {
  const { data: existing, error } = await supabaseAdmin
    .from('re_reservations')
    .select('id, unit_id, status, property_type, sales_rep_id')
    .eq('id', req.params.id)
    .eq('organization_id', req.orgId)
    .maybeSingle();
  if (error) throw error;
  if (!existing) return null;
  if (isOwnRecordsOnly(req.orgRole)) {
    const repIds = await salesRepIdsFor(req);
    if (!existing.sales_rep_id || !repIds.includes(existing.sales_rep_id)) return null;
  }
  return existing;
}

// Audit C1-M8 — what the status dialog needs to know before it is submitted:
// is money recorded on this reservation, and may this caller close it anyway.
// The answer is a convenience for the screen; PATCH /:id/status re-checks
// everything under the reservation lock (reservationClosureService).
router.get('/:id/closure-check', requirePermission('reservations.updateStatus'), async (req, res, next) => {
  try {
    const existing = await loadForStatusChange(req);
    if (!existing) return res.status(404).json({ error: 'Reservation not found' });
    const check = await closures.closureCheck(req.orgId, existing.id);
    const withMoney = can(req, 'financial.view');
    res.json({
      status: existing.status,
      available: check.available,
      has_money: check.available ? check.has_money : null,
      // The figures themselves only for a role that may see naira.
      money_recorded: check.available && withMoney ? check.money_recorded : null,
      escrow_held: check.available && withMoney ? check.escrow_held : null,
      balance_outstanding: check.available && withMoney ? check.balance_outstanding : null,
      may_close_with_money: can(req, 'reservations.closeWithMoney'),
      outcomes: closures.CLOSURE_OUTCOMES,
      reason_min: closures.REASON_MIN,
      reason_max: closures.REASON_MAX,
    });
  } catch (e) { next(e); }
});

// Body: { status, outcome?, reason? }. With money recorded on the reservation,
// cancelling or completing (and re-opening) is the owner's or a sales
// director's, with a reason, and an outcome when cancelling — enforced by
// re_change_reservation_status (migrations/125), which also moves the unit and
// writes the closure record in the same transaction.
router.patch('/:id/status', requirePermission('reservations.updateStatus'), async (req, res, next) => {
  try {
    const { status, outcome, reason } = req.body || {};
    if (!RESERVATION_STATUSES.includes(status)) {
      return res.status(400).json({ error: `status must be one of: ${RESERVATION_STATUSES.join(', ')}` });
    }

    const existing = await loadForStatusChange(req);
    if (!existing) return res.status(404).json({ error: 'Reservation not found' });

    // Unit status follows the reservation (inside the function): cancelling
    // puts the unit back on the market, completing takes it off for good —
    // UNLESS this is a rental, where "completed" means a tenancy ended, not a
    // unit sold, and the unit returns to available to be let again.
    // The partial unique index (one live reservation per unit) still blocks a
    // double allocation when a cancelled reservation is re-opened: 409.
    const result = await closures.changeStatus({
      orgId: req.orgId,
      existing,
      toStatus: status,
      mayCloseWithMoney: can(req, 'reservations.closeWithMoney'),
      outcome,
      reason,
      actorId: req.userId,
    });

    if (result.changed) {
      const metadata = {
        from: result.fromStatus, to: status, unit_id: result.reservation.unit_id, unit_status: result.unitStatus,
      };
      // The reason itself stays in re_reservation_closures only (one copy of free text).
      if (result.closureId) Object.assign(metadata, { closure_id: result.closureId, outcome: result.outcome, with_money: true });
      audit(req, {
        action: `reservation.${status}`,
        entityType: 're_reservations',
        entityId: result.reservation.id,
        summary: `Reservation moved from ${result.fromStatus} to ${status}; unit marked ${result.unitStatus}`
          + (result.closureId ? ` (money recorded${result.outcome ? `, outcome: ${result.outcome}` : ''})` : ''),
        metadata,
      });
    }

    res.json(result.reservation);
  } catch (e) { next(e); }
});

// FEATURE — the "Change rep" control in the buyer drawer. Owner and Sales
// Director only (reservations.reassign, permissions.js): a Sales Executive
// may see whose deal this is but not move it to somebody else, since that
// changes who earns commission on every payment from here on.
//
// sales_rep_id may be null (unassign — "the MD will handle this one"), the
// same choice the team-removal reassignment flow (routes/settings.js) already
// offers. Past re_commissions rows are untouched: commissionService reads the
// reservation's CURRENT sales_rep_id at the moment each payment lands, so
// this takes effect on the next payment onward without rewriting history.
router.patch('/:id/sales-rep', requirePermission('reservations.reassign'), async (req, res, next) => {
  try {
    const { sales_rep_id: targetRepId = null } = req.body || {};

    const { data: existing } = await supabaseAdmin
      .from('re_reservations')
      .select('id, sales_rep_id, re_sales_reps(id, users(full_name, email))')
      .eq('id', req.params.id)
      .eq('organization_id', req.orgId)
      .maybeSingle();
    if (!existing) return res.status(404).json({ error: 'Reservation not found' });

    let targetRep = null;
    if (targetRepId) {
      const { data } = await supabaseAdmin
        .from('re_sales_reps')
        .select('id, active, users(full_name, email)')
        .eq('id', targetRepId)
        .eq('organization_id', req.orgId)
        .maybeSingle();
      if (!data || !data.active) {
        return res.status(400).json({ error: 'Reassign to an active sales rep in this workspace.' });
      }
      targetRep = data;
    }

    const { data: reservation, error } = await supabaseAdmin
      .from('re_reservations')
      .update({ sales_rep_id: targetRepId })
      .eq('id', req.params.id)
      .eq('organization_id', req.orgId)
      .select()
      .single();
    if (error) throw error;

    const fromName = existing.re_sales_reps?.users?.full_name || existing.re_sales_reps?.users?.email || null;
    const toName = targetRep?.users?.full_name || targetRep?.users?.email || null;

    audit(req, {
      action: 'reservation.rep_changed',
      entityType: 're_reservations',
      entityId: reservation.id,
      summary: fromName && toName
        ? `Reassigned from ${fromName} to ${toName}`
        : toName
          ? `Assigned to ${toName}`
          : fromName
            ? `Unassigned from ${fromName}`
            : 'Sales rep assignment cleared',
      metadata: { from_sales_rep_id: existing.sales_rep_id, to_sales_rep_id: targetRepId, from_name: fromName, to_name: toName },
    });

    res.json(reservation);
  } catch (e) { next(e); }
});

// ── Plan restructuring ─────────────────────────────────────────────────────
// The alternative to cancelling. A buyer three installments down renegotiates
// terms; before this the only route was to cancel the reservation and re-enter
// it, losing the payment history.

// What would a restructure look like? Nothing is written, so this is safe to
// call while the rep is still on the phone agreeing the terms.
// A buyer's statement of account for this reservation: the whole payment
// history and the balance as it stands now, rebuilt from the live ledger (never
// stored — statementService.js). It is made of naira figures, so it needs the
// money-reading permission AND financial.view, which keeps Documentation out
// even if payments.read were ever widened. A Sales Executive reaches only their
// own reservations, through the two-step re_sales_reps lookup every own-records
// filter here uses; anything not theirs reads as 404, not 403.
router.get('/:id/statement', requirePermission('payments.read'), statementLimiter, async (req, res, next) => {
  try {
    if (!can(req, 'financial.view')) {
      return res.status(403).json({ success: false, code: 'forbidden', error: 'Your role cannot view payment figures.' });
    }
    let salesRepIds = null;
    if (isOwnRecordsOnly(req.orgRole)) {
      const repIds = await salesRepIdsFor(req);
      salesRepIds = repIds.length ? repIds : [MATCHES_NOTHING];
    }
    const result = await statements.generateStatement(req.orgId, req.params.id, { salesRepIds });
    if (result.notFound) return res.status(404).json({ error: 'Reservation not found' });

    audit(req, {
      action: 'statement.downloaded',
      entityType: 're_reservations',
      entityId: req.params.id,
      summary: 'Statement of account downloaded',
    });

    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': contentDisposition(result.filename),
      'Cache-Control': 'no-store',
    }).send(result.pdf);
  } catch (e) {
    if (e.code === 'STATEMENT_UNAVAILABLE') {
      clientErrors.reportServerError({ req, err: e.cause || e, statusCode: 503 }).catch(() => {});
      return res.status(503).json({ success: false, code: e.code, error: e.message });
    }
    next(e);
  }
});

router.get('/:id/restructure', requirePermission('reservations.restructure'), async (req, res, next) => {
  try {
    const state = await assess(req.orgId, req.params.id);
    if (state.notFound) return res.status(404).json({ error: 'Reservation not found' });
    if (state.noPlan) {
      return res.status(409).json({ error: 'This reservation has no payment plan to restructure.' });
    }

    const response = {
      contract_value: state.contract_value,
      total_paid: state.total_paid,
      waived: state.waived,
      remaining: state.remaining,
      paid_rows: state.paid_rows,
      unpaid_rows: state.unpaid_rows,
      current: {
        id: state.current.id,
        number_of_installments: state.current.number_of_installments,
        frequency: state.current.frequency,
        start_date: state.current.start_date,
      },
    };

    // Proposed terms in the query string produce the actual dates and amounts,
    // built by the same function that will build the real schedule.
    const count = Number(req.query.number_of_installments);
    if (count && req.query.start_date) {
      try {
        response.proposed = preview(state.remaining, {
          numberOfInstallments: count,
          frequency: req.query.frequency || 'monthly',
          startDate: req.query.start_date,
        });
      } catch (err) {
        response.proposed_error = err.message;
      }
    }

    res.json(response);
  } catch (e) { next(e); }
});

router.post('/:id/restructure', requirePermission('reservations.restructure'), async (req, res, next) => {
  try {
    const { number_of_installments, frequency, start_date, reason } = req.body || {};
    if (!number_of_installments || !start_date) {
      return res.status(400).json({
        error: 'number_of_installments and start_date are required',
      });
    }

    const result = await restructure(req, req.params.id, {
      numberOfInstallments: Number(number_of_installments),
      frequency: frequency || 'monthly',
      startDate: start_date,
      reason: reason || null,
    });

    if (result.notFound) return res.status(404).json({ error: 'Reservation not found' });
    res.status(201).json(result);
  } catch (e) { next(e); }
});

// ── Tenancy renewal ─────────────────────────────────────────────────────────
// The rental equivalent of restructuring: 60 days before a lease ends the
// morning sweep (rentalService.checkTenancyRenewals) files a task asking
// whether to renew or end it. This is the "renew" side of that decision —
// "end" is just the existing status transition above (cancelled/completed).

router.get('/:id/renew-tenancy', requirePermission('reservations.renewTenancy'), async (req, res, next) => {
  try {
    const state = await assessTenancy(req.orgId, req.params.id);
    if (state.notFound) return res.status(404).json({ error: 'Reservation not found' });
    if (state.notRental) {
      return res.status(409).json({ error: 'This reservation is not a rental — only rentals have a tenancy to renew.' });
    }

    res.json({
      current_monthly_rent: state.currentMonthlyRent,
      current_tenancy_end_date: state.reservation.tenancy_end_date,
      has_active_plan: Boolean(state.current),
    });
  } catch (e) { next(e); }
});

router.post('/:id/renew-tenancy', requirePermission('reservations.renewTenancy'), async (req, res, next) => {
  try {
    const { monthly_rent, duration_months, start_date, reason } = req.body || {};
    // An absent rent or term keeps the older refusal; a rent that is PRESENT (0, '', '5e26') is judged by
    // utils/amount.js below, so it gets the one amount message and code.
    if (monthly_rent === undefined || monthly_rent === null || !duration_months) {
      return res.status(400).json({ error: 'monthly_rent and duration_months are required' });
    }

    const result = await renewTenancy(req, req.params.id, {
      monthlyRent: parseNaira(monthly_rent, { field: 'monthly_rent' }),
      durationMonths: Number(duration_months),
      startDate: start_date || null,
      reason: reason || null,
    });

    if (result.notFound) return res.status(404).json({ error: 'Reservation not found' });
    res.status(201).json(result);
  } catch (e) { next(e); }
});

// ── Handover checklist ──────────────────────────────────────────────────
// SECTION 11. Owner/sales_director only (handover.manage) — the frontend
// prompts this after a reservation is marked 'completed' (PATCH
// /:id/status above), but nothing on THAT route creates one automatically.
router.get('/:id/handover', requirePermission('handover.manage'), async (req, res, next) => {
  try {
    const data = await handover.getChecklist(req.orgId, req.params.id);
    if (!data) return res.status(404).json({ error: 'No handover checklist for this reservation yet.' });
    res.json(data);
  } catch (e) { next(e); }
});

router.post('/:id/handover', requirePermission('handover.manage'), async (req, res, next) => {
  try {
    const body = req.body || {};
    const result = await handover.createChecklist(req, req.params.id, {
      handoverDate: body.handover_date,
      keysHanded: body.keys_handed,
      meterReadings: body.meter_readings,
      documentsProvided: body.documents_provided,
    });
    if (result.notFound) return res.status(404).json({ error: 'Reservation not found' });
    res.status(201).json(result);
  } catch (e) { next(e); }
});

// FEATURE — buyer default prediction. Same tier as the at-risk list itself
// (atRisk.read) — this is a per-reservation drill-down of exactly the
// numbers that screen already surfaces at a glance.
router.get('/:id/default-risk', requirePermission('atRisk.read'), async (req, res, next) => {
  try {
    const result = await defaultRisk.computeBreakdown(req.orgId, req.params.id);
    if (!result) return res.status(404).json({ error: 'Reservation not found' });
    res.json(result);
  } catch (e) { next(e); }
});

// FEATURE — joint sales. GET is reservations.read-tier (a rep on the deal
// needs to see their own split); POST/replace is DIRECTORS-tier
// (reservations.jointSale) — the same asymmetry reservations.reassign has
// for the same reason.
router.get('/:id/joint-sale', requirePermission('reservations.read'), async (req, res, next) => {
  try {
    // Same boundary as every other :id-scoped route in this file: a Sales
    // Executive may see their OWN deal's split, never a colleague's — a
    // commission-split percentage and an external agent's identity are
    // exactly the kind of thing "never see another executive's book" exists
    // to cover, and reservations.read alone (broad enough to include
    // sales_rep, for the "can see their own split" case) does not narrow
    // that on its own.
    if (isOwnRecordsOnly(req.orgRole)) {
      const { data: existing } = await supabaseAdmin
        .from('re_reservations')
        .select('sales_rep_id')
        .eq('id', req.params.id)
        .eq('organization_id', req.orgId)
        .maybeSingle();
      const repIds = await salesRepIdsFor(req);
      if (!existing || !existing.sales_rep_id || !repIds.includes(existing.sales_rep_id)) {
        return res.status(404).json({ error: 'Reservation not found' });
      }
    }

    const result = await jointSale.getForReservation(req.orgId, req.params.id);
    if (!result) return res.status(404).json({ error: 'This reservation has no joint sale on file.' });
    res.json(result);
  } catch (e) { next(e); }
});

router.post('/:id/joint-sale', requirePermission('reservations.jointSale'), async (req, res, next) => {
  try {
    const result = await jointSale.createOrReplace(req, req.params.id, { parties: req.body?.parties });
    if (result.notFound) return res.status(404).json({ error: 'Reservation not found' });

    audit(req, {
      action: 'reservation.joint_sale_set',
      entityType: 're_reservations',
      entityId: req.params.id,
      summary: `Joint sale set with ${result.parties.length} parties`,
      metadata: { parties: result.parties.map((p) => ({ party_type: p.party_type, pct: p.commission_split_percentage })) },
    });

    res.status(201).json(result);
  } catch (e) { next(e); }
});

module.exports = router;
// Attached to the exported router (a function, so this is a harmless extra
// property) purely so the offline test suite can assert on the strip logic
// directly, the same way restructureService.js exports its own pure helpers
// for logic.test.js — a route file otherwise has no exports besides `router`.
module.exports.stripFinancials = stripFinancials;
