// whatsappAutomationService.js — the workspace-level switch for AUTOMATIC
// WhatsApp sending, and everything that moves it.
//
// The rules (decisions the owner made; whatsappPolicy.js holds the pure part):
//   * OFF by default, for every workspace. A workspace's row defaults to false
//     (migrations/115) and nothing in this file turns it on except enable().
//   * enable() needs: WhatsApp connected with the workspace's OWN credentials,
//     and a test message that succeeded AFTER the last change to them.
//   * Disconnecting, changing the credentials, or Meta refusing them turns it
//     off. Reconnecting does NOT turn it back on — a fresh test and an explicit
//     enable are needed again.
//   * It gates every AUTOMATED send (notificationService.sendWhatsApp reads it
//     fresh on each one). A person clicking send, and draft generation, are not
//     affected.
//
// "Fresh on each one" is deliberate and is what makes "disconnecting stops all
// sending immediately, queued and scheduled included" true without a queue to
// drain: the hourly sweeps and the agents only ever send through
// sendWhatsApp, and sendWhatsApp reads the credentials and this switch on
// every call. Nothing is cached.
//
// Nothing here throws into a caller that is mid-payment or mid-sweep: the
// helpers other services call (handleCredentialsError, noteConnectionChange)
// log and return.

const { supabaseAdmin } = require('../middleware/orgContext');
const { audit: auditUser, auditSystem } = require('./auditService');
const policy = require('./whatsappPolicy');

// notificationService requires this file; this file needs notificationService
// only to send a test and to email the owner, both inside functions.
const notify = () => require('./notificationService');

const COLUMNS = `whatsapp_token_encrypted, whatsapp_phone_number_id, whatsapp_app_secret_encrypted, whatsapp_automation_enabled,
  whatsapp_automation_enabled_at, whatsapp_automation_enabled_by, whatsapp_automation_disabled_at,
  whatsapp_automation_disabled_reason, whatsapp_test_succeeded_at, whatsapp_connection_changed_at`;

const isMissingColumn = (err) => err && (err.code === '42703' || err.code === 'PGRST204');

async function loadRow(orgId) {
  const { data, error } = await supabaseAdmin
    .from('re_org_settings').select(COLUMNS).eq('organization_id', orgId).maybeSingle();
  if (error) {
    // Migration 115 not applied: no switch exists, so automation is OFF — the safe reading.
    if (isMissingColumn(error)) return null;
    throw error;
  }
  return data || null;
}

// What notificationService.sendWhatsApp needs per send. Fails CLOSED: any
// error reading the switch is "off".
async function automationEnabled(orgId) {
  try {
    const row = await loadRow(orgId);
    if (!row?.whatsapp_automation_enabled) return false;
    // Plans: the workspace's own switch is not enough — WhatsApp has to be in its plan (and
    // its subscription not lapsed). This one function is what notificationService, the buyer
    // bot and dealManager.clearance all ask, so a workspace without the feature gets none of
    // its automatic sends, replies or agent messages. A lookup that fails reads as "off".
    return await require('./entitlements').backgroundAllows(orgId, 'whatsapp');
  } catch (err) {
    console.warn('[whatsapp-automation] could not read the switch, treating as off:', err.message);
    return false;
  }
}

// The consent facts for one buyer, org-scoped (a customer id from another
// workspace reads as "no such buyer", which decideSend refuses).
async function loadBuyerConsent(orgId, customerId) {
  if (!customerId) return null;
  const { data, error } = await supabaseAdmin
    .from('re_customers')
    .select('id, whatsapp_opt_out, whatsapp_consent_status')
    .eq('id', customerId).eq('organization_id', orgId).maybeSingle();
  if (error) {
    // Migration 115 not applied: the status column is absent. Only the old opt-out flag exists, and
    // "not recorded" is the answer for everyone, so automated sends are refused.
    if (isMissingColumn(error)) {
      const old = await supabaseAdmin.from('re_customers').select('id, whatsapp_opt_out')
        .eq('id', customerId).eq('organization_id', orgId).maybeSingle();
      return old.data ? { ...old.data, whatsapp_consent_status: 'not_recorded' } : null;
    }
    throw error;
  }
  return data || null;
}

// ── State, for the Settings screen and for enable() ──────────────────────
async function getState(orgId) {
  const row = await loadRow(orgId);
  const connected = Boolean(row?.whatsapp_token_encrypted && row?.whatsapp_phone_number_id);
  const inboundVerifiable = notify().whatsAppInboundVerifiable(row);
  const base = {
    connected,
    automationEnabled: Boolean(row?.whatsapp_automation_enabled),
    testSucceededAt: row?.whatsapp_test_succeeded_at || null,
    connectionChangedAt: row?.whatsapp_connection_changed_at || null,
    inboundVerifiable,
  };
  const blockers = policy.enableBlockers(base);
  return {
    connected,
    inbound_verifiable: inboundVerifiable,
    automation_enabled: base.automationEnabled,
    automation_enabled_at: row?.whatsapp_automation_enabled_at || null,
    automation_disabled_at: row?.whatsapp_automation_disabled_at || null,
    automation_disabled_reason: row?.whatsapp_automation_disabled_reason || null,
    test_succeeded_at: base.testSucceededAt,
    can_enable: !base.automationEnabled && blockers.length === 0,
    blockers: base.automationEnabled ? [] : blockers,
  };
}

// `req` is the HTTP request of the person who did it (the entry then names them);
// without one it is the system (a credentials error, a sweep).
async function audit(orgId, req, action, summary, metadata) {
  try {
    if (req) {
      await auditUser(req, { action, entityType: 're_org_settings', entityId: orgId, summary, metadata });
    } else {
      await auditSystem({ orgId, action, entityType: 're_org_settings', entityId: orgId, summary, metadata });
    }
  } catch (err) {
    console.warn('[whatsapp-automation] could not write audit entry:', err.message);
  }
}

// ── Switching it on ──────────────────────────────────────────────────────
// The conditional UPDATE re-states the test condition in SQL (a successful
// test no older than the last connection change), so a connection edit that
// lands between the read and the write cannot be enabled over.
async function enable(orgId, req) {
  const userId = req?.userId || null;
  const state = await getState(orgId);
  if (state.automation_enabled) return { enabled: true, already: true, state };
  if (!state.can_enable) {
    const reason = state.blockers[0]?.text || 'Automatic sending cannot be switched on yet.';
    throw Object.assign(new Error(reason), { statusCode: 409, code: 'AUTOMATION_BLOCKED', blockers: state.blockers });
  }

  const now = new Date().toISOString();
  let query = supabaseAdmin
    .from('re_org_settings')
    .update({
      whatsapp_automation_enabled: true,
      whatsapp_automation_enabled_at: now,
      whatsapp_automation_enabled_by: userId || null,
      whatsapp_automation_disabled_reason: null,
    })
    .eq('organization_id', orgId)
    .eq('whatsapp_automation_enabled', false)
    .not('whatsapp_token_encrypted', 'is', null)
    .not('whatsapp_phone_number_id', 'is', null)
    .not('whatsapp_test_succeeded_at', 'is', null);
  if (state.connectionChangedAt) query = query.gte('whatsapp_test_succeeded_at', state.connectionChangedAt);
  // #17: replies must stay verifiable — a secret removed between the read and the write is not enabled over.
  if (!require('../config/env').whatsapp.appSecret) query = query.not('whatsapp_app_secret_encrypted', 'is', null);
  const { data, error } = await query.select('organization_id');
  if (error) throw error;
  if (!data?.length) {
    throw Object.assign(new Error('The connection changed while you were switching this on. Send a new test message.'),
      { statusCode: 409, code: 'AUTOMATION_BLOCKED' });
  }

  await audit(orgId, req, 'whatsapp.automation_enabled', 'Automatic WhatsApp sending switched on', { by: userId });
  return { enabled: true, already: false, state: await getState(orgId) };
}

// ── Switching it off ─────────────────────────────────────────────────────
// Idempotent. `notifyAdmin` is for the two involuntary causes (disconnect,
// Meta refusing the credentials): a person who switched it off themselves does
// not need to be told. Returns true when it WAS on.
async function disable(orgId, { reason, req = null, notifyAdmin = false } = {}) {
  const now = new Date().toISOString();
  const { data, error } = await supabaseAdmin
    .from('re_org_settings')
    .update({
      whatsapp_automation_enabled: false,
      whatsapp_automation_disabled_at: now,
      whatsapp_automation_disabled_reason: String(reason || 'switched off').slice(0, 300),
    })
    .eq('organization_id', orgId)
    .eq('whatsapp_automation_enabled', true)
    .select('organization_id');
  if (error) {
    if (isMissingColumn(error)) return false;
    throw error;
  }
  const wasOn = Boolean(data?.length);
  if (!wasOn) return false;

  await audit(orgId, req, 'whatsapp.automation_disabled', `Automatic WhatsApp sending switched off: ${reason}`, { reason, by: req?.userId || null });
  if (notifyAdmin) await notifyWorkspaceAdmin(orgId, reason);
  return true;
}

// The workspace's owner (and the MD address, if one is set) hear about it by
// email, and an open task is filed so it is on the screen they work from. Never
// throws: this runs inside a failed send.
async function notifyWorkspaceAdmin(orgId, reason) {
  const heading = 'Automatic WhatsApp sending was switched off';
  const message = `${reason} Archta has stopped sending WhatsApp messages automatically for your workspace. `
    + 'Nothing is lost: you can still copy any message and send it from your own phone. '
    + 'To resume, go to Settings → WhatsApp, reconnect, send a test message, then switch automatic sending back on.';

  try {
    const { data: task } = await supabaseAdmin.from('re_tasks').insert({
      organization_id: orgId, title: heading, notes: message, source: 'ai',
    }).select('id').maybeSingle();
    void task;
  } catch (err) {
    // The open-AI-title unique index refuses a second identical open task: exactly the point.
    console.warn('[whatsapp-automation] task not filed:', err.message);
  }

  try {
    const recipients = new Set();
    const { data: team } = await supabaseAdmin.from('teams').select('owner_id').eq('id', orgId).maybeSingle();
    const ownerId = team?.owner_id || orgId;
    const { data: owner } = await supabaseAdmin.from('users').select('email').eq('id', ownerId).maybeSingle();
    if (owner?.email) recipients.add(owner.email);
    const { data: settings } = await supabaseAdmin
      .from('re_org_settings').select('notify_md_email').eq('organization_id', orgId).maybeSingle();
    if (settings?.notify_md_email) recipients.add(settings.notify_md_email);

    const n = notify();
    for (const to of recipients) {
      await n.sendEmail({
        orgId, to, subject: heading,
        html: n.emailShell({ heading, intro: message }),
        text: message, template: 'whatsapp_automation_off',
      });
    }
  } catch (err) {
    console.warn('[whatsapp-automation] could not email the workspace admin:', err.message);
  }
}

// ── Connection changes ───────────────────────────────────────────────────
// Called by PUT /settings/whatsapp whenever the token, phone number id or
// business account id changed. Whatever was proven about the old connection
// is gone: the test result is cleared and the switch goes off. `disconnected`
// is the involuntary-looking case (the token was removed) and notifies.
async function noteConnectionChange(orgId, { req = null, disconnected = false } = {}) {
  const now = new Date().toISOString();
  const { error } = await supabaseAdmin
    .from('re_org_settings')
    .update({ whatsapp_connection_changed_at: now, whatsapp_test_succeeded_at: null })
    .eq('organization_id', orgId);
  if (error && !isMissingColumn(error)) throw error;
  return disable(orgId, {
    reason: disconnected ? 'WhatsApp was disconnected.' : 'The WhatsApp connection was changed.',
    req, notifyAdmin: disconnected,
  });
}

// The App Secret was cleared (#17). With no platform secret behind it, replies to
// this number are refused from now on, a buyer's STOP included, so automatic
// sending goes off with it. The person who cleared it is the one acting; no
// email. Returns true when it was on.
async function noteAppSecretRemoved(orgId, { req = null } = {}) {
  if (require('../config/env').whatsapp.appSecret) return false;
  return disable(orgId, {
    reason: 'The WhatsApp App Secret was removed, so replies from buyers (STOP included) can no longer be received.',
    req, notifyAdmin: false,
  });
}

// A successful test message on the CURRENT connection.
async function recordTestSuccess(orgId, req) {
  const { error } = await supabaseAdmin
    .from('re_org_settings')
    .update({ whatsapp_test_succeeded_at: new Date().toISOString() })
    .eq('organization_id', orgId);
  if (error) throw error;
  await audit(orgId, req, 'whatsapp.test_succeeded', 'WhatsApp test message succeeded', {});
}

// Meta refused the workspace's credentials (or they could not be read). What was
// proven by the last test is no longer true, and automation goes off.
async function handleCredentialsError(orgId, detail) {
  try {
    await supabaseAdmin.from('re_org_settings')
      .update({ whatsapp_test_succeeded_at: null }).eq('organization_id', orgId);
    await disable(orgId, {
      reason: `WhatsApp refused this workspace's credentials${detail ? ` (${String(detail).slice(0, 160)})` : ''}.`,
      notifyAdmin: true,
    });
  } catch (err) {
    console.warn('[whatsapp-automation] could not process a credentials error:', err.message);
  }
}

module.exports = {
  automationEnabled,
  loadBuyerConsent,
  getState,
  enable,
  disable,
  noteConnectionChange,
  noteAppSecretRemoved,
  recordTestSuccess,
  handleCredentialsError,
};
