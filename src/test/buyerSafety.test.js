// buyerSafety.test.js — five things that must never happen to a buyer.
//
//     node src/test/buyerSafety.test.js
//
//   1. a name, phone number or email address reaching OpenAI, or anything at all reaching
//      it while the workspace has AI switched off;
//   2. "I cannot pay by Friday" (or any doubtful reply) recorded as a promise;
//   3. a queued reminder going out after it has stopped being true;
//   4. a "can't pay" reply raising the buyer's stage;
//   5. a deed of assignment or power of attorney being generated or sent for signature.
//
// Offline: the in-memory database (support/fakeStore.js). OpenAI, SMS and WhatsApp are
// stubbed; nothing leaves the machine.
require('./support/testEnv').apply();
process.env.SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || 'test-service-role';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-that-is-long-enough-to-use-here';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const express = require('express');
const { withFakeStore } = require('./support/fakeStore');
const env = require('../config/env');
const { supabaseAdmin, supabaseRaw } = require('../middleware/orgContext');
const { lagosToday } = require('../services/overdueService');

const ORG = '11111111-1111-4111-8111-111111111111';
const EMEKA = 'aaaaaaaa-0000-4000-8000-000000000001';
const ADA = 'aaaaaaaa-0000-4000-8000-000000000002';
const RES = 'bbbbbbbb-0000-4000-8000-000000000001';
const ROW = 'cccccccc-0000-4000-8000-000000000001';
const PROJECT = 'dddddddd-0000-4000-8000-000000000001';
const DOC = 'eeeeeeee-0000-4000-8000-000000000001';

let passed = 0;
let failed = 0;
async function test(name, fn) {
  const { warn, log, error } = console;
  const noise = [];
  console.warn = console.log = console.error = (...args) => noise.push(args.join(' '));
  try {
    await fn();
    console.log = log; passed += 1; log(`  ok   ${name}`);
  } catch (err) {
    failed += 1; log(`  FAIL ${name}\n       ${String(err.message).split('\n').join('\n       ')}`);
    if (noise.length) log(`       log: ${noise.slice(-4).join(' | ').slice(0, 600)}`);
  } finally {
    console.warn = warn; console.log = log; console.error = error;
  }
}
const section = (title) => console.log(`\n${title}`);

const daysFrom = (date, n) => new Date(Date.parse(`${date}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const TODAY = lagosToday();

const emeka = (extra = {}) => ({
  id: EMEKA, organization_id: ORG, full_name: 'Chukwuemeka Okafor', phone: '08031234567',
  email: 'emeka.okafor@example.com', whatsapp_opt_out: false, erasure_partial_at: null, anonymised_at: null,
  deleted_at: null, portal_token_version: 0, ...extra,
});
const ada = { id: ADA, organization_id: ORG, full_name: 'Adaeze Nwosu', phone: '+234 806 555 0199', email: 'ada@nwosu.example', deleted_at: null };

// Everything that identifies a seeded person, in the ways it may be written.
const PRIVATE = [/chukwuemeka/i, /okafor/i, /adaeze/i, /nwosu/i, /0803\s?123\s?4567/, /234\s?803\s?123\s?4567/, /806\s?555\s?0199/,
  /emeka\.okafor/i, /@example\.com/i, /ada@/i, /tunde/i];
const assertNothingPrivate = (text, where) => {
  for (const pattern of PRIVATE) assert.ok(!pattern.test(text), `${where} sent ${pattern} to the model: …${(text.match(new RegExp(`.{0,60}(${pattern.source}).{0,30}`, 'i')) || [''])[0]}…`);
};

// OpenAI is stubbed: every request is kept, and `answer` is what the "model" says back.
async function withModel(answer, fn) {
  const sent = [];
  const realFetch = global.fetch;
  const realKey = env.openai.apiKey;
  const ownRpc = Object.getOwnPropertyDescriptor(supabaseAdmin, 'rpc');
  env.openai.apiKey = 'sk-test-not-real';
  supabaseAdmin.rpc = async () => ({ data: 1, error: null });
  global.fetch = async (url, options) => {
    if (!String(url).includes('api.openai.com')) return new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } });
    sent.push(String(options.body));
    return new Response(JSON.stringify({ choices: [{ message: { content: answer } }] }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try { return await fn(sent); } finally {
    global.fetch = realFetch;
    env.openai.apiKey = realKey;
    if (ownRpc) Object.defineProperty(supabaseAdmin, 'rpc', ownRpc); else delete supabaseAdmin.rpc;
  }
}

const NOTE = 'Spoke to Emeka Okafor’s husband on 0803 123 4567; email emeka.okafor@example.com. Mrs Nwosu (+234 806 555 0199) also called.';

function aiWorld(aiEnabled = true) {
  const yesterday = `${daysFrom(TODAY, -1)}T12:00:00.000Z`;
  const reservation = {
    id: RES, status: 'reserved', escalation_stage: 'reminder', property_type: 'off_plan', organization_id: ORG, customer_id: EMEKA,
    re_customers: emeka(), re_units: { unit_number: '4', re_projects: { name: 'Palm Court' } },
  };
  return {
    re_org_settings: [{ organization_id: ORG, ai_enabled: aiEnabled, company_name: 'Dev Co' }],
    re_customers: [emeka(), ada],
    re_projects: [{ id: PROJECT, organization_id: ORG, name: 'Palm Court' }],
    re_reservations: [{ ...reservation, re_installment_plans: [{ status: 'active', re_installment_schedule: [{ id: ROW, due_date: daysFrom(TODAY, -10), amount_due: 500000, status: 'overdue' }] }] }],
    re_installment_schedule: [{
      id: ROW, organization_id: ORG, due_date: daysFrom(TODAY, -10), amount_due: 500000, status: 'overdue',
      re_installment_plans: { id: 'plan-1', reservation_id: RES, status: 'active', re_reservations: reservation },
    }],
    re_payments: [],
    re_payment_promises: [{
      id: 'pr-1', organization_id: ORG, customer_id: EMEKA, schedule_id: ROW, status: 'broken', promised_date: daysFrom(TODAY, -3),
      spoke_to: 'Tunde (husband)', notes: NOTE, re_customers: emeka(),
      re_installment_schedule: { re_installment_plans: { re_reservations: reservation } },
    }],
    re_activities: [{ id: 'act-1', organization_id: ORG, activity_type: 'call', notes: NOTE, outcome: 'Okafor asked for time', created_at: yesterday, deleted_at: null, re_customers: emeka() }],
    re_project_events: [
      { id: 'ev-1', organization_id: ORG, project_id: PROJECT, event_type: 'milestone_completed', event_data: { milestone_name: 'Roofing requested by Mr Okafor 08031234567' }, created_at: yesterday },
      { id: 'ev-2', organization_id: ORG, project_id: PROJECT, event_type: 'payment_received', event_data: { customer_id: EMEKA, customer_name: 'Chukwuemeka Okafor', amount: 1000 }, created_at: yesterday },
    ],
  };
}

const BRIEF_ANSWER = JSON.stringify({
  summary: 'BUYER_1 is behind.',
  risks: [{ customer_ref: 'BUYER_1', reason: 'BUYER_1 missed a payment', severity: 'high' }],
  follow_ups: [{ customer_ref: 'BUYER_1', reservation_id: RES, channel: 'whatsapp', whatsapp_draft: 'Dear BUYER_1, a reminder.', email_subject: 'BUYER_1', email_draft: 'Dear BUYER_1' }],
  recommendations: [],
});

// Each feature that sends workspace words to the model, as its caller would use it.
const CALLERS = {
  'the daily brief': { answer: BRIEF_ANSWER, run: () => require('../services/aiBrief').generateDailyBrief(ORG) },
  'the assistant (question, earlier turns, records)': {
    answer: 'BUYER_1 owes the most.',
    run: () => require('../services/aiAssistantService').askAssistant(ORG, 'user-1',
      'Why has Chukwuemeka Okafor not paid? His number is 08031234567 and his email emeka.okafor@example.com',
      [{ role: 'user', content: 'What about Mrs Adaeze Nwosu?' }, { role: 'assistant', content: 'Chukwuemeka Okafor is overdue.' }]),
  },
  'the project summary': { answer: 'The project is moving. BUYER_1 paid.', run: () => require('../services/projectSummaryService').generateSummary(ORG, PROJECT) },
  'the reading of a buyer message': { answer: 'frustrated', run: () => require('../services/sentimentService').classifyAndCache(`This is Chukwuemeka Okafor (${NOTE})`, { orgId: ORG }) },
  'the WhatsApp intent reading': { answer: 'speak_to_agent', run: () => require('../services/whatsappBotService').classifyIntent(`Okafor here, ${NOTE}`, { orgId: ORG }) },
};

async function aiTests() {
  section('1. Nothing that identifies a buyer reaches OpenAI, and nothing at all while AI is off');
  const { createVault } = require('../services/aiPrivacy');

  await test('names, parts of names, phones and emails become codes, and are put back', () => {
    const vault = createVault({ buyers: [emeka(), ada, { id: 'x', full_name: 'Chief Bola Okafor', phone: null }] });
    const out = vault.scrub(`Chukwuemeka Okafor and OKAFOR's wife; Adaeze rang from 0806-555-0199. Write to a.b@mail.example or 07012345678.`);
    assertNothingPrivate(out, 'the vault');
    assert.ok(/BUYER_\d/.test(out) && /NAME_\d/.test(out) && /PHONE_\d/.test(out) && /EMAIL_\d/.test(out), out);
    assert.ok(/Chukwuemeka Okafor/.test(vault.restore(out)) && /a\.b@mail\.example/.test(vault.restore(out)), vault.restore(out));
  });

  await test('ids, dates, amounts and project names are left alone', () => {
    const vault = createVault({ buyers: [{ id: 'x', full_name: 'Grace Palm', phone: '08031234567' }], keep: ['Palm Court'] });
    const text = `Palm Court ${EMEKA} due 2027-01-08T09:00:00Z, ₦8,031,234,567 with grace`;
    assert.strictEqual(vault.scrub(text), text);
  });

  for (const [name, caller] of Object.entries(CALLERS)) {
    await test(`${name}: what is sent holds no name, phone or email`, () => withFakeStore(aiWorld(true), () => withModel(caller.answer, async (sent) => {
      await caller.run();
      assert.ok(sent.length >= 1, 'the model was called');
      sent.forEach((body) => assertNothingPrivate(body, name));
    })));

    await test(`${name}: with AI off, nothing is sent`, () => withFakeStore(aiWorld(false), () => withModel(caller.answer, async (sent) => {
      await caller.run();
      assert.strictEqual(sent.length, 0);
    })));
  }

  await test('the names come back in the brief and the assistant’s answer', () => withFakeStore(aiWorld(true), () => withModel(BRIEF_ANSWER, async () => {
    const brief = await CALLERS['the daily brief'].run();
    assert.match(brief.follow_ups[0].whatsapp_draft, /Dear Chukwuemeka Okafor/);
    assert.strictEqual(brief.follow_ups[0].overdue_amount, 500000, 'what the draft was written about is kept');
    const answer = await CALLERS['the assistant (question, earlier turns, records)'].run();
    assert.ok(!/BUYER_\d/.test(answer.answer), answer.answer);
  })));

  await test('a workspace that has never chosen is off, and a failed read is off', async () => {
    const aiSettings = require('../services/aiSettings');
    await withFakeStore({ re_org_settings: [] }, async () => assert.strictEqual(await aiSettings.isEnabled(ORG), false));
    await withFakeStore({ re_org_settings: [{ organization_id: ORG }] }, async () => assert.strictEqual(await aiSettings.isEnabled(ORG), false));
    const original = supabaseRaw.from;
    supabaseRaw.from = () => { throw new Error('database down'); };
    try { assert.strictEqual(await aiSettings.isEnabled(ORG), false); } finally { supabaseRaw.from = original; }
    await withFakeStore({ re_org_settings: [] }, async () => { await aiSettings.setEnabled(ORG, true); assert.strictEqual(await aiSettings.isEnabled(ORG), true); });
  });
}

// ── 2 and 4: replies ────────────────────────────────────────────────────────
const NOT_PROMISES = [
  // negatives
  'I cannot pay by Friday', "I can't pay on Friday", 'I will not pay on Friday', "I won't pay tomorrow", 'I will not be able to pay by month end',
  'I am not paying on Friday', 'No I will pay nothing Friday', 'I never pay, I go pay Friday',
  // questions
  'Can I pay on Friday?', 'can i pay next week', 'Will you accept if I pay Monday', 'When do I pay?', 'Should I pay on Friday', 'I will pay on Friday?',
  // conditions and hedges
  'I will pay on Friday if my salary comes', 'If my salary comes I will pay Friday', 'I will pay once I get alert', 'I will pay when salary enter on Monday',
  'I will pay after my client pays me tomorrow', 'I will pay Friday unless bank fails', 'As soon as money enters I go pay tomorrow',
  'I will try to pay on Friday', 'I hope to pay Friday', 'Maybe I will pay tomorrow', 'I should be able to pay Friday', 'I want to pay on Friday',
  // Pidgin
  'i no fit pay tomorrow', 'I no go fit pay this week', 'I no go pay Friday', 'I fit pay Friday', 'If dem pay me I go pay Friday', 'When salary enter I go pay',
  'money no dey, abeg', 'abeg make i pay next week', 'E fit be say I go pay Friday', 'I never get money to pay Friday', 'Wetin I go pay Friday?',
  // part, unclear date, someone else
  'I will pay half on Friday', 'I will pay 50k tomorrow', 'I will pay soon', 'I will pay next month', 'I will pay Friday or Monday', 'I go pay',
  'My brother will pay Friday', 'I said I will pay Friday', 'I will pay you a visit on Friday', 'I will pay Friday but not everything',
];
const PROMISES = {
  'I will pay on Friday': 'friday', "I'll pay by the 15th": '15', 'I will pay tomorrow': 1, 'I go pay tomorrow': 1, 'I dey pay tomorrow': 1,
  'No wahala, I go pay am Friday': 'friday', 'Na Friday I go pay': 'friday', 'We will transfer on 20/01': '20', "Don't worry, I will pay next week": 7,
  'I will pay next tomorrow': 2, 'I promise to pay on Monday': 'monday', 'I am paying today': 0,
};

async function replyTests() {
  section('2. Only a clear, first-person, dated commitment is a promise');
  const { classifyReply } = require('../services/replyClassifier');
  const WED = '2027-01-06';

  await test(`${NOT_PROMISES.length} negatives, questions, conditions and Pidgin replies are never promises`, () => {
    const wrong = NOT_PROMISES.filter((text) => classifyReply(text, WED).kind === 'promise');
    assert.deepStrictEqual(wrong, []);
    const ignored = NOT_PROMISES.filter((text) => classifyReply(text, WED).kind === null && !/^When do I pay/.test(text));
    assert.deepStrictEqual(ignored, [], 'each one reaches a person or is read as "cannot pay"');
  });

  await test('clear promises are still read, with the right date', () => {
    for (const [text, when] of Object.entries(PROMISES)) {
      const got = classifyReply(text, WED);
      assert.strictEqual(got.kind, 'promise', `${text} → ${got.kind}`);
      if (typeof when === 'number') assert.strictEqual(got.date, daysFrom(WED, when), text);
      else if (/^\d+$/.test(when)) assert.strictEqual(Number(got.date.slice(8)), Number(when), text);
      else assert.strictEqual(new Date(`${got.date}T00:00:00Z`).toLocaleDateString('en-GB', { weekday: 'long', timeZone: 'UTC' }).toLowerCase(), when, text);
    }
  });

  await test('asking for a link, a balance or a receipt is left to the bot', () => {
    for (const text of ['PAY', 'I want to pay', 'how do I pay', 'send me the payment link', 'what is my balance', 'please send my receipt', 'hello']) {
      assert.strictEqual(classifyReply(text, WED).kind, null, text);
    }
  });

  const agent = require('../services/collectionsAgent');
  const world = (extra = {}) => ({
    re_reservations: [{
      id: RES, organization_id: ORG, customer_id: EMEKA, status: 'reserved', escalation_stage: 'reminder', sales_rep_id: null,
      re_installment_plans: [{ status: 'active', re_installment_schedule: [{ id: ROW, due_date: daysFrom(TODAY, -5), status: 'overdue', amount_due: 500000 }] }],
    }],
    re_installment_schedule: [{ id: ROW, organization_id: ORG, re_installment_plans: { re_reservations: { id: RES, customer_id: EMEKA } } }],
    re_payment_promises: [], re_tasks: [], re_agent_actions: [], re_hardship_requests: [], re_action_outcomes: [], re_decision_ledger: [], ...extra,
  });
  const reply = (text, extra) => {
    const tables = world(extra);
    return withFakeStore(tables, async () => ({ result: await agent.parseReply(ORG, emeka(), text), tables }), { re_tasks: [['organization_id', 'title']] });
  };

  await test('"I will pay on Friday" records a promise', async () => {
    const { result, tables } = await reply('I will pay on Friday');
    assert.strictEqual(tables.re_payment_promises.length, 1);
    assert.strictEqual(tables.re_tasks.length, 0);
    assert.ok(result.handled && /noted/.test(result.reply));
  });

  await test('a doubtful reply records no promise and files a task with the words', async () => {
    const { result, tables } = await reply('I will pay Friday if my salary comes');
    assert.strictEqual(tables.re_payment_promises.length, 0);
    assert.strictEqual(tables.re_tasks.length, 1);
    assert.match(tables.re_tasks[0].title, /^Reply to Chukwuemeka Okafor about payment/);
    assert.match(tables.re_tasks[0].notes, /if my salary comes/);
    assert.ok(result.handled && !/noted that you/.test(result.reply), result.reply);
  });

  await test('a second message is added to the open task, not lost', async () => {
    const title = 'Reply to Chukwuemeka Okafor about payment (WhatsApp)';
    const { tables } = await reply('maybe I pay Friday', { re_tasks: [{ id: 't1', organization_id: ORG, title, notes: 'first', status: 'open', source: 'ai', deleted_at: null }] });
    assert.strictEqual(tables.re_tasks.length, 1);
    assert.ok(tables.re_tasks[0].notes.startsWith('first') && /maybe I pay Friday/.test(tables.re_tasks[0].notes));
  });

  section("4. \"Can't pay\" files a task and points to the pause request; the stage does not move");

  for (const text of ['I cannot pay by Friday', "I can't pay", 'money no dey', 'I lost my job', 'i no fit pay']) {
    await test(`"${text}"`, async () => {
      const { result, tables } = await reply(text);
      assert.strictEqual(tables.re_reservations[0].escalation_stage, 'reminder');
      assert.strictEqual(tables.re_reservations[0].escalated_at, undefined);
      assert.strictEqual(tables.re_payment_promises.length, 0);
      assert.match(tables.re_tasks[0].title, /says they cannot pay/);
      assert.match(result.reply, /Request payment pause/);
    });
  }

  await test('a pause already asked for, or already used, is not offered again', async () => {
    const asked = await reply('I cannot pay', { re_hardship_requests: [{ id: 'h', organization_id: ORG, reservation_id: RES, status: 'pending' }] });
    assert.match(asked.result.reply, /already with our team/);
    const used = await reply('I cannot pay', { re_hardship_requests: [{ id: 'h', organization_id: ORG, reservation_id: RES, status: 'approved' }] });
    assert.ok(!/Request payment pause/.test(used.result.reply), used.result.reply);
  });

  await test('only a missed payment raises a stage: nothing else in the reply path writes one', () => {
    const source = fs.readFileSync(path.join(__dirname, '../services/collectionsAgent.js'), 'utf8');
    assert.ok(!/escalation_stage:|escalated_at/.test(source), 'collectionsAgent never writes the stage');
  });
}

// ── 3: queued reminders ─────────────────────────────────────────────────────
const NOON = new Date('2027-01-05T11:00:00Z');   // 12:00 in Lagos

function sweepWorld(change = {}) {
  const row = { id: ROW, due_date: '2027-01-02', amount_due: 500000, status: 'overdue', ...change.row };
  const customer = emeka(change.customer);
  return {
    re_org_settings: [{ organization_id: ORG, company_name: 'Dev Co' }],
    re_customers: [customer],
    re_reservations: [{
      id: RES, organization_id: ORG, customer_id: EMEKA, status: 'reserved', property_type: 'off_plan', ...change.reservation,
      re_installment_plans: [{ status: change.planStatus || 'active', re_installment_schedule: [row] }],
    }],
    re_payments: change.payments || [],
    re_hardship_requests: change.pauses || [],
    re_payment_promises: change.promises || [],
    re_scheduled_messages: [{
      id: 'sm-1', organization_id: ORG, customer_id: EMEKA, message: 'You owe ₦500,000', status: 'pending', channel: 'sms',
      scheduled_for: '2027-01-05T07:00:00Z', created_at: '2027-01-04T06:00:00Z', created_by: null, source: 'quiet_hours',
      template: 'collections_agent_followup', related_type: 're_reservations', related_id: RES,
      basis: { owed_kobo: 50000000 }, re_customers: customer, ...change.message,
    }],
    re_agent_actions: [], re_tasks: [],
  };
}

async function sweep(change) {
  const notify = require('../services/notificationService');
  const { checkScheduledMessages } = require('../services/scheduledMessageService');
  const tables = sweepWorld(change);
  const sent = [];
  const realSms = notify.sendSms;
  notify.sendSms = async (m) => { sent.push(m); return { status: 'sent' }; };
  try {
    const result = await withFakeStore(tables, () => checkScheduledMessages(NOON));
    return { result, sent, row: tables.re_scheduled_messages[0], tables };
  } finally { notify.sendSms = realSms; }
}

const paid = (amount) => [{ id: 'p', organization_id: ORG, schedule_id: ROW, amount, voided_at: null, created_at: '2027-01-04T15:00:00Z' }];

async function reminderTests() {
  section('3. A queued reminder is checked again at the moment of sending');

  await test('still owed in full, nothing changed: it is sent', async () => {
    const { sent, row } = await sweep();
    assert.strictEqual(sent.length, 1);
    assert.strictEqual(row.status, 'sent');
  });

  const DROPS = {
    'the buyer has paid': [{ payments: paid(500000) }, 'nothing_owed'],
    'only part was paid (the old amount is not sent)': [{ payments: paid(200000) }, 'amount_changed'],
    'the installment was waived': [{ row: { status: 'waived' } }, 'nothing_owed'],
    'a payment pause is running': [{ pauses: [{ organization_id: ORG, reservation_id: RES, status: 'approved', pause_months: 2, applied_at: '2027-01-04T10:00:00Z' }] }, 'paused'],
    'the buyer has promised a date not yet passed': [{ promises: [{ organization_id: ORG, customer_id: EMEKA, status: 'open', promised_date: '2027-01-08' }] }, 'promised'],
    'the buyer has opted out': [{ customer: { whatsapp_opt_out: true } }, 'opted_out'],
    'the sale was cancelled': [{ reservation: { status: 'cancelled' } }, 'sale_cancelled'],
    'an old-style queued follow-up, paid since': [{ payments: paid(500000), message: { template: null, source: 'staff', basis: null } }, 'nothing_owed'],
    'one installment: its plan was replaced': [{ planStatus: 'superseded', message: { template: 'reminder_before_due', related_type: 're_installment_schedule', related_id: ROW } }, 'plan_changed'],
    'one installment: it was waived': [{ row: { status: 'waived' }, message: { template: 'reminder_after_missed', related_type: 're_installment_schedule', related_id: ROW } }, 'waived'],
    'one installment: its date moved': [{ message: { template: 'reminder_before_due', related_type: 're_installment_schedule', related_id: ROW, basis: { owed_kobo: 50000000, due_date: '2026-12-02' } } }, 'date_changed'],
  };
  for (const [name, [change, reason]] of Object.entries(DROPS)) {
    await test(`not sent when ${name}`, async () => {
      const { sent, row, result } = await sweep(change);
      assert.strictEqual(sent.length, 0);
      assert.deepStrictEqual([row.status, row.cancel_reason, result.dropped], ['cancelled', reason, 1]);
    });
  }

  await test('a promise whose date has passed no longer holds the reminder back', async () => {
    const { sent } = await sweep({ promises: [{ organization_id: ORG, customer_id: EMEKA, status: 'open', promised_date: '2027-01-03' }] });
    assert.strictEqual(sent.length, 1);
  });

  await test('a message a member of staff wrote is theirs: it is sent as scheduled', async () => {
    const { sent } = await sweep({ payments: paid(500000), message: { template: null, source: 'staff', created_by: 'staff-1', basis: null } });
    assert.strictEqual(sent.length, 1);
  });

  await test('if the check cannot be made, the message waits', async () => {
    const reminderCheck = require('../services/reminderCheck');
    const real = reminderCheck.checkQueued;
    reminderCheck.checkQueued = async () => { throw new Error('database down'); };
    try {
      const { sent, row } = await sweep();
      assert.deepStrictEqual([sent.length, row.status], [0, 'pending']);
    } finally { reminderCheck.checkQueued = real; }
  });

  await test('the SMS reminder states what is still owed after a part payment', async () => {
    const notify = require('../services/notificationService');
    const alerts = require('../services/overdueAlerts');
    const inThree = daysFrom(TODAY, 3);
    const tables = sweepWorld({ row: { status: 'pending', due_date: inThree }, payments: paid(200000) });
    tables.re_org_settings[0].notify_payment_reminders = true;
    tables.re_installment_schedule = [{
      id: ROW, organization_id: ORG, status: 'pending', due_date: inThree, amount_due: 500000,
      re_installment_plans: { re_reservations: { id: RES, escalation_stage: 'none', property_type: 'off_plan', re_customers: emeka(), re_units: { unit_number: '4' } } },
    }];
    const sent = [];
    const realSms = notify.sendSms;
    notify.sendSms = async (m) => { sent.push(m); return { status: 'held' }; };
    try { await withFakeStore(tables, () => alerts.remindUpcoming(ORG)); } finally { notify.sendSms = realSms; }
    assert.strictEqual(sent.length, 1);
    assert.match(sent[0].body, /₦300,000/);
    assert.ok(!/500,000/.test(sent[0].body));
    assert.deepStrictEqual(sent[0].automation.basis, { owed_kobo: 30000000, due_date: inThree });
  });

  await test('the collections agent does not send or queue a draft that has stopped being true', async () => {
    const agent = require('../services/collectionsAgent');
    const tables = sweepWorld({ payments: paid(500000), reservation: { escalation_stage: 'reminder' } });
    tables.re_scheduled_messages = [];
    tables.re_ai_briefs = [{ organization_id: ORG, brief_date: TODAY, payload: { follow_ups: [{ reservation_id: RES, whatsapp_draft: 'You owe ₦500,000', overdue_amount: 500000 }] } }];
    await withFakeStore(tables, () => agent.run(ORG));
    assert.strictEqual(tables.re_scheduled_messages.length, 0);
    assert.deepStrictEqual(tables.re_agent_actions.map((a) => a.outcome), ['skipped: nothing_owed']);
  });
}

// ── 5: deed of assignment and power of attorney ─────────────────────────────
async function documentTests() {
  section('5. The deed of assignment and the power of attorney are neither generated nor sent');
  const docs = require('../services/documentService');
  const WITHDRAWN = ['deed_of_assignment', 'power_of_attorney'];
  const doc = (type, extra = {}) => ({
    id: DOC, organization_id: ORG, reservation_id: RES, doc_type: type, status: 'generated', storage_path: 'a/b.pdf', signed_storage_path: null,
    signed_at: null, superseded_at: null, deleted_at: null, generated_at: '2026-01-01T00:00:00Z', expires_at: '2026-02-01T00:00:00Z',
    re_reservations: { id: RES, customer_id: EMEKA, status: 'reserved', re_customers: emeka(), re_units: { unit_number: '4' }, re_installment_plans: [] },
    ...extra,
  });
  const world = (type, extra) => ({
    re_documents: [doc(type, extra)], re_customers: [emeka()],
    re_reservations: [{ id: RES, organization_id: ORG, status: 'reserved', re_units: { project_id: PROJECT } }],
    re_tasks: [], re_audit_log: [],
  });

  for (const type of WITHDRAWN) {
    await test(`${type}: the service renders nothing, issues no link and refuses the buyer’s and staff’s signing`, () => withFakeStore(world(type), async () => {
      const savedUrl = env.appUrl;
      env.appUrl = 'https://app.test';
      try {
        assert.deepStrictEqual(await docs.generateDocument(ORG, DOC), { withdrawn: true, docType: type });
        assert.strictEqual(docs.issueSigningUrl({ id: DOC, organization_id: ORG, doc_type: type }, emeka()), null);
        await assert.rejects(() => docs.staffSigningLink(ORG, DOC), (e) => e.statusCode === 410);
        // A link sent before this change (the same token, made without the type).
        const old = docs.issueSigningUrl({ id: DOC, organization_id: ORG }, emeka()).split('#token=')[1];
        await assert.rejects(() => docs.loadSigningContext(old), (e) => e.statusCode === 410);
      } finally { env.appUrl = savedUrl; }
    }));

    await test(`${type}: no "sign this" reminder, queued or new, and no "regenerate it" task`, async () => {
      const tables = world(type);
      await withFakeStore(tables, async () => {
        const { checkQueued } = require('../services/reminderCheck');
        assert.deepStrictEqual(await checkQueued({ organization_id: ORG, template: 'document_agent_reminder', related_id: DOC }),
          { ok: false, reason: 'document_withdrawn' });
        assert.deepStrictEqual(await require('../services/documentAgent').run(ORG), { reminders_sent: 0, high_priority: [] });
        await docs.sweepExpiredDocuments();
        assert.strictEqual(tables.re_tasks.length, 0);
      });
    });

    await test(`${type}: an existing document can still be downloaded`, async () => {
      const own = Object.getOwnPropertyDescriptor(supabaseRaw, 'storage');
      Object.defineProperty(supabaseRaw, 'storage', { configurable: true, value: { from: () => ({ createSignedUrl: async () => ({ data: { signedUrl: 'https://files.test/x?t=1' } }) }) } });
      try {
        await withFakeStore(world(type), async () => {
          const result = await docs.getDownloadUrl(ORG, DOC);
          assert.match(result.download_url, /^https:\/\/files\.test/);
        });
      } finally { if (own) Object.defineProperty(supabaseRaw, 'storage', own); else delete supabaseRaw.storage; }
    });
  }

  await test('the server refuses to create, generate or bulk-generate either (400), and still allows an allocation letter row', async () => {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.orgId = ORG; req.userId = 'owner-a'; req.orgRole = 'owner'; req.orgBranchPermissions = null; req.user = { id: 'owner-a' }; next(); });
    app.use('/documents', require('../routes/documents'));
    app.use((err, _req, res, _next) => res.status(err.statusCode || 500).json({ error: err.message }));
    const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    const post = async (p, body) => {
      const res = await fetch(`http://127.0.0.1:${server.address().port}/documents${p}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) });
      return { status: res.status, json: await res.json().catch(() => null) };
    };
    try {
      for (const type of WITHDRAWN) {
        const tables = world(type);
        await withFakeStore(tables, async () => {
          for (const [p, body] of [['', { reservation_id: RES, doc_type: type }], ['/bulk-generate', { project_id: PROJECT, doc_type: type }], [`/${DOC}/generate`]]) {
            const res = await post(p, body);
            assert.deepStrictEqual([res.status, /no longer issues/.test(res.json?.error || '')], [400, true], `${p || '/'} → ${res.status} ${JSON.stringify(res.json)}`);
          }
          assert.strictEqual(tables.re_documents.length, 1, 'nothing was created or changed');
        });
      }
      await withFakeStore(world('deed_of_assignment'), async () => {
        assert.strictEqual((await post('', { reservation_id: RES, doc_type: 'allocation_letter' })).status, 201);
      });
    } finally { server.close(); }
  });

  await test('neither screen list offers them', () => {
    const screens = fs.readFileSync(path.join(__dirname, '../../frontend/screens.js'), 'utf8');
    const options = /var DOC_TYPE_OPTIONS = \[([\s\S]*?)\];/.exec(screens)[1];
    assert.ok(!/deed_of_assignment|power_of_attorney/.test(options), options);
    assert.match(screens, /var signable = d\.doc_type === 'subscriber_agreement';/);
  });
}

(async () => {
  await aiTests();
  await replyTests();
  await reminderTests();
  await documentTests();
  console.log(`\n${passed} passed, ${failed} failed`);
  // Let sockets close by themselves (Windows aborts on a forced exit mid-close); force it
  // only if something is still holding the process open.
  process.exitCode = failed ? 1 : 0;
  setTimeout(() => process.exit(process.exitCode), 3000).unref();
})();
