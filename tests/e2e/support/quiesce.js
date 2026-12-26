'use strict';

// quiesce.js — wait until the server under test has nothing left in flight, then let the harness delete.
//
// A teardown used to run the moment the browser closed or a step failed. The server could still be
// finishing a receipt PDF (it carries on after the request's 15 s cutoff) and then wrote a project
// event, a portal notification and a push notification pointing at a workspace the harness had just
// deleted: four foreign-key refusals in staging's log on 20 Dec 2026. The data was never wrong (the
// database refused each write); the noise was real and the cause was ordering in the harness.
//
// Asks GET /api/admin/background (counts only) until requests and background work are both zero for
// `quietPolls` polls in a row. Never throws, never waits forever: a teardown must always go on to
// delete the accounts. Says what it saw, so a late write after a "quiet" answer can be told apart from
// one the harness could not wait out.

const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

async function quiesce({ base, adminSecret, timeoutMs = 90_000, pollMs = 500, quietPolls = 2, fetchImpl = fetch, sleep = sleepMs, log = console.log, now = Date.now } = {}) {
  const started = now();
  let quiet = 0;
  let last = null;
  while (now() - started <= timeoutMs) {
    let res;
    try {
      res = await fetchImpl(`${base}/api/admin/background`, { headers: { Authorization: `Bearer ${adminSecret}` } });
    } catch (e) {
      log(`  · quiesce: the server did not answer (${e.message}); going on with teardown`);
      return { ok: false, waitedMs: now() - started, last, error: e.message };
    }
    if (res.status === 404) {
      log('  · quiesce: this server has no /api/admin/background; going on with teardown');
      return { ok: false, waitedMs: now() - started, last, error: 'not available' };
    }
    if (res.status !== 200) {
      log(`  · quiesce: HTTP ${res.status}; going on with teardown`);
      return { ok: false, waitedMs: now() - started, last, error: `HTTP ${res.status}` };
    }
    last = await res.json().catch(() => null);
    if (last && last.requests_in_flight === 0 && last.background_tasks === 0) {
      quiet += 1;
      if (quiet >= quietPolls) {
        const waitedMs = now() - started;
        if (waitedMs > 1500) log(`  · quiesce: the server was busy for ${waitedMs} ms; nothing in flight now`);
        return { ok: true, waitedMs, last };
      }
    } else {
      quiet = 0;
    }
    await sleep(pollMs);
  }
  const waitedMs = now() - started;
  log(`  · quiesce: still busy after ${waitedMs} ms (${JSON.stringify(last)}); going on with teardown — a late write may follow`);
  return { ok: false, waitedMs, last, error: 'timeout' };
}

module.exports = { quiesce };
