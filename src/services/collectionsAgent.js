// collectionsAgent.js — SECTION 11, v2's Collections Agent.
//
// Outbound: reuses THAT SAME DAY's aiBrief follow_ups verbatim (re_ai_briefs,
// already generated earlier in the same cron pass — jobs/daily.js runs the
// brief before any agent) rather than drafting its own wording. aiBrief's
// own rules already do exactly the work this agent needs — never drafting a
// follow_up for a legal-stage buyer, matching tone to stage — so re-reading
// its output is "reusing aiBrief drafted messages" in the most literal sense,
// not a second copy of the same drafting logic.
//
// Inbound: parseReply() is called from whatsappBotService's webhook handler
// for a buyer who currently has an overdue installment, BEFORE the general
// mini-app intent classifier runs — a reply to a collections message means
// something specific here that "check my balance" etc. does not.
const { supabaseAdmin } = require('../middleware/orgContext');
const { mapWithConcurrency } = require('../utils/concurrency');
const dealManager = require('./dealManager');
const policy = require('./whatsappPolicy');
const { logPromise } = require('./promiseService');
const { STAGES } = require('./escalationService');
const { classifyReply, findPromisedDate } = require('./replyClassifier');
const reminderCheck = require('./reminderCheck');
const { toKobo } = require('../utils/money');
const { lagosToday } = require('./overdueService');
const { nextOccurrenceUTC } = require('./contactTimingService');
const scheduledMessages = require('./scheduledMessageService');
const decisionLedger = require('./decisionLedgerService');

const AGENT_NAME = 'collections_agent';
// Decision Ledger — dealManager.js's own HUMAN_HANDLING_WINDOW_MS is not
// exported (only isWhatsAppConfigured/isHumanHandling/sentToday/clearance/
// logAction/sendWithClearance are), so this duplicates the literal with
// dealManager.js named as the source of truth — same pattern this file
// already uses for NO_RESPONSE_WINDOW_DAYS-style borrowed constants.
const HUMAN_HANDLING_WINDOW_MS = 24 * 60 * 60 * 1000;
// Which re_activities.activity_type values represent an actual contact
// channel a human chose, as opposed to 'note' (a record ABOUT the buyer,
// not a channel used to reach them) — the only types worth comparing
// against the agent's own whatsapp plan.
const CONTACT_ACTIVITY_TYPES = ['call', 'whatsapp', 'email', 'visit', 'site_visit'];
// FEATURE — dynamic reminder timing. If a buyer's own optimal send time is
// within this many minutes of right now, send in this same sweep rather
// than creating a scheduled-message row for a moment that has, for all
// practical purposes, already arrived — jobs/daily.js runs this once a day,
// not continuously, so "close enough" has to mean something coarser than
// it would on a per-minute scheduler.
const IMMEDIATE_WINDOW_MINUTES = 60;
// aiBrief.js's own rule, reused here rather than re-derived: index 4 (legal)
// never gets an automated message. Index 0 (none) has nothing overdue to
// chase. 1-3 (reminder/formal_notice/final_notice) is where this agent
// sends — the product spec's "stage 1-4 sends, stage 5 stops" maps onto
// this five-stage sequence as "every stage except none and legal".
const SENDABLE_STAGE_INDEXES = [1, 2, 3];
const STOP_STAGE_KEY = 'legal';
// AUDIT FIX (A6/P2) — same concurrency this codebase already uses for the
// daily job's own per-org loop (jobs/daily.js's ORG_CONCURRENCY) and every
// other correctly-implemented sweep: a WhatsApp send or a database round
// trip per buyer, run one at a time, turned a large org's morning sweep into
// minutes of serial network waiting that could have overlapped.
const BUYER_CONCURRENCY = 4;

// ── Outbound sweep ───────────────────────────────────────────────────────────
async function run(orgId) {
  const { data: brief } = await supabaseAdmin
    .from('re_ai_briefs')
    .select('payload')
    .eq('organization_id', orgId)
    .eq('brief_date', lagosToday())
    .maybeSingle();
  const followUps = brief?.payload?.follow_ups || [];

  let sent = 0;
  const automationOn = await dealManager.automationOpen(orgId);
  // AUDIT FIX (A6/P2) — this used to be a plain `for...of`, one buyer's
  // database reads and WhatsApp send waited on before the next buyer's even
  // started. BUYER_CONCURRENCY lanes pulling from the same list, same
  // pattern as jobs/daily.js's own per-org loop.
  await mapWithConcurrency(followUps, BUYER_CONCURRENCY, async (followUp) => {
    if (!followUp.reservation_id || !followUp.whatsapp_draft) return;

    const { data: reservation } = await supabaseAdmin
      .from('re_reservations')
      .select('id, customer_id, escalation_stage, status')
      .eq('id', followUp.reservation_id)
      .eq('organization_id', orgId)
      .maybeSingle();
    if (!reservation || reservation.status === 'cancelled') return;

    const stageIndex = STAGES.findIndex((s) => s.key === (reservation.escalation_stage || 'none'));
    if (!SENDABLE_STAGE_INDEXES.includes(stageIndex)) return;

    const { data: customer } = await supabaseAdmin
      .from('re_customers')
      .select('id, full_name, phone, whatsapp_opt_out, whatsapp_consent_status, optimal_contact_day, optimal_contact_hour')
      .eq('id', reservation.customer_id)
      .maybeSingle();
    if (!customer) return;

    // The draft was written from the morning brief. Since then the buyer may have paid,
    // promised, been paused or opted out: check before sending or queueing it.
    const basis = followUp.overdue_amount ? { owed_kobo: toKobo(followUp.overdue_amount) } : null;
    const verdict = await reminderCheck.checkPayment(orgId, {
      customerId: customer.id, reservationId: reservation.id, basis,
    });
    if (!verdict.ok) {
      await dealManager.logAction(orgId, AGENT_NAME, customer.id, 'collections_followup', `skipped: ${verdict.reason}`);
      return;
    }
    const owedNow = { owed_kobo: verdict.owedKobo };

    // FEATURE — dynamic reminder timing. No pattern yet (fewer than 3
    // payments — contactTimingService's own threshold) falls back to
    // sending in this same run, exactly as it always has — this is the
    // "default 7am" the product spec asks for, since that is when this
    // sweep itself runs.
    const nextSlot = nextOccurrenceUTC(customer.optimal_contact_day, customer.optimal_contact_hour);
    const minutesUntilSlot = nextSlot ? (Date.parse(nextSlot) - Date.now()) / 60_000 : 0;

    if (nextSlot && minutesUntilSlot > IMMEDIATE_WINDOW_MINUTES) {
      // Scheduling is the same automated send, later. No automatic sending, or no
      // recorded consent, means nothing is queued: a row that can only fail at
      // its due time and file a task is noise (the buyer stays on the overdue list).
      if (!automationOn || policy.effectiveConsent(customer) !== 'granted') {
        await dealManager.logAction(orgId, AGENT_NAME, customer.id, 'followup_scheduled_for_optimal_time',
          `skipped: ${automationOn ? 'consent_not_recorded' : 'automation_off'}`);
        return;
      }
      // Too far off to send now — hand it to the existing scheduled-message
      // pathway (scheduledMessageService's own hourly sweep, migrations/049)
      // rather than building a second delivery mechanism. That sweep checks what is
      // owed again before sending (reminderCheck.js); it does not re-run the
      // duplicate and human-handling checks of dealManager.clearance.
      try {
        // AUDIT FIX (NF7) — a buyer overdue across several consecutive days
        // (the normal collections case) used to accumulate a brand-new
        // scheduled reminder every single morning, none deduplicated or
        // cancelled — several near-identical WhatsApp nudges landing within
        // the same hour/day. At most one pending scheduled message per
        // customer from here on: today's fresh draft replaces yesterday's
        // rather than stacking beside it.
        const { data: pending } = await supabaseAdmin
          .from('re_scheduled_messages')
          .select('id, template, created_by, source')
          .eq('organization_id', orgId)
          .eq('customer_id', customer.id)
          .eq('status', 'pending');
        // Only earlier automatic reminders: a message a member of staff scheduled stays.
        for (const row of (pending || []).filter((r) => reminderCheck.kindOf(r) === 'payment')) {
          await scheduledMessages.cancel(orgId, row.id).catch(() => {});
        }

        await scheduledMessages.schedule(orgId, {
          customerId: customer.id,
          message: followUp.whatsapp_draft,
          scheduledFor: nextSlot,
          template: 'collections_agent_followup',
          relatedType: 're_reservations',
          relatedId: reservation.id,
          basis: owedNow,
        });
        await dealManager.logAction(orgId, AGENT_NAME, customer.id, 'followup_scheduled_for_optimal_time',
          `scheduled for ${nextSlot}`);
      } catch (err) {
        console.warn('[collections-agent] could not schedule optimal-time follow-up:', err.message);
      }
      return;
    }

    // Decision Ledger — checked BEFORE sendWithClearance, which will
    // independently re-check clearance (including this same human-handling
    // condition) and skip silently if it applies. This is one extra read
    // plus a conditional write, not a change to the send path itself.
    await maybeRecordChannelOverride(orgId, customer, reservation, nextSlot);

    const result = await dealManager.sendWithClearance(orgId, AGENT_NAME, customer, {
      template: 'collections_agent_followup',
      body: followUp.whatsapp_draft,
      actionType: 'collections_followup',
      reservationIds: [reservation.id],
      relatedType: 're_reservations',
      relatedId: reservation.id,
      basis: owedNow,
    });

    if (result?.status === 'sent') {
      await supabaseAdmin
        .from('re_reservations')
        .update({ last_agent_contact_at: new Date().toISOString() })
        .eq('id', reservation.id);
      sent += 1;
    }
  });

  const legalTasksFiled = await fileLegalStageTasks(orgId);

  return { sent, legal_tasks_filed: legalTasksFiled };
}

// Decision Ledger — the agent was about to contact this buyer by WhatsApp;
// if a human already has (dealManager.isHumanHandling), that is the human
// choosing a different channel/timing than the one Archta was about to act
// on, worth recording as an override. Only fires when a genuine CONTACT
// activity (not a plain note) explains the human-handling signal — that
// signal also covers non-contact actions (editing the buyer's record,
// changing a reservation) which have no channel to compare against.
async function maybeRecordChannelOverride(orgId, customer, reservation, nextSlot) {
  try {
    const humanHandling = await dealManager.isHumanHandling(orgId, customer.id, [reservation.id]);
    if (!humanHandling) return;

    const since = new Date(Date.now() - HUMAN_HANDLING_WINDOW_MS).toISOString();
    const { data: activities } = await supabaseAdmin
      .from('re_activities')
      .select('activity_type, created_at, logged_by_user_id')
      .eq('organization_id', orgId)
      .eq('customer_id', customer.id)
      .in('activity_type', CONTACT_ACTIVITY_TYPES)
      .gte('created_at', since)
      .order('created_at', { ascending: false })
      .limit(1);
    const activity = activities?.[0];
    if (!activity) return; // human-handling was some other action — no channel decision to compare

    await decisionLedger.recordDecision(orgId, {
      customerId: customer.id,
      reservationId: reservation.id,
      recommendationType: 'channel_choice',
      archtaRecommendation: {
        action: 'contact_buyer', channel: 'whatsapp', timing: nextSlot || 'immediate',
      },
      humanDecision: {
        action: 'contacted_buyer', channel: activity.activity_type,
        timing: activity.created_at, user_id: activity.logged_by_user_id,
      },
      wasOverride: activity.activity_type !== 'whatsapp',
    });
  } catch (err) {
    console.warn('[collections-agent] could not record channel-override decision:', err.message);
  }
}

// Stage 5 (legal, per the product spec's numbering) — the agent stops
// sending entirely and files one task for the owner per reservation
// instead, deduplicated the same way rentalService's renewal task and
// aiBrief's own recommendations already are (an open 'ai'-sourced task with
// the same title is refused at the database level — migrations/013).
async function fileLegalStageTasks(orgId) {
  const { data: reservations } = await supabaseAdmin
    .from('re_reservations')
    .select('id, re_customers(full_name)')
    .eq('organization_id', orgId)
    .eq('escalation_stage', STOP_STAGE_KEY)
    .neq('status', 'cancelled');

  let filed = 0;
  // AUDIT FIX (A6/P2) — same fix as run()'s own followUps loop above.
  await mapWithConcurrency(reservations || [], BUYER_CONCURRENCY, async (reservation) => {
    const title = `Legal-stage arrears — review ${reservation.re_customers?.full_name || 'this buyer'} for legal action`;
    const { error } = await supabaseAdmin.from('re_tasks').insert({
      organization_id: orgId,
      title,
      related_reservation_id: reservation.id,
      source: 'ai',
    });
    if (!error) {
      filed += 1;
      await dealManager.logAction(orgId, AGENT_NAME, null, 'legal_stage_task_filed', 'filed');
    } else if (error.code !== '23505') {
      console.warn('[collections-agent] could not file legal-stage task:', error.message);
    }
  });
  return filed;
}

// ── Inbound reply parsing ────────────────────────────────────────────────────
// What a reply says is decided by replyClassifier.js. Nothing a buyer writes changes
// their escalation stage: only a missed payment does that (escalationService's sweep).

// The date a message commits to, or null — never a guessed one.
function extractPromisedDate(text, today = lagosToday()) {
  return findPromisedDate(text, today);
}

// Finds the buyer's nearest not-yet-paid installment across their active
// plans — the one a promise or an "already paid" claim would sensibly refer
// to, since a buyer replying to a collections text is talking about
// whatever is currently overdue or next due, not a specific row they'd name
// by id.
async function findNearestOpenSchedule(orgId, customerId) {
  const { data: reservations } = await supabaseAdmin
    .from('re_reservations')
    .select(`
      id, sales_rep_id,
      re_installment_plans(status, re_installment_schedule(id, due_date, status))
    `)
    .eq('organization_id', orgId)
    .eq('customer_id', customerId)
    .neq('status', 'cancelled');

  let nearest = null;
  let nearestReservation = null;
  for (const reservation of reservations || []) {
    const plan = (Array.isArray(reservation.re_installment_plans) ? reservation.re_installment_plans : [reservation.re_installment_plans])
      .filter(Boolean).find((p) => p.status === 'active');
    for (const row of plan?.re_installment_schedule || []) {
      if (row.status !== 'pending' && row.status !== 'overdue') continue;
      if (!nearest || row.due_date < nearest.due_date) { nearest = row; nearestReservation = reservation; }
    }
  }
  return nearest ? { schedule: nearest, reservation: nearestReservation } : null;
}

// One open task per title (migrations/013). A second message from the same buyer is added
// to the open task rather than lost.
async function fileReplyTask(orgId, reservation, title, note) {
  const { error } = await supabaseAdmin.from('re_tasks').insert({
    organization_id: orgId,
    assigned_to: null,
    related_reservation_id: reservation?.id || null,
    title,
    notes: note,
    source: 'ai',
  });
  if (!error) return;
  if (error.code !== '23505') {
    console.warn('[collections-agent] could not file reply task:', error.message);
    return;
  }
  const { data: open } = await supabaseAdmin
    .from('re_tasks').select('id, notes')
    .eq('organization_id', orgId).eq('title', title).eq('source', 'ai').eq('status', 'open')
    .limit(1).maybeSingle();
  if (!open) return;
  const { error: updateError } = await supabaseAdmin
    .from('re_tasks')
    .update({ notes: `${open.notes || ''}\n\n${note}`.slice(-4000) })
    .eq('id', open.id).eq('organization_id', orgId);
  if (updateError) console.warn('[collections-agent] could not add to reply task:', updateError.message);
}

const quoted = (text) => `"${String(text || '').slice(0, 500)}"`;

// How this buyer can ask for a pause, said according to where a request of theirs stands.
async function pauseAdvice(orgId, reservation) {
  const { data: rows } = reservation
    ? await supabaseAdmin
        .from('re_hardship_requests').select('status')
        .eq('organization_id', orgId).eq('reservation_id', reservation.id)
    : { data: [] };
  const statuses = (rows || []).map((r) => r.status);
  if (statuses.includes('approved')) return 'A member of our team will contact you about your options.';
  if (statuses.includes('pending')) return 'Your payment pause request is already with our team, and they will let you know the decision.';
  return 'You can ask for a payment pause: open your buyer portal link and choose "Request payment pause". '
    + 'If you do not have the link, our team will send it to you.';
}

// Called from whatsappBotService.handleInboundMessage before the general intent
// classifier. Returns { handled: false } for a message that is not an answer about a
// payment, so the mini-app intents take it as normal.
async function parseReply(orgId, customer, text) {
  const reply = classifyReply(text, lagosToday());
  if (!reply.kind) return { handled: false };

  const openSchedule = await findNearestOpenSchedule(orgId, customer.id);
  const reservation = openSchedule?.reservation || null;

  if (reply.kind === 'promise' && openSchedule) {
    await logPromise(orgId, {
      scheduleId: openSchedule.schedule.id,
      promisedDate: reply.date,
      spokeTo: customer.full_name,
      notes: `Logged automatically from a WhatsApp reply: ${quoted(text)}`,
    });
    await dealManager.logAction(orgId, AGENT_NAME, customer.id, 'promise_logged_from_reply', `promised ${reply.date}`);
    return { handled: true, reply: `Thank you ${customer.full_name}, we've noted that you'll pay by ${reply.date}.` };
  }

  if (reply.kind === 'already_paid') {
    await fileReplyTask(orgId, reservation,
      `Verify payment claimed by ${customer.full_name} (WhatsApp)`,
      `Buyer says they have already paid: ${quoted(text)}. Check the bank statement / Paystack dashboard and record it if confirmed.`);
    await dealManager.logAction(orgId, AGENT_NAME, customer.id, 'verification_task_filed', 'filed');
    return { handled: true, reply: `Thanks ${customer.full_name}, we're checking our records and will confirm shortly.` };
  }

  if (reply.kind === 'cannot_pay') {
    await fileReplyTask(orgId, reservation,
      `${customer.full_name} says they cannot pay (WhatsApp)`,
      `Buyer's message: ${quoted(text)}. They were told how to ask for a payment pause. `
        + 'Contact them; send their portal link if they need it.');
    await dealManager.logAction(orgId, AGENT_NAME, customer.id, 'cannot_pay_task_filed', 'filed');
    return { handled: true, reply: `We understand, ${customer.full_name}. ${await pauseAdvice(orgId, reservation)}` };
  }

  // Unsure, or a dated commitment with nothing open to attach it to: a person reads it.
  const why = reply.why || 'there is no open installment to attach it to';
  await fileReplyTask(orgId, reservation,
    `Reply to ${customer.full_name} about payment (WhatsApp)`,
    `Buyer's message: ${quoted(text)}. No promise was recorded (${why}). `
      + 'If they did commit to a date, record the promise from their payment page.');
  await dealManager.logAction(orgId, AGENT_NAME, customer.id, 'reply_task_filed', 'filed');
  return { handled: true, reply: `Thank you ${customer.full_name}, we've received your message and a member of our team will follow up with you.` };
}

module.exports = {
  run,
  parseReply,
  extractPromisedDate,
};
