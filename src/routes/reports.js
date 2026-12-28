// routes/reports.js — the numbers someone outside the building asks for.
//
// Most Nigerian developments are funded partly by external investors who put in
// ₦50–100m and are not involved day to day. They do not want a login; they want
// a page once a month saying how many units sold, how much came in, and when
// they get their money back. Today that page is built by hand in PowerPoint
// from the same data this API already has.
//
// Everything here is READ-ONLY and derived. No report writes anything, so a
// figure in a report can always be traced back to the rows that produced it.

const express = require('express');
const rateLimit = require('express-rate-limit');
const { supabaseAdmin } = require('../middleware/orgContext');
const {
  requirePermission, assertPermission, can, isOwnRecordsOnly, salesRepIdsFor,
} = require('../middleware/rbac');
const { requireFeature } = require('../middleware/entitlements');
const { lagosToday } = require('../services/overdueService');
const finance = require('../services/financeFigures');
const { lagosDateOf, lagosDayStartInstant } = require('../utils/lagosTime');
const { isUndated } = require('../utils/paidDate');
const { isInstallmentPlan, isOutright } = require('../services/saleKind');
const outrightSale = require('../services/outrightSaleService');
const { toCsv } = require('../utils/csv');
const { toNaira } = require('../utils/money');
const { readAllRows, orderRows } = require('../utils/paging');
const { audit } = require('../services/auditService');
const referrals = require('../services/referralService');
const forecast = require('../services/forecastService');
const { getInvestorReport } = require('../services/investorReportService');
const commissionService = require('../services/commissionService');
const satisfactionSurvey = require('../services/satisfactionSurveyService');
const reconciliation = require('../services/reconciliationService');
const paymentStress = require('../services/paymentStressService');
const router = express.Router();

// ── Payment Stress in exports ──────────────────────────────────────────────
// The category the buyer screens show, from the latest fresh snapshot — never the
// 0-100 credit score. Blank means "not assessed": no fresh snapshot (a settled
// buyer, an erased one, or the job has not run). Insufficient Data never stands
// alone, and neither does any other: every category carries the overdue fact, as
// it does on screen ("Elevated — 117 days overdue", "Stable — not overdue").
function stressCell(entry) {
  if (!entry) return '';
  const days = entry.days_overdue || 0;
  return `${entry.label} — ${days > 0 ? `${days} day${days === 1 ? '' : 's'} overdue` : 'not overdue'}`;
}

// customerId → category entry, for the callers allowed to see one. A failure
// leaves the column blank instead of failing the export (same rule as the list).
async function stressByCustomer(req, customerIds) {
  if (!can(req, 'paymentStress.read')) return new Map();
  try {
    return await paymentStress.getForCustomers(req.orgId, customerIds);
  } catch (err) {
    console.warn('[payment-stress] could not attach categories to an export:', err.message);
    return new Map();
  }
}

// A compromised low-privilege account (see CLAUDE.md's RBAC notes) could
// otherwise use the generic global limiter's 600/15min budget for fast,
// hard-to-throttle data exfiltration — the whole buyer list and payment
// history, repeatedly. Keyed per user, not per IP.
const exportLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.userId || req.ip,
  message: { error: 'Too many exports. Wait a few minutes and try again.' },
});

// PROMPT 7 — Financial Reconciliation. Same shape and budget as
// exportLimiter above: a Paystack transaction-list pull or a CSV parse is
// real work, and this is an owner-only action expected a handful of times a
// month, not a page someone refreshes.
const reconciliationLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.userId || req.ip,
  message: { error: 'Too many reconciliation runs. Wait a few minutes and try again.' },
});

// The revenue forecast reads every payment and installment a workspace has to
// build its picture, so it gets its own per-user budget — generous enough for
// the 3/6/12 toggle and a dashboard that refreshes, not for a script.
const forecastLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.userId || req.ip,
  message: { error: 'Too many forecast requests. Wait a few minutes and try again.' },
});

const round2 = (value) => Math.round(Number(value) * 100) / 100;
const sum = (rows, key) => rows.reduce((total, row) => total + Number(row[key] || 0), 0);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Investor / partner summary. Optionally scoped to one project, because an
// investor almost always backed ONE development and has no business seeing
// the developer's whole book.
// Investor / partner summary. Optionally scoped to one project, because an
// investor almost always backed ONE development and has no business seeing
// the developer's whole book.
//
// SECTION 11 — the data-gathering itself now lives in
// investorReportService.getInvestorReport, extracted so financeAgent.js's
// monthly PDF reuses the EXACT same figures this route has always returned,
// rather than a second computation that could quietly drift from it. This
// route's own behaviour (validation, 404, response shape) is unchanged.
router.get('/investor', requirePermission('reports.investor'), async (req, res, next) => {
  try {
    const projectId = req.query.project_id || null;
    // Validated up front rather than left to reach Postgres unshaped — a
    // malformed uuid against a uuid column surfaces as an opaque 500 instead
    // of a clear 400.
    if (projectId && !UUID_RE.test(projectId)) {
      return res.status(400).json({ error: 'project_id must be a valid id.' });
    }

    // AUDIT FIX (P9) — optional, same shape as commissionService.leaderboard's
    // own from/to (GET /commissions/summary): omitted, this behaves exactly
    // as it always has (see investorReportService's own header on why the
    // default stays unwindowed).
    const report = await getInvestorReport(req.orgId, projectId, {
      from: req.query.from || null,
      to: req.query.to || null,
    });
    if (report.notFound) return res.status(404).json({ error: 'Project not found' });
    res.json(report);
  } catch (e) { next(e); }
});

// SECTION 5 — referral network totals: how many referrals were ever opened,
// what share converted (the referred buyer made a first payment), and how
// much of the "credit" reward type has actually been given out. Cash-bonus
// totals are deliberately not summed here — cash is paid manually outside
// this product (the task referralService.fileCashBonusTask files is the
// only record of it), so a total would double as a claim about real money
// this system never actually watched move.
router.get('/referrals', requirePermission('reports.referrals'), async (req, res, next) => {
  try {
    res.json(await referrals.getStats(req.orgId));
  } catch (e) { next(e); }
});

// SECTION 6 — AI sales forecast: projected 3-month collections, a projected
// completion date per active project, up to 5 buyers most likely to default
// in the next 60 days, and recommended actions. Cached 24h
// (forecastService.getOrGenerateForecast) — ?regenerate=true (the Reports
// screen's Regenerate button) forces a fresh model call regardless of age.
router.get('/forecast', requirePermission('reports.forecast'), async (req, res, next) => {
  try {
    const result = await forecast.getOrGenerateForecast(req.orgId, { force: req.query.regenerate === 'true' });
    res.json(result);
  } catch (e) { next(e); }
});

// ── Revenue forecast (Predictive Revenue Intelligence) ──────────────────────
// Not /forecast: that one is the owner-only AI sales forecast above. These
// three are the rule-based cash-collections model, behind forecast.read /
// forecast.accuracy (permissions.js). What differs by caller:
//   * a Sales Executive gets the same arithmetic over their OWN reservations
//     only (isOwnRecordsOnly → salesRepIdsFor, the two-step re_sales_reps
//     lookup — never `sales_rep_id = userId`), and no per-rep breakdown,
//     since the only rep they would see is themselves;
//   * buyer names and the per-buyer overdue table need financial.view, checked
//     here rather than assumed from forecast.read;
//   * contractor outflows ride along for contractors.manage (the owner) only.
// Documentation holds none of forecast.read, forecast.accuracy or
// financial.view, so it never reaches a naira figure here at all.
async function forecastScope(req) {
  const ownOnly = isOwnRecordsOnly(req.orgRole);
  return {
    repIds: ownOnly ? await salesRepIdsFor(req) : null,
    includeReps: !ownOnly,
    includeBuyers: can(req, 'financial.view'),
  };
}

function parseProjectId(req, res) {
  const projectId = req.query.project_id || req.query.projectId || null;
  if (projectId && !UUID_RE.test(projectId)) {
    res.status(400).json({ error: 'project_id must be a valid id.' });
    return { invalid: true };
  }
  return { projectId };
}

router.get('/revenue-forecast', forecastLimiter, requirePermission('forecast.read'), async (req, res, next) => {
  try {
    const horizon = req.query.horizon === undefined ? 6 : Number(req.query.horizon);
    if (!forecast.HORIZONS.includes(horizon)) {
      return res.status(400).json({ error: `horizon must be one of: ${forecast.HORIZONS.join(', ')}.` });
    }
    const { projectId, invalid } = parseProjectId(req, res);
    if (invalid) return;

    const scope = await forecastScope(req);
    const result = await forecast.getRevenueForecast(req.orgId, {
      horizon, projectId, ...scope, includeOutflows: can(req, 'contractors.manage'),
    });
    if (result.notFound) return res.status(404).json({ error: 'Project not found' });
    res.json(result);
  } catch (e) { next(e); }
});

// Forecast vs actual per COMPLETED month. Directors only: the snapshots it
// reads are whole-workspace rows, from which one rep's slice cannot be rebuilt.
router.get('/revenue-forecast/accuracy', forecastLimiter, requirePermission('forecast.accuracy'), async (req, res, next) => {
  try {
    const { projectId, invalid } = parseProjectId(req, res);
    if (invalid) return;
    const result = await forecast.getRevenueForecastAccuracy(req.orgId, { projectId });
    if (result.notFound) return res.status(404).json({ error: 'Project not found' });
    res.json(result);
  } catch (e) { next(e); }
});

// The dashboard card: this month's expected, collected so far, remaining.
router.get('/revenue-forecast/summary', forecastLimiter, requirePermission('forecast.read'), async (req, res, next) => {
  try {
    const { projectId, invalid } = parseProjectId(req, res);
    if (invalid) return;
    const scope = await forecastScope(req);
    const result = await forecast.getRevenueForecastSummary(req.orgId, { repIds: scope.repIds, projectId });
    if (result.notFound) return res.status(404).json({ error: 'Project not found' });
    res.json(result);
  } catch (e) { next(e); }
});

// Rental portfolio summary. A developer running both a sales book and a
// rental portfolio needs this as its own page — "how full is the building"
// and "how much sold" are different questions with different answers, and
// folding rental units into the sales occupancy numbers above would answer
// neither one correctly.
router.get('/rental', requirePermission('reports.rental'), async (req, res, next) => {
  try {
    const today = lagosToday();
    const horizon90 = new Date(Date.parse(today) + 90 * 86_400_000).toISOString().slice(0, 10);

    const [book, rentals, upcoming] = await Promise.all([
      // Units and money from financeFigures, the same arithmetic as every other page.
      finance.loadBook(req.orgId),

      // Every LIVE rental reservation, with its current plan's monthly rent
      // (total_amount / number_of_installments — the same arithmetic a
      // rental's schedule was built from in the first place).
      supabaseAdmin.from('re_reservations')
        .select(`
          id, tenancy_start_date, tenancy_end_date,
          re_customers(full_name),
          re_units(unit_number, re_projects(name)),
          re_installment_plans(status, total_amount, number_of_installments)`)
        .eq('organization_id', req.orgId)
        .eq('property_type', 'rental')
        .in('status', ['reserved', 'confirmed']),

      // Renewals due in the next 90 days — the same fact
      // rentalService.checkTenancyRenewals() flags as a task at the 60-day
      // mark, shown here as a forward-looking list rather than a to-do.
      supabaseAdmin.from('re_reservations')
        .select(`
          id, tenancy_end_date,
          re_customers(full_name),
          re_units(unit_number, re_projects(name)),
          re_installment_plans(status, total_amount, number_of_installments)`)
        .eq('organization_id', req.orgId)
        .eq('property_type', 'rental')
        .in('status', ['reserved', 'confirmed'])
        .not('tenancy_end_date', 'is', null)
        .lte('tenancy_end_date', horizon90)
        .order('tenancy_end_date'),
    ]);

    for (const result of [rentals, upcoming]) {
      if (result.error) throw result.error;
    }

    const occupied = (rentals.data || []).length;
    const vacant = finance.unitsByStatus(book.units).available;
    // Money received this Lagos month on rental reservations (never a reallocation, a
    // voided or a refunded payment, or one whose date is unknown).
    const rentalIds = new Set(book.rows.filter((r) => r.property_type === 'rental').map((r) => r.reservation_id));
    const monthFrom = `${book.today.slice(0, 7)}-01`;
    const rentalKobo = book.cash
      .filter((c) => c.date && c.date >= monthFrom && c.date <= book.today && rentalIds.has(c.reservation_id))
      .reduce((total, c) => total + c.kobo, 0);

    // A renewed tenancy carries BOTH its active and superseded plans in this
    // array (migrations/005) — the superseded one is history, and picking
    // whichever happens to come back first would report last year's rent
    // half the time.
    const monthlyRentOf = (reservation) => {
      const plans = Array.isArray(reservation.re_installment_plans)
        ? reservation.re_installment_plans
        : [reservation.re_installment_plans].filter(Boolean);
      const plan = plans.find((p) => p.status !== 'superseded') || plans[0];
      return plan && plan.number_of_installments
        ? Number(plan.total_amount) / Number(plan.number_of_installments)
        : 0;
    };

    const describeRenewal = (r) => ({
      reservation_id: r.id,
      tenant_name: r.re_customers?.full_name || null,
      unit_number: r.re_units?.unit_number || null,
      project_name: r.re_units?.re_projects?.name || null,
      tenancy_end_date: r.tenancy_end_date,
      current_monthly_rent: round2(monthlyRentOf(r)),
      days_remaining: Math.max(0, Math.round((Date.parse(r.tenancy_end_date) - Date.parse(today)) / 86_400_000)),
    });

    res.json({
      generated_at: new Date().toISOString(),
      period_end: today,
      occupancy: {
        occupied,
        vacant,
        // Against the currently-vacant pool, not the whole unit count — a
        // unit mid-sale-process is neither occupied nor vacant for a rental
        // portfolio's purposes.
        rate: (occupied + vacant) > 0 ? Math.round((occupied / (occupied + vacant)) * 100) : 0,
      },
      monthly_rental_income: toNaira(rentalKobo),
      current_monthly_rent_roll: round2(
        (rentals.data || []).reduce((total, r) => total + monthlyRentOf(r), 0)
      ),
      upcoming_renewals: (upcoming.data || []).map(describeRenewal),
    });
  } catch (e) { next(e); }
});

// FEATURE — VAT compliance report. Total VATable sales and total VAT
// actually collected, with a month-by-month breakdown — the return this
// workspace's own accountant needs to file, built from the same
// per-payment snapshot (re_payments.vat_amount) the receipt shows,
// so the two can never disagree.
router.get('/vat', requirePermission('reports.vat'), async (req, res, next) => {
  try {
    const months = Math.max(1, Math.min(Number(req.query.months) || 12, 36));
    // Lagos months, counted back from this one.
    const [year, month0] = lagosToday().split('-').map(Number);
    const sinceIso = new Date(Date.UTC(year, month0 - months, 1)).toISOString().slice(0, 10);
    const projectId = req.query.project_id || null;
    if (projectId && !UUID_RE.test(projectId)) {
      return res.status(400).json({ error: 'project_id must be a valid id.' });
    }

    // The nested chain down to re_units is only pulled in (and made !inner,
    // so the project_id filter below actually narrows these rows rather than
    // being silently ignored) when a project was actually requested — every
    // other caller keeps the plain, joinless select it always had.
    let query = supabaseAdmin
      .from('re_payments')
      .select(projectId
        ? 'amount, vat_amount, vat_rate, vat_inclusive, paid_at, re_installment_schedule!inner(re_installment_plans!inner(re_reservations!inner(re_units!inner(project_id))))'
        : 'amount, vat_amount, vat_rate, vat_inclusive, paid_at')
      .eq('organization_id', req.orgId)
      .not('vat_amount', 'is', null)
      .gte('paid_at', lagosDayStartInstant(sinceIso))
      .is('voided_at', null)
      // A reallocation row is credit moving between installments, not another sale.
      .is('reallocated_from_payment_id', null)
      .order('paid_at', { ascending: true });
    if (projectId) {
      query = query.eq('re_installment_schedule.re_installment_plans.re_reservations.re_units.project_id', projectId);
    }

    const { data: payments, error } = await query;
    if (error) throw error;

    const rows = payments || [];
    const byMonth = new Map();
    for (const row of rows) {
      const month = lagosDateOf(row.paid_at).slice(0, 7); // YYYY-MM, Lagos
      const entry = byMonth.get(month) || { month, vatable_sales: 0, vat_collected: 0, payment_count: 0 };
      entry.vatable_sales += Number(row.amount || 0);
      entry.vat_collected += Number(row.vat_amount || 0);
      entry.payment_count += 1;
      byMonth.set(month, entry);
    }

    res.json({
      generated_at: new Date().toISOString(),
      period_start: sinceIso,
      period_end: lagosToday(),
      total_vatable_sales: round2(sum(rows, 'amount')),
      total_vat_collected: round2(sum(rows, 'vat_amount')),
      payment_count: rows.length,
      period_breakdown: [...byMonth.values()]
        .map((e) => ({ ...e, vatable_sales: round2(e.vatable_sales), vat_collected: round2(e.vat_collected) }))
        .sort((a, b) => a.month.localeCompare(b.month)),
    });
  } catch (e) { next(e); }
});

// Month-by-month collections, for the chart on the reports screen and the
// "are we speeding up or slowing down" question underneath it.
router.get('/collections', requirePermission('reports.collections'), requireFeature('collectionsDashboard'), async (req, res, next) => {
  try {
    const months = Math.max(1, Math.min(Number(req.query.months) || 12, 36));
    const projectId = req.query.project_id || null;
    if (projectId && !UUID_RE.test(projectId)) {
      return res.status(400).json({ error: 'project_id must be a valid id.' });
    }
    const book = await finance.loadBook(req.orgId);
    const scope = { projectId };
    const figures = finance.summarize(book, scope);

    // Every month in the window is present, oldest first; the all-time figure and the
    // payments with no known date travel with it, so an empty chart is never read as
    // "nothing was ever collected".
    res.json({
      as_of: figures.as_of,
      months: finance.monthlyCollected(book, months, scope),
      window_total: months === 12 ? figures.collected_last_12_months : undefined,
      all_time: { amount: figures.cash_received, count: figures.payments_count },
      undated: { amount: figures.undated_amount, count: figures.undated_count },
      first_payment_date: figures.first_payment_date,
    });
  } catch (e) { next(e); }
});

// A rep's row is scoped to reservations they created inside the chosen
// window — "this month/last 3 months/this year/all time" reads as a date on
// created_at, not a date on any payment, so the same reservation cannot
// appear in two different periods. No reusable date-range helper exists
// elsewhere in this codebase (every other report uses either ?months=N or
// raw ?from=&to=), so this is the first of its kind — kept pure and exported
// below so it is assertable offline.
function periodRange(period, today) {
  if (period === 'this_month') {
    return { from: `${today.slice(0, 7)}-01`, to: null };
  }
  if (period === 'last_3_months') {
    const d = new Date(`${today}T00:00:00Z`);
    d.setUTCDate(1);
    d.setUTCMonth(d.getUTCMonth() - 2); // this month plus 2 back = a 3-month window
    return { from: d.toISOString().slice(0, 10), to: null };
  }
  if (period === 'this_year') {
    return { from: `${today.slice(0, 4)}-01-01`, to: null };
  }
  return { from: null, to: null }; // all_time, and the default for anything unrecognised
}

const LEADERBOARD_PERIODS = ['this_month', 'last_3_months', 'this_year', 'all_time'];

// Sales rep leaderboard.
router.get('/leaderboard', requirePermission('reports.leaderboard'), async (req, res, next) => {
  try {
    const period = LEADERBOARD_PERIODS.includes(req.query.period) ? req.query.period : 'all_time';
    const { from, to } = periodRange(period, lagosToday());
    const projectId = req.query.project_id || null;
    if (projectId && !UUID_RE.test(projectId)) {
      return res.status(400).json({ error: 'project_id must be a valid id.' });
    }
    const rows = await commissionService.leaderboard(req.orgId, { from, to, projectId });
    res.json({ period, rows });
  } catch (e) { next(e); }
});

// SECTION 18 — buyer satisfaction survey averages + recent comments.
router.get('/satisfaction', requirePermission('reports.satisfaction'), async (req, res, next) => {
  try {
    res.json(await satisfactionSurvey.summary(req.orgId));
  } catch (e) { next(e); }
});

// ── Custom report builder ───────────────────────────────────────────────────
// One row per non-cancelled reservation, since half the available fields
// (unit, project, reservation date, sales rep) are reservation-level, not
// buyer-level — a buyer with two live reservations legitimately appears
// twice, once per unit they hold, the same way EXPORTS.schedule above does.
//
// Kept as a plain object of [label, accessor] pairs, same shape toCsv's
// `columns` argument already expects everywhere else in this file, so a
// field chosen by the caller maps straight onto a CSV column with no
// translation step in between.
function scheduleFigures(reservation, ledger, lastPaymentDate) {
  // The money columns are financeFigures' ledger for this reservation: the same numbers
  // as Payments and Reports. Total paid includes any credit not yet used by an installment.
  const nextDue = (ledger?.open_rows || []).reduce((min, row) => (!min || row.due_date < min ? row.due_date : min), null);
  return {
    contracted: toNaira(ledger?.contracted || 0),
    paid: toNaira((ledger?.collected || 0) + (ledger?.credit || 0)),
    balance: toNaira(ledger?.outstanding || 0),
    overdue: toNaira(ledger?.overdue || 0),
    lastPaymentDate: lastPaymentDate || null,
    nextDueDate: nextDue,
  };
}

const CUSTOM_REPORT_FIELDS = {
  buyer_name: ['Buyer name', (r) => r.re_customers?.full_name || ''],
  email: ['Email', (r) => r.re_customers?.email || ''],
  phone: ['Phone', (r) => r.re_customers?.phone || ''],
  unit_number: ['Unit number', (r) => r.re_units?.unit_number || ''],
  project_name: ['Project name', (r) => r.re_units?.re_projects?.name || ''],
  total_contracted: ['Total contracted', (r) => r.__figures.contracted],
  total_paid: ['Total paid', (r) => r.__figures.paid],
  balance: ['Balance', (r) => r.__figures.balance],
  overdue_amount: ['Overdue amount', (r) => r.__figures.overdue],
  // Outright sales only (blank for an installment plan): Awaiting payment / Part paid / Paid /
  // Past pay-by date — the same labels as the buyer drawer, the list and the dashboard.
  payment_status: ['Outright status', (r) => r.__outright?.label || ''],
  // The Payment Stress category (attached to each row before the CSV is built:
  // `r.__stress`), not the 0-100 credit score. Insufficient Data carries the overdue
  // fact, as everywhere else it appears. Blank = not assessed (no fresh snapshot).
  payment_stress: ['Payment stress', (r) => stressCell(r.__stress)],
  sales_rep_name: ['Sales rep name', (r) => r.re_sales_reps?.users?.full_name || ''],
  reservation_date: ['Reservation date', (r) => String(r.reserved_at || '').slice(0, 10)],
  last_payment_date: ['Last payment date', (r) => r.__figures.lastPaymentDate || ''],
  next_due_date: ['Next due date', (r) => r.__figures.nextDueDate || ''],
  escalation_stage: ['Escalation stage', (r) => r.escalation_stage || 'none'],
  referral_code: ['Referral code', (r) => r.re_customers?.referral_code || ''],
};

// Pure — which of the requested field ids are real, in the order given (a
// caller re-ordering their checkbox list re-orders the CSV, rather than the
// registry's own key order winning silently). Exported so the "at least one
// valid field" rule is assertable offline.
function buildCustomReportColumns(fieldsParam) {
  // 'credit_score' was this report's rating field until the Payment Stress category
  // replaced it. A saved link or script that still asks for it gets the category
  // column instead (never the credit score), so it does not start returning 400.
  const requested = String(fieldsParam || '').split(',').map((f) => f.trim()).filter(Boolean)
    .map((f) => (f === 'credit_score' ? 'payment_stress' : f));
  const unique = requested.filter((f, i) => requested.indexOf(f) === i);
  return unique.filter((f) => Object.prototype.hasOwnProperty.call(CUSTOM_REPORT_FIELDS, f)).map((f) => CUSTOM_REPORT_FIELDS[f]);
}

// Every live reservation the custom export covers — all of them (utils/paging.js,
// audit C1-H3), newest first as before.
async function loadCustomReportRows(orgId) {
  const rows = await readAllRows(() => supabaseAdmin
    .from('re_reservations')
    .select(`
      id, status, property_type, reserved_at, escalation_stage,
      customer_id,
      re_customers(full_name, email, phone, referral_code),
      re_units(unit_number, list_price, re_projects(name)),
      re_sales_reps(users(full_name)),
      re_installment_plans(
        status, total_amount,
        re_installment_schedule(status, amount_due, due_date, paid_at)
      )`)
    .eq('organization_id', orgId)
    .neq('status', 'cancelled'));
  return orderRows(rows, 'reserved_at', { ascending: false });
}

router.get('/custom-export', exportLimiter, requirePermission('reports.customExport'), requireFeature('exports'), async (req, res, next) => {
  try {
    const columns = buildCustomReportColumns(req.query.fields);
    if (!columns.length) {
      return res.status(400).json({
        error: 'No valid fields given. Choose at least one of: ' + Object.keys(CUSTOM_REPORT_FIELDS).join(', '),
      });
    }

    const data = await loadCustomReportRows(req.orgId);

    const wantsStress = String(req.query.fields || '').split(',').some((f) => ['payment_stress', 'credit_score'].includes(f.trim()));
    const stress = wantsStress ? await stressByCustomer(req, (data || []).map((r) => r.customer_id).filter(Boolean)) : new Map();
    const wantsOutright = String(req.query.fields || '').split(',').some((f) => f.trim() === 'payment_status');
    const outrightStatuses = wantsOutright ? await outrightSale.statusesFor(req.orgId, (data || []).filter(isOutright)) : new Map();
    const book = await finance.loadBook(req.orgId);
    const ledgers = new Map(book.rows.map((row) => [row.reservation_id, row]));
    const lastPaid = new Map();
    for (const c of book.cash) {
      if (!c.reservation_id) continue;
      const day = c.date || 'Date unknown';
      const prev = lastPaid.get(c.reservation_id);
      if (!prev || prev === 'Date unknown' || (c.date && c.date > prev)) lastPaid.set(c.reservation_id, day);
    }
    const rows = (data || []).map((r) => ({
      ...r, __figures: scheduleFigures(r, ledgers.get(r.id), lastPaid.get(r.id)), __stress: stress.get(r.customer_id) || null, __outright: outrightStatuses.get(r.id) || null,
    }));
    const stamp = new Date().toISOString().slice(0, 10);

    audit(req, {
      action: 'data.exported',
      entityType: 're_org_settings',
      summary: `Exported ${rows.length} row(s) to a custom report (${columns.length} field(s))`,
      metadata: { fields: req.query.fields, rows: rows.length },
    });

    res
      .type('text/csv; charset=utf-8')
      .attachment(`archta-custom-report-${stamp}.csv`)
      .send(toCsv(columns, rows));
  } catch (e) { next(e); }
});

// ── Payment heatmap ──────────────────────────────────────────────────────────
// Which day OF THE MONTH buyers actually pay on, aggregated across every
// month this workspace has ever collected on — not a real calendar (day 15
// falls on a different weekday every month, so there is no single weekday to
// anchor a specific day-of-month bucket to). The frontend lays this out as a
// 7-wide grid in day order for a calendar-like read, without claiming any
// particular day fell on a particular weekday.
function bucketPaymentsByDayOfMonth(payments) {
  const days = Array.from({ length: 31 }, (_, i) => ({ day: i + 1, amount: 0, count: 0 }));
  for (const payment of payments || []) {
    // A payment whose date is unknown says nothing about which day buyers pay on.
    if (!payment.paid_at || isUndated(payment)) continue;
    const dayOfMonth = Number(lagosDateOf(payment.paid_at).slice(8, 10));
    if (dayOfMonth >= 1 && dayOfMonth <= 31) {
      const bucket = days[dayOfMonth - 1];
      bucket.amount = round2(bucket.amount + Number(payment.amount || 0));
      bucket.count += 1;
    }
  }
  return days;
}

router.get('/payment-heatmap', requirePermission('reports.heatmap'), async (req, res, next) => {
  try {
    const projectId = req.query.project_id || null;
    if (projectId && !UUID_RE.test(projectId)) {
      return res.status(400).json({ error: 'project_id must be a valid id.' });
    }

    let query = supabaseAdmin
      .from('re_payments')
      .select(projectId
        ? 'amount, paid_at, re_installment_schedule!inner(re_installment_plans!inner(re_reservations!inner(re_units!inner(project_id))))'
        : 'amount, paid_at')
      .eq('organization_id', req.orgId)
      .is('voided_at', null)
      .is('reallocated_from_payment_id', null);
    if (projectId) {
      query = query.eq('re_installment_schedule.re_installment_plans.re_reservations.re_units.project_id', projectId);
    }
    const { data, error } = await query;
    if (error) throw error;

    const days = bucketPaymentsByDayOfMonth(data);
    res.json({ days, max_amount: days.reduce((max, d) => Math.max(max, d.amount), 0) });
  } catch (e) { next(e); }
});

// ── Export ─────────────────────────────────────────────────────────────────
// "Can I get my data out?" is a question a developer asks before they trust a
// system with their buyer list, and the honest answer has to be a button rather
// than a support request. It is also the only backup they control: if this
// service or its Supabase project goes away, these three files are their book.
//
// Streamed as a real file download with Content-Disposition, so it lands in the
// Downloads folder and opens in Excel rather than rendering as text in a tab.
const EXPORTS = {
  customers: {
    filename: 'buyers',
    // SECTION 4 — "Export selected" on the Buyers screen's bulk action bar
    // reuses this exact export, scoped with `ids` rather than growing a
    // second, near-identical loader: the columns and the data shape must
    // stay in lockstep with the unfiltered "Export buyers" button, and a
    // second copy is the one that drifts.
    // Every export reads through readAllRows (utils/paging.js): all the rows, not
    // the first "Max rows" PostgREST hands back (audit C1-H3), then the order the
    // file has always had.
    async load(orgId, params = {}) {
      const ids = params.ids ? String(params.ids).split(',').map((id) => id.trim()).filter(Boolean) : [];
      const rows = await readAllRows(() => {
        let query = supabaseAdmin
          .from('re_customers')
          .select(`
            id, full_name, phone, email, source, created_at,
            re_reservations(
              status,
              re_units(unit_number, bedrooms, bathrooms, parking_spaces, floor_level, furnishing_status, re_projects(name))
            )`)
          .eq('organization_id', orgId);
        if (ids.length) query = query.in('id', ids);
        return query;
      });
      return orderRows(rows, 'full_name');
    },
    columns: [
      ['Full name', 'full_name'],
      ['Phone', 'phone'],
      ['Email', 'email'],
      ['Source', 'source'],
      ['Added', (r) => String(r.created_at || '').slice(0, 10)],
      // The Payment Stress category (attached by the route, `__stress`), the same
      // one the Buyers screen shows. It replaced the 0-100 credit score here: a
      // spreadsheet and the screen must not rate the same buyer two ways.
      ['Payment stress', (r) => stressCell(r.__stress)],
      // SECTION 6 — the unit behind whichever of this buyer's reservations
      // is not cancelled, falling back to the first one at all so a buyer
      // whose only reservation was cancelled still shows what they once
      // held rather than a blank row.
      ['Project', (r) => primaryUnit(r)?.re_projects?.name || ''],
      ['Unit', (r) => primaryUnit(r)?.unit_number || ''],
      ['Bedrooms', (r) => primaryUnit(r)?.bedrooms ?? ''],
      ['Bathrooms', (r) => primaryUnit(r)?.bathrooms ?? ''],
      ['Parking', (r) => primaryUnit(r)?.parking_spaces ?? ''],
      ['Floor level', (r) => primaryUnit(r)?.floor_level ?? ''],
      ['Furnishing', (r) => primaryUnit(r)?.furnishing_status || ''],
    ],
  },

  payments: {
    filename: 'payments',
    async load(orgId) {
      const rows = await readAllRows(() => supabaseAdmin
        .from('re_payments')
        .select(`
          id, amount, method, paystack_reference, paid_at, overpayment, reallocated_from_payment_id,
          re_installment_schedule(
            installment_number, due_date, amount_due,
            re_installment_plans(
              number_of_installments,
              re_reservations(
                re_customers(full_name, phone),
                re_units(unit_number, re_projects(name))
              )
            )
          )`)
        .eq('organization_id', orgId));
      return orderRows(rows, 'paid_at', { ascending: false });
    },
    columns: [
      ['Date paid', (r) => (isUndated(r) ? 'Date unknown' : lagosDateOf(r.paid_at) || '')],
      ['Buyer', (r) => reservationOf(r)?.re_customers?.full_name || ''],
      ['Phone', (r) => reservationOf(r)?.re_customers?.phone || ''],
      ['Project', (r) => reservationOf(r)?.re_units?.re_projects?.name || ''],
      ['Unit', (r) => reservationOf(r)?.re_units?.unit_number || ''],
      ['Installment', (r) => {
        const s = r.re_installment_schedule;
        return s ? `${s.installment_number} of ${s.re_installment_plans?.number_of_installments || '?'}` : '';
      }],
      ['Due date', (r) => r.re_installment_schedule?.due_date || ''],
      ['Amount due', (r) => r.re_installment_schedule?.amount_due ?? ''],
      ['Amount paid', 'amount'],
      // AUDIT FIX (F12) — a reallocated row (reallocated_from_payment_id set)
      // is the SAME credit moving onto a different installment, not new
      // money arriving — CLAUDE.md's own "every 'total paid' sum excludes
      // it rather than counting that money a second time" applies to
      // Overpayment here too, since that row can carry its own nonzero
      // overpayment (an overshoot onto the target installment) that would
      // otherwise double up against the original payment's own figure.
      ['Overpayment', (r) => (!r.reallocated_from_payment_id && Number(r.overpayment) > 0 ? r.overpayment : '')],
      // Moved credit repeats money already on the row it came from: said here, so
      // the column of amounts is not added up as money received.
      ['Method', (r) => (r.reallocated_from_payment_id ? 'moved credit (not new money)' : String(r.method || '').replace(/_/g, ' '))],
      ['Reference', 'paystack_reference'],
    ],
  },

  schedule: {
    filename: 'payment-schedule',
    async load(orgId) {
      const rows = await readAllRows(() => supabaseAdmin
        .from('re_installment_schedule')
        .select(`
          id, installment_number, due_date, amount_due, status, paid_at,
          re_installment_plans!inner(
            total_amount, number_of_installments,
            re_reservations!inner(
              status, escalation_stage,
              re_customers(full_name, phone),
              re_units(unit_number, re_projects(name))
            )
          )`)
        .eq('organization_id', orgId));
      return orderRows(rows, 'due_date');
    },
    columns: [
      ['Buyer', (r) => r.re_installment_plans?.re_reservations?.re_customers?.full_name || ''],
      ['Phone', (r) => r.re_installment_plans?.re_reservations?.re_customers?.phone || ''],
      ['Project', (r) => r.re_installment_plans?.re_reservations?.re_units?.re_projects?.name || ''],
      ['Unit', (r) => r.re_installment_plans?.re_reservations?.re_units?.unit_number || ''],
      ['Plan total', (r) => r.re_installment_plans?.total_amount ?? ''],
      ['Installment', (r) => `${r.installment_number} of ${r.re_installment_plans?.number_of_installments || '?'}`],
      ['Due date', 'due_date'],
      ['Amount due', 'amount_due'],
      ['Status', 'status'],
      ['Paid at', (r) => (r.status === 'paid' && (!r.paid_at || isUndated(r)) ? 'Date unknown' : String(r.paid_at || '').slice(0, 10))],
      ['Escalation', (r) => r.re_installment_plans?.re_reservations?.escalation_stage || ''],
    ],
  },

  // TASK 3 AUDIT FIX (Important #11) — the six newer feature areas had no
  // export coverage at all: a compliance request for "everything about
  // this workspace" silently missed hardship, legal, financing, handover/
  // snagging, contractor and community data. `permission` on a spec is an
  // ADDITIONAL gate the route below checks beyond reports.export — these
  // six read data whose OWN reading permission (hardship.review, legal.read,
  // etc.) is not uniformly DIRECTORS-level the way reports.export itself is
  // (contractors.manage is OWNER only), so exporting must not grant access
  // wider than the feature's own screen already does.
  hardship: {
    filename: 'hardship-requests',
    permission: 'hardship.review',
    async load(orgId) {
      const rows = await readAllRows(() => supabaseAdmin
        .from('re_hardship_requests')
        .select(`
          id, status, pause_months, reason, requested_by_portal, reviewed_at, applied_at, created_at,
          re_customers(full_name, phone),
          re_reservations(re_units(unit_number, re_projects(name)))
        `)
        .eq('organization_id', orgId));
      return orderRows(rows, 'created_at', { ascending: false });
    },
    columns: [
      ['Buyer', (r) => r.re_customers?.full_name || ''],
      ['Phone', (r) => r.re_customers?.phone || ''],
      ['Project', (r) => r.re_reservations?.re_units?.re_projects?.name || ''],
      ['Unit', (r) => r.re_reservations?.re_units?.unit_number || ''],
      ['Status', 'status'],
      ['Pause (months)', 'pause_months'],
      ['Reason', 'reason'],
      ['Requested from portal', (r) => (r.requested_by_portal ? 'Yes' : 'No')],
      ['Reviewed at', (r) => String(r.reviewed_at || '').slice(0, 10)],
      ['Applied at', (r) => String(r.applied_at || '').slice(0, 10)],
      ['Requested at', (r) => String(r.created_at || '').slice(0, 10)],
    ],
  },

  legal_cases: {
    filename: 'legal-cases',
    permission: 'legal.read',
    async load(orgId) {
      const rows = await readAllRows(() => supabaseAdmin
        .from('re_legal_cases')
        .select(`
          id, status, lawyer_name, lawyer_phone, demand_letter_sent_at,
          settlement_amount, settlement_date, notes, created_at,
          re_customers(full_name, phone),
          re_reservations(re_units(unit_number, re_projects(name)))
        `)
        .eq('organization_id', orgId));
      return orderRows(rows, 'created_at', { ascending: false });
    },
    columns: [
      ['Buyer', (r) => r.re_customers?.full_name || ''],
      ['Phone', (r) => r.re_customers?.phone || ''],
      ['Project', (r) => r.re_reservations?.re_units?.re_projects?.name || ''],
      ['Unit', (r) => r.re_reservations?.re_units?.unit_number || ''],
      ['Status', 'status'],
      ['Lawyer', (r) => r.lawyer_name || ''],
      ['Lawyer phone', (r) => r.lawyer_phone || ''],
      ['Demand letter sent', (r) => String(r.demand_letter_sent_at || '').slice(0, 10)],
      ['Settlement amount', (r) => r.settlement_amount ?? ''],
      ['Settlement date', (r) => r.settlement_date || ''],
      ['Notes', (r) => r.notes || ''],
      ['Opened at', (r) => String(r.created_at || '').slice(0, 10)],
    ],
  },

  financing_requests: {
    filename: 'financing-requests',
    permission: 'financing.read',
    async load(orgId) {
      const rows = await readAllRows(() => supabaseAdmin
        .from('re_financing_requests')
        .select(`
          id, bank_name, amount_requested, status, submitted_at, bank_reference, notes, created_at,
          re_customers(full_name, phone),
          re_reservations(re_units(unit_number, re_projects(name)))
        `)
        .eq('organization_id', orgId));
      return orderRows(rows, 'created_at', { ascending: false });
    },
    columns: [
      ['Buyer', (r) => r.re_customers?.full_name || ''],
      ['Phone', (r) => r.re_customers?.phone || ''],
      ['Project', (r) => r.re_reservations?.re_units?.re_projects?.name || ''],
      ['Unit', (r) => r.re_reservations?.re_units?.unit_number || ''],
      ['Bank', 'bank_name'],
      ['Amount requested', 'amount_requested'],
      ['Status', 'status'],
      ['Bank reference', (r) => r.bank_reference || ''],
      ['Submitted at', (r) => String(r.submitted_at || '').slice(0, 10)],
      ['Notes', (r) => r.notes || ''],
      ['Requested at', (r) => String(r.created_at || '').slice(0, 10)],
    ],
  },

  handover: {
    filename: 'handover-checklists',
    permission: 'handover.manage',
    async load(orgId) {
      const rows = await readAllRows(() => supabaseAdmin
        .from('re_handover_checklists')
        .select(`
          id, status, handover_date, keys_handed, created_at,
          re_reservations(re_customers(full_name, phone), re_units(unit_number, re_projects(name))),
          re_snagging_items(status)
        `)
        .eq('organization_id', orgId));
      return orderRows(rows, 'created_at', { ascending: false });
    },
    columns: [
      ['Buyer', (r) => r.re_reservations?.re_customers?.full_name || ''],
      ['Phone', (r) => r.re_reservations?.re_customers?.phone || ''],
      ['Project', (r) => r.re_reservations?.re_units?.re_projects?.name || ''],
      ['Unit', (r) => r.re_reservations?.re_units?.unit_number || ''],
      ['Status', 'status'],
      ['Handover date', (r) => r.handover_date || ''],
      ['Keys handed', (r) => (r.keys_handed ? 'Yes' : 'No')],
      ['Snagging items', (r) => (r.re_snagging_items || []).length],
      ['Snagging items open', (r) => (r.re_snagging_items || []).filter((s) => s.status === 'open').length],
      ['Created at', (r) => String(r.created_at || '').slice(0, 10)],
    ],
  },

  contractor_payments: {
    filename: 'contractor-payments',
    permission: 'contractors.manage',
    async load(orgId) {
      const rows = await readAllRows(() => supabaseAdmin
        .from('re_contractor_payments')
        .select(`
          id, amount, due_date, paid_date, status, description, created_at,
          re_contractors(name, type),
          re_projects(name)
        `)
        .eq('organization_id', orgId));
      return orderRows(rows, 'due_date', { ascending: false });
    },
    columns: [
      ['Contractor', (r) => r.re_contractors?.name || ''],
      ['Trade', (r) => r.re_contractors?.type || ''],
      ['Project', (r) => r.re_projects?.name || ''],
      ['Amount', 'amount'],
      ['Due date', 'due_date'],
      ['Paid date', (r) => r.paid_date || ''],
      ['Status', 'status'],
      ['Description', (r) => r.description || ''],
      ['Created at', (r) => String(r.created_at || '').slice(0, 10)],
    ],
  },

  community: {
    filename: 'community-posts',
    permission: 'community.moderate',
    async load(orgId) {
      const rows = await readAllRows(() => supabaseAdmin
        .from('re_community_posts')
        .select(`
          id, content, pinned, moderated, created_at,
          re_customers(full_name),
          re_projects(name),
          re_community_replies(id, deleted_at)
        `)
        .eq('organization_id', orgId));
      return orderRows(rows, 'created_at', { ascending: false });
    },
    columns: [
      ['Author', (r) => r.re_customers?.full_name || ''],
      ['Project', (r) => r.re_projects?.name || ''],
      ['Content', 'content'],
      ['Pinned', (r) => (r.pinned ? 'Yes' : 'No')],
      ['Moderated', (r) => (r.moderated ? 'Yes' : 'No')],
      // AUDIT FIX (D6) — posts are filtered by the SOFT_DELETABLE registry
      // (orgContext.js) since this query's top-level .from() is
      // re_community_posts, but an EMBEDDED resource is never auto-filtered
      // (CLAUDE.md's "Nothing is ever deleted" section) — so a reply count
      // needs its own explicit exclusion here rather than trusting the embed.
      ['Replies', (r) => (r.re_community_replies || []).filter((reply) => !reply.deleted_at).length],
      ['Posted at', (r) => String(r.created_at || '').slice(0, 10)],
    ],
  },
};

const reservationOf = (payment) =>
  payment.re_installment_schedule?.re_installment_plans?.re_reservations;

// SECTION 6 — one unit to show per buyer row on the customers export. A
// buyer with more than one reservation shows their live one; cancelled is
// the fallback, not the default, so a currently-active allocation always
// wins over history.
function primaryUnit(customer) {
  const reservations = Array.isArray(customer.re_reservations)
    ? customer.re_reservations
    : [customer.re_reservations].filter(Boolean);
  const live = reservations.find((r) => r.status !== 'cancelled') || reservations[0];
  return live?.re_units || null;
}

router.get('/export/:kind', exportLimiter, requirePermission('reports.export'), requireFeature('exports'), async (req, res, next) => {
  try {
    const spec = EXPORTS[req.params.kind];
    if (!spec) {
      return res.status(404).json({
        error: `Nothing to export called "${req.params.kind}". Try: ${Object.keys(EXPORTS).join(', ')}`,
      });
    }
    // TASK 3 AUDIT FIX (Important #11) — some export kinds read data whose
    // own permission is narrower than reports.export itself (e.g.
    // contractors.manage is owner-only; reports.export is DIRECTORS) —
    // checked here, per kind, rather than only at the router.get gate above,
    // exactly the "depends on the request, not just the path" pattern
    // src/middleware/rbac.js's own comment describes assertPermission for.
    if (spec.permission && !assertPermission(req, res, spec.permission)) return;

    const rows = await spec.load(req.orgId, req.query);
    if (req.params.kind === 'customers') {
      const stress = await stressByCustomer(req, rows.map((r) => r.id));
      for (const row of rows) row.__stress = stress.get(row.id) || null;
    }
    const stamp = new Date().toISOString().slice(0, 10);

    audit(req, {
      action: 'data.exported',
      entityType: 're_org_settings',
      summary: `Exported ${rows.length} ${req.params.kind} rows to CSV`,
      metadata: { kind: req.params.kind, rows: rows.length },
    });

    res
      .type('text/csv; charset=utf-8')
      .attachment(`archta-${spec.filename}-${stamp}.csv`)
      .send(toCsv(spec.columns, rows));
  } catch (e) { next(e); }
});

// ── PROMPT 7 — Financial Reconciliation ────────────────────────────────────
// Owner-only (reports.reconciliation, permissions.js) — see that key's own
// comment for why. period_start/period_end default to the current calendar
// month so the button on the Reconciliation tab works with no form at all;
// either can still be overridden in the request body for a past period.
router.post('/reconciliation/run', reconciliationLimiter, requirePermission('reports.reconciliation'), async (req, res, next) => {
  try {
    const today = lagosToday();
    const periodStart = req.body?.period_start || `${today.slice(0, 7)}-01`;
    const periodEnd = req.body?.period_end || today;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(periodStart) || !/^\d{4}-\d{2}-\d{2}$/.test(periodEnd)) {
      return res.status(400).json({ error: 'period_start and period_end must be YYYY-MM-DD dates' });
    }
    if (periodStart > periodEnd) return res.status(400).json({ error: 'period_start must not be after period_end' });

    const run = await reconciliation.runPaystackReconciliation(req.orgId, { periodStart, periodEnd });

    audit(req, {
      action: 'reconciliation.run',
      entityType: 're_reconciliation_runs',
      entityId: run.id,
      summary: `Paystack reconciliation for ${periodStart} to ${periodEnd}: ${run.matched_count} matched, ${run.unmatched_count} unmatched`,
      metadata: { provider: 'paystack', period_start: periodStart, period_end: periodEnd, status: run.status },
    });

    res.status(201).json(run);
  } catch (e) { next(e); }
});

// Manual bank-transfer reconciliation — a CSV pasted/uploaded from the
// browser (plain text in the JSON body, same convention routes/imports.js
// already uses, not multipart), matched by amount + date since a raw bank
// statement carries no reference Archta ever generated.
router.post('/reconciliation/bank-transfer', reconciliationLimiter, requirePermission('reports.reconciliation'), async (req, res, next) => {
  try {
    const csv = req.body?.csv;
    if (!csv) return res.status(400).json({ error: 'csv is required' });

    const run = await reconciliation.runBankTransferReconciliation(req.orgId, csv);

    audit(req, {
      action: 'reconciliation.run',
      entityType: 're_reconciliation_runs',
      entityId: run.id,
      summary: `Bank-transfer reconciliation for ${run.period_start} to ${run.period_end}: ${run.matched_count} matched, ${run.unmatched_count} unmatched`,
      metadata: { provider: 'bank_transfer', period_start: run.period_start, period_end: run.period_end, status: run.status },
    });

    res.status(201).json(run);
  } catch (e) { next(e); }
});

router.get('/reconciliation/runs', requirePermission('reports.reconciliation'), async (req, res, next) => {
  try {
    res.json(await reconciliation.listRuns(req.orgId));
  } catch (e) { next(e); }
});

router.get('/reconciliation/runs/:id', requirePermission('reports.reconciliation'), async (req, res, next) => {
  try {
    if (!UUID_RE.test(req.params.id)) return res.status(400).json({ error: 'Invalid id' });
    const run = await reconciliation.getRun(req.orgId, req.params.id);
    if (!run) return res.status(404).json({ error: 'Reconciliation run not found' });
    res.json(run);
  } catch (e) { next(e); }
});

module.exports = router;
// Pure helpers, attached to the exported router for the offline test suite —
// same pattern audit.js uses for redactFinancialAuditRows.
module.exports.periodRange = periodRange;
module.exports.buildCustomReportColumns = buildCustomReportColumns;
module.exports.bucketPaymentsByDayOfMonth = bucketPaymentsByDayOfMonth;
module.exports.CUSTOM_REPORT_FIELDS = CUSTOM_REPORT_FIELDS;
module.exports.EXPORTS = EXPORTS;
module.exports.loadCustomReportRows = loadCustomReportRows;
