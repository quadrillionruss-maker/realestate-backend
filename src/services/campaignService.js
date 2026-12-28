// campaignService.js — SECTION 11 (feature expansion): bulk email/SMS/
// WhatsApp sends to a chosen slice of the buyer list, with per-recipient
// delivery tracking.
//
// Reuses the existing provider adapters end to end — notificationService's
// sendEmail (Resend), sendSms (Termii) and sendWhatsApp (WhatsApp Business
// API) — the same three channels every other automated message in this
// product already goes through, per-workspace credentials and all. Nothing
// here talks to a provider directly.
//
// delivered_count mirrors sent_count: this product has no delivery-receipt
// webhook for any of the three channels yet (re_notifications records what
// WAS ATTEMPTED, not a provider's own delivered/opened callback), so
// "delivered" here means "the provider accepted it for sending", the same
// honest limit re_notifications' own 'sent' status already carries.
const { supabaseAdmin } = require('../middleware/orgContext');
const notify = require('./notificationService');
const automation = require('./whatsappAutomationService');
const { mapWithConcurrency } = require('../utils/concurrency');
const { escapeHtml } = require('../utils/escapeHtml');
const outcomes = require('./outcomeService');
const { isInstallmentPlan } = require('./saleKind');
const paymentStress = require('./paymentStressService');
const stressCfg = require('../config/paymentStress');
const env = require('../config/env');
const entitlements = require('./entitlements');

const TYPES = ['email', 'sms', 'whatsapp'];
// 'credit_below' (a threshold on the 0-100 credit score) is RETIRED: the staff-facing
// rating is the Payment Stress category, and a campaign audience is a rating staff
// see in the campaign's own label. A campaign saved with it keeps its record but
// cannot be sent (see resolveAudience); nothing new can choose it.
const AUDIENCES = ['all', 'overdue', 'project', 'payment_stress'];
// "Watch or worse", "Elevated or worse", "Critical" — a floor on the scale, never an
// exact match, so the audience reads the way the category does. Insufficient Data is
// not on the scale and is never selected.
const STRESS_FLOORS = ['watch', 'elevated', 'critical'];
const SEND_CONCURRENCY = 8;

const badRequest = (message, extra = {}) => Object.assign(new Error(message), { statusCode: 400, ...extra });

// #19 (audit C2-H2). An SMS campaign needs the workspace's OWN Termii key: there is no
// platform SMS account. Refused when it is created, scheduled and sent — before the
// claim in send(), so a refusal never leaves a campaign marked sent to nobody.
async function assertSmsAvailable(orgId) {
  const sms = await notify.smsAvailability(orgId);
  if (!sms.available) throw badRequest(sms.reason || notify.SMS_NEEDS_KEY, { code: 'SMS_NOT_CONFIGURED' });
}

// #19. The most buyers one campaign may reach (CAMPAIGN_MAX_RECIPIENTS, default 1000). A
// larger audience is refused whole, never cut short: a campaign that silently reached the
// first thousand would leave nobody able to say who was not told.
const maxRecipients = () => env.campaigns.maxRecipients;
function tooManyRecipients(count) {
  const max = maxRecipients();
  return badRequest(
    `This campaign would reach ${count} buyers; one campaign can reach at most ${max}. Narrow the audience (a project, or payment stress) and send it in parts.`,
    { code: 'CAMPAIGN_TOO_LARGE', recipients: count, max_recipients: max },
  );
}

// What the New campaign form needs to know before it offers a channel.
async function channels(orgId) {
  const sms = await notify.smsAvailability(orgId);
  return { sms, max_recipients: maxRecipients() };
}

async function list(orgId) {
  const { data, error } = await supabaseAdmin
    .from('re_campaigns').select('*')
    .eq('organization_id', orgId).is('deleted_at', null)
    .order('created_at', { ascending: false });
  if (error) throw error;
  return data || [];
}

async function get(orgId, id) {
  const { data, error } = await supabaseAdmin
    .from('re_campaigns').select('*')
    .eq('id', id).eq('organization_id', orgId).is('deleted_at', null).maybeSingle();
  if (error) throw error;
  return data;
}

function validateFilter(filter = {}) {
  const audience = filter.audience || 'all';
  if (audience === 'credit_below') {
    throw badRequest('The "credit score below" audience has been retired. Choose "Payment stress" instead.');
  }
  if (!AUDIENCES.includes(audience)) throw badRequest(`target_filter.audience must be one of: ${AUDIENCES.join(', ')}`);
  if (audience === 'project' && !filter.project_id) throw badRequest('target_filter.project_id is required for the "project" audience');
  if (audience === 'payment_stress' && !STRESS_FLOORS.includes(filter.payment_stress_min)) {
    throw badRequest(`target_filter.payment_stress_min must be one of: ${STRESS_FLOORS.join(', ')} for the "payment_stress" audience`);
  }
}

async function create(req, { name, type, message_body: messageBody, target_filter: targetFilter }) {
  if (!name || !String(name).trim()) throw badRequest('name is required');
  if (!TYPES.includes(type)) throw badRequest(`type must be one of: ${TYPES.join(', ')}`);
  if (!messageBody || !String(messageBody).trim()) throw badRequest('message_body is required');
  validateFilter(targetFilter);
  if (type === 'sms') await assertSmsAvailable(req.orgId);

  const { data, error } = await supabaseAdmin
    .from('re_campaigns')
    .insert({
      organization_id: req.orgId,
      name: String(name).trim(),
      type,
      message_body: String(messageBody).trim(),
      target_filter: targetFilter || {},
      created_by: req.userId,
    })
    .select()
    .single();
  if (error) throw error;
  return data;
}

async function update(orgId, id, updates = {}) {
  const existing = await get(orgId, id);
  if (!existing) return { notFound: true };
  if (existing.status === 'sent') throw badRequest('A sent campaign cannot be edited.');

  const allowed = {};
  if (updates.name !== undefined) allowed.name = String(updates.name).trim();
  if (updates.message_body !== undefined) allowed.message_body = String(updates.message_body).trim();
  if (updates.target_filter !== undefined) {
    validateFilter(updates.target_filter);
    allowed.target_filter = updates.target_filter;
  }
  if (updates.scheduled_for !== undefined) {
    if (updates.scheduled_for && existing.type === 'sms') await assertSmsAvailable(orgId);
    allowed.scheduled_for = updates.scheduled_for;
    allowed.status = updates.scheduled_for ? 'scheduled' : 'draft';
  }
  if (!Object.keys(allowed).length) throw badRequest('Nothing to update.');

  const { data, error } = await supabaseAdmin
    .from('re_campaigns').update(allowed).eq('id', id).eq('organization_id', orgId).select().single();
  if (error) throw error;
  return data;
}

async function fetchCustomersByIds(orgId, ids) {
  if (!ids.length) return [];
  const { data, error } = await supabaseAdmin
    .from('re_customers')
    .select('id, full_name, email, phone, whatsapp_opt_out, marketing_opt_out')
    .eq('organization_id', orgId)
    .in('id', ids);
  if (error) throw error;
  return data || [];
}

// Every target_filter shape the product spec names. Returns the actual
// customer rows a send would reach — the same function preview() and
// send() both call, so a preview can never disagree with what actually
// goes out.
async function resolveAudience(orgId, filter = {}) {
  validateFilter(filter);
  const audience = filter.audience || 'all';

  if (audience === 'overdue') {
    const { data, error } = await supabaseAdmin
      .from('re_installment_schedule')
      .select('re_installment_plans!inner(re_reservations!inner(customer_id, property_type))')
      .eq('organization_id', orgId)
      .eq('status', 'overdue');
    if (error) throw error;
    // "Buyers who are overdue" never includes a cash buyer who has not paid yet (saleKind.js).
    const ids = [...new Set((data || [])
      .filter((row) => isInstallmentPlan(row.re_installment_plans?.re_reservations))
      .map((row) => row.re_installment_plans?.re_reservations?.customer_id)
      .filter(Boolean))];
    return fetchCustomersByIds(orgId, ids);
  }

  if (audience === 'project') {
    const { data, error } = await supabaseAdmin
      .from('re_reservations')
      .select('customer_id, re_units!inner(project_id)')
      .eq('organization_id', orgId)
      .eq('re_units.project_id', filter.project_id)
      .neq('status', 'cancelled');
    if (error) throw error;
    const ids = [...new Set((data || []).map((row) => row.customer_id).filter(Boolean))];
    return fetchCustomersByIds(orgId, ids);
  }

  if (audience === 'payment_stress') {
    // Buyers with an open balance whose latest fresh category is at or above the
    // floor. A buyer with no fresh snapshot (settled, not yet assessed, erased) is
    // not in it — absence of a rating is never read as a rating.
    const floor = stressCfg.CATEGORY_RANK[filter.payment_stress_min];
    const ids = [...(await paymentStress.latestForOrg(orgId)).values()]
      .filter((row) => row.category !== 'insufficient_data' && stressCfg.CATEGORY_RANK[row.category] >= floor)
      .map((row) => row.customer_id);
    return fetchCustomersByIds(orgId, ids);
  }

  const { data, error } = await supabaseAdmin
    .from('re_customers').select('id, full_name, email, phone, whatsapp_opt_out, marketing_opt_out').eq('organization_id', orgId);
  if (error) throw error;
  return data || [];
}

// The "preview the recipient list" step the product spec asks for, before
// a draft is actually sent — no side effects, just who this would reach.
async function previewAudience(orgId, filter) {
  const customers = await resolveAudience(orgId, filter);
  return {
    count: customers.length,
    max_recipients: maxRecipients(),
    over_limit: customers.length > maxRecipients(),
    sample: customers.slice(0, 20).map((c) => ({ id: c.id, full_name: c.full_name })),
  };
}

// A campaign's messages count towards each buyer's automated messages for the day, but a
// campaign is a decision a person made, so it is not limited by the agents' cap; and it is
// never held message by message (send() refuses quiet hours as a whole).
const CAMPAIGN_AUTOMATION = Object.freeze({ capped: false, cleared: true });

async function sendToOne(orgId, campaign, customer) {
  // NDPR — a buyer who has asked to be erased, or has otherwise opted out of
  // marketing, receives no bulk message on any channel (migrations/100).
  if (customer.marketing_opt_out) {
    return { status: 'skipped', reason: 'buyer opted out of marketing' };
  }

  if (campaign.type === 'email') {
    if (!customer.email) return { status: 'skipped', reason: 'no email on file' };
    return notify.sendEmail({
      orgId, to: customer.email, subject: campaign.name,
      html: `<p>${escapeHtml(campaign.message_body).replace(/\n/g, '<br>')}</p>`,
      text: campaign.message_body,
      template: 'campaign', relatedType: 're_campaigns', relatedId: campaign.id,
      // Audit C2-L1: counted towards the buyer's day (never held: send() refuses quiet hours).
      customerId: customer.id, automation: CAMPAIGN_AUTOMATION,
    });
  }

  if (!customer.phone) return { status: 'skipped', reason: 'no phone on file' };

  // FEATURE — WhatsApp payment collection loop's own opt-out rule applies
  // here too: "excluded from all automated messages" has to mean bulk
  // campaigns, not just the collections/scheduled-message paths.
  if (campaign.type === 'whatsapp' && customer.whatsapp_opt_out) {
    return { status: 'skipped', reason: 'buyer opted out of WhatsApp' };
  }

  return campaign.type === 'whatsapp'
    ? notify.sendWhatsApp({ orgId, to: customer.phone, body: campaign.message_body, template: 'campaign', relatedType: 're_campaigns', relatedId: campaign.id, initiator: 'automated', customerId: customer.id, automation: CAMPAIGN_AUTOMATION })
    : notify.sendSms({ orgId, to: customer.phone, body: campaign.message_body, template: 'campaign', relatedType: 're_campaigns', relatedId: campaign.id, customerId: customer.id, automation: CAMPAIGN_AUTOMATION });
}

// Takes orgId directly, not req — AUDIT FIX (D5) needs to call this from
// the daily cron sweep for due scheduled campaigns, which has no request
// object; this was the only thing standing in the way, since every other
// use here was already req.orgId.
async function send(orgId, campaignId) {
  const campaign = await get(orgId, campaignId);
  if (!campaign) return { notFound: true };
  if (campaign.status === 'sent') throw badRequest('This campaign has already been sent.');
  // Refused BEFORE the claim below: a campaign saved with a retired audience
  // ('credit_below') must come back as an ordinary 400 it can be edited out of, not
  // sit at status 'sending' forever with nobody having been messaged.
  validateFilter(campaign.target_filter || {});

  // Audit C2-L1 — quiet hours. A campaign is not sent inside the workspace's quiet hours
  // (20:00–08:00 Lagos by default): refused here, before the claim, so it can be scheduled
  // for the morning instead of thousands of messages each being held one by one.
  // Unknown settings (migration 133 not applied) do not refuse.
  const quiet = require('./quietHoursService');
  const quietSettings = await quiet.settingsFor(orgId).catch(() => null);
  if (quietSettings && quiet.isQuietAt(new Date(), quietSettings)) {
    const hh = (h) => `${String(h).padStart(2, '0')}:00`;
    throw Object.assign(new Error(
      `Campaigns are not sent during quiet hours (${hh(quietSettings.start)}–${hh(quietSettings.end)} Lagos). `
      + `Send it after ${hh(quietSettings.end)}, or schedule it for then.`),
    { statusCode: 409, code: 'QUIET_HOURS' });
  }

  // A WhatsApp campaign is a bulk automated send: it needs WhatsApp connected
  // and automatic sending switched on, and then reaches only buyers whose
  // consent is recorded as granted (sendWhatsApp checks each one). Refused HERE,
  // before the claim below, because a campaign is sent once: letting it "send"
  // to nobody would leave it marked sent with every recipient skipped and no way
  // to send it properly afterwards.
  if (campaign.type === 'sms') await assertSmsAvailable(orgId);

  if (campaign.type === 'whatsapp') {
    const { token, phoneNumberId } = await notify.resolveWhatsAppCredentials(orgId);
    if (!token || !phoneNumberId) {
      throw badRequest('WhatsApp is not connected for this workspace. Connect your own WhatsApp Business number in Settings, or copy the message and send it yourself.');
    }
    if (!(await automation.automationEnabled(orgId))) {
      throw badRequest('Automatic WhatsApp sending is switched off for this workspace (Settings → WhatsApp). You can still copy the message and send it manually.');
    }
  }

  // AUDIT FIX (F10) — an atomic claim, not just the read-then-check above:
  // two concurrent sends (a double-click, a client retry) could both pass
  // the check while campaign.status was still 'draft'/'scheduled' and both
  // proceed to message the entire audience. Whichever request's UPDATE
  // actually matches a row wins the right to send; the other gets 0 rows
  // back and is rejected before touching the audience at all — the same
  // conditional-UPDATE claim routes/reservations.js's own unit-claim
  // comment describes for the identical double-allocation shape.
  const { data: claimed, error: claimErr } = await supabaseAdmin
    .from('re_campaigns')
    .update({ status: 'sending' })
    .eq('id', campaign.id)
    .eq('organization_id', orgId)
    .in('status', ['draft', 'scheduled'])
    .select()
    .maybeSingle();
  if (claimErr) throw claimErr;
  if (!claimed) throw badRequest('This campaign is already sending or has already been sent.');

  let customers;
  try {
    customers = await resolveAudience(orgId, campaign.target_filter || {});
  } catch (err) {
    // The audience could not be read (a database error): nobody has been messaged,
    // so give the claim back instead of leaving the campaign stuck at 'sending'.
    await supabaseAdmin.from('re_campaigns').update({ status: campaign.status })
      .eq('id', campaign.id).eq('organization_id', orgId).eq('status', 'sending');
    throw err;
  }

  // #19: over the per-campaign cap → nobody is messaged and the claim is given back.
  if (customers.length > maxRecipients()) {
    await supabaseAdmin.from('re_campaigns').update({ status: campaign.status })
      .eq('id', campaign.id).eq('organization_id', orgId).eq('status', 'sending');
    throw tooManyRecipients(customers.length);
  }

  let sent = 0;
  let failed = 0;
  let skipped = 0;

  await mapWithConcurrency(customers, SEND_CONCURRENCY, async (customer) => {
    // AUDIT FIX (F11) — each recipient's own outcome is now fully isolated:
    // a transient failure writing ONE delivery row (a dropped connection, a
    // request-timeout abort) used to reject mapWithConcurrency's whole
    // Promise.all, aborting every other lane mid-batch. Many buyers could
    // already have been genuinely messaged by the provider by that point;
    // the campaign was then left stuck at status:'sending' with no per-
    // recipient record of who had already been reached, so a retry
    // re-messaged everyone, including buyers already contacted once.
    try {
      const result = await sendToOne(orgId, campaign, customer);
      const wasSent = result.status === 'sent';
      // AUDIT FIX (D2) — a 'skipped' result (no email/phone on file, opted
      // out, provider not configured) is not a failure: nothing went
      // wrong, there was just nowhere to send it. Bucketing it with real
      // failures made "X% failed" read as a delivery problem on a buyer
      // list that, say, simply has no email on file for 30% of buyers.
      const wasSkipped = !wasSent && result.status === 'skipped';
      if (wasSent) sent += 1; else if (wasSkipped) skipped += 1; else failed += 1;

      await supabaseAdmin
        .from('re_campaign_deliveries')
        .upsert({
          campaign_id: campaign.id,
          customer_id: customer.id,
          status: wasSent ? 'delivered' : wasSkipped ? 'skipped' : 'failed',
          sent_at: wasSent ? new Date().toISOString() : null,
          delivered_at: wasSent ? new Date().toISOString() : null,
          error_message: wasSent ? null : String(result.reason || 'send failed').slice(0, 500),
        }, { onConflict: 'campaign_id,customer_id' });

      // SECTION 1 (feature expansion) — outcome database. campaign.id is
      // shared by every recipient, so it identifies WHICH campaign this was
      // but not WHICH row is this buyer's — closeBySource/recordAction both
      // filter on customer_id too, which is what actually disambiguates.
      if (wasSent) {
        await outcomes.recordAction(orgId, {
          customerId: customer.id, actionType: 'campaign_sent', channel: campaign.type,
          sourceEntityType: 're_campaigns', sourceEntityId: campaign.id,
          messageText: campaign.message_body,
        });
      }
    } catch (err) {
      failed += 1;
      console.warn('[campaigns] one recipient failed and was skipped, batch continues:', customer.id, err.message);
    }
  });

  const { data: updated, error } = await supabaseAdmin
    .from('re_campaigns')
    .update({
      status: 'sent', sent_at: new Date().toISOString(),
      sent_count: sent, delivered_count: sent, failed_count: failed, skipped_count: skipped,
    })
    .eq('id', campaign.id).eq('organization_id', orgId)
    .select().single();
  if (error) throw error;
  return updated;
}

// AUDIT FIX (D5) — the schema and update() have always modeled a
// 'scheduled'/scheduled_for status, but nothing ever swept it: a campaign
// left scheduled sat there forever, silently never sent, with no error
// anywhere. Same shape as scheduledMessageService.checkScheduledMessages —
// one platform-wide query, no per-org loop, run from the same hourly sweep
// in jobs/daily.js. One campaign's failure must not stop the others in the
// same sweep from sending.
async function sendDueScheduledCampaigns() {
  const nowIso = new Date().toISOString();
  const { data, error } = await supabaseAdmin
    .from('re_campaigns')
    .select('id, organization_id')
    .eq('status', 'scheduled')
    .is('deleted_at', null)
    .lte('scheduled_for', nowIso);
  if (error) throw error;

  let sent = 0;
  let failed = 0;
  let waiting = 0;
  // An archived branch sends nothing; its campaigns stay scheduled.
  const archived = await require('./workspaceState').archivedOrNone('campaigns');
  for (const row of data || []) {
    if (archived.has(row.organization_id)) { waiting += 1; continue; }
    try {
      // Audit C2-L1: inside the workspace's quiet hours it stays scheduled and goes at the
      // first sweep after they end.
      const quiet = require('./quietHoursService');
      const quietSettings = await quiet.settingsFor(row.organization_id).catch(() => null);
      if (quietSettings && quiet.isQuietAt(new Date(), quietSettings)) { waiting += 1; continue; }
      // #19: the plan gate the routes apply, applied here too — a workspace whose plan no
      // longer includes campaigns does not send one it scheduled earlier. It stays
      // scheduled, so moving to a plan that includes it sends it at the next sweep.
      if (!(await entitlements.backgroundAllows(row.organization_id, 'campaigns'))) {
        failed += 1;
        console.warn('[campaigns] scheduled campaign', row.id, 'not sent: the workspace plan does not include campaigns');
        continue;
      }
      await send(row.organization_id, row.id);
      sent += 1;
    } catch (err) {
      failed += 1;
      console.warn('[campaigns] scheduled send failed for campaign', row.id, ':', err.message);
    }
  }
  return { evaluated: (data || []).length, sent, failed, waiting_for_quiet_hours: waiting };
}

// AUDIT FIX (P5) — a campaign sent to "all buyers" on an established
// workspace could return thousands of rows in one unbounded response;
// capped and offsettable like every other list endpoint in this product.
const DELIVERIES_PAGE_SIZE = 200;

async function deliveries(orgId, campaignId, { limit = DELIVERIES_PAGE_SIZE, offset = 0 } = {}) {
  const campaign = await get(orgId, campaignId);
  if (!campaign) return null;
  const boundedLimit = Math.min(Number(limit) || DELIVERIES_PAGE_SIZE, DELIVERIES_PAGE_SIZE);
  const boundedOffset = Math.max(Number(offset) || 0, 0);
  const { data, error, count } = await supabaseAdmin
    .from('re_campaign_deliveries')
    .select('*, re_customers(full_name)', { count: 'exact' })
    .eq('campaign_id', campaignId)
    .order('created_at', { ascending: false })
    .range(boundedOffset, boundedOffset + boundedLimit - 1);
  if (error) throw error;
  return { campaign, deliveries: data || [], total: count || 0, limit: boundedLimit, offset: boundedOffset };
}

module.exports = {
  TYPES, AUDIENCES, list, get, create, update, previewAudience, resolveAudience, send, deliveries,
  sendDueScheduledCampaigns, channels,
};
