// pilotBlockers.logic.js — the pilot-readiness blockers (reports/pilot-readiness-audit.md, B1–B5).
//
// Called from logic.test.js with that file's own helpers. Offline: a fake store stands in for
// Supabase and every sender is replaced, so nothing can leave the machine.
const express = require('express');

const ORG = 'org-blockers-1';

async function run({ assert, test, testAsync, section, withFakeStore }) {
  const quiet = async (fn) => {
    const { warn, error } = console;
    console.warn = () => {}; console.error = () => {};
    try { return await fn(); } finally { console.warn = warn; console.error = error; }
  };

  // Replaces properties for one test and puts them back, whatever happens.
  const stubbed = async (pairs, fn) => {
    const saved = pairs.map(([obj, key]) => [obj, key, obj[key]]);
    for (const [obj, key, value] of pairs) obj[key] = value;
    try { return await fn(); } finally { for (const [obj, key, value] of saved) obj[key] = value; }
  };

  async function callRoute(router, { method = 'POST', url, body, role = 'owner' }, tables) {
    const app = express();
    app.use(express.json({ limit: '2mb' }));
    app.use((req, _res, next) => {
      req.orgId = ORG; req.userId = 'user-owner'; req.orgRole = role; req.orgBranchPermissions = null;
      req.user = { id: 'user-owner', email: 'x@example.test' }; next();
    });
    app.use('/', router);
    app.use((err, _req, res, _next) => res.status(err.statusCode || 500).json({ error: err.message }));
    const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    try {
      return await withFakeStore(tables, async () => {
        const res = await fetch(`http://127.0.0.1:${server.address().port}${url}`, {
          method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined,
        });
        let json = null; try { json = await res.json(); } catch (_) { /* no body */ }
        return { status: res.status, json };
      });
    } finally { server.close(); }
  }

  // ── B1: moved credit is not money received ────────────────────────────────
  section('Pilot blockers — B1: moved credit sends nothing and has no receipt');

  const notify = require('../services/notificationService');
  const push = require('../services/pushService');
  const bell = require('../services/portalNotificationService');
  const outcomes = require('../services/outcomeService');
  const ledger = require('../services/decisionLedgerService');
  const referrals = require('../services/referralService');
  const paymentEvents = require('../services/paymentEvents');
  const receipts = require('../services/receiptService');

  const paymentTables = (movedFrom) => ({
    re_payments: [{
      id: 'pay-1', organization_id: ORG, amount: 100000, method: 'bank_transfer', paid_at: '2026-12-01T09:00:00Z',
      created_at: '2026-12-01T09:00:00Z', overpayment: 0, voided_at: null, reallocated_from_payment_id: movedFrom,
      re_installment_schedule: {
        id: 's-1', installment_number: 2, due_date: '2026-12-01', amount_due: 100000, status: 'pending', plan_id: 'pl-1',
        re_installment_plans: {
          id: 'pl-1', total_amount: 1000000, number_of_installments: 10,
          re_reservations: {
            id: 'res-1', commission_rate: 0, status: 'reserved', property_type: 'off_plan',
            re_customers: { id: 'c-1', full_name: 'Ada Obi', email: 'ada@example.test', phone: '08031234567' },
            re_units: { id: 'u-1', unit_number: 'B12', project_id: 'proj-1', re_projects: { id: 'proj-1', name: 'Palm' } },
            re_sales_reps: null,
          },
        },
      },
    }],
    re_installment_schedule: [{ id: 's-1', organization_id: ORG, plan_id: 'pl-1', amount_due: 100000, status: 'pending' }],
    re_org_settings: [], re_audit_log: [], re_documents: [], team_members: [],
  });

  const recordedRun = async (movedFrom) => {
    const sent = [];
    const tables = paymentTables(movedFrom);
    const record = (kind) => async () => { sent.push(kind); return { status: 'sent' }; };
    let outcome;
    await stubbed([
      [notify, 'sendEmail', record('email')], [notify, 'sendSms', record('sms')], [notify, 'sendWhatsApp', record('whatsapp')],
      [push, 'notify', record('push')], [bell, 'notify', record('bell')],
      [outcomes, 'recordPaymentOutcome', record('outcome')], [ledger, 'closeOutcome', record('ledger')],
      [referrals, 'handleFirstPayment', async () => { sent.push('referral'); return false; }],
      [receipts, 'generateReceipt', movedFrom ? receipts.generateReceipt : async () => ({ notFound: true })],
    ], () => quiet(() => withFakeStore(tables, async () => {
      outcome = await paymentEvents.onPaymentRecorded({ orgId: ORG, paymentId: 'pay-1', source: 'paystack' });
    })));
    return { sent, outcome, tables };
  };

  await testAsync('a moved-credit row: no email, SMS, WhatsApp, push, bell, outcome or referral; no receipt document', async () => {
    const { sent, outcome, tables } = await recordedRun('pay-0');
    assert.deepStrictEqual(sent, []);
    assert.strictEqual(outcome.moved_credit, true);
    assert.ok(/credit moved/.test(outcome.receipt), outcome.receipt);
    assert.strictEqual(tables.re_documents.length, 0);
    const entry = tables.re_audit_log.find((a) => a.action === 'payment.recorded');
    assert.ok(/earlier credit moved to installment 2/.test(entry.summary), entry.summary);
    assert.ok(!/received/.test(entry.summary), entry.summary);
  });

  await testAsync('money that did arrive still tells the buyer (the control for the case above)', async () => {
    const { sent, outcome } = await recordedRun(null);
    for (const kind of ['email', 'sms', 'whatsapp', 'push', 'bell', 'outcome', 'ledger', 'referral']) {
      assert.ok(sent.includes(kind), `${kind} missing from ${sent.join(',')}`);
    }
    assert.ok(!outcome.moved_credit);
  });

  await testAsync('POST /payments/:id/receipt refuses a moved-credit row (409) and writes no document', async () => {
    const tables = paymentTables('pay-0');
    const res = await quiet(() => callRoute(require('../routes/payments'), { url: '/pay-1/receipt' }, tables));
    assert.strictEqual(res.status, 409, JSON.stringify(res.json));
    assert.ok(/original payment/.test(res.json.error));
    assert.strictEqual(tables.re_documents.length, 0);
  });

  // ── B3: dates ─────────────────────────────────────────────────────────────
  section('Pilot blockers — B3: dates are read day-first and only real ones');

  const { parseDate, dateProblem, parseCsvToObjects } = require('../utils/csv');

  test('the shapes a Nigerian spreadsheet holds, day first', () => {
    const cases = {
      '2026-03-01': '2026-03-01', '01/03/2026': '2026-03-01', '1-3-2026': '2026-03-01', '01.03.2026': '2026-03-01',
      '01/03/25': '2025-03-01', '5/6/25': '2025-06-05', '13/01/25': '2025-01-13', '15th January 2025': '2025-01-15',
      '1 March 2026': '2026-03-01', '1-Mar-26': '2026-03-01', 'March 1, 2026': '2026-03-01', 'Sunday, 1 March 2026': '2026-03-01',
      '29/02/2028': '2028-02-29', '01/03/2026 00:00': '2026-03-01', '2026-03-01T23:30:00Z': '2026-03-02',
    };
    for (const [raw, expected] of Object.entries(cases)) assert.strictEqual(parseDate(raw), expected, raw);
  });

  test('impossible and ambiguous values are refused, never moved to another day', () => {
    for (const raw of ['31/02/2025', '29/02/2027', '3/15/2025', '2025-15-03', '45667', '0/1/2025', '1/1/1900', 'March 2026', 'next week', 'soon 5']) {
      assert.strictEqual(parseDate(raw), null, raw);
    }
    assert.ok(/internal number/.test(dateProblem('start_date', '45667')));
    assert.ok(/start_date "31\/02\/2025" is not a real date/.test(dateProblem('start_date', '31/02/2025')));
  });

  test('semicolon and tab files are read; a comma file with semicolons inside a cell is still a comma file', () => {
    assert.strictEqual(parseCsvToObjects('full_name;phone\nAda, Obi;0803').records[0].full_name, 'Ada, Obi');
    assert.strictEqual(parseCsvToObjects('full_name\tphone\nAda\t0803').records[0].phone, '0803');
    assert.strictEqual(parseCsvToObjects('full_name,phone\n"Ada; Obi",0803').records[0].full_name, 'Ada; Obi');
  });

  // ── B2 and B3: the history import ─────────────────────────────────────────
  section('Pilot blockers — B2/B3: the history import records overpayments and leaves nothing behind for a failed row');

  const importsRouter = require('../routes/imports');
  const { supabaseRaw, supabaseAdmin } = require('../middleware/orgContext');
  const header = 'full_name,phone,project,unit_number,total_amount,number_of_installments,frequency,start_date,amount_paid_to_date';
  const unit = (id, number) => ({ id, organization_id: ORG, project_id: 'proj-1', unit_number: number, status: 'available' });
  const importTables = () => ({
    re_projects: [{ id: 'proj-1', organization_id: ORG, name: 'Palm Estate' }],
    re_customers: [], re_units: [unit('u-1', 'A1'), unit('u-2', 'A2'), unit('u-3', 'A3')],
    re_reservations: [], re_org_settings: [], re_subscriptions: [], re_audit_log: [],
    re_installment_plans: [], re_installment_schedule: [], re_payments: [],
  });
  // No database functions here: every rpc answers "missing", so the plain-insert paths run.
  // Both clients: an earlier test may have left supabaseAdmin with an rpc of its own.
  const missing = async () => ({ data: null, error: { code: 'PGRST202', message: 'no function' } });
  const withoutFunctions = (fn) => stubbed([[supabaseRaw, 'rpc', missing], [supabaseAdmin, 'rpc', missing]], fn);
  const runImport = (tables, rows, dry) => quiet(() => withoutFunctions(() => callRoute(importsRouter,
    { url: '/customers', body: { csv: [header, ...rows].join('\n'), dry_run: dry } }, tables)));

  await testAsync('an overpaid buyer: every payment row carries overpayment, and the rows add up to what was paid', async () => {
    const tables = importTables();
    const res = await runImport(tables, ['Ada,08031234567,Palm Estate,A1,3000000,3,monthly,01/01/2026,3500000.50'], false);
    assert.strictEqual(res.status, 201, JSON.stringify(res.json));
    assert.deepStrictEqual(res.json.errors, []);
    assert.strictEqual(tables.re_payments.length, 3);
    assert.ok(tables.re_payments.every((p) => typeof p.overpayment === 'number'), JSON.stringify(tables.re_payments));
    assert.deepStrictEqual(tables.re_payments.map((p) => p.amount), [1000000, 1000000, 1500000.5]);
    assert.deepStrictEqual(tables.re_payments.map((p) => p.overpayment), [0, 0, 500000.5]);
  });

  await testAsync('under ₦1 left over stays with its installment — no payment of a few kobo on the next one', async () => {
    const tables = importTables();
    const res = await runImport(tables, ['Ada,08031234567,Palm Estate,A1,3000000,3,monthly,01/01/2026,1000000.40'], false);
    assert.strictEqual(res.status, 201, JSON.stringify(res.json));
    assert.deepStrictEqual(tables.re_payments.map((p) => [p.amount, p.overpayment]), [[1000000.4, 0]]);
  });

  await testAsync('the preview shows the start date in words, and a bad date, a taken unit or a repeated unit is marked', async () => {
    const tables = importTables();
    tables.re_units[2].status = 'sold';
    const res = await runImport(tables, [
      'A,08031234567,Palm Estate,A1,3000000,3,monthly,5/6/25,0',
      'B,08051112222,Palm Estate,A2,3000000,3,monthly,31/02/2025,0',
      'C,08051112223,Palm Estate,A1,3000000,3,monthly,01/01/2026,0',
      'D,08051112224,Palm Estate,A3,,,,,',
    ], true);
    assert.strictEqual(res.status, 200, JSON.stringify(res.json));
    assert.strictEqual(res.json.rows, 1);
    assert.ok(/first due 5 June 2025/.test(res.json.preview[0].actions.join(';')), res.json.preview[0].actions.join(';'));
    const errors = Object.fromEntries(res.json.errors.map((e) => [e.row, e.error]));
    assert.ok(/not a real date/.test(errors[3]), errors[3]);
    assert.ok(/also on row 2/.test(errors[4]), errors[4]);
    assert.ok(/already sold/.test(errors[5]), errors[5]);
    assert.ok(res.json.preview.filter((p) => p.conflict).every((p) => p.outcome === 'skipped'));
  });

  await testAsync('the real run creates nothing at all for a failed row — no buyer, no reservation', async () => {
    const tables = importTables();
    tables.re_units[2].status = 'sold';
    const res = await runImport(tables, [
      'A,08031234567,Palm Estate,A1,3000000,3,monthly,01/01/2026,0',
      'B,08051112222,Palm Estate,A2,3000000,3,monthly,31/02/2025,0',
      'D,08051112224,Palm Estate,A3,,,,,',
    ], false);
    assert.strictEqual(res.status, 201, JSON.stringify(res.json));
    assert.deepStrictEqual(tables.re_customers.map((c) => c.full_name), ['A']);
    assert.strictEqual(tables.re_reservations.length, 1);
    assert.strictEqual(tables.re_units.find((u) => u.id === 'u-2').status, 'available');
    assert.deepStrictEqual(res.json.errors.map((e) => e.row).sort(), [3, 4]);
  });

  await testAsync('a row that fails half-way takes back its buyer, reservation and unit claim', async () => {
    const tables = importTables();
    const realFrom = () => supabaseRaw.from;
    // The payments insert is refused after the buyer, reservation and plan are written.
    const res = await quiet(() => withoutFunctions(async () => {
      const app = express();
      app.use(express.json());
      app.use((req, _r, next) => { req.orgId = ORG; req.userId = 'u'; req.orgRole = 'owner'; req.user = { id: 'u', email: 'x@example.test' }; next(); });
      app.use('/', importsRouter);
      const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
      try {
        return await withFakeStore(tables, async () => {
          const from = realFrom();
          return stubbed([[supabaseRaw, 'from', (table) => (table === 're_payments'
            ? { insert: () => ({ select: () => Promise.resolve({ data: null, error: new Error('payments refused') }) }) }
            : from(table))]], async () => {
            const r = await fetch(`http://127.0.0.1:${server.address().port}/customers`, {
              method: 'POST', headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ csv: [header, 'A,08031234567,Palm Estate,A1,3000000,3,monthly,01/01/2026,1000000'].join('\n') }),
            });
            return { status: r.status, json: await r.json() };
          });
        });
      } finally { server.close(); }
    }));
    assert.strictEqual(res.status, 201, JSON.stringify(res.json));
    assert.deepStrictEqual(res.json.errors.map((e) => e.row), [2]);
    assert.strictEqual(tables.re_customers.length, 0, 'the buyer this row made is gone');
    assert.strictEqual(tables.re_reservations.length, 0);
    assert.strictEqual(tables.re_units[0].status, 'available');
    assert.strictEqual(res.json.customers_created, 0);
    assert.strictEqual(res.json.reservations, 0);
    assert.strictEqual(res.json.plans, 0);
  });
  await testAsync('"n/a" is a blank email, and a shared address does not make two people one buyer', async () => {
    const tables = importTables();
    const head = 'full_name,phone,email,project,unit_number';
    const rows = [
      'A,08031234567,n/a,Palm Estate,A1',
      'B,08051112222,n/a,Palm Estate,A2',
      'C,08051112223,office@example.test,Palm Estate,A3',
      'D,08051112224,office@example.test,,',
      'Ade Again,08031234567,-,,',
      'Mrs B,08051112222,,,',
    ];
    const post = (dry) => quiet(() => withoutFunctions(() => callRoute(importsRouter,
      { url: '/customers', body: { csv: [head, ...rows].join('\n'), dry_run: dry } }, tables)));
    const preview = await post(true);
    assert.strictEqual(preview.json.plan_limit.new_buyers, 4, JSON.stringify(preview.json.plan_limit));
    assert.ok(/same buyer as row 2/.test(preview.json.preview[4].actions.join(';')), preview.json.preview[4].actions.join(';'));
    assert.ok(preview.json.warnings.some((w) => w.row === 6 && /added to A, not to a new buyer called Ade Again/.test(w.warning)),
      JSON.stringify(preview.json.warnings));
    assert.ok(!preview.json.warnings.some((w) => w.row === 7), 'a title in front of the same name is not a mismatch');
    const res = await post(false);
    assert.strictEqual(res.status, 201, JSON.stringify(res.json));
    assert.deepStrictEqual(tables.re_customers.map((c) => [c.full_name, c.email]),
      [['A', null], ['B', null], ['C', 'office@example.test'], ['D', 'office@example.test']]);
  });

  await testAsync('the contact-list import reads "n/a" and "-" as blank, and still refuses a broken address', async () => {
    const { validateCustomerRow } = require('../services/simpleImportService');
    for (const email of ['n/a', 'N/A', '-', 'nil', 'none']) {
      const r = validateCustomerRow({ full_name: 'A', phone: '08031234567', email });
      assert.strictEqual(r.error, undefined, `${email}: ${r.error}`);
      assert.strictEqual(r.value.email, null);
    }
    assert.ok(/invalid email/.test(validateCustomerRow({ full_name: 'A', phone: '08031234567', email: 'a@b' }).error));
    assert.ok(/missing required field: phone/.test(validateCustomerRow({ full_name: 'A', phone: 'n/a' }).error));
  });

  await testAsync('office column names are recognised, and title rows above the headings are set aside', async () => {
    const { matchImportColumn, remapCsv } = global.window.RE;
    const expected = { 'Client Name': 'full_name', 'Phone No.': 'phone', 'E-mail': 'email', 'PLOT NO': 'unit_number',
      'Total Price': 'total_amount', 'No. of Instalments': 'number_of_installments', 'Date Paid': 'paid_date' };
    for (const [header, field] of Object.entries(expected)) assert.strictEqual(matchImportColumn(header, 'customers'), field, header);
    const out = remapCsv('PALM ESTATE BUYERS 2026,,\nAs at December,,\nClient Name,Phone,Notes\nAda,0803,x', { 0: 'full_name', 1: 'phone' });
    assert.strictEqual(out, 'full_name,phone\r\nAda,0803');
    // A one-column file is its own heading row.
    assert.strictEqual(remapCsv('full_name\nAda\nBola', { 0: 'full_name' }), 'full_name\r\nAda\r\nBola');
  });

  // ── B4: a restructure uses up the credit it carried forward ───────────────
  section('Pilot blockers — B4: credit carried into a restructured plan cannot be applied again');

  const restructure = require('../services/restructureService');
  const paystack = require('../services/paystackService');

  const creditTables = ({ planStatus = 'superseded', propertyType = 'off_plan', paidAt = '2026-11-01T09:00:00Z' } = {}) => ({
    re_payments: [{
      id: 'src-1', organization_id: ORG, schedule_id: 'old-1', amount: 600000, overpayment: 100000, method: 'bank_transfer',
      voided_at: null, created_at: paidAt,
      re_installment_schedule: { re_installment_plans: { status: planStatus, restructured_at: '2026-11-15T09:00:00Z', re_reservations: { property_type: propertyType } } },
    }],
    re_installment_schedule: [{ id: 'new-1', organization_id: ORG, plan_id: 'pl-2', amount_due: 100000, status: 'pending', installment_number: 1 }],
    re_audit_log: [],
  });

  test('which credit a restructure has used up', () => {
    const at = (over) => restructure.carriedIntoNewPlan(creditTables(over).re_payments[0]);
    assert.strictEqual(at({}), true, 'paid before the plan was replaced');
    assert.strictEqual(at({ planStatus: 'active' }), false);
    assert.strictEqual(at({ propertyType: 'rental' }), false, 'a renewal carries nothing forward');
    assert.strictEqual(at({ paidAt: '2026-11-20T09:00:00Z' }), false, 'a late payment on an old row was never carried');
  });

  await testAsync('applying carried credit is refused (409) and writes nothing', async () => {
    const tables = creditTables();
    await withFakeStore(tables, async () => {
      await assert.rejects(() => paystack.reallocateOverpayment(ORG, 'src-1', 'new-1'),
        (e) => e.statusCode === 409 && /already smaller/.test(e.message));
    });
    assert.strictEqual(tables.re_payments.length, 1);
  });

  await testAsync('credit that was not carried still moves', async () => {
    const tables = creditTables({ planStatus: 'active' });
    await quiet(() => withFakeStore(tables, async () => {
      await paystack.reallocateOverpayment(ORG, 'src-1', 'new-1');
    }));
    assert.strictEqual(tables.re_payments.length, 2);
    assert.strictEqual(tables.re_payments[1].amount, 100000);
  });
  // ── B5: whole-contract figures after a restructure ────────────────────────
  section('Pilot blockers — B5: a receipt after a restructure states the whole contract');

  const oldPlan = { status: 'superseded', total_amount: 1000000, original_total_amount: null, carried_amount_paid: 0 };
  const newPlan = { status: 'active', total_amount: 350000, original_total_amount: 1000000, carried_amount_paid: 600000 };
  const paid = (amount) => [{ amount, created_at: '2026-12-01T00:00:00Z' }];
  const payment = { created_at: '2026-12-02T00:00:00Z' };

  test('on the new plan: earlier payments are in "paid to date", the total is the contract less what was waived', () => {
    // ₦600,000 carried, ₦50,000 waived before the restructure, ₦100,000 paid on the new plan.
    const f = receipts.receiptFigures(payment, paid(100000), [{ amount_due: 350000, status: 'pending' }], { plan: newPlan });
    assert.strictEqual(f.totalPaid, 700000);
    assert.strictEqual(f.planPayable, 950000);
    assert.strictEqual(f.waivedTotal, 50000);
    assert.strictEqual(f.balance, 250000);
  });

  test('reprinting an old-plan receipt: rows the restructure set aside are not called waived', () => {
    const rows = [{ amount_due: 500000, status: 'paid' }, { amount_due: 500000, status: 'waived' }];
    const f = receipts.receiptFigures(payment, paid(600000), rows, { plan: oldPlan, successor: newPlan });
    assert.strictEqual(f.totalPaid, 600000);
    assert.strictEqual(f.planPayable, 950000);
    assert.strictEqual(f.waivedTotal, 50000);
    assert.strictEqual(f.balance, 350000);
  });
}

module.exports = { run };
