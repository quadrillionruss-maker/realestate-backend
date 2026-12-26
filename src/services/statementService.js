// statementService.js — a buyer's statement of account for ONE reservation.
//
// One document: the whole payment history, the schedule, and where the balance
// stands today. Built on demand from the live ledger and never stored — a
// stored copy would go stale the moment a payment is voided, which is the same
// reason forecast actuals are not stored (CLAUDE.md, "Predictive revenue
// intelligence"). There is deliberately no new `re_documents` doc_type for it:
// the document table holds things that were *issued* (a letter, a receipt, a
// deed) and keeps one row per issuance; a statement is a view, and each
// download is simply the ledger as it reads at that moment.
//
// ── What counts and what does not ─────────────────────────────────────────
// Exactly what the buyer portal and the receipts already count, so the three
// never disagree:
//   * a voided payment (voided_at) is listed, dimmed, and is in no total;
//   * a reallocation row (reallocated_from_payment_id) is credit MOVED between
//     installments, not new cash — it is listed, dimmed, and not added to
//     "total paid" a second time. It does reduce what the destination
//     installment still owes, which is why per-installment figures and the
//     past-due figure (overdueService.summarizeOverdue) do read it;
//   * a superseded plan (a restructure's predecessor) is not part of the
//     contract value (restructureService.contractValue on the live plan), but
//     its payments are real money and stay in the history and in "total paid".
//
// Every comparison and sum that decides something is integer kobo
// (utils/money.js) and turned back into naira only to print.
//
// ── Who may read it ───────────────────────────────────────────────────────
// This module does not decide that. The routes do: the buyer portal scopes to
// the customer in the verified token (routes/portal.js), staff go through
// payments.read + financial.view and a Sales Executive's own-records filter
// (routes/reservations.js). `customerId` / `salesRepIds` below are the narrowing
// hooks they pass in.

const fs = require('fs');
const path = require('path');
const { supabaseAdmin } = require('../middleware/orgContext');
const { renderHtmlToPdf } = require('./pdfAdapter');
const { resolveBranding, safeLogoUrl, contactLine } = require('./brandingService');
const { fillPlaceholders } = require('./documentService');
const { contractValue, waivedKobo } = require('./restructureService');
const {
  lagosToday, describeDue, summarizeOverdue, isLiveReceivable, isOpenPastDue, overdueThroughDate,
} = require('./overdueService');
const { isInstallmentPlan } = require('./saleKind');
const { escapeHtml } = require('../utils/escapeHtml');
const { toKobo, toNaira } = require('../utils/money');
const { isUndated } = require('../utils/paidDate');

const TEMPLATE_PATH = path.join(__dirname, '../templates/statement_of_account.html');

const METHOD_LABELS = {
  paystack: 'Paystack (card / online transfer)',
  bank_transfer: 'Bank transfer',
  cash: 'Cash',
  pos: 'POS terminal',
};

const asArray = (value) => (Array.isArray(value) ? value : value ? [value] : []);

// kobo → "₦1,234,567.89". Always two decimals: a statement is where a figure's
// own precision must never be in question.
function formatKobo(kobo) {
  const naira = toNaira(kobo);
  return (naira < 0 ? '-' : '') + '₦' + Math.abs(naira).toLocaleString('en-NG', {
    minimumFractionDigits: 2, maximumFractionDigits: 2,
  });
}

// Lagos, not the server's timezone — a payment at 23:30 UTC is already
// tomorrow in Lagos (same fix the receipt carries).
const formatDate = (value) => (isUndated(value) ? 'Date unknown' : new Date(value).toLocaleDateString('en-GB', {
  day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Africa/Lagos',
}));

// ── Loading ───────────────────────────────────────────────────────────────
// One reservation plus every plan and payment under it. `customerId` pins the
// reservation to a buyer (portal); `salesRepIds` pins it to a rep's own book
// (staff, Sales Executive); `excludeCancelled` hides a cancelled reservation
// (the portal never shows those). Returns null when nothing matches — callers
// answer 404 and never say which of those conditions failed.
async function loadStatementData(orgId, reservationId, { customerId = null, salesRepIds = null, excludeCancelled = false } = {}) {
  let query = supabaseAdmin
    .from('re_reservations')
    .select(`
      id, status, reserved_at, property_type, tenancy_start_date, tenancy_end_date, customer_id, sales_rep_id,
      re_customers(full_name),
      re_units(unit_number, unit_type, re_projects(name, location)),
      re_installment_plans(
        id, status, total_amount, original_total_amount, carried_amount_paid, number_of_installments, frequency, start_date,
        re_installment_schedule(id, installment_number, due_date, amount_due, status, paid_at)
      )`)
    .eq('id', reservationId)
    .eq('organization_id', orgId);
  if (customerId) query = query.eq('customer_id', customerId);
  if (salesRepIds) query = query.in('sales_rep_id', salesRepIds);
  if (excludeCancelled) query = query.neq('status', 'cancelled');

  const { data: reservation, error } = await query.maybeSingle();
  if (error) throw error;
  if (!reservation) return null;

  const scheduleIds = [];
  for (const plan of asArray(reservation.re_installment_plans)) {
    for (const row of plan.re_installment_schedule || []) scheduleIds.push(row.id);
  }

  let payments = [];
  if (scheduleIds.length) {
    const { data, error: payErr } = await supabaseAdmin
      .from('re_payments')
      .select('id, schedule_id, amount, method, paystack_reference, paid_at, voided_at, void_reason, reallocated_from_payment_id')
      .eq('organization_id', orgId)
      .in('schedule_id', scheduleIds)
      .order('paid_at', { ascending: true });
    if (payErr) throw payErr;
    payments = data || [];
  }

  return { reservation, payments };
}

// ── The arithmetic — pure, so the offline suite can assert on it ───────────
// Returns every figure the document prints, in kobo. No I/O.
function computeStatement({ reservation, payments }, { now = new Date() } = {}) {
  const plans = asArray(reservation.re_installment_plans);
  const livePlans = plans.filter((p) => p.status !== 'superseded');
  const hasRestructure = plans.some((p) => p.status === 'superseded');

  const planById = new Map(plans.map((p) => [p.id, p]));
  const rowById = new Map();
  for (const plan of plans) {
    for (const row of plan.re_installment_schedule || []) rowById.set(row.id, { row, plan });
  }

  // Contract value counts once, from the live plan (a restructured plan's
  // total_amount is only the balance; contractValue() reads the original).
  const contractKobo = livePlans.reduce((sum, plan) => sum + toKobo(contractValue(plan)), 0);

  const isLive = (p) => !p.voided_at;
  const isMoved = (p) => Boolean(p.reallocated_from_payment_id);

  // Real cash received: live, and not a re-application of cash already counted.
  const paidKobo = payments
    .filter((p) => isLive(p) && !isMoved(p))
    .reduce((sum, p) => sum + toKobo(p.amount), 0);

  // What each installment has received. This one DOES include moved credit —
  // it is what makes the destination row covered (applyPaymentsToSchedule).
  const receivedByRow = new Map();
  for (const p of payments) {
    if (!isLive(p)) continue;
    receivedByRow.set(p.schedule_id, (receivedByRow.get(p.schedule_id) || 0) + toKobo(p.amount));
  }

  // Waived money is not owed (restructureService.waivedKobo).
  const waived = waivedKobo(plans, receivedByRow);
  const balanceKobo = Math.max(0, contractKobo - paidKobo - waived);

  // Past due: the same function the dashboard tile and the forecast use, over
  // the rows of live receivables only.
  const receivableRows = [];
  for (const plan of livePlans) {
    if (!isLiveReceivable(plan.status, reservation.status)) continue;
    for (const row of plan.re_installment_schedule || []) receivableRows.push(row);
  }
  // An outright sale is never overdue (saleKind.js): the statement shows its pay-by date and what is
  // still to pay, not "Past due".
  const overdue = summarizeOverdue(
    isInstallmentPlan(reservation) ? receivableRows : [],
    payments.filter(isLive).map((p) => ({ schedule_id: p.schedule_id, amount: p.amount })),
    { now },
  );

  const throughDate = overdueThroughDate(now);
  const schedule = [];
  for (const plan of livePlans) {
    for (const row of plan.re_installment_schedule || []) {
      const dueKobo = toKobo(row.amount_due);
      const got = receivedByRow.get(row.id) || 0;
      schedule.push({
        id: row.id,
        installment_number: row.installment_number,
        due_date: row.due_date,
        due_label: describeDue(row.due_date),
        // A row still 'pending' past its cutoff (the sweep has not run yet) is
        // overdue money and is counted as such in the Past due box; the status
        // column must not say otherwise.
        status: isInstallmentPlan(reservation) && isOpenPastDue(row, throughDate) ? 'overdue' : (row.status === 'overdue' && !isInstallmentPlan(reservation) ? 'pending' : row.status),
        due_kobo: dueKobo,
        paid_kobo: got,
        outstanding_kobo: row.status === 'waived' || row.status === 'paid' ? 0 : Math.max(0, dueKobo - got),
      });
    }
  }
  schedule.sort((a, b) => a.installment_number - b.installment_number);

  const history = payments.map((p) => {
    const ref = rowById.get(p.schedule_id);
    return {
      id: p.id,
      paid_at: p.paid_at,
      amount_kobo: toKobo(p.amount),
      method: p.method,
      reference: p.paystack_reference || null,
      installment_number: ref ? ref.row.installment_number : null,
      voided: !isLive(p),
      void_reason: p.void_reason || null,
      moved: isLive(p) && isMoved(p),
    };
  }).sort((a, b) => new Date(a.paid_at) - new Date(b.paid_at));

  const next = schedule
    .filter((r) => r.status === 'pending' || r.status === 'overdue')
    .filter((r) => r.outstanding_kobo > 0)
    .sort((a, b) => String(a.due_date).localeCompare(String(b.due_date)))[0] || null;

  return {
    contract_kobo: contractKobo,
    paid_kobo: paidKobo,
    balance_kobo: balanceKobo,
    waived_kobo: waived,
    overdue_kobo: overdue.kobo,
    overdue_count: overdue.count,
    next_due: next,
    schedule,
    history,
    has_restructure: hasRestructure,
    plan_count: planById.size,
  };
}

// ── The document ──────────────────────────────────────────────────────────
function scheduleBlock(figures) {
  if (!figures.schedule.length) return '<p class="note">There is no installment plan on this reservation.</p>';
  const rows = figures.schedule.map((r) => `
    <tr class="${r.status === 'waived' ? 'waived' : ''}">
      <td>${r.installment_number}</td>
      <td>${escapeHtml(r.due_label)}</td>
      <td class="num">${formatKobo(r.due_kobo)}</td>
      <td class="num">${formatKobo(r.paid_kobo)}</td>
      <td class="num">${formatKobo(r.outstanding_kobo)}</td>
      <td>${escapeHtml(r.status)}</td>
    </tr>`).join('');
  return `<table class="ledger"><thead><tr>
      <th>#</th><th>Due</th><th class="num">Amount due</th><th class="num">Received</th><th class="num">Outstanding</th><th>Status</th>
    </tr></thead><tbody>${rows}</tbody></table>`
    + (figures.waived_kobo > 0
      ? `<p class="note">${formatKobo(figures.waived_kobo)} of this contract was waived and is not owed.</p>`
      : '')
    + (figures.has_restructure
      ? '<p class="note">This plan was renegotiated. Payments made under the earlier plan are included in the history below and in the total paid.</p>'
      : '');
}

function paymentsBlock(figures) {
  if (!figures.history.length) return '<p class="note">No payments have been recorded yet.</p>';
  const rows = figures.history.map((p) => {
    const cls = p.voided ? 'voided' : p.moved ? 'moved' : '';
    const detail = [
      METHOD_LABELS[p.method] || p.method || '',
      p.reference ? `Ref ${p.reference}` : '',
      p.installment_number != null ? `Installment ${p.installment_number}` : '',
    ].filter(Boolean).map(escapeHtml).join(' · ');
    const flag = p.voided
      ? `<br><em>Voided${p.void_reason ? ' — ' + escapeHtml(p.void_reason) : ''}</em>`
      : p.moved ? '<br><em>Moved credit — not counted again</em>' : '';
    return `<tr class="${cls}">
      <td>${escapeHtml(formatDate(p.paid_at))}</td>
      <td>${detail}${flag}</td>
      <td class="num amount">${formatKobo(p.amount_kobo)}</td>
    </tr>`;
  }).join('');
  return `<table class="ledger"><thead><tr>
      <th>Date</th><th>Details</th><th class="num">Amount</th>
    </tr></thead><tbody>${rows}</tbody></table>`;
}

function buildStatementHtml({ reservation, figures, branding = {}, today = lagosToday() }) {
  const customer = reservation.re_customers || {};
  const unit = reservation.re_units || {};
  const project = unit.re_projects || {};
  const rental = reservation.property_type === 'rental';

  const companyName = branding.company_name || branding.brand_company_name || branding.full_name || 'Our Company';
  const logo = safeLogoUrl(branding.logo_url) || safeLogoUrl(branding.brand_logo_url);
  const headerBlock = `<div class="company">${escapeHtml(companyName)}</div>`
    + (logo ? `<img src="${escapeHtml(logo)}" alt="${escapeHtml(companyName)}">` : '');
  const footerBlock = [
    contactLine(branding) ? escapeHtml(contactLine(branding)) : '',
    'This statement is generated from the live payment record and is valid without alteration. '
      + 'Installments fall due by the cutoff stated against each date.',
  ].filter(Boolean).join(' · ');

  // An outright buyer is told the amount to pay and the date to pay it by — never a "next
  // payment" and never "due", which belong to installments (saleKind.js).
  const nextDueBlock = figures.next_due
    ? (!isInstallmentPlan(reservation)
      ? `<p class="note">Amount to pay: ${formatKobo(figures.next_due.outstanding_kobo)}, to be paid by ${escapeHtml(figures.next_due.due_label)}.</p>`
      : `<p class="note">Next ${rental ? 'rent' : 'payment'}: ${formatKobo(figures.next_due.outstanding_kobo)}, due ${escapeHtml(figures.next_due.due_label)}.</p>`)
    : '';

  const html = fillPlaceholders(
    fs.readFileSync(TEMPLATE_PATH, 'utf8'),
    {
      HEADER_BLOCK: headerBlock,
      FOOTER_BLOCK: footerBlock,
      REFERENCE: `STMT-${String(reservation.id).slice(0, 8).toUpperCase()}`,
      STATEMENT_DATE: formatDate(`${today}T12:00:00Z`),
      CUSTOMER_NAME: customer.full_name || '—',
      PROJECT_LINE: [project.name, project.location].filter(Boolean).join(', ') || '—',
      UNIT_LINE: [unit.unit_number ? `Unit ${unit.unit_number}` : '', unit.unit_type || ''].filter(Boolean).join(' · ') || '—',
      RESERVATION_STATUS: String(reservation.status || '').replace(/_/g, ' '),
      CONTRACT_LABEL: rental ? 'Rent due over the term' : 'Contract value',
      CONTRACT_VALUE: formatKobo(figures.contract_kobo),
      TOTAL_PAID: formatKobo(figures.paid_kobo),
      BALANCE: formatKobo(figures.balance_kobo),
      PAST_DUE: formatKobo(figures.overdue_kobo),
      NEXT_DUE_BLOCK: nextDueBlock,
      SCHEDULE_BLOCK: scheduleBlock(figures),
      PAYMENTS_BLOCK: paymentsBlock(figures),
    },
    // Pre-escaped above, piece by piece.
    ['HEADER_BLOCK', 'FOOTER_BLOCK', 'NEXT_DUE_BLOCK', 'SCHEDULE_BLOCK', 'PAYMENTS_BLOCK'],
  );
  return html;
}

function statementFilename(reservation, today = lagosToday()) {
  const unit = String(reservation.re_units?.unit_number || 'reservation')
    .replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'reservation';
  return `Statement-${unit}-${today}.pdf`;
}

// Loads, computes, renders. Returns { notFound: true } when the reservation is
// not visible under the given narrowing, otherwise { pdf (Buffer), filename,
// figures }. A renderer failure (no Chromium on the host) is a 503 the caller
// can show a person — never a raw engine message.
async function generateStatement(orgId, reservationId, scope = {}) {
  const data = await loadStatementData(orgId, reservationId, scope);
  if (!data) return { notFound: true };

  const figures = computeStatement(data);
  const branding = await resolveBranding(orgId);
  const html = buildStatementHtml({ reservation: data.reservation, figures, branding });

  let pdf;
  try {
    pdf = await renderHtmlToPdf(html, { orgId, branding });
  } catch (err) {
    console.warn('[statement] PDF render failed:', err.message);
    throw Object.assign(
      new Error('We could not prepare the statement right now. Please try again shortly.'),
      { statusCode: 503, code: 'STATEMENT_UNAVAILABLE', cause: err },
    );
  }

  return {
    // Puppeteer returns a Uint8Array on recent versions; Express only sends a
    // Buffer as binary (anything else is serialised as JSON).
    pdf: Buffer.from(pdf),
    filename: statementFilename(data.reservation),
    figures,
    reservation: data.reservation,
  };
}

module.exports = {
  generateStatement, loadStatementData, computeStatement, buildStatementHtml, statementFilename, formatKobo,
};
