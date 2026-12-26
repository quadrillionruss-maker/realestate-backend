// tests/e2e/payment-flow.js — the payment flow end to end, in a real browser,
// against the STAGING database only (BROWSER-TEST-1).
//
//   npm run e2e
//
// REQUIRES
//   • .env.staging in the repo root (git-ignored), pointing SUPABASE_URL at
//     the staging project. The script refuses to run if that URL is the
//     production project, or if the file is missing.
//   • Port 4001 FREE. The script starts its own server from the current code
//     on http://localhost:4001 (PORT=4001, DOTENV_CONFIG_PATH=.env.staging)
//     and stops it at the end. Do not start one yourself: this server is
//     given a one-off ADMIN_SECRET (never written to any file) that teardown
//     needs to delete the test account, plus ALLOWED_ORIGINS for :4001. If
//     anything is already listening on 4001 the script refuses to start,
//     because teardown would then fail and leave test data behind.
//   • Playwright (devDependency). The browser is puppeteer's bundled Chrome.
//
// WHAT IT DOES
//   1–2  registers a disposable account and creates a workspace, project,
//        unit, buyer and a 2-installment reservation through the API;
//   3–9  signs in through the real UI, navigates by sidebar clicks, records
//        two 50% payments on installment 1 and checks the paid amount, the
//        pending → paid flip and the buyer's balance in both UI and API;
//   10   ALWAYS deletes the account and its workspace through the admin API,
//        even when a step fails.
// The browser is forced onto the :4001 API; any request to :4000 (the
// production-backed dev server) or the production host is blocked and fails
// the run. Screenshots and failure details go to test-results/e2e/.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { quiesce } = require('./support/quiesce'); // wait for background work before deleting (support/quiesce.js)
const { approveIfPending } = require('./support/signupApproval');
const { spawn } = require('child_process');

const REPO = path.resolve(__dirname, '..', '..');
// A plan that starts 30 days after today in Lagos, so its first installment is always in the
// future. A fixed date here turned this suite red once that date passed.
const { lagosDateOf, addDays } = require('../../src/utils/lagosTime');
const FUTURE_START = addDays(lagosDateOf(new Date()), 30);
const { chromium } = require(path.join(REPO, 'node_modules', 'playwright'));
const OUT = path.join(REPO, 'test-results', 'e2e'); // git-ignored
fs.mkdirSync(OUT, { recursive: true });
const projectRefs = require('../../src/config/projectRefs'); // the ONE place the project refs are written (src/config/projectRefs.js)
const { stagingChildEnv } = require('../../src/config/stagingGuard'); // a staging server must not inherit production's keys (item 6)
const PROD_REF = projectRefs.PRODUCTION_REF;
const PORT = 4001;
const BASE = `http://localhost:${PORT}`;
const API = `${BASE}/api`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const steps = [];
const apiFailures = [];   // every /api response >= 400 seen by the browser
const blocked = [];       // any request that tried to leave staging
let currentStep = '';

function step(name) { currentStep = name; console.log(`\n▶ ${name}`); }
function pass(detail) { steps.push({ step: currentStep, ok: true, detail }); console.log(`  ✔ ${detail}`); }
class StepFailure extends Error {}
function fail(detail, extra) {
  steps.push({ step: currentStep, ok: false, detail, extra });
  console.log(`  ✘ ${detail}`);
  if (extra) console.log('    ' + JSON.stringify(extra, null, 2).split('\n').join('\n    '));
  throw new StepFailure(detail);
}
const naira = (n) => '₦' + Number(n).toLocaleString('en-NG', { minimumFractionDigits: 0, maximumFractionDigits: 2 });

// ── Guard: staging only ────────────────────────────────────────────────────
const envPath = path.join(REPO, '.env.staging');
if (!fs.existsSync(envPath)) {
  console.error('REFUSING: .env.staging not found in the repo root — see the header of this file.');
  process.exit(2);
}
const envText = fs.readFileSync(envPath, 'utf8');
const stagingUrl = (envText.match(/^SUPABASE_URL=(.*)$/m) || [])[1] || '';
if (!stagingUrl || stagingUrl.includes(PROD_REF)) {
  console.error(`REFUSING: .env.staging SUPABASE_URL is "${stagingUrl}" — not a staging project.`);
  process.exit(2);
}

async function api(method, p, { token, body, admin } = {}) {
  const headers = { Accept: 'application/json' };
  if (body) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = 'Bearer ' + token;
  if (admin) headers.Authorization = 'Bearer ' + admin;
  const res = await fetch(API + p, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: res.status, body: json ?? text, request: { method, url: API + p, body } };
}
function expectOk(r, what) {
  if (r.status >= 400) fail(`${what} failed: HTTP ${r.status}`, { request: r.request, response: r.body });
  return r.body;
}

(async () => {
  const ADMIN_SECRET = crypto.randomBytes(32).toString('hex'); // this process only
  let server; let serverLog = '';
  let browser;
  let userId = null;
  const ctx = {};

  try {
    // ── Server: current code, staging DB, port 4001 ─────────────────────────
    step('Start server (current code → staging, port 4001)');
    const portTaken = await fetch(BASE + '/health').then(() => true, () => false);
    if (portTaken) {
      fail(`something is already listening on ${BASE} — stop it first; this script must start its own server (see header)`);
    }
    server = spawn(process.execPath, ['-r', 'dotenv/config', 'server.js'], {
      cwd: REPO,
      env: stagingChildEnv(process.env, {
         PORT: String(PORT), DOTENV_CONFIG_PATH: '.env.staging',
        RE_DISABLE_CRON: 'true', SIGNUP_LIMIT_PER_IP_PER_HOUR: '1000', ADMIN_SECRET, NODE_ENV: 'development',
        // localhost:4001 is not in server.js's DEV_ORIGINS; allow it for this process only.
        ALLOWED_ORIGINS: BASE,
      }),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    server.stdout.on('data', (d) => { serverLog += d; });
    server.stderr.on('data', (d) => { serverLog += d; });
    let healthy = false;
    for (let i = 0; i < 40 && !healthy; i++) {
      await sleep(750);
      try { healthy = (await fetch(BASE + '/health')).ok; } catch { /* booting */ }
    }
    if (!healthy) fail('server did not become healthy', { log: serverLog.slice(-2000) });
    pass(`healthy on ${BASE} (SUPABASE_URL ${new URL(stagingUrl).host})`);

    // ── Setup via API ───────────────────────────────────────────────────────
    step('1. Register disposable account');
    const email = `e2e-${Date.now()}-${crypto.randomBytes(3).toString('hex')}@example.com`;
    const password = 'Test1234!'; // exactly the 9-character minimum
    ctx.password = password;
    const reg = expectOk(await api('POST', '/auth/register', {
      body: { email, password, full_name: 'E2E Tester', company_name: 'E2E Co', accepted_terms: true },
    }), 'register');
    await approveIfPending(api, ADMIN_SECRET, reg);   // migrations/134: a new workspace waits for approval
    ctx.token = reg.token;
    userId = reg.user?.id || JSON.parse(Buffer.from(reg.token.split('.')[1], 'base64url').toString()).sub;
    if (!ctx.token || !userId) fail('register returned no token/user id', { response: reg });
    ctx.email = email;
    pass(`${email} (user ${userId})`);

    step('2. Create workspace, project, unit, customer, reservation (2 installments)');
    const team = await api('POST', '/re/settings/team', { token: ctx.token, body: { name: 'E2E Workspace' } });
    expectOk(team, 'create workspace');
    if (team.body?.token) ctx.token = team.body.token;
    pass(`workspace "E2E Workspace" (HTTP ${team.status})`);

    const project = expectOk(await api('POST', '/re/projects', { token: ctx.token, body: { name: 'E2E Estate' } }), 'create project');
    ctx.projectId = project.id || project.project?.id;
    const unit = expectOk(await api('POST', '/re/units', {
      token: ctx.token, body: { project_id: ctx.projectId, unit_number: 'E2E-01', list_price: 2000000 },
    }), 'create unit');
    ctx.unitId = unit.id || unit.unit?.id;
    const customer = expectOk(await api('POST', '/re/customers', {
      token: ctx.token, body: { full_name: 'E2E Buyer', phone: '08030000000', email: 'e2e-buyer@example.com' },
    }), 'create customer');
    ctx.customerId = customer.id || customer.customer?.id;
    const reservation = expectOk(await api('POST', '/re/reservations', {
      token: ctx.token,
      body: {
        unit_id: ctx.unitId, customer_id: ctx.customerId,
        plan: { total_amount: 2000000, number_of_installments: 2, frequency: 'monthly', start_date: FUTURE_START },
      },
    }), 'create reservation');
    ctx.reservationId = reservation.id || reservation.reservation?.id;
    if (!ctx.projectId || !ctx.unitId || !ctx.customerId || !ctx.reservationId) {
      fail('a setup call returned no id', { project, unit, customer, reservation });
    }
    const sched0 = expectOk(await api('GET', `/re/payments/schedule?limit=1000&reservation_id=${ctx.reservationId}`, { token: ctx.token }), 'read schedule');
    const rows0 = [...sched0].sort((a, b) => a.installment_number - b.installment_number);
    if (rows0.length !== 2) fail(`expected 2 installments, got ${rows0.length}`, { schedule: sched0 });
    ctx.inst1 = rows0[0];
    ctx.installmentAmount = Number(rows0[0].amount_due);
    ctx.balanceBefore = rows0.reduce((s, r) => s + Number(r.amount_outstanding), 0);
    pass(`project/unit E2E-01/buyer/reservation created; installments ${rows0.map((r) => naira(r.amount_due)).join(' + ')}; buyer balance ${naira(ctx.balanceBefore)}`);

    // ── Browser ─────────────────────────────────────────────────────────────
    step('3. Open the app and sign in');
    // Playwright 1.62 wants browser build 1234, which is not downloaded;
    // drive the Chrome that puppeteer already installed instead.
    const chromePath = require(path.join(REPO, 'node_modules', 'puppeteer')).executablePath();
    browser = await chromium.launch({ headless: true, executablePath: chromePath });
    const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1360, height: 900 } });
    // config.js points localhost:<not 4000> at localhost:4000 — the server
    // backed by PRODUCTION. Use the app's own same-origin switch instead.
    await context.addInitScript(() => { window.__SAME_ORIGIN_API__ = true; });
    await context.route(projectRefs.productionEscapePattern(), (route) => {
      blocked.push(route.request().method() + ' ' + route.request().url());
      return route.abort();
    });
    const page = await context.newPage();
    page.on('response', async (res) => {
      if (!res.url().includes('/api/') || res.status() < 400) return;
      let body = ''; try { body = await res.text(); } catch { /* gone */ }
      apiFailures.push({ step: currentStep, method: res.request().method(), url: res.url(), status: res.status(), requestBody: res.request().postData(), responseBody: body.slice(0, 1000) });
    });
    ctx.recordRequests = [];
    page.on('request', (rq) => {
      if (rq.url().includes('/record')) ctx.recordRequests.push({ step: currentStep, method: rq.method(), url: rq.url().replace(BASE, ''), body: rq.postData() });
    });
    page.on('response', async (rs) => {
      if (!rs.url().includes('/record')) return;
      let b = ''; try { b = await rs.text(); } catch { /* gone */ }
      ctx.recordRequests.push({ step: currentStep, response: rs.status(), body: b.slice(0, 300) });
    });
    const consoleErrors = [];
    page.on('pageerror', (e) => consoleErrors.push(e.message));
    ctx.page = page;

    await page.goto(BASE + '/');
    await page.fill('#login-email', ctx.email);
    await page.fill('#login-password', password);
    await page.click('#login-submit');
    await page.waitForFunction(() => document.getElementById('gate')?.hidden === true, null, { timeout: 15000 })
      .catch(async () => fail('sign-in did not reach the app', { loginError: await page.textContent('#login-error').catch(() => null), apiFailures }));
    pass('signed in; app shell visible');

    step('4. Navigate to the reservation');
    // Sidebar click straight after sign-in, while the dashboard is still
    // loading — the exact F-006 condition.
    await page.click('[data-nav="reservations"]');
    await page.getByText('E2E Buyer').first().waitFor({ timeout: 10000 })
      .catch(() => fail('reservation not listed on #/reservations', { apiFailures }));
    pass('reservation for E2E Buyer listed on Reservations');
    await page.click('[data-nav="payments"]');
    const row = page.locator('tr', { hasText: 'E2E Buyer' }).first();
    await row.waitFor({ timeout: 10000 }).catch(() => fail('buyer row not on #/payments', { apiFailures }));
    await row.getByRole('button', { name: 'View / record' }).click();
    const drawer = page.locator('.drawer');
    await drawer.locator('.sched').first().waitFor({ timeout: 10000 });
    pass(`opened the reservation's installment panel (${await drawer.locator('.sched').count()} installments)`);

    const inst1 = () => drawer.locator('.sched').filter({ has: page.locator('.sched-n', { hasText: /^1$/ }) }).first();
    const half = ctx.installmentAmount / 2;

    async function recordPayment(amount, reference, expectPrefill) {
      await inst1().getByRole('button', { name: 'Record' }).click();
      const modal = page.locator('.modal', { hasText: 'Record a payment' });
      await modal.waitFor({ timeout: 5000 });
      const prefill = await modal.locator('#pay-amount').inputValue();
      if (expectPrefill != null && Number(prefill) !== expectPrefill) {
        fail(`amount field pre-filled with ${prefill}, expected outstanding ${expectPrefill}`);
      }
      // Cleanup item 1 — the keyboard cannot put an exponent, a sign, a comma or a space into a money
      // field, and what gets in some other way (autofill, an extension) is refused on submit with the
      // one sentence and never reaches the server. Only the first time through: it is the same form.
      if (!recordPayment.guardsChecked) {
        recordPayment.guardsChecked = true;
        const field = modal.locator('#pay-amount');
        await field.fill('');
        await field.pressSequentially('5e+2,6-7 8');
        const survived = await field.inputValue();
        if (survived !== '52678') fail(`the money field let non-digits through: typed "5e+2,6-7 8", field holds "${survived}"`);
        // The message clears as soon as a valid character follows a blocked one, so look after a blocked one.
        await field.pressSequentially('e');
        if ((await field.inputValue()) !== '52678') fail('a blocked "e" typed last changed the field');
        if (!(await modal.locator('.money-error').isVisible().catch(() => false))) fail('typing a blocked character showed no message');
        pass('the amount field blocks e, +, comma, minus and space as they are typed');

        await field.evaluate((el) => { el.value = '5e26'; el.dispatchEvent(new Event('input', { bubbles: true })); });
        let sent = false;
        const watch = (r) => { if (r.url().includes('/record')) sent = true; };
        page.on('request', watch);
        await modal.getByRole('button', { name: 'Record payment' }).click();
        await page.waitForTimeout(600);
        page.off('request', watch);
        const refusal = await modal.locator('.modal-error').textContent().catch(() => '');
        if (sent) fail('"5e26" in the amount field was sent to the server');
        if (!/Enter an amount like 250000 or 250000\.50/.test(refusal || '')) fail('"5e26" was not refused with the amount message', { refusal });
        pass('"5e26" forced into the field is refused on submit with the amount message, and nothing is sent');
      }
      await modal.locator('#pay-amount').fill(String(amount));
      // Diagnostics for the 5e26 investigation (cleanup item 1): what the field holds the moment
      // before submit, next to what the harness meant to type. Kept: it is cheap and it is what
      // turns "the form sent a strange amount" from a mystery into a line in the log.
      const typed = await modal.locator('#pay-amount').evaluate((el) => ({ value: el.value, valueAsNumber: el.valueAsNumber, type: el.type }));
      console.log(`    · amount field: prefill ${JSON.stringify(prefill)}, harness typed ${JSON.stringify(String(amount))} (installment ${ctx.installmentAmount}), field now ${JSON.stringify(typed.value)} (type ${typed.type}, number ${typed.valueAsNumber})`);
      await modal.locator('#pay-ref').fill(reference);
      const before = apiFailures.length;
      // The response can be slow on the first payment of a run: the server renders the receipt PDF
      // (a cold Chromium start on this machine) BEFORE it answers, on purpose, so the operator is told
      // whether the buyer was emailed. 30 s was too short — three of ten runs of the ORIGINAL code
      // failed here with "sent no request" while the request log showed the request WAS sent, with the
      // right amount. So: wait up to 120 s, say how long it took, and say which of the two it was.
      let requestSeen = false;
      const noteRequest = (r) => { if (r.url().includes(`/payments/${ctx.inst1.id}/record`)) requestSeen = true; };
      page.on('request', noteRequest);
      const startedAt = Date.now();
      const [resp] = await Promise.all([
        page.waitForResponse((r) => r.url().includes(`/payments/${ctx.inst1.id}/record`), { timeout: 120000 }).catch(() => null),
        modal.getByRole('button', { name: 'Record payment' }).click(),
      ]);
      page.off('request', noteRequest);
      console.log(`    · record answered in ${Date.now() - startedAt} ms`);
      if (!resp) {
        const toasts = await page.locator('.toast').allTextContents();
        fail(requestSeen ? 'the Record payment request was sent but no response came within 120 s' : 'submitting Record payment sent no request',
          { prefill, requestSeen, waitedMs: Date.now() - startedAt, toasts, modalError: await modal.locator('.modal-error').textContent().catch(() => null) });
      }
      if (resp.status() >= 400) {
        fail(`POST record returned ${resp.status()}`, { request: { url: resp.url(), body: resp.request().postData() }, response: await resp.text(), newApiFailures: apiFailures.slice(before) });
      }
      await modal.waitFor({ state: 'detached', timeout: 10000 }).catch(() => fail('modal stayed open after a 2xx'));
      const toast = await page.locator('.toast.ok').last().textContent({ timeout: 5000 }).catch(() => '(no success toast)');
      return { status: resp.status(), toast: toast.replace('×', '').trim(), prefill };
    }

    async function apiState() {
      const s = expectOk(await api('GET', `/re/payments/schedule?limit=1000&reservation_id=${ctx.reservationId}`, { token: ctx.token }), 'read schedule');
      const rows = [...s].sort((a, b) => a.installment_number - b.installment_number);
      return { first: rows[0], balance: rows.reduce((sum, r) => sum + Number(r.amount_outstanding), 0) };
    }
    // The drawer reloads itself after a payment (R.reload() + its own load()). While the server is still
    // rendering the receipt PDF that reload can take several seconds, so a fixed 1.2 s wait read a stale
    // page once in five runs (payment-flow-5, 20 Dec 2026 23:03 Lagos: API already "paid", page still
    // "pending"). Poll the page until it shows what the API already holds, and say how long it took.
    async function uiSettles(label, read, isOk, maxMs = 30000) {
      const t0 = Date.now();
      let last;
      for (;;) {
        last = await read().catch((e) => '(unreadable: ' + e.message + ')');
        if (isOk(last)) {
          const took = Date.now() - t0;
          if (took > 1500) console.log('    · UI took ' + took + ' ms to show ' + label);
          return last;
        }
        if (Date.now() - t0 > maxMs) return last;
        await sleep(250);
      }
    }
    const remainingText = async () => (await drawer.locator('.stat', { hasText: 'Remaining' }).first().textContent()).replace(/\s+/g, ' ');

    step(`5. Record a partial payment (50% = ${naira(half)}) on installment 1`);
    const p1 = await recordPayment(half, 'E2E-PART-1', ctx.installmentAmount);
    pass(`HTTP ${p1.status}; prefill was ${p1.prefill}; toast "${p1.toast}"`);

    step('6. Installment shows the correct paid amount and is still pending');
    await sleep(1200); // drawer reload after onRecorded
    const s1 = await apiState();
    if (Number(s1.first.amount_paid) !== half) fail(`API amount_paid ${s1.first.amount_paid}, expected ${half}`, { row: s1.first });
    if (s1.first.status !== 'pending') fail(`API status "${s1.first.status}", expected pending`, { row: s1.first });
    const badge1 = (await uiSettles('the part-paid state', async () => ((await inst1().locator('.badge').textContent()).trim() + '|' + await inst1().getByRole('button', { name: 'Record' }).getAttribute('data-outstanding')), (v) => v === 'pending|' + half)).split('|')[0];
    if (badge1 !== 'pending') fail(`UI badge "${badge1}", expected pending`);
    const uiOutstanding1 = Number(await inst1().getByRole('button', { name: 'Record' }).getAttribute('data-outstanding'));
    if (uiOutstanding1 !== half) fail(`UI outstanding ${uiOutstanding1}, expected ${half}`);
    pass(`API amount_paid ${naira(s1.first.amount_paid)}, outstanding ${naira(s1.first.amount_outstanding)}, status pending; UI badge "pending", UI outstanding ${naira(uiOutstanding1)}; panel "${await remainingText()}"`);

    step(`7. Record the remaining 50% (${naira(half)})`);
    const p2 = await recordPayment(half, 'E2E-PART-2', half);
    pass(`HTTP ${p2.status}; prefill was ${p2.prefill} (the true outstanding); toast "${p2.toast}"`);

    step('8. Installment flips to paid');
    await sleep(1200);
    const s2 = await apiState();
    if (Number(s2.first.amount_paid) !== ctx.installmentAmount || s2.first.status !== 'paid') {
      const key = (envText.match(/^SUPABASE_SERVICE_ROLE_KEY=(.*)$/m) || [])[1];
      const r = await fetch(`${stagingUrl}/rest/v1/re_payments?select=amount,paystack_reference,created_at&schedule_id=eq.${ctx.inst1.id}&order=created_at`, { headers: { apikey: key, Authorization: 'Bearer ' + key } });
      console.log('  stored payments for installment 1:', await r.text());
    }
    if (s2.first.status !== 'paid') fail(`API status "${s2.first.status}", expected paid`, { row: s2.first });
    if (Number(s2.first.amount_paid) !== ctx.installmentAmount) fail(`API amount_paid ${s2.first.amount_paid}, expected ${ctx.installmentAmount}`);
    const badge2 = await uiSettles('paid', async () => (await inst1().locator('.badge').textContent()).trim(), (v) => v === 'paid');
    if (badge2 !== 'paid') fail(`UI badge "${badge2}" still not paid 30 s after the API said paid`, { api: s2.first });
    // PAYMENT-CLARITY: the Record button stays, visibly disabled, with a tooltip.
    const paidWrap = inst1().locator('.record-paid');
    if (await paidWrap.count() !== 1) fail('no disabled Record button on the paid installment', { html: await inst1().innerHTML() });
    const paidBtn = paidWrap.locator('button');
    const look = await paidBtn.evaluate((b) => {
      const cs = getComputedStyle(b);
      return { disabled: b.disabled, opacity: cs.opacity, pointerEvents: cs.pointerEvents, background: cs.backgroundColor, cursor: getComputedStyle(b.parentElement).cursor };
    });
    const tip = await paidWrap.getAttribute('title');
    if (!look.disabled || look.opacity !== '0.4' || look.pointerEvents !== 'none' || look.cursor !== 'not-allowed' || tip !== 'This installment is already fully paid') {
      fail('paid installment Record button is not in the disabled state', { look, tip });
    }
    const liveRecord = await inst1().locator('[data-pay], [data-record]').count();
    if (liveRecord) fail('a clickable Record button is still present on the paid installment');
    pass(`API status paid, amount_paid ${naira(s2.first.amount_paid)}; UI badge "paid"; Record disabled (opacity ${look.opacity}, pointer-events ${look.pointerEvents}, bg ${look.background}, tooltip "${tip}")`);

    step('9. Buyer outstanding balance fell by the full installment');
    const drop = ctx.balanceBefore - s2.balance;
    if (Math.round(drop * 100) !== Math.round(ctx.installmentAmount * 100)) {
      fail(`balance fell by ${naira(drop)}, expected ${naira(ctx.installmentAmount)}`, { before: ctx.balanceBefore, after: s2.balance });
    }
    const expectedUi = (ctx.balanceBefore - ctx.installmentAmount).toLocaleString('en-NG');
    const uiRemaining = await uiSettles('the new Remaining figure', remainingText, (v) => v.replace(/[^\d,]/g, '').includes(expectedUi), 15000);
    if (!uiRemaining.replace(/[^\d,]/g, '').includes(expectedUi)) fail(`UI Remaining "${uiRemaining}", expected ₦${expectedUi}`);
    pass(`${naira(ctx.balanceBefore)} → ${naira(s2.balance)} (−${naira(drop)}); UI "${uiRemaining}"`);

    await page.screenshot({ path: path.join(OUT, 'e2e-final.png'), fullPage: false });
    if (consoleErrors.length) console.log('\n  page errors:', consoleErrors);
  } catch (err) {
    if (!(err instanceof StepFailure)) {
      steps.push({ step: currentStep, ok: false, detail: 'unexpected error: ' + err.message });
      console.log(`  ✘ unexpected error: ${err.stack}`);
    }
    if (ctx.page) await ctx.page.screenshot({ path: path.join(OUT, 'e2e-failure.png') }).catch(() => {});
  } finally {
    // ── Teardown: always ────────────────────────────────────────────────────
    currentStep = '10. Teardown';
    console.log(`\n▶ ${currentStep}`);
    if (browser) await browser.close().catch(() => {});
    await quiesce({ base: BASE, adminSecret: ADMIN_SECRET });
    if (userId) {
      const del = await api('DELETE', `/admin/users/${userId}`, { admin: ADMIN_SECRET }).catch((e) => ({ status: 0, body: e.message }));
      const ok = del.status >= 200 && del.status < 300;
      console.log(`  ${ok ? '✔' : '✘'} DELETE /api/admin/users/${userId} → HTTP ${del.status} ${JSON.stringify(del.body).slice(0, 400)}`);
      const login = await api('POST', '/auth/login', { body: { email: ctx.email, password: ctx.password } }).catch(() => ({ status: 0 }));
      console.log(`  ${login.status === 401 || login.status === 400 ? '✔' : '✘'} sign-in after delete → HTTP ${login.status}`);
      steps.push({ step: currentStep, ok: ok && login.status !== 200, detail: `delete HTTP ${del.status}; sign-in after → ${login.status}` });
    } else {
      console.log('  (no account was created)');
    }
    if (server) { const gone = new Promise((r) => server.once('exit', r)); server.kill(); await Promise.race([gone, sleep(3000)]); }

    if (!steps.every((st) => st.ok)) console.log('\n-- server log (tail) --\n' + serverLog.slice(-2500));
    console.log('\n════ SUMMARY ════');
    for (const s of steps) console.log(`${s.ok ? 'PASS' : 'FAIL'}  ${s.step} — ${s.detail}`);
    console.log('record traffic:'); for (const r of (ctx.recordRequests || [])) console.log('  ' + JSON.stringify(r));
    console.log(`blocked requests to production: ${blocked.length ? blocked.join(', ') : 'none'}`);
    console.log(`browser API responses >= 400: ${apiFailures.length}`);
    for (const f of apiFailures) console.log('  ' + JSON.stringify(f));
    process.exitCode = steps.every((s) => s.ok) && !blocked.length ? 0 : 1;
  }
})();
