// cron.test.js — importing a job module starts nothing; only server.js starts the jobs.
//
//     npm run test:cron
//
// Written after the 2026-12-20 incident: `node -e "require('./src/jobs/daily')"`, run under the
// local .env (which points at PRODUCTION), registered every schedule against the production
// database, because jobs/daily.js started node-cron as a side effect of being required.
//
// Offline, no database, no network. Every check that needs a process runs a CHILD process, started
// in an empty temporary directory (so ./.env of this repository is never read), with
// src/test/support/cronProbe.js preloaded: it records cron schedules, refuses outgoing
// connections (so even a wrong answer cannot reach a real database) and says what happened.
//
// This file itself requires nothing but config/jobGuard.js, which is pure. It never loads env.js.

const assert = require('assert');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const guard = require('../config/jobGuard');

const ROOT = path.resolve(__dirname, '..', '..');
const PROBE = path.join(__dirname, 'support', 'cronProbe.js');
const SWEEP = path.join(__dirname, 'support', 'importSweep.js');
const SERVER = path.join(ROOT, 'server.js');
const DAILY = path.join(ROOT, 'src', 'jobs', 'daily.js');
const ENV_JS = path.join(ROOT, 'src', 'config', 'env.js');

let passed = 0;
const failures = [];
async function test(name, fn) {
  try { await fn(); passed += 1; console.log(`  ok   ${name}`); } catch (err) {
    failures.push({ name, err });
    console.log(`  FAIL ${name}\n       ${String(err.message).split('\n').join('\n       ')}`);
  }
}
const section = (title) => console.log(`\n${title}`);

// ═══ What the server registered BEFORE this change ══════════════════════════════════════════
// Captured from the code as it stood (jobs/daily.js auto-started on require; node-cron replaced by
// a recorder). server.js must still start exactly these, in this order. If a job is added or
// changed on purpose, change this list in the same commit; that is the point of it.
const TZ = { timezone: 'Africa/Lagos' };
const HOURLY = { timezone: 'Africa/Lagos', noOverlap: true };
const GOLDEN = [
  { key: 'daily', job: 'daily_brief', expr: '0 7 * * *', options: TZ, label: 'brief' },
  { key: 'evening', job: 'evening_sweep', expr: '5 18 * * *', options: TZ, label: 'post-cutoff sweep' },
  { key: 'scheduledMessages', job: 'scheduled_messages', expr: '0 * * * *', options: HOURLY, label: 'scheduled messages' },
  { key: 'scheduledCampaigns', job: 'scheduled_campaigns', expr: '0 * * * *', options: HOURLY, label: 'scheduled campaigns' },
  { key: 'outrightPayBy', job: 'outright_pay_by', expr: '5 18 * * *', options: TZ, label: 'outright pay-by check (evening)' },
  { key: 'outrightPayByMorning', job: 'outright_pay_by', expr: '0 7 * * *', options: TZ, label: 'outright pay-by check (morning catch-up)' },
  { key: 'salesVelocity', job: 'sales_velocity_snapshot', expr: '30 7 * * *', options: HOURLY, label: 'sales velocity' },
  { key: 'platformAlerts', job: null, expr: '*/5 * * * *', options: HOURLY, label: 'platform alerts' },
  { key: 'platformAlertsDigest', job: null, expr: '30 8 * * *', options: TZ, label: 'platform alerts digest' },
];

// ═══ Running children ═════════════════════════════════════════════════════════════════════════
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'archta-cron-test-'));
const FAKE_KEY = 'df5730e8398de01582d884020f9522a777190b5e3d4904a8bad5217687c47d9f'; // the test key the other suites use
const sys = () => ({ PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP });
const probeEnv = (extra = {}) => ({
  ...sys(), CRON_PROBE_BLOCK_NET: 'all', CRON_PROBE_STUB_CRON: '', ...extra,
});
const fullEnv = (extra = {}) => probeEnv({
  SUPABASE_URL: 'http://127.0.0.1:9', SUPABASE_SERVICE_ROLE_KEY: 'x'.repeat(40),
  JWT_SECRET: 'test-secret-at-least-thirty-two-characters-long', CREDENTIALS_ENCRYPTION_KEY: FAKE_KEY,
  NODE_ENV: 'development', ...extra,
});

function parseEvents(out) {
  return out.split('\n').filter((l) => l.startsWith('@@EV ')).map((l) => JSON.parse(l.slice(5)));
}
function marker(out, tag) {
  const line = out.split('\n').find((l) => l.startsWith(`@@${tag} `));
  return line ? JSON.parse(line.slice(tag.length + 3)) : null;
}

// Runs node with `args` in `cwd`. `until` (a RegExp on the output) stops the child shortly after it
// appears, for a server that never exits by itself. A child that outlives `timeoutMs` is killed and
// reported as timedOut, which is what "importing it left something running" looks like.
function run(args, { env, cwd = TMP, timeoutMs = 40000, until = null, settleMs = 400 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    let timedOut = false;
    let stoppedOnPurpose = false;
    const timer = setTimeout(() => { timedOut = true; child.kill(); }, timeoutMs);
    const done = (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, timedOut, stoppedOnPurpose, out, err, events: parseEvents(out) });
    };
    const check = () => {
      if (until && !stoppedOnPurpose && until.test(out + err)) { stoppedOnPurpose = true; setTimeout(() => child.kill(), settleMs); }
    };
    child.stdout.on('data', (d) => { out += d; check(); });
    child.stderr.on('data', (d) => { err += d; check(); });
    child.on('error', (e) => { err += String(e); done(null, null); });
    child.on('close', done);
  });
}

const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  s.on('error', reject);
});

// What counts as "something started": a cron schedule, a connection, a file written, a live timer.
const STARTED = /^(cron\.|net\.|fs\.|timer\.)/;
const startedEvents = (events) => events.filter((e) => STARTED.test(e.kind));
const nothingStarted = (events) => startedEvents(events).length === 0;
const schedules = (events) => events.filter((e) => e.kind === 'cron.schedule').map((e) => JSON.parse(e.detail));

const importOnly = (file) => ['-r', PROBE, '-e', `require(${JSON.stringify(file)}); process.stdout.write('@@LOADED {}\\n');`];

// A copy of the situation on 2026-12-20: a ./.env beside the process, naming the production
// database, with RE_DISABLE_CRON present but empty, and nothing else set.
const INCIDENT_DIR = path.join(TMP, 'incident');
fs.mkdirSync(INCIDENT_DIR, { recursive: true });
fs.writeFileSync(path.join(INCIDENT_DIR, '.env'), [
  `SUPABASE_URL=https://${guard.PRODUCTION_SUPABASE_REFS[0]}.supabase.co`,
  `SUPABASE_SERVICE_ROLE_KEY=${'x'.repeat(40)}`,
  'JWT_SECRET=test-secret-at-least-thirty-two-characters-long',
  'NODE_ENV=development', 'PORT=4000', 'RE_DISABLE_CRON=', '',
].join('\n'));
const incidentEnv = (extra = {}) => probeEnv(extra); // note: no SUPABASE_URL in the environment; it comes from ./.env

(async () => {
  try {
    // ═══ 1. The policy, as pure functions ═══════════════════════════════════════════════════
    section('1. Who may start the jobs (config/jobGuard.js)');

    await test('the off-switch fails safe: true, 1, yes, on in any case turn the jobs off', () => {
      for (const v of ['true', 'TRUE', 'True', ' true ', '1', 'yes', 'YES', 'on', 'On']) assert.strictEqual(guard.flagOn(v), true, JSON.stringify(v));
    });
    await test('...and nothing else does: empty, unset, false, 0, no, off and typos leave the default alone', () => {
      for (const v of ['', ' ', undefined, null, 'false', 'FALSE', '0', 'no', 'off', 'tru', 'truee', 'enabled']) assert.strictEqual(guard.flagOn(v), false, JSON.stringify(v));
    });
    await test('only server.js is the server entry, however the path is written', () => {
      assert.strictEqual(guard.isServerEntry(SERVER), true);
      assert.strictEqual(guard.isServerEntry(path.join(ROOT, 'src', '..', 'server.js')), true);
      for (const v of [DAILY, __filename, ENV_JS, path.join(ROOT, 'scripts', 'make-token.js'), '', undefined, null, 42, {}]) assert.strictEqual(guard.isServerEntry(v), false, String(v));
    });
    await test('switched off: refused quietly (it is an ordinary state), whoever asks', () => {
      for (const entryPoint of [SERVER, undefined, __filename]) {
        const r = guard.jobsStartRefusal({ entryPoint, disableFlag: 'true' });
        assert.strictEqual(r.code, 'disabled');
        assert.strictEqual(r.quiet, true);
      }
    });
    await test('server.js with the switch unset is the only caller that gets a yes', () => {
      assert.strictEqual(guard.jobsStartRefusal({ entryPoint: SERVER, disableFlag: undefined }), null);
      assert.strictEqual(guard.jobsStartRefusal({ entryPoint: SERVER, disableFlag: '' }), null);
      assert.strictEqual(guard.jobsStartRefusal({ entryPoint: SERVER, disableFlag: 'false' }), null);
    });
    await test('anyone else is refused LOUDLY: no entry point, a script, a test, a REPL', () => {
      for (const entryPoint of [undefined, null, '', __filename, DAILY, path.join(ROOT, 'scripts', 'backfill-credit-scores.js')]) {
        const r = guard.jobsStartRefusal({ entryPoint, disableFlag: undefined });
        assert.strictEqual(r.code, 'not-server-entry', String(entryPoint));
        assert.strictEqual(r.quiet, false);
        assert.match(r.message, /only from server\.js/);
      }
    });
    await test('the refusal says so when this process has loaded the PRODUCTION configuration', () => {
      const prod = `https://${guard.PRODUCTION_SUPABASE_REFS[0]}.supabase.co`;
      assert.match(guard.jobsStartRefusal({ supabaseUrl: prod }).message, /PRODUCTION database configuration/);
      assert.doesNotMatch(guard.jobsStartRefusal({ supabaseUrl: 'http://127.0.0.1:9' }).message, /PRODUCTION/);
      assert.doesNotMatch(guard.jobsStartRefusal({}).message, /PRODUCTION/);
    });
    await test('the server on a developer machine against production draws a warning; the deployed server does not', () => {
      const prod = `https://${guard.PRODUCTION_SUPABASE_REFS[0]}.supabase.co`;
      assert.match(guard.launchWarning({ nodeEnv: 'development', supabaseUrl: prod }), /PRODUCTION database while NODE_ENV is "development"/);
      assert.match(guard.launchWarning({ nodeEnv: undefined, supabaseUrl: prod }), /"unset"/);
      assert.strictEqual(guard.launchWarning({ nodeEnv: 'production', supabaseUrl: prod }), null);
      assert.strictEqual(guard.launchWarning({ nodeEnv: 'development', supabaseUrl: 'http://127.0.0.1:9' }), null);
    });
    await test('the detector used below is not vacuous: a schedule, a connection, a file write or a live timer each count as started', () => {
      assert.strictEqual(nothingStarted([]), true);
      for (const kind of ['cron.schedule', 'cron.createTask', 'net.connect', 'fs.writeFileSync', 'timer.ref']) assert.strictEqual(nothingStarted([{ kind }]), false, kind);
      assert.strictEqual(nothingStarted([{ kind: 'child_process.execSync' }]), true); // reported separately, with an allow-list
    });

    // ═══ 2. Importing starts nothing ════════════════════════════════════════════════════════
    section('2. Importing a job module starts nothing, even with the production configuration loaded');

    const jobModules = fs.readdirSync(path.join(ROOT, 'src', 'jobs')).filter((f) => f.endsWith('.js')).map((f) => path.join(ROOT, 'src', 'jobs', f));
    await test('there is at least one job module, and the list is read from disk so a new one is covered by this test', () => {
      assert.ok(jobModules.length >= 1);
      assert.ok(jobModules.includes(DAILY));
    });

    for (const file of jobModules) {
      const rel = path.relative(ROOT, file).replace(/\\/g, '/');
      await test(`${rel}: required under a ./.env naming production, RE_DISABLE_CRON empty (the incident): no schedule, no connection, no live timer, and the process exits by itself`, async () => {
        const r = await run(importOnly(file), { cwd: INCIDENT_DIR, env: incidentEnv(), timeoutMs: 30000 });
        assert.strictEqual(r.timedOut, false, `the process was still running after 30 s (something keeps it alive):\n${r.out.slice(-400)}${r.err.slice(-400)}`);
        assert.strictEqual(r.code, 0, `exit ${r.code}\n${r.err.slice(-600)}`);
        assert.ok(marker(r.out, 'LOADED'), `it did not finish loading:\n${r.err.slice(-600)}`);
        assert.deepStrictEqual(startedEvents(r.events), []);
        assert.doesNotMatch(r.out, /\[re-daily\] scheduled/);
      });
    }

    const scenarios = [
      ['switch unset, a local database', () => ({ cwd: TMP, env: fullEnv() })],
      ['RE_DISABLE_CRON=true', () => ({ cwd: TMP, env: fullEnv({ RE_DISABLE_CRON: 'true' }) })],
      ['RE_DISABLE_CRON=false', () => ({ cwd: TMP, env: fullEnv({ RE_DISABLE_CRON: 'false' }) })],
    ];
    for (const [label, make] of scenarios) {
      await test(`jobs/daily.js, ${label}: required, it starts nothing and the process exits by itself`, async () => {
        const r = await run(importOnly(DAILY), { ...make(), timeoutMs: 30000 });
        assert.strictEqual(r.timedOut, false, 'still running after 30 s');
        assert.strictEqual(r.code, 0, r.err.slice(-600));
        assert.deepStrictEqual(startedEvents(r.events), []);
        assert.doesNotMatch(r.out, /\[re-daily\] (scheduled|disabled)/, 'importing must not even log about the jobs');
      });
    }

    await test('the other door: platformAlerts.scheduledJobs() requires jobs/daily lazily, in a process that never loaded it, and starts nothing', async () => {
      const code = `const alerts = require(${JSON.stringify(path.join(ROOT, 'src', 'services', 'platformAlerts.js'))});
        const before = Object.keys(require.cache).some((k) => /jobs[\\\\/]daily\\.js$/.test(k));
        const jobs = alerts.scheduledJobs();
        const after = Object.keys(require.cache).some((k) => /jobs[\\\\/]daily\\.js$/.test(k));
        const again = require(${JSON.stringify(DAILY)}); const twice = require(${JSON.stringify(DAILY)});
        process.stdout.write('@@LOADED ' + JSON.stringify({ before, after, same: again === twice, recorded: jobs.map((j) => j.job).sort() }) + '\\n');`;
      const r = await run(['-r', PROBE, '-e', code], { cwd: INCIDENT_DIR, env: incidentEnv(), timeoutMs: 30000 });
      assert.strictEqual(r.timedOut, false, 'still running after 30 s');
      assert.deepStrictEqual(marker(r.out, 'LOADED'), {
        before: false, after: true, same: true,
        recorded: ['daily_brief', 'evening_sweep', 'outright_pay_by', 'sales_velocity_snapshot', 'scheduled_campaigns', 'scheduled_messages'],
      });
      assert.deepStrictEqual(startedEvents(r.events), []);
    });

    await test('EVERY module under src/ (except src/test/) can be required: no cron, no connection, no file written, no live timer', async () => {
      const r = await run(['-r', PROBE, SWEEP], {
        cwd: INCIDENT_DIR,
        env: incidentEnv({ CRON_PROBE_BLOCK_FS: '1', CRON_PROBE_BLOCK_EXEC: '1' }),
        timeoutMs: 120000,
      });
      assert.strictEqual(r.timedOut, false, `the sweep did not finish:\n${r.err.slice(-500)}`);
      const sweep = marker(r.out, 'SWEEP');
      assert.ok(sweep, `no result:\n${r.out.slice(-300)}\n${r.err.slice(-500)}`);
      assert.deepStrictEqual(sweep.failed, [], 'a module could not be required');
      assert.strictEqual(sweep.loaded, sweep.total);
      assert.ok(sweep.total >= 150, `only ${sweep.total} modules found`);
      assert.ok(sweep.modules.includes('src/jobs/daily.js'));
      assert.deepStrictEqual(startedEvents(r.events).map((e) => `${e.kind} ${e.detail} (in ${e.module})`), []);
      // No child process at import, anywhere. There used to be one allowed case (routes/auth.js read
      // `git rev-list --count HEAD`); it now reads it lazily at the first request (utils/buildInfo.js),
      // so the allow-list is empty and a new import-time child process fails this test.
      const execs = [...new Set(r.events.filter((e) => e.kind.startsWith('child_process.')).map((e) => `${e.kind} in ${e.module}`))].sort();
      assert.deepStrictEqual(execs, [], 'a module started a child process while being required');
      // Item 12: the express-rate-limit stores create a setInterval each, at import. They must exist
      // (so this is not checking an empty list) and every one must be unref'd, or it would keep a
      // script that merely required a route alive.
      assert.ok(Array.isArray(sweep.intervals) && sweep.intervals.length >= 1, 'no setInterval was seen at import: the detector is blind, or the rate limiters moved');
      const refd = sweep.intervals.filter((i) => i.ref).map((i) => i.module);
      assert.deepStrictEqual(refd, [], 'a setInterval created at import is still ref\'d (it keeps the process alive): .unref() it');
      const owners = new Set(sweep.intervals.map((i) => i.module));
      assert.ok([...owners].every((m) => /^src\/(routes|middleware|services)\//.test(m)), `unexpected module creating an interval at import: ${[...owners].join(', ')}`);
    });

    await test('the interval check is not vacuous: a fixture that leaves a ref\'d setInterval at import fails it, an unref\'d one passes', async () => {
      const fixtures = path.join(TMP, 'timer-fixtures');
      fs.mkdirSync(fixtures, { recursive: true });
      const bad = path.join(fixtures, 'refd.js');
      const good = path.join(fixtures, 'unrefd.js');
      fs.writeFileSync(bad, 'setInterval(() => {}, 1e6);\n');
      fs.writeFileSync(good, 'setInterval(() => {}, 1e6).unref();\n');
      const r = await run(['-r', PROBE, SWEEP], {
        cwd: INCIDENT_DIR,
        env: incidentEnv({ CRON_PROBE_BLOCK_FS: '1', CRON_PROBE_BLOCK_EXEC: '1', CRON_SWEEP_EXTRA: [bad, good].join(path.delimiter) }),
        timeoutMs: 120000,
        until: /@@SWEEP/, settleMs: 200,
      });
      const sweep = marker(r.out, 'SWEEP');
      assert.ok(sweep, `no result:\n${r.out.slice(-300)}\n${r.err.slice(-500)}`);
      const mine = sweep.intervals.filter((i) => /^extra:/.test(i.module));
      assert.deepStrictEqual(mine, [{ module: 'extra:refd.js', ref: true }, { module: 'extra:unrefd.js', ref: false }]);
      const timerEvents = r.events.filter((e) => e.kind === 'timer.ref').map((e) => e.module);
      assert.deepStrictEqual(timerEvents, ['extra:refd.js'], 'the sweep itself must report exactly the ref\'d fixture');
      assert.strictEqual(nothingStarted(r.events), false, 'a ref\'d timer must count as "something started"');
    });

    await test('the sweep covers every file the parent finds on disk', async () => {
      const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
        const full = path.join(dir, e.name);
        if (full === path.join(ROOT, 'src', 'test')) return [];
        return e.isDirectory() ? walk(full) : (e.name.endsWith('.js') ? [path.relative(ROOT, full).replace(/\\/g, '/')] : []);
      });
      const r = await run(['-r', PROBE, SWEEP], { cwd: INCIDENT_DIR, env: incidentEnv({ CRON_PROBE_BLOCK_FS: '1', CRON_PROBE_BLOCK_EXEC: '1' }), timeoutMs: 120000 });
      assert.deepStrictEqual(marker(r.out, 'SWEEP').modules, walk(path.join(ROOT, 'src')).sort());
    });

    // ═══ 3. RE_DISABLE_CRON, and start() ════════════════════════════════════════════════════
    section('3. start(): only server.js, and RE_DISABLE_CRON stops every start');

    const startChild = (entryExpr, env, cwd = TMP) => run(['-r', PROBE, '-e', `
      const d = require(${JSON.stringify(DAILY)});
      const out = { threw: null, result: 'none' };
      try { const r = d.start(${entryExpr}); out.result = r === null ? null : 'started'; } catch (e) { out.threw = e.message; }
      process.stdout.write('@@RESULT ' + JSON.stringify(out) + '\\n');`], { cwd, env, timeoutMs: 30000 });

    const serverEntry = `{ entryPoint: ${JSON.stringify(SERVER)} }`;
    const on = ['true', 'TRUE', 'True', '1', 'yes', 'on'];
    const results = await Promise.all(on.map((v) => startChild(serverEntry, fullEnv({ CRON_PROBE_STUB_CRON: '1', RE_DISABLE_CRON: v }))));
    for (let i = 0; i < on.length; i += 1) {
      await test(`RE_DISABLE_CRON=${on[i]}: start() from server.js returns null, schedules nothing and says it is disabled`, () => {
        const r = results[i];
        assert.deepStrictEqual(marker(r.out, 'RESULT'), { threw: null, result: null }, r.err.slice(-400));
        assert.deepStrictEqual(schedules(r.events), []);
        assert.match(r.out, /\[re-daily\] disabled via RE_DISABLE_CRON/);
      });
    }
    const off = ['false', '0', '', 'no'];
    const offResults = await Promise.all(off.map((v) => startChild(serverEntry, fullEnv({ CRON_PROBE_STUB_CRON: '1', RE_DISABLE_CRON: v }))));
    for (let i = 0; i < off.length; i += 1) {
      await test(`RE_DISABLE_CRON=${JSON.stringify(off[i])} is not "on": start() from server.js registers all ${GOLDEN.length} jobs`, () => {
        const r = offResults[i];
        assert.deepStrictEqual(marker(r.out, 'RESULT'), { threw: null, result: 'started' }, r.err.slice(-400));
        assert.strictEqual(schedules(r.events).length, GOLDEN.length);
      });
    }

    await test('RE_DISABLE_CRON is read when start() is called, not only when the module loads', async () => {
      const r = await run(['-r', PROBE, '-e', `
        const d = require(${JSON.stringify(DAILY)});
        process.env.RE_DISABLE_CRON = 'true';
        const r = d.start({ entryPoint: ${JSON.stringify(SERVER)} });
        process.stdout.write('@@RESULT ' + JSON.stringify({ result: r }) + '\\n');`], { env: fullEnv({ CRON_PROBE_STUB_CRON: '1' }) });
      assert.deepStrictEqual(marker(r.out, 'RESULT'), { result: null });
      assert.deepStrictEqual(schedules(r.events), []);
    });

    const refusals = [
      ['start() with no arguments (a script, a test, node -e)', 'undefined'],
      ['start() naming some other file as the entry', `{ entryPoint: ${JSON.stringify(__filename)} }`],
      ['start() naming a job module as the entry', `{ entryPoint: ${JSON.stringify(DAILY)} }`],
    ];
    for (const [label, expr] of refusals) {
      await test(`${label}, under the production configuration with RE_DISABLE_CRON empty: refused with an error that names production; nothing scheduled`, async () => {
        const r = await startChild(expr, incidentEnv({ CRON_PROBE_STUB_CRON: '1' }), INCIDENT_DIR);
        const m = marker(r.out, 'RESULT');
        assert.ok(m && m.threw, `start() did not throw: ${r.out.slice(-300)}${r.err.slice(-300)}`);
        assert.match(m.threw, /refusing to start/);
        assert.match(m.threw, /only from server\.js/);
        assert.match(m.threw, /PRODUCTION database configuration/);
        assert.deepStrictEqual(schedules(r.events), []);
        assert.deepStrictEqual(startedEvents(r.events), []);
      });
    }
    await test('a refused start() with a local database still refuses (the rule is not "only when production")', async () => {
      const r = await startChild('undefined', fullEnv({ CRON_PROBE_STUB_CRON: '1' }));
      const m = marker(r.out, 'RESULT');
      assert.ok(m.threw && /refusing to start/.test(m.threw) && !/PRODUCTION/.test(m.threw));
      assert.deepStrictEqual(schedules(r.events), []);
    });
    await test('switched off and not the server: start() is a quiet null, not an error (an off switch is not a mistake)', async () => {
      const r = await startChild('undefined', fullEnv({ CRON_PROBE_STUB_CRON: '1', RE_DISABLE_CRON: 'true' }));
      assert.deepStrictEqual(marker(r.out, 'RESULT'), { threw: null, result: null });
    });
    await test('start() from server.js against production on a non-production NODE_ENV warns, and still starts (the switch is the owner\'s)', async () => {
      const r = await startChild(serverEntry, incidentEnv({ CRON_PROBE_STUB_CRON: '1' }), INCIDENT_DIR);
      assert.strictEqual(schedules(r.events).length, GOLDEN.length);
      assert.match(r.err + r.out, /\[re-daily\] WARNING: starting scheduled jobs against the PRODUCTION database while NODE_ENV is "development"/);
    });
    await test('start() twice registers once', async () => {
      const r = await run(['-r', PROBE, '-e', `
        const d = require(${JSON.stringify(DAILY)});
        d.start({ entryPoint: ${JSON.stringify(SERVER)} }); d.start({ entryPoint: ${JSON.stringify(SERVER)} });
        process.stdout.write('@@RESULT {}\\n');`], { env: fullEnv({ CRON_PROBE_STUB_CRON: '1' }) });
      assert.strictEqual(schedules(r.events).length, GOLDEN.length);
    });

    // ═══ 4. server.js still starts every job it used to ═════════════════════════════════════
    section('4. server.js starts the same jobs as before the change');

    await test('buildSchedule() is exactly the list that ran before: keys, recorded job names, expressions, timezone and overlap options', async () => {
      const r = await run(['-r', PROBE, '-e', `
        const d = require(${JSON.stringify(DAILY)});
        process.stdout.write('@@LIST ' + JSON.stringify(d.buildSchedule().map((e) => ({ key: e.key, job: e.job, expr: e.expression, options: e.options, label: e.label }))) + '\\n');`], { env: fullEnv() });
      assert.deepStrictEqual(marker(r.out, 'LIST'), GOLDEN);
    });

    const bootServer = async (extraEnv, { cwd = TMP, scriptArgs = [SERVER], until = /Health:/ } = {}) => {
      const port = await freePort();
      return run(['-r', PROBE, ...scriptArgs], {
        cwd, until, timeoutMs: 40000,
        env: fullEnv({ NODE_ENV: 'production', PORT: String(port), CRON_PROBE_STUB_CRON: '1', CRON_PROBE_BLOCK_NET: 'external', ...extraEnv }),
      });
    };

    await test('a normal run of server.js (RE_DISABLE_CRON unset) registers the same 9 schedules, in the same order, with the same options', async () => {
      const r = await bootServer({});
      assert.ok(/Health:/.test(r.out), `server.js did not boot:\n${(r.out + r.err).slice(-600)}`);
      assert.deepStrictEqual(schedules(r.events), GOLDEN.map((g) => ({ expr: g.expr, options: g.options })));
      const logged = [...r.out.matchAll(/^\[re-daily\] scheduled "([^"]+)" Africa\/Lagos \((.+)\)\r?$/gm)].map((m) => [m[1], m[2]]);
      assert.deepStrictEqual(logged, GOLDEN.map((g) => [g.expr, g.label]));
      assert.deepStrictEqual(r.events.filter((e) => e.kind === 'net.connect'), [], 'a connection to somewhere outside this machine was attempted and refused');
    });
    for (const v of ['true', 'True', '1']) {
      await test(`server.js with RE_DISABLE_CRON=${v}: boots, registers nothing, says so`, async () => {
        const r = await bootServer({ RE_DISABLE_CRON: v });
        assert.ok(/Health:/.test(r.out), `server.js did not boot:\n${(r.out + r.err).slice(-600)}`);
        assert.deepStrictEqual(schedules(r.events), []);
        assert.match(r.out, /\[re-daily\] disabled via RE_DISABLE_CRON/);
      });
    }
    await test('requiring server.js from another script boots the app, starts no job, and SAYS so (item 10): the log line and Admin → Health both name it', async () => {
      const JOBS_STATE = path.join(ROOT, 'src', 'jobs', 'jobsState.js');
      const r = await bootServer({}, {
        scriptArgs: ['-e', `require(${JSON.stringify(SERVER)});
          setTimeout(() => process.stdout.write('@@STATE ' + JSON.stringify(require(${JSON.stringify(JOBS_STATE)}).snapshot()) + '\\n'), 700);`],
        until: /@@STATE/,
      });
      assert.ok(/Health:/.test(r.out), `server.js did not boot:\n${(r.out + r.err).slice(-600)}`);
      assert.deepStrictEqual(schedules(r.events), []);
      assert.match(r.out, /\[re-daily\] scheduled jobs were not started: server\.js was loaded by another file/);
      assert.doesNotMatch(r.out, /\[re-daily\] scheduled "/, 'no schedule was registered');
      const state = marker(r.out, 'STATE');
      assert.strictEqual(state.status, 'not_started');
      assert.strictEqual(state.label, 'not started');
      assert.match(state.reason, /server\.js was loaded by another file/);
      assert.deepStrictEqual(state.schedules, []);
    });
    await test('...and a normal run of server.js reports "running" with all the registered schedules; RE_DISABLE_CRON reports "off (RE_DISABLE_CRON)" (item 9)', async () => {
      const JOBS_STATE = path.join(ROOT, 'src', 'jobs', 'jobsState.js');
      const probeState = `setTimeout(() => process.stdout.write('@@STATE ' + JSON.stringify(require(${JSON.stringify(JOBS_STATE)}).snapshot()) + '\\n'), 700);`;
      const viaRequireMain = (extra) => bootServer(extra, {
        // run as the entry point (so require.main === module), then ask the same process what it knows
        scriptArgs: ['-r', path.join(TMP, 'state-hook.js'), SERVER], until: /@@STATE/,
      });
      fs.writeFileSync(path.join(TMP, 'state-hook.js'), probeState);
      const running = await viaRequireMain({});
      const stateRunning = marker(running.out, 'STATE');
      assert.strictEqual(stateRunning.status, 'running', (running.out + running.err).slice(-500));
      assert.strictEqual(stateRunning.label, 'running');
      assert.deepStrictEqual(stateRunning.schedules.map((s) => [s.key, s.expression, s.timezone]),
        GOLDEN.map((g) => [g.key, g.expr, 'Africa/Lagos']));
      assert.deepStrictEqual(stateRunning.schedules.filter((s) => s.no_overlap).map((s) => s.key),
        GOLDEN.filter((g) => g.options.noOverlap).map((g) => g.key));
      const off = await viaRequireMain({ RE_DISABLE_CRON: 'true' });
      const stateOff = marker(off.out, 'STATE');
      assert.strictEqual(stateOff.status, 'off');
      assert.strictEqual(stateOff.label, 'off (RE_DISABLE_CRON)');
      assert.deepStrictEqual(stateOff.schedules, []);
    });

    // ═══ 5. env.js and the file it reads ═══════════════════════════════════════════════════
    section('5. env.js reads the file it is told to, and only that one');

    const ENV_DIR = path.join(TMP, 'envfiles');
    fs.mkdirSync(ENV_DIR, { recursive: true });
    fs.writeFileSync(path.join(ENV_DIR, '.env'), 'CANARY_DOTENV=from-dotenv\nSHARED=dotenv\n');
    fs.writeFileSync(path.join(ENV_DIR, 'staging.env'), 'CANARY_STAGING=from-staging\nSHARED=staging\n');
    const readEnv = (extra) => run(['-e', `require(${JSON.stringify(ENV_JS)});
      process.stdout.write('@@ENV ' + JSON.stringify({ dotenv: process.env.CANARY_DOTENV || null, staging: process.env.CANARY_STAGING || null, shared: process.env.SHARED || null }) + '\\n');`],
    { cwd: ENV_DIR, env: { ...sys(), ...extra } });

    await test('with DOTENV_CONFIG_PATH set, that file is read and ./.env is NOT (a staging run no longer picks up production keys)', async () => {
      const r = await readEnv({ DOTENV_CONFIG_PATH: 'staging.env' });
      assert.deepStrictEqual(marker(r.out, 'ENV'), { dotenv: null, staging: 'from-staging', shared: 'staging' });
    });
    await test('with nothing set, ./.env is read, as it always was', async () => {
      const r = await readEnv({});
      assert.deepStrictEqual(marker(r.out, 'ENV'), { dotenv: 'from-dotenv', staging: null, shared: 'dotenv' });
    });
    await test('a value already in the environment wins over either file', async () => {
      const r = await readEnv({ DOTENV_CONFIG_PATH: 'staging.env', SHARED: 'process' });
      assert.deepStrictEqual(marker(r.out, 'ENV'), { dotenv: null, staging: 'from-staging', shared: 'process' });
    });
    await test('DOTENV_CONFIG_PATH naming a file that does not exist reads nothing (it does not fall back to ./.env)', async () => {
      const r = await readEnv({ DOTENV_CONFIG_PATH: 'no-such-file.env' });
      assert.deepStrictEqual(marker(r.out, 'ENV'), { dotenv: null, staging: null, shared: null });
    });

    // ═══ 6. Tripwires on the wiring ═════════════════════════════════════════════════════════
    section('6. The wiring cannot drift back without a test failing');

    await test('jobs/daily.js has no top-level call to start(), and still exports it', () => {
      const src = fs.readFileSync(DAILY, 'utf8');
      assert.doesNotMatch(src, /^start\(\s*[^)]*\)\s*;/m, 'a bare start() at the top level is the auto-start that caused the incident');
      assert.match(src, /module\.exports = \{[^}]*\bstart\b/);
    });
    await test('server.js is the only caller of start(), once, and only when it is the entry point', () => {
      const server = fs.readFileSync(SERVER, 'utf8');
      const calls = server.match(/\.start\(\s*\{\s*entryPoint:\s*__filename\s*\}\s*\)/g) || [];
      assert.strictEqual(calls.length, 1);
      assert.match(server, /if \(require\.main === module\) \{\s*jobs\.start\(\{ entryPoint: __filename \}\);\s*\} else \{(?:\s|\/\/[^\n]*)*require\('\.\/src\/jobs\/jobsState'\)\.recordNotStarted\(/,
        'start() only when run as the entry point; when required, say that no job was started');
      assert.doesNotMatch(server, /^require\(['"]\.\/src\/jobs\/daily['"]\)\s*;/m, 'a bare require of the jobs module in server.js');
    });
    await test('nothing else under src/ (outside src/test/) names an entry point for the jobs', () => {
      const offenders = [];
      const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).forEach((e) => {
        const full = path.join(dir, e.name);
        if (full === path.join(ROOT, 'src', 'test')) return;
        if (e.isDirectory()) return walk(full);
        if (!e.name.endsWith('.js')) return;
        const rel = path.relative(ROOT, full).replace(/\\/g, '/');
        if (['src/jobs/daily.js', 'src/config/jobGuard.js'].includes(rel)) return;
        if (/entryPoint\s*:/.test(fs.readFileSync(full, 'utf8'))) offenders.push(rel);
      });
      walk(path.join(ROOT, 'src'));
      assert.deepStrictEqual(offenders, []);
    });
  } finally {
    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* a temp directory left behind is harmless */ }
  }

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) process.exit(1);
})();
