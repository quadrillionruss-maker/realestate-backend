// tablesort.js — the order of a column, read from the text the cell already shows.
//
// Every list screen draws its figures through the same formatters (naira, fmtDate, "91 days"),
// so sorting reads those back rather than asking each screen to carry a second copy of the value.
// A cell that needs something else sets data-sort="…" on its <td>.
//
// An empty cell ("—", "Hidden", blank) sorts LAST in both directions: "no next due date" is not
// the earliest date and not the latest one.
//
// Works as a browser script and as a Node module, like phone.js. Nothing here touches the DOM.
(function (root) {
  var MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
  var SCALE = { k: 1e3, m: 1e6, b: 1e9 };

  function sortKey(text) {
    var s = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
    if (!s || /^[—–-]+$/.test(s) || /^(hidden|date unknown|not set|not available)$/i.test(s)) return null;

    var m = /^(-)?\s*₦\s?([\d,]+(?:\.\d+)?)\s?([kmb])?(?![a-z])/i.exec(s);
    if (m) {
      var amount = Number(m[2].replace(/,/g, '')) * (m[3] ? SCALE[m[3].toLowerCase()] : 1);
      return m[1] ? -amount : amount;
    }

    // "27 Dec 2026" (and "Sept", which some engines print).
    m = /^(\d{1,2}) (jan|feb|mar|apr|may|jun|jul|aug|sep)[a-z]*\.? (\d{4})|^(\d{1,2}) (oct|nov|dec)[a-z]*\.? (\d{4})/i.exec(s);
    if (m) {
      return Date.UTC(Number(m[3] || m[6]), MONTHS[(m[2] || m[5]).toLowerCase()], Number(m[1] || m[4]));
    }

    // A figure that is the whole cell, or is followed by a unit: "91 days", "62%", "3 of 5".
    m = /^(-?\d[\d,]*(?:\.\d+)?)(?=$|\s*%|\s*days?\b|\s+of\b)/i.exec(s);
    if (m) return Number(m[1].replace(/,/g, ''));

    return s;
  }

  function compare(a, b, direction) {
    if (a === null || b === null) return (a === null ? 1 : 0) - (b === null ? 1 : 0);
    var result = typeof a === 'number' && typeof b === 'number'
      ? a - b
      : String(a).localeCompare(String(b), 'en', { numeric: true, sensitivity: 'base' });
    return direction === 'descending' ? -result : result;
  }

  // The new order of a column as a list of the old positions. Equal values keep the order the
  // server sent them in.
  function order(texts, direction) {
    var keys = texts.map(sortKey);
    return keys.map(function (_, i) { return i; }).sort(function (x, y) {
      return compare(keys[x], keys[y], direction) || x - y;
    });
  }

  var api = { sortKey: sortKey, compare: compare, order: order };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.TableSort = api;
})(typeof window !== 'undefined' ? window : this);
