// schemaGuard.test.js — the code is never silently ahead of the database.
//
//     npm run test:schema-guard
//
// Written for the 20 Dec 2026 staging incident (reports/migration-gap-report.md): staging ran code that
// needed migrations 130-135 on a database that did not have them. Every missing column was probed and
// fell back, /health read only re_projects and passed, and ~1,000 "column does not exist" log rows were
// the only sign. This suite proves the guard that replaces that silence:
//
//   1. src/config/requiredSchema.js (what the guard looks for) is exactly what migrations 122+ add —
//      checked by applying the files one at a time in PGlite and diffing the catalogue after each;
//   2. evaluate() names a database that is behind — a missing file in the registry, a missing table,
//      a missing function, and a database missing ONE column — and passes one that is not;
//   3. migrationForError() turns the real error texts into "migration N", and ONLY for an object a
//      migration owns (an unknown column stays an ordinary error);
//   4. the cached, single-flight state machine: TTLs, recovery, blips, the boot log line, what blocks;
//   5. the wiring: /health, the production request gate, errorHandler's 503 and the admin Health tab.
//
// Offline. PGlite is real Postgres, so the catalogue the manifest is checked against is not a mock.
require('./support/testEnv').apply();

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { PGlite } = require('@electric-sql/pglite');

const guardLib = require('../services/schemaGuard');
const { FIRST_CHECKED_MIGRATION, REQUIRED_SCHEMA } = require('../config/requiredSchema');

const ROOT = path.resolve(__dirname, '..', '..');
const MIGRATIONS = path.join(ROOT, 'migrations');

let passed = 0;
const failures = [];
async function test(name, fn) {
  try { await fn(); passed += 1; console.log(`  ok   ${name}`); } catch (err) {
    failures.push({ name, err });
    console.log(`  FAIL ${name}\n       ${String(err.message).split('\n').join('\n       ')}`);
  }
}
const section = (title) => console.log(`\n${title}`);

// ── the real catalogue, migration by migration ────────────────────────────
async function snapshot(db) {
  const cols = (await db.query(`select table_name t, column_name c from information_schema.columns where table_schema='public'`)).rows;
  const fns = (await db.query(`select p.proname n, p.pronargs a from pg_proc p join pg_namespace s on s.oid=p.pronamespace where s.nspname='public'`)).rows;
  const tables = new Map();
  for (const r of cols) { if (!tables.has(r.t)) tables.set(r.t, new Set()); tables.get(r.t).add(r.c); }
  return { tables, fnSigs: new Set(fns.map((r) => `${r.n}/${r.a}`)), fnNames: new Set(fns.map((r) => r.n)) };
}

const files = guardLib.listMigrationFiles();
const clone = (cat) => ({ tables: new Map([...cat.tables].map(([k, v]) => [k, new Set(v)])), functions: new Set(cat.functions) });

(async () => {
  // Apply everything below the first checked migration, then one file at a time.
  const db = new PGlite();
  const perMigration = {};
  let prev = null;
  for (const f of files) {
    await db.exec(fs.readFileSync(path.join(MIGRATIONS, f.file), 'utf8'));
    if (f.n >= FIRST_CHECKED_MIGRATION - 1) {
      const snap = await snapshot(db);
      if (prev && f.n >= FIRST_CHECKED_MIGRATION) {
        const newTables = {}; const newCols = {};
        for (const [t, cs] of snap.tables) {
          if (!prev.tables.has(t)) newTables[t] = [...cs].sort();
          else for (const c of cs) if (!prev.tables.get(t).has(c)) (newCols[t] ||= []).push(c);
        }
        const newFns = [...snap.fnSigs].filter((s) => !prev.fnSigs.has(s));
        perMigration[f.n] = { file: f.file, newTables, newCols, newFns };
      }
      prev = snap;
    }
  }
  const finalSnap = prev;
  const finalCatalogue = { tables: finalSnap.tables, functions: finalSnap.fnNames };

  // ═══ 1. The manifest is what the migrations add ═══════════════════════════
  section('1. requiredSchema.js is exactly what migrations ' + FIRST_CHECKED_MIGRATION + '+ add');

  await test('every migration file from ' + FIRST_CHECKED_MIGRATION + ' has an entry, and the entry names the real file', () => {
    const missing = files.filter((f) => f.n >= FIRST_CHECKED_MIGRATION && !REQUIRED_SCHEMA.some((m) => m.n === f.n));
    assert.deepStrictEqual(missing.map((f) => f.file), [],
      `add an entry to src/config/requiredSchema.js for: ${missing.map((f) => f.file).join(', ')} (tables / columns / functions it adds; empty lists are fine)`);
    for (const m of REQUIRED_SCHEMA) assert.ok(files.some((f) => f.n === m.n && f.file === m.file), `manifest entry ${m.n} names ${m.file}, which is not a file in migrations/`);
    assert.deepStrictEqual(REQUIRED_SCHEMA.map((m) => m.n), [...REQUIRED_SCHEMA.map((m) => m.n)].sort((a, b) => a - b), 'entries are in order');
  });

  for (const m of REQUIRED_SCHEMA) {
    await test(`migration ${m.n}: the tables and columns listed are exactly the ones it adds`, () => {
      const real = perMigration[m.n];
      assert.ok(real, `no catalogue snapshot for ${m.n}`);
      const sortObj = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, [...v].sort()]).sort(([a], [b]) => a.localeCompare(b)));
      assert.deepStrictEqual(sortObj(m.tables), sortObj(real.newTables), `tables created by ${m.file}`);
      assert.deepStrictEqual(sortObj(m.columns), sortObj(real.newCols), `columns added to existing tables by ${m.file}`);
    });
    await test(`migration ${m.n}: every new function is listed, and every function listed is in the file`, () => {
      const real = perMigration[m.n];
      const listed = new Set(m.functions);
      for (const sig of real.newFns) assert.ok(listed.has(sig.split('/')[0]), `${m.file} creates ${sig} but the manifest does not list ${sig.split('/')[0]}`);
      const text = fs.readFileSync(path.join(MIGRATIONS, m.file), 'utf8');
      for (const fn of m.functions) {
        assert.ok(new RegExp(`create (or replace )?function (public\\.)?${fn}\\s*\\(`, 'i').test(text), `${m.file} does not define ${fn}`);
        assert.ok(finalSnap.fnNames.has(fn), `${fn} is not in the final schema`);
      }
    });
  }

  await test('nothing in the manifest is missing from the full schema (evaluate over the real catalogue is ok)', () => {
    assert.deepStrictEqual(guardLib.missingObjects(finalCatalogue), []);
  });

  // ═══ 2. evaluate() ═════════════════════════════════════════════════════════
  section('2. evaluate() — behind, or not');

  const allApplied = () => new Set(files.map((f) => f.file));
  const withoutFile = (n) => { const s = allApplied(); s.delete(files.find((f) => f.n === n).file); return s; };
  const newest = files[files.length - 1];

  await test('a database that has every file and every object is ok, and says what it checked', () => {
    const v = guardLib.evaluate({ files, applied: allApplied(), catalogue: finalCatalogue });
    assert.strictEqual(v.status, 'ok');
    assert.deepStrictEqual(v.pending, []);
    assert.strictEqual(v.newest_applied, newest.n);
    assert.strictEqual(v.objects_checked, true);
  });

  await test('the newest migration file missing from schema_migrations: behind, naming it', () => {
    const v = guardLib.evaluate({ files, applied: withoutFile(newest.n), catalogue: finalCatalogue });
    assert.strictEqual(v.status, 'behind');
    assert.deepStrictEqual(v.pending, [newest.n]);
    assert.strictEqual(v.unregistered[0].file, newest.file);
    assert.strictEqual(v.newest_applied, files[files.length - 2].n);
  });

  await test('a repo file the database has never heard of (a migration added after the last apply) is behind', () => {
    const ahead = [...files, { n: newest.n + 1, file: `${newest.n + 1}_next_thing.sql` }];
    const v = guardLib.evaluate({ files: ahead, applied: allApplied(), catalogue: finalCatalogue });
    assert.strictEqual(v.status, 'behind');
    assert.deepStrictEqual(v.pending, [newest.n + 1]);
  });

  await test('a database missing ONE column (re_org_settings.quiet_hours_end, migration 133): behind, naming 133 and the column', () => {
    const cat = clone(finalCatalogue);
    cat.tables.get('re_org_settings').delete('quiet_hours_end');
    const v = guardLib.evaluate({ files, applied: allApplied(), catalogue: cat });
    assert.strictEqual(v.status, 'behind');
    assert.deepStrictEqual(v.pending, [133]);
    assert.deepStrictEqual(v.missing, [{ migration: 133, kind: 'column', object: 're_org_settings', detail: 'quiet_hours_end' }]);
  });

  await test('the exact staging incident (130-135 not applied: registry rows and objects both absent) names all six', () => {
    const applied = allApplied(); for (let n = 130; n <= 135; n++) applied.delete(files.find((f) => f.n === n).file);
    const cat = clone(finalCatalogue);
    for (const t of ['re_signup_blocks', 're_signup_requests', 're_alert_deliveries', 're_platform_alerts', 're_process_starts']) cat.tables.delete(t);
    cat.tables.get('users').delete('signup_status');
    cat.tables.get('re_org_settings').delete('require_2fa');
    cat.tables.get('team_members').delete('invite_token_hash');
    cat.tables.get('re_branch_access_grants').delete('invite_token_hash');
    const v = guardLib.evaluate({ files, applied, catalogue: cat });
    assert.strictEqual(v.status, 'behind');
    assert.deepStrictEqual(v.pending, [130, 131, 132, 133, 134, 135]);
    const objs = new Set(v.missing.map((m) => `${m.object}.${m.detail}`));
    for (const needle of ['users.signup_status', 're_org_settings.require_2fa', 'team_members.invite_token_hash', 're_branch_access_grants.invite_token_hash']) assert.ok(objs.has(needle), needle);
  });

  await test('a missing table and a missing function are each named with their migration', () => {
    const cat = clone(finalCatalogue);
    cat.tables.delete('re_ai_usage'); cat.functions.delete('re_plan_write');
    const v = guardLib.evaluate({ files, applied: allApplied(), catalogue: cat });
    assert.strictEqual(v.status, 'behind');
    assert.deepStrictEqual(v.pending, [124, 131]);
    assert.ok(v.missing.some((m) => m.kind === 'table' && m.object === 're_ai_usage' && m.migration === 124));
    assert.ok(v.missing.some((m) => m.kind === 'function' && m.object === 're_plan_write' && m.migration === 131));
  });

  await test('registered but its objects are not visible (half-applied, or a stale PostgREST cache) is still behind', () => {
    const cat = clone(finalCatalogue); cat.tables.get('re_notifications').delete('automated');
    const v = guardLib.evaluate({ files, applied: allApplied(), catalogue: cat });
    assert.strictEqual(v.status, 'behind'); assert.deepStrictEqual(v.pending, [133]);
  });

  await test('no catalogue (PostgREST description unavailable): the registry alone decides, and says objects were not checked', () => {
    const v = guardLib.evaluate({ files, applied: allApplied(), catalogue: null });
    assert.strictEqual(v.status, 'ok'); assert.strictEqual(v.objects_checked, false);
    const v2 = guardLib.evaluate({ files, applied: withoutFile(128), catalogue: null });
    assert.strictEqual(v2.status, 'behind'); assert.deepStrictEqual(v2.pending, [128]);
  });

  await test('a migration BELOW the first checked one missing from the registry does not make the database behind', () => {
    const applied = allApplied(); applied.delete(files.find((f) => f.n === 101).file);
    assert.strictEqual(guardLib.evaluate({ files, applied, catalogue: finalCatalogue }).status, 'ok');
  });

  await test('no schema_migrations table at all: behind, every checked file pending', () => {
    const v = guardLib.evaluate({ files, applied: null, registryMissing: true, catalogue: finalCatalogue });
    assert.strictEqual(v.status, 'behind');
    assert.deepStrictEqual(v.pending, files.filter((f) => f.n >= FIRST_CHECKED_MIGRATION).map((f) => f.n));
  });

  await test('a registry that could not be read is "unknown", never "behind" and never "ok"', () => {
    const v = guardLib.evaluate({ files, applied: null, catalogue: null });
    assert.strictEqual(v.status, 'unknown');
  });

  await test('catalogueFromOpenApi reads tables, columns and /rpc/ functions from PostgREST\'s document', () => {
    const cat = guardLib.catalogueFromOpenApi({
      swagger: '2.0',
      definitions: { users: { properties: { id: {}, signup_status: {} } }, re_x: { properties: { a: {} } } },
      paths: { '/users': {}, '/rpc/re_plan_write': {}, '/rpc/re_plan_usage': {} },
    });
    assert.deepStrictEqual([...cat.tables.get('users')].sort(), ['id', 'signup_status']);
    assert.deepStrictEqual([...cat.functions].sort(), ['re_plan_usage', 're_plan_write']);
    assert.strictEqual(guardLib.catalogueFromOpenApi({ message: 'no' }), null);
    assert.strictEqual(guardLib.catalogueFromOpenApi(null), null);
  });

  // ═══ 3. Error text → migration ═════════════════════════════════════════════
  section('3. migrationForError() — only for objects a migration owns');

  const idx = guardLib.buildIndex();
  const map = (code, message) => guardLib.migrationForError({ code, message }, idx);

  // The four shapes the staging log actually carried, verbatim.
  await test('the logged errors: users.signup_status → 134, re_org_settings.require_2fa → 132, team_members / re_branch_access_grants.invite_token_hash → 130', () => {
    assert.strictEqual(map('42703', 'column users.signup_status does not exist').migration, 134);
    assert.strictEqual(map('42703', 'column re_org_settings.require_2fa does not exist').migration, 132);
    assert.strictEqual(map('42703', 'column team_members.invite_token_hash does not exist').migration, 130);
    assert.strictEqual(map('42703', 'column re_branch_access_grants.invite_token_hash does not exist').migration, 130);
  });
  await test('PostgREST\'s own wording for a column, a table and a function missing from its schema cache', () => {
    assert.deepStrictEqual(map('PGRST204', "Could not find the 'quiet_hours_start' column of 're_org_settings' in the schema cache"), { migration: 133, kind: 'column', object: 're_org_settings', detail: 'quiet_hours_start' });
    assert.deepStrictEqual(map('PGRST205', "Could not find the table 'public.re_ai_usage' in the schema cache"), { migration: 124, kind: 'table', object: 're_ai_usage', detail: '' });
    assert.strictEqual(map('PGRST202', 'Could not find the function public.re_plan_write(p_org, p_kind) in the schema cache').migration, 131);
  });
  await test('Postgres\'s own wording: a relation, a function, and a column quoted by itself', () => {
    assert.strictEqual(map('42P01', 'relation "public.re_signup_requests" does not exist').migration, 134);
    assert.strictEqual(map('42P01', 'relation "re_platform_alerts" does not exist').migration, 135);
    assert.strictEqual(map('42883', 'function re_record_provider_event(uuid, text) does not exist').migration, 127);
    assert.strictEqual(map('42703', 'column "signup_ip" does not exist').migration, 134);
    assert.strictEqual(map('42703', 'column "invite_token_hash" of relation "team_members" does not exist').migration, 130);
  });
  await test('a column named with no table: mapped when ONE migration owns that name, never guessed when several do', () => {
    assert.strictEqual(map('42703', 'column "invite_token_hash" does not exist').migration, 130, 'team_members and re_branch_access_grants, both 130');
    assert.strictEqual(map('42703', 'column "organization_id" does not exist'), null, 'every new table has one — which migration is not knowable');
  });
  await test('an object that is NOT in the manifest stays an ordinary error (a typo in new code is a bug, not a pending migration)', () => {
    assert.strictEqual(map('42703', 'column re_tasks.updated_at does not exist'), null);
    assert.strictEqual(map('42P01', 'relation "public.re_no_such_table" does not exist'), null);
    assert.strictEqual(map('PGRST204', "Could not find the 'nope' column of 'users' in the schema cache"), null);
  });
  await test('an error that is not a missing-object error is never mapped', () => {
    assert.strictEqual(map('23505', 'duplicate key value violates unique constraint "uniq_re_forecast_snapshot_day"'), null);
    assert.strictEqual(map(undefined, 'column users.signup_status does not exist'), null);
    assert.strictEqual(guardLib.migrationForError(null, idx), null);
  });
  await test('real Postgres messages (from PGlite, on the schema before 122) map to the right migration', async () => {
    const old = new PGlite();
    for (const f of files.filter((x) => x.n < FIRST_CHECKED_MIGRATION)) await old.exec(fs.readFileSync(path.join(MIGRATIONS, f.file), 'utf8'));
    const attempts = [
      ['select signup_status from users limit 1', 134],
      ['select users.signup_status from users limit 1', 134],
      ['select require_2fa from re_org_settings limit 1', 132],
      ['select * from re_ai_usage', 124],
      ["select re_plan_usage('00000000-0000-0000-0000-000000000000', 'x')", 131],
    ];
    for (const [sql, expected] of attempts) {
      let err; try { await old.query(sql); } catch (e) { err = e; }
      assert.ok(err, `${sql} should fail on the old schema`);
      const m = guardLib.migrationForError({ code: err.code, message: err.message }, idx);
      assert.ok(m && m.migration === expected, `${sql} → ${err.code} "${err.message}" mapped to ${JSON.stringify(m)}, expected ${expected}`);
    }
  });
  await test('pendingMessage', () => {
    assert.strictEqual(guardLib.pendingMessage([134]), 'Database update pending (migration 134)');
    assert.strictEqual(guardLib.pendingMessage([130, 131]), 'Database update pending (migrations 130, 131)');
    assert.strictEqual(guardLib.pendingMessage([]), 'Database update pending');
  });

  // ═══ 4. The state machine ═════════════════════════════════════════════════
  section('4. the guard: cache, single flight, recovery, what blocks');

  function fakeIo({ appliedFiles, catalogue, failRegistry = false, failCatalogue = false } = {}) {
    const calls = { applied: 0, catalogue: 0 };
    const io = {
      calls,
      state: { appliedFiles: appliedFiles || allApplied(), catalogue: catalogue || finalCatalogue, failRegistry, failCatalogue },
      listFiles: () => files,
      async fetchApplied() { calls.applied += 1; await Promise.resolve(); if (io.state.failRegistry) throw new Error('registry down'); return { applied: io.state.appliedFiles, registryMissing: false }; },
      async fetchCatalogue() { calls.catalogue += 1; if (io.state.failCatalogue) throw new Error('openapi down'); return io.state.catalogue; },
    };
    return io;
  }
  const quietLog = () => { const lines = []; return { lines, log: (m) => lines.push(['log', m]), warn: (m) => lines.push(['warn', m]), error: (m) => lines.push(['error', m]) }; };
  let clock = 1_000_000;
  const now = () => clock;

  await test('first check ok; cached for the OK window; asked again after it', async () => {
    clock = 1_000_000;
    const io = fakeIo(); const g = guardLib.createGuard({ io, now, log: quietLog() });
    assert.strictEqual(g.getState().status, 'checking');
    assert.strictEqual((await g.check()).status, 'ok');
    await g.check(); await g.check();
    assert.strictEqual(io.calls.applied, 1, 'the cached verdict answered the second and third');
    clock += guardLib.OK_TTL_MS + 1;
    await g.check();
    assert.strictEqual(io.calls.applied, 2);
  });

  await test('simultaneous checks share one round trip', async () => {
    clock = 1_000_000;
    const io = fakeIo(); const g = guardLib.createGuard({ io, now, log: quietLog() });
    const results = await Promise.all([g.check(), g.check(), g.check(), g.check({ force: true })]);
    assert.ok(results.every((r) => r.status === 'ok'));
    assert.strictEqual(io.calls.applied, 1);
  });

  await test('behind is re-checked within 20 s, and applying the migration clears it with no restart', async () => {
    clock = 1_000_000;
    const missingNewest = allApplied(); missingNewest.delete(newest.file);
    const io = fakeIo({ appliedFiles: missingNewest }); const lg = quietLog();
    const g = guardLib.createGuard({ io, now, log: lg });
    const v1 = await g.check();
    assert.strictEqual(v1.status, 'behind'); assert.deepStrictEqual(v1.pending, [newest.n]);
    io.state.appliedFiles = allApplied(); // the owner applies it
    await g.check(); assert.strictEqual(g.getState().status, 'behind', 'still inside the short window');
    clock += guardLib.BEHIND_TTL_MS + 1;
    assert.strictEqual((await g.check()).status, 'ok');
    assert.ok(g.getState().ever_ok);
  });

  await test('boot logs "pending migrations: …" once, not on every check', async () => {
    clock = 1_000_000;
    const cat = clone(finalCatalogue); cat.tables.get('users').delete('signup_status');
    const io = fakeIo({ catalogue: cat }); const lg = quietLog();
    const g = guardLib.createGuard({ io, now, log: lg });
    await g.check();
    for (let i = 0; i < 4; i++) { clock += guardLib.BEHIND_TTL_MS + 1; await g.check(); }
    const lines = lg.lines.filter(([, m]) => /pending migrations/.test(m));
    assert.strictEqual(lines.length, 1);
    assert.match(lines[0][1], /pending migrations: 134 \(missing: users\.signup_status\)/);
    assert.strictEqual(lines[0][0], 'error');
  });

  await test('a blip after a DEFINITE answer, ok or behind, keeps that answer; an unreadable registry at boot is "unknown"', async () => {
    clock = 1_000_000;
    const missing = allApplied(); missing.delete(newest.file);
    const ioB = fakeIo({ appliedFiles: missing }); const gB = guardLib.createGuard({ io: ioB, now, log: quietLog() });
    await gB.check(); assert.strictEqual(gB.getState().status, 'behind');
    ioB.state.failRegistry = true; clock += guardLib.BEHIND_TTL_MS + 1;
    await gB.check();
    assert.strictEqual(gB.getState().status, 'behind', 'a failed look does not turn "behind" into "unknown" and unblock a database that is behind');
    assert.deepStrictEqual(gB.getState().pending, [newest.n]);

    clock = 1_000_000;
    const io = fakeIo(); const g = guardLib.createGuard({ io, now, log: quietLog() });
    await g.check(); assert.strictEqual(g.getState().status, 'ok');
    io.state.failRegistry = true; clock += guardLib.OK_TTL_MS + 1;
    await g.check();
    assert.strictEqual(g.getState().status, 'ok', 'a single failed look does not undo the last good one');
    assert.ok(g.getState().last_unknown_at);

    const io2 = fakeIo({ failRegistry: true }); const g2 = guardLib.createGuard({ io: io2, now, log: quietLog() });
    assert.strictEqual((await g2.check()).status, 'unknown');
  });

  await test('PostgREST\'s description failing leaves a registry-only verdict, not a refusal', async () => {
    clock = 1_000_000;
    const io = fakeIo({ failCatalogue: true }); const g = guardLib.createGuard({ io, now, log: quietLog() });
    const v = await g.check();
    assert.strictEqual(v.status, 'ok'); assert.strictEqual(v.objects_checked, false);
  });

  await test('noteMissing() makes the next check go to the database instead of waiting out the window', async () => {
    clock = 1_000_000;
    const io = fakeIo(); const g = guardLib.createGuard({ io, now, log: quietLog() });
    await g.check(); await g.check(); assert.strictEqual(io.calls.applied, 1);
    g.noteMissing(134);
    await g.check(); assert.strictEqual(io.calls.applied, 2);
  });

  await test('what blocks: ONLY a definite "behind", only where enforced; never a blip, never "not yet known", never in development, never with the override', () => {
    const b = (state, o) => guardLib.isBlocking(state, o);
    assert.strictEqual(b({ status: 'behind' }, { production: true, skip: false }), true);
    assert.strictEqual(b({ status: 'checking', ever_ok: false }, { production: true, skip: false }), false, 'the first look is still running: not a finding');
    assert.strictEqual(b({ status: 'unknown', ever_ok: false }, { production: true, skip: false }), false, 'the first look failed: a network blip is not "behind"');
    assert.strictEqual(b({ status: 'ok', ever_ok: true }, { production: true, skip: false }), false);
    assert.strictEqual(b({ status: 'unknown', ever_ok: true }, { production: true, skip: false }), false, 'a blip after a good answer');
    assert.strictEqual(b({ status: 'behind' }, { production: false, skip: false }), false, 'development only reports');
    assert.strictEqual(b({ status: 'behind' }, { production: true, skip: true }), false, 'RE_SKIP_MIGRATION_GATE');
  });

  // ═══ 5. The wiring ═════════════════════════════════════════════════════════
  section('5. the gate, /health, errorHandler and Admin Health');

  const express = require('express');
  const http = require('http');
  const { migrationGate, healthHandler } = require('../middleware/migrationGate');

  const settings = (o) => ({ schemaGuard: { enforce: false, skip: false, ...o } });
  const behindIo = () => { const cat = clone(finalCatalogue); cat.tables.get('re_org_settings').delete('quiet_hours_end'); return fakeIo({ catalogue: cat }); };
  async function withApp(build, fn) {
    const app = express(); build(app);
    const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    const call = (method, p) => new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: server.address().port, path: p, method }, (res) => {
        let data = ''; res.on('data', (c) => { data += c; }); res.on('end', () => { let body; try { body = JSON.parse(data); } catch { body = data; } resolve({ status: res.statusCode, body, headers: res.headers }); });
      });
      req.on('error', reject); req.end();
    });
    try { return await fn(call); } finally { await new Promise((r) => server.close(r)); }
  }
  const gateApp = (guard, env) => (app) => {
    app.use(migrationGate({ guard, env }));
    app.all('/api/re/ping', (_q, res) => res.json({ ok: true }));
    app.all('/api/webhooks/paystack', (_q, res) => res.json({ ok: true }));
    app.all('/api/admin/health', (_q, res) => res.json({ ok: true }));
    app.all('/index.html', (_q, res) => res.send('app'));
  };

  await test('production + behind: every /api request is a 503 naming the migration; /api/admin, the static app and the webhook-free paths behave', async () => {
    const g = guardLib.createGuard({ io: behindIo(), now, log: quietLog() }); await g.check();
    await withApp(gateApp(g, settings({ enforce: true })), async (call) => {
      const r = await call('GET', '/api/re/ping');
      assert.strictEqual(r.status, 503);
      assert.deepStrictEqual(r.body, { success: false, error: 'Database update pending (migration 133)', code: 'MIGRATION_PENDING', migration: 133, pending: [133] });
      assert.strictEqual(r.headers['retry-after'], '30');
      assert.strictEqual((await call('POST', '/api/webhooks/paystack')).status, 503, 'Paystack retries a 503, so a payment is delayed, not lost');
      assert.strictEqual((await call('GET', '/api/admin/health')).status, 200, 'the operator can still see why');
      assert.strictEqual((await call('GET', '/index.html')).status, 200);
    });
  });

  await test('not enforced (development), or skipped (RE_SKIP_MIGRATION_GATE): behind is reported, never refused', async () => {
    const g = guardLib.createGuard({ io: behindIo(), now, log: quietLog() }); await g.check();
    for (const s of [settings({ enforce: false }), settings({ enforce: true, skip: true })]) {
      await withApp(gateApp(g, s), async (call) => assert.strictEqual((await call('GET', '/api/re/ping')).status, 200));
    }
  });

  await test('production before the first verdict, or when the first look FAILS, refuses nothing (a blip is not "behind"); a database found behind afterwards is refused', async () => {
    const io = fakeIo({ failRegistry: true }); const g = guardLib.createGuard({ io, now, log: quietLog() });
    await withApp(gateApp(g, settings({ enforce: true })), async (call) => {
      assert.strictEqual((await call('GET', '/api/re/ping')).status, 200, 'no verdict yet');
      await g.check(); assert.strictEqual(g.getState().status, 'unknown');
      assert.strictEqual((await call('GET', '/api/re/ping')).status, 200, 'the look failed: still not "behind"');
      const missing = allApplied(); missing.delete(newest.file);
      io.state.failRegistry = false; io.state.appliedFiles = missing; clock += guardLib.UNKNOWN_TTL_MS + 1;
      await g.check();
      assert.strictEqual((await call('GET', '/api/re/ping')).status, 503, 'now it is known');
    });
  });

  await test('behind, then the owner applies the migration: the same server stops refusing within the short window, no restart', async () => {
    clock = 1_000_000;
    const missing = allApplied(); missing.delete(newest.file);
    const io = fakeIo({ appliedFiles: missing }); const g = guardLib.createGuard({ io, now, log: quietLog() }); await g.check();
    await withApp(gateApp(g, settings({ enforce: true })), async (call) => {
      assert.strictEqual((await call('GET', '/api/re/ping')).status, 503);
      io.state.appliedFiles = allApplied(); clock += guardLib.BEHIND_TTL_MS + 1;
      await call('GET', '/api/re/ping');          // this request starts the refresh
      await g.check();                            // …and it finishes
      assert.strictEqual((await call('GET', '/api/re/ping')).status, 200);
    });
  });

  const probeOk = async () => true;
  await test('/health: ok says schema ok; behind says which migrations, as numbers only, and is a 503 where enforced', async () => {
    const good = guardLib.createGuard({ io: fakeIo(), now, log: quietLog() });
    const bad = guardLib.createGuard({ io: behindIo(), now, log: quietLog() });
    await withApp((app) => app.get('/health', healthHandler({ guard: good, env: settings({ enforce: true }), probe: probeOk, waitMs: 2000 })), async (call) => {
      const r = await call('GET', '/health');
      assert.strictEqual(r.status, 200); assert.deepStrictEqual(r.body, { status: 'ok', schema: 'ok', pending_migrations: [] });
    });
    await withApp((app) => app.get('/health', healthHandler({ guard: bad, env: settings({ enforce: true }), probe: probeOk, waitMs: 2000 })), async (call) => {
      const r = await call('GET', '/health');
      assert.strictEqual(r.status, 503); assert.deepStrictEqual(r.body, { status: 'migration_pending', schema: 'behind', pending_migrations: [133] });
      assert.doesNotMatch(JSON.stringify(r.body), /quiet_hours|re_org_settings/, 'no table or column name in an unauthenticated answer');
    });
  });

  await test('/health where the gate is not enforced: 200 with status "degraded" and the same facts; skipped says so', async () => {
    const bad = guardLib.createGuard({ io: behindIo(), now, log: quietLog() });
    await withApp((app) => app.get('/health', healthHandler({ guard: bad, env: settings({ enforce: false }), probe: probeOk, waitMs: 2000 })), async (call) => {
      const r = await call('GET', '/health');
      assert.strictEqual(r.status, 200); assert.deepStrictEqual(r.body, { status: 'degraded', schema: 'behind', pending_migrations: [133] });
    });
    const bad2 = guardLib.createGuard({ io: behindIo(), now, log: quietLog() });
    await withApp((app) => app.get('/health', healthHandler({ guard: bad2, env: settings({ enforce: true, skip: true }), probe: probeOk, waitMs: 2000 })), async (call) => {
      const r = await call('GET', '/health');
      assert.strictEqual(r.status, 200); assert.strictEqual(r.body.gate, 'skipped');
    });
  });

  await test('/health: a database that cannot be read is still a 503 (the old check), and a guard that never answers neither hangs it nor fails it', async () => {
    const good = guardLib.createGuard({ io: fakeIo(), now, log: quietLog() });
    await withApp((app) => app.get('/health', healthHandler({ guard: good, env: settings({ enforce: true }), probe: async () => { throw new Error('down'); }, waitMs: 2000 })), async (call) => {
      const r = await call('GET', '/health'); assert.strictEqual(r.status, 503); assert.strictEqual(r.body.status, 'degraded');
    });
    const stuck = { check: () => new Promise(() => {}), getState: () => ({ status: 'checking', ever_ok: false, pending: [] }) };
    await withApp((app) => app.get('/health', healthHandler({ guard: stuck, env: settings({ enforce: true }), probe: probeOk, waitMs: 60 })), async (call) => {
      const t0 = Date.now(); const r = await call('GET', '/health');
      assert.ok(Date.now() - t0 < 3000, 'answered without waiting for the guard');
      assert.strictEqual(r.status, 200); assert.strictEqual(r.body.status, 'ok'); assert.strictEqual(r.body.schema, 'checking');
    });
  });

  // errorHandler: a missing-object error that belongs to a migration is a 503 naming it; anything else is unchanged.
  require('../services/clientErrorService').reportServerError = async () => {};
  const { errorHandler } = require('../middleware/errorHandler');
  const quiet = (fn) => async () => { const e = console.error; console.error = () => {}; try { await fn(); } finally { console.error = e; } };
  const errApp = (thrown) => (app) => { app.get('/boom', (_q, _r, next) => next(thrown)); app.use(errorHandler); };

  await test('errorHandler: the logged "column users.signup_status does not exist" becomes 503 "Database update pending (migration 134)"', quiet(async () => {
    await withApp(errApp({ code: '42703', message: 'column users.signup_status does not exist', details: null, hint: null }), async (call) => {
      const r = await call('GET', '/boom');
      assert.strictEqual(r.status, 503);
      assert.deepStrictEqual(r.body, { success: false, error: 'Database update pending (migration 134)', code: 'MIGRATION_PENDING', migration: 134 });
      assert.strictEqual(r.headers['retry-after'], '30');
    });
  }));

  await test('errorHandler: an unknown column (re_tasks.updated_at, the real bug this audit found) stays a 500, and a duplicate key stays what it was', quiet(async () => {
    await withApp(errApp({ code: '42703', message: 'column re_tasks.updated_at does not exist' }), async (call) => {
      const r = await call('GET', '/boom'); assert.strictEqual(r.status, 500); assert.strictEqual(r.body.error, 'Something went wrong.');
    });
    await withApp(errApp({ code: '23505', message: 'duplicate key value violates unique constraint "x"' }), async (call) => {
      assert.strictEqual((await call('GET', '/boom')).status, 500);
    });
    await withApp(errApp(Object.assign(new Error('Unit not found'), { statusCode: 404 })), async (call) => {
      assert.strictEqual((await call('GET', '/boom')).status, 404);
    });
  }));

  await test('errorHandler: a missing FUNCTION and a missing TABLE map too (PostgREST wording)', quiet(async () => {
    await withApp(errApp({ code: 'PGRST202', message: 'Could not find the function public.re_plan_write(p_org_id) in the schema cache' }), async (call) => {
      assert.strictEqual((await call('GET', '/boom')).body.migration, 131);
    });
    await withApp(errApp({ code: 'PGRST205', message: "Could not find the table 'public.re_platform_alerts' in the schema cache" }), async (call) => {
      assert.strictEqual((await call('GET', '/boom')).body.migration, 135);
    });
  }));

  await test('Admin Health: schemaStatus never throws and says "unknown" (not "behind") when the look fails; the tab draws a schema card first', async () => {
    const admin = require('../services/adminService');
    assert.strictEqual(typeof admin.schemaStatus, 'function', 'exported for the test');
    const s = await admin.schemaStatus();
    assert.ok(['unknown', 'ok', 'behind'].includes(s.status));
    assert.ok(Array.isArray(s.pending) && Array.isArray(s.missing) && Array.isArray(s.unregistered));
    assert.strictEqual(typeof s.enforced, 'boolean');
    const adminJs = fs.readFileSync(path.join(ROOT, 'frontend', 'admin.js'), 'utf8');
    assert.ok(adminJs.indexOf('schemaCard(d.schema)') > 0 && adminJs.indexOf('schemaCard(d.schema)') < adminJs.indexOf('alertsCard(d.alerts)'));
  });

  await test('server.js: the gate is mounted before the webhook and the JSON parser, and /health is the guard-aware handler', () => {
    const src = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
    const at = (needle) => { const i = src.indexOf(needle); assert.ok(i > 0, needle + ' not found'); return i; };
    assert.ok(at('app.use(migrationGate({ env }))') < at("app.use('/api/webhooks'"), 'the gate must cover the webhook');
    assert.ok(at("app.use('/api/webhooks'") < at('app.use(express.json'));
    at("app.get('/health', healthHandler(");
    at('schemaGuard.guard().check()');
  });

  await test('every staging test server enforces the gate (stagingChildEnv), and the example env documents both switches', () => {
    const sg = require('../config/stagingGuard');
    assert.strictEqual(sg.stagingChildEnv({}, {}).RE_ENFORCE_MIGRATION_GATE, 'true');
    const example = fs.readFileSync(path.join(ROOT, '.env.example'), 'utf8');
    assert.match(example, /^RE_ENFORCE_MIGRATION_GATE=/m); assert.match(example, /^RE_SKIP_MIGRATION_GATE=\s*$/m);   // documented and EMPTY
    assert.match(example, /NEVER SET IT ON RENDER/);
  });

  await test('the override is never set for the deployed service: render.yaml does not name it, and no file that configures a host sets it', () => {
    const render = fs.readFileSync(path.join(ROOT, 'render.yaml'), 'utf8');
    assert.ok(!/RE_SKIP_MIGRATION_GATE/.test(render), 'render.yaml must not mention RE_SKIP_MIGRATION_GATE');
    for (const f of ['frontend/vercel.json', 'package.json']) {
      const body = fs.readFileSync(path.join(ROOT, f), 'utf8');
      assert.ok(!/RE_SKIP_MIGRATION_GATE/.test(body), `${f} must not mention RE_SKIP_MIGRATION_GATE`);
    }
  });

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) { for (const f of failures) console.log(` - ${f.name}`); process.exit(1); }
})().catch((err) => { console.error(err); process.exit(1); });
