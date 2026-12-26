// pagedFetch.js — no read is ever cut short without saying so.
//
// PostgREST answers at most "Max rows" per request (1,000 on this project, staging and
// production alike) and says nothing when it stops there. A read that is then summed,
// counted, ranked or exported is simply wrong. This wraps the fetch the database client
// uses, so EVERY read through it that states no bound of its own is read in full:
//
//   - only a GET on /rest/v1/<table> with no `limit`/`offset`/Range and not a
//     single-object request. A query that asks for N rows still gets N (and an N above
//     "Max rows" is paged up to N);
//   - a first answer shorter than PAGE is complete: one request, exactly as before;
//   - a full first answer is read again from the start in pages ordered by the caller's
//     order with `id` added as the tie-breaker, so no row is repeated or dropped at a
//     page boundary;
//   - any page that fails fails the whole read; past MAX_ROWS the read is refused.
//
// The three read-only SQL functions that return one row per workspace are paged the same way.

const PAGE = 1000;
const MAX_ROWS = 500000;
const PAGED_RPCS = new Set(['distinct_reservation_org_ids', 'distinct_action_outcome_org_ids', 'admin_workspace_counts']);

const headerOf = (init, name) => {
  const h = init?.headers;
  if (!h) return null;
  return typeof h.get === 'function' ? h.get(name) : (h[name] ?? h[name.toLowerCase()] ?? null);
};

function classify(url, init) {
  const method = String(init?.method || 'GET').toUpperCase();
  const at = url.pathname.indexOf('/rest/v1/');
  if (at === -1) return null;
  const resource = url.pathname.slice(at + 9);
  if (resource.startsWith('rpc/')) return PAGED_RPCS.has(resource.slice(4)) ? { rpc: true } : null;
  if (method !== 'GET') return null;
  if (url.searchParams.has('offset') || headerOf(init, 'Range')) return null;
  if (String(headerOf(init, 'Accept') || '').includes('vnd.pgrst.object')) return null;
  const limit = url.searchParams.get('limit');
  if (limit !== null && Number(limit) <= PAGE) return null;
  return { rpc: false, wanted: limit === null ? null : Number(limit) };
}

function withTieBreaker(url) {
  const order = url.searchParams.get('order');
  if (!order) url.searchParams.set('order', 'id.asc');
  else if (!order.split(',').some((part) => part === 'id' || part.startsWith('id.'))) url.searchParams.set('order', `${order},id.asc`);
}

const jsonResponse = (body, from) => {
  const headers = new Headers(from.headers);
  headers.delete('content-length');
  headers.delete('content-encoding');
  return new Response(JSON.stringify(body), { status: from.status, statusText: from.statusText, headers });
};

function pagedFetch(baseFetch, { pageSize = PAGE, maxRows = MAX_ROWS } = {}) {
  return async function fetchAll(input, init) {
    const first = await baseFetch(input, init);
    if (!first.ok) return first;
    let url;
    try { url = new URL(typeof input === 'string' ? input : input.url || String(input)); } catch { return first; }
    const kind = classify(url, init);
    if (!kind) return first;

    const head = await first.clone().json().catch(() => null);
    if (!Array.isArray(head) || head.length < pageSize) return first;

    const wanted = kind.wanted ?? Infinity;
    const page = async (offset, ordered) => {
      const next = new URL(url);
      if (ordered) withTieBreaker(next);
      next.searchParams.set('limit', String(Math.min(pageSize, wanted - offset)));
      next.searchParams.set('offset', String(offset));
      return baseFetch(next.toString(), init);
    };

    // A table or function result with no `id` column cannot take the tie-breaker.
    let ordered = !kind.rpc;
    let response = await page(0, ordered);
    if (!response.ok && ordered) { ordered = false; response = await page(0, false); }
    const rows = [];
    for (;;) {
      if (!response.ok) return response;
      const chunk = await response.json();
      rows.push(...chunk);
      if (rows.length > maxRows) {
        return new Response(JSON.stringify({ code: 'ROW_LIMIT', message: `this read matches more than ${maxRows} rows` }),
          { status: 413, headers: { 'Content-Type': 'application/json' } });
      }
      if (chunk.length < pageSize || rows.length >= wanted) break;
      response = await page(rows.length, ordered);
    }
    return jsonResponse(rows, first);
  };
}

module.exports = { pagedFetch, PAGE, MAX_ROWS, PAGED_RPCS };
