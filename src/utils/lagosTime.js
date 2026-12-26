// lagosTime.js — which Africa/Lagos calendar day or month an instant belongs to.
//
// Pure: no database, no Express, no clock of its own. It exists because a money
// figure bucketed by month must use ONE definition of "month", and the product's
// is Africa/Lagos (CLAUDE.md, "Due dates are 18:00 Africa/Lagos"; escrow's month
// match; overdueService.lagosToday).
//
// ── THE TRAP ───────────────────────────────────────────────────────────────
// `re_payments.paid_at` is a timestamptz that PostgREST returns in UTC
// ("2026-11-30T23:30:00+00:00"). Taking `.slice(0, 7)` or `.slice(0, 10)` of
// that string reads the UTC date. Lagos is UTC+1, so a payment at 00:30 Lagos on
// 1 December arrives as 23:30 UTC on 30 November and lands in NOVEMBER. The same
// goes for a bare date in a filter: `.gte('paid_at', '2026-12-01')` is read by
// Postgres as midnight UTC, which is 01:00 Lagos, so the first hour of a Lagos
// month is excluded.
//
//   lagosDateOf / lagosMonthOf   → which Lagos day / month an instant is in
//   lagosDayStartInstant         → the UTC instant a Lagos day BEGINS, for use
//                                   in a `.gte('paid_at', …)` filter
//
// Intl rather than a hard-coded +1 hour: the offset is not this file's business,
// even though Nigeria has never observed DST.

const LAGOS = 'Africa/Lagos';

const DAY = new Intl.DateTimeFormat('en-CA', { timeZone: LAGOS, year: 'numeric', month: '2-digit', day: '2-digit' });
const FULL = new Intl.DateTimeFormat('en-CA', {
  timeZone: LAGOS, year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
});

// 'YYYY-MM-DD' in Lagos for a timestamp (Date, ISO string, epoch ms). Returns
// null for an empty or unparseable value rather than throwing: callers bucket
// rows, and one bad row must not take a whole dashboard down.
function lagosDateOf(value) {
  if (value === null || value === undefined || value === '') return null;
  const when = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(when.getTime())) return null;
  return DAY.format(when);
}

// 'YYYY-MM' in Lagos for a timestamp.
function lagosMonthOf(value) {
  const date = lagosDateOf(value);
  return date ? date.slice(0, 7) : null;
}

// 'YYYY-MM-01' for the Lagos month containing a 'YYYY-MM-DD' date string.
function monthStartOfDate(dateStr) {
  return `${String(dateStr).slice(0, 7)}-01`;
}

// How far Lagos is ahead of UTC at a given instant, in ms.
function lagosOffsetMs(instantMs) {
  const parts = FULL.formatToParts(new Date(instantMs));
  const get = (type) => Number(parts.find((p) => p.type === type).value);
  const asIfUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour') % 24, get('minute'), get('second'));
  return asIfUtc - Math.floor(instantMs / 1000) * 1000;
}

// The UTC instant (ISO string) at which a Lagos calendar day begins — i.e.
// 'YYYY-MM-DD' 00:00:00 Lagos. For 2026-12-01 that is 2026-11-30T23:00:00.000Z.
// Use it as the lower bound of a month's payments: `>= this` is exactly "paid
// on or after the first of the month, Lagos time".
function lagosDayStartInstant(dateStr) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(dateStr));
  if (!m) throw new Error(`lagosDayStartInstant: expected YYYY-MM-DD, got "${dateStr}"`);
  const wallAsUtc = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  // Two passes: the offset must be read at the answer, not at the guess.
  let instant = wallAsUtc;
  for (let i = 0; i < 2; i += 1) instant = wallAsUtc - lagosOffsetMs(instant);
  return new Date(instant).toISOString();
}

// 'YYYY-MM-DD' shifted by whole days (calendar arithmetic, no clock involved).
function addDays(dateStr, days) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(dateStr));
  if (!m) throw new Error(`addDays: expected YYYY-MM-DD, got "${dateStr}"`);
  const when = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + days));
  return when.toISOString().slice(0, 10);
}

// 'YYYY-MM-DD' shifted by whole calendar months, clamped to the target month's
// last day (31 Mar - 1 month = 28 Feb), the same rule installment schedules use.
function addMonths(dateStr, months) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(dateStr));
  if (!m) throw new Error(`addMonths: expected YYYY-MM-DD, got "${dateStr}"`);
  const year = Number(m[1]); const month = Number(m[2]) - 1; const day = Number(m[3]);
  const last = new Date(Date.UTC(year, month + months + 1, 0)).getUTCDate();
  return new Date(Date.UTC(year, month + months, Math.min(day, last))).toISOString().slice(0, 10);
}

// Today's Lagos calendar date. Reads the clock at call time, so a test that
// fakes Date sees its own day.
function lagosTodayDate() {
  return lagosDateOf(new Date());
}

// A real calendar date written as YYYY-MM-DD (so 2026-13-45 is not one).
function isBareDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const when = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(when.getTime()) && when.toISOString().slice(0, 10) === value;
}

// The bounds a `paid_at` (or any timestamptz) filter should use for a from/to
// range a person typed as calendar days. A bare date is a LAGOS day:
//   from '2026-12-01'  → gte  2026-11-30T23:00:00.000Z   (00:00 Lagos on the 1st)
//   to   '2026-12-31'  → lt   2026-12-31T23:00:00.000Z   (the start of 1 Jan, Lagos)
// so the whole of the last day is in, and the first hour of the first day is in.
// Left raw, Postgres reads the bare date as midnight UTC (01:00 Lagos): the first
// hour of `from` is dropped, and `to` ends an hour into its own day.
// Anything that is not a bare date (a full timestamp a caller chose on purpose,
// or garbage the database should refuse) is passed through untouched: `from`
// as gte, `to` as lte, exactly as before.
function dateRangeBounds(from, to) {
  const out = { gte: null, lt: null, lte: null };
  if (from) out.gte = isBareDate(from) ? lagosDayStartInstant(from) : from;
  if (to) {
    if (isBareDate(to)) out.lt = lagosDayStartInstant(addDays(to, 1));
    else out.lte = to;
  }
  return out;
}

module.exports = { LAGOS, lagosDateOf, lagosMonthOf, monthStartOfDate, lagosDayStartInstant, addDays, addMonths, lagosTodayDate, isBareDate, dateRangeBounds };
