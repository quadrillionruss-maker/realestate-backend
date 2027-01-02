// scripts/site/demo.js — seeds a fictional "demonstration" workspace on STAGING,
// photographs the app for the marketing site, then deletes everything it made.
//
//   node scripts/site/demo.js            seed → capture → teardown (always)
//   node scripts/site/demo.js --no-capture   seed → sweeps → teardown (a seed check)
//
// SAFETY (all enforced below, none optional)
//   • Reads only .env.staging and REFUSES if SUPABASE_URL is the production
//     project or the file is missing. It never reads .env.
//   • Starts its OWN server on :4001 (cron off, receipts off) with a one-off
//     ADMIN_SECRET held in this process only — never written to a file — and
//     refuses to run if :4001 is already taken, because teardown needs that
//     secret.
//   • The browser is pinned to that server; any request to :4000, the Render
//     host or the production Supabase host is aborted and fails the run.
//   • Teardown runs in `finally`, whatever failed: members/owner deleted
//     through /api/admin/users/:id (the last member's deletion wipes the
//     workspace), then leftover checks that THROW on any query error or any
//     remaining row.
//
// WHAT IS FICTIONAL
//   Every name is invented, every phone is 0800 000 xxxx (a toll-free prefix, so
//   it can never belong to a person), every email is @example.com. The two
//   projects are called "Sample Gardens" and "Sample Heights". Payments are
//   recorded through the real API, then back-dated with the service client:
//   the API stamps a payment with "now", and a workspace with nine months of
//   history cannot be made any other way.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');

const REPO = path.resolve(__dirname, '..', '..');
const SITE = path.join(REPO, 'site');
const IMG_DIR = path.join(SITE, 'assets', 'img');
const RAW_DIR = process.env.DEMO_RAW_DIR || path.join(REPO, 'test-results', 'site-raw'); // git-ignored
const { chromium } = require(path.join(REPO, 'node_modules', 'playwright'));
const dotenv = require(path.join(REPO, 'node_modules', 'dotenv'));
const { createClient } = require(path.join(REPO, 'node_modules', '@supabase', 'supabase-js'));

const { approveIfPending, ensureTeam } = require('../../tests/e2e/support/signupApproval');
const projectRefs = require('../../src/config/projectRefs'); // the ONE place the project refs are written (src/config/projectRefs.js)
const { stagingChildEnv } = require('../../src/config/stagingGuard'); // a staging server must not inherit production's keys (item 6)
const PROD_REF = projectRefs.PRODUCTION_REF;
const PORT = 4001;
const BASE = `http://localhost:${PORT}`;
const API = `${BASE}/api`;
const NO_CAPTURE = process.argv.includes('--no-capture');
const CLEANUP = process.argv.includes('--cleanup') ? process.argv.slice(process.argv.indexOf('--cleanup') + 1, process.argv.indexOf('--cleanup') + 3) : null; // --cleanup <userId> <orgId>
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── Guard: staging only ─────────────────────────────────────────────────────
const envPath = path.join(REPO, '.env.staging');
if (!fs.existsSync(envPath)) { console.error('REFUSING: .env.staging not found.'); process.exit(2); }
const stagingEnv = dotenv.parse(fs.readFileSync(envPath));
const stagingUrl = stagingEnv.SUPABASE_URL || '';
if (!stagingUrl || stagingUrl.includes(PROD_REF)) {
  console.error(`REFUSING: .env.staging SUPABASE_URL is not a staging project (${stagingUrl || 'empty'}).`);
  process.exit(2);
}
const sb = createClient(stagingUrl, stagingEnv.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });

// ── helpers ─────────────────────────────────────────────────────────────────
function prng(seed) { // mulberry32 — the seed is fixed so every run draws the same picture
  let a = seed >>> 0;
  return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const rand = prng(20261211);
const pick = (arr) => arr[Math.floor(rand() * arr.length)];
const between = (lo, hi) => lo + Math.floor(rand() * (hi - lo + 1));
function shuffle(arr) { const a = arr.slice(); for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; }

const lagosToday = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Lagos' });
function addDays(iso, n) { const d = new Date(iso + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }
function monthsAgo(iso, m, day) {
  const [y, mo] = iso.split('-').map(Number);
  const d = new Date(Date.UTC(y, mo - 1 - m, day));
  return d.toISOString().slice(0, 10);
}

async function api(method, p, { token, body, admin } = {}) {
  const headers = { Accept: 'application/json' };
  if (body) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = 'Bearer ' + token;
  if (admin) headers.Authorization = 'Bearer ' + admin;
  // 429 (our own limiter) and 502/503/network errors (a blip between this laptop and
  // Supabase — one cost a first run its seed AND its teardown) are retried; everything
  // else is returned as it is.
  let last = null;
  for (let attempt = 0; attempt < 8; attempt++) {
    try {
      const res = await fetch(API + p, { method, headers, body: body ? JSON.stringify(body) : undefined });
      if (res.status === 429) { console.log('  (429 — waiting 45s)'); await sleep(45000); continue; }
      const text = await res.text();
      let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
      last = { status: res.status, body: json ?? text };
      if (res.status === 502 || res.status === 503) { console.log(`  (HTTP ${res.status} on ${method} ${p.split('?')[0]} — retry ${attempt + 1})`); await sleep(4000 * (attempt + 1)); continue; }
      return last;
    } catch (e) { console.log(`  (network error on ${method} ${p.split('?')[0]}: ${e.message} — retry ${attempt + 1})`); await sleep(4000 * (attempt + 1)); }
  }
  if (last) return last;
  throw new Error(`${method} ${p}: no response after retries`);
}
function ok(r, what) {
  if (r.status >= 400) throw new Error(`${what}: HTTP ${r.status} ${JSON.stringify(r.body).slice(0, 400)}`);
  return r.body;
}

// ── fictional people ────────────────────────────────────────────────────────
const FIRST = ['Adaeze', 'Chinedu', 'Ngozi', 'Emeka', 'Folake', 'Tunde', 'Bola', 'Kemi', 'Yusuf', 'Aisha', 'Ibrahim', 'Hauwa', 'Musa', 'Fatima', 'Obinna', 'Ifeoma', 'Segun', 'Yetunde', 'Damilola', 'Chiamaka', 'Uche', 'Nneka', 'Femi', 'Sade', 'Kunle', 'Amaka', 'Tochukwu', 'Zainab', 'Abdullahi', 'Halima', 'Ebube', 'Ikenna', 'Temitope', 'Olumide', 'Blessing', 'Precious', 'Chidi', 'Rasheed', 'Bukola', 'Mercy', 'Kelechi', 'Latifat', 'Gbenga', 'Nkechi', 'Sulaiman', 'Titilayo', 'Ifeanyi', 'Rukayat', 'Babatunde', 'Oluchi'];
// Surnames of anyone connected to Archta are deliberately absent, so no demo buyer can be mistaken for a real person.
const LAST = ['Adeyemi', 'Okafor', 'Balogun', 'Ibrahim', 'Okonkwo', 'Abubakar', 'Lawal', 'Nwosu', 'Adebayo', 'Mohammed', 'Onyeka', 'Ogunleye', 'Danjuma', 'Chukwu', 'Bello', 'Oladipo', 'Umeh', 'Yakubu', 'Afolabi', 'Obi', 'Sanni', 'Ajayi', 'Nnamdi', 'Ogbu', 'Salami', 'Okeke', 'Eboh', 'Adegoke', 'Suleiman', 'Nwachukwu', 'Olawale', 'Garba', 'Anyanwu', 'Akinola', 'Musa', 'Idowu', 'Williams', 'Tijani'];

function makeBuyers(n) {
  const used = new Set(); const out = [];
  while (out.length < n) {
    const name = `${pick(FIRST)} ${pick(LAST)}`;
    if (used.has(name)) continue;
    used.add(name);
    const i = out.length + 1;
    out.push({
      full_name: name,
      phone: '0800000' + String(i).padStart(4, '0'),
      email: `${name.toLowerCase().replace(/[^a-z]+/g, '.')}@example.com`,
    });
  }
  return out;
}

// ── the picture of the book ─────────────────────────────────────────────────
// 36 reservations out of 40 units; each is given one behaviour so the overdue,
// at-risk and forecast screens all have something true to show.
const PROFILES = shuffle([
  ...Array(18).fill('current'), ...Array(6).fill('late'), ...Array(5).fill('behind1'),
  ...Array(4).fill('behind23'), ...Array(2).fill('behind4'), 'partial',
]);

function plannedPayments(profile, due /* due rows strictly before today, ordered */, today) {
  // returns [{ row, amount (null = full), paidAt }]
  const out = [];
  const stamp = (iso, lateDays) => {
    const day = addDays(iso, lateDays);
    const when = day > today ? today : day;
    const h = String(between(8, 16)).padStart(2, '0'); const m = String(between(0, 59)).padStart(2, '0');
    return `${when}T${h}:${m}:00+01:00`;
  };
  const payAll = (rows, lateFn) => rows.forEach((row) => out.push({ row, amount: null, paidAt: stamp(row.due_date, lateFn()) }));
  if (profile === 'current') payAll(due, () => -between(0, 2));
  else if (profile === 'late') payAll(due, () => (rand() < 0.4 ? between(3, 12) : -between(0, 1)));
  else if (profile === 'behind1') payAll(due.slice(0, -1), () => -between(0, 2));
  else if (profile === 'behind23') payAll(due.slice(0, Math.max(0, due.length - between(2, 3))), () => -between(0, 3));
  else if (profile === 'behind4') payAll(due.slice(0, Math.max(0, Math.min(due.length - 4, Math.ceil(due.length / 2)))), () => between(0, 6));
  else if (profile === 'partial') {
    payAll(due.slice(0, -1), () => -between(0, 2));
    if (due.length) out.push({ row: due[due.length - 1], amount: 0.45, paidAt: stamp(due[due.length - 1].due_date, between(2, 5)) });
  }
  return out;
}

// ── teardown checks: throw on query errors, throw on leftovers ──────────────
async function countRows(table, col, val) {
  const { count, error } = await sb.from(table).select('*', { count: 'exact', head: true }).eq(col, val);
  if (error) throw new Error(`leftover check on ${table} failed to query: ${error.message}`);
  return count || 0;
}
async function assertGone({ orgId, userId }) {
  const problems = [];
  for (const t of ['re_projects', 're_units', 're_customers', 're_reservations', 're_installment_plans', 're_installment_schedule', 're_payments', 're_notifications', 're_audit_log', 're_org_settings']) {
    const n = await countRows(t, 'organization_id', orgId);
    if (n) problems.push(`${t}: ${n} row(s) remain`);
  }
  const u = await countRows('users', 'id', userId); if (u) problems.push(`users: ${u} row remains`);
  if (orgId) { const t = await countRows('teams', 'id', orgId); if (t) problems.push(`teams: ${t} row remains`); }
  if (problems.length) throw new Error('LEFTOVERS AFTER TEARDOWN — ' + problems.join('; '));
}

// ── images ──────────────────────────────────────────────────────────────────
async function toWebp(encoderPage, pngBuffer, width, quality) {
  const b64 = await encoderPage.evaluate(async ({ data, width, quality }) => {
    const img = new Image();
    await new Promise((res, rej) => { img.onload = res; img.onerror = rej; img.src = 'data:image/png;base64,' + data; });
    const w = Math.min(width, img.naturalWidth); const h = Math.round(img.naturalHeight * w / img.naturalWidth);
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    const g = c.getContext('2d'); g.imageSmoothingQuality = 'high'; g.drawImage(img, 0, 0, w, h);
    const blob = await new Promise((r) => c.toBlob(r, 'image/webp', quality));
    const buf = new Uint8Array(await blob.arrayBuffer()); let s = '';
    for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
    return { b64: btoa(s), w, h };
  }, { data: pngBuffer.toString('base64'), width, quality });
  return { buffer: Buffer.from(b64.b64, 'base64'), w: b64.w, h: b64.h };
}

(async () => {
  const ADMIN_SECRET = crypto.randomBytes(32).toString('hex'); // this process only
  let server; let serverLog = ''; let browser;
  let userId = null; let orgId = null; let email = null;
  let failure = null;
  const blocked = []; const consoleErrors = []; const apiFailures = [];

  try {
    // ── server ───────────────────────────────────────────────────────────────
    if (await fetch(BASE + '/health').then(() => true, () => false)) {
      throw new Error(`something is already listening on ${BASE}; stop it first — this tool must own the server (teardown needs its ADMIN_SECRET)`);
    }
    server = spawn(process.execPath, ['-r', 'dotenv/config', 'server.js'], {
      cwd: REPO,
      env: stagingChildEnv(process.env, { PORT: String(PORT), DOTENV_CONFIG_PATH: '.env.staging', RE_DISABLE_CRON: 'true', RE_AUTO_RECEIPTS: 'false', ADMIN_SECRET, NODE_ENV: 'development', ALLOWED_ORIGINS: BASE }),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    server.stdout.on('data', (d) => { serverLog += d; }); server.stderr.on('data', (d) => { serverLog += d; });
    let healthy = false;
    for (let i = 0; i < 40 && !healthy; i++) { await sleep(750); try { healthy = (await fetch(BASE + '/health')).ok; } catch { /* booting */ } }
    if (!healthy) throw new Error('server did not become healthy:\n' + serverLog.slice(-1500));
    console.log(`server up on ${BASE} → staging ${new URL(stagingUrl).host}`);

    if (CLEANUP) { userId = CLEANUP[0]; orgId = CLEANUP[1]; email = 'cleanup'; console.log('cleanup mode for user ' + userId); throw Object.assign(new Error('cleanup'), { cleanupOnly: true }); }

    // ── account + workspace ─────────────────────────────────────────────────
    email = `demo-site-${Date.now()}-${crypto.randomBytes(3).toString('hex')}@example.com`;
    const password = 'Demo-' + crypto.randomBytes(6).toString('hex');
    const reg = ok(await api('POST', '/auth/register', { body: { email, password, full_name: 'Demo Owner', company_name: 'Sample Estates', accepted_terms: true } }), 'register');
    let token = reg.token;
    userId = reg.user?.id || JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).sub;
    await approveIfPending(api, ADMIN_SECRET, reg);   // migrations/134; approval also makes the team
    const team = ok(await ensureTeam(api, token, 'Demonstration Workspace'), 'create workspace');
    if (team.token) token = team.token;
    const me = ok(await api('GET', '/auth/me', { token }), 'me');
    orgId = (me.workspaces || []).find((w) => w.current)?.id || me.workspaces?.[0]?.id || team.team?.id || team.id;
    if (!orgId) throw new Error('could not determine the workspace id from /auth/me: ' + JSON.stringify(Object.keys(me)));
    console.log(`account ${email} · workspace ${orgId}`);

    // ── inventory ────────────────────────────────────────────────────────────
    const projA = ok(await api('POST', '/re/projects', { token, body: { name: 'Sample Gardens', location: 'Lekki, Lagos', total_units: 24, status: 'active' } }), 'project A');
    const projB = ok(await api('POST', '/re/projects', { token, body: { name: 'Sample Heights', location: 'Abuja', total_units: 16, status: 'active' } }), 'project B');
    const unitsA = Array.from({ length: 24 }, (_, i) => ({ unit_number: `A-${String(i + 1).padStart(2, '0')}`, unit_type: i % 3 === 0 ? '4-bedroom terrace' : '3-bedroom terrace', size_sqm: 180 + (i % 4) * 12, list_price: 85_000_000 + (i % 8) * 5_000_000 }));
    const unitsB = Array.from({ length: 16 }, (_, i) => ({ unit_number: `B-${String(i + 1).padStart(2, '0')}`, unit_type: i % 2 ? '2-bedroom apartment' : '3-bedroom apartment', size_sqm: 96 + (i % 4) * 10, list_price: 48_000_000 + (i % 6) * 4_000_000 }));
    const createdA = ok(await api('POST', '/re/units/bulk', { token, body: { project_id: projA.id, units: unitsA } }), 'units A');
    const createdB = ok(await api('POST', '/re/units/bulk', { token, body: { project_id: projB.id, units: unitsB } }), 'units B');
    console.log(`inventory: ${createdA.length + createdB.length} units in 2 projects`);

    // ── buyers ───────────────────────────────────────────────────────────────
    const buyers = makeBuyers(60); const customers = [];
    for (const b of buyers) customers.push(ok(await api('POST', '/re/customers', { token, body: { ...b, source: pick(['Referral', 'Site visit', 'Instagram', 'Walk-in']) } }), 'customer'));
    console.log(`buyers: ${customers.length}`);

    // ── reservations (36) ────────────────────────────────────────────────────
    const today = lagosToday();
    const unitPool = shuffle([...createdA, ...createdB]).slice(0, 36);
    const reservations = [];
    for (let i = 0; i < 36; i++) {
      const unit = unitPool[i]; const customer = customers[i];
      const months = 3 + (i % 8); const startDate = monthsAgo(today, months, between(2, 27));
      const n = pick([12, 18, 24]);
      const r = ok(await api('POST', '/re/reservations', { token, body: { unit_id: unit.id, customer_id: customer.id, plan: { total_amount: Number(unit.list_price), number_of_installments: n, frequency: 'monthly', start_date: startDate } } }), `reservation ${i}`);
      reservations.push({ id: r.id || r.reservation?.id, customer, unit, profile: PROFILES[i] });
    }
    console.log(`reservations: ${reservations.length}`);

    // ── payments ─────────────────────────────────────────────────────────────
    // The record route is ~12 s a payment from a laptop (it recomputes credit and
    // default-risk scores and writes audit and outcome rows each time), which makes
    // ~190 payments a 40-minute run. So: ONE payment goes through the real API as a
    // proof the route still works against this seed, and the rest are inserted with
    // the service client in exactly the shape re_record_manual_payment writes
    // (migrations/094) — the same columns, an `overpayment` of 0 — with the
    // schedule row flipped to `paid` the way applyPaymentsToSchedule does. Scores are
    // then recomputed for every buyer below, so nothing downstream is left stale.
    const planned = [];
    for (const r of reservations) {
      const rows = ok(await api('GET', `/re/payments/schedule?limit=1000&reservation_id=${r.id}`, { token }), 'schedule')
        .sort((a, b) => a.installment_number - b.installment_number);
      const due = rows.filter((x) => x.due_date < today);
      for (const p of plannedPayments(r.profile, due, today)) {
        planned.push({ r, row: p.row, amount: p.amount == null ? Number(p.row.amount_due) : Math.round(Number(p.row.amount_due) * p.amount), full: p.amount == null, paidAt: p.paidAt });
      }
    }
    const proof = planned.shift();
    const rec = ok(await api('POST', `/re/payments/${proof.row.id}/record`, { token, body: { amount: proof.amount, method: 'bank_transfer', reference: 'DEMO-API-' + crypto.randomBytes(3).toString('hex').toUpperCase(), payer_name: proof.r.customer.full_name } }), 'record payment (API proof)');
    let e = (await sb.from('re_payments').update({ paid_at: proof.paidAt, created_at: proof.paidAt, received_on: proof.paidAt.slice(0, 10) }).eq('id', rec.id)).error;
    if (e) throw new Error('back-dating the API-recorded payment failed: ' + e.message);
    if (proof.full) { e = (await sb.from('re_installment_schedule').update({ paid_at: proof.paidAt }).eq('id', proof.row.id)).error; if (e) throw new Error(e.message); }

    const payRows = planned.map((p) => ({
      organization_id: orgId, schedule_id: p.row.id, amount: p.amount,
      method: pick(['bank_transfer', 'bank_transfer', 'bank_transfer', 'pos', 'cash']),
      paystack_reference: 'DEMO-' + crypto.randomBytes(4).toString('hex').toUpperCase(),
      overpayment: 0, payer_name: p.r.customer.full_name, paid_at: p.paidAt, created_at: p.paidAt,
    }));
    for (let i = 0; i < payRows.length; i += 100) {
      const { error } = await sb.from('re_payments').insert(payRows.slice(i, i + 100));
      if (error) throw new Error('bulk payment insert failed: ' + error.message);
    }
    const fullOnes = planned.filter((p) => p.full);
    for (let i = 0; i < fullOnes.length; i += 10) {
      await Promise.all(fullOnes.slice(i, i + 10).map(async (p) => {
        const { error } = await sb.from('re_installment_schedule').update({ status: 'paid', paid_at: p.paidAt }).eq('id', p.row.id);
        if (error) throw new Error('marking an installment paid failed: ' + error.message);
      }));
    }
    console.log(`payments: 1 through the API, ${payRows.length} inserted directly (${fullOnes.length} installments marked paid)`);

    // ── what the 07:00 job would have done, for this workspace only ──────────
    const sweep = spawnSync(process.execPath, ['-r', 'dotenv/config', '-e', `
      (async () => {
        const o = require('./src/services/overdueService'); const e = require('./src/services/escalationService');
        const c = require('./src/services/creditScoreService'); const d = require('./src/services/defaultRiskService');
        const { supabaseAdmin } = require('./src/middleware/orgContext');
        const org = process.env.DEMO_ORG;
        console.log('overdue flipped', await o.markOverdue(org));
        console.log('escalations', JSON.stringify(await e.sweepEscalations(org)));
        const { data: custs } = await supabaseAdmin.from('re_customers').select('id').eq('organization_id', org);
        for (const x of custs || []) await c.recompute(org, x.id);
        const { data: res } = await supabaseAdmin.from('re_reservations').select('id').eq('organization_id', org);
        for (const x of res || []) await d.recompute(org, x.id);
        console.log('recomputed scores for', (custs || []).length, 'buyers and', (res || []).length, 'reservations');
        process.exit(0);
      })().catch((err) => { console.error(err.message); process.exit(1); });`],
      { cwd: REPO, env: stagingChildEnv(process.env, { DOTENV_CONFIG_PATH: '.env.staging', DEMO_ORG: orgId, RE_DISABLE_CRON: 'true' }), encoding: 'utf8' });
    console.log((sweep.stdout || '').trim()); if (sweep.status !== 0) throw new Error('sweeps failed: ' + (sweep.stderr || '').slice(-500));
    const brief = await api('POST', '/re/brief/generate', { token, body: {} });
    console.log(`brief: HTTP ${brief.status}`);

    // seed sanity numbers the report quotes
    const { count: nPay } = await sb.from('re_payments').select('*', { count: 'exact', head: true }).eq('organization_id', orgId);
    const { count: nOver } = await sb.from('re_installment_schedule').select('*', { count: 'exact', head: true }).eq('organization_id', orgId).eq('status', 'overdue');
    console.log(`seed: ${buyers.length} buyers, 40 units, ${reservations.length} reservations, ${nPay} payments, ${nOver} overdue installments`);

    if (!NO_CAPTURE) {
      fs.mkdirSync(RAW_DIR, { recursive: true }); fs.mkdirSync(IMG_DIR, { recursive: true });
      const chromePath = require(path.join(REPO, 'node_modules', 'puppeteer')).executablePath();
      browser = await chromium.launch({ headless: true, executablePath: chromePath });
      const mkContext = async (viewport, dsf) => {
        const ctx = await browser.newContext({ serviceWorkers: 'block', viewport, deviceScaleFactor: dsf, locale: 'en-NG', timezoneId: 'Africa/Lagos' });
        await ctx.addInitScript(() => { window.__SAME_ORIGIN_API__ = true; });
        await ctx.route(projectRefs.productionEscapePattern(), (route) => { blocked.push(route.request().url()); return route.abort(); });
        const page = await ctx.newPage();
        page.on('pageerror', (e) => consoleErrors.push(e.message));
        page.on('response', (res) => { if (res.url().includes('/api/') && res.status() >= 400) apiFailures.push(`${res.status()} ${res.url().replace(BASE, '')}`); });
        await page.goto(BASE + '/');
        await page.fill('#login-email', email); await page.fill('#login-password', password); await page.click('#login-submit');
        await page.waitForFunction(() => document.getElementById('gate')?.hidden === true, null, { timeout: 20000 });
        // dismiss anything first-run
        await page.keyboard.press('Escape').catch(() => {});
        return { ctx, page };
      };
      // Cosmetic only: hides the account's email under the sidebar name and the first-run "Get set up" checklist.
      const hideIdentity = (page) => page.addStyleTag({ content: '.sidebar-foot .who small, .sidebar-foot .who .who-email, #btn-account .who-sub, .onboarding-card { display: none !important; }' }).catch(() => {});
      // Each API call costs ~1 s from a laptop to staging, so "network idle" is reached while a screen is
      // still drawing its loading placeholders. Wait for the placeholders themselves to go.
      const settle = async (page) => {
        await sleep(700);
        await page.waitForLoadState('networkidle').catch(() => {});
        await page.waitForFunction(() => !document.querySelector('.skeleton'), null, { timeout: 90000 }).catch(() => console.log('  (a loading placeholder was still showing after 90 s)'));
        await sleep(1200);
      };
      const encoder = await (await browser.newContext()).newPage();

      const shots = []; // { name, desc, file, w, h }
      const keep = async (page, name, desc, opts = {}) => {
        const png = await page.screenshot({ type: 'png', ...(opts.clip ? { clip: opts.clip } : {}) });
        fs.writeFileSync(path.join(RAW_DIR, name + '.png'), png);
        const big = await toWebp(encoder, png, 1600, 0.80); const small = await toWebp(encoder, png, 800, 0.78);
        fs.writeFileSync(path.join(IMG_DIR, `${name}-1600.webp`), big.buffer); fs.writeFileSync(path.join(IMG_DIR, `${name}-800.webp`), small.buffer);
        shots.push({ name, desc, bigW: big.w, bigH: big.h, smallW: small.w, smallH: small.h, kb: [Math.round(big.buffer.length / 1024), Math.round(small.buffer.length / 1024)] });
        console.log(`  ${name}: ${big.w}x${big.h} ${Math.round(big.buffer.length / 1024)} KB · ${small.w}x${small.h} ${Math.round(small.buffer.length / 1024)} KB`);
      };
      const go = async (page, route) => { await page.evaluate((r) => { location.hash = r; }, route); await settle(page); };

      // desktop
      const d = await mkContext({ width: 1280, height: 860 }, 1.25);
      await hideIdentity(d.page);
      for (const [name, route, desc] of [
        ['dashboard', '#/dashboard', 'Dashboard'],
        ['at-risk', '#/at-risk', 'At-risk and overdue buyers'],
        ['payments', '#/payments', 'Payments'],
        ['customers', '#/customers', 'Buyers'],
        ['reservations', '#/reservations', 'Reservations'],
        ['projects', '#/projects', 'Projects'],
        ['units', '#/units', 'Units'],
        ['intelligence', '#/intelligence', 'Revenue forecast'],
        ['reports', '#/reports', 'Reports'],
        ['tasks', '#/tasks', 'Tasks'],
      ]) { await go(d.page, route); await keep(d.page, name, desc); }

      // buyer's installment schedule — the payments screen's drawer for a buyer who is behind
      await go(d.page, '#/payments');
      const target = reservations.find((r) => r.profile === 'behind23') || reservations[0];
      const row = d.page.locator('tr', { hasText: target.customer.full_name }).first();
      if (await row.count()) {
        await row.getByRole('button', { name: /View/ }).first().click().catch(() => {});
        await d.page.locator('.drawer .sched').first().waitFor({ timeout: 8000 }).catch(() => {});
        await sleep(900);
        await keep(d.page, 'schedule', 'A buyer\'s installment schedule');
      } else console.log('  (schedule: buyer row not found on #/payments — skipped)');

      // phone
      const m = await mkContext({ width: 390, height: 844 }, 2);
      await hideIdentity(m.page);
      for (const [name, route, desc] of [['m-dashboard', '#/dashboard', 'Dashboard on a phone'], ['m-at-risk', '#/at-risk', 'At-risk on a phone']]) { await go(m.page, route); await keep(m.page, name, desc); }

      // the same buyer's schedule drawer at phone width, so its text is legible there (a desktop capture shrunk to 358px is not)
      await go(m.page, '#/payments');
      const mrow = m.page.locator('tr', { hasText: target.customer.full_name }).first();
      if (await mrow.count()) {
        await mrow.getByRole('button', { name: /View/ }).first().click().catch(() => {});
        await m.page.locator('.drawer .sched').first().waitFor({ timeout: 8000 }).catch(() => {});
        await sleep(900);
        await keep(m.page, 'm-schedule', 'A buyer\'s installment schedule on a phone');
      } else console.log('  (m-schedule: buyer row not found on #/payments — skipped)');

      fs.writeFileSync(path.join(RAW_DIR, 'shots.json'), JSON.stringify(shots, null, 2));
      fs.writeFileSync(path.join(IMG_DIR, 'manifest.json'), JSON.stringify(shots.map(({ name, bigW, bigH, smallW, smallH }) => ({ name, bigW, bigH, smallW, smallH })), null, 2));
      console.log(`captured ${shots.length} images → ${path.relative(REPO, IMG_DIR)} (raw PNGs in ${path.relative(REPO, RAW_DIR)})`);
      console.log(`browser: ${blocked.length} blocked production requests, ${consoleErrors.length} page errors, ${apiFailures.length} API responses >= 400`);
      if (blocked.length) throw new Error('requests tried to leave staging: ' + blocked.slice(0, 3).join(', '));
      if (consoleErrors.length) console.log('page errors:', consoleErrors.slice(0, 5));
      if (apiFailures.length) console.log('API >= 400:', [...new Set(apiFailures)].slice(0, 10));
    }
  } catch (err) {
    if (!err.cleanupOnly) { failure = err; console.error('\nFAILED:', err.message); }
  } finally {
    console.log('\n▶ teardown');
    let tornDown = false;
    try {
      if (browser) await browser.close().catch(() => {});
      if (userId) {
        const del = await api('DELETE', `/admin/users/${userId}`, { admin: ADMIN_SECRET });
        console.log(`  DELETE /admin/users/${userId} → HTTP ${del.status}`);
        if (del.status < 200 || del.status >= 300) throw new Error('admin delete failed: ' + JSON.stringify(del.body).slice(0, 300));
        const login = await api('POST', '/auth/login', { body: { email, password: 'x' } }).catch(() => ({ status: 0 }));
        console.log(`  sign-in after delete → HTTP ${login.status}`);
        await assertGone({ orgId, userId });
        console.log('  ✔ no user, team or workspace rows remain');
        tornDown = true;
      } else console.log('  (no account was created)'), (tornDown = true);
    } catch (e) { console.error('  ✘ TEARDOWN PROBLEM —', e.message, '\n  Account to clean by hand:', email, userId, orgId); failure = failure || e; }
    if (server) { const gone = new Promise((r) => server.once('exit', r)); server.kill(); await Promise.race([gone, sleep(3000)]); }
    if (failure) console.log('\n-- server log (tail) --\n' + serverLog.slice(-1500));
    process.exitCode = failure || !tornDown ? 1 : 0;
  }
})();
