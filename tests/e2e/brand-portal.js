// tests/e2e/brand-portal.js — the branded buyer portal (migration 119), against STAGING only.
//
//   node tests/e2e/brand-portal.js
//
// REQUIRES  .env.staging (git-ignored) pointing at the staging project; ports 4001 and 4002 free
//           (or E2E_PORT=n for n and n+1). The script starts its own API server on :4001 (cron off,
//           a one-off ADMIN_SECRET that never touches a file, email/SMS/WhatsApp keys blanked so
//           nothing can leave staging) and a static server for frontend/ on :4002 — a DIFFERENT
//           origin, so the browser pass is cross-origin like the deployed Vercel→Render pair. That
//           static server also sends the PRODUCTION Content-Security-Policy from frontend/vercel.json
//           (with the staging API added to connect-src), so a theme that only works with a looser
//           policy fails here instead of in production.
//
// TWO MODES, chosen by a read-only probe of staging:
//   migration 119 applied      the full pass: roles, validation, logo upload, the portal and signing
//                              page for two workspaces, the admin-only footer switch, a hostile
//                              name, the audit log, then the browser at 1280px and 390px as owner,
//                              sales director, sales executive and buyer.
//   migration 119 NOT applied  the degradation pass: the portal and signing page still work with
//                              the default brand and footer, the settings brand routes answer 503
//                              with a plain reason, and the browser shows the default look. It says
//                              so loudly at the end — apply migrations/119_portal_brand.sql to
//                              staging by hand and run it again for the full pass.
// This script never applies a migration and never connects to a database to change schema; it
// reads the staging project through the service key the same way tests/e2e/inquiries.js does.
//
// TEARDOWN: always — members first, owners last, through the admin API; the uploaded logos are
// removed from Storage; then a check that throws on any query error and names anything left.
const fs = require('fs');
const path = require('path');
const http = require('http');
const zlib = require('zlib');
const crypto = require('crypto');
const { quiesce } = require('./support/quiesce'); // wait for background work before deleting (support/quiesce.js)
const { approveIfPending } = require('./support/signupApproval');
const { spawn } = require('child_process');

const REPO = path.resolve(__dirname, '..', '..');
// A plan that starts 60 days after today in Lagos, so its first installment is always in the
// future. A fixed date here turned this suite red once that date passed.
const { lagosDateOf, addDays } = require('../../src/utils/lagosTime');
const FUTURE_START = addDays(lagosDateOf(new Date()), 60);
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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const brandLib = require(path.join(REPO, 'frontend', 'brand.js'));

const envPath = path.join(REPO, '.env.staging');
if (!fs.existsSync(envPath)) { console.error('REFUSING: .env.staging not found.'); process.exit(2); }
const envText = fs.readFileSync(envPath, 'utf8');
const readVar = (k) => ((envText.match(new RegExp(`^${k}=(.*)$`, 'm')) || [])[1] || '').trim().replace(/^["']|["']$/g, '');
const stagingUrl = readVar('SUPABASE_URL');
const stagingKey = readVar('SUPABASE_SERVICE_ROLE_KEY');
const stagingJwt = readVar('JWT_SECRET');
if (!stagingUrl || stagingUrl.includes(PROD_REF)) { console.error(`REFUSING: .env.staging SUPABASE_URL is "${stagingUrl}" — not a staging project.`); process.exit(2); }
if (!stagingKey || !stagingJwt) { console.error('REFUSING: .env.staging is missing the service key or JWT_SECRET.'); process.exit(2); }

const results = [];
let section = '';
function begin(name) { section = name; console.log(`\n▶ ${name}`); }
function check(name, cond, detail) {
  results.push({ section, name, ok: Boolean(cond) });
  console.log(`  ${cond ? '✔' : '✘'} ${name}${cond || detail === undefined ? '' : `\n      ${typeof detail === 'string' ? detail : JSON.stringify(detail).slice(0, 700)}`}`);
}

const badResponses = [];
async function api(method, p, { token, body, admin, workspace } = {}) {
  const headers = { Accept: 'application/json' };
  if (body) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = 'Bearer ' + token;
  if (admin) headers.Authorization = 'Bearer ' + admin;
  if (workspace) headers['X-Workspace-Id'] = workspace;
  const res = await fetch(API + p, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
  if (res.status === 429 || res.status >= 500) badResponses.push(`${method} ${p.replace(/[0-9a-f-]{36}/g, ':id')} → ${res.status} ${text.slice(0, 200)}`);
  return { status: res.status, body: json ?? text };
}
function must(r, what) {
  if (r.status >= 400) throw new Error(`${what} failed: HTTP ${r.status} ${JSON.stringify(r.body).slice(0, 400)}`);
  return r.body;
}

// A real PNG (solid colour), built here so the upload goes through the server's own type/content/size checks.
function makePng(size, [r, g, b]) {
  const crc = (buf) => (zlib.crc32 ? zlib.crc32(buf) >>> 0 : (() => { let c, n, k; const t = []; for (n = 0; n < 256; n++) { c = n; for (k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } let x = 0xFFFFFFFF; for (const byte of buf) x = t[(x ^ byte) & 0xFF] ^ (x >>> 8); return (x ^ 0xFFFFFFFF) >>> 0; })());
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type), data]);
    const sum = Buffer.alloc(4); sum.writeUInt32BE(crc(body));
    return Buffer.concat([len, body, sum]);
  };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 2;
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: size }, () => [r, g, b]).flat())]);
  const raw = Buffer.concat(Array.from({ length: size }, () => row));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

// The production CSP (frontend/vercel.json), with the staging API added so the page can reach it.
function productionCsp() {
  const vercel = JSON.parse(fs.readFileSync(path.join(REPO, 'frontend', 'vercel.json'), 'utf8'));
  let csp = null;
  for (const rule of vercel.headers || []) for (const h of rule.headers || []) if (h.key === 'Content-Security-Policy') csp = h.value;
  if (!csp) throw new Error('frontend/vercel.json has no Content-Security-Policy to test against');
  return csp.replace(/connect-src /, `connect-src ${BASE} ${stagingUrl} `);
}

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json' };
function startWebServer() {
  const root = path.join(REPO, 'frontend');
  const csp = productionCsp();
  const srv = http.createServer((req, res) => {
    const url = new URL(req.url, WEB);
    let rel = decodeURIComponent(url.pathname);
    if (rel === '/') rel = '/index.html';
    const headers = { 'Content-Security-Policy': csp };
    if (rel === '/config.js') {
      res.writeHead(200, { ...headers, 'Content-Type': 'text/javascript' });
      return res.end(`window.__API_BASE__ = ${JSON.stringify(API)};`);
    }
    const file = path.normalize(path.join(root, rel));
    if (!file.startsWith(root) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { ...headers, 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise((resolve) => srv.listen(WEB_PORT, () => resolve(srv)));
}

const TAG_PREFIX = 'e2e-brand';
const LOGO_BUCKET_FALLBACK = 'public-assets';

async function assertGone({ db, userIds, orgIds, emails }) {
  const problems = [];
  const count = async (label, q) => {
    const { count: c, error } = await q;
    if (error) throw new Error(`teardown check "${label}" could not run: ${error.message}`);
    if (c) problems.push(`${label}: ${c} row(s) remain`);
  };
  for (const id of userIds) await count(`users ${id}`, db.from('users').select('id', { count: 'exact', head: true }).eq('id', id));
  for (const e of emails) await count(`users by email ${e}`, db.from('users').select('id', { count: 'exact', head: true }).eq('email', e));
  for (const orgId of orgIds) {
    await count('teams', db.from('teams').select('id', { count: 'exact', head: true }).eq('id', orgId));
    for (const t of ['re_projects', 're_units', 're_customers', 're_reservations', 're_installment_plans', 're_installment_schedule', 're_payments',
      're_documents', 're_notifications', 're_audit_log', 're_org_settings', 're_sales_reps']) {
      await count(t, db.from(t).select('organization_id', { count: 'exact', head: true }).eq('organization_id', orgId));
    }
  }
  return problems;
}

(async () => {
  const ADMIN_SECRET = crypto.randomBytes(32).toString('hex');
  const { createClient } = require('@supabase/supabase-js');
  const db = createClient(stagingUrl, stagingKey, { auth: { persistSession: false } });
  const rd = async (q) => { const { data, error } = await q; if (error) throw new Error(`staging read failed: ${error.message}`); return data; };
  let server; let web; let serverLog = ''; let browser;
  const people = {};
  const orgs = {};      // w1, w2 → team id
  let fatal = null; let teardownError = null; let migrated = null;   // null until staging has been probed
  const browserProblems = [];
  const externalHosts = new Set();
  const tag = `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  const logoPaths = [];

  const startServer = async () => {
    server = spawn(process.execPath, ['-r', 'dotenv/config', 'server.js'], {
      cwd: REPO,
      env: stagingChildEnv(process.env, {
         PORT: String(PORT), DOTENV_CONFIG_PATH: '.env.staging', RE_DISABLE_CRON: 'true', SIGNUP_LIMIT_PER_IP_PER_HOUR: '1000', ADMIN_SECRET, NODE_ENV: 'development',
        ALLOWED_ORIGINS: WEB, RESEND_API_KEY: '', TERMII_API_KEY: '', OPENAI_API_KEY: '', RE_AUTO_RECEIPTS: 'false',
        // A signing link needs a frontend host to be built against; the page itself is served from the static server.
        APP_URL: WEB,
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

  try {
    begin('Start staging server and the frontend on a second origin (production CSP)');
    for (const url of [BASE + '/health', WEB + '/']) {
      if (await fetch(url).then(() => true, () => false)) throw new Error(`something is already listening on ${url}`);
    }
    await startServer();
    web = await startWebServer();
    const probe = await db.from('re_org_settings').select('brand_display_name, brand_accent_color, show_powered_by').limit(1);
    migrated = !probe.error;
    if (probe.error && probe.error.code !== '42703') throw new Error(`could not probe migration 119: ${probe.error.message}`);
    check(`API healthy on ${BASE} → ${new URL(stagingUrl).host}; frontend on ${WEB}; migration 119 is ${migrated ? 'APPLIED (full pass)' : 'NOT applied (degradation pass only)'}`, true);

    // ── Accounts ────────────────────────────────────────────────────────────
    begin('Disposable accounts: two workspaces; owner, sales director, sales executive, collections, documentation in the first');
    const register = async (key, company) => {
      const email = `${TAG_PREFIX}-${key}-${tag}@example.com`;
      const reg = must(await api('POST', '/auth/register', { body: { email, password: PASSWORD, full_name: `Brand ${key}`, company_name: company, accepted_terms: true } }), `register ${key}`);
      await approveIfPending(api, ADMIN_SECRET, reg);   // migrations/134
      const id = reg.user?.id || JSON.parse(Buffer.from(reg.token.split('.')[1], 'base64url').toString()).sub;
      people[key] = { email, id, token: reg.token };
      return people[key];
    };
    const owner = await register('owner', 'Alpha Estates');
    const owner2 = await register('owner2', 'Bravo Realty');
    for (const key of ['director', 'rep', 'collections', 'documentation']) await register(key, 'Member Co');
    for (const [who, name] of [[owner, 'Alpha Estates'], [owner2, 'Bravo Realty']]) {
      const team = must(await api('POST', '/re/settings/team', { token: who.token, body: { name } }), `create workspace ${name}`);
      if (team.token) who.token = team.token;
    }
    const orgOf = async (who) => {
      const me = must(await api('GET', '/auth/me', { token: who.token }), 'me');
      return (me.workspaces || []).find((w) => w.is_current)?.team_id || me.workspaces?.[0]?.team_id || null;
    };
    orgs.w1 = await orgOf(owner);
    orgs.w2 = await orgOf(owner2);
    if (!orgs.w1 || !orgs.w2 || orgs.w1 === orgs.w2) throw new Error('could not determine the two workspace ids — teardown could not verify them');
    const roleOf = { director: 'sales_director', rep: 'sales_rep', collections: 'collections', documentation: 'documentation' };
    for (const [k, role] of Object.entries(roleOf)) {
      const inv = must(await api('POST', '/re/settings/team/invite', { token: owner.token, body: { email: people[k].email, role } }), `invite ${k}`);
      people[k].token = must(await api('POST', '/auth/login', { body: { email: people[k].email, password: PASSWORD } }), `login ${k}`).token;
      // An invitee gets a seat only by using the link, even with an account already.
      must(await api('POST', '/auth/invite/accept', { token: people[k].token, body: { token: /token=([0-9a-f]{64})/.exec(inv.invite_url)[1] } }), `accept ${k}`);
    }
    const as = (k, org = orgs.w1) => ({ token: people[k].token, workspace: org });
    const status = async (k, method, p, body) => (await api(method, p, { ...as(k), body })).status;
    check('every member is in the first workspace with the intended role',
      (await Promise.all(Object.keys(roleOf).map(async (k) => must(await api('GET', '/auth/me', as(k)), `me ${k}`).workspaces?.find((w) => w.is_current)?.role)))
        .every((r, i) => r === Object.values(roleOf)[i]));

    // ── Two buyers, one per workspace, each with a reservation, a portal link and a document to sign ──
    begin('A buyer and a document to sign in each workspace');
    const buyers = {};
    // w1m is a second buyer of workspace 1 for the 390px pass: consent is given once per buyer, so
    // only a buyer who has not been here yet is shown the privacy screen at that width.
    for (const [key, who, org, phone] of [['w1', owner, orgs.w1, '08031230001'], ['w2', owner2, orgs.w2, '08031230002'], ['w1m', owner, orgs.w1, '08031230003']]) {
      const o = { token: who.token, workspace: org };
      const project = must(await api('POST', '/re/projects', { ...o, body: { name: `${key} Estate` } }), 'project');
      const unit = must(await api('POST', '/re/units', { ...o, body: { project_id: project.id || project.project?.id, unit_number: `${key.toUpperCase()}-1`, list_price: 4000000 } }), 'unit');
      const customer = must(await api('POST', '/re/customers', { ...o, body: { full_name: `Buyer ${key}`, phone, email: `${TAG_PREFIX}-buyer-${key}-${tag}@example.com` } }), 'customer');
      const reservation = must(await api('POST', '/re/reservations', { ...o, body: {
        unit_id: unit.id || unit.unit?.id, customer_id: customer.id || customer.customer?.id,
        plan: { total_amount: 4000000, number_of_installments: 4, frequency: 'monthly', start_date: FUTURE_START },
      } }), 'reservation');
      const reservationId = reservation.id || reservation.reservation?.id;
      const link = must(await api('POST', `/re/customers/${customer.id || customer.customer?.id}/portal-link`, { ...o }), 'portal link');
      const doc = must(await api('POST', '/re/documents', { ...o, body: { reservation_id: reservationId, doc_type: 'deed_of_assignment' } }), 'document row');
      // #18: only a generated (or sent) document can be opened for signing; a fresh row is 'pending'.
      must(await api('POST', `/re/documents/${doc.id}/generate`, { ...o }), 'document generated');
      const jwt = require(path.join(REPO, 'node_modules', 'jsonwebtoken'));
      const signToken = jwt.sign({ did: doc.id, org }, stagingJwt, { algorithm: 'HS256', audience: 're-document-sign', expiresIn: '1d' });
      buyers[key] = { portalToken: link.token, signToken, name: `Buyer ${key}` };
    }
    check('every buyer has a portal link and a signing link', Object.values(buyers).every((b) => b.portalToken && b.signToken));

    const portalMe = async (key) => (await fetch(`${API}/portal/me`, { headers: { Authorization: `Bearer ${buyers[key].portalToken}` } }).then(async (r) => ({ status: r.status, body: await r.json() })));
    const signGet = async (key) => (await fetch(`${API}/sign/${buyers[key].signToken}`).then(async (r) => ({ status: r.status, body: await r.json() })));

    if (!migrated) {
      // ═══════════════════════════ DEGRADATION PASS ═══════════════════════════
      begin('Migration 119 not applied: nothing breaks, and the settings screen says why');
      const m = await portalMe('w1');
      // Optional: keep the two buyer-facing payloads for offline work on the pages (E2E_DUMP=<dir>). Disposable data only.
      if (process.env.E2E_DUMP) {
        fs.writeFileSync(path.join(process.env.E2E_DUMP, 'portal-me.json'), JSON.stringify(m.body));
        fs.writeFileSync(path.join(process.env.E2E_DUMP, 'sign-get.json'), JSON.stringify((await signGet('w1')).body));
      }
      check('the portal account still loads, with a neutral brand (letterhead name, no colour) and the footer on',
        m.status === 200 && m.body.brand && m.body.brand.theme === null && m.body.brand.show_powered_by === true && m.body.brand.name === 'Alpha Estates', m.body.brand);
      const s = await signGet('w1');
      check('the signing page still loads, with the same neutral brand', s.status === 200 && s.body.brand?.theme === null && s.body.brand?.show_powered_by === true, s.body);
      const get = await api('GET', '/re/settings/brand', as('owner'));
      check('GET /settings/brand answers 200 and says migration_pending', get.status === 200 && get.body.migration_pending === true, get.body);
      const put = await api('PUT', '/re/settings/brand', { ...as('owner'), body: { display_name: 'Alpha Homes' } });
      check('PUT /settings/brand answers 503 with a plain reason (not a 500)', put.status === 503 && /database update/.test(put.body?.error || ''), put.body);
      const adm = await api('PATCH', `/admin/workspaces/${orgs.w1}/branding`, { admin: ADMIN_SECRET, body: { show_powered_by: false } });
      check('the admin footer switch answers 503 until 119 is applied', adm.status === 503, adm.body);
      const ws = await api('GET', '/admin/workspaces', { admin: ADMIN_SECRET });
      check('the admin workspace list still loads (show_powered_by defaults to true per row)', ws.status === 200 && ws.body.every((w) => w.show_powered_by === true), ws.status);
      check('collections, documentation and a Sales Executive are refused the brand routes (403)',
        (await Promise.all(['rep', 'collections', 'documentation'].flatMap((k) => [status(k, 'GET', '/re/settings/brand'), status(k, 'PUT', '/re/settings/brand', { display_name: 'Nope Name' })]))).every((c) => c === 403));
    } else {
      // ═══════════════════════════════ FULL PASS ═══════════════════════════════
      begin('Who may change the brand');
      check('owner and sales director may read it', (await status('owner', 'GET', '/re/settings/brand')) === 200 && (await status('director', 'GET', '/re/settings/brand')) === 200);
      check('Sales Executive, Collections and Documentation are refused GET, PUT and the logo upload (403)',
        (await Promise.all(['rep', 'collections', 'documentation'].flatMap((k) => [
          status(k, 'GET', '/re/settings/brand'), status(k, 'PUT', '/re/settings/brand', { display_name: 'Hacked Name' }),
          status(k, 'POST', '/re/settings/brand/logo', { content: 'AAAA', content_type: 'image/png' }),
        ]))).every((c) => c === 403));
      const before = must(await api('GET', '/re/settings/brand', as('owner')), 'brand');
      check('a new workspace: no display name, no colour, footer shown, and not switchable from here',
        before.display_name === null && before.accent_color === null && before.show_powered_by === true && before.can_change_powered_by === false, before);

      begin('Validation, and what a refusal tells you');
      const put = (k, body) => api('PUT', '/re/settings/brand', { ...as(k), body });
      let r = await put('owner', { accent_color: 'teal' });
      check('a colour name is refused (400)', r.status === 400 && r.body.field === 'accent_color');
      r = await put('owner', { accent_color: '#abc' });
      check('three-digit shorthand is refused (400)', r.status === 400);
      r = await put('owner', { accent_color: '#000;}</style><script>alert(1)</script>' });
      check('a CSS/HTML injection in the colour is refused (400)', r.status === 400);
      r = await put('owner', { accent_color: '#ffff00' });
      check('a colour too light to read is refused with the reason and a darker one that passes', r.status === 400 && /not dark enough/.test(r.body.error) && brandLib.themeFor(r.body.suggestion).ok, r.body);
      r = await put('owner', { display_name: '<script>alert(1)</script>' });
      check('a name with markup is refused (400)', r.status === 400 && r.body.field === 'display_name');
      check('a one-character and an 81-character name are refused', (await put('owner', { display_name: 'A' })).status === 400 && (await put('owner', { display_name: 'x'.repeat(81) })).status === 400);
      check('an empty body is refused', (await put('owner', {})).status === 400);
      r = await put('owner', { show_powered_by: false });
      check('the owner cannot switch "Powered by" off — 403, and it stays on', r.status === 403 && (await portalMe('w1')).body.brand.show_powered_by === true, r.body);
      check('nor can a sales director', (await put('director', { show_powered_by: false })).status === 403);
      await api('PUT', '/re/settings', { ...as('owner'), body: { show_powered_by: false, brand_display_name: 'Sneaky' } });
      check('PUT /settings ignores both fields', (await portalMe('w1')).body.brand.show_powered_by === true && (await api('GET', '/re/settings/brand', as('owner'))).body.display_name === null);

      begin('Saving a brand, as the owner and as a sales director');
      r = await put('owner', { display_name: '  Alpha   Homes ', accent_color: '#0B3D91' });
      check('the owner saves a name and colour; both are stored normalised', r.status === 200 && r.body.display_name === 'Alpha Homes' && r.body.accent_color === '#0b3d91', r.body);
      r = await put('director', { display_name: 'Alpha Homes Lagos' });
      check('a sales director may change the name too', r.status === 200 && r.body.display_name === 'Alpha Homes Lagos');
      const lett = must(await api('GET', '/re/settings', as('owner')), 'settings');
      check('the letterhead company name (receipts, letters) is untouched by the display name', lett.company_name === null || lett.company_name !== 'Alpha Homes Lagos');
      must(await put('owner', { display_name: 'Alpha Homes' }), 'restore name');
      must(await api('PUT', '/re/settings', { ...as('owner'), body: { company_name: 'Alpha Estates Ltd' } }), 'letterhead name');
      must(await put('owner', { display_name: 'Alpha Homes', accent_color: '#0b3d91' }), 'restore W1');
      must(await api('PUT', '/re/settings/brand', { token: owner2.token, workspace: orgs.w2, body: { display_name: 'Bravo Living', accent_color: '#7a1f1f' } }), 'W2 brand');

      begin('The logo: the existing upload, now open to the sales director; type, content and size are still enforced');
      const png = makePng(64, [11, 61, 145]);
      // Under 2MB as a file, over 2MB as base64 inside JSON: the route needs its own body limit.
      const nearly = Buffer.concat([png, Buffer.alloc(Math.round(1.9 * 1024 * 1024))]);
      const upNearly = await api('POST', '/re/settings/brand/logo', { ...as('director'), body: { content: nearly.toString('base64'), content_type: 'image/png' } });
      check('a 1.9MB image is accepted, as the screen promises ("up to 2MB")', upNearly.status === 200, [upNearly.status, upNearly.body]);
      const up = await api('POST', '/re/settings/brand/logo', { ...as('director'), body: { content: png.toString('base64'), content_type: 'image/png' } });
      check('a sales director uploads a PNG; it comes back as an https URL', up.status === 200 && /^https:\/\//.test(up.body?.logo_url || ''), up.body);
      if (up.body?.logo_url) logoPaths.push(`logos/${orgs.w1}/`);
      check('a GIF type is refused (400)', (await status('director', 'POST', '/re/settings/brand/logo', { content: png.toString('base64'), content_type: 'image/gif' })) === 400);
      check('an SVG is refused (400)', (await status('director', 'POST', '/re/settings/brand/logo', { content: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>').toString('base64'), content_type: 'image/svg+xml' })) === 400);
      check('text declared as a PNG is refused (400)', (await status('director', 'POST', '/re/settings/brand/logo', { content: Buffer.from('not an image at all').toString('base64'), content_type: 'image/png' })) === 400);
      const big = Buffer.concat([png, Buffer.alloc(2 * 1024 * 1024 + 10)]);
      const tooBig = await api('POST', '/re/settings/brand/logo', { ...as('director'), body: { content: big.toString('base64'), content_type: 'image/png' } });
      check('an image over 2MB is refused (400) and says it is the 2MB limit', tooBig.status === 400 && /larger than 2MB/.test(tooBig.body?.error || ''), [tooBig.status, tooBig.body]);
      const huge = Buffer.concat([png, Buffer.alloc(4 * 1024 * 1024)]);
      const tooHuge = await api('POST', '/re/settings/brand/logo', { ...as('director'), body: { content: huge.toString('base64'), content_type: 'image/png' } });
      check('a body past the request limit is a clean 413 with a plain reason', tooHuge.status === 413 && /too large/.test(tooHuge.body?.error || ''), [tooHuge.status, tooHuge.body]);
      const seen = must(await api('GET', '/re/settings/brand', as('owner')), 'brand');
      check('the brand view now resolves that logo', seen.logo_url === up.body.logo_url);

      begin('The portal and the signing page show the BUYER\'S OWN workspace brand');
      const m1 = await portalMe('w1'); const m2 = await portalMe('w2');
      check('buyer 1: name, logo, colour and footer are Alpha\'s', m1.status === 200 && m1.body.brand.name === 'Alpha Homes' && m1.body.brand.logo_url === up.body.logo_url && m1.body.brand.theme.accent === '#0b3d91' && m1.body.brand.theme.on_accent === '#ffffff' && m1.body.brand.show_powered_by === true, m1.body.brand);
      check('buyer 2: Bravo\'s name and colour, no logo', m2.status === 200 && m2.body.brand.name === 'Bravo Living' && m2.body.brand.logo_url === null && m2.body.brand.theme.accent === '#7a1f1f', m2.body.brand);
      check('neither response contains a word of the other\'s brand', !JSON.stringify(m1.body).includes('Bravo') && !JSON.stringify(m1.body).includes('7a1f1f') && !JSON.stringify(m2.body).includes('Alpha') && !JSON.stringify(m2.body).includes('0b3d91') && !JSON.stringify(m2.body).includes(up.body.logo_url));
      const s1 = await signGet('w1'); const s2 = await signGet('w2');
      check('the signing page: the same two brands, each for its own document', s1.status === 200 && s1.body.brand.name === 'Alpha Homes' && s2.body.brand.name === 'Bravo Living' && !JSON.stringify(s1.body).includes('Bravo') && !JSON.stringify(s2.body).includes('Alpha'), [s1.body.brand, s2.body.brand]);
      const cross = await fetch(`${API}/portal/me`, { headers: { Authorization: `Bearer ${buyers.w1.portalToken}`, 'X-Workspace-Id': orgs.w2 } }).then((x) => x.json());
      check('a workspace header on a portal request changes nothing: still Alpha', cross.brand.name === 'Alpha Homes');

      begin('The "Powered by Archta" line: on by default, off only through the admin API');
      const staffTry = await api('PATCH', `/admin/workspaces/${orgs.w1}/branding`, { token: owner.token, body: { show_powered_by: false } });
      check('the owner\'s own staff token is refused at the admin door (401)', staffTry.status === 401);
      check('no token is refused (401)', (await api('PATCH', `/admin/workspaces/${orgs.w1}/branding`, { body: { show_powered_by: false } })).status === 401);
      check('a non-boolean is a 400, an unknown workspace is a 404', (await api('PATCH', `/admin/workspaces/${orgs.w1}/branding`, { admin: ADMIN_SECRET, body: { show_powered_by: 'false' } })).status === 400
        && (await api('PATCH', `/admin/workspaces/${crypto.randomUUID()}/branding`, { admin: ADMIN_SECRET, body: { show_powered_by: false } })).status === 404);
      const off = await api('PATCH', `/admin/workspaces/${orgs.w1}/branding`, { admin: ADMIN_SECRET, body: { show_powered_by: false } });
      check('the admin switches it off for workspace 1', off.status === 200 && off.body.show_powered_by === false, off.body);
      check('buyer 1 loses the line; buyer 2 keeps it (one workspace only)', (await portalMe('w1')).body.brand.show_powered_by === false && (await portalMe('w2')).body.brand.show_powered_by === true
        && (await signGet('w1')).body.brand.show_powered_by === false && (await signGet('w2')).body.brand.show_powered_by === true);
      check('the workspace\'s own brand view reports it, read-only', (await api('GET', '/re/settings/brand', as('owner'))).body.show_powered_by === false);
      const wsList = await api('GET', '/admin/workspaces', { admin: ADMIN_SECRET });
      check('the admin list shows it per workspace', wsList.status === 200 && wsList.body.find((w) => w.organization_id === orgs.w1)?.show_powered_by === false && wsList.body.find((w) => w.organization_id === orgs.w2)?.show_powered_by === true);
      must(await api('PATCH', `/admin/workspaces/${orgs.w1}/branding`, { admin: ADMIN_SECRET, body: { show_powered_by: true } }), 'switch back on');

      begin('The audit log: field names, never values');
      const audits = await rd(db.from('re_audit_log').select('action, summary, metadata').eq('organization_id', orgs.w1).in('action', ['brand.updated', 'team.logo_updated', 'admin.portal_branding_changed']));
      const brandAudit = audits.filter((a) => a.action === 'brand.updated');
      check('brand changes were audited, each naming only fields', brandAudit.length >= 2 && brandAudit.every((a) => Array.isArray(a.metadata?.fields) && Object.keys(a.metadata).length === 1), brandAudit);
      const blob = JSON.stringify(audits);
      check('no name, colour or logo address appears anywhere in those entries', !/Alpha Homes|Bravo|0b3d91|0B3D91|7a1f1f|https:\/\//.test(blob), blob.slice(0, 400));
      check('the admin change is audited by field name', audits.some((a) => a.action === 'admin.portal_branding_changed' && a.metadata?.fields?.[0] === 'show_powered_by'));
      const adminRows = await rd(db.from('re_admin_actions').select('action, metadata').eq('target_org_id', orgs.w1).eq('action', 'portal_branding_changed'));
      check('the platform record says which way it went', adminRows.some((a) => a.metadata?.show_powered_by === false));

      // Legacy free-text letterhead name with markup: reaches the portal when no display name is set.
      begin('A hostile letterhead name (legacy free text) is carried as data to the page');
      const hostileName = '"><img src=x onerror="window.__pwned=1">';
      const { error: hErr } = await db.from('re_org_settings').update({ company_name: hostileName, brand_display_name: null }).eq('organization_id', orgs.w2);
      if (hErr) throw new Error(`could not plant the hostile name: ${hErr.message}`);
      const hm = await portalMe('w2');
      check('with no display name, the portal receives the letterhead name as plain data (the page escapes it)', hm.body.brand.name === hostileName.slice(0, 120), hm.body.brand.name);
    }

    // ═════════════════════════════════ BROWSER ═════════════════════════════════
    begin('Browser, cross-origin, production CSP: 1280px then 390px');
    const { chromium } = require(path.join(REPO, 'node_modules', 'playwright'));
    const chromePath = require(path.join(REPO, 'node_modules', 'puppeteer')).executablePath();
    browser = await chromium.launch({ headless: true, executablePath: chromePath });
    const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1280, height: 860 } });
    const page = await context.newPage();
    const inFlight = new Set();
    page.on('response', async (res) => {
      if (!res.url().startsWith(API) || res.status() < 400) return;
      let b = ''; try { b = await res.text(); } catch { /* gone */ }
      browserProblems.push({ kind: 'http', status: res.status(), method: res.request().method(), url: res.url().replace(API, ''), body: b.slice(0, 160) });
    });
    page.on('request', (rq) => {
      const u = rq.url();
      if (u.startsWith(API)) inFlight.add(rq);
      if (!u.startsWith(WEB) && !u.startsWith(BASE) && !u.startsWith('data:')) externalHosts.add(new URL(u).host);
      if (projectRefs.productionEscapePattern().test(u)) browserProblems.push({ kind: 'escaped', url: u });
    });
    page.on('requestfinished', (rq) => inFlight.delete(rq));
    page.on('requestfailed', (rq) => {
      inFlight.delete(rq);
      if (/fonts\.(googleapis|gstatic)\.com/.test(rq.url())) return; // no internet fonts in this sandbox is not a product fault
      browserProblems.push({ kind: 'failed', method: rq.method(), url: rq.url().replace(API, ''), error: rq.failure()?.errorText });
    });
    page.on('pageerror', (e) => browserProblems.push({ kind: 'pageerror', message: e.message }));
    page.on('console', (m) => { if (m.type() === 'error' && !/fonts\.(googleapis|gstatic)|Failed to load resource/.test(m.text() + (m.location()?.url || ''))) browserProblems.push({ kind: 'console', message: m.text().slice(0, 220) }); });
    const dialogs = [];
    page.on('dialog', (d) => { dialogs.push(d.message()); d.dismiss().catch(() => {}); });

    const settle = async () => {
      let quiet = 0;
      for (let i = 0; i < 300 && quiet < 5; i++) { await sleep(100); quiet = inFlight.size ? 0 : quiet + 1; }
    };
    const shot = (name) => page.screenshot({ path: path.join(OUT, `brand-${name}.png`), fullPage: false });
    const signIn = async (email) => {
      await page.goto(WEB + '/');
      await page.evaluate(() => { localStorage.clear(); sessionStorage.clear(); });
      // A real load, not a hash change: from "#/settings" a goto to "/" stays in the same
      // document, and the app, finding its session gone, redraws the sign-in gate — sometimes
      // just after the fields below were filled, which then submitted empty.
      await page.goto('about:blank');
      await page.goto(WEB + '/');
      await page.waitForSelector('#login-email', { state: 'visible', timeout: 30000 });
      await settle();
      await page.fill('#login-email', email);
      await page.fill('#login-password', PASSWORD);
      await page.waitForFunction(() => document.getElementById('login-email')?.value && document.getElementById('login-password')?.value, null, { timeout: 5000 });
      await page.click('#login-submit');
      await page.waitForFunction(() => document.getElementById('gate')?.hidden === true, null, { timeout: 30000 });
    };
    const overflow = () => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    const rgb = (hex) => { const p = brandLib.parseHex(hex); return `rgb(${p.join(', ')})`; };

    // What the buyer's page actually shows, read from the browser.
    const readBuyerPage = () => page.evaluate(() => {
      const root = getComputedStyle(document.documentElement);
      const btn = document.querySelector('.btn.primary');
      const logo = document.querySelector('.portal-logo');
      const powered = document.getElementById('portal-powered');
      const mark = document.querySelector('.portal-header .portal-mark');
      const hdr = document.querySelector('.portal-header').getBoundingClientRect();
      return {
        name: document.getElementById('developer-name').textContent,
        title: document.title,
        accent: root.getPropertyValue('--accent').trim(),
        onAccent: root.getPropertyValue('--on-accent').trim(),
        btnBg: btn ? getComputedStyle(btn).backgroundColor : null,
        btnColor: btn ? getComputedStyle(btn).color : null,
        logo: logo ? { loaded: logo.complete && logo.naturalWidth > 0, alt: logo.alt, w: Math.round(logo.getBoundingClientRect().width), h: Math.round(logo.getBoundingClientRect().height) } : null,
        mark: mark && !mark.hidden ? mark.textContent : null,
        powered: powered && !powered.hidden ? powered.textContent : null,
        poweredVisible: powered ? powered.offsetParent !== null : false,
        headerRight: Math.round(hdr.right), viewport: window.innerWidth,
        bodyText: document.body.innerText,
        bodyHtml: document.body.innerHTML,
        injectedImg: Boolean(document.querySelector('img[src="x"]')),
        pwned: window.__pwned === 1,
        themeColorMeta: (document.querySelector('meta[name="theme-color"]') || {}).content,
      };
    });

    // about:blank first: going from one portal.html#token to another is a same-page navigation, so
    // without it the previous buyer's page is what gets read.
    const openPortal = async (key) => {
      await page.evaluate(() => { try { sessionStorage.clear(); } catch (e) { /* none yet */ } });
      await page.goto('about:blank');
      await page.goto(`${WEB}/portal.html#token=${buyers[key].portalToken}`);
      await page.waitForSelector('#privacy-continue, .portal-greeting', { timeout: 30000 });
      await settle();
    };
    const openSign = async (key) => {
      await page.goto('about:blank');
      await page.goto(`${WEB}/sign.html#token=${buyers[key].signToken}`);
      await page.waitForSelector('#sign-view .portal-greeting, #sign-view .portal-empty-title', { timeout: 30000 });
      await settle();
    };
    const acknowledge = async () => {
      if (await page.locator('#privacy-continue').count()) {
        await page.check('#privacy-ack');
        await page.click('#privacy-continue');
        await page.waitForSelector('.portal-greeting', { timeout: 30000 });
        await settle();
      }
    };

    if (migrated) {
      // Re-restore W2's own brand name for the visual comparison, keep the hostile name test separate (below).
      // ── Owner: the Portal brand tab at 1280px ──
      await signIn(owner.email);
      await page.evaluate(() => { location.hash = '#/settings?tab=brand'; });
      await page.waitForSelector('#form-brand', { timeout: 30000 });
      await settle();
      check('owner 1280: the Portal brand tab is there and shows the saved brand', (await page.inputValue('#b-name')) === 'Alpha Homes' && (await page.inputValue('#b-color')) === '#0b3d91');
      check('owner 1280: the preview already wears the saved colour and logo', await page.evaluate(() => getComputedStyle(document.getElementById('brand-preview')).getPropertyValue('--accent').trim() === '#0b3d91' && !document.getElementById('bp-logo').hidden));
      await page.fill('#b-color', '#ffff00');
      check('owner 1280: typing a too-light colour shows the refusal and a suggestion, live', /not dark enough/.test(await page.locator('#b-color-error').innerText()) && /Try #[0-9a-f]{6}/.test(await page.locator('#b-color-error').innerText()));
      await page.fill('#b-color', 'teal');
      check('owner 1280: a colour name is refused live', !(await page.locator('#b-color-error').isHidden()));
      await page.fill('#b-color', '#5b2a86');
      check('owner 1280: a valid colour clears the error and the preview recolours', (await page.locator('#b-color-error').isHidden())
        && await page.evaluate(() => getComputedStyle(document.getElementById('brand-preview')).getPropertyValue('--accent').trim() === '#5b2a86'));
      // .btn has a 0.15s background transition: read it once the colour has arrived, not mid-fade.
      const btnStyle = () => page.evaluate(() => { const s = getComputedStyle(document.getElementById('bp-btn')); return [s.backgroundColor, s.color]; });
      const midFade = await btnStyle();
      await sleep(600);
      const settled = await btnStyle();
      console.log(`      preview button just after typing: ${midFade.join(' / ')}; 600ms later: ${settled.join(' / ')}`);
      check('owner 1280: the preview\'s button reads white on that colour', settled[0] === 'rgb(91, 42, 134)' && settled[1] === 'rgb(255, 255, 255)', settled);
      // What the preview calls "Pay now" must look like the button the buyer is actually given.
      check('owner 1280: the preview\'s "Pay now" is the portal\'s own tinted button, not the solid one',
        await page.evaluate(() => { const b = document.getElementById('bp-pay'); return b.className === 'btn brass' && getComputedStyle(b).color === 'rgb(91, 42, 134)' && getComputedStyle(b).backgroundColor !== 'rgb(91, 42, 134)'; }));
      check('owner 1280: the colour picker sits on the same row as its hex box',
        await page.evaluate(() => { const a = document.getElementById('b-picker').getBoundingClientRect(); const b = document.getElementById('b-color').getBoundingClientRect(); return Math.abs(a.top - b.top) < 3 && b.left > a.right; }));
      await page.fill('#b-name', '<script>alert(1)</script>');
      check('owner 1280: a name with markup is refused live', !(await page.locator('#b-name-error').isHidden()));
      await page.fill('#b-name', 'Alpha <b>Bold</b> & "Sons"');
      await page.fill('#b-name', 'Alpha & "Sons" Ltd');
      check('owner 1280: the preview shows the typed name as text', (await page.locator('#bp-name').innerText()) === 'Alpha & "Sons" Ltd');
      check('owner 1280: the "Powered by" card is read-only text, with no switch', (await page.locator('#form-brand ~ div, .card').filter({ hasText: 'Powered by' }).locator('input[type="checkbox"]').count()) === 0
        && /contact Archta support/.test(await page.locator('body').innerText()));
      await shot('owner-1280-brand-tab');
      await page.click('#form-brand button[type="submit"]');
      await page.waitForFunction(() => /Portal brand saved/.test(document.body.innerText), null, { timeout: 30000 });
      await settle();
      check('owner 1280: saving works and survives a reload', (await page.inputValue('#b-name')) === 'Alpha & "Sons" Ltd' && (await page.inputValue('#b-color')) === '#5b2a86');
      // Choose a file on the screen, then wait for the preview to be showing THAT file, loaded.
      const uploadOnScreen = async (colour) => {
        const before = await page.evaluate(() => document.getElementById('bp-logo').getAttribute('src'));
        await page.setInputFiles('#logo-file', { name: 'logo.png', mimeType: 'image/png', buffer: makePng(96, colour) });
        const ok = await page.waitForFunction((old) => {
          const i = document.getElementById('bp-logo');
          return i && !i.hidden && i.getAttribute('src') !== old && i.complete && i.naturalWidth === 96;
        }, before, { timeout: 30000 }).then(() => true, () => false);
        await settle();
        logoPaths.push(`logos/${orgs.w1}/`);
        const state = await page.evaluate(() => { const i = document.getElementById('bp-logo'); return { hidden: i.hidden, complete: i.complete, width: i.naturalWidth, src: (i.getAttribute('src') || '').slice(-40), toasts: [...document.querySelectorAll('.toast')].map((t) => t.textContent) }; });
        return { ok, state };
      };
      const ownerUp = await uploadOnScreen([91, 42, 134]);
      check('owner 1280: uploading a logo works and the preview shows it', ownerUp.ok, ownerUp.state);
      await shot('owner-1280-logo-uploaded');
      check('owner 1280: the page itself has no horizontal scroll', (await overflow()) <= 1);
      // put the known brand back for the buyer checks
      must(await api('PUT', '/re/settings/brand', { ...as('owner'), body: { display_name: 'Alpha Homes', accent_color: '#0b3d91' } }), 'reset W1 brand');

      // ── Owner and sales director at both widths ──
      const openBrandTab = async (who, width, height) => {
        await page.setViewportSize({ width, height });
        await signIn(people[who].email);
        await page.evaluate(() => { location.hash = '#/settings?tab=brand'; });
        await page.waitForSelector('#form-brand', { timeout: 30000 });
        await settle();
      };
      for (const [who, label, width, height] of [['owner', 'owner', 390, 844], ['director', 'director', 1280, 860], ['director', 'director', 390, 844]]) {
        await openBrandTab(who, width, height);
        check(`${label} ${width}: sees the Portal brand tab and the preview`, (await page.locator('#brand-preview').count()) === 1 && (await page.locator('a.pill:has-text("Portal brand")').count()) === 1);
        const up = await uploadOnScreen([11, 61, 145]);
        check(`${label} ${width}: uploading a logo on the screen shows it in the preview`, up.ok, up.state);
        check(`${label} ${width}: no horizontal scroll, and the form and preview fit the screen`, (await overflow()) <= 1
          && await page.evaluate(() => [...document.querySelectorAll('#form-brand, #brand-preview')].every((e) => { const r = e.getBoundingClientRect(); return r.left >= 0 && r.right <= window.innerWidth + 1; })));
        await page.locator('#brand-preview').scrollIntoViewIfNeeded();
        await shot(`${label}-${width}-brand-tab`);
      }

      // ── The roles with no Settings: a plain answer, and no request that can only be refused ──
      for (const who of ['rep', 'collections', 'documentation']) {
        for (const [width, height] of [[1280, 860], [390, 844]]) {
          await page.setViewportSize({ width, height });
          const seen = browserProblems.length;
          await signIn(people[who].email);
          await settle();
          await page.evaluate(() => { location.hash = '#/settings?tab=brand'; });
          await page.waitForSelector('#view .empty, #view .notice', { timeout: 30000 });
          await settle();
          await sleep(400);
          const view = await page.locator('#view').innerText();
          check(`${who} ${width}: no Portal brand tab; Settings says plainly it is not available`,
            (await page.locator('a.pill:has-text("Portal brand")').count()) === 0 && (await page.locator('#form-brand').count()) === 0 && /Not available/.test(view), view.slice(0, 200));
          const added = browserProblems.slice(seen).filter((p) => !(p.kind === 'failed' && p.error === 'net::ERR_ABORTED'));
          check(`${who} ${width}: signing in and opening Settings raises no console error and no refused request`, added.length === 0, added);
          check(`${who} ${width}: no horizontal scroll`, (await overflow()) <= 1);
          await shot(`${who}-${width}-settings`);
        }
      }
    } else {
      await signIn(owner.email);
      await page.evaluate(() => { location.hash = '#/settings?tab=brand'; });
      await page.waitForSelector('#form-brand', { timeout: 30000 });
      await settle();
      check('owner 1280 (119 pending): the brand tab opens with the default name placeholder and a working preview', (await page.locator('#brand-preview').count()) === 1);
      await shot('owner-1280-brand-tab-pending');
      await page.fill('#b-name', 'Alpha Homes');
      await page.click('#form-brand button[type="submit"]');
      await page.waitForFunction(() => /database update/.test(document.body.innerText), null, { timeout: 30000 });
      check('owner 1280 (119 pending): saving shows the plain "needs a database update" message', true);
    }

    // ── The buyer, 1280px then 390px ──
    for (const [width, height, label] of [[1280, 860, '1280'], [390, 844, '390']]) {
      await page.setViewportSize({ width, height });
      begin(`Buyer, ${label}px`);
      const key = width === 390 ? 'w1m' : 'w1';   // each width sees the privacy screen
      await openPortal(key);
      const gate = await readBuyerPage();
      if (migrated) {
        check(`buyer ${label}: the privacy screen is already branded — name, logo, accent, no other company\'s header first`,
          gate.name === 'Alpha Homes' && gate.logo?.loaded && gate.accent === '#0b3d91' && gate.title === 'Alpha Homes' && gate.themeColorMeta === '#0b3d91', gate);
        check(`buyer ${label}: the primary button is the accent with white text, readable (≥ 4.5:1)`,
          gate.btnBg === rgb('#0b3d91') && gate.btnColor === 'rgb(255, 255, 255)' && brandLib.contrast(brandLib.parseHex('#0b3d91'), [255, 255, 255]) >= 4.5, [gate.btnBg, gate.btnColor]);
        check(`buyer ${label}: the logo sits inside the header (${gate.logo?.w}×${gate.logo?.h}px) and the header fits`, gate.logo.h <= 36 && gate.logo.w <= 120 && gate.headerRight <= gate.viewport);
        check(`buyer ${label}: the privacy wording names the developer and not Archta`, /Alpha Homes keeps your account on this portal/.test(gate.bodyText) && !/archta/i.test(gate.bodyText.replace(/Powered by Archta/g, '')), gate.bodyText.slice(0, 300));
      } else {
        check(`buyer ${label} (119 pending): the privacy screen shows the neutral header and the letterhead name`, gate.name === 'Alpha Estates' && gate.accent === '#1E4F63' && gate.powered === 'Powered by Archta', gate);
      }
      await shot(`buyer-${label}-privacy`);
      await acknowledge();
      const acct = await readBuyerPage();
      check(`buyer ${label}: after the privacy screen, the account still wears the brand`, acct.name === (migrated ? 'Alpha Homes' : 'Alpha Estates') && (!migrated || acct.accent === '#0b3d91'));
      check(`buyer ${label}: "Powered by Archta" is shown (the default)`, acct.powered === 'Powered by Archta' && acct.poweredVisible);
      check(`buyer ${label}: Archta appears nowhere else on the page`, !/archta/i.test(acct.bodyText.replace(/Powered by Archta/g, '')) && !/archta/i.test(acct.bodyHtml.replace(/Powered by Archta/g, '').replace(/archta\.portal\./g, '')), acct.bodyText.match(/.{0,40}archta.{0,40}/i)?.[0]);
      check(`buyer ${label}: no horizontal scroll`, (await overflow()) <= 1);
      await shot(`buyer-${label}-account`);

      await openSign(key);
      const sg = await readBuyerPage();
      check(`signing page ${label}: the developer's name${migrated ? ', logo and accent' : ''}, and the footer line`, sg.name === (migrated ? 'Alpha Homes' : 'Alpha Estates') && (!migrated || (sg.logo?.loaded && sg.accent === '#0b3d91')) && sg.powered === 'Powered by Archta', sg);
      check(`signing page ${label}: no other Archta wording`, !/archta/i.test(sg.bodyText.replace(/Powered by Archta/g, '')));
      check(`signing page ${label}: no horizontal scroll`, (await overflow()) <= 1);
      await shot(`sign-${label}`);
    }

    if (migrated) {
      begin('Isolation in the browser, the admin switch, and a hostile name');
      await page.setViewportSize({ width: 1280, height: 860 });
      await openPortal('w2');
      const gate2 = await readBuyerPage();
      check('buyer 2 (hostile letterhead name, no display name): the name is drawn as text; no image was injected, no script ran, no dialog opened',
        gate2.name.startsWith('"><img') && !gate2.injectedImg && !gate2.pwned && dialogs.length === 0, { name: gate2.name, injected: gate2.injectedImg, pwned: gate2.pwned, dialogs });
      check('buyer 2: the hostile name is in the page only as escaped text', !/<img src="?x/.test(gate2.bodyHtml.replace(/&lt;img/g, '')) && /&lt;img src=x/.test(gate2.bodyHtml));
      check('buyer 2: the monogram is the first letter of that name, not its quote mark', gate2.mark === 'I', gate2.mark);
      await shot('buyer2-1280-hostile-name');
      // give workspace 2 its proper brand again for the visual comparison
      await db.from('re_org_settings').update({ company_name: 'Bravo Realty', brand_display_name: 'Bravo Living' }).eq('organization_id', orgs.w2);
      await openPortal('w2');
      const b2 = await readBuyerPage();
      check('buyer 2: Bravo\'s name and colour, no logo (monogram), and nothing of Alpha', b2.name === 'Bravo Living' && b2.accent === '#7a1f1f' && b2.logo === null && b2.mark === 'B'
        && !/Alpha/.test(b2.bodyText + b2.bodyHtml) && b2.btnBg === rgb('#7a1f1f'), b2);
      await shot('buyer2-1280-privacy');
      await acknowledge();
      // The admin hides the line for workspace 1 only
      must(await api('PATCH', `/admin/workspaces/${orgs.w1}/branding`, { admin: ADMIN_SECRET, body: { show_powered_by: false } }), 'hide W1');
      await openPortal('w1');
      const noFoot = await readBuyerPage();
      check('after the admin switch: buyer 1\'s page has no "Powered by" line at all', noFoot.powered === null && !noFoot.poweredVisible && !/Powered by/.test(noFoot.bodyText), noFoot.bodyText.slice(-200));
      await shot('buyer-1280-no-powered-by');
      await openPortal('w2');
      check('…and buyer 2\'s page still has it', (await readBuyerPage()).powered === 'Powered by Archta');
      await openSign('w1');
      check('…and the signing page of workspace 1 has none either', (await readBuyerPage()).powered === null);
      must(await api('PATCH', `/admin/workspaces/${orgs.w1}/branding`, { admin: ADMIN_SECRET, body: { show_powered_by: true } }), 'show W1 again');

      // A logo that fails to load falls back to the monogram, never a broken image
      await db.from('re_org_settings').update({ logo_url: 'https://127.0.0.1:1/nope.png' }).eq('organization_id', orgs.w2);
      await openPortal('w2');
      const broken = await readBuyerPage();
      check('a logo address that does not load is replaced by the monogram (no broken image icon)', broken.logo === null && broken.mark === 'B', broken);

      // A second link in the SAME tab (only the fragment changes): no about:blank here, on purpose.
      const sameTab = async (page1, token, expected) => {
        await page.goto(`${WEB}/${page1}#token=${token}`);
        const ok = await page.waitForFunction((n) => document.getElementById('developer-name')?.textContent === n, expected, { timeout: 30000 }).then(() => true, () => false);
        await settle();
        return ok;
      };
      await openPortal('w1');
      check('a second portal link opened in the same tab shows that buyer\'s developer, not the first', await sameTab('portal.html', buyers.w2.portalToken, 'Bravo Living'), (await readBuyerPage()).name);
      await openSign('w1');
      check('the same on the signing page', await sameTab('sign.html', buyers.w2.signToken, 'Bravo Living'), (await readBuyerPage()).name);

      // The admin dashboard shows and drives the switch
      begin('The admin dashboard');
      await page.goto(`${WEB}/admin.html`);
      await page.fill('#login-secret', ADMIN_SECRET);
      await page.click('#login-form button[type="submit"]');
      await page.waitForSelector('#app-shell:not([hidden])', { timeout: 30000 });
      await page.click('#nav [data-section="workspaces"]');
      await page.waitForSelector('[data-ws-row]', { timeout: 30000 });
      await page.click(`tr[data-ws-row="${orgs.w1}"]`);
      await page.waitForSelector(`[data-toggle-powered-by="${orgs.w1}"]`, { timeout: 15000 });
      const label0 = await page.locator(`[data-toggle-powered-by="${orgs.w1}"]`).innerText();
      await page.click(`[data-toggle-powered-by="${orgs.w1}"]`);
      await page.waitForFunction((id) => /Show/.test((document.querySelector(`[data-toggle-powered-by="${id}"]`) || {}).textContent || ''), orgs.w1, { timeout: 15000 });
      const hiddenNow = (await portalMe('w1')).body.brand.show_powered_by === false;
      await page.click(`[data-toggle-powered-by="${orgs.w1}"]`);
      await page.waitForFunction((id) => /Hide/.test((document.querySelector(`[data-toggle-powered-by="${id}"]`) || {}).textContent || ''), orgs.w1, { timeout: 15000 });
      check('admin dashboard: the workspace row offers Hide, which hides it (verified through the portal API), and Show puts it back',
        /Hide/.test(label0) && hiddenNow && (await portalMe('w1')).body.brand.show_powered_by === true, label0);
    }

    // The requests the browser made
    begin('What the browser observed');
    // 403 is not on the expected list: the app should not ask for what a role may not have.
    check('no failed request, no console error (CSP violations included), no page error, nothing aimed at :4000 or production',
      browserProblems.filter((p) => !(p.kind === 'http' && ([401, 404].includes(p.status) || (!migrated && p.status === 503 && /settings\/brand/.test(p.url))))
        && !(p.kind === 'failed' && (p.error === 'net::ERR_ABORTED' || p.url.startsWith('https://127.0.0.1:1/')))).length === 0,   // the broken logo, on purpose
      [...new Set(browserProblems.map((p) => JSON.stringify(p)))].slice(0, 20));
    const denied = browserProblems.filter((p) => p.kind === 'http');
    if (denied.length) console.log(`      (${denied.length} expected 4xx: ${[...new Set(denied.map((p) => `${p.status} ${p.method} ${p.url}`))].slice(0, 8).join(' | ')})`);
    console.log(`      hosts the pages reached beyond the two local origins: ${[...externalHosts].join(', ') || 'none'}`);
    // cdnjs: the admin dashboard's icon font (admin.html; allowed in server.js's and vercel.json's CSP).
    check('the only external hosts were fonts, the icon font, Storage (the logo) and the deliberately broken logo', [...externalHosts].every((h) => /fonts\.(googleapis|gstatic)\.com$/.test(h) || h === 'cdnjs.cloudflare.com' || h === new URL(stagingUrl).host || h === '127.0.0.1:1'), [...externalHosts]);
    // Before 119 the brand save and the admin switch answer 503 BY DESIGN; that is what the degradation pass proves.
    const unexpected5xx = badResponses.filter((r) => migrated || !/→ 503 /.test(r) || !/settings\/brand|branding/.test(r));
    check('no 429 and no unexpected 5xx on any of the script\'s own calls', unexpected5xx.length === 0, unexpected5xx.slice(0, 10));
  } catch (err) {
    fatal = err;
    console.log(`\nERROR: ${err.message}`);
    console.log('at: ' + String(err.stack).split('\n').filter((l) => /brand-portal\.js/.test(l)).slice(0, 3).join(' | '));
    const failedPage = browser && browser.contexts()[0]?.pages()[0];
    if (failedPage) {
      await failedPage.screenshot({ path: path.join(OUT, 'brand-failure.png') }).catch(() => {});
      console.log('toasts: ' + (await failedPage.locator('.toast').allTextContents().catch(() => [])).join(' | '));
      console.log('browser problems: ' + JSON.stringify(browserProblems.slice(-8)));
    }
  } finally {
    if (browser) await browser.close().catch(() => {});
    // ── Teardown: members first, owners last, then the logos, then a check that throws on any error ──
    try {
      const ids = Object.entries(people).filter(([k]) => !/^owner/.test(k)).map(([, v]) => v.id)
        .concat(['owner', 'owner2'].filter((k) => people[k]).map((k) => people[k].id));
      const swept = await db.from('users').select('id, email').like('email', `${TAG_PREFIX}-%@example.com`);
      if (swept.error) throw new Error(`could not look for leftovers: ${swept.error.message}`);
      const leftovers = (swept.data || []).filter((u) => !ids.includes(u.id)).sort((a, b) => Number(/-owner2?-/.test(a.email)) - Number(/-owner2?-/.test(b.email)));
      if (leftovers.length) console.log(`\nteardown: also removing ${leftovers.length} account(s) left by an earlier run of this script`);
      for (const u of leftovers) ids.push(u.id);
      if (!server || server.exitCode !== null) await startServer();
      // Logos live in Storage, which the workspace wipe does not touch: remove them first, by the workspace's own prefix.
      const bucket = (readVar('RE_PUBLIC_ASSETS_BUCKET') || LOGO_BUCKET_FALLBACK);
      let removedLogos = 0;
      for (const orgId of [orgs.w1, orgs.w2].filter(Boolean)) {
        const listed = await db.storage.from(bucket).list(`logos/${orgId}`);
        if (listed.error && !/not found/i.test(listed.error.message)) throw new Error(`could not list logos for teardown: ${listed.error.message}`);
        const files = (listed.data || []).map((f) => `logos/${orgId}/${f.name}`);
        if (files.length) {
          const del = await db.storage.from(bucket).remove(files);
          if (del.error) throw new Error(`could not remove test logos: ${del.error.message}`);
          removedLogos += files.length;
        }
      }
      await quiesce({ base: BASE, adminSecret: ADMIN_SECRET });
      for (const id of ids) {
        const reps = await db.from('re_sales_reps').select('id').eq('user_id', id);
        if (reps.error) throw new Error(`could not read the test reps: ${reps.error.message}`);
        const del = await api('DELETE', `/admin/users/${id}`, { admin: ADMIN_SECRET });
        if (del.status < 200 || del.status >= 300) throw new Error(`DELETE /admin/users/${id} → HTTP ${del.status} ${JSON.stringify(del.body).slice(0, 200)}`);
      }
      if (ids.length) {
        const problems = await assertGone({ db, userIds: ids, orgIds: [orgs.w1, orgs.w2].filter(Boolean), emails: Object.values(people).map((p) => p.email).concat(leftovers.map((u) => u.email)) });
        for (const orgId of [orgs.w1, orgs.w2].filter(Boolean)) {
          const left = await db.storage.from(bucket).list(`logos/${orgId}`);
          if (left.error && !/not found/i.test(left.error.message)) throw new Error(`could not re-list logos: ${left.error.message}`);
          if ((left.data || []).length) problems.push(`logos/${orgId}: ${left.data.length} file(s) remain`);
        }
        const login = people.owner ? await api('POST', '/auth/login', { body: { email: people.owner.email, password: PASSWORD } }) : { status: 401 };
        if (login.status === 200) problems.push('sign-in still works after deletion');
        console.log(`\nteardown: ${ids.length} account(s) deleted, ${removedLogos} logo file(s) removed; sign-in after → HTTP ${login.status}; leftover check: ${problems.length ? problems.join('; ') : 'nothing remains in users, teams, Storage or any of 12 workspace tables'}`);
        if (problems.length) throw new Error('teardown left data behind: ' + problems.join('; '));
      }
    } catch (err) { teardownError = err; console.log(`TEARDOWN FAILED: ${err.message}`); }
    if (web) web.close();
    await stopServer();
    const errorLines = serverLog.split('\n').filter((l) => /error|unhandled|exception/i.test(l));
    if (errorLines.length) console.log(`\n-- server log lines mentioning an error (${errorLines.length}) --\n` + errorLines.slice(0, 20).join('\n'));
    const failed = results.filter((r) => !r.ok);
    console.log(`\n${results.length - failed.length} passed, ${failed.length} failed${fatal ? ', run aborted' : ''}${teardownError ? ', TEARDOWN FAILED' : ''}`);
    for (const f of failed) console.log(`  ✘ [${f.section}] ${f.name}`);
    if (migrated === false) console.log('\n!! MIGRATION 119 IS NOT APPLIED ON STAGING: only the degradation pass ran. Apply migrations/119_portal_brand.sql to staging by hand, then run this script again for the full pass.');
    if (fatal || teardownError || failed.length) console.log('\n-- server log (tail) --\n' + serverLog.slice(-2000));
    process.exit(fatal || teardownError || failed.length ? 1 : 0);
  }
})();
