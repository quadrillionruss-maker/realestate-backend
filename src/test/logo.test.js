// logo.test.js — uploading, replacing and removing a workspace logo.
//
//     npm run test:logo
//
// Offline: the real settings router on a bare Express app, over the in-memory database
// (support/fakeStore.js) and an in-memory Storage. Nothing leaves the machine.
require('./support/testEnv').apply();

const assert = require('assert');
const express = require('express');
const { withFakeStore } = require('./support/fakeStore');

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';

const bytes = (head) => Buffer.concat([Buffer.from(head), Buffer.alloc(64)]);
const PNG = bytes([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG = bytes([0xff, 0xd8, 0xff, 0xe0]);
const WEBP = bytes([...Buffer.from('RIFF'), 0x40, 0, 0, 0, ...Buffer.from('WEBPVP8 ')]);
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try { await fn(); passed += 1; console.log(`  ok   ${name}`); } catch (err) {
    failed += 1;
    console.log(`  FAIL ${name}\n       ${err.message}`);
  }
}

async function world(fn, { uploadError = null } = {}) {
  const env = require('../config/env');
  const ds = require('../services/documentStorage');
  const { supabaseRaw } = require('../middleware/orgContext');
  const urlOf = (p) => `${env.supabase.url}/storage/v1/object/public/${ds.PUBLIC_ASSETS_BUCKET}/${p}`;
  const files = new Set([`logos/${B}/logo-1700000000000.png`]);
  const tables = {
    teams: [
      { id: A, name: 'Alpha', owner_id: 'owner-a', logo_url: null },
      { id: B, name: 'Bravo', owner_id: 'owner-b', logo_url: urlOf(`logos/${B}/logo-1700000000000.png`) },
    ],
    re_org_settings: [{ organization_id: A, logo_url: null, company_name: 'Alpha' }, { organization_id: B, logo_url: null }],
    re_audit_log: [], users: [],
  };
  const realFrom = supabaseRaw.storage.from;
  supabaseRaw.storage.from = () => ({
    async upload(p, _buffer, options) {
      if (uploadError) return { data: null, error: { message: uploadError } };
      assert.strictEqual(options.upsert, false, 'an upload never overwrites');
      files.add(p);
      return { data: { path: p }, error: null };
    },
    getPublicUrl: (p) => ({ data: { publicUrl: urlOf(p) } }),
    list: async (dir) => ({ data: [...files].filter((p) => p.startsWith(`${dir}/`)).map((p) => ({ id: p, name: p.slice(dir.length + 1) })), error: null }),
    remove: async (paths) => { paths.forEach((p) => files.delete(p)); return { data: paths, error: null }; },
  });

  const app = express();
  app.use(express.json({ limit: '4mb' }));
  app.use((req, _res, next) => {
    req.orgId = A; req.userId = 'owner-a'; req.orgRole = req.headers['x-role'] || 'owner';
    req.orgBranchPermissions = null;
    req.user = { id: 'owner-a', team_id: A, email: 'a@example.test' };
    next();
  });
  app.use('/settings', require('../routes/settings'));
  app.use((err, _req, res, _next) => res.status(err.statusCode || 500).json({ error: err.publicMessage || err.message }));
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const call = async (method, path, body, role) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/settings${path}`, {
      method, headers: { 'content-type': 'application/json', ...(role ? { 'x-role': role } : {}) }, body: body ? JSON.stringify(body) : undefined,
    });
    const json = await res.json().catch(() => null);
    await new Promise((r) => setImmediate(r));
    return { status: res.status, json };
  };
  const upload = (buffer, type, extra = {}, role) => call('POST', '/logo', { content: buffer.toString('base64'), content_type: type, ...extra }, role);
  const mine = () => [...files].filter((p) => p.startsWith(`logos/${A}/`));
  const { warn, log } = console;
  console.warn = () => {};
  try {
    await withFakeStore(tables, () => fn({ call, upload, tables, files, mine, urlOf, team: () => tables.teams[0], settings: () => tables.re_org_settings[0] }));
  } finally {
    console.warn = warn; console.log = log;
    server.close();
    supabaseRaw.storage.from = realFrom;
  }
}

async function main() {
  console.log('\nWhat is accepted');

  await test('PNG, JPEG and WebP are stored under this workspace, under our own random name', () => world(async ({ upload, mine, team }) => {
    for (const [buffer, type, ext] of [[PNG, 'image/png', 'png'], [JPEG, 'image/jpeg', 'jpg'], [WEBP, 'image/webp', 'webp']]) {
      const res = await upload(buffer, type, { file_name: 'My Company (final).' + ext });
      assert.strictEqual(res.status, 200, JSON.stringify(res.json));
      assert.match(res.json.logo_url, new RegExp(`/logos/${A}/logo-\\d+-[0-9a-f]{12}\\.${ext}$`));
      assert.ok(!/Company|final/.test(res.json.logo_url));
      assert.strictEqual(team().logo_url, res.json.logo_url);
      await new Promise((r) => setTimeout(r, 3)); // the next file's time is later
    }
    assert.strictEqual(mine().length, 1, 'each replaced file was deleted');
  }));

  await test('over 2MB, a renamed text file, SVG (under any name or type) are refused and nothing is stored', () => world(async ({ upload, mine, team }) => {
    const big = Buffer.concat([PNG, Buffer.alloc(2 * 1024 * 1024)]);
    const cases = [
      [big, 'image/png', {}, /larger than 2MB/],
      [Buffer.from('just some text'), 'image/png', { file_name: 'logo.png' }, /not really a PNG/],
      [JPEG, 'image/png', { file_name: 'logo.png' }, /not really a PNG/],
      [SVG, 'image/svg+xml', { file_name: 'logo.svg' }, /SVG, are not accepted/],
      [SVG, 'image/png', { file_name: 'logo.png' }, /not really a PNG/],
      [PNG, 'image/png', { file_name: 'logo.svg' }, /SVG, are not accepted/],
    ];
    for (const [buffer, type, extra, message] of cases) {
      const res = await upload(buffer, type, extra);
      assert.strictEqual(res.status, 400, `${type} ${extra.file_name || ''}: ${res.status}`);
      assert.match(res.json.error, message);
    }
    assert.strictEqual(mine().length, 0);
    assert.strictEqual(team().logo_url, null);
  }));

  console.log('\nOne workspace never touches another');

  await test('whatever the request says, the file lands in the caller\'s folder; the other workspace\'s logo survives upload and removal', () => world(async ({ upload, call, files, tables }) => {
    const theirs = `logos/${B}/logo-1700000000000.png`;
    const res = await upload(PNG, 'image/png', { organization_id: B, team_id: B, path: theirs, file_name: `../../${B}/logo.png` });
    assert.strictEqual(res.status, 200, JSON.stringify(res.json));
    assert.ok(res.json.logo_url.includes(`/logos/${A}/`));
    assert.strictEqual((await call('DELETE', '/logo', { organization_id: B })).status, 200);
    assert.ok(files.has(theirs));
    assert.ok(tables.teams[1].logo_url.endsWith(theirs));
  }));

  console.log('\nReplacing and removing');

  await test('replacing deletes the previous file, including its copy in the settings row', () => world(async ({ upload, call, mine, team, settings }) => {
    const first = (await upload(PNG, 'image/png')).json.logo_url;
    assert.strictEqual((await call('PUT', '', { logo_url: first })).status, 200);   // the Company form's Save
    await new Promise((r) => setTimeout(r, 3));
    const second = (await upload(JPEG, 'image/jpeg')).json.logo_url;
    assert.strictEqual(mine().length, 1);
    assert.strictEqual(team().logo_url, second);
    assert.strictEqual(settings().logo_url, second);
  }));

  await test('Remove clears both places and deletes the file', () => world(async ({ upload, call, mine, team, settings }) => {
    const url = (await upload(PNG, 'image/png')).json.logo_url;
    await call('PUT', '', { logo_url: url });
    const res = await call('DELETE', '/logo');
    assert.strictEqual(res.status, 200, JSON.stringify(res.json));
    assert.strictEqual(team().logo_url, null);
    assert.strictEqual(settings().logo_url, null);
    assert.strictEqual(mine().length, 0);
  }));

  await test('clearing the address box removes the logo for good; another site\'s address is refused; saving it unchanged keeps it', () => world(async ({ upload, call, mine, team }) => {
    const url = (await upload(PNG, 'image/png')).json.logo_url;
    assert.strictEqual((await call('PUT', '', { logo_url: url, company_name: 'Alpha' })).status, 200);
    assert.strictEqual(mine().length, 1);
    assert.strictEqual((await call('PUT', '', { logo_url: 'https://elsewhere.example/logo.png' })).status, 400);
    assert.strictEqual(team().logo_url, url);
    assert.strictEqual((await call('PUT', '', { logo_url: '' })).status, 200);
    assert.strictEqual(team().logo_url, null);
    assert.strictEqual(mine().length, 0);
    assert.strictEqual((await call('GET', '')).json.logo_url, null);
  }));

  console.log('\nWho, and when it fails');

  await test('only the owner may upload or remove', () => world(async ({ upload, call, mine }) => {
    for (const role of ['sales_director', 'sales_rep', 'collections', 'documentation', 'branch_manager']) {
      assert.strictEqual((await upload(PNG, 'image/png', {}, role)).status, 403, role);
      assert.strictEqual((await call('DELETE', '/logo', undefined, role)).status, 403, role);
    }
    assert.strictEqual(mine().length, 0);
  }));

  await test('a missing bucket is answered in plain words and changes nothing', () => world(async ({ upload, team }) => {
    const res = await upload(PNG, 'image/png');
    assert.strictEqual(res.status, 503);
    assert.match(res.json.error, /bucket "public-assets" not found/);
    assert.strictEqual(team().logo_url, null);
  }, { uploadError: 'Bucket not found' }));

  await test('any other storage failure changes nothing, and the screen words it plainly', () => world(async ({ upload, team, mine }) => {
    const res = await upload(PNG, 'image/png');
    assert.strictEqual(res.status, 500);
    assert.strictEqual(team().logo_url, null);
    assert.strictEqual(mine().length, 0);
    const screens = require('fs').readFileSync(require('path').join(__dirname, '..', '..', 'frontend', 'screens.js'), 'utf8');
    assert.ok(/err\.status === 500\) throw new Error\('The logo could not be uploaded just now/.test(screens));
  }, { uploadError: 'socket hang up' }));

  console.log('\nOn documents');

  await test('the PDF renderer may load an uploaded logo, and nothing from another host', () => world(async ({ upload }) => {
    const { isRequestAllowed, requestPolicy } = require('../services/pdfAdapter');
    const url = (await upload(PNG, 'image/png')).json.logo_url;
    assert.strictEqual(isRequestAllowed(url, 'image', requestPolicy()), true);
    assert.strictEqual(isRequestAllowed('https://elsewhere.example/logo.png', 'image', requestPolicy()), false);
  }));

  console.log('\nCredential fields');

  await test('no provider credential field invites the browser to fill it with a saved login', () => {
    const screens = require('fs').readFileSync(require('path').join(__dirname, '..', '..', 'frontend', 'screens.js'), 'utf8');
    const expected = {
      's-pk-public': 'off', 's-wa-phone': 'off', 's-wa-business': 'off', 's-resend-from': 'off', 's-termii-sender': 'off',
      's-pk-secret': 'new-password', 's-wa-token': 'new-password', 's-wa-app-secret': 'new-password',
      's-resend-key': 'new-password', 's-termii-key': 'new-password',
    };
    for (const [id, value] of Object.entries(expected)) {
      const tag = screens.match(new RegExp(`<input[^>\\n]*id="${id}"[^>\\n]*`));
      assert.ok(tag, `${id} is on the screen`);
      assert.ok(tag[0].includes(`autocomplete="${value}"`), `${id} should have autocomplete="${value}"`);
    }
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main();
