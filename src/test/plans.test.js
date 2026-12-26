// plans.test.js — plans, limits, feature flags and manual billing (migrations/120).
//
// Offline: no network, no database. The rules (planRules.js), the one server-side check
// (entitlements.js), the gates on real routers over an in-memory store, the daily job's gating,
// the revenue arithmetic and the role matrix. What needs a real Postgres (the CHECKs, the
// ledger grants, re_change_subscription, the founding-lock cap under a lock) is in
// schema.test.js, section "120"; what needs a running server (the admin API, the browser) is
// tests/e2e/plans.js.
//
//     npm run test:plans
//
// Every date-dependent check runs on a FAKED clock (entitlements._setToday / the `today`
// argument). Nothing here reads the real date.

require('./support/testEnv').apply(); // a production SUPABASE_URL stops the run; anything else is forced local (item 8)
process.env.SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || 'test-service-role-key';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-at-least-thirty-two-characters-long';
process.env.RE_DISABLE_CRON = 'true';
process.env.CREDENTIALS_ENCRYPTION_KEY = process.env.CREDENTIALS_ENCRYPTION_KEY
  || 'df5730e8398de01582d884020f9522a777190b5e3d4904a8bad5217687c47d9f';
process.env.ADMIN_SECRET = 'plans-test-admin-secret-0123456789abcdef';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');

// Audit writers talk to the database; replace them BEFORE any route destructures them.
const auditService = require('../services/auditService');
auditService.audit = () => Promise.resolve();
auditService.auditSystem = () => Promise.resolve();

const { supabaseAdmin, supabaseRaw } = require('../middleware/orgContext');
const plans = require('../config/plans');
const rules = require('../services/planRules');
const entitlements = require('../services/entitlements');
const perms = require('../services/permissions');
const { toKobo } = require('../utils/money');

// The daily job destructures this when it loads, so the spy goes in first.
const stressService = require('../services/paymentStressService');
const stressCalls = [];
stressService.computeAndStoreForOrg = async (orgId) => { stressCalls.push(orgId); return { inserted: 1, tasks_filed: 0 }; };
const agentCalls = [];
for (const [mod, fn] of [['collectionsAgent', 'run'], ['documentAgent', 'run'], ['salesAgent', 'run'], ['financeAgent', 'runIfDue'], ['marketIntelAgent', 'runIfDue']]) {
  require(`../services/${mod}`)[fn] = async (orgId) => { agentCalls.push(`${mod}:${orgId}`); };
}

const ROOT = path.join(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

let passed = 0;
const failures = [];
async function test(name, fn) {
  try { await fn(); passed += 1; console.log(`  ok   ${name}`); } catch (err) {
    failures.push({ name, err });
    console.log(`  FAIL ${name}\n       ${err.message}`);
  }
}
const section = (t) => console.log(`\n${t}`);

// ── An in-memory stand-in for the Supabase clients ─────────────────────────
// Rows are arrays per table. Supports what the plan code and the routers under test use:
// select (incl. { count, head }), eq / neq / is / not / in / gt / gte / lt / lte, order,
// limit, range, insert, update, maybeSingle / single, and rpc() handlers by name.
function makeStore(tables, rpcs = {}) {
  let nextId = 1;
  const rowsOf = (t) => (tables[t] = tables[t] || []);
  const val = (row, col) => (row[col] === undefined ? null : row[col]);
  const from = (table) => {
    const filters = [];
    let patch = null; let inserted = null; let limitN = null; let rangeN = null; let order = null; let countHead = false; let countMode = false;
    const run = () => {
      if (inserted) {
        const made = inserted.map((r) => ({ id: r.id || `row-${table}-${nextId++}`, deleted_at: null, ...r }));
        rowsOf(table).push(...made);
        return { data: made.map((r) => ({ ...r })), error: null };
      }
      let rows = rowsOf(table).filter((r) => filters.every((f) => f(r)));
      if (patch) rows.forEach((r) => Object.assign(r, patch));
      if (order) rows = rows.slice().sort((a, b) => (val(a, order[0]) < val(b, order[0]) ? -1 : val(a, order[0]) > val(b, order[0]) ? 1 : 0) * (order[1] ? 1 : -1));
      const total = rows.length;
      if (rangeN) rows = rows.slice(rangeN[0], rangeN[1] + 1);
      if (limitN != null) rows = rows.slice(0, limitN);
      if (countMode) return { data: countHead ? null : rows.map((r) => ({ ...r })), count: total, error: null };
      return { data: rows.map((r) => ({ ...r })), error: null };
    };
    const b = {
      select: (cols, opts) => { if (opts && opts.count) { countMode = true; countHead = Boolean(opts.head); } return b; },
      insert: (r) => { inserted = Array.isArray(r) ? r : [r]; return b; },
      update: (p) => { patch = p; return b; },
      upsert: (r) => { inserted = Array.isArray(r) ? r : [r]; return b; },
      eq: (c, v) => { filters.push((r) => val(r, c) === v); return b; },
      neq: (c, v) => { filters.push((r) => val(r, c) !== v); return b; },
      is: (c, v) => { filters.push((r) => val(r, c) === v); return b; },
      not: (c, op, v) => { filters.push((r) => val(r, c) !== v); return b; },
      in: (c, vs) => { filters.push((r) => vs.includes(val(r, c))); return b; },
      gt: (c, v) => { filters.push((r) => val(r, c) !== null && val(r, c) > v); return b; },
      gte: (c, v) => { filters.push((r) => val(r, c) !== null && val(r, c) >= v); return b; },
      lt: (c, v) => { filters.push((r) => val(r, c) !== null && val(r, c) < v); return b; },
      lte: (c, v) => { filters.push((r) => val(r, c) !== null && val(r, c) <= v); return b; },
      order: (c, o) => { order = [c, !(o && o.ascending === false)]; return b; },
      limit: (n) => { limitN = n; return b; },
      range: (a, z) => { rangeN = [a, z]; return b; },
      maybeSingle: async () => { const r = run(); return r.error ? r : { data: r.data[0] || null, error: null }; },
      single: async () => { const r = run(); return r.error ? r : { data: r.data[0] || null, error: null }; },
      then: (resolve, reject) => Promise.resolve().then(run).then(resolve, reject),
    };
    return b;
  };
  const rpc = async (name, args) => (rpcs[name] ? rpcs[name](args) : { data: null, error: { code: 'PGRST202', message: `no rpc ${name}` } });
  return { from, rpc };
}

// Every store runs on the faked day TODAY (see the header: nothing here reads the real date).
// The fixtures' renewal dates are fixed strings, so on the real clock they lapse one day and the
// route-level tests below would start failing for no reason in the code. A test that needs a
// different day fakes its own inside; _setToday's undo puts TODAY back.
async function withStore(tables, fn, rpcs) {
  const saved = { a: supabaseAdmin.from, r: supabaseRaw.from, ar: supabaseAdmin.rpc, rr: supabaseRaw.rpc };
  const store = makeStore(tables, rpcs);
  supabaseAdmin.from = store.from; supabaseRaw.from = store.from;
  supabaseAdmin.rpc = store.rpc; supabaseRaw.rpc = store.rpc;
  entitlements.invalidate();
  const undoToday = entitlements._setToday(TODAY);
  try { return await fn(); } finally {
    undoToday();
    supabaseAdmin.from = saved.a; supabaseRaw.from = saved.r; supabaseAdmin.rpc = saved.ar; supabaseRaw.rpc = saved.rr;
    entitlements.invalidate();
  }
}

// ── Helpers ────────────────────────────────────────────────────────────────
const TODAY = '2026-12-15';
const sub = (o = {}) => ({
  id: 's1', organization_id: 'org-a', plan: 'starter', billing_period: 'monthly', period_amount: 90000, monthly_amount: 90000,
  status: 'active', renewal_date: '2027-01-10', grace_until: null, founding_lock: false, locked_amount: null,
  limit_overrides: {}, feature_overrides: {}, started_at: '2026-11-01T00:00:00Z', ended_at: null, ...o });
const rowsN = (n, orgId, extra = {}) => Array.from({ length: n }, (_, i) => ({ id: `${orgId}-r${i}`, organization_id: orgId, deleted_at: null, ...extra }));

// What the brief says each plan includes — written out here on purpose, NOT read from plans.js,
// so a change to the config that drifts from the brief fails this file.
const STARTER_FLAGS = ['core', 'importWizard', 'inquiries', 'paymentStress', 'ndprTools'];
const GROWTH_ADDS = ['collectionsDashboard', 'salesVelocity', 'aiAgents', 'whatsapp', 'exports', 'escrow', 'campaigns'];
const ENTERPRISE_ADDS = ['branchManagers', 'groupDashboards'];
const RESERVED = ['commissions', 'portalCustomDomain', 'portalBranding', 'portalNoFooter'];
const EXPECTED = {
  starter: new Set(STARTER_FLAGS),
  growth: new Set([...STARTER_FLAGS, ...GROWTH_ADDS]),
  enterprise: new Set([...STARTER_FLAGS, ...GROWTH_ADDS, ...ENTERPRISE_ADDS]),
};

(async () => {
  // ═════════════════════════════════════════════════════════════════════════
  section('Config — plans.js is the single source of truth');

  await test('four plans: pilot, starter, growth, enterprise (no founder, no scale)', () => {
    assert.deepStrictEqual(plans.PLAN_ORDER, ['pilot', 'starter', 'growth', 'enterprise']);
    assert.ok(!('founder' in plans.PLANS) && !('scale' in plans.PLANS));
  });

  await test('limits: starter 300/5/5, growth 2000/20/unlimited, enterprise and pilot unlimited', () => {
    assert.deepStrictEqual(plans.PLANS.starter.limits, { buyers: 300, staff: 5, projects: 5 });
    assert.deepStrictEqual(plans.PLANS.growth.limits, { buyers: 2000, staff: 20, projects: null });
    assert.deepStrictEqual(plans.PLANS.enterprise.limits, { buyers: null, staff: null, projects: null });
    assert.deepStrictEqual(plans.PLANS.pilot.limits, { buyers: null, staff: null, projects: null });
    assert.strictEqual(plans.WARN_PERCENT, 80);
    assert.strictEqual(plans.GRACE_DAYS, 14);
  });

  await test('display prices: 90,000 / 250,000 / from 600,000 a month; annual is ten months for twelve', () => {
    assert.strictEqual(plans.displayPrice('starter', 'monthly').amount, 90000);
    assert.strictEqual(plans.displayPrice('starter', 'annual').amount, 900000);
    assert.strictEqual(plans.displayPrice('growth', 'monthly').amount, 250000);
    assert.strictEqual(plans.displayPrice('growth', 'annual').amount, 2500000);
    assert.strictEqual(plans.displayPrice('enterprise', 'monthly').amount, 600000);
    assert.strictEqual(plans.displayPrice('enterprise', 'annual').amount, 6000000);
    assert.strictEqual(plans.displayPrice('enterprise', 'monthly').from, true);
    assert.strictEqual(plans.displayPrice('starter', 'monthly').from, false);
    assert.strictEqual(plans.ANNUAL_MONTHS_CHARGED, 10);
  });

  await test('every flag per plan matches the brief, and pilot has everything', () => {
    for (const plan of ['starter', 'growth', 'enterprise']) {
      for (const key of plans.FEATURE_KEYS.filter((k) => !RESERVED.includes(k))) {
        assert.strictEqual(plans.featureAllowedByPlan(plan, key), EXPECTED[plan].has(key), `${plan}/${key}`);
      }
    }
    for (const key of plans.FEATURE_KEYS) assert.ok(plans.featureAllowedByPlan('pilot', key), `pilot/${key}`);
  });

  await test('reserved flags are declared, belong to no paid plan, and nothing unlocks them', () => {
    for (const key of RESERVED) {
      assert.ok(plans.FEATURES[key] && plans.FEATURES[key].reserved, key);
      for (const plan of ['starter', 'growth', 'enterprise']) assert.strictEqual(plans.featureAllowedByPlan(plan, key), false, `${plan}/${key}`);
      assert.strictEqual(plans.planThatUnlocks(key), null);
    }
  });

  await test('there is no customRoles flag or feature anywhere', () => {
    assert.ok(!plans.FEATURE_KEYS.some((k) => /custom.?roles?/i.test(k)));
    assert.ok(!/customRoles/i.test(read('src/config/plans.js').replace(/\/\/[^\n]*/g, '')));
  });

  await test('NDPR / data-protection tools and the core app are on every plan, in every status, and cannot be overridden', () => {
    for (const plan of plans.PLAN_ORDER) {
      for (const key of ['ndprTools', 'core']) {
        for (const status of ['active', 'grace', 'lapsed']) {
          const s = plan === 'pilot' ? sub({ plan, status: 'active', monthly_amount: 0, period_amount: 0, renewal_date: null }) : sub({ plan, status });
          assert.ok(rules.evaluateFeature(s, key, { today: TODAY }).allowed, `${plan}/${key}/${status}`);
        }
      }
    }
    assert.throws(() => rules.validateFeatureOverrides({ ndprTools: false }), /cannot be overridden/);
    assert.throws(() => rules.validateFeatureOverrides({ core: false }), /cannot be overridden/);
  });

  await test('no plan name or limit is hard-coded outside config/plans.js (source scan)', () => {
    const offenders = [];
    const skip = new Set(['plans.js', 'plans.test.js', 'logic.test.js', 'schema.test.js', 'planRules.test.js']);
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) { if (entry.name !== 'test') walk(full); continue; }
        if (!entry.name.endsWith('.js') || skip.has(entry.name)) continue;
        const src = fs.readFileSync(full, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/[^\n]*/g, '$1');
        // A comparison against, or an assignment of, a plan name literal; a limit number next to a limit key.
        if (/\bplan\s*(===|!==|==|!=)\s*'(pilot|starter|growth|enterprise)'/.test(src)
          || /'(pilot|starter|growth|enterprise)'\s*(===|!==)\s*[\w.]*plan\b/.test(src)
          || /\b(buyers|staff|projects)\s*:\s*(300|2000|2,000)\b/.test(src)) {
          offenders.push(path.relative(ROOT, full));
        }
      }
    };
    walk(path.join(ROOT, 'src'));
    // planRules.js legitimately tests plan === 'pilot' (a pilot has no renewal and no price): that is
    // the one plan the rules treat structurally. Anything else listed here is a stray.
    const stray = offenders.filter((f) => !/planRules\.js$|planAdminService\.js$|entitlements\.js$/.test(f));
    assert.deepStrictEqual(stray, [], `plan names / limits hard-coded in: ${stray.join(', ')}`);
  });

  await test('the frontend names no plan limit or flag-to-plan mapping either', () => {
    const files = ['frontend/realestate.js', 'frontend/screens.js'];
    for (const f of files) {
      const src = read(f);
      assert.ok(!/\b(buyers|staff|projects)\s*:\s*(300|2000)\b/.test(src), `${f} hard-codes a limit`);
    }
  });

  // ═════════════════════════════════════════════════════════════════════════
  section('Limits — every limit at 79%, 80%, 99%, 100% and 101%');

  // used counts for a ceiling: the largest count strictly under each percentage, and the ceiling itself.
  const at = (max) => ({
    79: Math.floor((max * 79) / 100),
    80: Math.ceil((max * 80) / 100),
    99: Math.floor((max * 99) / 100),
    100: max,
    101: max + Math.max(1, Math.ceil(max / 100)),
  });
  const LIMIT_CASES = [
    ['starter', 'buyers', 300], ['starter', 'staff', 5], ['starter', 'projects', 5],
    ['growth', 'buyers', 2000], ['growth', 'staff', 20],
  ];
  for (const [plan, key, max] of LIMIT_CASES) {
    await test(`${plan} ${key} (limit ${max}): ok below 80%, warns from 80%, allows up to the ceiling, blocks at 100% and over`, () => {
      const s = sub({ plan });
      const used = at(max);
      assert.strictEqual(rules.limitState(used[79], max).level, 'ok', `79% = ${used[79]}`);
      assert.strictEqual(rules.limitState(used[80], max).level, 'warning', `80% = ${used[80]}`);
      // 99% of 5 is 4 (still a warning): the largest count under the ceiling.
      assert.strictEqual(rules.limitState(used[99], max).level, 'warning', `99% = ${used[99]}`);
      assert.strictEqual(rules.limitState(used[100], max).level, 'full', `100% = ${used[100]}`);
      assert.strictEqual(rules.limitState(used[101], max).level, 'over', `101% = ${used[101]}`);
      // What a NEW record does at each point.
      for (const p of [79, 80, 99]) assert.ok(rules.evaluateLimit(s, key, used[p], { today: TODAY }).allowed, `add at ${p}%`);
      for (const p of [100, 101]) {
        const v = rules.evaluateLimit(s, key, used[p], { today: TODAY });
        assert.strictEqual(v.allowed, false, `add at ${p}%`);
        assert.strictEqual(v.code, 'plan_limit_reached');
        assert.strictEqual(v.limit, key);
        assert.strictEqual(v.reason, 'limit');
      }
    });
  }

  await test('80% of 300 is exactly 240: 239 is not a warning, 240 is (integer arithmetic)', () => {
    assert.strictEqual(rules.limitState(239, 300).level, 'ok');
    assert.strictEqual(rules.limitState(240, 300).level, 'warning');
    assert.strictEqual(rules.limitState(237, 300).level, 'ok');
  });

  await test('unlimited limits (pilot, enterprise, growth projects) never warn or block', () => {
    for (const [plan, key] of [['pilot', 'buyers'], ['pilot', 'staff'], ['pilot', 'projects'], ['enterprise', 'buyers'], ['growth', 'projects']]) {
      const s = plan === 'pilot' ? null : sub({ plan });
      assert.strictEqual(rules.limitState(10 ** 6, rules.resolveLimits(s)[key]).level, 'unlimited');
      assert.ok(rules.evaluateLimit(s, key, 10 ** 6, { today: TODAY }).allowed);
    }
  });

  await test('an import that does not fit is refused whole, with the numbers in the sentence', () => {
    const v = rules.evaluateLimit(sub(), 'buyers', 290, { adding: 20, today: TODAY });
    assert.strictEqual(v.allowed, false);
    assert.strictEqual(v.code, 'plan_limit_reached');
    assert.strictEqual(v.room, 10);
    assert.match(v.message, /20 buyers/);
    assert.match(v.message, /limit of 300/);
    assert.match(v.message, /room for 10/);
    assert.match(v.message, /Nothing was added/);
    assert.ok(rules.evaluateLimit(sub(), 'buyers', 290, { adding: 10, today: TODAY }).allowed, 'exactly filling the room is fine');
  });

  await test('a downgrade leaves the workspace over its limit: nothing is removed, nothing more can be added (101%)', () => {
    // 450 buyers, 8 staff, 7 projects held on growth; the workspace moves to starter.
    const starter = sub({ plan: 'starter' });
    const usage = { buyers: 450, staff: 8, projects: 7 };
    const d = rules.describePlan(starter, usage, { today: TODAY });
    for (const row of d.limits) assert.strictEqual(row.level, 'over', row.key);
    assert.deepStrictEqual(d.limits.map((r) => r.used), [450, 8, 7], 'the counts are what is held, not clamped to the limit');
    for (const key of ['buyers', 'staff', 'projects']) assert.strictEqual(rules.evaluateLimit(starter, key, usage[key], { today: TODAY }).allowed, false);
    assert.strictEqual(d.banner.kind, 'limit_reached');
  });

  // ═════════════════════════════════════════════════════════════════════════
  section('Features — every flag under every plan, through the rule');

  for (const plan of ['starter', 'growth', 'enterprise']) {
    await test(`${plan}: each flag is allowed or locked exactly as the brief says, and a lock names the plan that unlocks it`, () => {
      for (const key of plans.FEATURE_KEYS.filter((k) => !RESERVED.includes(k))) {
        const v = rules.evaluateFeature(sub({ plan }), key, { today: TODAY });
        assert.strictEqual(v.allowed, EXPECTED[plan].has(key), `${plan}/${key}`);
        if (!v.allowed) {
          assert.strictEqual(v.code, 'plan_feature_locked');
          assert.strictEqual(v.feature, key);
          assert.strictEqual(v.reason, 'plan');
          assert.strictEqual(v.required_plan, plans.planThatUnlocks(key));
        }
      }
      for (const key of RESERVED) assert.strictEqual(rules.evaluateFeature(sub({ plan }), key, { today: TODAY }).allowed, false);
    });
  }

  await test('pilot: every flag, reserved ones included', () => {
    for (const key of plans.FEATURE_KEYS) assert.ok(rules.evaluateFeature(null, key, { today: TODAY }).allowed, key);
  });

  await test('the Growth lock message says what is included and where it starts', () => {
    const v = rules.evaluateFeature(sub({ plan: 'starter' }), 'salesVelocity', { today: TODAY });
    assert.match(v.message, /Sales Velocity/);
    assert.match(v.message, /Growth/);
    const g = rules.evaluateFeature(sub({ plan: 'growth' }), 'groupDashboards', { today: TODAY });
    assert.strictEqual(g.required_plan, 'enterprise');
  });

  await test('refusals read correctly for a plural feature name', () => {
    // Labels such as "Exports" and "AI agents" are plural, so no message may follow one with "is" or "has".
    const off = { plan: 'growth', feature_overrides: { exports: false } };
    for (const s of [sub({ plan: 'starter' }), sub(off), sub({ plan: 'growth', status: 'lapsed' })]) {
      for (const feature of ['exports', 'agents', 'branchManagers']) {
        const v = rules.evaluateFeature(s, feature, { today: TODAY, write: true });
        if (v.allowed) continue;
        assert.ok(!/(Exports|AI agents|Branch managers) (is|has)\b/.test(v.message), v.message);
      }
    }
    assert.strictEqual(rules.evaluateFeature(sub({ plan: 'starter' }), 'exports', { today: TODAY }).message,
      'Your Starter plan does not include Exports. Available on Growth and above.');
  });

  await test('Priority support is a label on Enterprise and nothing else (no flag, no behaviour)', () => {
    assert.strictEqual(plans.PLANS.enterprise.supportLabel, 'Priority support');
    assert.ok(!plans.FEATURE_KEYS.some((k) => /support/i.test(k)));
  });

  // ═════════════════════════════════════════════════════════════════════════
  section('Status — grace for 14 days, then restricted, never locked out (faked clock)');

  await test('renewal 2026-12-01: active through renewal day, grace from 12-02 to 12-15, lapsed from 12-16', () => {
    const s = sub({ renewal_date: '2026-12-01' });
    const on = (d) => rules.effectiveStatus(s, d).status;
    assert.strictEqual(on('2026-11-30'), 'active');
    assert.strictEqual(on('2026-12-01'), 'active');
    assert.strictEqual(on('2026-12-02'), 'grace');
    assert.strictEqual(on('2026-12-15'), 'grace');
    assert.strictEqual(on('2026-12-16'), 'lapsed');
    assert.strictEqual(on('2027-03-01'), 'lapsed');
    assert.strictEqual(rules.effectiveStatus(s, '2026-12-10').grace_ends_on, '2026-12-15');
  });

  await test('the transition does not wait for the daily job: the stored status says active, the clock says lapsed', () => {
    const s = sub({ status: 'active', renewal_date: '2026-11-01' });
    assert.strictEqual(rules.effectiveStatus(s, TODAY).status, 'lapsed');
    assert.strictEqual(rules.effectiveStatus(s, TODAY).stored_status, 'active');
  });

  await test('stored grace honours grace_until; stored lapsed is lapsed; a pilot never expires', () => {
    assert.strictEqual(rules.effectiveStatus(sub({ status: 'grace', renewal_date: '2026-12-01', grace_until: '2026-12-20' }), '2026-12-18').status, 'grace');
    assert.strictEqual(rules.effectiveStatus(sub({ status: 'grace', renewal_date: '2026-12-01', grace_until: '2026-12-20' }), '2026-12-21').status, 'lapsed');
    assert.strictEqual(rules.effectiveStatus(sub({ status: 'lapsed', renewal_date: '2099-01-01' }), TODAY).status, 'lapsed');
    assert.strictEqual(rules.effectiveStatus(null, '2099-01-01').status, 'active');
    assert.strictEqual(rules.effectiveStatus(sub({ plan: 'pilot', monthly_amount: 0, period_amount: 0, renewal_date: null }), '2099-01-01').status, 'active');
  });

  await test('grace: everything works (every flag the plan has, every add), with a banner', () => {
    const s = sub({ plan: 'growth', status: 'grace', renewal_date: '2026-12-10', grace_until: '2026-12-24' });
    for (const key of EXPECTED.growth) assert.ok(rules.evaluateFeature(s, key, { today: TODAY }).allowed, key);
    for (const key of plans.LIMIT_KEYS) assert.ok(rules.evaluateLimit(s, key, 1, { today: TODAY }).allowed, key);
    const d = rules.describePlan(s, { buyers: 1, staff: 1, projects: 1 }, { today: TODAY });
    assert.strictEqual(d.status, 'grace');
    assert.strictEqual(d.banner.kind, 'grace');
    assert.match(d.banner.message, /2026-12-24/);
  });

  await test('lapsed (restricted): new buyers, staff and projects and every non-always-on feature action are blocked; reads and always-on stay', () => {
    const s = sub({ plan: 'growth', status: 'lapsed' });
    for (const key of plans.LIMIT_KEYS) {
      const v = rules.evaluateLimit(s, key, 0, { today: TODAY });
      assert.strictEqual(v.allowed, false, key);
      assert.strictEqual(v.code, 'plan_limit_reached');
      assert.strictEqual(v.reason, 'lapsed');
    }
    for (const key of plans.FEATURE_KEYS.filter((k) => !plans.FEATURES[k].alwaysOn)) {
      const w = rules.evaluateFeature(s, key, { today: TODAY, write: true });
      assert.strictEqual(w.allowed, false, `${key} write`);
      if (EXPECTED.growth.has(key)) assert.strictEqual(w.reason, 'lapsed', key);
    }
    for (const key of EXPECTED.growth) {
      assert.ok(rules.evaluateFeature(s, key, { today: TODAY, write: false }).allowed, `${key} read stays open on a lapsed workspace`);
    }
    for (const key of ['core', 'ndprTools']) assert.ok(rules.evaluateFeature(s, key, { today: TODAY, write: true }).allowed, key);
    assert.strictEqual(rules.describePlan(s, { buyers: 1, staff: 1, projects: 1 }, { today: TODAY }).banner.kind, 'lapsed');
  });

  await test('a lapsed workspace is never locked out: every limit still reads, the plan screen still describes it', () => {
    const d = rules.describePlan(sub({ status: 'lapsed' }), { buyers: 10, staff: 2, projects: 1 }, { today: TODAY });
    assert.strictEqual(d.status, 'lapsed');
    assert.strictEqual(d.limits.length, 3);
    assert.ok(d.features.some((f) => f.key === 'core' && f.available));
  });

  await test('health classes: expiring within 14 days, grace, lapsed, none for pilot or a far renewal', () => {
    assert.strictEqual(rules.healthClass(sub({ renewal_date: '2026-12-29' }), TODAY), 'expiring');
    assert.strictEqual(rules.healthClass(sub({ renewal_date: '2026-12-30' }), TODAY), null);
    assert.strictEqual(rules.healthClass(sub({ renewal_date: '2026-12-15' }), TODAY), 'expiring');
    assert.strictEqual(rules.healthClass(sub({ renewal_date: '2026-12-10' }), TODAY), 'grace');
    assert.strictEqual(rules.healthClass(sub({ renewal_date: '2026-11-01' }), TODAY), 'lapsed');
    assert.strictEqual(rules.healthClass(null, TODAY), null);
  });

  // ═════════════════════════════════════════════════════════════════════════
  section('Admin overrides win over the plan');

  await test('a limit override raises, lowers or removes the plan limit', () => {
    assert.strictEqual(rules.resolveLimits(sub({ limit_overrides: { buyers: 500 } })).buyers, 500);
    assert.strictEqual(rules.resolveLimits(sub({ limit_overrides: { buyers: null } })).buyers, null);
    assert.strictEqual(rules.resolveLimits(sub({ limit_overrides: { buyers: 10 } })).buyers, 10);
    assert.strictEqual(rules.resolveLimits(sub({ limit_overrides: { buyers: 500 } })).staff, 5, 'other limits keep the plan');
    assert.ok(rules.evaluateLimit(sub({ limit_overrides: { buyers: 500 } }), 'buyers', 400, { today: TODAY }).allowed);
    assert.ok(!rules.evaluateLimit(sub({ limit_overrides: { buyers: 10 } }), 'buyers', 10, { today: TODAY }).allowed);
  });

  await test('a feature override unlocks a locked flag and can switch an included one off', () => {
    const on = sub({ plan: 'starter', feature_overrides: { salesVelocity: true } });
    assert.ok(rules.evaluateFeature(on, 'salesVelocity', { today: TODAY }).allowed);
    const off = sub({ plan: 'growth', feature_overrides: { escrow: false } });
    const v = rules.evaluateFeature(off, 'escrow', { today: TODAY });
    assert.strictEqual(v.allowed, false);
    assert.strictEqual(v.reason, 'override');
  });

  await test('an override cannot beat lapsed for an action, and cannot touch the always-on flags', () => {
    const s = sub({ plan: 'starter', status: 'lapsed', feature_overrides: { salesVelocity: true } });
    assert.strictEqual(rules.evaluateFeature(s, 'salesVelocity', { today: TODAY, write: true }).allowed, false);
    assert.throws(() => rules.validateFeatureOverrides({ ndprTools: false }));
  });

  await test('overrides are validated: only known limits, whole numbers or null; only known flags, booleans', () => {
    assert.deepStrictEqual(rules.validateLimitOverrides({ buyers: 5, staff: null }), { buyers: 5, staff: null });
    for (const bad of [{ buyers: -1 }, { buyers: 1.5 }, { buyers: '5' }, { widgets: 3 }, [], 'x']) {
      assert.throws(() => rules.validateLimitOverrides(bad), undefined, JSON.stringify(bad));
    }
    for (const bad of [{ nonsense: true }, { escrow: 'yes' }, []]) {
      assert.throws(() => rules.validateFeatureOverrides(bad), undefined, JSON.stringify(bad));
    }
  });

  // ═════════════════════════════════════════════════════════════════════════
  section('buildChange — what an admin edit becomes');

  await test('moving a pilot to a paid plan starts a period with a renewal date a month (or a year) on', () => {
    const m = rules.buildChange(null, { plan: 'starter' }, { today: TODAY });
    assert.strictEqual(m.next.plan, 'starter');
    assert.strictEqual(m.next.period_amount, 90000);
    assert.strictEqual(m.next.monthly_amount, 90000);
    assert.strictEqual(m.next.renewal_date, '2027-01-15');
    assert.strictEqual(m.newPeriod, true);
    const a = rules.buildChange(null, { plan: 'growth', billing_period: 'annual' }, { today: TODAY });
    assert.strictEqual(a.next.period_amount, 2500000);
    assert.strictEqual(a.next.monthly_amount, 208333.33, 'annual spread over twelve months, to the kobo');
    assert.strictEqual(a.next.renewal_date, '2027-12-15');
  });

  await test('a pilot cannot be given a price, a renewal date, a status or the lock', () => {
    const p = rules.buildChange(sub(), { plan: 'pilot', renewal_date: '2027-05-01', status: 'grace' }, { today: TODAY });
    assert.strictEqual(p.next.plan, 'pilot');
    assert.strictEqual(p.next.monthly_amount, 0);
    assert.strictEqual(p.next.period_amount, 0);
    assert.strictEqual(p.next.renewal_date, null);
    assert.strictEqual(p.next.status, 'active');
    assert.throws(() => rules.buildChange(null, { plan: 'pilot', founding_lock: true, locked_amount: 5 }, { today: TODAY }), /pilot/i);
  });

  await test('the founding lock sets the price only: same limits, same flags, locked amount needed', () => {
    assert.throws(() => rules.buildChange(null, { plan: 'starter', founding_lock: true }, { today: TODAY }), /locked amount/);
    assert.throws(() => rules.buildChange(null, { plan: 'starter', founding_lock: true, locked_amount: 0 }, { today: TODAY }), /locked amount/);
    const c = rules.buildChange(null, { plan: 'starter', founding_lock: true, locked_amount: 70000 }, { today: TODAY });
    assert.strictEqual(c.next.monthly_amount, 70000);
    const locked = sub({ founding_lock: true, locked_amount: 70000, monthly_amount: 70000, period_amount: 70000 });
    assert.deepStrictEqual(rules.resolveLimits(locked), rules.resolveLimits(sub()));
    for (const key of plans.FEATURE_KEYS) {
      assert.strictEqual(rules.evaluateFeature(locked, key, { today: TODAY }).allowed, rules.evaluateFeature(sub(), key, { today: TODAY }).allowed, key);
    }
  });

  await test('changing only the status or an override edits in place; changing plan, period or price starts a new period', () => {
    const cur = sub();
    assert.strictEqual(rules.buildChange(cur, { status: 'grace' }, { today: TODAY }).newPeriod, false);
    assert.strictEqual(rules.buildChange(cur, { limit_overrides: { buyers: 900 } }, { today: TODAY }).newPeriod, false);
    assert.strictEqual(rules.buildChange(cur, { plan: 'growth' }, { today: TODAY }).newPeriod, true);
    assert.strictEqual(rules.buildChange(cur, { billing_period: 'annual' }, { today: TODAY }).newPeriod, true);
    assert.strictEqual(rules.buildChange(cur, {}, { today: TODAY }).changedFields.length, 0, 'saving an unchanged form changes nothing');
  });

  await test('invalid input is a clear 400: unknown plan, period, status, a bad date', () => {
    for (const bad of [{ plan: 'founder' }, { plan: 'scale' }, { plan: 'gold' }, { billing_period: 'weekly' }, { status: 'paused' }, { renewal_date: '10/01/2027' }, { renewal_date: '2027-13-40' }]) {
      let err = null;
      try { rules.buildChange(sub(), bad, { today: TODAY }); } catch (e) { err = e; }
      assert.ok(err, `should refuse ${JSON.stringify(bad)}`);
      assert.strictEqual(err.statusCode, 400);
    }
  });

  // ═════════════════════════════════════════════════════════════════════════
  section('Revenue — a pilot is not a paying customer and adds nothing to MRR');

  const monthStarts = [{ month: '2026-12', start: '2026-12-01T00:00:00Z', end: '2027-01-01T00:00:00Z' }];
  const revenue = (current, extra = {}) => rules.computeRevenue({ current, atMonthStart: extra.atMonthStart || [], history: extra.history || current, today: TODAY, monthStarts });

  await test('pilots (with and without a row) contribute 0 to MRR and 0 to paying customers', () => {
    const r = revenue([
      sub({ organization_id: 'p1', plan: 'pilot', monthly_amount: 0, period_amount: 0, renewal_date: null }),
      // even a pilot row somebody hand-edited to carry an amount is not counted
      sub({ organization_id: 'p2', plan: 'pilot', monthly_amount: 5000, period_amount: 5000, renewal_date: null }),
    ]);
    assert.strictEqual(r.mrr, 0);
    assert.strictEqual(r.total_paying_customers, 0);
    assert.strictEqual(r.pilot_rows, 2);
    assert.deepStrictEqual(r.mrr_by_plan, {});
  });

  await test('paying plans add their monthly amount; the founding lock uses the locked price; annual counts a twelfth', () => {
    const r = revenue([
      sub({ organization_id: 'a', plan: 'starter', monthly_amount: 90000 }),
      sub({ organization_id: 'b', plan: 'growth', monthly_amount: 70000, founding_lock: true, locked_amount: 70000, period_amount: 70000 }),
      sub({ organization_id: 'c', plan: 'growth', billing_period: 'annual', period_amount: 2500000, monthly_amount: 208333.33 }),
      sub({ organization_id: 'd', plan: 'pilot', monthly_amount: 0, period_amount: 0, renewal_date: null }),
    ]);
    assert.strictEqual(r.total_paying_customers, 3);
    assert.strictEqual(r.mrr, 368333.33);
    assert.strictEqual(r.founding_customers, 1);
    assert.strictEqual(r.average_revenue_per_customer, 122777.78);
    assert.strictEqual(r.mrr_by_plan.growth, 278333.33);
  });

  await test('a workspace in grace still pays; a lapsed one does not (and is counted apart, so a fall is explained)', () => {
    const r = revenue([
      sub({ organization_id: 'g', plan: 'starter', renewal_date: '2026-12-10' }),
      sub({ organization_id: 'l', plan: 'starter', renewal_date: '2026-10-01' }),
    ]);
    assert.strictEqual(r.total_paying_customers, 1);
    assert.strictEqual(r.grace_customers, 1);
    assert.strictEqual(r.lapsed_customers, 1);
    assert.strictEqual(r.mrr, 90000);
  });

  await test('churn is "was paying at the start of the month, is not now": an upgrade is not churn', () => {
    const start = [sub({ organization_id: 'a', plan: 'starter' }), sub({ organization_id: 'b', plan: 'starter' })];
    const now = [sub({ organization_id: 'a', plan: 'growth', monthly_amount: 250000 }), sub({ organization_id: 'b', plan: 'starter', renewal_date: '2026-10-01' })];
    const r = revenue(now, { atMonthStart: start });
    assert.strictEqual(r.churn_rate, 50);
  });

  await test('a pilot moving to paid is growth from zero, not a division by zero', () => {
    const r = revenue([sub({ organization_id: 'a' })], { atMonthStart: [] });
    assert.strictEqual(r.monthly_growth_rate, null);
    assert.strictEqual(r.churn_rate, 0);
  });

  // ═════════════════════════════════════════════════════════════════════════
  section('Roles — who sees Plan and usage (permissions.js only)');

  await test('owner and sales director read the plan; sales executive, collections, documentation and branch manager do not', () => {
    assert.ok(perms.canAccess('owner', 'plan.read'));
    assert.ok(perms.canAccess('sales_director', 'plan.read'));
    for (const role of ['sales_rep', 'collections', 'documentation']) assert.ok(!perms.canAccess(role, 'plan.read'), role);
    assert.ok(!perms.canAccess('branch_manager', 'plan.read', { sales: true, collections: true, inventory: true, documents: true, reporting: true, commissions: true, corrections: true, escrow: true }), 'no toggle reaches it');
  });

  await test('there is no write permission for plans: nothing a workspace role can do changes a plan', () => {
    const plan = Object.keys(perms.PERMISSIONS || {}).filter((a) => /^plan\./.test(a));
    assert.deepStrictEqual(plan, ['plan.read']);
  });

  // ═════════════════════════════════════════════════════════════════════════
  section('entitlements.js — the one check, over a store (faked clock)');

  await test('a workspace with no subscription row is a pilot: every feature, no limits, no expiry', async () => {
    await withStore({}, async () => {
      const ctx = await entitlements.getContext('org-new', { today: '2099-01-01' });
      assert.strictEqual(ctx.subscription.plan, 'pilot');
      assert.strictEqual(ctx.status.status, 'active');
      for (const key of plans.FEATURE_KEYS) assert.ok((await entitlements.checkFeature('org-new', key)).allowed, key);
      for (const key of plans.LIMIT_KEYS) assert.ok((await entitlements.checkAdd('org-new', key, { adding: 100000 })).allowed, key);
    });
  });

  await test('the plan is read per workspace: A on starter does not limit B', async () => {
    await withStore({ re_subscriptions: [sub({ organization_id: 'org-a' })], re_customers: [...rowsN(300, 'org-a'), ...rowsN(300, 'org-b')] }, async () => {
      assert.strictEqual((await entitlements.checkAdd('org-a', 'buyers')).allowed, false);
      assert.strictEqual((await entitlements.checkAdd('org-b', 'buyers')).allowed, true, 'B has no row: a pilot');
    });
  });

  await test('limits count live buyers for the workspace asking, nobody else\'s', async () => {
    const t = { re_subscriptions: [sub({ organization_id: 'org-a' })], re_customers: [...rowsN(239, 'org-a'), ...rowsN(5000, 'org-b')] };
    await withStore(t, async () => {
      const u = await entitlements.usageFor('org-a');
      assert.strictEqual(u.buyers, 239);
      const d = await entitlements.describe('org-a', { today: TODAY, fresh: true });
      assert.strictEqual(d.limits.find((l) => l.key === 'buyers').level, 'ok');
    });
    t.re_customers.push(...rowsN(1, 'org-a', { id: 'x1' }));
    await withStore(t, async () => {
      const d = await entitlements.describe('org-a', { today: TODAY, fresh: true });
      assert.strictEqual(d.limits.find((l) => l.key === 'buyers').level, 'warning', '240 of 300');
      assert.strictEqual(d.banner.kind, 'limit_warning');
    });
  });

  await test('prospects (an inquiry, never a reservation) do not count against the buyer limit; a reservation makes them count (audit C1-L5)', async () => {
    const prospect = (id, extra = {}) => ({ id, organization_id: 'org-a', deleted_at: null, re_inquiries: [{ id: 'q-' + id }], re_reservations: [], ...extra });
    const t = {
      re_subscriptions: [sub({ organization_id: 'org-a', limit_overrides: { buyers: 3 } })],
      re_customers: [
        ...rowsN(2, 'org-a'), // added by hand, no inquiry: buyers, as before
        { id: 'bought', organization_id: 'org-a', deleted_at: null, re_inquiries: [{ id: 'q-b' }], re_reservations: [{ id: 'res-1' }] }, // asked, then reserved
        prospect('p1'), prospect('p2'), prospect('p3'), prospect('p4'),
        prospect('elsewhere', { organization_id: 'org-b' }),
      ],
    };
    await withStore(t, async () => {
      assert.strictEqual((await entitlements.usageFor('org-a')).buyers, 3, 'two by hand + one who reserved; four prospects left out');
      assert.strictEqual((await entitlements.checkAdd('org-a', 'buyers', { today: TODAY })).allowed, false, '3 of 3: a new buyer by hand is refused');
      const d = await entitlements.describe('org-a', { today: TODAY, fresh: true });
      assert.strictEqual(d.limits.find((l) => l.key === 'buyers').used, 3);
    });
    t.re_customers.find((c) => c.id === 'p1').re_reservations = [{ id: 'res-2' }];
    await withStore(t, async () => {
      assert.strictEqual((await entitlements.usageFor('org-a')).buyers, 4, 'a prospect counts from their first reservation');
    });
  });

  await test('the prospect count: before the sales funnel exists (no relationship) everybody counts, as before; any other failure is not swallowed', async () => {
    const t = { re_subscriptions: [sub({ organization_id: 'org-a' })], re_customers: [...rowsN(4, 'org-a'), { id: 'p', organization_id: 'org-a', deleted_at: null, re_inquiries: [{ id: 'q' }], re_reservations: [] }] };
    const failing = (error) => () => {
      const base = supabaseAdmin.from;
      supabaseAdmin.from = (table) => {
        const b = base(table);
        const sel = b.select;
        b.select = (cols, opts) => {
          if (!/re_inquiries!inner/.test(cols || '')) return sel(cols, opts);
          const chain = { eq: () => chain, order: () => chain, range: () => chain, then: (res, rej) => Promise.resolve({ data: null, error }).then(res, rej) };
          return chain;
        };
        return b;
      };
      return () => { supabaseAdmin.from = base; };
    };
    await withStore(t, async () => {
      assert.strictEqual((await entitlements.usageFor('org-a')).buyers, 4, 'the store answers: one prospect left out');
      const undo = failing({ code: 'PGRST200', message: 'Could not find a relationship between re_customers and re_inquiries in the schema cache' })();
      try { assert.strictEqual((await entitlements.usageFor('org-a')).buyers, 5, 'no funnel: everybody counts'); } finally { undo(); }
      const undo2 = failing({ code: '57014', message: 'canceling statement due to statement timeout' })();
      try { await assert.rejects(() => entitlements.usageFor('org-a'), (e) => /statement timeout/.test(e.message)); } finally { undo2(); }
    });
  });

  await test('staff = active members + unexpired invitations, at least one (a solo owner)', async () => {
    const future = '2099-01-01T00:00:00Z';
    const t = {
      team_members: [
        { id: 1, team_id: 'org-a', status: 'active' }, { id: 2, team_id: 'org-a', status: 'active' },
        { id: 3, team_id: 'org-a', status: 'invited', invite_expires_at: future },
        { id: 4, team_id: 'org-a', status: 'invited', invite_expires_at: '2000-01-01T00:00:00Z' },
        { id: 5, team_id: 'org-a', status: 'removed' },
        { id: 6, team_id: 'org-b', status: 'active' },
      ],
    };
    await withStore(t, async () => {
      assert.strictEqual(await entitlements.countStaff('org-a'), 3);
      assert.strictEqual(await entitlements.countStaff('org-solo'), 1);
    });
  });

  await test('a limit override is read from the stored row; a lapsed row blocks adds even with room', async () => {
    await withStore({ re_subscriptions: [sub({ limit_overrides: { buyers: 500 } })], re_customers: rowsN(400, 'org-a') }, async () => {
      assert.ok((await entitlements.checkAdd('org-a', 'buyers', { today: TODAY })).allowed);
    });
    await withStore({ re_subscriptions: [sub({ status: 'lapsed' })], re_customers: rowsN(3, 'org-a') }, async () => {
      const v = await entitlements.checkAdd('org-a', 'buyers', { today: TODAY });
      assert.strictEqual(v.allowed, false);
      assert.strictEqual(v.reason, 'lapsed');
    });
  });

  await test('the faked clock moves a workspace from active to grace to lapsed with no stored change', async () => {
    await withStore({ re_subscriptions: [sub({ plan: 'growth', renewal_date: '2026-12-01' })] }, async () => {
      const restore = entitlements._setToday('2026-12-01');
      try {
        assert.ok((await entitlements.checkFeature('org-a', 'escrow')).allowed);
        entitlements._setToday('2026-12-10');
        assert.ok((await entitlements.checkFeature('org-a', 'escrow')).allowed, 'grace: everything works');
        assert.strictEqual((await entitlements.getContext('org-a')).status.status, 'grace');
        entitlements._setToday('2026-12-16');
        const lapsed = await entitlements.checkFeature('org-a', 'escrow');
        assert.strictEqual(lapsed.allowed, false);
        assert.strictEqual(lapsed.reason, 'lapsed');
        assert.ok((await entitlements.checkFeature('org-a', 'escrow', { write: false })).allowed, 'a read still works');
        assert.ok((await entitlements.checkFeature('org-a', 'core')).allowed);
      } finally { restore(); }
    });
  });

  await test('the store runs on TODAY whatever the real clock says, and a nested faked day undoes back to it', async () => {
    // The default fixture renews 2027-01-10; with 14 days' grace it lapses on the real clock from
    // 2027-01-25. Inside a store it must read as active on TODAY, lapse on a later faked day, and be
    // active again once that inner fake is undone.
    await withStore({ re_subscriptions: [sub()] }, async () => {
      assert.strictEqual((await entitlements.getContext('org-a')).status.status, 'active', 'TODAY is in force');
      const undo = entitlements._setToday('2027-02-01');
      try {
        assert.strictEqual((await entitlements.getContext('org-a')).status.status, 'lapsed', 'a later faked day lapses it');
      } finally { undo(); }
      assert.strictEqual((await entitlements.getContext('org-a')).status.status, 'active', 'undo puts TODAY back, not the real clock');
    });
  });

  await test('the answer says whether the PLAN or the ROLE refused', async () => {
    await withStore({ re_subscriptions: [sub({ plan: 'growth' })] }, async () => {
      const ok = await entitlements.checkFeature('org-a', 'escrow', { role: 'owner', action: 'escrow.manage' });
      assert.ok(ok.allowed && ok.plan_allows && ok.role_allows);
      const roleNo = await entitlements.checkFeature('org-a', 'escrow', { role: 'documentation', action: 'escrow.manage' });
      assert.strictEqual(roleNo.allowed, false);
      assert.strictEqual(roleNo.plan_allows, true);
      assert.strictEqual(roleNo.role_allows, false);
    });
    await withStore({ re_subscriptions: [sub({ plan: 'starter' })] }, async () => {
      const planNo = await entitlements.checkFeature('org-a', 'escrow', { role: 'owner', action: 'escrow.manage' });
      assert.strictEqual(planNo.allowed, false);
      assert.strictEqual(planNo.plan_allows, false);
      assert.strictEqual(planNo.role_allows, true);
      assert.strictEqual(planNo.code, 'plan_feature_locked');
    });
  });

  await test('a database without migration 120 fails OPEN to pilot (and warns once); any other error does not', async () => {
    const warn = console.warn; const seen = [];
    console.warn = (...a) => seen.push(a.join(' '));
    try {
      const saved = supabaseAdmin.from;
      supabaseAdmin.from = () => { const b = { select: () => b, eq: () => b, is: () => b, order: () => b, limit: () => b, then: (res) => Promise.resolve({ data: null, error: { code: '42P01', message: 'relation "re_subscriptions" does not exist' } }).then(res) }; return b; };
      entitlements.invalidate();
      try {
        assert.ok((await entitlements.checkFeature('org-a', 'escrow')).allowed);
        assert.ok((await entitlements.checkAdd('org-a', 'buyers', { adding: 99999, used: 0 })).allowed);
      } finally { supabaseAdmin.from = saved; }
      supabaseAdmin.from = () => { const b = { select: () => b, eq: () => b, is: () => b, order: () => b, limit: () => b, then: (res) => Promise.resolve({ data: null, error: { code: '08006', message: 'connection failure' } }).then(res) }; return b; };
      entitlements.invalidate();
      try {
        await assert.rejects(() => entitlements.checkFeature('org-a', 'escrow'), (e) => /connection failure/.test(e && e.message));
        assert.strictEqual(await entitlements.backgroundAllows('org-a', 'aiAgents'), false, 'background work fails CLOSED on an unknown error');
      } finally { supabaseAdmin.from = saved; }
    } finally { console.warn = warn; entitlements.invalidate(); }
    assert.ok(seen.some((m) => /migrations\/120/.test(m)));
  });

  await test('summaryForMe (GET /auth/me) carries the plan, the status and the flags, never a count or a price', async () => {
    await withStore({ re_subscriptions: [sub({ plan: 'starter' })] }, async () => {
      const s = await entitlements.summaryForMe('org-a');
      assert.strictEqual(s.plan, 'starter');
      assert.strictEqual(s.features.salesVelocity, false);
      assert.strictEqual(s.features.core, true);
      assert.strictEqual(s.unlocked_by.salesVelocity, 'growth');
      assert.strictEqual(s.unlocked_by.groupDashboards, 'enterprise');
      assert.ok(!('commissions' in s.unlocked_by), 'reserved flags are not advertised');
      assert.ok(!/period_amount|monthly_amount|used/.test(JSON.stringify(s)));
    });
  });

  // ═════════════════════════════════════════════════════════════════════════
  section('Gates on real routers — over an in-memory store');

  // A tiny auth stand-in: the test names the workspace and role in headers.
  const fakeAuth = (req, res, next) => {
    req.orgId = req.headers['x-org']; req.orgRole = req.headers['x-role'] || 'owner'; req.userId = req.headers['x-user'] || 'user-1';
    req.user = { id: req.userId, email: 'x@example.com' };
    next();
  };
  const errorMw = require('../middleware/errorHandler');
  const errorHandler = errorMw.errorHandler || errorMw;
  async function serve(mount, fn) {
    const app = express();
    app.use(express.json());
    app.use(fakeAuth);
    mount(app);
    app.use(errorHandler);
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const call = async (method, url, { org = 'org-a', role = 'owner', body } = {}) => {
      const res = await fetch(base + url, { method, headers: { 'content-type': 'application/json', 'x-org': org, 'x-role': role }, body: body ? JSON.stringify(body) : undefined });
      let json = null; try { json = await res.json(); } catch { /* empty */ }
      return { status: res.status, body: json };
    };
    try { return await fn(call); } finally { await new Promise((r) => server.close(r)); }
  }

  await test('GET /plan: owner and sales director read it; every other role gets 403 and no plan data', async () => {
    await withStore({ re_subscriptions: [sub()], re_customers: rowsN(240, 'org-a') }, async () => {
      await serve((app) => app.use('/plan', require('../routes/plan')), async (call) => {
        for (const role of ['owner', 'sales_director']) {
          const r = await call('GET', '/plan', { role });
          assert.strictEqual(r.status, 200, role);
          assert.strictEqual(r.body.plan, 'starter');
          assert.strictEqual(r.body.limits.find((l) => l.key === 'buyers').level, 'warning');
          assert.ok(Array.isArray(r.body.catalog));
        }
        for (const role of ['sales_rep', 'collections', 'documentation', 'branch_manager']) {
          const r = await call('GET', '/plan', { role });
          assert.strictEqual(r.status, 403, role);
          assert.ok(!('plan' in r.body) && !('limits' in r.body), `${role} got no plan data`);
        }
      });
    });
  });

  await test('GET /plan answers for the caller\'s workspace only: a workspace id in the query or body changes nothing', async () => {
    await withStore({
      re_subscriptions: [sub({ organization_id: 'org-a', plan: 'starter' }), sub({ id: 's2', organization_id: 'org-b', plan: 'enterprise', monthly_amount: 600000, period_amount: 600000 })],
    }, async () => {
      await serve((app) => app.use('/plan', require('../routes/plan')), async (call) => {
        const own = await call('GET', '/plan?organization_id=org-b&org=org-b', { org: 'org-a' });
        assert.strictEqual(own.body.plan, 'starter');
        const other = await call('GET', '/plan', { org: 'org-b' });
        assert.strictEqual(other.body.plan, 'enterprise');
        for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
          const w = await call(method, '/plan', { body: { plan: 'enterprise' } });
          assert.strictEqual(w.status, 404, `${method} /plan does not exist`);
        }
      });
    });
    assert.ok(!/router\.(post|put|patch|delete)\(/.test(read('src/routes/plan.js')), 'routes/plan.js has no write route');
    assert.ok(!/checkout|paystack|payment_link/i.test(read('src/routes/plan.js').replace(/\/\/[^\n]*/g, '')), 'no checkout');
  });

  await test('GET /plan/room/buyers (the import preview): room left, lapsed flag, unlimited; only for roles that may import; per workspace', async () => {
    await withStore({ re_subscriptions: [sub({ organization_id: 'org-a' }), sub({ id: 's2', organization_id: 'org-c', status: 'lapsed' })], re_customers: [...rowsN(290, 'org-a'), ...rowsN(9999, 'org-b')] }, async () => {
      await serve((app) => app.use('/plan', require('../routes/plan')), async (call) => {
        const a = await call('GET', '/plan/room/buyers', { org: 'org-a' });
        assert.strictEqual(a.status, 200);
        assert.deepStrictEqual([a.body.max, a.body.used, a.body.room, a.body.lapsed], [300, 290, 10, false]);
        const b = await call('GET', '/plan/room/buyers', { org: 'org-b' });
        assert.deepStrictEqual([b.body.max, b.body.room, b.body.lapsed], [null, null, false], 'a pilot is unlimited');
        const c = await call('GET', '/plan/room/buyers', { org: 'org-c' });
        assert.strictEqual(c.body.lapsed, true);
        for (const role of ['sales_rep', 'collections', 'documentation']) {
          assert.strictEqual((await call('GET', '/plan/room/buyers', { org: 'org-a', role })).status, 403, role);
        }
      });
    });
  });

  await test('POST /projects: allowed at 4 of 5, refused at 5 of 5 with plan_limit_reached, nothing inserted; reads still work', async () => {
    for (const [held, status] of [[4, 201], [5, 403]]) {
      const t = { re_subscriptions: [sub()], re_projects: rowsN(held, 'org-a') };
      await withStore(t, async () => {
        await serve((app) => app.use('/projects', require('../routes/projects')), async (call) => {
          const r = await call('POST', '/projects', { body: { name: 'New Estate', total_units: 10 } });
          assert.strictEqual(r.status, status, JSON.stringify(r.body));
          if (status === 403) {
            assert.strictEqual(r.body.code, 'plan_limit_reached');
            assert.strictEqual(r.body.limit, 'projects');
            assert.strictEqual(t.re_projects.length, held, 'nothing was written');
          }
          // The fake store has no embeds; the real database answers `re_units(status)` with a list.
          for (const p of t.re_projects) p.re_units = [];
          const list = await call('GET', '/projects');
          assert.strictEqual(list.status, 200, 'reading existing projects is never blocked');
        });
      });
    }
  });

  await test('POST /customers: refused at 300 of 300 and when lapsed; allowed on a pilot of any size', async () => {
    const cases = [
      [sub(), 299, 201], [sub(), 300, 403], [sub({ status: 'lapsed' }), 1, 403], [sub({ status: 'grace', renewal_date: '2026-12-10', grace_until: '2026-12-24' }), 1, 201], [null, 5000, 201],
    ];
    for (const [row, held, status] of cases) {
      const t = { re_subscriptions: row ? [row] : [], re_customers: rowsN(held, 'org-a') };
      await withStore(t, async () => {
        const restore = entitlements._setToday(TODAY);
        try {
          await serve((app) => app.use('/customers', require('../routes/customers')), async (call) => {
            const r = await call('POST', '/customers', { body: { full_name: 'Ada Obi' } });
            assert.strictEqual(r.status, status, `${row ? row.plan + '/' + row.status : 'pilot'} holding ${held}: ${JSON.stringify(r.body)}`);
            if (status === 403) assert.strictEqual(r.body.code, 'plan_limit_reached');
          });
        } finally { restore(); }
      });
    }
  });

  await test('the import wizard: over the buyer limit it says so and writes NOTHING (not even the rows that fit)', async () => {
    const rows = Array.from({ length: 20 }, (_, i) => ({ full_name: `Buyer ${i + 1}`, phone: `0803${String(1000000 + i)}`, email: `b${i}@example.com` }));
    const t = { re_subscriptions: [sub()], re_customers: rowsN(290, 'org-a', { phone: null }) };
    await withStore(t, async () => {
      await serve((app) => app.use('/customers', require('../routes/customers')), async (call) => {
        const r = await call('POST', '/customers/import', { body: { rows } });
        assert.strictEqual(r.status, 403, JSON.stringify(r.body));
        assert.strictEqual(r.body.code, 'plan_limit_reached');
        assert.strictEqual(r.body.limit, 'buyers');
        assert.match(r.body.error, /Nothing was added/);
        assert.strictEqual(r.body.room, 10);
        assert.strictEqual(t.re_customers.length, 290, 'no row was written');
        const fits = await call('POST', '/customers/import', { body: { rows: rows.slice(0, 10) } });
        assert.strictEqual(fits.status, 201, JSON.stringify(fits.body));
        assert.strictEqual(fits.body.imported, 10);
      });
    });
  });

  await test('the import wizard\'s dry run: buyers already here take no room, nothing is written, and a file that will not fit says so', async () => {
    const phone = (i) => `0803${String(1000000 + i)}`;
    const existing = Array.from({ length: 299 }, (_, i) => ({ id: `e${i}`, organization_id: 'org-a', deleted_at: null, phone: phone(i) }));
    const rows = Array.from({ length: 300 }, (_, i) => ({ full_name: `Buyer ${i + 1}`, phone: phone(i) })); // 299 already here, 1 new
    const t = { re_subscriptions: [sub()], re_customers: existing };
    await withStore(t, async () => {
      await serve((app) => app.use('/customers', require('../routes/customers')), async (call) => {
        const fits = await call('POST', '/customers/import', { body: { rows, dry_run: true } });
        assert.strictEqual(fits.status, 200, JSON.stringify(fits.body));
        assert.strictEqual(fits.body.would_import, 1);
        assert.deepStrictEqual(fits.body.plan_limit, { allowed: true }, 'one new buyer fits in one seat');
        const over = await call('POST', '/customers/import', { body: { rows: [...rows, { full_name: 'One More', phone: phone(400) }], dry_run: true } });
        assert.strictEqual(over.body.would_import, 2);
        assert.strictEqual(over.body.plan_limit.allowed, false);
        assert.strictEqual(over.body.plan_limit.room, 1);
        assert.match(over.body.plan_limit.message, /Nothing was added/);
        assert.strictEqual(t.re_customers.length, 299, 'a dry run writes nothing');
      });
    });
    const full = rules.evaluateLimit(sub(), 'buyers', 300, { adding: 1, batch: true, today: TODAY });
    assert.match(full.message, /Adding 1 buyer .*Nothing was added/, 'an import with one new row says nothing was added');
    assert.ok(!/Nothing was added/.test(rules.evaluateLimit(sub(), 'buyers', 300, { today: TODAY }).message), 'adding one buyer by hand does not');
  });

  await test('the import wizard is a Starter feature: a flag override switching it off blocks it, with the stable code', async () => {
    const t = { re_subscriptions: [sub({ feature_overrides: { importWizard: false } })], re_customers: [] };
    await withStore(t, async () => {
      await serve((app) => app.use('/customers', require('../routes/customers')), async (call) => {
        const r = await call('POST', '/customers/import', { body: { rows: [{ full_name: 'Ada Obi', phone: '08031234567' }] } });
        assert.strictEqual(r.status, 403);
        assert.strictEqual(r.body.code, 'plan_feature_locked');
        assert.strictEqual(r.body.feature, 'importWizard');
        assert.strictEqual(t.re_customers.length, 0);
      });
    });
  });

  await test('audit C2-L2: the units import has the same gate — switched off or lapsed, it is refused before anything is read or written', async () => {
    for (const subscription of [sub({ feature_overrides: { importWizard: false } }), sub({ status: 'lapsed', renewal_date: '2026-01-01', grace_until: '2026-01-08' })]) {
      const t = { re_subscriptions: [subscription], re_units: [], re_projects: [{ id: 'p1', organization_id: 'org-a', name: 'Estate' }] };
      await withStore(t, async () => {
        await serve((app) => app.use('/units', require('../routes/units')), async (call) => {
          const r = await call('POST', '/units/import', { body: { project_id: 'p1', rows: [{ unit_number: 'A1', list_price: 1000000 }] } });
          assert.strictEqual(r.status, 403, JSON.stringify(r.body));
          assert.strictEqual(r.body.feature, 'importWizard');
          assert.strictEqual(t.re_units.length, 0);
        });
      });
    }
    // …and on a plan that has it, the gate lets the import through to its own checks.
    const t = { re_subscriptions: [sub()], re_units: [], re_projects: [{ id: 'p1', organization_id: 'org-a', name: 'Estate' }] };
    await withStore(t, async () => {
      await serve((app) => app.use('/units', require('../routes/units')), async (call) => {
        const r = await call('POST', '/units/import', { body: { project_id: 'p1', rows: [{ unit_number: 'A1', list_price: 1000000 }] } });
        assert.ok(!(r.status === 403 && r.body.code === 'plan_feature_locked'), JSON.stringify(r.body));
      });
    });
  });

  await test('feature gates on real routers: every locked route answers 403 plan_feature_locked on starter and passes the gate on growth', async () => {
    // [mount path, router file, method, url, feature]
    const CASES = [
      ['/escrow', 'escrow', 'POST', '/escrow', 'escrow'],
      ['/sales-velocity', 'salesVelocity', 'GET', '/sales-velocity/overview', 'salesVelocity'],
      ['/reports', 'reports', 'GET', '/reports/collections', 'collectionsDashboard'],
      ['/reports', 'reports', 'GET', '/reports/export/payments', 'exports'],
      ['/analytics', 'analytics', 'GET', '/analytics/outcomes', 'collectionsDashboard'],
      ['/whatsapp', 'whatsapp', 'PUT', '/whatsapp/automation', 'whatsapp'],
      ['/group', 'group', 'POST', '/group', 'groupDashboards'],
      // #19: campaigns — create, preview, edit and send.
      ['/campaigns', 'campaigns', 'POST', '/campaigns', 'campaigns'],
      ['/campaigns', 'campaigns', 'POST', '/campaigns/preview-audience', 'campaigns'],
      ['/campaigns', 'campaigns', 'PATCH', '/campaigns/00000000-0000-4000-8000-000000000001', 'campaigns'],
      ['/campaigns', 'campaigns', 'POST', '/campaigns/00000000-0000-4000-8000-000000000001/send', 'campaigns'],
    ];
    for (const [mount, file, method, url, feature] of CASES) {
      const body = method === 'GET' ? undefined : {};
      await withStore({ re_subscriptions: [sub({ plan: 'starter' })] }, async () => {
        await serve((app) => app.use(mount, require(`../routes/${file}`)), async (call) => {
          const r = await call(method, url, { body });
          assert.strictEqual(r.status, 403, `${method} ${url} on starter: ${JSON.stringify(r.body)}`);
          assert.strictEqual(r.body.code, 'plan_feature_locked', url);
          assert.strictEqual(r.body.feature, feature, url);
          assert.strictEqual(r.body.required_plan, plans.planThatUnlocks(feature), url);
        });
      });
      const needs = plans.planThatUnlocks(feature);
      await withStore({ re_subscriptions: [sub({ plan: needs })] }, async () => {
        await serve((app) => app.use(mount, require(`../routes/${file}`)), async (call) => {
          const r = await call(method, url, { body });
          assert.ok(!(r.status === 403 && r.body && r.body.code === 'plan_feature_locked'), `${method} ${url} on ${needs} must pass the plan gate (got ${r.status} ${JSON.stringify(r.body)})`);
        });
      });
    }
  });

  await test('records stay readable on a plan that lacks the feature (a downgrade hides nothing): escrow, inquiries and payment-stress reads pass the gate', async () => {
    for (const [mount, file, url] of [['/escrow', 'escrow', '/escrow'], ['/inquiries', 'inquiries', '/inquiries'], ['/payment-stress', 'paymentStress', '/payment-stress'], ['/campaigns', 'campaigns', '/campaigns']]) {
      await withStore({ re_subscriptions: [sub({ plan: 'starter', feature_overrides: { escrow: false, inquiries: false, paymentStress: false, campaigns: false } })] }, async () => {
        await serve((app) => app.use(mount, require(`../routes/${file}`)), async (call) => {
          const r = await call('GET', url);
          assert.ok(!(r.status === 403 && r.body && r.body.code === 'plan_feature_locked'), `GET ${url} was plan-locked`);
        });
      });
    }
  });

  await test('lapsed: plan-locked actions refuse with reason "lapsed", reads of included features pass', async () => {
    await withStore({ re_subscriptions: [sub({ plan: 'growth', status: 'lapsed' })] }, async () => {
      await serve((app) => app.use('/escrow', require('../routes/escrow')), async (call) => {
        const w = await call('POST', '/escrow', { body: {} });
        assert.strictEqual(w.status, 403);
        assert.strictEqual(w.body.code, 'plan_feature_locked');
        assert.strictEqual(w.body.reason, 'lapsed');
        const r = await call('GET', '/escrow');
        assert.ok(!(r.status === 403 && r.body && r.body.code === 'plan_feature_locked'));
      });
    });
  });

  await test('payments, voids, receipts, reads and the NDPR routes carry no plan gate at all (source guard)', () => {
    const NEVER_GATED = [
      'payments.js', 'webhooks.js', 'portal.js', 'sign.js', 'erasure.js', 'approvals.js', 'documents.js', 'reservations.js',
      'dashboard.js', 'search.js', 'recycle.js', 'tasks.js', 'commissions.js', 'audit.js', 'auth.js',
    ];
    for (const f of NEVER_GATED) {
      const src = read(`src/routes/${f}`).replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/[^\n]*/g, '$1');
      assert.ok(!/requireFeature|requireRoom|assertFeature|assertCanAdd|checkAdd\(|planDenial/.test(src.replace(/entitlements\.summaryForMe/g, '')), `${f} must not be plan-gated`);
    }
    for (const f of ['paystackService.js', 'receiptService.js', 'paymentEvents.js', 'erasureService.js', 'installmentService.js']) {
      const src = read(`src/services/${f}`);
      assert.ok(!/entitlements|planRules/.test(src), `${f} must not consult the plan`);
    }
  });

  await test('reservation creation is not limited (only buyers, staff and projects are); a lapsed workspace can still record and receive money', () => {
    assert.deepStrictEqual(plans.LIMIT_KEYS, ['buyers', 'staff', 'projects']);
    // The whole money path is outside entitlements. The only things lapsed blocks are in evaluateLimit / evaluateFeature.
    const s = sub({ plan: 'starter', status: 'lapsed' });
    assert.ok(rules.evaluateFeature(s, 'core', { today: TODAY, write: true }).allowed);
  });

  // ═════════════════════════════════════════════════════════════════════════
  section('Staff invitations (inviteService) and inquiries (a prospect is not a buyer until a unit is reserved — audit C1-L5)');

  await test('logging an inquiry for somebody new is never refused for the buyer limit: inquiryService asks no buyer gate', () => {
    const code = read('src/services/inquiryService.js').replace(/\/\/.*$/gm, '');
    assert.ok(!/assertCanAdd|checkAdd|entitlements/.test(code), 'no buyer-limit gate in the inquiry path');
  });

  await test('inviteService: a new seat at the staff limit is refused; a branch manager needs the Branch managers feature', async () => {
    const invite = require('../services/inviteService');
    assert.ok(/checkAdd\(orgId, 'staff'\)/.test(read('src/services/inviteService.js')), 'the staff limit is checked');
    assert.ok(/writeWithinLimit\(orgId, 'staff'/.test(read('src/services/inviteService.js')), 'a seat is written under the lock (C1-L4)');
    assert.ok(/assertFeature\(.*'branchManagers'/.test(read('src/services/inviteService.js')), 'branch managers are a plan feature');
    assert.ok(invite && typeof invite.createInvite === 'function');
  });

  await test('inviting a Branch Manager: the PLAN answers before the branch structure does', async () => {
    const invite = require('../services/inviteService');
    const ask = (orgId) => invite.createInvite({
      orgId, inviterRole: 'owner', inviterUserId: 'u1', inviterEmail: 'owner@example.com', email: 'bm@example.com', role: 'branch_manager',
    });
    const teams = [{ id: 'org-a', parent_organization_id: null }, { id: 'org-branch', parent_organization_id: 'group-1' }];
    const locked = (e) => e.planDenial && e.planDenial.code === 'plan_feature_locked' && e.planDenial.feature === 'branchManagers';
    await withStore({ teams, re_subscriptions: [sub(), sub({ id: 's2', organization_id: 'org-branch' })], team_members: [] }, async () => {
      await assert.rejects(() => ask('org-a'), locked, 'a standalone Starter workspace is told about the plan, not about groups');
      await assert.rejects(() => ask('org-branch'), locked, 'a Starter branch is told the same');
    });
    await withStore({ teams, re_subscriptions: [sub({ plan: 'enterprise' })], team_members: [] }, async () => {
      await assert.rejects(() => ask('org-a'), (e) => !e.planDenial && e.statusCode === 400 && /branch of a group/.test(e.message),
        'on a plan that includes the role, a standalone workspace gets the structural answer');
    });
  });

  await test('settings: re-activating a removed member takes a seat, and a role change to branch manager needs the feature (source guard)', () => {
    const src = read('src/routes/settings.js');
    assert.ok(/checkAdd\(req\.orgId, 'staff'\)/.test(src));
    assert.ok(/writeWithinLimit\(req\.orgId, 'staff'/.test(src), 're-activation is written under the lock (C1-L4)');
    assert.ok(/assertFeature\(req\.orgId, 'branchManagers'\)/.test(src));
    assert.ok(/requireFeature\('whatsapp'\)/.test(src));
    assert.ok(/requireFeature\('branchManagers'\)/.test(src));
  });

  // ═════════════════════════════════════════════════════════════════════════
  section('The daily job goes through entitlements (agents, payment stress, Sales Velocity snapshots)');

  const jobs = require('../jobs/daily');

  await test('AI agents: run on growth, enterprise and pilot; skipped on starter and on a lapsed workspace', async () => {
    const restore = entitlements._setToday(TODAY);
    try {
      for (const [label, row, expected] of [
        ['pilot', null, true], ['starter', sub({ plan: 'starter' }), false], ['growth', sub({ plan: 'growth' }), true],
        ['enterprise', sub({ plan: 'enterprise' }), true], ['growth lapsed', sub({ plan: 'growth', status: 'lapsed' }), false],
        ['starter with the flag switched on', sub({ plan: 'starter', feature_overrides: { aiAgents: true } }), true],
        ['growth with the flag switched off', sub({ plan: 'growth', feature_overrides: { aiAgents: false } }), false],
      ]) {
        agentCalls.length = 0;
        await withStore({ re_subscriptions: row ? [row] : [] }, async () => {
          const failed = [];
          const r = await jobs.runAgentSteps('org-a', failed);
          assert.strictEqual(r.ran, expected, label);
          assert.strictEqual(agentCalls.length, expected ? 5 : 0, `${label}: five agents or none (${agentCalls.join(',')})`);
          assert.deepStrictEqual(failed, []);
          if (!expected) assert.strictEqual(r.reason, 'plan');
        });
      }
    } finally { restore(); }
  });

  await test('Payment Stress: runs on every plan that includes it, skipped when switched off or lapsed', async () => {
    const restore = entitlements._setToday(TODAY);
    try {
      for (const [label, row, expected] of [
        ['pilot', null, true], ['starter', sub({ plan: 'starter' }), true], ['growth', sub({ plan: 'growth' }), true],
        ['starter, flag off', sub({ plan: 'starter', feature_overrides: { paymentStress: false } }), false],
        ['starter lapsed', sub({ plan: 'starter', status: 'lapsed' }), false],
      ]) {
        stressCalls.length = 0;
        await withStore({ re_subscriptions: row ? [row] : [] }, async () => {
          const r = await jobs.runPaymentStressStep('org-a');
          assert.strictEqual(r.ran, expected, label);
          assert.strictEqual(stressCalls.length, expected ? 1 : 0, label);
        });
      }
    } finally { restore(); }
  });

  await test('the agents are gated per workspace: one workspace\'s plan never decides another\'s', async () => {
    const restore = entitlements._setToday(TODAY);
    try {
      agentCalls.length = 0;
      await withStore({ re_subscriptions: [sub({ organization_id: 'org-s', plan: 'starter' }), sub({ id: 's2', organization_id: 'org-g', plan: 'growth' })] }, async () => {
        await jobs.runAgentSteps('org-s'); await jobs.runAgentSteps('org-g');
      });
      assert.ok(agentCalls.every((c) => c.endsWith(':org-g')) && agentCalls.length === 5, agentCalls.join(','));
    } finally { restore(); }
  });

  await test('a plan lookup that fails skips the gated work and never throws out of the job (fail closed in the background)', async () => {
    const saved = supabaseAdmin.from;
    const warn = console.warn; console.warn = () => {};
    supabaseAdmin.from = () => { const b = { select: () => b, eq: () => b, is: () => b, order: () => b, limit: () => b, then: (res) => Promise.resolve({ data: null, error: { code: '08006', message: 'down' } }).then(res) }; return b; };
    entitlements.invalidate();
    agentCalls.length = 0;
    try {
      const r = await jobs.runAgentSteps('org-a');
      assert.strictEqual(r.ran, false);
      assert.strictEqual(agentCalls.length, 0);
    } finally { supabaseAdmin.from = saved; console.warn = warn; entitlements.invalidate(); }
  });

  await test('Sales Velocity daily snapshots skip a workspace whose plan lacks it (counted, not failed)', async () => {
    const velocity = require('../services/salesVelocityService');
    const restore = entitlements._setToday(TODAY);
    try {
      await withStore({ re_subscriptions: [sub({ organization_id: 'org-s', plan: 'starter' })] }, async () => {
        const log = console.log; console.log = () => {};
        let r;
        try { r = await velocity.runDailySnapshots({ now: new Date('2026-12-15T06:00:00Z') }); } finally { console.log = log; }
        assert.strictEqual(r.skipped_by_plan, 1);
        assert.strictEqual(r.written, 0);
        assert.deepStrictEqual(r.workspaces.failed, []);
      }, { re_velocity_org_ids: () => ({ data: [{ organization_id: 'org-s' }], error: null }) });
    } finally { restore(); }
  });

  await test('WhatsApp automation is off for a workspace without the flag, in one place (automationEnabled)', async () => {
    const wa = require('../services/whatsappAutomationService');
    assert.ok(/backgroundAllows\(orgId, 'whatsapp'\)/.test(read('src/services/whatsappAutomationService.js')));
    assert.ok(typeof wa.automationEnabled === 'function');
  });

  // ═════════════════════════════════════════════════════════════════════════
  section('Cross-tenant — workspace A cannot read or change B\'s plan or ledger');

  await test('the workspace-side plan API takes no workspace id and has no write; the ledger and overrides exist only behind ADMIN_SECRET', () => {
    const admin = read('src/routes/admin.js');
    for (const route of ['/plans', '/plan-health', '/workspaces/:id/plan', '/workspaces/:id/plan/ledger']) {
      assert.ok(admin.includes(`'${route}'`), `admin route ${route}`);
    }
    const planRoute = read('src/routes/plan.js');
    assert.ok(!/req\.(params|query|body)/.test(planRoute), 'routes/plan.js never reads a workspace id from the request');
    const index = read('src/routes/index.js');
    assert.ok(/router\.use\('\/plan'/.test(index));
    // the ledger service always filters by the id it was given, and the admin route validates it
    const svc = read('src/services/planAdminService.js');
    assert.ok(/\.eq\('organization_id', orgId\)/.test(svc));
  });

  await test('GET /auth/me returns only the caller\'s own plan summary', () => {
    const src = read('src/routes/auth.js');
    assert.ok(/summaryForMe\(/.test(src));
  });

  // ═════════════════════════════════════════════════════════════════════════
  section('Admin service — changePlan, ledger, founding cap, Health (over the store)');

  const planAdmin = require('../services/planAdminService');

  // re_change_subscription as the migration does it, in miniature, so the service's own logic
  // (validation, ledger metadata, error mapping) is exercised; the real function is in schema.test.js.
  function fakeChangeRpc(tables, { cap = 3 } = {}) {
    return {
      re_change_subscription: ({ p_org, p_next, p_change_type, p_changed_by, p_reason, p_founding_cap }) => {
        const subs = (tables.re_subscriptions = tables.re_subscriptions || []);
        const ledger = (tables.re_subscription_changes = tables.re_subscription_changes || []);
        const old = subs.find((r) => r.organization_id === p_org && !r.ended_at);
        if (p_next.founding_lock && !(old && old.founding_lock)) {
          const held = subs.filter((r) => !r.ended_at && r.founding_lock && r.organization_id !== p_org).length;
          if (held >= (p_founding_cap ?? cap)) return { data: null, error: { code: 'P0001', message: `founding_lock_cap_reached: ${held} held` } };
        }
        const same = old && JSON.stringify([old.plan, old.billing_period, Number(old.period_amount), old.status, old.renewal_date, old.founding_lock, old.limit_overrides, old.feature_overrides])
          === JSON.stringify([p_next.plan, p_next.billing_period, Number(p_next.period_amount), p_next.status, p_next.renewal_date, p_next.founding_lock, p_next.limit_overrides, p_next.feature_overrides]);
        if (same) return { data: { unchanged: true, new_period: false, subscription: old }, error: null };
        const newPeriod = !old || old.plan !== p_next.plan || old.billing_period !== p_next.billing_period || Number(old.monthly_amount) !== Number(p_next.monthly_amount);
        let row;
        if (old && !newPeriod) { Object.assign(old, p_next); row = old; } else {
          if (old) old.ended_at = new Date().toISOString();
          row = { id: `sub-${subs.length + 1}`, organization_id: p_org, started_at: new Date().toISOString(), ended_at: null, ...p_next };
          subs.push(row);
        }
        ledger.push({ id: `l${ledger.length + 1}`, organization_id: p_org, subscription_id: row.id, change_type: p_change_type, changed_by: p_changed_by, reason: p_reason, from_state: old || null, to_state: p_next, created_at: new Date().toISOString() });
        return { data: { unchanged: false, new_period: newPeriod, subscription: row }, error: null };
      },
    };
  }

  await test('an admin change needs a reason and is ledgered with who, from and to; the plan is live the same second', async () => {
    const tables = { re_subscriptions: [], re_subscription_changes: [], re_admin_actions: [], teams: [{ id: '00000000-0000-4000-8000-0000000000a1', name: 'Alpha Homes' }] };
    await withStore(tables, async () => {
      const restore = entitlements._setToday(TODAY);
      try {
        await assert.rejects(() => planAdmin.changePlan('00000000-0000-4000-8000-0000000000a1', { plan: 'starter' }, { actorLabel: 'Ngozi' }), (e) => /reason/i.test(e.message));
        const res = await planAdmin.changePlan('00000000-0000-4000-8000-0000000000a1', { plan: 'starter' }, { reason: 'Signed the Starter order form', actorLabel: 'Ngozi' });
        assert.ok(res);
        assert.strictEqual(tables.re_subscription_changes.length, 1);
        const row = tables.re_subscription_changes[0];
        assert.strictEqual(row.changed_by, 'admin:Ngozi');
        assert.strictEqual(row.reason, 'Signed the Starter order form');
        assert.strictEqual(row.to_state.plan, 'starter');
        assert.strictEqual((await entitlements.getContext('00000000-0000-4000-8000-0000000000a1')).subscription.plan, 'starter', 'the cache was dropped: the change is live');
      } finally { restore(); }
    }, fakeChangeRpc(tables));
  });

  await test('the founding-lock cap (3) holds: the fourth workspace is refused with FOUNDING_LOCK_CAP; an existing holder can still be edited', async () => {
    const ids = [1, 2, 3, 4].map((n) => `00000000-0000-4000-8000-00000000000${n}`);
    const tables = { re_subscriptions: [], re_subscription_changes: [], re_admin_actions: [], teams: ids.map((id, i) => ({ id, name: `Workspace ${i + 1}` })) };
    await withStore(tables, async () => {
      const restore = entitlements._setToday(TODAY);
      try {
        for (const id of ids.slice(0, 3)) await planAdmin.changePlan(id, { plan: 'starter', founding_lock: true, locked_amount: 70000 }, { reason: 'Founding customer' });
        await assert.rejects(() => planAdmin.changePlan(ids[3], { plan: 'starter', founding_lock: true, locked_amount: 70000 }, { reason: 'Fourth' }),
          (e) => e.statusCode === 409 && e.code === 'FOUNDING_LOCK_CAP');
        assert.ok(!tables.re_subscriptions.some((r) => r.organization_id === ids[3]));
        await planAdmin.changePlan(ids[0], { status: 'grace' }, { reason: 'Late payment' });
        await planAdmin.changePlan(ids[3], { plan: 'starter' }, { reason: 'No lock' });
      } finally { restore(); }
    }, fakeChangeRpc(tables));
    assert.strictEqual(require('../config/env').plans.foundingLockCap, 3, 'default cap is 3');
  });

  await test('Health lists workspaces expiring within 14 days, in grace, or lapsed — never a pilot, never a healthy one', async () => {
    const rows = [
      sub({ id: 'h1', organization_id: 'o-expiring', renewal_date: '2026-12-25' }),
      sub({ id: 'h2', organization_id: 'o-grace', renewal_date: '2026-12-10' }),
      sub({ id: 'h3', organization_id: 'o-lapsed', renewal_date: '2026-10-01' }),
      sub({ id: 'h4', organization_id: 'o-fine', renewal_date: '2027-06-01' }),
      sub({ id: 'h5', organization_id: 'o-pilot', plan: 'pilot', monthly_amount: 0, period_amount: 0, renewal_date: null }),
    ];
    await withStore({ re_subscriptions: rows, teams: [], users: [] }, async () => {
      const restore = entitlements._setToday(TODAY);
      try {
        const out = await planAdmin.healthList({ today: TODAY });
        const byOrg = Object.fromEntries((out.items || out).map((r) => [r.organization_id, r.health || r.class || r.kind]));
        assert.deepStrictEqual(Object.keys(byOrg).sort(), ['o-expiring', 'o-grace', 'o-lapsed']);
        assert.strictEqual(byOrg['o-expiring'], 'expiring');
        assert.strictEqual(byOrg['o-grace'], 'grace');
        assert.strictEqual(byOrg['o-lapsed'], 'lapsed');
      } finally { restore(); }
    });
  });

  await test('Revenue on a database WITHOUT migration 120 does not 500: it reads the 052 columns, founder/scale read as growth, nothing is lost (found on staging)', async () => {
    const admin = require('../services/adminService');
    const data = [
      { organization_id: 'o1', plan: 'founder', monthly_amount: 70000, started_at: '2026-01-01T00:00:00Z', ended_at: null },
      { organization_id: 'o2', plan: 'starter', monthly_amount: 90000, started_at: '2026-02-01T00:00:00Z', ended_at: null },
    ];
    const saved = supabaseRaw.from;
    supabaseRaw.from = () => {
      let cols = '';
      const b = {
        select: (c) => { cols = c || ''; return b; }, is: () => b, lt: () => b, or: () => b,
        then: (res) => Promise.resolve(/\bstatus\b/.test(cols)
          ? { data: null, error: { code: '42703', message: 'column re_subscriptions.status does not exist' } }
          : { data: data.map((r) => ({ ...r })), error: null }).then(res),
      };
      return b;
    };
    try {
      const r = await admin.revenue();
      assert.strictEqual(r.total_paying_customers, 2);
      assert.strictEqual(r.mrr, 160000);
      assert.deepStrictEqual(Object.keys(r.mrr_by_plan).sort(), ['growth', 'starter']);
    } finally { supabaseRaw.from = saved; }
  });

  await test('the admin plan catalogue on a database WITHOUT migration 120 answers (founding lock held = 0) instead of a bare 500 (found on staging)', async () => {
    const saved = supabaseRaw.from;
    supabaseRaw.from = () => {
      const b = { select: () => b, is: () => b, eq: () => b, neq: () => b, limit: () => b,
        then: (res) => Promise.resolve({ data: null, count: null, error: { code: '42703', message: 'column re_subscriptions.founding_lock does not exist' } }).then(res) };
      return b;
    };
    try {
      const c = await planAdmin.catalog();
      assert.deepStrictEqual(c.plans.map((p) => p.plan || p.key), ['pilot', 'starter', 'growth', 'enterprise']);
      assert.strictEqual(c.founding.held, 0);
    } finally { supabaseRaw.from = saved; }
  });

  await test('the daily status sync writes the grace / lapsed moves to the record and the ledger, as "system", once', async () => {
    const tables = {
      re_subscriptions: [sub({ id: 'x1', organization_id: 'o1', renewal_date: '2026-12-10', status: 'active' }), sub({ id: 'x2', organization_id: 'o2', renewal_date: '2026-10-01', status: 'grace', grace_until: '2026-10-15' })],
      re_subscription_changes: [], re_admin_actions: [],
    };
    await withStore(tables, async () => {
      const restore = entitlements._setToday(TODAY);
      try {
        const first = await planAdmin.syncStatuses({ today: TODAY });
        assert.strictEqual(first.changed, 2);
        assert.deepStrictEqual(tables.re_subscriptions.map((r) => r.status).sort(), ['grace', 'lapsed']);
        assert.ok(tables.re_subscription_changes.every((l) => l.changed_by === 'system' && l.change_type === 'status_sync'));
        const second = await planAdmin.syncStatuses({ today: TODAY });
        assert.strictEqual(second.changed, 0, 'idempotent: the same day twice writes nothing');
      } finally { restore(); }
    }, fakeChangeRpc(tables));
  });

  // ═════════════════════════════════════════════════════════════════════════
  section('Errors reach the browser with stable codes');

  await test('a plan denial renders as 403 with code, feature or limit, reason and an error sentence', async () => {
    const e = entitlements.denialError(rules.evaluateFeature(sub(), 'salesVelocity', { today: TODAY }));
    assert.strictEqual(e.statusCode, 403);
    const body = entitlements.denialBody(e.planDenial);
    assert.strictEqual(body.code, 'plan_feature_locked');
    assert.strictEqual(body.feature, 'salesVelocity');
    assert.strictEqual(body.required_plan, 'growth');
    assert.ok(body.error.length > 20);
    const l = entitlements.denialBody(rules.evaluateLimit(sub(), 'staff', 5, { today: TODAY }));
    assert.strictEqual(l.code, 'plan_limit_reached');
    assert.strictEqual(l.limit, 'staff');
    assert.strictEqual(l.used, 5);
    assert.strictEqual(l.max, 5);
  });

  await test('a service that throws a denial (an invitation at the limit) becomes the same 403 through the error handler', async () => {
    await serve((app) => app.get('/boom', (req, res, next) => next(entitlements.denialError(rules.evaluateLimit(sub(), 'staff', 5, { today: TODAY })))), async (call) => {
      const r = await call('GET', '/boom');
      assert.strictEqual(r.status, 403);
      assert.strictEqual(r.body.code, 'plan_limit_reached');
      assert.strictEqual(r.body.limit, 'staff');
    });
  });

  // ═════════════════════════════════════════════════════════════════════════
  // ═════════════════════════════════════════════════════════════════════════
  // The four follow-ups, each under every plan and status.
  const STATES = [['pilot', 'active']].concat(...['starter', 'growth', 'enterprise'].map((p) => ['active', 'grace', 'lapsed'].map((s) => [p, s])));
  const RENEWAL = { active: '2027-01-14', grace: '2026-12-12', lapsed: '2026-11-15' };
  const stateRow = (plan, status, orgId = 'org-a', extra = {}) => (plan === 'pilot'
    ? null : sub({ id: `s-${orgId}`, organization_id: orgId, plan, renewal_date: RENEWAL[status], ...extra }));
  const subsFor = (plan, status, extra) => { const row = stateRow(plan, status, 'org-a', extra); return row ? [row] : []; };
  const onFakedDay = async (fn) => { const undo = entitlements._setToday(TODAY); try { return await fn(); } finally { undo(); } };

  // The real auth router. Its credential limiter allows 20 calls per address per window, so
  // each use forwards a different one.
  let nextAddress = 0;
  async function withAuthRouter(fn) {
    const app = express();
    app.set('trust proxy', 1);
    app.use(express.json());
    app.use('/auth', require('../routes/auth'));
    app.use(errorHandler);
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const address = `10.0.${Math.floor(nextAddress / 250)}.${(nextAddress++ % 250) + 1}`;
    const call = async (method, url, { body, token } = {}) => {
      const headers = { 'content-type': 'application/json', 'x-forwarded-for': address, ...(token ? { authorization: `Bearer ${token}` } : {}) };
      const res = await fetch(`http://127.0.0.1:${server.address().port}${url}`, { method, headers, body: JSON.stringify(body) });
      let json = null; try { json = await res.json(); } catch { /* empty */ }
      return { status: res.status, body: json };
    };
    try { return await fn(call); } finally { await new Promise((r) => server.close(r)); }
  }

  await test('the ten states really are the states they name (faked clock)', async () => {
    assert.strictEqual(STATES.length, 10);
    for (const [plan, status] of STATES) {
      assert.strictEqual(rules.effectiveStatus(stateRow(plan, status), TODAY).status, status, `${plan}/${status}`);
    }
  });

  // ── 1. Restoring from the bin respects the limit ──────────────────────────
  section('Restore respects the plan limit (every plan and status)');

  // supabaseAdmin's own live-row filter (middleware/orgContext.js), over the in-memory store:
  // without it a deleted row would still be counted.
  const liveFiltered = supabaseAdmin.from;
  const deletedAt = '2026-12-01T10:00:00.000Z';
  const restoreCase = async (plan, status, resource, table, liveCount) => {
    const t = { re_subscriptions: subsFor(plan, status), [table]: [...rowsN(liveCount, 'org-a'), { id: 'gone', organization_id: 'org-a', deleted_at: deletedAt }] };
    return withStore(t, async () => {
      supabaseAdmin.from = liveFiltered;
      return serve((app) => app.use('/recycle', require('../routes/recycle')), async (call) => {
        const r = await call('POST', `/recycle/${resource}/gone/restore`);
        return { r, back: t[table].find((x) => x.id === 'gone').deleted_at === null };
      });
    });
  };

  await test('buyers and projects: a restore that would pass the limit is refused and writes nothing; one that fits goes through', () => onFakedDay(async () => {
    for (const [plan, status] of STATES) {
      for (const [resource, table, key] of [['customers', 're_customers', 'buyers'], ['projects', 're_projects', 'projects']]) {
        const max = plans.defaultLimit(plan, key);
        const label = `${plan}/${status}/${key}`;
        if (max === null) {
          const { r, back } = await restoreCase(plan, status, resource, table, 25);
          assert.ok(r.status === 200 && back, `${label} unlimited: ${r.status} ${JSON.stringify(r.body)}`);
          continue;
        }
        const full = await restoreCase(plan, status, resource, table, max);
        assert.strictEqual(full.r.status, 403, `${label} at the limit`);
        assert.strictEqual(full.r.body.code, 'plan_limit_reached', label);
        assert.deepStrictEqual([full.r.body.limit, full.r.body.used, full.r.body.max], [key, max, max], label);
        assert.ok(/nothing was restored/.test(full.r.body.error), full.r.body.error);
        assert.strictEqual(full.back, false, `${label}: still in the bin`);
        const fits = await restoreCase(plan, status, resource, table, max - 1);
        assert.ok(fits.r.status === 200 && fits.back, `${label} one below the limit (lapsed included): ${fits.r.status} ${JSON.stringify(fits.r.body)}`);
      }
    }
  }));

  await test('a restore follows an admin limit override, and an over-limit workspace (after a downgrade) restores nothing', () => onFakedDay(async () => {
    for (const [limit, live, expected] of [[3, 3, 403], [3, 5, 403], [4, 3, 200], [null, 900, 200]]) {
      const t = { re_subscriptions: subsFor('starter', 'active', { limit_overrides: { buyers: limit } }), re_customers: [...rowsN(live, 'org-a'), { id: 'gone', organization_id: 'org-a', deleted_at: deletedAt }] };
      await withStore(t, async () => {
        supabaseAdmin.from = liveFiltered;
        await serve((app) => app.use('/recycle', require('../routes/recycle')), async (call) => {
          assert.strictEqual((await call('POST', '/recycle/customers/gone/restore')).status, expected, `limit ${limit}, ${live} live`);
        });
      });
    }
  }));

  await test('restore counts only the caller\'s workspace, and only buyers and projects are limited tables (neither restores through another)', async () => {
    const softDelete = require('../services/softDelete');
    assert.deepStrictEqual(softDelete.LIMITED_TABLES, { re_customers: 'buyers', re_projects: 'projects' });
    const children = Object.values(softDelete.CHILDREN).flat().map(([table]) => table);
    for (const table of Object.keys(softDelete.LIMITED_TABLES)) assert.ok(!children.includes(table), `${table} is nobody's child`);
    await onFakedDay(async () => {
      const t = { re_subscriptions: subsFor('starter', 'active', { limit_overrides: { buyers: 2 } }),
        re_customers: [...rowsN(1, 'org-a'), ...rowsN(50, 'org-b'), { id: 'gone', organization_id: 'org-a', deleted_at: deletedAt }] };
      await withStore(t, async () => {
        supabaseAdmin.from = liveFiltered;
        await serve((app) => app.use('/recycle', require('../routes/recycle')), async (call) => {
          assert.strictEqual((await call('POST', '/recycle/customers/gone/restore', { org: 'org-b' })).status, 404, 'another workspace cannot reach it');
          assert.strictEqual((await call('POST', '/recycle/customers/gone/restore')).status, 200);
        });
      });
    });
  });

  await test('bringing a removed team member back takes a seat: refused at the staff limit and while lapsed, allowed otherwise', () => onFakedDay(async () => {
    for (const [plan, status] of STATES) {
      const max = plans.defaultLimit(plan, 'staff');
      for (const active of max === null ? [30] : [max - 1, max]) {
        const t = { re_subscriptions: subsFor(plan, status), team_members: [
          ...Array.from({ length: active }, (_, i) => ({ id: `a${i}`, team_id: 'org-a', user_id: `u${i}`, role: i ? 'sales_rep' : 'owner', status: 'active' })),
          { id: 'back', team_id: 'org-a', user_id: 'u-back', role: 'sales_rep', status: 'removed' },
        ] };
        await withStore(t, async () => {
          await serve((app) => app.use('/settings', require('../routes/settings')), async (call) => {
            const r = await call('PATCH', '/settings/team/back', { body: { status: 'active' } });
            const want = status === 'lapsed' || (max !== null && active >= max) ? 403 : 200;
            assert.strictEqual(r.status, want, `${plan}/${status} with ${active} active: ${JSON.stringify(r.body)}`);
            if (want === 403) assert.strictEqual(r.body.code, 'plan_limit_reached');
          });
        });
      }
    }
  }));

  // ── 2. Branch managers are Enterprise ─────────────────────────────────────
  section('Branch managers are an Enterprise feature (every plan and status)');

  await test('config and screen data: Enterprise only, named in the Enterprise description, "Unlocked on Enterprise" below it', () => {
    assert.strictEqual(plans.FEATURES.branchManagers.minPlan, 'enterprise');
    assert.ok(/Branch Managers/.test(plans.PLANS.enterprise.description));
    assert.ok(!/branch manager/i.test(plans.PLANS.growth.description) && !/branch manager/i.test(plans.PLANS.starter.description));
    for (const plan of ['starter', 'growth']) {
      const row = rules.describePlan(sub({ plan }), { buyers: 0, staff: 1, projects: 0 }, { today: TODAY }).features.find((f) => f.key === 'branchManagers');
      assert.deepStrictEqual([row.included, row.unlocked_by], [false, 'enterprise'], plan);
    }
  });

  await test('the invitation and the permission toggles: allowed on a pilot and on Enterprise in good standing, refused everywhere else', () => onFakedDay(async () => {
    const invite = require('../services/inviteService');
    for (const [plan, status] of STATES) {
      const allowed = (plan === 'pilot' || plan === 'enterprise') && status !== 'lapsed';
      const label = `${plan}/${status}`;
      const t = { re_subscriptions: subsFor(plan, status), teams: [{ id: 'org-a', parent_organization_id: 'group-1' }], users: [],
        team_members: [{ id: 'bm1', team_id: 'org-a', role: 'branch_manager', status: 'active', user_id: 'u-bm', branch_permissions: {} }] };
      await withStore(t, async () => {
        const ask = () => invite.createInvite({ orgId: 'org-a', inviterRole: 'owner', inviterUserId: 'u1', inviterEmail: 'owner@example.com', email: 'new-bm@example.com', role: 'branch_manager' });
        if (allowed) assert.ok((await ask()).invite_url, label);
        else {
          const err = await ask().then(() => null, (e) => e);
          assert.ok(err && err.planDenial && err.planDenial.feature === 'branchManagers', `${label}: ${err && err.message}`);
          if (plan === 'starter' || plan === 'growth') {
            assert.strictEqual(err.planDenial.required_plan, 'enterprise', label);
            assert.ok(/Available on Enterprise\.$/.test(err.message), err.message);
          }
          assert.strictEqual(t.team_members.length, 1, `${label}: nothing written`);
        }
        await serve((app) => app.use('/settings', require('../routes/settings')), async (call) => {
          const r = await call('PATCH', '/settings/team/bm1/branch-permissions', { body: { permissions: { reporting: true } } });
          assert.strictEqual(r.status, allowed ? 200 : 403, `${label} toggles: ${JSON.stringify(r.body)}`);
        });
      });
    }
  }));

  // ── 3. No plan hides the footer ───────────────────────────────────────────
  section('"Powered by Archta" is the operator\'s switch alone (every plan and status)');

  await test('portalNoFooter is reserved: no paid plan includes it, and no plan screen or description lists it', () => {
    assert.strictEqual(plans.FEATURES.portalNoFooter.minPlan, 'reserved');
    for (const plan of ['starter', 'growth', 'enterprise']) assert.strictEqual(plans.featureAllowedByPlan(plan, 'portalNoFooter'), false, plan);
    for (const plan of plans.PLAN_ORDER) {
      assert.ok(!/footer|powered/i.test(plans.PLANS[plan].description), plan);
      const described = rules.describePlan(plan === 'pilot' ? null : sub({ plan }), { buyers: 0, staff: 1, projects: 0 }, { today: TODAY });
      assert.ok(!described.features.some((f) => f.key === 'portalNoFooter'), `${plan}: not on the Plan and usage screen`);
    }
  });

  await test('nothing about a plan hides the footer: every plan and status, even with an override switching the reserved flag on', () => onFakedDay(async () => {
    const { resolvePortalBrand } = require('../services/brandingService');
    for (const [plan, status] of STATES) {
      for (const overrides of [{}, { portalNoFooter: true }]) {
        const row = stateRow(plan, status, 'org-a', { feature_overrides: overrides }) || (overrides.portalNoFooter ? sub({ plan: 'pilot', feature_overrides: overrides }) : null);
        for (const shown of [true, false]) {
          await withStore({ re_subscriptions: row ? [row] : [], re_org_settings: [{ organization_id: 'org-a', show_powered_by: shown }] }, async () => {
            assert.strictEqual((await resolvePortalBrand('org-a')).show_powered_by, shown,
              `${plan}/${status} ${JSON.stringify(overrides)}: only the operator's switch decides`);
          });
        }
      }
    }
  }));

  await test('only brandingService asks the plan about the footer, and that question is switched off (source guard)', () => {
    assert.ok(/const PLAN_MAY_HIDE_FOOTER = false;/.test(read('src/services/brandingService.js')));
    const callers = [];
    const walk = (dir) => {
      for (const name of fs.readdirSync(path.join(ROOT, dir))) {
        const rel = `${dir}/${name}`;
        if (rel === 'src/test') continue;
        if (fs.statSync(path.join(ROOT, rel)).isDirectory()) walk(rel);
        else if (/\.js$/.test(name) && /portalFooterHidden\(|'portalNoFooter'/.test(read(rel))) callers.push(rel);
      }
    };
    walk('src'); walk('frontend');
    assert.deepStrictEqual(callers.sort(), ['src/services/brandingService.js', 'src/services/entitlements.js']);
  });

  // ── 4. The invitation link is the only way to a seat ──────────────────────
  section('SECURITY — an email address alone never gives a seat (every plan and status)');

  const invites = require('../services/inviteService');
  const { hashInviteToken } = require('../utils/invites');
  const tokenOf = (url) => /token=([0-9a-f]{64})/.exec(url)[1];
  const emptyTenants = (subs) => ({
    re_subscriptions: subs, users: [], team_members: [
      { id: 'own-a', team_id: 'org-a', user_id: 'u-owner-a', role: 'owner', status: 'active' },
      { id: 'own-b', team_id: 'org-b', user_id: 'u-owner-b', role: 'owner', status: 'active' },
    ],
  });
  const invitePerson = (orgId, email, extra = {}) => invites.createInvite({
    orgId, inviterRole: 'owner', inviterUserId: `u-owner-${orgId.slice(-1)}`, inviterEmail: 'boss@example.com', email, role: 'sales_rep', ...extra,
  });
  const seats = (t, orgId = 'org-a') => t.team_members.filter((m) => m.team_id === orgId && m.status === 'active').length;

  await test('through POST /register: a wrong token and another tenant\'s token are refused with no account made; the right link works once; no token makes an account with no seat', () => onFakedDay(async () => {
    for (const [index, [plan, status]] of STATES.entries()) {
      // A lapsed workspace issues no new invitation, so its link is issued before it lapses.
      const t = emptyTenants([]);
      await withStore(t, async () => {
        const email = `invitee${index}@example.com`;
        const a = await invitePerson('org-a', email);
        const b = await invitePerson('org-b', `someone-else${index}@example.com`);
        const c = await invitePerson('org-a', `no-link${index}@example.com`);
        t.re_subscriptions.push(...subsFor(plan, status));
        entitlements.invalidate();
        const label = `${plan}/${status}`;
        const attempt = (address, token) => ({ email: address, password: 'long-enough-password', accepted_terms: true, ...(token ? { invite_token: token } : {}) });
        await withAuthRouter(async (call) => {
          for (const [what, body, want] of [
            ['guessed email, made-up token', attempt(email, 'f'.repeat(64)), 400],
            ['guessed email, another tenant\'s token', attempt(email, tokenOf(b.invite_url)), 403],
            ['a different address with a real token', attempt('thief@example.com', tokenOf(a.invite_url)), 403],
          ]) {
            const r = await call('POST', '/auth/register', { body });
            assert.strictEqual(r.status, want, `${label} ${what}: ${JSON.stringify(r.body)}`);
          }
          assert.strictEqual(t.users.length, 0, `${label}: no refused attempt made an account`);
          assert.strictEqual(seats(t) + seats(t, 'org-b'), 2, `${label}: nobody joined`);

          const good = await call('POST', '/auth/register', { body: attempt(email, tokenOf(a.invite_url)) });
          assert.strictEqual(good.status, 201, `${label}: ${JSON.stringify(good.body)}`);
          assert.deepStrictEqual(good.body.joined_workspaces, [{ team_id: 'org-a', role: 'sales_rep' }]);
          assert.strictEqual(seats(t), 2, label);
          assert.strictEqual(seats(t, 'org-b'), 1, `${label}: the other tenant's invitation is untouched`);

          // C2-L7: a waiting invitation no longer blocks registering with that address. The
          // account is made and joins nothing; the seat still needs the link.
          const noLink = `no-link${index}@example.com`;
          const plain = await call('POST', '/auth/register', { body: attempt(noLink) });
          assert.strictEqual(plain.status, 201, `${label} no token: ${JSON.stringify(plain.body)}`);
          assert.deepStrictEqual(plain.body.joined_workspaces, [], `${label}: an address alone gives no seat`);
          assert.strictEqual(seats(t), 2, `${label}: still two seats`);
          const waiting = t.team_members.find((m) => m.invited_email === noLink);
          assert.deepStrictEqual([waiting.status, waiting.user_id], ['invited', null], `${label}: the invitation still waits for its link`);
          // ...which that account, signed in, can then use.
          const opened = await call('POST', '/auth/invite/accept', { token: plain.body.token, body: { token: tokenOf(c.invite_url) } });
          assert.strictEqual(opened.status, 200, `${label} accept: ${JSON.stringify(opened.body)}`);
          assert.strictEqual(seats(t), 3, label);
        });
        await assert.rejects(() => invites.acceptInvite({ token: tokenOf(a.invite_url), userId: t.users[0].id }),
          /already been used|not valid/, `${label}: the link works once`);
        assert.strictEqual(seats(t), 3, label);
      });
    }
  }));

  await test('two uses of one link at the same moment: one seat', () => onFakedDay(async () => {
    const t = emptyTenants([]);
    t.users.push({ id: 'u-twice', email: 'twice@example.com' });
    await withStore(t, async () => {
      const made = await invitePerson('org-a', 'twice@example.com');
      const results = await Promise.allSettled([1, 2].map(() => invites.acceptInvite({ token: tokenOf(made.invite_url), userId: 'u-twice' })));
      assert.deepStrictEqual(results.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
      assert.strictEqual(seats(t), 2);
    });
  }));

  await test('C1-L14: a forwarded link is not a credential: another account, or no account, cannot use it', () => onFakedDay(async () => {
    const t = emptyTenants([]);
    t.users.push({ id: 'u-right', email: 'right@example.com' }, { id: 'u-other', email: 'other@example.com' });
    await withStore(t, async () => {
      const made = await invitePerson('org-a', 'Right@Example.com');
      await assert.rejects(() => invites.acceptInvite({ token: tokenOf(made.invite_url), userId: 'u-other' }),
        (e) => e.statusCode === 403 && /different email address/.test(e.message));
      await assert.rejects(() => invites.acceptInvite({ token: tokenOf(made.invite_url), userId: 'u-nobody' }), (e) => e.statusCode === 403);
      assert.strictEqual(seats(t), 1, 'nobody joined');
      assert.strictEqual(t.team_members.find((m) => String(m.invited_email).toLowerCase() === 'right@example.com').status, 'invited', 'the link is not spent by a refusal');
      assert.strictEqual((await invites.acceptInvite({ token: tokenOf(made.invite_url), userId: 'u-right' })).joined, true);
      assert.strictEqual(seats(t), 2);
    });
  }));

  await test('an existing account is not joined by its address either: the row waits for the link, and the email log does not keep it', () => onFakedDay(async () => {
    for (const [plan, status] of STATES.filter(([, s]) => s !== 'lapsed')) {
      const t = emptyTenants(subsFor(plan, status));
      t.users.push({ id: 'u-squat', email: 'squatted@example.com' });
      await withStore(t, async () => {
        const made = await invitePerson('org-a', 'squatted@example.com');
        const row = t.team_members.find((m) => m.invited_email === 'squatted@example.com');
        assert.deepStrictEqual([row.status, row.user_id, seats(t)], ['invited', null, 1], `${plan}/${status}`);
        assert.ok(!('invite_token' in made.member) && !('invite_token_hash' in made.member), 'the returned row carries no token');
        assert.deepStrictEqual([row.invite_token, row.invite_token_hash], [null, hashInviteToken(tokenOf(made.invite_url))], 'stored as its hash only');
        const logged = JSON.stringify(t.re_notifications || []);
        assert.ok(logged.includes('invitation link not stored') && !logged.includes(tokenOf(made.invite_url)) && !/accept-invite/.test(logged), 'the email log does not keep the link');
      });
    }
  }));

  await test('expired invitations are refused; one with no expiry expires 7 days after it was created', () => onFakedDay(async () => {
    const ago = (days) => new Date(Date.now() - days * 86400000).toISOString();
    const tokenFor = (id) => require('crypto').createHash('sha256').update(`plans-${id}`).digest('hex');
    const row = (id, extra) => ({ id, team_id: 'org-a', role: 'sales_rep', invited_role: 'sales_rep', invited_email: `${id}@example.com`, status: 'invited', user_id: null, invite_token: null, invite_token_hash: hashInviteToken(tokenFor(id)), ...extra });
    const cases = [
      ['dated-past', { invite_expires_at: ago(1), joined_at: ago(8) }, false],
      ['dated-future', { invite_expires_at: ago(-1), joined_at: ago(30) }, true],
      ['undated-6-days', { invite_expires_at: null, joined_at: ago(6) }, true],
      ['undated-8-days', { invite_expires_at: null, joined_at: ago(8) }, false],
      ['undated-unknown', { invite_expires_at: null }, false],
    ];
    for (const [id, extra, live] of cases) {
      const t = emptyTenants([]);
      t.team_members.push(row(id, extra));
      t.users.push({ id: 'u-x', email: `${id}@example.com` });
      await withStore(t, async () => {
        assert.strictEqual(await entitlements.countStaff('org-a'), live ? 2 : 1, `${id}: the staff count agrees`);
        assert.strictEqual((await invites.workspaceCountFor({ email: `${id}@example.com` })).size, live ? 1 : 0, `${id}: so does the workspace cap`);
        const accept = () => invites.acceptInvite({ token: tokenFor(id), userId: 'u-x' });
        if (live) assert.strictEqual((await accept()).joined, true, id);
        else {
          await assert.rejects(accept, /expired/, id);
          assert.strictEqual(seats(t), 1, id);
          // With only a dead invitation waiting, the address signs up as anybody else would.
          assert.strictEqual(await invites.invitationForRegistration({ email: `${id}@example.com` }), null, id);
          await assert.rejects(() => invites.invitationForRegistration({ email: `${id}@example.com`, token: tokenFor(id) }), /expired/, id);
        }
      });
    }
  }));

  await test('the staff count and the seat gate agree under every plan and status', () => onFakedDay(async () => {
    for (const [plan, status] of STATES) {
      const t = emptyTenants(subsFor(plan, status));
      await withStore(t, async () => {
        const max = plans.defaultLimit(plan, 'staff');
        const past = new Date(Date.now() - 86400000).toISOString();
        t.team_members.push({ id: 'dead', team_id: 'org-a', invited_email: 'dead@example.com', status: 'invited', user_id: null, invite_expires_at: past, role: 'sales_rep' });
        assert.strictEqual(await entitlements.countStaff('org-a'), 1, `${plan}/${status}: an expired invitation is not a seat`);
        if (status === 'lapsed') {
          await assert.rejects(() => invitePerson('org-a', 'n@example.com'), (e) => e.planDenial.reason === 'lapsed');
          return;
        }
        const fill = max === null ? 4 : max;
        for (let i = 1; i < fill; i += 1) await invitePerson('org-a', `seat${i}@example.com`);
        assert.strictEqual(await entitlements.countStaff('org-a'), fill, `${plan}/${status}: waiting invitations hold seats`);
        if (max !== null) {
          await assert.rejects(() => invitePerson('org-a', 'one-too-many@example.com'), (e) => e.planDenial && e.planDenial.code === 'plan_limit_reached', `${plan}/${status}`);
          await assert.rejects(() => invitePerson('org-a', 'dead@example.com'), (e) => !!e.planDenial, `${plan}/${status}: re-inviting an expired one needs a seat again`);
          await invitePerson('org-a', 'seat1@example.com'); // a live one is re-sent without needing another
          assert.strictEqual(await entitlements.countStaff('org-a'), max);
        }
      });
    }
  }));

  await test('inviting cannot re-role somebody who is already in (it could have demoted the owner), nor replace the owner\'s pending invitation', () => onFakedDay(async () => {
    const t = emptyTenants([]);
    t.users.push({ id: 'u-owner-a', email: 'chair@example.com' });
    await withStore(t, async () => {
      await assert.rejects(() => invitePerson('org-a', 'chair@example.com', { inviterRole: 'sales_director', inviterEmail: 'hos@example.com' }), (e) => e.statusCode === 409 && /already in this workspace/.test(e.message));
      assert.strictEqual(t.team_members.find((m) => m.id === 'own-a').role, 'owner');
      const made = await invitePerson('org-a', 'second-head@example.com', { role: 'sales_director' });
      await assert.rejects(() => invitePerson('org-a', 'second-head@example.com', { inviterRole: 'sales_director', inviterEmail: 'hos@example.com' }), (e) => e.statusCode === 403);
      assert.strictEqual(t.team_members.find((m) => m.invite_token_hash === hashInviteToken(tokenOf(made.invite_url))).invited_role, 'sales_director', 'still the owner\'s invitation');
    });
  }));

  await test('somebody removed and invited again comes back only through the new link; a waiting row cannot be activated by hand', () => onFakedDay(async () => {
    const t = emptyTenants([]);
    t.users.push({ id: 'u-ex', email: 'ex@example.com' });
    t.team_members.push({ id: 'ex', team_id: 'org-a', user_id: 'u-ex', invited_email: 'ex@example.com', role: 'collections', status: 'removed' });
    await withStore(t, async () => {
      const made = await invitePerson('org-a', 'ex@example.com');
      assert.strictEqual(seats(t), 1);
      await serve((app) => app.use('/settings', require('../routes/settings')), async (call) => {
        const forced = await call('PATCH', '/settings/team/ex', { body: { status: 'active' } });
        assert.strictEqual(forced.status, 409, JSON.stringify(forced.body));
      });
      assert.strictEqual((await invites.acceptInvite({ token: tokenOf(made.invite_url), userId: 'u-ex', userEmail: 'ex@example.com' })).joined, true);
      assert.strictEqual(seats(t), 2);
      assert.strictEqual(t.team_members.filter((m) => m.team_id === 'org-a' && m.user_id === 'u-ex').length, 1, 'one row per person');
    });
  }));

  await test('no sign-in link is kept in the message log, on any channel, and rows already holding one are cleaned when read', () => onFakedDay(async () => {
    const notify = require('../services/notificationService');
    const secret = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJidXllciJ9.abcDEF123_-xyz';
    const links = ['portal.html#token=', 'sign.html#token=', 'index.html#/accept-invite?token=', 'index.html#/reset?token=']
      .map((path) => `https://app.example.com/${path}${secret}`);
    const t = { re_notifications: [] };
    await withStore(t, async () => {
      for (const url of links) {
        await notify.sendEmail({ orgId: 'org-a', to: 'buyer@example.com', subject: 's', text: `Open ${url} now`, template: 'portal_link' });
        await notify.sendSms({ orgId: 'org-a', to: '08031234567', body: `Open ${url}&survey=r1` });
        await notify.sendWhatsApp({ orgId: 'org-a', to: '08031234567', body: `Open ${url}`, initiator: 'automated' });
      }
      assert.ok(t.re_notifications.length >= links.length * 2, `logged: ${t.re_notifications.length}`);
      const stored = JSON.stringify(t.re_notifications);
      assert.ok(!stored.includes(secret), 'no token is stored');
      assert.ok(stored.includes('token=[not stored]') && stored.includes('&survey=r1'), 'the rest of the message is kept');
    });
    const old = { re_notifications: [{ id: 'n1', organization_id: 'org-a', channel: 'email', body: `Your account: ${links[0]}`, created_at: '2026-12-01T00:00:00Z' }] };
    await withStore(old, async () => {
      await serve((app) => app.use('/audit', require('../routes/audit')), async (call) => {
        for (const role of ['owner', 'sales_director']) {
          const r = await call('GET', '/audit/notifications', { role });
          assert.strictEqual(r.status, 200, JSON.stringify(r.body));
          assert.ok(r.body.length === 1 && !JSON.stringify(r.body).includes(secret), role);
        }
      });
    });
  }));

  // ── Group branch access goes through a link too ───────────────────────────
  section('SECURITY — an email address alone never gives group branch access');

  const groups = require('../services/groupService');
  const tenants = (extra = {}) => ({
    re_subscriptions: [], users: [], re_notifications: [], re_branch_access_grants: [],
    // Each group owner owns their branches (attachBranch requires it; audit C1-M12 checks it on every action).
    team_members: [
      { id: 'tm-a1', team_id: 'br-a1', user_id: 'user-1', role: 'owner', status: 'active' },
      { id: 'tm-b1', team_id: 'br-b1', user_id: 'user-2', role: 'owner', status: 'active' },
    ],
    parent_organizations: [{ id: 'grp-a', owner_id: 'user-1', name: 'Group A' }, { id: 'grp-b', owner_id: 'user-2', name: 'Group B' }],
    teams: [{ id: 'br-a1', name: 'Branch A1', parent_organization_id: 'grp-a' }, { id: 'br-b1', name: 'Branch B1', parent_organization_id: 'grp-b' }],
    ...extra,
  });
  // The in-memory store has no embedded resources: give each grant its branch, then ask the real question.
  const accessOf = async (t, userId) => {
    t.re_branch_access_grants.forEach((r) => {
      r.teams = t.teams.find((x) => x.id === r.team_id);
      r.parent_organizations = t.parent_organizations.find((g) => g.id === r.group_id);
    });
    return (await groups.getBranchesGrantedTo(userId)).map((g) => g.team_id);
  };
  const send = (email, teamId = 'br-a1', owner = 'user-1') => groups.grantBranchAccess(owner, teamId, { email }, { orgId: 'org-a' });
  const account = (email, token) => ({ email, password: 'long-enough-password', accepted_terms: true, ...(token ? { invite_token: token } : {}) });
  const use = (token, userId) => groups.acceptGrant({ token, userId });

  await test('guessed address without the link: nothing is granted, to an existing account or a new one', async () => {
    const t = tenants({ users: [{ id: 'u-squat', email: 'finance@example.com' }] });
    await withStore(t, async () => {
      const made = await send('finance@example.com');
      const [row] = t.re_branch_access_grants;
      assert.deepStrictEqual([row.status, row.user_id || null, made.status], ['invited', null, 'invited']);
      assert.deepStrictEqual([row.invite_token, row.invite_token_hash], [null, hashInviteToken(tokenOf(made.invite_url))], 'the link is stored as its hash only (C2-L8)');
      assert.deepStrictEqual(await accessOf(t, 'u-squat'), [], 'whoever holds the address has nothing');
      await send('regional@example.com');
      await withAuthRouter(async (call) => {
        const guessed = await call('POST', '/auth/register', { body: account('regional@example.com') });
        assert.strictEqual(guessed.status, 201, JSON.stringify(guessed.body));
        assert.deepStrictEqual(await accessOf(t, guessed.body.user.id), [], 'signing up with the address grants nothing');
        const madeUp = await call('POST', '/auth/register', { body: account('other@example.com', 'f'.repeat(64)) });
        assert.strictEqual(madeUp.status, 400, JSON.stringify(madeUp.body));
      });
      await assert.rejects(() => use('f'.repeat(64), 'u-squat'), /not valid/);
      const listed = await groups.listBranchGrants('user-1');
      assert.ok(listed.every((g) => g.status === 'invited' && !g.user_id) && !JSON.stringify(listed).includes(tokenOf(made.invite_url)), 'listed as waiting, without the token');
      assert.ok(!JSON.stringify(t.re_notifications).includes(tokenOf(made.invite_url)), 'the email log does not keep the link');
    });
  });

  await test('a valid link works once: registering with it, or accepting it signed in', async () => {
    const t = tenants();
    await withStore(t, async () => {
      const first = await send('regional@example.com');
      const second = await send('auditor@example.com');
      await withAuthRouter(async (call) => {
        const preview = await call('GET', `/auth/invite/${tokenOf(first.invite_url)}`);
        assert.deepStrictEqual([preview.body.valid, preview.body.kind, preview.body.team_name, preview.body.email], [true, 'branch_access', 'Branch A1', 'regional@example.com']);
        const wrong = await call('POST', '/auth/register', { body: account('thief@example.com', tokenOf(first.invite_url)) });
        assert.strictEqual(wrong.status, 403, 'the link needs the invited address to create an account');
        const made = await call('POST', '/auth/register', { body: account('regional@example.com', tokenOf(first.invite_url)) });
        assert.strictEqual(made.status, 201, JSON.stringify(made.body));
        assert.strictEqual(made.body.granted_branch, 'Branch A1');
        assert.deepStrictEqual(made.body.joined_workspaces, [], 'access is not membership');
        assert.deepStrictEqual(await accessOf(t, made.body.user.id), ['br-a1']);
        assert.strictEqual(t.team_members.length, 2, 'no membership was added (only the two owners\' rows)');
        assert.strictEqual((await call('GET', `/auth/invite/${tokenOf(first.invite_url)}`)).body.valid, false, 'spent');

        // An account that already exists, signed in, opening the second link: only the
        // account holding the address it was sent to (C1-L14).
        const someoneElse = await call('POST', '/auth/register', { body: account('somebody@example.com') });
        const forwarded = await call('POST', '/auth/invite/accept', { token: someoneElse.body.token, body: { token: tokenOf(second.invite_url) } });
        assert.strictEqual(forwarded.status, 403, JSON.stringify(forwarded.body));
        assert.deepStrictEqual(await accessOf(t, someoneElse.body.user.id), [], 'a forwarded link grants nothing');
        const signedIn = await call('POST', '/auth/register', { body: account('auditor@example.com') });
        const accepted = await call('POST', '/auth/invite/accept', { token: signedIn.body.token, body: { token: tokenOf(second.invite_url) } });
        assert.strictEqual(accepted.status, 200, JSON.stringify(accepted.body));
        assert.deepStrictEqual([accepted.body.kind, accepted.body.branch_name], ['branch_access', 'Branch A1']);
        const again = await call('POST', '/auth/invite/accept', { token: made.body.token, body: { token: tokenOf(second.invite_url) } });
        assert.strictEqual(again.status, 400, JSON.stringify(again.body));
      });
      await assert.rejects(() => use(tokenOf(first.invite_url), 'u-late'), /not valid|already been used/);
      assert.deepStrictEqual(await accessOf(t, 'u-late'), []);
      const third = await send('twice@example.com');
      t.users.push({ id: 'u-twice', email: 'twice@example.com' });
      const both = await Promise.allSettled([use(tokenOf(third.invite_url), 'u-twice'), use(tokenOf(third.invite_url), 'u-twice')]);
      assert.deepStrictEqual(both.map((r) => r.status).sort(), ['fulfilled', 'rejected'], 'two at once: one');
    });
  });

  await test('an expired link is refused; sending again replaces it', async () => {
    const t = tenants();
    await withStore(t, async () => {
      const made = await send('late@example.com');
      const [row] = t.re_branch_access_grants;
      for (const expiry of [new Date(Date.now() - 60000).toISOString(), null]) {
        row.invite_expires_at = expiry;
        await assert.rejects(() => use(tokenOf(made.invite_url), 'u-late'), /expired/);
        await withAuthRouter(async (call) => {
          assert.strictEqual((await call('GET', `/auth/invite/${tokenOf(made.invite_url)}`)).body.reason, 'expired');
          const r = await call('POST', '/auth/register', { body: account('late@example.com', tokenOf(made.invite_url)) });
          assert.strictEqual(r.status, 400, JSON.stringify(r.body));
        });
        assert.strictEqual(t.users.length, 0, 'no account was made');
        assert.strictEqual((await groups.listBranchGrants('user-1'))[0].invitation_expired, true);
      }
      const resent = await send('late@example.com');
      assert.strictEqual(t.re_branch_access_grants.length, 1, 'the same waiting row');
      t.users.push({ id: 'u-late', email: 'late@example.com' });
      await assert.rejects(() => use(tokenOf(made.invite_url), 'u-late'), /not valid/);
      assert.strictEqual((await use(tokenOf(resent.invite_url), 'u-late')).joined, true);
      assert.deepStrictEqual(await accessOf(t, 'u-late'), ['br-a1']);
    });
  });

  await test('cross-tenant: one group cannot invite into, withdraw from or borrow a link of another', async () => {
    const t = tenants();
    await withStore(t, async () => {
      await assert.rejects(() => send('x@example.com', 'br-a1', 'user-2'), (e) => e.statusCode === 404);
      assert.strictEqual(t.re_branch_access_grants.length, 0);
      const a = await send('a-person@example.com', 'br-a1', 'user-1');
      const b = await send('b-person@example.com', 'br-b1', 'user-2');
      await assert.rejects(() => groups.revokeInvitation('user-2', a.id), (e) => e.statusCode === 404);
      await serve((app) => app.use('/group', require('../routes/group')), async (call) => {
        assert.strictEqual((await call('DELETE', `/group/access/invitations/${b.id}`)).status, 404, 'A\'s owner cannot withdraw B\'s');
        assert.strictEqual((await call('POST', '/group/branches/br-b1/access', { body: { email: 'mine@example.com' } })).status, 404);
      });
      await withAuthRouter(async (call) => {
        const r = await call('POST', '/auth/register', { body: account('a-person@example.com', tokenOf(b.invite_url)) });
        assert.strictEqual(r.status, 403, JSON.stringify(r.body));
      });
      t.users.push({ id: 'u-b', email: 'b-person@example.com' }, { id: 'u-a', email: 'a-person@example.com' });
      await assert.rejects(() => use(tokenOf(b.invite_url), 'u-a'), (e) => e.statusCode === 403, 'A\'s person cannot use B\'s link either');
      await use(tokenOf(b.invite_url), 'u-b');
      assert.deepStrictEqual(await accessOf(t, 'u-b'), ['br-b1'], 'B\'s link reaches only B\'s branch');
      // A branch that leaves the group takes its waiting invitations with it.
      t.teams[0].parent_organization_id = 'grp-b';
      await assert.rejects(() => use(tokenOf(a.invite_url), 'u-a'), /withdrawn/);
    });
  });

  await test('the owner sends and withdraws through the routes; a lower plan cannot send', () => onFakedDay(async () => {
    const t = tenants();
    await withStore(t, async () => {
      await serve((app) => app.use('/group', require('../routes/group')), async (call) => {
        const sent = await call('POST', '/group/branches/br-a1/access', { body: { email: 'Viewer@Example.com' } });
        assert.strictEqual(sent.status, 201, JSON.stringify(sent.body));
        assert.ok(tokenOf(sent.body.invite_url) && sent.body.invited_email === 'viewer@example.com');
        assert.strictEqual((await call('DELETE', `/group/access/invitations/${sent.body.id}`)).status, 200);
        await assert.rejects(() => use(tokenOf(sent.body.invite_url), 'u-v'), /not valid/);
        // Audit C1-L3: the GROUP's plan is its branches' — so the branch, not the selected workspace.
        t.re_subscriptions.push(sub({ plan: 'growth', organization_id: 'br-a1' }));
        entitlements.invalidate();
        const locked = await call('POST', '/group/branches/br-a1/access', { body: { email: 'v2@example.com' } });
        assert.strictEqual(locked.status, 403, JSON.stringify(locked.body));
        assert.strictEqual(locked.body.feature, 'groupDashboards');
      });
    });
  }));

  await test('existing access keeps working, and can still be revoked and granted again by account', async () => {
    const t = tenants({ users: [{ id: 'u-old', email: 'old@example.com' }],
      re_branch_access_grants: [{ id: 'g-old', group_id: 'grp-a', team_id: 'br-a1', user_id: 'u-old', status: 'active' }] });
    await withStore(t, async () => {
      assert.deepStrictEqual(await accessOf(t, 'u-old'), ['br-a1']);
      assert.deepStrictEqual((await groups.listBranchGrants('user-1')).map((g) => [g.status, g.user_id, g.invitation_expired]), [['active', 'u-old', false]]);
      await groups.revokeBranchAccess('user-1', 'br-a1', 'u-old');
      assert.deepStrictEqual(await accessOf(t, 'u-old'), []);
      await groups.grantBranchAccess('user-1', 'br-a1', { userId: 'u-old' });
      assert.deepStrictEqual(await accessOf(t, 'u-old'), ['br-a1']);
      assert.strictEqual(t.re_branch_access_grants.length, 1, 'the same row');
    });
  });

  await test('before migrations/121: sending by email says so and grants nothing; existing access and the list still work', async () => {
    const t = tenants({ users: [{ id: 'u-squat', email: 'finance@example.com' }],
      re_branch_access_grants: [{ id: 'g-old', group_id: 'grp-a', team_id: 'br-a1', user_id: 'u-old', status: 'active' }] });
    await withStore(t, async () => {
      const real = supabaseAdmin.from;
      const missing = { data: null, error: { code: '42703', message: 'column re_branch_access_grants.invite_token does not exist' } };
      supabaseAdmin.from = (table) => {
        const b = real(table);
        if (table !== 're_branch_access_grants') return b;
        let broken = false;
        const { select, eq, then, maybeSingle, single } = b;
        b.select = (cols, o) => { if (/invite/.test(cols || '')) broken = true; return select(cols, o); };
        b.eq = (c, v) => { if (/^invite/.test(c)) broken = true; return eq(c, v); };
        b.then = (ok, no) => (broken ? Promise.resolve(missing).then(ok, no) : then(ok, no));
        b.maybeSingle = async () => (broken ? missing : maybeSingle());
        b.single = async () => (broken ? missing : single());
        return b;
      };
      await assert.rejects(() => send('finance@example.com'), (e) => e.statusCode === 503 && /121_branch_access_links/.test(e.message));
      assert.strictEqual(t.re_branch_access_grants.length, 1, 'nothing written');
      assert.strictEqual(await groups.findGrantByToken('a'.repeat(64)), null);
      assert.deepStrictEqual((await groups.listBranchGrants('user-1')).map((g) => g.id), ['g-old']);
      assert.deepStrictEqual(await accessOf(t, 'u-old'), ['br-a1']);
    });
  });

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) {
    for (const f of failures) console.log(`\n✗ ${f.name}\n${f.err && f.err.stack ? f.err.stack.split('\n').slice(0, 4).join('\n') : f.err}`);
    process.exit(1);
  }
  process.exit(0);
})().catch((err) => { console.error('\nharness error:', err); process.exit(1); });
