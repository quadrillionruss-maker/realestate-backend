// jobsState.js — are the scheduled jobs actually registered in THIS process?
//
// Why (cleanup items 9 and 10, after the 2026-12-20 cron incident). Admin → Health and the
// platform alerts used to describe the jobs from the RE_DISABLE_CRON flag alone: "enabled"
// meant "the switch is not on", not "node-cron has schedules in this process". Since jobs start
// only when server.js is the entry point (jobs/daily.js start()), a host that wraps server.js
// (requires it from its own file) boots a perfectly healthy API with NO jobs, and the flag says
// everything is fine. This module keeps the fact itself:
//
//   running      schedules are registered in this process (the list is the registered one)
//   off          RE_DISABLE_CRON is set: nothing registered, on purpose
//   not_started  nothing registered and nobody asked it not to: start() was never called, for
//                the reason recorded (server.js was required, not run), or for none
//
// It starts nothing and decides nothing: jobs/daily.js start() records what it registered, and
// server.js records why it did not call start() when it did not. No timers, no I/O at require.

const state = { registered: [], note: null };

const OFF = /^(true|1|yes|on)$/i;   // the same spellings jobGuard.flagOn reads; duplicated so this file stays free of imports

const TIMEZONE = 'Africa/Lagos';

// `schedules`: [{ key, job, expression, label, options }] from jobs/daily.js buildSchedule().
function recordRegistered(schedules) {
  state.registered = (schedules || []).map((s) => ({
    key: s.key,
    job: s.job || null,
    label: s.label,
    expression: s.expression,
    timezone: (s.options && s.options.timezone) || TIMEZONE,
    no_overlap: Boolean(s.options && s.options.noOverlap),
  }));
  state.note = null;
}

// Logged once, loudly: nothing else in the boot output says that no schedule exists.
function recordNotStarted(reason, { log = console.log } = {}) {
  state.note = { reason: String(reason) };
  log(`[re-daily] scheduled jobs were not started: ${reason}`);
}

// disableFlag: the raw RE_DISABLE_CRON value; read from the environment at the moment of asking
// when the caller does not pass one.
function snapshot({ disableFlag = process.env.RE_DISABLE_CRON } = {}) {
  const schedules = state.registered.map((s) => ({ ...s }));
  if (schedules.length) {
    return { status: 'running', label: 'running', reason: null, schedules };
  }
  if (OFF.test(String(disableFlag === undefined || disableFlag === null ? '' : disableFlag).trim())) {
    return { status: 'off', label: 'off (RE_DISABLE_CRON)', reason: 'RE_DISABLE_CRON is set, so no schedule is registered in this process.', schedules };
  }
  return {
    status: 'not_started',
    label: 'not started',
    reason: state.note ? state.note.reason
      : 'No schedule is registered in this process: start() was not called (scheduled jobs start only when server.js is run as the entry point).',
    schedules,
  };
}

function reset() { state.registered = []; state.note = null; }

module.exports = { recordRegistered, recordNotStarted, snapshot, reset };
