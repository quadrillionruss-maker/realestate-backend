// src/utils/moneyRedaction.js — naira figures out of free-form records, for a
// role without financial.view (Documentation: "never sees a naira figure").
//
// The structured views strip named columns (customers.js / reservations.js
// stripFinancials). This is for the records that carry money as DATA — an audit
// entry's summary and metadata, a project timeline event — where the column
// list is not fixed (audit C1-M4). A value is set to null rather than removed,
// the same as stripFinancials: the screen still shows that something happened.

// Words that name a money value, matched against the parts of a key
// ("plan_total_amount" → plan, total, amount).
const MONEY_WORDS = new Set([
  'amount', 'amounts', 'price', 'total', 'totals', 'balance', 'owed', 'outstanding', 'overdue',
  'commission', 'naira', 'kobo', 'settlement', 'rent', 'overpayment', 'fee', 'vat', 'discount',
  'deposit', 'cost', 'paid', 'collected', 'value', 'cash',
]);

// A key ENDING in one of these counts, dates, rates or names something — it is
// not a sum of money even when an earlier part is a money word: overdue_count,
// paid_at, total_buyers, discount_percent, commission_id.
const NOT_MONEY_ENDINGS = new Set([
  'count', 'counts', 'days', 'months', 'years', 'rate', 'percent', 'pct', 'id', 'ids',
  'at', 'on', 'date', 'dates', 'number', 'buyers', 'units', 'installments', 'rows',
  'reservations', 'type', 'status', 'score', 'band', 'label', 'name',
]);

function isMoneyKey(key) {
  const parts = String(key).toLowerCase().split(/[^a-z]+/).filter(Boolean);
  if (!parts.length || NOT_MONEY_ENDINGS.has(parts[parts.length - 1])) return false;
  return parts.some((part) => MONEY_WORDS.has(part));
}

// A summary sentence quoting a figure: "₦500,000 payment voided", "NGN 2m".
function textHasMoney(text) {
  return typeof text === 'string' && /₦|\bNGN\b|\bnaira\b/i.test(text);
}

// A copy with every money-named value set to null, at any depth.
function redactMoney(value) {
  if (Array.isArray(value)) return value.map(redactMoney);
  if (value === null || typeof value !== 'object') return value;
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = isMoneyKey(k) ? null : (textHasMoney(v) ? null : redactMoney(v));
  }
  return out;
}

module.exports = { redactMoney, isMoneyKey, textHasMoney };
