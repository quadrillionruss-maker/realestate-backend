// outrightSale.js — the choices an outright sale offers, in ONE place.
//
// The UI reads these from the API (GET /reservations/outright-defaults); it keeps no copy.
// The database holds the CODE of a discount reason, never its wording, so a label can be
// reworded here without touching a stored row.

// How long a cash buyer is given to pay, from the day the sale is made. A workspace picks one
// (re_org_settings.outright_pay_by_days, migrations/118); the reservation form pre-fills the
// date from it and a person may change the date for that one sale. Nothing else is accepted.
const PAY_BY_DAY_OPTIONS = [7, 14, 30];
const DEFAULT_PAY_BY_DAYS = 14;

// The furthest a single sale's pay-by date may be set. The setting only offers 7, 14 or 30,
// but a date typed per sale could otherwise be a typo for the year 2062 that quietly never
// comes due. A sale needing longer than this is an installment plan.
const MAX_PAY_BY_DAYS_AHEAD = 365;

// Why a price below the list price was agreed. `requiresText` reasons need an explanation in
// the person's own words, at least MIN_REASON_TEXT_LENGTH characters once trimmed (the
// database enforces the same floor for 'other').
const DISCOUNT_REASONS = [
  { code: 'bulk_purchase', label: 'Bulk purchase', requiresText: false },
  { code: 'promotional_discount', label: 'Promotional discount', requiresText: false },
  { code: 'director_approval', label: 'Director/owner approval', requiresText: false },
  { code: 'negotiated_price', label: 'Negotiated price', requiresText: false },
  { code: 'other', label: 'Other', requiresText: true },
];
const MIN_REASON_TEXT_LENGTH = 10;
const MAX_REASON_TEXT_LENGTH = 500;

// What an outright sale is called, wherever it is shown to staff. `staffOnly` labels are never
// sent to a buyer: the portal reads `portalLabel` instead.
const OUTRIGHT_STATUS = {
  awaiting_payment: { label: 'Awaiting payment', tone: 'neutral', staffOnly: false },
  part_paid: { label: 'Part paid', tone: 'warn', staffOnly: false },
  paid: { label: 'Paid', tone: 'good', staffOnly: false },
  past_pay_by: { label: 'Past pay-by date', tone: 'clay', staffOnly: true },
};

module.exports = {
  PAY_BY_DAY_OPTIONS,
  DEFAULT_PAY_BY_DAYS,
  MAX_PAY_BY_DAYS_AHEAD,
  DISCOUNT_REASONS,
  MIN_REASON_TEXT_LENGTH,
  MAX_REASON_TEXT_LENGTH,
  OUTRIGHT_STATUS,
};
