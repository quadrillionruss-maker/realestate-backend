// quietHoursService.js — quiet hours and the per-buyer daily cap on automated
// messages (audit C2-L1, the owner's ruling; migrations/133_quiet_hours.sql).
//
//   * No automated message reaches a buyer between 20:00 and 08:00 Lagos (each
//     workspace can move or switch off the window: Settings → Notifications). One that
//     would is HELD — a row in re_scheduled_messages, source 'quiet_hours' — and the
//     hourly sweep (scheduledMessageService) sends it once the window ends.
//   * At most DAILY_CAP (2) automated messages from the agents and reminders reach one
//     buyer in one Lagos day. A message over the cap is skipped and logged, never queued:
//     a reminder that would have been the third today is re-decided by tomorrow's run.
//
// What is "automated" is decided by the CALLER, which passes `automation` to
// notificationService.sendEmail / sendSms / sendWhatsApp — the agents (dealManager), the
// buyer's overdue SMS, the referral reward notice, the construction-milestone email, a
// staff-scheduled message when its time comes, and a campaign. Receipts, replies to the
// buyer's own message, the STOP/START confirmation, the satisfaction survey (sent when a
// person completes a handover, and it carries a portal sign-in link that must never be
// stored in a held row) and anything a person sends now do not pass it.
//
// Until migration 133 is applied the settings columns do not exist; settingsFor() then
// answers null and nothing here applies (every send behaves exactly as before).

const { supabaseAdmin } = require('../middleware/orgContext');
const { lagosParts } = require('./overdueService');
const { lagosDayStartInstant, addDays } = require('../utils/lagosTime');

const DEFAULTS = Object.freeze({ enabled: true, start: 20, end: 8 });
const DAILY_CAP = 2;
const CACHE_MS = 60_000;

// ── Pure ────────────────────────────────────────────────────────────────────

// Whether a Lagos hour (0–23) falls inside the window. start > end wraps midnight
// (20 → 8 is 20:00–07:59); start === end, or switched off, is never quiet.
function isQuietHour(hour, settings = DEFAULTS) {
  const { enabled, start, end } = settings;
  if (!enabled || start === end) return false;
  return start < end ? hour >= start && hour < end : hour >= start || hour < end;
}

function isQuietAt(now, settings = DEFAULTS) {
  return isQuietHour(lagosParts(now).hour, settings);
}

// The instant the window next ends — when a held message goes. From 20:00 it is 08:00
// tomorrow; from 03:00 it is 08:00 today. Lagos has no daylight saving; the day's start
// instant comes from lagosTime, so nothing here assumes the offset.
function quietEndsAt(now, settings = DEFAULTS) {
  const { date, hour } = lagosParts(now);
  const day = hour < settings.end ? date : addDays(date, 1);
  return new Date(Date.parse(lagosDayStartInstant(day)) + settings.end * 3_600_000).toISOString();
}

// A setting value as the database would hold it, or null if it is not one.
function validHour(value) {
  if (value === null || value === '' || typeof value === 'boolean') return null;
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 && n <= 23 ? n : null;
}

// ── Database ────────────────────────────────────────────────────────────────

const cache = new Map(); // orgId -> { value, at }
const isMissingColumn = (error) => error && (error.code === '42703' || error.code === 'PGRST204');

// The workspace's window, or null when migration 133 is not applied (nothing applies).
// A workspace with no settings row gets the defaults. Any other read error is thrown:
// the caller decides (notificationService fails safe by holding nothing it cannot judge —
// see guard()).
async function settingsFor(orgId) {
  const hit = cache.get(orgId);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;
  const { data, error } = await supabaseAdmin
    .from('re_org_settings')
    .select('quiet_hours_enabled, quiet_hours_start, quiet_hours_end')
    .eq('organization_id', orgId)
    .maybeSingle();
  if (error && !isMissingColumn(error)) throw error;
  const value = error ? null : (data ? {
    enabled: data.quiet_hours_enabled !== false,
    start: validHour(data.quiet_hours_start) ?? DEFAULTS.start,
    end: validHour(data.quiet_hours_end) ?? DEFAULTS.end,
  } : { ...DEFAULTS });
  cache.set(orgId, { value, at: Date.now() });
  return value;
}

function invalidate(orgId) { cache.delete(orgId); }

// Automated messages that reached this buyer today (Lagos day), any channel.
async function sentTodayCount(orgId, customerId, now = new Date()) {
  const since = lagosDayStartInstant(lagosParts(now).date);
  const { count, error } = await supabaseAdmin
    .from('re_notifications')
    .select('id', { count: 'exact', head: true })
    .eq('organization_id', orgId)
    .eq('customer_id', customerId)
    .eq('automated', true)
    .eq('status', 'sent')
    .gte('created_at', since);
  if (error) throw error;
  return count || 0;
}

// Holds one message for the end of the window. Returns the row's id and when it goes.
async function hold({ orgId, customerId, channel, subject = null, body, template = null, relatedType = null, relatedId = null, capped = false, basis = null, now = new Date(), settings }) {
  const sendAt = quietEndsAt(now, settings);
  const { data, error } = await supabaseAdmin
    .from('re_scheduled_messages')
    .insert({
      organization_id: orgId,
      customer_id: customerId,
      message: String(body || '').slice(0, 100_000) || '(empty)',
      scheduled_for: sendAt,
      channel,
      subject: channel === 'email' ? (subject || 'Message') : null,
      template,
      related_type: relatedType,
      related_id: relatedId,
      source: 'quiet_hours',
      capped: Boolean(capped),
      // What the message was written about, checked again before it goes (reminderCheck.js).
      ...(basis ? { basis } : {}),
    })
    .select('id')
    .single();
  if (error) throw error;
  return { id: data.id, send_at: sendAt };
}

// The one decision notificationService asks for, before an automated send:
//   { action: 'send', log }   go ahead; `log` goes on the re_notifications row
//   { action: 'held', ... }   held for the end of the window
//   { action: 'capped' }      over the daily cap; the caller logs a skip
// `automation` is { capped, cleared, basis }. cleared: the sweep sending a held message
// (already past the window — never held twice).
async function guard({ orgId, customerId, channel, subject, body, template, relatedType, relatedId, automation, now = new Date() }) {
  if (!automation || !orgId || !customerId) return { action: 'send', log: {} };
  let settings;
  try {
    settings = await settingsFor(orgId);
  } catch (err) {
    // Settings unreadable: send as before rather than lose the message, and say so.
    console.warn('[quiet-hours] settings unreadable, sending without the rule:', err.message);
    return { action: 'send', log: {} };
  }
  if (!settings) return { action: 'send', log: {} };   // migration 133 not applied
  const log = { customer_id: customerId, automated: true };

  if (!automation.cleared && isQuietAt(now, settings)) {
    const held = await hold({ orgId, customerId, channel, subject, body, template, relatedType, relatedId,
      capped: automation.capped, basis: automation.basis || null, now, settings });
    return { action: 'held', ...held };
  }
  if (automation.capped && (await sentTodayCount(orgId, customerId, now)) >= DAILY_CAP) {
    return { action: 'capped', log };
  }
  return { action: 'send', log };
}

module.exports = {
  DEFAULTS, DAILY_CAP,
  isQuietHour, isQuietAt, quietEndsAt, validHour,
  settingsFor, invalidate, sentTodayCount, hold, guard,
};
