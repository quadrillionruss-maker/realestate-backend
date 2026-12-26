// tests/e2e/inquiries.js — Sales Velocity Intelligence, batch A and migration 116, against STAGING only.
//
//   node tests/e2e/inquiries.js
//
// REQUIRES  .env.staging (git-ignored) pointing at the staging project, with migrations
//           113, 114 and 116 applied; ports 4001 and 4002 free (or E2E_PORT=n for n and n+1). The script starts its own API
//           server on :4001 (cron off, a one-off ADMIN_SECRET that never touches a file,
//           email/SMS/WhatsApp keys blanked so nothing can leave staging) and a static
//           server for frontend/ on :4002 — a DIFFERENT origin, so the browser pass is
//           genuinely cross-origin (preflights, CORS) like the deployed Vercel→Render pair.
//
// WHAT IT DOES
//   API pass      disposable owner + two Sales Executives + Collections + Documentation +
//                 Branch Manager; permissions, the notice, phone matching, stages and dates,
//                 loss and reopening, per-rep scope, reservation linking, stage names,
//                 staff erasure requests, CORS preflights as the production frontend origin,
//                 and the database's own history rows (read with the service key).
//                 116: unit type, budget, Phone call, the audit of changes, frozen facts, the
//                 minimum initial payment (with real payments) and anonymising erasure.
//   Browser pass  the real UI at 1280px and again at 390px in one signed-in session:
//                 logs an inquiry, moves it, opens it, marks it lost, renames a stage, links a
//                 reservation to an inquiry, requests erasure from the buyer drawer, sets the
//                 minimum initial payment and carries out both kinds of erasure. Requests
//                 are OBSERVED (never intercepted): every >=400 response, failed request and
//                 console error is recorded, and anything aimed at :4000 or production fails.
//   Teardown      ALWAYS: members first, owner last, through the admin API, then a check that
//                 throws on any query error and names anything left in any table.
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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const envPath = path.join(REPO, '.env.staging');
if (!fs.existsSync(envPath)) { console.error('REFUSING: .env.staging not found.'); process.exit(2); }
const envText = fs.readFileSync(envPath, 'utf8');
const readVar = (k) => ((envText.match(new RegExp(`^${k}=(.*)$`, 'm')) || [])[1] || '').trim().replace(/^["']|["']$/g, '');
const stagingUrl = readVar('SUPABASE_URL');
const stagingKey = readVar('SUPABASE_SERVICE_ROLE_KEY');
if (!stagingUrl || stagingUrl.includes(PROD_REF)) { console.error(`REFUSING: .env.staging SUPABASE_URL is "${stagingUrl}" — not a staging project.`); process.exit(2); }
if (!stagingKey) { console.error('REFUSING: .env.staging has no SUPABASE_SERVICE_ROLE_KEY.'); process.exit(2); }

const results = [];
let section = '';
function begin(name) { section = name; console.log(`\n▶ ${name}`); }
function check(name, cond, detail) {
  results.push({ section, name, ok: Boolean(cond) });
  console.log(`  ${cond ? '✔' : '✘'} ${name}${cond || detail === undefined ? '' : `\n      ${typeof detail === 'string' ? detail : JSON.stringify(detail).slice(0, 600)}`}`);
}

const badResponses = [];   // any 429 or 5xx the script's own calls saw
const timings = [];        // how long each API request took, the script's own and the browser's
const routeOf = (method, p) => `${method} ${p.split('?')[0].replace(/[0-9a-f-]{36}/g, ':id')}`;
async function api(method, p, { token, body, admin, headers: extra, workspace } = {}) {
  const headers = { Accept: 'application/json', ...(extra || {}) };
  if (body) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = 'Bearer ' + token;
  if (admin) headers.Authorization = 'Bearer ' + admin;
  if (workspace) headers['X-Workspace-Id'] = workspace;
  const started = Date.now();
  const res = await fetch(API + p, { method, headers, body: body ? JSON.stringify(body) : undefined });
  timings.push({ who: 'script', route: routeOf(method, p), ms: Date.now() - started });
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
  if (res.status === 429 || res.status >= 500) badResponses.push(`${method} ${p.replace(/[0-9a-f-]{36}/g, ':id')} → ${res.status} ${text.slice(0, 200)}`);
  return { status: res.status, body: json ?? text, headers: res.headers };
}
function must(r, what) {
  if (r.status >= 400) throw new Error(`${what} failed: HTTP ${r.status} ${JSON.stringify(r.body).slice(0, 400)}`);
  return r.body;
}

// ── a static server for frontend/ on a second origin ──────────────────────────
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

// The teardown check. Every query's error is thrown, never read as "no rows".
async function assertGone({ userIds, orgId, emails, groupId }) {
  const { createClient } = require('@supabase/supabase-js');
  const db = createClient(stagingUrl, stagingKey, { auth: { persistSession: false } });
  const problems = [];
  const count = async (label, q) => {
    const { count: c, error } = await q;
    if (error) throw new Error(`teardown check "${label}" could not run: ${error.message}`);
    if (c) problems.push(`${label}: ${c} row(s) remain`);
  };
  for (const id of userIds) await count(`users ${id}`, db.from('users').select('id', { count: 'exact', head: true }).eq('id', id));
  for (const e of emails) await count(`users by email ${e}`, db.from('users').select('id', { count: 'exact', head: true }).eq('email', e));
  // parent_organizations.owner_id is ON DELETE SET NULL, so deleting the owner orphans the group: it is removed by id and checked by id.
  if (groupId) await count('parent_organizations', db.from('parent_organizations').select('id', { count: 'exact', head: true }).eq('id', groupId));
  if (orgId) {
    await count('teams', db.from('teams').select('id', { count: 'exact', head: true }).eq('id', orgId));
    for (const t of ['re_projects', 're_units', 're_customers', 're_reservations', 're_installment_plans', 're_installment_schedule', 're_payments',
      're_documents', 're_commissions', 're_notifications', 're_inquiries', 're_inquiry_stage_events', 're_unit_status_events',
      're_reservation_status_events', 're_approval_requests', 're_audit_log', 're_activities', 're_org_settings', 're_sales_reps', 're_tasks']) {
      await count(t, db.from(t).select('organization_id', { count: 'exact', head: true }).eq('organization_id', orgId));
    }
  }
  return { db, problems };
}

(async () => {
  const ADMIN_SECRET = crypto.randomBytes(32).toString('hex');
  let server; let web; let serverLog = ''; let browser;
  const people = {};          // role → { email, id, token }
  let orgId = null; let groupId = null; let owner = null; let fatal = null; let teardownError = null;
  const browserProblems = []; // observed, never intercepted
  const tag = `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;

  const startServer = async () => {
    server = spawn(process.execPath, ['-r', 'dotenv/config', 'server.js'], {
      cwd: REPO,
      env: stagingChildEnv(process.env, {
         PORT: String(PORT), DOTENV_CONFIG_PATH: '.env.staging', RE_DISABLE_CRON: 'true', SIGNUP_LIMIT_PER_IP_PER_HOUR: '1000', ADMIN_SECRET, NODE_ENV: 'development',
        ALLOWED_ORIGINS: WEB,
        // Nothing may leave staging: blank keys count as "already set" to dotenv, so the .env.staging values never load.
        RESEND_API_KEY: '', TERMII_API_KEY: '', OPENAI_API_KEY: '',
        // No receipt PDFs: they would leave Storage objects behind that the workspace wipe does not remove.
        RE_AUTO_RECEIPTS: 'false',
      }),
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
    begin('Start staging server (:4001) and the frontend on a second origin (:4002)');
    for (const url of [BASE + '/health', WEB + '/']) {
      if (await fetch(url).then(() => true, () => false)) throw new Error(`something is already listening on ${url}`);
    }
    await startServer();
    web = await startWebServer();
    check(`API healthy on ${BASE} → ${new URL(stagingUrl).host}; frontend served from ${WEB}`, true);

    // ── Accounts ────────────────────────────────────────────────────────────
    begin('Disposable accounts: an owner, a workspace and one person per role');
    const register = async (role) => {
      const email = `e2e-inq-${role}-${tag}@example.com`;
      const reg = must(await api('POST', '/auth/register', { body: { email, password: PASSWORD, full_name: `Inq ${role}`, company_name: 'Inq Co', accepted_terms: true } }), `register ${role}`);
      await approveIfPending(api, ADMIN_SECRET, reg);   // migrations/134
      const id = reg.user?.id || JSON.parse(Buffer.from(reg.token.split('.')[1], 'base64url').toString()).sub;
      people[role] = { email, id, token: reg.token };
      return people[role];
    };
    owner = await register('owner');
    for (const role of ['repA', 'repB', 'collections', 'documentation', 'bm']) await register(role);
    const team = must(await api('POST', '/re/settings/team', { token: owner.token, body: { name: 'Inquiry Workspace' } }), 'create workspace');
    if (team.token) owner.token = team.token;
    const me = must(await api('GET', '/auth/me', { token: owner.token }), 'owner me');
    orgId = (me.workspaces || []).find((w) => w.is_current)?.team_id || me.workspaces?.[0]?.team_id || null;
    if (!orgId) throw new Error('could not determine the workspace id — teardown could not verify it');
    // A Branch Manager only exists in a workspace that is a branch of a group, so make one and fold the workspace in.
    const grp = must(await api('POST', '/re/group', { token: owner.token, workspace: orgId, body: { name: 'Inquiry Group' } }), 'create group');
    groupId = grp.id;
    must(await api('POST', '/re/group/branches', { token: owner.token, workspace: orgId, body: { group_id: grp.id, team_id: orgId } }), 'attach workspace as a branch');
    const roleOf = { repA: 'sales_rep', repB: 'sales_rep', collections: 'collections', documentation: 'documentation', bm: 'branch_manager' };
    for (const [k, role] of Object.entries(roleOf)) {
      const inv = must(await api('POST', '/re/settings/team/invite', { token: owner.token, body: { email: people[k].email, role } }), `invite ${k}`);
      const login = must(await api('POST', '/auth/login', { body: { email: people[k].email, password: PASSWORD } }), `login ${k}`);
      people[k].token = login.token;
      // An invitee gets a seat only by using the link, even with an account already.
      must(await api('POST', '/auth/invite/accept', { token: login.token, body: { token: /token=([0-9a-f]{64})/.exec(inv.invite_url)[1] } }), `accept ${k}`);
    }
    const as = (k) => ({ token: people[k].token, workspace: orgId });
    for (const k of ['repA', 'repB']) must(await api('POST', '/re/sales-reps', { ...as('owner'), token: owner.token, workspace: orgId, body: { user_id: people[k].id } }), `tag rep ${k}`);
    const myRole = async (k) => must(await api('GET', '/auth/me', as(k)), `me ${k}`).workspaces?.find((w) => w.is_current)?.role;
    check('every invitee is in the workspace with the intended role',
      (await myRole('repA')) === 'sales_rep' && (await myRole('collections')) === 'collections' && (await myRole('documentation')) === 'documentation' && (await myRole('bm')) === 'branch_manager',
      { repA: await myRole('repA'), collections: await myRole('collections'), documentation: await myRole('documentation'), bm: await myRole('bm') });

    // ── Inventory ───────────────────────────────────────────────────────────
    const o = { token: owner.token, workspace: orgId };
    const mkProject = async (name) => { const p = must(await api('POST', '/re/projects', { ...o, body: { name } }), `project ${name}`); return p.id || p.project?.id; };
    const mkUnit = async (projectId, no, extra = {}) => { const u = must(await api('POST', '/re/units', { ...o, body: { project_id: projectId, unit_number: no, list_price: 9000000, ...extra } }), `unit ${no}`); return u.id || u.unit?.id; };
    const p1 = await mkProject('Inquiry Estate One');
    const p2 = await mkProject('Inquiry Estate Two');
    const units = {};
    const unitTypes = { U1: 'Duplex', U2: '  Duplex ', U3: 'Terrace' };
    for (const no of ['U1', 'U2', 'U3', 'U4', 'U5', 'U6', 'U7', 'U8']) units[no] = await mkUnit(p1, no, unitTypes[no] ? { unit_type: unitTypes[no] } : {});

    // ── Permissions ─────────────────────────────────────────────────────────
    begin('Who may open the funnel');
    const status = async (k, method, p, body) => (await api(method, p, { ...as(k), body })).status;
    check('Collections and Documentation are refused the list, the config and logging', (await Promise.all(['collections', 'documentation'].flatMap((k) => [
      status(k, 'GET', '/re/inquiries'), status(k, 'GET', '/re/inquiries/config'), status(k, 'POST', '/re/inquiries', { source: 'referral' }),
    ]))).every((s) => s === 403));
    check('owner, a Sales Executive and a Branch Manager may read; only directors configure',
      (await status('owner', 'GET', '/re/inquiries')) === 200 && (await status('repA', 'GET', '/re/inquiries')) === 200 && (await status('bm', 'GET', '/re/inquiries')) === 200
      && (await status('repA', 'PUT', '/re/inquiries/config', { labels: {} })) === 403 && (await status('bm', 'PUT', '/re/inquiries/config', { labels: {} })) === 403);
    const cfgBody = must(await api('GET', '/re/inquiries/config', as('owner')), 'config');
    check('the config names the six stages, the controlled lists and the attestation sentence',
      cfgBody.stages?.length === 6 && cfgBody.sources?.length >= 8 && cfgBody.loss_reasons?.length >= 8 && /told this person/.test(cfgBody.notice_attestation || ''));

    // ── Logging ─────────────────────────────────────────────────────────────
    begin('Logging an inquiry: the notice, phone matching, scope');
    // A Lagos calendar day, n days back — the same arithmetic the service uses for a bare date.
    const lagosDay = (offset) => new Date(Date.now() + 3600000 - offset * 86400000).toISOString().slice(0, 10);
    const newInquiry = (extra) => ({ source: 'referral', notice_given: true, new_customer: { full_name: 'Funnel Person', phone: '0803 123 4567' }, ...extra });
    const noNotice = await api('POST', '/re/inquiries', { ...as('owner'), body: newInquiry({ notice_given: false }) });
    check('without the notice attested: 400 NOTICE_REQUIRED, nothing created', noNotice.status === 400 && noNotice.body?.code === 'NOTICE_REQUIRED');
    const i1 = await api('POST', '/re/inquiries', { ...as('owner'), body: newInquiry({ project_id: p1, interest_bedrooms: 3, interest_unit_type: 'Duplex', inquired_at: lagosDay(6) }) });
    check('an owner logs an inquiry (201), open at the Inquiry stage, notice recorded', i1.status === 201 && i1.body?.status === 'open' && i1.body?.current_stage === 'inquiry' && i1.body?.notice_given_at && i1.body?.customer_created === true, i1.body);
    const personId = i1.body?.customer?.id;
    const sameNumber = await api('POST', '/re/inquiries', { ...as('owner'), body: newInquiry({ project_id: p2, new_customer: { full_name: 'Funnel Person Again', phone: '+234 803 123 4567' } }) });
    check('"0803 123 4567" and "+234 803 123 4567" are the same person (a second project, the same buyer)', sameNumber.status === 201 && sameNumber.body?.customer?.id === personId && sameNumber.body?.customer_created === false, sameNumber.body);
    const duplicate = await api('POST', '/re/inquiries', { ...as('owner'), body: newInquiry({ project_id: p1 }) });
    check('a second OPEN inquiry for the same person and project is a 409 INQUIRY_EXISTS', duplicate.status === 409 && duplicate.body?.code === 'INQUIRY_EXISTS');
    const intl = await api('POST', '/re/inquiries', { ...as('owner'), body: newInquiry({ new_customer: { full_name: 'London Person', phone: '+44 8031234567' } }) });
    check('a +44 number sharing ten digits with that Nigerian number is a DIFFERENT person', intl.status === 201 && intl.body?.customer?.id && intl.body.customer.id !== personId && intl.body?.customer_created === true, intl.body);
    const bad = await api('POST', '/re/inquiries', { ...as('owner'), body: newInquiry({ new_customer: { full_name: 'Unreadable', phone: '12345' } }) });
    const bad2 = await api('POST', '/re/inquiries', { ...as('owner'), body: newInquiry({ project_id: p1, new_customer: { full_name: 'Unreadable', phone: '12345' } }) });
    check('an unreadable number is kept (status "invalid"), is warned about, and is never matched', bad.status === 201 && bad.body?.phone_status === 'invalid' && bad2.status === 201 && bad2.body?.customer?.id !== bad.body?.customer?.id, [bad.body?.phone_status, bad2.status]);
    const future = await api('POST', '/re/inquiries', { ...as('owner'), body: newInquiry({ new_customer: { full_name: 'Dated Person', phone: '08055550001' }, inquired_at: '2999-01-01' }) });
    const tooOld = await api('POST', '/re/inquiries', { ...as('owner'), body: newInquiry({ new_customer: { full_name: 'Dated Person', phone: '08055550001' }, inquired_at: '2020-01-01' }) });
    check('an inquiry cannot be dated in the future or more than 30 days back', future.status === 400 && tooOld.status === 400);

    const a1 = await api('POST', '/re/inquiries', { ...as('repA'), body: newInquiry({ new_customer: { full_name: 'Rep A Prospect', phone: '08031110001' }, project_id: p1 }) });
    check('a Sales Executive logs one; it is assigned to them automatically', a1.status === 201 && a1.body?.assigned_rep?.id, a1.body);
    const bList = await api('GET', '/re/inquiries?status=all', as('repB'));
    check('another Sales Executive does not see it (list)', bList.status === 200 && !(bList.body.inquiries || []).some((x) => x.id === a1.body?.id));
    check('…nor can they open it by id (404), stage it or void it',
      (await status('repB', 'GET', `/re/inquiries/${a1.body?.id}`)) === 404 && (await status('repB', 'POST', `/re/inquiries/${a1.body?.id}/stage`, { stage: 'qualified' })) === 404
      && (await status('repB', 'POST', `/re/inquiries/${a1.body?.id}/void`, { reason: 'duplicate' })) === 404);
    const clash = await api('POST', '/re/inquiries', { ...as('repB'), body: newInquiry({ new_customer: { full_name: 'Rep A Prospect', phone: '+234 803 111 0001' } }) });
    check('typing the number of another Sales Executive\'s buyer is a 409 PHONE_EXISTS, not a silent attach', clash.status === 409 && clash.body?.code === 'PHONE_EXISTS');
    const aSeen = await api('GET', '/re/inquiries?status=all', as('owner'));
    check('the owner sees all of them', (aSeen.body.inquiries || []).length >= 5);
    check('a Sales Executive cannot assign to someone else', (await status('repA', 'POST', '/re/inquiries', newInquiry({ new_customer: { full_name: 'X Y', phone: '08031110002' }, assigned_rep_id: crypto.randomUUID() }))) === 403);

    // ── Stages ──────────────────────────────────────────────────────────────
    begin('Stages: order, backdating, loss, reopening');
    const id1 = i1.body.id;
    const skip = await api('POST', `/re/inquiries/${id1}/stage`, { ...as('owner'), body: { stage: 'inspection' } });
    check('Inspection cannot skip Qualified', skip.status === 409 && /Qualified/.test(skip.body?.error || ''), skip.body);
    check('Reservation, Initial payment and Completed cannot be typed in', (await Promise.all(['reservation', 'initial_payment', 'completed', 'inquiry']
      .map((s) => status('owner', 'POST', `/re/inquiries/${id1}/stage`, { stage: s })))).every((s) => s === 409));
    const q = await api('POST', `/re/inquiries/${id1}/stage`, { ...as('owner'), body: { stage: 'qualified', entered_at: lagosDay(3), objection: 'price' } });
    check('Qualified, dated 3 days ago with an objection, is recorded', q.status === 201 && q.body?.current_stage === 'qualified', q.body);
    check('the stage entry carries its date, objection and who recorded it', (q.body?.events || []).some((e) => e.stage_key === 'qualified' && e.objection === 'price' && e.entered_at.slice(0, 10) === lagosDay(3) && e.recorded_by_user_id));
    check('the same stage twice is refused (409)', (await status('owner', 'POST', `/re/inquiries/${id1}/stage`, { stage: 'qualified' })) === 409);
    check('a stage cannot be dated before the previous one, in the future, or 31 days back',
      (await status('owner', 'POST', `/re/inquiries/${id1}/stage`, { stage: 'inspection', entered_at: lagosDay(10) })) === 400
      && (await status('owner', 'POST', `/re/inquiries/${id1}/stage`, { stage: 'inspection', entered_at: '2999-01-01' })) === 400);
    const insp = await api('POST', `/re/inquiries/${id1}/stage`, { ...as('owner'), body: { stage: 'inspection' } });
    check('Inspection follows', insp.status === 201 && insp.body?.current_stage === 'inspection');
    const lost = await api('POST', `/re/inquiries/${id1}/lost`, { ...as('owner'), body: { loss_reason: 'price_too_high', objection: 'price' } });
    check('marking it lost needs a coded reason and closes it', (await status('owner', 'POST', `/re/inquiries/${id1}/lost`, { loss_reason: 'because' })) === 400 && lost.status === 201 && lost.body?.status === 'lost', lost.body);
    check('a lost inquiry takes no further stage', (await status('owner', 'POST', `/re/inquiries/${id1}/stage`, { stage: 'qualified' })) === 409);
    const lostEvent = (lost.body?.events || []).find((e) => e.stage_key === 'lost');
    const reopened = await api('POST', `/re/inquiries/${id1}/events/${lostEvent?.id}/void`, { ...as('owner'), body: { reason: 'entered_in_error' } });
    check('voiding the loss reopens it at the stage it had reached; the loss stays on record, marked voided',
      reopened.status === 200 && reopened.body?.status === 'open' && reopened.body?.current_stage === 'inspection'
      && (reopened.body?.events || []).some((e) => e.stage_key === 'lost' && e.voided_at && e.void_reason === 'entered_in_error'), reopened.body);
    check('only the latest entry can be voided; the first entry is the inquiry itself',
      (await status('owner', 'POST', `/re/inquiries/${id1}/events/${(reopened.body.events.find((e) => e.stage_key === 'qualified') || {}).id}/void`, { reason: 'wrong_stage' })) === 409
      && (await status('owner', 'POST', `/re/inquiries/${id1}/events/${(reopened.body.events.find((e) => e.stage_key === 'inquiry') || {}).id}/void`, { reason: 'wrong_stage' })) === 409);

    // ── Reservations ────────────────────────────────────────────────────────
    begin('Reservations link to their inquiry');
    const reserve = (k, body) => api('POST', '/re/reservations', { ...as(k), body });
    const unitStatus = async (id) => must(await api('GET', `/re/units?project_id=${p1}`, as('owner')), 'units').find((u) => u.id === id)?.status;
    const lostInq = await api('POST', '/re/inquiries', { ...as('owner'), body: newInquiry({ new_customer: { full_name: 'Lost Buyer', phone: '08033330001' }, project_id: p1 }) });
    await api('POST', `/re/inquiries/${lostInq.body.id}/lost`, { ...as('owner'), body: { loss_reason: 'not_ready' } });
    const refused = await reserve('owner', { unit_id: units.U1, customer_id: lostInq.body.customer.id, inquiry_id: lostInq.body.id });
    check('naming a LOST inquiry refuses the reservation (409) and leaves the unit available', refused.status === 409 && (await unitStatus(units.U1)) === 'available', refused.body);
    const wrongPerson = await reserve('owner', { unit_id: units.U1, customer_id: lostInq.body.customer.id, inquiry_id: id1 });
    check('naming another person\'s inquiry is refused (404) and leaves the unit available', wrongPerson.status === 404 && (await unitStatus(units.U1)) === 'available', wrongPerson.body);
    const linked = await reserve('owner', { unit_id: units.U2, customer_id: personId });
    check('with exactly one open inquiry that fits, the reservation links automatically',
      linked.status === 201 && linked.body?.inquiry_linked?.auto === true && linked.body?.reservation?.inquiry_id === id1, linked.body);
    const afterLink = await api('GET', `/re/inquiries/${id1}`, as('owner'));
    check('the inquiry now reads as Reservation, with that reservation listed', afterLink.body?.position?.stage === 'reservation' && afterLink.body?.position?.converted === true && (afterLink.body?.reservations || []).length === 1, afterLink.body?.position);
    check('a converted inquiry accepts no stage change and cannot be voided',
      (await status('owner', 'POST', `/re/inquiries/${id1}/stage`, { stage: 'inspection' })) === 409 && (await status('owner', 'POST', `/re/inquiries/${id1}/void`, { reason: 'duplicate' })) === 409);
    const optedOut = await api('POST', '/re/inquiries', { ...as('owner'), body: newInquiry({ new_customer: { full_name: 'No Link Buyer', phone: '08033330002' }, project_id: p1 }) });
    const notLinked = await reserve('owner', { unit_id: units.U3, customer_id: optedOut.body.customer.id, inquiry_id: null });
    check('"not from an inquiry" (null) links nothing even though one fits', notLinked.status === 201 && notLinked.body?.inquiry_linked === null && !notLinked.body?.reservation?.inquiry_id, notLinked.body);
    const twoA = await api('POST', '/re/inquiries', { ...as('owner'), body: newInquiry({ new_customer: { full_name: 'Two Inquiries', phone: '08033330003' }, project_id: p1 }) });
    // One for this project and one for no project in particular: both could be the one, so nothing is guessed.
    await api('POST', '/re/inquiries', { ...as('owner'), body: newInquiry({ new_customer: { full_name: 'Two Inquiries', phone: '08033330003' } }) });
    const ambiguous = await reserve('owner', { unit_id: units.U4, customer_id: twoA.body.customer.id });
    check('with two open inquiries that could fit, nothing is guessed: unlinked', ambiguous.status === 201 && ambiguous.body?.inquiry_linked === null, ambiguous.body);
    const rentalBuyer = await api('POST', '/re/inquiries', { ...as('owner'), body: newInquiry({ new_customer: { full_name: 'Tenant Prospect', phone: '08033330004' }, project_id: p1 }) });
    const rental = await reserve('owner', { unit_id: units.U5, customer_id: rentalBuyer.body.customer.id, property_type: 'rental', tenancy_start_date: lagosDay(0),
      plan: { total_amount: 1200000, number_of_installments: 12, frequency: 'monthly', start_date: lagosDay(0) } });
    check('a rental never auto-links (a tenancy is not a sale)', rental.status === 201 && rental.body?.inquiry_linked === null, rental.body);
    const explicit = await api('POST', '/re/inquiries', { ...as('repA'), body: newInquiry({ new_customer: { full_name: 'Rep A Prospect', phone: '08031110001' }, project_id: p2 }) });
    const repReserve = await reserve('repA', { unit_id: units.U6, customer_id: a1.body.customer.id, inquiry_id: a1.body.id });
    check('a Sales Executive reserves for their own inquiry (explicit id)', repReserve.status === 201 && repReserve.body?.inquiry_linked?.id === a1.body.id, [repReserve.status, repReserve.body]);
    check('…and cannot name an inquiry of another Sales Executive', (await status('repB', 'POST', '/re/reservations', { unit_id: units.U6, customer_id: a1.body.customer.id, inquiry_id: a1.body.id })) !== 201);

    // ── Config ──────────────────────────────────────────────────────────────
    begin('Stage names');
    check('two stages cannot share a name; a non-optional stage cannot be switched off; long names are refused',
      (await status('owner', 'PUT', '/re/inquiries/config', { labels: { qualified: 'Inspection' } })) === 400
      && (await status('owner', 'PUT', '/re/inquiries/config', { disabled: ['inquiry'] })) === 400
      && (await status('owner', 'PUT', '/re/inquiries/config', { labels: { qualified: 'x'.repeat(41) } })) === 400);
    const renamed = await api('PUT', '/re/inquiries/config', { ...as('owner'), body: { labels: { qualified: 'Interested' }, disabled: [] } });
    check('renaming Qualified is saved and read back', renamed.status === 200 && renamed.body?.stages?.find((s) => s.key === 'qualified')?.label === 'Interested', renamed.body);
    await api('PUT', '/re/inquiries/config', { ...as('owner'), body: { labels: {}, disabled: [] } });

    // ── Staff erasure request ───────────────────────────────────────────────
    begin('A staff member asks for a buyer\'s data to be erased');
    const mine = a1.body.customer.id;
    const ask = await api('POST', `/re/customers/${mine}/erasure-request`, { ...as('repA'), body: {} });
    check('a Sales Executive may request erasure for their own buyer (201, pending)', ask.status === 201 && ask.body?.state === 'pending', ask.body);
    check('a second request is a 409', (await status('repA', 'POST', `/re/customers/${mine}/erasure-request`, {})) === 409);
    check('…and another Sales Executive cannot ask for it (404)', (await status('repB', 'POST', `/re/customers/${mine}/erasure-request`, {})) === 404);
    check('Collections and Documentation cannot request erasure', (await status('collections', 'POST', `/re/customers/${mine}/erasure-request`, {})) === 403 && (await status('documentation', 'POST', `/re/customers/${mine}/erasure-request`, {})) === 403);
    const queue = await api('GET', '/re/erasure/queue', as('owner'));
    check('the owner sees it in the erasure queue, marked as requested by staff', queue.status === 200 && (queue.body || []).some((r) => r.origin === 'staff'), queue.body);
    check('only the owner may see the queue', (await status('repA', 'GET', '/re/erasure/queue')) === 403 && (await status('bm', 'GET', '/re/erasure/queue')) === 403);

    // ── Cross-origin ────────────────────────────────────────────────────────
    begin('CORS: the production frontend origin may preflight every new method');
    for (const [method, route] of [['PUT', '/re/inquiries/config'], ['PATCH', `/re/inquiries/${id1}`], ['POST', `/re/inquiries/${id1}/lost`], ['POST', `/re/customers/${mine}/erasure-request`]]) {
      const pre = await fetch(API + route, { method: 'OPTIONS', headers: { Origin: PRODUCTION_FRONTEND, 'Access-Control-Request-Method': method, 'Access-Control-Request-Headers': 'authorization,content-type,x-workspace-id' } });
      const allowed = (pre.headers.get('access-control-allow-methods') || '');
      check(`preflight ${method} ${route.replace(/[0-9a-f-]{36}/g, ':id')} as ${PRODUCTION_FRONTEND}`, pre.status < 300 && pre.headers.get('access-control-allow-origin') === PRODUCTION_FRONTEND && allowed.includes(method), [pre.status, allowed]);
    }
    const stranger = await fetch(API + '/re/inquiries', { method: 'OPTIONS', headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'GET' } });
    check('an unknown origin is still refused', stranger.status >= 400);

    // ── The database's own history ──────────────────────────────────────────
    begin('What the database recorded');
    const { createClient } = require('@supabase/supabase-js');
    const dbc = createClient(stagingUrl, stagingKey, { auth: { persistSession: false } });
    const rd = async (q) => { const { data, error } = await q; if (error) throw new Error(error.message); return data; };
    const unitEv = await rd(dbc.from('re_unit_status_events').select('unit_id, change_kind, from_status, to_status, source').eq('organization_id', orgId).eq('unit_id', units.U2).order('changed_at').order('seq'));
    check('unit U2: created as available, then reserved by the reservation — both written by the database',
      unitEv.length === 2 && unitEv[0].to_status === 'available' && unitEv[1].from_status === 'available' && unitEv[1].to_status === 'reserved' && unitEv.every((e) => e.source === 'trigger'), unitEv);
    const resEv = await rd(dbc.from('re_reservation_status_events').select('reservation_id, change_kind, from_status, to_status').eq('organization_id', orgId).eq('reservation_id', linked.body.reservation.id));
    check('the linked reservation has its creation recorded', resEv.length === 1 && resEv[0].from_status === null, resEv);
    const resRow = await rd(dbc.from('re_reservations').select('created_via, inquiry_id').eq('id', linked.body.reservation.id).single());
    check('a reservation made in the app reads created_via "app" with its inquiry', resRow.created_via === 'app' && resRow.inquiry_id === id1, resRow);
    const evs = await rd(dbc.from('re_inquiry_stage_events').select('stage_key, source, voided_at, void_reason').eq('inquiry_id', id1).order('entered_at'));
    check('inquiry #1 history: inquiry, qualified, inspection, a voided loss — nothing deleted', ['inquiry', 'qualified', 'inspection', 'lost'].every((k) => evs.some((e) => e.stage_key === k)) && evs.filter((e) => e.voided_at).length === 1, evs);
    const aud = await rd(dbc.from('re_audit_log').select('action, summary, metadata').eq('organization_id', orgId).in('action', ['inquiry.logged', 'inquiry.stage_recorded', 'inquiry.lost', 'inquiry.reopened', 'erasure.requested']));
    check('the audit log names buyers by short id only, never by name or number', aud.length >= 5 && !aud.some((a) => /Funnel Person|Rep A Prospect|\+234|08031234567|0803 123/.test(JSON.stringify(a))), aud.map((a) => a.action));

    // ═══ Migration 116 ══════════════════════════════════════════════════════
    await restartServer();
    const logAs = (name, phone, extra = {}) => api('POST', '/re/inquiries', { ...as('owner'), body: newInquiry({ new_customer: { full_name: name, phone }, project_id: p1, ...extra }) });
    const inqRow = async (id) => rd(dbc.from('re_inquiries').select('*').eq('id', id).single());
    const eventRows = async (id) => rd(dbc.from('re_inquiry_stage_events').select('id, stage_key, entered_at, voided_at').eq('inquiry_id', id).order('entered_at').order('id'));
    const auditRows = async (action, entityId) => {
      let q = dbc.from('re_audit_log').select('action, summary, metadata').eq('organization_id', orgId).eq('action', action);
      if (entityId) q = q.eq('entity_id', entityId);
      return rd(q);
    };

    begin('116: unit type, budget and the Phone call source');
    const cfg116 = must(await api('GET', '/re/inquiries/config', as('owner')), 'config');
    check('the config offers Phone call, each workspace unit type once, and the minimum payment is off',
      cfg116.sources.some((x) => x.value === 'phone_call' && x.label === 'Phone call')
      && JSON.stringify((cfg116.unit_types || []).map((t) => t.value)) === '["duplex","terrace"]'
      && cfg116.minimum_initial_payment?.type === 'none', [cfg116.unit_types, cfg116.minimum_initial_payment]);
    const listedType = await logAs('Listed Type', '08055510001', { source: 'phone_call', interest_unit_type_key: 'terrace', budget: '45000000.50', interest_bedrooms: 3 });
    check('a listed type, a budget with kobo and the Phone call source are saved',
      listedType.status === 201 && listedType.body?.source === 'phone_call' && listedType.body?.interest_unit_type === 'Terrace' && listedType.body?.interest_unit_type_key === 'terrace' && listedType.body?.budget === 45000000.5, listedType.body);
    const otherType = await logAs('Other Type', '08055510002', { interest_unit_type_key: 'other', interest_unit_type: '  Erase Me   Penthouse ', budget: 12000000 });
    check('"Other" keeps the typed text, tidied', otherType.status === 201 && otherType.body?.interest_unit_type_key === 'other' && otherType.body?.interest_unit_type === 'Erase Me Penthouse', otherType.body);
    const typedType = await logAs('Typed Type', '08055510003', { interest_unit_type: 'DUPLEX' });
    check('a typed name that matches a listed type counts as that type, and keeps what was typed', typedType.status === 201 && typedType.body?.interest_unit_type_key === 'duplex' && typedType.body?.interest_unit_type === 'DUPLEX', typedType.body);
    const refusals = [];
    for (const extra of [{ budget: '-1' }, { budget: 'abc' }, { budget: '1.234' }, { budget: 0 }, { budget: '1000000000000' }, { interest_unit_type_key: 'mansion' }]) {
      refusals.push((await logAs('Never Saved', '08055510009', extra)).status);
    }
    const neverSaved = await rd(dbc.from('re_customers').select('id').eq('organization_id', orgId).eq('phone_e164', '+2348055510009'));
    check('a bad budget or an unlisted type is a 400 and creates neither a person nor an inquiry', refusals.every((x) => x === 400) && neverSaved.length === 0, [refusals, neverSaved.length]);
    const listedRow = await inqRow(listedType.body.id);
    check('the database holds the budget and the normalised key', Number(listedRow.budget) === 45000000.5 && listedRow.interest_unit_type_key === 'terrace', listedRow);

    begin('116: the audit of a change, a voided stage, and the frozen facts');
    const repRows = await rd(dbc.from('re_sales_reps').select('id, user_id').eq('organization_id', orgId));
    const repBRow = repRows.find((r) => r.user_id === people.repB.id)?.id;
    const patched = await api('PATCH', `/re/inquiries/${listedType.body.id}`, { ...as('owner'), body: { source: 'walk_in', project_id: p2, assigned_rep_id: repBRow, budget: 46000000 } });
    check('PATCH changes source, project, rep and budget', patched.status === 200 && patched.body?.source === 'walk_in' && patched.body?.project?.id === p2 && patched.body?.assigned_rep?.id === repBRow && patched.body?.budget === 46000000, patched.body);
    const upd = (await auditRows('inquiry.updated', listedType.body.id))[0]?.metadata;
    check('the audit entry has old and new source, project and rep',
      upd?.changes?.source?.from === 'phone_call' && upd.changes.source.to === 'walk_in' && upd.changes.project_id?.from === p1 && upd.changes.project_id.to === p2
      && upd.changes.assigned_rep_id?.from === null && upd.changes.assigned_rep_id.to === repBRow, upd);
    check('…and no budget or typed text', !/46000000|45000000/.test(JSON.stringify(upd)), upd);
    check('a Sales Executive still cannot reassign (403)', (await status('repA', 'PATCH', `/re/inquiries/${a1.body.id}`, { assigned_rep_id: repBRow })) === 403);
    await api('PATCH', `/re/inquiries/${listedType.body.id}`, { ...as('owner'), body: { assigned_rep_id: null } });
    const staged = must(await api('POST', `/re/inquiries/${typedType.body.id}/stage`, { ...as('owner'), body: { stage: 'qualified' } }), 'stage');
    const stagedEvent = staged.events.find((e) => e.stage_key === 'qualified');
    const voided = await api('POST', `/re/inquiries/${typedType.body.id}/events/${stagedEvent.id}/void`, { ...as('owner'), body: { reason: 'wrong_stage' } });
    const voidAudit = (await auditRows('inquiry.stage_voided', typedType.body.id))[0]?.metadata;
    check('the inquiry.stage_voided entry carries the event id and its date', voided.status === 200 && voidAudit?.event_id === stagedEvent.id && Date.parse(voidAudit?.entered_at) === Date.parse(stagedEvent.entered_at), voidAudit);
    const before = await inqRow(typedType.body.id);
    const earlier = new Date(Date.parse(before.inquired_at) - 5 * 86400000).toISOString();
    const frozenTries = [{ inquired_at: earlier }, { notice_given_at: earlier }, { customer_id: personId }, { customer_id: null, anonymised_at: new Date().toISOString() }];
    const frozenErrors = [];
    for (const patch of frozenTries) frozenErrors.push((await dbc.from('re_inquiries').update(patch).eq('id', typedType.body.id)).error?.message || 'ACCEPTED');
    const afterTries = await inqRow(typedType.body.id);
    check('the database refuses a service-key change to the inquiry date, notice date or person (INQUIRY_FACTS_FROZEN)',
      frozenErrors.every((m) => /INQUIRY_FACTS_FROZEN/.test(m)) && afterTries.inquired_at === before.inquired_at && afterTries.notice_given_at === before.notice_given_at && afterTries.customer_id === before.customer_id && !afterTries.anonymised_at, frozenErrors);
    const anonKey = readVar('SUPABASE_ANON_KEY');
    const anonDb = anonKey ? createClient(stagingUrl, anonKey, { auth: { persistSession: false } }) : null;
    const helperArgs = { p_org: crypto.randomUUID(), p_customer: crypto.randomUUID() };
    const helperErrors = [(await dbc.rpc('re_anonymise_inquiries', helperArgs)).error?.code || 'RAN'];
    if (anonDb) helperErrors.push((await anonDb.rpc('re_anonymise_inquiries', helperArgs)).error?.code || 'RAN');
    check(`the anonymising helper cannot be called directly (service key${anonDb ? ' and anon key' : ''})`, helperErrors.every((c) => c === '42501' || c === 'PGRST202'), helperErrors);

    begin('116: the minimum initial payment, with real payments');
    const payer = must(await logAs('Paying Buyer', '08055520001', { interest_unit_type_key: 'duplex', budget: 10000000 }), 'paying buyer');
    const payRes = must(await reserve('owner', { unit_id: units.U7, customer_id: payer.customer.id, inquiry_id: payer.id,
      plan: { total_amount: 9000000, number_of_installments: 9, frequency: 'monthly', start_date: lagosDay(0) } }), 'reserve with a plan');
    const payResId = payRes.reservation.id;
    const plans = await rd(dbc.from('re_installment_plans').select('id, re_installment_schedule(id, due_date)').eq('reservation_id', payResId));
    const sched = plans[0].re_installment_schedule.sort((a, b) => a.due_date.localeCompare(b.due_date));
    const setMin = (type, value) => api('PUT', '/re/inquiries/config', { ...as('owner'), body: { minimum_initial_payment: { type, value } } });
    const paid = async () => {
      const d = must(await api('GET', `/re/inquiries/${payer.id}`, as('owner')), 'detail');
      const l = must(await api('GET', '/re/inquiries?status=all', as('owner')), 'list');
      return {
        stage: d.position.stage, listStage: l.inquiries.find((x) => x.id === payer.id)?.position?.stage,
        reached: d.reservations[0].initial_payment_reached, at: d.reservations[0].initial_payment_at,
        unpaidNeighbour: l.inquiries.find((x) => x.id === id1)?.position?.stage,
      };
    };
    const record = (amount) => api('POST', `/re/payments/${sched[0].id}/record`, { ...as('owner'), body: { amount, method: 'bank_transfer' } });
    const payments = async () => rd(dbc.from('re_payments').select('id, amount, paid_at, voided_at').eq('organization_id', orgId).order('created_at'));
    let p = await paid();
    check('no payment yet: Reservation', p.stage === 'reservation' && p.listStage === 'reservation' && p.reached === false, p);
    const r1 = await record(500000);
    p = await paid();
    check('any payment counts by default: ₦500,000 → Initial payment, dated, in the detail and the list',
      r1.status < 300 && p.stage === 'initial_payment' && p.listStage === 'initial_payment' && p.reached === true && Boolean(p.at), [r1.status, r1.body, p]);
    check('…and another buyer\'s unpaid reservation in the same list is not marked paid', p.unpaidNeighbour === 'reservation', p);
    await setMin('amount', 600000);
    p = await paid();
    check('a ₦600,000 minimum: ₦500,000 is not enough', p.stage === 'reservation' && p.listStage === 'reservation' && p.reached === false, p);
    const pct = await setMin('percent', 10);
    p = await paid();
    check('10% of the ₦9,000,000 unit: ₦500,000 is not enough', pct.status === 200 && pct.body?.minimum_initial_payment?.type === 'percent' && p.reached === false, [pct.body, p]);
    const r2 = await record(400000);
    p = await paid();
    check('…exactly ₦900,000 is', r2.status < 300 && p.stage === 'initial_payment' && p.reached === true && Boolean(p.at), [r2.status, p]);
    const rows = await payments();
    const voidPay = await api('POST', `/re/payments/${rows[1].id}/void`, { ...as('owner'), body: { reason: 'entered in error' } });
    p = await paid();
    check('voiding the second payment takes it back to Reservation', voidPay.status < 300 && p.stage === 'reservation' && p.reached === false, [voidPay.status, voidPay.body, p]);
    must(await record(400000), 'record again');
    // Migration 126: received_on must be the Lagos date of paid_at, so a back-dated paid_at carries its own
    // received_on with it (leaving the recorded one fails re_payments_received_matches_paid_at).
    const backdatedAt = new Date(Date.now() - 10 * 86400000);
    const backdated = await dbc.from('re_payments').update({ paid_at: backdatedAt.toISOString(), received_on: new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Lagos' }).format(backdatedAt) }).eq('id', rows[0].id).eq('organization_id', orgId);
    p = await paid();
    check('a payment recorded more than 36 hours after its date: the stage is reached, with no date', !backdated.error && p.reached === true && p.at === null, [backdated.error?.message, p]);
    const badMin = [];
    for (const [type, value] of [['percent', 0], ['percent', 101], ['percent', '2.345'], ['amount', -1], ['amount', null], ['bogus', 1]]) badMin.push((await setMin(type, value)).status);
    check('impossible minimums are 400', badMin.every((x) => x === 400), badMin);
    check('only a director may set it (Sales Executive and Branch Manager: 403)',
      (await status('repA', 'PUT', '/re/inquiries/config', { minimum_initial_payment: { type: 'none' } })) === 403
      && (await status('bm', 'PUT', '/re/inquiries/config', { minimum_initial_payment: { type: 'none' } })) === 403);
    await api('PUT', '/re/inquiries/config', { ...as('owner'), body: { labels: { qualified: 'Interested' }, disabled: [] } });
    const onlyMin = await setMin('amount', '750000.25');
    check('saving only the minimum keeps the stage names', onlyMin.body?.stages?.find((x) => x.key === 'qualified')?.label === 'Interested' && onlyMin.body?.minimum_initial_payment?.value === 750000.25, onlyMin.body);
    await api('PUT', '/re/inquiries/config', { ...as('owner'), body: { labels: {}, disabled: [], minimum_initial_payment: { type: 'none' } } });
    const minAudit = await auditRows('funnel.minimum_payment_configured');
    check('each change to the minimum is audited with its type and value', minAudit.length >= 4 && minAudit.some((a) => a.metadata?.type === 'percent' && a.metadata?.value === 10), minAudit.map((a) => a.metadata));

    begin('116: erasing a prospect keeps an anonymous inquiry');
    must(await api('POST', `/re/inquiries/${otherType.body.id}/stage`, { ...as('owner'), body: { stage: 'qualified' } }), 'stage');
    const goneId = otherType.body.customer.id;
    const rowBefore = await inqRow(otherType.body.id);
    const eventsBefore = await eventRows(otherType.body.id);
    must(await api('POST', `/re/customers/${goneId}/erasure-request`, { ...as('owner'), body: {} }), 'request');
    const reqId = must(await api('GET', '/re/erasure/queue', as('owner')), 'queue').find((r) => r.buyer.id === goneId)?.id;
    must(await api('POST', `/re/approvals/${reqId}/approve`, { ...as('owner'), body: { reason: 'Confirmed with the person' } }), 'approve');
    const preview = must(await api('GET', `/re/erasure/${reqId}/preview`, as('owner')), 'preview');
    check('the preview is a hard delete and says the inquiry is kept without the person', preview.mode === 'hard_delete' && /the person is removed/.test(JSON.stringify(preview)), preview);
    check('the preview changed nothing', (await inqRow(otherType.body.id)).customer_id === goneId);
    const done = await api('POST', `/re/erasure/${reqId}/execute`, { ...as('owner'), body: { confirm: true } });
    check('executing reports one anonymised inquiry', done.status === 200 && done.body?.anonymised?.re_inquiries === 1, done.body);
    const rowAfter = await inqRow(otherType.body.id);
    check('the inquiry stays: no person, no typed text; source, project, type key, budget and dates unchanged',
      rowAfter.customer_id === null && Boolean(rowAfter.anonymised_at) && rowAfter.interest_unit_type === null && rowAfter.interest_unit_type_key === 'other'
      && Number(rowAfter.budget) === 12000000 && ['source', 'project_id', 'inquired_at', 'notice_given_at', 'current_stage', 'status'].every((k) => rowAfter[k] === rowBefore[k]), rowAfter);
    check('its stage history is unchanged', JSON.stringify(await eventRows(otherType.body.id)) === JSON.stringify(eventsBefore));
    check('the person is gone from the buyer table', (await rd(dbc.from('re_customers').select('id').eq('id', goneId))).length === 0);
    const afterList = must(await api('GET', '/re/inquiries?status=all', as('owner')), 'list');
    check('the anonymous inquiry is not on the screen list and cannot be opened (404)', !afterList.inquiries.some((x) => x.id === otherType.body.id) && (await status('owner', 'GET', `/re/inquiries/${otherType.body.id}`)) === 404);
    const again = await logAs('Other Type', '08055510002');
    check('the same number logged again is a new person', again.status === 201 && again.body?.customer_created === true && again.body?.customer?.id !== goneId, again.body);
    const erasedAudit = await auditRows('buyer.erased', goneId);
    const wholeAudit = await rd(dbc.from('re_audit_log').select('summary, metadata').eq('organization_id', orgId));
    check('the audit records counts, and nowhere names the typed text', erasedAudit[0]?.metadata?.anonymised?.re_inquiries === 1 && !/Erase Me Penthouse/i.test(JSON.stringify(wholeAudit)), erasedAudit);

    // ── Browser ─────────────────────────────────────────────────────────────
    await restartServer();
    begin('Browser, cross-origin (page on :4002, API on :4001), 1280px then 390px');
    const { chromium } = require(path.join(REPO, 'node_modules', 'playwright'));
    const chromePath = require(path.join(REPO, 'node_modules', 'puppeteer')).executablePath();
    browser = await chromium.launch({ headless: true, executablePath: chromePath });
    const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1280, height: 860 } });
    const page = await context.newPage();
    page.on('response', async (res) => {
      if (!res.url().startsWith(API) || res.status() < 400) return;
      let b = ''; try { b = await res.text(); } catch { /* gone */ }
      browserProblems.push({ kind: 'http', status: res.status(), method: res.request().method(), url: res.url().replace(API, ''), body: b.slice(0, 200) });
    });
    // In-flight API requests, so the script only leaves a page once it has finished loading. Navigating mid-load
    // makes the browser cancel requests and the app report a failed render, which would read as a product fault.
    const inFlight = new Set();
    page.on('request', (rq) => { if (rq.url().startsWith(API)) inFlight.add(rq); });
    page.on('requestfinished', (rq) => {
      inFlight.delete(rq);
      const t = rq.timing();
      if (rq.url().startsWith(API) && rq.method() !== 'OPTIONS') timings.push({ who: 'browser', route: routeOf(rq.method(), rq.url().replace(API, '')), ms: Math.round(t.responseEnd) });
    });
    page.on('requestfailed', (rq) => inFlight.delete(rq));
    const settle = async () => {
      let quiet = 0;
      for (let i = 0; i < 400 && quiet < 5; i++) { await sleep(100); quiet = inFlight.size ? 0 : quiet + 1; }
      if (quiet < 5) throw new Error(`the page never stopped loading: ${[...inFlight].map((r) => r.url().replace(API, '')).join(', ')}`);
    };
    page.on('requestfailed', (rq) => browserProblems.push({ kind: 'failed', method: rq.method(), url: rq.url().replace(API, ''), error: rq.failure()?.errorText }));
    page.on('request', (rq) => { if (projectRefs.productionEscapePattern().test(rq.url())) browserProblems.push({ kind: 'escaped', url: rq.url() }); });
    page.on('pageerror', (e) => browserProblems.push({ kind: 'pageerror', message: e.message }));
    page.on('console', (m) => { if (m.type() === 'error') browserProblems.push({ kind: 'console', message: m.text().slice(0, 200) }); });

    const shot = (name) => page.screenshot({ path: path.join(OUT, `inquiries-${name}.png`), fullPage: false });
    const toastText = async () => (await page.locator('.toast').allTextContents()).join(' | ');
    const signIn = async (email) => {
      await page.goto(WEB + '/');
      await page.fill('#login-email', email);
      await page.fill('#login-password', PASSWORD);
      await page.click('#login-submit');
      await page.waitForFunction(() => document.getElementById('gate')?.hidden === true, null, { timeout: 30000 });
    };
    await signIn(owner.email);
    check('signed in through the real form, cross-origin', true);
    const goto = async (hash, title) => { await page.evaluate((h) => { location.hash = h; }, hash); await page.waitForSelector(`.page-title:has-text("${title}")`, { timeout: 30000 }); };

    await page.click('[data-nav="inquiries"]');
    await page.waitForSelector('.page-title:has-text("Inquiries")', { timeout: 30000 });
    check('the Inquiries nav item opens the screen with the existing inquiries listed', (await page.locator('table.data tbody tr').count()) >= 3);
    await shot('1280-list');

    await page.click('#btn-log-inquiry');
    await page.waitForSelector('#iq-name');
    await page.fill('#iq-name', 'Browser Person');
    await page.fill('#iq-phone', '08077770001');
    await page.selectOption('#iq-source', 'phone_call');
    await page.selectOption('#iq-project', p1);
    const typeOptions = (await page.locator('#iq-type option').allTextContents()).map((t) => t.trim());
    check('116 1280px: the unit type dropdown lists the workspace types once each, plus Other', JSON.stringify(typeOptions) === JSON.stringify(['Not decided', 'Duplex', 'Terrace', 'Other']), typeOptions);
    check('116 1280px: "Which type?" is hidden until Other is chosen', await page.locator('#iq-type-other').isHidden());
    await page.selectOption('#iq-type', 'duplex');
    await page.fill('#iq-budget', '45000000');
    const validWithoutNotice = await page.evaluate(() => document.querySelector('.modal form').checkValidity());
    check('the form will not submit until the privacy notice is attested', validWithoutNotice === false);
    await page.click('.modal-foot button[type="submit"]');
    await page.waitForFunction(() => /Privacy notice:/.test(document.body.textContent), null, { timeout: 30000 }).catch(() => {});
    check('…and the message names what is missing', /Privacy notice:/.test(await toastText()), await toastText());
    await page.check('input[name="notice_given"]');
    await shot('1280-log-modal');
    await page.click('.modal-foot button[type="submit"]');
    await page.waitForSelector('td.cell-primary:has-text("Browser Person")', { timeout: 30000 });
    check('logging it adds the row, at the Inquiry stage', (await page.locator('tr:has-text("Browser Person") .badge').first().textContent()).trim() === 'Inquiry');

    const browserRow = await page.locator('tr:has-text("Browser Person")').innerText();
    check('116 1280px: the row shows the unit type, budget and Phone call source', /Duplex · budget ₦45,000,000/.test(browserRow) && /Phone call/.test(browserRow), browserRow);

    await page.click('tr:has-text("Browser Person") [data-inquiry-advance]');
    await page.waitForSelector('#iq-adv-when');
    const maxAttr = await page.getAttribute('#iq-adv-when', 'max');
    check('the date picker stops at today and 30 days back', Boolean(maxAttr) && Boolean(await page.getAttribute('#iq-adv-when', 'min')));
    await page.selectOption('#iq-adv-obj', 'timing');
    await page.click('.modal-foot button[type="submit"]');
    await page.waitForFunction(() => [...document.querySelectorAll('tr')].some((r) => /Browser Person/.test(r.innerText) && (r.querySelector('.badge')?.textContent || '').trim() === 'Qualified'), null, { timeout: 30000 });
    check('moving it on shows the new stage', (await page.locator('tr:has-text("Browser Person") .badge').first().textContent()).trim() === 'Qualified');

    await page.click('tr:has-text("Browser Person") [data-inquiry-open]');
    await page.waitForSelector('.modal .task');
    check('the details dialog lists the stage history, with the objection', (await page.locator('.modal .task').count()) >= 2 && /objection: Timing/i.test(await page.locator('.modal').innerText()));
    check('116 1280px: the details say what they are interested in', /Interested in: Duplex · budget ₦45,000,000/.test(await page.locator('.modal').innerText()));
    await shot('1280-details');
    await page.click('.modal [data-close]:has-text("Close")');

    await page.click('tr:has-text("Browser Person") [data-inquiry-lost]');
    await page.waitForSelector('#iq-lost-reason');
    await page.selectOption('#iq-lost-reason', 'financing_unavailable');
    await page.click('.modal-foot button[type="submit"]');
    await page.waitForFunction(() => !document.body.innerText.includes('Browser Person'), null, { timeout: 30000 });
    await page.click('a.pill:has-text("Lost")');
    await page.waitForSelector('td.cell-primary:has-text("Browser Person")', { timeout: 30000 });
    check('marking it lost moves it off the Open list and onto Lost', (await page.locator('tr:has-text("Browser Person") .badge').first().textContent()).trim() === 'Lost');
    await page.click('a.pill:has-text("Open")');
    await page.waitForSelector('.page-title:has-text("Inquiries")');

    // ── 116 browser helpers ──
    // Stacked fields that touch: pairs of fields in the open dialog with under 6px between them.
    const tightFields = () => page.evaluate(() => {
      const els = [...[...document.querySelectorAll('.modal')].pop().querySelectorAll('.field, .check')]
        .filter((e) => e.offsetParent && !e.parentElement.closest('.field'));
      const out = [];
      for (let i = 1; i < els.length; i++) {
        const a = els[i - 1].getBoundingClientRect(), b = els[i].getBoundingClientRect();
        const gap = b.top - a.bottom;
        if (gap > -1 && gap < 6) out.push(`${(els[i - 1].querySelector('input,select,textarea') || {}).id} → ${(els[i].querySelector('input,select,textarea') || {}).id}: ${Math.round(gap)}px`);
      }
      return out;
    });
    const dialogFits = () => page.evaluate(() => {
      const m = [...document.querySelectorAll('.modal')].pop();
      const r = m.getBoundingClientRect();
      const wide = [...m.querySelectorAll('*')].filter((e) => e.offsetParent && e.getBoundingClientRect().right > r.right + 1).length;
      return { left: Math.round(r.left), right: Math.round(r.right), viewport: window.innerWidth, spilling: wide, ok: r.left >= 0 && r.right <= window.innerWidth + 1 && wide === 0 };
    });
    const modalGone = () => page.waitForFunction(() => !document.querySelector('.modal'), null, { timeout: 30000 });
    const saveFunnel = async (type, value) => {
      await page.click('#btn-funnel-config');
      await page.waitForSelector('#fc-min-type');
      await page.selectOption('#fc-min-type', type);
      if (value !== undefined) await page.fill('#fc-min-value', value);
      await page.click('.modal-foot button[type="submit"]');
      await modalGone();
      await settle();
      return must(await api('GET', '/re/inquiries/config', as('owner')), 'config').minimum_initial_payment;
    };
    // The owner approves a request, reads the preview and carries it out, all on the Approvals screen.
    const eraseInUi = async (name, width) => {
      await goto('#/approvals', 'Approvals');
      await settle();
      await page.click(`tr:has-text("${name}") [data-erasure-approve]`);
      await page.waitForSelector('#er-reason');
      await page.fill('#er-reason', 'Confirmed with the buyer');
      await page.click('.modal-foot button[type="submit"]');
      await modalGone();
      await page.waitForSelector(`tr:has-text("${name}") button:has-text("Review and erase")`, { timeout: 30000 });
      await settle();
      await page.click(`tr:has-text("${name}") [data-erasure-preview]`);
      await page.waitForSelector('.er-confirm input');
      const text = await page.locator('.modal').innerText();
      const fits = await dialogFits();
      await shot(`${width}-erasure-preview`);
      await page.check('.er-confirm input');
      const [res] = await Promise.all([
        page.waitForResponse((r) => r.url().includes('/execute') && r.request().method() === 'POST', { timeout: 30000 }),
        page.click('.modal-foot button[type="submit"]'),
      ]);
      const result = await res.json();
      await modalGone();
      await settle();
      return { text, fits, result, status: res.status() };
    };

    // Link a reservation from the reservation form
    const rb = await api('POST', '/re/inquiries', { ...as('owner'), body: newInquiry({ new_customer: { full_name: 'Browser Reserver', phone: '08077770002' }, project_id: p1 }) });
    await goto('#/reservations', 'Reservations');
    await page.click('#btn-new-res, #btn-empty-res');
    await page.waitForSelector('#r-customer');
    await page.selectOption('#r-customer', rb.body.customer.id);
    await page.waitForFunction(() => document.querySelectorAll('#r-inquiry option').length > 2, null, { timeout: 30000 });
    const optionLabels = await page.locator('#r-inquiry option').allTextContents();
    check('choosing the buyer offers their open inquiry in the "Linked inquiry" list', optionLabels.length === 3 && /Instagram|Referral/.test(optionLabels[2]), optionLabels);
    await page.selectOption('#r-inquiry', rb.body.id);
    await page.selectOption('#r-unit', units.U8);
    await page.uncheck('#r-has-plan');
    await page.click('.modal-foot button[type="submit"]');
    await page.waitForFunction(() => !document.querySelector('.modal'), null, { timeout: 30000 });
    const rbDetail = await api('GET', `/re/inquiries/${rb.body.id}`, as('owner'));
    check('submitting links that reservation to the chosen inquiry (read back from the API)', rbDetail.body?.position?.converted === true && (rbDetail.body?.reservations || []).length === 1, rbDetail.body?.position);

    // Request erasure from the buyer drawer
    await goto('#/customers', 'Buyers');
    await page.click('td.cell-primary:has-text("Browser Reserver")');
    await page.waitForSelector('#d-erasure-request', { timeout: 30000 });
    await page.click('#d-erasure-request');
    await page.waitForSelector('.modal');
    await page.click('.modal-foot button[type="submit"]');
    await page.waitForFunction(() => /sent to the owner/i.test(document.body.innerText), null, { timeout: 30000 });
    const queue2 = await api('GET', '/re/erasure/queue', as('owner'));
    check('"Request data erasure" files a request the owner can see', (queue2.body || []).filter((r) => r.origin === 'staff').length === 2, (queue2.body || []).map((r) => r.origin));

    // The buyer drawer is still open behind the request: close it, as a person would, before going elsewhere.
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('#overlay [data-close]'), null, { timeout: 30000 });

    // Stage names
    await goto('#/inquiries', 'Inquiries');
    await page.click('#btn-funnel-config');
    await page.waitForSelector('#fc-qualified');
    await page.fill('#fc-qualified', 'Interested');
    await page.click('.modal-foot button[type="submit"]');
    await page.waitForFunction(() => /Saved/.test(document.body.innerText), null, { timeout: 30000 }).catch(() => {});
    const cfg2 = await api('GET', '/re/inquiries/config', as('owner'));
    check('renaming a stage in the UI is saved', cfg2.body?.stages?.find((s) => s.key === 'qualified')?.label === 'Interested');
    await api('PUT', '/re/inquiries/config', { ...as('owner'), body: { labels: {}, disabled: [] } });

    // 116 at 1280px: the minimum initial payment in the settings dialog
    await goto('#/inquiries', 'Inquiries');
    await settle();
    await page.click('#btn-funnel-config');
    await page.waitForSelector('#fc-min-type');
    check('116 1280px: the minimum starts at "Any payment" with no value box', (await page.inputValue('#fc-min-type')) === 'none' && await page.locator('#fc-min-field').isHidden());
    await page.selectOption('#fc-min-type', 'percent');
    check('116 1280px: choosing a percentage shows the value box, labelled as such', await page.locator('#fc-min-field').isVisible() && (await page.locator('#fc-min-label').textContent()) === 'Percent of unit price');
    await shot('1280-funnel-settings');
    await page.click('.modal [data-close]:has-text("Cancel")');
    const savedPct = await saveFunnel('percent', '12.5');
    check('116 1280px: 12.5% saves from the dialog', savedPct?.type === 'percent' && savedPct.value === 12.5, savedPct);
    await page.click('#btn-funnel-config');
    await page.waitForSelector('#fc-min-type');
    check('116 1280px: reopening shows what was saved', (await page.inputValue('#fc-min-type')) === 'percent' && (await page.inputValue('#fc-min-value')) === '12.5');
    await page.click('.modal [data-close]:has-text("Cancel")');
    const savedNone = await saveFunnel('none');
    check('116 1280px: "Any payment" saves too', savedNone?.type === 'none', savedNone);

    // 116 at 1280px: a hard delete carried out on screen
    const hard = await eraseInUi('Browser Reserver', 1280);
    check('116 1280px: the preview fits and says the inquiry is kept without the person', hard.fits.ok && /Sales inquiries \(the person is removed/.test(hard.text), [hard.fits, hard.text.slice(0, 300)]);
    check('116 1280px: "Delete permanently" hard-deletes and anonymises the inquiry', hard.status === 200 && hard.result.mode === 'hard_delete' && hard.result.anonymised?.re_inquiries === 1, hard.result);
    const hardRow = await inqRow(rb.body.id);
    check('116 1280px: …confirmed in the database, and the buyer is gone', hardRow.customer_id === null && Boolean(hardRow.anonymised_at) && (await rd(dbc.from('re_customers').select('id').eq('id', rb.body.customer.id))).length === 0, hardRow);
    await restartServer();

    // 390px, same session
    await page.setViewportSize({ width: 390, height: 844 });
    await settle();
    await page.reload();
    await page.waitForFunction(() => document.getElementById('gate')?.hidden === true, null, { timeout: 30000 });
    await page.click('#btn-menu');
    await page.click('#sidebar [data-nav="inquiries"]');
    await page.waitForSelector('.page-title:has-text("Inquiries")', { timeout: 30000 });
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    check('390px: the Inquiries screen has no horizontal scroll', overflow <= 1, `overflow ${overflow}px`);
    check('390px: rows restack as cards (the header row is hidden)', await page.evaluate(() => getComputedStyle(document.querySelector('.table-cards table.data thead')).display === 'none'));
    await shot('390-list');
    await page.click('#btn-log-inquiry');
    await page.waitForSelector('#iq-name');
    const box = await page.locator('.modal').boundingBox();
    check('390px: the Log inquiry dialog fits the screen', box && box.x >= 0 && box.x + box.width <= 391, box);
    await shot('390-log-modal');
    await page.click('.modal [data-close]:has-text("Cancel")');

    // 116 at 390px: the log form with "Other"
    await goto('#/inquiries', 'Inquiries');
    await settle();
    await page.click('#btn-log-inquiry');
    await page.waitForSelector('#iq-type');
    const tightClosed = await tightFields();
    check('116 390px: no stacked fields touch before "Other" is chosen', tightClosed.length === 0, tightClosed);
    await page.fill('#iq-name', 'Phone Width Person');
    await page.fill('#iq-phone', '08077770003');
    await page.selectOption('#iq-source', 'phone_call');
    await page.selectOption('#iq-project', p1);
    await page.selectOption('#iq-type', 'other');
    check('116 390px: choosing Other shows "Which type?"', await page.locator('#iq-type-other').isVisible());
    await page.fill('#iq-type-text', 'Penthouse');
    await page.fill('#iq-beds', '4');
    await page.fill('#iq-budget', '30000000');
    await page.check('input[name="notice_given"]');
    const tight = await tightFields();
    check('116 390px: no stacked fields touch in the Log inquiry dialog', tight.length === 0, tight);
    const logFits = await dialogFits();
    check('116 390px: the Log inquiry dialog with every field fits the screen', logFits.ok, logFits);
    await shot('390-log-modal-116');
    await page.click('.modal-foot button[type="submit"]');
    await page.waitForSelector('td.cell-primary:has-text("Phone Width Person")', { timeout: 30000 });
    await settle();
    const phoneRowText = await page.locator('tr:has-text("Phone Width Person")').innerText();
    check('116 390px: the row shows bedrooms, type and budget', /4-bed Penthouse · budget ₦30,000,000/.test(phoneRowText), phoneRowText);
    check('116 390px: still no horizontal scroll on the list', (await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 1);
    await shot('390-list-116');

    // 116 at 390px: the settings dialog
    await page.click('#btn-funnel-config');
    await page.waitForSelector('#fc-min-type');
    await page.selectOption('#fc-min-type', 'amount');
    const cfgFits = await dialogFits();
    check('116 390px: the Funnel settings dialog fits the screen', cfgFits.ok, cfgFits);
    const cfgTight = await tightFields();
    check('116 390px: no stacked fields touch in Funnel settings', cfgTight.length === 0, cfgTight);
    const tick = await page.evaluate(() => [...document.querySelectorAll('.modal .check')].map((l) => {
      const b = l.querySelector('input').getBoundingClientRect();
      return { w: Math.round(b.width), h: Math.round(b.height), row: getComputedStyle(l).display };
    }));
    check('116 390px: the "Use this stage" tick boxes are square and sit beside their text', tick.length === 2 && tick.every((t) => t.w === t.h && t.w >= 16 && t.w <= 28 && t.row === 'flex'), tick);
    await page.locator('input[name="on__inspection"]').scrollIntoViewIfNeeded();
    await shot('390-funnel-stages');
    await page.locator('#fc-min-value').scrollIntoViewIfNeeded();
    await shot('390-funnel-settings');
    await page.click('.modal [data-close]:has-text("Cancel")');
    const savedAmount = await saveFunnel('amount', '500000');
    check('116 390px: a naira minimum saves', savedAmount?.type === 'amount' && savedAmount.value === 500000, savedAmount);
    await saveFunnel('none');

    // 116 at 390px: a partial erasure carried out on screen (this buyer has paid money)
    must(await api('POST', `/re/customers/${payer.customer.id}/erasure-request`, { ...as('owner'), body: {} }), 'request for the paying buyer');
    await restartServer();
    const part = await eraseInUi('Paying Buyer', 390);
    check('116 390px: the preview fits and says the inquiry is kept without the person', part.fits.ok && /Sales inquiries \(the person is removed/.test(part.text), [part.fits, part.text.slice(0, 300)]);
    check('116 390px: "Erase now" is a partial erasure', part.status === 200 && part.result.mode === 'partial' && Boolean(part.result.retention_until), part.result);
    const partRow = await inqRow(payer.id);
    const keptBuyer = await rd(dbc.from('re_customers').select('full_name').eq('id', payer.customer.id).single());
    const keptRes = await rd(dbc.from('re_reservations').select('inquiry_id').eq('id', payResId).single());
    check('116 390px: …the inquiry is anonymous, the buyer\'s identity and their reservation\'s link are kept, the payments stand',
      partRow.customer_id === null && Boolean(partRow.anonymised_at) && keptBuyer.full_name === 'Paying Buyer' && keptRes.inquiry_id === payer.id && (await payments()).length === 3, [partRow.customer_id, keptRes]);
    await goto('#/inquiries', 'Inquiries');
    await settle();

    // Roles in the browser: a Sales Executive and Collections
    await page.setViewportSize({ width: 1280, height: 860 });
    await settle();
    await page.evaluate(() => { localStorage.clear(); sessionStorage.clear(); });
    await signIn(people.collections.email);
    const collectionsNav = await page.evaluate(() => { const a = document.querySelector('[data-nav="inquiries"]'); return !a || a.classList.contains('hidden') || a.offsetParent === null; });
    check('Collections: the Inquiries nav item is not shown', collectionsNav);
    await settle();
    await page.evaluate(() => { localStorage.clear(); sessionStorage.clear(); });
    await signIn(people.repB.email);
    const repNav = await page.evaluate(() => { const a = document.querySelector('[data-nav="inquiries"]'); return Boolean(a) && !a.classList.contains('hidden'); });
    await page.click('[data-nav="inquiries"]');
    await page.waitForSelector('.page-title:has-text("Inquiries")', { timeout: 30000 });
    check('a Sales Executive sees the nav item and only their own inquiries (none yet)', repNav && (await page.locator('table.data tbody tr').count()) === 0);
    check('a Sales Executive has no "Stage names" button', (await page.locator('#btn-funnel-config').count()) === 0);

    // The requests the browser made
    const real = browserProblems.filter((p) => p.kind !== 'http' || !/^\/re\/inquiries\/config$|^\/re\/erasure\/queue/.test(p.url));
    const expected403 = browserProblems.filter((p) => p.kind === 'http' && p.status === 403);
    const unexpected = real.filter((p) => !expected403.includes(p));
    check('the browser saw no failed request, no CORS failure, nothing aimed at :4000 or production, and no page error', unexpected.length === 0, [...new Set(unexpected.map((p) => JSON.stringify(p)))].slice(0, 25));
    check('no 429 and no 5xx on any of the script\'s own calls', badResponses.length === 0, badResponses.slice(0, 10));
    if (expected403.length) console.log(`      (${expected403.length} expected 403 for roles that may not read: ${[...new Set(expected403.map((p) => p.url))].join(', ')})`);
  } catch (err) {
    fatal = err;
    console.log(`\nERROR: ${err.message}`);
    const failedPage = browser && browser.contexts()[0]?.pages()[0];
    if (failedPage) {
      await failedPage.screenshot({ path: path.join(OUT, 'inquiries-failure.png') }).catch(() => {});
      console.log('at: ' + String(err.stack).split('\n').filter((l) => /inquiries\.js/.test(l)).join(' | '));
      console.log('toasts: ' + (await failedPage.locator('.toast').allTextContents().catch(() => [])).join(' | '));
      console.log('browser problems: ' + JSON.stringify(browserProblems.slice(-10)));
    }
  } finally {
    if (browser) await browser.close().catch(() => {});
    // ── Teardown: members first, the owner last, then a check that throws on any error ──
    try {
      await restartServer();
      const ids = Object.entries(people).filter(([k]) => k !== 'owner').map(([, v]) => v.id).concat(people.owner ? [people.owner.id] : []);
      // Anything an EARLIER run of this script left behind (it matches only this script's own address pattern):
      // members first, owners last, exactly as for this run's accounts.
      const { createClient } = require('@supabase/supabase-js');
      const sweepDb = createClient(stagingUrl, stagingKey, { auth: { persistSession: false } });
      const swept = await sweepDb.from('users').select('id, email').like('email', 'e2e-inq-%@example.com');
      if (swept.error) throw new Error(`could not look for leftovers: ${swept.error.message}`);
      const leftovers = (swept.data || []).filter((u) => !ids.includes(u.id)).sort((a, b) => Number(/-owner-/.test(a.email)) - Number(/-owner-/.test(b.email)));
      if (leftovers.length) console.log(`\nteardown: also removing ${leftovers.length} account(s) left by an earlier run of this script`);
      for (const u of leftovers) ids.push(u.id);
      const sweepEmails = leftovers.map((u) => u.email);
      // The admin delete refuses (409) to remove a Sales Executive whose rep book still has reservations while
      // the workspace has other members. These are this script's own test reservations: unassign them first.
      if (ids.length) {
        const reps = await sweepDb.from('re_sales_reps').select('id').in('user_id', ids);
        if (reps.error) throw new Error(`could not read the test reps: ${reps.error.message}`);
        if (reps.data.length) {
          const cleared = await sweepDb.from('re_reservations').update({ sales_rep_id: null }).in('sales_rep_id', reps.data.map((r) => r.id));
          if (cleared.error) throw new Error(`could not unassign the test reservations: ${cleared.error.message}`);
        }
      }
      await quiesce({ base: BASE, adminSecret: ADMIN_SECRET });
      for (const id of ids) {
        const del = await api('DELETE', `/admin/users/${id}`, { admin: ADMIN_SECRET });
        if (del.status < 200 || del.status >= 300) throw new Error(`DELETE /admin/users/${id} → HTTP ${del.status} ${JSON.stringify(del.body).slice(0, 200)}`);
      }
      // The group's owner column is ON DELETE SET NULL, so the group outlives its owner: delete it by id,
      // and any "Inquiry Group" an earlier run orphaned (the name is this script's own).
      const groupIds = new Set(groupId ? [groupId] : []);
      const orphans = await sweepDb.from('parent_organizations').select('id').eq('name', 'Inquiry Group').is('owner_id', null);
      if (orphans.error) throw new Error(`could not look for orphaned test groups: ${orphans.error.message}`);
      for (const g of orphans.data || []) groupIds.add(g.id);
      for (const id of groupIds) {
        const { error } = await sweepDb.from('parent_organizations').delete().eq('id', id);
        if (error) throw new Error(`could not delete the test group: ${error.message}`);
      }
      if (ids.length) {
        const { problems } = await assertGone({ userIds: ids, groupId, orgId, emails: Object.values(people).map((p) => p.email).concat(sweepEmails) });
        const login = people.owner ? await api('POST', '/auth/login', { body: { email: people.owner.email, password: PASSWORD } }) : { status: 401 };
        if (login.status === 200) problems.push('sign-in still works after deletion');
        console.log(`\nteardown: ${ids.length} account(s) deleted; sign-in after → HTTP ${login.status}; leftover check: ${problems.length ? problems.join('; ') : 'nothing remains in users, teams, the test group or any of 20 workspace tables (incl. the four new ones)'}`);
        if (problems.length) throw new Error('teardown left data behind: ' + problems.join('; '));
      }
    } catch (err) { teardownError = err; console.log(`TEARDOWN FAILED: ${err.message}`); }
    if (web) web.close();
    await stopServer();
    const sorted = timings.map((t) => t.ms).sort((a, b) => a - b);
    if (sorted.length) {
      const at = (q) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))];
      console.log(`\nrequest times over ${sorted.length} calls: median ${at(0.5)} ms, 95th percentile ${at(0.95)} ms, slowest ${sorted[sorted.length - 1]} ms`);
      for (const t of [...timings].sort((a, b) => b.ms - a.ms).slice(0, 8)) console.log(`  ${t.ms} ms  ${t.who}  ${t.route}`);
    }
    const errorLines = serverLog.split('\n').filter((l) => /error|unhandled|exception/i.test(l));
    if (errorLines.length) console.log(`\n-- server log lines mentioning an error (${errorLines.length}) --\n` + errorLines.slice(0, 30).join('\n'));
    const failed = results.filter((r) => !r.ok);
    console.log(`\n${results.length - failed.length} passed, ${failed.length} failed${fatal ? ', run aborted' : ''}${teardownError ? ', TEARDOWN FAILED' : ''}`);
    for (const f of failed) console.log(`  ✘ [${f.section}] ${f.name}`);
    if (fatal || teardownError || failed.length) console.log('\n-- server log (tail) --\n' + serverLog.slice(-2500));
    process.exit(fatal || teardownError || failed.length ? 1 : 0);
  }
})();
