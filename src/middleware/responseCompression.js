// responseCompression.js — gzip/deflate/brotli for API responses (audit C3-M4).
//
// A workspace's buyer list, the payments ledger or a report is a few hundred KB
// of JSON; compressed it is a fraction of that, which is most of the wait on a
// phone connection in the field. Responses only: request bodies are never
// touched, so the Paystack webhook still reads the exact raw bytes it verifies.
//
// What is NOT compressed:
//   - anything under 1 KB (not worth the CPU);
//   - types that are already compressed (zip backups, PDFs, images) — the
//     library's own filter, which reads the Content-Type;
//   - a client that does not ask for it (no Accept-Encoding);
//   - /api/auth. Its answers carry a session token, and a secret compressed
//     beside text the caller chose is what BREACH-style attacks measure. That
//     is not a practical attack on a bearer-token API, but a sign-in answer is
//     a few hundred bytes and gains nothing from compression either.
const compression = require('compression');

const NEVER_COMPRESSED = ['/api/auth'];

function shouldCompress(req, res) {
  const url = String(req.originalUrl || req.url || '');
  if (NEVER_COMPRESSED.some((prefix) => url === prefix || url.startsWith(`${prefix}/`) || url.startsWith(`${prefix}?`))) return false;
  return compression.filter(req, res);
}

function responseCompression() {
  return compression({ threshold: 1024, filter: shouldCompress });
}

module.exports = { responseCompression, shouldCompress, NEVER_COMPRESSED };
