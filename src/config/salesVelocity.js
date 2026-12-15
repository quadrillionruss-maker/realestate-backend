// salesVelocity.js — the thresholds, wording and codes of Sales Velocity Intelligence
// (batch B). Pure data: no database, no Express, nothing that reads the clock.
//
// The NUMBERS below are documented starting points, not fitted values. Change one and
// bump MODEL_VERSION: a snapshot records the version that wrote it, so figures made
// under different rules are never compared as if they were the same.

const MODEL_VERSION = 1;

// ── Minimum evidence ────────────────────────────────────────────────────────
// Below these a figure is not shown as a rate, nothing is ranked and nothing is called
// best or weakest. The counts themselves are always shown.
const MIN_COHORT = 20;              // the denominator of any conversion
const MIN_AGENTS = 3;               // agents needed before any ranking
const MIN_AGENT_INQUIRIES = 20;     // mature inquiries each of them needs
const MIN_TIMED = 10;               // converted inquiries behind an overall average time
const MIN_TIMED_SPLIT = 5;          // …and behind one row of a split
const MIN_INVENTORY = 10;           // available units at the start of an absorption window
const MIN_AGEING_UNITS = 5;         // units with a known start behind a group's median age
const MIN_BUDGET_COVERAGE = 0.5;    // share of inquiries with a budget before price bands convert
const MIN_PROJECTS = 2;             // projects needed before one is classified against the rest

// n at or above which a result is 'medium' and 'high'; from the minimum to `medium` is 'low'.
const RELIABILITY = { medium: 50, high: 100 };

// ── Time ────────────────────────────────────────────────────────────────────
// An inquiry is "mature" once it is this old: it has had a fair chance to move. The same
// window is used to compare periods — each inquiry is measured for exactly this long, so
// an older month does not look better only because it has had longer.
const MATURITY_DAYS = 30;
const FOLLOW_UP_DAYS = 7;           // an activity logged within this many days counts as follow-up
const DEFAULT_PERIOD_DAYS = 90;
const MAX_PERIOD_DAYS = 1096;       // three years
const HISTORY_MONTHS = 6;           // cohort months in the historical comparison
const SLOW_MOVING_DAYS = 180;       // a group's median age before it is worth a recommendation
const AGE_BUCKETS = [
  { key: 'd0_30', label: '0–30 days', max: 30 },
  { key: 'd31_90', label: '31–90 days', max: 90 },
  { key: 'd91_180', label: '91–180 days', max: 180 },
  { key: 'd181', label: 'Over 180 days', max: Infinity },
];
const PRICE_BANDS = [
  { key: 'low', label: 'Lower third' },
  { key: 'mid', label: 'Middle third' },
  { key: 'high', label: 'Upper third' },
];

// ── Wording (the specification's own, where it gives one) ───────────────────
const MESSAGES = {
  conversion: 'Not enough qualified inquiries to establish a reliable conversion trend.',
  reservation_payment: 'Not enough reservations to establish a reliable payment conversion.',
  time: 'Not enough converted inquiries to establish a reliable average time.',
  absorption: 'Insufficient historical inventory data.',
  absorption_small: 'Not enough available inventory at the start of the period to state a reliable absorption rate.',
  ageing: 'Insufficient historical inventory data to calculate ageing accurately.',
  agents: 'Not enough mature inquiries per agent to compare agents fairly.',
  price_bands: 'Not enough inquiries carry a budget to compare conversion by price band.',
  bottleneck: 'Not enough qualified inquiries to establish a reliable conversion trend.',
};

// ── Recommendations ─────────────────────────────────────────────────────────
// The recommendation and the human's decision are all that is stored (no outcome is
// tracked). A decision carries a CODE, never typed text: these tables are never edited
// or deleted from, so free text would be personal data nothing could remove.
const DECISIONS = ['accepted', 'dismissed', 'deferred'];
const DECISION_REASONS = {
  accepted: [
    { value: 'will_investigate', label: 'We will look into it' },
    { value: 'already_in_progress', label: 'Already being worked on' },
  ],
  dismissed: [
    { value: 'known_explanation', label: 'There is a known explanation' },
    { value: 'data_incomplete', label: 'The records behind it are incomplete' },
    { value: 'not_relevant', label: 'Not relevant to us' },
    { value: 'disagree', label: 'We disagree with it' },
  ],
  deferred: [
    { value: 'waiting_for_data', label: 'Waiting for more data' },
    { value: 'no_capacity', label: 'No capacity right now' },
    { value: 'revisit_later', label: 'Revisit later' },
  ],
};
// An accepted or dismissed recommendation is not raised again for this long. One that is
// still undecided or deferred is never raised twice.
const RECOMMENDATION_REPEAT_DAYS = 30;

// ── Jobs and limits ─────────────────────────────────────────────────────────
const ASSESS_NOW_MIN_INTERVAL_MINUTES = 10;
const NARRATION_DAILY_LIMIT = 3;    // calls to the model per workspace per Lagos day, failures included
const NARRATION_TIMEOUT_MS = 20_000;

module.exports = {
  MODEL_VERSION,
  MIN_COHORT, MIN_AGENTS, MIN_AGENT_INQUIRIES, MIN_TIMED, MIN_TIMED_SPLIT, MIN_INVENTORY,
  MIN_AGEING_UNITS, MIN_BUDGET_COVERAGE, MIN_PROJECTS, RELIABILITY,
  MATURITY_DAYS, FOLLOW_UP_DAYS, DEFAULT_PERIOD_DAYS, MAX_PERIOD_DAYS, HISTORY_MONTHS,
  SLOW_MOVING_DAYS, AGE_BUCKETS, PRICE_BANDS, MESSAGES,
  DECISIONS, DECISION_REASONS, RECOMMENDATION_REPEAT_DAYS,
  ASSESS_NOW_MIN_INTERVAL_MINUTES, NARRATION_DAILY_LIMIT, NARRATION_TIMEOUT_MS,
};
