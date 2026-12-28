// notificationService.js — the product stops being silent.
//
// Two channels, both optional:
//   email → Resend  (RESEND_API_KEY + RESEND_FROM)
//   sms   → Termii  — the WORKSPACE'S OWN key and sender ID only (#19, audit C2-H2).
//                    There is no platform SMS account: without its own key a
//                    workspace sends no SMS, and each attempt is logged 'skipped'.
//
// THREE RULES, all of them about not making things worse:
//
// 1. A send NEVER fails the request that triggered it. Recording a ₦5m bank
//    transfer must not 500 because Resend is having an afternoon. Every entry
//    point resolves; failures are written down, not thrown.
//
// 2. Every attempt is logged to re_notifications with an outcome of 'sent',
//    'failed' or 'skipped'. Without the row, "the buyer never got their
//    receipt" is unanswerable, and a missing API key looks exactly like a
//    delivered email.
//
// 3. No provider is contacted without a configured key. Absent key → 'skipped',
//    which is a different thing from 'failed' and reads differently in the log.

const crypto = require('crypto');
const env = require('../config/env');
const { supabaseAdmin } = require('../middleware/orgContext');
const { escapeHtml } = require('../utils/escapeHtml');
const { decrypt } = require('../utils/credentials');
const featureUsage = require('./featureUsageService');
const policy = require('./whatsappPolicy');
const automation = require('./whatsappAutomationService');

// Audit C2-L1 — quiet hours and the per-buyer daily cap. Asked only for a send whose
// caller passed `automation` (and a customerId): see quietHoursService for which those
// are. Lazily required: quietHoursService reads overdueService, which is not needed by
// every caller of this file.
// Returns { stop: result } when the message must not go now (held or over the cap, and
// logged), or { log } — fields for the re_notifications row of the send that follows.
async function automationGuard({ base, customerId, automation: auto, subject = null, body, channel }) {
  if (!auto || !customerId) return { log: {} };
  const quiet = require('./quietHoursService');
  let decision;
  try {
    decision = await quiet.guard({
      orgId: base.organization_id, customerId, channel, subject, body,
      template: base.template, relatedType: base.related_type, relatedId: base.related_id, automation: auto,
    });
  } catch (err) {
    // Could not hold it for the morning (the queue write failed) or count the buyer's day:
    // it must not go out unchecked. Logged as failed, with the reason.
    const reason = `quiet hours or the daily limit could not be checked: ${err.message}`;
    await record({ ...base, status: 'failed', error: reason, customer_id: customerId, automated: true });
    return { stop: { status: 'failed', reason } };
  }
  if (decision.action === 'held') {
    return { stop: { status: 'held', reason: 'quiet hours', held_id: decision.id, send_at: decision.send_at } };
  }
  if (decision.action === 'capped') {
    const reason = `daily limit of ${quiet.DAILY_CAP} automated messages to this buyer reached`;
    await record({ ...base, status: 'skipped', error: reason, ...decision.log });
    return { stop: { status: 'skipped', reason, code: 'daily_cap' } };
  }
  return { log: decision.log || {} };
}

const RESEND_URL = 'https://api.resend.com/emails';
const TERMII_URL = 'https://api.ng.termii.com/api/sms/send';
const WHATSAPP_API_BASE = 'https://graph.facebook.com/v20.0';
const SEND_TIMEOUT_MS = 15_000;

// ── Per-workspace credentials ────────────────────────────────────────────
// Same shape as paystackService.js's resolvePaystackSecretKey: a workspace
// that has configured its own Resend account sends receipts, portal links,
// document notifications and overdue alerts from ITS domain; one that never
// has keeps using the platform's, exactly as before this feature existed.
//
// Unlike the Paystack key, a decrypt failure here does not throw up to the
// caller — rule 1 above (a send must never fail the request that triggered
// it) still holds — but it also must not silently fall back to sending as
// "Archta" when a workspace's own key just failed to read; sendEmail below
// records that as a failed send instead, same as any other misconfiguration.
async function resolveResendCredentials(orgId) {
  const { data } = await supabaseAdmin
    .from('re_org_settings')
    .select('resend_api_key_encrypted, resend_from_email')
    .eq('organization_id', orgId)
    .maybeSingle();

  if (data?.resend_api_key_encrypted) {
    try {
      return { apiKey: decrypt(data.resend_api_key_encrypted), from: data.resend_from_email || env.resend.from, error: null };
    } catch (err) {
      console.error('[notify] could not decrypt org Resend key:', err.message);
      return { apiKey: null, from: null, error: "This workspace's email key could not be read." };
    }
  }
  return { apiKey: env.resend.apiKey || null, from: env.resend.from || null, error: null };
}

// Termii: the workspace's OWN account and sender ID, or no SMS at all (#19, audit C2-H2).
// There used to be a fallback to the platform's TERMII_API_KEY, which let any new
// account send bulk SMS at the platform's expense and under its name; it is gone, and
// env.js no longer reads the key. A workspace's key without its own sender ID is not
// enough either: the platform's sender ID is not registered on the workspace's account.
//
//   { apiKey, senderId }            send
//   { missing: <sentence> }         not set up: the attempt is 'skipped' with that sentence
//   { error: <sentence> }           set up but unreadable: the attempt is 'failed'
//
// Never throws (sendSms must never fail the request that triggered it).
const SMS_NEEDS_KEY = 'Add your Termii key in Settings to send SMS';
const SMS_NEEDS_SENDER = 'Add your Termii sender ID in Settings to send SMS';

async function resolveTermiiCredentials(orgId) {
  const none = { apiKey: null, senderId: null };
  const { data, error: readError } = await supabaseAdmin
    .from('re_org_settings')
    .select('termii_api_key_encrypted, termii_sender_id')
    .eq('organization_id', orgId)
    .maybeSingle();
  if (readError) {
    console.error('[notify] could not read the workspace SMS settings:', readError.message);
    return { ...none, error: 'The SMS settings could not be read.', missing: null };
  }

  if (!data?.termii_api_key_encrypted) return { ...none, error: null, missing: SMS_NEEDS_KEY };
  let apiKey;
  try {
    apiKey = decrypt(data.termii_api_key_encrypted);
  } catch (err) {
    console.error('[notify] could not decrypt org Termii key:', err.message);
    return { ...none, error: "This workspace's SMS key could not be read.", missing: null };
  }
  const senderId = String(data.termii_sender_id || '').trim();
  if (!apiKey) return { ...none, error: null, missing: SMS_NEEDS_KEY };
  if (!senderId) return { ...none, error: null, missing: SMS_NEEDS_SENDER };
  return { apiKey, senderId, error: null, missing: null };
}

// Can this workspace send SMS at all? For the screens and for refusing a campaign before
// it is claimed. { available, reason } — reason is the sentence to show.
async function smsAvailability(orgId) {
  const { apiKey, error, missing } = await resolveTermiiCredentials(orgId);
  if (apiKey) return { available: true, reason: null };
  return { available: false, reason: missing || error };
}

// WhatsApp (Meta Cloud API) — the third provider, and the one with NO
// platform-wide fallback, by decision. Every developer connects their OWN
// WhatsApp Business number (Settings → WhatsApp): a number is tied to one
// registered business by Meta, and a message that leaves from a number the
// buyer has never heard of, on behalf of a developer who never agreed to it, is
// not a feature. A workspace with no connection of its own sends NOTHING over
// WhatsApp and says so ("not connected") — it never borrows credentials from
// the environment. (The WHATSAPP_TOKEN / WHATSAPP_PHONE_NUMBER_ID variables that
// used to be that fallback no longer exist; src/test/logic.test.js carries a
// mutation test that fails if one comes back.)
//
// "Connected" means BOTH the encrypted token and the phone number id are on
// this workspace's own row. Read from the database on every call and never
// cached, so removing the token stops the very next send, queued or scheduled
// ones included. A token that cannot be decrypted is an error, not a fall-back
// to anything — and, like a refusal from Meta, it switches automation off.
async function resolveWhatsAppCredentials(orgId) {
  const { data } = await supabaseAdmin
    .from('re_org_settings')
    .select('whatsapp_token_encrypted, whatsapp_phone_number_id, whatsapp_business_account_id')
    .eq('organization_id', orgId)
    .maybeSingle();

  if (!data?.whatsapp_token_encrypted || !data?.whatsapp_phone_number_id) {
    return { token: null, phoneNumberId: null, error: null };
  }
  try {
    return { token: decrypt(data.whatsapp_token_encrypted), phoneNumberId: data.whatsapp_phone_number_id, error: null };
  } catch (err) {
    console.error('[notify] could not decrypt org WhatsApp token:', err.message);
    return { token: null, phoneNumberId: null, error: "This workspace's WhatsApp token could not be read." };
  }
}

// Audit C2-H1 (Phase 2 #17) — which App Secrets may sign a delivery for ONE
// workspace's number. This used to be "every App Secret any workspace ever
// saved", and an owner can save any string as their "App Secret": workspace A
// signed a forged message with its own and named workspace B's number, and B's
// buyer was opted out (or back in). And when no secret was saved anywhere,
// unsigned messages were let through.
//
// Now, for the workspace the message's own phone_number_id belongs to:
//   * its own App Secret, if it saved one — its number is on its own Meta App,
//     and nothing else signs for it (not even the platform's);
//   * otherwise the platform's (WHATSAPP_APP_SECRET), which only the operator
//     holds and no workspace can set;
//   * otherwise nothing: the delivery is refused.
// A saved secret that cannot be decrypted is refused too, never replaced by the
// platform's. A query error throws (the caller answers 503, so Meta retries).
async function whatsAppSecretsForOrg(orgId) {
  const { data, error } = await supabaseAdmin
    .from('re_org_settings')
    .select('whatsapp_app_secret_encrypted')
    .eq('organization_id', orgId)
    .maybeSingle();
  if (error) throw error;
  if (data?.whatsapp_app_secret_encrypted) {
    try {
      const secret = decrypt(data.whatsapp_app_secret_encrypted);
      return secret ? [secret] : [];
    } catch (err) {
      console.warn('[notify] a workspace WhatsApp App Secret could not be decrypted; its deliveries are refused:', err.message);
      return [];
    }
  }
  return env.whatsapp.appSecret ? [env.whatsapp.appSecret] : [];
}

// Can replies to this workspace's number be verified at all? (Automatic sending
// is not switched on without it: a buyer's STOP would be refused.)
function whatsAppInboundVerifiable(row) {
  return Boolean(row?.whatsapp_app_secret_encrypted) || Boolean(env.whatsapp.appSecret);
}

// Meta signs the raw body as HMAC-SHA256, sent as X-Hub-Signature-256 in the
// literal form "sha256=<hex>" — unlike Paystack's bare hex, the prefix has to
// be stripped before the timing-safe comparison. Pure.
function whatsAppSignatureMatches(rawBody, signatureHeader, secret) {
  if (!secret || typeof signatureHeader !== 'string' || !signatureHeader.startsWith('sha256=')) return false;
  const provided = Buffer.from(signatureHeader.slice('sha256='.length), 'utf8');
  const expected = Buffer.from(crypto.createHmac('sha256', secret).update(rawBody).digest('hex'), 'utf8');
  return expected.length === provided.length && crypto.timingSafeEqual(expected, provided);
}

// ── Phone numbers ──────────────────────────────────────────────────────────
// The rules live in ONE module, src/utils/phone.js (frontend/phone.js), shared
// with the browser, the import wizard and the duplicate check. This used to be a
// normaliser of its own that returned whatever digits it was given — a 12-digit
// typo went to Termii as a "number". Now a number that is not valid is null here,
// so nothing below ever sends to it.
//
// Nigerian numbers go out as 234 + 10 digits (what Termii wants); a plausible
// number from another country, written with a + or 00, goes out as its country
// code and number. Everything else is refused.
const phoneRules = require('../utils/phone');
const { redactLinkTokens, redactSecrets } = require('../utils/linkTokens');
const { nairaDecimals } = require('../utils/money');

// Digits a message may go to: 234 + 10 for a Nigerian number, country code +
// number for a plausible international one, null for anything else.
function normalizeNigerianPhone(raw) {
  return phoneRules.toWhatsAppDigits(raw);
}

// The recipient for a send, or why there is none. A blank number is "nobody to
// send to" (never logged, as before); a number that is not valid is logged as
// skipped so the activity log can say why nothing arrived.
function resolveRecipient(to) {
  const parsed = phoneRules.parsePhone(to);
  if (parsed.valid) return { recipient: parsed.digits };
  if (parsed.kind === 'empty') return { recipient: null, reason: 'no recipient', log: false };
  return { recipient: null, reason: `invalid phone number: ${parsed.reason}`, log: true };
}

async function record(entry) {
  try {
    // Every channel's log goes through here: a sign-in link is sent, never kept.
    const clean = { ...entry, body: redactSecrets(redactLinkTokens(entry.body)) };
    // A provider's refusal can quote the message it refused, link and all.
    for (const key of ['subject', 'error']) if (typeof clean[key] === 'string') clean[key] = redactSecrets(clean[key]);
    await supabaseAdmin.from('re_notifications').insert(clean);
  } catch (err) {
    // The log failing must not take the caller down with it.
    console.warn('[notify] could not write notification log:', err.message);
  }
}

// Promise.race against a bare fetch() used to "time out" the CALLER while the
// request itself kept running to completion (or hanging) in the background —
// no signal ever told the socket to give up, so a slow provider still left a
// connection open for however long it felt like. AbortController actually
// stops the request.
async function fetchWithTimeout(url, options, ms, label) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch (err) {
    if (err.name === 'AbortError') throw new Error(`${label} timed out after ${ms}ms`);
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

// ── Email ──────────────────────────────────────────────────────────────────
async function sendEmail({
  orgId,
  to,
  subject,
  html,
  text,
  template = null,
  replyTo = null,
  attachments = null,
  relatedType = null,
  relatedId = null,
  // What the email log keeps, when the sent body carries something it must not (a link that
  // is itself a credential). Defaults to the body sent.
  logText = null,
  // Audit C2-L1: an automated message to a buyer — held in quiet hours, and counted (and,
  // with capped, limited) per buyer per day. See quietHoursService.
  automation = null,
  customerId = null,
}) {
  const base = {
    organization_id: orgId,
    channel: 'email',
    recipient: String(to || ''),
    subject: subject || null,
    body: logText || text || stripTags(html || ''),
    template,
    related_type: relatedType,
    related_id: relatedId,
    provider: 'resend',
  };

  if (!to) return { status: 'skipped', reason: 'no recipient' };

  const { apiKey, from, error } = await resolveResendCredentials(orgId);

  if (error) {
    await record({ ...base, status: 'failed', error });
    return { status: 'failed', reason: error };
  }

  if (!apiKey || !from) {
    await record({ ...base, status: 'skipped', error: 'RESEND_API_KEY or RESEND_FROM not configured' });
    return { status: 'skipped', reason: 'email not configured' };
  }

  const gate = await automationGuard({ base, customerId, automation, subject, body: html || text, channel: 'email' });
  if (gate.stop) return gate.stop;
  Object.assign(base, gate.log);

  try {
    const payload = {
      from,
      to: [String(to)],
      subject: subject || '(no subject)',
      html: html || undefined,
      text: text || undefined,
    };
    if (replyTo) payload.reply_to = replyTo;
    // Resend takes base64 content, which is how a freshly rendered receipt PDF
    // reaches the buyer without ever being given a public URL.
    if (attachments?.length) {
      payload.attachments = attachments.map((a) => ({
        filename: a.filename,
        content: Buffer.isBuffer(a.content) ? a.content.toString('base64') : a.content,
      }));
    }

    const response = await fetchWithTimeout(
      RESEND_URL,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
      },
      SEND_TIMEOUT_MS,
      'Resend'
    );

    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
      const message = body.message || `Resend returned ${response.status}`;
      await record({ ...base, status: 'failed', error: message });
      return { status: 'failed', reason: message };
    }

    await record({ ...base, status: 'sent', provider_id: body.id || null });
    return { status: 'sent', id: body.id || null };
  } catch (err) {
    await record({ ...base, status: 'failed', error: err.message });
    return { status: 'failed', reason: err.message };
  }
}

// A message from the platform to its own operator (sign-up approval, migrations/134): the
// platform's RESEND_API_KEY / RESEND_FROM only — never a workspace's key — and never written
// to re_notifications, which is a workspace's own activity log (an applicant would otherwise
// see the operator's address in their Settings → Activity). The caller stores the outcome.
// Never throws: { status: 'sent' | 'failed' | 'skipped', reason?, id? }.
async function sendPlatformEmail({ to, subject, text, html }) {
  if (!to) return { status: 'skipped', reason: 'no recipient' };
  const apiKey = env.resend.apiKey || null;
  const from = env.resend.from || null;
  if (!apiKey || !from) return { status: 'skipped', reason: 'RESEND_API_KEY or RESEND_FROM not configured' };
  try {
    const response = await fetchWithTimeout(
      RESEND_URL,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ from, to: [String(to)], subject: subject || '(no subject)', text: text || undefined, html: html || undefined }),
      },
      SEND_TIMEOUT_MS,
      'Resend'
    );
    const body = await response.json().catch(() => ({}));
    if (!response.ok) return { status: 'failed', reason: body.message || `Resend returned ${response.status}` };
    return { status: 'sent', id: body.id || null };
  } catch (err) {
    return { status: 'failed', reason: err.message };
  }
}

// The Settings "test these credentials" button. Unlike Paystack's key check,
// Resend has no read-only "am I valid" endpoint that doesn't cost a send — so
// this sends one real, small email to the workspace owner's own address,
// using the CANDIDATE key and from-address (not yet saved), exactly the same
// reasoning as verifyPaystackKey testing the form value rather than whatever
// is already persisted.
async function sendTestEmail({ apiKey, from, to }) {
  if (!apiKey || !from) return { valid: false, reason: 'Both an API key and a From address are required.' };
  if (!to) return { valid: false, reason: 'No recipient to send the test to.' };

  let response;
  try {
    response = await fetchWithTimeout(
      RESEND_URL,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from,
          to: [String(to)],
          subject: 'Archta — test email',
          html: emailShell({
            heading: 'This is a test email',
            intro: "If you can read this, your Resend API key and From address are both working. Emails from this workspace will now be sent from this address instead of Archta's default.",
          }),
        }),
      },
      SEND_TIMEOUT_MS,
      'Resend'
    );
  } catch (err) {
    return { valid: false, reason: err.message || 'Resend is not responding right now. Try again shortly.' };
  }

  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    return { valid: false, reason: body.message || `Resend returned ${response.status}.` };
  }
  return { valid: true };
}

// ── SMS ────────────────────────────────────────────────────────────────────
async function sendSms({ orgId, to, body, template = null, relatedType = null, relatedId = null, automation = null, customerId = null }) {
  const { recipient, reason: skipReason, log: logSkip } = resolveRecipient(to);
  const base = {
    organization_id: orgId,
    channel: 'sms',
    recipient: recipient || String(to || ''),
    body: String(body || ''),
    template,
    related_type: relatedType,
    related_id: relatedId,
    provider: 'termii',
  };

  if (!recipient) {
    if (logSkip) await record({ ...base, status: 'skipped', error: skipReason });
    return { status: 'skipped', reason: skipReason };
  }

  const { apiKey, senderId, error, missing } = await resolveTermiiCredentials(orgId);

  if (error) {
    await record({ ...base, status: 'failed', error });
    return { status: 'failed', reason: error };
  }

  // No key of the workspace's own: nothing is sent, and the log says what to do.
  if (missing || !apiKey || !senderId) {
    const reason = missing || SMS_NEEDS_KEY;
    await record({ ...base, status: 'skipped', error: reason });
    return { status: 'skipped', reason };
  }

  const gate = await automationGuard({ base, customerId, automation, body, channel: 'sms' });
  if (gate.stop) return gate.stop;
  Object.assign(base, gate.log);

  try {
    const response = await fetchWithTimeout(
      TERMII_URL,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          to: recipient,
          from: senderId,
          sms: String(body || ''),
          type: 'plain',
          channel: 'generic',
          api_key: apiKey,
        }),
      },
      SEND_TIMEOUT_MS,
      'Termii'
    );

    const json = await response.json().catch(() => ({}));
    // Termii answers 200 with a body describing the failure, so the status
    // code alone is not the outcome.
    const failed = !response.ok || /error|insufficient/i.test(json.message || '');
    if (failed) {
      const message = json.message || `Termii returned ${response.status}`;
      await record({ ...base, status: 'failed', error: message });
      return { status: 'failed', reason: message };
    }

    await record({ ...base, status: 'sent', provider_id: json.message_id || null });
    return { status: 'sent', id: json.message_id || null };
  } catch (err) {
    await record({ ...base, status: 'failed', error: err.message });
    return { status: 'failed', reason: err.message };
  }
}

// The Settings "test these credentials" button. Same reasoning as
// sendTestEmail — Termii has no read-only "am I valid" check, and a sender ID
// only actually proves itself by getting a text delivered, so this sends one
// real, short text to a phone number the caller provides (there is no
// account-level "the workspace owner's own phone" the way there is an email
// address), using the CANDIDATE key and sender id, not whatever is saved.
async function sendTestSms({ apiKey, senderId, to }) {
  if (!apiKey || !senderId) return { valid: false, reason: 'Both an API key and a sender ID are required.' };
  const parsedTo = phoneRules.parsePhone(to);
  const recipient = parsedTo.digits;
  if (!recipient) return { valid: false, reason: `Enter a valid phone number to test. ${parsedTo.message || ''}`.trim() };

  let response;
  try {
    response = await fetchWithTimeout(
      TERMII_URL,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          to: recipient,
          from: senderId,
          sms: 'Archta: this is a test message. Your Termii sender ID is working.',
          type: 'plain',
          channel: 'generic',
          api_key: apiKey,
        }),
      },
      SEND_TIMEOUT_MS,
      'Termii'
    );
  } catch (err) {
    return { valid: false, reason: err.message || 'Termii is not responding right now. Try again shortly.' };
  }

  const json = await response.json().catch(() => ({}));
  const failed = !response.ok || /error|insufficient/i.test(json.message || '');
  if (failed) {
    return { valid: false, reason: json.message || `Termii returned ${response.status}.` };
  }
  return { valid: true };
}

// ── WhatsApp (Meta Cloud API) ────────────────────────────────────────────
// Free-form text only, except the connection test — WhatsApp's 24-hour
// customer-service-window rule applies to any business sending outside an
// approved template, and this product does not route around it (see "Parked":
// automated reminders to a buyer who has not written in the last 24 hours are
// refused by Meta, and there is no template support yet).
//
// EVERY WhatsApp message leaves through prepareWhatsAppSend + deliverWhatsApp
// below, so the connection check, the automation switch, the buyer's consent and
// the phone-number check cannot be skipped by a call site. A caller states WHO
// started the send:
//   initiator: 'automated'   (the default — a caller that says nothing is gated)
//              'buyer_reply' the bot answering a message the buyer sent
//              'compliance'  the confirmation of a STOP / START
//              'staff'       a person chose to send this one
// and, for anything that is about one buyer, customerId. The rules are
// whatsappPolicy.decideSend; an automated send with no customerId is refused,
// because consent cannot be checked for nobody.

// Returns { result } when the send must not happen (and has been logged), or
// { recipient, creds, entry } when it may go.
async function prepareWhatsAppSend({ orgId, to, initiator, customerId, base }) {
  const { recipient, reason: skipReason, log: logSkip } = resolveRecipient(to);
  const entry = { ...base, recipient: recipient || String(to || '') };

  if (!recipient) {
    if (logSkip) await record({ ...entry, status: 'skipped', error: skipReason });
    return { result: { status: 'skipped', reason: skipReason } };
  }

  const creds = await resolveWhatsAppCredentials(orgId);
  if (creds.error) {
    await record({ ...entry, status: 'failed', error: creds.error });
    await automation.handleCredentialsError(orgId, creds.error);
    return { result: { status: 'failed', reason: creds.error } };
  }

  const kind = policy.normaliseInitiator(initiator);
  // Plans: WhatsApp is a Growth feature. A workspace whose plan does not include it (or whose
  // subscription has lapsed) sends nothing here — not automatic, not staff-initiated. The one
  // exception is the confirmation of a buyer's own STOP / START, which is a legal courtesy and
  // goes out on any plan.
  if (kind !== 'compliance' && !(await require('./entitlements').backgroundAllows(orgId, 'whatsapp'))) {
    const reason = "WhatsApp is not included in this workspace's current plan.";
    await record({ ...entry, status: 'skipped', error: reason });
    return { result: { status: 'skipped', reason, code: 'plan_feature_locked' } };
  }
  const connected = Boolean(creds.token && creds.phoneNumberId);
  const workspace = { connected, automationEnabled: false };
  let customer = null;
  if (connected && (kind === 'automated' || kind === 'buyer_reply')) {
    workspace.automationEnabled = await automation.automationEnabled(orgId);
    if (workspace.automationEnabled && customerId) customer = await automation.loadBuyerConsent(orgId, customerId);
  }

  const decision = policy.decideSend({ initiator: kind, workspace, customer });
  if (!decision.allowed) {
    const reason = policy.reasonText(decision.reason);
    await record({ ...entry, status: 'skipped', error: reason });
    return { result: { status: 'skipped', reason, code: decision.reason } };
  }
  return { recipient, creds, entry };
}

// One POST to the Cloud API, and the log row for whatever came of it. `message`
// is the type-specific part of the body ({type:'text',text:{…}} and so on).
// Never resends: a request that timed out may still have been accepted by Meta,
// so a blind second attempt could message the buyer twice.
async function deliverWhatsApp({ orgId, recipient, creds, entry, message }) {
  try {
    const response = await fetchWithTimeout(
      `${WHATSAPP_API_BASE}/${creds.phoneNumberId}/messages`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${creds.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ messaging_product: 'whatsapp', to: recipient, ...message }),
      },
      SEND_TIMEOUT_MS,
      'WhatsApp'
    );

    const json = await response.json().catch(() => ({}));
    if (!response.ok) {
      const text = json?.error?.message || `WhatsApp returned ${response.status}`;
      await record({ ...entry, status: 'failed', error: text });
      // Meta refusing OUR credentials ends automatic sending for this workspace.
      if (policy.isCredentialsError(response.status, json?.error)) {
        await automation.handleCredentialsError(orgId, text);
      }
      return { status: 'failed', reason: text, errorCode: json?.error?.code ?? null };
    }

    await record({ ...entry, status: 'sent', provider_id: json?.messages?.[0]?.id || null });
    featureUsage.track(orgId, 'whatsapp_sent');
    return { status: 'sent', id: json?.messages?.[0]?.id || null };
  } catch (err) {
    await record({ ...entry, status: 'failed', error: err.message });
    return { status: 'failed', reason: err.message };
  }
}

async function sendWhatsApp({ orgId, to, body, template = null, relatedType = null, relatedId = null, initiator = 'automated', customerId = null, automation = null }) {
  const base = {
    organization_id: orgId,
    channel: 'whatsapp',
    body: String(body || ''),
    template,
    related_type: relatedType,
    related_id: relatedId,
    provider: 'whatsapp_cloud_api',
  };
  const prepared = await prepareWhatsAppSend({ orgId, to, initiator, customerId, base });
  if (prepared.result) return prepared.result;
  // Only a send the caller marked as automated (C2-L1); a buyer_reply, compliance or staff
  // send is never held or capped.
  const gate = policy.normaliseInitiator(initiator) === 'automated'
    ? await automationGuard({ base, customerId, automation, body, channel: 'whatsapp' })
    : { log: {} };
  if (gate.stop) return gate.stop;
  return deliverWhatsApp({
    orgId, recipient: prepared.recipient, creds: prepared.creds, entry: { ...prepared.entry, ...gate.log },
    message: { type: 'text', text: { body: String(body || '') } },
  });
}

// A document message (Meta Cloud API's own message type) rather than a text
// message with a link in it — WhatsApp renders it as an attached file the
// buyer can open in-app, the same as a document shared from any other
// contact. `mediaUrl` has to be fetchable by Meta's servers at send time,
// which a short-lived Supabase Storage signed URL already is — no separate
// media-upload step needed for something sent once.
async function sendWhatsAppDocument({ orgId, to, mediaUrl, filename, caption = null, template = null, relatedType = null, relatedId = null, initiator = 'automated', customerId = null }) {
  const base = {
    organization_id: orgId,
    channel: 'whatsapp',
    body: caption || filename || 'document',
    template,
    related_type: relatedType,
    related_id: relatedId,
    provider: 'whatsapp_cloud_api',
  };
  const prepared = await prepareWhatsAppSend({ orgId, to, initiator, customerId, base });
  if (prepared.result) return prepared.result;
  return deliverWhatsApp({
    orgId, recipient: prepared.recipient, creds: prepared.creds, entry: prepared.entry,
    message: { type: 'document', document: { link: mediaUrl, filename: filename || 'document.pdf', caption: caption || undefined } },
  });
}

// The connection test: one real message, to a number the person types, over the
// workspace's own credentials. Tries Meta's pre-approved "hello_world" template
// first (it is the one message a business can send to someone who has never
// written to it, which is what a test to a staff phone is), and falls back to
// plain text if the template is not there (132001), which succeeds when that
// phone has messaged the business number in the last 24 hours. Sent as 'staff':
// it is a person pressing a button, and it works before automation is on —
// proving the connection is what lets automation be switched on at all.
// A refusal of the credentials here is reported AND handled like any other
// (automation, if on, goes off).
async function sendTestWhatsApp({ orgId, to }) {
  const parsed = phoneRules.parsePhone(to);
  if (!parsed.valid) {
    return { valid: false, reason: parsed.kind === 'empty'
      ? 'Enter the phone number to send the test message to.'
      : `That phone number cannot be used: ${parsed.message}` };
  }
  const base = {
    organization_id: orgId, channel: 'whatsapp', body: 'WhatsApp connection test', template: 'connection_test',
    related_type: null, related_id: null, provider: 'whatsapp_cloud_api',
  };
  const prepared = await prepareWhatsAppSend({ orgId, to, initiator: 'staff', customerId: null, base });
  if (prepared.result) {
    return { valid: false, reason: prepared.result.code === 'whatsapp_not_connected'
      ? 'WhatsApp is not connected. Save the phone number ID and access token first.'
      : prepared.result.reason };
  }
  const attempt = (message) => deliverWhatsApp({
    orgId, recipient: prepared.recipient, creds: prepared.creds, entry: prepared.entry, message });

  let result = await attempt({ type: 'template', template: { name: 'hello_world', language: { code: 'en_US' } } });
  if (result.status !== 'sent' && result.errorCode === 132001) {
    result = await attempt({ type: 'text', text: { body: 'Archta: this is a test message. Your WhatsApp connection is working.' } });
  }
  return result.status === 'sent'
    ? { valid: true }
    : { valid: false, reason: result.reason || 'WhatsApp did not accept the test message.' };
}

// ── Presentation ───────────────────────────────────────────────────────────
const stripTags = (html) => String(html).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();

const naira = (amount) => {
  const n = Number(amount || 0);
  return (n < 0 ? '-' : '') + '₦' + Math.abs(n).toLocaleString('en-NG', nairaDecimals(n));
};

// One shell for every transactional email, so a receipt and a reset link look
// like they came from the same company. Inline styles only — Gmail strips
// <style> blocks, and a receipt that renders as unstyled text reads as a scam.
function emailShell({ heading, intro, rows = [], body = '', ctaLabel, ctaUrl, footer }) {
  const rowsHtml = rows.length
    ? `<table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;border-collapse:collapse;margin:20px 0;font-size:14px">${
        rows.map(([label, value]) => `
          <tr>
            <td style="padding:9px 0;color:#6b6b6b;border-bottom:1px solid #ececec">${escapeHtml(label)}</td>
            <td style="padding:9px 0;text-align:right;color:#111;font-weight:600;border-bottom:1px solid #ececec">${escapeHtml(value)}</td>
          </tr>`).join('')
      }</table>`
    : '';

  const ctaHtml = ctaUrl
    ? `<p style="margin:26px 0"><a href="${escapeHtml(ctaUrl)}" style="display:inline-block;background:#0b0b0b;color:#c9a45c;text-decoration:none;padding:13px 24px;border-radius:4px;font-weight:600;font-size:14px;letter-spacing:.02em">${escapeHtml(ctaLabel || 'Open')}</a></p>
       <p style="margin:0;font-size:12px;color:#8a8a8a;word-break:break-all">Or paste this into your browser:<br>${escapeHtml(ctaUrl)}</p>`
    : '';

  return `<!doctype html><html><body style="margin:0;padding:0;background:#f5f3ef">
<table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;background:#f5f3ef;padding:32px 12px">
  <tr><td align="center">
    <table role="presentation" cellpadding="0" cellspacing="0" style="max-width:560px;width:100%;background:#fff;border:1px solid #e4e0d8;border-radius:8px;overflow:hidden">
      <tr><td style="background:#0b0b0b;padding:18px 28px">
        <span style="color:#c9a45c;font-size:12px;letter-spacing:.22em;text-transform:uppercase;font-family:Helvetica,Arial,sans-serif">Archta</span>
      </td></tr>
      <tr><td style="padding:30px 28px;font-family:Helvetica,Arial,sans-serif;color:#111">
        <h1 style="margin:0 0 12px;font-size:20px;font-weight:600">${escapeHtml(heading)}</h1>
        ${intro ? `<p style="margin:0;font-size:15px;line-height:1.6;color:#3c3c3c">${escapeHtml(intro)}</p>` : ''}
        ${rowsHtml}
        ${body}
        ${ctaHtml}
      </td></tr>
      <tr><td style="padding:16px 28px;background:#fafafa;border-top:1px solid #ececec;font-family:Helvetica,Arial,sans-serif;font-size:12px;color:#8a8a8a">
        ${escapeHtml(footer || 'Sent by Archta on behalf of your property developer.')}
      </td></tr>
    </table>
  </td></tr>
</table>
</body></html>`;
}

// SECTION 14 — customizable email content. The five types a workspace may
// override: receipt, portal_link, document_ready (all three actually wired
// into a live send below/at their call sites), plus overdue_reminder and
// welcome (configurable in Settings so a developer can prepare them ahead
// of time, but not yet wired to an automatic send — see routes/settings.js
// for why: the existing buyer-facing overdue channel is SMS by deliberate
// design, and this deployment's registration flow sends no email at all on
// purpose, per CLAUDE.md's "Sign-up and sign-in").
const EMAIL_TEMPLATE_TYPES = ['receipt', 'portal_link', 'overdue_reminder', 'document_ready', 'welcome'];

// {{key}} tokens only — anything not present in `variables` is left exactly
// as written rather than blanked, so a typo'd variable name in a saved
// template reads as "this didn't substitute" instead of silently vanishing.
// escape:false for the subject line (plain text, not HTML — escaping an
// apostrophe in a buyer's name would print the literal entity in an inbox);
// escape:true for the HTML body, the same reasoning every other buyer-name
// interpolation in this codebase already escapes for.
function substituteTemplateVariables(text, variables, { escape } = { escape: true }) {
  return String(text || '').replace(/\{\{\s*(\w+)\s*\}\}/g, (match, key) => {
    if (!Object.prototype.hasOwnProperty.call(variables, key)) return match;
    const value = String(variables[key] ?? '');
    return escape ? escapeHtml(value) : value;
  });
}

// Callers keep building their own default subject/html exactly as before
// (the `fallback` argument) — this only checks whether the workspace has
// SAVED its own template for this type and, if so, substitutes `variables`
// into IT instead. A workspace that never opens Settings → Email templates
// keeps getting the exact built-in email it always has.
async function resolveEmailContent(orgId, templateType, variables, fallback) {
  const { data: custom } = await supabaseAdmin
    .from('re_email_templates')
    .select('subject, body_html')
    .eq('organization_id', orgId)
    .eq('template_type', templateType)
    .maybeSingle();

  if (!custom) return fallback;

  return {
    subject: substituteTemplateVariables(custom.subject, variables, { escape: false }),
    html: substituteTemplateVariables(custom.body_html, variables, { escape: true }),
  };
}

module.exports = {
  sendEmail,
  sendPlatformEmail,
  sendSms,
  sendWhatsApp,
  sendWhatsAppDocument,
  sendTestWhatsApp,
  sendTestEmail,
  sendTestSms,
  resolveResendCredentials,
  resolveTermiiCredentials,
  smsAvailability,
  SMS_NEEDS_KEY,
  SMS_NEEDS_SENDER,
  resolveWhatsAppCredentials,
  whatsAppSecretsForOrg,
  whatsAppSignatureMatches,
  whatsAppInboundVerifiable,
  emailShell,
  normalizeNigerianPhone,
  naira,
  stripTags,
  // SECTION 14
  EMAIL_TEMPLATE_TYPES,
  substituteTemplateVariables,
  resolveEmailContent,
};
