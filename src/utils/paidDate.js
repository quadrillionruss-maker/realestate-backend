// paidDate.js — how "we do not know when this money was paid" is written down.
//
// A history import used to date every payment on the installment's DUE date, which is a
// guess presented as a fact (it put money in months nobody paid it, and some in the
// future). A payment whose date the file does not give now carries this one instant.
//
// It is a marker, never a date: every screen and export shows "Date unknown" for it
// (isUndated), all-time totals include it, and period figures leave it out. It is far in
// the past on purpose, so any "since <date>" filter excludes it without having to know.
// No migration is needed: re_payments.paid_at is NOT NULL, and this keeps it so.
const UNDATED_PAID_AT = '1970-01-01T00:00:00.000Z';

const isUndated = (paymentOrValue) => {
  const value = paymentOrValue && typeof paymentOrValue === 'object' && !(paymentOrValue instanceof Date)
    ? paymentOrValue.paid_at : paymentOrValue;
  return Boolean(value) && Date.parse(value) === 0;
};

module.exports = { UNDATED_PAID_AT, isUndated };
