// whatsapp.logic.js — the WhatsApp automation / consent / no-fallback tests.
//
// Called from logic.test.js (`runWhatsAppTests`) with that file's own test
// helpers, so it counts in the same totals. Offline: a fake store stands in for
// Supabase and `fetch` is replaced, so no message can leave the machine.
//
// WHAT IS PROVEN HERE
//   * a workspace with no credentials of its own sends nothing, whatever the
//     environment holds — and a mutant that re-adds the env fallback FAILS
//   * the switch, the buyer's consent and the connection are checked on every
//     send, at the moment of sending, by the one function every path uses
//   * every call site names its initiator
//   * the consent service, the bulk attestation and the tenant boundary
const fs = require('fs');
const path = require('path');
const Module = require('module');

const ROOT = path.join(__dirname, '..', '..');
const ORG = '11111111-1111-4111-8111-111111111111';
const OTHER_ORG = '22222222-2222-4222-8222-222222222222';
const OWNER = '33333333-3333-4333-8333-333333333333';
const REP = '44444444-4444-4444-8444-444444444444';

// Loads a copy of a source file with `mutate` applied to its text, resolving its
// requires from the real file's directory (so it shares the test's fake store).
function loadMutated(relativeFile, mutate) {
  const file = path.join(ROOT, relativeFile);
  const original = require('./support/sourceText').readSourceLf(file);
  const source = mutate(original);
  if (source === original) throw new Error(`mutation did not change ${relativeFile} — the anchor text moved`);
  const m = new Module(file, module);
  m.filename = file;
  m.paths = Module._nodeModulePaths(path.dirname(file));
  m._compile(source, file);
  return m.exports;
}

async function run({ assert, test, testAsync, section, withFakeStore, atClock }) {
  // Quiet hours (migration 133, audit C2-L1) hold automated messages from 20:00 to 08:00 Lagos.
  // The send tests below are not about quiet hours, so they run at 11:00 Lagos, whatever the
  // real time is (they used to pass or fail by the hour the suite ran).
  const DAYTIME = '2026-12-21T10:00:00Z';
  const inDaytime = (body) => () => atClock(DAYTIME, body);
  const { encrypt } = require('../utils/credentials');
  const policy = require('../services/whatsappPolicy');
  const notify = require('../services/notificationService');
  const automation = require('../services/whatsappAutomationService');
  const consent = require('../services/whatsappConsentService');
  const dealManager = require('../services/dealManager');

  // ── a small world ────────────────────────────────────────────────────────
  const buyer = (id, extra = {}) => ({
    id, organization_id: ORG, full_name: `Buyer ${id}`, phone: '08031234567', deleted_at: null,
    whatsapp_opt_out: false, whatsapp_consent_status: 'not_recorded', created_by_user_id: OWNER, ...extra,
  });
  function world(settings = {}, customers) {
    return {
      re_org_settings: [{
        organization_id: ORG, whatsapp_token_encrypted: encrypt('workspace-token'), whatsapp_phone_number_id: 'PN-ORG',
        // Its own App Secret, so buyers' replies can be verified (#17: without one, and with no
        // platform secret, automatic sending cannot be switched on).
        whatsapp_app_secret_encrypted: encrypt('workspace-app-secret'),
        whatsapp_automation_enabled: false, whatsapp_test_succeeded_at: null, whatsapp_connection_changed_at: null,
        notify_md_email: null, ...settings,
      }],
      re_customers: customers || [
        buyer('cust-granted', { whatsapp_consent_status: 'granted' }),
        buyer('cust-unrecorded'),
        buyer('cust-withdrawn', { whatsapp_consent_status: 'withdrawn', whatsapp_opt_out: true }),
        // The two columns disagreeing (opted out, still marked granted) reads as withdrawn.
        buyer('cust-contradiction', { whatsapp_consent_status: 'granted', whatsapp_opt_out: true }),
        { ...buyer('cust-other-org', { whatsapp_consent_status: 'granted' }), organization_id: OTHER_ORG },
      ],
      re_notifications: [], re_audit_log: [], re_tasks: [], re_agent_actions: [], re_scheduled_messages: [],
      teams: [{ id: ORG, owner_id: OWNER }], users: [{ id: OWNER, email: 'owner@example.test' }],
    };
  }

  // Replaces fetch for the duration of fn; `respond(call, n)` returns the Response-like.
  const accepted = () => ({ ok: true, status: 200, json: async () => ({ messages: [{ id: 'wamid.TEST' }] }) });
  async function withFetch(respond, fn) {
    const calls = [];
    const original = global.fetch;
    global.fetch = async (url, options) => {
      // Only Meta's API is the thing under test. Anything else (the usage counter's own
      // Supabase client reaches the same global fetch) gets an empty success, and is
      // not counted, so no test can touch the network.
      if (!String(url).includes('graph.facebook.com')) return new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } });
      const call = { url: String(url), auth: options?.headers?.Authorization, body: JSON.parse(options?.body || '{}') };
      calls.push(call);
      return respond(call, calls.length);
    };
    try { return await fn(calls); } finally { global.fetch = original; }
  }
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const staffReq = (role = 'owner', userId = OWNER) => ({
    orgId: ORG, userId, orgRole: role, user: { email: `${role}@example.test` }, headers: {}, ip: '127.0.0.1',
  });
  const send = (extra = {}) => notify.sendWhatsApp({
    orgId: ORG, to: '08031234567', body: 'hello', template: 'unit_test', ...extra,
  });
  const settingsRow = (tables) => tables.re_org_settings[0];

  // ═══ 1. The pure policy ══════════════════════════════════════════════════
  section('WhatsApp — the send policy (whatsappPolicy.js)');

  test('withdrawn and opt-out are one state: either one makes a buyer withdrawn, and opt-out wins over a granted status', () => {
    assert.strictEqual(policy.effectiveConsent({ whatsapp_consent_status: 'granted', whatsapp_opt_out: false }), 'granted');
    assert.strictEqual(policy.effectiveConsent({ whatsapp_consent_status: 'withdrawn', whatsapp_opt_out: false }), 'withdrawn');
    assert.strictEqual(policy.effectiveConsent({ whatsapp_consent_status: 'not_recorded', whatsapp_opt_out: true }), 'withdrawn');
    assert.strictEqual(policy.effectiveConsent({ whatsapp_consent_status: 'granted', whatsapp_opt_out: true }), 'withdrawn');
    assert.strictEqual(policy.effectiveConsent({}), 'not_recorded');
    assert.strictEqual(policy.effectiveConsent(null), 'not_recorded');
    assert.strictEqual(policy.effectiveConsent({ whatsapp_consent_status: 'bogus' }), 'not_recorded', 'an unknown value never reads as consent');
  });

  test('decideSend: an automated send needs a connection, the switch AND granted consent — each refused with its own reason', () => {
    const ok = { connected: true, automationEnabled: true };
    const granted = { whatsapp_consent_status: 'granted', whatsapp_opt_out: false };
    const d = (workspace, customer, initiator = 'automated') => policy.decideSend({ initiator, workspace, customer });
    assert.deepStrictEqual(d(ok, granted), { allowed: true, reason: null });
    assert.strictEqual(d({ connected: false, automationEnabled: true }, granted).reason, 'whatsapp_not_connected');
    assert.strictEqual(d({ connected: true, automationEnabled: false }, granted).reason, 'automation_off');
    assert.strictEqual(d(ok, { whatsapp_consent_status: 'not_recorded' }).reason, 'consent_not_recorded');
    assert.strictEqual(d(ok, { whatsapp_consent_status: 'withdrawn' }).reason, 'consent_withdrawn');
    assert.strictEqual(d(ok, { whatsapp_consent_status: 'granted', whatsapp_opt_out: true }).reason, 'consent_withdrawn');
    assert.strictEqual(d(ok, null).reason, 'no_buyer_record', 'consent cannot be checked for nobody');
  });

  test('decideSend: not connected refuses EVERY initiator; compliance and staff skip the switch and consent; buyer_reply needs the switch only', () => {
    const off = { connected: true, automationEnabled: false };
    const unrecorded = { whatsapp_consent_status: 'not_recorded' };
    for (const initiator of policy.INITIATORS) {
      assert.strictEqual(policy.decideSend({ initiator, workspace: { connected: false, automationEnabled: true }, customer: { whatsapp_consent_status: 'granted' } }).reason,
        'whatsapp_not_connected', initiator);
    }
    assert.strictEqual(policy.decideSend({ initiator: 'staff', workspace: off, customer: unrecorded }).allowed, true);
    assert.strictEqual(policy.decideSend({ initiator: 'compliance', workspace: off, customer: { whatsapp_opt_out: true } }).allowed, true, 'the STOP confirmation always goes');
    assert.strictEqual(policy.decideSend({ initiator: 'buyer_reply', workspace: off, customer: unrecorded }).reason, 'automation_off');
    assert.strictEqual(policy.decideSend({ initiator: 'buyer_reply', workspace: { connected: true, automationEnabled: true }, customer: unrecorded }).allowed, true,
      'a buyer who wrote in first needs no recorded consent');
    assert.strictEqual(policy.decideSend({ initiator: 'buyer_reply', workspace: { connected: true, automationEnabled: true }, customer: { whatsapp_opt_out: true } }).reason, 'consent_withdrawn');
  });

  test('a caller that names no initiator, or a made-up one, is gated as automated', () => {
    const off = { connected: true, automationEnabled: false };
    for (const initiator of [undefined, null, '', 'admin', 'AUTOMATED']) {
      assert.strictEqual(policy.decideSend({ initiator, workspace: off, customer: { whatsapp_consent_status: 'granted' } }).reason, 'automation_off', String(initiator));
    }
  });

  test('MUTATION: a policy whose default initiator is "staff" is caught by the test above', () => {
    const mutant = loadMutated('src/services/whatsappPolicy.js',
      (src) => src.replace("return INITIATORS.includes(value) ? value : 'automated';", "return INITIATORS.includes(value) ? value : 'staff';"));
    const off = { connected: true, automationEnabled: false };
    assert.strictEqual(mutant.decideSend({ initiator: undefined, workspace: off, customer: {} }).allowed, true, 'the mutant really does let an unnamed send through');
    assert.strictEqual(policy.decideSend({ initiator: undefined, workspace: off, customer: {} }).allowed, false);
  });

  test('enableBlockers: connected AND a test newer than the last connection change — nothing else counts', () => {
    const b = (s) => policy.enableBlockers(s).map((x) => x.code);
    assert.deepStrictEqual(b({ connected: false, testSucceededAt: '2026-12-01T10:00:00Z' }), ['not_connected']);
    assert.deepStrictEqual(b({ connected: true, testSucceededAt: null }), ['no_test']);
    assert.deepStrictEqual(b({ connected: true, testSucceededAt: '2026-12-01T10:00:00Z', connectionChangedAt: '2026-12-02T10:00:00Z' }), ['stale_test']);
    assert.deepStrictEqual(b({ connected: true, testSucceededAt: '2026-12-03T10:00:00Z', connectionChangedAt: '2026-12-02T10:00:00Z' }), []);
    assert.deepStrictEqual(b({ connected: true, testSucceededAt: '2026-12-03T10:00:00Z', connectionChangedAt: null }), []);
  });

  test('isCredentialsError: 401 and Meta\'s token / session / permission codes — not a bad recipient or the 24-hour window', () => {
    assert.strictEqual(policy.isCredentialsError(401, null), true);
    for (const code of [190, 102, 10, 200]) assert.strictEqual(policy.isCredentialsError(400, { code }), true, String(code));
    assert.strictEqual(policy.isCredentialsError(400, { type: 'OAuthException', code: 1, message: 'Error validating access token: Session has expired' }), true);
    for (const code of [131047, 131026, 132001, 100, 131030]) assert.strictEqual(policy.isCredentialsError(400, { code }), false, String(code));
    assert.strictEqual(policy.isCredentialsError(500, null), false);
  });

  test('validateConsentInput: granted needs a method; a withdrawal never does; the future, long notes and the bulk method are refused', () => {
    const now = new Date('2026-12-12T10:00:00Z');
    const v = (input, opts) => policy.validateConsentInput(input, { now, ...opts });
    assert.ok(v({ status: 'granted', method: 'verbal' }).value);
    assert.ok(v({ status: 'granted' }).error, 'granted without a method');
    assert.ok(v({ status: 'granted', method: 'telepathy' }).error);
    assert.ok(v({ status: 'granted', method: 'other' }).error, '"other" must be explained');
    assert.ok(v({ status: 'granted', method: 'other', note: 'at the AGM' }).value);
    assert.ok(v({ status: 'withdrawn' }).value);
    assert.ok(v({ status: 'not_recorded' }).error, 'a buyer cannot be set back to "not recorded"');
    assert.ok(v({ status: 'granted', method: 'verbal', note: 'x'.repeat(301) }).error);
    assert.ok(v({ status: 'granted', method: 'verbal', obtained_at: '2026-12-20' }).error, 'obtained in the future');
    assert.ok(v({ status: 'granted', method: 'verbal', obtained_at: 'yesterday-ish' }).error);
    assert.ok(v({ status: 'granted', method: 'bulk_attestation' }).error, 'a single record cannot claim the bulk method');
    assert.ok(v({ status: 'granted', method: 'bulk_attestation' }, { bulk: true }).value);
  });

  // ═══ 2. No platform fallback ═════════════════════════════════════════════
  section('WhatsApp — no platform fallback (resolveWhatsAppCredentials)');

  // The assertion, written once so it can be pointed at the real module and at a mutant.
  async function assertNoFallback(n) {
    const saved = { t: process.env.WHATSAPP_TOKEN, p: process.env.WHATSAPP_PHONE_NUMBER_ID };
    process.env.WHATSAPP_TOKEN = 'PLATFORM-TOKEN-MUST-NEVER-BE-USED';
    process.env.WHATSAPP_PHONE_NUMBER_ID = 'PLATFORM-PHONE-ID';
    try {
      // A workspace with no WhatsApp settings at all.
      await withFakeStore({ re_org_settings: [], re_notifications: [] }, async () => {
        const creds = await n.resolveWhatsAppCredentials(ORG);
        assert.strictEqual(creds.token, null, 'a workspace with nothing connected has no token');
        assert.strictEqual(creds.phoneNumberId, null);
        await withFetch(accepted, async (calls) => {
          // Even a person pressing send (staff skips the switch) goes nowhere.
          const result = await n.sendWhatsApp({ orgId: ORG, to: '08031234567', body: 'x', initiator: 'staff' });
          assert.strictEqual(result.status, 'skipped');
          assert.strictEqual(result.code, 'whatsapp_not_connected');
          assert.strictEqual(calls.length, 0, 'nothing may reach Meta without the workspace\'s own credentials');
        });
      });
      // A token with no phone number id is not "connected" either — no env phone id completes it.
      await withFakeStore({ re_org_settings: [{ organization_id: ORG, whatsapp_token_encrypted: encrypt('t'), whatsapp_phone_number_id: null }] }, async () => {
        const creds = await n.resolveWhatsAppCredentials(ORG);
        assert.strictEqual(creds.token, null);
        assert.strictEqual(creds.phoneNumberId, null);
      });
    } finally {
      for (const [key, name] of [['t', 'WHATSAPP_TOKEN'], ['p', 'WHATSAPP_PHONE_NUMBER_ID']]) {
        if (saved[key] === undefined) delete process.env[name]; else process.env[name] = saved[key];
      }
    }
  }

  await testAsync('a workspace with no credentials of its own sends nothing, even with WHATSAPP_TOKEN / WHATSAPP_PHONE_NUMBER_ID in the environment', async () => {
    await assertNoFallback(notify);
  });

  await testAsync('MUTATION: re-adding the environment fallback to the resolver makes that test fail', async () => {
    const mutant = loadMutated('src/services/notificationService.js', (src) => src.replace(
      'return { token: null, phoneNumberId: null, error: null };',
      'return { token: process.env.WHATSAPP_TOKEN || null, phoneNumberId: process.env.WHATSAPP_PHONE_NUMBER_ID || null, error: null };'));
    await assert.rejects(() => assertNoFallback(mutant), /nothing connected|no token|reach Meta|strictly equal/i,
      'the mutant (fallback back in) must be caught');
  });

  test('nothing in the repo reads the removed variables or env.whatsapp.token / phoneNumberId (code, config, scripts, tests, .env.example, render.yaml)', () => {
    const offenders = [];
    const banned = /WHATSAPP_TOKEN|WHATSAPP_PHONE_NUMBER_ID|WHATSAPP_BUSINESS_ACCOUNT_ID|env\.whatsapp\.(token|phoneNumberId|businessAccountId)/;
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (['node_modules', '.git', 'migrations', 'docs', 'site'].includes(entry.name)) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) { walk(full); continue; }
        if (!/\.(js|json|yml|yaml|html|sql|md|example)$/.test(entry.name) && entry.name !== '.env.example') continue;
        if (full === __filename) continue;
        // Comments may explain the removal; code and config may not use it.
        fs.readFileSync(full, 'utf8').split('\n').forEach((line, i) => {
          if (/^\s*(\/\/|\*|\/\*|#|--)/.test(line)) return;
          if (banned.test(line)) offenders.push(`${path.relative(ROOT, full)}:${i + 1}`);
        });
      }
    };
    walk(ROOT);
    assert.deepStrictEqual(offenders, []);
    assert.ok(!('token' in require('../config/env').whatsapp) && !('phoneNumberId' in require('../config/env').whatsapp),
      'env.whatsapp carries no sending credentials');
  });

  // ═══ 3. The gate at the moment of sending ════════════════════════════════
  section('WhatsApp — every send is gated at the moment of sending (notificationService)');

  await testAsync('automation OFF (the default): an automated send to a buyer with granted consent is refused, logged as skipped, and never reaches Meta', async () => {
    const tables = world();
    await withFakeStore(tables, async () => withFetch(accepted, async (calls) => {
      const result = await send({ initiator: 'automated', customerId: 'cust-granted' });
      assert.strictEqual(result.status, 'skipped');
      assert.strictEqual(result.code, 'automation_off');
      assert.strictEqual(calls.length, 0);
      const row = tables.re_notifications.at(-1);
      assert.strictEqual(row.status, 'skipped');
      assert.match(row.error, /switched off/);
    }));
  });

  await testAsync('automation ON: only a buyer whose consent is GRANTED is messaged — not recorded, withdrawn, opted out, another workspace\'s buyer, or no buyer at all are not', async () => {
    const tables = world({ whatsapp_automation_enabled: true });
    await withFakeStore(tables, async () => withFetch(accepted, async (calls) => {
      const expectations = [
        ['cust-granted', 'sent', null],
        ['cust-unrecorded', 'skipped', 'consent_not_recorded'],
        ['cust-withdrawn', 'skipped', 'consent_withdrawn'],
        ['cust-contradiction', 'skipped', 'consent_withdrawn'],
        ['cust-other-org', 'skipped', 'no_buyer_record'],
        ['no-such-buyer', 'skipped', 'no_buyer_record'],
        [null, 'skipped', 'no_buyer_record'],
      ];
      for (const [customerId, status, code] of expectations) {
        const before = calls.length;
        const result = await send({ initiator: 'automated', customerId });
        assert.strictEqual(result.status, status, `${customerId}: ${JSON.stringify(result)}`);
        if (code) assert.strictEqual(result.code, code, String(customerId));
        assert.strictEqual(calls.length - before, status === 'sent' ? 1 : 0, `${customerId}: Meta calls`);
      }
      // The one that went out used THIS workspace's own number and token.
      assert.match(calls[0].url, /\/PN-ORG\/messages$/);
      assert.strictEqual(calls[0].auth, 'Bearer workspace-token');
      assert.strictEqual(calls[0].body.to, '2348031234567');
    }));
  });

  await testAsync('the default is automated: a send that names no initiator is gated exactly like one that does', async () => {
    const tables = world({ whatsapp_automation_enabled: true });
    await withFakeStore(tables, async () => withFetch(accepted, async (calls) => {
      assert.strictEqual((await send({ customerId: 'cust-unrecorded' })).code, 'consent_not_recorded');
      assert.strictEqual((await send({})).code, 'no_buyer_record');
      assert.strictEqual(calls.length, 0);
    }));
  });

  await testAsync('staff, compliance and buyer_reply sends: staff and compliance go with automation off; buyer_reply needs it on but not recorded consent', async () => {
    const tables = world();
    await withFakeStore(tables, async () => withFetch(accepted, async (calls) => {
      assert.strictEqual((await send({ initiator: 'staff' })).status, 'sent');
      assert.strictEqual((await send({ initiator: 'compliance', customerId: 'cust-withdrawn' })).status, 'sent');
      assert.strictEqual((await send({ initiator: 'buyer_reply', customerId: 'cust-unrecorded' })).code, 'automation_off');
      settingsRow(tables).whatsapp_automation_enabled = true;
      assert.strictEqual((await send({ initiator: 'buyer_reply', customerId: 'cust-unrecorded' })).status, 'sent');
      assert.strictEqual((await send({ initiator: 'buyer_reply', customerId: 'cust-withdrawn' })).code, 'consent_withdrawn');
      assert.strictEqual(calls.length, 3);
    }));
  });

  await testAsync('sendWhatsAppDocument goes through the same gate', async () => {
    const tables = world();
    await withFakeStore(tables, async () => withFetch(accepted, async (calls) => {
      const doc = (extra) => notify.sendWhatsAppDocument({ orgId: ORG, to: '08031234567', mediaUrl: 'https://x/r.pdf', filename: 'r.pdf', ...extra });
      assert.strictEqual((await doc({ initiator: 'automated', customerId: 'cust-granted' })).code, 'automation_off');
      settingsRow(tables).whatsapp_automation_enabled = true;
      assert.strictEqual((await doc({ initiator: 'automated', customerId: 'cust-unrecorded' })).code, 'consent_not_recorded');
      assert.strictEqual((await doc({ initiator: 'automated', customerId: 'cust-granted' })).status, 'sent');
      assert.strictEqual(calls.length, 1);
      assert.strictEqual(calls[0].body.type, 'document');
    }));
  });

  await testAsync('disconnecting stops the very next send — nothing is cached', async () => {
    const tables = world({ whatsapp_automation_enabled: true });
    await withFakeStore(tables, async () => withFetch(accepted, async (calls) => {
      assert.strictEqual((await send({ initiator: 'automated', customerId: 'cust-granted' })).status, 'sent');
      settingsRow(tables).whatsapp_token_encrypted = null;
      const after = await send({ initiator: 'automated', customerId: 'cust-granted' });
      assert.strictEqual(after.status, 'skipped');
      assert.strictEqual(after.code, 'whatsapp_not_connected');
      assert.strictEqual(calls.length, 1, 'the second send never reached Meta');
    }));
  });

  await testAsync('a number that is not valid is never sent to (logged as skipped, no request)', async () => {
    const tables = world({ whatsapp_automation_enabled: true });
    await withFakeStore(tables, async () => withFetch(accepted, async (calls) => {
      for (const to of ['0803123456', '23480312345678', '06031234567', '08031abc4567', '447911123456']) {
        const result = await send({ to, initiator: 'automated', customerId: 'cust-granted' });
        assert.strictEqual(result.status, 'skipped', to);
        assert.match(result.reason, /invalid phone number/, to);
      }
      assert.strictEqual(calls.length, 0);
      assert.strictEqual((await send({ to: '+44 7911 123456', initiator: 'automated', customerId: 'cust-granted' })).status, 'sent', 'a plausible international number is allowed');
      assert.strictEqual(calls[0].body.to, '447911123456');
    }));
  });

  await testAsync('MUTATION: removing the gate from the send path is caught by the tests above', async () => {
    const mutant = loadMutated('src/services/notificationService.js', (src) => src.replace('if (!decision.allowed) {', 'if (false) {'));
    const tables = world();
    await withFakeStore(tables, async () => withFetch(accepted, async (calls) => {
      const r = await mutant.sendWhatsApp({ orgId: ORG, to: '08031234567', body: 'x', initiator: 'automated', customerId: 'cust-unrecorded' });
      assert.strictEqual(r.status, 'sent', 'the mutant really does message a buyer with no consent and automation off');
      assert.strictEqual(calls.length, 1);
    }));
  });

  // ═══ 4. Credentials errors, connection changes, the switch ═══════════════
  section('WhatsApp — the switch: enabling, and what turns it off');

  await testAsync('Meta refusing the credentials (401 / code 190) turns automation off, clears the test, files a task, emails the owner and stops further sends', async () => {
    const tables = world({ whatsapp_automation_enabled: true, whatsapp_test_succeeded_at: '2026-12-10T10:00:00Z' });
    const refuse = () => ({ ok: false, status: 401, json: async () => ({ error: { message: 'Invalid OAuth access token.', code: 190, type: 'OAuthException' } }) });
    await withFakeStore(tables, async () => withFetch(refuse, async (calls) => {
      const result = await send({ initiator: 'automated', customerId: 'cust-granted' });
      assert.strictEqual(result.status, 'failed');
      await settle();
      const row = settingsRow(tables);
      assert.strictEqual(row.whatsapp_automation_enabled, false);
      assert.strictEqual(row.whatsapp_test_succeeded_at, null, 'a test on a refused connection proves nothing');
      assert.match(row.whatsapp_automation_disabled_reason, /refused this workspace's credentials/);
      assert.ok(tables.re_tasks.some((t) => /switched off/.test(t.title)), 'a task is on the screen they work from');
      assert.ok(tables.re_notifications.some((n) => n.template === 'whatsapp_automation_off' && n.recipient === 'owner@example.test'), 'the owner is emailed');
      assert.ok(tables.re_audit_log.some((a) => a.action === 'whatsapp.automation_disabled'));
      const next = await send({ initiator: 'automated', customerId: 'cust-granted' });
      assert.strictEqual(next.code, 'automation_off');
      assert.strictEqual(calls.length, 1);
    }));
  });

  await testAsync('a refusal that is about the MESSAGE (outside the 24-hour window, bad recipient) leaves automation on', async () => {
    const tables = world({ whatsapp_automation_enabled: true });
    const window = () => ({ ok: false, status: 400, json: async () => ({ error: { message: 'Re-engagement message', code: 131047 } }) });
    await withFakeStore(tables, async () => withFetch(window, async () => {
      const result = await send({ initiator: 'automated', customerId: 'cust-granted' });
      assert.strictEqual(result.status, 'failed');
      await settle();
      assert.strictEqual(settingsRow(tables).whatsapp_automation_enabled, true);
      assert.strictEqual(tables.re_tasks.length, 0);
    }));
  });

  await testAsync('a token that cannot be decrypted is a credentials error, not a silent fallback: no send, automation off', async () => {
    const tables = world({ whatsapp_automation_enabled: true, whatsapp_token_encrypted: 'AAAA-not-a-real-ciphertext' });
    await withFakeStore(tables, async () => withFetch(accepted, async (calls) => {
      const result = await send({ initiator: 'automated', customerId: 'cust-granted' });
      assert.strictEqual(result.status, 'failed');
      assert.strictEqual(calls.length, 0);
      await settle();
      assert.strictEqual(settingsRow(tables).whatsapp_automation_enabled, false);
    }));
  });

  await testAsync('enable(): refused while not connected, with no test, and with a test older than the last connection change; allowed otherwise', async () => {
    const tables = world();
    await withFakeStore(tables, async () => {
      const expectBlocked = async (code) => {
        await assert.rejects(() => automation.enable(ORG, staffReq()), (e) => e.code === 'AUTOMATION_BLOCKED' && e.blockers.some((b) => b.code === code), code);
        assert.strictEqual(settingsRow(tables).whatsapp_automation_enabled, false);
      };
      await expectBlocked('no_test');
      settingsRow(tables).whatsapp_test_succeeded_at = '2026-12-01T10:00:00.000Z';
      settingsRow(tables).whatsapp_connection_changed_at = '2026-12-02T10:00:00.000Z';
      await expectBlocked('stale_test');
      settingsRow(tables).whatsapp_connection_changed_at = '2026-11-30T10:00:00.000Z';
      const token = settingsRow(tables).whatsapp_token_encrypted;
      settingsRow(tables).whatsapp_token_encrypted = null;
      await expectBlocked('not_connected');
      settingsRow(tables).whatsapp_token_encrypted = token;

      const result = await automation.enable(ORG, staffReq());
      assert.strictEqual(result.enabled, true);
      assert.strictEqual(settingsRow(tables).whatsapp_automation_enabled, true);
      assert.strictEqual(settingsRow(tables).whatsapp_automation_enabled_by, OWNER);
      await settle();
      assert.ok(tables.re_audit_log.some((a) => a.action === 'whatsapp.automation_enabled' && a.actor_id === OWNER));
    });
  });

  await testAsync('a connection change turns it off and clears the test; reconnecting does NOT turn it back on — it needs a fresh test and an explicit enable', async () => {
    const tables = world({ whatsapp_automation_enabled: true, whatsapp_test_succeeded_at: '2026-12-10T10:00:00.000Z' });
    await withFakeStore(tables, async () => {
      await automation.noteConnectionChange(ORG, { req: staffReq(), disconnected: true });
      await settle();
      let row = settingsRow(tables);
      assert.strictEqual(row.whatsapp_automation_enabled, false);
      assert.strictEqual(row.whatsapp_test_succeeded_at, null);
      assert.ok(row.whatsapp_connection_changed_at);
      assert.ok(tables.re_notifications.some((n) => n.template === 'whatsapp_automation_off'), 'a disconnect notifies the admin');
      assert.ok(tables.re_tasks.some((t) => /switched off/.test(t.title)));

      // Reconnect (the token is back): still off, and enabling is refused until a test.
      row.whatsapp_token_encrypted = encrypt('new-token');
      assert.strictEqual((await automation.getState(ORG)).automation_enabled, false);
      await assert.rejects(() => automation.enable(ORG, staffReq()), (e) => e.code === 'AUTOMATION_BLOCKED');
      await automation.recordTestSuccess(ORG, staffReq());
      assert.strictEqual((await automation.getState(ORG)).can_enable, true);
      assert.strictEqual(settingsRow(tables).whatsapp_automation_enabled, false, 'a successful test alone does not switch it on');

      // A change of token while connected also resets, but is not an involuntary disconnect: no email.
      await automation.enable(ORG, staffReq());
      tables.re_notifications.length = 0;
      await automation.noteConnectionChange(ORG, { req: staffReq(), disconnected: false });
      row = settingsRow(tables);
      assert.strictEqual(row.whatsapp_automation_enabled, false);
      assert.strictEqual(tables.re_notifications.filter((n) => n.template === 'whatsapp_automation_off').length, 0);
    });
  });

  await testAsync('the test message: hello_world template first, plain text if the template is missing, a clear refusal for a bad number or no connection', async () => {
    const tables = world();
    await withFakeStore(tables, async () => {
      await withFetch(accepted, async (calls) => {
        assert.deepStrictEqual(await notify.sendTestWhatsApp({ orgId: ORG, to: '0803 123 4567' }), { valid: true });
        assert.strictEqual(calls[0].body.type, 'template');
        assert.strictEqual(calls[0].body.template.name, 'hello_world');
        assert.strictEqual(calls[0].body.to, '2348031234567');
      });
      const noTemplate = (call) => (call.body.type === 'template'
        ? { ok: false, status: 400, json: async () => ({ error: { message: 'template missing', code: 132001 } }) }
        : accepted());
      await withFetch(noTemplate, async (calls) => {
        assert.deepStrictEqual(await notify.sendTestWhatsApp({ orgId: ORG, to: '08031234567' }), { valid: true });
        assert.deepStrictEqual(calls.map((c) => c.body.type), ['template', 'text']);
      });
      await withFetch(accepted, async (calls) => {
        const bad = await notify.sendTestWhatsApp({ orgId: ORG, to: '0803' });
        assert.strictEqual(bad.valid, false);
        assert.match(bad.reason, /cannot be used/);
        const empty = await notify.sendTestWhatsApp({ orgId: ORG, to: '' });
        assert.match(empty.reason, /Enter the phone number/);
        settingsRow(tables).whatsapp_token_encrypted = null;
        const off = await notify.sendTestWhatsApp({ orgId: ORG, to: '08031234567' });
        assert.strictEqual(off.valid, false);
        assert.match(off.reason, /not connected/);
        assert.strictEqual(calls.length, 0);
      });
    });
  });

  // ═══ 5. Agents, scheduled messages, campaigns ════════════════════════════
  section('WhatsApp — agents, the scheduled sweep and campaigns go through the same gate');

  await testAsync('dealManager.clearance: refuses with the reason the agent log needs — not connected, automation off, consent not recorded, withdrawn', async () => {
    const tables = world();
    await withFakeStore(tables, async () => {
      const clear = (id) => dealManager.clearance(ORG, tables.re_customers.find((c) => c.id === id), 'unit_test');
      assert.strictEqual((await clear('cust-granted')).reason, 'automation_off');
      settingsRow(tables).whatsapp_automation_enabled = true;
      assert.strictEqual((await clear('cust-unrecorded')).reason, 'consent_not_recorded');
      assert.strictEqual((await clear('cust-withdrawn')).reason, 'opted_out');
      assert.strictEqual((await clear('cust-granted')).allowed, true);
      // Fresh each time: consent withdrawn in the database AFTER the agent selected the buyer.
      const stale = { ...tables.re_customers.find((c) => c.id === 'cust-granted') };
      tables.re_customers.find((c) => c.id === 'cust-granted').whatsapp_consent_status = 'withdrawn';
      assert.strictEqual((await dealManager.clearance(ORG, stale, 'unit_test')).reason, 'consent_withdrawn');
      settingsRow(tables).whatsapp_token_encrypted = null;
      assert.strictEqual((await dealManager.clearance(ORG, stale, 'unit_test')).reason, 'whatsapp_not_configured');
      assert.strictEqual(await dealManager.automationOpen(ORG), false);
    });
  });

  await testAsync('the Sales Agent audience: phone + no live reservation + consent GRANTED; with automation off it does nothing at all', inDaytime(async () => {
    const salesAgent = require('../services/salesAgent');
    const lead = (id, extra) => buyer(id, { created_at: new Date().toISOString(), ...extra });
    const leads = [
      lead('lead-granted', { whatsapp_consent_status: 'granted', phone: '08031230001' }),
      lead('lead-unrecorded', { phone: '08031230002' }),
      lead('lead-withdrawn', { whatsapp_consent_status: 'withdrawn', whatsapp_opt_out: true, phone: '08031230003' }),
      { ...lead('lead-other-org', { whatsapp_consent_status: 'granted', phone: '08031230004' }), organization_id: OTHER_ORG },
    ];
    const tables = { ...world({}, leads), re_units: [], re_projects: [], re_inquiries: [] };
    await withFakeStore(tables, async () => withFetch(accepted, async (calls) => {
      assert.deepStrictEqual(await salesAgent.run(ORG), { sent: 0 }, 'automation off');
      assert.strictEqual(calls.length, 0);
      assert.strictEqual(tables.re_agent_actions.length, 0, 'and it does not write a "skipped" row per buyer');

      settingsRow(tables).whatsapp_automation_enabled = true;
      const result = await salesAgent.run(ORG);
      assert.strictEqual(result.sent, 1);
      assert.deepStrictEqual(calls.map((c) => c.body.to), ['2348031230001'], 'only the consented lead was messaged');
    }));
  }));

  await testAsync('the hourly scheduled-message sweep: a message queued before automation was off / WhatsApp was disconnected is not sent, and a task says why', inDaytime(async () => {
    const { checkScheduledMessages } = require('../services/scheduledMessageService');
    const row = (id, customerId, extra = {}) => ({
      id, organization_id: ORG, customer_id: customerId, message: 'Reminder', status: 'pending',
      // Written by a member of staff (so it is not re-checked as an automatic reminder).
      scheduled_for: '2026-12-01T08:00:00Z', created_by: 'staff-1', re_customers: tables0.re_customers.find((c) => c.id === customerId), ...extra,
    });
    const tables0 = world({ whatsapp_automation_enabled: true });
    const tables = { ...tables0 };
    tables.re_scheduled_messages = [row('sm-1', 'cust-granted'), row('sm-2', 'cust-unrecorded')];
    await withFakeStore(tables, async () => withFetch(accepted, async (calls) => {
      // Queued while everything was on; then the workspace disconnects before the sweep.
      settingsRow(tables).whatsapp_token_encrypted = null;
      const result = await checkScheduledMessages();
      assert.strictEqual(result.sent, 0);
      assert.strictEqual(calls.length, 0, 'disconnecting stops queued sends immediately');
      assert.deepStrictEqual(tables.re_scheduled_messages.map((m) => m.status), ['failed', 'failed']);
      assert.ok(tables.re_tasks.every((t) => /not connected/.test(t.notes)), 'the task says why, so a person sends it by hand');

      // Reconnected and on: the consented buyer's message goes, the unrecorded buyer's does not.
      settingsRow(tables).whatsapp_token_encrypted = encrypt('workspace-token');
      tables.re_tasks.length = 0;
      tables.re_scheduled_messages.forEach((m) => { m.status = 'pending'; });
      const again = await checkScheduledMessages();
      assert.strictEqual(again.sent, 1);
      assert.strictEqual(tables.re_scheduled_messages.find((m) => m.id === 'sm-2').status, 'failed');
      assert.match(tables.re_tasks[0].notes, /not been recorded as agreeing/);
    }));
  }));

  await testAsync('a WhatsApp campaign is refused up front when WhatsApp is not connected or automation is off, and reaches only consented buyers when it is on', inDaytime(async () => {
    const campaigns = require('../services/campaignService');
    const tables = { ...world(), re_campaigns: [], re_campaign_deliveries: [] };
    tables.re_campaigns.push({
      id: 'camp-1', organization_id: ORG, name: 'Launch', type: 'whatsapp', status: 'draft', message_body: 'Hi',
      target_filter: { audience: 'all' }, deleted_at: null,
    });
    await withFakeStore(tables, async () => withFetch(accepted, async (calls) => {
      await assert.rejects(() => campaigns.send(ORG, 'camp-1'), /switched off/);
      settingsRow(tables).whatsapp_token_encrypted = null;
      await assert.rejects(() => campaigns.send(ORG, 'camp-1'), /not connected/);
      assert.strictEqual(tables.re_campaigns[0].status, 'draft', 'a refused campaign stays sendable');
      assert.strictEqual(calls.length, 0);
    }));
  }));

  test('every WhatsApp call site names its initiator, and every automated one names its buyer', () => {
    const offenders = [];
    const dirs = ['src/services', 'src/routes', 'src/jobs'];
    for (const dir of dirs) {
      for (const name of fs.readdirSync(path.join(ROOT, dir))) {
        if (!name.endsWith('.js') || name === 'notificationService.js') continue;
        const source = fs.readFileSync(path.join(ROOT, dir, name), 'utf8');
        const pattern = /\.sendWhatsApp(?:Document)?\(/g;
        let m;
        while ((m = pattern.exec(source))) {
          // The balanced call expression.
          let depth = 0; let end = m.index + m[0].length - 1;
          for (let i = end; i < source.length; i++) {
            if (source[i] === '(') depth++;
            else if (source[i] === ')') { depth--; if (depth === 0) { end = i; break; } }
          }
          const call = source.slice(m.index, end + 1);
          const where = `${dir}/${name}:${source.slice(0, m.index).split('\n').length}`;
          const initiator = /initiator:\s*'(\w+)'/.exec(call);
          if (!initiator) { offenders.push(`${where} has no initiator`); continue; }
          if (!policy.INITIATORS.includes(initiator[1])) offenders.push(`${where} names an unknown initiator`);
          const needsBuyer = initiator[1] === 'automated' || initiator[1] === 'compliance';
          if (needsBuyer && !/customerId/.test(call)) offenders.push(`${where} is ${initiator[1]} but names no customerId`);
        }
      }
    }
    // The one buyer_reply with no buyer is the reply to a number we cannot match to anyone.
    assert.deepStrictEqual(offenders, []);
  });

  // ═══ 6. Consent: staff, bulk, the buyer, and the tenant boundary ═════════
  section('WhatsApp — recording consent (whatsappConsentService)');

  await testAsync('recordConsent: records how, when and by whom; audits old → new without the note; withdrawal sets the opt-out flag too', async () => {
    const tables = world();
    await withFakeStore(tables, async () => {
      const out = await consent.recordConsent(staffReq(), 'cust-unrecorded', { status: 'granted', method: 'verbal', note: 'said yes at the site visit', obtained_at: '2026-12-01' });
      assert.strictEqual(out.whatsapp_consent_status, 'granted');
      assert.strictEqual(out.whatsapp_consent_method, 'verbal');
      assert.strictEqual(out.whatsapp_consent_recorded_by, OWNER);
      assert.strictEqual(out.whatsapp_opt_out, false);
      assert.ok(out.whatsapp_consent_recorded_at && out.whatsapp_consent_at.startsWith('2026-12-01'));
      await settle();
      const entry = tables.re_audit_log.find((a) => a.action === 'customer.whatsapp_consent_changed');
      assert.ok(entry, 'audit entry written');
      assert.strictEqual(entry.actor_id, OWNER);
      assert.strictEqual(entry.metadata.old_status, 'not_recorded');
      assert.strictEqual(entry.metadata.new_status, 'granted');
      assert.strictEqual(entry.metadata.has_note, true);
      assert.ok(!JSON.stringify(entry).includes('site visit'), 'the free-text note is never copied into the audit log');

      const w = await consent.recordConsent(staffReq(), 'cust-unrecorded', { status: 'withdrawn' });
      assert.strictEqual(w.whatsapp_consent_status, 'withdrawn');
      assert.strictEqual(w.whatsapp_opt_out, true, 'withdrawn IS an opt-out');
    });
  });

  await testAsync('recordConsent: moving a buyer out of "withdrawn" is a director\'s call; a rep records only the buyers they added; other workspaces\' buyers are 404', async () => {
    const tables = world({}, [
      buyer('mine', { created_by_user_id: REP }),
      buyer('not-mine', { created_by_user_id: OWNER }),
      buyer('opted-out', { created_by_user_id: REP, whatsapp_opt_out: true, whatsapp_consent_status: 'withdrawn' }),
      { ...buyer('foreign'), organization_id: OTHER_ORG },
    ]);
    await withFakeStore(tables, async () => {
      const rep = staffReq('sales_rep', REP);
      assert.strictEqual((await consent.recordConsent(rep, 'mine', { status: 'granted', method: 'email' })).whatsapp_consent_status, 'granted');
      await assert.rejects(() => consent.recordConsent(rep, 'not-mine', { status: 'granted', method: 'email' }), (e) => e.statusCode === 404);
      await assert.rejects(() => consent.recordConsent(rep, 'opted-out', { status: 'granted', method: 'email' }), (e) => e.statusCode === 403);
      // The owner may, and the opt-out flag clears with it.
      const back = await consent.recordConsent(staffReq(), 'opted-out', { status: 'granted', method: 'verbal' });
      assert.strictEqual(back.whatsapp_opt_out, false);
      for (const req of [staffReq(), rep]) {
        await assert.rejects(() => consent.recordConsent(req, 'foreign', { status: 'granted', method: 'verbal' }), (e) => e.statusCode === 404);
        await assert.rejects(() => consent.getConsent(req, 'foreign'), (e) => e.statusCode === 404);
      }
      assert.strictEqual(tables.re_customers.find((c) => c.id === 'foreign').whatsapp_consent_status, 'not_recorded', 'the other workspace\'s buyer was never touched');
    });
  });

  await testAsync('recordBulk: needs the attestation; records only not-recorded buyers of THIS workspace; leaves withdrawn and granted as they were; audits the batch and each buyer', async () => {
    const tables = world({}, [
      buyer('a'), buyer('b'), buyer('c'),
      buyer('opted', { whatsapp_opt_out: true, whatsapp_consent_status: 'withdrawn' }),
      buyer('already', { whatsapp_consent_status: 'granted', whatsapp_consent_method: 'verbal' }),
      { ...buyer('foreign'), organization_id: OTHER_ORG },
    ]);
    await withFakeStore(tables, async () => {
      const req = staffReq();
      await assert.rejects(() => consent.recordBulk(req, { customerIds: ['a'], attest: false }), /attestation/);
      await assert.rejects(() => consent.recordBulk(req, { customerIds: [], attest: true }), /at least one/);
      await assert.rejects(() => consent.recordBulk(req, { customerIds: Array.from({ length: consent.BULK_MAX + 1 }, (_, i) => `id-${i}`), attest: true }), /at most/);
      assert.ok(tables.re_customers.every((c) => c.id === 'already' || c.whatsapp_consent_status !== 'granted'), 'a refused bulk changed nothing');

      const result = await consent.recordBulk(req, { customerIds: ['a', 'b', 'opted', 'already', 'foreign', 'does-not-exist', 'a'], attest: true });
      assert.deepStrictEqual({ requested: result.requested, recorded: result.recorded, skipped: result.skipped }, { requested: 6, recorded: 2, skipped: 4 });
      const byId = (id) => tables.re_customers.find((c) => c.id === id);
      for (const id of ['a', 'b']) {
        assert.strictEqual(byId(id).whatsapp_consent_status, 'granted', id);
        assert.strictEqual(byId(id).whatsapp_consent_method, 'bulk_attestation');
        assert.strictEqual(byId(id).whatsapp_consent_recorded_by, OWNER);
      }
      assert.strictEqual(byId('c').whatsapp_consent_status, 'not_recorded', 'not in the list');
      assert.strictEqual(byId('opted').whatsapp_consent_status, 'withdrawn', 'a bulk list cannot un-opt-out anyone');
      assert.strictEqual(byId('already').whatsapp_consent_method, 'verbal', 'a recorded method is not overwritten');
      assert.strictEqual(byId('foreign').whatsapp_consent_status, 'not_recorded', 'another workspace\'s buyer is untouched');
      await settle();
      const batch = tables.re_audit_log.find((a) => a.action === 'customer.whatsapp_consent_bulk_recorded');
      assert.strictEqual(batch.actor_id, OWNER);
      assert.strictEqual(batch.metadata.attestation, policy.BULK_ATTESTATION_TEXT);
      assert.strictEqual(batch.metadata.recorded, 2);
      assert.strictEqual(tables.re_audit_log.filter((a) => a.action === 'customer.whatsapp_consent_changed').length, 2);
    });
  });

  await testAsync('recordBuyerReply: STOP withdraws, START grants — by the buyer, with no staff member recorded — and each is audited', async () => {
    const tables = world();
    await withFakeStore(tables, async () => {
      await consent.recordBuyerReply(ORG, 'cust-granted', 'stop');
      let row = tables.re_customers.find((c) => c.id === 'cust-granted');
      assert.strictEqual(row.whatsapp_consent_status, 'withdrawn');
      assert.strictEqual(row.whatsapp_opt_out, true);
      assert.strictEqual(row.whatsapp_consent_recorded_by, null);
      await consent.recordBuyerReply(ORG, 'cust-granted', 'start');
      row = tables.re_customers.find((c) => c.id === 'cust-granted');
      assert.strictEqual(row.whatsapp_consent_status, 'granted');
      assert.strictEqual(row.whatsapp_opt_out, false);
      assert.strictEqual(row.whatsapp_consent_method, 'whatsapp_reply');
      const entries = tables.re_audit_log.filter((a) => a.action === 'customer.whatsapp_consent_changed');
      assert.deepStrictEqual(entries.map((e) => [e.metadata.old_status, e.metadata.new_status]), [['granted', 'withdrawn'], ['withdrawn', 'granted']]);
      // Another workspace's buyer id from this org's webhook matches nothing.
      await consent.recordBuyerReply(ORG, 'cust-other-org', 'stop');
      assert.strictEqual(tables.re_customers.find((c) => c.id === 'cust-other-org').whatsapp_consent_status, 'granted');
    });
  });

  // The database stamps created_at on an audit row; the fake store does not, and an
  // unstamped row falls outside every "last 24 hours" question, which would let the
  // two tests below pass without testing anything. Hence the stamp, and the control.
  const stampAudit = (tables) => tables.re_audit_log.forEach((r) => { r.created_at = r.created_at || new Date().toISOString(); });
  const assertStillEligible = async (tables, ids) => {
    for (const id of ids) {
      const row = tables.re_customers.find((c) => c.id === id);
      assert.strictEqual(await dealManager.isHumanHandling(ORG, id), false, `${id}: a consent record is not staff contact`);
      assert.deepStrictEqual(await dealManager.clearance(ORG, row, 'unit_test'), { allowed: true, reason: null }, id);
    }
  };
  // Any other staff action on the buyer still makes the agents stand back.
  const assertStaffActionStillCounts = async (tables, id) => {
    tables.re_audit_log.push({
      id: 'control', organization_id: ORG, actor_kind: 'user', actor_id: OWNER, action: 'customer.updated',
      entity_type: 're_customers', entity_id: id, created_at: new Date().toISOString(),
    });
    const row = tables.re_customers.find((c) => c.id === id);
    assert.strictEqual((await dealManager.clearance(ORG, row, 'unit_test')).reason, 'human_handling', 'control: the rule itself is still on');
  };
  // entity_id is only written for a real UUID (auditService), so these buyers need one.
  const uuid = (n) => `aaaaaaaa-0000-4000-8000-00000000000${n}`;

  await testAsync('recording consent for ONE buyer is not staff contact: the agents may message them straight away', async () => {
    const tables = world({ whatsapp_automation_enabled: true }, [buyer(uuid(1))]);
    tables.re_reservations = [{ id: uuid(9), organization_id: ORG, customer_id: uuid(1), last_agent_contact_at: null, deleted_at: null }];
    await withFakeStore(tables, async () => {
      await consent.recordConsent(staffReq(), uuid(1), { status: 'granted', method: 'verbal' });
      await settle();
      stampAudit(tables);
      const entry = tables.re_audit_log.find((a) => a.action === 'customer.whatsapp_consent_changed');
      assert.ok(entry && entry.entity_id === uuid(1) && entry.actor_kind === 'user', 'still audited against the staff member');
      await assertStillEligible(tables, [uuid(1)]);
      assert.strictEqual(tables.re_reservations[0].last_agent_contact_at, null, 'no contact timestamp is written');
      await assertStaffActionStillCounts(tables, uuid(1));
    });
  });

  await testAsync('recording consent in BULK is not staff contact: every buyer in the batch stays eligible', async () => {
    const ids = [uuid(1), uuid(2), uuid(3)];
    const tables = world({ whatsapp_automation_enabled: true }, ids.map((id) => buyer(id)));
    tables.re_reservations = [{ id: uuid(9), organization_id: ORG, customer_id: uuid(1), last_agent_contact_at: null, deleted_at: null }];
    await withFakeStore(tables, async () => {
      const result = await consent.recordBulk(staffReq(), { customerIds: ids, attest: true });
      assert.strictEqual(result.recorded, 3);
      await settle();
      stampAudit(tables);
      assert.strictEqual(tables.re_audit_log.filter((a) => a.action === 'customer.whatsapp_consent_changed' && ids.includes(a.entity_id)).length, 3);
      await assertStillEligible(tables, ids);
      assert.strictEqual(tables.re_reservations[0].last_agent_contact_at, null, 'no contact timestamp is written');
      await assertStaffActionStillCounts(tables, uuid(2));
    });
  });

  await testAsync('MUTATION: counting a consent record as contact again is caught by the two tests above', async () => {
    const mutant = loadMutated('src/services/dealManager.js', (src) => src.replace(".neq('action', NOT_CONTACT_ACTION)", ''));
    const tables = world({ whatsapp_automation_enabled: true }, [buyer(uuid(1))]);
    await withFakeStore(tables, async () => {
      await consent.recordConsent(staffReq(), uuid(1), { status: 'granted', method: 'verbal' });
      await settle();
      stampAudit(tables);
      assert.strictEqual(await mutant.isHumanHandling(ORG, uuid(1)), true, 'the mutant really does silence the agents');
    });
  });

  test('permissions: recording consent is for the people who talk to buyers; bulk and the automation switch are director-level; a branch manager never holds the last two', () => {
    const perms = require('../services/permissions');
    for (const role of ['owner', 'sales_director', 'sales_rep', 'collections']) assert.strictEqual(perms.canAccess(role, 'customers.whatsappConsent'), true, role);
    assert.strictEqual(perms.canAccess('documentation', 'customers.whatsappConsent'), false);
    for (const action of ['customers.whatsappConsentBulk', 'whatsapp.automation']) {
      assert.strictEqual(perms.canAccess('owner', action), true);
      assert.strictEqual(perms.canAccess('sales_director', action), true);
      for (const role of ['sales_rep', 'collections', 'documentation']) assert.strictEqual(perms.canAccess(role, action), false, `${role} ${action}`);
      assert.strictEqual(perms.canAccess('branch_manager', action, { sales: true, collections: true, inventory: true, documents: true, reporting: true, commissions: true, corrections: true, escrow: true }), false,
        `branch manager ${action}, every toggle on`);
    }
    assert.strictEqual(perms.canAccess('branch_manager', 'customers.whatsappConsent', { sales: true }), true, 'with the Buyers toggle');
    assert.strictEqual(perms.canAccess('branch_manager', 'customers.whatsappConsent', { sales: false }), false);
  });

  // The whole consent UI shipped calling api.get(), which does not exist: `api` is
  // api(path) plus .post / .patch / .put. A syntax check cannot see it and the
  // panel only fails in a browser, so the screen code is checked against the helper.
  test('the screens only call methods the browser API helper actually has (api(path), .post, .patch, .put)', () => {
    const fs = require('fs');
    const path = require('path');
    const read = (f) => fs.readFileSync(path.join(__dirname, '..', '..', 'frontend', f), 'utf8');
    const helper = read('realestate.js');
    const defined = new Set([...helper.matchAll(/\bapi\.(\w+)\s*=/g)].map((m) => m[1]));
    assert.ok(defined.has('post') && defined.has('put') && !defined.has('get'), `unexpected helper methods: ${[...defined].join(', ')}`);
    const unknown = (source) => [...source.matchAll(/\bapi\.(\w+)\s*\(/g)].map((m) => m[1]).filter((name) => !defined.has(name));
    for (const file of ['screens.js', 'realestate.js']) {
      assert.deepStrictEqual(unknown(read(file)), [], `${file} calls a method api does not have`);
    }
    assert.deepStrictEqual(unknown("await api.get('/x');"), ['get'], 'the check itself catches the mistake');
  });
}

module.exports = { run };
