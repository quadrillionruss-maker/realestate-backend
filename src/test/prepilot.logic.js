// prepilot.logic.js — fixes from the pre-pilot audit, Phase 2.
//
// Called from logic.test.js with that file's own test helpers, so it counts in
// the same totals. Offline: stand-ins replace Supabase and Storage.
//
// WHAT IS PROVEN HERE
//   * exports and the backup read EVERY row — through a PostgREST stand-in that
//     answers at most 300 rows a request, silently, as "Max rows" does (C1-H3) —
//     and a mutant that stops on a short page FAILS
//   * the backup builds on archiver 8, writes json as json, and a read that fails
//     part-way fails the whole backup rather than leaving a short file (C1-H2)
//   * 2FA setup needs the current password and never switches 2FA off (C1-M1);
//     sign-in attempts are counted before they are checked, so parallel guesses
//     stop at the lockout; a 2FA code and a backup code work once (C1-L2)
//   * a Sales Executive reaches only their own book through the per-record audit
//     trail, a document by id and the project timeline; Documentation sees no
//     naira figure there and no payment document (C1-M4, C1-M5, C3-L2)
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const Module = require('module');

const ROOT = path.join(__dirname, '..', '..');
const ORG = '11111111-1111-4111-8111-111111111111';
const OTHER_ORG = '22222222-2222-4222-8222-222222222222';

// The same source with one expression swapped, so a test can be shown to FAIL
// when the behaviour it guards is removed.
function loadMutant(rel, from, to) {
  const file = require.resolve(rel);
  let text = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
  const pairs = Array.isArray(from) ? from : [[from, to]];
  for (const [a, b] of pairs) {
    if (text.split(a).length !== 2) throw new Error(`mutation target must occur exactly once in ${rel}: ${a}`);
    text = text.replace(a, () => b);
  }
  const m = new Module(file, module);
  m.filename = file;
  m.paths = Module._nodeModulePaths(path.dirname(file));
  m._compile(text, file);
  return m.exports;
}

// A PostgREST stand-in for paging: select / eq / neq / in / is / gt / order / limit,
// and at most `maxRows` rows per answer whatever was asked for.
function pagingStore(tables, { maxRows = 300, onRequest } = {}) {
  const requests = [];
  function from(table) {
    const q = { table, filters: [], order: null, limit: null };
    const b = {
      select() { return b; },
      eq(c, v) { q.filters.push((r) => r[c] === v); return b; },
      neq(c, v) { q.filters.push((r) => r[c] !== v); return b; },
      in(c, vs) { q.filters.push((r) => vs.includes(r[c])); return b; },
      is(c, v) { q.filters.push((r) => (r[c] === undefined ? null : r[c]) === v); return b; },
      gt(c, v) { q.filters.push((r) => r[c] !== null && r[c] !== undefined && String(r[c]) > String(v)); return b; },
      order(c, o) { q.order = [c, !(o && o.ascending === false)]; return b; },
      limit(n) { q.limit = n; return b; },
      then(resolve, reject) {
        return Promise.resolve().then(() => {
          requests.push(q);
          if (onRequest) {
            const override = onRequest(q, requests.length, tables);
            if (override) return override;
          }
          let rows = (tables[table] || []).filter((r) => q.filters.every((f) => f(r)));
          if (q.order) {
            const [c, asc] = q.order;
            rows = rows.slice().sort((x, y) => (String(x[c]) < String(y[c]) ? -1 : String(x[c]) > String(y[c]) ? 1 : 0) * (asc ? 1 : -1));
          }
          rows = rows.slice(0, Math.min(q.limit == null ? Infinity : q.limit, maxRows));
          return { data: rows.map((r) => JSON.parse(JSON.stringify(r))), error: null };
        }).then(resolve, reject);
      },
    };
    return b;
  }
  return { from, requests };
}

async function withAdmin(store, fn) {
  const { supabaseAdmin } = require('../middleware/orgContext');
  const saved = supabaseAdmin.from;
  supabaseAdmin.from = store.from;
  try { return await fn(); } finally { supabaseAdmin.from = saved; }
}


// A users table for the auth tests: each request is applied whole, as one SQL
// statement is, so conditional updates race exactly as they would in Postgres.
// update(...).select() answers the rows it changed.
function usersStore(rows, { onRequest } = {}) {
  const log = [];
  const parseOr = (expr) => expr.split(',').map((clause) => {
    const [col, op, ...rest] = clause.split('.');
    const val = rest.join('.');
    return (r) => {
      const v = r[col] === undefined ? null : r[col];
      if (op === 'is') return val === 'null' ? v === null : String(v) === val;
      if (op === 'lt') return v !== null && Number(v) < Number(val);
      if (op === 'gt') return v !== null && Number(v) > Number(val);
      if (op === 'eq') return String(v) === val;
      throw new Error('or: ' + clause);
    };
  });
  const same = (a, b) => (Array.isArray(a) && typeof b === 'string' ? JSON.stringify(a) === JSON.stringify(JSON.parse(b)) : a === b);
  function from(table) {
    if (table !== 'users') throw new Error('usersStore: ' + table);
    const q = { filters: [], patch: null, returning: false };
    const run = () => {
      const req = { patch: q.patch };
      log.push(req);
      if (onRequest) { const o = onRequest(req, rows); if (o) return o; }
      const hit = rows.filter((r) => q.filters.every((fn) => fn(r)));
      if (q.patch) {
        for (const r of hit) Object.assign(r, JSON.parse(JSON.stringify(q.patch)));
        req.changed = hit.length;
        return { data: q.returning ? hit.map((r) => ({ id: r.id })) : null, error: null };
      }
      return { data: hit.map((r) => JSON.parse(JSON.stringify(r))), error: null };
    };
    const b = {
      select() { if (q.patch) q.returning = true; return b; },
      update(p) { q.patch = p; return b; },
      eq(c, v) { q.filters.push((r) => same(r[c] === undefined ? null : r[c], v)); return b; },
      is(c, v) { q.filters.push((r) => (r[c] === undefined ? null : r[c]) === v); return b; },
      or(expr) { const fns = parseOr(expr); q.filters.push((r) => fns.some((fn) => fn(r))); return b; },
      maybeSingle: async () => { await null; const r = run(); return r.error ? r : { data: (r.data || [])[0] || null, error: null }; },
      single: async () => { await null; const r = run(); return r.error ? r : { data: (r.data || [])[0] || null, error: null }; },
      then(resolve, reject) { return Promise.resolve().then(run).then(resolve, reject); },
    };
    return b;
  }
  return { from, log, rows };
}

const uuid = () => crypto.randomUUID();
const isoDay = (n) => new Date(Date.UTC(2025, 0, 1) + n * 86400000).toISOString();

// A minimal zip reader (central directory + deflate), enough to open what the
// backup builds without another dependency.
function unzip(buf) {
  const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (eocd < 0) throw new Error('not a zip');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const out = {};
  for (let i = 0; i < count; i += 1) {
    const method = buf.readUInt16LE(p + 10);
    const size = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const body = buf.subarray(start, start + size);
    out[name] = (method === 8 ? zlib.inflateRawSync(body) : body).toString('utf8');
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

async function run({ assert, test, testAsync, section }) {
  const paging = require('../utils/paging');
  const { readAllRows, orderRows } = paging;
  const { parseCsv } = require('../utils/csv');

  section('Exports and the backup — every row, not the first "Max rows" (audit C1-H2, C1-H3)');

  const seeded = (n, extra = () => ({})) => Array.from({ length: n }, (_, i) => ({ id: uuid(), organization_id: ORG, ...extra(i) }));

  await testAsync('readAllRows: 2,345 rows through a server that answers 300 at a time — every row once, read by key until an EMPTY page', async () => {
    const rows = [...seeded(2345), ...seeded(40).map((r) => ({ ...r, organization_id: OTHER_ORG }))];
    const store = pagingStore({ t: rows }, { maxRows: 300 });
    const single = await store.from('t').select('*').eq('organization_id', ORG);
    assert.strictEqual(single.data.length, 300, 'the stand-in really caps a single read, as Supabase does');
    const got = await readAllRows(() => store.from('t').select('*').eq('organization_id', ORG));
    assert.strictEqual(got.length, 2345);
    assert.strictEqual(new Set(got.map((r) => r.id)).size, 2345, 'no row twice');
    assert.ok(got.every((r) => r.organization_id === ORG), 'no other workspace');
    assert.strictEqual(store.requests.length - 1, Math.ceil(2345 / 300) + 1, 'pages, then one empty answer');
  });

  await testAsync('MUTATION: stopping on a SHORT page (the usual loop) loses rows when "Max rows" is below the page size — the test can tell', async () => {
    const mutant = loadMutant('../utils/paging', 'if (!data || data.length === 0) return;', 'if (!data || data.length < pageSize) return;');
    const store = pagingStore({ t: seeded(2345) }, { maxRows: 300 });
    const got = await mutant.readAllRows(() => store.from('t').select('*').eq('organization_id', ORG));
    assert.ok(got.length < 2345, `the mutant read ${got.length}`);
  });

  await testAsync('readAllRows: a row deleted mid-export does not shift the pages — no other row is skipped or repeated (keyset, not offset)', async () => {
    const rows = seeded(1000);
    const sorted = rows.map((r) => r.id).sort();
    const store = pagingStore({ t: rows }, {
      maxRows: 300,
      onRequest: (q, n, tables) => { if (n === 2) tables.t = tables.t.filter((r) => r.id !== sorted[0]); return null; },
    });
    const got = await readAllRows(() => store.from('t').select('*'));
    assert.deepStrictEqual(got.map((r) => r.id), sorted, 'every row that existed when its page was read, once, in key order');
  });

  await testAsync('readAllRows: past maxRows it refuses with a 413 instead of returning a short file; at the limit it does not', async () => {
    const store = pagingStore({ t: seeded(1200) }, { maxRows: 300 });
    const err = await readAllRows(() => store.from('t').select('*'), { maxRows: 1000 }).then(() => null, (e) => e);
    assert.ok(err, 'it must refuse');
    assert.strictEqual(err.statusCode, 413);
    assert.strictEqual(err.code, 'EXPORT_TOO_LARGE');
    assert.ok(/more than 1,000 rows/.test(err.message), err.message);
    assert.strictEqual((await readAllRows(() => store.from('t').select('*'), { maxRows: 1200 })).length, 1200);
    assert.strictEqual(paging.EXPORT_ROW_LIMIT, 100000);
  });

  await testAsync('readAllRows: a failed page throws that error (no partial result); a missing or stuck key throws instead of looping', async () => {
    const boom = { message: 'connection reset', code: 'XX000' };
    const failing = pagingStore({ t: seeded(900) }, { maxRows: 300, onRequest: (q, n) => (n === 3 ? { data: null, error: boom } : null) });
    assert.strictEqual(await readAllRows(() => failing.from('t').select('*')).then(() => null, (e) => e), boom);
    const keyless = pagingStore({ t: seeded(5).map(({ id, ...rest }) => rest) });
    assert.ok(/carry no "id"/.test((await readAllRows(() => keyless.from('t').select('*')).catch((e) => e)).message));
    const page = seeded(3);
    const stuck = pagingStore({}, { onRequest: () => ({ data: page, error: null }) });
    assert.ok(/did not advance/.test((await readAllRows(() => stuck.from('t').select('*')).catch((e) => e)).message));
  });

  test('orderRows: the order the database used to give — nulls last ascending and first descending, text as a reader expects, ties kept, input untouched', () => {
    const input = [{ k: 'bola', i: 1 }, { k: null, i: 2 }, { k: 'Adaeze', i: 3 }, { k: 'adaeze', i: 4 }, { k: 'Chidi', i: 5 }];
    assert.deepStrictEqual(orderRows(input, 'k').map((r) => r.i), [3, 4, 1, 5, 2]);
    assert.deepStrictEqual(orderRows(input, 'k', { ascending: false }).map((r) => r.i), [2, 5, 1, 3, 4]);
    assert.deepStrictEqual(input.map((r) => r.i), [1, 2, 3, 4, 5]);
    assert.deepStrictEqual(orderRows([{ d: '2026-02-01T00:00:00+00:00' }, { d: '2026-12-01T00:00:00+00:00' }, { d: '2025-12-31T23:00:00+00:00' }], 'd', { ascending: false }).map((r) => r.d.slice(0, 7)),
      ['2026-12', '2026-02', '2025-12']);
    assert.deepStrictEqual(orderRows([{ n: 10 }, { n: 9 }, { n: 100 }], 'n').map((r) => r.n), [9, 10, 100]);
  });

  // Each export kind: its table, the column its file is ordered by, and the direction.
  const KINDS = {
    customers: ['re_customers', 'full_name', true],
    payments: ['re_payments', 'paid_at', false],
    schedule: ['re_installment_schedule', 'due_date', true],
    hardship: ['re_hardship_requests', 'created_at', false],
    legal_cases: ['re_legal_cases', 'created_at', false],
    financing_requests: ['re_financing_requests', 'created_at', false],
    handover: ['re_handover_checklists', 'created_at', false],
    contractor_payments: ['re_contractor_payments', 'due_date', false],
    community: ['re_community_posts', 'created_at', false],
  };

  await testAsync('every report export (all nine kinds) returns all 1,234 of its rows, none of another workspace, in the order the file always had', async () => {
    const { EXPORTS } = require('../routes/reports');
    assert.deepStrictEqual(Object.keys(EXPORTS).sort(), Object.keys(KINDS).sort(), 'a new export kind must be added here');
    for (const [kind, [table, col, asc]] of Object.entries(KINDS)) {
      const value = (i) => (col === 'full_name' ? `Buyer ${String((i * 7919) % 1234).padStart(4, '0')}` : isoDay((i * 7919) % 1234));
      const tables = { [table]: [...seeded(1234, (i) => ({ [col]: value(i) })), ...seeded(25, (i) => ({ [col]: value(i), organization_id: OTHER_ORG }))] };
      const store = pagingStore(tables, { maxRows: 300 });
      const rows = await withAdmin(store, () => EXPORTS[kind].load(ORG, {}));
      assert.strictEqual(rows.length, 1234, `${kind}: ${rows.length} rows`);
      assert.ok(rows.every((r) => r.organization_id === ORG), `${kind}: another workspace's row`);
      for (let i = 1; i < rows.length; i += 1) {
        const ok = asc ? String(rows[i - 1][col]) <= String(rows[i][col]) : String(rows[i - 1][col]) >= String(rows[i][col]);
        assert.ok(ok, `${kind}: out of order at ${i}`);
      }
    }
  });

  await testAsync('"Export selected" (customers, ids=…) still returns exactly the chosen buyers', async () => {
    const { EXPORTS } = require('../routes/reports');
    const rows = seeded(50, (i) => ({ full_name: `B${i}` }));
    const pick = [rows[3].id, rows[17].id, rows[42].id];
    const got = await withAdmin(pagingStore({ re_customers: rows }), () => EXPORTS.customers.load(ORG, { ids: pick.join(', ') }));
    assert.deepStrictEqual(got.map((r) => r.id).sort(), pick.slice().sort());
  });

  await testAsync('the custom export reads every live reservation (cancelled left out), newest first', async () => {
    const { loadCustomReportRows } = require('../routes/reports');
    const rows = seeded(1500, (i) => ({ reserved_at: isoDay(i % 900), status: i % 10 === 0 ? 'cancelled' : 'active' }));
    const got = await withAdmin(pagingStore({ re_reservations: rows }, { maxRows: 300 }), () => loadCustomReportRows(ORG));
    assert.strictEqual(got.length, 1350);
    assert.ok(got.every((r) => r.status !== 'cancelled'));
    for (let i = 1; i < got.length; i += 1) assert.ok(got[i - 1].reserved_at >= got[i].reserved_at, `order at ${i}`);
  });

  await testAsync('the audit-log export ("a complete record … for a lawyer or a regulator") has every entry, newest first', async () => {
    const { loadAuditExportRows } = require('../routes/audit');
    const rows = [...seeded(2500, (i) => ({ created_at: isoDay(i % 1000), action: 'x' })), ...seeded(10, () => ({ organization_id: OTHER_ORG, created_at: isoDay(1) }))];
    const got = await withAdmin(pagingStore({ re_audit_log: rows }, { maxRows: 300 }), () => loadAuditExportRows(ORG));
    assert.strictEqual(got.length, 2500);
    assert.ok(got.every((r) => r.organization_id === ORG));
    for (let i = 1; i < got.length; i += 1) assert.ok(got[i - 1].created_at >= got[i].created_at, `order at ${i}`);
  });

  test('SOURCE GUARD: no export loader reads in one request any more', () => {
    const reports = fs.readFileSync(path.join(ROOT, 'src', 'routes', 'reports.js'), 'utf8');
    const block = reports.slice(reports.indexOf('const EXPORTS = {'), reports.indexOf("router.get('/export/:kind'"));
    assert.strictEqual((block.match(/async load\(/g) || []).length, Object.keys(KINDS).length);
    assert.strictEqual((block.match(/readAllRows\(/g) || []).length, Object.keys(KINDS).length, 'each load reads through readAllRows');
    assert.ok(!/const \{ data, error \} = await supabaseAdmin/.test(block), 'a one-request read is back in EXPORTS');
    const custom = reports.slice(reports.indexOf('async function loadCustomReportRows'), reports.indexOf("router.get('/custom-export'"));
    assert.ok(/readAllRows\(/.test(custom));
    const audit = fs.readFileSync(path.join(ROOT, 'src', 'routes', 'audit.js'), 'utf8');
    assert.ok(/async function loadAuditExportRows[\s\S]{0,200}readAllRows\(/.test(audit));
    assert.ok(/const rows = await loadAuditExportRows\(req\.orgId\)/.test(audit));
  });

  // ── The backup ──────────────────────────────────────────────────────────────
  const backup = require('../services/backupService');

  test('the backup builds on the installed archiver (8 exports classes; the old archiver("zip") call is what failed)', () => {
    const lib = require('archiver');
    assert.strictEqual(typeof lib, 'object', 'archiver 8: a module of classes, not a factory');
    assert.strictEqual(typeof lib.ZipArchive, 'function');
    const zip = backup.createZip({ zlib: { level: 1 } });
    assert.strictEqual(typeof zip.append, 'function');
    zip.abort();
  });

  function backupTables() {
    const tables = {};
    for (const { table } of backup.TABLES) tables[table] = [];
    tables.re_audit_log = [
      ...seeded(2345, (i) => ({ action: 'payment.record', summary: `entry ${i}`, metadata: { amount: 1000 + i, note: 'a, "quoted" value' }, created_at: isoDay(i % 400) })),
      ...seeded(30, () => ({ organization_id: OTHER_ORG, action: 'other', summary: 'NOT THIS WORKSPACE', metadata: {}, created_at: isoDay(1) })),
    ];
    tables.re_customers = seeded(3, (i) => ({ full_name: `=HYPERLINK("x") ${i}`, phone: '0803', created_at: isoDay(i) }));
    return tables;
  }

  await testAsync('the backup zip holds every row of every table (2,345 audit entries through a 300-row cap), json as json, no other workspace', async () => {
    const store = pagingStore(backupTables(), { maxRows: 300 });
    const { zip, counts } = await withAdmin(store, () => backup.buildZip(ORG));
    assert.strictEqual(zip.subarray(0, 2).toString(), 'PK');
    const files = unzip(zip);
    assert.deepStrictEqual(Object.keys(files).sort(), backup.TABLES.map((t) => t.file).sort());
    const audit = parseCsv(files['audit_log.csv']);
    const header = audit[0];
    const body = audit.slice(1).filter((r) => r.length > 1);
    assert.strictEqual(body.length, 2345, `audit_log.csv has ${body.length} rows`);
    assert.strictEqual(counts.re_audit_log, 2345);
    assert.ok(!files['audit_log.csv'].includes('NOT THIS WORKSPACE'));
    assert.ok(!files['audit_log.csv'].includes('[object Object]'), 'json columns must not come out as [object Object]');
    const meta = JSON.parse(body[0][header.indexOf('metadata')]);
    assert.ok(meta.amount >= 1000 && meta.note === 'a, "quoted" value', 'metadata is its JSON text, quoted safely');
    assert.ok(files['audit_log.csv'].startsWith('﻿') && files['audit_log.csv'].includes('\r\n'), 'BOM and CRLF, like every other export');
    assert.ok(files['buyers.csv'].includes("'=HYPERLINK"), 'formula cells are neutralised, as in toCsv');
    assert.ok(/No rows\./.test(files['payments.csv']), 'an empty table says so');
    assert.strictEqual(counts.re_payments, 0);
  });

  await testAsync('a read that fails part-way fails the WHOLE backup (rejects, does not hang, no zip with a short file)', async () => {
    const boom = { message: 'statement timeout', code: '57014' };
    let auditRequests = 0;
    const store = pagingStore(backupTables(), {
      maxRows: 300,
      onRequest: (q) => (q.table === 're_audit_log' && ++auditRequests === 3 ? { data: null, error: boom } : null),
    });
    const outcome = await Promise.race([
      withAdmin(store, () => backup.buildZip(ORG)).then(() => 'resolved', (e) => e),
      new Promise((r) => setTimeout(() => r('hung'), 5000)),
    ]);
    assert.strictEqual(outcome, boom);
  });

  await testAsync('buildBackup: uploads the zip under the workspace\'s own folder and hands back a signed link with the row counts', async () => {
    const { supabaseAdmin } = require('../middleware/orgContext');
    const savedStorage = Object.getOwnPropertyDescriptor(supabaseAdmin, 'storage');
    const uploads = [];
    const fakeStorage = {
      listBuckets: async () => ({ data: [{ name: require('../config/env').storage.backupsBucket }], error: null }),
      createBucket: async () => ({ error: null }),
      from: () => ({
        upload: async (p, body, opts) => { uploads.push({ p, body, opts }); return { error: null }; },
        createSignedUrl: async (p, ttl) => ({ data: { signedUrl: `signed://${p}?ttl=${ttl}` }, error: null }),
      }),
    };
    Object.defineProperty(supabaseAdmin, 'storage', { value: fakeStorage, configurable: true, writable: true });
    try {
      const result = await withAdmin(pagingStore(backupTables(), { maxRows: 300 }), () => backup.buildBackup(ORG));
      assert.strictEqual(uploads.length, 1);
      assert.ok(uploads[0].p.startsWith(`${ORG}/backup-`), uploads[0].p);
      assert.strictEqual(uploads[0].opts.contentType, 'application/zip');
      assert.strictEqual(Buffer.from(uploads[0].body).subarray(0, 2).toString(), 'PK');
      assert.strictEqual(result.rows['audit_log.csv'], 2345);
      assert.strictEqual(result.rows['buyers.csv'], 3);
      assert.ok(result.url.startsWith('signed://'));
    } finally {
      if (savedStorage) Object.defineProperty(supabaseAdmin, 'storage', savedStorage);
      else delete supabaseAdmin.storage;
    }
  });

  await runTwoFactorTests({ assert, test, testAsync, section });
  await runAdminDeleteTests({ assert, test, testAsync, section });
  await runCallerIpTests({ assert, test, testAsync, section });
  await runRoleFilterTests({ assert, test, testAsync, section });
  await runDependencyTests({ assert, test, testAsync, section });
  await runOfflineTests({ assert, test, testAsync, section });
  await runCompressionTests({ assert, test, testAsync, section });
  await runRoleScreenTests({ assert, test, testAsync, section });
}

// ── 2FA setup and the sign-in counters (audit C1-M1, C1-L2) ──────────────────
async function runTwoFactorTests({ assert, test, testAsync, section }) {
  const speakeasy = require('speakeasy');
  const { encrypt } = require('../utils/credentials');
  const { supabaseAdmin } = require('../middleware/orgContext');
  const auth = require('../services/authService');
  const PASSWORD = 'the-right-password-123';
  const hash = await auth.hashPassword(PASSWORD);
  const quietly = async (fn) => {
    const saved = console.warn; console.warn = () => {};
    try { return await fn(); } finally { console.warn = saved; }
  };
  const withUsers = async (store, fn) => {
    const saved = supabaseAdmin.from;
    supabaseAdmin.from = store.from;
    try { return await quietly(fn); } finally { supabaseAdmin.from = saved; }
  };
  const failure = (p) => p.then(() => null, (e) => e);
  const secret = speakeasy.generateSecret({ length: 20 }).base32;
  const codeAt = (offsetSteps = 0) => speakeasy.totp({ secret, encoding: 'base32', time: Math.floor(Date.now() / 1000) + offsetSteps * 30 });
  const account = (extra = {}) => ({
    id: uuid(), email: `acct-${uuid().slice(0, 8)}@example.com`, full_name: 'Owner', company_name: null, avatar_url: null,
    created_at: isoDay(0), token_version: 0, email_verified_at: isoDay(0), google_sub: null,
    password_hash: hash, failed_login_count: 0, locked_until: null,
    totp_enabled: false, totp_secret_encrypted: null, totp_backup_codes: [], totp_last_step: null, ...extra,
  });
  const withTwoFactor = async (extra = {}) => {
    const backup = ['AAAAA-11111', 'BBBBB-22222', 'CCCCC-33333'];
    return { backup, user: account({ totp_enabled: true, totp_secret_encrypted: encrypt(secret), totp_backup_codes: await Promise.all(backup.map((c) => auth.hashPassword(c))), ...extra }) };
  };
  const partialFor = async (store, user) => {
    const r = await withUsers(store, () => auth.login({ email: user.email, password: PASSWORD }));
    assert.strictEqual(r.requires_2fa, true);
    return r.partial_token;
  };

  section('2FA setup needs the password and never switches 2FA off; sign-in attempts and codes are counted once (audit C1-M1, C1-L2)');

  await testAsync('setup while 2FA is ON is refused (409) — the secret, the switch and the backup codes are untouched, even with the right password', async () => {
    const { user } = await withTwoFactor();
    const before = JSON.parse(JSON.stringify(user));
    const store = usersStore([user]);
    const err = await withUsers(store, () => failure(auth.setupTotp(user.id, user.email, { currentPassword: PASSWORD })));
    assert.ok(err, 'it must refuse');
    assert.strictEqual(err.statusCode, 409);
    assert.ok(/turn it off first/.test(err.message));
    for (const k of ['totp_enabled', 'totp_secret_encrypted', 'totp_backup_codes']) assert.deepStrictEqual(user[k], before[k], k);
  });

  await testAsync('MUTATION: without the "already on" check and the conditional write, setup switches 2FA off — the test can tell', async () => {
    const mutant = loadMutant('../services/authService', [
      ['  if (user.totp_enabled) {\n    throw conflict(\'Two-factor authentication is already on. To set it up again', '  if (false) {\n    throw conflict(\'Two-factor authentication is already on. To set it up again'],
      ['    .update({ totp_secret_encrypted: encrypt(secret.base32), totp_backup_codes: [] })\n    .eq(\'id\', userId)\n    .eq(\'totp_enabled\', false)', '    .update({ totp_secret_encrypted: encrypt(secret.base32), totp_enabled: false, totp_backup_codes: [] })\n    .eq(\'id\', userId)'],
    ]);
    const { user } = await withTwoFactor();
    await withUsers(usersStore([user]), () => mutant.setupTotp(user.id, user.email, { currentPassword: PASSWORD }));
    assert.strictEqual(user.totp_enabled, false, 'the mutant switched 2FA off, as the old code did');
  });

  await testAsync('setup needs the current password: none → 400, wrong → 401 (and counted), right → a pending secret with 2FA still off', async () => {
    const user = account();
    const store = usersStore([user]);
    const none = await withUsers(store, () => failure(auth.setupTotp(user.id, user.email, {})));
    assert.strictEqual(none.statusCode, 400);
    const wrong = await withUsers(store, () => failure(auth.setupTotp(user.id, user.email, { currentPassword: 'not-it-at-all' })));
    assert.strictEqual(wrong.statusCode, 401);
    assert.strictEqual(user.failed_login_count, 1, 'a wrong password here counts towards the lockout');
    assert.strictEqual(user.totp_secret_encrypted, null);
    const ok = await withUsers(store, () => auth.setupTotp(user.id, user.email, { currentPassword: PASSWORD }));
    assert.ok(ok.secret && ok.otpauth_url);
    assert.ok(user.totp_secret_encrypted, 'the pending secret is stored');
    assert.strictEqual(user.totp_enabled, false);
    assert.strictEqual(user.failed_login_count, 1, 'a right password gives its own attempt back, it does not wipe the count');
  });

  await testAsync('setup: an account with no password (Google only) needs none; a setup that races a finished enrolment is refused', async () => {
    const google = account({ password_hash: null, google_sub: 'g-1' });
    assert.ok((await withUsers(usersStore([google]), () => auth.setupTotp(google.id, google.email, {}))).secret);
    const racing = account();
    const store = usersStore([racing], { onRequest: (req, rows) => { if (req.patch && req.patch.totp_secret_encrypted) rows[0].totp_enabled = true; return null; } });
    const err = await withUsers(store, () => failure(auth.setupTotp(racing.id, racing.email, { currentPassword: PASSWORD })));
    assert.strictEqual(err && err.statusCode, 409);
    assert.strictEqual(racing.totp_enabled, true);
  });

  await testAsync('verifying setup once 2FA is on is refused — it no longer mints a fresh set of backup codes for whoever holds the session', async () => {
    const { user } = await withTwoFactor();
    const codesBefore = user.totp_backup_codes.slice();
    const err = await withUsers(usersStore([user]), () => failure(auth.verifyTotpSetup(user.id, codeAt(0))));
    assert.strictEqual(err && err.statusCode, 409);
    assert.deepStrictEqual(user.totp_backup_codes, codesBefore);
  });

  await testAsync('enrolment end to end: setup → verify with a real code → 2FA on, 8 backup codes, and that same code cannot then sign in', async () => {
    const user = account();
    const store = usersStore([user]);
    const setup = await withUsers(store, () => auth.setupTotp(user.id, user.email, { currentPassword: PASSWORD }));
    const code = speakeasy.totp({ secret: setup.secret, encoding: 'base32' });
    const { backup_codes: codes } = await withUsers(store, () => auth.verifyTotpSetup(user.id, code));
    assert.strictEqual(codes.length, 8);
    assert.strictEqual(user.totp_enabled, true);
    const partial = await partialFor(store, user);
    const replay = await withUsers(store, () => failure(auth.loginWithTotp({ partialToken: partial, code })));
    assert.ok(replay && /already been used/.test(replay.message), replay && replay.message);
  });

  await testAsync('a 2FA code signs in ONCE: the same code again is refused, two at once let exactly one in, and the next step\'s code still works', async () => {
    const { user } = await withTwoFactor();
    const store = usersStore([user]);
    const code = codeAt(0);
    assert.ok((await withUsers(store, async () => auth.loginWithTotp({ partialToken: await partialFor(store, user), code }))).token);
    const again = await withUsers(store, async () => failure(auth.loginWithTotp({ partialToken: await partialFor(store, user), code })));
    assert.strictEqual(again && again.statusCode, 401);
    assert.ok(/already been used/.test(again.message));
    assert.ok((await withUsers(store, async () => auth.loginWithTotp({ partialToken: await partialFor(store, user), code: codeAt(1) }))).token, 'the next step\'s code is new');

    const { user: other } = await withTwoFactor();
    const store2 = usersStore([other]);
    const p1 = await partialFor(store2, other); const p2 = await partialFor(store2, other);
    const same = codeAt(0);
    const results = await withUsers(store2, () => Promise.all([p1, p2].map((p) => auth.loginWithTotp({ partialToken: p, code: same }).then(() => 'in', () => 'refused'))));
    assert.deepStrictEqual(results.sort(), ['in', 'refused']);
  });

  await testAsync('MUTATION: without the step check, a code signs in twice — the test can tell', async () => {
    const mutant = loadMutant('../services/authService', 'if (!(await claimTotpStep(user.id, step))) return { valid: false, usedBackupCode: null, reused: true };', '');
    const { user } = await withTwoFactor();
    const store = usersStore([user]);
    const code = codeAt(0);
    const login = async () => {
      const r = await withUsers(store, () => mutant.login({ email: user.email, password: PASSWORD }));
      return withUsers(store, () => mutant.loginWithTotp({ partialToken: r.partial_token, code }));
    };
    assert.ok((await login()).token);
    assert.ok((await login()).token, 'the mutant let the same code in twice');
  });

  await testAsync('before migrations/122 (no totp_last_step column) 2FA sign-in still works, without the replay guard', async () => {
    const { user } = await withTwoFactor();
    const store = usersStore([user], { onRequest: (req) => (req.patch && 'totp_last_step' in req.patch ? { data: null, error: { code: 'PGRST204', message: "Could not find the 'totp_last_step' column of 'users' in the schema cache" } } : null) });
    const code = codeAt(0);
    assert.ok((await withUsers(store, async () => auth.loginWithTotp({ partialToken: await partialFor(store, user), code }))).token);
    assert.ok((await withUsers(store, async () => auth.loginWithTotp({ partialToken: await partialFor(store, user), code }))).token, 'no guard until the migration runs');
  });

  await testAsync('a backup code works once — typed in lower case too — and two sign-ins with it at once let exactly one in', async () => {
    const { user, backup } = await withTwoFactor();
    const store = usersStore([user]);
    const first = await withUsers(store, async () => auth.loginWithTotp({ partialToken: await partialFor(store, user), code: backup[0].toLowerCase() }));
    assert.strictEqual(first.used_backup_code, true);
    assert.strictEqual(user.totp_backup_codes.length, 2);
    const again = await withUsers(store, async () => failure(auth.loginWithTotp({ partialToken: await partialFor(store, user), code: backup[0] })));
    assert.strictEqual(again && again.statusCode, 401);

    const { user: other, backup: codes2 } = await withTwoFactor();
    const store2 = usersStore([other]);
    const p = [await partialFor(store2, other), await partialFor(store2, other)];
    const results = await withUsers(store2, () => Promise.all(p.map((t) => auth.loginWithTotp({ partialToken: t, code: codes2[1] }).then(() => 'in', () => 'refused'))));
    assert.deepStrictEqual(results.sort(), ['in', 'refused']);
    assert.strictEqual(other.totp_backup_codes.length, 2);
  });

  await testAsync('two DIFFERENT backup codes used at once are both burned — neither brings the other back', async () => {
    const { user, backup } = await withTwoFactor();
    const store = usersStore([user]);
    const p = [await partialFor(store, user), await partialFor(store, user)];
    const results = await withUsers(store, () => Promise.all([
      auth.loginWithTotp({ partialToken: p[0], code: backup[0] }).then(() => 'in', (e) => e.message),
      auth.loginWithTotp({ partialToken: p[1], code: backup[1] }).then(() => 'in', (e) => e.message),
    ]));
    assert.deepStrictEqual(results, ['in', 'in']);
    assert.strictEqual(user.totp_backup_codes.length, 1, 'both burned, the third left');
  });

  await testAsync('twenty wrong passwords sent at once: at most five are ever checked, the account locks, and then even the right password is refused', async () => {
    const user = account();
    const store = usersStore([user]);
    const results = await withUsers(store, () => Promise.all(Array.from({ length: 20 }, () => auth.login({ email: user.email, password: 'wrong-guess-000' }).then(() => 'in', (e) => e.statusCode))));
    assert.ok(results.every((r) => r === 401));
    const claims = store.log.filter((r) => r.patch && 'failed_login_count' in r.patch && r.changed === 1 && r.patch.failed_login_count > 0).length;
    assert.ok(claims <= auth.MAX_FAILED_LOGIN_ATTEMPTS, `${claims} guesses were checked`);
    assert.ok(new Date(user.locked_until) > new Date(), 'locked');
    const right = await withUsers(store, () => failure(auth.login({ email: user.email, password: PASSWORD })));
    assert.strictEqual(right && right.message, 'Incorrect email or password.', 'same answer as a wrong password while locked');
  });

  await testAsync('MUTATION: counting without the conditional write lets parallel guesses past the limit — the test can tell', async () => {
    const mutant = loadMutant('../services/authService', ".update(updates).eq('id', user.id).eq('failed_login_count', Number(row.failed_login_count || 0)).select('id');", ".update(updates).eq('id', user.id).select('id');");
    const user = account();
    const store = usersStore([user]);
    await withUsers(store, () => Promise.all(Array.from({ length: 20 }, () => mutant.login({ email: user.email, password: 'wrong-guess-000' }).catch(() => null))));
    const claims = store.log.filter((r) => r.patch && 'failed_login_count' in r.patch && r.changed === 1 && r.patch.failed_login_count > 0).length;
    assert.ok(claims > auth.MAX_FAILED_LOGIN_ATTEMPTS, `the mutant checked only ${claims}`);
  });

  await testAsync('a lockout that has run out starts a fresh count: the right password signs in, a wrong one counts 1, not 6', async () => {
    const past = new Date(Date.now() - 60_000).toISOString();
    const a = account({ failed_login_count: 5, locked_until: past });
    assert.ok((await withUsers(usersStore([a]), () => auth.login({ email: a.email, password: PASSWORD }))).token);
    assert.strictEqual(a.failed_login_count, 0);
    const b = account({ failed_login_count: 5, locked_until: past });
    await withUsers(usersStore([b]), () => failure(auth.login({ email: b.email, password: 'nope-nope-nope' })));
    assert.strictEqual(b.failed_login_count, 1);
    assert.strictEqual(b.locked_until, null);
  });

  await testAsync('with 2FA on, a right password neither adds to nor clears the count — so a captured password cannot reset the code guesses', async () => {
    const { user } = await withTwoFactor({ failed_login_count: 3 });
    const store = usersStore([user]);
    const partial = await partialFor(store, user);
    assert.strictEqual(user.failed_login_count, 3);
    await withUsers(store, () => failure(auth.loginWithTotp({ partialToken: partial, code: '000000' })));
    assert.strictEqual(user.failed_login_count, 4);
    await partialFor(store, user);
    assert.strictEqual(user.failed_login_count, 4);
    await withUsers(store, () => failure(auth.loginWithTotp({ partialToken: partial, code: '000001' })));
    assert.ok(new Date(user.locked_until) > new Date(), 'the fifth wrong answer locks it');
    const locked = await withUsers(store, () => failure(auth.loginWithTotp({ partialToken: partial, code: codeAt(0) })));
    assert.ok(/temporarily locked/.test(locked.message));
  });

  await testAsync('if the counter cannot be written, sign-in still works (bookkeeping is never why a login fails)', async () => {
    const user = account();
    const store = usersStore([user], { onRequest: (req) => (req.patch && req.patch.failed_login_count > 0 ? { data: null, error: { code: '57014', message: 'statement timeout' } } : null) });
    assert.ok((await withUsers(store, () => auth.login({ email: user.email, password: PASSWORD }))).token);
  });

  await testAsync('turning 2FA off needs the password AND a code (a backup code works too); a wrong one is counted', async () => {
    const { user, backup } = await withTwoFactor();
    const store = usersStore([user]);
    const noCode = await withUsers(store, () => failure(auth.disableTotp(user.id, { currentPassword: PASSWORD, code: '000000' })));
    assert.strictEqual(noCode && noCode.statusCode, 400);
    assert.strictEqual(user.failed_login_count, 1);
    const noPassword = await withUsers(store, () => failure(auth.disableTotp(user.id, { currentPassword: 'wrong-wrong-1', code: codeAt(0) })));
    assert.strictEqual(noPassword && noPassword.statusCode, 401);
    assert.strictEqual(user.totp_enabled, true);
    await withUsers(store, () => auth.disableTotp(user.id, { currentPassword: PASSWORD, code: backup[2] }));
    assert.strictEqual(user.totp_enabled, false);
    assert.strictEqual(user.totp_secret_encrypted, null);
  });

  test('SOURCE GUARD: the route passes current_password to setup, and the code fields take a backup code', () => {
    const route = fs.readFileSync(path.join(ROOT, 'src', 'routes', 'auth.js'), 'utf8');
    assert.ok(/auth\.setupTotp\(req\.user\.id, req\.user\.email, \{ currentPassword: req\.body\?\.current_password \}\)/.test(route));
    const html = fs.readFileSync(path.join(ROOT, 'frontend', 'index.html'), 'utf8');
    assert.ok(/id="tfa-login-code"[^>]*maxlength="11"/.test(html.replace(/\s+/g, ' ')), 'sign-in code field takes an 11-character backup code');
    const screens = fs.readFileSync(path.join(ROOT, 'frontend', 'screens.js'), 'utf8');
    assert.ok(/tfa-off-code[\s\S]{0,200}maxlength="11"/.test(screens), 'the disable dialog takes a backup code');
    // R.authApi (/api/auth), not R.api (/api/re/auth, which does not exist) —
    // audit Phase 2 Batch B found the 2FA dialog posting to the latter.
    assert.ok(/R\.authApi\.post\('\/2fa\/setup', \{ current_password: password \}\)/.test(screens), 'setup asks for the password first');
  });
}

// ── Admin hard delete (audit C1-M2, C1-L7) ───────────────────────────────────
async function runAdminDeleteTests({ assert, testAsync, section }) {
  const orgContext = require('../middleware/orgContext');
  const USER = '33333333-3333-4333-8333-333333333333';
  const COLLEAGUE = '44444444-4444-4444-8444-444444444444';
  const TEAM = '55555555-5555-4555-8555-555555555555';

  // team_members / teams / users, inserts anywhere (audit trails), the wipe rpc.
  function adminStore({ members, teams, countError = null, countMissing = false }) {
    const calls = { wipes: [], deletes: [], inserts: [] };
    function from(table) {
      const q = { filters: [], head: false, del: false };
      const run = () => {
        if (q.insert) { calls.inserts.push(table); return { data: null, error: null }; }
        if (table === 'team_members' && q.head) {
          if (countError) return { count: null, data: null, error: countError };
          if (countMissing) return { count: undefined, data: null, error: null };
          return { count: members.filter((m) => q.filters.every((fn) => fn(m))).length, data: null, error: null };
        }
        const rows = table === 'team_members' ? members : table === 'teams' ? teams : table === 'users' ? [{ id: USER, email: 'owner@example.com' }] : [];
        const hit = rows.filter((r) => q.filters.every((fn) => fn(r)));
        if (q.del) { calls.deletes.push(table); return { data: null, error: null }; }
        return { data: hit, error: null };
      };
      const b = {
        select(_c, opts) { if (opts && opts.head) q.head = true; return b; },
        insert() { q.insert = true; return b; },
        delete() { q.del = true; return b; },
        eq(c, v) { q.filters.push((r) => r[c] === v); return b; },
        neq(c, v) { q.filters.push((r) => r[c] !== v); return b; },
        maybeSingle: async () => { const r = run(); return { data: (r.data || [])[0] || null, error: r.error }; },
        then(resolve, reject) { return Promise.resolve().then(run).then(resolve, reject); },
      };
      return b;
    }
    const rpc = async (name, args) => { calls.wipes.push(args.target_org_id); return { data: {}, error: null }; };
    return { from, rpc, calls };
  }
  async function withRaw(store, fn) {
    const raw = orgContext.supabaseRaw; const admin = orgContext.supabaseAdmin;
    const saved = { rawFrom: raw.from, rawRpc: raw.rpc, adminFrom: admin.from };
    raw.from = store.from; raw.rpc = store.rpc; admin.from = store.from;
    // An empty Storage (batch D removes a wiped workspace's files; nothing here to find).
    const storageDesc = Object.getOwnPropertyDescriptor(admin, 'storage');
    Object.defineProperty(admin, 'storage', { value: { from: () => ({ list: async () => ({ data: [], error: null }), remove: async () => ({ data: [], error: null }) }) }, configurable: true, writable: true });
    const log = console.log; const warn = console.warn; console.log = () => {}; console.warn = () => {};
    try { return await fn(); } finally {
      raw.from = saved.rawFrom; raw.rpc = saved.rawRpc; admin.from = saved.adminFrom; console.log = log; console.warn = warn;
      if (storageDesc) Object.defineProperty(admin, 'storage', storageDesc); else delete admin.storage;
    }
  }
  const { hardDeleteUser } = require('../services/adminService');
  const failure = (p) => p.then(() => null, (e) => e);
  const team = (ownerId) => [{ id: TEAM, owner_id: ownerId }];
  const bothActive = (userRole) => [
    { team_id: TEAM, user_id: USER, status: 'active', role: userRole },
    { team_id: TEAM, user_id: COLLEAGUE, status: 'active', role: 'sales_rep' },
  ];

  section('Admin hard delete — a count it cannot read stops it; an owner is never deleted out from under a team (audit C1-M2, C1-L7)');

  await testAsync('a member count that errors stops the delete: no workspace wiped, no account deleted', async () => {
    const store = adminStore({ members: bothActive('sales_rep'), teams: team(COLLEAGUE), countError: { message: 'connection reset', code: '08006' } });
    const err = await withRaw(store, () => failure(hardDeleteUser(USER)));
    assert.ok(err && /connection reset/.test(err.message));
    assert.deepStrictEqual(store.calls.wipes, []);
    assert.deepStrictEqual(store.calls.deletes, []);
  });

  await testAsync('a count that comes back missing (no error, no number) also stops it — it is not "nobody else is here"', async () => {
    const store = adminStore({ members: bothActive('sales_rep'), teams: team(COLLEAGUE), countMissing: true });
    const err = await withRaw(store, () => failure(hardDeleteUser(USER)));
    assert.ok(err && /Nothing was deleted/.test(err.message));
    assert.deepStrictEqual(store.calls.wipes, []);
  });

  await testAsync('MUTATION: with the count error unread (the old code), the workspace with a colleague in it is wiped — the test can tell', async () => {
    const mutant = loadMutant('../services/adminService', [
      ['    if (countErr) throw countErr;\n', ''],
      ["    if (typeof count !== 'number') {", '    if (false) {'],
      ['    if (count === 0) orgsToWipe.push(teamId);', '    if (!count) orgsToWipe.push(teamId);'],
    ]);
    const store = adminStore({ members: bothActive('sales_rep'), teams: team(COLLEAGUE), countError: { message: 'connection reset' } });
    await withRaw(store, () => failure(mutant.hardDeleteUser(USER)));
    assert.ok(store.calls.wipes.includes(TEAM), 'the mutant wiped a workspace someone still works in');
  });

  await testAsync('the owner of a team other people still use is refused (409) before anything is written, wiped or deleted', async () => {
    for (const [members, teams] of [[bothActive('owner'), team(USER)], [bothActive('owner'), team(null)], [bothActive('sales_director'), team(USER)]]) {
      const store = adminStore({ members, teams });
      const err = await withRaw(store, () => failure(hardDeleteUser(USER)));
      assert.strictEqual(err && err.statusCode, 409);
      assert.ok(/transfer ownership/.test(err.message));
      assert.deepStrictEqual(store.calls.wipes, []);
      assert.deepStrictEqual(store.calls.deletes, []);
      assert.deepStrictEqual(store.calls.inserts, [], 'no audit entry for a delete that did not happen');
    }
  });

  await testAsync('still allowed: the last member (and owner) of a workspace — it is wiped, then the account deleted; a non-owner leaves a team alone', async () => {
    const alone = adminStore({ members: [{ team_id: TEAM, user_id: USER, status: 'active', role: 'owner' }], teams: team(USER) });
    await withRaw(alone, () => hardDeleteUser(USER));
    // Batch D (C1-M6): the person's own id is wiped too — their old solo rows.
    assert.deepStrictEqual(alone.calls.wipes, [TEAM, USER]);
    assert.deepStrictEqual(alone.calls.deletes, ['users']);
    const member = adminStore({ members: bothActive('sales_rep'), teams: team(COLLEAGUE) });
    await withRaw(member, () => hardDeleteUser(USER));
    assert.deepStrictEqual(member.calls.wipes, [USER], 'the colleague\'s workspace is left alone; only the person\'s own id goes');
    assert.deepStrictEqual(member.calls.deletes, ['users']);
  });
}

// ── The caller's address (audit C1-M3, C1-M15) ───────────────────────────────
async function runCallerIpTests({ assert, test, testAsync, section }) {
  const http = require('http');
  const express = require('express');
  const { callerIp } = require('../services/auditService');
  const { assessProxyChain, proxyHopCheck, isInternalAddress } = require('../middleware/proxyCheck');

  section('The caller\'s address — req.ip with the trusted hops, never the client\'s own X-Forwarded-For (audit C1-M3, C1-M15)');

  // A real Express app with the hops server.js uses, asked the way Render's proxy
  // forwards: whatever the visitor wrote, then the address the proxy saw.
  async function seenBy(fn, { hops = 1, forwardedFor }) {
    const app = express();
    app.set('trust proxy', hops);
    app.get('/', (req, res) => res.json({ ip: fn(req) }));
    const server = await new Promise((r) => { const sv = app.listen(0, '127.0.0.1', () => r(sv)); });
    try {
      return await new Promise((resolve, reject) => {
        http.get({ host: '127.0.0.1', port: server.address().port, path: '/', headers: { 'x-forwarded-for': forwardedFor } }, (res) => {
          let body = ''; res.on('data', (c) => { body += c; }); res.on('end', () => resolve(JSON.parse(body).ip));
        }).on('error', reject);
      });
    } finally { server.close(); }
  }

  await testAsync('a visitor who writes their own X-Forwarded-For does not choose the address on the audit log, the session or a signature', async () => {
    assert.strictEqual(await seenBy(callerIp, { forwardedFor: '6.6.6.6, 203.0.113.9' }), '203.0.113.9');
    assert.strictEqual(await seenBy(callerIp, { forwardedFor: '203.0.113.9' }), '203.0.113.9');
  });

  await testAsync('MUTATION: the old reading (leftmost entry) gives the forged address — the test can tell', async () => {
    const old = (req) => String(req.headers['x-forwarded-for']).split(',')[0].trim();
    assert.strictEqual(await seenBy(old, { forwardedFor: '6.6.6.6, 203.0.113.9' }), '6.6.6.6');
  });

  test('callerIp falls back to the socket, and every caller of it still goes through auditService', () => {
    assert.strictEqual(callerIp({ ip: undefined, socket: { remoteAddress: '198.51.100.7' }, headers: { 'x-forwarded-for': '6.6.6.6' } }), '198.51.100.7');
    assert.strictEqual(callerIp({ headers: {} }), null);
    for (const rel of [['src', 'routes', 'sign.js'], ['src', 'middleware', 'auth.js']]) {
      const src = fs.readFileSync(path.join(ROOT, ...rel), 'utf8');
      assert.ok(/callerIp\(req\)/.test(src) && !/x-forwarded-for/i.test(src), rel.join('/'));
    }
    const audit = fs.readFileSync(path.join(ROOT, 'src', 'services', 'auditService.js'), 'utf8');
    assert.ok(!/headers\?\.\['x-forwarded-for'\]/.test(audit), 'auditService reads the header itself again');
  });

  test('TRUST_PROXY_HOPS: default 1, a positive number is used, anything else falls back; server.js trusts exactly that many', () => {
    const read = (value) => {
      const saved = process.env.TRUST_PROXY_HOPS;
      if (value === undefined) delete process.env.TRUST_PROXY_HOPS; else process.env.TRUST_PROXY_HOPS = value;
      const file = require.resolve('../config/env');
      const cached = require.cache[file];
      delete require.cache[file];
      try { return require('../config/env').trustProxyHops; } finally {
        require.cache[file] = cached;
        if (saved === undefined) delete process.env.TRUST_PROXY_HOPS; else process.env.TRUST_PROXY_HOPS = saved;
      }
    };
    assert.strictEqual(read(undefined), 1);
    assert.strictEqual(read('2'), 2);
    for (const junk of ['0', '-1', 'two', '']) assert.strictEqual(read(junk), 1, junk);
    const server = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
    assert.ok(/app\.set\('trust proxy', env\.trustProxyHops\)/.test(server));
    assert.ok(/app\.use\(proxyHopCheck\(env\.trustProxyHops\)\)/.test(server));
  });

  test('the hop check: one forwarded address seen as public is fine; more than trusted, or an internal address, is reported', () => {
    assert.ok(/Confirm from a second network/.test(assessProxyChain({ forwardedFor: '203.0.113.9', hops: 1, ip: '203.0.113.9' }).verdict));
    const extra = assessProxyChain({ forwardedFor: '203.0.113.9, 104.16.0.1', hops: 1, ip: '104.16.0.1' });
    assert.strictEqual(extra.forwarded_for_entries, 2);
    assert.ok(/extra proxy/.test(extra.verdict));
    assert.ok(/internal one/.test(assessProxyChain({ forwardedFor: '10.0.0.4', hops: 1, ip: '10.0.0.4' }).verdict));
    for (const ip of ['10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '127.0.0.1', '100.64.0.1', '169.254.1.1', '::1', 'fd00::1', 'fe80::1', '::ffff:10.0.0.1']) {
      assert.strictEqual(isInternalAddress(ip), true, ip);
    }
    for (const ip of ['203.0.113.9', '172.32.0.1', '8.8.8.8', '2001:db8::1', '100.128.0.1', null, '']) assert.strictEqual(isInternalAddress(ip), false, String(ip));
  });

  test('the hop check warns ONCE per process, with counts only — and never for a request with no forwarded address (local, health checks)', () => {
    const warnings = [];
    const saved = console.warn; console.warn = (m) => warnings.push(String(m));
    try {
      const check = proxyHopCheck(1);
      const pass = (xff, ip) => { let called = false; check({ headers: xff ? { 'x-forwarded-for': xff } : {}, ip }, {}, () => { called = true; }); assert.ok(called); };
      pass(undefined, '127.0.0.1');
      pass('203.0.113.9', '203.0.113.9');
      assert.strictEqual(warnings.length, 0);
      pass('203.0.113.9, 104.16.0.1', '104.16.0.1');
      pass('198.51.100.1, 104.16.0.1', '104.16.0.1');
      assert.strictEqual(warnings.length, 1);
      assert.ok(!/203\.0\.113\.9|104\.16/.test(warnings[0]), 'no address in the log');
    } finally { console.warn = saved; }
  });
}

// ── Role filtering: own book and no money for Documentation (C1-M4, C1-M5) ───
async function runRoleFilterTests({ assert, test, testAsync, section }) {
  const http = require('http');
  const express = require('express');
  const { redactMoney, isMoneyKey, textHasMoney } = require('../utils/moneyRedaction');
  const rbac = require('../middleware/rbac');

  const id = (n) => `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`;
  const REP_A = id(101); const REP_B = id(102); const OWNER = id(103); const DOCS = id(104);
  const SR_A = id(201); const SR_B = id(202);
  const CUST_A = id(301); const CUST_B = id(302);
  const RES_A = id(401); const RES_B = id(402);
  const PLAN_A = id(501); const PLAN_B = id(502);
  const SCH_A = id(601); const SCH_B = id(602);
  const PAY_A = id(701); const PAY_B = id(702);
  const DOC_A_LETTER = id(801); const DOC_A_RECEIPT = id(802); const DOC_B_RECEIPT = id(803); const DOC_B_LETTER = id(804);
  const HO_A = id(901); const HO_B = id(902); const SNAG_A = id(911); const SNAG_B = id(912);
  const ESC_A = id(921); const ESC_B = id(922); const REL_A = id(931); const REL_B = id(932);
  const TASK_A = id(941); const TASK_B = id(942);
  const PROJECT = id(1001); const UNIT = id(1101);
  const row = (extra) => ({ organization_id: ORG, ...extra });

  const seed = () => ({
    re_sales_reps: [row({ id: SR_A, user_id: REP_A }), row({ id: SR_B, user_id: REP_B })],
    re_customers: [row({ id: CUST_A, created_by_user_id: REP_A }), row({ id: CUST_B, created_by_user_id: REP_B })],
    re_reservations: [row({ id: RES_A, sales_rep_id: SR_A, customer_id: CUST_A }), row({ id: RES_B, sales_rep_id: SR_B, customer_id: CUST_B })],
    re_installment_plans: [row({ id: PLAN_A, reservation_id: RES_A }), row({ id: PLAN_B, reservation_id: RES_B })],
    re_installment_schedule: [row({ id: SCH_A, plan_id: PLAN_A }), row({ id: SCH_B, plan_id: PLAN_B })],
    re_payments: [row({ id: PAY_A, schedule_id: SCH_A }), row({ id: PAY_B, schedule_id: SCH_B })],
    re_documents: [
      row({ id: DOC_A_LETTER, reservation_id: RES_A, doc_type: 'allocation_letter', storage_path: null, created_at: isoDay(1) }),
      row({ id: DOC_A_RECEIPT, reservation_id: RES_A, doc_type: 'receipt', storage_path: null, created_at: isoDay(2) }),
      row({ id: DOC_B_RECEIPT, reservation_id: RES_B, doc_type: 'receipt', storage_path: null, created_at: isoDay(3) }),
      row({ id: DOC_B_LETTER, reservation_id: RES_B, doc_type: 'allocation_letter', storage_path: null, created_at: isoDay(4) }),
    ],
    re_handover_checklists: [row({ id: HO_A, reservation_id: RES_A }), row({ id: HO_B, reservation_id: RES_B })],
    re_snagging_items: [row({ id: SNAG_A, checklist_id: HO_A }), row({ id: SNAG_B, checklist_id: HO_B })],
    re_escrow_holdings: [row({ id: ESC_A, reservation_id: RES_A }), row({ id: ESC_B, reservation_id: RES_B })],
    re_escrow_releases: [row({ id: REL_A, holding_id: ESC_A }), row({ id: REL_B, holding_id: ESC_B })],
    re_tasks: [row({ id: TASK_A, assigned_to: REP_A }), row({ id: TASK_B, assigned_to: REP_B })],
    re_projects: [row({ id: PROJECT })],
    re_units: [row({ id: UNIT, project_id: PROJECT })],
    re_audit_log: [
      row({ id: id(1201), entity_type: 're_payments', entity_id: PAY_A, summary: '₦500,000 payment recorded', metadata: { amount: 500000 }, created_at: isoDay(1) }),
      row({ id: id(1202), entity_type: 're_payments', entity_id: PAY_B, summary: '₦900,000 payment recorded', metadata: { amount: 900000 }, created_at: isoDay(2) }),
      row({ id: id(1203), entity_type: 're_reservations', entity_id: RES_A, summary: 'Unit let to a tenant at ₦250,000/month',
        metadata: { unit_id: UNIT, customer_id: CUST_A, plan: { total_amount: 3000000, number_of_installments: 12 }, list_price: 3500000 },
        reversal_data: { previous: { status: 'reserved', list_price: 3500000 } }, created_at: isoDay(3) }),
      row({ id: id(1204), entity_type: 're_reservations', entity_id: RES_A, summary: 'Reservation moved from reserved to confirmed',
        metadata: { from: 'reserved', to: 'confirmed' }, created_at: isoDay(4) }),
    ],
    re_project_events: [
      row({ id: id(1301), project_id: PROJECT, event_type: 'reservation_created', created_at: isoDay(1),
        event_data: { reservation_id: RES_A, customer_id: CUST_A, customer_name: 'Ada Own', plan_total_amount: 3000000 } }),
      row({ id: id(1302), project_id: PROJECT, event_type: 'payment_received', created_at: isoDay(2),
        event_data: { reservation_id: RES_B, customer_id: CUST_B, customer_name: 'Bola Other', amount: 900000, method: 'transfer' } }),
      row({ id: id(1303), project_id: PROJECT, event_type: 'restructure', created_at: isoDay(3),
        event_data: { reservation_id: RES_A, customer_id: CUST_A, customer_name: 'Ada Own', rescheduled_amount: 1200000 } }),
      row({ id: id(1304), project_id: PROJECT, event_type: 'buyer_defaulted', created_at: isoDay(4),
        event_data: { reservation_id: RES_B, customer_id: CUST_B, customer_name: 'Bola Other', overdue_count: 3 } }),
      row({ id: id(1305), project_id: PROJECT, event_type: 'milestone_completed', created_at: isoDay(5),
        event_data: { milestone_id: id(1401), milestone_name: 'Roofing' } }),
      row({ id: id(1306), project_id: PROJECT, event_type: 'document_generated', created_at: isoDay(6),
        event_data: { reservation_id: null, customer_id: CUST_A, customer_name: 'Ada Own', doc_type: 'allocation_letter' } }),
    ],
    re_project_summaries: [row({ project_id: PROJECT, summary_text: 'Sold out in 200 days and collected ₦4,000,000 in total.',
      key_metrics: { total_buyers: 2, default_rate: 0.5, completion_days: 200, total_collected: 4000000 }, generated_by: 'fallback', generated_at: isoDay(7) })],
  });

  // PostgREST stand-in with the calls these routes make; `failOn` answers a
  // query on that table with an error, as a dropped connection would.
  function bookStore(tables, { failOn = null } = {}) {
    const reads = [];
    function from(table) {
      const q = { filters: [], order: null, limit: null };
      const run = () => {
        reads.push(table);
        if (failOn === table) return { data: null, error: { message: 'connection reset', code: '08006' } };
        let rows = (tables[table] || []).filter((r) => q.filters.every((fn) => fn(r)));
        if (q.order) {
          const [c, asc] = q.order;
          rows = rows.slice().sort((x, y) => (String(x[c]) < String(y[c]) ? -1 : String(x[c]) > String(y[c]) ? 1 : 0) * (asc ? 1 : -1));
        }
        if (q.limit != null) rows = rows.slice(0, q.limit);
        return { data: rows.map((r) => JSON.parse(JSON.stringify(r))), error: null };
      };
      const b = {
        select() { return b; },
        eq(c, v) { q.filters.push((r) => (r[c] === undefined ? null : r[c]) === v); return b; },
        neq(c, v) { q.filters.push((r) => r[c] !== v); return b; },
        in(c, vs) { q.filters.push((r) => vs.includes(r[c])); return b; },
        is(c, v) { q.filters.push((r) => (r[c] === undefined ? null : r[c]) === v); return b; },
        gte(c, v) { q.filters.push((r) => String(r[c]) >= String(v)); return b; },
        lte(c, v) { q.filters.push((r) => String(r[c]) <= String(v)); return b; },
        order(c, o) { q.order = [c, !(o && o.ascending === false)]; return b; },
        limit(n) { q.limit = n; return b; },
        maybeSingle: async () => { await null; const r = run(); return r.error ? r : { data: (r.data || [])[0] || null, error: null }; },
        single: async () => { await null; const r = run(); return r.error ? r : { data: (r.data || [])[0] || null, error: null }; },
        then(resolve, reject) { return Promise.resolve().then(run).then(resolve, reject); },
      };
      return b;
    }
    return { from, reads };
  }

  const callers = {
    repA: { userId: REP_A, orgRole: 'sales_rep' },
    repB: { userId: REP_B, orgRole: 'sales_rep' },
    owner: { userId: OWNER, orgRole: 'owner' },
    docs: { userId: DOCS, orgRole: 'documentation' },
    collections: { userId: id(105), orgRole: 'collections' },
  };
  const reqFor = (who) => ({ orgId: ORG, ...callers[who] });

  // Mount a router as server.js does (orgContext having set the caller) and ask it.
  async function ask(router, who, method, url, store) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { Object.assign(req, reqFor(who)); next(); });
    app.use('/', router);
    app.use((err, _req, res, _next) => res.status(err.statusCode || 500).json({ error: err.message }));
    const server = await new Promise((r) => { const sv = app.listen(0, '127.0.0.1', () => r(sv)); });
    try {
      return await withAdmin(store, () => new Promise((resolve, reject) => {
        const rq = http.request({ host: '127.0.0.1', port: server.address().port, path: url, method,
          headers: { 'content-type': 'application/json' } }, (res) => {
          let body = ''; res.on('data', (c) => { body += c; });
          res.on('end', () => resolve({ status: res.statusCode, body: body ? JSON.parse(body) : null }));
        });
        rq.on('error', reject);
        rq.end(method === 'GET' ? undefined : JSON.stringify({ status: 'sent' }));
      }));
    } finally { server.close(); }
  }

  section('Role filtering — a Sales Executive reaches only their own book by id; Documentation sees no naira figure (audit C1-M4, C1-M5, C3-L2)');

  await testAsync('inOwnBook: every linked record type is in rep A\'s book on A\'s side and out of it on B\'s; open types and other roles see everything', async () => {
    const store = bookStore(seed());
    const pairs = [
      ['re_reservations', RES_A, RES_B], ['re_customers', CUST_A, CUST_B], ['re_installment_plans', PLAN_A, PLAN_B],
      ['re_installment_schedule', SCH_A, SCH_B], ['re_payments', PAY_A, PAY_B], ['re_documents', DOC_A_RECEIPT, DOC_B_RECEIPT],
      ['re_handover_checklists', HO_A, HO_B], ['re_snagging_items', SNAG_A, SNAG_B], ['re_escrow_holdings', ESC_A, ESC_B],
      ['re_escrow_releases', REL_A, REL_B], ['re_tasks', TASK_A, TASK_B],
    ];
    await withAdmin(store, async () => {
      for (const [type, mine, theirs] of pairs) {
        assert.strictEqual(await rbac.inOwnBook(reqFor('repA'), type, mine), true, `${type}: own`);
        assert.strictEqual(await rbac.inOwnBook(reqFor('repA'), type, theirs), false, `${type}: a colleague's`);
        assert.strictEqual(await rbac.inOwnBook(reqFor('repB'), type, theirs), true, `${type}: B's own`);
        for (const who of ['owner', 'docs', 'collections']) assert.strictEqual(await rbac.inOwnBook(reqFor(who), type, theirs), true, `${type}: ${who}`);
      }
      assert.strictEqual(await rbac.inOwnBook(reqFor('repA'), 're_units', UNIT), true, 'inventory is open to reps');
      assert.strictEqual(await rbac.inOwnBook(reqFor('repA'), 're_projects', PROJECT), true);
      assert.strictEqual(await rbac.inOwnBook(reqFor('repA'), 're_org_settings', id(1)), false, 'a type with no link to a book is outside it');
      assert.strictEqual(await rbac.inOwnBook(reqFor('repA'), 're_payments', id(9999)), false, 'an id that does not exist');
    });
    assert.ok(!store.reads.includes('re_org_settings'), 'an unlisted type is never queried');
  });

  await testAsync('inOwnBook: a read that fails throws — it is never read as "not theirs" or "theirs"', async () => {
    for (const table of ['re_payments', 're_installment_schedule', 're_reservations']) {
      const err = await withAdmin(bookStore(seed(), { failOn: table }), () => rbac.inOwnBook(reqFor('repA'), 're_payments', PAY_A).then(() => null, (e) => e));
      assert.ok(err && /connection reset/.test(err.message), table);
    }
  });

  const auditRouter = require('../routes/audit');
  await testAsync('GET /audit/entity: rep A gets 404 for a colleague\'s payment and its trail for their own; a bad id is 400', async () => {
    const store = bookStore(seed());
    const theirs = await ask(auditRouter, 'repA', 'GET', `/entity/re_payments/${PAY_B}`, store);
    assert.strictEqual(theirs.status, 404);
    assert.ok(!JSON.stringify(theirs.body).includes('900,000'));
    const mine = await ask(auditRouter, 'repA', 'GET', `/entity/re_payments/${PAY_A}`, store);
    assert.strictEqual(mine.status, 200);
    assert.strictEqual(mine.body.length, 1);
    assert.strictEqual(mine.body[0].summary, '₦500,000 payment recorded', 'a rep has financial.view: their own figures stay');
    assert.strictEqual((await ask(auditRouter, 'owner', 'GET', `/entity/re_payments/${PAY_B}`, store)).status, 200);
    assert.strictEqual((await ask(auditRouter, 'repA', 'GET', '/entity/re_payments/not-an-id', store)).status, 400);
  });

  await testAsync('MUTATION: without the own-book check (the old route) rep A reads a colleague\'s payment trail — the test can tell', async () => {
    const mutant = loadMutant('../routes/audit', '    if (!(await inOwnBook(req, req.params.type, req.params.id))) {', '    if (false) {');
    const r = await ask(mutant, 'repA', 'GET', `/entity/re_payments/${PAY_B}`, bookStore(seed()));
    assert.strictEqual(r.status, 200);
    assert.ok(JSON.stringify(r.body).includes('900,000'));
  });

  await testAsync('GET /audit/entity for Documentation: a reservation\'s trail keeps its history but no figure — summary quoting naira, plan total, list price, undo snapshot', async () => {
    const r = await ask(auditRouter, 'docs', 'GET', `/entity/re_reservations/${RES_A}`, bookStore(seed()));
    assert.strictEqual(r.status, 200);
    const created = r.body.find((e) => e.id === id(1203));
    const moved = r.body.find((e) => e.id === id(1204));
    assert.strictEqual(created.summary, null);
    assert.strictEqual(created.metadata.plan.total_amount, null);
    assert.strictEqual(created.metadata.plan.number_of_installments, 12, 'a count is not money');
    assert.strictEqual(created.metadata.list_price, null);
    assert.strictEqual(created.metadata.unit_id, UNIT);
    assert.strictEqual(created.reversal_data.previous.list_price, null);
    assert.strictEqual(created.reversal_data.previous.status, 'reserved');
    assert.strictEqual(moved.summary, 'Reservation moved from reserved to confirmed');
    assert.deepStrictEqual(moved.metadata, { from: 'reserved', to: 'confirmed' });
    assert.ok(!/₦|3000000|3500000|250,000/.test(JSON.stringify(r.body)), 'no figure anywhere in the answer');
    const owner = await ask(auditRouter, 'owner', 'GET', `/entity/re_reservations/${RES_A}`, bookStore(seed()));
    assert.ok(/250,000/.test(JSON.stringify(owner.body)), 'the owner sees it all');
  });

  test('redactFinancialAuditRows: the escrow, promise, contractor and financing records are withheld whole; existing types unchanged', () => {
    for (const t of ['re_payment_promises', 're_contractor_payments', 're_financing_requests', 're_escrow_holdings', 're_escrow_releases', 're_escrow_documents']) {
      const [out] = auditRouter.redactFinancialAuditRows([{ entity_type: t, summary: 'Released to the developer', metadata: { note: 'x' }, reversal_data: { a: 1 } }], false);
      assert.strictEqual(out.summary, null, t);
      assert.deepStrictEqual(out.metadata, {}, t);
      assert.strictEqual(out.reversal_data, null, t);
    }
    const [plain] = auditRouter.redactFinancialAuditRows([{ entity_type: 're_customers', summary: 'Buyer added: Ada', metadata: { source: 'wizard' } }], false);
    assert.strictEqual(plain.summary, 'Buyer added: Ada');
    assert.ok(!('reversal_data' in plain), 'no column invented on a row that had none');
  });

  const documentsRouter = require('../routes/documents');
  await testAsync('GET /documents/:id/download: rep A gets 404 for a colleague\'s receipt and reaches their own; Documentation never reaches a receipt', async () => {
    const store = bookStore(seed());
    // 409 = "not generated yet": the request got past every check to the file.
    assert.strictEqual((await ask(documentsRouter, 'repA', 'GET', `/${DOC_B_RECEIPT}/download`, store)).status, 404);
    assert.strictEqual((await ask(documentsRouter, 'repA', 'GET', `/${DOC_B_LETTER}/download`, store)).status, 404);
    assert.strictEqual((await ask(documentsRouter, 'repA', 'GET', `/${DOC_A_RECEIPT}/download`, store)).status, 409);
    assert.strictEqual((await ask(documentsRouter, 'docs', 'GET', `/${DOC_A_RECEIPT}/download`, store)).status, 404);
    assert.strictEqual((await ask(documentsRouter, 'docs', 'GET', `/${DOC_B_LETTER}/download`, store)).status, 409, 'letters are Documentation\'s work');
    assert.strictEqual((await ask(documentsRouter, 'owner', 'GET', `/${DOC_B_RECEIPT}/download`, store)).status, 409);
    assert.strictEqual((await ask(documentsRouter, 'docs', 'POST', `/${DOC_A_RECEIPT}/generate`, store)).status, 404, 'nor by generating it');
    assert.strictEqual((await ask(documentsRouter, 'docs', 'PATCH', `/${DOC_A_RECEIPT}/status`, store)).status, 404);
    assert.strictEqual((await ask(documentsRouter, 'repA', 'GET', '/not-an-id/download', store)).status, 404);
  });

  await testAsync('MUTATION: without the by-id check (the old download) rep A and Documentation reach the receipt — the test can tell', async () => {
    const mutant = loadMutant('../routes/documents', [[
      "router.get('/:id/download', requirePermission('documents.download'), async (req, res, next) => {\n  try {\n    if (!(await documentForCaller(req, req.params.id))) return res.status(404).json({ error: 'Document not found' });\n",
      "router.get('/:id/download', requirePermission('documents.download'), async (req, res, next) => {\n  try {\n",
    ]]);
    assert.strictEqual((await ask(mutant, 'repA', 'GET', `/${DOC_B_RECEIPT}/download`, bookStore(seed()))).status, 409);
    assert.strictEqual((await ask(mutant, 'docs', 'GET', `/${DOC_A_RECEIPT}/download`, bookStore(seed()))).status, 409);
  });

  await testAsync('GET /documents: Documentation\'s list has no receipt; the owner\'s has all four; rep A\'s only their own; a failed read of the book is a 500, not an empty list', async () => {
    const docs = await ask(documentsRouter, 'docs', 'GET', '/', bookStore(seed()));
    assert.deepStrictEqual(docs.body.map((d) => d.doc_type).sort(), ['allocation_letter', 'allocation_letter']);
    assert.strictEqual((await ask(documentsRouter, 'owner', 'GET', '/', bookStore(seed()))).body.length, 4);
    const rep = await ask(documentsRouter, 'repA', 'GET', '/', bookStore(seed()));
    assert.deepStrictEqual(rep.body.map((d) => d.id).sort(), [DOC_A_LETTER, DOC_A_RECEIPT].sort());
    const failed = await ask(documentsRouter, 'repA', 'GET', '/', bookStore(seed(), { failOn: 're_reservations' }));
    assert.strictEqual(failed.status, 500);
  });

  const projectsRouter = require('../routes/projects');
  await testAsync('GET /projects/:id/timeline: rep A sees their own events and the project\'s own, never a colleague\'s buyer', async () => {
    const r = await ask(projectsRouter, 'repA', 'GET', `/${PROJECT}/timeline`, bookStore(seed()));
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(r.body.map((e) => e.id).sort(), [id(1301), id(1303), id(1305), id(1306)].sort());
    assert.ok(!JSON.stringify(r.body).includes('Bola Other'));
    assert.strictEqual(r.body.find((e) => e.id === id(1301)).event_data.plan_total_amount, 3000000, 'their own figures stay');
    const owner = await ask(projectsRouter, 'owner', 'GET', `/${PROJECT}/timeline`, bookStore(seed()));
    assert.strictEqual(owner.body.length, 6);
    assert.strictEqual(owner.body.find((e) => e.id === id(1302)).event_data.amount, 900000);
  });

  await testAsync('GET /projects/:id/timeline and /summary for Documentation: every event, no figure', async () => {
    const r = await ask(projectsRouter, 'docs', 'GET', `/${PROJECT}/timeline`, bookStore(seed()));
    assert.strictEqual(r.body.length, 6);
    const byId = Object.fromEntries(r.body.map((e) => [e.id, e.event_data]));
    assert.strictEqual(byId[id(1301)].plan_total_amount, null);
    assert.strictEqual(byId[id(1302)].amount, null);
    assert.strictEqual(byId[id(1302)].method, 'transfer');
    assert.strictEqual(byId[id(1303)].rescheduled_amount, null);
    assert.strictEqual(byId[id(1304)].overdue_count, 3, 'a count is not money');
    const summary = await ask(projectsRouter, 'docs', 'GET', `/${PROJECT}/summary`, bookStore(seed()));
    assert.strictEqual(summary.body.summary_text, null);
    assert.strictEqual(summary.body.key_metrics.total_collected, null);
    assert.strictEqual(summary.body.key_metrics.total_buyers, 2);
    const ownerSummary = await ask(projectsRouter, 'owner', 'GET', `/${PROJECT}/summary`, bookStore(seed()));
    assert.strictEqual(ownerSummary.body.key_metrics.total_collected, 4000000);
  });

  await testAsync('MUTATION: the old timeline (raw events) gives rep A a colleague\'s buyer and Documentation the amounts — the test can tell', async () => {
    const mutant = loadMutant('../routes/projects', "    res.json(projectTimeline.screenTimeline(events, { own, canSeeMoney: can(req, 'financial.view') }));", '    res.json(events);');
    assert.ok(JSON.stringify((await ask(mutant, 'repA', 'GET', `/${PROJECT}/timeline`, bookStore(seed()))).body).includes('Bola Other'));
    assert.ok(JSON.stringify((await ask(mutant, 'docs', 'GET', `/${PROJECT}/timeline`, bookStore(seed()))).body).includes('900000'));
  });

  test('money keys: every amount the timeline and the audit log store is caught; counts, dates, ids and rates are not', () => {
    for (const k of ['amount', 'plan_total_amount', 'rescheduled_amount', 'list_price', 'agreed_price', 'total_amount', 'amount_paid', 'total_paid',
      'monthly_rent', 'amount_held', 'released_total', 'total_collected', 'collected_this_month', 'contracted_value', 'overpayment', 'balance', 'deposit']) {
      assert.strictEqual(isMoneyKey(k), true, k);
    }
    for (const k of ['overdue_count', 'paid_at', 'paid_on', 'total_buyers', 'discount_percent', 'commission_id', 'number_of_installments',
      'duration_months', 'credit_score', 'customer_name', 'method', 'doc_type', 'status', 'from', 'to']) {
      assert.strictEqual(isMoneyKey(k), false, k);
    }
    assert.ok(textHasMoney('Paid ₦5,000') && textHasMoney('NGN 2m') && !textHasMoney('Reservation confirmed') && !textHasMoney(42));
    assert.deepStrictEqual(redactMoney([{ amount: 1, nested: { list_price: 2, note: 'paid ₦3' }, ok: 'yes' }]), [{ amount: null, nested: { list_price: null, note: null }, ok: 'yes' }]);
    // Every key a project event is written with is either money (and caught) or
    // named here as not money — a new amount key fails here first.
    const notMoney = new Set(['reservation_id', 'customer_id', 'customer_name', 'property_type', 'milestone_id', 'milestone_name', 'doc_type',
      'overdue_count', 'legal_case_id', 'method']);
    const money = new Set(['plan_total_amount', 'amount', 'rescheduled_amount']);
    const keysSeen = new Set();
    const walk = (dir) => {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, ent.name);
        if (ent.isDirectory()) { if (ent.name !== 'test') walk(p); continue; }
        if (!ent.name.endsWith('.js')) continue;
        const src = fs.readFileSync(p, 'utf8');
        const re = /logEvent\([^,]+,[^,]+,\s*'[a-z_]+',\s*\{([\s\S]*?)\}\);/g;
        let m;
        while ((m = re.exec(src))) for (const k of m[1].matchAll(/([a-z_]+):/g)) keysSeen.add(k[1]);
      }
    };
    walk(path.join(ROOT, 'src'));
    assert.ok(keysSeen.size >= 10, 'the event writers were found');
    for (const k of keysSeen) {
      assert.ok(money.has(k) || notMoney.has(k), `project event key "${k}" is new: classify it`);
      assert.strictEqual(isMoneyKey(k), money.has(k), k);
    }
  });

  test('#28: the browser prints "Hidden", not ₦0, for a role without financial.view — and nothing changes for anyone else', () => {
    const src = fs.readFileSync(path.join(ROOT, 'frontend', 'realestate.js'), 'utf8').replace(/\r\n/g, '\n');
    const grab = (name) => {
      const start = src.indexOf(`  function ${name}(`);
      const end = src.indexOf('\n  }\n', start);
      assert.ok(start >= 0 && end > start, name);
      return src.slice(start, end + 4);
    };
    const RE = { state: { user: null } };
    const body = [grab('moneyHidden'), grab('naira'), grab('nairaShort'),
      "var trimZeros = function (s) { return s.replace(/\\.0+$/, ''); };",
      'return { naira: naira, nairaShort: nairaShort };'].join('\n');
    const fmt = new Function('RE', body)(RE); // eslint-disable-line no-new-func
    assert.strictEqual(fmt.naira(null), '₦0', 'before /auth/me loads: unchanged');
    RE.state.user = { permissions: ['documents.read'] };
    assert.strictEqual(fmt.naira(null), 'Hidden');
    assert.strictEqual(fmt.naira(0), 'Hidden', 'a sum of withheld values is 0 — still hidden');
    assert.strictEqual(fmt.nairaShort(null), 'Hidden');
    RE.state.user = { permissions: ['financial.view'] };
    assert.strictEqual(fmt.naira(null), '₦0');
    assert.strictEqual(fmt.naira(-5000), '-₦5,000');
    assert.strictEqual(fmt.nairaShort(1240000), '₦1.2m');
    const screens = fs.readFileSync(path.join(ROOT, 'frontend', 'screens.js'), 'utf8');
    assert.ok(/amounts are hidden for your role/.test(screens), 'the drawer says so instead of "0% of the plan settled"');
  });
}

// ── Dependencies (audit C1-M14) ──────────────────────────────────────────────
async function runDependencyTests({ assert, test, testAsync, section }) {
  section('Dependencies — the patched versions are what `npm ci` installs (audit C1-M14)');

  const lock = JSON.parse(fs.readFileSync(path.join(ROOT, 'package-lock.json'), 'utf8'));
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const parts = (v) => String(v).split('.').map((n) => parseInt(n, 10));
  const atLeast = (v, floor) => {
    const a = parts(v); const b = parts(floor);
    for (let i = 0; i < 3; i += 1) { if (a[i] !== b[i]) return a[i] > b[i]; }
    return true;
  };

  test('the lockfile Render installs from has every advisory fixed that a same-major upgrade can fix', () => {
    // body-parser: DoS via trailing bytes after a compressed body (GHSA-27r3-jxmh-p828).
    // qs: pinned to a flagged 6.16.0 by our own override (GHSA-6pq8-jhm2-2vcw).
    // proxy-addr: trust-subnet spoofing through an IPv4-mapped IPv6 address (GHSA-jqcg-44mw-7w3h).
    const floors = {
      express: '4.22.3', 'body-parser': '1.20.9', qs: '6.17.2', 'proxy-addr': '2.0.8',
      ws: '8.23.0', 'follow-redirects': '1.16.2', semver: '7.8.6', 'brace-expansion': '5.0.12', 'ip-address': '10.7.4',
    };
    for (const [name, floor] of Object.entries(floors)) {
      const entry = lock.packages[`node_modules/${name}`];
      assert.ok(entry, `${name} is in the lockfile`);
      assert.ok(atLeast(entry.version, floor), `${name} ${entry.version} is below ${floor}`);
      for (const [key, nested] of Object.entries(lock.packages)) {
        if (key.endsWith(`/node_modules/${name}`)) assert.ok(atLeast(nested.version, floor), `${key} ${nested.version} is below ${floor}`);
      }
    }
    assert.strictEqual(pkg.overrides.qs, '6.17.2', 'the override no longer pins the flagged qs');
  });

  test('engines pins the Node that can load archiver 8 (ESM only, loaded by require at boot) — C2-L10: one exact version, the same in .nvmrc', () => {
    // C2-L10: pinned to the exact version the suite is run with, so Render runs what was tested.
    assert.ok(/^\d+\.\d+\.\d+$/.test(pkg.engines.node), `engines.node is one exact version, not a range: ${pkg.engines.node}`);
    assert.strictEqual(lock.packages[''].engines.node, pkg.engines.node, 'the lockfile root agrees');
    assert.strictEqual(fs.readFileSync(path.join(ROOT, '.nvmrc'), 'utf8').trim(), pkg.engines.node, '.nvmrc names the same version');
    const [pMajor, pMinor] = pkg.engines.node.split('.').map(Number);
    assert.ok(pMajor > 22 || (pMajor === 22 && pMinor >= 12) || (pMajor === 20 && pMinor >= 19), 'the pinned version can load archiver 8');
    const [major, minor] = process.versions.node.split('.').map(Number);
    assert.ok(major > 22 || (major === 22 && minor >= 12) || (major === 20 && minor >= 19), 'the test runner itself meets it');
    assert.ok(/require\('archiver'\)/.test(fs.readFileSync(path.join(ROOT, 'src', 'services', 'backupService.js'), 'utf8')));
  });

  // A regression check only: the advisory itself is covered by the version floor
  // above (old and new both refuse a simple trailing-bytes request, so a request
  // like that cannot tell them apart).
  await testAsync('express.json still parses a plain and a gzipped JSON body after the body-parser upgrade', async () => {
    const http = require('http');
    const express = require('express');
    const app = express();
    app.use(express.json({ limit: '1mb' }));
    app.post('/', (req, res) => res.json({ got: req.body }));
    app.use((err, _req, res, _next) => res.status(err.status || 500).json({ error: err.type || err.message }));
    const server = await new Promise((r) => { const sv = app.listen(0, '127.0.0.1', () => r(sv)); });
    const send = (body, headers) => new Promise((resolve, reject) => {
      const rq = http.request({ host: '127.0.0.1', port: server.address().port, path: '/?a[]=1&a[]=2', method: 'POST', headers }, (res) => {
        let text = ''; res.on('data', (c) => { text += c; }); res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(text) }));
      });
      rq.on('error', reject); rq.end(body);
    });
    try {
      const plain = await send(JSON.stringify({ amount: 5000 }), { 'content-type': 'application/json' });
      assert.deepStrictEqual(plain, { status: 200, body: { got: { amount: 5000 } } });
      const gz = zlib.gzipSync(JSON.stringify({ amount: 7000 }));
      const zipped = await send(gz, { 'content-type': 'application/json', 'content-encoding': 'gzip' });
      assert.deepStrictEqual(zipped, { status: 200, body: { got: { amount: 7000 } } });
    } finally { server.close(); }
  });
}
// ── Offline queue and offline data: whose they are (audit C3-H1, C3-M1) ──────
async function runOfflineTests({ assert, test, testAsync, section }) {
  const vm = require('vm');
  const A = 'aaaaaaaa-0000-4000-8000-00000000000a';
  const B = 'bbbbbbbb-0000-4000-8000-00000000000b';
  const W1 = 'cccccccc-0000-4000-8000-0000000000c1';
  const W2 = 'cccccccc-0000-4000-8000-0000000000c2';
  const tick = () => new Promise((r) => setTimeout(r, 5));

  // Just enough IndexedDB for offline-queue.js: one database, one object store.
  function fakeIndexedDB(shared) {
    const stores = shared || {};
    const clone = (v) => JSON.parse(JSON.stringify(v));
    return {
      stores,
      open() {
        const req = {};
        setTimeout(() => {
          req.result = {
            objectStoreNames: { contains: (s) => Object.prototype.hasOwnProperty.call(stores, s) },
            createObjectStore: (s) => { stores[s] = new Map(); },
            transaction: (s) => {
              const tx = {};
              const store = stores[s];
              tx.objectStore = () => ({
                put: (v) => { store.set(v.id, clone(v)); },
                delete: (id) => { store.delete(id); },
                getAll: () => { const r = {}; setTimeout(() => { r.result = [...store.values()].map(clone); if (r.onsuccess) r.onsuccess(); }); return r; },
              });
              setTimeout(() => { if (tx.oncomplete) tx.oncomplete(); });
              return tx;
            },
          };
          if (!stores.queue && req.onupgradeneeded) req.onupgradeneeded();
          if (req.onsuccess) req.onsuccess();
        });
        return req;
      },
    };
  }

  const QUEUE_SRC = fs.readFileSync(path.join(ROOT, 'frontend', 'offline-queue.js'), 'utf8');
  // The real offline-queue.js on a stand-in page: R.state.user is the session,
  // R.api.post records what would be sent.
  function loadQueue({ source = QUEUE_SRC, idb, user, post }) {
    const sent = [];
    const R = {
      state: { user },
      api: { post: async (p, payload, headers) => { sent.push({ path: p, payload, headers: { ...headers }, as: R.state.user && R.state.user.id }); return post ? post(p, payload, headers) : { ok: true }; } },
    };
    const window = { RE: R, crypto: { randomUUID: () => crypto.randomUUID() } };
    vm.runInNewContext(source, { window, indexedDB: idb, document: { getElementById: () => null }, console, setTimeout, Promise, Date, Math, Object, JSON, String, Boolean, Array, Error });
    return { R, Q: R.offlineQueue, sent };
  }
  const repIn = (id, ws) => ({ id, organization_id: ws, role: 'sales_rep' });
  const offline = async () => { throw Object.assign(new Error('Could not reach the server.'), { status: 0 }); };

  section('Offline queue and offline data — only their owner, in the workspace they were made in, ever sees or sends them (audit C3-H1, C3-M1)');

  test('entries are stamped with the user and workspace /auth/me reports; nothing matches without both', () => {
    const { Q } = loadQueue({ idb: fakeIndexedDB(), user: null });
    const owner = Q.ownerOf(repIn(A, W1));
    assert.deepStrictEqual(JSON.parse(JSON.stringify(owner)), { user_id: A, workspace_id: W1 }, 'a plain copy: the object comes from the page\'s realm');
    assert.strictEqual(Q.ownerOf({ id: A }), null, 'no workspace, no owner');
    assert.strictEqual(Q.ownerOf(null), null);
    const entry = Q.buildEntry('new_buyer', '/customers', { full_name: 'Ada' }, owner);
    assert.strictEqual(entry.user_id, A);
    assert.strictEqual(entry.workspace_id, W1);
    assert.strictEqual(Q.belongsTo(entry, { user_id: A, workspace_id: W1 }), true);
    assert.strictEqual(Q.belongsTo(entry, { user_id: B, workspace_id: W1 }), false);
    assert.strictEqual(Q.belongsTo(entry, { user_id: A, workspace_id: W2 }), false);
    assert.strictEqual(Q.belongsTo({ ...entry, user_id: null }, { user_id: A, workspace_id: W1 }), false);
    assert.strictEqual(Q.belongsTo(entry, null), false);
  });

  await testAsync('rep A queues offline; on the same device rep B, and rep A in another workspace, neither see nor send it; rep A back in W1 sends it, naming W1', async () => {
    const idb = fakeIndexedDB();
    const a = loadQueue({ idb, user: repIn(A, W1), post: offline });
    const queued = await a.Q.submitOrQueue('new_buyer', '/customers', { full_name: 'Ada Buyer' });
    assert.strictEqual(queued.queued, true);
    assert.strictEqual(queued.entry.user_id, A);
    assert.strictEqual(queued.entry.workspace_id, W1);

    const b = loadQueue({ idb, user: repIn(B, W1) });
    assert.deepStrictEqual(await b.Q.mine(), [], 'B\'s badge counts nothing');
    await b.Q.syncQueue();
    await b.Q.retryEntry(queued.entry.id);
    assert.deepStrictEqual(b.sent, [], 'nothing sent under B — not by a sync, not by a retry of A\'s id');

    const aElsewhere = loadQueue({ idb, user: repIn(A, W2) });
    await aElsewhere.Q.syncQueue();
    assert.deepStrictEqual(aElsewhere.sent, [], 'not sent while A is in another workspace');
    assert.strictEqual((await aElsewhere.Q.getAll()).length, 1, 'kept for A');

    const aBack = loadQueue({ idb, user: repIn(A, W1) });
    await aBack.Q.syncQueue();
    assert.strictEqual(aBack.sent.length, 1);
    assert.strictEqual(aBack.sent[0].headers['X-Workspace-Id'], W1);
    assert.strictEqual(aBack.sent[0].headers['X-Expect-Workspace'], W1);
    assert.strictEqual(aBack.sent[0].headers['X-Idempotency-Key'], queued.entry.idempotencyKey, 'the same key it was queued with');
    assert.strictEqual((await aBack.Q.getAll()).length, 0);
  });

  await testAsync('MUTATION: the replay without the owner check sends rep A\'s buyer under rep B — the test can tell', async () => {
    const idb = fakeIndexedDB();
    const a = loadQueue({ idb, user: repIn(A, W1), post: offline });
    await a.Q.submitOrQueue('new_buyer', '/customers', { full_name: 'Ada Buyer' });
    const text = QUEUE_SRC.replace(/\r\n/g, '\n');
    const mutated = [
      ["return e.status !== 'failed' && belongsTo(e, owner);", "return e.status !== 'failed';"],
      ['        if (!belongsTo(entry, ownerOf(R.state.user))) break;\n', ''],
    ].reduce((s, [x, y]) => { assert.strictEqual(s.split(x).length, 2, x); return s.replace(x, y); }, text);
    const b = loadQueue({ source: mutated, idb, user: repIn(B, W1) });
    await b.Q.syncQueue();
    assert.strictEqual(b.sent.length, 1);
    assert.strictEqual(b.sent[0].as, B, 'the mutant sent A\'s entry as B');
  });

  await testAsync('a sign-out or workspace switch during a pass stops it before the next item; a server "workspace_mismatch" leaves the entry pending, not failed', async () => {
    const idb = fakeIndexedDB();
    const a = loadQueue({ idb, user: repIn(A, W1), post: offline });
    await a.Q.submitOrQueue('new_buyer', '/customers', { full_name: 'One' });
    await tick();
    await a.Q.submitOrQueue('log_activity', '/customers/x/activities', { notes: 'Two' });

    let live;
    live = loadQueue({ idb, user: repIn(A, W1), post: async () => { live.R.state.user = null; return { ok: true }; } });
    await live.Q.syncQueue();
    assert.strictEqual(live.sent.length, 1, 'signed out after the first: the second is not sent');
    assert.strictEqual((await live.Q.getAll()).length, 1);

    const mismatch = loadQueue({ idb, user: repIn(A, W1), post: async () => { throw Object.assign(new Error('This was saved in a different workspace.'), { status: 409, code: 'workspace_mismatch' }); } });
    await mismatch.Q.syncQueue();
    const [left] = await mismatch.Q.getAll();
    assert.strictEqual(left.status, 'pending');
    assert.strictEqual(left.attempts, 0);
  });

  await testAsync('entries from before the stamps are removed, never replayed as whoever signs in; stamped ones stay; the count is returned for the notice', async () => {
    const idb = fakeIndexedDB();
    const a = loadQueue({ idb, user: repIn(A, W1), post: offline });
    await a.Q.submitOrQueue('new_buyer', '/customers', { full_name: 'Stamped' });
    await a.Q.add({ id: 'q-legacy-1', type: 'new_buyer', path: '/customers', payload: { full_name: 'Old' }, idempotencyKey: 'k1', status: 'pending', queued_at: isoDay(0), attempts: 0, last_error: null });
    await a.Q.add({ id: 'q-legacy-2', type: 'log_activity', path: '/customers/y/activities', payload: {}, idempotencyKey: 'k2', status: 'failed', queued_at: isoDay(0), attempts: 1, last_error: 'x' });
    const b = loadQueue({ idb, user: repIn(B, W1) });
    assert.strictEqual(await b.Q.discardUnstamped(), 2);
    const left = await b.Q.getAll();
    assert.deepStrictEqual(left.map((e) => e.payload.full_name), ['Stamped']);
    await b.Q.syncQueue();
    assert.deepStrictEqual(b.sent, []);
  });

  test('the page wires it: sign-in discards unstamped entries and syncs the rep\'s own; sign-out hides the badge; the badge retries only one\'s own', () => {
    const src = fs.readFileSync(path.join(ROOT, 'frontend', 'realestate.js'), 'utf8');
    assert.ok(/RE\.offlineQueue\.discardUnstamped\(\)/.test(src));
    assert.ok(/RE\.offlineQueue\.mine\(\)\.then\(function \(all\) \{\s*var failed/.test(src), 'the retry badge reads mine(), not getAll()');
    assert.ok(/function signOut[\s\S]*?el\('sync-status'\)[\s\S]*?showGate\(\)/.test(src));
  });

  await testAsync('orgContext: a request that names the workspace it expects is refused (409) when it resolves to another; otherwise unchanged', async () => {
    const { orgContext } = require('../middleware/orgContext');
    const run = (headers, teamId) => {
      let status = null; let body = null; let nexted = false;
      const req = { headers, user: { id: A, team_id: teamId, role: 'sales_rep' } };
      const res = { status(c) { status = c; return this; }, json(b) { body = b; return this; } };
      orgContext(req, res, () => { nexted = true; });
      return { status, body, nexted, req };
    };
    const refused = run({ 'x-expect-workspace': W1 }, W2);
    assert.strictEqual(refused.status, 409);
    assert.strictEqual(refused.body.code, 'workspace_mismatch');
    assert.strictEqual(refused.nexted, false);
    assert.strictEqual(run({ 'x-expect-workspace': W1 }, W1).nexted, true);
    assert.strictEqual(run({ 'x-expect-workspace': A }, null).nexted, true, 'a solo workspace is the user');
    assert.strictEqual(run({}, W2).nexted, true, 'no header, no change');
    const server = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
    assert.ok(/allowedHeaders: \[[^\]]*'X-Expect-Workspace'/.test(server), 'the cross-origin preflight allows it');
  });

  // ── The service worker, run for real in a sandbox ─────────────────────────
  const SW_SRC = fs.readFileSync(path.join(ROOT, 'frontend', 'service-worker.js'), 'utf8');
  const API = 'https://api.example.test/api/re';
  const b64url = (o) => Buffer.from(JSON.stringify(o)).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const tokenFor = (id) => `Bearer ${b64url({ alg: 'HS256', typ: 'JWT' })}.${b64url({ id, sub: id, tv: 0 })}.sig`;

  function fakeCaches(shared) {
    const named = shared || new Map();
    const keyOf = (k) => (typeof k === 'string' ? k : k.url);
    const api = {
      named,
      open: async (name) => {
        if (!named.has(name)) named.set(name, new Map());
        const store = named.get(name);
        return {
          put: async (k, res) => { store.set(keyOf(k), res); },
          match: async (k) => { const r = store.get(keyOf(k)); return r ? r.clone() : undefined; },
          delete: async (k) => store.delete(keyOf(k)),
          addAll: async () => {},
        };
      },
      keys: async () => [...named.keys()],
      delete: async (name) => named.delete(name),
      match: async () => undefined,
    };
    return api;
  }

  // One worker instance over the given caches; `network` answers or throws.
  function loadWorker({ source = SW_SRC, caches, network }) {
    const listeners = {};
    const self = {
      location: new URL('https://app.example.test/'),
      addEventListener: (type, fn) => { listeners[type] = fn; },
      skipWaiting: async () => {},
      clients: { claim: async () => {} },
      registration: {},
    };
    const fetchCalls = [];
    const fetchFn = async (request) => { fetchCalls.push(request.url); return network(request); };
    vm.runInNewContext(source, { self, caches, fetch: fetchFn, Request, Response, Headers, URL, atob, console, Promise, Date, JSON, Number, String, Boolean, Math, encodeURIComponent });
    const fire = async (type, extra) => {
      const waits = [];
      let responded = null;
      const event = { ...extra, waitUntil: (p) => waits.push(p), respondWith: (p) => { responded = p; } };
      listeners[type](event);
      await Promise.all(waits);
      return { responded }; // wrapped: returning the promise itself would be awaited away
    };
    return {
      fetchCalls,
      message: (data) => fire('message', { data }),
      activate: () => fire('activate', {}),
      get: async (pathname, user, extraHeaders = {}) => {
        const headers = { Authorization: tokenFor(user), ...extraHeaders };
        const { responded } = await fire('fetch', { request: new Request(`${API}${pathname}`, { headers }) });
        assert.ok(responded, `${pathname} was answered by the worker`);
        const res = await responded.then((r) => r, (e) => ({ failed: e }));
        if (res.failed) return { failed: true };
        return { status: res.status, body: await res.json() };
      },
    };
  }
  const listOf = (who) => [{ id: `${who}-buyer`, full_name: `Buyer of ${who}` }];
  const online = (who) => async () => new Response(JSON.stringify(listOf(who)), { status: 200, headers: { 'Content-Type': 'application/json' } });
  const noNetwork = async () => { throw new TypeError('Failed to fetch'); };
  const session = (user_id, workspace_id, role) => ({ type: 'archta-session', session: { user_id, workspace_id, role } });

  await testAsync('service worker: rep A\'s list is cached under A and W1 and served to A offline — never to B on the same device, nor to A in another workspace', async () => {
    const caches = fakeCaches();
    const on = loadWorker({ caches, network: online('A') });
    await on.message(session(A, W1, 'sales_rep'));
    assert.strictEqual((await on.get('/customers', A)).status, 200);
    await tick();
    const keys = [...caches.named.get('archta-data-v2').keys()];
    assert.strictEqual(keys.length, 1);
    assert.ok(keys[0].includes(`__archta_u=${A}`) && keys[0].includes(`__archta_w=${W1}`), keys[0]);

    const off = loadWorker({ caches, network: noNetwork });
    assert.deepStrictEqual((await off.get('/customers', A)).body, listOf('A'), 'A offline, after the worker restarted: their own list');
    assert.strictEqual((await off.get('/customers', B)).failed, true, 'B\'s token with A\'s session: straight to the (dead) network, not A\'s list');
    assert.strictEqual((await off.get('/customers', A, { 'X-Workspace-Id': W2 })).failed, true, 'A in another workspace: not W1\'s list');
    await off.message(session(B, W1, 'sales_rep'));
    const bOffline = await off.get('/customers', B);
    assert.strictEqual(bOffline.status, 503, 'B, a rep in their own right, has nothing cached yet');
    assert.ok(!JSON.stringify(bOffline.body).includes('Buyer of A'));
  });

  await testAsync('MUTATION: keyed by URL alone with no session check (the old worker), B is served A\'s list offline — the test can tell', async () => {
    const mutated = [
      ["    if (!cachingAllowed(session, request.headers.get('Authorization'), request.headers.get('X-Workspace-Id'))) {", '    if (!session) {'],
      ['    var key = dataCacheKey(request.url, session);', '    var key = request.url;'],
    ].reduce((s, [x, y]) => { assert.strictEqual(s.split(x).length, 2, x); return s.replace(x, y); }, SW_SRC.replace(/\r\n/g, '\n'));
    const caches = fakeCaches();
    const on = loadWorker({ source: mutated, caches, network: online('A') });
    await on.message(session(A, W1, 'sales_rep'));
    await on.get('/customers', A);
    await tick();
    const off = loadWorker({ source: mutated, caches, network: noNetwork });
    await off.message(session(B, W1, 'sales_rep'));
    assert.deepStrictEqual((await off.get('/customers', B)).body, listOf('A'));
  });

  await testAsync('service worker: an owner, a director or Documentation gets no offline copy — nothing is written, and a non-rep session deletes what is there', async () => {
    for (const role of ['owner', 'sales_director', 'documentation', 'collections', 'branch_manager']) {
      const caches = fakeCaches();
      const w = loadWorker({ caches, network: online('X') });
      await w.message(session(A, W1, 'sales_rep'));
      await w.get('/reservations', A);
      await tick();
      assert.strictEqual(caches.named.get('archta-data-v2').size, 1);
      await w.message(session(B, W1, role));
      assert.ok(!caches.named.has('archta-data-v2'), `${role}: the data cache is deleted`);
      assert.strictEqual((await w.get('/reservations', B)).status, 200);
      await tick();
      assert.ok(!caches.named.has('archta-data-v2') || caches.named.get('archta-data-v2').size === 0, `${role}: nothing cached for them`);
    }
  });

  await testAsync('service worker: sign-out deletes the data and the session; activate deletes the old unkeyed cache (v1) for everyone', async () => {
    const caches = fakeCaches();
    const old = await caches.open('archta-data-v1');
    await old.put(`${API}/customers`, new Response('[{"full_name":"Someone else"}]'));
    const w = loadWorker({ caches, network: online('A') });
    await w.activate();
    assert.ok(!caches.named.has('archta-data-v1'));
    await w.message(session(A, W1, 'sales_rep'));
    await w.get('/units', A);
    await tick();
    await w.message({ type: 'archta-signout' });
    assert.ok(!caches.named.has('archta-data-v2'));
    assert.ok(!caches.named.has('archta-session-v1'));
    const off = loadWorker({ caches, network: noNetwork });
    assert.strictEqual((await off.get('/units', A)).failed, true, 'after sign-out, no session and no copy');
  });

  test('service worker: a malformed session or token never enables caching', () => {
    const sandbox = vm.createContext({ self: { location: new URL('https://app.example.test/'), addEventListener() {} }, atob, JSON, String, Boolean, encodeURIComponent });
    vm.runInContext(SW_SRC, sandbox);
    const ok = { user_id: A, workspace_id: W1, role: 'sales_rep' };
    const allowed = (s, t, w) => { Object.assign(sandbox, { __s: s, __t: t, __w: w }); return vm.runInContext('cachingAllowed(__s, __t, __w)', sandbox); };
    assert.strictEqual(allowed(ok, tokenFor(A), null), true);
    assert.strictEqual(allowed(ok, tokenFor(A), W1), true);
    for (const [s, t, w] of [[ok, 'Bearer nonsense', null], [ok, '', null], [ok, tokenFor(B), null], [{ ...ok, role: 'owner' }, tokenFor(A), null],
      [{ ...ok, user_id: '' }, tokenFor(''), null], [null, tokenFor(A), null], [ok, tokenFor(A), W2], [{ user_id: A, workspace_id: W1 }, tokenFor(A), null]]) {
      assert.strictEqual(allowed(s, t, w), false, JSON.stringify([s, t, w]));
    }
  });

  test('the page tells the worker at sign-in and sign-out, and deletes the data caches itself for a non-rep and at sign-out', () => {
    const src = fs.readFileSync(path.join(ROOT, 'frontend', 'realestate.js'), 'utf8');
    assert.ok(/setUpOfflineMode\(me\.role\);\s*announceSession\(me\);/.test(src));
    assert.ok(/function signOut[\s\S]*?tellServiceWorker\(\{ type: 'archta-signout' \}\);\s*deleteOfflineData\(\);/.test(src));
    assert.ok(/if \(me\.role !== 'sales_rep'\) deleteOfflineData\(\);/.test(src));
  });
}
// ── Response compression (audit C3-M4) ────────────────────────────────────────
async function runCompressionTests({ assert, test, testAsync, section }) {
  const http = require('http');
  const express = require('express');
  const { responseCompression } = require('../middleware/responseCompression');

  section('Response compression — API answers are compressed; sign-in answers, small ones and zip files are not (audit C3-M4)');

  // The same middleware server.js mounts, in front of the kinds of answer the API gives.
  async function withApp(fn) {
    const app = express();
    app.use(responseCompression());
    const big = Array.from({ length: 400 }, (_, i) => ({ id: i, full_name: `Buyer ${i}`, phone: '08031234567', status: 'confirmed' }));
    app.get('/api/re/customers', (_req, res) => res.json(big));
    app.get('/api/re/tiny', (_req, res) => res.json({ ok: true }));
    app.post('/api/auth/login', (_req, res) => res.json({ token: 'x'.repeat(2000), user: { id: 1 } }));
    app.get('/api/re/settings/backup', (_req, res) => res.type('application/zip').send(Buffer.alloc(4096, 7)));
    app.post('/api/webhooks/paystack', express.raw({ type: '*/*' }), (req, res) => res.json({ bytes: req.body.length, echo: req.body.toString('utf8') }));
    const server = await new Promise((r) => { const sv = app.listen(0, '127.0.0.1', () => r(sv)); });
    const ask = (method, p, { encoding = 'gzip, deflate, br', body } = {}) => new Promise((resolve, reject) => {
      const headers = { ...(encoding ? { 'accept-encoding': encoding } : {}), ...(body ? { 'content-type': 'application/json' } : {}) };
      const rq = http.request({ host: '127.0.0.1', port: server.address().port, path: p, method, headers }, (res) => {
        const chunks = []; res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks);
          const enc = res.headers['content-encoding'] || null;
          const plain = enc === 'gzip' ? zlib.gunzipSync(raw) : enc === 'br' ? zlib.brotliDecompressSync(raw) : enc === 'deflate' ? zlib.inflateSync(raw) : raw;
          resolve({ status: res.statusCode, enc, wire: raw.length, plain, vary: res.headers.vary || '' });
        });
      });
      rq.on('error', reject); rq.end(body);
    });
    try { return await fn(ask, big); } finally { server.close(); }
  }

  await testAsync('a large JSON answer is compressed (and reads back identical); Vary names Accept-Encoding', async () => {
    await withApp(async (ask, big) => {
      const r = await ask('GET', '/api/re/customers', { encoding: 'gzip' });
      assert.strictEqual(r.enc, 'gzip');
      assert.deepStrictEqual(JSON.parse(r.plain), big);
      assert.ok(r.wire < r.plain.length / 4, `${r.wire} bytes on the wire for ${r.plain.length}`);
      assert.ok(/accept-encoding/i.test(r.vary));
      assert.strictEqual((await ask('GET', '/api/re/customers', { encoding: 'br' })).enc, 'br');
    });
  });

  await testAsync('not compressed: a client that does not ask, an answer under 1 KB, a sign-in answer (it carries the token), a zip backup', async () => {
    await withApp(async (ask) => {
      assert.strictEqual((await ask('GET', '/api/re/customers', { encoding: null })).enc, null);
      assert.strictEqual((await ask('GET', '/api/re/tiny')).enc, null);
      const login = await ask('POST', '/api/auth/login', { body: '{}' });
      assert.strictEqual(login.enc, null);
      assert.strictEqual(JSON.parse(login.plain).token.length, 2000);
      const zip = await ask('GET', '/api/re/settings/backup');
      assert.strictEqual(zip.enc, null);
      assert.strictEqual(zip.plain.length, 4096);
    });
  });

  await testAsync('the webhook still receives the exact bytes Paystack signed — compression never touches a request', async () => {
    await withApp(async (ask) => {
      const signed = '{"event":"charge.success","data":{"amount":500000,  "reference":"REINST-x"}}';
      const r = await ask('POST', '/api/webhooks/paystack', { body: signed });
      const echoed = JSON.parse(r.plain);
      assert.strictEqual(echoed.echo, signed, 'byte for byte, spacing included');
      assert.strictEqual(echoed.bytes, Buffer.byteLength(signed));
    });
  });

  test('server.js mounts it before the webhook and the routes', () => {
    const src = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
    const at = src.indexOf('app.use(responseCompression());');
    assert.ok(at > 0);
    assert.ok(at < src.indexOf("app.use('/api/webhooks'") && at < src.indexOf("app.use('/api/re'"));
  });
}

// ── A screen the role cannot open; a buyer opened by link (audit C3-L5, C3-L6) ─
async function runRoleScreenTests({ assert, test, section }) {
  section('A screen the role cannot open says so; a buyer opened by link has the list behind it (audit C3-L5, C3-L6)');

  const realestate = fs.readFileSync(path.join(ROOT, 'frontend', 'realestate.js'), 'utf8').replace(/\r\n/g, '\n');
  const screens = fs.readFileSync(path.join(ROOT, 'frontend', 'screens.js'), 'utf8').replace(/\r\n/g, '\n');

  test('a "forbidden" refusal shows "Not available for your role": no retry, nothing reported, nothing logged', () => {
    const start = realestate.indexOf('  function notForRole(view) {');
    const end = realestate.indexOf('\n  }\n', start);
    assert.ok(start > 0 && end > start);
    const body = realestate.slice(start, end + 4);
    assert.ok(!/console\.|api\.post|btn-retry/.test(body), 'no error log, no client-error report, no retry button');
    const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const RE = { state: { user: { role_label: 'Documentation <b>' } } };
    const view = { innerHTML: '' };
    new Function('RE', 'esc', `${body}\nreturn notForRole;`)(RE, esc)(view); // eslint-disable-line no-new-func
    assert.ok(/Not available for your role/.test(view.innerHTML));
    assert.ok(/Documentation &lt;b&gt; cannot open this screen/.test(view.innerHTML), 'the role name is escaped');
    assert.ok(/href="#\/dashboard"/.test(view.innerHTML));
  });

  test('renderRoute sends only the permission refusal there — a plan lock, a server error and a client bug keep their own screens', () => {
    const at = realestate.indexOf("if (err.status === 403 && err.body && err.body.code === 'forbidden') { notForRole(view); return; }");
    assert.ok(at > 0);
    assert.ok(at > realestate.indexOf("err.body.code === 'plan_feature_locked') { lockedPage(view, err.body); return; }"));
    assert.ok(at < realestate.indexOf('      renderFailure(view, err, route.name);'));
    const rbacSrc = fs.readFileSync(path.join(ROOT, 'src', 'middleware', 'rbac.js'), 'utf8');
    assert.strictEqual((rbacSrc.match(/code: 'forbidden'/g) || []).length, 2, 'requirePermission and assertPermission both answer with that code');
  });

  test('#/customers/<id> draws the list and then opens the buyer (it used to return before the list, leaving a skeleton)', () => {
    assert.ok(!/if \(params\[0\]\) \{ openCustomer\(params\[0\]\); return; \}/.test(screens), 'the early return is gone');
    assert.ok(/var openId = params\[0\] \|\| null;/.test(screens));
    assert.ok(/      renderPage\(\);\n      if \(openId\) openCustomer\(openId\);\n    \},\n  \};/.test(screens), 'opened after renderPage()');
  });

  test('SHELL_CACHE moved past v34 with this batch\'s screen changes', () => {
    const sw = fs.readFileSync(path.join(ROOT, 'frontend', 'service-worker.js'), 'utf8');
    const m = sw.match(/var SHELL_CACHE = 'archta-shell-v(\d+)';/);
    assert.ok(m && Number(m[1]) >= 35, m && m[1]);
  });
}

module.exports = { run, pagingStore, usersStore, withAdmin, loadMutant, unzip, ORG, OTHER_ORG };
