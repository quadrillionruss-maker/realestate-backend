// requestStats.js — how many responses this process sent, and how many were 5xx, over the
// last WINDOW_MINUTES (audit Phase 3, Batch I: the server_errors alert).
//
// The error feed (re_client_errors) cannot answer "what share of requests failed": it is
// deduped and capped on purpose, so a burst is one row. This counts every response, in one
// bucket per minute, in memory. Per instance: each instance of a multi-instance deploy counts
// its own traffic (the alert says so). Nothing about a request is kept but its status class.

const WINDOW_MINUTES = 15;
const MINUTE_MS = 60 * 1000;

function createRequestStats({ windowMinutes = WINDOW_MINUTES } = {}) {
  // minute (epoch minutes) -> { total, s5xx }
  const buckets = new Map();
  const prune = (nowMinute) => {
    for (const m of buckets.keys()) if (m <= nowMinute - windowMinutes) buckets.delete(m);
  };
  return {
    record(status, now = Date.now()) {
      const minute = Math.floor(now / MINUTE_MS);
      prune(minute);
      const b = buckets.get(minute) || { total: 0, s5xx: 0 };
      b.total += 1;
      if (Number(status) >= 500) b.s5xx += 1;
      buckets.set(minute, b);
    },
    snapshot(now = Date.now()) {
      const minute = Math.floor(now / MINUTE_MS);
      prune(minute);
      let total = 0;
      let s5xx = 0;
      for (const b of buckets.values()) { total += b.total; s5xx += b.s5xx; }
      return { total, s5xx, window_minutes: windowMinutes };
    },
    reset() { buckets.clear(); },
  };
}

const requestStats = createRequestStats();

// Express middleware: counts each response once it is sent.
function countResponses(req, res, next) {
  res.on('finish', () => {
    try { requestStats.record(res.statusCode); } catch { /* counting must never break a response */ }
  });
  next();
}

module.exports = { createRequestStats, requestStats, countResponses, WINDOW_MINUTES };
