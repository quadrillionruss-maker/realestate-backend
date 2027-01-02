// signupService.js — sign-up approval (Phase 3, Batch H; migrations/134_signup_approval.sql).
//
// A new sign-up's own workspace waits for the platform operator. The account is made at once
// (users.signup_status 'pending', the column's default), the person can sign in, and
// middleware/signupGate.js refuses every workspace request until the operator approves.
// Somebody who signs up WITH an invitation or branch access link is 'invited': never in the
// queue, never gated.
//
// What lives here:
//   isBlocked(email)            a rejected address, compared by SHA-256 of the normalised email
//   signupThrottle              new accounts per IP and platform-wide, per hour (in process)
//   recordApplication(...)      the queue row + the operator's notice (never throws)
//   markInvited(userId)         a pending applicant who joined a workspace by invitation
//   list / summary / decide / listBlocks / liftBlock   the admin dashboard's Sign-ups section
//
// The decision itself is one database transaction (re_decide_signup): status, the request's
// decision, the block, the pilot plan on approval, and the re_admin_actions entry.
//
// Before 134 is applied every one of these degrades to "nobody is pending": the reads answer
// { available: false }, the writes are skipped, and the gate lets everyone through.

const crypto = require('crypto');
const env = require('../config/env');
const { supabaseRaw } = require('../middleware/orgContext');
const notify = require('./notificationService');
const { normalizeEmail } = require('./authService');
const { cleanedLine } = require('../utils/typedLine');

const STATUSES = Object.freeze(['approved', 'pending', 'rejected', 'invited']);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REASON_MAX = 1000;

const httpError = (statusCode, message, extra = {}) => Object.assign(new Error(message), { statusCode, ...extra });

// 42703/42P01: column/table missing (Postgres); PGRST204/205: the same, as PostgREST says it;
// PGRST202/42883: the function is missing. Each means "134 is not applied here".
function isMissingSchema(error) {
  if (!error) return false;
  if (['42703', '42P01', 'PGRST204', 'PGRST205', 'PGRST202', '42883'].includes(error.code)) return true;
  return /signup_|re_signup|re_decide_signup/.test(String(error.message || '')) && /column|relation|schema cache|function|does not exist/i.test(String(error.message || ''));
}

function emailHash(email) {
  return crypto.createHash('sha256').update(normalizeEmail(email)).digest('hex');
}

// 'jane.doe@gmail.com' → 'j•••@gmail.com'. Enough to recognise, not to write to.
function maskEmail(email) {
  const e = normalizeEmail(email);
  const at = e.lastIndexOf('@');
  if (at < 1) return '•••';
  return `${e[0]}•••${e.slice(at)}`;
}

// ── Blocked addresses ───────────────────────────────────────────────────────
// A read error other than "134 is missing" is thrown: a sign-up must not get past a block
// because the database hiccuped.
async function isBlocked(email) {
  const e = normalizeEmail(email);
  if (!e) return false;
  const { data, error } = await supabaseRaw
    .from('re_signup_blocks')
    .select('id')
    .eq('email_hash', emailHash(e))
    .is('lifted_at', null)
    .limit(1);
  if (error) {
    if (isMissingSchema(error)) return false;
    throw error;
  }
  return Array.isArray(data) && data.length > 0;
}

// ── Throttle ────────────────────────────────────────────────────────────────
// Counts accounts actually CREATED (credentialLimiter skips successful requests, so it never
// limited sign-ups). In process, per instance, like the other limiters here. check() before
// the account is made, record() after.
const PER_IP_PER_HOUR = env.signupLimitPerIpPerHour || 5; // SIGNUP_LIMIT_PER_IP_PER_HOUR
const PLATFORM_PER_HOUR = Math.max(100, PER_IP_PER_HOUR);
const HOUR_MS = 60 * 60 * 1000;

function createThrottle({ perIp = PER_IP_PER_HOUR, platform = PLATFORM_PER_HOUR, windowMs = HOUR_MS } = {}) {
  const byIp = new Map();
  let all = [];
  const prune = (list, now) => list.filter((t) => now - t < windowMs);
  return {
    check(ip, now = Date.now()) {
      all = prune(all, now);
      const key = String(ip || 'unknown');
      const mine = prune(byIp.get(key) || [], now);
      if (mine.length) byIp.set(key, mine); else byIp.delete(key);
      if (mine.length >= perIp) return { ok: false, scope: 'ip' };
      if (all.length >= platform) return { ok: false, scope: 'platform' };
      return { ok: true };
    },
    record(ip, now = Date.now()) {
      const key = String(ip || 'unknown');
      byIp.set(key, [...prune(byIp.get(key) || [], now), now]);
      all = [...prune(all, now), now];
    },
    reset() { byIp.clear(); all = []; },
  };
}

const signupThrottle = createThrottle();

const THROTTLE_MESSAGES = Object.freeze({
  ip: 'Too many new accounts from this network in the last hour. Try again later.',
  platform: 'Sign-up is busy right now. Try again in an hour.',
});

function assertCanSignUp(ip, throttle = signupThrottle) {
  const verdict = throttle.check(ip);
  if (!verdict.ok) throw httpError(429, THROTTLE_MESSAGES[verdict.scope], { code: 'SIGNUP_RATE_LIMITED' });
}

// ── The operator's notice ───────────────────────────────────────────────────
// Name, company, a masked address and the time. No link and no token: the operator opens the
// admin dashboard they already use.
function adminNoticeText({ fullName, companyName, email, method, at }) {
  const when = new Date(at || Date.now()).toLocaleString('en-GB', { timeZone: 'Africa/Lagos', dateStyle: 'medium', timeStyle: 'short' });
  return [
    'A new Archta workspace is waiting for approval.',
    '',
    `Name: ${fullName || '(not given)'}`,
    `Company: ${companyName || '(not given)'}`,
    `Email: ${maskEmail(email)}`,
    `Signed up: ${when} (Lagos)${method === 'google' ? ', with Google' : ''}`,
    '',
    'Approve or reject it from the admin dashboard, under Sign-ups.',
  ].join('\n');
}

function notifyProblem() {
  if (!env.adminNotifyEmail) return 'ADMIN_NOTIFY_EMAIL is not set, so new sign-ups are not emailed.';
  if (!env.resend.apiKey || !env.resend.from) return 'The platform email key (RESEND_API_KEY / RESEND_FROM) is not set, so new sign-ups are not emailed.';
  return null;
}

async function notifyAdmin({ requestId, fullName, companyName, email, method, at }) {
  const problem = notifyProblem();
  const outcome = problem
    ? { status: 'skipped', reason: problem }
    : await notify.sendPlatformEmail({
      to: env.adminNotifyEmail,
      subject: `New sign-up waiting for approval: ${companyName || fullName || maskEmail(email)}`.slice(0, 200),
      text: adminNoticeText({ fullName, companyName, email, method, at }),
    });
  if (requestId) {
    const { error } = await supabaseRaw.from('re_signup_requests')
      .update({ admin_email_status: outcome.status, admin_email_error: outcome.status === 'sent' ? null : String(outcome.reason || '').slice(0, 300) })
      .eq('id', requestId);
    if (error) console.warn('[signup] could not record the notice outcome:', error.message);
  }
  if (outcome.status !== 'sent') console.warn(`[signup] the operator was not emailed about a new sign-up: ${outcome.reason}`);
  return outcome;
}

// ── Recording an application ────────────────────────────────────────────────
// Called after the account exists with status 'pending'. Never throws: the account is made and
// the person is signed in; the admin list reads pending ACCOUNTS (users), so even a lost queue
// row leaves the applicant visible.
async function recordApplication({ user, ip = null, method = 'password' }) {
  try {
    const row = {
      user_id: user.id,
      email: normalizeEmail(user.email),
      full_name: user.full_name || null,
      company_name: user.company_name || null,
      ip: ip ? String(ip).slice(0, 64) : null,
      method,
    };
    const { data, error } = await supabaseRaw.from('re_signup_requests').insert(row).select('id, created_at').single();
    if (error) {
      if (isMissingSchema(error)) return { recorded: false };
      console.warn('[signup] could not record the application:', error.message);
    }
    // The notice is returned as a promise, not awaited: an email provider taking its time must
    // not hold up the sign-up. It never rejects.
    const notice = notifyAdmin({
      requestId: data?.id || null, fullName: row.full_name, companyName: row.company_name,
      email: row.email, method, at: data?.created_at,
    }).catch((err) => { console.warn('[signup] the operator notice failed:', err.message); return { status: 'failed', reason: err.message }; });
    return { recorded: Boolean(data), notice };
  } catch (err) {
    console.warn('[signup] recording the application failed:', err.message);
    return { recorded: false };
  }
}

async function logAdminAction(action, { targetOrgId = null, email = null, summary = null, metadata = {} } = {}) {
  try {
    const { error } = await supabaseRaw.from('re_admin_actions').insert({
      action, target_org_id: targetOrgId, target_user_email: email, summary, metadata,
    });
    if (error) console.warn(`[signup] could not record admin action "${action}":`, error.message);
  } catch (err) {
    console.warn(`[signup] could not record admin action "${action}":`, err.message);
  }
}

// A pending applicant who then joined a workspace through an invitation: staff are never
// pending, so they leave the queue. Never throws; a no-op for anyone not pending.
async function markInvited(userId) {
  try {
    const { data, error } = await supabaseRaw.from('users')
      .update({ signup_status: 'invited', signup_decided_at: new Date().toISOString() })
      .eq('id', userId).eq('signup_status', 'pending')
      .select('id, email');
    if (error) {
      if (!isMissingSchema(error)) console.warn('[signup] could not move an applicant to invited:', error.message);
      return false;
    }
    if (!data || !data.length) return false;
    await supabaseRaw.from('re_signup_requests')
      .update({ decision: 'invited', decided_at: new Date().toISOString() })
      .eq('user_id', userId).is('decision', null);
    await logAdminAction('signup.joined_by_invite', {
      targetOrgId: userId, email: data[0].email, summary: 'Joined a workspace by invitation before a decision; left the sign-up queue',
    });
    return true;
  } catch (err) {
    console.warn('[signup] could not move an applicant to invited:', err.message);
    return false;
  }
}

// Somebody who came in by invitation and now belongs to no workspace and no branch is nobody's
// staff any more: what is left is their own workspace, which no operator ever approved. They go
// back into the queue. Returns true when they were moved. A failed read moves nobody: the answer
// "not on any team" has to be certain before an account is shut.
async function reapplyIfStranded(user) {
  try {
    const member = await supabaseRaw.from('team_members').select('id').eq('user_id', user.id).eq('status', 'active').limit(1);
    if (member.error) throw member.error;
    if ((member.data || []).length) return false;
    const grant = await supabaseRaw.from('re_branch_access_grants').select('id').eq('user_id', user.id).eq('status', 'active').limit(1);
    if (grant.error && !isMissingSchema(grant.error)) throw grant.error;
    if ((grant.data || []).length) return false;

    const { data, error } = await supabaseRaw.from('users')
      .update({ signup_status: 'pending', signup_decided_at: null })
      .eq('id', user.id).eq('signup_status', 'invited')
      .select('id, email, full_name, company_name');
    if (error) throw error;
    if (!data || !data.length) return false;

    // Their first application row, if there is one, is reopened: there is one per account.
    const reopened = await supabaseRaw.from('re_signup_requests')
      .update({ decision: null, decided_at: null }).eq('user_id', user.id).select('id');
    if (reopened.error && !isMissingSchema(reopened.error)) console.warn('[signup] could not reopen the application:', reopened.error.message);
    if (!reopened.error && (reopened.data || []).length) {
      notifyAdmin({
        requestId: reopened.data[0].id, fullName: data[0].full_name, companyName: data[0].company_name,
        email: data[0].email, method: 'no longer on a team', at: new Date().toISOString(),
      }).catch((err) => console.warn('[signup] the operator notice failed:', err.message));
    } else {
      await recordApplication({ user: data[0] });
    }
    await logAdminAction('signup.reapplied', {
      targetOrgId: user.id, email: data[0].email, summary: 'No longer on any team or branch: waiting for approval again',
    });
    return true;
  } catch (err) {
    console.warn('[signup] could not check an invited account:', err.message);
    return false;
  }
}

// ── Admin: the queue ────────────────────────────────────────────────────────
const PENDING_COLUMNS = 'id, email, full_name, company_name, created_at, signup_ip, '
  + 're_signup_requests(id, method, ip, admin_email_status, admin_email_error)';
const DECIDED_COLUMNS = 'id, user_id, email, full_name, company_name, ip, method, created_at, decision, decided_at, reason, '
  + 'admin_email_status, applicant_email_status, applicant_email_error';

async function list({ status = 'pending', limit = 200 } = {}) {
  if (!['pending', 'decided'].includes(status)) throw httpError(400, 'status must be pending or decided.');
  const max = Math.min(Math.max(Number.parseInt(limit, 10) || 200, 1), 500);
  if (status === 'pending') {
    // From the accounts, not the queue: an applicant whose queue row was lost is still here.
    const { data, error } = await supabaseRaw.from('users').select(PENDING_COLUMNS)
      .eq('signup_status', 'pending').order('created_at', { ascending: true }).limit(max);
    if (error) {
      if (isMissingSchema(error)) return { available: false, rows: [] };
      throw error;
    }
    return {
      available: true,
      rows: (data || []).map((u) => {
        const req = Array.isArray(u.re_signup_requests) ? u.re_signup_requests[0] : u.re_signup_requests;
        return {
          user_id: u.id, email: u.email, full_name: u.full_name || null, company_name: u.company_name || null,
          created_at: u.created_at, ip: (req && req.ip) || u.signup_ip || null, method: (req && req.method) || null,
          admin_email_status: (req && req.admin_email_status) || null, admin_email_error: (req && req.admin_email_error) || null,
        };
      }),
    };
  }
  const { data, error } = await supabaseRaw.from('re_signup_requests').select(DECIDED_COLUMNS)
    .not('decision', 'is', null).order('decided_at', { ascending: false }).limit(max);
  if (error) {
    if (isMissingSchema(error)) return { available: false, rows: [] };
    throw error;
  }
  return { available: true, rows: data || [] };
}

async function summary() {
  const problem = notifyProblem();
  const { count, error } = await supabaseRaw.from('users').select('id', { count: 'exact' })
    .eq('signup_status', 'pending').limit(1);   // not head:true — a HEAD answer carries no error body
  if (error) {
    if (isMissingSchema(error)) return { available: false, pending: 0, notify: { configured: !problem, problem, undelivered: 0 } };
    throw error;
  }
  let undelivered = 0;
  const { count: failed, error: fErr } = await supabaseRaw.from('re_signup_requests').select('id', { count: 'exact' })
    .is('decision', null).in('admin_email_status', ['failed', 'skipped']).limit(1);
  if (fErr && !isMissingSchema(fErr)) throw fErr;
  if (!fErr) undelivered = failed || 0;
  return { available: true, pending: count || 0, notify: { configured: !problem, problem, undelivered } };
}

// ── A team by default ───────────────────────────────────────────────────────
// An approved sign-up's workspace becomes a team at once (migrations/111, the same database
// function Settings → "Turn this into a team" calls), so staff can be invited and branches
// added without a conversion later. Done at APPROVAL, not at sign-up: middleware/signupGate.js
// lets every team member through, so a team made at sign-up would skip the approval.
// Never throws — the approval has already happened, and a solo workspace still works.
async function makeTeam(userId) {
  try {
    const { data: person, error: pErr } = await supabaseRaw.from('users')
      .select('company_name, full_name').eq('id', userId).maybeSingle();
    if (pErr) throw pErr;
    const { data: solo, error: sErr } = await supabaseRaw.from('re_org_settings')
      .select('company_name, logo_url').eq('organization_id', userId).maybeSingle();
    if (sErr) throw sErr;

    const company = cleanedLine(person && person.company_name);
    const fullName = cleanedLine(person && person.full_name);
    const name = company || (fullName ? `${fullName}'s workspace` : 'My workspace');

    const { data, error } = await supabaseRaw.rpc('re_convert_solo_to_team', {
      p_user: userId, p_name: name, p_logo_url: (solo && solo.logo_url) || null,
    });
    if (error) {
      if (/TEAM_ALREADY_EXISTS/.test(error.message || '')) return { created: false, reason: 'already in a team' };
      throw error;
    }

    // The function writes the team's name onto the letterhead. A stand-in name must not end up
    // on a buyer's receipt: the letterhead stays what the person gave, or empty.
    const letterhead = (solo && solo.company_name) || company || null;
    if (letterhead !== name) {
      const { error: lErr } = await supabaseRaw.from('re_org_settings')
        .update({ company_name: letterhead }).eq('organization_id', data.team_id);
      if (lErr) console.warn('[signup] the letterhead name could not be restored:', lErr.message);
    }
    await logAdminAction('signup.team_created', {
      targetOrgId: data.team_id, summary: `Approved workspace created as the team "${name}"`,
      metadata: { user_id: userId },
    });
    return { created: true, team_id: data.team_id };
  } catch (err) {
    console.warn('[signup] the approved workspace could not be made a team:', err.message);
    return { created: false, reason: err.message };
  }
}

// ── Admin: the decision ─────────────────────────────────────────────────────
function applicantEmail(decision) {
  const signIn = env.appUrl ? `Sign in at ${env.appUrl} to start setting it up.` : 'Sign in to Archta to start setting it up.';
  if (decision === 'approved') {
    return {
      subject: 'Your Archta workspace is approved',
      text: `Your Archta workspace has been approved. ${signIn}`,
      html: notify.emailShell({ heading: 'Your workspace is approved', intro: `Your Archta workspace has been approved. ${signIn}` }),
    };
  }
  const contact = 'If you think this is a mistake, reply to this email.';
  return {
    subject: 'Your Archta sign-up',
    text: `Your request for an Archta workspace was not approved. ${contact}`,
    html: notify.emailShell({ heading: 'Your sign-up was not approved', intro: `Your request for an Archta workspace was not approved. ${contact}` }),
  };
}

async function decide({ userId, decision, reason, actor }) {
  if (!UUID_RE.test(String(userId || ''))) throw httpError(400, 'An account id is required.');
  if (!['approved', 'rejected'].includes(decision)) throw httpError(400, 'decision must be approved or rejected.');
  const why = String(reason || '').trim();
  if (decision === 'rejected' && !why) throw httpError(400, 'A reason is required to reject a sign-up. It is kept for the platform team and not shown to the applicant.');
  if (why.length > REASON_MAX) throw httpError(400, `The reason is too long (${REASON_MAX.toLocaleString('en-GB')} characters at most).`);

  const { data: user, error: uErr } = await supabaseRaw.from('users').select('id, email').eq('id', userId).maybeSingle();
  if (uErr) throw uErr;
  if (!user) throw httpError(404, 'Account not found.');

  const by = String(actor || '').replace(/[^\p{L}\p{N} .'@_-]/gu, '').trim().slice(0, 60);
  const { data, error } = await supabaseRaw.rpc('re_decide_signup', {
    p_user: userId,
    p_decision: decision,
    p_reason: why || null,
    p_email_hash: decision === 'rejected' ? emailHash(user.email) : null,
    p_email_hint: decision === 'rejected' ? maskEmail(user.email) : null,
    p_actor: by ? `admin:${by}` : 'admin',
  });
  if (error) {
    if (isMissingSchema(error)) throw httpError(503, 'Sign-up approval is not set up on this database yet: apply migrations/134_signup_approval.sql first.');
    const m = String(error.message || '');
    if (/signup_not_pending/.test(m)) throw httpError(409, 'This sign-up has already been decided, or the person joined a workspace by invitation.', { code: 'SIGNUP_NOT_PENDING' });
    if (/signup_not_found/.test(m)) throw httpError(404, 'Account not found.');
    if (/signup_reason_required/.test(m)) throw httpError(400, 'A reason is required to reject a sign-up.');
    throw error;
  }

  const team = decision === 'approved' ? await makeTeam(userId) : null;

  // The applicant is told, if email can reach them. Under their own workspace, so it shows in
  // that workspace's activity like any other email it was sent. The reason is not included.
  const mail = applicantEmail(decision);
  let sent = { status: 'failed', reason: 'not attempted' };
  try {
    sent = await notify.sendEmail({ orgId: (team && team.team_id) || userId, to: user.email, subject: mail.subject, text: mail.text, html: mail.html, template: `signup_${decision}` });
  } catch (err) {
    sent = { status: 'failed', reason: err.message };
  }
  const { error: rErr } = await supabaseRaw.from('re_signup_requests')
    .update({ applicant_email_status: sent.status, applicant_email_error: sent.status === 'sent' ? null : String(sent.reason || '').slice(0, 300) })
    .eq('user_id', userId);
  if (rErr) console.warn('[signup] could not record the applicant email outcome:', rErr.message);

  return {
    user_id: userId,
    decision,
    plan_assigned: Boolean(data && data.plan_assigned),
    ...(team ? { team_created: team.created, ...(team.created ? { team_id: team.team_id } : { team_reason: team.reason }) } : {}),
    applicant_email: sent.status,
    ...(sent.status === 'sent' ? {} : { applicant_email_reason: String(sent.reason || '') }),
  };
}

// ── Admin: blocks ───────────────────────────────────────────────────────────
async function listBlocks({ limit = 200 } = {}) {
  const max = Math.min(Math.max(Number.parseInt(limit, 10) || 200, 1), 500);
  const { data, error } = await supabaseRaw.from('re_signup_blocks')
    .select('id, email_hint, reason, created_at, lifted_at, lift_reason')
    .order('created_at', { ascending: false }).limit(max);
  if (error) {
    if (isMissingSchema(error)) return { available: false, rows: [] };
    throw error;
  }
  return { available: true, rows: data || [] };
}

async function liftBlock({ id, reason, actor }) {
  if (!UUID_RE.test(String(id || ''))) throw httpError(400, 'A block id is required.');
  const why = String(reason || '').trim();
  if (!why) throw httpError(400, 'A reason is required to lift a block.');
  if (why.length > REASON_MAX) throw httpError(400, `The reason is too long (${REASON_MAX.toLocaleString('en-GB')} characters at most).`);
  const { data, error } = await supabaseRaw.from('re_signup_blocks')
    .update({ lifted_at: new Date().toISOString(), lift_reason: why })
    .eq('id', id).is('lifted_at', null)
    .select('id, email_hint, reason, created_at, lifted_at, lift_reason');
  if (error) {
    if (isMissingSchema(error)) throw httpError(503, 'Sign-up approval is not set up on this database yet: apply migrations/134_signup_approval.sql first.');
    throw error;
  }
  if (!data || !data.length) throw httpError(404, 'No live block with that id.');
  const by = String(actor || '').replace(/[^\p{L}\p{N} .'@_-]/gu, '').trim().slice(0, 60);
  await logAdminAction('signup.block_lifted', {
    summary: `Sign-up block lifted (${data[0].email_hint || 'address hidden'}): ${why}`.slice(0, 500),
    metadata: { block_id: id, by: by ? `admin:${by}` : 'admin' },
  });
  return data[0];
}

module.exports = {
  STATUSES,
  PER_IP_PER_HOUR,
  PLATFORM_PER_HOUR,
  THROTTLE_MESSAGES,
  isMissingSchema,
  emailHash,
  maskEmail,
  isBlocked,
  createThrottle,
  signupThrottle,
  assertCanSignUp,
  adminNoticeText,
  notifyProblem,
  notifyAdmin,
  recordApplication,
  markInvited,
  reapplyIfStranded,
  list,
  summary,
  decide,
  listBlocks,
  liftBlock,
};
