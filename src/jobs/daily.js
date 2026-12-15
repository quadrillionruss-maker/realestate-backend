// jobs/daily.js — 07:00 Africa/Lagos: mark overdue, then brief every org.
//
// Scheduled by requiring this file once — server.js does it at the bottom.
//
// The host keeps the web process alive, so node-cron is enough; there is no
// need for a separate scheduler service at this size. Set RE_DISABLE_CRON=true
// to keep it quiet in local development or tests.
//
// One caveat if this ever runs on more than one instance: each instance
// schedules its own timer, so the job would run once per instance. The brief
// upserts on (organization_id, brief_date) and markOverdue is idempotent, so
// duplicates are harmless — but it does mean duplicate OpenAI calls.
//
// 07:00 Lagos is chosen so the brief is already waiting when the MD opens the
// app — the product's whole promise is that the thinking happened overnight.

const cron = require('node-cron');
const env = require('../config/env');
const { supabaseAdmin } = require('../middleware/orgContext');
const { markOverdue, lagosToday } = require('../services/overdueService');
const { generateDailyBrief, isMonday } = require('../services/aiBrief');
const { sweepBrokenPromises } = require('../services/promiseService');
const { sweepEscalations } = require('../services/escalationService');
const { sweepUnresolvedOutcomes } = require('../services/outcomeService');
const { sweepStaleEntries: sweepStaleDecisionLedgerEntries } = require('../services/decisionLedgerService');
const { recomputeForAllOrgs: recomputeRecoveryPlaybook } = require('../services/recoveryPlaybookService');
const { recomputeForAllOrgs: recomputeDeveloperDna } = require('../services/developerDnaService');
const aiAssistant = require('../services/aiAssistantService');
const { notifyOverdue, remindUpcoming } = require('../services/overdueAlerts');
const { checkTenancyRenewals } = require('../services/rentalService');
const { sweepOverdueContractorPayments } = require('../services/contractorService');
const { computeAndStoreForOrg } = require('../services/projectHealthService');
const { sweepExpiredDocuments } = require('../services/documentService');
const { checkScheduledMessages } = require('../services/scheduledMessageService');
const { sendDueScheduledCampaigns } = require('../services/campaignService');
const { mapWithConcurrency } = require('../utils/concurrency');
const collectionsAgent = require('../services/collectionsAgent');
const documentAgent = require('../services/documentAgent');
const salesAgent = require('../services/salesAgent');
const financeAgent = require('../services/financeAgent');
const marketIntelAgent = require('../services/marketIntelAgent');
const { takeSnapshotsForOrg: takeForecastSnapshots } = require('../services/forecastService');
const { runScheduledForOrg: reconcileOrg, createTransactionCache } = require('../services/reconciliationService');
const { computeAndStoreForOrg: assessPaymentStress, pruneSnapshots: pruneStressSnapshots } = require('../services/paymentStressService');
const { anonymiseDue } = require('../services/erasureService');
const { fileRetentionReviews: fileProspectRetentionReviews } = require('../services/inquiryService');
const { runDailySnapshots: runSalesVelocity } = require('../services/salesVelocityService');

const SCHEDULE = env.cron.schedule;

// TASK 1 — one row per run, so the admin dashboard's Health section can show
// "last run 14 minutes ago" instead of nothing. Never lets recording itself
// fail the job it's timing — a missed audit row is a much smaller problem
// than an installment sweep that silently stopped running because writing
// to re_cron_runs threw.
async function startCronRun(jobName) {
  try {
    const { data, error } = await supabaseAdmin
      .from('re_cron_runs')
      .insert({ job_name: jobName })
      .select('id')
      .single();
    if (error) throw error;
    return data.id;
  } catch (err) {
    console.warn(`[re-daily] could not record start of ${jobName} run:`, err.message);
    return null;
  }
}

async function finishCronRun(runId, { orgsProcessed = null, errors = [] } = {}) {
  if (!runId) return;
  try {
    // supabase-js returns a failed write, it does not throw one — without this
    // the whole point of the row (a morning that looks wrong) vanished silently.
    const { error } = await supabaseAdmin
      .from('re_cron_runs')
      .update({ finished_at: new Date().toISOString(), orgs_processed: orgsProcessed, errors })
      .eq('id', runId);
    if (error) throw error;
  } catch (err) {
    console.warn('[re-daily] could not record finish of cron run:', err.message);
  }
}

// One org's OpenAI call running slow (a real, ordinary state — not a rare
// hard-down) used to delay every org queued behind it in a strictly serial
// loop; this runs up to `limit` orgs at once instead. The file's own header
// already discloses that a duplicate run across instances is tolerated, so
// bounding concurrency within ONE run is enough — nothing here needs the
// coordination a real job queue would add.
const ORG_CONCURRENCY = 8;

// SECTION 11 — one agent, one org, never lets a failure propagate past its
// own log line. Named consistently ("[re-daily] agent X failed for org Y")
// so a bad morning is greppable by agent, not just by "something broke".
async function runAgent(orgId, name, fn, failedSteps = []) {
  try {
    await fn();
  } catch (err) {
    console.error(`[re-daily] ${name} agent failed for org ${orgId}:`, err.message);
    failedSteps.push(`agent:${name}`);
  }
}

// What goes into re_cron_runs.errors for a run, from what runDailyJob returned.
// The Health view used to read "last run, 14 minutes ago" for a morning on which
// every workspace's brief had failed, because each failure is caught and logged
// per workspace and the row only ever recorded a job-level throw. Pure.
//
//   · one `workspaces` entry whenever a per-workspace loop ran: how many ended
//     with every step ok, how many had at least one failed step, which ones and
//     at which step. Written on a clean morning too (failed: 0), so "all 40
//     fine" is a fact on the record rather than an absence.
//   · `enumeration_failed` when the list of workspaces itself could not be read
//     — otherwise zero workspaces processed looks like a quiet day.
//   · `paystack_truncated` per cut-short Paystack list (see reconciliationService).
//
// The id list is capped so a platform-wide failure cannot write a huge row; the
// counts are always exact.
const MAX_FAILED_IDS_RECORDED = 100;

function cronRunErrors(result) {
  const out = [];
  if (!result || typeof result !== 'object') return out;
  if (result.enumerationError) out.push({ type: 'enumeration_failed', message: String(result.enumerationError) });
  const w = result.workspaces;
  if (w) {
    const failed = w.failed || [];
    out.push({
      type: 'workspaces',
      total: w.total,
      succeeded: w.succeeded,
      failed: failed.length,
      failed_ids: failed.slice(0, MAX_FAILED_IDS_RECORDED).map((f) => f.id),
      failed_steps: Object.fromEntries(failed.slice(0, MAX_FAILED_IDS_RECORDED).map((f) => [f.id, f.steps])),
      ...(failed.length > MAX_FAILED_IDS_RECORDED ? { failed_ids_omitted: failed.length - MAX_FAILED_IDS_RECORDED } : {}),
    });
  }
  const paystack = result.paystack;
  if (paystack && Array.isArray(paystack.truncations)) {
    for (const t of paystack.truncations) {
      out.push({ type: 'paystack_truncated', ...t, workspaces_affected: paystack.workspaces_truncated || 0 });
    }
  }
  return out;
}

// ORDER MATTERS, and each step depends on the one above it:
//
//   1. markOverdue          pending → overdue, so "overdue" means one thing
//   2. sweepBrokenPromises  a promise whose date passed unpaid is now broken
//   3. sweepEscalations     stage follows the (now correct) overdue counts
//   4. checkTenancyRenewals a lease due inside 60 days gets flagged, once
//   5. notifyOverdue        reps and the MD hear about it
//   6. generateDailyBrief   the AI reads the settled picture, not a moving one
//
// Running the brief before the sweeps would have it describe yesterday's state
// in this morning's email, which is the one thing it must never do.
async function runDailyJob() {
  // AUDIT FIX (A1) — every sibling step below already fails soft with its
  // own .catch(); this one didn't, so a single markOverdue() failure (a
  // transient database error, same class of thing every step here guards
  // against) used to throw straight out of runDailyJob() and skip every
  // later step — the promise sweep, the escalation sweep, the brief, the
  // whole rest of the platform-wide job — for EVERY org, not just this one.
  const flipped = await markOverdue().catch((err) => {
    console.error('[re-daily] markOverdue failed:', err.message);
    return 0;
  });
  console.log(`[re-daily] marked ${flipped} installment(s) overdue`);

  const promises = await sweepBrokenPromises().catch((err) => {
    console.error('[re-daily] promise sweep failed:', err.message);
    return { broken: 0, kept: 0 };
  });
  if (promises.broken || promises.kept) {
    console.log(`[re-daily] promises: ${promises.broken} broken, ${promises.kept} kept`);
  }

  const escalations = await sweepEscalations().catch((err) => {
    console.error('[re-daily] escalation sweep failed:', err.message);
    return { evaluated: 0, raised: 0 };
  });
  if (escalations.raised) {
    console.log(`[re-daily] raised escalation on ${escalations.raised} reservation(s)`);
  }

  // SECTION 1 (feature expansion) — outcome database. Closes any
  // still-open awaiting-payment action row (whatsapp/email/call/agent-
  // followup/campaign) past outcomeService.NO_RESPONSE_WINDOW_DAYS as
  // no_response. Platform-wide, same shape as the two sweeps above —
  // idempotent by construction (see outcomeService.sweepUnresolvedOutcomes'
  // own comment), so a retry after a partial failure just finds fewer rows
  // still open.
  const outcomeSweep = await sweepUnresolvedOutcomes().catch((err) => {
    console.error('[re-daily] outcome sweep failed:', err.message);
    return { closed: 0 };
  });
  if (outcomeSweep.closed) {
    console.log(`[re-daily] closed ${outcomeSweep.closed} unresolved outcome row(s) as no_response`);
  }

  // Decision Ledger — same shape as the outcome sweep just above: closes any
  // still-open ledger row past NO_RESPONSE_WINDOW_DAYS as 'ignored'.
  // Platform-wide, idempotent by construction (see decisionLedgerService.
  // sweepStaleEntries' own comment).
  const decisionLedgerSweep = await sweepStaleDecisionLedgerEntries().catch((err) => {
    console.error('[re-daily] decision ledger sweep failed:', err.message);
    return { closed: 0 };
  });
  if (decisionLedgerSweep.closed) {
    console.log(`[re-daily] closed ${decisionLedgerSweep.closed} stale decision ledger row(s) as ignored`);
  }

  // SECTION 4 (feature expansion) — recovery playbook. Monday only, same
  // isMonday() gate and reasoning aiBrief.js's own weekly project-health
  // summary already uses: this is a stage-by-stage RECOMMENDATION, not a
  // same-day fact like the sweeps above, and recomputing it daily would
  // just repeat last week's near-identical answer at 6x the cost.
  if (isMonday(lagosToday())) {
    const playbook = await recomputeRecoveryPlaybook().catch((err) => {
      console.error('[re-daily] recovery playbook recompute failed:', err.message);
      return { computed: 0 };
    });
    if (playbook.computed) {
      console.log(`[re-daily] recomputed the recovery playbook for ${playbook.computed} org(s)`);
    }

    // SECTION 5 (feature expansion) — developer DNA profile. Same Monday
    // gate: a workspace's own operating fingerprint moves slowly enough
    // that a weekly recompute is the right cadence, and peer benchmarking
    // needs every eligible org's row already sitting here to average
    // across on read.
    const dna = await recomputeDeveloperDna().catch((err) => {
      console.error('[re-daily] developer DNA recompute failed:', err.message);
      return { computed: 0 };
    });
    if (dna.computed) {
      console.log(`[re-daily] recomputed the developer DNA profile for ${dna.computed} org(s)`);
    }
  }

  // A tenancy inside 60 days of its end gets a task asking whether to renew or
  // end it. Filed once per lease (title-matched against open AI tasks), so a
  // sweep that runs every morning for two months does not ask twice.
  const renewals = await checkTenancyRenewals().catch((err) => {
    console.error('[re-daily] tenancy renewal sweep failed:', err.message);
    return { evaluated: 0, filed: 0 };
  });
  if (renewals.filed) {
    console.log(`[re-daily] flagged ${renewals.filed} tenancy renewal(s) for a decision`);
  }

  // SECTION 12 — pending → overdue for contractor payments, and a task for
  // the owner on each one that just flipped. Platform-wide, same as
  // markOverdue above — there is no per-org loop for this because the
  // query itself is already global and idempotent (see the function's own
  // comment on why a re-run never double-files).
  const contractorSweep = await sweepOverdueContractorPayments().catch((err) => {
    console.error('[re-daily] contractor payment sweep failed:', err.message);
    return { flagged: 0 };
  });
  if (contractorSweep.flagged) {
    console.log(`[re-daily] flagged ${contractorSweep.flagged} contractor payment(s) overdue`);
  }

  // Brief every org that has at least one RESERVATION.
  //
  // "Has a project" was the old bar and it was too low: an account that created
  // a project, entered no units and reserved nothing has nothing to report, and
  // briefing it produces "All clear today" every morning forever. The brief
  // already short-circuits an empty state without calling the model, so this was
  // never burning tokens — but it was writing a daily row of noise into
  // re_ai_briefs for every abandoned trial signup, which is the thing that
  // actually costs something at a thousand accounts.
  //
  // A reservation is the first point at which there is money to track, which is
  // the first point at which a brief says anything.
  //
  // An RPC rather than a table query: PostgREST has no DISTINCT reachable
  // through the query builder, and fetching organization_id off every
  // non-cancelled reservation platform-wide just to de-duplicate it in Node
  // is a read that grows forever to answer a question whose real answer is a
  // short list of ids (migrations/010).
  // AUDIT FIX (A2) — unguarded, a single failure of this RPC (the same
  // transient-database-error class every step above and below it already
  // guards against) used to throw straight out of runDailyJob() before the
  // per-org loop even started — skipping every org's alerts, reminders and
  // brief for the whole platform on what should have been a log line and a
  // brief with zero orgs processed, not a total outage of the morning job.
  let orgRows = [];
  let enumerationError = null;
  try {
    const { data, error } = await supabaseAdmin.rpc('distinct_reservation_org_ids');
    if (error) throw error;
    orgRows = data || [];
  } catch (err) {
    console.error('[re-daily] could not enumerate organizations for the brief:', err.message);
    enumerationError = err.message;
  }

  const orgIds = orgRows.map((r) => r.organization_id);
  let succeeded = 0;
  let alerted = 0;
  let reminded = 0;
  let healthComputed = 0;
  let warningTasksFiled = 0;
  let reconciliationTasksFiled = 0;
  let stressAssessed = 0;
  let stressTasksFiled = 0;
  // Which workspaces had a step fail, and which step. One workspace's failure
  // never stops another's (every step below is fenced), so this is the only
  // place the morning's partial failure is added up.
  const failedWorkspaces = [];
  // One Paystack read per key per run, shared by every workspace that resolves
  // to that key — see reconciliationService.createTransactionCache.
  const transactionCache = createTransactionCache();
  let reconciliationTruncated = 0;

  await mapWithConcurrency(orgIds, ORG_CONCURRENCY, async (orgId) => {
    const failedSteps = [];
    // Alerts first: a rep should hear that their buyer missed a payment even
    // if OpenAI is down and the brief fails.
    let newOverdueCount = 0;
    try {
      const result = await notifyOverdue(orgId);
      alerted += result.sent;
      newOverdueCount = result.new_overdue || 0;
    } catch (err) {
      console.error(`[re-daily] overdue alerts failed for org ${orgId}:`, err.message);
      failedSteps.push('overdue_alerts');
    }

    // SMS to buyers — three days before a due date, and the morning after one
    // is missed. Off unless the org has turned it on; see overdueAlerts.
    try {
      const result = await remindUpcoming(orgId);
      reminded += result.sent;
    } catch (err) {
      console.error(`[re-daily] buyer reminders failed for org ${orgId}:`, err.message);
      failedSteps.push('buyer_reminders');
    }

    // SECTION 15 — one health score per project per day, this org's projects
    // only (AUDIT FIX P1 — projectHealthService.js's own header on why this
    // moved from a single platform-wide call before this loop to here).
    // Deliberately BEFORE generateDailyBrief below, in this same org's own
    // turn, so a Monday brief reads today's just-computed figures, not
    // yesterday's.
    try {
      const health = await computeAndStoreForOrg(orgId);
      healthComputed += health.computed;
      warningTasksFiled += health.warningTasksFiled;
    } catch (err) {
      console.error(`[re-daily] project health sweep failed for org ${orgId}:`, err.message);
      failedSteps.push('project_health');
    }

    // Payment Stress — one category per buyer with an open balance, snapshotted
    // once a day. Before the brief, so the brief's "Buyers needing attention"
    // reads today's categories, and after the overdue sweeps at the top of this
    // job so it reads the settled picture. Fenced: a failure costs only this step.
    try {
      const stress = await assessPaymentStress(orgId);
      stressAssessed += stress.inserted;
      stressTasksFiled += stress.tasks_filed;
    } catch (err) {
      console.error(`[re-daily] payment stress assessment failed for org ${orgId}:`, err.message);
      failedSteps.push('payment_stress');
    }

    // Predictive revenue intelligence — the monthly snapshot. The 1st only
    // (Lagos), after the overdue sweeps above so it records the settled
    // picture. First view of any other day takes its own; this one exists so
    // a month's opening forecast is on file even if nobody opened the app that
    // morning. Idempotent: a second run the same day finds one and stops.
    if (lagosToday().slice(8, 10) === '01') {
      try {
        await takeForecastSnapshots(orgId);
      } catch (err) {
        console.error(`[re-daily] forecast snapshot failed for org ${orgId}:`, err.message);
        failedSteps.push('forecast_snapshot');
      }
    }

    try {
      await generateDailyBrief(orgId);
      succeeded += 1;
    } catch (err) {
      // One org's failure must not cost every other org their morning brief.
      console.error(`[re-daily] brief failed for org ${orgId}:`, err.message);
      failedSteps.push('brief');
    }

    // SECTION 6 (feature expansion) — AI assistant proactive insights.
    // Deliberately AFTER the brief above, per the commissioning spec's own
    // "once per day after brief generation" — reuses notifyOverdue's own
    // new_overdue count from moments ago rather than re-querying "who
    // became overdue today" a second time this same pass.
    try {
      const insight = await aiAssistant.checkProactiveInsights(orgId, { newOverdueCount });
      if (insight) console.log(`[re-daily] filed a proactive insight for org ${orgId}`);
    } catch (err) {
      console.error(`[re-daily] proactive insight check failed for org ${orgId}:`, err.message);
      failedSteps.push('proactive_insights');
    }

    // SECTION 11 — the five v2 agents, each one AFTER the brief above (some
    // read that day's re_ai_briefs row directly — collectionsAgent reuses
    // its drafted follow_ups verbatim, documentAgent/marketIntelAgent fold
    // their own findings back into the same row). Every outbound message any
    // of these five sends is gated by dealManager.clearance() inside the
    // agent itself — see dealManager.js's own comment on why that check
    // lives per-action rather than as one up-front pass. One agent's failure
    // must not cost the others theirs, same reasoning as every step above.
    await runAgent(orgId, 'collections', () => collectionsAgent.run(orgId), failedSteps);
    await runAgent(orgId, 'document', () => documentAgent.run(orgId), failedSteps);
    await runAgent(orgId, 'sales', () => salesAgent.run(orgId), failedSteps);
    await runAgent(orgId, 'finance', () => financeAgent.runIfDue(orgId), failedSteps);
    await runAgent(orgId, 'market-intel', () => marketIntelAgent.runIfDue(orgId), failedSteps);

    // Paystack reconciliation — the same check as Reports → Reconciliation,
    // run daily for a workspace that has a Paystack key (its own or the
    // platform's), filing one task per mismatch (never twice for the same
    // one — see reconciliationService.runScheduledForOrg). A workspace with no
    // key is skipped without a word. Last in this org's turn, and fenced: a
    // Paystack outage or a bad key costs only this step, for this org.
    try {
      const rec = await reconcileOrg(orgId, { transactionCache });
      if (!rec.skipped) reconciliationTasksFiled += rec.filed;
      if (rec.truncated) reconciliationTruncated += 1;
    } catch (err) {
      console.error(`[re-daily] reconciliation failed for org ${orgId}:`, err.message);
      failedSteps.push('reconciliation');
    }

    // Prospects nobody has touched for the retention period (a placeholder, pending
    // legal advice — PROSPECT_RETENTION_MONTHS) get one ordinary erasure request each,
    // for the OWNER to decide. Files requests only; deletes nothing. Fenced.
    try {
      await fileProspectRetentionReviews(orgId);
    } catch (err) {
      console.error(`[re-daily] prospect retention review failed for org ${orgId}:`, err.message);
      failedSteps.push('prospect_retention');
    }

    if (failedSteps.length) failedWorkspaces.push({ id: orgId, steps: failedSteps });
  });

  if (failedWorkspaces.length) {
    console.error(`[re-daily] ${failedWorkspaces.length}/${orgIds.length} workspace(s) had a failed step: `
      + failedWorkspaces.slice(0, 20).map((f) => `${f.id} (${f.steps.join(', ')})`).join('; ')
      + (failedWorkspaces.length > 20 ? `; …and ${failedWorkspaces.length - 20} more` : ''));
  }
  if (transactionCache.truncations.length) {
    console.warn(`[re-daily] ${transactionCache.truncations.length} Paystack list(s) were cut short by the page cap; `
      + `${reconciliationTruncated} workspace(s) had payments left unchecked (no "not found" tasks filed for them)`);
  }

  console.log(`[re-daily] briefed ${succeeded}/${orgIds.length} org(s), ${alerted} alert(s), ${reminded} reminder(s), `
    + `${renewals.filed} renewal flag(s), health computed for ${healthComputed} project(s) `
    + `(${warningTasksFiled} new warning task(s) filed), ${reconciliationTasksFiled} reconciliation task(s) filed, `
    + `${stressAssessed} payment-stress snapshot(s) taken (${stressTasksFiled} review task(s) filed)`);

  // SECTION 9 — deliberately AFTER every org's brief above, not alongside
  // the other platform-wide sweeps near the top of this function: an
  // expired-document warning is housekeeping the brief has no use for, not
  // something it needs to read the way markOverdue's freshly-swept counts
  // are. Platform-wide, same shape as the contractor/tenancy sweeps —
  // there is no per-org loop for this either, since the query is already
  // global and idempotent (see sweepExpiredDocuments' own comment).
  const expiry = await sweepExpiredDocuments().catch((err) => {
    console.error('[re-daily] document expiry sweep failed:', err.message);
    return { evaluated: 0, filed: 0 };
  });
  if (expiry.filed) {
    console.log(`[re-daily] flagged ${expiry.filed} expired unsigned document(s)`);
  }

  // Payment Stress history: daily rows for 90 days, weekly to 24 months, then
  // gone (migrations/108). Platform-wide and after every workspace's own
  // snapshot, so today's rows are never in play. pruneSnapshots never throws.
  const pruned = await pruneStressSnapshots();
  if (pruned.expired || pruned.thinned) {
    console.log(`[re-daily] payment-stress history: thinned ${pruned.thinned} daily row(s) to weekly, expired ${pruned.expired}`);
  }

  // NDPR — a buyer who was partially erased because they have financial
  // records is anonymised here once their retention period has ended
  // (ERASURE_RETENTION_YEARS, a placeholder pending legal advice). Platform-
  // wide like the sweep above, bounded per run, and fenced: a failure costs
  // only this step.
  const anonymised = await anonymiseDue().catch((err) => {
    console.error('[re-daily] buyer anonymisation failed:', err.message);
    return { due: 0, anonymised: 0, failed: 0 };
  });
  if (anonymised.due) {
    console.log(`[re-daily] anonymised ${anonymised.anonymised}/${anonymised.due} buyer(s) past their retention period`);
  }

  return {
    flipped, promises, escalations, renewals, expiry, orgs: orgIds.length, succeeded, alerted, reminded,
    healthComputed, warningTasksFiled, reconciliationTasksFiled, stressAssessed, stressTasksFiled, pruned, anonymised,
    enumerationError,
    workspaces: { total: orgIds.length, succeeded: orgIds.length - failedWorkspaces.length, failed: failedWorkspaces },
    paystack: { ...transactionCache.stats, truncations: transactionCache.truncations, workspaces_truncated: reconciliationTruncated },
  };
}

// The evening sweep. Installments are due by 18:00 Africa/Lagos
// (overdueService), so without a run just after that an installment which
// missed its deadline reads as "pending" for another thirteen hours — and a rep
// looking at the screen at 7pm is told the money is still coming.
//
// Marking overdue ONLY. No brief, no alerts, no SMS: a text message five
// minutes after a deadline is aggressive, and the morning job is where anybody
// is told anything.
const EVENING_SCHEDULE = env.cron.eveningSchedule;

async function runEveningSweep() {
  // AUDIT FIX (A1) — same fix as runDailyJob's own markOverdue() call
  // above: unguarded, a single failure here used to throw straight out of
  // runEveningSweep() and skip the promise/escalation sweeps below it too,
  // for every org, not just this one.
  const flipped = await markOverdue().catch((err) => {
    console.error('[re-evening] markOverdue failed:', err.message);
    return 0;
  });
  const promises = await sweepBrokenPromises().catch((err) => {
    console.error('[re-evening] promise sweep failed:', err.message);
    return { broken: 0, kept: 0 };
  });
  const escalations = await sweepEscalations().catch((err) => {
    console.error('[re-evening] escalation sweep failed:', err.message);
    return { evaluated: 0, raised: 0 };
  });

  console.log(`[re-evening] ${flipped} installment(s) past the 18:00 cutoff, `
    + `${promises.broken} promise(s) broken, ${escalations.raised} escalation(s) raised`);
  return { flipped, promises, escalations };
}

// SECTION 16 — hourly, independent of the 07:00/18:05 pair above: a
// message scheduled for 2pm must not sit unsent until the next sweep.
const SCHEDULED_MESSAGES_SCHEDULE = env.cron.scheduledMessagesSchedule;

async function runScheduledMessagesCheck() {
  const result = await checkScheduledMessages();
  if (result.evaluated) {
    console.log(`[re-scheduled-messages] ${result.sent} sent, ${result.failed} failed (fallback task filed for each)`);
  }
  return result;
}

// AUDIT FIX (D5) — same hourly cadence as the scheduled-message sweep
// above, for the identical reason: a campaign scheduled for 2pm must not
// sit unsent until the next morning's brief run (there isn't one for
// campaigns at all otherwise).
async function runScheduledCampaignsCheck() {
  const result = await sendDueScheduledCampaigns();
  if (result.evaluated) {
    console.log(`[re-scheduled-campaigns] ${result.sent} sent, ${result.failed} failed`);
  }
  return result;
}

// TASK 1 — wraps a scheduled run (not every direct call of runDailyJob/
// runEveningSweep, which tests and smoke scripts also make) with a
// re_cron_runs row, so the admin dashboard's Health section has something to
// read. Recording itself never affects the job's own outcome: start/finish
// are both best-effort (see startCronRun/finishCronRun above), and the
// original .catch()-and-log behaviour for the job itself is unchanged —
// this only adds the row, it does not change what happens on failure.
async function recordedRun(jobName, fn) {
  const runId = await startCronRun(jobName);
  let orgsProcessed = null;
  const errors = [];
  try {
    const result = await fn();
    orgsProcessed = typeof result?.orgs === 'number' ? result.orgs : null;
    errors.push(...cronRunErrors(result));
  } catch (err) {
    errors.push(err.message);
    throw err;
  } finally {
    await finishCronRun(runId, { orgsProcessed, errors });
  }
}

let task = null;
let eveningTask = null;
let scheduledMessagesTask = null;
let scheduledCampaignsTask = null;

// Sales Velocity — its own job, so a slow or failing funnel never delays the brief.
const SALES_VELOCITY_SCHEDULE = env.cron.salesVelocitySchedule;

let salesVelocityTask = null;

// What node-cron is handed. The handler RETURNS the run's promise, which is what
// lets node-cron see that a run is still going: it decides "overlap" from the
// promise its callback returns, so a callback that fires the job and returns
// nothing looks finished at once and `noOverlap` would do nothing at all.
function makeHandler(jobName, fn, tag) {
  return () => recordedRun(jobName, fn).catch((err) => console.error(`${tag} failed:`, err.message));
}

// The two hourly jobs send real messages. A tick that starts while the previous
// hour's is still sending would pick up the same still-due rows and send them
// twice, so a tick that finds the last one running is skipped (node-cron logs
// it) and the next hour picks the work up. The daily and evening jobs are 24 h
// and ~11 h apart and are left as they were.
const JOB_TIMEZONE = { timezone: 'Africa/Lagos' };
const HOURLY_OPTIONS = { ...JOB_TIMEZONE, noOverlap: true };

function buildSchedule() {
  return [
    { key: 'daily', expression: SCHEDULE, options: JOB_TIMEZONE, label: 'brief',
      handler: makeHandler('daily_brief', runDailyJob, '[re-daily] job') },
    { key: 'evening', expression: EVENING_SCHEDULE, options: JOB_TIMEZONE, label: 'post-cutoff sweep',
      handler: makeHandler('evening_sweep', runEveningSweep, '[re-evening] sweep') },
    { key: 'scheduledMessages', expression: SCHEDULED_MESSAGES_SCHEDULE, options: HOURLY_OPTIONS, label: 'scheduled messages',
      handler: makeHandler('scheduled_messages', runScheduledMessagesCheck, '[re-scheduled-messages] check') },
    { key: 'scheduledCampaigns', expression: SCHEDULED_MESSAGES_SCHEDULE, options: HOURLY_OPTIONS, label: 'scheduled campaigns',
      handler: makeHandler('scheduled_campaigns', runScheduledCampaignsCheck, '[re-scheduled-campaigns] check') },
    { key: 'salesVelocity', expression: SALES_VELOCITY_SCHEDULE, options: HOURLY_OPTIONS, label: 'sales velocity',
      handler: makeHandler('sales_velocity_snapshot', runSalesVelocity, '[sales-velocity] job') },
  ];
}

function start() {
  if (env.cron.disabled) {
    console.log('[re-daily] disabled via RE_DISABLE_CRON');
    return null;
  }
  if (task) return task; // require() is cached, but guard double-registration

  const tasks = {};
  for (const job of buildSchedule()) {
    tasks[job.key] = cron.schedule(job.expression, job.handler, job.options);
    console.log(`[re-daily] scheduled "${job.expression}" Africa/Lagos (${job.label})`);
  }
  task = tasks.daily;
  eveningTask = tasks.evening;
  scheduledMessagesTask = tasks.scheduledMessages;
  scheduledCampaignsTask = tasks.scheduledCampaigns;
  salesVelocityTask = tasks.salesVelocity;
  return task;
}

// Auto-start on require, so mounting is a single line in app.js.
start();

module.exports = { runDailyJob, start, buildSchedule, makeHandler, recordedRun, cronRunErrors, MAX_FAILED_IDS_RECORDED };
