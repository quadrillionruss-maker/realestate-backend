// reconciliationService.js — PROMPT 7, Financial Reconciliation. Matches
// Archta's own payment ledger against what actually settled somewhere else:
// Paystack's own transaction list (runPaystackReconciliation, by
// paystack_reference) or a manually uploaded bank statement CSV
// (runBankTransferReconciliation, by amount + date, since a raw bank
// statement carries no reference Archta ever generated). See
// migrations/091_reconciliation.sql's own header for the two tables' shape
// and why organization_id is duplicated onto the child table.
//
// Every query here filters organization_id explicitly, same as everywhere
// else in this product (CLAUDE.md's "Org scoping") — this file has no
// special exemption just because it reads from an external provider too.
const crypto = require('crypto');
const { supabaseAdmin } = require('../middleware/orgContext');
const env = require('../config/env');
const { reportJobWarning } = require('./clientErrorService');
const { resolvePaystackSecretKey, isRealEstateReference, parseInstallmentReference } = require('./paystackService');
const { lagosToday } = require('./overdueService');
const { parseCsvToObjects, parseDate } = require('../utils/csv');
const { moneyCell } = require('../utils/amount');

const round2 = (n) => Math.round(Number(n || 0) * 100) / 100;
// Two amounts already rounded to kobo differ only by floating-point noise
// below this — anything at or above one kobo is a real discrepancy.
const centsEqual = (a, b) => Math.abs(Number(a) - Number(b)) < 0.01;

const MAX_CSV_ROWS = 1000; // matches routes/imports.js's own MAX_ROWS
const BANK_TRANSFER_MATCH_WINDOW_MS = 2 * 24 * 60 * 60 * 1000; // spec: "within a 2-day window"
const MAX_PAYSTACK_PAGES = 20; // 20 * 100/page = 2,000 transactions — generous for one reconciliation period

// ── Paystack ────────────────────────────────────────────────────────────
// Paginates Paystack's own transaction list for the period, keeping only
// REINST- namespaced references — the same isRealEstateReference() gate
// handleRealEstateCharge itself uses, since a workspace's Paystack account
// can be shared with another product entirely (paystackService.js's own
// header).
//
// Returns { transactions, truncated, read, reportedTotal }. `truncated` is true
// when the page cap stopped the read while Paystack still reported more
// transactions than were read (or, when it reports no total at all, while the
// last page was still full). That is NOT a complete list, and absence from it
// proves nothing: see matchByReference's `truncated` option and UNVERIFIED_NOTE.
async function fetchPaystackTransactions(secretKey, periodStart, periodEnd) {
  const results = [];
  let page = 1;
  let read = 0;
  let reportedTotal = null;
  let truncated = false;
  for (;;) {
    const url = `https://api.paystack.co/transaction?perPage=100&page=${page}&status=success`
      + `&from=${encodeURIComponent(periodStart)}&to=${encodeURIComponent(periodEnd)}`;
    let response;
    try {
      response = await fetch(url, {
        headers: { Authorization: `Bearer ${secretKey}` },
        signal: AbortSignal.timeout(15_000),
      });
    } catch (err) {
      throw new Error('Paystack is not responding right now. Try again shortly.');
    }
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw new Error(`Paystack ${response.status}: ${detail.slice(0, 200)}`);
    }
    const json = await response.json();
    const pageRows = json.data || [];
    read += pageRows.length;
    for (const txn of pageRows) {
      if (!isRealEstateReference(txn.reference)) continue;
      results.push({ reference: txn.reference, amount: round2(Number(txn.amount) / 100), paid_at: txn.paid_at });
    }
    const rawTotal = json.meta && json.meta.total;
    const totalKnown = rawTotal != null && Number.isFinite(Number(rawTotal));
    if (totalKnown) reportedTotal = Number(rawTotal);
    // Whether Paystack has more than this page: by its own total when it gave
    // one, otherwise by whether the page came back full.
    const more = pageRows.length > 0 && (totalKnown ? page * 100 < Number(rawTotal) : pageRows.length >= 100);
    if (!more) break;
    if (page >= MAX_PAYSTACK_PAGES) { truncated = true; break; }
    page += 1;
  }
  return { transactions: results, truncated, read, reportedTotal };
}

// The visible side of a truncation: Render's log, and the admin dashboard's
// error feed (re_client_errors, app = 'server'). Never throws.
async function warnTruncated({ read, reportedTotal, periodStart, periodEnd }) {
  const of = reportedTotal != null ? ` of ${reportedTotal}` : '';
  const message = `Paystack reconciliation read only ${read}${of} transactions for ${periodStart} to ${periodEnd} `
    + `(page cap ${MAX_PAYSTACK_PAGES}). Payments beyond the cut are not checked, and no "not found at Paystack" `
    + 'task is filed for them.';
  console.warn(`[reconciliation] ${message}`);
  await reportJobWarning('reconciliation', message).catch(() => {});
}

// One read of Paystack's list, with the warning when it comes back truncated.
async function loadTransactions(secretKey, periodStart, periodEnd) {
  const result = await fetchPaystackTransactions(secretKey, periodStart, periodEnd);
  if (result.truncated) await warnTruncated({ ...result, periodStart, periodEnd });
  return result;
}

// ONE Paystack read per key per run, shared by every workspace that resolves to
// that key. With the platform key that is every workspace without its own, and
// the transaction list is the whole account's — so without this each of N
// workspaces re-downloaded the same list (up to 20 pages each) every morning.
// The promise is what is cached, so workspaces running at the same moment share
// one in-flight read rather than starting N. A failed read is shared too: they
// all talk to the same account, and retrying N times against an outage helps
// nobody. Keyed by a hash of the key so the secret itself is never a map key
// that could be logged. Lives for one run; nothing is persisted.
function createTransactionCache() {
  const entries = new Map();
  const truncations = [];
  const stats = { fetches: 0, hits: 0 };
  return {
    get(secretKey, periodStart, periodEnd) {
      const id = `${crypto.createHash('sha256').update(String(secretKey)).digest('hex')}|${periodStart}|${periodEnd}`;
      const hit = entries.get(id);
      if (hit) { stats.hits += 1; return hit.promise; }
      stats.fetches += 1;
      const entry = { promise: null };
      entry.promise = loadTransactions(secretKey, periodStart, periodEnd).then((result) => {
        if (result.truncated) {
          truncations.push({ period_start: periodStart, period_end: periodEnd, read: result.read, reported_total: result.reportedTotal });
        }
        return result;
      });
      entries.set(id, entry);
      return entry.promise;
    },
    truncations,
    stats,
  };
}

// Said on an Archta payment that is absent from a TRUNCATED Paystack list.
const UNVERIFIED_NOTE = 'Not confirmed missing: Paystack lists more transactions for this period than Archta reads '
  + 'in one run, so this payment may simply be beyond the part that was read.';

// Exact-reference matching. archtaRows: [{id, amount, paystack_reference}].
// providerRows: [{reference, amount}]. Every Archta row is visited first
// (so an Archta payment with no Paystack match is never silently skipped),
// then every provider transaction not already claimed becomes its own
// unmatched item — a transaction Paystack settled that Archta never
// recorded at all, the discrepancy most worth surfacing.
//
// `truncated`: the provider list is a partial read. A payment missing from it is
// then UNVERIFIED, not "not found" — it is still listed (a run that checked
// less than everything must not read as clean) but marked `unverified`, which
// taskForItem refuses to turn into a task. Everything that IS in the list —
// matches, amount mismatches, a transaction Archta never recorded — is a fact
// and is reported as usual.
function matchByReference(archtaRows, providerRows, { truncated = false } = {}) {
  const providerByRef = new Map(providerRows.map((t) => [t.reference, t]));
  const claimedRefs = new Set();
  const items = [];

  for (const payment of archtaRows) {
    const txn = providerByRef.get(payment.paystack_reference);
    if (!txn) {
      items.push({
        payment_id: payment.id, provider_reference: payment.paystack_reference,
        archta_amount: payment.amount, provider_amount: null, status: 'unmatched',
        notes: truncated ? UNVERIFIED_NOTE : 'No matching Paystack transaction found for this reference in the given period.',
        ...(truncated ? { unverified: true } : {}),
      });
      continue;
    }
    claimedRefs.add(txn.reference);
    if (centsEqual(payment.amount, txn.amount)) {
      items.push({
        payment_id: payment.id, provider_reference: txn.reference,
        archta_amount: payment.amount, provider_amount: txn.amount, status: 'matched', notes: null,
      });
    } else {
      items.push({
        payment_id: payment.id, provider_reference: txn.reference,
        archta_amount: payment.amount, provider_amount: txn.amount, status: 'mismatched',
        notes: `Archta recorded ₦${payment.amount.toLocaleString('en-NG')} but Paystack settled ₦${txn.amount.toLocaleString('en-NG')}.`,
      });
    }
  }

  for (const txn of providerRows) {
    if (claimedRefs.has(txn.reference)) continue;
    items.push({
      payment_id: null, provider_reference: txn.reference,
      archta_amount: null, provider_amount: txn.amount, status: 'unmatched',
      notes: 'Paystack has a successful transaction with this reference but Archta has no matching payment recorded.',
    });
  }

  return items;
}

// Pure: keeps a provider transaction when it is one of this workspace's own
// recorded payments (by reference) or names one of this workspace's own
// installment schedules (REINST-<schedule-uuid>-<ts>). Anything else belongs
// to somebody else's workspace, or to a different product on the same account.
function filterToOrg(providerTxns, orgScheduleIds, knownReferences) {
  return providerTxns.filter((txn) => {
    if (knownReferences.has(txn.reference)) return true;
    const parsed = parseInstallmentReference(txn.reference);
    return Boolean(parsed && orgScheduleIds.has(parsed.scheduleId.toLowerCase()));
  });
}

async function scopeToOrg(orgId, providerTxns, archtaPayments) {
  const scheduleIds = [...new Set(providerTxns
    .map((t) => parseInstallmentReference(t.reference))
    .filter(Boolean)
    .map((p) => p.scheduleId.toLowerCase()))];

  const owned = new Set();
  for (let i = 0; i < scheduleIds.length; i += 100) {
    const { data, error } = await supabaseAdmin
      .from('re_installment_schedule')
      .select('id')
      .eq('organization_id', orgId)
      .in('id', scheduleIds.slice(i, i + 100));
    if (error) throw error;
    for (const row of data || []) owned.add(String(row.id).toLowerCase());
  }
  return filterToOrg(providerTxns, owned, new Set(archtaPayments.map((p) => p.paystack_reference)));
}

async function runPaystackReconciliation(orgId, { periodStart, periodEnd, transactionCache = null }) {
  const secretKey = await resolvePaystackSecretKey(orgId);
  if (!secretKey) {
    throw Object.assign(new Error('No Paystack key configured for this workspace or the platform.'), { statusCode: 503 });
  }

  const periodEndExclusive = new Date(Date.parse(`${periodEnd}T00:00:00Z`) + 86_400_000).toISOString();
  const [{ data: archtaPayments, error }, fetched] = await Promise.all([
    supabaseAdmin.from('re_payments')
      .select('id, amount, paystack_reference, paid_at')
      .eq('organization_id', orgId)
      .eq('method', 'paystack')
      .not('paystack_reference', 'is', null)
      .is('voided_at', null)
      .gte('paid_at', `${periodStart}T00:00:00Z`)
      .lt('paid_at', periodEndExclusive),
    transactionCache
      ? transactionCache.get(secretKey, periodStart, periodEnd)
      : loadTransactions(secretKey, periodStart, periodEnd),
  ]);
  if (error) throw error;
  const { transactions: providerTxns, truncated } = fetched;

  // The platform's own Paystack account is shared by every workspace that has
  // not entered its own key, so its transaction list holds OTHER workspaces'
  // payments too. Left in, each would read here as "Paystack has a payment
  // Archta never recorded" — wrong, and a cross-tenant leak once those rows
  // become tasks. A workspace's own key is its own account: nothing to scope.
  const providerScoped = secretKey === env.paystack.secretKey
    ? await scopeToOrg(orgId, providerTxns, archtaPayments || [])
    : providerTxns;

  const items = matchByReference(archtaPayments || [], providerScoped, { truncated });
  const archtaTotal = (archtaPayments || []).reduce((s, p) => s + Number(p.amount), 0);
  const providerTotal = providerScoped.reduce((s, t) => s + t.amount, 0);

  const run = await persistRun({ orgId, provider: 'paystack', periodStart, periodEnd, archtaTotal, providerTotal, items });
  // Not stored — the run row has no column for it and a migration is not worth
  // one flag; the items' notes carry the same message for anyone reading later.
  return { ...run, truncated, paystack_read: fetched.read, paystack_reported_total: fetched.reportedTotal };
}

// ── Bank transfer (manual CSV) ─────────────────────────────────────────────
// Amount + date matching, greedy-closest rather than a true optimal
// assignment: for realistic statement sizes (tens to low hundreds of rows)
// two transfers of the exact same amount landing within 2 days of each
// other is rare enough that a full bipartite-matching solver would be
// solving a problem that basically does not occur, in exchange for a lot
// more code. Each Archta payment can only be claimed once, so one payment
// is never matched to two different statement rows.
function matchByAmountAndDate(archtaRows, csvRows) {
  const pool = archtaRows.map((p) => ({ ...p, claimed: false }));
  const items = [];

  for (const csvRow of csvRows) {
    const csvTime = Date.parse(`${csvRow.date}T00:00:00Z`);
    let best = null;
    let bestDiff = Infinity;
    for (const payment of pool) {
      if (payment.claimed || !centsEqual(payment.amount, csvRow.amount)) continue;
      const diff = Math.abs(Date.parse(payment.paid_at) - csvTime);
      if (diff <= BANK_TRANSFER_MATCH_WINDOW_MS && diff < bestDiff) { best = payment; bestDiff = diff; }
    }
    if (best) {
      best.claimed = true;
      items.push({
        payment_id: best.id, provider_reference: csvRow.reference,
        archta_amount: best.amount, provider_amount: csvRow.amount, status: 'matched', notes: null,
      });
    } else {
      items.push({
        payment_id: null, provider_reference: csvRow.reference,
        archta_amount: null, provider_amount: csvRow.amount, status: 'unmatched',
        notes: `No Archta bank-transfer payment of ₦${csvRow.amount.toLocaleString('en-NG')} found within 2 days of ${csvRow.date}.`,
      });
    }
  }

  for (const payment of pool) {
    if (payment.claimed) continue;
    items.push({
      payment_id: payment.id, provider_reference: null,
      archta_amount: payment.amount, provider_amount: null, status: 'unmatched',
      notes: 'No matching row found in the uploaded bank statement.',
    });
  }

  return items;
}

async function runBankTransferReconciliation(orgId, csvText) {
  const { records } = parseCsvToObjects(csvText);
  if (!records.length) throw Object.assign(new Error('The file has no data rows.'), { statusCode: 400 });
  if (records.length > MAX_CSV_ROWS) {
    throw Object.assign(new Error(`Too many rows (${records.length}). Split the file into batches of ${MAX_CSV_ROWS}.`), { statusCode: 400 });
  }

  const csvRows = [];
  const rowErrors = [];
  for (const record of records) {
    const cell = moneyCell(record.amount, { field: 'amount' });
    const amount = cell.ok ? cell.naira : null;
    const date = parseDate(record.date);
    if (amount == null) { rowErrors.push({ row: record.__row, error: cell.message }); continue; }
    if (!date) { rowErrors.push({ row: record.__row, error: 'date is required and must be a recognisable date' }); continue; }
    csvRows.push({ reference: record.reference || null, amount, date });
  }
  if (!csvRows.length) {
    throw Object.assign(new Error('No valid rows to reconcile.'), { statusCode: 400, rowErrors });
  }

  const dates = csvRows.map((r) => r.date).sort();
  const periodStart = dates[0];
  const periodEnd = dates[dates.length - 1];
  // Widened by the match window on each side, so a statement row near the
  // edge of the file's own date range can still match an Archta payment
  // recorded just outside it.
  const lookupStart = new Date(Date.parse(`${periodStart}T00:00:00Z`) - BANK_TRANSFER_MATCH_WINDOW_MS).toISOString();
  const lookupEnd = new Date(Date.parse(`${periodEnd}T00:00:00Z`) + 86_400_000 + BANK_TRANSFER_MATCH_WINDOW_MS).toISOString();

  const { data: archtaPayments, error } = await supabaseAdmin
    .from('re_payments')
    .select('id, amount, paid_at')
    .eq('organization_id', orgId)
    .eq('method', 'bank_transfer')
    .is('voided_at', null)
    .gte('paid_at', lookupStart)
    .lt('paid_at', lookupEnd);
  if (error) throw error;

  const items = matchByAmountAndDate(archtaPayments || [], csvRows);
  const archtaTotal = (archtaPayments || []).reduce((s, p) => s + Number(p.amount), 0);
  const providerTotal = csvRows.reduce((s, r) => s + r.amount, 0);

  const run = await persistRun({ orgId, provider: 'bank_transfer', periodStart, periodEnd, archtaTotal, providerTotal, items });
  return { ...run, row_errors: rowErrors };
}

// ── Shared: persist + read back ────────────────────────────────────────────
function summarize(items) {
  const matchedCount = items.filter((i) => i.status === 'matched').length;
  const unmatchedCount = items.length - matchedCount;
  return { matchedCount, unmatchedCount, status: unmatchedCount === 0 ? 'clean' : 'discrepancies' };
}

async function persistRun({ orgId, provider, periodStart, periodEnd, archtaTotal, providerTotal, items }) {
  const { matchedCount, unmatchedCount, status } = summarize(items);

  const { data: run, error: runError } = await supabaseAdmin
    .from('re_reconciliation_runs')
    .insert({
      organization_id: orgId, provider, period_start: periodStart, period_end: periodEnd,
      archta_total: round2(archtaTotal), provider_total: round2(providerTotal),
      matched_count: matchedCount, unmatched_count: unmatchedCount, status,
    })
    .select()
    .single();
  if (runError) throw runError;

  if (items.length) {
    const { error: itemsError } = await supabaseAdmin.from('re_reconciliation_items').insert(
      // `unverified` is a flag for taskForItem, not a column.
      items.map(({ unverified: _unverified, ...item }) => ({ ...item, organization_id: orgId, reconciliation_run_id: run.id }))
    );
    if (itemsError) throw itemsError;
  }

  return { ...run, items };
}

async function listRuns(orgId) {
  const { data, error } = await supabaseAdmin
    .from('re_reconciliation_runs')
    .select('*')
    .eq('organization_id', orgId)
    .order('created_at', { ascending: false })
    .limit(50);
  if (error) throw error;
  return data || [];
}

async function getRun(orgId, runId) {
  const { data: run, error: runError } = await supabaseAdmin
    .from('re_reconciliation_runs')
    .select('*')
    .eq('id', runId)
    .eq('organization_id', orgId)
    .maybeSingle();
  if (runError) throw runError;
  if (!run) return null;

  const { data: items, error: itemsError } = await supabaseAdmin
    .from('re_reconciliation_items')
    .select('*')
    .eq('reconciliation_run_id', runId)
    .eq('organization_id', orgId)
    .order('status', { ascending: true });
  if (itemsError) throw itemsError;

  return { ...run, items: items || [] };
}

// ── Scheduled run (jobs/daily.js, 07:00 Lagos) ─────────────────────────────
// Runs the same Paystack reconciliation as the Reports button, for a
// workspace that has a Paystack key (its own or the platform's), over the last
// SCHEDULED_LOOKBACK_DAYS COMPLETE days — ending yesterday, never today, so a
// payment whose webhook is still in flight is not reported as unrecorded.
// Bank-statement reconciliation stays manual: it needs a file.
//
// Every non-matching item becomes one task for a human — the same
// "AI proposes, a person decides" shape the other agents use. It never
// changes a payment.
//
// IDEMPOTENT by mismatch identity, not by run: the lookback windows of
// consecutive days overlap, so the same mismatch is seen again tomorrow. Its
// task title is derived from the Paystack reference (+ the kind of mismatch),
// and a task with that title in ANY status blocks a new one — including one a
// person already marked done or dismissed, which must not come back every
// morning. uniq_re_tasks_open_ai_title (migrations/013) closes the race
// between two instances filing the same title at once.
const SCHEDULED_LOOKBACK_DAYS = 7;
const MAX_TASKS_PER_RUN = 25; // a runaway mismatch list drains over several mornings instead of flooding one

const naira = (n) => `₦${Number(n || 0).toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

// Pure. null for a matched item.
function taskForItem(item) {
  if (!item || item.status === 'matched') return null;
  // Absent from a list that was cut short is not evidence of absence. This is
  // the only place a "not found at Paystack" task can come from, so it is the
  // one place that has to refuse. (The note is checked too, so an item read
  // back from the database — which has no `unverified` flag — is refused alike.)
  if (item.unverified || item.notes === UNVERIFIED_NOTE) return null;
  const ref = item.provider_reference;
  if (!ref) return null;
  let kind;
  let title;
  if (item.status === 'mismatched') {
    kind = 'amount';
    title = `Reconcile: Paystack amount mismatch on ${ref}`;
  } else if (!item.payment_id) {
    kind = 'missing_in_archta';
    title = `Reconcile: Paystack payment ${ref} is not recorded in Archta`;
  } else {
    kind = 'missing_at_paystack';
    title = `Reconcile: payment ${ref} not found at Paystack`;
  }
  const amounts = [
    item.archta_amount != null ? `Archta: ${naira(item.archta_amount)}` : null,
    item.provider_amount != null ? `Paystack: ${naira(item.provider_amount)}` : null,
  ].filter(Boolean).join(' · ');
  return {
    kind,
    title,
    notes: `${item.notes || ''}${amounts ? ` ${amounts}.` : ''} `
      + 'Check it under Reports → Reconciliation, then correct the record or contact Paystack. '
      + 'Archta has not changed anything.',
    payment_id: item.payment_id || null,
  };
}

function scheduledPeriod(now = new Date()) {
  const today = lagosToday(now);
  const end = new Date(Date.parse(`${today}T00:00:00Z`) - 86_400_000);
  const start = new Date(end.getTime() - (SCHEDULED_LOOKBACK_DAYS - 1) * 86_400_000);
  return { periodStart: start.toISOString().slice(0, 10), periodEnd: end.toISOString().slice(0, 10), today };
}

async function fileReconciliationTasks(orgId, items, today) {
  const wanted = [];
  const seenTitles = new Set();
  for (const item of items) {
    const t = taskForItem(item);
    if (!t || seenTitles.has(t.title)) continue;
    seenTitles.add(t.title);
    wanted.push(t);
  }
  if (!wanted.length) return 0;

  // Any status: a done or dismissed task still means "a person has seen this".
  const existing = new Set();
  const titles = wanted.map((t) => t.title);
  for (let i = 0; i < titles.length; i += 100) {
    const { data, error } = await supabaseAdmin
      .from('re_tasks')
      .select('title')
      .eq('organization_id', orgId)
      .eq('source', 'ai')
      .in('title', titles.slice(i, i + 100));
    if (error) throw error;
    for (const row of data || []) existing.add(row.title);
  }
  const fresh = wanted.filter((t) => !existing.has(t.title)).slice(0, MAX_TASKS_PER_RUN);
  if (!fresh.length) return 0;

  // Link each task to the reservation its payment belongs to, where there is one.
  const reservationByPayment = new Map();
  const paymentIds = fresh.map((t) => t.payment_id).filter(Boolean);
  if (paymentIds.length) {
    const { data } = await supabaseAdmin
      .from('re_payments').select('id, re_installment_schedule(re_installment_plans(reservation_id))')
      .eq('organization_id', orgId).in('id', paymentIds);
    for (const row of data || []) {
      const schedule = Array.isArray(row.re_installment_schedule) ? row.re_installment_schedule[0] : row.re_installment_schedule;
      const plan = Array.isArray(schedule?.re_installment_plans) ? schedule.re_installment_plans[0] : schedule?.re_installment_plans;
      if (plan?.reservation_id) reservationByPayment.set(row.id, plan.reservation_id);
    }
  }

  let filed = 0;
  for (const t of fresh) {
    const { error } = await supabaseAdmin.from('re_tasks').insert({
      organization_id: orgId,
      title: t.title,
      notes: t.notes.trim(),
      due_date: today,
      related_reservation_id: reservationByPayment.get(t.payment_id) || null,
      source: 'ai',
    });
    if (error) {
      // 23505: another instance filed the same open title a moment ago.
      if (error.code !== '23505') console.warn('[reconciliation] could not file a task:', error.message);
      continue;
    }
    filed += 1;
  }
  return filed;
}

// One workspace. { skipped: true } — silently — when no Paystack key exists
// for it (its own or the platform's). Throws on a real failure; the caller in
// jobs/daily.js catches per org.
async function runScheduledForOrg(orgId, { now = new Date(), transactionCache = null } = {}) {
  let secretKey;
  try {
    secretKey = await resolvePaystackSecretKey(orgId);
  } catch (err) {
    // A test key on a production server (audit C3-L1): nothing real to
    // reconcile. Skipped like a workspace with no key, not an error every morning.
    if (err.code === 'PAYSTACK_TEST_KEY') return { skipped: true, filed: 0 };
    throw err;
  }
  if (!secretKey) return { skipped: true, filed: 0 };

  const { periodStart, periodEnd, today } = scheduledPeriod(now);
  const run = await runPaystackReconciliation(orgId, { periodStart, periodEnd, transactionCache });
  const filed = await fileReconciliationTasks(orgId, run.items || [], today);
  return {
    skipped: false, run_id: run.id, matched: run.matched_count, unmatched: run.unmatched_count, filed,
    truncated: Boolean(run.truncated),
  };
}

module.exports = {
  runPaystackReconciliation,
  runScheduledForOrg,
  fileReconciliationTasks,
  taskForItem,
  scheduledPeriod,
  filterToOrg,
  SCHEDULED_LOOKBACK_DAYS,
  MAX_TASKS_PER_RUN,
  MAX_PAYSTACK_PAGES,
  UNVERIFIED_NOTE,
  createTransactionCache,
  runBankTransferReconciliation,
  listRuns,
  getRun,
  // Exported for logic.test.js — pure, no database, directly unit-testable.
  matchByReference,
  matchByAmountAndDate,
  summarize,
};
