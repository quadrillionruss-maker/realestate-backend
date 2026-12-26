// tests/e2e/velocity.js — Sales Velocity Intelligence, batch B (migration 117), against STAGING only.
//
//   node tests/e2e/velocity.js
//
// REQUIRES  .env.staging (git-ignored) pointing at the staging project, with migrations up
//           to 117 applied; ports 4001 and 4002 free (or E2E_PORT=n for n and n+1). It
//           starts its own API on :4001 (cron off, a one-off ADMIN_SECRET that never
//           touches a file, email/SMS/AI keys blanked) and serves frontend/ on :4002, a
//           different origin, so the browser pass is genuinely cross-origin.
//
// WHAT IT DOES
//   Workspace A  built through the API: one person per role, inquiries at every stage,
//                reservations that are paid, pending, cancelled, completed, unlinked and
//                imported, an erased buyer and a deleted one. Every figure has an expected
//                value worked out here.
//   Workspace B  the specification's own example (500 / 300 / 180 / 45 / 30), bulk-loaded
//                with the service key, with three agents. More than 1,000 stage events, so
//                the paged reads are exercised against the real API.
//   Then         roles and tenant isolation by direct calls, assess / decisions / settings,
//                insert-only tables refused by the live database, the snapshot job, and the
//                real screen at 1280px and 390px with requests OBSERVED, never intercepted.
//   Teardown     ALWAYS: members first, owners last, through the admin API (which runs
//                117's workspace wipe), then a check that throws on any query error.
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
const PRODUCTION_FRONTEND = 'https://realestate-frontend-pi.vercel.app';
const PASSWORD = 'Test1234!';
const PHASE = process.env.E2E_PHASE || 'all';   // 'api' stops before the browser
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const envPath = path.join(REPO, '.env.staging');
if (!fs.existsSync(envPath)) { console.error('REFUSING: .env.staging not found.'); process.exit(2); }
const envText = fs.readFileSync(envPath, 'utf8');
const readVar = (k) => ((envText.match(new RegExp(`^${k}=(.*)$`, 'm')) || [])[1] || '').trim().replace(/^["']|["']$/g, '');
const stagingUrl = readVar('SUPABASE_URL');
const stagingKey = readVar('SUPABASE_SERVICE_ROLE_KEY');
if (!stagingUrl || stagingUrl.includes(PROD_REF)) { console.error(`REFUSING: .env.staging SUPABASE_URL is not a staging project.`); process.exit(2); }
if (!stagingKey) { console.error('REFUSING: .env.staging has no SUPABASE_SERVICE_ROLE_KEY.'); process.exit(2); }

const { createClient } = require(path.join(REPO, 'node_modules', '@supabase/supabase-js'));
const dbc = createClient(stagingUrl, stagingKey, { auth: { persistSession: false } });
const rd = async (q) => { const { data, error } = await q; if (error) throw new Error(`${error.code || ''} ${error.message}`); return data; };

const results = [];
let section = '';
function begin(name) { section = name; console.log(`\n▶ ${name}`); }
function check(name, cond, detail) {
  results.push({ section, name, ok: Boolean(cond) });
  console.log(`  ${cond ? '✔' : '✘'} ${name}${cond || detail === undefined ? '' : `\n      ${typeof detail === 'string' ? detail : JSON.stringify(detail).slice(0, 900)}`}`);
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const badResponses = [];
const timings = [];
const routeOf = (method, p) => `${method} ${p.split('?')[0].replace(/[0-9a-f-]{36}/g, ':id')}`;
async function api(method, p, { token, body, admin, headers: extra, workspace } = {}) {
  const headers = { Accept: 'application/json', ...(extra || {}) };
  if (body) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = 'Bearer ' + token;
  if (admin) headers.Authorization = 'Bearer ' + admin;
  if (workspace) headers['X-Workspace-Id'] = workspace;
  const started = Date.now();
  let res;
  try { res = await fetch(API + p, { method, headers, body: body ? JSON.stringify(body) : undefined }); }
  catch (e) { throw new Error(`${method} ${p} could not be sent: ${e.cause?.message || e.message}`); }
  const text = await res.text();
  timings.push({ who: 'script', route: routeOf(method, p), ms: Date.now() - started });
  let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
  if (res.status >= 500 || (res.status === 429 && !/assess/.test(p))) badResponses.push(`${routeOf(method, p)} → ${res.status} ${text.slice(0, 200)}`);
  return { status: res.status, body: json ?? text, headers: res.headers };
}
function must(r, what) {
  if (r.status >= 400) throw new Error(`${what} failed: HTTP ${r.status} ${JSON.stringify(r.body).slice(0, 400)}`);
  return r.body;
}
// A few at a time: staging is slow, and its rate limit is per 15 minutes.
async function inBatches(items, size, fn) {
  const out = [];
  for (let i = 0; i < items.length; i += size) out.push(...await Promise.all(items.slice(i, i + size).map((x, k) => fn(x, i + k))));
  return out;
}

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json' };
function startWebServer() {
  const root = path.join(REPO, 'frontend');
  const srv = http.createServer((req, res) => {
    const url = new URL(req.url, WEB);
    let rel = decodeURIComponent(url.pathname);
    if (rel === '/') rel = '/index.html';
    if (rel === '/config.js') {
      // The ONLY difference from the deployed app: where the API is. Everything else is the real file.
      res.writeHead(200, { 'Content-Type': 'text/javascript' });
      return res.end(`window.__API_BASE__ = ${JSON.stringify(API)};`);
    }
    const file = path.normalize(path.join(root, rel));
    if (!file.startsWith(root) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise((resolve) => srv.listen(WEB_PORT, () => resolve(srv)));
}

const WORKSPACE_TABLES = ['re_projects', 're_units', 're_customers', 're_reservations', 're_installment_plans', 're_installment_schedule', 're_payments',
  're_documents', 're_commissions', 're_notifications', 're_inquiries', 're_inquiry_stage_events', 're_unit_status_events',
  're_reservation_status_events', 're_approval_requests', 're_audit_log', 're_activities', 're_org_settings', 're_sales_reps', 're_tasks',
  're_velocity_snapshots', 're_velocity_recommendations', 're_velocity_decisions', 're_velocity_narrations'];

async function assertGone({ userIds, orgIds, emails, groupId }) {
  const problems = [];
  const count = async (label, q) => {
    const { count: c, error } = await q;
    if (error) throw new Error(`teardown check "${label}" could not run: ${error.message}`);
    if (c) problems.push(`${label}: ${c} row(s) remain`);
  };
  for (const id of userIds) await count(`users ${id}`, dbc.from('users').select('id', { count: 'exact', head: true }).eq('id', id));
  for (const e of emails) await count(`users by email ${e}`, dbc.from('users').select('id', { count: 'exact', head: true }).eq('email', e));
  if (groupId) await count('parent_organizations', dbc.from('parent_organizations').select('id', { count: 'exact', head: true }).eq('id', groupId));
  for (const orgId of orgIds) {
    await count(`teams ${orgId}`, dbc.from('teams').select('id', { count: 'exact', head: true }).eq('id', orgId));
    for (const t of WORKSPACE_TABLES) await count(t, dbc.from(t).select('organization_id', { count: 'exact', head: true }).eq('organization_id', orgId));
  }
  return problems;
}

(async () => {
  const ADMIN_SECRET = crypto.randomBytes(32).toString('hex');
  let server; let web; let serverLog = ''; let browser;
  const people = {};
  const orgs = {}; let groupId = null; let fatal = null; let teardownError = null;
  const browserProblems = [];
  const tag = `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  const childEnv = { RESEND_API_KEY: '', TERMII_API_KEY: '', OPENAI_API_KEY: '', PAYSTACK_SECRET_KEY: '', RE_AUTO_RECEIPTS: 'false' };

  const startServer = async () => {
    server = spawn(process.execPath, ['-r', 'dotenv/config', 'server.js'], {
      cwd: REPO,
      env: stagingChildEnv(process.env, { PORT: String(PORT), DOTENV_CONFIG_PATH: '.env.staging', RE_DISABLE_CRON: 'true', SIGNUP_LIMIT_PER_IP_PER_HOUR: '1000', ADMIN_SECRET, NODE_ENV: 'development', ALLOWED_ORIGINS: WEB, ...childEnv }),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    server.stdout.on('data', (d) => { serverLog += d; });
    server.stderr.on('data', (d) => { serverLog += d; });
    let healthy = false;
    for (let i = 0; i < 40 && !healthy; i++) { await sleep(750); try { healthy = (await fetch(BASE + '/health')).ok; } catch { /* booting */ } }
    if (!healthy) throw new Error('server did not become healthy');
  };
  const stopServer = async () => {
    if (!server || server.exitCode !== null || server.signalCode !== null) return;
    const gone = new Promise((r) => server.once('exit', r));
    server.kill();
    await Promise.race([gone, sleep(4000)]);
  };
  const restartServer = async () => { await stopServer(); await startServer(); };

  try {
    begin('Start the staging server (:4001) and the frontend on a second origin (:4002)');
    for (const url of [BASE + '/health', WEB + '/']) {
      if (await fetch(url).then(() => true, () => false)) throw new Error(`something is already listening on ${url}`);
    }
    await startServer();
    web = await startWebServer();
    check(`API healthy → ${new URL(stagingUrl).host}; frontend served from ${WEB}`, true);

    // ── Accounts ────────────────────────────────────────────────────────────
    begin('Disposable accounts: two workspaces');
    const register = async (key, label) => {
      const email = `e2e-vel-${key}-${tag}@example.com`;
      const reg = must(await api('POST', '/auth/register', { body: { email, password: PASSWORD, full_name: label, company_name: 'Velocity Co', accepted_terms: true } }), `register ${key}`);
      await approveIfPending(api, ADMIN_SECRET, reg);   // migrations/134
      const id = reg.user?.id || JSON.parse(Buffer.from(reg.token.split('.')[1], 'base64url').toString()).sub;
      people[key] = { email, id, token: reg.token };
    };
    const makeTeam = async (ownerKey, name) => {
      const team = must(await api('POST', '/re/settings/team', { token: people[ownerKey].token, body: { name } }), 'create workspace');
      if (team.token) people[ownerKey].token = team.token;
      const me = must(await api('GET', '/auth/me', { token: people[ownerKey].token }), 'me');
      const id = (me.workspaces || []).find((w) => w.is_current)?.team_id || me.workspaces?.[0]?.team_id;
      if (!id) throw new Error('could not determine the workspace id — teardown could not verify it');
      return id;
    };
    const invite = async (ownerKey, org, key, role) => {
      const inv = must(await api('POST', '/re/settings/team/invite', { token: people[ownerKey].token, workspace: org, body: { email: people[key].email, role } }), `invite ${key}`);
      people[key].token = must(await api('POST', '/auth/login', { body: { email: people[key].email, password: PASSWORD } }), `login ${key}`).token;
      // An invitee gets a seat only by using the link, even with an account already.
      must(await api('POST', '/auth/invite/accept', { token: people[key].token, body: { token: /token=([0-9a-f]{64})/.exec(inv.invite_url)[1] } }), `accept ${key}`);
    };
    await register('owner', 'Velocity Owner');
    for (const [k, label] of [['director', 'Vel Director'], ['repA', 'Ada Rep'], ['repB', 'Bola Rep'], ['collections', 'Vel Collections'], ['documentation', 'Vel Documentation'], ['bm', 'Vel Branch']]) await register(k, label);
    orgs.A = await makeTeam('owner', 'Velocity Workspace A');
    const grp = must(await api('POST', '/re/group', { token: people.owner.token, workspace: orgs.A, body: { name: 'Velocity Group' } }), 'create group');
    groupId = grp.id;
    must(await api('POST', '/re/group/branches', { token: people.owner.token, workspace: orgs.A, body: { group_id: grp.id, team_id: orgs.A } }), 'attach as a branch');
    for (const [k, role] of Object.entries({ director: 'sales_director', repA: 'sales_rep', repB: 'sales_rep', collections: 'collections', documentation: 'documentation', bm: 'branch_manager' })) await invite('owner', orgs.A, k, role);
    await register('ownerB', 'Owner Of B');
    for (const [k, label] of [['b1', 'Chidi Top'], ['b2', 'Dayo Middle'], ['b3', 'Efe Low']]) await register(k, label);
    orgs.B = await makeTeam('ownerB', 'Velocity Workspace B');
    for (const k of ['b1', 'b2', 'b3']) await invite('ownerB', orgs.B, k, 'sales_rep');
    const orgOf = (k) => (['ownerB', 'b1', 'b2', 'b3'].includes(k) ? orgs.B : orgs.A);
    const as = (k) => ({ token: people[k].token, workspace: orgOf(k) });
    const reps = {};
    for (const k of ['repA', 'repB', 'b1', 'b2', 'b3']) {
      const owner = ['b1', 'b2', 'b3'].includes(k) ? 'ownerB' : 'owner';
      const made = must(await api('POST', '/re/sales-reps', { ...as(owner), body: { user_id: people[k].id } }), `tag ${k}`);
      reps[k] = made.id || made.sales_rep?.id;
    }
    check('both workspaces and their members exist', Boolean(orgs.A && orgs.B && orgs.A !== orgs.B && Object.values(reps).every(Boolean)), reps);
    await restartServer();   // the sign-in limiter has had enough

    const lagosDay = (back) => new Date(Date.now() + 3600000 - back * 86400000).toISOString().slice(0, 10);
    const daysAgo = (back) => new Date(Date.now() - back * 86400000).toISOString();
    const from = lagosDay(89); const to = lagosDay(0);
    const Q = `?from=${from}&to=${to}`;

    // ═══ Workspace A, through the API ═══════════════════════════════════════
    begin('Workspace A: inventory, inquiries and reservations through the API');
    const o = as('owner');
    const mkProject = async (name) => { const p = must(await api('POST', '/re/projects', { ...o, body: { name } }), `project ${name}`); return p.id || p.project?.id; };
    const p1 = await mkProject('Velocity Heights');
    const p2 = await mkProject('Velocity Gardens');
    const units = [];
    await inBatches(Array.from({ length: 14 }, (_, k) => k), 4, async (k) => {
      const u = must(await api('POST', '/re/units', { ...o, body: { project_id: k < 11 ? p1 : p2, unit_number: `V-${k + 1}`, list_price: (k + 1) * 2000000, unit_type: 'Terrace', bedrooms: 3 } }), `unit ${k + 1}`);
      units[k] = u.id || u.unit?.id;
    });

    // group → [count, assigned rep]. Every inquiry is 10 days old.
    const plan = [];
    const add = (group, n, extra = {}) => { for (let k = 0; k < n; k += 1) plan.push({ group, k, ...extra }); };
    add('only', 6); add('qual', 5); add('insp', 6); add('res', 6); add('erase', 1); add('gone', 1);
    const made = await inBatches(plan, 4, async (row, n) => {
      const rep = n % 2 === 0 ? reps.repA : reps.repB;
      const r = must(await api('POST', '/re/inquiries', {
        ...o,
        body: {
          source: n % 3 === 0 ? 'instagram' : 'referral', notice_given: true, project_id: p1, assigned_rep_id: rep, inquired_at: lagosDay(10),
          new_customer: { full_name: `Velocity ${row.group} ${row.k + 1}`, phone: `0803200${String(n).padStart(4, '0')}` },
          ...(n % 2 === 0 ? { budget: 10000000 } : {}),
        },
      }), `inquiry ${row.group} ${row.k}`);
      return { ...row, id: r.id, customer: r.customer.id, rep };
    });
    const of = (group) => made.filter((m) => m.group === group);
    const stage = async (id, body) => must(await api('POST', `/re/inquiries/${id}/stage`, { ...o, body }), 'stage');
    await inBatches([...of('qual'), ...of('insp'), ...of('res')], 4, (m) => stage(m.id, { stage: 'qualified', entered_at: lagosDay(8) }));
    await inBatches([...of('insp'), ...of('res')], 4, (m) => stage(m.id, { stage: 'inspection', entered_at: lagosDay(6), ...(m.group === 'insp' && m.k < 3 ? { objection: 'price' } : {}) }));
    await inBatches(of('insp').slice(0, 3), 3, async (m) => must(await api('POST', `/re/inquiries/${m.id}/lost`, { ...o, body: { loss_reason: 'not_ready' } }), 'lost'));

    // res 1..6: 1 paid and completed, 2-3 paid, 4-5 unpaid, 6 cancelled.
    // Migration 125: closing a reservation that has money recorded needs a reason of at least 10
    // characters (CLOSE_REASON_REQUIRED), and cancelling it also needs an outcome (CLOSE_OUTCOME_REQUIRED).
    const res = of('res');
    const reservations = [];
    for (const [k, m] of res.entries()) {
      const r = must(await api('POST', '/re/reservations', { ...o, body: { unit_id: units[k], customer_id: m.customer, inquiry_id: m.id,
        plan: { total_amount: 900000, number_of_installments: 3, frequency: 'monthly', start_date: lagosDay(0) } } }), `reserve ${k}`);
      reservations.push(r.reservation.id);
    }
    const pay = async (reservationId) => {
      const plans = await rd(dbc.from('re_installment_plans').select('id, re_installment_schedule(id, due_date)').eq('reservation_id', reservationId));
      const first = plans[0].re_installment_schedule.sort((a, b) => a.due_date.localeCompare(b.due_date))[0];
      must(await api('POST', `/re/payments/${first.id}/record`, { ...o, body: { amount: 300000, method: 'bank_transfer' } }), 'payment');
    };
    for (const k of [0, 1, 2]) await pay(reservations[k]);
    must(await api('PATCH', `/re/reservations/${reservations[0]}/status`, { ...o, body: { status: 'completed', reason: 'Closed by the velocity test after a recorded payment' } }), 'complete');
    must(await api('PATCH', `/re/reservations/${reservations[5]}/status`, { ...o, body: { status: 'cancelled', outcome: 'refunded', reason: 'Cancelled by the velocity test, nothing was paid' } }), 'cancel');

    // A reservation with no inquiry, and one brought in by an import.
    const buyer = async (name, phone) => { const c = must(await api('POST', '/re/customers', { ...o, body: { full_name: name, phone } }), name); return c.id || c.customer?.id; };
    const walkIn = await buyer('No Inquiry Buyer', '08032009001');
    must(await api('POST', '/re/reservations', { ...o, body: { unit_id: units[6], customer_id: walkIn, inquiry_id: null } }), 'unlinked reservation');
    const imported = await buyer('Imported Buyer', '08032009002');
    await rd(dbc.from('re_reservations').insert({ organization_id: orgs.A, unit_id: units[7], customer_id: imported, status: 'reserved', property_type: 'off_plan', created_via: 'import' }));

    // One buyer erased (their inquiry stays, anonymous) and one deleted (their inquiry is left out).
    const erase = of('erase')[0];
    must(await api('POST', `/re/customers/${erase.customer}/erasure-request`, { ...o, body: {} }), 'erasure request');
    const reqId = must(await api('GET', '/re/erasure/queue', o), 'queue').find((r) => r.buyer.id === erase.customer)?.id;
    must(await api('POST', `/re/approvals/${reqId}/approve`, { ...o, body: { reason: 'Asked for it' } }), 'approve');
    must(await api('POST', `/re/erasure/${reqId}/execute`, { ...o, body: { confirm: true } }), 'execute');
    must(await api('DELETE', `/re/recycle/customers/${of('gone')[0].customer}`, o), 'delete a buyer');
    check('workspace A is seeded', reservations.length === 6);

    begin('Workspace A: every figure against what was entered');
    await restartServer();
    let t0 = Date.now();
    const A = must(await api('GET', `/re/sales-velocity/overview${Q}`, o), 'overview A');
    const loadA = Date.now() - t0;
    const stageCounts = (m) => Object.fromEntries(m.funnel.stages.map((s) => [s.key, s.count]));
    check('funnel: 24 inquiries (the anonymous one counted, the deleted buyer\'s not), 17 qualified, 12 inspected, 5 reserved, 3 paid, 1 completed',
      same(stageCounts(A), { inquiry: 24, qualified: 17, inspection: 12, reservation: 5, initial_payment: 3, completed: 1 }), stageCounts(A));
    const rp = A.overview.reservation_to_payment;
    check('reservation to payment: 6 eligible = 3 paid, 2 still pending, 1 cancelled',
      same([rp.eligible, rp.paid, rp.pending, rp.cancelled], [6, 3, 2, 1]), rp);
    const at = A.attribution;
    check('attribution: 6 linked (the cancelled one was still made), 1 with no inquiry, 1 imported left out, 1 deleted-buyer inquiry left out',
      same([at.attributed, at.unattributed, at.imported_or_unknown_excluded, at.deleted_buyer_inquiries_excluded], [6, 1, 1, 1]), at);
    check('below 20 qualified there is no conversion rate, only the specification\'s wording',
      A.overview.inquiry_to_reservation.rate === null && /Not enough qualified inquiries/.test(A.overview.inquiry_to_reservation.message), A.overview.inquiry_to_reservation);
    check('absorption and ageing say the history is insufficient rather than inventing it',
      A.inventory.absorption.period.rate === null && /Insufficient historical inventory data/.test(JSON.stringify(A.inventory)), A.inventory.absorption.period);
    check('the loss and objection codes recorded after inspection are there as evidence',
      A.history.length >= 3 && A.inventory.units === 14, { history: A.history.length, units: A.inventory.units });
    check('the owner gets agent figures for both reps, unranked', Boolean(A.agents) && A.agents.ranked === false && A.agents.rows.length >= 2, A.agents && { ranked: A.agents.ranked, rows: A.agents.rows.length });
    const drill = async (who, key) => api('GET', `/re/sales-velocity/drilldown${Q}&key=${encodeURIComponent(key)}`, as(who));
    const dInq = must(await drill('owner', 'stage:inquiry'), 'drill');
    check('opening "Inquiries" lists 24, one of them shown as anonymised with no name',
      dInq.total === 24 && dInq.inquiries.filter((i) => i.anonymised && i.name === 'Anonymised inquiry').length === 1, dInq.total);

    // ═══ Roles ══════════════════════════════════════════════════════════════
    begin('Every role, by direct calls to the server');
    const status = async (who, method, p, body) => (await api(method, p, { ...as(who), body })).status;
    const UUID = crypto.randomUUID();
    const decisionBody = { decision: 'accepted', reason: 'will_investigate' };
    for (const who of ['collections', 'documentation']) {
      const got = await Promise.all([
        status(who, 'GET', `/re/sales-velocity/overview${Q}`), status(who, 'GET', `/re/sales-velocity/drilldown${Q}&key=stage:inquiry`),
        status(who, 'GET', '/re/sales-velocity/narration'), status(who, 'POST', '/re/sales-velocity/assess', {}),
        status(who, 'POST', `/re/sales-velocity/recommendations/${UUID}/decision`, decisionBody), status(who, 'PUT', '/re/sales-velocity/settings', { ai_narration: true }),
      ]);
      check(`${who}: all six endpoints refuse (403)`, got.every((s) => s === 403), got);
    }
    for (const who of ['repA', 'bm']) {
      const view = must(await api('GET', `/re/sales-velocity/overview${Q}`, as(who)), `overview ${who}`);
      check(`${who}: reads the figures, with no agent figures and no recommendations anywhere in the response`,
        !('agents' in view) && !('by_agent' in view.time_to_reservation) && view.recommendations === null && !/Ada Rep|Bola Rep/.test(JSON.stringify(view)), Object.keys(view));
      const refused = await Promise.all([
        status(who, 'POST', '/re/sales-velocity/assess', {}), status(who, 'POST', `/re/sales-velocity/recommendations/${UUID}/decision`, decisionBody),
        status(who, 'PUT', '/re/sales-velocity/settings', { ai_narration: true }),
        status(who, 'GET', `/re/sales-velocity/drilldown${Q}&key=agent:${reps.repB}:assigned`),
      ]);
      check(`${who}: cannot assess, decide, change settings or open an agent's figures (403)`, refused.every((s) => s === 403), refused);
    }
    const repView = must(await api('GET', `/re/sales-velocity/overview${Q}`, as('repA')), 'rep');
    // Reps alternate over the order the inquiries were made in: repA has the even ones. The deleted buyer's (index 24) is left out.
    check('a Sales Executive\'s funnel is their own inquiries (12), and inventory is the workspace\'s (14 units)',
      repView.overview.inquiries.value === 12 && repView.inventory.units === 14 && repView.viewer.own_records === true, [repView.overview.inquiries.value, repView.inventory.units]);
    const repDrill = must(await drill('repA', 'stage:inquiry'), 'rep drill');
    const repIds = new Set(made.filter((m) => m.rep === reps.repA).map((m) => m.id));
    check('…and opening it lists only theirs', repDrill.total === 12 && repDrill.inquiries.every((i) => repIds.has(i.id)), repDrill.total);
    check('the director reads agent figures and may assess', (await status('director', 'GET', `/re/sales-velocity/drilldown${Q}&key=agent:${reps.repA}:assigned`)) === 200);
    check('a missing key is 400 and an unknown one 404', (await status('owner', 'GET', `/re/sales-velocity/drilldown${Q}`)) === 400 && (await drill('owner', '__proto__')).status === 404);
    check('a period longer than three years, or backwards, is a 400',
      (await status('owner', 'GET', '/re/sales-velocity/overview?from=2019-01-01&to=2026-01-01')) === 400 && (await status('owner', 'GET', `/re/sales-velocity/overview?from=${to}&to=${from}`)) === 400);

    // ═══ Workspace B: the specification's example ════════════════════════════
    begin('Workspace B: the specification\'s example, loaded with the service key');
    const chunked = async (table, rows, cols = 'id') => {
      const out = [];
      for (let i = 0; i < rows.length; i += 250) out.push(...await rd(dbc.from(table).insert(rows.slice(i, i + 250)).select(cols)));
      return out;
    };
    const [projB] = await rd(dbc.from('re_projects').insert({ organization_id: orgs.B, name: 'Spec Estate' }).select('id'));
    const N = 500;
    const custB = await chunked('re_customers', Array.from({ length: N }, (_, i) => ({ organization_id: orgs.B, full_name: `Spec Buyer ${i}` })), 'id, full_name');
    const custAt = new Map(custB.map((c) => [Number(c.full_name.split(' ')[2]), c.id]));
    const ageOf = (i) => 40 + (i % 40);
    // Agent 1 gets the first 25 reservers, agent 2 the next 15, agent 3 the last 5; everyone else is shared evenly.
    const repOf = (i) => (i < 25 ? reps.b1 : i < 40 ? reps.b2 : i < 45 ? reps.b3 : [reps.b1, reps.b2, reps.b3][i % 3]);
    const inqB = await chunked('re_inquiries', Array.from({ length: N }, (_, i) => ({
      organization_id: orgs.B, customer_id: custAt.get(i), project_id: projB.id, source: i % 2 ? 'instagram' : 'referral', assigned_rep_id: repOf(i),
      notice_given_at: daysAgo(ageOf(i)), inquired_at: daysAgo(ageOf(i)),
      budget: i % 5 === 0 ? null : [8000000, 20000000, 35000000][i % 3],
    })), 'id, customer_id');
    const inqOf = new Map(inqB.map((r) => [r.customer_id, r.id]));
    const ev = (i, stageKey, after, extra = {}) => ({ organization_id: orgs.B, inquiry_id: inqOf.get(custAt.get(i)), stage_key: stageKey, entered_at: daysAgo(ageOf(i) - after), loss_reason: null, objection: null, ...extra });
    const events = [];
    for (let i = 0; i < 300; i += 1) events.push(ev(i, 'qualified', 1));
    for (let i = 0; i < 180; i += 1) events.push(ev(i, 'inspection', 3, i >= 45 && i % 2 === 0 ? { objection: 'price' } : {}));
    for (let i = 400; i < 500; i += 1) events.push(ev(i, 'lost', 2, { loss_reason: 'unreachable' }));
    await chunked('re_inquiry_stage_events', events);
    const unitsB = await chunked('re_units', Array.from({ length: 60 }, (_, k) => ({
      organization_id: orgs.B, project_id: projB.id, unit_number: `S-${k + 1}`, unit_type: 'Terrace', bedrooms: 3,
      list_price: [10000000, 25000000, 40000000][k % 3], status: k < 45 ? 'reserved' : 'available',
    })), 'id, unit_number');
    const unitAt = new Map(unitsB.map((u) => [Number(u.unit_number.slice(2)) - 1, u.id]));
    const resB = await chunked('re_reservations', Array.from({ length: 45 }, (_, i) => ({
      organization_id: orgs.B, unit_id: unitAt.get(i), customer_id: custAt.get(i), inquiry_id: inqOf.get(custAt.get(i)),
      status: 'reserved', property_type: 'off_plan', created_via: 'app', created_at: daysAgo(ageOf(i) - 8),
    })), 'id, customer_id');
    const resOf = new Map(resB.map((r) => [r.customer_id, r.id]));
    const plansB = await chunked('re_installment_plans', Array.from({ length: 30 }, (_, i) => ({
      organization_id: orgs.B, reservation_id: resOf.get(custAt.get(i)), total_amount: 1000000, number_of_installments: 2, start_date: lagosDay(20),
    })));
    const schedB = await chunked('re_installment_schedule', plansB.map((p) => ({ organization_id: orgs.B, plan_id: p.id, installment_number: 1, due_date: lagosDay(20), amount_due: 500000 })));
    await chunked('re_payments', schedB.map((s) => ({ organization_id: orgs.B, schedule_id: s.id, amount: 500000, method: 'bank_transfer', paid_at: daysAgo(20), created_at: daysAgo(20) })));
    check('500 inquiries, 1,080 written events, 45 reservations and 30 payments are loaded', inqB.length === 500 && events.length === 580 && resB.length === 45);

    begin('Workspace B: the live figures against the specification');
    await restartServer();
    t0 = Date.now();
    const B = must(await api('GET', `/re/sales-velocity/overview${Q}`, as('ownerB')), 'overview B');
    const loadB = Date.now() - t0;
    check('500 inquiries, 300 qualified, 180 inspected, 45 reserved, 30 paid (more than 1,000 event rows read)',
      same(stageCounts(B), { inquiry: 500, qualified: 300, inspection: 180, reservation: 45, initial_payment: 30, completed: 0 }), stageCounts(B));
    const pct = B.funnel.conversions.slice(0, 4).map((c) => Math.round(c.rate * 1000) / 10);
    check('the stage conversions are 60%, 60%, 25% and 66.7%', same(pct, [60, 60, 25, 66.7]), pct);
    check('the potential bottleneck is inspection to reservation', B.bottleneck.from_key === 'inspection' && B.bottleneck.to_key === 'reservation', B.bottleneck);
    check('it is worded as potential, never as a cause', /potential bottleneck/i.test(B.explanations.bottleneck.detected) && !/because|caused by/i.test(B.explanations.bottleneck.detected), B.explanations.bottleneck.detected);
    check('headline inquiry to reservation is 45 of 300 qualified (15%), high reliability',
      B.overview.inquiry_to_reservation.numerator === 45 && B.overview.inquiry_to_reservation.denominator === 300 && B.overview.inquiry_to_reservation.reliability === 'high', B.overview.inquiry_to_reservation);
    const ranked = B.agents.rows.filter((r) => r.rank).sort((a, b) => a.rank - b.rank).map((r) => r.name);
    check('three agents with enough mature inquiries are ranked, strongest first, by name', B.agents.ranked === true && same(ranked, ['Chidi Top', 'Dayo Middle', 'Efe Low']), [B.agents.ranked, ranked]);
    check('price bands convert only now that budget coverage passes (80%), and the coverage is shown', B.price_bands.budget_coverage.share === 0.8 && B.price_bands.conversion_shown === true && B.price_bands.bands.length === 3 && B.price_bands.bands.every((b) => b.conversion), B.price_bands.budget_coverage);
    check('workspace A\'s records are nowhere in B\'s figures, and B\'s nowhere in A\'s', !/Velocity Heights|Ada Rep/.test(JSON.stringify(B)) && !/Spec Estate|Chidi Top/.test(JSON.stringify(A)));

    // ═══ Tenant isolation, both directions ═══════════════════════════════════
    begin('Two workspaces: neither can reach the other');
    const spoof = await api('GET', `/re/sales-velocity/overview${Q}`, { token: people.owner.token, workspace: orgs.B });
    check('A\'s owner naming B\'s workspace in X-Workspace-Id still gets A', spoof.status === 200 && spoof.body.overview.inquiries.value === 24, spoof.body.overview?.inquiries);
    const bKeys = B.agents.rows[0].assigned.drill;
    check('A\'s owner cannot open a figure of one of B\'s agents (404)', (await drill('owner', bKeys)).status === 404, bKeys);
    const bDrill = must(await api('GET', `/re/sales-velocity/drilldown${Q}&key=stage:inquiry`, as('ownerB')), 'drill B');
    check('B\'s drill-down lists B\'s 500 (first 500), all its own', bDrill.total === 500 && bDrill.inquiries.every((i) => i.name.startsWith('Spec Buyer')), bDrill.total);

    // ═══ Assess, decisions, settings ═════════════════════════════════════════
    begin('Assess now, decisions, settings and the AI wording');
    const first = await api('POST', '/re/sales-velocity/assess', { ...as('ownerB'), body: {} });
    check('B\'s owner assesses: snapshots written, recommendations raised', first.status === 200 && first.body.recommendations_raised >= 1 && first.body.snapshots_written >= 1, first.body);
    const second = await api('POST', '/re/sales-velocity/assess', { ...as('ownerB'), body: {} });
    check('a second assess straight away is a 429 ASSESS_RATE_LIMITED', second.status === 429 && second.body.code === 'ASSESS_RATE_LIMITED', second.body);
    await restartServer();
    const third = await api('POST', '/re/sales-velocity/assess', { ...as('ownerB'), body: {} });
    check('…still refused after a restart (read from the audit log)', third.status === 429, third.status);
    const afterAssess = must(await api('GET', `/re/sales-velocity/overview${Q}`, as('ownerB')), 'after');
    const recs = afterAssess.recommendations.items;
    check('the recommendations are listed, open, with their evidence', recs.length >= 1 && recs.every((r) => r.status === 'open' && r.title && r.detail), recs.map((r) => r.title));
    const rec = recs[0];
    const decide = (who, id, body) => api('POST', `/re/sales-velocity/recommendations/${id}/decision`, { ...as(who), body });
    check('a reason that does not fit the decision is a 400', (await decide('ownerB', rec.id, { decision: 'accepted', reason: 'disagree' })).status === 400);
    check('A\'s owner deciding B\'s recommendation gets a 404', (await decide('owner', rec.id, decisionBody)).status === 404);
    check('an unknown recommendation is a 404', (await decide('ownerB', UUID, decisionBody)).status === 404);
    const decided = await decide('ownerB', rec.id, { decision: 'deferred', reason: 'waiting_for_data' });
    const again = await decide('ownerB', rec.id, { decision: 'deferred', reason: 'waiting_for_data' });
    const decisions = await rd(dbc.from('re_velocity_decisions').select('id, decision, decided_by').eq('organization_id', orgs.B));
    check('a decision is recorded once, even double-clicked', decided.status === 201 && again.status === 201 && again.body.duplicate === true && decisions.length === 1, [decided.status, again.body, decisions.length]);
    const listed = must(await api('GET', `/re/sales-velocity/overview${Q}`, as('ownerB')), 'listed').recommendations.items.find((r) => r.id === rec.id);
    check('it shows who decided, when and why', listed.status === 'deferred' && listed.decision.decided_by === 'Owner Of B' && listed.decision.reason === 'Waiting for more data', listed.decision);
    check('switching AI wording needs a true or false', (await status('ownerB', 'PUT', '/re/sales-velocity/settings', { ai_narration: 'yes' })) === 400);
    const on = await api('PUT', '/re/sales-velocity/settings', { ...as('ownerB'), body: { ai_narration: true } });
    const narr = await api('GET', '/re/sales-velocity/narration', as('ownerB'));
    check('with it on and no OpenAI key, the narration answers 200 with no AI text and no error', on.status === 200 && on.body.ai_narration === true && narr.status === 200 && narr.body.source !== 'ai', [on.body, narr.body]);
    check('the rule-based summary is there regardless', /500 inquiries/.test(afterAssess.narrative), afterAssess.narrative);
    must(await api('PUT', '/re/sales-velocity/settings', { ...as('ownerB'), body: { ai_narration: false } }), 'off');

    // ═══ What the live database refuses ══════════════════════════════════════
    begin('Insert-only, on the real database');
    for (const t of ['re_velocity_snapshots', 're_velocity_recommendations', 're_velocity_decisions']) {
      const rows = await rd(dbc.from(t).select('id').eq('organization_id', orgs.B).limit(1));
      const u = await dbc.from(t).update({ organization_id: orgs.B }).eq('id', rows[0]?.id);
      const d = await dbc.from(t).delete().eq('id', rows[0]?.id);
      check(`${t}: the service key cannot update or delete (42501)`, rows.length === 1 && u.error?.code === '42501' && d.error?.code === '42501', [rows.length, u.error?.code, d.error?.code]);
    }
    const anonKey = readVar('SUPABASE_ANON_KEY');
    if (anonKey) {
      const anon = createClient(stagingUrl, anonKey, { auth: { persistSession: false } });
      const r = await anon.from('re_velocity_snapshots').select('id').limit(1);
      const f = await anon.rpc('re_velocity_org_ids');
      check('the anon key reads nothing and cannot run the job\'s function', Boolean(r.error) && Boolean(f.error), [r.error?.code || r.data?.length, f.error?.code || 'RAN']);
    } else console.log('      (no SUPABASE_ANON_KEY in .env.staging: the anon probe is covered by the verification SQL only)');

    begin('The snapshot job, run as the daily schedule would run it');
    const runJob = () => new Promise((resolve, reject) => {
      const code = `if (process.env.SUPABASE_URL.includes('${PROD_REF}')) process.exit(3);
        require('./src/services/salesVelocityService').runDailySnapshots()
          .then((r) => { process.stdout.write('\\nJOB ' + JSON.stringify(r) + '\\n'); process.exit(0); })
          .catch((e) => { console.error(e.message); process.exit(1); });`;
      const child = spawn(process.execPath, ['-r', 'dotenv/config', '-e', code], { cwd: REPO, env: stagingChildEnv(process.env, { DOTENV_CONFIG_PATH: '.env.staging', ...childEnv }), stdio: ['ignore', 'pipe', 'pipe'] });
      let out = ''; let err = '';
      child.stdout.on('data', (d) => { out += d; });
      child.stderr.on('data', (d) => { err += d; });
      child.on('exit', (c) => { const m = /JOB (\{.*\})/.exec(out); if (c !== 0 || !m) return reject(new Error(`job exit ${c}: ${err.slice(-500)}`)); resolve(JSON.parse(m[1])); });
    });
    const snapsOf = async (org) => rd(dbc.from('re_velocity_snapshots').select('kind, period_start, period_end, data').eq('organization_id', org));
    const beforeA = await snapsOf(orgs.A);
    const job1 = await runJob();
    const afterA = await snapsOf(orgs.A);
    check('the job runs for every workspace with none failing, and writes A\'s snapshot (never assessed before)',
      !job1.skipped && job1.workspaces.failed.length === 0 && job1.workspaces.total >= 2 && beforeA.length === 0 && afterA.length >= 1, job1);
    const job2 = await runJob();
    check('running it again the same day writes nothing for these workspaces', (await snapsOf(orgs.A)).length === afterA.length && job2.workspaces.failed.length === 0 && job2.written === 0, job2);
    const stored = JSON.stringify([...(await snapsOf(orgs.B)), ...afterA]);
    check('the stored snapshots hold totals only: no buyer name, no phone, no email', !/Spec Buyer|Velocity (only|qual|insp|res)|@example\.com|\+234|080320/.test(stored));

    // ═══ Cross-origin preflights ═════════════════════════════════════════════
    begin('CORS: the production frontend origin may preflight every new method');
    for (const [method, route] of [['GET', '/re/sales-velocity/overview'], ['POST', '/re/sales-velocity/assess'], ['POST', `/re/sales-velocity/recommendations/${UUID}/decision`], ['PUT', '/re/sales-velocity/settings']]) {
      const pre = await fetch(API + route, { method: 'OPTIONS', headers: { Origin: PRODUCTION_FRONTEND, 'Access-Control-Request-Method': method, 'Access-Control-Request-Headers': 'authorization,content-type,x-workspace-id' } });
      check(`preflight ${method} ${route.replace(/[0-9a-f-]{36}/g, ':id')}`, pre.status < 300 && pre.headers.get('access-control-allow-origin') === PRODUCTION_FRONTEND && (pre.headers.get('access-control-allow-methods') || '').includes(method), pre.status);
    }
    console.log(`\n      overview load on staging: workspace A (25 inquiries) ${loadA} ms, workspace B (500 inquiries) ${loadB} ms`);

    // ═══ Browser ════════════════════════════════════════════════════════════
    if (PHASE === 'all') {
      await restartServer();
      begin('Browser, cross-origin (page on :4002, API on :4001), 1280px and 390px');
      const { chromium } = require(path.join(REPO, 'node_modules', 'playwright'));
      const chromePath = require(path.join(REPO, 'node_modules', 'puppeteer')).executablePath();
      browser = await chromium.launch({ headless: true, executablePath: chromePath });

      // One signed-in context per person, reused across widths.
      const open = async (who) => {
        const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1280, height: 860 } });
        const page = await context.newPage();
        const inFlight = new Set();
        const calls = [];
        page.on('request', (rq) => {
          if (projectRefs.productionEscapePattern().test(rq.url())) browserProblems.push({ who, kind: 'escaped', url: rq.url() });
          if (rq.url().startsWith(API)) { inFlight.add(rq); calls.push(`${rq.method()} ${rq.url().replace(API, '')}`); }
        });
        page.on('requestfinished', (rq) => {
          inFlight.delete(rq);
          if (rq.url().startsWith(API) && rq.method() !== 'OPTIONS') timings.push({ who: 'browser', route: routeOf(rq.method(), rq.url().replace(API, '')), ms: Math.round(rq.timing().responseEnd) });
        });
        page.on('requestfailed', (rq) => { inFlight.delete(rq); browserProblems.push({ who, kind: 'failed', url: rq.url().replace(API, ''), error: rq.failure()?.errorText }); });
        page.on('response', (r) => { if (r.url().startsWith(API) && r.status() >= 400) browserProblems.push({ who, kind: 'http', status: r.status(), url: r.url().replace(API, '') }); });
        page.on('pageerror', (e) => browserProblems.push({ who, kind: 'pageerror', message: e.message }));
        page.on('console', (m) => { if (m.type() === 'error') browserProblems.push({ who, kind: 'console', message: m.text().slice(0, 200) }); });
        const settle = async () => {
          let quiet = 0;
          for (let i = 0; i < 600 && quiet < 6; i++) { await sleep(100); quiet = inFlight.size ? 0 : quiet + 1; }
          if (quiet < 6) throw new Error(`the page never stopped loading: ${[...inFlight].map((r) => r.url().replace(API, '')).join(', ')}`);
        };
        await page.goto(WEB + '/');
        await page.fill('#login-email', people[who].email);
        await page.fill('#login-password', PASSWORD);
        await page.click('#login-submit');
        await page.waitForFunction(() => document.getElementById('gate')?.hidden === true, null, { timeout: 30000 });
        await settle();
        return { context, page, settle, calls };
      };
      const show = async (s) => {
        await s.page.evaluate((h) => { location.hash = h; }, `#/velocity${Q}`);
        await s.page.waitForSelector('.page-title:has-text("Sales Velocity")', { timeout: 45000 });
        await s.settle();
      };
      const layout = (s) => s.page.evaluate(() => ({
        sideways: document.documentElement.scrollWidth - window.innerWidth,
        cut: [...document.querySelectorAll('#app .table-wrap')].filter((n) => n.scrollWidth > n.clientWidth + 1).map((n) => `${n.closest('.card')?.textContent.slice(0, 20)}:${n.scrollWidth - n.clientWidth}px`),
        bad: (document.querySelector('#app').innerText.match(/.{0,30}\b(undefined|NaN|\[object Object\])\b.{0,30}/g) || []).slice(0, 4),
      }));
      const clean = (l) => l.sideways <= 1 && l.cut.length === 0 && l.bad.length === 0;
      const text = (s) => s.page.locator('#app').innerText();
      const shot = (s, name) => s.page.screenshot({ path: path.join(OUT, `velocity-${name}.png`), fullPage: true });
      const modalGone = (s) => s.page.waitForFunction(() => !document.querySelector('.modal'), null, { timeout: 30000 });
      // Opens one underlined number and returns how many records the dialog says it holds.
      const openNumber = async (s, index) => {
        await s.page.evaluate((i) => document.querySelectorAll('#app [data-drill]')[i].click(), index);
        await s.page.waitForSelector('.modal', { timeout: 45000 });
        const said = await s.page.locator('.modal').innerText();
        await s.page.keyboard.press('Escape');
        await modalGone(s);
        return Number((said.match(/(\d+) record\(s\)/) || [])[1]);
      };

      // ── B: the specification's example, on screen ──
      const b = await open('ownerB');
      await b.page.click('[data-nav="velocity"]');
      await b.page.waitForSelector('.page-title:has-text("Sales Velocity")', { timeout: 45000 });
      await b.settle();
      check('1280px: the nav item opens Sales Velocity on the default 90 days', /Inquiries first made between/.test(await text(b)));
      await show(b);
      let body = await text(b);
      check('1280px: the four stage conversions and the potential bottleneck are on screen',
        ['60%', '25%', '66.7%'].every((x) => body.includes(x)) && /Potential bottleneck: only 25% of inquiries at Inspection reached Reservation/.test(body), body.slice(0, 500));
      // The names also appear in "Time to reservation → By agent" further up (a different order, by
      // average days), so the first match is not the ranking. Read the Agents card on its own.
      const agentsCard = await b.page.locator('#app .vel-agents').first().innerText().catch(() => '');
      check('1280px: agents are ranked by name, strongest first', agentsCard.indexOf('Chidi Top') > 0 && agentsCard.indexOf('Chidi Top') < agentsCard.indexOf('Dayo Middle') && agentsCard.indexOf('Dayo Middle') < agentsCard.indexOf('Efe Low'), agentsCard.slice(0, 300));
      let l = await layout(b);
      check('1280px: no sideways scroll, no table cut off, nothing reads undefined or NaN', clean(l), l);
      await shot(b, '1280-spec');
      check('1280px: the decision made through the API reads as Deferred, with who and why', /Deferred/.test(body) && /by Owner Of B/.test(body) && /Waiting for more data/.test(body));
      await b.page.locator('[data-decide][data-decision="accepted"]').first().click();
      await b.page.selectOption('#vel-reason', 'will_investigate');
      await b.page.click('.modal-foot button[type="submit"]');
      await modalGone(b);
      await b.settle();
      check('1280px: accepting a recommendation on screen is saved and shown', (await rd(dbc.from('re_velocity_decisions').select('decision').eq('organization_id', orgs.B))).some((d) => d.decision === 'accepted') && /Accepted by Owner Of B/.test(await text(b)));
      await b.page.check('#vel-ai-on');
      await b.settle();
      check('1280px: the AI wording switch saves, and with no AI the summary stands alone with no error',
        (await b.page.isChecked('#vel-ai-on')) && (await rd(dbc.from('re_org_settings').select('velocity_ai_narration').eq('organization_id', orgs.B)))[0]?.velocity_ai_narration === true
        && (await b.page.locator('#vel-ai').innerText()).trim() === '');
      await b.page.uncheck('#vel-ai-on');
      await b.settle();

      await b.page.setViewportSize({ width: 390, height: 844 });
      await b.settle();
      await show(b);
      l = await layout(b);
      check('390px: the same screen has no sideways scroll and no cut table', clean(l), l);
      await shot(b, '390-spec');
      const n390 = await openNumber(b, 0);
      check('390px: opening a number lists its records', n390 === 500, n390);
      await b.page.locator('[data-decide]').first().scrollIntoViewIfNeeded();
      await b.page.locator('[data-decide]').first().click();
      await b.page.waitForSelector('#vel-reason');
      const box = await b.page.locator('.modal').boundingBox();
      check('390px: the decision dialog fits the screen', box && box.x >= 0 && box.x + box.width <= 391, box);
      await b.page.screenshot({ path: path.join(OUT, 'velocity-390-decision.png') });
      await b.page.keyboard.press('Escape');
      await modalGone(b);
      await b.context.close();

      // ── A: every underlined number against the dialog it opens ──
      await restartServer();
      const a = await open('owner');
      await show(a);
      l = await layout(a);
      check('1280px: the small workspace fits, with no undefined or NaN', clean(l), l);
      body = await text(a);
      check('1280px: it says what it cannot yet know instead of showing a blank',
        /Not enough qualified inquiries/.test(body) && /Insufficient historical inventory data/.test(body) && /Not enough mature inquiries per agent/.test(body));
      check('1280px: the dashboard differences and the attribution are stated',
        /Why these figures can differ from the dashboard/.test(body) && /6 reservations made in this period are linked to an inquiry; 1 is not\. 1 imported or older reservation is left out\. 1 inquiry of a deleted buyer is left out\./.test(body.replace(/\s+/g, ' ')), body.slice(-900));
      await shot(a, '1280-small');
      const numbers = await a.page.$$eval('#app [data-drill]', (ns) => ns.map((n, i) => ({ i, key: n.dataset.drill, text: n.textContent.trim() })));
      const counts = numbers.filter((n) => /^\d[\d,]*$/.test(n.text));
      const distinct = [...new Map(counts.map((n) => [`${n.key}|${n.text}`, n])).values()];
      const wrong = [];
      for (const [k, n] of distinct.entries()) {
        if (k && k % 25 === 0) { await restartServer(); }
        const got = await openNumber(a, n.i);
        if (got !== Number(n.text.replace(/,/g, ''))) wrong.push(`${n.key}: shows ${n.text}, opens ${got}`);
      }
      check(`1280px: every underlined count (${distinct.length} different ones) opens exactly that many records`, distinct.length >= 20 && wrong.length === 0, wrong);
      await a.page.click('#btn-velocity-assess');
      await a.settle();
      check('1280px: "Assess now" on screen records an assessment', (await rd(dbc.from('re_audit_log').select('id').eq('organization_id', orgs.A).eq('action', 'sales_velocity.assessed'))).length === 1);
      await a.page.click('[data-preset="30"]');
      await a.settle();
      check('1280px: a period button changes the period', /from=/.test(await a.page.evaluate(() => location.hash)) && (await a.page.locator('[data-preset="30"].is-on').count()) === 1);
      await a.context.close();

      // ── The other roles ──
      for (const who of ['director', 'repA', 'bm', 'collections', 'documentation']) {
        await restartServer();
        const s = await open(who);
        for (const [w, h] of [[1280, 860], [390, 844]]) {
          await s.page.setViewportSize({ width: w, height: h });
          await s.settle();
          if (who === 'collections' || who === 'documentation') {
            const hidden = await s.page.evaluate(() => { const n = document.querySelector('[data-nav="velocity"]'); return !n || n.classList.contains('hidden'); });
            await show(s);
            check(`${who} ${w}px: no nav item, and the address shows "not part of your role" without asking for figures`,
              hidden && /not part of your role/.test(await text(s)) && !s.calls.some((c) => /sales-velocity/.test(c)), [hidden, s.calls.filter((c) => /sales-velocity/.test(c))]);
          } else {
            await show(s);
            const shown = await text(s);
            const assess = await s.page.locator('#btn-velocity-assess').count();
            const agents = (await s.page.locator('#app .vel-agents').count()) > 0;
            const recsShown = /Recommendations/.test(shown);
            if (who === 'director') check(`director ${w}px: agent figures, recommendations and "Assess now"`, assess === 1 && agents && recsShown, [assess, agents, recsShown]);
            else check(`${who} ${w}px: figures, with no agent section, recommendations or "Assess now"`, assess === 0 && !agents && !recsShown && /Funnel/.test(shown), [assess, agents, recsShown]);
            const lay = await layout(s);
            check(`${who} ${w}px: fits, with no undefined or NaN`, clean(lay), lay);
            const got = await openNumber(s, 0);
            check(`${who} ${w}px: a number opens its records`, got === (who === 'repA' ? 12 : 24), got);
            await shot(s, `${w}-${who}`);
          }
        }
        await s.context.close();
      }
      check('the browser saw no 4xx/5xx, no failed request, no page or console error, and nothing aimed at :4000 or production',
        browserProblems.length === 0, [...new Set(browserProblems.map((p) => JSON.stringify(p)))].slice(0, 25));
    }
    check('no 5xx and no unexpected 429 on any of the script\'s own calls', badResponses.length === 0, badResponses.slice(0, 10));
  } catch (err) {
    fatal = err;
    console.log(`\nERROR: ${err.message}`);
    console.log('at: ' + String(err.stack).split('\n').filter((l) => /velocity\.js/.test(l)).slice(0, 4).join(' | '));
    const failedPage = browser && browser.contexts()[0]?.pages()[0];
    if (failedPage) {
      await failedPage.screenshot({ path: path.join(OUT, 'velocity-failure.png'), fullPage: true }).catch(() => {});
      console.log('browser problems: ' + JSON.stringify(browserProblems.slice(-10)));
    }
  } finally {
    if (browser) await browser.close().catch(() => {});
    // ── Teardown: members first, the owners last, then a check that throws on any error ──
    try {
      await restartServer();
      const owners = ['owner', 'ownerB'];
      const ids = Object.entries(people).filter(([k]) => !owners.includes(k)).map(([, v]) => v.id).concat(owners.filter((k) => people[k]).map((k) => people[k].id));
      // Anything an earlier run of this script left behind (only its own address pattern).
      const swept = await dbc.from('users').select('id, email').like('email', 'e2e-vel-%@example.com');
      if (swept.error) throw new Error(`could not look for leftovers: ${swept.error.message}`);
      const leftovers = (swept.data || []).filter((u) => !ids.includes(u.id)).sort((x, y) => Number(/-owner/.test(x.email)) - Number(/-owner/.test(y.email)));
      if (leftovers.length) console.log(`\nteardown: also removing ${leftovers.length} account(s) left by an earlier run`);
      const all = [...leftovers.map((u) => u.id), ...ids];
      all.sort((x, y) => Number(owners.some((k) => people[k]?.id === x)) - Number(owners.some((k) => people[k]?.id === y)));
      if (all.length) {
        const reps = await dbc.from('re_sales_reps').select('id').in('user_id', all);
        if (reps.error) throw new Error(`could not read the test reps: ${reps.error.message}`);
        if (reps.data.length) {
          const cleared = await dbc.from('re_reservations').update({ sales_rep_id: null }).in('sales_rep_id', reps.data.map((r) => r.id));
          if (cleared.error) throw new Error(`could not unassign the test reservations: ${cleared.error.message}`);
        }
      }
      await quiesce({ base: BASE, adminSecret: ADMIN_SECRET });
      for (const id of all) {
        const del = await api('DELETE', `/admin/users/${id}`, { admin: ADMIN_SECRET });
        if (del.status < 200 || del.status >= 300) throw new Error(`DELETE /admin/users/${id} → HTTP ${del.status} ${JSON.stringify(del.body).slice(0, 300)}`);
      }
      const groupIds = new Set(groupId ? [groupId] : []);
      const orphans = await dbc.from('parent_organizations').select('id').eq('name', 'Velocity Group').is('owner_id', null);
      if (orphans.error) throw new Error(`could not look for orphaned test groups: ${orphans.error.message}`);
      for (const g of orphans.data || []) groupIds.add(g.id);
      for (const id of groupIds) {
        const { error } = await dbc.from('parent_organizations').delete().eq('id', id);
        if (error) throw new Error(`could not delete the test group: ${error.message}`);
      }
      if (all.length) {
        const problems = await assertGone({ userIds: all, groupId, orgIds: Object.values(orgs).filter(Boolean), emails: Object.values(people).map((p) => p.email).concat(leftovers.map((u) => u.email)) });
        console.log(`\nteardown: ${all.length} account(s) deleted; leftover check: ${problems.length ? problems.join('; ') : `nothing remains in users, the test group or ${WORKSPACE_TABLES.length + 1} workspace tables of either workspace (velocity tables included)`}`);
        if (problems.length) throw new Error('teardown left data behind: ' + problems.join('; '));
      }
    } catch (err) { teardownError = err; console.log(`TEARDOWN FAILED: ${err.message}`); }
    if (web) web.close();
    await stopServer();
    const sorted = timings.map((t) => t.ms).sort((x, y) => x - y);
    if (sorted.length) {
      const q = (f) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * f))];
      console.log(`\nrequest times over ${sorted.length} calls: median ${q(0.5)} ms, 95th percentile ${q(0.95)} ms, slowest ${sorted[sorted.length - 1]} ms`);
      const velocity = timings.filter((t) => /sales-velocity/.test(t.route));
      for (const route of [...new Set(velocity.map((t) => t.route))]) {
        const ms = velocity.filter((t) => t.route === route).map((t) => t.ms).sort((x, y) => x - y);
        console.log(`  ${route}: median ${ms[Math.floor(ms.length / 2)]} ms, slowest ${ms[ms.length - 1]} ms (${ms.length})`);
      }
    }
    const errorLines = serverLog.split('\n').filter((l) => /error|unhandled|exception/i.test(l));
    if (errorLines.length) console.log(`\n-- server log lines mentioning an error (${errorLines.length}) --\n` + errorLines.slice(0, 20).join('\n'));
    const failed = results.filter((r) => !r.ok);
    console.log(`\n${results.length - failed.length} passed, ${failed.length} failed${fatal ? ', run aborted' : ''}${teardownError ? ', TEARDOWN FAILED' : ''}`);
    for (const f of failed) console.log(`  ✘ [${f.section}] ${f.name}`);
    if (fatal || teardownError || failed.length) console.log('\n-- server log (tail) --\n' + serverLog.slice(-2000));
    process.exit(fatal || teardownError || failed.length ? 1 : 0);
  }
})();
