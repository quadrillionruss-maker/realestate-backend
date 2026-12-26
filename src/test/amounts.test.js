// amounts.test.js — one rule for every amount of naira a person can type or upload.
//
//     npm run test:amounts
//
// Written for cleanup item 1 (reports/cron-incident-report.md, section 18): the Record payment form
// was a `type="number"` field, a browser lets the letter "e" into one, and "5e26" reached the
// database function's bigint cast and came back as a 500. The rule now is a plain decimal — digits,
// at most one dot, at most two decimals, no exponent, no sign, no spaces — judged by ONE file
// (frontend/amount.js, also loaded by the browser) and used by every route.
//
// Offline: no network, no database. Routes are mounted on a bare Express app over the in-memory
// store (support/fakeStore.js); a refused amount must leave every table exactly as it was, call no
// database function and make no outgoing request.
require('./support/testEnv').apply();

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const express = require('express');

const core = require('../../frontend/amount.js');
const amount = require('../utils/amount');
const { withFakeStore } = require('./support/fakeStore');

const ROOT = path.resolve(__dirname, '..', '..');
const ORG = 'org-amounts';
const HINT = 'Enter an amount like 250000 or 250000.50';

let passed = 0;
const failures = [];
async function test(name, fn) {
  try { await fn(); passed += 1; console.log(`  ok   ${name}`); } catch (err) {
    failures.push({ name, err });
    console.log(`  FAIL ${name}\n       ${String(err.message).split('\n').join('\n       ')}`);
  }
}
const section = (title) => console.log(`\n${title}`);

// ═══ The amounts under test ═══════════════════════════════════════════════════════════════════
// Each category is a list of values a client could send. Numbers are real JSON numbers (5e26 is
// sent as `5e+26`); strings are what a text field or a spreadsheet hands over.
const BAD = {
  exponent: ['5e26', 5e26, '5E+2', '1e3', '2.5e1', '5e-1', 5e27, 1e21, 1e-7],
  negative: [-5, '-5', '-0.01', '+5', -0.01],
  zero: [0, '0', '0.00', '0.0', '000'],
  huge: [1e12, '100000000000.01', 100000000001, '9'.repeat(20), 99999999999999, '1000000000000'],
  decimals: ['10.505', 10.505, '1.001', '0.1234', 0.1 + 0.2],
  nonNumeric: ['abc', '12abc', '1,000', ' 5', '5 ', '0x10', 'Infinity', 'NaN', '₦5', '5.', '.5', '5,', '--5', true, false, {}, [], [5]],
  empty: ['', null, undefined],
};
const GOOD = [250000, '250000.50', '0.01', 100000000000, '100000000000.00', 1, '1.5', 0.5, '007', 99999999999.99];

const quietly = async (fn) => {
  const { warn, error, log } = console;
  console.warn = () => {}; console.error = () => {}; console.log = () => {};
  try { return await fn(); } finally { console.warn = warn; console.error = error; console.log = log; }
};

// ═══ Mounting a router ════════════════════════════════════════════════════════════════════════
// A fresh require per mount, so each router's rate limiter starts empty. Plan-feature gates are
// stubbed open (they read the database; the amount rule is what is under test), outgoing requests
// are counted and refused, and the database function is a counter that throws.
async function withRoute(routerFile, { tables = {}, role = 'owner' } = {}, fn) {
  const entitlements = require('../services/entitlements');
  const { errorHandler } = require('../middleware/errorHandler');
  const { supabaseRaw } = require('../middleware/orgContext');
  const saved = { checkFeature: entitlements.checkFeature, checkAdd: entitlements.checkAdd, assertFeature: entitlements.assertFeature, fetch: global.fetch, rpc: supabaseRaw.rpc };
  const sideEffects = { fetch: 0, rpc: 0 };
  entitlements.checkFeature = async () => ({ allowed: true });
  entitlements.checkAdd = async () => ({ allowed: true });
  entitlements.assertFeature = async () => ({ allowed: true });
  global.fetch = async () => { sideEffects.fetch += 1; throw new Error('network disabled in this test'); };
  supabaseRaw.rpc = async () => { sideEffects.rpc += 1; throw new Error('database function called in this test'); };

  const resolved = require.resolve(routerFile);
  delete require.cache[resolved];
  const router = require(routerFile);
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.orgId = ORG; req.orgRole = role; req.userId = 'user-1'; req.orgBranchPermissions = null;
    req.user = { id: 'user-1', email: 'owner@example.test' };
    next();
  });
  app.use('/', router);
  app.use(errorHandler);
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const call = (method, url, body) => new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const r = http.request({
      host: '127.0.0.1', port: server.address().port, path: url, method,
      headers: data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {},
    }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => { let json = null; try { json = text ? JSON.parse(text) : null; } catch { json = { unparsed: text.slice(0, 200) }; } resolve({ status: res.statusCode, body: json }); });
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
  try {
    return await withFakeStore(tables, () => fn(call, tables, sideEffects));
  } finally {
    server.close();
    Object.assign(entitlements, { checkFeature: saved.checkFeature, checkAdd: saved.checkAdd, assertFeature: saved.assertFeature });
    global.fetch = saved.fetch;
    supabaseRaw.rpc = saved.rpc;
    delete require.cache[resolved];
  }
}

const rel = (p) => path.join(ROOT, 'src', 'routes', p);
const snapshot = (tables) => JSON.stringify(tables);
const isAmountRefusal = (r) => r.status === 400 && r.body && r.body.code === 'INVALID_AMOUNT';

// What each route does when the field is ABSENT. 'amount' is the default: the one amount refusal.
//   legacy → a 400 with the route's own older "… required" sentence (no INVALID_AMOUNT code)
//   ok     → the field is optional, so absent is accepted
//   skip   → absent means something else on this route (not an amount question)
const ORG_TABLES = () => ({
  re_projects: [{ id: 'proj-1', organization_id: ORG, name: 'Lekki Gardens' }],
  re_units: [{ id: 'unit-1', organization_id: ORG, status: 'available', list_price: 50_000_000, project_id: 'proj-1', unit_number: 'B12' }],
  re_customers: [{ id: 'cust-1', organization_id: ORG, full_name: 'Ada Obi', blacklisted: false }],
  re_reservations: [{
    id: 'res-r', organization_id: ORG, status: 'active', property_type: 'rental', tenancy_end_date: '2027-06-30',
    re_installment_plans: [{ id: 'plan-r', status: 'active', total_amount: 1_200_000, number_of_installments: 12 }],
  }],
  re_installment_plans: [{ id: 'plan-r', organization_id: ORG, status: 'active', total_amount: 1_200_000, number_of_installments: 12 }],
  re_installment_schedule: [{ id: 'sch-1', organization_id: ORG, plan_id: 'plan-r', amount_due: 100_000, status: 'pending', re_installment_plans: { status: 'active' } }],
  re_payments: [],
  re_escrow_holdings: [{ id: 'hold-1', organization_id: ORG, reservation_id: 'res-r', amount_held: 1_000_000, released_total: 0, status: 'held' }],
  re_escrow_releases: [],
  re_contractors: [{ id: 'con-1', organization_id: ORG, project_id: 'proj-1', name: 'Build Co' }],
  re_legal_cases: [{ id: 'case-1', organization_id: ORG, reservation_id: 'res-r', status: 'open' }],
  re_sales_reps: [{ id: 'rep-1', organization_id: ORG, user_id: 'user-1', commission_rate: 2, active: true }],
  users: [{ id: 'user-2' }],
  re_org_settings: [],
});

const SPECS = [
  { name: 'POST /payments/:scheduleId/record', router: 'payments.js', method: 'POST', url: '/sch-1/record', reachesRpc: true, body: (a) => ({ amount: a, method: 'bank_transfer' }) },
  { name: 'POST /reservations — outright, plan.total_amount', router: 'reservations.js', method: 'POST', url: '/', undefinedIs: 'legacy', nullIs: 'legacy',
    body: (a) => ({ unit_id: 'unit-1', customer_id: 'cust-1', property_type: 'outright', pay_by: '2099-01-01', plan: { total_amount: a } }) },
  { name: 'POST /reservations — off-plan, plan.total_amount', router: 'reservations.js', method: 'POST', url: '/', undefinedIs: 'skip', nullIs: 'skip',
    body: (a) => ({ unit_id: 'unit-1', customer_id: 'cust-1', property_type: 'off_plan', plan: { total_amount: a, number_of_installments: 12, start_date: '2099-01-01', frequency: 'monthly' } }) },
  { name: 'POST /reservations — rental, plan.total_amount', router: 'reservations.js', method: 'POST', url: '/', undefinedIs: 'skip', nullIs: 'skip',
    body: (a) => ({ unit_id: 'unit-1', customer_id: 'cust-1', property_type: 'rental', tenancy_start_date: '2099-01-01', plan: { total_amount: a, number_of_installments: 12, start_date: '2099-01-01', frequency: 'monthly' } }) },
  { name: 'POST /reservations/:id/renew-tenancy, monthly_rent', router: 'reservations.js', method: 'POST', url: '/res-r/renew-tenancy', undefinedIs: 'legacy', nullIs: 'legacy',
    good: [250000, '250000.50', '0.01', 1, '1.5', 8_000_000_000],   // rent × 12 months must itself fit under the ceiling
    body: (a) => ({ monthly_rent: a, duration_months: 12, start_date: '2027-07-01' }) },
  { name: 'POST /units, list_price', router: 'units.js', method: 'POST', url: '/', undefinedIs: 'legacy', nullIs: 'legacy',
    body: (a) => ({ project_id: 'proj-1', unit_number: 'Z1', list_price: a }) },
  { name: 'POST /units/bulk, units[].list_price', router: 'units.js', method: 'POST', url: '/bulk', undefinedIs: 'legacy', nullIs: 'legacy',
    body: (a) => ({ project_id: 'proj-1', units: [{ unit_number: 'Z1', list_price: 10_000_000 }, { unit_number: 'Z2', list_price: a }] }) },
  { name: 'PATCH /units/:id, list_price', router: 'units.js', method: 'PATCH', url: '/unit-1', undefinedIs: 'legacy',
    body: (a) => ({ list_price: a }) },
  { name: 'POST /escrow, amount_held', router: 'escrow.js', method: 'POST', url: '/',
    body: (a) => ({ reservation_id: 'res-r', custodian_name: 'Chief Lawyer & Co', custodian_type: 'lawyer', amount_held: a }) },
  { name: 'POST /escrow/:id/releases, amount', router: 'escrow.js', method: 'POST', url: '/hold-1/releases',
    body: (a) => ({ amount: a, recipient: 'Developer', released_on: '2026-12-01' }) },
  { name: 'POST /projects/:id/contractor-payments, amount', router: 'projects.js', method: 'POST', url: '/proj-1/contractor-payments',
    body: (a) => ({ contractor_id: 'con-1', amount: a, due_date: '2027-01-15', description: 'Roofing' }) },
  { name: 'POST /promises, promised_amount (optional)', router: 'promises.js', method: 'POST', url: '/', undefinedIs: 'ok', nullIs: 'ok', emptyIs: 'ok',
    body: (a) => ({ schedule_id: 'sch-1', promised_date: '2099-01-01', promised_amount: a }) },
  { name: 'PATCH /legal-cases/:id, settlement_amount (optional, zero allowed)', router: 'legalCases.js', method: 'PATCH', url: '/case-1', zeroOk: true, undefinedIs: 'legacy', nullIs: 'ok', emptyIs: 'ok',
    body: (a) => ({ settlement_amount: a }) },
  { name: 'PUT /settings, referral_reward_amount (zero allowed)', router: 'settings.js', method: 'PUT', url: '/', zeroOk: true, undefinedIs: 'skip',
    body: (a) => ({ referral_reward_type: 'cash', referral_reward_amount: a }) },
];

(async () => {
  // ═══ 1. The judge ═══════════════════════════════════════════════════════════════════════════
  section('1. One judge: frontend/amount.js, used by the browser and by every route (src/utils/amount.js is its door)');

  await test('plain decimals are amounts, returned as exact kobo (never a float computed from text)', () => {
    for (const [input, kobo] of [['250000', 25_000_000], ['250000.50', 25_000_050], ['0.01', 1], [250000, 25_000_000], ['007', 700], ['1.5', 150], ['100000000000', 1e13], [99999999999.99, 9_999_999_999_999]]) {
      const r = core.inspect(input);
      assert.deepStrictEqual(r, { ok: true, kobo }, String(input));
    }
  });
  await test('every refusal category has the right reason, for numbers and text alike', () => {
    const expectReason = { exponent: 'not_plain', negative: 'not_plain', nonNumeric: 'not_plain', decimals: 'too_many_decimals', zero: 'zero', huge: 'too_large', empty: 'missing' };
    for (const [category, values] of Object.entries(BAD)) {
      for (const v of values) {
        const r = core.inspect(v);
        assert.strictEqual(r.ok, false, `${category}: ${JSON.stringify(v)} was accepted`);
        // 1e-7 and 5e-1 read as exponent text; 0.1+0.2 as a long fraction; '000' is zero
        const reason = (typeof v === 'number' && category === 'exponent') || category !== 'exponent' ? expectReason[category] : 'not_plain';
        assert.strictEqual(r.reason, reason, `${category}: ${String(v)}`);
      }
    }
  });
  await test('the ceiling is ₦100,000,000,000 exactly: that is an amount, one kobo more is not', () => {
    assert.strictEqual(core.MAX_NAIRA, 100_000_000_000);
    assert.strictEqual(core.inspect('100000000000.00').ok, true);
    assert.strictEqual(core.inspect('100000000000.01').reason, 'too_large');
    assert.strictEqual(core.inspect('1000000000000').reason, 'too_large');
    assert.strictEqual(core.inspect('50', { max: 10 }).reason, 'too_large', 'a field may set a lower ceiling');
  });
  await test('zero is refused unless the field says it may be zero; a negative zero or "-0" is never an amount', () => {
    assert.strictEqual(core.inspect('0').reason, 'zero');
    assert.deepStrictEqual(core.inspect('0.00', { allowZero: true }), { ok: true, kobo: 0 });
    assert.strictEqual(core.inspect('-0', { allowZero: true }).reason, 'not_plain');
    assert.strictEqual(core.inspect(-0).ok === false || core.inspect(-0, { allowZero: true }).ok === true, true);
  });
  await test('parse() is what a form calls: the naira figure, null for a blank optional field, or one short sentence ending in the example', () => {
    assert.strictEqual(core.parse('250000.50'), 250000.5);
    assert.strictEqual(core.parse('', { required: false }), null);
    assert.strictEqual(core.parse('0', { allowZero: true }), 0);
    for (const bad of ['5e26', '-5', '1,000', '', '0', '1.234']) {
      assert.throws(() => core.parse(bad), (e) => e.message.includes(HINT), JSON.stringify(bad));
    }
    assert.throws(() => core.parse('', { blank: 'Enter the amount' }), /Enter the amount/);
    assert.throws(() => core.parse('999999999999', { max: 1000, maxText: '₦1,000' }), /cannot be more than ₦1,000/);
  });
  await test('the browser path and the server path are the same function (not two copies that agree today)', () => {
    const viaServer = amount.inspect('5e26');
    assert.strictEqual(viaServer.ok, false);
    assert.strictEqual(viaServer.reason, core.inspect('5e26').reason);
    const src = fs.readFileSync(path.join(ROOT, 'src', 'utils', 'amount.js'), 'utf8');
    assert.match(src, /require\('\.\.\/\.\.\/frontend\/amount\.js'\)/);
    assert.doesNotMatch(src, /parseFloat/, 'the server door must not parse text itself');
    assert.match(src, /core\.inspect\(value, \{ max, allowZero \}\)/, 'inspect() delegates to the shared judge');
  });
  await test('AmountError is a 400 with the application code INVALID_AMOUNT, and parseNaira returns naira', () => {
    assert.strictEqual(amount.parseNaira('250000.50'), 250000.5);
    assert.strictEqual(amount.parseNaira(250000), 250000);
    assert.strictEqual(amount.parseNaira(undefined, { required: false }), null);
    assert.strictEqual(amount.parseNaira('', { required: false }), null);
    assert.throws(() => amount.parseNaira('5e26', { field: 'amount' }), (e) => e instanceof amount.AmountError && e.statusCode === 400 && e.code === 'INVALID_AMOUNT' && e.message.endsWith(`${HINT}.`));
    assert.throws(() => amount.parseNaira('abc', { required: false }), amount.AmountError, 'a present value is judged even when optional');
    assert.strictEqual(amount.parseNaira('0', { allowZero: true }), 0);
  });
  await test('the sentence names the field, says what is wrong and gives the example', () => {
    const cases = [['not_plain', /must be a plain number of naira/], ['zero', /must be greater than zero/], ['missing', /is required/], ['too_many_decimals', /at most 2 decimal places/], ['too_large', /cannot be more than ₦100,000,000,000/]];
    for (const [reason, re] of cases) {
      const m = amount.messageFor(reason, { field: 'list_price' });
      assert.match(m, re);
      assert.match(m, /^list_price /);
      assert.ok(m.endsWith(`${HINT}.`));
    }
    assert.match(amount.messageFor('zero', { field: 'amount' }), /^Amount /, 'a plain word is capitalised');
  });

  section('1b. What a field lets a person type (frontend/amount.js typingAllowed)');
  await test('digits, one dot and at most two decimals are typable; e, +, -, spaces, commas, a second dot and a third decimal are not', () => {
    for (const ok of ['', '1', '250000', '250000.', '250000.5', '250000.50', '.5', '0.01']) assert.strictEqual(core.typingAllowed(ok), true, JSON.stringify(ok));
    for (const no of ['5e', '5e26', '5E', '+', '-', '-5', '+5', '5 ', ' 5', '1,000', '1.2.3', '1.234', 'abc', '5%', '١٢٣', '1'.repeat(16)]) assert.strictEqual(core.typingAllowed(no), false, JSON.stringify(no));
  });
  await test('the guard blocks e/+/-/space/comma as keys, blocks a paste of "5e26", flags the field, and lets digits and a first dot through (a fake document)', () => {
    const listeners = {};
    const doc = { addEventListener: (type, fn) => { listeners[type] = fn; } };
    core.install(doc);
    const mk = (value) => {
      const note = { textContent: '', parentNode: null };
      const field = {
        value, selectionStart: value.length, selectionEnd: value.length, attrs: {},
        matches: (s) => s === 'input[data-money]',
        closest: () => null,
        parentNode: { querySelector: () => null, insertBefore: () => {} },
        setAttribute(k, v) { this.attrs[k] = v; }, removeAttribute(k) { delete this.attrs[k]; },
      };
      return { field, note };
    };
    global.document = { createElement: () => ({ className: '', textContent: '', setAttribute() {}, parentNode: null }) };
    try {
      for (const key of ['e', 'E', '+', '-', ' ', ',']) {
        const { field } = mk('5');
        let prevented = false;
        listeners.keydown({ target: field, key, preventDefault: () => { prevented = true; } });
        assert.strictEqual(prevented, true, `key ${JSON.stringify(key)}`);
        assert.strictEqual(field.attrs['aria-invalid'], 'true');
      }
      for (const key of ['0', '7', 'Backspace', 'Tab', 'ArrowLeft', 'Enter']) {
        const { field } = mk('5');
        let prevented = false;
        listeners.keydown({ target: field, key, preventDefault: () => { prevented = true; } });
        assert.strictEqual(prevented, false, `key ${key}`);
      }
      { const { field } = mk('5'); let p = false; listeners.keydown({ target: field, key: '.', preventDefault: () => { p = true; } }); assert.strictEqual(p, false, 'a first dot'); }
      { const { field } = mk('5.5'); let p = false; listeners.keydown({ target: field, key: '.', preventDefault: () => { p = true; } }); assert.strictEqual(p, true, 'a second dot'); }
      for (const [existing, data, blocked] of [['', '5e26', true], ['5', 'e', true], ['12.5', '5', false], ['12.55', '5', true], ['', '250000.50', false], ['', '-5', true], ['', '1,000', true], ['12345678901234', '45', true]]) {
        const { field } = mk(existing);
        let prevented = false;
        listeners.beforeinput({ target: field, inputType: 'insertText', data, preventDefault: () => { prevented = true; } });
        assert.strictEqual(prevented, blocked, `${JSON.stringify(existing)} + ${JSON.stringify(data)}`);
      }
      { const { field } = mk('5e26'); let p = false; listeners.beforeinput({ target: field, inputType: 'deleteContentBackward', data: null, preventDefault: () => { p = true; } }); assert.strictEqual(p, false, 'deleting is always allowed'); }
      { const { field } = mk('5e26'); listeners.input({ target: field }); assert.strictEqual(field.attrs['aria-invalid'], 'true', 'an autofilled non-plain value is flagged'); }
      { const { field } = mk('250000.50'); field.attrs['aria-invalid'] = 'true'; listeners.input({ target: field }); assert.strictEqual(field.attrs['aria-invalid'], undefined, 'a plain value clears the flag'); }
    } finally {
      delete global.document;
    }
  });

  section('1c. Spreadsheet cells (utils/amount.js moneyCell)');
  await test('formatting is read: ₦, N, NGN, grouped commas, trailing zeros past the second decimal, surrounding spaces', () => {
    for (const [cell, naira] of [['₦1,500,000.00', 1_500_000], ['N 250,000', 250000], ['NGN250000', 250000], ['ngn 1,000', 1000], ['  250000.50  ', 250000.5], ['1500000.0000', 1_500_000], ['1,234,567.89', 1_234_567.89], [250000, 250000], ['0', 0]]) {
      const r = amount.moneyCell(cell, { allowZero: true });
      assert.strictEqual(r.ok, true, JSON.stringify(cell));
      assert.strictEqual(r.naira, naira, JSON.stringify(cell));
    }
  });
  await test('what a spreadsheet writes for a long number, a sign, a dollar, a bad grouping, an extra decimal or an unreadable cell is refused with a sentence', () => {
    for (const cell of ['5E+26', '5e26', '-5', '+5', '$5', '$1,000', '1,5,0', '1,00', '12,34,567', '250000.505', '1,000.505', 'N-5', 'abc', '5 000', '1e3', '₦', 'NGN', '0x1F']) {
      const r = amount.moneyCell(cell, { field: 'list_price', allowZero: true });
      assert.strictEqual(r.ok, false, JSON.stringify(cell));
      assert.match(r.message, /^list_price /);
      assert.ok(r.message.endsWith(`${HINT}.`), JSON.stringify(cell));
    }
    assert.strictEqual(amount.moneyCell('0').reason, 'zero', 'zero is refused unless the caller allows it');
    assert.strictEqual(amount.moneyCell('999999999999').reason, 'too_large');
  });

  section('1d. Percentages (utils/amount.js parsePercent)');
  await test('0–100 with at most two decimals, as digits or a number; everything else is a 400-shaped AmountError', () => {
    for (const [v, n] of [[0, 0], ['0', 0], [2.5, 2.5], ['2.5', 2.5], [100, 100], ['100', 100], ['12.25', 12.25], ['007', 7]]) assert.strictEqual(amount.parsePercent(v), n, String(v));
    for (const v of ['5e1', 5e1 === 50 ? '5E1' : '', '-5', -5, '+5', '2.505', 2.505, 'abc', '1,5', ' 5', '5%', true, {}, [], 101, '100.01', 1e3, 1e21, '', null, undefined]) {
      assert.throws(() => amount.parsePercent(v), (e) => e instanceof amount.AmountError && e.statusCode === 400 && e.code === 'INVALID_AMOUNT', JSON.stringify(v));
    }
    assert.strictEqual(amount.parsePercent(undefined, { required: false }), null);
    assert.throws(() => amount.parsePercent(0, { min: 0.01 }), amount.AmountError);
    assert.strictEqual(amount.parsePercent(0.01, { min: 0.01 }), 0.01);
  });

  // ═══ 2. Every route ═══════════════════════════════════════════════════════════════════════
  section('2. Every route that takes an amount: exponent, negative, zero, huge, too many decimals, non-numeric, empty');

  for (const spec of SPECS) {
    const emptyKinds = { undefined: spec.undefinedIs || 'amount', null: spec.nullIs || 'amount', '': spec.emptyIs || 'amount' };

    for (const [category, values] of Object.entries(BAD)) {
      await test(`${spec.name}: ${category} → ${category === 'empty' ? 'per field rule' : category === 'zero' && spec.zeroOk ? 'zero is allowed here, nothing else' : '400 INVALID_AMOUNT, nothing written'}`, async () => {
        await withRoute(rel(spec.router), { tables: ORG_TABLES() }, async (call, tables, side) => {
          for (const value of values) {
            const label = `${category} ${value === undefined ? 'undefined' : JSON.stringify(value)}`;
            const before = snapshot(tables);
            const r = await quietly(() => call(spec.method, spec.url, spec.body(value)));
            assert.ok(r.status < 500, `${label}: answered ${r.status} ${JSON.stringify(r.body)}`);

            let expected = 'refuse';
            if (category === 'zero' && spec.zeroOk) expected = 'accept';
            if (category === 'empty') {
              const kind = emptyKinds[value === undefined ? 'undefined' : value === null ? 'null' : ''];
              expected = kind === 'amount' ? 'refuse' : kind === 'legacy' ? 'legacy' : kind === 'ok' ? 'accept' : 'skip';
            }
            if (expected === 'skip') continue;
            if (expected === 'refuse') {
              assert.strictEqual(r.status, 400, `${label}: ${r.status} ${JSON.stringify(r.body)}`);
              assert.strictEqual(r.body.code, 'INVALID_AMOUNT', `${label}: ${JSON.stringify(r.body)}`);
              assert.ok(String(r.body.error).includes(HINT), `${label}: the message must end with the example: ${r.body.error}`);
              assert.strictEqual(snapshot(tables), before, `${label}: a refused amount changed a table`);
            } else if (expected === 'legacy') {
              assert.strictEqual(r.status, 400, `${label}: ${r.status} ${JSON.stringify(r.body)}`);
              assert.strictEqual(snapshot(tables), before, `${label}: a refused request changed a table`);
            } else {
              assert.ok(!isAmountRefusal(r), `${label}: should not be an amount refusal: ${JSON.stringify(r.body)}`);
            }
            assert.strictEqual(side.rpc, 0, `${label}: a database function was called`);
            assert.strictEqual(side.fetch, 0, `${label}: an outgoing request was made`);
          }
        });
      });
    }

    await test(`${spec.name}: valid amounts are not refused by the amount rule (positive control)`, async () => {
      await withRoute(rel(spec.router), { tables: ORG_TABLES() }, async (call, _tables, side) => {
        for (const value of spec.good || GOOD) {
          const rpcBefore = side.rpc;
          const r = await quietly(() => call(spec.method, spec.url, spec.body(value)));
          assert.ok(!isAmountRefusal(r), `${JSON.stringify(value)} was refused as an amount: ${JSON.stringify(r.body)}`);
          // The one place a 500 is expected: the test's database function throws on purpose, which
          // proves the amount got past the judge and all the way to it.
          if (r.status >= 500) assert.ok(spec.reachesRpc && side.rpc > rpcBefore, `${JSON.stringify(value)} answered ${r.status}: ${JSON.stringify(r.body)}`);
        }
      });
    });
  }

  await test('the record route in particular: "5e26" as text or a JSON number never reaches the database function, and a fully valid amount still records', async () => {
    await withRoute(rel('payments.js'), { tables: ORG_TABLES() }, async (call, tables, side) => {
      for (const v of ['5e26', 5e26, '5E+26', 5e27]) {
        const r = await quietly(() => call('POST', '/sch-1/record', { amount: v, method: 'bank_transfer' }));
        assert.strictEqual(r.status, 400);
        assert.strictEqual(r.body.code, 'INVALID_AMOUNT');
      }
      assert.strictEqual(side.rpc, 0, 're_record_manual_payment (and its bigint cast) was never reached');
      assert.deepStrictEqual(tables.re_payments, []);
    });
  });

  await test('an absurd but "plain" amount over the ceiling is a 400 at the route, so the bigint cast in migration 094 can never see one (no migration needed)', () => {
    // 094 casts round(p_amount * 100)::bigint; bigint tops out near 9.22e18. The ceiling in kobo:
    assert.ok(core.MAX_KOBO <= 1e13);
    assert.ok(core.MAX_KOBO * 1000 < 9.2e18, 'three orders of magnitude of headroom before the cast could overflow');
    assert.strictEqual(core.inspect(String(1e11 + 0.01)).reason === 'too_large' || core.inspect('100000000000.01').reason === 'too_large', true);
  });

  section('2b. Percentages on their routes');
  const PERCENT_BAD = ['5e1', '5E1', '-5', -5, '+5', '2.505', 2.505, 'abc', '1,5', ' 5', '5%', true, {}, [], 101, '100.01', 1e3, 1e21, '', null];
  const PERCENT_GOOD = [0, 2.5, '2.5', 100, '12.25', 1];
  const PERCENT_SPECS = [
    { name: 'PUT /settings, default_commission_rate', router: 'settings.js', method: 'PUT', url: '/', body: (v) => ({ default_commission_rate: v }) },
    { name: 'PATCH /settings/vat, rate', router: 'settings.js', method: 'PATCH', url: '/vat', body: (v) => ({ rate: v }) },
    { name: 'POST /sales-reps, commission_rate', router: 'salesReps.js', method: 'POST', url: '/', body: (v) => ({ user_id: 'user-2', commission_rate: v }), nullIsOk: true },
    { name: 'PATCH /sales-reps/:id, commission_rate', router: 'salesReps.js', method: 'PATCH', url: '/rep-1', body: (v) => ({ commission_rate: v }) },
  ];
  for (const spec of PERCENT_SPECS) {
    await test(`${spec.name}: exponent, sign, decimals, non-numeric, out of range → 400, nothing written`, async () => {
      await withRoute(rel(spec.router), { tables: ORG_TABLES() }, async (call, tables, side) => {
        for (const v of PERCENT_BAD) {
          if (v === null && spec.nullIsOk) continue;   // a missing commission_rate on POST means "use the workspace default"
          const before = snapshot(tables);
          const r = await quietly(() => call(spec.method, spec.url, spec.body(v)));
          assert.strictEqual(r.status, 400, `${JSON.stringify(v)} → ${r.status} ${JSON.stringify(r.body)}`);
          assert.strictEqual(r.body.code, 'INVALID_AMOUNT', JSON.stringify(v));
          assert.strictEqual(snapshot(tables), before, `${JSON.stringify(v)} changed a table`);
          assert.strictEqual(side.rpc + side.fetch, 0);
        }
      });
    });
    await test(`${spec.name}: valid percentages are not refused by the rule`, async () => {
      await withRoute(rel(spec.router), { tables: ORG_TABLES() }, async (call) => {
        for (const v of PERCENT_GOOD) {
          const r = await quietly(() => call(spec.method, spec.url, spec.body(v)));
          assert.ok(!isAmountRefusal(r), `${JSON.stringify(v)} refused: ${JSON.stringify(r.body)}`);
          assert.ok(r.status < 500, `${JSON.stringify(v)} → ${r.status} ${JSON.stringify(r.body)}`);
        }
      });
    });
  }

  section('2c. Services that take an amount from a caller other than a route');
  const jointSale = require('../services/jointSaleService');
  const planRules = require('../services/planRules');
  const installmentService = require('../services/installmentService');
  const simpleImport = require('../services/simpleImportService');
  const financing = require('../services/financingService');
  const inquiryService = require('../services/inquiryService');

  await test('joint sale split: a percentage of 0.01–100 with two decimals; "5e1", negatives, 0 and 101 are refused; a valid 60/40 is accepted', async () => {
    const parties = (pct) => [
      { party_type: 'internal_rep', user_id: 'u1', commission_split_percentage: pct },
      { party_type: 'external_agent', agent_name: 'A', agent_email: 'a@example.test', commission_split_percentage: 40 },
    ];
    const req = { orgId: ORG };
    for (const bad of ['5e1', -60, '-60', 0, '0', 101, '60.555', 'sixty', '', null, undefined, true]) {
      await assert.rejects(() => jointSale.createOrReplace(req, 'res-r', { parties: parties(bad) }), (e) => e.statusCode === 400, JSON.stringify(bad));
    }
    await withFakeStore({}, async () => {
      for (const ok of [60, '60.00']) {
        const r = await jointSale.createOrReplace(req, 'res-missing', { parties: parties(ok) });
        assert.deepStrictEqual(r, { notFound: true }, 'a valid split gets past the judge and meets the missing reservation');
      }
    });
  });

  await test('buildSchedule: a plan total over the ceiling is a 400 AmountError before any row is built', () => {
    const base = { numberOfInstallments: 12, startDate: '2027-01-01', frequency: 'monthly' };
    assert.ok(installmentService.buildSchedule({ ...base, totalAmount: 100_000_000_000 }));
    assert.throws(() => installmentService.buildSchedule({ ...base, totalAmount: 100_000_000_000.01 }), (e) => e instanceof amount.AmountError && e.statusCode === 400);
    assert.throws(() => installmentService.buildSchedule({ ...base, totalAmount: 5e26 }), (e) => e.statusCode === 400);
  });

  await test('renew-tenancy: rent × months over the ceiling is refused BEFORE the expiring plan is superseded', async () => {
    await withRoute(rel('reservations.js'), { tables: ORG_TABLES() }, async (call, tables) => {
      const before = snapshot(tables);
      const r = await quietly(() => call('POST', '/res-r/renew-tenancy', { monthly_rent: '99999999999', duration_months: 12, start_date: '2027-07-01' }));
      assert.strictEqual(r.status, 400, JSON.stringify(r.body));
      assert.strictEqual(r.body.code, 'INVALID_AMOUNT');
      assert.match(r.body.error, /lease total/i);
      assert.strictEqual(snapshot(tables), before, 'the old plan must be untouched');
    });
  });

  await test('the platform plan editor (planRules.buildChange): locked_amount and an agreed amount follow the rule; zero is allowed only for the agreed amount', () => {
    const current = { plan: 'pilot', status: 'active', billing_period: 'monthly', period_amount: 0 };
    const today = '2026-12-20';
    const lock = (locked_amount) => planRules.buildChange(current, { plan: 'growth', billing_period: 'monthly', founding_lock: true, locked_amount }, { today });
    assert.ok(lock('250000.50'));
    for (const bad of ['5e26', -5, 0, '0', '1,000', '10.505', 1e12, true]) assert.throws(() => lock(bad), (e) => e.statusCode === 400 || /locked|amount/i.test(e.message), JSON.stringify(bad));
    const agree = (amountValue) => planRules.buildChange(current, { plan: 'growth', billing_period: 'monthly', amount: amountValue }, { today });
    assert.ok(agree(0));
    assert.ok(agree('250000'));
    for (const bad of ['5e26', -5, '1,000', '10.505', 1e12]) assert.throws(() => agree(bad), (e) => e.statusCode === 400 || /amount/i.test(e.message), JSON.stringify(bad));
  });

  await test('financing request (portal): amount_requested follows the rule and is judged before any lookup', async () => {
    const customer = { id: 'cust-1', organization_id: ORG };
    for (const bad of ['5e26', -5, 0, '0', '', null, undefined, '1,000', '10.505', 1e12, 'abc']) {
      await assert.rejects(() => financing.requestFinancing(customer, 'res-1', { bankName: 'GTBank', amountRequested: bad }),
        (e) => e.statusCode === 400 && e.code === 'INVALID_AMOUNT', JSON.stringify(bad));
    }
    await assert.rejects(() => financing.requestFinancing(customer, 'res-1', { bankName: '', amountRequested: 5 }), (e) => e.statusCode === 400 && /bank_name/.test(e.message));
    await withFakeStore({}, async () => {
      await assert.rejects(() => financing.requestFinancing(customer, 'res-1', { bankName: 'GTBank', amountRequested: '250000' }), (e) => e.statusCode === 404, 'a valid amount gets past the judge and meets the missing reservation');
    });
  });

  await test('the portal financing route passes amount_requested untouched to that service (it does no parsing of its own)', () => {
    const src = fs.readFileSync(rel('portal.js'), 'utf8');
    assert.match(src, /amountRequested:\s*req\.body\?\.amount_requested/);
    assert.doesNotMatch(src, /Number\(req\.body\??\.amount/);
  });

  await test('payments /init and the portal /pay/:scheduleId take NO amount from the request: it is the installment\'s own balance', () => {
    const payments = fs.readFileSync(rel('payments.js'), 'utf8');
    const init = payments.slice(payments.indexOf("router.post('/:scheduleId/init'"), payments.indexOf("router.post('/:scheduleId/record'"));
    assert.match(init, /customer_email/);
    assert.doesNotMatch(init, /req\.body[^;]*\bamount\b|\bamount\b[^;]*req\.body/);
    const portal = fs.readFileSync(rel('portal.js'), 'utf8');
    const pay = portal.slice(portal.indexOf("router.post('/pay/:scheduleId'"), portal.indexOf("router.get('/", portal.indexOf("router.post('/pay/:scheduleId'")));
    assert.doesNotMatch(pay, /req\.body[^;]*\bamount\b|\bamount\b[^;]*req\.body/);
  });

  await test('inquiries keep their own stricter parser and cap (₦999,999,999,999.99): exponent, sign, commas, zero and over-cap are refused, a plain amount is read', () => {
    const p = inquiryService.parseNaira;
    assert.strictEqual(p('250000.50', 'budget'), 250000.5);
    for (const bad of ['5e26', '-5', '1,000', '10.505', 'abc', '1e3']) assert.throws(() => p(bad, 'budget'), (e) => e.statusCode === 400, JSON.stringify(bad));
    assert.throws(() => p('1000000000000', 'budget'), (e) => e.statusCode === 400);
  });

  section('2d. Spreadsheet imports: the same rule per cell, the row is refused with the reason and nothing is written');

  const CELL_BAD = ['5E+26', '5e26', '-5', '+5', '$5', '1,5,0', '250000.505', 'abc', '1e3', '0x10', '5 000'];
  const csv = (header, rows) => [header.join(','), ...rows.map((r) => r.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(','))].join('\n');

  await test('units CSV (/imports/units): bad list_price cells are row errors naming the column; ₦ and commas are read; nothing is inserted', async () => {
    await withRoute(rel('imports.js'), { tables: ORG_TABLES() }, async (call, tables) => {
      const badRows = CELL_BAD.map((bad, i) => [`A${i + 1}`, bad]);
      const before = snapshot(tables);
      const r = await quietly(() => call('POST', '/units', { project_id: 'proj-1', dry_run: true, csv: csv(['unit_number', 'list_price'], badRows) }));
      assert.strictEqual(r.status, 200, JSON.stringify(r.body));
      assert.strictEqual(r.body.would_create, 0);
      assert.strictEqual(r.body.errors.length, CELL_BAD.length, JSON.stringify(r.body.errors));
      for (const e of r.body.errors) {
        assert.match(e.error, /^list_price /);
        assert.ok(e.error.includes(HINT));
      }
      assert.strictEqual(snapshot(tables), before);
      const live = await quietly(() => call('POST', '/units', { project_id: 'proj-1', csv: csv(['unit_number', 'list_price'], badRows) }));
      assert.strictEqual(live.status, 400, `a real import of nothing valid is refused: ${JSON.stringify(live.body)}`);
      assert.strictEqual(snapshot(tables), before, 'a refused import changed a table');
      const mixed = await quietly(() => call('POST', '/units', { project_id: 'proj-1', dry_run: true, csv: csv(['unit_number', 'list_price'], [['G1', '5E+26'], ['G2', '1,000,000']]) }));
      assert.strictEqual(mixed.body.would_create, 1, 'only the bad row is refused');
      assert.strictEqual(mixed.body.errors.length, 1);
      const ok = await quietly(() => call('POST', '/units', { project_id: 'proj-1', dry_run: true, csv: csv(['unit_number', 'list_price'], [['A1', '₦1,500,000.00'], ['A2', 'NGN250000'], ['A3', '99999999999']]) }));
      assert.strictEqual(ok.body.would_create, 3, JSON.stringify(ok.body));
      assert.deepStrictEqual(ok.body.errors, []);
      assert.deepStrictEqual(ok.body.sample.map((u) => u.list_price), [1_500_000, 250000, 99_999_999_999]);
      const over = await quietly(() => call('POST', '/units', { project_id: 'proj-1', dry_run: true, csv: csv(['unit_number', 'list_price'], [['A1', '100000000000.01']]) }));
      assert.strictEqual(over.body.would_create, 0);
      assert.match(over.body.errors[0].error, /cannot be more than/);
    });
  });

  await test('buyer-history CSV (/imports/customers): a bad amount_paid_to_date, total_amount or list_price refuses that row only, naming the column', async () => {
    await withRoute(rel('imports.js'), { tables: ORG_TABLES() }, async (call, tables) => {
      const base = { full_name: 'Chidi Okafor', phone: '08031234567', unit_number: 'B12', project: 'Lekki Gardens', total_amount: '5000000', number_of_installments: '12', start_date: '2027-01-01', amount_paid_to_date: '0', list_price: '5000000' };
      const header = Object.keys(base);
      for (const column of ['amount_paid_to_date', 'total_amount', 'list_price']) {
        const before = snapshot(tables);
        const rows = CELL_BAD.map((bad, i) => header.map((h) => (h === column ? bad : h === 'full_name' ? `Buyer ${i}` : h === 'phone' ? `0803123${String(4000 + i)}` : base[h])));
        const r = await quietly(() => call('POST', '/customers', { project_id: 'proj-1', dry_run: true, csv: csv(header, rows) }));
        assert.strictEqual(r.status, 200, `${column}: ${r.status} ${JSON.stringify(r.body)}`);
        const mine = r.body.errors.filter((e) => e.error.startsWith(`${column} `));
        assert.strictEqual(mine.length, CELL_BAD.length, `${column}: ${JSON.stringify(r.body.errors)}`);
        assert.ok(mine.every((e) => e.error.includes(HINT)));
        assert.strictEqual(snapshot(tables), before);
      }
      const good = { ...base, total_amount: '₦5,000,000.00', amount_paid_to_date: 'NGN 500,000', list_price: '5,000,000' };
      const r = await quietly(() => call('POST', '/customers', { project_id: 'proj-1', dry_run: true, csv: csv(header, [header.map((h) => good[h])]) }));
      assert.strictEqual(r.status, 200, JSON.stringify(r.body));
      assert.ok(!r.body.errors.some((e) => /^(amount_paid_to_date|total_amount|list_price) /.test(e.error)), JSON.stringify(r.body.errors));
    });
  });

  await test('the contact-list import (simpleImportService.validateUnitRow): the same cell rule, with the row error naming "price"', () => {
    const row = (price) => ({ unit_number: 'A1', price });
    for (const bad of CELL_BAD) {
      const r = simpleImport.validateUnitRow(row(bad));
      assert.ok(r.error || (r.errors && r.errors.length), `${bad} was accepted: ${JSON.stringify(r)}`);
      assert.match(String(r.error || r.errors[0]), /price/i, bad);
    }
    for (const [cell, naira] of [['₦1,500,000.00', 1_500_000], ['NGN250000', 250000], ['0', 0]]) {
      const r = simpleImport.validateUnitRow(row(cell));
      assert.ok(!r.error, `${cell}: ${JSON.stringify(r)}`);
      assert.strictEqual(r.value ? r.value.list_price : r.row ? r.row.list_price : r.list_price, naira, cell);
    }
  });

  await test('bank-statement reconciliation: a bad amount cell is a row error (the row is not matched), a good one is read', async () => {
    const reconciliation = require('../services/reconciliationService');
    const tables = { re_payments: [], re_reconciliation_runs: [], re_reconciliation_items: [] };
    await withFakeStore(tables, async () => {
      const run = (rows) => reconciliation.runBankTransferReconciliation(ORG, csv(['date', 'amount', 'reference'], rows));
      await assert.rejects(() => run(CELL_BAD.map((bad) => ['2026-12-01', bad, 'R'])), (e) => e.statusCode === 400 && Array.isArray(e.rowErrors) && e.rowErrors.length === CELL_BAD.length && e.rowErrors.every((x) => /^Amount /.test(x.error)));
      const mixed = await run([['2026-12-01', '5e26', 'BAD'], ['2026-12-01', '₦250,000.00', 'GOOD']]).catch((e) => ({ threw: e }));
      assert.ok(!mixed.threw, mixed.threw && mixed.threw.message);
      assert.strictEqual(mixed.row_errors.length, 1);
      assert.match(mixed.row_errors[0].error, /^Amount /);
    });
  });

  // ═══ 2e. What Excel actually puts in a cell ═══════════════════════════════════════════════
  // A Nigerian developer pastes "₦500,000", "500,000", "NGN 500000" and "500000.00" out of a
  // spreadsheet. A cell is CLEANED first (spaces, one ₦/N/NGN marker, properly grouped commas,
  // zeros past the second decimal) and the strict rule is applied to what is left. Every import
  // reads a cell the same way: the buyer-history import (amount_paid_to_date, total_amount for a
  // plan or an outright sale, list_price), the units import in both its forms, the bank statement
  // for reconciliation, and the import screen's preview in the browser.
  section('2e. Spreadsheet cells: cleaned first, then the strict rule — every import, and the preview');

  const readSrc = (...p) => fs.readFileSync(path.join(ROOT, ...p), 'utf8');
  const NB = '\u00a0', NN = '\u202f';
  // [what the cell holds, the naira it must read as]
  const READ = [
    ['500000', 500000], ['500,000', 500000], ['₦500,000', 500000], ['₦ 500,000', 500000], ['₦500,000.00', 500000],
    ['NGN 500000', 500000], ['NGN500,000', 500000], ['N500,000', 500000], ['N 500,000', 500000], ['ngn 500000', 500000], ['n500,000', 500000],
    ['500000.00', 500000], ['500000.0', 500000], ['  500,000  ', 500000], ['500,000.00 ', 500000], ['\t500000\t', 500000],
    ['₦  500,000', 500000], ['NGN   500000', 500000],
    ['₦' + NB + '500,000', 500000], ['NGN' + NB + '500000', 500000], [NB + '500,000' + NB, 500000], ['₦' + NN + '500,000', 500000],
    ['500000.000', 500000], ['500,000.000', 500000],
    ['1,500,000.00', 1500000], ['₦1,500,000.50', 1500000.5], ['250000.5', 250000.5], ['0.50', 0.5], ['100,000,000,000', 100000000000],
  ];
  // the cells that stay refused, with the family each belongs to
  const REFUSED = {
    exponent: ['5e26', '5E+26', '1.5E+6', '1e3', '₦5E+26'],
    negative: ['-500000', '-500,000', '₦-500,000', '-₦500,000', '(500,000)', '+500000', 'N-5'],
    nonNumeric: ['abc', 'N/A', '-', '₦ -', 'TBD', 'Nil', '₦', 'NGN', '0x10', 'Infinity', 'NaN', '500_000'],
    notAnAmountOfNaira: ['$500,000', '$ 500000', '500,000$', '500,000₦', '500,000 NGN', '500,000 naira', '₦₦500'],
    ambiguous: ['500 000', '500' + NB + '000', '1 500 000', '50,0000', '1,50,000', '5,00', '1,5,0', '12,34,567', '1,000,', ',500', '1.234,56'],
    tooPrecise: ['500,000.505', '500000.456', '0.001'],
    tooLarge: ['100,000,000,001', '999,999,999,999.99'],
    noDigitsAfterTheDot: ['500000.', '500,000.', '.5'],
  };
  const REFUSED_ALL = Object.values(REFUSED).flat();

  await test('every format Excel writes for 500,000 is read to the same amount, however the spaces are written', () => {
    for (const [cell, naira] of READ) {
      const server = amount.moneyCell(cell, { field: 'list_price', allowZero: true });
      assert.strictEqual(server.ok, true, JSON.stringify(cell) + ' ' + JSON.stringify(server));
      assert.strictEqual(server.naira, naira, JSON.stringify(cell));
      const browser = core.cell(cell, { allowZero: true });
      assert.strictEqual(browser.ok, true, 'the browser reads ' + JSON.stringify(cell));
      assert.strictEqual(browser.kobo / 100, naira, 'the browser reads ' + JSON.stringify(cell) + ' as a different amount');
    }
  });

  await test('exponent, negative, non-numeric, dollar, ambiguous grouping, extra decimals and over-the-ceiling cells are refused, each with a sentence ending in the example', () => {
    for (const [family, cells] of Object.entries(REFUSED)) {
      for (const cell of cells) {
        const r = amount.moneyCell(cell, { field: 'list_price', allowZero: true });
        assert.strictEqual(r.ok, false, family + ': ' + JSON.stringify(cell) + ' was read as ' + r.naira);
        assert.match(r.message, /^list_price /, cell);
        assert.ok(r.message.endsWith(HINT + '.'), cell);
        assert.strictEqual(core.cell(cell, { allowZero: true }).ok, false, 'the browser accepts ' + JSON.stringify(cell));
      }
    }
    // the refusal for a cell does not tell a person to leave out what a cell may carry
    const msg = amount.moneyCell('5E+26', { field: 'price' }).message;
    assert.ok(/₦ sign, NGN and commas between thousands are fine/.test(msg), msg);
    assert.ok(/exponent/.test(msg));
  });

  await test('zero is a cell where the caller says it may be one, and refused where it makes no sense', () => {
    for (const z of ['0', '0.00', '₦0', 'NGN 0.00', ' 0 ']) {
      assert.strictEqual(amount.moneyCell(z, { allowZero: true }).naira, 0, z);
      assert.strictEqual(amount.moneyCell(z).reason, 'zero', z);
    }
  });

  await test('the server and the browser are one reader: no second parser of a cell exists in the server door or in the import screen', () => {
    const door = readSrc('src', 'utils', 'amount.js');
    const moneyCellSrc = door.slice(door.indexOf('function moneyCell('), door.indexOf('module.exports'));
    assert.match(moneyCellSrc, /core\.cell\(/, 'moneyCell must delegate to the shared cell()');
    assert.ok(!/\.replace\(|RegExp|\.test\(/.test(moneyCellSrc), 'moneyCell cleans cells itself: that is a second reader');
    const screens = readSrc('frontend', 'screens.js');
    assert.ok(!/function wizardPrice\(/.test(screens), 'the old lenient preview reader is back');
    assert.match(screens, /window\.AmountRule\.cell\(/);
  });

  await test('the import screen preview gives the server\'s verdict on every cell: a row it calls valid imports, a row it refuses is refused', () => {
    const screens = readSrc('frontend', 'screens.js');
    const from = screens.indexOf('function wizardPriceError(');
    const to = screens.indexOf('function importWizard(');
    assert.ok(from > 0 && to > from, 'the preview functions moved: update this test with them');
    const wizardValidate = new Function('window', screens.slice(from, to) + '; return wizardValidate;')({ AmountRule: core });
    for (const [cell, naira] of READ) {
      const v = wizardValidate('units', { unit_number: 'A1', list_price: cell });
      assert.ok(!v.error, 'the preview refuses ' + JSON.stringify(cell) + ': ' + v.error);
    }
    for (const cell of REFUSED_ALL) {
      const v = wizardValidate('units', { unit_number: 'A1', list_price: cell });
      assert.ok(v.error && /price/i.test(v.error), 'the preview accepts ' + JSON.stringify(cell));
      assert.ok(v.error.length < 140, 'the preview reason is a short sentence: ' + v.error);
    }
    assert.ok(!wizardValidate('units', { unit_number: 'A1', list_price: '0' }).error, 'a zero price imports, so the preview allows it');
  });

  await test('contact-list units import (simpleImportService.validateUnitRow): every named format is read to the same price; every refused cell is a row error naming the price', () => {
    for (const [cell, naira] of READ) {
      const r = simpleImport.validateUnitRow({ unit_number: 'A1', price: cell });
      assert.ok(!r.error, JSON.stringify(cell) + ' ' + JSON.stringify(r));
      assert.strictEqual(r.value.list_price, naira, JSON.stringify(cell));
    }
    for (const cell of REFUSED_ALL) {
      const r = simpleImport.validateUnitRow({ unit_number: 'A1', price: cell });
      assert.ok(r.error && /price/i.test(r.error), JSON.stringify(cell) + ' was accepted: ' + JSON.stringify(r));
    }
    assert.strictEqual(simpleImport.validateUnitRow({ unit_number: 'A1', price: 'NGN 0' }).value.list_price, 0);
  });

  await test('units CSV (/imports/units): every named format is accepted; each refused cell is a row error naming list_price; a zero is a warning, not a refusal', async () => {
    await withRoute(rel('imports.js'), { tables: ORG_TABLES() }, async (call, tables) => {
      const before = snapshot(tables);
      const good = await quietly(() => call('POST', '/units', { project_id: 'proj-1', dry_run: true, csv: csv(['unit_number', 'list_price'], READ.map(([cell], i) => [`G${i + 1}`, cell])) }));
      assert.strictEqual(good.status, 200, JSON.stringify(good.body));
      assert.deepStrictEqual(good.body.errors, []);
      assert.strictEqual(good.body.would_create, READ.length);
      assert.deepStrictEqual(good.body.sample.map((u) => u.list_price), READ.slice(0, 5).map(([, n]) => n));
      const bad = await quietly(() => call('POST', '/units', { project_id: 'proj-1', dry_run: true, csv: csv(['unit_number', 'list_price'], REFUSED_ALL.map((cell, i) => [`B${i + 1}`, cell])) }));
      assert.strictEqual(bad.body.would_create, 0, JSON.stringify(bad.body.sample));
      assert.strictEqual(bad.body.errors.length, REFUSED_ALL.length, JSON.stringify(bad.body.errors));
      assert.ok(bad.body.errors.every((e) => /^list_price /.test(e.error) && e.error.includes(HINT)));
      const zero = await quietly(() => call('POST', '/units', { project_id: 'proj-1', dry_run: true, csv: csv(['unit_number', 'list_price'], [['Z1', '0'], ['Z2', '₦0.00']]) }));
      assert.strictEqual(zero.body.would_create, 2);
      assert.deepStrictEqual(zero.body.errors, []);
      assert.strictEqual(zero.body.warnings.length, 2, 'a zero price is flagged for a second look');
      assert.strictEqual(snapshot(tables), before);
    });
  });

  await test('buyer-history CSV (/imports/customers): every named format is read for amount_paid_to_date, total_amount (the plan) and list_price; each refused cell refuses its row, naming the column', async () => {
    await withRoute(rel('imports.js'), { tables: ORG_TABLES() }, async (call, tables) => {
      const base = { full_name: 'Chidi Okafor', phone: '08031234567', unit_number: 'B12', project: 'Lekki Gardens', total_amount: '5000000', number_of_installments: '12', start_date: '2027-01-01', amount_paid_to_date: '0', list_price: '5000000' };
      const header = Object.keys(base);
      // one free unit per row, so no row is refused for the unit it names
      for (let i = 0; i < 80; i += 1) tables.re_units.push({ id: `unit-u${i}`, organization_id: ORG, status: 'available', list_price: 5_000_000, project_id: 'proj-1', unit_number: `U${i}` });
      const rowWith = (i, over) => header.map((h) => (h === 'full_name' ? `Buyer ${i}` : h === 'phone' ? `0803${String(1000000 + i)}` : h === 'unit_number' ? `U${i}` : (over[h] ?? base[h])));
      const before = snapshot(tables);

      // 1. the named formats, in all three money columns of the same row
      const ok = await quietly(() => call('POST', '/customers', { project_id: 'proj-1', dry_run: true, csv: csv(header, READ.filter(([, n]) => n >= 1).map(([cell], i) => rowWith(i, { amount_paid_to_date: cell, total_amount: cell, list_price: cell }))) }));
      assert.strictEqual(ok.status, 200, JSON.stringify(ok.body));
      assert.ok(!ok.body.errors.some((e) => /^(amount_paid_to_date|total_amount|list_price) /.test(e.error)), JSON.stringify(ok.body.errors.slice(0, 3)));
      const readable = READ.filter(([, n]) => n >= 1);
      readable.forEach(([cell, naira], i) => {
        const entry = ok.body.preview.find((p) => p.full_name === `Buyer ${i}`);
        assert.ok(entry, 'row ' + i + ' (' + JSON.stringify(cell) + ') is missing from the preview: ' + JSON.stringify(ok.body.errors.filter((e) => e.row).slice(0, 2)));
        assert.strictEqual(entry.amount_paid, naira, 'amount_paid_to_date ' + JSON.stringify(cell));
      });

      // 2. the refused cells: each one in one of the three columns, rotating
      const columns = ['amount_paid_to_date', 'total_amount', 'list_price'];
      const bad = await quietly(() => call('POST', '/customers', { project_id: 'proj-1', dry_run: true, csv: csv(header, REFUSED_ALL.map((cell, i) => rowWith(i, { [columns[i % 3]]: cell }))) }));
      assert.strictEqual(bad.status, 200, JSON.stringify(bad.body));
      const named = bad.body.errors.filter((e) => /^(amount_paid_to_date|total_amount|list_price) /.test(e.error));
      assert.strictEqual(named.length, REFUSED_ALL.length, 'not every refused cell was refused: ' + JSON.stringify(bad.body.errors.map((e) => e.error.slice(0, 60))));
      REFUSED_ALL.forEach((cell, i) => assert.ok(named.some((e) => e.error.startsWith(columns[i % 3] + ' ') && e.error.includes(HINT)), 'row ' + i + ' ' + JSON.stringify(cell)));
      assert.ok(!bad.body.preview.some((p) => /^Buyer \d+$/.test(p.full_name)), 'a refused row reached the preview');

      // 3. zero: nothing paid is fine, a list price of zero is read (an off-plan row's plan carries its own total), a plan of zero is refused by name
      const zero = await quietly(() => call('POST', '/customers', { project_id: 'proj-1', dry_run: true, csv: csv(header, [rowWith(1, { amount_paid_to_date: '₦0.00' }), rowWith(2, { total_amount: '₦0.00' }), rowWith(3, { list_price: '0' })]) }));
      assert.strictEqual(zero.status, 200, JSON.stringify(zero.body));
      assert.ok(!zero.body.errors.some((e) => /^amount_paid_to_date /.test(e.error)), 'nothing paid yet is a valid cell');
      assert.ok(zero.body.errors.some((e) => /total_amount parsed as ₦0/.test(e.error)), 'a plan of zero is refused: ' + JSON.stringify(zero.body.errors));
      assert.strictEqual(zero.body.errors.length, 1, 'only the zero plan is refused: ' + JSON.stringify(zero.body.errors));
      assert.deepStrictEqual(zero.body.preview.map((p) => p.full_name).sort(), ['Buyer 1', 'Buyer 3'], 'the zero amount-paid row and the zero list-price row both import');
      assert.strictEqual(snapshot(tables), before);
    });
  });

  await test('bank statement (reconciliation): every named format is read as the payment amount; each refused cell, and a zero, is a row error', async () => {
    const reconciliation = require('../services/reconciliationService');
    const tables = { re_payments: [], re_reconciliation_runs: [], re_reconciliation_items: [] };
    await withFakeStore(tables, async () => {
      const run = (rows) => reconciliation.runBankTransferReconciliation(ORG, csv(['date', 'amount', 'reference'], rows));
      const good = await run(READ.map(([cell], i) => ['2026-12-01', cell, `R${i}`]));
      assert.deepStrictEqual(good.row_errors, []);
      assert.strictEqual(good.provider_total, Math.round(READ.reduce((s, [, n]) => s + n * 100, 0)) / 100, 'the statement total is the sum of what each cell was read as');
      const rows = [...REFUSED_ALL, '0', '₦0.00'].map((cell, i) => ['2026-12-01', cell, `X${i}`]);
      await assert.rejects(() => run(rows), (e) => e.statusCode === 400 && e.rowErrors.length === rows.length && e.rowErrors.every((x) => /^Amount /.test(x.error)));
    });
  });

  // ═══ 3. The screens ═══════════════════════════════════════════════════════════════════════
  section('3. The screens: every money input is a text field the guard watches (frontend/*.js)');

  const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), 'utf8');
  await test('no money input is type="number": every .input-money field is a data-money text input with a decimal keyboard', () => {
    const offenders = [];
    for (const file of ['screens.js', 'realestate.js', 'portal.js', 'admin.js']) {
      const src = read('frontend', file);
      const tags = src.match(/<input\b[^>]*>/g) || [];
      for (const tag of tags) {
        const money = /name="(amount|amount_held|amount_requested|list_price|total_amount|monthly_rent|promised_amount|settlement_amount|referral_reward_amount|price|budget|min_value|locked_amount|reward)"/.test(tag) || /data-money/.test(tag);
        if (!money) continue;
        if (/type="number"/.test(tag)) offenders.push(`${file}: ${tag.slice(0, 90)}`);
        if (!/data-money/.test(tag)) offenders.push(`${file}: no data-money: ${tag.slice(0, 90)}`);
        if (!/inputmode="decimal"/.test(tag)) offenders.push(`${file}: no inputmode: ${tag.slice(0, 90)}`);
      }
    }
    assert.deepStrictEqual(offenders, []);
  });
  await test('a money field read by the form code is read as TEXT (R.values returns the raw text for data-money), never Number()', () => {
    const src = read('frontend', 'realestate.js');
    const values = src.slice(src.indexOf('function values('));
    assert.match(values.slice(0, 1200), /data-money|dataset\.money|hasAttribute\('data-money'\)|\.money/);
  });
  await test('the three pages that have money fields load the one judge before their own script', () => {
    for (const page of ['index.html', 'portal.html', 'admin.html']) {
      const html = read('frontend', page);
      const judge = html.indexOf('amount.js');
      assert.ok(judge > 0, `${page} does not load amount.js`);
      const own = html.search(/<script[^>]+src="\.\/(realestate|portal|admin)\.js"/);
      assert.ok(judge < own, `${page} loads amount.js after its own script`);
    }
  });
  await test('the app shell cache lists amount.js, and the cache version moved with this change', () => {
    const sw = read('frontend', 'service-worker.js');
    assert.match(sw, /'\.\/amount\.js'/);
    const m = sw.match(/SHELL_CACHE\s*=\s*'archta-shell-v(\d+)'/);
    assert.ok(m && Number(m[1]) >= 44, 'bump SHELL_CACHE with any change to application JavaScript');
  });
  await test('no screen turns a money field into a number with Number()/parseFloat/unary plus before the judge has seen the text', () => {
    const src = read('frontend', 'screens.js');
    const offenders = [];
    src.split('\n').forEach((line, i) => {
      if (/(Number|parseFloat)\(\s*v\.(amount|amount_held|list_price|total_amount|monthly_rent|promised_amount|settlement_amount|price|budget|reward|referral_reward_amount)\b/.test(line)) offenders.push(`screens.js:${i + 1}: ${line.trim().slice(0, 100)}`);
    });
    assert.deepStrictEqual(offenders, []);
  });

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) process.exit(1);
})();
