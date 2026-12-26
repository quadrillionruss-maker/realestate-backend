// planAdminService.js — the platform operator's side of plans: set a workspace's plan, billing
// period, dates, status, founding-customer lock and overrides; read the ledger; list what is
// expiring, in grace or lapsed; and keep stored statuses honest from the daily job.
//
// Reached ONLY through routes/admin.js (ADMIN_SECRET), which is why every function here takes a
// workspace id: that is the operator's job, across every workspace. The tenant-facing side
// (routes/plan.js) takes no id at all and answers for req.orgId, so one workspace cannot read or
// change another's plan or ledger through it.
//
// BILLING IS MANUAL. Nothing here calls Paystack or any provider. An operator records a payment
// by moving the renewal date forward; the change and its reason are written to the ledger.
//
// Every change goes through ONE database function (migrations/120 re_change_subscription) that
// writes the subscription and its ledger row in one transaction, under a per-workspace lock, and
// enforces the founding-lock cap. This file validates (planRules.buildChange) and calls it.

const { supabaseAdmin: db, supabaseRaw } = require('../middleware/orgContext');
const env = require('../config/env');
const plans = require('../config/plans');
const rules = require('./planRules');
const entitlements = require('./entitlements');
const { lagosToday } = require('./overdueService');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const httpError = (statusCode, message, extra = {}) => Object.assign(new Error(message), { statusCode, ...extra });

function foundingCap() {
  return env.plans.foundingLockCap;
}

// 'admin' or 'admin:<name the operator typed>' — the admin dashboard is one shared secret, so
// there is no account to name; the label is whatever the operator chose to sign with.
function actorFor(label) {
  const clean = String(label || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
  return clean ? `admin:${clean}` : 'admin';
}

async function workspaceName(orgId) {
  const [{ data: team }, { data: user }] = await Promise.all([
    supabaseRaw.from('teams').select('id, name').eq('id', orgId).maybeSingle(),
    supabaseRaw.from('users').select('id, full_name, email, company_name').eq('id', orgId).maybeSingle(),
  ]);
  if (team) return { id: orgId, name: team.name, kind: 'team' };
  if (user) return { id: orgId, name: user.company_name || user.full_name || user.email, kind: 'solo' };
  return null;
}

async function requireWorkspace(orgId) {
  if (!UUID_RE.test(String(orgId || ''))) throw httpError(400, 'A workspace id is required.');
  const ws = await workspaceName(orgId);
  if (!ws) throw httpError(404, 'Workspace not found.');
  return ws;
}

async function foundingHeld(excludeOrgId = null) {
  let q = supabaseRaw.from('re_subscriptions').select('organization_id', { count: 'exact' })
    .is('ended_at', null).eq('founding_lock', true).limit(1); // not head:true — a HEAD answer carries no error body, so a missing column could not be recognised
  if (excludeOrgId) q = q.neq('organization_id', excludeOrgId);
  const { count, error } = await q;
  if (error) {
    // Before migrations/120 there is no founding_lock column: nobody holds the lock yet.
    if (entitlements.isMissingSchema(error)) return 0;
    throw error;
  }
  return count || 0;
}

// The catalogue the admin form draws: plans, limits, features and the founding-lock position.
async function catalog() {
  return {
    plans: plans.PLAN_ORDER.map((key) => ({
      key, label: plans.PLANS[key].label, description: plans.PLANS[key].description,
      limits: plans.PLANS[key].limits, support_label: plans.PLANS[key].supportLabel,
      monthly: plans.displayPrice(key, 'monthly'), annual: plans.displayPrice(key, 'annual'),
    })),
    features: plans.FEATURE_KEYS.map((key) => ({
      key, label: plans.FEATURES[key].label, min_plan: plans.FEATURES[key].minPlan,
      always_on: Boolean(plans.FEATURES[key].alwaysOn), reserved: Boolean(plans.FEATURES[key].reserved),
    })),
    limit_keys: plans.LIMIT_KEYS,
    billing_periods: plans.BILLING_PERIODS,
    statuses: plans.STATUSES,
    grace_days: plans.GRACE_DAYS,
    warn_percent: plans.WARN_PERCENT,
    founding: { held: await foundingHeld(), cap: foundingCap() },
  };
}

// One workspace's plan as the operator sees it: the row's own fields (for the form) and what
// the owner's screen shows (usage, features), plus the founding-lock position.
async function getWorkspacePlan(orgId) {
  const ws = await requireWorkspace(orgId);
  const row = await entitlements.loadSubscription(orgId, { fresh: true });
  const subscription = rules.normalizeSubscription(row);
  const [description, held] = await Promise.all([
    entitlements.describe(orgId, { fresh: true }),
    foundingHeld(),
  ]);
  return {
    workspace: ws,
    subscription,
    describe: description,
    founding: { held, cap: foundingCap(), this_workspace: subscription.founding_lock },
  };
}

// Record a change. `input` carries only the fields being changed (see planRules.buildChange);
// `reason` is required. Returns { unchanged } for a save that changes nothing (and writes no
// ledger row).
async function changePlan(orgId, input, { reason, actorLabel, changeType = 'admin_change', changedBy, light = false } = {}) {
  if (!light) await requireWorkspace(orgId);
  const body = input && typeof input === 'object' ? { ...input } : {};
  delete body.reason; delete body.actor;

  const current = await entitlements.loadSubscription(orgId, { fresh: true });
  const today = lagosToday();
  const change = rules.buildChange(current, body, { today });
  if (!change.changedFields.length) return light ? { unchanged: true, changed_fields: [] } : { unchanged: true, changed_fields: [], ...(await getWorkspacePlan(orgId)) };

  const why = String(reason || '').trim();
  if (!why) throw httpError(400, 'A reason is required: say why this plan is changing.');
  if (why.length > 1000) throw httpError(400, 'The reason is too long (1,000 characters at most).');

  const { data, error } = await supabaseRaw.rpc('re_change_subscription', {
    p_org: orgId,
    p_next: change.next,
    p_change_type: changeType,
    p_changed_by: changedBy || actorFor(actorLabel),
    p_reason: why,
    p_founding_cap: foundingCap(),
  });
  entitlements.invalidate(orgId);
  if (error) {
    if (/founding_lock_cap_reached/.test(error.message || '')) {
      throw httpError(409, `The founding-customer lock is limited to ${foundingCap()} workspaces and all ${foundingCap()} are taken. Release one first.`,
        { code: 'FOUNDING_LOCK_CAP' });
    }
    if (error.code === 'PGRST202' || error.code === '42883') {
      throw httpError(503, 'Plans are not set up on this database yet: apply migrations/120_plans.sql first.');
    }
    throw error;
  }

  if (changeType === 'admin_change') {
    // The platform-wide record of what an operator did (re_admin_actions); the ledger row
    // above is the plan's own history. Never fails the change.
    try {
      await supabaseRaw.from('re_admin_actions').insert({
        action: 'plan.changed', target_org_id: orgId,
        summary: `Plan changed (${change.changedFields.join(', ')}): ${why}`.slice(0, 500),
        metadata: { changed_fields: change.changedFields, to_plan: change.next.plan, by: actorFor(actorLabel) },
      });
    } catch (err) {
      console.warn('[plans] could not record the admin action:', err.message);
    }
  }
  if (light) return { unchanged: Boolean(data && data.unchanged), changed_fields: change.changedFields };
  return { unchanged: Boolean(data && data.unchanged), changed_fields: change.changedFields, ...(await getWorkspacePlan(orgId)) };
}

// The ledger for one workspace, newest first.
async function listLedger(orgId, { limit = 100 } = {}) {
  await requireWorkspace(orgId);
  const { data, error } = await supabaseRaw
    .from('re_subscription_changes')
    .select('id, change_type, changed_by, reason, from_state, to_state, changed_fields, created_at')
    .eq('organization_id', orgId)
    .order('created_at', { ascending: false })
    .limit(Math.min(500, Math.max(1, Number(limit) || 100)));
  if (error) throw error;
  return data || [];
}

// ── Daily: keep the stored status in step with the calendar ─────────────────
async function currentPaidRows() {
  const rows = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabaseRaw
      .from('re_subscriptions').select('*')
      .is('ended_at', null).neq('plan', 'pilot')
      .order('id').range(from, from + 999);
    if (error) throw error;
    rows.push(...(data || []));
    if (!data || data.length < 1000) break;
  }
  return rows;
}

// Moves a stored 'active' to 'grace' once the renewal date has passed, and 'grace' to 'lapsed'
// 14 days on, writing each move to the ledger as 'system'. Enforcement does not wait for this
// (planRules.effectiveStatus reads the clock on every check) — this is so the stored status,
// the admin Health list and the ledger agree with what enforcement already does.
async function syncStatuses({ today = lagosToday() } = {}) {
  const rows = await currentPaidRows();
  let changed = 0;
  const failed = [];
  for (const row of rows) {
    const eff = rules.effectiveStatus(row, today);
    if (eff.status === row.status) continue;
    try {
      const reason = eff.status === 'grace'
        ? `The renewal date (${row.renewal_date}) passed; the grace period runs to ${eff.grace_ends_on}.`
        : eff.status === 'lapsed'
          ? `The grace period ended${eff.grace_ends_on ? ` on ${eff.grace_ends_on}` : ''}; the workspace is now restricted.`
          : 'The renewal date is in the future again.';
      await changePlan(row.organization_id,
        { status: eff.status, grace_until: eff.status === 'grace' ? eff.grace_ends_on : null },
        { reason, changeType: 'status_sync', changedBy: 'system', light: true });
      changed += 1;
    } catch (err) {
      failed.push(row.organization_id);
      console.error(`[plans] could not sync the status of ${row.organization_id}:`, err.message);
    }
  }
  return { checked: rows.length, changed, failed };
}

// ── Lists for the admin dashboard ──────────────────────────────────────────
async function namesFor(orgIds) {
  if (!orgIds.length) return new Map();
  const [{ data: teams }, { data: users }] = await Promise.all([
    supabaseRaw.from('teams').select('id, name').in('id', orgIds),
    supabaseRaw.from('users').select('id, full_name, email, company_name').in('id', orgIds),
  ]);
  const names = new Map();
  for (const u of users || []) names.set(u.id, u.company_name || u.full_name || u.email);
  for (const t of teams || []) names.set(t.id, t.name);
  return names;
}

// Plan, status and renewal for many workspaces at once (the Workspaces table). A workspace
// with no current row is a pilot.
async function summariesFor(orgIds, { today = lagosToday() } = {}) {
  const out = new Map();
  if (orgIds.length) {
    for (let i = 0; i < orgIds.length; i += 200) {
      const { data, error } = await supabaseRaw.from('re_subscriptions').select('*')
        .is('ended_at', null).in('organization_id', orgIds.slice(i, i + 200));
      if (error) {
        if (entitlements.isMissingSchema(error)) break;
        throw error;
      }
      for (const row of data || []) out.set(row.organization_id, row);
    }
  }
  const summary = new Map();
  for (const id of orgIds) {
    const sub = rules.normalizeSubscription(out.get(id) || null);
    const eff = rules.effectiveStatus(sub, today);
    summary.set(id, {
      plan: sub.plan, plan_label: rules.planLabel(sub.plan), billing_period: sub.billing_period,
      status: eff.status, renewal_date: eff.renewal_date, founding_customer: sub.founding_lock,
      monthly_amount: sub.monthly_amount,
    });
  }
  return summary;
}

// Admin Health: every paid workspace that is expiring within 14 days, in grace, or lapsed.
async function healthList({ today = lagosToday() } = {}) {
  const rows = await currentPaidRows();
  const flagged = rows
    .map((row) => ({ row, klass: rules.healthClass(row, today), eff: rules.effectiveStatus(row, today) }))
    .filter((x) => x.klass);
  const names = await namesFor(flagged.map((x) => x.row.organization_id));
  const order = { lapsed: 0, grace: 1, expiring: 2 };
  return flagged
    .map(({ row, klass, eff }) => ({
      organization_id: row.organization_id,
      name: names.get(row.organization_id) || row.organization_id,
      plan: row.plan, plan_label: rules.planLabel(row.plan), billing_period: row.billing_period,
      class: klass, status: eff.status, renewal_date: eff.renewal_date,
      days_to_renewal: eff.days_to_renewal, grace_ends_on: eff.grace_ends_on,
      monthly_amount: Number(row.monthly_amount || 0),
    }))
    .sort((a, b) => order[a.class] - order[b.class]
      || String(a.renewal_date || '').localeCompare(String(b.renewal_date || '')));
}

module.exports = {
  catalog, getWorkspacePlan, changePlan, listLedger, syncStatuses, summariesFor, healthList,
  foundingHeld, foundingCap, actorFor, requireWorkspace, UUID_RE,
};
