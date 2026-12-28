// paystackService.js — the only file in this module that knows Paystack exists.
//
// Every transaction reference is namespaced `REINST-<schedule uuid>-<timestamp>`.
// That namespacing means handleRealEstateCharge() can be called from a webhook
// shared with another product on the same Paystack account: it returns false
// for references it does not own, so the other product's logic proceeds
// untouched, and no second endpoint is needed.

const crypto = require('crypto');
const env = require('../config/env');
const { supabaseAdmin } = require('../middleware/orgContext');
const { isPastDue, lagosToday } = require('./overdueService');
const { addDays, isBareDate } = require('../utils/lagosTime');
const { isInstallmentPlan, reservationOfScheduleRow } = require('./saleKind');
const { decrypt } = require('../utils/credentials');
const { applyVatToPayment } = require('./vatService');
const creditScoreService = require('./creditScoreService');
const defaultRiskService = require('./defaultRiskService');
const contactTimingService = require('./contactTimingService');

const PAYSTACK_BASE = 'https://api.paystack.co';
const REFERENCE_PREFIX = 'REINST-';

// ── Per-workspace keys ───────────────────────────────────────────────────
// A workspace with its own Paystack account uses ITS key for every payment
// operation; one that has never configured one keeps using the platform's
// own PAYSTACK_SECRET_KEY, exactly as before this feature existed.
//
// Audit C3-L1: a production server never uses a Paystack TEST key. A test-mode
// charge is not money, and its webhook is refused (paystackEventService.
// refuseTestModeEvent), so a payment link made with one would take a "payment"
// the schedule never sees. Refused with a clear 503, never replaced by another
// key — the platform's key would settle a workspace's money into the wrong business.
function isPaystackTestKey(key) {
  return /^(sk|pk)_test_/i.test(String(key || '').trim());
}

function testKeysRefused() {
  return env.nodeEnv === 'production';
}

function testKeyRefusal(own) {
  return Object.assign(new Error(own
    ? 'This workspace\'s Paystack key is a TEST key. Live payments need the live secret key (sk_live_…): update it in Settings → Payments.'
    : 'Online payments are unavailable: the platform\'s Paystack key is a test key. Contact support.'), {
    statusCode: 503, code: 'PAYSTACK_TEST_KEY',
  });
}

async function resolvePaystackSecretKey(orgId) {
  const key = await resolveConfiguredSecretKey(orgId);
  if (key && testKeysRefused() && isPaystackTestKey(key.value)) throw testKeyRefusal(key.own);
  return key ? key.value : null;
}

async function resolveConfiguredSecretKey(orgId) {
  const { data, error } = await supabaseAdmin
    .from('re_org_settings')
    .select('paystack_secret_key_encrypted')
    .eq('organization_id', orgId)
    .maybeSingle();
  // Audit C1-L6: a read that FAILED is not "this workspace has no key of its own".
  // Reading it that way fell back to the platform key on a transient database
  // error — a payment link for a workspace with its own Paystack account, made
  // on the platform's, settles a buyer's money into the wrong business.
  if (error) {
    throw Object.assign(new Error('This workspace\'s payment settings could not be read. Try again shortly.'), {
      statusCode: 503, code: 'PAYSTACK_KEY_LOOKUP_FAILED',
    });
  }

  if (data?.paystack_secret_key_encrypted) {
    try {
      return { value: decrypt(data.paystack_secret_key_encrypted), own: true };
    } catch (err) {
      // Decryption failing (a bad CREDENTIALS_ENCRYPTION_KEY, a corrupted
      // row) must not silently fall back to charging through the PLATFORM's
      // own Paystack account on this org's behalf — that would settle a
      // buyer's money into the wrong business. Fail the payment instead.
      console.error('[re-paystack] could not decrypt org Paystack key:', err.message);
      throw Object.assign(new Error('This workspace\'s Paystack key could not be read. Contact support.'), { statusCode: 500, code: 'PAYSTACK_KEY_UNREADABLE' });
    }
  }
  return env.paystack.secretKey ? { value: env.paystack.secretKey, own: false } : null;
}

// ── The webhook: find the workspace first, then check only its key ─────────
// Audit C1-L6 (Phase 3, Batch E). An incoming event carries no organization_id
// that can be trusted before its signature is, and one shared endpoint receives
// events signed by the platform's key and by every workspace that has its own.
// The previous design tried EVERY stored key: each webhook — a forged one
// included — decrypted every workspace's Paystack secret into memory, and the
// work grew with the number of workspaces. Now:
//
//   1. The platform key is tried first, with no database read at all — the
//      common case, every workspace with no key of its own.
//   2. Otherwise the installment reference in the body (the same field the
//      handler will act on — data.reference for charge.success, the transaction
//      reference for a refund or dispute) names ONE installment. One read finds
//      its workspace; only that workspace's key is decrypted and compared.
//   3. Anything else — no REINST reference, an unknown installment, a workspace
//      with no key of its own, a key that does not match — is not verified (401).
//
// The cost the old comment warned about is accepted deliberately: an unsigned
// request can now cause one indexed primary-key read of one column. It is bounded
// by the global rate limiter and learns nothing — the answer is the same 401
// whether the installment exists or not. The comparison stays constant-time.
//
// matchedOrgId keeps its meaning: the workspace whose OWN key signed the event
// (null for the platform key). settlePaystackCharge and the refund/dispute
// handler still refuse an event whose reference names another workspace's
// installment, so a key matching is never, by itself, a licence to settle.
//
// The installment is read WITHOUT the live filter (supabaseRaw), and only its
// organization_id: a payment made on a link whose installment was deleted later
// must still verify, so it reaches the "unknown installment" path that puts it in
// front of a human — not a 401 Paystack retries for hours that nobody ever sees.
//
// A database error, or a workspace key that cannot be decrypted, THROWS:
// routes/webhooks.js answers 503 so Paystack delivers again, and files the second
// in the admin error feed. Neither is ever read as "not signed".
//
// In production a TEST key is left out (audit C3-L1): Paystack signs test-mode
// events with the test secret, so leaving it out refuses them at the signature.
const warnedTestKeyOwners = new Set();
function skipTestKey(key, orgId) {
  if (!testKeysRefused() || !isPaystackTestKey(key)) return false;
  const owner = orgId || 'platform';
  if (!warnedTestKeyOwners.has(owner)) {
    warnedTestKeyOwners.add(owner);
    console.warn('[re-paystack] a Paystack TEST key is configured on a production server and is ignored'
      + (orgId ? ' (one workspace\'s own key)' : ' (the platform key)'));
  }
  return true;
}

function signatureMatches(key, rawBody, provided) {
  const expected = Buffer.from(crypto.createHmac('sha512', key).update(rawBody).digest('hex'), 'utf8');
  return expected.length === provided.length && crypto.timingSafeEqual(expected, provided);
}

// The installment the event names, read the way its handler will read it. Pure.
// null when the body is not JSON or names no REINST installment.
function webhookScheduleId(rawBody) {
  let event;
  try { event = JSON.parse(Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody)); } catch { return null; }
  const data = event && typeof event.data === 'object' && event.data ? event.data : {};
  const tx = data.transaction && typeof data.transaction === 'object' ? data.transaction : {};
  const reference = event?.event === 'charge.success'
    ? data.reference
    : (data.transaction_reference || tx.reference || data.reference);
  const parsed = typeof reference === 'string' ? parseInstallmentReference(reference.trim()) : null;
  return parsed ? parsed.scheduleId : null;
}

async function webhookWorkspaceOf(scheduleId) {
  const { supabaseRaw } = require('../middleware/orgContext');
  const { data, error } = await supabaseRaw
    .from('re_installment_schedule')
    .select('organization_id')
    .eq('id', scheduleId)
    .maybeSingle();
  if (error) throw Object.assign(new Error('Could not look up the installment this webhook names.'), { statusCode: 503, code: 'WEBHOOK_LOOKUP_FAILED' });
  return data?.organization_id || null;
}

async function webhookKeyOf(orgId) {
  const { data, error } = await supabaseAdmin
    .from('re_org_settings')
    .select('paystack_secret_key_encrypted')
    .eq('organization_id', orgId)
    .maybeSingle();
  if (error) throw Object.assign(new Error('Could not read the Paystack key of the workspace this webhook names.'), { statusCode: 503, code: 'WEBHOOK_LOOKUP_FAILED' });
  if (!data?.paystack_secret_key_encrypted) return null;
  let key;
  try {
    key = decrypt(data.paystack_secret_key_encrypted);
  } catch (err) {
    console.error('[re-paystack] a workspace Paystack key could not be decrypted; its webhooks cannot be verified:', err.message);
    throw Object.assign(new Error('A workspace\'s own Paystack key could not be read, so a webhook signed with it cannot be verified.'), {
      statusCode: 503, code: 'PAYSTACK_KEY_UNREADABLE', orgId,
    });
  }
  return key && !skipTestKey(key, orgId) ? key : null;
}

//   { verified: false, matchedOrgId: null }        — not signed by a key this deployment knows
//   { verified: true,  matchedOrgId: null }        — the PLATFORM key matched
//   { verified: true,  matchedOrgId: '<uuid>' }     — that workspace's own key matched
// An object is always truthy: callers read `.verified`.
async function verifyWebhookSignature(rawBody, signatureHeader) {
  const NOT = { verified: false, matchedOrgId: null };
  if (!signatureHeader) return NOT;
  const provided = Buffer.from(String(signatureHeader), 'utf8');

  const platform = env.paystack.secretKey;
  if (platform && !skipTestKey(platform, null) && signatureMatches(platform, rawBody, provided)) {
    return { verified: true, matchedOrgId: null };
  }

  const scheduleId = webhookScheduleId(rawBody);
  if (!scheduleId) return NOT;
  const orgId = await webhookWorkspaceOf(scheduleId);
  if (!orgId) return NOT;
  const key = await webhookKeyOf(orgId);
  if (!key || !signatureMatches(key, rawBody, provided)) return NOT;
  return { verified: true, matchedOrgId: orgId };
}

// The Settings "test these keys" button. A read-only, no-side-effect call
// that only succeeds with a genuinely valid secret key — listing (at most)
// one transaction creates nothing and costs nothing, unlike initializing a
// real charge just to see if the key works.
async function verifyPaystackKey(secretKey) {
  if (!secretKey) return { valid: false, reason: 'No key provided.' };
  if (testKeysRefused() && isPaystackTestKey(secretKey)) {
    return { valid: false, reason: 'This is a Paystack TEST key. This server takes live payments only: use the live secret key (sk_live_…).' };
  }

  let response;
  try {
    response = await fetch(`${PAYSTACK_BASE}/transaction?perPage=1`, {
      headers: { Authorization: `Bearer ${secretKey}` },
      signal: AbortSignal.timeout(10_000),
    });
  } catch (err) {
    return { valid: false, reason: 'Paystack is not responding right now. Try again shortly.' };
  }

  if (response.status === 401) return { valid: false, reason: 'Paystack rejected this key — check it was copied in full.' };
  const json = await response.json().catch(() => ({}));
  if (!response.ok || json.status === false) {
    return { valid: false, reason: json.message || `Paystack returned ${response.status}.` };
  }
  return { valid: true };
}

// A schedule id is a UUID, which itself contains '-'. Splitting the reference
// on '-' therefore yields a UUID fragment, not the id — match the whole shape
// instead.
const REFERENCE_PATTERN = /^REINST-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})-(\d+)$/i;

const buildReference = (scheduleId) => `${REFERENCE_PREFIX}${scheduleId}-${Date.now()}`;

const isRealEstateReference = (reference) =>
  typeof reference === 'string' && reference.startsWith(REFERENCE_PREFIX);

function parseInstallmentReference(reference) {
  const match = REFERENCE_PATTERN.exec(String(reference || ''));
  return match ? { scheduleId: match[1], issuedAt: Number(match[2]) } : null;
}

const { isUndated } = require('../utils/paidDate');
const { toKobo, toNaira } = require('../utils/money');
const { parseNaira } = require('../utils/amount');

// ── Recompute one installment's status from the payments recorded against it ──
// Single source of truth for "is this installment settled", shared by the
// webhook and by manually recorded bank transfers. Partial payments are common
// (a buyer sends ₦400k of a ₦500k due), so an installment only flips to paid
// once the payments actually cover the amount due.
// The paid_at of the payment that, taken in date order, first brought the
// total to the amount due. Kobo throughout; ties keep the order given. Pure.
// What THIS payment adds above the amount due, in kobo. Once an installment is
// covered, every further payment on it is excess in full — and only in full:
// the earlier excess is not counted again. `prior + amount − due` (the formula
// this replaced, in Node and in migrations 094/104) counted it a second time, so a
// ₦100k payment onto an installment already overpaid by ₦100k recorded ₦200k of
// credit, which reallocation could then spend. The SQL functions use the same
// formula (migrations/126, 128). Pure.
function excessKoboOf(priorKobo, amountKobo, dueKobo) {
  return Math.max(0, amountKobo - Math.max(0, dueKobo - priorKobo));
}

function coveredAt(payments, amountDue) {
  const dueKobo = toKobo(amountDue || 0);
  const dated = (payments || []).filter((p) => p && p.paid_at)
    .map((p, i) => ({ p, i, t: Date.parse(p.paid_at) }))
    .filter((x) => Number.isFinite(x.t))
    .sort((a, b) => a.t - b.t || a.i - b.i);
  let sum = 0;
  for (const { p } of dated) {
    sum += toKobo(p.amount || 0);
    if (sum >= dueKobo) return new Date(Date.parse(p.paid_at)).toISOString();
  }
  return null;
}

// Audit C1-L6: every read and write here is checked. A failed status update used
// to be ignored — the payment was recorded and the installment silently kept
// reading "overdue", so reminders went on chasing money already paid — and a
// failed read of the installment was reported as "Installment not found". Sums
// are integer kobo (a float sum of naira strings drifts), naira at the edge.
// A paid installment's paid_at once an imported payment has been given its date: when the
// money that covered it arrived, or null while any part of that is still undated.
async function dateCoveredInstallment(orgId, scheduleId) {
  const { data: schedule, error } = await supabaseAdmin
    .from('re_installment_schedule').select('id, amount_due, status')
    .eq('organization_id', orgId).eq('id', scheduleId).maybeSingle();
  if (error) throw error;
  if (!schedule || schedule.status !== 'paid') return;
  const { data: payments, error: payErr } = await supabaseAdmin
    .from('re_payments').select('amount, paid_at').eq('schedule_id', scheduleId).is('voided_at', null);
  if (payErr) throw payErr;
  const paidAt = (payments || []).some(isUndated) ? null : coveredAt(payments, schedule.amount_due);
  const { error: upErr } = await supabaseAdmin
    .from('re_installment_schedule').update({ paid_at: paidAt }).eq('id', scheduleId).eq('organization_id', orgId);
  if (upErr) throw upErr;
}

async function applyPaymentsToSchedule(scheduleId) {
  const { data: schedule, error: schedErr } = await supabaseAdmin
    .from('re_installment_schedule')
    .select('id, amount_due, status, due_date, waived_before_payment, re_installment_plans(re_reservations(property_type))')
    .eq('id', scheduleId)
    .maybeSingle();
  if (schedErr) throw schedErr;
  if (!schedule) throw Object.assign(new Error('Installment not found'), { statusCode: 404 });

  const { data: payments, error: payErr } = await supabaseAdmin
    .from('re_payments')
    .select('amount, paid_at')
    .eq('schedule_id', scheduleId)
    .is('voided_at', null);
  if (payErr) throw payErr;

  const totalPaidKobo = (payments || []).reduce((sum, p) => sum + toKobo(p.amount || 0), 0);
  const covered = totalPaidKobo >= toKobo(schedule.amount_due);

  // Compare in kobo: 0.1 + 0.2 >= 0.3 is false in floating point.
  if (covered && schedule.status !== 'paid') {
    const { error: upErr } = await supabaseAdmin
      .from('re_installment_schedule')
      // AUDIT FIX (F5) — nothing at the API is SUPPOSED to let a payment
      // land on a waived row (routes/payments.js's own check, F4's fix to
      // initInstallmentPayment), but a link generated before a waive and
      // completed after one still can (see migrations/085's own header).
      // waived_before_payment remembers that this row was 'waived' the
      // instant before this payment covered it, so voiding the payment
      // later can tell "was pending/overdue" apart from "was waived" —
      // both look identical once status says 'paid'.
      // paid_at is WHEN the money that covered it arrived (C1-M9) — the
      // payment whose paid_at, in date order, took the total to amount_due —
      // not when this ran. creditScoreService compares it with the due date,
      // so a transfer received on time and typed in late now reads on time.
      .update({ status: 'paid', paid_at: (payments || []).some(isUndated) ? null : coveredAt(payments, schedule.amount_due) || new Date().toISOString(), waived_before_payment: schedule.status === 'waived' })
      .eq('id', scheduleId);
    if (upErr) throw upErr;
  } else if (!covered && schedule.status === 'paid') {
    // Only reachable by voiding the payment(s) that made this row paid — a
    // payment is never otherwise removed once recorded. Reverts to whatever
    // this row would read as had it never been paid in the first place —
    // 'waived' if that's genuinely what it was (AUDIT FIX F5), otherwise
    // whichever of pending/overdue the due date says now.
    const { error: upErr } = await supabaseAdmin
      .from('re_installment_schedule')
      .update(
        schedule.waived_before_payment
          ? { status: 'waived', paid_at: null, waived_before_payment: false }
          // An outright sale's row is a pay-by date, never overdue (saleKind.js).
          : { status: isPastDue(schedule.due_date) && isInstallmentPlan(reservationOfScheduleRow(schedule)) ? 'overdue' : 'pending', paid_at: null }
      )
      .eq('id', scheduleId);
    if (upErr) throw upErr;
  }

  return { totalPaid: toNaira(totalPaidKobo), amountDue: Number(schedule.amount_due), fullyPaid: covered };
}

// After a payment has been WRITTEN (recorded, reallocated, voided, un-voided), the
// installment's status is brought in line. The write is already committed, so a
// failure here must not become a 500: the operator would retry, and a retried
// payment is a second payment. Instead it is tried once more, then reported —
// in the admin error feed, and as `scheduleUpdateFailed` so the caller can say
// "recorded, but the installment's status could not be updated". The next
// payment, void or webhook redelivery on the installment re-applies it.
const RETRY_APPLY_MS = 250;
async function applyAfterWrite(scheduleId, what, { orgId = null, wait = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const result = await applyPaymentsToSchedule(scheduleId);
      return { ...result, scheduleUpdateFailed: false };
    } catch (err) {
      lastErr = err;
      if (attempt === 0) await wait(RETRY_APPLY_MS);
    }
  }
  console.error(`[re-paystack] ${what}, but the installment status could not be updated:`, lastErr && lastErr.message);
  try {
    await require('./clientErrorService').reportJobWarning('payments',
      `${what}, but the installment's status could not be updated (${lastErr && lastErr.message}). It is re-applied by the next payment or void on that installment.`,
      { orgId });
  } catch { /* reporting never throws */ }
  return { totalPaid: null, amountDue: null, fullyPaid: null, scheduleUpdateFailed: true };
}

// ── Payment link for one installment ──────────────────────────────────────
// `callbackUrl` is where Paystack sends the payer once they are done. It
// matters most for the buyer portal: without it Paystack uses the account-wide
// default, and a buyer who has just paid lands on some generic page with no
// route back to their own schedule.
async function initInstallmentPayment(orgId, scheduleId, customerEmail, { callbackUrl = null, expectedAmount = null } = {}) {
  const { secretKey, outstandingKobo } = await paymentLinkQuote(orgId, scheduleId);
  // Staff confirm a figure before the link is made; the link is for that figure or not at all.
  if (expectedAmount !== null && expectedAmount !== undefined && toKobo(expectedAmount) !== outstandingKobo) {
    throw Object.assign(
      new Error(`The amount owed on this installment is now ₦${toNaira(outstandingKobo).toLocaleString('en-NG', { maximumFractionDigits: 2 })}. Press Link again to confirm it.`),
      { statusCode: 409, code: 'AMOUNT_CHANGED' },
    );
  }
  return createPaymentLink(orgId, scheduleId, customerEmail, { callbackUrl, secretKey, outstandingKobo });
}

// Can a link be made for this installment, and for how much? Charges nothing and
// calls nobody: the same checks initInstallmentPayment makes, in the same order.
async function paymentLinkQuote(orgId, scheduleId) {
  // This workspace's own key if it has configured one, otherwise the
  // platform's — see resolvePaystackSecretKey above.
  const secretKey = await resolvePaystackSecretKey(orgId);
  if (!secretKey) {
    throw Object.assign(new Error('Paystack is not configured.'), { statusCode: 503, code: 'PAYSTACK_NOT_CONFIGURED' });
  }

  const { data: schedule, error } = await supabaseAdmin
    .from('re_installment_schedule')
    .select('id, amount_due, status')
    .eq('id', scheduleId)
    .eq('organization_id', orgId)
    .single();
  if (error || !schedule) {
    throw Object.assign(new Error('Installment not found'), { statusCode: 404 });
  }
  if (schedule.status === 'paid') {
    throw Object.assign(new Error('Installment already paid'), { statusCode: 409 });
  }
  // AUDIT FIX (F4) — a waived installment no longer counts as owed; letting
  // a buyer initiate a real Paystack charge against it would collect money
  // for a debt the product has already told them they don't have to pay,
  // with no schedule row left expecting it (applyPaymentsToSchedule has no
  // path back from 'waived').
  if (schedule.status === 'waived') {
    throw Object.assign(new Error('This installment has been waived — there is nothing to pay.'), { statusCode: 409 });
  }

  // Charge only what is still outstanding, so a buyer who part-paid by
  // transfer isn't asked for the full installment again.
  const { data: payments } = await supabaseAdmin
    .from('re_payments')
    .select('amount')
    .eq('schedule_id', scheduleId)
    .is('voided_at', null);
  const alreadyPaid = (payments || []).reduce((sum, p) => sum + Number(p.amount), 0);
  const outstandingKobo = toKobo(schedule.amount_due) - toKobo(alreadyPaid);
  if (outstandingKobo <= 0) {
    throw Object.assign(new Error('Installment already fully covered'), { statusCode: 409 });
  }
  return { secretKey, outstandingKobo };
}

async function createPaymentLink(orgId, scheduleId, customerEmail, { callbackUrl, secretKey, outstandingKobo }) {
  const reference = buildReference(scheduleId);
  let response;
  try {
    response = await fetch(`${PAYSTACK_BASE}/transaction/initialize`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${secretKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        email: customerEmail,
        amount: outstandingKobo,
        reference,
        ...(callbackUrl ? { callback_url: callbackUrl } : {}),
        metadata: { product: 'realestate', schedule_id: scheduleId, organization_id: orgId },
      }),
      // Paystack hanging rather than erroring would otherwise hang this
      // request indefinitely — the buyer's or staff member's "Pay" click
      // spinning forever with no failure ever surfaced.
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    throw Object.assign(
      new Error('Paystack is not responding right now. Try again shortly.'),
      { statusCode: 503, code: 'PAYSTACK_UNREACHABLE' }
    );
  }

  const json = await response.json().catch(() => ({}));
  if (!response.ok || !json.status) {
    throw Object.assign(new Error(json.message || 'Paystack initialization failed'), { code: 'PAYSTACK_REJECTED' });
  }

  return {
    authorization_url: json.data.authorization_url,
    reference,
    amount: toNaira(outstandingKobo),
  };
}

// What STAFF are told when a payment link cannot be created. Staff are the
// people who can fix it, so unlike the buyer's wording (portalService
// .buyerPaymentFailure) this says what is wrong and where to fix it — but it
// is still a deliberate sentence, never a raw provider body. errorHandler
// replaces every 5xx message with "Something went wrong." in production, so
// the route answers these itself instead of throwing them. Returns null for
// anything that is not a Paystack/config failure (the normal error path).
function staffPaymentLinkFailure(err) {
  switch (err && err.code) {
    case 'PAYSTACK_NOT_CONFIGURED':
      return { status: 503, code: err.code, message: 'Online payment links are not set up for this workspace. Add your Paystack keys under Settings → Payments, or record the payment as a bank transfer.' };
    case 'PAYSTACK_KEY_UNREADABLE':
      return { status: 503, code: err.code, message: 'This workspace\'s saved Paystack key could not be read. Re-enter it under Settings → Payments, or contact support.' };
    case 'PAYSTACK_TEST_KEY':
      return { status: 503, code: err.code, message: err.message };
    case 'PAYSTACK_UNREACHABLE':
      return { status: 503, code: err.code, message: 'Paystack is not responding right now. Try again shortly, or record the payment as a bank transfer.' };
    case 'PAYSTACK_REJECTED':
      return { status: 502, code: err.code, message: 'Paystack could not create the payment link. Check the Paystack keys under Settings → Payments and try again.' };
    default:
      return null;
  }
}

// ── Called from a verified Paystack webhook ────────────────────────────────
// Returns false when the reference is not ours, the signal for any co-hosted
// product to carry on handling the event.
//
// PRECONDITION: the caller has already verified the x-paystack-signature HMAC
// against the raw request body. This function trusts the event it is given —
// EXCEPT for which workspace it is allowed to write into, which it checks for
// itself below.
//
// `verification` is the `{ verified, matchedOrgId }` shape verifyWebhookSignature
// returns (see that function's own comment). It defaults to null so this stays
// callable exactly as before by any caller that has not been updated to pass
// it through — in that case no cross-workspace check runs, i.e. the exact
// pre-fix behaviour, not a new failure mode. Passing it through is what closes
// the hole: a workspace can hold its own genuine Paystack secret key (it's
// just their own account's key) and use it to sign a FORGED charge.success
// body that names a different workspace's installment reference. Nothing
// about that forged body is otherwise distinguishable from a real one — the
// signature really does verify, just against the wrong org's key for the
// schedule the reference names.
// The settled-charge outcome the webhook route acts on. `owned` false means the
// reference is not this product's (a co-hosted product carries on). Everything
// else says what actually happened, so the route can run the receipt /
// commission / notification / audit chain exactly once — only when `inserted`
// — and can put the cases that DROP money on the floor in front of a human
// instead of acknowledging them silently:
//
//   recorded         a new payment row was written by THIS call
//   duplicate        the reference already had a row (a retry, or a concurrent
//                    delivery that lost the race) — nothing was written
//   unparseable      REINST- prefix, but no schedule id in it
//   unknown_schedule the schedule does not exist, or is soft-deleted
//   org_mismatch     a workspace's own key signed an event for another workspace
//
// Money is never refused for its size: Paystack has already settled it.
const CHARGE_CURRENCY = 'NGN';

async function settlePaystackCharge(event, verification = null) {
  const reference = event?.data?.reference;
  if (!isRealEstateReference(reference)) return { owned: false, inserted: false, outcome: 'not_ours' };

  const parsed = parseInstallmentReference(reference);
  if (!parsed) {
    console.error('[re-paystack] REINST reference did not parse, ignoring:', reference);
    return { owned: true, inserted: false, outcome: 'unparseable' }; // ours by namespace — don't let billing logic touch it
  }

  // Idempotency: Paystack retries until it gets a 200, so the same
  // charge.success arrives more than once. A unique partial index on
  // paystack_reference backs this check up against concurrent deliveries —
  // this lookup is only a fast path to skip the extra work below, so a
  // genuine query failure here (as opposed to "no row found", which is not
  // an error) is logged and swallowed rather than thrown: the insert's own
  // conflict handling still catches a real duplicate either way.
  const { data: existing, error: existingErr } = await supabaseAdmin
    .from('re_payments')
    .select('id')
    .eq('paystack_reference', reference)
    .maybeSingle();
  if (existingErr) console.warn('[re-paystack] duplicate-reference lookup failed, relying on the unique index instead:', existingErr.message);
  if (existing) {
    // The row is there — but a previous delivery may have died between the
    // insert and the schedule update (that attempt threw, Paystack retried).
    // Re-applying is idempotent, so a retry heals a schedule left stale.
    await applyPaymentsToSchedule(parsed.scheduleId).catch((err) => {
      console.warn('[re-paystack] could not re-apply payments for an already-recorded reference:', err.message);
    });
    return { owned: true, inserted: false, outcome: 'duplicate', paymentId: existing.id };
  }

  // Read the org from the schedule row rather than from webhook metadata:
  // metadata is caller-supplied and absent on transactions replayed from the
  // Paystack dashboard, and organization_id is NOT NULL.
  const { data: schedule } = await supabaseAdmin
    .from('re_installment_schedule')
    .select('id, organization_id, amount_due')
    .eq('id', parsed.scheduleId)
    .maybeSingle();
  if (!schedule) {
    console.error('[re-paystack] no installment for reference', reference);
    return { owned: true, inserted: false, outcome: 'unknown_schedule' };
  }

  // A workspace-specific key matching is proof of exactly one thing: the
  // caller holds THAT workspace's Paystack secret. It is not proof they may
  // credit a payment onto some OTHER workspace's schedule. The platform key
  // (matchedOrgId === null) stays unrestricted, same as every workspace that
  // has never configured a key of its own has always worked — this only ever
  // narrows a workspace-key match, never the platform-key path.
  const matchedOrgId = verification?.matchedOrgId ?? null;
  if (matchedOrgId && matchedOrgId !== schedule.organization_id) {
    console.error(
      '[re-paystack] webhook signature matched a different workspace\'s Paystack key than the one that owns this schedule — refusing:',
      reference
    );
    return { owned: true, inserted: false, outcome: 'org_mismatch' }; // ours by namespace — and don't ask Paystack to retry
  }

  // Paystack normally only ever collects exactly the outstanding amount
  // (initInstallmentPayment charges nothing else) — but a replayed or
  // manually-edited dashboard transaction can still settle for more or less
  // than is due. Whatever it settled is recorded: the money has moved.
  const amountNaira = toNaira(event.data.amount);

  // A charge in another currency is still money, and is still recorded — but
  // the schedule is in naira, so the figure cannot be trusted to mean what the
  // schedule means. Flagged for a human (migrations/104 review_reason) and
  // audited by the route; never converted, never refused. A missing currency
  // is read as NGN (this product only ever initialises NGN charges).
  const currency = String(event.data.currency || CHARGE_CURRENCY).toUpperCase();
  const reviewReason = currency === CHARGE_CURRENCY
    ? null
    : `Paystack settled this charge in ${currency}, not ${CHARGE_CURRENCY}. The amount is recorded as received but is not a naira figure — check it against the bank and the schedule.`;

  // FEATURE — VAT compliance. Snapshotted at insert time — see
  // vatService.js's own header for why a live join to settings would be
  // wrong here.
  const vat = await applyVatToPayment(schedule.organization_id, amountNaira);
  const paidAt = event.data.paid_at || new Date().toISOString();

  // PAYMENT-RACE — the overpayment is computed and the row inserted as ONE
  // database call (migrations/104), under the same per-reservation advisory
  // lock as a manual payment (migrations/094), so a webhook and a manual record
  // on one reservation serialise and each sees the other's row. `on conflict`
  // on the reference makes a concurrent duplicate delivery a no-op that
  // reports `inserted: false`.
  let inserted;
  let paymentId = null;
  let overpayment = 0;

  const { data: rpcData, error: rpcErr } = await supabaseAdmin.rpc('re_record_paystack_payment', {
    p_org_id: schedule.organization_id,
    p_schedule_id: schedule.id,
    p_amount: amountNaira,
    p_reference: reference,
    p_paid_at: paidAt,
    p_vat_rate: vat.vat_rate,
    p_vat_amount: vat.vat_amount,
    p_vat_inclusive: vat.vat_inclusive,
    p_currency: currency,
    p_review_reason: reviewReason,
  });

  if (rpcErr && isMissingFunction(rpcErr)) {
    // A database that has not run 104 yet: the pre-104 path, so card payments
    // keep settling through a deploy — but the overpayment is computed
    // without the reservation lock until the migration is applied. The
    // review flag cannot be stored (no column yet); the route's audit entry
    // still carries it.
    console.warn('[re-paystack] re_record_paystack_payment missing — apply migrations/104; recording without the reservation lock');
    const { data: priorPayments } = await supabaseAdmin
      .from('re_payments').select('amount').eq('schedule_id', schedule.id).is('voided_at', null);
    const priorKobo = (priorPayments || []).reduce((sum, p) => sum + toKobo(p.amount), 0);
    const excessKobo = excessKoboOf(priorKobo, toKobo(amountNaira), toKobo(schedule.amount_due));
    overpayment = excessKobo > 0 ? toNaira(excessKobo) : 0;

    const { data: row, error: insertErr } = await supabaseAdmin.from('re_payments').insert({
      organization_id: schedule.organization_id,
      schedule_id: schedule.id,
      amount: amountNaira,
      paystack_reference: reference,
      method: 'paystack',
      paid_at: paidAt,
      overpayment,
      vat_rate: vat.vat_rate,
      vat_amount: vat.vat_amount,
      vat_inclusive: vat.vat_inclusive,
    }).select('id').maybeSingle();

    // 23505 = unique violation: a concurrent delivery won the race and already
    // recorded this exact reference. That is success, not failure — but it is
    // NOT an insert by this call, so it must not run the side effects again.
    if (insertErr && insertErr.code !== '23505') throw insertErr;
    inserted = !insertErr;
    paymentId = row?.id || null;
    if (!paymentId) {
      const { data: again } = await supabaseAdmin.from('re_payments').select('id').eq('paystack_reference', reference).maybeSingle();
      paymentId = again?.id || null;
    }
  } else if (rpcErr) {
    if (/INSTALLMENT_NOT_FOUND/.test(rpcErr.message || '')) {
      console.error('[re-paystack] installment vanished before the payment could be recorded:', reference);
      return { owned: true, inserted: false, outcome: 'unknown_schedule' };
    }
    throw rpcErr;
  } else {
    const result = Array.isArray(rpcData) ? rpcData[0] : rpcData;
    inserted = Boolean(result && result.inserted);
    paymentId = result?.payment_id || null;
    overpayment = Number(result?.overpayment || 0);
  }

  // The payment is recorded; bring the installment's status in line. A failure
  // here must not make the route answer 500: Paystack would retry, the retry
  // would find the row and (correctly) skip the receipt / commission chain,
  // which would then never run for a real payment. The route reports it.
  let scheduleUpdateFailed = false;
  try {
    await applyPaymentsToSchedule(schedule.id);
  } catch (err) {
    scheduleUpdateFailed = true;
    console.error('[re-paystack] payment recorded but the installment status could not be updated:', err.message);
  }

  return {
    owned: true,
    inserted,
    outcome: inserted ? 'recorded' : 'duplicate',
    orgId: schedule.organization_id,
    paymentId,
    overpayment,
    currency,
    reviewReason: inserted ? reviewReason : null,
    scheduleUpdateFailed,
  };
}

// The boolean the rest of the codebase has always had: is this reference ours.
// Kept so a caller that does not need the outcome is unchanged. routes/webhooks.js
// uses settlePaystackCharge directly.
async function handleRealEstateCharge(event, verification = null) {
  return (await settlePaystackCharge(event, verification)).owned;
}

// ── Manual payment (bank transfer dominates Nigerian off-plan sales) ───────
//
// OVERPAYMENT is not rejected, and that is deliberate: a buyer really does send
// ₦5m against a ₦500k installment, either to get ahead or because they
// misread the schedule. Refusing the record would leave money in the bank
// account with nothing in the system to account for it, which is worse than
// recording it.
//
// What it must not do is pass silently. An unexplained credit is a dispute
// trigger in Nigerian property sales — the buyer expects the excess carried
// forward and will say so months later. So the excess is computed, returned,
// and written to the audit trail, and the UI warns before the record is made.
// PostgREST PGRST202 ("could not find the function") / Postgres 42883
// (undefined_function): migrations/094 has not been applied to this database.
function isMissingFunction(err) {
  return err?.code === 'PGRST202' || err?.code === '42883';
}

function balanceExceededError(balanceKobo) {
  // Nothing left to pay: "exceeds outstanding balance of ₦0.00" is true but
  // reads like a typo in the amount; say what is actually the case.
  if (balanceKobo === 0) {
    return Object.assign(new Error('This installment is already fully paid.'), {
      statusCode: 400,
      code: 'BALANCE_EXCEEDED',
    });
  }
  const formatted = toNaira(Number.isFinite(balanceKobo) ? balanceKobo : 0)
    .toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return Object.assign(new Error(`Amount exceeds outstanding balance of ₦${formatted}`), {
    statusCode: 400,
    code: 'BALANCE_EXCEEDED',
  });
}

// What the buyer still owes on the plan this installment belongs to: every
// non-waived installment's amount_due minus its live, non-voided payments,
// floored at zero per installment — the "Remaining" figure the Payments
// panel shows. Kobo throughout. Only the fallback below uses it; the locked
// path computes the same figure inside re_record_manual_payment.
async function reservationBalanceKobo(orgId, planId) {
  const { data: rows, error } = await supabaseAdmin
    .from('re_installment_schedule')
    .select('id, amount_due, status')
    .eq('organization_id', orgId)
    .eq('plan_id', planId)
    .neq('status', 'waived');
  if (error) throw error;
  if (!rows?.length) return 0;

  const { data: payments, error: payErr } = await supabaseAdmin
    .from('re_payments')
    .select('schedule_id, amount')
    .eq('organization_id', orgId)
    .in('schedule_id', rows.map((r) => r.id))
    .is('voided_at', null);
  if (payErr) throw payErr;

  const paid = new Map();
  for (const p of payments || []) paid.set(p.schedule_id, (paid.get(p.schedule_id) || 0) + toKobo(p.amount || 0));
  return rows.reduce((sum, r) => sum + Math.max(0, toKobo(r.amount_due || 0) - (paid.get(r.id) || 0)), 0);
}

// The pre-094 path: balance check and insert as separate calls, no lock.
async function recordManualPaymentUnlocked(orgId, scheduleId, schedule, {
  numericAmount, method, reference, payerName, idempotencyKey, vat,
}) {
  const balanceKobo = await reservationBalanceKobo(orgId, schedule.plan_id);
  if (toKobo(numericAmount) > balanceKobo) throw balanceExceededError(balanceKobo);

  const { data: priorPayments } = await supabaseAdmin
    .from('re_payments').select('amount').eq('schedule_id', scheduleId).is('voided_at', null);
  const priorKobo = (priorPayments || []).reduce((sum, p) => sum + toKobo(p.amount), 0);
  const excessKobo = excessKoboOf(priorKobo, toKobo(numericAmount), toKobo(schedule.amount_due));

  const { data: payment, error: payErr } = await supabaseAdmin
    .from('re_payments')
    .insert({
      organization_id: orgId,
      schedule_id: scheduleId,
      amount: numericAmount,
      method: method || 'bank_transfer',
      // Trimmed, and blank stored as NULL: the unique index treats every
      // NULL as distinct, but two empty strings would collide.
      paystack_reference: String(reference || '').trim() || null,
      overpayment: excessKobo > 0 ? toNaira(excessKobo) : 0,
      payer_name: String(payerName || '').trim() || null,
      vat_rate: vat.vat_rate,
      vat_amount: vat.vat_amount,
      vat_inclusive: vat.vat_inclusive,
      idempotency_key: idempotencyKey || null,
    })
    .select()
    .single();
  return { payment, payErr };
}

// ── The date a manual payment was received (audit C1-M9, migrations/126) ──
// Today by default; never in the future; up to RECEIVED_WINDOW_DAYS back for
// anyone who may record a payment; further back only with payments.backdate
// (owner, sales director) and a reason. Checked here for a clear answer before
// anything is read, and again by re_record_manual_payment, which also owns the
// clock that decides. Pure apart from the clock, which is passed in.
const RECEIVED_WINDOW_DAYS = 30;
const RECEIVED_REASON_MIN = 10;
const RECEIVED_REASON_MAX = 500;

function checkReceivedOn({ receivedOn, receivedReason, mayBackdate, today }) {
  const fail = (statusCode, message, code) => Object.assign(new Error(message), { statusCode, code });
  const date = receivedOn == null || receivedOn === '' ? today : String(receivedOn).trim();
  if (!isBareDate(date)) throw fail(400, 'The date received must be a date (YYYY-MM-DD).', 'RECEIVED_ON_INVALID');
  const reason = typeof receivedReason === 'string' && receivedReason.trim() ? receivedReason.trim() : null;
  if (date > today) throw fail(400, "The date received can't be in the future.", 'RECEIVED_IN_FUTURE');
  if (reason && reason.length > RECEIVED_REASON_MAX) {
    throw fail(400, `The reason can be at most ${RECEIVED_REASON_MAX} characters.`, 'RECEIVED_REASON_REQUIRED');
  }
  const earliest = addDays(today, -RECEIVED_WINDOW_DAYS);
  const backdated = date < earliest;
  if (backdated && !mayBackdate) {
    throw fail(403, `A payment received before ${earliest} (more than ${RECEIVED_WINDOW_DAYS} days ago) can only be recorded by an owner or a sales director, with a reason.`, 'RECEIVED_TOO_OLD');
  }
  if (backdated && (!reason || reason.length < RECEIVED_REASON_MIN)) {
    throw fail(400, `This payment was received more than ${RECEIVED_WINDOW_DAYS} days ago. Give a reason of at least ${RECEIVED_REASON_MIN} characters.`, 'RECEIVED_REASON_REQUIRED');
  }
  return { date, reason, backdated, isToday: date === today, earliest };
}

async function recordManualPayment(orgId, scheduleId, {
  amount,
  method = 'bank_transfer',
  reference = null,
  payerName = null,
  idempotencyKey = null,
  receivedOn = null,
  receivedReason = null,
  mayBackdate = false,
}) {
  // Defence in depth: the route has already judged this, but the service is also what a script or
  // another route would call, and the next line of defence after it is a bigint cast in SQL
  // (migrations/094). The same rule, from the same place (utils/amount.js).
  const numericAmount = parseNaira(amount, { field: 'amount' });
  const received = checkReceivedOn({ receivedOn, receivedReason, mayBackdate, today: lagosToday() });

  const { data: schedule, error } = await supabaseAdmin
    .from('re_installment_schedule')
    .select('id, amount_due, plan_id')
    .eq('id', scheduleId)
    .eq('organization_id', orgId)
    .single();
  if (error || !schedule) {
    throw Object.assign(new Error('Installment not found'), { statusCode: 404 });
  }

  // Two staff members recording the SAME real transfer independently — one
  // off a WhatsApp confirmation, one off the bank statement — is a plausible
  // everyday duplicate, and unlike a Paystack reference there is nothing to
  // reject it outright on: reference is free-text and optional for a manual
  // payment. A warning, not a block — a buyer really can pay the same
  // installment amount twice in one day.
  const { data: recentSame } = await supabaseAdmin
    .from('re_payments')
    .select('id')
    .eq('schedule_id', scheduleId)
    .eq('amount', numericAmount)
    .is('voided_at', null)
    // RECORDED in the last 24 hours: paid_at is now the date received (C1-M9),
    // and two people entering one transfer is about when it was typed in.
    .gte('created_at', new Date(Date.now() - 24 * 3600_000).toISOString())
    .limit(1);
  const possibleDuplicate = Boolean(recentSame?.length);

  // FEATURE — VAT compliance. Same snapshot-at-insert-time reasoning as
  // the Paystack path above.
  const vat = await applyVatToPayment(orgId, numericAmount);

  // PAYMENT-RACE — the balance check, the overpayment calculation and the
  // insert run as ONE database call (migrations/094), under
  // pg_advisory_xact_lock keyed on the reservation. Checked here in Node,
  // two concurrent requests both read the same balance and both inserted.
  // The lock lives in Postgres, so it holds across every API process.
  const baseArgs = {
    p_org_id: orgId,
    p_schedule_id: scheduleId,
    p_amount: numericAmount,
    p_method: method || 'bank_transfer',
    p_reference: reference == null ? null : String(reference),
    p_payer_name: payerName == null ? null : String(payerName),
    p_vat_rate: vat.vat_rate,
    p_vat_amount: vat.vat_amount,
    p_vat_inclusive: vat.vat_inclusive,
    p_idempotency_key: idempotencyKey || null,
  };
  // The 126 overload carries the date received (C1-M9). Its three extra
  // arguments have no defaults, so this call can only match it.
  let { data: payment, error: payErr } = await supabaseAdmin.rpc('re_record_manual_payment', {
    ...baseArgs,
    p_received_on: received.date,
    p_received_reason: received.reason,
    p_may_backdate: Boolean(mayBackdate),
  });

  if (payErr && isMissingFunction(payErr)) {
    // A database that has not run 126. A payment received TODAY is recorded
    // exactly as before (094's function, or the unlocked path below it): today
    // is what paid_at says anyway. An earlier date is refused rather than
    // recorded as today — that wrong date is the very thing being fixed.
    if (!received.isToday) {
      console.warn('[payments] re_record_manual_payment (126) missing — apply migrations/126; refusing an earlier date received');
      throw Object.assign(
        new Error('Recording a payment received on an earlier day is unavailable until database migration 126 is applied. Record it with today\'s date only if it really arrived today.'),
        { statusCode: 503 });
    }
    ({ data: payment, error: payErr } = await supabaseAdmin.rpc('re_record_manual_payment', baseArgs));
  }

  if (payErr && isMissingFunction(payErr)) {
    // A database that has not run 094 yet. Same checks as before the
    // function existed, so payments keep working through a deploy — but
    // NOT race-safe until the migration is applied.
    console.warn('[payments] re_record_manual_payment missing — apply migrations/094; recording without the reservation lock');
    ({ payment, payErr } = await recordManualPaymentUnlocked(orgId, scheduleId, schedule, {
      numericAmount, method, reference, payerName, idempotencyKey, vat,
    }));
  }

  if (payErr) {
    const msg = `${payErr.message || ''}`;
    if (/BALANCE_EXCEEDED/.test(msg)) throw balanceExceededError(Number(payErr.details));
    if (/INSTALLMENT_NOT_FOUND/.test(msg)) {
      throw Object.assign(new Error('Installment not found'), { statusCode: 404 });
    }
    if (/AMOUNT_NOT_POSITIVE/.test(msg)) {
      throw Object.assign(new Error('Amount must be greater than zero.'), { statusCode: 400 });
    }
    // The database's own clock disagreed with ours (a request across midnight,
    // Lagos), or another caller skipped the check above: same answers.
    if (/RECEIVED_IN_FUTURE/.test(msg)) {
      throw Object.assign(new Error("The date received can't be in the future."), { statusCode: 400, code: 'RECEIVED_IN_FUTURE' });
    }
    if (/RECEIVED_TOO_OLD/.test(msg)) {
      throw Object.assign(new Error(`A payment received before ${payErr.details || received.earliest} can only be recorded by an owner or a sales director, with a reason.`), { statusCode: 403, code: 'RECEIVED_TOO_OLD' });
    }
    if (/RECEIVED_REASON_REQUIRED/.test(msg)) {
      throw Object.assign(new Error(`Give a reason of ${RECEIVED_REASON_MIN} to ${RECEIVED_REASON_MAX} characters for a payment received more than ${RECEIVED_WINDOW_DAYS} days ago.`), { statusCode: 400, code: 'RECEIVED_REASON_REQUIRED' });
    }
  }
  if (Array.isArray(payment)) payment = payment[0];

  // AUDIT FIX (FE4) — idempotencyKey identifies THIS submission ATTEMPT,
  // not this transfer (that's what possibleDuplicate above already covers,
  // deliberately as a warning, not a block). A retry carrying the same key
  // — the offline queue replaying a submission whose first attempt actually
  // landed but the client never saw the response, or a double-tap — hits
  // uniq_re_payments_idempotency_key (migrations/087) and is rejected
  // outright rather than creating a second row.
  //
  // The manual reference is stored in paystack_reference, which carries
  // uniq_re_payments_paystack_reference. A bank or teller reference that is
  // already on another payment used to escape as a raw 23505 → a generic
  // 500, which the operator could not act on (F-011). Checked FIRST: which
  // index fired is named in the error, and a reused reference is not a
  // duplicate submission even when an idempotency key was also sent.
  if (payErr?.code === '23505' && /paystack_reference/.test(`${payErr.message} ${payErr.details || ''}`)) {
    throw Object.assign(
      new Error(`Reference "${reference}" is already recorded on another payment. Check the reference, or leave it blank.`),
      { statusCode: 409 }
    );
  }
  if (payErr?.code === '23505' && idempotencyKey) {
    throw Object.assign(
      new Error('This payment has already been recorded — duplicate submission ignored.'),
      { statusCode: 409 }
    );
  }
  if (payErr) throw payErr;

  const result = await applyAfterWrite(scheduleId, 'A payment was recorded', { orgId });

  return {
    ...payment,
    installment_fully_paid: result.fullyPaid,
    total_paid: result.totalPaid,
    amount_due: Number(schedule.amount_due),
    possible_duplicate: possibleDuplicate,
    schedule_update_failed: result.scheduleUpdateFailed,
  };
}

// ── Moving an existing credit onto a different installment ─────────────────
//
// "Allocate the credit" used to call recordManualPayment a second time, which
// inserted a brand-new, independent payment row for money that was never a
// second transfer — double commission, a second receipt, and a buyer total
// inflated by the reallocated amount. This instead marks the new row as
// MOVED credit (reallocated_from_payment_id), which every "total paid across
// the plan" sum excludes, since that money was already counted once. Its
// commission is on the credit it applies — the payment it came from earned
// none on that credit (commissionService.accrueForPayment, audit C1-M7).
async function reallocateOverpayment(orgId, sourcePaymentId, toScheduleId) {
  const { data: source, error: sourceErr } = await supabaseAdmin
    .from('re_payments')
    .select('id, amount, overpayment, method, paystack_reference, voided_at')
    .eq('id', sourcePaymentId)
    .eq('organization_id', orgId)
    .maybeSingle();
  if (sourceErr) throw sourceErr;
  if (!source) throw Object.assign(new Error('Payment not found'), { statusCode: 404 });
  if (source.voided_at) {
    throw Object.assign(new Error('This payment was voided — it has no credit to allocate.'), { statusCode: 409 });
  }

  const creditKobo = toKobo(source.overpayment);
  if (creditKobo <= 0) {
    throw Object.assign(new Error('This payment has no unallocated credit.'), { statusCode: 409 });
  }

  // Required here, not at the top: restructureService sits above this file.
  const { creditUsedByRestructure } = require('./restructureService');
  if ((await creditUsedByRestructure(orgId, [source.id])).has(source.id)) {
    throw Object.assign(
      new Error('This credit was counted when the payment plan was restructured: the new plan is already smaller by it.'),
      { statusCode: 409 }
    );
  }

  const { data: schedule, error: schedErr } = await supabaseAdmin
    .from('re_installment_schedule')
    .select('id, amount_due, status')
    .eq('id', toScheduleId)
    .eq('organization_id', orgId)
    .single();
  if (schedErr || !schedule) {
    throw Object.assign(new Error('Installment not found'), { statusCode: 404 });
  }
  // AUDIT FIX (F3) — a waived installment no longer counts as owed
  // (installmentService/aiBrief both stop treating it as debt the moment
  // it's waived); allocating a credit onto it would silently resurrect
  // money owed against a row the product has already told the buyer they
  // don't have to pay. An already-paid installment has nothing left to
  // apply credit toward either — that money belongs on a row that is
  // actually still outstanding.
  if (!['pending', 'overdue'].includes(schedule.status)) {
    throw Object.assign(
      new Error(`This installment is ${schedule.status} — credit can only be allocated to a pending or overdue installment.`),
      { statusCode: 409 }
    );
  }

  const { data: priorPayments, error: priorErr } = await supabaseAdmin
    .from('re_payments').select('amount').eq('schedule_id', toScheduleId).is('voided_at', null);
  // A failed read is not "nothing paid yet": the excess would be computed from zero.
  if (priorErr) throw priorErr;
  const priorKobo = (priorPayments || []).reduce((sum, p) => sum + toKobo(p.amount), 0);
  const creditAmount = toNaira(creditKobo);
  const excessKobo = excessKoboOf(priorKobo, creditKobo, toKobo(schedule.amount_due));
  const overpayment = excessKobo > 0 ? toNaira(excessKobo) : 0;

  const { data: payment, error: payErr } = await supabaseAdmin
    .from('re_payments')
    .insert({
      organization_id: orgId,
      schedule_id: toScheduleId,
      amount: creditAmount,
      method: source.method,
      // NOT source.paystack_reference. When the source was a card payment,
      // that reference already occupies the one slot
      // uniq_re_payments_paystack_reference allows for it (unique per
      // reference where method = 'paystack' and deleted_at is null) — copying
      // it onto this second row, with the SAME method, guaranteed a 23505 on
      // every reallocation of a card payment's overpayment, misreported below
      // as "already been allocated" when nothing had been. Provenance is
      // already fully carried by reallocated_from_payment_id; this row does
      // not need its own Paystack reference.
      paystack_reference: null,
      overpayment,
      reallocated_from_payment_id: source.id,
    })
    .select()
    .single();
  // The unique index on reallocated_from_payment_id is what actually stops
  // the same credit being spent twice under concurrency — the overpayment
  // check above is the fast, common-case rejection; this is the guarantee.
  if (payErr?.code === '23505') {
    throw Object.assign(new Error('This credit has already been allocated.'), { statusCode: 409 });
  }
  if (payErr) throw payErr;

  const result = await applyAfterWrite(toScheduleId, 'A credit was moved onto an installment', { orgId });

  return {
    ...payment,
    installment_fully_paid: result.fullyPaid,
    total_paid: result.totalPaid,
    amount_due: Number(schedule.amount_due),
    schedule_update_failed: result.scheduleUpdateFailed,
  };
}

// ── Voiding a wrongly recorded payment ──────────────────────────────────────
//
// Not a delete — recycle.js's own rule holds here too: "a recorded payment
// is a financial fact... the correction is another entry, not the
// disappearance of the first one." The row stays exactly as entered,
// forever; voided_at/void_reason mark it as no longer counting toward
// anything. The installment it applied to is recomputed here (it may drop
// back to pending or overdue); the caller is responsible for voiding the
// linked commission, if any — see routes/payments.js's /void route, which
// does both inside the same request.
async function voidPayment(orgId, paymentId, reason) {
  const trimmedReason = String(reason || '').trim();
  if (!trimmedReason) {
    throw Object.assign(new Error('A reason is required.'), { statusCode: 400 });
  }

  const { data: payment, error } = await supabaseAdmin
    .from('re_payments')
    .select('id, schedule_id, voided_at')
    .eq('id', paymentId)
    .eq('organization_id', orgId)
    .maybeSingle();
  if (error) throw error;
  if (!payment) throw Object.assign(new Error('Payment not found'), { statusCode: 404 });
  if (payment.voided_at) {
    throw Object.assign(new Error('This payment is already voided.'), { statusCode: 409 });
  }

  // A payment whose overpayment has already been moved onto another
  // installment has to be unwound in that order — voiding this one first
  // would leave the reallocated row pointing at money that turned out never
  // to have existed.
  const { data: reallocation, error: reallocErr } = await supabaseAdmin
    .from('re_payments')
    .select('id')
    .eq('reallocated_from_payment_id', paymentId)
    .is('voided_at', null)
    .maybeSingle();
  // A failed read is not "no allocation": voiding then would leave the moved
  // credit standing on money that no longer exists.
  if (reallocErr) throw reallocErr;
  if (reallocation) {
    throw Object.assign(
      new Error("This payment's credit has already been allocated to another installment — void that allocation first."),
      { statusCode: 409 }
    );
  }

  const { data: voided, error: voidErr } = await supabaseAdmin
    .from('re_payments')
    .update({ voided_at: new Date().toISOString(), void_reason: trimmedReason })
    .eq('id', paymentId)
    .eq('organization_id', orgId)
    .select()
    .single();
  if (voidErr) throw voidErr;

  const result = await applyAfterWrite(payment.schedule_id, 'A payment was voided', { orgId });

  // AUDIT FIXES (F2 — supersede the receipt; F3 — recompute the scores this
  // payment fed into). Both used to live only in routes/payments.js's void
  // route, which meant undoService.undoPaymentRecorded — which also calls
  // this function, per this file's own "the ALREADY-CORRECT mechanism"
  // convention — silently skipped both. Centralised here so every caller of
  // voidPayment gets the full, correct reversal for free, not just the one
  // that happened to duplicate the extra steps by hand.
  await voidDownstreamEffects(orgId, paymentId, payment.schedule_id);

  return { ...voided, installment_still_paid: result.fullyPaid, total_paid: result.totalPaid, schedule_update_failed: result.scheduleUpdateFailed };
}

// ── "Needs review" flags (migrations/104 review_reason, 105 reviewed_*) ──────
//
// A payment carries a review_reason when a human should look at it (a Paystack
// charge settled in another currency). The flag is a fact about the row and is
// never cleared: marking it reviewed adds reviewed_at / reviewed_by beside it.
//
// The migration that adds a column has not been applied to this database.
// Postgres says 42703 (undefined_column) when a SELECT names it; PostgREST says
// PGRST204 ("Could not find the 'x' column ... in the schema cache") when an
// UPDATE or INSERT payload does — found on staging, where 105 was not yet
// applied. Every read here steps down rather than fails, because the badge is
// an annotation on pages that must keep loading.
function isMissingColumn(err) {
  return err?.code === '42703' || err?.code === 'PGRST204';
}

// schedule id → [{ id, reason, reviewed_at }] for the LIVE flagged payments on
// those installments. A voided payment no longer counts, so it no longer needs
// a human. Never throws and never returns a partial lie: on any failure other
// than a missing column it logs and returns an empty map (a missing badge is
// better than a failed payments page).
async function loadReviewFlags(orgId, scheduleIds) {
  const flags = new Map();
  const ids = [...new Set((scheduleIds || []).filter(Boolean))];
  if (!ids.length) return flags;

  const CHUNK = 100;
  for (let i = 0; i < ids.length; i += CHUNK) {
    const chunk = ids.slice(i, i + CHUNK);
    const query = (columns) => supabaseAdmin
      .from('re_payments')
      .select(columns)
      .eq('organization_id', orgId)
      .in('schedule_id', chunk)
      .not('review_reason', 'is', null)
      .is('voided_at', null);

    let { data, error } = await query('id, schedule_id, review_reason, reviewed_at');
    if (error && isMissingColumn(error)) {
      // 104 applied, 105 not: the flag exists, "reviewed" cannot yet.
      ({ data, error } = await query('id, schedule_id, review_reason'));
    }
    if (error) {
      if (!isMissingColumn(error)) console.warn('[re-paystack] could not read payment review flags:', error.message);
      continue; // 104 itself not applied (or a read failure): no badge, page intact
    }
    for (const row of data || []) {
      const list = flags.get(row.schedule_id) || [];
      list.push({ id: row.id, reason: row.review_reason, reviewed_at: row.reviewed_at || null });
      flags.set(row.schedule_id, list);
    }
  }
  return flags;
}

// An owner or sales director records that they have looked at a flagged
// payment. One atomic claim — `reviewed_at is null` in the WHERE — so two
// clicks cannot both succeed and the first reviewer is never overwritten.
// Reviewing changes no money figure and does not touch review_reason.
async function markPaymentReviewed(orgId, paymentId, reviewerId) {
  const { data: claimed, error } = await supabaseAdmin
    .from('re_payments')
    .update({ reviewed_at: new Date().toISOString(), reviewed_by: reviewerId || null })
    .eq('id', paymentId)
    .eq('organization_id', orgId)
    .not('review_reason', 'is', null)
    .is('reviewed_at', null)
    .is('voided_at', null)
    .select('id, schedule_id, amount, review_reason, reviewed_at, reviewed_by')
    .maybeSingle();

  if (error) {
    if (isMissingColumn(error)) {
      throw Object.assign(
        new Error('Marking a payment as reviewed needs a database update that has not been applied yet (migration 105).'),
        { statusCode: 503, code: 'MIGRATION_PENDING' }
      );
    }
    throw error;
  }
  if (claimed) return claimed;

  // Nothing claimed: say why, so the answer is useful rather than a bare 404.
  const { data: existing, error: lookupErr } = await supabaseAdmin
    .from('re_payments')
    .select('id, review_reason, reviewed_at, voided_at')
    .eq('id', paymentId)
    .eq('organization_id', orgId)
    .maybeSingle();
  if (lookupErr) throw lookupErr;
  if (!existing) throw Object.assign(new Error('Payment not found'), { statusCode: 404 });
  if (!existing.review_reason) throw Object.assign(new Error('This payment is not flagged for review.'), { statusCode: 400 });
  if (existing.voided_at) throw Object.assign(new Error('This payment has been voided, so there is nothing left to review.'), { statusCode: 409 });
  throw Object.assign(new Error('This payment has already been marked as reviewed.'), { statusCode: 409 });
}

// Never throws — the payment itself is already voided in the database by
// the time this runs; a failure superseding a receipt or recomputing a
// score must not turn a correction into a 500 or undo the void itself.
async function voidDownstreamEffects(orgId, paymentId, scheduleId) {
  const { error: commissionErr } = await supabaseAdmin
    .from('re_commissions')
    .update({ status: 'void' })
    .eq('payment_id', paymentId)
    .eq('organization_id', orgId)
    .neq('status', 'void');
  if (commissionErr) console.warn('[re-paystack] failed to void the commission for voided payment', paymentId, ':', commissionErr.message);

  // Same reasoning as the void route this replaces: re_documents.status has
  // no 'voided'/'superseded' value in its check constraint, so this reuses
  // 'pending' (a not-yet-generated document's own value) and clears
  // storage_path — portalService.js only shows a buyer documents where
  // status='generated', and documentService.getDownloadUrl gates a download
  // on storage_path being set, so both are covered with no schema change.
  const { error: receiptErr } = await supabaseAdmin
    .from('re_documents')
    .update({ status: 'pending', storage_path: null, generated_at: null })
    .eq('organization_id', orgId)
    .eq('payment_id', paymentId)
    .eq('doc_type', 'receipt')
    .eq('status', 'generated');
  if (receiptErr) console.warn('[re-paystack] failed to supersede the receipt for voided payment', paymentId, ':', receiptErr.message);

  try {
    const { data: schedule } = await supabaseAdmin
      .from('re_installment_schedule')
      .select('re_installment_plans(re_reservations(id, re_customers(id)))')
      .eq('id', scheduleId)
      .maybeSingle();
    const reservation = schedule?.re_installment_plans?.re_reservations;
    const customerId = reservation?.re_customers?.id;
    if (customerId) {
      await creditScoreService.recompute(orgId, customerId);
      await contactTimingService.recompute(orgId, customerId);
    }
    if (reservation?.id) await defaultRiskService.recompute(orgId, reservation.id);
  } catch (err) {
    console.warn('[re-paystack] failed to recompute scores after voiding payment', paymentId, ':', err.message);
  }
}

module.exports = {
  dateCoveredInstallment,
  checkReceivedOn,
  coveredAt,
  excessKoboOf,
  RECEIVED_WINDOW_DAYS,
  initInstallmentPayment,
  paymentLinkQuote,
  handleRealEstateCharge,
  settlePaystackCharge,
  recordManualPayment,
  reallocateOverpayment,
  voidPayment,
  loadReviewFlags,
  markPaymentReviewed,
  isMissingColumn,
  applyPaymentsToSchedule,
  applyAfterWrite,
  webhookScheduleId,
  parseInstallmentReference,
  isRealEstateReference,
  buildReference,
  resolvePaystackSecretKey,
  isPaystackTestKey,
  testKeysRefused,
  staffPaymentLinkFailure,
  verifyWebhookSignature,
  verifyPaystackKey,
};
