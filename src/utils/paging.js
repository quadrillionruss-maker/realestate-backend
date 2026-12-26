// src/utils/paging.js — read EVERY row a query matches, for the exports and the
// workspace backup (audit C1-H3).
//
// PostgREST answers at most "Max rows" per request (1,000 on a default Supabase
// project) and says nothing when it stops there, so an export read in one request
// is a file that looks complete and is not. This reads in pages:
//
//   - by primary key (keyset: `id > last`, ordered by id), not by offset, so a row
//     added or soft-deleted while the export runs cannot shift a page boundary and
//     repeat or drop another row;
//   - until a page comes back EMPTY, not merely short, so a project whose "Max
//     rows" is set below the page size is still read in full (one extra request at
//     the end is the price);
//   - and past `maxRows` it refuses with a 413 instead of returning what it has: a
//     file that quietly ends is exactly the bug this exists to remove.
//
// `build` returns a fresh, filtered query each call (the select must include the
// key). Callers that want another order sort the rows afterwards (orderRows below).

const EXPORT_ROW_LIMIT = 100000;
const PAGE_SIZE = 1000;

function tooManyRows(maxRows) {
  return Object.assign(
    new Error(`This export has more than ${maxRows.toLocaleString('en-NG')} rows, more than one file can safely hold. Contact support for a full copy.`),
    { statusCode: 413, code: 'EXPORT_TOO_LARGE' }
  );
}

const keyAfter = (a, b) => (typeof a === 'number' && typeof b === 'number' ? a > b : String(a) > String(b));

// One page at a time, for a caller that writes rows out as they arrive (the backup).
async function* pagesByKey(build, { pageSize = PAGE_SIZE, key = 'id' } = {}) {
  let after = null;
  for (;;) {
    let query = build().order(key, { ascending: true }).limit(pageSize);
    if (after !== null) query = query.gt(key, after);
    const { data, error } = await query;
    if (error) throw error;
    if (!data || data.length === 0) return;
    const last = data[data.length - 1][key];
    if (last === undefined || last === null) throw new Error(`paging: the rows carry no "${key}" (select it)`);
    // A key that does not move forward would loop for ever on the same page.
    if (after !== null && !keyAfter(last, after)) throw new Error(`paging: "${key}" did not advance`);
    yield data;
    after = last;
  }
}

async function readAllRows(build, { maxRows = EXPORT_ROW_LIMIT, ...opts } = {}) {
  const rows = [];
  for await (const page of pagesByKey(build, opts)) {
    for (const row of page) rows.push(row);
    if (rows.length > maxRows) throw tooManyRows(maxRows);
  }
  return rows;
}

// Back into the order the export used to ask the database for. Nulls go where
// Postgres puts them by default: last ascending, first descending. Text compares
// as a reader expects ("adaeze" next to "Adaeze"), dates as their ISO strings.
const collator = new Intl.Collator('en', { sensitivity: 'base', numeric: true });

function orderRows(rows, pick, { ascending = true } = {}) {
  const get = typeof pick === 'function' ? pick : (row) => row[pick];
  const dir = ascending ? 1 : -1;
  return rows.slice().sort((a, b) => {
    const x = get(a); const y = get(b);
    const xNull = x === null || x === undefined; const yNull = y === null || y === undefined;
    if (xNull || yNull) {
      if (xNull && yNull) return 0;
      return (xNull ? 1 : -1) * dir;
    }
    if (typeof x === 'number' && typeof y === 'number') return (x - y) * dir;
    return collator.compare(String(x), String(y)) * dir;
  });
}

module.exports = { readAllRows, pagesByKey, orderRows, EXPORT_ROW_LIMIT, PAGE_SIZE };
