// tests/e2e/payment-race.js — two concurrent manual payments on one
// reservation must not both get past the balance check (PAYMENT-RACE).
//
//   npm run e2e:race
//
// REQUIRES — the same as tests/e2e/payment-flow.js:
//   • .env.staging in the repo root, pointing SUPABASE_URL at the staging
//     project, with migrations/094_payment_record_lock.sql applied to it.
//     Refuses to run against the production project or without the file.
//   • Port 4001 FREE. Starts its own server from the current code on :4001
//     with a one-off ADMIN_SECRET (never written to a file), which teardown
//     uses to delete the test account. Refuses if 4001 is already taken.
//
// WHAT IT DOES
//   Registers a disposable account, then for each round creates a fresh
//   reservation of 2 × ₦1,000,000 (balance ₦2,000,000) and fires two
//   POST /payments/:scheduleId/record of ₦1,500,000 at the same moment.
//   Either alone fits the balance; both together would put ₦3,000,000 on a
//   ₦2,000,000 reservation. Asserts per round: exactly one 201, the other a
//   400 "Amount exceeds outstanding balance of ₦1,000,000.00", and exactly one
//   payment row on the reservation afterwards. Rounds alternate between both
//   requests on the SAME installment and one on EACH installment — the lock
//   is keyed on the reservation, so the second shape must be serialized too.
//   The two requests go through one server process here; the lock is in
//   Postgres (pg_advisory_xact_lock), so it is the same lock several Render
//   processes would contend on. Teardown ALWAYS deletes the account.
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
const projectRefs = require('../../src/config/projectRefs'); // the ONE place the project refs are written (src/config/projectRefs.js)
const { stagingChildEnv } = require('../../src/config/stagingGuard'); // a staging server must not inherit production's keys (item 6)
const PROD_REF = projectRefs.PRODUCTION_REF;
const PORT = 4001;
const BASE = `http://localhost:${PORT}`;
const API = `${BASE}/api`;
const ROUNDS = Math.max(1, Number(process.env.RACE_ROUNDS) || 6);
const AMOUNT = 1500000;
// After the winner's ₦1.5m, the balance is ₦1,000,000, not ₦500,000: it is
// floored per installment (the Payments panel's "Remaining"), so the ₦500k
// overpaid on one installment is unallocated credit, not a payment on the
// other — see the balance comment in migrations/094.
const EXPECTED_400 = { error: 'Amount exceeds outstanding balance of ₦1,000,000.00' };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const envPath = path.join(REPO, '.env.staging');
if (!fs.existsSync(envPath)) {
  console.error('REFUSING: .env.staging not found in the repo root — see the header of this file.');
  process.exit(2);
}
const stagingUrl = (fs.readFileSync(envPath, 'utf8').match(/^SUPABASE_URL=(.*)$/m) || [])[1] || '';
if (!stagingUrl || stagingUrl.includes(PROD_REF)) {
  console.error(`REFUSING: .env.staging SUPABASE_URL is "${stagingUrl}" — not a staging project.`);
  process.exit(2);
}

async function api(method, p, { token, body, admin, headers: extra } = {}) {
  const headers = { Accept: 'application/json', ...(extra || {}) };
  if (body) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = 'Bearer ' + token;
  if (admin) headers.Authorization = 'Bearer ' + admin;
  const res = await fetch(API + p, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: res.status, body: json ?? text };
}
function ok(r, what) {
  if (r.status >= 400) throw new Error(`${what} failed: HTTP ${r.status} ${JSON.stringify(r.body).slice(0, 500)}`);
  return r.body;
}

(async () => {
  const ADMIN_SECRET = crypto.randomBytes(32).toString('hex'); // this process only
  let server; let serverLog = '';
  let userId = null; let email = null; let token = null;
  const results = [];
  let setupError = null;

  try {
    if (await fetch(BASE + '/health').then(() => true, () => false)) {
      throw new Error(`something is already listening on ${BASE} — stop it first (see header)`);
    }
    server = spawn(process.execPath, ['-r', 'dotenv/config', 'server.js'], {
      cwd: REPO,
      env: stagingChildEnv(process.env, {
         PORT: String(PORT), DOTENV_CONFIG_PATH: '.env.staging',
        RE_DISABLE_CRON: 'true', SIGNUP_LIMIT_PER_IP_PER_HOUR: '1000', ADMIN_SECRET, NODE_ENV: 'development',
        // No receipt PDFs/emails for throwaway payments.
        RE_AUTO_RECEIPTS: 'false',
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
    if (!healthy) throw new Error('server did not become healthy');
    console.log(`server healthy on ${BASE} → ${new URL(stagingUrl).host}`);

    email = `e2e-race-${Date.now()}-${crypto.randomBytes(3).toString('hex')}@example.com`;
    const reg = ok(await api('POST', '/auth/register', {
      body: { email, password: 'Test1234!', full_name: 'Race Tester', company_name: 'Race Co', accepted_terms: true },
    }), 'register');
    await approveIfPending(api, ADMIN_SECRET, reg);   // migrations/134: a new workspace waits for approval
    token = reg.token;
    userId = reg.user?.id || JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).sub;
    const team = ok(await api('POST', '/re/settings/team', { token, body: { name: 'Race Workspace' } }), 'create workspace');
    if (team.token) token = team.token;
    const project = ok(await api('POST', '/re/projects', { token, body: { name: 'Race Estate' } }), 'create project');
    const projectId = project.id || project.project?.id;
    const customer = ok(await api('POST', '/re/customers', { token, body: { full_name: 'Race Buyer' } }), 'create customer');
    const customerId = customer.id || customer.customer?.id;
    console.log(`account ${email} (${userId}); ${ROUNDS} rounds of 2 × ₦${AMOUNT.toLocaleString('en-NG')} against a ₦2,000,000 balance\n`);

    for (let round = 1; round <= ROUNDS; round++) {
      const shape = round % 2 ? 'same installment' : 'one per installment';
      const unit = ok(await api('POST', '/re/units', {
        token, body: { project_id: projectId, unit_number: `RACE-${round}`, list_price: 2000000 },
      }), 'create unit');
      const reservation = ok(await api('POST', '/re/reservations', {
        token,
        body: {
          unit_id: unit.id || unit.unit?.id, customer_id: customerId,
          plan: { total_amount: 2000000, number_of_installments: 2, frequency: 'monthly', start_date: FUTURE_START },
        },
      }), 'create reservation');
      const reservationId = reservation.id || reservation.reservation?.id;
      const sched = ok(await api('GET', `/re/payments/schedule?limit=1000&reservation_id=${reservationId}`, { token }), 'read schedule');
      const rows = [...sched].sort((a, b) => a.installment_number - b.installment_number);
      if (rows.length !== 2) throw new Error(`round ${round}: expected 2 installments, got ${rows.length}`);
      const targets = shape === 'same installment' ? [rows[0].id, rows[0].id] : [rows[0].id, rows[1].id];

      // Both fired before either is awaited. Distinct idempotency keys: these
      // are two different submissions, not a retry of one.
      const responses = await Promise.all(targets.map((sid) => api('POST', `/re/payments/${sid}/record`, {
        token,
        headers: { 'X-Idempotency-Key': crypto.randomUUID() },
        body: { amount: AMOUNT, method: 'bank_transfer' },
      })));

      const ledger = ok(await api('GET', '/re/payments?limit=500', { token }), 'read payments');
      const list = Array.isArray(ledger) ? ledger : (ledger.payments || ledger.data || []);
      const ids = new Set(rows.map((r) => r.id));
      const paymentRows = list.filter((p) => ids.has(p.schedule_id));

      const statuses = responses.map((r) => r.status).sort();
      const rejected = responses.find((r) => r.status === 400);
      const problems = [];
      if (statuses.join(',') !== '201,400') problems.push(`statuses ${statuses.join(',')} (want one 201 and one 400)`);
      if (rejected && JSON.stringify(rejected.body) !== JSON.stringify(EXPECTED_400)) {
        problems.push(`400 body ${JSON.stringify(rejected.body)}`);
      }
      if (paymentRows.length !== 1) problems.push(`${paymentRows.length} payment rows on the reservation (want 1)`);
      results.push({ round, shape, ok: problems.length === 0, statuses, rows: paymentRows.length, problems, responses });
      console.log(`${problems.length ? 'FAIL' : 'PASS'}  round ${round} (${shape}): HTTP ${responses.map((r) => r.status).join(' + ')}; ${paymentRows.length} payment row(s)` +
        (problems.length ? `\n      ${problems.join('\n      ')}\n      responses: ${JSON.stringify(responses).slice(0, 800)}` : ''));
    }
  } catch (err) {
    setupError = err;
    console.log(`\nERROR: ${err.message}`);
  } finally {
    await quiesce({ base: BASE, adminSecret: ADMIN_SECRET });
    if (userId) {
      const del = await api('DELETE', `/admin/users/${userId}`, { admin: ADMIN_SECRET }).catch((e) => ({ status: 0, body: e.message }));
      const login = await api('POST', '/auth/login', { body: { email, password: 'Test1234!' } }).catch(() => ({ status: 0 }));
      console.log(`\nteardown: DELETE /api/admin/users/${userId} → HTTP ${del.status}; sign-in after → HTTP ${login.status}`);
      if (del.status < 200 || del.status >= 300) setupError = setupError || new Error('teardown failed — delete the account by hand');
    }
    if (server) { const gone = new Promise((r) => server.once('exit', r)); server.kill(); await Promise.race([gone, sleep(3000)]); }
    const failed = results.filter((r) => !r.ok).length;
    if (setupError || failed) console.log('\n-- server log (tail) --\n' + serverLog.slice(-2500));
    console.log(`\n${results.length - failed}/${results.length} rounds passed${setupError ? ' — run aborted' : ''}`);
    process.exit(setupError || failed || results.length !== ROUNDS ? 1 : 0);
  }
})();
