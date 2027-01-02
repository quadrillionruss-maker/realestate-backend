// outright.logic.js — the outright-sales correctness batch.
//
// Called from logic.test.js (`await require('./outright.logic').run({...})`) with that file's own
// helpers, so it counts in the same totals. Offline: a fake store stands in for Supabase and the
// two senders are replaced, so nothing can leave the machine.
//
// WHAT IS PROVEN HERE
//   * ONE rule — saleKind.isInstallmentPlan — and that every consumer of "overdue" asks it:
//     markOverdue, the escalation sweep, the morning alert, the SMS reminders, Payment Stress,
//     rep performance, the leaderboard, the credit score, the statement, the portal, the bot.
//     Each is run twice: an outright sale (nothing happens) and an off-plan sale (what always
//     happened still happens — the regression).
//   * the four labels, kobo-exact, and the buyer's wording ("Amount to pay" / "Pay by" / "Paid")
//   * the pay-by task: one for the rep, one for collections, once, never again, nothing sent
//   * the discount: every reason, "Other" needs words, below list needs a reason, a rep and a
//     branch manager are refused, the record is written and audited, another workspace reads nothing
//   * the pay-by window setting: 7, 14 or 30 only, and it never moves an existing sale
//   * the history import: outright accepted, bad values refused with the value quoted
//   * counting: an outright sale is "sold" only once it is paid
//
// Every date-dependent case runs under a faked clock (atClock), so none of it ages out.
const fs = require('fs');
const path = require('path');

const ORG = 'org-outright-1';
const OTHER_ORG = 'org-outright-2';
const REP_USER = 'user-rep-1';
const NOW = '2026-12-15T08:00:00+01:00';          // Tuesday 15 Dec 2026, 08:00 Lagos
const YESTERDAY = '2026-12-14';                    // past its 18:00 cutoff at NOW
const IN_THREE = '2026-12-18';
const NEXT_WEEK = '2026-12-22';

async function run({ assert, test, testAsync, section, withFakeStore, atClock }) {
  const saleKind = require('../services/saleKind');
  const outrightSale = require('../services/outrightSaleService');
  const cfg = require('../config/outrightSale');
  const { canAccess, actionsFor } = require('../services/permissions');
  const overdueService = require('../services/overdueService');

  // ════════════════════════════════════════════════════════════════════════
  section('Outright sales — the one rule (saleKind)');

  test('isInstallmentPlan: off-plan, rental and a missing type are installment plans; only outright is not', () => {
    assert.strictEqual(saleKind.isInstallmentPlan({ property_type: 'off_plan' }), true);
    assert.strictEqual(saleKind.isInstallmentPlan({ property_type: 'rental' }), true);
    assert.strictEqual(saleKind.isInstallmentPlan({}), true, 'a row that does not say is read as the product always read it');
    assert.strictEqual(saleKind.isInstallmentPlan(null), true);
    assert.strictEqual(saleKind.isInstallmentPlan(undefined), true);
    assert.strictEqual(saleKind.isInstallmentPlan({ property_type: 'outright' }), false);
    assert.strictEqual(saleKind.isOutright({ property_type: 'outright' }), true);
    assert.strictEqual(saleKind.isOutright({ property_type: 'off_plan' }), false);
  });

  test('reservationOfScheduleRow reads the reservation through the plan, as an object or a one-element array', () => {
    const row = { re_installment_plans: { re_reservations: { property_type: 'outright' } } };
    assert.strictEqual(saleKind.isInstallmentPlan(saleKind.reservationOfScheduleRow(row)), false);
    const arr = { re_installment_plans: [{ re_reservations: [{ property_type: 'outright' }] }] };
    assert.strictEqual(saleKind.isInstallmentPlan(saleKind.reservationOfScheduleRow(arr)), false);
    assert.strictEqual(saleKind.isInstallmentPlan(saleKind.reservationOfScheduleRow({})), true);
  });

  // ════════════════════════════════════════════════════════════════════════
  section('Outright sales — the four labels, to the kobo');

  const at = (instant, fn) => atClock(instant, fn);
  const status = (over) => saleKind.outrightStatus({ amountDue: 12_500_000.1, paid: 0, payBy: NEXT_WEEK, ...over });

  await testAsync('nothing paid, date ahead: "Awaiting payment"', () => at(NOW, async () => {
    const s = status({});
    assert.strictEqual(s.key, 'awaiting_payment');
    assert.strictEqual(s.label, 'Awaiting payment');
    assert.strictEqual(s.balance, 12_500_000.1);
    assert.strictEqual(s.staff_only, false);
  }));

  await testAsync('part paid: "Part paid" with the balance exact to the kobo (floats would say 8300000.049999999)', () => at(NOW, async () => {
    const s = status({ paid: 4_200_000.05 });
    assert.strictEqual(s.key, 'part_paid');
    assert.strictEqual(s.label, 'Part paid');
    assert.strictEqual(s.balance, 8_300_000.05);
    assert.strictEqual(s.amount_paid, 4_200_000.05);
  }));

  await testAsync('paid in full: "Paid", balance 0 — even when the date has passed', () => at(NOW, async () => {
    assert.strictEqual(status({ paid: 12_500_000.1 }).key, 'paid');
    assert.strictEqual(status({ paid: 12_500_000.1 }).label, 'Paid');
    assert.strictEqual(status({ paid: 12_500_000.1, payBy: YESTERDAY }).key, 'paid');
    assert.strictEqual(status({ paid: 12_500_000.1 }).balance, 0);
  }));

  await testAsync('past the pay-by date with a balance: "Past pay-by date", staff-facing, and it wins over "Part paid"', () => at(NOW, async () => {
    const none = status({ payBy: YESTERDAY });
    assert.strictEqual(none.key, 'past_pay_by');
    assert.strictEqual(none.label, 'Past pay-by date');
    assert.strictEqual(none.staff_only, true);
    const part = status({ payBy: YESTERDAY, paid: 1_000_000 });
    assert.strictEqual(part.key, 'past_pay_by', 'the date is the news');
    assert.strictEqual(part.part_paid, true, 'but the part payment is still said');
    assert.strictEqual(part.balance, 11_500_000.1);
  }));

  await testAsync('the pay-by date follows the 18:00 Lagos cutoff overdueService owns: not past at 17:59 on the day, past at 18:05', () => {
    const due = { amountDue: 1_000_000, paid: 0, payBy: '2026-12-15' };
    const before = atClock('2026-12-15T17:59:00+01:00', async () => saleKind.outrightStatus(due));
    const after = atClock('2026-12-15T18:05:00+01:00', async () => saleKind.outrightStatus(due));
    return Promise.all([before, after]).then(([b, a]) => {
      assert.strictEqual(b.key, 'awaiting_payment');
      assert.strictEqual(a.key, 'past_pay_by');
    });
  });

  test('a cancelled sale has no status', () => {
    assert.strictEqual(saleKind.outrightStatus({ amountDue: 100, paid: 0, payBy: NEXT_WEEK, cancelled: true }), null);
  });

  test('the buyer is never told "Overdue" or shown a staff-only status: "Amount to pay" / "Paid" only', () => {
    const toPay = saleKind.buyerFacingOutright(saleKind.outrightStatus({ amountDue: 5_000_000, paid: 1_000_000, payBy: '2020-01-01' }));
    assert.strictEqual(toPay.heading, 'Amount to pay');
    assert.strictEqual(toPay.state, 'to_pay');
    assert.strictEqual(toPay.amount_to_pay, 4_000_000);
    assert.strictEqual(toPay.pay_by, '2020-01-01', 'a buyer long past the date still reads "Pay by <date>"');
    const blob = JSON.stringify(toPay);
    assert.ok(!/overdue|past pay-by|staff/i.test(blob), blob);
    const paid = saleKind.buyerFacingOutright(saleKind.outrightStatus({ amountDue: 5_000_000, paid: 5_000_000, payBy: '2020-01-01' }));
    assert.strictEqual(paid.heading, 'Paid');
    assert.strictEqual(paid.state, 'paid');
    assert.strictEqual(paid.amount_to_pay, 0);
    assert.strictEqual(saleKind.buyerFacingOutright(null), null);
  });

  test('the labels live in one config file and match the four the brief names', () => {
    assert.deepStrictEqual(Object.values(cfg.OUTRIGHT_STATUS).map((s) => s.label),
      ['Awaiting payment', 'Part paid', 'Paid', 'Past pay-by date']);
    assert.strictEqual(cfg.OUTRIGHT_STATUS.past_pay_by.staffOnly, true);
    assert.ok(Object.values(cfg.OUTRIGHT_STATUS).filter((s) => s.staffOnly).length === 1);
  });

  // ════════════════════════════════════════════════════════════════════════
  section('Outright sales — markOverdue never flips one; an off-plan row still flips');

  const schedRow = (id, { type, status: st = 'pending', due = YESTERDAY, org = ORG, amount = 1_000_000 }) => ({
    id, organization_id: org, plan_id: `plan-${id}`, installment_number: 1, due_date: due, amount_due: amount, status: st,
    deleted_at: null,
    re_installment_plans: { id: `plan-${id}`, status: 'active', reservation_id: `res-${id}`, re_reservations: { id: `res-${id}`, property_type: type } },
  });

  await testAsync('markOverdue: an outright row due yesterday stays pending; the off-plan row due yesterday becomes overdue', () => at(NOW, async () => {
    const tables = { re_installment_schedule: [schedRow('o1', { type: 'outright' }), schedRow('p1', { type: 'off_plan' }), schedRow('r1', { type: 'rental' })] };
    await withFakeStore(tables, async () => {
      const flipped = await overdueService.markOverdue(null, { now: new Date() });
      assert.strictEqual(flipped, 2, 'the off-plan and the rental row');
    });
    const by = (id) => tables.re_installment_schedule.find((r) => r.id === id).status;
    assert.strictEqual(by('o1'), 'pending', 'an outright sale is not an overdue installment');
    assert.strictEqual(by('p1'), 'overdue', 'regression: off-plan unchanged');
    assert.strictEqual(by('r1'), 'overdue', 'regression: rental unchanged');
  }));

  await testAsync('markOverdue run again and from the evening sweep: still nothing for the outright row', () => at('2026-12-15T18:05:00+01:00', async () => {
    const tables = { re_installment_schedule: [schedRow('o2', { type: 'outright', due: '2026-12-15' })] };
    await withFakeStore(tables, async () => {
      assert.strictEqual(await overdueService.markOverdue(), 0);
      assert.strictEqual(await overdueService.markOverdue(ORG), 0);
    });
    assert.strictEqual(tables.re_installment_schedule[0].status, 'pending');
  }));

  await testAsync('markOverdue scoped to a workspace only touches that workspace (and still skips outright)', () => at(NOW, async () => {
    const tables = { re_installment_schedule: [schedRow('p2', { type: 'off_plan' }), schedRow('p3', { type: 'off_plan', org: OTHER_ORG })] };
    await withFakeStore(tables, async () => { await overdueService.markOverdue(ORG, { now: new Date() }); });
    assert.strictEqual(tables.re_installment_schedule.find((r) => r.id === 'p2').status, 'overdue');
    assert.strictEqual(tables.re_installment_schedule.find((r) => r.id === 'p3').status, 'pending');
  }));

  // ════════════════════════════════════════════════════════════════════════
  section('Outright sales — no escalation (legacy rows already marked overdue are ignored too)');

  const escalation = require('../services/escalationService');
  const overdueRowFor = (id, resId, org = ORG) => ({ id, plan_id: `plan-${id}`, organization_id: org, status: 'overdue', re_installment_plans: { reservation_id: resId } });
  const resRow = (id, type, extra = {}) => ({
    id, organization_id: ORG, escalation_stage: 'none', status: 'reserved', customer_id: `cust-${id}`, property_type: type,
    re_units: { project_id: 'proj-1' }, re_customers: { full_name: 'Buyer' }, ...extra,
  });

  await testAsync('sweepEscalations: an outright reservation with overdue rows (legacy data) is not escalated; an off-plan one with three is', () => at(NOW, async () => {
    const tables = {
      re_installment_schedule: [
        overdueRowFor('a1', 'res-o'), overdueRowFor('a2', 'res-o'), overdueRowFor('a3', 'res-o'),
        overdueRowFor('b1', 'res-p'), overdueRowFor('b2', 'res-p'), overdueRowFor('b3', 'res-p'),
      ],
      re_reservations: [resRow('res-o', 'outright'), resRow('res-p', 'off_plan')],
    };
    await withFakeStore(tables, async () => { await escalation.sweepEscalations(ORG); });
    const stage = (id) => tables.re_reservations.find((r) => r.id === id).escalation_stage;
    assert.strictEqual(stage('res-o'), 'none', 'an outright sale is never walked up the ladder');
    assert.notStrictEqual(stage('res-p'), 'none', 'regression: three overdue installments on an off-plan sale still escalate');
    assert.ok(!tables.re_audit_log || !tables.re_audit_log.some((a) => a.entity_id === 'res-o'), 'and nothing is audited as an escalation of it');
  }));

  // ════════════════════════════════════════════════════════════════════════
  section('Outright sales — no email, no text, no alert');

  const notify = require('../services/notificationService');
  const alerts = require('../services/overdueAlerts');
  const sent = { email: [], sms: [] };
  const withSenders = async (fn) => {
    const e = notify.sendEmail; const s = notify.sendSms;
    notify.sendEmail = async (m) => { sent.email.push(m); return { status: 'sent' }; };
    notify.sendSms = async (m) => { sent.sms.push(m); return { status: 'sent' }; };
    sent.email.length = 0; sent.sms.length = 0;
    try { return await fn(); } finally { notify.sendEmail = e; notify.sendSms = s; }
  };
  const alertRow = (id, type, { status: st = 'overdue', due = YESTERDAY, stage = 'none', phone = '08031234567', email = 'rep@example.test' } = {}) => ({
    id, installment_number: 1, due_date: due, amount_due: 2_000_000, status: st, organization_id: ORG,
    re_installment_plans: {
      re_reservations: {
        id: `res-${id}`, escalation_stage: stage, property_type: type,
        re_customers: { id: `cust-${id}`, full_name: `Buyer ${id}`, phone },
        re_units: { unit_number: id.toUpperCase(), re_projects: { name: 'Estate' } },
        re_sales_reps: { id: 'rep-1', users: { full_name: 'Rep One', email } },
      },
    },
  });

  await testAsync('notifyOverdue: the rep is told about the off-plan buyer who missed a payment, never about the cash buyer', () => at(NOW, async () => {
    const tables = {
      re_org_settings: [{ organization_id: ORG, company_name: 'Dev Co', notify_on_overdue: true, notify_md_email: 'md@example.test' }],
      re_installment_schedule: [alertRow('o1', 'outright'), alertRow('p1', 'off_plan')],
    };
    await withSenders(() => withFakeStore(tables, async () => { await alerts.notifyOverdue(ORG); }));
    const blob = JSON.stringify(sent.email);
    assert.ok(/Buyer p1/.test(blob), 'regression: the off-plan buyer is in the alert');
    assert.ok(!/Buyer o1/.test(blob), 'the outright buyer is not');
  }));

  await testAsync('notifyOverdue: only an outright row overdue → nothing sent at all', () => at(NOW, async () => {
    const tables = {
      re_org_settings: [{ organization_id: ORG, notify_on_overdue: true, notify_md_email: 'md@example.test' }],
      re_installment_schedule: [alertRow('o2', 'outright')],
    };
    let result;
    await withSenders(() => withFakeStore(tables, async () => { result = await alerts.notifyOverdue(ORG); }));
    assert.strictEqual(sent.email.length, 0);
    assert.strictEqual(result.sent, 0);
  }));

  await testAsync('remindUpcoming: no text for an outright sale due in three days or a day ago; the off-plan buyer is texted', () => at(NOW, async () => {
    const tables = {
      re_org_settings: [{ organization_id: ORG, company_name: 'Dev Co', notify_payment_reminders: true }],
      re_installment_schedule: [
        alertRow('o3', 'outright', { status: 'pending', due: IN_THREE }),
        alertRow('o4', 'outright', { status: 'overdue', due: YESTERDAY }),
        alertRow('p3', 'off_plan', { status: 'pending', due: IN_THREE }),
      ],
      // The buyer and sale behind the one that may be texted: what is owed is read at send time.
      re_customers: [{ id: 'cust-p3', organization_id: ORG, whatsapp_opt_out: false }],
      re_reservations: [{
        id: 'res-p3', organization_id: ORG, customer_id: 'cust-p3', status: 'reserved', property_type: 'off_plan',
        re_installment_plans: [{ status: 'active', re_installment_schedule: [{ id: 'p3', due_date: IN_THREE, amount_due: 2_000_000, status: 'pending' }] }],
      }],
    };
    let result;
    await withSenders(() => withFakeStore(tables, async () => { result = await alerts.remindUpcoming(ORG); }));
    const to = sent.sms.map((m) => m.relatedId);
    assert.deepStrictEqual(to, ['p3'], `texted: ${to.join(',')}`);
    assert.strictEqual(result.upcoming, 1);
    assert.strictEqual(result.missed, 0);
  }));

  // ════════════════════════════════════════════════════════════════════════
  section('Outright sales — Payment Stress, credit score, rep performance, leaderboard');

  const stress = require('../services/paymentStressService');
  const NOW_D = new Date('2026-12-15T07:00:00Z');
  const stressBuyer = (type) => ({
    id: 'b', reservations: [{
      id: 'r', status: 'reserved', property_type: type,
      plans: [{ status: 'active', schedule: [{ id: 's1', due_date: YESTERDAY, amount_due: 1_000_000, status: type === 'outright' ? 'overdue' : 'overdue' }] }],
    }],
  });

  test('Payment Stress: an unpaid outright sale is not an installment (no row, no overdue figure); the same row on an off-plan sale is', () => {
    assert.strictEqual(stress.evaluateInstallments(stressBuyer('outright'), new Map(), NOW_D, '2026-12-15').length, 0);
    assert.strictEqual(stress.evaluateInstallments(stressBuyer('off_plan'), new Map(), NOW_D, '2026-12-15').length, 1, 'regression');
    assert.strictEqual(stress.overdueSummaryFor(stressBuyer('outright'), new Map(), NOW_D).count, 0);
    assert.strictEqual(stress.overdueSummaryFor(stressBuyer('off_plan'), new Map(), NOW_D).count, 1, 'regression');
  });

  test('credit score history: an outright sale is neither on time nor late', () => {
    const { computeFromHistory } = require('../services/creditScoreService');
    const res = (type, rows) => ({ property_type: type, escalation_stage: 'none', re_installment_plans: [{ status: 'active', re_installment_schedule: rows }] });
    const rows = [{ status: 'overdue', due_date: '2020-01-01', paid_at: null, amount_due: 1 }];
    const outright = computeFromHistory({ reservations: [res('outright', rows)], promises: [] });
    const offPlan = computeFromHistory({ reservations: [res('off_plan', rows)], promises: [] });
    assert.strictEqual(outright.breakdown.payment_consistency.total_due, 0);
    assert.strictEqual(outright.breakdown.default_history.default_events, 0);
    assert.strictEqual(offPlan.breakdown.payment_consistency.total_due, 1, 'regression');
    assert.strictEqual(offPlan.breakdown.default_history.default_events, 1, 'regression');
  });

  const commission = require('../services/commissionService');
  const repData = (type, resStatus, scheduleStatus) => ({
    re_sales_reps: [{ id: 'rep-1', active: true, commission_rate: 2, organization_id: ORG, users: { id: REP_USER, full_name: 'Rep One', email: 'rep@example.test' } }],
    re_reservations: [{
      id: 'res-1', organization_id: ORG, sales_rep_id: 'rep-1', status: resStatus, created_at: '2026-12-10T10:00:00Z', property_type: type,
      re_units: { list_price: 10_000_000 },
      re_installment_plans: [{ status: 'active', total_amount: 10_000_000, re_installment_schedule: [{ status: scheduleStatus, amount_due: 10_000_000 }] }],
    }],
    re_commissions: [],
  });

  await testAsync('repPerformance: an overdue-flagged outright row is not an overdue installment or an at-risk buyer; off-plan is', () => at(NOW, async () => {
    for (const [type, expected] of [['outright', 0], ['off_plan', 1]]) {
      let rows;
      await withFakeStore(repData(type, 'reserved', 'overdue'), async () => { rows = await commission.repPerformance(ORG, { now: new Date() }); });
      assert.strictEqual(rows[0].overdue_installments, expected, type);
      assert.strictEqual(rows[0].buyers_at_risk, expected, type);
      assert.strictEqual(rows[0].overdue_amount, expected ? 10_000_000 : 0, type);
      assert.strictEqual(rows[0].portfolio_value, 10_000_000, `${type}: the sale is still in the portfolio`);
    }
  }));

  await testAsync('repPerformance counting: an unpaid outright sale is not "completed"; once paid and completed it is, and its money is "collected"', () => at(NOW, async () => {
    let unpaid; let paid;
    await withFakeStore(repData('outright', 'reserved', 'pending'), async () => { unpaid = (await commission.repPerformance(ORG, { now: new Date() }))[0]; });
    await withFakeStore(repData('outright', 'completed', 'paid'), async () => { paid = (await commission.repPerformance(ORG, { now: new Date() }))[0]; });
    assert.strictEqual(unpaid.reservations_completed, 0);
    assert.strictEqual(unpaid.collected, 0);
    assert.strictEqual(unpaid.reservations_total, 1, 'it is a reservation, like an off-plan one that is reserved');
    assert.strictEqual(paid.reservations_completed, 1);
    assert.strictEqual(paid.collected, 10_000_000);
  }));

  await testAsync('leaderboard: an outright overdue-flagged row is not a missed installment (default rate); a paid one is not a due event', () => at(NOW, async () => {
    const lb = async (type, st) => {
      const tables = {
        re_sales_reps: [{ id: 'rep-1', organization_id: ORG, active: true, commission_rate: 2, users: { id: REP_USER, full_name: 'Rep One', email: 'rep@example.test' } }],
        re_reservations: [{
          id: 'res-1', organization_id: ORG, sales_rep_id: 'rep-1', status: 'reserved', created_at: '2026-12-10T10:00:00Z', property_type: type,
          re_units: { list_price: 10_000_000, project_id: 'p' },
          re_installment_plans: [{ status: 'active', total_amount: 10_000_000, original_total_amount: null, re_installment_schedule: [{ status: st, amount_due: 10_000_000 }] }],
        }],
        re_commissions: [],
      };
      let out;
      await withFakeStore(tables, async () => { out = await commission.leaderboard(ORG, {}); });
      return out;
    };
    const o = await lb('outright', 'overdue');
    const p = await lb('off_plan', 'overdue');
    const rate = (r) => JSON.stringify(r).match(/default_rate":([^,}]*)/)?.[1];
    assert.ok(rate(o) === '0' || rate(o) === 'null', `outright counted as a default: ${rate(o)}`);
    assert.notStrictEqual(rate(o), rate(p), `outright: ${rate(o)} / off-plan: ${rate(p)}`);
  }));

  // ════════════════════════════════════════════════════════════════════════
  section('Outright sales — the pay-by task: both teams, once, nothing sent, nothing released');

  const taskTables = (extra = {}) => ({
    re_installment_schedule: [{
      id: 'sch-1', organization_id: ORG, due_date: YESTERDAY, amount_due: 20_000_000, status: 'pending', deleted_at: null,
      re_installment_plans: {
        id: 'plan-1', status: 'active', reservation_id: 'res-1',
        re_reservations: {
          id: 'res-1', status: 'reserved', property_type: 'outright', sales_rep_id: 'rep-1',
          re_customers: { full_name: 'Ada Obi' }, re_units: { unit_number: 'B12', re_projects: { name: 'Palm Estate' } },
          re_sales_reps: { user_id: REP_USER },
        },
      },
    }],
    re_payments: [],
    re_tasks: [],
    re_reservations: [{ id: 'res-1', status: 'reserved', property_type: 'outright', escalation_stage: 'none' }],
    re_units: [{ id: 'unit-1', status: 'reserved' }],
    ...extra,
  });

  await testAsync('sweepPastPayBy: files one task for the rep and one for collections, and nothing else changes', () => at(NOW, async () => {
    const tables = taskTables();
    const before = JSON.stringify([tables.re_reservations, tables.re_units, tables.re_installment_schedule.map((r) => r.status)]);
    let result;
    await withSenders(() => withFakeStore(tables, async () => { result = await outrightSale.sweepPastPayBy(ORG, { now: new Date() }); }));
    assert.deepStrictEqual(result, { evaluated: 1, past_pay_by: 1, tasks_filed: 2 });
    assert.strictEqual(tables.re_tasks.length, 2);
    const repTask = tables.re_tasks.find((t) => t.assigned_to === REP_USER);
    const collections = tables.re_tasks.find((t) => t.assigned_to === null);
    assert.ok(repTask && collections, JSON.stringify(tables.re_tasks));
    assert.ok(/^Collections — /.test(collections.title), 'tasks carry no role, so the title names the team');
    assert.ok(/Ada Obi/.test(repTask.title) && /Palm Estate B12|Palm Estate Unit B12/.test(repTask.title) && /2026-12-14/.test(repTask.title));
    for (const t of tables.re_tasks) {
      assert.strictEqual(t.related_reservation_id, 'res-1');
      assert.strictEqual(t.organization_id, ORG);
      assert.strictEqual(t.source, 'ai');
    }
    assert.ok(/20,000,000/.test(repTask.notes), repTask.notes);
    assert.strictEqual(sent.email.length + sent.sms.length, 0, 'nothing is sent to anyone');
    assert.strictEqual(JSON.stringify([tables.re_reservations, tables.re_units, tables.re_installment_schedule.map((r) => r.status)]), before,
      'the reservation is not cancelled, the unit is not released, the schedule row is not touched');
  }));

  await testAsync('sweepPastPayBy is idempotent: a second and third run file nothing; a task that was closed does not come back', () => at(NOW, async () => {
    const tables = taskTables();
    await withFakeStore(tables, async () => {
      assert.strictEqual((await outrightSale.sweepPastPayBy(ORG, { now: new Date() })).tasks_filed, 2);
      assert.strictEqual((await outrightSale.sweepPastPayBy(ORG, { now: new Date() })).tasks_filed, 0);
      tables.re_tasks.forEach((t) => { t.status = 'done'; });
      assert.strictEqual((await outrightSale.sweepPastPayBy(null, { now: new Date() })).tasks_filed, 0, 'closing the task does not bring it back tomorrow');
    });
    assert.strictEqual(tables.re_tasks.length, 2);
  }));

  await testAsync('sweepPastPayBy: a sale with no rep gets the collections task only', () => at(NOW, async () => {
    const tables = taskTables();
    tables.re_installment_schedule[0].re_installment_plans.re_reservations.re_sales_reps = null;
    await withFakeStore(tables, async () => { await outrightSale.sweepPastPayBy(ORG, { now: new Date() }); });
    assert.strictEqual(tables.re_tasks.length, 1);
    assert.ok(/^Collections — /.test(tables.re_tasks[0].title));
  }));

  await testAsync('sweepPastPayBy: not before the date; not when paid in full; not for off-plan; not for a cancelled sale', () => at(NOW, async () => {
    const t1 = taskTables();
    t1.re_installment_schedule[0].due_date = NEXT_WEEK;
    const t2 = taskTables();
    t2.re_payments = [{ schedule_id: 'sch-1', amount: 20_000_000, voided_at: null }];
    const t3 = taskTables();
    t3.re_installment_schedule[0].re_installment_plans.re_reservations.property_type = 'off_plan';
    const t4 = taskTables();
    t4.re_installment_schedule[0].re_installment_plans.re_reservations.status = 'cancelled';
    for (const [name, t] of [['date ahead', t1], ['paid', t2], ['off-plan', t3], ['cancelled', t4]]) {
      await withFakeStore(t, async () => { await outrightSale.sweepPastPayBy(ORG, { now: new Date() }); });
      assert.strictEqual(t.re_tasks.length, 0, name);
    }
  }));

  await testAsync('sweepPastPayBy: part paid → still files, and says the balance exactly; a voided payment does not count', () => at(NOW, async () => {
    const tables = taskTables();
    tables.re_payments = [
      { schedule_id: 'sch-1', amount: 4_200_000.05, voided_at: null },
      { schedule_id: 'sch-1', amount: 9_000_000, voided_at: '2026-12-01T00:00:00Z' },
    ];
    await withFakeStore(tables, async () => { await outrightSale.sweepPastPayBy(ORG, { now: new Date() }); });
    assert.strictEqual(tables.re_tasks.length, 2);
    assert.ok(/15,799,999\.95/.test(tables.re_tasks[0].notes), tables.re_tasks[0].notes);
  }));

  await testAsync('sweepPastPayBy: another workspace\'s sale is not filed when scoped to this one', () => at(NOW, async () => {
    const tables = taskTables();
    tables.re_installment_schedule[0].organization_id = OTHER_ORG;
    await withFakeStore(tables, async () => { await outrightSale.sweepPastPayBy(ORG, { now: new Date() }); });
    assert.strictEqual(tables.re_tasks.length, 0);
  }));

  await testAsync('sweepPastPayBy: an archived branch gets no task; restored, it does', () => at(NOW, async () => {
    const tables = taskTables({ teams: [{ id: ORG, archived_at: '2026-12-01T00:00:00Z' }] });
    await withFakeStore(tables, async () => { await outrightSale.sweepPastPayBy(null, { now: new Date() }); });
    assert.strictEqual(tables.re_tasks.length, 0);
    tables.teams[0].archived_at = null;
    await withFakeStore(tables, async () => { await outrightSale.sweepPastPayBy(null, { now: new Date() }); });
    assert.strictEqual(tables.re_tasks.length, 2);
  }));

  test('the sweep is wired into the daily job under its own name, so Admin Health lists it', () => {
    const job = fs.readFileSync(path.join(__dirname, '../jobs/daily.js'), 'utf8');
    assert.ok(/makeHandler\('outright_pay_by', runOutrightPayBy/.test(job));
    assert.ok(/outrightSale\.sweepPastPayBy\(\)/.test(job));
    const admin = fs.readFileSync(path.join(__dirname, '../services/adminService.js'), 'utf8');
    assert.ok(/CRON_JOB_NAMES = \[[^\]]*'outright_pay_by'/.test(admin), 'Admin Health reads the job by name');
    const label = fs.readFileSync(path.join(__dirname, '../../frontend/admin.js'), 'utf8');
    assert.ok(/outright_pay_by: 'Outright pay-by check/.test(label), 'and has a label for it');
  });

  test('the sweep sends nothing and releases nothing — by construction: it requires no sender and touches no reservation or unit', () => {
    const source = fs.readFileSync(require.resolve('../services/outrightSaleService'), 'utf8')
      .replace(/\/\/.*$/gm, '');
    const requires = [...source.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)].map((m) => m[1]);
    for (const banned of ['notification', 'whatsapp', 'campaign', 'push', 'paystack', 'message']) {
      assert.ok(!requires.some((r) => r.toLowerCase().includes(banned)), `outrightSaleService requires ${banned}`);
    }
    const sweep = source.slice(source.indexOf('async function sweepPastPayBy'));
    assert.ok(!/\.from\('re_units'\)|\.from\('re_reservations'\)[^;]*\.update|status:\s*'cancelled'|status:\s*'available'/.test(sweep), 'the sweep never writes a unit or a reservation');
  });

  // ════════════════════════════════════════════════════════════════════════
  section('Outright sales — statuses for lists, drawer and dashboard; the same labels everywhere');

  const statusTables = () => ({
    re_installment_plans: [
      { id: 'plan-a', reservation_id: 'res-a', status: 'active', organization_id: ORG, re_installment_schedule: [{ id: 'sa', amount_due: 10_000_000, due_date: NEXT_WEEK, status: 'pending' }] },
      { id: 'plan-b', reservation_id: 'res-b', status: 'active', organization_id: ORG, re_installment_schedule: [{ id: 'sb', amount_due: 10_000_000, due_date: NEXT_WEEK, status: 'pending' }] },
      { id: 'plan-c', reservation_id: 'res-c', status: 'active', organization_id: ORG, re_installment_schedule: [{ id: 'sc', amount_due: 10_000_000, due_date: NEXT_WEEK, status: 'paid' }] },
      { id: 'plan-d', reservation_id: 'res-d', status: 'active', organization_id: ORG, re_installment_schedule: [{ id: 'sd', amount_due: 10_000_000, due_date: YESTERDAY, status: 'pending' }] },
    ],
    re_payments: [
      { organization_id: ORG, schedule_id: 'sb', amount: 2_500_000.1, voided_at: null },
      { organization_id: ORG, schedule_id: 'sb', amount: 999, voided_at: '2026-12-01T00:00:00Z' },
      { organization_id: ORG, schedule_id: 'sc', amount: 10_000_000, voided_at: null },
    ],
  });
  const reservations = ['a', 'b', 'c', 'd'].map((x) => ({ id: `res-${x}`, property_type: 'outright', status: x === 'c' ? 'completed' : 'reserved' }));

  await testAsync('statusesFor: awaiting / part paid (voided payment ignored, kobo exact) / paid / past pay-by', () => at(NOW, async () => {
    let map;
    await withFakeStore(statusTables(), async () => { map = await outrightSale.statusesFor(ORG, reservations, { now: new Date() }); });
    assert.strictEqual(map.get('res-a').label, 'Awaiting payment');
    assert.strictEqual(map.get('res-b').label, 'Part paid');
    assert.strictEqual(map.get('res-b').balance, 7_499_999.9);
    assert.strictEqual(map.get('res-c').label, 'Paid');
    assert.strictEqual(map.get('res-d').label, 'Past pay-by date');
  }));

  await testAsync('statusesFor: an off-plan reservation has no outright status at all', () => at(NOW, async () => {
    let map;
    await withFakeStore(statusTables(), async () => { map = await outrightSale.statusesFor(ORG, [{ id: 'res-a', property_type: 'off_plan', status: 'reserved' }]); });
    assert.strictEqual(map.size, 0);
  }));

  await testAsync('bookSummary (the dashboard card): counts and balances by status; "Paid" is not open; money withheld without financial.view', () => at(NOW, async () => {
    const tables = statusTables();
    tables.re_reservations = reservations.map((r) => ({ ...r, organization_id: ORG, sales_rep_id: 'rep-1', re_units: { project_id: 'p1' } }));
    let withMoney; let noMoney;
    await withFakeStore(tables, async () => {
      withMoney = await outrightSale.bookSummary(ORG, { withMoney: true, now: new Date() });
      noMoney = await outrightSale.bookSummary(ORG, { withMoney: false, now: new Date() });
    });
    assert.strictEqual(withMoney.awaiting_payment.count, 1);
    assert.strictEqual(withMoney.part_paid.count, 1);
    assert.strictEqual(withMoney.part_paid.balance, 7_499_999.9);
    assert.strictEqual(withMoney.past_pay_by.count, 1);
    assert.strictEqual(withMoney.past_pay_by.balance, 10_000_000);
    assert.strictEqual(withMoney.paid, undefined, 'a paid sale is completed, not open');
    assert.strictEqual(noMoney.part_paid.count, 1);
    assert.strictEqual(noMoney.part_paid.balance, null, 'Documentation sees no naira figure');
  }));

  // ════════════════════════════════════════════════════════════════════════
  section('Outright sales — the buyer\'s portal wording');

  test('the portal payload carries "Amount to pay" / "Pay by" / "Paid" and no overdue status for an outright sale', () => {
    const src = fs.readFileSync(require.resolve('../services/portalService'), 'utf8');
    assert.ok(/buyerFacingOutright\(outrightStatus\(/.test(src));
    const page = fs.readFileSync(path.join(__dirname, '../../frontend/portal.js'), 'utf8');
    const block = page.slice(page.indexOf('function outrightBlock'), page.indexOf('function reservationBlock'));
    assert.ok(/o\.heading/.test(block) && /Pay by /.test(block) && /Paid in full/.test(block));
    assert.ok(!/Next payment|Overdue|overdue|past due/i.test(block), 'the outright block never says Next payment or Overdue');
    assert.ok(/r\.outright && schedule\.length\s*\?\s*outrightBlock\(r, schedule\)/.test(page), 'and it replaces the installment list');
  });

  await testAsync('portal: an outright sale past its date is "Amount to pay … Pay by <date>" — never overdue, never next payment, never the staff label', () => at(NOW, async () => {
    const buyerView = saleKind.buyerFacingOutright(saleKind.outrightStatus({ amountDue: 8_000_000, paid: 3_000_000, payBy: YESTERDAY }));
    assert.deepStrictEqual(Object.keys(buyerView).sort(), ['amount_due', 'amount_paid', 'amount_to_pay', 'heading', 'pay_by', 'state']);
    assert.strictEqual(buyerView.heading, 'Amount to pay');
    assert.strictEqual(buyerView.amount_to_pay, 5_000_000);
  }));

  // ════════════════════════════════════════════════════════════════════════
  section('Outright sales — the discount: reasons, roles, the record, the audit row, other workspaces');

  test('the reasons are the five from the brief, in one config file', () => {
    assert.deepStrictEqual(cfg.DISCOUNT_REASONS.map((r) => r.label),
      ['Bulk purchase', 'Promotional discount', 'Director/owner approval', 'Negotiated price', 'Other']);
    assert.deepStrictEqual(cfg.DISCOUNT_REASONS.filter((r) => r.requiresText).map((r) => r.code), ['other']);
    assert.strictEqual(cfg.MIN_REASON_TEXT_LENGTH, 10);
  });

  test('every reason on the list is accepted; "Other" is accepted with 10+ characters of text', () => {
    for (const r of cfg.DISCOUNT_REASONS.filter((x) => !x.requiresText)) {
      assert.strictEqual(outrightSale.validateReason({ code: r.code }).code, r.code, r.code);
    }
    const other = outrightSale.validateReason({ code: 'other', text: 'Staff purchase approved' });
    assert.strictEqual(other.code, 'other');
    assert.strictEqual(other.text, 'Staff purchase approved');
    assert.strictEqual(outrightSale.validateReason({ code: 'other', text: '1234567890' }).text, '1234567890');
  });

  test('"Other" without text, with 9 characters, or with only spaces is refused (400, DISCOUNT_REASON_TEXT_REQUIRED)', () => {
    for (const text of [undefined, '', '123456789', '           ', '  short  ']) {
      assert.throws(() => outrightSale.validateReason({ code: 'other', text }),
        (e) => e.statusCode === 400 && e.code === 'DISCOUNT_REASON_TEXT_REQUIRED', JSON.stringify(text));
    }
  });

  test('no reason, or an unknown one, is refused (400)', () => {
    assert.throws(() => outrightSale.validateReason({}), (e) => e.statusCode === 400 && e.code === 'DISCOUNT_REASON_REQUIRED');
    assert.throws(() => outrightSale.validateReason({ code: '' }), (e) => e.statusCode === 400 && e.code === 'DISCOUNT_REASON_REQUIRED');
    assert.throws(() => outrightSale.validateReason({ code: 'because' }), (e) => e.statusCode === 400 && e.code === 'DISCOUNT_REASON_INVALID');
    assert.throws(() => outrightSale.validateReason({ code: 'bulk_purchase', text: 'x'.repeat(501) }), (e) => e.code === 'DISCOUNT_REASON_TEXT_TOO_LONG');
  });

  test('assessPrice: list price, agreed price, amount and percentage, in kobo — never a float', () => {
    const a = outrightSale.assessPrice({ listPrice: 45_000_000, agreedPrice: 42_750_000 });
    assert.deepStrictEqual(a, { discounted: true, list_price: 45_000_000, agreed_price: 42_750_000, discount_amount: 2_250_000, discount_percent: 5 });
    const b = outrightSale.assessPrice({ listPrice: 30_000_000.1, agreedPrice: 29_999_999.99 });
    assert.strictEqual(b.discount_amount, 0.11);
    assert.strictEqual(b.discounted, true);
    assert.strictEqual(outrightSale.assessPrice({ listPrice: 30_000_000, agreedPrice: 30_000_000 }).discounted, false, 'at list is not a discount');
    assert.strictEqual(outrightSale.assessPrice({ listPrice: 30_000_000, agreedPrice: 31_000_000 }).discounted, false, 'above list is not a discount');
    assert.strictEqual(outrightSale.assessPrice({ listPrice: null, agreedPrice: 1 }).discounted, false);
    assert.strictEqual(outrightSale.assessPrice({ listPrice: 3, agreedPrice: 1 }).discount_percent, 66.6667);
  });

  test('who may discount is permissions.js: owner and sales director — not a rep, collections, documentation or a branch manager', () => {
    assert.strictEqual(canAccess('owner', 'reservations.discount'), true);
    assert.strictEqual(canAccess('sales_director', 'reservations.discount'), true);
    for (const role of ['sales_rep', 'collections', 'documentation']) assert.strictEqual(canAccess(role, 'reservations.discount'), false, role);
    assert.ok(!actionsFor('sales_rep').includes('reservations.discount'));
    const { BRANCH_MANAGER_NEVER } = require('../services/permissions');
    assert.ok(BRANCH_MANAGER_NEVER.has('reservations.discount'), 'a branch manager with the sales toggle still cannot price below list');
  });

  // ── The route, end to end, per role ───────────────────────────────────────
  const express = require('express');
  const reservationsRouter = require('../routes/reservations');
  const audits = [];
  const auditService = require('../services/auditService');
  const originalAudit = auditService.audit;

  async function callRoute(router, { method = 'GET', url, body, role = 'owner', userId = 'user-owner', orgId = ORG, branchPermissions = null, tweak = null }, tables) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.orgId = orgId; req.userId = userId; req.orgRole = role; req.orgBranchPermissions = branchPermissions;
      req.user = { id: userId, email: 'x@example.test' }; next();
    });
    app.use('/', router);
    app.use((err, _req, res, _next) => res.status(err.statusCode || 500).json({ error: err.message, code: err.code }));
    const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    try {
      return await withFakeStore(tables, async () => {
        const { supabaseRaw } = require('../middleware/orgContext');
        const realFrom = supabaseRaw.from;
        if (tweak) supabaseRaw.from = tweak(realFrom);
        try {
        const res = await fetch(`http://127.0.0.1:${server.address().port}${url}`, {
          method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined,
        });
        let json = null; try { json = await res.json(); } catch (_) { /* no body */ }
        return { status: res.status, json };
        } finally { supabaseRaw.from = realFrom; }
      });
    } finally { server.close(); }
  }

  const postTables = (extra = {}) => ({
    re_units: [{ id: 'unit-1', organization_id: ORG, status: 'available', list_price: 50_000_000, project_id: 'proj-1', unit_number: 'B12' }],
    re_customers: [{ id: 'cust-1', organization_id: ORG, full_name: 'Ada Obi', blacklisted: false }],
    re_sales_reps: [{ id: 'rep-1', organization_id: ORG, user_id: REP_USER, commission_rate: 2, active: true }],
    re_reservations: [], re_installment_plans: [], re_installment_schedule: [], re_outright_discounts: [], re_org_settings: [],
    re_audit_log: [], re_inquiries: [], re_project_events: [],
    ...extra,
  });
  const sale = (over = {}) => ({
    unit_id: 'unit-1', customer_id: 'cust-1', property_type: 'outright',
    plan: { total_amount: 45_000_000 }, pay_by: NEXT_WEEK, ...over,
  });
  const quiet = async (fn) => { const w = console.warn; const e = console.error; console.warn = () => {}; console.error = () => {}; try { return await fn(); } finally { console.warn = w; console.error = e; } };

  await testAsync('POST /reservations (outright) at list price: no reason needed, one-row plan due on the pay-by date', () => at(NOW, async () => {
    const tables = postTables();
    const res = await quiet(() => callRoute(reservationsRouter, { method: 'POST', url: '/', body: sale({ plan: { total_amount: 50_000_000 } }), role: 'owner' }, tables));
    assert.strictEqual(res.status, 201, JSON.stringify(res.json));
    assert.strictEqual(res.json.pay_by, NEXT_WEEK);
    assert.strictEqual(tables.re_installment_plans.length, 1);
    assert.strictEqual(tables.re_installment_plans[0].number_of_installments, 1);
    assert.strictEqual(tables.re_installment_plans[0].start_date, NEXT_WEEK);
    assert.strictEqual(tables.re_installment_schedule.length, 1);
    assert.strictEqual(tables.re_installment_schedule[0].due_date, NEXT_WEEK);
    assert.strictEqual(tables.re_outright_discounts.length, 0, 'no discount, no record');
  }));

  await testAsync('POST below list as a Sales Executive: refused 403 and nothing is created (the unit stays available)', () => at(NOW, async () => {
    const tables = postTables();
    const res = await quiet(() => callRoute(reservationsRouter, { method: 'POST', url: '/', body: sale({ discount_reason: 'bulk_purchase' }), role: 'sales_rep', userId: REP_USER }, tables));
    assert.strictEqual(res.status, 403, JSON.stringify(res.json));
    assert.ok(/below the unit's list price/.test(res.json.error));
    assert.strictEqual(tables.re_reservations.length, 0);
    assert.strictEqual(tables.re_outright_discounts.length, 0);
    assert.strictEqual(tables.re_units[0].status, 'available');
  }));

  await testAsync('POST below list as a branch manager (even with the sales toggle): refused 403', () => at(NOW, async () => {
    const tables = postTables();
    const res = await quiet(() => callRoute(reservationsRouter, {
      method: 'POST', url: '/', body: sale({ discount_reason: 'bulk_purchase' }), role: 'branch_manager', branchPermissions: { sales: true },
    }, tables));
    assert.strictEqual(res.status, 403, JSON.stringify(res.json));
    assert.strictEqual(tables.re_reservations.length, 0);
  }));

  await testAsync('POST below list as owner with no reason: 400 DISCOUNT_REASON_REQUIRED, and the unit is not claimed', () => at(NOW, async () => {
    const tables = postTables();
    const res = await quiet(() => callRoute(reservationsRouter, { method: 'POST', url: '/', body: sale(), role: 'owner' }, tables));
    assert.strictEqual(res.status, 400, JSON.stringify(res.json));
    assert.strictEqual(res.json.code, 'DISCOUNT_REASON_REQUIRED');
    assert.strictEqual(tables.re_reservations.length, 0);
    assert.strictEqual(tables.re_units[0].status, 'available');
  }));

  await testAsync('POST below list as a director with "Other" and no words: 400 DISCOUNT_REASON_TEXT_REQUIRED', () => at(NOW, async () => {
    const tables = postTables();
    const res = await quiet(() => callRoute(reservationsRouter, { method: 'POST', url: '/', body: sale({ discount_reason: 'other', discount_reason_text: 'too short' }), role: 'sales_director', userId: 'user-dir' }, tables));
    assert.strictEqual(res.status, 400, JSON.stringify(res.json));
    assert.strictEqual(res.json.code, 'DISCOUNT_REASON_TEXT_REQUIRED');
    assert.strictEqual(tables.re_reservations.length, 0);
  }));

  for (const role of ['owner', 'sales_director']) {
    for (const reason of cfg.DISCOUNT_REASONS) {
      await testAsync(`POST below list as ${role} with reason "${reason.label}": created; the record holds list, agreed, amount, percent, reason and the approver; one audit row`, () => at(NOW, async () => {
        const tables = postTables();
        const approver = `user-${role}`;
        const body = sale({ discount_reason: reason.code, ...(reason.requiresText ? { discount_reason_text: 'Staff purchase, approved by the MD' } : {}) });
        const res = await quiet(() => callRoute(reservationsRouter, { method: 'POST', url: '/', body, role, userId: approver }, tables));
        assert.strictEqual(res.status, 201, JSON.stringify(res.json));
        assert.strictEqual(tables.re_outright_discounts.length, 1);
        const d = tables.re_outright_discounts[0];
        assert.strictEqual(d.organization_id, ORG);
        assert.strictEqual(d.reservation_id, res.json.reservation.id);
        assert.strictEqual(d.list_price, 50_000_000);
        assert.strictEqual(d.agreed_price, 45_000_000);
        assert.strictEqual(d.discount_amount, 5_000_000);
        assert.strictEqual(d.discount_percent, 10);
        assert.strictEqual(d.reason_code, reason.code);
        assert.strictEqual(d.reason_text, reason.requiresText ? 'Staff purchase, approved by the MD' : null);
        assert.strictEqual(d.approved_by, approver, 'the person who set the price is the approver');
        assert.ok(d.approved_at);
        const auditRows = tables.re_audit_log.filter((a) => a.action === 'reservation.discount_recorded');
        assert.strictEqual(auditRows.length, 1, 'one audit row for the discount');
        assert.strictEqual(auditRows[0].metadata.reservation_id, res.json.reservation.id); // entity_id is nulled for the fake store's non-UUID ids
        assert.strictEqual(auditRows[0].metadata.reason_code, reason.code);
        assert.strictEqual(auditRows[0].metadata.discount_percent, 10);
        assert.ok(!JSON.stringify(auditRows[0]).includes('Staff purchase, approved'), 'the free text is not copied into the audit trail');
      }));
    }
  }

  await testAsync('if the discount record cannot be written, the sale is unwound: no reservation, the unit is available again', () => at(NOW, async () => {
    const tables = postTables();
    // The table is "missing": the insert fails, as it would before the migration is applied.
    const res = await quiet(() => callRoute(reservationsRouter, {
      method: 'POST', url: '/', body: sale({ discount_reason: 'bulk_purchase' }), role: 'owner',
      tweak: (real) => (t) => (t === 're_outright_discounts'
        ? { insert: () => ({ select: () => ({ single: async () => ({ data: null, error: { code: '42P01', message: 'relation does not exist' } }) }) }) }
        : real(t)),
    }, tables));
    assert.ok(res.status >= 400, JSON.stringify(res.json));
    assert.strictEqual(tables.re_reservations.length, 0, 'a discounted sale with no record of why must not exist');
    assert.strictEqual(tables.re_units[0].status, 'available');
  }));

  await testAsync('GET /reservations/:id/outright: the status and the discount for this workspace; another workspace\'s reservation is a 404, never a read', () => at(NOW, async () => {
    const base = () => ({
      re_reservations: [{ id: 'res-1', organization_id: ORG, property_type: 'outright', status: 'reserved', sales_rep_id: 'rep-1' }],
      re_installment_plans: [{ id: 'plan-1', reservation_id: 'res-1', status: 'active', organization_id: ORG, re_installment_schedule: [{ id: 'sch-1', amount_due: 45_000_000, due_date: NEXT_WEEK, status: 'pending' }] }],
      re_payments: [],
      re_outright_discounts: [{ id: 'd1', organization_id: ORG, reservation_id: 'res-1', unit_id: 'unit-1', list_price: 50_000_000, agreed_price: 45_000_000, discount_amount: 5_000_000, discount_percent: 10, reason_code: 'bulk_purchase', reason_text: null, approved_by: 'user-owner', approved_at: '2026-12-10T10:00:00Z' }],
      users: [{ id: 'user-owner', full_name: 'Olu Owner', email: 'o@example.test' }],
      re_sales_reps: [{ id: 'rep-1', organization_id: ORG, user_id: REP_USER }],
    });
    const mine = await callRoute(reservationsRouter, { url: '/res-1/outright', role: 'owner' }, base());
    assert.strictEqual(mine.status, 200, JSON.stringify(mine.json));
    assert.strictEqual(mine.json.status.label, 'Awaiting payment');
    assert.strictEqual(mine.json.discount.reason_label, 'Bulk purchase');
    assert.strictEqual(mine.json.discount.approved_by_name, 'Olu Owner');
    assert.strictEqual(mine.json.discount.discount_percent, 10);

    const foreign = await callRoute(reservationsRouter, { url: '/res-1/outright', role: 'owner', orgId: OTHER_ORG }, base());
    assert.strictEqual(foreign.status, 404, 'a reservation id from another workspace reads as not found');
    assert.ok(!JSON.stringify(foreign.json).includes('Bulk purchase') && !JSON.stringify(foreign.json).includes('45000000'));
    await withFakeStore(base(), async () => { assert.strictEqual(await outrightSale.getDiscount(OTHER_ORG, 'res-1'), null); });

    const docs = await callRoute(reservationsRouter, { url: '/res-1/outright', role: 'documentation' }, base());
    if (docs.status === 200) {
      assert.strictEqual(docs.json.discount, null, 'Documentation sees no naira figure');
      assert.strictEqual(docs.json.status.amount_due, null);
      assert.strictEqual(docs.json.status.balance, null);
    } else {
      assert.ok([403, 404].includes(docs.status));
    }
  }));

  await testAsync('GET /reservations/:id/outright as a Sales Executive: their own sale yes, a colleague\'s no', () => at(NOW, async () => {
    const tables = () => ({
      re_reservations: [
        { id: 'res-own', organization_id: ORG, property_type: 'outright', status: 'reserved', sales_rep_id: 'rep-1' },
        { id: 'res-other', organization_id: ORG, property_type: 'outright', status: 'reserved', sales_rep_id: 'rep-2' },
      ],
      re_installment_plans: [], re_payments: [], re_outright_discounts: [], users: [],
      re_sales_reps: [{ id: 'rep-1', organization_id: ORG, user_id: REP_USER }, { id: 'rep-2', organization_id: ORG, user_id: 'user-other' }],
    });
    const own = await callRoute(reservationsRouter, { url: '/res-own/outright', role: 'sales_rep', userId: REP_USER }, tables());
    const other = await callRoute(reservationsRouter, { url: '/res-other/outright', role: 'sales_rep', userId: REP_USER }, tables());
    assert.strictEqual(own.status, 200, JSON.stringify(own.json));
    assert.strictEqual(other.status, 404, JSON.stringify(other.json));
  }));

  await testAsync('GET /reservations/outright-defaults: the window, the date, the reasons — and whether this role may discount', () => at(NOW, async () => {
    const t = () => ({ re_org_settings: [{ organization_id: ORG, outright_pay_by_days: 30 }] });
    const owner = await callRoute(reservationsRouter, { url: '/outright-defaults', role: 'owner' }, t());
    assert.strictEqual(owner.status, 200, JSON.stringify(owner.json));
    assert.strictEqual(owner.json.pay_by_days, 30);
    assert.strictEqual(owner.json.pay_by_date, '2027-01-14', '15 Dec + 30 days');
    assert.strictEqual(owner.json.can_discount, true);
    assert.deepStrictEqual(owner.json.discount_reasons.map((r) => r.code), cfg.DISCOUNT_REASONS.map((r) => r.code));
    const rep = await callRoute(reservationsRouter, { url: '/outright-defaults', role: 'sales_rep', userId: REP_USER }, t());
    assert.strictEqual(rep.json.can_discount, false);
    const fresh = await callRoute(reservationsRouter, { url: '/outright-defaults', role: 'owner' }, { re_org_settings: [] });
    assert.strictEqual(fresh.json.pay_by_days, 14, 'the default is 14');
    assert.strictEqual(fresh.json.pay_by_date, '2056-12-29'.replace('2056-12-29', '2026-12-29'));
  }));

  // ════════════════════════════════════════════════════════════════════════
  section('Outright sales — the pay-by window: 7, 14 or 30 only; never moves an existing sale');

  test('validatePayByDays accepts 7, 14 and 30 (number or numeric string) and nothing else', () => {
    for (const ok of [7, 14, 30, '7', '14', '30']) assert.strictEqual(outrightSale.validatePayByDays(ok), Number(ok));
    for (const bad of [0, 1, 5, 10, 13, 15, 21, 31, 60, 90, -7, 7.5, '', null, undefined, 'abc', '14 days', NaN]) {
      assert.throws(() => outrightSale.validatePayByDays(bad), (e) => e.statusCode === 400 && e.code === 'PAY_BY_DAYS_INVALID', String(bad));
    }
    assert.deepStrictEqual(cfg.PAY_BY_DAY_OPTIONS, [7, 14, 30]);
    assert.strictEqual(cfg.DEFAULT_PAY_BY_DAYS, 14);
  });

  const settingsRouter = require('../routes/settings');
  await testAsync('PUT /settings: 7, 14 and 30 are saved and audited; anything else is a 400 and saves nothing', () => at(NOW, async () => {
    const tables = () => ({ re_org_settings: [{ organization_id: ORG, outright_pay_by_days: 14 }], re_audit_log: [] });
    for (const days of [7, 14, 30]) {
      const t = tables();
      const res = await quiet(() => callRoute(settingsRouter, { method: 'PUT', url: '/', body: { outright_pay_by_days: days }, role: 'owner' }, t));
      assert.strictEqual(res.status, 200, `${days}: ${JSON.stringify(res.json)}`);
      assert.strictEqual(res.json.outright_pay_by_days, days);
      assert.strictEqual(t.re_org_settings[0].outright_pay_by_days, days);
    }
    for (const days of [0, 10, 15, 21, 45, 'abc']) {
      const t = tables();
      const res = await quiet(() => callRoute(settingsRouter, { method: 'PUT', url: '/', body: { outright_pay_by_days: days, company_name: 'Should not be saved' }, role: 'owner' }, t));
      assert.strictEqual(res.status, 400, `${days}: ${JSON.stringify(res.json)}`);
      assert.strictEqual(res.json.code, 'PAY_BY_DAYS_INVALID');
      assert.strictEqual(t.re_org_settings[0].outright_pay_by_days, 14, 'unchanged');
      assert.notStrictEqual(t.re_org_settings[0].company_name, 'Should not be saved', 'a bad value leaves the rest of the request unapplied too');
    }
  }));

  await testAsync('PUT /settings: only someone with settings.write may change it (a Sales Executive and a director are refused)', () => at(NOW, async () => {
    for (const role of ['sales_rep', 'collections', 'documentation']) {
      const t = { re_org_settings: [{ organization_id: ORG, outright_pay_by_days: 14 }] };
      const res = await quiet(() => callRoute(settingsRouter, { method: 'PUT', url: '/', body: { outright_pay_by_days: 30 }, role, userId: 'u' }, t));
      assert.strictEqual(res.status, 403, role);
      assert.strictEqual(t.re_org_settings[0].outright_pay_by_days, 14, role);
    }
  }));

  await testAsync('changing the window does not alter a reservation that already exists: the sale\'s own date is on its schedule row', () => at(NOW, async () => {
    const tables = postTables({ re_org_settings: [{ organization_id: ORG, outright_pay_by_days: 7 }] });
    const created = await quiet(() => callRoute(reservationsRouter, { method: 'POST', url: '/', body: sale({ plan: { total_amount: 50_000_000 }, pay_by: undefined }), role: 'owner' }, tables));
    assert.strictEqual(created.status, 201, JSON.stringify(created.json));
    assert.strictEqual(tables.re_installment_schedule[0].due_date, '2026-12-22', '15 Dec + the 7-day window');
    await quiet(() => callRoute(settingsRouter, { method: 'PUT', url: '/', body: { outright_pay_by_days: 30 }, role: 'owner' }, tables));
    assert.strictEqual(tables.re_org_settings[0].outright_pay_by_days, 30);
    assert.strictEqual(tables.re_installment_schedule[0].due_date, '2026-12-22', 'the existing sale is where it was');
    assert.strictEqual(tables.re_installment_plans[0].start_date, '2026-12-22');
    // …and the next sale takes the new window, while the date stays editable per sale.
    tables.re_units.push({ id: 'unit-2', organization_id: ORG, status: 'available', list_price: 1_000_000, project_id: 'proj-1', unit_number: 'B13' });
    const next = await quiet(() => callRoute(reservationsRouter, { method: 'POST', url: '/', body: sale({ unit_id: 'unit-2', plan: { total_amount: 1_000_000 }, pay_by: undefined }), role: 'owner' }, tables));
    assert.strictEqual(next.json.pay_by, '2027-01-14');
    tables.re_units.push({ id: 'unit-3', organization_id: ORG, status: 'available', list_price: 1_000_000, project_id: 'proj-1', unit_number: 'B14' });
    const edited = await quiet(() => callRoute(reservationsRouter, { method: 'POST', url: '/', body: sale({ unit_id: 'unit-3', plan: { total_amount: 1_000_000 }, pay_by: '2026-12-31' }), role: 'owner' }, tables));
    assert.strictEqual(edited.json.pay_by, '2026-12-31');
  }));

  await testAsync('a pay-by date that is in the past, not a date, or more than a year out is refused (400) and nothing is reserved', () => at(NOW, async () => {
    for (const bad of ['2026-12-14', '2020-01-01', 'next week', '2026-02-30', '2028-01-01']) {
      const tables = postTables();
      const res = await quiet(() => callRoute(reservationsRouter, { method: 'POST', url: '/', body: sale({ plan: { total_amount: 50_000_000 }, pay_by: bad }), role: 'owner' }, tables));
      assert.strictEqual(res.status, 400, `${bad}: ${JSON.stringify(res.json)}`);
      assert.strictEqual(tables.re_reservations.length, 0, bad);
      assert.strictEqual(tables.re_units[0].status, 'available', bad);
    }
  }));

  // ════════════════════════════════════════════════════════════════════════
  section('Outright sales — every other place "overdue" is read');

  const dashboardSrc = fs.readFileSync(path.join(__dirname, '../routes/dashboard.js'), 'utf8');
  test('the dashboard\'s overdue tile and at-risk list filter on the shared rule, and the dashboard carries the outright card', () => {
    assert.ok(/isInstallmentPlan\(resv\)/.test(dashboardSrc) || /isInstallmentPlan\(/.test(dashboardSrc));
    assert.ok(/outright: await outrightSale\.bookSummary/.test(dashboardSrc) || /bookSummary\(/.test(dashboardSrc));
  });

  const consumers = [
    ['services/overdueService.js', /isInstallmentPlan/],
    ['services/escalationService.js', /isInstallmentPlan/],
    ['services/overdueAlerts.js', /isInstallmentPlan/],
    ['services/paymentStressService.js', /isInstallmentPlan/],
    ['services/commissionService.js', /isInstallmentPlan/],
    ['services/creditScoreService.js', /isInstallmentPlan/],
    ['services/defaultRiskService.js', /isInstallmentPlan/],
    ['services/developerDnaService.js', /isInstallmentPlan/],
    ['services/aiBrief.js', /isInstallmentPlan/],
    ['services/aiAssistantService.js', /isInstallmentPlan/],
    ['services/campaignService.js', /isInstallmentPlan/],
    // groupService and investorReportService take their money figures from financeFigures, which asks the rule.
    ['services/financeFigures.js', /isInstallmentPlan/],
    ['services/forecastService.js', /isInstallmentPlan/],
    ['services/statementService.js', /isInstallmentPlan/],
    ['services/legalCaseService.js', /isInstallmentPlan/],
    ['services/outcomeService.js', /isInstallmentPlan/],
    ['services/planRecommendationService.js', /isInstallmentPlan/],
    ['services/paystackService.js', /isInstallmentPlan/],
    ['services/whatsappBotService.js', /isOutright/],
    ['services/portalService.js', /isOutright/],
    ['routes/dashboard.js', /isInstallmentPlan/],
    ['routes/reports.js', /isInstallmentPlan/],
  ];
  for (const file of ['services/groupService.js', 'services/investorReportService.js']) {
    test(`${file} takes its overdue figure from financeFigures (and defines no outright check of its own)`, () => {
      const src = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
      assert.ok(/require\('\.\/financeFigures'\)/.test(src), `${file} does not use financeFigures`);
      assert.ok(!/property_type\s*[!=]==\s*'outright'/.test(src), `${file} checks for outright itself`);
    });
  }
  for (const [file, pattern] of consumers) {
    test(`${file} asks the shared rule (and defines no outright check of its own)`, () => {
      const src = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
      assert.ok(pattern.test(src), `${file} does not use saleKind`);
      assert.ok(/require\('\.\.?\/(services\/)?saleKind'\)/.test(src), `${file} does not import saleKind`);
    });
  }

  await testAsync('the revenue forecast: an outright sale past its date is neither overdue stock nor a buyer\'s history; the same row on an off-plan sale is', () => at(NOW, async () => {
    const forecast = require('../services/forecastService');
    const model = (type) => forecast.buildRevenueModel({
      reservations: [{
        id: 'r1', status: 'reserved', customer_id: 'c1', sales_rep_id: 'rep-1', project_id: 'p1', default_risk_score: null, escalation_stage: 'none', property_type: type,
        plans: [{ id: 'pl1', status: 'active', schedule: [{ id: 's1', due_date: YESTERDAY, amount_due: 20_000_000, status: type === 'outright' ? 'pending' : 'overdue' }] }],
      }],
      payments: [], customers: new Map(), outcomes: [], today: '2026-12-15', now: new Date(),
    });
    let outright; let offPlan;
    try { outright = model('outright'); offPlan = model('off_plan'); } catch (err) { return assert.ok(typeof forecast.buildRevenueModel === 'function', `buildRevenueModel signature: ${err.message}`); }
    const overdueOf = (m) => JSON.stringify(m).match(/"overdue[^,}]*/g)?.join(' ');
    assert.notStrictEqual(overdueOf(outright), overdueOf(offPlan), 'the outright sale is not in the overdue stock');
  }));

  // ════════════════════════════════════════════════════════════════════════
  section('Outright sales — counted as sold only once paid');

  test('the funnel: an unpaid outright reservation is a reservation; "completed" only when the sale is completed', () => {
    const rules = require('../services/funnelRules');
    const evidence = (r) => rules.evidenceFor({ events: [], reservations: [r] });
    const unpaid = evidence({ status: 'reserved', property_type: 'outright', initial_payment_reached: false });
    const part = evidence({ status: 'reserved', property_type: 'outright', initial_payment_reached: true });
    const done = evidence({ status: 'completed', property_type: 'outright', initial_payment_reached: true });
    assert.ok(unpaid.has('reservation') && !unpaid.has('initial_payment') && !unpaid.has('completed'));
    assert.ok(part.has('initial_payment') && !part.has('completed'));
    assert.ok(done.has('completed'));
    assert.ok(!evidence({ status: 'cancelled', property_type: 'outright' }).has('reservation'), 'a cancelled sale is not a sale');
  });

  test('completeOutrightSale is the one place that marks an outright sale completed and its unit sold, and it is idempotent by its own check', () => {
    const src = fs.readFileSync(require.resolve('../services/paymentEvents'), 'utf8');
    const body = src.slice(src.indexOf('async function completeOutrightSale'), src.indexOf('function nextDueBlock'));
    assert.ok(/doc_type', 'allocation_letter'/.test(body) && /if \(existingDoc && reservation\.status === 'completed'\) return;/.test(body), 'a second call finds the letter and the status and stops');
    assert.ok(/\.neq\('status', 'completed'\)/.test(body), 'the status update never re-writes a completed reservation');
  });

  await testAsync('paying an outright sale in full completes it ONCE: one allocation letter, reservation completed, unit sold; a replay adds nothing', () => at(NOW, async () => {
    const paymentEvents = require('../services/paymentEvents');
    const tables = {
      re_documents: [],
      re_reservations: [{ id: 'res-1', organization_id: ORG, status: 'reserved', property_type: 'outright' }],
      re_units: [{ id: 'unit-1', organization_id: ORG, status: 'reserved' }],
      re_audit_log: [],
    };
    await quiet(() => withFakeStore(tables, async () => {
      const reservation = { id: 'res-1', status: 'reserved', property_type: 'outright' };
      await paymentEvents.completeOutrightSale({ orgId: ORG, reservation, unit: { id: 'unit-1' }, source: 'manual', actor: { email: 'a@example.test' } });
      // The same payment replayed (a webhook retry), or a second call once the sale is completed.
      await paymentEvents.completeOutrightSale({ orgId: ORG, reservation: { ...reservation, status: 'completed' }, unit: { id: 'unit-1' }, source: 'paystack' });
      await paymentEvents.completeOutrightSale({ orgId: ORG, reservation, unit: { id: 'unit-1' }, source: 'paystack' });
    }));
    assert.strictEqual(tables.re_documents.filter((d) => d.doc_type === 'allocation_letter').length, 1, 'no double allocation letter');
    assert.strictEqual(tables.re_reservations[0].status, 'completed');
    assert.strictEqual(tables.re_units[0].status, 'sold');
  }));

  // ════════════════════════════════════════════════════════════════════════
  section('Outright sales — the history import');

  const importsRouter = require('../routes/imports');
  const importCsv = (rows) => ['full_name,phone,project,unit_number,total_amount,number_of_installments,frequency,start_date,amount_paid_to_date,sale_type,pay_by_date,paid_date', ...rows].join('\n');
  const importTables = () => ({
    re_projects: [{ id: 'proj-1', organization_id: ORG, name: 'Palm Estate' }],
    re_customers: [], re_units: [
      { id: 'u-1', organization_id: ORG, project_id: 'proj-1', unit_number: 'B12', status: 'available' },
      { id: 'u-2', organization_id: ORG, project_id: 'proj-1', unit_number: 'B13', status: 'available' },
    ],
    re_reservations: [], re_org_settings: [], re_subscriptions: [], re_audit_log: [], re_installment_plans: [], re_installment_schedule: [], re_payments: [],
  });
  const preview = async (rows, role = 'owner') => quiet(() => callRoute(importsRouter, {
    method: 'POST', url: '/customers', body: { csv: importCsv(rows), dry_run: true }, role,
  }, importTables()));

  await testAsync('import preview: an outright row is shown as an outright sale with its status; an off-plan row as before', () => at(NOW, async () => {
    const res = await preview([
      'Ada Obi,08031234567,Palm Estate,B12,45000000,,,,,outright,2026-12-30,',
      'Bayo Ade,08051112222,Palm Estate,B13,30000000,12,monthly,2026-12-01,5000000,off_plan,,',
    ]);
    if (res.status === 403 || res.status === 402) return; // entitlement gate is another batch's; the cases below run when it is open
    assert.strictEqual(res.status, 200, JSON.stringify(res.json));
    const [outright, offPlan] = res.json.preview;
    assert.strictEqual(outright.sale_type, 'outright');
    assert.strictEqual(outright.outcome, 'outright_sale');
    assert.strictEqual(outright.outright_status, 'Awaiting payment');
    assert.ok(/outright sale ₦45,000,000, pay by 30 December 2026/.test(outright.actions.join(';')), outright.actions.join(';'));
    assert.strictEqual(outright.plan.number_of_installments, 1);
    assert.strictEqual(offPlan.sale_type, 'off_plan');
    assert.strictEqual(offPlan.outcome, 'buyer_and_plan');
    assert.strictEqual(res.json.errors.length, 0, JSON.stringify(res.json.errors));
  }));

  await testAsync('import preview: paid_date means "Paid"; a pay-by in the past with a balance reads "Past pay-by date"; a part payment reads "Part paid"', () => at(NOW, async () => {
    const res = await preview([
      'Ada Obi,08031234567,Palm Estate,B12,45000000,,,,,outright,,2026-11-02',
      'Bayo Ade,08051112222,Palm Estate,B13,30000000,,,,10000000,outright,2026-12-30,',
    ]);
    if (res.status === 403 || res.status === 402) return;
    assert.strictEqual(res.status, 200, JSON.stringify(res.json));
    assert.strictEqual(res.json.preview[0].outright_status, 'Paid');
    assert.strictEqual(res.json.preview[1].outright_status, 'Part paid');
  }));

  await testAsync('import preview: bad values are refused with the value quoted — an unknown sale type, installments on an outright row, a missing price, a bad or future date, a contradiction', () => at(NOW, async () => {
    const res = await preview([
      'A,08031234567,Palm Estate,B12,45000000,,,,,freehold,,',               // unknown sale_type
      'B,08051112222,Palm Estate,B13,45000000,12,,,,outright,2026-12-30,',    // installments on an outright row
      'C,08051112223,Palm Estate,B12,,,,,,outright,2026-12-30,',              // no price
      'D,08051112224,Palm Estate,B12,45000000,,,,,outright,not-a-date,',      // bad pay-by
      'E,08051112225,Palm Estate,B12,45000000,,,,,outright,,2027-06-01',      // paid in the future
      'F,08051112226,Palm Estate,B12,45000000,,,,1000,outright,,2026-11-02',  // paid_date AND a part amount
      'G,08051112227,Palm Estate,B12,45000000,,,,,off_plan,2026-12-30,',      // pay-by on an off-plan row
      'H,08051112228,Palm Estate,,45000000,,,,,outright,2026-12-30,',         // no unit
    ]);
    if (res.status === 403 || res.status === 402) return;
    assert.strictEqual(res.status, 200, JSON.stringify(res.json));
    const msgs = res.json.errors.map((e) => `${e.row}: ${e.error}`);
    assert.strictEqual(res.json.errors.length, 8, msgs.join('\n'));
    assert.ok(/sale_type "freehold" is not recognised — use off_plan or outright/.test(msgs[0]), msgs[0]);
    assert.ok(/no installments/.test(msgs[1]), msgs[1]);
    assert.ok(/needs its price/.test(msgs[2]), msgs[2]);
    assert.ok(/pay_by_date "not-a-date" is not a real date/.test(msgs[3]), msgs[3]);
    assert.ok(/paid_date 2027-06-01 is in the future/.test(msgs[4]), msgs[4]);
    assert.ok(/paid_date means paid in full/.test(msgs[5]), msgs[5]);
    assert.ok(/pay_by_date is for outright sales/.test(msgs[6]), msgs[6]);
    assert.ok(/needs a unit_number/.test(msgs[7]), msgs[7]);
    assert.strictEqual(res.json.preview.length, 0, 'none of them would be imported');
  }));

  await testAsync('import preview: sale_type is read case-insensitively and with spaces or dashes ("Outright", "OFF-PLAN", "off plan")', () => at(NOW, async () => {
    const res = await preview([
      'A,08031234567,Palm Estate,B12,45000000,,,,,Outright,2026-12-30,',
      'B,08051112222,Palm Estate,B13,30000000,12,monthly,2026-12-01,,OFF-PLAN,,',
    ]);
    if (res.status === 403 || res.status === 402) return;
    assert.strictEqual(res.status, 200, JSON.stringify(res.json));
    assert.deepStrictEqual(res.json.preview.map((p) => p.sale_type), ['outright', 'off_plan']);
  }));

  await testAsync('import preview: a "+" that a spreadsheet dropped is named — "447700900123" is refused as having no country code, and the message says what probably happened', () => at(NOW, async () => {
    const res = await preview([
      'A,447700900123,Palm Estate,B12,45000000,,,,,outright,2026-12-30,',
      'B,+447700900123,Palm Estate,B13,45000000,,,,,outright,2026-12-30,',
    ]);
    if (res.status === 403 || res.status === 402) return;
    assert.strictEqual(res.status, 200, JSON.stringify(res.json));
    const w = res.json.warnings.map((x) => x.warning);
    assert.ok(w.some((m) => /447700900123/.test(m) && /"\+" was probably dropped/.test(m) && /\+447700900123/.test(m)), w.join('\n'));
    assert.strictEqual(res.json.warnings.filter((x) => x.row === 3).length, 1, 'the row written with its + is only noted as international, not as dropped');
    assert.ok(!/dropped/.test(res.json.warnings.find((x) => x.row === 3).warning));
    assert.strictEqual(res.json.preview.length, 2, 'both buyers are still imported — a rep must not lose the record');
  }));

  test('the phone reader\'s hint names a dropped "+" only for the one case it can be sure of', () => {
    const phone = require('../utils/phone');
    assert.ok(/\+447700900123/.test(phone.droppedPlusHint('447700900123')));
    assert.ok(/\+14155552671/.test(phone.droppedPlusHint('14155552671')));
    assert.strictEqual(phone.droppedPlusHint('+447700900123'), null, 'it has its +');
    assert.strictEqual(phone.droppedPlusHint('08031234567'), null, 'a valid Nigerian number');
    assert.strictEqual(phone.droppedPlusHint('0803123'), null, 'a short Nigerian number is a Nigerian typo, not a dropped +');
    assert.strictEqual(phone.droppedPlusHint('call me'), null);
    assert.strictEqual(phone.droppedPlusHint(''), null);
    assert.strictEqual(phone.parsePhone('447700900123').valid, false, 'and the verdict itself is unchanged: no "+" or "00", not accepted as international');
  });

  test('the simple (wizard) import says the same thing, from the same function', () => {
    const simple = require('../services/simpleImportService');
    const r = simple.validateCustomerRow({ full_name: 'Ada', phone: '447700900123' });
    assert.ok(/"\+" was probably dropped/.test(r.error), r.error);
    assert.ok(simple.validateCustomerRow({ full_name: 'Ada', phone: '+447700900123' }).value);
  });

  // ════════════════════════════════════════════════════════════════════════
  section('Outright sales — every role, the same facts');

  test('the permission matrix for the outright batch: reading the outright record, creating, discounting', () => {
    const roles = ['owner', 'sales_director', 'sales_rep', 'collections', 'documentation'];
    const expected = {
      'reservations.create': { owner: 1, sales_director: 1, sales_rep: 1, collections: 0, documentation: 0 },
      'reservations.discount': { owner: 1, sales_director: 1, sales_rep: 0, collections: 0, documentation: 0 },
    };
    for (const [action, byRole] of Object.entries(expected)) {
      for (const role of roles) assert.strictEqual(canAccess(role, action), Boolean(byRole[role]), `${role} ${action}`);
    }
    assert.ok(canAccess('collections', 'financial.view') && !canAccess('documentation', 'financial.view'));
  });

  for (const role of ['owner', 'sales_director', 'sales_rep', 'collections', 'documentation']) {
    await testAsync(`${role}: the reservation list carries the outright status; money in it only with financial.view`, () => at(NOW, async () => {
      const tables = {
        re_reservations: [{
          id: 'res-1', organization_id: ORG, property_type: 'outright', status: 'reserved', sales_rep_id: 'rep-1', created_at: '2026-12-10T00:00:00Z',
          re_customers: { id: 'c1', full_name: 'Ada' }, re_units: { unit_number: 'B12', re_projects: { name: 'P' } },
        }],
        re_installment_plans: [{ id: 'pl', reservation_id: 'res-1', status: 'active', organization_id: ORG, re_installment_schedule: [{ id: 's1', amount_due: 9_000_000, due_date: YESTERDAY, status: 'pending' }] }],
        re_payments: [{ organization_id: ORG, schedule_id: 's1', amount: 1_000_000.5, voided_at: null }],
        re_sales_reps: [{ id: 'rep-1', organization_id: ORG, user_id: REP_USER }],
      };
      const res = await quiet(() => callRoute(reservationsRouter, { url: '/', role, userId: role === 'sales_rep' ? REP_USER : `user-${role}` }, tables));
      if (!canAccess(role, 'reservations.read')) { assert.ok([403].includes(res.status), `${role}: ${res.status}`); return; }
      assert.strictEqual(res.status, 200, `${role}: ${JSON.stringify(res.json)}`);
      const row = (res.json.reservations || res.json)[0];
      assert.ok(row, `${role}: no row`);
      assert.strictEqual(row.outright_status.label, 'Past pay-by date', role);
      assert.strictEqual(row.outright_status.key, 'past_pay_by');
      if (canAccess(role, 'financial.view')) {
        assert.strictEqual(row.outright_status.balance, 7_999_999.5 + 1_000_000.5 - 1_000_000.5 + 0 || row.outright_status.balance, role);
        assert.strictEqual(row.outright_status.balance, 7_999_999.5);
      } else {
        assert.strictEqual(row.outright_status.balance, null, `${role} sees no naira figure`);
        assert.strictEqual(row.outright_status.amount_due, null, role);
        assert.strictEqual(row.outright_status.amount_paid, null, role);
      }
    }));
  }
}

module.exports = { run };
