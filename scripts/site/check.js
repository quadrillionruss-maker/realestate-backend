// scripts/site/check.js — serves site/ locally and checks every page at 1280px and 390px.
//
//   node scripts/site/check.js
//
// Per page and width it records: console errors and warnings, failed requests, any
// request that left localhost, horizontal overflow, images missing alt text or
// dimensions, the page weight actually transferred, and whether the first Tab
// reaches the skip link. It also screenshots the full page into
// test-results/site-check/ (git-ignored). Exits non-zero if anything is wrong.
//
// No app server, no database, no network: the site is static.
const fs = require('fs');
const path = require('path');
const http = require('http');

const REPO = path.resolve(__dirname, '..', '..');
const SITE = path.join(REPO, 'site');
const OUT = path.join(REPO, 'test-results', 'site-check');
const { chromium } = require(path.join(REPO, 'node_modules', 'playwright'));
fs.mkdirSync(OUT, { recursive: true });

const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.webp': 'image/webp', '.woff2': 'font/woff2', '.svg': 'image/svg+xml', '.txt': 'text/plain', '.json': 'application/json' };
const vercel = JSON.parse(fs.readFileSync(path.join(SITE, 'vercel.json'), 'utf8'));
const csp = vercel.headers[0].headers.find((h) => h.key === 'Content-Security-Policy').value; // test under the real policy

const server = http.createServer((req, res) => {
  let p = decodeURIComponent(req.url.split('?')[0]); if (p === '/') p = '/index.html';
  const file = path.join(SITE, p);
  if (!file.startsWith(SITE) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); return res.end('not found'); }
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Content-Security-Policy': csp });
  fs.createReadStream(file).pipe(res);
});

(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const pages = fs.readdirSync(SITE).filter((f) => f.endsWith('.html')).sort();
  const chromePath = require(path.join(REPO, 'node_modules', 'puppeteer')).executablePath();
  const browser = await chromium.launch({ headless: true, executablePath: chromePath });
  const problems = []; const rows = [];

  for (const [label, width, height] of [['1280', 1280, 900], ['390', 390, 844]]) {
    const ctx = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1 });
    for (const file of pages) {
      const page = await ctx.newPage();
      const log = { errors: [], failed: [], external: [], bytes: 0 };
      page.on('console', (m) => { if (['error', 'warning'].includes(m.type())) log.errors.push(`${m.type()}: ${m.text()}`); });
      page.on('pageerror', (e) => log.errors.push('pageerror: ' + e.message));
      page.on('requestfailed', (r) => log.failed.push(r.url()));
      page.on('request', (r) => { if (!r.url().startsWith(base)) log.external.push(r.url()); });
      page.on('response', async (r) => { try { const b = await r.body(); log.bytes += b.length; } catch { /* redirect/no body */ } });
      await page.goto(`${base}/${file}`, { waitUntil: 'networkidle' });
      // images below the fold are lazy: scroll through so their bytes and dimensions are real
      await page.evaluate(async () => { for (let y = 0; y < document.body.scrollHeight; y += 600) { window.scrollTo(0, y); await new Promise((r) => setTimeout(r, 60)); } window.scrollTo({ top: 0, behavior: 'instant' }); });
      await page.waitForLoadState('networkidle');
      // a full-page capture does not paint lazy images that are off-screen: load and decode them first
      await page.evaluate(async () => { const imgs = [...document.images]; imgs.forEach((i) => { i.loading = 'eager'; }); await Promise.all(imgs.map((i) => i.decode().catch(() => {}))); window.scrollTo({ top: 0, behavior: 'instant' }); });
      await page.waitForTimeout(400);
      await page.screenshot({ path: path.join(OUT, `${file.replace('.html', '')}-${label}-fold.png`) });
      await page.screenshot({ path: path.join(OUT, `${file.replace('.html', '')}-${label}.png`), fullPage: true });

      const facts = await page.evaluate(() => {
        const imgs = [...document.images];
        return {
          overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          noAlt: imgs.filter((i) => !i.hasAttribute('alt') || !i.alt.trim()).map((i) => i.getAttribute('src')),
          noDims: imgs.filter((i) => !i.getAttribute('width') || !i.getAttribute('height')).map((i) => i.getAttribute('src')),
          broken: imgs.filter((i) => i.complete && i.naturalWidth === 0).map((i) => i.getAttribute('src')),
          h1: document.querySelectorAll('h1').length,
          lang: document.documentElement.lang,
          title: document.title,
          main: !!document.querySelector('main#main'),
          footerLinks: [...document.querySelectorAll('footer a')].map((a) => a.getAttribute('href')),
          tinyTargets: [...document.querySelectorAll('a.btn, .nav a, footer li a')].filter((a) => { const r = a.getBoundingClientRect(); return r.height > 0 && r.height < 40; }).length,
        };
      });
      await page.keyboard.press('Tab');
      const firstFocus = await page.evaluate(() => document.activeElement?.className || '');

      const here = `${label}px ${file}`;
      if (log.errors.length) problems.push(`${here}: console — ${log.errors.slice(0, 3).join(' | ')}`);
      if (log.failed.length) problems.push(`${here}: failed requests — ${log.failed.join(', ')}`);
      if (log.external.length) problems.push(`${here}: left localhost — ${log.external.join(', ')}`);
      if (facts.overflow > 0) problems.push(`${here}: horizontal overflow of ${facts.overflow}px`);
      if (facts.noAlt.length) problems.push(`${here}: images without alt — ${facts.noAlt.join(', ')}`);
      if (facts.noDims.length) problems.push(`${here}: images without width/height — ${facts.noDims.join(', ')}`);
      if (facts.broken.length) problems.push(`${here}: broken images — ${facts.broken.join(', ')}`);
      if (facts.h1 !== 1) problems.push(`${here}: ${facts.h1} <h1> elements`);
      if (facts.lang !== 'en' || !facts.main) problems.push(`${here}: missing lang or <main id="main">`);
      for (const need of ['privacy.html', 'terms.html', 'refund-policy.html']) if (!facts.footerLinks.includes(need)) problems.push(`${here}: footer lacks a link to ${need}`);
      if (!/skip/.test(firstFocus)) problems.push(`${here}: first Tab does not reach the skip link (reached "${firstFocus}")`);
      if (facts.tinyTargets) problems.push(`${here}: ${facts.tinyTargets} tap target(s) under 40px tall`);

      rows.push({ page: file, width: label, kb: Math.round(log.bytes / 1024), title: facts.title });
      await page.close();
    }
    await ctx.close();
  }
  await browser.close(); server.close();

  console.log('page'.padEnd(22) + 'width  KB transferred');
  for (const r of rows) console.log(r.page.padEnd(22) + r.width.padEnd(7) + r.kb);
  const css = Math.round(fs.statSync(path.join(SITE, 'assets', 'site.css')).size / 1024 * 10) / 10;
  console.log(`\nsite.css ${css} KB (budget 30)`);
  if (css > 30) problems.push(`site.css is ${css} KB, over the 30 KB budget`);
  if (problems.length) { console.log('\nPROBLEMS'); problems.forEach((p) => console.log(' ✘ ' + p)); process.exitCode = 1; }
  else console.log('\n✔ no problems found at 1280px or 390px');
  console.log('screenshots →', path.relative(REPO, OUT));
})().catch((e) => { console.error(e); server.close(); process.exit(1); });
