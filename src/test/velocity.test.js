// velocity.test.js — Sales Velocity Intelligence, batch B (migrations/117).
//
// Offline: no network, no database. What needs a real Postgres (117's tables, privileges,
// pruning and the wipe) is in schema.test.js, section "117".
//
//     npm run test:velocity
//
// Every expected number below is worked out by hand from the records that produce it.

require('./support/testEnv').apply(); // a production SUPABASE_URL stops the run; anything else is forced local (item 8)
process.env.SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || 'test-service-role-key';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-at-least-thirty-two-characters-long';
process.env.RE_DISABLE_CRON = 'true';
process.env.CREDENTIALS_ENCRYPTION_KEY = process.env.CREDENTIALS_ENCRYPTION_KEY
  || 'df5730e8398de01582d884020f9522a777190b5e3d4904a8bad5217687c47d9f';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const Module = require('module');

const cfg = require('../config/salesVelocity');
const rules = require('../services/salesVelocityRules');
const service = require('../services/salesVelocityService');
const inquiry = require('../services/inquiryService');
const perms = require('../services/permissions');
const { supabaseAdmin, supabaseRaw } = require('../middleware/orgContext');

const ROOT = path.join(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

let passed = 0;
const failures = [];
async function test(name, fn) {
  try { await fn(); passed += 1; console.log(`  ok   ${name}`); } catch (err) {
    failures.push({ name, err });
    console.log(`  FAIL ${name}\n       ${err.message}`);
  }
}
const section = (t) => console.log(`\n${t}`);
const near = (actual, expected, message) => assert.ok(Math.abs(actual - expected) < 0.0005, `${message || ''} expected ${expected}, got ${actual}`);
const quiet = async (fn) => {
  const saved = [console.log, console.warn, console.error];
  console.log = () => {}; console.warn = () => {}; console.error = () => {};
  try { return await fn(); } finally { [console.log, console.warn, console.error] = saved; }
};

// ═══ Building records ══════════════════════════════════════════════════════

const STAGES = inquiry.resolveStageConfig(null);
const ANY = { type: 'none', value: null };
const DAY = 86_400_000;
const at = (base, days) => new Date(Date.parse(base) + days * DAY).toISOString();
const pay = (when, amount = 500000) => ({ id: crypto.randomUUID(), amount, paid_at: when, created_at: when, voided_at: null, reallocated_from_payment_id: null });

// One inquiry with the stages named, a day apart. `lost` adds a loss after the last one.
function makeInquiry(id, start, { stages = [], lost = null, objection = null, ...rest } = {}) {
  const events = [{ stage_key: 'inquiry', entered_at: start, voided_at: null }];
  if (stages.includes('qualified')) events.push({ stage_key: 'qualified', entered_at: at(start, 1), voided_at: null });
  if (stages.includes('inspection')) events.push({ stage_key: 'inspection', entered_at: at(start, 3), voided_at: null, objection });
  if (lost) events.push({ stage_key: 'lost', entered_at: at(start, 5), voided_at: null, loss_reason: lost });
  return {
    id, customer_id: `c-${id}`, project_id: 'p1', source: 'referral', assigned_rep_id: null, created_by_user_id: null,
    inquired_at: start, status: lost ? 'lost' : 'open', current_stage: stages[stages.length - 1] || 'inquiry',
    budget: null, interest_unit_type_key: null, interest_bedrooms: null, voided_at: null, anonymised_at: null,
    buyer_deleted: false, events, ...rest,
  };
}
function makeReservation(id, inquiryId, createdAt, { paid = null, unit = null, ...rest } = {}) {
  return {
    id, inquiry_id: inquiryId, customer_id: `c-${inquiryId || id}`, sales_rep_id: null, status: 'reserved', property_type: 'off_plan',
    created_via: 'app', created_at: createdAt, unit: unit || { id: `unit-${id}`, project_id: 'p1', unit_type: 'Terrace', bedrooms: 3, list_price: 5000000 },
    payments: paid === null ? [] : [pay(paid)], ...rest,
  };
}
const dataOf = (over = {}) => ({
  now: new Date('2026-12-10T10:00:00Z'), stages: STAGES, minimum: ANY, inquiries: [], reservations: [], units: [],
  unitEvents: [], activities: [], projects: [{ id: 'p1', name: 'Project One' }, { id: 'p2', name: 'Project Two' }], reps: [], ...over,
});
const OCTOBER = { from: '2026-10-01', to: '2026-10-31' };

// ── The seeded workspace ───────────────────────────────────────────────────
// 37 inquiries made in October 2026, every one of them more than 30 days old:
//   G1 10  inquiry only (one of them anonymised)
//   G2  6  qualified (2 lost: price too high); one also holds a RENTAL reservation
//   G3  8  inspected (3 lost, objecting to the price)
//   G4  6  reserved after 10 days and paid
//   G5  2  reserved after 20 days, nothing paid
//   G6  2  reserved, then cancelled
//   G7  2  reserved after 5 days and paid with no "qualified" entry; one completed
//   G8  1  inspected, its reservation brought in by an import
// plus one voided inquiry and one whose buyer was deleted, which are in no count.
function seeded() {
  const inquiries = [];
  const reservations = [];
  let n = 0;
  const start = () => `2026-10-${String(1 + (n % 27)).padStart(2, '0')}T10:00:00.000Z`;
  const add = (opts) => { n += 1; const i = makeInquiry(`i${n}`, start(), opts); inquiries.push(i); return i; };
  const reserve = (i, days, opts) => {
    const created = at(i.inquired_at, days);
    const r = makeReservation(`r-${i.id}`, i.id, created, opts);
    reservations.push(r);
    return r;
  };
  const unitFor = (id, price) => ({ id, project_id: 'p1', unit_type: 'Terrace', bedrooms: 3, list_price: price });

  for (let k = 0; k < 10; k += 1) add(k === 0 ? { customer_id: null, anonymised_at: '2026-11-01T00:00:00Z' } : {});
  for (let k = 0; k < 6; k += 1) {
    const i = add({ stages: ['qualified'], lost: k < 2 ? 'price_too_high' : null });
    if (k === 5) reserve(i, 8, { property_type: 'rental', paid: at(i.inquired_at, 9) });
  }
  for (let k = 0; k < 8; k += 1) add({ stages: ['qualified', 'inspection'], lost: k < 3 ? 'not_ready' : null, objection: k < 3 ? 'price' : null });
  const g4Units = ['u1', 'u2', 'u5', 'u6', 'u7', 'u8'];
  for (let k = 0; k < 6; k += 1) {
    const i = add({ stages: ['qualified', 'inspection'], interest_unit_type_key: 'terrace' });
    reserve(i, 10, { paid: at(i.inquired_at, 11), unit: unitFor(g4Units[k], 5000000), status: 'confirmed' });
  }
  for (let k = 0; k < 2; k += 1) {
    const i = add({ stages: ['qualified', 'inspection'], interest_unit_type_key: 'terrace' });
    reserve(i, 20, {});
  }
  for (let k = 0; k < 2; k += 1) {
    const i = add({ stages: ['qualified', 'inspection'] });
    reserve(i, 6, { status: 'cancelled', paid: at(i.inquired_at, 7) });
  }
  ['u4', 'u9'].forEach((unit, k) => {
    const i = add({ interest_unit_type_key: 'terrace' });
    reserve(i, 5, { paid: at(i.inquired_at, 6), unit: unitFor(unit, 5000000), status: k === 0 ? 'completed' : 'reserved' });
  });
  const g8 = add({ stages: ['qualified', 'inspection'] });
  reserve(g8, 4, { created_via: 'import', paid: at(g8.inquired_at, 5) });

  // A G4 inquiry that was first entered wrongly in September and voided: its cohort date and
  // its time to reservation come from the entry that stands, never from that one.
  const wrong = inquiries[24];
  wrong.events.unshift({ stage_key: 'inquiry', entered_at: '2026-09-01T10:00:00.000Z', voided_at: '2026-09-02T00:00:00Z' });

  inquiries.push(makeInquiry('voided', '2026-10-05T10:00:00Z', { stages: ['qualified'], voided_at: '2026-10-06T00:00:00Z' }));
  inquiries.push(makeInquiry('deleted', '2026-10-05T10:00:00Z', { stages: ['qualified'], buyer_deleted: true }));
  // Reservations with no inquiry: three made in the app, one older one.
  for (let k = 0; k < 3; k += 1) reservations.push(makeReservation(`lone${k}`, null, '2026-10-12T10:00:00Z', {}));
  reservations.push(makeReservation('old', null, '2026-10-12T10:00:00Z', { created_via: 'unknown' }));

  // Sixteen units priced 1m … 16m, with a history that begins on 1 September.
  const event = (unit, when, from, to, source = 'trigger', kind = 'status') => ({ unit_id: unit, change_kind: kind, from_status: from, to_status: to, changed_at: when, seq: (n += 1), source });
  const unitEvents = [];
  const BACKFILL = '2026-09-01T00:00:00.000Z';
  for (const u of ['u1', 'u2', 'u3', 'u5', 'u6', 'u7', 'u8', 'u9', 'u10', 'u13']) unitEvents.push(event(u, BACKFILL, null, 'available', 'backfill'));
  unitEvents.push(event('u4', BACKFILL, null, 'available', 'backfill'), event('u4', '2026-09-15T10:00:00Z', 'available', 'reserved'), event('u4', '2026-10-15T10:00:00Z', 'reserved', 'sold'));
  unitEvents.push(event('u1', '2026-10-05T10:00:00Z', 'available', 'reserved'), event('u1', '2026-10-20T10:00:00Z', 'reserved', 'sold'));
  for (const u of ['u2', 'u5', 'u6', 'u7', 'u8', 'u9']) unitEvents.push(event(u, '2026-10-06T10:00:00Z', 'available', 'reserved'));
  unitEvents.push(event('u3', '2026-10-08T10:00:00Z', 'available', 'sold'), event('u3', '2026-10-09T10:00:00Z', 'sold', 'available'));
  unitEvents.push(event('u11', '2026-10-10T10:00:00Z', null, 'available'), event('u11', '2026-10-25T10:00:00Z', 'available', 'sold'));
  unitEvents.push(event('u12', '2026-10-10T10:00:00Z', null, 'available'));
  for (const u of ['u14', 'u15', 'u16']) unitEvents.push(event(u, '2026-10-01T10:00:00Z', null, 'available'));
  const statusNow = { u1: 'sold', u4: 'sold', u11: 'sold', u2: 'reserved', u5: 'reserved', u6: 'reserved', u7: 'reserved', u8: 'reserved', u9: 'reserved' };
  const units = Array.from({ length: 16 }, (_, k) => {
    const id = `u${k + 1}`;
    return { id, project_id: 'p1', unit_number: `A-${k + 1}`, unit_type: 'Terrace', bedrooms: 3, size_sqm: null, list_price: (k + 1) * 1000000, status: statusNow[id] || 'available' };
  });
  return dataOf({ inquiries, reservations, units, unitEvents });
}

// The specification's own example: 500 inquiries, 300 qualified, 180 inspections,
// 45 reservations, 30 initial payments.
function specExample() {
  const inquiries = [];
  const reservations = [];
  for (let k = 0; k < 500; k += 1) {
    const stages = k < 180 ? ['qualified', 'inspection'] : (k < 300 ? ['qualified'] : []);
    const i = makeInquiry(`s${k}`, at('2026-10-01T10:00:00Z', k % 25), { stages });
    inquiries.push(i);
    if (k < 45) reservations.push(makeReservation(`sr${k}`, i.id, at(i.inquired_at, 9), { paid: k < 30 ? at(i.inquired_at, 10) : null }));
  }
  return dataOf({ inquiries, reservations });
}

// Three reps with a set number of mature inquiries and reservations each.
function agentData(spec) {
  const inquiries = [];
  const reservations = [];
  const reps = [];
  for (const [rep, total, reserved] of spec) {
    reps.push({ id: rep, name: `Rep ${rep}` });
    for (let k = 0; k < total; k += 1) {
      const i = makeInquiry(`${rep}-${k}`, '2026-10-05T10:00:00Z', { stages: ['qualified', 'inspection'], assigned_rep_id: rep });
      inquiries.push(i);
      if (k < reserved) reservations.push(makeReservation(`res-${rep}-${k}`, i.id, '2026-10-12T10:00:00Z', {}));
    }
  }
  return dataOf({ inquiries, reservations, reps });
}

// ── The expectations the mutation tests re-run against a broken copy ────────
const expectations = {
  denominator(r) {
    const { model } = r.buildModel(seeded(), OCTOBER);
    assert.strictEqual(model.overview.inquiry_to_reservation.numerator, 10);
    assert.strictEqual(model.overview.inquiry_to_reservation.denominator, 27);
  },
  reachedOrBeyond(r) {
    const { model } = r.buildModel(seeded(), OCTOBER);
    assert.deepStrictEqual(model.funnel.stages.map((s) => s.count), [37, 27, 21, 10, 8, 1]);
  },
  importsExcluded(r) {
    const { model } = r.buildModel(seeded(), OCTOBER);
    assert.strictEqual(model.overview.reservations.value, 10);
    assert.strictEqual(model.overview.reservation_to_payment.eligible, 12);
  },
  firstLiveEvent(r) {
    const { model } = r.buildModel(seeded(), OCTOBER);
    assert.strictEqual(model.overview.inquiries.value, 37);
    assert.strictEqual(model.time_to_reservation.average_days, 11);
  },
  minimumEvidence(r) {
    const { model } = r.buildModel(seeded(), OCTOBER);
    assert.strictEqual(model.overview.reservation_to_payment.rate, null, '12 reservations are not enough for a rate');
  },
};

// Loads the rules with ONE line of one file changed, and hands them to `fn`.
function withMutant(file, find, replace, fn) {
  const target = require.resolve(file);
  const rulesPath = require.resolve('../services/salesVelocityRules');
  const source = require('./support/sourceText').readSourceLf(target);
  assert.strictEqual(source.split(find).length, 2, `the mutation target is not in ${path.basename(target)} exactly once: ${find}`);
  const saved = [require.cache[target], require.cache[rulesPath]];
  try {
    const mutant = new Module(target, module);
    mutant.filename = target;
    mutant.paths = Module._nodeModulePaths(path.dirname(target));
    delete require.cache[rulesPath];
    mutant._compile(source.replace(find, () => replace), target);
    mutant.loaded = true;
    require.cache[target] = mutant;
    const fresh = target === rulesPath ? mutant.exports : require(rulesPath);
    return fn(fresh);
  } finally {
    [target, rulesPath].forEach((p, i) => { if (saved[i]) require.cache[p] = saved[i]; else delete require.cache[p]; });
  }
}

// ═══ A small in-memory stand-in for the database ═══════════════════════════
// The columns migration 117 really creates. The stand-in database refuses any other on these
// tables, as the real one does: an insert naming a column that does not exist once passed
// every test here and failed on staging.
const MIGRATION_117 = fs.readFileSync(path.join(__dirname, '..', '..', 'migrations', '117_sales_velocity.sql'), 'utf8').replace(/\r/g, '');
const COLUMNS_117 = Object.fromEntries([...MIGRATION_117.matchAll(/create table if not exists (re_velocity_[a-z]+) \(\n([\s\S]*?)\n\);/g)].map(([, table, body]) => [
  table,
  new Set(body.split('\n').map((l) => /^  ([a-z_]+) /.exec(l)?.[1]).filter((c) => c && !['check', 'unique', 'constraint', 'primary', 'foreign'].includes(c))),
]));
const unknownColumn = (table, names) => {
  const known = COLUMNS_117[table];
  const bad = known && names.find((n) => !known.has(n));
  return bad ? { code: '42703', message: `column ${table}.${bad} does not exist` } : null;
};

// Enough of the query builder for the service: every filter is applied, so a query that
// forgot its organization filter returns the other workspace's rows and a test fails.
function fakeDb(seed = {}) {
  const tables = new Proxy(seed, { get: (t, k) => { if (!t[k]) t[k] = []; return t[k]; } });
  const fail = new Map();    // organization_id → an error every read of it answers with
  const unique = {
    re_velocity_snapshots: ['organization_id', 'kind', 'period_start', 'period_end', 'model_version'],
    re_velocity_recommendations: ['organization_id', 'rec_key', 'raised_on'],
  };
  let clock = 0;
  const from = (name) => {
    const filters = [];
    const orders = [];
    let mode = 'select';
    let payload = null;
    let options = {};
    let window = null;
    let one = null;
    let refused = null;
    const q = {
      select(cols, opts) {
        if (opts) options = opts;
        if (typeof cols === 'string' && !/[(*]/.test(cols)) refused = refused || unknownColumn(name, cols.split(',').map((c) => c.trim()).filter(Boolean));
        return q;
      },
      insert(rows) { mode = 'insert'; payload = [].concat(rows); return q; },
      upsert(row, opts) { mode = 'upsert'; payload = row; options = opts || {}; return q; },
      eq(col, value) { refused = refused || unknownColumn(name, [col]); filters.push((r) => r[col] === value); if (col === 'organization_id') q.org = value; return q; },
      in(col, values) { if (!col.includes('.')) filters.push((r) => values.includes(r[col])); return q; },
      is(col, value) { if (!col.includes('.')) filters.push((r) => (r[col] ?? null) === value); return q; },
      not() { return q; },
      gte(col, value) { filters.push((r) => r[col] >= value); return q; },
      lt(col, value) { filters.push((r) => r[col] < value); return q; },
      or(expression) {
        const parts = expression.match(/[a-z_]+\.(eq\.[^,()]+|in\.\([^)]*\))/g) || [];
        const tests = parts.map((p) => {
          const [col, op] = p.split('.');
          const rest = p.slice(col.length + op.length + 2);
          if (op === 'eq') return (r) => String(r[col]) === rest;
          const list = rest.slice(1, -1).split(',');
          return (r) => list.includes(String(r[col]));
        });
        filters.push((r) => tests.some((t) => t(r)));
        return q;
      },
      order(col, opts) { orders.push([col, opts?.ascending !== false]); return q; },
      range(a, b) { window = [a, b]; return q; },
      limit(n) { window = [0, n - 1]; return q; },
      single() { one = 'single'; return q; },
      maybeSingle() { one = 'maybe'; return q; },
      then(resolve) {
        const run = () => {
          if (q.org && fail.has(q.org)) return { data: null, error: fail.get(q.org) };
          const wrong = refused || (mode === 'insert' ? payload.map((r) => unknownColumn(name, Object.keys(r))).find(Boolean) : null);
          if (wrong) return { data: null, error: wrong };
          if (mode === 'insert') {
            const added = [];
            for (const row of payload) {
              const keys = unique[name];
              if (keys && tables[name].some((r) => keys.every((k) => r[k] === row[k]))) return { data: null, error: { code: '23505', message: 'duplicate' } };
              clock += 1;
              const stored = { id: crypto.randomUUID(), created_at: new Date(Date.parse('2026-12-10T10:00:00Z') + clock).toISOString(), decided_at: new Date().toISOString(), ...row };
              tables[name].push(stored);
              added.push(stored);
            }
            return { data: one ? added[0] : added, error: null };
          }
          if (mode === 'upsert') {
            const key = options.onConflict || 'id';
            const found = tables[name].find((r) => r[key] === payload[key]);
            if (found) Object.assign(found, payload); else tables[name].push({ ...payload });
            return { data: null, error: null };
          }
          let rows = tables[name].filter((r) => filters.every((f) => f(r)));
          for (const [col, asc] of [...orders].reverse()) rows = [...rows].sort((a, b) => (asc ? 1 : -1) * String(a[col] ?? '').localeCompare(String(b[col] ?? '')));
          if (options.head) return { data: null, count: rows.length, error: null };
          if (window) rows = rows.slice(window[0], window[1] + 1);
          if (one) return { data: rows[0] || null, error: null };
          return { data: rows, error: null };
        };
        return Promise.resolve(run()).then(resolve);
      },
    };
    return q;
  };
  return { tables, fail, from };
}

async function withDb(db, rpc, fn) {
  const saved = [supabaseAdmin.from, supabaseRaw.from, supabaseAdmin.rpc];
  supabaseAdmin.from = db.from;
  supabaseRaw.from = db.from;
  supabaseAdmin.rpc = rpc || (async () => ({ data: null, error: { code: 'PGRST202' } }));
  try { return await fn(); } finally { [supabaseAdmin.from, supabaseRaw.from, supabaseAdmin.rpc] = saved; }
}

// Puts a dataset into the fake database the way the real tables hold it.
function load(db, org, data) {
  const t = db.tables;
  for (const i of data.inquiries) {
    const { events, buyer_deleted: deleted, ...row } = i;
    const id = `${org}:${i.id}`;
    t.re_inquiries.push({ ...row, id, customer_id: row.customer_id && `${org}:${row.customer_id}`, organization_id: org, re_customers: row.customer_id ? { deleted_at: deleted ? '2026-11-01' : null } : null });
    if (row.customer_id) t.re_customers.push({ id: `${org}:${row.customer_id}`, organization_id: org, full_name: `Buyer ${org} ${i.id}` });
    for (const [k, e] of events.entries()) t.re_inquiry_stage_events.push({ loss_reason: null, objection: null, ...e, id: `${id}:${k}`, inquiry_id: id, organization_id: org });
  }
  for (const r of data.reservations) {
    const { payments, unit, ...row } = r;
    const id = `${org}:${r.id}`;
    t.re_reservations.push({ ...row, id, organization_id: org, inquiry_id: row.inquiry_id && `${org}:${row.inquiry_id}`, customer_id: `${org}:${row.customer_id}`, re_units: unit });
    for (const p of payments) t.re_payments.push({ ...p, organization_id: org, re_installment_schedule: { re_installment_plans: { reservation_id: id } } });
  }
  for (const u of data.units) t.re_units.push({ ...u, organization_id: org });
  for (const [k, e] of data.unitEvents.entries()) t.re_unit_status_events.push({ ...e, id: `${org}:e${k}`, organization_id: org });
  for (const p of data.projects) t.re_projects.push({ ...p, organization_id: org });
  for (const rep of data.reps) t.re_sales_reps.push({ id: rep.id, organization_id: org, user_id: `user-${rep.id}`, users: { full_name: rep.name } });
}

const NOW = new Date('2026-12-10T10:00:00Z');
const reqFor = (org, role, extra = {}) => ({ orgId: org, orgRole: role, userId: `user-${role}`, user: { id: `user-${role}`, email: `${role}@example.com` }, headers: {}, ...extra });
const QUERY = { from: OCTOBER.from, to: OCTOBER.to };

(async () => {
  section('Periods are Africa/Lagos calendar days, whatever the day of the week');

  await test('the default period is 90 days ending on today in LAGOS, on each day of a week', () => {
    // 23:30 UTC is already the next day in Lagos. 13 Dec 2026 is a Sunday.
    for (let k = 0; k < 7; k += 1) {
      const now = new Date(Date.parse('2026-12-13T23:30:00Z') + k * DAY);
      const period = rules.resolvePeriod({}, now);
      const lagosToday = new Date(Date.parse('2026-12-14T00:00:00Z') + k * DAY).toISOString().slice(0, 10);
      assert.strictEqual(period.to, lagosToday, now.toISOString());
      assert.strictEqual(Math.round((Date.parse(period.to) - Date.parse(period.from)) / DAY) + 1, 90);
    }
  });
  await test('a period is refused when it is not a date, backwards, in the future or over three years', () => {
    for (const bad of [{ from: '2026-13-01' }, { to: 'yesterday' }, { from: '2026-12-09', to: '2026-12-01' }, { to: '2026-12-12' }, { from: '2020-01-01' }]) {
      assert.ok(rules.resolvePeriod(bad, NOW).error, JSON.stringify(bad));
    }
  });
  await test('the previous period has the same length and ends the day before', () => {
    assert.deepStrictEqual(rules.previousPeriod(OCTOBER), { from: '2026-08-31', to: '2026-09-30' });
    assert.deepStrictEqual(rules.recentMonths('2027-02-01', 4), ['2026-11-01', '2026-12-01', '2027-01-01', '2027-02-01']);
    assert.deepStrictEqual(rules.monthsBetween('2026-12-15', '2027-01-02'), ['2026-12-01', '2027-01-01']);
  });
  await test('the first instant of a Lagos month belongs to it; the second before belongs to the month before', () => {
    const data = dataOf({ inquiries: [makeInquiry('in', '2026-09-30T23:00:00.000Z'), makeInquiry('out', '2026-09-30T22:59:59.000Z')] });
    assert.strictEqual(rules.buildModel(data, OCTOBER).model.overview.inquiries.value, 1);
    const end = dataOf({ inquiries: [makeInquiry('last', '2026-10-31T22:59:59.000Z'), makeInquiry('next', '2026-10-31T23:00:00.000Z')] });
    assert.strictEqual(rules.buildModel(end, OCTOBER).model.overview.inquiries.value, 1);
  });
  await test('a month becomes comparable 30 days after it ends', () => {
    assert.strictEqual(rules.monthMatureOn('2026-11-01'), '2026-12-31');
    assert.strictEqual(rules.monthMatureOn('2026-12-01'), '2027-01-31');
  });

  section('Minimum evidence and reliability');

  await test('Wilson intervals, worked by hand', () => {
    const a = rules.wilson(45, 180);
    near(a.low, 0.1924); near(a.high, 0.318);
    const none = rules.wilson(0, 20);
    near(none.low, 0); near(none.high, 0.1611);
    assert.strictEqual(rules.wilson(0, 0), null);
  });
  await test('below 20 there is no rate and no interval, only the counts and the sentence', () => {
    const p = rules.proportion(9, 19);
    assert.deepStrictEqual([p.rate, p.interval, p.reliability, p.numerator, p.denominator], [null, null, 'insufficient', 9, 19]);
    assert.strictEqual(p.message, 'Not enough qualified inquiries to establish a reliable conversion trend.');
    assert.deepStrictEqual(['low', 'low', 'medium', 'medium', 'high'], [20, 49, 50, 99, 100].map((n) => rules.proportion(1, n).reliability));
  });

  section('The seeded workspace, by hand');

  const seededModel = rules.buildModel(seeded(), OCTOBER);
  const m = seededModel.model;

  await test('funnel counts: 37, 27, 21, 10, 8, 1 — and two implicit qualified passes', () => {
    expectations.reachedOrBeyond(rules);
    assert.strictEqual(m.funnel.implicit_qualified_passes, 2);
    assert.strictEqual(m.counted_in, 'inquiries');
  });
  await test('stage conversions: 27/37, 21/27, 10/21; 8/10 and 1/8 are too few to rate', () => {
    const [q, i, r, p, c] = m.funnel.conversions;
    near(q.rate, 0.7297); near(i.rate, 0.7778); near(r.rate, 0.4762);
    assert.deepStrictEqual([p.rate, p.numerator, p.denominator, c.rate, c.numerator, c.denominator], [null, 8, 10, null, 1, 8]);
    assert.strictEqual(q.dropped, 10);
  });
  await test('inquiry to reservation is 10 of 27 qualified inquiries', () => {
    expectations.denominator(rules);
    near(m.overview.inquiry_to_reservation.rate, 10 / 27);
    assert.strictEqual(m.overview.inquiry_to_reservation.reliability, 'low');
  });
  await test('reservation to payment: 12 eligible = 8 paid + 2 cancelled + 2 pending; expiry is not tracked', () => {
    const r = m.overview.reservation_to_payment;
    assert.deepStrictEqual([r.eligible, r.paid, r.cancelled, r.pending, r.rate, r.expiry_tracked], [12, 8, 2, 2, null, false]);
    assert.strictEqual(r.message, cfg.MESSAGES.reservation_payment);
    assert.deepStrictEqual(r.by_sale_type.map((t) => [t.key, t.eligible]), [['off_plan', 12], ['outright', 0]]);
  });
  await test('time to reservation: six at 10 days, two at 20, two at 5 → average 11, median 10', () => {
    assert.deepStrictEqual([m.time_to_reservation.count, m.time_to_reservation.average_days, m.time_to_reservation.median_days], [10, 11, 10]);
    assert.strictEqual(m.time_to_reservation.by_source[0].label, 'Referral');
    assert.strictEqual(m.time_to_reservation.by_agent[0].label, 'Unassigned');
  });
  await test('9 converted inquiries are too few for an average', () => {
    assert.strictEqual(rules.timeSummary(Array(9).fill(DAY), cfg.MIN_TIMED).average_days, null);
  });
  // By hand: of the 12 linked app reservations, two G4 ones (inquiries of 26 and 27 October, ten
  // days to reserve) were made in November, so 10 were made in the period.
  await test('attribution of reservations made in the period: 10 linked, 3 not, 2 imported or older, 1 deleted buyer', () => {
    assert.deepStrictEqual(
      [m.attribution.attributed, m.attribution.unattributed, m.attribution.imported_or_unknown_excluded, m.attribution.deleted_buyer_inquiries_excluded],
      [10, 3, 2, 1]);
  });
  await test('an anonymised inquiry counts; a voided one and a deleted buyer\'s do not', () => {
    const ids = seededModel.sets['stage:inquiry'].inquiries;
    assert.ok(ids.includes('i1') && !ids.includes('voided') && !ids.includes('deleted'));
  });
  // Initial payments dated in October on units available on 1 October: u5, u6, u7, u8 (G4; the
  // other two paid in November) and u9 (G7). u4 was already reserved on 1 October.
  await test('absorption for October: 10 available at the start, 1 marked sold (10%), 5 with an initial payment (50%)', () => {
    const a = m.inventory.absorption.period;
    assert.deepStrictEqual([a.eligible, a.sold, a.practical, a.sold_not_available_at_start], [10, 1, 5, 2]);
    near(a.rate, 0.1); near(a.practical_rate, 0.5);
    assert.deepStrictEqual(seededModel.sets['absorption:sold'].units, ['u1'], 'a sale that was cancelled is not a sale');
  });
  await test('a window that begins before the history does says so instead of counting', () => {
    const { model } = rules.buildModel(seeded(), { from: '2026-08-01', to: '2026-10-31' });
    assert.strictEqual(model.inventory.absorption.period.available_history, false);
    assert.strictEqual(model.inventory.absorption.period.message, 'Insufficient historical inventory data.');
    const months = model.inventory.absorption.months;
    assert.deepStrictEqual(months.map((x) => x.available_history), [false, false, true]);
  });
  await test('ageing: 7 available; 5 dated (median 70 days), 2 that only the backfill saw are not dated', () => {
    const a = m.inventory.ageing;
    assert.deepStrictEqual([a.available, a.known, a.unknown, a.median_days, a.oldest_days], [7, 5, 2, 70, 70]);
    assert.strictEqual(a.buckets.find((b) => b.key === 'd31_90').units, 5);
  });
  await test('with only backfill history there is no age at all — no date is invented', () => {
    const data = seeded();
    data.unitEvents = data.units.map((u, i) => ({ unit_id: u.id, change_kind: 'status', from_status: null, to_status: u.status, changed_at: '2026-09-01T00:00:00Z', seq: i, source: 'backfill' }));
    const a = rules.buildModel(data, OCTOBER).model.inventory.ageing;
    assert.deepStrictEqual([a.known, a.median_days, a.message], [0, null, 'Insufficient historical inventory data to calculate ageing accurately.']);
  });
  await test('price bands are thirds of the unit prices; conversion is withheld without budget coverage', () => {
    assert.deepStrictEqual(m.price_bands.thresholds, { low_max: 6000000, mid_max: 11000000 });
    assert.deepStrictEqual(m.price_bands.bands.map((b) => b.units), [6, 5, 5]);
    assert.deepStrictEqual(m.price_bands.bands.map((b) => b.reservations), [7, 3, 0]);   // by the unit's current price: u1, u2, u4, u5, u6 and two at 5m are low; u7, u8, u9 mid
    assert.deepStrictEqual([m.price_bands.conversion_shown, m.price_bands.budget_coverage.with_budget, m.price_bands.bands[0].conversion], [false, 0, null]);
  });
  await test('…and shown, per band with enough of its own, once half the inquiries carry a budget', () => {
    const data = seeded();
    data.inquiries.filter((i) => !i.voided_at && !i.buyer_deleted).slice(10, 34).forEach((i) => { i.budget = 4000000; });
    const p = rules.buildModel(data, OCTOBER).model.price_bands;
    assert.deepStrictEqual([p.conversion_shown, p.budget_coverage.with_budget], [true, 24]);
    assert.strictEqual(p.bands[0].conversion.denominator, 24);
    assert.strictEqual(p.bands[1].conversion.rate, null);
  });
  await test('price bands say the coverage and both thresholds, shown or withheld', () => {
    assert.match(m.explanations.price_bands.evidence, /^0 of \d+ inquiries carry a budget \(0%\)\. Conversion is shown when at least 20 do and they are at least 50% of inquiries\./);
    assert.deepStrictEqual([m.price_bands.budget_coverage.minimum_with_budget, m.price_bands.budget_coverage.minimum_share], [20, 0.5]);
  });
  await test('the absorption headline is the initial payment; "marked sold" comes second and is labelled', () => {
    assert.strictEqual(m.explanations.absorption.detected, '50% of the units available at the start received an initial payment. Marked sold (completed by staff): 10%.');
    assert.match(m.explanations.absorption.evidence, /^5 with an initial payment and 1 marked sold, of 10 /);
    assert.match(rules.ruleNarrative(rules.snapshotData(m), OCTOBER), /5 of 10 units available at the start of the period received an initial payment \(50%\); marked sold: 1 \(10%\)\./);
    const screen = fs.readFileSync(path.join(__dirname, '..', '..', 'frontend', 'screens.js'), 'utf8');
    assert.match(screen, /\['Period', 'Available at start', 'Initial payment', 'Marked sold', 'Reliability'\]/);
  });
  await test('the screen states the maturity window from the server\'s own number', () => {
    const screen = fs.readFileSync(path.join(__dirname, '..', '..', 'frontend', 'screens.js'), 'utf8');
    assert.match(screen, /var days = d\.minimum_evidence\.maturity_days;[\s\S]{0,200}-day maturity:/);
    assert.match(screen, /velMaturity\(d\) \+/);
  });
  await test('property type: what was asked for against what was reserved; rentals are in neither', () => {
    const terrace = m.property_types.by_unit_type.find((t) => t.key === 'terrace');
    assert.deepStrictEqual([terrace.inquiries, terrace.reservations], [10, 10]);
  });
  await test('every number opens to exactly that many records', () => {
    const { sets } = seededModel;
    const check = (value, key) => {
      const set = sets[key];
      assert.ok(set, `no drill set ${key}`);
      assert.strictEqual((set.inquiries || set.reservations || set.units).length, value, key);
    };
    for (const s of m.funnel.stages) check(s.count, s.drill);
    check(m.overview.inquiry_to_reservation.denominator, m.overview.inquiry_to_reservation.drill);
    check(m.overview.inquiry_to_reservation.numerator, m.overview.inquiry_to_reservation.drill_converted);
    const r = m.overview.reservation_to_payment;
    check(r.paid, r.drill_paid); check(r.cancelled, r.drill_cancelled); check(r.pending, r.drill_pending); check(r.eligible, r.drill);
    check(m.time_to_reservation.count, 'time');
    check(m.attribution.attributed, m.attribution.drill_attributed);
    check(m.inventory.available.value, m.inventory.available.drill);
    check(m.inventory.absorption.period.eligible, m.inventory.absorption.period.drill);
    for (const b of m.price_bands.bands) { check(b.units, b.drill_units); check(b.reservations, b.drill_reservations); }
    for (const t of m.property_types.by_unit_type) { check(t.inquiries, t.drill_inquiries); check(t.reservations, t.drill_reservations); }
    for (const a of m.agents.rows) { check(a.assigned.value, a.assigned.drill); check(a.reservations.value, a.reservations.drill); }
  });
  await test('every result says what, on what evidence, over when, how sure and what to do', () => {
    for (const [key, x] of Object.entries(m.explanations)) {
      for (const field of ['detected', 'evidence', 'period', 'reliability', 'action']) assert.ok(x[field], `${key}.${field}`);
    }
  });
  await test('the minimum initial payment setting is applied', () => {
    const data = seeded();
    data.minimum = { type: 'amount', value: 600000 };   // every seeded payment is 500,000
    assert.strictEqual(rules.buildModel(data, OCTOBER).model.overview.reservation_to_payment.paid, 1, 'only the completed one still counts');
  });
  await test('a voided payment and a reallocation row are not an initial payment', () => {
    for (const patch of [{ voided_at: '2026-10-20' }, { reallocated_from_payment_id: 'x' }]) {
      const data = seeded();
      for (const r of data.reservations) for (const p of r.payments) Object.assign(p, patch);
      assert.strictEqual(rules.buildModel(data, OCTOBER).model.overview.reservation_to_payment.paid, 1);
    }
  });

  section('The specification\'s example, through the whole calculation');

  const spec = rules.buildModel(specExample(), OCTOBER).model;

  await test('500 → 300 → 180 → 45 → 30 gives 60%, 60%, 25% and 66.7%', () => {
    assert.deepStrictEqual(spec.funnel.stages.map((s) => s.count), [500, 300, 180, 45, 30, 0]);
    const rates = spec.funnel.conversions.slice(0, 4).map((c) => Math.round(c.rate * 1000) / 10);
    assert.deepStrictEqual(rates, [60, 60, 25, 66.7]);
  });
  await test('the weakest is inspection to reservation, called a POTENTIAL bottleneck, never a cause', () => {
    const b = spec.bottleneck;
    assert.deepStrictEqual([b.found, b.from_key, b.to_key, b.clearly_weakest], [true, 'inspection', 'reservation', true]);
    assert.match(spec.explanations.bottleneck.detected, /^Potential bottleneck: only 25% of inquiries at Inspection reached Reservation\./);
    assert.match(spec.explanations.bottleneck.evidence, /not why/);
    assert.deepStrictEqual([b.evidence.stalled, b.evidence.marked_lost, b.evidence.still_open], [135, 0, 135]);
  });
  await test('completed sale is never a bottleneck, and one comparable stage alone is not enough', () => {
    const stages = [{ key: 'inquiry', label: 'Inquiry', count: 100, previous_key: null, previous_count: null },
      { key: 'reservation', label: 'Reservation', count: 50, previous_key: 'inquiry', previous_count: 100 },
      { key: 'completed', label: 'Completed sale', count: 0, previous_key: 'reservation', previous_count: 50 }];
    assert.strictEqual(rules.findBottleneck(stages).found, false);
  });
  await test('recommendations carry their evidence and name nobody', () => {
    const recs = rules.recommendationsFrom(spec);
    assert.deepStrictEqual(recs.map((r) => r.rec_key), ['bottleneck:inspection>reservation', 'follow_up:inspection']);
    assert.strictEqual(rules.describeRecommendation(recs[0]).title, 'Investigate the low inspection-to-reservation conversion.');
    assert.deepStrictEqual([recs[0].evidence.numerator, recs[0].evidence.denominator], [45, 180]);
  });
  await test('no recommendation comes from too little evidence', () => {
    assert.deepStrictEqual(rules.recommendationsFrom(rules.buildModel(dataOf({ inquiries: [makeInquiry('a', '2026-10-02T10:00:00Z')] }), OCTOBER).model), []);
  });

  section('Comparing like with like');

  await test('a reservation made on day 40 is in the funnel but not in the 30-day comparison', () => {
    const data = dataOf({
      inquiries: [makeInquiry('a', '2026-10-01T10:00:00Z', { stages: ['qualified'] })],
      reservations: [makeReservation('r', 'a', '2026-11-10T10:00:00Z', { paid: '2026-11-11T10:00:00Z' })],
    });
    const { model } = rules.buildModel(data, OCTOBER);
    assert.strictEqual(model.overview.reservations.value, 1);
    assert.strictEqual(model.comparison.current.stages.find((s) => s.key === 'reservation').count, 0);
    assert.ok(!model.comparison.current.stages.some((s) => s.key === 'completed'));
  });
  await test('an inquiry under 30 days old waits, and is counted as waiting', () => {
    const data = dataOf({ inquiries: [makeInquiry('new', '2026-12-01T10:00:00Z')] });
    const c = rules.buildModel(data, { from: '2026-12-01', to: '2026-12-10' }).model.comparison;
    assert.deepStrictEqual([c.current.inquiries, c.current.not_yet_mature], [0, 1]);
  });

  section('Agents are ranked only on enough evidence, with their lead mix beside them');

  await test('three agents with 20 mature inquiries each are ranked; the gap between 60% and 10% is beyond chance', () => {
    const a = rules.buildModel(agentData([['ra', 20, 12], ['rb', 20, 5], ['rc', 20, 2]]), OCTOBER).model.agents;
    assert.deepStrictEqual([a.ranked, a.clear_differences, a.attribution], [true, true, 'as currently assigned']);
    assert.deepStrictEqual(a.rows.map((r) => [r.rank, r.name]), [[1, 'Rep ra'], [2, 'Rep rb'], [3, 'Rep rc']]);
    assert.deepStrictEqual(a.rows[0].lead_mix.sources, [{ label: 'Referral', count: 20 }]);
    assert.strictEqual(a.rows[0].follow_up.approximate, true);
  });
  await test('19 inquiries is not 20: two eligible agents are not enough, and nobody is ranked or called best', () => {
    const a = rules.buildModel(agentData([['ra', 20, 12], ['rb', 20, 5], ['rc', 19, 19]]), OCTOBER).model.agents;
    assert.deepStrictEqual([a.ranked, a.message], [false, cfg.MESSAGES.agents]);
    assert.ok(a.rows.every((r) => r.rank === null));
    assert.strictEqual(a.rows.find((r) => r.name === 'Rep rc').mature_conversion.rate, null);
  });
  await test('an agent with two inquiries is shown with counts and no rate', () => {
    const a = rules.buildModel(agentData([['ra', 2, 2]]), OCTOBER).model.agents.rows[0];
    assert.deepStrictEqual([a.conversion.rate, a.mature_conversion.rate, a.time.average_days, a.rank], [null, null, null, null]);
  });
  await test('follow-up: an activity within 7 days of the first contact, by buyer and date', () => {
    const data = agentData([['ra', 25, 0]]);
    data.activities = data.inquiries.slice(0, 5).map((i) => ({ customer_id: i.customer_id, created_at: '2026-10-08T10:00:00Z' }))
      .concat([{ customer_id: data.inquiries[6].customer_id, created_at: '2026-10-20T10:00:00Z' }]);
    const row = rules.buildModel(data, OCTOBER).model.agents.rows[0];
    assert.deepStrictEqual([row.follow_up.numerator, row.follow_up.denominator], [5, 25]);
  });

  section('Projects are classified only against enough evidence');

  await test('bottleneck, demand-generation and strong, each against the OTHER projects', () => {
    const row = (name, inquiries, numerator, denominator) => ({ name, inquiries, conversion: rules.proportion(numerator, denominator) });
    const rows = rules.classifyProjects([row('A', 300, 120, 300), row('B', 300, 15, 300), row('C', 40, 30, 40), row('D', 8, 4, 8)]);
    assert.deepStrictEqual(rows.map((r) => r.classification), ['strong', 'conversion_bottleneck', 'demand_generation', null]);
    assert.strictEqual(rows[3].classification_message, 'Not enough evidence to classify this project.');
  });
  await test('one project alone is classified against nothing', () => {
    const rows = rules.classifyProjects([{ inquiries: 100, conversion: rules.proportion(50, 100) }]);
    assert.strictEqual(rows[0].classification, null);
  });

  section('Mutations: each rule, broken, is caught');

  const mutations = [
    ['the denominator of the headline conversion', '../services/salesVelocityRules', 'if (!reached.includes(base)) continue;', '', expectations.denominator],
    ['reached-or-beyond', '../services/funnelRules', 'order.indexOf(s.key) <= furthest', 'evidence.has(s.key)', expectations.reachedOrBeyond],
    ['the imported-reservation exclusion', '../services/salesVelocityRules', "const isExcludedOrigin = (r) => r.created_via !== 'app';", 'const isExcludedOrigin = () => false;', expectations.importsExcluded],
    ['the first-LIVE-event rule', '../services/funnelRules', 'const firstEnteredAt = (events) => earliest(liveEvents(events));', 'const firstEnteredAt = (events) => earliest(events || []);', expectations.firstLiveEvent],
    ['minimum evidence', '../services/salesVelocityRules', 'const sufficient = denominator >= minimum && denominator > 0;', 'const sufficient = denominator > 0;', expectations.minimumEvidence],
  ];
  for (const [what, file, find, replace, expectation] of mutations) {
    await test(`breaking ${what} makes its test fail`, () => {
      expectation(rules);   // passes on the real code
      withMutant(file, find, replace, (broken) => assert.throws(() => expectation(broken), assert.AssertionError));
    });
  }

  section('Who may do what');

  await test('read: owner, sales director, Sales Executive, branch manager — never collections or documentation', () => {
    for (const role of ['owner', 'sales_director', 'sales_rep', 'branch_manager']) assert.ok(perms.canAccess(role, 'salesVelocity.read', {}), role);
    for (const role of ['collections', 'documentation']) assert.ok(!perms.canAccess(role, 'salesVelocity.read'), role);
  });
  await test('agent figures and assessing: directors only, whatever a branch manager\'s toggles say', () => {
    const everything = Object.fromEntries(Object.keys(perms.BRANCH_MANAGER_TOGGLES).map((k) => [k, true]));
    for (const action of ['salesVelocity.readAgents', 'salesVelocity.assess']) {
      for (const role of ['owner', 'sales_director']) assert.ok(perms.canAccess(role, action), `${role} ${action}`);
      for (const role of ['sales_rep', 'collections', 'documentation']) assert.ok(!perms.canAccess(role, action), `${role} ${action}`);
      assert.ok(!perms.canAccess('branch_manager', action, everything), `branch_manager ${action}`);
      assert.ok(perms.BRANCH_MANAGER_NEVER.has(action));
    }
  });
  await test('every route asks for its permission', () => {
    const route = read('src/routes/salesVelocity.js');
    const expected = { '/overview': 'salesVelocity.read', '/drilldown': 'salesVelocity.read', '/narration': 'salesVelocity.read', '/assess': 'salesVelocity.assess', '/recommendations/:id/decision': 'salesVelocity.assess', '/settings': 'funnel.configure' };
    for (const [url, permission] of Object.entries(expected)) {
      assert.match(route, new RegExp(`router\\.(get|post|put)\\('${url.replace(/[/:]/g, '\\$&')}', requirePermission\\('${permission.replace('.', '\\.')}'\\)`), url);
    }
    assert.strictEqual((route.match(/router\.(get|post|put)\(/g) || []).length, Object.keys(expected).length);
  });

  section('The service: role scope, two workspaces, the ledger and the job');

  const A = 'org-a';
  const B = 'org-b';
  const world = () => {
    const db = fakeDb();
    load(db, A, seeded());
    load(db, B, specExample());
    return db;
  };

  await test('each workspace sees only its own records', async () => {
    await withDb(world(), null, async () => {
      const a = await service.overview(reqFor(A, 'owner'), QUERY, NOW);
      const b = await service.overview(reqFor(B, 'owner'), QUERY, NOW);
      assert.deepStrictEqual([a.overview.inquiries.value, b.overview.inquiries.value, a.inventory.units, b.inventory.units], [37, 500, 16, 0]);
      const rows = await service.drilldown(reqFor(A, 'owner'), { ...QUERY, key: 'stage:inquiry' }, NOW);
      assert.strictEqual(rows.total, 37);
      assert.ok(rows.inquiries.every((i) => i.id.startsWith('org-a:') && (i.anonymised || i.name.startsWith('Buyer org-a'))));
    });
  });
  await test('a Sales Executive\'s funnel is their own inquiries; inventory stays the workspace\'s', async () => {
    const db = world();
    db.tables.re_sales_reps.push({ id: 'rep-me', organization_id: A, user_id: 'user-sales_rep', users: { full_name: 'Me' } });
    db.tables.re_inquiries.filter((i) => i.organization_id === A).slice(0, 4).forEach((i) => { i.assigned_rep_id = 'rep-me'; });
    db.tables.re_inquiries.find((i) => i.organization_id === A && i.assigned_rep_id !== 'rep-me').created_by_user_id = 'user-sales_rep';
    await withDb(db, null, async () => {
      const d = await service.overview(reqFor(A, 'sales_rep'), QUERY, NOW);
      assert.strictEqual(d.overview.inquiries.value, 5);
      assert.strictEqual(d.inventory.units, 16);
      assert.strictEqual(d.inventory.absorption.period.practical, 5, 'practical sales are inventory, not the rep\'s funnel');
      assert.deepStrictEqual([d.viewer.own_records, d.viewer.can_read_agents, d.viewer.can_assess, d.recommendations], [true, false, false, null]);
    });
  });
  await test('without salesVelocity.readAgents there are no agent figures anywhere, and their drill-downs are refused', async () => {
    await withDb(world(), null, async () => {
      for (const role of ['sales_rep', 'branch_manager']) {
        const req = reqFor(A, role, { branchPermissions: {} });
        const d = await service.overview(req, QUERY, NOW);
        assert.ok(!('agents' in d) && !('by_agent' in d.time_to_reservation) && !('agents' in d.explanations), role);
        assert.strictEqual(d.recommendations, null, `${role}: recommendations are for owners and directors only`);
        assert.ok(!/"rank"|by_agent":\[\{/.test(JSON.stringify(d)), role);
        for (const key of ['agent:none:assigned', 'time:agent:']) {
          await assert.rejects(service.drilldown(req, { ...QUERY, key }, NOW), (e) => e.statusCode === 403);
        }
      }
      const director = await service.overview(reqFor(A, 'sales_director'), QUERY, NOW);
      assert.ok(director.agents.rows.length > 0);
    });
  });
  await test('a figure that does not exist is a 404, a missing key a 400', async () => {
    await withDb(world(), null, async () => {
      await assert.rejects(service.drilldown(reqFor(A, 'owner'), { ...QUERY, key: '__proto__' }, NOW), (e) => e.statusCode === 404);
      await assert.rejects(service.drilldown(reqFor(A, 'owner'), QUERY, NOW), (e) => e.statusCode === 400);
    });
  });
  await test('recommendations are raised once, and a decision is one row with who and why', async () => {
    const db = world();
    await withDb(db, null, async () => {
      const first = await service.snapshotOrg(B, { now: NOW });
      const model = rules.buildModel(await service.gather(B, { now: NOW }), OCTOBER).model;
      assert.strictEqual((await service.raiseRecommendations(B, model, { now: NOW })).raised, 2);
      assert.strictEqual((await service.raiseRecommendations(B, model, { now: new Date(NOW.getTime() + DAY) })).raised, 0, 'an open one is not raised again');
      const list = await service.listRecommendations(reqFor(B, 'owner'), []);
      assert.strictEqual(list.items.length, 2);
      const id = list.items[0].id;

      await assert.rejects(service.decide(reqFor(A, 'owner'), crypto.randomUUID(), { decision: 'accepted', reason: 'will_investigate' }), (e) => e.statusCode === 404);
      const theirs = db.tables.re_velocity_recommendations[0];
      theirs.id = crypto.randomUUID();
      await assert.rejects(service.decide(reqFor(A, 'owner'), theirs.id, { decision: 'accepted', reason: 'will_investigate' }), (e) => e.statusCode === 404, 'another workspace\'s recommendation');
      await assert.rejects(service.decide(reqFor(B, 'owner'), theirs.id, { decision: 'accepted', reason: 'disagree' }), (e) => e.statusCode === 400);
      await assert.rejects(service.decide(reqFor(B, 'owner'), theirs.id, { decision: 'done', reason: 'x' }), (e) => e.statusCode === 400);

      await service.decide(reqFor(B, 'owner'), theirs.id, { decision: 'dismissed', reason: 'known_explanation' });
      const again = await service.decide(reqFor(B, 'owner'), theirs.id, { decision: 'dismissed', reason: 'known_explanation' });
      assert.strictEqual(again.duplicate, true);
      assert.strictEqual(db.tables.re_velocity_decisions.length, 1);
      const [decision] = db.tables.re_velocity_decisions;
      assert.deepStrictEqual([decision.organization_id, decision.decided_by, decision.reason_code], [B, 'user-owner', 'known_explanation']);
      assert.ok(id);
    });
  });
  await test('the decision codes are the ones migrations/117 allows', () => {
    const sql = read('migrations/117_sales_velocity.sql');
    const list = /reason_code text not null check \(reason_code in \(([\s\S]*?)\)\)/.exec(sql)[1].match(/'[a-z_]+'/g).map((s) => s.slice(1, -1));
    assert.deepStrictEqual(list.sort(), Object.values(cfg.DECISION_REASONS).flat().map((r) => r.value).sort());
  });
  await test('the daily job: a second run writes nothing, and one workspace failing does not stop the other', async () => {
    const db = world();
    const rpc = async (name) => (name === 're_velocity_org_ids' ? { data: [{ organization_id: A }, { organization_id: B }], error: null } : { data: { expired: 0, thinned: 0 }, error: null });
    await withDb(db, rpc, () => quiet(async () => {
      const first = await service.runDailySnapshots({ now: NOW });
      assert.deepStrictEqual(first.workspaces, { total: 2, succeeded: 2, failed: [] });
      const rows = db.tables.re_velocity_snapshots.length;
      const second = await service.runDailySnapshots({ now: NOW });
      assert.deepStrictEqual([second.written, second.raised, db.tables.re_velocity_snapshots.length], [0, 0, rows]);
      db.fail.set(A, { code: 'XX000', message: 'boom' });
      const third = await service.runDailySnapshots({ now: new Date(NOW.getTime() + DAY) });
      assert.deepStrictEqual(third.workspaces, { total: 2, succeeded: 1, failed: [{ id: A, steps: ['sales_velocity'] }] });
      assert.ok(third.written >= 1, 'the other workspace still got its snapshot');
    }));
  });
  await test('a database without 117 is skipped quietly', async () => {
    await withDb(world(), async () => ({ data: null, error: { code: 'PGRST202' } }), async () => {
      assert.strictEqual((await service.runDailySnapshots({ now: NOW })).skipped, 'migration 117 not applied');
    });
  });
  await test('the job is scheduled on its own with noOverlap, and a workspace failure reaches re_cron_runs', () => {
    const daily = require('../jobs/daily');
    const job = daily.buildSchedule().find((j) => j.key === 'salesVelocity');
    assert.deepStrictEqual([job.options.noOverlap, job.options.timezone, job.expression], [true, 'Africa/Lagos', '30 7 * * *']);
    const [entry] = daily.cronRunErrors({ workspaces: { total: 2, succeeded: 1, failed: [{ id: A, steps: ['sales_velocity'] }] } });
    assert.deepStrictEqual([entry.total, entry.succeeded, entry.failed, entry.failed_ids], [2, 1, 1, [A]]);
  });
  await test('month history: the stored snapshot where there is one, records otherwise, and immature months wait', async () => {
    const db = world();
    await withDb(db, null, async () => {
      await service.snapshotOrg(A, { now: NOW });
      const d = await service.overview(reqFor(A, 'owner'), QUERY, NOW);
      const oct = d.history.find((h) => h.month === '2026-10-01');
      assert.deepStrictEqual([oct.status, oct.source, oct.inquiries], ['comparable', 'snapshot', 37]);
      assert.strictEqual(d.history.find((h) => h.month === '2026-12-01').status, 'maturing');
      const own = await service.overview(reqFor(A, 'sales_rep'), QUERY, NOW);
      assert.ok(own.history.every((h) => h.source !== 'snapshot'), 'a stored month is the whole workspace');
    });
  });

  section('What is stored and what is sent to a model: totals only');

  const SECRETS = ['Adaeze Okafor', '08031234567', '+2348031234567', 'adaeze@example.com', 'Bola Adeyemi', 'Ngozi', 'Chief Emeka'];
  const loaded = () => {
    const data = specExample();
    data.inquiries.forEach((i) => Object.assign(i, { full_name: 'Adaeze Okafor', phone: '08031234567', email: 'adaeze@example.com', interest_unit_type_key: 'chief emeka suite', assigned_rep_id: 'rep-secret' }));
    data.reservations.forEach((r) => { r.unit = { ...r.unit, project_id: 'p1', unit_type: 'Call Ngozi +2348031234567' }; });
    data.projects = [{ id: 'p1', name: 'Bola Adeyemi Gardens' }];
    data.reps = [{ id: 'rep-secret', name: 'Adaeze Okafor' }];
    data.stages = STAGES.map((s) => (s.key === 'inspection' ? { ...s, label: 'Ask Chief Emeka' } : s));
    return data;
  };
  await test('a snapshot holds no name, phone, email, typed text or record id', () => {
    const { model } = rules.buildModel(loaded(), OCTOBER);
    const text = JSON.stringify(rules.snapshotData(model));
    for (const secret of SECRETS) assert.ok(!text.toLowerCase().includes(secret.toLowerCase()), secret);
    assert.ok(!/"s\d+"|"sr\d+"|c-s\d+|drill/.test(text));
  });
  await test('nothing typed by anyone can reach the prompt', () => {
    const { model } = rules.buildModel(loaded(), OCTOBER);
    const prompt = JSON.stringify(service.messagesFor(rules.narrationPayload(rules.snapshotData(model), OCTOBER)));
    for (const secret of SECRETS) assert.ok(!prompt.toLowerCase().includes(secret.toLowerCase()), secret);
    assert.ok(!/rep-secret|"p1"|Gardens|suite/i.test(prompt));
    // Every string in the payload is a date, a fixed code or a placeholder.
    const strings = [];
    const walk = (v) => { if (typeof v === 'string') strings.push(v); else if (v && typeof v === 'object') Object.values(v).forEach(walk); };
    walk(rules.narrationPayload(rules.snapshotData(model), OCTOBER));
    const allowed = /^(\d{4}-\d{2}-\d{2}|inquiries|inquiry|qualified|inspection|reservation|initial_payment|completed|high|medium|low|mid|insufficient|Project \d+|price|payment_plan|location|trust_developer|title_documents|timing|competitor|financing|other|price_too_high|financing_unavailable|chose_competitor|not_ready|unreachable|unit_unavailable|no_longer_interested)$/;
    assert.deepStrictEqual(strings.filter((s) => !allowed.test(s)), []);
  });
  await test('a group smaller than the minimum evidence is left out of what is sent', () => {
    const payload = rules.narrationPayload(rules.snapshotData(seededModel.model), OCTOBER);
    assert.strictEqual(payload.reservation_to_payment, null, '12 reservations');
    assert.deepStrictEqual(payload.potential_bottleneck.objections, [], '3 objections');
  });

  const snapshot = () => ({ id: 'snap-1', period_start: OCTOBER.from, period_end: OCTOBER.to, data: rules.snapshotData(spec) });
  await test('the AI text is cached per snapshot; a failure is silent and counted; the daily limit holds', async () => {
    const db = fakeDb();
    await withDb(db, null, () => quiet(async () => {
      let calls = 0;
      const ok = async (payload) => { calls += 1; assert.ok(payload.funnel.length); return 'Worded summary.'; };
      const down = async () => { calls += 1; throw new Error('insufficient_quota'); };
      assert.deepStrictEqual(await service.narrate(A, snapshot(), { now: NOW, call: ok, apiKey: '' }), { source: 'rules', text: null, reason: 'not_configured' });
      assert.strictEqual(calls, 0);
      assert.strictEqual((await service.narrate(A, snapshot(), { now: NOW, call: down, apiKey: 'k' })).source, 'rules');
      assert.strictEqual((await service.narrate(A, snapshot(), { now: NOW, call: ok, apiKey: 'k' })).text, 'Worded summary.');
      assert.strictEqual((await service.narrate(A, snapshot(), { now: NOW, call: ok, apiKey: 'k' })).cached, true);
      assert.strictEqual(calls, 2);
      assert.strictEqual((await service.narrate(A, { ...snapshot(), id: 'snap-2' }, { now: NOW, call: down, apiKey: 'k' })).source, 'rules');
      assert.strictEqual((await service.narrate(A, { ...snapshot(), id: 'snap-3' }, { now: NOW, call: ok, apiKey: 'k' })).reason, 'daily_limit');
      assert.strictEqual(calls, 3);
      assert.strictEqual((await service.narrate(B, { ...snapshot(), id: 'snap-4' }, { now: NOW, call: ok, apiKey: 'k' })).source, 'ai', 'the limit is per workspace');
    }));
  });
  await test('narration is off unless the workspace switched it on, and never offered for one person\'s records', async () => {
    const db = fakeDb();
    await withDb(db, null, async () => {
      assert.deepStrictEqual(await service.narration(reqFor(A, 'owner'), NOW), { enabled: false, source: 'rules', text: null });
      db.tables.re_org_settings.push({ organization_id: A, velocity_ai_narration: true });
      assert.strictEqual((await service.narration(reqFor(A, 'sales_rep'), NOW)).enabled, false);
    });
  });
  await test('the rule-based summary is complete by itself', () => {
    const text = rules.ruleNarrative(rules.snapshotData(spec), OCTOBER);
    assert.match(text, /500 inquiries/);
    assert.match(text, /potential bottleneck, not an established cause/);
    assert.match(text, /66\.7% of reservations/);
  });

  section('The front end');

  await test('the screen, its nav item and its role lists exist and agree with the server', () => {
    const rt = read('frontend/realestate.js');
    assert.match(read('frontend/screens.js'), /R\.screens\.velocity = \{/);
    assert.match(read('frontend/index.html'), /data-nav="velocity"/);
    assert.match(rt, /sales_rep: \[[^\]]*'velocity'/);
    assert.match(rt, /velocity: 'salesVelocity\.read'/);
    assert.ok(!/collections: \[[^\]]*'velocity'/.test(rt) && !/documentation: \[[^\]]*'velocity'/.test(rt));
    assert.match(read('frontend/service-worker.js'), /archta-shell-v(2[6-9]|[3-9]\d)/);
  });
  await test('everything the screen renders goes through esc()', () => {
    const screens = read('frontend/screens.js');
    const block = screens.slice(screens.indexOf('// ── Sales Velocity (Sales Velocity'), screens.lastIndexOf('})();'));
    assert.ok(block.length > 8000);
    const raw = [...block.matchAll(/'\s*\+\s*((?:d|r|b|e|p|x|i|u|h|w|row|rec)\.[a-z_]+(?:\.[a-z_]+)*)\s*\+\s*'/g)].map((m) => m[1]);
    // Numbers computed by the server, never text a person typed.
    const numeric = new Set(['d.comparison.window_days', 'c.window_days', 'e.marked_lost', 'e.still_open', 'e.follow_up.within_days', 'r.total', 'r.limit', 'r.count', 'p.available', 'p.units', 'd.attribution.deleted_buyer_inquiries_excluded', 'r.numerator', 'r.denominator', 'r.rank']);
    assert.deepStrictEqual(raw.filter((n) => !numeric.has(n)), []);
  });

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) process.exit(1);
})();
