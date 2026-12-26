// fakeStore.js — a tiny in-memory Supabase for the tests that need real filters.
//
// Shared by logic.test.js and amounts.test.js: one fake, not two that drift. Installed on
// supabaseRaw.from (supabaseAdmin delegates to it) for the duration of one test.

// ── Soft delete / restore — unit conflicts (RESTORE-BUYER, F-014) ────────
// softDelete.js is multi-step, multi-table logic, so the fixed-result
// fakeQuery above cannot exercise it. This is a tiny in-memory table store
// whose query builder actually evaluates the filters softDelete.js uses
// (eq/neq/is/not-is/in/limit, update, insert), installed on supabaseRaw.from
// for the duration of one test. Any table not seeded is simply empty.
//
// `uniques` (optional) mirrors a partial unique index: { table: [[col, …]] },
// enforced among live rows (deleted_at null) whose key columns are all
// non-null — the shape of every unique index this schema uses. A violation
// returns the same { code: '23505', message, details } PostgREST does.
function fakeSupabaseStore(tables, uniques = {}) {
  const rowsOf = (table) => (tables[table] = tables[table] || []);
  // A dotted column ('re_reservations.sales_rep_id') is PostgREST's filter on
  // an embedded resource; here it follows the same path into the seeded row.
  const val = (row, col) => {
    const v = col.includes('.') ? col.split('.').reduce((o, k) => (o == null ? undefined : o[k]), row) : row[col];
    return v === undefined ? null : v;
  };
  let nextId = 1;
  return function from(table) {
    const filters = [];
    let patch = null;
    let removing = false;
    let insertRows = null;
    let limitN = null;
    let rangeN = null;
    let orderBy = null;
    const run = () => {
      if (insertRows) {
        const created = insertRows.map((r) => ({ id: r.id || `fake-${table}-${nextId++}`, deleted_at: null, ...r }));
        for (const row of created) {
          for (const cols of uniques[table] || []) {
            if (cols.some((c) => val(row, c) === null)) continue;
            const clash = rowsOf(table).find((other) => val(other, 'deleted_at') === null
              && cols.every((c) => val(other, c) === val(row, c)));
            if (clash) {
              return {
                data: null,
                error: {
                  code: '23505',
                  message: `duplicate key value violates unique constraint "uniq_${table}_${cols.join('_')}"`,
                  details: `Key (${cols.join(', ')})=(${cols.map((c) => row[c]).join(', ')}) already exists.`,
                  hint: null,
                },
              };
            }
          }
        }
        rowsOf(table).push(...created);
        return { data: created.map((r) => ({ ...r })), error: null };
      }
      let rows = rowsOf(table).filter((row) => filters.every((f) => f(row)));
      if (patch) rows.forEach((row) => Object.assign(row, patch));
      if (removing) { const gone = new Set(rows); const all = rowsOf(table); for (let i = all.length - 1; i >= 0; i--) if (gone.has(all[i])) all.splice(i, 1); }
      // Only when a test asked for an order: most callers never do, and the
      // seeded array order is what their assertions were written against.
      if (orderBy) {
        const [col, asc] = orderBy;
        rows = rows.slice().sort((a, b) => (val(a, col) < val(b, col) ? -1 : val(a, col) > val(b, col) ? 1 : 0) * (asc ? 1 : -1));
      }
      if (rangeN) rows = rows.slice(rangeN[0], rangeN[1] + 1);
      if (limitN != null) rows = rows.slice(0, limitN);
      return { data: rows.map((row) => ({ ...row })), error: null };
    };
    const b = {
      select: () => b,
      update: (p) => { patch = p; return b; },
      delete: () => { removing = true; return b; },
      insert: (r) => { insertRows = Array.isArray(r) ? r : [r]; return b; },
      // PostgREST upsert on a conflict column: update the row that has it, else insert.
      upsert: (r, opts) => {
        const row = Array.isArray(r) ? r[0] : r;
        const key = (opts && opts.onConflict) || 'id';
        const existing = rowsOf(table).find((x) => val(x, key) === val(row, key));
        if (existing) { patch = row; filters.push((x) => x === existing); } else { insertRows = [row]; }
        return b;
      },
      eq: (c, v) => { filters.push((row) => val(row, c) === v); return b; },
      neq: (c, v) => { filters.push((row) => val(row, c) !== v); return b; },
      is: (c, v) => { filters.push((row) => val(row, c) === v); return b; },
      not: (c, op, v) => { filters.push((row) => val(row, c) !== v); return b; },
      in: (c, vs) => { filters.push((row) => vs.includes(val(row, c))); return b; },
      gte: (c, v) => { filters.push((row) => val(row, c) !== null && val(row, c) >= v); return b; },
      lte: (c, v) => { filters.push((row) => val(row, c) !== null && val(row, c) <= v); return b; },
      lt: (c, v) => { filters.push((row) => val(row, c) !== null && val(row, c) < v); return b; },
      gt: (c, v) => { filters.push((row) => val(row, c) !== null && String(val(row, c)) > String(v)); return b; },
      limit: (n) => { limitN = n; return b; },
      range: (from, to) => { rangeN = [from, to]; return b; },
      // Ascending order is honoured for 'id' only: that is the key utils/paging.js
      // pages by (order id, limit, gt last id). Every other ascending order keeps
      // the seeded order, which older assertions were written against.
      order: (col, opts) => {
        if (opts && opts.ascending === false) orderBy = [col, false];
        else if (col === 'id') orderBy = [col, true];
        return b;
      },
      maybeSingle: async () => { const r = run(); return r.error ? r : { data: r.data[0] || null, error: null }; },
      single: async () => { const r = run(); return r.error ? r : { data: r.data[0] || null, error: null }; },
      then: (resolve, reject) => Promise.resolve().then(run).then(resolve, reject),
    };
    return b;
  };
}

async function withFakeStore(tables, fn, uniques) {
  const { supabaseRaw } = require('../../middleware/orgContext');
  const original = supabaseRaw.from;
  supabaseRaw.from = fakeSupabaseStore(tables, uniques);
  try { return await fn(); } finally { supabaseRaw.from = original; }
}

module.exports = { fakeSupabaseStore, withFakeStore };
