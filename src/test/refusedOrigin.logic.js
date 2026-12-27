// refusedOrigin.logic.js — refused CORS origins reach the platform operator (services/originGuard.js).
// Called from logic.test.js. Offline: real cors, real routers, the in-memory database, no email.
'use strict';
const fs = require('fs');
const path = require('path');
const http = require('http');
const { fakeDb, withEnv } = require('./prepilotD.logic');

const ALLOWED = 'https://app.example.test';
const NOW = Date.parse('2026-12-27T10:00:00Z');
const TOKEN = 'eyJhbGciOiJIUzI1NiJ9.eyJkb2MiOiIxIn0.SiGnAtUrE123';
const UUID = '0b8f6a2e-1c3d-4e5f-8a9b-0c1d2e3f4a5b';

function db(tables) {
  let id = 0;
  return fakeDb(tables, {
    rpc: {
      re_raise_alert: (a, t) => {
        const live = t.re_platform_alerts.find((r) => r.alert_key === a.p_key && r.status !== 'resolved');
        if (live) { live.occurrences += 1; return { id: live.id, opened: false }; }
        const row = { id: `alert-${++id}`, alert_key: a.p_key, kind: a.p_kind, severity: a.p_severity, title: a.p_title, detail: a.p_detail, status: 'open', occurrences: 1, email_status: null };
        t.re_platform_alerts.push(row);
        return { id: row.id, opened: true };
      },
      re_claim_alert_email: (a, t) => { t.re_platform_alerts.find((r) => r.id === a.p_alert).email_status = 'claimed'; return 'claimed'; },
    },
  });
}
const tables = () => ({ re_client_errors: [], re_platform_alerts: [], re_alert_deliveries: [] });

async function run({ assert, test, testAsync, section }) {
  section('Refused origins — recorded, deduped, capped, alerted on portal/signing/sign-in, nothing secret kept');
  const env = require('../config/env');
  const express = require('express');
  const cors = require('cors');
  const guard = require('../services/originGuard');
  const errors = require('../services/clientErrorService');
  const { errorHandler } = require('../middleware/errorHandler');

  const mounts = [
    ['/api/auth', require('../routes/auth')], ['/api/portal', require('../routes/portal')],
    ['/api/sign', require('../routes/sign')], ['/api/re', require('../routes')],
  ];
  const fresh = (appUrl = ALLOWED) => {
    errors.resetServerErrorState();
    guard.reset();
    guard.configure({ allowedOrigins: [ALLOWED], appUrl, mounts });
  };
  const mail = () => { const sent = []; return { sent, send: async (m) => { sent.push(m); return { status: 'sent' }; } }; };
  const saved = { to: env.adminNotifyEmail, key: env.resend.apiKey, from: env.resend.from };
  Object.assign(env, { adminNotifyEmail: 'ops@example.com' });
  Object.assign(env.resend, { apiKey: 're_test', from: 'alerts@example.com' });

  try {
    test('route patterns: tokens and ids never appear, unknown paths are not echoed', () => {
      fresh();
      assert.strictEqual(guard.routeFor(`/api/sign/${TOKEN}`, 'POST').pattern, '/api/sign/:token');
      assert.strictEqual(guard.routeFor('/api/portal/me', 'GET').pattern, '/api/portal/me');
      assert.strictEqual(guard.routeFor('/api/auth/login', 'POST').pattern, '/api/auth/login');
      assert.strictEqual(guard.routeFor(`/api/re/payments/${UUID}/void`, 'POST').pattern, '/api/re/payments/:paymentId/void');
      assert.strictEqual(guard.routeFor('/api/portal/secret-name/abc', 'GET').pattern, '/api/portal/(unmatched)');
      assert.strictEqual(guard.routeFor('/whatever/abc', 'GET').pattern, '(not an API route)');
    });

    test('an Origin that is not shaped like an origin is not stored as sent', () => {
      assert.strictEqual(guard.safeOrigin('https://Evil.Example:8443'), 'https://evil.example:8443');
      for (const bad of ['https://a.test/path?token=1', 'https://user:pw@a.test', 'john@example.com', 'x'.repeat(500)]) {
        assert.strictEqual(guard.safeOrigin(bad), '(malformed origin)', bad);
      }
    });

    await testAsync('one row per origin and route, with a count; no token, id or query in anything stored', async () => {
      fresh();
      const t = tables();
      await withEnv({ db: db(t) }, async () => {
        const m = mail();
        for (let i = 0; i < 5; i += 1) await guard.record({ origin: 'https://wrong.example', path: `/api/sign/${TOKEN}`, method: 'POST' }, { now: NOW + i * 10000, send: m.send });
        await guard.record({ origin: 'https://wrong.example', path: `/api/sign/${TOKEN}`, method: 'POST' }, { now: NOW + 60000, send: m.send });
        assert.strictEqual(t.re_client_errors.length, 1);
        assert.strictEqual(t.re_client_errors[0].screen, 'CORS POST /api/sign/:token');
        assert.ok(/6 requests/.test(t.re_client_errors[0].message), t.re_client_errors[0].message);
        await guard.record({ origin: 'https://wrong.example', path: '/api/portal/me', method: 'GET' }, { now: NOW + 61000, send: m.send });
        assert.strictEqual(t.re_client_errors.length, 2, 'another route is another row');
        assert.ok(!JSON.stringify(t).includes('eyJ'), 'no token');
      });
    });

    await testAsync('a flood of origins is capped: feed rows, alerts and emails; server errors keep their own cap', async () => {
      fresh();
      const t = tables();
      await withEnv({ db: db(t) }, async () => {
        const m = mail();
        for (let i = 0; i < 200; i += 1) await guard.record({ origin: `https://bot${i}.example`, path: '/api/auth/login', method: 'POST' }, { now: NOW + i, send: m.send });
        assert.strictEqual(t.re_client_errors.length, errors.SERVER_ERROR_LIMITS.ORIGIN_MAX_ROWS_PER_WINDOW);
        assert.strictEqual(t.re_platform_alerts.length, guard.LIMITS.MAX_ALERT_ORIGINS_PER_HOUR + 1);
        assert.strictEqual(m.sent.length, guard.LIMITS.MAX_ALERT_ORIGINS_PER_HOUR + 1);
        const server = await errors.reportServerError({ req: { method: 'GET', path: '/x' }, err: new Error('boom'), statusCode: 500 }, { now: NOW + 500 });
        assert.strictEqual(server.recorded, true);
        await guard.record({ origin: ALLOWED.replace('app.', 'own.'), path: '/api/portal/me', method: 'GET' }, { now: NOW + 600, send: m.send });
        assert.strictEqual(t.re_platform_alerts.length, guard.LIMITS.MAX_ALERT_ORIGINS_PER_HOUR + 1, 'over the limit shares one');
      });
    });

    await testAsync('APP_URL\'s own origin still gets its alert after a flood', async () => {
      fresh('https://mine.example');
      const t = tables();
      await withEnv({ db: db(t) }, async () => {
        const m = mail();
        for (let i = 0; i < 10; i += 1) await guard.record({ origin: `https://bot${i}.example`, path: '/api/auth/login', method: 'POST' }, { now: NOW + i, send: m.send });
        await guard.record({ origin: 'https://mine.example', path: '/api/portal/me', method: 'GET' }, { now: NOW + 100, send: m.send });
        assert.ok(t.re_platform_alerts.some((a) => a.alert_key === 'origin_refused:https://mine.example'));
      });
    });

    await testAsync('a portal refusal alerts once, saying what to do; a staff route does not alert', async () => {
      fresh();
      const t = tables();
      await withEnv({ db: db(t) }, async () => {
        const m = mail();
        await guard.record({ origin: 'https://wrong.example', path: '/api/re/dashboard', method: 'GET' }, { now: NOW, send: m.send });
        assert.strictEqual(t.re_platform_alerts.length, 0);
        for (const [i, p] of ['/api/portal/me', '/api/portal/me', `/api/sign/${TOKEN}`, '/api/auth/login'].entries()) {
          await guard.record({ origin: 'https://wrong.example', path: p, method: 'GET' }, { now: NOW + i * 11 * 60 * 1000, send: m.send });
        }
        assert.strictEqual(t.re_platform_alerts.length, 1);
        assert.strictEqual(m.sent.length, 1);
        assert.strictEqual(t.re_platform_alerts[0].detail,
          'Requests from https://wrong.example are being refused. APP_URL is app.example.test. Add the origin to ALLOWED_ORIGINS or fix APP_URL.');
      });
    });

    await testAsync('over HTTP: a refused origin is 403 and recorded; an allowed origin and no Origin are untouched', async () => {
      fresh();
      const t = tables();
      const app = express();
      app.use(cors({ origin: (o, cb) => (!o || o === ALLOWED ? cb(null, true) : cb(Object.assign(new Error('Origin not allowed.'), { statusCode: 403, refusedOrigin: o }))) }));
      app.use(guard.recordRefusals);
      app.all('*', (_req, res) => res.json({ ok: true }));
      app.use(errorHandler);
      const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
      const call = (method, url, headers) => new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port: server.address().port, path: url, method, headers, agent: false },
          (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
        req.on('error', reject);
        req.end();
      });
      const logged = [];
      const { warn, error } = console;
      try {
        await withEnv({ db: db(t) }, async () => {
          assert.strictEqual(await call('GET', '/api/portal/me', { Origin: ALLOWED }), 200);
          assert.strictEqual(await call('GET', '/api/portal/me', {}), 200);
          assert.strictEqual(t.re_client_errors.length + t.re_platform_alerts.length, 0);
          console.warn = console.error = (...a) => logged.push(a.join(' '));
          assert.strictEqual(await call('OPTIONS', `/api/sign/${TOKEN}?x=1`, { Origin: 'https://wrong.example', 'Access-Control-Request-Method': 'POST', Cookie: 'sid=abc', Authorization: 'Bearer zzz' }), 403);
          await new Promise((r) => setTimeout(r, 100));
          console.warn = warn; console.error = error;
        });
      } finally {
        console.warn = warn; console.error = error;
        await new Promise((r) => server.close(r));
      }
      assert.strictEqual(t.re_client_errors[0].screen, 'CORS POST /api/sign/:token');
      assert.strictEqual(t.re_platform_alerts.length, 1);
      const everything = `${JSON.stringify(t)}\n${logged.join('\n')}`;
      for (const secret of ['eyJ', 'sid=abc', 'zzz', 'x=1']) assert.ok(!everything.includes(secret), `${secret} leaked: ${everything}`);
    });

    await testAsync('the alert resolves after a quiet day, or once the origin is allowed', async () => {
      fresh();
      const pa = require('../services/platformAlerts');
      const t = tables();
      const row = (origin, ago) => ({ id: origin, alert_key: `origin_refused:${origin}`, kind: 'origin_refused', scope: 'database', status: 'open', last_seen_at: new Date(NOW - ago).toISOString() });
      t.re_platform_alerts.push(row('https://old.example', 25 * 3600000), row('https://recent.example', 3600000), row(ALLOWED, 60000));
      await withEnv({ db: db(t) }, async () => {
        await pa.runCycle({ now: NOW, doPing: false, gatherImpl: async () => ({ now: NOW, failed: [] }), send: mail().send });
      });
      assert.deepStrictEqual(t.re_platform_alerts.filter((a) => a.kind === 'origin_refused').map((a) => a.status), ['resolved', 'open', 'resolved']);
    });

    test('APP_URL that the allow-list would refuse is reported; an allowed or unset one is not', () => {
      fresh('https://elsewhere.example/app');
      assert.ok(/https:\/\/elsewhere\.example is not on the CORS allow-list/.test(guard.appUrlStatus().problem));
      fresh(`${ALLOWED}`);
      assert.strictEqual(guard.appUrlStatus().problem, null);
      fresh('');
      assert.strictEqual(guard.appUrlStatus().problem, null);
    });

    test('server.js mounts the recorder straight after CORS and warns at start-up', () => {
      const src = fs.readFileSync(path.join(__dirname, '..', '..', 'server.js'), 'utf8');
      assert.ok(src.indexOf('app.use(originGuard.recordRefusals)') > src.indexOf('app.use(cors(corsOptions))'));
      assert.ok(src.includes('originGuard.appUrlStatus().problem'));
    });
  } finally {
    Object.assign(env, { adminNotifyEmail: saved.to });
    Object.assign(env.resend, { apiKey: saved.key, from: saved.from });
    errors.resetServerErrorState();
    guard.reset();
  }
}

module.exports = { run };
