// finance.test.js — one dataset, every page, the same figures.
//
// Offline: no network, no database. The real routes and services run over the real
// Supabase client and utils/pagedFetch, against a small in-memory PostgREST that
// returns at most 1,000 rows a request, as production does.
//
//     node src/test/finance.test.js
//
// Every expected figure is worked out by hand from the records in the dataset.

require('./support/testEnv').apply(); // a production SUPABASE_URL stops the run; anything else is forced local
process.env.SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || 'test-service-role-key';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-at-least-thirty-two-characters-long';
process.env.RE_DISABLE_CRON = 'true';
process.env.CREDENTIALS_ENCRYPTION_KEY = process.env.CREDENTIALS_ENCRYPTION_KEY
  || 'df5730e8398de01582d884020f9522a777190b5e3d4904a8bad5217687c47d9f';

const NOW = Date.parse('2026-12-25T10:00:00Z'); // 11:00 Lagos
const RealDate = Date;
global.Date = class FixedDate extends RealDate {
  constructor(...args) { if (args.length) super(...args); else super(NOW); }
  static now() { return NOW; }
};

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const Module = require('module');
const express = require('express');
const { createClient } = require('@supabase/supabase-js');

const { pagedFetch } = require('../utils/pagedFetch');
const { supabaseRaw } = require('../middleware/orgContext');
const finance = require('../services/financeFigures');

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try { await fn(); passed += 1; console.log(`  ok   ${name}`); } catch (err) {
    failed += 1;
    console.log(`  FAIL ${name}\n       ${err.message}`);
  }
}

// ═══ The in-memory PostgREST ═══════════════════════════════════════════════
const CAP = 1000;
const valuesAt = (row, parts) => {
  if (Array.isArray(row)) return row.flatMap((r) => valuesAt(r, parts));
  if (!parts.length) return [row === undefined ? null : row];
  return row === null || row === undefined ? [null] : valuesAt(row[parts[0]], parts.slice(1));
};
const listOf = (text) => text.slice(1, -1).split(',').map((v) => v.replace(/^"|"$/g, ''));
function passes(value, op, arg) {
  if (op === 'eq') return value !== null && String(value) === arg;
  if (op === 'neq') return value !== null && String(value) !== arg;
  if (op === 'is') return arg === 'null' ? value === null : String(value) === arg;
  if (op === 'in') return value !== null && listOf(arg).includes(String(value));
  if (value === null) return false;
  if (op === 'gte') return String(value) >= arg;
  if (op === 'lte') return String(value) <= arg;
  if (op === 'lt') return String(value) < arg;
  if (op === 'gt') return String(value) > arg;
  return true;
}
function server(tables) {
  return async (input, init = {}) => {
    const url = new URL(String(input.url || input));
    const headers = new Headers(init.headers || {});
    const json = (body, status = 200, extra = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...extra } });
    if (url.pathname.includes('/rpc/')) return json([]);
    const table = url.pathname.split('/').pop();
    if ((init.method || 'GET') !== 'GET' && (init.method || 'GET') !== 'HEAD') return json([], 201);
    let rows = tables[table] || [];
    let order = null;
    for (const [key, raw] of url.searchParams) {
      if (['select', 'offset', 'limit', 'or', 'on_conflict', 'columns'].includes(key)) continue;
      if (key === 'order') { order = raw.split(',')[0].split('.'); continue; }
      let negate = false;
      let text = raw;
      if (text.startsWith('not.')) { negate = true; text = text.slice(4); }
      const dot = text.indexOf('.');
      const op = text.slice(0, dot);
      const arg = text.slice(dot + 1);
      // A soft-delete column nobody seeded reads as null, as it would in the table.
      rows = rows.filter((row) => valuesAt(row, key.split('.')).some((v) => passes(v, op, arg)) !== negate);
    }
    if (order) {
      const [col, dir] = order;
      const at = (r) => String(r[col] ?? '');
      rows = [...rows].sort((a, b) => (at(a) < at(b) ? -1 : at(a) > at(b) ? 1 : 0) * (dir === 'desc' ? -1 : 1));
    }
    const range = headers.get('range');
    let offset = Number(url.searchParams.get('offset') || 0);
    let limit = url.searchParams.has('limit') ? Number(url.searchParams.get('limit')) : CAP;
    if (range) { const [a, b] = range.split('-').map(Number); offset = a; limit = b - a + 1; }
    const page = rows.slice(offset, offset + Math.min(limit, CAP));
    if (String(headers.get('accept')).includes('vnd.pgrst.object')) {
      return page.length === 1 ? json(page[0]) : json({ code: 'PGRST116', message: 'no rows', details: 'The result contains 0 rows' }, 406);
    }
    return json(page, 200, { 'content-range': `${offset}-${offset + page.length - 1}/${rows.length}` });
  };
}

function use(tables, { paging = true } = {}) {
  const fetcher = server(tables);
  const client = createClient('http://127.0.0.1:1', 'test-key', {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: paging ? pagedFetch(fetcher) : fetcher },
  });
  supabaseRaw.from = client.from.bind(client);
  supabaseRaw.rpc = client.rpc.bind(client);
}

// ═══ The dataset ═══════════════════════════════════════════════════════════
const ORG = 'org-finance';
const UNDATED = '1970-01-01T00:00:00+00:00';
const PAST = '2026-09-01';
const FUTURE = '2027-03-01';
const k = (n) => n * 1000;

function dataset() {
  const t = {
    re_projects: [{ id: 'p1', organization_id: ORG, name: 'Alpha', status: 'active', location: 'Lekki', total_units: 20 }],
    re_units: [], re_customers: [], re_reservations: [], re_installment_schedule: [], re_payments: [],
    re_reservation_closures: [], re_payment_provider_events: [], re_contractor_payments: [], re_sales_reps: [],
  };
  const unit = (id, status) => t.re_units.push({ id, organization_id: ORG, project_id: 'p1', status, list_price: k(500), unit_number: id });
  const reserve = (id, { status = 'confirmed', plans, created_via = 'app' }) => {
    const unitRow = { project_id: 'p1', list_price: k(500), unit_number: `u-${id}`, re_projects: { id: 'p1', name: 'Alpha' } };
    const customer = { id: `c-${id}`, full_name: `Buyer ${id}`, phone: null, email: null };
    unit(`u-${id}`, status === 'cancelled' ? 'available' : 'reserved');
    t.re_customers.push({ ...customer, organization_id: ORG });
    const reservation = {
      id, organization_id: ORG, status, property_type: 'off_plan', customer_id: customer.id, sales_rep_id: null,
      unit_id: `u-${id}`, created_via, inquiry_id: null, created_at: '2026-01-05T09:00:00+00:00', re_units: unitRow,
      re_installment_plans: plans.map((plan) => ({
        id: plan.id, status: plan.status || 'active', total_amount: plan.total, original_total_amount: plan.original ?? null, carried_amount_paid: plan.carried ?? null,
        number_of_installments: plan.rows.length,
        re_installment_schedule: plan.rows.map(([rowId, amount, rowStatus, due], i) => ({
          id: rowId, installment_number: i + 1, amount_due: amount, status: rowStatus, due_date: due,
          paid_at: null, plan_id: plan.id,
        })),
      })),
    };
    t.re_reservations.push(reservation);
    for (const plan of reservation.re_installment_plans) {
      for (const row of plan.re_installment_schedule) {
        t.re_installment_schedule.push({
          ...row,
          organization_id: ORG,
          re_installment_plans: {
            id: plan.id, status: plan.status, reservation_id: id, total_amount: plan.total_amount,
            number_of_installments: plan.number_of_installments,
            re_reservations: {
              id, status, property_type: 'off_plan', customer_id: customer.id, sales_rep_id: null,
              re_customers: customer, re_units: unitRow,
            },
          },
        });
      }
    }
  };
  let n = 0;
  const pay = (scheduleId, amount, { at = '2026-12-03T09:00:00+00:00', id, from = null } = {}) => {
    n += 1;
    const row = t.re_installment_schedule.find((r) => r.id === scheduleId);
    t.re_payments.push({
      id: id || `pay-${String(n).padStart(5, '0')}`, organization_id: ORG, schedule_id: scheduleId, amount, paid_at: at,
      voided_at: null, reallocated_from_payment_id: from, method: 'bank_transfer',
      re_installment_schedule: row
        ? { re_installment_plans: { reservation_id: row.re_installment_plans.reservation_id, re_reservations: row.re_installment_plans.re_reservations } }
        : null,
    });
  };

  // 1. Part payments: one paid, one part-paid and past due, one not due.
  reserve('r1', { plans: [{ id: 'pl1', total: k(300), rows: [['1a', k(100), 'paid', PAST], ['1b', k(100), 'overdue', PAST], ['1c', k(100), 'pending', FUTURE]] }] });
  pay('1a', k(100)); pay('1b', k(40));
  // 2. An overpayment moved to the next installment: the same money, counted once.
  reserve('r2', { plans: [{ id: 'pl2', total: k(200), rows: [['2a', k(100), 'paid', PAST], ['2b', k(100), 'pending', FUTURE]] }] });
  pay('2a', k(150), { id: 'over' }); pay('2b', k(50), { from: 'over' });
  // 3. A waived installment.
  reserve('r3', { plans: [{ id: 'pl3', total: k(200), rows: [['3a', k(100), 'paid', PAST], ['3b', k(100), 'waived', PAST]] }] });
  pay('3a', k(100));
  // 4. Cancelled, money kept.
  reserve('r4', { status: 'cancelled', plans: [{ id: 'pl4', total: k(400), rows: [['4a', k(80), 'paid', PAST], ['4b', k(320), 'overdue', PAST]] }] });
  pay('4a', k(80));
  // 5. Cancelled and refunded: nothing retained, nothing received.
  reserve('r5', { status: 'cancelled', plans: [{ id: 'pl5', total: k(400), rows: [['5a', k(60), 'paid', PAST]] }] });
  pay('5a', k(60));
  t.re_reservation_closures.push({ organization_id: ORG, reservation_id: 'r5', to_status: 'cancelled', outcome: 'refunded', closed_at: '2026-12-10T09:00:00+00:00' });
  // 6. A partial refund through the processor.
  reserve('r6', { plans: [{ id: 'pl6', total: k(100), rows: [['6a', k(100), 'paid', PAST]] }] });
  pay('6a', k(100), { id: 'refunded-part' });
  t.re_payment_provider_events.push({ organization_id: ORG, payment_id: 'refunded-part', event_type: 'refund.processed', amount: k(30), currency: 'NGN' });
  // 7. Restructured: the contract stays 200k; 50k was carried, 150k is the new plan.
  reserve('r7', { plans: [
    { id: 'pl7old', status: 'superseded', total: k(200), rows: [['7a', k(50), 'paid', PAST], ['7b', k(150), 'waived', PAST]] },
    { id: 'pl7', total: k(150), original: k(200), rows: [['7c', k(150), 'pending', FUTURE]] },
  ] });
  pay('7a', k(50));
  // 7w. Restructured after a waiver: 100k contract, 40k paid, 30k waived before, 30k rescheduled.
  reserve('r7w', { plans: [
    { id: 'pl7wold', status: 'superseded', total: k(100), rows: [['7wa', k(40), 'paid', PAST], ['7wb', k(60), 'waived', PAST]] },
    { id: 'pl7w', total: k(30), original: k(100), carried: k(40), rows: [['7wc', k(30), 'pending', FUTURE]] },
  ] });
  pay('7wa', k(40));
  // 8. An imported payment whose date is unknown.
  reserve('r8', { created_via: 'import', plans: [{ id: 'pl8', total: k(100), rows: [['8a', k(100), 'paid', PAST]] }] });
  pay('8a', k(100), { at: UNDATED });
  // 9. A payment linked to no reservation.
  pay('nowhere', k(25));
  // 10. More than 1,000 installments and payments: 1,100 rows of 1k, 1,050 paid, 30 past due, 20 ahead.
  const rows = [];
  for (let i = 0; i < 1100; i += 1) {
    const status = i < 1050 ? 'paid' : i < 1080 ? 'overdue' : 'pending';
    rows.push([`big-${String(i).padStart(4, '0')}`, k(1), status, i < 1080 ? PAST : FUTURE]);
  }
  reserve('r9', { plans: [{ id: 'pl9', total: k(1100), rows }] });
  for (let i = 0; i < 1050; i += 1) pay(`big-${String(i).padStart(4, '0')}`, k(1), { at: '2026-11-10T09:00:00+00:00' });
  // 11. An overpayment not yet allocated to an installment.
  reserve('r10', { plans: [{ id: 'pl10', total: k(200), rows: [['10a', k(100), 'paid', PAST], ['10b', k(100), 'pending', FUTURE]] }] });
  pay('10a', k(130));
  // 12. Paid beyond what the contract asks: credit, never a negative balance.
  reserve('r11', { plans: [{ id: 'pl11', total: k(50), rows: [['11a', k(50), 'paid', PAST]] }] });
  pay('11a', k(70));
  // Stock: one sold and two available beside the reserved and released units.
  unit('sold-1', 'sold'); unit('free-1', 'available'); unit('free-2', 'available');
  return t;
}

// r1 300 + r2 200 + r3 200 + r6 100 + r7 200 + r7w 100 + r8 100 + r9 1100 + r10 200 + r11 50
const EXPECT = {
  contracted: k(2550),
  collected: k(1880), // 140 + 150 + 100 + 70 + 50 + 40 + 100 + 1050 + 130 + 50
  waived: k(130),
  outstanding: k(540), // 160 + 50 + 0 + 30 + 150 + 30 + 0 + 50 + 70 + 0
  credit: k(20),
  retained: k(80),
  overdue: k(90), // r1 60 + r9 30
  unallocated_credit: k(50), // r10 30 + r11 20
  cash_received: k(2005), // 1880 + 20 credit + 80 retained + 25 unlinked
  unlinked: k(25),
  overdue_count: 31,
  undated_count: 1,
  undated_amount: k(100),
};
const UNITS = { total: 15, available: 4, reserved: 10, sold: 1, other: 0 };

function assertFigures(figures, label) {
  for (const [key, value] of Object.entries(EXPECT)) assert.strictEqual(figures[key], value, `${label}: ${key} is ${figures[key]}, expected ${value}`);
}
function assertIdentity(book, label) {
  for (const row of book.rows) {
    assert.strictEqual(row.contracted, row.collected + row.waived + row.outstanding, `${label}: identity on ${row.reservation_id}`);
    assert.ok(row.outstanding >= 0 && row.credit >= 0, `${label}: nothing negative on ${row.reservation_id}`);
  }
  for (const scope of [{}, { projectId: 'p1' }]) {
    const f = finance.summarize(book, scope);
    assert.strictEqual(f.contracted * 100, (f.collected + f.waived + f.outstanding) * 100, `${label}: identity in ${JSON.stringify(scope)}`);
  }
}

// ═══ The pages ═════════════════════════════════════════════════════════════
const request = async (router, url, role = 'owner') => {
  const app = express();
  app.use((req, _res, next) => { req.orgId = ORG; req.userId = 'u-owner'; req.orgRole = role; req.orgBranchPermissions = null; req.user = { id: 'u-owner' }; next(); });
  app.use('/', router);
  app.use((err, _req, res, _next) => res.status(err.statusCode || 500).json({ error: err.message }));
  const srv = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  try {
    const res = await RealFetch(`http://127.0.0.1:${srv.address().port}${url}`);
    const body = await res.json();
    assert.strictEqual(res.status, 200, `${url}: ${JSON.stringify(body)}`);
    return body;
  } finally { srv.close(); }
};
const RealFetch = global.fetch;
const quiet = async (fn) => {
  const saved = [console.log, console.warn];
  console.log = () => {}; console.warn = () => {};
  try { return await fn(); } finally { [console.log, console.warn] = saved; }
};

(async () => {
  console.log('\nOne book, every page');
  const tables = dataset();
  use(tables);
  const book = await finance.loadBook(ORG);

  await test('the shared module gives the hand-worked figures, and the identity holds per reservation, project and workspace', async () => {
    assertFigures(finance.summarize(book), 'module');
    assertIdentity(book, 'module');
    assert.deepStrictEqual(finance.unitsByStatus(book.units), UNITS);
    const one = finance.summarize(book, { reservationId: 'r10' });
    assert.strictEqual(one.outstanding, k(70));
    assert.strictEqual(one.unallocated_credit, k(30));
  });

  await test('Payments: the summary and the whole schedule (more than 1,000 rows) agree with the module', async () => {
    const router = require('../routes/payments');
    const summary = await quiet(() => request(router, '/summary'));
    assertFigures(summary.figures, 'payments summary');
    const sum = (key) => Object.values(summary.by_reservation).reduce((s, r) => s + r[key], 0);
    assert.strictEqual(sum('outstanding'), EXPECT.outstanding, 'the buyer list adds up to the headline');
    assert.strictEqual(sum('overdue'), EXPECT.overdue);
    const schedule = await quiet(() => request(router, '/schedule?limit=all'));
    assert.ok(schedule.length > 1100, `the schedule came back cut short: ${schedule.length}`);
    assert.ok(schedule.every((row) => row.re_installment_plans.re_reservations.status !== 'cancelled'), 'a cancelled sale is listed as owed');
  });

  await test('Reports: the investor view and the collections chart agree with the module', async () => {
    const investor = require('../services/investorReportService');
    const report = await quiet(() => investor.getInvestorReport(ORG, null, {}));
    assertFigures(report.figures, 'investor');
    assert.strictEqual(report.totals.contracted_value, EXPECT.contracted);
    assert.strictEqual(report.totals.collected_total, EXPECT.cash_received);
    assert.strictEqual(report.totals.receivables_outstanding, EXPECT.outstanding);
    assert.strictEqual(report.totals.receivables_overdue, EXPECT.overdue);
    const project = report.projects[0];
    assert.deepStrictEqual([project.units.available, project.units.reserved, project.units.sold], [UNITS.available, UNITS.reserved, UNITS.sold]);
    assert.strictEqual(project.receivables_overdue, EXPECT.overdue);

    const reports = require('../routes/reports');
    const chart = await quiet(() => request(reports, '/collections?months=12'));
    assert.strictEqual(chart.all_time.amount, EXPECT.cash_received);
    assert.deepStrictEqual(chart.undated, { amount: EXPECT.undated_amount, count: EXPECT.undated_count });
    const dated = chart.months.reduce((s, m) => s + m.amount, 0);
    assert.strictEqual(dated, EXPECT.cash_received - EXPECT.undated_amount, 'the months hold every dated naira and no undated one');
  });

  await test('Intelligence agrees with the module', async () => {
    const forecast = require('../services/forecastService');
    const result = await quiet(() => forecast.getRevenueForecast(ORG, { horizon: 3, fresh: true }));
    assertFigures(result.figures, 'intelligence');
    assert.strictEqual(result.overdue.total, EXPECT.overdue, 'the forecast overdue stock is the same figure');
  });

  await test('Dashboard agrees with the module', async () => {
    const body = await quiet(() => request(require('../routes/dashboard'), '/'));
    assertFigures(body.figures, 'dashboard');
    assert.strictEqual(body.outstanding_total, EXPECT.outstanding);
    assert.strictEqual(body.overdue.amount, EXPECT.overdue);
    assert.deepStrictEqual(body.units, UNITS);
  });

  await test('Sales Velocity: money and stock agree with the module, though no payment is in its funnel', async () => {
    const velocity = require('../services/salesVelocityService');
    const out = await quiet(() => velocity.overview({ orgId: ORG, orgRole: 'owner', userId: 'u-owner', orgBranchPermissions: null }, {}));
    assert.strictEqual(out.money.collected_all_time, EXPECT.cash_received);
    assert.strictEqual(out.money.undated_count, EXPECT.undated_count);
    assert.deepStrictEqual(out.money.units, UNITS);
    assert.ok(out.money.collected_in_period > 0, 'money received in the period is shown');
    assert.ok(out.money.paid_reservations_outside_funnel >= 9, 'and why the funnel shows none of it');
  });

  console.log('\nWithout paging, the same pages are wrong');
  await test('MUTATION (pagedFetch removed): the 1,000-row cap silently changes the figures, and the check above catches it', async () => {
    use(tables, { paging: false });
    try {
      const cut = await finance.loadBook(ORG);
      assert.throws(() => assertFigures(finance.summarize(cut), 'unpaged'), /collected|contracted|cash_received/);
    } finally { use(tables); }
  });

  console.log('\nRestructuring leaves waived money out of the new plan');
  // 300k contract: 100k paid, a second 100k installment part-paid 20k then waived, 100k still to come.
  const plan = (id, extra, rows) => ({ id, status: 'active', total_amount: k(300), original_total_amount: null, carried_amount_paid: null, ...extra,
    re_installment_schedule: rows.map(([rowId, amount, status], i) => ({ id: rowId, installment_number: i + 1, amount_due: amount, status, due_date: FUTURE })) });
  const paid = [['wa', k(100)], ['wb', k(20)]].map(([schedule_id, amount], i) => ({ id: `wp${i}`, organization_id: ORG, schedule_id, amount, paid_at: '2026-12-03T09:00:00+00:00', voided_at: null, reallocated_from_payment_id: null }));
  const reservationWith = (plans) => ({ id: 'w1', organization_id: ORG, status: 'confirmed', property_type: 'off_plan', customer_id: 'cw', re_installment_plans: plans });
  const rows = [['wa', k(100), 'paid'], ['wb', k(100), 'waived'], ['wc', k(100), 'pending']];
  const before = reservationWith([plan('w-old', {}, rows)]);
  // As restructure() leaves it: the old plan superseded, the new one for what assess() says remains.
  const after = (newRows) => reservationWith([
    plan('w-old', { status: 'superseded' }, [rows[0], rows[1], ['wc', k(100), 'waived']]),
    plan('w-new', { total_amount: k(100), original_total_amount: k(300), carried_amount_paid: k(120) }, newRows),
  ]);
  const restructureService = require('../services/restructureService');
  const assessOn = async (reservation) => {
    use({ re_reservations: [reservation], re_payments: paid });
    try { return await restructureService.assess(ORG, 'w1'); } finally { use(tables); }
  };

  await test('the balance to reschedule is contract minus paid minus waived', async () => {
    const state = await assessOn(before);
    assert.deepStrictEqual([state.contract_value, state.total_paid, state.waived, state.remaining], [k(300), k(120), k(80), k(100)]);
  });

  await test('after the restructure the contract is unchanged, the waived amount still shows as waived, and nothing is re-billed', async () => {
    const book = finance.buildBook({ reservations: [after([['wn', k(100), 'pending']])], payments: paid });
    const f = finance.summarize(book);
    assert.deepStrictEqual([f.contracted, f.collected, f.waived, f.outstanding], [k(300), k(120), k(80), k(100)]);
    assertIdentity(book, 'restructured');
  });

  await test('a second restructure carries both waivers', async () => {
    const state = await assessOn(after([['wn1', k(40), 'waived'], ['wn2', k(60), 'pending']]));
    assert.deepStrictEqual([state.total_paid, state.waived, state.remaining], [k(120), k(120), k(60)]);
  });

  await test('the statement, portal rule and demand letter owe the same: waived money is not in the balance', async () => {
    const { computeStatement } = require('../services/statementService');
    const r = after([['wn', k(100), 'pending']]);
    const figures = computeStatement({ reservation: r, payments: paid });
    assert.deepStrictEqual([figures.balance_kobo, figures.waived_kobo], [k(100) * 100, k(80) * 100]);
    const byRow = new Map(paid.map((p) => [p.schedule_id, p.amount * 100]));
    assert.strictEqual(restructureService.waivedKobo(r.re_installment_plans, byRow), k(80) * 100);
  });

  console.log('\nEvery definition, broken on purpose');
  const input = await finance.load(ORG);
  const file = require.resolve('../services/financeFigures');
  const source = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
  const MUTANTS = [
    ['part payments ignored in outstanding', 'const got = (onRow.get(row.id) || []).reduce((s, p) => s + contribution(p), 0);', 'const got = 0;'],
    ['a moved overpayment counted twice', 'return toKobo(p.amount) - (movedOut.get(p.id) || 0);', 'return toKobo(p.amount);'],
    ['waived amounts reducing what is contracted', 'waived = Math.min(waived, contracted);', 'contracted -= waived; waived = Math.min(waived, contracted);'],
    ['waived not shown', "if (row.status === 'waived') waived += Math.max(0, due - got);", "if (row.status === 'waived') waived += 0;"],
    ['cancelled reservations still owed', 'if (cancelled) continue;\n\n    const restructured', 'const restructured'],
    ['retained money dropped', 'retained: cancelled ? applied : 0,', 'retained: 0,'],
    ['a refunded closure still counted', 'if (refundedRes.has(r.id) && cancelled) applied = 0;', ''],
    ['refunds not subtracted', 'kobo += contribution(p) - refundOf(p);', 'kobo += contribution(p);'],
    ['waived money re-billed after a restructure', 'current.reduce((sum, p) => sum + carriedWaivedKobo(p), 0)', '0'],
    ['restructuring lowering the contract', 'sum + toKobo(contractValue(p)), 0)', 'sum + toKobo(p.total_amount), 0)'],
    ['credit not capped (negative outstanding)', 'const collected = Math.min(applied, contracted - waived);', 'const collected = applied;'],
    ['overdue ignoring part payments', 'receivable.flatMap((row) => onRow.get(row.id) || [])', '[]'],
    ['unallocated credit lost', 'unallocated_credit: Math.min(unallocated, applied),', 'unallocated_credit: 0,'],
    ['unlinked money dropped', 'sum.collected + sum.credit + sum.retained + unlinked', 'sum.collected + sum.credit + sum.retained'],
    ['undated money treated as dated', 'undated: isUndated(p),', 'undated: false,'],
    ['units counted wrongly', "out[UNIT_STATUSES.includes(u.status) ? u.status : 'other'] += 1;", "out.available += 1;"],
  ];
  for (const [name, from, to] of MUTANTS) {
    await test(`MUTATION: ${name} is caught`, async () => {
      assert.strictEqual(source.split(from).length - 1, 1, `mutation target must occur exactly once: ${from}`);
      const m = new Module(file, module);
      m.filename = file;
      m.paths = Module._nodeModulePaths(path.dirname(file));
      m._compile(source.replace(from, () => to), file);
      const broken = m.exports.buildBook(input);
      assert.throws(() => {
        assertFigures(m.exports.summarize(broken), name);
        assertIdentity(broken, name);
        assert.deepStrictEqual(m.exports.unitsByStatus(broken.units), UNITS);
      }, assert.AssertionError, `"${name}" went unnoticed`);
    });
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((err) => { console.error(err); process.exit(1); });
