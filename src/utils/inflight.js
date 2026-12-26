'use strict';

// inflight.js — what this process is still doing: requests being answered, and background work that
// outlives its request (the receipt PDF render that carries on after the 15 s cutoff, its retries).
//
// It exists for one reader: a test that is about to delete a workspace. Best-effort background work
// writes rows that point at the workspace (a project timeline event, a buyer's portal notification, a
// push notification, a forecast snapshot); deleted from under it, each write is refused by its foreign
// key — correctly, and logged by Postgres as an ERROR — and four of those were among the ~1,000 rows
// in staging's 20 Dec 2026 log (re_project_events, re_portal_notifications, re_push_notifications,
// re_forecast_snapshots). Nothing was lost (every writer swallows the refusal), but the noise hid the
// real errors. The harness now asks GET /api/admin/background and waits for zero before it deletes.
//
// Counts only: no ids, no names, nothing about a buyer. In memory, per process.

const tasks = new Set();
let requests = 0;

// Counts every request except the ones that would count themselves: /health and /api/admin.
function requestCounter() {
  return function countRequests(req, res, next) {
    const p = req.path || '';
    if (p === '/health' || p === '/api/admin' || p.startsWith('/api/admin/')) return next();
    requests += 1;
    let counted = true;
    const done = () => { if (counted) { counted = false; requests -= 1; } };
    res.on('finish', done);
    res.on('close', done);
    return next();
  };
}

// Marks a promise as background work until it settles. Returns the same promise, unchanged, and
// never makes it reject or resolve differently.
function track(promise, label = 'task') {
  const entry = { label };
  tasks.add(entry);
  const release = () => { tasks.delete(entry); };
  Promise.resolve(promise).then(release, release);
  return promise;
}

function snapshot() {
  const by_label = {};
  for (const t of tasks) by_label[t.label] = (by_label[t.label] || 0) + 1;
  return { requests_in_flight: requests, background_tasks: tasks.size, by_label };
}

module.exports = { requestCounter, track, snapshot };
