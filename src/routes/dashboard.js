const express = require('express');
const { supabaseAdmin } = require('../middleware/orgContext');
const { can, requirePermission, isOwnRecordsOnly, salesRepIdsFor, MATCHES_NOTHING } = require('../middleware/rbac');
const { lagosToday, overdueThroughDate, isOpenPastDue, isLiveReceivable, summarizeOverdue, summarizeOverdueBy } = require('../services/overdueService');
const { describeStage, isAtRisk } = require('../services/escalationService');
const { isInstallmentPlan } = require('../services/saleKind');
const outrightSale = require('../services/outrightSaleService');
const projectHealth = require('../services/projectHealthService');
const paymentStress = require('../services/paymentStressService');
const onboarding = require('../services/onboardingService');
const escrowService = require('../services/escrowService');
const simpleImport = require('../services/simpleImportService');
const finance = require('../services/financeFigures');
const { toNaira } = require('../utils/money');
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
    const in7 = new Date(Date.parse(today) + 7 * 86_400_000).toISOString().slice(0, 10);
    const ownOnly = isOwnRecordsOnly(req.orgRole);
    const repIds = ownOnly ? await salesRepIdsFor(req) : null;

    // Money and unit figures come from financeFigures: the same arithmetic as Payments,
    // Reports, Intelligence and Sales Velocity. A Sales Executive's are their own book.
    const [data, tasks, brief, projects, escrowFootnote] = await Promise.all([
      finance.load(orgId),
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

    for (const result of [tasks, brief, projects]) {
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

    const book = finance.buildBook(data);
    const scope = {
      projectId,
      repIds: ownOnly ? (repIds.length ? repIds : [MATCHES_NOTHING]) : null,
    };
    const figures = finance.summarize(book, scope);
    // Outright sales awaiting their one payment, by status (Awaiting payment / Part paid / Past
    // pay-by date). A cash buyer is never in the Overdue figure above; the ones past their
    // pay-by date are flagged here for staff instead. Counts always; naira only with financial.view.
    // A failure here costs this card, never the dashboard.
    const outright = await outrightSale.bookSummary(orgId, {
      repIds: ownOnly ? repIds : null, projectId, withMoney: can(req, 'financial.view'),
    }).catch((err) => { console.warn('[dashboard] could not read outright sales:', err.message); return null; });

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

    // Two revenue streams under one roof read as one number without this: the month's
    // collections split by the kind of sale the money was paid against. The same dated
    // cash movements the total is made of, so the parts always add up to it.
    const ledgers = new Map(book.rows.map((row) => [row.reservation_id, row]));
    const inScopeRows = book.rows.filter((row) => (!projectId || row.project_id === projectId)
      && (!scope.repIds || scope.repIds.includes(row.sales_rep_id)));
    const scopedIds = new Set(inScopeRows.map((row) => row.reservation_id));
    const monthStart = `${book.today.slice(0, 7)}-01`;
    const monthCash = finance.cashInScope(book, scope).filter((c) => c.date && c.date >= monthStart && c.date <= book.today);
    const kindKobo = (kind) => monthCash
      .filter((c) => (ledgers.get(c.reservation_id)?.property_type || 'off_plan') === kind)
      .reduce((total, c) => total + c.kobo, 0);
    const rentalKobo = kindKobo('rental');
    const outrightKobo = kindKobo('outright');
    const monthKobo = monthCash.reduce((total, c) => total + c.kobo, 0);

    // What is still to come in the next seven days: the unpaid part of each pending
    // installment on a live current plan (never a superseded or cancelled one).
    const dueNext7 = book.rows.filter((row) => scopedIds.has(row.reservation_id))
      .flatMap((row) => row.open_rows)
      .filter((row) => row.status === 'pending' && row.due_date >= today && row.due_date <= in7);
    const openRows = inScopeRows.flatMap((row) => row.open_rows);

    res.json({
      project_id: projectId,
      projects: projects.data || [],
      // Footnote to collected_this_month, never part of it: the matched share of this
      // month's collections that a custodian still holds, plus held money we cannot
      // tie to a recorded payment (shown, not deducted). Null when unreadable.
      escrow: escrowFootnote,
      as_of: figures.as_of,
      figures: can(req, 'financial.view') ? figures : finance.redactSummary(figures),
      collected_this_month: figures.collected_this_month,
      collected_this_month_count: figures.collected_this_month_count,
      collected_sales_this_month: toNaira(monthKobo - rentalKobo),
      collected_rental_this_month: toNaira(rentalKobo),
      collected_outright_this_month: toNaira(outrightKobo),
      collected_installment_this_month: toNaira(monthKobo - rentalKobo - outrightKobo),
      outstanding_total: figures.outstanding,
      outstanding_count: openRows.length,
      overdue: {
        count: figures.overdue_count,
        amount: figures.overdue,
      },
      unallocated_credit: figures.unallocated_credit,
      credit: figures.credit,
      waived: figures.waived,
      outright,
      due_next_7_days: toNaira(dueNext7.reduce((total, row) => total + row.kobo, 0)),
      due_next_7_days_count: dueNext7.length,
      // The workspace's (or the project's) stock, not one rep's.
      units: finance.unitsByStatus(book.units, { projectId }),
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

// What a call needs beside the arrears: everything still owed, when the next installment falls
// due, when money last arrived and when anyone last logged contact. The money comes from
// financeFigures, the same book every other page totals. Never fails the list: a figure that
// cannot be read is null.
async function callContext(orgId, customerIds, projectId) {
  const out = new Map(customerIds.map((id) => [id, {
    total_outstanding: null, next_due: null, last_payment: null, last_contact: null,
  }]));
  if (!customerIds.length) return out;
  try {
    const book = await finance.loadBook(orgId);
    const through = overdueThroughDate();
    const byReservation = new Map();
    const kobo = new Map();
    for (const row of book.rows) {
      const entry = out.get(row.customer_id);
      if (!entry || (projectId && row.project_id !== projectId)) continue;
      byReservation.set(row.reservation_id, entry);
      kobo.set(row.customer_id, (kobo.get(row.customer_id) || 0) + row.outstanding);
      for (const open of row.open_rows) {
        if (open.due_date > through && (!entry.next_due || open.due_date < entry.next_due)) entry.next_due = open.due_date;
      }
    }
    for (const [id, value] of kobo) out.get(id).total_outstanding = toNaira(value);
    for (const cash of book.cash) {
      const entry = byReservation.get(cash.reservation_id);
      if (entry && cash.date && (!entry.last_payment || cash.date > entry.last_payment)) entry.last_payment = cash.date;
    }
  } catch (err) {
    console.warn('[at-risk] could not attach balances:', err.message);
  }
  try {
    for (let i = 0; i < customerIds.length; i += 100) {
      const chunk = customerIds.slice(i, i + 100);
      const activities = await simpleImport.fetchAllPages((from, to) => supabaseAdmin
        .from('re_activities').select('id, customer_id, activity_type, created_at')
        .eq('organization_id', orgId).is('deleted_at', null).in('customer_id', chunk)
        .order('created_at', { ascending: false }).order('id').range(from, to));
      for (const activity of activities) {
        const entry = out.get(activity.customer_id);
        if (entry && (!entry.last_contact || activity.created_at > entry.last_contact.at)) {
          entry.last_contact = { at: activity.created_at, type: activity.activity_type };
        }
      }
    }
  } catch (err) {
    console.warn('[at-risk] could not attach last contact:', err.message);
  }
  return out;
}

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
          status,
          re_reservations!inner(
            id, status, escalation_stage, property_type,
            re_customers(id, full_name, phone, email),
            re_units(unit_number, project_id, re_projects(id, name))
          )
        )`)
      .eq('organization_id', req.orgId)
      // The one overdue definition (overdueService): stamped 'overdue', or still
      // 'pending' past its cutoff because the sweep has not run since.
      .in('status', ['pending', 'overdue'])
      .lte('due_date', overdueThroughDate())
      // Only what is still owed: not a superseded plan's history, not a cancelled sale.
      .eq('re_installment_plans.status', 'active')
      .neq('re_installment_plans.re_reservations.status', 'cancelled')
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

    // Only rows that still owe something after live payments, so a covered row the
    // sweep has not stamped 'paid' does not put a buyer on the list.
    const paid = await livePaymentsFor(req.orgId, (data || []).map((r) => r.id));
    const owing = new Set(summarizeOverdue(data || [], paid).rows.map((r) => r.id));

    const byCustomer = new Map();
    const rowsByCustomer = new Map(); // kept apart from the entry: entries are spread into the response
    for (const row of data || []) {
      if (!owing.has(row.id)) continue;
      const reservation = row.re_installment_plans?.re_reservations;
      const customer = reservation?.re_customers;
      if (!customer) continue;
      // The shared rule, as well as the query's own filter above: never an outright sale.
      if (!isInstallmentPlan(reservation)) continue;

      const entry = byCustomer.get(customer.id) || {
        customer,
        unit: reservation.re_units,
        reservation_id: reservation.id,
        escalation_stage: reservation.escalation_stage || 'none',
        // No default-risk score here any more: the category (Payment Stress) is attached
        // further down, and the frontend never read this number.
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
    const owedByCustomer = summarizeOverdueBy(atRiskRows, paid, (r) => r.customer_id);
    for (const c of atRisk) c.overdue_amount = owedByCustomer.get(c.customer.id)?.amount ?? 0;

    // Promises turn "two months behind" into "two months behind AND broke a
    // promise on the 15th" — a different conversation, and it belongs on the
    // same card rather than on a screen nobody opens.
    const scheduleIds = atRisk.flatMap((c) => c.schedule_ids);
    const promiseBySchedule = new Map();
    // In chunks: thousands of ids in one request overflow the URL.
    for (let i = 0; i < scheduleIds.length; i += 100) {
      const { data: promises, error: promiseErr } = await supabaseAdmin
        .from('re_payment_promises')
        .select('id, schedule_id, promised_date, promised_amount, status, spoke_to')
        .eq('organization_id', req.orgId)
        .in('schedule_id', scheduleIds.slice(i, i + 100))
        .in('status', ['open', 'broken']);
      if (promiseErr) throw promiseErr;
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

    const context = await callContext(req.orgId, atRisk.map((c) => c.customer.id), req.query.project_id || null);

    res.json(atRisk
      .map((c) => {
        const promise = c.schedule_ids.map((id) => promiseBySchedule.get(id)).find(Boolean) || null;
        const stage = describeStage(c.escalation_stage);
        const stress = stressByCustomer.get(c.customer.id);
        return {
          ...c,
          ...context.get(c.customer.id),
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
