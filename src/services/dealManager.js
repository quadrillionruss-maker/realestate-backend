// dealManager.js — SECTION 11. The gatekeeper every v2 agent's outbound
// action goes through before it sends anything.
//
// "Every agent output is a proposal by default" (docs/AI_WORKFORCE.md) — for
// v2 that permission is granted at the workspace level by configuring
// WhatsApp, not assumed. clearance() is the one function that turns that
// document's four rules into code, checked fresh on every call, never
// cached:
//   1. Is this org's WhatsApp actually configured?
//   2. Is a human already handling this buyer (a rep acted on their record
//      in the last 24 hours)?
//   3. Has THIS message already gone out today?
//   4. Has the buyer opted out?
//
// Every decision — sent or skipped — is written to re_agent_actions via
// logAction(). A skipped action is not a non-event: "why didn't the agent
// follow up with this buyer" is exactly the question this table exists to
// answer, same reasoning re_notifications records a 'skipped' send as a
// distinct outcome from 'failed'.
const { supabaseAdmin } = require('../middleware/orgContext');
const notify = require('./notificationService');
const { lagosToday } = require('./overdueService');
const featureUsage = require('./featureUsageService');
const outcomes = require('./outcomeService');
const inquiryService = require('./inquiryService');
const policy = require('./whatsappPolicy');
const automation = require('./whatsappAutomationService');

const HUMAN_HANDLING_WINDOW_MS = 24 * 60 * 60 * 1000;

// "Configured" means the workspace connected its OWN WhatsApp number — there is
// no platform number to fall back to (notificationService.resolveWhatsAppCredentials).
async function isWhatsAppConfigured(orgId) {
  const { token, phoneNumberId } = await notify.resolveWhatsAppCredentials(orgId);
  return Boolean(token && phoneNumberId);
}

// Connected AND automatic sending switched on. An agent's run() asks this once
// before it starts, so a workspace that has not switched automation on costs one
// read, not one read and one logged "skipped" row per buyer.
async function automationOpen(orgId) {
  if (!(await isWhatsAppConfigured(orgId))) return false;
  return automation.automationEnabled(orgId);
}

// "A human isn't already handling this conversation" — read as: has a staff
// member taken any recorded action on this buyer's own record OR one of
// their reservations in the last 24 hours (recording a payment, resolving a
// promise, editing the buyer, changing a reservation's status...). Two
// separate queries rather than one PostgREST or-filter, on purpose — that
// filter syntax is easy to get subtly wrong across nested and()/in(), and
// wrong here means an agent either goes silent on an active rep
// conversation or spams over one, neither acceptable to get wrong for the
// sake of one fewer round trip.
//
// Recording a buyer's WhatsApp consent is NOT contact with them: it is noting
// something they already said, often hundreds of buyers at once. Counted, a bulk
// record would silence every agent for those buyers for a day. It is still
// audited against the staff member — it is only left out of this question.
const NOT_CONTACT_ACTION = 'customer.whatsapp_consent_changed';

// A person acting: a staff member ('user'), or a platform administrator working in the
// workspace through an impersonation session — audited as 'admin' since audit C1-M13
// (auditService.attributeImpersonation). Either one at work on this buyer pauses the agents.
const HUMAN_ACTOR_KINDS = ['user', 'admin'];

async function isHumanHandling(orgId, customerId, reservationIds = []) {
  const since = new Date(Date.now() - HUMAN_HANDLING_WINDOW_MS).toISOString();

  const [customerActivity, reservationActivity] = await Promise.all([
    supabaseAdmin.from('re_audit_log').select('id')
      .eq('organization_id', orgId).in('actor_kind', HUMAN_ACTOR_KINDS)
      .eq('entity_type', 're_customers').eq('entity_id', customerId)
      .neq('action', NOT_CONTACT_ACTION)
      .gte('created_at', since).limit(1),
    reservationIds.length
      ? supabaseAdmin.from('re_audit_log').select('id')
          .eq('organization_id', orgId).in('actor_kind', HUMAN_ACTOR_KINDS)
          .eq('entity_type', 're_reservations').in('entity_id', reservationIds)
          .gte('created_at', since).limit(1)
      : Promise.resolve({ data: [] }),
  ]);

  return Boolean(customerActivity.data?.length || reservationActivity.data?.length);
}

// Read from re_notifications rather than a separate counter — it already
// records every send with the template that produced it, so "did THIS
// specific message go out today" needs no new bookkeeping. Compared by
// Lagos calendar day (lagosToday), not a rolling 24h window: "today" is
// what a human filing this away would mean by it.
async function sentToday(orgId, customerId, template) {
  const { data } = await supabaseAdmin
    .from('re_notifications')
    .select('created_at')
    .eq('organization_id', orgId)
    .eq('channel', 'whatsapp')
    .eq('related_type', 're_customers')
    .eq('related_id', customerId)
    .eq('template', template)
    .order('created_at', { ascending: false })
    .limit(1);

  const last = data?.[0];
  return Boolean(last && lagosToday(new Date(last.created_at)) === lagosToday());
}

// The one call every agent makes before sending anything. `template`
// identifies WHICH message this is (drives the "already sent today" check);
// `reservationIds` is whatever reservations the human-handling check should
// also cover — pass none for an action that isn't reservation-scoped.
//
// `prospect: true` is for a message to someone who has not bought: it also refuses
// a person whose only inquiries are closed lost (they said no — see inquiryService).
// Only the Sales Agent passes it; collections and every other agent are unaffected.
async function clearance(orgId, customer, template, reservationIds = [], { prospect = false } = {}) {
  if (!customer) return { allowed: false, reason: 'no_customer' };
  if (customer.whatsapp_opt_out) return { allowed: false, reason: 'opted_out' };
  if (prospect && await inquiryService.hasClosedLostInquiry(orgId, customer.id)) {
    return { allowed: false, reason: 'inquiry_closed_lost' };
  }

  if (!(await isWhatsAppConfigured(orgId))) return { allowed: false, reason: 'whatsapp_not_configured' };

  // The switch and this buyer's consent, read FRESH from the database rather than
  // taken from the `customer` object an agent selected earlier in its run. It is
  // the same rule (whatsappPolicy.decideSend) sendWhatsApp applies at the moment
  // of sending; asked here as well so the agent log says which part refused.
  const automationOn = await automation.automationEnabled(orgId);
  const fresh = automationOn ? await automation.loadBuyerConsent(orgId, customer.id) : null;
  const gate = policy.decideSend({
    initiator: 'automated', workspace: { connected: true, automationEnabled: automationOn }, customer: fresh,
  });
  if (!gate.allowed) return { allowed: false, reason: gate.reason };

  if (await isHumanHandling(orgId, customer.id, reservationIds)) return { allowed: false, reason: 'human_handling' };
  if (await sentToday(orgId, customer.id, template)) return { allowed: false, reason: 'already_sent_today' };

  return { allowed: true, reason: null };
}

async function logAction(orgId, agentName, customerId, actionType, outcome) {
  const { error } = await supabaseAdmin.from('re_agent_actions').insert({
    organization_id: orgId,
    agent_name: agentName,
    customer_id: customerId || null,
    action_type: actionType,
    outcome: String(outcome).slice(0, 500),
  });
  // Logging failing must not take the agent down with it — same rule
  // notificationService.js's record() follows for its own write.
  if (error) console.warn('[deal-manager] could not log agent action:', error.message);
  featureUsage.track(orgId, 'agent_action');
}

// The one call an agent makes to both check clearance AND record the
// outcome in one place, so no agent can send a message and forget to log
// it, or log 'sent' without actually sending. Returns whatever
// notify.sendWhatsApp returned, or null if clearance was refused.
async function sendWithClearance(orgId, agentName, customer, { template, body, actionType, reservationIds = [], relatedType = 're_customers', relatedId = null, prospect = false, basis = null }) {
  const decision = await clearance(orgId, customer, template, reservationIds, { prospect });
  if (!decision.allowed) {
    await logAction(orgId, agentName, customer?.id, actionType, `skipped: ${decision.reason}`);
    return null;
  }

  const result = await notify.sendWhatsApp({
    orgId, to: customer.phone, body, template,
    relatedType, relatedId: relatedId || customer.id,
    initiator: 'automated', customerId: customer.id,
    // Audit C2-L1: an agent's message is held in quiet hours and counts towards, and is
    // limited by, the buyer's daily cap. A held one is logged 'held' below.
    automation: { capped: true, ...(basis ? { basis } : {}) },
  });
  // A refusal at the moment of sending (the switch or consent changed since
  // clearance) is logged as the skip it is, with its reason.
  await logAction(orgId, agentName, customer.id, actionType,
    result.status === 'skipped' ? `skipped: ${result.code || result.reason}` : result.status);

  // SECTION 1 (feature expansion) — outcome database. Every agent's
  // WhatsApp send that actually went out is an action worth attributing a
  // later payment to; a skipped one (the four clearance() reasons above)
  // never reaches here at all, same as it never reached notify.sendWhatsApp.
  if (result.status === 'sent') {
    await outcomes.recordAction(orgId, {
      customerId: customer.id,
      reservationId: reservationIds[0] || null,
      actionType: 'whatsapp_sent',
      channel: 'whatsapp',
      messageText: body,
    });
  }

  return result;
}

module.exports = {
  isWhatsAppConfigured,
  automationOpen,
  isHumanHandling,
  sentToday,
  clearance,
  logAction,
  sendWithClearance,
};
