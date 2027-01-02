// tests/audit/roles-audit.js — PRE-PILOT AUDIT (area I, and the browser parts of K).
//
//   node tests/audit/roles-audit.js
//
// Every screen each role can reach, for the six staff roles plus the buyer portal (and the
// signing page and the operator dashboard), at 1280px and 390px, in a real browser, against
// STAGING ONLY. Read-only with respect to the app: it changes no code and no limiter.
//
//   - Own server on :4001 via the repo harness (tests/e2e/support/waHarness.js): providers
//     stubbed, cron off, one-off ADMIN_SECRET in that process only, refuses a production URL.
//   - The page is served from :4002 WITH frontend/vercel.json's production headers (CSP and
//     the rest), connect-src pointed at :4001 and the staging Storage origin, gzip like Vercel.
//     So what the production CSP blocks is blocked here too.
//   - Requests are OBSERVED, never intercepted or rewritten.
//   - PACED: the global limiter (600 requests / 15 min per IP) is read off the RateLimit-*
//     response headers and the run waits for the window to reset rather than exceed it.
//   - Disposable accounts; teardown deletes every one (non-owners first), removes the group
//     rows and the Storage files the run created, then verifies. Any query error throws.
//
// Results: test-results/audit/results.json (git-ignored) and screenshots beside it.
'use strict';
const fs = require('fs');
const projectRefs = require('../../src/config/projectRefs'); // the ONE place the project refs are written (src/config/projectRefs.js)
const path = require('path');
const http = require('http');
const zlib = require('zlib');
const crypto = require('crypto');
const { Stack, REPO, API, FRONT, sleep } = require('../e2e/support/waHarness');
const { chromium } = require(path.join(REPO, 'node_modules', 'playwright'));
const { createClient } = require(path.join(REPO, 'node_modules', '@supabase', 'supabase-js'));

const OUT = path.join(REPO, 'test-results', 'audit');
const RESULTS = process.env.AUDIT_RESULTS || path.join(OUT, 'results.json');
const PROD = projectRefs.productionEscapePattern({ vercel: true });
const VIEWPORTS = [
  { name: '1280', width: 1280, height: 900 },
  { name: '390', width: 390, height: 844, mobile: true },
];
const ALL_SCREENS = ['dashboard', 'at-risk', 'tasks', 'approvals', 'logs', 'projects', 'units', 'customers', 'inquiries',
  'velocity', 'reservations', 'payments', 'escrow', 'commissions', 'documents', 'reports', 'campaigns', 'intelligence',
  'plan', 'settings', 'group'];
const ymd = (d) => new Date(Date.now() + d * 86400000).toISOString().slice(0, 10);

// ── stored-XSS probes: an injected element carries data-xp; an executed handler calls __xr ──
const XSS = (k) => `Q<img src=/xp-${k}.png data-xp=${k} onerror=__xr(this)>`;
const XSS_ATTR = (k) => `Q" data-xp="${k}" x="`;
const OWNER_ONLY = 'Owner Only Buyer QZX';
const REP_OWN = 'Rep Own Buyer RPX';

const results = {
  started: new Date().toISOString(), tag: null, seed: {}, screens: [], hidden: [], specials: {}, portal: [], sign: [],
  admin: [], perf: [], pacing: [], errors: [], teardown: null, external: [], production: [],
};
const save = () => { fs.mkdirSync(path.dirname(RESULTS), { recursive: true }); fs.writeFileSync(RESULTS, JSON.stringify(results, null, 1)); };
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

// ── rate-limit pacing (shared by node calls and the browser) ─────────────────
const rl = { remaining: 600, resetAt: 0 };
function noteLimit(get) {
  // Only the GLOBAL limiter (600). A route with its own limiter (import 20, login 20, forecast
  // 120, signing 30…) overwrites these headers with its own numbers, which say nothing about
  // the global window.
  if (Number(get('ratelimit-limit')) !== 600) return;
  const rem = Number(get('ratelimit-remaining'));
  const reset = Number(get('ratelimit-reset'));
  if (Number.isFinite(rem)) rl.remaining = rem;
  if (Number.isFinite(reset)) rl.resetAt = Date.now() + reset * 1000;
}
async function pace(need, why) {
  if (rl.remaining - need >= 15) return;
  const wait = Math.max(0, rl.resetAt - Date.now()) + 2500;
  results.pacing.push({ at: new Date().toISOString(), remaining: rl.remaining, waited_s: Math.round(wait / 1000), before: why });
  log(`pacing: ${rl.remaining} left in this window, waiting ${Math.round(wait / 1000)}s (before ${why})`);
  await sleep(wait);
  rl.remaining = 600;
}

// ── the static host: frontend/ with vercel.json's headers, like production ───
function stagingEnv() {
  const text = fs.readFileSync(path.join(REPO, '.env.staging'), 'utf8');
  const get = (k) => ((text.match(new RegExp(`^${k}=(.*)$`, 'm')) || [])[1] || '').trim().replace(/^["']|["']$/g, '');
  const url = get('SUPABASE_URL');
  if (!url || projectRefs.isProductionUrl(url)) throw new Error('REFUSING: .env.staging is not a staging project');
  return { url, key: get('SUPABASE_SERVICE_ROLE_KEY') };
}
function productionHeaders(storageOrigin) {
  const cfg = JSON.parse(fs.readFileSync(path.join(REPO, 'frontend', 'vercel.json'), 'utf8'));
  const h = {};
  for (const block of cfg.headers || []) for (const { key, value } of block.headers) h[key] = value;
  h['Content-Security-Policy'] = h['Content-Security-Policy']
    .replace(/https:\/\/[a-z0-9.-]+\.onrender\.com/g, 'http://localhost:4001')
    .replace(/https:\/\/[a-z0-9]+\.supabase\.co/g, storageOrigin);
  delete h['Strict-Transport-Security']; // http://localhost
  return { headers: h, rewrites: cfg.rewrites || [] };
}
function startFront(storageOrigin) {
  const root = path.join(REPO, 'frontend');
  const { headers, rewrites } = productionHeaders(storageOrigin);
  const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
    '.png': 'image/png', '.svg': 'image/svg+xml', '.json': 'application/json', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json', '.jpg': 'image/jpeg' };
  const server = http.createServer((req, res) => {
    let pathname = decodeURIComponent(new URL(req.url, FRONT).pathname);
    for (const r of rewrites) if (r.source === pathname) pathname = r.destination;
    const send = (status, type, body) => {
      const h = { ...headers, 'Content-Type': type, 'Cache-Control': 'no-store' };
      if (/text|javascript|json|svg/.test(type) && /gzip/.test(req.headers['accept-encoding'] || '')) {
        body = zlib.gzipSync(body); h['Content-Encoding'] = 'gzip';
      }
      res.writeHead(status, h); res.end(body);
    };
    if (pathname === '/config.js') return send(200, types['.js'], Buffer.from(`window.__API_BASE__ = ${JSON.stringify(API)};`));
    const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    const file = path.normalize(path.join(root, rel));
    if (!file.startsWith(root) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) return send(404, 'text/plain', Buffer.from('not found'));
    send(200, types[path.extname(file)] || 'application/octet-stream', fs.readFileSync(file));
  });
  return new Promise((resolve) => server.listen(4002, () => resolve(server)));
}

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const env = stagingEnv();
  const storageOrigin = new URL(env.url).origin;
  const stack = new Stack();
  results.tag = stack.tag;

  // node-side REST with header capture, used for seeding and teardown (also paces)
  stack.call = async function call(method, p, { token, body, admin, headers = {}, raw } = {}) {
    await pace(2, `${method} ${p.slice(0, 40)}`);
    const h = { Accept: 'application/json', ...headers };
    if (body !== undefined) h['Content-Type'] = 'application/json';
    if (token) h.Authorization = 'Bearer ' + token;
    if (admin) h.Authorization = 'Bearer ' + this.adminSecret;
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 120000);
    try {
      const res = await fetch((p.startsWith('http') ? '' : API) + p, { method, headers: h, signal: ctl.signal,
        body: raw !== undefined ? raw : (body !== undefined ? JSON.stringify(body) : undefined) });
      noteLimit((k) => res.headers.get(k));
      const text = await res.text();
      let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
      return { status: res.status, body: json ?? text };
    } finally { clearTimeout(timer); }
  };
  const must = (r, what) => { if (r.status >= 300) throw new Error(`${what}: HTTP ${r.status} ${JSON.stringify(r.body).slice(0, 300)}`); return r.body; };
  const as = (acct) => ({
    get: (p) => stack.call('GET', '/re' + p, { token: acct.token }),
    post: (p, body, headers) => stack.call('POST', '/re' + p, { token: acct.token, body, headers }),
    put: (p, body) => stack.call('PUT', '/re' + p, { token: acct.token, body }),
  });
  const soft = async (k, fn) => {
    try { const r = await fn(); results.seed[k] = r.status; if (r.status >= 300) results.seed[k + '_err'] = JSON.stringify(r.body).slice(0, 200); return r.status < 300 ? r.body : null; } catch (e) { results.seed[k] = 'threw ' + e.message; return null; }
  };

  let front; let browser;
  let A; let B;
  const S = {};
  try {
    // ── 0. server, page host, accounts, data ────────────────────────────────
    await stack.start();
    front = await startFront(storageOrigin);
    log('server and production-header page host up; tag', stack.tag);
    A = await stack.workspace('A', ['sales_director', 'sales_rep', 'collections', 'documentation', 'branch_manager']);
    B = await stack.workspace('B', ['sales_rep']);
    const o = as(A.owner);
    log('accounts made');

    S.project = must(await o.post('/projects', { name: XSS('pn') + ' Estate' }), 'project').id;
    S.units = [];
    for (let i = 1; i <= 4; i++) S.units.push(must(await o.post('/units', { project_id: S.project, unit_number: i === 1 ? XSS('un') : `A-${i}`, list_price: 2000000 + i * 100000 }), 'unit').id);
    S.buyerXss = must(await o.post('/customers', { full_name: XSS('bn') + ' Ada', phone: '08031230001', email: `${stack.tag}-bx@example.com` }), 'buyer xss').id;
    S.buyerAttr = must(await o.post('/customers', { full_name: XSS_ATTR('ba') + ' Bola', phone: '08031230002' }), 'buyer attr').id;
    S.buyerOwnerOnly = must(await o.post('/customers', { full_name: OWNER_ONLY, phone: '08031230003' }), 'buyer owner-only').id;
    const repRow = must(await o.post('/sales-reps', { user_id: A.owner.id, commission_rate: 2 }), 'owner rep row');
    const repRowRep = must(await o.post('/sales-reps', { user_id: A.sales_rep.id, commission_rate: 2 }), 'rep rep row');
    S.repOwnerRow = repRow.id || repRow.rep?.id; S.repRepRow = repRowRep.id || repRowRep.rep?.id;
    const resv = must(await o.post('/reservations', { unit_id: S.units[0], customer_id: S.buyerXss, sales_rep_id: S.repOwnerRow,
      plan: { total_amount: 2000000, number_of_installments: 4, frequency: 'monthly', start_date: ymd(-45) } }), 'reservation');
    S.reservation = resv.id || resv.reservation?.id;
    const sched = must(await o.get(`/payments/schedule?limit=100&reservation_id=${S.reservation}`), 'schedule');
    const rows = [...sched].sort((a, b) => a.installment_number - b.installment_number);
    S.schedule = rows.map((r) => r.id);
    await soft('payment', () => o.post(`/payments/${S.schedule[0]}/record`, { amount: 500000, method: 'bank_transfer', reference: `AUD-${stack.tag}` }, { 'X-Idempotency-Key': crypto.randomUUID() }));
    // the rep's own buyer and sale
    const r = as(A.sales_rep);
    S.repBuyer = must(await r.post('/customers', { full_name: REP_OWN, phone: '08031230004' }), 'rep buyer').id;
    const repResv = await soft('rep_reservation', () => r.post('/reservations', { unit_id: S.units[1], customer_id: S.repBuyer, sales_rep_id: S.repRepRow,
      plan: { total_amount: 2100000, number_of_installments: 3, frequency: 'monthly', start_date: ymd(-10) } }));
    S.repReservation = repResv && (repResv.id || repResv.reservation?.id);
    // everything else that renders a free-text field
    await soft('task', () => o.post('/tasks', { title: XSS('tt') + ' call buyer', related_reservation_id: S.reservation }));
    await soft('log', () => o.post('/logs', { entry_type: 'update', content: XSS('lg') + ' site note', project_id: S.project }));
    await soft('activity', () => o.post(`/customers/${S.buyerXss}/activities`, { type: 'note', activity_type: 'note', content: XSS('an'), notes: XSS('an') }));
    await soft('promise', () => o.post('/promises', { schedule_id: S.schedule[1], promised_date: ymd(10), promised_amount: 100000, spoke_to: 'buyer', notes: XSS('pm') }));
    await soft('escrow', () => o.post('/escrow', { reservation_id: S.reservation, custodian_name: XSS('ec'), custodian_type: 'lawyer', amount_held: 100000, held_since: ymd(-10), date_received: ymd(-10), received_on: ymd(-10) }));
    await soft('inquiry', () => o.post('/inquiries', { source: 'referral', notice_given: true, project_id: S.project, new_customer: { full_name: XSS('iq') + ' Prospect', phone: '08031230005' } }));
    await soft('campaign', () => o.post('/campaigns', { name: XSS('cp'), type: 'email', subject: 'x', message_body: 'hello', audience: { all: true } }));
    await soft('milestone', () => o.post(`/projects/${S.project}/milestones`, { name: XSS('ms'), title: XSS('ms'), target_date: ymd(30), percent_complete: 10 }));
    await soft('company_name', () => o.put('/settings', { company_name: XSS('cn') + ' Homes' }));
    await soft('user_full_name', () => stack.call('PATCH', '/auth/me', { token: A.documentation.token, body: { full_name: XSS('uf') + ' Doc' } }));
    // a signing link (one PDF render) and a portal link
    const doc = await soft('document', () => o.post('/documents', { reservation_id: S.reservation, doc_type: 'deed_of_assignment' }));
    S.document = doc && (doc.id || doc.document?.id);
    if (S.document) {
      const gen = await soft('document_generate', () => o.post(`/documents/${S.document}/generate`, {}));
      S.signingUrl = gen && gen.signing_url;
    }
    const portal = await soft('portal_link', () => o.post(`/customers/${S.buyerXss}/portal-link`, {}));
    S.portalUrl = portal && portal.url;
    // 520 newer buyers, so the buyers above fall outside the newest-500 list
    const imp = [];
    for (let i = 0; i < 520; i++) imp.push({ full_name: `Imported Buyer ${String(i).padStart(3, '0')}`, phone: `0803${2000000 + i}` });
    await soft('import_520', () => o.post('/customers/import', { rows: imp }));
    results.seed.ids = { project: S.project, reservation: S.reservation, has_signing_url: Boolean(S.signingUrl), has_portal_url: Boolean(S.portalUrl) };
    save();
    log('seeded', JSON.stringify(results.seed).slice(0, 400));

    // ── browser ───────────────────────────────────────────────────────────
    const chromePath = require(path.join(REPO, 'node_modules', 'puppeteer')).executablePath();
    browser = await chromium.launch({ headless: true, executablePath: chromePath });

    async function newPage(vp, { token, sw = false } = {}) {
      const context = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, hasTouch: !!vp.mobile, isMobile: !!vp.mobile,
        deviceScaleFactor: vp.mobile ? 2 : 1, serviceWorkers: sw ? 'allow' : 'block' });
      await context.addInitScript(() => {
        window.__audit = { csp: [], xss: [] };
        window.__xr = function (el) { try { window.__audit.xss.push(el && el.dataset ? el.dataset.xp : String(el)); } catch (e) { /* */ } };
        document.addEventListener('securitypolicyviolation', function (e) {
          window.__audit.csp.push({ d: e.violatedDirective, b: String(e.blockedURI || '').slice(0, 120), s: String(e.sample || '').slice(0, 100), at: location.pathname + location.hash });
        });
      });
      if (token) await context.addInitScript((t) => { if (!sessionStorage.getItem('__audit_signed_out')) localStorage.setItem('archta.token', t); }, token);
      const page = await context.newPage();
      const st = { pending: new Map(), requests: 0, apiRequests: 0, bytes: 0, bad: [], console: [], failed: [] };
      page.__st = st;
      page.on('request', (rq) => {
        st.requests++; st.pending.set(rq, Date.now());
        const url = rq.url();
        if (url.startsWith(API)) st.apiRequests++;
        if (PROD.test(url)) results.production.push(url);
        else if (!/^(data|blob):/.test(url) && !url.startsWith(FRONT) && !url.startsWith('http://localhost:4001')) {
          const host = new URL(url).host; if (!results.external.includes(host)) results.external.push(host);
        }
      });
      page.on('requestfinished', async (rq) => {
        st.pending.delete(rq);
        try { const s = await rq.sizes(); st.bytes += (s.responseBodySize || 0) + (s.responseHeadersSize || 0); } catch { /* gone */ }
      });
      page.on('requestfailed', (rq) => { st.pending.delete(rq); st.failed.push(`${rq.method()} ${rq.url().replace(API, '/api')} — ${rq.failure()?.errorText}`); });
      page.on('response', async (rs) => {
        if (rs.url().startsWith('http://localhost:4001')) { try { const h = await rs.allHeaders(); noteLimit((k) => h[k]); } catch { /* */ } }
        if (rs.status() >= 400) st.bad.push(`${rs.status()} ${rs.request().method()} ${rs.url().replace(API, '/api').slice(0, 160)}`);
      });
      page.on('console', (m) => { if (m.type() === 'error' || /Content Security Policy/i.test(m.text())) st.console.push(m.text().slice(0, 300)); });
      page.on('pageerror', (e) => st.console.push('pageerror: ' + e.message.slice(0, 300)));
      return { context, page };
    }
    async function settle(page, max = 30000) {
      const start = Date.now(); await sleep(300); let quiet = Date.now();
      while (Date.now() - start < max) {
        if (page.__st.pending.size) quiet = Date.now(); else if (Date.now() - quiet > 700) break;
        await sleep(100);
      }
      // a screen still painting its skeleton is not finished (waits at most 15s more)
      const skStart = Date.now(); let sk = 0;
      while (Date.now() - skStart < 15000) {
        sk = await page.evaluate(() => document.querySelectorAll('#view .skeleton, #overlay .skeleton').length).catch(() => 0);
        if (!sk) break; await sleep(250);
      }
      return { ms: Date.now() - start, skeleton_left: sk, hung: [...page.__st.pending.keys()].map((r) => r.url().replace(API, '/api')).slice(0, 5) };
    }
    const mark = (page) => ({ ...page.__st, bad: page.__st.bad.length, console: page.__st.console.length, failed: page.__st.failed.length });
    const since = (page, m) => ({ requests: page.__st.requests - m.requests, api: page.__st.apiRequests - m.apiRequests, bytes: page.__st.bytes - m.bytes,
      bad: page.__st.bad.slice(m.bad), console: page.__st.console.slice(m.console), failed: page.__st.failed.slice(m.failed) });

    // Everything checked on a rendered screen, in one evaluate.
    const inspect = (page, scope) => page.evaluate((scopeSel) => {
      const root = document.querySelector(scopeSel) || document.body;
      const vis = (el) => { const r = el.getBoundingClientRect(); if (!r.width || !r.height) return false; const cs = getComputedStyle(el); return cs.visibility !== 'hidden' && cs.display !== 'none'; };
      const snip = (el) => el.outerHTML.replace(/\s+/g, ' ').slice(0, 110);
      const W = window.innerWidth;
      // horizontal overflow, ignoring anything inside its own horizontal scroller
      const scrollerAncestor = (el) => { for (let p = el.parentElement; p; p = p.parentElement) { const ox = getComputedStyle(p).overflowX; if ((ox === 'auto' || ox === 'scroll' || ox === 'hidden') && p.scrollWidth > p.clientWidth) return true; } return false; };
      const overflow = [];
      if (document.documentElement.scrollWidth > W + 1) overflow.push(`page scrollWidth ${document.documentElement.scrollWidth} > ${W}`);
      for (const el of root.querySelectorAll('*')) {
        if (overflow.length > 6) break;
        const r = el.getBoundingClientRect();
        if (r.width && (r.right > W + 2) && vis(el) && !scrollerAncestor(el) && el.children.length === 0) overflow.push(`${el.tagName.toLowerCase()}.${String(el.className).slice(0, 40)} right=${Math.round(r.right)}`);
      }
      const name = (el) => (el.getAttribute('aria-label') || el.getAttribute('title') || el.textContent || '').trim() || (el.getAttribute('aria-labelledby') ? 'x' : '') || (el.querySelector('img[alt]') ? el.querySelector('img[alt]').alt : '');
      const scope2 = document; // a11y over the whole page (shell + view + overlay)
      const noName = [...scope2.querySelectorAll('button, a[href], [role=button]')].filter(vis).filter((el) => !name(el));
      const noLabel = [...scope2.querySelectorAll('input:not([type=hidden]):not([type=submit]):not([type=button]), select, textarea')].filter(vis).filter((el) => {
        if (el.getAttribute('aria-label') || el.getAttribute('aria-labelledby') || el.title) return false;
        if (el.id && document.querySelector(`label[for="${CSS.escape(el.id)}"]`)) return false;
        return !el.closest('label');
      });
      const noAlt = [...scope2.querySelectorAll('img')].filter(vis).filter((i) => !i.hasAttribute('alt'));
      const small = [...scope2.querySelectorAll('button, a[href], input, select, textarea, [role=button]')].filter(vis).filter((el) => { const r = el.getBoundingClientRect(); return r.width < 24 || r.height < 24; });
      let tinyText = 0; const tinySamples = [];
      for (const el of root.querySelectorAll('*')) {
        if (!el.childNodes.length || ![...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim())) continue;
        if (!vis(el)) continue;
        if (parseFloat(getComputedStyle(el).fontSize) < 12) { tinyText++; if (tinySamples.length < 3) tinySamples.push(`${parseFloat(getComputedStyle(el).fontSize)}px "${el.textContent.trim().slice(0, 30)}"`); }
      }
      const text = (root.innerText || '').replace(/\s+/g, ' ');
      const overlay = document.getElementById('overlay');
      const allText = text + ' ' + (overlay ? overlay.innerText : '');
      const inline = [...document.querySelectorAll('[style]')].filter((el) => /width\s*:\s*\d/.test(el.getAttribute('style')));
      return {
        overflow,
        a11y: { unnamed_controls: noName.length, unnamed_samples: noName.slice(0, 3).map(snip), unlabeled_fields: noLabel.length, unlabeled_samples: noLabel.slice(0, 3).map(snip),
          img_no_alt: noAlt.length, small_targets: small.length, small_samples: small.slice(0, 3).map(snip), tiny_text: tinyText, tiny_samples: tinySamples, lang: document.documentElement.lang || null },
        xss_dom: [...document.querySelectorAll('[data-xp]')].map((e) => e.getAttribute('data-xp')),
        xss_ran: (window.__audit && window.__audit.xss) || [],
        csp: (window.__audit && window.__audit.csp) || [],
        money: /₦\s?\d/.test(allText),
        money_sample: (allText.match(/.{0,40}₦\s?[\d,.]+.{0,20}/) || [''])[0],
        owner_only_marker: allText.includes('Owner Only Buyer QZX'),
        text: text.slice(0, 220),
        inline_width_styles: inline.length,
        inline_width_zero: inline.filter((el) => el.getBoundingClientRect().width < 1).length,
        bottom_nav: [...document.querySelectorAll('#bottom-nav [data-nav]')].filter(vis).map((a) => a.dataset.nav),
        nav: [...document.querySelectorAll('.sidebar [data-nav]')].filter((a) => !a.classList.contains('hidden') && !a.closest('.hidden')).map((a) => a.dataset.nav),
      };
    }, scope);

    async function bootApp(page, hash) {
      await pace(25, 'boot ' + hash);
      const m = mark(page); const t0 = Date.now();
      await page.goto(`${FRONT}/index.html${hash}`);
      await page.waitForFunction(() => document.getElementById('gate')?.hidden === true, null, { timeout: 45000 });
      const s = await settle(page);
      return { ms: Date.now() - t0, settle: s, ...since(page, m) };
    }
    async function visit(page, hash) {
      await pace(25, hash);
      await closeOverlay(page);
      const m = mark(page); const t0 = Date.now();
      await page.evaluate((h) => { window.location.hash = h; }, hash);
      const s = await settle(page);
      return { ms: Date.now() - t0, hung: s.hung, skeleton_left: s.skeleton_left, ...since(page, m) };
    }
    async function closeOverlay(page) {
      for (let i = 0; i < 3; i++) {
        if (!(await page.locator('#overlay .drawer, #overlay .modal').count())) return;
        const btn = page.locator('#overlay [data-close]').first();
        if (await btn.count()) await btn.click({ timeout: 3000 }).catch(() => {}); else await page.keyboard.press('Escape').catch(() => {});
        await sleep(400);
      }
    }
    const shot = (page, name) => page.screenshot({ path: path.join(OUT, `${name}.png`), fullPage: false }).catch(() => {});

    // ── 1. every reachable screen, per role, per viewport ────────────────────
    const ROLES = ['owner', 'sales_director', 'sales_rep', 'collections', 'documentation', 'branch_manager'];
    for (const vp of VIEWPORTS) {
      for (const role of ROLES) {
        const acct = A[role];
        const { context, page } = await newPage(vp, { token: acct.token });
        try {
          const boot = await bootApp(page, '#/dashboard');
          const first = await inspect(page, '#view');
          const nav = first.nav;
          log(`${role}@${vp.name}: nav ${nav.join(',')}`);
          results.screens.push({ role, vp: vp.name, hash: '#/dashboard', boot: true, ms: boot.ms, requests: boot.requests, api: boot.api, bytes: boot.bytes,
            bad: boot.bad, console: boot.console, failed: boot.failed, hung: boot.settle.hung, ...first });
          await shot(page, `${role}-${vp.name}-dashboard`);
          for (const scr of nav.filter((n) => n !== 'dashboard')) {
            try {
              const v = await visit(page, '#/' + scr);
              const ins = await inspect(page, '#view');
              results.screens.push({ role, vp: vp.name, hash: '#/' + scr, ...v, ...ins, nav: undefined });
              await shot(page, `${role}-${vp.name}-${scr}`);
            } catch (e) { results.errors.push(`${role}@${vp.name} #/${scr}: ${e.message.slice(0, 200)}`); }
          }
          // the buyer drawer (a rep opens their own buyer)
          const buyer = role === 'sales_rep' ? S.repBuyer : S.buyerXss;
          try {
            const v = await visit(page, `#/customers/${buyer}`);
            await page.locator('#overlay .drawer').waitFor({ timeout: 20000 }).catch(() => {});
            await settle(page);
            const ins = await inspect(page, '#overlay');
            results.screens.push({ role, vp: vp.name, hash: '#/customers/:id (drawer)', ...v, ...ins, nav: undefined });
            await shot(page, `${role}-${vp.name}-drawer`);
            await closeOverlay(page);
          } catch (e) { results.errors.push(`${role}@${vp.name} drawer: ${e.message.slice(0, 200)}`); }
          // screens NOT in this role's nav, typed directly (desktop only): what does the person see?
          if (vp.name === '1280') {
            for (const scr of ALL_SCREENS.filter((n) => !nav.includes(n))) {
              try {
                const v = await visit(page, '#/' + scr);
                const ins = await inspect(page, '#view');
                results.hidden.push({ role, hash: '#/' + scr, bad: v.bad, console: v.console, text: ins.text.slice(0, 160), money: ins.money, owner_only_marker: ins.owner_only_marker, xss_dom: ins.xss_dom });
              } catch (e) { results.errors.push(`${role} hidden #/${scr}: ${e.message.slice(0, 200)}`); }
            }
          }
        } catch (e) {
          results.errors.push(`${role}@${vp.name}: ${e.message.slice(0, 300)}`);
          await shot(page, `${role}-${vp.name}-FAILURE`);
        } finally { await context.close(); save(); }
      }
    }

    // ── 2. the reservation form opened from an older buyer (>500 buyers) ────
    {
      const { context, page } = await newPage(VIEWPORTS[0], { token: A.owner.token });
      try {
        await bootApp(page, '#/dashboard');
        await visit(page, `#/customers/${S.buyerOwnerOnly}`);
        await page.locator('#d-reserve').waitFor({ timeout: 20000 });
        await page.locator('#d-reserve').click();
        await page.locator('#r-customer').waitFor({ timeout: 30000 });
        await settle(page);
        const sel = await page.evaluate((want) => {
          const s = document.getElementById('r-customer');
          return { selected_value_is_buyer: s.value === want, selected_text: s.options[s.selectedIndex]?.text, options: s.options.length,
            buyer_in_list: [...s.options].some((o) => o.value === want), has_placeholder: [...s.options].some((o) => o.value === '') };
        }, S.buyerOwnerOnly);
        results.specials.wrong_buyer = { opened_from: OWNER_ONLY, ...sel };
        await shot(page, 'special-reserve-from-older-buyer');
        log('wrong-buyer check', JSON.stringify(results.specials.wrong_buyer));
      } catch (e) { results.errors.push('wrong buyer: ' + e.message.slice(0, 200)); } finally { await context.close(); save(); }
    }

    // ── 3. inline style bars under the production CSP (velocity, plan) ──────
    {
      const { context, page } = await newPage(VIEWPORTS[0], { token: A.owner.token });
      try {
        await bootApp(page, '#/plan');
        const plan = await page.evaluate(() => [...document.querySelectorAll('[style]')].filter((e) => /width/.test(e.getAttribute('style'))).map((e) => ({ style: e.getAttribute('style'), w: Math.round(e.getBoundingClientRect().width) })).slice(0, 8));
        await shot(page, 'special-plan-bars');
        await visit(page, '#/velocity');
        const vel = await page.evaluate(() => [...document.querySelectorAll('.vel-bar span, [style]')].filter((e) => /width/.test(e.getAttribute('style') || '')).map((e) => ({ style: e.getAttribute('style'), w: Math.round(e.getBoundingClientRect().width) })).slice(0, 8));
        const csp = await page.evaluate(() => window.__audit.csp.filter((c) => /style/.test(c.d)).slice(0, 10));
        await shot(page, 'special-velocity-bars');
        results.specials.inline_styles = { plan, velocity: vel, csp_style_violations: csp };
      } catch (e) { results.errors.push('inline styles: ' + e.message.slice(0, 200)); } finally { await context.close(); save(); }
    }

    // ── 4. service worker: buyer data cached across sign-out and users ──────
    {
      const vp = VIEWPORTS[1];
      const { context, page } = await newPage(vp, { sw: true });
      const loginAs = async (acct) => {
        await pace(20, 'login ' + acct.label);
        await page.goto(`${FRONT}/index.html#/login`);
        await page.locator('#login-email').waitFor({ timeout: 20000 });
        await page.fill('#login-email', acct.email);
        await page.fill('#login-password', acct.password);
        await page.locator('#form-login button[type=submit]').click();
        await page.waitForFunction(() => document.getElementById('gate')?.hidden === true, null, { timeout: 45000 });
        await settle(page);
      };
      const cacheContents = () => page.evaluate(async () => {
        const out = {};
        for (const name of await caches.keys()) {
          const c = await caches.open(name);
          const keys = await c.keys();
          out[name] = [];
          for (const k of keys) {
            if (!/\/api\//.test(k.url)) { out[name].push(k.url.replace(location.origin, '')); continue; }
            const res = await c.match(k); const body = await res.clone().text();
            out[name].push({ url: k.url.replace(/^https?:\/\/[^/]+/, ''), bytes: body.length, rep_buyer: body.includes('Rep Own Buyer RPX'), owner_only: body.includes('Owner Only Buyer QZX') });
          }
        }
        return out;
      });
      try {
        await loginAs(A.sales_rep);
        results.specials.sw_ready = await page.evaluate(() => Promise.race([
          navigator.serviceWorker.ready.then(() => true), new Promise((r) => setTimeout(() => r(false), 20000))]));
        await page.reload(); await page.waitForFunction(() => document.getElementById('gate')?.hidden === true, null, { timeout: 45000 }); await settle(page);
        const controlled = await page.evaluate(() => Boolean(navigator.serviceWorker.controller));
        await visit(page, '#/customers'); await settle(page);
        const apiUrl = await page.evaluate(() => (performance.getEntriesByType('resource').map((e) => e.name).filter((n) => /\/api\/re\/customers(\?|$)/.test(n)).pop()) || null);
        const beforeOut = await cacheContents();
        // sign out through the app
        const signout = (await page.locator('#btn-signout').isVisible()) ? '#btn-signout' : '#btn-signout-icon';
        await page.locator(signout).click();
        await page.waitForFunction(() => document.getElementById('gate')?.hidden === false, null, { timeout: 15000 });
        const afterOut = await cacheContents();
        // a different person, another workspace, same phone; their connection drops
        await loginAs(B.owner);
        await context.setOffline(true);
        const offlineRead = await page.evaluate(async (url) => {
          if (!url) return { error: 'no customers url observed' };
          const token = localStorage.getItem('archta.token');
          try {
            const res = await fetch(url, { headers: { Authorization: 'Bearer ' + token, Accept: 'application/json' } });
            const text = await res.text();
            return { status: res.status, bytes: text.length, rep_buyer_visible: text.includes('Rep Own Buyer RPX'), cached_at: res.headers.get('x-archta-cached-at') };
          } catch (e) { return { error: e.message }; }
        }, apiUrl);
        await page.evaluate(() => { window.location.hash = '#/customers'; });
        await sleep(4000);
        const screenText = await page.evaluate(() => (document.getElementById('view')?.innerText || '').replace(/\s+/g, ' ').slice(0, 300));
        await shot(page, 'special-sw-offline-other-user');
        await context.setOffline(false);
        results.specials.service_worker = { controlled, cached_url: apiUrl && apiUrl.replace(/^https?:\/\/[^/]+/, ''), before_signout: beforeOut, after_signout: afterOut,
          other_user_offline_fetch: offlineRead, other_user_offline_screen_shows_rep_buyer: screenText.includes('Rep Own Buyer RPX'), screen_text: screenText };
        log('service worker', JSON.stringify(results.specials.service_worker).slice(0, 600));
      } catch (e) { results.errors.push('service worker: ' + e.message.slice(0, 300)); await shot(page, 'special-sw-FAILURE'); } finally { await context.close(); save(); }
    }

    // ── 5. offline queue: one rep's queued buyer replayed under the next person ─
    {
      const vp = VIEWPORTS[1];
      const { context, page } = await newPage(vp, {});
      try {
        const loginAs = async (acct) => {
          await pace(20, 'login ' + acct.label);
          await page.goto(`${FRONT}/index.html#/login`);
          await page.locator('#login-email').waitFor({ timeout: 20000 });
          await page.fill('#login-email', acct.email); await page.fill('#login-password', acct.password);
          await page.locator('#form-login button[type=submit]').click();
          await page.waitForFunction(() => document.getElementById('gate')?.hidden === true, null, { timeout: 45000 });
          await settle(page);
        };
        await loginAs(A.sales_rep);
        await context.setOffline(true);
        const queued = await page.evaluate(async () => {
          try { const r = await window.RE.offlineQueue.submitOrQueue('new_buyer', '/customers', { full_name: 'Queued Offline By Rep A QQA', phone: '08031239999' }); return { queued: r.queued }; } catch (e) { return { error: e.message, status: e.status }; }
        });
        const signout = (await page.locator('#btn-signout').isVisible()) ? '#btn-signout' : '#btn-signout-icon';
        await page.locator(signout).click();
        await page.waitForFunction(() => document.getElementById('gate')?.hidden === false, null, { timeout: 15000 });
        await context.setOffline(false);
        await loginAs(B.sales_rep);
        const badge = await page.evaluate(() => document.getElementById('sync-status')?.textContent || '');
        await context.setOffline(true); await sleep(800); await context.setOffline(false);
        await sleep(6000); await settle(page);
        const inB = await stack.call('GET', '/re/customers?search=QQA', { token: B.owner.token });
        const inA = await stack.call('GET', '/re/customers?search=QQA', { token: A.owner.token });
        if (inB.status !== 200 || inA.status !== 200) throw new Error(`verify queue: ${inB.status}/${inA.status}`);
        results.specials.offline_queue = { queued_by_rep_A: queued, badge_shown_to_rep_B: badge, landed_in_workspace_B: inB.body.length, landed_in_workspace_A: inA.body.length,
          created_by_B_rep: inB.body.some((c) => c.created_by_user_id === B.sales_rep.id) };
        log('offline queue', JSON.stringify(results.specials.offline_queue));
      } catch (e) { results.errors.push('offline queue: ' + e.message.slice(0, 300)); await shot(page, 'special-queue-FAILURE'); } finally { await context.close(); save(); }
    }

    // ── 6. buyer portal and signing page ─────────────────────────────────────
    for (const vp of VIEWPORTS) {
      if (S.portalUrl) {
        const { context, page } = await newPage(vp, {});
        try {
          await pace(20, 'portal');
          const m = mark(page); const t0 = Date.now();
          await page.goto(S.portalUrl);
          await settle(page);
          let gate = false;
          if (await page.locator('#privacy-ack').count()) {
            gate = true;
            await shot(page, `portal-${vp.name}-privacy-gate`);
            await page.locator('#privacy-ack').check();
            await page.locator('#privacy-continue').click();
            await settle(page);
          }
          const ins = await inspect(page, 'body');
          await page.screenshot({ path: path.join(OUT, `portal-${vp.name}.png`), fullPage: true }).catch(() => {});
          results.portal.push({ vp: vp.name, privacy_gate_shown: gate, ms: Date.now() - t0, ...since(page, m), ...ins });
        } catch (e) { results.errors.push(`portal@${vp.name}: ${e.message.slice(0, 200)}`); } finally { await context.close(); save(); }
      }
      if (S.signingUrl) {
        const { context, page } = await newPage(vp, {});
        try {
          await pace(10, 'sign');
          const m = mark(page); const t0 = Date.now();
          await page.goto(S.signingUrl);
          await settle(page);
          const ins = await inspect(page, 'body');
          await page.screenshot({ path: path.join(OUT, `sign-${vp.name}.png`), fullPage: true }).catch(() => {});
          results.sign.push({ vp: vp.name, ms: Date.now() - t0, ...since(page, m), ...ins });
        } catch (e) { results.errors.push(`sign@${vp.name}: ${e.message.slice(0, 200)}`); } finally { await context.close(); save(); }
      }
    }

    // ── 7. platform-operator dashboard (stored XSS from workspace and user names) ─
    {
      const { context, page } = await newPage(VIEWPORTS[0], {});
      try {
        await pace(40, 'admin');
        await page.goto(`${FRONT}/admin.html`);
        await page.fill('#login-secret', stack.adminSecret);
        await page.locator('#login-form button[type=submit], #login-form button').first().click();
        await settle(page);
        for (const section of ['overview', 'workspaces', 'users', 'agents', 'notifications', 'health', 'revenue', 'usage', 'errors']) {
          await pace(15, 'admin ' + section);
          const m = mark(page);
          await page.locator(`[data-section="${section}"]`).click().catch(() => {});
          await settle(page);
          const ins = await inspect(page, 'body');
          results.admin.push({ section, ...since(page, m), xss_dom: ins.xss_dom, xss_ran: ins.xss_ran, csp: ins.csp.slice(-5), overflow: ins.overflow, text: ins.text.slice(0, 160) });
          await shot(page, `admin-${section}`);
        }
      } catch (e) { results.errors.push('admin: ' + e.message.slice(0, 200)); } finally { await context.close(); save(); }
    }

    // ── 8. slow 3G and a low-end phone (CPU 4x) ──────────────────────────────
    for (const profile of [
      { name: 'slow-3g', latency: 2000, down: 50000, up: 50000, cpu: 4 },
      { name: 'fast-3g', latency: 563, down: 180000, up: 84000, cpu: 4 },
    ]) {
      const vp = VIEWPORTS[1];
      const { context, page } = await newPage(vp, { token: A.owner.token });
      try {
        await pace(40, profile.name);
        const cdp = await context.newCDPSession(page);
        await cdp.send('Network.enable');
        await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
        await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: profile.latency, downloadThroughput: profile.down, uploadThroughput: profile.up });
        await cdp.send('Emulation.setCPUThrottlingRate', { rate: profile.cpu });
        const m = mark(page); const t0 = Date.now();
        await page.goto(`${FRONT}/index.html#/dashboard`, { timeout: 180000 });
        const domReady = Date.now() - t0;
        await page.waitForFunction(() => document.getElementById('gate')?.hidden === true, null, { timeout: 180000 });
        const signedIn = Date.now() - t0;
        await settle(page, 180000);
        const dashboard = Date.now() - t0;
        const bootBytes = since(page, m);
        const m2 = mark(page); const t1 = Date.now();
        await page.evaluate(() => { window.location.hash = '#/customers'; });
        await settle(page, 180000);
        const buyers = Date.now() - t1;
        const buyersBytes = since(page, m2);
        results.perf.push({ profile: profile.name, dom_ready_ms: domReady, signed_in_ms: signedIn, dashboard_ms: dashboard, boot_requests: bootBytes.requests, boot_bytes: bootBytes.bytes,
          buyers_ms: buyers, buyers_requests: buyersBytes.requests, buyers_bytes: buyersBytes.bytes });
        log('perf', JSON.stringify(results.perf[results.perf.length - 1]));
      } catch (e) { results.errors.push(`perf ${profile.name}: ${e.message.slice(0, 200)}`); } finally { await context.close(); save(); }
    }
  } catch (e) {
    results.errors.push('UNEXPECTED: ' + String(e.stack || e).slice(0, 1500));
  } finally {
    if (browser) await browser.close().catch(() => {});
    // ── teardown: accounts (non-owners first), group rows, Storage; then verify ──
    try {
      await pace(30, 'teardown');
      // A rep's live book blocks deleting their account (adminService.hardDeleteUser, by design):
      // move it to the owner's rep row first.
      if (A && S.repRepRow && S.repOwnerRow) {
        const mv = await stack.call('POST', `/re/sales-reps/${S.repRepRow}/reassign`, { token: A.owner.token, body: { target_rep_id: S.repOwnerRow } });
        if (mv.status >= 300) results.errors.push(`reassign rep book before teardown: HTTP ${mv.status}`);
      }
      results.teardown = await stack.teardown();
    } catch (e) { results.errors.push('teardown: ' + e.message); }
    try {
      const db = createClient(env.url, env.key, { auth: { persistSession: false } });
      const H = { apikey: env.key, Authorization: `Bearer ${env.key}`, 'Content-Type': 'application/json' };
      const groupsLeft = [];
      for (const g of stack.groups) {
        const { error: e1 } = await db.from('re_branch_access_grants').delete().eq('group_id', g.id);
        if (e1) throw e1;
        const { error: e2 } = await db.from('parent_organizations').delete().eq('id', g.id);
        if (e2) throw e2;
      }
      const { data: gl, error: ge } = await db.from('parent_organizations').select('id').ilike('name', `%${stack.tag}%`);
      if (ge) throw ge;
      groupsLeft.push(...(gl || []));
      const storage = [];
      for (const ws of [A, B]) {
        const org = ws && ws.owner && ws.owner.workspace;
        if (!org) continue;
        for (const bucket of ['re-documents', 'public-assets']) {
          const files = [];
          const walk = async (prefix) => {
            const res = await fetch(`${env.url}/storage/v1/object/list/${bucket}`, { method: 'POST', headers: H, body: JSON.stringify({ prefix, limit: 1000 }) });
            if (!res.ok) throw new Error(`list ${bucket} HTTP ${res.status}`);
            for (const it of await res.json()) { const p = prefix + it.name; if (it.id) files.push(p); else await walk(p + '/'); }
          };
          await walk(org + '/');
          const found = files.length;
          if (found) {
            const del = await fetch(`${env.url}/storage/v1/object/${bucket}`, { method: 'DELETE', headers: H, body: JSON.stringify({ prefixes: files }) });
            if (!del.ok) throw new Error(`delete ${bucket} HTTP ${del.status}`);
          }
          files.length = 0; await walk(org + '/');
          storage.push({ bucket, org: org.slice(0, 8), found_after_wipe: found, remaining: files.length });
        }
      }
      const leftovers = {};
      for (const [table, col] of [['teams', 'name'], ['users', 'email'], ['re_customers', 'email'], ['team_members', 'invited_email']]) {
        const { data, error } = await db.from(table).select('id').ilike(col, `%${stack.tag}%`).limit(5);
        if (error) throw error;
        leftovers[`${table}.${col}`] = (data || []).length;
      }
      for (const name of ['Queued Offline By Rep A QQA', OWNER_ONLY, REP_OWN]) {
        const { data, error } = await db.from('re_customers').select('id').eq('full_name', name).in('organization_id', [A?.owner?.workspace, B?.owner?.workspace].filter(Boolean));
        if (error) throw error;
        leftovers[`buyer "${name}"`] = (data || []).length;
      }
      results.cleanup = { groups_left: groupsLeft.length, storage, leftovers };
    } catch (e) { results.errors.push('cleanup: ' + (e.message || JSON.stringify(e))); }
    if (front) await new Promise((r) => front.close(r));
    await stack.stop();
    results.finished = new Date().toISOString();
    save();
    log('DONE. errors:', results.errors.length, 'teardown:', JSON.stringify(results.teardown), 'cleanup:', JSON.stringify(results.cleanup));
  }
})();
