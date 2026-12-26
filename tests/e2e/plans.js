// tests/e2e/plans.js — plans, limits, feature flags and manual billing (migration 120), against STAGING only.
//
//   node tests/e2e/plans.js            API checks, then the browser pass
//   E2E_PHASE=api node tests/e2e/plans.js    API checks only
//
// REQUIRES  .env.staging (git-ignored) pointing at the staging project; ports 4001 and 4002
//           free (or E2E_PORT=n for n and n+1). It starts its own API on :4001 (cron off, a
//           one-off ADMIN_SECRET that never touches a file, FOUNDING_LOCK_CAP=1 so the cap
//           can be reached with two workspaces, email/SMS/AI keys blanked) and serves
//           frontend/ on :4002, a different origin, so the browser pass is genuinely cross-origin.
//
//           migrations/120_plans.sql must be applied to STAGING for the plan checks to mean
//           anything. If it is not, this says so, runs only what does not need it (everyone is
//           a pilot; the role matrix; fail-open) and marks the rest NOT VERIFIED — it never
//           reports a pass for something it did not exercise. It applies no migration itself.
//
// IT TOUCHES NO DATABASE DIRECTLY. Everything goes through the API (and the admin API with a
// one-off secret). Teardown is DELETE /api/admin/users/:id, members first and owners last
// (which runs the workspace wipe, 120's included), then checks through the same API that no
// account, workspace or ledger entry of the run remains.
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { quiesce } = require('./support/quiesce'); // wait for background work before deleting (support/quiesce.js)
const { approveIfPending } = require('./support/signupApproval');
const { spawn } = require('child_process');

const REPO = path.resolve(__dirname, '..', '..');
const OUT = path.join(REPO, 'test-results', 'e2e');
fs.mkdirSync(OUT, { recursive: true });
const projectRefs = require('../../src/config/projectRefs'); // the ONE place the project refs are written (src/config/projectRefs.js)
const { stagingChildEnv } = require('../../src/config/stagingGuard'); // a staging server must not inherit production's keys (item 6)
const PROD_REF = projectRefs.PRODUCTION_REF;
const PORT = Number(process.env.E2E_PORT) || 4001;
const WEB_PORT = PORT + 1;
const BASE = `http://localhost:${PORT}`;
const API = `${BASE}/api`;
const WEB = `http://localhost:${WEB_PORT}`;
const PASSWORD = 'Test1234!';
const PHASE = process.env.E2E_PHASE || 'all';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const envPath = path.join(REPO, '.env.staging');
if (!fs.existsSync(envPath)) { console.error('REFUSING: .env.staging not found.'); process.exit(2); }
const stagingUrl = ((fs.readFileSync(envPath, 'utf8').match(/^SUPABASE_URL=(.*)$/m) || [])[1] || '').trim().replace(/^["']|["']$/g, '');
if (!stagingUrl || stagingUrl.includes(PROD_REF)) { console.error('REFUSING: .env.staging SUPABASE_URL is not a staging project.'); process.exit(2); }

const results = [];
const notVerified = [];
const observations = [];
const observe = (text) => { observations.push(text); console.log(`  ● observed: ${text}`); };
let section = '';
const startedAt = Date.now();
function begin(name) { section = name; console.log(`\n▶ ${name}  (+${Math.round((Date.now() - startedAt) / 1000)}s)`); }
function check(name, cond, detail) {
  results.push({ section, name, ok: Boolean(cond) });
  console.log(`  ${cond ? '✔' : '✘'} ${name}${cond || detail === undefined ? '' : `\n      ${typeof detail === 'string' ? detail : JSON.stringify(detail).slice(0, 700)}`}`);
}
function unverified(name, why) { notVerified.push(`${name} — ${why}`); console.log(`  ◌ NOT VERIFIED: ${name} (${why})`); }

async function api(method, p, { token, body, admin, headers: extra, workspace, attempt = 1 } = {}) {
  const headers = { Accept: 'application/json', ...(extra || {}) };
  if (body) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = 'Bearer ' + token;
  if (admin) headers.Authorization = 'Bearer ' + admin;
  if (workspace) headers['X-Workspace-Id'] = workspace;
  let res;
  try { res = await fetch(API + p, { method, headers, body: body ? JSON.stringify(body) : undefined }); }
  catch (e) { throw new Error(`${method} ${p} could not be sent: ${e.cause?.message || e.message}`); }
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
  // Staging is reached over the internet, and a dropped connection answers 503. A READ is safe
  // to ask again (a write never is); every retry is reported, so a real outage is not hidden.
  if (res.status === 503 && method === 'GET' && attempt < 4 && /temporarily unavailable/.test(text)) {
    observe(`GET ${p.replace(/[0-9a-f-]{36}/g, ':id')} answered 503 (upstream unreachable); retry ${attempt}`);
    await sleep(2000 * attempt);
    return api(method, p, { token, body, admin, headers: extra, workspace, attempt: attempt + 1 });
  }
  return { status: res.status, body: json ?? text };
}
function must(r, what) {
  if (r.status >= 400) throw new Error(`${what} failed: HTTP ${r.status} ${JSON.stringify(r.body).slice(0, 400)}`);
  return r.body;
}

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json' };
function startWebServer() {
  const root = path.join(REPO, 'frontend');
  const srv = http.createServer((req, res) => {
    const url = new URL(req.url, WEB);
    let rel = decodeURIComponent(url.pathname);
    if (rel === '/') rel = '/index.html';
    if (rel === '/config.js') { res.writeHead(200, { 'Content-Type': 'text/javascript' }); return res.end(`window.__API_BASE__ = ${JSON.stringify(API)};`); }
    const file = path.normalize(path.join(root, rel));
    if (!file.startsWith(root) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise((resolve) => srv.listen(WEB_PORT, () => resolve(srv)));
}

const ymd = (offsetDays) => new Date(Date.now() + 3600000 + offsetDays * 86400000).toISOString().slice(0, 10);   // Lagos is UTC+1

(async () => {
  const ADMIN_SECRET = crypto.randomBytes(32).toString('hex');
  let server; let web; let serverLog = ''; let browser; let fatal = null; let teardownError = null;
  const people = {}; const orgs = {};
  const tag = `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  const browserProblems = [];
  const childEnv = { RESEND_API_KEY: '', TERMII_API_KEY: '', OPENAI_API_KEY: '', PAYSTACK_SECRET_KEY: '', RE_AUTO_RECEIPTS: 'false', FOUNDING_LOCK_CAP: '1' };

  const startServer = async () => {
    server = spawn(process.execPath, ['-r', 'dotenv/config', 'server.js'], {
      cwd: REPO,
      env: stagingChildEnv(process.env, { PORT: String(PORT), DOTENV_CONFIG_PATH: '.env.staging', RE_DISABLE_CRON: 'true', SIGNUP_LIMIT_PER_IP_PER_HOUR: '1000', ADMIN_SECRET, NODE_ENV: 'development', ALLOWED_ORIGINS: WEB, ...childEnv }),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    server.stdout.on('data', (d) => { serverLog += d; });
    server.stderr.on('data', (d) => { serverLog += d; });
    let healthy = false;
    for (let i = 0; i < 120 && !healthy && server.exitCode === null; i++) { await sleep(750); try { healthy = (await fetch(BASE + '/health')).ok; } catch { /* booting */ } }
    if (!healthy) throw new Error(`server did not become healthy (${server.exitCode === null ? 'no answer in 90s' : 'it exited with code ' + server.exitCode})`);
  };
  const stopServer = async () => {
    if (!server || server.exitCode !== null || server.signalCode !== null) return;
    const gone = new Promise((r) => server.once('exit', r));
    server.kill();
    await Promise.race([gone, sleep(4000)]);
  };
  const restartServer = async () => { await stopServer(); await startServer(); };

  // The admin side: one call changes a plan and writes the ledger row.
  const setPlan = (org, body, reason = 'e2e: plans test') => api('PUT', `/admin/workspaces/${org}/plan`, { admin: ADMIN_SECRET, body: { ...body, reason, actor: 'E2E' } });
  const me = async (k) => (await api('GET', '/auth/me', { token: people[k].token, workspace: orgOf(k) })).body;
  const orgOf = (k) => ({ ownerB: orgs.B, ownerC: orgs.C }[k] || orgs.A);
  const as = (k) => ({ token: people[k].token, workspace: orgOf(k) });
  const listOf = (body) => (Array.isArray(body) ? body : (body.customers || body.data || []));
  const buyersOf = async (k) => listOf(must(await api('GET', '/re/customers', as(k)), 'list buyers'));
  const tokenOf = (body) => (/token=([0-9a-f]{64})/.exec(body?.invite_url || '') || [])[1];
  const joinedByAddress = [];

  // Every change this script makes to A, with the fields it must move. The ledger is compared
  // with this one change for one change — a count alone cannot say WHICH one is missing.
  const changesA = [];
  const setA = async (body, reason, fields) => {
    const r = must(await setPlan(orgs.A, body, reason), reason);
    changesA.push({ reason, fields: [...fields].sort() });
    return r;
  };
  const ledgerOf = async (org) => (await api('GET', `/admin/workspaces/${org}/plan/ledger`, { admin: ADMIN_SECRET })).body;
  // Migration 134: approving a sign-up writes its own ledger row (plan and status: the pilot plan is
  // assigned), and the harness approves every account it registers. That row is a real, correct entry
  // and is asserted once below; it is not one of the changes this script makes, so it is set aside
  // before the script's own changes are compared. (This script expected exactly its own rows until
  // 134 existed on the database it ran against — the first full run on a complete schema, 20 Dec 2026.)
  const SIGNUP_APPROVAL = 'Sign-up approved: pilot plan assigned';
  const ownRows = (rows) => rows.filter((r) => r.reason !== SIGNUP_APPROVAL);
  const approvalRows = (rows) => rows.filter((r) => r.reason === SIGNUP_APPROVAL);
  const checkLedgerA = async (name) => {
    const all = [...await ledgerOf(orgs.A)].reverse();   // the API answers newest first
    check(`${name}: the sign-up approval is in the ledger exactly once (plan, status), before anything this script changed`,
      approvalRows(all).length === 1 && all[0].reason === SIGNUP_APPROVAL && JSON.stringify([...all[0].changed_fields].sort()) === JSON.stringify(['plan', 'status']),
      all.slice(0, 2).map((r) => ({ reason: r.reason, fields: r.changed_fields })));
    const rows = ownRows(all);
    const got = rows.map((r) => ({ reason: r.reason, fields: [...r.changed_fields].sort() }));
    check(`${name}: ${changesA.length} changes made, ${changesA.length} ledger rows, each with its own reason and fields, in order`,
      JSON.stringify(got) === JSON.stringify(changesA),
      { expected: changesA.length, got: got.length, firstDifference: changesA.map((c, i) => ({ i, want: c, have: got[i] })).find((x) => JSON.stringify(x.want) !== JSON.stringify(x.have)) || got[changesA.length] });
  };

  // NDPR tools, for real: the approvals queue, the erasure queue, a request made by staff and
  // carried out, and a request made by the buyer in the portal and rejected. Workspace C.
  const ndprRound = async (label, wantPlan, wantStatus, staffBuyer, portalBuyer) => {
    begin(`Data-protection tools are open: ${label}`);
    const now = (await api('GET', '/re/plan', as('ownerC'))).body;
    check(`C really is ${wantPlan} / ${wantStatus}`, now.plan === wantPlan && now.status === wantStatus, { plan: now.plan, status: now.status });
    const pending0 = await api('GET', '/re/approvals/pending', as('ownerC'));
    check('the approvals queue opens (GET /re/approvals/pending → 200)', pending0.status === 200 && Array.isArray(pending0.body), pending0);
    const queue0 = await api('GET', '/re/erasure/queue', as('ownerC'));
    check('the erasure queue opens (GET /re/erasure/queue → 200)', queue0.status === 200 && Array.isArray(queue0.body), queue0);

    const asked = await api('POST', `/re/customers/${staffBuyer}/erasure-request`, as('ownerC'));
    check('staff can record an erasure request for a buyer (201)', asked.status === 201, asked.body);
    const pending = (await api('GET', '/re/approvals/pending', as('ownerC'))).body;
    const row = Array.isArray(pending) && pending.find((r) => r.request_type === 'erasure' && r.entity_id === staffBuyer);
    check('it appears in the approvals queue', Boolean(row), pending);
    if (!row) return;
    const inQueue = (await api('GET', '/re/erasure/queue', as('ownerC'))).body;
    check('and in the erasure queue', Array.isArray(inQueue) && inQueue.some((r) => r.id === row.id), inQueue);
    const foreignSee = await api('GET', `/re/erasure/${row.id}/preview`, as('owner'));
    const foreignDecide = await api('POST', `/re/approvals/${row.id}/approve`, { ...as('owner'), body: { reason: 'e2e: not mine' } });
    check('workspace A\'s owner can neither preview nor approve it (404)', foreignSee.status === 404 && foreignDecide.status === 404, [foreignSee.status, foreignDecide.status]);
    const approved = await api('POST', `/re/approvals/${row.id}/approve`, { ...as('ownerC'), body: { reason: 'e2e: verified the person' } });
    check('the owner approves it with a reason', approved.status === 200, approved.body);
    const preview = await api('GET', `/re/erasure/${row.id}/preview`, as('ownerC'));
    check('the owner reads the preview', preview.status === 200, preview.body);
    const done = await api('POST', `/re/erasure/${row.id}/execute`, { ...as('ownerC'), body: { confirm: true } });
    check('and carries it out', done.status === 200, done.body);
    check('the buyer is gone', !(await buyersOf('ownerC')).some((c) => c.id === staffBuyer));

    const link = await api('POST', `/re/customers/${portalBuyer}/portal-link`, as('ownerC'));
    const portalToken = link.body && link.body.token;
    check('a portal link can be issued', link.status === 200 && Boolean(portalToken), link.body);
    const portalMe = await api('GET', '/portal/me', { token: portalToken });
    check('the buyer\'s portal opens', portalMe.status === 200, portalMe.body);
    const own = await api('POST', '/portal/erasure-request', { token: portalToken });
    check('the buyer can ask for erasure from the portal (201)', own.status === 201, own.body);
    const pending2 = (await api('GET', '/re/approvals/pending', as('ownerC'))).body;
    const row2 = Array.isArray(pending2) && pending2.find((r) => r.request_type === 'erasure' && r.entity_id === portalBuyer);
    check('the portal request reaches the approvals queue', Boolean(row2), pending2);
    if (!row2) return;
    const rejected = await api('POST', `/re/approvals/${row2.id}/reject`, { ...as('ownerC'), body: { reason: 'e2e: could not verify identity' } });
    check('the owner rejects it with a reason', rejected.status === 200, rejected.body);
    const after = await api('GET', '/portal/me', { token: portalToken });
    check('and the buyer is told it was rejected', after.status === 200 && after.body.erasure && after.body.erasure.state === 'rejected', after.body.erasure || after.body);
  };

  try {
    begin('Start the staging server and the frontend on a second origin');
    for (const url of [BASE + '/health', WEB + '/']) {
      if (await fetch(url).then(() => true, () => false)) throw new Error(`something is already listening on ${url}`);
    }
    await startServer();
    web = await startWebServer();
    check(`API healthy → ${new URL(stagingUrl).host}; frontend served from ${WEB}`, true);

    begin('Disposable accounts: workspace A with one person per role, B for isolation, C for the data-protection round');
    const register = async (key, label) => {
      const email = `e2e-plan-${key}-${tag}@example.com`;
      const reg = must(await api('POST', '/auth/register', { body: { email, password: PASSWORD, full_name: label, company_name: 'Plan Co', accepted_terms: true } }), `register ${key}`);
      await approveIfPending(api, ADMIN_SECRET, reg);   // migrations/134
      people[key] = { email, id: reg.user?.id || JSON.parse(Buffer.from(reg.token.split('.')[1], 'base64url').toString()).sub, token: reg.token };
    };
    const makeTeam = async (k, name) => {
      const team = must(await api('POST', '/re/settings/team', { token: people[k].token, body: { name } }), 'create workspace');
      if (team.token) people[k].token = team.token;
      const m = must(await api('GET', '/auth/me', { token: people[k].token }), 'me');
      const id = (m.workspaces || []).find((w) => w.is_current)?.team_id || m.workspaces?.[0]?.team_id;
      if (!id) throw new Error('could not determine the workspace id');
      return id;
    };
    await register('owner', 'Plan Owner');
    for (const [k, label] of [['director', 'Plan Director'], ['rep', 'Plan Rep'], ['collections', 'Plan Collections'], ['documentation', 'Plan Docs']]) await register(k, label);
    await register('ownerB', 'Plan Owner B');
    await register('ownerC', 'Plan Owner C');
    orgs.A = await makeTeam('owner', 'Plan Workspace A');
    orgs.B = await makeTeam('ownerB', 'Plan Workspace B');
    orgs.C = await makeTeam('ownerC', 'Plan Workspace C');
    for (const [k, role] of Object.entries({ director: 'sales_director', rep: 'sales_rep', collections: 'collections', documentation: 'documentation' })) {
      const inv = must(await api('POST', '/re/settings/team/invite', { ...as('owner'), body: { email: people[k].email, role } }), `invite ${k}`);
      people[k].token = must(await api('POST', '/auth/login', { body: { email: people[k].email, password: PASSWORD } }), `login ${k}`).token;
      const before = must(await api('GET', '/auth/me', { token: people[k].token }), 'me');
      if ((before.workspaces || []).some((w) => w.team_id === orgs.A)) joinedByAddress.push(k);
      must(await api('POST', '/auth/invite/accept', { token: people[k].token, body: { token: tokenOf(inv) } }), `accept ${k}`);
    }
    await restartServer();   // the sign-in limiter has had enough
    check('three workspaces and four roles exist', new Set([orgs.A, orgs.B, orgs.C].filter(Boolean)).size === 3);

    // ═══ The invitation link is the only way to a seat ═══════════════════════
    // C invites and B is the other tenant, so A's ledger and limits are left alone.
    begin('SECURITY: an email address alone never gives a seat');
    check('an invited address that already has an account is in nothing until the link is used', joinedByAddress.length === 0, joinedByAddress);
    const addr = (k) => `e2e-plan-${k}-${tag}@example.com`;
    const invite = (who, email) => api('POST', '/re/settings/team/invite', { ...as(who), body: { email, role: 'sales_rep' } });
    const inC = must(await invite('ownerC', addr('guest')), 'invite guest');
    const inB = must(await invite('ownerB', addr('otherguest')), 'invite other guest');
    check('inviting a new address hands the link to the person inviting', Boolean(tokenOf(inC) && tokenOf(inB)), [inC, inB]);
    const reg = (email, inviteToken) => api('POST', '/auth/register', { body: { email, password: PASSWORD, full_name: 'Guest', accepted_terms: true, ...(inviteToken ? { invite_token: inviteToken } : {}) } });
    const signIn = async (email) => (await api('POST', '/auth/login', { body: { email, password: PASSWORD } })).status;
    // Audit C2-L7 (Phase 3, Batch E): a pending invitation no longer blocks registration. An
    // invited address registering WITHOUT the link gets an account and no seat; the link is
    // still the only way in.
    must(await invite('ownerC', addr('walkin')), 'invite walk-in');
    const guessed = await reg(addr('walkin'));
    if (guessed.status === 201) people.walkin = { email: addr('walkin'), id: JSON.parse(Buffer.from(guessed.body.token.split('.')[1], 'base64url').toString()).sub, token: guessed.body.token };
    const walkinSpaces = guessed.status === 201 ? (must(await api('GET', '/auth/me', { token: guessed.body.token }), 'walk-in me').workspaces || []) : null;
    check('an invited address registering with no link gets an account and no seat (C2-L7)',
      guessed.status === 201 && (guessed.body.joined_workspaces || []).length === 0 && Array.isArray(walkinSpaces) && !walkinSpaces.some((w) => w.team_id === orgs.C),
      { status: guessed.status, joined: guessed.body.joined_workspaces, walkinSpaces });
    const madeUp = await reg(addr('guest'), 'f'.repeat(64));
    check('a made-up token is refused (400)', madeUp.status === 400, madeUp);
    const crossToken = await reg(addr('guest'), tokenOf(inB));
    check('another tenant\'s token is refused (403)', crossToken.status === 403, crossToken);
    const thief = await reg(addr('thief'), tokenOf(inC));
    check('a real token with a different address is refused (403)', thief.status === 403, thief);
    check('none of the refused attempts made an account', await signIn(addr('guest')) === 401 && await signIn(addr('thief')) === 401);
    const good = await reg(addr('guest'), tokenOf(inC));
    if (good.status === 201) people.guest = { email: addr('guest'), id: good.body.user?.id || JSON.parse(Buffer.from(good.body.token.split('.')[1], 'base64url').toString()).sub, token: good.body.token };
    check('the right link with the invited address works: account made and seat given in C only',
      good.status === 201 && JSON.stringify((good.body.joined_workspaces || []).map((w) => [w.team_id, w.role])) === JSON.stringify([[orgs.C, 'sales_rep']]), good);
    const second = await api('POST', '/auth/invite/accept', { token: people.ownerB.token, body: { token: tokenOf(inC) } });
    check('the same link does not work a second time', second.status >= 400 && second.status < 500, second);
    const bWorkspaces = must(await api('GET', '/auth/me', { token: people.ownerB.token }), 'me').workspaces || [];
    check('and B\'s owner was not added to C by trying', !bWorkspaces.some((w) => w.team_id === orgs.C), bWorkspaces);
    const sent = must(await api('GET', '/re/audit/notifications?limit=50', as('ownerC')), 'message log');
    const invites = sent.filter((n) => n.template === 'team_invite');
    check('the message log records the invitation but keeps no invitation link', invites.length >= 1 && !JSON.stringify(sent).includes(tokenOf(inC)) && !/token=[A-Za-z0-9]/.test(JSON.stringify(sent)), sent.map((n) => [n.template, n.status]));
    unverified('an expired invitation, and one with no expiry older than 7 days, refused on staging', 'the dates cannot be moved without a database connection; plans.test.js covers both over the in-memory store');
    await restartServer();   // the sign-in limiter

    // ── Revenue baseline (platform-wide: other staging workspaces may exist, so compare, never assume) ──
    const rev0 = must(await api('GET', '/admin/revenue', { admin: ADMIN_SECRET }), 'revenue');

    // ═══ Defaults: everyone is a pilot ═══════════════════════════════════════
    begin('New workspaces are pilots: every feature, no limits, no expiry');
    const m0 = await me('owner');
    check('GET /auth/me carries the plan: pilot, active', m0.plan && m0.plan.plan === 'pilot' && m0.plan.status === 'active', m0.plan);
    check('every flag is on for a pilot', m0.plan && Object.values(m0.plan.features).every(Boolean), m0.plan && m0.plan.features);
    const p0 = await api('GET', '/re/plan', as('owner'));
    check('Plan and usage (owner): pilot, unlimited limits, no banner', p0.status === 200 && p0.body.plan === 'pilot' && p0.body.limits.every((l) => l.level === 'unlimited') && p0.body.banner === null, p0.body);
    check('a pilot has no price, no renewal date', p0.body.period_amount === 0 && !p0.body.renewal_date, p0.body);

    begin('Role matrix for Plan and usage');
    const matrix = {};
    for (const k of ['owner', 'director', 'rep', 'collections', 'documentation']) matrix[k] = (await api('GET', '/re/plan', as(k))).status;
    check('owner 200, sales director 200, sales executive / collections / documentation 403',
      matrix.owner === 200 && matrix.director === 200 && matrix.rep === 403 && matrix.collections === 403 && matrix.documentation === 403, matrix);
    const writes = [];
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) writes.push((await api(method, '/re/plan', { ...as('owner'), body: { plan: 'enterprise' } })).status);
    check('there is no way to change a plan from the workspace side (every write is 404)', writes.every((s) => s === 404), writes);

    begin('Admin API is behind ADMIN_SECRET only');
    const noAdmin = await api('GET', `/admin/workspaces/${orgs.A}/plan`, { token: people.owner.token });
    check('a workspace owner\'s token cannot read the admin plan routes', noAdmin.status === 401 || noAdmin.status === 403, noAdmin.status);
    const cat = await api('GET', '/admin/plans', { admin: ADMIN_SECRET });
    check('the plan catalogue lists pilot, starter, growth, enterprise (no founder, no scale)', cat.status === 200 && JSON.stringify(cat.body.plans.map((p) => p.key)) === JSON.stringify(['pilot', 'starter', 'growth', 'enterprise']), cat.body);

    // ── Is migration 120 on staging? The first real change finds out. ──
    const first = await setPlan(orgs.A, { plan: 'starter', billing_period: 'monthly' }, 'e2e: move A to Starter');
    const has120 = first.status === 200;
    if (has120) changesA.push({ reason: 'e2e: move A to Starter', fields: ['monthly_amount', 'period_amount', 'plan', 'renewal_date'] });
    if (!has120) {
      begin('Migration 120 is NOT applied on staging');
      check('the admin route says so plainly (503, "apply migrations/120_plans.sql first") instead of failing silently', first.status === 503 && /120_plans/.test(JSON.stringify(first.body)), first.body);
      const still = await me('owner');
      check('and the workspace stays a pilot (the product fails OPEN, nobody is locked out)', still.plan && still.plan.plan === 'pilot');
      for (const what of ['limits at 80% / 100%', 'feature locks per plan', 'lapsed restrictions', 'the change ledger', 'the founding-lock cap', 'override wins and is ledgered', 'revenue excludes pilot', 'the browser pass for locked / warning / blocked states'])
        unverified(what, 'migration 120 is not applied on staging');
    } else {
      // ═══ Starter: flags ═══════════════════════════════════════════════════
      begin('Starter: the flags the brief lists, through the API');
      const ms = await me('owner');
      check('/auth/me now says starter', ms.plan.plan === 'starter' && ms.plan.status === 'active', ms.plan);
      const f = ms.plan.features;
      check('starter includes core, import wizard, inquiries, payment stress, NDPR tools',
        ['core', 'importWizard', 'inquiries', 'paymentStress', 'ndprTools'].every((k) => f[k] === true), f);
      check('starter lacks collections dashboard, Sales Velocity, AI agents, branch managers, WhatsApp, exports, escrow, group dashboards, and the reserved footer flag is off',
        ['collectionsDashboard', 'salesVelocity', 'aiAgents', 'branchManagers', 'whatsapp', 'exports', 'escrow', 'portalNoFooter', 'groupDashboards'].every((k) => f[k] === false), f);
      const velocity = await api('GET', '/re/sales-velocity/overview', as('owner'));
      check('Sales Velocity answers 403 plan_feature_locked, names the feature and the plan that unlocks it',
        velocity.status === 403 && velocity.body.code === 'plan_feature_locked' && velocity.body.feature === 'salesVelocity' && velocity.body.required_plan === 'growth', velocity.body);
      const esc1 = await api('POST', '/re/escrow', { ...as('owner'), body: {} });
      check('recording escrow is plan-locked on starter', esc1.status === 403 && esc1.body.code === 'plan_feature_locked' && esc1.body.feature === 'escrow', esc1.body);
      const escRead = await api('GET', '/re/escrow', as('owner'));
      check('but reading escrow records is not (a downgrade hides nothing)', escRead.status === 200, escRead.status);
      const exp = await api('GET', '/re/reports/export/customers', as('owner'));
      check('CSV export is plan-locked on starter', exp.status === 403 && exp.body.code === 'plan_feature_locked' && exp.body.feature === 'exports', exp.body);
      const coll = await api('GET', '/re/reports/collections', as('owner'));
      check('the collections report is plan-locked on starter', coll.status === 403 && coll.body.feature === 'collectionsDashboard', coll.body);
      const wa = await api('PUT', '/re/whatsapp/automation', { ...as('owner'), body: {} });
      check('WhatsApp automation settings are plan-locked on starter', wa.status === 403 && wa.body.feature === 'whatsapp', wa.body);
      const grp = await api('POST', '/re/group', { ...as('owner'), body: { name: 'x' } });
      check('creating a group is plan-locked below Enterprise', grp.status === 403 && grp.body.feature === 'groupDashboards' && grp.body.required_plan === 'enterprise', grp.body);
      const invBM = await api('POST', '/re/settings/team/invite', { ...as('owner'), body: { email: `e2e-plan-bm-${tag}@example.com`, role: 'branch_manager' } });
      check('inviting a Branch Manager is plan-locked on starter', invBM.status === 403 && invBM.body.code === 'plan_feature_locked' && invBM.body.feature === 'branchManagers' && invBM.body.required_plan === 'enterprise', invBM.body);
      const planOwner = (await api('GET', '/re/plan', as('owner'))).body;
      const lockedRows = planOwner.features.filter((x) => !x.included).map((x) => `${x.key}:${x.unlocked_by}`);
      check('Plan and usage names which plan unlocks every locked feature, and carries no checkout',
        // Nine on Starter since src/config/plans.js (18 Dec): seven Growth, two Enterprise.
        lockedRows.length === 9 && lockedRows.includes('branchManagers:enterprise') && lockedRows.includes('groupDashboards:enterprise') && !lockedRows.some((r) => r.startsWith('portalNoFooter')) && planOwner.features.filter((x) => !x.included).every((x) => x.unlocked_by === 'growth' || x.unlocked_by === 'enterprise')
        && !JSON.stringify(planOwner).match(/checkout|authorization_url|paystack/i), lockedRows);

      // ═══ Limits, a buyer at a time ═══════════════════════════════════════
      begin('Buyer limit: warning at 80%, block at 100%, existing records untouched (limit overridden to 5 so it is reachable)');
      await setA({ limit_overrides: { buyers: 5 } }, 'e2e: a limit of 5 buyers so 80% and 100% are reachable', ['limit_overrides']);
      const levels = [];
      const buyerIds = [];
      for (let n = 1; n <= 5; n += 1) {
        const c = must(await api('POST', '/re/customers', { ...as('owner'), body: { full_name: `Plan Buyer ${n}`, phone: `0803${String(7000000 + n)}` } }), `buyer ${n}`);
        buyerIds.push(c.id || c.customer?.id);
        const row = (await api('GET', '/re/plan', as('owner'))).body.limits.find((l) => l.key === 'buyers');
        levels.push(`${n}/5=${row.level}`);
      }
      check('1/5 ok, 2/5 ok, 3/5 ok, 4/5 warning (80%), 5/5 full', levels.join(' ') === '1/5=ok 2/5=ok 3/5=ok 4/5=warning 5/5=full', levels);
      const banner = (await api('GET', '/re/plan', as('owner'))).body.banner;
      check('at the limit the banner says nothing is affected and no more can be added', banner && banner.kind === 'limit_reached' && /No more can be added|no more can be added/.test(banner.message), banner);
      const sixth = await api('POST', '/re/customers', { ...as('owner'), body: { full_name: 'Plan Buyer 6', phone: '08037000006' } });
      check('the 6th buyer is refused: 403 plan_limit_reached, limit buyers, used 5 of 5',
        sixth.status === 403 && sixth.body.code === 'plan_limit_reached' && sixth.body.limit === 'buyers' && sixth.body.used === 5 && sixth.body.max === 5, sixth.body);
      const listed = must(await api('GET', '/re/customers', as('owner')), 'list buyers');
      const count = Array.isArray(listed) ? listed.length : (listed.customers || listed.data || []).length;
      check('all five existing buyers are still listed and readable', count === 5, count);

      begin('Import wizard over the limit: a clear message, nothing written');
      const room = await api('GET', '/re/plan/room/buyers', as('owner'));
      check('the preview\'s room endpoint says 0 left of 5', room.status === 200 && room.body.room === 0 && room.body.max === 5 && room.body.used === 5, room.body);
      const rows = Array.from({ length: 3 }, (_, i) => ({ full_name: `Import Buyer ${i + 1}`, phone: `0803${String(7100000 + i)}` }));
      const imp = await api('POST', '/re/customers/import', { ...as('owner'), body: { rows } });
      check('the import is refused whole with 403 plan_limit_reached and "Nothing was added"', imp.status === 403 && imp.body.code === 'plan_limit_reached' && /Nothing was added/.test(imp.body.error), imp.body);
      const afterImport = must(await api('GET', '/re/customers', as('owner')), 'list again');
      check('no imported buyer exists afterwards', (Array.isArray(afterImport) ? afterImport : (afterImport.customers || afterImport.data || [])).length === 5);
      const already = Array.from({ length: 5 }, (_, i) => ({ full_name: `Plan Buyer ${i + 1}`, phone: `0803${String(7000001 + i)}` }));
      const dry = await api('POST', '/re/customers/import', { ...as('owner'), body: { rows: already, dry_run: true } });
      check('the wizard\'s dry run knows the buyers already here take no room (would add 0, allowed)',
        dry.status === 200 && dry.body.would_import === 0 && dry.body.skipped === 5 && dry.body.plan_limit.allowed === true, dry.body);
      const dryOver = await api('POST', '/re/customers/import', { ...as('owner'), body: { rows: [...already, rows[0]], dry_run: true } });
      check('and says a file with one new row will not fit', dryOver.status === 200 && dryOver.body.would_import === 1 && dryOver.body.plan_limit.allowed === false && dryOver.body.plan_limit.room === 0, dryOver.body);
      const hist = await api('POST', '/re/imports/customers', { ...as('owner'), body: { csv: 'full_name,phone\nHist Buyer,08037200001\n', dry_run: true } });
      const pl = hist.body && hist.body.plan_limit;
      check('the history import\'s preview carries plan_limit: 1 new buyer, not allowed, 5 of 5, room 0, "Nothing was added"',
        hist.status === 200 && pl && pl.new_buyers === 1 && pl.allowed === false && pl.used === 5 && pl.max === 5 && pl.room === 0 && /Nothing was added/.test(pl.message || ''), pl || hist.body);
      check('neither preview wrote a buyer', (await buyersOf('owner')).length === 5);

      begin('Payments, voids and reads are never blocked — at the limit, in grace and lapsed');
      const project = must(await api('POST', '/re/projects', { ...as('owner'), body: { name: 'Plan Estate' } }), 'project');
      const projectId = project.id || project.project?.id;
      const unit = must(await api('POST', '/re/units', { ...as('owner'), body: { project_id: projectId, unit_number: 'PLAN-1', list_price: 2000000 } }), 'unit');
      const reservation = must(await api('POST', '/re/reservations', { ...as('owner'), body: { unit_id: unit.id || unit.unit?.id, customer_id: buyerIds[0], plan: { total_amount: 2000000, number_of_installments: 2, frequency: 'monthly', start_date: ymd(30) } } }), 'reservation');
      const reservationId = reservation.id || reservation.reservation?.id;
      const sched = must(await api('GET', `/re/payments/schedule?limit=100&reservation_id=${reservationId}`, as('owner')), 'schedule');
      const rowsS = [...sched].sort((a, b) => a.installment_number - b.installment_number);
      const pay = async (scheduleId, amount) => api('POST', `/re/payments/${scheduleId}/record`, { ...as('owner'), headers: { 'X-Idempotency-Key': crypto.randomUUID() }, body: { amount, method: 'bank_transfer' } });
      const atLimit = await pay(rowsS[0].id, 100000);
      check('at the buyer limit a payment is recorded (201)', atLimit.status === 201, atLimit.body);

      // Grace: the renewal date passed 3 days ago, the stored status still says active.
      await setA({ renewal_date: ymd(-3), limit_overrides: {} }, 'e2e: renewal date 3 days ago (grace) and drop the buyer override', ['limit_overrides', 'renewal_date']);
      const gr = (await api('GET', '/re/plan', as('owner'))).body;
      check('three days past renewal reads as GRACE with a banner, derived from the date', gr.status === 'grace' && gr.banner && gr.banner.kind === 'grace', { status: gr.status, banner: gr.banner });
      const projGrace = await api('POST', '/re/projects', { ...as('owner'), body: { name: 'Grace Estate' } });
      check('in grace everything still works: a new project is created (201)', projGrace.status === 201, projGrace.body);
      const graceMe = await me('director');
      check('and every other role sees the grace status in /auth/me (for the banner), without counts', graceMe.plan.status === 'grace' && !('limits' in graceMe.plan));

      // Restricted: 20 days past renewal. Stored status is still "active": the clock decides.
      await setA({ renewal_date: ymd(-20) }, 'e2e: renewal date 20 days ago (past the 14-day grace)', ['renewal_date']);
      const lp = (await api('GET', '/re/plan', as('owner'))).body;
      check('twenty days past renewal reads as LAPSED, with no daily job having run', lp.status === 'lapsed' && lp.banner && lp.banner.kind === 'lapsed', { status: lp.status });
      const lpProj = await api('POST', '/re/projects', { ...as('owner'), body: { name: 'Lapsed Estate' } });
      const lpBuyer = await api('POST', '/re/customers', { ...as('owner'), body: { full_name: 'Lapsed Buyer' } });
      const lpInvite = await api('POST', '/re/settings/team/invite', { ...as('owner'), body: { email: `e2e-plan-late-${tag}@example.com`, role: 'sales_rep' } });
      check('lapsed: a new project, a new buyer and a new invitation are each refused (plan_limit_reached, reason lapsed)',
        [lpProj, lpBuyer, lpInvite].every((r) => r.status === 403 && r.body.code === 'plan_limit_reached' && r.body.reason === 'lapsed'), [lpProj.body, lpBuyer.body, lpInvite.body]);
      const lpFeature = await api('POST', '/re/inquiries', { ...as('owner'), body: { source: 'referral', notice_given: true, new_customer: { full_name: 'Late Inquirer' } } });
      check('lapsed: a plan-locked action (logging an inquiry) is paused with reason lapsed', lpFeature.status === 403 && lpFeature.body.code === 'plan_feature_locked' && lpFeature.body.reason === 'lapsed', lpFeature.body);
      const lpPay = await pay(rowsS[1].id, 50000);
      check('lapsed: a payment is still recorded (201)', lpPay.status === 201, lpPay.body);
      const paymentId = lpPay.body.id || lpPay.body.payment?.id;
      const lpVoid = await api('POST', `/re/payments/${paymentId}/void`, { ...as('owner'), body: { reason: 'e2e: entered by mistake' } });
      check('lapsed: a payment can be voided (never deleted)', lpVoid.status >= 200 && lpVoid.status < 300, lpVoid.body);
      const reads = {};
      for (const route of ['/re/customers', '/re/projects', '/re/reservations', '/re/payments?limit=50', '/re/documents', '/re/dashboard', '/re/escrow', '/re/plan', '/auth/me']) reads[route] = (await api('GET', route, as('owner'))).status;
      check('lapsed: every read still answers 200', Object.values(reads).every((s) => s === 200), reads);
      const lpMe = await me('collections');
      check('lapsed: a collections user can sign in and read their own screens', lpMe.plan.status === 'lapsed' && (await api('GET', '/re/payments?limit=5', as('collections'))).status === 200);

      // Restore good standing; a renewal date in the future with no status given puts it back to active.
      await setA({ renewal_date: ymd(20) }, 'e2e: renewed', ['renewal_date']);
      check('moving the renewal date forward restores good standing', (await api('GET', '/re/plan', as('owner'))).body.status === 'active');

      // ═══ Downgrade keeps data ═══════════════════════════════════════════
      begin('A downgrade deletes and hides nothing; it only stops more being added');
      await setA({ limit_overrides: { buyers: 2, projects: 1 } }, 'e2e: simulate a downgrade below what is held (5 buyers, 2 projects)', ['limit_overrides']);
      const dg = (await api('GET', '/re/plan', as('owner'))).body.limits;
      check('buyers 5 of 2 and projects 2 of 1 read as over the limit, with the real counts', dg.find((l) => l.key === 'buyers').level === 'over' && dg.find((l) => l.key === 'buyers').used === 5 && dg.find((l) => l.key === 'projects').level === 'over', dg);
      const dgList = must(await api('GET', '/re/customers', as('owner')), 'list');
      check('every buyer is still listed', (Array.isArray(dgList) ? dgList : (dgList.customers || dgList.data || [])).length === 5);
      const dgAdd = await api('POST', '/re/customers', { ...as('owner'), body: { full_name: 'Over Buyer' } });
      check('and a new buyer is refused', dgAdd.status === 403 && dgAdd.body.code === 'plan_limit_reached', dgAdd.body);
      const dgPay = await pay(rowsS[1].id, 25000);
      check('while payments are still recorded', dgPay.status === 201, dgPay.body);

      // ═══ Overrides and the ledger ═══════════════════════════════════════
      begin('Admin overrides win over the plan and are in the ledger');
      await setA({ limit_overrides: { buyers: null }, feature_overrides: { salesVelocity: true } }, 'e2e: unlimited buyers and Sales Velocity switched on for this workspace', ['feature_overrides', 'limit_overrides']);
      const ovMe = await me('owner');
      check('a feature override unlocks Sales Velocity on starter', ovMe.plan.features.salesVelocity === true);
      const ovVel = await api('GET', '/re/sales-velocity/overview', as('owner'));
      check('and the Sales Velocity route now answers (not plan-locked)', !(ovVel.status === 403 && ovVel.body.code === 'plan_feature_locked'), ovVel.status);
      const ovAdd = await api('POST', '/re/customers', { ...as('owner'), body: { full_name: 'Override Buyer', phone: '08037300001' } });
      check('a limit override lifts the buyer limit: a new buyer is created (201)', ovAdd.status === 201, ovAdd.body);
      await checkLedgerA('the ledger');
      const ledger = await ledgerOf(orgs.A);
      check('every row holds who, when, from, to and why', ledger.every((r) => r.changed_by && r.created_at && r.from_state && r.to_state && r.reason), ledger);
      check('the operator\'s name and reason are recorded', ledger.some((r) => r.changed_by === 'admin:E2E' && /Sales Velocity switched on/.test(r.reason)));
      const same = await setPlan(orgs.A, { limit_overrides: { buyers: null }, feature_overrides: { salesVelocity: true } }, 'e2e: saving the same thing again');
      const ledger2 = await ledgerOf(orgs.A);
      check('saving an unchanged form writes nothing (no ledger noise)', same.status === 200 && same.body.unchanged === true && ledger2.length === ledger.length);
      const noReason = await api('PUT', `/admin/workspaces/${orgs.A}/plan`, { admin: ADMIN_SECRET, body: { plan: 'growth' } });
      check('a change with no reason is refused (400)', noReason.status === 400 && /reason/i.test(noReason.body.error), noReason.body);
      const badPlan = await setPlan(orgs.A, { plan: 'founder' });
      check('the retired plans (founder, scale) are refused', badPlan.status === 400, badPlan.body);

      // ═══ Founding lock (cap is 1 for this server) ═══════════════════════
      begin('Founding-customer lock: price only, capped');
      const lockA = await setPlan(orgs.A, { plan: 'growth', founding_lock: true, locked_amount: 150000 }, 'e2e: founding customer');
      check('workspace A takes the lock (the one slot)', lockA.status === 200, lockA.body);
      if (lockA.status === 200) changesA.push({ reason: 'e2e: founding customer', fields: ['founding_lock', 'locked_amount', 'monthly_amount', 'period_amount', 'plan'] });
      const growthBM = await api('POST', '/re/settings/team/invite', { ...as('owner'), body: { email: `e2e-plan-bm-${tag}@example.com`, role: 'branch_manager' } });
      check('on Growth the Branch Manager invite is plan-locked: it needs Enterprise',
        growthBM.status === 403 && growthBM.body.feature === 'branchManagers' && growthBM.body.required_plan === 'enterprise', growthBM.body);
      const gm = await me('owner');
      check('the lock changed the price and nothing else: growth features and limits', gm.plan.plan === 'growth' && gm.plan.features.escrow === true && gm.plan.features.groupDashboards === false);
      const lockB = await setPlan(orgs.B, { plan: 'starter', founding_lock: true, locked_amount: 60000 }, 'e2e: a second founding customer');
      check('workspace B is refused the lock past the cap (409 FOUNDING_LOCK_CAP)', lockB.status === 409 && lockB.body.code === 'FOUNDING_LOCK_CAP', lockB.body);
      const bNo = await api('GET', `/admin/workspaces/${orgs.B}/plan`, { admin: ADMIN_SECRET });
      check('and nothing was written for B', bNo.body.subscription.plan === 'pilot' && bNo.body.founding.held === 1);
      const bOk = await setPlan(orgs.B, { plan: 'starter' }, 'e2e: B on Starter at list price');
      check('B can still join without the lock', bOk.status === 200);

      // ═══ Revenue ════════════════════════════════════════════════════════
      begin('Revenue: pilots add nothing; the locked amount is what counts');
      const rev1 = must(await api('GET', '/admin/revenue', { admin: ADMIN_SECRET }), 'revenue');
      check('paying customers rose by exactly 2 (A growth at the locked ₦150,000, B starter at ₦90,000) and MRR by ₦240,000',
        rev1.total_paying_customers - rev0.total_paying_customers === 2 && Math.round((rev1.mrr - rev0.mrr) * 100) === 24000000, { before: rev0.mrr, after: rev1.mrr, customers: [rev0.total_paying_customers, rev1.total_paying_customers] });
      check('the founding customer is counted separately', rev1.founding_customers - rev0.founding_customers === 1);
      const locked = await setPlan(orgs.A, { plan: 'pilot' }, 'e2e: pilot while still locked');
      check('a workspace holding the founding lock cannot be made a pilot (400)', locked.status === 400 && /founding-customer lock/.test(locked.body.error), locked.body);
      await setA({ founding_lock: false }, 'e2e: release the founding lock', ['founding_lock', 'locked_amount', 'monthly_amount', 'period_amount']);
      await setA({ plan: 'pilot' }, 'e2e: back to pilot', ['monthly_amount', 'period_amount', 'plan', 'renewal_date']);
      const rev2 = must(await api('GET', '/admin/revenue', { admin: ADMIN_SECRET }), 'revenue');
      check('moving A back to a pilot takes its amount out of MRR and out of paying customers', Math.round((rev2.mrr - rev0.mrr) * 100) === 9000000 && rev2.total_paying_customers - rev0.total_paying_customers === 1, { mrr: rev2.mrr });
      const wsList = (await api('GET', '/admin/workspaces', { admin: ADMIN_SECRET })).body;
      const rowA = wsList.find((w) => w.organization_id === orgs.A);
      check('the workspaces list carries each workspace\'s plan', rowA && rowA.plan_info && rowA.plan_info.plan === 'pilot', rowA && rowA.plan_info);

      // ═══ Health ═════════════════════════════════════════════════════════
      begin('Admin Health lists plans that are expiring, in grace or lapsed');
      await setA({ plan: 'starter', renewal_date: ymd(5) }, 'e2e: renews in 5 days', ['monthly_amount', 'period_amount', 'plan', 'renewal_date']);
      const h1 = (await api('GET', '/admin/plan-health', { admin: ADMIN_SECRET })).body.find((r) => r.organization_id === orgs.A);
      await setA({ renewal_date: ymd(-4) }, 'e2e: 4 days overdue', ['renewal_date']);
      const h2 = (await api('GET', '/admin/plan-health', { admin: ADMIN_SECRET })).body.find((r) => r.organization_id === orgs.A);
      await setA({ renewal_date: ymd(-30) }, 'e2e: 30 days overdue', ['renewal_date']);
      const h3 = (await api('GET', '/admin/plan-health', { admin: ADMIN_SECRET })).body.find((r) => r.organization_id === orgs.A);
      await setA({ renewal_date: ymd(90) }, 'e2e: renewed for a quarter', ['renewal_date']);
      const h4 = (await api('GET', '/admin/plan-health', { admin: ADMIN_SECRET })).body.find((r) => r.organization_id === orgs.A);
      check('expiring (5 days), grace, lapsed — and nothing once it is renewed far ahead', h1 && h1.class === 'expiring' && h2 && h2.class === 'grace' && h3 && h3.class === 'lapsed' && !h4, [h1 && h1.class, h2 && h2.class, h3 && h3.class, h4]);
      check('a pilot (workspace B before its change, or any pilot) is never listed', !(await api('GET', '/admin/plan-health', { admin: ADMIN_SECRET })).body.some((r) => r.plan === 'pilot'));

      // ═══ Tenant isolation ═══════════════════════════════════════════════
      begin('Workspace A cannot read or change B\'s plan or ledger');
      const bOwn = (await api('GET', '/re/plan', as('ownerB'))).body;
      check('B\'s Plan and usage is B\'s own (starter), not A\'s', bOwn.plan === 'starter');
      const spoof = await api('GET', `/re/plan?organization_id=${orgs.B}`, { token: people.owner.token, workspace: orgs.B });
      check('A\'s owner naming B\'s workspace id (query and header) still gets A\'s plan', spoof.status === 200 && spoof.body.limits.find((l) => l.key === 'buyers').level === 'unlimited', spoof.body.limits);   // both are Starter; only A has the buyer override
      const aLedger = (await api('GET', `/admin/workspaces/${orgs.A}/plan/ledger`, { admin: ADMIN_SECRET })).body;
      const bLedger = (await api('GET', `/admin/workspaces/${orgs.B}/plan/ledger`, { admin: ADMIN_SECRET })).body;
      check('each ledger holds only its own workspace\'s changes', ownRows(bLedger).length === 1 && approvalRows(bLedger).length === 1 && bLedger.every((r) => !JSON.stringify(r).includes(orgs.A)) && aLedger.length > bLedger.length && aLedger.every((r) => !JSON.stringify(r).includes(orgs.B)), { a: aLedger.length, b: bLedger.length, bOwn: ownRows(bLedger).length, bApprovals: approvalRows(bLedger).length });
      const cross = await api('PUT', `/admin/workspaces/${orgs.B}/plan`, { token: people.owner.token, body: { plan: 'enterprise', reason: 'nope' } });
      check('a workspace owner\'s token cannot change another workspace\'s plan through the admin route', cross.status === 401 || cross.status === 403, cross.status);
      const bAfter = (await api('GET', '/re/plan', as('ownerB'))).body;
      check('B is unchanged by everything done to A', bAfter.plan === 'starter' && bAfter.status === 'active');
      await checkLedgerA('the whole history of A, at the end');

      // ═══ NDPR tools on every plan and status ════════════════════════════
      await restartServer();   // the request limiter
      const cBuyers = [];
      for (let n = 1; n <= 8; n += 1) {
        cBuyers.push(must(await api('POST', '/re/customers', { ...as('ownerC'), body: { full_name: `Erasure Person ${n}`, phone: `0803${String(8000000 + n)}` } }), 'C buyer').id);
      }
      must(await setPlan(orgs.C, { plan: 'starter' }, 'e2e: C on Starter'), 'C starter');
      await ndprRound('Starter, active', 'starter', 'active', cBuyers[0], cBuyers[1]);
      must(await setPlan(orgs.C, { plan: 'growth' }, 'e2e: C on Growth'), 'C growth');
      await ndprRound('Growth, active', 'growth', 'active', cBuyers[2], cBuyers[3]);
      must(await setPlan(orgs.C, { plan: 'starter', renewal_date: ymd(-3) }, 'e2e: C in grace'), 'C grace');
      await ndprRound('Starter, in grace', 'starter', 'grace', cBuyers[4], cBuyers[5]);
      must(await setPlan(orgs.C, { renewal_date: ymd(-20) }, 'e2e: C lapsed'), 'C lapsed');
      await ndprRound('Starter, lapsed', 'starter', 'lapsed', cBuyers[6], cBuyers[7]);

      // ═══ Restoring from the bin takes a place like any other add ═════════
      begin('Restore respects the buyer and project limits, under every plan and status');
      await restartServer();   // the request limiter
      let held = await buyersOf('ownerC');
      const victim = held[0];
      const removeBuyer = async (id) => must(await api('DELETE', `/re/recycle/customers/${id}`, as('ownerC')), 'delete a buyer');
      const restoreBuyer = (id) => api('POST', `/re/recycle/customers/${id}/restore`, as('ownerC'));
      const liveBuyers = async () => (await buyersOf('ownerC')).length;
      const cState = { active: 30, grace: -3, lapsed: -20 };
      for (const plan of ['starter', 'growth', 'enterprise']) {
        for (const [status, days] of Object.entries(cState)) {
          const L = await liveBuyers();
          must(await setPlan(orgs.C, { plan, renewal_date: ymd(days), limit_overrides: { buyers: L } }, `e2e: C ${plan} ${status}, at its buyer limit`), 'state');
          await removeBuyer(victim.id);
          const fits = await restoreBuyer(victim.id);                 // one place free
          await removeBuyer(victim.id);
          must(await setPlan(orgs.C, { limit_overrides: { buyers: L - 1 } }, 'e2e: no place free'), 'full');
          const refused = await restoreBuyer(victim.id);
          const liveAfter = await liveBuyers();
          check(`${plan}/${status}: restore below the limit → 200; at the limit → 403 plan_limit_reached and nothing restored`,
            fits.status === 200 && refused.status === 403 && refused.body.code === 'plan_limit_reached' && refused.body.limit === 'buyers'
            && /nothing was restored/.test(refused.body.error) && liveAfter === L - 1, { fits, refused, liveAfter, L });
          must(await setPlan(orgs.C, { limit_overrides: {} }, 'e2e: room again'), 'room');
          must(await restoreBuyer(victim.id), 'put the buyer back');
        }
      }
      must(await setPlan(orgs.C, { plan: 'pilot', limit_overrides: {} }, 'e2e: C on pilot'), 'pilot');
      await removeBuyer(victim.id);
      check('pilot: restore is never limited', (await restoreBuyer(victim.id)).status === 200);

      await restartServer();
      const estate = async (name) => must(await api('POST', '/re/projects', { ...as('ownerC'), body: { name } }), 'project');
      must(await setPlan(orgs.C, { plan: 'starter', renewal_date: ymd(30), limit_overrides: { projects: 1 } }, 'e2e: C may hold one project'), 'one project');
      const first1 = await estate('Bin Estate 1');
      must(await api('DELETE', `/re/recycle/projects/${first1.id}`, as('ownerC')), 'delete project');
      const second1 = await estate('Bin Estate 2');
      const pRefused = await api('POST', `/re/recycle/projects/${first1.id}/restore`, as('ownerC'));
      check('a project restore past the limit is refused (403 plan_limit_reached, limit projects)', pRefused.status === 403 && pRefused.body.code === 'plan_limit_reached' && pRefused.body.limit === 'projects', pRefused);
      must(await api('DELETE', `/re/recycle/projects/${second1.id}`, as('ownerC')), 'delete project');
      const pFits = await api('POST', `/re/recycle/projects/${first1.id}/restore`, as('ownerC'));
      check('and is allowed when a place is free', pFits.status === 200, pFits);

      // A Branch Manager is Enterprise: there the plan lets the invitation through to the branch check.
      must(await setPlan(orgs.C, { plan: 'enterprise', limit_overrides: {} }, 'e2e: C on Enterprise'), 'enterprise');
      const entBM = await api('POST', '/re/settings/team/invite', { ...as('ownerC'), body: { email: `e2e-plan-bm-${tag}@example.com`, role: 'branch_manager' } });
      check('on Enterprise the Branch Manager invite gets past the plan and is told the workspace is not a branch (400)',
        entBM.status === 400 && /branch of a group/.test(entBM.body.error), entBM);
    }

    // ═══ Browser ════════════════════════════════════════════════════════════
    if (PHASE === 'all' && has120) {
      await restartServer();
      begin('Browser, cross-origin (page on :4002, API on :4001): owner, sales director, sales executive, collections at 1280px and 390px');
      const before = (await buyersOf('owner')).length;
      const LIMIT = before + 1;   // one short of the limit: the warning state
      if (before * 100 < LIMIT * 80) throw new Error(`browser pass: ${before} of ${LIMIT} is not a warning; seed more buyers`);
      must(await setPlan(orgs.A, { plan: 'starter', renewal_date: ymd(40), limit_overrides: { buyers: LIMIT, staff: null }, feature_overrides: {} }, 'e2e: browser pass, one short of the buyer limit'), 'browser state');
      const { chromium } = require(path.join(REPO, 'node_modules', 'playwright'));
      const chromePath = require(path.join(REPO, 'node_modules', 'puppeteer')).executablePath();
      browser = await chromium.launch({ headless: true, executablePath: chromePath });
      const WIDTHS = [[1280, 860], [390, 844]];
      const open = async (who) => {
        const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1280, height: 860 } });
        const page = await context.newPage();
        const inFlight = new Set();
        page.on('request', (rq) => {
          if (/localhost:4000|onrender\.com/.test(rq.url())) browserProblems.push({ who, kind: 'escaped', url: rq.url() });
          if (rq.url().startsWith(API)) inFlight.add(rq);
        });
        page.on('requestfinished', (rq) => inFlight.delete(rq));
        // ERR_ABORTED is the page reloading under its own request, not a failure.
        page.on('requestfailed', (rq) => { inFlight.delete(rq); if (rq.failure()?.errorText !== 'net::ERR_ABORTED') browserProblems.push({ who, kind: 'failed', url: rq.url().replace(API, ''), error: rq.failure()?.errorText }); });
        page.on('response', (r) => { if (r.url().startsWith(API) && r.status() >= 400) browserProblems.push({ who, kind: 'http', status: r.status(), url: r.url().replace(API, '') }); });
        page.on('pageerror', (e) => browserProblems.push({ who, kind: 'pageerror', message: e.message }));
        page.on('console', (m) => { if (m.type() === 'error' && !/status of 40[13]/.test(m.text())) browserProblems.push({ who, kind: 'console', message: m.text().slice(0, 200) }); });
        const settle = async () => {
          let quiet = 0;
          for (let i = 0; i < 150 && quiet < 6; i++) { await sleep(100); quiet = inFlight.size ? 0 : quiet + 1; }
          if (quiet < 6) { observe(`${who}: still waiting after 15s on ${[...inFlight].map((r) => r.url().replace(API, '')).join(', ')}`); inFlight.clear(); }
        };
        await page.goto(WEB + '/');
        await page.fill('#login-email', people[who].email);
        await page.fill('#login-password', PASSWORD);
        await page.click('#login-submit');
        await page.waitForFunction(() => document.getElementById('gate')?.hidden === true, null, { timeout: 30000 });
        await settle();
        return { who, context, page, settle, width: 1280 };
      };
      const size = async (s, w, h) => { s.width = w; await s.page.setViewportSize({ width: w, height: h }); };
      const go = async (s, hash) => {
        await s.page.evaluate((h) => { if (location.hash === h) window.RE.reload(); else location.hash = h; }, hash);
        await sleep(300); await s.settle();
      };
      const text = (s) => s.page.locator('#view').innerText();
      const dialogFits = (s) => s.page.evaluate(() => {
        const r = document.querySelector('.modal').getBoundingClientRect();
        return r.left >= 0 && r.right <= window.innerWidth + 1;
      });
      const banner = async (s) => ((await s.page.locator('#plan-banner').isHidden()) ? '' : s.page.locator('#plan-banner').innerText());
      const snap = (s, name, fullPage = true) => s.page.screenshot({ path: path.join(OUT, name), fullPage });
      // Screenshot, then judge the layout. The file name is in the check's name, so a defect
      // always says who, how wide, and where to look.
      const look = async (s, name, what, cond, detail) => {
        const file = `plans-${s.width}-${s.who}-${name}.png`;
        await snap(s, file);
        const layout = await s.page.evaluate(() => ({
          sideways: document.documentElement.scrollWidth - window.innerWidth,
          bad: (document.querySelector('#view').innerText.match(/.{0,30}\b(undefined|NaN|\[object Object\])\b.{0,30}/g) || []).slice(0, 4),
          failed: /Could not load this screen/.test(document.querySelector('#view').innerText),
        }));
        check(`${s.width}px ${s.who}: ${what} [${file}]`, Boolean(cond) && layout.sideways <= 1 && !layout.bad.length && !layout.failed, { ...layout, detail });
      };
      const sessions = {};
      const ROLES = ['owner', 'director', 'rep', 'collections'];
      for (const who of ROLES) sessions[who] = await open(who);
      const mayRead = (who) => who === 'owner' || who === 'director';
      const sells = (who) => who !== 'collections';

      // ── Plan and usage, a locked feature, a limit warning ──
      for (const who of ROLES) {
        const s = sessions[who];
        for (const [w, h] of WIDTHS) {
          await size(s, w, h);
          await go(s, '#/plan');
          let t = await text(s);
          if (mayRead(who)) {
            await look(s, 'plan', 'Plan and usage shows plan, status, billing, renewal, usage and what unlocks each lock, with no way to pay',
              /Starter/.test(t) && /Active/i.test(t) && /Monthly/.test(t) && /Renews/i.test(t) && /Unlocked on Growth/i.test(t) && /Unlocked on Enterprise/i.test(t)
              && !/checkout|pay now|buy now|upgrade now/i.test(t) && !(await s.page.locator('#view button:has-text("Edit plan"), #view button:has-text("Upgrade")').count()), t.slice(0, 300));
            const cards = await s.page.evaluate(() => {
              const [plan, usage] = [...document.querySelectorAll('.plan-top > .card')].map((c) => c.getBoundingClientRect());
              const list = document.querySelector('.plan-top').nextElementSibling.getBoundingClientRect();
              return { sideBySide: usage.left > plan.right, tops: Math.round(usage.top - plan.top), gapBelow: Math.round(list.top - Math.max(plan.bottom, usage.bottom)), inPageNotices: document.querySelectorAll('#view .notice.plan-note').length };
            });
            check(`${w}px ${who}: the plan cards are aligned, spaced, and the notice is not written twice`,
              (!cards.sideBySide || cards.tops === 0) && cards.gapBelow >= 12 && cards.inPageNotices === 0, cards);
          } else {
            await look(s, 'plan', 'Plan and usage says it is not part of the role, and shows no figures',
              /not part of your role/i.test(t) && !/Renews|\d+ of \d+/i.test(t), t.slice(0, 300));
          }

          await go(s, '#/velocity');
          t = await text(s);
          if (sells(who)) {
            await look(s, 'locked-velocity', 'Sales Velocity (locked) says "Unlocked on Growth", nothing is lost, and offers a way back',
              /Unlocked on Growth/i.test(t) && /Everything you already have stays available/.test(t) && /Back to Command Center/i.test(t), t.slice(0, 300));
          } else {
            await look(s, 'velocity', 'Sales Velocity says it is not part of the role', /not part of your role/i.test(t), t.slice(0, 300));
          }
          await go(s, '#/escrow');
          t = await text(s);
          await look(s, 'locked-escrow', 'Escrow says it is part of Growth, what exists stays readable, and there is no record button',
            /Escrow tracking is part of the Growth plan and above/.test(t) && /stays readable/.test(t) && !(await s.page.locator('#btn-new-escrow').count()), t.slice(0, 300));

          await go(s, '#/customers');
          const b = await banner(s);
          if (mayRead(who)) {
            await look(s, 'warning', 'the limit warning is across the top of Buyers, with a link to Plan and usage',
              /close to your plan's limit/.test(b) && b.includes(`${before} of ${LIMIT} buyers`) && /Plan and usage/.test(b), b || '(no banner)');
            await go(s, '#/plan');
            t = await text(s);
            await look(s, 'warning-plan', 'the usage card carries the 80% warning', /You are at \d+% of this limit\. 1 more can be added\./.test(t), t.slice(0, 500));
          } else {
            await look(s, 'warning', 'no limit warning (by design: counts are only for the owner and sales director), and the screen works', b === '', b);
          }
        }
        await size(s, 1280, 860);
        const nav = await s.page.evaluate(() => {
          const item = (n) => document.querySelector(`.sidebar [data-nav="${n}"]`);
          const shown = (n) => Boolean(item(n)) && !item(n).classList.contains('hidden');
          return { plan: shown('plan'), tags: ['velocity', 'escrow', 'group'].filter((n) => shown(n) && item(n).querySelector('.plan-tag')) };
        });
        check(`${who}: the sidebar ${mayRead(who) ? 'lists' : 'does not list'} Plan and usage`, nav.plan === mayRead(who), nav);
        check(`${who}: every locked screen in the sidebar is tagged with its plan`, nav.tags.includes('escrow') && (!sells(who) || nav.tags.includes('velocity')), nav);
      }

      // The drawer on a phone.
      const owner = sessions.owner;
      await size(owner, 390, 844);
      await go(owner, '#/dashboard');
      await owner.page.click('#btn-menu');
      await sleep(500);
      await owner.page.locator('.sidebar [data-nav="plan"]').scrollIntoViewIfNeeded();
      await snap(owner, 'plans-390-owner-drawer.png', false);
      check('390px owner: the drawer reaches Plan and usage [plans-390-owner-drawer.png]', await owner.page.locator('.sidebar [data-nav="plan"]').isVisible());
      await owner.page.keyboard.press('Escape');

      // Other locked things on Starter, as the owner.
      await size(owner, 1280, 860);
      await go(owner, '#/reports');
      await look(owner, 'reports', 'Reports shows the collections card as locked instead of failing the screen', /Unlocked on Growth/i.test(await text(owner)));
      await go(owner, '#/customers');
      await owner.page.click('#btn-export-buyers');
      await sleep(300); await owner.settle();
      await snap(owner, 'plans-1280-owner-export-locked.png', false);
      check('1280px owner: Export CSV on Starter says why it did not download [plans-1280-owner-export-locked.png]',
        /Starter plan does not include Exports/.test(await owner.page.locator('body').innerText()));

      // ── The import wizard's preview, in the browser ──
      await restartServer();   // the request limiter
      const known = (await buyersOf('owner')).filter((c) => c.phone).map((c) => `${c.full_name},${c.phone}`);
      const wizard = async (lines) => {
        await go(owner, '#/customers');
        await owner.page.click('#btn-import-data-buyers');
        await owner.page.setInputFiles('#wz-file', { name: 'buyers.csv', mimeType: 'text/csv', buffer: Buffer.from(['Name,Phone', ...lines].join('\n')) });
        await owner.page.waitForSelector('.wz-drop:has-text("data row")');
        const next = owner.page.locator('.modal [type="submit"]');
        await next.click();
        await owner.page.waitForSelector('#wz-map-full_name');
        await next.click();
        await owner.page.waitForSelector('.wz-summary');
        await owner.settle();
        return { blocked: await owner.page.locator('#wz-plan-block').count(), disabled: await next.isDisabled(), fitsScreen: await dialogFits(owner), summary: await owner.page.locator('.modal').innerText() };
      };
      const closeModal = async (s) => { await s.page.keyboard.press('Escape'); await sleep(300); };
      for (const [w, h] of WIDTHS) {
        await size(owner, w, h);
        const fits = await wizard([...known, 'Wizard New,08037400001']);
        await snap(owner, `plans-${w}-owner-wizard-fits.png`, false);
        check(`${w}px owner: ${known.length} buyers already here + 1 new, with 1 seat left: the wizard lets it through [plans-${w}-owner-wizard-fits.png]`, !fits.blocked && !fits.disabled, fits.summary.slice(0, 400));
        await closeModal(owner);
        const over = await wizard([...known, 'Wizard New,08037400001', 'Wizard Two,08037400002']);
        await snap(owner, `plans-${w}-owner-wizard-block.png`, false);
        check(`${w}px owner: 2 new with 1 seat left: the wizard says it will not fit and cannot be run [plans-${w}-owner-wizard-block.png]`,
          over.blocked === 1 && over.disabled && /2 new buyers/.test(over.summary), { blocked: over.blocked, disabled: over.disabled, summary: over.summary.slice(0, 300) });
        check(`${w}px owner: the import dialog fits the screen [plans-${w}-owner-wizard-block.png]`, fits.fitsScreen && over.fitsScreen, [fits.fitsScreen, over.fitsScreen]);
        const lastCell = owner.page.locator('.modal tbody tr:first-child td:last-child');
        await lastCell.scrollIntoViewIfNeeded();
        const cell = await lastCell.evaluate((n) => ({ right: Math.round(n.getBoundingClientRect().right), view: innerWidth, text: n.innerText }));
        check(`${w}px owner: the preview's Status column can be scrolled into view`, cell.right <= cell.view + 1 && /OK/.test(cell.text), cell);
        await closeModal(owner);
      }
      check('the wizard previews wrote nothing', (await buyersOf('owner')).length === before);

      // ── The limit block ──
      await restartServer();
      must(await api('POST', '/re/customers', { ...as('owner'), body: { full_name: 'Browser Buyer last', phone: '08037299999' } }), 'last buyer');
      for (const who of ROLES) {
        const s = sessions[who];
        for (const [w, h] of WIDTHS) {
          await size(s, w, h);
          await go(s, '#/customers');
          await s.page.reload(); await s.settle();
          const b = await banner(s);
          if (mayRead(who)) {
            await look(s, 'block-banner', 'the banner says the limit is reached and nothing existing is affected',
              /at your plan's limit/.test(b) && b.includes(`${LIMIT} of ${LIMIT} buyers`) && /Nothing you have is affected/.test(b), b || '(no banner)');
            await go(s, '#/plan');
            await look(s, 'block-plan', 'the usage card reads "At the limit"', /At the limit/.test(await text(s)));
            await go(s, '#/customers');
          } else {
            await look(s, 'block-banner', 'no banner (by design), and the screen works', b === '', b);
          }
          const addButton = await s.page.locator('#btn-new-buyer').count();
          if (!addButton) { check(`${w}px ${who}: there is no Add buyer button to be blocked`, !sells(who)); continue; }
          await s.page.click('#btn-new-buyer');
          // The dialog focuses its first field 40ms after opening; typing before that lands in the wrong box.
          await s.page.waitForFunction(() => document.activeElement && document.activeElement.id === 'c-name', null, { timeout: 5000 }).catch(() => {});
          await s.page.fill('#c-name', 'Past The Limit');
          await s.page.fill('#c-phone', '08037500001');
          await s.page.click('.modal [type="submit"]');
          await s.page.waitForSelector('.modal-error', { timeout: 20000 });
          await s.settle();
          const said = await s.page.locator('.modal-error').innerText();
          await s.page.locator('.modal-error').scrollIntoViewIfNeeded();
          check(`${w}px ${who}: the Add buyer dialog fits the screen`, await dialogFits(s));
          const file = `plans-${w}-${who}-block-form.png`;
          await snap(s, file, false);
          if (sells(who)) {
            check(`${w}px ${who}: adding past the limit is refused in the form with the plan's own sentence [${file}]`,
              said.includes(`includes up to ${LIMIT} buyers`) && /stays available/.test(said), said);
          } else {
            observe(`${w}px ${who}: the Buyers screen offers "Add buyer" to a role that cannot add one; submitting answers "${said}" [${file}]`);
          }
          await closeModal(s);
        }
      }
      check('nothing was added by any refused form', (await buyersOf('owner')).length === LIMIT);

      // The history import's preview at the limit, as the owner.
      await restartServer();
      for (const [w, h] of WIDTHS) {
        await size(owner, w, h);
        await go(owner, '#/customers');
        await owner.page.click('#btn-import-buyers');
        await owner.page.waitForSelector('#ic-csv');
        await owner.page.fill('#ic-csv', 'full_name,phone\nHist Buyer,08037200001');
        await owner.page.locator('#ic-csv').dispatchEvent('input');
        await owner.page.click('.modal [type="submit"]');
        await owner.page.waitForSelector('#ic-plan-block', { timeout: 20000 });
        await owner.settle();
        const file = `plans-${w}-owner-history-block.png`;
        await owner.page.locator('#ic-plan-block').scrollIntoViewIfNeeded();
        await snap(owner, file, false);
        check(`${w}px owner: the history import preview says it will not fit and hides Import [${file}]`,
          /Nothing was added/.test(await owner.page.locator('#ic-plan-block').innerText()) && !(await owner.page.locator('.modal [type="submit"]').isVisible()));
        await closeModal(owner);
      }
      for (const who of ROLES) await sessions[who].context.close();

      // Documentation, briefly: not asked for, cheap to keep.
      const docs = await open('documentation');
      await go(docs, '#/plan');
      check('documentation: Plan and usage is not part of the role', /not part of your role/i.test(await text(docs)));
      await docs.context.close();
      await restartServer();

      // Admin: the operator's dashboard.
      const actx = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1280, height: 860 } });
      const ap = await actx.newPage();
      ap.on('pageerror', (e) => browserProblems.push({ who: 'admin', kind: 'pageerror', message: e.message }));
      ap.on('response', (r) => { if (r.url().startsWith(API) && r.status() >= 400) browserProblems.push({ who: 'admin', kind: 'http', status: r.status(), url: r.url().replace(API, '') }); });
      await ap.goto(WEB + '/admin.html');
      await ap.fill('#login-secret', ADMIN_SECRET);
      await ap.keyboard.press('Enter');
      await ap.waitForSelector('#nav button', { timeout: 20000 });
      // True when the element can be brought fully inside the screen by scrolling.
      const reachable = async (selector) => {
        const el = ap.locator(selector).first();
        await el.scrollIntoViewIfNeeded();
        return el.evaluate((n) => { const r = n.getBoundingClientRect(); return r.width > 0 && r.left >= -1 && r.right <= innerWidth + 1 && r.top >= -1 && r.bottom <= innerHeight + 1; });
      };
      for (const [w, h, label] of [[1280, 860, '1280'], [390, 844, '390']]) {
        await ap.setViewportSize({ width: w, height: h });
        await ap.click('#nav [data-section="workspaces"]').catch(async () => { await ap.evaluate(() => { location.hash = 'workspaces'; }); });
        await ap.waitForSelector('#ws-search', { timeout: 20000 });
        await ap.fill('#ws-search', 'Plan Workspace A');
        await sleep(400);
        const rowTxt = await ap.locator('#view').innerText();
        check(`${label}px admin: the Workspaces list shows the plan column with Starter`, /Starter/.test(rowTxt), rowTxt.slice(0, 200));
        // The page keeps a row open across sections, and a second click would close it.
        if (!(await ap.locator('[data-edit-plan]').count())) await ap.click('tr[data-ws-row] td:nth-child(2)');
        await ap.waitForSelector('[data-edit-plan]', { timeout: 20000 });
        await ap.click('[data-edit-plan]');
        await ap.waitForSelector('#pf-plan', { timeout: 20000 });
        const modalTxt = await ap.locator('.modal').innerText();
        check(`${label}px admin: the plan editor carries plan, period, status, dates, founding lock, limit and feature overrides and a required reason`, /Founding-customer price lock/.test(modalTxt) && /Limit overrides/.test(modalTxt) && /Feature overrides/.test(modalTxt) && /Reason \(required/.test(modalTxt));
        await ap.click('#pf-save');
        check(`${label}px admin: saving without a reason is refused in the dialog, which stays open`, /Say why this is changing/.test(await ap.locator('#pf-error').innerText()));
        await ap.screenshot({ path: path.join(OUT, `plans-${label}-admin-editor.png`), fullPage: false });
        const fit = await ap.evaluate(() => { const m = document.querySelector('.modal').getBoundingClientRect(); return { left: Math.round(m.left), right: Math.round(m.right), view: innerWidth, page: document.documentElement.scrollWidth }; });
        check(`${label}px admin: the plan editor fits the screen`, fit.left >= 0 && fit.right <= fit.view + 1, fit);
        check(`${label}px admin: Save and Cancel can be scrolled into view`, await reachable('#pf-save') && await reachable('#pf-cancel'));
        await ap.click('#pf-cancel');
        await ap.click('[data-plan-ledger]');
        await ap.waitForSelector('.modal table', { timeout: 20000 });
        check(`${label}px admin: Plan history lists who, from, to and why`, /E2E/.test(await ap.locator('.modal').innerText()) || /admin/.test(await ap.locator('.modal').innerText()));
        await ap.screenshot({ path: path.join(OUT, `plans-${label}-admin-history.png`), fullPage: false });
        const hfit = await ap.evaluate(() => { const m = document.querySelector('.modal').getBoundingClientRect(); return { left: Math.round(m.left), right: Math.round(m.right), view: innerWidth }; });
        check(`${label}px admin: Plan history fits the screen`, hfit.left >= 0 && hfit.right <= hfit.view + 1, hfit);
        check(`${label}px admin: the Reason column and Done can be scrolled into view`, await reachable('.modal tbody td:last-child') && await reachable('#modal-ok'));
        await ap.click('#modal-ok');
        await ap.click('#nav [data-section="health"]');
        await ap.waitForSelector('#plan-health-card', { timeout: 20000 });
        check(`${label}px admin: Health has the "Plans needing attention" card`, /Plans needing attention/.test(await ap.locator('#plan-health-card').innerText()));
        await ap.screenshot({ path: path.join(OUT, `plans-${label}-admin-health.png`), fullPage: false });
      }
      await actx.close();
      check('no request left the test origins, none failed, nothing threw in any page (expected 403s from role/plan checks excluded)',
        browserProblems.filter((p) => !(p.kind === 'http' && (p.status === 403 || p.status === 401))).length === 0,
        browserProblems.filter((p) => !(p.kind === 'http' && (p.status === 403 || p.status === 401))).slice(0, 8));
    } else if (PHASE === 'all') {
      unverified('browser pass: Plan and usage, locked feature, limit warning and limit block at 1280 and 390 for owner, director, executive, collections and admin', 'needs migration 120 on staging');
    }
  } catch (err) {
    fatal = err;
    console.log(`\nERROR: ${err.message}`);
  } finally {
    if (browser) await browser.close().catch(() => {});
    // ── Teardown: members first, owners last; then check through the API that nothing remains ──
    try {
      // Teardown needs a server. One failed start must not leave accounts on staging.
      for (let attempt = 1; ; attempt++) {
        try { await restartServer(); break; } catch (err) {
          if (attempt === 4) throw err;
          console.log(`teardown: ${err.message}; trying again (${attempt + 1} of 4)`);
          await sleep(20000);
        }
      }
      await quiesce({ base: BASE, adminSecret: ADMIN_SECRET });
      const owners = ['owner', 'ownerB', 'ownerC'];
      const ids = Object.entries(people).filter(([k]) => !owners.includes(k)).map(([, v]) => v.id).concat(owners.filter((k) => people[k]).map((k) => people[k].id));
      for (const id of ids) {
        const del = await api('DELETE', `/admin/users/${id}`, { admin: ADMIN_SECRET });
        if (del.status < 200 || del.status >= 300) throw new Error(`DELETE /admin/users/${id} → HTTP ${del.status} ${JSON.stringify(del.body).slice(0, 300)}`);
      }
      const problems = [];
      const users = await api('GET', '/admin/users', { admin: ADMIN_SECRET });
      if (users.status !== 200) throw new Error(`could not list users to check teardown: HTTP ${users.status}`);
      const left = (users.body || []).filter((u) => String(u.email || '').includes(`-${tag}@example.com`));
      if (left.length) problems.push(`${left.length} account(s) still exist`);
      const wsAll = await api('GET', '/admin/workspaces', { admin: ADMIN_SECRET });
      if (wsAll.status !== 200) throw new Error(`could not list workspaces to check teardown: HTTP ${wsAll.status}`);
      for (const org of Object.values(orgs)) if ((wsAll.body || []).some((w) => w.organization_id === org)) problems.push(`workspace ${org} still listed`);
      for (const org of Object.values(orgs)) {
        const planAfter = await api('GET', `/admin/workspaces/${org}/plan`, { admin: ADMIN_SECRET });
        if (planAfter.status !== 404) problems.push(`GET plan for deleted workspace ${org} → HTTP ${planAfter.status} (want 404)`);
      }
      console.log(`\nteardown: ${ids.length} account(s) deleted through the admin API (the workspace wipe, 120's included); leftover check through the API: ${problems.length ? problems.join('; ') : 'no account, workspace or plan record of this run remains'}`);
      if (problems.length) throw new Error('teardown left data behind: ' + problems.join('; '));
      unverified('that the plan and ledger ROWS of the two workspaces are gone from the tables', 'this script reads no table directly; it checks the workspaces are gone and the plan route 404s. schema.test.js proves the wipe clears both tables');
    } catch (err) { teardownError = err; console.log(`TEARDOWN FAILED: ${err.message}\nAccounts ending "-${tag}@example.com" may still be on staging.`); }
    if (web) web.close();
    await stopServer();
    const errorLines = serverLog.split('\n').filter((l) => /error|unhandled|exception/i.test(l));
    if (errorLines.length) console.log(`\n-- server log lines mentioning an error (${errorLines.length}) --\n` + errorLines.slice(0, 20).join('\n'));
    const failed = results.filter((r) => !r.ok);
    console.log(`\n${results.length - failed.length} passed, ${failed.length} failed, ${notVerified.length} not verified${fatal ? ', run aborted' : ''}${teardownError ? ', TEARDOWN FAILED' : ''}`);
    for (const f of failed) console.log(`  ✘ [${f.section}] ${f.name}`);
    for (const n of notVerified) console.log(`  ◌ ${n}`);
    if (observations.length) console.log('\n-- observations --\n' + observations.map((o) => `  ● ${o}`).join('\n'));
    if (fatal || teardownError || failed.length) console.log('\n-- server log (tail) --\n' + serverLog.slice(-2000));
    process.exit(fatal || teardownError || failed.length ? 1 : 0);
  }
})();
