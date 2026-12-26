// whatsappPolicy.js — who may be sent a WhatsApp message, by what, and when.
//
// PURE: no database, no Express, no network. Every rule about WhatsApp sending
// that is a decision (rather than an I/O step) is here so logic.test.js can
// assert it directly, the same way permissions.js is the one place the access
// model is written down.
//
// THREE INITIATORS. Every send says which it is; one that says nothing is
// 'automated', the strictest — a new caller that forgets to choose is gated,
// not waved through.
//
//   automated   a system send nobody clicked: the agents, the 07:00 and hourly
//               jobs, scheduled messages, campaigns, and the event notifications
//               a payment, an approval or a handover fires. Needs ALL of:
//               WhatsApp connected, automation switched on for the workspace,
//               and this buyer's consent 'granted'.
//   buyer_reply the bot answering a message the buyer sent first. The buyer has
//               just contacted us, so consent is not what is in question; but it
//               is still an automated responder, so it needs WhatsApp connected
//               AND automation on. (A buyer who has opted out is never answered
//               — whatsappBotService returns before this — except to confirm
//               the opt-out itself, which is 'compliance'.)
//   compliance  the one-line confirmation of a STOP / START. It must go even
//               with automation off (a buyer who texted STOP and heard nothing
//               will text again, and then complain); needs only a connection.
//   staff       a person chose to send this, to this buyer, now (a signing link
//               they clicked "send" on; the connection test). Needs WhatsApp
//               connected. Does not need automation or recorded consent: the
//               person is the decision. Draft generation never sends and is not
//               in scope here at all.
//
// WITHDRAWN AND OPT-OUT ARE ONE STATE. A buyer with whatsapp_opt_out set is
// 'withdrawn' whatever their consent column says, and a 'withdrawn' status is
// an opt-out (migrations/115 keeps the two columns in step; this keeps a read
// of either safe). Automated sends need consent === 'granted', so a withdrawn
// buyer, an opted-out buyer and one with nothing recorded are all refused —
// with different reasons, so "why didn't Archta message them" has an answer.

const CONSENT_STATUSES = ['not_recorded', 'granted', 'withdrawn'];

// How consent was obtained. 'bulk_attestation' is not a way a buyer agreed, it is
// the record that a member of staff attested to it for a batch (the attestation
// itself — who, when, the exact words — is in the audit log entry for the batch).
const CONSENT_METHODS = [
  { value: 'verbal', label: 'Said so in person or on a call' },
  { value: 'written_form', label: 'Signed form or agreement' },
  { value: 'whatsapp_reply', label: 'Messaged us on WhatsApp' },
  { value: 'email', label: 'Agreed by email' },
  { value: 'web_form', label: 'Ticked a box on a web form' },
  { value: 'bulk_attestation', label: 'Recorded in bulk by staff attestation' },
  { value: 'other', label: 'Other (explain in the note)' },
];
const CONSENT_METHOD_VALUES = CONSENT_METHODS.map((m) => m.value);

const NOTE_MAX = 300;

// The exact wording a member of staff attests to for a bulk record. Fixed in
// code, not typed by the client, so what the audit log says they confirmed is
// what the screen showed them. Changing it is a change to what staff attest to.
const BULK_ATTESTATION_TEXT =
  'I confirm these buyers agreed to receive WhatsApp messages from us.';

const INITIATORS = ['automated', 'buyer_reply', 'compliance', 'staff'];

// 'granted' | 'not_recorded' | 'withdrawn' — what a buyer's row means. Opt-out
// wins over everything: a row that says granted AND opted out is withdrawn.
function effectiveConsent(customer) {
  if (!customer) return 'not_recorded';
  if (customer.whatsapp_opt_out) return 'withdrawn';
  const status = customer.whatsapp_consent_status;
  return CONSENT_STATUSES.includes(status) ? status : 'not_recorded';
}

function normaliseInitiator(value) {
  return INITIATORS.includes(value) ? value : 'automated';
}

// The one decision. `workspace` is { connected, automationEnabled }; `customer`
// is the buyer row (needs whatsapp_opt_out and whatsapp_consent_status), or
// null/undefined for a send with no buyer (a staff test to a staff number).
// Returns { allowed, reason }. Reasons are stable codes: tests, the agent log
// and the skipped-notification row all carry them.
function decideSend({ initiator, workspace, customer }) {
  const kind = normaliseInitiator(initiator);
  if (!workspace || !workspace.connected) return { allowed: false, reason: 'whatsapp_not_connected' };

  if (kind === 'compliance' || kind === 'staff') return { allowed: true, reason: null };

  if (!workspace.automationEnabled) return { allowed: false, reason: 'automation_off' };

  if (kind === 'buyer_reply') {
    // A buyer who withdrew gets nothing but the confirmation; this is the
    // belt to whatsappBotService's own braces.
    return effectiveConsent(customer) === 'withdrawn'
      ? { allowed: false, reason: 'consent_withdrawn' }
      : { allowed: true, reason: null };
  }

  // automated
  if (!customer) return { allowed: false, reason: 'no_buyer_record' };
  const consent = effectiveConsent(customer);
  if (consent === 'withdrawn') return { allowed: false, reason: 'consent_withdrawn' };
  if (consent !== 'granted') return { allowed: false, reason: 'consent_not_recorded' };
  return { allowed: true, reason: null };
}

// Human wording for the codes, for the agent log's "skipped:" lines, the
// scheduled-message fallback task and the Settings screen.
const REASON_TEXT = {
  whatsapp_not_connected: 'WhatsApp is not connected for this workspace',
  automation_off: 'automatic WhatsApp sending is switched off for this workspace',
  consent_not_recorded: 'this buyer has not been recorded as agreeing to WhatsApp messages',
  consent_withdrawn: 'this buyer has opted out of WhatsApp messages',
  no_buyer_record: 'no buyer record to check consent against',
  invalid_phone: 'the buyer\'s phone number is not valid',
  no_recipient: 'no phone number on file',
};
const reasonText = (code) => REASON_TEXT[code] || String(code || 'unknown reason');

// Can automatic sending be switched ON right now? `state` is
//   { connected, testSucceededAt, connectionChangedAt, inboundVerifiable }
// Connected, and a test message has gone through THIS connection: a test older
// than the last change to the credentials proves nothing about them. And
// (audit C2-H1, #17) replies can be verified: since a delivery is accepted only
// when signed with the workspace's own App Secret (or the platform's, for a
// workspace with none), a workspace with neither would have every reply refused
// — a buyer's STOP included — while messages went out automatically.
// `inboundVerifiable` absent (an older caller) is not read as false.
function enableBlockers(state) {
  const blockers = [];
  if (!state || !state.connected) {
    blockers.push({ code: 'not_connected', text: 'Connect your own WhatsApp Business number first.' });
    return blockers;
  }
  if (state.inboundVerifiable === false) {
    blockers.push({ code: 'no_app_secret', text: 'Add your WhatsApp App Secret first, so replies from buyers (STOP included) can be received.' });
  }
  const tested = state.testSucceededAt ? Date.parse(state.testSucceededAt) : NaN;
  const changed = state.connectionChangedAt ? Date.parse(state.connectionChangedAt) : NaN;
  if (!Number.isFinite(tested)) {
    blockers.push({ code: 'no_test', text: 'Send a test message that succeeds first.' });
  } else if (Number.isFinite(changed) && tested < changed) {
    blockers.push({ code: 'stale_test', text: 'The connection changed after the last test. Send a new test message.' });
  }
  return blockers;
}

// Did Meta refuse OUR credentials (as opposed to refusing this message)? Those
// switch automation off: every further automated send would fail the same way,
// and a developer whose token expired last week should hear about it from us.
//   HTTP 401, or an error code Meta documents for token / session / permission:
//   190 access token invalid or expired, 102 session expired, 10 permission
//   denied, 200 permission error. A bad recipient (131xxx), a template problem
//   (132xxx) or the 24-hour window (131047) are about the message, not the token.
const CREDENTIAL_ERROR_CODES = [190, 102, 10, 200];
function isCredentialsError(httpStatus, metaError) {
  if (httpStatus === 401) return true;
  const code = Number(metaError && metaError.code);
  if (CREDENTIAL_ERROR_CODES.includes(code)) return true;
  return Boolean(metaError && metaError.type === 'OAuthException' && /access token|session/i.test(String(metaError.message || '')));
}

// Validates one consent change a person asks for. Returns { value } or { error }.
// `value` is what to write (status, method, note, obtainedAt).
function validateConsentInput(input, { now = new Date(), bulk = false } = {}) {
  const status = input && input.status;
  if (status !== 'granted' && status !== 'withdrawn') {
    return { error: 'status must be "granted" or "withdrawn". (A buyer cannot be set back to "not recorded".)' };
  }
  const note = input.note == null ? null : String(input.note).trim();
  if (note && note.length > NOTE_MAX) return { error: `The note is ${NOTE_MAX} characters at most.` };

  let method = input.method == null || input.method === '' ? null : String(input.method);
  if (status === 'granted') {
    if (!method) return { error: 'Say how the buyer agreed (method).' };
    if (!CONSENT_METHOD_VALUES.includes(method)) return { error: `method must be one of: ${CONSENT_METHOD_VALUES.join(', ')}.` };
    // The bulk method is set by the bulk route alone; a single record cannot claim it.
    if (method === 'bulk_attestation' && !bulk) return { error: 'bulk_attestation is only used by the bulk record.' };
    if (method === 'other' && !note) return { error: 'Explain "other" in the note.' };
  } else {
    // A withdrawal records how it reached us, but never needs convincing.
    if (method && !CONSENT_METHOD_VALUES.includes(method)) return { error: `method must be one of: ${CONSENT_METHOD_VALUES.join(', ')}.` };
    if (method === 'bulk_attestation') method = null;
  }

  let obtainedAt = now;
  if (input.obtained_at) {
    const d = new Date(input.obtained_at);
    if (Number.isNaN(d.getTime())) return { error: 'obtained_at is not a date.' };
    if (d.getTime() > now.getTime() + 60_000) return { error: 'obtained_at cannot be in the future.' };
    obtainedAt = d;
  }
  return { value: { status, method, note: note || null, obtainedAt: obtainedAt.toISOString() } };
}

module.exports = {
  CONSENT_STATUSES,
  CONSENT_METHODS,
  CONSENT_METHOD_VALUES,
  NOTE_MAX,
  BULK_ATTESTATION_TEXT,
  INITIATORS,
  effectiveConsent,
  normaliseInitiator,
  decideSend,
  reasonText,
  enableBlockers,
  isCredentialsError,
  validateConsentInput,
};
