// investorReportService.js — the investor/partner summary's data, extracted
// from routes/reports.js's GET /investor (SECTION 11) so financeAgent.js's
// monthly PDF can reuse the EXACT same figures a developer already sees on
// screen, rather than a second computation that could quietly drift from
// it. The route itself now just calls getInvestorReport and forwards the
// result — nothing about what a developer sees changed.
const { supabaseAdmin } = require('../middleware/orgContext');
const { lagosToday } = require('./overdueService');
const { dateRangeBounds, lagosDateOf } = require('../utils/lagosTime');
const escrow = require('./escrowService');
const finance = require('./financeFigures');
const { toNaira, toKobo } = require('../utils/money');

const round2 = (value) => Math.round(Number(value) * 100) / 100;
const sum = (rows, key) => rows.reduce((total, row) => total + Number(row[key] || 0), 0);

const emptyTotals = () => ({
  units_total: 0, units_sold: 0, units_reserved: 0, units_available: 0,
  gross_development_value: 0, contracted_value: 0, collected_total: 0,
  collected_this_month: 0, receivables_outstanding: 0, receivables_overdue: 0,
  // Footnotes to the collected figures, never part of them (escrowService).
  collected_total_in_escrow: 0, collected_this_month_in_escrow: 0,
  in_escrow_total: 0, in_escrow_unmatched: 0,
  waived: 0, credit: 0, retained_from_cancelled: 0, applied_to_contract: 0,
});

// projectId is optional — omit it for the whole org's book, same as before.
// AUDIT FIX (P9) — from/to are optional too, same shape and reasoning as
// commissionService.leaderboard's own from/to (routes/commissions.js's
// GET /summary): omitted, this behaves EXACTLY as it always has —
// collected_total etc. are genuinely lifetime figures ("how much of this
// project has been collected to date"), and an investor report silently
// turning that into a rolling window by default would misstate the one
// number this whole report exists to state correctly. What from/to add is
// the ABILITY to ask for a bounded period instead of always re-aggregating
// every payment this org has ever recorded — a workspace years into
// operation with this report open on a dashboard, refreshed routinely,
// otherwise re-fetches its entire payment history on every single view.
async function getInvestorReport(orgId, projectId = null, { from = null, to = null, now = new Date() } = {}) {
  const today = lagosToday(now);

  let projectQuery = supabaseAdmin
    .from('re_projects')
    .select('id, name, location, status, total_units, created_at')
    .eq('organization_id', orgId);
  if (projectId) projectQuery = projectQuery.eq('id', projectId);

  const { data: projects, error: projectErr } = await projectQuery;
  if (projectErr) throw projectErr;
  if (projectId && !projects?.length) return { notFound: true };

  const projectIds = (projects || []).map((p) => p.id);
  if (!projectIds.length) {
    const figures = finance.summarize(await finance.loadBook(orgId, { now }));
    return { generated_at: new Date().toISOString(), period_end: today, scope: 'all', projects: [], totals: emptyTotals(), figures };
  }

  // Every shared figure comes from financeFigures: the same arithmetic as Payments,
  // the dashboard, Intelligence and Sales Velocity.
  const data = await finance.load(orgId);
  const book = finance.buildBook(data, { now });

  let paymentsQuery = supabaseAdmin
    .from('re_payments')
    .select('amount, vat_amount, paid_at, re_installment_schedule!inner(re_installment_plans!inner(re_reservations!inner(property_type, re_units!inner(project_id))))')
    .eq('organization_id', orgId)
    .in('re_installment_schedule.re_installment_plans.re_reservations.re_units.project_id', projectIds)
    .is('voided_at', null)
    // Credit moved between installments is not new money.
    .is('reallocated_from_payment_id', null);
  // A bare from/to is a Lagos calendar day (dateRangeBounds): "to 30 Dec" used to
  // be `<= 30 Dec 00:00 UTC`, which left out the whole of the last day.
  const bounds = dateRangeBounds(from, to);
  if (bounds.gte) paymentsQuery = paymentsQuery.gte('paid_at', bounds.gte);
  if (bounds.lt) paymentsQuery = paymentsQuery.lt('paid_at', bounds.lt);
  if (bounds.lte) paymentsQuery = paymentsQuery.lte('paid_at', bounds.lte);
  const { data: payments, error: payErr } = await paymentsQuery;
  if (payErr) throw payErr;

  // FEATURE — outright sales. An investor reading "how did this money come
  // in" cannot tell an outright close from an installment plan drawing down
  // without this — same reasoning as the existing rental/sales split on the
  // dashboard KPI tiles, at the whole-report level rather than per project
  // (an investor's question is "how much of the book is outright", not
  // "how much of Lekki Gardens specifically").
  const saleTypeOf = (payment) => payment.re_installment_schedule
    ?.re_installment_plans?.re_reservations?.property_type || 'off_plan';
  const revenueBySaleType = {
    installment: round2(sum((payments || []).filter((p) => saleTypeOf(p) === 'off_plan'), 'amount')),
    outright: round2(sum((payments || []).filter((p) => saleTypeOf(p) === 'outright'), 'amount')),
    rental: round2(sum((payments || []).filter((p) => saleTypeOf(p) === 'rental'), 'amount')),
  };

  // FEATURE — VAT compliance. Same source data as docs/reports/vat's own
  // dedicated report (routes/reports.js) — vat_amount is null on any
  // payment recorded before VAT was ever enabled, or while it was
  // disabled, so this only ever totals what was actually snapshotted.
  const vatRows = (payments || []).filter((p) => p.vat_amount != null);
  const vatSummary = {
    total_vatable_sales: round2(sum(vatRows, 'amount')),
    total_vat_collected: round2(sum(vatRows, 'vat_amount')),
  };

  const monthStart = today.slice(0, 8) + '01';
  // A from/to window is a period figure: undated money is never in it.
  const windowFrom = from ? lagosDateOf(from) : '0001-01-01';
  const windowTo = to ? lagosDateOf(to) : today;

  // "Of which in escrow" — what a custodian still holds, footnoting the collected
  // figures without changing them. Over a from/to window the all-time matched
  // figures would not describe the window, so only the current held stock is
  // given then. A project whose position cannot be read gets no footnote.
  const windowed = Boolean(from || to);
  const positions = await Promise.all((projects || []).map((project) =>
    escrow.escrowPosition(orgId, { projectId: project.id, month: monthStart.slice(0, 7) }).catch((err) => {
      console.warn('[investor-report] could not read escrow position:', err.message);
      return null;
    })));

  const rows = (projects || []).map((project, index) => {
    const position = positions[index];
    const scope = { projectId: project.id };
    const figures = finance.summarize(book, scope);
    const projectUnits = data.units.filter((u) => u.project_id === project.id);
    const inventoryValue = sum(projectUnits, 'list_price');
    const collected = from || to
      ? finance.collectedBetween(book, windowFrom, windowTo, scope).amount
      : figures.cash_received;

    return {
      project_id: project.id,
      name: project.name,
      location: project.location,
      status: project.status,
      // Counted from the unit rows. A project with none shows its planned total separately,
      // never mixed into the counts.
      units: { ...figures.units, planned: project.total_units || 0 },
      gross_development_value: round2(inventoryValue),
      contracted_value: figures.contracted,
      collected_total: collected,
      collected_this_month: figures.collected_this_month,
      waived: figures.waived,
      credit: figures.credit,
      retained_from_cancelled: figures.retained,
      applied_to_contract: figures.collected,
      figures,
      collected_total_in_escrow: position && !windowed ? position.in_escrow_matched : 0,
      collected_this_month_in_escrow: position && !windowed ? position.in_escrow_matched_in_month : 0,
      in_escrow_total: position ? position.in_escrow_total : 0,
      in_escrow_unmatched: position ? position.in_escrow_unmatched : 0,
      receivables_outstanding: figures.outstanding,
      receivables_overdue: figures.overdue,
      collection_rate: figures.contracted > 0 ? Math.round((figures.collected / figures.contracted) * 100) : 0,
      sell_through_rate: figures.units.total
        ? Math.round(((figures.units.total - figures.units.available) / figures.units.total) * 100)
        : 0,
    };
  });

  // SECTION 12 — contractor/supplier outflows against these same projects,
  // so an investor sees both sides of the ledger on one page: money coming
  // in from buyers (everything above) and money going out to build the
  // thing (this). Read directly rather than through contractorService,
  // which is scoped to one project at a time — this report can span every
  // project in the org.
  const { data: contractorPayments } = await supabaseAdmin
    .from('re_contractor_payments')
    .select('amount, status')
    .eq('organization_id', orgId)
    .in('project_id', projectIds);
  const cpRows = contractorPayments || [];

  // Workspace-wide totals come from the book itself, so money that belongs to no project
  // (a payment with no reservation, a reservation whose unit has no project) is not lost.
  const overall = finance.summarize(book, projectId ? { projectId } : {});
  const totals = rows.reduce((acc, row) => ({
    units_total: acc.units_total + row.units.total,
    units_sold: acc.units_sold + row.units.sold,
    units_reserved: acc.units_reserved + row.units.reserved,
    units_available: acc.units_available + row.units.available,
    gross_development_value: toNaira(toKobo(acc.gross_development_value) + toKobo(row.gross_development_value)),
    collected_total_in_escrow: toNaira(toKobo(acc.collected_total_in_escrow) + toKobo(row.collected_total_in_escrow)),
    collected_this_month_in_escrow: toNaira(toKobo(acc.collected_this_month_in_escrow) + toKobo(row.collected_this_month_in_escrow)),
    in_escrow_total: toNaira(toKobo(acc.in_escrow_total) + toKobo(row.in_escrow_total)),
    in_escrow_unmatched: toNaira(toKobo(acc.in_escrow_unmatched) + toKobo(row.in_escrow_unmatched)),
  }), emptyTotals());
  Object.assign(totals, {
    contracted_value: overall.contracted,
    collected_total: from || to
      ? finance.collectedBetween(book, windowFrom, windowTo, projectId ? { projectId } : {}).amount
      : overall.cash_received,
    collected_this_month: overall.collected_this_month,
    receivables_outstanding: overall.outstanding,
    receivables_overdue: overall.overdue,
    waived: overall.waived,
    credit: overall.credit,
    retained_from_cancelled: overall.retained,
    applied_to_contract: overall.collected,
  });

  return {
    generated_at: new Date().toISOString(),
    period_end: today,
    figures: overall,
    // AUDIT FIX (P9) — null unless a caller actually asked for a window,
    // so a report showing lifetime figures (the default, unchanged) is
    // visibly distinct from one scoped to a period.
    period_start: from || null,
    period_to: to || null,
    scope: projectId ? 'project' : 'all',
    projects: rows,
    totals,
    revenue_by_sale_type: revenueBySaleType,
    vat_summary: vatSummary,
    contractor_payments: {
      paid_total: round2(sum(cpRows.filter((p) => p.status === 'paid'), 'amount')),
      pending_total: round2(sum(cpRows.filter((p) => p.status === 'pending'), 'amount')),
      overdue_total: round2(sum(cpRows.filter((p) => p.status === 'overdue'), 'amount')),
      overdue_count: cpRows.filter((p) => p.status === 'overdue').length,
    },
  };
}

module.exports = { getInvestorReport };
