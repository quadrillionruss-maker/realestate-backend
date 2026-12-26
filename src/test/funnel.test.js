// funnel.test.js — Sales Velocity Intelligence, batch A (migrations/113 and 116).
//
// Offline: no network, no database. What needs a real Postgres (the triggers, the
// privileges, the erasure and move functions) is in schema.test.js, sections "113" and "116".
//
//     npm run test:funnel
//
// A separate file from logic.test.js on purpose: that file is large and shared, and this
// feature's rules read better in one place.

require('./support/testEnv').apply(); // a production SUPABASE_URL stops the run; anything else is forced local (item 8)
process.env.SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || 'test-service-role-key';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-at-least-thirty-two-characters-long';
process.env.RE_DISABLE_CRON = 'true';
process.env.CREDENTIALS_ENCRYPTION_KEY = process.env.CREDENTIALS_ENCRYPTION_KEY
  || 'df5730e8398de01582d884020f9522a777190b5e3d4904a8bad5217687c47d9f';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const cfg = require('../config/salesFunnel');
const inquiry = require('../services/inquiryService');
const rules = require('../services/funnelRules');
const perms = require('../services/permissions');
const { supabaseAdmin, supabaseRaw } = require('../middleware/orgContext');
// These tests are about matching an inquirer to a buyer, not about plans. Creating a person is
// gated by the buyer limit (services/entitlements.js), which would read re_subscriptions from
// the one-table stand-in below; a workspace with no subscription is a pilot, so the gate is a
// pass. The gate itself is tested in plans.test.js.
require('../services/entitlements').assertCanAdd = async () => ({ allowed: true });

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

// A stand-in for supabaseAdmin.from(): every chained call returns the chain, awaiting it
// answers { data, error } for that table.
function fakeFrom(byTable) {
  return (table) => {
    const answer = byTable[table] || { data: null, error: null };
    const chain = new Proxy(function () {}, {
      get(_t, prop) {
        if (prop === 'then') return (resolve) => resolve(typeof answer === 'function' ? answer() : answer);
        return () => chain;
      },
      apply() { return chain; },
    });
    return chain;
  };
}
async function withFake(byTable, fn) {
  const originals = [supabaseAdmin.from, supabaseRaw.from];
  supabaseAdmin.from = fakeFrom(byTable);
  supabaseRaw.from = fakeFrom(byTable);
  try { return await fn(); } finally { [supabaseAdmin.from, supabaseRaw.from] = originals; }
}

const NOW = new Date('2026-12-10T10:00:00Z');   // 11:00 in Lagos, a Thursday
const STAGES = inquiry.resolveStageConfig(null);
const stagesWith = (stored) => inquiry.resolveStageConfig(stored);

(async () => {
  section('Dating a stage — a Lagos day, never the future, at most 30 days back');

  await test('no date means now', () => {
    assert.strictEqual(inquiry.resolveEnteredAt(undefined, { now: NOW }).at.getTime(), NOW.getTime());
    assert.strictEqual(inquiry.resolveEnteredAt('', { now: NOW }).at.getTime(), NOW.getTime());
  });
  await test('today as a bare date means now; an earlier bare date is noon that Lagos day', () => {
    assert.strictEqual(inquiry.resolveEnteredAt('2026-12-10', { now: NOW }).at.getTime(), NOW.getTime());
    // noon Lagos (UTC+1) on the 5th is 11:00 UTC
    assert.strictEqual(inquiry.resolveEnteredAt('2026-12-05', { now: NOW }).at.toISOString(), '2026-12-05T11:00:00.000Z');
  });
  await test('a future date is refused', () => {
    assert.ok(inquiry.resolveEnteredAt('2026-12-11', { now: NOW }).error);
    assert.ok(inquiry.resolveEnteredAt('2026-12-10T11:00:00Z', { now: NOW }).error);
  });
  await test('30 days back is allowed, 31 is not', () => {
    assert.ok(inquiry.resolveEnteredAt('2026-11-10', { now: NOW }).at);
    assert.ok(inquiry.resolveEnteredAt('2026-11-09', { now: NOW }).error);
  });
  await test('not before the previous stage', () => {
    const minAt = '2026-12-08T12:00:00Z';
    assert.ok(inquiry.resolveEnteredAt('2026-12-07', { now: NOW, minAt }).error);
    assert.ok(inquiry.resolveEnteredAt('2026-12-09', { now: NOW, minAt }).at);
  });
  await test('garbage is refused, not guessed at', () => {
    assert.ok(inquiry.resolveEnteredAt('last tuesday', { now: NOW }).error);
    assert.ok(inquiry.resolveEnteredAt(12345, { now: NOW }).error);
    assert.ok(inquiry.resolveEnteredAt({}, { now: NOW }).error);
  });

  section('Moving between stages — forward only, no skipping a stage that is switched on');

  await test('qualified then inspection, in order', () => {
    assert.ok(inquiry.canEnterStage('qualified', ['inquiry'], STAGES).ok);
    assert.ok(inquiry.canEnterStage('inspection', ['inquiry', 'qualified'], STAGES).ok);
  });
  await test('inspection cannot skip qualified while qualified is on', () => {
    assert.match(inquiry.canEnterStage('inspection', ['inquiry'], STAGES).error, /Record "Qualified" first/);
  });
  await test('with qualified switched off, inspection follows inquiry directly', () => {
    const s = stagesWith({ disabled: ['qualified'] });
    assert.ok(inquiry.canEnterStage('inspection', ['inquiry'], s).ok);
    assert.match(inquiry.canEnterStage('qualified', ['inquiry'], s).error, /switched off/);
  });
  await test('never backwards, never twice, never after lost', () => {
    assert.match(inquiry.canEnterStage('qualified', ['inquiry', 'qualified', 'inspection'], STAGES).error, /already|forward/);
    assert.match(inquiry.canEnterStage('qualified', ['inquiry', 'qualified'], STAGES).error, /already at/);
    assert.match(inquiry.canEnterStage('qualified', ['inquiry', 'lost'], STAGES).error, /lost/);
  });
  await test('the derived stages and the first stage cannot be typed in', () => {
    for (const key of ['inquiry', 'reservation', 'initial_payment', 'completed', 'nonsense']) {
      assert.ok(inquiry.canEnterStage(key, ['inquiry'], STAGES).error, key);
    }
  });

  section('Where an inquiry has got to — read from the reservation, never stored');

  await test('a live off-plan reservation is "reservation"; a completed one "completed"', () => {
    const inq = { current_stage: 'inspection' };
    assert.deepStrictEqual(inquiry.positionOf(inq, []), { stage: 'inspection', converted: false });
    assert.deepStrictEqual(inquiry.positionOf(inq, [{ status: 'active', property_type: 'off_plan' }]), { stage: 'reservation', converted: true });
    assert.deepStrictEqual(inquiry.positionOf(inq, [{ status: 'completed', property_type: 'outright' }]), { stage: 'completed', converted: true });
  });
  await test('a cancelled reservation and a rental are not a sale', () => {
    const inq = { current_stage: 'qualified' };
    assert.strictEqual(inquiry.positionOf(inq, [{ status: 'cancelled', property_type: 'off_plan' }]).converted, false);
    assert.strictEqual(inquiry.positionOf(inq, [{ status: 'completed', property_type: 'rental' }]).converted, false);
  });
  await test('the three derived stages are never in the recorded list or the stage-event CHECK', () => {
    assert.deepStrictEqual(cfg.RECORDED_STAGE_KEYS, ['inquiry', 'qualified', 'inspection']);
    assert.deepStrictEqual(cfg.EVENT_KEYS, ['inquiry', 'qualified', 'inspection', 'lost']);
  });

  section('Stage names and switching stages off');

  await test('defaults, a rename, a switch-off', () => {
    assert.deepStrictEqual(STAGES.map((s) => s.key), cfg.STAGE_KEYS);
    const s = stagesWith({ labels: { qualified: 'Interested' }, disabled: ['inspection'] });
    assert.strictEqual(s.find((x) => x.key === 'qualified').label, 'Interested');
    assert.strictEqual(s.find((x) => x.key === 'qualified').default_label, 'Qualified');
    assert.strictEqual(s.find((x) => x.key === 'inspection').enabled, false);
  });
  await test('a malformed stored value can only fall back to the defaults', () => {
    for (const stored of [null, 'x', 5, { labels: 'x', disabled: 'y' }, { labels: { inquiry: 7, qualified: 'x'.repeat(200) }, disabled: ['inquiry', 'reservation'] }]) {
      const s = stagesWith(stored);
      assert.ok(s.every((x) => x.label === x.default_label), JSON.stringify(stored));
      assert.ok(s.every((x) => x.enabled), 'a non-optional stage can never be switched off');
    }
  });
  await test('input validation: unknown stage, duplicate name, non-optional switch-off, long label', () => {
    assert.throws(() => inquiry.validateStageConfigInput({ labels: { nope: 'x' } }), /Unknown stage/);
    assert.throws(() => inquiry.validateStageConfigInput({ labels: { qualified: 'Inspection' } }), /Two stages/);
    assert.throws(() => inquiry.validateStageConfigInput({ disabled: ['inquiry'] }), /optional/);
    assert.throws(() => inquiry.validateStageConfigInput({ disabled: ['reservation'] }), /optional/);
    assert.throws(() => inquiry.validateStageConfigInput({ labels: { qualified: 'x'.repeat(41) } }), /at most 40/);
    assert.throws(() => inquiry.validateStageConfigInput({ disabled: 'inspection' }), /list/);
  });
  await test('input validation strips markup characters and control characters', () => {
    const out = inquiry.validateStageConfigInput({ labels: { qualified: '<b>Hot</b>\u0007 lead' } });
    assert.ok(!/[<>\u0007]/.test(out.labels.qualified), out.labels.qualified);
  });

  section('NDPR — a prospect nobody has touched');

  await test('retentionCutoff counts back the configured months', () => {
    assert.strictEqual(inquiry.retentionCutoff(new Date('2026-12-10T00:00:00Z'), 24).toISOString(), '2024-12-10T00:00:00.000Z');
  });
  await test('quiet means EVERYTHING is older than the cutoff, not just the inquiry', () => {
    const cutoff = new Date('2025-01-01T00:00:00Z');
    const base = { inquiries: [{ last_stage_at: '2024-06-01T00:00:00Z' }], lastActivityAt: '2024-07-01T00:00:00Z', customerCreatedAt: '2024-05-01T00:00:00Z' };
    assert.strictEqual(inquiry.isProspectQuiet(base, cutoff), true);
    assert.strictEqual(inquiry.isProspectQuiet({ ...base, lastActivityAt: '2025-03-01T00:00:00Z' }, cutoff), false, 'a recent call');
    assert.strictEqual(inquiry.isProspectQuiet({ ...base, inquiries: [...base.inquiries, { last_stage_at: '2025-02-01T00:00:00Z' }] }, cutoff), false, 'a second, recent inquiry');
    assert.strictEqual(inquiry.isProspectQuiet({ ...base, customerCreatedAt: '2025-02-01T00:00:00Z' }, cutoff), false, 'a recently created person');
    assert.strictEqual(inquiry.isProspectQuiet({ inquiries: [] }, cutoff), false, 'no dates at all is not "quiet"');
  });
  await test('retention filing is off at 0 months and never deletes', async () => {
    const r = await inquiry.fileRetentionReviews('org', { months: 0 });
    assert.deepStrictEqual(r, { filed: 0, considered: 0, skipped: 'off' });
    const src = read('src/services/inquiryService.js');
    const body = src.slice(src.indexOf('async function fileRetentionReviews'), src.indexOf('async function hasClosedLostInquiry'));
    assert.ok(!/\.delete\(/.test(body), 'filing a review request must not delete');
    assert.ok(/prospect_retention/.test(body));
  });
  await test('the retention months default is 24 and is labelled a placeholder', () => {
    assert.strictEqual(cfg.DEFAULT_PROSPECT_RETENTION_MONTHS, 24);
    assert.match(read('.env.example'), /PROSPECT_RETENTION_MONTHS=24/);
    assert.match(read('.env.example'), /legal advice/i);
  });

  section('Who may do what');

  const matrix = {
    'inquiries.read': { owner: 1, sales_director: 1, sales_rep: 1, collections: 0, documentation: 0 },
    'inquiries.write': { owner: 1, sales_director: 1, sales_rep: 1, collections: 0, documentation: 0 },
    'inquiries.assign': { owner: 1, sales_director: 1, sales_rep: 0, collections: 0, documentation: 0 },
    'funnel.configure': { owner: 1, sales_director: 1, sales_rep: 0, collections: 0, documentation: 0 },
    'erasure.request': { owner: 1, sales_director: 1, sales_rep: 1, collections: 0, documentation: 0 },
  };
  await test('the role matrix: Collections and Documentation have no access to the funnel', () => {
    for (const [action, roles] of Object.entries(matrix)) {
      for (const [role, allowed] of Object.entries(roles)) {
        assert.strictEqual(perms.canAccess(role, action), Boolean(allowed), `${role} / ${action}`);
      }
    }
  });
  await test('requesting erasure is not reviewing it: erasure.review stays owner-only', () => {
    assert.strictEqual(perms.canAccess('owner', 'erasure.review'), true);
    for (const role of ['sales_director', 'sales_rep', 'collections', 'documentation']) {
      assert.strictEqual(perms.canAccess(role, 'erasure.review'), false, role);
    }
  });
  await test('a branch manager reads inquiries and may request erasure; writing follows the Sales toggle; configuring is never theirs', () => {
    const can = (toggles, action) => perms.canAccess('branch_manager', action, toggles);
    assert.strictEqual(can({}, 'inquiries.read'), true);
    assert.strictEqual(can({}, 'erasure.request'), true);
    assert.strictEqual(can({ sales: true }, 'inquiries.write'), true);
    assert.strictEqual(can({ sales: true }, 'inquiries.assign'), true);
    assert.strictEqual(can({ sales: false }, 'inquiries.write'), false);
    assert.strictEqual(can({ sales: false }, 'inquiries.assign'), false);
    for (const toggles of [{}, { sales: true, collections: true, inventory: true, documents: true, reporting: true, commissions: true, corrections: true, escrow: true }]) {
      assert.strictEqual(can(toggles, 'funnel.configure'), false);
    }
    assert.ok(perms.BRANCH_MANAGER_NEVER.has ? perms.BRANCH_MANAGER_NEVER.has('funnel.configure') : perms.BRANCH_MANAGER_NEVER.includes('funnel.configure'));
  });
  await test('every route in routes/inquiries.js is behind a permission', () => {
    const src = read('src/routes/inquiries.js');
    const routes = src.match(/router\.(get|post|put|patch)\(/g) || [];
    assert.strictEqual(routes.length, 10);
    const guarded = src.match(/router\.(get|post|put|patch)\('[^']*', requirePermission\('(inquiries\.(read|write)|funnel\.configure)'\)/g) || [];
    assert.strictEqual(guarded.length, routes.length, 'every route names its permission');
    assert.ok(/router\.put\('\/config', requirePermission\('funnel\.configure'\)/.test(src));
  });
  await test('the router is mounted', () => {
    assert.match(read('src/routes/index.js'), /\/inquiries/);
  });

  section('The configuration and the migration say the same thing');

  const sql = read('migrations/113_sales_funnel_foundation.sql');
  const listIn = (re) => {
    const m = sql.match(re);
    assert.ok(m, `not found in migration: ${re}`);
    return [...m[1].matchAll(/'([a-z_]+)'/g)].map((x) => x[1]);
  };
  await test('sources, loss reasons, objections and void reasons match their CHECK lists', () => {
    // The sources list was replaced by 116 (it added "Phone call").
    const later = read('migrations/116_sales_funnel_decisions.sql').match(/check \(source is null or source in \(([^)]*)\)/);
    assert.deepStrictEqual([...later[1].matchAll(/'([a-z_]+)'/g)].map((x) => x[1]), cfg.SOURCE_VALUES);
    assert.deepStrictEqual(listIn(/loss_reason text check \(loss_reason is null or loss_reason in \(([^)]*)\)/), cfg.LOSS_REASON_VALUES);
    assert.deepStrictEqual(listIn(/objection text check \(objection is null or objection in \(([^)]*)\)/), cfg.OBJECTION_VALUES);
    assert.deepStrictEqual(listIn(/void_reason text check \(void_reason is null or void_reason in \(([^)]*)\)/), cfg.VOID_REASON_VALUES);
    assert.deepStrictEqual(listIn(/stage_key text not null check \(stage_key in \(([^)]*)\)/), cfg.EVENT_KEYS);
    assert.deepStrictEqual(listIn(/source text not null default 'staff' check \(source in \(([^)]*)\)/), cfg.EVENT_SOURCES);
  });
  await test('no free text lives on an inquiry or a stage event', () => {
    const tables = sql.match(/create table if not exists re_inquir[\s\S]*?\n\);/g) || [];
    assert.strictEqual(tables.length, 2);
    for (const t of tables) assert.ok(!/\b(notes?|comment|description|reason_text)\b\s+text/i.test(t), t.slice(0, 60));
  });
  await test('the notice attestation sentence is the one the form shows', () => {
    assert.ok(cfg.NOTICE_ATTESTATION.length > 20);
    assert.ok(/notice_given_at timestamptz not null/.test(sql));
  });

  section('The Sales Agent stops messaging someone whose inquiry is closed lost');

  const dealManager = require('../services/dealManager');
  const lostRows = { re_inquiries: { data: [{ status: 'lost' }], error: null } };
  await test('a prospect whose only inquiries are lost is refused, with that reason', async () => {
    await withFake(lostRows, async () => {
      const r = await dealManager.clearance('org', { id: 'c1', phone: '2348030000000' }, 'sales_welcome', [], { prospect: true });
      assert.deepStrictEqual(r, { allowed: false, reason: 'inquiry_closed_lost' });
    });
  });
  await test('hasClosedLostInquiry: lost only counts when no inquiry is still open, and a missing table means no', async () => {
    await withFake(lostRows, async () => assert.strictEqual(await inquiry.hasClosedLostInquiry('org', 'c1'), true));
    await withFake({ re_inquiries: { data: [{ status: 'lost' }, { status: 'open' }], error: null } },
      async () => assert.strictEqual(await inquiry.hasClosedLostInquiry('org', 'c1'), false));
    await withFake({ re_inquiries: { data: [], error: null } },
      async () => assert.strictEqual(await inquiry.hasClosedLostInquiry('org', 'c1'), false));
    await withFake({ re_inquiries: { data: null, error: { code: 'PGRST205', message: 'no table' } } },
      async () => assert.strictEqual(await inquiry.hasClosedLostInquiry('org', 'c1'), false));
  });
  await test('without prospect:true (collections and every other agent) a lost inquiry changes nothing', async () => {
    await withFake(lostRows, async () => {
      const r = await dealManager.clearance('org', { id: 'c1', phone: '2348030000000' }, 'collections_x', []);
      assert.notStrictEqual(r.reason, 'inquiry_closed_lost');
    });
  });
  await test('the opt-out check still comes first, and the Sales Agent is the only caller that passes prospect', () => {
    const dm = read('src/services/dealManager.js');
    assert.ok(dm.indexOf("reason: 'opted_out'") < dm.indexOf("reason: 'inquiry_closed_lost'"));
    assert.match(read('src/services/salesAgent.js'), /prospect: true/);
    for (const f of ['collectionsAgent', 'documentAgent', 'financeAgent', 'marketIntelAgent']) {
      assert.ok(!/prospect: true/.test(read(`src/services/${f}.js`)), f);
    }
  });

  section('Linking a reservation to its inquiry');

  const req = { orgId: 'org', userId: 'u1', orgRole: 'owner' };
  await test('"not from an inquiry" (null) links nothing and asks the database nothing', async () => {
    const r = await withFake({}, () => inquiry.resolveInquiryForReservation(req, { customerId: 'c', projectId: 'p', requested: null }));
    assert.deepStrictEqual(r, { inquiryId: null, auto: false });
  });
  await test('auto-link only when exactly one open inquiry fits', async () => {
    const one = { re_inquiries: { data: [{ id: 'i1', project_id: 'p' }], error: null } };
    const two = { re_inquiries: { data: [{ id: 'i1', project_id: 'p' }, { id: 'i2', project_id: null }], error: null } };
    const other = { re_inquiries: { data: [{ id: 'i1', project_id: 'other' }], error: null } };
    assert.deepStrictEqual(await withFake(one, () => inquiry.resolveInquiryForReservation(req, { customerId: 'c', projectId: 'p' })), { inquiryId: 'i1', auto: true });
    assert.deepStrictEqual(await withFake(two, () => inquiry.resolveInquiryForReservation(req, { customerId: 'c', projectId: 'p' })), { inquiryId: null, auto: false }, 'two fit: ambiguous, so no guess');
    assert.deepStrictEqual(await withFake(other, () => inquiry.resolveInquiryForReservation(req, { customerId: 'c', projectId: 'p' })), { inquiryId: null, auto: false }, 'a different project does not fit');
  });
  await test('a reservation still works with no migration (the lookup fails quietly)', async () => {
    const r = await withFake({ re_inquiries: { data: null, error: { code: '42P01', message: 'x' } } },
      () => inquiry.resolveInquiryForReservation(req, { customerId: 'c', projectId: 'p' }));
    assert.deepStrictEqual(r, { inquiryId: null, auto: false });
  });
  await test('an explicit id must be a UUID, belong to this buyer, and not be lost or voided', async () => {
    await assert.rejects(() => inquiry.resolveInquiryForReservation(req, { customerId: 'c', projectId: null, requested: 'not-a-uuid' }), /valid id/);
    const id = '11111111-1111-4111-8111-111111111111';
    const row = (extra) => ({ re_inquiries: { data: { id, customer_id: 'c', voided_at: null, status: 'open', ...extra }, error: null } });
    assert.deepStrictEqual(await withFake(row({}), () => inquiry.resolveInquiryForReservation(req, { customerId: 'c', projectId: null, requested: id })), { inquiryId: id, auto: false });
    await assert.rejects(() => withFake(row({ customer_id: 'someone-else' }), () => inquiry.resolveInquiryForReservation(req, { customerId: 'c', projectId: null, requested: id })), /not found/);
    await assert.rejects(() => withFake(row({ status: 'lost' }), () => inquiry.resolveInquiryForReservation(req, { customerId: 'c', projectId: null, requested: id })), /lost/);
    await assert.rejects(() => withFake(row({ voided_at: '2026-01-01' }), () => inquiry.resolveInquiryForReservation(req, { customerId: 'c', projectId: null, requested: id })), /voided/);
  });
  await test('the reservation route resolves the link BEFORE it claims the unit, and a rental never auto-links', () => {
    const src = read('src/routes/reservations.js');
    assert.ok(src.indexOf('resolveInquiryForReservation') < src.indexOf(".update({ status: 'reserved' })"));
    assert.match(src, /property_type === 'rental' && requestedInquiry === undefined/);
    assert.match(src, /\.\.\.\(inquiryLink\.inquiryId \? \{ inquiry_id: inquiryLink\.inquiryId \} : \{\}\)/);
  });
  await test('a bulk import marks its reservations as imported, and retries without the marker before migration 113', () => {
    const src = read('src/routes/imports.js');
    assert.match(src, /created_via: 'import'/);
    assert.match(src, /42703/);
    assert.match(src, /PGRST204/);
  });

  section('Reading inquiries — the scope filter must hand back a query, not run it');

  const row = {
    id: '22222222-2222-4222-8222-222222222222', customer_id: 'c', status: 'open', current_stage: 'qualified',
    source: 'referral', inquired_at: '2026-12-01T10:00:00Z', last_stage_at: '2026-12-02T10:00:00Z',
    re_customers: { id: 'c', full_name: 'Ada', phone: '2348030000000', email: null },
    re_projects: { id: 'p', name: 'Palm Court' }, re_sales_reps: null,
  };
  const reads = {
    re_inquiries: { data: [row], error: null, count: 1 },
    re_reservations: { data: [], error: null },
    re_sales_reps: { data: [{ id: 'rep-1' }], error: null },
    re_inquiry_stage_events: { data: [], error: null },
  };
  // A Supabase builder is a thenable. An async function that returns one runs the query and
  // returns its RESPONSE; list() and loadScoped() then died on "query.maybeSingle is not a function"
  // for every role. This is the regression guard.
  for (const role of ['owner', 'sales_rep']) {
    await test(`list() returns the inquiries for a ${role}`, async () => {
      const out = await withFake(reads, () => inquiry.list({ orgId: 'org', userId: 'u1', orgRole: role }, { status: 'open' }));
      assert.strictEqual(out.total, 1);
      assert.strictEqual(out.inquiries[0].customer.full_name, 'Ada');
      assert.strictEqual(out.inquiries[0].position.stage, 'qualified');
    });
    await test(`detail() returns one inquiry for a ${role}`, async () => {
      const out = await withFake({ ...reads, re_inquiries: { data: row, error: null } },
        () => inquiry.detail({ orgId: 'org', userId: 'u1', orgRole: role }, row.id));
      assert.strictEqual(out.id, row.id);
    });
  }
  await test('detail() answers 404 for an inquiry the caller cannot see', async () => {
    await assert.rejects(() => withFake({ ...reads, re_inquiries: { data: null, error: null } },
      () => inquiry.detail({ orgId: 'org', userId: 'u1', orgRole: 'sales_rep' }, row.id)), (e) => e.statusCode === 404);
  });
  await test('a Sales Executive\'s scope is by rep row or by who logged it, never sales_rep_id = userId', () => {
    const src = read('src/services/inquiryService.js');
    const scope = src.slice(src.indexOf('async function scopeFor'), src.indexOf('const applyScope'));
    assert.match(scope, /salesRepIdsFor\(req\)/);
    assert.match(scope, /created_by_user_id\.eq/);
    assert.match(scope, /assigned_rep_id\.in/);
    assert.ok(!/assigned_rep_id\.eq\.\$\{req\.userId\}/.test(scope));
  });

  section('Matching an inquirer to an existing buyer — only on an equal normalised number, only in this workspace');

  // A small in-memory stand-in for the one table resolveCustomer touches. It applies eq()
  // filters for real, so "matched on equal phone_e164 in the same workspace" is exercised,
  // not assumed. The database trigger that derives phone_e164 is not simulated: the service
  // sends the derived columns itself (phoneState.columnsFor), which is what is asserted.
  function memoryCustomers(seed = []) {
    const rows = seed.map((r, i) => ({ created_at: `2026-01-0${i + 1}T00:00:00Z`, anonymised_at: null, erasure_partial_at: null, created_by_user_id: 'u-other', ...r }));
    const inserted = [];
    const from = (table) => {
      assert.strictEqual(table, 're_customers');
      const filters = [];
      let insertRow = null;
      let sort = null;
      let max = Infinity;
      const run = () => {
        if (insertRow) {
          const row = { id: `new-${rows.length + 1}`, created_at: '2026-06-01T00:00:00Z', anonymised_at: null, erasure_partial_at: null, ...insertRow };
          rows.push(row); inserted.push(row);
          return { data: row, error: null };
        }
        let out = rows.filter((r) => filters.every(([c, v]) => r[c] === v));
        if (sort) out = out.sort((a, b) => (a[sort] < b[sort] ? -1 : 1));
        return { data: out.slice(0, max), error: null };
      };
      const chain = new Proxy({}, {
        get(_t, prop) {
          if (prop === 'then') return (resolve) => resolve(run());
          if (prop === 'eq') return (c, v) => { filters.push([c, v]); return chain; };
          if (prop === 'order') return (c) => { sort = c; return chain; };
          if (prop === 'limit') return (n) => { max = n; return chain; };
          if (prop === 'insert') return (row) => { insertRow = row; return chain; };
          if (prop === 'single' || prop === 'maybeSingle') return async () => { const r = run(); return Array.isArray(r.data) ? { data: r.data[0] || null, error: null } : r; };
          return () => chain;   // select, is, in …
        },
      });
      return chain;
    };
    return { from, rows, inserted };
  }
  async function withCustomers(db, fn) {
    const originals = [supabaseAdmin.from, supabaseRaw.from];
    supabaseAdmin.from = db.from; supabaseRaw.from = db.from;
    try { return await fn(); } finally { [supabaseAdmin.from, supabaseRaw.from] = originals; }
  }
  const phoneState = require('../utils/phoneState');
  const ORG_A = 'org-a';
  const ORG_B = 'org-b';
  const owner = { orgId: ORG_A, userId: 'u-owner', orgRole: 'owner' };
  const person = (phone, name = 'Walk In') => ({ new_customer: { full_name: name, phone }, source: 'walk_in' });
  const ngA = { id: 'c-ng', organization_id: ORG_A, full_name: 'Ada Nigeria', phone: '0803 123 4567', phone_e164: '+2348031234567', phone_status: 'valid_ng' };

  await test('"0803 123 4567" and "+234 803 123 4567" are the same person', async () => {
    const db = memoryCustomers([ngA]);
    for (const spelling of ['+234 803 123 4567', '2348031234567', '08031234567', '+2348031234567']) {
      const r = await withCustomers(db, () => inquiry.resolveCustomer(owner, person(spelling)));
      assert.strictEqual(r.customer.id, 'c-ng', spelling);
      assert.strictEqual(r.created, false, spelling);
    }
    assert.strictEqual(db.inserted.length, 0, 'nobody was created');
  });
  await test('a +44 number and a Nigerian number that share ten digits are different people', async () => {
    const db = memoryCustomers([ngA]);
    const intl = '+44 8031234567';                   // …8031234567: the same last ten digits as 0803 123 4567
    assert.strictEqual(intl.replace(/\D/g, '').slice(-10), '8031234567');
    const r = await withCustomers(db, () => inquiry.resolveCustomer(owner, person(intl, 'Alice London')));
    assert.strictEqual(r.created, true);
    assert.notStrictEqual(r.customer.id, 'c-ng');
    assert.strictEqual(db.inserted[0].phone_e164, '+448031234567');
    assert.strictEqual(db.inserted[0].phone_status, 'international_unverified');
    // and the other way round
    const db2 = memoryCustomers([{ id: 'c-uk', organization_id: ORG_A, full_name: 'Alice London', phone: intl, phone_e164: '+448031234567', phone_status: 'international_unverified' }]);
    const r2 = await withCustomers(db2, () => inquiry.resolveCustomer(owner, person('08031234567')));
    assert.strictEqual(r2.created, true);
    assert.strictEqual(db2.inserted[0].phone_e164, '+2348031234567');
  });
  await test('matching never crosses workspaces', async () => {
    const inB = { ...ngA, id: 'c-b', organization_id: ORG_B };
    const db = memoryCustomers([inB]);
    const r = await withCustomers(db, () => inquiry.resolveCustomer(owner, person('08031234567')));
    assert.strictEqual(r.created, true);
    assert.notStrictEqual(r.customer.id, 'c-b');
    assert.strictEqual(db.inserted[0].organization_id, ORG_A);
  });
  await test('an invalid number is saved as typed with status "invalid", and is never matched — not even to itself', async () => {
    const db = memoryCustomers([]);
    const first = await withCustomers(db, () => inquiry.resolveCustomer(owner, person('12345', 'Short Number')));
    const second = await withCustomers(db, () => inquiry.resolveCustomer(owner, person('12345', 'Short Number')));
    assert.strictEqual(first.created, true);
    assert.strictEqual(second.created, true);
    assert.notStrictEqual(first.customer.id, second.customer.id);
    assert.strictEqual(first.phoneStatus, 'invalid');
    assert.strictEqual(db.inserted[0].phone, '12345', 'kept exactly as typed');
    assert.strictEqual(db.inserted[0].phone_e164, null);
    assert.strictEqual(db.inserted[0].phone_status, 'invalid');
  });
  await test('an invalid number is not matched to a buyer whose stored digits happen to resemble it', async () => {
    const db = memoryCustomers([{ id: 'c-x', organization_id: ORG_A, full_name: 'Stored', phone: '8031234567', phone_e164: null, phone_status: 'invalid' }]);
    const r = await withCustomers(db, () => inquiry.resolveCustomer(owner, person('8031234567')));
    assert.strictEqual(r.created, true);
  });
  await test('the number is stored exactly as entered, with the normal form and status beside it', async () => {
    const db = memoryCustomers([]);
    await withCustomers(db, () => inquiry.resolveCustomer(owner, person('0803 123 4567')));
    const row = db.inserted[0];
    assert.strictEqual(row.phone, '0803 123 4567');
    assert.deepStrictEqual({ e: row.phone_e164, s: row.phone_status }, { e: '+2348031234567', s: 'valid_ng' });
    assert.deepStrictEqual({ e: row.phone_e164, s: row.phone_status }, { e: phoneState.columnsFor('0803 123 4567').phone_e164, s: phoneState.columnsFor('0803 123 4567').phone_status });
  });
  await test('a blank number is still refused', async () => {
    await assert.rejects(() => withCustomers(memoryCustomers([]), () => inquiry.resolveCustomer(owner, person('   '))), (e) => e.statusCode === 400);
  });
  await test('an erased buyer (no stored number) is never matched back to', async () => {
    const erased = { id: 'c-erased', organization_id: ORG_A, full_name: 'Erased buyer', phone: null, phone_e164: null, phone_status: null, anonymised_at: '2026-01-01' };
    const r = await withCustomers(memoryCustomers([erased]), () => inquiry.resolveCustomer(owner, person('08031234567')));
    assert.strictEqual(r.created, true);
  });
  await test('two buyers on one number: the oldest is matched; a Sales Executive gets their own first', async () => {
    const older = { ...ngA, id: 'c-old', created_by_user_id: 'u-other' };
    const newer = { ...ngA, id: 'c-new', created_by_user_id: 'u-rep' };
    assert.strictEqual((await withCustomers(memoryCustomers([older, newer]), () => inquiry.resolveCustomer(owner, person('08031234567')))).customer.id, 'c-old');
    const rep = { orgId: ORG_A, userId: 'u-rep', orgRole: 'sales_rep' };
    assert.strictEqual((await withCustomers(memoryCustomers([older, newer]), () => inquiry.resolveCustomer(rep, person('08031234567')))).customer.id, 'c-new');
  });
  await test('a Sales Executive cannot attach an inquiry to someone else\'s buyer by typing their number', async () => {
    const rep = { orgId: ORG_A, userId: 'u-rep', orgRole: 'sales_rep' };
    await assert.rejects(() => withCustomers(memoryCustomers([ngA]), () => inquiry.resolveCustomer(rep, person('+234 803 123 4567'))), (e) => e.statusCode === 409 && e.code === 'PHONE_EXISTS');
  });
  await test('before migration 114 the lookup says so (503) instead of falling back to loose matching', async () => {
    const original = supabaseAdmin.from;
    supabaseAdmin.from = fakeFrom({ re_customers: { data: null, error: { code: '42703', message: 'column phone_e164 does not exist' } } });
    try {
      await assert.rejects(() => inquiry.resolveCustomer(owner, person('08031234567')), (e) => e.statusCode === 503 && /114_phone_normalisation/.test(e.message));
    } finally { supabaseAdmin.from = original; }
  });
  await test('the old loose matching is gone from the service', () => {
    const src = read('src/services/inquiryService.js');
    assert.ok(!/slice\(-10\)/.test(src), 'no last-ten-digits matching');
    assert.ok(!/ilike\('phone'/.test(src), 'no substring search on phone');
    assert.ok(!/length >= 7/.test(src), 'no "seven or more digits" fallback');
    assert.ok(!/normalizePhone/.test(src), 'no second phone reader');
    assert.match(src, /require\('\.\.\/utils\/phoneState'\)/);
    assert.match(src, /\.eq\('phone_e164', ph\.e164\)/);
  });

  section('Staff-initiated erasure request');

  const erasure = require('../services/erasureService');
  const approvals = require('../services/approvalService');
  const reqStaff = { orgId: 'org', userId: 'u1', orgRole: 'sales_rep', ip: '127.0.0.1', headers: {} };
  await test('opens one ordinary erasure request, origin "staff", and deletes nothing', async () => {
    const opened = [];
    const original = approvals.openRequest;
    approvals.openRequest = async (orgId, args) => { opened.push({ orgId, ...args }); return { id: 'r1', requested_at: '2026-12-10T10:00:00Z' }; };
    try {
      await withFake({ re_approval_requests: { data: [], error: null }, re_audit_log: { data: null, error: null } }, async () => {
        const out = await erasure.requestErasureByStaff(reqStaff, { id: 'cust-1', anonymised_at: null, erasure_partial_at: null });
        assert.strictEqual(out.state, 'pending');
      });
    } finally { approvals.openRequest = original; }
    assert.strictEqual(opened.length, 1);
    assert.strictEqual(opened[0].requestType, 'erasure');
    assert.deepStrictEqual(opened[0].payload, { origin: 'staff' });
    assert.strictEqual(opened[0].requestedBy, 'u1');
  });
  await test('refused when erased already, or a request is already pending', async () => {
    await assert.rejects(() => erasure.requestErasureByStaff(reqStaff, { id: 'c', anonymised_at: '2026-01-01' }), /already been erased/);
    await withFake({ re_approval_requests: { data: [{ id: 'r', status: 'pending', requested_at: '2026-12-01' }], error: null } }, async () => {
      await assert.rejects(() => erasure.requestErasureByStaff(reqStaff, { id: 'c' }), /already in progress/);
    });
  });
  await test('the route is permission-gated, scoped to the rep\'s own buyers, and the audit entry names nobody', () => {
    const route = read('src/routes/customers.js');
    assert.match(route, /router\.post\('\/:id\/erasure-request', requirePermission\('erasure\.request'\)/);
    assert.match(route, /findOwnCustomer/);
    const svc = read('src/services/erasureService.js');
    const body = svc.slice(svc.indexOf('async function requestErasureByStaff'), svc.indexOf('// ── Step 2'));
    assert.ok(!/full_name|\.email|\.phone/.test(body), 'the audit summary uses a short id only');
  });

  section('Erasure previews name the new tables');

  await test('the preview labels cover inquiries and their stage history', () => {
    const src = read('src/services/ndprPolicy.js');
    assert.match(src, /\['inquiries', 'Sales inquiries/);
    assert.match(src, /\['inquiries_anonymised', ['"]Sales inquiries \(the person is removed/);
    assert.match(src, /\['inquiry_stage_events', 'Inquiry stage history/);
  });

  section('116: a budget, a unit type and a minimum initial payment');

  await test('a budget is naira with at most two decimals, above zero', () => {
    assert.strictEqual(inquiry.parseNaira('', 'budget'), null);
    assert.strictEqual(inquiry.parseNaira(null, 'budget'), null);
    assert.strictEqual(inquiry.parseNaira('45000000', 'budget'), 45000000);
    assert.strictEqual(inquiry.parseNaira(45000000.55, 'budget'), 45000000.55);
    for (const bad of ['0', 0, '-1', '1.234', 'abc', '1e9', 1e13, 0.1 + 0.2]) {
      assert.throws(() => inquiry.parseNaira(bad, 'budget'), (e) => e.statusCode === 400, String(bad));
    }
  });
  const UNITS = [{ unit_type: 'Terrace  Duplex ' }, { unit_type: 'terrace duplex' }, { unit_type: 'Flat' }, { unit_type: '  ' }, { unit_type: null }, { unit_type: 'Other' }];
  await test('the dropdown is the workspace\'s distinct unit types, one per normalised value', () => {
    assert.deepStrictEqual(inquiry.unitTypeChoices(UNITS), [{ value: 'flat', label: 'Flat' }, { value: 'terrace duplex', label: 'Terrace Duplex' }]);
  });
  await test('a listed type stores its name; "Other" keeps the typed text; typed text that matches a listed type is counted as it', () => {
    const choices = inquiry.unitTypeChoices(UNITS);
    const pair = (input) => { const r = inquiry.resolveUnitType(input, choices); return [r.interest_unit_type_key, r.interest_unit_type]; };
    assert.deepStrictEqual(pair({ interest_unit_type_key: 'terrace duplex', interest_unit_type: 'ignored' }), ['terrace duplex', 'Terrace Duplex']);
    assert.deepStrictEqual(pair({ interest_unit_type_key: 'other', interest_unit_type: ' Pent  House ' }), ['other', 'Pent House']);
    assert.deepStrictEqual(pair({ interest_unit_type_key: 'other', interest_unit_type: 'FLAT' }), ['flat', 'FLAT']);
    assert.deepStrictEqual(pair({ interest_unit_type_key: 'other' }), ['other', null]);
    assert.deepStrictEqual(pair({ interest_unit_type: 'Land' }), ['other', 'Land']);
    assert.deepStrictEqual(pair({}), [null, null]);
    assert.throws(() => inquiry.resolveUnitType({ interest_unit_type_key: 'castle' }, choices), (e) => e.statusCode === 400);
  });
  await test('the minimum initial payment is off, an amount, or a percentage — never both', () => {
    const v = inquiry.validateMinimumInitialInput;
    assert.deepStrictEqual(v({ type: 'none' }), { funnel_min_initial_amount: null, funnel_min_initial_percent: null });
    assert.deepStrictEqual(v({ type: 'amount', value: 500000 }), { funnel_min_initial_amount: 500000, funnel_min_initial_percent: null });
    assert.deepStrictEqual(v({ type: 'percent', value: '12.5' }), { funnel_min_initial_amount: null, funnel_min_initial_percent: 12.5 });
    for (const bad of [{ type: 'amount' }, { type: 'amount', value: 0 }, { type: 'percent', value: 0 }, { type: 'percent', value: 100.01 }, { type: 'percent', value: '10.001' }, { type: 'x', value: 1 }, {}, null]) {
      assert.throws(() => v(bad), (e) => e.statusCode === 400, JSON.stringify(bad));
    }
    assert.deepStrictEqual(inquiry.resolveMinimumInitial(null), { type: 'none', value: null });
    assert.deepStrictEqual(inquiry.resolveMinimumInitial({ funnel_min_initial_percent: '10.00' }), { type: 'percent', value: 10 });
  });

  section('116: the initial payment — the first moment live payments reach the minimum');

  const pay = (amount, day, extra = {}) => ({ amount, paid_at: `2026-11-${day}T10:00:00Z`, created_at: `2026-11-${day}T11:00:00Z`, voided_at: null, reallocated_from_payment_id: null, ...extra });
  await test('the minimum in kobo: off is any payment, an amount is itself, a percentage rounds UP, no price means it cannot be said', () => {
    assert.strictEqual(rules.minimumInitialKobo({ type: 'none' }, 100), 0);
    assert.strictEqual(rules.minimumInitialKobo({ type: 'amount', value: 250000.5 }, 0), 25000050);
    assert.strictEqual(rules.minimumInitialKobo({ type: 'percent', value: 10 }, 9000000), 90000000);
    assert.strictEqual(rules.minimumInitialKobo({ type: 'percent', value: 33.33 }, 0.01), 1);
    assert.strictEqual(rules.minimumInitialKobo({ type: 'percent', value: 10 }, 0), null);
    assert.deepStrictEqual(rules.initialPayment([pay(1, '01')], null), { reached: false, at: null });
  });
  await test('by default any payment; with a minimum, the payment that takes the running total over it', () => {
    const payments = [pay(300000, '05'), pay(200000, '02'), pay(500000, '09')];
    assert.deepStrictEqual(rules.initialPayment(payments, 0), { reached: true, at: '2026-11-02T10:00:00Z' });
    assert.deepStrictEqual(rules.initialPayment(payments, 50000000), { reached: true, at: '2026-11-05T10:00:00Z' }, '200k + 300k = 500k');
    assert.deepStrictEqual(rules.initialPayment(payments, 50000001), { reached: true, at: '2026-11-09T10:00:00Z' });
    assert.deepStrictEqual(rules.initialPayment(payments, 100000001), { reached: false, at: null });
    assert.deepStrictEqual(rules.initialPayment([], 0), { reached: false, at: null });
  });
  await test('a voided payment and a reallocation row are not money received', () => {
    const payments = [pay(500000, '01', { voided_at: '2026-11-02T00:00:00Z' }), pay(500000, '03', { reallocated_from_payment_id: 'x' }), pay(100000, '04')];
    assert.deepStrictEqual(rules.initialPayment(payments, 0), { reached: true, at: '2026-11-04T10:00:00Z' });
    assert.deepStrictEqual(rules.initialPayment(payments, 20000000), { reached: false, at: null });
  });
  await test('an imported or back-entered payment proves the stage was reached, not when (the 36-hour rule)', () => {
    const late = pay(500000, '01', { created_at: '2026-11-20T10:00:00Z' });
    assert.deepStrictEqual(rules.initialPayment([late], 0), { reached: true, at: null });
    assert.deepStrictEqual(rules.initialPayment([late, pay(500000, '21')], 100000000), { reached: true, at: null }, 'the total depends on the unreliable one');
    assert.deepStrictEqual(rules.initialPayment([pay(500000, '01'), pay(1, '02', { created_at: '2026-11-25T00:00:00Z' })], 0), { reached: true, at: '2026-11-01T10:00:00Z' }, 'a later back-entry does not spoil an earlier date');
  });

  section('116: the funnel rules — first live event, reached stages, implicit passes');

  const ev = (stage_key, day, voided) => ({ stage_key, entered_at: `2026-11-${day}T09:00:00.000Z`, voided_at: voided ? '2026-12-01T00:00:00Z' : null });
  const sold = (extra = {}) => ({ status: 'active', property_type: 'off_plan', ...extra });
  await test('every duration starts at the first LIVE event, never at inquired_at and never at a voided one', () => {
    const events = [ev('inquiry', '01', true), ev('qualified', '04'), ev('inquiry', '03')];
    assert.strictEqual(rules.firstEnteredAt(events), '2026-11-03T09:00:00.000Z');
    assert.strictEqual(rules.stageEnteredAt(events, 'inquiry'), '2026-11-03T09:00:00.000Z');
    assert.strictEqual(rules.timeToReservationMs(events, '2026-11-05T09:00:00.000Z'), 2 * 86400000);
    assert.strictEqual(rules.timeToReservationMs([ev('inquiry', '01', true)], '2026-11-05T09:00:00Z'), null, 'nothing live: unknown');
    assert.strictEqual(rules.timeToReservationMs(events, '2026-11-02T09:00:00Z'), null, 'reserved before the first entry: unknown, not negative');
    const code = read('src/services/funnelRules.js').replace(/\/\/[^\n]*/g, '');
    assert.ok(!/inquired_at/.test(code), 'the rules never read inquired_at');
  });
  await test('counted per inquiry: evidence for a later stage counts for the earlier ones, voided events and voided inquiries count for nothing', () => {
    const out = rules.buildFunnel([
      { events: [ev('inquiry', '01')], reservations: [] },
      { events: [ev('inquiry', '01'), ev('qualified', '02', true)], reservations: [] },
      { events: [ev('inquiry', '01'), ev('inspection', '03')], reservations: [] },
      { events: [ev('inquiry', '01')], reservations: [sold({ initial_payment_reached: true })] },
      { events: [ev('inquiry', '01'), ev('qualified', '02')], reservations: [sold({ status: 'completed' })] },
      { events: [ev('inquiry', '01'), ev('lost', '02')], reservations: [sold({ status: 'cancelled' }), sold({ property_type: 'rental' })] },
      { voided_at: '2026-12-01', events: [ev('inquiry', '01')], reservations: [sold()] },
    ], STAGES);
    assert.strictEqual(out.counted_in, 'inquiries');
    assert.deepStrictEqual(out.stages.map((s) => [s.key, s.count, s.previous_count]), [
      ['inquiry', 6, null], ['qualified', 3, 6], ['inspection', 3, 3], ['reservation', 2, 3], ['initial_payment', 2, 2], ['completed', 1, 2]]);
    assert.strictEqual(out.implicit_qualified_passes, 1, 'one reservation with no qualified entry');
  });
  await test('a switched-off stage is left out, and the next stage divides by the previous enabled one', () => {
    const off = rules.buildFunnel([{ events: [ev('inquiry', '01')], reservations: [sold()] }], stagesWith({ disabled: ['qualified', 'inspection'] }));
    assert.deepStrictEqual(off.stages.map((s) => s.key), ['inquiry', 'reservation', 'initial_payment', 'completed']);
    assert.strictEqual(off.stages[1].previous_key, 'inquiry');
    assert.strictEqual(off.implicit_qualified_passes, null, 'nothing to have skipped');
    const one = rules.buildFunnel([], stagesWith({ disabled: ['inspection'] }));
    assert.strictEqual(one.stages.find((s) => s.key === 'reservation').previous_key, 'qualified');
  });
  await test('where an inquiry has got to includes the initial payment', () => {
    const inq = { current_stage: 'inspection' };
    assert.deepStrictEqual(inquiry.positionOf(inq, [sold({ initial_payment_reached: true })]), { stage: 'initial_payment', converted: true });
    assert.deepStrictEqual(inquiry.positionOf(inq, [sold({ status: 'completed', initial_payment_reached: true })]), { stage: 'completed', converted: true });
    assert.strictEqual(inquiry.positionOf(inq, [sold({ status: 'cancelled', initial_payment_reached: true })]).converted, false);
  });

  section('116: the service — what is written, what is read, what the audit keeps');

  // Records every call, so a test can see what was written and what was filtered.
  async function recording(answerFor, fn) {
    const calls = [];
    const from = (table) => {
      const call = { table, ops: [] };
      calls.push(call);
      const chain = new Proxy(function () {}, {
        get(_t, prop) {
          if (prop === 'then') return (resolve) => resolve(answerFor(call) || { data: null, error: null });
          return (...args) => { call.ops.push([prop, args]); return chain; };
        },
      });
      return chain;
    };
    const originals = [supabaseAdmin.from, supabaseRaw.from];
    supabaseAdmin.from = from;
    supabaseRaw.from = from;
    try { return { out: await fn(), calls }; } finally { [supabaseAdmin.from, supabaseRaw.from] = originals; }
  }
  const did = (call, op) => call.ops.find((o) => o[0] === op);
  const written = (calls, table, op) => calls.filter((c) => c.table === table && did(c, op)).map((c) => did(c, op)[1][0]);
  const IDS = { inq: '33333333-3333-4333-8333-333333333333', p1: '44444444-4444-4444-8444-444444444444', p2: '55555555-5555-4555-8555-555555555555', rep: '66666666-6666-4666-8666-666666666666', cust: '77777777-7777-4777-8777-777777777777' };
  const stored = { ...row, id: IDS.inq, customer_id: IDS.cust, project_id: IDS.p1, assigned_rep_id: null, budget: '45000000.00' };
  const eventRows = [{ id: 'e1', stage_key: 'inquiry', entered_at: '2026-12-01T10:00:00Z', voided_at: null }, { id: 'e2', stage_key: 'qualified', entered_at: '2026-12-02T10:00:00Z', voided_at: null }];
  const answers = (extra = {}) => (call) => {
    if (extra[call.table]) return extra[call.table](call);
    if (call.table === 're_inquiries') return { data: did(call, 'insert') ? { id: IDS.inq } : stored, error: null, count: 1 };
    if (call.table === 're_inquiry_stage_events') return { data: did(call, 'update') ? { id: 'e2' } : eventRows, error: null };
    if (call.table === 're_projects') return { data: { id: IDS.p2 }, error: null };
    if (call.table === 're_sales_reps') return { data: { id: IDS.rep, active: true }, error: null };
    if (call.table === 're_customers') return { data: { id: IDS.cust, full_name: 'Ada', created_by_user_id: 'u1' }, error: null };
    if (call.table === 're_units') return { data: [{ unit_type: 'Flat' }], error: null };
    return null;
  };
  const boss = { orgId: 'org', userId: 'u1', orgRole: 'owner', user: { email: 'o@example.com' }, headers: {} };

  await test('logging an inquiry writes the budget, the normalised type and the typed text', async () => {
    const { calls } = await recording(answers(), () => inquiry.log(boss, {
      notice_given: true, source: 'phone_call', customer_id: IDS.cust, budget: '45000000', interest_unit_type_key: 'flat',
    }));
    const [ins] = written(calls, 're_inquiries', 'insert');
    assert.strictEqual(ins.budget, 45000000);
    assert.deepStrictEqual([ins.interest_unit_type_key, ins.interest_unit_type, ins.source], ['flat', 'Flat', 'phone_call']);
    await assert.rejects(() => recording(answers(), () => inquiry.log(boss, { notice_given: true, customer_id: IDS.cust, budget: '-5' })), /budget/);
  });
  await test('an update audits the old and new source, project and rep — ids and codes only', async () => {
    const { calls } = await recording(answers(), () => inquiry.update(boss, IDS.inq, {
      source: 'walk_in', project_id: IDS.p2, assigned_rep_id: IDS.rep, budget: 70000000, interest_unit_type: 'Secret Island Villa',
    }));
    const [entry] = written(calls, 're_audit_log', 'insert').map((e) => [].concat(e)[0]);
    assert.strictEqual(entry.action, 'inquiry.updated');
    assert.deepStrictEqual(entry.metadata.changes, {
      source: { from: 'referral', to: 'walk_in' }, project_id: { from: IDS.p1, to: IDS.p2 }, assigned_rep_id: { from: null, to: IDS.rep },
    });
    assert.ok(!/70000000|Secret Island/.test(JSON.stringify(entry)), 'no budget and no typed text in the audit log');
  });
  await test('an unchanged value is not reported as a change', async () => {
    const { calls } = await recording(answers(), () => inquiry.update(boss, IDS.inq, { source: 'referral' }));
    assert.deepStrictEqual([].concat(written(calls, 're_audit_log', 'insert')[0])[0].metadata.changes, {});
  });
  await test('a voided stage entry is audited with its id and when it was entered', async () => {
    const { calls } = await recording(answers(), () => inquiry.voidEvent(boss, IDS.inq, 'e2', 'wrong_date'));
    const entry = [].concat(written(calls, 're_audit_log', 'insert')[0])[0];
    assert.strictEqual(entry.action, 'inquiry.stage_voided');
    assert.deepStrictEqual(entry.metadata, { stage: 'qualified', reason: 'wrong_date', event_id: 'e2', entered_at: '2026-12-02T10:00:00Z' });
  });
  await test('saving the minimum leaves the stage names alone, and saving names leaves the minimum alone', async () => {
    const save = async (body) => written((await recording(answers(), () => inquiry.saveConfig(boss, body))).calls, 're_org_settings', 'upsert')[0];
    assert.deepStrictEqual(Object.keys(await save({ minimum_initial_payment: { type: 'percent', value: 10 } })).sort(),
      ['funnel_min_initial_amount', 'funnel_min_initial_percent', 'organization_id']);
    assert.deepStrictEqual(Object.keys(await save({ labels: {}, disabled: [] })).sort(), ['funnel_stage_config', 'organization_id']);
  });
  await test('the detail screen reads the initial payment from the reservation\'s payments and the workspace minimum', async () => {
    const reservation = { id: 'res-1', inquiry_id: IDS.inq, status: 'active', property_type: 'off_plan', created_at: '2026-11-01T00:00:00Z', re_units: { unit_number: 'A1', list_price: 10000000, re_projects: { name: 'Palm' } } };
    const paid = { ...pay(1000000, '10'), id: 'pay-1', re_installment_schedule: { re_installment_plans: { reservation_id: 'res-1' } } };
    const run = async (percent) => (await recording(answers({
      re_reservations: () => ({ data: [reservation], error: null }),
      re_payments: () => ({ data: [paid], error: null }),
      re_org_settings: () => ({ data: { funnel_min_initial_percent: percent }, error: null }),
    }), () => inquiry.detail(boss, IDS.inq))).out;
    const met = await run(10);
    assert.strictEqual(met.position.stage, 'initial_payment');
    assert.strictEqual(met.reservations[0].initial_payment_at, '2026-11-10T10:00:00Z');
    const short = await run(10.01);
    assert.strictEqual(short.position.stage, 'reservation');
    assert.strictEqual(short.budget, 45000000);
  });
  await test('the retention review never asks about an anonymised inquiry (there is nobody left)', async () => {
    const { calls } = await recording(() => ({ data: [], error: null }), () => inquiry.fileRetentionReviews('org', { months: 24 }));
    const stale = calls.find((c) => c.table === 're_inquiries');
    assert.deepStrictEqual(did(stale, 'not')[1], ['customer_id', 'is', null]);
  });
  await test('anonymised inquiries are on no screen: every listing joins the person', () => {
    const src = read('src/services/inquiryService.js');
    assert.match(src, /'re_customers!inner\(/);
  });
  await test('the form offers the unit types as a list with "Other", a budget, and the minimum-payment setting', () => {
    const screens = read('frontend/screens.js');
    assert.match(screens, /name="interest_unit_type_key"/);
    assert.match(screens, /<option value="other">Other<\/option>/);
    assert.match(screens, /name="budget"/);
    assert.match(screens, /minimum_initial_payment/);
  });

  section('The daily job and the front end');

  await test('the retention step runs per workspace, fenced, and records its failure by name', () => {
    const src = read('src/jobs/daily.js');
    assert.match(src, /fileProspectRetentionReviews\(orgId\)/);
    assert.match(src, /failedSteps\.push\('prospect_retention'\)/);
  });
  await test('the Inquiries screen, its nav item and its role lists exist and agree with the server', () => {
    const screens = read('frontend/screens.js');
    const rt = read('frontend/realestate.js');
    assert.match(screens, /R\.screens\.inquiries = \{/);
    assert.match(read('frontend/index.html'), /data-nav="inquiries"/);
    assert.match(rt, /sales_rep: \[[^\]]*'inquiries'/);
    assert.match(rt, /inquiries: 'inquiries\.read'/);
    assert.ok(!/collections: \[[^\]]*'inquiries'/.test(rt) && !/documentation: \[[^\]]*'inquiries'/.test(rt));
  });
  await test('the front end shows the stage names the workspace chose and escapes everything it renders', () => {
    const screens = read('frontend/screens.js');
    const block = screens.slice(screens.indexOf('/* ══ INQUIRIES'), screens.indexOf('R.screens.approvals = {'));
    assert.ok(block.length > 3000);
    assert.match(block, /inquiryStageLabel/);
    // every ' + x + ' that lands in markup goes through esc(), options(), badge or a number
    const raw = [...block.matchAll(/'\s*\+\s*(?!esc\(|options\(|badge\(|humanCode\(|inquiryRow|result\.|status\b|events\b|reservations\b|stage\b|projectId\b)([A-Za-z_.]+)\s*\+\s*'/g)].map((m) => m[1]);
    // These four are URLs and modal titles handed to api()/R.modal(), which escape or never render them as markup.
    const allowed = new Set(['formId', 'id', 'inquiry.id', 'label', 'd.id', 'b.dataset.voidEvent']);
    const suspicious = raw.filter((n) => !allowed.has(n));
    assert.deepStrictEqual(suspicious, [], `unescaped interpolation: ${suspicious.join(', ')}`);
  });
  await test('the service worker cache was bumped past the version before this feature', () => {
    const m = read('frontend/service-worker.js').match(/SHELL_CACHE = 'archta-shell-v(\d+)'/);
    assert.ok(m && Number(m[1]) >= 21, 'the shell cache must be at least v21');
  });

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) process.exit(1);
})();
