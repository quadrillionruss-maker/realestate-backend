// scheduledMessageService.js — a WhatsApp message a rep asked to go out
// later, SECTION 16.
//
// Two moments: schedule (a plain insert, nothing sends yet) and the hourly
// sweep (checkScheduledMessages, run from jobs/daily.js), which is the only
// thing that ever actually sends one. Between those two moments a message
// can be cancelled (DELETE /scheduled-messages/:id, status → 'cancelled'),
// which the sweep's own query already excludes by only ever looking at
// status='pending'.

const { supabaseAdmin } = require('../middleware/orgContext');
const notify = require('./notificationService');
const { mapWithConcurrency } = require('../utils/concurrency');
const quietHours = require('./quietHoursService');
const reminderCheck = require('./reminderCheck');

const SWEEP_CONCURRENCY = 8;

// A rep's own scheduled messages. A message HELD for quiet hours (source 'quiet_hours',
// audit C2-L1) is a row here too but not one a rep wrote, so it is not listed. Read with
// '*' so this works before and after migrations/133 adds the source column.
async function listForCustomer(orgId, customerId) {
  const { data, error } = await supabaseAdmin
    .from('re_scheduled_messages')
    .select('*, users:created_by(full_name, email)')
    .eq('organization_id', orgId)
    .eq('customer_id', customerId)
    .order('scheduled_for', { ascending: false });
  if (error) throw error;
  return (data || [])
    .filter((row) => (row.source || 'staff') === 'staff')
    .map(({ id, message, scheduled_for, sent_at, status, created_at, users }) => ({ id, message, scheduled_for, sent_at, status, created_at, users }));
}

// `template`, `relatedType`, `relatedId` and `basis` are given for an automated reminder, so
// the sweep can check it is still true before sending (reminderCheck.js).
async function schedule(orgId, { customerId, message, scheduledFor, createdBy, template, relatedType, relatedId, basis }) {
  const trimmed = String(message || '').trim();
  if (!trimmed) throw badRequest('message is required.');
  if (!scheduledFor || Number.isNaN(Date.parse(scheduledFor))) {
    throw badRequest('scheduled_for must be a valid date/time.');
  }

  const { data: customer } = await supabaseAdmin
    .from('re_customers')
    .select('id')
    .eq('id', customerId)
    .eq('organization_id', orgId)
    .maybeSingle();
  if (!customer) throw Object.assign(new Error('Customer not found'), { statusCode: 404 });

  const { data, error } = await supabaseAdmin
    .from('re_scheduled_messages')
    .insert({
      organization_id: orgId,
      customer_id: customerId,
      message: trimmed,
      scheduled_for: new Date(scheduledFor).toISOString(),
      created_by: createdBy || null,
      ...(template ? { template } : {}),
      ...(relatedType ? { related_type: relatedType, related_id: relatedId || null } : {}),
      ...(basis ? { basis } : {}),
    })
    .select()
    .single();
  if (error) throw error;
  return data;
}

async function cancel(orgId, id) {
  const { data, error } = await supabaseAdmin
    .from('re_scheduled_messages')
    .update({ status: 'cancelled' })
    .eq('id', id)
    .eq('organization_id', orgId)
    .eq('status', 'pending')
    .select('id')
    .maybeSingle();
  if (error) throw error;
  if (!data) throw Object.assign(new Error('No pending scheduled message with that id'), { statusCode: 404 });
  return data;
}

function badRequest(message) {
  return Object.assign(new Error(message), { statusCode: 400 });
}

// The hourly sweep. WhatsApp's own 24-hour customer-service-window rule
// (notificationService.sendWhatsApp's own comment) means even a fully
// configured workspace can have a send rejected by the API itself — a
// scheduled message is, by definition, NOT a reply to the buyer's own
// recent activity, so it may fall outside that window regardless of
// configuration. Both "not configured" (status: 'skipped') and "configured
// but WhatsApp refused it" (status: 'failed') land here as the same
// outcome: mark the row 'failed' and file a task so a human sends it by
// hand — the spec's own fallback, just triggered by anything other than a
// confirmed send, not only a missing key.
//
// Audit C2-L1: the same sweep sends messages HELD for quiet hours (source 'quiet_hours',
// any channel — see quietHoursService), and it sends nothing — of either kind — while the
// row's workspace is inside its quiet hours: the row stays pending and goes at the first
// sweep after the window ends. A held message that fails or is over the daily cap files
// no task (it was an automatic nudge, not something a rep wrote).
async function checkScheduledMessages(now = new Date()) {
  const nowIso = now.toISOString();

  const { data, error } = await supabaseAdmin
    .from('re_scheduled_messages')
    .select('*, re_customers(full_name, phone, email, whatsapp_opt_out)')
    .eq('status', 'pending')
    .lte('scheduled_for', nowIso);
  if (error) throw error;

  let sent = 0;
  let failed = 0;
  let optedOut = 0;
  let waiting = 0;
  let capped = 0;
  let dropped = 0;
  const settingsByOrg = new Map();
  const quietFor = async (orgId) => {
    if (!settingsByOrg.has(orgId)) settingsByOrg.set(orgId, await quietHours.settingsFor(orgId).catch(() => null));
    const settings = settingsByOrg.get(orgId);
    return Boolean(settings && quietHours.isQuietAt(now, settings));
  };

  // An archived branch sends nothing; its messages stay pending and go if it is restored.
  const archived = await require('./workspaceState').archivedOrNone('scheduled-messages');

  await mapWithConcurrency(data || [], SWEEP_CONCURRENCY, async (row) => {
    if (archived.has(row.organization_id)) { waiting += 1; return; }
    const customer = row.re_customers || {};
    const source = row.source || 'staff';
    const channel = row.channel || 'whatsapp';

    if (await quietFor(row.organization_id)) { waiting += 1; return; }

    // FEATURE — WhatsApp payment collection loop / opt-out enforcement.
    // "Excluded from ALL automated messages" has to mean this sweep too,
    // not just dealManager.sendWithClearance's own agents — this is a
    // second, independent send path (a rep's own scheduled follow-up, or
    // (SECTION 6) collectionsAgent's optimal-time deferral) that reached
    // straight for notify.sendWhatsApp with no clearance check at all.
    // Cancelled, not failed: nothing went wrong, and filing the usual
    // fallback task below would mean asking a rep to chase down someone who
    // explicitly asked not to be messaged — the opposite of honouring STOP.
    if (channel === 'whatsapp' && customer.whatsapp_opt_out) {
      await supabaseAdmin
        .from('re_scheduled_messages')
        .update({ status: 'cancelled' })
        .eq('id', row.id);
      optedOut += 1;
      return;
    }

    // A reminder is checked again at the moment of sending. If the check itself cannot be
    // made, the row stays pending for the next sweep: nothing is sent on a guess.
    let verdict;
    try {
      verdict = await reminderCheck.checkQueued(row, now);
    } catch (err) {
      console.warn('[scheduled-messages] could not check a reminder, left waiting:', err.message);
      waiting += 1;
      return;
    }
    if (!verdict.ok) {
      const { error: cancelError } = await supabaseAdmin
        .from('re_scheduled_messages')
        .update({ status: 'cancelled', cancel_reason: verdict.reason })
        .eq('id', row.id);
      // Before migrations/138 there is no cancel_reason column: cancel without it.
      if (cancelError) {
        await supabaseAdmin.from('re_scheduled_messages').update({ status: 'cancelled' }).eq('id', row.id);
      }
      dropped += 1;
      await require('./dealManager').logAction(row.organization_id, 'scheduled_messages', row.customer_id,
        'reminder_dropped', `not sent: ${verdict.reason}`);
      return;
    }

    // Counted towards the buyer's day; limited only if it was held from a capped sender.
    const auto = { capped: Boolean(row.capped), cleared: true };
    const common = {
      orgId: row.organization_id,
      template: row.template || 'scheduled_message',
      relatedType: row.related_type || 're_scheduled_messages',
      relatedId: row.related_id || row.id,
      customerId: row.customer_id,
      automation: auto,
    };
    let result;
    if (channel === 'email') {
      result = customer.email
        ? await notify.sendEmail({ ...common, to: customer.email, subject: row.subject || 'Message', html: row.message })
        : { status: 'skipped', reason: 'no email on file' };
    } else if (channel === 'sms') {
      result = customer.phone
        ? await notify.sendSms({ ...common, to: customer.phone, body: row.message })
        : { status: 'skipped', reason: 'no phone on file' };
    } else {
      result = customer.phone
        ? await notify.sendWhatsApp({ ...common, customerId: row.customer_id, to: customer.phone, body: row.message, initiator: 'automated' })
        : { status: 'skipped', reason: 'no phone on file' };
    }

    const wasSent = result.status === 'sent';
    const overCap = result.code === 'daily_cap';
    await supabaseAdmin
      .from('re_scheduled_messages')
      .update({ status: wasSent ? 'sent' : overCap ? 'cancelled' : 'failed', sent_at: wasSent ? new Date().toISOString() : null })
      .eq('id', row.id);

    if (wasSent) {
      sent += 1;
      return;
    }
    if (overCap) { capped += 1; return; }
    failed += 1;
    if (source === 'quiet_hours') return;

    const { error: taskError } = await supabaseAdmin.from('re_tasks').insert({
      organization_id: row.organization_id,
      title: `Send scheduled message to ${customer.full_name || 'a buyer'}`,
      notes: `Was due to send automatically at ${row.scheduled_for} but could not (${result.reason || 'unknown reason'}). `
        + `Message: "${row.message}"`,
      source: 'ai',
    });
    if (taskError) console.warn('[scheduled-messages] could not file fallback task:', taskError.message);
  });

  return { evaluated: (data || []).length, sent, failed, opted_out: optedOut, waiting_for_quiet_hours: waiting, over_daily_cap: capped, dropped };
}

module.exports = { listForCustomer, schedule, cancel, checkScheduledMessages };
