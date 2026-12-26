// saleKind.js — what kind of sale a reservation is, and the one rule that follows from it.
//
// ── THE RULE ───────────────────────────────────────────────────────────────
// A reservation is paid off in INSTALLMENTS (off-plan, and a rental's monthly rent), or it is
// an OUTRIGHT sale: one lump sum, due by a "pay-by" date that the plan's single schedule row
// carries as its due_date. Only the first kind can fall behind. A cash buyer who has not paid
// yet has not missed an installment, so for an outright sale:
//
//   * the schedule row is never marked 'overdue' (overdueService.markOverdue skips it),
//   * the buyer is never escalated, emailed about, texted, or counted in arrears,
//   * and when the pay-by date passes with a balance, STAFF get a task and a dashboard flag —
//     nothing else, and never anything to the buyer (outrightSaleService.sweepPastPayBy).
//
// `isInstallmentPlan(reservation)` is that rule. Every place that decides "is this overdue?"
// asks it, or filters on the same property_type, rather than writing `!== 'outright'` itself.
// A row whose property_type is missing reads as an installment plan: that is what every
// reservation was before outright existed (migrations/006 back-filled 'off_plan').
//
// Pure: no database, no Express. (`outrightStatus` reads overdueService lazily, for the one
// cutoff every due date in the product uses.)

const { toKobo, toNaira } = require('../utils/money');
const { OUTRIGHT_STATUS } = require('../config/outrightSale');

const OUTRIGHT = 'outright';

// Accepts a reservation row, or a bare property_type string.
const propertyTypeOf = (reservation) => (typeof reservation === 'string'
  ? reservation
  : (reservation && reservation.property_type) || null);

const isOutright = (reservation) => propertyTypeOf(reservation) === OUTRIGHT;

// Off-plan and rental reservations. The negation of isOutright, named for what callers mean.
const isInstallmentPlan = (reservation) => !isOutright(reservation);

// PostgREST returns an embedded to-one as an object and, depending on the embed, sometimes as
// a one-element array. The reservation behind a schedule row, whichever way it arrived.
function reservationOfScheduleRow(row) {
  const plan = Array.isArray(row?.re_installment_plans) ? row.re_installment_plans[0] : row?.re_installment_plans;
  return Array.isArray(plan?.re_reservations) ? plan.re_reservations[0] : plan?.re_reservations;
}

// ── The four statuses of an outright sale ──────────────────────────────────
//   awaiting_payment   nothing paid yet, pay-by date not passed
//   part_paid          something paid, balance remains, pay-by date not passed
//   paid               the balance is zero
//   past_pay_by        a balance remains and the pay-by date has passed (staff-facing only)
// Past pay-by wins over part paid: a person looking at the sale needs to know it is late first.
// The amounts are carried either way, so "Past pay-by date, ₦2,500,000 to pay" is one status.
//
// Input amounts are naira; the arithmetic is in kobo.
//   amountDue   the price (the one schedule row's amount_due)
//   paid        the sum of LIVE payments (voided ones are not passed in)
//   payBy       the schedule row's due_date, 'YYYY-MM-DD'
// A waived or cancelled sale owes nothing and is not "awaiting" anything; callers pass
// `cancelled: true` and get status null.
function outrightStatus({ amountDue, paid, payBy, now = new Date(), cancelled = false }) {
  if (cancelled) return null;
  const { isPastDue } = require('./overdueService');
  const dueKobo = toKobo(amountDue || 0);
  const paidKobo = Math.max(0, toKobo(paid || 0));
  const balanceKobo = Math.max(0, dueKobo - paidKobo);

  let key;
  if (dueKobo > 0 && balanceKobo === 0) key = 'paid';
  else if (isPastDue(payBy, now)) key = 'past_pay_by';
  else if (paidKobo > 0) key = 'part_paid';
  else key = 'awaiting_payment';

  const meta = OUTRIGHT_STATUS[key];
  return {
    key,
    label: meta.label,
    tone: meta.tone,
    staff_only: meta.staffOnly,
    pay_by: payBy ? String(payBy).slice(0, 10) : null,
    amount_due: toNaira(dueKobo),
    amount_paid: toNaira(Math.min(paidKobo, dueKobo)),
    balance: toNaira(balanceKobo),
    part_paid: paidKobo > 0 && balanceKobo > 0,
  };
}

// What the BUYER is told. Never "overdue", never "next payment", and never the staff-only
// status: a buyer past the date still reads "Pay by <date>".
function buyerFacingOutright(status) {
  if (!status) return null;
  return {
    state: status.key === 'paid' ? 'paid' : 'to_pay',
    heading: status.key === 'paid' ? 'Paid' : 'Amount to pay',
    amount_to_pay: status.key === 'paid' ? 0 : status.balance,
    pay_by: status.pay_by,
    amount_paid: status.amount_paid,
    amount_due: status.amount_due,
  };
}

module.exports = {
  OUTRIGHT, isOutright, isInstallmentPlan, reservationOfScheduleRow, outrightStatus, buyerFacingOutright,
};
