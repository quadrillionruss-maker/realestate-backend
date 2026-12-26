// buyerExportService.js — one buyer's complete data, for an NDPA access request
// (audit C1-L15). GET /api/re/customers/:id/export?format=json|csv, owner and sales
// director only (permissions.js 'customers.exportData'), audited every time.
//
// What is in it: the buyer's profile, their reservations (with the unit and project
// they are for), every plan and installment on them, every payment against those
// installments (voided ones too, marked, because a complete record is the point — the
// same rule as the payments ledger), every message, the list of documents (what was
// issued and when, never the file or a link to it), and every logged activity.
//
// What is not: internal security fields (the portal token version), the storage
// paths of files, a document's signature image (its presence and time are listed),
// and anything about other buyers. Read with the live client (orgContext), so a
// soft-deleted row is not in it, exactly as the app shows it.
//
// Pure where it can be: shape() and toCsvRows() take data, not a database, and are
// tested directly (prepilotF.logic.js).

const { isUndated } = require('../utils/paidDate');
const { supabaseAdmin } = require('../middleware/orgContext');
const { toCsv } = require('../utils/csv');

const PAGE = 1000;

// Every row a query matches, a page at a time: PostgREST returns at most 1,000 rows a
// request, and a buyer with years of WhatsApp history can have more messages than that.
async function allRows(build) {
  const out = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await build().range(from, from + PAGE - 1);
    if (error) throw error;
    out.push(...(data || []));
    if (!data || data.length < PAGE) return out;
  }
}

// Internal fields that are not the buyer's data and say nothing about them.
const DROPPED_CUSTOMER_FIELDS = ['portal_token_version'];

async function gatherBuyerData(orgId, customerId) {
  const { data: customer, error } = await supabaseAdmin
    .from('re_customers').select('*').eq('id', customerId).eq('organization_id', orgId).maybeSingle();
  if (error) throw error;
  if (!customer) return null;

  const reservations = await allRows(() => supabaseAdmin
    .from('re_reservations')
    .select(`*,
      re_units(unit_number, block, unit_type, list_price, re_projects(name, location)),
      re_installment_plans(*, re_installment_schedule(*))`)
    .eq('organization_id', orgId)
    .eq('customer_id', customerId)
    .order('reserved_at', { ascending: true }));

  const reservationIds = reservations.map((r) => r.id);
  const scheduleIds = reservations.flatMap((r) => (r.re_installment_plans || [])
    .flatMap((p) => (p.re_installment_schedule || []).map((s) => s.id)));

  const [payments, messages, activities, documents] = await Promise.all([
    scheduleIds.length
      ? allRows(() => supabaseAdmin.from('re_payments')
        .select('id, schedule_id, amount, method, paid_at, paystack_reference, payer_name, vat_amount, vat_rate, vat_inclusive, overpayment, reallocated_from_payment_id, voided_at, void_reason, created_at')
        .eq('organization_id', orgId).in('schedule_id', scheduleIds).order('paid_at', { ascending: true }))
      : [],
    allRows(() => supabaseAdmin.from('re_messages')
      .select('id, sender_type, message, read_at, created_at')
      .eq('organization_id', orgId).eq('customer_id', customerId).order('created_at', { ascending: true })),
    allRows(() => supabaseAdmin.from('re_activities')
      .select('id, activity_type, notes, outcome, created_at')
      .eq('organization_id', orgId).eq('customer_id', customerId).order('created_at', { ascending: true })),
    reservationIds.length
      ? allRows(() => supabaseAdmin.from('re_documents')
        .select('id, reservation_id, payment_id, doc_type, status, version, generated_at, created_at, signed_at, signature_type, superseded_at')
        .eq('organization_id', orgId).in('reservation_id', reservationIds).order('created_at', { ascending: true }))
      : [],
  ]);

  return {
    customer, reservations, messages, activities, documents,
    // A payment whose date nobody knows says so, never 1 January 1970.
    payments: payments.map((p) => (isUndated(p) ? { ...p, paid_at: 'Date unknown' } : p)),
  };
}

// The export's JSON shape: one object, sections in a fixed order.
function shape(raw, { now = new Date() } = {}) {
  const buyer = { ...raw.customer };
  for (const field of DROPPED_CUSTOMER_FIELDS) delete buyer[field];

  const reservations = (raw.reservations || []).map((r) => {
    const { re_units: unit, re_installment_plans: plans, ...reservation } = r;
    return {
      ...reservation,
      unit: unit ? {
        unit_number: unit.unit_number ?? null, block: unit.block ?? null, unit_type: unit.unit_type ?? null,
        list_price: unit.list_price ?? null,
        project: unit.re_projects ? { name: unit.re_projects.name ?? null, location: unit.re_projects.location ?? null } : null,
      } : null,
      plans: (plans || []).map(({ re_installment_schedule: schedule, ...plan }) => ({
        ...plan,
        installments: [...(schedule || [])].sort((a, b) => (a.installment_number || 0) - (b.installment_number || 0)),
      })),
    };
  });

  return {
    exported_at: now.toISOString(),
    about: 'Everything this workspace holds about one buyer, for a data access request. '
      + 'Voided payments are included and marked (voided_at). Document files are listed, not attached.',
    buyer,
    reservations,
    payments: (raw.payments || []).map((p) => ({ ...p, voided: Boolean(p.voided_at) })),
    messages: raw.messages || [],
    documents: raw.documents || [],
    activities: raw.activities || [],
    counts: {
      reservations: reservations.length,
      installments: reservations.reduce((n, r) => n + r.plans.reduce((m, p) => m + p.installments.length, 0), 0),
      payments: (raw.payments || []).length,
      messages: (raw.messages || []).length,
      documents: (raw.documents || []).length,
      activities: (raw.activities || []).length,
    },
  };
}

// An object flattened to dotted keys: { unit: { project: { name } } } → unit.project.name.
// Arrays inside a record (rare: jsonb columns) are kept as JSON text.
function flatten(value, prefix = '', out = {}) {
  for (const [key, v] of Object.entries(value || {})) {
    const name = prefix ? `${prefix}.${key}` : key;
    if (v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date)) flatten(v, name, out);
    else out[name] = Array.isArray(v) ? JSON.stringify(v) : v;
  }
  return out;
}

// The CSV is "long": one row per field — section, record id, field, value — so every
// section (with its own columns) fits one file without losing anything, and a
// spreadsheet can filter it by section.
function toCsvRows(exported) {
  const rows = [];
  const add = (section, record) => {
    const flat = flatten(record);
    for (const [field, value] of Object.entries(flat)) {
      rows.push({ section, record_id: record.id ?? '', field, value: value === null || value === undefined ? '' : value });
    }
  };
  add('buyer', exported.buyer);
  for (const r of exported.reservations) {
    const { plans, ...reservation } = r;
    add('reservation', reservation);
    for (const p of plans) {
      const { installments, ...plan } = p;
      add('plan', plan);
      for (const i of installments) add('installment', i);
    }
  }
  for (const p of exported.payments) add('payment', p);
  for (const m of exported.messages) add('message', m);
  for (const d of exported.documents) add('document', d);
  for (const a of exported.activities) add('activity', a);
  return rows;
}

function toCsvText(exported) {
  return toCsv([['section', 'section'], ['record_id', 'record_id'], ['field', 'field'], ['value', 'value']], toCsvRows(exported));
}

module.exports = { gatherBuyerData, shape, toCsvRows, toCsvText, flatten, DROPPED_CUSTOMER_FIELDS };
