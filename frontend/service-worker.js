/* service-worker.js — offline-first mode for a Sales Executive, SECTION 14.
 *
 * Not unit-tested (see src/test/logic.test.js's own comment on this file):
 * a ServiceWorkerGlobalScope, the Cache API and the fetch-event lifecycle
 * don't exist in Node, and there is no browser test harness in this project
 * to run one in. The QUEUE this offline mode writes into for a rep's own
 * new-buyer/new-reservation/log-activity submissions lives in
 * offline-queue.js instead, specifically because its logic (queue-entry
 * shape, sync order, status summary) is pure enough to test there.
 *
 * Registered from index.html, scoped to the whole app.
 *
 * TWO CACHES, TWO STRATEGIES:
 *   - App shell (HTML/CSS/JS): cache-first. This is the same three files on
 *     every visit; serving them from the cache instead of the network is a
 *     speed win even on a good connection, and the only way the app boots
 *     at all with no signal.
 *   - A rep's own data (their buyers, their reservations, the unit list for
 *     projects they work on): network-first, falling back to the cache when
 *     the network fails. Correctness matters more than speed for this one —
 *     a stale buyer list is fine to fall back to, but should never be
 *     preferred over a fresh one just because the cache is faster.
 *
 * Every other request (payments, settings, anything not explicitly listed
 * below) passes straight through with no caching at all — offline mode is
 * for VIEWING a rep's own book and QUEUEING three specific writes, not a
 * general-purpose offline replica of the whole product.
 *
 * WHOSE DATA (audit C3-M1). The cache belongs to the device and the browser,
 * not to the person, and it used to be keyed by URL alone for every role: on a
 * shared office laptop, whoever signed in next and went offline was shown the
 * previous person's buyer list. Now:
 *   - the page tells this worker who is signed in (user, workspace, role) on
 *     every sign-in and workspace switch, and that it signed out; the worker
 *     keeps it in SESSION_CACHE so it survives the worker being stopped;
 *   - data is cached and served ONLY for a Sales Executive, under a key that
 *     names the user and the workspace, and only when the request's own token
 *     names that same user — anything else passes straight to the network;
 *   - sign-out, or a session that is not a rep, deletes the data cache;
 *   - DATA_CACHE moved to v2, so the old unkeyed cache is deleted on the next
 *     load for every role.
 */

// Bump whenever application JavaScript/CSS changes. The shell is deliberately
// cache-first for offline use, so leaving this version unchanged can keep an
// older click handler in front of a deployed fix indefinitely.
var SHELL_CACHE = 'archta-shell-v50';
var DATA_CACHE = 'archta-data-v2';
var SESSION_CACHE = 'archta-session-v1';
var SESSION_KEY = './__archta_session__';
var CACHE_TTL_MS = 24 * 60 * 60 * 1000;

var APP_SHELL = [
  './',
  './index.html',
  './realestate.css',
  './config.js',
  './phone.js',
  './tablesort.js',
  './controls.js',
  './amount.js',
  './brand.js',
  './realestate.js',
  './offline-queue.js',
  './screens.js',
  // TASK 2.17 — the buyer's two standalone pages share this same cache
  // (they load realestate.css, already listed above) but weren't
  // themselves precached, so opening one straight from a cold cache miss
  // (no signal, a link opened from an old WhatsApp message) failed exactly
  // where the operator app's own shell already worked.
  './portal.html',
  './portal.js',
  './sign.html',
  './sign.js',
  // AUDIT FIX (FE5) — same reasoning as TASK 2.17 above: these three are
  // reachable with no sign-in at all (linked from the sign-in gate and the
  // portal footer), so a cold cache miss with no signal 404'd them exactly
  // where every other shell page already worked offline.
  './privacy.html',
  './terms.html',
  './refund-policy.html',
  // Audit C3-L8 — the fonts are ours now (fonts/), not a font host's, so they are
  // precached with the pages that use them: offline, a page draws in its own type.
  './fonts/fonts.css',
  './fonts/archivo-black-latin-400-normal.woff2',
  './fonts/archivo-black-latin-ext-400-normal.woff2',
  './fonts/ibm-plex-mono-latin-400-normal.woff2',
  './fonts/ibm-plex-mono-latin-500-normal.woff2',
  './fonts/ibm-plex-mono-latin-600-normal.woff2',
  './fonts/ibm-plex-mono-latin-ext-400-normal.woff2',
  './fonts/ibm-plex-mono-latin-ext-500-normal.woff2',
  './fonts/ibm-plex-mono-latin-ext-600-normal.woff2',
  './fonts/public-sans-latin-400-normal.woff2',
  './fonts/public-sans-latin-500-normal.woff2',
  './fonts/public-sans-latin-600-normal.woff2',
  './fonts/public-sans-latin-700-normal.woff2',
  './fonts/public-sans-latin-ext-400-normal.woff2',
  './fonts/public-sans-latin-ext-500-normal.woff2',
  './fonts/public-sans-latin-ext-600-normal.woff2',
  './fonts/public-sans-latin-ext-700-normal.woff2',
];

// Only a Sales Executive's own three lists (CLAUDE.md's role model: "THEIR
// OWN buyers and reservations only") plus the unit list every role reads —
// caching more than this would quietly start offering an out-of-date view
// of screens (payments, settings, reports) where staleness is actually
// dangerous, not just inconvenient.
var CACHEABLE_DATA_PATTERNS = [
  /\/api\/re\/customers(\?|$)/,
  /\/api\/re\/reservations(\?|$)/,
  /\/api\/re\/units(\?|$)/,
];

self.addEventListener('install', function (event) {
  event.waitUntil(
    caches.open(SHELL_CACHE)
      .then(function (cache) { return cache.addAll(APP_SHELL); })
      .then(function () { return self.skipWaiting(); })
  );
});

self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches.keys()
      .then(function (names) {
        return Promise.all(
          names
            .filter(function (name) { return name !== SHELL_CACHE && name !== DATA_CACHE && name !== SESSION_CACHE; })
            .map(function (name) { return caches.delete(name); })
        );
      })
      .then(function () { return self.clients.claim(); })
  );
});

function isShellRequest(url) {
  return url.origin === self.location.origin && !url.pathname.includes('/api/');
}

function isCacheableData(url) {
  var full = url.pathname + url.search;
  return CACHEABLE_DATA_PATTERNS.some(function (pattern) { return pattern.test(full); });
}

// Stamps the response with when it was cached, since the plain Cache API
// has no TTL of its own — this is what cache-hit staleness (below) reads
// back to decide whether a 25-hour-old buyer list is still worth serving.
function withCachedAtHeader(response) {
  return response.blob().then(function (body) {
    var headers = new Headers(response.headers);
    headers.set('x-archta-cached-at', String(Date.now()));
    return new Response(body, { status: response.status, statusText: response.statusText, headers: headers });
  });
}

function isFresh(cachedResponse) {
  var stamp = Number(cachedResponse.headers.get('x-archta-cached-at') || 0);
  return stamp > 0 && (Date.now() - stamp) < CACHE_TTL_MS;
}

// ── Whose data (audit C3-M1) ─────────────────────────────────────────────
// The user a staff token names, read from its payload for KEYING only — the
// server verifies the token on every request; nothing here trusts it further
// than "is this the same person the page said is signed in".
function tokenUserId(authorization) {
  var match = /^Bearer\s+([^.\s]+)\.([^.\s]+)\./.exec(String(authorization || ''));
  if (!match) return null;
  try {
    var b64 = match[2].replace(/-/g, '+').replace(/_/g, '/');
    while (b64.length % 4) b64 += '=';
    var claims = JSON.parse(atob(b64));
    var id = claims.id || claims.sub;
    return id ? String(id) : null;
  } catch (e) { return null; }
}

function validSession(session) {
  return Boolean(session && typeof session.user_id === 'string' && session.user_id
    && typeof session.workspace_id === 'string' && session.workspace_id && typeof session.role === 'string');
}

// May this request be cached and answered from the cache? Only for a Sales
// Executive, only when the token on the request is that person's, and only in
// the workspace the page said it is in (no X-Workspace-Id means the server's
// default for them, which is what the page reported).
function cachingAllowed(session, authorization, workspaceHeader) {
  if (!validSession(session) || session.role !== 'sales_rep') return false;
  if (tokenUserId(authorization) !== session.user_id) return false;
  if (workspaceHeader && workspaceHeader !== session.workspace_id) return false;
  return true;
}

// The cache key names the user and the workspace, so one person's list is
// never the answer to another person's request.
function dataCacheKey(url, session) {
  return url + (url.indexOf('?') === -1 ? '?' : '&')
    + '__archta_u=' + encodeURIComponent(session.user_id)
    + '&__archta_w=' + encodeURIComponent(session.workspace_id);
}

var sessionMemo; // undefined: not read from SESSION_CACHE yet
function getSession() {
  if (sessionMemo !== undefined) return Promise.resolve(sessionMemo);
  return caches.open(SESSION_CACHE)
    .then(function (cache) { return cache.match(SESSION_KEY); })
    .then(function (res) { return res ? res.json() : null; })
    .then(function (session) { sessionMemo = validSession(session) ? session : null; return sessionMemo; })
    .catch(function () { return null; });
}

function setSession(session) {
  var clean = validSession(session)
    ? { user_id: session.user_id, workspace_id: session.workspace_id, role: session.role }
    : null;
  sessionMemo = clean;
  var store = caches.open(SESSION_CACHE).then(function (cache) {
    return clean
      ? cache.put(SESSION_KEY, new Response(JSON.stringify(clean), { headers: { 'Content-Type': 'application/json' } }))
      : cache.delete(SESSION_KEY);
  });
  // Anyone who is not a rep has no offline data, and must not find any left
  // behind by an earlier build or an earlier person.
  var clear = clean && clean.role === 'sales_rep' ? Promise.resolve() : caches.delete(DATA_CACHE);
  return Promise.all([store, clear]);
}

function signOut() {
  sessionMemo = null;
  return Promise.all([caches.delete(DATA_CACHE), caches.delete(SESSION_CACHE)]);
}

self.addEventListener('message', function (event) {
  var data = event.data || {};
  var work = null;
  if (data.type === 'archta-session') work = setSession(data.session);
  else if (data.type === 'archta-signout') work = signOut();
  if (work && event.waitUntil) event.waitUntil(work);
});

function handleData(request) {
  return getSession().then(function (session) {
    if (!cachingAllowed(session, request.headers.get('Authorization'), request.headers.get('X-Workspace-Id'))) {
      return fetch(request);
    }
    var key = dataCacheKey(request.url, session);
    return fetch(request)
      .then(function (response) {
        if (response.ok) {
          withCachedAtHeader(response.clone()).then(function (stamped) {
            caches.open(DATA_CACHE).then(function (cache) { cache.put(key, stamped); });
          });
        }
        return response;
      })
      .catch(function () {
        return caches.open(DATA_CACHE).then(function (cache) {
          return cache.match(key).then(function (cached) {
            // Served even once past the 24h TTL — a day-old buyer list
            // offline beats no buyer list at all; isFresh only decides
            // whether the PAGE marks it "may be out of date", via the
            // x-archta-cached-at header it can read off the same response.
            return cached || new Response(JSON.stringify({ error: 'Offline and nothing cached yet.' }), {
              status: 503,
              headers: { 'Content-Type': 'application/json' },
            });
          });
        });
      });
  });
}

self.addEventListener('fetch', function (event) {
  var request = event.request;
  if (request.method !== 'GET') return; // POST/PATCH/DELETE always go straight to the network — see this file's header

  var url = new URL(request.url);

  if (isShellRequest(url)) {
    event.respondWith(
      caches.match(request).then(function (cached) {
        if (cached) return cached;
        return fetch(request).then(function (response) {
          var copy = response.clone();
          caches.open(SHELL_CACHE).then(function (cache) { cache.put(request, copy); });
          return response;
        });
      })
    );
    return;
  }

  if (isCacheableData(url)) {
    event.respondWith(handleData(request));
    return;
  }

  // Everything else: no caching, straight through.
});

// SECTION 1 — browser push. The payload is exactly what pushService.js's
// notify() sends: { title, body, url }. A malformed/empty payload (some
// push services deliver an empty "wake up and check" ping with no data)
// still shows something rather than silently doing nothing, which on some
// platforms is what makes the browser start showing its own generic
// "this site has been updated" notification instead.
self.addEventListener('push', function (event) {
  var data = {};
  try { data = event.data ? event.data.json() : {}; } catch (err) { data = {}; }

  var title = data.title || 'Archta';
  var options = {
    body: data.body || '',
    icon: './apple-touch-icon.png',
    data: { url: data.url || './' },
  };

  event.waitUntil(self.registration.showNotification(title, options));
});

// Focuses an already-open tab rather than always opening a new one — a
// notification arriving while the app is already open in another tab
// should not pile up duplicate tabs every time one is clicked.
self.addEventListener('notificationclick', function (event) {
  event.notification.close();
  var url = (event.notification.data && event.notification.data.url) || './';

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (clientList) {
      for (var i = 0; i < clientList.length; i++) {
        var client = clientList[i];
        if ('focus' in client) {
          if ('navigate' in client) client.navigate(url);
          return client.focus();
        }
      }
      if (self.clients.openWindow) return self.clients.openWindow(url);
    })
  );
});
