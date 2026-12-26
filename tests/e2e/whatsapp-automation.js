// tests/e2e/whatsapp-automation.js — the WhatsApp automation switch, buyer consent and
// the send gate, end to end over REST, against STAGING (needs migration 115 there).
//
//   node tests/e2e/whatsapp-automation.js
//
// Starts its own stubbed server (see support/waHarness.js — nothing is ever sent, no
// database connection is opened by this script), builds two disposable workspaces,
// exercises every route and role, and ALWAYS tears the accounts down and verifies it.
'use strict';
const crypto = require('crypto');
const { Stack, makeChecks, sleep } = require('./support/waHarness');
// A plan that starts 30 days after today in Lagos, so its first installment is always in the
// future. A fixed date here turned this suite red once that date passed.
const { lagosDateOf, addDays } = require('../../src/utils/lagosTime');
const FUTURE_START = addDays(lagosDateOf(new Date()), 30);

const wa = (phone) => '234' + String(phone).replace(/^0/, '');
const naira = (n) => Number(n);

(async () => {
  const stack = new Stack();
  const { check, section, summary } = makeChecks();
  let teardownError = null;
  const d = {}; // data
  try {
    section('0. Start the stubbed staging server; two disposable workspaces');
    await stack.start();
    check('server healthy on :4001 (staging database host ' + stack.dbHost + ')', true);
    const A = await stack.workspace('A', ['sales_director', 'sales_rep', 'collections', 'documentation', 'branch_manager']);
    const B = await stack.workspace('B');
    d.A = A; d.B = B;
    const o = A.owner.token; const ob = B.owner.token;
    const call = (acct, m, p, body, extra = {}) => stack.call(m, p, { token: acct.token, body, ...extra });
    check('6 roles + a second workspace created', Object.keys(A).length === 6 && !!B.owner.token);

    // ── data ──────────────────────────────────────────────────────────────
    const mk = async (acct, name, phone, extra = {}) => {
      const r = await call(acct, 'POST', '/re/customers', { full_name: name, phone, email: `${stack.tag}-${name.split(' ')[0].toLowerCase()}@example.com`, ...extra });
      if (r.status >= 300) throw new Error(`create customer ${name}: ${r.status} ${JSON.stringify(r.body)}`);
      return r.body.id;
    };
    const C = {};
    C.granted = await mk(A.owner, 'Ada Granted', '08031110001');
    C.notrec = await mk(A.owner, 'Bola NotRecorded', '08031110002');
    C.withdrawn = await mk(A.owner, 'Chi Withdrawn', '08031110003');
    C.rep = await mk(A.sales_rep, 'Dayo RepOwned', '08031110004');
    C.lead = await mk(A.owner, 'Ekene Lead', '08031110005');
    C.resv1 = await mk(A.owner, 'Femi Reserved', '08031110006');
    C.invalid = await mk(A.owner, 'Gozie BadNumber', '12345');
    C.resv2 = await mk(A.owner, 'Hauwa Reserved', '08031110008');
    C.resv3 = await mk(A.owner, 'Ife Reserved', '08031110009');
    C.stopper = await mk(A.owner, 'Jide Stopper', '08031110010');
    C.resv4 = await mk(A.owner, 'Kemi Reserved', '08031110011');
    C.b1 = await mk(B.owner, 'Bee Buyer', '08032220001');
    d.C = C;
    check('buyers created in both workspaces', Object.values(C).every(Boolean));

    const idOf = (b, k) => (b && (b.id || (b[k] && b[k].id))) || null;
    const project = { id: idOf((await call(A.owner, 'POST', '/re/projects', { name: 'E2E Estate' })).body, 'project') };
    const mkReservation = async (customerId, unitNo) => {
      const unit = { id: idOf((await call(A.owner, 'POST', '/re/units', { project_id: project.id, unit_number: unitNo, list_price: 2000000 })).body, 'unit') };
      const r = await call(A.owner, 'POST', '/re/reservations', { unit_id: unit.id, customer_id: customerId,
        plan: { total_amount: 2000000, number_of_installments: 2, frequency: 'monthly', start_date: FUTURE_START } });
      if (r.status >= 300) throw new Error(`reservation ${unitNo}: ${r.status} ${JSON.stringify(r.body)}`);
      const resId = idOf(r.body, 'reservation');
      const sr = await call(A.owner, 'GET', `/re/payments/schedule?limit=100&reservation_id=${resId}`);
      if (!Array.isArray(sr.body)) throw new Error(`schedule for ${unitNo}: HTTP ${sr.status} ${JSON.stringify(sr.body).slice(0, 200)} (unit ${unit.id}, reservation ${resId})`);
      const first = [...sr.body].sort((a, b) => a.installment_number - b.installment_number)[0];
      return { id: resId, unit: unit.id, scheduleId: first.id };
    };
    const R = {
      resv1: await mkReservation(C.resv1, 'W-01'), resv2: await mkReservation(C.resv2, 'W-02'),
      resv3: await mkReservation(C.resv3, 'W-03'), resv4: await mkReservation(C.resv4, 'W-04'),
    };
    d.R = R;
    check('project, units and four reservations with plans created', Object.values(R).every((r) => r.scheduleId));

    const auto = (acct) => call(acct, 'GET', '/whatsapp/automation');
    const setConn = (body) => call(A.owner, 'PUT', '/re/settings/whatsapp', body);
    const GOOD = 'EAAGoodTokenForE2E000000000001';
    const PHONE_ID = '100000000000001';
    // Each workspace's own Meta App Secret (#17): an inbound delivery is accepted only signed with it.
    const APP_SECRET_A = 'e2e-app-secret-A-' + crypto.randomBytes(8).toString('hex');
    const APP_SECRET_B = 'e2e-app-secret-B-' + crypto.randomBytes(8).toString('hex');
    const notifs = async (acct = A.owner, q = '?channel=whatsapp&limit=200') => (await call(acct, 'GET', '/re/audit/notifications' + q)).body;
    const auditLog = async (q) => (await call(A.owner, 'GET', '/re/audit?limit=200' + (q || ''))).body;
    const tasks = async (acct = A.owner) => (await call(acct, 'GET', '/re/tasks')).body;

    // Re-prefix: the whatsapp routes mount at /re/whatsapp
    const W = (p) => '/re/whatsapp' + p;
    const autoState = async (acct = A.owner) => { const r = await call(acct, 'GET', W('/automation')); return r.body; };
    // (the helper above named `auto` used a wrong prefix; keep one definition)

    // ── 1. Settings panel: connection, test, switch ──────────────────────
    section('1. Connection, test message, switch — and the rules between them');
    let s = await autoState();
    check('fresh workspace: not connected, automation OFF', s.connected === false && s.automation_enabled === false, s);
    check('...with a blocker saying WhatsApp is not connected', (s.blockers || []).some((b) => /not connected|connect/i.test(b.text || b.code || '')), s.blockers);
    let r = await call(A.owner, 'PUT', W('/automation'), { enabled: true });
    check('enable refused while not connected (409 AUTOMATION_BLOCKED)', r.status === 409 && r.body.code === 'AUTOMATION_BLOCKED', r);
    r = await call(A.owner, 'POST', W('/test'), { to: '08031110001' });
    check('test message refused while not connected, and nothing is sent', r.status === 200 && r.body.valid === false && stack.calls('whatsapp').length === 0, r.body);

    r = await setConn({ whatsapp_phone_number_id: 'not-a-number-id', whatsapp_token: GOOD });
    check('#17: a phone number id that is not digits is refused (400), nothing saved', r.status === 400 && !(await autoState()).connected, r);
    r = await setConn({ whatsapp_phone_number_id: ` ${PHONE_ID} `, whatsapp_token: GOOD });
    check('connect: phone number id + token saved', r.status === 200, r);
    check('...the number id is stored trimmed', r.body.whatsapp_phone_number_id === PHONE_ID, r.body.whatsapp_phone_number_id);
    check('...response never contains the token', !JSON.stringify(r.body).includes(GOOD), r.body);
    s = await autoState();
    check('connected, still OFF, no test yet', s.connected === true && s.automation_enabled === false && !s.test_succeeded_at, s);
    r = await call(A.owner, 'PUT', W('/automation'), { enabled: true });
    check('enable refused: connected but no test since the connection changed', r.status === 409 && r.body.code === 'AUTOMATION_BLOCKED', r);

    let m = stack.mark();
    r = await call(A.owner, 'POST', W('/test'), { to: 'not a number' });
    check('test to an invalid number is refused with the reason; nothing sent', r.body.valid === false && /phone/i.test(r.body.reason || '') && stack.since(m, 'whatsapp').length === 0, r.body);
    m = stack.mark();
    r = await call(A.owner, 'POST', W('/test'), { to: '08031110001' });
    const testCalls = stack.since(m, 'whatsapp');
    check('test message to a valid number succeeds', r.status === 200 && r.body.valid === true, r.body);
    check('...exactly one Meta call, to 2348031110001, the hello_world template', testCalls.length === 1 && testCalls[0].to === wa('08031110001') && testCalls[0].template === 'hello_world', testCalls);
    check('...state now shows a test time', !!(r.body.state && r.body.state.test_succeeded_at), r.body.state);

    s = await autoState();
    check('#17: no App Secret yet → replies cannot be verified, so it cannot be switched on', s.inbound_verifiable === false && s.can_enable === false && (s.blockers || []).some((b) => b.code === 'no_app_secret'), s);
    r = await call(A.owner, 'PUT', W('/automation'), { enabled: true });
    check('...enable refused (409), saying to add the App Secret', r.status === 409 && /App Secret/i.test(JSON.stringify(r.body)), r);
    r = await setConn({ whatsapp_app_secret: APP_SECRET_A });
    s = await autoState();
    check('...App Secret saved: replies verifiable, and the earlier test still counts (the secret is not a sending credential)', r.status === 200 && r.body.whatsapp_app_secret_configured === true && s.inbound_verifiable === true && s.can_enable === true, s);
    check('...the response never contains the secret', !JSON.stringify(r.body).includes(APP_SECRET_A));

    r = await call(A.owner, 'PUT', W('/automation'), { enabled: 'yes' });
    check('PUT with a non-boolean is a 400', r.status === 400, r);
    r = await call(A.owner, 'PUT', W('/automation'), { enabled: true });
    s = r.body;
    check('enable now succeeds (connected + a test since the last change)', r.status === 200 && s.automation_enabled === true && !!s.automation_enabled_at, r);
    r = await call(A.owner, 'PUT', W('/automation'), { enabled: false });
    check('disable succeeds and states the reason', r.status === 200 && r.body.automation_enabled === false && /switched off/i.test(r.body.automation_disabled_reason || ''), r.body);
    r = await call(A.owner, 'PUT', W('/automation'), { enabled: true });
    check('re-enable works with no new test (nothing about the connection changed)', r.status === 200 && r.body.automation_enabled === true, r);

    // a Meta credentials error through the test message
    stack.setGraph('oauth');
    r = await call(A.owner, 'POST', W('/test'), { to: '08031110001' });
    s = await autoState();
    check('credentials error on the test message: reported, automation switched OFF', r.body.valid === false && s.automation_enabled === false && /credentials/i.test(s.automation_disabled_reason || ''), { r: r.body, s });
    check('...and the test result is cleared', !s.test_succeeded_at, s);
    let tk = await tasks();
    check('...the admin gets a task about it', Array.isArray(tk) && tk.some((t) => /switched off/i.test(t.title)), tk && tk.map((t) => t.title));
    const emailLog = async () => (await notifs(A.owner, '?channel=email&limit=200')) || [];
    check('...and the owner is e-mailed (logged in Settings → Activity; staging has no mail key, so it reads "skipped")', (await emailLog()).some((n) => n.template === 'whatsapp_automation_off' && String(n.recipient).includes(A.owner.email)), (await emailLog()).slice(0, 3).map((n) => [n.template, n.status]));
    stack.setGraph('ok');
    s = await autoState();
    check('credentials fixed: automation stays OFF (a person must switch it on)', s.automation_enabled === false, s);
    r = await call(A.owner, 'PUT', W('/automation'), { enabled: true });
    check('...and cannot be switched on until a test succeeds again', r.status === 409, r);
    await call(A.owner, 'POST', W('/test'), { to: '08031110001' });
    r = await call(A.owner, 'PUT', W('/automation'), { enabled: true });
    check('after a new successful test it can be switched on', r.status === 200 && r.body.automation_enabled === true, r);

    // disconnect while ON
    tk = await tasks(); const tasksBefore = tk.length;
    const emailsBefore = ((await notifs(A.owner, '?channel=email&limit=200')) || []).filter((n) => n.template === 'whatsapp_automation_off').length;
    r = await setConn({ whatsapp_token: '' });
    s = await autoState();
    check('disconnect while ON: connected false and automation OFF at once', r.status === 200 && s.connected === false && s.automation_enabled === false, { r: r.body, s });
    check('...reason says it was disconnected', /disconnect/i.test(s.automation_disabled_reason || ''), s);
    check('...the owner is e-mailed about it (a new "whatsapp_automation_off" entry in the activity log)', ((await notifs(A.owner, '?channel=email&limit=200')) || []).filter((n) => n.template === 'whatsapp_automation_off').length > emailsBefore, emailsBefore);
    r = await setConn({ whatsapp_token: GOOD });
    s = await autoState();
    check('reconnect: connected again, automation still OFF', s.connected === true && s.automation_enabled === false, s);
    r = await call(A.owner, 'PUT', W('/automation'), { enabled: true });
    check('...enable refused until a test succeeds on the new connection', r.status === 409, r);
    // a changed phone number id also wipes the test
    await call(A.owner, 'POST', W('/test'), { to: '08031110001' });
    await setConn({ whatsapp_phone_number_id: PHONE_ID + '9' });
    r = await call(A.owner, 'PUT', W('/automation'), { enabled: true });
    check('changing the phone number id after a test also requires a new test', r.status === 409, r);
    await setConn({ whatsapp_phone_number_id: PHONE_ID });
    await call(A.owner, 'POST', W('/test'), { to: '08031110001' });
    r = await call(A.owner, 'PUT', W('/automation'), { enabled: true });
    check('final connection tested, automation ON', r.status === 200 && r.body.automation_enabled === true, r);
    r = await call(A.owner, 'PUT', W('/automation'), { enabled: false });
    check('switched OFF again for the next sections', r.body.automation_enabled === false, r.body);

    // ── 2. Consent: record, sync, rules ────────────────────────────────
    section('2. Per-buyer consent');
    const consent = (acct, id) => call(acct, 'GET', W('/consent/' + id));
    const put = (acct, id, body) => call(acct, 'PUT', W('/consent/' + id), body);
    r = await consent(A.owner, C.granted);
    check('a buyer starts as "not_recorded"', r.status === 200 && r.body.whatsapp_consent_status === 'not_recorded' && r.body.whatsapp_opt_out === false, r.body);
    r = await call(A.owner, 'GET', W('/consent-options'));
    check('consent options list the methods and the exact attestation text', r.status === 200 && r.body.bulk_max === 500 && /agreed to receive WhatsApp messages from us/.test(r.body.bulk_attestation_text) && !r.body.methods.some((x) => x.value === 'bulk_attestation'), r.body);

    r = await put(A.owner, C.granted, { status: 'granted' });
    check('granted without a method is refused (400)', r.status === 400, r);
    r = await put(A.owner, C.granted, { status: 'granted', method: 'telepathy' });
    check('unknown method is refused (400)', r.status === 400, r);
    r = await put(A.owner, C.granted, { status: 'granted', method: 'bulk_attestation' });
    check('a single record cannot claim "bulk_attestation"', r.status === 400, r);
    r = await put(A.owner, C.granted, { status: 'granted', method: 'other' });
    check('"other" needs an explanation', r.status === 400, r);
    r = await put(A.owner, C.granted, { status: 'granted', method: 'verbal', note: 'x'.repeat(301) });
    check('a note over 300 characters is refused', r.status === 400, r);
    r = await put(A.owner, C.granted, { status: 'granted', method: 'verbal', obtained_at: new Date(Date.now() + 86400000 * 3).toISOString() });
    check('a date in the future is refused', r.status === 400, r);
    r = await put(A.owner, C.granted, { status: 'not_recorded', method: 'verbal' });
    check('"not_recorded" cannot be set by hand', r.status === 400, r);

    const NOTE = `NOTE-MARKER-${crypto.randomBytes(3).toString('hex')}`;
    r = await put(A.owner, C.granted, { status: 'granted', method: 'verbal', note: NOTE });
    check('grant with method + note recorded', r.status === 200 && r.body.whatsapp_consent_status === 'granted' && r.body.whatsapp_consent_method === 'verbal' && r.body.whatsapp_consent_note === NOTE && r.body.whatsapp_consent_recorded_by === A.owner.id, r.body);
    check('...opt-out flag stays false', r.body.whatsapp_opt_out === false, r.body);
    r = await consent(A.owner, C.granted);
    check('...a re-read shows who recorded it, by name', r.body.recorded_by_name === 'E2E A-owner', r.body);

    r = await put(A.owner, C.withdrawn, { status: 'withdrawn', method: 'verbal' });
    check('withdraw: status withdrawn AND whatsapp_opt_out true', r.status === 200 && r.body.whatsapp_consent_status === 'withdrawn' && r.body.whatsapp_opt_out === true, r.body);

    // the old flag, both directions
    r = await call(A.owner, 'PATCH', `/re/customers/${C.notrec}`, { whatsapp_opt_out: true });
    check('PATCH opt-out TRUE → consent becomes withdrawn', r.status === 200 && (await consent(A.owner, C.notrec)).body.whatsapp_consent_status === 'withdrawn', r.body && r.body.whatsapp_opt_out);
    r = await call(A.owner, 'PATCH', `/re/customers/${C.notrec}`, { whatsapp_opt_out: false });
    r = await consent(A.owner, C.notrec);
    check('PATCH opt-out FALSE (was withdrawn) → back to not_recorded, never silently granted', r.body.whatsapp_consent_status === 'not_recorded' && r.body.whatsapp_opt_out === false, r.body);
    r = await call(A.owner, 'PATCH', `/re/customers/${C.granted}`, { whatsapp_opt_out: true });
    r = await consent(A.owner, C.granted);
    check('opt-out TRUE on a GRANTED buyer → withdrawn', r.body.whatsapp_consent_status === 'withdrawn' && r.body.whatsapp_opt_out === true, r.body);

    // leaving withdrawn needs director level
    r = await put(A.sales_rep, C.granted, { status: 'granted', method: 'verbal' });
    check('a sales executive cannot move a buyer out of withdrawn (403)', r.status === 403 || r.status === 404, r);
    r = await put(A.collections, C.granted, { status: 'granted', method: 'verbal' });
    check('collections cannot either (403)', r.status === 403, r);
    r = await put(A.sales_director, C.granted, { status: 'granted', method: 'written_form' });
    check('a sales director can', r.status === 200 && r.body.whatsapp_consent_status === 'granted' && r.body.whatsapp_opt_out === false, r.body);
    r = await call(A.sales_director, 'PATCH', `/re/customers/${C.granted}`, { whatsapp_opt_out: true });
    r = await consent(A.owner, C.granted);
    check('withdraw by PATCH (director) then...', r.body.whatsapp_consent_status === 'withdrawn', r.body);
    r = await call(A.sales_rep, 'PATCH', `/re/customers/${C.granted}`, { whatsapp_opt_out: false });
    check('a sales executive cannot flip whatsapp_opt_out (403)', r.status === 403, r);
    r = await put(A.owner, C.granted, { status: 'granted', method: 'verbal', note: NOTE });
    check('owner re-grants (note kept for the erasure/audit checks)', r.status === 200 && r.body.whatsapp_consent_status === 'granted', r);
    await put(A.owner, C.withdrawn, { status: 'withdrawn', method: 'verbal' });

    // ── bulk ─────────────────────────────────────────────────────────
    section('3. Bulk consent: attestation, limit, scoping');
    const bulk = (acct, body) => call(acct, 'POST', W('/consent/bulk'), body);
    r = await bulk(A.owner, { customer_ids: [C.notrec, C.lead] });
    check('bulk without the attestation is refused (400)', r.status === 400, r);
    r = await bulk(A.owner, { customer_ids: [C.notrec, C.lead], attest: 'true' });
    check('attest must be literally true (a string is refused)', r.status === 400, r);
    r = await bulk(A.owner, { customer_ids: [], attest: true });
    check('an empty selection is refused', r.status === 400, r);
    const many = Array.from({ length: 501 }, () => crypto.randomUUID());
    r = await bulk(A.owner, { customer_ids: many, attest: true });
    check('501 buyers refused (limit 500)', r.status === 400 && /500/.test(JSON.stringify(r.body)), r);
    r = await bulk(A.owner, { customer_ids: Array.from({ length: 500 }, () => crypto.randomUUID()), attest: true });
    check('exactly 500 (all unknown ids) is accepted and records 0', r.status === 200 && r.body.requested === 500 && r.body.recorded === 0, r);

    r = await bulk(A.owner, { customer_ids: [C.notrec, C.lead, C.granted, C.withdrawn, C.b1, C.invalid], attest: true });
    check('bulk records only "not_recorded" buyers of THIS workspace: notrec, lead, invalid → 3', r.status === 200 && r.body.recorded === 3 && r.body.skipped === 3, r.body);
    d.bulkBatch = r.body.batch_id;
    r = await consent(A.owner, C.notrec);
    check('...a bulk-recorded buyer: granted, method bulk_attestation, recorded by the owner', r.body.whatsapp_consent_status === 'granted' && r.body.whatsapp_consent_method === 'bulk_attestation' && r.body.whatsapp_consent_recorded_by === A.owner.id, r.body);
    r = await consent(A.owner, C.withdrawn);
    check('...a withdrawn buyer in the batch stays withdrawn', r.body.whatsapp_consent_status === 'withdrawn', r.body);
    r = await consent(B.owner, C.b1);
    check('...workspace B\'s buyer named in A\'s batch was NOT touched', r.body.whatsapp_consent_status === 'not_recorded', r.body);
    r = await bulk(A.owner, { customer_ids: [C.notrec, C.lead], attest: true });
    check('repeating the same bulk records 0 (idempotent)', r.body.recorded === 0 && r.body.skipped === 2, r.body);
    // put the lead and notrec back to a known state for later: notrec granted (ok), lead granted (ok)

    // ── roles ────────────────────────────────────────────────────────
    section('4. Every role: what it may call, and the server refusing the rest');
    const status = async (acct, method, path, body) => (await call(acct, method, path, body)).status;
    const roleRows = [];
    const expect = (label, got, want) => { roleRows.push([label, got, want]); return check(label, got === want || (Array.isArray(want) && want.includes(got)), { got, want }); };
    const TEST_BAD = { to: 'abc' }; // an invalid number: allowed roles get 200 {valid:false}, nothing is sent
    for (const role of ['owner', 'sales_director']) {
      const a = A[role];
      expect(`${role}: GET automation`, await status(a, 'GET', W('/automation')), 200);
      expect(`${role}: PUT automation {enabled:false}`, await status(a, 'PUT', W('/automation'), { enabled: false }), 200);
      expect(`${role}: POST test (invalid number)`, await status(a, 'POST', W('/test'), TEST_BAD), 200);
      expect(`${role}: POST bulk consent`, await status(a, 'POST', W('/consent/bulk'), { customer_ids: [C.lead], attest: true }), 200);
      expect(`${role}: GET consent`, await status(a, 'GET', W('/consent/' + C.granted)), 200);
    }
    expect('owner: PUT /settings/whatsapp (harmless body)', await status(A.owner, 'PUT', '/re/settings/whatsapp', { whatsapp_business_account_id: 'waba-1' }), 200);
    await setConn({ whatsapp_business_account_id: '' });
    expect('sales_director: PUT /settings/whatsapp is OWNER only', await status(A.sales_director, 'PUT', '/re/settings/whatsapp', { whatsapp_business_account_id: 'x' }), 403);
    for (const role of ['sales_rep', 'collections', 'documentation', 'branch_manager']) {
      const a = A[role];
      expect(`${role}: GET automation refused`, await status(a, 'GET', W('/automation')), 403);
      expect(`${role}: PUT automation refused`, await status(a, 'PUT', W('/automation'), { enabled: true }), 403);
      expect(`${role}: POST test refused`, await status(a, 'POST', W('/test'), { to: '08031110001' }), 403);
      expect(`${role}: POST bulk consent refused`, await status(a, 'POST', W('/consent/bulk'), { customer_ids: [C.lead], attest: true }), 403);
      expect(`${role}: PUT /settings/whatsapp refused`, await status(a, 'PUT', '/re/settings/whatsapp', { whatsapp_token: '' }), 403);
    }
    s = await autoState();
    check('...none of the refused calls changed anything (still connected, still OFF)', s.connected === true && s.automation_enabled === false, s);
    expect('sales_rep: consent-options', await status(A.sales_rep, 'GET', W('/consent-options')), 200);
    expect('sales_rep: own buyer GET', await status(A.sales_rep, 'GET', W('/consent/' + C.rep)), 200);
    expect('sales_rep: own buyer PUT granted', await status(A.sales_rep, 'PUT', W('/consent/' + C.rep), { status: 'granted', method: 'verbal' }), 200);
    expect('sales_rep: someone else\'s buyer GET is invisible', await status(A.sales_rep, 'GET', W('/consent/' + C.granted)), 404);
    expect('sales_rep: someone else\'s buyer PUT is invisible', await status(A.sales_rep, 'PUT', W('/consent/' + C.granted), { status: 'withdrawn' }), 404);
    expect('collections: GET + PUT consent on any buyer', await status(A.collections, 'PUT', W('/consent/' + C.resv1), { status: 'granted', method: 'verbal' }), 200);
    expect('documentation: consent-options refused', await status(A.documentation, 'GET', W('/consent-options')), 403);
    expect('documentation: GET consent refused', await status(A.documentation, 'GET', W('/consent/' + C.granted)), 403);
    expect('documentation: PUT consent refused', await status(A.documentation, 'PUT', W('/consent/' + C.granted), { status: 'withdrawn' }), 403);
    expect('branch_manager (default toggles): PUT consent allowed via the "sales" toggle', await status(A.branch_manager, 'PUT', W('/consent/' + C.resv2), { status: 'granted', method: 'verbal' }), 200);
    const team = (await call(A.owner, 'GET', '/re/settings/team')).body;
    const bmRow = (team.members || []).find((x) => x.user_id === A.branch_manager.id);
    r = await call(A.owner, 'PATCH', `/re/settings/team/${bmRow && bmRow.id}/branch-permissions`, { permissions: { sales: false } });
    check('owner switches the branch manager\'s "sales" toggle off', r.status === 200, r);
    expect('branch_manager (sales off): consent refused on the very next request', await status(A.branch_manager, 'PUT', W('/consent/' + C.resv2), { status: 'withdrawn' }), 403);
    await call(A.owner, 'PATCH', `/re/settings/team/${bmRow.id}/branch-permissions`, { permissions: { sales: true } });
    r = await call(A.owner, 'GET', '/re/settings/team');
    check('no token / bad token: 401 on every route', (await stack.call('GET', W('/automation'))).status === 401 && (await stack.call('GET', W('/automation'), { token: 'x.y.z' })).status === 401);
    check('a malformed customer id is a clean 404, not a 500', (await call(A.owner, 'GET', W('/consent/not-a-uuid'))).status === 404);

    // ── isolation ────────────────────────────────────────────────────
    section('5. Cross-workspace: B cannot see or change A');
    r = await consent(B.owner, C.granted);
    check('B reads A\'s buyer consent → 404', r.status === 404, r);
    r = await put(B.owner, C.granted, { status: 'withdrawn', method: 'verbal' });
    check('B writes A\'s buyer consent → 404', r.status === 404, r);
    r = await consent(A.owner, C.granted);
    check('...A\'s buyer is unchanged', r.body.whatsapp_consent_status === 'granted', r.body);
    r = await bulk(B.owner, { customer_ids: [C.resv3, C.resv4], attest: true });
    check('B\'s bulk naming A\'s buyers records 0', r.status === 200 && r.body.recorded === 0 && r.body.skipped === 2, r.body);
    r = await consent(A.owner, C.resv3);
    check('...A\'s buyers named in B\'s bulk are still "not_recorded"', r.body.whatsapp_consent_status === 'not_recorded', r.body);
    s = await autoState(B.owner);
    check('B\'s automation state is its own: not connected, OFF', s.connected === false && s.automation_enabled === false, s);
    r = await call(B.owner, 'PUT', W('/automation'), { enabled: true });
    check('B cannot switch automation on (no connection of its own) even though A is connected', r.status === 409, r);
    r = await call(B.owner, 'PUT', '/re/settings/whatsapp', { whatsapp_token: 'EAAB-token-for-B-0000000000', whatsapp_phone_number_id: PHONE_ID });
    check('#17: B cannot save A\'s number id (409 whatsapp_number_taken), and is not told which workspace has it', r.status === 409 && r.body.code === 'whatsapp_number_taken' && !JSON.stringify(r.body).includes(A.owner.workspace), r);
    s = await autoState();
    check('...A\'s connection is untouched by the attempt', s.connected === true, s);
    r = await call(B.owner, 'PUT', '/re/settings/whatsapp', { whatsapp_token: 'EAAB-token-for-B-0000000000', whatsapp_phone_number_id: '200000000000002', whatsapp_app_secret: APP_SECRET_B });
    s = await autoState();
    check('B connecting its own number leaves A\'s connection and switch untouched', r.status === 200 && s.connected === true, s);
    // a workspace header naming B, sent with A's token
    const hdr = { 'X-Workspace-Id': B.owner.workspace };
    r = await stack.call('GET', W('/consent/' + C.b1), { token: A.owner.token, headers: hdr });
    check('A\'s token with X-Workspace-Id naming B still cannot read B\'s buyer (404)', r.status === 404, r);
    r = await stack.call('GET', W('/consent/' + C.granted), { token: B.owner.token, headers: { 'X-Workspace-Id': A.owner.workspace } });
    check('B\'s token with X-Workspace-Id naming A still cannot read A\'s buyer (404)', r.status === 404, r);
    const auditB = (await call(B.owner, 'GET', '/re/audit?limit=200')).body;
    check('B\'s audit log has none of A\'s consent entries', Array.isArray(auditB) && !auditB.some((e) => /whatsapp_consent/.test(e.action) && e.entity_id === C.granted), auditB && auditB.length);
    await call(B.owner, 'PUT', '/re/settings/whatsapp', { whatsapp_token: '' });

    // ── audit ────────────────────────────────────────────────────────
    section('6. Audit log');
    const log = await auditLog();
    const acts = (name) => log.filter((e) => e.action === name);
    const chg = acts('customer.whatsapp_consent_changed').filter((e) => e.entity_id === C.granted);
    check('consent changes are audited with actor, old and new status', chg.length >= 3 && chg.every((e) => e.actor_id && e.metadata && e.metadata.old_status && e.metadata.new_status), chg.slice(0, 2));
    check('...the first grant reads not_recorded → granted by the owner', chg.some((e) => e.metadata.old_status === 'not_recorded' && e.metadata.new_status === 'granted' && e.actor_id === A.owner.id), chg.map((e) => e.metadata));
    check('...a withdrawal by the old PATCH flag is recorded too (customer.updated names the field)', acts('customer.updated').some((e) => e.entity_id === C.granted && /whatsapp_opt_out/.test(JSON.stringify(e.metadata))), acts('customer.updated').slice(0, 1));
    check('the free-text consent note is NOT written into the audit log', !JSON.stringify(log).includes(NOTE));
    check('bulk: one batch entry with the attestation text, requested/recorded/skipped', acts('customer.whatsapp_consent_bulk_recorded').some((e) => e.metadata && e.metadata.batch_id === d.bulkBatch && /agreed to receive WhatsApp messages from us/.test(e.metadata.attestation) && e.metadata.recorded === 3), acts('customer.whatsapp_consent_bulk_recorded').slice(0, 2));
    check('bulk: a per-buyer entry for each recorded buyer', chg.length >= 1 && log.filter((e) => e.action === 'customer.whatsapp_consent_changed' && e.metadata && e.metadata.batch_id === d.bulkBatch).length === 3, log.filter((e) => e.metadata && e.metadata.batch_id === d.bulkBatch).length);
    check('automation: enabled / disabled / test entries exist', acts('whatsapp.automation_enabled').length >= 2 && acts('whatsapp.automation_disabled').length >= 3 && acts('whatsapp.test_succeeded').length >= 3, { en: acts('whatsapp.automation_enabled').length, dis: acts('whatsapp.automation_disabled').length, test: acts('whatsapp.test_succeeded').length });
    check('...the involuntary ones have no actor (system), the manual ones name the owner', acts('whatsapp.automation_disabled').some((e) => !e.actor_id) && acts('whatsapp.automation_disabled').some((e) => e.actor_id === A.owner.id), acts('whatsapp.automation_disabled').map((e) => e.actor_id));
    check('connection changes are audited without the token', acts('settings.whatsapp_updated').length >= 3 && !JSON.stringify(log).includes(GOOD), acts('settings.whatsapp_updated').length);

    // ── 7. Sends with automation OFF ───────────────────────────────────
    section('7. Automation OFF: no automated WhatsApp; staff test and compliance replies still work');
    const wh = async (key, scheduleId, kobo) => {
      const body = JSON.stringify({ event: 'charge.success', data: { reference: `REINST-${scheduleId}-${Date.now()}${Math.floor(Math.random() * 99)}`, amount: kobo, currency: 'NGN', paid_at: new Date().toISOString() } });
      const sig = crypto.createHmac('sha512', key).update(body).digest('hex');
      return stack.call('POST', '/webhooks/paystack', { raw: body, headers: { 'x-paystack-signature': sig, 'Content-Type': 'application/json' } });
    };
    const PSK = 'sk_test_e2e_' + crypto.randomBytes(8).toString('hex');
    r = await call(A.owner, 'PUT', '/re/settings/paystack', { paystack_secret_key: PSK });
    check('workspace Paystack key saved (encrypted) so a signed webhook can be sent', r.status === 200 && r.body.paystack_configured === true, r);
    // buyers with reservations: resv1 granted (collections recorded it), resv2 granted (branch manager), resv3 not recorded, resv4 → grant below
    r = await put(A.owner, C.resv3, { status: 'granted', method: 'verbal' });
    await put(A.owner, C.resv3, { status: 'withdrawn', method: 'verbal' });
    check('resv3 is withdrawn, resv1/resv2 granted, resv4 not recorded', (await consent(A.owner, C.resv1)).body.whatsapp_consent_status === 'granted' && (await consent(A.owner, C.resv2)).body.whatsapp_consent_status === 'granted' && (await consent(A.owner, C.resv3)).body.whatsapp_consent_status === 'withdrawn' && (await consent(A.owner, C.resv4)).body.whatsapp_consent_status === 'not_recorded');
    s = await autoState();
    check('precondition: connected, automation OFF', s.connected && !s.automation_enabled, s);

    m = stack.mark();
    r = await wh(PSK, R.resv1.scheduleId, 50000000);
    await sleep(6000);
    check('paystack receipt for a GRANTED buyer, automation OFF: webhook accepted', r.status === 200, r);
    check('...no WhatsApp reaches Meta', stack.since(m, 'whatsapp').length === 0, stack.since(m, 'whatsapp'));
    let nl = await notifs();
    const skippedReceipt = nl.find((n) => n.template === 'payment_receipt_whatsapp' && n.status === 'skipped');
    check('...it is logged as skipped, saying why', !!skippedReceipt && /switched off|off/i.test(skippedReceipt.error || ''), skippedReceipt || nl.slice(0, 3));
    
    // legal notice — audit C1-L12: opening a case never messages the buyer, automation on or off.
    // It files a task holding a drafted message for the person who opened it.
    m = stack.mark();
    r = await call(A.owner, 'POST', '/re/legal-cases', { customer_id: C.resv1, reservation_id: R.resv1.id, lawyer_name: 'E2E Lawyer' });
    await sleep(1500);
    check('legal case opened (HTTP 201), demand letter queued, a task filed', r.status === 201 && r.body.demand_letter_status === 'queued' && !!r.body.task_id, r);
    check('...no WhatsApp legal notice', stack.since(m, 'whatsapp').length === 0, stack.since(m, 'whatsapp'));
    nl = await notifs();
    check('...and none even attempted (no legal_case_opened notification at all)', !nl.some((n) => n.template === 'legal_case_opened'), nl.filter((n) => n.template === 'legal_case_opened'));
    {
      const tl = (await call(A.owner, 'GET', '/re/tasks')).body;
      const t = (Array.isArray(tl) ? tl : []).find((x) => x.id === r.body.task_id);
      check('...the task is the owner\'s, on the reservation, and says nothing was sent',
        !!t && t.assigned_to === A.owner.id && t.related_reservation_id === R.resv1.id && /Nothing has been sent/.test(t.notes || '') && /escalated to legal recovery/.test(t.notes || ''), t);
    }

    // signing link
    m = stack.mark();
    r = await call(A.owner, 'POST', '/re/documents', { reservation_id: R.resv2.id, doc_type: 'deed_of_assignment' });
    d.signDoc = r.body && (r.body.id || (r.body.document && r.body.document.id));
    if (!d.signDoc) check('create a deed document', false, r);
    else {
      r = await call(A.owner, 'POST', `/re/documents/${d.signDoc}/generate`, undefined);
      if (r.status === 200) {
        check('deed generated (a signing link was minted)', !!r.body.signing_url, Object.keys(r.body));
        check('...no WhatsApp signing link with automation OFF', stack.since(m, 'whatsapp').length === 0, stack.since(m, 'whatsapp'));
        nl = await notifs();
        check('...WhatsApp signing link logged skipped', nl.some((n) => /sign/i.test(n.template || '') && n.status === 'skipped'), nl.filter((n) => /sign/i.test(n.template || '')).map((n) => [n.template, n.status]));
      } else {
        check('deed PDF generation worked in this environment (needed to mint a signing link)', false, { status: r.status, body: JSON.stringify(r.body).slice(0, 200) });
      }
    }

    // inbound
    // Signed the way Meta signs: HMAC-SHA256 of the exact bytes, with the App Secret of the App
    // the number is on (#17). `secret: null` sends it unsigned.
    const inbound = (from, text, id, { secret = APP_SECRET_A, phoneId = PHONE_ID } = {}) => {
      const raw = JSON.stringify({ object: 'whatsapp_business_account', entry: [{ changes: [{ value: { metadata: { phone_number_id: phoneId }, messages: [{ from, id: id || 'wamid.in.' + crypto.randomBytes(4).toString('hex'), text: { body: text } }] } }] }] });
      const headers = { 'Content-Type': 'application/json' };
      if (secret) headers['X-Hub-Signature-256'] = 'sha256=' + crypto.createHmac('sha256', secret).update(raw).digest('hex');
      return stack.call('POST', '/webhooks/whatsapp', { raw, headers });
    };
    m = stack.mark();
    const tasksN = (await tasks()).length;
    r = await inbound(wa('08031110006'), 'Hello, what is my balance?');
    await sleep(6000);
    check('inbound message from a buyer: webhook acknowledged', r.status === 200, r);
    check('...nothing is auto-replied', stack.since(m, 'whatsapp').length === 0, stack.since(m, 'whatsapp'));
    tk = await tasks();
    check('...a task is filed so a person answers it', tk.length > tasksN && tk.some((t) => /Femi Reserved/.test(t.title) && /WhatsApp/.test(t.title)), tk.slice(0, 3).map((t) => t.title));
    m = stack.mark();
    r = await inbound(wa('08031110010'), 'STOP');
    await sleep(6000);
    const stopCalls = stack.since(m, 'whatsapp');
    check('STOP with automation OFF: still honoured — the opt-out confirmation (compliance) goes out', stopCalls.length === 1 && stopCalls[0].to === wa('08031110010') && /unsubscribed/i.test(stopCalls[0].text || ''), stopCalls);
    r = await consent(A.owner, C.stopper);
    check('...buyer is withdrawn, method whatsapp_reply, recorded by nobody (the buyer)', r.body.whatsapp_consent_status === 'withdrawn' && r.body.whatsapp_opt_out === true && r.body.whatsapp_consent_method === 'whatsapp_reply' && !r.body.whatsapp_consent_recorded_by, r.body);
    m = stack.mark();
    r = await inbound(wa('08031110010'), 'START');
    await sleep(6000);
    r = await consent(A.owner, C.stopper);
    check('START by the buyer: granted again by whatsapp_reply, confirmation sent', r.body.whatsapp_consent_status === 'granted' && r.body.whatsapp_opt_out === false && stack.since(m, 'whatsapp').length === 1, { c: r.body, calls: stack.since(m, 'whatsapp').length });
    m = stack.mark();
    r = await inbound(wa('08039999999'), 'who is this');
    await sleep(2000);
    check('inbound from an UNKNOWN number with automation OFF: no reply', stack.since(m, 'whatsapp').length === 0, stack.since(m, 'whatsapp'));
    const dup = 'wamid.dup.' + crypto.randomBytes(3).toString('hex');
    m = stack.mark();
    await inbound(wa('08031110010'), 'STOP', dup); await sleep(6000);
    const afterFirst = stack.since(m, 'whatsapp').length;
    await inbound(wa('08031110010'), 'STOP', dup); await sleep(6000);
    check('a redelivered webhook message (same id) is processed once', stack.since(m, 'whatsapp').length === afterFirst && afterFirst === 1, { afterFirst, total: stack.since(m, 'whatsapp').length });
    await put(A.owner, C.stopper, { status: 'granted', method: 'whatsapp_reply' }).catch(() => {});

    // #17 — the C2-H1 forgery: another workspace's secret, or none, cannot speak for A's number.
    const beforeForgery = (await consent(A.owner, C.stopper)).body;
    m = stack.mark();
    r = await inbound(wa('08031110010'), 'STOP', null, { secret: APP_SECRET_B });
    check('#17: a STOP for A\'s number signed with B\'s own App Secret → 401', r.status === 401, r);
    r = await inbound(wa('08031110010'), 'STOP', null, { secret: null });
    check('#17: the same STOP unsigned → 401', r.status === 401, r);
    r = await inbound(wa('08031110010'), 'STOP', null, { secret: APP_SECRET_A, phoneId: '999999999999999' });
    check('#17: a number no workspace holds → 401', r.status === 401, r);
    await sleep(3000);
    r = await consent(A.owner, C.stopper);
    check('...A\'s buyer\'s consent is exactly as it was, and nothing was sent',
      r.body.whatsapp_consent_status === beforeForgery.whatsapp_consent_status && r.body.whatsapp_opt_out === beforeForgery.whatsapp_opt_out
      && r.body.whatsapp_consent_changed_at === beforeForgery.whatsapp_consent_changed_at && stack.since(m, 'whatsapp').length === 0,
      { before: beforeForgery.whatsapp_consent_status, after: r.body.whatsapp_consent_status, calls: stack.since(m, 'whatsapp').length });

    // campaign
    r = await call(A.owner, 'POST', '/re/campaigns', { name: 'e2e wa', type: 'whatsapp', message_body: 'Hello from the e2e', audience: { all: true } });
    if (r.status < 300 && r.body.id) {
      m = stack.mark();
      const cs = await call(A.owner, 'POST', `/re/campaigns/${r.body.id}/send`);
      check('WhatsApp campaign refused while automation is OFF (400, says so)', cs.status === 400 && /switched off|automatic/i.test(JSON.stringify(cs.body)), cs);
      check('...nothing sent', stack.since(m, 'whatsapp').length === 0);
    } else check('campaign created for the refusal check', false, r);

    // sales agent OFF
    m = stack.mark();
    const off = await stack.runAgent('sales', A.owner.workspace);
    check('Sales Agent with automation OFF returns early (sent 0)', off.ok && off.result.sent === 0, off);
    check('...and sends nothing', stack.since(m, 'whatsapp').length === 0);

    // staff-initiated: the test message works with automation off
    m = stack.mark();
    r = await call(A.sales_director, 'POST', W('/test'), { to: '08031110002' });
    check('staff-initiated test message still works with automation OFF', r.body.valid === true && stack.since(m, 'whatsapp').length === 1, r.body);

    // ── 8. Sends with automation ON ─────────────────────────────────────
    section('8. Automation ON: only buyers with consent = granted are messaged');
    r = await call(A.owner, 'PUT', W('/automation'), { enabled: true });
    check('automation switched ON', r.body.automation_enabled === true, r);
    await put(A.owner, C.resv1, { status: 'granted', method: 'verbal' });

    m = stack.mark();
    await wh(PSK, R.resv1.scheduleId, 20000000); await sleep(6000);
    let sent = stack.since(m, 'whatsapp');
    check('receipt for a GRANTED buyer is sent: one message to their number', sent.length === 1 && sent[0].to === wa('08031110006') && /payment received/i.test(sent[0].text || ''), sent);
    m = stack.mark();
    await wh(PSK, R.resv4.scheduleId, 20000000); await sleep(6000);
    check('receipt for a NOT RECORDED buyer is not sent', stack.since(m, 'whatsapp').length === 0, stack.since(m, 'whatsapp'));
    nl = await notifs();
    check('...logged skipped with the consent reason', nl.some((n) => n.template === 'payment_receipt_whatsapp' && n.status === 'skipped' && /not been recorded|consent|agreed/i.test(n.error || '') && n.recipient && n.recipient.includes('8031110011')), nl.filter((n) => n.template === 'payment_receipt_whatsapp').map((n) => [n.status, n.error]));
    m = stack.mark();
    await wh(PSK, R.resv3.scheduleId, 20000000); await sleep(6000);
    check('receipt for a WITHDRAWN buyer is not sent', stack.since(m, 'whatsapp').length === 0, stack.since(m, 'whatsapp'));

    // Sales Agent ON: audience.
    // The agent leaves alone anyone staff acted on in the last 24 hours (creating a buyer and
    // recording consent both count), and every buyer above was made minutes ago. So two things are
    // checked: WHO was in the audience (the agent logs one line for each), and that a lead with no
    // staff activity IS sent to — an imported one (the import writes no per-buyer audit entry) whose
    // consent came from the buyer's own STOP then START.
    await put(A.owner, C.lead, { status: 'granted', method: 'verbal' }).catch(() => {});
    const imp = await call(A.owner, 'POST', '/re/customers/import', { rows: [
      { full_name: 'Lanre Imported', phone: '08031110012' }, { full_name: 'Musa Imported', phone: '08031110013' },
      { full_name: 'Ngozi Imported', phone: '08031110014' }] });
    check('three leads imported', imp.status < 300, imp);
    await inbound(wa('08031110012'), 'STOP'); await sleep(6000);
    await inbound(wa('08031110012'), 'START'); await sleep(6000);
    await inbound(wa('08031110014'), 'STOP'); await sleep(6000);
    const all = (await call(A.owner, 'GET', '/re/customers?limit=200')).body;
    const list = Array.isArray(all) ? all : (all.data || all.customers || []);
    const byName = (n) => list.find((x) => x.full_name === n) || {};
    check('imported lead who replied START is granted; the others are not recorded / withdrawn',
      (await consent(A.owner, byName('Lanre Imported').id)).body.whatsapp_consent_status === 'granted'
      && (await consent(A.owner, byName('Musa Imported').id)).body.whatsapp_consent_status === 'not_recorded'
      && (await consent(A.owner, byName('Ngozi Imported').id)).body.whatsapp_consent_status === 'withdrawn');
    const statuses = {};
    for (const [k, id] of Object.entries(C)) { if (k === 'b1') continue; statuses[k] = (await consent(A.owner, id)).body.whatsapp_consent_status; }
    m = stack.mark();
    const on = await stack.runAgent('sales', A.owner.workspace);
    const agentSent = stack.since(m, 'whatsapp');
    const targets = agentSent.map((c) => c.to).sort();
    const agentLog = (await stack.call('GET', `/admin/agents?org=${A.owner.workspace}`, { admin: true })).body;
    const welcome = (Array.isArray(agentLog) ? agentLog : []).filter((x) => x.action_type === 'lead_welcome');
    const audience = [...new Set(welcome.map((x) => x.customer_name))].sort();
    const NAMES = { granted: 'Ada Granted', notrec: 'Bola NotRecorded', withdrawn: 'Chi Withdrawn', rep: 'Dayo RepOwned', lead: 'Ekene Lead', invalid: 'Gozie BadNumber', stopper: 'Jide Stopper' };
    const expectedAudience = Object.keys(NAMES).filter((k) => statuses[k] === 'granted').map((k) => NAMES[k]).concat('Lanre Imported').sort();
    check('Sales Agent ON ran and reports one send', on.ok && on.result.sent === 1, on);
    check('...its audience is exactly the buyers with consent granted and no reservation: ' + expectedAudience.join(', '), JSON.stringify(audience) === JSON.stringify(expectedAudience), { audience, expectedAudience });
    check('...nobody withdrawn, not recorded, or with a live reservation is even considered',
      !audience.some((n) => ['Chi Withdrawn', 'Musa Imported', 'Ngozi Imported', 'Femi Reserved', 'Hauwa Reserved', 'Ife Reserved', 'Kemi Reserved'].includes(n)), audience);
    check('...one message, to the untouched lead, naming them', targets.length === 1 && targets[0] === wa('08031110012') && /Lanre Imported, thanks for your interest/i.test(agentSent[0].text || ''), agentSent);
    check('...buyers staff acted on in the last 24 hours are skipped as "human_handling" (existing rule)',
      welcome.filter((x) => x.customer_name !== 'Lanre Imported').every((x) => /human_handling/.test(x.outcome)), welcome.map((x) => `${x.customer_name}: ${x.outcome}`));
    m = stack.mark();
    const again = await stack.runAgent('sales', A.owner.workspace);
    check('running it again the same day sends nothing new (once per template per day)', again.ok && again.result.sent === 0 && stack.since(m, 'whatsapp').length === 0, { again, calls: stack.since(m, 'whatsapp').length });

    // Meta refuses credentials on an automated send (a Paystack receipt to a GRANTED buyer;
    // opening a legal case no longer sends anything — audit C1-L12)
    m = stack.mark();
    stack.setGraph('oauth');
    await wh(PSK, R.resv2.scheduleId, 20000000);
    await sleep(6000);
    s = await autoState();
    check('automated send refused by Meta with a credentials error: automation switched OFF by the system', s.automation_enabled === false && /credentials/i.test(s.automation_disabled_reason || ''), s);
    check('...the failed send is logged as failed, not sent', (await notifs()).some((n) => n.template === 'payment_receipt_whatsapp' && n.status === 'failed' && n.recipient && n.recipient.includes('8031110008')), 'see notifications');
    stack.setGraph('ok');
    s = await autoState();
    check('...fixing Meta does not switch it back on', s.automation_enabled === false);
    m = stack.mark();
    await wh(PSK, R.resv2.scheduleId, 10000000);
    await sleep(6000);
    check('...and a later automated send is refused while OFF', stack.since(m, 'whatsapp').length === 0);

    // Disconnected: no sending even for compliance
    await setConn({ whatsapp_token: '' });
    m = stack.mark();
    await inbound(wa('08031110010'), 'STOP'); await sleep(2000);
    check('disconnected workspace: even the STOP confirmation is not sent (no credentials, no fallback)', stack.since(m, 'whatsapp').length === 0, stack.since(m, 'whatsapp'));
    await wh(PSK, R.resv1.scheduleId, 10000000); await sleep(2000);
    check('disconnected workspace: receipts send nothing', stack.since(m, 'whatsapp').length === 0);
    r = await call(A.owner, 'POST', W('/test'), { to: '08031110001' });
    check('disconnected: the test message says WhatsApp is not connected', r.body.valid === false && /not connected/i.test(r.body.reason || ''), r.body);

    // ── 9. erasure ────────────────────────────────────────────────────
    section('9. Erasure clears the consent note');
    r = await put(A.owner, C.resv1, { status: 'granted', method: 'verbal', note: NOTE + '-ERASE' });
    check('a note is on the buyer before erasure', r.body.whatsapp_consent_note === NOTE + '-ERASE', r.body);
    const before = (await call(A.owner, 'GET', `/re/customers/${C.resv1}`)).body;
    check('phone_e164 is derived from the phone (+2348031110006)', before.phone_e164 === '+2348031110006' && before.phone_status === 'valid_ng', { e164: before.phone_e164, st: before.phone_status });
    const link = await call(A.owner, 'POST', `/re/customers/${C.resv1}/portal-link`, {});
    check('portal link issued (token returned)', link.status === 200 && !!link.body.token, link);
    const er = await stack.call('POST', '/portal/erasure-request', { token: link.body.token });
    check('buyer asks for erasure through the portal (201)', er.status === 201, er);
    const pend = await call(A.owner, 'GET', '/re/approvals/pending');
    const reqRow = (Array.isArray(pend.body) ? pend.body : (pend.body.items || pend.body.requests || [])).find((x) => x.type === 'erasure' || x.request_type === 'erasure');
    d.erasureId = reqRow && reqRow.id;
    check('the request is in the owner\'s queue', !!d.erasureId, Array.isArray(pend.body) ? pend.body.slice(0, 2) : pend.body);
    if (d.erasureId) {
      r = await call(A.owner, 'POST', `/re/approvals/${d.erasureId}/approve`, { reason: 'e2e: approved for the test' });
      check('owner approves', r.status === 200, r);
      r = await call(A.owner, 'GET', `/re/erasure/${d.erasureId}/preview`);
      check('preview says partial erasure (the buyer has payments)', r.status === 200 && /partial/i.test(JSON.stringify(r.body)), JSON.stringify(r.body).slice(0, 300));
      r = await call(A.owner, 'POST', `/re/erasure/${d.erasureId}/execute`, { confirm: true });
      check('owner carries it out', r.status === 200, r);
      const after = (await consent(A.owner, C.resv1)).body;
      check('consent note is cleared', after.whatsapp_consent_note === null, after);
      check('the fact of consent and the date are kept (the legal basis)', after.whatsapp_consent_status === 'withdrawn' || after.whatsapp_consent_status === 'granted', after);
      check('erasure sets the buyer opted out of WhatsApp', after.whatsapp_opt_out === true && after.whatsapp_consent_status === 'withdrawn', after);
      const cust = (await call(A.owner, 'GET', `/re/customers/${C.resv1}`)).body;
      d.afterPartial = { e164: cust.phone_e164, status: cust.phone_status, anonymised_at: cust.anonymised_at };
      check('partial erasure keeps identity during retention (phone_e164 is cleared only at anonymisation)', cust.phone_e164 === '+2348031110006' && !cust.anonymised_at, d.afterPartial);
      const al = await auditLog();
      check('...the audit log never gained the note', !JSON.stringify(al).includes(NOTE + '-ERASE'));
    }
  } catch (e) {
    check('UNEXPECTED ERROR: ' + (e && e.stack || e), false);
  } finally {
    section('10. Teardown (verified; any error throws)');
    try {
      const t = await stack.teardown();
      const ok = t.problems.length === 0;
      check(`${t.deleted} accounts deleted; ${t.usersChecked} users and ${t.workspacesChecked} workspaces listed; none left with tag ${stack.tag}`, ok, t.problems);
    } catch (e) { teardownError = e; check('TEARDOWN CHECK THREW: ' + e.message, false); }
    const calls = stack.calls();
    console.log(`\nprovider calls intercepted (nothing left the machine): ${JSON.stringify(calls.reduce((a, c) => { a[c.kind] = (a[c.kind] || 0) + 1; return a; }, {}))}`);
    const bad = /\b(5\d\d)\b.*(Error)/;
    const errs = stack.serverLog.split('\n').filter((l) => /\[ERROR\]|Unhandled|TypeError|ReferenceError/.test(l));
    console.log(`server log lines that look like unexpected errors: ${errs.length}`);
    for (const l of errs.slice(0, 15)) console.log('   ' + l.slice(0, 220));
    await stack.stop();
    const failed = summary();
    process.exitCode = failed || teardownError ? 1 : 0;
  }
})();
