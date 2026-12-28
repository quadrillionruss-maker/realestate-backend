// csv.js — an RFC 4180 parser, in about sixty lines.
//
// Written rather than installed on purpose. This service has no dependency it
// does not need, and the entire surface used here is: quoted fields, embedded
// commas, embedded newlines, and escaped double quotes. A parser for that is
// smaller than the argument about which library to add.
//
// Two things it handles that a `split(',')` does not, and that real exports
// from Excel and Google Sheets contain constantly:
//   "Okonkwo, Adeyemi",08031234567      → one field, not two
//   "He said ""Friday""",5000000        → a literal double quote
//
// Also strips the UTF-8 BOM Excel writes at the front of every file it saves
// as CSV, which otherwise turns the first header into "﻿full_name" and
// makes column matching fail for reasons nobody can see.

const { lagosDateOf } = require('./lagosTime');

// Excel writes semicolons (or tabs, on "Text (Tab delimited)") where the machine's list
// separator says so. Judged from the header row alone, outside quotes; comma on a tie.
function detectDelimiter(input) {
  const counts = { ',': 0, ';': 0, '\t': 0 };
  let inQuotes = false;
  for (const char of input) {
    if (char === '"') { inQuotes = !inQuotes; continue; }
    if (!inQuotes && char === '\n') break;
    if (!inQuotes && counts[char] !== undefined) counts[char] += 1;
  }
  return [';', '\t'].reduce((best, d) => (counts[d] > counts[best] ? d : best), ',');
}

function parseCsv(text) {
  const input = String(text || '').replace(/^﻿/, '');
  const delimiter = detectDelimiter(input);
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  let i = 0;

  while (i < input.length) {
    const char = input[i];

    if (inQuotes) {
      if (char === '"') {
        // "" inside a quoted field is one literal quote.
        if (input[i + 1] === '"') { field += '"'; i += 2; continue; }
        inQuotes = false; i += 1; continue;
      }
      field += char; i += 1; continue;
    }

    if (char === '"') { inQuotes = true; i += 1; continue; }

    if (char === delimiter) { row.push(field); field = ''; i += 1; continue; }

    if (char === '\r') { i += 1; continue; } // CRLF → LF
    if (char === '\n') { row.push(field); rows.push(row); row = []; field = ''; i += 1; continue; }

    field += char; i += 1;
  }

  // A file that does not end in a newline still has a last row.
  if (field.length || row.length) { row.push(field); rows.push(row); }

  // Drop blank trailing lines, which every spreadsheet export has at least one of.
  return rows.filter((r) => r.some((cell) => String(cell).trim().length));
}

// Header row → objects. Headers are normalized so "Full Name", "full_name" and
// "FULL NAME" all land on the same key: a developer filling in a template
// should not have to match our capitalization.
const normalizeHeader = (header) =>
  String(header || '').trim().toLowerCase().replace(/[\s-]+/g, '_').replace(/[^a-z0-9_]/g, '');

function parseCsvToObjects(text) {
  const rows = parseCsv(text);
  if (!rows.length) return { headers: [], records: [] };

  const headers = rows[0].map(normalizeHeader);
  const records = rows.slice(1).map((row, index) => {
    const record = { __row: index + 2 }; // +2: 1-indexed, and the header is row 1
    headers.forEach((header, column) => {
      if (header) record[header] = String(row[column] ?? '').trim();
    });
    return record;
  });

  return { headers, records };
}

// "₦2,500,000.00" → 2500000. Developers paste amounts straight out of their
// own spreadsheets, currency symbol and thousands separators included.
// AUDIT FIX (N4) — a Nigerian spreadsheet often writes an amount with the
// letter prefix a keyboard can actually type ("N45,000,000", "NGN45,000,000")
// rather than the ₦ glyph itself, which this used to leave unstripped —
// "N45000000" is not a number, so the whole row failed to parse. Stripped as
// a leading PREFIX only (never every "N" in the string), so a genuine digit
// sequence is never touched.
//
// `cleaned === ''` guards a second, sharper-edged case this same prefix
// stripping would otherwise open up: a cell containing ONLY currency
// notation ("₦", "N", "NGN") with no digits at all strips down to nothing,
// and `Number('')` is 0 in JavaScript — a stray currency symbol would
// otherwise silently read as a real, valid zero amount instead of "not a
// number".
function parseAmount(value) {
  if (value == null || value === '') return null;
  const withoutPrefix = String(value).trim().replace(/^(NGN|N|₦|\$)\s*/i, '');
  const cleaned = withoutPrefix.replace(/[₦$,\s]/g, '');
  if (cleaned === '') return null;
  const number = Number(cleaned);
  return Number.isFinite(number) ? number : null;
}

// Dates as a Nigerian spreadsheet writes them: 2026-03-01, 01/03/2026 or 01/03/26
// (day first — the local convention), 1 March 2026, 15th January 2025, 1-Mar-26.
// Only a real calendar date comes back. There is no fallback to `new Date(text)`:
// it reads 01/03/25 as 3 January, turns 31/02 into another day and takes a
// spreadsheet's serial number (45667) for a year.
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june',
  'july', 'august', 'september', 'october', 'november', 'december'];

function monthNumber(word) {
  const w = String(word).toLowerCase();
  const index = MONTHS.findIndex((m) => m === w || m.slice(0, 3) === w || (w === 'sept' && m === 'september'));
  return index < 0 ? null : index + 1;
}

function calendarDate(year, month, day) {
  let y = Number(year);
  if (String(year).length === 2) y += 2000;
  const m = Number(month);
  const d = Number(day);
  if (!m || y < 1990 || y > 2100) return null;
  const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  const daysInMonth = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1];
  if (!daysInMonth || d < 1 || d > daysInMonth) return null;
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

function parseDate(value) {
  let raw = String(value || '').trim();
  if (!raw) return null;

  // An exported timestamp is an instant: its day is the Lagos day it fell on.
  const stamp = /^(\d{4})-(\d{2})-(\d{2})[T ]\d{1,2}:\d{2}/.exec(raw);
  if (stamp) {
    const day = calendarDate(stamp[1], stamp[2], stamp[3]);
    const instant = new Date(raw);
    if (!day) return null;
    return Number.isNaN(instant.getTime()) ? day : lagosDateOf(instant);
  }

  raw = raw.replace(/\s+\d{1,2}:\d{2}(:\d{2})?(\s*[ap]m)?$/i, '')
    .replace(/^(mon|tue|wed|thu|fri|sat|sun)[a-z]*,?\s+/i, '');

  let match = /^(\d{4})([\/.-])(\d{1,2})\2(\d{1,2})$/.exec(raw);
  if (match) return calendarDate(match[1], match[3], match[4]);
  match = /^(\d{1,2})([\/.-])(\d{1,2})\2(\d{4}|\d{2})$/.exec(raw);
  if (match) return calendarDate(match[4], match[3], match[1]);
  match = /^(\d{1,2})(?:st|nd|rd|th)?[\s-]+([a-z]{3,})\.?,?[\s-]+(\d{4}|\d{2})$/i.exec(raw);
  if (match) return calendarDate(match[3], monthNumber(match[2]), match[1]);
  match = /^([a-z]{3,})\.?[\s-]+(\d{1,2})(?:st|nd|rd|th)?,?[\s-]+(\d{4})$/i.exec(raw);
  if (match) return calendarDate(match[3], monthNumber(match[1]), match[2]);
  return null;
}

// Why a filled-in date cell was refused, for the person who has to correct it.
function dateProblem(field, value) {
  const raw = String(value || '').trim();
  if (/^\d{5}(\.\d+)?$/.test(raw)) {
    return `${field} "${raw}" is a spreadsheet's internal number, not a date — format that column as a date and save the file again.`;
  }
  return `${field} "${raw}" is not a real date — write it day/month/year, e.g. 05/06/2025 for 5 June 2025.`;
}

// What people type into a cell that has nothing to put in it. An optional email of "n/a" is a
// blank one: kept as typed it rejects the row in one import and, in the other, was a shared key
// that made two different buyers one.
const PLACEHOLDER_CELL = /^(n\.?\s*\/?\s*a\.?|nil|nill|none|null|not available|not applicable|no e-?mail|no phone|-+|–+|—+|\.+|x{2,})$/i;
const blankIfPlaceholder = (value) => {
  const text = String(value == null ? '' : value).trim();
  return PLACEHOLDER_CELL.test(text) ? '' : text;
};

// ── Writing ────────────────────────────────────────────────────────────────
// The other direction: a developer must be able to get their data OUT. Without
// it their buyer list is locked inside somebody else's Supabase project, which
// is a reason not to adopt the product in the first place.

// A value beginning with = + - @ (or a tab/CR) is read by Excel/Sheets as the
// start of a formula, not as text — a free-text field like a buyer's name is
// exactly where a hostile or accidentally-pasted "=HYPERLINK(...)" ends up,
// and it exports byte-for-byte without this. RFC 4180 quoting below does not
// protect against it on its own: spreadsheet software applies formula
// detection to a cell's content AFTER unquoting it, not before. Prefixing
// with an apostrophe is the standard mitigation (CWE-1236) — it forces the
// cell to render as literal text.
function neutralizeFormula(s) {
  return /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
}

// Quote only when needed, and double any embedded quote — the same RFC 4180
// rules the parser above reads.
function quoteField(value) {
  if (value == null) return '';
  const s = neutralizeFormula(String(value));
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

// `columns` is [[header, pick], …]. An array of pairs rather than an object so
// column ORDER is explicit — a spreadsheet whose columns move between exports
// breaks every formula somebody built on top of it.
function toCsv(columns, rows) {
  const header = columns.map(([label]) => quoteField(label)).join(',');
  const body = (rows || []).map((row) =>
    columns.map(([, pick]) => quoteField(typeof pick === 'function' ? pick(row) : row[pick])).join(',')
  );

  // A BOM, deliberately. Excel on Windows reads a UTF-8 CSV as the system
  // codepage without one, which turns every ₦ into a mojibake pair — in a file
  // whose entire purpose is Naira amounts. CRLF for the same reason.
  return '﻿' + [header, ...body].join('\r\n') + '\r\n';
}

module.exports = {
  parseCsv, parseCsvToObjects, parseAmount, parseDate, dateProblem, detectDelimiter, blankIfPlaceholder, normalizeHeader,
  toCsv, quoteField,
};
