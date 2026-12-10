// paymentStress.js — every number the Payment Stress category is decided by.
//
//   ┌──────────────────────────────────────────────────────────────────────┐
//   │  UNTUNED.  Nothing in this file has been fitted to this product's     │
//   │  outcomes. They are documented heuristics agreed for the pilot, the   │
//   │  same status as forecastService's RECOVERY_BY_AGE. When there is      │
//   │  enough history to check them against what buyers then did, this is   │
//   │  the one file to change — nothing else hard-codes a threshold.        │
//   └──────────────────────────────────────────────────────────────────────┘
//
// Rule-based on purpose: no model, no percentage, no probability, no
// prediction of default. The category DESCRIBES payment behaviour that is on
// record; it does not say what a buyer will do.
//
// Each of the seven signals reads one of four ways:
//   clear    the data is there and shows no problem
//   present  worth a look              (1 point)
//   strong   a clear pattern           (2 points)
//   unknown  not enough data to say    (0 points, and it does not count as known)

const UNTUNED = true;

// ── Evidence floors ─────────────────────────────────────────────────────────
// Fewer than this many installments whose TIMING can be trusted, or fewer than
// this many signals that are not "unknown", and the category is Insufficient
// Data — never a guess dressed up as a rating.
const MIN_TIMED_INSTALLMENTS = 3;
const MIN_KNOWN_SIGNALS = 3;

// A payment's timing is evidence only if it was entered about when it happened.
// The history import, and a clerk entering last month's transfer today, write a
// paid_at that is not when the buyer actually paid (the import sets it to the
// due date). created_at − paid_at beyond this many hours means "a record, not
// an observation", and that installment's timing is left out.
const MAX_RECORDING_LAG_HOURS = 36;

// ── Category from points (present = 1, strong = 2) ──────────────────────────
//   0        Stable
//   1 – 2    Watch
//   3 – 4    Elevated
//   5 +      Critical
const CATEGORY_MIN_POINTS = { stable: 0, watch: 1, elevated: 3, critical: 5 };
const POINTS = { clear: 0, unknown: 0, present: 1, strong: 2 };

// ── The six signals ─────────────────────────────────────────────────────────
const DELAYS = {
  window: 4,                   // the most recent installments looked at
  min_run: 3,                  // days-late must rise this many in a row, ending now
  present_latest_days: 3,      // …and the latest is at least this late
  strong_latest_days: 14,
};
const PARTIAL = {
  window: 6,                   // the most recent timed installments looked at
  present_count: 1,
  strong_count: 2,
};
const CONSISTENCY = {
  group: 3,                    // last 3 against the 3 before them
  min_timed: 6,                // so six timed installments are needed
  present_drop: 2,             // on-time count fell by at least this
  strong_drop: 3,
};
const PROMISES = {
  window_days: 180,
  present_count: 1,
  strong_count: 2,
};
const COMMUNICATION = {
  present_window_days: 30, present_no_answers: 2,
  strong_window_days: 60, strong_no_answers: 4,
};
// The one signal that is a FACT, not a trend: installments that are past due and
// still owe money, by overdueService's own definition (summarizeOverdue — the same
// count and age the dashboard's Overdue figures use; this file has no cutoff of
// its own). A buyer with any of these can never read Stable, and never reads
// Insufficient Data: whether there is "enough history" to see a pattern is
// irrelevant to a payment that was due and has not arrived.
//   present   at least present_count installments missed                     (1 point)
//   strong    strong_count or more missed, OR the oldest more than strong_days
//             past due                                                       (2 points)
// On top of the points, a FLOOR on the category, because the points alone cannot
// carry a buyer who has simply stopped paying — a single signal is worth at most 2
// points, which reads Watch:
//   elevated_floor   elevated_floor_count or more missed, OR the oldest at least
//                    elevated_floor_days past due, reads at least Elevated
// There is deliberately no Critical floor: Critical stays a judgement across
// several signals. (A buyer far past due on many installments reads Elevated
// unless something else also fires — see "Parked" in the hand-over notes.)
const MISSED = {
  present_count: 1,
  strong_count: 2,
  strong_days: 30,
  elevated_floor_count: 3,
  elevated_floor_days: 60,
};
const RESTRUCTURING = {
  window_days: 365,            // a restructure or a hardship request in this many days
  present_count: 1,
  strong_count: 2,
};

// ── Housekeeping, not thresholds ────────────────────────────────────────────
// A snapshot older than this many Lagos days is not shown (the job missed days,
// or the buyer no longer has an open balance).
const FRESH_DAYS = 3;
// A trend needs an earlier snapshot at least this many days before the latest.
const TREND_MIN_DAYS_APART = 7;
// Tasks filed per workspace per run when buyers newly reach Elevated or Critical.
const MAX_TASKS_PER_RUN = 25;
// How far back the job looks for "what was this buyer yesterday" (to decide a move
// UP into Elevated or Critical), and how far back a drawer read loads snapshots for
// its trend. Beyond the first there is no comparison, so nobody is flagged.
// "Assess now" (routes/paymentStress.js): at most one successful run per workspace in this
// many minutes.
const ASSESS_NOW_MIN_INTERVAL_MINUTES = 10;
const PREVIOUS_LOOKBACK_DAYS = 10;
const TREND_LOOKBACK_DAYS = 45;
// Developer DNA's "share Elevated or higher" (developerDnaService): fewer rated
// buyers than this and no percentage is shown. The same floor as the revenue
// forecast's predictive mode (10 buyers).
const DNA_MIN_RATED_BUYERS = 10;
// Pruning (migrations/108) — written here for the tests and the docs; the SQL
// function carries its own copy, and logic.test.js asserts the two agree.
const PRUNE_DAILY_DAYS = 90;
const PRUNE_EXPIRE_MONTHS = 24;

// Which rule-set wrote a snapshot (evidence.v). A snapshot is a record of what the
// model said THAT DAY and is never edited; when the rules change, the new ratings
// are written beside the old ones (migrations/110 makes the unique index per
// version) and every reader prefers the newest, ignores older-version rows as a
// baseline for a trend, a "moved up" task or a hardship recommendation, because a
// change of rules is not a change in the buyer.
//   1  the six trend signals            2  adds missed_installments
const MODEL_VERSION = 2;

const CATEGORIES = ['stable', 'watch', 'elevated', 'critical', 'insufficient_data'];
const CATEGORY_LABELS = {
  stable: 'Stable', watch: 'Watch', elevated: 'Elevated', critical: 'Critical', insufficient_data: 'Insufficient data',
};
// Order used for "worse than" and for sorting. Insufficient Data is not on the
// scale: it is the absence of a rating, so it never ranks above anything.
const CATEGORY_RANK = { insufficient_data: 0, stable: 1, watch: 2, elevated: 3, critical: 4 };

module.exports = {
  UNTUNED,
  MIN_TIMED_INSTALLMENTS, MIN_KNOWN_SIGNALS, MAX_RECORDING_LAG_HOURS,
  CATEGORY_MIN_POINTS, POINTS,
  DELAYS, PARTIAL, CONSISTENCY, PROMISES, COMMUNICATION, MISSED, RESTRUCTURING, MODEL_VERSION,
  FRESH_DAYS, TREND_MIN_DAYS_APART, MAX_TASKS_PER_RUN, PREVIOUS_LOOKBACK_DAYS, TREND_LOOKBACK_DAYS, ASSESS_NOW_MIN_INTERVAL_MINUTES,
  DNA_MIN_RATED_BUYERS, PRUNE_DAILY_DAYS, PRUNE_EXPIRE_MONTHS,
  CATEGORIES, CATEGORY_LABELS, CATEGORY_RANK,
};
