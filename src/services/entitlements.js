// entitlements.js — the single server-side answer to "may this workspace do this?".
//
// Every gate in the product asks here: a route (middleware/entitlements.js), a service that
// creates a record (inviteService, inquiryService), the import wizard's preview, and the daily
// job. Nothing else names a plan, a limit or a flag. The frontend may hide or lock UI, but it
// is never the enforcement.
//
// It answers from the PLAN and from the ROLE, which are different questions:
//   plan_allows  the workspace's plan (and an admin override) includes the feature, and the
//                subscription is in good standing for an action
//   role_allows  permissions.js says this role may take the action
// A plan can allow what a role may not use, and a role can be allowed what the plan does not
// include; the answer carries both so the caller can say which it was.
//
// The rules themselves are pure and live in planRules.js; this file reads the subscription
// and the usage counts, and hands them over.
//
// ── WHAT IT NEVER BLOCKS ───────────────────────────────────────────────────
// Payments, voids, receipts and reading existing data. No function here is asked about them:
// the gates call checkAdd() for a NEW buyer, NEW staff invitation or NEW project, and
// checkFeature() for a feature. A workspace over its limit, in grace, or lapsed keeps every
// record and every payment path. A downgrade deletes and hides nothing.
//
// ── IF THE TABLE IS NOT THERE ──────────────────────────────────────────────
// On a database that has not run migrations/120 the subscription lookup fails with "no such
// table / column". That fails OPEN — the workspace is a pilot, with a warning — for the same
// reason middleware/auth.js does for token_version: a deploy that locks every workspace out
// of its own data is worse than a deploy that has not started charging yet.

const { supabaseAdmin } = require('../middleware/orgContext');
const plans = require('../config/plans');
const rules = require('./planRules');
const { canAccess, normalizeRole } = require('./permissions');
const { lagosToday } = require('./overdueService');
const { inviteIsLive } = require('../utils/invites');

const SUBSCRIPTION_TTL_MS = 10_000;

// orgId → { at, row }. Per instance, short: an admin's change is visible within seconds on
// every instance and immediately on the one that made it (invalidate()). The EFFECTIVE status
// is always computed from the dates and the clock on each call, never cached.
const cache = new Map();

let todayProvider = () => lagosToday();
// Tests set a faked clock here; nothing in the product does. The returned undo puts back
// whatever was in force before (not the real clock), so a test may fake a day inside a
// helper that has already faked one, and the helper's day is still in force afterwards.
function _setToday(fnOrString) {
  const previous = todayProvider;
  todayProvider = typeof fnOrString === 'function' ? fnOrString : (fnOrString ? () => fnOrString : () => lagosToday());
  return () => { todayProvider = previous; };
}
const today = () => todayProvider();

function invalidate(orgId) {
  if (orgId) cache.delete(orgId); else cache.clear();
}

const MISSING_SCHEMA_CODES = new Set(['42P01', '42703', 'PGRST205', 'PGRST204', 'PGRST200']);
let warnedMissingSchema = false;

function isMissingSchema(error) {
  if (!error) return false;
  if (MISSING_SCHEMA_CODES.has(error.code)) return true;
  return /does not exist|could not find the .* (table|column)|schema cache/i.test(error.message || '');
}

// The current subscription row for a workspace, or null (= pilot).
async function loadSubscription(orgId, { fresh = false } = {}) {
  if (!orgId) return null;
  const hit = cache.get(orgId);
  if (!fresh && hit && Date.now() - hit.at < SUBSCRIPTION_TTL_MS) return hit.row;

  const { data, error } = await supabaseAdmin
    .from('re_subscriptions')
    .select('*')
    .eq('organization_id', orgId)
    .is('ended_at', null)
    .order('started_at', { ascending: false })
    .limit(1);
  if (error) {
    if (isMissingSchema(error)) {
      if (!warnedMissingSchema) {
        warnedMissingSchema = true;
        console.warn('[plans] re_subscriptions is not readable (has migrations/120 been applied?) — treating every workspace as a pilot.');
      }
      return null;
    }
    throw error;
  }
  const row = (data && data[0]) || null;
  cache.set(orgId, { at: Date.now(), row });
  return row;
}

// ── Usage ──────────────────────────────────────────────────────────────────
// Live rows only (supabaseAdmin's select already filters deleted_at). Exact counts, never
// cached: a gate decides on what is true now.
async function countRows(table, orgId, build) {
  let query = supabaseAdmin.from(table).select('id', { count: 'exact', head: true }).eq('organization_id', orgId);
  if (build) query = build(query);
  const { count, error } = await query;
  if (error) throw error;
  return count || 0;
}

// Staff = the people who hold a seat: active members plus invitations that can still be
// accepted (an unexpired invite is a seat already promised; counting it is what stops
// somebody sending twenty invitations at the limit). A solo workspace has no team_members
// row — its owner is the one staff member.
async function countStaff(orgId, now = new Date()) {
  const [{ count: activeCount, error: e1 }, { data: invited, error: e2 }] = await Promise.all([
    supabaseAdmin.from('team_members').select('id', { count: 'exact', head: true }).eq('team_id', orgId).eq('status', 'active'),
    supabaseAdmin.from('team_members').select('id, invite_expires_at, joined_at').eq('team_id', orgId).eq('status', 'invited'),
  ]);
  if (e1) throw e1;
  if (e2) throw e2;
  const waiting = (invited || []).filter((row) => inviteIsLive(row, now.getTime())).length;
  return Math.max(1, (activeCount || 0) + waiting);
}

// ── Buyers, not prospects (audit C1-L5, ruled: prospects do not count) ──────
// A prospect is somebody logged through the sales funnel who has never reserved a unit:
// at least one inquiry and no reservation of any kind (a deleted one counts as a
// reservation, the reading inquiryService's retention review uses). Every other live
// re_customers row is a buyer and counts against the limit, as before.
//
// A prospect starts to count when a reservation is made for them. Making it is never
// refused for the limit (the plan limits adding buyers, not selling), so a workspace can
// pass its buyer limit that way; the Plan screen then shows it over, and no new buyer can
// be added by hand until it is back under.
//
// The server narrows to people with an inquiry (!inner); "no reservation" is read here
// from the embedded rows, which is what PostgREST returns and what the test stores model.
// Paged; a smaller server page size only undercounts prospects, i.e. errs strict.
const PROSPECT_PAGE = 1000;
async function countProspects(orgId) {
  let prospects = 0;
  for (let from = 0; ; from += PROSPECT_PAGE) {
    const { data, error } = await supabaseAdmin.from('re_customers')
      .select('id, re_inquiries!inner(id), re_reservations(id)')
      .eq('organization_id', orgId)
      .order('id', { ascending: true })
      .range(from, from + PROSPECT_PAGE - 1);
    if (error) {
      // No sales funnel yet (migrations/113): nobody can be a prospect.
      if (isMissingSchema(error)) return 0;
      throw error;
    }
    const rows = data || [];
    prospects += rows.filter((r) => Array.isArray(r.re_inquiries) && r.re_inquiries.length > 0
      && Array.isArray(r.re_reservations) && r.re_reservations.length === 0).length;
    if (rows.length < PROSPECT_PAGE) return prospects;
  }
}

async function countBuyers(orgId) {
  const [all, prospects] = await Promise.all([countRows('re_customers', orgId), countProspects(orgId)]);
  return Math.max(0, all - prospects);
}

// PostgREST PGRST202 ("could not find the function") / Postgres 42883: a migration's
// function is not on this database yet.
function isMissingFunction(error) {
  return error?.code === 'PGRST202' || error?.code === '42883';
}

// The count the DATABASE enforces with (re_plan_usage, migrations/131), so the Plan screen,
// the gate and the locked write all use one definition. Null before 131 is applied: the
// counts above are used instead (they are the same definitions, written in JavaScript).
async function dbUsage(orgId, key) {
  const { data, error } = await supabaseAdmin.rpc('re_plan_usage', { p_org: orgId, p_key: key });
  if (error) {
    if (isMissingFunction(error)) return null;
    throw error;
  }
  return Number(data);
}

const LEGACY_COUNT = {
  buyers: (orgId) => countBuyers(orgId),
  staff: (orgId) => countStaff(orgId),
  projects: (orgId) => countRows('re_projects', orgId),
};

async function usageOf(orgId, key) {
  const counted = await dbUsage(orgId, key);
  return counted === null ? LEGACY_COUNT[key](orgId) : counted;
}

async function usageFor(orgId) {
  const [buyers, staff, projects] = await Promise.all(['buyers', 'staff', 'projects'].map((k) => usageOf(orgId, k)));
  return { buyers, staff, projects };
}

// ── The context everything else is built from ──────────────────────────────
async function getContext(orgId, opts = {}) {
  const row = await loadSubscription(orgId, { fresh: opts.fresh });
  const day = opts.today || today();
  const subscription = rules.normalizeSubscription(row);
  return { orgId, today: day, subscription, status: rules.effectiveStatus(subscription, day), limits: rules.resolveLimits(subscription) };
}

// ── A refusal, as an error a route can throw and errorHandler can render ────
function denialBody(denial) {
  const body = { success: false, code: denial.code, error: denial.message, reason: denial.reason, plan: denial.plan };
  if (denial.feature) body.feature = denial.feature;
  if (denial.limit) body.limit = denial.limit;
  if (denial.required_plan) body.required_plan = denial.required_plan;
  if (denial.used !== undefined) body.used = denial.used;
  if (denial.max !== undefined) body.max = denial.max;
  if (denial.room !== undefined) body.room = denial.room;
  return body;
}

function denialError(denial) {
  const err = new Error(denial.message);
  err.statusCode = 403;
  err.planDenial = denial;
  return err;
}

// ── Features ───────────────────────────────────────────────────────────────
// opts: { write = true, role, branchPermissions, action, today }
//   write  false for a READ of an analytic view: lapsed never blocks a read.
//   role + action  also ask permissions.js, so the answer says which side refused.
async function checkFeature(orgId, feature, opts = {}) {
  const ctx = await getContext(orgId, { today: opts.today });
  const verdict = rules.evaluateFeature(ctx.subscription, feature, { today: ctx.today, write: opts.write !== false });
  const role_allows = opts.action ? canAccess(normalizeRole(opts.role), opts.action, opts.branchPermissions) : true;
  if (!role_allows) {
    return { allowed: false, plan_allows: verdict.allowed, role_allows: false, code: 'forbidden', reason: 'role',
      feature, plan: ctx.subscription.plan, message: 'Your role cannot do this.' };
  }
  return { ...verdict, plan_allows: verdict.allowed, role_allows };
}

async function assertFeature(orgId, feature, opts = {}) {
  const verdict = await checkFeature(orgId, feature, opts);
  if (!verdict.allowed) throw denialError(verdict);
  return verdict;
}

// Background work (the daily job, the hourly jobs, an inbound webhook): may this workspace's
// feature run now? NEVER throws — a plan lookup that fails skips the gated work for this run
// and logs it; the job's other steps are unaffected. (Fail closed here, unlike the missing-
// table case above: a transient outage must not hand paid features to everyone.)
async function backgroundAllows(orgId, feature, opts = {}) {
  try {
    const verdict = await checkFeature(orgId, feature, { write: true, today: opts.today });
    return verdict.allowed;
  } catch (err) {
    console.warn(`[plans] could not check ${feature} for ${orgId}; skipping its background work:`, err.message);
    return false;
  }
}

// ── A group's allowance ────────────────────────────────────────────────────
// A group has no subscription of its own: its plan is its branches'. For making something new,
// the branches with a subscription on record decide — a workspace with no row reads as a pilot,
// and a branch created a minute ago has none, so it must not be what lifts the group's limit.
// The most generous of the judged plans that includes group dashboards wins.
//   → { allowed: true, max, plan } (max null = unlimited), or the first refusal.
async function groupAllowance(branchIds, key, { today: day } = {}) {
  const ids = [...new Set(branchIds.filter(Boolean))];
  const rows = await Promise.all(ids.map((id) => loadSubscription(id)));
  const recorded = ids.filter((_, i) => rows[i]);
  let best = null;
  let refusal = null;
  for (const id of recorded.length ? recorded : ids) {
    const verdict = await checkFeature(id, 'groupDashboards', { write: true, today: day });
    if (!verdict.allowed) { refusal = refusal || verdict; continue; }
    const max = plans.groupLimit(verdict.plan, key);
    if (max === null) return { allowed: true, max: null, plan: verdict.plan };
    if (!best || max > best.max) best = { allowed: true, max, plan: verdict.plan };
  }
  return best || refusal;
}

// ── Adding records ─────────────────────────────────────────────────────────
// May this workspace add `adding` NEW buyers / staff / projects? Reads the live count.
async function checkAdd(orgId, key, { adding = 1, today: day, used, batch = false, restoring = false } = {}) {
  const ctx = await getContext(orgId, { today: day });
  // Pilot (or an unlimited override) with a healthy status needs no count at all.
  if (ctx.limits[key] === null && ctx.status.status !== 'lapsed') {
    return { allowed: true, limit: key, used: null, max: null };
  }
  const have = used !== undefined ? used : await usageOf(orgId, key);
  return rules.evaluateLimit(ctx.subscription, key, have, { adding, today: ctx.today, batch, restoring });
}

// ── Writing within a limit, atomically (audit C1-L4, migrations/131) ─────────
// checkAdd is the policy (plan, overrides, lapsed, the words of a refusal); re_plan_write
// counts and writes under one lock, so two requests at the limit cannot both get in.
//
//   rows      the row(s) to insert — or, with updateId, the one patch for that row
//   updateId  update this row (scoped to the workspace) instead of inserting
//   adding    seats/records this write takes (default: rows.length, or 1 for an update)
//   verdict   a checkAdd result the caller already has (a batch checked once, then
//             written row by row): its ceiling is reused and not re-read
//   fallback  () => the old write, used only before migrations/131 is applied
//
// Returns { data: rows[], error } in the client's own shape, so callers keep their error
// handling. A refusal — by the policy, or by the database because another request got
// there first — THROWS the usual plan 403 (denialError, code plan_limit_reached).
async function writeWithinLimit(orgId, key, { rows, updateId = null, adding, batch = false, today: day, verdict, fallback } = {}) {
  const list = Array.isArray(rows) ? rows : [rows];
  const add = adding !== undefined ? adding : (updateId ? 1 : list.length);
  const policy = verdict || await checkAdd(orgId, key, { adding: add, batch, today: day });
  if (!policy.allowed) throw denialError(policy);

  const { data, error } = await supabaseAdmin.rpc('re_plan_write', {
    p_org: orgId, p_key: key, p_max: policy.max === undefined ? null : policy.max,
    p_adding: add, p_rows: list, p_update_id: updateId,
  });
  if (error && isMissingFunction(error)) {
    if (typeof fallback !== 'function') throw error;
    return fallback();
  }
  if (error && error.message === 'PLAN_LIMIT_REACHED') {
    let used = policy.used ?? 0;
    let max = policy.max ?? null;
    try { ({ used, max } = JSON.parse(error.details || '{}')); } catch (_) { /* keep the policy's numbers */ }
    const ctx = await getContext(orgId, { today: day });
    const refusal = rules.evaluateLimit({ ...ctx.subscription, limit_overrides: { ...(ctx.subscription.limit_overrides || {}), [key]: max } },
      key, used, { adding: add, today: ctx.today, batch });
    throw denialError(refusal.allowed
      ? { allowed: false, code: 'plan_limit_reached', limit: key, reason: 'limit', plan: ctx.subscription.plan, used, max, room: Math.max(0, max - used),
        message: 'Someone else in this workspace used the last of the plan\'s room a moment ago. Nothing was added.' }
      : refusal);
  }
  if (error) return { data: null, error };
  return { data: Array.isArray(data) ? data : [], error: null };
}

async function assertCanAdd(orgId, key, opts = {}) {
  const verdict = await checkAdd(orgId, key, opts);
  if (!verdict.allowed) throw denialError(verdict);
  return verdict;
}

// May a deleted record come back? Only the ceiling is asked (planRules.evaluateLimit).
async function assertCanRestore(orgId, key) {
  return assertCanAdd(orgId, key, { restoring: true });
}

// ── The Plan and usage screen, and the banner ──────────────────────────────
async function describe(orgId, opts = {}) {
  const ctx = await getContext(orgId, { today: opts.today, fresh: opts.fresh });
  const usage = await usageFor(orgId);
  return rules.describePlan(ctx.subscription, usage, { today: ctx.today });
}

// What every signed-in person's browser needs to draw a lock, with no counts: the plan, the
// status and which features are on. (GET /auth/me.) Never throws — a failure here must not
// cost somebody their sign-in.
async function summaryForMe(orgId) {
  try {
    const ctx = await getContext(orgId);
    return {
      plan: ctx.subscription.plan,
      plan_label: rules.planLabel(ctx.subscription.plan),
      status: ctx.status.status,
      grace_ends_on: ctx.status.grace_ends_on,
      features: rules.featureMap(ctx.subscription, ctx.today),
      unlocked_by: Object.fromEntries(plans.FEATURE_KEYS
        .filter((k) => !plans.FEATURES[k].reserved && !rules.featureGrantedByPlan(ctx.subscription, k).granted)
        .map((k) => [k, plans.planThatUnlocks(k)])),
    };
  } catch (err) {
    console.warn('[plans] could not summarise the plan for /auth/me:', err.message);
    return null;
  }
}

// RESERVED (config/plans.js portalNoFooter): no plan includes it and brandingService does not
// consult it (PLAN_MAY_HIDE_FOOTER). The "Powered by Archta" footer is switched off only by
// the platform operator.
async function portalFooterHidden(orgId) {
  try {
    const verdict = await checkFeature(orgId, 'portalNoFooter', { write: false });
    return verdict.allowed;
  } catch (err) {
    console.warn('[plans] could not check the portal footer entitlement:', err.message);
    return false;
  }
}

module.exports = { groupAllowance,
  loadSubscription, getContext, usageFor, countStaff, checkFeature, assertFeature, backgroundAllows,
  checkAdd, assertCanAdd, assertCanRestore, describe, summaryForMe, portalFooterHidden, denialBody, denialError,
  invalidate, _setToday, isMissingSchema, planLabel: rules.planLabel,
  writeWithinLimit, usageOf, isMissingFunction,
};
