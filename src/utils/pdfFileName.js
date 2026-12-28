// pdfFileName.js — the name a PDF is saved under, everywhere one is served.
// Pure: the caller passes values from the record the PDF was built from, never
// from the request.

// Switch off to leave buyers' names out of every file name.
const INCLUDE_BUYER_NAME = true;

const MAX_LENGTH = 120;

const DOC_TYPE_LABELS = {
  receipt: 'Receipt',
  statement: 'Statement',
  demand_letter: 'Demand letter',
  allocation_letter: 'Allocation letter',
  deed_of_assignment: 'Deed of assignment',
  subscriber_agreement: 'Subscriber agreement',
  power_of_attorney: 'Power of attorney',
  financing_letter: 'Financing letter',
  handover_certificate: 'Handover certificate',
  lease_agreement: 'Lease agreement',
  investor_report: 'Investor report',
  commission_statement: 'Commission statement',
  document: 'Document',
  other: 'Document',
};

// Letters of any language (with their marks), digits, spaces and . _ - only.
function clean(value) {
  return String(value ?? '')
    .normalize('NFC')
    // Variation selectors are "marks" to Unicode, but they belong to emoji.
    .replace(/[\uFE00-\uFE0F\u{E0100}-\u{E01EF}]/gu, '')
    // O'Brien stays one word; every other refused character becomes a space.
    .replace(/['’‘`"“”]/g, '')
    .replace(/[^\p{L}\p{M}\p{N} ._-]+/gu, ' ')
    // A mark with no letter under it is not part of anybody's name.
    .replace(/(?<!\p{L}\p{M}*)\p{M}+/gu, '')
    .replace(/ +/g, ' ')
    .replace(/^[ .]+|[ .]+$/g, '');
}

const length = (s) => Array.from(s).length;
const cut = (s, n) => Array.from(s).slice(0, Math.max(0, n)).join('').replace(/[ .\-_]+$/g, '');

// "Receipt <number> - <buyer>.pdf", "Statement - <buyer> - <date>.pdf", and the
// same shape for every other document. An empty name is left out, so what
// remains is the type with its receipt number or date. When the whole is too
// long it is the buyer's name that is shortened, never the number or the date.
function pdfFileName({ type, number, buyerName, date, includeBuyerName = INCLUDE_BUYER_NAME } = {}) {
  const label = DOC_TYPE_LABELS[type] || clean(String(type || '').replace(/_/g, ' ')) || 'Document';
  const head = [label, clean(number)].filter(Boolean).join(' ');
  const tail = clean(date);
  let name = includeBuyerName ? clean(buyerName) : '';

  const fixed = length([head, tail].filter(Boolean).join(' - ')) + '.pdf'.length;
  if (name) name = cut(name, MAX_LENGTH - fixed - ' - '.length);

  const stem = [head, name, tail].filter(Boolean).join(' - ');
  return `${cut(stem, MAX_LENGTH - '.pdf'.length)}.pdf`;
}

// An uploaded file keeps its own name and extension, under the same rules.
function safeUploadName(fileName, fallback = 'File') {
  const raw = String(fileName ?? '');
  const dot = raw.lastIndexOf('.');
  const ext = dot > 0 ? raw.slice(dot + 1).replace(/[^A-Za-z0-9]/g, '').slice(0, 8).toLowerCase() : '';
  const stem = cut(clean(ext ? raw.slice(0, dot) : raw), MAX_LENGTH - (ext ? ext.length + 1 : 0)) || fallback;
  return ext ? `${stem}.${ext}` : stem;
}

// RFC 6266 / RFC 5987: a plain-ASCII filename for old clients and filename* with
// the real one. Both are built from a cleaned name, so neither can carry a
// quote, a slash or a line break into the header.
function contentDisposition(fileName) {
  const safe = safeUploadName(fileName, 'Document');
  const ascii = safe.normalize('NFKD').replace(/\p{M}/gu, '').replace(/[^\x20-\x7E]+/g, '_');
  const encoded = encodeURIComponent(safe).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

module.exports = { INCLUDE_BUYER_NAME, MAX_LENGTH, DOC_TYPE_LABELS, pdfFileName, safeUploadName, contentDisposition };
