// tests/e2e/pdf-lockdown.js — the PDF lockdown in a REAL Chromium (audit C1-H1).
//
//   node tests/e2e/pdf-lockdown.js
//
// Local only: no staging, no database, no network beyond 127.0.0.1. Two local
// servers stand in for the world: "storage" (SUPABASE_URL points at it, so it is
// the one origin a render may load images from) and "elsewhere" (an address
// inside our own network — what a hostile letterhead would aim at). The unit
// tests (logic.test.js, "PDF pool") prove the adapter asks for the lockdown on a
// fake page; this proves the lockdown actually holds in the browser that renders
// the PDFs, and that a PDF still comes out.
//
// It never reads the repo's .env (which points at production): the config is
// loaded from an empty temporary folder with dummy values set first.
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const assert = require('assert');

const REPO = path.join(__dirname, '..', '..');

function listen(onHit) {
  const hits = [];
  const srv = http.createServer((req, res) => {
    hits.push(req.url);
    if (onHit) onHit(req.url);
    // A 1×1 transparent PNG for anything asked for, so an allowed image really loads.
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');
    res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': png.length });
    res.end(png);
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({ srv, hits, origin: `http://127.0.0.1:${srv.address().port}` })));
}

let passed = 0;
let failed = 0;
async function check(name, fn) {
  try { await fn(); passed += 1; console.log(`  ok   ${name}`); }
  catch (err) { failed += 1; console.log(`  FAIL ${name}\n       ${err.message}`); }
}

(async () => {
  const storage = await listen();
  const elsewhere = await listen();

  // Config without the repo's .env: dotenv reads `.env` from the working folder.
  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-lockdown-'));
  const cwd = process.cwd();
  process.env.SUPABASE_URL = storage.origin;
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'not-a-key';
  process.env.JWT_SECRET = 'not-a-secret-not-a-secret-not-a-secret';
  process.env.PDF_ENGINE = process.env.PDF_ENGINE || (process.platform === 'linux' ? 'core' : 'full');
  process.chdir(emptyDir);
  let adapter;
  let stripActiveContent;
  try {
    adapter = require(path.join(REPO, 'src', 'services', 'pdfAdapter'));
    ({ stripActiveContent } = require(path.join(REPO, 'src', 'utils', 'htmlActive')));
  } finally {
    process.chdir(cwd);
    fs.rmSync(emptyDir, { recursive: true, force: true });
  }

  const E = elsewhere.origin;
  const S = storage.origin;
  // Everything a letterhead could use to reach out, aimed at "elsewhere"; one
  // image from Storage that must still load (so silence from "elsewhere" means
  // blocked, not "nothing loads at all").
  const hostile = `<!doctype html><html><head><meta charset="utf-8"><title>Statement</title>
    <meta http-equiv="refresh" content="0;url=${E}/refresh">
    <link rel="stylesheet" href="${E}/link-css"><link rel="icon" href="${E}/favicon">
    <base href="${E}/base/">
    <style>@import url(${E}/import); .bg{background:url(${E}/bg)} @font-face{font-family:x;src:url(${E}/font.woff2)} h1{font-family:x}</style>
    </head><body>
    <h1 id="title">Statement of account</h1>
    <img src="${S}/storage/v1/object/public/public-assets/logo.png" alt="logo">
    <div class="bg">x</div>
    <img src="${E}/img"><img src="${E}/onerror-target" onerror="fetch('${E}/handler')">
    <script>document.getElementById('title').textContent='JS RAN'; new Image().src='${S}/js-ran'; fetch('${E}/fetch');</script>
    <iframe src="${E}/frame"></iframe><iframe srcdoc="<img src='${E}/srcdoc'>"></iframe>
    <object data="${E}/object"></object><embed src="${E}/embed">
    <video poster="${E}/poster"></video><svg><image href="${E}/svg-image"/></svg>
    <a href="javascript:fetch('${E}/js-url')">link</a>
    </body></html>`;

  let browser;
  try {
    console.log('PDF lockdown — real Chromium (local, no staging)');

    // 1. The lockdown alone, with NO stripping: the browser itself must refuse.
    const puppeteer = require(path.join(REPO, 'node_modules', process.env.PDF_ENGINE === 'core' ? 'puppeteer-core' : 'puppeteer'));
    browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox'] });
    await check('lockdown alone (no stripping): no request reaches "elsewhere", the script does not run, the Storage image loads, a PDF comes out', async () => {
      storage.hits.length = 0; elsewhere.hits.length = 0;
      const page = await browser.newPage();
      try {
        await adapter.lockDownPage(page, adapter.requestPolicy());
        const noRefresh = hostile.replace(/<meta http-equiv="refresh"[^>]*>/, ''); // a blocked refresh turns the page into an error page; the strip removes it (check 3)
        await page.setContent(noRefresh, { waitUntil: 'networkidle0', timeout: 15000 }).catch((e) => { if (e.name !== 'TimeoutError') throw e; });
        await new Promise((r) => setTimeout(r, 750));
        const title = await page.$eval('#title', (el) => el.textContent);
        const pdf = Buffer.from(await page.pdf({ format: 'A4', printBackground: true }));
        assert.deepStrictEqual(elsewhere.hits, [], `reached "elsewhere": ${elsewhere.hits.join(', ')}`);
        assert.strictEqual(title, 'Statement of account', 'the script ran');
        assert.ok(!storage.hits.includes('/js-ran'), 'the script ran (it loaded an image)');
        assert.ok(storage.hits.includes('/storage/v1/object/public/public-assets/logo.png'), `the Storage image did not load: ${storage.hits.join(', ')}`);
        assert.strictEqual(pdf.subarray(0, 5).toString(), '%PDF-');
      } finally { await page.close(); }
    });

    // 2. The whole path, exactly as a receipt is rendered.
    await check('renderHtmlToPdf (shared pool, strip + lockdown): no request reaches "elsewhere", the Storage image loads, a PDF comes out', async () => {
      storage.hits.length = 0; elsewhere.hits.length = 0;
      const pdf = await adapter.renderHtmlToPdf(hostile, { orgId: 'e2e-org', branding: { logo_url: `${E}/logo-from-branding.png` } });
      await new Promise((r) => setTimeout(r, 500));
      assert.deepStrictEqual(elsewhere.hits, [], `reached "elsewhere": ${elsewhere.hits.join(', ')}`);
      assert.ok(!storage.hits.includes('/js-ran'));
      assert.ok(storage.hits.includes('/storage/v1/object/public/public-assets/logo.png'), `the Storage image did not load: ${storage.hits.join(', ')}`);
      assert.ok(Buffer.isBuffer(pdf) || pdf instanceof Uint8Array);
      assert.strictEqual(Buffer.from(pdf).subarray(0, 5).toString(), '%PDF-');
      assert.ok(pdf.length > 1000, `PDF only ${pdf.length} bytes`);
    });

    // 3. With the strip, a meta refresh can no longer swap the document for an error page.
    await check('strip + lockdown: the document is still the statement (a meta refresh cannot navigate it away)', async () => {
      elsewhere.hits.length = 0;
      const page = await browser.newPage();
      try {
        await adapter.lockDownPage(page, adapter.requestPolicy());
        await page.setContent(stripActiveContent(hostile), { waitUntil: 'networkidle0', timeout: 15000 }).catch((e) => { if (e.name !== 'TimeoutError') throw e; });
        await new Promise((r) => setTimeout(r, 1500));
        assert.strictEqual(await page.$eval('#title', (el) => el.textContent), 'Statement of account');
        assert.deepStrictEqual(elsewhere.hits, []);
      } finally { await page.close(); }
    });

    // 4. A shipped template renders unchanged through the whole path.
    await check('a shipped template (receipt) still renders to a PDF through the locked-down path', async () => {
      const html = fs.readFileSync(path.join(REPO, 'src', 'templates', 'receipt.html'), 'utf8');
      const pdf = await adapter.renderHtmlToPdf(html, { orgId: 'e2e-org' });
      assert.strictEqual(Buffer.from(pdf).subarray(0, 5).toString(), '%PDF-');
    });
  } finally {
    if (browser) await browser.close().catch(() => {});
    await adapter.shutdownPdfPool().catch(() => {});
    storage.srv.close(); elsewhere.srv.close();
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((err) => { console.error(err.message); process.exit(1); });
