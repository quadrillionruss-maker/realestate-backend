// plans.js — the single source of truth for plans, limits, feature flags and prices.
//
// Pure data and pure helpers: no database, no Express, no clock. Nothing else in the
// application names a plan, a limit or a flag as a literal — it asks this file (through
// services/planRules.js and services/entitlements.js). A number that changes here changes
// everywhere, and a test (src/test/plans.test.js) greps the source tree to keep it so.
//
// ── PLANS ──────────────────────────────────────────────────────────────────
//   pilot        every feature, no limits, no expiry. The default for every workspace,
//                existing or new: a workspace with no re_subscriptions row IS a pilot.
//   starter      300 buyers · 5 staff · 5 projects
//   growth       2,000 buyers · 20 staff · unlimited projects
//   enterprise   unlimited (price from)
//
// "Founding customer" is NOT a plan. It is a price lock on a workspace's subscription (a
// flag and a locked amount, capped at FOUNDING_LOCK_CAP workspaces) and changes the price
// only — never a feature or a limit.
//
// ── FEATURES ───────────────────────────────────────────────────────────────
// Each flag names the LOWEST plan that includes it; a higher plan includes everything below
// it, so growth is "everything in starter, plus" by construction and cannot drift.
//   minPlan 'reserved'  declared so it can be switched on per workspace later; no plan
//                       includes it and nothing consumes it yet.
//   alwaysOn            never locked, on any plan, in any status (including lapsed).
//                       NDPR / data-protection tools are the reason: a buyer's right to
//                       erasure cannot depend on a subscription.
//
// There is deliberately NO customRoles flag and no custom-roles feature. Roles live only in
// services/permissions.js.

const PLAN_ORDER = ['pilot', 'starter', 'growth', 'enterprise'];

// Lowest-to-highest rank among the PAID tiers. pilot is not on this ladder: it holds every
// flag for its own reasons (see featureAllowedByPlan).
const TIER = { starter: 1, growth: 2, enterprise: 3 };

const BILLING_PERIODS = ['monthly', 'annual'];
const STATUSES = ['active', 'grace', 'lapsed'];

// Annual is ten months for twelve.
const ANNUAL_MONTHS_CHARGED = 10;

// 80% of any limit warns; 100% blocks NEW records of that kind.
const WARN_PERCENT = 80;

// Lapsed: 'grace' for this many days after the renewal date (everything works, with a
// banner), then restricted. Never locked out.
const GRACE_DAYS = 14;

// Admin Health lists a plan whose renewal falls within this many days.
const EXPIRING_SOON_DAYS = 14;

// How many workspaces may hold the founding-customer price lock. Overridable per deployment
// (FOUNDING_LOCK_CAP, read in config/env.js); this is the default.
const DEFAULT_FOUNDING_LOCK_CAP = 3;

// The three things a plan counts. `null` = unlimited.
const LIMIT_KEYS = ['buyers', 'staff', 'projects'];

// What a plan counts across a GROUP rather than inside one workspace (kept apart from
// LIMIT_KEYS, which are per workspace). `null` = unlimited. A plan without the group
// dashboard has no branches to make.
const GROUP_LIMIT_KEYS = ['branches'];

const LIMIT_LABELS = {
  buyers: { singular: 'buyer', plural: 'buyers', title: 'Buyers' },
  staff: { singular: 'staff member', plural: 'staff', title: 'Staff' },
  projects: { singular: 'project', plural: 'projects', title: 'Projects' },
};

const PLANS = {
  pilot: {
    label: 'Pilot',
    description: 'Everything switched on, no limits. For workspaces still being set up.',
    limits: { buyers: null, staff: null, projects: null },
    groupLimits: { branches: null },
    monthly: 0,
    priceIsFrom: false,
    supportLabel: null,
  },
  starter: {
    label: 'Starter',
    description: 'The core app for a developer selling off-plan.',
    limits: { buyers: 300, staff: 5, projects: 5 },
    groupLimits: { branches: 0 },
    monthly: 90000,
    priceIsFrom: false,
    supportLabel: null,
  },
  growth: {
    label: 'Growth',
    description: 'Collections, Sales Velocity, AI agents, WhatsApp, campaigns, exports and escrow.',
    limits: { buyers: 2000, staff: 20, projects: null },
    groupLimits: { branches: 0 },
    monthly: 250000,
    priceIsFrom: false,
    supportLabel: null,
  },
  enterprise: {
    label: 'Enterprise',
    description: 'Everything in Growth, plus Branch Managers and group and multi-company dashboards.',
    limits: { buyers: null, staff: null, projects: null },
    groupLimits: { branches: null },
    monthly: 600000,
    priceIsFrom: true,
    // A label shown on the plan and nothing else: no behaviour is attached to it.
    supportLabel: 'Priority support',
  },
};

const FEATURES = {
  // ── starter ──
  core: { label: 'Core app', minPlan: 'starter', alwaysOn: true,
    description: 'Buyers, reservations, payments, receipts, documents, the daily brief.' },
  importWizard: { label: 'Import wizard', minPlan: 'starter',
    description: 'Bring buyers and units in from a spreadsheet.' },
  inquiries: { label: 'Inquiries', minPlan: 'starter',
    description: 'Log prospects and move them through the sales funnel.' },
  paymentStress: { label: 'Payment Stress', minPlan: 'starter',
    description: 'A payment-stress category for every buyer with a balance.' },
  ndprTools: { label: 'Data-protection tools', minPlan: 'starter', alwaysOn: true,
    description: 'Consent, erasure requests and the NDPR retention workflow. Included on every plan.' },
  // ── growth ──
  collectionsDashboard: { label: 'Collections dashboard and history', minPlan: 'growth',
    description: 'The collections report and the collections outcome analytics.' },
  salesVelocity: { label: 'Sales Velocity', minPlan: 'growth',
    description: 'Funnel speed, conversion and sales-rep comparison.' },
  aiAgents: { label: 'AI agents', minPlan: 'growth',
    description: 'The collections, sales, document, finance and market-intelligence agents.' },
  whatsapp: { label: 'WhatsApp connection', minPlan: 'growth',
    description: 'Connect WhatsApp and let Archta message buyers there.' },
  exports: { label: 'Exports', minPlan: 'growth',
    description: 'CSV exports of payments, buyers, reservations and the custom export.' },
  escrow: { label: 'Escrow tracking', minPlan: 'growth',
    description: 'Record money held by a lawyer or other custodian, and its releases.' },
  campaigns: { label: 'Campaigns', minPlan: 'growth',
    description: 'Bulk email, SMS and WhatsApp to a chosen slice of the buyer list.' },
  // ── enterprise ──
  branchManagers: { label: 'Branch managers', minPlan: 'enterprise',
    description: 'Invite and configure a Branch Manager for a branch workspace.' },
  groupDashboards: { label: 'Group and multi-company dashboards', minPlan: 'enterprise',
    description: 'One consolidated view across the branch workspaces you own.' },
  // ── reserved: declared, not built ──
  // The "Powered by Archta" footer is the platform operator's switch alone. No plan hides it.
  portalNoFooter: { label: 'Buyer portal without the "Powered by Archta" footer', minPlan: 'reserved', reserved: true,
    description: 'Reserved. No plan hides the footer.' },
  commissions: { label: 'Commissions', minPlan: 'reserved', reserved: true,
    description: 'Reserved. Not a plan feature yet.' },
  portalCustomDomain: { label: 'Portal custom domain', minPlan: 'reserved', reserved: true,
    description: 'Reserved. Not built.' },
  portalBranding: { label: 'Portal branding', minPlan: 'reserved', reserved: true,
    description: 'Reserved. Not built.' },
};

const FEATURE_KEYS = Object.keys(FEATURES);

const isPlan = (plan) => PLAN_ORDER.includes(plan);

// Does the PLAN ITSELF include this flag? (Overrides and status are applied by planRules.)
// pilot holds every flag, reserved ones included; a paid plan holds a flag when its tier is
// at or above the flag's minimum; a reserved flag belongs to no paid plan.
function featureAllowedByPlan(plan, feature) {
  const def = FEATURES[feature];
  if (!def) return false;
  if (def.alwaysOn) return true;
  if (plan === 'pilot') return true;
  if (def.minPlan === 'reserved') return false;
  return (TIER[plan] || 0) >= TIER[def.minPlan];
}

// The cheapest plan that includes a flag, for "Unlocked on Growth". null for reserved.
function planThatUnlocks(feature) {
  const def = FEATURES[feature];
  if (!def || def.minPlan === 'reserved') return null;
  return def.minPlan;
}

// A plan's default limit for one key (null = unlimited).
function defaultLimit(plan, key) {
  const p = PLANS[plan];
  if (!p || !LIMIT_KEYS.includes(key)) return null;
  return p.limits[key];
}

// A plan's limit for something counted across a group (null = unlimited).
function groupLimit(plan, key) {
  const p = PLANS[plan];
  if (!p || !GROUP_LIMIT_KEYS.includes(key)) return null;
  return p.groupLimits[key];
}

// Display prices, in naira, for one billing period. Money arithmetic in kobo (utils/money).
// The "from" flag is carried so the screen can say "from ₦600,000".
function displayPrice(plan, period) {
  const { toKobo, toNaira } = require('../utils/money');
  const p = PLANS[plan];
  if (!p) return null;
  const months = period === 'annual' ? ANNUAL_MONTHS_CHARGED : 1;
  return { amount: toNaira(toKobo(p.monthly) * months), from: p.priceIsFrom };
}

module.exports = {
  PLAN_ORDER, TIER, BILLING_PERIODS, STATUSES, ANNUAL_MONTHS_CHARGED, WARN_PERCENT, GRACE_DAYS,
  EXPIRING_SOON_DAYS, DEFAULT_FOUNDING_LOCK_CAP, LIMIT_KEYS, LIMIT_LABELS, PLANS, FEATURES, FEATURE_KEYS,
  GROUP_LIMIT_KEYS, isPlan, featureAllowedByPlan, planThatUnlocks, defaultLimit, groupLimit, displayPrice,
};
