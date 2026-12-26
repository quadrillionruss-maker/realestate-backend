// routes/webhooks.js — the endpoint Paystack posts to.
//
// handleRealEstateCharge() has existed since v1 and correctly settles an
// installment from a charge.success event. Nothing called it. A developer
// could generate a payment link, the buyer could pay, and the schedule would
// sit there untouched until someone re-recorded the payment by hand as if it
// were a bank transfer — which defeats the entire point of the integration.
//
// ── This route is UNAUTHENTICATED, and that is the whole problem ───────────
// Paystack does not hold a bearer token. What it does hold is HMAC-SHA512 of
// the exact request body, keyed with the Paystack secret. So:
//
//   1. The body is read RAW. JSON.parse then re-stringify does not round-trip
//      byte for byte — key order and whitespace both move — and the signature
//      is over bytes. server.js therefore mounts express.raw() here, BEFORE
//      the global express.json().
//   2. The signature is compared in constant time. A byte-by-byte early exit
//      leaks the correct prefix to anyone willing to time it.
//   3. Only then is the body parsed. charge.success settles an installment;
//      refund.processed and charge.dispute.* are recorded, flag the payment and
//      file an owner task, and never void anything (paystackEventService.js,
//      audit C3-M2). Every other event is acknowledged and ignored.
//
// ── Why it answers 200 to almost everything ───────────────────────────────
// Paystack retries any non-2xx with backoff for hours. A 500 caused by a bug
// in our handler becomes a stream of retries of an event we will never
// process. So a verified event is acknowledged once it has been *received*;
// failures after that point are logged and dealt with here, not by making
// Paystack shout. An UNVERIFIED request is a different matter and gets a 401.

const express = require('express');
const env = require('../config/env');
const {
  settlePaystackCharge, verifyWebhookSignature, parseInstallmentReference,
} = require('../services/paystackService');
const clientErrors = require('../services/clientErrorService');
const paystackEvents = require('../services/paystackEventService');
const { supabaseAdmin } = require('../middleware/orgContext');
const { onPaymentRecorded } = require('../services/paymentEvents');
const { auditSystem } = require('../services/auditService');
const { handleInboundMessage, resolveOrgByPhoneNumberId } = require('../services/whatsappBotService');
const { whatsAppSecretsForOrg, whatsAppSignatureMatches } = require('../services/notificationService');

const router = express.Router();

// A class of Postgres error that will fail EXACTLY the same way no matter
// how many times Paystack retries it — a malformed or impossible event, not
// a transient database hiccup. See the catch block below for why these get a
// 200 instead of the usual 500.
const PERMANENT_PG_ERROR_CODES = new Set([
  '23514', // check_violation — a value the schema flatly refuses
  '23502', // not_null_violation — a required field the event never carried
  '22P02', // invalid_text_representation — a value that doesn't even parse as its column's type
]);

// Files a verified charge the deployment could not place (or could not fully
// process) in the admin server-errors feed. The feed masks emails and long digit
// runs, stores the matched route pattern and dedupes identical messages for ten
// minutes, so a Paystack retry storm writes one row. The status is the one
// actually answered — 200 — because the point is that a 200 is not a clean bill
// of health. Fire-and-forget: the response has already gone.
function reportDroppedCharge(req, what, orgId) {
  const feedReq = { method: 'POST', baseUrl: req.baseUrl, route: req.route, orgId: orgId || null };
  clientErrors.reportServerError({
    req: feedReq,
    err: new Error('Paystack webhook acknowledged with 200 but did not record ' + what + ' - needs a human'),
    statusCode: 200,
  }).catch(() => {});
}

// A raise in re_record_provider_event (127) about the event itself — an invalid
// event, a reservation or payment that is gone — fails the same way on every retry.
const PERMANENT_EVENT_ERROR_CODES = new Set([...PERMANENT_PG_ERROR_CODES, 'P0001', 'P0002']);

// refund.processed and charge.dispute.* (audit C3-M2). Same answer rules as
// charge.success: the writes happen BEFORE the 200, a transient failure is a 500
// so Paystack delivers again (the event row makes a redelivery a no-op and the
// task is filed once by its title), and a failure that would repeat forever is
// acknowledged and put in front of a human.
async function handleRefundOrDispute(req, res, event, verification) {
  let result;
  try {
    result = await paystackEvents.handleProviderEvent(event, verification);
  } catch (err) {
    console.error('[webhook] failed to record a Paystack', event.event, 'event:', err.message);
    if (env.isDev) console.error(err.stack);
    if (PERMANENT_EVENT_ERROR_CODES.has(err.code)) {
      reportDroppedCharge(req, 'a refund or dispute it could not record (rejected by the database)', null);
      return res.status(200).json({ received: true });
    }
    return res.status(500).json({ error: 'Could not record this event yet.' });
  }

  res.status(200).json({ received: true });
  if (!result.owned) return;
  if (result.outcome === 'unparseable') {
    reportDroppedCharge(req, 'a refund or dispute whose reference carries no installment id', null);
  } else if (result.outcome === 'unknown_schedule') {
    reportDroppedCharge(req, 'a refund or dispute for an installment that does not exist or has been deleted', null);
  } else if (result.outcome === 'org_mismatch') {
    reportDroppedCharge(req, 'a refund or dispute signed with one workspace\'s Paystack key for another workspace\'s installment', null);
  }
}

router.post('/paystack', async (req, res) => {
  // express.raw leaves a Buffer here. If some other body parser got there
  // first, this is an object and the signature can no longer be verified —
  // fail closed rather than trusting an unverifiable event.
  if (!Buffer.isBuffer(req.body)) {
    console.error('[webhook] raw body missing — check middleware order in server.js');
    return res.status(500).json({ error: 'Webhook misconfigured.' });
  }

  // One shared endpoint, signed by the platform's Paystack key or by a
  // workspace's own. verifyWebhookSignature tries the platform key first (no
  // database read), and otherwise checks ONLY the key of the workspace whose
  // installment the body names (audit C1-L6 — it used to decrypt every
  // workspace's key on every request). Nothing in the body is trusted until a
  // key matches; see that function's own comment.
  //
  // verifyWebhookSignature returns { verified, matchedOrgId }, not a bare
  // boolean — an object is always truthy in JS, so `!(await ...)` here would
  // silently stop rejecting anything at all. `.verified` is read explicitly,
  // and the WHOLE object is carried forward to settlePaystackCharge below,
  // which needs `.matchedOrgId` to refuse a workspace-key-signed event that
  // names a different org's schedule (see that function's own comment).
  //
  // A lookup that FAILED (the database, or a workspace key that cannot be
  // decrypted) is a 503, never a 401: Paystack delivers again, and an
  // unreadable key is put in the admin error feed, because every payment into
  // that workspace's account is waiting on a human.
  let verification;
  try {
    verification = await verifyWebhookSignature(req.body, req.headers['x-paystack-signature']);
  } catch (err) {
    console.error('[webhook] could not verify a Paystack request yet:', err.message);
    if (err.code === 'PAYSTACK_KEY_UNREADABLE') {
      clientErrors.reportServerError({
        req: { method: 'POST', baseUrl: req.baseUrl, route: req.route, orgId: err.orgId || null },
        err: new Error('Paystack webhook answered 503: the workspace\'s own Paystack key cannot be decrypted, so its payments cannot be verified - check CREDENTIALS_ENCRYPTION_KEY or re-enter the key'),
        statusCode: 503,
      }).catch(() => {});
    }
    return res.status(503).json({ error: 'Could not verify this event yet.' });
  }
  if (!verification.verified) {
    console.warn('[webhook] rejected an unsigned or mis-signed Paystack request');
    return res.status(401).json({ error: 'Invalid signature.' });
  }

  let event;
  try {
    event = JSON.parse(req.body.toString('utf8'));
  } catch {
    return res.status(400).json({ error: 'Body is not valid JSON.' });
  }

  // Audit C3-L1: a test-mode event is not money. On a production server it is
  // acknowledged (a retry would not change it) and acted on in no way at all,
  // charge.success included. Test keys are also left out of the signature check
  // there, so this is the second wall, not the first.
  if (paystackEvents.refuseTestModeEvent(event)) {
    console.warn('[webhook] ignored a Paystack TEST-mode event on a production server');
    reportDroppedCharge(req, 'a Paystack test-mode event (refused on a production server)', verification.matchedOrgId);
    return res.status(200).json({ received: true });
  }

  // Audit C3-M2: refunds and disputes are recorded, the payment flagged and an
  // owner task filed. Nothing is voided.
  if (paystackEvents.HANDLED_EVENTS.has(event.event)) {
    return handleRefundOrDispute(req, res, event, verification);
  }

  if (event.event !== 'charge.success') {
    // Nothing durable to write for any other event type — safe to acknowledge
    // immediately, same as before.
    return res.status(200).json({ received: true });
  }

  const reference = event.data?.reference;

  // settlePaystackCharge says what actually happened — recorded by THIS call,
  // a duplicate, or one of the cases that drop money on the floor — so the
  // post-payment chain (receipt PDF, commission accrual, buyer email/SMS,
  // audit entry) runs exactly once per real payment. It used to be decided by
  // a pre-check here ("is there already a row?"), which two concurrent
  // deliveries of one event both passed: neither row existed yet, so both ran
  // the whole chain. `inserted` comes from the insert itself (migrations/104's
  // `on conflict`, or the 23505 on the pre-104 path), so the loser knows.
  let result;
  try {
    // The ack below happens only after this settles, on purpose: acking first
    // and writing after (the previous design) meant a transient DB error here
    // permanently lost a real payment, because Paystack never retries an
    // event it already got a 200 for. Duplicate deliveries are handled inside
    // (the row exists / the insert conflicts → `inserted: false`, not a
    // throw), so retrying a slow-but-eventually-successful write is safe.
    //
    // `verification` is passed through so the cross-workspace org-binding
    // check inside can actually run — omitting it defaults to no check at all.
    result = await settlePaystackCharge(event, verification);
  } catch (err) {
    // err.message only — a raw Postgres error's .detail/.hint frequently
    // quotes the offending row's actual values (a buyer's email, a phone
    // number) back verbatim, and this log line has no business carrying that
    // into wherever these logs end up retained.
    console.error('[webhook] failed to record charge.success, asking Paystack to retry:', err.message);
    if (env.isDev) console.error(err.stack);

    // A check/not-null/invalid-type violation on THIS event will fail
    // identically forever — Paystack would otherwise retry an event that can
    // never succeed for hours, which is worse than the alternative: log it
    // loudly, leave a clear trail for a human, and stop the retry storm with
    // a 200. Anything else (a dropped connection, a momentary timeout) keeps
    // returning 500 exactly as before, because those genuinely might succeed
    // on the next attempt.
    if (PERMANENT_PG_ERROR_CODES.has(err.code)) {
      console.error(
        '[webhook] PERMANENT failure (pg code %s) for reference %s — acknowledging to stop Paystack retries; this payment was NOT recorded and needs manual review. %s',
        err.code, reference, err.message
      );
      let scheduleOrgId = null;
      try {
        const parsed = parseInstallmentReference(reference);
        const { data: scheduleOrg } = parsed
          ? await supabaseAdmin
              .from('re_installment_schedule')
              .select('organization_id')
              .eq('id', parsed.scheduleId)
              .maybeSingle()
          : { data: null };
        scheduleOrgId = scheduleOrg?.organization_id || null;
        // Only writeable if the org can actually be established — same
        // reasoning as the side-effect catch block below: an audit row with
        // no organization_id is noise in a table whose whole value is that
        // every row traces to a workspace.
        if (scheduleOrgId) {
          await auditSystem({
            orgId: scheduleOrgId,
            action: 'webhook.charge_failed_permanently',
            entityType: 're_payments',
            summary: `Paystack charge.success for ${reference} failed permanently (${err.code}) and was NOT recorded — needs manual review`,
            metadata: { reference, pg_code: err.code, message: err.message },
          });
        }
      } catch (auditErr) {
        console.error('[webhook] could not even write the manual-review audit entry:', auditErr.message);
      }
      reportDroppedCharge(req, 'a charge it could not record (rejected by the database)', scheduleOrgId);
      return res.status(200).json({ received: true });
    }

    return res.status(500).json({ error: 'Could not record this payment yet.' });
  }

  // The payment is durably in the database (or this reference genuinely is
  // not ours, or is one we deliberately cannot place) — safe to acknowledge
  // now. Everything from here is best-effort side-effects around money that
  // is already safely recorded: a failure in the receipt, the commission
  // accrual or the buyer notification must never turn an already-recorded
  // payment into a Paystack retry.
  res.status(200).json({ received: true });
  if (!result.owned) return;

  // A verified charge.success that names an installment this deployment cannot
  // place. It is acknowledged — retrying never helps, Paystack would hammer us
  // for hours — but acknowledged is not the same as silent: the buyer paid
  // somebody, and the only other trace is a log line. The admin server-errors
  // feed is where an operator looks. The message is a fixed sentence per
  // reason (never the reference: it embeds a schedule id), so the feed's own
  // masking and ten-minute dedupe apply as for any other 5xx entry.
  if (result.outcome === 'unparseable') {
    reportDroppedCharge(req, 'a charge whose reference carries no installment id', null);
    return;
  }
  if (result.outcome === 'unknown_schedule') {
    reportDroppedCharge(req, 'a charge for an installment that does not exist or has been deleted', null);
    return;
  }
  if (result.outcome === 'org_mismatch') {
    reportDroppedCharge(req, 'a charge signed with one workspace\'s Paystack key for another workspace\'s installment', null);
    return;
  }

  if (!result.inserted) {
    // A retry of an event already durably recorded, or a concurrent delivery
    // that lost the race — acknowledged above, but the receipt / commission /
    // notification / audit chain must run exactly once per real payment, not
    // once per delivery attempt.
    console.info('[webhook] charge.success for', reference, 'was already recorded — skipping side effects on this delivery');
    return;
  }

  try {
    // A charge settled in a currency other than NGN is recorded — the money
    // is real — and flagged for review on the row (migrations/104). The audit
    // entry is the trail a person actually reads.
    if (result.reviewReason) {
      await auditSystem({
        orgId: result.orgId,
        action: 'webhook.charge_needs_review',
        entityType: 're_payments',
        entityId: result.paymentId,
        summary: `Paystack settled a charge in ${result.currency}, not NGN — recorded as received and flagged for review`,
        metadata: { reference, currency: result.currency, payment_id: result.paymentId },
      });
    }
    if (result.scheduleUpdateFailed) {
      reportDroppedCharge(req, 'a recorded payment whose installment status could not be updated', result.orgId);
    }

    // The same post-payment work as for a manually recorded transfer —
    // receipt, commission, notification, audit.
    await onPaymentRecorded({
      orgId: result.orgId,
      paymentId: result.paymentId,
      source: 'paystack',
      overpayment: result.overpayment,
    });
  } catch (err) {
    // The response has already gone, so there is nowhere to surface this but
    // the log. Shout: this is the class of failure that otherwise reaches the
    // developer as a buyer insisting they paid. It is deliberately NOT written
    // to re_audit_log — the org this event belonged to is exactly what we
    // failed to establish, and an audit row with no organization_id is noise
    // in a table whose value is that every row can be traced to a workspace.
    console.error('[webhook] failed processing charge.success side effects:', err.message);
    if (env.isDev) console.error(err.stack);
  }
});

// ── WhatsApp (SECTION 9) ─────────────────────────────────────────────────
// Meta's one-time verification handshake, run when the webhook URL is first
// entered into the Meta App dashboard (and whenever it's re-verified) — a
// GET carrying hub.mode/hub.verify_token/hub.challenge as QUERY PARAMS, so
// this needs no body parsing at all, raw or otherwise. Echoing back
// hub.challenge is what tells Meta "yes, I am the owner of this URL";
// anything else (a wrong or missing token) is refused.
router.get('/whatsapp', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  if (mode === 'subscribe' && env.whatsapp.verifyToken && token === env.whatsapp.verifyToken) {
    return res.status(200).send(challenge);
  }
  return res.status(403).json({ error: 'Verification failed.' });
});

// Meta requires a fast 2xx ack regardless of what the message turns out to
// need — same shape as the Paystack handler above: acknowledge once the
// event is durably understood, then do the actual work (looking up the
// buyer, classifying intent, replying) as best-effort afterward, so a slow
// OpenAI call or a WhatsApp send failure never turns into Meta re-delivering
// the same inbound message.
//
// UNAUTHENTICATED, same reasoning as /paystack: Meta does not hold a bearer
// token; Meta's X-Hub-Signature-256 is the proof.
//
// Audit C2-H1 (Phase 2 #17) — WHOSE secret. A delivery is for the number(s)
// its changes name (metadata.phone_number_id); each number belongs to exactly
// one workspace (migrations/123), and only THAT workspace's App Secret — or,
// for a workspace with none of its own, the platform's — may have signed it
// (notificationService.whatsAppSecretsForOrg). It used to be checked against
// every secret any workspace had saved, so workspace A could sign a forged
// STOP for workspace B's buyer with a "secret" it typed in itself; and a
// deployment with no secret anywhere took unsigned messages.
//
//   * The body is parsed first only to read which numbers it names. Nothing
//     acts on it before its signature is checked against those numbers.
//   * Only the changes for numbers whose workspace's secret matched are acted
//     on. Nothing verified at all → 401. A lookup that failed (and nothing
//     else verified) → 503, so Meta delivers it again rather than losing it.
router.post('/whatsapp', async (req, res) => {
  const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.from(JSON.stringify(req.body || {}));

  let body;
  try {
    body = JSON.parse(rawBody.toString('utf8'));
  } catch {
    return res.status(400).json({ error: 'Body is not valid JSON.' });
  }

  const changes = [];
  for (const entry of (Array.isArray(body?.entry) ? body.entry : [])) {
    for (const change of (Array.isArray(entry?.changes) ? entry.changes : [])) {
      const value = change?.value || {};
      const phoneNumberId = String(value.metadata?.phone_number_id || '').trim();
      if (phoneNumberId) changes.push({ phoneNumberId, value });
    }
  }

  const signature = req.headers['x-hub-signature-256'];
  const verifiedOrgByNumber = new Map();
  let lookupFailed = false;
  for (const phoneNumberId of new Set(changes.map((c) => c.phoneNumberId))) {
    try {
      const orgId = await resolveOrgByPhoneNumberId(phoneNumberId);
      if (!orgId) continue;
      const secrets = await whatsAppSecretsForOrg(orgId);
      if (secrets.some((secret) => whatsAppSignatureMatches(rawBody, signature, secret))) {
        verifiedOrgByNumber.set(phoneNumberId, orgId);
      }
    } catch (err) {
      lookupFailed = true;
      console.error('[webhook] could not check a WhatsApp delivery:', err.message);
    }
  }

  if (!verifiedOrgByNumber.size) {
    if (lookupFailed) return res.status(503).json({ error: 'Temporarily unable to verify this delivery.' });
    console.warn('[webhook] refused a WhatsApp delivery: not signed by the App Secret of the workspace its number belongs to');
    return res.status(401).json({ error: 'Invalid signature.' });
  }

  res.status(200).json({ received: true });

  try {
    for (const { phoneNumberId, value } of changes) {
      const orgId = verifiedOrgByNumber.get(phoneNumberId);
      if (!orgId) continue; // a number this delivery was not verified for
      { // this change's messages
        for (const message of (Array.isArray(value.messages) ? value.messages : [])) {
          // Only plain text is handled — a buyer sending a voice note or an
          // image gets no reply rather than a crash on a field that isn't
          // there; message.text is absent for every other message type.
          const text = message.text?.body;
          if (!phoneNumberId || !message.from || !text) continue;

          // AUDIT FIX (NF12) — a redelivery of the same webhook payload
          // (a Meta retry, a multi-subscription edge case) would otherwise
          // be processed a second time — a second real Paystack transaction
          // and a second WhatsApp send for one "PAY". The insert's own
          // primary-key conflict is the dedup: if this exact message.id has
          // been seen before, skip it; a message with no id at all (should
          // not happen per Meta's spec, but this must not crash if it does)
          // is processed rather than silently dropped.
          if (message.id) {
            const { error: dedupErr } = await supabaseAdmin
              .from('re_processed_whatsapp_messages')
              .insert({ message_id: message.id });
            if (dedupErr) {
              if (dedupErr.code === '23505') continue; // already processed
              console.warn('[webhook] could not record WhatsApp message id, processing anyway:', dedupErr.message);
            }
          }

          await handleInboundMessage({ orgId, phoneNumberId, from: message.from, text });
        }
      }
    }
  } catch (err) {
    console.error('[webhook] failed processing inbound WhatsApp message:', err.message);
  }
});

module.exports = router;
// Attached to the exported router purely for the offline test suite — see
// reservations.js's identical pattern for stripFinancials.
module.exports.PERMANENT_PG_ERROR_CODES = PERMANENT_PG_ERROR_CODES;
