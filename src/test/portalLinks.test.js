// portalLinks.test.js — issuing and revoking a buyer's portal links, and who may.
//
//     npm run test:portal-links
//
// Offline: the real customers router on a bare Express app over the in-memory store
// (support/fakeStore.js). Nothing is sent and no database is reached.
require('./support/testEnv').apply();
process.env.JWT_SECRET = 'portal-links-test-secret-at-least-32-chars';
delete process.env.RESEND_API_KEY;

const assert = require('assert');
const express = require('express');
const { withFakeStore } = require('./support/fakeStore');
const { canAccess } = require('../services/permissions');
const portal = require('../services/portalService');

const ORG = 'org-portal';
const REP = 'user-rep';
const DAY = 86400000;
// The router accepts only real ids.
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try { await fn(); passed += 1; console.log(`  ok   ${name}`); } catch (err) {
    failed += 1;
    console.log(`  FAIL ${name}\n       ${err.message}`);
  }
}
const quiet = async (fn) => {
  const { warn, error, log } = console;
  console.warn = () => {}; console.error = () => {}; console.log = () => {};
  try { return await fn(); } finally { console.warn = warn; console.error = error; console.log = log; }
};

const tablesFor = () => ({
  re_customers: [
    { id: A, organization_id: ORG, full_name: 'Ada Obi', email: 'ada@example.test', portal_token_version: 0, created_by_user_id: REP },
    { id: B, organization_id: ORG, full_name: 'Bola Ade', email: 'bola@example.test', portal_token_version: 0, created_by_user_id: 'user-owner' },
  ],
  re_audit_log: [],
  re_org_settings: [],
  re_notifications: [],
});

// The database stamps created_at; the in-memory store does not.
const stamped = (realFrom) => (table) => {
  const builder = realFrom(table);
  if (table === 're_audit_log') {
    const insert = builder.insert;
    let n = 0;
    builder.insert = (rows) => insert([].concat(rows).map((r) => ({ created_at: new Date(Date.now() + (n++)).toISOString(), ...r })));
  }
  return builder;
};

async function inStore(tables, fn) {
  return withFakeStore(tables, async () => {
    const { supabaseRaw } = require('../middleware/orgContext');
    const fake = supabaseRaw.from;
    supabaseRaw.from = stamped(fake);
    try { return await fn(); } finally { supabaseRaw.from = fake; }
  });
}

async function call(method, url, { role = 'owner', userId = 'user-owner', body, toggles = null } = {}) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.orgId = ORG; req.userId = userId; req.orgRole = role; req.orgBranchPermissions = toggles;
    req.user = { id: userId, email: 'x@example.test' }; next();
  });
  app.use('/', require('../routes/customers'));
  app.use((err, _req, res, _next) => res.status(err.statusCode || 500).json({ error: err.message }));
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${url}`, {
      method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined,
    });
    const json = await res.json().catch(() => null);
    await new Promise((r) => setImmediate(r)); // the audit write is not awaited by the route
    return { status: res.status, json };
  } finally { server.close(); }
}

const issue = async (id, who) => (await call('POST', `/${id}/portal-link`, { ...who, body: { send_email: false } })).json.token;
const refusedAs = async (token) => portal.verifyPortalToken(token).then(() => null, (e) => e.message);

async function main() {
  console.log('\nRevoking a buyer\'s links');

  await test('revoke shuts every old link of that buyer, leaves another buyer\'s working, and a new link works', () => quiet(() => inStore(tablesFor(), async () => {
    const first = await issue(A);
    const second = await issue(A);
    const other = await issue(B);
    for (const token of [first, second, other]) assert.strictEqual(await refusedAs(token), null);

    const res = await call('POST', `/${A}/portal-revoke`);
    assert.strictEqual(res.status, 200, JSON.stringify(res.json));
    assert.strictEqual(res.json.links_revoked, 2);
    for (const token of [first, second]) assert.match(await refusedAs(token), /revoked/);
    assert.strictEqual(await refusedAs(other), null, 'another buyer\'s link');
    assert.strictEqual(await refusedAs(await issue(A)), null, 'a link made after the revoke');
  })));

  await test('each issue and each revoke is in the audit log, and the count follows them', () => {
    const tables = tablesFor();
    return quiet(() => inStore(tables, async () => {
      assert.strictEqual(await portal.countActiveLinks(ORG, A), 0);
      await issue(A); await issue(A); await issue(B);
      assert.strictEqual(await portal.countActiveLinks(ORG, A), 2);
      await new Promise((r) => setTimeout(r, 5));
      await call('POST', `/${A}/portal-revoke`);
      assert.strictEqual(await portal.countActiveLinks(ORG, A), 0);
      assert.strictEqual(await portal.countActiveLinks(ORG, B), 1);
      await new Promise((r) => setTimeout(r, 5));
      await issue(A);
      assert.strictEqual(await portal.countActiveLinks(ORG, A), 1);
      const actions = tables.re_audit_log.filter((r) => r.entity_id === A).map((r) => r.action);
      assert.deepStrictEqual(actions, ['portal.link_issued', 'portal.link_issued', 'portal.revoked', 'portal.link_issued']);
      assert.strictEqual(tables.re_audit_log.find((r) => r.action === 'portal.revoked').metadata.links_revoked, 2);
    }));
  });

  await test('an expired link and another workspace\'s entry are not counted', () => {
    const tables = tablesFor();
    const entry = (over) => ({ id: `e${Math.random()}`, organization_id: ORG, entity_id: A, action: 'portal.link_issued', created_at: new Date().toISOString(), ...over });
    tables.re_audit_log.push(entry({}), entry({ created_at: new Date(Date.now() - 400 * DAY).toISOString() }), entry({ organization_id: 'another-org' }));
    return quiet(() => inStore(tables, async () => assert.strictEqual(await portal.countActiveLinks(ORG, A), 1)));
  });

  await test('the buyer\'s page carries the count only for a role that may revoke', () => quiet(() => inStore(tablesFor(), async () => {
    await issue(A);
    const owner = await call('GET', `/${A}`);
    assert.strictEqual(owner.status, 200, JSON.stringify(owner.json));
    assert.strictEqual(owner.json.active_portal_links, 1);
    const docs = await call('GET', `/${A}`, { role: 'documentation', userId: 'user-docs' });
    assert.strictEqual(docs.status, 200, JSON.stringify(docs.json));
    assert.ok(!('active_portal_links' in docs.json));
  })));

  console.log('\nWho may use each button');

  const SEATS = [
    ['owner'], ['sales_director'], ['sales_rep'], ['collections'], ['documentation'],
    ['branch_manager', { sales: true }], ['branch_manager', { sales: false }],
  ];
  const BUTTONS = [
    ['Email link', 'customers.portalAccess', `/${A}/portal-link`, { send_email: true }],
    ['Copy link', 'customers.portalAccess', `/${A}/portal-link`, { send_email: false }],
    ['Revoke links', 'customers.portalAccess', `/${A}/portal-revoke`, undefined],
    ['Send portal link (bulk)', 'customers.bulkPortalLink', '/bulk-portal-link', { customer_ids: [A] }],
  ];
  for (const [role, toggles] of SEATS) {
    const seat = toggles ? `${role} (buyers and reservations ${toggles.sales ? 'on' : 'off'})` : role;
    await test(`${seat}: the server allows exactly what the matrix says`, async () => {
      for (const [button, permission, url, body] of BUTTONS) {
        const res = await quiet(() => inStore(tablesFor(), () => call('POST', url, { role, toggles, body, userId: role === 'sales_rep' ? REP : 'user-x' })));
        const allowed = canAccess(role, permission, toggles);
        assert.strictEqual(res.status, allowed ? 200 : 403, `${button}: ${res.status} ${JSON.stringify(res.json)}`);
      }
    });
  }

  await test('a Sales Executive cannot issue or revoke for a buyer someone else added', () => quiet(() => inStore(tablesFor(), async () => {
    const theirs = await issue(B);
    for (const [url, body] of [[`/${B}/portal-link`, { send_email: false }], [`/${B}/portal-revoke`]]) {
      const res = await call('POST', url, { role: 'sales_rep', userId: REP, body });
      assert.strictEqual(res.status, 404, url);
    }
    assert.strictEqual(await refusedAs(theirs), null, 'the link still works');
  })));

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main();
