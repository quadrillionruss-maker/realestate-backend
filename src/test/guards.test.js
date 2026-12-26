// guards.test.js — the guards that keep a developer's machine, a test and a script away from the
// PRODUCTION database. Written after the 2026-12-20 cron incident (reports/cron-incident-report.md,
// section 18, items 4–11).
//
//     npm run test:guards
//
// Offline, no database, no network. Every check that needs a process runs a CHILD in an empty
// temporary directory (so this repository's ./.env, which points at production, is never read) with
// src/test/support/cronProbe.js preloaded, which refuses every outgoing connection. This file
// forces a local SUPABASE_URL for itself (support/testEnv.js) and contains no project ref literal:
// both refs come from src/config/projectRefs.js, and the repository scan below fails if anyone
// writes one anywhere else.
require('./support/testEnv').apply();

const assert = require('assert');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const refs = require('../config/projectRefs');
const launchGuard = require('../config/launchGuard');
const stagingGuard = require('../config/stagingGuard');
const jobsState = require('../jobs/jobsState');
const buildInfo = require('../utils/buildInfo');
const testEnv = require('./support/testEnv');
const { writeRefusal, hostOf } = require('../../scripts/lib/writeGuard');

const ROOT = path.resolve(__dirname, '..', '..');
const PROBE = path.join(__dirname, 'support', 'cronProbe.js');
const SERVER = path.join(ROOT, 'server.js');
const ENV_JS = path.join(ROOT, 'src', 'config', 'env.js');
const RUN_TESTS = path.join(ROOT, 'scripts', 'run-tests.js');

const PROD_URL = `https://${refs.PRODUCTION_REF}.supabase.co`;
const STAGING_URL = `https://${refs.STAGING_REF}.supabase.co`;
const LOCAL_URL = 'http://127.0.0.1:9';

let passed = 0;
const failures = [];
async function test(name, fn) {
  try { await fn(); passed += 1; console.log(`  ok   ${name}`); } catch (err) {
    failures.push({ name, err });
    console.log(`  FAIL ${name}\n       ${String(err.message).split('\n').join('\n       ')}`);
  }
}
const section = (title) => console.log(`\n${title}`);

// ═══ Running children ═══════════════════════════════════════════════════════════════════════
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'archta-guards-test-'));
const FAKE_KEY = 'df5730e8398de01582d884020f9522a777190b5e3d4904a8bad5217687c47d9f';
const sys = () => ({ PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP });
const baseEnv = (extra = {}) => ({
  ...sys(), CRON_PROBE_BLOCK_NET: 'external', CRON_PROBE_STUB_CRON: '1',
  SUPABASE_SERVICE_ROLE_KEY: 'x'.repeat(40), JWT_SECRET: 'test-secret-at-least-thirty-two-characters-long',
  CREDENTIALS_ENCRYPTION_KEY: FAKE_KEY, NODE_ENV: 'development', RE_DISABLE_CRON: 'true', ...extra,
});

function run(args, { env, cwd = TMP, timeoutMs = 40000, until = null, settleMs = 300 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    let timedOut = false;
    let stopped = false;
    const timer = setTimeout(() => { timedOut = true; child.kill(); }, timeoutMs);
    const check = () => { if (until && !stopped && until.test(out + err)) { stopped = true; setTimeout(() => child.kill(), settleMs); } };
    child.stdout.on('data', (d) => { out += d; check(); });
    child.stderr.on('data', (d) => { err += d; check(); });
    child.on('error', (e) => { err += String(e); clearTimeout(timer); resolve({ code: null, out, err, timedOut }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, out, err, timedOut, stopped }); });
  });
}
const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  s.on('error', reject);
});
function marker(out, tag) {
  const line = out.split('\n').find((l) => l.startsWith(`@@${tag} `));
  return line ? JSON.parse(line.slice(tag.length + 3)) : null;
}
const connections = (out) => out.split('\n').filter((l) => l.startsWith('@@EV ')).map((l) => JSON.parse(l.slice(5))).filter((e) => e.kind === 'net.connect');

// A faked clock: every date-dependent check passes this instant, never new Date().
const NOW = new Date('2026-12-20T10:00:00Z');        // 11:00 in Lagos, 2026-12-20
const LATE_NOW = new Date('2026-12-20T23:30:00Z');   // 00:30 on 2026-12-21 in Lagos

(async () => {
  try {
    // ═══ 1. The one place the project refs are written (item 7) ═════════════════════════════
    section('1. The production and staging project refs are written once (src/config/projectRefs.js)');

    await test('the two refs are different, look like Supabase project refs, and the staging ref is never read as production', () => {
      assert.match(refs.PRODUCTION_REF, /^[a-z0-9]{20}$/);
      assert.match(refs.STAGING_REF, /^[a-z0-9]{20}$/);
      assert.notStrictEqual(refs.PRODUCTION_REF, refs.STAGING_REF);
      assert.strictEqual(refs.isProductionUrl(STAGING_URL), false);
      assert.strictEqual(refs.isStagingUrl(PROD_URL), false);
    });
    await test('isProductionUrl / isStagingUrl read every way a URL is written, case ignored, and nothing else', () => {
      for (const u of [PROD_URL, `${PROD_URL}/rest/v1/`, PROD_URL.toUpperCase(), `postgresql://postgres:pw@db.${refs.PRODUCTION_REF}.supabase.co:5432/postgres`]) assert.strictEqual(refs.isProductionUrl(u), true, u);
      for (const u of [STAGING_URL, LOCAL_URL, 'http://localhost:54321', '', undefined, null, 0]) assert.strictEqual(refs.isProductionUrl(u), false, String(u));
      assert.strictEqual(refs.isStagingUrl(STAGING_URL.toUpperCase()), true);
      assert.strictEqual(refs.isStagingUrl(LOCAL_URL), false);
    });
    await test('stagingUrlProblem: a missing URL or the production one is a problem; a staging or local one is not', () => {
      assert.match(refs.stagingUrlProblem(''), /no SUPABASE_URL/);
      assert.match(refs.stagingUrlProblem(PROD_URL), /PRODUCTION project/);
      assert.strictEqual(refs.stagingUrlProblem(STAGING_URL), null);
      assert.strictEqual(refs.stagingUrlProblem(LOCAL_URL), null);
    });
    await test('productionEscapePattern catches the production API host, Render and the production Supabase ref (and Vercel only when asked)', () => {
      const p = refs.productionEscapePattern();
      for (const u of ['http://localhost:4000/api', 'https://x.onrender.com/api', PROD_URL]) assert.ok(p.test(u), u);
      assert.ok(!p.test('https://x.vercel.app/'));
      assert.ok(refs.productionEscapePattern({ vercel: true }).test('https://x.vercel.app/'));
      assert.ok(!p.test('http://localhost:4001/api'));
    });

    const SKIP_DIRS = new Set(['node_modules', '.git', 'test-results', 'reports', 'playwright-report', '.claude']);
    const ALLOWED_LITERAL = new Set(['src/config/projectRefs.js', 'frontend/vercel.json']);
    const scanFiles = [];
    (function walk(dir) {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) walk(path.join(dir, e.name)); continue; }
        if (/^\.env/.test(e.name)) continue;                           // the real env files hold the URL; never read here
        if (!/\.(js|json|html|css|md|sql|yml|yaml|txt|cjs|mjs)$/i.test(e.name)) continue;
        scanFiles.push(path.join(dir, e.name));
      }
    }(ROOT));

    await test('no file in the repository writes either project ref as a literal, except projectRefs.js and frontend/vercel.json', () => {
      const offenders = [];
      for (const file of scanFiles) {
        const rel = path.relative(ROOT, file).replace(/\\/g, '/');
        if (ALLOWED_LITERAL.has(rel)) continue;
        if (fs.statSync(file).size > 6 * 1024 * 1024) continue;
        const text = fs.readFileSync(file, 'utf8').toLowerCase();
        for (const ref of [refs.PRODUCTION_REF, refs.STAGING_REF]) if (text.includes(ref)) offenders.push(`${rel} (${ref === refs.PRODUCTION_REF ? 'production' : 'staging'} ref)`);
      }
      assert.deepStrictEqual(offenders, [], 'use require(.../src/config/projectRefs) instead of writing the ref, so there is one copy to change');
      assert.ok(scanFiles.length > 100, 'the scan found suspiciously few files');
    });
    await test('...the scan is not vacuous: it does find the ref in the two files that are allowed to hold it', () => {
      for (const rel of ALLOWED_LITERAL) assert.ok(fs.readFileSync(path.join(ROOT, rel), 'utf8').toLowerCase().includes(refs.PRODUCTION_REF), rel);
    });
    await test('frontend/vercel.json (static, cannot require anything) names exactly the production Supabase origin in connect-src', () => {
      const vercel = fs.readFileSync(path.join(ROOT, 'frontend', 'vercel.json'), 'utf8');
      const hosts = [...new Set((vercel.match(/https:\/\/[a-z0-9]+\.supabase\.co/gi) || []).map((h) => h.toLowerCase()))];
      assert.deepStrictEqual(hosts, [PROD_URL]);
    });

    // ═══ 2. npm start refuses production on a developer machine (item 4) ════════════════════
    section('2. `npm start` / `node server.js` refuse the production database off a recognised host (config/launchGuard.js)');

    await test('production URL, no host marker, no override: refused, and the message says how to get staging and how to override', () => {
      const r = launchGuard.launchRefusal({ supabaseUrl: PROD_URL, vars: {} });
      assert.strictEqual(r.code, 'local-production');
      assert.match(r.message, /refusing to start/);
      assert.match(r.message, /DOTENV_CONFIG_PATH=\.env\.staging/);
      assert.match(r.message, /RE_ALLOW_LOCAL_PRODUCTION=true/);
      assert.doesNotMatch(r.message, new RegExp(refs.PRODUCTION_REF), 'the message must not repeat the project ref');
    });
    await test('a non-production URL is never refused, whatever else is set (staging, local, missing)', () => {
      for (const supabaseUrl of [STAGING_URL, LOCAL_URL, '', undefined]) assert.strictEqual(launchGuard.launchRefusal({ supabaseUrl, vars: {} }), null, String(supabaseUrl));
    });
    await test('Render is the recognised production host: RENDER=true or any non-empty RENDER_SERVICE_ID lets production start, without a warning', () => {
      for (const vars of [{ RENDER: 'true' }, { RENDER: 'TRUE' }, { RENDER_SERVICE_ID: 'srv-abc123' }, { RENDER_SERVICE_ID: 'x', RENDER: 'false' }]) {
        assert.strictEqual(launchGuard.launchRefusal({ supabaseUrl: PROD_URL, vars }), null, JSON.stringify(vars));
        assert.strictEqual(launchGuard.localProductionWarning({ supabaseUrl: PROD_URL, vars: { ...vars, RE_ALLOW_LOCAL_PRODUCTION: 'true' } }), null);
      }
    });
    await test('lookalikes are NOT a production host: RENDER=false/1/yes, an empty or blank RENDER_SERVICE_ID, NODE_ENV=production, a PORT', () => {
      for (const vars of [{ RENDER: 'false' }, { RENDER: '1' }, { RENDER: 'yes' }, { RENDER: '' }, { RENDER_SERVICE_ID: '' }, { RENDER_SERVICE_ID: '   ' }, { NODE_ENV: 'production' }, { PORT: '10000' }, { RENDER_EXTERNAL_URL: 'https://x.onrender.com' }]) {
        assert.strictEqual(launchGuard.isRecognisedProductionHost(vars), false, JSON.stringify(vars));
        assert.ok(launchGuard.launchRefusal({ supabaseUrl: PROD_URL, vars }), JSON.stringify(vars));
      }
    });
    await test('RE_ALLOW_LOCAL_PRODUCTION: only the word "true", any case, with whitespace tolerated, allows it; 1, yes, on, false, a typo and empty do not (it fails closed)', () => {
      for (const v of ['true', 'TRUE', 'True', ' true ']) {
        assert.strictEqual(launchGuard.launchRefusal({ supabaseUrl: PROD_URL, vars: { RE_ALLOW_LOCAL_PRODUCTION: v } }), null, JSON.stringify(v));
      }
      for (const v of ['1', 'yes', 'YES', 'on', 'false', '0', '', ' ', 'tru', 'truee', 'enabled', undefined, null]) {
        assert.ok(launchGuard.launchRefusal({ supabaseUrl: PROD_URL, vars: { RE_ALLOW_LOCAL_PRODUCTION: v } }), JSON.stringify(v));
      }
    });
    await test('when the override is used, the process says so loudly; on any other database there is nothing to say', () => {
      assert.match(launchGuard.localProductionWarning({ supabaseUrl: PROD_URL, vars: { RE_ALLOW_LOCAL_PRODUCTION: 'true' } }), /RE_ALLOW_LOCAL_PRODUCTION=true.*PRODUCTION/);
      assert.strictEqual(launchGuard.localProductionWarning({ supabaseUrl: STAGING_URL, vars: { RE_ALLOW_LOCAL_PRODUCTION: 'true' } }), null);
      assert.strictEqual(launchGuard.localProductionWarning({ supabaseUrl: PROD_URL, vars: {} }), null);
    });

    // A real boot. The probe refuses any non-loopback connection, so even a wrong answer cannot reach the database.
    const bootServer = async (extra, until) => {
      const port = await freePort();
      const r = await run(['-r', PROBE, SERVER], {
        until, timeoutMs: 40000,
        env: baseEnv({ PORT: String(port), ...extra }),
      });
      return { ...r, port };
    };

    await test('node server.js with the production URL, in an empty directory, off Render: exits 1 with "refusing to start", and never listens or connects', async () => {
      const r = await bootServer({ SUPABASE_URL: PROD_URL });
      assert.strictEqual(r.timedOut, false, 'the server kept running');
      assert.strictEqual(r.code, 1, (r.out + r.err).slice(-500));
      assert.match(r.err, /\[server\] \s*refusing to start/);
      assert.doesNotMatch(r.out, /Health:/, 'the server got as far as listening');
      assert.deepStrictEqual(connections(r.out), []);
      assert.doesNotMatch(r.out + r.err, new RegExp(refs.PRODUCTION_REF), 'the project ref was printed');
    });
    await test('...the same with a ./.env beside the process that names production (the real situation on the owner\'s machine)', async () => {
      const dir = path.join(TMP, 'dotenv-prod');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, '.env'), [`SUPABASE_URL=${PROD_URL}`, `SUPABASE_SERVICE_ROLE_KEY=${'x'.repeat(40)}`, 'JWT_SECRET=test-secret-at-least-thirty-two-characters-long', 'NODE_ENV=development', ''].join('\n'));
      const port = await freePort();
      const r = await run(['-r', PROBE, SERVER], { cwd: dir, env: { ...sys(), CRON_PROBE_BLOCK_NET: 'external', CRON_PROBE_STUB_CRON: '1', CREDENTIALS_ENCRYPTION_KEY: FAKE_KEY, PORT: String(port) } });
      assert.strictEqual(r.code, 1, (r.out + r.err).slice(-500));
      assert.match(r.err, /refusing to start/);
      assert.doesNotMatch(r.out, /Health:/);
    });
    await test('with RENDER=true the same configuration boots (the deployed server is unaffected), with no warning', async () => {
      const r = await bootServer({ SUPABASE_URL: PROD_URL, RENDER: 'true' }, /Health:/);
      assert.match(r.out, /Health:/, (r.out + r.err).slice(-500));
      assert.doesNotMatch(r.err, /RE_ALLOW_LOCAL_PRODUCTION/);
      assert.doesNotMatch(r.err, /refusing to start/);
    });
    await test('with RE_ALLOW_LOCAL_PRODUCTION=true it boots and prints a warning; with =1 it still refuses', async () => {
      const ok = await bootServer({ SUPABASE_URL: PROD_URL, RE_ALLOW_LOCAL_PRODUCTION: 'true' }, /Health:/);
      assert.match(ok.out, /Health:/, (ok.out + ok.err).slice(-500));
      assert.match(ok.err, /WARNING: RE_ALLOW_LOCAL_PRODUCTION=true/);
      const no = await bootServer({ SUPABASE_URL: PROD_URL, RE_ALLOW_LOCAL_PRODUCTION: '1' });
      assert.strictEqual(no.code, 1);
      assert.match(no.err, /refusing to start/);
    });
    await test('a local or staging database boots with no override and no warning', async () => {
      for (const SUPABASE_URL of [LOCAL_URL, STAGING_URL]) {
        const r = await bootServer({ SUPABASE_URL }, /Health:/);
        assert.match(r.out, /Health:/, (r.out + r.err).slice(-500));
        assert.doesNotMatch(r.err, /RE_ALLOW_LOCAL_PRODUCTION|refusing/);
      }
    });
    await test('server.js puts the launch check before anything that listens or schedules (source order)', () => {
      const src = fs.readFileSync(SERVER, 'utf8');
      const guardAt = src.indexOf('launchGuard.launchRefusal');
      for (const later of ['.listen(', 'jobs.start(', "require('./src/routes", 'express()']) {
        const at = src.indexOf(later);
        if (at !== -1) assert.ok(guardAt < at, `${later} comes before the launch check`);
      }
      assert.ok(guardAt > 0);
    });
    await test('.env.example documents RE_ALLOW_LOCAL_PRODUCTION (unset, only "true" grants it) and ships RE_DISABLE_CRON=true', () => {
      const text = fs.readFileSync(path.join(ROOT, '.env.example'), 'utf8');
      assert.match(text, /^RE_ALLOW_LOCAL_PRODUCTION=\s*$/m, 'the override must be unset in the example');
      assert.match(text, /^RE_DISABLE_CRON=true\s*$/m, 'a copy of the example must not schedule the jobs');
      assert.match(text, /only the word\s*#?\s*true/i);
    });
    await test('.env.staging.example exists, holds no real value, and defaults RE_DISABLE_CRON=true and PORT=4001', () => {
      const text = fs.readFileSync(path.join(ROOT, '.env.staging.example'), 'utf8');
      assert.match(text, /^RE_DISABLE_CRON=true\s*$/m);
      assert.match(text, /^PORT=4001\s*$/m);
      assert.ok(!text.toLowerCase().includes(refs.PRODUCTION_REF) && !text.toLowerCase().includes(refs.STAGING_REF), 'a project ref in an example file');
      assert.doesNotMatch(text, /^(HEALTHCHECK_PING_URL|ADMIN_NOTIFY_EMAIL)=\S/m);
      assert.doesNotMatch(text, /eyJ[A-Za-z0-9_-]{20,}|sk_(live|test)_|re_[A-Za-z0-9]{20,}/, 'something that looks like a real key');
    });

    // ═══ 3. A staging process carries nothing of production's (item 6) ═════════════════════
    section('3. A staging process does not inherit production variables, and pings and alert emails are off (config/stagingGuard.js)');

    const stagingVars = (extra = {}) => ({
      SUPABASE_URL: STAGING_URL, CREDENTIALS_ENCRYPTION_KEY: 'prod-key', VAPID_PUBLIC_KEY: 'v', VAPID_PRIVATE_KEY: 'w',
      HEALTHCHECK_PING_URL: 'https://hc.example/ping', ADMIN_NOTIFY_EMAIL: 'ops@example.com',
      RESEND_API_KEY: 'r', OPENAI_API_KEY: 'o', PAYSTACK_SECRET_KEY: 'p', TERMII_API_KEY: 't', WHATSAPP_APP_SECRET: 'w', PATH: '/bin', ...extra,
    });

    await test('on a non-staging database (production, local, none) nothing is touched', () => {
      for (const SUPABASE_URL of [PROD_URL, LOCAL_URL, undefined]) {
        const vars = stagingVars({ SUPABASE_URL });
        const before = JSON.stringify(vars);
        const r = stagingGuard.isolateStaging(vars, {});
        assert.strictEqual(r.staging, false);
        assert.strictEqual(JSON.stringify(vars), before);
        assert.deepStrictEqual(r.warnings, []);
      }
    });
    await test('on staging every production-only name that did not come from the staging file is removed, and PATH and the rest are kept', () => {
      const vars = stagingVars();
      const r = stagingGuard.isolateStaging(vars, {});
      assert.strictEqual(r.staging, true);
      assert.deepStrictEqual(Object.keys(vars).sort(), ['PATH', 'SUPABASE_URL']);
      assert.deepStrictEqual(r.removed.sort(), ['CREDENTIALS_ENCRYPTION_KEY', 'OPENAI_API_KEY', 'PAYSTACK_SECRET_KEY', 'RESEND_API_KEY', 'TERMII_API_KEY', 'VAPID_PRIVATE_KEY', 'VAPID_PUBLIC_KEY', 'WHATSAPP_APP_SECRET']);
    });
    await test('HEALTHCHECK_PING_URL and ADMIN_NOTIFY_EMAIL are ALWAYS dropped, even when the staging file defines them, with a loud warning naming both', () => {
      const vars = stagingVars();
      const r = stagingGuard.isolateStaging(vars, { HEALTHCHECK_PING_URL: 'https://hc.example/ping', ADMIN_NOTIFY_EMAIL: 'ops@example.com' });
      assert.ok(!('HEALTHCHECK_PING_URL' in vars) && !('ADMIN_NOTIFY_EMAIL' in vars));
      assert.deepStrictEqual(r.disabled.sort(), ['ADMIN_NOTIFY_EMAIL', 'HEALTHCHECK_PING_URL']);
      assert.match(r.warnings[0], /^WARNING: .*STAGING database.*ADMIN_NOTIFY_EMAIL and HEALTHCHECK_PING_URL were set/);
    });
    await test('a name that is not set draws no warning (nothing to disable)', () => {
      const vars = { SUPABASE_URL: STAGING_URL, PATH: '/bin' };
      const r = stagingGuard.isolateStaging(vars, {});
      assert.deepStrictEqual(r.warnings, []);
      assert.deepStrictEqual(r.disabled, []);
    });
    await test('a provider key the staging FILE defines is kept, and the file\'s value wins over a different one in the shell', () => {
      const vars = stagingVars({ PAYSTACK_SECRET_KEY: 'from-shell' });
      const r = stagingGuard.isolateStaging(vars, { PAYSTACK_SECRET_KEY: 'from-file', OPENAI_API_KEY: 'o' });
      assert.strictEqual(vars.PAYSTACK_SECRET_KEY, 'from-file');
      assert.strictEqual(vars.OPENAI_API_KEY, 'o');
      assert.deepStrictEqual(r.replaced, ['PAYSTACK_SECRET_KEY']);
      assert.ok(!('RESEND_API_KEY' in vars));
    });
    await test('RE_STAGING_OWN_ENV lets a harness keep a value it passed on purpose (including a deliberately blank one), but never the two pings', () => {
      const vars = stagingVars({ RESEND_API_KEY: '', RE_STAGING_OWN_ENV: 'RESEND_API_KEY,HEALTHCHECK_PING_URL' });
      stagingGuard.isolateStaging(vars, { RESEND_API_KEY: 'file-value' });
      assert.strictEqual(vars.RESEND_API_KEY, '', 'a harness that blanks a key must keep it blank');
      assert.ok(!('HEALTHCHECK_PING_URL' in vars), 'RE_STAGING_OWN_ENV cannot bring a ping back');
    });
    await test('no warning, result or message contains a VALUE: only names', () => {
      const vars = stagingVars({ CREDENTIALS_ENCRYPTION_KEY: 'SECRET-VALUE-1', HEALTHCHECK_PING_URL: 'https://hc.example/SECRET-VALUE-2', ADMIN_NOTIFY_EMAIL: 'SECRET-VALUE-3@example.com' });
      const r = stagingGuard.isolateStaging(vars, {});
      assert.doesNotMatch(JSON.stringify(r), /SECRET-VALUE/);
    });
    await test('stagingChildEnv strips every production-only name from a harness\'s child env, applies its overrides and declares production-only overrides as own', () => {
      const base = { PATH: '/bin', RESEND_API_KEY: 'r', HEALTHCHECK_PING_URL: 'h', PAYSTACK_SECRET_KEY: 'p', KEEP: '1' };
      const plain = stagingGuard.stagingChildEnv(base, { PORT: '4001' });
      // RE_ENFORCE_MIGRATION_GATE is the one default: a staging test server refuses a database that is behind.
      assert.deepStrictEqual(plain, { PATH: '/bin', KEEP: '1', RE_ENFORCE_MIGRATION_GATE: 'true', PORT: '4001' });
      assert.strictEqual(stagingGuard.stagingChildEnv(base, { RE_ENFORCE_MIGRATION_GATE: 'false' }).RE_ENFORCE_MIGRATION_GATE, 'false', 'a launcher can say otherwise');
      const own = stagingGuard.stagingChildEnv(base, { PORT: '4001', RESEND_API_KEY: '' });
      assert.strictEqual(own.RESEND_API_KEY, '');
      assert.strictEqual(own.RE_STAGING_OWN_ENV, 'RESEND_API_KEY');
      assert.ok(!('HEALTHCHECK_PING_URL' in own) && !('PAYSTACK_SECRET_KEY' in own));
      assert.ok(!('RE_STAGING_OWN_ENV' in { ...stagingGuard.stagingChildEnv({ ...base, RE_STAGING_OWN_ENV: 'PAYSTACK_SECRET_KEY' }, {}) }), 'an inherited declaration must not survive');
      assert.deepStrictEqual(Object.keys(base).sort(), ['HEALTHCHECK_PING_URL', 'KEEP', 'PATH', 'PAYSTACK_SECRET_KEY', 'RESEND_API_KEY'], 'the base env must not be mutated');
    });

    const readEnv = (extra) => run(['-r', PROBE, '-e', `
      const env = require(${JSON.stringify(ENV_JS)});
      process.stdout.write('@@ENV ' + JSON.stringify({
        ping: env.alerts.pingUrl, notify: env.adminNotifyEmail, isolation: env.stagingIsolation,
        leftovers: ['HEALTHCHECK_PING_URL', 'ADMIN_NOTIFY_EMAIL', 'RESEND_API_KEY', 'OPENAI_API_KEY', 'CREDENTIALS_ENCRYPTION_KEY'].filter((n) => process.env[n]),
      }) + '\\n');`], { env: baseEnv({ ...extra }) });

    await test('env.js in a real staging process: pings and the alert address are empty, a loud warning goes to stderr, and the shell\'s provider keys are gone', async () => {
      const r = await readEnv({ SUPABASE_URL: STAGING_URL, HEALTHCHECK_PING_URL: 'https://hc.example/ping', ADMIN_NOTIFY_EMAIL: 'ops@example.com', RESEND_API_KEY: 'shell-resend', OPENAI_API_KEY: 'shell-openai' });
      const m = marker(r.out, 'ENV');
      assert.ok(m, (r.out + r.err).slice(-500));
      assert.strictEqual(m.ping, '');
      assert.strictEqual(m.notify, '');
      assert.deepStrictEqual(m.leftovers, []);
      assert.strictEqual(m.isolation.staging, true);
      assert.deepStrictEqual(m.isolation.pings_and_alert_emails_disabled.sort(), ['ADMIN_NOTIFY_EMAIL', 'HEALTHCHECK_PING_URL']);
      assert.match(r.err, /\[env\] WARNING: .*STAGING database.*ADMIN_NOTIFY_EMAIL and HEALTHCHECK_PING_URL were set/);
      assert.doesNotMatch(r.out + r.err, /hc\.example|ops@example|shell-resend|shell-openai/, 'a value was printed');
    });
    await test('env.js on a local database keeps what it is given (the isolation is staging-only) and says nothing', async () => {
      const r = await readEnv({ SUPABASE_URL: LOCAL_URL, HEALTHCHECK_PING_URL: 'https://hc.example/ping', ADMIN_NOTIFY_EMAIL: 'ops@example.com' });
      const m = marker(r.out, 'ENV');
      assert.strictEqual(m.ping, 'https://hc.example/ping');
      assert.strictEqual(m.notify, 'ops@example.com');
      assert.strictEqual(m.isolation.staging, false);
      assert.doesNotMatch(r.err, /STAGING/);
    });
    await test('a staging FILE (DOTENV_CONFIG_PATH) that defines a provider key keeps it, and one that defines a ping loses it', async () => {
      const dir = path.join(TMP, 'staging-file');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'staging.env'), [`SUPABASE_URL=${STAGING_URL}`, 'OPENAI_API_KEY=from-staging-file', 'HEALTHCHECK_PING_URL=https://hc.example/from-file', ''].join('\n'));
      const r = await run(['-r', PROBE, '-e', `const env = require(${JSON.stringify(ENV_JS)});
        process.stdout.write('@@ENV ' + JSON.stringify({ openai: Boolean(process.env.OPENAI_API_KEY), ping: env.alerts.pingUrl }) + '\\n');`],
      { cwd: dir, env: { ...sys(), DOTENV_CONFIG_PATH: 'staging.env', CRON_PROBE_BLOCK_NET: 'all', SUPABASE_SERVICE_ROLE_KEY: 'x'.repeat(40), JWT_SECRET: 'test-secret-at-least-thirty-two-characters-long', CREDENTIALS_ENCRYPTION_KEY: FAKE_KEY, NODE_ENV: 'development' } });
      const m = marker(r.out, 'ENV');
      assert.deepStrictEqual(m, { openai: true, ping: '' });
    });
    await test('platformAlerts reads the removed values: with no ping URL and no address it neither fetches nor emails (the alert channel is off, not erroring)', () => {
      const src = fs.readFileSync(path.join(ROOT, 'src', 'services', 'platformAlerts.js'), 'utf8');
      assert.match(src, /if \(!env\.adminNotifyEmail\) return 'ADMIN_NOTIFY_EMAIL is not set/);
    });

    // ═══ 4. Scripts that write (item 5) ═════════════════════════════════════════════════════
    section('4. Scripts that write refuse production off a recognised host, and need a dated confirmation (scripts/lib/writeGuard.js)');

    const WG = { script: 'regenerate:payment-stress', what: 'Payment Stress snapshots', confirmVar: 'RE_REGEN_CONFIRM' };
    const lagosDay = '2026-12-20';

    await test('production off a recognised host: refused outright, and a correct confirmation is NOT enough on its own', () => {
      const host = hostOf(PROD_URL);
      const r = writeRefusal({ ...WG, supabaseUrl: PROD_URL, vars: { RE_REGEN_CONFIRM: `${host}:${lagosDay}` }, now: NOW });
      assert.match(r, /refusing/);
      assert.match(r, /RE_ALLOW_LOCAL_PRODUCTION=true/);
    });
    await test('production with the override AND the right confirmation: allowed; with only the override the confirmation is still demanded', () => {
      const host = hostOf(PROD_URL);
      assert.strictEqual(writeRefusal({ ...WG, supabaseUrl: PROD_URL, vars: { RE_ALLOW_LOCAL_PRODUCTION: 'true', RE_REGEN_CONFIRM: `${host}:${lagosDay}` }, now: NOW }), null);
      assert.match(writeRefusal({ ...WG, supabaseUrl: PROD_URL, vars: { RE_ALLOW_LOCAL_PRODUCTION: 'true' }, now: NOW }), /RE_REGEN_CONFIRM=/);
    });
    await test('on a recognised host (Render) the production override is not needed, the confirmation still is', () => {
      const host = hostOf(PROD_URL);
      assert.match(writeRefusal({ ...WG, supabaseUrl: PROD_URL, vars: { RENDER: 'true' }, now: NOW }), /RE_REGEN_CONFIRM=/);
      assert.strictEqual(writeRefusal({ ...WG, supabaseUrl: PROD_URL, vars: { RENDER: 'true', RE_REGEN_CONFIRM: `${host}:${lagosDay}` }, now: NOW }), null);
    });
    await test('staging/local: needs the confirmation `<host>:<Lagos date>`; a wrong host, a wrong or stale date, or nothing is refused and the message gives the exact command', () => {
      const host = hostOf(STAGING_URL);
      const ok = writeRefusal({ ...WG, supabaseUrl: STAGING_URL, vars: { RE_REGEN_CONFIRM: `${host}:${lagosDay}` }, now: NOW });
      assert.strictEqual(ok, null);
      for (const bad of [undefined, '', host, `${host}:2026-12-19`, `${host}:2026-12-21`, `other.supabase.co:${lagosDay}`, `${host}:${lagosDay} `, 'true']) {
        const r = writeRefusal({ ...WG, supabaseUrl: STAGING_URL, vars: { RE_REGEN_CONFIRM: bad }, now: NOW });
        assert.match(r, new RegExp(`RE_REGEN_CONFIRM=${host.replace(/\./g, '\\.')}:${lagosDay}`), JSON.stringify(bad));
      }
    });
    await test('the date is the LAGOS date: 23:30 UTC on the 20th is already the 21st in Lagos (faked clock)', () => {
      const host = hostOf(STAGING_URL);
      assert.strictEqual(writeRefusal({ ...WG, supabaseUrl: STAGING_URL, vars: { RE_REGEN_CONFIRM: `${host}:2026-12-21` }, now: LATE_NOW }), null);
      assert.ok(writeRefusal({ ...WG, supabaseUrl: STAGING_URL, vars: { RE_REGEN_CONFIRM: `${host}:2026-12-20` }, now: LATE_NOW }));
    });
    await test('a missing SUPABASE_URL is refused (no confirmation can name a host that is not there) and never throws', () => {
      for (const supabaseUrl of [undefined, '', null]) assert.ok(writeRefusal({ ...WG, supabaseUrl, vars: {}, now: NOW }));
    });

    const SCRIPTS = [
      { file: 'scripts/backfill-credit-scores.js', confirmVar: 'RE_BACKFILL_CONFIRM', script: 'backfill:credit-scores' },
      { file: 'scripts/regenerate-payment-stress.js', confirmVar: 'RE_REGEN_CONFIRM', script: 'regenerate:payment-stress' },
    ];
    for (const s of SCRIPTS) {
      await test(`${s.file}: against the production URL, off Render, it refuses, exits 1, and connects nowhere (even with the confirmation set)`, async () => {
        const host = hostOf(PROD_URL);
        for (const extra of [{}, { [s.confirmVar]: `${host}:${lagosDay}` }, { [s.confirmVar]: `${host}:${new Date().toISOString().slice(0, 10)}` }]) {
          const r = await run(['-r', PROBE, path.join(ROOT, s.file)], { env: baseEnv({ SUPABASE_URL: PROD_URL, CRON_PROBE_BLOCK_NET: 'all', ...extra }) });
          assert.strictEqual(r.timedOut, false);
          assert.strictEqual(r.code, 1, (r.out + r.err).slice(-400));
          assert.match(r.err, /refusing/);
          assert.deepStrictEqual(connections(r.out), []);
          assert.doesNotMatch(r.out + r.err, /loading every buyer|snapshot|recomput/i, 'the script did work before refusing');
        }
      });
      await test(`${s.file}: against staging without the confirmation it refuses and prints the exact command to confirm`, async () => {
        const r = await run(['-r', PROBE, path.join(ROOT, s.file)], { env: baseEnv({ SUPABASE_URL: STAGING_URL, CRON_PROBE_BLOCK_NET: 'all' }) });
        assert.strictEqual(r.code, 1, (r.out + r.err).slice(-400));
        assert.match(r.err, new RegExp(`${s.confirmVar}=${hostOf(STAGING_URL).replace(/\./g, '\\.')}:\\d{4}-\\d{2}-\\d{2}`));
        assert.deepStrictEqual(connections(r.out), []);
      });
      await test(`${s.file}: the gate is the FIRST thing main() does (before any query)`, () => {
        const src = fs.readFileSync(path.join(ROOT, s.file), 'utf8');
        const main = src.slice(src.indexOf('async function main()'));
        const gateAt = main.indexOf('guardWrites(');
        assert.ok(gateAt > 0, 'no guardWrites call in main()');
        for (const call of ['supabaseAdmin', 'fetch(', '.from(']) {
          const at = main.indexOf(call);
          if (at !== -1) assert.ok(gateAt < at, `${call} is used before the gate`);
        }
        assert.ok(main.includes(`'${s.confirmVar}'`));
      });
    }

    await test('EVERY script under scripts/ that can write is gated or on the short list of reviewed exceptions (a new script cannot slip in unguarded)', () => {
      // Reviewed exceptions, each with the reason it needs no write gate.
      const REVIEWED = {
        'scripts/run-tests.js': 'runs the offline unit suites; forces a local SUPABASE_URL and refuses a production one (section 6)',
        'scripts/make-token.js': 'signs a JWT with JWT_SECRET and prints it; reads env but never opens a database connection or writes a row',
        'scripts/append-only-verify.js': 'refuses to run unless .env.staging names a non-production project; tears its own test rows down (staging only)',
        'scripts/site/demo.js': 'staging only: starts its own server on 4001 from .env.staging and blocks every production host in the browser',
        'scripts/lib/writeGuard.js': 'the gate itself',
      };
      const jsFiles = [];
      (function walk(dir) {
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, e.name);
          if (e.isDirectory()) { if (e.name !== 'one-off') walk(full); continue; }   // one-off/ holds SQL run by hand (see "Phone numbers")
          if (e.name.endsWith('.js')) jsFiles.push(full);
        }
      }(path.join(ROOT, 'scripts')));
      const talksToDatabase = /supabase|config\/env|src\/middleware\/orgContext|\/services\//i;
      const unguarded = [];
      for (const file of jsFiles) {
        const rel = path.relative(ROOT, file).replace(/\\/g, '/');
        if (REVIEWED[rel]) continue;
        const src = fs.readFileSync(file, 'utf8');
        if (!talksToDatabase.test(src)) continue;      // site/*.js: pure file tools and browser checks, no database
        if (!/guardWrites\(/.test(src)) unguarded.push(rel);
      }
      assert.deepStrictEqual(unguarded, [], 'add guardWrites() from scripts/lib/writeGuard.js, or review the script and add it to REVIEWED with the reason');
      for (const rel of Object.keys(REVIEWED)) assert.ok(fs.existsSync(path.join(ROOT, rel)), `${rel} is on the reviewed list but does not exist`);
      assert.ok(jsFiles.length >= 6);
    });
    await test('the reviewed exceptions that run against staging keep their staging-only refusals (append-only-verify, demo)', () => {
      for (const rel of ['scripts/append-only-verify.js', 'scripts/site/demo.js']) {
        const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
        assert.match(src, /stagingUrlProblem|isProductionUrl|PROD_REF/, `${rel} no longer refuses a production URL`);
        assert.match(src, /stagingChildEnv/, `${rel} no longer strips production variables from its server`);
      }
    });
    await test('every e2e harness that starts a server gives it a stripped env (stagingChildEnv), and none spreads process.env into a child', () => {
      const offenders = [];
      const files = [];
      (function walk(dir) {
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, e.name);
          if (e.isDirectory()) walk(full); else if (e.name.endsWith('.js')) files.push(full);
        }
      }(path.join(ROOT, 'tests')));
      for (const file of files) {
        const src = fs.readFileSync(file, 'utf8');
        if (/env:\s*\{\s*\.\.\.process\.env\b/.test(src)) offenders.push(`${path.relative(ROOT, file).replace(/\\/g, '/')}: env: { ...process.env, ... }`);
      }
      assert.deepStrictEqual(offenders, []);
    });

    // ═══ 5. Unit suites cannot use a production URL (item 8) ═══════════════════════════════
    section('5. The unit suites never use a production URL, even if the shell exports one (support/testEnv.js, scripts/run-tests.js)');

    await test('testEnv.refusal: the production URL is refused with an actionable message; everything else is fine', () => {
      const msg = testEnv.refusal({ SUPABASE_URL: PROD_URL });
      assert.match(msg, /Refusing to run the unit suites/);
      assert.match(msg, /Remove-Item Env:SUPABASE_URL/);
      assert.doesNotMatch(msg, new RegExp(refs.PRODUCTION_REF));
      for (const SUPABASE_URL of [STAGING_URL, LOCAL_URL, '', undefined]) assert.strictEqual(testEnv.refusal({ SUPABASE_URL }), null);
    });
    await test('testEnv.apply: forces the local URL (also over a staging or arbitrary one), and exits instead on production', () => {
      for (const given of [undefined, LOCAL_URL, STAGING_URL, 'http://other:1']) {
        const env = { SUPABASE_URL: given };
        assert.strictEqual(testEnv.apply(env, { exit: () => assert.fail('exited'), log: () => {} }), true);
        assert.strictEqual(env.SUPABASE_URL, testEnv.LOCAL_SUPABASE_URL);
      }
      let exited = null;
      const logged = [];
      const env = { SUPABASE_URL: PROD_URL };
      assert.strictEqual(testEnv.apply(env, { exit: (c) => { exited = c; }, log: (m) => logged.push(m) }), false);
      assert.strictEqual(exited, 1);
      assert.strictEqual(env.SUPABASE_URL, PROD_URL, 'it must not rewrite the value it is refusing');
      assert.strictEqual(logged.length, 1);
    });
    await test('each of the five unit suites calls testEnv.apply() first, and none still defaults SUPABASE_URL itself', () => {
      for (const f of ['logic', 'funnel', 'velocity', 'brand', 'plans']) {
        const src = fs.readFileSync(path.join(__dirname, `${f}.test.js`), 'utf8');
        assert.match(src, /require\('\.\/support\/testEnv'\)\.apply\(\)/, `${f}.test.js`);
        assert.doesNotMatch(src, /process\.env\.SUPABASE_URL\s*=\s*process\.env\.SUPABASE_URL\s*\|\|/, `${f}.test.js still defaults the URL`);
        const applyAt = src.indexOf("require('./support/testEnv').apply()");
        const firstRequire = src.search(/require\('\.\.\//);
        if (firstRequire !== -1) assert.ok(applyAt < firstRequire, `${f}.test.js loads application code before forcing the local URL`);
      }
    });
    await test('a unit suite started with the production URL exported refuses and exits 1 before running anything', async () => {
      const r = await run([path.join(__dirname, 'brand.test.js')], { env: { ...sys(), SUPABASE_URL: PROD_URL } });
      assert.strictEqual(r.code, 1);
      assert.match(r.err, /Refusing to run the unit suites/);
      assert.doesNotMatch(r.out, /\bok\b/);
    });
    await test('...and with a staging URL exported the suite runs against the local one (nothing the suite does can reach staging)', async () => {
      const r = await run(['-e', `process.env.SUPABASE_URL=${JSON.stringify(STAGING_URL)}; require('./src/test/support/testEnv').apply(); process.stdout.write('@@U ' + JSON.stringify(process.env.SUPABASE_URL) + '\\n');`], { cwd: ROOT, env: { ...sys(), SUPABASE_URL: STAGING_URL } });
      assert.strictEqual(marker(r.out, 'U'), testEnv.LOCAL_SUPABASE_URL);
    });
    await test('npm test (scripts/run-tests.js) refuses to start when the shell exports the production URL, before spawning any suite', async () => {
      const r = await run([RUN_TESTS], { cwd: ROOT, env: { ...sys(), SUPABASE_URL: PROD_URL } });
      assert.strictEqual(r.code, 1);
      assert.match(r.err + r.out, /Refusing to run the unit suites/);
      assert.doesNotMatch(r.out + r.err, /▶|passed,|syntax/i, 'a suite started');
    });
    await test('...and the runner hands every suite a LOCAL SUPABASE_URL in the child env (read from the source, which is what the child gets)', () => {
      const src = fs.readFileSync(RUN_TESTS, 'utf8');
      assert.match(src, /testEnv/);
      assert.match(src, /SUPABASE_URL:\s*testEnv\.LOCAL_SUPABASE_URL|SUPABASE_URL = testEnv\.LOCAL_SUPABASE_URL|LOCAL_SUPABASE_URL/);
      assert.match(src, /\['guards',\s*'src\/test\/guards\.test\.js'\]/);
      assert.match(src, /\['amounts',\s*'src\/test\/amounts\.test\.js'\]/);
    });

    // ═══ 6. Scheduled-jobs state (items 9, 10) ═══════════════════════════════════════════════
    section('6. Admin Health says whether the scheduled jobs are running in this process (jobs/jobsState.js)');

    const SCHEDULES = [
      { key: 'daily', job: 'daily_brief', label: 'brief', expression: '0 7 * * *', options: { timezone: 'Africa/Lagos' } },
      { key: 'salesVelocity', job: null, label: 'sales velocity', expression: '30 7 * * *', options: { timezone: 'Africa/Lagos', noOverlap: true } },
    ];
    await test('nothing registered and no flag: "not started", with the reason, and an empty list', () => {
      jobsState.reset();
      const s = jobsState.snapshot({ disableFlag: undefined });
      assert.strictEqual(s.status, 'not_started');
      assert.strictEqual(s.label, 'not started');
      assert.match(s.reason, /start\(\) was not called/);
      assert.deepStrictEqual(s.schedules, []);
    });
    await test('nothing registered and RE_DISABLE_CRON on (true/1/yes/on, any case): "off (RE_DISABLE_CRON)"; anything else is not "off"', () => {
      jobsState.reset();
      for (const v of ['true', 'TRUE', '1', 'yes', 'on', ' On ']) assert.strictEqual(jobsState.snapshot({ disableFlag: v }).status, 'off', v);
      for (const v of ['', 'false', '0', 'no', 'off', 'tru', undefined]) assert.strictEqual(jobsState.snapshot({ disableFlag: v }).status, 'not_started', String(v));
      assert.strictEqual(jobsState.snapshot({ disableFlag: 'true' }).label, 'off (RE_DISABLE_CRON)');
    });
    await test('registered: "running", with every schedule\'s key, job, label, expression, timezone and overlap flag; registered wins over the flag', () => {
      jobsState.reset();
      jobsState.recordRegistered(SCHEDULES);
      const s = jobsState.snapshot({ disableFlag: 'true' });
      assert.strictEqual(s.status, 'running');
      assert.deepStrictEqual(s.schedules, [
        { key: 'daily', job: 'daily_brief', label: 'brief', expression: '0 7 * * *', timezone: 'Africa/Lagos', no_overlap: false },
        { key: 'salesVelocity', job: null, label: 'sales velocity', expression: '30 7 * * *', timezone: 'Africa/Lagos', no_overlap: true },
      ]);
    });
    await test('snapshot() returns copies: changing the answer cannot change what is recorded', () => {
      jobsState.reset();
      jobsState.recordRegistered(SCHEDULES);
      jobsState.snapshot().schedules[0].expression = 'tampered';
      assert.strictEqual(jobsState.snapshot().schedules[0].expression, '0 7 * * *');
    });
    await test('recordNotStarted logs "scheduled jobs were not started: <reason>" once and keeps the reason for Admin Health', () => {
      jobsState.reset();
      const lines = [];
      jobsState.recordNotStarted('a host wrapped server.js', { log: (l) => lines.push(l) });
      assert.deepStrictEqual(lines, ['[re-daily] scheduled jobs were not started: a host wrapped server.js']);
      const s = jobsState.snapshot({ disableFlag: undefined });
      assert.strictEqual(s.status, 'not_started');
      assert.strictEqual(s.reason, 'a host wrapped server.js');
      jobsState.reset();
    });
    await test('Admin Health carries the jobs state: the service returns it and the dashboard prints the label and the schedule list', () => {
      const admin = fs.readFileSync(path.join(ROOT, 'src', 'services', 'adminService.js'), 'utf8');
      assert.match(admin, /jobsState/);
      const ui = fs.readFileSync(path.join(ROOT, 'frontend', 'admin.js'), 'utf8');
      assert.match(ui, /Scheduled jobs/);
      assert.match(ui, /\.schedules/);
    });

    // ═══ 7. build_number (item 11) ═══════════════════════════════════════════════════════════
    section('7. The build number is read lazily, never by a process spawned at import (utils/buildInfo.js)');

    await test('RENDER_GIT_COMMIT gives the first 7 characters, lower-cased, with no process spawned', () => {
      buildInfo.resetForTests();
      let spawned = 0;
      assert.strictEqual(buildInfo.buildNumber({ vars: { RENDER_GIT_COMMIT: 'ABCDEF0123456789abcdef0123456789abcdef01' }, count: () => { spawned += 1; return '999'; }, remember: false }), 'abcdef0');
      assert.strictEqual(spawned, 0);
    });
    await test('a malformed or missing commit falls back to the lazy count; a failing git gives null, not an error', () => {
      for (const RENDER_GIT_COMMIT of [undefined, '', 'xyz', 'not-hex-at-all', 'abc']) {
        assert.strictEqual(buildInfo.buildNumber({ vars: { RENDER_GIT_COMMIT }, count: () => '412', remember: false }), '412', String(RENDER_GIT_COMMIT));
      }
      assert.strictEqual(buildInfo.buildNumber({ vars: {}, count: () => null, remember: false }), null);
    });
    await test('the value is remembered: the count runs once, however many times it is asked', () => {
      buildInfo.resetForTests();
      let calls = 0;
      const ask = () => buildInfo.buildNumber({ vars: {}, count: () => { calls += 1; return '77'; } });
      assert.strictEqual(ask(), '77');
      assert.strictEqual(ask(), '77');
      assert.strictEqual(calls, 1);
      buildInfo.resetForTests();
    });
    await test('requiring buildInfo.js or routes/auth.js spawns no child process (item 11: no execSync at import)', async () => {
      for (const target of [path.join(ROOT, 'src', 'utils', 'buildInfo.js'), path.join(ROOT, 'src', 'routes', 'auth.js')]) {
        const r = await run(['-r', PROBE, '-e', `require(${JSON.stringify(target)}); process.stdout.write('@@LOADED {}\\n');`], {
          env: baseEnv({ SUPABASE_URL: LOCAL_URL, CRON_PROBE_BLOCK_EXEC: '1', CRON_PROBE_BLOCK_NET: 'all' }),
        });
        assert.ok(/@@LOADED/.test(r.out), (r.out + r.err).slice(-400));
        assert.deepStrictEqual(r.out.split('\n').filter((l) => /^@@EV .*child_process/.test(l)), [], path.basename(target));
      }
    });
    await test('no execSync / spawnSync / execFileSync appears at the top level of routes/auth.js', () => {
      const src = fs.readFileSync(path.join(ROOT, 'src', 'routes', 'auth.js'), 'utf8');
      assert.doesNotMatch(src, /child_process|execSync|spawnSync|execFileSync/);
    });
  } finally {
    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* a temp directory left behind is harmless */ }
  }

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) process.exit(1);
})();
