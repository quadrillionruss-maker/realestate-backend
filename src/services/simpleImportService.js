// simpleImportService.js — server-side validation for the CSV import wizard
// (MW-1): POST /customers/import and POST /units/import.
//
// The wizard validates in the browser first, to show a preview, but none of
// that is trusted: every row is checked again here. A row that fails is
// skipped with a reason, never fatal to the rest of the import.
//
// This is the simple, contact-list import. routes/imports.js remains the
// full-history one (buyer + unit + plan + amount paid to date) and is
// unchanged.
//
// No database client and no Express in here (fetchAllPages takes its query
// as a function), so the rules are unit-tested directly
// (src/test/logic.test.js, "CSV import wizard").

const { moneyCell } = require('../utils/amount');
const phoneRules = require('../utils/phone');
const { blankIfPlaceholder } = require('../utils/csv');

const MAX_ROWS = 5000;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const text = (v, max) => {
  const s = v == null ? '' : String(v).trim();
  return max ? s.slice(0, max) : s;
};

// Phone rules are not written here: src/utils/phone.js is the one place a number is
// judged (see frontend/phone.js for the rules). Nigerian numbers normalise to
// 234 + 10 digits starting 7, 8 or 9; a plausible number from another country,
// written with + or 00, is accepted as "international, not verified". Returns the
// normalised digits, or null when the number is not usable.
function normalizePhone(raw) {
  return phoneRules.toWhatsAppDigits(raw);
}

// One customer row → { value } or { error }. Name and phone are required
// (a buyer nobody can call is not yet a usable record); email is optional,
// but must look like an email when present.
function validateCustomerRow(row) {
  const fullName = text(row?.full_name, 200);
  const phoneRaw = blankIfPlaceholder(text(row?.phone, 40));
  const email = blankIfPlaceholder(text(row?.email, 254));
  if (!fullName) return { error: 'missing required field: name' };
  if (!phoneRaw) return { error: 'missing required field: phone' };
  const parsed = phoneRules.parsePhone(phoneRaw);
  if (!parsed.valid) {
    const hint = phoneRules.droppedPlusHint(phoneRaw);
    return { error: `invalid phone number "${phoneRaw}": ${parsed.message}${hint ? ' ' + hint : ''}` };
  }
  if (email && !EMAIL_RE.test(email)) return { error: `invalid email: "${email}"` };
  // `phone` stays exactly as entered; the normalised form and its state are kept
  // beside it (the database derives the stored columns from `phone` itself).
  return { value: { full_name: fullName, phone: phoneRaw, phone_normalized: parsed.digits, phone_status: parsed.kind === 'nigerian' ? 'valid_ng' : 'international_unverified', email: email || null } };
}

// One unit row → { value } or { error }. unit_number and price required;
// block optional (migrations/095).
function validateUnitRow(row) {
  const unitNumber = text(row?.unit_number, 60);
  const block = text(row?.block, 60);
  const priceRaw = text(row?.list_price ?? row?.price, 60);
  if (!unitNumber) return { error: 'missing required field: unit_number' };
  if (!priceRaw) return { error: 'missing required field: price' };
  // The one amount rule for a spreadsheet cell (utils/amount.js): "₦45,000,000" reads, "5E+26",
  // "-5" and "250000.505" do not. A zero stays allowed here, as it always was for an import.
  const cell = moneyCell(priceRaw, { field: 'price', allowZero: true });
  if (!cell.ok) {
    return { error: cell.reason === 'too_large' ? `price out of range: "${priceRaw}"` : `invalid price: "${priceRaw}" — ${cell.message}` };
  }
  return { value: { unit_number: unitNumber, block: block || null, list_price: cell.naira } };
}

// Validates every row, then drops duplicates — within the file, and against
// `existingKeys` (what is already in the workspace/project). Row numbers in
// errors are 1-based data rows, matching the wizard's preview.
//   kind: 'customers' (key: normalized phone) | 'units' (key: unit number)
function validateRows(kind, rows, existingKeys = new Set()) {
  const validate = kind === 'units' ? validateUnitRow : validateCustomerRow;
  const keyOf = kind === 'units'
    ? (v) => v.unit_number.toLowerCase()
    : (v) => v.phone_normalized;
  const duplicateMessage = kind === 'units'
    ? (v) => `unit_number "${v.unit_number}" already exists in this project`
    : (v) => `a buyer with phone ${v.phone} already exists`;

  const valid = [];
  const errors = [];
  const seen = new Set();
  (rows || []).forEach((row, index) => {
    const n = index + 1;
    const { value, error } = validate(row);
    if (error) { errors.push({ row: n, error }); return; }
    const key = keyOf(value);
    if (existingKeys.has(key)) { errors.push({ row: n, error: duplicateMessage(value) }); return; }
    if (seen.has(key)) { errors.push({ row: n, error: 'duplicate of an earlier row in this file' }); return; }
    seen.add(key);
    valid.push(value);
  });
  return { valid, errors };
}

// PostgREST caps a single select (1,000 rows by default), so "every existing
// phone in this workspace" has to be read in pages or duplicates past the
// first thousand slip through. `page(from, to)` runs one ranged query —
// the caller supplies it, so this file still never touches the database.
async function fetchAllPages(page, pageSize = 1000) {
  const out = [];
  for (let from = 0; ; from += pageSize) {
    const { data, error } = await page(from, from + pageSize - 1);
    if (error) throw error;
    out.push(...(data || []));
    if (!data || data.length < pageSize) return out;
  }
}

module.exports = { MAX_ROWS, normalizePhone, validateCustomerRow, validateUnitRow, validateRows, fetchAllPages };
