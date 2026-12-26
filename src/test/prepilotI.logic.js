// prepilotI.logic.js — Phase 3, Batch I: platform alerts (migrations/135_platform_alerts.sql).
//
// The platform checks itself every few minutes and tells the operator: one live alert per key,
// emailed once when it opens (under an hourly cap), resolved when its check passes, a daily
// digest, acknowledge from the admin dashboard, a dead-man's switch. Called from logic.test.js
// with that file's own helpers. Offline: the cycle runs over the in-memory database (prepilotD's
// fakeDb) with JS stand-ins for re_raise_alert and re_claim_alert_email, the data the checks read
// is injected, and no email or ping leaves the process.
'use strict';
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { fakeDb, withEnv } = require('./prepilotD.logic');

const ROOT = path.join(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const HOUR = 60 * 60 * 1000;
const MIN = 60 * 1000;
const NOW = Date.parse('2026-12-20T10:00:00Z');   // 11:00 Lagos

function listen(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve({ server, base: `http://127.0.0.1:${server.address().port}` }));
  });
}
// node:http with no pooled agent (see prepilotF's serveRouter for why not fetch).
function call(base, method, url, { body, token } = {}) {
  const http = require('http');
  const u = new URL(base + url);
  const payload = body === undefined ? null : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const headers = {};
    if (payload) { headers['content-type'] = 'application/json'; headers['content-length'] = Buffer.byteLength(payload); }
    if (token) headers.authorization = `Bearer ${token}`;
    const req = http.request({ host: u.hostname, port: u.port, path: u.pathname + u.search, method, agent: false, headers }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { text += c; });
      res.on('end', () => { let json = null; try { json = JSON.parse(text); } catch (_) { /* not JSON */ } resolve({ status: res.statusCode, body: json }); });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}
async function serve(app, db, fn) {
  const { server, base } = await listen(app);
  try {
    return await withEnv({ db }, async () => fn((method, url, opts) => call(base, method, url, opts)));
  } finally { await new Promise((r) => server.close(r)); }
}
function errorApp(mount, router) {
  const express = require('express');
  const app = express();
  app.use(express.json());
  app.use(mount, router);
  app.use((err, _req, res, _next) => res.status(err.statusCode || 500).json({ error: err.message, code: err.code }));
  return app;
}
// Replace a module's property for one test and put it back.
async function patched(obj, props, fn) {
  const saved = {};
  for (const k of Object.keys(props)) { saved[k] = Object.getOwnPropertyDescriptor(obj, k); obj[k] = props[k]; }
  try { return await fn(); } finally {
    for (const k of Object.keys(props)) { if (saved[k]) Object.defineProperty(obj, k, saved[k]); else delete obj[k]; }
  }
}

// ── Fixtures ──────────────────────────────────────────────────────────────────
// What gather() hands evaluate() when everything is healthy.
function clean(over = {}) {
  return {
    now: NOW,
    failed: [],
    database: { ok: true, ms: 12 },
    jobs: { list: [], cron_enabled: true, uptime_ms: 5 * MIN },
    usage: { db_bytes: 10 * 1024 * 1024, storage_bytes: 10 * 1024 * 1024, storage_objects: 3 },
    migrations: [{ file: '001_phase1_schema.sql', applied: true }],
    notifications: { failed: 0, attempted: 0 },
    feed: { pdf: 0, uncaught: 0, rejections: 0 },
    starts: { last_hour: 1 },
    requests: { total: 0, s5xx: 0, window_minutes: 15 },
    ai_model: { status: 'ok' },
    ...over,
  };
}
const job = (name, run, windowMs = 26 * HOUR) => ({ job: name, window_ms: windowMs, expressions: ['0 7 * * *'], run });

// The in-memory database, with JS stand-ins for the two 135 functions (same rules as the SQL).
let idSeq = 0;
const newId = () => `eeeeeeee-1111-4111-8111-${String(++idSeq).padStart(12, '0')}`;
function alertDb({ clock, tables = {}, fail } = {}) {
  const t = { re_platform_alerts: [], re_alert_deliveries: [], re_admin_actions: [], ...tables };
  const iso = () => new Date(clock.now).toISOString();
  const rpc = {
    re_raise_alert: (a, tb) => {
      const live = tb.re_platform_alerts.find((r) => r.alert_key === a.p_key && r.status !== 'resolved');
      if (live) {
        Object.assign(live, { last_seen_at: iso(), occurrences: live.occurrences + 1, severity: a.p_severity, title: a.p_title, detail: a.p_detail });
        return { id: live.id, opened: false, status: live.status };
      }
      const row = {
        id: newId(), alert_key: a.p_key, kind: a.p_kind, severity: a.p_severity, scope: a.p_scope || 'database',
        title: a.p_title, detail: a.p_detail, status: 'open', first_seen_at: iso(), last_seen_at: iso(), occurrences: 1,
        acknowledged_at: null, acknowledged_by: null, resolved_at: null, email_status: null, email_error: null, emailed_at: null,
      };
      tb.re_platform_alerts.push(row);
      return { id: row.id, opened: true, status: 'open' };
    },
    re_claim_alert_email: (a, tb) => {
      const row = tb.re_platform_alerts.find((r) => r.id === a.p_alert);
      if (!row) throw { code: 'P0002', message: 'alert_not_found' };
      if (row.email_status !== null) return 'already';
      const sent = tb.re_alert_deliveries.filter((d) => d.kind === 'alert' && Date.parse(d.created_at) > clock.now - HOUR).length;
      if (sent >= Math.max(a.p_cap || 0, 0)) { row.email_status = 'capped'; return 'capped'; }
      tb.re_alert_deliveries.push({ id: newId(), kind: 'alert', alert_id: row.id, created_at: iso(), status: null });
      Object.assign(row, { email_status: 'claimed', emailed_at: iso() });
      return 'claimed';
    },
  };
  return fakeDb(t, { rpc, fail });
}
const before135 = (table) => (['re_platform_alerts', 're_alert_deliveries', 're_process_starts'].includes(table)
  ? { code: 'PGRST205', message: `Could not find the table 'public.${table}' in the schema cache` } : null);

function mailbox(result = { status: 'sent' }) {
  const sent = [];
  const send = async (m) => { sent.push(m); return typeof result === 'function' ? result(m) : result; };
  return { sent, send };
}

// The env an alert email needs, patched for one body.
async function withEmail(on, fn, extra = {}) {
  const env = require('../config/env');
  return patched(env, { adminNotifyEmail: on ? 'ops@example.com' : '' }, () =>
    patched(env.resend, { apiKey: on ? 're_test_key' : '', from: on ? 'alerts@example.com' : '' }, () =>
      patched(env.alerts, { emailsPerHour: 6, pingUrl: '', ...extra }, fn)));
}

async function run(helpers) {
  runScheduleTests(helpers);
  runEvaluateTests(helpers);
  await runHostileInputTests(helpers);
  await runCycleTests(helpers);
  await runDigestTests(helpers);
  await runAdminServiceTests(helpers);
  await runPingTests(helpers);
  await runJobPingTests(helpers);
  await runPdfAndStatsTests(helpers);
  await runAdminRouteTests(helpers);
  runBrowserSourceTests(helpers);
}

// ── Schedules ─────────────────────────────────────────────────────────────────
function runScheduleTests({ assert, test, section }) {
  section('Pre-pilot I — how long a job may go without a run, read from its cron expression (migrations/135)');
  const pa = require('../services/platformAlerts');

  test('windowFor: hourly and every-5-minutes 2 h, every 3 h 4 h, daily 26 h, weekday 8 days, day of month 32 days', () => {
    assert.strictEqual(pa.windowFor('0 * * * *'), 2 * HOUR);
    assert.strictEqual(pa.windowFor('*/5 * * * *'), 2 * HOUR);
    assert.strictEqual(pa.windowFor('0 */3 * * *'), 4 * HOUR);
    assert.strictEqual(pa.windowFor('0 7 * * *'), 26 * HOUR);
    assert.strictEqual(pa.windowFor('5 18 * * *'), 26 * HOUR);
    assert.strictEqual(pa.windowFor('0 7 * * 1'), 8 * 24 * HOUR);
    assert.strictEqual(pa.windowFor('0 7 1 * *'), 32 * 24 * HOUR);
    assert.strictEqual(pa.windowFor('0 7 * 1 *'), 32 * 24 * HOUR);
    assert.strictEqual(pa.windowFor(''), 26 * HOUR, 'an unreadable expression is read as daily');
  });

  test('scheduledJobs: the six recorded jobs, outright pay-by with both its expressions, the alert jobs left out', () => {
    const jobs = pa.scheduledJobs();
    assert.deepStrictEqual(jobs.map((j) => j.job).sort(),
      ['daily_brief', 'evening_sweep', 'outright_pay_by', 'sales_velocity_snapshot', 'scheduled_campaigns', 'scheduled_messages']);
    const payBy = jobs.find((j) => j.job === 'outright_pay_by');
    assert.strictEqual(payBy.expressions.length, 2);
    assert.strictEqual(payBy.window_ms, 26 * HOUR, 'the shorter of the two windows');
    const all = require('../jobs/daily').buildSchedule();
    assert.ok(all.some((e) => e.key === 'platformAlerts' && e.job === null));
    assert.ok(all.some((e) => e.key === 'platformAlertsDigest' && e.job === null));
    for (const j of jobs) assert.ok(pa.JOB_LABELS[j.job], `${j.job} has a label`);
  });

  test('every recorded job is one Admin → Health lists (CRON_JOB_NAMES)', () => {
    const m = /const CRON_JOB_NAMES = \[([^\]]*)\]/.exec(read('src/services/adminService.js'));
    const names = m[1].split(',').map((s) => s.trim().replace(/^'|'$/g, ''));
    for (const j of pa.scheduledJobs()) assert.ok(names.includes(j.job), j.job);
  });
}

// ── Evaluate ──────────────────────────────────────────────────────────────────
function runEvaluateTests({ assert, test, section }) {
  section('Pre-pilot I — each check fires at its threshold and not below it; a check that could not run resolves nothing');
  const pa = require('../services/platformAlerts');
  const env = require('../config/env');
  const ev = (over) => pa.evaluate(clean(over));
  const keys = (r) => r.alerts.map((a) => a.key).sort();
  const one = (r, key) => r.alerts.find((a) => a.key === key);

  test('a healthy platform raises nothing, and every check says it ran', () => {
    const r = ev({});
    assert.deepStrictEqual(r.alerts, []);
    for (const k of ['job_failed', 'job_stuck', 'job_missed', 'db_size', 'storage_size', 'migrations_pending', 'server_errors',
      'notifications_failing', 'pdf_failing', 'unhandled_rejections', 'restarts', 'database_health', 'ai_model', 'alert_check_failed']) {
      assert.ok(r.ran.includes(k), k);
    }
  });

  test('a job that threw is critical; one with failed workspaces is a warning; an unreadable workspace list is critical', () => {
    const run = (errors) => ({ started_at: new Date(NOW - HOUR).toISOString(), finished_at: new Date(NOW - HOUR + MIN).toISOString(), errors });
    const threw = one(ev({ jobs: { list: [job('daily_brief', run(['boom']))], cron_enabled: true, uptime_ms: HOUR } }), 'job_failed:daily_brief');
    assert.strictEqual(threw.severity, 'critical');
    assert.ok(/Daily brief/.test(threw.title));
    const part = one(ev({ jobs: { list: [job('daily_brief', run([{ type: 'workspaces', total: 9, failed: 2 }]))], cron_enabled: true, uptime_ms: HOUR } }), 'job_failed:daily_brief');
    assert.strictEqual(part.severity, 'warning');
    assert.ok(/2 of 9 workspaces/.test(part.detail));
    const en = one(ev({ jobs: { list: [job('daily_brief', run([{ type: 'enumeration_failed', message: 'x' }]))], cron_enabled: true, uptime_ms: HOUR } }), 'job_failed:daily_brief');
    assert.strictEqual(en.severity, 'critical');
    assert.deepStrictEqual(keys(ev({ jobs: { list: [job('daily_brief', run([{ type: 'workspaces', total: 9, failed: 0 }, { type: 'paystack_truncated' }]))], cron_enabled: true, uptime_ms: HOUR } })), [],
      'no failed workspace and a truncation note are not failures');
  });

  test('a run started over 2 hours ago with no end is stuck; at 1 hour it is not', () => {
    const started = (ms) => ({ list: [job('evening_sweep', { started_at: new Date(NOW - ms).toISOString(), finished_at: null, errors: null })], cron_enabled: true, uptime_ms: HOUR });
    assert.deepStrictEqual(keys(ev({ jobs: started(2 * HOUR + MIN) })), ['job_stuck:evening_sweep']);
    assert.strictEqual(one(ev({ jobs: started(2 * HOUR + MIN) }), 'job_stuck:evening_sweep').severity, 'critical');
    assert.deepStrictEqual(keys(ev({ jobs: started(HOUR) })), []);
  });

  test('missed: past its window; not when cron is off here; a fresh process is not "missed"', () => {
    const at = (ms) => ({ started_at: new Date(NOW - ms).toISOString(), finished_at: new Date(NOW - ms + MIN).toISOString(), errors: [] });
    assert.deepStrictEqual(keys(ev({ jobs: { list: [job('daily_brief', at(27 * HOUR))], cron_enabled: true, uptime_ms: 30 * HOUR } })), ['job_missed:daily_brief']);
    assert.deepStrictEqual(keys(ev({ jobs: { list: [job('daily_brief', at(25 * HOUR))], cron_enabled: true, uptime_ms: 30 * HOUR } })), []);
    const off = ev({ jobs: { list: [job('daily_brief', at(27 * HOUR))], cron_enabled: false, uptime_ms: 30 * HOUR } });
    assert.deepStrictEqual(keys(off), []);
    assert.ok(!off.ran.includes('job_missed'), 'cron off: the missed check did not run, so it resolves nothing either');
    assert.deepStrictEqual(keys(ev({ jobs: { list: [job('daily_brief', null)], cron_enabled: true, uptime_ms: HOUR } })), [], 'never run, but up for 1 h');
    const never = one(ev({ jobs: { list: [job('daily_brief', null)], cron_enabled: true, uptime_ms: 27 * HOUR } }), 'job_missed:daily_brief');
    assert.ok(never && /Last run: never/.test(never.detail));
  });

  test('database and Storage size: 79% nothing, 80% warning, 90% critical; Storage unknown is not checked', async () => {
    await patched(env.alerts, { dbLimitMb: 100, storageLimitMb: 100 }, async () => {
      const mbs = (n) => n * 1024 * 1024;
      assert.deepStrictEqual(keys(ev({ usage: { db_bytes: mbs(79), storage_bytes: mbs(79) } })), []);
      const w = ev({ usage: { db_bytes: mbs(80), storage_bytes: mbs(10) } });
      assert.deepStrictEqual([one(w, 'db_size').severity, one(w, 'db_size').title], ['warning', 'The database is at 80% of its plan limit']);
      const c = ev({ usage: { db_bytes: mbs(10), storage_bytes: mbs(90) } });
      assert.strictEqual(one(c, 'storage_size').severity, 'critical');
      assert.ok(/PLATFORM_STORAGE_LIMIT_MB/.test(one(c, 'storage_size').detail));
      const unknown = ev({ usage: { db_bytes: mbs(10), storage_bytes: null } });
      assert.ok(!unknown.ran.includes('storage_size') && unknown.ran.includes('db_size'));
    });
  });

  test('migrations not applied are named, ten at most, "and N more"', () => {
    const files = Array.from({ length: 12 }, (_, i) => ({ file: `${130 + i}_x.sql`, applied: false }));
    const a = one(ev({ migrations: files }), 'migrations_pending');
    assert.strictEqual(a.title, '12 migrations are not applied');
    assert.ok(/130_x\.sql/.test(a.detail) && /139_x\.sql/.test(a.detail) && !/140_x\.sql/.test(a.detail));
    assert.ok(/and 2 more/.test(a.detail));
    assert.strictEqual(one(ev({ migrations: [{ file: '135_platform_alerts.sql', applied: false }] }), 'migrations_pending').title, '1 migration is not applied');
  });

  test('server errors: 20 in the window, or 5% of at least 50 responses; instance scope', () => {
    const req = (total, s5xx) => ({ requests: { total, s5xx, window_minutes: 15 } });
    assert.deepStrictEqual(keys(ev(req(1000, 20))), ['server_errors']);
    assert.strictEqual(one(ev(req(1000, 20)), 'server_errors').scope, 'instance');
    assert.deepStrictEqual(keys(ev(req(1000, 19))), []);
    assert.deepStrictEqual(keys(ev(req(50, 3))), ['server_errors'], '6% of 50');
    assert.deepStrictEqual(keys(ev(req(49, 3))), [], 'below 50 responses the rate is not read');
  });

  test('notifications: 10 failed in the hour, or half of at least 6 attempts', () => {
    const n = (failed, attempted) => ({ notifications: { failed, attempted } });
    assert.deepStrictEqual(keys(ev(n(10, 500))), ['notifications_failing']);
    assert.deepStrictEqual(keys(ev(n(9, 500))), []);
    assert.deepStrictEqual(keys(ev(n(3, 6))), ['notifications_failing']);
    assert.deepStrictEqual(keys(ev(n(3, 5))), []);
  });

  test('PDF failures, unhandled rejections, an uncaught exit, and 3 starts in an hour', () => {
    const f = (pdf, uncaught, rejections) => ({ feed: { pdf, uncaught, rejections } });
    assert.deepStrictEqual(keys(ev(f(1, 0, 0))), ['pdf_failing']);
    assert.deepStrictEqual(keys(ev(f(0, 0, 2))), ['unhandled_rejections']);
    const exit = one(ev(f(0, 1, 0)), 'restarts');
    assert.strictEqual(exit.severity, 'critical');
    const three = one(ev({ starts: { last_hour: 3 } }), 'restarts');
    assert.strictEqual(three.severity, 'warning');
    assert.deepStrictEqual(keys(ev({ starts: { last_hour: 2 } })), []);
    const noFeed = ev({ failed: ['feed'], feed: undefined, starts: { last_hour: 5 } });
    assert.ok(!noFeed.ran.includes('restarts'), 'restarts needs both reads');
  });

  test('the database failing is critical, slow (over 3 s) a warning, both instance scope', () => {
    const down = one(ev({ database: { ok: false, ms: 10, code: 'PGRST301' } }), 'database_health');
    assert.deepStrictEqual([down.severity, down.scope], ['critical', 'instance']);
    assert.ok(/PGRST301/.test(down.detail));
    const failedRead = one(ev({ database: undefined, failed: ['database'], database_error: 'ECONNRESET' }), 'database_health');
    assert.strictEqual(failedRead.severity, 'critical');
    assert.strictEqual(one(ev({ database: { ok: true, ms: 3001 } }), 'database_health').severity, 'warning');
    assert.deepStrictEqual(keys(ev({ database: { ok: true, ms: 3000 } })), []);
  });

  test('the OpenAI model check: not found, key rejected and unreachable warn; not configured is by design', () => {
    for (const s of ['model_not_found', 'key_rejected', 'unreachable']) {
      assert.deepStrictEqual(keys(ev({ ai_model: { status: s } })), ['ai_model'], s);
    }
    for (const s of ['not_configured', 'not_checked', 'ok', 'something new']) {
      assert.deepStrictEqual(keys(ev({ ai_model: { status: s } })), [], s);
    }
  });

  test('a read that failed raises alert_check_failed naming it, and its own checks are not in `ran`', () => {
    const r = ev({ failed: ['usage', 'notifications'], usage: undefined, notifications: undefined });
    const a = one(r, 'alert_check_failed');
    assert.ok(a && /usage/.test(a.detail) && /notifications/.test(a.detail));
    assert.strictEqual(a.scope, 'instance');
    for (const k of ['db_size', 'storage_size', 'notifications_failing']) assert.ok(!r.ran.includes(k), k);
    assert.ok(r.ran.includes('migrations_pending'), 'the checks that did read still ran');
    assert.ok(!one(ev({ failed: ['database'], database: undefined }), 'alert_check_failed'), 'the database is its own alert');
  });
}

// ── Hostile input ────────────────────────────────────────────────────────────
// What the checks read can carry anything (an error message quotes row values). None of it
// may reach an alert's title or detail, or any email.
const HOSTILE = 'ada.obi@example.com +2348031234567 08031234567 https://evil.example/x?token=1 eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig';
function assertClean(assert, text, where) {
  for (const [bad, re] of [['@', /@/], ['http', /http/i], ['eyJ', /eyJ/], ['a 7+ digit run', /\d{7,}/]]) {
    assert.ok(!re.test(text), `${where} contains ${bad}: ${text}`);
  }
}
function hostileData() {
  const run = (errors, started = new Date(NOW - 3 * HOUR).toISOString(), finished = new Date(NOW - 3 * HOUR + MIN).toISOString()) =>
    ({ started_at: started, finished_at: finished, errors });
  return clean({
    failed: ['usage', HOSTILE],
    usage: undefined,
    database: { ok: false, ms: 9, code: HOSTILE },
    database_error: HOSTILE,
    jobs: {
      cron_enabled: true,
      uptime_ms: 40 * HOUR,
      list: [
        job('daily_brief', run([HOSTILE, { type: 'workspaces', total: '08031234567', failed: 2, failed_ids: [HOSTILE], failed_steps: { x: HOSTILE } }])),
        job('evening_sweep', run([{ type: 'workspaces', total: HOSTILE, failed: '8031234567' }])),
        job('scheduled_messages', run([{ type: 'enumeration_failed', message: HOSTILE }], HOSTILE, null)),
        job('scheduled_campaigns', { started_at: new Date(NOW - 5 * HOUR).toISOString(), finished_at: null, errors: [HOSTILE] }),
        job('sales_velocity_snapshot', run([HOSTILE], new Date(NOW - 50 * HOUR).toISOString())),
      ],
    },
    migrations: [{ file: '135_platform_alerts.sql', applied: false }],
    notifications: { failed: 12, attempted: 20 },
    feed: { pdf: 3, uncaught: 1, rejections: 4 },
    starts: { last_hour: 4 },
    requests: { total: 100, s5xx: 30, window_minutes: 15 },
    ai_model: { status: 'key_rejected', detail: HOSTILE },
  });
}

async function runHostileInputTests({ assert, testAsync, section }) {
  section('Pre-pilot I — no address, phone number, link or token reaches an alert or an alert email, whatever the checks read');
  const pa = require('../services/platformAlerts');

  await testAsync('every alert title and detail is clean, with hostile text in run errors, codes, part names and counts', async () => {
    const { alerts } = pa.evaluate(hostileData());
    assert.ok(alerts.length >= 10, `most checks fire (${alerts.length})`);
    for (const a of alerts) { assertClean(assert, a.title, a.key); assertClean(assert, a.detail, a.key); }
  });

  await testAsync('the emails the cycle sends, and the digest, are clean too (and carry no link)', async () => {
    const clock = { now: NOW };
    const data = hostileData();
    data.database = { ok: true, ms: 9 };   // the store answers, so the alerts are stored and emailed
    delete data.database_error;
    const db = alertDb({ clock });
    const box = mailbox();
    await withEmail(true, () => withEnv({ db }, async () => {
      await pa.runCycle({ now: NOW, send: box.send, doPing: false, gatherImpl: async () => data });
      await pa.sendDigest({ now: NOW, send: box.send });
    }), { emailsPerHour: 100 });
    assert.ok(box.sent.length >= 10, `alerts and the digest were emailed (${box.sent.length})`);
    for (const m of box.sent) { assertClean(assert, m.subject, 'subject'); assertClean(assert, m.text, 'email'); }
    for (const r of db.tables.re_platform_alerts) { assertClean(assert, r.title, 'stored title'); assertClean(assert, r.detail, 'stored detail'); }
  });

  await testAsync('the database-unreachable fallback email is clean', async () => {
    const box = mailbox();
    pa._fallback.sent.clear(); pa._fallback.times = [];
    await withEmail(true, () => withEnv({ db: alertDb({ clock: { now: NOW } }) }, () =>
      pa.runCycle({ now: NOW, send: box.send, doPing: false, gatherImpl: async () => hostileData() })));
    assert.strictEqual(box.sent.length, 1);
    assertClean(assert, box.sent[0].subject + box.sent[0].text, 'fallback email');
    pa._fallback.sent.clear(); pa._fallback.times = [];
  });
}

// ── The cycle ─────────────────────────────────────────────────────────────────
async function runCycleTests({ assert, testAsync, section }) {
  section('Pre-pilot I — the cycle: one alert per key, emailed once when it opens, under the hourly cap, resolved when the check passes');
  const pa = require('../services/platformAlerts');
  const pdf = clean({ feed: { pdf: 2, uncaught: 0, rejections: 0 } });
  const cycle = (db, clock, data, box) => withEnv({ db }, () =>
    pa.runCycle({ now: clock.now, send: box.send, doPing: false, gatherImpl: async () => ({ ...data, now: clock.now }) }));

  await testAsync('before migrations/135: available:false, nothing raised or emailed', async () => {
    const clock = { now: NOW };
    const db = alertDb({ clock, fail: before135 });
    const box = mailbox();
    const r = await withEmail(true, () => cycle(db, clock, pdf, box));
    assert.strictEqual(r.available, false);
    assert.strictEqual(box.sent.length, 0);
    assert.ok(!db.calls.rpc.includes('re_raise_alert'));
  });

  await testAsync('a new alert is emailed once; the next cycle counts it and sends nothing', async () => {
    const clock = { now: NOW };
    const db = alertDb({ clock });
    const box = mailbox();
    await withEmail(true, async () => {
      const r1 = await cycle(db, clock, pdf, box);
      assert.deepStrictEqual([r1.available, r1.opened, r1.emailed], [true, 1, 1]);
      clock.now += 5 * MIN;
      const r2 = await cycle(db, clock, pdf, box);
      assert.deepStrictEqual([r2.opened, r2.emailed], [0, 0]);
    });
    assert.strictEqual(box.sent.length, 1);
    assert.ok(/^\[Archta alert\] Warning: PDF generation failed/.test(box.sent[0].subject));
    assert.strictEqual(box.sent[0].to, 'ops@example.com');
    const [row] = db.tables.re_platform_alerts;
    assert.deepStrictEqual([row.status, row.occurrences, row.email_status], ['open', 2, 'sent']);
    assert.strictEqual(db.tables.re_alert_deliveries.filter((d) => d.kind === 'alert').length, 1);
    assert.strictEqual(db.tables.re_alert_deliveries[0].status, 'sent');
  });

  await testAsync('a passing check resolves it; firing again opens a NEW alert and emails again', async () => {
    const clock = { now: NOW };
    const db = alertDb({ clock });
    const box = mailbox();
    await withEmail(true, async () => {
      await cycle(db, clock, pdf, box);
      clock.now += 5 * MIN;
      const ok = await cycle(db, clock, clean(), box);
      assert.strictEqual(ok.resolved, 1);
      clock.now += 5 * MIN;
      const again = await cycle(db, clock, pdf, box);
      assert.deepStrictEqual([again.opened, again.emailed], [1, 1]);
    });
    assert.deepStrictEqual(db.tables.re_platform_alerts.map((r) => r.status), ['resolved', 'open']);
    assert.ok(db.tables.re_platform_alerts[0].resolved_at);
    assert.strictEqual(box.sent.length, 2);
  });

  await testAsync('a check that could not run resolves nothing', async () => {
    const clock = { now: NOW };
    const db = alertDb({ clock });
    const box = mailbox();
    await withEmail(true, async () => {
      await cycle(db, clock, pdf, box);
      clock.now += 5 * MIN;
      const r = await cycle(db, clock, clean({ failed: ['feed'], feed: undefined }), box);
      assert.strictEqual(r.resolved, 0);
    });
    const pdfRow = db.tables.re_platform_alerts.find((r) => r.kind === 'pdf_failing');
    assert.strictEqual(pdfRow.status, 'open');
    assert.ok(db.tables.re_platform_alerts.some((r) => r.kind === 'alert_check_failed' && r.status === 'open'));
  });

  await testAsync('an acknowledged alert is still bumped and still resolves; it is never emailed again', async () => {
    const clock = { now: NOW };
    const db = alertDb({ clock });
    const box = mailbox();
    await withEmail(true, async () => {
      await cycle(db, clock, pdf, box);
      db.tables.re_platform_alerts[0].status = 'acknowledged';
      clock.now += 5 * MIN;
      await cycle(db, clock, pdf, box);
      assert.deepStrictEqual([db.tables.re_platform_alerts[0].status, db.tables.re_platform_alerts[0].occurrences], ['acknowledged', 2]);
      clock.now += 5 * MIN;
      await cycle(db, clock, clean(), box);
    });
    assert.strictEqual(db.tables.re_platform_alerts[0].status, 'resolved');
    assert.strictEqual(box.sent.length, 1);
  });

  await testAsync('the hourly cap: with 1 an hour the second new alert is marked capped and not sent', async () => {
    const clock = { now: NOW };
    const db = alertDb({ clock });
    const box = mailbox();
    await withEmail(true, async () => {
      const r = await cycle(db, clock, clean({ feed: { pdf: 1, uncaught: 0, rejections: 1 } }), box);
      assert.deepStrictEqual([r.opened, r.emailed], [2, 1]);
    }, { emailsPerHour: 1 });
    assert.strictEqual(box.sent.length, 1);
    assert.deepStrictEqual(db.tables.re_platform_alerts.map((r) => r.email_status).sort(), ['capped', 'sent']);
  });

  await testAsync('two instances raising the same alert send one email', async () => {
    const clock = { now: NOW };
    const db = alertDb({ clock });
    const box = mailbox();
    await withEmail(true, () => Promise.all([cycle(db, clock, pdf, box), cycle(db, clock, pdf, box)]));
    assert.strictEqual(db.tables.re_platform_alerts.length, 1);
    assert.strictEqual(box.sent.length, 1);
  });

  await testAsync('email not configured: the alert is stored and marked skipped with the reason', async () => {
    const clock = { now: NOW };
    const db = alertDb({ clock });
    const box = mailbox();
    const r = await withEmail(false, () => cycle(db, clock, pdf, box));
    assert.deepStrictEqual([r.opened, r.emailed, box.sent.length], [1, 0, 0]);
    const [row] = db.tables.re_platform_alerts;
    assert.strictEqual(row.email_status, 'skipped');
    assert.ok(/ADMIN_NOTIFY_EMAIL/.test(row.email_error));
  });

  await testAsync('a send that fails is recorded failed on the alert and on its delivery', async () => {
    const clock = { now: NOW };
    const db = alertDb({ clock });
    const box = mailbox({ status: 'failed', reason: 'Resend returned 403' });
    await withEmail(true, () => cycle(db, clock, pdf, box));
    assert.deepStrictEqual([db.tables.re_platform_alerts[0].email_status, db.tables.re_alert_deliveries[0].status], ['failed', 'failed']);
    assert.strictEqual(db.tables.re_platform_alerts[0].email_error, 'Resend returned 403');
  });

  await testAsync('an instance-scope alert is not resolved by one quiet cycle, only after 30 minutes unseen', async () => {
    const clock = { now: NOW };
    const db = alertDb({ clock });
    const box = mailbox();
    const errors = clean({ requests: { total: 100, s5xx: 40, window_minutes: 15 } });
    await withEmail(true, async () => {
      await cycle(db, clock, errors, box);
      clock.now += 5 * MIN;
      await cycle(db, clock, clean(), box);
      assert.strictEqual(db.tables.re_platform_alerts[0].status, 'open', '5 minutes quiet');
      clock.now += 26 * MIN;
      await cycle(db, clock, clean(), box);
    });
    assert.strictEqual(db.tables.re_platform_alerts[0].status, 'resolved', '31 minutes unseen');
  });

  await testAsync('database unreachable: one fallback email from memory, not a second; cleared once it answers', async () => {
    pa._fallback.sent.clear(); pa._fallback.times = [];
    const clock = { now: NOW };
    const db = alertDb({ clock });
    const box = mailbox();
    const down = clean({ database: { ok: false, ms: 10, code: 'PGRST301' } });
    await withEmail(true, async () => {
      const r1 = await cycle(db, clock, down, box);
      assert.strictEqual(r1.fallback_email, 'sent');
      clock.now += 5 * MIN;
      const r2 = await cycle(db, clock, down, box);
      assert.strictEqual(r2.fallback_email, 'already');
      assert.strictEqual(box.sent.length, 1);
      assert.ok(!db.calls.rpc.includes('re_raise_alert'), 'nothing is written while the store is down');
      clock.now += 5 * MIN;
      await cycle(db, clock, clean(), box);
      assert.strictEqual(pa._fallback.sent.size, 0, 'the database answered: a later outage is emailed again');
    });
    pa._fallback.sent.clear(); pa._fallback.times = [];
  });

  await testAsync('the cycle never throws: a failing raise is counted, the rest go on', async () => {
    const clock = { now: NOW };
    const db = alertDb({ clock });
    const raise = db.rpc;
    db.rpc = async (name, args) => (name === 're_raise_alert' && args.p_kind === 'pdf_failing'
      ? { data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } } : raise(name, args));
    const box = mailbox();
    const r = await withEmail(true, () => cycle(db, clock, clean({ feed: { pdf: 1, uncaught: 0, rejections: 1 } }), box));
    assert.deepStrictEqual(r.errors, ['pdf_failing: 57014']);
    assert.strictEqual(r.opened, 1);
    const thrown = await withEnv({ db }, () => pa.runCycle({ now: NOW, send: box.send, doPing: false, gatherImpl: async () => { throw new Error('x'); } }));
    assert.ok(thrown.errors.some((e) => /^cycle:/.test(e)));
  });
}

// ── The digest ────────────────────────────────────────────────────────────────
async function runDigestTests({ assert, testAsync, section }) {
  section('Pre-pilot I — the daily digest: once per Lagos day, even when all is clear, with no link');
  const pa = require('../services/platformAlerts');
  const oncePerDay = (tables) => (table, op) => (table === 're_alert_deliveries' && op === 'insert'
    && (tables.re_alert_deliveries || []).some((d) => d.kind === 'digest') ? { code: '23505', message: 'duplicate key value violates unique constraint' } : null);

  await testAsync('all clear is said in words; a second call the same day sends nothing', async () => {
    const tables = { re_platform_alerts: [], re_alert_deliveries: [] };
    const db = fakeDb(tables, { fail: oncePerDay(tables) });
    const box = mailbox();
    await withEmail(true, () => withEnv({ db }, async () => {
      const r1 = await pa.sendDigest({ now: NOW, send: box.send });
      assert.deepStrictEqual([r1.day, r1.status, r1.open], ['2026-12-20', 'sent', 0]);
      const r2 = await pa.sendDigest({ now: NOW + HOUR, send: box.send });
      assert.deepStrictEqual(r2, { already: true, day: '2026-12-20' });
    }));
    assert.strictEqual(box.sent.length, 1);
    assert.ok(/All clear/.test(box.sent[0].text));
    assert.ok(!/http/i.test(box.sent[0].text));
    assert.strictEqual(tables.re_alert_deliveries[0].status, 'sent');
  });

  await testAsync('lists open, acknowledged and resolved, and how many were not emailed', async () => {
    const at = (h) => new Date(NOW - h * HOUR).toISOString();
    const db = fakeDb({
      re_alert_deliveries: [],
      re_platform_alerts: [
        { severity: 'critical', title: 'Scheduled job "Daily brief" failed', status: 'open', first_seen_at: at(3), occurrences: 4, email_status: 'sent' },
        { severity: 'warning', title: 'PDF generation failed in the last hour', status: 'acknowledged', first_seen_at: at(5), occurrences: 2, email_status: 'capped' },
        { severity: 'warning', title: 'The database is slow', status: 'resolved', resolved_at: at(2), email_status: 'failed' },
        { severity: 'warning', title: 'Old', status: 'resolved', resolved_at: at(30), email_status: 'sent' },
      ],
    });
    const box = mailbox();
    await withEmail(true, () => withEnv({ db }, () => pa.sendDigest({ now: NOW, send: box.send })));
    const m = box.sent[0];
    assert.ok(/1 open, 1 acknowledged, 1 resolved/.test(m.subject));
    assert.ok(/Open \(1\):\n- Critical: Scheduled job "Daily brief" failed/.test(m.text));
    assert.ok(/Acknowledged, not yet resolved \(1\)/.test(m.text));
    assert.ok(/Resolved in the last 24 hours \(1\)/.test(m.text) && !/Old/.test(m.text));
    assert.ok(/2 alerts were not emailed individually/.test(m.text));
  });

  await testAsync('email off: the day is still claimed, marked skipped; before 135: available:false', async () => {
    const db = fakeDb({ re_platform_alerts: [], re_alert_deliveries: [] });
    const box = mailbox();
    const r = await withEmail(false, () => withEnv({ db }, () => pa.sendDigest({ now: NOW, send: box.send })));
    assert.deepStrictEqual([r.status, box.sent.length, db.tables.re_alert_deliveries[0].status], ['skipped', 0, 'skipped']);
    const pre = await withEmail(true, () => withEnv({ db: fakeDb({}, { fail: before135 }) }, () => pa.sendDigest({ now: NOW, send: box.send })));
    assert.deepStrictEqual(pre, { available: false });
  });
}

// ── list and acknowledge ──────────────────────────────────────────────────────
async function runAdminServiceTests({ assert, testAsync, section }) {
  section('Pre-pilot I — the operator\'s list (critical first) and acknowledge (logged, once)');
  const pa = require('../services/platformAlerts');
  const A = 'eeeeeeee-2222-4222-8222-000000000001';
  const rows = () => [
    { id: 'w-open', severity: 'warning', status: 'open', title: 'w', last_seen_at: '2026-12-20T09:59:00Z' },
    { id: 'c-ack', severity: 'critical', status: 'acknowledged', title: 'c ack', last_seen_at: '2026-12-20T09:58:00Z' },
    { id: 'c-open', severity: 'critical', status: 'open', title: 'c', last_seen_at: '2026-12-20T09:00:00Z' },
    { id: 'gone', severity: 'critical', status: 'resolved', title: 'r', resolved_at: '2026-12-20T09:30:00Z', first_seen_at: '2026-12-20T08:00:00Z', email_status: 'capped' },
  ];

  await testAsync('list: before 135 available:false; after, critical first, counts, and email state without the key', async () => {
    const pre = await withEmail(true, () => withEnv({ db: fakeDb({}, { fail: before135 }) }, () => pa.list({ now: NOW })));
    assert.deepStrictEqual([pre.available, pre.open, pre.email.configured], [false, [], true]);
    const db = fakeDb({ re_platform_alerts: rows(), re_alert_deliveries: [{ kind: 'digest', digest_day: '2026-12-20', status: 'sent', created_at: '2026-12-20T07:30:00Z' }] });
    const l = await withEmail(false, () => withEnv({ db }, () => pa.list({ now: NOW })));
    assert.deepStrictEqual(l.open.map((a) => a.id), ['c-open', 'c-ack', 'w-open']);
    assert.deepStrictEqual(l.counts, { open: 2, acknowledged: 1 });
    assert.deepStrictEqual(l.resolved.map((a) => a.id), ['gone']);
    assert.strictEqual(l.email.configured, false);
    assert.ok(/ADMIN_NOTIFY_EMAIL/.test(l.email.problem));
    assert.strictEqual(l.last_digest.digest_day, '2026-12-20');
    assert.ok(!/re_test_key|ping/i.test(JSON.stringify(l.email)));
  });

  await testAsync('list never returns the dead-man\'s switch URL', async () => {
    const env = require('../config/env');
    const l = await patched(env.alerts, { pingUrl: 'https://hc-ping.example/SECRET-UUID-1234' }, () =>
      withEnv({ db: fakeDb({ re_platform_alerts: [], re_alert_deliveries: [] }) }, () => pa.list({ now: NOW })));
    assert.strictEqual(l.ping.configured, true);
    assert.ok(!/SECRET-UUID|hc-ping/.test(JSON.stringify(l)));
  });

  await testAsync('acknowledge: 200 and an admin action; a second time 409; unknown 404; a bad id 400; before 135 503', async () => {
    const db = fakeDb({ re_platform_alerts: [{ id: A, alert_key: 'pdf_failing', title: 'PDF generation failed in the last hour', status: 'open' }], re_admin_actions: [] });
    await withEnv({ db }, async () => {
      assert.deepStrictEqual(await pa.acknowledge({ id: A, actor: '  Tolu  ' }), { id: A, status: 'acknowledged' });
      const err = (p) => p.then(() => null, (e) => e);
      const again = await err(pa.acknowledge({ id: A }));
      assert.deepStrictEqual([again.statusCode, again.code], [409, 'ALERT_NOT_OPEN']);
      assert.strictEqual((await err(pa.acknowledge({ id: 'eeeeeeee-2222-4222-8222-000000000099' }))).statusCode, 404);
      assert.strictEqual((await err(pa.acknowledge({ id: 'nope' }))).statusCode, 400);
    });
    const row = db.tables.re_platform_alerts[0];
    assert.deepStrictEqual([row.status, row.acknowledged_by, Boolean(row.acknowledged_at)], ['acknowledged', 'Tolu', true]);
    assert.strictEqual(db.tables.re_admin_actions.length, 1);
    assert.strictEqual(db.tables.re_admin_actions[0].action, 'alert.acknowledged');
    assert.deepStrictEqual(db.tables.re_admin_actions[0].metadata, { alert_id: A, alert_key: 'pdf_failing' });
    const pre = await withEnv({ db: fakeDb({}, { fail: before135 }) }, () => pa.acknowledge({ id: A }).then(() => null, (e) => e));
    assert.deepStrictEqual([pre.statusCode, pre.code], [503, 'ALERTS_NOT_SET_UP']);
    assert.ok(/migrations\/135/.test(pre.publicMessage), 'the operator is told what to apply, past the 5xx message filter');
  });

  await testAsync('recordStart writes one row per boot and is silent before 135', async () => {
    const db = fakeDb({ re_process_starts: [] });
    await withEnv({ db }, () => pa.recordStart());
    assert.strictEqual(db.tables.re_process_starts.length, 1);
    assert.strictEqual(db.tables.re_process_starts[0].instance_id, pa.INSTANCE_ID);
    await withEnv({ db: fakeDb({}, { fail: before135 }) }, async (errors) => { await pa.recordStart(); assert.deepStrictEqual(errors, []); });
  });
}

// ── The dead-man's switch ─────────────────────────────────────────────────────
async function runPingTests({ assert, testAsync, section }) {
  section('Pre-pilot I — the dead-man\'s switch: fetched when set, never fails anything, the URL never logged');
  const pa = require('../services/platformAlerts');
  const env = require('../config/env');
  const URL_SECRET = 'https://hc-ping.example/aaaa-SECRET-bbbb';
  const quiet = async (fn) => {
    const out = { log: console.log, warn: console.warn, error: console.error };
    const lines = [];
    console.log = console.warn = console.error = (...a) => lines.push(a.map(String).join(' '));
    try { return { value: await fn(), lines }; } finally { Object.assign(console, out); }
  };

  await testAsync('unset: no fetch at all', async () => {
    let calls = 0;
    const r = await patched(env.alerts, { pingUrl: '' }, () => pa.ping({ fetchImpl: async () => { calls += 1; return { ok: true }; } }));
    assert.deepStrictEqual([r.pinged, calls], [false, 0]);
  });

  await testAsync('not an http(s) URL: no fetch, state says so', async () => {
    let calls = 0;
    const r = await patched(env.alerts, { pingUrl: 'ftp://hc.example/x' }, () => pa.ping({ fetchImpl: async () => { calls += 1; } }));
    assert.deepStrictEqual([r.pinged, calls, pa._pingState.ok], [false, 0, false]);
    assert.ok(/not an http/.test(pa._pingState.detail));
  });

  await testAsync('ok, a non-2xx answer, and a connection failure: recorded, never thrown, URL never printed', async () => {
    await patched(env.alerts, { pingUrl: URL_SECRET }, async () => {
      const seen = [];
      const ok = await quiet(() => pa.ping({ fetchImpl: async (u, o) => { seen.push([u, o.method]); return { ok: true, status: 200 }; } }));
      assert.deepStrictEqual([ok.value, seen], [{ pinged: true, ok: true }, [[URL_SECRET, 'GET']]]);
      const bad = await quiet(() => pa.ping({ fetchImpl: async () => ({ ok: false, status: 503 }) }));
      assert.deepStrictEqual([bad.value.ok, pa._pingState.detail], [false, 'answered 503']);
      const down = await quiet(() => pa.ping({ fetchImpl: async () => { throw new TypeError(`fetch failed for ${URL_SECRET}`); } }));
      assert.deepStrictEqual([down.value.ok, pa._pingState.detail], [false, 'could not connect']);
      for (const line of [...ok.lines, ...bad.lines, ...down.lines]) assert.ok(!/SECRET|hc-ping/.test(line), line);
      assert.ok(!/SECRET/.test(JSON.stringify(pa._pingState)));
    });
  });

  await testAsync('a completed cycle pings; Check now (doPing:false) and a cycle with errors do not', async () => {
    let pings = 0;
    const saved = global.fetch;
    global.fetch = async () => { pings += 1; return { ok: true, status: 200 }; };
    try {
      await patched(env.alerts, { pingUrl: URL_SECRET }, async () => {
        const db = alertDb({ clock: { now: NOW } });
        await withEnv({ db }, () => pa.runCycle({ now: NOW, send: mailbox().send, gatherImpl: async () => clean() }));
        assert.strictEqual(pings, 1);
        await withEnv({ db }, () => pa.runCycle({ now: NOW, send: mailbox().send, doPing: false, gatherImpl: async () => clean() }));
        assert.strictEqual(pings, 1);
        const broken = fakeDb({ re_platform_alerts: [] }, { fail: (t, op) => (op === 'update' ? { code: '57014', message: 'timeout' } : null) });
        await withEnv({ db: broken }, () => pa.runCycle({ now: NOW, send: mailbox().send, gatherImpl: async () => clean() }));
        assert.strictEqual(pings, 1, 'a cycle that could not resolve is not a heartbeat');
      });
    } finally { global.fetch = saved; }
  });
}

// ── The jobs ping only after a clean run ──────────────────────────────────────
async function runJobPingTests({ assert, test, testAsync, section }) {
  section('Pre-pilot I — a scheduled job pings the dead-man\'s switch only after a clean run');
  const daily = require('../jobs/daily');
  const env = require('../config/env');

  test('cronRunHasFailures: a throw, an unreadable list or a failed workspace; not a truncation or a clean run', () => {
    assert.strictEqual(daily.cronRunHasFailures([]), false);
    assert.strictEqual(daily.cronRunHasFailures(undefined), false);
    assert.strictEqual(daily.cronRunHasFailures(['boom']), true);
    assert.strictEqual(daily.cronRunHasFailures([{ type: 'enumeration_failed' }]), true);
    assert.strictEqual(daily.cronRunHasFailures([{ type: 'workspaces', failed: 1 }]), true);
    assert.strictEqual(daily.cronRunHasFailures([{ type: 'workspaces', failed: 0 }, { type: 'paystack_truncated' }]), false);
  });

  await testAsync('recordedRun: a clean run pings once; failed workspaces and a throw do not', async () => {
    let pings = 0;
    const saved = global.fetch;
    global.fetch = async () => { pings += 1; return { ok: true, status: 200 }; };
    try {
      await patched(env.alerts, { pingUrl: 'https://hc-ping.example/x' }, () => withEnv({ db: fakeDb({ re_cron_runs: [] }) }, async () => {
        await daily.recordedRun('daily_brief', async () => ({ orgs: 2, workspaces: { total: 2, succeeded: 2, failed: [] } }));
        assert.strictEqual(pings, 1);
        await daily.recordedRun('daily_brief', async () => ({ orgs: 2, workspaces: { total: 2, succeeded: 1, failed: [{ id: 'o', steps: ['brief'] }] } }));
        assert.strictEqual(pings, 1);
        await daily.recordedRun('daily_brief', async () => { throw new Error('boom'); }).catch(() => {});
        assert.strictEqual(pings, 1);
      }));
    } finally { global.fetch = saved; }
  });

  test('the alert jobs are scheduled from env (RE_ALERTS_CRON, RE_ALERTS_DIGEST_CRON) and never throw out of node-cron', () => {
    const all = daily.buildSchedule();
    const a = all.find((e) => e.key === 'platformAlerts');
    const d = all.find((e) => e.key === 'platformAlertsDigest');
    assert.deepStrictEqual([a.expression, d.expression], [env.cron.alertsSchedule, env.cron.alertsDigestSchedule]);
    assert.strictEqual(env.cron.alertsSchedule, '*/5 * * * *');
    assert.strictEqual(env.cron.alertsDigestSchedule, '30 8 * * *');
    assert.strictEqual(d.options.timezone, 'Africa/Lagos');
    const src = read('src/jobs/daily.js');
    assert.ok(/runPlatformAlerts\(\)\.catch/.test(src) && /runPlatformAlertsDigest\(\)\.catch/.test(src));
  });
}

// ── PDF failures and the request counter ──────────────────────────────────────
async function runPdfAndStatsTests({ assert, test, testAsync, section }) {
  section('Pre-pilot I — a failed PDF render is filed by name and code only; the 5xx counter counts and forgets');
  const pdf = require('../services/pdfAdapter');
  const ces = require('../services/clientErrorService');
  const { createRequestStats, countResponses } = require('../utils/requestStats');

  test('renderFailureSummary drops the message (it can quote the receipt)', () => {
    const e = Object.assign(new Error('Receipt for ada@example.com 08031234567 failed'), { code: 'ERR_TIMEOUT' });
    assert.strictEqual(pdf.renderFailureSummary(e), 'PDF render failed: Error [ERR_TIMEOUT]');
    const t = Object.assign(new Error('x'), { name: 'TimeoutError' });
    assert.strictEqual(pdf.renderFailureSummary(t), 'PDF render failed: TimeoutError');
    const hostile = Object.assign(new Error('x'), { name: 'ada@example.com', code: 'eyJ.abc' });
    assert.strictEqual(pdf.renderFailureSummary(hostile), 'PDF render failed: Error');
    assert.strictEqual(pdf.renderFailureSummary(null), 'PDF render failed: Error');
  });

  await testAsync('renderHtmlToPdf files the failure as a JOB pdf warning and still rejects', async () => {
    const filed = [];
    const boom = Object.assign(new Error('page for ada@example.com'), { code: 'ERR_X' });
    const err = await patched(ces, { reportJobWarning: async (...a) => { filed.push(a); } }, () =>
      pdf.renderHtmlToPdf('<p>x</p>', { pool: { render: async () => { throw boom; } }, orgId: 'org-1' }).then(() => null, (e) => e));
    assert.strictEqual(err, boom);
    assert.deepStrictEqual(filed, [['pdf', 'PDF render failed: Error [ERR_X]', { orgId: 'org-1' }]]);
  });

  test('requestStats counts 5xx and everything, and forgets what is older than 15 minutes', () => {
    const s = createRequestStats();
    s.record(200, NOW); s.record(500, NOW); s.record(503, NOW + MIN); s.record(404, NOW + 2 * MIN);
    assert.deepStrictEqual(s.snapshot(NOW + 2 * MIN), { total: 4, s5xx: 2, window_minutes: 15 });
    assert.deepStrictEqual(s.snapshot(NOW + 15 * MIN), { total: 2, s5xx: 1, window_minutes: 15 }, 'the first minute has left the window');
    assert.deepStrictEqual(s.snapshot(NOW + 40 * MIN), { total: 0, s5xx: 0, window_minutes: 15 });
  });

  test('countResponses counts each response once it is sent, and is mounted early in server.js', () => {
    const { requestStats } = require('../utils/requestStats');
    const before = requestStats.snapshot();
    const res = new EventEmitter();
    res.statusCode = 502;
    let nexted = false;
    countResponses({}, res, () => { nexted = true; });
    res.emit('finish');
    const after = requestStats.snapshot();
    assert.ok(nexted);
    assert.deepStrictEqual([after.total - before.total, after.s5xx - before.s5xx], [1, 1]);
    const src = read('server.js');
    assert.ok(src.indexOf('countResponses') > 0 && src.indexOf('app.use(countResponses)') < src.indexOf("'/api/webhooks'"), 'before the routes');
    assert.ok(/platformAlerts['"]?\)?\.recordStart\(\)/.test(src), 'the boot is recorded');
  });
}

// ── The admin API ─────────────────────────────────────────────────────────────
async function runAdminRouteTests({ assert, testAsync, section }) {
  section('Pre-pilot I — the admin Alerts API: behind ADMIN_SECRET; list, check now, acknowledge');
  const env = require('../config/env');
  const SECRET = 'z'.repeat(48);
  const A = 'eeeeeeee-3333-4333-8333-000000000001';
  const app = () => errorApp('/admin', require('../routes/admin'));
  // The admin router's credential limiter is one per process, and earlier suites in this run
  // have spent its failed attempts. Start this section from a fresh count for the loopback
  // address (the limiter itself is untouched), and leave it fresh behind us.
  const resetLimiter = () => {
    for (const layer of require('../routes/admin').stack) {
      if (layer.handle && typeof layer.handle.resetKey === 'function') for (const k of ['127.0.0.1', '::ffff:127.0.0.1', '::1']) layer.handle.resetKey(k);
    }
  };
  resetLimiter();
  const fixture = () => {
    const db = alertDb({ clock: { now: Date.now() }, tables: {
      re_platform_alerts: [{ id: A, alert_key: 'restarts', kind: 'restarts', severity: 'warning', scope: 'database', title: 'The server started 3 times in the last hour', status: 'open', last_seen_at: new Date().toISOString() }],
      schema_migrations: [], re_cron_runs: [], re_notifications: [], re_client_errors: [], re_process_starts: [],
    } });
    const rpc = db.rpc;
    db.rpc = async (name, args) => (name === 're_platform_usage' ? { data: { db_bytes: 1024, storage_bytes: 0, storage_objects: 0 }, error: null } : rpc(name, args));
    return db;
  };

  await testAsync('without the admin secret every Alerts route is refused', async () => {
    await patched(env, { adminSecret: SECRET, adminSecretIsWeak: false }, () => serve(app(), fixture(), async (go) => {
      for (const [m, u] of [['GET', '/admin/alerts'], ['POST', '/admin/alerts/check'], ['POST', `/admin/alerts/${A}/acknowledge`]]) {
        assert.strictEqual((await go(m, u)).status, 401, `${m} ${u}`);
        assert.strictEqual((await go(m, u, { token: 'y'.repeat(48) })).status, 401, `${m} ${u} wrong secret`);
      }
    }));
  });

  await testAsync('GET lists, acknowledge answers 200 then 409, POST check runs a cycle (no ping) and resolves what passes', async () => {
    const db = fixture();
    let pings = 0;
    const saved = global.fetch;
    global.fetch = async () => { pings += 1; return { ok: true, status: 200 }; };
    try {
      await patched(env, { adminSecret: SECRET, adminSecretIsWeak: false }, () => withEmail(false, () => serve(app(), db, async (go) => {
        const l = await go('GET', '/admin/alerts', { token: SECRET });
        assert.deepStrictEqual([l.status, l.body.available, l.body.counts.open], [200, true, 1]);
        const a1 = await go('POST', `/admin/alerts/${A}/acknowledge`, { token: SECRET, body: { actor: 'Ops' } });
        assert.deepStrictEqual([a1.status, a1.body.status], [200, 'acknowledged']);
        const a2 = await go('POST', `/admin/alerts/${A}/acknowledge`, { token: SECRET });
        assert.deepStrictEqual([a2.status, a2.body.code], [409, 'ALERT_NOT_OPEN']);
        const c = await go('POST', '/admin/alerts/check', { token: SECRET });
        assert.strictEqual(c.status, 200);
        assert.deepStrictEqual(Object.keys(c.body).sort(), ['available', 'emailed', 'errors', 'failed_checks', 'firing', 'opened', 'resolved']);
        assert.strictEqual(c.body.available, true);
        assert.strictEqual(typeof c.body.errors, 'number', 'a count, never the error text');
        assert.ok(c.body.resolved >= 1, 'the restarts check passed, so the acknowledged alert resolved');
        assert.strictEqual(db.tables.re_platform_alerts.find((r) => r.id === A).status, 'resolved');
        const bad = await go('POST', '/admin/alerts/not-an-id/acknowledge', { token: SECRET });
        assert.strictEqual(bad.status, 400);
      }), { pingUrl: 'https://hc-ping.example/x' }));
    } finally { global.fetch = saved; }
    assert.strictEqual(pings, 0, 'Check now is not a heartbeat');
    assert.ok(db.tables.re_admin_actions.some((r) => r.action === 'alert.acknowledged'));
    resetLimiter();
  });
}

// ── The browser ───────────────────────────────────────────────────────────────
function runBrowserSourceTests({ assert, test, section }) {
  section('Pre-pilot I — Admin → Health: the Alerts card first, and a count on the Health menu entry');
  const js = read('frontend/admin.js');
  const html = read('frontend/admin.html');

  test('the Alerts card is painted first on Health, with Check now, Acknowledge (in a modal) and the before-135 notice', () => {
    const paint = js.slice(js.indexOf('alertsCard(d.alerts)') - 200, js.indexOf('alertsCard(d.alerts)') + 40);
    assert.ok(/alertsCard\(d\.alerts\)/.test(paint));
    assert.ok(/id="btn-alerts-check"/.test(js) && /'\/alerts\/check'/.test(js));
    assert.ok(/data-ack-alert=/.test(js) && /'\/alerts\/' \+ encodeURIComponent\(id\) \+ '\/acknowledge'/.test(js));
    assert.ok(/openModal\(\{\s*title: 'Acknowledge this alert\?'/.test(js));
    assert.ok(/apply migrations\/135_platform_alerts\.sql/.test(js));
  });

  test('every alert field painted is escaped', () => {
    const card = js.slice(js.indexOf('function alertsCard('), js.indexOf('function wireAlerts('));
    for (const f of ['x.title', 'x.detail', 'x.acknowledged_by', 'x.id', 'a.email.problem', 'a.ping.detail']) {
      assert.ok(card.includes(`esc(${f}`), `${f} is escaped`);
      assert.ok(!new RegExp(`'\\s*\\+\\s*${f.replace('.', '\\.')}\\s*\\+`).test(card), `${f} is never concatenated raw`);
    }
  });

  test('the Health menu entry carries the open count, hidden at zero', () => {
    assert.ok(/<span class="nav-count" id="nav-health-count" hidden><\/span>/.test(html));
    assert.ok(/function refreshAlertCount\(\)/.test(js) && /badge\.hidden = !\(n > 0\)/.test(js));
  });

  test('SHELL_CACHE moved for the admin change (archta-shell-v43 or later)', () => {
    const m = /SHELL_CACHE\s*=\s*'archta-shell-v(\d+)'/.exec(read('frontend/service-worker.js'));
    assert.ok(m && Number(m[1]) >= 43);
  });
}

module.exports = { run };
