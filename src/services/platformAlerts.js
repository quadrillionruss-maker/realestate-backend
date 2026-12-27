// platformAlerts.js — the platform checks itself and tells the operator (audit Phase 3, Batch I).
//
// Admin → Health already SHOWS most of what can go wrong; nobody was TOLD. Every few minutes
// (jobs/daily.js, RE_ALERTS_CRON) this gathers what Health shows, evaluates a fixed list of
// checks over it, and keeps re_platform_alerts (migrations/135) current:
//
//   · a firing check opens an alert, or bumps the one already open for its key (one live row
//     per key — re_raise_alert — so several instances share one alert);
//   · only a NEWLY OPENED alert is emailed, to ADMIN_NOTIFY_EMAIL, claimed through
//     re_claim_alert_email under one lock that also enforces ALERT_EMAILS_PER_HOUR. While it
//     stays open (or acknowledged) it is never emailed again; over the cap it is marked
//     'capped' and waits for the digest;
//   · a check that RAN and did not fire resolves its alerts; one that could not run resolves
//     nothing (and raises alert_check_failed). Instance-local alerts (a counter one instance
//     keeps) resolve after INSTANCE_QUIET_MS unseen, because another instance may still see it;
//   · at 08:30 Lagos a digest of what is open, what was acknowledged and what resolved in the
//     last day goes out once per day, even when all is clear;
//   · HEALTHCHECK_PING_URL, if set, is fetched after each completed cycle (and by
//     jobs/daily.js after each clean job run): a dead-man's switch.
//
// NO BUYER DATA, TOKEN OR LINK EVER GOES INTO AN ALERT. Every title and detail below is a fixed
// sentence with counts, percentages, times, our own job labels and migration file names. Text
// from the error feed is never copied in — an error message can quote anything — the alert
// says how many and where to look. The email has no link at all.
//
// If email cannot deliver, alerts are still stored and shown (Admin → Health → Alerts says
// why email is not going). Before migrations/135, list() answers available:false and the cycle
// does nothing else. The cycle never throws.

const crypto = require('crypto');
const env = require('../config/env');
const { supabaseRaw } = require('../middleware/orgContext');
const { lagosDateOf } = require('../utils/lagosTime');
const jobsState = require('../jobs/jobsState');

const HOUR_MS = 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;

const LIMITS = Object.freeze({
  JOB_STUCK_MS: 2 * HOUR_MS,
  SIZE_WARN: 0.8,
  SIZE_CRITICAL: 0.9,
  SERVER_5XX_COUNT: 20,
  SERVER_5XX_RATE: 0.05,
  SERVER_5XX_MIN_REQUESTS: 50,
  NOTIFY_FAILED_COUNT: 10,
  NOTIFY_FAIL_RATE: 0.5,
  NOTIFY_MIN_ATTEMPTS: 6,
  RESTARTS_PER_HOUR: 3,
  DB_SLOW_MS: 3000,
  INSTANCE_QUIET_MS: 30 * MINUTE_MS,
  PING_TIMEOUT_MS: 10000,
  MAX_FILES_NAMED: 10,
});

// Our own names for the jobs (the same labels Admin → Health uses).
const JOB_LABELS = Object.freeze({
  daily_brief: 'Daily brief',
  evening_sweep: 'Post-cutoff sweep',
  scheduled_messages: 'Scheduled messages',
  scheduled_campaigns: 'Scheduled campaigns',
  outright_pay_by: 'Outright pay-by check',
  sales_velocity_snapshot: 'Sales Velocity snapshot',
});

const INSTANCE_ID = String(process.env.RENDER_INSTANCE_ID || `proc-${crypto.randomBytes(6).toString('hex')}`).slice(0, 120);

function isMissingSchema(error) {
  if (!error) return false;
  if (['42703', '42P01', 'PGRST204', 'PGRST205', 'PGRST202', '42883'].includes(error.code)) return true;
  return /re_platform_alerts|re_alert_deliveries|re_process_starts|re_raise_alert|re_claim_alert_email|re_platform_usage/.test(String(error.message || ''))
    && /relation|schema cache|function|does not exist/i.test(String(error.message || ''));
}

// A driver error's code, if it looks like one — never its message (it can quote row values).
function safeCode(error) {
  const code = error && typeof error.code === 'string' ? error.code : '';
  return /^[A-Z0-9_]{2,12}$/.test(code) ? code : 'no code';
}

const LAGOS_TIME = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Africa/Lagos', weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
function fmtLagos(value) {
  if (!value) return 'never';
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? 'unknown' : `${LAGOS_TIME.format(d)} Lagos`;
}
const mb = (bytes) => Math.round(Number(bytes) / (1024 * 1024));
// evaluate() re-checks what it copies into a sentence, whatever gather() already did: a code is
// a short upper-case token, a part name is ours, a count is a plain small integer.
const codeOf = (c) => (typeof c === 'string' && /^[A-Z0-9_]{2,12}$/.test(c) ? c : 'no code');
const partName = (p) => (typeof p === 'string' && /^[a-z_]{1,40}$/.test(p) ? p : 'unnamed part');
const smallCount = (n) => { const v = Number(n); return Number.isInteger(v) && v >= 0 && v < 1e6 ? v : null; };
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

// ── The jobs and their windows ─────────────────────────────────────────────────
// How long a job may go without a run, from its cron expression: every hour → 2 h; every n
// hours → n+1 h; a fixed hour → 26 h; a weekday → 8 days; a day of month or month → 32 days.
function windowFor(expression) {
  const f = String(expression || '').trim().split(/\s+/);
  if (f.length < 5) return 26 * HOUR_MS;
  const [, hour, dom, month, dow] = f;
  if (dom !== '*' || month !== '*') return 32 * 24 * HOUR_MS;
  if (dow !== '*') return 8 * 24 * HOUR_MS;
  if (hour === '*') return 2 * HOUR_MS;
  const step = /^\*\/(\d+)$/.exec(hour);
  if (step) return (Number(step[1]) + 1) * HOUR_MS;
  return 26 * HOUR_MS;
}

// [{ job, window_ms, expressions }] — every recorded job in jobs/daily.js's schedule (a job
// scheduled twice keeps the shorter window). The alert jobs themselves are not recorded.
function scheduledJobs() {
  const byJob = new Map();
  for (const entry of require('../jobs/daily').buildSchedule()) {
    if (!entry.job) continue;
    const w = windowFor(entry.expression);
    const had = byJob.get(entry.job);
    byJob.set(entry.job, had
      ? { job: entry.job, window_ms: Math.min(had.window_ms, w), expressions: [...had.expressions, entry.expression] }
      : { job: entry.job, window_ms: w, expressions: [entry.expression] });
  }
  return [...byJob.values()];
}

// ── Gather ──────────────────────────────────────────────────────────────────────
// Each part is read on its own; a part that fails is named in `failed` and its checks
// neither raise nor resolve. Throws nothing.
async function countSince(table, since, build) {
  let q = supabaseRaw.from(table).select('id', { count: 'exact' }).gte('created_at', since);
  q = build ? build(q) : q;
  const { count, error } = await q.limit(1);
  if (error) throw error;
  return count || 0;
}

async function gather({ now = Date.now() } = {}) {
  const data = { now, failed: [] };
  const hourAgo = new Date(now - HOUR_MS).toISOString();
  const part = async (name, fn) => {
    try { data[name] = await fn(); } catch (err) { data.failed.push(name); data[`${name}_error`] = safeCode(err); }
  };

  await Promise.all([
    part('database', async () => {
      const t0 = Date.now();
      const { error } = await supabaseRaw.from('schema_migrations').select('filename').limit(1);
      const ms = Date.now() - t0;
      if (error && !isMissingSchema(error)) return { ok: false, ms, code: safeCode(error) };
      return { ok: true, ms };
    }),
    part('jobs', async () => {
      const jobs = scheduledJobs();
      const rows = await Promise.all(jobs.map(async (j) => {
        const { data: run, error } = await supabaseRaw.from('re_cron_runs')
          .select('job_name, started_at, finished_at, errors').eq('job_name', j.job)
          .order('started_at', { ascending: false }).limit(1);
        if (error) throw error;
        return { ...j, run: (run && run[0]) || null };
      }));
      // Whether jobs are REGISTERED in this process, not just whether the switch is off (jobsState).
      // 'off' (RE_DISABLE_CRON) is the only state in which a missed run is expected: a process whose
      // jobs were never started ('not_started') is exactly what the job_missed alert is there to catch.
      const state = jobsState.snapshot();
      return { list: rows, cron_enabled: state.status !== 'off', jobs_state: state, uptime_ms: Math.round(process.uptime() * 1000) };
    }),
    part('usage', async () => {
      const { data: u, error } = await supabaseRaw.rpc('re_platform_usage');
      if (error) throw error;
      return u || {};
    }),
    part('migrations', async () => require('./adminService').migrationStatus()),
    part('notifications', async () => {
      const [failed, sent] = await Promise.all([
        countSince('re_notifications', hourAgo, (q) => q.eq('status', 'failed')),
        countSince('re_notifications', hourAgo, (q) => q.eq('status', 'sent')),
      ]);
      return { failed, attempted: failed + sent };
    }),
    part('feed', async () => {
      const screen = (s) => (q) => q.eq('app', 'server').eq('screen', s);
      const [pdf, uncaught, rejections] = await Promise.all([
        countSince('re_client_errors', hourAgo, screen('JOB pdf')),
        countSince('re_client_errors', hourAgo, screen('PROCESS uncaughtException')),
        countSince('re_client_errors', hourAgo, screen('PROCESS unhandledRejection')),
      ]);
      return { pdf, uncaught, rejections };
    }),
    part('starts', async () => {
      const { count, error } = await supabaseRaw.from('re_process_starts').select('id', { count: 'exact' })
        .gte('started_at', hourAgo).limit(1);
      if (error) throw error;
      return { last_hour: count || 0 };
    }),
  ]);
  data.requests = require('../utils/requestStats').requestStats.snapshot(now);
  data.ai_model = require('./aiModelCheck').status();
  return data;
}

// ── Evaluate (pure) ───────────────────────────────────────────────────────────────
// → { alerts: [{ key, kind, severity, scope, title, detail }], ran: [kind] }. `ran` lists the
// kinds whose checks actually ran this cycle (only those may resolve their alerts).
function evaluate(data) {
  const now = data.now || Date.now();
  const alerts = [];
  const ran = new Set();
  const failed = new Set(data.failed || []);
  const raise = (a) => alerts.push({ scope: 'database', ...a });

  // Scheduled jobs: failed, stuck, missed.
  if (data.jobs && !failed.has('jobs')) {
    ran.add('job_failed'); ran.add('job_stuck');
    if (data.jobs.cron_enabled) ran.add('job_missed');
    for (const j of data.jobs.list) {
      const label = JOB_LABELS[j.job] || j.job;
      const run = j.run;
      if (run && !run.finished_at && now - Date.parse(run.started_at) > LIMITS.JOB_STUCK_MS) {
        raise({ key: `job_stuck:${j.job}`, kind: 'job_stuck', severity: 'critical',
          title: `Scheduled job "${label}" has not finished`,
          detail: `Its last run started ${fmtLagos(run.started_at)}, over 2 hours ago, and never recorded an end. The process may have restarted mid-run.` });
      } else if (run && run.finished_at) {
        const errs = Array.isArray(run.errors) ? run.errors : [];
        const threw = errs.some((e) => typeof e === 'string');
        const enumeration = errs.some((e) => e && e.type === 'enumeration_failed');
        const ws = errs.find((e) => e && e.type === 'workspaces' && Number(e.failed) > 0);
        const wsFailed = ws ? smallCount(ws.failed) : null;
        const wsTotal = ws ? smallCount(ws.total) : null;
        if (threw || enumeration) {
          raise({ key: `job_failed:${j.job}`, kind: 'job_failed', severity: 'critical',
            title: `Scheduled job "${label}" failed`,
            detail: `Its last run (started ${fmtLagos(run.started_at)}) ${enumeration ? 'could not read the list of workspaces' : 'stopped with an error'}. Admin → Health shows the run; the server log has the error.` });
        } else if (ws) {
          raise({ key: `job_failed:${j.job}`, kind: 'job_failed', severity: 'warning',
            title: `Scheduled job "${label}" partly failed`,
            detail: `Its last run (started ${fmtLagos(run.started_at)}) finished, but ${wsFailed === null ? 'some' : wsFailed} of ${wsTotal || 'its'} workspaces had a failed step. Admin → Health lists them.` });
        }
      }
      if (data.jobs.cron_enabled) {
        const last = run ? Date.parse(run.started_at) : null;
        const overdue = last !== null ? now - last > j.window_ms : data.jobs.uptime_ms > j.window_ms;
        if (overdue) {
          raise({ key: `job_missed:${j.job}`, kind: 'job_missed', severity: 'critical',
            title: `Scheduled job "${label}" did not run`,
            detail: `Last run: ${fmtLagos(run && run.started_at)}. It should run at least every ${Math.round(j.window_ms / HOUR_MS)} hours (${j.expressions.join(' and ')}, Lagos). Check that the server is up and that RE_DISABLE_CRON is not set where it should run.` });
        }
      }
    }
  }

  // Database and Storage size against the plan.
  if (data.usage && !failed.has('usage')) {
    const sized = (kind, bytes, limitMb, what, envName) => {
      if (bytes === null || bytes === undefined) return;
      ran.add(kind);
      const share = Number(bytes) / (limitMb * 1024 * 1024);
      if (share < LIMITS.SIZE_WARN) return;
      raise({ key: kind, kind, severity: share >= LIMITS.SIZE_CRITICAL ? 'critical' : 'warning',
        title: `${what} is at ${Math.floor(share * 100)}% of its plan limit`,
        detail: `${mb(bytes)} MB of ${limitMb} MB (${envName}). Warning at 80%, critical at 90%. Upgrade the Supabase plan, or set ${envName} if the plan is already larger.` });
    };
    sized('db_size', data.usage.db_bytes, env.alerts.dbLimitMb, 'The database', 'PLATFORM_DB_LIMIT_MB');
    sized('storage_size', data.usage.storage_bytes, env.alerts.storageLimitMb, 'File storage', 'PLATFORM_STORAGE_LIMIT_MB');
  }

  // Migrations on disk not in schema_migrations.
  if (Array.isArray(data.migrations) && !failed.has('migrations')) {
    ran.add('migrations_pending');
    const pending = data.migrations.filter((m) => !m.applied).map((m) => String(m.file));
    if (pending.length) {
      const named = pending.slice(0, LIMITS.MAX_FILES_NAMED).join(', ');
      const more = pending.length > LIMITS.MAX_FILES_NAMED ? `, and ${pending.length - LIMITS.MAX_FILES_NAMED} more` : '';
      raise({ key: 'migrations_pending', kind: 'migrations_pending', severity: 'warning',
        title: `${plural(pending.length, 'migration is', 'migrations are')} not applied`,
        detail: `Not recorded in schema_migrations: ${named}${more}. The code that needs them falls back or refuses until they are applied, in number order.` });
    }
  }

  // Server errors: this instance's own count.
  if (data.requests) {
    ran.add('server_errors');
    const { total, s5xx, window_minutes: win } = data.requests;
    if (s5xx >= LIMITS.SERVER_5XX_COUNT || (total >= LIMITS.SERVER_5XX_MIN_REQUESTS && s5xx / total >= LIMITS.SERVER_5XX_RATE)) {
      raise({ key: 'server_errors', kind: 'server_errors', severity: 'critical', scope: 'instance',
        title: `Server errors: ${s5xx} of ${total} responses in the last ${win} minutes`,
        detail: `Counted by one instance (each counts its own traffic). Admin → Errors shows which routes.` });
    }
  }

  // Notification sends failing, across every workspace.
  if (data.notifications && !failed.has('notifications')) {
    ran.add('notifications_failing');
    const { failed: f, attempted } = data.notifications;
    if (f >= LIMITS.NOTIFY_FAILED_COUNT || (attempted >= LIMITS.NOTIFY_MIN_ATTEMPTS && f / attempted >= LIMITS.NOTIFY_FAIL_RATE)) {
      raise({ key: 'notifications_failing', kind: 'notifications_failing', severity: 'warning',
        title: `${plural(f, 'notification send', 'notification sends')} failed in the last hour`,
        detail: `${f} of ${attempted} email and SMS attempts failed, across all workspaces. Check the provider keys (platform and per workspace); each workspace's Settings → Activity shows the reason.` });
    }
  }

  // PDF renders, unhandled rejections and uncaught exceptions, from the error feed.
  if (data.feed && !failed.has('feed')) {
    ran.add('pdf_failing'); ran.add('unhandled_rejections');
    if (data.feed.pdf > 0) {
      raise({ key: 'pdf_failing', kind: 'pdf_failing', severity: 'warning',
        title: 'PDF generation failed in the last hour',
        detail: `${plural(data.feed.pdf, 'failure record', 'failure records')} in the error feed (JOB pdf; repeats within 10 minutes are recorded once). Payments are still recorded; the receipt or document is missing until it is generated again.` });
    }
    if (data.feed.rejections > 0) {
      raise({ key: 'unhandled_rejections', kind: 'unhandled_rejections', severity: 'warning',
        title: `${plural(data.feed.rejections, 'unhandled promise rejection', 'unhandled promise rejections')} in the last hour`,
        detail: 'The process kept running. Admin → Errors lists them (PROCESS unhandledRejection); each is a missing error handler in the code.' });
    }
  }

  // Restarts: boots in the last hour, and an exit on an uncaught exception.
  const startsOk = data.starts && !failed.has('starts');
  const feedOk = data.feed && !failed.has('feed');
  if (startsOk && feedOk) ran.add('restarts');
  if (feedOk && data.feed.uncaught > 0) {
    raise({ key: 'restarts', kind: 'restarts', severity: 'critical',
      title: 'The server exited on an uncaught exception in the last hour',
      detail: `${plural(data.feed.uncaught, 'exit', 'exits')} recorded (PROCESS uncaughtException in Admin → Errors). The platform restarted it.` });
  } else if (startsOk && data.starts.last_hour >= LIMITS.RESTARTS_PER_HOUR) {
    raise({ key: 'restarts', kind: 'restarts', severity: 'warning',
      title: `The server started ${data.starts.last_hour} times in the last hour`,
      detail: 'A deploy restarts it too. Several starts without a deploy mean it is crashing or being killed (memory).' });
  }

  // Database health, as this instance sees it.
  if (failed.has('database') || data.database) {
    ran.add('database_health');
    const d = data.database;
    if (failed.has('database') || (d && !d.ok)) {
      raise({ key: 'database_health', kind: 'database_health', severity: 'critical', scope: 'instance',
        title: 'The database did not answer',
        detail: `A one-row health read failed (${codeOf((d && d.code) || data.database_error)}). Everything that reads or writes is failing with it.` });
    } else if (d.ms > LIMITS.DB_SLOW_MS) {
      raise({ key: 'database_health', kind: 'database_health', severity: 'warning', scope: 'instance',
        title: 'The database is slow',
        detail: `A one-row health read took ${d.ms} ms (over ${LIMITS.DB_SLOW_MS} ms).` });
    }
  }

  // The OpenAI model check (not_configured is by design; not_checked is before the first).
  if (data.ai_model) {
    ran.add('ai_model');
    const s = data.ai_model.status;
    const why = {
      model_not_found: 'OpenAI does not offer the configured model (OPENAI_BRIEF_MODEL) to this key.',
      key_rejected: 'OpenAI refused the API key (OPENAI_API_KEY).',
      unreachable: 'OpenAI could not be reached to check the model.',
    }[s];
    if (why) {
      raise({ key: 'ai_model', kind: 'ai_model', severity: 'warning', scope: 'instance',
        title: 'The OpenAI model check failed',
        detail: `${why} AI features are answering rule-based. Admin → Health can check again.` });
    }
  }

  // A check that could not run says so (and resolves nothing).
  const unread = [...new Set((data.failed || []).filter((p) => p !== 'database').map(partName))];
  if (unread.length) {
    raise({ key: 'alert_check_failed', kind: 'alert_check_failed', severity: 'warning', scope: 'instance',
      title: 'Some alert checks could not run',
      detail: `Could not read: ${unread.join(', ')}. Those checks neither raise nor resolve alerts until they can.` });
  }
  ran.add('alert_check_failed');

  return { alerts, ran: [...ran] };
}

// ── Email ───────────────────────────────────────────────────────────────────────
function emailProblem() {
  if (!env.adminNotifyEmail) return 'ADMIN_NOTIFY_EMAIL is not set, so alerts are not emailed.';
  if (!env.resend.apiKey || !env.resend.from) return 'The platform email key (RESEND_API_KEY / RESEND_FROM) is not set, so alerts are not emailed.';
  return null;
}

function alertEmail(alert, firstSeen) {
  const level = alert.severity === 'critical' ? 'Critical' : 'Warning';
  return {
    subject: `[Archta alert] ${level}: ${alert.title}`,
    text: [
      `${level}: ${alert.title}`,
      '',
      alert.detail || '',
      '',
      `First seen ${fmtLagos(firstSeen)}.`,
      'Open the admin dashboard, Health, Alerts to acknowledge it.',
      'This alert is not emailed again while it stays open. It resolves by itself once the check passes.',
    ].join('\n'),
  };
}

const sendMail = (m) => require('./notificationService').sendPlatformEmail(m);
const short = (s) => require('../utils/linkTokens').redactSecrets(String(s || '')).slice(0, 300);

// Email one newly opened alert, unless email is off, the cap is reached, or it was emailed.
async function emailAlert(alertId, alert, { send = sendMail } = {}) {
  const problem = emailProblem();
  if (problem) {
    await supabaseRaw.from('re_platform_alerts').update({ email_status: 'skipped', email_error: short(problem) })
      .eq('id', alertId).is('email_status', null);
    return 'skipped';
  }
  const { data: claim, error } = await supabaseRaw.rpc('re_claim_alert_email', { p_alert: alertId, p_cap: env.alerts.emailsPerHour });
  if (error) throw error;
  if (claim !== 'claimed') return claim;
  const mail = alertEmail(alert, new Date().toISOString());
  const r = await send({ to: env.adminNotifyEmail, ...mail });
  const status = r && r.status === 'sent' ? 'sent' : (r && r.status === 'skipped' ? 'skipped' : 'failed');
  const err = status === 'sent' ? null : short((r && r.reason) || 'not sent');
  await supabaseRaw.from('re_platform_alerts').update({ email_status: status, email_error: err }).eq('id', alertId);
  await supabaseRaw.from('re_alert_deliveries').update({ status, error: err }).eq('alert_id', alertId).eq('kind', 'alert');
  return status;
}

// When the database cannot store alerts, the "database unreachable" alert is emailed from
// memory: once per key until a later cycle no longer raises it, under the same hourly cap.
const fallback = { sent: new Map(), times: [] };
async function fallbackEmail(alert, { send = sendMail, now = Date.now() } = {}) {
  if (emailProblem() || fallback.sent.has(alert.key)) return 'already';
  fallback.times = fallback.times.filter((t) => now - t < HOUR_MS);
  if (fallback.times.length >= env.alerts.emailsPerHour) return 'capped';
  fallback.sent.set(alert.key, now);
  fallback.times.push(now);
  const r = await send({ to: env.adminNotifyEmail, ...alertEmail(alert, new Date(now).toISOString()) });
  return r && r.status === 'sent' ? 'sent' : 'failed';
}

// An alert raised by something that happened (originGuard: a refused origin), not by the check
// cycle. Same store, same one-live-row rule and the same email rules. Never throws.
async function raiseNow(alert, { send = sendMail } = {}) {
  try {
    const { data: res, error } = await supabaseRaw.rpc('re_raise_alert', {
      p_key: alert.key, p_kind: alert.kind, p_severity: alert.severity, p_scope: alert.scope || 'database',
      p_title: alert.title, p_detail: alert.detail,
    });
    if (error) throw error;
    const email = res && res.opened ? await emailAlert(res.id, alert, { send }) : null;
    return { raised: true, opened: Boolean(res && res.opened), email };
  } catch (err) {
    if (!isMissingSchema(err)) console.warn(`[alerts] could not raise ${alert.kind}: ${safeCode(err)}`);
    return { raised: false };
  }
}

// ── The dead-man's switch ─────────────────────────────────────────────────────────
const pingState = { configured: false, last_at: null, ok: null, detail: null };
async function ping({ fetchImpl = (...a) => fetch(...a), now = () => new Date() } = {}) {
  const url = env.alerts.pingUrl;
  pingState.configured = Boolean(url);
  if (!url) return { pinged: false };
  let parsed = null;
  try { parsed = new URL(url); } catch { parsed = null; }
  if (!parsed || !/^https?:$/.test(parsed.protocol)) {
    Object.assign(pingState, { last_at: now().toISOString(), ok: false, detail: 'HEALTHCHECK_PING_URL is not an http(s) URL' });
    return { pinged: false };
  }
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), LIMITS.PING_TIMEOUT_MS);
  try {
    const res = await fetchImpl(url, { method: 'GET', signal: ctl.signal });
    Object.assign(pingState, { last_at: now().toISOString(), ok: res.ok, detail: res.ok ? null : `answered ${res.status}` });
    if (!res.ok) console.warn(`[alerts] dead-man's switch ping answered ${res.status}`);
  } catch (err) {
    Object.assign(pingState, { last_at: now().toISOString(), ok: false, detail: err && err.name === 'AbortError' ? 'timed out' : 'could not connect' });
    console.warn(`[alerts] dead-man's switch ping failed: ${pingState.detail}`);
  } finally {
    clearTimeout(timer);
  }
  return { pinged: true, ok: pingState.ok };
}

// ── The cycle ───────────────────────────────────────────────────────────────────
async function available() {
  const { error } = await supabaseRaw.from('re_platform_alerts').select('id').limit(1);
  if (error && isMissingSchema(error)) return false;
  if (error) throw error;
  return true;
}

const quoteList = (keys) => `(${keys.map((k) => `"${String(k).replace(/"/g, '')}"`).join(',')})`;

async function runCycle({ now = Date.now(), send = sendMail, doPing = true, gatherImpl = gather } = {}) {
  const summary = { available: true, raised: 0, opened: 0, emailed: 0, resolved: 0, failed_checks: [], errors: [] };
  try {
    const data = await gatherImpl({ now });
    summary.failed_checks = data.failed;
    const { alerts, ran } = evaluate(data);
    summary.raised = alerts.length;

    if ((data.database && data.database.ok === false) || data.failed.includes('database')) {
      // The store itself is unreachable: tell the operator from memory, then stop.
      const db = alerts.find((a) => a.kind === 'database_health');
      if (db) summary.fallback_email = await fallbackEmail(db, { send, now });
      return summary;
    }
    try {
      if (!(await available())) return { ...summary, available: false };
    } catch (err) {
      summary.errors.push(`availability: ${safeCode(err)}`);
      return summary;
    }

    for (const a of alerts) {
      try {
        const { data: res, error } = await supabaseRaw.rpc('re_raise_alert', {
          p_key: a.key, p_kind: a.kind, p_severity: a.severity, p_scope: a.scope, p_title: a.title, p_detail: a.detail,
        });
        if (error) throw error;
        if (res && res.opened) {
          summary.opened += 1;
          const outcome = await emailAlert(res.id, a, { send });
          if (outcome === 'sent') summary.emailed += 1;
        }
      } catch (err) {
        summary.errors.push(`${a.key}: ${safeCode(err)}`);
      }
    }
    // Anything raised this cycle is no longer in the in-memory fallback list.
    for (const key of [...fallback.sent.keys()]) if (!alerts.some((a) => a.key === key)) fallback.sent.delete(key);

    const nowIso = new Date(now).toISOString();
    const firing = alerts.map((a) => a.key);
    if (ran.length) {
      let q = supabaseRaw.from('re_platform_alerts').update({ status: 'resolved', resolved_at: nowIso })
        .neq('status', 'resolved').eq('scope', 'database').in('kind', ran);
      if (firing.length) q = q.not('alert_key', 'in', quoteList(firing));
      const { data: gone, error } = await q.select('id');
      if (error) summary.errors.push(`resolve: ${safeCode(error)}`); else summary.resolved += (gone || []).length;
    }
    {
      let q = supabaseRaw.from('re_platform_alerts').update({ status: 'resolved', resolved_at: nowIso })
        .neq('status', 'resolved').eq('scope', 'instance').lt('last_seen_at', new Date(now - LIMITS.INSTANCE_QUIET_MS).toISOString());
      if (firing.length) q = q.not('alert_key', 'in', quoteList(firing));
      const { data: gone, error } = await q.select('id');
      if (error) summary.errors.push(`resolve: ${safeCode(error)}`); else summary.resolved += (gone || []).length;
    }
    // Refused origins (originGuard) are raised by requests, not by a check above: one resolves
    // after ORIGIN_QUIET_MS with no further refusal, or once this server allows the origin.
    {
      const originGuard = require('./originGuard');
      const resolveOrigins = async (narrow) => {
        const q = supabaseRaw.from('re_platform_alerts').update({ status: 'resolved', resolved_at: nowIso })
          .neq('status', 'resolved').eq('kind', 'origin_refused');
        const { data: gone, error } = await narrow(q).select('id');
        if (error) summary.errors.push(`resolve: ${safeCode(error)}`); else summary.resolved += (gone || []).length;
      };
      await resolveOrigins((q) => q.lt('last_seen_at', new Date(now - originGuard.LIMITS.ORIGIN_QUIET_MS).toISOString()));
      const allowed = originGuard.allowedAlertKeys();
      if (allowed.length) await resolveOrigins((q) => q.in('alert_key', allowed));
    }
    if (doPing && !summary.errors.length) await ping();
    return summary;
  } catch (err) {
    summary.errors.push(`cycle: ${safeCode(err)}`);
    console.warn('[alerts] the alert cycle failed:', err && err.message);
    return summary;
  }
}

// ── The digest ──────────────────────────────────────────────────────────────────
async function sendDigest({ now = Date.now(), send = sendMail } = {}) {
  try {
    if (!(await available())) return { available: false };
    const day = lagosDateOf(new Date(now));
    const { data: claim, error: claimErr } = await supabaseRaw.from('re_alert_deliveries')
      .insert({ kind: 'digest', digest_day: day }).select('id').single();
    if (claimErr) {
      if (claimErr.code === '23505') return { already: true, day };
      throw claimErr;
    }
    const since = new Date(now - 24 * HOUR_MS).toISOString();
    const [live, resolved] = await Promise.all([
      supabaseRaw.from('re_platform_alerts').select('severity, title, status, first_seen_at, occurrences, email_status')
        .neq('status', 'resolved').order('first_seen_at', { ascending: true }).limit(100),
      supabaseRaw.from('re_platform_alerts').select('severity, title, resolved_at, email_status')
        .eq('status', 'resolved').gte('resolved_at', since).order('resolved_at', { ascending: false }).limit(100),
    ]);
    if (live.error) throw live.error;
    if (resolved.error) throw resolved.error;
    const mail = digestEmail(day, live.data || [], resolved.data || []);
    const problem = emailProblem();
    let status = 'skipped';
    let err = problem;
    if (!problem) {
      const r = await send({ to: env.adminNotifyEmail, ...mail });
      status = r && r.status === 'sent' ? 'sent' : 'failed';
      err = status === 'sent' ? null : (r && r.reason) || 'not sent';
    }
    await supabaseRaw.from('re_alert_deliveries').update({ status, error: err ? short(err) : null }).eq('id', claim.id);
    await ping();
    return { day, status, open: (live.data || []).length, resolved: (resolved.data || []).length };
  } catch (err) {
    console.warn('[alerts] the daily digest failed:', err && err.message);
    return { error: safeCode(err) };
  }
}

function digestEmail(day, live, resolved) {
  const line = (a) => `- ${a.severity === 'critical' ? 'Critical' : 'Warning'}: ${a.title}`;
  const open = live.filter((a) => a.status === 'open');
  const acked = live.filter((a) => a.status === 'acknowledged');
  const notEmailed = [...live, ...resolved].filter((a) => ['capped', 'failed', 'skipped'].includes(a.email_status)).length;
  const parts = [`Archta platform alerts, ${day}.`, ''];
  if (!live.length && !resolved.length) parts.push('All clear: no alert is open, and none resolved in the last 24 hours.');
  if (open.length) parts.push(`Open (${open.length}):`, ...open.map((a) => `${line(a)} (since ${fmtLagos(a.first_seen_at)}, seen ${a.occurrences} times)`), '');
  if (acked.length) parts.push(`Acknowledged, not yet resolved (${acked.length}):`, ...acked.map((a) => `${line(a)} (since ${fmtLagos(a.first_seen_at)})`), '');
  if (resolved.length) parts.push(`Resolved in the last 24 hours (${resolved.length}):`, ...resolved.map((a) => `${line(a)} (resolved ${fmtLagos(a.resolved_at)})`), '');
  if (notEmailed) parts.push(`${plural(notEmailed, 'alert was', 'alerts were')} not emailed individually (hourly cap, or email failing).`, '');
  parts.push('Details are in the admin dashboard, Health, Alerts.');
  return { subject: `[Archta alerts] Daily digest ${day}: ${open.length} open, ${acked.length} acknowledged, ${resolved.length} resolved`, text: parts.join('\n') };
}

// ── Admin: list and acknowledge ──────────────────────────────────────────────────
const ALERT_COLUMNS = 'id, alert_key, kind, severity, scope, title, detail, status, first_seen_at, last_seen_at, occurrences, acknowledged_at, acknowledged_by, resolved_at, email_status, email_error, emailed_at';

async function list({ now = Date.now() } = {}) {
  const base = {
    email: { configured: !emailProblem(), problem: emailProblem() },
    ping: { ...pingState, configured: Boolean(env.alerts.pingUrl) },
    // `enabled` keeps its old meaning (the switch is not on); `jobs` is the fact: running / off / not_started
    // and the schedules actually registered in this process.
    cron: { enabled: !env.cron.disabled, schedule: env.cron.alertsSchedule, digest: env.cron.alertsDigestSchedule, jobs: jobsState.snapshot() },
    limits: { emails_per_hour: env.alerts.emailsPerHour, db_limit_mb: env.alerts.dbLimitMb, storage_limit_mb: env.alerts.storageLimitMb },
  };
  const since = new Date(now - 24 * HOUR_MS).toISOString();
  const [live, resolved, undelivered, digest] = await Promise.all([
    supabaseRaw.from('re_platform_alerts').select(ALERT_COLUMNS).neq('status', 'resolved').order('last_seen_at', { ascending: false }).limit(200),
    supabaseRaw.from('re_platform_alerts').select(ALERT_COLUMNS).eq('status', 'resolved').gte('resolved_at', since).order('resolved_at', { ascending: false }).limit(50),
    supabaseRaw.from('re_platform_alerts').select('id', { count: 'exact' }).gte('first_seen_at', since).in('email_status', ['failed', 'skipped', 'capped']).limit(1),
    supabaseRaw.from('re_alert_deliveries').select('digest_day, status, created_at').eq('kind', 'digest').order('created_at', { ascending: false }).limit(1),
  ]);
  for (const r of [live, resolved, undelivered, digest]) {
    if (r.error && isMissingSchema(r.error)) return { available: false, open: [], resolved: [], ...base };
    if (r.error) throw r.error;
  }
  const rank = (a) => (a.severity === 'critical' ? 0 : 1) * 2 + (a.status === 'open' ? 0 : 1);
  const open = (live.data || []).slice().sort((a, b) => rank(a) - rank(b));
  return {
    available: true,
    open,
    resolved: resolved.data || [],
    counts: { open: open.filter((a) => a.status === 'open').length, acknowledged: open.filter((a) => a.status === 'acknowledged').length },
    ...base,
    email: { ...base.email, undelivered_24h: undelivered.count || 0 },
    last_digest: (digest.data && digest.data[0]) || null,
  };
}

const httpError = (statusCode, message, code) => Object.assign(new Error(message), { statusCode, ...(code ? { code } : {}) });

async function acknowledge({ id, actor = null }) {
  if (!/^[0-9a-f-]{36}$/i.test(String(id || ''))) throw httpError(400, 'Not an alert id.');
  const who = actor ? String(actor).trim().slice(0, 60) || null : null;
  const { data, error } = await supabaseRaw.from('re_platform_alerts')
    .update({ status: 'acknowledged', acknowledged_at: new Date().toISOString(), acknowledged_by: who })
    .eq('id', id).eq('status', 'open').select('id, title, alert_key');
  if (error && isMissingSchema(error)) {
    // publicMessage: a 5xx's message is otherwise replaced for the caller (errorHandler.js).
    const msg = 'Alerts are not set up on this database yet: apply migrations/135_platform_alerts.sql.';
    throw Object.assign(httpError(503, msg, 'ALERTS_NOT_SET_UP'), { publicMessage: msg });
  }
  if (error) throw error;
  if (!data || !data.length) {
    const { data: row, error: readErr } = await supabaseRaw.from('re_platform_alerts').select('status').eq('id', id).maybeSingle();
    if (readErr) throw readErr;
    if (!row) throw httpError(404, 'No such alert.');
    throw httpError(409, row.status === 'resolved' ? 'This alert has already resolved.' : 'This alert is already acknowledged.', 'ALERT_NOT_OPEN');
  }
  await require('./adminService').logAdminAction({
    action: 'alert.acknowledged',
    summary: `Alert acknowledged${who ? ` by ${who}` : ''}: ${data[0].title}`.slice(0, 300),
    metadata: { alert_id: id, alert_key: data[0].alert_key },
  });
  return { id, status: 'acknowledged' };
}

// One row per process start (server.js). Never blocks the boot, never throws.
async function recordStart() {
  try {
    let version = null;
    try { version = String(require('../../package.json').version || '').slice(0, 60) || null; } catch { version = null; }
    const { error } = await supabaseRaw.from('re_process_starts').insert({ instance_id: INSTANCE_ID, version });
    if (error && !isMissingSchema(error)) console.warn('[alerts] could not record this process start:', safeCode(error));
  } catch (err) {
    console.warn('[alerts] could not record this process start:', err && err.message);
  }
}

module.exports = {
  LIMITS, JOB_LABELS, INSTANCE_ID,
  windowFor, scheduledJobs, gather, evaluate, emailProblem, alertEmail, digestEmail,
  runCycle, sendDigest, list, acknowledge, recordStart, ping, isMissingSchema, raiseNow,
  _pingState: pingState, _fallback: fallback,
};
