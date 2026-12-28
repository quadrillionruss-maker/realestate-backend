// legalCaseService.js — Legal and Recovery, SECTION 8.
//
// A case is a human decision (POST /legal-cases, owner only), never
// automatic — a reservation reaching escalation_stage 'legal'
// (escalationService.js) only ever SURFACES the "Open legal case" button,
// the same way every other AI/rule-driven recommendation in this product
// proposes and a human acts (CLAUDE.md's "Every AI output is a proposal").
const fs = require('fs');
const path = require('path');
const { supabaseAdmin } = require('../middleware/orgContext');
const { renderHtmlToPdf } = require('./pdfAdapter');
const { escapeHtml } = require('../utils/escapeHtml');
const { resolveBranding } = require('./brandingService');
const { fillPlaceholders } = require('./documentService');
const { uploadPdf } = require('./documentStorage');
const { contractValue, waivedKobo } = require('./restructureService');
const { isOpenPastDue, overdueThroughDate } = require('./overdueService');
const { isInstallmentPlan } = require('./saleKind');
const { lagosTodayDate, monthStartOfDate } = require('../utils/lagosTime');
const { toKobo, toNaira, nairaDecimals } = require('../utils/money');
const { parseNaira } = require('../utils/amount');
const { audit, auditSystem } = require('./auditService');
const projectTimeline = require('./projectTimelineService');
const { lagosToday } = require('./overdueService');

const TEMPLATE_PATH = path.join(__dirname, '../templates/demand_letter.html');
const STATUSES = ['active', 'settled', 'judgment_obtained', 'withdrawn', 'closed'];

const naira = (amount) => {
  const n = Number(amount || 0);
  return (n < 0 ? '-' : '') + '₦' + Math.abs(n).toLocaleString('en-NG', nairaDecimals(n));
};
// AUDIT FIX (N2) — timeZone pinned to Africa/Lagos, not the server's own
// (UTC on Render). Without it, a demand letter generated in the 23:00-23:59
// UTC window — already past midnight in Lagos — printed yesterday's date.
const formatDate = (value) =>
  new Date(value).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Africa/Lagos' });
const asArray = (value) => (Array.isArray(value) ? value : value ? [value] : []);

// What the demand letter's own figures are built from — the identical shape
// portalService.loadPortalAccount and the buyer portal already compute a
// buyer's contracted/paid/outstanding totals from, so a demand letter and a
// buyer's own portal never disagree about what they owe.
async function paymentHistory(orgId, reservationId) {
  const { data: reservation, error } = await supabaseAdmin
    .from('re_reservations')
    .select(`
      id, reserved_at, property_type,
      re_customers(full_name, email, phone),
      re_units(unit_number, re_projects(name, location)),
      re_installment_plans(
        id, status, total_amount, original_total_amount, carried_amount_paid,
        re_installment_schedule(id, status, amount_due, due_date)
      )`)
    .eq('id', reservationId)
    .eq('organization_id', orgId)
    .maybeSingle();
  if (error) throw error;
  if (!reservation) return null;

  let totalContracted = 0;
  let totalPaid = 0;
  let missedInstallments = 0;
  const scheduleIds = [];

  for (const plan of asArray(reservation.re_installment_plans)) {
    if (plan.status !== 'superseded') totalContracted += contractValue(plan);
    for (const row of plan.re_installment_schedule || []) scheduleIds.push(row.id);
  }

  const { data: payments, error: payError } = scheduleIds.length
    ? await supabaseAdmin
        .from('re_payments')
        .select('schedule_id, amount, reallocated_from_payment_id')
        .in('schedule_id', scheduleIds)
        .is('voided_at', null)
    : { data: [] };
  // A letter demanding money must never be written from a failed read.
  if (payError) throw payError;
  totalPaid = (payments || [])
    .filter((p) => !p.reallocated_from_payment_id)
    .reduce((sum, p) => sum + Number(p.amount || 0), 0);

  const paidByRow = new Map();
  for (const p of payments || []) paidByRow.set(p.schedule_id, (paidByRow.get(p.schedule_id) || 0) + Math.round(Number(p.amount || 0) * 100));
  const waived = waivedKobo(asArray(reservation.re_installment_plans), paidByRow) / 100;

  // Missed = past its cutoff and still owing, on the live plan (overdueService's one definition,
  // so the letter counts what the screens count). An outright sale has none (saleKind.js).
  const throughDate = overdueThroughDate();
  for (const plan of asArray(reservation.re_installment_plans)) {
    if (plan.status === 'superseded' || !isInstallmentPlan(reservation)) continue;
    for (const row of plan.re_installment_schedule || []) {
      if (isOpenPastDue(row, throughDate)
        && Math.round(Number(row.amount_due || 0) * 100) > (paidByRow.get(row.id) || 0)) missedInstallments += 1;
    }
  }

  return {
    reservation,
    totalContracted: Math.round(totalContracted * 100) / 100,
    totalPaid: Math.round(totalPaid * 100) / 100,
    waived,
    outstanding: Math.max(0, Math.round((totalContracted - totalPaid - waived) * 100) / 100),
    missedInstallments,
  };
}

async function generateDemandLetter(orgId, reservationId) {
  const history = await paymentHistory(orgId, reservationId);
  if (!history) throw Object.assign(new Error('Reservation not found'), { statusCode: 404 });

  const branding = await resolveBranding(orgId);
  const { reservation } = history;
  const customer = reservation.re_customers || {};
  const unit = reservation.re_units || {};
  const project = unit.re_projects || {};

  const companyName = branding.brand_company_name || branding.company_name || branding.full_name || 'Our Company';
  // Audit C2-L9: only a file in our own public-assets bucket (brandingService.safeLogoUrl).
  const { safeLogoUrl } = require('./brandingService');
  const logoUrl = safeLogoUrl(branding.brand_logo_url) || safeLogoUrl(branding.logo_url);
  const logoBlock = logoUrl
    ? `<img src="${escapeHtml(logoUrl)}" alt="${escapeHtml(companyName)}">`
    : '';
  const companyAddress = branding.brand_address || branding.address || '';

  const html = fillPlaceholders(
    fs.readFileSync(TEMPLATE_PATH, 'utf8'),
    {
      COMPANY_NAME: companyName,
      COMPANY_ADDRESS_BLOCK: companyAddress,
      LOGO_BLOCK: logoBlock,
      REFERENCE_NUMBER: `DEMAND-${reservation.id.slice(0, 8).toUpperCase()}-${Date.now()}`,
      DATE: formatDate(new Date()),
      CUSTOMER_NAME: customer.full_name || 'Valued Customer',
      // re_customers carries no address column (migrations/001) — a demand
      // letter's own legal weight comes from the amounts and the deadline,
      // not from a postal address this product has never collected, so this
      // degrades to "on file" rather than blocking generation on a field
      // that does not exist anywhere in the schema to fill in.
      CUSTOMER_ADDRESS_BLOCK: 'Address on file with the developer',
      CUSTOMER_SALUTATION: customer.full_name || 'Sir/Madam',
      PROJECT_NAME: project.name || 'the development',
      PROJECT_LINE: [project.name, project.location].filter(Boolean).join(', '),
      UNIT_NUMBER: unit.unit_number || '—',
      TOTAL_CONTRACTED: naira(history.totalContracted),
      TOTAL_PAID: naira(history.totalPaid),
      // Without this line contracted less paid does not equal outstanding.
      WAIVED_ROW: history.waived > 0 ? `<tr><td>Amount Waived</td><td>${escapeHtml(naira(history.waived))}</td></tr>` : '',
      AMOUNT_OUTSTANDING: naira(history.outstanding),
      MISSED_INSTALLMENTS: String(history.missedInstallments),
    },
    ['LOGO_BLOCK', 'WAIVED_ROW']
  );

  return { html, history, branding };
}

// Renders, stores as an ordinary re_documents row (doc_type 'demand_letter',
// migrations/033) and returns it — reusing the exact render → store →
// signed-URL path documentService.js already established, rather than a
// second storage convention for one more PDF type.
async function storeDemandLetter(orgId, reservationId) {
  const { html, branding } = await generateDemandLetter(orgId, reservationId);
  const pdf = await renderHtmlToPdf(html, { orgId, branding });
  const storagePath = `${orgId}/${reservationId}/demand_letter-${Date.now()}.pdf`;
  await uploadPdf(storagePath, pdf);

  const { data, error } = await supabaseAdmin
    .from('re_documents')
    .insert({
      organization_id: orgId,
      reservation_id: reservationId,
      doc_type: 'demand_letter',
      status: 'generated',
      storage_path: storagePath,
      generated_at: new Date().toISOString(),
    })
    .select()
    .single();
  if (error) throw error;
  return data;
}

// ── The demand letter, prepared after the response (audit C1-L12) ───────────
// Rendering took over a minute on staging, inside the request that opened the case.
// It now runs after the response: the case is recorded and answered at once, and
// the letter appears on the case when it is ready. A failure is audited (so the
// owner can see it on the case's history) and the case offers "Generate demand
// letter" again. Returns the background job's promise, for tests; callers do not
// wait on it. Calls through module.exports so a test can stand in for the render.
function queueDemandLetter(orgId, reservationId, caseId) {
  return new Promise((resolve) => setImmediate(resolve)).then(async () => {
    try {
      const doc = await module.exports.storeDemandLetter(orgId, reservationId);
      await auditSystem({
        orgId, action: 'legal.demand_letter_generated', entityType: 're_legal_cases', entityId: caseId,
        summary: 'Demand letter generated for the legal case', metadata: { reservation_id: reservationId, document_id: doc?.id || null },
      });
      return doc;
    } catch (err) {
      console.warn('[legal] could not generate demand letter:', err.message);
      await auditSystem({
        orgId, action: 'legal.demand_letter_failed', entityType: 're_legal_cases', entityId: caseId,
        summary: 'The demand letter could not be generated — use "Generate demand letter" on the case to try again',
        metadata: { reservation_id: reservationId },
      });
      return null;
    }
  });
}

// What the owner may send the buyer once a case is open. A DRAFT: Archta sends
// nothing (audit C1-L12, ruled — it used to WhatsApp the buyer automatically).
function draftLegalNotice(customerName) {
  return `Dear ${customerName || 'Sir/Madam'}, your account has been escalated to legal recovery due to `
    + 'outstanding arrears. A formal demand letter has been issued. Please contact our office urgently '
    + 'to resolve this matter.';
}

// The task that carries the draft, for the person who opened the case. Titled with
// the case (so two cases for one buyer are two tasks); filed once (the open AI-task
// title index). Never fails the case: the case is the record that matters.
async function fileLegalNoticeTask(req, legalCase, customer) {
  const name = customer?.full_name || 'the buyer';
  const title = `Legal case opened — decide whether to send ${name} the drafted notice (case ${String(legalCase.id).slice(0, 8)})`;
  const notes = [
    'Nothing has been sent to the buyer. Below is a drafted message; review it, and send it yourself by WhatsApp, SMS or letter if and when you decide to — or close this task.',
    'Drafted message:',
    draftLegalNotice(customer?.full_name),
    'The demand letter is being prepared and appears on the legal case (Legal → the case) when it is ready. If it is not there, use "Generate demand letter" on the case.',
  ].join('\n\n');
  try {
    const { data, error } = await supabaseAdmin.from('re_tasks').insert({
      organization_id: req.orgId,
      assigned_to: req.userId || null,
      related_reservation_id: legalCase.reservation_id,
      title,
      notes,
      due_date: lagosToday(),
      source: 'ai',
    }).select('id').single();
    if (error) {
      if (error.code !== '23505') console.warn('[legal] could not file the drafted-notice task:', error.message);
      return null;
    }
    return data;
  } catch (err) {
    console.warn('[legal] could not file the drafted-notice task:', err.message);
    return null;
  }
}

// ── Cases ──────────────────────────────────────────────────────────────
async function openCase(req, { customerId, reservationId, lawyerName, lawyerPhone, lawyerEmail, notes }) {
  if (!customerId || !reservationId) {
    throw Object.assign(new Error('customer_id and reservation_id are required'), { statusCode: 400 });
  }

  const { data: reservation } = await supabaseAdmin
    .from('re_reservations')
    .select('id, customer_id, re_units(project_id)')
    .eq('id', reservationId)
    .eq('organization_id', req.orgId)
    .maybeSingle();
  if (!reservation || reservation.customer_id !== customerId) {
    return { notFound: true };
  }

  const { data: legalCase, error } = await supabaseAdmin
    .from('re_legal_cases')
    .insert({
      organization_id: req.orgId,
      customer_id: customerId,
      reservation_id: reservationId,
      opened_by: req.userId,
      lawyer_name: lawyerName || null,
      lawyer_phone: lawyerPhone || null,
      lawyer_email: lawyerEmail || null,
      notes: notes || null,
    })
    .select()
    .single();
  if (error) {
    if (error.code === '23505') {
      throw Object.assign(new Error('This reservation already has an active legal case.'), { statusCode: 409 });
    }
    throw error;
  }

  audit(req, {
    action: 'legal.case_opened',
    entityType: 're_legal_cases',
    entityId: legalCase.id,
    summary: `Legal case opened for reservation ${reservationId}`,
    metadata: { customer_id: customerId, reservation_id: reservationId, demand_letter: 'queued', buyer_messaged: false },
  });

  // Audit C1-L12 (ruled): no automatic WhatsApp, and no rendering in this request.
  // The buyer is sent NOTHING; the person who opened the case gets a task with a
  // drafted message, and the demand letter is prepared after the response.
  const { data: customer } = await supabaseAdmin
    .from('re_customers').select('full_name').eq('id', customerId).maybeSingle();
  const task = await fileLegalNoticeTask(req, legalCase, customer);
  module.exports.queueDemandLetter(req.orgId, reservationId, legalCase.id);

  // SECTION 7 (feature expansion) — longitudinal project timeline.
  if (reservation.re_units?.project_id) {
    await projectTimeline.logEvent(req.orgId, reservation.re_units.project_id, 'legal_action', {
      reservation_id: reservationId, customer_id: customerId, customer_name: customer?.full_name || null,
      legal_case_id: legalCase.id,
    });
  }

  return { ...legalCase, demand_letter: null, demand_letter_status: 'queued', task_id: task?.id || null };
}

// "Generate demand letter" on a case (one that failed, or a fresh one after the
// figures moved). Queued the same way; answers at once.
async function requestDemandLetter(orgId, caseId) {
  const { data: legalCase, error } = await supabaseAdmin
    .from('re_legal_cases').select('id, reservation_id').eq('id', caseId).eq('organization_id', orgId).maybeSingle();
  if (error) throw error;
  if (!legalCase) return { notFound: true };
  module.exports.queueDemandLetter(orgId, legalCase.reservation_id, legalCase.id);
  return { queued: true, case_id: legalCase.id };
}

async function listCases(orgId, status = null) {
  let query = supabaseAdmin
    .from('re_legal_cases')
    .select(`
      *, re_customers(id, full_name, phone, email),
      re_reservations(id, escalation_stage, re_units(unit_number, re_projects(name)))
    `)
    .eq('organization_id', orgId)
    .order('created_at', { ascending: false });
  if (status) query = query.eq('status', status);

  const { data, error } = await query;
  if (error) throw error;
  return data || [];
}

async function getCase(orgId, id) {
  const { data, error } = await supabaseAdmin
    .from('re_legal_cases')
    .select(`
      *, re_customers(id, full_name, phone, email),
      re_reservations(id, escalation_stage, re_units(unit_number, re_projects(name)))
    `)
    .eq('id', id)
    .eq('organization_id', orgId)
    .maybeSingle();
  if (error) throw error;
  if (!data) return null;

  const { data: demandLetters } = await supabaseAdmin
    .from('re_documents')
    .select('id, status, generated_at')
    .eq('organization_id', orgId)
    .eq('reservation_id', data.reservation_id)
    .eq('doc_type', 'demand_letter')
    .order('generated_at', { ascending: false });
  data.demand_letters = demandLetters || [];

  return data;
}

async function updateCase(req, id, updates) {
  const patch = {};
  if (updates.status !== undefined) {
    if (!STATUSES.includes(updates.status)) {
      throw Object.assign(new Error(`status must be one of: ${STATUSES.join(', ')}`), { statusCode: 400 });
    }
    patch.status = updates.status;
  }
  for (const field of ['lawyer_name', 'lawyer_phone', 'lawyer_email', 'notes']) {
    if (updates[field] !== undefined) patch[field] = updates[field] || null;
  }
  if (updates.demand_letter_sent_at !== undefined) patch.demand_letter_sent_at = updates.demand_letter_sent_at || null;
  // Blank or null clears it; anything given follows the one amount rule (zero is a real settlement:
  // "withdrawn, nothing paid").
  if (updates.settlement_amount !== undefined) {
    patch.settlement_amount = parseNaira(updates.settlement_amount, { field: 'settlement_amount', allowZero: true, required: false });
  }
  if (updates.settlement_date !== undefined) patch.settlement_date = updates.settlement_date || null;
  if (updates.court_dates !== undefined) {
    if (!Array.isArray(updates.court_dates)) {
      throw Object.assign(new Error('court_dates must be an array'), { statusCode: 400 });
    }
    patch.court_dates = updates.court_dates;
  }

  if (!Object.keys(patch).length) {
    throw Object.assign(new Error('No updatable fields provided'), { statusCode: 400 });
  }
  patch.updated_at = new Date().toISOString();

  const { data, error } = await supabaseAdmin
    .from('re_legal_cases')
    .update(patch)
    .eq('id', id)
    .eq('organization_id', req.orgId)
    .select()
    .maybeSingle();
  if (error) {
    if (error.code === '23505') {
      throw Object.assign(new Error('This reservation already has an active legal case.'), { statusCode: 409 });
    }
    throw error;
  }
  if (!data) return { notFound: true };

  audit(req, {
    action: 'legal.case_updated',
    entityType: 're_legal_cases',
    entityId: data.id,
    summary: `Legal case updated: ${Object.keys(patch).filter((k) => k !== 'updated_at').join(', ')}`,
    metadata: patch,
  });

  return data;
}

// Reports screen's "Legal cases" section (owner only) — active count, total
// amount currently in dispute (the live outstanding balance on each active
// case's own reservation, not a stored figure — an active case's exposure
// changes every time the buyer pays anything, same reasoning
// investorReportService already gives for reading balances live rather than
// caching them), and what settled this calendar month.
async function summary(orgId) {
  const { data: cases, error } = await supabaseAdmin
    .from('re_legal_cases')
    .select('id, status, reservation_id, settlement_amount, settlement_date')
    .eq('organization_id', orgId);
  if (error) throw error;

  const rows = cases || [];
  const active = rows.filter((c) => c.status === 'active');

  let totalInDispute = 0;
  for (const legalCase of active) {
    try {
      const history = await paymentHistory(orgId, legalCase.reservation_id);
      if (history) totalInDispute += history.outstanding;
    } catch (err) {
      console.warn('[legal] could not compute exposure for case', legalCase.id, err.message);
    }
  }

  // The first of the current LAGOS month (lagosTime.js), not the UTC one.
  const monthStartIso = monthStartOfDate(lagosTodayDate());
  const settledThisMonth = rows.filter((c) => c.status === 'settled'
    && c.settlement_date && c.settlement_date >= monthStartIso);

  return {
    active_count: active.length,
    total_in_dispute: toNaira(toKobo(totalInDispute)),
    settled_this_month_count: settledThisMonth.length,
    settled_this_month_amount: toNaira(settledThisMonth.reduce((sum, c) => sum + toKobo(c.settlement_amount || 0), 0)),
  };
}

module.exports = {
  STATUSES, openCase, listCases, getCase, updateCase, summary, generateDemandLetter, storeDemandLetter, paymentHistory,
  queueDemandLetter, requestDemandLetter, draftLegalNotice,
};
