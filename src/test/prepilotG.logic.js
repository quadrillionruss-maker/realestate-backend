// prepilotG.logic.js — fixes from the pre-pilot audit, Phase 3, Batch G (browser and
// performance): the paged buyer list (C3-M4), self-hosted fonts and icons (C3-L8),
// the accessibility floor (C3-L4) and in-app copy that contradicted behaviour (C3-M3).
//
// Called from logic.test.js with that file's own helpers. Offline: the buyer list runs
// through the real router over an in-memory database; the rest reads the frontend files.
'use strict';
const fs = require('fs');
const path = require('path');
const { fakeDb, withEnv } = require('./prepilotD.logic');
const { serveRouter } = require('./prepilotF.logic');

const FRONTEND = path.join(__dirname, '..', '..', 'frontend');
const read = (rel) => fs.readFileSync(path.join(FRONTEND, rel), 'utf8');

async function run(helpers) {
  await runBuyerListTests(helpers);
  runSelfHostedTests(helpers);
  runAccessibilityTests(helpers);
  runCopyTests(helpers);
}

// ── Item 19: the paged buyer list (C3-M4) ──────────────────────────────────────────
async function runBuyerListTests({ assert, testAsync, section }) {
  section('Pre-pilot G item 19 — the Buyers screen reads one page of slim rows; every filter applies before paging (C3-M4)');
  const { lagosTodayDate } = require('../utils/lagosTime');
  const ORG = 'org-list';
  const OWNER = 'user-list-owner';
  const REP = 'user-list-rep';
  const ctx = (role, userId = role === 'sales_rep' ? REP : OWNER) => () => ({
    orgId: ORG, userId, orgRole: role, user: { id: userId, team_id: ORG, email: 'x@example.com', totp_enabled: true },
  });
  // 60 buyers, newest first in insertion order (the in-memory store does not sort).
  const buyers = Array.from({ length: 60 }, (_, i) => ({
    id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
    organization_id: ORG,
    full_name: i === 7 ? 'Chiamaka Obi' : `Buyer ${i}`,
    phone: `0803000${String(i).padStart(4, '0')}`,
    email: `b${i}@example.com`,
    source: 'walk-in',
    created_at: `2026-12-${String(20 - Math.floor(i / 5)).padStart(2, '0')}T10:00:00Z`,
    blacklisted: i % 20 === 3,
    created_by_user_id: i < 10 ? REP : OWNER,
    credit_score: 71,
    notes: 'private notes',
    portal_token_version: 3,
  }));
  const today = lagosTodayDate();
  const snaps = [
    { id: 1, organization_id: ORG, customer_id: buyers[2].id, generated_on: today, category: 'critical', evidence: {} },
    { id: 2, organization_id: ORG, customer_id: buyers[41].id, generated_on: today, category: 'critical', evidence: {} },
    { id: 3, organization_id: ORG, customer_id: buyers[5].id, generated_on: today, category: 'stable', evidence: {} },
    { id: 4, organization_id: 'other-org', customer_id: 'x', generated_on: today, category: 'critical', evidence: {} },
  ];
  const tables = () => ({ re_customers: buyers.map((b) => ({ ...b })), re_payment_stress_snapshots: snaps.map((s) => ({ ...s })) });

  await testAsync('C3-M4 GET /customers?view=list: one page of the list\'s own columns and the total — never the credit score, notes or token version', async () => {
    const db = fakeDb(tables());
    await withEnv({ db }, () => serveRouter('/customers', require('../routes/customers'), ctx('owner'), async (call) => {
      const r = await call('GET', '/customers?view=list&page=2&per_page=25');
      assert.strictEqual(r.status, 200);
      assert.strictEqual(r.body.total, 60);
      assert.strictEqual(r.body.page, 2);
      assert.strictEqual(r.body.per_page, 25);
      assert.strictEqual(r.body.rows.length, 25);
      assert.strictEqual(r.body.rows[0].id, buyers[25].id, 'page 2 starts at the 26th');
      assert.strictEqual(r.body.stress_assessed, true);
      const select = db.calls.selects.find(([t, c]) => t === 're_customers' && /full_name/.test(c));
      assert.ok(select, 'the list selected named columns');
      assert.ok(!/\*|credit_score|notes|portal_token/.test(select[1]), select[1]);
      const last = await call('GET', '/customers?view=list&page=3&per_page=25');
      assert.strictEqual(last.body.rows.length, 10);
    }));
  });

  await testAsync('C3-M4 filters run before paging: search, blacklisted and a stress category count across the whole workspace', async () => {
    await withEnv({ db: fakeDb(tables()) }, () => serveRouter('/customers', require('../routes/customers'), ctx('owner'), async (call) => {
      const s = await call('GET', '/customers?view=list&search=chiamaka');
      assert.deepStrictEqual([s.body.total, s.body.rows.map((r) => r.full_name)], [1, ['Chiamaka Obi']]);
      const bl = await call('GET', '/customers?view=list&blacklisted=true');
      assert.deepStrictEqual(bl.body.rows.map((r) => r.id), [buyers[3].id, buyers[23].id, buyers[43].id]);
      // Buyer 41 is Critical and sits on page 3 of everybody: the filter still finds both.
      const crit = await call('GET', '/customers?view=list&stress=critical&per_page=1');
      assert.strictEqual(crit.body.total, 2, 'the other workspace\'s Critical buyer is not counted');
      assert.strictEqual(crit.body.rows[0].id, buyers[2].id);
      const crit2 = await call('GET', '/customers?view=list&stress=critical&per_page=1&page=2');
      assert.strictEqual(crit2.body.rows[0].id, buyers[41].id);
      assert.strictEqual((await call('GET', '/customers?view=list&stress=nonsense')).status, 400);
    }));
  });

  await testAsync('C3-M4 a Sales Executive pages through their own buyers only; Documentation cannot filter by stress and is told nothing was assessed', async () => {
    await withEnv({ db: fakeDb(tables()) }, async () => {
      await serveRouter('/customers', require('../routes/customers'), ctx('sales_rep'), async (call) => {
        const r = await call('GET', '/customers?view=list&per_page=200');
        assert.strictEqual(r.body.total, 10);
        assert.ok(r.body.rows.every((row) => buyers.slice(0, 10).some((b) => b.id === row.id)));
      });
      await serveRouter('/customers', require('../routes/customers'), ctx('documentation'), async (call) => {
        const r = await call('GET', '/customers?view=list');
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.body.stress_assessed, false);
        assert.ok(r.body.rows.every((row) => !('payment_stress' in row)));
        assert.strictEqual((await call('GET', '/customers?view=list&stress=critical')).status, 403);
      });
    });
  });

  await testAsync('C3-M4 bad paging input is clamped, never sent to the database as is; per_page tops out at 200', async () => {
    await withEnv({ db: fakeDb(tables()) }, () => serveRouter('/customers', require('../routes/customers'), ctx('owner'), async (call) => {
      const r = await call('GET', '/customers?view=list&page=-4&per_page=5000');
      assert.strictEqual(r.body.page, 1);
      assert.strictEqual(r.body.per_page, 200);
      const odd = await call('GET', '/customers?view=list&page=abc&per_page=2.5');
      assert.deepStrictEqual([odd.body.page, odd.body.per_page], [1, 50]);
    }));
  });

  test19Frontend(assert, testAsync);
}

function test19Frontend(assert, testAsync) {
  return testAsync('C3-M4 the Buyers screen and the New Reservation picker ask for the slim list; selection survives a page change', async () => {
    const s = read('screens.js');
    assert.match(s, /var qs = \['view=list', 'page=' \+ page, 'per_page=' \+ CUSTOMERS_PER_PAGE\];/);
    assert.match(s, /api\('\/customers\?view=list&per_page=' \+ BUYER_PICKER_FIRST_PAGE\)/);
    assert.match(s, /api\('\/customers\?view=list&per_page=' \+ BUYER_PICKER_SEARCH_LIMIT \+ '&search='/);
    assert.ok(!/api\('\/customers\?limit=/.test(s), 'no caller still loads every column');
    assert.match(s, /selected\[box\.dataset\.select\] = box\.checked && row \? row : false;/);
  });
}

// ── Item 20: self-hosted fonts and icons (C3-L8) ─────────────────────────────────────
function runSelfHostedTests({ assert, test, section }) {
  section('Pre-pilot G item 20 — fonts and icons come from our own origin; the CSPs list no font or style host (C3-L8)');
  const pages = ['index.html', 'portal.html', 'sign.html', 'admin.html', 'terms.html', 'privacy.html', 'refund-policy.html'];

  test('C3-L8 no page loads a stylesheet, font or icon from another host; every page loads fonts/fonts.css', () => {
    for (const p of pages) {
      const html = read(p);
      assert.ok(!/fonts\.googleapis|fonts\.gstatic|cdnjs|unpkg|jsdelivr/.test(html), p);
      const externalLoads = [...html.matchAll(/<(?:link|script)\b[^>]*(?:href|src)="(https?:)?\/\/[^"]+"/g)].map((m) => m[0]);
      assert.deepStrictEqual(externalLoads, [], `${p} loads ${externalLoads.join(', ')}`);
      assert.match(html, /<link rel="stylesheet" href="fonts\/fonts\.css">/, p);
    }
    assert.match(read('admin.html'), /<link rel="stylesheet" href="icons\/icons\.css">/);
  });

  test('C3-L8 every font file the stylesheet names exists, with its licence; Latin Extended (the naira sign) is included', () => {
    const css = read('fonts/fonts.css');
    const files = [...css.matchAll(/url\(\.\/([^)]+)\)/g)].map((m) => m[1]);
    assert.strictEqual(files.length, 16);
    for (const f of files) assert.ok(fs.existsSync(path.join(FRONTEND, 'fonts', f)), f);
    assert.ok(!/https?:/.test(css));
    assert.ok(/U\+20A0-20AB/.test(css), 'the naira sign (U+20A6) is covered');
    for (const fam of ['public-sans', 'archivo-black', 'ibm-plex-mono']) assert.ok(fs.existsSync(path.join(FRONTEND, 'fonts', `LICENSE-${fam}.txt`)), fam);
    const families = new Set([...css.matchAll(/font-family: '([^']+)'/g)].map((m) => m[1]));
    assert.deepStrictEqual([...families].sort(), ['Archivo Black', 'IBM Plex Mono', 'Public Sans']);
  });

  test('C3-L8 every icon the admin page uses has a local file and a rule', () => {
    const used = new Set([...(read('admin.js') + read('admin.html')).matchAll(/\bti-([a-z0-9-]+)/g)].map((m) => m[1]));
    const css = read('icons/icons.css');
    for (const name of used) {
      assert.ok(css.includes(`.ti-${name} { --ti: url(./${name}.svg); }`), name);
      assert.ok(fs.existsSync(path.join(FRONTEND, 'icons', `${name}.svg`)), name);
    }
    assert.ok(fs.existsSync(path.join(FRONTEND, 'icons', 'LICENSE-tabler.txt')));
  });

  test('C3-L8 both Content-Security-Policies allow fonts and styles from our own origin only', () => {
    const vercel = JSON.parse(read('vercel.json'));
    const csp = JSON.stringify(vercel);
    assert.ok(/style-src 'self';/.test(csp) && /font-src 'self';/.test(csp), 'vercel.json');
    assert.ok(!/googleapis|gstatic|cdnjs/.test(csp));
    const server = fs.readFileSync(path.join(__dirname, '..', '..', 'server.js'), 'utf8');
    assert.match(server, /styleSrc: \["'self'", "'unsafe-inline'"\],/);
    assert.match(server, /fontSrc: \["'self'"\],/);
    assert.ok(!/googleapis|gstatic|cdnjs/.test(server.replace(/\/\/[^\n]*/g, '')));
  });

  test('C3-L8 the service worker precaches the fonts with the pages that use them', () => {
    const sw = read('service-worker.js');
    for (const f of fs.readdirSync(path.join(FRONTEND, 'fonts')).filter((x) => /\.(woff2|css)$/.test(x))) {
      assert.ok(sw.includes(`'./fonts/${f}'`), f);
    }
  });
}

// ── Item 21: the accessibility floor (C3-L4) ─────────────────────────────────────────
function luminance(hex) {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}
const contrast = (a, b) => { const x = luminance(a); const y = luminance(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };

function runAccessibilityTests({ assert, test, section }) {
  section('Pre-pilot G item 21 — contrast, focus, labels, target size and text size (C3-L4)');
  const css = read('realestate.css');
  const admin = read('admin.css');
  const token = (src, name) => (src.match(new RegExp(`--${name}:\\s*(#[0-9A-Fa-f]{6})`)) || [])[1];

  test('C3-L4 --text-faint is at least 4.5:1 on every light surface it can sit on, in both stylesheets', () => {
    for (const src of [css, admin]) {
      const faint = token(src, 'text-faint');
      assert.strictEqual(faint, '#645F53');
      for (const surface of ['bg', 'bg-2', 'bg-3', 'panel', 'panel-2', 'panel-3', 'accent-soft', 'accent-faint']) {
        const value = token(src, surface);
        if (value) assert.ok(contrast(faint, value) >= 4.5, `${surface} ${value}: ${contrast(faint, value).toFixed(2)}`);
      }
    }
  });

  test('C3-L4 no text below 12px in either stylesheet (the two decorative ◆ marks aside)', () => {
    for (const [name, src] of [['realestate.css', css], ['admin.css', admin]]) {
      let selector = '';
      const offenders = [];
      for (const line of src.split(/\r?\n/)) {
        const m = line.match(/^\s*([^{}/*][^{}]*)\{/);
        if (m) selector = m[1].trim();
        for (const f of line.matchAll(/font-size:\s*([0-9.]+)px/g)) {
          if (Number(f[1]) < 12 && !/diamond/.test(selector)) offenders.push(`${selector} ${f[1]}px`);
        }
      }
      assert.deepStrictEqual(offenders, [], name);
    }
    for (const f of ['screens.js', 'realestate.js', 'portal.js', 'sign.js', 'admin.js']) {
      const small = [...read(f).matchAll(/font-size:\s*([0-9.]+)px/g)].filter((m) => Number(m[1]) < 12);
      assert.deepStrictEqual(small.map((m) => m[0]), [], f);
    }
  });

  test('C3-L4 a visible focus ring everywhere: white on the dark surfaces, and the admin page has one at all', () => {
    assert.match(css, /:focus-visible \{\s*outline: 2px solid var\(--accent\);/);
    assert.match(css, /\.sidebar :focus-visible,\s*\.gate-brand :focus-visible,\s*\.impersonation-banner :focus-visible,\s*\.toast :focus-visible \{ outline-color: #FFFFFF; \}/);
    assert.match(admin, /:focus-visible \{ outline: 2px solid var\(--accent\); outline-offset: 2px; \}/);
  });

  test('C3-L4 at phone width every control is at least 24px, checkboxes included', () => {
    for (const src of [css, admin]) {
      const block = src.slice(src.lastIndexOf('@media (max-width: 640px)'));
      assert.match(block, /min-height: 24px; min-width: 24px;/);
      assert.match(block, /input\[type="checkbox"\], input\[type="radio"\] \{ width: 24px; height: 24px; \}/);
    }
  });

  test('C3-L4 every checkbox and message box has an accessible name', () => {
    const offenders = [];
    for (const f of ['screens.js', 'realestate.js', 'portal.js', 'sign.js', 'admin.js', 'index.html', 'portal.html', 'sign.html', 'admin.html']) {
      const s = read(f);
      const fors = new Set([...s.matchAll(/for=\\?["']([^"'\\]+)/g)].map((m) => m[1]));
      for (const m of s.matchAll(/<input\b[^>]*type=\\?["'](checkbox|radio)\\?["'][^>]*>|<textarea\b[^>]*>/g)) {
        const tag = m[0];
        if (/aria-label(ledby)?=/.test(tag)) continue;
        const id = (tag.match(/\bid=\\?["']([^"'\\]+)/) || [])[1];
        if (id && fors.has(id)) continue;
        const before = s.slice(Math.max(0, m.index - 600), m.index);
        if (before.lastIndexOf('<label') > before.lastIndexOf('</label>')) continue;
        offenders.push(`${f}: ${tag.slice(0, 80)}`);
      }
    }
    assert.deepStrictEqual(offenders, []);
  });
}

// ── Item 22: in-app copy that contradicted behaviour (C3-M3) ─────────────────────────
function runCopyTests({ assert, test, section }) {
  section('Pre-pilot G item 22 — in-app copy says what the product does (C3-M3)');
  const s = read('screens.js');
  test('C3-M3 "Add buyer" is offered only to a role that may add one', () => {
    assert.match(s, /\(R\.can\('customers\.create'\) \? '<button class="btn primary" id="btn-new-buyer">Add buyer<\/button>' : ''\)/);
    assert.match(s, /var newBuyer = R\.qs\('#btn-new-buyer', view\);\s*if \(newBuyer\)/);
  });
  test('C3-M3 the bin no longer promises a restore "at any time"; scheduling and WhatsApp copy name quiet hours', () => {
    assert.ok(!/can be restored at any time/.test(s));
    assert.match(s, /can be restored, unless restoring one would go over your plan\\'s limits/);
    assert.match(s, /Sent over WhatsApp within the hour after this time\. A time inside your quiet hours/);
    assert.match(s, /nothing automatic goes out in your quiet hours/);
  });
}

module.exports = { run };
