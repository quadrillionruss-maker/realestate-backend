'use strict';

// schemaGuard.js — is the database this process talks to as new as the code?
//
// "Render deploys code, not schema." Migrations are applied by hand, so a deploy can run ahead of
// the database. Until now that showed up as a flood of "column … does not exist" 400s, each one
// swallowed by a fallback written for exactly that case, and a /health that passed because it only
// reads re_projects. This module is the one place that compares the two and says so:
//
//   • the repo's migration FILES against the schema_migrations registry (every file from 122 on
//     must be registered; the newest one is the headline), and
//   • for the objects src/config/requiredSchema.js names (tables, columns, functions), against what
//     PostgREST itself says exists — its OpenAPI description, one request — because a registered
//     migration whose objects are not visible is the other way to be behind (a half-applied file, a
//     stale PostgREST schema cache).
//
// What it feeds: a "pending migrations: …" line at boot, /health (503 in production while behind),
// the admin Health tab, and errorHandler, which turns a missing-object error that belongs to a known
// migration into "Database update pending (migration N)".
//
// It never blocks on a doubt. A verdict is 'ok', 'behind' or 'unknown' (could not ask); ONLY a
// definite 'behind' is a refusal. A failed look (a timeout, a Supabase blip, PostgREST's description
// unavailable) keeps the last definite answer, 'ok' or 'behind', and never turns into a refusal; with
// no answer yet it is simply "not known", which refuses nothing.
//
// Pure functions first (evaluate, buildIndex, migrationForError, catalogueFromOpenApi) — tested
// offline in src/test/schemaGuard.test.js — then the small amount of I/O.

const fs = require('fs');
const path = require('path');
const { FIRST_CHECKED_MIGRATION, REQUIRED_SCHEMA } = require('../config/requiredSchema');

const MIGRATIONS_DIR = path.join(__dirname, '..', '..', 'migrations');

// How long a verdict is trusted. Long when fine, short when behind so that applying the migrations
// is noticed within about twenty seconds, with no restart.
const OK_TTL_MS = 5 * 60 * 1000;
const BEHIND_TTL_MS = 20 * 1000;
const UNKNOWN_TTL_MS = 15 * 1000;
const CATALOGUE_TIMEOUT_MS = 10 * 1000;

// ── pure ───────────────────────────────────────────────────────────────────

function migrationNumber(file) {
  const m = /^(\d+)_/.exec(String(file || ''));
  return m ? Number(m[1]) : null;
}

function listMigrationFiles(dir = MIGRATIONS_DIR) {
  return fs.readdirSync(dir)
    .filter((f) => /^\d+_.*\.sql$/.test(f))
    .map((file) => ({ n: migrationNumber(file), file }))
    .sort((a, b) => a.n - b.n || a.file.localeCompare(b.file));
}

// PostgREST's OpenAPI (Swagger 2.0) document → { tables: Map(name → Set(columns)), functions: Set(name) }.
function catalogueFromOpenApi(doc) {
  if (!doc || typeof doc !== 'object' || !doc.definitions) return null;
  const tables = new Map();
  for (const [name, def] of Object.entries(doc.definitions)) {
    tables.set(name, new Set(Object.keys((def && def.properties) || {})));
  }
  const functions = new Set();
  for (const p of Object.keys(doc.paths || {})) {
    if (p.startsWith('/rpc/')) functions.add(p.slice(5));
  }
  return { tables, functions };
}

// Everything in the manifest, from migration `firstChecked` up, that the catalogue does not show.
function missingObjects(catalogue, manifest = REQUIRED_SCHEMA) {
  const missing = [];
  for (const m of manifest) {
    for (const [table, cols] of Object.entries(m.tables || {})) {
      const have = catalogue.tables.get(table);
      if (!have) { missing.push({ migration: m.n, kind: 'table', object: table, detail: '' }); continue; }
      for (const c of cols) if (!have.has(c)) missing.push({ migration: m.n, kind: 'column', object: table, detail: c });
    }
    for (const [table, cols] of Object.entries(m.columns || {})) {
      const have = catalogue.tables.get(table);
      for (const c of cols) {
        if (!have || !have.has(c)) missing.push({ migration: m.n, kind: 'column', object: table, detail: c });
      }
    }
    for (const fn of m.functions || []) {
      if (!catalogue.functions.has(fn)) missing.push({ migration: m.n, kind: 'function', object: fn, detail: '' });
    }
  }
  return missing;
}

// files: [{n, file}]; applied: Set of registered filenames, or null if the registry could not be read;
// registryMissing: true when schema_migrations does not exist at all; catalogue: see above or null.
function evaluate({ files, applied, registryMissing = false, catalogue = null, manifest = REQUIRED_SCHEMA, firstChecked = FIRST_CHECKED_MIGRATION }) {
  const checked = files.filter((f) => f.n >= firstChecked);
  const newestFile = files.length ? files[files.length - 1] : null;

  if (!registryMissing && !applied) {
    return { status: 'unknown', reason: 'the migration registry could not be read', pending: [], unregistered: [], missing: [], newest_file: newestFile && newestFile.file, newest_applied: null, objects_checked: false };
  }

  const have = registryMissing ? new Set() : applied;
  const unregistered = checked.filter((f) => !have.has(f.file));
  const missing = catalogue ? missingObjects(catalogue, manifest.filter((m) => m.n >= firstChecked)) : [];
  const pending = [...new Set([...unregistered.map((f) => f.n), ...missing.map((m) => m.migration)])].sort((a, b) => a - b);
  const appliedNumbers = files.filter((f) => have.has(f.file)).map((f) => f.n);

  return {
    status: pending.length ? 'behind' : 'ok',
    pending,
    unregistered,
    missing,
    newest_file: newestFile && newestFile.file,
    newest_applied: appliedNumbers.length ? Math.max(...appliedNumbers) : null,
    objects_checked: Boolean(catalogue),
    registry_missing: Boolean(registryMissing),
  };
}

// name → migration, for every table, column and function in the manifest.
function buildIndex(manifest = REQUIRED_SCHEMA) {
  const tables = new Map();
  const columns = new Map();      // 'table.column' → n
  const columnNames = new Map();  // 'column' → Set(n) (for an error that does not name its table)
  const functions = new Map();
  const addColumn = (t, c, n) => {
    columns.set(`${t}.${c}`, n);
    if (!columnNames.has(c)) columnNames.set(c, new Set());
    columnNames.get(c).add(n);
  };
  for (const m of manifest) {
    for (const [t, cols] of Object.entries(m.tables || {})) { tables.set(t, m.n); for (const c of cols) addColumn(t, c, m.n); }
    for (const [t, cols] of Object.entries(m.columns || {})) for (const c of cols) addColumn(t, c, m.n);
    for (const f of m.functions || []) functions.set(f, m.n);
  }
  return { tables, columns, columnNames, functions };
}

const SCHEMA_ERROR_CODES = new Set(['42703', '42P01', '42883', 'PGRST202', 'PGRST204', 'PGRST205']);
const bare = (s) => String(s || '').replace(/^public\./, '').replace(/"/g, '');

// A supabase-js / PostgREST / Postgres "that object does not exist" error → the migration that
// creates it, but ONLY for an object the manifest knows. An unknown column stays an ordinary error:
// a typo in new code is a bug, not a pending migration.
// → { migration, kind, object, detail } | null
function migrationForError(err, index) {
  if (!err || !SCHEMA_ERROR_CODES.has(err.code)) return null;
  const idx = index || defaultIndex();
  const msg = String(err.message || '');
  let m;

  // PGRST204  Could not find the 'signup_status' column of 'users' in the schema cache
  if ((m = /Could not find the '([^']+)' column of '([^']+)'/.exec(msg))) {
    const n = idx.columns.get(`${bare(m[2])}.${m[1]}`);
    return n ? { migration: n, kind: 'column', object: bare(m[2]), detail: m[1] } : null;
  }
  // PGRST205  Could not find the table 'public.re_ai_usage' in the schema cache
  if ((m = /Could not find the table '([^']+)'/.exec(msg))) {
    const n = idx.tables.get(bare(m[1]));
    return n ? { migration: n, kind: 'table', object: bare(m[1]), detail: '' } : null;
  }
  // PGRST202  Could not find the function public.re_plan_write(args…) in the schema cache
  if ((m = /Could not find the function ([\w.]+)\(/.exec(msg))) {
    const name = bare(m[1]);
    const n = idx.functions.get(name);
    return n ? { migration: n, kind: 'function', object: name, detail: '' } : null;
  }
  // 42703  column users.signup_status does not exist   |   column "x" of relation "t" does not exist
  if ((m = /column ([\w"]+)\.([\w"]+) does not exist/.exec(msg))) {
    const t = bare(m[1]); const c = bare(m[2]);
    const n = idx.columns.get(`${t}.${c}`);
    return n ? { migration: n, kind: 'column', object: t, detail: c } : null;
  }
  if ((m = /column "?([\w]+)"? of relation "?([\w]+)"? does not exist/.exec(msg))) {
    const n = idx.columns.get(`${m[2]}.${m[1]}`);
    return n ? { migration: n, kind: 'column', object: m[2], detail: m[1] } : null;
  }
  if ((m = /column "?([\w]+)"? does not exist/.exec(msg))) {
    const ns = idx.columnNames.get(m[1]);
    if (ns && ns.size === 1) return { migration: [...ns][0], kind: 'column', object: '', detail: m[1] };
    return null;
  }
  // 42P01  relation "public.re_ai_usage" does not exist
  if ((m = /relation "?([\w.]+)"? does not exist/.exec(msg))) {
    const t = bare(m[1]);
    const n = idx.tables.get(t);
    return n ? { migration: n, kind: 'table', object: t, detail: '' } : null;
  }
  // 42883  function re_plan_write(uuid, …) does not exist
  if ((m = /function ([\w.]+)\(.*\) does not exist/.exec(msg))) {
    const name = bare(m[1]);
    const n = idx.functions.get(name);
    return n ? { migration: n, kind: 'function', object: name, detail: '' } : null;
  }
  return null;
}

let cachedIndex = null;
function defaultIndex() {
  if (!cachedIndex) cachedIndex = buildIndex(REQUIRED_SCHEMA);
  return cachedIndex;
}

function pendingMessage(pending) {
  const list = pending || [];
  if (!list.length) return 'Database update pending';
  if (list.length === 1) return `Database update pending (migration ${list[0]})`;
  return `Database update pending (migrations ${list.join(', ')})`;
}

// Is a request refused? Only where the gate is enforced, and only on a DEFINITE verdict of 'behind'.
// 'checking' (the first look is still running), 'unknown' (the look failed) and 'ok' never refuse:
// a network blip must not take the application down.
function isBlocking(state, { production, skip }) {
  if (!production || skip) return false;
  return state.status === 'behind';
}

// ── the guard: state, cache, single-flight ─────────────────────────────────

// io: { fetchApplied() → { applied:Set|null, registryMissing:bool }, fetchCatalogue() → catalogue|null,
//       listFiles() → [{n,file}] } — injected in tests, real below.
function createGuard({ io, now = () => Date.now(), log = console, manifest = REQUIRED_SCHEMA } = {}) {
  let state = { status: 'checking', checked_at: null, ever_ok: false, pending: [], missing: [], unregistered: [], objects_checked: false };
  let nextCheckAt = 0;
  let inflight = null;
  let lastLoggedKey = null;

  async function run() {
    let verdict;
    try {
      const files = io.listFiles();
      const reg = await io.fetchApplied();
      let catalogue = null;
      try { catalogue = reg.applied || reg.registryMissing ? await io.fetchCatalogue() : null; } catch (e) { catalogue = null; }
      verdict = evaluate({ files, applied: reg.applied, registryMissing: reg.registryMissing, catalogue, manifest });
    } catch (e) {
      verdict = { status: 'unknown', reason: `could not check: ${e && e.message ? e.message : e}`, pending: [], unregistered: [], missing: [], objects_checked: false };
    }
    const t = now();
    const everOk = state.ever_ok || verdict.status === 'ok';
    if (verdict.status === 'unknown' && (state.status === 'ok' || state.status === 'behind')) {
      // A blip changes nothing: the last definite answer (ok, or behind) stands — keep it, try again soon.
      state = { ...state, last_unknown_at: t, last_unknown_reason: verdict.reason, ever_ok: everOk };
      nextCheckAt = t + UNKNOWN_TTL_MS;
      return state;
    }
    state = { ...verdict, checked_at: t, ever_ok: everOk };
    nextCheckAt = t + (verdict.status === 'ok' ? OK_TTL_MS : verdict.status === 'behind' ? BEHIND_TTL_MS : UNKNOWN_TTL_MS);

    const key = `${verdict.status}:${(verdict.pending || []).join(',')}`;
    if (key !== lastLoggedKey) {
      lastLoggedKey = key;
      if (verdict.status === 'behind') {
        const what = (verdict.missing || []).slice(0, 12).map((m) => `${m.object}${m.detail ? '.' + m.detail : ''}`).join(', ');
        log.error(`[schema] pending migrations: ${verdict.pending.join(', ')}${what ? ` (missing: ${what}${verdict.missing.length > 12 ? ', …' : ''})` : ''}`);
      } else if (verdict.status === 'ok') {
        log.log(`[schema] database is up to date (newest migration ${verdict.newest_applied})`);
      } else {
        log.warn(`[schema] could not check migrations: ${verdict.reason}`);
      }
    }
    return state;
  }

  // check(): the cached verdict while it is fresh; otherwise one check, shared by every caller waiting.
  async function check({ force = false } = {}) {
    if (!force && now() < nextCheckAt && state.status !== 'checking') return state;
    if (!inflight) inflight = run().finally(() => { inflight = null; });
    return inflight;
  }

  // Something just failed on an object a migration owns: look again soon rather than at the next TTL.
  function noteMissing(migration) {
    if (migration && !state.pending.includes(migration)) nextCheckAt = 0;
  }

  return { check, noteMissing, getState: () => state, _reset: () => { state = { status: 'checking', checked_at: null, ever_ok: false, pending: [], missing: [], unregistered: [], objects_checked: false }; nextCheckAt = 0; lastLoggedKey = null; } };
}

// ── real I/O ───────────────────────────────────────────────────────────────

function realIo() {
  return {
    listFiles: () => listMigrationFiles(),
    async fetchApplied() {
      const { supabaseRaw } = require('../middleware/orgContext');
      const { data, error } = await supabaseRaw.from('schema_migrations').select('filename').limit(5000);
      if (error) {
        // 42P01 / PGRST205: the registry itself does not exist — a database that never ran 082.
        if (error.code === '42P01' || error.code === 'PGRST205') return { applied: null, registryMissing: true };
        throw new Error(error.message || error.code || 'registry read failed');
      }
      return { applied: new Set((data || []).map((r) => r.filename)), registryMissing: false };
    },
    async fetchCatalogue() {
      const env = require('../config/env');
      const res = await fetch(`${env.supabase.url}/rest/v1/`, {
        headers: { apikey: env.supabase.serviceRoleKey, Authorization: `Bearer ${env.supabase.serviceRoleKey}`, Accept: 'application/openapi+json' },
        signal: AbortSignal.timeout(CATALOGUE_TIMEOUT_MS),
      });
      if (!res.ok) return null;
      return catalogueFromOpenApi(await res.json());
    },
  };
}

let defaultGuard = null;
function guard() {
  if (!defaultGuard) defaultGuard = createGuard({ io: realIo() });
  return defaultGuard;
}

module.exports = {
  // pure
  migrationNumber, listMigrationFiles, catalogueFromOpenApi, missingObjects, evaluate, buildIndex,
  migrationForError, pendingMessage, isBlocking,
  // stateful
  createGuard, guard,
  OK_TTL_MS, BEHIND_TTL_MS, UNKNOWN_TTL_MS,
};
