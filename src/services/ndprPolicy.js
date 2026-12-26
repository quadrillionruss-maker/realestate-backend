// ndprPolicy.js — the NDPR/NDPA rules, with no database and no Express, so they
// can be unit-tested directly (src/test/logic.test.js) the way permissions.js is.
//
// What lives here: which privacy-notice version a buyer must have acknowledged,
// how an erasure request is routed (hard delete vs partial erasure), when the
// retention period ends, and how the owner's preview is worded. What does not:
// any query. erasureService.js does the I/O; the SQL functions in
// migrations/100 do the erasing.
//
// ── PENDING LEGAL ADVICE ───────────────────────────────────────────────────
// The retention period (ERASURE_RETENTION_YEARS, default 6) and the date its
// clock starts from (the buyer's most recent financial record) are PLACEHOLDERS
// chosen so the mechanism can be built and tested. Neither is a legal
// determination. Nothing in this file may be read as one; change the env value
// or RETENTION_BASIS when counsel decides.

// The privacy notice a buyer acknowledges. Bump this string whenever
// frontend/privacy.html changes in substance and every buyer is asked again on
// their next portal visit. It is deliberately not derived from the file: the
// legal text is not edited by code, and a version is a statement that someone
// decided the change matters.
const PRIVACY_NOTICE_VERSION = '2026-12-09';
const PRIVACY_NOTICE_PATH = '/privacy.html';

// How long an owner's reason must be (approve or reject).
const MIN_DECISION_REASON_LENGTH = 3;
const MAX_DECISION_REASON_LENGTH = 1000;

const RETENTION_BASIS = 'the buyer\'s most recent payment, receipt, letter or escrow record';

// A buyer has acknowledged the CURRENT notice, or has not.
function consentIsCurrent(customer) {
  return Boolean(customer && customer.consent_given_at
    && customer.consent_notice_version === PRIVACY_NOTICE_VERSION);
}

// 'hard_delete' only when nothing that must be retained exists.
function decideMode(footprint) {
  const f = (footprint && footprint.financial) || {};
  const retained = Number(f.payments || 0) + Number(f.documents || 0)
    + Number(f.escrow_holdings || 0) + Number(f.legal_cases || 0);
  return retained > 0 ? 'partial' : 'hard_delete';
}

// lastRecordAt + N whole years, as 'YYYY-MM-DD' (UTC, so it matches the SQL
// function's current_date). 29 Feb + 1 year is 28 Feb, not 1 Mar.
function retentionUntil(lastRecordAt, years, today = new Date()) {
  const base = lastRecordAt ? new Date(lastRecordAt) : today;
  const start = Number.isNaN(base.getTime()) ? today : base;
  const y = start.getUTCFullYear() + Number(years);
  const m = start.getUTCMonth();
  const d = start.getUTCDate();
  const lastDayOfMonth = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m, Math.min(d, lastDayOfMonth))).toISOString().slice(0, 10);
}

// What the scrub changes, in words an owner can read. Order is display order.
const SCRUB_LABELS = [
  ['messages', 'Portal messages between the buyer and your team'],
  ['activities', 'Call, visit and note entries about the buyer'],
  ['hardship_requests', 'Payment-pause request text'],
  ['financing_requests', 'Bank-financing request notes'],
  ['promise_notes', 'Payment-promise notes and who was spoken to'],
  ['scheduled_messages', 'Scheduled messages (unsent ones are cancelled)'],
  ['community_posts', 'Community posts'],
  ['community_replies', 'Community replies'],
  ['portal_notifications', 'Portal notifications'],
  ['survey_comments', 'Satisfaction-survey comments'],
  ['notifications', 'Sent emails and texts (recipient, subject and body; the delivery record stays)'],
  ['ai_conversations', 'Archta Intelligence conversations that name the buyer'],
  ['ai_feedback', 'Archta Intelligence feedback that names the buyer'],
  ['ai_insights', 'Proactive AI insights that name the buyer'],
  ['briefs', 'Daily briefs that name the buyer'],
  ['tasks', 'Tasks that name the buyer'],
  ['agent_actions', 'AI-agent action logs that name the buyer'],
  ['decision_ledger', 'Decision-ledger entries about the buyer'],
  ['payment_stress_snapshots', 'Payment-stress assessments (the category and the counts behind it)'],
  ['inquiries', 'Sales inquiries (where the person came from, who worked them)'],
  ['inquiry_stage_events', 'Inquiry stage history, including any loss reason and objection'],
  // Since migrations/116 an inquiry is kept without the person rather than removed.
  ['inquiries_anonymised', 'Sales inquiries (the person is removed; source, project and stage dates are kept anonymously)'],
  // migrations/129: free text added since 100, and the project timeline.
  ['closure_reasons', 'Why a sale with money on it was cancelled or completed (the outcome and figures stay)'],
  ['received_reasons', 'Why a payment was recorded as received on an earlier date (the date and amount stay)'],
  ['discount_reasons', 'Why an outright price was discounted (the figures stay)'],
  ['project_events', 'Project timeline entries (the entry and its amounts stay; the name becomes "buyer #<id>")'],
  ['audit_entries', 'Audit-log entries (the entry stays; the name becomes "buyer #<id>")'],
];

const FINANCIAL_LABELS = [
  ['payments', 'Payments, including voided and deleted ones', 'financial record'],
  ['documents', 'Receipts, allocation letters and other documents', 'financial record'],
  ['escrow_holdings', 'Escrow holdings', 'financial record'],
  ['legal_cases', 'Legal cases', 'legal record'],
];

const DELETE_LABELS = [
  ['reservations', 'Reservations'],
  ['installment_plans', 'Installment plans'],
  ['installment_rows', 'Installment schedule rows'],
  ['commissions', 'Commission records'],
  ['handover_checklists', 'Handover checklists'],
  ['snag_photos', 'Snag photos in storage'],
  ['referrals', 'Referral records'],
  ['decision_ledger', 'Decision-ledger entries'],
  ['action_outcomes', 'Collections outcome records'],
];

const LIMITATIONS = [
  'Text that is not linked to the buyer by a record (emails, audit entries, AI conversations, tasks, briefs) is found by the buyer\'s full name, email and phone as stored. A mention by first name alone, or by a phone number in a format never stored, is not found.',
  'Backups and database snapshots taken before the erasure are not edited; they age out on the hosting provider\'s schedule.',
  'Copies already sent to the buyer (emailed receipts, WhatsApp messages) and anything a payment processor holds are outside Archta\'s control.',
];

function present(counts, labels) {
  return labels
    .map(([key, label]) => ({ key, label, count: Number((counts || {})[key] || 0) }))
    .filter((row) => row.count > 0);
}

// The owner's preview: what goes now, what stays and until when, what happens
// afterwards. `years` and `today` are injected so this stays pure.
function buildPreview({ footprint, scrub, years, today = new Date() }) {
  const mode = decideMode(footprint);
  const financial = (footprint && footprint.financial) || {};
  const related = (footprint && footprint.related) || {};
  const until = mode === 'partial' ? retentionUntil(financial.last_record_at, years, today) : null;

  const retention = {
    years: Number(years),
    basis: RETENTION_BASIS,
    last_record_at: financial.last_record_at || null,
    until,
    pending_legal_advice: true,
  };

  if (mode === 'hard_delete') {
    return {
      mode,
      headline: 'This buyer has no payments, receipts, letters, escrow or legal records, so they will be permanently deleted.',
      irreversible: true,
      retention,
      erase_now: present(scrub, SCRUB_LABELS),
      delete_now: present({ ...related, buyer: 1 }, [['buyer', 'The buyer record (name, phone, email, portal link)'], ...DELETE_LABELS]),
      retained: [],
      afterwards: [
        'Nothing further is scheduled. Units the buyer held become available again.',
        'The delivery record of each email or text, and every audit-log entry, remain with the buyer\'s details replaced.',
      ],
      limitations: LIMITATIONS,
    };
  }

  return {
    mode,
    headline: 'This buyer has financial or legal records that must be kept, so they are partially erased now and fully anonymised when the retention period ends.',
    irreversible: true,
    retention,
    erase_now: [
      ...present(scrub, SCRUB_LABELS),
      { key: 'portal_links', label: 'Every buyer-portal link (all stop working)', count: 1 },
      { key: 'marketing', label: 'Marketing and WhatsApp messages are switched off', count: 1 },
    ],
    delete_now: [],
    retained: [
      ...present(financial, FINANCIAL_LABELS).map((row) => ({
        key: row.key,
        label: row.label,
        count: row.count,
        reason: `Kept as a ${FINANCIAL_LABELS.find(([k]) => k === row.key)[2]}. The buyer\'s name, phone and email stay on it, and its stored PDF is kept, until then.`,
        until,
      })),
      { key: 'identity', label: 'Name, phone and email on the buyer record', count: 1, reason: 'They identify whose financial record this is.', until },
    ],
    afterwards: [
      `On ${until} (or the first daily run after it) the name becomes "Erased buyer", the phone and email are cleared, and the payer name is removed from their payments.`,
      'At the same time their stored PDFs (receipts, allocation letters and other documents, escrow files, snag photos), every earlier version of each and the file of any voided receipt, are deleted from storage and their storage paths cleared, and the signature and signing IP captured on their documents are cleared, and the IP is removed from the audit entry of the signing (that a document was signed, and when, is kept, and so is the entry). The records themselves remain.',
      'Until then no receipt or letter is regenerated, redacted or removed, and no captured signature is cleared. Payment amounts, dates and references are never altered.',
    ],
    limitations: LIMITATIONS,
  };
}

module.exports = {
  PRIVACY_NOTICE_VERSION,
  PRIVACY_NOTICE_PATH,
  MIN_DECISION_REASON_LENGTH,
  MAX_DECISION_REASON_LENGTH,
  RETENTION_BASIS,
  consentIsCurrent,
  decideMode,
  retentionUntil,
  buildPreview,
};
