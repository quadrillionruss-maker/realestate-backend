// routes/imports.js — CSV import.
//
// This sounds like a convenience and is actually the onboarding moment. Every
// developer you demo to already has their buyers somewhere: an Excel file, a
// Google Sheet, the last system they tried. The question that decides the deal
// is not "can I create a customer" — it is "can I get my 150 existing buyers in
// here without typing them". Manually entering 150 buyers with their payment
// histories is a full day of work, and nobody does it; they say they will,
// and then they don't, and the trial dies quietly.
//
// So one CSV carries the whole picture per row: the buyer, their unit, their
// plan, and how much they have already paid.
//
// ── THE ONE RULE THAT MATTERS HERE ────────────────────────────────────────
// An import does NOT call paymentEvents.onPaymentRecorded. Historical payments
// are history: rendering 400 receipt PDFs and emailing every buyer a receipt
// for money they transferred eight months ago would be the worst possible
// first impression of a product whose pitch is that it talks to your buyers
// for you. Imported payments settle the schedule and nothing else.
//
// Everything is validated BEFORE anything is written, and `dry_run` returns
// exactly what would happen without writing at all — the preview a developer
// needs before trusting a spreadsheet they last edited in 2024.

const { UNDATED_PAID_AT } = require('../utils/paidDate');
const express = require('express');
const rateLimit = require('express-rate-limit');
const { supabaseAdmin } = require('../middleware/orgContext');
const { requirePermission } = require('../middleware/rbac');
const { requireFeature } = require('../middleware/entitlements');
const entitlements = require('../services/entitlements');
const { parseCsvToObjects, parseAmount, parseDate, dateProblem, blankIfPlaceholder } = require('../utils/csv');
const { moneyCell } = require('../utils/amount');
const { createPlanWithSchedule } = require('../services/installmentService');
const { audit } = require('../services/auditService');
const featureUsage = require('../services/featureUsageService');
const phoneRules = require('../utils/phone');
const { outrightStatus } = require('../services/saleKind');
const { lagosToday } = require('../services/overdueService');
const { addDays, isBareDate } = require('../utils/lagosTime');
const outrightSale = require('../services/outrightSaleService');
const { toKobo, toNaira } = require('../utils/money');
const router = express.Router();

const MAX_ROWS = 1000;

// TASK 3 AUDIT FIX (Important #5) — a full MAX_ROWS import does roughly nine
// sequential Supabase calls per row (this file's own comment further down),
// so one request can already mean ~9,000 database round trips. Nothing
// stood between an imports.write-level account and firing that repeatedly
// beyond the generic 600/15min global budget. Same shape and reasoning as
// routes/reports.js's exportLimiter and routes/brief.js's
// briefGenerateLimiter — keyed per user, not per IP.
const importLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.userId || req.ip,
  message: { error: 'Too many imports. Wait a few minutes and try again.' },
});

const TEMPLATES = {
  customers: {
    headers: ['full_name', 'phone', 'email', 'source', 'project', 'unit_number', 'unit_type',
      'size_sqm', 'list_price', 'total_amount', 'number_of_installments', 'frequency',
      'start_date', 'amount_paid_to_date', 'sale_type', 'pay_by_date', 'paid_date'],
    // Off-plan is the default and the example. For an outright sale write `outright` in sale_type,
    // give the price in total_amount, leave number_of_installments / frequency / start_date empty,
    // and give pay_by_date (still owing) or paid_date (paid in full on that date).
    example: ['Mrs Adeyemi Okonkwo', '08031234567', 'adeyemi@example.com', 'referral',
      'Lekki Gardens Phase 2', 'B12', '3-bed terrace', '145', '45000000', '45000000',
      '18', 'monthly', '2026-02-01', '7500000', 'off_plan', '', ''],
  },
  units: {
    headers: ['unit_number', 'unit_type', 'size_sqm', 'list_price'],
    example: ['B12', '3-bed terrace', '145', '45000000'],
  },
};

// "Download this, fill it in, upload it." The example row is included because
// a template with only headers gets filled in wrongly every time — people copy
// the shape of the data they can see.
router.get('/template/:kind', requirePermission('imports.write'), (req, res) => {
  const template = TEMPLATES[req.params.kind];
  if (!template) {
    return res.status(404).json({ error: `No template for "${req.params.kind}". Try: ${Object.keys(TEMPLATES).join(', ')}` });
  }

  const csv = [template.headers.join(','), template.example.map(quote).join(',')].join('\n');
  res.type('text/csv').attachment(`archta-${req.params.kind}-template.csv`).send(csv);
});

const quote = (value) => /[",\n]/.test(String(value)) ? `"${String(value).replace(/"/g, '""')}"` : String(value);

// AUDIT FIX (N4) — parseAmount now correctly refuses a cell holding ONLY
// currency notation ("₦", "N", "NGN") with no digits at all (csv.js's own
// header on why that used to silently read as a real zero). This catches
// what's left: a cell that genuinely parsed to the literal number 0 — a
// typo, a formula that evaluated wrong, a stray "-" someone meant as "none"
// that got coerced — which is worth a developer's eyes on it (0 is a valid
// list_price/total_amount at the database level, migrations/001's own
// check constraint allows it, so this warns rather than rejects the row).
const suspiciousZero = (raw, parsed) => parsed === 0 && String(raw ?? '').trim() !== '';

// One money cell of an uploaded file (utils/amount.js, cleanup item 1): → { value } with null for a
// blank cell, or { error } naming the column and the reason. "₦1,500,000.00" and "NGN250000" are
// formatting and read; "5E+26" (what a spreadsheet writes for a long number), "-5", "$5" and
// "250000.505" are refused. Zero is read as zero — the callers decide what a zero means.
function moneyField(record, field) {
  const raw = record[field];
  if (raw == null || String(raw).trim() === '') return { value: null };
  const cell = moneyCell(raw, { field, allowZero: true });
  return cell.ok ? { value: cell.naira } : { error: cell.message };
}

// ── Units, into a default project unless a row names its own ───────────────
// project_id (the dropdown in the import modal) is REQUIRED and is the
// default every row gets — but a row carrying its own "project" column
// overrides that default for itself alone, exactly the way the customers
// import already lets a row's own project name route it, just inverted: here
// the dropdown wins only when a row is silent, not the other way round.
router.post('/units', importLimiter, requirePermission('imports.write'), requireFeature('importWizard'), async (req, res, next) => {
  try {
    const { project_id, csv, dry_run } = req.body || {};
    if (!project_id) return res.status(400).json({ error: 'project_id is required' });
    if (!csv) return res.status(400).json({ error: 'csv is required' });

    const { data: projects } = await supabaseAdmin
      .from('re_projects').select('id, name')
      .eq('organization_id', req.orgId);

    const defaultProject = (projects || []).find((p) => p.id === project_id);
    if (!defaultProject) return res.status(404).json({ error: 'Project not found' });

    const projectByName = new Map((projects || []).map((p) => [p.name.trim().toLowerCase(), p]));

    const { records } = parseCsvToObjects(csv);
    if (!records.length) return res.status(400).json({ error: 'The file has no data rows.' });
    if (records.length > MAX_ROWS) {
      return res.status(400).json({ error: `Too many rows (${records.length}). Split the file into batches of ${MAX_ROWS}.` });
    }

    const rows = [];
    const errors = [];
    const warnings = [];
    // Keyed by project too, not just unit_number — two different projects can
    // legitimately share a unit number ("A1" in both Lekki Gardens and Ikeja
    // Heights), which a plain unit_number Set would have wrongly flagged as a
    // duplicate the moment rows could span more than one project.
    const seen = new Set();

    for (const record of records) {
      const unitNumber = (record.unit_number || '').trim();
      const priceCell = moneyField(record, 'list_price');
      const price = priceCell.value;

      if (!unitNumber) { errors.push({ row: record.__row, error: 'unit_number is required' }); continue; }
      if (priceCell.error) { errors.push({ row: record.__row, error: priceCell.error }); continue; }
      if (price == null) { errors.push({ row: record.__row, error: 'list_price must be a number' }); continue; }
      if (suspiciousZero(record.list_price, price)) {
        warnings.push({ row: record.__row, warning: `list_price parsed as ₦0 from "${record.list_price}" — check this row` });
      }

      const projectName = (record.project || '').trim();
      let project = defaultProject;
      if (projectName) {
        const resolved = projectByName.get(projectName.toLowerCase());
        if (!resolved) {
          errors.push({ row: record.__row, error: `no project named "${projectName}" in this workspace` });
          continue;
        }
        project = resolved;
      }

      const dedupeKey = `${project.id}|${unitNumber.toLowerCase()}`;
      if (seen.has(dedupeKey)) {
        errors.push({ row: record.__row, error: `duplicate unit_number "${unitNumber}" for ${project.name} in this file` });
        continue;
      }

      seen.add(dedupeKey);
      rows.push({
        organization_id: req.orgId,
        project_id: project.id,
        unit_number: unitNumber,
        unit_type: record.unit_type || null,
        size_sqm: parseAmount(record.size_sqm),
        list_price: price,
      });
    }

    // Per-project counts, so the preview can show a "project" column's
    // override actually took effect rather than trusting it silently — the
    // common case (no project column at all) still resolves to one entry.
    const byProject = [...rows.reduce((map, r) => map.set(r.project_id, (map.get(r.project_id) || 0) + 1), new Map())]
      .map(([id, count]) => ({
        project_id: id,
        project_name: (projects || []).find((p) => p.id === id)?.name || '—',
        count,
      }));

    if (dry_run) return res.json({ dry_run: true, would_create: rows.length, errors, warnings, by_project: byProject, sample: rows.slice(0, 5) });
    if (!rows.length) return res.status(400).json({ error: 'Nothing valid to import.', errors });

    const { data, error } = await supabaseAdmin.from('re_units').insert(rows).select();
    if (error?.code === '23505') {
      return res.status(409).json({ error: 'One or more unit numbers already exist in their project.', errors });
    }
    if (error) throw error;

    audit(req, {
      action: 'import.units',
      entityType: 're_units',
      entityId: project_id,
      summary: byProject.length > 1
        ? `Imported ${data.length} units across ${byProject.length} projects (default: ${defaultProject.name})`
        : `Imported ${data.length} units into ${defaultProject.name}`,
      metadata: { project_id, by_project: byProject, created: data.length, skipped: errors.length },
    });

    featureUsage.track(req.orgId, 'import_used');
    res.status(201).json({ created: data.length, errors, warnings, by_project: byProject, units: data });
  } catch (e) { next(e); }
});

// A date as the preview says it, so day and month cannot be mistaken for each other.
const readableDate = (value) => new Date(`${value}T12:00:00Z`)
  .toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Africa/Lagos' });

// ── Sale type ──────────────────────────────────────────────────────────────
// A row is an off-plan installment sale unless it says otherwise. Anything it says that is not
// one of the two is refused with the value quoted — a typo must never quietly become an
// installment plan (or an outright sale).
const SALE_TYPES = { off_plan: 'off_plan', outright: 'outright' };
function parseSaleType(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return { value: 'off_plan' };
  const key = text.toLowerCase().replace(/[\s-]+/g, '_');
  if (SALE_TYPES[key]) return { value: SALE_TYPES[key] };
  return { error: `sale_type "${text}" is not recognised — use off_plan or outright, or leave it blank for off_plan.` };
}

// A spreadsheet that has stripped the "+" from an international number leaves digits that read
// as a malformed Nigerian number. Said once, in the same words wherever a number is previewed.
function phoneNote(raw) {
  const p = phoneRules.parsePhone(raw);
  if (p.kind === 'empty') return null;
  if (!p.valid) {
    const hint = phoneRules.droppedPlusHint(raw);
    return { status: 'invalid', note: `${p.message}${hint ? ' ' + hint : ''} The buyer is still imported; nothing is sent to this number until it is corrected.` };
  }
  return p.verified ? null : { status: 'international', note: 'International number, not verified.' };
}

// ── Buyers, with their unit, plan and payment history ─────────────────────
router.post('/customers', importLimiter, requirePermission('imports.write'), requireFeature('importWizard'), async (req, res, next) => {
  try {
    const { csv, project_id, dry_run } = req.body || {};
    if (!csv) return res.status(400).json({ error: 'csv is required' });

    const { records } = parseCsvToObjects(csv);
    if (!records.length) return res.status(400).json({ error: 'The file has no data rows.' });
    if (records.length > MAX_ROWS) {
      return res.status(400).json({ error: `Too many rows (${records.length}). Split the file into batches of ${MAX_ROWS}.` });
    }

    // Existing projects, customers and units, read once. Matching row by row
    // would be 150 round trips for a 150-row file.
    const [{ data: projects }, { data: existingCustomers }, { data: existingUnits }] = await Promise.all([
      supabaseAdmin.from('re_projects').select('id, name').eq('organization_id', req.orgId),
      supabaseAdmin.from('re_customers').select('id, full_name, phone, email').eq('organization_id', req.orgId),
      supabaseAdmin.from('re_units').select('id, project_id, unit_number, status').eq('organization_id', req.orgId),
    ]);

    const projectByName = new Map((projects || []).map((p) => [p.name.trim().toLowerCase(), p]));
    // Phone is the reliable key in this market — two buyers share a surname
    // far more often than a phone number, and email is frequently blank.
    const known = buyerIndex();
    for (const customer of existingCustomers || []) known.add(customer);
    // The same rules replayed over this file, so the preview says which rows are one buyer.
    const inFile = buyerIndex();

    // So a dry run can flag "B12 is already reserved by Chidi Okafor" up front,
    // rather than the developer only discovering the conflict once the real
    // import runs and half the file has already been written.
    const unitByKey = new Map(
      (existingUnits || []).map((u) => [`${u.project_id}|${u.unit_number.trim().toLowerCase()}`, u])
    );
    const takenUnitIds = (existingUnits || []).filter((u) => u.status !== 'available').map((u) => u.id);
    const holderByUnitId = new Map();
    if (takenUnitIds.length) {
      const { data: holders } = await supabaseAdmin
        .from('re_reservations')
        .select('unit_id, created_at, re_customers(full_name)')
        .eq('organization_id', req.orgId)
        .in('unit_id', takenUnitIds)
        .neq('status', 'cancelled')
        .order('created_at', { ascending: false });
      for (const h of holders || []) {
        if (!holderByUnitId.has(h.unit_id)) holderByUnitId.set(h.unit_id, h.re_customers?.full_name || null);
      }
    }

    const plan = [];
    const errors = [];
    const warnings = [];
    // Units this file has already taken, so a second row for one fails in the preview
    // (and creates nothing) instead of at write time.
    const claimedInFile = new Map();

    for (const record of records) {
      const fullName = (record.full_name || record.name || '').trim();
      if (!fullName) { errors.push({ row: record.__row, error: 'full_name is required' }); continue; }

      const saleType = parseSaleType(record.sale_type);
      if (saleType.error) { errors.push({ row: record.__row, error: saleType.error }); continue; }
      const outright = saleType.value === 'outright';

      // Every money cell on the row is judged before anything is built from it.
      const paidCell = moneyField(record, 'amount_paid_to_date');
      const totalCell = moneyField(record, 'total_amount');
      const listCell = moneyField(record, 'list_price');
      const badCell = [paidCell, totalCell, listCell].find((c) => c.error);
      if (badCell) { errors.push({ row: record.__row, error: badCell.error }); continue; }

      const entry = {
        row: record.__row,
        sale_type: saleType.value,
        full_name: fullName,
        phone: blankIfPlaceholder(record.phone) || null,
        email: blankIfPlaceholder(record.email).toLowerCase() || null,
        source: (record.source || '').trim() || null,
        existing_customer: null,
        unit_number: (record.unit_number || '').trim() || null,
        project: null,
        plan: null,
        amount_paid: paidCell.value || 0,
        actions: [],
        conflict: null,
        // buyer_only | buyer_and_reservation | buyer_and_plan — what this row
        // actually creates, so a dry-run preview can say so plainly instead of
        // making someone read the action list to work it out.
        outcome: 'buyer_only',
      };

      const phoneIssue = entry.phone ? phoneNote(entry.phone) : null;
      if (phoneIssue) {
        entry.phone_status = phoneIssue.status;
        entry.phone_note = phoneIssue.note;
        warnings.push({ row: record.__row, warning: `phone "${entry.phone}": ${phoneIssue.note}` });
      }

      // Not an address at all: the buyer is still imported, without it, and it matches nobody.
      if (entry.email && !EMAIL_SHAPE.test(entry.email)) {
        warnings.push({ row: record.__row, warning: `email "${entry.email}" is not an email address — left blank` });
        entry.email = null;
      }

      const match = known.find(entry);
      const sameInFile = match ? null : inFile.find(entry);
      const reused = match || sameInFile;
      if (match) {
        entry.existing_customer = match.id;
        entry.actions.push('customer already exists — will be reused, not duplicated');
      } else if (sameInFile) {
        entry.actions.push(`same buyer as row ${sameInFile.row} — will not be added twice`);
      } else {
        entry.actions.push('create customer');
      }
      // A shared number is one buyer here, so a different name on it has to be seen before it is
      // imported: this row's unit and money would go on the other name.
      if (reused?.full_name && nameKey(reused.full_name) !== nameKey(fullName)) {
        warnings.push({
          row: record.__row,
          warning: `same phone or email as ${reused.full_name}${reused.row ? ` (row ${reused.row})` : ''} — `
            + `this row will be added to ${reused.full_name}, not to a new buyer called ${fullName}. `
            + 'If they are two people, give each their own phone number.',
        });
      }

      if (entry.unit_number) {
        // A row's own "project" column overrides the dropdown for that row
        // alone — the dropdown (project_id) is only the default for rows
        // that leave it blank, same priority as /imports/units above.
        const projectName = (record.project || '').trim();
        let resolved = null;
        if (projectName) {
          resolved = projectByName.get(projectName.toLowerCase());
          if (!resolved) {
            errors.push({ row: record.__row, error: `no project named "${record.project}" in this workspace` });
            continue;
          }
        } else if (project_id) {
          resolved = (projects || []).find((p) => p.id === project_id);
        }

        if (!resolved) {
          errors.push({
            row: record.__row,
            error: 'unit_number given without a project — add a "project" column to the CSV, or select a project from the dropdown above.',
          });
          continue;
        }
        entry.project = { id: resolved.id, name: resolved.name };

        const unitKey = `${resolved.id}|${entry.unit_number.toLowerCase()}`;
        const existingUnit = unitByKey.get(unitKey);
        if (claimedInFile.has(unitKey)) {
          entry.conflict = `unit ${entry.unit_number} in ${resolved.name} is also on row ${claimedInFile.get(unitKey)} of this file`;
          errors.push({ row: record.__row, error: entry.conflict });
        } else if (existingUnit && existingUnit.status !== 'available') {
          const holder = holderByUnitId.get(existingUnit.id);
          entry.conflict = `unit ${entry.unit_number} in ${resolved.name} is already ${existingUnit.status}` +
            (holder ? ` (held by ${holder})` : '');
          errors.push({ row: record.__row, error: entry.conflict });
        } else {
          entry.actions.push(`reserve unit ${entry.unit_number} in ${resolved.name}`);
          entry.outcome = 'buyer_and_reservation';
        }
      }

      const total = totalCell.value;
      const count = record.number_of_installments ? Number(record.number_of_installments) : null;
      const startDate = parseDate(record.start_date);

      const payByRaw = (record.pay_by_date || record.pay_by || '').trim();
      const paidOnRaw = (record.paid_date || record.paid_on || '').trim();

      if (!outright && payByRaw) {
        errors.push({ row: record.__row, error: 'pay_by_date is for outright sales — this row\'s sale_type is off_plan. Set sale_type to outright, or clear it.' });
        continue;
      }
      // On an installment row paid_date is when amount_paid_to_date was received.
      const receivedOn = !outright && paidOnRaw ? parseDate(paidOnRaw) : null;
      if (!outright && paidOnRaw) {
        if (!isBareDate(receivedOn)) {
          errors.push({ row: record.__row, error: dateProblem('paid_date', paidOnRaw) });
          continue;
        }
        if (receivedOn > lagosToday()) {
          errors.push({ row: record.__row, error: `paid_date ${receivedOn} is in the future` });
          continue;
        }
        if (!(entry.amount_paid > 0)) {
          errors.push({ row: record.__row, error: 'paid_date is the date amount_paid_to_date was received — fill that in, or clear paid_date.' });
          continue;
        }
      }

      if (outright) {
        // An outright sale is one amount owed by one date, not a payment plan.
        if (count || startDate || (record.frequency || '').trim()) {
          errors.push({ row: record.__row, error: 'an outright sale has no installments — leave number_of_installments, frequency and start_date empty and give pay_by_date or paid_date instead.' });
          continue;
        }
        if (!entry.unit_number) {
          errors.push({ row: record.__row, error: 'an outright sale needs a unit_number' });
          continue;
        }
        const price = total || listCell.value;
        if (suspiciousZero(record.total_amount, total)) {
          errors.push({ row: record.__row, error: `total_amount parsed as ₦0 from "${record.total_amount}" — check this value` });
          continue;
        }
        if (!price || price <= 0) {
          errors.push({ row: record.__row, error: 'an outright sale needs its price in total_amount (or list_price)' });
          continue;
        }
        const payBy = payByRaw ? parseDate(payByRaw) : null;
        const paidOn = paidOnRaw ? parseDate(paidOnRaw) : null;
        if (payByRaw && !isBareDate(payBy)) {
          errors.push({ row: record.__row, error: dateProblem('pay_by_date', payByRaw) });
          continue;
        }
        if (paidOnRaw && !isBareDate(paidOn)) {
          errors.push({ row: record.__row, error: dateProblem('paid_date', paidOnRaw) });
          continue;
        }
        if (paidOn && paidOn > lagosToday()) {
          errors.push({ row: record.__row, error: `paid_date ${paidOn} is in the future` });
          continue;
        }
        // A paid date says "paid in full on that day"; a part payment is amount_paid_to_date alone.
        if (paidOn && entry.amount_paid > 0 && toKobo(entry.amount_paid) !== toKobo(price)) {
          errors.push({ row: record.__row, error: `paid_date means paid in full, but amount_paid_to_date (₦${entry.amount_paid.toLocaleString('en-NG')}) is not the price (₦${price.toLocaleString('en-NG')}) — clear one of them.` });
          continue;
        }
        if (paidOn) entry.amount_paid = price;

        if (!entry.conflict) {
          const payByDate = payByRaw ? payBy : (paidOn || addDays(lagosToday(), await outrightSale.getPayByDays(req.orgId)));
          const status = outrightStatus({ amountDue: price, paid: entry.amount_paid, payBy: payByDate });
          entry.plan = {
            total_amount: price, number_of_installments: 1, frequency: 'monthly', start_date: payByDate,
            outright: true, paid_on: paidOn,
          };
          entry.outright_status = status.label;
          entry.actions.push(status.key === 'paid'
            ? `outright sale ₦${price.toLocaleString('en-NG')}, paid in full${paidOn ? ` on ${readableDate(paidOn)}` : ''}`
            : `outright sale ₦${price.toLocaleString('en-NG')}, pay by ${readableDate(payByDate)} — ${status.label}` +
              (status.part_paid ? ` (₦${status.balance.toLocaleString('en-NG')} balance)` : ''));
          entry.outcome = 'outright_sale';
        }
      } else if (total || count || startDate) {
        // AUDIT FIX (N4) — a plainer, more specific message than "needs
        // total_amount" for the one case that message actively misleads: a
        // value WAS given, it just parsed to ₦0 (a typo, a formula gone
        // wrong) — installmentService.buildSchedule requires a positive
        // total_amount either way, so this stays a hard error, not a
        // silent, non-blocking warning the way list_price's own zero-check
        // above is (a unit really can have a ₦0 list price at the database
        // level; a plan cannot have a ₦0 total).
        if (suspiciousZero(record.total_amount, total)) {
          errors.push({ row: record.__row, error: `total_amount parsed as ₦0 from "${record.total_amount}" — check this value` });
          continue;
        }
        if ((record.start_date || '').trim() && !startDate) {
          errors.push({ row: record.__row, error: dateProblem('start_date', record.start_date) });
          continue;
        }
        if (!total || !count || !startDate) {
          errors.push({ row: record.__row, error: 'a payment plan needs total_amount, number_of_installments AND start_date' });
          continue;
        }
        if (!Number.isInteger(count) || count < 1 || count > 120) {
          errors.push({ row: record.__row, error: 'number_of_installments must be a whole number between 1 and 120' });
          continue;
        }
        if (!entry.unit_number) {
          errors.push({ row: record.__row, error: 'a payment plan needs a unit_number to attach to' });
          continue;
        }
        if (!entry.conflict) {
          entry.plan = {
            total_amount: total,
            number_of_installments: count,
            frequency: ['monthly', 'quarterly'].includes((record.frequency || '').toLowerCase())
              ? record.frequency.toLowerCase() : 'monthly',
            start_date: startDate,
          };
          entry.actions.push(`${count} ${entry.plan.frequency} installments totalling ₦${total.toLocaleString('en-NG')}, first due ${readableDate(startDate)}`);
          entry.outcome = 'buyer_and_plan';
          if (entry.amount_paid > 0) {
            entry.plan.paid_on = receivedOn;
            entry.actions.push(`apply ₦${entry.amount_paid.toLocaleString('en-NG')} already paid${receivedOn ? ` (received ${readableDate(receivedOn)})` : ' — payment date unknown'}`);
          }
        }
      }

      // Never guess when money arrived. Without paid_date it is kept as "date unknown":
      // in the all-time total, out of the monthly figures, and you can add the date later.
      if (entry.plan && entry.amount_paid > 0 && !entry.plan.paid_on) {
        warnings.push({ row: record.__row, warning: 'no paid_date — the amount paid will be recorded with its date unknown. It counts in all-time totals, not in any month. You can add the date later.' });
      }

      // A row with a problem creates nothing at all — not even the buyer. It stays in the
      // preview, marked, so it is seen.
      if (entry.conflict) {
        entry.outcome = 'skipped';
        entry.actions = [`nothing will be created: ${entry.conflict}`];
      } else if (entry.unit_number) {
        claimedInFile.set(`${entry.project.id}|${entry.unit_number.toLowerCase()}`, record.__row);
      }

      plan.push(entry);
      if (!entry.conflict && !reused) {
        inFile.add({ full_name: entry.full_name, phone: entry.phone, email: entry.email, row: entry.row });
      }
    }
    const ready = plan.filter((entry) => !entry.conflict);

    // Plans: how many NEW buyers this file would create, replaying the run's own reuse rules
    // (a later row with an earlier row's phone or email reuses that buyer). If that goes past
    // the workspace's buyer limit the preview says so, and the real run writes NOTHING — not
    // the part that would have fit.
    const simulated = buyerIndex();
    let newBuyers = 0;
    for (const entry of ready) {
      if (entry.existing_customer || simulated.find(entry)) continue;
      newBuyers += 1;
      simulated.add(entry);
    }
    const buyerRoom = newBuyers
      ? await entitlements.checkAdd(req.orgId, 'buyers', { adding: newBuyers, batch: true })
      : { allowed: true };
    const planLimit = {
      new_buyers: newBuyers,
      allowed: buyerRoom.allowed,
      used: buyerRoom.used ?? null,
      max: buyerRoom.max ?? null,
      room: buyerRoom.room ?? (buyerRoom.max === null || buyerRoom.max === undefined ? null : Math.max(0, buyerRoom.max - (buyerRoom.used || 0))),
      message: buyerRoom.allowed ? null : buyerRoom.message,
    };

    if (dry_run) {
      return res.json({
        dry_run: true,
        rows: ready.length,
        plan_limit: planLimit,
        errors,
        warnings,
        // Everything, not a sample: this is the screen where someone decides
        // whether to trust the file, and a sample hides the row that is wrong.
        preview: plan,
      });
    }

    if (!ready.length) return res.status(400).json({ error: 'Nothing valid to import.', errors });
    if (!buyerRoom.allowed) return res.status(403).json(entitlements.denialBody(buyerRoom));

    const result = { customers_created: 0, customers_reused: 0, reservations: 0, plans: 0, payments: 0, outright_sales: 0, errors: [...errors], warnings };
    // Every historical payment this run creates, so the batch-level audit
    // entry below can answer "which rows" and not just "how many" — the
    // import itself is one event, but a dispute over one buyer's history
    // needs the id of their specific backfilled row, not just a count.
    const importedPaymentIds = [];

    // A large import (up to MAX_ROWS, ~9 sequential Supabase calls per row)
    // can run well past a typical proxy timeout. Until now the ONLY audit
    // trail was written after the entire loop finished, so an aborted run —
    // proxy timeout, a crashed dyno, the tab closed — left no record of what
    // it had actually created up to that point. Written BEFORE the loop
    // starts, and awaited, so it is durably there even if nothing else ever
    // completes.
    await audit(req, {
      action: 'import.customers.started',
      entityType: 're_customers',
      summary: `Import started: ${ready.length} rows queued`,
      metadata: { rows: ready.length },
    });
    const PROGRESS_CHECKPOINT_INTERVAL = 50;

    // Row by row rather than in bulk: a reservation needs the customer's id,
    // and a plan needs the reservation's. One bad row is skipped with its
    // reason rather than failing the other 149, and it leaves nothing behind:
    // whatever that row had already created is removed again.
    for (const [index, entry] of ready.entries()) {
      // What THIS row has made so far, undone newest first if it fails.
      const undo = [];
      const counted = [];
      const count = (key) => { result[key] += 1; counted.push(key); };
      try {
        let customerId = entry.existing_customer;
        let unit = null;

        // The unit first: it is what most often refuses a row, and refusing before the
        // buyer is written means there is no buyer to take back.
        if (entry.unit_number) {
          // Find the unit, or create it — a developer importing buyers usually
          // has not entered inventory yet, and refusing the row for that reason
          // would make them do the work twice.
          ({ data: unit } = await supabaseAdmin
            .from('re_units').select('id, status')
            .eq('organization_id', req.orgId)
            .eq('project_id', entry.project.id)
            .eq('unit_number', entry.unit_number)
            .maybeSingle());

          if (!unit) {
            const { data: created, error } = await supabaseAdmin
              .from('re_units')
              .insert({
                organization_id: req.orgId,
                project_id: entry.project.id,
                unit_number: entry.unit_number,
                list_price: entry.plan?.total_amount || 0, // an outright row's price is its list price here
              })
              .select('id, status')
              .single();
            if (error) throw error;
            unit = created;
            undo.push(() => supabaseAdmin.from('re_units').delete().eq('id', created.id).eq('organization_id', req.orgId));
          }

          if (unit.status !== 'available') {
            // Fetched fresh rather than from the dry-run prefetch: a unit can be
            // claimed by someone else between the preview and the real run.
            const { data: holderRow } = await supabaseAdmin
              .from('re_reservations')
              .select('re_customers(full_name)')
              .eq('organization_id', req.orgId)
              .eq('unit_id', unit.id)
              .neq('status', 'cancelled')
              .order('created_at', { ascending: false })
              .limit(1)
              .maybeSingle();
            const holder = holderRow?.re_customers?.full_name;
            throw new Error(`unit ${entry.unit_number} is already ${unit.status}` + (holder ? ` (held by ${holder})` : ''));
          }

          // Same conditional claim the reservations route uses: the unique
          // partial index on live reservations applies to imports too.
          const unitId = unit.id;
          const { data: claimed } = await supabaseAdmin
            .from('re_units').update({ status: 'reserved' })
            .eq('id', unitId).eq('organization_id', req.orgId).eq('status', 'available')
            .select('id');
          if (!claimed?.length) throw new Error(`unit ${entry.unit_number} was taken by another row`);
          undo.push(() => supabaseAdmin.from('re_units').update({ status: 'available' })
            .eq('id', unitId).eq('organization_id', req.orgId));
        }

        if (!customerId) {
          // An earlier row of this file may have created this buyer since the preview.
          const earlier = known.find(entry);
          if (earlier) customerId = earlier.id;
        }

        let newBuyer = false;
        if (!customerId) {
          const buyer = {
            organization_id: req.orgId,
            full_name: entry.full_name,
            phone: entry.phone,
            email: entry.email,
            source: entry.source || 'import',
          };
          // Audit C1-L4: the batch was checked once above; each buyer is still counted and
          // written under one lock (migrations/131), against the same ceiling, so a buyer added
          // elsewhere meanwhile cannot take the workspace past it. A refusal skips this row
          // with its reason, like any other row error.
          const { data: written, error } = await entitlements.writeWithinLimit(req.orgId, 'buyers', {
            rows: [buyer], adding: 1, verdict: buyerRoom,
            fallback: async () => {
              const r = await supabaseAdmin.from('re_customers').insert(buyer).select('id');
              return { data: r.data, error: r.error };
            },
          });
          if (error) throw error;
          customerId = written[0].id;
          newBuyer = true;
          count('customers_created');
          undo.push(() => supabaseAdmin.from('re_customers').delete().eq('id', written[0].id).eq('organization_id', req.orgId));
        } else {
          count('customers_reused');
        }

        if (unit) {
          // created_via marks this row as history brought in, not a sale made in the app
          // (migrations/113), so velocity figures can leave it out. Before 113 is applied
          // the column does not exist: the same insert without it.
          const insertReservation = (withMarker) => supabaseAdmin
            .from('re_reservations')
            .insert({
              organization_id: req.orgId, unit_id: unit.id, customer_id: customerId,
              ...(entry.plan?.outright ? { property_type: 'outright' } : {}),
              ...(withMarker ? { created_via: 'import' } : {}),
            })
            .select('id')
            .single();
          let { data: reservation, error: resErr } = await insertReservation(true);
          if (resErr && (resErr.code === '42703' || resErr.code === 'PGRST204')) {
            ({ data: reservation, error: resErr } = await insertReservation(false));
          }
          if (resErr) throw resErr;
          // Its plan and schedule go with it (on delete cascade).
          undo.push(() => supabaseAdmin.from('re_reservations').delete().eq('id', reservation.id).eq('organization_id', req.orgId));
          count('reservations');

          if (entry.plan) {
            let schedule;
            try {
              // Mirrors routes/reservations.js's own POST handler: a reservation with a
              // broken payment plan is worse than no reservation, because the schedule
              // is what everything else counts.
              ({ schedule } = await createPlanWithSchedule(req.orgId, {
                reservationId: reservation.id,
                totalAmount: entry.plan.total_amount,
                numberOfInstallments: entry.plan.number_of_installments,
                frequency: entry.plan.frequency,
                startDate: entry.plan.start_date,
              }));
            } catch (planErr) {
              audit(req, {
                action: 'reservation.rollback',
                entityType: 're_reservations',
                entityId: reservation.id,
                summary: `Imported reservation for unit ${entry.unit_number} rolled back — plan creation failed: ${planErr.message}`,
                metadata: { unit_id: unit.id, customer_id: customerId, reason: planErr.message, row: entry.row },
              });
              throw new Error(`plan creation failed: ${planErr.message}`);
            }
            count('plans');

            // Historical money, applied oldest installment first — which is how it
            // was actually paid, and the only ordering that leaves the right rows
            // outstanding at the end. In kobo, and batched: these are brand-new
            // schedule rows with nothing else recorded against them, so "is this one
            // fully paid" is arithmetic this loop already has.
            let remaining = toKobo(entry.amount_paid || 0);
            const paymentRows = [];
            const fullyPaidScheduleIds = [];
            for (const row of schedule) {
              if (remaining <= 0) break;
              const due = toKobo(row.amount_due);
              let applied = Math.min(remaining, due);
              // Under ₦1 left over is a rounding difference in the source file, not a
              // payment towards the next installment: it stays with this one.
              if (remaining - applied < 100) applied = remaining;
              paymentRows.push({
                organization_id: req.orgId,
                schedule_id: row.id,
                amount: toNaira(applied),
                // Every row carries it: one row of a bulk insert with a column the others
                // lack sends NULL for them, and the database refuses the whole batch.
                overpayment: 0,
                method: 'bank_transfer',
                // The date the file gives, else "date unknown" (utils/paidDate.js). Never the
                // due date: that is when money was owed, not when it came in.
                paid_at: entry.plan.paid_on || UNDATED_PAID_AT,
              });
              if (applied >= due) fullyPaidScheduleIds.push(row.id);
              remaining -= applied;
            }

            // Money paid beyond the whole schedule's total is kept on the LAST payment
            // row, the shape recordManualPayment writes: `amount` is the whole sum,
            // `overpayment` the part that exceeded what was due.
            if (remaining > 0 && paymentRows.length) {
              const last = paymentRows[paymentRows.length - 1];
              last.amount = toNaira(toKobo(last.amount) + remaining);
              last.overpayment = toNaira(remaining);
            }

            if (paymentRows.length) {
              const { data: insertedPayments, error: payErr } = await supabaseAdmin
                .from('re_payments').insert(paymentRows).select('id');
              if (payErr) throw payErr;
              // Payments are append-only: once they exist the row is kept, never undone.
              undo.length = 0;
              result.payments += paymentRows.length;
              importedPaymentIds.push(...(insertedPayments || []).map((row) => row.id));

              if (fullyPaidScheduleIds.length) {
                const { error: statusErr } = await supabaseAdmin
                  .from('re_installment_schedule')
                  .update({ status: 'paid', paid_at: entry.plan.paid_on || null })
                  .in('id', fullyPaidScheduleIds)
                  .eq('organization_id', req.orgId);
                if (statusErr) throw statusErr;
              }
            }

            if (entry.plan.outright) {
              count('outright_sales');
              // Paid in full: the sale is complete, so the reservation reads completed and the unit sold
              // (what paymentEvents.completeOutrightSale does for a live payment). No allocation letter is
              // rendered here — like receipts, a PDF per imported row is not what a history import is for;
              // one can be generated from Documents.
              if (fullyPaidScheduleIds.length) {
                await supabaseAdmin.from('re_reservations').update({ status: 'completed' })
                  .eq('id', reservation.id).eq('organization_id', req.orgId);
                await supabaseAdmin.from('re_units').update({ status: 'sold' })
                  .eq('id', unit.id).eq('organization_id', req.orgId);
              }
            }
          }
        }

        // Remembered only once the row has succeeded, so a later row never points at a
        // buyer that was taken back.
        if (newBuyer) {
          known.add({ id: customerId, full_name: entry.full_name, phone: entry.phone, email: entry.email });
        }
      } catch (err) {
        const removed = undo.length;
        for (const step of undo.reverse()) {
          const { error } = await step();
          if (error) console.warn(`[import] could not undo part of row ${entry.row}: ${error.message}`);
        }
        if (removed) for (const key of counted) result[key] -= 1;
        result.errors.push({ row: entry.row, error: err.message });
      }

      // A checkpoint every N rows, not a rewrite of the last one — a
      // re_audit_log row is append-only by design (auditService.js: "nothing
      // in this service updates or deletes re_audit_log"), so progress is a
      // trail of entries rather than one mutated row. If the request is
      // aborted mid-import, whichever checkpoint most recently completed is
      // the trace of what actually got created.
      const processed = index + 1;
      if (processed % PROGRESS_CHECKPOINT_INTERVAL === 0 || processed === ready.length) {
        await audit(req, {
          action: 'import.customers.progress',
          entityType: 're_customers',
          summary: `Import progress: ${processed}/${ready.length} rows processed — `
            + `${result.customers_created} buyers, ${result.reservations} reservations, ${result.payments} payments so far`,
          metadata: { processed, total: ready.length, ...result },
        });
      }
    }

    audit(req, {
      action: 'import.customers',
      entityType: 're_customers',
      summary: `Imported ${result.customers_created} buyers, ${result.reservations} reservations, ${result.payments} historical payments`,
      metadata: { ...result, imported_payment_ids: importedPaymentIds },
    });

    featureUsage.track(req.orgId, 'import_used');
    res.status(201).json(result);
  } catch (e) { next(e); }
});

// Two numbers are the same buyer when their normalised forms are equal (0803… and
// +234 803… are one number). This used to compare the LAST TEN DIGITS of whatever
// was written, so +44 7700 900123 and a Nigerian number sharing those ten digits
// were "the same buyer", and any garbage with ten digits at its end matched. A
// number that is not valid has no key and matches nothing.
const digits = (value) => require('../utils/phone').toWhatsAppDigits(value);

const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// "Mrs Adaeze Nwosu", "Adaeze NWOSU" and "Nwosu, Adaeze" are one name written three ways; a
// warning on those would bury the one row where the name really is somebody else's.
const TITLES = /^(mr|mrs|ms|miss|mallam|chief|dr|prof|engr|arc|barr|pastor|rev|alhaji|alhaja|hon)$/;
const nameKey = (name) => String(name || '').toLowerCase().split(/[\s,.]+/)
  .filter((word) => word && !TITLES.test(word)).sort().join(' ');

// Which buyer a row is. The phone decides. An email decides only when one side has no usable
// number: two people with different numbers who share an address (a couple, a company, an agent
// entering their own) stay two buyers.
function buyerIndex() {
  const byPhone = new Map();
  const byEmail = new Map();
  return {
    add(buyer) {
      const phone = digits(buyer.phone);
      const email = String(buyer.email || '').trim().toLowerCase();
      if (phone && !byPhone.has(phone)) byPhone.set(phone, buyer);
      if (EMAIL_SHAPE.test(email) && !byEmail.has(email)) byEmail.set(email, buyer);
    },
    find(row) {
      const phone = digits(row.phone);
      if (phone && byPhone.has(phone)) return byPhone.get(phone);
      const found = row.email ? byEmail.get(row.email) : null;
      if (!found) return null;
      return phone && digits(found.phone) ? null : found;
    },
  };
}

module.exports = router;
// For src/test/logic.test.js: the key two imported buyers are compared by.
module.exports.phoneKey = digits;
