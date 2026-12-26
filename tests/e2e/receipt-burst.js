// tests/e2e/receipt-burst.js — many payments recorded at once, every one of
// them rendering a receipt PDF (the pdfAdapter pool under load).
//
//   BURST_N=30 npm run e2e:burst              pooled (the default)
//   BURST_N=30 PDF_POOL=false npm run e2e:burst   one Chromium per receipt (before)
//
// REQUIRES — like payment-race.js:
//   • .env.staging in the repo root pointing at the staging project. Refuses to
//     run against production or without the file.
//   • Port 4001 FREE. Starts its own server (cron off, one-off ADMIN_SECRET never
//     written to a file) and always tears it down.
//
// WHAT IT DOES
//   Registers one disposable account + workspace, creates N units and N
//   reservations (₦1,000,000, 2 installments), then fires N manual payments of
//   ₦500,000 — one per reservation — at the same moment. Each POST awaits
//   onPaymentRecorded, which renders the receipt, so N PDFs are requested at
//   once. Reports wall time, how many receipts were generated vs failed (and
//   why), and the PEAK resident memory of the server plus every Chromium it
//   started (tests/e2e/procTree.js, polled every 400ms).
//
//   Everything created is deleted: the account through the admin API, then the
//   database is queried directly and the script FAILS if any row for the
//   workspace remains or if the query itself errors; the receipt PDFs left in
//   Storage are removed and listed again.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { quiesce } = require('./support/quiesce'); // wait for background work before deleting (support/quiesce.js)
const { approveIfPending } = require('./support/signupApproval');
const { spawn } = require('child_process');
const { samplePeak, treeSnapshot } = require('./procTree');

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
const N = Math.max(1, Number(process.env.BURST_N) || 30);
const POOLED = process.env.PDF_POOL !== 'false';
const mb = (b) => `${(b / 1048576).toFixed(0)} MB`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const envPath = path.join(REPO, '.env.staging');
if (!fs.existsSync(envPath)) { console.error('REFUSING: .env.staging not found in the repo root.'); process.exit(2); }
const envText = fs.readFileSync(envPath, 'utf8');
const readVar = (k) => ((envText.match(new RegExp(`^${k}=(.*)$`, 'm')) || [])[1] || '').trim().replace(/^["']|["']$/g, '');
const stagingUrl = readVar('SUPABASE_URL');
const stagingKey = readVar('SUPABASE_SERVICE_ROLE_KEY');
if (!stagingUrl || stagingUrl.includes(PROD_REF)) { console.error(`REFUSING: .env.staging SUPABASE_URL is "${stagingUrl}" — not a staging project.`); process.exit(2); }
if (!stagingKey) { console.error('REFUSING: .env.staging has no SUPABASE_SERVICE_ROLE_KEY (needed for the teardown check).'); process.exit(2); }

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
  if (r.status >= 400) throw new Error(`${what} failed: HTTP ${r.status} ${JSON.stringify(r.body).slice(0, 400)}`);
  return r.body;
}
// A bounded fan-out for setup, so the one-IP rate limiter is not the thing measured.
async function inChunks(items, size, fn) {
  const out = [];
  for (let i = 0; i < items.length; i += size) out.push(...await Promise.all(items.slice(i, i + size).map(fn)));
  return out;
}

// The teardown check. Every query's error is thrown, never read as "no rows".
async function assertGone({ userId, orgId, email }) {
  const { createClient } = require('@supabase/supabase-js');
  const db = createClient(stagingUrl, stagingKey, { auth: { persistSession: false } });
  const problems = [];
  const count = async (label, q) => {
    const { count: c, error } = await q;
    if (error) throw new Error(`teardown check "${label}" could not run: ${error.message}`);
    if (c) problems.push(`${label}: ${c} row(s) remain`);
  };
  await count('users', db.from('users').select('id', { count: 'exact', head: true }).eq('id', userId));
  await count('users by email', db.from('users').select('id', { count: 'exact', head: true }).eq('email', email));
  if (orgId) {
    await count('teams', db.from('teams').select('id', { count: 'exact', head: true }).eq('id', orgId));
    for (const t of ['re_projects', 're_units', 're_customers', 're_reservations', 're_installment_plans',
      're_installment_schedule', 're_payments', 're_documents', 're_commissions', 're_notifications']) {
      await count(t, db.from(t).select('id', { count: 'exact', head: true }).eq('organization_id', orgId));
    }
  }
  return { db, problems };
}

(async () => {
  const ADMIN_SECRET = crypto.randomBytes(32).toString('hex');
  let server; let serverLog = ''; let sampler = null;
  let userId = null; let orgId = null; let email = null; let token = null;
  let result = null; let fatal = null;

  try {
    if (await fetch(BASE + '/health').then(() => true, () => false)) throw new Error(`something is already listening on ${BASE}`);
    server = spawn(process.execPath, ['-r', 'dotenv/config', 'server.js'], {
      cwd: REPO,
      env: stagingChildEnv(process.env, {
         PORT: String(PORT), DOTENV_CONFIG_PATH: '.env.staging', RE_DISABLE_CRON: 'true', SIGNUP_LIMIT_PER_IP_PER_HOUR: '1000',
        ADMIN_SECRET, NODE_ENV: 'development', RE_AUTO_RECEIPTS: 'true',
        // No notification may leave staging: the buyers below have no email or phone.
      }),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    server.stdout.on('data', (d) => { serverLog += d; });
    server.stderr.on('data', (d) => { serverLog += d; });
    let healthy = false;
    for (let i = 0; i < 40 && !healthy; i++) { await sleep(750); try { healthy = (await fetch(BASE + '/health')).ok; } catch { /* booting */ } }
    if (!healthy) throw new Error('server did not become healthy');
    console.log(`server healthy on ${BASE} → ${new URL(stagingUrl).host}   pool=${POOLED ? 'on' : 'OFF (PDF_POOL=false)'}  N=${N}`);

    email = `e2e-burst-${Date.now()}-${crypto.randomBytes(3).toString('hex')}@example.com`;
    const reg = ok(await api('POST', '/auth/register', {
      body: { email, password: 'Test1234!', full_name: 'Burst Tester', company_name: 'Burst Co', accepted_terms: true },
    }), 'register');
    await approveIfPending(api, ADMIN_SECRET, reg);   // migrations/134: a new workspace waits for approval
    token = reg.token;
    userId = reg.user?.id || JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).sub;
    const team = ok(await api('POST', '/re/settings/team', { token, body: { name: 'Burst Workspace' } }), 'create workspace');
    if (team.token) token = team.token;
    orgId = team.id || team.team?.id || team.organization_id || null;
    if (!orgId) {
      const me = ok(await api('GET', '/auth/me', { token }), 'read me');
      orgId = (me.workspaces || []).find((w) => w.current)?.id || me.workspaces?.[0]?.id || null;
    }
    if (!orgId) throw new Error('could not determine the workspace id — teardown could not verify it');

    const project = ok(await api('POST', '/re/projects', { token, body: { name: 'Burst Estate' } }), 'create project');
    const projectId = project.id || project.project?.id;
    const customer = ok(await api('POST', '/re/customers', { token, body: { full_name: 'Burst Buyer' } }), 'create customer');
    const customerId = customer.id || customer.customer?.id;

    const idx = Array.from({ length: N }, (_, i) => i + 1);
    const units = await inChunks(idx, 5, async (i) => {
      const u = ok(await api('POST', '/re/units', { token, body: { project_id: projectId, unit_number: `B-${i}`, list_price: 1000000 } }), 'create unit');
      return u.id || u.unit?.id;
    });
    const reservations = await inChunks(units, 5, async (unitId) => {
      const r = ok(await api('POST', '/re/reservations', {
        token, body: { unit_id: unitId, customer_id: customerId, plan: { total_amount: 1000000, number_of_installments: 2, frequency: 'monthly', start_date: FUTURE_START } },
      }), 'create reservation');
      return r.id || r.reservation?.id;
    });
    const firstInstallments = await inChunks(reservations, 5, async (rid) => {
      const rows = ok(await api('GET', `/re/payments/schedule?limit=1000&reservation_id=${rid}`, { token }), 'read schedule');
      return [...rows].sort((a, b) => a.installment_number - b.installment_number)[0].id;
    });
    console.log(`setup done: ${N} reservations; firing ${N} payments at once…`);

    const baseline = await treeSnapshot(server.pid);
    sampler = samplePeak(server.pid, 400);
    const t0 = Date.now();
    const responses = await Promise.all(firstInstallments.map(async (sid) => {
      const started = Date.now();
      const r = await api('POST', `/re/payments/${sid}/record`, {
        token, headers: { 'X-Idempotency-Key': crypto.randomUUID() }, body: { amount: 500000, method: 'bank_transfer' },
      });
      return { ...r, ms: Date.now() - started };
    }));
    const wall = Date.now() - t0;
    const afterBurst = await treeSnapshot(server.pid);
    const peak = await sampler.stop(); sampler = null;
    await sleep(3000);
    const settled = await treeSnapshot(server.pid);

    const created = responses.filter((r) => r.status === 201);
    const receiptStates = {};
    for (const r of created) {
      const s = String(r.body?.effects?.receipt || 'unknown').replace(/\(.*$/, '').slice(0, 90);
      receiptStates[s] = (receiptStates[s] || 0) + 1;
    }
    const lat = created.map((r) => r.ms).sort((a, b) => a - b);
    const pct = (p) => lat.length ? lat[Math.min(lat.length - 1, Math.floor(p * lat.length))] : null;

    // What the system actually holds, not just what the responses said.
    const docs = ok(await api('GET', '/re/documents?doc_type=receipt', { token }), 'list receipts');
    const stored = (Array.isArray(docs) ? docs : []).filter((d) => d.storage_path).length;

    result = {
      pool: POOLED ? 'on' : 'off', n: N, http: responses.reduce((m, r) => { m[r.status] = (m[r.status] || 0) + 1; return m; }, {}),
      wall_ms: wall, request_ms: { p50: pct(0.5), p90: pct(0.9), max: lat[lat.length - 1] ?? null },
      receipts: receiptStates, receipt_pdfs_stored: stored,
      memory: {
        idle_before: mb(baseline.bytes), peak: mb(peak.bytes), peak_processes: peak.count, peak_chromium: peak.chromium,
        right_after: `${mb(afterBurst.bytes)} / ${afterBurst.chromium} chromium`, three_s_later: `${mb(settled.bytes)} / ${settled.chromium} chromium`,
      },
    };
    console.log('\nRESULT ' + JSON.stringify(result, null, 1));

    // A receipt the request stopped waiting for is finished in the background (and asked for
    // again if the pool dropped it), so EVERY payment must end with its receipt stored. Waiting
    // for that is also what keeps the teardown from racing a late upload.
    const waitStart = Date.now();
    let eventually = stored;
    while (eventually < created.length && Date.now() - waitStart < 300_000) {
      await sleep(5000);
      const list = ok(await api('GET', '/re/documents?doc_type=receipt', { token }), 'list receipts (waiting)');
      eventually = (Array.isArray(list) ? list : []).filter((d) => d.storage_path).length;
    }
    console.log(`receipts stored in the end: ${eventually} of ${created.length} (waited ${Math.round((Date.now() - waitStart) / 1000)}s after the burst)`);
    if (eventually < created.length) throw new Error(`${created.length - eventually} receipt(s) were never generated`);
    await sleep(2000); // the last upload's document row settles
  } catch (err) {
    fatal = err;
    console.log(`\nERROR: ${err.message}`);
  } finally {
    if (sampler) await sampler.stop().catch(() => {});
    const diedEarly = server && server.exitCode !== null ? { code: server.exitCode } : null;
    let teardownError = null;
    try {
      if (userId) {
        await quiesce({ base: BASE, adminSecret: ADMIN_SECRET });
        // Storage first (the paths are under the workspace id), then the account.
        let removed = 0;
        if (orgId) {
          const { createClient } = require('@supabase/supabase-js');
          const db = createClient(stagingUrl, stagingKey, { auth: { persistSession: false } });
          const bucket = readVar('RE_DOCUMENTS_BUCKET') || 're-documents';
          const walk = async (prefix) => {
            const { data, error } = await db.storage.from(bucket).list(prefix, { limit: 1000 });
            if (error) throw new Error(`storage list "${prefix}" failed: ${error.message}`);
            const files = []; const dirs = [];
            for (const e of data || []) (e.id ? files : dirs).push(`${prefix}/${e.name}`);
            for (const d of dirs) files.push(...await walk(d));
            return files;
          };
          const files = await walk(orgId);
          if (files.length) {
            const { error } = await db.storage.from(bucket).remove(files);
            if (error) throw new Error(`storage remove failed: ${error.message}`);
            removed = files.length;
          }
          const left = await walk(orgId);
          if (left.length) throw new Error(`${left.length} stored file(s) remain under ${orgId}`);
        }
        const del = await api('DELETE', `/admin/users/${userId}`, { admin: ADMIN_SECRET });
        if (del.status < 200 || del.status >= 300) throw new Error(`DELETE /admin/users/${userId} → HTTP ${del.status} ${JSON.stringify(del.body).slice(0, 200)}`);
        const login = await api('POST', '/auth/login', { body: { email, password: 'Test1234!' } });
        const { problems } = await assertGone({ userId, orgId, email });
        if (login.status === 200) problems.push('sign-in still works after deletion');
        console.log(`teardown: removed ${removed} stored file(s); account deleted (HTTP ${del.status}); sign-in after → HTTP ${login.status}; leftover check: ${problems.length ? problems.join('; ') : 'nothing remains'}`);
        if (problems.length) throw new Error('teardown left data behind: ' + problems.join('; '));
      }
    } catch (err) { teardownError = err; console.log(`TEARDOWN FAILED: ${err.message}`); }

    if (server) { const gone = new Promise((r) => server.once('exit', r)); server.kill(); await Promise.race([gone, sleep(4000)]); }
    // A server that died mid-burst must be named, not guessed at from a client-side "fetch failed".
    const crashLines = serverLog.split('\n').filter((l) => /Unhandled rejection|Uncaught exception|FATAL|out of memory|Killed/i.test(l));
    if (crashLines.length) console.log('\n-- server crash signatures --\n' + crashLines.slice(0, 6).join('\n'));
    console.log(diedEarly ? `server had ALREADY EXITED (code ${diedEarly.code}) before teardown` : 'server was still running at teardown');
    if (fatal || teardownError) console.log('\n-- server log (tail) --\n' + serverLog.slice(-(Number(process.env.BURST_TAIL) || 2500)));
    else {
      const pdfLines = serverLog.split('\n').filter((l) => /\[pdf\]|receipt generation failed/i.test(l));
      if (pdfLines.length) console.log(`\n-- server log: ${pdfLines.length} pdf/receipt line(s) --\n` + [...new Set(pdfLines)].slice(0, 8).join('\n'));
    }
    process.exit(fatal || teardownError ? 1 : 0);
  }
})();
