// tokenLeak.logic.js — no signing, portal, invite, reset or survey token in any log or stored row.
// Called from logic.test.js. Offline: the real server.js (against no database), the real error
// handler and error feed over the in-memory database. It fails on any token-shaped value.
'use strict';
const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const { fakeDb, withEnv } = require('./prepilotD.logic');

const ROOT = path.join(__dirname, '..', '..');
const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJhdWQiOiJyZS1wb3J0YWwifQ.Qm9ndXNTaWduYXR1cmUxMjM0NTY3ODk';
const HEX = '9f2c4b1a7e8d3c6b5a40192837465fedcba98765432100112233445566778899';
const B64 = 'Zk9xT2mLpQ7rVbN4sWc8yHd3JfGa6eUi1oKtRnEw5Xy';
const SHORT = 'Abc123Secret';          // caught by where it sits, not by its shape
const SECRETS = [JWT, JWT.slice(0, 20), HEX, B64, SHORT];

const URLS = [
  `/api/sign/${JWT}`, `/api/sign/${SHORT}`, `/api/sign/${HEX}/extra/${SHORT}`, `/API/Sign/${B64}`,
  `/api/auth/invite/${HEX}`, `/api/auth/invite/${SHORT}`,
  `/api/portal/me?token=${JWT}`, `/api/portal/nothing/${JWT}`, `/api/portal/survey?token=${SHORT}&survey=r1`,
  `/reset/${SHORT}`, `/index.html?x=1#/reset?token=${HEX}`, `/anything?invite=${SHORT}`,
  `/api/webhooks/whatsapp?hub.verify_token=${SHORT}`, `/nowhere/${JWT}`, `/api/sign/token%3D${SHORT}`,
];
const TEXTS = [
  `Failed to load https://app.example.test/portal.html#token=${JWT}&survey=r1`,
  `GET https://api.example.test/api/sign/${SHORT} answered 500`,
  `link https://app.example.test/index.html#/accept-invite?token=${HEX}`,
  `#/reset?token=${SHORT}`, `bad value ${JWT}`, `bad value ${HEX}`, `bad value ${B64}`,
  `at x (https://app.example.test/sign.html%23token%3D${SHORT}:1:2)`,
];

async function run({ assert, test, testAsync, section }) {
  section('Token leaks — nothing token-shaped is logged or stored for signing, portal, invite, reset or survey links');
  const { redactSecrets, safePath } = require('../utils/linkTokens');
  const errors = require('../services/clientErrorService');
  const { errorHandler, notFound } = require('../middleware/errorHandler');
  const clean = (text, what) => {
    for (const s of SECRETS) assert.ok(!String(text).includes(s), `${what} holds a token (${s.slice(0, 12)}…):\n${String(text).slice(0, 600)}`);
  };

  test('safePath and redactSecrets remove every token; ids, references and route words stay', () => {
    for (const u of URLS) clean(safePath(u), `safePath(${u.slice(0, 30)})`);
    for (const t of TEXTS) clean(redactSecrets(t), 'redactSecrets');
    assert.strictEqual(safePath(`/api/sign/${SHORT}?a=1`), '/api/sign/:token');
    const id = '0b8f6a2e-1c3d-4e5f-8a9b-0c1d2e3f4a5b';
    for (const same of [`/api/re/payments/${id}/void`, '/api/auth/invite/accept', `/api/re/documents/${id}/sign`, '/sign.html']) assert.strictEqual(safePath(same), same);
    for (const same of [`REINST-${id}-1712345678901`, `${id}/${id}/Receipt-1.pdf`, 'at frontend/sign.js:17:3', '/api/sign/:token']) assert.strictEqual(redactSecrets(same), same);
  });

  await testAsync('the error handler, the 404 handler and the error feed: every status, every link shape', async () => {
    const express = require('express');
    const t = { re_client_errors: [] };
    const app = express();
    const boom = (status) => (req, _res, next) => {
      const err = new Error(`failed for ${req.originalUrl}`);
      if (status === 'net') { err.message = 'fetch failed'; err.cause = { code: 'ECONNRESET' }; }
      else if (status === 'big') { err.type = 'entity.too.large'; err.limit = 1; }
      else err.statusCode = status;
      next(err);
    };
    const router = express.Router();
    router.get('/:token', (req, res, next) => boom(Number(req.query.s) || 500)(req, res, next));
    app.use('/api/sign', router);
    app.use('/early500', boom(500));
    app.use('/early503', boom('net'));
    app.use('/early413', boom('big'));
    app.use(notFound);
    app.use(errorHandler);
    const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    const get = (url) => new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port: server.address().port, path: url, agent: false }, (res) => { res.resume(); res.on('end', resolve); }).on('error', reject);
    });
    const logged = [];
    const saved = { log: console.log, warn: console.warn, error: console.error };
    errors.resetServerErrorState();
    try {
      await withEnv({ db: fakeDb(t) }, async () => {
        console.log = console.warn = console.error = (...a) => logged.push(a.map(String).join(' '));
        for (const u of URLS) await get(u.split('#')[0]);
        for (const u of [`/api/sign/${JWT}?s=400`, `/early500/sign/${SHORT}`, `/early503/invite/${SHORT}`, `/early413?token=${SHORT}`]) await get(u);
        await new Promise((r) => setTimeout(r, 150));
        for (const x of TEXTS) {
          await errors.report({ app: 'portal', message: x, stack: x, screen: x, url: x, userAgent: x });
          await errors.reportServerError({ req: { method: 'GET', path: `/api/sign/${SHORT}` }, err: new Error(x), statusCode: 500 });
          await errors.reportJobWarning(x.slice(0, 20), x);
          await errors.reportProcessEvent('unhandledRejection', x);
        }
        const guards = require('../utils/processGuards');
        const proc = new (require('events').EventEmitter)();
        const { onUnhandledRejection } = guards.install({ proc, report: async () => {}, log: { error: (m) => logged.push(String(m)) } });
        onUnhandledRejection(new Error(TEXTS[0]));
        console.log = saved.log; console.warn = saved.warn; console.error = saved.error;
      });
    } finally {
      Object.assign(console, saved);
      errors.resetServerErrorState();
      await new Promise((r) => server.close(r));
    }
    assert.ok(t.re_client_errors.length > TEXTS.length && logged.length > URLS.length, 'the test did log and store');
    clean(logged.join('\n'), 'the log');
    clean(JSON.stringify(t), 'the error feed');
  });

  await testAsync('the real server.js logs no token for any of these requests', async () => {
    const port = 20000 + Math.floor(Math.random() * 20000);
    const child = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
      env: {
        PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, NODE_ENV: 'development', PORT: String(port), RE_DISABLE_CRON: 'true',
        SUPABASE_URL: 'http://127.0.0.1:9', SUPABASE_SERVICE_ROLE_KEY: 'x'.repeat(40), JWT_SECRET: 'test-secret-at-least-thirty-two-characters-long',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let log = '';
    child.stdout.on('data', (d) => { log += d; });
    child.stderr.on('data', (d) => { log += d; });
    const wait = async (fn) => { for (let i = 0; i < 400 && !fn(); i += 1) await new Promise((r) => setTimeout(r, 50)); };
    const send = (url, method = 'GET', headers = {}, body) => new Promise((resolve) => {
      const req = http.request({ host: '127.0.0.1', port, path: url, method, headers, agent: false }, (res) => { res.resume(); res.on('end', resolve); });
      req.on('error', resolve);
      req.end(body);
    });
    try {
      await wait(() => /Health:/.test(log));
      assert.ok(/Health:/.test(log), `server.js did not boot:\n${log.slice(-600)}`);
      for (const u of URLS) await send(u.split('#')[0]);
      await send(`/api/sign/${JWT}`, 'POST', { 'content-type': 'application/json' }, `{"x": ${HEX}`);
      await send(`/api/sign/${SHORT}`, 'OPTIONS', { origin: 'https://evil.example', 'access-control-request-method': 'POST' });
      await new Promise((r) => setTimeout(r, 500));
      assert.ok(/404: GET/.test(log), 'the 404 handler ran');
      clean(log, 'server.js output');
    } finally { child.kill(); }
  });

  test('no console call in the server prints a raw URL, path or referrer', () => {
    const files = ['server.js'];
    const walk = (dir) => fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).forEach((e) => {
      if (e.isDirectory()) { if (e.name !== 'test') walk(`${dir}/${e.name}`); } else if (e.name.endsWith('.js')) files.push(`${dir}/${e.name}`);
    });
    walk('src');
    const bad = [];
    for (const f of files) {
      fs.readFileSync(path.join(ROOT, f), 'utf8').split('\n').forEach((line, i) => {
        if (!/console\.\w+\(/.test(line)) return;
        const raw = line.replace(/safePath\([^()]*(\([^()]*\))?[^()]*\)/g, '');
        if (/originalUrl|req\.url\b|req\.path\b|get\('refer|req\.params/.test(raw)) bad.push(`${f}:${i + 1}`);
      });
    }
    assert.deepStrictEqual(bad, []);
  });
}

module.exports = { run };
