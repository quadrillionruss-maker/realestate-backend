// salesVelocityService.js — reads a workspace's records for Sales Velocity (batch B),
// narrows them to what the caller may see, and keeps the three things that have to be
// remembered: snapshots, recommendations with the human's decision, and the optional AI
// rewording. Every figure is salesVelocityRules.js; nothing here counts anything.
//
// ── WHO SEES WHAT (permissions.js decides; this applies it) ────────────────
//   salesVelocity.read        sellers. A Sales Executive gets the funnel over their own
//                             inquiries; inventory is the workspace's (they see units
//                             already). A branch manager is a member of one branch, so
//                             everything here is that branch and nothing else.
//   salesVelocity.readAgents  the agent section, the agent splits and their drill-downs
//   salesVelocity.assess      "Assess now", recommendations and decisions on them
//
// Snapshots, recommendations and narration are always made from the WHOLE workspace.

const env = require('../config/env');
const cfg = require('../config/salesVelocity');
const funnelCfg = require('../config/salesFunnel');
const rules = require('./salesVelocityRules');
const finance = require('./financeFigures');
const inquiries = require('./inquiryService');
const { supabaseAdmin } = require('../middleware/orgContext');
const { can, isOwnRecordsOnly, salesRepIdsFor } = require('../middleware/rbac');
const { audit } = require('./auditService');
const { mapWithConcurrency } = require('../utils/concurrency');
const { lagosDateOf, lagosDayStartInstant, addDays } = require('../utils/lagosTime');

const aiSettings = require('./aiSettings');
const OPENAI_URL = 'https://api.openai.com/v1/chat/completions';
const PAGE = 1000;
const CHUNK = 200;
const DRILL_LIMIT = 500;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const httpError = (statusCode, message, extra = {}) => Object.assign(new Error(message), { statusCode }, extra);
const MIGRATION_117_HINT = 'This needs migrations/117 applied first.';

async function paged(build) {
  const rows = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await build().range(from, from + PAGE - 1);
    if (error) throw error;
    rows.push(...(data || []));
    if (!data || data.length < PAGE) break;
  }
  return rows;
}
const chunks = (list) => {
  const out = [];
  for (let i = 0; i < list.length; i += CHUNK) out.push(list.slice(i, i + CHUNK));
  return out;
};

// ═══ Gathering ═════════════════════════════════════════════════════════════

// scope: { filter, repIds } for a Sales Executive, null for the whole workspace.
async function gather(orgId, { now = new Date(), activitiesFrom, scope = null } = {}) {
  const table = (name, columns) => () => supabaseAdmin.from(name).select(columns).eq('organization_id', orgId).order('id', { ascending: true });

  const [stages, minimum, inquiryRows, events, reservationRows, payments, units, unitEvents, activities, projects, reps] = await Promise.all([
    inquiries.getConfig(orgId),
    inquiries.getMinimumInitial(orgId),
    paged(() => inquiries.applyScope(
      table('re_inquiries', 'id, customer_id, project_id, source, assigned_rep_id, created_by_user_id, inquired_at, status, current_stage, budget, interest_unit_type_key, interest_bedrooms, voided_at, anonymised_at, re_customers(deleted_at)')().is('voided_at', null),
      scope?.filter || null)),
    paged(() => table('re_inquiry_stage_events', 'id, inquiry_id, stage_key, entered_at, voided_at, loss_reason, objection')().is('voided_at', null)),
    paged(table('re_reservations', 'id, inquiry_id, customer_id, sales_rep_id, status, property_type, created_via, created_at, re_units(id, project_id, unit_number, unit_type, bedrooms, list_price)')),
    paged(() => table('re_payments', 'id, amount, paid_at, created_at, voided_at, reallocated_from_payment_id, re_installment_schedule!inner(re_installment_plans!inner(reservation_id))')().is('voided_at', null)),
    paged(table('re_units', 'id, project_id, unit_number, unit_type, bedrooms, size_sqm, list_price, status')),
    paged(table('re_unit_status_events', 'id, unit_id, change_kind, from_status, to_status, changed_at, seq, source')),
    paged(() => table('re_activities', 'id, customer_id, created_at')().gte('created_at', lagosDayStartInstant(activitiesFrom || addDays(lagosDateOf(now), -cfg.MAX_PERIOD_DAYS)))),
    paged(table('re_projects', 'id, name')),
    paged(table('re_sales_reps', 'id, users(full_name, email)')),
  ]);

  const eventsByInquiry = new Map();
  for (const e of events) {
    if (!eventsByInquiry.has(e.inquiry_id)) eventsByInquiry.set(e.inquiry_id, []);
    eventsByInquiry.get(e.inquiry_id).push(e);
  }
  const paymentsByReservation = new Map();
  for (const p of payments) {
    const id = p.re_installment_schedule?.re_installment_plans?.reservation_id;
    if (!id) continue;
    if (!paymentsByReservation.has(id)) paymentsByReservation.set(id, []);
    paymentsByReservation.get(id).push(p);
  }

  const inquiryList = inquiryRows.map((row) => {
    const { re_customers: customer, ...rest } = row;
    return { ...rest, buyer_deleted: Boolean(customer?.deleted_at), events: eventsByInquiry.get(row.id) || [] };
  });
  const allReservations = reservationRows.map((row) => {
    const { re_units: unit, ...rest } = row;
    return { ...rest, unit: unit || null, payments: paymentsByReservation.get(row.id) || [] };
  });

  let reservations = allReservations;
  if (scope) {
    const visible = new Set(inquiryList.map((i) => i.id));
    reservations = allReservations.filter((r) => visible.has(r.inquiry_id) || (r.sales_rep_id && scope.repIds.includes(r.sales_rep_id)));
  }

  return {
    now, stages, minimum,
    inquiries: inquiryList,
    reservations,
    inventory_reservations: allReservations,
    units,
    unitEvents,
    activities,
    projects,
    reps: reps.map((r) => ({ id: r.id, name: r.users?.full_name || r.users?.email || 'Sales rep' })),
  };
}

async function scopeOf(req) {
  if (!isOwnRecordsOnly(req.orgRole)) return null;
  return { filter: await inquiries.scopeFor(req), repIds: await salesRepIdsFor(req) };
}

function periodFrom(query, now) {
  const period = rules.resolvePeriod({ from: query?.from, to: query?.to }, now);
  if (period.error) throw httpError(400, period.error);
  return period;
}

// The model for one caller and period, with what their role may not see removed.
async function modelFor(req, period, now) {
  const earlier = rules.previousPeriod(period);
  const data = await gather(req.orgId, { now, activitiesFrom: earlier.from, scope: await scopeOf(req) });
  const { model, sets } = rules.buildModel(data, period);
  return { data, ...forViewer(req, model, sets) };
}

// Pure: drop the agent figures for a role without salesVelocity.readAgents — from the
// numbers, the splits, the bottleneck evidence, the sentences and the drill sets.
function forViewer(req, model, sets) {
  if (can(req, 'salesVelocity.readAgents')) return { model, sets };
  const { agents, explanations, ...rest } = model;
  const { agents: agentExplanation, ...otherExplanations } = explanations;
  const time = { ...rest.time_to_reservation };
  delete time.by_agent;
  const bottleneck = rest.bottleneck.evidence
    ? { ...rest.bottleneck, evidence: { ...rest.bottleneck.evidence, by_agent: [] } }
    : rest.bottleneck;
  return {
    model: { ...rest, time_to_reservation: time, bottleneck, explanations: otherExplanations },
    sets: Object.fromEntries(Object.entries(sets).filter(([key]) => !isAgentKey(key))),
  };
}
const isAgentKey = (key) => key.startsWith('agent:') || key.startsWith('time:agent:');

// The bottleneck's agent rows carry rep ids; give them names.
function nameAgents(model, reps) {
  const names = new Map(reps.map((r) => [r.id, r.name]));
  for (const row of model.bottleneck.evidence?.by_agent || []) row.name = names.get(row.rep_id) || 'Sales rep';
  const nameSplit = (list) => { for (const row of list || []) if (row.label === row.key && row.key) row.label = names.get(row.key) || 'Sales rep'; };
  nameSplit(model.time_to_reservation.by_agent);
  return model;
}

// ═══ Snapshots ═════════════════════════════════════════════════════════════

async function writeSnapshot(orgId, row) {
  const match = () => supabaseAdmin.from('re_velocity_snapshots').select('id, data, generated_on, period_start, period_end')
    .eq('organization_id', orgId).eq('kind', row.kind).eq('period_start', row.period_start)
    .eq('period_end', row.period_end).eq('model_version', cfg.MODEL_VERSION).maybeSingle();
  const found = await match();
  if (found.error) throw found.error;
  if (found.data) return { ...found.data, written: false };
  const { data, error } = await supabaseAdmin.from('re_velocity_snapshots')
    .insert({ ...row, organization_id: orgId, model_version: cfg.MODEL_VERSION })
    .select('id, data, generated_on, period_start, period_end').single();
  if (!error) return { ...data, written: true };
  if (error.code !== '23505') throw error;
  const again = await match();   // another run wrote it first
  if (again.error) throw again.error;
  return { ...again.data, written: false };
}

// The whole-workspace model for the default period, its daily snapshot, and a month
// snapshot for every recent cohort month that has just become comparable.
async function snapshotOrg(orgId, { now = new Date() } = {}) {
  const today = lagosDateOf(now);
  const period = rules.resolvePeriod({}, now);
  const months = rules.recentMonths(today, cfg.HISTORY_MONTHS);
  const data = await gather(orgId, { now, activitiesFrom: rules.previousPeriod(period).from });
  const { model } = rules.buildModel(data, period);

  const daily = await writeSnapshot(orgId, {
    kind: 'daily', period_start: period.from, period_end: period.to, generated_on: today, data: rules.snapshotData(model),
  });
  let written = daily.written ? 1 : 0;

  const prepared = rules.prepare(data);
  for (const month of months) {
    if (rules.monthMatureOn(month) > today) continue;
    const snapshot = await writeSnapshot(orgId, {
      kind: 'month', period_start: month, period_end: addDays(rules.nextMonthStart(month), -1), generated_on: today,
      data: rules.monthSnapshotData(prepared, data.stages, month, now),
    });
    if (snapshot.written) written += 1;
  }
  return { model, daily, written, data };
}

// The funnel of each recent cohort month, every one measured at the same age.
async function historyFor(req, data, now) {
  const today = lagosDateOf(now);
  const months = rules.recentMonths(today, cfg.HISTORY_MONTHS);
  const stored = new Map();
  // Stored months are workspace-wide, so a Sales Executive's history is computed from
  // their own records instead.
  if (!isOwnRecordsOnly(req.orgRole)) {
    const { data: rows, error } = await supabaseAdmin.from('re_velocity_snapshots')
      .select('period_start, generated_on, data')
      .eq('organization_id', req.orgId).eq('kind', 'month').eq('model_version', cfg.MODEL_VERSION)
      .gte('period_start', months[0]);
    if (error && !inquiries.isMissingMigration(error)) throw error;
    for (const row of rows || []) stored.set(row.period_start, row);
  }
  const prepared = rules.prepare(data);
  return months.map((month) => {
    const mature = rules.monthMatureOn(month);
    if (mature > today) return { month, status: 'maturing', comparable_from: mature };
    const row = stored.get(month);
    const figures = row ? row.data : rules.monthSnapshotData(prepared, data.stages, month, now);
    return { month, status: 'comparable', source: row ? 'snapshot' : 'records', recorded_on: row ? row.generated_on : today, inquiries: figures.inquiries, funnel: figures.funnel };
  });
}

// ═══ Recommendations ═══════════════════════════════════════════════════════

const decisionsFor = async (orgId, ids) => {
  const out = new Map();
  for (const part of chunks(ids)) {
    const rows = await paged(() => supabaseAdmin.from('re_velocity_decisions')
      .select('id, recommendation_id, decision, reason_code, decided_by, decided_at')
      .eq('organization_id', orgId).in('recommendation_id', part)
      .order('decided_at', { ascending: true }).order('id', { ascending: true }));
    for (const row of rows) out.set(row.recommendation_id, row);   // the latest wins
  }
  return out;
};

// Raises what is new. One already waiting for a decision (or deferred) is never raised
// twice; one accepted or dismissed stays quiet for RECOMMENDATION_REPEAT_DAYS.
async function raiseRecommendations(orgId, model, { source = 'job', now = new Date() } = {}) {
  const candidates = rules.recommendationsFrom(model);
  if (!candidates.length) return { raised: 0, candidates: 0 };
  const existing = await paged(() => supabaseAdmin.from('re_velocity_recommendations')
    .select('id, rec_key, raised_on, created_at').eq('organization_id', orgId)
    .in('rec_key', candidates.map((c) => c.rec_key)).order('created_at', { ascending: true }).order('id', { ascending: true }));
  const latest = new Map(existing.map((r) => [r.rec_key, r]));
  const decisions = await decisionsFor(orgId, [...latest.values()].map((r) => r.id));
  const quietSince = now.getTime() - cfg.RECOMMENDATION_REPEAT_DAYS * 86_400_000;

  let raised = 0;
  for (const c of candidates) {
    const last = latest.get(c.rec_key);
    if (last) {
      const decision = decisions.get(last.id);
      if (!decision || decision.decision === 'deferred' || Date.parse(decision.decided_at) > quietSince) continue;
    }
    const { error } = await supabaseAdmin.from('re_velocity_recommendations').insert({
      organization_id: orgId, rec_key: c.rec_key, rec_type: c.rec_type, subject: c.subject, evidence: c.evidence,
      reliability: c.reliability, period_start: model.period.from, period_end: model.period.to,
      raised_on: lagosDateOf(now), model_version: cfg.MODEL_VERSION, source,
    });
    if (!error) raised += 1;
    else if (error.code !== '23505') throw error;
  }
  return { raised, candidates: candidates.length };
}

const reasonLabel = (decision, code) => (cfg.DECISION_REASONS[decision] || []).find((r) => r.value === code)?.label || code;

async function listRecommendations(req, projects) {
  const { data: rows, error } = await supabaseAdmin.from('re_velocity_recommendations')
    .select('id, rec_key, rec_type, subject, evidence, reliability, period_start, period_end, raised_on, source')
    .eq('organization_id', req.orgId).order('created_at', { ascending: false }).limit(200);
  if (error) {
    if (inquiries.isMissingMigration(error)) return { available: false, message: MIGRATION_117_HINT, items: [], reasons: cfg.DECISION_REASONS };
    throw error;
  }
  const decisions = await decisionsFor(req.orgId, (rows || []).map((r) => r.id));
  const userIds = [...new Set([...decisions.values()].map((d) => d.decided_by))];
  const users = new Map();
  if (userIds.length) {
    const { data, error: usersError } = await supabaseAdmin.from('users').select('id, full_name, email').in('id', userIds);
    if (usersError) throw usersError;
    for (const u of data || []) users.set(u.id, u.full_name || u.email);
  }
  const projectNames = new Map((projects || []).map((p) => [p.id, p.name]));
  // Only the latest row per subject is shown; earlier ones are history.
  const seen = new Set();
  const items = [];
  for (const row of rows || []) {
    if (seen.has(row.rec_key)) continue;
    seen.add(row.rec_key);
    const d = decisions.get(row.id);
    items.push({
      id: row.id,
      type: row.rec_type,
      ...rules.describeRecommendation(row, { projectNames }),
      reliability: row.reliability,
      period: { from: row.period_start, to: row.period_end },
      raised_on: row.raised_on,
      status: d ? d.decision : 'open',
      decision: d ? { decision: d.decision, reason_code: d.reason_code, reason: reasonLabel(d.decision, d.reason_code), decided_by: users.get(d.decided_by) || 'A former member', decided_at: d.decided_at } : null,
    });
  }
  const order = { open: 0, deferred: 1, accepted: 2, dismissed: 3 };
  items.sort((a, b) => order[a.status] - order[b.status] || String(b.raised_on).localeCompare(String(a.raised_on)));
  return { available: true, items, reasons: cfg.DECISION_REASONS };
}

// Pure: is this a decision we accept?
function validateDecision(body) {
  const decision = body?.decision;
  if (!cfg.DECISIONS.includes(decision)) return { error: `decision must be one of: ${cfg.DECISIONS.join(', ')}.` };
  const reason = body?.reason;
  if (!cfg.DECISION_REASONS[decision].some((r) => r.value === reason)) {
    return { error: `Choose a reason: ${cfg.DECISION_REASONS[decision].map((r) => r.value).join(', ')}.` };
  }
  return { decision, reason };
}

async function decide(req, id, body, now = new Date()) {
  const input = validateDecision(body);
  if (input.error) throw httpError(400, input.error);
  if (!UUID_RE.test(String(id))) throw httpError(404, 'Recommendation not found.');
  const { data: row, error } = await supabaseAdmin.from('re_velocity_recommendations')
    .select('id, rec_type').eq('id', id).eq('organization_id', req.orgId).maybeSingle();
  if (error) throw inquiries.isMissingMigration(error) ? httpError(503, MIGRATION_117_HINT) : error;
  if (!row) throw httpError(404, 'Recommendation not found.');

  // A double click is one decision, not two.
  const last = (await decisionsFor(req.orgId, [id])).get(id);
  if (last && last.decision === input.decision && last.reason_code === input.reason
    && last.decided_by === req.userId && now.getTime() - Date.parse(last.decided_at) < 60_000) {
    return { id, status: last.decision, duplicate: true };
  }

  const inserted = await supabaseAdmin.from('re_velocity_decisions').insert({
    organization_id: req.orgId, recommendation_id: id, decision: input.decision, reason_code: input.reason, decided_by: req.userId,
  });
  if (inserted.error) throw inserted.error;
  audit(req, {
    action: `sales_velocity.recommendation_${input.decision}`, entityType: 're_velocity_recommendations', entityId: id,
    summary: `Sales velocity recommendation ${input.decision}: ${row.rec_type.replace(/_/g, ' ')} (${input.reason.replace(/_/g, ' ')})`,
    metadata: { rec_type: row.rec_type, decision: input.decision, reason: input.reason },
  });
  return { id, status: input.decision };
}

async function assess(req, now = new Date()) {
  let result;
  try {
    const { model, daily, written } = await snapshotOrg(req.orgId, { now });
    const recommendations = await raiseRecommendations(req.orgId, model, { source: 'assess', now });
    result = { snapshots_written: written, recommendations_raised: recommendations.raised, findings: recommendations.candidates };
  } catch (err) {
    if (inquiries.isMissingMigration(err)) {
      // The user is told to apply the migration; the log keeps what the database actually said.
      console.warn('[sales-velocity] assess refused by the database:', err.message);
      throw httpError(503, MIGRATION_117_HINT);
    }
    throw err;
  }
  await audit(req, {
    action: 'sales_velocity.assessed', entityType: 'sales_velocity',
    summary: `Sales velocity assessed on demand: ${result.findings} finding(s), ${result.recommendations_raised} new recommendation(s)`,
    metadata: result,
  });
  return result;
}

// ═══ Settings and narration ════════════════════════════════════════════════

async function getSettings(orgId) {
  const { data, error } = await supabaseAdmin.from('re_org_settings')
    .select('velocity_ai_narration').eq('organization_id', orgId).maybeSingle();
  if (error) {
    if (inquiries.isMissingMigration(error)) return { ai_narration: false, available: false };
    throw error;
  }
  return { ai_narration: Boolean(data?.velocity_ai_narration), available: true };
}

async function saveSettings(req, body) {
  if (typeof body?.ai_narration !== 'boolean') throw httpError(400, 'ai_narration must be true or false.');
  const { error } = await supabaseAdmin.from('re_org_settings')
    .upsert({ organization_id: req.orgId, velocity_ai_narration: body.ai_narration }, { onConflict: 'organization_id' });
  if (error) throw inquiries.isMissingMigration(error) ? httpError(503, MIGRATION_117_HINT) : error;
  audit(req, {
    action: 'sales_velocity.narration_setting', entityType: 're_org_settings', entityId: null,
    summary: `AI wording of the sales velocity summary switched ${body.ai_narration ? 'on' : 'off'}`,
    metadata: { ai_narration: body.ai_narration },
  });
  return getSettings(req.orgId);
}

const SYSTEM_PROMPT = 'You summarise the sales funnel of a Nigerian real estate developer for its management. '
  + 'Use only the figures given; never invent a number, a name or a reason. The weakest stage is a potential '
  + 'bottleneck, never an established cause. Do not rank people or call anything the best. '
  + 'Where a figure is missing or marked insufficient, say there is not enough evidence. Four to six plain sentences.';

const messagesFor = (payload) => [
  { role: 'system', content: SYSTEM_PROMPT },
  { role: 'user', content: JSON.stringify(payload) },
];

async function callModel(payload) {
  const response = await fetch(OPENAI_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.openai.apiKey}`, 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(cfg.NARRATION_TIMEOUT_MS),
    body: JSON.stringify({ model: env.openai.briefModel, messages: messagesFor(payload) }),
  });
  if (!response.ok) throw new Error(`model call answered ${response.status}`);
  const body = await response.json();
  const text = String(body?.choices?.[0]?.message?.content || '').trim();
  if (!text) throw new Error('model call returned no text');
  return text.slice(0, 2000);
}

const narrating = new Map();   // workspace → the narration in flight, in this process

// The AI rewording of one daily snapshot: cached per snapshot, at most
// NARRATION_DAILY_LIMIT calls a day, and ANY failure just means no AI text.
async function narrate(orgId, snapshot, { now = new Date(), call = callModel, apiKey = env.openai.apiKey } = {}) {
  const none = (reason) => ({ source: 'rules', text: null, reason });
  const cached = await supabaseAdmin.from('re_velocity_narrations').select('body, created_at')
    .eq('organization_id', orgId).eq('snapshot_id', snapshot.id).eq('status', 'ok')
    .order('created_at', { ascending: false }).limit(1);
  if (cached.error) throw cached.error;
  if (cached.data?.[0]) return { source: 'ai', text: cached.data[0].body, cached: true };
  if (!apiKey) return none('not_configured');

  const day = lagosDateOf(now);
  const used = await supabaseAdmin.from('re_velocity_narrations').select('id', { count: 'exact', head: true })
    .eq('organization_id', orgId).eq('lagos_day', day);
  if (used.error) throw used.error;
  if ((used.count || 0) >= cfg.NARRATION_DAILY_LIMIT) return none('daily_limit');

  const record = async (row) => {
    const { error } = await supabaseAdmin.from('re_velocity_narrations')
      .insert({ organization_id: orgId, snapshot_id: snapshot.id, model: env.openai.briefModel, lagos_day: day, ...row });
    if (error) console.warn('[sales-velocity] could not record a narration:', error.message);
  };
  try {
    const text = await call(rules.narrationPayload(snapshot.data, { from: snapshot.period_start, to: snapshot.period_end }));
    await record({ status: 'ok', body: text });
    return { source: 'ai', text, cached: false };
  } catch (err) {
    console.warn('[sales-velocity] narration failed:', err.message);
    await record({ status: 'failed', body: null });
    return none('unavailable');
  }
}

// What the screen asks for after it has drawn. Never an error to the reader: the
// rule-based text on the page is the default and complete by itself.
async function narration(req, now = new Date()) {
  const off = { enabled: false, source: 'rules', text: null };
  try {
    if (isOwnRecordsOnly(req.orgRole)) return off;   // the text is about the whole workspace
    if (!(await getSettings(req.orgId)).ai_narration) return off;
    // The workspace's switch for all AI features comes first (services/aiSettings.js).
    if (!(await aiSettings.isEnabled(req.orgId))) return off;
    if (!narrating.has(req.orgId)) {
      const run = (async () => {
        const { daily } = await snapshotOrg(req.orgId, { now });
        return { period: { from: daily.period_start, to: daily.period_end }, ...(await narrate(req.orgId, daily, { now })) };
      })().finally(() => narrating.delete(req.orgId));
      narrating.set(req.orgId, run);
    }
    return { enabled: true, ...(await narrating.get(req.orgId)) };
  } catch (err) {
    console.warn('[sales-velocity] narration unavailable:', err.message);
    return { enabled: true, source: 'rules', text: null, reason: 'unavailable' };
  }
}

// ═══ The screen ════════════════════════════════════════════════════════════

// Why these figures and the dashboard's can differ, in the reader's words.
const DASHBOARD_DIFFERENCES = [
  'The dashboard counts units marked Sold today, whenever and however they were sold. Completed sales here counts inquiries made in the period.',
  'A sale with no inquiry linked to its reservation is on the dashboard and not in this funnel.',
  'Imported and older reservations are left out of conversion and time figures.',
  'Rentals are left out here.',
  'Initial payment is the practical sale: most off-plan buyers have made it long before their sale is marked completed, which staff do by hand.',
  'This funnel counts inquiries, so one buyer with two inquiries counts twice, and two units on one inquiry count once.',
  'A cancelled reservation is never counted as a sale. It appears only in the reservation-to-payment split and in the count of reservations with and without an inquiry.',
  'Voided inquiries and deleted buyers are left out; anonymised ones are kept.',
];

async function overview(req, query, now = new Date()) {
  const period = periodFrom(query, now);
  const { data, model } = await modelFor(req, period, now);
  nameAgents(model, data.reps);
  const canAssess = can(req, 'salesVelocity.assess');
  const [money, history, recommendations, settings] = await Promise.all([
    moneyFor(req, data, period, now),
    historyFor(req, data, now),
    canAssess ? listRecommendations(req, data.projects) : null,
    isOwnRecordsOnly(req.orgRole) ? { ai_narration: false, available: false } : getSettings(req.orgId),
  ]);
  return {
    ...model,
    money,
    history,
    narrative: rules.ruleNarrative(rules.snapshotData(model), model.period),
    viewer: {
      own_records: isOwnRecordsOnly(req.orgRole),
      can_read_agents: can(req, 'salesVelocity.readAgents'),
      can_assess: canAssess,
      can_configure: can(req, 'funnel.configure'),
    },
    recommendations,
    ai: { enabled: settings.ai_narration },
    classification_labels: rules.CLASSIFICATION_LABELS,
    minimum_evidence: { cohort: cfg.MIN_COHORT, agents: cfg.MIN_AGENTS, agent_inquiries: cfg.MIN_AGENT_INQUIRIES, maturity_days: cfg.MATURITY_DAYS },
    dashboard_differences: DASHBOARD_DIFFERENCES,
  };
}

// Money and current unit counts, from financeFigures: the same figures as Payments,
// Reports, Intelligence and the dashboard. The funnel's "paid" counts above are a cohort
// (inquiry-linked reservations made in the app); this block is every payment, so a quiet
// funnel is never read as "nothing was collected". A Sales Executive gets their own book.
async function moneyFor(req, data, period, now) {
  const book = await finance.loadBook(req.orgId, { now });
  const scope = isOwnRecordsOnly(req.orgRole) ? { repIds: await salesRepIdsFor(req) } : {};
  const all = finance.summarize(book, scope);
  const inPeriod = finance.collectedBetween(book, period.from, period.to, scope);
  const figures = can(req, 'financial.view') ? all : finance.redactSummary(all);
  const funnelIds = new Set(data.reservations.filter((r) => r.inquiry_id && r.created_via !== 'import').map((r) => r.id));
  const own = scope.repIds ? new Set(scope.repIds) : null;
  const paidOutsideFunnel = book.rows.filter((row) => !row.cancelled && row.applied > 0
    && (!own || own.has(row.sales_rep_id)) && !funnelIds.has(row.reservation_id)).length;
  return {
    as_of: all.as_of,
    scope: own ? 'own_records' : 'workspace',
    collected_in_period: can(req, 'financial.view') ? inPeriod.amount : null,
    collected_in_period_count: inPeriod.count,
    collected_all_time: figures.cash_received,
    payments_count: all.payments_count,
    undated_count: all.undated_count,
    undated_amount: figures.undated_amount,
    paid_reservations_outside_funnel: paidOutsideFunnel,
    // The workspace's stock as it stands now, not only the units in this period's figures.
    units: finance.unitsByStatus(book.units),
  };
}

// ═══ Opening a number ══════════════════════════════════════════════════════

const sourceName = (value) => funnelCfg.SOURCES.find((s) => s.value === value)?.label || null;

async function namesFor(orgId, customerIds) {
  const names = new Map();
  for (const part of chunks([...new Set(customerIds.filter(Boolean))])) {
    const { data, error } = await supabaseAdmin.from('re_customers').select('id, full_name').eq('organization_id', orgId).in('id', part);
    if (error) throw error;
    for (const c of data || []) names.set(c.id, c.full_name);
  }
  return names;
}

async function drilldown(req, query, now = new Date()) {
  const key = String(query?.key || '');
  if (!key || key.length > 200) throw httpError(400, 'Say which figure to open (key).');
  if (isAgentKey(key) && !can(req, 'salesVelocity.readAgents')) throw httpError(403, 'You do not have access to agent figures.');
  const period = periodFrom(query, now);
  const { data, sets } = await modelFor(req, period, now);
  const set = Object.prototype.hasOwnProperty.call(sets, key) ? sets[key] : null;
  if (!set) throw httpError(404, 'There is nothing to open for that figure in this period.');

  const projectName = new Map(data.projects.map((p) => [p.id, p.name]));
  const repName = new Map(data.reps.map((r) => [r.id, r.name]));
  const showAgents = can(req, 'salesVelocity.readAgents');
  const out = { key, period, limit: DRILL_LIMIT };
  const prepared = rules.prepare(data);

  if (set.inquiries) {
    const byId = new Map(prepared.inquiries.map((i) => [i.id, i]));
    const rows = set.inquiries.map((id) => byId.get(id)).filter(Boolean).sort((a, b) => Date.parse(b.start) - Date.parse(a.start));
    const shown = rows.slice(0, DRILL_LIMIT);
    const names = await namesFor(req.orgId, shown.map((i) => i.customer_id));
    out.total = rows.length;
    out.inquiries = shown.map((i) => {
      const position = inquiries.positionOf(i, i.reservations);
      return {
        id: i.id,
        name: i.customer_id ? names.get(i.customer_id) || 'Unknown' : 'Anonymised inquiry',
        anonymised: !i.customer_id,
        started_on: i.start_date,
        stage: data.stages.find((s) => s.key === position.stage)?.label || position.stage,
        lost: i.status === 'lost' && !position.converted,
        source: sourceName(i.source),
        project: projectName.get(i.project_id) || null,
        ...(showAgents ? { agent: repName.get(i.assigned_rep_id) || 'Unassigned' } : {}),
      };
    });
  } else if (set.reservations) {
    const byId = new Map(prepared.reservations.map((r) => [r.id, r]));
    const rows = set.reservations.map((id) => byId.get(id)).filter(Boolean).sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
    const shown = rows.slice(0, DRILL_LIMIT);
    const names = await namesFor(req.orgId, shown.map((r) => r.customer_id));
    out.total = rows.length;
    out.reservations = shown.map((r) => ({
      id: r.id,
      customer_id: r.customer_id,
      name: names.get(r.customer_id) || 'Unknown',
      unit_number: r.unit?.unit_number || null,
      project: projectName.get(r.unit?.project_id) || null,
      status: r.status,
      sale_type: r.property_type,
      initial_payment: r.initial_payment_reached,
      made_on: lagosDateOf(r.created_at),
      linked: Boolean(r.inquiry_id),
      origin: r.created_via,
    }));
  } else {
    const byId = new Map(data.units.map((u) => [u.id, u]));
    const histories = rules.unitHistories(data.unitEvents);
    const rows = (set.units || []).map((id) => byId.get(id)).filter(Boolean)
      .sort((a, b) => String(a.unit_number).localeCompare(String(b.unit_number), undefined, { numeric: true }));
    out.total = rows.length;
    out.units = rows.slice(0, DRILL_LIMIT).map((u) => {
      const since = u.status === 'available' ? rules.availableSince(histories.byUnit.get(u.id)) : null;
      return {
        id: u.id,
        unit_number: u.unit_number,
        project: projectName.get(u.project_id) || null,
        unit_type: u.unit_type,
        list_price: u.list_price === null ? null : Number(u.list_price),
        status: u.status,
        days_available: since === null ? null : Math.max(0, Math.floor((now.getTime() - since) / 86_400_000)),
      };
    });
  }
  return out;
}

// ═══ The daily job ═════════════════════════════════════════════════════════

async function prune(now = new Date()) {
  try {
    const { data, error } = await supabaseAdmin.rpc('re_prune_velocity_snapshots', { p_today: lagosDateOf(now) });
    if (error) throw error;
    return { expired: Number(data?.expired) || 0, thinned: Number(data?.thinned) || 0 };
  } catch (err) {
    console.warn('[sales-velocity] could not prune snapshots:', err.message);
    return { expired: 0, thinned: 0, failed: true };
  }
}

// One workspace after another, a few at a time; one failing never stops the rest.
// A database that has not run 117 is skipped quietly.
async function runDailySnapshots({ now = new Date(), concurrency = 4 } = {}) {
  const { data, error } = await supabaseAdmin.rpc('re_velocity_org_ids');
  if (error) {
    if (error.code === 'PGRST202' || error.code === '42883') return { skipped: 'migration 117 not applied', orgs: 0 };
    console.error('[sales-velocity] could not list workspaces:', error.message);
    return { orgs: 0, enumerationError: error.message, workspaces: { total: 0, succeeded: 0, failed: [] } };
  }
  const ids = (data || []).map((r) => r.organization_id);
  const failed = [];
  let written = 0;
  let raised = 0;
  let skippedByPlan = 0;
  await mapWithConcurrency(ids, concurrency, async (orgId) => {
    try {
      // Plans: Sales Velocity is a Growth feature. A workspace without it (or lapsed) gets no
      // snapshot and no recommendation — asked of the one entitlement check, per workspace.
      if (!(await require('./entitlements').backgroundAllows(orgId, 'salesVelocity'))) { skippedByPlan += 1; return; }
      const snapshot = await snapshotOrg(orgId, { now });
      written += snapshot.written;
      const result = await raiseRecommendations(orgId, snapshot.model, { source: 'job', now });
      raised += result.raised;
    } catch (err) {
      console.error(`[sales-velocity] snapshot failed for org ${orgId}:`, err.message);
      failed.push({ id: orgId, steps: ['sales_velocity'] });
    }
  });
  const pruned = await prune(now);
  console.log(`[sales-velocity] ${ids.length - failed.length}/${ids.length} workspace(s), ${written} snapshot(s), ${raised} recommendation(s)`);
  return { orgs: ids.length, written, raised, pruned, skipped_by_plan: skippedByPlan, workspaces: { total: ids.length, succeeded: ids.length - failed.length, failed } };
}

module.exports = {
  // pure
  forViewer, validateDecision, messagesFor, SYSTEM_PROMPT, DASHBOARD_DIFFERENCES,
  // io
  gather, overview, drilldown, assess, decide, listRecommendations, raiseRecommendations,
  getSettings, saveSettings, narrate, narration, snapshotOrg, historyFor, runDailySnapshots, prune,
};
