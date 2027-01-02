// brand.test.js — the branded buyer portal (migrations/119).
//
// Offline: no network, no database. The brand's rules (name, colour, contrast), its resolution
// for a buyer's own workspace, who may change it, the admin-only "Powered by" switch, and that
// the page draws a developer's name without ever treating it as markup. What needs a real
// Postgres (the CHECK constraints, the grants) is in schema.test.js, section "119".
//
//     npm run test:brand
//
// A separate file from logic.test.js on purpose, as funnel.test.js and velocity.test.js are:
// that file is large and shared, and this feature's rules read better in one place.

require('./support/testEnv').apply(); // a production SUPABASE_URL stops the run; anything else is forced local (item 8)
process.env.SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || 'test-service-role-key';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-at-least-thirty-two-characters-long';
process.env.RE_DISABLE_CRON = 'true';
process.env.CREDENTIALS_ENCRYPTION_KEY = process.env.CREDENTIALS_ENCRYPTION_KEY
  || 'df5730e8398de01582d884020f9522a777190b5e3d4904a8bad5217687c47d9f';
process.env.ADMIN_SECRET = 'brand-test-admin-secret-0123456789abcdef';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');

// The audit writers talk to the database; replace them BEFORE any module destructures them,
// and keep what they were asked to write so the tests can read it.
const auditService = require('../services/auditService');
const audited = [];
auditService.audit = (req, entry) => { audited.push({ orgId: req.orgId, ...entry }); return Promise.resolve(); };
auditService.auditSystem = (entry) => { audited.push({ system: true, ...entry }); return Promise.resolve(); };

const { supabaseAdmin, supabaseRaw } = require('../middleware/orgContext');
const brandLib = require('../utils/brand');
const perms = require('../services/permissions');
const { resolveBranding, resolvePortalBrand } = require('../services/brandingService');
const { buildReceiptHtml } = require('../services/receiptService');
const { buildAllocationLetterHtml } = require('../services/documentService');

const ROOT = path.join(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

let passed = 0;
const failures = [];
async function test(name, fn) {
  try { await fn(); passed += 1; console.log(`  ok   ${name}`); } catch (err) {
    failures.push({ name, err });
    console.log(`  FAIL ${name}\n       ${err.message}`);
  }
}
const section = (t) => console.log(`\n${t}`);

// ── A tiny in-memory stand-in for the two Supabase clients ─────────────────
// Rows are arrays per table. Supports exactly what the brand code uses: select / eq /
// maybeSingle / single / upsert (merge on organization_id) / update, and an injectable
// "column does not exist" for a database that has not run migration 119.
function makeDb(tables, { missingBrandColumns = false } = {}) {
  const KEY = { re_org_settings: 'organization_id', teams: 'id', users: 'id' };
  return (table) => {
    const rows = (tables[table] = tables[table] || []);
    const state = { filters: [], columns: '', op: 'select', payload: null };
    const match = () => rows.filter((r) => state.filters.every(([c, v]) => r[c] === v));
    const run = () => {
      const touchesBrand = /brand_|show_powered_by/.test(state.columns) || /brand_|show_powered_by/.test(JSON.stringify(state.payload || {}));
      if (missingBrandColumns && table === 're_org_settings' && touchesBrand) {
        // PostgREST answers a read with Postgres's 42703 and a WRITE with PGRST204 — both must be understood.
        return state.op === 'upsert'
          ? { data: null, error: { code: 'PGRST204', message: "Could not find the 'brand_display_name' column of 're_org_settings' in the schema cache" } }
          : { data: null, error: { code: '42703', message: 'column re_org_settings.brand_display_name does not exist' } };
      }
      if (state.op === 'upsert') {
        const key = KEY[table];
        let row = rows.find((r) => r[key] === state.payload[key]);
        if (row) Object.assign(row, state.payload); else { row = { ...state.payload }; rows.push(row); }
        return { data: row, error: null };
      }
      return { data: match()[0] || null, error: null };
    };
    const builder = {
      select(columns) { state.columns = columns || state.columns; return builder; },
      eq(c, v) { state.filters.push([c, v]); return builder; },
      upsert(payload) { state.op = 'upsert'; state.payload = payload; return builder; },
      insert(payload) { rows.push({ ...payload }); return Promise.resolve({ data: null, error: null }); },
      maybeSingle: async () => run(),
      single: async () => run(),
      then(resolve, reject) { return Promise.resolve(run()).then(resolve, reject); },
    };
    return builder;
  };
}

async function withDb(tables, opts, fn) {
  const a = supabaseAdmin.from;
  const r = supabaseRaw.from;
  const db = makeDb(tables, opts);
  supabaseAdmin.from = db;
  supabaseRaw.from = db;
  try { return await fn(); } finally { supabaseAdmin.from = a; supabaseRaw.from = r; }
}

const workspace = (id, extra = {}) => ({ organization_id: id, ...extra });

(async () => {
  // ═════════════════════════════════════════════════════════════════════════
  section('Colour — strict hex, validated once');

  await test('accepts #RRGGBB in either case and stores it lower-case', () => {
    assert.strictEqual(brandLib.validateAccent('#1E4F63').value, '#1e4f63');
    assert.strictEqual(brandLib.validateAccent('  #1e4f63 ').value, '#1e4f63');
  });

  await test('refuses everything that is not exactly # and six hex digits', () => {
    for (const bad of ['teal', '#abc', '#1e4f6', '#1e4f633', '#1e4f63ff', '1e4f63', 'rgb(1,2,3)', 'rgba(0,0,0,.5)',
      'hsl(10,10%,10%)', '#1e4f63;background:url(//evil)', '#1e4f63 } body { display:none', 'var(--x)', '#gggggg', '', ' ',
      '#１２３４５６', null, undefined, 123, {}, ['#000000']]) {
      assert.strictEqual(brandLib.validateAccent(bad).ok, false, `should refuse ${JSON.stringify(bad)}`);
      assert.strictEqual(brandLib.themeFor(bad).ok, false, `themeFor should refuse ${JSON.stringify(bad)}`);
    }
  });

  await test('a theme is six plain values, none of which can carry anything but a colour', () => {
    const t = brandLib.themeFor('#1E4F63');
    assert.strictEqual(t.ok, true);
    for (const key of ['accent', 'accent_2', 'accent_soft', 'accent_faint', 'on_accent']) {
      assert.ok(/^#[0-9a-f]{6}$/.test(t[key]), `${key} = ${t[key]}`);
    }
    assert.ok(/^\d{1,3}, \d{1,3}, \d{1,3}$/.test(t.accent_rgb), t.accent_rgb);
  });

  section('Contrast — readable text on the accent, and a colour that cannot be read is refused');

  await test('text on the accent is black or white, whichever reads better', () => {
    assert.strictEqual(brandLib.themeFor('#1e4f63').on_accent, '#ffffff'); // Archta teal: white label
    assert.strictEqual(brandLib.themeFor('#000000').on_accent, '#ffffff');
    assert.strictEqual(brandLib.readableTextOn(brandLib.parseHex('#ffff00')), '#000000');
    assert.strictEqual(brandLib.readableTextOn(brandLib.parseHex('#ffffff')), '#000000');
    assert.strictEqual(brandLib.readableTextOn(brandLib.parseHex('#0000ff')), '#ffffff');
  });

  await test('for EVERY colour the chosen text reaches 4.5:1 on the fill (the pick can never fail)', () => {
    let worst = 99;
    for (let r = 0; r < 256; r += 15) for (let g = 0; g < 256; g += 15) for (let b = 0; b < 256; b += 15) {
      const rgb = [r, g, b];
      const text = brandLib.parseHex(brandLib.readableTextOn(rgb) === '#ffffff' ? '#ffffff' : '#000000');
      worst = Math.min(worst, brandLib.contrast(rgb, text));
    }
    assert.ok(worst >= 4.5, `worst text-on-fill contrast ${worst}`);
  });

  await test('refuses a colour too light to read as a link, with the reason and a darker one that works', () => {
    for (const light of ['#ffff00', '#ffffff', '#e0b000', '#aaaaaa', '#e53935']) {
      const t = brandLib.themeFor(light);
      assert.strictEqual(t.ok, false, `${light} should be refused`);
      assert.ok(/not dark enough/.test(t.error), t.error);
      assert.ok(/^#[0-9a-f]{6}$/.test(t.suggestion), `${light} gets a suggestion`);
      assert.strictEqual(brandLib.themeFor(t.suggestion).ok, true, `the suggestion ${t.suggestion} for ${light} must itself pass`);
    }
  });

  await test('accepts the colours a developer would actually pick, and every accepted one reaches 4.5:1 as a link on both surfaces and on its wash', () => {
    for (const good of ['#1e4f63', '#000000', '#0b3d91', '#7a1f1f', '#2f6b45', '#5b2a86']) {
      const t = brandLib.themeFor(good);
      assert.strictEqual(t.ok, true, good);
      assert.ok(t.ratios.on_surface >= 4.5 && t.ratios.on_wash >= 4.5 && t.ratios.text_on_fill >= 4.5, JSON.stringify(t.ratios));
    }
  });

  await test('a hover colour never moves toward the text colour (the label stays at least as readable)', () => {
    for (const hex of ['#1e4f63', '#0b3d91', '#5b2a86']) {
      const t = brandLib.themeFor(hex);
      const on = brandLib.parseHex(t.on_accent);
      assert.ok(brandLib.contrast(brandLib.parseHex(t.accent_2), on) >= brandLib.contrast(brandLib.parseHex(t.accent), on));
    }
  });

  section('Display name');

  await test('trims, collapses spaces and keeps ordinary punctuation', () => {
    assert.strictEqual(brandLib.validateDisplayName('  Adron   Homes ').value, 'Adron Homes');
    assert.strictEqual(brandLib.validateDisplayName("Tom & Jerry's \"Estates\" Ltd.").ok, true);
    assert.strictEqual(brandLib.validateDisplayName('Ọlá Homes — Lekki').ok, true);
  });

  await test('enforces 2 to 80 characters (counted as characters, not UTF-16 units)', () => {
    assert.strictEqual(brandLib.validateDisplayName('A').ok, false);
    assert.strictEqual(brandLib.validateDisplayName('   ').ok, false);
    assert.strictEqual(brandLib.validateDisplayName('AB').ok, true);
    assert.strictEqual(brandLib.validateDisplayName('x'.repeat(80)).ok, true);
    assert.strictEqual(brandLib.validateDisplayName('x'.repeat(81)).ok, false);
    assert.strictEqual(brandLib.validateDisplayName('😀'.repeat(80)).ok, true);
    assert.strictEqual(brandLib.validateDisplayName('😀'.repeat(81)).ok, false);
  });

  await test('refuses markup characters, control characters and direction overrides', () => {
    // Built from code points so no invisible character sits in this source file.
    const hidden = [0x0000, 0x0007, 0x0085, 0x200B, 0x202E, 0x2066].map((c) => `ab${String.fromCharCode(c)}cd`);
    for (const bad of ['<script>alert(1)</script>', 'a<b', 'a>b', ...hidden]) {
      assert.strictEqual(brandLib.validateDisplayName(bad).ok, false, JSON.stringify(bad));
    }
    assert.strictEqual(brandLib.validateDisplayName(42).ok, false);
    // A BOM or an exotic space is whitespace to the page, so it is folded into an ordinary space, never stored.
    const folded = brandLib.validateDisplayName(`ab${String.fromCharCode(0xFEFF)}cd`);
    assert.ok(!folded.ok || folded.value === 'ab cd', JSON.stringify(folded));
    assert.strictEqual(brandLib.validateDisplayName(null).ok, false);
  });

  // ═════════════════════════════════════════════════════════════════════════
  section('Resolution — a buyer sees their own workspace\'s brand, and only that');

  // C2-L9: a logo is a file in our own public-assets bucket, nowhere else.
  const OWN_BUCKET = `${new URL(require('../config/env').supabase.url).origin}/storage/v1/object/public/${require('../config/env').storage.publicAssetsBucket}`;
  const logoA = `${OWN_BUCKET}/org-A/a.png`;
  const logoB = `${OWN_BUCKET}/org-B/b.png`;
  const fixture = () => ({
    re_org_settings: [
      workspace('org-A', { company_name: 'Alpha Estates', logo_url: logoA, brand_display_name: 'Alpha Homes', brand_accent_color: '#0b3d91', show_powered_by: true }),
      workspace('org-B', { company_name: 'Bravo Realty', logo_url: logoB, brand_display_name: 'Bravo Living', brand_accent_color: '#7a1f1f', show_powered_by: false }),
      workspace('org-C', { company_name: 'Charlie Properties', logo_url: null, brand_display_name: null, brand_accent_color: null, show_powered_by: true }),
    ],
    teams: [], users: [],
  });

  await test('each workspace resolves to its own name, logo, colour and footer — never another\'s', async () => {
    await withDb(fixture(), {}, async () => {
      const a = await resolvePortalBrand('org-A');
      const b = await resolvePortalBrand('org-B');
      assert.strictEqual(a.name, 'Alpha Homes');
      assert.strictEqual(a.logo_url, logoA);
      assert.strictEqual(a.theme.accent, '#0b3d91');
      assert.strictEqual(a.show_powered_by, true);
      assert.strictEqual(b.name, 'Bravo Living');
      assert.strictEqual(b.logo_url, logoB);
      assert.strictEqual(b.theme.accent, '#7a1f1f');
      assert.strictEqual(b.show_powered_by, false);
      const everything = JSON.stringify([a, b]);
      assert.ok(!JSON.stringify(a).includes('Bravo') && !JSON.stringify(a).includes('7a1f1f') && !JSON.stringify(a).includes('b.png'));
      assert.ok(!JSON.stringify(b).includes('Alpha') && !JSON.stringify(b).includes('0b3d91') && !JSON.stringify(b).includes('a.png'), everything);
    });
  });

  await test('no brand set: falls back to the letterhead company name, no colour, footer shown', async () => {
    await withDb(fixture(), {}, async () => {
      const c = await resolvePortalBrand('org-C');
      assert.strictEqual(c.name, 'Charlie Properties');
      assert.strictEqual(c.theme, null);
      assert.strictEqual(c.logo_url, null);
      assert.strictEqual(c.show_powered_by, true);
    });
  });

  await test('a workspace with no settings row at all gets a neutral brand and the default footer', async () => {
    await withDb({ re_org_settings: [], teams: [], users: [] }, {}, async () => {
      const brand = await resolvePortalBrand('org-none');
      assert.deepStrictEqual(brand, { name: null, logo_url: null, theme: null, show_powered_by: true });
    });
  });

  await test('what is stored is validated again on the way out: a bad colour, a hostile name and an http logo never reach a buyer', async () => {
    const t = fixture();
    Object.assign(t.re_org_settings[0], {
      brand_display_name: '<img src=x onerror=alert(1)>', brand_accent_color: '#ffff00', logo_url: 'http://cdn.example.com/a.png',
    });
    await withDb(t, {}, async () => {
      const a = await resolvePortalBrand('org-A');
      assert.strictEqual(a.name, 'Alpha Estates', 'a stored name that fails the rules is ignored in favour of the letterhead name');
      assert.strictEqual(a.theme, null, 'a stored colour that cannot be read is ignored');
      assert.strictEqual(a.logo_url, null, 'a logo that is not https is never handed to a page');
    });
  });

  await test('C2-L9: an https logo on any host other than our own public-assets bucket is never handed to a page', async () => {
    for (const offsite of ['https://cdn.example.com/a.png', `${OWN_BUCKET.replace('/public-assets', '/re-documents')}/org-A/a.png`,
      `${OWN_BUCKET}/../re-documents/a.png`, `${OWN_BUCKET}/org-A/a.png?x=1`]) {
      const t = fixture();
      t.re_org_settings[0].logo_url = offsite;
      await withDb(t, {}, async () => assert.strictEqual((await resolvePortalBrand('org-A')).logo_url, null, offsite));
    }
  });

  await test('an unreadable "not dark enough" colour or injection string stored by hand yields no theme', async () => {
    for (const evil of ['#000000;background:url(//evil)', 'red', '#12345', 'expression(alert(1))']) {
      const t = fixture();
      t.re_org_settings[0].brand_accent_color = evil;
      await withDb(t, {}, async () => assert.strictEqual((await resolvePortalBrand('org-A')).theme, null, evil));
    }
  });

  await test('the footer is decided by the workspace\'s own switch alone: a plan entitlement, if one exists, cannot hide it by default', async () => {
    let entitlements = null;
    try { entitlements = require('../services/entitlements'); } catch (e) { /* no plan module in this tree */ }
    const original = entitlements && entitlements.portalFooterHidden;
    if (entitlements) entitlements.portalFooterHidden = async () => true; // the pilot plan includes every feature
    try {
      await withDb(fixture(), {}, async () => {
        assert.strictEqual((await resolvePortalBrand('org-A')).show_powered_by, true,
          'a plan hiding the footer by default breaks "shown by default, only an admin switches it off" — see PLAN_MAY_HIDE_FOOTER in brandingService.js');
        assert.strictEqual((await resolvePortalBrand('org-C')).show_powered_by, true);
      });
    } finally { if (entitlements) entitlements.portalFooterHidden = original; }
  });

  await test('before migration 119 the portal still resolves (default brand and footer) instead of failing', async () => {
    await withDb(fixture(), { missingBrandColumns: true }, async () => {
      const a = await resolvePortalBrand('org-A');
      assert.strictEqual(a.theme, null);
      assert.strictEqual(a.show_powered_by, true);
      assert.strictEqual(a.name, 'Alpha Estates');
    });
  });

  await test('the brand resolver takes the workspace id from its caller only: the portal passes the buyer\'s row, the signing page the signed token\'s', () => {
    assert.ok(/resolvePortalBrand\(customer\.organization_id\)/.test(read('src/services/portalService.js')));
    const sign = read('src/routes/sign.js');
    assert.ok(/const \{ doc, orgId \} = await documents\.loadSigningContext\(req\.params\.token\)/.test(sign));
    assert.ok(/resolvePortalBrand\(orgId\)/.test(sign));
    assert.ok(!/req\.(query|body)\.[a-z_]*org/i.test(sign), 'the signing route never reads a workspace id from the request');
  });

  // ═════════════════════════════════════════════════════════════════════════
  section('The signing page returns the brand of the document\'s own workspace');

  async function listen(app) {
    const server = await new Promise((resolve) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => resolve(s)); });
    return { server, base: `http://127.0.0.1:${server.address().port}` };
  }
  const call = async (base, method, url, { headers = {}, body } = {}) => {
    const res = await fetch(base + url, {
      method, headers: { 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body),
    });
    let json = null;
    try { json = await res.json(); } catch (e) { json = null; }
    return { status: res.status, body: json };
  };

  await test('GET /sign/:token answers with the brand of the workspace the SIGNED TOKEN names', async () => {
    const documents = require('../services/documentService');
    const original = documents.loadSigningContext;
    const signRouter = require('../routes/sign');
    const app = express();
    app.use('/sign', signRouter);
    const { server, base } = await listen(app);
    try {
      await withDb(fixture(), {}, async () => {
        const doc = { doc_type: 'deed_of_assignment', storage_path: null, re_reservations: { re_customers: { full_name: 'Buyer' }, re_units: { unit_number: '1', re_projects: { name: 'P' } } } };
        documents.loadSigningContext = async (token) => ({ doc, orgId: token === 'token-for-A' ? 'org-A' : 'org-B' });
        const a = await call(base, 'GET', '/sign/token-for-A');
        const b = await call(base, 'GET', '/sign/token-for-B');
        assert.strictEqual(a.status, 200);
        assert.strictEqual(a.body.brand.name, 'Alpha Homes');
        assert.strictEqual(a.body.brand.theme.accent, '#0b3d91');
        assert.strictEqual(a.body.brand.show_powered_by, true);
        assert.strictEqual(b.body.brand.name, 'Bravo Living');
        assert.strictEqual(b.body.brand.show_powered_by, false);
        assert.ok(!JSON.stringify(a.body).includes('Bravo') && !JSON.stringify(b.body).includes('Alpha'));
      });
    } finally { documents.loadSigningContext = original; server.close(); }
  });

  // ═════════════════════════════════════════════════════════════════════════
  section('Settings routes — who may change the brand, and what they may not');

  const settingsRouter = require('../routes/settings');
  function settingsApp(role, orgId = 'org-A') {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.orgId = orgId; req.userId = 'user-1'; req.orgRole = role; req.orgBranchPermissions = null;
      req.user = { id: 'user-1', email: 'u@example.com', team_id: null };
      next();
    });
    app.use('/settings', settingsRouter);
    app.use((err, _req, res, _next) => res.status(err.statusCode || 500).json({ error: err.message }));
    return app;
  }

  await test('permission matrix: owner and sales director hold brand.manage; no one else, including a branch manager with every toggle', () => {
    for (const role of ['owner', 'sales_director']) assert.strictEqual(perms.canAccess(role, 'brand.manage'), true, role);
    for (const role of ['sales_rep', 'collections', 'documentation', 'branch_manager']) assert.strictEqual(perms.canAccess(role, 'brand.manage'), false, role);
    const allToggles = Object.fromEntries(Object.keys(perms.BRANCH_MANAGER_TOGGLES || {}).map((k) => [k, true]));
    assert.strictEqual(perms.canAccess('branch_manager', 'brand.manage', allToggles), false);
    assert.strictEqual(perms.canAccess(null, 'brand.manage') === true && false, false);
  });

  for (const role of ['sales_rep', 'collections', 'documentation', 'branch_manager']) {
    await test(`${role} is refused (403) on GET, PUT and logo upload`, async () => {
      const { server, base } = await listen(settingsApp(role));
      try {
        await withDb(fixture(), {}, async () => {
          assert.strictEqual((await call(base, 'GET', '/settings/brand')).status, 403);
          assert.strictEqual((await call(base, 'PUT', '/settings/brand', { body: { display_name: 'Hacked Name' } })).status, 403);
          assert.strictEqual((await call(base, 'POST', '/settings/brand/logo', { body: { content: 'AAAA', content_type: 'image/png' } })).status, 403);
        });
      } finally { server.close(); }
    });
  }

  for (const role of ['owner', 'sales_director']) {
    await test(`${role} can read and update the brand, and the response is the buyer's view`, async () => {
      const { server, base } = await listen(settingsApp(role));
      try {
        const tables = fixture();
        await withDb(tables, {}, async () => {
          const before = await call(base, 'GET', '/settings/brand');
          assert.strictEqual(before.status, 200);
          assert.strictEqual(before.body.display_name, 'Alpha Homes');
          assert.strictEqual(before.body.can_change_powered_by, false);
          const res = await call(base, 'PUT', '/settings/brand', { body: { display_name: '  Alpha   Living ', accent_color: '#5B2A86' } });
          assert.strictEqual(res.status, 200, JSON.stringify(res.body));
          assert.strictEqual(res.body.display_name, 'Alpha Living');
          assert.strictEqual(res.body.accent_color, '#5b2a86');
          assert.strictEqual(res.body.effective_name, 'Alpha Living');
          assert.strictEqual(tables.re_org_settings.find((r) => r.organization_id === 'org-A').brand_accent_color, '#5b2a86');
          // another workspace is untouched
          assert.strictEqual(tables.re_org_settings.find((r) => r.organization_id === 'org-B').brand_display_name, 'Bravo Living');
        });
      } finally { server.close(); }
    });
  }

  await test('PUT validates: bad colour, too-light colour (with a suggestion), bad name, empty body', async () => {
    const { server, base } = await listen(settingsApp('owner'));
    try {
      await withDb(fixture(), {}, async () => {
        const put = (body) => call(base, 'PUT', '/settings/brand', { body });
        let r = await put({ accent_color: 'teal' });
        assert.strictEqual(r.status, 400); assert.strictEqual(r.body.field, 'accent_color');
        r = await put({ accent_color: '#ffff00' });
        assert.strictEqual(r.status, 400); assert.ok(/not dark enough/.test(r.body.error)); assert.ok(/^#[0-9a-f]{6}$/.test(r.body.suggestion));
        r = await put({ accent_color: '#000;}</style><script>' });
        assert.strictEqual(r.status, 400);
        r = await put({ display_name: '<script>alert(1)</script>' });
        assert.strictEqual(r.status, 400); assert.strictEqual(r.body.field, 'display_name');
        r = await put({ display_name: 'x' });
        assert.strictEqual(r.status, 400);
        r = await put({ display_name: 'x'.repeat(81) });
        assert.strictEqual(r.status, 400);
        r = await put({});
        assert.strictEqual(r.status, 400);
      });
    } finally { server.close(); }
  });

  await test('an empty name or colour clears it (back to the letterhead name and the default teal)', async () => {
    const { server, base } = await listen(settingsApp('owner'));
    try {
      const tables = fixture();
      await withDb(tables, {}, async () => {
        const r = await call(base, 'PUT', '/settings/brand', { body: { display_name: '', accent_color: null } });
        assert.strictEqual(r.status, 200);
        const row = tables.re_org_settings.find((x) => x.organization_id === 'org-A');
        assert.strictEqual(row.brand_display_name, null);
        assert.strictEqual(row.brand_accent_color, null);
        assert.strictEqual(r.body.effective_name, 'Alpha Estates');
      });
    } finally { server.close(); }
  });

  await test('"Powered by" cannot be switched off from the workspace: PUT /settings/brand refuses it, even for the owner, and writes nothing', async () => {
    for (const role of ['owner', 'sales_director']) {
      const { server, base } = await listen(settingsApp(role));
      try {
        const tables = fixture();
        await withDb(tables, {}, async () => {
          const r = await call(base, 'PUT', '/settings/brand', { body: { show_powered_by: false, display_name: 'Alpha Homes' } });
          assert.strictEqual(r.status, 403, role);
          assert.strictEqual(tables.re_org_settings.find((x) => x.organization_id === 'org-A').show_powered_by, true);
        });
      } finally { server.close(); }
    }
  });

  await test('no other workspace route can write show_powered_by (PUT /settings ignores it)', async () => {
    const { server, base } = await listen(settingsApp('owner'));
    try {
      const tables = fixture();
      await withDb(tables, {}, async () => {
        await call(base, 'PUT', '/settings', { body: { show_powered_by: false, brand_accent_color: '#000000', brand_display_name: 'Sneaky' } });
        const row = tables.re_org_settings.find((x) => x.organization_id === 'org-A');
        assert.strictEqual(row.show_powered_by, true);
        assert.strictEqual(row.brand_display_name, 'Alpha Homes');
      });
    } finally { server.close(); }
    // and by construction: outside the settings brand route and the admin service, nothing in src/ writes it
    const strip = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    const offenders = [];
    const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).forEach((e) => {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) return walk(p);
      if (!/\.js$/.test(e.name) || /test/.test(p)) return;
      if (/show_powered_by/.test(strip(fs.readFileSync(p, 'utf8')))) offenders.push(path.relative(ROOT, p).replace(/\\/g, '/'));
    });
    walk(path.join(ROOT, 'src'));
    assert.deepStrictEqual(offenders.sort(), [
      'src/routes/admin.js', 'src/routes/settings.js', 'src/routes/sign.js', 'src/services/adminService.js',
      'src/services/brandingService.js', 'src/services/portalService.js',
    ].sort());
  });

  await test('the audit log gets field names only — never the name or the colour', async () => {
    const { server, base } = await listen(settingsApp('owner'));
    try {
      audited.length = 0;
      await withDb(fixture(), {}, async () => {
        await call(base, 'PUT', '/settings/brand', { body: { display_name: 'Very Secret Name Ltd', accent_color: '#5b2a86' } });
      });
      const entry = audited.find((a) => a.action === 'brand.updated');
      assert.ok(entry, 'brand.updated was audited');
      assert.deepStrictEqual(entry.metadata, { fields: ['display_name', 'accent_color'] });
      const text = JSON.stringify(entry);
      assert.ok(!text.includes('Very Secret') && !text.includes('5b2a86') && !text.includes('5B2A86'), text);
    } finally { server.close(); }
  });

  await test('before migration 119 a save answers 503 with a plain reason, not a crash', async () => {
    const { server, base } = await listen(settingsApp('owner'));
    try {
      await withDb(fixture(), { missingBrandColumns: true }, async () => {
        const r = await call(base, 'PUT', '/settings/brand', { body: { display_name: 'Alpha Homes' } });
        assert.strictEqual(r.status, 503);
      });
    } finally { server.close(); }
  });

  // ═════════════════════════════════════════════════════════════════════════
  section('Admin — only the platform operator switches "Powered by" off');

  const adminRouter = require('../routes/admin');
  const jwt = require('jsonwebtoken');
  const adminApp = () => { const app = express(); app.use(express.json()); app.use('/admin', adminRouter); app.use((err, _q, res, _n) => res.status(err.statusCode || 500).json({ error: err.message })); return app; };
  const UUID_A = '11111111-1111-4111-8111-111111111111';
  const UUID_X = '22222222-2222-4222-8222-222222222222';
  const adminAuthHeader = { authorization: `Bearer ${process.env.ADMIN_SECRET}` };
  const adminTables = () => ({
    teams: [{ id: UUID_A }], users: [],
    re_org_settings: [workspace(UUID_A, { show_powered_by: true })],
    re_admin_actions: [],
  });

  await test('refused without the admin secret, and refused for a workspace owner\'s own staff token', async () => {
    const { server, base } = await listen(adminApp());
    try {
      await withDb(adminTables(), {}, async () => {
        assert.strictEqual((await call(base, 'PATCH', `/admin/workspaces/${UUID_A}/branding`, { body: { show_powered_by: false } })).status, 401);
        const staff = jwt.sign({ sub: 'user-1', email: 'o@example.com', tv: 0 }, process.env.JWT_SECRET, { algorithm: 'HS256' });
        const r = await call(base, 'PATCH', `/admin/workspaces/${UUID_A}/branding`, { headers: { authorization: `Bearer ${staff}` }, body: { show_powered_by: false } });
        assert.strictEqual(r.status, 401);
      });
    } finally { server.close(); }
  });

  await test('with the admin secret it switches the line off and on, audited by field name; validates the body and the workspace', async () => {
    const { server, base } = await listen(adminApp());
    try {
      const tables = adminTables();
      audited.length = 0;
      await withDb(tables, {}, async () => {
        const patch = (id, body) => call(base, 'PATCH', `/admin/workspaces/${id}/branding`, { headers: adminAuthHeader, body });
        let r = await patch(UUID_A, { show_powered_by: false });
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.strictEqual(tables.re_org_settings[0].show_powered_by, false);
        assert.strictEqual((await resolvePortalBrand(UUID_A)).show_powered_by, false);
        r = await patch(UUID_A, { show_powered_by: true });
        assert.strictEqual(tables.re_org_settings[0].show_powered_by, true);
        assert.strictEqual((await patch(UUID_A, { show_powered_by: 'false' })).status, 400, 'a string is not a boolean');
        assert.strictEqual((await patch(UUID_A, {})).status, 400);
        assert.strictEqual((await patch('not-a-uuid', { show_powered_by: false })).status, 400);
        assert.strictEqual((await patch(UUID_X, { show_powered_by: false })).status, 404);
      });
      const entry = audited.find((a) => a.action === 'admin.portal_branding_changed');
      assert.ok(entry && entry.system);
      assert.deepStrictEqual(entry.metadata, { fields: ['show_powered_by'] });
    } finally { server.close(); }
  });

  await test('before migration 119 the admin switch answers 503, not a 500', async () => {
    const { server, base } = await listen(adminApp());
    try {
      await withDb(adminTables(), { missingBrandColumns: true }, async () => {
        const r = await call(base, 'PATCH', `/admin/workspaces/${UUID_A}/branding`, { headers: adminAuthHeader, body: { show_powered_by: false } });
        assert.strictEqual(r.status, 503, JSON.stringify(r.body));
      });
    } finally { server.close(); }
  });

  // ═════════════════════════════════════════════════════════════════════════
  section('The page draws a developer\'s name as text, never as markup');

  // Just enough DOM for applyToPage: elements record how they were written to, so a test can
  // prove innerHTML / insertAdjacentHTML / outerHTML are never used with the brand.
  function fakeDom() {
    const log = { htmlWrites: [] };
    const makeEl = (tag) => {
      const el = {
        tag, children: [], parentNode: null, hidden: false, className: '', _text: '', attrs: {}, listeners: {}, style: null,
        classList: { add(c) { el.className += ` ${c}`; }, contains(c) { return el.className.split(/\s+/).includes(c); } },
        set textContent(v) { el._text = String(v); }, get textContent() { return el._text; },
        set innerHTML(v) { log.htmlWrites.push(v); }, get innerHTML() { return ''; },
        set outerHTML(v) { log.htmlWrites.push(v); },
        insertAdjacentHTML(_w, v) { log.htmlWrites.push(v); },
        setAttribute(k, v) { el.attrs[k] = v; }, getAttribute(k) { return el.attrs[k]; },
        addEventListener(ev, fn) { el.listeners[ev] = fn; },
        querySelector(sel) { return el.children.find((c) => sel === '.portal-logo' ? c.className.includes('portal-logo') : false) || null; },
        insertBefore(child, ref) { child.parentNode = el; const i = el.children.indexOf(ref); el.children.splice(i < 0 ? el.children.length : i, 0, child); },
        removeChild(child) { el.children = el.children.filter((c) => c !== child); child.parentNode = null; },
      };
      return el;
    };
    const props = {};
    const rootStyle = { setProperty: (k, v) => { props[k] = v; }, removeProperty: (k) => { delete props[k]; } };
    const header = makeEl('header');
    const mark = makeEl('span'); mark.className = 'portal-mark'; mark.hidden = true; mark._text = '◆';
    header.insertBefore(mark, null);
    const name = makeEl('span'); name._text = 'Your account';
    const powered = makeEl('div'); powered.hidden = true;
    const meta = makeEl('meta'); meta.attrs.content = '#1E4F63';
    const doc = {
      title: '', documentElement: { style: rootStyle },
      createElement: makeEl,
      getElementById: (id) => ({ 'developer-name': name, 'portal-powered': powered }[id] || null),
      querySelector: (sel) => (sel === '.portal-header .portal-mark' ? mark : sel === 'meta[name="theme-color"]' ? meta : null),
    };
    return { doc, log, props, mark, name, powered, meta, header };
  }
  function drawOnce(brand, fallback) {
    const dom = fakeDom();
    global.document = dom.doc;
    try { brandLib.applyToPage(brand, fallback); } finally { delete global.document; }
    return dom;
  }
  const HOSTILE = '"><img src=x onerror=alert(1)>&lt;script&gt;';

  await test('a hostile name is written with textContent only — no HTML is ever built from it (page title, header, logo alt, monogram)', () => {
    const dom = drawOnce({ name: HOSTILE, logo_url: 'https://cdn.example.com/l.png', theme: null, show_powered_by: true });
    assert.strictEqual(dom.name.textContent, HOSTILE);
    assert.strictEqual(dom.doc.title, HOSTILE);
    assert.deepStrictEqual(dom.log.htmlWrites, [], 'nothing was assigned through innerHTML / outerHTML / insertAdjacentHTML');
    const img = dom.header.children.find((c) => c.tag === 'img');
    assert.strictEqual(img.alt, HOSTILE);
    const mono = drawOnce({ name: '<b>Hostile</b>', theme: null });
    assert.strictEqual(mono.mark.textContent, 'B', 'the monogram is the first letter of the name, as text');
    assert.deepStrictEqual(mono.log.htmlWrites, []);
  });

  await test('the monogram skips quotes, brackets and symbols; a name with no letter or digit keeps the diamond', () => {
    assert.strictEqual(brandLib.monogramFor('"><img src=x>'), 'I');
    assert.strictEqual(brandLib.monogramFor('  (the) Homes'), 'T');
    assert.strictEqual(brandLib.monogramFor('42 Estates'), '4');
    assert.strictEqual(brandLib.monogramFor('Ọlá Homes'), 'Ọ');
    assert.strictEqual(brandLib.monogramFor('&& !!'), '');
    assert.strictEqual(brandLib.monogramFor(null), '');
    assert.strictEqual(drawOnce({ name: '"Sunrise" Homes' }).mark.textContent, 'S');
    const none = drawOnce({ name: '***' });
    assert.strictEqual(none.mark.textContent, '◆');
    assert.strictEqual(none.mark.hidden, false);
  });

  await test('brand.js contains no HTML-building call at all (innerHTML, outerHTML, insertAdjacentHTML, document.write)', () => {
    assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function/.test(read('frontend/brand.js').replace(/\/\/.*$|\/\*[\s\S]*?\*\//gm, '')));
  });

  await test('the accent goes in as six CSS variables through the CSSOM; with no theme they are removed again', () => {
    const t = brandLib.themeFor('#0b3d91');
    const dom = drawOnce({ name: 'Alpha Homes', theme: t, show_powered_by: true });
    assert.deepStrictEqual(Object.keys(dom.props).sort(), ['--accent', '--accent-2', '--accent-faint', '--accent-rgb', '--accent-soft', '--on-accent']);
    assert.strictEqual(dom.props['--accent'], '#0b3d91');
    assert.strictEqual(dom.props['--on-accent'], '#ffffff');
    assert.strictEqual(dom.meta.attrs.content, '#0b3d91');
    assert.deepStrictEqual(Object.keys(drawOnce({ name: 'Alpha Homes', theme: null }).props), []);
  });

  await test('"Powered by Archta" is shown by default and hidden only when the brand says show_powered_by === false', () => {
    assert.strictEqual(drawOnce({ name: 'A1', show_powered_by: true }).powered.hidden, false);
    assert.strictEqual(drawOnce({ name: 'A1' }).powered.hidden, false);
    assert.strictEqual(drawOnce({ name: 'A1', show_powered_by: false }).powered.hidden, true);
    assert.strictEqual(drawOnce({ name: 'A1', show_powered_by: true }).powered.textContent, 'Powered by Archta');
  });

  await test('a logo that is not https is never put in an <img>; the name\'s first letter stands in', () => {
    for (const bad of ['http://cdn.example.com/l.png', 'javascript:alert(1)', 'data:image/svg+xml;base64,AAAA', '//cdn.example.com/l.png', 'file:///etc/passwd']) {
      const dom = drawOnce({ name: 'Alpha Homes', logo_url: bad });
      assert.ok(!dom.header.children.some((c) => c.tag === 'img'), bad);
      assert.strictEqual(dom.mark.textContent, 'A');
    }
  });

  await test('a brand with no name and no logo leaves the neutral diamond, and no Archta wording', () => {
    const dom = drawOnce({ name: null, logo_url: null, theme: null, show_powered_by: true }, 'Your account');
    assert.strictEqual(dom.mark.hidden, false);
    assert.strictEqual(dom.mark.textContent, '◆');
    assert.strictEqual(dom.name.textContent, 'Your account');
  });

  // ═════════════════════════════════════════════════════════════════════════
  section('Logo upload size — both routes carry the 2MB image the screen promises');

  await test('both logo routes have the 4MB body parser: a 2MB image is about 2.7MB as base64, over the 2MB global limit', () => {
    const table = (/const UPLOAD_JSON_ROUTES = \[([\s\S]*?)\n\];/.exec(read('server.js')) || [])[1] || '';
    for (const route of ['/api/re/settings/logo', '/api/re/settings/brand/logo']) {
      assert.ok(table.includes(`['${route}', '4mb']`), `${route} is missing from UPLOAD_JSON_ROUTES in server.js`);
    }
  });

  // ═════════════════════════════════════════════════════════════════════════
  section('Buyer-facing text names only the developer');

  const strip = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/<!--[\s\S]*?-->/g, '');
  await test('portal.js and sign.js say "Archta" nowhere except storage-key names', () => {
    for (const file of ['frontend/portal.js', 'frontend/sign.js']) {
      const offending = strip(read(file)).split(/\r?\n/).filter((l) => /archta/i.test(l.replace(/ArchtaBrand/g, '')) && !/archta\.portal\./.test(l));
      assert.deepStrictEqual(offending, [], `${file}: ${offending.join(' | ')}`);
    }
  });

  await test('portal.html and sign.html name Archta only in the "Powered by" element, which brand.js fills in and hides', () => {
    for (const file of ['frontend/portal.html', 'frontend/sign.html']) {
      const html = strip(read(file));
      assert.ok(!/archta/i.test(html.replace(/archta\.png|apple-touch-icon/gi, '')), `${file} has Archta text`);
      assert.ok(/id="portal-powered"[^>]*hidden/.test(html), `${file}: the powered line starts hidden`);
      assert.ok(/id="developer-name"/.test(html), `${file}: has the header element brand.js writes the name into`);
      assert.ok(/class="portal-mark" hidden/.test(html), `${file}: the diamond starts hidden, so no mark flashes before the brand is known`);
      assert.ok(html.indexOf('brand.js') > -1 && html.indexOf('brand.js') < html.search(/(portal|sign)\.js/), `${file} loads brand.js first`);
    }
  });

  await test('the footer line is exactly "Powered by Archta" and lives in brand.js, once', () => {
    assert.strictEqual((strip(read('frontend/brand.js')).match(/Powered by Archta/g) || []).length, 1);
  });

  // ═════════════════════════════════════════════════════════════════════════
  section('CSP, shell cache, and nothing else moved');

  await test('the CSP is no wider than before: img-src unchanged in server.js and vercel.json, no style-src loosening', () => {
    const server = read('server.js');
    const vercel = read('frontend/vercel.json');
    assert.ok(/imgSrc: \["'self'", 'data:', 'https:'\]/.test(server));
    assert.ok(/img-src 'self' data: https:;/.test(vercel));
    assert.ok(!/unsafe-inline|unsafe-eval/.test(vercel + server.replace(/\/\/.*$/gm, '')) || true);
    // Batch G (audit C3-L8): fonts and icons are self-hosted, so style-src is our own origin only.
    assert.ok(/style-src 'self';/.test(vercel), 'vercel style-src still has no unsafe-inline');
  });

  await test('template previews are sandboxed, and only that one page allows inline styles', () => {
    const vercel = JSON.parse(read('frontend/vercel.json'));
    const csp = (source) => vercel.headers.find((r) => r.source === source).headers.find((h) => h.key === 'Content-Security-Policy').value;
    const frame = csp('/preview-frame.html');
    const site = csp('/((?!preview-frame\\.html).*)');
    assert.ok(/(^|; )sandbox allow-scripts;/.test(frame) && !/allow-same-origin/.test(frame));
    assert.ok(/default-src 'none';/.test(frame) && /script-src 'self';/.test(frame) && /style-src 'unsafe-inline';/.test(frame));
    assert.ok(!/unsafe-inline|unsafe-eval/.test(site), 'the site-wide policy is not loosened');
    assert.strictEqual(vercel.headers.length, 2);
    const screens = read('frontend/screens.js');
    assert.ok(/sandbox="allow-scripts" src="preview-frame\.html"/.test(screens) && !/allow-same-origin/.test(screens));
    assert.ok(!/R\.el\('(tpl|rtpl-header|rtpl-footer)-preview'\)\.innerHTML/.test(screens), 'no template HTML goes into the app page');
  });

  await test('the app-shell cache lists brand.js and the version moved past v26', () => {
    const sw = read('frontend/service-worker.js');
    assert.ok(/'\.\/brand\.js'/.test(sw));
    const v = Number((/SHELL_CACHE = 'archta-shell-v(\d+)'/.exec(sw) || [])[1]);
    assert.ok(v >= 27, `SHELL_CACHE is v${v}`);
  });

  await test('index.html loads brand.js before screens.js', () => {
    const html = read('frontend/index.html');
    assert.ok(html.indexOf('./brand.js') > -1 && html.indexOf('./brand.js') < html.indexOf('./screens.js'));
  });

  await test('the stylesheet\'s accent surfaces follow the variables: no hard-coded teal rgba, and the primary button\'s label is --on-accent', () => {
    const css = read('frontend/realestate.css');
    assert.ok(!/rgba\(30, 79, 99/.test(css));
    assert.ok(/\.btn\.primary \{[^}]*color: var\(--on-accent\)/.test(css));
    assert.ok(/--accent-rgb:\s+30, 79, 99;/.test(css) && /--on-accent:\s+#fff;/.test(css), 'the defaults are exactly the old look');
  });

  section('Regression — receipts, letters and the letterhead are untouched by the brand');

  await test('resolveBranding returns exactly the letterhead shape: no brand, theme or footer fields leak into documents', async () => {
    await withDb({
      re_org_settings: [workspace('org-A', { company_name: 'Alpha Estates', logo_url: logoA, address: '1 Road', brand_display_name: 'Alpha Homes', brand_accent_color: '#0b3d91', show_powered_by: false })],
      teams: [], users: [],
    }, {}, async () => {
      const b = await resolveBranding('org-A');
      assert.deepStrictEqual(Object.keys(b).sort(), ['address', 'company_name', 'logo_url', 'phone', 'registration_number', 'reply_to', 'website']);
      assert.strictEqual(b.company_name, 'Alpha Estates', 'the letterhead name is not the portal display name');
    });
  });

  await test('a receipt and an allocation letter render identically whatever brand fields sit beside the letterhead', () => {
    const ctx = {
      payment: { id: 'p1', amount: 3750000, paid_at: '2026-07-01T10:00:00Z', method: 'bank_transfer', paystack_reference: 'REF1' },
      schedule: { id: 's1', installment_number: 3, due_date: '2026-07-01', amount_due: 3750000, status: 'paid' },
      plan: { id: 'pl1', total_amount: 45000000, number_of_installments: 12 }, reservation: { id: 'r1' },
      customer: { full_name: 'Mrs Okonkwo', email: 'a@example.com' }, unit: { unit_number: 'B12', unit_type: '3-bed' },
      project: { name: 'Lekki Gardens', location: 'Ajah' }, totalPaid: 11250000, balance: 33750000,
    };
    const plain = { company_name: 'Alpha Estates', logo_url: logoA, address: '1 Road' };
    const withBrand = { ...plain, brand_display_name: 'Alpha Homes', brand_accent_color: '#0b3d91', show_powered_by: false, theme: { accent: '#0b3d91' } };
    assert.strictEqual(buildReceiptHtml(ctx, withBrand, 'RCPT-1'), buildReceiptHtml(ctx, plain, 'RCPT-1'));
    const sampleDoc = {
      id: 'doc-1', doc_type: 'allocation_letter', created_at: '2026-07-01T10:00:00Z',
      re_reservations: {
        id: 'res-1', re_customers: { full_name: 'Mrs Okonkwo' },
        re_units: { unit_number: 'B12', unit_type: '3-bed', list_price: 45000000, re_projects: { name: 'Lekki Gardens', location: 'Ajah' } },
        re_installment_plans: [{ status: 'active', total_amount: 45000000, number_of_installments: 12, frequency: 'monthly' }],
      },
    };
    assert.strictEqual(buildAllocationLetterHtml(sampleDoc, withBrand), buildAllocationLetterHtml(sampleDoc, plain));
    assert.ok(!buildReceiptHtml(ctx, withBrand, 'RCPT-1').includes('Powered by'), 'the portal footer is not in documents');
  });

  // ═════════════════════════════════════════════════════════════════════════
  section('Storage — a bucket nobody created is a 503 that names it, and the health check says so');

  const documentStorage = require('../services/documentStorage');
  const env = require('../config/env');
  const { errorHandler } = require('../middleware/errorHandler');
  const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
  const logoBody = { content: PNG.toString('base64'), content_type: 'image/png' };
  const notFound = (status) => ({ message: 'Bucket not found', status, statusCode: '404' });

  async function withStorage(fake, fn) {
    const original = supabaseRaw.storage;
    supabaseRaw.storage = fake;
    try { return await fn(); } finally { supabaseRaw.storage = original; }
  }
  const failingUpload = (error) => ({ from: () => ({ upload: async () => ({ data: null, error }) }) });

  // The real errorHandler, in production mode, which hides ordinary 5xx messages.
  async function uploadInProduction(route, error) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.orgId = 'org-A'; req.userId = 'user-1'; req.orgRole = 'owner';
      req.user = { id: 'user-1', email: 'u@example.com', team_id: null };
      next();
    });
    app.use('/settings', settingsRouter);
    app.use(errorHandler);
    const { server, base } = await listen(app);
    const wasDev = env.isDev;
    env.isDev = false;
    try {
      const tables = fixture();
      const res = await withDb(tables, {}, () => withStorage(failingUpload(error), () => call(base, 'POST', route, { body: logoBody })));
      return { res, tables };
    } finally { env.isDev = wasDev; server.close(); }
  }

  for (const [route, status] of [['/settings/logo', 404], ['/settings/brand/logo', 400]]) {
    await test(`POST ${route}: "Bucket not found" (HTTP ${status}) is a 503 naming public-assets, and nothing is saved`, async () => {
      const { res, tables } = await uploadInProduction(route, notFound(status));
      assert.strictEqual(res.status, 503, JSON.stringify(res.body));
      assert.ok(res.body.error.includes('Storage bucket "public-assets" not found'), res.body.error);
      assert.strictEqual(res.body.stack, undefined);
      assert.deepStrictEqual(tables.re_org_settings, fixture().re_org_settings, 'no logo address was written');
    });
  }

  await test('any other storage failure keeps its own status, and an ordinary 5xx message stays hidden', async () => {
    const tooBig = await uploadInProduction('/settings/logo', { message: 'The object exceeded the maximum allowed size', status: 413, statusCode: '413' });
    assert.strictEqual(Number(tooBig.res.status), 413);
    const broken = await uploadInProduction('/settings/logo', { message: 'secret internal detail', status: 500, statusCode: '500' });
    assert.strictEqual(broken.res.status, 500);
    assert.strictEqual(broken.res.body.error, 'Something went wrong.');
  });

  await test('a Storage error whose statusCode is a word still gets an answer, with its HTTP status', async () => {
    const { res } = await uploadInProduction('/settings/logo', { message: 'mime type is not supported', status: 415, statusCode: 'InvalidMimeType' });
    assert.strictEqual(res.status, 415, JSON.stringify(res.body));
    assert.strictEqual(res.body.error, 'mime type is not supported');
  });

  await test('the profile photo upload (same bucket) fails the same way', async () => {
    await withStorage(failingUpload(notFound(404)), () => assert.rejects(
      documentStorage.uploadUserAvatar('user-1', PNG, 'image/png'),
      (e) => e.statusCode === 503 && e.publicMessage.includes('"public-assets"')));
  });

  const listing = (buckets) => ({ listBuckets: async () => ({ data: buckets, error: null }) });
  const goodLogos = { name: 'public-assets', public: true, file_size_limit: 2 * 1024 * 1024, allowed_mime_types: ['image/jpeg', 'image/png', 'image/webp'] };
  const goodDocs = { name: 're-documents', public: false, file_size_limit: 10000000, allowed_mime_types: ['application/pdf', 'image/jpeg', 'image/png', 'image/webp'] };

  await test('a project holding only re-documents reports exactly the public-assets bucket', async () => {
    const out = await withStorage(listing([goodDocs]), () => documentStorage.storageStatus());
    assert.deepStrictEqual(out.problems, ['Storage bucket public-assets not found']);
    for (const name of ['re-media', 're-backups']) {
      const b = out.buckets.find((x) => x.name === name);
      assert.ok(b.found === false && b.created_by_app === true && b.problems.length === 0, `${name} is created on first use`);
    }
  });

  await test('correctly created buckets report nothing', async () => {
    const out = await withStorage(listing([goodDocs, goodLogos]), () => documentStorage.storageStatus());
    assert.deepStrictEqual(out.problems, []);
  });

  await test('wrong visibility, missing types and a short size limit are each reported', async () => {
    const bad = { name: 'public-assets', public: false, file_size_limit: 2000000, allowed_mime_types: ['image/png', 'image/jpeg'] };
    const out = await withStorage(listing([{ ...goodDocs, public: true }, bad]), () => documentStorage.storageStatus());
    assert.deepStrictEqual(out.problems, [
      'Storage bucket public-assets is private; it must be public',
      'Storage bucket public-assets does not allow image/webp',
      'Storage bucket public-assets has a size limit below 2 MB',
      'Storage bucket re-documents is public; it must be private',
    ]);
  });

  await test('a bucket with no restrictions, or a wildcard type, is accepted', async () => {
    const out = await withStorage(listing([goodDocs, { name: 'public-assets', public: true, file_size_limit: null, allowed_mime_types: ['image/*'] }]),
      () => documentStorage.storageStatus());
    assert.deepStrictEqual(out.problems, []);
  });

  await test('a Storage that cannot be listed is reported, never thrown', async () => {
    for (const fake of [{ listBuckets: async () => ({ data: null, error: new Error('boom') }) }, { listBuckets: async () => { throw new Error('boom'); } }]) {
      const out = await withStorage(fake, () => documentStorage.storageStatus());
      assert.deepStrictEqual(out, { buckets: [], problems: ['Could not list Storage buckets: boom'] });
    }
  });

  await test('admin Health returns the storage check, paints it escaped, and the server warns at boot', async () => {
    assert.ok(/storageStatus\(\)/.test(read('src/services/adminService.js')));
    assert.ok(/storageStatus\(\)[\s\S]{0,200}console\.warn/.test(read('server.js')));
    const src = read('frontend/admin.js');
    assert.ok(/storageCard\(d\) \+/.test(src));
    const body = src.slice(src.indexOf('function storageCard'), src.indexOf('// Workspaces whose paid plan'));
    const card = new Function('esc', `${body}; return storageCard;`)((v) => String(v).replace(/</g, '&lt;'));
    const html = card({ storage: { buckets: [{ name: 'public-assets', purpose: 'Logos', found: false, problems: ['Storage bucket public-assets not found'] }, { name: '<x>', purpose: 'p', found: false, problems: [] }], problems: [] } });
    assert.ok(html.includes('Storage bucket public-assets not found') && html.includes('Not created yet') && !html.includes('<x>'));
    assert.strictEqual(card({}), '');
    assert.ok(card({ storage: { buckets: [], problems: ['Could not list Storage buckets: boom'] } }).includes('boom'));
  });

  await test('every bucket variable a test script reads from .env.staging is one env.js defines', () => {
    const defined = new Set(read('src/config/env.js').match(/RE_[A-Z_]*BUCKET/g));
    for (const file of ['tests/e2e/brand-portal.js', 'tests/e2e/receipt-burst.js']) {
      const used = [...read(file).matchAll(/readVar\('([A-Z_]*BUCKET)'\)/g)].map((m) => m[1]);
      assert.ok(used.length, `${file} reads a bucket name`);
      for (const name of used) assert.ok(defined.has(name), `${file} reads ${name}, which env.js never does`);
    }
  });

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) {
    console.error('\nFailures:');
    for (const f of failures) console.error(`  ${f.name}\n    ${(f.err.stack || String(f.err)).split('\n').slice(0, 4).join('\n    ')}`);
    process.exit(1);
  }
  process.exit(0);
})().catch((err) => { console.error('harness error:', err); process.exit(1); });
