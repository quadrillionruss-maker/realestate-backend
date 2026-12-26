// migrationGap.logic.js — the migration-gap session (2026-12-20/21): staging ran on a database
// that was behind the code. Called from logic.test.js with that file's own helpers. Offline.
//
//   * projectHealthService's rep-activity signal (it filtered re_tasks on a column no migration
//     ever created, so it read zero finished tasks for every project, always).
//   * (further sections are added by the later tasks of the session: forecast snapshot idempotency,
//     the pending-migration guard.)
'use strict';
const { fakeDb, withEnv } = require('./prepilotD.logic');

const DAY = 24 * 60 * 60 * 1000;
const ORG = '11111111-1111-4111-8111-111111111111';
const OTHER_ORG = '22222222-2222-4222-8222-222222222222';
const PROJECT = 'aaaaaaaa-0000-4000-8000-000000000001';
const OTHER_PROJECT = 'aaaaaaaa-0000-4000-8000-000000000002';

// The columns re_tasks really has (migrations/003 and later; PGlite prints exactly these).
// There is no updated_at and no completed_at.
const RE_TASKS_COLUMNS = ['id', 'organization_id', 'assigned_to', 'related_reservation_id', 'title', 'notes',
  'due_date', 'status', 'source', 'created_at', 'deleted_at', 'deleted_by'];

// Real Postgres answers 42703 for a filter on a column the table does not have; the in-memory
// database does not (it just finds nothing). This wrapper makes it do what Postgres does, for
// re_tasks, so the old `.gte('updated_at', ...)` fails here the way it failed on staging.
function strictTasks(db) {
  const from = (table) => {
    const b = db.from(table);
    if (table !== 're_tasks') return b;
    let bad = null;
    for (const name of ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'in', 'is', 'not', 'order']) {
      const orig = b[name];
      b[name] = (c, ...rest) => {
        if (!RE_TASKS_COLUMNS.includes(String(c).split('.')[0])) bad = String(c);
        orig(c, ...rest);
        return b;
      };
    }
    const origThen = b.then;
    b.then = (resolve, reject) => (bad
      ? Promise.resolve({ data: null, error: { code: '42703', message: `column re_tasks.${bad} does not exist` } }).then(resolve, reject)
      : origThen(resolve, reject));
    return b;
  };
  return { ...db, from };
}

function seed({ now, extraTasks = [], extraAudit = [] }) {
  const iso = (daysAgo) => new Date(now - daysAgo * DAY).toISOString();
  const entry = (taskId, daysAgo, to = 'done', org = ORG) => ({
    id: `audit-${taskId}-${daysAgo}-${to}`, organization_id: org, action: 'task.status_changed', entity_type: 're_tasks',
    entity_id: taskId, metadata: { from: 'open', to }, created_at: iso(daysAgo),
  });
  return {
    re_units: [
      { id: 'u1', organization_id: ORG, project_id: PROJECT },
      { id: 'u2', organization_id: ORG, project_id: PROJECT },
      { id: 'u9', organization_id: ORG, project_id: OTHER_PROJECT },
    ],
    re_reservations: [
      { id: 'r1', organization_id: ORG, unit_id: 'u1', customer_id: 'c1' },
      { id: 'r2', organization_id: ORG, unit_id: 'u2', customer_id: 'c2' },
      { id: 'r9', organization_id: ORG, unit_id: 'u9', customer_id: 'c9' },
    ],
    re_activities: [],
    re_tasks: [
      // finished by a person 2 days ago
      { id: 't-done-recent', organization_id: ORG, related_reservation_id: 'r1', status: 'done', source: 'manual' },
      // finished 3 days ago, on the project's other reservation
      { id: 't-done-recent-2', organization_id: ORG, related_reservation_id: 'r2', status: 'done', source: 'ai' },
      // finished 45 days ago: outside the 30-day window
      { id: 't-done-old', organization_id: ORG, related_reservation_id: 'r1', status: 'done', source: 'manual' },
      // closed, then reopened: not finished now
      { id: 't-reopened', organization_id: ORG, related_reservation_id: 'r1', status: 'open', source: 'manual' },
      // closed, then dismissed
      { id: 't-dismissed', organization_id: ORG, related_reservation_id: 'r1', status: 'dismissed', source: 'manual' },
      // done on a different project's reservation
      { id: 't-other-project', organization_id: ORG, related_reservation_id: 'r9', status: 'done', source: 'manual' },
      // done and recent, but in another workspace
      { id: 't-other-org', organization_id: OTHER_ORG, related_reservation_id: 'r1', status: 'done', source: 'manual' },
      // done with no audit entry at all: closed by the system (rentalService), not by a person
      { id: 't-system', organization_id: ORG, related_reservation_id: 'r1', status: 'done', source: 'ai' },
      ...extraTasks,
    ],
    re_audit_log: [
      entry('t-done-recent', 2), entry('t-done-recent-2', 3), entry('t-done-old', 45),
      entry('t-reopened', 4), entry('t-dismissed', 5),
      entry('t-other-project', 2), entry('t-other-org', 2, 'done', OTHER_ORG),
      // a reopen entry is not a completion
      entry('t-done-recent', 1, 'open'),
      ...extraAudit,
    ],
  };
}

async function run({ assert, test, testAsync, section }) {
  section('Migration gap — rep-activity signal reads finished tasks (re_tasks has no updated_at)');
  const health = require('../services/projectHealthService');
  const NOW = Date.now();

  test('the guard column list is the real one: re_tasks has no updated_at or completed_at', () => {
    assert.ok(!RE_TASKS_COLUMNS.includes('updated_at'));
    assert.ok(!RE_TASKS_COLUMNS.includes('completed_at'));
  });

  await testAsync('the strict stand-in reproduces the bug: the old filter on re_tasks.updated_at errors with 42703', async () => {
    const db = strictTasks(fakeDb(seed({ now: NOW })));
    const r = await db.from('re_tasks').select('id, related_reservation_id')
      .eq('organization_id', ORG).eq('status', 'done').gte('updated_at', new Date(NOW - 30 * DAY).toISOString());
    assert.strictEqual(r.error && r.error.code, '42703');
    const ok = await db.from('re_tasks').select('id').eq('organization_id', ORG).eq('status', 'done');
    assert.strictEqual(ok.error, null);
    assert.ok(ok.data.length > 0);
  });

  await testAsync('a finished task counts: one recent completion on the project is 1 task and 2 points of 20', async () => {
    const tables = seed({ now: NOW });
    // keep only one finished task for this project
    tables.re_tasks = tables.re_tasks.filter((t) => t.id === 't-done-recent');
    tables.re_audit_log = tables.re_audit_log.filter((e) => e.entity_id === 't-done-recent' && e.metadata.to === 'done');
    await withEnv({ db: strictTasks(fakeDb(tables)) }, async () => {
      const r = await health.repActivityLevel(ORG, { id: PROJECT });
      assert.strictEqual(r.tasks_completed, 1);
      assert.strictEqual(r.points, 2, 'one touch of ten earns 2 of the 20 points');
    });
  });

  await testAsync('only a person\'s completion inside the window, still done, on this project and this workspace, counts', async () => {
    await withEnv({ db: strictTasks(fakeDb(seed({ now: NOW }))) }, async () => {
      const r = await health.repActivityLevel(ORG, { id: PROJECT });
      // t-done-recent and t-done-recent-2. Not: the 45-day-old one, the reopened and dismissed ones,
      // the other project's, the other workspace's, and the one the system closed (no entry).
      assert.strictEqual(r.tasks_completed, 2);
      assert.strictEqual(r.points, 4);
      const other = await health.repActivityLevel(ORG, { id: OTHER_PROJECT });
      assert.strictEqual(other.tasks_completed, 1, 'the other project sees only its own reservation\'s task');
    });
  });

  await testAsync('tasks and logged activities add up, and ten touches earn the full 20', async () => {
    const extraTasks = []; const extraAudit = [];
    for (let i = 0; i < 6; i += 1) {
      extraTasks.push({ id: `t-extra-${i}`, organization_id: ORG, related_reservation_id: 'r2', status: 'done', source: 'manual' });
      extraAudit.push({ id: `a-extra-${i}`, organization_id: ORG, action: 'task.status_changed', entity_type: 're_tasks',
        entity_id: `t-extra-${i}`, metadata: { from: 'open', to: 'done' }, created_at: new Date(NOW - 2 * DAY).toISOString() });
    }
    const tables = seed({ now: NOW, extraTasks, extraAudit });
    tables.re_activities = Array.from({ length: 5 }, (_, i) => ({ id: `act-${i}`, organization_id: ORG, customer_id: 'c1', created_at: new Date(NOW - DAY).toISOString(), deleted_at: null }));
    await withEnv({ db: strictTasks(fakeDb(tables)) }, async () => {
      const r = await health.repActivityLevel(ORG, { id: PROJECT });
      assert.strictEqual(r.tasks_completed, 8);
      assert.strictEqual(r.activities_logged, 5);
      assert.strictEqual(r.points, 20);
    });
  });

  await testAsync('more than one completion entry for the same task counts the task once', async () => {
    const tables = seed({ now: NOW });
    tables.re_audit_log.push({ id: 'dup', organization_id: ORG, action: 'task.status_changed', entity_type: 're_tasks',
      entity_id: 't-done-recent', metadata: { from: 'open', to: 'done' }, created_at: new Date(NOW - 3 * DAY).toISOString() });
    await withEnv({ db: strictTasks(fakeDb(tables)) }, async () => {
      const r = await health.repActivityLevel(ORG, { id: PROJECT });
      assert.strictEqual(r.tasks_completed, 2);
    });
  });

  await testAsync('more finished tasks than one lookup holds are all read (chunked), none dropped', async () => {
    const extraTasks = []; const extraAudit = [];
    for (let i = 0; i < 450; i += 1) {
      extraTasks.push({ id: `t-bulk-${i}`, organization_id: ORG, related_reservation_id: 'r1', status: 'done', source: 'manual' });
      extraAudit.push({ id: `a-bulk-${i}`, organization_id: ORG, action: 'task.status_changed', entity_type: 're_tasks',
        entity_id: `t-bulk-${i}`, metadata: { from: 'open', to: 'done' }, created_at: new Date(NOW - DAY).toISOString() });
    }
    const since = new Date(NOW - 30 * DAY).toISOString();
    await withEnv({ db: strictTasks(fakeDb(seed({ now: NOW, extraTasks, extraAudit }))) }, async () => {
      const tasks = await health.completedTasksSince(ORG, since);
      // Workspace-wide (the project is chosen afterwards): 450 bulk + the two recent ones on this
      // project + the recent one on the other project. Not the old, reopened, dismissed, system-closed
      // or other-workspace ones.
      assert.strictEqual(tasks.length, 453);
      assert.strictEqual(new Set(tasks.map((t) => t.id)).size, 453, 'each task once');
    });
  });

  await testAsync('an unreadable audit log reads as no finished tasks and says so — never throws, never silent', async () => {
    const db = fakeDb(seed({ now: NOW }), { fail: (table) => (table === 're_audit_log' ? { code: '57014', message: 'canceling statement due to statement timeout' } : null) });
    await withEnv({ db: strictTasks(db) }, async (errors) => {
      const warned = [];
      const saved = console.warn;
      console.warn = (...a) => warned.push(a.join(' '));
      try {
        const r = await health.repActivityLevel(ORG, { id: PROJECT });
        assert.strictEqual(r.tasks_completed, 0);
      } finally { console.warn = saved; }
      assert.ok(warned.some((w) => /could not read finished tasks from the audit log/.test(w)), 'the failure is logged');
    });
  });

  test('projectHealthService no longer names a re_tasks column that does not exist', () => {
    const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'services', 'projectHealthService.js'), 'utf8');
    assert.ok(!/re_tasks'\)[\s\S]{0,200}updated_at/.test(src), 'no updated_at filter on re_tasks');
  });

  // ── In-flight work and the harness's wait before teardown (Task 7: the four FK refusals) ──────
  section('migration gap: background work is visible, and a teardown waits for it');
  const inflight = require('../utils/inflight');
  const { quiesce } = require('../../tests/e2e/support/quiesce');
  const express = require('express');
  const http = require('http');
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  await testAsync('inflight: a request being answered is counted until it ends; /health and /api/admin never count themselves', async () => {
    let release; const held = new Promise((r) => { release = r; });
    const app = express(); app.use(inflight.requestCounter());
    app.get('/api/re/slow', async (_q, res) => { await held; res.json({ ok: true }); });
    app.get('/health', (_q, res) => res.json(inflight.snapshot()));
    app.get('/api/admin/background', (_q, res) => res.json(inflight.snapshot()));
    const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    const port = server.address().port;
    const get = (p) => new Promise((resolve, reject) => http.get({ host: '127.0.0.1', port, path: p }, (res) => { let d = ''; res.on('data', (c) => { d += c; }); res.on('end', () => resolve(JSON.parse(d))); }).on('error', reject));
    try {
      const slow = get('/api/re/slow');
      await wait(60);
      assert.strictEqual((await get('/api/admin/background')).requests_in_flight, 1, 'the slow request is in flight; the poll itself is not counted');
      assert.strictEqual((await get('/health')).requests_in_flight, 1);
      release(); await slow; await wait(30);
      assert.strictEqual(inflight.snapshot().requests_in_flight, 0);
    } finally { await new Promise((r) => server.close(r)); }
  });

  await testAsync('inflight: track() holds a task until it settles (resolved or rejected), changes nothing about the promise, counts by label', async () => {
    let ok; let bad;
    const p1 = new Promise((r) => { ok = r; }); const p2 = new Promise((_, r) => { bad = r; });
    const t1 = inflight.track(p1, 'receipt-render'); const t2 = inflight.track(p2, 'receipt-render');
    assert.strictEqual(t1, p1, 'the same promise comes back');
    assert.deepStrictEqual(inflight.snapshot().by_label, { 'receipt-render': 2 });
    assert.strictEqual(inflight.snapshot().background_tasks, 2);
    ok('x'); await wait(10);
    assert.strictEqual(inflight.snapshot().background_tasks, 1);
    bad(new Error('render failed')); await t2.catch(() => {}); await wait(10);
    assert.strictEqual(inflight.snapshot().background_tasks, 0);
    assert.deepStrictEqual(inflight.snapshot().by_label, {});
  });

  await testAsync('quiesce: waits while the server is busy, returns once it has been quiet for two polls in a row', async () => {
    const answers = [{ requests_in_flight: 1, background_tasks: 0 }, { requests_in_flight: 0, background_tasks: 1 }, { requests_in_flight: 0, background_tasks: 0 }, { requests_in_flight: 1, background_tasks: 0 }, { requests_in_flight: 0, background_tasks: 0 }, { requests_in_flight: 0, background_tasks: 0 }];
    let i = 0; let t = 0; const seen = [];
    const r = await quiesce({
      base: 'http://x', adminSecret: 's', pollMs: 500, now: () => t, sleep: async (ms) => { t += ms; },
      fetchImpl: async (url, opts) => { seen.push([url, opts.headers.Authorization]); return { status: 200, json: async () => answers[Math.min(i++, answers.length - 1)] }; },
      log: () => {},
    });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(i, 6, 'the quiet streak was broken by the fourth answer and had to start again');
    assert.deepStrictEqual(seen[0], ['http://x/api/admin/background', 'Bearer s']);
  });

  await testAsync('quiesce never throws and never waits forever: a timeout, a 404 and a dead server each return, saying why', async () => {
    let t = 0; const lines = [];
    const busy = await quiesce({ base: 'b', adminSecret: 's', timeoutMs: 2000, pollMs: 500, now: () => t, sleep: async (ms) => { t += ms; }, log: (m) => lines.push(m),
      fetchImpl: async () => ({ status: 200, json: async () => ({ requests_in_flight: 0, background_tasks: 3, by_label: { 'receipt-render': 3 } }) }) });
    assert.strictEqual(busy.ok, false); assert.strictEqual(busy.error, 'timeout');
    assert.ok(lines.some((l) => /still busy after/.test(l) && /receipt-render/.test(l)), 'says what it was still waiting for');
    const old = await quiesce({ base: 'b', adminSecret: 's', log: () => {}, fetchImpl: async () => ({ status: 404 }) });
    assert.deepStrictEqual([old.ok, old.error], [false, 'not available']);
    const dead = await quiesce({ base: 'b', adminSecret: 's', log: () => {}, fetchImpl: async () => { throw new Error('ECONNREFUSED'); } });
    assert.deepStrictEqual([dead.ok, dead.error], [false, 'ECONNREFUSED']);
  });

  test('every e2e harness that deletes accounts waits for the server to go quiet first; the endpoint and the tracking exist', () => {
    const fs = require('fs'); const path = require('path');
    const root = path.join(__dirname, '..', '..');
    const files = ['payment-flow', 'payment-race', 'plans', 'velocity', 'inquiries', 'brand-portal', 'receipt-burst', 'support/waHarness'];
    for (const f of files) {
      const src = fs.readFileSync(path.join(root, 'tests', 'e2e', f + '.js'), 'utf8');
      const q = src.indexOf('quiesce('); const d = src.search(/`\/admin\/users\/\$\{/);
      assert.ok(q > 0, f + ' never calls quiesce');
      assert.ok(d < 0 || q < d || /quiesce\(/.test(src.slice(0, d)), f + ' deletes before it waits');
    }
    assert.match(fs.readFileSync(path.join(root, 'src', 'routes', 'admin.js'), 'utf8'), /router\.get\('\/background'/);
    assert.match(fs.readFileSync(path.join(root, 'src', 'services', 'paymentEvents.js'), 'utf8'), /inflight'\)\.track\(finishReceiptLater/);
    assert.match(fs.readFileSync(path.join(root, 'server.js'), 'utf8'), /inflight'\)\.requestCounter\(\)/);
  });
}

module.exports = { run, strictTasks };
