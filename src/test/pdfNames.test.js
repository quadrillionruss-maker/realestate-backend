// pdfNames.test.js — the names downloaded PDFs are saved under.
//
//     npm run test:pdf-names
//
// Offline: the pure naming rules, and the record lookup over the in-memory
// database (support/fakeStore.js).
require('./support/testEnv').apply();

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { withFakeStore } = require('./support/fakeStore');
const { pdfFileName, safeUploadName, contentDisposition, INCLUDE_BUYER_NAME } = require('../utils/pdfFileName');

const read = (p) => fs.readFileSync(path.join(__dirname, '..', '..', p), 'utf8');

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const DOC = 'abcdef12-3456-4789-8abc-def012345678';

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try { await fn(); passed += 1; console.log(`  ok   ${name}`); } catch (err) {
    failed += 1;
    console.log(`  FAIL ${name}\n       ${err.message}`);
  }
}

const receipt = (buyerName) => pdfFileName({ type: 'receipt', number: 'RCPT-ABCDEF12', buyerName });
const statement = (buyerName) => pdfFileName({ type: 'statement', buyerName, date: '2026-12-27' });

async function main() {
  console.log('\nNames');

  await test('a normal buyer: receipt, statement, demand letter and the rest', () => {
    assert.strictEqual(INCLUDE_BUYER_NAME, true);
    assert.strictEqual(receipt('Ada Obi'), 'Receipt RCPT-ABCDEF12 - Ada Obi.pdf');
    assert.strictEqual(statement('Ada Obi'), 'Statement - Ada Obi - 2026-12-27.pdf');
    assert.strictEqual(pdfFileName({ type: 'demand_letter', buyerName: 'Ada Obi', date: '2026-12-27' }), 'Demand letter - Ada Obi - 2026-12-27.pdf');
    assert.strictEqual(pdfFileName({ type: 'allocation_letter', buyerName: 'Ada Obi', date: '2026-12-27' }), 'Allocation letter - Ada Obi - 2026-12-27.pdf');
    assert.strictEqual(pdfFileName({ type: 'investor_report', date: '2026-12-01' }), 'Investor report - 2026-12-01.pdf');
  });

  await test('quotes, slashes and other punctuation never reach the name', () => {
    assert.strictEqual(statement('Chidi "CJ" O\'Brien'), 'Statement - Chidi CJ OBrien - 2026-12-27.pdf');
    assert.strictEqual(statement('../../etc/passwd'), 'Statement - etc passwd - 2026-12-27.pdf');
    assert.strictEqual(statement('A\\B:C*D?E<F>G|H'), 'Statement - A B C D E F G H - 2026-12-27.pdf');
    assert.strictEqual(statement('  Jr.,   Ade_Bola-Smith  '), 'Statement - Jr. Ade_Bola-Smith - 2026-12-27.pdf');
  });

  await test('accents and letters of any language are kept', () => {
    assert.strictEqual(statement('Adébáyọ̀ Ọlá'), `Statement - ${'Adébáyọ̀ Ọlá'.normalize('NFC')} - 2026-12-27.pdf`);
    assert.strictEqual(statement('محمد علي'), 'Statement - محمد علي - 2026-12-27.pdf');
    assert.strictEqual(statement('王小明'), 'Statement - 王小明 - 2026-12-27.pdf');
    assert.strictEqual(statement('प्रिया'), 'Statement - प्रिया - 2026-12-27.pdf');
  });

  await test('emoji are removed, including their invisible joiners', () => {
    const out = statement('Ada 👩🏾‍💻 Obi ❤️ 1️⃣');
    assert.strictEqual(out, 'Statement - Ada Obi 1 - 2026-12-27.pdf');
    assert.ok(!/[\u200D\uFE0F\u20E3]/.test(out));
  });

  await test('an empty name falls back to the receipt number, or the type and date', () => {
    for (const empty of ['', '   ', null, undefined, '🙂🙂', '///']) {
      assert.strictEqual(receipt(empty), 'Receipt RCPT-ABCDEF12.pdf');
      assert.strictEqual(statement(empty), 'Statement - 2026-12-27.pdf');
    }
    assert.strictEqual(pdfFileName({ type: 'demand_letter' }), 'Demand letter.pdf');
  });

  await test('a very long name is cut to 120 characters and keeps the number and date', () => {
    for (const long of ['Ade '.repeat(100), '𠜎'.repeat(300)]) {
      const s = statement(long);
      assert.ok(Array.from(s).length <= 120, `${Array.from(s).length}`);
      assert.ok(s.endsWith(' - 2026-12-27.pdf'));
      const r = receipt(long);
      assert.ok(Array.from(r).length <= 120);
      assert.ok(r.startsWith('Receipt RCPT-ABCDEF12 - ') && r.endsWith('.pdf'));
      assert.ok(!/\uFFFD/.test(Buffer.from(s, 'utf8').toString('utf8')), 'no half characters');
    }
  });

  await test('the buyer name can be switched off in one place', () => {
    assert.strictEqual(pdfFileName({ type: 'statement', buyerName: 'Ada Obi', date: '2026-12-27', includeBuyerName: false }), 'Statement - 2026-12-27.pdf');
    const source = read('src/utils/pdfFileName.js');
    assert.strictEqual(source.match(/const INCLUDE_BUYER_NAME = /g).length, 1);
  });

  await test('an uploaded file keeps its own name and extension, cleaned', () => {
    assert.strictEqual(safeUploadName('Lawyer "confirmation"/2.PDF'), 'Lawyer confirmation 2.pdf');
    assert.strictEqual(safeUploadName('', 'Escrow document'), 'Escrow document');
  });

  console.log('\nThe header');

  await test('both filename and filename* are sent, and the real name survives', () => {
    const header = contentDisposition(statement('Adébáyọ̀ 王'));
    assert.ok(/^attachment; filename="[\x20-\x7E]+"; filename\*=UTF-8''[A-Za-z0-9!#$&+.^_`|~%-]+$/.test(header), header);
    const encoded = header.split("filename*=UTF-8''")[1];
    assert.strictEqual(decodeURIComponent(encoded), statement('Adébáyọ̀ 王'));
    assert.doesNotThrow(() => http.validateHeaderValue('Content-Disposition', header));
  });

  await test('a header-injection attempt cannot add a header or close the quotes', () => {
    const evil = 'Ada\r\nSet-Cookie: x=1\r\n\r\n<html>"; filename="evil.exe';
    for (const header of [contentDisposition(statement(evil)), contentDisposition(evil)]) {
      assert.ok(!/[\r\n]/.test(header), 'no line break');
      assert.strictEqual(header.split('"').length, 3, 'only the two quotes of filename=');
      assert.strictEqual(header.split(';').length, 3, 'no extra parameter');
      assert.doesNotThrow(() => http.validateHeaderValue('Content-Disposition', header));
    }
    assert.ok(!statement(evil).includes(':'));
  });

  console.log('\nFrom the record the PDF was built from');

  const row = (orgId, customerOrg, fullName, docType = 'receipt') => ({
    id: DOC, organization_id: orgId, doc_type: docType, generated_at: '2026-12-26T23:30:00Z', signed_at: null,
    re_reservations: { organization_id: orgId, re_customers: { organization_id: customerOrg, full_name: fullName } },
  });
  const named = (tables, orgId) => withFakeStore(tables, () => require('../services/documentNames').documentFileName(orgId, DOC));

  await test('the document supplies the buyer, the number and the Lagos date', async () => {
    assert.strictEqual(await named({ re_documents: [row(A, A, 'Ada Obi')] }, A), 'Receipt RCPT-ABCDEF12 - Ada Obi.pdf');
    assert.strictEqual(await named({ re_documents: [row(A, A, 'Ada Obi', 'demand_letter')] }, A), 'Demand letter - Ada Obi - 2026-12-27.pdf');
  });

  await test('another workspace never names a file, and neither does a mislinked buyer', async () => {
    const theirs = await named({ re_documents: [row(B, B, 'Bola Secret')] }, A);
    assert.strictEqual(theirs, 'Document.pdf');
    const mislinked = await named({ re_documents: [row(A, B, 'Bola Secret')] }, A);
    assert.strictEqual(mislinked, 'Receipt RCPT-ABCDEF12.pdf');
  });

  console.log('\nWhere PDFs are served');

  await test('every PDF the API sends uses the one header builder', () => {
    for (const file of ['src/routes/portal.js', 'src/routes/reservations.js']) {
      assert.ok(read(file).includes("'Content-Disposition': contentDisposition(result.filename)"), file);
    }
  });

  await test('the signed Storage address asks for the download under that name, encoded once', async () => {
    const { supabaseAdmin, supabaseRaw } = require('../middleware/orgContext');
    const { createSignedUrl } = require('../services/documentStorage');
    const real = supabaseRaw.storage.from;
    const seen = [];
    supabaseRaw.storage.from = () => ({ createSignedUrl: async (...args) => { seen.push(args); return { data: { signedUrl: 'https://x/y?token=t' }, error: null }; } });
    let named; let plain;
    try {
      assert.ok(supabaseAdmin.storage);
      named = await createSignedUrl('a/b.pdf', { fileName: 'Receipt Adébáyọ̀.pdf' });
      plain = await createSignedUrl('a/photo.png');
    } finally { supabaseRaw.storage.from = real; }
    assert.strictEqual(new URL(named).searchParams.get('download'), 'Receipt Adébáyọ̀.pdf');
    assert.ok(!named.includes('%25'), 'encoded twice');
    assert.strictEqual(plain, 'https://x/y?token=t');
    assert.ok(seen.every((args) => args[2] === undefined));
  });

  await test('every staff screen that opens a generated document passes its name on', () => {
    const calls = read('frontend/screens.js').match(/R\.openRemoteFile\([^;]*\);/g);
    assert.ok(calls.length >= 6);
    for (const call of calls) assert.ok(/file_name/.test(call), call);
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main();
