/* config.js — where the browser app looks for its API.
 *
 * ── THE BUG THIS FILE EXISTS TO FIX ──────────────────────────────────────
 * realestate.js reads `window.__API_BASE__ || 'http://localhost:4000/api'`.
 * Nothing ever set that global, so every deployed copy of this app called
 * http://localhost:4000 — i.e. the laptop of whoever had the page open. It
 * worked for exactly one person, on one machine, with the server running,
 * and failed instantly for everybody else with "Could not reach the API".
 *
 * ── WHY A FILE AND NOT AN INLINE <script> ────────────────────────────────
 * The API can serve this app itself (server.js, express.static), and it
 * sends a Content-Security-Policy without 'unsafe-inline'. An inline script
 * block in index.html would be silently blocked there and the page would
 * break in precisely the confusing way this file is meant to prevent.
 *
 * ── CHANGING IT ──────────────────────────────────────────────────────────
 * Edit PRODUCTION_API below. Nothing else in the app hardcodes a host.
 * Localhost talks to the server that served the page (same origin), so
 * `npm start` and a staging server both work without editing anything. It
 * never defaults to a fixed localhost:4000 — see "LOCALHOST ON ANY OTHER PORT".
 *
 * Two OTHER files hardcode a deployment host too, independently, because
 * there is no build step shared across these three deploy targets. Moving
 * either the API or the frontend to a new domain means updating all three,
 * by hand, or something breaks silently (a blocked fetch reads as "the app
 * is broken" with nothing useful in the Network tab):
 *   1. PRODUCTION_API here — which API host the browser calls
 *   2. server.js's PRODUCTION_ORIGINS — which frontend origin the API's CORS
 *      config accepts (the reverse direction of this file)
 *   3. vercel.json's Content-Security-Policy connect-src, in this same
 *      folder — which hosts the browser is even allowed to call. JSON has no
 *      comment syntax, which is why this note lives here instead of there.
 */
(function () {
  'use strict';

  var PRODUCTION_API = 'https://realestate-backend-e55w.onrender.com/api';

  var host = window.location.hostname;
  var isLocal = host === 'localhost' || host === '127.0.0.1' || host === '' || host === '[::1]';

  // Served by the API itself (same origin): use a relative path, so the app
  // works on any host and port without this file knowing which.
  var sameOrigin = window.location.port === '4000' || Boolean(window.__SAME_ORIGIN_API__);

  // ── LOCALHOST ON ANY OTHER PORT ────────────────────────────────────────
  // This used to send every localhost page that was not on :4000 to
  // http://localhost:4000/api — the everyday dev server, whose .env points at
  // the PRODUCTION database. A staging server on :4001, a second checkout, a
  // port picked by a tool: each silently wrote to real customers' data while
  // looking like a test. A local page now talks to the server that served it
  // (same origin, '/api'). If that is not an API server the calls fail
  // loudly (404), which is the correct failure — nothing is guessed, and
  // nothing reaches production. `npm start` (:4000) and a staging server both
  // serve this app themselves, so both work unchanged.
  if (isLocal && !sameOrigin && typeof console !== 'undefined' && console.warn) {
    console.warn('[archta] This page is on a local port other than 4000: API calls go to this same origin (/api), never to a fixed port.');
  }

  window.__API_BASE__ = (sameOrigin || isLocal) ? '/api' : PRODUCTION_API;
})();
