// prepilotE.logic.js — fixes from the pre-pilot audit, Phase 3, Batch E (security
// and hygiene).
//
// Called from logic.test.js with that file's own test helpers, so it counts in the
// same totals. Offline: in-memory fakes stand in for Supabase and for OpenAI, and
// `fetch` is never reached. The SQL half (re_wipe_coverage, the hashed invitation
// columns and their backfill, re_transfer_workspace_owner, re_sessions.impersonated_by)
// is proven in schema.test.js ("130").
'use strict';
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { spawnSync } = require('child_process');
const { loadMutant } = require('./prepilotB.logic');
const { fakeDb, withEnv } = require('./prepilotD.logic');

const REPO = path.join(__dirname, '..', '..');
const failure = (p) => Promise.resolve(p).then(() => null, (e) => e);
const quiet = () => ({ error: () => {}, warn: () => {}, log: () => {} });

async function run(helpers) {
  await runProcessGuardTests(helpers);
  await runModelCheckTests(helpers);
  await runErrorDetailTests(helpers);
  await runPortalLimitTests(helpers);
  await runLogoHostTests(helpers);
  await runWebhookKeyTests(helpers);
  await runScheduleApplyTests(helpers);
  await runNodePinTests(helpers);
  await runInviteLinkTests(helpers);
  await runOwnerTransferTests(helpers);
  await runAccountKeyTests(helpers);
  await runImpersonationTests(helpers);
}

// ── Small HTTP helpers: a real Express app on an ephemeral local port ────────────
function listen(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve({ server, base: `http://127.0.0.1:${server.address().port}` }));
  });
}
async function call(base, method, url, { body, headers = {}, raw = null } = {}) {
  const init = { method, headers: { ...headers } };
  if (raw !== null) init.body = raw;
  else if (body !== undefined) { init.body = JSON.stringify(body); init.headers['content-type'] = 'application/json'; }
  const res = await fetch(base + url, init);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, body: json, text };
}

// ── C1-M11: an unhandled rejection is logged and reported, and the process stays up ──
async function runProcessGuardTests({ assert, test, testAsync, section }) {
  section('Pre-pilot E item 2 — unhandled rejections do not take the API down (C1-M11)');
  const guards = require('../utils/processGuards');

  await testAsync('an unhandled rejection is logged with context, reported to the admin feed, counted — and the process does NOT exit', async () => {
    const proc = new EventEmitter();
    const exits = []; const reports = []; const lines = [];
    guards.install({ proc, exit: (c) => exits.push(c), report: async (kind, s) => { reports.push([kind, s]); }, log: { error: (l) => lines.push(l) } });
    const before = guards.snapshot().unhandled_rejections;
    proc.emit('unhandledRejection', new Error('audit write failed for buyer ada@example.com 08031234567'));
    await new Promise((r) => setImmediate(r));
    assert.deepStrictEqual(exits, []);
    assert.strictEqual(guards.snapshot().unhandled_rejections, before + 1);
    assert.ok(guards.snapshot().last_unhandled_rejection_at);
    assert.strictEqual(reports.length, 1);
    assert.strictEqual(reports[0][0], 'unhandledRejection');
    // Masked: the email and the long digit run never reach the log or the feed.
    assert.ok(/audit write failed/.test(reports[0][1]) && !/ada@example\.com/.test(reports[0][1]) && !/08031234567/.test(reports[0][1]), reports[0][1]);
    assert.ok(lines.some((l) => /unhandled rejection #\d+ .*keeps running/.test(l) && !/ada@example/.test(l)), lines.join('\n'));
  });

  await testAsync('a rejected supabase-js error object is described by its message and code only — never details or hint (they can quote row values)', async () => {
    const d = guards.describe({ message: 'duplicate key value', code: '23505', details: 'Key (email)=(ada@example.com) exists', hint: 'row Ada Obi' });
    assert.ok(/23505/.test(d.summary) && /duplicate key value/.test(d.summary));
    assert.ok(!/Ada|ada@/.test(d.summary), d.summary);
    assert.strictEqual(guards.describe('some string with a name').summary, 'non-Error string');
    assert.strictEqual(guards.describe(null).summary, 'non-Error null');
  });

  await testAsync('a failing report never turns an unhandled rejection into a crash', async () => {
    const proc = new EventEmitter(); const exits = [];
    guards.install({ proc, exit: (c) => exits.push(c), report: () => { throw new Error('feed down'); }, log: quiet() });
    proc.emit('unhandledRejection', new Error('x'));
    const proc2 = new EventEmitter();
    guards.install({ proc: proc2, exit: (c) => exits.push(c), report: async () => { throw new Error('feed down'); }, log: quiet() });
    proc2.emit('unhandledRejection', new Error('y'));
    await new Promise((r) => setImmediate(r));
    assert.deepStrictEqual(exits, []);
  });

  await testAsync('an uncaught exception still exits with code 1, after reporting it', async () => {
    const proc = new EventEmitter(); const exits = []; const reports = [];
    guards.install({ proc, exit: (c) => exits.push(c), report: async (kind) => { reports.push(kind); }, log: quiet() });
    proc.emit('uncaughtException', new Error('boom'));
    await new Promise((r) => setTimeout(r, 20));
    assert.deepStrictEqual(reports, ['uncaughtException']);
    assert.deepStrictEqual(exits, [1]);
  });

  await testAsync('an uncaught exception exits even if the report never answers', async () => {
    const proc = new EventEmitter(); const exits = [];
    guards.install({ proc, exit: (c) => exits.push(c), report: () => new Promise(() => {}), log: quiet(), waitMs: 30 });
    proc.emit('uncaughtException', new Error('boom'));
    await new Promise((r) => setTimeout(r, 80));
    assert.deepStrictEqual(exits, [1]);
  });

  // The real thing, in a child process: Node's own default for an unhandled rejection is
  // to crash; with the guards installed it must keep running.
  test('in a real Node process: an unhandled rejection is survived, an uncaught exception is not', () => {
    const preamble = `require(${JSON.stringify(path.join(REPO, 'src/utils/processGuards.js'))}).install({ report: async () => {}, log: { error: () => {} } });`;
    const survived = spawnSync(process.execPath, ['-e', `${preamble} Promise.reject(new Error('nobody listening')); setTimeout(() => { console.log('still serving'); process.exit(0); }, 150);`], { encoding: 'utf8', timeout: 20000 });
    assert.strictEqual(survived.status, 0, survived.stderr);
    assert.ok(/still serving/.test(survived.stdout));
    const crashed = spawnSync(process.execPath, ['-e', `${preamble} setTimeout(() => { throw new Error('synchronous throw'); }, 10); setTimeout(() => console.log('should not print'), 3000);`], { encoding: 'utf8', timeout: 20000 });
    assert.strictEqual(crashed.status, 1);
    assert.ok(!/should not print/.test(crashed.stdout));
  });

  test('MUTATION: with the old exit on a rejection, the real-process test fails', () => {
    const mutant = path.join(require('os').tmpdir(), `processGuards-mutant-${process.pid}.js`);
    const original = require('./support/sourceText').readSourceLf(path.join(REPO, 'src/utils/processGuards.js'));
    const target = "    if (stack) log.error(redactSecrets(stack));\n    try {\n      Promise.resolve(report('unhandledRejection', summary))";
    assert.strictEqual(original.split(target).length - 1, 1, 'the mutation target must exist exactly once');
    // The mutant runs from the temp directory, so its relative requires are made absolute.
    const src = original
      .replace(target, () => `    exit(1);\n${target}`)
      .replace(/require\('\.\/linkTokens'\)/g, `require(${JSON.stringify(path.join(REPO, 'src/utils/linkTokens.js'))})`)
      .replace(/require\('\.\.\/services\/clientErrorService'\)/g, `require(${JSON.stringify(path.join(REPO, 'src/services/clientErrorService.js'))})`);
    assert.ok(/exit\(1\);\n    if \(stack\)/.test(src), 'mutation applied');
    require('fs').writeFileSync(mutant, src);
    try {
      const r = spawnSync(process.execPath, ['-e', `require(${JSON.stringify(mutant)}).install({ report: async () => {}, log: { error: () => {} } }); Promise.reject(new Error('x')); setTimeout(() => { console.log('still serving'); process.exit(0); }, 150);`], { encoding: 'utf8', timeout: 20000 });
      assert.notStrictEqual(r.status, 0);
      assert.ok(!/still serving/.test(r.stdout));
    } finally { require('fs').unlinkSync(mutant); }
  });

  test('server.js installs the guards and no longer exits on a rejection itself', () => {
    const server = require('fs').readFileSync(path.join(REPO, 'server.js'), 'utf8');
    assert.ok(/processGuards'\)\.install\(\)/.test(server));
    assert.ok(!/process\.on\('unhandledRejection'/.test(server));
  });
}

// ── C2-L11: the OpenAI model name is checked, and a failure is visible ────────────
async function runModelCheckTests({ assert, testAsync, section }) {
  section('Pre-pilot E item 9 — the OpenAI model is checked at startup and shown in Admin Health (C2-L11)');
  const env = require('../config/env');
  const check = require('../services/aiModelCheck');
  const withKey = async (key, model, fn) => {
    const saved = { ...env.openai };
    env.openai.apiKey = key; env.openai.briefModel = model;
    try { return await fn(); } finally { Object.assign(env.openai, saved); }
  };
  const respond = (status) => async (url, init) => ({ ok: status >= 200 && status < 300, status, url, init });

  await testAsync('no API key: reported as not configured, and nothing is called', async () => {
    let called = 0;
    const out = await withKey('', 'gpt-x', () => check.checkModel({ fetchImpl: async () => { called += 1; }, log: quiet() }));
    assert.strictEqual(out.status, 'not_configured');
    assert.strictEqual(called, 0);
  });

  await testAsync('a model the key can use: ok, from GET /v1/models/{model} with the key as a bearer — read-only, no prompt sent', async () => {
    const seen = [];
    const out = await withKey('sk-test-key', 'gpt-5.6-luna', () => check.checkModel({
      fetchImpl: async (url, init) => { seen.push([url, init]); return { ok: true, status: 200 }; }, log: quiet(),
    }));
    assert.strictEqual(out.status, 'ok');
    assert.strictEqual(seen[0][0], 'https://api.openai.com/v1/models/gpt-5.6-luna');
    assert.strictEqual(seen[0][1].method, 'GET');
    assert.strictEqual(seen[0][1].body, undefined);
    assert.strictEqual(seen[0][1].headers.Authorization, 'Bearer sk-test-key');
    assert.strictEqual(check.status().status, 'ok');
  });

  for (const [code, expected] of [[404, 'model_not_found'], [401, 'key_rejected'], [403, 'key_rejected'], [500, 'unreachable']]) {
    await testAsync(`OpenAI answers ${code}: status ${expected}, logged, and filed in the admin error feed — the key never appears in either`, async () => {
      const filed = []; const logged = [];
      const out = await withKey('sk-secret-value', 'gpt-nope', () => check.checkModel({
        fetchImpl: respond(code), report: async (m) => { filed.push(m); }, log: { error: (l) => logged.push(l), log: () => {} },
      }));
      assert.strictEqual(out.status, expected);
      assert.strictEqual(filed.length, 1);
      assert.ok(/gpt-nope|key/.test(filed[0]));
      assert.ok(![...filed, ...logged, JSON.stringify(out)].some((t) => /sk-secret-value/.test(t)));
    });
  }

  await testAsync('a network failure is "unreachable", and the check never throws', async () => {
    const out = await withKey('sk-k', 'gpt-x', () => check.checkModel({ fetchImpl: async () => { throw new TypeError('fetch failed'); }, report: async () => {}, log: quiet() }));
    assert.strictEqual(out.status, 'unreachable');
    const out2 = await withKey('sk-k', 'gpt-x', () => check.checkModel({ fetchImpl: respond(404), report: () => { throw new Error('feed down'); }, log: quiet() }));
    assert.strictEqual(out2.status, 'model_not_found');
  });

  await testAsync('the model name comes from OPENAI_BRIEF_MODEL and says where it came from', async () => {
    const out = await withKey('sk-k', 'gpt-from-env', () => check.checkModel({ fetchImpl: respond(200), log: quiet() }));
    assert.strictEqual(out.model, 'gpt-from-env');
    assert.ok(['OPENAI_BRIEF_MODEL', 'default'].includes(out.model_source));
  });
}

// ── C1-L11: internals go back to the caller only with RE_DEBUG_ERRORS=true ─────────
async function runErrorDetailTests({ assert, test, testAsync, section }) {
  section('Pre-pilot E item 4 — a 5xx never carries its message or stack unless RE_DEBUG_ERRORS is set (C1-L11)');
  const express = require('express');
  const env = require('../config/env');
  const { errorHandler } = require('../middleware/errorHandler');

  async function fiveHundred(flags) {
    const saved = { isDev: env.isDev, debugErrors: env.debugErrors, nodeEnv: env.nodeEnv };
    Object.assign(env, flags);
    const app = express();
    app.get('/boom', (_req, _res, next) => next(new Error('relation "re_secret_table" does not exist')));
    app.use(errorHandler);
    const { server, base } = await listen(app);
    try { return await withEnv({ db: fakeDb({}) }, () => call(base, 'GET', '/boom')); } finally { server.close(); Object.assign(env, saved); }
  }

  await testAsync('NODE_ENV unset or "development" (isDev) and no flag: the caller gets "Something went wrong." — no message, no stack', async () => {
    for (const flags of [{ isDev: true, debugErrors: false, nodeEnv: 'development' }, { isDev: true, debugErrors: false, nodeEnv: undefined }, { isDev: false, debugErrors: false, nodeEnv: 'production' }]) {
      const r = await fiveHundred(flags);
      assert.strictEqual(r.status, 500);
      assert.strictEqual(r.body.error, 'Something went wrong.', JSON.stringify(flags));
      assert.strictEqual(r.body.stack, undefined);
      assert.ok(!/re_secret_table/.test(r.text));
    }
  });

  await testAsync('RE_DEBUG_ERRORS=true: the message and the stack are returned (for local debugging only)', async () => {
    const r = await fiveHundred({ isDev: false, debugErrors: true });
    assert.ok(/re_secret_table/.test(r.body.error));
    assert.ok(typeof r.body.stack === 'string' && r.body.stack.length > 0);
  });

  test('the flag is read from RE_DEBUG_ERRORS === "true" only, and the handler no longer keys on isDev', () => {
    const envText = require('fs').readFileSync(path.join(REPO, 'src/config/env.js'), 'utf8');
    assert.ok(/debugErrors:\s*process\.env\.RE_DEBUG_ERRORS === 'true'/.test(envText));
    const handlerText = require('fs').readFileSync(path.join(REPO, 'src/middleware/errorHandler.js'), 'utf8');
    assert.ok(/statusCode >= 500 && env\.debugErrors/.test(handlerText));
    assert.ok(!/statusCode >= 500 && env\.isDev/.test(handlerText));
  });

  await testAsync('MUTATION: keyed on isDev again, the hidden-message test fails', async () => {
    const Mutant = loadMutant('../middleware/errorHandler', 'if (statusCode >= 500 && env.debugErrors) {', 'if (statusCode >= 500 && env.isDev) {');
    const saved = { isDev: env.isDev, debugErrors: env.debugErrors };
    env.isDev = true; env.debugErrors = false;
    const app = express();
    app.get('/boom', (_req, _res, next) => next(new Error('relation "re_secret_table" does not exist')));
    app.use(Mutant.errorHandler);
    const { server, base } = await listen(app);
    try {
      const r = await withEnv({ db: fakeDb({}) }, () => call(base, 'GET', '/boom'));
      assert.ok(/re_secret_table/.test(r.text), 'the mutant leaks — so the test above can tell');
    } finally { server.close(); Object.assign(env, saved); }
  });
}

// ── C1-L13: every buyer write route in the portal is rate-limited, per buyer ───────
async function runPortalLimitTests({ assert, test, testAsync, section }) {
  section('Pre-pilot E item 5 — the buyer portal\'s write routes are rate-limited per buyer (C1-L13)');
  const express = require('express');
  const portalRouter = require('../routes/portal');
  const isLimiter = (fn) => typeof fn.resetKey === 'function';
  const routes = portalRouter.stack.filter((l) => l.route).map((l) => ({
    path: l.route.path, methods: Object.keys(l.route.methods), handlers: l.route.stack.map((x) => x.handle),
  }));

  test('every POST, PUT, PATCH and DELETE route carries a rate limiter', () => {
    const writes = routes.filter((r) => r.methods.some((m) => ['post', 'put', 'patch', 'delete'].includes(m)));
    assert.ok(writes.length >= 15, `found ${writes.length} write routes`);
    const bare = writes.filter((r) => !r.handlers.some(isLimiter)).map((r) => `${r.methods.join(',')} ${r.path}`);
    assert.deepStrictEqual(bare, []);
    for (const p of ['/hardship-request/:reservationId', '/messages/:reservationId', '/financing-request/:reservationId', '/community/:projectId',
      '/community/post/:postId/reply', '/community/post/:postId', '/community/post/:postId/report', '/notifications/:reservationId/:id/read', '/survey/:reservationId']) {
      assert.ok(writes.some((r) => r.path === p), `${p} is a write route`);
    }
  });

  await testAsync('the limit counts per buyer: the 7th survey in 15 minutes is a 429 for that buyer, another buyer is untouched', async () => {
    const survey = routes.find((r) => r.path === '/survey/:reservationId' && r.methods.includes('post'));
    const limiter = survey.handlers.find(isLimiter);
    const app = express();
    app.set('trust proxy', false);
    app.post('/s', (req, _res, next) => { req.customer = { id: req.headers['x-buyer'] }; next(); }, limiter, (_req, res) => res.json({ ok: true }));
    const { server, base } = await listen(app);
    try {
      const statuses = [];
      for (let i = 0; i < 7; i += 1) statuses.push((await call(base, 'POST', '/s', { headers: { 'x-buyer': 'buyer-a' } })).status);
      assert.deepStrictEqual(statuses, [200, 200, 200, 200, 200, 200, 429]);
      const other = await call(base, 'POST', '/s', { headers: { 'x-buyer': 'buyer-b' } });
      assert.strictEqual(other.status, 200, 'another buyer on the same address is not blocked');
      const refused = await call(base, 'POST', '/s', { headers: { 'x-buyer': 'buyer-a' } });
      assert.ok(/Too many survey submissions/.test(refused.body.error));
    } finally { server.close(); }
  });
}

// ── C2-L9: a logo is a file in our own public-assets bucket, nowhere else ──────────
async function runLogoHostTests({ assert, test, testAsync, section }) {
  section('Pre-pilot E item 6 — a logo must be a file in our own public-assets bucket (C2-L9)');
  const env = require('../config/env');
  const { isOwnPublicAssetUrl } = require('../services/documentStorage');
  const { safeLogoUrl } = require('../services/brandingService');
  const ORIGIN = new URL(env.supabase.url).origin;
  const BUCKET = `${ORIGIN}/storage/v1/object/public/${env.storage.publicAssetsBucket}`;

  test('accepted: an uploaded logo or avatar address in our bucket; refused: every other host, bucket, path trick or form', () => {
    for (const ok of [`${BUCKET}/logos/team-1/logo-1.png`, `${BUCKET}/avatars/u-1/a.webp`, `${BUCKET}/x.png`]) assert.strictEqual(isOwnPublicAssetUrl(ok), true, ok);
    const host = new URL(ORIGIN).host;
    for (const bad of [
      'https://cdn.example.com/logo.png', `${ORIGIN.startsWith('https:') ? ORIGIN.replace('https:', 'http:') : ORIGIN.replace('http:', 'https:')}/storage/v1/object/public/${env.storage.publicAssetsBucket}/a.png`,
      `${ORIGIN}/storage/v1/object/public/re-documents/a.pdf`, `${ORIGIN}/storage/v1/object/sign/public-assets/a.png`,
      `${BUCKET}/`, `${BUCKET}/../re-documents/a.pdf`, `${BUCKET}/a/%2e%2e/b.png`, `${BUCKET}/a%2Fb.png`, `${BUCKET}/a\\b.png`,
      `${BUCKET}/a//b.png`, `${BUCKET}/a.png?token=x`, `${BUCKET}/a.png#x`, `https://user:pw@${host}/storage/v1/object/public/public-assets/a.png`,
      `https://${host}.evil.example/storage/v1/object/public/public-assets/a.png`, `${BUCKET}-other/a.png`,
      'javascript:alert(1)', 'data:image/png;base64,AAAA', '//cdn.example.com/a.png', '', null, undefined, 42, `${BUCKET}/${'a'.repeat(2100)}`,
    ]) assert.strictEqual(isOwnPublicAssetUrl(bad), false, String(bad).slice(0, 120));
  });

  test('brandingService.safeLogoUrl hands a page only an own-bucket logo', () => {
    assert.strictEqual(safeLogoUrl(`${BUCKET}/logos/t/l.png`), `${BUCKET}/logos/t/l.png`);
    assert.strictEqual(safeLogoUrl('https://cdn.example.com/l.png'), null);
    assert.strictEqual(safeLogoUrl(null), null);
  });

  test('every document builder reads the logo through safeLogoUrl — none trusts a stored address directly', () => {
    for (const file of ['documentService', 'financingService', 'handoverService', 'legalCaseService', 'receiptService', 'statementService']) {
      const text = require('fs').readFileSync(path.join(REPO, 'src/services', `${file}.js`), 'utf8');
      assert.ok(/safeLogoUrl\(branding\.(brand_)?logo_url\)/.test(text), `${file} uses safeLogoUrl`);
      assert.ok(!/startsWith\('https:\/\/'\)/.test(text), `${file} has no https-only check of its own left`);
    }
  });

  async function putSettings(body) {
    const express = require('express');
    const settingsRouter = require('../routes/settings');
    const db = fakeDb({ re_org_settings: [{ organization_id: 'org-1', company_name: 'Acme' }] });
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.orgId = 'org-1'; req.userId = 'u-1'; req.orgRole = 'owner'; req.user = { id: 'u-1', email: 'o@example.com', team_id: null }; next(); });
    app.use('/settings', settingsRouter);
    const { server, base } = await listen(app);
    try { return { res: await withEnv({ db }, () => call(base, 'PUT', '/settings', { body })), db }; } finally { server.close(); }
  }

  await testAsync('PUT /settings refuses a logo on another host with a 400 and writes nothing', async () => {
    const { res, db } = await putSettings({ company_name: 'Acme', logo_url: 'https://cdn.example.com/logo.png' });
    assert.strictEqual(res.status, 400);
    assert.ok(/uploaded here/.test(res.body.error));
    assert.deepStrictEqual([db.calls.inserts, db.calls.updates], [[], []]);
  });

  await testAsync('MUTATION: without the PUT check, the refusal test fails', async () => {
    const mutant = loadMutant('../routes/settings', 'if (updates.logo_url && !isOwnPublicAssetUrl(updates.logo_url)) {', 'if (false) {');
    const express = require('express');
    const db = fakeDb({ re_org_settings: [{ organization_id: 'org-1', company_name: 'Acme' }] });
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.orgId = 'org-1'; req.userId = 'u-1'; req.orgRole = 'owner'; req.user = { id: 'u-1', email: 'o@example.com', team_id: null }; next(); });
    app.use('/settings', mutant);
    const { server, base } = await listen(app);
    try {
      const res = await withEnv({ db }, () => call(base, 'PUT', '/settings', { body: { company_name: 'Acme', logo_url: 'https://cdn.example.com/logo.png' } }));
      assert.notStrictEqual(res.status, 400, 'the mutant accepts it — so the test above can tell');
    } finally { server.close(); }
  });

  test('the PDF renderer\'s request policy is our own Storage origin only', () => {
    const { requestPolicy } = require('../services/pdfAdapter');
    assert.deepStrictEqual([...requestPolicy().origins], [ORIGIN]);
  });
}

// ── C1-L6: the webhook finds the workspace first, then reads only that key ─────────
async function runWebhookKeyTests({ assert, testAsync, section }) {
  section('Pre-pilot E item 8 — a Paystack webhook reads only the named workspace\'s key (C1-L6)');
  const env = require('../config/env');
  const { encrypt } = require('../utils/credentials');
  const paystack = require('../services/paystackService');
  const SCHED_A = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
  const SCHED_B = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb';
  const KEY_A = 'sk_live_workspaceA_0123456789';
  const KEY_B = 'sk_live_workspaceB_9876543210';
  const PLATFORM = 'sk_live_platform_key_abcdef';
  const hmac = (key, raw) => crypto.createHmac('sha512', key).update(raw).digest('hex');
  const charge = (scheduleId) => Buffer.from(JSON.stringify({ event: 'charge.success', data: { reference: `REINST-${scheduleId}-1750000000000`, amount: 100000 } }));

  // Every table read is recorded with its filters, so a test can say exactly which
  // workspace's row was looked at.
  function trackedDb(extra = {}) {
    const db = fakeDb({
      re_installment_schedule: [{ id: SCHED_A, organization_id: 'org-a' }, { id: SCHED_B, organization_id: 'org-b' }],
      re_org_settings: [
        { organization_id: 'org-a', paystack_secret_key_encrypted: encrypt(KEY_A) },
        { organization_id: 'org-b', paystack_secret_key_encrypted: encrypt(KEY_B) },
      ],
    }, extra);
    const reads = [];
    const from = (table) => {
      const b = db.from(table);
      const eq = b.eq;
      const entry = { table, filters: [] };
      reads.push(entry);
      b.eq = (c, v) => { entry.filters.push(`${c}=${v}`); return eq(c, v); };
      return b;
    };
    return { ...db, from, reads };
  }
  const withPlatformKey = async (key, fn) => {
    const saved = env.paystack.secretKey;
    env.paystack.secretKey = key;
    try { return await fn(); } finally { env.paystack.secretKey = saved; }
  };

  await testAsync('the platform key matches with no database read at all', async () => {
    const db = trackedDb();
    const raw = charge(SCHED_A);
    const v = await withPlatformKey(PLATFORM, () => withEnv({ db }, () => paystack.verifyWebhookSignature(raw, hmac(PLATFORM, raw))));
    assert.deepStrictEqual(v, { verified: true, matchedOrgId: null });
    assert.deepStrictEqual(db.reads, []);
  });

  await testAsync('a workspace key: one read of the named installment, one read of THAT workspace\'s settings — no other workspace\'s key is touched', async () => {
    const db = trackedDb();
    const raw = charge(SCHED_A);
    const v = await withPlatformKey(PLATFORM, () => withEnv({ db }, () => paystack.verifyWebhookSignature(raw, hmac(KEY_A, raw))));
    assert.deepStrictEqual(v, { verified: true, matchedOrgId: 'org-a' });
    assert.deepStrictEqual(db.reads.map((r) => `${r.table}:${r.filters.join('&')}`), [
      `re_installment_schedule:id=${SCHED_A}`, 're_org_settings:organization_id=org-a',
    ]);
  });

  await testAsync('another workspace\'s key cannot sign for this installment — refused, and its key is never even read', async () => {
    const db = trackedDb();
    const raw = charge(SCHED_A);
    const v = await withPlatformKey(PLATFORM, () => withEnv({ db }, () => paystack.verifyWebhookSignature(raw, hmac(KEY_B, raw))));
    assert.deepStrictEqual(v, { verified: false, matchedOrgId: null });
    assert.ok(!db.reads.some((r) => r.filters.includes('organization_id=org-b')), 'org-b\'s settings were never read');
  });

  await testAsync('no REINST reference, an unknown installment, or no signature: not verified, and no key is read', async () => {
    const db = trackedDb();
    const foreign = Buffer.from(JSON.stringify({ event: 'charge.success', data: { reference: 'OTHERPRODUCT-123' } }));
    const unknown = charge('cccccccc-3333-4333-8333-cccccccccccc');
    await withPlatformKey(PLATFORM, () => withEnv({ db }, async () => {
      assert.strictEqual((await paystack.verifyWebhookSignature(foreign, hmac(KEY_A, foreign))).verified, false);
      assert.strictEqual((await paystack.verifyWebhookSignature(Buffer.from('not json'), 'x')).verified, false);
      assert.strictEqual((await paystack.verifyWebhookSignature(unknown, hmac(KEY_A, unknown))).verified, false);
      assert.strictEqual((await paystack.verifyWebhookSignature(charge(SCHED_A), '')).verified, false);
    }));
    assert.deepStrictEqual(db.reads.map((r) => r.table), ['re_installment_schedule'], 'only the unknown installment was looked up');
  });

  await testAsync('a refund or dispute is verified against the workspace of the transaction it names (the field its handler reads)', async () => {
    const db = trackedDb();
    const refund = Buffer.from(JSON.stringify({ event: 'refund.processed', data: { transaction_reference: `REINST-${SCHED_B}-1750000000000`, amount: 5000 } }));
    const dispute = Buffer.from(JSON.stringify({ event: 'charge.dispute.create', data: { transaction: { reference: `REINST-${SCHED_B}-1750000000001` } } }));
    await withPlatformKey('', () => withEnv({ db }, async () => {
      assert.deepStrictEqual(await paystack.verifyWebhookSignature(refund, hmac(KEY_B, refund)), { verified: true, matchedOrgId: 'org-b' });
      assert.deepStrictEqual(await paystack.verifyWebhookSignature(dispute, hmac(KEY_B, dispute)), { verified: true, matchedOrgId: 'org-b' });
    }));
    assert.strictEqual(paystack.webhookScheduleId(Buffer.from(JSON.stringify({ event: 'charge.success', data: { transaction_reference: `REINST-${SCHED_A}-1` } }))), null,
      'a charge.success is read by data.reference only, as settlePaystackCharge reads it');
  });

  await testAsync('a database error is thrown (a 503 at the route), never read as "not signed"', async () => {
    const db = trackedDb({ fail: (table) => (table === 're_installment_schedule' ? { code: '57014', message: 'canceling statement due to statement timeout' } : null) });
    const raw = charge(SCHED_A);
    const err = await withPlatformKey(PLATFORM, () => withEnv({ db }, () => failure(paystack.verifyWebhookSignature(raw, hmac(KEY_A, raw)))));
    assert.ok(err && err.code === 'WEBHOOK_LOOKUP_FAILED' && err.statusCode === 503, String(err));
    const db2 = trackedDb({ fail: (table) => (table === 're_org_settings' ? { code: '08006', message: 'connection failure' } : null) });
    const err2 = await withPlatformKey(PLATFORM, () => withEnv({ db: db2 }, () => failure(paystack.verifyWebhookSignature(raw, hmac(KEY_A, raw)))));
    assert.ok(err2 && err2.code === 'WEBHOOK_LOOKUP_FAILED', String(err2));
  });

  await testAsync('a workspace key that cannot be decrypted is thrown as PAYSTACK_KEY_UNREADABLE with its workspace — never skipped silently', async () => {
    const db = trackedDb();
    db.tables.re_org_settings[0].paystack_secret_key_encrypted = 'v1:not-a-real-ciphertext';
    const raw = charge(SCHED_A);
    const err = await withPlatformKey(PLATFORM, () => withEnv({ db }, () => failure(paystack.verifyWebhookSignature(raw, hmac(KEY_A, raw)))));
    assert.ok(err && err.code === 'PAYSTACK_KEY_UNREADABLE' && err.orgId === 'org-a', String(err));
  });

  await testAsync('the route: unsigned is a 401; a lookup failure is a 503 (Paystack delivers again), and an unreadable key is filed in the admin feed', async () => {
    const express = require('express');
    const webhooks = require('../routes/webhooks');
    const app = express();
    app.use('/w', express.raw({ type: '*/*' }), webhooks);
    const { server, base } = await listen(app);
    const raw = charge(SCHED_A);
    require('../services/clientErrorService').resetServerErrorState();
    try {
      const unsigned = await withPlatformKey(PLATFORM, () => withEnv({ db: trackedDb() }, () => call(base, 'POST', '/w/paystack', { raw, headers: { 'x-paystack-signature': 'nope', 'content-type': 'application/json' } })));
      assert.strictEqual(unsigned.status, 401);
      const failing = trackedDb({ fail: (table) => (table === 're_installment_schedule' ? { code: '57014', message: 'timeout' } : null) });
      const down = await withPlatformKey(PLATFORM, () => withEnv({ db: failing }, () => call(base, 'POST', '/w/paystack', { raw, headers: { 'x-paystack-signature': hmac(KEY_A, raw), 'content-type': 'application/json' } })));
      assert.strictEqual(down.status, 503);
      const broken = trackedDb();
      broken.tables.re_org_settings[0].paystack_secret_key_encrypted = 'v1:garbage';
      const unreadable = await withPlatformKey(PLATFORM, () => withEnv({ db: broken }, async () => {
        const r = await call(base, 'POST', '/w/paystack', { raw, headers: { 'x-paystack-signature': hmac(KEY_A, raw), 'content-type': 'application/json' } });
        await new Promise((ok) => setTimeout(ok, 30));
        return r;
      }));
      assert.strictEqual(unreadable.status, 503);
      const filed = (broken.tables.re_client_errors || []).map((r) => r.message).join(' | ');
      assert.ok(/cannot be decrypted/.test(filed), `filed: ${filed}`);
      assert.ok(!filed.includes(KEY_A));
    } finally { server.close(); }
  });

  await testAsync('MUTATION: back to "try every key", the no-other-workspace test fails', async () => {
    const mutant = loadMutant('../services/paystackService', [
      ['  const scheduleId = webhookScheduleId(rawBody);\n  if (!scheduleId) return NOT;\n  const orgId = await webhookWorkspaceOf(scheduleId);\n  if (!orgId) return NOT;\n  const key = await webhookKeyOf(orgId);\n  if (!key || !signatureMatches(key, rawBody, provided)) return NOT;\n  return { verified: true, matchedOrgId: orgId };',
        "  for (const o of ['org-a', 'org-b']) { const k = await webhookKeyOf(o); if (k && signatureMatches(k, rawBody, provided)) return { verified: true, matchedOrgId: o }; }\n  return NOT;"],
    ]);
    const db = trackedDb();
    const raw = charge(SCHED_A);
    await withPlatformKey(PLATFORM, () => withEnv({ db }, () => mutant.verifyWebhookSignature(raw, hmac(KEY_B, raw))));
    assert.ok(db.reads.some((r) => r.filters.includes('organization_id=org-b')), 'the mutant reads another workspace\'s key — so the test above can tell');
  });

  await testAsync('a payment link never falls back to the platform key because the workspace\'s settings could not be read', async () => {
    const db = fakeDb({}, { fail: (table) => (table === 're_org_settings' ? { code: '57014', message: 'timeout' } : null) });
    const err = await withPlatformKey(PLATFORM, () => withEnv({ db }, () => failure(paystack.resolvePaystackSecretKey('org-a'))));
    assert.ok(err && err.code === 'PAYSTACK_KEY_LOOKUP_FAILED' && err.statusCode === 503, String(err));
    const ok = await withPlatformKey(PLATFORM, () => withEnv({ db: fakeDb({ re_org_settings: [] }) }, () => paystack.resolvePaystackSecretKey('org-a')));
    assert.strictEqual(ok, PLATFORM, 'no row at all is still "use the platform key"');
  });

  await testAsync('MUTATION: ignoring the read error hands back the platform key — the test above can tell', async () => {
    const mutant = loadMutant('../services/paystackService', '  if (error) {\n    throw Object.assign(new Error(\'This workspace\\\'s payment settings could not be read. Try again shortly.\'), {', '  if (false) {\n    throw Object.assign(new Error(\'x\'), {');
    const db = fakeDb({}, { fail: (table) => (table === 're_org_settings' ? { code: '57014', message: 'timeout' } : null) });
    const got = await withPlatformKey(PLATFORM, () => withEnv({ db }, () => mutant.resolvePaystackSecretKey('org-a')));
    assert.strictEqual(got, PLATFORM);
  });
}

// ── C1-L6: applyPaymentsToSchedule checks its writes and sums in kobo ──────────────
async function runScheduleApplyTests({ assert, testAsync, section }) {
  section('Pre-pilot E item 8 — an installment\'s status update is checked, and totals are kobo (C1-L6)');
  const paystack = require('../services/paystackService');
  const plan = { re_reservations: { property_type: 'off_plan' } };
  const tables = (status = 'pending', payments = [0.1, 0.2]) => ({
    re_installment_schedule: [{ id: 's-1', organization_id: 'org-a', amount_due: 0.3, status, due_date: '2026-01-31', waived_before_payment: false, re_installment_plans: plan }],
    re_payments: payments.map((amount, i) => ({ id: `p-${i}`, schedule_id: 's-1', amount, paid_at: `2026-01-0${i + 1}T10:00:00.000Z`, voided_at: null })),
  });

  await testAsync('₦0.10 + ₦0.20 covers ₦0.30: paid, and the total is exactly 0.3 (no float drift)', async () => {
    const db = fakeDb(tables());
    const r = await withEnv({ db }, () => paystack.applyPaymentsToSchedule('s-1'));
    assert.strictEqual(r.fullyPaid, true);
    assert.strictEqual(r.totalPaid, 0.3);
    assert.strictEqual(db.tables.re_installment_schedule[0].status, 'paid');
  });

  await testAsync('a failed status update THROWS — it used to be ignored, leaving a paid installment "overdue"', async () => {
    for (const [status, payments] of [['overdue', [0.1, 0.2]], ['paid', [0.1]]]) {
      const db = fakeDb(tables(status, payments), { fail: (t, op) => (t === 're_installment_schedule' && op === 'update' ? { code: '40001', message: 'could not serialize access' } : null) });
      const err = await withEnv({ db }, () => failure(paystack.applyPaymentsToSchedule('s-1')));
      assert.ok(err && err.code === '40001', `${status}: ${err}`);
    }
  });

  await testAsync('a failed read is the database error, not "Installment not found"; a missing row is a 404', async () => {
    const db = fakeDb(tables(), { fail: (t, op) => (t === 're_installment_schedule' && op === 'select' ? { code: '57014', message: 'statement timeout' } : null) });
    const err = await withEnv({ db }, () => failure(paystack.applyPaymentsToSchedule('s-1')));
    assert.strictEqual(err.code, '57014');
    const gone = await withEnv({ db: fakeDb({}) }, () => failure(paystack.applyPaymentsToSchedule('s-1')));
    assert.strictEqual(gone.statusCode, 404);
  });

  await testAsync('after a committed write: retried once, then reported and flagged — never a 500 that invites a second payment', async () => {
    let updates = 0;
    const flaky = fakeDb(tables(), { fail: (t, op) => (t === 're_installment_schedule' && op === 'update' && (updates += 1) === 1 ? { code: '40001', message: 'retry me' } : null) });
    const healed = await withEnv({ db: flaky }, () => paystack.applyAfterWrite('s-1', 'A payment was recorded', { orgId: 'org-a', wait: async () => {} }));
    assert.strictEqual(healed.scheduleUpdateFailed, false);
    assert.strictEqual(flaky.tables.re_installment_schedule[0].status, 'paid');

    require('../services/clientErrorService').resetServerErrorState();
    const down = fakeDb(tables(), { fail: (t, op) => (t === 're_installment_schedule' && op === 'update' ? { code: '40001', message: 'still failing' } : null) });
    const out = await withEnv({ db: down }, async (errors) => {
      const r = await paystack.applyAfterWrite('s-1', 'A payment was recorded', { orgId: 'org-a', wait: async () => {} });
      return { r, errors };
    });
    assert.strictEqual(out.r.scheduleUpdateFailed, true);
    assert.ok(out.errors.some((l) => /installment status could not be updated/.test(l)));
    const filed = (down.tables.re_client_errors || []).map((x) => x.message).join(' | ');
    assert.ok(/could not be updated/.test(filed), `filed: ${filed}`);
  });

  await testAsync('every payment write goes through applyAfterWrite and returns schedule_update_failed', async () => {
    const text = require('fs').readFileSync(path.join(REPO, 'src/services/paystackService.js'), 'utf8');
    assert.strictEqual((text.match(/await applyAfterWrite\(/g) || []).length, 3, 'record, reallocate, void');
    assert.strictEqual((text.match(/schedule_update_failed: result\.scheduleUpdateFailed/g) || []).length, 3);
    const undo = require('fs').readFileSync(path.join(REPO, 'src/services/undoService.js'), 'utf8');
    assert.ok(/await applyAfterWrite\(scheduleId, /.test(undo));
    assert.ok(/if \(schedErr\) throw schedErr;/.test(undo), 'undoing a void checks its read');
    const screens = require('fs').readFileSync(path.join(REPO, 'frontend/screens.js'), 'utf8');
    assert.strictEqual((screens.match(/schedule_update_failed\) toast\(SCHEDULE_LAG_MESSAGE/g) || []).length, 3, 'record, void and reallocate say so');
  });

  await testAsync('MUTATION: with the update error ignored again, the throw test fails', async () => {
    const mutant = loadMutant('../services/paystackService', "      .eq('id', scheduleId);\n    if (upErr) throw upErr;\n  } else if", "      .eq('id', scheduleId);\n  } else if");
    const db = fakeDb(tables('overdue'), { fail: (t, op) => (t === 're_installment_schedule' && op === 'update' ? { code: '40001', message: 'x' } : null) });
    const err = await withEnv({ db }, () => failure(mutant.applyPaymentsToSchedule('s-1')));
    assert.strictEqual(err, null);
  });
}

// ── C2-L10: Node is pinned to the version the suite runs on ──────────────────────
async function runNodePinTests({ assert, test, section }) {
  section('Pre-pilot E item 9 — Node is pinned to one exact version, in package.json and .nvmrc (C2-L10)');
  test('engines.node, the lockfile root and .nvmrc name the same exact version — the one these tests are running on', () => {
    const fs = require('fs');
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8'));
    const lock = JSON.parse(fs.readFileSync(path.join(REPO, 'package-lock.json'), 'utf8'));
    const nvmrc = fs.readFileSync(path.join(REPO, '.nvmrc'), 'utf8').trim();
    assert.ok(/^\d+\.\d+\.\d+$/.test(pkg.engines.node), pkg.engines.node);
    assert.strictEqual(lock.packages[''].engines.node, pkg.engines.node);
    assert.strictEqual(nvmrc, pkg.engines.node);
    assert.strictEqual(process.versions.node, pkg.engines.node, `run the tests on Node ${pkg.engines.node} (this is ${process.versions.node})`);
  });
}

// ── Mounting a real router behind a stub of authenticate → orgContext ─────────────
async function mounted(router, mountAt, db, method, url, body, ctx = {}) {
  const express = require('express');
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.orgId = 'org-1'; req.userId = 'u-1'; req.orgRole = 'owner';
    req.user = { id: 'u-1', email: 'owner@example.com', team_id: 'org-1' };
    Object.assign(req, ctx);
    next();
  });
  app.use(mountAt, router);
  app.use((err, _req, res, _next) => res.status(err.statusCode || 500).json({ error: err.message }));
  const { server, base } = await listen(app);
  try { return { res: await withEnv({ db }, () => call(base, method, url, { body })), db }; } finally { server.close(); }
}
const tick = (ms = 15) => new Promise((resolve) => setTimeout(resolve, ms));

// ── C2-L8 / C2-L7 / C1-L14: invitation links ────────────────────────────────────
async function runInviteLinkTests({ assert, test, testAsync, section }) {
  section('Pre-pilot E item 6 — invitation links are stored hashed, and only the invited account can use one (C2-L8, C2-L7, C1-L14)');
  const fs = require('fs');
  const links = require('../utils/invites');
  const invites = require('../services/inviteService');
  const groups = require('../services/groupService');
  const tok = (label) => crypto.createHash('sha256').update('batchE-' + label).digest('hex');
  const FUTURE = new Date(Date.now() + 3 * 86400000).toISOString();
  const NONE = { row: null, field: null, value: null };

  // A database before migrations/130: any call that names invite_token_hash fails the way
  // PostgREST answers for a column it does not have.
  function before130(db) {
    const from = (table) => {
      const b = db.from(table);
      let touches = false;
      for (const name of ['select', 'eq', 'update', 'insert']) {
        const f = b[name];
        b[name] = (...args) => { if (JSON.stringify(args).includes('invite_token_hash')) touches = true; return f(...args); };
      }
      const { then, maybeSingle, single } = b;
      const missing = () => ({ data: null, error: { code: '42703', message: 'column ' + table + '.invite_token_hash does not exist' } });
      b.then = (ok, no) => (touches ? Promise.resolve(missing()).then(ok, no) : then(ok, no));
      b.maybeSingle = async () => (touches ? missing() : maybeSingle());
      b.single = async () => (touches ? missing() : single());
      return b;
    };
    return { ...db, from };
  }
  const waiting = (extra) => ({ id: 'm-1', team_id: 'org-a', user_id: null, role: 'sales_rep', invited_role: 'sales_rep', invited_email: 'rep@example.com', status: 'invited', invite_expires_at: FUTURE, ...extra });
  const inviteDb = (row, users) => fakeDb({
    team_members: [{ id: 'own-a', team_id: 'org-a', user_id: 'u-owner', role: 'owner', status: 'active' }, row],
    users,
  });

  await testAsync('a link is found by its hash; an older row by its plain value; the stored hash itself is not a link', async () => {
    const db = fakeDb({ team_members: [
      { id: 'm-hash', invite_token: null, invite_token_hash: links.hashInviteToken(tok('h')) },
      { id: 'm-plain', invite_token: tok('p'), invite_token_hash: null },
    ] });
    const byHash = await links.findByInviteToken(db, 'team_members', 'id', tok('h'));
    assert.deepStrictEqual([byHash.row.id, byHash.field, byHash.value], ['m-hash', 'invite_token_hash', links.hashInviteToken(tok('h'))]);
    const byPlain = await links.findByInviteToken(db, 'team_members', 'id', tok('p'));
    assert.deepStrictEqual([byPlain.row.id, byPlain.field, byPlain.value], ['m-plain', 'invite_token', tok('p')]);
    assert.deepStrictEqual(await links.findByInviteToken(db, 'team_members', 'id', links.hashInviteToken(tok('h'))), NONE,
      'a copy of the table (a backup, a leaked key) yields no usable link');
  });

  await testAsync('a malformed token is not looked up at all', async () => {
    let reads = 0;
    const client = { from: () => { reads += 1; throw new Error('must not be read'); } };
    for (const bad of [null, undefined, '', 'abc', tok('x').toUpperCase(), tok('x').slice(1), tok('x') + '0', tok('x').slice(0, 63) + 'g']) {
      assert.deepStrictEqual(await links.findByInviteToken(client, 'team_members', 'id', bad), NONE, String(bad));
    }
    assert.strictEqual(reads, 0);
  });

  await testAsync('before migrations/130 the missing hash column falls back to the plain value; any other error is thrown', async () => {
    const old = before130(fakeDb({ team_members: [{ id: 'm-plain', invite_token: tok('p') }] }));
    const found = await links.findByInviteToken(old, 'team_members', 'id', tok('p'));
    assert.deepStrictEqual([found.row.id, found.field], ['m-plain', 'invite_token']);
    const timeout = fakeDb({}, { fail: () => ({ code: '57014', message: 'canceling statement due to statement timeout' }) });
    assert.strictEqual((await failure(links.findByInviteToken(timeout, 'team_members', 'id', tok('p')))).code, '57014');
    const otherColumn = fakeDb({}, { fail: () => ({ code: '42703', message: 'column team_members.invited_email does not exist' }) });
    assert.strictEqual((await failure(links.findByInviteToken(otherColumn, 'team_members', 'id', tok('p')))).code, '42703',
      'only invite_token_hash is the transition');
  });

  await testAsync('withHashFallback retries without the hash (and with the plain token) only when that column is missing', async () => {
    const seen = [];
    const write = (answers) => async (fields) => { seen.push(fields); return answers.shift(); };
    const missing = { code: '42703', message: 'column team_members.invite_token_hash does not exist' };
    let r = await links.withHashFallback(write([{ error: missing }, { data: 'ok', error: null }]), { a: 1, invite_token_hash: 'h' }, { invite_token: 't' });
    assert.deepStrictEqual([seen, r.data], [[{ a: 1, invite_token_hash: 'h' }, { a: 1, invite_token: 't' }], 'ok']);
    seen.length = 0;
    await links.withHashFallback(write([{ error: { code: 'PGRST204', message: "Could not find the 'invite_token_hash' column of 'team_members'" } }, { error: null }]), { invite_token_hash: 'h' });
    assert.strictEqual(seen.length, 2, 'PostgREST\'s schema-cache answer too');
    seen.length = 0;
    r = await links.withHashFallback(write([{ error: { code: '42703', message: 'column team_members.role does not exist' } }]), { invite_token_hash: 'h' });
    assert.deepStrictEqual([seen.length, r.error.code], [1, '42703'], 'another missing column is a real error');
    seen.length = 0;
    await links.withHashFallback(write([{ error: null }]), { invite_token_hash: 'h' });
    assert.strictEqual(seen.length, 1);
  });

  await testAsync('accepting by hash (a new link) or by plain value (an older one): both columns cleared, and the link works once', async () => {
    for (const [label, stored] of [['hash', { invite_token: null, invite_token_hash: links.hashInviteToken(tok('a')) }], ['plain', { invite_token: tok('a'), invite_token_hash: null }]]) {
      const db = inviteDb(waiting(stored), [{ id: 'u-rep', email: 'rep@example.com' }]);
      await withEnv({ db }, async () => {
        const out = await invites.acceptInvite({ token: tok('a'), userId: 'u-rep' });
        assert.deepStrictEqual([out.joined, out.team_id, out.role], [true, 'org-a', 'sales_rep'], label);
        const again = await failure(invites.acceptInvite({ token: tok('a'), userId: 'u-rep' }));
        assert.ok(again && /not valid|already been used/.test(again.message), label);
      });
      const row = db.tables.team_members.find((m) => m.id === 'm-1');
      assert.deepStrictEqual([row.status, row.user_id, row.invite_token, row.invite_token_hash], ['active', 'u-rep', null, null], label);
    }
  });

  await testAsync('before migrations/130 an older link is still accepted (the write drops the missing column)', async () => {
    const db = before130(inviteDb(waiting({ invite_token: tok('b') }), [{ id: 'u-rep', email: 'rep@example.com' }]));
    await withEnv({ db }, async () => {
      assert.strictEqual((await invites.acceptInvite({ token: tok('b'), userId: 'u-rep' })).joined, true);
    });
    const row = db.tables.team_members.find((m) => m.id === 'm-1');
    assert.deepStrictEqual([row.status, row.invite_token, 'invite_token_hash' in row], ['active', null, false]);
  });

  await testAsync('C1-L14: only the account holding the invited address can accept; another account, or none, is refused and the link stays usable', async () => {
    const db = inviteDb(waiting({ invite_token_hash: links.hashInviteToken(tok('c')) }), [
      { id: 'u-rep', email: 'Rep@Example.com' }, { id: 'u-other', email: 'other@example.com' },
    ]);
    await withEnv({ db }, async () => {
      for (const userId of ['u-other', 'u-missing']) {
        const err = await failure(invites.acceptInvite({ token: tok('c'), userId }));
        assert.strictEqual(err && err.statusCode, 403, userId);
      }
      assert.deepStrictEqual(db.calls.updates, [], 'a refusal writes nothing');
      assert.strictEqual((await invites.acceptInvite({ token: tok('c'), userId: 'u-rep' })).joined, true, 'case does not matter');
    });
  });

  await testAsync('MUTATION: without the address check another account could use the link, so the test above can tell', async () => {
    const mutant = loadMutant('../services/inviteService', 'if (!row.invited_email || String(row.invited_email).toLowerCase() !== userEmail) {', 'if (false) {');
    const db = inviteDb(waiting({ invite_token_hash: links.hashInviteToken(tok('d')) }), [{ id: 'u-other', email: 'other@example.com' }]);
    await withEnv({ db }, async () => {
      assert.strictEqual((await mutant.acceptInvite({ token: tok('d'), userId: 'u-other' })).joined, true);
    });
  });

  const grantDb = (users) => fakeDb({
    re_branch_access_grants: [{ id: 'g-1', group_id: 'grp-a', team_id: 'br-a1', status: 'invited', invited_email: 'viewer@example.com', invite_expires_at: FUTURE, invite_token: null, invite_token_hash: links.hashInviteToken(tok('g')) }],
    teams: [{ id: 'br-a1', name: 'Branch A1', parent_organization_id: 'grp-a' }],
    // The group, and its owner owning the branch (a link is withdrawn once they no longer do —
    // audit C1-M12, Batch F).
    parent_organizations: [{ id: 'grp-a', name: 'Group A', owner_id: 'u-group-owner' }],
    team_members: [{ id: 'tm-own', team_id: 'br-a1', user_id: 'u-group-owner', role: 'owner', status: 'active' }],
    users,
  });

  await testAsync('a branch access link: the invited account only; spent once; both columns cleared', async () => {
    const db = grantDb([{ id: 'u-view', email: 'viewer@example.com' }, { id: 'u-other', email: 'other@example.com' }]);
    await withEnv({ db }, async () => {
      assert.strictEqual((await failure(groups.acceptGrant({ token: tok('g'), userId: 'u-other' }))).statusCode, 403);
      assert.strictEqual((await failure(groups.acceptGrant({ token: tok('g'), userId: 'u-missing' }))).statusCode, 403);
      const ok = await groups.acceptGrant({ token: tok('g'), userId: 'u-view' });
      assert.deepStrictEqual([ok.joined, ok.branch_id], [true, 'br-a1']);
      assert.ok(/not valid/.test((await failure(groups.acceptGrant({ token: tok('g'), userId: 'u-view' }))).message));
    });
    const [row] = db.tables.re_branch_access_grants;
    assert.deepStrictEqual([row.status, row.user_id, row.invite_token, row.invite_token_hash], ['active', 'u-view', null, null]);
  });

  await testAsync('MUTATION: without the address check on a branch link, another account gets the branch', async () => {
    const mutant = loadMutant('../services/groupService',
      "if (!account || !row.invited_email || String(row.invited_email).toLowerCase() !== String(account.email || '').toLowerCase()) {", 'if (false) {');
    const db = grantDb([{ id: 'u-other', email: 'other@example.com' }]);
    await withEnv({ db }, async () => {
      assert.strictEqual((await mutant.acceptGrant({ token: tok('g'), userId: 'u-other' })).joined, true);
    });
  });

  await testAsync('C2-L7: a waiting invitation no longer blocks registering without its link; with the link it must match the address', async () => {
    const db = inviteDb(waiting({ invite_token_hash: links.hashInviteToken(tok('r')) }), []);
    await withEnv({ db }, async () => {
      assert.strictEqual(await invites.invitationForRegistration({ email: 'rep@example.com' }), null);
      assert.strictEqual(await invites.invitationForRegistration({ email: 'rep@example.com', token: null }), null);
      assert.strictEqual((await invites.invitationForRegistration({ email: 'rep@example.com', token: tok('r') })).id, 'm-1');
      assert.strictEqual((await failure(invites.invitationForRegistration({ email: 'someone@example.com', token: tok('r') }))).statusCode, 403);
    });
  });

  await testAsync('expired plain links are removed (by date, or 7 days from creation when undated); live ones and hashes are kept', async () => {
    const NOW = Date.parse('2026-12-19T12:00:00Z');
    const iso = (days) => new Date(NOW + days * 86400000).toISOString();
    const db = fakeDb({
      team_members: [
        { id: 'expired', invite_token: tok(1), invite_expires_at: iso(-1) },
        { id: 'live', invite_token: tok(2), invite_expires_at: iso(1) },
        { id: 'undated-old', invite_token: tok(3), invite_expires_at: null, joined_at: iso(-8) },
        { id: 'undated-new', invite_token: tok(4), invite_expires_at: null, joined_at: iso(-6) },
        { id: 'hash-only', invite_token: null, invite_token_hash: 'h', invite_expires_at: iso(-1) },
      ],
      re_branch_access_grants: [
        { id: 'g-expired', invite_token: tok(5), invite_expires_at: iso(-1) },
        { id: 'g-live', invite_token: tok(6), invite_expires_at: iso(1) },
      ],
    });
    assert.strictEqual(await links.clearExpiredPlainTokens(db, { now: NOW }), 3);
    const plain = (t) => Object.fromEntries(db.tables[t].map((r) => [r.id, r.invite_token]));
    assert.deepStrictEqual(plain('team_members'), { expired: null, live: tok(2), 'undated-old': null, 'undated-new': tok(4), 'hash-only': null });
    assert.deepStrictEqual(plain('re_branch_access_grants'), { 'g-expired': null, 'g-live': tok(6) });
    assert.strictEqual(db.tables.team_members.find((r) => r.id === 'hash-only').invite_token_hash, 'h', 'a hash is never touched');
  });

  await testAsync('the clearing tolerates a database without branch links (before 121) and throws any other error', async () => {
    const noGrants = fakeDb({ team_members: [] }, { fail: (t) => (t === 're_branch_access_grants' ? { code: '42P01', message: 'relation does not exist' } : null) });
    assert.strictEqual(await links.clearExpiredPlainTokens(noGrants), 0);
    const down = fakeDb({}, { fail: () => ({ code: '57014', message: 'canceling statement due to statement timeout' }) });
    assert.strictEqual((await failure(links.clearExpiredPlainTokens(down))).code, '57014');
  });

  test('the morning job runs the clearing, and a failure there does not stop the job (source)', () => {
    const daily = fs.readFileSync(path.join(REPO, 'src/jobs/daily.js'), 'utf8');
    assert.ok(/await require\('\.\.\/utils\/invites'\)\s*\.clearExpiredPlainTokens\(supabaseAdmin\)\s*\.catch\(/.test(daily));
  });

  await testAsync('withdrawing an invitation (Cancel invite) clears its hash and any plain value', async () => {
    const db = fakeDb({ team_members: [
      { id: 'own-1', team_id: 'org-1', user_id: 'u-1', role: 'owner', status: 'active' },
      waiting({ team_id: 'org-1', invite_token: tok('w'), invite_token_hash: links.hashInviteToken(tok('w')) }),
    ] });
    const { res } = await mounted(require('../routes/settings'), '/settings', db, 'PATCH', '/settings/team/m-1', { status: 'removed' });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    assert.ok(!('invite_token' in res.body) && !('invite_token_hash' in res.body), 'the answer carries neither');
    const row = db.tables.team_members.find((m) => m.id === 'm-1');
    assert.deepStrictEqual([row.status, row.invite_token, row.invite_token_hash], ['removed', null, null]);
  });

  test('Settings → Team offers "Send again" and "Cancel invite" for a waiting invitation, and says who can use the link (source)', () => {
    const screens = fs.readFileSync(path.join(REPO, 'frontend/screens.js'), 'utf8');
    assert.ok(/data-reinvite="/.test(screens) && /data-cancel-invite="/.test(screens));
    assert.ok(/R\.onClick\(view, '\[data-reinvite\]'/.test(screens) && /R\.onClick\(view, '\[data-cancel-invite\]'/.test(screens));
    assert.ok(/Only an account signed in with ' \+ esc\(email\) \+ ' can use it\./.test(screens));
  });
}

// ── C1-L14: ownership moves in one transaction ──────────────────────────────────
async function runOwnerTransferTests({ assert, test, testAsync, section }) {
  section('Pre-pilot E item 7 — ownership moves in one transaction (C1-L14)');
  const fs = require('fs');
  const invites = require('../services/inviteService');
  const settings = require('../routes/settings');
  const team = () => ({
    teams: [{ id: 'org-1', owner_id: 'u-1' }],
    team_members: [
      { id: 'm-owner', team_id: 'org-1', user_id: 'u-1', role: 'owner', status: 'active' },
      { id: 'm-dir', team_id: 'org-1', user_id: 'u-2', role: 'sales_director', status: 'active' },
      { id: 'm-inv', team_id: 'org-1', user_id: null, role: 'sales_rep', status: 'invited' },
      { id: 'm-else', team_id: 'org-2', user_id: 'u-9', role: 'sales_rep', status: 'active' },
    ],
  });
  const move = (db, fromUserId, toMemberId) => withEnv({ db }, () => invites.transferOwnership({ teamId: 'org-1', fromUserId, toMemberId }));

  await testAsync('with migrations/130: one call to re_transfer_workspace_owner, its answer returned, nothing written from Node', async () => {
    const seen = [];
    const db = fakeDb(team(), { rpc: { re_transfer_workspace_owner: (args) => { seen.push(args); return { ok: true, to_user_id: 'u-2' }; } } });
    assert.deepStrictEqual(await move(db, 'u-1', 'm-dir'), { ok: true, to_user_id: 'u-2' });
    assert.deepStrictEqual(seen, [{ p_team: 'org-1', p_from_user: 'u-1', p_to_member: 'm-dir' }]);
    assert.deepStrictEqual(db.calls.updates, []);
  });

  await testAsync('a refusal from the function comes back as its code; any other error is thrown, with no fallback', async () => {
    let db = fakeDb(team(), { rpc: { re_transfer_workspace_owner: () => ({ ok: false, code: 'member_not_active' }) } });
    assert.deepStrictEqual(await move(db, 'u-1', 'm-inv'), { ok: false, code: 'member_not_active' });
    db = fakeDb(team(), { rpc: { re_transfer_workspace_owner: () => { throw { code: '40P01', message: 'deadlock detected' }; } } });
    assert.strictEqual((await failure(move(db, 'u-1', 'm-dir'))).code, '40P01');
    assert.deepStrictEqual(db.calls.updates, []);
  });

  await testAsync('before migrations/130: promote first, then demote, then teams.owner_id', async () => {
    const db = fakeDb(team());
    assert.strictEqual((await move(db, 'u-1', 'm-dir')).ok, true);
    const role = (id) => db.tables.team_members.find((m) => m.id === id).role;
    assert.deepStrictEqual([role('m-dir'), role('m-owner'), db.tables.teams[0].owner_id], ['owner', 'sales_director', 'u-2']);
    assert.deepStrictEqual(db.calls.updates.map(([t, p]) => t + ':' + (p.role || p.owner_id)), ['team_members:owner', 'team_members:sales_director', 'teams:u-2']);
  });

  await testAsync('before migrations/130: every refusal is decided before anything is written', async () => {
    for (const [from, to, code] of [
      ['u-1', 'm-nope', 'member_not_found'], ['u-1', 'm-else', 'member_not_found'], ['u-1', 'm-inv', 'member_not_active'],
      ['u-1', 'm-owner', 'already_owner'], ['u-2', 'm-dir', 'caller_not_owner'],
    ]) {
      const db = fakeDb(team());
      assert.deepStrictEqual(await move(db, from, to), { ok: false, code }, from + ' to ' + to);
      assert.deepStrictEqual(db.calls.updates, [], from + ' to ' + to);
    }
  });

  await testAsync('before migrations/130: a failed write is thrown, never reported as done', async () => {
    for (const failing of ['team_members', 'teams']) {
      const db = fakeDb(team(), { fail: (t, op) => (t === failing && op === 'update' ? { code: '57014', message: 'timeout' } : null) });
      assert.strictEqual((await failure(move(db, 'u-1', 'm-dir'))).code, '57014', failing);
    }
  });

  await testAsync('POST /settings/team/transfer-owner: the function decides; refusals become 404/409; the audit entry only on success', async () => {
    for (const [answer, status] of [
      [{ ok: true, to_user_id: 'u-2' }, 200], [{ ok: false, code: 'member_not_active' }, 409], [{ ok: false, code: 'already_owner' }, 409],
      [{ ok: false, code: 'caller_not_owner' }, 404], [{ ok: false, code: 'team_not_found' }, 404], [{ ok: false, code: 'something_new' }, 409],
    ]) {
      const db = fakeDb(team(), { rpc: { re_transfer_workspace_owner: () => answer } });
      const { res } = await mounted(settings, '/settings', db, 'POST', '/settings/team/transfer-owner', { member_id: 'm-dir' });
      assert.strictEqual(res.status, status, JSON.stringify(res.body));
      await tick();
      assert.strictEqual((db.tables.re_audit_log || []).filter((r) => r.action === 'team.owner_transferred').length, answer.ok ? 1 : 0, JSON.stringify(answer));
    }
    const db = fakeDb(team(), { fail: (t, op) => (t === 'team_members' && op === 'select' ? { code: '57014', message: 'timeout' } : null) });
    const { res } = await mounted(settings, '/settings', db, 'POST', '/settings/team/transfer-owner', { member_id: 'm-dir' });
    assert.strictEqual(res.status, 500, 'a failed read of the member is an error, not "not found"');
    assert.deepStrictEqual(db.calls.rpc, []);
  });

  await testAsync('an administrator\'s impersonation session cannot transfer ownership (C1-M13)', async () => {
    const db = fakeDb(team(), { rpc: { re_transfer_workspace_owner: () => ({ ok: true }) } });
    const { res } = await mounted(settings, '/settings', db, 'POST', '/settings/team/transfer-owner', { member_id: 'm-dir' }, { impersonation: { by: 'platform_admin' } });
    assert.deepStrictEqual([res.status, res.body.code], [403, 'IMPERSONATION_FORBIDDEN']);
    assert.deepStrictEqual(db.calls.rpc, []);
  });

  test('the route itself writes no role (source)', () => {
    const src = fs.readFileSync(path.join(REPO, 'src/routes/settings.js'), 'utf8');
    const start = src.indexOf("router.post('/team/transfer-owner'");
    const handler = src.slice(start, src.indexOf('\nrouter.', start + 10));
    assert.ok(start > 0 && /invites\.transferOwnership\(/.test(handler));
    assert.ok(!/\.update\(/.test(handler), 'no write outside the transaction');
  });
}

// ── The auth router, with the real authenticate ─────────────────────────────────
function authApp(extra) {
  const express = require('express');
  const app = express();
  app.use(express.json());
  if (extra) extra(app);
  app.use('/auth', require('../routes/auth'));
  app.use((err, _req, res, _next) => res.status(err.statusCode || 500).json({ error: err.message }));
  return app;
}
async function againstApp(app, db, fn) {
  const { server, base } = await listen(app);
  try {
    return await withEnv({ db }, async () => {
      const out = await fn((method, url, { token, body, headers = {} } = {}) => call(base, method, url, {
        body, headers: { ...headers, ...(token ? { authorization: 'Bearer ' + token } : {}) },
      }));
      await tick(); // fire-and-forget writes (sessions, audit) land before the fakes are taken away
      return out;
    });
  } finally { server.close(); }
}

// ── C1-L14: PATCH /auth/me is keyed on the account's id ─────────────────────────
async function runAccountKeyTests({ assert, testAsync, section }) {
  section('Pre-pilot E item 7 — PATCH /auth/me reads the account by its id and the address stored now (C1-L14)');
  const auth = require('../services/authService');
  const { authenticate } = require('../middleware/auth');
  const OWNER_PW = 'owner-password-1';
  const OTHER_PW = 'other-password-2';
  const fixture = async () => fakeDb({
    users: [
      { id: 'u-1', email: 'owner@example.com', token_version: 0, password_hash: await auth.hashPassword(OWNER_PW), email_verified_at: '2026-01-01T00:00:00Z' },
      // The address the token below was minted under, now held by another account.
      { id: 'u-2', email: 'stale@example.com', token_version: 0, password_hash: await auth.hashPassword(OTHER_PW), email_verified_at: '2026-01-01T00:00:00Z' },
    ],
    team_members: [{ id: 'm-1', team_id: 'org-1', user_id: 'u-1', role: 'owner', status: 'active', joined_at: '2026-01-01T00:00:00Z' }],
    re_sessions: [],
  });
  const staleToken = () => auth.issueToken({ id: 'u-1', email: 'stale@example.com', token_version: 0 });
  const whoApp = (mw) => authApp((app) => app.get('/who', mw, (req, res) => res.json({ email: req.user.email })));

  await testAsync('the signed-in account\'s address is the one stored now, not the token\'s email claim', async () => {
    const db = await fixture();
    const r = await againstApp(whoApp(authenticate), db, (go) => go('GET', '/who', { token: staleToken() }));
    assert.deepStrictEqual([r.status, r.body.email], [200, 'owner@example.com']);
  });

  await testAsync('MUTATION: preferring the token\'s claim would name the other account, so the test above can tell', async () => {
    const mutant = loadMutant('../middleware/auth', '    email: storedEmail || decoded.email || null,', '    email: decoded.email || storedEmail || null,');
    const db = await fixture();
    const r = await againstApp(whoApp(mutant.authenticate), db, (go) => go('GET', '/who', { token: staleToken() }));
    assert.strictEqual(r.body.email, 'stale@example.com');
  });

  await testAsync('a password change is checked against THIS account\'s password, and changes only this account', async () => {
    const db = await fixture();
    const before = db.tables.users.map((u) => u.password_hash);
    await againstApp(authApp(), db, async (go) => {
      const other = await go('PATCH', '/auth/me', { token: staleToken(), body: { password: 'brand-new-password-1', current_password: OTHER_PW } });
      assert.strictEqual(other.status, 401, 'the other account\'s password proves nothing here');
      const own = await go('PATCH', '/auth/me', { token: staleToken(), body: { password: 'brand-new-password-1', current_password: OWNER_PW } });
      assert.strictEqual(own.status, 200, JSON.stringify(own.body));
      assert.ok(own.body.token && own.body.sessions_ended);
    });
    const [u1, u2] = db.tables.users;
    assert.ok(await auth.verifyPassword('brand-new-password-1', u1.password_hash));
    assert.deepStrictEqual([u2.password_hash, u2.token_version], [before[1], 0], 'the other account is untouched');
    assert.strictEqual(u1.token_version, 1);
  });

  await testAsync('an email change is compared with, and logged from, the address stored now', async () => {
    const db = await fixture();
    await againstApp(authApp(), db, async (go) => {
      const same = await go('PATCH', '/auth/me', { token: staleToken(), body: { email: 'owner@example.com', current_password: OWNER_PW } });
      assert.strictEqual(same.status, 400, 'the address it already has is no change');
      const moved = await go('PATCH', '/auth/me', { token: staleToken(), body: { email: 'new@example.com', current_password: OWNER_PW } });
      assert.strictEqual(moved.status, 200, JSON.stringify(moved.body));
    });
    assert.strictEqual(db.tables.users[0].email, 'new@example.com');
    const logged = (db.tables.re_audit_log || []).find((r) => r.action === 'user.email_changed');
    assert.deepStrictEqual(logged && [logged.metadata.previous_email, logged.metadata.new_email], ['owner@example.com', 'new@example.com']);
  });

  await testAsync('an account that no longer exists cannot change anything', async () => {
    const db = await fixture();
    const token = auth.issueToken({ id: 'u-gone', email: 'gone@example.com', token_version: 0 });
    const r = await againstApp(authApp(), db, (go) => go('PATCH', '/auth/me', { token, body: { password: 'brand-new-password-1' } }));
    assert.strictEqual(r.status, 401);
  });
}

// ── C1-M13: an administrator's impersonation session ────────────────────────────
async function runImpersonationTests({ assert, test, testAsync, section }) {
  section('Pre-pilot E item 1 — an administrator\'s impersonation session is marked, short, attributed and limited (C1-M13)');
  const fs = require('fs');
  const jwt = require('jsonwebtoken');
  const env = require('../config/env');
  const auth = require('../services/authService');
  const requestContext = require('../utils/requestContext');
  const { audit, auditSystem } = require('../services/auditService');
  const { authenticate, IMPERSONATED_DEVICE } = require('../middleware/auth');
  const OWNER_PW = 'owner-password-1';
  const people = async () => fakeDb({
    users: [{ id: 'u-1', email: 'owner@example.com', token_version: 0, password_hash: await auth.hashPassword(OWNER_PW), email_verified_at: '2026-01-01T00:00:00Z', totp_enabled: false }],
    team_members: [{ id: 'm-1', team_id: 'org-1', user_id: 'u-1', role: 'owner', status: 'active', joined_at: '2026-01-01T00:00:00Z' }],
    re_sessions: [{ id: 'sess-other', user_id: 'u-1', token_hash: 'someone-elses-device', revoked_at: null }],
  });
  const impToken = () => auth.issueToken({ id: 'u-1', email: 'owner@example.com', token_version: 0 }, { impersonation: true });
  const ownToken = () => auth.issueToken({ id: 'u-1', email: 'owner@example.com', token_version: 0 });
  const forge = (claims, options) => jwt.sign({ id: 'u-1', sub: 'u-1', email: 'owner@example.com', tv: 0, ...claims }, env.jwt.secret, { algorithm: 'HS256', ...options });
  const whoApp = (mw = authenticate) => authApp((app) => app.get('/who', mw, async (req, res) => {
    await tick(2); // the context survives an await
    res.json({ email: req.user.email, impersonation: req.impersonation, context: requestContext.impersonation() });
  }));

  test('the token is marked and lives 30 minutes, whatever lifetime is asked for; an ordinary token is not marked', () => {
    const imp = jwt.decode(auth.issueToken({ id: 'u-1', email: 'o@example.com' }, { impersonation: true, expiresIn: '30d' }));
    assert.deepStrictEqual([imp.imp, imp.exp - imp.iat], ['platform_admin', 1800]);
    const own = jwt.decode(ownToken());
    assert.ok(own.imp === undefined && own.exp - own.iat > 1800);
  });

  await testAsync('the middleware marks the request and its context, and the session row is the administrator\'s', async () => {
    const db = await people();
    const r = await againstApp(whoApp(), db, (go) => go('GET', '/who', { token: impToken() }));
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    const imp = r.body.impersonation;
    assert.deepStrictEqual([imp.by, imp.owner_user_id, imp.owner_email], ['platform_admin', 'u-1', 'owner@example.com']);
    const left = Date.parse(imp.expires_at) - Date.now();
    assert.ok(left > 25 * 60000 && left <= 30 * 60000, 'ends within 30 minutes');
    assert.deepStrictEqual(r.body.context, imp, 'the same, read from the request context after an await');
    const session = db.tables.re_sessions.find((s) => s.id !== 'sess-other');
    assert.deepStrictEqual([session.device_info, session.impersonated_by], [IMPERSONATED_DEVICE, 'platform_admin']);
  });

  await testAsync('the owner\'s own token: no mark, no context, an ordinary session row', async () => {
    const db = await people();
    const r = await againstApp(whoApp(), db, (go) => go('GET', '/who', { token: ownToken(), headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0) Chrome/120.0' } }));
    assert.deepStrictEqual([r.status, r.body.impersonation, r.body.context], [200, null, null]);
    const session = db.tables.re_sessions.find((s) => s.id !== 'sess-other');
    assert.deepStrictEqual([session.device_info, 'impersonated_by' in session], ['Chrome on Windows', false]);
  });

  await testAsync('a marked token that lives longer than 30 minutes, has no expiry or carries another mark is refused', async () => {
    const db = await people();
    await againstApp(whoApp(), db, async (go) => {
      for (const [label, token] of [
        ['an hour', forge({ imp: 'platform_admin' }, { expiresIn: 3600 })],
        ['no expiry', forge({ imp: 'platform_admin' })],
        ['another mark', forge({ imp: 'owner' }, { expiresIn: 1800 })],
        ['true', forge({ imp: true }, { expiresIn: 1800 })],
      ]) {
        const r = await go('GET', '/who', { token });
        assert.deepStrictEqual([r.status, r.body.error], [401, 'This administrator session is not valid.'], label);
      }
      assert.strictEqual((await go('GET', '/who', { token: forge({ imp: 'platform_admin' }, { expiresIn: 1830 }) })).status, 200, 'a minute of skew is allowed');
    });
  });

  await testAsync('MUTATION: without the lifetime check an hour-long marked token works, so the test above can tell', async () => {
    const mutant = loadMutant('../middleware/auth', '|| lifetime > IMPERSONATION_TTL_SECONDS + IMPERSONATION_SKEW_SECONDS) {', ') {');
    const db = await people();
    const r = await againstApp(whoApp(mutant.authenticate), db, (go) => go('GET', '/who', { token: forge({ imp: 'platform_admin' }, { expiresIn: 3600 }) }));
    assert.strictEqual(r.status, 200);
  });

  await testAsync('before migrations/130 the session row is written without the marked column', async () => {
    const base = await people();
    const from = (t) => {
      const b = base.from(t);
      if (t !== 're_sessions') return b;
      const upsert = b.upsert;
      b.upsert = (row, o) => (row.impersonated_by
        ? { then: (ok, no) => Promise.resolve({ data: null, error: { code: '42703', message: 'column re_sessions.impersonated_by does not exist' } }).then(ok, no) }
        : upsert(row, o));
      return b;
    };
    const db = { ...base, from };
    const r = await againstApp(whoApp(), db, (go) => go('GET', '/who', { token: impToken() }));
    assert.strictEqual(r.status, 200);
    const session = base.tables.re_sessions.find((s) => s.id !== 'sess-other');
    assert.deepStrictEqual([session && session.device_info, session && 'impersonated_by' in session], [IMPERSONATED_DEVICE, false]);
  });

  await testAsync('inside an impersonated request every entry that would name the owner names the administrator; system entries are untouched', async () => {
    const db = fakeDb({ re_audit_log: [] });
    const imp = { by: 'platform_admin', owner_user_id: 'u-1', owner_email: 'owner@example.com', expires_at: 'x' };
    const req = { orgId: 'org-1', userId: 'u-1', user: { email: 'owner@example.com' }, ip: '10.0.0.1' };
    await withEnv({ db }, () => requestContext.run({ impersonation: imp }, async () => {
      await audit(req, { action: 'payment.record', entityType: 're_payments', summary: 's', metadata: { amount: 5 } });
      await auditSystem({ orgId: 'org-1', actorKind: 'user', actorEmail: 'owner@example.com', action: 'user.password_changed', entityType: 'users' });
      await auditSystem({ orgId: 'org-1', action: 'job.ran', entityType: 'x' });
      await auditSystem({ orgId: 'org-1', actorKind: 'ai', action: 'ai.did', entityType: 'x' });
    }));
    const rows = db.tables.re_audit_log;
    assert.deepStrictEqual(rows.map((r) => [r.action, r.actor_kind, r.actor_id, r.actor_email]), [
      ['payment.record', 'admin', null, 'admin impersonating owner@example.com'],
      ['user.password_changed', 'admin', null, 'admin impersonating owner@example.com'],
      ['job.ran', 'system', null, null],
      ['ai.did', 'ai', null, null],
    ]);
    assert.deepStrictEqual(rows[0].metadata, { amount: 5, impersonation: { by: 'platform_admin', owner_user_id: 'u-1', owner_email: 'owner@example.com' } });
  });

  await testAsync('a request running alongside an impersonated one is not attributed to the administrator', async () => {
    const db = fakeDb({ re_audit_log: [] });
    const imp = { by: 'platform_admin', owner_user_id: 'u-1', owner_email: 'owner@example.com' };
    const req = (id) => ({ orgId: 'org-1', userId: id, user: { email: id + '@example.com' } });
    await withEnv({ db }, () => Promise.all([
      requestContext.run({ impersonation: imp }, async () => { await tick(5); await audit(req('u-1'), { action: 'a.imp', entityType: 'x' }); }),
      (async () => { await tick(1); await audit(req('u-2'), { action: 'a.own', entityType: 'x' }); await tick(10); await audit(req('u-2'), { action: 'a.own2', entityType: 'x' }); })(),
    ]));
    const by = Object.fromEntries(db.tables.re_audit_log.map((r) => [r.action, [r.actor_kind, r.actor_id]]));
    assert.deepStrictEqual(by, { 'a.imp': ['admin', null], 'a.own': ['user', 'u-2'], 'a.own2': ['user', 'u-2'] });
  });

  await testAsync('MUTATION: without the attribution the owner would be named, so the test above can tell', async () => {
    const mutant = loadMutant('../services/auditService', 'const entry = attributeImpersonation(rawEntry);', 'const entry = rawEntry;');
    const db = fakeDb({ re_audit_log: [] });
    await withEnv({ db }, () => requestContext.run({ impersonation: { by: 'platform_admin', owner_email: 'owner@example.com' } },
      () => mutant.audit({ orgId: 'org-1', userId: 'u-1', user: { email: 'owner@example.com' } }, { action: 'a', entityType: 'x' })));
    assert.strictEqual(db.tables.re_audit_log[0].actor_kind, 'user');
  });

  await testAsync('an administrator at work on a buyer pauses the agents for that buyer, as the owner would; system and AI entries do not', async () => {
    const dealManager = require('../services/dealManager');
    const BUYER = 'aaaaaaaa-0000-4000-8000-000000000001';
    const RES = 'aaaaaaaa-0000-4000-8000-000000000009';
    const now = new Date().toISOString();
    const entry = (actorKind, entityType, entityId) => ({ organization_id: 'org-1', actor_kind: actorKind, action: 'x.updated', entity_type: entityType, entity_id: entityId, created_at: now });
    for (const [label, rows, handling] of [
      ['administrator on the buyer', [entry('admin', 're_customers', BUYER)], true],
      ['administrator on a reservation', [entry('admin', 're_reservations', RES)], true],
      ['staff member', [entry('user', 're_customers', BUYER)], true],
      ['system and AI only', [entry('system', 're_customers', BUYER), entry('ai', 're_reservations', RES)], false],
    ]) {
      const db = fakeDb({ re_audit_log: rows });
      assert.strictEqual(await withEnv({ db }, () => dealManager.isHumanHandling('org-1', BUYER, [RES])), handling, label);
    }
    // End to end: the entry written inside an impersonated request is the one that counts.
    const db = fakeDb({ re_audit_log: [] });
    await withEnv({ db }, async () => {
      await requestContext.run({ impersonation: { by: 'platform_admin', owner_user_id: 'u-1', owner_email: 'owner@example.com' } },
        () => audit({ orgId: 'org-1', userId: 'u-1', user: { email: 'owner@example.com' } }, { action: 'customer.updated', entityType: 're_customers', entityId: BUYER }));
      db.tables.re_audit_log.forEach((r) => { r.created_at = now; });
      assert.strictEqual(db.tables.re_audit_log[0].actor_kind, 'admin');
      assert.strictEqual(await dealManager.isHumanHandling('org-1', BUYER), true);
    });
  });

  await testAsync('MUTATION: counting only staff entries again lets the agents talk over an administrator, so the test above can tell', async () => {
    const mutant = loadMutant('../services/dealManager', [
      [".eq('organization_id', orgId).in('actor_kind', HUMAN_ACTOR_KINDS)\n      .eq('entity_type', 're_customers')", ".eq('organization_id', orgId).eq('actor_kind', 'user')\n      .eq('entity_type', 're_customers')"],
    ]);
    const db = fakeDb({ re_audit_log: [{ organization_id: 'org-1', actor_kind: 'admin', action: 'x', entity_type: 're_customers', entity_id: 'b-1', created_at: new Date().toISOString() }] });
    assert.strictEqual(await withEnv({ db }, () => mutant.isHumanHandling('org-1', 'b-1')), false);
  });

  await testAsync('end to end: a route behind authenticate that audits after an await names the administrator', async () => {
    const db = await people();
    const app = authApp((a) => a.post('/act', authenticate, async (req, res) => {
      req.orgId = req.user.team_id; req.userId = req.user.id;
      await tick(3);
      await audit(req, { action: 'unit.update', entityType: 're_units' });
      res.json({ ok: true });
    }));
    await againstApp(app, db, async (go) => {
      assert.strictEqual((await go('POST', '/act', { token: impToken() })).status, 200);
      assert.strictEqual((await go('POST', '/act', { token: ownToken() })).status, 200);
    });
    assert.deepStrictEqual(db.tables.re_audit_log.map((r) => [r.actor_kind, r.actor_email]),
      [['admin', 'admin impersonating owner@example.com'], ['user', 'owner@example.com']]);
  });

  await testAsync('refused while impersonating: password, email, two-factor, Google, sign-out, other sessions and invitations; nothing changes', async () => {
    const db = await people();
    const before = JSON.stringify(db.tables.users);
    const token = impToken();
    await againstApp(authApp(), db, async (go) => {
      for (const [method, url, body] of [
        ['PATCH', '/auth/me', { password: 'brand-new-password-1', current_password: OWNER_PW }],
        ['PATCH', '/auth/me', { email: 'mine@example.com', current_password: OWNER_PW }],
        ['POST', '/auth/2fa/setup', {}],
        ['POST', '/auth/2fa/verify', { code: '123456' }],
        ['POST', '/auth/2fa/disable', { code: '123456' }],
        ['POST', '/auth/me/google', { credential: 'x' }],
        ['DELETE', '/auth/me/google', undefined],
        ['POST', '/auth/invite/accept', { token: 'a'.repeat(64) }],
        ['POST', '/auth/logout', {}],
        ['DELETE', '/auth/sessions', undefined],
        ['DELETE', '/auth/sessions/sess-other', undefined],
      ]) {
        const r = await go(method, url, { token, body });
        assert.deepStrictEqual([r.status, r.body && r.body.code], [403, 'IMPERSONATION_FORBIDDEN'], method + ' ' + url + ' ' + JSON.stringify(r.body));
      }
      // A name may still be corrected, and the administrator may end their own session.
      assert.strictEqual((await go('PATCH', '/auth/me', { token, body: { full_name: 'Corrected Name' } })).status, 200);
      await tick();
      const mine = db.tables.re_sessions.find((s) => s.impersonated_by === 'platform_admin');
      assert.ok(mine, 'the session row exists');
      assert.strictEqual((await go('DELETE', '/auth/sessions/' + mine.id, { token })).status, 204, 'signing out of the administrator session');
      assert.strictEqual((await go('GET', '/auth/sessions', { token })).status, 401, 'and that session is over');
    });
    const after = db.tables.users;
    const was = JSON.parse(before);
    assert.deepStrictEqual([after[0].email, after[0].password_hash, after[0].token_version], [was[0].email, was[0].password_hash, was[0].token_version]);
    assert.strictEqual(db.tables.re_sessions.find((s) => s.id === 'sess-other').revoked_at, null, 'the owner\'s other device is still signed in');
  });

  await testAsync('the owner, signed in as themselves, is not refused', async () => {
    const db = await people();
    await againstApp(authApp(), db, async (go) => {
      assert.strictEqual((await go('DELETE', '/auth/sessions/sess-other', { token: ownToken() })).status, 204);
      assert.strictEqual((await go('POST', '/auth/logout', { token: ownToken() })).status, 200);
    });
    assert.strictEqual(db.tables.users[0].token_version, 1);
  });

  test('every route that changes how the owner signs in asks refuseWhileImpersonating (source)', () => {
    const src = fs.readFileSync(path.join(REPO, 'src/routes/auth.js'), 'utf8');
    const handler = (method, route) => {
      const start = src.indexOf('router.' + method + "('" + route + "'");
      assert.ok(start >= 0, method + ' ' + route);
      return src.slice(start, src.indexOf('\nrouter.', start + 10));
    };
    for (const [method, route] of [['post', '/2fa/setup'], ['post', '/2fa/verify'], ['post', '/2fa/disable'], ['post', '/me/google'], ['delete', '/me/google'],
      ['post', '/invite/accept'], ['patch', '/me'], ['post', '/logout'], ['delete', '/sessions/:id'], ['delete', '/sessions']]) {
      assert.ok(/refuseWhileImpersonating\(req, res, /.test(handler(method, route)), method + ' ' + route);
    }
  });

  await testAsync('GET /auth/me says when the session is an administrator\'s (it drives the banner), and not otherwise', async () => {
    const db = await people();
    await againstApp(authApp(), db, async (go) => {
      const imp = await go('GET', '/auth/me', { token: impToken() });
      assert.strictEqual(imp.status, 200, JSON.stringify(imp.body));
      assert.deepStrictEqual([imp.body.impersonation.active, imp.body.impersonation.owner_email], [true, 'owner@example.com']);
      assert.ok(Date.parse(imp.body.impersonation.expires_at) - Date.now() <= 30 * 60000);
      const own = await go('GET', '/auth/me', { token: ownToken() });
      assert.deepStrictEqual(own.body.impersonation, { active: false });
    });
  });

  test('the app shows a banner for an administrator session, and hides it otherwise (source)', () => {
    const read = (f) => fs.readFileSync(path.join(REPO, f), 'utf8');
    assert.ok(read('frontend/index.html').includes('<div class="impersonation-banner" id="impersonation-banner" role="status" hidden></div>'));
    const js = read('frontend/realestate.js');
    assert.ok(/renderImpersonationBanner\(me\.impersonation\);/.test(js));
    assert.ok(/if \(!imp \|\| !imp\.active\) \{ box\.hidden = true;/.test(js));
    assert.ok(/esc\(imp\.owner_email \|\| 'the workspace owner'\)/.test(js), 'the owner\'s address is escaped');
    assert.ok(/\.impersonation-banner\s*\{/.test(read('frontend/realestate.css')));
  });

  // adminService.impersonateWorkspace, with the email and the in-app notice stubbed.
  const admin = require('../services/adminService');
  const notify = require('../services/notificationService');
  const push = require('../services/pushService');
  async function impersonate({ email, pushed, teams = [{ id: 'org-1', owner_id: 'u-1' }], fail }) {
    const db = fakeDb({ teams, users: [{ id: 'u-1', email: 'owner@example.com', token_version: 3 }], re_audit_log: [] }, { fail });
    const saved = { sendEmail: notify.sendEmail, notify: push.notify };
    const pushes = [];
    notify.sendEmail = async () => email;
    push.notify = async (orgId, ids, payload) => { pushes.push({ orgId, ids, payload }); if (pushed instanceof Error) throw pushed; return pushed; };
    try {
      const result = await withEnv({ db }, () => admin.impersonateWorkspace('org-1'));
      return { result, pushes, db };
    } finally { notify.sendEmail = saved.sendEmail; push.notify = saved.notify; }
  }

  await testAsync('the administrator\'s token is marked and 30 minutes long; the entry says so; an emailed owner gets no second notice', async () => {
    const { result, pushes, db } = await impersonate({ email: { status: 'sent' } });
    const claims = jwt.decode(result.token);
    assert.deepStrictEqual([claims.imp, claims.exp - claims.iat, claims.tv, result.expires_in_seconds, result.owner_notified_by], ['platform_admin', 1800, 3, 1800, 'email']);
    assert.deepStrictEqual(pushes, []);
    const entries = db.tables.re_audit_log.filter((r) => r.action === 'admin.workspace_impersonated');
    assert.ok(entries.length >= 1 && entries.every((r) => r.actor_kind === 'admin' && /up to 30 minutes/.test(r.summary)));
  });

  await testAsync('an owner who cannot be emailed gets an in-app notice; if that fails too the result says so', async () => {
    let out = await impersonate({ email: { status: 'skipped' }, pushed: { logged: 1, pushed: 0 } });
    assert.strictEqual(out.result.owner_notified_by, 'in_app');
    assert.deepStrictEqual([out.pushes[0].orgId, out.pushes[0].ids, out.pushes[0].payload.url], ['org-1', ['u-1'], '#/logs']);
    out = await impersonate({ email: { status: 'failed' }, pushed: { logged: 0, pushed: 0 } });
    assert.strictEqual(out.result.owner_notified_by, 'none');
    out = await impersonate({ email: { status: 'failed' }, pushed: new Error('push table missing') });
    assert.strictEqual(out.result.owner_notified_by, 'none', 'a failed notice never fails the impersonation');
  });

  await testAsync('a failed read of the workspace is an error, never "a solo workspace"', async () => {
    const db = fakeDb({ teams: [], users: [{ id: 'org-1', email: 'x@example.com' }] }, { fail: (t) => (t === 'teams' ? { code: '57014', message: 'timeout' } : null) });
    const err = await withEnv({ db }, () => failure(admin.impersonateWorkspace('org-1')));
    assert.strictEqual(err && err.code, '57014');
    assert.deepStrictEqual(db.calls.inserts, [], 'no token, no entry');
  });

  test('the operator\'s dashboard states the 30 minutes and how the owner was told (source)', () => {
    const adminJs = fs.readFileSync(path.join(REPO, 'frontend/admin.js'), 'utf8');
    assert.ok(/-minute token for/.test(adminJs) && /owner_notified_by === 'in_app'/.test(adminJs));
  });
}

module.exports = { run };
