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

function parseCsv(text) {
  const input = String(text || '').replace(/^﻿/, '');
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

    if (char === ',') { row.push(field); field = ''; i += 1; continue; }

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

// Accepts the three date shapes a Nigerian spreadsheet actually contains:
// 2026-03-01, 01/03/2026 (day first — the local convention) and 1 March 2026.
function parseDate(value) {
  const raw = String(value || '').trim();
  if (!raw) return null;

  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw;

  const slash = /^(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{4})$/.exec(raw);
  if (slash) {
    const [, day, month, year] = slash;
    return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  }

  // "1 March 2026" parses as LOCAL midnight; toISOString() would turn that
  // into the previous day on any server east of UTC (Lagos is UTC+1). A value
  // with no time in it is a calendar date: read its own year/month/day back.
  // A value that does carry a time (an exported timestamp) is an instant, and
  // its day is the Lagos day it fell on.
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) return null;
  if (/\d:\d/.test(raw)) return lagosDateOf(parsed);
  const pad = (n) => String(n).padStart(2, '0');
  return `${parsed.getFullYear()}-${pad(parsed.getMonth() + 1)}-${pad(parsed.getDate())}`;
}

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
  parseCsv, parseCsvToObjects, parseAmount, parseDate, normalizeHeader,
  toCsv, quoteField,
};
