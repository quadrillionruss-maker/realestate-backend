// prepilotH.logic.js — Phase 3, Batch H: sign-up approval (migrations/134_signup_approval.sql).
//
// A new sign-up's own workspace waits for the platform operator; the operator approves (pilot
// plan) or rejects (reason, address blocked) from the admin dashboard. Called from
// logic.test.js with that file's own helpers. Offline: the real routers run over the
// in-memory database (prepilotD's fakeDb), and no email leaves the process (the two senders
// are replaced for each test that could reach them).
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { fakeDb, withEnv } = require('./prepilotD.logic');

const ROOT = path.join(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

function listen(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve({ server, base: `http://127.0.0.1:${server.address().port}` }));
  });
}
// node:http with no pooled agent (see prepilotF's serveRouter for why not fetch).
function call(base, method, url, { body, token } = {}) {
  const http = require('http');
  const u = new URL(base + url);
  const payload = body === undefined ? null : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const headers = {};
    if (payload) { headers['content-type'] = 'application/json'; headers['content-length'] = Buffer.byteLength(payload); }
    if (token) headers.authorization = `Bearer ${token}`;
    const req = http.request({ host: u.hostname, port: u.port, path: u.pathname + u.search, method, agent: false, headers }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { text += c; });
      res.on('end', () => { let json = null; try { json = JSON.parse(text); } catch (_) { /* not JSON */ } resolve({ status: res.statusCode, body: json }); });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}
async function serve(app, db, fn) {
  const { server, base } = await listen(app);
  try {
    return await withEnv({ db }, async () => {
      const out = await fn((method, url, opts) => call(base, method, url, opts));
      await tick();   // the operator's notice is not awaited by the route
      return out;
    });
  } finally { await new Promise((r) => server.close(r)); }
}
function errorApp(mount, router, before) {
  const express = require('express');
  const app = express();
  app.use(express.json());
  if (before) before(app);
  app.use(mount, router);
  app.use((err, _req, res, _next) => res.status(err.statusCode || 500).json({ error: err.message, code: err.code }));
  return app;
}

// Replace a module's property for one test and put it back.
async function patched(obj, props, fn) {
  const saved = {};
  for (const k of Object.keys(props)) { saved[k] = Object.getOwnPropertyDescriptor(obj, k); obj[k] = props[k]; }
  try { return await fn(); } finally {
    for (const k of Object.keys(props)) { if (saved[k]) Object.defineProperty(obj, k, saved[k]); else delete obj[k]; }
  }
}

async function run(helpers) {
  runGateTests(helpers);
  await runSessionReadTests(helpers);
  await runRegistrationTests(helpers);
  runThrottleTests(helpers);
  await runDecisionTests(helpers);
  await runAdminRouteTests(helpers);
  await runTeamByDefaultTests(helpers);
  await runStrandedInviteeTests(helpers);
  runColumnSortTests(helpers);
  runBrowserSourceTests(helpers);
}

// ── Invited, then removed ────────────────────────────────────────────────────
async function runStrandedInviteeTests({ assert, testAsync, section }) {
  section('Somebody removed from their only team waits for approval again');
  const notify = require('../services/notificationService');
  const { signupGate } = require('../middleware/signupGate');
  const U = '55555555-5555-4555-8555-555555555555';

  const fixture = ({ members = [], grants = [] } = {}) => fakeDb({
    users: [{ id: U, email: 'kemi@example.com', signup_status: 'invited', full_name: 'Kemi Ade', company_name: null }],
    team_members: members,
    re_branch_access_grants: grants,
    re_signup_requests: [{ id: 'r9', user_id: U, email: 'kemi@example.com', decision: 'invited' }],
    re_admin_actions: [],
  });
  const through = async (db, user = { id: U, signup_status: 'invited' }) => {
    const answer = { status: 200, body: null, passed: false };
    const res = { status(code) { answer.status = code; return this; }, json(body) { answer.body = body; return this; } };
    await patched(notify, { sendEmail: async () => ({ status: 'sent' }) }, () => withEnv({ db }, async () => {
      await signupGate({ user }, res, () => { answer.passed = true; });
      await tick();
    }));
    return answer;
  };

  await testAsync('with no team and no branch grant they are refused and put back in the queue', async () => {
    const db = fixture({ members: [{ id: 'm1', user_id: U, status: 'removed' }] });
    const answer = await through(db);
    assert.deepStrictEqual([answer.passed, answer.status, answer.body.code], [false, 403, 'SIGNUP_PENDING']);
    assert.strictEqual(db.tables.users[0].signup_status, 'pending');
    assert.strictEqual(db.tables.re_signup_requests[0].decision, null);
    assert.deepStrictEqual(db.tables.re_admin_actions.map((a) => a.action), ['signup.reapplied']);
  });

  await testAsync('somebody who still holds a branch grant keeps going', async () => {
    const db = fixture({ grants: [{ id: 'g1', user_id: U, status: 'active' }] });
    const answer = await through(db);
    assert.strictEqual(answer.passed, true);
    assert.strictEqual(db.tables.users[0].signup_status, 'invited');
  });

  await testAsync('a failed membership read moves nobody', async () => {
    const db = fixture();
    const from = db.from.bind(db);
    db.from = (table) => {
      if (table !== 'team_members') return from(table);
      const failing = { select: () => failing, eq: () => failing, limit: async () => ({ data: null, error: { message: 'timeout' } }) };
      return failing;
    };
    const answer = await through(db);
    assert.strictEqual(answer.passed, true);
    assert.strictEqual(db.tables.users[0].signup_status, 'invited');
  });

  await testAsync('a team member with the same status is not looked up at all', async () => {
    const db = fixture();
    const answer = await through(db, { id: U, signup_status: 'invited', team_id: 'T1' });
    assert.strictEqual(answer.passed, true);
    assert.strictEqual(db.tables.users[0].signup_status, 'invited');
  });
}

function runColumnSortTests({ assert, test, section }) {
  section('A column sorts by the figure its cell shows');
  const sort = require('../../frontend/tablesort.js');
  const sorted = (values, direction = 'ascending') => sort.order(values, direction).map((i) => values[i]);

  test('naira amounts, short or in full, sort as money and blanks stay last either way', () => {
    assert.deepStrictEqual(sorted(['₦400,000', '—', '₦1.2m', '₦90k']), ['₦90k', '₦400,000', '₦1.2m', '—']);
    assert.deepStrictEqual(sorted(['₦400,000', '—', '₦1.2m', '₦90k'], 'descending'), ['₦1.2m', '₦400,000', '₦90k', '—']);
  });
  test('dates sort by day, not by spelling', () => {
    assert.deepStrictEqual(sorted(['27 Dec 2026', '03 Jan 2027', '01 Sept 2026']), ['01 Sept 2026', '27 Dec 2026', '03 Jan 2027']);
  });
  test('day counts and unit numbers sort in number order', () => {
    assert.deepStrictEqual(sorted(['91 days', '2 days', '10 days']), ['2 days', '10 days', '91 days']);
    assert.deepStrictEqual(sorted(['A10', 'A2', 'B1']), ['A2', 'A10', 'B1']);
  });
}

// ── A team by default, and renaming it ────────────────────────────────────────
async function runTeamByDefaultTests({ assert, testAsync, section }) {
  section('An approved sign-up becomes a team; the owner can rename it');
  const notify = require('../services/notificationService');
  const signups = require('../services/signupService');
  const U = '33333333-3333-4333-8333-333333333333';
  const T = '44444444-4444-4444-8444-444444444444';

  // The converter as migration 111 behaves towards the letterhead: it writes the team's name on it.
  const fixture = ({ company = null, fullName = 'Ada Obi', letterhead = company, convert } = {}) => {
    const args = [];
    const db = fakeDb({
      users: [{ id: U, email: 'ada@example.com', signup_status: 'pending', company_name: company, full_name: fullName }],
      re_org_settings: [{ organization_id: U, company_name: letterhead, logo_url: null }],
      re_signup_requests: [{ id: 'r1', user_id: U, email: 'ada@example.com', decision: null }],
      re_admin_actions: [],
    }, { rpc: {
      re_decide_signup: (a) => ({ decision: a.p_decision, plan_assigned: a.p_decision === 'approved' }),
      re_convert_solo_to_team: (a, t) => {
        args.push(a);
        if (convert) return convert(a, t);
        t.re_org_settings.forEach((r) => { if (r.organization_id === U) { r.organization_id = T; r.company_name = a.p_name; } });
        return { team_id: T, rows: 1, moved: {} };
      },
    } });
    return { db, args };
  };
  const decide = async (db, decision = 'approved', reason) => {
    const sent = [];
    let result;
    await patched(notify, { sendEmail: async (m) => { sent.push(m); return { status: 'sent' }; } },
      () => withEnv({ db }, async () => { result = await signups.decide({ userId: U, decision, reason }); }));
    return { result, sent };
  };

  await testAsync('approval makes the team, named after the company, and the applicant is emailed in it', async () => {
    const { db, args } = fixture({ company: '  Obi   Homes ' });
    const { result, sent } = await decide(db);
    assert.deepStrictEqual([result.team_created, result.team_id, sent[0].orgId], [true, T, T]);
    assert.deepStrictEqual([args[0].p_user, args[0].p_name], [U, 'Obi Homes']);
    assert.deepStrictEqual(db.tables.re_admin_actions.map((a) => [a.action, a.target_org_id]), [['signup.team_created', T]]);
  });

  await testAsync('with no company name the team gets a stand-in, and the letterhead a buyer reads stays empty', async () => {
    const named = fixture();
    await decide(named.db);
    assert.strictEqual(named.args[0].p_name, "Ada Obi's workspace");
    assert.strictEqual(named.db.tables.re_org_settings[0].company_name, null);
    const nameless = fixture({ fullName: null });
    await decide(nameless.db);
    assert.strictEqual(nameless.args[0].p_name, 'My workspace');
  });

  await testAsync('a rejection makes no team', async () => {
    const { db, args } = fixture({ company: 'Obi Homes' });
    const { result } = await decide(db, 'rejected', 'Looks like a reseller');
    assert.strictEqual(args.length, 0);
    assert.ok(!('team_created' in result));
  });

  await testAsync('if the team cannot be made the approval still stands, and the answer says so', async () => {
    const { db } = fixture({ convert: () => { throw { message: 'deadlock detected' }; } });
    const { result, sent } = await decide(db);
    assert.deepStrictEqual([result.decision, result.team_created, result.team_reason], ['approved', false, 'deadlock detected']);
    assert.strictEqual(sent[0].orgId, U);
  });

  const route = async (who, body) => {
    const db = fakeDb({ teams: [{ id: T, name: 'Old Name' }], re_org_settings: [{ organization_id: T, company_name: 'Letterhead Ltd' }], re_audit_log: [] });
    const app = errorApp('/settings', require('../routes/settings'), (a) => a.use((req, _res, next) => {
      Object.assign(req, { orgId: who.team ? T : U, userId: U, orgRole: who.role,
        user: { id: U, email: 'ada@example.com', role: who.role, team_id: who.team ? T : null, memberships: [] } });
      next();
    }));
    const res = await serve(app, db, (send) => send('PATCH', '/settings/team', { body }));
    return { res, db };
  };

  await testAsync('the owner renames the team; the letterhead is left alone and the change is audited', async () => {
    const { res, db } = await route({ team: true, role: 'owner' }, { name: '  New   Name ' });
    assert.deepStrictEqual([res.status, res.body.team.name], [200, 'New Name']);
    assert.strictEqual(db.tables.teams[0].name, 'New Name');
    assert.strictEqual(db.tables.re_org_settings[0].company_name, 'Letterhead Ltd');
    assert.deepStrictEqual(db.tables.re_audit_log.map((a) => a.action), ['team.renamed']);
  });

  await testAsync('nobody else can, a solo workspace has no name to change, and a blank or unreadable name is refused', async () => {
    for (const role of ['sales_director', 'branch_manager', 'sales_rep', 'collections', 'documentation']) {
      const { res, db } = await route({ team: true, role }, { name: 'Taken Over' });
      assert.deepStrictEqual([res.status, db.tables.teams[0].name], [403, 'Old Name'], role);
    }
    assert.strictEqual((await route({ team: false, role: 'owner' }, { name: 'X Ltd' })).res.status, 409);
    for (const name of ['', '   ', '---', 'a\u202eb', 'x'.repeat(121)]) {
      const { res, db } = await route({ team: true, role: 'owner' }, { name });
      assert.deepStrictEqual([res.status, db.tables.teams[0].name], [400, 'Old Name'], JSON.stringify(name));
    }
  });
}

// ── The gate ───────────────────────────────────────────────────────────────────
function runGateTests({ assert, test, section }) {
  section('Pre-pilot H — a new sign-up\'s own workspace is closed until the operator approves it (migrations/134)');
  const { signupGate, signupStateFor } = require('../middleware/signupGate');
  const through = (user) => {
    let passed = false; let status = null; let body = null;
    const res = { status(s) { status = s; return this; }, json(b) { body = b; return this; } };
    signupGate({ user }, res, () => { passed = true; });
    return { passed, status, body };
  };

  test('pending (own workspace) → 403 SIGNUP_PENDING; rejected → 403 SIGNUP_REJECTED', () => {
    const p = through({ id: 'u', team_id: null, signup_status: 'pending' });
    assert.deepStrictEqual([p.passed, p.status, p.body.code], [false, 403, 'SIGNUP_PENDING']);
    const r = through({ id: 'u', team_id: null, signup_status: 'rejected' });
    assert.deepStrictEqual([r.passed, r.status, r.body.code], [false, 403, 'SIGNUP_REJECTED']);
    assert.ok(!/reason/i.test(r.body.error), 'the operator\'s reason is never in the answer');
  });

  // An 'invited' account on its own is looked up first: see "Invited, then removed" below.
  test('approved, a team member, and an account read without the column all pass', () => {
    assert.ok(through({ id: 'u', team_id: null, signup_status: 'approved' }).passed);
    assert.ok(through({ id: 'u', team_id: 'team-1', signup_status: 'invited' }).passed);
    assert.ok(through({ id: 'u', team_id: 'team-1', signup_status: 'pending' }).passed, 'a member works in the team\'s workspace');
    assert.ok(through({ id: 'u', team_id: null }).passed, 'before 134 nobody is pending');
  });

  test('/auth/me says signup_pending only while the CURRENT workspace is the waiting one', () => {
    assert.deepStrictEqual(signupStateFor({ team_id: null, signup_status: 'pending' }),
      { signup_status: 'pending', signup_pending: true, signup_rejected: false });
    assert.deepStrictEqual(signupStateFor({ team_id: 't', signup_status: 'pending' }),
      { signup_status: 'pending', signup_pending: false, signup_rejected: false });
    assert.deepStrictEqual(signupStateFor({ team_id: null }), { signup_status: 'approved', signup_pending: false, signup_rejected: false });
  });

  test('mounted on /api/re after orgContext and before the two-factor gate and every route', () => {
    const src = read('src/routes/index.js');
    const at = (s) => src.indexOf(s);
    assert.ok(at('router.use(orgContext);') < at('router.use(signupGate);'));
    assert.ok(at('router.use(signupGate);') < at('router.use(twoFactorGate);'));
    assert.ok(at('router.use(twoFactorGate);') < at("router.use('/projects'"));
  });
}

// ── The session read ──────────────────────────────────────────────────────────
async function runSessionReadTests({ assert, testAsync, section }) {
  section('Pre-pilot H — the status rides on the session\'s own users read; before 134 the read retries without it');
  const auth = require('../services/authService');
  const { authenticate } = require('../middleware/auth');
  const express = require('express');
  const app = () => { const a = express(); a.get('/who', authenticate, (req, res) => res.json({ s: req.user.signup_status })); return a; };
  const users = (extra = {}) => [{ id: 'u-1', email: 'a@example.com', token_version: 0, email_verified_at: '2026-01-01T00:00:00Z', ...extra }];
  const tables = (extra) => ({ users: users(extra), team_members: [], re_sessions: [] });
  const token = (tv = 0) => auth.issueToken({ id: 'u-1', email: 'a@example.com', token_version: tv });

  await testAsync('the session read carries signup_status to req.user', async () => {
    const db = fakeDb(tables({ signup_status: 'pending' }));
    const r = await serve(app(), db, (go) => go('GET', '/who', { token: token() }));
    assert.deepStrictEqual([r.status, r.body.s], [200, 'pending']);
  });

  // A database without 134: naming the column is answered the way PostgREST answers it.
  const without134 = (db) => {
    const from = db.from;
    db.from = (t) => {
      const b = from(t);
      if (t !== 'users') return b;
      const select = b.select;
      b.select = (c, o) => {
        if (/signup_status/.test(String(c))) {
          const err = { code: '42703', message: 'column users.signup_status does not exist' };
          const dead = { eq: () => dead, maybeSingle: async () => ({ data: null, error: err }), single: async () => ({ data: null, error: err }) };
          return dead;
        }
        return select(c, o);
      };
      return b;
    };
    return db;
  };

  await testAsync('before 134: the read is made again without the column, and the account reads as approved', async () => {
    const db = without134(fakeDb(tables()));
    const r = await serve(app(), db, (go) => go('GET', '/who', { token: token() }));
    assert.deepStrictEqual([r.status, r.body.s], [200, 'approved']);
  });

  await testAsync('before 134: the token_version check still runs (a revoked session is refused, never let through)', async () => {
    const db = without134(fakeDb(tables({ token_version: 1 })));
    const r = await serve(app(), db, (go) => go('GET', '/who', { token: token(0) }));
    assert.strictEqual(r.status, 401);
  });
}

// ── Registration ──────────────────────────────────────────────────────────────
async function runRegistrationTests({ assert, testAsync, section }) {
  section('Pre-pilot H — registration: pending, invited, blocked; the operator is told without a link or token');
  const env = require('../config/env');
  const notify = require('../services/notificationService');
  const signups = require('../services/signupService');
  const invites = require('../services/inviteService');
  const routes = () => errorApp('/auth', require('../routes/auth'));
  const body = (email, extra = {}) => ({ email, password: 'Correct-Horse-9', full_name: 'Ada Obi', company_name: 'Obi Homes', accepted_terms: true, ...extra });
  const base = () => ({ users: [], re_org_settings: [], re_signup_requests: [], re_signup_blocks: [], team_members: [], re_branch_access_grants: [] });

  const withNotice = async (fn) => {
    const sent = [];
    await patched(env, { adminNotifyEmail: 'ops@example.com' }, () => patched(env.resend, { apiKey: 're_test', from: 'Archta <no-reply@example.com>' }, () =>
      patched(notify, { sendPlatformEmail: async (m) => { sent.push(m); return { status: 'sent', id: 'x' }; } }, () => fn(sent))));
  };

  await testAsync('a sign-up without a link is pending: the account stores the status and IP, the queue has a row, the operator is emailed', async () => {
    signups.signupThrottle.reset();
    const db = fakeDb(base());
    await withNotice(async (sent) => {
      const r = await serve(routes(), db, (go) => go('POST', '/auth/register', { body: body('Ada@Example.com') }));
      assert.strictEqual(r.status, 201, JSON.stringify(r.body));
      assert.strictEqual(r.body.signup_status, 'pending');
      const [u] = db.tables.users;
      assert.deepStrictEqual([u.signup_status, typeof u.signup_ip], ['pending', 'string']);
      const [req] = db.tables.re_signup_requests;
      assert.deepStrictEqual([req.user_id, req.email, req.company_name, req.method], [u.id, 'ada@example.com', 'Obi Homes', 'password']);
      assert.strictEqual(sent.length, 1);
      assert.strictEqual(sent[0].to, 'ops@example.com');
      assert.ok(/Ada Obi/.test(sent[0].text) && /Obi Homes/.test(sent[0].text) && /a•••@example\.com/.test(sent[0].text));
      assert.ok(!/ada@example\.com/i.test(sent[0].text), 'the address is masked');
      assert.ok(!/https?:|token|Bearer/i.test(sent[0].text + sent[0].subject), 'no link and no token in the notice');
      assert.strictEqual(req.admin_email_status, 'sent');
    });
  });

  await testAsync('without ADMIN_NOTIFY_EMAIL nothing is sent and the queue row says why (the dashboard shows it)', async () => {
    signups.signupThrottle.reset();
    const db = fakeDb(base());
    let calls = 0;
    await patched(env, { adminNotifyEmail: '' }, () => patched(notify, { sendPlatformEmail: async () => { calls++; return { status: 'sent' }; } }, async () => {
      const r = await serve(routes(), db, (go) => go('POST', '/auth/register', { body: body('bo@example.com') }));
      assert.strictEqual(r.status, 201);
    }));
    assert.strictEqual(calls, 0);
    const [req] = db.tables.re_signup_requests;
    assert.deepStrictEqual([req.admin_email_status, /ADMIN_NOTIFY_EMAIL/.test(req.admin_email_error)], ['skipped', true]);
  });

  await testAsync('a blocked address is refused with the closed-sign-up sentence, and no account is made', async () => {
    signups.signupThrottle.reset();
    const db = fakeDb({ ...base(), re_signup_blocks: [{ id: 'b1', email_hash: sha('carl@example.com'), reason: 'spam', lifted_at: null }] });
    const r = await serve(routes(), db, (go) => go('POST', '/auth/register', { body: body(' CARL@example.com ') }));
    assert.deepStrictEqual([r.status, r.body.error], [403, 'Sign-up is closed. Ask your administrator for an invite.']);
    assert.strictEqual(db.tables.users.length, 0);
  });

  await testAsync('a lifted block no longer refuses the address', async () => {
    signups.signupThrottle.reset();
    const db = fakeDb({ ...base(), re_signup_blocks: [{ id: 'b1', email_hash: sha('carl@example.com'), reason: 'spam', lifted_at: '2026-12-01T00:00:00Z' }] });
    const r = await serve(routes(), db, (go) => go('POST', '/auth/register', { body: body('carl@example.com') }));
    assert.strictEqual(r.status, 201, JSON.stringify(r.body));
  });

  await testAsync('with an invitation link the account is invited: never queued, never announced — even if the address was blocked', async () => {
    signups.signupThrottle.reset();
    const db = fakeDb({ ...base(), re_signup_blocks: [{ id: 'b1', email_hash: sha('dee@example.com'), reason: 'x', lifted_at: null }] });
    const link = { id: 'm1', team_id: 'team-x', invited_role: 'sales_rep', status: 'invited', invited_email: 'dee@example.com' };
    let notices = 0;
    await patched(invites, {
      findByToken: async () => link,
      invitationForRegistration: async () => link,
      acceptInvite: async () => ({ team_id: 'team-x', role: 'sales_rep' }),
    }, () => patched(notify, { sendPlatformEmail: async () => { notices++; return { status: 'sent' }; } }, async () => {
      const r = await serve(routes(), db, (go) => go('POST', '/auth/register', { body: body('dee@example.com', { invite_token: 'a'.repeat(64) }) }));
      assert.strictEqual(r.status, 201, JSON.stringify(r.body));
      assert.strictEqual(r.body.signup_status, 'invited');
    }));
    assert.strictEqual(db.tables.users[0].signup_status, 'invited');
    assert.strictEqual(db.tables.re_signup_requests.length, 0);
    assert.strictEqual(notices, 0);
  });

  await testAsync('an invited account does not count toward the address\'s hourly ceiling; a pending one does', async () => {
    signups.signupThrottle.reset();
    const recorded = [];
    const link = { id: 'm1', team_id: 'team-x', invited_role: 'sales_rep', status: 'invited', invited_email: 'eve@example.com' };
    const db = fakeDb(base());
    await patched(signups.signupThrottle, { record: (ip) => recorded.push(ip) }, () => patched(env, { adminNotifyEmail: '' }, () => patched(invites, {
      findByToken: async () => link,
      invitationForRegistration: async ({ token }) => (token ? link : null),
      acceptInvite: async () => ({ team_id: 'team-x', role: 'sales_rep' }),
    }, () => serve(routes(), db, async (go) => {
      const invited = await go('POST', '/auth/register', { body: body('eve@example.com', { invite_token: 'a'.repeat(64) }) });
      assert.deepStrictEqual([invited.status, invited.body.signup_status], [201, 'invited'], JSON.stringify(invited.body));
      assert.strictEqual(recorded.length, 0, 'the invited account is not counted');
      const own = await go('POST', '/auth/register', { body: body('fay@example.com') });
      assert.deepStrictEqual([own.status, own.body.signup_status], [201, 'pending'], JSON.stringify(own.body));
      assert.strictEqual(recorded.length, 1, 'the applicant is counted');
    }))));
    signups.signupThrottle.reset();
  });

  await testAsync('the sixth new account from one address in an hour is refused (429), and not made', async () => {
    signups.signupThrottle.reset();
    const db = fakeDb(base());
    await patched(env, { adminNotifyEmail: '' }, () => serve(routes(), db, async (go) => {
      for (let i = 0; i < 5; i++) {
        const ok = await go('POST', '/auth/register', { body: body(`p${i}@example.com`) });
        assert.strictEqual(ok.status, 201, `account ${i + 1}`);
      }
      const sixth = await go('POST', '/auth/register', { body: body('p6@example.com') });
      assert.deepStrictEqual([sixth.status, sixth.body.code], [429, 'SIGNUP_RATE_LIMITED']);
    }));
    assert.strictEqual(db.tables.users.length, 5);
    signups.signupThrottle.reset();
  });

  await testAsync('before 134 (the columns are missing) sign-up works as it did: the account is made and reads approved', async () => {
    signups.signupThrottle.reset();
    const db = fakeDb(base());
    const from = db.from;
    db.from = (t) => {
      const b = from(t);
      if (t === 'users') {
        const insert = b.insert;
        b.insert = (row) => {
          if (row && Object.prototype.hasOwnProperty.call(row, 'signup_status')) {
            const err = { code: 'PGRST204', message: "Could not find the 'signup_status' column of 'users' in the schema cache" };
            const dead = { select: () => dead, single: async () => ({ data: null, error: err }) };
            return dead;
          }
          return insert(row);
        };
      }
      if (t === 're_signup_requests' || t === 're_signup_blocks') {
        const err = { code: 'PGRST205', message: `Could not find the table 'public.${t}' in the schema cache` };
        const dead = { select: () => dead, insert: () => dead, eq: () => dead, is: () => dead, limit: () => dead, single: async () => ({ data: null, error: err }),
          then: (res) => Promise.resolve({ data: null, error: err }).then(res) };
        return dead;
      }
      return b;
    };
    const r = await serve(routes(), db, (go) => go('POST', '/auth/register', { body: body('old@example.com') }));
    assert.deepStrictEqual([r.status, r.body.signup_status], [201, 'approved']);
    assert.strictEqual(db.tables.users.length, 1);
    assert.ok(!('signup_status' in db.tables.users[0]));
  });

  await testAsync('before 134 an invited account still reads approved, and still does not count toward the ceiling', async () => {
    signups.signupThrottle.reset();
    const recorded = [];
    const db = fakeDb(base());
    const from = db.from;
    db.from = (t) => {
      const b = from(t);
      if (t === 'users') {
        const insert = b.insert;
        b.insert = (row) => {
          if (row && Object.prototype.hasOwnProperty.call(row, 'signup_status')) {
            const err = { code: 'PGRST204', message: "Could not find the 'signup_status' column of 'users' in the schema cache" };
            const dead = { select: () => dead, single: async () => ({ data: null, error: err }) };
            return dead;
          }
          return insert(row);
        };
      }
      return b;
    };
    const link = { id: 'm1', team_id: 'team-x', invited_role: 'sales_rep', status: 'invited', invited_email: 'gil@example.com' };
    await patched(signups.signupThrottle, { record: (ip) => recorded.push(ip) }, () => patched(invites, {
      findByToken: async () => link,
      invitationForRegistration: async ({ token }) => (token ? link : null),
      acceptInvite: async () => ({ team_id: 'team-x', role: 'sales_rep' }),
    }, async () => {
      const r = await serve(routes(), db, (go) => go('POST', '/auth/register', { body: body('gil@example.com', { invite_token: 'b'.repeat(64) }) }));
      assert.deepStrictEqual([r.status, r.body.signup_status], [201, 'approved'], JSON.stringify(r.body));
    }));
    assert.strictEqual(recorded.length, 0);
    signups.signupThrottle.reset();
  });

  await testAsync('Google: the same admission rule decides the status, and a new account is queued as a Google sign-up', async () => {
    const src = read('src/routes/auth.js');
    assert.ok(/beforeCreate: async \(email\) => \{\s*link = await checkRegistrationLink\(email, req\.body\?\.invite_token\);\s*admitted = await admitNewAccount\(email, link, req\.ip\);\s*return admitted;/.test(src));
    assert.ok(/await afterNewAccount\(result\.user, result\.signup_status, req\.ip, 'google', admitted && admitted\.signupStatus\);/.test(src),
      'the throttle goes by the admission, as for a password sign-up');
    const svc = read('src/services/authService.js');
    assert.ok(/signupStatus: signup\.signupStatus \|\| 'pending'/.test(svc), 'an account made without a stated status is an applicant');
  });

  await testAsync('accepting an invitation (or a branch access link) takes a waiting applicant out of the queue', async () => {
    const src = read('src/routes/auth.js');
    const block = src.slice(src.indexOf("router.post('/invite/accept'"), src.indexOf("router.patch('/me'"));
    assert.strictEqual((block.match(/if \(req\.user\.signup_status === 'pending'\) await signups\.markInvited\(req\.user\.id\);/g) || []).length, 2);
    assert.ok(block.indexOf('await invites.acceptInvite(') < block.lastIndexOf('signups.markInvited'), 'only after the invitation was accepted');
  });
}

// ── The throttle ──────────────────────────────────────────────────────────────
function runThrottleTests({ assert, test, section }) {
  section('Pre-pilot H — the sign-up throttle counts accounts made, per address and platform-wide, per hour');
  const { createThrottle, PER_IP_PER_HOUR, PLATFORM_PER_HOUR } = require('../services/signupService');

  test('five per address per hour; another address is not affected; an hour later it is open again', () => {
    const t = createThrottle();
    const t0 = Date.parse('2026-12-20T10:00:00Z');
    for (let i = 0; i < PER_IP_PER_HOUR; i++) { assert.ok(t.check('1.1.1.1', t0 + i).ok); t.record('1.1.1.1', t0 + i); }
    assert.deepStrictEqual(t.check('1.1.1.1', t0 + 10), { ok: false, scope: 'ip' });
    assert.ok(t.check('2.2.2.2', t0 + 10).ok);
    assert.ok(t.check('1.1.1.1', t0 + 60 * 60 * 1000 + 10).ok);
  });

  test('a platform-wide ceiling holds however the addresses are spread', () => {
    const t = createThrottle({ perIp: 1000, platform: 3 });
    const t0 = Date.parse('2026-12-20T10:00:00Z');
    ['a', 'b', 'c'].forEach((ip, i) => t.record(ip, t0 + i));
    assert.deepStrictEqual(t.check('d', t0 + 5), { ok: false, scope: 'platform' });
    assert.strictEqual(PLATFORM_PER_HOUR, 100);
  });

  test('SIGNUP_LIMIT_PER_IP_PER_HOUR sets the per-address ceiling: default 5, junk falls back, at most 1000', () => {
    const envPath = require.resolve('../config/env');
    const kept = require.cache[envPath];
    const saved = process.env.SIGNUP_LIMIT_PER_IP_PER_HOUR;
    const read = (v) => {
      if (v === undefined) delete process.env.SIGNUP_LIMIT_PER_IP_PER_HOUR; else process.env.SIGNUP_LIMIT_PER_IP_PER_HOUR = v;
      delete require.cache[envPath];
      try { return require(envPath).signupLimitPerIpPerHour; } finally { require.cache[envPath] = kept; }
    };
    try {
      assert.deepStrictEqual([read(undefined), read(''), read('abc'), read('0'), read('-3'), read('12'), read('1000'), read('99999')],
        [5, 5, 5, 5, 5, 12, 1000, 1000]);
    } finally {
      if (saved === undefined) delete process.env.SIGNUP_LIMIT_PER_IP_PER_HOUR; else process.env.SIGNUP_LIMIT_PER_IP_PER_HOUR = saved;
    }
    assert.strictEqual(PER_IP_PER_HOUR, 5, 'the test process runs with the default');
  });

  test('every e2e server raises the ceiling (each run registers a dozen accounts from one address); nothing else does', () => {
    const fs = require('fs');
    const path = require('path');
    const root = path.join(__dirname, '..', '..');
    for (const f of ['tests/e2e/support/waHarness.js', 'tests/e2e/payment-flow.js', 'tests/e2e/payment-race.js', 'tests/e2e/receipt-burst.js',
      'tests/e2e/plans.js', 'tests/e2e/brand-portal.js', 'tests/e2e/velocity.js', 'tests/e2e/inquiries.js', 'scripts/append-only-verify.js']) {
      assert.ok(/SIGNUP_LIMIT_PER_IP_PER_HOUR: '1000'/.test(fs.readFileSync(path.join(root, f), 'utf8')), f);
    }
    assert.ok(!/SIGNUP_LIMIT_PER_IP_PER_HOUR/.test(fs.readFileSync(path.join(root, 'render.yaml'), 'utf8')), 'production keeps the default');
  });
}

// ── The decision ──────────────────────────────────────────────────────────────
async function runDecisionTests({ assert, testAsync, section }) {
  section('Pre-pilot H — approve (pilot plan) or reject (reason, address blocked by fingerprint); the applicant is told without the reason');
  const notify = require('../services/notificationService');
  const signups = require('../services/signupService');
  const U = '11111111-1111-4111-8111-111111111111';
  const fixture = (rpcImpl) => {
    const args = [];
    const db = fakeDb({
      users: [{ id: U, email: 'ada@example.com', signup_status: 'pending' }],
      re_signup_requests: [{ id: 'r1', user_id: U, email: 'ada@example.com', decision: null }],
      re_signup_blocks: [],
      re_admin_actions: [],
    }, { rpc: { re_decide_signup: (a, t) => { args.push(a); return rpcImpl ? rpcImpl(a, t) : { decision: a.p_decision, plan_assigned: a.p_decision === 'approved' }; } } });
    return { db, args };
  };
  const mailbox = async (fn, outcome = { status: 'sent' }) => {
    const sent = [];
    await patched(notify, { sendEmail: async (m) => { sent.push(m); return outcome; } }, () => fn(sent));
  };

  await testAsync('approve: one call to re_decide_signup with no address hash; the applicant is emailed in their own workspace', async () => {
    const { db, args } = fixture();
    await mailbox(async (sent) => withEnv({ db }, async () => {
      const r = await signups.decide({ userId: U, decision: 'approved', actor: 'Tolu <script>' });
      assert.deepStrictEqual([r.decision, r.plan_assigned, r.applicant_email], ['approved', true, 'sent']);
      assert.strictEqual(sent.length, 1);
      assert.deepStrictEqual([sent[0].orgId, sent[0].to], [U, 'ada@example.com']);
      assert.ok(/approved/i.test(sent[0].subject));
    }));
    assert.strictEqual(args.length, 1);
    assert.deepStrictEqual([args[0].p_email_hash, args[0].p_email_hint, args[0].p_actor], [null, null, 'admin:Tolu script']);
    assert.strictEqual(db.tables.re_signup_requests[0].applicant_email_status, 'sent');
  });

  await testAsync('reject: a reason is required before the database is asked; the block is a fingerprint and a hint, never the address', async () => {
    const { db, args } = fixture();
    await mailbox(async (sent) => withEnv({ db }, async () => {
      for (const reason of [undefined, '', '   ']) {
        await assert.rejects(() => signups.decide({ userId: U, decision: 'rejected', reason }), (e) => e.statusCode === 400);
      }
      assert.strictEqual(args.length, 0);
      const r = await signups.decide({ userId: U, decision: 'rejected', reason: 'Looks like a reseller' });
      assert.strictEqual(r.decision, 'rejected');
      assert.strictEqual(sent.length, 1);
      assert.ok(!/reseller/i.test(sent[0].subject + sent[0].text + sent[0].html), 'the reason is not emailed');
    }));
    assert.strictEqual(args[0].p_email_hash, sha('ada@example.com'));
    assert.strictEqual(args[0].p_email_hint, 'a•••@example.com');
    assert.strictEqual(args[0].p_reason, 'Looks like a reseller');
  });

  await testAsync('an applicant email that cannot be delivered does not undo the decision, and is reported', async () => {
    const { db } = fixture();
    await mailbox(async () => withEnv({ db }, async () => {
      const r = await signups.decide({ userId: U, decision: 'approved' });
      assert.deepStrictEqual([r.decision, r.applicant_email, r.applicant_email_reason], ['approved', 'skipped', 'email not configured']);
    }), { status: 'skipped', reason: 'email not configured' });
    assert.deepStrictEqual([db.tables.re_signup_requests[0].applicant_email_status, db.tables.re_signup_requests[0].applicant_email_error], ['skipped', 'email not configured']);
  });

  await testAsync('a second decision is a 409; an account that is not there is a 404; before 134 it is a 503', async () => {
    const notPending = fixture(() => { throw { message: 'signup_not_pending' }; });
    await mailbox(() => withEnv({ db: notPending.db }, () => assert.rejects(() => signups.decide({ userId: U, decision: 'approved' }),
      (e) => e.statusCode === 409 && e.code === 'SIGNUP_NOT_PENDING')));
    const { db } = fixture();
    await withEnv({ db }, () => assert.rejects(() => signups.decide({ userId: '22222222-2222-4222-8222-222222222222', decision: 'approved' }), (e) => e.statusCode === 404));
    const missing = fakeDb({ users: [{ id: U, email: 'ada@example.com' }] });
    await withEnv({ db: missing }, () => assert.rejects(() => signups.decide({ userId: U, decision: 'approved' }), (e) => e.statusCode === 503));
  });

  await testAsync('markInvited moves only a pending applicant, closes their queue row and logs it; anyone else is untouched', async () => {
    const db = fakeDb({
      users: [{ id: 'p', email: 'p@example.com', signup_status: 'pending' }, { id: 'a', email: 'a@example.com', signup_status: 'approved' }],
      re_signup_requests: [{ id: 'r', user_id: 'p', decision: null }],
      re_admin_actions: [],
    });
    await withEnv({ db }, async () => {
      assert.strictEqual(await signups.markInvited('p'), true);
      assert.strictEqual(await signups.markInvited('a'), false);
    });
    assert.deepStrictEqual(db.tables.users.map((u) => u.signup_status), ['invited', 'approved']);
    assert.strictEqual(db.tables.re_signup_requests[0].decision, 'invited');
    assert.deepStrictEqual(db.tables.re_admin_actions.map((a) => a.action), ['signup.joined_by_invite']);
  });

  await testAsync('isBlocked: a missing table reads as "not blocked"; any other read error is thrown, never "not blocked"', async () => {
    const gone = fakeDb({}, { fail: (t) => (t === 're_signup_blocks' ? { code: 'PGRST205', message: "Could not find the table 'public.re_signup_blocks'" } : null) });
    await withEnv({ db: gone }, async () => assert.strictEqual(await signups.isBlocked('x@example.com'), false));
    const broken = fakeDb({}, { fail: (t) => (t === 're_signup_blocks' ? { code: '57014', message: 'canceling statement due to statement timeout' } : null) });
    await withEnv({ db: broken }, () => assert.rejects(() => signups.isBlocked('x@example.com'), (e) => e.code === '57014'));
  });

  await testAsync('lifting a block needs a reason, lifts only a live one, and is logged without the address', async () => {
    const B = '33333333-3333-4333-8333-333333333333';
    const db = fakeDb({ re_signup_blocks: [{ id: B, email_hash: sha('z@example.com'), email_hint: 'z•••@example.com', reason: 'x', lifted_at: null }], re_admin_actions: [] });
    await withEnv({ db }, async () => {
      await assert.rejects(() => signups.liftBlock({ id: B, reason: ' ' }), (e) => e.statusCode === 400);
      const lifted = await signups.liftBlock({ id: B, reason: 'Appealed by phone' });
      assert.ok(lifted.lifted_at);
      await assert.rejects(() => signups.liftBlock({ id: B, reason: 'again' }), (e) => e.statusCode === 404);
    });
    assert.strictEqual(db.tables.re_admin_actions.length, 1);
    assert.ok(!/z@example\.com/.test(JSON.stringify(db.tables.re_admin_actions)));
  });
}

// ── The admin API ─────────────────────────────────────────────────────────────
async function runAdminRouteTests({ assert, testAsync, section }) {
  section('Pre-pilot H — the admin dashboard\'s Sign-ups API: behind ADMIN_SECRET, the queue from the accounts, the count that does not depend on email');
  const env = require('../config/env');
  const notify = require('../services/notificationService');
  const SECRET = 'x'.repeat(48);
  const U = '44444444-4444-4444-8444-444444444444';
  const app = () => errorApp('/admin', require('../routes/admin'));
  const fixture = () => fakeDb({
    users: [
      { id: U, email: 'ngozi@example.com', full_name: 'Ngozi', company_name: 'NG Homes', created_at: '2026-12-20T09:00:00Z', signup_status: 'pending', signup_ip: '203.0.113.9',
        re_signup_requests: [{ id: 'r', method: 'google', ip: '203.0.113.9', admin_email_status: 'failed', admin_email_error: 'Resend returned 403' }] },
      { id: 'old', email: 'old@example.com', signup_status: 'approved' },
    ],
    re_signup_requests: [{ id: 'r', user_id: U, decision: null, admin_email_status: 'failed' }],
  }, { rpc: { re_decide_signup: (a) => ({ decision: a.p_decision, plan_assigned: true }) } });

  await testAsync('without the admin secret every Sign-ups route is refused', async () => {
    await patched(env, { adminSecret: SECRET, adminSecretIsWeak: false }, () => serve(app(), fixture(), async (go) => {
      for (const [m, u] of [['GET', '/admin/signups'], ['GET', '/admin/signups/summary'], ['POST', `/admin/signups/${U}/approve`], ['GET', '/admin/signup-blocks']]) {
        assert.strictEqual((await go(m, u)).status, 401, `${m} ${u}`);
        assert.strictEqual((await go(m, u, { token: 'y'.repeat(48) })).status, 401, `${m} ${u} wrong secret`);
      }
    }));
  });

  await testAsync('the queue lists pending accounts with name, email, company, time, IP and the notice outcome; the summary counts them', async () => {
    await patched(env, { adminSecret: SECRET, adminSecretIsWeak: false, adminNotifyEmail: 'ops@example.com' }, () =>
      patched(env.resend, { apiKey: 're_x', from: 'a@example.com' }, () => serve(app(), fixture(), async (go) => {
        const list = await go('GET', '/admin/signups', { token: SECRET });
        assert.strictEqual(list.status, 200);
        assert.deepStrictEqual(list.body.rows.map((r) => [r.user_id, r.email, r.company_name, r.ip, r.method, r.admin_email_status]),
          [[U, 'ngozi@example.com', 'NG Homes', '203.0.113.9', 'google', 'failed']]);
        const s = await go('GET', '/admin/signups/summary', { token: SECRET });
        assert.deepStrictEqual([s.body.pending, s.body.notify.configured, s.body.notify.undelivered], [1, true, 1]);
      })));
  });

  await testAsync('the summary says plainly when the notice cannot be emailed at all', async () => {
    await patched(env, { adminSecret: SECRET, adminSecretIsWeak: false, adminNotifyEmail: '' }, () => serve(app(), fixture(), async (go) => {
      const s = await go('GET', '/admin/signups/summary', { token: SECRET });
      assert.deepStrictEqual([s.body.notify.configured, /ADMIN_NOTIFY_EMAIL/.test(s.body.notify.problem)], [false, true]);
    }));
  });

  await testAsync('reject without a reason is a 400 through the route; approve answers the decision', async () => {
    await patched(env, { adminSecret: SECRET, adminSecretIsWeak: false }, () => patched(notify, { sendEmail: async () => ({ status: 'sent' }) }, () =>
      serve(app(), fixture(), async (go) => {
        const bad = await go('POST', `/admin/signups/${U}/reject`, { token: SECRET, body: {} });
        assert.strictEqual(bad.status, 400);
        const ok = await go('POST', `/admin/signups/${U}/approve`, { token: SECRET, body: { actor: 'Ops' } });
        assert.deepStrictEqual([ok.status, ok.body.decision, ok.body.plan_assigned], [200, 'approved', true]);
      })));
  });
}

// ── The browser ───────────────────────────────────────────────────────────────
function runBrowserSourceTests({ assert, test, section }) {
  section('Pre-pilot H — the waiting screen stands in for the app; the admin dashboard has a Sign-ups section with a count');
  const js = read('frontend/realestate.js');
  const html = read('frontend/index.html');

  test('enterApp shows the waiting screen instead of the app for a waiting or refused sign-up, and says so to its callers', () => {
    const enter = js.slice(js.indexOf('async function enterApp()'), js.indexOf('function showWaiting('));
    assert.ok(/if \(me\.signup_pending \|\| me\.signup_rejected\) \{\s*showWaiting\(me\);\s*return false;\s*\}/.test(enter));
    assert.ok(enter.indexOf('showWaiting(me)') < enter.indexOf('RE.state.user = me;'), 'decided before anything signs the app in');
    assert.ok(/return true;\s*\}\s*$/.test(enter.trim() + '\n}') || /initAiAssistant\(\);\s*return true;/.test(enter));
    assert.ok(/if \(!\(await enterApp\(\)\)\) return;\s*toast\('Welcome to Archta\.'/.test(js), 'sign-up does not go on to the dashboard');
  });

  test('the waiting screen exists with its two actions, and leaves RE.state.user empty so no screen renders', () => {
    assert.ok(/<main class="waiting" id="waiting" hidden/.test(html));
    assert.ok(/id="btn-waiting-check"/.test(html) && /id="btn-waiting-signout"/.test(html));
    const show = js.slice(js.indexOf('function showWaiting('), js.indexOf('function wireWaiting('));
    assert.ok(/RE\.state\.user = null;/.test(show) && /el\('app'\)\.hidden = true;/.test(show));
    assert.ok(/wireWaiting\(\);/.test(js));
  });

  test('signing out ends the session on the server: /api/auth/sessions/:id, not a /api/re path that does not exist', () => {
    const out = js.slice(js.indexOf('function signOut('), js.indexOf('function signOut(') + 1400);
    assert.ok(/authApi\('\/sessions\/' \+ signedIn\.current_session_id, \{ method: 'DELETE'/.test(out));
    assert.ok(!/api\('\/auth\/sessions\//.test(js));
  });

  test('admin: a Sign-ups section with its own icon and a pending count on the menu', () => {
    const adminHtml = read('frontend/admin.html');
    const adminJs = read('frontend/admin.js');
    assert.ok(/data-section="signups"><i class="ti ti-user-check"><\/i>Sign-ups<span class="nav-count" id="nav-signups-count" hidden><\/span>/.test(adminHtml));
    assert.ok(/signups: renderSignups,/.test(adminJs));
    assert.ok(/refreshSignupCount\(\);/.test(adminJs) && /api\('\/signups\/summary'\)/.test(adminJs));
    assert.ok(fs.existsSync(path.join(ROOT, 'frontend', 'icons', 'user-check.svg')));
    assert.ok(/Reason \(required\)/.test(adminJs) && /It is not shown or emailed to the applicant/.test(adminJs));
  });

  test('the service worker cache name moved with this batch\'s frontend change', () => {
    // v42 was this batch's; a later batch moves it on, never back.
    const v = /var SHELL_CACHE = 'archta-shell-v(\d+)';/.exec(read('frontend/service-worker.js'));
    assert.ok(v && Number(v[1]) >= 42, v && v[0]);
  });
}

module.exports = { run };
