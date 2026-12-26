// inquiryService.js — the funnel's data foundation (Sales Velocity Intelligence, batch A).
//
// Who asked about a unit and has not bought, when each of them reached each stage,
// and which reservation an inquiry became. It records; it computes no conversion rate
// and predicts nothing (batch B reads what this writes).
//
// ── WHAT IS RECORDED, AND WHAT IS NOT ──────────────────────────────────────
// Three stages are typed in by staff (inquiry, qualified, inspection) and one terminal
// outcome (lost). They live in re_inquiry_stage_events, one LIVE event per stage per
// inquiry (a unique index), and the inquiry's own status / current_stage /
// last_stage_at are derived from them by a database trigger — this file never writes
// them. The three later stages (reservation, initial payment, completed sale) are
// NOT recorded here at all: a reservation, its payments and its status are the
// record, and a copy would go on saying "reserved" after a cancellation.
//
// An inquiry is attached to an ordinary re_customers row, so a prospect who buys
// needs no merge, and the NDPR erasure that already exists for a buyer is the one
// that covers a prospect (an inquiry cascades with its person).
//
// ── ROLES ───────────────────────────────────────────────────────────────────
// permissions.js decides who may open and write; THIS file decides how much. A Sales
// Executive sees an inquiry when it is assigned to one of their re_sales_reps rows
// (salesRepIdsFor — never sales_rep_id = userId) or they logged it themselves.
//
// ── NDPR ────────────────────────────────────────────────────────────────────
// Logging an inquiry requires the staff member to attest the person was told how their
// details are used (notice_given_at). No free text is stored on an inquiry or an
// event; reasons are codes (config/salesFunnel.js), and any detail goes into an
// ordinary activity note, which erasure already scrubs. Audit entries carry ids, never
// names. fileRetentionReviews() puts long-inactive prospects in front of the owner as
// ordinary erasure requests — it never deletes anything.

const { supabaseAdmin, supabaseRaw } = require('../middleware/orgContext');
const { can, isOwnRecordsOnly, salesRepIdsFor } = require('../middleware/rbac');
const { audit, auditSystem } = require('./auditService');
const approvals = require('./approvalService');
const env = require('../config/env');
const cfg = require('../config/salesFunnel');
const rules = require('./funnelRules');
const { toKobo, toNaira } = require('../utils/money');
const phoneState = require('../utils/phoneState');
const { lagosDateOf, lagosDayStartInstant, isBareDate } = require('../utils/lagosTime');

const MIGRATION_HINT = 'Inquiries need migrations 113_sales_funnel_foundation.sql and 116_sales_funnel_decisions.sql applied to this database.';
const PHONE_MIGRATION_HINT = 'Matching people by phone number needs migration 114_phone_normalisation.sql applied to this database.';
const DAY_MS = 86_400_000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SELECT_ONE = [
  '*',
  're_customers!inner(id, full_name, phone, email, deleted_at, created_by_user_id, anonymised_at, erasure_partial_at)',
  're_projects(id, name)',
  're_sales_reps(id, users(full_name, email))',
].join(', ');

function httpError(statusCode, message, extra = {}) {
  return Object.assign(new Error(message), { statusCode, ...extra });
}
const shortId = (id) => String(id).slice(0, 8);

// A table or column the migration adds, missing: the code is deployed before the schema.
function isMissingMigration(err) {
  const code = String(err?.code || '');
  return code === 'PGRST205' || code === 'PGRST204' || code === '42P01' || code === '42703';
}
function fail(err) {
  if (isMissingMigration(err)) return httpError(503, MIGRATION_HINT);
  return err;
}

// ═══ Pure: the stage configuration ═════════════════════════════════════════

// A workspace's stored funnel_stage_config → the six stages as the screens draw
// them. Unknown keys, non-strings and absurd lengths in the stored value are
// ignored, so a malformed row can only fall back to the defaults.
function resolveStageConfig(stored) {
  const labels = stored && typeof stored.labels === 'object' && stored.labels ? stored.labels : {};
  const disabled = new Set(Array.isArray(stored?.disabled) ? stored.disabled : []);
  return cfg.STAGES.map((s) => {
    const raw = typeof labels[s.key] === 'string' ? labels[s.key].trim() : '';
    const label = raw && raw.length <= cfg.MAX_LABEL_LENGTH ? raw : s.label;
    return {
      key: s.key, label, default_label: s.label, recorded: s.recorded, optional: s.optional,
      enabled: !(s.optional && disabled.has(s.key)),
    };
  });
}

// What the owner or a director submits → what is stored, or a 400.
function validateStageConfigInput(body) {
  const input = body || {};
  const labels = {};
  if (input.labels !== undefined) {
    if (typeof input.labels !== 'object' || input.labels === null || Array.isArray(input.labels)) {
      throw httpError(400, 'labels must be an object of stage name → label.');
    }
    for (const [key, value] of Object.entries(input.labels)) {
      if (!cfg.STAGE_KEYS.includes(key)) throw httpError(400, `Unknown stage "${key}".`);
      const text = String(value ?? '').replace(/[\u0000-\u001f\u007f<>]/g, '').replace(/\s+/g, ' ').trim();
      if (!text) continue;                 // blank = back to the default name
      if (text.length > cfg.MAX_LABEL_LENGTH) throw httpError(400, `A stage name can be at most ${cfg.MAX_LABEL_LENGTH} characters.`);
      labels[key] = text;
    }
    const seen = new Map();
    for (const s of cfg.STAGES) {
      const shown = (labels[s.key] || s.label).toLowerCase();
      if (seen.has(shown)) throw httpError(400, `Two stages cannot both be called "${labels[s.key] || s.label}".`);
      seen.set(shown, s.key);
    }
  }
  let disabled = [];
  if (input.disabled !== undefined) {
    if (!Array.isArray(input.disabled)) throw httpError(400, 'disabled must be a list of stage keys.');
    for (const key of input.disabled) {
      if (!cfg.OPTIONAL_STAGE_KEYS.includes(key)) throw httpError(400, `Only the optional stages can be switched off (${cfg.OPTIONAL_STAGE_KEYS.join(', ')}).`);
    }
    disabled = [...new Set(input.disabled)];
  }
  return { labels, disabled };
}

// ═══ Pure: a budget, a unit type, a minimum initial payment ════════════════

const MAX_NAIRA = 999_999_999_999.99;   // what numeric(14,2) holds

// A positive naira amount with at most two decimals, or null when nothing was sent.
function parseNaira(value, name) {
  if (value === undefined || value === null || value === '') return null;
  const text = typeof value === 'number' ? String(value) : String(value).trim();
  const amount = Number(text);
  if (!/^\d+(\.\d{1,2})?$/.test(text) || !(amount > 0) || amount > MAX_NAIRA) {
    throw httpError(400, `${name} must be an amount in naira above zero, with at most two decimals.`);
  }
  return toNaira(toKobo(amount));
}

// The workspace's distinct unit types, one per normalised value, as typed on a unit.
function unitTypeChoices(units) {
  const byKey = new Map();
  for (const u of units || []) {
    const key = rules.normaliseUnitType(u.unit_type);
    if (!key || key === 'other' || byKey.has(key)) continue;
    byKey.set(key, String(u.unit_type).replace(/\s+/g, ' ').trim());
  }
  return [...byKey].map(([value, label]) => ({ value, label })).sort((a, b) => a.label.localeCompare(b.label));
}

// What the form sent → { interest_unit_type, interest_unit_type_key }. The key is the
// normalised value that can be counted; the text is what was typed (or the listed name).
function resolveUnitType(input, choices) {
  const typed = String(input.interest_unit_type || '').replace(/\s+/g, ' ').trim().slice(0, 60) || null;
  const picked = rules.normaliseUnitType(input.interest_unit_type_key);
  const listed = (key) => choices.find((c) => c.value === key);
  if (picked && picked !== 'other') {
    const choice = listed(picked);
    if (!choice) throw httpError(400, 'Choose a unit type from the list, or "Other".');
    return { interest_unit_type: choice.label.slice(0, 60), interest_unit_type_key: choice.value };
  }
  if (!typed) return { interest_unit_type: null, interest_unit_type_key: picked === 'other' ? 'other' : null };
  const key = rules.normaliseUnitType(typed);
  return { interest_unit_type: typed, interest_unit_type_key: listed(key) ? key : 'other' };
}

// The stored pair → what the screens and the rule read.
function resolveMinimumInitial(row) {
  if (row?.funnel_min_initial_amount != null) return { type: 'amount', value: Number(row.funnel_min_initial_amount) };
  if (row?.funnel_min_initial_percent != null) return { type: 'percent', value: Number(row.funnel_min_initial_percent) };
  return { type: 'none', value: null };
}

// What the owner or a director submits → the two columns, or a 400.
function validateMinimumInitialInput(input) {
  const type = input?.type;
  const off = { funnel_min_initial_amount: null, funnel_min_initial_percent: null };
  if (type === 'none') return off;
  if (type === 'amount') {
    const amount = parseNaira(input.value, 'The minimum initial payment');
    if (amount === null) throw httpError(400, 'Enter the minimum initial payment.');
    return { ...off, funnel_min_initial_amount: amount };
  }
  if (type === 'percent') {
    const text = String(input.value ?? '').trim();
    const percent = Number(text);
    if (!/^\d+(\.\d{1,2})?$/.test(text) || !(percent > 0) || percent > 100) {
      throw httpError(400, 'The minimum initial payment as a percentage must be above 0 and at most 100, with at most two decimals.');
    }
    return { ...off, funnel_min_initial_percent: percent };
  }
  throw httpError(400, 'minimum_initial_payment.type must be none, amount or percent.');
}

// ═══ Pure: dating a stage ══════════════════════════════════════════════════

// A staff-entered time → a Date, or { error }. Nothing: now. A bare 'YYYY-MM-DD' is a
// LAGOS day: today means now, an earlier day means noon that day (so it sorts after
// anything entered earlier the same day and before anything later). Not in the future,
// not more than MAX_BACKDATE_DAYS back, and not before `minAt` (the previous stage).
function resolveEnteredAt(input, { now = new Date(), minAt = null } = {}) {
  let at;
  if (input === undefined || input === null || input === '') {
    at = new Date(now.getTime());
  } else if (isBareDate(input)) {
    at = input === lagosDateOf(now) ? new Date(now.getTime()) : new Date(Date.parse(lagosDayStartInstant(input)) + 12 * 3_600_000);
  } else if (typeof input === 'string' || input instanceof Date) {
    at = new Date(input);
    if (Number.isNaN(at.getTime())) return { error: 'That date is not a valid date.' };
  } else {
    return { error: 'That date is not a valid date.' };
  }
  if (at.getTime() > now.getTime() + 60_000) return { error: 'A stage cannot be dated in the future.' };
  if (at.getTime() > now.getTime()) at = new Date(now.getTime());
  if (now.getTime() - at.getTime() > cfg.MAX_BACKDATE_DAYS * DAY_MS) {
    return { error: `A stage can be dated at most ${cfg.MAX_BACKDATE_DAYS} days back. Beyond that it is a recollection, not a record.` };
  }
  if (minAt && at.getTime() < new Date(minAt).getTime()) return { error: 'That is earlier than the previous stage of this inquiry.' };
  return { at };
}

// ═══ Pure: may this stage be entered now? ══════════════════════════════════

const RECORDED_ORDER = cfg.RECORDED_STAGE_KEYS;   // inquiry, qualified, inspection

// liveKeys: the stage keys this inquiry has a LIVE event for. stages: resolveStageConfig().
// Forward only, and every ENABLED stage before it must already be on record: an
// inquiry that skipped "qualified" would otherwise vanish from a denominator that counts
// qualified inquiries. A stage the workspace switched off is neither required nor allowed.
function canEnterStage(stage, liveKeys, stages) {
  const live = new Set(liveKeys);
  const byKey = new Map(stages.map((s) => [s.key, s]));
  const target = byKey.get(stage);
  if (!target || !RECORDED_ORDER.includes(stage) || stage === 'inquiry') {
    return { error: `"${stage}" cannot be recorded by hand. Choose ${RECORDED_ORDER.slice(1).filter((k) => byKey.get(k)?.enabled).map((k) => byKey.get(k).label).join(' or ') || 'nothing — no stage is switched on'}.` };
  }
  if (!target.enabled) return { error: `The "${target.label}" stage is switched off for this workspace.` };
  if (live.has('lost')) return { error: 'This inquiry is marked lost. Void the loss to reopen it first.' };
  if (live.has(stage)) return { error: `This inquiry is already at "${target.label}".` };
  const idx = RECORDED_ORDER.indexOf(stage);
  const reached = Math.max(...RECORDED_ORDER.map((k, i) => (live.has(k) ? i : -1)));
  if (idx < reached) return { error: 'A stage can only move forward. To correct one, void the later stage first.' };
  for (const key of RECORDED_ORDER.slice(0, idx)) {
    const s = byKey.get(key);
    if (s.enabled && !live.has(key)) return { error: `Record "${s.label}" first.` };
  }
  return { ok: true };
}

// ═══ Pure: where an inquiry has got to, for display ════════════════════════
// The three recorded stages come from the inquiry's own pointer. Past them the books
// say: a live (not cancelled) non-rental reservation is "reservation", one whose
// payments reach the workspace's minimum is "initial_payment", a completed one is
// "completed".
function positionOf(inquiry, reservations) {
  const live = (reservations || []).filter((r) => r.status !== 'cancelled' && r.property_type !== 'rental');
  if (live.some((r) => r.status === 'completed')) return { stage: 'completed', converted: true };
  if (live.some((r) => r.initial_payment_reached)) return { stage: 'initial_payment', converted: true };
  if (live.length) return { stage: 'reservation', converted: true };
  return { stage: inquiry.current_stage, converted: false };
}

// ═══ Pure: prospect retention ══════════════════════════════════════════════

function retentionCutoff(now, months) {
  const d = new Date(now.getTime());
  d.setUTCMonth(d.getUTCMonth() - Number(months));
  return d;
}

// Whether a prospect's whole record has been quiet since `cutoff`: every inquiry's last
// stage, every activity logged about them, and the person's own creation. Pure so the
// rule is tested without a database.
function isProspectQuiet({ inquiries, lastActivityAt, customerCreatedAt }, cutoff) {
  const times = [
    ...(inquiries || []).map((i) => i.last_stage_at),
    lastActivityAt,
    customerCreatedAt,
  ].filter(Boolean).map((t) => Date.parse(t)).filter((t) => !Number.isNaN(t));
  if (!times.length) return false;
  return Math.max(...times) < cutoff.getTime();
}

// ═══ Configuration ═════════════════════════════════════════════════════════

async function getConfig(orgId) {
  const { data, error } = await supabaseAdmin.from('re_org_settings')
    .select('funnel_stage_config').eq('organization_id', orgId).maybeSingle();
  if (error) throw fail(error);
  return resolveStageConfig(data?.funnel_stage_config);
}

async function getMinimumInitial(orgId) {
  const { data, error } = await supabaseAdmin.from('re_org_settings')
    .select('funnel_min_initial_amount, funnel_min_initial_percent').eq('organization_id', orgId).maybeSingle();
  if (error) throw fail(error);
  return resolveMinimumInitial(data);
}

// The stage names and the minimum initial payment are saved independently: sending
// only one leaves the other as it was.
async function saveConfig(req, body) {
  const input = body || {};
  const minimum = input.minimum_initial_payment === undefined ? null : validateMinimumInitialInput(input.minimum_initial_payment);
  const withStages = !minimum || input.labels !== undefined || input.disabled !== undefined;
  const stages = withStages ? validateStageConfigInput(input) : null;

  const { error } = await supabaseAdmin.from('re_org_settings').upsert(
    { organization_id: req.orgId, ...(stages ? { funnel_stage_config: stages } : {}), ...(minimum || {}) },
    { onConflict: 'organization_id' });
  if (error) throw fail(error);
  if (stages) {
    const { labels, disabled } = stages;
    audit(req, {
      action: 'funnel.stages_configured', entityType: 're_org_settings', entityId: null,
      summary: `Sales funnel stages renamed or switched: ${Object.keys(labels).length} renamed, ${disabled.length} switched off`,
      metadata: { renamed: Object.keys(labels), disabled },
    });
  }
  if (minimum) {
    const now = resolveMinimumInitial(minimum);
    audit(req, {
      action: 'funnel.minimum_payment_configured', entityType: 're_org_settings', entityId: null,
      summary: now.type === 'none' ? 'Sales funnel: any payment counts as the initial payment'
        : `Sales funnel: the minimum initial payment was set as ${now.type === 'amount' ? 'a naira amount' : 'a percentage of the unit price'}`,
      metadata: now,
    });
  }
  return { stages: await getConfig(req.orgId), minimum_initial_payment: await getMinimumInitial(req.orgId) };
}

async function unitTypesFor(orgId) {
  const units = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabaseAdmin.from('re_units').select('unit_type')
      .eq('organization_id', orgId).not('unit_type', 'is', null)
      .order('id', { ascending: true }).range(from, from + 999);
    if (error) throw error;
    units.push(...(data || []));
    if (!data || data.length < 1000) break;
  }
  return unitTypeChoices(units);
}

// What the screens need to draw the form and the stage names.
async function describe(orgId) {
  return {
    stages: await getConfig(orgId),
    minimum_initial_payment: await getMinimumInitial(orgId),
    unit_types: await unitTypesFor(orgId),
    sources: cfg.SOURCES,
    loss_reasons: cfg.LOSS_REASONS,
    objections: cfg.OBJECTIONS,
    void_reasons: cfg.VOID_REASONS,
    max_backdate_days: cfg.MAX_BACKDATE_DAYS,
    notice_attestation: cfg.NOTICE_ATTESTATION,
    prospect_retention_months: env.erasure.prospectRetentionMonths,
  };
}

// ═══ Reading ═══════════════════════════════════════════════════════════════

// Which inquiries this caller may see: everything for any role but a Sales Executive,
// who gets those assigned to one of their rep rows or logged by them.
// Two steps on purpose: a Supabase query builder is a THENABLE, so an async function that
// returned one would run the query and hand back its response instead of the builder.
// scopeFor() is the only async part and returns a plain string (or null for no narrowing);
// applyScope() is synchronous and returns the builder.
async function scopeFor(req) {
  if (!isOwnRecordsOnly(req.orgRole)) return null;
  const repIds = await salesRepIdsFor(req);
  const parts = [`created_by_user_id.eq.${req.userId}`];
  if (repIds.length) parts.push(`assigned_rep_id.in.(${repIds.join(',')})`);
  return parts.join(',');
}
const applyScope = (query, scope) => (scope ? query.or(scope) : query);

function shapeInquiry(row, extra = {}) {
  const customer = row.re_customers || null;
  const rep = row.re_sales_reps || null;
  return {
    id: row.id,
    customer: customer ? { id: customer.id, full_name: customer.full_name, phone: customer.phone, email: customer.email } : null,
    project: row.re_projects ? { id: row.re_projects.id, name: row.re_projects.name } : null,
    source: row.source,
    interest_unit_type: row.interest_unit_type,
    interest_unit_type_key: row.interest_unit_type_key ?? null,
    interest_bedrooms: row.interest_bedrooms,
    budget: row.budget == null ? null : Number(row.budget),
    assigned_rep: rep ? { id: rep.id, name: rep.users?.full_name || rep.users?.email || 'Sales rep' } : null,
    created_by_user_id: row.created_by_user_id,
    inquired_at: row.inquired_at,
    status: row.status,
    current_stage: row.current_stage,
    last_stage_at: row.last_stage_at,
    notice_given_at: row.notice_given_at,
    created_at: row.created_at,
    voided_at: row.voided_at,
    void_reason: row.void_reason,
    ...extra,
  };
}

async function reservationsFor(orgId, inquiryIds) {
  const out = [];
  for (let i = 0; i < inquiryIds.length; i += 100) {
    const { data, error } = await supabaseAdmin.from('re_reservations')
      .select('id, inquiry_id, status, property_type, created_at, re_units(unit_number, project_id, list_price, re_projects(name))')
      .eq('organization_id', orgId).in('inquiry_id', inquiryIds.slice(i, i + 100));
    if (error) throw fail(error);
    out.push(...(data || []));
  }
  return out;
}

const shapeReservation = (r) => ({
  id: r.id, status: r.status, property_type: r.property_type, created_at: r.created_at,
  unit_number: r.re_units?.unit_number || null, project_name: r.re_units?.re_projects?.name || null,
  initial_payment_reached: Boolean(r.initial_payment_reached), initial_payment_at: r.initial_payment_at || null,
});

// Marks each reservation with whether, and when, its live payments reached the
// workspace's minimum initial payment (funnelRules.initialPayment).
async function withInitialPayment(orgId, reservations) {
  const live = reservations.filter((r) => r.status !== 'cancelled' && r.property_type !== 'rental');
  if (!live.length) return reservations;
  const setting = await getMinimumInitial(orgId);
  const byReservation = new Map();
  for (let i = 0; i < live.length; i += 100) {
    const ids = live.slice(i, i + 100).map((r) => r.id);
    for (let from = 0; ; from += 1000) {
      const { data, error } = await supabaseAdmin.from('re_payments')
        .select('id, amount, paid_at, created_at, voided_at, reallocated_from_payment_id, re_installment_schedule!inner(re_installment_plans!inner(reservation_id))')
        .eq('organization_id', orgId).is('voided_at', null)
        .in('re_installment_schedule.re_installment_plans.reservation_id', ids)
        .order('id', { ascending: true }).range(from, from + 999);
      if (error) throw fail(error);
      for (const p of data || []) {
        const key = p.re_installment_schedule?.re_installment_plans?.reservation_id;
        if (!byReservation.has(key)) byReservation.set(key, []);
        byReservation.get(key).push(p);
      }
      if (!data || data.length < 1000) break;
    }
  }
  return reservations.map((r) => {
    const paid = rules.initialPayment(byReservation.get(r.id), rules.minimumInitialKobo(setting, r.re_units?.list_price));
    return { ...r, initial_payment_reached: paid.reached, initial_payment_at: paid.at };
  });
}

async function list(req, filters = {}) {
  const status = ['open', 'lost', 'all'].includes(filters.status) ? filters.status : 'open';
  const limit = Math.max(1, Math.min(Number(filters.limit) || 200, 500));
  const offset = Math.max(0, Number(filters.offset) || 0);

  let query = supabaseAdmin.from('re_inquiries')
    .select(SELECT_ONE, { count: 'exact' })
    .eq('organization_id', req.orgId)
    .is('voided_at', null)
    .is('re_customers.deleted_at', null)
    .order('inquired_at', { ascending: false })
    .range(offset, offset + limit - 1);
  if (status !== 'all') query = query.eq('status', status);
  if (filters.stage && cfg.RECORDED_STAGE_KEYS.includes(filters.stage)) query = query.eq('current_stage', filters.stage);
  if (filters.projectId) {
    if (!UUID_RE.test(filters.projectId)) throw httpError(400, 'project_id must be a valid id.');
    query = query.eq('project_id', filters.projectId);
  }
  if (filters.assignedRepId) {
    if (!UUID_RE.test(filters.assignedRepId)) throw httpError(400, 'assigned_rep_id must be a valid id.');
    query = query.eq('assigned_rep_id', filters.assignedRepId);
  }
  if (filters.customerId) {
    if (!UUID_RE.test(filters.customerId)) throw httpError(400, 'customer_id must be a valid id.');
    query = query.eq('customer_id', filters.customerId);
  }
  query = applyScope(query, await scopeFor(req));

  const { data, error, count } = await query;
  if (error) throw fail(error);
  const rows = data || [];
  const reservations = rows.length ? await withInitialPayment(req.orgId, await reservationsFor(req.orgId, rows.map((r) => r.id))) : [];
  const byInquiry = new Map();
  for (const r of reservations) {
    if (!byInquiry.has(r.inquiry_id)) byInquiry.set(r.inquiry_id, []);
    byInquiry.get(r.inquiry_id).push(r);
  }
  return {
    inquiries: rows.map((row) => {
      const linked = byInquiry.get(row.id) || [];
      return shapeInquiry(row, { position: positionOf(row, linked), reservation_count: linked.length });
    }),
    total: count ?? rows.length,
  };
}

// One inquiry the caller may see, or null. A voided one is returned (the screen shows
// why it was voided); an inquiry of another workspace, or another executive's, is not.
async function loadScoped(req, id) {
  if (!UUID_RE.test(String(id))) return null;
  let query = supabaseAdmin.from('re_inquiries').select(SELECT_ONE)
    .eq('id', id).eq('organization_id', req.orgId).is('re_customers.deleted_at', null);
  query = applyScope(query, await scopeFor(req));
  const { data, error } = await query.maybeSingle();
  if (error) throw fail(error);
  return data || null;
}

async function liveEvents(orgId, inquiryId) {
  const { data, error } = await supabaseAdmin.from('re_inquiry_stage_events')
    .select('id, stage_key, entered_at, recorded_at, recorded_by_user_id, source, loss_reason, objection, voided_at, void_reason')
    .eq('organization_id', orgId).eq('inquiry_id', inquiryId)
    .order('entered_at', { ascending: true }).order('recorded_at', { ascending: true });
  if (error) throw fail(error);
  return data || [];
}

async function detail(req, id) {
  const row = await loadScoped(req, id);
  if (!row) throw httpError(404, 'Inquiry not found.');
  const [events, reservations] = await Promise.all([
    liveEvents(req.orgId, id),
    reservationsFor(req.orgId, [id]).then((rows) => withInitialPayment(req.orgId, rows)),
  ]);
  return shapeInquiry(row, {
    position: positionOf(row, reservations),
    events,
    reservations: reservations.map(shapeReservation),
  });
}

// ═══ Writing ═══════════════════════════════════════════════════════════════

function assertCode(value, allowed, name, { required = false } = {}) {
  if (value === undefined || value === null || value === '') {
    if (required) throw httpError(400, `${name} is required.`);
    return null;
  }
  if (!allowed.includes(value)) throw httpError(400, `${name} must be one of: ${allowed.join(', ')}.`);
  return value;
}

async function assertProject(orgId, projectId) {
  if (!projectId) return null;
  if (!UUID_RE.test(String(projectId))) throw httpError(400, 'project_id must be a valid id.');
  const { data, error } = await supabaseAdmin.from('re_projects').select('id')
    .eq('id', projectId).eq('organization_id', orgId).maybeSingle();
  if (error) throw error;
  if (!data) throw httpError(404, 'Project not found.');
  return projectId;
}

async function assertRep(orgId, repId) {
  if (!repId) return null;
  if (!UUID_RE.test(String(repId))) throw httpError(400, 'assigned_rep_id must be a valid id.');
  const { data, error } = await supabaseAdmin.from('re_sales_reps').select('id, active')
    .eq('id', repId).eq('organization_id', orgId).maybeSingle();
  if (error) throw error;
  if (!data || data.active === false) throw httpError(400, 'Assign the inquiry to an active sales rep in this workspace.');
  return repId;
}

// The person an inquiry is about: an existing buyer, or one found by phone, or a new
// one. A Sales Executive is never told who someone else's buyer is.
async function resolveCustomer(req, body) {
  const wanted = body.customer_id || null;
  const ownOnly = isOwnRecordsOnly(req.orgRole);

  const open = (customer) => {
    if (customer.anonymised_at || customer.erasure_partial_at) {
      throw httpError(409, 'This person\'s data has been erased, so no new inquiry can be logged for them.');
    }
    return customer;
  };

  if (wanted) {
    if (!UUID_RE.test(String(wanted))) throw httpError(400, 'customer_id must be a valid id.');
    const { data, error } = await supabaseAdmin.from('re_customers')
      .select('id, full_name, created_by_user_id, anonymised_at, erasure_partial_at')
      .eq('id', wanted).eq('organization_id', req.orgId).maybeSingle();
    if (error) throw error;
    if (!data || (ownOnly && data.created_by_user_id !== req.userId)) throw httpError(404, 'Person not found.');
    return { customer: open(data), created: false };
  }

  const person = body.new_customer || {};
  const fullName = String(person.full_name || '').trim().slice(0, 200);
  if (!fullName) throw httpError(400, 'A name is required.');
  const phoneRaw = String(person.phone || '').trim().slice(0, 40);
  if (!phoneRaw) throw httpError(400, 'A phone number is required — an inquiry nobody can call back is not yet usable.');
  // The shared reader (frontend/phone.js) is the only thing that decides what a number is.
  // A number it cannot read is KEPT as typed with status "invalid" and is never matched
  // to anyone: two inquiries from the same unreadable number are two people until staff
  // correct the number. Nothing is guessed from "the last ten digits".
  const ph = phoneState.stateOf(phoneRaw);
  const email = String(person.email || '').trim().slice(0, 254) || null;
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw httpError(400, 'That email address does not look right.');

  // Is this person already in THIS workspace? Only on an equal normalised number
  // (phone_e164), so 0803 123 4567 and +234 803 123 4567 are one person, while a +44
  // number that happens to share ten digits with a Nigerian one is not.
  let same = null;
  if (ph.e164) {
    const { data: found, error: findErr } = await supabaseAdmin.from('re_customers')
      .select('id, full_name, phone, created_by_user_id, anonymised_at, erasure_partial_at')
      .eq('organization_id', req.orgId).eq('phone_e164', ph.e164)
      .order('created_at', { ascending: true }).limit(10);
    if (findErr) {
      if (isMissingMigration(findErr)) throw httpError(503, PHONE_MIGRATION_HINT);
      throw findErr;
    }
    const rows = found || [];
    // A Sales Executive reuses their own record of this number before anyone else's.
    same = (ownOnly && rows.find((c) => c.created_by_user_id === req.userId)) || rows[0] || null;
  }
  if (same) {
    if (ownOnly && same.created_by_user_id !== req.userId) {
      throw httpError(409, 'Someone with this phone number is already in the workspace. Ask the owner or a director to log the inquiry against them.', { code: 'PHONE_EXISTS' });
    }
    return { customer: open(same), created: false, phoneStatus: ph.status };
  }

  // A person who is not in the workspace yet becomes a new re_customers row — a PROSPECT, which
  // does not count against the plan's buyer limit and is never refused for it (audit C1-L5,
  // ruled). They count from their first reservation (entitlements.countBuyers).

  const { data: created, error } = await supabaseAdmin.from('re_customers').insert({
    organization_id: req.orgId, full_name: fullName,
    phone: phoneRaw,                         // exactly as entered; the normal form lives beside it
    ...phoneState.columnsFor(phoneRaw),      // phone_e164, phone_status
    email, source: body.source || null, created_by_user_id: req.userId,
  }).select('id, full_name, created_by_user_id, anonymised_at, erasure_partial_at').single();
  if (error) {
    if (isMissingMigration(error)) throw httpError(503, PHONE_MIGRATION_HINT);
    throw error;
  }
  return { customer: created, created: true, phoneStatus: ph.status };
}

async function log(req, body) {
  const input = body || {};
  if (input.notice_given !== true) {
    throw httpError(400, `Confirm the privacy notice was given: "${cfg.NOTICE_ATTESTATION}"`, { code: 'NOTICE_REQUIRED' });
  }
  const source = assertCode(input.source, cfg.SOURCE_VALUES, 'source');
  const projectId = await assertProject(req.orgId, input.project_id);
  const bedrooms = input.interest_bedrooms === undefined || input.interest_bedrooms === null || input.interest_bedrooms === ''
    ? null : Number(input.interest_bedrooms);
  if (bedrooms !== null && (!Number.isInteger(bedrooms) || bedrooms < 0 || bedrooms > 50)) {
    throw httpError(400, 'interest_bedrooms must be a whole number.');
  }
  const budget = parseNaira(input.budget, 'budget');
  const unit = input.interest_unit_type || input.interest_unit_type_key
    ? resolveUnitType(input, await unitTypesFor(req.orgId))
    : { interest_unit_type: null, interest_unit_type_key: null };

  const when = resolveEnteredAt(input.inquired_at);
  if (when.error) throw httpError(400, when.error);

  // Assignment: a Sales Executive's own inquiry is theirs; naming somebody else is a
  // director's act (inquiries.assign), and an inquiry may be left unassigned.
  let repId = null;
  if (input.assigned_rep_id) {
    if (!can(req, 'inquiries.assign')) throw httpError(403, 'Your role cannot assign an inquiry to someone else.');
    repId = await assertRep(req.orgId, input.assigned_rep_id);
  } else if (isOwnRecordsOnly(req.orgRole)) {
    const mine = await salesRepIdsFor(req);
    repId = mine[0] || null;
  }

  const { customer, created, phoneStatus } = await resolveCustomer(req, { ...input, source });

  const { data, error } = await supabaseAdmin.from('re_inquiries').insert({
    organization_id: req.orgId,
    customer_id: customer.id,
    project_id: projectId,
    ...(unit.interest_unit_type_key ? unit : {}),
    ...(budget === null ? {} : { budget }),
    interest_bedrooms: bedrooms,
    source,
    assigned_rep_id: repId,
    created_by_user_id: req.userId,
    inquired_at: when.at.toISOString(),
    notice_given_at: new Date().toISOString(),
    notice_given_by_user_id: req.userId,
  }).select('id').single();
  if (error) {
    if (error.code === '23505') {
      throw httpError(409, 'This person already has an open inquiry for that project. Move that one instead.', { code: 'INQUIRY_EXISTS' });
    }
    throw fail(error);
  }

  audit(req, {
    action: 'inquiry.logged', entityType: 're_inquiries', entityId: data.id,
    summary: `Inquiry logged for buyer #${shortId(customer.id)}`,
    metadata: { customer_id: customer.id, source, project_id: projectId, assigned_rep_id: repId, customer_created: created },
  });
  // Tells the form when the number could not be read, so it can warn that this person
  // will not be matched to a later inquiry and cannot be messaged until the number is fixed.
  return { ...(await detail(req, data.id)), customer_created: created, phone_status: phoneStatus || null };
}

// The inquiry the caller may act on, in a state that allows a stage change.
async function actable(req, id) {
  const row = await loadScoped(req, id);
  if (!row) throw httpError(404, 'Inquiry not found.');
  if (row.voided_at) throw httpError(409, 'This inquiry was voided.');
  const reservations = await reservationsFor(req.orgId, [id]);
  if (positionOf(row, reservations).converted) {
    throw httpError(409, 'This inquiry already led to a reservation, so its stages are final. A cancelled reservation reopens it.');
  }
  return row;
}

async function insertEvent(req, row, event) {
  const { error } = await supabaseAdmin.from('re_inquiry_stage_events').insert({
    organization_id: req.orgId, inquiry_id: row.id, source: 'staff', recorded_by_user_id: req.userId, ...event,
  });
  if (error) {
    // The unique live-event index: two clicks, a retry or two colleagues.
    if (error.code === '23505') throw httpError(409, 'That has just been recorded already.', { code: 'STAGE_EXISTS' });
    throw fail(error);
  }
}

async function recordStage(req, id, body) {
  const input = body || {};
  const row = await actable(req, id);
  const stages = await getConfig(req.orgId);
  const events = (await liveEvents(req.orgId, id)).filter((e) => !e.voided_at);
  const verdict = canEnterStage(input.stage, events.map((e) => e.stage_key), stages);
  if (verdict.error) throw httpError(409, verdict.error);
  const objection = assertCode(input.objection, cfg.OBJECTION_VALUES, 'objection');
  const when = resolveEnteredAt(input.entered_at, { minAt: row.last_stage_at });
  if (when.error) throw httpError(400, when.error);

  await insertEvent(req, row, { stage_key: input.stage, entered_at: when.at.toISOString(), objection });
  audit(req, {
    action: 'inquiry.stage_recorded', entityType: 're_inquiries', entityId: id,
    summary: `Inquiry for buyer #${shortId(row.customer_id)} moved to ${input.stage}`,
    metadata: { stage: input.stage, objection },
  });
  return detail(req, id);
}

async function markLost(req, id, body) {
  const input = body || {};
  const row = await actable(req, id);
  const lossReason = assertCode(input.loss_reason, cfg.LOSS_REASON_VALUES, 'loss_reason', { required: true });
  const objection = assertCode(input.objection, cfg.OBJECTION_VALUES, 'objection');
  const events = (await liveEvents(req.orgId, id)).filter((e) => !e.voided_at);
  if (events.some((e) => e.stage_key === 'lost')) throw httpError(409, 'This inquiry is already marked lost.');
  const when = resolveEnteredAt(input.entered_at, { minAt: row.last_stage_at });
  if (when.error) throw httpError(400, when.error);

  await insertEvent(req, row, { stage_key: 'lost', entered_at: when.at.toISOString(), loss_reason: lossReason, objection });
  audit(req, {
    action: 'inquiry.lost', entityType: 're_inquiries', entityId: id,
    summary: `Inquiry for buyer #${shortId(row.customer_id)} marked lost`,
    metadata: { loss_reason: lossReason, objection },
  });
  return detail(req, id);
}

// Correcting a stage is voiding it, and only the latest one: an earlier stage with a
// later one standing on it would leave the history out of order. The first event (the
// inquiry itself) is never voided on its own — void the inquiry.
async function voidEvent(req, id, eventId, reason) {
  const code = assertCode(reason, cfg.VOID_REASON_VALUES, 'reason', { required: true });
  const row = await loadScoped(req, id);
  if (!row) throw httpError(404, 'Inquiry not found.');
  if (row.voided_at) throw httpError(409, 'This inquiry was voided.');
  const events = (await liveEvents(req.orgId, id)).filter((e) => !e.voided_at);
  const target = events.find((e) => e.id === eventId);
  if (!target) throw httpError(404, 'That stage entry is not on this inquiry, or has already been voided.');
  if (target.stage_key === 'inquiry') throw httpError(409, 'The first entry is the inquiry itself. Void the whole inquiry instead.');
  const latest = events[events.length - 1];
  if (latest.id !== target.id) throw httpError(409, 'Only the latest stage entry can be voided. Void the later one first.');

  const { data, error } = await supabaseAdmin.from('re_inquiry_stage_events')
    .update({ voided_at: new Date().toISOString(), void_reason: code, voided_by_user_id: req.userId })
    .eq('id', eventId).eq('organization_id', req.orgId).is('voided_at', null)
    .select('id').maybeSingle();
  if (error) {
    // Voiding a loss reopens the inquiry; if this person has since been given another open
    // inquiry for the same project, the database refuses (one open inquiry per person per project).
    if (error.code === '23505') throw httpError(409, 'This person already has another open inquiry for that project. Void or close that one before reopening this.', { code: 'INQUIRY_EXISTS' });
    throw fail(error);
  }
  if (!data) throw httpError(409, 'That entry was just voided by someone else.');
  audit(req, {
    action: target.stage_key === 'lost' ? 'inquiry.reopened' : 'inquiry.stage_voided',
    entityType: 're_inquiries', entityId: id,
    summary: target.stage_key === 'lost'
      ? `Inquiry for buyer #${shortId(row.customer_id)} reopened`
      : `A stage entry on the inquiry for buyer #${shortId(row.customer_id)} was voided`,
    metadata: { stage: target.stage_key, reason: code, event_id: target.id, entered_at: target.entered_at },
  });
  return detail(req, id);
}

async function voidInquiry(req, id, reason) {
  const code = assertCode(reason, cfg.VOID_REASON_VALUES, 'reason', { required: true });
  const row = await loadScoped(req, id);
  if (!row) throw httpError(404, 'Inquiry not found.');
  if (row.voided_at) throw httpError(409, 'This inquiry was already voided.');
  const reservations = await reservationsFor(req.orgId, [id]);
  if (positionOf(row, reservations).converted) {
    throw httpError(409, 'This inquiry led to a live reservation and cannot be voided.');
  }
  const { data, error } = await supabaseAdmin.from('re_inquiries')
    .update({ voided_at: new Date().toISOString(), void_reason: code, voided_by_user_id: req.userId })
    .eq('id', id).eq('organization_id', req.orgId).is('voided_at', null)
    .select('id').maybeSingle();
  if (error) throw fail(error);
  if (!data) throw httpError(409, 'This inquiry was just voided by someone else.');
  audit(req, {
    action: 'inquiry.voided', entityType: 're_inquiries', entityId: id,
    summary: `Inquiry for buyer #${shortId(row.customer_id)} voided`,
    metadata: { reason: code },
  });
  return detail(req, id);
}

async function update(req, id, body) {
  const input = body || {};
  const row = await loadScoped(req, id);
  if (!row) throw httpError(404, 'Inquiry not found.');
  if (row.voided_at) throw httpError(409, 'This inquiry was voided.');
  const patch = {};
  if (input.project_id !== undefined) patch.project_id = await assertProject(req.orgId, input.project_id);
  if (input.source !== undefined) patch.source = assertCode(input.source, cfg.SOURCE_VALUES, 'source');
  if (input.interest_unit_type !== undefined || input.interest_unit_type_key !== undefined) {
    Object.assign(patch, resolveUnitType(input, await unitTypesFor(req.orgId)));
  }
  if (input.budget !== undefined) patch.budget = parseNaira(input.budget, 'budget');
  if (input.interest_bedrooms !== undefined) {
    const n = input.interest_bedrooms === null || input.interest_bedrooms === '' ? null : Number(input.interest_bedrooms);
    if (n !== null && (!Number.isInteger(n) || n < 0 || n > 50)) throw httpError(400, 'interest_bedrooms must be a whole number.');
    patch.interest_bedrooms = n;
  }
  if (input.assigned_rep_id !== undefined) {
    if (!can(req, 'inquiries.assign')) throw httpError(403, 'Your role cannot assign an inquiry to someone else.');
    patch.assigned_rep_id = await assertRep(req.orgId, input.assigned_rep_id);
  }
  if (!Object.keys(patch).length) throw httpError(400, 'Nothing to change.');

  const { error } = await supabaseAdmin.from('re_inquiries').update(patch)
    .eq('id', id).eq('organization_id', req.orgId);
  if (error) {
    if (error.code === '23505') throw httpError(409, 'This person already has an open inquiry for that project.', { code: 'INQUIRY_EXISTS' });
    throw fail(error);
  }
  // The old and new value of who and where it is attributed to. Ids and codes only:
  // never a budget, never typed text.
  const changes = {};
  for (const key of ['source', 'project_id', 'assigned_rep_id']) {
    if (patch[key] !== undefined && (patch[key] ?? null) !== (row[key] ?? null)) {
      changes[key] = { from: row[key] ?? null, to: patch[key] ?? null };
    }
  }
  audit(req, {
    action: 'inquiry.updated', entityType: 're_inquiries', entityId: id,
    summary: `Inquiry for buyer #${shortId(row.customer_id)} updated`,
    metadata: { changed: Object.keys(patch), changes },
  });
  return detail(req, id);
}

// ═══ The reservation's link to its inquiry ═════════════════════════════════

// Which inquiry a new reservation comes from. `requested` is what the form sent:
//   undefined  not said — link only if there is exactly ONE open inquiry for this
//              person that could be it (no project, or this unit's project)
//   null       "not from an inquiry" — never link
//   <id>       this one; refused if it is not this person's, is lost or is voided
// Returns { inquiryId, auto }. Never throws for the AUTO case: an unreadable table
// must not stop a reservation being made.
async function resolveInquiryForReservation(req, { customerId, projectId, requested }) {
  if (requested === null) return { inquiryId: null, auto: false };

  if (requested !== undefined) {
    if (!UUID_RE.test(String(requested))) throw httpError(400, 'inquiry_id must be a valid id.');
    const row = await loadScoped(req, requested);
    if (!row || row.customer_id !== customerId) throw httpError(404, 'That inquiry was not found for this buyer.');
    if (row.voided_at) throw httpError(409, 'That inquiry was voided.');
    if (row.status === 'lost') throw httpError(409, 'That inquiry is marked lost. Void the loss to reopen it before reserving, or choose "not from an inquiry".');
    return { inquiryId: row.id, auto: false };
  }

  try {
    let query = supabaseAdmin.from('re_inquiries').select('id, project_id, customer_id, created_by_user_id, assigned_rep_id')
      .eq('organization_id', req.orgId).eq('customer_id', customerId).eq('status', 'open').is('voided_at', null);
    query = applyScope(query, await scopeFor(req));
    const { data, error } = await query;
    if (error) throw error;
    const fits = (data || []).filter((i) => !i.project_id || !projectId || i.project_id === projectId);
    return fits.length === 1 ? { inquiryId: fits[0].id, auto: true } : { inquiryId: null, auto: false };
  } catch (err) {
    if (!isMissingMigration(err)) console.warn('[inquiries] could not look for an inquiry to link:', err.message);
    return { inquiryId: null, auto: false };
  }
}

// ═══ NDPR: prospects nobody has touched in a long time ═════════════════════

// Files one ordinary erasure request per long-quiet prospect, for the OWNER to decide.
// A prospect is someone with at least one inquiry, no reservation of any kind (raw,
// so a deleted one counts), no erasure request ever filed (a rejected one means the
// owner already said keep), and nothing on record — no inquiry stage, no logged
// activity — since the cutoff. Capped per run. Deletes nothing.
async function fileRetentionReviews(orgId, { now = new Date(), months = env.erasure.prospectRetentionMonths } = {}) {
  if (!months) return { filed: 0, considered: 0, skipped: 'off' };
  const cutoff = retentionCutoff(now, months);

  const { data: stale, error } = await supabaseRaw.from('re_inquiries')
    .select('customer_id, last_stage_at').eq('organization_id', orgId).lt('last_stage_at', cutoff.toISOString())
    .not('customer_id', 'is', null)   // an anonymised inquiry has nobody left to review
    .order('last_stage_at', { ascending: true }).limit(500);
  if (error) {
    if (isMissingMigration(error)) return { filed: 0, considered: 0, skipped: 'migration' };
    throw error;
  }
  const candidates = [...new Set((stale || []).map((r) => r.customer_id))];
  let filed = 0;
  let considered = 0;

  for (let i = 0; i < candidates.length && filed < cfg.RETENTION_REVIEW_BATCH; i += 50) {
    const ids = candidates.slice(i, i + 50);
    const [customers, inquiries, reservations, activities, requests] = await Promise.all([
      supabaseRaw.from('re_customers').select('id, created_at, deleted_at, anonymised_at, erasure_partial_at')
        .eq('organization_id', orgId).in('id', ids),
      supabaseRaw.from('re_inquiries').select('customer_id, last_stage_at').eq('organization_id', orgId).in('customer_id', ids),
      supabaseRaw.from('re_reservations').select('customer_id').eq('organization_id', orgId).in('customer_id', ids),
      supabaseRaw.from('re_activities').select('customer_id, created_at').eq('organization_id', orgId).in('customer_id', ids)
        .order('created_at', { ascending: false }).limit(1000),
      supabaseRaw.from('re_approval_requests').select('entity_id').eq('organization_id', orgId)
        .eq('request_type', 'erasure').in('entity_id', ids),
    ]);
    for (const r of [customers, inquiries, reservations, activities, requests]) if (r.error) throw r.error;

    const withReservation = new Set((reservations.data || []).map((r) => r.customer_id));
    const withRequest = new Set((requests.data || []).map((r) => r.entity_id));
    const lastActivity = new Map();
    for (const a of activities.data || []) if (!lastActivity.has(a.customer_id)) lastActivity.set(a.customer_id, a.created_at);

    const ordered = (customers.data || [])
      .filter((c) => !c.deleted_at && !c.anonymised_at && !c.erasure_partial_at
        && !withReservation.has(c.id) && !withRequest.has(c.id));
    for (const c of ordered) {
      if (filed >= cfg.RETENTION_REVIEW_BATCH) break;
      considered += 1;
      const quiet = isProspectQuiet({
        inquiries: (inquiries.data || []).filter((q) => q.customer_id === c.id),
        lastActivityAt: lastActivity.get(c.id),
        customerCreatedAt: c.created_at,
      }, cutoff);
      if (!quiet) continue;
      try {
        const row = await approvals.openRequest(orgId, {
          requestType: 'erasure', entityType: 're_customers', entityId: c.id,
          payload: { origin: 'prospect_retention', months },
        });
        await auditSystem({
          orgId, actorKind: 'system', action: 'erasure.retention_review_filed', entityType: 're_customers', entityId: c.id,
          summary: `Prospect #${shortId(c.id)} has had no activity for ${months} months — erasure review filed for the owner`,
          metadata: { request_id: row.id, months },
        });
        filed += 1;
      } catch (err) {
        if (err.code !== '23505') console.warn('[inquiries] could not file a retention review:', err.message);
      }
    }
  }
  return { filed, considered };
}

// Whether a prospect has been closed out: at least one live lost inquiry and no open
// one. The Sales Agent asks before it messages someone who has told Archta's user they
// are not interested. Never throws; an unreadable table means "no".
async function hasClosedLostInquiry(orgId, customerId) {
  try {
    const { data, error } = await supabaseAdmin.from('re_inquiries').select('status')
      .eq('organization_id', orgId).eq('customer_id', customerId).is('voided_at', null);
    if (error) throw error;
    const rows = data || [];
    return rows.some((r) => r.status === 'lost') && !rows.some((r) => r.status === 'open');
  } catch (err) {
    if (!isMissingMigration(err)) console.warn('[inquiries] could not check for a lost inquiry:', err.message);
    return false;
  }
}

module.exports = {
  // pure
  resolveStageConfig, validateStageConfigInput, resolveEnteredAt, canEnterStage, positionOf,
  retentionCutoff, isProspectQuiet, parseNaira, unitTypeChoices, resolveUnitType, resolveMinimumInitial, validateMinimumInitialInput,
  // io
  getConfig, getMinimumInitial, saveConfig, describe, list, detail, log, resolveCustomer, recordStage, markLost, voidEvent, voidInquiry, update,
  resolveInquiryForReservation, fileRetentionReviews, hasClosedLostInquiry,
  // the caller's own-records narrowing, shared with salesVelocityService
  scopeFor, applyScope, isMissingMigration,
};
