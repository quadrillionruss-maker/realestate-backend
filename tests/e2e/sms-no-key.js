// tests/e2e/sms-no-key.js — #19 (audit C2-H2): SMS is sent only on a workspace's OWN Termii
// key. End to end over REST, against STAGING.
//
//   node tests/e2e/sms-no-key.js
//
// The server is started WITH a platform TERMII_API_KEY / TERMII_SENDER_ID in its environment
// (fake values, this process only), which before #19 every workspace without its own key
// sent on. A workspace with no key then exercises every SMS path the product has:
//   1. the payment-recorded text to the buyer (paymentEvents)
//   2. the due-date reminder (the 07:00 job's overdueAlerts.remindUpcoming, run in the
//      server's own process through the harness trigger)
//   3. an SMS campaign: create, and the channel list the form reads
// and every one must refuse with nothing reaching Termii. Then the workspace saves its own
// key without a sender ID (still refused), then with one (the reminder goes out on ITS
// key and sender, never the platform's).
//
// Nothing leaves the machine (support/stubProviders.js); no database connection is opened
// by this script; the account is torn down and the teardown verified.
'use strict';
const { Stack, makeChecks } = require('./support/waHarness');
const { lagosDateOf, addDays } = require('../../src/utils/lagosTime');

const NEEDS_KEY = 'Add your Termii key in Settings to send SMS';
const NEEDS_SENDER = 'Add your Termii sender ID in Settings to send SMS';
const PLATFORM_KEY = 'TLplatformfakekeyPLAT';   // ends in PLAT; never a real key
const OWN_KEY = 'TLworkspacefakekeyOWN1';       // ends in OWN1

(async () => {
  const stack = new Stack();
  const { check, section, summary } = makeChecks();
  let teardownError = null;
  try {
    section('0. A staging server that still HAS a platform Termii key in its environment');
    await stack.start({ extraEnv: { TERMII_API_KEY: PLATFORM_KEY, TERMII_SENDER_ID: 'Archta' } });
    check('server healthy on :4001 (staging database host ' + stack.dbHost + ')', true);
    const W = await stack.workspace('sms');
    const owner = W.owner;
    const orgId = owner.workspace;
    const call = (m, p, body) => stack.call(m, p, { token: owner.token, body });
    check('a workspace with no Termii key of its own', !!orgId);

    // Reminders switched on, so the reminder path is live rather than "reminders are off".
    const st = await call('PUT', '/re/settings', { notify_payment_reminders: true, company_name: `E2E ${stack.tag}` });
    check('payment reminders switched on', st.status === 200, st.body);

    // A buyer whose first installment is due in exactly three days (the reminder window).
    const start = addDays(lagosDateOf(new Date()), 3);
    const proj = await call('POST', '/re/projects', { name: `${stack.tag} Estate`, location: 'Lekki', total_units: 1 });
    const units = await call('POST', '/re/units/bulk', { project_id: proj.body.id, units: [{ unit_number: 'S1', unit_type: 'flat', list_price: 12_000_000 }] });
    const buyer = await call('POST', '/re/customers', { full_name: 'Sms Buyer', phone: '08031234567', email: `${stack.tag}-buyer@example.com` });
    const resv = await call('POST', '/re/reservations', {
      unit_id: units.body[0].id, customer_id: buyer.body.id,
      plan: { total_amount: 12_000_000, number_of_installments: 12, frequency: 'monthly', start_date: start },
    });
    const schedule = resv.body?.plan?.schedule || [];
    check('reservation with a 12-installment plan, the first due in three days',
      resv.status === 201 && schedule.length === 12 && schedule[0].due_date === start, { status: resv.status, first: schedule[0] && schedule[0].due_date, start });

    const mark = stack.mark();

    section('1. Payment recorded → the buyer text is refused');
    const pay = await call('POST', `/re/payments/${schedule[1].id}/record`, { amount: 500_000, method: 'bank_transfer', reference: `${stack.tag}-P1` });
    check('payment recorded (201)', pay.status === 201, pay.body);
    check('...the response says the text was skipped', pay.body?.effects?.buyer_sms === 'skipped', pay.body?.effects);

    section('2. The 07:00 due-date reminder → refused');
    const rem = await stack.runAgent('reminders', orgId);
    check('reminder job ran in the server process', rem.ok, rem.error);
    check('...one buyer was due in three days, and nothing was sent', rem.result?.upcoming === 1 && rem.result?.sent === 0, rem.result);

    section('3. SMS campaigns → refused, and the form is told');
    const ch = await call('GET', '/re/campaigns/channels');
    check('GET /campaigns/channels: SMS not available, with the sentence to show', ch.status === 200 && ch.body?.sms?.available === false && ch.body.sms.reason === NEEDS_KEY, ch.body);
    check('...and the recipient cap', Number.isInteger(ch.body?.max_recipients) && ch.body.max_recipients > 0, ch.body);
    const cmp = await call('POST', '/re/campaigns', { name: 'SMS blast', type: 'sms', message_body: 'Hello', target_filter: { audience: 'all' } });
    check('creating an SMS campaign → 400 SMS_NOT_CONFIGURED with the sentence', cmp.status === 400 && cmp.body?.code === 'SMS_NOT_CONFIGURED' && cmp.body?.error === NEEDS_KEY, cmp);
    const list = await call('GET', '/re/campaigns');
    check('...and no campaign was saved', list.status === 200 && Array.isArray(list.body) && list.body.length === 0, list.body);

    section('4. What the log and the provider saw');
    const log = await call('GET', '/re/audit/notifications?channel=sms');
    const rows = Array.isArray(log.body) ? log.body : [];
    check('two SMS attempts logged (payment text, reminder)', log.status === 200 && rows.length === 2, rows.map((r) => r.template));
    check('...both skipped with "Add your Termii key in Settings to send SMS"', rows.length > 0 && rows.every((r) => r.status === 'skipped' && r.error === NEEDS_KEY), rows.map((r) => [r.template, r.status, r.error]));
    check('...the templates are the payment text and the due-date reminder',
      rows.map((r) => r.template).sort().join(',') === 'payment_receipt_sms,reminder_before_due', rows.map((r) => r.template));
    check('NOTHING reached Termii — the platform key in the environment was not used', stack.since(mark, 'sms').length === 0, stack.since(mark, 'sms'));

    section('5. Its own key without a sender ID → still refused');
    const k1 = await call('PUT', '/re/settings/termii', { termii_api_key: OWN_KEY });
    check('key saved', k1.status === 200 && k1.body?.termii_configured === true, k1.body);
    const ch2 = await call('GET', '/re/campaigns/channels');
    check('SMS still not available: "Add your Termii sender ID in Settings to send SMS"', ch2.body?.sms?.available === false && ch2.body.sms.reason === NEEDS_SENDER, ch2.body);
    const rem2 = await stack.runAgent('reminders', orgId);
    check('reminder: nothing sent', rem2.ok && rem2.result?.sent === 0, rem2);
    check('...nothing reached Termii', stack.since(mark, 'sms').length === 0, stack.since(mark, 'sms'));

    section('6. Its own key and sender ID → it sends, on ITS account');
    const k2 = await call('PUT', '/re/settings/termii', { termii_sender_id: 'OwnSender' });
    check('sender ID saved', k2.status === 200 && k2.body?.termii_sender_id === 'OwnSender', k2.body);
    const ch3 = await call('GET', '/re/campaigns/channels');
    check('SMS available', ch3.body?.sms?.available === true, ch3.body);
    const rem3 = await stack.runAgent('reminders', orgId);
    check('reminder sent once', rem3.ok && rem3.result?.sent === 1, rem3);
    const sms = stack.since(mark, 'sms');
    check('...one text reached the (stubbed) Termii', sms.length === 1, sms);
    check('...from the workspace\'s own sender ID and key, never the platform\'s',
      sms.length === 1 && sms[0].from === 'OwnSender' && sms[0].key_last4 === 'OWN1', sms.map((c) => ({ from: c.from, key_last4: c.key_last4 })));
    const cmp2 = await call('POST', '/re/campaigns', { name: 'SMS ok', type: 'sms', message_body: 'Hello', target_filter: { audience: 'all' } });
    check('an SMS campaign can now be created (201)', cmp2.status === 201, cmp2.body);
  } catch (e) {
    check('UNEXPECTED ERROR: ' + (e && e.stack || e), false);
  } finally {
    section('7. Teardown (verified; any error throws)');
    try {
      const t = await stack.teardown();
      check(`${t.deleted} account(s) deleted; ${t.usersChecked} users and ${t.workspacesChecked} workspaces listed; none left with tag ${stack.tag}`, t.problems.length === 0, t.problems);
    } catch (e) { teardownError = e; check('TEARDOWN CHECK THREW: ' + e.message, false); }
    const calls = stack.calls();
    console.log(`\nprovider calls intercepted (nothing left the machine): ${JSON.stringify(calls.reduce((a, c) => { a[c.kind] = (a[c.kind] || 0) + 1; return a; }, {}))}`);
    const errs = stack.serverLog.split('\n').filter((l) => /\[ERROR\]|Unhandled|TypeError|ReferenceError/.test(l));
    console.log(`server log lines that look like unexpected errors: ${errs.length}`);
    for (const l of errs.slice(0, 15)) console.log('   ' + l.slice(0, 220));
    await stack.stop();
    const failed = summary();
    process.exitCode = failed || teardownError ? 1 : 0;
  }
})();
