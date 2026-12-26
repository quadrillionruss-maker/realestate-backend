// planRules.js — what a workspace's plan allows. Pure: no database, no Express, no clock.
//
// Every function takes the subscription row it is judging and, where time matters, `today`
// (a Lagos 'YYYY-MM-DD' string) as an argument. That is what makes the grace-to-restricted
// transition testable with a faked clock, and what keeps one definition of "which day is it"
// (lagosTime / overdueService.lagosToday) out of this file.
//
// services/entitlements.js is the database half: it reads the row and the counts, then asks
// the functions here. The numbers and flags themselves live in config/plans.js only.
//
// ── THE HARD RULES (they decide the shape of everything below) ──────────────
//   1. Payments, voids, receipts and reading existing data are never blocked. Nothing in
//      this file is about them: a gate is only ever asked about a NEW buyer, a NEW staff
//      invitation, a NEW project, or a feature.
//   2. At 80% of a limit: warn. At 100%: block only NEW records of that kind.
//   3. A downgrade never deletes or hides data. A workspace over its limit (usage > limit)
//      simply cannot add more; the level is 'over', nothing else changes.
//   4. Lapsed: 'grace' for GRACE_DAYS after the renewal date (everything works, with a
//      banner), then 'lapsed' = restricted: reading, payments, receipts and voids still
//      work; new buyers, invitations, projects and plan-locked features do not.

const plans = require('../config/plans');
const { toKobo, toNaira } = require('../utils/money');
const { parseNaira } = require('../utils/amount');
const { addDays, isBareDate } = require('../utils/lagosTime');
const { addMonthsUTC } = require('./installmentService');

const {
  PLANS, FEATURES, LIMIT_KEYS, LIMIT_LABELS, WARN_PERCENT, GRACE_DAYS, EXPIRING_SOON_DAYS,
} = plans;

const planError = (message, extra = {}) => Object.assign(new Error(message), { statusCode: 400, ...extra });

// ── The subscription, as the rules see it ──────────────────────────────────
// A workspace with no re_subscriptions row IS a pilot: every feature, no limits, no expiry.
// That is how "every existing and new workspace defaults to pilot" is true without a row
// having to be written for each one (and without a signup race that could leave one missing).
const IMPLICIT_PILOT = Object.freeze({
  implicit: true,
  id: null,
  plan: 'pilot',
  billing_period: 'monthly',
  period_amount: 0,
  monthly_amount: 0,
  status: 'active',
  renewal_date: null,
  grace_until: null,
  started_at: null,
  founding_lock: false,
  locked_amount: null,
  limit_overrides: {},
  feature_overrides: {},
});

const asObject = (value) => (value && typeof value === 'object' && !Array.isArray(value) ? value : {});

function normalizeSubscription(row) {
  if (!row) return { ...IMPLICIT_PILOT, limit_overrides: {}, feature_overrides: {} };
  const plan = plans.isPlan(row.plan) ? row.plan : 'pilot';
  return {
    implicit: false,
    id: row.id || null,
    plan,
    billing_period: plans.BILLING_PERIODS.includes(row.billing_period) ? row.billing_period : 'monthly',
    period_amount: Number(row.period_amount || 0),
    monthly_amount: Number(row.monthly_amount || 0),
    status: plans.STATUSES.includes(row.status) ? row.status : 'active',
    renewal_date: row.renewal_date ? String(row.renewal_date).slice(0, 10) : null,
    grace_until: row.grace_until ? String(row.grace_until).slice(0, 10) : null,
    started_at: row.started_at || null,
    founding_lock: Boolean(row.founding_lock),
    locked_amount: row.locked_amount === null || row.locked_amount === undefined ? null : Number(row.locked_amount),
    limit_overrides: asObject(row.limit_overrides),
    feature_overrides: asObject(row.feature_overrides),
  };
}

// ── Status, from the dates and the clock ───────────────────────────────────
// The stored `status` is what an admin (or the daily job) last wrote; the EFFECTIVE status is
// what enforcement uses, computed from the dates and `today` on every check. So a day passing
// changes what a workspace may do even if the daily job has not run yet, and a job that
// failed never leaves a lapsed workspace unrestricted.
//
//   pilot                       → active, always (no expiry)
//   stored 'lapsed'             → lapsed (an admin said so)
//   stored 'grace'              → grace until grace_until (else renewal + GRACE_DAYS), then lapsed
//   stored 'active'             → active until the renewal date has passed; then grace for
//                                 GRACE_DAYS; then lapsed
function effectiveStatus(subscription, today) {
  const sub = normalizeSubscription(subscription);
  const out = {
    status: 'active', stored_status: sub.status, grace_ends_on: null,
    renewal_date: sub.renewal_date, days_to_renewal: null, days_into_grace: null,
  };
  if (sub.plan === 'pilot') return { ...out, renewal_date: null };

  const daysBetween = (from, to) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000);
  if (sub.renewal_date && today) out.days_to_renewal = daysBetween(today, sub.renewal_date);

  if (sub.status === 'lapsed') return { ...out, status: 'lapsed' };

  // The last day everything still works: the end of the grace window.
  let graceEnd = null;
  if (sub.status === 'grace') {
    graceEnd = sub.grace_until || (sub.renewal_date ? addDays(sub.renewal_date, GRACE_DAYS) : null);
    if (!graceEnd) return { ...out, status: 'lapsed' };
  } else if (sub.renewal_date && today && today > sub.renewal_date) {
    graceEnd = addDays(sub.renewal_date, GRACE_DAYS);
  }
  if (!graceEnd) return out; // active, renewal not yet passed

  out.grace_ends_on = graceEnd;
  if (today && today > graceEnd) return { ...out, status: 'lapsed' };
  out.days_into_grace = sub.renewal_date && today ? Math.max(0, daysBetween(sub.renewal_date, today)) : null;
  return { ...out, status: 'grace' };
}

// ── Limits ─────────────────────────────────────────────────────────────────
// An admin override wins over the plan: a number (0 or more) or null for "unlimited".
function resolveLimits(subscription) {
  const sub = normalizeSubscription(subscription);
  const out = {};
  for (const key of LIMIT_KEYS) {
    out[key] = Object.prototype.hasOwnProperty.call(sub.limit_overrides, key)
      ? sub.limit_overrides[key]
      : plans.defaultLimit(sub.plan, key);
  }
  return out;
}

// Where a workspace stands against ONE limit.
//   unlimited  no ceiling
//   ok         below 80%
//   warning    80% up to (not including) 100%
//   full       exactly at the limit — no new records
//   over       above it (only reachable by a downgrade or a lowered override) — no new
//              records, and nothing existing is touched
// Integer arithmetic: 80% of 300 is 240 exactly, and 79% of 300 (237) is not a warning.
function limitState(used, max) {
  const count = Math.max(0, Number(used) || 0);
  if (max === null || max === undefined) {
    return { used: count, max: null, percent: null, level: 'unlimited', remaining: null };
  }
  const ceiling = Math.max(0, Number(max));
  const percent = ceiling === 0 ? (count > 0 ? 100 : 0) : Math.floor((count * 100) / ceiling);
  let level = 'ok';
  if (count > ceiling) level = 'over';
  else if (count === ceiling) level = 'full';
  else if (count * 100 >= ceiling * WARN_PERCENT) level = 'warning';
  return { used: count, max: ceiling, percent, level, remaining: Math.max(0, ceiling - count) };
}

// ── Features ───────────────────────────────────────────────────────────────
// What the PLAN (and an admin override) says, before status is considered.
function featureGrantedByPlan(subscription, feature) {
  const sub = normalizeSubscription(subscription);
  const def = FEATURES[feature];
  if (!def) return { granted: false, source: 'unknown' };
  if (def.alwaysOn) return { granted: true, source: 'always' };
  if (Object.prototype.hasOwnProperty.call(sub.feature_overrides, feature)) {
    return { granted: sub.feature_overrides[feature] === true, source: 'override' };
  }
  return { granted: plans.featureAllowedByPlan(sub.plan, feature), source: 'plan' };
}

const planLabel = (plan) => (PLANS[plan] ? PLANS[plan].label : plan);
// "Growth and above"; the top plan is named alone.
const planAndAbove = (plan) => (plan === plans.PLAN_ORDER[plans.PLAN_ORDER.length - 1] ? planLabel(plan) : `${planLabel(plan)} and above`);

// The answer to "may this workspace use this feature?".
//
//   write = true   an action: creating, changing, sending, running in the background.
//                  Lapsed blocks it for every flag that is not alwaysOn.
//   write = false  a read. A plan that does not include the flag still refuses a read of a
//                  feature that exists only as an analytic view (the route decides which
//                  reads exist at all), but LAPSED never blocks a read: a lapsed workspace
//                  keeps read access to everything its plan includes.
//
// Returns { allowed } or { allowed: false, code: 'plan_feature_locked', feature, reason,
// plan, required_plan, message }.
function evaluateFeature(subscription, feature, { today, write = true } = {}) {
  const sub = normalizeSubscription(subscription);
  const def = FEATURES[feature];
  if (!def) {
    return { allowed: false, code: 'plan_feature_locked', feature, reason: 'unknown', plan: sub.plan, required_plan: null,
      message: 'This feature is not available.' };
  }
  const grant = featureGrantedByPlan(sub, feature);
  const required = plans.planThatUnlocks(feature);
  if (!grant.granted) {
    const message = grant.source === 'override'
      ? `Switched off for this workspace: ${def.label}. Contact Archta if you need it.`
      : required
        ? `Your ${planLabel(sub.plan)} plan does not include ${def.label}. Available on ${planAndAbove(required)}.`
        : `Not available yet: ${def.label}.`;
    return { allowed: false, code: 'plan_feature_locked', feature, reason: grant.source === 'override' ? 'override' : 'plan',
      plan: sub.plan, required_plan: required, message };
  }
  if (!def.alwaysOn && write && effectiveStatus(sub, today).status === 'lapsed') {
    return { allowed: false, code: 'plan_feature_locked', feature, reason: 'lapsed', plan: sub.plan, required_plan: null,
      message: `Your subscription has lapsed, so this is paused: ${def.label}. Reading your data, recording payments and receipts still work. Contact Archta to renew.` };
  }
  return { allowed: true, feature, plan: sub.plan };
}

// Every flag at once, for GET /auth/me and the Plan and usage screen: { feature: boolean }
// meaning "an ACTION on this feature is allowed right now".
function featureMap(subscription, today) {
  const out = {};
  for (const key of plans.FEATURE_KEYS) out[key] = evaluateFeature(subscription, key, { today, write: true }).allowed;
  return out;
}

// ── Adding a record ────────────────────────────────────────────────────────
// May this workspace add `adding` NEW records of this kind, given what it holds now? Only
// ever asked about creating: never about reading, paying, voiding or issuing a receipt.
// `batch`: an import. The whole file is refused, so the sentence has to say that nothing from
// it was added, even when only one row in it would have been new.
function evaluateLimit(subscription, key, used, { adding = 1, today, batch = false, restoring = false } = {}) {
  const sub = normalizeSubscription(subscription);
  const labels = LIMIT_LABELS[key];
  if (!labels) throw new Error(`planRules: unknown limit "${key}"`);
  const max = resolveLimits(sub)[key];
  const state = limitState(used, max);
  const status = effectiveStatus(sub, today).status;

  // Restoring from the bin brings back the workspace's own record rather than adding one, so
  // only the ceiling applies to it: lapsed does not refuse a restore that fits.
  if (restoring) {
    if (max === null || state.used + adding <= max) return { allowed: true, limit: key, used: state.used, max };
    return { allowed: false, code: 'plan_limit_reached', limit: key, reason: 'limit', plan: sub.plan, used: state.used, max,
      room: Math.max(0, max - state.used),
      message: `Restoring this ${labels.singular} would go past your ${planLabel(sub.plan)} plan's limit of ${max} ${labels.plural}. You have ${state.used}, so nothing was restored. Contact Archta to move to a larger plan.` };
  }
  if (status === 'lapsed') {
    return { allowed: false, code: 'plan_limit_reached', limit: key, reason: 'lapsed', plan: sub.plan, used: state.used, max,
      message: `Your subscription has lapsed, so new ${labels.plural} cannot be added right now. Everything you already have stays available, and payments and receipts still work. Contact Archta to renew.` };
  }
  if (max !== null && state.used + adding > max) {
    const room = Math.max(0, max - state.used);
    const message = adding > 1 || batch
      ? `Adding ${adding} ${adding === 1 ? labels.singular : labels.plural} would go past your ${planLabel(sub.plan)} plan's limit of ${max}. You have ${state.used}, so there is room for ${room}. Nothing was added.`
      : `Your ${planLabel(sub.plan)} plan includes up to ${max} ${labels.plural} and this workspace has ${state.used}, so no new ${labels.plural} can be added. Everything you already have stays available. Contact Archta to move to a larger plan.`;
    return { allowed: false, code: 'plan_limit_reached', limit: key, reason: 'limit', plan: sub.plan, used: state.used, max, room, message };
  }
  return { allowed: true, limit: key, used: state.used, max };
}

// ── Money ──────────────────────────────────────────────────────────────────
// What one billing period costs, in naira. Kobo arithmetic (utils/money).
//   pilot               0, always
//   founding lock       the locked amount (it changes the price only)
//   an explicit amount  what an admin agreed (enterprise is "from", so it is always agreed)
//   otherwise           the display price for the plan and period
function periodAmountFor({ plan, billingPeriod, foundingLock, lockedAmount, amount }) {
  if (plan === 'pilot') return 0;
  if (foundingLock) return Number(lockedAmount);
  if (amount !== undefined && amount !== null && amount !== '') return Number(amount);
  return plans.displayPrice(plan, billingPeriod).amount;
}

// What MRR counts: one month's worth. Annual is spread over twelve months, rounded to the kobo.
function monthlyEquivalent(periodAmount, billingPeriod) {
  const kobo = toKobo(periodAmount);
  return toNaira(billingPeriod === 'annual' ? Math.round(kobo / 12) : kobo);
}

// Does a row count as a PAYING customer? A pilot pays nothing; a lapsed one is not paying
// right now; amount 0 is not a payment. (grace is paying: the renewal is merely late.)
function isPayingRow(row, today) {
  const sub = normalizeSubscription(row);
  if (sub.plan === 'pilot') return false;
  if (!(sub.monthly_amount > 0)) return false;
  return effectiveStatus(sub, today).status !== 'lapsed';
}

// ── Admin change → the next row ────────────────────────────────────────────
const TRACKED_FIELDS = ['plan', 'billing_period', 'period_amount', 'monthly_amount', 'status', 'renewal_date',
  'grace_until', 'founding_lock', 'locked_amount', 'limit_overrides', 'feature_overrides'];

const stable = (value) => JSON.stringify(value, (k, v) => (v && typeof v === 'object' && !Array.isArray(v)
  ? Object.keys(v).sort().reduce((o, key) => { o[key] = v[key]; return o; }, {}) : v));

function validateLimitOverrides(input) {
  if (input === null || input === undefined) return {};
  if (typeof input !== 'object' || Array.isArray(input)) throw planError('limit_overrides must be an object.');
  const out = {};
  for (const [key, value] of Object.entries(input)) {
    if (!LIMIT_KEYS.includes(key)) throw planError(`limit_overrides: "${key}" is not a limit (${LIMIT_KEYS.join(', ')}).`);
    if (value === null) { out[key] = null; continue; } // null = unlimited
    if (!Number.isInteger(value) || value < 0 || value > 1000000) {
      throw planError(`limit_overrides.${key} must be a whole number from 0 up, or null for unlimited.`);
    }
    out[key] = value;
  }
  return out;
}

function validateFeatureOverrides(input) {
  if (input === null || input === undefined) return {};
  if (typeof input !== 'object' || Array.isArray(input)) throw planError('feature_overrides must be an object.');
  const out = {};
  for (const [key, value] of Object.entries(input)) {
    const def = FEATURES[key];
    if (!def) throw planError(`feature_overrides: "${key}" is not a feature.`);
    if (typeof value !== 'boolean') throw planError(`feature_overrides.${key} must be true or false.`);
    if (def.alwaysOn) throw planError(`${def.label} is available on every plan and cannot be overridden.`);
    out[key] = value;
  }
  return out;
}

function checkDate(value, name) {
  if (value === null || value === undefined || value === '') return null;
  if (!isBareDate(String(value))) throw planError(`${name} must be a date written YYYY-MM-DD.`);
  return String(value);
}

// Turn what an admin sent into the complete next state of the row, plus what changed.
// `current` is the stored row (or null for an implicit pilot); `input` carries only the
// fields the admin is changing. Anything left out keeps its current value.
//
// Throws a 400 with a sentence for anything that cannot be a real subscription.
function buildChange(current, input, { today }) {
  const cur = normalizeSubscription(current);
  const body = input && typeof input === 'object' ? input : {};
  const has = (key) => Object.prototype.hasOwnProperty.call(body, key);

  const plan = has('plan') ? body.plan : cur.plan;
  if (!plans.isPlan(plan)) throw planError(`plan must be one of: ${plans.PLAN_ORDER.join(', ')}.`);

  let billingPeriod = has('billing_period') ? body.billing_period : cur.billing_period;
  if (!plans.BILLING_PERIODS.includes(billingPeriod)) throw planError(`billing_period must be one of: ${plans.BILLING_PERIODS.join(', ')}.`);

  const limitOverrides = has('limit_overrides') ? validateLimitOverrides(body.limit_overrides) : cur.limit_overrides;
  const featureOverrides = has('feature_overrides') ? validateFeatureOverrides(body.feature_overrides) : cur.feature_overrides;

  let foundingLock = has('founding_lock') ? body.founding_lock === true : cur.founding_lock;
  if (has('founding_lock') && typeof body.founding_lock !== 'boolean') throw planError('founding_lock must be true or false.');
  let lockedAmount = has('locked_amount') ? body.locked_amount : cur.locked_amount;

  let status = has('status') ? body.status : cur.status;
  if (!plans.STATUSES.includes(status)) throw planError(`status must be one of: ${plans.STATUSES.join(', ')}.`);
  let renewalDate = has('renewal_date') ? checkDate(body.renewal_date, 'renewal_date') : cur.renewal_date;
  let graceUntil = has('grace_until') ? checkDate(body.grace_until, 'grace_until') : cur.grace_until;

  let amount;
  if (plan === 'pilot') {
    // A pilot pays nothing and never expires. These are not defaults an admin can argue with.
    if (foundingLock) throw planError('A pilot cannot hold the founding-customer lock: the lock sets a price and a pilot pays nothing.');
    billingPeriod = 'monthly';
    status = 'active';
    renewalDate = null;
    graceUntil = null;
    lockedAmount = null;
    amount = 0;
  } else {
    if (foundingLock) {
      if (lockedAmount === null || lockedAmount === undefined || lockedAmount === '') {
        throw planError('A founding-customer lock needs a locked amount above zero.');
      }
      // utils/amount.js: a plain decimal above zero ("5e26" is a 400, not a price)
      lockedAmount = parseNaira(lockedAmount, { field: 'The locked amount' });
    } else {
      lockedAmount = null;
    }
    // The billing date. Switching a workspace onto a paid plan starts a period today.
    const wasPaid = cur.plan !== 'pilot';
    if (!renewalDate || (!wasPaid && !has('renewal_date'))) {
      const start = new Date(`${today}T00:00:00Z`);
      renewalDate = addMonthsUTC(start, billingPeriod === 'annual' ? 12 : 1).toISOString().slice(0, 10);
    }
    // An agreed amount: a plain decimal of naira, zero or more (utils/amount.js).
    const explicitAmount = has('amount') && body.amount !== null && body.amount !== ''
      ? parseNaira(body.amount, { field: 'amount', allowZero: true })
      : undefined;
    amount = periodAmountFor({
      plan, billingPeriod, foundingLock, lockedAmount,
      // Keep the agreed amount across unrelated edits (a status change must not reprice).
      amount: has('amount') ? explicitAmount : (cur.plan === plan && cur.billing_period === billingPeriod && !has('founding_lock') ? cur.period_amount : undefined),
    });
    if (!(amount >= 0)) throw planError('The period amount is not a valid number.');
    // Extending the renewal date past today puts the workspace back in good standing unless
    // an admin said otherwise in the same request.
    if (has('renewal_date') && !has('status') && renewalDate && renewalDate >= today) {
      status = 'active';
      graceUntil = null;
    }
    if (status === 'grace' && !graceUntil) graceUntil = addDays(today > (renewalDate || today) ? today : renewalDate, GRACE_DAYS);
    if (status !== 'grace') graceUntil = null;
  }

  const next = {
    plan,
    billing_period: billingPeriod,
    period_amount: toNaira(toKobo(amount)),
    monthly_amount: monthlyEquivalent(amount, billingPeriod),
    status,
    renewal_date: renewalDate,
    grace_until: graceUntil,
    founding_lock: plan === 'pilot' ? false : foundingLock,
    locked_amount: lockedAmount === undefined ? null : lockedAmount,
    limit_overrides: limitOverrides,
    feature_overrides: featureOverrides,
  };

  const before = {
    plan: cur.plan, billing_period: cur.billing_period, period_amount: cur.period_amount, monthly_amount: cur.monthly_amount,
    status: cur.status, renewal_date: cur.renewal_date, grace_until: cur.grace_until, founding_lock: cur.founding_lock,
    locked_amount: cur.locked_amount, limit_overrides: cur.limit_overrides, feature_overrides: cur.feature_overrides,
  };
  const changedFields = TRACKED_FIELDS.filter((f) => stable(before[f]) !== stable(next[f]));
  // A change of plan, period or price starts a new subscription PERIOD (so the 12-month MRR
  // trend keeps what was true each month); everything else edits the current one in place.
  const newPeriod = cur.implicit
    ? true
    : ['plan', 'billing_period', 'monthly_amount'].some((f) => changedFields.includes(f));

  return { next, before, changedFields, newPeriod, implicitBefore: cur.implicit };
}

// ── Admin Health ───────────────────────────────────────────────────────────
// 'lapsed' | 'grace' | 'expiring' (renews within EXPIRING_SOON_DAYS) | null.
function healthClass(subscription, today) {
  const sub = normalizeSubscription(subscription);
  if (sub.plan === 'pilot') return null;
  const eff = effectiveStatus(sub, today);
  if (eff.status === 'lapsed') return 'lapsed';
  if (eff.status === 'grace') return 'grace';
  if (eff.days_to_renewal !== null && eff.days_to_renewal >= 0 && eff.days_to_renewal <= EXPIRING_SOON_DAYS) return 'expiring';
  return null;
}

// ── The Plan and usage screen ──────────────────────────────────────────────
// Everything the owner's screen draws, from the row and three counts. No checkout, no payment.
function describePlan(subscription, usage, { today }) {
  const sub = normalizeSubscription(subscription);
  const eff = effectiveStatus(sub, today);
  const limits = resolveLimits(sub);
  const limitRows = LIMIT_KEYS.map((key) => ({
    key, label: LIMIT_LABELS[key].title, ...limitState(usage[key], limits[key]),
    overridden: Object.prototype.hasOwnProperty.call(sub.limit_overrides, key),
  }));
  const featureRows = plans.FEATURE_KEYS
    .filter((key) => !FEATURES[key].reserved)
    .map((key) => {
      const grant = featureGrantedByPlan(sub, key);
      const check = evaluateFeature(sub, key, { today, write: true });
      return {
        key, label: FEATURES[key].label, description: FEATURES[key].description,
        included: grant.granted, available: check.allowed,
        paused: grant.granted && !check.allowed, // included, but lapsed
        unlocked_by: grant.granted ? null : plans.planThatUnlocks(key),
        unlocked_by_label: grant.granted ? null : planLabel(plans.planThatUnlocks(key)),
        override: grant.source === 'override' ? grant.granted : null,
      };
    });
  const banner = bannerFor(sub, eff, limitRows);
  return {
    plan: sub.plan,
    plan_label: planLabel(sub.plan),
    plan_description: PLANS[sub.plan].description,
    support_label: PLANS[sub.plan].supportLabel,
    billing_period: sub.billing_period,
    period_amount: sub.period_amount,
    monthly_amount: sub.monthly_amount,
    price_is_from: PLANS[sub.plan].priceIsFrom && !sub.founding_lock && sub.period_amount === plans.displayPrice(sub.plan, sub.billing_period).amount,
    founding_customer: sub.founding_lock,
    status: eff.status,
    renewal_date: eff.renewal_date,
    days_to_renewal: eff.days_to_renewal,
    grace_ends_on: eff.grace_ends_on,
    warn_percent: WARN_PERCENT,
    grace_days: GRACE_DAYS,
    limits: limitRows,
    features: featureRows,
    banner,
  };
}

// The one-line notice the app shows across the top: grace (everything works), lapsed
// (restricted), or a limit at 80% / 100%. null when there is nothing to say.
function bannerFor(sub, eff, limitRows) {
  if (eff.status === 'lapsed') {
    return { kind: 'lapsed', tone: 'danger', message: 'Your subscription has lapsed. You can still see everything, record payments and issue receipts, but new buyers, team invitations, projects and plan features are paused until it is renewed.' };
  }
  if (eff.status === 'grace') {
    return { kind: 'grace', tone: 'warn', message: `Your subscription renewal date has passed. Everything keeps working until ${eff.grace_ends_on}; after that new buyers, invitations, projects and plan features pause. Please renew.` };
  }
  const full = limitRows.filter((r) => r.level === 'full' || r.level === 'over');
  if (full.length) {
    const names = full.map((r) => `${r.used} of ${r.max} ${LIMIT_LABELS[r.key].plural}`).join(', ');
    return { kind: 'limit_reached', tone: 'danger', message: `You are at your plan's limit (${names}). Nothing you have is affected, but no more can be added until the plan changes.` };
  }
  const near = limitRows.filter((r) => r.level === 'warning');
  if (near.length) {
    const names = near.map((r) => `${r.used} of ${r.max} ${LIMIT_LABELS[r.key].plural} (${r.percent}%)`).join(', ');
    return { kind: 'limit_warning', tone: 'warn', message: `You are close to your plan's limit: ${names}.` };
  }
  return null;
}

// ── Archta's own revenue (admin Revenue tab) ───────────────────────────────
// Pure: the rows are passed in, the Lagos clock is `today`. A PILOT is never a paying customer
// and contributes nothing to MRR (it carries amount 0, and is excluded by plan as well — two
// independent reasons, so a hand-edited amount cannot make a pilot count). A LAPSED workspace
// is not paying either; a workspace in grace still is (its renewal is only late). The founding-
// customer price lock needs nothing special here: monthly_amount already holds the locked price.
//
// Subscriptions are PERIODS (a plan, billing-period or price change ends one and starts the
// next), so "churn" is not "a row ended" — that would count every upgrade. A workspace has
// churned when it was paying at the start of the month and is not paying now.
function computeRevenue({ current, atMonthStart, history, today, monthStarts }) {
  const round2 = (n) => Math.round(Number(n) * 100) / 100;
  const paying = (current || []).filter((r) => isPayingRow(r, today));
  const mrr = round2(paying.reduce((sum, r) => sum + Number(r.monthly_amount || 0), 0));

  const mrrByPlan = {};
  for (const r of paying) mrrByPlan[r.plan] = round2((mrrByPlan[r.plan] || 0) + Number(r.monthly_amount || 0));

  const payingNow = new Set(paying.map((r) => r.organization_id));
  const startRows = (atMonthStart || []).filter((r) => r.plan !== 'pilot' && Number(r.monthly_amount) > 0);
  const startOrgs = new Set(startRows.map((r) => r.organization_id));
  const churned = [...startOrgs].filter((id) => !payingNow.has(id)).length;
  const mrrStart = round2(startRows.reduce((sum, r) => sum + Number(r.monthly_amount || 0), 0));

  const overlaps = (r, from, to) => {
    const started = Date.parse(r.started_at);
    const ended = r.ended_at ? Date.parse(r.ended_at) : Infinity;
    return started < Date.parse(to) && ended > Date.parse(from);
  };
  const trend = (monthStarts || []).map(({ month, start, end }) => ({
    month,
    mrr: round2((history || [])
      .filter((r) => r.plan !== 'pilot' && overlaps(r, start, end))
      .reduce((sum, r) => sum + Number(r.monthly_amount || 0), 0)),
  }));

  const nonPilot = (current || []).filter((r) => r.plan !== 'pilot');
  const statusOf = (r) => effectiveStatus(r, today).status;
  return {
    mrr,
    total_paying_customers: paying.length,
    average_revenue_per_customer: paying.length ? round2(mrr / paying.length) : 0,
    churn_rate: startOrgs.size ? round2((churned / startOrgs.size) * 100) : 0,
    monthly_growth_rate: mrrStart ? round2(((mrr - mrrStart) / mrrStart) * 100) : null,
    mrr_by_plan: mrrByPlan,
    monthly_mrr_last_12: trend,
    // Not paying, and why — so a number that fell is explained on the same screen.
    pilot_rows: (current || []).filter((r) => r.plan === 'pilot').length,
    grace_customers: nonPilot.filter((r) => statusOf(r) === 'grace').length,
    lapsed_customers: nonPilot.filter((r) => statusOf(r) === 'lapsed').length,
    founding_customers: paying.filter((r) => r.founding_lock).length,
  };
}

module.exports = {
  IMPLICIT_PILOT, normalizeSubscription, effectiveStatus, resolveLimits, limitState, featureGrantedByPlan,
  evaluateFeature, featureMap, evaluateLimit, periodAmountFor, monthlyEquivalent, isPayingRow,
  buildChange, healthClass, describePlan, bannerFor, validateLimitOverrides, validateFeatureOverrides,
  TRACKED_FIELDS, planLabel, computeRevenue,
};
