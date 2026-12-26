// amount.js — what an amount of naira typed by a person (or sent by a client) may look like.
//
// ONE RULE, EVERYWHERE: a money amount is a plain decimal. Digits, at most one dot, at most two
// decimal places. No exponent, no sign, no spaces, no thousands separators. "250000" and
// "250000.50" are amounts; "5e26", "-5", "+5", "1,000", "1 000", "0x10", ".5", "5." and
// "250000.505" are not. Zero is refused unless the field says it may be zero, and nothing above
// MAX_NAIRA is an amount.
//
// The judge itself lives in frontend/amount.js — a browser script that is also a Node module, like
// frontend/phone.js — so the form that accepts an amount and the route that refuses one are the
// same code. This file is the server's door onto it: it adds the thrown AmountError (a 400, never a
// 500), the percentage reader and the spreadsheet-cell reader. Do not write a second parser here or
// anywhere else; extend that file.
//
// Why it exists (cleanup item 1, 2026-12-20). The Record payment form was a `type="number"` input,
// which by design accepts the letter "e": "5e26" is a valid floating-point number to a browser, and
// `Number("5e26")` is a finite 5e+26 that every route here took for a very large amount. Routes
// only asked "is it finite and above zero". The one that reached the database (manual payments)
// cast `round(p_amount * 100)::bigint` in migration 094 and answered 500 for anything beyond about
// ₦9.2e16; the others stored whatever fit or failed in the driver. A 400 with a sentence a person
// can act on is the answer to all of them, decided in one place.
//
// PURE: no database, no Express, no environment. Money arithmetic goes through utils/money.js.

const core = require('../../frontend/amount.js');
const { toNaira } = require('./money');

const { MAX_NAIRA, MAX_KOBO, HINT } = core;

// A refusal. statusCode 400 and an application code, so errorHandler answers
// { success: false, error, code: 'INVALID_AMOUNT' } and never a 500.
class AmountError extends Error {
  constructor(message, reason) {
    super(message);
    this.name = 'AmountError';
    this.statusCode = 400;
    this.code = 'INVALID_AMOUNT';
    this.reason = reason;
  }
}

// Judges one value. Never throws.
//   → { ok: true, naira, kobo }
//   → { ok: false, reason: 'missing' | 'not_plain' | 'too_many_decimals' | 'zero' | 'too_large' }
function inspect(value, { max = MAX_NAIRA, allowZero = false } = {}) {
  const r = core.inspect(value, { max, allowZero });
  return r.ok ? { ok: true, naira: toNaira(r.kobo), kobo: r.kobo } : r;
}

// The sentence for a refusal, ending with the example. `field` names the thing ("amount",
// "list_price"); the screen passes its own label.
function messageFor(reason, { field = 'amount', max = MAX_NAIRA } = {}) {
  return core.messageFor(reason, { field, max });
}

// An amount from a request body or a form: the naira figure (two decimals, exact), or a thrown
// AmountError. With `required: false`, an absent value (undefined, null, '') is null, not an error;
// a present one is judged like any other.
function parseNaira(value, { field = 'amount', max = MAX_NAIRA, allowZero = false, required = true } = {}) {
  const r = inspect(value, { max, allowZero });
  if (r.ok) return r.naira;
  if (r.reason === 'missing' && !required) return null;
  throw new AmountError(messageFor(r.reason, { field, max }), r.reason);
}

// A percentage (a commission rate, a split, a VAT rate): the same plain-decimal rule, two decimals
// at most, between `min` and `max` inclusive. Not money, but it was read with a bare Number() in the
// same routes and 5e1 read as 50.
const PLAIN = /^\d+(\.\d+)?$/;
function parsePercent(value, { field = 'rate', min = 0, max = 100, required = true } = {}) {
  if (value === undefined || value === null || value === '') {
    if (!required) return null;
    throw new AmountError(`${field} is required: a percentage between ${min} and ${max}, like 2.5.`, 'missing');
  }
  const text = core.textOf(value);
  const refuse = (why) => new AmountError(`${field} must be a percentage between ${min} and ${max}${why}, like 2.5.`, 'not_plain');
  if (text === null || !PLAIN.test(text)) {
    throw refuse(' written as plain digits with at most one decimal point (no sign, comma, space or exponent)');
  }
  const fraction = text.split('.')[1] || '';
  if (fraction.length > 2) throw refuse(' with at most 2 decimal places');
  const n = Number(text);
  if (!(n >= min && n <= max)) throw refuse('');
  return n;
}

// ── A money cell in an uploaded spreadsheet ────────────────────────────────────────────────────
// A spreadsheet is written for people: "₦1,500,000.00", "₦ 250,000", "NGN250000", " 500,000 ". The
// cleaning (spaces, one ₦/N/NGN marker at the front, properly grouped thousands commas, zeros past
// the second decimal) and then the strict rule are ONE function, cell() in frontend/amount.js, so
// the import screen's preview and the route that really imports cannot disagree; what it refuses
// ("5E+26", "-5", "$5", "50,0000", "250000.505", text) is documented there.
// → the same shape as inspect(), plus `message` when refused.
function moneyCell(value, { field = 'amount', max = MAX_NAIRA, allowZero = false } = {}) {
  const r = core.cell(value, { max, allowZero });
  if (r.ok) return { ok: true, naira: toNaira(r.kobo), kobo: r.kobo };
  return { ...r, message: core.cellMessage(r.reason, { field, max }) };
}

module.exports = {
  MAX_NAIRA, MAX_KOBO, HINT,
  AmountError, inspect, messageFor, parseNaira, parsePercent, moneyCell,
};
