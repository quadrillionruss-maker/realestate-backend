// receiptService.js — a buyer hands over money, a buyer gets paper.
//
// In Nigerian property transactions this is not a nicety. A buyer who
// transfers ₦2.5m and receives nothing back has no evidence they paid, and
// the first one it happens to will say so loudly. Every payment recorded by
// this service — Paystack or bank transfer — produces a receipt.
//
// Renders through the same Puppeteer adapter and lands in the same private
// bucket as the allocation letter (see documentStorage), so there is one
// answer to "where do our documents live" and one to "who can read them".

const fs = require('fs');
const path = require('path');
const { supabaseAdmin } = require('../middleware/orgContext');
const { renderHtmlToPdf } = require('./pdfAdapter');
const { resolveBranding, safeLogoUrl, contactLine } = require('./brandingService');
const { uploadPdf, createSignedUrl } = require('./documentStorage');
const { documentFileName, receiptNumberFor } = require('./documentNames');
const { escapeHtml } = require('../utils/escapeHtml');
const { amountInWords } = require('../utils/amountInWords');
const { toKobo, toNaira, nairaDecimals } = require('../utils/money');
const { contractValue, carriedWaivedKobo } = require('./restructureService');
const { isUndated } = require('../utils/paidDate');

const TEMPLATE_PATH = path.join(__dirname, '../templates/receipt.html');

const naira = (amount) => {
  const n = Number(amount || 0);
  return (n < 0 ? '-' : '') + '₦' + Math.abs(n).toLocaleString('en-NG', nairaDecimals(n));
};

// AUDIT FIX (N3) — the headline {{AMOUNT_FORMATTED}} figure used to round
// to whole naira (naira() above) while {{AMOUNT_IN_WORDS}} right next to it
// (amountInWords, kobo-exact by design — see that file's own header on why
// "the words are what settles an argument when a figure has been altered")
// stated the exact kobo amount: a payment of ₦1,234,567.89 printed
// "₦1,234,568" beside "...Sixty-Seven Naira and Eighty-Nine Kobo Only" —
// two different numbers on the same line of the same receipt, which is
// exactly the disagreement amount-in-words exists to make impossible.
// Always shows two decimal places (not just when non-zero) so the figure's
// own precision is never in question either.
const nairaExact = (amount) => {
  const n = Number(amount || 0);
  return (n < 0 ? '-' : '') + '₦' + Math.abs(n).toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
};

// AUDIT FIX (N2) — timeZone pinned to Africa/Lagos, not the server's own
// (UTC on Render). Without it, a receipt generated in the 23:00-23:59 UTC
// window — already past midnight in Lagos — printed yesterday's date.
const formatDate = (value) =>
  isUndated(value) ? 'Date unknown' : new Date(value).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Africa/Lagos' });

// "19 December 2026, 14:05" in Lagos — the moment a receipt's totals describe.
const formatDateTime = (value) =>
  new Date(value).toLocaleString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Africa/Lagos' });

const METHOD_LABELS = {
  paystack: 'Paystack (card / online transfer)',
  bank_transfer: 'Bank transfer',
  cash: 'Cash',
  pos: 'POS terminal',
};

// Everything a receipt states, gathered in one query so the numbers on the
// page all describe the same instant.
async function loadPaymentContext(orgId, paymentId) {
  const { data, error } = await supabaseAdmin
    .from('re_payments')
    .select(`
      id, amount, method, paystack_reference, paid_at, created_at, overpayment, reallocated_from_payment_id,
      re_installment_schedule(
        id, installment_number, due_date, amount_due, status,
        re_installment_plans(
          id, total_amount, number_of_installments, status, original_total_amount, carried_amount_paid, superseded_by,
          re_reservations(
            id, commission_rate, status, property_type,
            re_customers(id, full_name, email, phone, whatsapp_opt_out),
            re_units(id, unit_number, unit_type, list_price, project_id, re_projects(id, name, location)),
            re_sales_reps(id, commission_rate, users(id, full_name))
          )
        )
      )`)
    .eq('id', paymentId)
    .eq('organization_id', orgId)
    // A voided payment is money explicitly recorded as never having
    // arrived — without this, a receipt (a real receipt number and amount)
    // could still be generated, or regenerated, for it.
    .is('voided_at', null)
    .maybeSingle();

  if (error) throw error;
  if (!data) return null;

  const schedule = data.re_installment_schedule;
  const plan = schedule?.re_installment_plans;
  const reservation = plan?.re_reservations;
  if (!reservation) return null;

  // Total paid against the whole plan, not just this installment — a receipt
  // that cannot answer "so how much is left?" sends the buyer to the phone,
  // which is the call this product exists to prevent.
  const [{ data: planPayments, error: payErr }, { data: planRows, error: rowErr }] = await Promise.all([
    supabaseAdmin
      .from('re_payments')
      .select('amount, created_at, reallocated_from_payment_id, voided_at, re_installment_schedule!inner(plan_id)')
      .eq('organization_id', orgId)
      .eq('re_installment_schedule.plan_id', plan.id),
    supabaseAdmin
      .from('re_installment_schedule')
      .select('amount_due, status')
      .eq('organization_id', orgId)
      .eq('plan_id', plan.id),
  ]);
  if (payErr) throw payErr;
  if (rowErr) throw rowErr;

  // A plan a restructure replaced: its successor says what had been waived by then
  // (the old rows the restructure set aside are not waived money).
  let successor = null;
  if (plan.status === 'superseded' && plan.superseded_by && reservation.property_type !== 'rental') {
    const { data: next, error: nextErr } = await supabaseAdmin
      .from('re_installment_plans')
      .select('total_amount, original_total_amount, carried_amount_paid')
      .eq('organization_id', orgId)
      .eq('id', plan.superseded_by)
      .maybeSingle();
    if (nextErr) throw nextErr;
    successor = next;
  }

  return {
    payment: data,
    schedule,
    plan,
    reservation,
    customer: reservation.re_customers || {},
    unit: reservation.re_units || {},
    project: reservation.re_units?.re_projects || {},
    salesRep: reservation.re_sales_reps || null,
    ...receiptFigures(data, planPayments || [], planRows || [], { plan, successor }),
  };
}

// The totals a receipt states (audit C1-L1), pure:
//   * in kobo — sums of naira floats drift (0.1 + 0.2), and these are figures a
//     buyer adds up by hand;
//   * a waived installment is no longer owed — "of ₦X" is what is payable, the
//     waived amount is said on its own line, and the balance is what remains;
//   * AS OF this payment being recorded — only payments recorded at or before it
//     count, so regenerating last March's receipt in June prints March's figures,
//     not June's, and the receipt says which moment its figures describe.
//   * the WHOLE contract, not only the plan the payment sits on (pilot audit B5):
//     after a restructure the new plan bills what was left, so what was paid
//     before it is added back and the total is the full contract value;
// A reallocation row moves credit that was already counted once, on the payment
// it came from — summing it again would show the buyer they paid more than they
// transferred. A voided row is a payment that turned out not to be real.
function receiptFigures(payment, planPayments, planRows, { plan = null, successor = null } = {}) {
  const asOf = payment.created_at || payment.paid_at || null;
  const cutoff = asOf ? Date.parse(asOf) : Infinity;
  const paidKobo = planPayments
    .filter((row) => !row.reallocated_from_payment_id && !row.voided_at)
    .filter((row) => !row.created_at || !Number.isFinite(cutoff) || Date.parse(row.created_at) <= cutoff)
    .reduce((sum, row) => sum + toKobo(row.amount || 0), 0);
  const carriedKobo = plan?.original_total_amount === null || plan?.original_total_amount === undefined
    ? 0 : toKobo(plan.carried_amount_paid || 0);
  let payableKobo = 0;
  let waivedKobo = plan ? carriedWaivedKobo(plan) : 0;
  if (successor) {
    waivedKobo = carriedWaivedKobo(successor);
    payableKobo = Math.max(0, toKobo(contractValue(plan)) - waivedKobo) - carriedKobo;
  } else {
    for (const row of planRows) {
      if (row.status === 'waived') waivedKobo += toKobo(row.amount_due || 0);
      else payableKobo += toKobo(row.amount_due || 0);
    }
  }
  return {
    totalPaid: toNaira(carriedKobo + paidKobo),
    planPayable: toNaira(carriedKobo + payableKobo),
    waivedTotal: toNaira(waivedKobo),
    balance: toNaira(Math.max(0, payableKobo - paidKobo)),
    figuresAsOf: asOf,
  };
}

// Exported so the offline suite can assert on a rendered receipt without a
// browser, a database or a network. receiptTemplate is the workspace's own
// row from re_receipt_templates (SECTION 5), or null/undefined for the
// stock Archta layout — every caller already tolerates the 4th argument
// being absent, so nothing else that calls this had to change.
function buildReceiptHtml(context, branding = {}, receiptNumber, receiptTemplate = null) {
  const template = fs.readFileSync(TEMPLATE_PATH, 'utf8');
  const { payment, schedule, plan, customer, unit, project, totalPaid, balance } = context;
  // Contexts built before C1-L1 (and some tests) carry no payable figure: the plan total, as before.
  const planPayable = context.planPayable ?? plan.total_amount;
  const waivedTotal = Number(context.waivedTotal || 0);
  const figuresAsOf = context.figuresAsOf || payment.created_at || payment.paid_at || null;
  const asOfLine = (figuresAsOf ? `Figures as of ${formatDateTime(figuresAsOf)}, when this payment was recorded.` : '')
    + (waivedTotal > 0 ? ` ${nairaExact(waivedTotal)} of the plan was waived and is not owed.` : '');

  const companyName = branding.company_name || branding.brand_company_name
    || branding.full_name || 'Our Company';

  const logo = safeLogoUrl(branding.logo_url) || safeLogoUrl(branding.brand_logo_url);
  // show_logo only governs the DEFAULT header — a workspace that supplied
  // its own header_html has already decided for itself whether a logo
  // appears, and where.
  const showLogo = receiptTemplate?.show_logo !== false;
  const logoBlock = (showLogo && logo)
    ? `<img src="${escapeHtml(logo)}" alt="${escapeHtml(companyName)}">`
    : '';

  // header_html/footer_html are the workspace owner's OWN authored HTML
  // (re_receipt_templates), rendered as-is — the same trust boundary
  // documentService's re_document_templates.template_html already
  // established for legal documents (an owner's own letterhead, not
  // buyer-supplied text). Only the surrounding letterhead/fineprint DIVs
  // stay fixed; everything a receipt actually STATES (amount, receipt
  // number, installment breakdown) is never part of either override.
  const defaultHeaderBlock = `<div class="company">${escapeHtml(companyName)}</div>${logoBlock}`;
  const headerBlock = receiptTemplate?.header_html || defaultHeaderBlock;

  const showAddress = receiptTemplate?.show_developer_address !== false;
  const defaultFooterBlock = [
    showAddress ? contactLine(branding) : '',
    'This is a computer-generated receipt and is valid without alteration.',
  ].filter(Boolean).join(' · ');
  const footerBlock = receiptTemplate?.footer_html || defaultFooterBlock;

  // A bank reference is buyer-supplied text. It is escaped like everything
  // else, and the row is omitted rather than printed empty.
  const referenceRowBlock = payment.paystack_reference
    ? `<tr><td>Reference</td><td>${escapeHtml(payment.paystack_reference)}</td></tr>`
    : '';

  // FEATURE — VAT compliance. Empty (nothing rendered) for any payment
  // recorded while VAT was disabled for this workspace — vat_amount is
  // null, not zero, in that case (migrations/058's own distinction).
  // Inclusive: the amount received already contains the VAT, so the
  // subtotal is backed out of it. Exclusive: the amount received IS the
  // subtotal, and VAT is shown as an addition — see vatService.js's own
  // header for why the "total incl. VAT" line in that case is
  // informational rather than a claim that more money was collected.
  let vatRowsBlock = '';
  if (payment.vat_amount != null) {
    // Kobo arithmetic (money.js), and printed to the kobo like the headline
    // amount (N3): whole-naira rounding here printed a ₦75,000.08 VAT line as
    // ₦75,000 under a headline that states the exact figure.
    const amountKobo = toKobo(payment.amount);
    const vatKobo = toKobo(payment.vat_amount);
    const subtotal = toNaira(payment.vat_inclusive ? amountKobo - vatKobo : amountKobo);
    const vatAmount = toNaira(vatKobo);
    const total = toNaira(payment.vat_inclusive ? amountKobo : amountKobo + vatKobo);
    vatRowsBlock = `<tr><td>Subtotal</td><td>${nairaExact(subtotal)}</td></tr>`
      + `<tr><td>VAT (${payment.vat_rate}%)</td><td>${nairaExact(vatAmount)}</td></tr>`
      + `<tr><td>Total${payment.vat_inclusive ? '' : ' (incl. VAT)'}</td><td>${nairaExact(total)}</td></tr>`;
    // AUDIT FIX (C7) — exclusive mode's "Total (incl. VAT)" row above reads,
    // on its own, like ₦${subtotal+vat} changed hands — this file's own
    // header on why that line is "informational... does not imply more
    // money was collected than payment.amount actually recorded" was only
    // ever a comment nobody reading the PDF itself would ever see. Stated
    // on the receipt instead, for exactly the mode where the gap between
    // "what was paid" and "what the VAT-inclusive total shows" exists —
    // inclusive mode has no such gap, since amount received IS the total.
    if (!payment.vat_inclusive) {
      vatRowsBlock += `<tr><td colspan="2" style="font-size:9.5pt;color:#555;padding-top:6px;">`
        + `Note: ${nairaExact(subtotal)} is the amount actually received. The VAT line above is the tax `
        + `component computed on this amount for disclosure — it was not collected as a separate or `
        + `additional charge.</td></tr>`;
    }
  } else if (payment.reallocated_from_payment_id) {
    // AUDIT FIX (F14) — a reallocated payment deliberately carries no
    // vat_amount of its own (paystackService.js's own comment: the credit
    // it moves was already taxed once, on the original payment's own
    // receipt — applying VAT again here would double-count it). Left
    // silently blank, that read as an omission to anyone reviewing the
    // receipt on a VAT-enabled workspace; this states the reason instead.
    vatRowsBlock = '<tr><td>VAT</td><td>Included in the receipt for the original payment</td></tr>';
  }

  const purpose = schedule
    ? `Installment ${schedule.installment_number} of ${plan.number_of_installments}, due ${formatDate(schedule.due_date)}`
    : 'Payment towards purchase';

  const installmentStatus = schedule?.status === 'paid'
    ? `Installment ${schedule.installment_number} settled in full`
    : `Installment ${schedule.installment_number} part-paid — ${nairaExact(schedule.amount_due)} was due`;

  return template
    .replace(/{{COMPANY_NAME}}/g, escapeHtml(companyName))
    .replace(/{{HEADER_BLOCK}}/g, headerBlock)
    .replace(/{{FOOTER_BLOCK}}/g, footerBlock)
    .replace(/{{RECEIPT_NUMBER}}/g, escapeHtml(receiptNumber))
    .replace(/{{DATE}}/g, formatDate(new Date()))
    .replace(/{{CUSTOMER_NAME}}/g, escapeHtml(customer.full_name || ''))
    .replace(/{{AMOUNT_FORMATTED}}/g, nairaExact(payment.amount))
    .replace(/{{AMOUNT_IN_WORDS}}/g, escapeHtml(amountInWords(payment.amount)))
    .replace(/{{PROJECT_LINE}}/g, [project.name, project.location].filter(Boolean).map(escapeHtml).join(', ') || '—')
    .replace(/{{UNIT_NUMBER}}/g, escapeHtml(unit.unit_number || '—'))
    .replace(/{{PAYMENT_PURPOSE}}/g, escapeHtml(purpose))
    .replace(/{{PAYMENT_METHOD}}/g, escapeHtml(METHOD_LABELS[payment.method] || payment.method || '—'))
    .replace(/{{VAT_ROWS_BLOCK}}/g, vatRowsBlock)
    .replace(/{{REFERENCE_ROW_BLOCK}}/g, referenceRowBlock)
    .replace(/{{PAID_AT}}/g, formatDate(payment.paid_at || new Date()))
    .replace(/{{INSTALLMENT_STATUS}}/g, escapeHtml(installmentStatus))
    .replace(/{{TOTAL_PAID}}/g, nairaExact(totalPaid))
    .replace(/{{PLAN_TOTAL}}/g, nairaExact(planPayable))
    .replace(/{{BALANCE_OUTSTANDING}}/g, nairaExact(balance))
    .replace(/{{FIGURES_AS_OF}}/g, escapeHtml(asOfLine.trim()));
}

// SECTION 5 — a workspace's own header/footer override, if it saved one.
// null (not an empty row) for a workspace that never opened Settings →
// Documents, which buildReceiptHtml above reads as "use the stock layout".
async function resolveReceiptTemplate(orgId) {
  const { data } = await supabaseAdmin
    .from('re_receipt_templates')
    .select('header_html, footer_html, show_logo, show_developer_address')
    .eq('organization_id', orgId)
    .maybeSingle();
  return data || null;
}

// Idempotent: the unique partial index on (payment_id) where doc_type =
// 'receipt' means a replayed webhook re-renders into the same row and the same
// storage path rather than producing a second receipt for one payment.
async function generateReceipt(orgId, paymentId) {
  const context = await loadPaymentContext(orgId, paymentId);
  if (!context) return { notFound: true };
  // Credit moved from an earlier payment is not money received, so it gets no
  // receipt: the payment the money arrived on already has one.
  if (context.payment.reallocated_from_payment_id) return { movedCredit: true, context };

  const { data: existing } = await supabaseAdmin
    .from('re_documents')
    .select('id, storage_path, status')
    .eq('organization_id', orgId)
    .eq('payment_id', paymentId)
    .eq('doc_type', 'receipt')
    .maybeSingle();
  const wasRegeneration = existing?.status === 'generated';

  let documentId = existing?.id;

  if (!documentId) {
    const { data: created, error } = await supabaseAdmin
      .from('re_documents')
      .insert({
        organization_id: orgId,
        reservation_id: context.reservation.id,
        payment_id: paymentId,
        doc_type: 'receipt',
      })
      .select('id')
      .single();

    if (error?.code === '23505') {
      // Lost a race with a concurrent generation; use the row that won.
      const { data: winner } = await supabaseAdmin
        .from('re_documents')
        .select('id')
        .eq('payment_id', paymentId)
        .eq('doc_type', 'receipt')
        .maybeSingle();
      documentId = winner?.id;
    } else if (error) {
      throw error;
    } else {
      documentId = created.id;
    }
  }
  if (!documentId) return { notFound: true };

  const receiptNumber = receiptNumberFor(documentId);
  const [branding, receiptTemplate] = await Promise.all([
    resolveBranding(orgId),
    resolveReceiptTemplate(orgId),
  ]);
  const pdf = await renderHtmlToPdf(buildReceiptHtml(context, branding, receiptNumber, receiptTemplate), { orgId, branding });

  // Timestamped rather than a deterministic {documentId}.pdf — see
  // documentService.generateDocument for why: the DB row is correctly
  // reused (one receipt per payment still enforced there), but the OLD
  // PDF's exact bytes used to be silently overwritten in storage on every
  // regenerate. storage_path always points at the latest.
  const storagePath = `${orgId}/receipts/${documentId}/${Date.now()}.pdf`;
  await uploadPdf(storagePath, pdf);

  const { data: updated, error: updateError } = await supabaseAdmin
    .from('re_documents')
    .update({ status: 'generated', generated_at: new Date().toISOString(), storage_path: storagePath })
    .eq('id', documentId)
    .eq('organization_id', orgId)
    .select()
    .single();
  if (updateError) throw updateError;

  const fileName = await documentFileName(orgId, documentId);
  return {
    document: updated,
    download_url: await createSignedUrl(storagePath, { fileName }),
    file_name: fileName,
    pdf,
    receipt_number: receiptNumber,
    was_regeneration: wasRegeneration,
    previous_storage_path: wasRegeneration ? existing.storage_path : null,
    context,
  };
}

module.exports = {
  receiptFigures,
  generateReceipt, buildReceiptHtml, loadPaymentContext, naira, METHOD_LABELS,
  // SECTION 5
  resolveReceiptTemplate,
};
