// tests/e2e/support/stubProviders.js — preloaded into the STAGING server process
// (node -r) so that no message ever leaves the machine.
//
// It replaces global fetch for the outbound providers only — WhatsApp (Meta),
// Resend, Termii, Paystack, OpenAI — and passes every other request (Supabase)
// straight through. Every intercepted call is appended to
// $E2E_STUB_DIR/calls.jsonl so a test can assert what WOULD have been sent.
//
// Behaviour of the Meta endpoint is steered by $E2E_STUB_DIR/control.json,
// read on every call, so a test can flip it without restarting the server:
//   { "graph": "ok" }       accept (200, wamid)
//   { "graph": "oauth" }    Meta refuses our credentials (401, OAuthException 190)
//   { "graph": "reject" }   a non-credentials refusal (400, code 100)
// and by the access token: one containing "BADTOKEN" always gets the oauth error.
'use strict';
const fs = require('fs');
const path = require('path');

const DIR = process.env.E2E_STUB_DIR;
if (!DIR) throw new Error('stubProviders: E2E_STUB_DIR is required');
const LOG = path.join(DIR, 'calls.jsonl');
const CONTROL = path.join(DIR, 'control.json');

const HOSTS = {
  'graph.facebook.com': 'whatsapp',
  'api.resend.com': 'email',
  'api.ng.termii.com': 'sms',
  'api.paystack.co': 'paystack',
  'api.openai.com': 'openai',
  // Google's published sign-in keys: answered from $E2E_STUB_DIR/google-jwks.json
  // (written by tests/e2e/google-signin.js), so a token signed locally verifies.
  'www.googleapis.com': 'google_certs',
};

function control() {
  try { return JSON.parse(fs.readFileSync(CONTROL, 'utf8')); } catch { return {}; }
}
function log(entry) {
  try { fs.appendFileSync(LOG, JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n'); } catch { /* best effort */ }
}
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const realFetch = globalThis.fetch;
let seq = 0;

globalThis.fetch = async function stubbedFetch(input, init = {}) {
  const url = typeof input === 'string' ? input : (input && input.url) || String(input);
  let u; try { u = new URL(url); } catch { return realFetch(input, init); }
  const kind = HOSTS[u.hostname];
  if (!kind) return realFetch(input, init);

  let body = null;
  try { body = init.body ? JSON.parse(init.body) : null; } catch { body = null; }
  const headers = init.headers || {};
  const auth = headers.Authorization || headers.authorization || '';

  if (kind === 'whatsapp') {
    const mode = control().graph || 'ok';
    const bad = /BADTOKEN/.test(auth) || mode === 'oauth';
    log({ kind, method: init.method || 'GET', path: u.pathname, to: body?.to || null, type: body?.type || null,
      template: body?.template?.name || null, text: body?.text?.body ? String(body.text.body).slice(0, 120) : null,
      mode: bad ? 'oauth' : mode });
    if (bad) return json(401, { error: { message: 'Invalid OAuth access token - Cannot parse access token', type: 'OAuthException', code: 190 } });
    if (mode === 'reject') return json(400, { error: { message: 'Stub: message rejected', type: 'GraphMethodException', code: 100 } });
    return json(200, { messaging_product: 'whatsapp', contacts: [{ wa_id: body?.to || '' }], messages: [{ id: `wamid.STUB${Date.now()}${seq++}` }] });
  }
  if (kind === 'google_certs') {
    log({ kind, path: u.pathname });
    let jwks = { keys: [] };
    try { jwks = JSON.parse(fs.readFileSync(path.join(DIR, 'google-jwks.json'), 'utf8')); } catch { /* no keys: every token fails */ }
    return new Response(JSON.stringify(jwks), { status: 200, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=60' } });
  }
  if (kind === 'email') {
    log({ kind, to: body?.to || null, subject: body?.subject || null });
    return json(200, { id: `stub-email-${seq++}` });
  }
  if (kind === 'sms') {
    // from and the key's last four, so a test can tell whose Termii account a text used.
    log({ kind, to: body?.to || null, from: body?.from || null, key_last4: body?.api_key ? String(body.api_key).slice(-4) : null });
    return json(200, { message_id: `stub-sms-${seq++}`, message: 'Successfully Sent', balance: 1000 });
  }
  if (kind === 'paystack') {
    log({ kind, method: init.method || 'GET', path: u.pathname });
    if (u.pathname.startsWith('/transaction/initialize')) {
      return json(200, { status: true, message: 'ok', data: { authorization_url: 'https://stub.invalid/pay', access_code: 'stub', reference: body?.reference || 'stub' } });
    }
    return json(200, { status: true, message: 'ok', data: [], meta: { total: 0, page: 1, pageCount: 1 } });
  }
  // OpenAI: a refusal, so every caller takes its rule-based fallback.
  log({ kind, path: u.pathname });
  return json(503, { error: { message: 'stubbed provider is unavailable', type: 'stub' } });
};

// ── Test-only trigger for the scheduled agents ────────────────────────────
// The agents run from the 07:00 cron job only, and there is no HTTP route for
// them (and cron is disabled on this server, because it would sweep every other
// workspace on staging). With E2E_AGENT_TRIGGER=1 this process watches a folder
// for a request file and calls the agent's own run(orgId) — the app's code, in
// the app's process, on the app's own database connection; the test never opens
// a database connection of its own. Loaded only by the e2e harness.
if (process.env.E2E_AGENT_TRIGGER === '1') {
  const reqDir = path.join(DIR, 'agent-requests');
  const resDir = path.join(DIR, 'agent-results');
  fs.mkdirSync(reqDir, { recursive: true });
  fs.mkdirSync(resDir, { recursive: true });
  // name → [module, function]; an agent's entry point is run(orgId). 'reminders' is the
  // 07:00 job's buyer SMS reminders (#19 checks that no SMS path sends without a key).
  const AGENTS = {
    sales: ['salesAgent', 'run'], collections: ['collectionsAgent', 'run'], document: ['documentAgent', 'run'],
    reminders: ['overdueAlerts', 'remindUpcoming'],
  };
  const timer = setInterval(async () => {
    let files = [];
    try { files = fs.readdirSync(reqDir); } catch { return; }
    for (const f of files) {
      const full = path.join(reqDir, f);
      let req; try { req = JSON.parse(fs.readFileSync(full, 'utf8')); fs.unlinkSync(full); } catch { continue; }
      let out;
      try {
        const [file, fn] = AGENTS[req.agent];
        const mod = require(path.join(process.env.E2E_REPO, 'src', 'services', file));
        out = { ok: true, result: await mod[fn](req.orgId) };
      } catch (e) { out = { ok: false, error: e.message }; }
      fs.writeFileSync(path.join(resDir, f), JSON.stringify(out));
    }
  }, 250);
  timer.unref();
}
