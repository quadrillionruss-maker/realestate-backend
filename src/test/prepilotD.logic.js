// prepilotD.logic.js — fixes from the pre-pilot audit, Phase 2, Batch D (erasure
// completeness, C1-M6).
//
// Called from logic.test.js with that file's own test helpers, so it counts in
// the same totals. Offline: an in-memory database and an in-memory Storage stand
// in for Supabase, and `fetch` is never reached. The SQL half (what the scrub now
// reaches, and re_buyer_storage_prefixes) is proven in schema.test.js ("129").
//
// WHAT IS PROVEN HERE
//   * documentStorage.removeObjectsUnder removes every file under a folder, at any
//     depth and past one listing page, leaves a sibling folder alone, refuses a
//     folder that names no id (the whole bucket, a shared folder, a climbing path),
//     treats a missing bucket as empty, reports a failing folder and never throws
//   * erasure: a hard delete reads the buyer's folders before the delete and
//     empties them after it; anonymisation empties them after the database step,
//     so every earlier render and a voided receipt's file go; a Storage failure is
//     reported and never fails or undoes an erasure; before migration 129 both
//     behave as they did
//   * the owner's preview has words for every count the 129 scrub reports
//   * the admin delete of a user removes the files of every workspace it wipes
//     (four buckets, construction photos by project), the person's old personal id
//     and profile photo, and the groups they owned; keeps the files and rows of an
//     old personal id that became a workspace that stays; never fails on Storage
//   * backups older than a day are removed by the morning job; only files named
//     the way the backup names them, in a folder named by an id
'use strict';
const fs = require('fs');
const path = require('path');
const { loadMutant } = require('./prepilotB.logic');

const ORG = 'dddddddd-4444-4444-8444-444444444444';
const OTHER = 'dddddddd-0000-4000-8000-000000000000';
const CUST = 'dddddddd-1111-4111-8111-111111111111';
const RES = 'dddddddd-2222-4222-8222-222222222222';
const OTHER_RES = 'dddddddd-2222-4222-8222-000000000002';
const DOC = 'dddddddd-3333-4333-8333-333333333333';
const VOIDED_DOC = 'dddddddd-5555-4555-8555-555555555555';
const OTHER_DOC = 'dddddddd-3333-4333-8333-000000000003';
const CHECK = 'dddddddd-6666-4666-8666-666666666666';
const REQ = 'dddddddd-8888-4888-8888-888888888888';
const USER = 'dddddddd-9999-4999-8999-999999999999';
const COLLEAGUE = 'dddddddd-9999-4999-8999-000000000009';
const OTHER_USER = 'dddddddd-9999-4999-8999-000000000010';
const TEAM = 'dddddddd-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const TEAM2 = 'dddddddd-aaaa-4aaa-8aaa-000000000002';
const PROJ = 'dddddddd-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const PROJ2 = 'dddddddd-bbbb-4bbb-8bbb-000000000002';
const OTHER_PROJ = 'dddddddd-bbbb-4bbb-8bbb-000000000003';
const MS = 'dddddddd-cccc-4ccc-8ccc-cccccccccccc';
const G1 = 'dddddddd-eeee-4eee-8eee-eeeeeeeeeeee';
const G2 = 'dddddddd-eeee-4eee-8eee-000000000002';

async function run(helpers) {
  await runRemoveUnderTests(helpers);
  await runErasureStorageTests(helpers);
  await runScrubLabelTests(helpers);
  await runAdminDeleteStorageTests(helpers);
  await runBackupExpiryTests(helpers);
}

// ── An in-memory Storage, shaped like Supabase's ─────────────────────────────
// list(prefix) returns the entries directly inside that folder: a file has an
// id, a sub-folder has none. remove(paths) returns the objects it removed.
function fakeStorage(buckets, { failList = () => null, failRemove = () => null, seq = null } = {}) {
  const store = {};
  for (const [bucket, files] of Object.entries(buckets)) {
    store[bucket] = new Map(files.map((f) => (typeof f === 'string' ? [f, {}] : [f.path, f])));
  }
  const calls = { list: [], remove: [] };
  const api = {
    from(bucket) {
      return {
        async list(prefix, { limit = 100, offset = 0 } = {}) {
          calls.list.push([bucket, prefix]);
          if (!store[bucket]) return { data: null, error: { message: 'Bucket not found', statusCode: '404' } };
          const err = failList(bucket, prefix);
          if (err) return { data: null, error: err };
          const dir = prefix ? `${String(prefix).replace(/\/+$/, '')}/` : '';
          const entries = new Map();
          for (const [p, meta] of store[bucket]) {
            if (!p.startsWith(dir)) continue;
            const rest = p.slice(dir.length);
            const slash = rest.indexOf('/');
            if (slash === -1) entries.set(rest, { name: rest, id: `obj:${p}`, created_at: meta.created_at || null });
            else if (!entries.has(rest.slice(0, slash))) entries.set(rest.slice(0, slash), { name: rest.slice(0, slash), id: null });
          }
          const sorted = [...entries.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
          return { data: sorted.slice(offset, offset + limit), error: null };
        },
        async remove(paths) {
          calls.remove.push([bucket, paths.slice()]);
          if (seq) seq.push(`storage.remove:${bucket}`);
          if (!store[bucket]) return { data: null, error: { message: 'Bucket not found', statusCode: '404' } };
          const err = failRemove(bucket, paths);
          if (err) return { data: null, error: err };
          const gone = paths.filter((p) => store[bucket].delete(p));
          return { data: gone.map((name) => ({ name })), error: null };
        },
      };
    },
  };
  const left = (bucket) => (store[bucket] ? [...store[bucket].keys()].sort() : []);
  return { api, calls, left };
}

// ── An in-memory database: enough of PostgREST for these services ────────────
// fail(table, op) may return an error for that one call (op: select, insert,
// update, delete, upsert). rpc handlers receive (args, tables) and may throw an error
// object, which comes back as { error }.
function fakeDb(tables = {}, { rpc = {}, fail = () => null, seq = null } = {}) {
  const calls = { rpc: [], inserts: [], deletes: [], updates: [], upserts: [], selects: [] };
  const rows = (t) => (tables[t] = tables[t] || []);
  const val = (r, c) => (r[c] === undefined ? null : r[c]);
  let next = 1;
  function from(table) {
    const filters = [];
    let patch = null; let del = false; let ins = null; let head = false; let limitN = null; let ups = null; let span = null; let wantCount = false;
    const op = () => (ups ? 'upsert' : ins ? 'insert' : del ? 'delete' : patch ? 'update' : 'select');
    const run = () => {
      const err = fail(table, op());
      if (err) return { data: null, count: null, error: err };
      if (ups) {
        const out = ups.rows.map((r) => {
          const key = ups.onConflict;
          const found = key ? rows(table).find((x) => key.split(',').every((k) => val(x, k.trim()) === val(r, k.trim()))) : null;
          if (found) { Object.assign(found, r); return found; }
          const made = { id: r.id || `row-${next++}`, ...r };
          rows(table).push(made);
          return made;
        });
        calls.upserts.push([table, out.map((r) => ({ ...r }))]);
        return { data: out.map((r) => ({ ...r })), error: null };
      }
      if (ins) {
        const made = ins.map((r) => ({ id: r.id || `row-${next++}`, ...r }));
        rows(table).push(...made);
        calls.inserts.push([table, made]);
        return { data: made, error: null };
      }
      let hit = rows(table).filter((r) => filters.every((fn) => fn(r)));
      if (head) return { data: null, count: hit.length, error: null };
      if (patch) { hit.forEach((r) => Object.assign(r, patch)); calls.updates.push([table, patch, hit.length]); }
      if (del) {
        const gone = new Set(hit);
        tables[table] = rows(table).filter((r) => !gone.has(r));
        calls.deletes.push([table, hit.length]);
        if (seq) seq.push(`delete:${table}`);
      }
      const total = hit.length;   // before paging: what { count: 'exact' } reports
      if (span) hit = hit.slice(span[0], span[1] + 1);
      if (limitN != null) hit = hit.slice(0, limitN);
      return { data: hit.map((r) => ({ ...r })), error: null, count: wantCount ? total : null };
    };
    const b = {
      select: (c, o) => { if (o && o.head) head = true; if (o && o.count) wantCount = true; calls.selects.push([table, c]); return b; },
      // PostgREST's or=() for the one shape the code uses: "col.ilike.%term%,col2.ilike.%term%".
      or: (expr) => {
        const parts = String(expr).split(',').map((p) => p.match(/^([\w.]+)\.ilike\.%(.*)%$/)).filter(Boolean);
        filters.push((r) => parts.some((m) => String(val(r, m[1]) ?? '').toLowerCase().includes(m[2].toLowerCase())));
        return b;
      },
      insert: (r) => { ins = Array.isArray(r) ? r : [r]; return b; },
      upsert: (r, o = {}) => { ups = { rows: Array.isArray(r) ? r : [r], onConflict: o.onConflict || null }; return b; },
      update: (p) => { patch = p; return b; },
      delete: () => { del = true; return b; },
      eq: (c, v) => { filters.push((r) => val(r, c) === v); return b; },
      neq: (c, v) => { filters.push((r) => val(r, c) !== v); return b; },
      is: (c, v) => { filters.push((r) => val(r, c) === v); return b; },
      // not(col, 'in', '("a","b")') excludes the listed values (Batch I); any other operator is
      // read as "not equal", as before.
      not: (c, op, v) => {
        if (op === 'in') {
          const list = String(v).replace(/^\(|\)$/g, '').split(',').map((s) => s.trim().replace(/^"|"$/g, '')).filter((s) => s !== '');
          filters.push((r) => !list.includes(String(val(r, c))));
        } else filters.push((r) => val(r, c) !== v);
        return b;
      },
      in: (c, vs) => { filters.push((r) => vs.includes(val(r, c))); return b; },
      lte: (c, v) => { filters.push((r) => val(r, c) !== null && val(r, c) <= v); return b; },
      lt: (c, v) => { filters.push((r) => val(r, c) !== null && val(r, c) < v); return b; },
      gt: (c, v) => { filters.push((r) => val(r, c) !== null && val(r, c) > v); return b; },
      gte: (c, v) => { filters.push((r) => val(r, c) !== null && val(r, c) >= v); return b; },
      order: () => b,
      limit: (n) => { limitN = n; return b; },
      range: (from, to) => { span = [from, to]; return b; },
      maybeSingle: async () => { const r = run(); return r.error ? r : { data: (r.data || [])[0] || null, error: null }; },
      single: async () => { const r = run(); return r.error ? r : { data: (r.data || [])[0] || null, error: null }; },
      then: (resolve, reject) => Promise.resolve().then(run).then(resolve, reject),
    };
    return b;
  }
  async function rpcFn(name, args) {
    calls.rpc.push(name);
    if (seq) seq.push(`rpc:${name}`);
    const handler = rpc[name];
    if (!handler) return { data: null, error: { code: 'PGRST202', message: `Could not find the function public.${name}` } };
    try { return { data: await handler(args, tables), error: null }; } catch (e) { return { data: null, error: e }; }
  }
  return { from, rpc: rpcFn, calls, tables };
}

// Installs the fakes on the shared clients for one test, quietens the console
// (console.error is captured and handed to the test) and puts everything back.
async function withEnv({ db, storage }, fn) {
  const { supabaseRaw: raw, supabaseAdmin: admin } = require('../middleware/orgContext');
  const saved = {
    rawFrom: raw.from, rawRpc: raw.rpc,
    adminFrom: Object.getOwnPropertyDescriptor(admin, 'from'),
    adminRpc: Object.getOwnPropertyDescriptor(admin, 'rpc'),
    adminStorage: Object.getOwnPropertyDescriptor(admin, 'storage'),
  };
  // rpc is stubbed on BOTH clients: supabaseAdmin inherits it from raw, but a test elsewhere
  // that once assigned supabaseAdmin.rpc leaves an own property behind that would shadow raw's.
  if (db) {
    raw.from = db.from; raw.rpc = db.rpc;
    Object.defineProperty(admin, 'from', { value: db.from, configurable: true, writable: true });
    Object.defineProperty(admin, 'rpc', { value: db.rpc, configurable: true, writable: true });
  }
  if (storage) Object.defineProperty(admin, 'storage', { value: storage.api, configurable: true, writable: true });
  const out = { log: console.log, warn: console.warn, error: console.error };
  const errors = [];
  console.log = () => {}; console.warn = () => {}; console.error = (...a) => errors.push(a.map(String).join(' '));
  try { return await fn(errors); } finally {
    raw.from = saved.rawFrom; raw.rpc = saved.rawRpc;
    if (saved.adminFrom) Object.defineProperty(admin, 'from', saved.adminFrom); else delete admin.from;
    if (saved.adminRpc) Object.defineProperty(admin, 'rpc', saved.adminRpc); else delete admin.rpc;
    if (saved.adminStorage) Object.defineProperty(admin, 'storage', saved.adminStorage); else delete admin.storage;
    Object.assign(console, out);
  }
}

const failure = (p) => Promise.resolve(p).then(() => null, (e) => e);

// ── documentStorage.removeObjectsUnder ───────────────────────────────────────
async function runRemoveUnderTests({ assert, testAsync, section }) {
  section('Pre-pilot D item 8 — removing everything under a folder in Storage (C1-M6)');
  const ds = require('../services/documentStorage');
  const B = ds.BUCKET;

  await testAsync('every file under each folder goes, at any depth and past one listing page; a sibling folder and another workspace stay', async () => {
    const many = Array.from({ length: 1005 }, (_, i) => `${ORG}/${RES}/f-${String(i).padStart(4, '0')}.pdf`);
    const storage = fakeStorage({ [B]: [
      `${ORG}/${DOC}/1.pdf`, `${ORG}/${DOC}/signed-2.pdf`, `${ORG}/${DOC}/x/y/deep.pdf`, ...many,
      `${ORG}/${DOC}0/sibling.pdf`, `${OTHER}/${DOC}/other-workspace.pdf`,
    ] });
    const r = await withEnv({ storage }, () => ds.removeObjectsUnder([`${ORG}/${DOC}/`, `${ORG}/${RES}`]));
    assert.strictEqual(r.removed, 1008);
    assert.deepStrictEqual(r.failed, []);
    assert.deepStrictEqual(storage.left(B), [`${ORG}/${DOC}0/sibling.pdf`, `${OTHER}/${DOC}/other-workspace.pdf`].sort());
  });

  await testAsync('a folder that names no id is refused and nothing is even listed: the whole bucket, a shared folder name, a path that climbs', async () => {
    const PUB = ds.PUBLIC_ASSETS_BUCKET;
    const storage = fakeStorage({ [PUB]: [`logos/${ORG}/a.png`, `logos/${OTHER}/b.png`, `avatars/${USER}/c.png`] });
    const r = await withEnv({ storage }, () => ds.removeObjectsUnder(['', '/', 'logos/', 'avatars', `../${ORG}`, `logos/${ORG}/../`, `${ORG}//x`, null], { bucket: PUB }));
    assert.strictEqual(r.removed, 0);
    assert.deepStrictEqual(storage.calls.list, [], 'nothing was listed');
    assert.strictEqual(storage.left(PUB).length, 3);
    assert.ok(r.refused.includes('logos/') && r.refused.includes(''), JSON.stringify(r.refused));
  });

  await testAsync('MUTATION: without the id rule, one bad folder name empties every workspace\'s logos — the test can tell', async () => {
    const mutant = loadMutant('../services/documentStorage', [[
      '  return segments.some((s) => UUID_SEGMENT.test(s)) ? folder : null;', '  return folder;',
    ]]);
    const PUB = ds.PUBLIC_ASSETS_BUCKET;
    const storage = fakeStorage({ [PUB]: [`logos/${ORG}/a.png`, `logos/${OTHER}/b.png`] });
    await withEnv({ storage }, () => mutant.removeObjectsUnder(['logos/'], { bucket: PUB }));
    assert.deepStrictEqual(storage.left(PUB), [], 'the mutant removed everybody\'s logo');
  });

  await testAsync('a bucket that does not exist holds nothing: no failure reported', async () => {
    const storage = fakeStorage({});
    const r = await withEnv({ storage }, () => ds.removeObjectsUnder([`${ORG}/`], { bucket: 'never-made' }));
    assert.deepStrictEqual(r, { removed: 0, failed: [], refused: [] });
  });

  await testAsync('a folder whose listing or removal fails is reported, the other folders are still cleared, and it never throws', async () => {
    const storage = fakeStorage({ [B]: [`${ORG}/${DOC}/1.pdf`, `${ORG}/${RES}/2.pdf`, `${ORG}/${CHECK}/3.jpg`] }, {
      failList: (_b, prefix) => (prefix === `${ORG}/${DOC}` ? { message: 'timeout' } : null),
      failRemove: (_b, paths) => (paths.some((p) => p.includes(CHECK)) ? { message: 'denied' } : null),
    });
    const r = await withEnv({ storage }, () => ds.removeObjectsUnder([`${ORG}/${DOC}/`, `${ORG}/${RES}/`, `${ORG}/${CHECK}/`]));
    assert.strictEqual(r.removed, 1);
    assert.deepStrictEqual(r.failed.sort(), [`${ORG}/${CHECK}/`, `${ORG}/${DOC}/`].sort());
    assert.deepStrictEqual(storage.left(B), [`${ORG}/${CHECK}/3.jpg`, `${ORG}/${DOC}/1.pdf`].sort());

    const throwing = { api: { from() { throw new Error('storage client exploded'); } } };
    const r2 = await withEnv({ storage: throwing }, () => ds.removeObjectsUnder([`${ORG}/`]));
    assert.deepStrictEqual(r2.failed, [`${ORG}/`]);
  });
}

// ── Erasure: the buyer's folders (C1-M6) ─────────────────────────────────────
function erasureFixture({ withPrefixes = true, prefixesFail = null, seq = null } = {}) {
  const tables = {
    re_approval_requests: [{ id: REQ, organization_id: ORG, request_type: 'erasure', entity_id: CUST, status: 'approved', executed_at: null, payload: {} }],
    re_customers: [{ id: CUST, organization_id: ORG, full_name: 'Ngozi Test', erasure_partial_at: null, anonymised_at: null }],
    re_reservations: [{ id: RES, organization_id: ORG, customer_id: CUST }, { id: OTHER_RES, organization_id: ORG, customer_id: 'someone-else' }],
    re_handover_checklists: [{ id: CHECK, organization_id: ORG, reservation_id: RES }],
    re_snagging_items: [{ id: 'snag-1', organization_id: ORG, checklist_id: CHECK, photo_url: `${ORG}/snags/${CHECK}/1.jpg` }],
    re_documents: [],
  };
  // re_buyer_storage_prefixes, read from what the database holds at the time.
  const prefixes = (args, t) => {
    if (prefixesFail) throw prefixesFail;
    const res = (t.re_reservations || []).filter((r) => r.customer_id === args.p_customer).map((r) => r.id);
    return [
      ...res.map((id) => `${args.p_org}/${id}/`),
      ...(t.re_documents || []).filter((d) => res.includes(d.reservation_id)).flatMap((d) => [`${args.p_org}/${d.id}/`, `${args.p_org}/receipts/${d.id}/`]),
      ...(t.re_handover_checklists || []).filter((c) => res.includes(c.reservation_id)).map((c) => `${args.p_org}/snags/${c.id}/`),
    ];
  };
  const rpc = {
    re_buyer_erasure_footprint: () => ({ financial: { payments: 0, documents: 0, escrow_holdings: 0, legal_cases: 0 }, related: { reservations: 1 } }),
    re_buyer_scrub_preview: () => ({ messages: 0 }),
    re_hard_delete_buyer: (args, t) => {
      t.re_customers = t.re_customers.filter((c) => c.id !== args.p_customer);
      const gone = t.re_reservations.filter((r) => r.customer_id === args.p_customer).map((r) => r.id);
      t.re_reservations = t.re_reservations.filter((r) => !gone.includes(r.id));
      t.re_handover_checklists = t.re_handover_checklists.filter((c) => !gone.includes(c.reservation_id));
      return { deleted: { reservations: gone.length } };
    },
  };
  if (withPrefixes) rpc.re_buyer_storage_prefixes = prefixes;
  return fakeDb(tables, { rpc, seq });
}

async function runErasureStorageTests({ assert, testAsync, section }) {
  section('Pre-pilot D item 8 — erasure removes every file in the buyer\'s folders (C1-M6)');
  const erasure = require('../services/erasureService');
  const B = require('../services/documentStorage').BUCKET;
  const req = { orgId: ORG, userId: USER, user: { id: USER, email: 'owner@example.com' }, headers: {}, ip: '127.0.0.1' };
  const buyerFiles = (seq = null) => fakeStorage({ [B]: [
    `${ORG}/${RES}/financing_letter-1.pdf`, `${ORG}/${RES}/handover_certificate-2.pdf`,
    `${ORG}/snags/${CHECK}/1.jpg`, `${ORG}/snags/${CHECK}/2-replaced.jpg`,
    `${ORG}/${OTHER_RES}/another-buyer.pdf`,
  ] }, { seq });

  await testAsync('hard delete: the folders are read before the delete and emptied after it; another buyer\'s files stay; the result and audit count them', async () => {
    const seq = [];
    const db = erasureFixture({ seq });
    const storage = buyerFiles(seq);
    const result = await withEnv({ db, storage }, () => erasure.execute(req, REQ));
    assert.strictEqual(result.mode, 'hard_delete');
    assert.strictEqual(result.storage_removed, 4);
    assert.strictEqual(result.storage_folders_failed, 0);
    assert.deepStrictEqual(storage.left(B), [`${ORG}/${OTHER_RES}/another-buyer.pdf`]);
    assert.ok(seq.indexOf('rpc:re_buyer_storage_prefixes') < seq.indexOf('rpc:re_hard_delete_buyer'), 'folders read before the delete');
    assert.ok(seq.indexOf('rpc:re_hard_delete_buyer') < seq.findIndex((s) => s.startsWith('storage.remove')), 'files removed only after it');
    const entry = db.calls.inserts.find(([t, r]) => t === 're_audit_log' && r[0].action === 'buyer.erased');
    assert.ok(entry && entry[1][0].metadata.storage_removed === 4, 'the audit entry counts the files');
    assert.ok(!JSON.stringify(entry[1][0]).includes('Ngozi'), 'and names nobody');
  });

  await testAsync('MUTATION: with the folders read after the delete there is nothing left to name them — the test can tell', async () => {
    const mutant = loadMutant('../services/erasureService', [[
      "      const prefixes = await storagePrefixesForBuyer(req.orgId, customerId);\n      outcome = await rpc('re_hard_delete_buyer', { p_org: req.orgId, p_customer: customerId });",
      "      outcome = await rpc('re_hard_delete_buyer', { p_org: req.orgId, p_customer: customerId });\n      const prefixes = await storagePrefixesForBuyer(req.orgId, customerId);",
    ]]);
    const storage = buyerFiles();
    await withEnv({ db: erasureFixture(), storage }, () => mutant.execute(req, REQ));
    assert.ok(storage.left(B).includes(`${ORG}/${RES}/financing_letter-1.pdf`), 'the mutant left the financing letter behind');
  });

  await testAsync('before migration 129 (no folders function) a hard delete works as it did: the snag photo a row points at goes, nothing else', async () => {
    const storage = buyerFiles();
    const result = await withEnv({ db: erasureFixture({ withPrefixes: false }), storage }, () => erasure.execute(req, REQ));
    assert.strictEqual(result.storage_removed, 1);
    assert.ok(!storage.left(B).includes(`${ORG}/snags/${CHECK}/1.jpg`));
    assert.strictEqual(storage.left(B).length, 4);
  });

  await testAsync('a Storage failure after the delete is reported, and never fails it or releases the claim', async () => {
    const db = erasureFixture();
    const storage = fakeStorage({ [B]: [`${ORG}/${RES}/financing_letter-1.pdf`] }, { failRemove: () => ({ message: 'storage down' }) });
    const { result, errors } = await withEnv({ db, storage }, async (errors) => ({ result: await erasure.execute(req, REQ), errors }));
    assert.strictEqual(result.mode, 'hard_delete');
    assert.strictEqual(result.storage_folders_failed, 1, 'the folder whose file could not be removed is reported');
    assert.ok(db.tables.re_approval_requests[0].executed_at, 'the claim stays: the erasure happened');
    assert.ok(errors.some((e) => /storage folder\(s\) could not be cleared/.test(e)), 'and it is logged, by id');
  });

  // Anonymisation, at the end of retention.
  function anonymiseFixture({ withPrefixes = true, prefixesFail = null, seq = null } = {}) {
    const db = erasureFixture({ withPrefixes, prefixesFail, seq });
    db.tables.re_customers = [{ id: CUST, organization_id: ORG, anonymised_at: null, erasure_anonymise_after: '2020-01-01' }];
    db.tables.re_documents = [
      { id: DOC, organization_id: ORG, reservation_id: RES, storage_path: `${ORG}/${DOC}/3.pdf` },
      { id: VOIDED_DOC, organization_id: ORG, reservation_id: RES, storage_path: null },
      { id: OTHER_DOC, organization_id: ORG, reservation_id: OTHER_RES, storage_path: `${ORG}/${OTHER_DOC}/1.pdf` },
    ];
    // re_anonymise_buyer (102) clears each path a row points at and hands it back.
    const anon = (args, t) => {
      const mine = t.re_reservations.filter((r) => r.customer_id === args.p_customer).map((r) => r.id);
      const paths = [];
      for (const d of t.re_documents) if (mine.includes(d.reservation_id) && d.storage_path) { paths.push(d.storage_path); d.storage_path = null; }
      t.re_customers.find((c) => c.id === args.p_customer).anonymised_at = '2026-12-19T06:00:00Z';
      return { storage_paths: paths, documents_cleared: paths.length };
    };
    const rpc = db.rpc;
    db.rpc = async (name, args) => (name === 're_anonymise_buyer'
      ? (db.calls.rpc.push(name), seq && seq.push(`rpc:${name}`), { data: anon(args, db.tables), error: null })
      : rpc(name, args));
    return db;
  }
  const renders = () => fakeStorage({ [B]: [
    `${ORG}/${DOC}/1.pdf`, `${ORG}/${DOC}/2.pdf`, `${ORG}/${DOC}/3.pdf`,
    `${ORG}/receipts/${VOIDED_DOC}/9.pdf`, `${ORG}/${OTHER_DOC}/1.pdf`,
  ] });

  await testAsync('anonymisation removes every render of each document and the voided receipt\'s file, after the database step; the audit counts them', async () => {
    const seq = [];
    const db = anonymiseFixture({ seq });
    const storage = renders();
    const out = await withEnv({ db, storage }, () => erasure.anonymiseDue());
    assert.strictEqual(out.anonymised, 1);
    assert.strictEqual(out.failed, 0);
    assert.strictEqual(out.files_removed, 4);
    assert.deepStrictEqual(storage.left(B), [`${ORG}/${OTHER_DOC}/1.pdf`], 'another buyer\'s receipt stays');
    assert.ok(seq.indexOf('rpc:re_anonymise_buyer') < seq.indexOf('rpc:re_buyer_storage_prefixes'), 'folders read after the database step');
    const entry = db.calls.inserts.find(([t, r]) => t === 're_audit_log' && r[0].action === 'buyer.anonymised');
    assert.ok(entry && entry[1][0].metadata.files_removed === 4 && entry[1][0].metadata.folders_failed === 0, JSON.stringify(entry && entry[1][0].metadata));
  });

  await testAsync('MUTATION: without the folder sweep, the older renders and the voided receipt stay in Storage — the test can tell', async () => {
    const mutant = loadMutant('../services/erasureService', [[
      '        folders = await removeObjectsUnder(await storagePrefixesForBuyer(buyer.organization_id, buyer.id));',
      '        folders = { removed: 0, failed: [] };',
    ]]);
    const storage = renders();
    await withEnv({ db: anonymiseFixture(), storage }, () => mutant.anonymiseDue());
    assert.ok(storage.left(B).includes(`${ORG}/receipts/${VOIDED_DOC}/9.pdf`), 'the mutant kept the voided receipt\'s file');
  });

  await testAsync('if the folders cannot be read after the anonymisation committed, that is reported, never counted as a failed anonymisation', async () => {
    const db = anonymiseFixture({ prefixesFail: { code: '08006', message: 'connection reset' } });
    const storage = renders();
    const out = await withEnv({ db, storage }, () => erasure.anonymiseDue());
    assert.strictEqual(out.anonymised, 1);
    assert.strictEqual(out.failed, 0);
    assert.strictEqual(out.files_removed, 1, 'the file the row pointed at still went');
    const entry = db.calls.inserts.find(([t, r]) => t === 're_audit_log' && r[0].action === 'buyer.anonymised');
    assert.strictEqual(entry[1][0].metadata.folders_failed, 1);
  });

  await testAsync('before migration 129 anonymisation works as it did: only the file each row points at', async () => {
    const storage = renders();
    const out = await withEnv({ db: anonymiseFixture({ withPrefixes: false }), storage }, () => erasure.anonymiseDue());
    assert.strictEqual(out.anonymised, 1);
    assert.strictEqual(out.files_removed, 1);
    assert.strictEqual(storage.left(B).length, 4);
  });
}

// ── The owner's preview names everything the scrub reports ───────────────────
async function runScrubLabelTests({ assert, test, section }) {
  section('Pre-pilot D item 8 — the erasure preview has words for every count the scrub reports (migrations/129)');
  const policy = require('../services/ndprPolicy');
  const sql = fs.readFileSync(path.join(__dirname, '../../migrations/129_erasure_completeness.sql'), 'utf8');
  const keys = [...sql.matchAll(/jsonb_build_object\('([a-z_]+)', n\)/g)].map((m) => m[1]);

  test('the 129 scrub reports the new kinds (timeline events, closure, received-date and discount reasons)', () => {
    for (const k of ['project_events', 'closure_reasons', 'received_reasons', 'discount_reasons']) assert.ok(keys.includes(k), k);
  });

  test('each of them appears in the owner\'s preview, in both modes, with a label', () => {
    for (const key of keys) {
      for (const financial of [{}, { payments: 1, last_record_at: '2026-01-01T00:00:00Z' }]) {
        const p = policy.buildPreview({ footprint: { financial, related: {} }, scrub: { [key]: 2 }, years: 6 });
        const row = p.erase_now.find((r) => r.key === key);
        assert.ok(row && row.count === 2 && row.label, `${key} (${p.mode}) is missing from the preview`);
      }
    }
  });

  test('the preview says older versions and a voided receipt\'s file go at the end of retention', () => {
    const p = policy.buildPreview({ footprint: { financial: { payments: 1, last_record_at: '2026-01-01T00:00:00Z' } }, scrub: {}, years: 6 });
    assert.ok(p.afterwards.some((l) => /every earlier version of each and the file of any voided receipt/.test(l)));
  });
}

// ── Admin delete: files, the old personal id, groups (C1-M6) ─────────────────
async function runAdminDeleteStorageTests({ assert, testAsync, section }) {
  section('Pre-pilot D item 8 — deleting a user removes their workspaces\' files, their old personal id and their groups (C1-M6)');
  const admin = require('../services/adminService');
  const ds = require('../services/documentStorage');
  const env = require('../config/env');
  const BK = env.storage.backupsBucket;
  const T = Date.parse('2026-12-01T00:00:00Z');

  const files = () => fakeStorage({
    [ds.BUCKET]: [`${TEAM}/${DOC}/1.pdf`, `${TEAM}/receipts/${DOC}/2.pdf`, `${TEAM}/escrow/${MS}/3`, `${USER}/${DOC}/old.pdf`, `${OTHER}/${DOC}/keep.pdf`],
    [ds.MEDIA_BUCKET]: [`${TEAM}/units/${RES}/photo-1`, `construction/${PROJ}/${MS}/1-1`, `construction/${PROJ2}/${MS}/1-1`, `construction/${OTHER_PROJ}/${MS}/keep`, `${USER}/units/${RES}/photo-0`],
    [BK]: [`${TEAM}/backup-2026-12-01-${T}.zip`, `${USER}/backup-2026-11-01-${T}.zip`, `${OTHER}/backup-2026-12-01-${T}.zip`],
    [ds.PUBLIC_ASSETS_BUCKET]: [`logos/${TEAM}/logo-1.png`, `logos/${USER}/logo-0.png`, `avatars/${USER}/avatar-1.png`, `logos/${OTHER}/logo.png`, `avatars/${OTHER_USER}/a.png`],
  });
  const fixture = ({ members = [], teams = [], audit = [], projects = [], groups = [], fail } = {}) => fakeDb({
    users: [{ id: USER, email: 'gone@example.com' }],
    team_members: members,
    teams,
    re_audit_log: audit,
    re_projects: [...projects, { id: OTHER_PROJ, organization_id: OTHER }],
    parent_organizations: [...groups, { id: G2, owner_id: OTHER_USER, name: 'Someone else\'s group' }],
    re_admin_actions: [],
  }, {
    fail,
    rpc: { admin_wipe_organization: (args, t) => { t.re_projects = t.re_projects.filter((p) => p.organization_id !== args.target_org_id); return {}; } },
  });
  const lastOwner = { members: [{ team_id: TEAM, user_id: USER, status: 'active', role: 'owner' }], teams: [{ id: TEAM, owner_id: USER }], projects: [{ id: PROJ, organization_id: TEAM }] };
  const conversion = { organization_id: TEAM2, action: 'team.created', 'metadata->>previous_organization_id': USER };
  const wipes = (db) => db.calls.rpc.filter((n) => n === 'admin_wipe_organization').length;

  await testAsync('the last member of a workspace: its rows, then every file it stored in four buckets (construction photos by project), their old personal id, their profile photo; nothing of anyone else', async () => {
    const db = fixture(lastOwner);
    const storage = files();
    const r = await withEnv({ db, storage }, () => admin.hardDeleteUser(USER));
    assert.strictEqual(r.workspaces_wiped, 2, 'the workspace and the person\'s own id');
    assert.strictEqual(r.storage_failed, 0);
    assert.strictEqual(r.personal_workspace_kept, false);
    assert.deepStrictEqual(storage.left(ds.BUCKET), [`${OTHER}/${DOC}/keep.pdf`]);
    assert.deepStrictEqual(storage.left(ds.MEDIA_BUCKET), [`construction/${OTHER_PROJ}/${MS}/keep`, `construction/${PROJ2}/${MS}/1-1`].sort());
    assert.deepStrictEqual(storage.left(BK), [`${OTHER}/backup-2026-12-01-${T}.zip`]);
    assert.deepStrictEqual(storage.left(ds.PUBLIC_ASSETS_BUCKET), [`avatars/${OTHER_USER}/a.png`, `logos/${OTHER}/logo.png`].sort());
    // documents 4 (the team's 3, the old id's 1), media 3, backups 2, public 3 (two logos, the photo)
    assert.strictEqual(r.storage_removed, 12);
    assert.ok(!db.tables.users.length, 'the account is gone');
  });

  await testAsync('MUTATION: with the old rule (own id wiped only for someone in no team), a team member\'s old solo rows survive — the test can tell', async () => {
    const mutant = loadMutant('../services/adminService', [[
      '  if (!activeTeamIds.length || !convertedIntoStaying) orgsToWipe.push(userId);',
      '  if (!activeTeamIds.length) orgsToWipe.push(userId);',
    ]]);
    const db = fixture(lastOwner);
    await withEnv({ db, storage: files() }, () => mutant.hardDeleteUser(USER));
    assert.strictEqual(wipes(db), 1, 'the mutant wiped the workspace but not the person\'s own id');
  });

  await testAsync('a member whose old personal id became a workspace that stays: that id\'s rows and files are kept (they may be that workspace\'s history), and the result says so', async () => {
    const db = fixture({
      members: [{ team_id: TEAM2, user_id: USER, status: 'active', role: 'sales_rep' }, { team_id: TEAM2, user_id: COLLEAGUE, status: 'active', role: 'owner' }],
      teams: [{ id: TEAM2, owner_id: COLLEAGUE }],
      audit: [conversion],
    });
    const storage = files();
    const r = await withEnv({ db, storage }, () => admin.hardDeleteUser(USER));
    assert.strictEqual(wipes(db), 0, 'nothing is wiped');
    assert.strictEqual(r.personal_workspace_kept, true);
    assert.ok(storage.left(ds.BUCKET).includes(`${USER}/${DOC}/old.pdf`), 'the staying workspace\'s older file is still there');
    assert.ok(storage.left(ds.PUBLIC_ASSETS_BUCKET).includes(`logos/${USER}/logo-0.png`));
    assert.ok(!storage.left(ds.PUBLIC_ASSETS_BUCKET).includes(`avatars/${USER}/avatar-1.png`), 'their own photo still goes');
  });

  await testAsync('someone in no team whose old id became a workspace that stays: the id\'s rows are wiped as before, its files are kept, its own projects\' photos go', async () => {
    const db = fixture({ teams: [{ id: TEAM2, owner_id: COLLEAGUE }], audit: [conversion], projects: [{ id: PROJ2, organization_id: USER }] });
    const storage = files();
    const r = await withEnv({ db, storage }, () => admin.hardDeleteUser(USER));
    assert.strictEqual(wipes(db), 1);
    assert.strictEqual(r.personal_workspace_kept, true);
    assert.ok(storage.left(ds.BUCKET).includes(`${USER}/${DOC}/old.pdf`));
    assert.ok(storage.left(BK).includes(`${USER}/backup-2026-11-01-${T}.zip`));
    assert.ok(!storage.left(ds.MEDIA_BUCKET).includes(`construction/${PROJ2}/${MS}/1-1`));
  });

  await testAsync('MUTATION: removing the files under an old id that became a staying workspace would delete that workspace\'s documents — the test can tell', async () => {
    const mutant = loadMutant('../services/adminService', [[
      '      ownFolders: orgId !== userId || !convertedIntoStaying,', '      ownFolders: true,',
    ]]);
    const storage = files();
    await withEnv({ db: fixture({ teams: [{ id: TEAM2, owner_id: COLLEAGUE }], audit: [conversion] }), storage }, () => mutant.hardDeleteUser(USER));
    assert.ok(!storage.left(ds.BUCKET).includes(`${USER}/${DOC}/old.pdf`), 'the mutant removed the staying workspace\'s file');
  });

  await testAsync('the groups they owned are deleted after the account, and recorded; someone else\'s group stays', async () => {
    const db = fixture({ ...lastOwner, groups: [{ id: G1, owner_id: USER, name: 'Their group' }] });
    const r = await withEnv({ db, storage: files() }, () => admin.hardDeleteUser(USER));
    assert.strictEqual(r.groups_deleted, 1);
    assert.deepStrictEqual(db.tables.parent_organizations.map((g) => g.id), [G2]);
    const action = db.calls.inserts.find(([t, rows]) => t === 're_admin_actions' && rows[0].action === 'admin.group_deleted');
    assert.ok(action && action[1][0].metadata.group_ids[0] === G1);
  });

  await testAsync('a group that cannot be deleted, or a Storage failure, is reported and never fails the delete', async () => {
    const db = fixture({ ...lastOwner, groups: [{ id: G1, owner_id: USER }], fail: (t, op) => (t === 'parent_organizations' && op === 'delete' ? { message: 'denied' } : null) });
    const storage = fakeStorage({ [ds.BUCKET]: [`${TEAM}/${DOC}/1.pdf`] }, { failList: () => ({ message: 'storage down' }) });
    const { r, errors } = await withEnv({ db, storage }, async (errors) => ({ r: await admin.hardDeleteUser(USER), errors }));
    assert.ok(!db.tables.users.length, 'the account is still deleted');
    assert.strictEqual(r.groups_deleted, 0);
    assert.ok(r.storage_failed > 0);
    assert.ok(errors.some((e) => /could not delete the 1 group/.test(e)) && errors.some((e) => /storage folder\(s\) could not be cleared/.test(e)));
  });

  await testAsync('when the account itself cannot be deleted (records in a shared workspace), its groups and profile photo are left alone', async () => {
    const db = fixture({ ...lastOwner, groups: [{ id: G1, owner_id: USER }], fail: (t, op) => (t === 'users' && op === 'delete' ? { code: '23503', message: 'fk' } : null) });
    const storage = files();
    const err = await withEnv({ db, storage }, () => failure(admin.hardDeleteUser(USER)));
    assert.strictEqual(err && err.statusCode, 409);
    assert.ok(db.tables.parent_organizations.some((g) => g.id === G1));
    assert.ok(storage.left(ds.PUBLIC_ASSETS_BUCKET).includes(`avatars/${USER}/avatar-1.png`));
  });

  await testAsync('a conversion record that cannot be read stops the delete before anything is wiped, written or deleted', async () => {
    const db = fixture({ ...lastOwner, fail: (t) => (t === 're_audit_log' ? { message: 'connection reset' } : null) });
    const storage = files();
    const err = await withEnv({ db, storage }, () => failure(admin.hardDeleteUser(USER)));
    assert.ok(err && /connection reset/.test(err.message));
    assert.strictEqual(wipes(db), 0);
    assert.deepStrictEqual(db.calls.deletes, []);
    assert.deepStrictEqual(storage.calls.remove, []);
  });
}

// ── Backups expire after a day (C1-M6) ───────────────────────────────────────
async function runBackupExpiryTests({ assert, test, testAsync, section }) {
  section('Pre-pilot D item 8 — workspace backups are removed after a day (C1-M6)');
  const backups = require('../services/backupService');
  const env = require('../config/env');
  const BK = env.storage.backupsBucket;
  const NOW = Date.parse('2026-12-19T06:00:00Z');
  const H = 60 * 60 * 1000;
  const name = (ms) => `backup-${new Date(ms).toISOString().slice(0, 10)}-${ms}.zip`;
  const old = NOW - 48 * H;
  const fixture = () => fakeStorage({ [BK]: [
    `${ORG}/${name(old)}`, `${ORG}/${name(NOW - 24 * H - 1)}`, `${ORG}/${name(NOW - 23 * H)}`,
    { path: `${ORG}/notes.txt`, created_at: '2020-01-01T00:00:00Z' },
    `not-a-workspace/${name(old)}`, `${OTHER}/${name(old)}`,
  ] });

  test('a backup is kept for 24 hours', () => assert.strictEqual(backups.BACKUP_MAX_AGE_HOURS, 24));

  await testAsync('older than a day: removed in every workspace; younger, other files and folders not named by an id: untouched', async () => {
    const storage = fixture();
    const r = await withEnv({ storage }, () => backups.expireBackups({ now: NOW }));
    assert.deepStrictEqual(r, { checked: 4, removed: 3, failed: 0 });
    assert.deepStrictEqual(storage.left(BK), [`${ORG}/${name(NOW - 23 * H)}`, `${ORG}/notes.txt`, `not-a-workspace/${name(old)}`].sort());
  });

  await testAsync('MUTATION: without the name rule, a file the backup did not make is removed too — the test can tell', async () => {
    const mutant = loadMutant('../services/backupService', [[
      '        const match = file.id && BACKUP_FILE.exec(file.name);', "        const match = file.id && (BACKUP_FILE.exec(file.name) || [null, '']);",
    ]]);
    const storage = fixture();
    await withEnv({ storage }, () => mutant.expireBackups({ now: NOW }));
    assert.ok(!storage.left(BK).includes(`${ORG}/notes.txt`), 'the mutant removed notes.txt');
  });

  await testAsync('no bucket yet: nothing to expire, no failure', async () => {
    const r = await withEnv({ storage: fakeStorage({}) }, () => backups.expireBackups({ now: NOW }));
    assert.deepStrictEqual(r, { checked: 0, removed: 0, failed: 0 });
  });

  await testAsync('a workspace whose removal fails is reported; the others still expire; it never throws', async () => {
    const storage = fakeStorage({ [BK]: [`${ORG}/${name(old)}`, `${OTHER}/${name(old)}`] }, {
      failRemove: (_b, paths) => (paths.some((p) => p.startsWith(ORG)) ? { message: 'denied' } : null),
    });
    const r = await withEnv({ storage }, () => backups.expireBackups({ now: NOW }));
    assert.deepStrictEqual(r, { checked: 2, removed: 1, failed: 1 });
    assert.deepStrictEqual(storage.left(BK), [`${ORG}/${name(old)}`]);
  });

  // Found on staging (19 Dec 2026): Supabase refuses a bucket limit above the project's own
  // upload limit (50MB on the free plan) with 413, so asking for 100MB meant no backup ever
  // worked on such a project. Refused, the bucket is made without a limit of its own.
  const bucketStorage = ({ exists = false, refuseOver50 = true } = {}) => {
    const calls = [];
    return {
      calls,
      api: { listBuckets: async () => ({ data: exists ? [{ name: BK }] : [], error: null }),
      createBucket: async (name, opts) => {
        calls.push({ name, limit: opts.fileSizeLimit || null, mimes: opts.allowedMimeTypes, public: opts.public });
        if (refuseOver50 && opts.fileSizeLimit === '100MB') return { data: null, error: { statusCode: '413', message: 'The object exceeded the maximum allowed size' } };
        return { data: { name }, error: null };
      } },
    };
  };
  await testAsync('a project that refuses a 100MB bucket limit still gets its backups bucket (no limit of its own, private, ZIP only)', async () => {
    const storage = bucketStorage();
    await withEnv({ storage }, () => backups.ensureBucket());
    assert.deepStrictEqual(storage.calls, [
      { name: BK, limit: '100MB', mimes: ['application/zip'], public: false },
      { name: BK, limit: null, mimes: ['application/zip'], public: false },
    ]);
  });
  await testAsync('a project that allows it keeps the 100MB limit; an existing bucket is left alone; any other refusal still throws', async () => {
    const roomy = bucketStorage({ refuseOver50: false });
    await withEnv({ storage: roomy }, () => backups.ensureBucket());
    assert.deepStrictEqual(roomy.calls.map((c) => c.limit), ['100MB']);
    const there = bucketStorage({ exists: true });
    await withEnv({ storage: there }, () => backups.ensureBucket());
    assert.strictEqual(there.calls.length, 0);
    const denied = { api: { listBuckets: async () => ({ data: [], error: null }), createBucket: async () => ({ error: { statusCode: '403', message: 'new row violates row-level security policy' } }) } };
    await assert.rejects(withEnv({ storage: denied }, () => backups.ensureBucket()), (e) => /row-level security/.test(e.message));
  });
  await testAsync('MUTATION: without the fallback, a 50MB project can never make the bucket — the test can tell', async () => {
    const mutant = loadMutant('../services/backupService', [[
      '  if (error && isBucketLimitRefused(error)) ({ error } = await supabaseAdmin.storage.createBucket(BUCKET, options));\n', '',
    ]]);
    await assert.rejects(withEnv({ storage: bucketStorage() }, () => mutant.ensureBucket()), (e) => /maximum allowed size/.test(e.message));
  });

  test('the morning job expires backups once, fenced; the evening sweep does not', () => {
    const src = fs.readFileSync(path.join(__dirname, '../jobs/daily.js'), 'utf8');
    const morning = src.slice(src.indexOf('async function runDailyJob'), src.indexOf('async function runEveningSweep'));
    const evening = src.slice(src.indexOf('async function runEveningSweep'), src.indexOf('const SCHEDULED_MESSAGES_SCHEDULE'));
    assert.strictEqual((morning.match(/await expireBackups\(\)\.catch\(/g) || []).length, 1);
    assert.ok(!/expireBackups/.test(evening));
  });
}

module.exports = { run, fakeStorage, fakeDb, withEnv };
