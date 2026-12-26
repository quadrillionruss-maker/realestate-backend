// prepilotC.logic.js — fixes from the pre-pilot audit, Phase 2, Batch C (money).
//
// Called from logic.test.js with that file's own test helpers, so it counts in
// the same totals. Offline: an in-memory store stands in for Supabase, and
// `fetch` is never reached.
//
// WHAT IS PROVEN HERE
//   * item 9 (C1-M7): credit applied later from an overpayment earns commission,
//     once, on the reservation it is applied to; a payment and every reallocation
//     of its credit together never earn on more than the money applied
//   * item 10 (C1-M8): with money recorded on a reservation, only an owner or a
//     sales director may cancel, complete or re-open it, with an outcome (when
//     cancelling) and a reason; the route passes the permission answer to the
//     locked database function (migrations/125, proven in schema.test.js), maps
//     its refusals, keeps a Sales Executive to their own book, and audits the
//     outcome without copying the reason
//   * item 11 (C1-M9): a manual payment carries the date it was received —
//     today by default (Lagos, even at 00:30), never in the future, 30 days back
//     for anyone who may record it, earlier only with payments.backdate and a
//     reason; the installment's paid date is the covering payment's; the duplicate
//     warning keys on the recording time
//   * item 12 (C1-L1): a receipt's totals are kobo sums, exclude waived
//     installments, and are as of the payment being recorded — a regenerated
//     receipt prints the same figures, and says which moment they describe
//   * #27 (C3-M2, C3-L1): a Paystack refund or dispute is recorded once, flags the
//     payment and files one owner task linked to the reservation; nothing is ever
//     voided; a failed task is retried by Paystack and filed once, audited once;
//     a workspace key cannot report on another workspace; before migration 127 the
//     task and audit are still written. In production a test-mode event is
//     refused (charge.success too) and test keys are refused everywhere a key is
//     used, saved or tested
//   * found while testing (migrations/128): a payment's overpayment is what it adds
//     above the amount due — a payment onto an installment that is already over
//     no longer counts the earlier excess a second time
'use strict';
const { loadMutant } = require('./prepilotB.logic');

const ORG = 'cccccccc-3333-4333-8333-333333333333';

async function run(helpers) {
  await runCommissionOnAppliedCreditTests(helpers);
  await runReservationClosureTests(helpers);
  await runDateReceivedTests(helpers);
  await runReceiptFigureTests(helpers);
  await runRefundDisputeTests(helpers);
  await runOverpaymentOnceTests(helpers);
  await runLegalCaseOpeningTests(helpers);
}

// ── item 9: commission on applied credit (C1-M7) ─────────────────────────────
async function runCommissionOnAppliedCreditTests({ assert, testAsync, section, withFakeStore }) {
  section('Pre-pilot C item 9 — credit applied later earns commission (C1-M7)');
  const commissions = require('../services/commissionService');
  const quietly = async (fn) => { const w = console.warn; console.warn = () => {}; try { return await fn(); } finally { console.warn = w; } };
  const rep = { id: 'rep-1', commission_rate: 5 };
  const reservation = { id: 'res-1', commission_rate: 5 };
  const accrue = (store, payment, svc = commissions) => withFakeStore(store, () => quietly(() => svc.accrueForPayment({ orgId: ORG, payment, reservation, salesRep: rep })));

  await testAsync('a prepayment of three installments earns commission on all three: on the payment, then on each applied credit', async () => {
    // ₦1.5m sent against a ₦500k installment: ₦1m credit. Applied to installment 2
    // (₦500k, leaving ₦500k credit), then that credit to installment 3.
    const store = { re_commissions: [] };
    const original = { id: 'p1', amount: 1_500_000, overpayment: 1_000_000, reallocated_from_payment_id: null };
    const firstMove = { id: 'p2', amount: 1_000_000, overpayment: 500_000, reallocated_from_payment_id: 'p1' };
    const secondMove = { id: 'p3', amount: 500_000, overpayment: 0, reallocated_from_payment_id: 'p2' };
    const results = [];
    for (const p of [original, firstMove, secondMove]) results.push(await accrue(store, p));
    assert.deepStrictEqual(results.map((r) => r.accrued), [true, true, true], results.map((r) => r.reason));
    assert.deepStrictEqual(store.re_commissions.map((c) => [c.payment_id, c.base_amount, c.amount]),
      [['p1', 500_000, 25_000], ['p2', 500_000, 25_000], ['p3', 500_000, 25_000]]);
    const total = store.re_commissions.reduce((s, c) => s + c.amount, 0);
    assert.strictEqual(total, 75_000, '5% of the ₦1.5m actually applied — no more, no less');
  });

  await testAsync('credit left unapplied earns nothing; a replay of the same applied credit is refused by the per-payment lock', async () => {
    const store = { re_commissions: [] };
    const uniques = { re_commissions: [['payment_id']] };
    const original = { id: 'q1', amount: 2_000_000, overpayment: 1_500_000, reallocated_from_payment_id: null };
    const move = { id: 'q2', amount: 1_500_000, overpayment: 1_000_000, reallocated_from_payment_id: 'q1' };
    await withFakeStore(store, async () => {
      await quietly(() => commissions.accrueForPayment({ orgId: ORG, payment: original, reservation, salesRep: rep }));
      await quietly(() => commissions.accrueForPayment({ orgId: ORG, payment: move, reservation, salesRep: rep }));
      const again = await quietly(() => commissions.accrueForPayment({ orgId: ORG, payment: move, reservation, salesRep: rep }));
      assert.strictEqual(again.accrued, false);
      assert.strictEqual(again.reason, 'already accrued');
    }, uniques);
    assert.deepStrictEqual(store.re_commissions.map((c) => c.base_amount), [500_000, 500_000], '₦1m still unapplied earns nothing yet');
  });

  await testAsync('kobo, not naira floats: the bases are exactly ₦0.10 and ₦0.20 (0.3 − 0.2 in floats is not 0.1), each commission rounded to the kobo', async () => {
    const store = { re_commissions: [] };
    await accrue(store, { id: 'k1', amount: 0.3, overpayment: 0.2, reallocated_from_payment_id: null });
    await accrue(store, { id: 'k2', amount: 0.2, overpayment: 0, reallocated_from_payment_id: 'k1' });
    assert.deepStrictEqual(store.re_commissions.map((c) => c.base_amount), [0.1, 0.2]);
    assert.deepStrictEqual(store.re_commissions.map((c) => c.amount), [0.01, 0.01]);
  });

  await testAsync('the applied credit\'s audit entry says where the credit came from', async () => {
    const store = { re_commissions: [], re_audit_log: [] };
    await withFakeStore(store, async () => {
      await quietly(() => commissions.accrueForPayment({ orgId: ORG, payment: { id: 'a2', amount: 400_000, overpayment: 0, reallocated_from_payment_id: 'a1' }, reservation, salesRep: rep }));
      for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));   // the audit write is not awaited
    });
    const entries = store.re_audit_log.filter((e) => e.action === 'commission.accrued');
    assert.strictEqual(entries.length, 1);
    assert.ok(/on credit applied from an earlier payment/.test(entries[0].summary), entries[0].summary);
    assert.strictEqual(entries[0].metadata.applied_credit_from_payment_id, 'a1');
  });

  await testAsync('MUTATION: with the old "skip a reallocation" rule back, the applied credit earns nothing — the test can tell', async () => {
    const mutant = loadMutant('../services/commissionService',
      '    const rate = Number(reservation.commission_rate ?? salesRep.commission_rate ?? 0);',
      '    if (payment.reallocated_from_payment_id) return { accrued: false, reason: \'reallocated credit\' };\n    const rate = Number(reservation.commission_rate ?? salesRep.commission_rate ?? 0);');
    const store = { re_commissions: [] };
    const r = await accrue(store, { id: 'm2', amount: 500_000, overpayment: 0, reallocated_from_payment_id: 'm1' }, mutant);
    assert.strictEqual(r.accrued, false, 'the old rule skipped it');
    assert.strictEqual(store.re_commissions.length, 0);
  });

  await testAsync('voiding an applied credit voids its commission (the same per-payment path as any payment)', async () => {
    const source = require('fs').readFileSync(require.resolve('../services/paystackService'), 'utf8');
    const downstream = source.split('async function voidDownstreamEffects')[1] || '';
    assert.ok(/\.from\('re_commissions'\)[\s\S]{0,200}\.update\(\{ status: 'void'/.test(downstream), 'voidDownstreamEffects voids the commission by payment_id');
    assert.ok(/\.eq\('payment_id', paymentId\)/.test(downstream));
  });
}

// ── item 10: closing a reservation that has money on it (C1-M8) ─────────────
async function runReservationClosureTests({ assert, test, testAsync, section, withFakeStore }) {
  section('Pre-pilot C item 10 — cancelling or completing with money recorded (C1-M8)');
  const { canAccess, BRANCH_MANAGER_TOGGLES } = require('../services/permissions');
  const closures = require('../services/reservationClosureService');
  const { supabaseAdmin } = require('../middleware/orgContext');
  const quietly = async (fn) => { const w = console.warn; console.warn = () => {}; try { return await fn(); } finally { console.warn = w; } };
  const allToggles = Object.fromEntries(Object.keys(BRANCH_MANAGER_TOGGLES).map((k) => [k, true]));

  test('closing with money is the owner\'s and a sales director\'s only — not a Sales Executive, Collections, Documentation, or a branch manager with every toggle on', () => {
    assert.ok(canAccess('owner', 'reservations.closeWithMoney'));
    assert.ok(canAccess('sales_director', 'reservations.closeWithMoney'));
    for (const role of ['sales_rep', 'collections', 'documentation']) {
      assert.strictEqual(canAccess(role, 'reservations.closeWithMoney'), false, role);
    }
    assert.strictEqual(canAccess('branch_manager', 'reservations.closeWithMoney', allToggles), false);
    // ...while a Sales Executive keeps the ordinary status change for a reservation with no money on it.
    assert.ok(canAccess('sales_rep', 'reservations.updateStatus'));
  });

  test('what kind of move it is, from the two statuses', () => {
    assert.strictEqual(closures.classifyMove('confirmed', 'cancelled'), 'close');
    assert.strictEqual(closures.classifyMove('reserved', 'completed'), 'close');
    assert.strictEqual(closures.classifyMove('completed', 'cancelled'), 'close');
    assert.strictEqual(closures.classifyMove('cancelled', 'reserved'), 'reopen');
    assert.strictEqual(closures.classifyMove('completed', 'confirmed'), 'reopen');
    assert.strictEqual(closures.classifyMove('reserved', 'confirmed'), 'open');
    assert.strictEqual(closures.classifyMove('cancelled', 'cancelled'), 'none');
  });

  // The rpc stand-in. The real rule is SQL (migrations/125) and is proven against
  // Postgres in schema.test.js; this model only has to answer the way it does, so
  // the route's wiring can be tested: what it sends, what it does with each answer.
  const OUTCOMES = ['refunded', 'forfeited', 'transferred'];
  const withDb = async (store, money, fn, { missing = false } = {}) => {
    const calls = [];
    const had = Object.prototype.hasOwnProperty.call(supabaseAdmin, 'rpc');
    const saved = supabaseAdmin.rpc;
    supabaseAdmin.rpc = async (name, args) => {
      calls.push({ name, args });
      if (missing) return { data: null, error: { code: 'PGRST202', message: 'Could not find the function' } };
      const m = money[args.p_reservation_id] || { money_recorded: 0, escrow_held: 0, balance_outstanding: 0 };
      if (name === 're_reservation_money') return { data: [m], error: null };
      if (name !== 're_change_reservation_status') return { data: null, error: { code: 'X', message: 'unexpected ' + name } };
      const res = store.re_reservations.find((r) => r.id === args.p_reservation_id && r.organization_id === args.p_org_id);
      if (!res) return { data: null, error: { code: 'P0002', message: 'RESERVATION_NOT_FOUND' } };
      const from = res.status; const to = args.p_to_status;
      const answer = (extra) => ({ data: { reservation: { ...res }, from_status: from, money_recorded: m.money_recorded, escrow_held: m.escrow_held, balance_outstanding: m.balance_outstanding, ...extra }, error: null });
      if (from === to) return answer({ changed: false, unit_status: null, closure_id: null, outcome: null });
      const has = m.money_recorded > 0 || m.escrow_held > 0;
      const kind = closures.classifyMove(from, to);
      if (has && kind !== 'open' && !args.p_may_close_with_money) return { data: null, error: { code: 'P0001', message: 'CLOSE_NEEDS_DIRECTOR', details: '1|0' } };
      if (has && kind === 'close' && (!args.p_reason || args.p_reason.trim().length < 10)) return { data: null, error: { code: 'P0001', message: 'CLOSE_REASON_REQUIRED' } };
      if (has && to === 'cancelled' && !OUTCOMES.includes(args.p_outcome)) return { data: null, error: { code: 'P0001', message: 'CLOSE_OUTCOME_REQUIRED' } };
      res.status = to;
      const unit = to === 'cancelled' ? 'available' : to === 'completed' ? 'sold' : 'reserved';
      return answer({ changed: true, reservation: { ...res }, unit_status: unit, closure_id: has && kind === 'close' ? 'closure-1' : null, outcome: has && to === 'cancelled' ? args.p_outcome : null });
    };
    try { return await withFakeStore(store, () => fn(calls)); } finally {
      if (had) supabaseAdmin.rpc = saved; else delete supabaseAdmin.rpc;
    }
  };

  // ── the service on its own ──
  const existing = (status = 'confirmed') => ({ id: 'res-1', unit_id: 'unit-1', status, property_type: 'off_plan' });
  const storeWith = (status = 'confirmed') => ({ re_reservations: [{ ...existing(status), organization_id: ORG, sales_rep_id: 'rep-a' }], re_units: [{ id: 'unit-1', organization_id: ORG, status: 'reserved' }] });
  const MONEY = { 'res-1': { money_recorded: 250000, escrow_held: 0, balance_outstanding: 1750000 } };
  const errOf = async (fn) => { try { await fn(); return null; } catch (e) { return e; } };

  await testAsync('each refusal from the database becomes a status and a code the screen can act on', async () => {
    await withDb(storeWith(), MONEY, async () => {
      const call = (to, may, outcome, reason, ex = existing()) => errOf(() => closures.changeStatus({ orgId: ORG, existing: ex, toStatus: to, mayCloseWithMoney: may, outcome, reason, actorId: 'u1' }));
      const director = await call('cancelled', false, 'refunded', 'A reason that is long enough');
      assert.deepStrictEqual([director.statusCode, director.code], [403, 'CLOSE_NEEDS_DIRECTOR']);
      assert.ok(/Only an owner or a sales director can cancel it/.test(director.message), director.message);
      const complete = await call('completed', false, null, 'A reason that is long enough');
      assert.ok(/can complete it/.test(complete.message), complete.message);
      const reason = await call('cancelled', true, 'refunded', 'short');
      assert.deepStrictEqual([reason.statusCode, reason.code], [400, 'CLOSE_REASON_REQUIRED']);
      const outcome = await call('cancelled', true, null, 'A reason that is long enough');
      assert.deepStrictEqual([outcome.statusCode, outcome.code], [400, 'CLOSE_OUTCOME_REQUIRED']);
      const missing = await call('cancelled', true, 'refunded', 'A reason that is long enough', { ...existing(), id: 'nope' });
      assert.strictEqual(missing.statusCode, 404);
    });
    await withDb(storeWith('cancelled'), MONEY, async () => {
      const e = await errOf(() => closures.changeStatus({ orgId: ORG, existing: existing('cancelled'), toStatus: 'reserved', mayCloseWithMoney: false, actorId: 'u1' }));
      assert.deepStrictEqual([e.statusCode, e.code], [403, 'CLOSE_NEEDS_DIRECTOR']);
      assert.ok(/re-open it/.test(e.message), e.message);
    });
  });

  await testAsync('what is sent: the permission answer, the reason trimmed, an outcome only when cancelling; bad input refused before the database is asked', async () => {
    await withDb(storeWith(), MONEY, async (calls) => {
      await closures.changeStatus({ orgId: ORG, existing: existing(), toStatus: 'completed', mayCloseWithMoney: true, outcome: 'refunded', reason: '  Keys handed over to the buyer  ', actorId: 'u1' });
      const sent = calls.find((c) => c.name === 're_change_reservation_status').args;
      assert.deepStrictEqual([sent.p_may_close_with_money, sent.p_outcome, sent.p_reason, sent.p_actor, sent.p_org_id],
        [true, null, 'Keys handed over to the buyer', 'u1', ORG]);
      calls.length = 0;
      const odd = await errOf(() => closures.changeStatus({ orgId: ORG, existing: existing(), toStatus: 'cancelled', mayCloseWithMoney: true, outcome: 'kept', reason: 'A reason that is long enough' }));
      assert.deepStrictEqual([odd.statusCode, odd.code], [400, 'CLOSE_OUTCOME_REQUIRED']);
      const long = await errOf(() => closures.changeStatus({ orgId: ORG, existing: existing(), toStatus: 'cancelled', mayCloseWithMoney: true, outcome: 'refunded', reason: 'x'.repeat(1001) }));
      assert.strictEqual(long.statusCode, 400);
      const bad = await errOf(() => closures.changeStatus({ orgId: ORG, existing: existing(), toStatus: 'archived', mayCloseWithMoney: true }));
      assert.strictEqual(bad.statusCode, 400);
      assert.strictEqual(calls.length, 0, 'none of the three reached the database');
    });
  });

  await testAsync('before migration 125 is applied: reserved → confirmed still works as before; a close or a re-open is refused (503), nothing written', async () => {
    const store = storeWith('reserved');
    await withDb(store, {}, async () => {
      const ok = await quietly(() => closures.changeStatus({ orgId: ORG, existing: existing('reserved'), toStatus: 'confirmed', mayCloseWithMoney: false }));
      assert.strictEqual(ok.changed, true);
      assert.strictEqual(store.re_reservations[0].status, 'confirmed');
      assert.strictEqual(store.re_units[0].status, 'reserved');
      for (const [from, to] of [['confirmed', 'cancelled'], ['confirmed', 'completed']]) {
        const e = await quietly(() => errOf(() => closures.changeStatus({ orgId: ORG, existing: existing(from), toStatus: to, mayCloseWithMoney: true, outcome: 'refunded', reason: 'A reason that is long enough' })));
        assert.strictEqual(e.statusCode, 503, to);
        assert.ok(/migration 125/.test(e.message));
      }
      assert.strictEqual(store.re_reservations[0].status, 'confirmed');
      const check = await closures.closureCheck(ORG, 'res-1');
      assert.deepStrictEqual(check, { available: false });
    }, { missing: true });
  });

  // ── the real router ──
  const express = require('express');
  const { errorHandler } = require('../middleware/errorHandler');
  const WHO = {
    rep: { userId: 'user-rep', role: 'sales_rep' },
    otherRep: { userId: 'user-rep-2', role: 'sales_rep' },
    director: { userId: 'user-dir', role: 'sales_director' },
    branch: { userId: 'user-bm', role: 'branch_manager', branch: allToggles },
  };
  const mount = (router) => {
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => {
      const who = WHO[req.get('x-who')];
      Object.assign(req, { orgId: ORG, userId: who.userId, orgRole: who.role, orgBranchPermissions: who.branch || null, user: { id: who.userId, email: 'staff@example.test' } });
      next();
    });
    app.use('/r', router);
    app.use(errorHandler);
    return new Promise((r) => { const sv = app.listen(0, '127.0.0.1', () => r(sv)); });
  };
  const world = () => ({
    re_reservations: [
      { id: 'res-1', organization_id: ORG, unit_id: 'unit-1', status: 'confirmed', property_type: 'off_plan', sales_rep_id: 'rep-a' },
      { id: 'res-2', organization_id: ORG, unit_id: 'unit-2', status: 'confirmed', property_type: 'off_plan', sales_rep_id: 'rep-a' },
    ],
    re_units: [{ id: 'unit-1', organization_id: ORG, status: 'reserved' }, { id: 'unit-2', organization_id: ORG, status: 'reserved' }],
    re_sales_reps: [{ id: 'rep-a', organization_id: ORG, user_id: 'user-rep' }, { id: 'rep-b', organization_id: ORG, user_id: 'user-rep-2' }],
    re_audit_log: [],
  });
  const settle = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r)); };

  const routeSuite = async (router, label, checks) => {
    const server = await mount(router);
    const base = 'http://127.0.0.1:' + server.address().port + '/r';
    const call = (who, method, path, body) => fetch(base + path, { method, headers: { 'content-type': 'application/json', 'x-who': who }, body: body ? JSON.stringify(body) : undefined })
      .then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));
    try { return await checks(call); } finally { server.closeAllConnections(); await new Promise((r) => server.close(r)); }
  };

  const router = require('../routes/reservations');

  await testAsync('a Sales Executive cannot cancel or complete their own sale once money is recorded (403 CLOSE_NEEDS_DIRECTOR); nothing changes', async () => {
    const store = world();
    await withDb(store, MONEY, () => routeSuite(router, 'real', async (call) => {
      for (const status of ['cancelled', 'completed']) {
        const r = await call('rep', 'PATCH', '/res-1/status', { status, outcome: 'refunded', reason: 'The buyer asked to stop' });
        assert.strictEqual(r.status, 403, status);
        assert.strictEqual(r.body.code, 'CLOSE_NEEDS_DIRECTOR');
      }
      assert.strictEqual(store.re_reservations[0].status, 'confirmed');
      // With no money on it, the same rep cancels their own sale as before.
      const free = await call('rep', 'PATCH', '/res-2/status', { status: 'cancelled' });
      assert.strictEqual(free.status, 200);
      assert.strictEqual(free.body.status, 'cancelled');
    }));
  });

  await testAsync('a branch manager with every toggle on is refused the same way; the route sends the permission answer, not a guess', async () => {
    const store = world();
    await withDb(store, MONEY, (calls) => routeSuite(router, 'real', async (call) => {
      const r = await call('branch', 'PATCH', '/res-1/status', { status: 'cancelled', outcome: 'refunded', reason: 'Branch decided to cancel' });
      assert.strictEqual(r.status, 403);
      assert.strictEqual(calls.find((c) => c.name === 're_change_reservation_status').args.p_may_close_with_money, false);
    }));
  });

  await testAsync('a colleague\'s reservation reads as not found to a Sales Executive, and the database is never asked', async () => {
    const store = world();
    await withDb(store, MONEY, (calls) => routeSuite(router, 'real', async (call) => {
      const r = await call('otherRep', 'PATCH', '/res-2/status', { status: 'cancelled' });
      assert.strictEqual(r.status, 404);
      const c = await call('otherRep', 'GET', '/res-1/closure-check');
      assert.strictEqual(c.status, 404);
      assert.strictEqual(calls.length, 0);
    }));
  });

  await testAsync('a director cancels with an outcome and a reason: 200, and the audit entry names the outcome and the closure — never the reason text', async () => {
    const store = world();
    await withDb(store, MONEY, () => routeSuite(router, 'real', async (call) => {
      const missingOutcome = await call('director', 'PATCH', '/res-1/status', { status: 'cancelled', reason: 'Buyer relocated abroad for work' });
      assert.deepStrictEqual([missingOutcome.status, missingOutcome.body.code], [400, 'CLOSE_OUTCOME_REQUIRED']);
      const r = await call('director', 'PATCH', '/res-1/status', { status: 'cancelled', outcome: 'forfeited', reason: 'Buyer relocated abroad for work' });
      assert.strictEqual(r.status, 200);
      assert.strictEqual(r.body.status, 'cancelled');
      await settle();
      const entry = store.re_audit_log.find((e) => e.action === 'reservation.cancelled');
      assert.ok(entry, 'audited');
      assert.deepStrictEqual([entry.metadata.outcome, entry.metadata.closure_id, entry.metadata.with_money], ['forfeited', 'closure-1', true]);
      assert.ok(!JSON.stringify(entry).includes('relocated'), 'the reason stays in the closure record only');
      assert.ok(/outcome: forfeited/.test(entry.summary), entry.summary);
    }));
  });

  await testAsync('the pre-check tells the screen whether money is recorded and whether this caller may close anyway', async () => {
    const store = world();
    await withDb(store, MONEY, () => routeSuite(router, 'real', async (call) => {
      const rep = await call('rep', 'GET', '/res-1/closure-check');
      assert.strictEqual(rep.status, 200);
      assert.deepStrictEqual([rep.body.has_money, rep.body.may_close_with_money, rep.body.money_recorded, rep.body.reason_min],
        [true, false, 250000, 10]);
      assert.deepStrictEqual(rep.body.outcomes.map((o) => o.code), ['refunded', 'forfeited', 'transferred']);
      const dir = await call('director', 'GET', '/res-1/closure-check');
      assert.strictEqual(dir.body.may_close_with_money, true);
      const none = await call('rep', 'GET', '/res-2/closure-check');
      assert.strictEqual(none.body.has_money, false);
    }));
  });

  await testAsync('MUTATION: a route that always tells the database "may close" lets a Sales Executive cancel a paid reservation — the test can tell', async () => {
    const mutant = loadMutant('../routes/reservations',
      "      mayCloseWithMoney: can(req, 'reservations.closeWithMoney'),\n",
      '      mayCloseWithMoney: true,\n');
    const store = world();
    await withDb(store, MONEY, () => routeSuite(mutant, 'mutant', async (call) => {
      const r = await call('rep', 'PATCH', '/res-1/status', { status: 'cancelled', outcome: 'refunded', reason: 'The buyer asked to stop' });
      assert.strictEqual(r.status, 200, 'the mutant lets it through');
      assert.strictEqual(store.re_reservations[0].status, 'cancelled');
    }));
  });

  test('the route no longer writes a reservation\'s status itself — only the locked function (or the pre-125 path in the service) does', () => {
    const src = require('fs').readFileSync(require.resolve('../routes/reservations'), 'utf8');
    const handler = src.split("router.patch('/:id/status'")[1].split('router.')[0];
    assert.ok(!/\.update\(\{ status/.test(handler), 'no direct status update in the handler');
    assert.ok(/closures\.changeStatus\(/.test(handler));
  });
}

// ── item 11: the date a manual payment was received (C1-M9) ──────────────────
async function runDateReceivedTests({ assert, test, testAsync, section, withFakeStore, atClock }) {
  section('Pre-pilot C item 11 — the date a payment was received (C1-M9)');
  const { canAccess, BRANCH_MANAGER_TOGGLES } = require('../services/permissions');
  const paystack = require('../services/paystackService');
  const { supabaseAdmin } = require('../middleware/orgContext');
  const allToggles = Object.fromEntries(Object.keys(BRANCH_MANAGER_TOGGLES).map((k) => [k, true]));
  const quietly = async (fn) => { const w = console.warn; console.warn = () => {}; try { return await fn(); } finally { console.warn = w; } };
  const errOf = (fn) => { try { fn(); return null; } catch (e) { return e; } };
  const TODAY = '2026-12-19';
  const rule = (over) => paystack.checkReceivedOn({ receivedOn: null, receivedReason: null, mayBackdate: false, today: TODAY, ...over });

  test('recording a payment received more than 30 days ago is the owner\'s and a sales director\'s only', () => {
    assert.ok(canAccess('owner', 'payments.backdate'));
    assert.ok(canAccess('sales_director', 'payments.backdate'));
    for (const role of ['collections', 'sales_rep', 'documentation']) assert.strictEqual(canAccess(role, 'payments.backdate'), false, role);
    assert.strictEqual(canAccess('branch_manager', 'payments.backdate', allToggles), false);
    assert.ok(canAccess('collections', 'payments.record'), 'collections still records — within 30 days');
  });

  test('the rule: today by default; never the future; 30 days back for anyone; earlier needs the permission and a reason', () => {
    assert.deepStrictEqual(rule({}), { date: TODAY, reason: null, backdated: false, isToday: true, earliest: '2026-11-19' });
    assert.strictEqual(rule({ receivedOn: '2026-12-14' }).date, '2026-12-14');
    assert.strictEqual(rule({ receivedOn: '2026-11-19' }).backdated, false, 'exactly 30 days back is inside the window');
    const future = errOf(() => rule({ receivedOn: '2026-12-20', mayBackdate: true }));
    assert.deepStrictEqual([future.statusCode, future.code], [400, 'RECEIVED_IN_FUTURE']);
    const old = errOf(() => rule({ receivedOn: '2026-11-18', receivedReason: 'Found on the statement' }));
    assert.deepStrictEqual([old.statusCode, old.code], [403, 'RECEIVED_TOO_OLD']);
    assert.ok(/before 2026-11-19/.test(old.message), old.message);
    const noReason = errOf(() => rule({ receivedOn: '2026-11-18', mayBackdate: true, receivedReason: '  short  ' }));
    assert.deepStrictEqual([noReason.statusCode, noReason.code], [400, 'RECEIVED_REASON_REQUIRED']);
    const ok = rule({ receivedOn: '2025-06-01', mayBackdate: true, receivedReason: '  Found on the June statement  ' });
    assert.deepStrictEqual([ok.backdated, ok.reason], [true, 'Found on the June statement']);
    for (const bad of ['2026-02-30', '19/12/2026', 'yesterday']) {
      assert.strictEqual(errOf(() => rule({ receivedOn: bad })).code, 'RECEIVED_ON_INVALID', bad);
    }
    assert.strictEqual(errOf(() => rule({ receivedReason: 'x'.repeat(501) })).code, 'RECEIVED_REASON_REQUIRED');
  });

  // recordManualPayment end to end against the fake store, with the database
  // function stood in for: what it is asked, and what it does when missing.
  const PAY_ORG = ORG;
  const world = () => ({
    re_installment_schedule: [{ id: 'sch-1', organization_id: PAY_ORG, plan_id: 'plan-1', amount_due: 500000, status: 'pending', due_date: '2026-12-01', re_installment_plans: { re_reservations: { property_type: 'off_plan' } } }],
    re_payments: [],
    re_org_settings: [],
  });
  const withRpc = async (store, answer, fn) => {
    const calls = [];
    const had = Object.prototype.hasOwnProperty.call(supabaseAdmin, 'rpc');
    const saved = supabaseAdmin.rpc;
    supabaseAdmin.rpc = async (name, args) => { calls.push({ name, args }); return answer(name, args, store); };
    try { return await withFakeStore(store, () => fn(calls)); } finally { if (had) supabaseAdmin.rpc = saved; else delete supabaseAdmin.rpc; }
  };
  const insertAnswer = (name, args, store) => {
    const row = { id: 'pay-' + (store.re_payments.length + 1), organization_id: args.p_org_id, schedule_id: args.p_schedule_id, amount: args.p_amount,
      overpayment: 0, voided_at: null, paid_at: new Date().toISOString(), created_at: new Date().toISOString(), received_on: args.p_received_on || null };
    store.re_payments.push(row);
    return { data: row, error: null };
  };

  await testAsync('at 00:30 Lagos on 1 January (23:30 UTC on 31 December) "today" is 1 January: that date is accepted and sent, not refused as the future', async () => {
    await atClock('2026-12-31T23:30:00.000Z', () => withRpc(world(), insertAnswer, async (calls) => {
      await quietly(() => paystack.recordManualPayment(PAY_ORG, 'sch-1', { amount: 1000, receivedOn: '2027-01-01' }));
      const sent = calls.find((c) => c.name === 're_record_manual_payment').args;
      assert.deepStrictEqual([sent.p_received_on, sent.p_may_backdate, sent.p_received_reason], ['2027-01-01', false, null]);
      const none = calls.length;
      await quietly(() => paystack.recordManualPayment(PAY_ORG, 'sch-1', { amount: 1000 }));
      assert.strictEqual(calls[none].args.p_received_on, '2027-01-01', 'the default is the Lagos day, not the UTC one');
    }));
  });

  await testAsync('a refused date never reaches the database', async () => {
    await atClock('2026-12-19T10:00:00.000Z', () => withRpc(world(), insertAnswer, async (calls) => {
      for (const [opts, code] of [[{ receivedOn: '2026-12-20' }, 'RECEIVED_IN_FUTURE'], [{ receivedOn: '2026-11-01', receivedReason: 'Found on the statement' }, 'RECEIVED_TOO_OLD'],
        [{ receivedOn: '2026-11-01', mayBackdate: true }, 'RECEIVED_REASON_REQUIRED']]) {
        let e = null;
        try { await quietly(() => paystack.recordManualPayment(PAY_ORG, 'sch-1', { amount: 1000, ...opts })); } catch (err) { e = err; }
        assert.strictEqual(e && e.code, code);
      }
      assert.strictEqual(calls.length, 0);
    }));
  });

  await testAsync('before migration 126: a payment received today is recorded through the 094 function as before; an earlier date is refused (503), never stored as today', async () => {
    const missing126 = (name, args, store) => ('p_received_on' in args
      ? { data: null, error: { code: 'PGRST202', message: 'Could not find the function' } }
      : insertAnswer(name, args, store));
    await atClock('2026-12-19T10:00:00.000Z', async () => {
      const store = world();
      await withRpc(store, missing126, async (calls) => {
        const p = await quietly(() => paystack.recordManualPayment(PAY_ORG, 'sch-1', { amount: 1000 }));
        assert.ok(p.id);
        assert.deepStrictEqual(calls.map((c) => 'p_received_on' in c.args), [true, false], 'the 126 overload first, then 094\'s');
        let e = null;
        try { await quietly(() => paystack.recordManualPayment(PAY_ORG, 'sch-1', { amount: 1000, receivedOn: '2026-12-15' })); } catch (err) { e = err; }
        assert.strictEqual(e && e.statusCode, 503);
        assert.ok(/migration 126/.test(e.message));
        assert.strictEqual(store.re_payments.length, 1, 'nothing stored for the refused one');
      });
    });
  });

  await testAsync('the database\'s own refusals map to the same answers (a request across Lagos midnight, or a caller that skipped the check)', async () => {
    for (const [message, details, code, status] of [['RECEIVED_IN_FUTURE', '2026-12-19', 'RECEIVED_IN_FUTURE', 400], ['RECEIVED_TOO_OLD', '2026-11-19', 'RECEIVED_TOO_OLD', 403], ['RECEIVED_REASON_REQUIRED', null, 'RECEIVED_REASON_REQUIRED', 400]]) {
      await atClock('2026-12-19T10:00:00.000Z', () => withRpc(world(), () => ({ data: null, error: { code: 'P0001', message, details } }), async () => {
        let e = null;
        try { await quietly(() => paystack.recordManualPayment(PAY_ORG, 'sch-1', { amount: 1000 })); } catch (err) { e = err; }
        assert.deepStrictEqual([e && e.code, e && e.statusCode], [code, status], message);
        if (details && code === 'RECEIVED_TOO_OLD') assert.ok(e.message.includes(details));
      }));
    }
  });

  test('the installment\'s paid date is when the covering money arrived, in date order — not when it was recorded', () => {
    assert.strictEqual(paystack.coveredAt([
      { amount: 300000, paid_at: '2026-12-10T11:00:00.000Z' },
      { amount: 200000, paid_at: '2026-12-02T11:00:00.000Z' },   // received earlier, recorded later
    ], 500000), '2026-12-10T11:00:00.000Z');
    assert.strictEqual(paystack.coveredAt([
      { amount: 400000, paid_at: '2026-12-10T11:00:00.000Z' },
      { amount: 100000, paid_at: '2026-11-28T11:00:00.000Z' },
      { amount: 200000, paid_at: '2026-11-30T11:00:00.000Z' },
    ], 500000), '2026-12-10T11:00:00.000Z', 'the ₦100k + ₦200k came first; the ₦400k completed it');
    assert.strictEqual(paystack.coveredAt([{ amount: 0.1, paid_at: '2026-12-01T00:00:00.000Z' }, { amount: 0.2, paid_at: '2026-12-02T00:00:00.000Z' }], 0.3),
      '2026-12-02T00:00:00.000Z', 'kobo: ₦0.10 + ₦0.20 covers ₦0.30');
    assert.strictEqual(paystack.coveredAt([{ amount: 1, paid_at: '2026-12-01T00:00:00.000Z' }], 2), null);
  });

  await testAsync('applyPaymentsToSchedule stamps the schedule with the covering payment\'s date, so the credit score sees a payment received on time as on time', async () => {
    const store = {
      re_installment_schedule: [{ id: 'sch-9', organization_id: ORG, amount_due: 500000, status: 'overdue', due_date: '2026-12-01', waived_before_payment: false, re_installment_plans: { re_reservations: { property_type: 'off_plan' } } }],
      re_payments: [{ id: 'x1', schedule_id: 'sch-9', amount: 500000, paid_at: '2026-11-30T11:00:00.000Z', created_at: '2026-12-08T09:00:00.000Z', voided_at: null }],
    };
    await atClock('2026-12-08T09:00:05.000Z', () => withFakeStore(store, () => paystack.applyPaymentsToSchedule('sch-9')));
    assert.deepStrictEqual([store.re_installment_schedule[0].status, store.re_installment_schedule[0].paid_at], ['paid', '2026-11-30T11:00:00.000Z']);
  });

  test('the "same amount in the last 24 hours" warning keys on when a payment was RECORDED, now that paid_at is the date received', () => {
    const src = require('fs').readFileSync(require.resolve('../services/paystackService'), 'utf8');
    const body = src.split('async function recordManualPayment(')[1].split('const vat =')[0];
    assert.ok(/\.gte\('created_at', new Date\(Date\.now\(\) - 24 \* 3600_000\)/.test(body));
    assert.ok(!/\.gte\('paid_at'/.test(body));
  });

  test('the route passes the permission answer, and the form always sends the date (so an offline replay keeps it)', () => {
    const route = require('fs').readFileSync(require.resolve('../routes/payments'), 'utf8');
    assert.ok(/receivedOn: received_on, receivedReason: received_reason,\s*mayBackdate: can\(req, 'payments\.backdate'\)/.test(route));
    const screens = require('fs').readFileSync(require('path').join(__dirname, '..', '..', 'frontend', 'screens.js'), 'utf8');
    const form = screens.split('function recordPaymentModal(')[1].split('WAIVE AN INSTALLMENT')[0];
    assert.ok(/received_on: receivedOn,/.test(form));
    assert.ok(/max="' \+ esc\(receivedToday\)/.test(form), 'the date picker cannot go past today');
  });
}

// ── item 12: the figures on a receipt (C1-L1) ────────────────────────────────
async function runReceiptFigureTests({ assert, test, testAsync, section, withFakeStore }) {
  section('Pre-pilot C item 12 — receipt figures: kobo, waived excluded, as of the payment (C1-L1)');
  const receipts = require('../services/receiptService');
  const pay = (id, amount, created_at, extra = {}) => ({ id, amount, created_at, reallocated_from_payment_id: null, voided_at: null, ...extra });
  const rows = (...dues) => dues.map(([amount_due, status = 'pending']) => ({ amount_due, status }));

  test('kobo: three payments of ₦0.10 against installments of ₦0.10 and ₦0.20 are paid in full — sums in kobo, not naira floats', () => {
    const f = receipts.receiptFigures(pay('c', 0.1, '2026-12-03T10:00:00Z'),
      [pay('a', 0.1, '2026-12-01T10:00:00Z'), pay('b', 0.1, '2026-12-02T10:00:00Z'), pay('c', 0.1, '2026-12-03T10:00:00Z')], rows([0.1], [0.2]));
    assert.deepStrictEqual([f.totalPaid, f.planPayable, f.balance], [0.3, 0.3, 0]);
  });

  test('a waived installment is not owed: it leaves what is payable and the balance, and is stated on its own', () => {
    const f = receipts.receiptFigures(pay('p1', 1_000_000, '2026-12-01T10:00:00Z'),
      [pay('p1', 1_000_000, '2026-12-01T10:00:00Z')], rows([1_000_000, 'paid'], [1_000_000, 'waived'], [1_000_000]));
    assert.deepStrictEqual([f.planPayable, f.waivedTotal, f.balance], [2_000_000, 1_000_000, 1_000_000],
      'the old figure was ₦3m total − ₦1m paid = ₦2m, counting the waived ₦1m as owed');
  });

  test('as of the payment: a later payment does not change an earlier receipt; a voided one and moved credit never count', () => {
    const all = [
      pay('p1', 500_000, '2026-03-01T10:00:00Z'),
      pay('p2', 500_000, '2026-06-01T10:00:00Z'),
      pay('p0', 250_000, '2026-02-01T10:00:00Z', { voided_at: '2026-02-02T10:00:00Z' }),
      pay('r1', 100_000, '2026-02-15T10:00:00Z', { reallocated_from_payment_id: 'x' }),
    ];
    const march = receipts.receiptFigures(pay('p1', 500_000, '2026-03-01T10:00:00Z'), all, rows([1_000_000], [1_000_000]));
    assert.deepStrictEqual([march.totalPaid, march.balance, march.figuresAsOf], [500_000, 1_500_000, '2026-03-01T10:00:00Z']);
    const june = receipts.receiptFigures(pay('p2', 500_000, '2026-06-01T10:00:00Z'), all, rows([1_000_000], [1_000_000]));
    assert.deepStrictEqual([june.totalPaid, june.balance], [1_000_000, 1_000_000]);
  });

  test('the rendered receipt states exact figures and when they are from; an older context still renders', () => {
    const ctx = {
      payment: { id: 'p1', amount: 1_234_567.89, method: 'bank_transfer', paid_at: '2026-12-01T11:00:00Z', created_at: '2026-12-08T13:05:00Z' },
      schedule: { installment_number: 1, due_date: '2026-12-01', amount_due: 1_234_567.89, status: 'paid' },
      plan: { total_amount: 4_234_567.89, number_of_installments: 3 },
      customer: { full_name: 'Buyer' }, unit: {}, project: {},
      ...receipts.receiptFigures({ created_at: '2026-12-08T13:05:00Z' }, [pay('p1', 1_234_567.89, '2026-12-08T13:05:00Z')],
        rows([1_234_567.89, 'paid'], [1_500_000, 'waived'], [1_500_000])),
    };
    const html = receipts.buildReceiptHtml(ctx, {}, 'RCPT-1');
    assert.ok(html.includes('₦1,234,567.89 of ₦2,734,567.89'), 'paid of payable, to the kobo');
    assert.ok(html.includes('Balance outstanding:</strong> ₦1,500,000.00'));
    assert.ok(/Figures as of 8 December 2026(,| at) 14:05, when this payment was recorded\./.test(html), 'Lagos time of the recording');
    assert.ok(html.includes('₦1,500,000.00 of the plan was waived and is not owed.'));
    assert.ok(html.includes('<td>Date Received</td><td>1 December 2026</td>'), 'the date received, not the recording date');
    const old = { ...ctx, planPayable: undefined, waivedTotal: undefined, figuresAsOf: undefined };
    assert.ok(!receipts.buildReceiptHtml(old, {}, 'RCPT-1').includes('{{'));
  });

  await testAsync('loadPaymentContext reads the plan\'s installments and payments and hands back these figures', async () => {
    const ORG_R = ORG;
    const store = {
      re_payments: [
        { id: 'p1', organization_id: ORG_R, amount: 400_000, method: 'bank_transfer', paid_at: '2026-12-01T10:00:00Z', created_at: '2026-12-01T10:00:00Z', voided_at: null, reallocated_from_payment_id: null,
          re_installment_schedule: { id: 's1', installment_number: 1, due_date: '2026-12-01', amount_due: 500_000, status: 'pending', plan_id: 'pl',
            re_installment_plans: { id: 'pl', total_amount: 1_500_000, number_of_installments: 3, re_reservations: { id: 'r', re_customers: { full_name: 'B' }, re_units: {} } } } },
        { id: 'p2', organization_id: ORG_R, amount: 100_000, created_at: '2026-12-05T10:00:00Z', voided_at: null, reallocated_from_payment_id: null, re_installment_schedule: { plan_id: 'pl' } },
      ],
      re_installment_schedule: [
        { id: 's1', organization_id: ORG_R, plan_id: 'pl', amount_due: 500_000, status: 'pending' },
        { id: 's2', organization_id: ORG_R, plan_id: 'pl', amount_due: 500_000, status: 'waived' },
        { id: 's3', organization_id: ORG_R, plan_id: 'pl', amount_due: 500_000, status: 'pending' },
      ],
    };
    const ctx = await withFakeStore(store, () => receipts.loadPaymentContext(ORG_R, 'p1'));
    assert.deepStrictEqual([ctx.totalPaid, ctx.planPayable, ctx.waivedTotal, ctx.balance, ctx.figuresAsOf],
      [400_000, 1_000_000, 500_000, 600_000, '2026-12-01T10:00:00Z'], 'p2 was recorded after p1, so p1\'s receipt does not count it');
  });
}

// ── #27: Paystack refunds and disputes (C3-M2), test mode in production (C3-L1) ──
async function runRefundDisputeTests({ assert, test, testAsync, section, withFakeStore }) {
  section('Pre-pilot C #27 — Paystack refunds and disputes; test mode refused in production (C3-M2, C3-L1)');
  const crypto = require('crypto');
  const express = require('express');
  const http = require('http');
  const fs = require('fs');
  const env = require('../config/env');
  const paystackEvents = require('../services/paystackEventService');
  const paystack = require('../services/paystackService');
  const reconciliation = require('../services/reconciliationService');
  const clientErrors = require('../services/clientErrorService');
  const credentials = require('../utils/credentials');
  const { errorHandler } = require('../middleware/errorHandler');
  const { supabaseAdmin, supabaseRaw } = require('../middleware/orgContext');

  const SCHED = 'dddddddd-4444-4444-8444-dddddddddddd';
  const OWNER = 'eeeeeeee-5555-4555-8555-eeeeeeeeeeee';
  const PAY = 'ffffffff-6666-4666-8666-ffffffffffff';
  const OTHER_ORG = 'abababab-7777-4777-8777-abababababab';
  const REF = `REINST-${SCHED}-1750000000000`;
  const KEY = 'sk_live_throwaway_' + crypto.randomBytes(12).toString('hex');
  const TEST_KEY = 'sk_test_throwaway_' + crypto.randomBytes(12).toString('hex');
  const BUYER_EMAIL = 'buyer-27@example.test';

  const refund = (over = {}) => ({
    event: 'refund.processed',
    data: {
      status: 'processed', transaction_reference: REF, refund_reference: 'RF-1001', amount: 20000000, currency: 'NGN',
      domain: 'live', customer: { first_name: 'Ada', last_name: 'Buyer', email: BUYER_EMAIL }, ...over,
    },
  });
  const dispute = (type, over = {}) => ({
    event: type,
    data: {
      id: 358950, refund_amount: 50000000, currency: 'NGN', status: 'awaiting-merchant-feedback', resolution: null, domain: 'live',
      transaction: { reference: REF, amount: 50000000 }, customer: { email: BUYER_EMAIL }, bin: '408408', last4: '4081',
      dueAt: '2027-01-05T22:30:00.000Z', ...over,
    },
  });
  const world = () => ({
    re_installment_schedule: [{ id: SCHED, organization_id: ORG, plan_id: 'plan-r', amount_due: 500000, status: 'paid', re_installment_plans: { reservation_id: 'res-r' } }],
    re_payments: [{ id: PAY, organization_id: ORG, schedule_id: SCHED, amount: 500000, method: 'paystack', paystack_reference: REF, voided_at: null, provider_status: null }],
    teams: [{ id: ORG, owner_id: OWNER }],
    re_tasks: [],
    re_audit_log: [],
    re_org_settings: [],
    re_payment_provider_events: [],
  });

  // A stand-in for re_record_provider_event (migrations/127). The SQL — the
  // status rules, the one-row-per-key, the payment lock — is proven against
  // Postgres in schema.test.js; this only has to answer the way it does.
  const rpcModel = (store, calls, { missing = false } = {}) => async (name, args) => {
    calls.push({ name, args });
    if (missing || name !== 're_record_provider_event') return { data: null, error: { code: 'PGRST202', message: 'Could not find the function public.' + name } };
    const payment = args.p_payment_id ? store.re_payments.find((p) => p.id === args.p_payment_id) : null;
    const dup = store.re_payment_provider_events.find((e) => e.organization_id === args.p_org_id && e.event_key === args.p_event_key);
    if (dup) return { data: { inserted: false, event_id: dup.id, payment_id: args.p_payment_id, provider_status: payment ? payment.provider_status : null, previous_status: payment ? payment.provider_status : null }, error: null };
    const row = { id: 'ev-' + (store.re_payment_provider_events.length + 1), organization_id: args.p_org_id, event_key: args.p_event_key, event_type: args.p_event_type, payment_id: args.p_payment_id };
    store.re_payment_provider_events.push(row);
    let status = null; let prev = null;
    if (payment) {
      prev = payment.provider_status;
      status = args.p_event_type === 'refund.processed' ? (Number(args.p_amount) >= Number(payment.amount) ? 'refunded' : 'partially_refunded') : 'disputed';
      payment.provider_status = status;
    }
    return { data: { inserted: true, event_id: row.id, payment_id: args.p_payment_id, provider_status: status, previous_status: prev }, error: null };
  };

  const listen = (app) => new Promise((r) => { const sv = app.listen(0, '127.0.0.1', () => r(sv)); });
  const close = async (sv) => { sv.closeAllConnections(); await new Promise((r) => sv.close(r)); };
  const settle = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r)); };

  const withHook = async (store, fn, { missing = false, production = false, key = KEY, router = null } = {}) => {
    const calls = []; const feed = [];
    const saved = { key: env.paystack.secretKey, nodeEnv: env.nodeEnv, report: clientErrors.reportServerError, warn: console.warn, error: console.error, info: console.info, fetch: global.fetch };
    const hadRpc = Object.prototype.hasOwnProperty.call(supabaseAdmin, 'rpc');
    const savedRpc = supabaseAdmin.rpc;
    env.paystack.secretKey = key;
    if (production) env.nodeEnv = 'production';
    clientErrors.reportServerError = async (args) => { feed.push(args); return { recorded: true }; };
    supabaseAdmin.rpc = rpcModel(store, calls, { missing });
    global.fetch = async () => { throw new Error('network disabled in this test'); };
    console.warn = () => {}; console.error = () => {}; console.info = () => {};
    const app = express();
    app.use('/api/webhooks', express.raw({ type: '*/*' }), router || require('../routes/webhooks'));
    const server = await listen(app);
    const send = (event, { signWith = key } = {}) => new Promise((resolve, reject) => {
      const raw = Buffer.from(JSON.stringify(event));
      const sig = crypto.createHmac('sha512', signWith).update(raw).digest('hex');
      const r = http.request({ host: '127.0.0.1', port: server.address().port, path: '/api/webhooks/paystack', method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': raw.length, 'x-paystack-signature': sig } }, (res) => {
        let text = '';
        res.on('data', (c) => { text += c; });
        res.on('end', () => resolve({ status: res.statusCode, body: text ? JSON.parse(text) : null }));
      });
      r.on('error', reject);
      r.end(raw);
    });
    try {
      return await withFakeStore(store, () => fn({ send, calls, feed }));
    } finally {
      await close(server);
      env.paystack.secretKey = saved.key;
      env.nodeEnv = saved.nodeEnv;
      clientErrors.reportServerError = saved.report;
      global.fetch = saved.fetch;
      if (hadRpc) supabaseAdmin.rpc = savedRpc; else delete supabaseAdmin.rpc;
      console.warn = saved.warn; console.error = saved.error; console.info = saved.info;
    }
  };

  // ── What is read from an event ──
  test('a refund event is read by its refund reference, in naira from kobo, and nothing about the customer is kept', () => {
    const d = paystackEvents.describeEvent(refund());
    assert.deepStrictEqual([d.kind, d.eventType, d.reference, d.amount, d.currency, d.eventKey], ['refund', 'refund.processed', REF, 200000, 'NGN', 'refund:RF-1001']);
    assert.ok(!JSON.stringify(d).includes(BUYER_EMAIL) && !JSON.stringify(d).includes('Ada'), 'no customer data');
    // Without a refund id, the reference and the amount identify it.
    const noId = paystackEvents.describeEvent(refund({ refund_reference: null }));
    assert.strictEqual(noId.eventKey, `refund:${REF}:20000000`);
  });

  test('a dispute event is read from data.transaction; each stage is its own event; card details and the customer are not kept', () => {
    const c = paystackEvents.describeEvent(dispute('charge.dispute.create'));
    const r = paystackEvents.describeEvent(dispute('charge.dispute.resolve', { status: 'resolved', resolution: 'merchant-accepted' }));
    assert.deepStrictEqual([c.kind, c.reference, c.amount, c.disputeId, c.dueAt], ['dispute', REF, 500000, '358950', '2027-01-05T22:30:00.000Z']);
    assert.notStrictEqual(c.eventKey, r.eventKey);
    assert.ok(!/408408|4081|buyer-27/.test(JSON.stringify(c)));
    // The refund amount falls back to the transaction's own when absent.
    assert.strictEqual(paystackEvents.describeEvent(dispute('charge.dispute.create', { refund_amount: undefined })).amount, 500000);
  });

  test('only refund.processed and charge.dispute.* are handled; an event with no reference, or a malformed amount, is not guessed at', () => {
    assert.strictEqual(paystackEvents.describeEvent({ event: 'charge.success', data: { reference: REF } }), null);
    assert.strictEqual(paystackEvents.describeEvent({ event: 'refund.pending', data: { transaction_reference: REF } }), null);
    assert.strictEqual(paystackEvents.describeEvent(refund({ transaction_reference: '' })), null);
    assert.strictEqual(paystackEvents.describeEvent(refund({ amount: '12.5' })).amount, null);
    assert.strictEqual(paystackEvents.describeEvent(refund({ amount: -100 })).amount, null);
  });

  test('the owner task says what Paystack reported, that Archta changed nothing, and how to void if the money left', () => {
    const t = paystackEvents.taskFor(paystackEvents.describeEvent(refund()), { paymentId: PAY });
    assert.ok(t.title.includes(REF) && t.title.includes('₦200,000.00') && t.title.includes('RF-1001'), t.title);
    assert.ok(/has not changed anything/.test(t.notes) && /void the payment/.test(t.notes), t.notes);
    const none = paystackEvents.taskFor(paystackEvents.describeEvent(refund()), { paymentId: null });
    assert.ok(/no recorded payment/.test(none.notes) && !/void the payment/.test(none.notes));
    const opened = paystackEvents.taskFor(paystackEvents.describeEvent(dispute('charge.dispute.create')), { paymentId: PAY });
    // 22:30 UTC on 5 Jan is 23:30 on 5 Jan in Lagos: the date to respond by is Lagos's.
    assert.strictEqual(opened.dueDate, '2027-01-05');
    assert.ok(/Respond in your Paystack dashboard by 2027-01-05/.test(opened.notes));
    const lost = paystackEvents.taskFor(paystackEvents.describeEvent(dispute('charge.dispute.resolve', { status: 'resolved', resolution: 'merchant-accepted' })), { paymentId: PAY });
    const won = paystackEvents.taskFor(paystackEvents.describeEvent(dispute('charge.dispute.resolve', { status: 'resolved', resolution: 'declined' })), { paymentId: PAY });
    assert.ok(/dispute lost/.test(lost.title) && /void the payment/.test(lost.notes));
    assert.ok(/dispute won/.test(won.title) && !/void the payment/.test(won.notes));
  });

  test('the service never voids, edits or deletes a payment — no update, delete or void call in its code', () => {
    const code = fs.readFileSync(require.resolve('../services/paystackEventService'), 'utf8').replace(/\/\/.*$/gm, '');
    assert.ok(!/\.update\(|\.delete\(|\.upsert\(|voidPayment|voidDownstreamEffects/.test(code));
  });

  // ── Through the real route ──
  await testAsync('a refund for a recorded payment: 200, the event recorded and the payment flagged, one owner task linked to the reservation, one audit entry — and the payment is not voided', async () => {
    const store = world();
    await withHook(store, async ({ send, calls }) => {
      const r = await send(refund());
      assert.strictEqual(r.status, 200);
      const call = calls.find((c) => c.name === 're_record_provider_event');
      assert.ok(call, 'the event was recorded');
      assert.deepStrictEqual([call.args.p_org_id, call.args.p_reservation_id, call.args.p_payment_id, call.args.p_amount, call.args.p_event_key],
        [ORG, 'res-r', PAY, 200000, 'refund:RF-1001']);
      assert.strictEqual(store.re_payments[0].provider_status, 'partially_refunded');
      assert.deepStrictEqual([store.re_payments[0].voided_at, store.re_payments[0].amount], [null, 500000]);
      assert.strictEqual(store.re_tasks.length, 1);
      const task = store.re_tasks[0];
      assert.deepStrictEqual([task.organization_id, task.assigned_to, task.related_reservation_id, task.source], [ORG, OWNER, 'res-r', 'ai']);
      const audits = store.re_audit_log.filter((e) => e.action === 'webhook.paystack_refund');
      assert.strictEqual(audits.length, 1);
      assert.ok(!JSON.stringify(audits[0]).includes(BUYER_EMAIL) && !JSON.stringify(task).includes(BUYER_EMAIL), 'no customer data copied');
    });
  });

  await testAsync('the same refund delivered again: 200, no second task, no second audit entry', async () => {
    const store = world();
    await withHook(store, async ({ send }) => {
      assert.strictEqual((await send(refund())).status, 200);
      assert.strictEqual((await send(refund())).status, 200);
      assert.strictEqual(store.re_payment_provider_events.length, 1);
      assert.strictEqual(store.re_tasks.length, 1);
      assert.strictEqual(store.re_audit_log.filter((e) => e.action === 'webhook.paystack_refund').length, 1);
    });
  });

  await testAsync('if filing the task fails, Paystack is asked to deliver again (500); the redelivery files it, and the audit entry is written once', async () => {
    const store = world();
    await withHook(store, async ({ send }) => {
      const base = supabaseRaw.from;
      let failures = 1;
      supabaseRaw.from = (t) => {
        const b = base(t);
        if (t === 're_tasks' && failures > 0) b.insert = () => { failures -= 1; return Promise.resolve({ data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } }); };
        return b;
      };
      try {
        assert.strictEqual((await send(refund())).status, 500);
        assert.strictEqual(store.re_tasks.length, 0);
        assert.strictEqual((await send(refund())).status, 200);
      } finally { supabaseRaw.from = base; }
      assert.strictEqual(store.re_tasks.length, 1);
      assert.strictEqual(store.re_audit_log.filter((e) => e.action === 'webhook.paystack_refund').length, 1);
    });
  });

  await testAsync('a dispute: the payment is flagged disputed and the task is due the day Paystack wants a response, assigned to the owner', async () => {
    const store = world();
    await withHook(store, async ({ send }) => {
      assert.strictEqual((await send(dispute('charge.dispute.create'))).status, 200);
      assert.strictEqual(store.re_payments[0].provider_status, 'disputed');
      assert.strictEqual(store.re_payments[0].voided_at, null);
      assert.deepStrictEqual([store.re_tasks[0].due_date, store.re_tasks[0].assigned_to], ['2027-01-05', OWNER]);
      assert.ok(store.re_audit_log.some((e) => e.action === 'webhook.paystack_dispute'));
    });
  });

  await testAsync('a solo workspace (no teams row) assigns the task to the workspace\'s own user id', async () => {
    const store = world();
    store.teams = [];
    await withHook(store, async ({ send }) => {
      assert.strictEqual((await send(refund())).status, 200);
      assert.strictEqual(store.re_tasks[0].assigned_to, ORG);
    });
  });

  await testAsync('a refund on a reference that is not ours is acknowledged and nothing is written; an unknown installment goes to the admin feed', async () => {
    const store = world();
    await withHook(store, async ({ send, calls, feed }) => {
      assert.strictEqual((await send(refund({ transaction_reference: 'T685312322670591' }))).status, 200);
      assert.strictEqual(calls.length, 0);
      const ghost = `REINST-${'12345678-1234-4234-8234-123456789012'}-1`;
      assert.strictEqual((await send(refund({ transaction_reference: ghost }))).status, 200);
      await settle();
      assert.strictEqual(calls.length, 0);
      assert.strictEqual(store.re_tasks.length, 0);
      assert.strictEqual(feed.length, 1);
      assert.ok(/refund or dispute for an installment that does not exist/.test(feed[0].err.message));
    });
  });

  await testAsync('a workspace\'s own key cannot report a refund on another workspace\'s payment: refused before anything is written', async () => {
    const store = world();
    await withHook(store, async ({ calls }) => {
      const out = await paystackEvents.handleProviderEvent(refund(), { verified: true, matchedOrgId: OTHER_ORG });
      assert.deepStrictEqual([out.owned, out.outcome], [true, 'org_mismatch']);
      assert.strictEqual(calls.length, 0);
      assert.strictEqual(store.re_tasks.length, 0);
      // The platform key (matchedOrgId null) and the workspace's own key are accepted.
      assert.strictEqual((await paystackEvents.handleProviderEvent(refund(), { verified: true, matchedOrgId: ORG })).outcome, 'recorded');
    });
  });

  await testAsync('before migration 127: the owner task and the audit entry are still written (once), and nothing else', async () => {
    const store = world();
    await withHook(store, async ({ send }) => {
      assert.strictEqual((await send(refund())).status, 200);
      assert.strictEqual((await send(refund())).status, 200);
      assert.strictEqual(store.re_tasks.length, 1);
      assert.strictEqual(store.re_audit_log.filter((e) => e.action === 'webhook.paystack_refund').length, 1);
      assert.strictEqual(store.re_payments[0].provider_status, null);
    }, { missing: true });
  });

  // ── Test mode (C3-L1) ──
  await testAsync('production: a test-mode event (data.domain "test") is acknowledged and acted on in no way — not even a charge.success', async () => {
    const store = world();
    await withHook(store, async ({ send, calls, feed }) => {
      const charge = { event: 'charge.success', data: { domain: 'test', reference: `REINST-${SCHED}-1760000000000`, amount: 50000000, currency: 'NGN' } };
      assert.strictEqual((await send(charge)).status, 200);
      assert.strictEqual((await send(refund({ domain: 'test' }))).status, 200);
      await settle();
      assert.strictEqual(calls.length, 0);
      assert.strictEqual(store.re_payments.length, 1, 'no payment recorded');
      assert.strictEqual(store.re_tasks.length, 0);
      assert.ok(feed.length >= 1 && /test-mode event/.test(feed[0].err.message));
    }, { production: true });
  });

  await testAsync('mutation: without the test-mode guard, the same test-mode charge would be recorded — so the test above can fail', async () => {
    const { loadMutant: mutant } = require('./prepilotB.logic');
    const paymentEvents = require('../services/paymentEvents');
    const realOnPayment = paymentEvents.onPaymentRecorded;
    paymentEvents.onPaymentRecorded = async () => ({ stubbed: true }); // the mutant binds this at load
    let router;
    try { router = mutant('../routes/webhooks', 'if (paystackEvents.refuseTestModeEvent(event)) {', 'if (false) {'); }
    finally { paymentEvents.onPaymentRecorded = realOnPayment; }
    const store = world();
    await withHook(store, async ({ send, calls }) => {
      const charge = { event: 'charge.success', data: { domain: 'test', reference: `REINST-${SCHED}-1760000000001`, amount: 50000000, currency: 'NGN' } };
      await send(charge);
      await settle();
      assert.ok(calls.some((c) => c.name === 're_record_paystack_payment') || store.re_payments.length > 1, 'the mutant tried to record it');
    }, { production: true, router });
  });

  await testAsync('outside production (staging), test-mode events and test keys keep working', async () => {
    const store = world();
    await withHook(store, async ({ send }) => {
      assert.strictEqual((await send(refund({ domain: 'test' }))).status, 200);
      assert.strictEqual(store.re_tasks.length, 1);
    }, { key: TEST_KEY });
  });

  await testAsync('production: a TEST platform key is left out of the signature check (401) and refused for payments (503 PAYSTACK_TEST_KEY); a live key is not', async () => {
    const store = world();
    await withHook(store, async ({ send }) => {
      assert.strictEqual((await send(refund())).status, 401);
      const e = await paystack.resolvePaystackSecretKey(ORG).then(() => null, (err) => err);
      assert.deepStrictEqual([e && e.statusCode, e && e.code], [503, 'PAYSTACK_TEST_KEY']);
      assert.strictEqual(paystack.staffPaymentLinkFailure(e).status, 503);
      assert.deepStrictEqual(await reconciliation.runScheduledForOrg(ORG), { skipped: true, filed: 0 });
      env.paystack.secretKey = KEY;
      assert.strictEqual(await paystack.resolvePaystackSecretKey(ORG), KEY);
    }, { production: true, key: TEST_KEY });
  });

  await testAsync('production: a workspace\'s own saved TEST key is refused for payments, never replaced by the platform key', async () => {
    const savedEnc = env.credentials.encryptionKey;
    env.credentials.encryptionKey = crypto.randomBytes(32).toString('hex');
    try {
      const store = world();
      store.re_org_settings = [{ organization_id: ORG, paystack_secret_key_encrypted: credentials.encrypt(TEST_KEY) }];
      await withHook(store, async () => {
        const e = await paystack.resolvePaystackSecretKey(ORG).then(() => null, (err) => err);
        assert.deepStrictEqual([e && e.code, /This workspace's Paystack key is a TEST key/.test(e && e.message)], ['PAYSTACK_TEST_KEY', true]);
      }, { production: true });
    } finally { env.credentials.encryptionKey = savedEnc; }
  });

  await testAsync('production: Settings refuses to save a test secret or public key (400 PAYSTACK_TEST_KEY, nothing saved), and the key test says why without calling Paystack', async () => {
    const store = world();
    await withHook(store, async () => {
      let fetched = 0;
      global.fetch = async () => { fetched += 1; throw new Error('network disabled in this test'); };
      const app = express();
      app.use(express.json());
      app.use((req, res, next) => { Object.assign(req, { orgId: ORG, userId: OWNER, orgRole: 'owner', user: { id: OWNER, email: 'owner@example.test' } }); next(); });
      app.use('/s', require('../routes/settings'));
      app.use(errorHandler);
      const sv = await listen(app);
      const base = 'http://127.0.0.1:' + sv.address().port + '/s';
      const call = (method, path, body) => new Promise((resolve, reject) => {
        const raw = Buffer.from(JSON.stringify(body));
        const r = http.request(base + path, { method, headers: { 'content-type': 'application/json', 'content-length': raw.length } }, (res) => {
          let text = ''; res.on('data', (c) => { text += c; }); res.on('end', () => resolve({ status: res.statusCode, body: text ? JSON.parse(text) : null }));
        });
        r.on('error', reject); r.end(raw);
      });
      try {
        const secret = await call('PUT', '/paystack', { paystack_secret_key: TEST_KEY });
        assert.deepStrictEqual([secret.status, secret.body.code], [400, 'PAYSTACK_TEST_KEY']);
        const pub = await call('PUT', '/paystack', { paystack_public_key: 'pk_test_abc123' });
        assert.deepStrictEqual([pub.status, pub.body.code], [400, 'PAYSTACK_TEST_KEY']);
        assert.strictEqual(store.re_org_settings.length, 0, 'nothing saved');
        const tested = await call('POST', '/paystack/test', { secret_key: TEST_KEY });
        assert.deepStrictEqual([tested.status, tested.body.valid, /TEST key/.test(tested.body.reason)], [200, false, true]);
        assert.strictEqual(fetched, 0, 'Paystack was not called');
      } finally { await close(sv); }
    }, { production: true });
  });
}

// ── Found in Batch C: an overpayment counts once (migrations/128) ───────────
async function runOverpaymentOnceTests({ assert, test, testAsync, section, withFakeStore }) {
  section('Pre-pilot C — an overpayment counts once (found while testing; migrations/128)');
  const paystack = require('../services/paystackService');
  const { supabaseAdmin } = require('../middleware/orgContext');
  const quietly = async (fn) => { const w = console.warn; console.warn = () => {}; try { return await fn(); } finally { console.warn = w; } };

  test('the excess is what this payment adds above the amount due — never the earlier excess again', () => {
    const x = paystack.excessKoboOf;
    assert.strictEqual(x(0, 60000000, 50000000), 10000000, '₦600k on ₦500k: ₦100k over');
    assert.strictEqual(x(60000000, 10000000, 50000000), 10000000, 'a further ₦100k on an installment already over: ₦100k, not ₦200k');
    assert.strictEqual(x(50000000, 1, 50000000), 1, 'one kobo onto an exactly covered installment is one kobo over');
    assert.strictEqual(x(30000000, 30000000, 50000000), 10000000, 'while being covered, as before');
    assert.strictEqual(x(0, 30000000, 50000000), 0);
    // However payments arrive, the overpayments sum to what was paid above the amount due.
    const amounts = [12000000, 10000000, 8000000, 15000000, 30000000, 5000000];
    for (const order of [amounts, [...amounts].reverse(), [30000000, 5000000, 12000000, 15000000, 10000000, 8000000]]) {
      let prior = 0; let over = 0;
      for (const a of order) { over += x(prior, a, 50000000); prior += a; }
      assert.strictEqual(over, prior - 50000000, order.join(','));
    }
  });

  test('MUTATION: the old formula (prior + amount - due) counts the earlier excess twice — so the test above can fail', () => {
    const old = require('./prepilotB.logic').loadMutant('../services/paystackService',
      'return Math.max(0, amountKobo - Math.max(0, dueKobo - priorKobo));',
      'return priorKobo + amountKobo - dueKobo;');
    assert.strictEqual(old.excessKoboOf(60000000, 10000000, 50000000), 20000000);
  });

  await testAsync('before migration 104 the webhook path uses the same rule: ₦100k onto an installment already ₦100k over records ₦100k', async () => {
    const SCHED = '99999999-8888-4888-8888-999999999999';
    const store = {
      re_installment_schedule: [{ id: SCHED, organization_id: ORG, plan_id: 'plan-o', amount_due: 500000, status: 'paid' }],
      re_payments: [{ id: 'p-first', organization_id: ORG, schedule_id: SCHED, amount: 600000, overpayment: 100000, voided_at: null, method: 'bank_transfer' }],
      re_org_settings: [],
    };
    const had = Object.prototype.hasOwnProperty.call(supabaseAdmin, 'rpc');
    const saved = supabaseAdmin.rpc;
    supabaseAdmin.rpc = async (name) => ({ data: null, error: { code: 'PGRST202', message: 'Could not find the function public.' + name } });
    try {
      const out = await withFakeStore(store, () => quietly(() => paystack.settlePaystackCharge({
        event: 'charge.success', data: { reference: `REINST-${SCHED}-1770000000000`, amount: 10000000, currency: 'NGN' },
      }, null)));
      assert.strictEqual(out.inserted, true);
      assert.strictEqual(out.overpayment, 100000);
      assert.strictEqual(store.re_payments.find((p) => p.paystack_reference === `REINST-${SCHED}-1770000000000`).overpayment, 100000);
    } finally { if (had) supabaseAdmin.rpc = saved; else delete supabaseAdmin.rpc; }
  });
}

// ── L12 (C1-L12): opening a legal case files a task with a drafted message ──
// Ruled: "legal-case opening becomes a task with a drafted message. No automatic
// WhatsApp, no in-request rendering." Every test stands in for queueDemandLetter or
// storeDemandLetter, so nothing renders, uploads, or reaches a real database.
async function runLegalCaseOpeningTests({ assert, test, testAsync, section, withFakeStore }) {
  section('Pre-pilot C L12 — opening a legal case: a task with a drafted message, nothing sent, letter prepared after the response (C1-L12)');
  const fs = require('fs');
  const express = require('express');
  const legal = require('../services/legalCaseService');
  const notify = require('../services/notificationService');
  const { lagosToday } = require('../services/overdueService');
  const { canAccess, BRANCH_MANAGER_TOGGLES } = require('../services/permissions');
  const { errorHandler } = require('../middleware/errorHandler');
  const { supabaseRaw } = require('../middleware/orgContext');
  const quietly = async (fn) => { const w = console.warn; console.warn = () => {}; try { return await fn(); } finally { console.warn = w; } };
  const settle = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r)); };
  const OTHER = 'dddddddd-4444-4444-8444-444444444444';
  const RES = 'res-legal-1';
  const world = () => ({
    re_reservations: [
      { id: RES, organization_id: ORG, customer_id: 'cust-1', re_units: null },
      { id: 'res-other', organization_id: OTHER, customer_id: 'cust-9', re_units: null },
    ],
    re_customers: [{ id: 'cust-1', organization_id: ORG, full_name: 'Tunde Okafor', phone: '08031234567' }],
    re_legal_cases: [{ id: 'case-other-org', organization_id: OTHER, reservation_id: 'res-other', customer_id: 'cust-9', status: 'active' }],
    re_tasks: [], re_documents: [], re_audit_log: [], re_notifications: [],
  });
  const req = { orgId: ORG, userId: 'user-owner', orgRole: 'owner', user: { id: 'user-owner', email: 'owner@example.test' } };

  // Stand-ins: the queue (records, renders nothing), the render, and every send.
  const withStubs = async (fn, target = legal) => {
    const saved = { q: target.queueDemandLetter, st: target.storeDemandLetter, wa: notify.sendWhatsApp, sms: notify.sendSms, em: notify.sendEmail };
    const calls = { queued: [], rendered: 0, sent: [] };
    target.queueDemandLetter = (...a) => { calls.queued.push(a); return Promise.resolve(null); };
    target.storeDemandLetter = async () => { calls.rendered++; return { id: 'doc-x' }; };
    notify.sendWhatsApp = async (a) => { calls.sent.push(['whatsapp', a]); return { status: 'sent' }; };
    notify.sendSms = async (a) => { calls.sent.push(['sms', a]); return { status: 'sent' }; };
    notify.sendEmail = async (a) => { calls.sent.push(['email', a]); return { status: 'sent' }; };
    try { return await fn(calls); } finally {
      target.queueDemandLetter = saved.q; target.storeDemandLetter = saved.st;
      notify.sendWhatsApp = saved.wa; notify.sendSms = saved.sms; notify.sendEmail = saved.em;
    }
  };

  test('source guard: the service no longer requires notificationService, and opening never renders in the request', () => {
    const src = fs.readFileSync(require.resolve('../services/legalCaseService'), 'utf8');
    assert.ok(!/require\(['"]\.\/notificationService['"]\)/.test(src), 'legalCaseService must not require notificationService');
    const open = src.slice(src.indexOf('async function openCase('), src.indexOf('async function requestDemandLetter('));
    assert.ok(open.length > 200, 'openCase found');
    assert.ok(!/sendWhatsApp|sendSms|sendEmail/.test(open), 'openCase sends nothing');
    assert.ok(!/storeDemandLetter\(|renderHtmlToPdf\(/.test(open), 'openCase does not render');
    assert.ok(/module\.exports\.queueDemandLetter\(/.test(open), 'openCase queues the letter');
  });

  test('who may open a case or ask for its letter is unchanged: the owner only (legal.manage); directors read', () => {
    assert.ok(canAccess('owner', 'legal.manage'));
    for (const role of ['sales_director', 'sales_rep', 'collections', 'documentation']) assert.strictEqual(canAccess(role, 'legal.manage'), false, role);
    const all = Object.fromEntries(Object.keys(BRANCH_MANAGER_TOGGLES).map((k) => [k, true]));
    assert.strictEqual(canAccess('branch_manager', 'legal.manage', all), false);
    assert.ok(canAccess('sales_director', 'legal.read'));
  });

  await testAsync('opening a case sends the buyer nothing, renders nothing in the request, queues the letter once, and files one task with the drafted message', async () => {
    const store = world();
    await withStubs((calls) => withFakeStore(store, async () => {
      const out = await legal.openCase(req, { customerId: 'cust-1', reservationId: RES, lawyerName: 'A. Lawyer' });
      assert.strictEqual(calls.sent.length, 0, 'no WhatsApp, SMS or email');
      assert.strictEqual(store.re_notifications.length, 0, 'not even a skipped send is logged');
      assert.strictEqual(calls.rendered, 0, 'no render in the request');
      assert.strictEqual(store.re_documents.length, 0);
      assert.strictEqual(calls.queued.length, 1);
      assert.deepStrictEqual(calls.queued[0], [ORG, RES, out.id]);
      assert.strictEqual(out.demand_letter, null);
      assert.strictEqual(out.demand_letter_status, 'queued');
      assert.strictEqual(store.re_legal_cases.filter((c) => c.organization_id === ORG).length, 1);
      assert.strictEqual(store.re_tasks.length, 1);
      const t = store.re_tasks[0];
      assert.strictEqual(out.task_id, t.id);
      assert.strictEqual(t.organization_id, ORG);
      assert.strictEqual(t.assigned_to, 'user-owner', 'the person who opened it');
      assert.strictEqual(t.related_reservation_id, RES);
      assert.strictEqual(t.source, 'ai');
      assert.strictEqual(t.due_date, lagosToday());
      assert.ok(t.title.includes('Tunde Okafor') && t.title.includes(String(out.id).slice(0, 8)), t.title);
      assert.ok(/Nothing has been sent to the buyer/.test(t.notes), t.notes);
      assert.ok(t.notes.includes(legal.draftLegalNotice('Tunde Okafor')), 'the drafted message is in the task');
      assert.ok(/Dear Tunde Okafor, your account has been escalated to legal recovery/.test(t.notes));
      const a = store.re_audit_log.find((e) => e.action === 'legal.case_opened');
      assert.ok(a, 'audited');
      assert.strictEqual(a.metadata.buyer_messaged, false);
      assert.strictEqual(a.metadata.demand_letter, 'queued');
    }));
  });

  await testAsync('a task that cannot be filed never fails the case (a title clash, or a store that throws)', async () => {
    // A clash on the open-task title index (23505): learn the title from a first run, seed it, open again.
    const probe = world();
    let title = null;
    await withStubs(() => withFakeStore(probe, async () => {
      await legal.openCase(req, { customerId: 'cust-1', reservationId: RES });
      title = probe.re_tasks[0].title;
    }));
    let store = world();
    store.re_tasks.push({ id: 'task-existing', organization_id: ORG, title, status: 'open', source: 'ai' });
    await withStubs((calls) => withFakeStore(store, async () => {
      const out = await quietly(() => legal.openCase(req, { customerId: 'cust-1', reservationId: RES }));
      assert.ok(out.id, 'the case was opened');
      assert.strictEqual(out.task_id, null);
      assert.strictEqual(store.re_tasks.length, 1, 'only the task that was already there');
      assert.strictEqual(calls.queued.length, 1, 'the letter is still queued');
      assert.strictEqual(calls.sent.length, 0);
    }, { re_tasks: [['organization_id', 'title']] }));
    // A store that throws on re_tasks.
    store = world();
    await withStubs((calls) => withFakeStore(store, async () => {
      const fake = supabaseRaw.from;
      supabaseRaw.from = (t) => { if (t === 're_tasks') throw new Error('tasks unavailable'); return fake(t); };
      try {
        const out = await quietly(() => legal.openCase(req, { customerId: 'cust-1', reservationId: RES }));
        assert.ok(out.id, 'the case was opened');
        assert.strictEqual(out.task_id, null);
        assert.strictEqual(calls.queued.length, 1, 'the letter is still queued');
        assert.strictEqual(calls.sent.length, 0);
      } finally { supabaseRaw.from = fake; }
    }));
  });

  await testAsync('the background job runs after the caller returns; it audits a letter generated, or one that failed, and never rejects', async () => {
    const store = world();
    const CASE_ID = 'eeeeeeee-5555-4555-8555-555555555555';
    await withFakeStore(store, async () => {
      const savedStore = legal.storeDemandLetter;
      try {
        let rendered = 0;
        legal.storeDemandLetter = async (orgId, reservationId) => { rendered++; assert.strictEqual(orgId, ORG); assert.strictEqual(reservationId, RES); return { id: 'doc-ok' }; };
        const p = legal.queueDemandLetter(ORG, RES, CASE_ID);
        assert.strictEqual(rendered, 0, 'not in the same tick as the request');
        assert.deepStrictEqual(await p, { id: 'doc-ok' });
        assert.strictEqual(rendered, 1);
        await settle();
        const ok = store.re_audit_log.find((e) => e.action === 'legal.demand_letter_generated');
        assert.ok(ok, 'success audited');
        assert.strictEqual(ok.entity_id, CASE_ID);
        assert.strictEqual(ok.metadata.document_id, 'doc-ok');

        legal.storeDemandLetter = async () => { throw new Error('chromium unavailable'); };
        const failed = await quietly(() => legal.queueDemandLetter(ORG, RES, CASE_ID));
        assert.strictEqual(failed, null, 'resolves, never rejects');
        await settle();
        const bad = store.re_audit_log.find((e) => e.action === 'legal.demand_letter_failed');
        assert.ok(bad, 'failure audited');
        assert.ok(/Generate demand letter/.test(bad.summary));
        assert.ok(!JSON.stringify(bad).includes('chromium'), 'the raw error is not stored');
      } finally { legal.storeDemandLetter = savedStore; }
    });
  });

  await testAsync('routes: POST / answers 201 queued; POST /:id/demand-letter is the owner\'s (202), 404 for another workspace\'s case, 403 for a director', async () => {
    const router = require('../routes/legalCases');
    const WHO = { owner: { userId: 'user-owner', role: 'owner' }, director: { userId: 'user-dir', role: 'sales_director' } };
    const app = express();
    app.use(express.json());
    app.use((r, res, next) => { const w = WHO[r.get('x-who')]; Object.assign(r, { orgId: ORG, userId: w.userId, orgRole: w.role, orgBranchPermissions: null, user: { id: w.userId, email: 'staff@example.test' } }); next(); });
    app.use('/l', router);
    app.use(errorHandler);
    const server = await new Promise((r) => { const sv = app.listen(0, '127.0.0.1', () => r(sv)); });
    const base = 'http://127.0.0.1:' + server.address().port + '/l';
    const call = (who, method, p, body) => fetch(base + p, { method, headers: { 'content-type': 'application/json', 'x-who': who }, body: body ? JSON.stringify(body) : undefined })
      .then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));
    const store = world();
    try {
      await withStubs((calls) => withFakeStore(store, async () => {
        let r = await call('director', 'POST', '/', { customer_id: 'cust-1', reservation_id: RES });
        assert.strictEqual(r.status, 403, 'a director cannot open a case');
        r = await call('owner', 'POST', '/', { customer_id: 'cust-1', reservation_id: RES });
        assert.strictEqual(r.status, 201);
        assert.strictEqual(r.body.demand_letter_status, 'queued');
        assert.ok(r.body.task_id);
        const caseId = r.body.id;
        assert.strictEqual(calls.queued.length, 1);
        r = await call('director', 'POST', '/' + caseId + '/demand-letter');
        assert.strictEqual(r.status, 403);
        r = await call('owner', 'POST', '/case-other-org/demand-letter');
        assert.strictEqual(r.status, 404, 'another workspace\'s case is not found');
        assert.strictEqual(calls.queued.length, 1, 'and nothing was queued for it');
        r = await call('owner', 'POST', '/' + caseId + '/demand-letter');
        assert.strictEqual(r.status, 202);
        assert.strictEqual(r.body.queued, true);
        assert.deepStrictEqual(calls.queued[1], [ORG, RES, caseId]);
        assert.strictEqual(calls.rendered, 0);
        assert.strictEqual(calls.sent.length, 0);
      }));
    } finally { server.closeAllConnections(); await new Promise((r) => server.close(r)); }
  });

  await testAsync('MUTATION: putting the automatic WhatsApp back into openCase is caught by the "sends nothing" check', async () => {
    const { loadMutant } = require('./prepilotB.logic');
    const mut = loadMutant('../services/legalCaseService',
      '  const task = await fileLegalNoticeTask(req, legalCase, customer);',
      "  await require('./notificationService').sendWhatsApp({ orgId: req.orgId, to: '08031234567', body: 'x', template: 'legal_case_opened', initiator: 'automated' });\n  const task = await fileLegalNoticeTask(req, legalCase, customer);");
    const store = world();
    await withStubs((calls) => withFakeStore(store, async () => {
      await mut.openCase(req, { customerId: 'cust-1', reservationId: RES });
      assert.strictEqual(calls.sent.length, 1, 'the mutant sends — so the check above would fail');
      assert.strictEqual(calls.queued.length, 1);
    }), mut);
  });

  await testAsync('MUTATION: rendering in the request again is caught by the "renders nothing" check', async () => {
    const { loadMutant } = require('./prepilotB.logic');
    const mut = loadMutant('../services/legalCaseService',
      '  module.exports.queueDemandLetter(req.orgId, reservationId, legalCase.id);',
      '  await module.exports.storeDemandLetter(req.orgId, reservationId);');
    const store = world();
    await withStubs((calls) => withFakeStore(store, async () => {
      await mut.openCase(req, { customerId: 'cust-1', reservationId: RES });
      assert.strictEqual(calls.rendered, 1, 'the mutant renders in the request');
    }), mut);
  });
}

module.exports = { run };
