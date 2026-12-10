const express = require('express');
const { supabaseAdmin } = require('../middleware/orgContext');
const { can, requirePermission, isOwnRecordsOnly, salesRepIdsFor, MATCHES_NOTHING } = require('../middleware/rbac');
const { lagosToday, overdueThroughDate, isOpenPastDue, isLiveReceivable, summarizeOverdue, summarizeOverdueBy } = require('../services/overdueService');
const { describeStage, isAtRisk } = require('../services/escalationService');
const projectHealth = require('../services/projectHealthService');
const paymentStress = require('../services/paymentStressService');
const onboarding = require('../services/onboardingService');
const escrowService = require('../services/escrowService');
const simpleImport = require('../services/simpleImportService');
const { lagosDayStartInstant } = require('../utils/lagosTime');
const router = express.Router();

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Documentation's dashboard answers one question — what still needs doing on
// paper — and none of the financial ones the other roles' KPIs are built
// from, so it is its own small query rather than a stripped-down copy of the
// full one below.
async function documentationDashboard(req) {
  const { data, error } = await supabaseAdmin
    .from('re_documents')
    .select('doc_type, status')
    .eq('organization_id', req.orgId);
  if (error) throw error;

  const rows = data || [];
  const count = (pred) => rows.filter(pred).length;

  return {
    role: 'documentation',
    pending_letters: count((r) => r.doc_type === 'allocation_letter' && r.status === 'pending'),
    unsigned_deeds: count((r) => r.doc_type === 'deed_of_assignment' && r.status !== 'signed'),
    by_status: {
      pending: count((r) => r.status === 'pending'),
      generated: count((r) => r.status === 'generated'),
      sent: count((r) => r.status === 'sent'),
      signed: count((r) => r.status === 'signed'),
    },
  };
}

// Every live (not voided) payment applied to the given installments. Chunked
// because a long id list overflows the request URL, and paged because a chunk
// can hold more rows than one response returns — a silent truncation here would
// overstate what is owed.
async function livePaymentsFor(orgId, scheduleIds) {
  const ids = [...new Set(scheduleIds.filter(Boolean))];
  const out = [];
  for (let i = 0; i < ids.length; i += 100) {
    const chunk = ids.slice(i, i + 100);
    out.push(...await simpleImport.fetchAllPages((from, to) => supabaseAdmin
      .from('re_payments').select('id, schedule_id, amount')
      .eq('organization_id', orgId).is('voided_at', null).in('schedule_id', chunk)
      .order('id').range(from, to)));
  }
  return out;
}

// One endpoint, one fetch, the whole dashboard. The CEO screen is the product's
// daily habit — it should never be five spinners.
//
// `?project_id=` scopes everything below to a single development. A developer
// running Lekki Gardens, Abuja Hills and Port Harcourt Terrace sees one
// combined "collected this month" without it, and cannot tell which of the
// three has the problem — which is the only thing they wanted to know when
// they opened the page.
//
// CONTENT, NOT THE ROUTE, IS WHAT CHANGES BY ROLE — every authenticated role
// may open this endpoint (requirePermission('dashboard.read') is ALL), and
// what comes back is what the role definitions actually describe: Owner and
// Sales Director get the full executive picture; Collections gets the
// overdue-focused numbers and no brief; a Sales Executive gets those same
// numbers narrowed to their own book; Documentation gets none of it and a
// document-status summary instead (see documentationDashboard above).
router.get('/', requirePermission('dashboard.read'), async (req, res, next) => {
  try {
    if (req.orgRole === 'documentation') {
      return res.json(await documentationDashboard(req));
    }

    const orgId = req.orgId;
    const projectId = req.query.project_id || null;
    if (projectId && !UUID_RE.test(projectId)) {
      return res.status(400).json({ error: 'project_id must be a valid id.' });
    }
    const today = lagosToday();
    const monthStart = today.slice(0, 8) + '01';
    // The instant the Lagos month BEGINS, for the paid_at filter below. A bare
    // 'YYYY-MM-01' is read by Postgres as midnight UTC (= 01:00 Lagos), which
    // dropped any payment made in the first hour of the Lagos month.
    const monthStartInstant = lagosDayStartInstant(monthStart);
    const in7 = new Date(Date.parse(today) + 7 * 86_400_000).toISOString().slice(0, 10);
    const ownOnly = isOwnRecordsOnly(req.orgRole);
    const repIds = ownOnly ? await salesRepIdsFor(req) : null;

    // Scoping money to a project, and splitting it into sales vs rental
    // income, both mean walking payment → schedule → plan → reservation →
    // unit → project. That join used to be built only when a project was
    // actually selected; property_type now needs it every time, so the
    // unscoped path pays that one join cost unconditionally.
    let paymentsQuery = supabaseAdmin.from('re_payments')
      .select('amount, re_installment_schedule!inner(re_installment_plans!inner(re_reservations!inner(property_type, sales_rep_id, re_units!inner(project_id))))')
      .eq('organization_id', orgId)
      .gte('paid_at', monthStartInstant)
      .is('voided_at', null);

    let scheduleQuery = supabaseAdmin.from('re_installment_schedule')
      .select((projectId || ownOnly)
        ? 'id, amount_due, due_date, status, re_installment_plans!inner(status, re_reservations!inner(status, sales_rep_id, re_units!inner(project_id)))'
        : 'id, amount_due, due_date, status, re_installment_plans(status, re_reservations(status))')
      .eq('organization_id', orgId)
      .in('status', ['pending', 'overdue']);

    let unitsQuery = supabaseAdmin.from('re_units')
      .select('status').eq('organization_id', orgId);

    if (projectId) {
      paymentsQuery = paymentsQuery.eq(
        're_installment_schedule.re_installment_plans.re_reservations.re_units.project_id', projectId);
      scheduleQuery = scheduleQuery.eq(
        're_installment_plans.re_reservations.re_units.project_id', projectId);
      unitsQuery = unitsQuery.eq('project_id', projectId);
    }

    // A Sales Executive's dashboard is their own book, not the company's —
    // same sales_rep_id join every other own-records filter in this product
    // uses, applied at the query level rather than filtered out in JS.
    if (ownOnly) {
      const ids = repIds.length ? repIds : [MATCHES_NOTHING];
      paymentsQuery = paymentsQuery.in(
        're_installment_schedule.re_installment_plans.re_reservations.sales_rep_id', ids);
      scheduleQuery = scheduleQuery.in(
        're_installment_plans.re_reservations.sales_rep_id', ids);
    }

    const [payments, schedule, units, tasks, brief, projects, escrowFootnote] = await Promise.all([
      paymentsQuery,
      scheduleQuery,
      unitsQuery,
      supabaseAdmin.from('re_tasks')
        .select('id, source').eq('organization_id', orgId).eq('status', 'open'),
      // The brief is brief.read — Owner/Sales Director, plus a Branch Manager
      // whose owner switched on reporting. Collections and a Sales Executive
      // get no strategic brief at all (their own narrower reasons are handled
      // below), so there is nothing to fetch for them.
      can(req, 'brief.read')
        ? supabaseAdmin.from('re_ai_briefs')
            .select('summary, payload, brief_date, generated_by').eq('organization_id', orgId)
            .order('brief_date', { ascending: false }).limit(1).maybeSingle()
        : Promise.resolve({ data: null, error: null }),
      // The project list travels with the dashboard so the filter control has
      // something to render without a second request on first paint.
      supabaseAdmin.from('re_projects')
        .select('id, name, location, status').eq('organization_id', orgId).order('name'),
      // Same scope as the figure it footnotes (project, and a Sales Executive's own
      // book). A failure here costs the footnote, never the dashboard.
      escrowService.escrowPosition(orgId, { projectId, repIds: ownOnly ? repIds : null, month: today.slice(0, 7) })
        .catch((err) => { console.warn('[dashboard] could not read escrow position:', err.message); return null; }),
    ]);

    for (const result of [payments, schedule, units, tasks, brief, projects]) {
      if (result.error) throw result.error;
    }

    // SECTION 15 — the "health score below 40" warning card, owner only.
    // Not part of the Promise.all above: it is its own multi-query read
    // (projectHealthService.criticalProjects), not a single supabaseAdmin
    // call the generic error-check loop just above could validate the
    // same way.
    const criticalProjects = can(req, 'projectHealth.read')
      ? await projectHealth.criticalProjects(orgId).catch((err) => {
          console.warn('[dashboard] could not load critical projects:', err.message);
          return [];
        })
      : [];

    const scheduleRows = schedule.data || [];
    // The Overdue tile is the forecast's overdue figure — same function
    // (overdueService.summarizeOverdue), so part-payments are subtracted and a
    // 'pending' row past the 6pm cutoff counts before the sweep has marked it.
    const throughDate = overdueThroughDate();
    const pastDueRows = scheduleRows.filter((s) => {
      const plan = Array.isArray(s.re_installment_plans) ? s.re_installment_plans[0] : s.re_installment_plans;
      const resv = Array.isArray(plan?.re_reservations) ? plan.re_reservations[0] : plan?.re_reservations;
      return isLiveReceivable(plan?.status, resv?.status) && isOpenPastDue(s, throughDate);
    });
    const overdue = summarizeOverdue(pastDueRows, await livePaymentsFor(orgId, pastDueRows.map((s) => s.id)));
    const unitRows = units.data || [];
    const sum = (rows, key) => rows.reduce((total, row) => total + Number(row[key] || 0), 0);

    // A Sales Executive's tasks are their own — same test tasks.js's own list
    // applies: assigned to them directly, or tied to one of their reservations.
    let taskRows = tasks.data || [];
    if (ownOnly) {
      let ownReservationIds = [];
      if (repIds.length) {
        const { data: owned } = await supabaseAdmin
          .from('re_reservations').select('id')
          .eq('organization_id', orgId).in('sales_rep_id', repIds);
        ownReservationIds = (owned || []).map((r) => r.id);
      }
      const { data: mine } = await supabaseAdmin
        .from('re_tasks').select('id, source')
        .eq('organization_id', orgId).eq('status', 'open')
        .or([
          `assigned_to.eq.${req.userId}`,
          ownReservationIds.length ? `related_reservation_id.in.(${ownReservationIds.join(',')})` : null,
        ].filter(Boolean).join(','));
      taskRows = mine || [];
    }

    // Two revenue streams under one roof read as one number without this —
    // a developer running both a sales book and a rental portfolio cannot
    // otherwise tell whether this month's collections came from buyers
    // paying down installments or tenants paying rent.
    const paymentRows = payments.data || [];
    const isRentalPayment = (row) => row.re_installment_schedule
      ?.re_installment_plans?.re_reservations?.property_type === 'rental';
    const rentalPayments = paymentRows.filter(isRentalPayment);
    const salesPayments = paymentRows.filter((row) => !isRentalPayment(row));

    // FEATURE — outright sales. Same reasoning as the rental/sales split
    // just above, one level narrower: a developer selling both off-plan
    // installment units and outright units in the same project cannot tell
    // which of the two actually produced this month's number without it.
    const isOutrightPayment = (row) => row.re_installment_schedule
      ?.re_installment_plans?.re_reservations?.property_type === 'outright';
    const outrightPayments = salesPayments.filter(isOutrightPayment);
    const installmentPayments = salesPayments.filter((row) => !isOutrightPayment(row));

    // Design item 3 — the KPI tiles' own small trend line ("14 payments",
    // "9 installments") reads one of these counts, not a re-derived guess
    // on the frontend — each is free (the row array it counts is already
    // fetched to compute the KPI's own amount above).
    const dueNext7Rows = scheduleRows.filter((s) => s.status === 'pending' && s.due_date >= today && s.due_date <= in7);

    res.json({
      project_id: projectId,
      projects: projects.data || [],
      // Footnote to collected_this_month, never part of it: the matched share of this
      // month's collections that a custodian still holds, plus held money we cannot
      // tie to a recorded payment (shown, not deducted). Null when unreadable.
      escrow: escrowFootnote,
      collected_this_month: sum(paymentRows, 'amount'),
      collected_this_month_count: paymentRows.length,
      collected_sales_this_month: sum(salesPayments, 'amount'),
      collected_rental_this_month: sum(rentalPayments, 'amount'),
      collected_outright_this_month: sum(outrightPayments, 'amount'),
      collected_installment_this_month: sum(installmentPayments, 'amount'),
      outstanding_total: sum(scheduleRows, 'amount_due'),
      outstanding_count: scheduleRows.length,
      overdue: {
        count: overdue.count,
        amount: overdue.amount,
      },
      due_next_7_days: sum(dueNext7Rows, 'amount_due'),
      due_next_7_days_count: dueNext7Rows.length,
      units: {
        available: unitRows.filter((u) => u.status === 'available').length,
        reserved: unitRows.filter((u) => u.status === 'reserved').length,
        sold: unitRows.filter((u) => u.status === 'sold').length,
      },
      open_tasks: {
        total: taskRows.length,
        from_ai: taskRows.filter((t) => t.source === 'ai').length,
      },
      // The brief stays workspace-wide even with a project filter on: it is
      // written once a morning against the whole book, and quietly showing a
      // filtered version of it would misrepresent what the AI actually read.
      // null outright for anyone but Owner/Sales Director — see the query
      // above, which never fetches one for them.
      latest_brief: brief.data || null,
      // SECTION 15 — [] for anyone but the owner (see the query above,
      // which never fetches this for anyone else either).
      critical_projects: criticalProjects,
    });
  } catch (e) { next(e); }
});

// At-risk customers: any overdue installment at all, worst first — see
// escalationService.isAtRisk for why the threshold is 1, not 2.
// This is the list a sales manager actually works through in the morning.
// Owner, Sales Director and Collections only — a Sales Executive sees their
// own buyers' status on the buyer screen instead, and Documentation has no
// reason to see arrears at all.
router.get('/at-risk', requirePermission('atRisk.read'), async (req, res, next) => {
  try {
    const today = lagosToday();

    // Scoped by the schedule row's own organization_id rather than through the
    // join path — the column is denormalized so org filtering never depends on
    // a nested filter expression remaining correct.
    let query = supabaseAdmin
      .from('re_installment_schedule')
      .select(`
        id, amount_due, due_date, status,
        re_installment_plans!inner(
          re_reservations!inner(
            id, escalation_stage, property_type, default_risk_score,
            re_customers(id, full_name, phone, email),
            re_units(unit_number, project_id, re_projects(id, name))
          )
        )`)
      .eq('organization_id', req.orgId)
      .eq('status', 'overdue')
      // FEATURE — outright sales. A single lump-sum installment due
      // immediately is not the kind of "falling behind" this list exists to
      // surface — a buyer wiring a large one-off payment a few days late is
      // a normal outright close, not an at-risk pattern the aiBrief.js
      // escalation ladder was built to describe (see that file's own
      // exclusion of the same property_type from its overdue read).
      .neq('re_installment_plans.re_reservations.property_type', 'outright');

    if (req.query.project_id) {
      if (!UUID_RE.test(req.query.project_id)) {
        return res.status(400).json({ error: 'project_id must be a valid id.' });
      }
      query = query.eq('re_installment_plans.re_reservations.re_units.project_id', req.query.project_id);
    }

    const { data, error } = await query;
    if (error) throw error;

    const byCustomer = new Map();
    const rowsByCustomer = new Map(); // kept apart from the entry: entries are spread into the response
    for (const row of data || []) {
      const reservation = row.re_installment_plans?.re_reservations;
      const customer = reservation?.re_customers;
      if (!customer) continue;

      const entry = byCustomer.get(customer.id) || {
        customer,
        unit: reservation.re_units,
        reservation_id: reservation.id,
        escalation_stage: reservation.escalation_stage || 'none',
        // FEATURE — buyer default prediction. Carried straight through from
        // the stored value (defaultRiskService.recompute, run after every
        // payment) rather than computed fresh here — this list can be dozens
        // of rows and recomputing all five signals per row on every dashboard
        // load is the kind of cost this product avoids elsewhere too (see
        // projectHealthService's own daily-snapshot reasoning).
        default_risk_score: reservation.default_risk_score,
        overdue_count: 0,
        overdue_amount: 0,
        oldest_due: row.due_date,
        // Carried so the UI can offer "log a promise" against the specific
        // installment rather than making the rep go hunting for it.
        oldest_schedule_id: row.id,
        schedule_ids: [],
      };

      entry.overdue_count += 1;
      entry.schedule_ids.push(row.id);
      if (!rowsByCustomer.has(customer.id)) rowsByCustomer.set(customer.id, []);
      rowsByCustomer.get(customer.id).push({ ...row, customer_id: customer.id });
      if (row.due_date < entry.oldest_due) {
        entry.oldest_due = row.due_date;
        entry.oldest_schedule_id = row.id;
      }
      byCustomer.set(customer.id, entry);
    }

    const atRisk = [...byCustomer.values()].filter((c) => isAtRisk(c.overdue_count));

    // overdue_amount is overdueService's figure — what each buyer still owes
    // net of live part-payments, the same definition the Overdue tile and the
    // forecast use — not a gross sum of amount_due (a ₦120k part-payment on a
    // ₦400k installment used to read ₦400k here and ₦280k on the tile).
    const atRiskRows = atRisk.flatMap((c) => rowsByCustomer.get(c.customer.id) || []);
    const owedByCustomer = summarizeOverdueBy(
      atRiskRows,
      await livePaymentsFor(req.orgId, atRiskRows.map((r) => r.id)),
      (r) => r.customer_id,
    );
    for (const c of atRisk) c.overdue_amount = owedByCustomer.get(c.customer.id)?.amount ?? 0;

    // Promises turn "two months behind" into "two months behind AND broke a
    // promise on the 15th" — a different conversation, and it belongs on the
    // same card rather than on a screen nobody opens.
    const scheduleIds = atRisk.flatMap((c) => c.schedule_ids);
    const promiseBySchedule = new Map();
    if (scheduleIds.length) {
      const { data: promises } = await supabaseAdmin
        .from('re_payment_promises')
        .select('id, schedule_id, promised_date, promised_amount, status, spoke_to')
        .eq('organization_id', req.orgId)
        .in('schedule_id', scheduleIds)
        .in('status', ['open', 'broken']);
      for (const promise of promises || []) promiseBySchedule.set(promise.schedule_id, promise);
    }

    // The one Payment Stress category per buyer (it replaced the "default risk
    // high" tag). Never fails the list: an absent category reads "not assessed".
    let stressByCustomer = new Map();
    if (can(req, 'paymentStress.read')) {
      try {
        stressByCustomer = await paymentStress.getForCustomers(req.orgId, atRisk.map((c) => c.customer.id));
      } catch (err) {
        console.warn('[payment-stress] could not attach categories to At Risk:', err.message);
      }
    }

    res.json(atRisk
      .map((c) => {
        const promise = c.schedule_ids.map((id) => promiseBySchedule.get(id)).find(Boolean) || null;
        const stage = describeStage(c.escalation_stage);
        const stress = stressByCustomer.get(c.customer.id);
        return {
          ...c,
          payment_stress: stress ? { category: stress.category, label: stress.label, as_of: stress.as_of } : null,
          days_late: Math.max(0, Math.round((Date.parse(today) - Date.parse(c.oldest_due)) / 86_400_000)),
          promise,
          escalation: { stage: stage.key, label: stage.label, tone: stage.tone },
        };
      })
      // A broken promise outranks a bigger number. Somebody gave their word on
      // a date and did not keep it; that is the call to make first.
      .sort((a, b) => {
        const brokenDiff = Number(b.promise?.status === 'broken') - Number(a.promise?.status === 'broken');
        return brokenDiff || b.overdue_amount - a.overdue_amount;
      }));
  } catch (e) { next(e); }
});

// SECTION 23 — the workspace's own setup checklist, same permission gate as
// the main dashboard: every role that may see the dashboard may see how
// finished the workspace's own setup is.
router.get('/onboarding', requirePermission('dashboard.read'), async (req, res, next) => {
  try {
    res.json(await onboarding.checklist(req.orgId));
  } catch (e) { next(e); }
});

module.exports = router;
