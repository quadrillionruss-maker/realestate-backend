// phoneState.js — what gets STORED next to a buyer's phone number.
//
// The reading of a number is not done here: frontend/phone.js (src/utils/phone.js)
// is the one parser. This only names the result in the three states the database
// keeps (re_customers.phone_status, migrations/114) and the one normalised form
// (re_customers.phone_e164, migrations/115: "+2348031234567").
//
//   valid_ng                  a valid Nigerian number
//   international_unverified  a plausible number from another country
//   invalid                   neither — never sent to
//
// A blank number has no state at all (both columns NULL).
const phone = require('./phone');

const STATUS = Object.freeze({
  VALID_NG: 'valid_ng',
  INTERNATIONAL: 'international_unverified',
  INVALID: 'invalid',
});

// raw → { original, status|null, e164|null, digits|null, message|null, sendable }
function stateOf(raw) {
  const p = phone.parsePhone(raw);
  const blank = p.kind === 'empty';
  let status = null;
  if (p.valid) status = p.kind === 'nigerian' ? STATUS.VALID_NG : STATUS.INTERNATIONAL;
  else if (!blank) status = STATUS.INVALID;
  return {
    original: raw == null ? null : String(raw),
    status,
    e164: p.valid ? p.e164 : null,
    digits: p.valid ? p.digits : null,
    message: p.valid || blank ? null : p.message,
    reason: p.valid || blank ? null : p.reason,
    sendable: p.valid,
    blank,
  };
}

// The two derived columns for an insert or update of `phone`. `phone` itself is
// never touched by this: the original stays exactly as it was entered.
function columnsFor(raw) {
  const s = stateOf(raw);
  return { phone_e164: s.e164, phone_status: s.status };
}

module.exports = { STATUS, stateOf, columnsFor };
