// admin.js — the whole admin dashboard's logic, deliberately self-contained.
//
// No shared code with realestate.js/screens.js (the operator app) or
// portal.js (the buyer portal) — this file duplicates the handful of small
// helpers (naira formatting, escaping, toasts) it needs rather than importing
// them, on purpose (see admin.html's own header comment for why).
//
// API_BASE is the one exception: it reads window.__API_BASE__, set by
// config.js (loaded before this file — see admin.html). That is NOT
// reinvented here, on purpose — this page's own origin (wherever Vercel
// serves frontend/ from) is not the API's origin (Render) in production;
// only local dev has them the same. config.js is already the single place
// that distinction is handled correctly, and duplicating it here was a
// real, shipped bug: admin.js used to compute window.location.origin +
// '/api/admin' directly, which resolved to the Vercel domain itself in
// production — a domain with no /api/admin route at all — so every fetch
// from this page 404'd (or worse, hit Vercel's own catch-all) the moment
// it was deployed anywhere but localhost.
(function () {
  'use strict';

  var API_BASE = (window.__API_BASE__ || '/api') + '/admin';

  var SECRET_KEY = 'archta_admin_secret';

  function esc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function naira(kobo) {
    var n = Number(kobo || 0);
    return '₦' + n.toLocaleString('en-NG', { maximumFractionDigits: 0 });
  }

  // AUDIT FIX (AD13) — same staleness guard loadAgents() already applies by
  // hand (agentLoadToken, further down) generalized for reuse across every
  // other section. Two overlapping requests for the SAME section — two
  // quick clicks on the refresh button, or a fast navigate-away-and-back —
  // can resolve out of order; without this, a slower earlier response
  // landing after a faster later one silently overwrites the screen with
  // outdated data. start() is called right before firing the request,
  // isStale(mine) once its response lands — true means a newer call for
  // this same section has already started, so this response must be
  // dropped rather than painted.
  function staleGuard() {
    var token = 0;
    return {
      start: function () { return ++token; },
      isStale: function (mine) { return mine !== token; },
    };
  }

  function fmtDate(value) {
    if (!value) return '—';
    var d = new Date(value);
    if (isNaN(d.getTime())) return '—';
    return d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' })
      + ' ' + d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  }

  function timeAgo(value) {
    if (!value) return 'never';
    var ms = Date.now() - new Date(value).getTime();
    if (ms < 0) return 'just now';
    var mins = Math.floor(ms / 60000);
    if (mins < 1) return 'just now';
    if (mins < 60) return mins + ' minute' + (mins === 1 ? '' : 's') + ' ago';
    var hours = Math.floor(mins / 60);
    if (hours < 24) return hours + ' hour' + (hours === 1 ? '' : 's') + ' ago';
    var days = Math.floor(hours / 24);
    return days + ' day' + (days === 1 ? '' : 's') + ' ago';
  }

  // ── Toasts ─────────────────────────────────────────────────────────────
  function toast(message, kind) {
    var host = document.getElementById('toasts');
    var el = document.createElement('div');
    el.className = 'toast' + (kind ? ' ' + kind : '');
    el.textContent = message;
    host.appendChild(el);
    setTimeout(function () { el.remove(); }, 4000);
  }

  // ── API client ─────────────────────────────────────────────────────────
  function api(path, options) {
    options = options || {};
    var secret = sessionStorage.getItem(SECRET_KEY);
    var headers = Object.assign({ 'Content-Type': 'application/json' }, options.headers || {});
    if (secret) headers.Authorization = 'Bearer ' + secret;

    return fetch(API_BASE + path, {
      method: options.method || 'GET',
      headers: headers,
      body: options.body ? JSON.stringify(options.body) : undefined,
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (body) {
        if (!res.ok) {
          var err = new Error(body.error || 'Request failed (' + res.status + ')');
          err.status = res.status;
          throw err;
        }
        return body;
      });
    });
  }

  // ── Global error capture ─────────────────────────────────────────────
  // AUDIT FIX (FE3) — same pattern realestate.js's own reportClientError
  // uses, posting to the admin-specific endpoint (routes/admin.js's own
  // POST /client-errors) that already existed and tags reports app:'admin'
  // — this page just never called it. Fire-and-forget and self-contained:
  // a reporter that itself threw would recurse through the very 'error'
  // listener it's registered on, so the whole body is wrapped.
  function reportClientError(message, stack) {
    try {
      if (!sessionStorage.getItem(SECRET_KEY)) return; // not signed in yet — nothing to attach the report to
      api('/client-errors', {
        method: 'POST',
        body: {
          message: String(message || '(no message)'),
          stack: stack || null,
          // AUDIT FIX (AD10) — window.location.hash is already a substring of
          // window.location.href below (the fragment after '#'); sending both
          // duplicated the same value under two keys. The server derives
          // `screen` from `url` instead (routes/admin.js), so grouping by
          // screen in the Errors tab is unchanged.
          url: window.location.href,
          user_agent: navigator.userAgent,
        },
      }).catch(function () { /* nothing to do if even the report fails */ });
    } catch (e) { /* the reporter must never itself throw */ }
  }

  try {
    window.addEventListener('error', function (event) {
      reportClientError(
        event.error ? event.error.message : event.message,
        event.error ? event.error.stack : null
      );
    });

    window.addEventListener('unhandledrejection', function (event) {
      var reason = event.reason;
      reportClientError(
        reason instanceof Error ? reason.message : String(reason),
        reason instanceof Error ? reason.stack : null
      );
    });
  } catch (e) { /* no-op outside a real browser */ }

  // ── Login ──────────────────────────────────────────────────────────────
  var loginScreen = document.getElementById('login-screen');
  var appShell = document.getElementById('app-shell');
  var loginForm = document.getElementById('login-form');
  var loginError = document.getElementById('login-error');

  function showApp() {
    loginScreen.hidden = true;
    appShell.hidden = false;
    // URL hash persistence — a reload (or a bookmarked/shared link) lands
    // back on whichever section was open, not always Overview. SECTIONS is
    // guaranteed assigned by the time showApp() actually runs: it is only
    // ever called from the login handler or the bottom-of-file session
    // check, both of which fire after this whole script has finished
    // evaluating — see that check's own comment for why the ordering here
    // matters at all.
    var hashSection = String(window.location.hash || '').replace(/^#/, '');
    goToSection(SECTIONS[hashSection] ? hashSection : 'overview');

    // AUDIT FIX (AD7) — a real build identifier instead of the static
    // "Archta Admin" label the sidebar always showed. Best-effort: this is
    // cosmetic, so a failed fetch just leaves the static label in place
    // rather than doing anything a signed-in admin would notice or care about.
    api('/version').then(function (result) {
      var el = document.querySelector('.sidebar-version');
      if (el && result.version) el.textContent = 'v' + result.version;
    }).catch(function () {});
    refreshSignupCount();
    refreshAlertCount();
  }

  // Open (not yet acknowledged) platform alerts on the Health menu entry (migrations/135),
  // so an alert is visible even when it cannot be emailed.
  function refreshAlertCount() {
    return api('/alerts').then(function (a) {
      var badge = document.getElementById('nav-health-count');
      var n = a && a.available && a.counts ? a.counts.open : 0;
      if (badge) {
        badge.hidden = !(n > 0);
        badge.textContent = n > 99 ? '99+' : String(n);
        badge.setAttribute('aria-label', n + ' open alerts');
      }
      return a;
    }).catch(function () { return null; });
  }

  // The pending sign-ups count on the nav (migrations/134). Shown whether or not the notice
  // email can be delivered, so the queue is never only in somebody's inbox.
  function refreshSignupCount() {
    return api('/signups/summary').then(function (s) {
      var badge = document.getElementById('nav-signups-count');
      if (!badge) return s;
      badge.hidden = !(s && s.pending > 0);
      badge.textContent = s && s.pending > 99 ? '99+' : String((s && s.pending) || 0);
      badge.setAttribute('aria-label', ((s && s.pending) || 0) + ' sign-ups waiting');
      return s;
    }).catch(function () { return null; });
  }

  document.getElementById('btn-sign-out').addEventListener('click', function () {
    sessionStorage.removeItem(SECRET_KEY);
    window.location.reload();
  });

  // AUDIT FIX (AD2/AD3) — same 401-redirect + Errors-tab-report pattern
  // goToSection's own catch (below) already applies to a full section
  // load, factored out for callers that fire from content ALREADY on
  // screen — a filter change, a manual refresh — where wiping the whole
  // view the way goToSection does would throw away what's already
  // rendered for no reason. A toast instead.
  function handleActionError(err) {
    if (err.status === 401) {
      sessionStorage.removeItem(SECRET_KEY);
      loginScreen.hidden = false;
      appShell.hidden = true;
      return;
    }
    if (typeof err.status !== 'number') reportClientError(err.message, err.stack);
    toast(err.message, 'err');
  }

  loginForm.addEventListener('submit', function (e) {
    e.preventDefault();
    var secret = document.getElementById('login-secret').value;
    loginError.textContent = '';
    fetch(API_BASE + '/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ secret: secret }),
    }).then(function (res) {
      return res.json().then(function (body) { return { ok: res.ok, body: body }; });
    }).then(function (result) {
      if (!result.ok) {
        loginError.textContent = result.body.error || 'Incorrect secret.';
        return;
      }
      sessionStorage.setItem(SECRET_KEY, secret);
      showApp();
    }).catch(function () {
      loginError.textContent = 'Could not reach the server.';
    });
  });

  // ── Nav / router ───────────────────────────────────────────────────────
  var view = document.getElementById('view');
  var currentSection = null;
  var overviewAutoRefreshTimer = null;
  var overviewLastRefreshedAt = null;

  function stopOverviewAutoRefresh() {
    if (overviewAutoRefreshTimer) { clearInterval(overviewAutoRefreshTimer); overviewAutoRefreshTimer = null; }
  }

  // Only ever armed while Overview is the visible section — goToSection
  // stops it on every navigation away, and renderOverview re-arms it once
  // loaded, so leaving the tab open elsewhere never fires a silent fetch
  // for a screen nobody is looking at.
  function startOverviewAutoRefresh() {
    stopOverviewAutoRefresh();
    overviewAutoRefreshTimer = setInterval(function () {
      // AUDIT FIX (AD11) — the .catch() below only guards a REJECTED
      // promise; a synchronous throw before renderOverview() even returns
      // one would otherwise escape this callback uncaught, and (depending on
      // the environment) a tick that throws can be the last one that ever
      // fires. try/catch guarantees one bad tick never stops the schedule —
      // startOverviewAutoRefresh only re-arms on a SUCCESSFUL render
      // (see renderOverview), so this interval is what keeps retrying
      // through a run of transient failures.
      try {
        if (currentSection === 'overview') renderOverview().catch(function () {});
      } catch (e) { /* transient failure — the next tick tries again */ }
    }, 5 * 60 * 1000);
  }

  // A title row with a manual refresh button, reused by every section —
  // clicking it just re-runs whatever SECTIONS[currentSection] already is,
  // so this one delegated listener (below) covers every tab without each
  // render function wiring its own.
  function pageTitleRow(title) {
    return '<div class="page-title-row"><h1 class="page-title">' + esc(title) + '</h1>' +
      '<button class="btn-icon-refresh" id="btn-section-refresh" type="button" title="Refresh" aria-label="Refresh">' +
        '<i class="ti ti-refresh"></i></button></div>';
  }
  var SECTIONS = {
    overview: renderOverview,
    signups: renderSignups,
    workspaces: renderWorkspaces,
    users: renderUsers,
    agents: renderAgents,
    notifications: renderNotifications,
    health: renderHealth,
    revenue: renderRevenue,
    usage: renderUsage,
    errors: renderClientErrors,
  };

  document.getElementById('nav').addEventListener('click', function (e) {
    var btn = e.target.closest('[data-section]');
    if (!btn) return;
    goToSection(btn.dataset.section);
  });

  // Delegated on `view` itself (which survives every innerHTML replace,
  // unlike anything inside it) so pageTitleRow's refresh button works on
  // every section without each render function wiring its own listener.
  view.addEventListener('click', function (e) {
    var btn = e.target.closest('#btn-section-refresh');
    if (!btn || !currentSection) return;
    btn.classList.add('is-spinning');
    // AUDIT FIX (AD3) — used to just blank the whole section with the raw
    // error text, with no 401 handling and nothing reaching the Errors
    // tab. A refresh failing leaves whatever was already on screen alone
    // (removing the spin so the button does not stay stuck) and toasts.
    SECTIONS[currentSection]().catch(function (err) {
      btn.classList.remove('is-spinning');
      handleActionError(err);
    });
  });

  function goToSection(name) {
    currentSection = name;
    window.location.hash = name;
    stopOverviewAutoRefresh();
    Array.prototype.forEach.call(document.querySelectorAll('#nav button'), function (btn) {
      btn.classList.toggle('is-active', btn.dataset.section === name);
    });
    view.innerHTML = '<div class="empty">Loading…</div>';
    SECTIONS[name]().catch(function (err) {
      if (err.status === 401) {
        sessionStorage.removeItem(SECRET_KEY);
        loginScreen.hidden = false;
        appShell.hidden = true;
        return;
      }
      // Same distinction realestate.js's renderFailure makes: api() attaches
      // a numeric status to every error that actually reached the network,
      // so no status at all means this section's own render code broke, not
      // the server. Reported so it shows up on the Errors tab itself —
      // deliberately not gated behind "is this even the Errors tab", since a
      // bug in some OTHER section is exactly what needs to surface there.
      if (typeof err.status !== 'number') {
        api('/client-errors', {
          method: 'POST',
          body: { message: err.message, stack: err.stack, screen: name, url: window.location.hash, user_agent: navigator.userAgent },
        }).catch(function () {});
      }
      view.innerHTML = '<div class="empty">' + esc(err.message) + '</div>';
    });
  }

  // ── Overview ───────────────────────────────────────────────────────────
  var overviewGuard = staleGuard();
  function renderOverview() {
    var mine = overviewGuard.start();
    return api('/overview').then(function (d) {
      if (overviewGuard.isStale(mine)) return;
      overviewLastRefreshedAt = new Date();
      view.innerHTML =
        pageTitleRow('Overview') +
        '<p class="muted" id="overview-last-refreshed">Last refreshed ' + timeAgo(overviewLastRefreshedAt) + '</p>' +
        '<div class="kpi-grid">' +
          kpi('Workspaces', d.total_workspaces) +
          kpi('Users', d.total_users) +
          kpi('Active last 7 days', d.active_workspaces_7d) +
          kpi('Buyers', d.total_buyers) +
          kpi('Payments recorded', d.total_payments) +
          kpi('Total collected', naira(d.total_collections)) +
        '</div>' +
        '<div class="card"><div class="card-head"><h2>Last cron run</h2></div><div class="card-body">' +
          (d.last_cron_run
            ? '<div>' + esc(d.last_cron_run.job_name) + ' — ' + timeAgo(d.last_cron_run.started_at) +
              '<div class="muted mono">' + fmtDate(d.last_cron_run.started_at) +
              (d.last_cron_run.finished_at ? ' → ' + fmtDate(d.last_cron_run.finished_at) : ' (still running or did not finish)') + '</div></div>'
            : '<div class="empty">No cron run recorded yet.</div>') +
        '</div></div>';
      startOverviewAutoRefresh();
    });
  }

  function kpi(label, value) {
    return '<div class="kpi"><div class="kpi-label">' + esc(label) + '</div><div class="kpi-value">' + esc(value) + '</div></div>';
  }

  // ── SECTION 21 — Revenue ──────────────────────────────────────────────────
  // Archta's OWN subscription revenue, not a developer workspace's collected
  // installments (that number is "Total collected" on Overview) — see
  // adminService.revenue's own header comment for why these are two
  // completely different figures that happen to share a currency symbol.
  var MRR_BAR_HEIGHT_CLASSES = ['h0', 'h10', 'h20', 'h30', 'h40', 'h50', 'h60', 'h70', 'h80', 'h90', 'h100'];
  var MONTH_ABBR = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

  var revenueGuard = staleGuard();
  function renderRevenue() {
    var mine = revenueGuard.start();
    return api('/revenue').then(function (d) {
      if (revenueGuard.isStale(mine)) return;
      var peak = Math.max.apply(null, d.monthly_mrr_last_12.map(function (m) { return m.mrr; }).concat([1]));

      view.innerHTML =
        pageTitleRow('Revenue') +
        '<div class="kpi-grid">' +
          kpi('MRR', naira(d.mrr)) +
          kpi('Paying customers', d.total_paying_customers) +
          kpi('Avg revenue / customer', naira(d.average_revenue_per_customer)) +
          kpi('Churn rate (this month)', d.churn_rate + '%') +
          // AUDIT FIX (AD8) — adminService.revenue() sends null, not 0, when
          // there was no MRR at the start of this month to grow from (the
          // platform's first month) — "+0%"/"0%" reads as real flat growth,
          // a different and false claim from "there is nothing to compare
          // against yet".
          kpi('Monthly growth rate', d.monthly_growth_rate == null
            ? 'First month'
            : (d.monthly_growth_rate > 0 ? '+' : '') + d.monthly_growth_rate + '%') +
          kpi('Plans represented', Object.keys(d.mrr_by_plan).length) +
        '</div>' +
        '<div class="kpi-grid">' +
          kpi('Pilot workspaces (not counted)', d.pilot_rows || 0) +
          kpi('In grace (still counted)', d.grace_customers || 0) +
          kpi('Lapsed (not counted)', d.lapsed_customers || 0) +
          kpi('Founding-customer prices', d.founding_customers || 0) +
        '</div>' +

        '<div class="card"><div class="card-head"><h2>MRR by plan</h2></div><div class="card-body">' +
          (Object.keys(d.mrr_by_plan).length
            ? Object.keys(d.mrr_by_plan).sort(function (a, b) { return d.mrr_by_plan[b] - d.mrr_by_plan[a]; }).map(function (plan) {
                return '<div class="mrr-plan-row">' +
                  '<span>' + esc(plan) + '</span><span class="mono">' + naira(d.mrr_by_plan[plan]) + '</span></div>';
              }).join('')
            : '<div class="empty">No active subscriptions yet.</div>') +
        '</div></div>' +

        '<div class="card"><div class="card-head"><h2>MRR, last 12 months</h2></div><div class="card-body">' +
          '<div class="mrr-chart">' +
            d.monthly_mrr_last_12.map(function (m) {
              var bucket = m.mrr <= 0 ? 'h0' : MRR_BAR_HEIGHT_CLASSES[Math.min(10, Math.max(1, Math.round((m.mrr / peak) * 10)))];
              var monthNum = Number(m.month.slice(5, 7)) - 1;
              return '<div class="mrr-bar-col" title="' + esc(m.month + ': ' + naira(m.mrr)) + '">' +
                '<div class="mrr-bar-track"><div class="mrr-bar mrr-bar-' + bucket + '"></div></div>' +
                '<div class="mrr-bar-label">' + esc(MONTH_ABBR[monthNum] || m.month.slice(5)) + '</div>' +
              '</div>';
            }).join('') +
          '</div>' +
        '</div></div>';
    });
  }

  // ── SECTION 22 — Feature usage ─────────────────────────────────────────────
  // Which features are actually being used, across every workspace, last 30
  // days. The heat grid caps at the 30 busiest workspaces (by total events) —
  // a platform-wide grid with no cap would render one <td> per org per
  // feature, and the busiest handful is what an operator scanning for "is
  // anyone using X" actually needs to see first.
  var USAGE_FEATURE_LABEL = {
    brief_generated: 'Brief generated',
    payment_recorded: 'Payment recorded',
    document_generated: 'Document generated',
    agent_action: 'Agent action',
    portal_opened: 'Portal opened',
    whatsapp_sent: 'WhatsApp sent',
    import_used: 'Import used',
    hardship_requested: 'Hardship requested',
    community_posted: 'Community posted',
    referral_made: 'Referral made',
  };
  var USAGE_HEAT_CLASSES = ['usage-heat-0', 'usage-heat-1', 'usage-heat-2', 'usage-heat-3', 'usage-heat-4', 'usage-heat-5'];
  var USAGE_WORKSPACE_CAP = 30;

  function usageHeatClass(count, max) {
    if (!count) return USAGE_HEAT_CLASSES[0];
    if (!max) return USAGE_HEAT_CLASSES[1];
    var bucket = Math.min(5, Math.max(1, Math.ceil((count / max) * 5)));
    return USAGE_HEAT_CLASSES[bucket];
  }

  var usageGuard = staleGuard();
  function renderUsage() {
    var mine = usageGuard.start();
    return api('/feature-usage').then(function (d) {
      if (usageGuard.isStale(mine)) return;
      var features = d.features || Object.keys(USAGE_FEATURE_LABEL);
      var sortedFeatures = features.slice().sort(function (a, b) { return (d.by_feature[b] || 0) - (d.by_feature[a] || 0); });

      var topWorkspaces = (d.workspaces || []).slice(0, USAGE_WORKSPACE_CAP);
      var maxCell = topWorkspaces.reduce(function (max, w) {
        return Math.max(max, Math.max.apply(null, features.map(function (f) { return w.features[f] || 0; }).concat([0])));
      }, 0);

      view.innerHTML =
        pageTitleRow('Usage') +
        '<p class="muted">Since ' + esc(d.since) + ' — every workspace on the platform.</p>' +

        '<div class="card"><div class="card-head"><h2>Feature usage, last 30 days</h2></div><div class="card-body">' +
          '<div class="table-wrap"><table class="data"><thead><tr><th>Feature</th><th>Events</th></tr></thead><tbody>' +
          (sortedFeatures.length
            ? sortedFeatures.map(function (f) {
                var count = d.by_feature[f] || 0;
                return '<tr><td>' + esc(USAGE_FEATURE_LABEL[f] || f) + '</td><td class="mono">' + esc(count) +
                  '</td></tr>';
              }).join('')
            : '<tr><td colspan="2"><div class="empty">No feature events recorded yet.</div></td></tr>') +
          '</tbody></table></div>' +
        '</div></div>' +

        '<div class="card"><div class="card-head"><h2>Usage by workspace</h2></div><div class="card-body">' +
          (topWorkspaces.length
            ? '<div class="table-wrap"><table class="data usage-grid"><thead><tr><th>Workspace</th>' +
                features.map(function (f) { return '<th title="' + esc(USAGE_FEATURE_LABEL[f] || f) + '">' + esc((USAGE_FEATURE_LABEL[f] || f).replace(' ', '\n')) + '</th>'; }).join('') +
              '</tr></thead><tbody>' +
              topWorkspaces.map(function (w) {
                return '<tr><td>' + esc(w.name) + '</td>' +
                  features.map(function (f) {
                    var count = w.features[f] || 0;
                    // AUDIT FIX (AD9) — the one cell in this file whose
                    // content landed in markup with no esc() call at all
                    // (the title attribute right above it already had one).
                    // count is always a number today, so this was never
                    // exploitable, but it's the one interpolation with no
                    // escaping path if that ever stops being true.
                    return '<td class="usage-cell ' + usageHeatClass(count, maxCell) + '" title="' + esc((USAGE_FEATURE_LABEL[f] || f) + ': ' + count) + '">' +
                      esc(count || '') + '</td>';
                  }).join('') +
                '</tr>';
              }).join('') +
              '</tbody></table></div>'
            : '<div class="empty">No workspace has used a tracked feature in the last 30 days.</div>') +
        '</div></div>';
    });
  }

  // ── Client-side error reporting ────────────────────────────────────────
  // Grouped by (app, screen, message) for display — the backend stores one
  // row per occurrence (clientErrorService.js), same reasoning re_feature_events
  // stores one row per day rather than one per event: nobody triaging this
  // wants to scroll past 40 identical rows for the same bug to find the
  // next distinct one.
  var clientErrorsCache = [];
  var openErrorGroupKey = null;

  // AUDIT FIX (AD4) — two occurrences of the same bug rarely produce
  // byte-identical text: a line:column reference shifts with every deploy,
  // a memory address is different every process, and an id or amount
  // embedded in the message (a customer id, a status code, a count) is
  // different every time by definition — none of that changes WHICH bug
  // this is. Grouping on the raw message scattered one recurring bug
  // across dozens of one-row "groups", each reading as an isolated
  // one-off. Used only to build the grouping key below — the displayed
  // message (g.message) stays the real, original text of the row grouped
  // into it, so an admin reading a group still sees a concrete example,
  // not a genericized placeholder.
  function normalizeErrorMessage(message) {
    return String(message || '')
      .replace(/0x[0-9a-f]+/gi, '0xN')
      .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<uuid>')
      .replace(/:\d+:\d+\)?/g, ':N:N')
      .replace(/\bline \d+\b/gi, 'line N')
      .replace(/\b\d+\b/g, 'N');
  }

  function groupClientErrors(rows) {
    var byKey = new Map();
    rows.forEach(function (r) {
      // A refused origin keeps its digits (two origins are two problems); only its count varies.
      var refused = /^Refused origin (\S+) /.exec(r.message || '');
      var key = r.app + '|' + (r.screen || '') + '|' + (refused ? refused[1] : normalizeErrorMessage(r.message));
      if (!byKey.has(key)) {
        byKey.set(key, {
          key: key, app: r.app, screen: r.screen, message: r.message,
          count: 0, firstSeen: r.created_at, lastSeen: r.created_at,
          sampleStack: r.stack, orgNames: new Set(), unresolvedIds: [],
        });
      }
      var g = byKey.get(key);
      g.count += 1;
      if (r.created_at < g.firstSeen) g.firstSeen = r.created_at;
      if (r.created_at > g.lastSeen) { g.lastSeen = r.created_at; g.sampleStack = r.stack; }
      if (r.org_name) g.orgNames.add(r.org_name);
      if (!r.resolved_at) g.unresolvedIds.push(r.id);
    });
    return [...byKey.values()].sort(function (a, b) {
      var openDiff = (b.unresolvedIds.length > 0) - (a.unresolvedIds.length > 0);
      return openDiff || (new Date(b.lastSeen) - new Date(a.lastSeen));
    });
  }

  var clientErrorsGuard = staleGuard();
  function renderClientErrors() {
    var mine = clientErrorsGuard.start();
    return api('/client-errors').then(function (rows) {
      if (clientErrorsGuard.isStale(mine)) return;
      clientErrorsCache = rows;
      paintClientErrors();
    });
  }

  function paintClientErrors() {
    var groups = groupClientErrors(clientErrorsCache);
    var openCount = groups.filter(function (g) { return g.unresolvedIds.length > 0; }).length;
    var distinctScreens = new Set(clientErrorsCache.map(function (r) { return r.app + '/' + (r.screen || '—'); })).size;

    view.innerHTML =
      pageTitleRow('Errors') +
      '<p class="muted">Client-side bugs reported by the operator and admin apps, last 30 days — grouped by app, screen and message.</p>' +
      '<div class="kpi-grid">' +
        kpi('Open', openCount) +
        kpi('Total events', clientErrorsCache.length) +
        kpi('Screens affected', distinctScreens) +
      '</div>' +
      '<div class="table-wrap"><table class="data"><thead><tr>' +
        '<th>App</th><th>Screen</th><th>Message</th><th>Count</th><th>Last seen</th><th>Status</th><th></th>' +
      '</tr></thead><tbody>' +
      (groups.length ? groups.map(clientErrorRow).join('') : '<tr><td colspan="7"><div class="empty">No client errors reported in the last 30 days.</div></td></tr>') +
      '</tbody></table></div>';

    Array.prototype.forEach.call(document.querySelectorAll('tr[data-error-row]'), function (tr) {
      tr.addEventListener('click', function (e) {
        if (e.target.closest('button')) return;
        openErrorGroupKey = openErrorGroupKey === tr.dataset.errorRow ? null : tr.dataset.errorRow;
        paintClientErrors();
      });
    });
    Array.prototype.forEach.call(document.querySelectorAll('[data-resolve-group]'), function (btn) {
      btn.addEventListener('click', function (e) {
        e.stopPropagation();
        var group = groups.find(function (g) { return g.key === btn.dataset.resolveGroup; });
        if (!group || !group.unresolvedIds.length) return;
        api('/client-errors/resolve', { method: 'POST', body: { ids: group.unresolvedIds } })
          .then(function () { toast('Marked resolved.', 'ok'); return renderClientErrors(); })
          .catch(function (err) { toast(err.message, 'err'); });
      });
    });
  }

  function clientErrorRow(g) {
    var isOpen = openErrorGroupKey === g.key;
    var isResolved = g.unresolvedIds.length === 0;
    var row = '<tr data-error-row="' + esc(g.key) + '" class="is-clickable">' +
      '<td>' + esc(g.app) + '</td>' +
      '<td class="mono">' + esc(g.screen || '—') + '</td>' +
      '<td>' + esc(g.message.length > 100 ? g.message.slice(0, 100) + '…' : g.message) + '</td>' +
      '<td class="mono">' + g.count + '</td>' +
      '<td>' + timeAgo(g.lastSeen) + '</td>' +
      '<td><span class="badge ' + (isResolved ? 'good' : 'bad') + '">' + (isResolved ? 'Resolved' : 'Open') + '</span></td>' +
      '<td>' + (isResolved ? '' : '<button class="btn sm" data-resolve-group="' + esc(g.key) + '">Mark resolved</button>') + '</td>' +
      '</tr>';

    if (isOpen) {
      row += '<tr class="detail-row"><td colspan="7"><div class="detail-grid">' +
        detail('First seen', fmtDate(g.firstSeen)) +
        detail('Last seen', fmtDate(g.lastSeen)) +
        detail('Occurrences', g.count) +
        detail('Workspaces affected', g.orgNames.size ? [...g.orgNames].join(', ') : '—') +
        '</div>' +
        '<div class="onboarding-block"><div class="k">Stack trace</div>' +
          '<pre class="error-stack">' + esc(g.sampleStack || '(no stack captured)') + '</pre>' +
        '</div>' +
      '</td></tr>';
    }
    return row;
  }

  // ── Workspaces ─────────────────────────────────────────────────────────
  var workspacesCache = [];
  var openWorkspaceId = null;
  var onboardingCache = {}; // SECTION 23 — org id -> checklist response, fetched lazily on row expand
  var PROGRESS_WIDTH_CLASSES = ['w0', 'w10', 'w20', 'w30', 'w40', 'w50', 'w60', 'w70', 'w80', 'w90', 'w100'];

  var workspacesGuard = staleGuard();
  function renderWorkspaces() {
    var mine = workspacesGuard.start();
    return api('/workspaces').then(function (rows) {
      if (workspacesGuard.isStale(mine)) return;
      workspacesCache = rows;
      paintWorkspaces('');
    });
  }

  // AUDIT FIX (AD12) — focusSearch defaults true (initial load from
  // renderWorkspaces, and every keystroke in the box itself, both need the
  // rebuilt input refocused with its cursor restored — see AD12's own note
  // at the row-click handler below for why a plain re-render would
  // otherwise make typing impossible). The three row-click-triggered
  // repaints below pass false: expanding or collapsing a row is not a
  // reason to yank focus back to a search box the admin was not using.
  function paintWorkspaces(filterText, focusSearch) {
    if (focusSearch === undefined) focusSearch = true;
    var filtered = workspacesCache.filter(function (w) {
      if (!filterText) return true;
      var hay = (w.name + ' ' + (w.owner_email || '')).toLowerCase();
      return hay.indexOf(filterText.toLowerCase()) !== -1;
    });

    view.innerHTML =
      pageTitleRow('Workspaces') +
      '<div class="filter-row"><input class="search-input" id="ws-search" placeholder="Search by name or owner email…" value="' + esc(filterText) + '"></div>' +
      '<div class="table-wrap"><table class="data"><thead><tr>' +
        '<th>Name</th><th>Owner</th><th>Plan</th><th>Last login</th><th>Buyers</th><th>Brief last generated</th><th>WhatsApp</th><th>Paystack</th><th></th>' +
      '</tr></thead><tbody>' +
      (filtered.length ? filtered.map(workspaceRow).join('') : '<tr><td colspan="9"><div class="empty">No workspaces match.</div></td></tr>') +
      '</tbody></table></div>';

    var wsSearchInput = document.getElementById('ws-search');
    wsSearchInput.addEventListener('input', function (e) { paintWorkspaces(e.target.value); });
    if (focusSearch) {
      wsSearchInput.focus();
      wsSearchInput.setSelectionRange(wsSearchInput.value.length, wsSearchInput.value.length);
    }

    Array.prototype.forEach.call(document.querySelectorAll('tr[data-ws-row]'), function (tr) {
      tr.addEventListener('click', function (e) {
        if (e.target.closest('button')) return;
        var id = tr.dataset.wsRow;
        if (openWorkspaceId === id) {
          openWorkspaceId = null;
          paintWorkspaces(filterText, false);
          return;
        }
        openWorkspaceId = id;
        paintWorkspaces(filterText, false);
        if (!onboardingCache[id]) {
          api('/workspaces/' + id + '/onboarding').then(function (data) {
            onboardingCache[id] = data;
            if (openWorkspaceId === id) paintWorkspaces(filterText, false);
          }).catch(function () { /* best-effort — the rest of the detail panel still works */ });
        }
      });
    });
    Array.prototype.forEach.call(document.querySelectorAll('[data-impersonate]'), function (btn) {
      btn.addEventListener('click', function (e) {
        e.stopPropagation();
        impersonate(btn.dataset.impersonate, btn.dataset.name);
      });
    });
    Array.prototype.forEach.call(document.querySelectorAll('[data-send-test-brief]'), function (btn) {
      btn.addEventListener('click', function (e) {
        e.stopPropagation();
        var orgId = btn.dataset.sendTestBrief;
        btn.disabled = true;
        btn.textContent = 'Sending…';
        api('/workspaces/' + orgId + '/send-test-brief', { method: 'POST' }).then(function (result) {
          toast('Brief generated (' + result.generated_by + ').', 'ok');
          btn.disabled = false;
          btn.textContent = 'Send test brief';
        }).catch(function (err) {
          toast(err.message, 'err');
          btn.disabled = false;
          btn.textContent = 'Send test brief';
        });
      });
    });
    // The buyer portal's "Powered by Archta" line: shown by default, switched off only here.
    Array.prototype.forEach.call(document.querySelectorAll('[data-toggle-powered-by]'), function (btn) {
      btn.addEventListener('click', function (e) {
        e.stopPropagation();
        var orgId = btn.dataset.togglePoweredBy;
        var next = btn.dataset.show === 'true';
        btn.disabled = true;
        api('/workspaces/' + orgId + '/branding', { method: 'PATCH', body: { show_powered_by: next } }).then(function (result) {
          workspacesCache.forEach(function (w) { if (w.organization_id === orgId) w.show_powered_by = result.show_powered_by; });
          toast(result.show_powered_by ? '"Powered by Archta" is shown again.' : '"Powered by Archta" is hidden.', 'ok');
          paintWorkspaces(filterText, false);
        }).catch(function (err) {
          toast(err.message, 'err');
          btn.disabled = false;
        });
      });
    });
    Array.prototype.forEach.call(document.querySelectorAll('[data-edit-plan]'), function (btn) {
      btn.addEventListener('click', function (e) { e.stopPropagation(); openPlanEditor(btn.dataset.editPlan, btn.dataset.name); });
    });
    Array.prototype.forEach.call(document.querySelectorAll('[data-plan-ledger]'), function (btn) {
      btn.addEventListener('click', function (e) { e.stopPropagation(); openPlanLedger(btn.dataset.planLedger, btn.dataset.name); });
    });
    Array.prototype.forEach.call(document.querySelectorAll('[data-reset-brief-cache]'), function (btn) {
      btn.addEventListener('click', function (e) {
        e.stopPropagation();
        var orgId = btn.dataset.resetBriefCache;
        btn.disabled = true;
        btn.textContent = 'Clearing…';
        api('/workspaces/' + orgId + '/reset-brief-cache', { method: 'POST' }).then(function (result) {
          toast(result.cleared ? 'Cleared — regenerates at the next 07:00 run.' : 'No cached brief for today.', 'ok');
          btn.disabled = false;
          btn.textContent = 'Reset brief cache';
        }).catch(function (err) {
          toast(err.message, 'err');
          btn.disabled = false;
          btn.textContent = 'Reset brief cache';
        });
      });
    });
  }

  // ── Plans (migrations/120) ─────────────────────────────────────────────────
  // Billing is MANUAL: the operator records a plan, its dates and its status here, and every
  // change is written to an insert-only ledger with a reason. Nothing here talks to a payment
  // provider. The rules live on the server (services/planRules.js); this only collects input.
  var PLAN_STATUS_TEXT = { active: 'Active', grace: 'Grace', lapsed: 'Lapsed' };
  function planCell(info) {
    if (!info) return '<span class="muted">—</span>';
    var tone = info.status === 'lapsed' ? 'bad' : info.status === 'grace' ? 'warn' : 'good';
    return esc(info.plan_label) +
      (info.plan === 'pilot' ? '' : ' <span class="badge ' + tone + '">' + esc(PLAN_STATUS_TEXT[info.status] || info.status) + '</span>') +
      (info.founding_customer ? ' <span class="badge">Founding</span>' : '');
  }
  function planBlock(w) {
    var info = w.plan_info;
    return '<div class="onboarding-block" data-plan-block="' + esc(w.organization_id) + '">' +
      '<div class="k">Plan</div>' +
      '<div>' + planCell(info) +
        (info && info.plan !== 'pilot'
          ? ' <span class="muted">' + esc(info.billing_period) + ' · ' + naira(info.monthly_amount) + '/month' +
            (info.renewal_date ? ' · renews ' + esc(info.renewal_date) : '') + '</span>'
          : ' <span class="muted">every feature, no limits, no expiry</span>') + '</div>' +
      '<div class="plan-actions">' +
        '<button class="btn sm primary" data-edit-plan="' + esc(w.organization_id) + '" data-name="' + esc(w.name) + '">Edit plan</button>' +
        '<button class="btn sm" data-plan-ledger="' + esc(w.organization_id) + '" data-name="' + esc(w.name) + '">Plan history</button>' +
      '</div></div>';
  }

  function optionList(values, selected, labelOf) {
    return values.map(function (v) {
      return '<option value="' + esc(v) + '"' + (v === selected ? ' selected' : '') + '>' + esc(labelOf ? labelOf(v) : v) + '</option>';
    }).join('');
  }

  // A modal that stays open on a validation error (openModal closes on any failure).
  function openPlanEditor(orgId, name) {
    var overlay = document.getElementById('overlay');
    overlay.innerHTML = '<div class="scrim" id="scrim"><div class="modal modal-wide"><div class="modal-head">Plan — ' + esc(name) + '</div>' +
      '<div class="modal-body"><div class="empty">Loading…</div></div></div></div>';
    function close() { overlay.innerHTML = ''; }
    document.getElementById('scrim').addEventListener('click', function (e) { if (e.target.id === 'scrim') close(); });

    Promise.all([api('/plans'), api('/workspaces/' + orgId + '/plan')]).then(function (res) {
      var catalog = res[0], data = res[1], sub = data.subscription, d = data.describe;
      var planLabels = {}; catalog.plans.forEach(function (p) { planLabels[p.key] = p.label; });
      var toggles = catalog.features.filter(function (f) { return !f.always_on && !f.reserved; });
      var lo = sub.limit_overrides || {}, fo = sub.feature_overrides || {};
      var limitInput = function (key) {
        var has = Object.prototype.hasOwnProperty.call(lo, key);
        var val = has ? (lo[key] === null ? 'unlimited' : String(lo[key])) : '';
        return '<label class="field"><span>' + esc(key) + '</span><input class="input" data-limit="' + esc(key) + '" value="' + esc(val) + '" placeholder="plan default"></label>';
      };
      var featureSelect = function (f) {
        var cur = Object.prototype.hasOwnProperty.call(fo, f.key) ? (fo[f.key] ? 'on' : 'off') : '';
        return '<label class="field"><span>' + esc(f.label) + ' <span class="muted">(' + esc(planLabels[f.min_plan] || f.min_plan) + ')</span></span>' +
          '<select class="input" data-feature="' + esc(f.key) + '">' +
            '<option value=""' + (cur === '' ? ' selected' : '') + '>Plan default</option>' +
            '<option value="on"' + (cur === 'on' ? ' selected' : '') + '>Switched on</option>' +
            '<option value="off"' + (cur === 'off' ? ' selected' : '') + '>Switched off</option></select></label>';
      };
      var foundingLine = data.founding.held + ' of ' + data.founding.cap + ' founding-customer locks in use' + (sub.founding_lock ? ' (including this workspace)' : '');
      var box = overlay.querySelector('.modal-body');
      box.innerHTML =
        '<div class="muted plan-current">Now: <b>' + esc(d.plan_label) + '</b> · ' + esc(PLAN_STATUS_TEXT[d.status] || d.status) +
          ' · ' + d.limits.map(function (l) { return esc(l.label) + ' ' + l.used + (l.max === null ? '' : '/' + l.max); }).join(' · ') + '</div>' +
        '<div class="plan-form-grid">' +
          '<label class="field"><span>Plan</span><select class="input" id="pf-plan">' + optionList(catalog.plans.map(function (p) { return p.key; }), sub.plan, function (k) { return planLabels[k]; }) + '</select></label>' +
          '<label class="field"><span>Billing period</span><select class="input" id="pf-period">' + optionList(catalog.billing_periods, sub.billing_period, function (k) { return k === 'annual' ? 'Annual' : 'Monthly'; }) + '</select></label>' +
          '<label class="field"><span>Status</span><select class="input" id="pf-status">' + optionList(catalog.statuses, sub.status, function (k) { return PLAN_STATUS_TEXT[k]; }) + '</select></label>' +
          '<label class="field"><span>Renewal date</span><input class="input" id="pf-renewal" type="date" value="' + esc(sub.renewal_date || '') + '"></label>' +
          '<label class="field"><span>Grace until</span><input class="input" id="pf-grace" type="date" value="' + esc(sub.grace_until || '') + '"></label>' +
          '<label class="field"><span>Agreed amount per period (₦, blank = list price)</span><input class="input" id="pf-amount" type="text" inputmode="decimal" autocomplete="off" spellcheck="false" data-money placeholder="' + esc(sub.plan === 'pilot' ? '0' : String(sub.period_amount)) + '"></label>' +
        '</div>' +
        '<fieldset class="plan-fieldset"><legend>Founding-customer price lock</legend>' +
          '<label class="check"><input type="checkbox" id="pf-lock"' + (sub.founding_lock ? ' checked' : '') + '> Locked price (changes the price only, never features or limits)</label>' +
          '<label class="field"><span>Locked amount per period (₦)</span><input class="input" id="pf-locked" type="text" inputmode="decimal" autocomplete="off" spellcheck="false" data-money value="' + esc(sub.locked_amount == null ? '' : sub.locked_amount) + '"></label>' +
          '<div class="muted">' + esc(foundingLine) + '</div></fieldset>' +
        '<fieldset class="plan-fieldset"><legend>Limit overrides (win over the plan; a number, “unlimited”, or blank for the plan default)</legend>' +
          '<div class="plan-form-grid">' + catalog.limit_keys.map(limitInput).join('') + '</div></fieldset>' +
        '<fieldset class="plan-fieldset"><legend>Feature overrides (win over the plan)</legend>' +
          '<div class="plan-form-grid">' + toggles.map(featureSelect).join('') + '</div></fieldset>' +
        '<label class="field"><span>Reason (required — written to the ledger)</span><textarea class="input" id="pf-reason" rows="2" maxlength="1000"></textarea></label>' +
        '<label class="field"><span>Your name (recorded with the change)</span><input class="input" id="pf-actor" maxlength="60" value="' + esc(sessionStorage.getItem('archta_admin_actor') || '') + '"></label>' +
        '<p class="field-error" id="pf-error" role="alert" hidden></p>' +
        '<div class="modal-foot"><button class="btn" id="pf-cancel" type="button">Cancel</button><button class="btn primary" id="pf-save" type="button">Save plan</button></div>';
      document.getElementById('pf-cancel').addEventListener('click', close);
      document.getElementById('pf-save').addEventListener('click', function () {
        var err = document.getElementById('pf-error');
        var saveBtn = document.getElementById('pf-save');
        function fail(message) { err.textContent = message; err.hidden = false; saveBtn.disabled = false; saveBtn.textContent = 'Save plan'; }
        var reason = document.getElementById('pf-reason').value.trim();
        if (!reason) return fail('Say why this is changing — it goes in the ledger.');
        var limits = {};
        var bad = null;
        Array.prototype.forEach.call(box.querySelectorAll('[data-limit]'), function (inp) {
          var v = inp.value.trim().toLowerCase();
          if (!v) return;
          if (v === 'unlimited') { limits[inp.dataset.limit] = null; return; }
          if (!/^\d+$/.test(v)) { bad = inp.dataset.limit + ' must be a whole number or “unlimited”.'; return; }
          limits[inp.dataset.limit] = Number(v);
        });
        if (bad) return fail(bad);
        var features = {};
        Array.prototype.forEach.call(box.querySelectorAll('[data-feature]'), function (sel) {
          if (sel.value) features[sel.dataset.feature] = sel.value === 'on';
        });
        // Both amounts exactly as typed, judged by the one amount rule (amount.js; the server judges again).
        var lockedAmount, agreedAmount;
        try {
          lockedAmount = window.AmountRule.parse(document.getElementById('pf-locked').value, { required: false, allowZero: true });
          agreedAmount = window.AmountRule.parse(document.getElementById('pf-amount').value, { required: false, allowZero: true });
        } catch (e) { return fail(e.message); }
        var body = {
          plan: document.getElementById('pf-plan').value,
          billing_period: document.getElementById('pf-period').value,
          status: document.getElementById('pf-status').value,
          renewal_date: document.getElementById('pf-renewal').value || null,
          grace_until: document.getElementById('pf-grace').value || null,
          founding_lock: document.getElementById('pf-lock').checked,
          locked_amount: lockedAmount,
          limit_overrides: limits,
          feature_overrides: features,
          reason: reason,
          actor: document.getElementById('pf-actor').value.trim() || undefined,
        };
        if (agreedAmount !== null) body.amount = agreedAmount;
        if (body.actor) sessionStorage.setItem('archta_admin_actor', body.actor);
        err.hidden = true;
        saveBtn.disabled = true; saveBtn.textContent = 'Saving…';
        api('/workspaces/' + orgId + '/plan', { method: 'PUT', body: body }).then(function (result) {
          toast(result.unchanged ? 'Nothing changed — no ledger entry written.' : 'Plan saved and recorded in the ledger.', 'ok');
          close();
          renderWorkspaces().catch(function () {});
        }).catch(function (e) { fail(e.message); });
      });
    }).catch(function (e) { overlay.querySelector('.modal-body').innerHTML = '<div class="empty">' + esc(e.message) + '</div><div class="modal-foot"><button class="btn" id="pf-close">Close</button></div>'; var c = document.getElementById('pf-close'); if (c) c.addEventListener('click', close); });
  }

  function describeState(st) {
    if (!st) return '—';
    return esc(st.plan) + ' · ' + esc(st.billing_period || '') + ' · ' + naira(st.monthly_amount) + '/mo · ' + esc(st.status || '') +
      (st.renewal_date ? ' · renews ' + esc(st.renewal_date) : '') + (st.founding_lock ? ' · founding lock' : '');
  }
  function openPlanLedger(orgId, name) {
    api('/workspaces/' + orgId + '/plan/ledger').then(function (rows) {
      openModal({
        title: 'Plan history — ' + name,
        okOnly: true,
        body: rows.length
          ? '<div class="table-wrap"><table class="data"><thead><tr><th>When</th><th>Who</th><th>From</th><th>To</th><th>Reason</th></tr></thead><tbody>' +
              rows.map(function (r) {
                return '<tr><td>' + fmtDate(r.created_at) + '</td><td>' + esc(r.changed_by) + '</td><td>' + describeState(r.from_state) + '</td><td>' +
                  describeState(r.to_state) + '<div class="muted">' + esc((r.changed_fields || []).join(', ')) + '</div></td><td>' + esc(r.reason) + '</td></tr>';
              }).join('') + '</tbody></table></div>'
          : '<div class="empty">No plan changes recorded. This workspace is on the default pilot.</div>',
      });
    }).catch(function (err) { toast(err.message, 'err'); });
  }

  var INACTIVE_THRESHOLD_MS = 7 * 24 * 60 * 60 * 1000;
  function isWorkspaceInactive(w) {
    return !w.owner_last_login || (Date.now() - new Date(w.owner_last_login).getTime()) > INACTIVE_THRESHOLD_MS;
  }

  function workspaceRow(w) {
    var isOpen = openWorkspaceId === w.organization_id;
    var rows = '<tr data-ws-row="' + esc(w.organization_id) + '" class="is-clickable">' +
      '<td>' + esc(w.name) + '</td>' +
      '<td>' + esc(w.owner_email || '—') + '</td>' +
      '<td>' + planCell(w.plan_info) + '</td>' +
      '<td>' + timeAgo(w.owner_last_login) +
        (isWorkspaceInactive(w) ? ' <span class="badge warn">Inactive</span>' : '') + '</td>' +
      '<td class="mono">' + esc(w.buyer_count) + '</td>' +
      '<td>' + timeAgo(w.brief_last_generated_at) + '</td>' +
      '<td>' + badge(w.whatsapp_configured, 'On', 'Off') + '</td>' +
      '<td>' + badge(w.paystack_configured, 'On', 'Off') + '</td>' +
      '<td><button class="btn sm" data-impersonate="' + esc(w.organization_id) + '" data-name="' + esc(w.name) + '">Impersonate</button></td>' +
      '</tr>';

    if (isOpen) {
      rows += '<tr class="detail-row"><td colspan="9"><div class="detail-grid">' +
        detail('Created', fmtDate(w.created_at)) +
        detail('Members', w.member_count) +
        detail('Projects', w.project_count) +
        detail('Units', w.unit_count) +
        detail('Reservations', w.reservation_count) +
        detail('Payments', w.payment_count) +
        detail('Agent actions (7d)', w.agent_actions_7d) +
        detail('Organization id', w.organization_id) +
        '</div>' +
        planBlock(w) +
        onboardingBlock(onboardingCache[w.organization_id]) +
        '<div class="onboarding-block">' +
          '<div class="k">Quick actions</div>' +
          '<button class="btn sm" data-send-test-brief="' + esc(w.organization_id) + '">Send test brief</button>' +
          '<button class="btn sm" data-reset-brief-cache="' + esc(w.organization_id) + '">Reset brief cache</button>' +
          '<button class="btn sm" data-toggle-powered-by="' + esc(w.organization_id) + '" data-show="' + (w.show_powered_by === false ? 'true' : 'false') + '">' +
            (w.show_powered_by === false ? 'Show “Powered by Archta”' : 'Hide “Powered by Archta”') + '</button>' +
        '</div>' +
        '</td></tr>';
    }
    return rows;
  }

  // SECTION 23 — the same checklist the workspace's own dashboard shows,
  // read-only here: this is what an operator checks before a support call
  // ("have they even added a buyer yet?").
  function onboardingBlock(data) {
    if (!data) return '<div class="onboarding-block"><div class="k">Onboarding</div><div class="muted">Loading…</div></div>';
    var pct = Math.round((data.completed_count / data.total_count) * 100);
    var bucket = 'onboarding-bar-' + PROGRESS_WIDTH_CLASSES[Math.round(pct / 10)];
    return '<div class="onboarding-block">' +
      '<div class="k">Onboarding — ' + data.completed_count + '/' + data.total_count + '</div>' +
      '<div class="onboarding-bar-track"><div class="onboarding-bar ' + bucket + '"></div></div>' +
      '<ul class="onboarding-steps">' +
        data.steps.map(function (s) {
          return '<li class="' + (s.done ? 'done' : '') + '">' + (s.done ? '✓' : '○') + ' ' + esc(s.label) + '</li>';
        }).join('') +
      '</ul>' +
    '</div>';
  }

  function detail(label, value) {
    return '<div><div class="k">' + esc(label) + '</div><div class="v mono">' + esc(value) + '</div></div>';
  }

  function badge(on, onLabel, offLabel) {
    return '<span class="badge ' + (on ? 'good' : 'off') + '">' + esc(on ? onLabel : offLabel) + '</span>';
  }

  function impersonate(orgId, name) {
    api('/workspaces/' + orgId + '/impersonate', { method: 'POST' }).then(function (result) {
      // realestate.js's own session storage keys (its TOKEN_KEY/WORKSPACE_KEY
      // constants) are 'archta.token' / 'archta.workspace', not 're_token' —
      // this snippet used the wrong key for the token entirely, so pasting
      // it and reloading left the app exactly as signed-out as before,
      // silently. archta.workspace is set too, not just the token: without
      // it, an owner who belongs to more than one workspace would sign in
      // to whichever membership resolves oldest-first rather than the
      // workspace this modal actually names.
      var instructions =
        'localStorage.setItem("archta.token", "' + result.token + '"); ' +
        'localStorage.setItem("archta.workspace", "' + orgId + '"); location.reload();';
      return navigator.clipboard.writeText(instructions).then(function () {
        openModal({
          title: 'Impersonation token copied',
          body:
            '<p>A ' + Math.round((result.expires_in_seconds || 1800) / 60) + '-minute token for <b>' + esc(result.user_email) + '</b> (' + esc(name) + ') is on your clipboard as a ready-to-run snippet.</p>' +
            '<p>Open the app, open the browser console (F12), paste it, and press Enter. You will be signed in as this workspace\'s owner until the token expires. ' +
              'Everything you do is recorded as yours, the app shows a banner, and the owner\'s password, email, two-factor sign-in and ownership cannot be changed.</p>' +
            '<p>' + (result.owner_notified_by === 'email' ? 'The owner was emailed.'
              : result.owner_notified_by === 'in_app' ? 'The owner could not be emailed, so they were sent an in-app notification.'
              : 'The owner could not be notified — tell them yourself.') + '</p>' +
            '<div class="password-box mono password-box-small">' + esc(instructions) + '</div>',
          okOnly: true,
        });
      });
    }).catch(function (err) { toast(err.message, 'err'); });
  }

  // ── Users ──────────────────────────────────────────────────────────────
  var usersCache = [];

  var usersGuard = staleGuard();
  function renderUsers() {
    var mine = usersGuard.start();
    return api('/users').then(function (rows) {
      if (usersGuard.isStale(mine)) return;
      usersCache = rows;
      paintUsers('');
    });
  }

  function paintUsers(filterText) {
    var filtered = usersCache.filter(function (u) {
      if (!filterText) return true;
      var hay = ((u.full_name || '') + ' ' + u.email).toLowerCase();
      return hay.indexOf(filterText.toLowerCase()) !== -1;
    });

    view.innerHTML =
      pageTitleRow('Users') +
      '<div class="filter-row"><input class="search-input" id="user-search" placeholder="Search by name or email…" value="' + esc(filterText) + '"></div>' +
      '<p class="muted">Showing ' + filtered.length + ' user' + (filtered.length === 1 ? '' : 's') + '</p>' +
      '<div class="table-wrap"><table class="data"><thead><tr>' +
        '<th>Name</th><th>Email</th><th>Workspace</th><th>Role</th><th>Created</th><th>Last login</th><th></th>' +
      '</tr></thead><tbody>' +
      (filtered.length ? filtered.map(userRow).join('') : '<tr><td colspan="7"><div class="empty">No users match.</div></td></tr>') +
      '</tbody></table></div>';

    document.getElementById('user-search').addEventListener('input', function (e) { paintUsers(e.target.value); });
    var input = document.getElementById('user-search');
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);

    Array.prototype.forEach.call(document.querySelectorAll('[data-reset]'), function (btn) {
      btn.addEventListener('click', function () { resetPassword(btn.dataset.reset, btn.dataset.email); });
    });
    Array.prototype.forEach.call(document.querySelectorAll('[data-delete-user]'), function (btn) {
      btn.addEventListener('click', function () { confirmDeleteUser(btn.dataset.deleteUser, btn.dataset.email); });
    });
  }

  function userRow(u) {
    return '<tr>' +
      '<td>' + esc(u.full_name || '—') + '</td>' +
      '<td>' + esc(u.email) + '</td>' +
      '<td>' + esc(u.workspace_name) + '</td>' +
      '<td>' + esc(u.role) + '</td>' +
      '<td>' + fmtDate(u.created_at) + '</td>' +
      '<td>' + timeAgo(u.last_login_at) + '</td>' +
      '<td>' +
        '<button class="btn sm" data-reset="' + esc(u.id) + '" data-email="' + esc(u.email) + '">Reset password</button>' +
        '<button class="btn sm danger" data-delete-user="' + esc(u.id) + '" data-email="' + esc(u.email) + '">Delete</button>' +
      '</td>' +
      '</tr>';
  }

  function resetPassword(userId, email) {
    api('/users/' + userId + '/reset-password', { method: 'POST' }).then(function (result) {
      openModal({
        title: 'Password reset',
        body:
          '<p>New password for <b>' + esc(result.email) + '</b>. This is shown once — copy it now.</p>' +
          '<div class="password-box"><span class="mono" id="new-pw">' + esc(result.password) + '</span>' +
          '<button class="btn sm" id="copy-pw">Copy</button></div>',
        okOnly: true,
        onOpen: function () {
          document.getElementById('copy-pw').addEventListener('click', function () {
            navigator.clipboard.writeText(result.password);
            toast('Copied.', 'ok');
          });
        },
      });
    }).catch(function (err) { toast(err.message, 'err'); });
  }

  function confirmDeleteUser(userId, email) {
    openModal({
      title: 'Hard delete ' + email + '?',
      body:
        '<p>This permanently deletes the user row. If they are the last active member of a workspace ' +
        '(including their own solo account), that entire workspace — every buyer, payment, project and ' +
        'document in it — is permanently deleted too. <b>This cannot be undone; there is no soft-delete, ' +
        'no bin, no restore.</b></p>',
      confirmLabel: 'Permanently delete',
      danger: true,
      onConfirm: function () {
        return api('/users/' + userId, { method: 'DELETE' }).then(function (result) {
          toast('Deleted ' + result.deleted_user + (result.workspaces_wiped ? ' and ' + result.workspaces_wiped + ' workspace(s)' : '') + '.', 'ok');
          return renderUsers();
        });
      },
    });
  }

  // ── Sign-ups (migrations/134) ──────────────────────────────────────────
  // A new sign-up's workspace waits here until approved. Approving assigns the pilot plan;
  // rejecting needs a reason (kept for the platform team, never shown to the applicant) and
  // blocks the address. Every decision is written to re_admin_actions.
  var signupsGuard = staleGuard();

  function renderSignups() {
    var mine = signupsGuard.start();
    return Promise.all([
      api('/signups/summary'),
      api('/signups?status=pending'),
      api('/signups?status=decided&limit=50'),
      api('/signup-blocks?limit=100'),
    ]).then(function (r) {
      if (signupsGuard.isStale(mine)) return;
      paintSignups(r[0], r[1], r[2], r[3]);
      refreshSignupCount();
    });
  }

  function emailOutcome(status, error) {
    if (status === 'sent') return '<span class="badge good">Emailed</span>';
    if (!status) return '<span class="badge off">—</span>';
    return '<span class="badge bad" title="' + esc(error || '') + '">Not emailed</span>';
  }

  function paintSignups(summary, pending, decided, blocks) {
    var notify = (summary && summary.notify) || {};
    var unavailable = summary && summary.available === false;
    var warn = '';
    if (unavailable) {
      warn = '<div class="notice-warn">Sign-up approval is not set up on this database yet: apply migrations/134_signup_approval.sql. Until then every new account opens at once, as before.</div>';
    } else if (!notify.configured) {
      warn = '<div class="notice-warn">' + esc(notify.problem || 'New sign-ups are not emailed.') + ' The count on Sign-ups in the menu is the only signal: check here.</div>';
    } else if (notify.undelivered > 0) {
      warn = '<div class="notice-warn">' + notify.undelivered + ' new sign-up notice' + (notify.undelivered === 1 ? ' was' : 's were') +
        ' not delivered by email (see "Notice" below). The count on Sign-ups in the menu is the signal to rely on.</div>';
    }
    var p = (pending && pending.rows) || [];
    var d = (decided && decided.rows) || [];
    var b = (blocks && blocks.rows) || [];
    view.innerHTML =
      pageTitleRow('Sign-ups') + warn +
      '<div class="card"><div class="card-head"><h2>Waiting for approval (' + p.length + ')</h2></div><div class="card-body">' +
      '<div class="table-wrap"><table class="data"><thead><tr>' +
        '<th>Name</th><th>Email</th><th>Company</th><th>Signed up</th><th>IP</th><th>Notice</th><th></th>' +
      '</tr></thead><tbody>' +
      (p.length ? p.map(function (s) {
        return '<tr>' +
          '<td>' + esc(s.full_name || '—') + (s.method === 'google' ? ' <span class="muted">(Google)</span>' : '') + '</td>' +
          '<td>' + esc(s.email) + '</td>' +
          '<td>' + esc(s.company_name || '—') + '</td>' +
          '<td>' + fmtDate(s.created_at) + '</td>' +
          '<td class="mono">' + esc(s.ip || '—') + '</td>' +
          '<td>' + emailOutcome(s.admin_email_status, s.admin_email_error) + '</td>' +
          '<td>' +
            '<button class="btn sm primary" type="button" data-approve="' + esc(s.user_id) + '" data-email="' + esc(s.email) + '">Approve</button> ' +
            '<button class="btn sm danger" type="button" data-reject="' + esc(s.user_id) + '" data-email="' + esc(s.email) + '">Reject</button>' +
          '</td></tr>';
      }).join('') : '<tr><td colspan="7"><div class="empty">Nobody is waiting.</div></td></tr>') +
      '</tbody></table></div></div></div>' +
      '<div class="card"><div class="card-head"><h2>Recent decisions</h2></div><div class="card-body">' +
      '<div class="table-wrap"><table class="data"><thead><tr>' +
        '<th>Name</th><th>Email</th><th>Company</th><th>Decision</th><th>When</th><th>Reason</th><th>Applicant told</th>' +
      '</tr></thead><tbody>' +
      (d.length ? d.map(function (s) {
        var label = s.decision === 'approved' ? '<span class="badge good">Approved</span>'
          : s.decision === 'rejected' ? '<span class="badge bad">Rejected</span>'
          : '<span class="badge off">Joined by invitation</span>';
        return '<tr>' +
          '<td>' + esc(s.full_name || '—') + '</td>' +
          '<td>' + esc(s.email) + '</td>' +
          '<td>' + esc(s.company_name || '—') + '</td>' +
          '<td>' + label + '</td>' +
          '<td>' + fmtDate(s.decided_at) + '</td>' +
          '<td>' + esc(s.reason || '—') + '</td>' +
          '<td>' + (s.decision === 'invited' ? '<span class="badge off">—</span>' : emailOutcome(s.applicant_email_status, s.applicant_email_error)) + '</td>' +
          '</tr>';
      }).join('') : '<tr><td colspan="7"><div class="empty">No decisions yet.</div></td></tr>') +
      '</tbody></table></div></div></div>' +
      '<div class="card"><div class="card-head"><h2>Blocked addresses</h2></div><div class="card-body">' +
      '<p class="muted">A rejected address cannot sign up again (an invitation still works). Stored as a fingerprint, not the address.</p>' +
      '<div class="table-wrap"><table class="data"><thead><tr>' +
        '<th>Address</th><th>Reason</th><th>Blocked</th><th>Status</th><th></th>' +
      '</tr></thead><tbody>' +
      (b.length ? b.map(function (x) {
        return '<tr>' +
          '<td class="mono">' + esc(x.email_hint || '—') + '</td>' +
          '<td>' + esc(x.reason) + '</td>' +
          '<td>' + fmtDate(x.created_at) + '</td>' +
          '<td>' + (x.lifted_at ? '<span class="badge off" title="' + esc(x.lift_reason || '') + '">Lifted ' + esc(fmtDate(x.lifted_at)) + '</span>' : '<span class="badge bad">Blocked</span>') + '</td>' +
          '<td>' + (x.lifted_at ? '' : '<button class="btn sm" type="button" data-lift="' + esc(x.id) + '" data-hint="' + esc(x.email_hint || '') + '">Lift</button>') + '</td>' +
          '</tr>';
      }).join('') : '<tr><td colspan="5"><div class="empty">No blocked addresses.</div></td></tr>') +
      '</tbody></table></div></div></div>';

    Array.prototype.forEach.call(document.querySelectorAll('[data-approve]'), function (btn) {
      btn.addEventListener('click', function () { confirmSignup('approve', btn.dataset.approve, btn.dataset.email); });
    });
    Array.prototype.forEach.call(document.querySelectorAll('[data-reject]'), function (btn) {
      btn.addEventListener('click', function () { confirmSignup('reject', btn.dataset.reject, btn.dataset.email); });
    });
    Array.prototype.forEach.call(document.querySelectorAll('[data-lift]'), function (btn) {
      btn.addEventListener('click', function () { confirmLift(btn.dataset.lift, btn.dataset.hint); });
    });
  }

  function actorField() {
    return '<label class="field"><span>Your name (recorded with the decision)</span>' +
      '<input class="input" id="su-actor" maxlength="60" value="' + esc(sessionStorage.getItem('archta_admin_actor') || '') + '"></label>';
  }

  function readActor() {
    var actor = (document.getElementById('su-actor').value || '').trim();
    if (actor) sessionStorage.setItem('archta_admin_actor', actor);
    return actor || undefined;
  }

  function confirmSignup(kind, userId, email) {
    var rejecting = kind === 'reject';
    openModal({
      title: (rejecting ? 'Reject ' : 'Approve ') + email + '?',
      body: rejecting
        ? '<p>Their workspace stays closed and the address is blocked from signing up again. They are emailed that it was not approved, if email can reach them.</p>' +
          '<label class="field"><span>Reason (required)</span><textarea class="input" id="su-reason" rows="3" maxlength="1000"></textarea></label>' +
          '<p class="field-note">Kept for the platform team. It is not shown or emailed to the applicant.</p>' + actorField()
        : '<p>Their workspace opens on their next request, on the pilot plan. They are emailed that it is approved, if email can reach them.</p>' + actorField(),
      confirmLabel: rejecting ? 'Reject' : 'Approve',
      danger: rejecting,
      onConfirm: function () {
        var body = { actor: readActor() };
        if (rejecting) {
          body.reason = (document.getElementById('su-reason').value || '').trim();
          if (!body.reason) return Promise.reject(new Error('A reason is required to reject a sign-up.'));
        }
        return api('/signups/' + encodeURIComponent(userId) + '/' + kind, { method: 'POST', body: body }).then(function (r) {
          var told = r.applicant_email === 'sent' ? ' They were emailed.' : ' They could not be emailed (' + (r.applicant_email_reason || r.applicant_email) + ').';
          toast((rejecting ? 'Rejected ' : 'Approved ') + email + '.' + (r.plan_assigned ? ' Pilot plan assigned.' : '') + told, 'ok');
          return renderSignups();
        });
      },
    });
  }

  function confirmLift(id, hint) {
    openModal({
      title: 'Lift the block on ' + (hint || 'this address') + '?',
      body: '<p>The address can sign up again; a new sign-up waits for approval as usual.</p>' +
        '<label class="field"><span>Reason (required)</span><textarea class="input" id="su-reason" rows="2" maxlength="1000"></textarea></label>' + actorField(),
      confirmLabel: 'Lift block',
      onConfirm: function () {
        var reason = (document.getElementById('su-reason').value || '').trim();
        if (!reason) return Promise.reject(new Error('A reason is required to lift a block.'));
        return api('/signup-blocks/' + encodeURIComponent(id) + '/lift', { method: 'POST', body: { reason: reason, actor: readActor() } }).then(function () {
          toast('Block lifted.', 'ok');
          return renderSignups();
        });
      },
    });
  }

  // ── Agents ─────────────────────────────────────────────────────────────
  var agentFilters = { org: '', agent: '', outcome: '' };

  function renderAgents() {
    return loadAgents();
  }

  // Bumped on every call and checked when a response lands — typing in
  // #agent-org now fires one request per keystroke (see the 'input'
  // listener below), so an earlier, slower response landing after a later,
  // faster one must not overwrite the screen with stale results.
  var agentLoadToken = 0;

  function loadAgents() {
    var token = ++agentLoadToken;
    var qs = [];
    if (agentFilters.org) qs.push('org=' + encodeURIComponent(agentFilters.org));
    if (agentFilters.agent) qs.push('agent=' + encodeURIComponent(agentFilters.agent));
    if (agentFilters.outcome) qs.push('outcome=' + encodeURIComponent(agentFilters.outcome));
    return api('/agents' + (qs.length ? '?' + qs.join('&') : '')).then(function (rows) {
      if (token !== agentLoadToken) return;
      view.innerHTML =
        pageTitleRow('Agent actions') +
        '<div class="filter-row">' +
          '<input class="search-input" id="agent-org" placeholder="Filter by org name/id…" value="' + esc(agentFilters.org) + '">' +
          '<select class="filter" id="agent-name-filter">' +
            '<option value="">All agents</option>' +
            ['collections', 'document', 'sales', 'finance', 'market-intel'].map(function (a) {
              return '<option value="' + a + '"' + (agentFilters.agent === a ? ' selected' : '') + '>' + a + '</option>';
            }).join('') +
          '</select>' +
          '<select class="filter" id="agent-outcome-filter">' +
            '<option value="">All outcomes</option>' +
            '<option value="success"' + (agentFilters.outcome === 'success' ? ' selected' : '') + '>Success</option>' +
            '<option value="failed"' + (agentFilters.outcome === 'failed' ? ' selected' : '') + '>Failed</option>' +
          '</select>' +
          '<span class="muted">' + rows.length + ' row(s), last 500</span>' +
        '</div>' +
        '<div class="table-wrap"><table class="data"><thead><tr>' +
          '<th>Agent</th><th>Org</th><th>Buyer</th><th>Action</th><th>Outcome</th><th>When</th>' +
        '</tr></thead><tbody>' +
        (rows.length ? rows.map(function (r) {
          return '<tr>' +
            '<td>' + esc(r.agent_name) + '</td>' +
            '<td>' + esc(r.org_name) + '</td>' +
            '<td>' + esc(r.customer_name || '—') + '</td>' +
            '<td>' + esc(r.action_type) + '</td>' +
            // AUDIT FIX (AD5) — badge() already runs its label through esc()
            // internally; wrapping r.outcome in esc() here too double-escaped
            // it (an outcome value carrying an '&' or similar printed as the
            // literal entity "&amp;" instead of the character itself).
            '<td>' + badge(r.outcome === 'success', 'Success', r.outcome) + '</td>' +
            '<td>' + timeAgo(r.created_at) + '<span class="cell-sub mono">' + fmtDate(r.created_at) + '</span></td>' +
            '</tr>';
        }).join('') : '<tr><td colspan="6"><div class="empty">No agent actions match.</div></td></tr>') +
        '</tbody></table></div>';

      // Same focus/cursor restore paintWorkspaces/paintUsers already do for
      // their own live-as-you-type search boxes — every keystroke here now
      // rebuilds this whole section's innerHTML (including this input), so
      // without this the field would lose focus after every character.
      var orgInput = document.getElementById('agent-org');
      orgInput.focus();
      orgInput.setSelectionRange(orgInput.value.length, orgInput.value.length);

      // AUDIT FIX (AD2) — loadAgents() returns the api() promise with
      // nothing attached to it here; a failure (a 401, a dropped
      // connection) used to become an unhandled rejection with no 401
      // redirect, no toast, and nothing reaching the Errors tab.
      orgInput.addEventListener('input', function (e) {
        agentFilters.org = e.target.value;
        loadAgents().catch(handleActionError);
      });
      document.getElementById('agent-name-filter').addEventListener('change', function (e) {
        agentFilters.agent = e.target.value;
        loadAgents().catch(handleActionError);
      });
      document.getElementById('agent-outcome-filter').addEventListener('change', function (e) {
        agentFilters.outcome = e.target.value;
        loadAgents().catch(handleActionError);
      });
    });
  }

  // ── Notifications ──────────────────────────────────────────────────────
  // A failed notification's recipient is a real buyer's phone number or
  // email, and this table is otherwise plain, unmasked PII sitting in the
  // admin dashboard for anyone holding ADMIN_SECRET to read — masking it
  // here keeps "which channel is failing and why" visible (the actual
  // point of this table) without the full address/number attached to it.
  function maskRecipient(recipient) {
    var value = String(recipient || '').trim();
    if (!value) return '—';

    var atIndex = value.indexOf('@');
    if (atIndex !== -1) {
      var local = value.slice(0, atIndex);
      var domain = value.slice(atIndex); // includes the '@'
      return local.slice(0, 3) + '***' + domain;
    }

    var digits = value.replace(/\D/g, '');
    if (!digits) return '***';
    return '***' + digits.slice(-4);
  }

  var notificationsGuard = staleGuard();
  function renderNotifications() {
    var mine = notificationsGuard.start();
    return api('/notifications').then(function (d) {
      if (notificationsGuard.isStale(mine)) return;
      var byType = Object.keys(d.by_type || {}).map(function (k) {
        return kpi(k, d.by_type[k]);
      }).join('');

      view.innerHTML =
        pageTitleRow('Notifications') +
        '<div class="kpi-grid">' +
          kpi('Total sent', d.total_sent) +
          kpi('Total failed', d.total_failed) +
          kpi('Failed rate', d.failed_rate + '%') +
        '</div>' +
        (byType ? '<div class="kpi-grid">' + byType + '</div>' : '') +
        '<div class="card"><div class="card-head"><h2>Last 100 failed</h2></div>' +
        '<div class="table-wrap"><table class="data"><thead><tr><th>Channel</th><th>Recipient</th><th>Reason</th><th>When</th></tr></thead><tbody>' +
        (d.recent_failures.length ? d.recent_failures.map(function (f) {
          return '<tr><td>' + esc(f.channel) + '</td><td class="mono">' + esc(maskRecipient(f.recipient)) + '</td>' +
            '<td>' + esc(f.error || '—') + '</td><td>' + timeAgo(f.created_at) + '</td></tr>';
        }).join('') : '<tr><td colspan="4"><div class="empty">No failures recorded.</div></td></tr>') +
        '</tbody></table></div></div>';
    });
  }

  // ── Health ─────────────────────────────────────────────────────────────
  var healthCache = null;
  var migrationSortUnappliedFirst = false;

  var healthGuard = staleGuard();
  function renderHealth() {
    var mine = healthGuard.start();
    return Promise.all([
      api('/health'),
      api('/plan-health').catch(function () { return null; }),
      api('/alerts').catch(function () { return null; }),
    ]).then(function (res) {
      if (healthGuard.isStale(mine)) return;
      healthCache = res[0];
      healthCache.plan_health = res[1];
      healthCache.alerts = res[2];
      paintHealth();
    });
  }

  // ── Alerts (Batch I, migrations/135) ───────────────────────────────────
  var ALERT_EMAIL_LABELS = {
    sent: 'Emailed', failed: 'Email failed', skipped: 'Not emailed', capped: 'Over the hourly cap: in the digest', claimed: 'Sending',
  };
  var alertsChecking = false;

  function severityBadge(s) {
    return '<span class="badge ' + (s === 'critical' ? 'bad' : 'warn') + '">' + (s === 'critical' ? 'Critical' : 'Warning') + '</span>';
  }

  function alertsCard(a) {
    var head = '<div class="card-head"><h2>Alerts</h2>' +
      '<button class="btn sm" id="btn-alerts-check"' + (alertsChecking ? ' disabled' : '') + '>' + (alertsChecking ? 'Checking…' : 'Check now') + '</button></div>';
    if (!a) return '<div class="card">' + head + '<div class="card-body"><p class="muted">The alerts could not be loaded.</p></div></div>';
    if (a.available === false) {
      return '<div class="card">' + head + '<div class="card-body"><div class="notice-warn">Alerts are not set up on this database yet: apply migrations/135_platform_alerts.sql. Until then nothing is checked or emailed.</div></div></div>';
    }
    var notes = '';
    if (a.email && !a.email.configured) {
      notes += '<div class="notice-warn">' + esc(a.email.problem || 'Alerts are not emailed.') + ' Alerts still show here, and the count on Health in the menu: check this page.</div>';
    } else if (a.email && a.email.undelivered_24h > 0) {
      notes += '<div class="notice-warn">' + a.email.undelivered_24h + ' alert' + (a.email.undelivered_24h === 1 ? ' was' : 's were') +
        ' not emailed in the last 24 hours (failed, or over the hourly cap). They are listed here and in the daily digest.</div>';
    }
    if (a.cron && !a.cron.enabled) {
      notes += '<div class="notice-warn">Scheduled checks are off on this server (RE_DISABLE_CRON): alerts update only when "Check now" is pressed, and no digest is sent from here.</div>';
    }
    if (a.cron && a.cron.jobs && a.cron.jobs.status === 'not_started') {
      notes += '<div class="notice-warn">Scheduled jobs are not running on this server: ' + esc(a.cron.jobs.reason || 'no schedule is registered') + '</div>';
    }
    var ping = a.ping && a.ping.configured
      ? 'Dead-man\'s switch: ' + (a.ping.last_at ? 'last ping ' + timeAgo(a.ping.last_at) + ' from this server, ' + (a.ping.ok ? 'answered OK' : 'failed (' + esc(a.ping.detail || 'no answer') + ')') : 'no ping from this server yet') + '.'
      : 'Dead-man\'s switch: not configured (HEALTHCHECK_PING_URL).';
    var digest = a.last_digest ? 'Last daily digest: ' + esc(a.last_digest.digest_day) + ' (' + esc(a.last_digest.status) + ').' : 'No daily digest yet (08:30 Lagos).';
    var open = a.open || [];
    var resolved = a.resolved || [];
    var openRows = open.length ? open.map(function (x) {
      var action = x.status === 'acknowledged'
        ? '<span class="muted">Acknowledged' + (x.acknowledged_by ? ' by ' + esc(x.acknowledged_by) : '') + ', ' + esc(timeAgo(x.acknowledged_at)) + '</span>'
        : '<button class="btn sm" type="button" data-ack-alert="' + esc(x.id) + '" data-title="' + esc(x.title) + '">Acknowledge</button>';
      return '<tr><td>' + severityBadge(x.severity) + '</td>' +
        '<td><strong>' + esc(x.title) + '</strong><div class="muted">' + esc(x.detail || '') + '</div></td>' +
        '<td>' + esc(fmtDate(x.first_seen_at)) + '<div class="muted">last ' + esc(timeAgo(x.last_seen_at)) + ', ' + x.occurrences + '×</div></td>' +
        '<td>' + esc(ALERT_EMAIL_LABELS[x.email_status] || '—') + '</td>' +
        '<td>' + action + '</td></tr>';
    }).join('') : '<tr><td colspan="5" class="empty">Nothing is open.</td></tr>';
    var resolvedRows = resolved.length ? resolved.map(function (x) {
      return '<tr><td>' + severityBadge(x.severity) + '</td><td>' + esc(x.title) + '</td><td>' + esc(fmtDate(x.first_seen_at)) + '</td><td>' + esc(timeAgo(x.resolved_at)) + '</td></tr>';
    }).join('') : '<tr><td colspan="4" class="empty">None in the last 24 hours.</td></tr>';
    return '<div class="card">' + head + '<div class="card-body">' + notes +
      '<p class="field-note">' + ping + ' ' + digest + ' An alert is emailed once when it opens (at most ' + esc(String(a.limits ? a.limits.emails_per_hour : '')) + ' an hour) and resolves by itself once its check passes.</p>' +
      '<div class="table-wrap"><table class="data"><thead><tr><th>Severity</th><th>Alert</th><th>Since</th><th>Email</th><th></th></tr></thead><tbody>' + openRows + '</tbody></table></div>' +
      '<h3 class="subhead">Resolved in the last 24 hours</h3>' +
      '<div class="table-wrap"><table class="data"><thead><tr><th>Severity</th><th>Alert</th><th>Opened</th><th>Resolved</th></tr></thead><tbody>' + resolvedRows + '</tbody></table></div>' +
      '</div></div>';
  }

  function wireAlerts() {
    var check = document.getElementById('btn-alerts-check');
    if (check) check.addEventListener('click', function () {
      if (alertsChecking) return;
      alertsChecking = true;
      paintHealth();
      api('/alerts/check', { method: 'POST' }).then(function (r) {
        alertsChecking = false;
        toast(r.available === false ? 'Alerts are not set up on this database yet.' :
          'Checked: ' + r.firing + ' firing, ' + r.opened + ' new, ' + r.resolved + ' resolved.', 'ok');
        refreshAlertCount();
        return renderHealth();
      }).catch(function (err) {
        alertsChecking = false;
        paintHealth();
        handleActionError(err);
      });
    });
    Array.prototype.forEach.call(document.querySelectorAll('[data-ack-alert]'), function (btn) {
      btn.addEventListener('click', function () {
        var id = btn.dataset.ackAlert;
        openModal({
          title: 'Acknowledge this alert?',
          body: '<p>' + esc(btn.dataset.title || '') + '</p><p>It stays on this page until its check passes, and is not emailed again. Acknowledging says someone is on it.</p>' + actorField(),
          confirmLabel: 'Acknowledge',
          onConfirm: function () {
            var actor = readActor();
            return api('/alerts/' + encodeURIComponent(id) + '/acknowledge', { method: 'POST', body: { actor: actor } }).then(function () {
              toast('Alert acknowledged.', 'ok');
              refreshAlertCount();
              return renderHealth();
            });
          },
        });
      });
    });
  }

  // AI EVALUATION SYSTEM — "AI Accuracy". Not fetched automatically with the
  // rest of Health: GET /ai-evaluation reseeds a synthetic workspace and
  // asks Archta Intelligence every case in tests/ai-evaluation/cases.js for
  // real, so every run costs actual OpenAI calls. aiEvalCache stays null
  // until an admin explicitly clicks "Run AI evaluation" below, and holds
  // the last run's results (not re-fetched on every Health repaint) until
  // they click it again.
  var aiEvalCache = null;
  var aiEvalRunning = false;

  function aiAccuracyCard() {
    var body;
    if (aiEvalRunning) {
      body = '<p class="muted">Running evaluation cases against a synthetic workspace — this calls OpenAI for real and can take a little while…</p>';
    } else if (!aiEvalCache) {
      body = '<p class="muted">Not run yet this session. Each run reseeds a small synthetic workspace and asks Archta Intelligence real questions against it.</p>';
    } else {
      body =
        '<div class="kpi-grid">' +
          kpi('Passed', aiEvalCache.pass_count + ' / ' + aiEvalCache.total) +
          kpi('Last run', fmtDate(aiEvalCache.ran_at)) +
        '</div>' +
        '<div class="table-wrap"><table class="data"><thead><tr>' +
          '<th>Case</th><th>Result</th><th>Answer produced</th><th>Expected reasoning</th>' +
        '</tr></thead><tbody>' +
        aiEvalCache.results.map(function (r) {
          return '<tr><td>' + esc(r.question) +
            (r.missing_data_keys.length ? '<div class="muted">Missing context: ' + esc(r.missing_data_keys.join(', ')) + '</div>' : '') +
            (r.matched_forbidden_claims.length ? '<div class="muted">Forbidden phrase found: ' + esc(r.matched_forbidden_claims.join(', ')) + '</div>' : '') +
            '</td>' +
            '<td>' + badge(r.passed, 'Pass', 'Fail') + '<div class="muted">' + esc(r.generated_by) + '</div></td>' +
            '<td>' + esc(r.actual_answer) + '</td>' +
            '<td class="muted">' + esc(r.expected_reasoning) + '</td>' +
            '</tr>';
        }).join('') +
        '</tbody></table></div>';
    }

    return '<div class="card"><div class="card-head"><h2>AI Accuracy</h2>' +
        '<button class="btn sm" id="btn-run-ai-eval"' + (aiEvalRunning ? ' disabled' : '') + '>' +
          (aiEvalRunning ? 'Running…' : 'Run AI evaluation') +
        '</button>' +
      '</div>' + body + '</div>';
  }

  // One row per scheduled job (adminService.health → cron_jobs): when it last
  // ran and how it ended. A run whose workspaces partly failed must not read as
  // clean, so the result comes from re_cron_runs.errors, not from "it finished".
  var CRON_JOB_LABELS = {
    daily_brief: 'Daily brief (07:00)',
    evening_sweep: 'Post-cutoff sweep (18:05)',
    scheduled_messages: 'Scheduled messages (hourly)',
    scheduled_campaigns: 'Scheduled campaigns (hourly)',
    outright_pay_by: 'Outright pay-by check (18:05 and 07:00)'
  };

  function cronRunResult(run) {
    if (!run) return { tone: 'off', label: 'Never run', lines: [] };
    var lines = [];
    var tone = 'good';
    var label = 'OK';
    var errors = Array.isArray(run.errors) ? run.errors : [];
    errors.forEach(function (e) {
      if (typeof e === 'string') {
        tone = 'bad'; label = 'Failed'; lines.push(e);
      } else if (e && e.type === 'enumeration_failed') {
        tone = 'bad'; label = 'Failed'; lines.push('Could not list workspaces: ' + e.message);
      } else if (e && e.type === 'workspaces') {
        if (e.failed > 0) {
          tone = 'bad'; label = e.failed + ' of ' + e.total + ' workspaces failed';
          (e.failed_ids || []).slice(0, 10).forEach(function (id) {
            lines.push(id + ' — ' + ((e.failed_steps && e.failed_steps[id]) || []).join(', '));
          });
          var more = (e.failed_ids || []).length - 10 + (e.failed_ids_omitted || 0);
          if (more > 0) lines.push('…and ' + more + ' more');
        } else if (tone === 'good') {
          label = 'OK — ' + e.total + ' workspace' + (e.total === 1 ? '' : 's');
        }
      } else if (e && e.type === 'paystack_truncated') {
        if (tone !== 'bad') { tone = 'warn'; label = 'Paystack list cut short'; }
        lines.push('Paystack list cut short: read ' + e.read + (e.reported_total != null ? ' of ' + e.reported_total : '')
          + ' transactions (' + e.period_start + ' to ' + e.period_end + '); unchecked payments get no \u201cnot found\u201d task.');
      }
    });
    if (!run.finished_at && tone === 'good') { tone = 'warn'; label = 'Did not finish'; }
    return { tone: tone, label: label, lines: lines };
  }

  // Whether the jobs are REGISTERED in the server process answering this page (adminService.health ->
  // jobs_state): running, off (RE_DISABLE_CRON), or not started (nothing asked it off and nothing
  // started them, for example a host that requires server.js instead of running it). Not the switch alone.
  function jobsStateLine(d) {
    var st = d.jobs_state;
    if (!st) return '';
    var tone = st.status === 'running' ? 'good' : st.status === 'off' ? 'off' : 'bad';
    var html = '<div class="card-body" id="jobs-state"><div>Scheduled jobs: <span class="badge ' + tone + '">' + esc(st.label) + '</span></div>';
    if (st.reason) html += '<div class="muted">' + esc(st.reason) + '</div>';
    if (st.schedules && st.schedules.length) {
      html += '<div class="table-wrap"><table class="data"><thead><tr><th>Registered schedule</th><th>Runs</th><th>Zone</th></tr></thead><tbody>' +
        st.schedules.map(function (x) {
          return '<tr><td>' + esc(x.label) + '</td><td class="mono">' + esc(x.expression) +
            (x.no_overlap ? ' <span class="muted">(never overlaps itself)</span>' : '') + '</td><td>' + esc(x.timezone) + '</td></tr>';
        }).join('') + '</tbody></table></div>';
    } else {
      html += '<div class="muted">No schedule is registered in this process.</div>';
    }
    return html + '</div>';
  }

  function cronJobsCard(d) {
    var jobs = d.cron_jobs || [];
    var stateLine = jobsStateLine(d);
    if (!jobs.length && !stateLine) return '';
    if (!jobs.length) return '<div class="card"><div class="card-head"><h2>Scheduled jobs</h2></div>' + stateLine + '</div>';
    return '<div class="card"><div class="card-head"><h2>Scheduled jobs</h2></div>' + stateLine +
      '<div class="table-wrap"><table class="data"><thead><tr><th>Job</th><th>Last run</th><th>Result</th></tr></thead><tbody>' +
      jobs.map(function (j) {
        var r = cronRunResult(j.run);
        return '<tr><td>' + esc(CRON_JOB_LABELS[j.job_name] || j.job_name) + '</td>' +
          '<td>' + (j.run ? timeAgo(j.run.started_at) + '<div class="muted mono">' + esc(fmtDate(j.run.started_at)) + '</div>' : 'never') + '</td>' +
          '<td><span class="badge ' + r.tone + '">' + esc(r.label) + '</span>' +
          r.lines.map(function (line) { return '<div class="muted mono">' + esc(line) + '</div>'; }).join('') + '</td></tr>';
      }).join('') +
      '</tbody></table></div></div>';
  }

  // The Storage buckets the app uses (documentStorage.storageStatus). A bucket the app creates
  // itself is not a fault while absent; anything listed under problems is.
  function storageCard(d) {
    var s = d.storage;
    if (!s) return '';
    var rows = s.buckets.map(function (b) {
      var tone = b.problems.length ? 'bad' : b.found ? 'good' : 'off';
      var label = b.problems.length ? 'Problem' : b.found ? 'OK' : 'Not created yet';
      var lines = b.problems.length ? b.problems : b.found ? [] : ['Created by the app on first use'];
      return '<tr><td class="mono">' + esc(b.name) + '</td><td>' + esc(b.purpose) + '</td>' +
        '<td><span class="badge ' + tone + '">' + label + '</span>' +
        lines.map(function (line) { return '<div class="muted">' + esc(line) + '</div>'; }).join('') + '</td></tr>';
    }).join('');
    var body = s.buckets.length
      ? '<div class="table-wrap"><table class="data"><thead><tr><th>Bucket</th><th>Holds</th><th>State</th></tr></thead><tbody>' + rows + '</tbody></table></div>'
      : '<div class="empty">' + esc(s.problems.join('; ')) + '</div>';
    return '<div class="card" id="storage-card"><div class="card-head"><h2>Storage</h2></div>' + body + '</div>';
  }

  // Workspaces whose paid plan renews within 14 days, is in grace, or has lapsed. A pilot never
  // appears (it has no renewal), and a healthy plan does not either.
  function planHealthCard(rows) {
    var body;
    if (rows === null || rows === undefined) {
      body = '<div class="empty">Could not read plan health.</div>';
    } else if (!rows.length) {
      body = '<div class="empty">No plan is expiring in the next 14 days, in grace, or lapsed.</div>';
    } else {
      body = '<div class="table-wrap"><table class="data"><thead><tr><th>Workspace</th><th>Plan</th><th>State</th><th>Renewal</th><th></th></tr></thead><tbody>' +
        rows.map(function (r) {
          var tone = r.class === 'lapsed' ? 'bad' : r.class === 'grace' ? 'warn' : 'good';
          var label = r.class === 'lapsed' ? 'Lapsed' : r.class === 'grace' ? 'In grace' : 'Expiring';
          var when = r.renewal_date
            ? esc(r.renewal_date) + ' <span class="muted">(' + (r.days_to_renewal >= 0 ? 'in ' + r.days_to_renewal + ' days' : (-r.days_to_renewal) + ' days ago') + ')</span>'
            : '—';
          return '<tr data-plan-health-row="' + esc(r.organization_id) + '"><td>' + esc(r.name) + '</td><td>' + esc(r.plan_label) + ' · ' + esc(r.billing_period) + '</td>' +
            '<td><span class="badge ' + tone + '">' + label + '</span></td><td>' + when + '</td>' +
            '<td><button class="btn sm" data-open-plan-workspace="' + esc(r.organization_id) + '">Open</button></td></tr>';
        }).join('') + '</tbody></table></div>';
    }
    return '<div class="card" id="plan-health-card"><div class="card-head"><h2>Plans needing attention</h2></div>' + body + '</div>';
  }

  // Is the database as new as the code? (services/schemaGuard.js.) A banner when it is not: which
  // migrations are pending and which objects are missing, so "apply migration N" is the whole task.
  function schemaCard(s) {
    if (!s) return '';
    var head = '<div class="card-head"><h2>Database schema</h2></div>';
    if (s.status === 'ok') {
      return '<div class="card" id="schema-card">' + head +
        '<p class="field-note"><span class="badge good">Up to date</span> Newest migration applied: ' + esc(s.newest_applied === null ? '—' : s.newest_applied) +
        (s.objects_checked ? '' : '. The tables and columns themselves could not be checked just now; the migration list matches.') + '</p></div>';
    }
    if (s.status !== 'behind') {
      return '<div class="card" id="schema-card">' + head +
        '<div class="notice-warn">Could not check whether the database is up to date' + (s.reason ? ' (' + esc(s.reason) + ')' : '') + '. This is not a finding that it is behind.</div></div>';
    }
    var list = s.pending.join(', ');
    var what = s.enforced && !s.skipped
      ? 'This server is refusing API requests until it is applied: each answers "Database update pending", and /health fails so the host does not route here.'
      : (s.skipped ? 'The gate is skipped here (RE_SKIP_MIGRATION_GATE), so requests are not refused, but anything that needs these will fail.' : 'This server is reporting it only; it does not refuse requests here.');
    return '<div class="card" id="schema-card">' + head +
      '<div class="notice-warn"><strong>Database update pending: migration' + (s.pending.length === 1 ? ' ' : 's ') + esc(list) + '.</strong> ' + esc(what) +
      ' Apply them in the Supabase SQL editor in numeric order (the check clears within about twenty seconds, no restart).</div>' +
      (s.unregistered.length ? '<p class="subhead">Not in the migration list</p><p class="mono">' + s.unregistered.map(esc).join('<br>') + '</p>' : '') +
      (s.missing.length
        ? '<p class="subhead">Missing from the database</p><div class="table-wrap"><table class="data"><thead><tr><th>Migration</th><th>Kind</th><th>Object</th></tr></thead><tbody>' +
          s.missing.map(function (m) { return '<tr><td class="mono">' + esc(m.migration) + '</td><td>' + esc(m.kind) + '</td><td class="mono">' + esc(m.object) + (m.detail ? '.' + esc(m.detail) : '') + '</td></tr>'; }).join('') +
          '</tbody></table></div>'
        : '') + '</div>';
  }

  // APP_URL's origin is not on the API's CORS allow-list: people following our own links are refused.
  function appUrlWarning(a) {
    if (!a || !a.problem) return '';
    return '<div class="notice-warn" id="app-url-warning"><strong>Check APP_URL.</strong> ' + esc(a.problem) + '</div>';
  }

  function paintHealth() {
    var d = healthCache;
    var migrations = d.migrations.slice();
    if (migrationSortUnappliedFirst) {
      // Stable sort: not-applied rows float to the top, otherwise the
      // original (alphabetical, i.e. numeric-by-filename) order holds —
      // Array.prototype.sort in every browser this dashboard targets is
      // guaranteed stable, so ties (same `applied` value) keep their
      // existing relative order rather than being shuffled.
      migrations.sort(function (a, b) { return (a.applied === b.applied) ? 0 : (a.applied ? 1 : -1); });
    }

    view.innerHTML =
      pageTitleRow('Health') +
      appUrlWarning(d.app_url) +
      schemaCard(d.schema) +
      alertsCard(d.alerts) +
      '<div class="kpi-grid">' +
        kpi('Last cron run', d.last_cron_run ? timeAgo(d.last_cron_run.started_at) : 'never') +
        kpi('OpenAI calls this month', d.openai_calls_this_month) +
        kpi('Failed webhooks (7d)', d.failed_webhooks_7d) +
      '</div>' +
      cronJobsCard(d) +
      storageCard(d) +
      planHealthCard(d.plan_health) +
      '<div class="card"><div class="card-head"><h2>Migrations</h2>' +
        '<button class="btn sm" id="btn-migration-sort">' +
          (migrationSortUnappliedFirst ? 'Show alphabetical' : 'Show unapplied first') +
        '</button>' +
      '</div>' +
      '<div class="table-wrap"><table class="data"><thead><tr><th>File</th><th>Status</th></tr></thead><tbody>' +
      migrations.map(function (m) {
        return '<tr><td class="mono">' + esc(m.file) + '</td><td>' + badge(m.applied, 'Applied', 'Not applied') + '</td></tr>';
      }).join('') +
      '</tbody></table></div></div>' +
      aiAccuracyCard();

    Array.prototype.forEach.call(document.querySelectorAll('[data-open-plan-workspace]'), function (btn) {
      btn.addEventListener('click', function () { openWorkspaceId = btn.dataset.openPlanWorkspace; goToSection('workspaces'); });
    });
    wireAlerts();
    document.getElementById('btn-migration-sort').addEventListener('click', function () {
      migrationSortUnappliedFirst = !migrationSortUnappliedFirst;
      paintHealth();
    });

    document.getElementById('btn-run-ai-eval').addEventListener('click', function () {
      if (aiEvalRunning) return;
      aiEvalRunning = true;
      paintHealth();
      api('/ai-evaluation').then(function (result) {
        aiEvalCache = result;
        aiEvalRunning = false;
        paintHealth();
      }).catch(function (err) {
        aiEvalRunning = false;
        paintHealth();
        toast(err.message, 'err');
      });
    });
  }

  // ── Modal ──────────────────────────────────────────────────────────────
  function openModal(opts) {
    var overlay = document.getElementById('overlay');
    overlay.innerHTML =
      '<div class="scrim" id="scrim">' +
        '<div class="modal">' +
          '<div class="modal-head">' + esc(opts.title) + '</div>' +
          '<div class="modal-body">' + opts.body + '</div>' +
          '<div class="modal-foot">' +
            (opts.okOnly
              ? '<button class="btn primary" id="modal-ok">Done</button>'
              : '<button class="btn" id="modal-cancel">Cancel</button>' +
                '<button class="btn ' + (opts.danger ? 'danger' : 'primary') + '" id="modal-confirm">' + esc(opts.confirmLabel || 'Confirm') + '</button>') +
          '</div>' +
        '</div>' +
      '</div>';

    function close() { overlay.innerHTML = ''; }

    document.getElementById('scrim').addEventListener('click', function (e) { if (e.target.id === 'scrim') close(); });
    if (opts.okOnly) {
      document.getElementById('modal-ok').addEventListener('click', close);
    } else {
      document.getElementById('modal-cancel').addEventListener('click', close);
      document.getElementById('modal-confirm').addEventListener('click', function () {
        var btn = document.getElementById('modal-confirm');
        btn.textContent = 'Working…';
        btn.disabled = true;
        Promise.resolve(opts.onConfirm()).then(close).catch(function (err) {
          toast(err.message, 'err');
          close();
        });
      });
    }
    if (opts.onOpen) opts.onOpen();
  }

  // A stored secret from an earlier tab session skips straight past login —
  // sessionStorage already scopes this to the tab's own lifetime, so there is
  // nothing extra to check here. Deliberately the LAST thing this file does,
  // not right after showApp() is defined near the top: showApp() calls
  // goToSection('overview'), which reads `view` and `SECTIONS` — both
  // declared further down with `var`, so calling it before those
  // assignments actually ran left them undefined, threw partway through
  // goToSection, and silently aborted the rest of this script — including
  // the #nav click listener a few lines below that assignment. The
  // symptom was exactly a refresh with a valid session: the shell appeared
  // (showApp had already flipped the two hidden flags before the throw)
  // but the content area stayed empty and nav clicks did nothing, because
  // nothing after the throw ever ran. Placing this check after every
  // declaration and every event listener in the file is what actually
  // fixes that, not just moving it later by a few lines.
  if (sessionStorage.getItem(SECRET_KEY)) showApp();
})();
