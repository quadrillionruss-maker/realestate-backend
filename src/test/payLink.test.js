// payLink.test.js — the "send a Paystack link?" step: the amount shown is the
// amount charged, and "not set up" is said before anything is asked.
//
//     npm run test:pay-link
//
// Offline: the real payments router over the in-memory database
// (support/fakeStore.js). Paystack is stubbed; nothing leaves the machine.
require('./support/testEnv').apply();

const assert = require('assert');
const express = require('express');
const fs = require('fs');
const path = require('path');
const { withFakeStore } = require('./support/fakeStore');

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const MINE = 'aaaaaaaa-1111-4111-8111-111111111111';
const THEIRS = 'bbbbbbbb-2222-4222-8222-222222222222';

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try { await fn(); passed += 1; console.log(`  ok   ${name}`); } catch (err) {
    failed += 1;
    console.log(`  FAIL ${name}\n       ${err.message}`);
  }
}

async function world(fn, { key = 'sk_live_test_only_not_real' } = {}) {
  const env = require('../config/env');
  const tables = {
    re_org_settings: [],
    re_installment_schedule: [
      { id: MINE, organization_id: A, amount_due: 2166666.66, status: 'overdue' },
      { id: THEIRS, organization_id: B, amount_due: 900, status: 'pending' },
    ],
    re_payments: [], re_audit_log: [], re_client_errors: [],
  };
  const sent = [];
  const realFetch = global.fetch;
  const realKey = env.paystack.secretKey;
  env.paystack.secretKey = key;
  global.fetch = async (url, options) => {
    if (!String(url).startsWith('https://api.paystack.co')) return realFetch(url, options);
    const body = JSON.parse(options.body);
    sent.push(body);
    return { ok: true, status: 200, json: async () => ({ status: true, data: { authorization_url: 'https://checkout.example/x', reference: body.reference, access_code: 'c' } }) };
  };

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.orgId = A; req.userId = 'owner-a'; req.orgRole = req.headers['x-role'] || 'owner';
    req.orgBranchPermissions = null;
    req.user = { id: 'owner-a', team_id: A, email: 'a@example.test' };
    next();
  });
  app.use('/payments', require('../routes/payments'));
  app.use((err, _req, res, _next) => res.status(err.statusCode || 500).json({ error: err.publicMessage || err.message, code: err.code }));
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const call = async (method, p, body, role) => {
    const res = await realFetch(`http://127.0.0.1:${server.address().port}/payments${p}`, {
      method, headers: { 'content-type': 'application/json', ...(role ? { 'x-role': role } : {}) }, body: body ? JSON.stringify(body) : undefined,
    });
    const json = await res.json().catch(() => null);
    await new Promise((r) => setImmediate(r));
    return { status: res.status, json };
  };
  const { warn } = console;
  console.warn = () => {};
  try {
    await withFakeStore(tables, () => fn({
      sent, tables,
      preview: (id, role) => call('GET', `/${id}/link-preview`, null, role),
      link: (id, body, role) => call('POST', `/${id}/init`, { customer_email: 'buyer@example.test', ...body }, role),
    }));
  } finally {
    console.warn = warn;
    global.fetch = realFetch;
    env.paystack.secretKey = realKey;
    server.close();
  }
}

async function main() {
  console.log('\nThe amount asked about is the amount charged');

  await test('the preview gives the whole amount of an overdue installment and creates nothing', () => world(async ({ preview, sent }) => {
    const res = await preview(MINE);
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.json.amount, 2166666.66);
    assert.strictEqual(sent.length, 0);
  }));

  await test('after a part payment, both show what is still owed; a voided payment does not count', () => world(async ({ preview, link, sent, tables }) => {
    tables.re_payments.push(
      { id: 'p1', organization_id: A, schedule_id: MINE, amount: 1000000, voided_at: null },
      { id: 'p2', organization_id: A, schedule_id: MINE, amount: 500000, voided_at: '2026-12-01T00:00:00Z' },
    );
    const quote = await preview(MINE);
    assert.strictEqual(quote.json.amount, 1166666.66);
    const res = await link(MINE, { expected_amount: quote.json.amount });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(sent[0].amount, 116666666, 'kobo');
    assert.strictEqual(res.json.amount, 1166666.66);
  }));

  await test('if the amount changed since it was shown, no link is made', () => world(async ({ link, sent, tables }) => {
    tables.re_payments.push({ id: 'p1', organization_id: A, schedule_id: MINE, amount: 166666.66, voided_at: null });
    const res = await link(MINE, { expected_amount: 2166666.66 });
    assert.strictEqual(res.status, 409);
    assert.match(res.json.error, /now ₦2,000,000\. Press Link again/);
    assert.strictEqual(sent.length, 0);
  }));

  await test('a fully covered installment is refused at the preview', () => world(async ({ preview, tables }) => {
    tables.re_payments.push({ id: 'p1', organization_id: A, schedule_id: MINE, amount: 2166666.66, voided_at: null });
    const res = await preview(MINE);
    assert.strictEqual(res.status, 409);
    assert.match(res.json.error, /already fully covered/);
  }));

  console.log('\nBefore anything is asked');

  await test('with no Paystack keys the preview says so, in plain words', () => world(async ({ preview, sent, tables }) => {
    const res = await preview(MINE);
    assert.strictEqual(res.status, 503);
    assert.strictEqual(res.json.code, 'PAYSTACK_NOT_CONFIGURED');
    assert.match(res.json.error, /not set up for this workspace\. Add your Paystack keys under Settings → Payments/);
    assert.strictEqual(sent.length, 0);
    assert.strictEqual(tables.re_client_errors.length, 0, 'not an error for the operator');
  }, { key: '' }));

  console.log('\nWho');

  await test('another workspace\'s installment is not found, and a Sales Executive is refused', () => world(async ({ preview, link, sent }) => {
    assert.strictEqual((await preview(THEIRS)).status, 404);
    assert.strictEqual((await link(THEIRS, { expected_amount: 900 })).status, 404);
    for (const role of ['sales_rep', 'documentation']) {
      assert.strictEqual((await preview(MINE, role)).status, 403, role);
      assert.strictEqual((await link(MINE, {}, role)).status, 403, role);
    }
    assert.strictEqual(sent.length, 0);
  }));

  console.log('\nOn the screen');

  await test('the prompt takes its figure from the server and sends it back on Confirm', () => {
    const screens = fs.readFileSync(path.join(__dirname, '..', '..', 'frontend', 'screens.js'), 'utf8');
    assert.ok(/var quote = await api\('\/payments\/' \+ id \+ '\/link-preview'\);/.test(screens));
    assert.ok(/textContent = exactNaira\(quote\.amount\)/.test(screens));
    assert.ok(/expected_amount: Number\(button\.dataset\.amount\)/.test(screens));
    assert.ok(!/for ' \+ esc\(naira\(s\.amount_outstanding\)\) \+ '\?/.test(screens));
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main();
