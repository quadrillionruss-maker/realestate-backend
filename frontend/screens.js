/* screens.js — every screen in the app.
 *
 * Registers into RE.screens, which realestate.js routes against. Loaded after
 * realestate.js and before DOMContentLoaded, so all of these exist by the
 * time the router first runs.
 *
 * Each screen is `{ render(view, params, query) }` and owns its own fetching
 * and its own event wiring. No shared mutable state between screens, so
 * navigating away and back always produces the same result as a hard reload.
 *
 * ── WHAT CHANGED, AND WHY IT MATTERED ────────────────────────────────────
 * The API has always had routes for creating projects, units, buyers,
 * reservations and payments. There was no UI for any of them. The only way
 * to put data into this product was Postman with a hand-minted JWT — which
 * meant it was a read-only dashboard for anyone who was not its author, and
 * the smoke test was the only thing that had ever created a reservation.
 * Everything below exists to close that gap.
 *
 * ── TABLE OF CONTENTS ─────────────────────────────────────────────────────
 * This file is long (8,700+ lines) and not going to be split — a refactor
 * of that size carries its own regression risk, for a navigation problem a
 * table of contents already solves. Line numbers below are AS OF THIS
 * COMMENT and will drift as the file is edited; if a range looks wrong,
 * search for the `R.screens.<name> = {` (or `R.screens['<name>'] = {`)
 * assignment named on that row instead — each screen is exactly one such
 * assignment, so that search always lands you at the real start.
 *
 *   Lines        Screen (nav label)                  R.screens key
 *   -----------  -----------------------------------  ----------------
 *   58–611       (shared render helpers, no screen — esc/naira/card/
 *                stat/table/modal-body builders every screen below uses)
 *   612–1358     Dashboard (Command Center)            dashboard
 *   1359–1383    At risk                                'at-risk'
 *   1384–1456    Tasks                                  tasks
 *   1457–1553    Log Book (includes Attendance —        logs
 *                LOG_ENTRY_TYPES; attendance has no
 *                separate screen of its own)
 *   1554–2073    Projects (includes Community —         projects
 *                openCommunityModerationModal is a
 *                per-project modal here, not its own
 *                screen; the buyer-facing forum itself
 *                lives in portal.js)
 *   2074–2673    Units                                  units
 *   2674–3877    Buyers                                 customers
 *   3878–4126    Reservations                            reservations
 *   4127–4998    Campaigns                                campaigns
 *   4999–5614    Payments                                 payments
 *   5615–5852    Documents                                documents
 *   5853–5959    Group dashboard                          group
 *   5960–6559    Commissions                              commissions
 *   6560–6608    Approvals                                approvals
 *   6609–7172    Reports (includes Reconciliation — a     reports
 *                card within this screen, not its own;
 *                see reconciliationCard() nearby)
 *   7173–8782    Settings                                 settings
 */
(function () {
  'use strict';

  var R = window.RE;
  var esc = R.esc, naira = R.naira, nairaShort = R.nairaShort, fmtDate = R.fmtDate;

  // A money field's text, for a LIVE preview: the naira figure if what is typed so far is an amount,
  // else null. Never throws and never reads an exponent ("5e26" is null) — the one judge is
  // amount.js, the same one the server uses. Submitting uses window.AmountRule.parse instead,
  // which says why.
  function moneyOrNull(text) {
    var r = window.AmountRule.inspect(text, { allowZero: true });
    return r.ok ? r.kobo / 100 : null;
  }
  var api = R.api, badge = R.badge, table = R.table, toast = R.toast;

  // Audit C1-L6: a payment write (record, void, credit moved) is committed, but the
  // installment's status could not be brought in line. The server retried once and
  // reported it; the next payment on that installment re-applies it.
  var SCHEDULE_LAG_MESSAGE = 'Saved — but this installment\'s status could not be updated yet. Do not record the payment again. '
    + 'It updates with the next payment or void on it; if it still looks wrong, contact support.';

  // TASK 2.9/2.12 — "deed_of_assignment" read as-is once the underscores were
  // swapped for spaces. Proper title case, except linking words ("of", "and",
  // "the") after the first position, which stay lowercase — "Deed of
  // Assignment", not "Deed Of Assignment". A formula rather than a fixed
  // lookup table so a doc_type added later formats correctly with no code
  // change here.
  var DOC_TYPE_MINOR_WORDS = { of: 1, and: 1, the: 1 };
  function formatDocType(type) {
    return String(type || '').replace(/_/g, ' ').split(' ').map(function (word, i) {
      if (!word) return word;
      if (i > 0 && DOC_TYPE_MINOR_WORDS[word.toLowerCase()]) return word.toLowerCase();
      return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
    }).join(' ');
  }

  // SECTION 10 — group by (reservation, doc_type, payment): a reservation
  // can hold many payments, each its own receipt document sharing the same
  // reservation_id + doc_type, so payment_id is what tells separate
  // receipts apart while still grouping every VERSION of the same
  // allocation letter or legal document together.
  function documentGroupKey(d) {
    return d.reservation_id + '|' + d.doc_type + '|' + (d.payment_id || '');
  }

  // Returns one row per (reservation, doc_type, payment) group — the
  // current live version — with __previousVersions attached for
  // documentRow's own "Show previous versions" toggle.
  function currentDocumentRows(documents) {
    var groups = {};
    documents.forEach(function (d) {
      var key = documentGroupKey(d);
      (groups[key] = groups[key] || []).push(d);
    });
    var rows = [];
    Object.keys(groups).forEach(function (key) {
      var versions = groups[key].slice().sort(function (a, b) { return (b.version || 1) - (a.version || 1); });
      var current = versions.filter(function (d) { return !d.superseded_at; })[0] || versions[0];
      current.__previousVersions = versions.filter(function (d) { return d.id !== current.id; });
      rows.push(current);
    });
    return rows.sort(function (a, b) { return (b.created_at || '').localeCompare(a.created_at || ''); });
  }

  // SECTION 9 — 'pending' (never issued) and 'signed'/'superseded' (already
  // resolved, one way or the other) never read as expired, only a
  // generated-or-sent document that is still sitting there past its date.
  function documentIsExpired(d) {
    return (d.status === 'generated' || d.status === 'sent') && !!d.expires_at && d.expires_at < new Date().toISOString();
  }

  // #21 (audit C2-M4): after a signing link is made, say what actually reached the buyer
  // (the email service may deliver to nobody but its own owner; WhatsApp may not be
  // connected), and hand staff the link to send themselves.
  function signingChannelLine(name, status, reason) {
    if (status === 'sent') return name + ': sent.';
    if (status === 'none' || !status) return name + ': nothing on file for this buyer.';
    return name + ': not sent' + (reason ? ' (' + reason + ')' : '') + '.';
  }

  function signingLinkModal(result) {
    var d = result.signing_delivery;
    var reached = d && (d.email === 'sent' || d.whatsapp === 'sent');
    var panel = R.modal({
      title: 'Signing link',
      cancelLabel: 'Close',
      body:
        (d
          ? '<p class="mb-1">' + esc(signingChannelLine('Email', d.email, d.email_reason)) + '<br>' +
              esc(signingChannelLine('WhatsApp', d.whatsapp, d.whatsapp_reason)) + '</p>' +
            (reached
              ? '<p class="field-hint mb-2">"Sent" means the message service accepted it; it is not proof the buyer opened it.</p>'
              : '<div class="notice warn compact mb-2">The buyer has not been sent this link. Copy it and send it to them yourself.</div>')
          : '') +
        '<div class="field"><label for="sl-url">Link for the buyer</label>' +
          '<input class="input" id="sl-url" readonly value="' + esc(result.signing_url) + '"></div>' +
        '<p class="field-hint">Send it to the buyer only: whoever opens it can sign as them. It works for ' +
          (result.expires_in_days || 14) + ' days, and stops working if the document is regenerated or signed.</p>' +
        '<div class="btn-row"><button class="btn primary" type="button" id="sl-copy">Copy link</button></div>',
      onSubmit: function () {},
    });
    R.onClick(panel.root, '#sl-copy', async function () {
      await R.copyText(result.signing_url);
      toast('Signing link copied.', 'ok');
    });
  }

  function documentRow(d) {
    var reservation = d.re_reservations || {};
    var unit = reservation.re_units || {};
    // SECTION 8 — a generated-but-not-yet-signed legal document can have
    // its signing link resent (re-runs /generate, which always re-issues
    // and re-sends one — documentService.generateDocument).
    var signable = ['deed_of_assignment', 'subscriber_agreement', 'power_of_attorney'].indexOf(d.doc_type) !== -1;
    var expired = documentIsExpired(d);
    var previous = d.__previousVersions || [];

    var mainRow = '<tr>' +
      '<td class="cell-primary">' + esc(formatDocType(d.doc_type)) + (d.version > 1 ? ' <span class="muted">v' + d.version + '</span>' : '') +
        '<div class="cell-meta">' + esc((reservation.re_customers && reservation.re_customers.full_name) || '—') + '</div></td>' +
      '<td class="muted hide-mobile">' + esc(unit.unit_number || '—') + '</td>' +
      '<td>' + (expired ? badge('expired') : badge(d.status)) + '</td>' +
      '<td class="muted hide-mobile">' + esc(d.generated_at ? fmtDate(d.generated_at) : '—') + '</td>' +
      '<td class="muted hide-mobile">' + esc(d.expires_at ? fmtDate(d.expires_at) : '—') + '</td>' +
      '<td class="right nowrap">' +
        (d.status === 'generated' || d.status === 'signed'
          ? R.ctl('document.download', '<button class="btn-quiet" data-download="' + esc(d.id) + '">Download</button>')
          : R.may('document.generate')
            ? R.ctl('document.generate', '<button class="btn-quiet" data-generate="' + esc(d.id) + '">Generate</button>')
            : '<span class="muted">Waiting for the office to generate it</span>') +
        (signable && (d.status === 'generated' || d.status === 'sent')
          ? R.ctl('document.generate', ' <button class="btn-quiet" data-sign-link="' + esc(d.id) + '">Signing link</button>')
          : '') +
        (signable && d.status === 'generated'
          ? R.ctl('document.generate', ' <button class="btn-quiet" data-generate="' + esc(d.id) + '">Resend link</button>')
          : '') +
      '</td>' +
    '</tr>';

    if (!previous.length) return mainRow;

    var label = 'Show ' + R.plural(previous.length, 'previous version');
    // Item 7 — this appears any time generate/regenerate/resend creates a
    // new version, which is every time: the old row is kept, not
    // overwritten, so a document signed before a resend still shows that
    // signature on its own row. The title spells that out once, in place,
    // rather than leaving it looking like a leftover technical artifact.
    return mainRow +
      '<tr><td colspan="6" class="sched-detail-cell">' +
        '<button class="btn-quiet" data-toggle-versions="' + esc(d.id) + '" data-versions-label="' + esc(label) +
          '" title="Regenerating or resending never overwrites a document — the earlier copy is kept here as a permanent record.">' + esc(label) + '</button>' +
        '<div class="hidden mt-1" data-versions-detail="' + esc(d.id) + '">' +
          previous.map(previousVersionRow).join('') +
        '</div>' +
      '</td></tr>';
  }

  function previousVersionRow(d) {
    return '<div class="sched-history-row flex-row justify-between gap-10">' +
      '<span>v' + (d.version || 1) + ' — ' + badge(d.status) +
        (d.generated_at ? ' <span class="page-sub">generated ' + esc(fmtDate(d.generated_at)) + '</span>' : '') + '</span>' +
      R.ctl('document.download', '<button class="btn-quiet" data-download="' + esc(d.id) + '">Download</button>') +
    '</div>';
  }

  // Remembers the project filter across screens, so choosing "Lekki Gardens"
  // on the dashboard does not reset when you go and look at the units.
  //
  // It is module-level, which means it outlives a sign-out unless something
  // clears it — and an office machine shared between the MD and a collections
  // officer would hand the second person a dashboard silently scoped to the
  // first person's project. realestate.js calls the hook below from signOut().
  var projectFilter = null;
  // TASK 2.3 — whether the dashboard's "Drafted follow-ups" card is showing
  // every draft or just the first 5. Same module-level pattern as
  // projectFilter above, and cleared alongside it for the same reason.
  var showAllDrafts = false;
  // Progressive disclosure — the Drafted follow-ups and Tasks sections start
  // collapsed on every dashboard visit ("nothing else visible by default"),
  // and open only for the rest of THIS session's dashboard visits once
  // clicked open, same module-level/reset-on-sign-out lifetime as everything
  // else on this list.
  var draftsSectionOpen = false;
  var tasksSectionOpen = false;

  R.resetScreenState = function () {
    projectFilter = null; showAllDrafts = false;
    draftsSectionOpen = false; tasksSectionOpen = false;
    leaderboardSort = 'total_collected';
    revHorizon = 6; revScenario = 'base'; revTab = 'project'; revProject = null;
  };

  // Mirrors src/services/installmentService.js addMonthsUTC exactly: a lease
  // starting 31 Jan renews to 28/29 Feb, not 3 March, which is what native
  // Date arithmetic (setMonth past a short month) would silently produce.
  // The reservation-creation and renewal modals both compute a tenancy end
  // date client-side to show the rep before they submit, and it has to match
  // what the server would derive, or the confirmation lies.
  function addMonthsClamped(dateStr, months) {
    var parts = String(dateStr).slice(0, 10).split('-').map(Number);
    var year = parts[0], month = parts[1] - 1, day = parts[2];
    var lastDayOfTarget = new Date(Date.UTC(year, month + months + 1, 0)).getUTCDate();
    var result = new Date(Date.UTC(year, month + months, Math.min(day, lastDayOfTarget)));
    return result.toISOString().slice(0, 10);
  }

  // The device's own local Y-M-D, NOT toISOString().slice(0,10) — that reads
  // the UTC date, which between 00:00-01:00 Africa/Lagos (UTC+1) is still
  // "yesterday" in UTC and would shift a same-day filter window by a day.
  function localDateStr(d) {
    var pad = function (n) { return n < 10 ? '0' + n : '' + n; };
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  }

  function head(title, sub, actions) {
    return '<div class="page-head"><div>' +
      '<div class="page-title">' + esc(title) + '</div>' +
      (sub ? '<div class="page-sub">' + esc(sub) + '</div>' : '') +
      '</div>' + (actions ? '<div class="page-actions">' + actions + '</div>' : '') +
    '</div>';
  }

  // Design item 3 — no more coloured top border (the accent-X modifier):
  // the value's own colour (o.tone) already carries that signal, and a
  // border repeating it was double-signalling the same one fact.
  function stat(label, value, opts) {
    var o = opts || {};
    return '<div class="stat">' +
      '<div class="stat-label">' + esc(label) + '</div>' +
      '<div class="stat-value' + (o.tone ? ' ' + o.tone : '') + '">' + esc(value) + '</div>' +
      (o.sub ? '<div class="stat-sub">' + esc(o.sub) + '</div>' : '') +
      (o.notes || []).filter(Boolean).map(function (n) { return '<div class="stat-sub stat-note">' + esc(n) + '</div>'; }).join('') +
    '</div>';
  }

  // 'of which ₦X in escrow' — the money is a recorded payment (so the collected
  // figure beside it is unchanged) that sits with a custodian, not with the
  // developer. Nothing when nothing is held. Funds the system cannot tie to a
  // recorded payment get their own line with the server's label.
  function escrowNotes(matched, unmatched, label, money) {
    var fmt = money || naira;
    return [
      matched > 0 ? 'of which ' + fmt(matched) + ' in escrow' : '',
      unmatched > 0 ? fmt(unmatched) + ' ' + (label || 'In escrow (not matched to a recorded payment)').replace(/^In escrow/, 'in escrow') : '',
    ];
  }

  function card(title, bodyHtml, opts) {
    var o = opts || {};
    return '<div class="card">' +
      (title ? '<div class="card-head"><div class="card-title">' + esc(title) + '</div>' +
        '<div class="spacer"></div>' + (o.actions || '') + '</div>' : '') +
      '<div class="card-body' + (o.flush ? ' flush' : '') + '">' + bodyHtml + '</div>' +
    '</div>';
  }

  // Several actions on one row fold into one "Actions" control that opens in place (a floating
  // menu would be cut off by the table's own scrolling). One action stays a plain button.
  function rowMenu(buttons) {
    var shown = buttons.filter(Boolean);
    if (shown.length < 2) return shown.join('');
    return '<details class="row-menu"><summary class="btn-quiet">Actions ▾</summary>' +
      '<div class="row-menu-list">' + shown.join('') + '</div></details>';
  }

  // ── Long pages: a jump bar, folding sections, and Reports' grouping ─────
  // All three work on what the screen has already drawn, so a section a role cannot see is simply
  // never listed. Which sections are folded is remembered on this device.
  var FOLD_KEY = 'archta-folded';
  function foldedSections() {
    try { return JSON.parse(localStorage.getItem(FOLD_KEY)) || {}; } catch (e) { return {}; }
  }

  // A block on the page is a card, or a spacer holding one.
  function cardOfBlock(block) {
    if (block.classList.contains('card')) return block;
    var only = block.children.length === 1 ? block.firstElementChild : null;
    return only && only.classList.contains('card') ? only : null;
  }
  function titleOfBlock(block) {
    var cardEl = cardOfBlock(block);
    if (!cardEl) return '';
    if (cardEl.dataset.foldTitle) return cardEl.dataset.foldTitle;
    var title = cardEl.querySelector(':scope > .card-head > .card-title');
    return title ? title.textContent.trim() : '';
  }

  function setFolded(cardEl, folded) {
    var button = cardEl.querySelector(':scope > .card-head > .section-fold');
    if (!button) return;
    cardEl.classList.toggle('is-folded', folded);
    button.textContent = folded ? '▸' : '▾';
    button.setAttribute('aria-expanded', String(!folded));
    button.setAttribute('aria-label', (folded ? 'Show ' : 'Hide ') + button.dataset.section);
  }

  function foldCards(screen, blocks) {
    var remembered = foldedSections();
    blocks.forEach(function (block) {
      var cardEl = cardOfBlock(block);
      var title = titleOfBlock(block);
      if (!cardEl || !title) return;
      var button = document.createElement('button');
      button.type = 'button';
      button.className = 'section-fold';
      button.dataset.section = title;
      cardEl.querySelector(':scope > .card-head').appendChild(button);
      setFolded(cardEl, !!remembered[screen + ':' + title]);
      button.addEventListener('click', function () {
        var folded = !cardEl.classList.contains('is-folded');
        setFolded(cardEl, folded);
        var now = foldedSections();
        if (folded) now[screen + ':' + title] = 1; else delete now[screen + ':' + title];
        try { localStorage.setItem(FOLD_KEY, JSON.stringify(now)); } catch (e) { /* not remembered */ }
      });
    });
  }

  // items: [{ label, target }] — placed before `before`. Nothing for a page with under three sections.
  function jumpBar(items, before) {
    if (items.length < 3) return;
    var bar = document.createElement('nav');
    bar.className = 'section-index';
    bar.setAttribute('aria-label', 'On this page');
    items.forEach(function (item) {
      item.target.classList.add('section-anchor');
      var button = document.createElement('button');
      button.type = 'button';
      button.className = 'pill';
      button.textContent = item.label;
      button.addEventListener('click', function () {
        var cardEl = cardOfBlock(item.target);
        if (cardEl && cardEl.classList.contains('is-folded')) setFolded(cardEl, false);
        item.target.scrollIntoView({ block: 'start' });
      });
      bar.appendChild(button);
    });
    before.parentNode.insertBefore(bar, before);
  }

  var REPORT_GROUPS = [
    ['Sales performance', ['Sales rep leaderboard', 'By project', 'Referral network']],
    ['Collections and cash', ['Collections, last 12 months', 'When buyers pay', 'VAT', 'Reconciliation']],
    ['Buyers', ['Buyer satisfaction', 'Communication insights']],
    ['Rentals', ['Rental portfolio', 'Renewals due in the next 90 days']],
    ['Risk and legal', ['Recovery playbook', 'Legal cases', 'Financing requests']],
    ['Outlook and profile', ['Completion outlook', 'Developer DNA']],
    ['Build your own', ['Custom report builder']],
  ];

  // Puts Reports' cards under headings, in the order above. An untitled card belongs to the titled
  // one before it (a list under its own heading). Totals at the top stay where they are.
  function groupReports(view) {
    var owners = {};
    var current = null;
    Array.prototype.slice.call(view.children).forEach(function (block) {
      var title = titleOfBlock(block);
      var group = title && REPORT_GROUPS.filter(function (g) { return g[1].indexOf(title) !== -1; })[0];
      if (group) current = group[0];
      else if (title || !cardOfBlock(block)) current = null;
      if (current) (owners[current] = owners[current] || []).push(block);
    });

    var items = [];
    var first = null;
    var moved = [];
    REPORT_GROUPS.forEach(function (group) {
      var blocks = owners[group[0]];
      if (!blocks) return;
      var heading = document.createElement('h2');
      heading.className = 'section-group-title';
      heading.textContent = group[0];
      view.appendChild(heading);
      if (!first) first = heading;
      blocks.forEach(function (block) {
        block.classList.add('mt-2');
        view.appendChild(block);
        moved.push(block);
      });
      items.push({ label: group[0], target: heading });
    });
    if (first) jumpBar(items, first);
    foldCards('reports', moved);
  }

  // Design item 5 — a labelled group inside a form, replacing the plain
  // <div class="divider"> some modals used between unrelated field
  // clusters. Stacked sections get their 24px gap for free from
  // .form-section + .form-section's own margin-top; the caller does not
  // add spacing between calls.
  function formSection(label, bodyHtml) {
    return '<div class="form-section">' +
      '<div class="form-section-label">' + esc(label) + '</div>' +
      bodyHtml +
    '</div>';
  }

  // Simple Previous/Next pagination over a list already held in memory —
  // these screens already fetch a bounded batch in one request, so slicing it
  // client-side is the whole feature, with no new backend query parameters.
  // Only three screens need this (Buyers, Payments History, Payments
  // Due/Overdue), so it is a small shared helper rather than a new primitive
  // on R — nothing else in the app currently has enough rows to need it.
  function paginate(rows, perPage, page) {
    var total = rows.length;
    var pageCount = Math.max(1, Math.ceil(total / perPage));
    var current = Math.min(Math.max(1, page || 1), pageCount);
    var start = (current - 1) * perPage;
    var slice = rows.slice(start, start + perPage);
    return {
      page: current,
      pageCount: pageCount,
      slice: slice,
      label: total === 0 ? '' : 'Showing ' + (start + 1) + '-' + Math.min(start + perPage, total) + ' of ' + total,
    };
  }

  function paginationControls(p) {
    if (p.pageCount <= 1) return '';
    return '<div class="pagination">' +
      '<span class="page-sub">' + esc(p.label) + '</span>' +
      '<div class="btn-row">' +
        '<button class="btn-quiet" data-page-prev' + (p.page <= 1 ? ' disabled' : '') + '>Previous</button>' +
        '<button class="btn-quiet" data-page-next' + (p.page >= p.pageCount ? ' disabled' : '') + '>Next</button>' +
      '</div>' +
    '</div>';
  }

  // Supabase returns a nested one-to-many as an array, but a relationship it
  // resolves as one-to-one comes back as a bare object — and which of the two
  // you get depends on the foreign keys it can see, not on the query. Every
  // place that iterates a nested relation goes through this, so a shape change
  // degrades to "no rows" instead of "forEach is not a function" on a screen
  // the developer is standing in front of.
  function asArray(value) {
    if (Array.isArray(value)) return value;
    return value ? [value] : [];
  }

  // A1, A2, A10, A11, A100, B1 — not the A1, A10, A100, A11, A2 a plain string
  // sort produces once a project passes nine units. Splits a unit number into
  // its alphabetic prefix and trailing numeric suffix, sorts by prefix first
  // (alphabetically), then by the suffix as a NUMBER rather than more
  // characters to compare. A unit number with no trailing digits sorts before
  // any numbered variant of the same prefix.
  function naturalSort(a, b) {
    var sa = String(a == null ? '' : a);
    var sb = String(b == null ? '' : b);
    var ma = /^(.*?)(\d+)\s*$/.exec(sa);
    var mb = /^(.*?)(\d+)\s*$/.exec(sb);
    var prefixA = ma ? ma[1] : sa;
    var prefixB = mb ? mb[1] : sb;
    if (prefixA !== prefixB) return prefixA < prefixB ? -1 : 1;
    var numA = ma ? Number(ma[2]) : -1;
    var numB = mb ? Number(mb[2]) : -1;
    return numA - numB;
  }

  // The array the API hands back is never sorted in place — callers may still
  // hold the original reference (e.g. for a count in the page header).
  function sortUnitsNaturally(units) {
    return units.slice().sort(function (a, b) { return naturalSort(a.unit_number, b.unit_number); });
  }

  // Exposed for the offline logic test suite, which loads this file under a
  // window/document stub (src/test/logic.test.js) and has no way to reach a
  // function private to this closure otherwise.
  R.naturalSort = naturalSort;

  /* ══ CSV column mapping (import modals) ═══════════════════════════════════
     A raw spreadsheet header ("Unit No.", "Price (₦)", "Full Name"…) rarely
     matches the field name the API expects. Rather than reject the file or
     silently guess wrong, each import shows a mapping step between the pasted
     CSV and the dry-run preview: every header gets a dropdown, pre-selected by
     matching known spreadsheet variations, so a developer's own export
     usually needs no manual remapping at all. Unmatched columns default to
     "Skip this column" rather than a guess that could put phone numbers in
     the price column. */
  var IMPORT_FIELDS = {
    units: {
      unit_number: ['unit_number', 'Unit No.', 'Unit Number', 'unit no', 'unit'],
      list_price: ['list_price', 'Price', 'Price (₦)', 'price', 'amount', 'unit price', 'selling price'],
      unit_type: ['unit_type', 'Type', 'type', 'house type', 'property type'],
      size_sqm: ['size_sqm', 'Size', 'size', 'sqm'],
      // Optional — a row that has one overrides the Project dropdown for
      // itself alone; every other row still falls back to the dropdown.
      project: ['project', 'Project', 'Project Name', 'project name'],
    },
    customers: {
      full_name: ['full_name', 'Name', 'name', 'Full Name', 'full names', 'names', 'buyer name', 'buyer', 'client', 'client name', 'customer', 'customer name', 'subscriber', 'subscriber name', 'name of buyer', 'name of client', 'name of subscriber'],
      phone: ['phone', 'Phone', 'Phone Number', 'mobile', 'phone no', 'telephone', 'telephone number', 'tel', 'mobile no', 'mobile number', 'gsm', 'gsm no', 'gsm number', 'whatsapp', 'whatsapp number'],
      email: ['email', 'Email', 'e-mail', 'email address', 'e-mail address'],
      source: ['source'],
      project: ['project', 'Project', 'Project Name', 'project name', 'estate', 'estate name'],
      unit_number: ['unit_number', 'Unit No.', 'Unit Number', 'unit no', 'unit', 'plot', 'plot no', 'plot number', 'house no', 'house number', 'flat no'],
      unit_type: ['unit_type', 'Type', 'type', 'house type', 'property type'],
      size_sqm: ['size_sqm', 'Size', 'size', 'sqm'],
      list_price: ['list_price', 'Price', 'Price (₦)', 'price', 'amount', 'unit price', 'selling price'],
      total_amount: ['total_amount', 'Total Amount', 'total amount', 'total price', 'total cost', 'contract sum', 'contract value', 'contract price', 'sale price', 'purchase price', 'agreed price'],
      number_of_installments: ['number_of_installments', 'Number of Installments', 'installments', 'instalments', 'no of installments', 'no of instalments', 'number of instalments'],
      frequency: ['frequency', 'payment frequency'],
      start_date: ['start_date', 'Start Date', 'first payment date', 'plan start date', 'commencement date'],
      amount_paid_to_date: ['amount_paid_to_date', 'Amount Paid', 'amount paid to date', 'paid to date', 'total paid', 'amount paid so far'],
      sale_type: ['sale_type', 'Sale Type', 'sale type', 'type of sale'],
      pay_by_date: ['pay_by_date', 'Pay By', 'pay by', 'pay by date'],
      paid_date: ['paid_date', 'Paid Date', 'date paid', 'paid on', 'date of payment'],
    },
  };

  var IMPORT_FIELD_LABELS = {
    unit_number: 'Unit number', list_price: 'List price', unit_type: 'Unit type', size_sqm: 'Size (sqm)',
    full_name: 'Full name', phone: 'Phone', email: 'Email', source: 'Source', project: 'Project',
    total_amount: 'Total amount', number_of_installments: 'Number of installments', frequency: 'Frequency',
    start_date: 'Start date', amount_paid_to_date: 'Amount paid to date',
    sale_type: 'Sale type (off_plan / outright)', pay_by_date: 'Pay by (outright)', paid_date: 'Date the money was received',
  };

  var REQUIRED_IMPORT_FIELDS = { units: ['unit_number', 'list_price'], customers: ['full_name'] };

  // Case, spacing and punctuation all vary between exports of the same field
  // ("Unit No." vs "unit no" vs "unit_number"), so both the header and every
  // candidate variation are folded to the same shape before comparing.
  function normalizeColumnLabel(value) {
    return String(value == null ? '' : value).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  }

  // The canonical field name a raw CSV header most likely means, or null —
  // meaning the mapping UI should default that column to "Skip this column".
  function matchImportColumn(header, kind) {
    var fields = IMPORT_FIELDS[kind];
    var needle = normalizeColumnLabel(header);
    if (!fields || !needle) return null;
    var found = null;
    Object.keys(fields).forEach(function (field) {
      if (found) return;
      fields[field].some(function (variant) {
        if (normalizeColumnLabel(variant) === needle) { found = field; return true; }
        return false;
      });
    });
    return found;
  }

  R.matchImportColumn = matchImportColumn;

  // A minimal mirror of the backend's RFC 4180 parser (src/utils/csv.js),
  // needed here only to read the header row for the mapping step and to
  // rewrite it before the file is sent. Quoted fields, embedded commas and
  // escaped quotes all round-trip; nothing more is used on this side.
  // Semicolon and tab files, as Excel writes them on some machines: judged from the
  // header row, comma on a tie (the same rule as src/utils/csv.js).
  function detectCsvDelimiter(input) {
    var counts = { ',': 0, ';': 0, '\t': 0 };
    var inQuotes = false;
    for (var i = 0; i < input.length; i += 1) {
      var char = input[i];
      if (char === '"') { inQuotes = !inQuotes; continue; }
      if (!inQuotes && char === '\n') break;
      if (!inQuotes && counts[char] !== undefined) counts[char] += 1;
    }
    var best = counts[';'] > counts[','] ? ';' : ',';
    return counts['\t'] > counts[best] ? '\t' : best;
  }

  function parseCsvRows(text) {
    var input = String(text || '').replace(/^﻿/, '');
    var rows = [], row = [], field = '', inQuotes = false, i = 0;
    var delimiter = detectCsvDelimiter(input);

    while (i < input.length) {
      var char = input[i];
      if (inQuotes) {
        if (char === '"') {
          if (input[i + 1] === '"') { field += '"'; i += 2; continue; }
          inQuotes = false; i += 1; continue;
        }
        field += char; i += 1; continue;
      }
      if (char === '"') { inQuotes = true; i += 1; continue; }
      if (char === delimiter) { row.push(field); field = ''; i += 1; continue; }
      if (char === '\r') { i += 1; continue; }
      if (char === '\n') { row.push(field); rows.push(row); row = []; field = ''; i += 1; continue; }
      field += char; i += 1;
    }
    if (field.length || row.length) { row.push(field); rows.push(row); }
    return dropTitleRows(rows.filter(function (r) { return filledCells(r) > 0; }));
  }

  function filledCells(r) {
    return r.filter(function (cell) { return String(cell).trim().length; }).length;
  }

  // "PALM ESTATE BUYERS LIST 2026" above the headings, as office files often have: one filled
  // cell, sitting over a row with several. Taken as the header, every column was unrecognised.
  // `titleRows` says how many were set aside, because row numbers then count from the headings.
  function dropTitleRows(rows) {
    var head = -1;
    for (var i = 0; i < Math.min(rows.length, 10); i += 1) {
      if (filledCells(rows[i]) >= 2) { head = i; break; }
    }
    if (head < 1) return rows;
    var allTitles = rows.slice(0, head).every(function (r) {
      return r.length >= 2 || filledCells(rows[head]) >= 3;
    });
    if (!allTitles) return rows;
    var rest = rows.slice(head);
    rest.titleRows = head;
    return rest;
  }

  function quoteCsvField(value) {
    var s = value == null ? '' : String(value);
    return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }

  // Rewrites a CSV's header row to canonical field names and drops every
  // column mapped to "skip" — so the backend, which knows nothing about a
  // mapping UI, receives exactly the columns it already understands, named
  // the way it already expects. `mapping` is { columnIndex: fieldName|null }.
  function remapCsv(text, mapping) {
    var rows = parseCsvRows(text);
    if (!rows.length) return '';
    var header = rows[0];
    var keepIndexes = [];
    var newHeader = [];
    header.forEach(function (h, index) {
      var field = mapping[index];
      if (!field) return;
      keepIndexes.push(index);
      newHeader.push(field);
    });

    var lines = [newHeader.map(quoteCsvField).join(',')];
    rows.slice(1).forEach(function (r) {
      lines.push(keepIndexes.map(function (index) { return quoteCsvField(r[index]); }).join(','));
    });
    return lines.join('\r\n');
  }

  R.remapCsv = remapCsv;

  // Renders the mapping table into `container` for the given CSV text and
  // kind ('units' or 'customers'), wires its dropdowns, and calls
  // onChange(mapping, missingRequiredFields) whenever a selection changes —
  // including once immediately, so the caller's initial gate state is correct.
  // `mapping` is keyed by column index because two columns can share a header
  // in a messy export.
  function renderColumnMapping(container, csvText, kind, onChange) {
    var rows = parseCsvRows(csvText);
    if (!rows.length) {
      container.innerHTML = '';
      container.classList.add('hidden');
      if (onChange) onChange({}, REQUIRED_IMPORT_FIELDS[kind] || []);
      return;
    }
    container.classList.remove('hidden');

    var headers = rows[0];
    var fields = IMPORT_FIELDS[kind] || {};
    var fieldNames = Object.keys(fields);
    var required = REQUIRED_IMPORT_FIELDS[kind] || [];
    // One column per field: "Phone" and "WhatsApp" both read as the phone, and two columns sent
    // under one name would let the second, often empty, replace the first.
    var taken = {};
    var auto = headers.map(function (h) {
      var field = matchImportColumn(h, kind);
      if (!field || taken[field]) return null;
      taken[field] = true;
      return field;
    });

    container.innerHTML =
      '<div class="table-wrap"><table class="data"><thead><tr>' +
        '<th>CSV column</th><th>Maps to</th>' +
      '</tr></thead><tbody>' +
      headers.map(function (h, index) {
        return '<tr data-map-row="' + index + '"' + (auto[index] ? '' : ' class="map-row-unmatched"') + '>' +
          '<td class="mono">' + esc(h || '(blank)') + '</td>' +
          '<td><select class="select map-select" data-map-index="' + index + '">' +
            '<option value="">Skip this column</option>' +
            fieldNames.map(function (f) {
              return '<option value="' + esc(f) + '"' + (auto[index] === f ? ' selected' : '') + '>' +
                esc(IMPORT_FIELD_LABELS[f] || f) + '</option>';
            }).join('') +
          '</select></td>' +
        '</tr>';
      }).join('') +
      '</tbody></table></div>' +
      '<p class="field-hint map-summary"></p>';

    function currentMapping() {
      var mapping = {};
      R.qsa('.map-select', container).forEach(function (select) {
        mapping[Number(select.dataset.mapIndex)] = select.value || null;
      });
      return mapping;
    }

    function refresh() {
      var mapping = currentMapping();
      var mappedCount = 0, skippedCount = 0;
      headers.forEach(function (h, index) { if (mapping[index]) mappedCount += 1; else skippedCount += 1; });
      var mappedFields = Object.keys(mapping).map(function (i) { return mapping[i]; }).filter(Boolean);
      var missing = required.filter(function (f) { return mappedFields.indexOf(f) === -1; });

      var summary = R.qs('.map-summary', container);
      summary.textContent = mappedCount + ' column' + (mappedCount === 1 ? '' : 's') + ' matched, ' +
        skippedCount + ' column' + (skippedCount === 1 ? '' : 's') + ' will be skipped' +
        (missing.length
          ? ', ' + missing.length + ' required field' + (missing.length === 1 ? '' : 's') +
            ' missing (' + missing.map(function (f) { return IMPORT_FIELD_LABELS[f] || f; }).join(', ') + ').'
          : '.') +
        (rows.titleRows
          ? ' ' + R.plural(rows.titleRows, 'title row') + ' above the column headings ignored; row numbers count from the headings (headings = row 1).'
          : '');
      summary.classList.toggle('warn', missing.length > 0);

      if (onChange) onChange(mapping, missing);
    }

    R.qsa('.map-select', container).forEach(function (select) {
      select.addEventListener('change', function () {
        // A manual choice is no longer "the default nobody looked at".
        select.closest('tr').classList.remove('map-row-unmatched');
        refresh();
      });
    });

    refresh();
  }

  function options(list, valueKey, labelKey, selected) {
    return list.map(function (item) {
      return '<option value="' + esc(item[valueKey]) + '"' +
        (String(item[valueKey]) === String(selected) ? ' selected' : '') + '>' +
        esc(item[labelKey]) + '</option>';
    }).join('');
  }

  function greeting() {
    var hour = new Date().getHours();
    var part = hour < 12 ? 'Good morning' : hour < 17 ? 'Good afternoon' : 'Good evening';
    var name = (R.state.user && R.state.user.full_name) || '';
    return part + (name ? ', ' + name.split(' ')[0] : '') + '.';
  }

  // SECTION 23 — the setup checklist card. R.navigate targets already used
  // elsewhere in the sidebar (settings, buyers, projects) so "Add a buyer"
  // etc. are real shortcuts, not just labels.
  var ONBOARDING_STEP_LINK = {
    project_created: '#/projects',
    units_added: '#/units',
    buyer_added: '#/customers',
    reservation_created: '#/reservations',
    payment_recorded: '#/payments',
    branding_configured: '#/settings?tab=workspace',
    team_invited: '#/settings?tab=team',
    brief_generated: '#/dashboard',
  };

  function onboardingCardHtml(onboarding) {
    var nextStep = onboarding.steps.filter(function (s) { return !s.done; })[0];
    return '<div class="card onboarding-card mb-2" data-fold-title="Get set up">' +
      '<div class="card-head">' +
        '<span class="eyebrow">Get set up</span>' +
        '<span class="spacer"></span>' +
        '<span class="muted mono">' + onboarding.completed_count + '/' + onboarding.total_count + '</span>' +
      '</div>' +
      '<div class="card-body">' +
        '<ul class="onboarding-steps">' +
          onboarding.steps.map(function (s) {
            var link = ONBOARDING_STEP_LINK[s.key];
            return '<li class="' + (s.done ? 'done' : '') + '">' +
              '<span class="onboarding-mark">' + (s.done ? '✓' : '○') + '</span>' +
              (s.done || !link
                ? '<span>' + esc(s.label) + '</span>'
                : '<a href="' + link + '">' + esc(s.label) + '</a>') +
            '</li>';
          }).join('') +
        '</ul>' +
        (nextStep ? '<p class="muted mt-1 mb-0">Next: ' + esc(nextStep.label) + '</p>' : '') +
      '</div>' +
    '</div>';
  }

  // Progressive disclosure for the Drafted follow-ups / Tasks sections —
  // collapsed to a single "Show N …" bar until clicked, per zone. Nothing
  // renders at all when there is nothing behind it: "Show 0 tasks" is not
  // a button worth offering.
  function collapsibleDashboardSection(opts) {
    if (!opts.count) return '';
    if (!opts.open) {
      return '<div class="card mt-2"><button class="collapsible-toggle" id="' + opts.toggleId + '">' +
        '<span>' + esc(opts.showLabel) + '</span><span class="collapsible-chevron">▾</span>' +
      '</button></div>';
    }
    return '<div class="mt-2">' + card(opts.cardTitle, opts.bodyHtml, {
      flush: true,
      actions: (opts.cardActions || '') + '<button class="btn-quiet" id="' + opts.toggleId + '">Hide</button>',
    }) + '</div>';
  }

  /* ══ COMMAND CENTER ═════════════════════════════════════════════════════
     The daily habit. A morning briefing, not a control room: the numbers,
     the brief, and who to call — everything else (drafted follow-ups, open
     tasks) is one click away, not on screen by default. */
  var AT_RISK_BANNER_KEY = 'archta.atRiskBannerDismissed';

  R.screens.dashboard = {
    render: async function (view, params, query) {
      // Documentation's dashboard is a different question entirely — what
      // still needs doing on paper, none of it financial — and the backend
      // answers it with a different shape (routes/dashboard.js's
      // documentationDashboard), not a stripped-down copy of the KPI one
      // below. Same reason it gets its own render path here.
      if (R.state.user.role === 'documentation') {
        return renderDocumentationDashboard(view);
      }

      if (query.project) projectFilter = query.project;
      var scope = projectFilter ? '?project_id=' + encodeURIComponent(projectFilter) : '';

      var canSeeAtRisk = R.can('atRisk.read');
      var canSeeBrief = R.can('brief.read');

      // SECTION 23 — owner only: inviting a team member and setting up
      // branding are workspace-wide decisions nobody else on the team can
      // act on, same reasoning the critical-projects card below restricts
      // itself to the owner.
      var wantsOnboarding = R.state.user.role === 'owner';

      var results = await Promise.all([
        api('/dashboard' + scope),
        // A Sales Executive and Documentation never reach GET /at-risk — the
        // server would 403 it, so this simply isn't asked for them.
        canSeeAtRisk ? api('/dashboard/at-risk' + scope) : Promise.resolve([]),
        api('/tasks?status=open'),
        wantsOnboarding ? api('/dashboard/onboarding').catch(function () { return null; }) : Promise.resolve(null),
      ]);

      var d = results[0], atRisk = results[1], tasks = results[2], onboarding = results[3];
      // AUDIT FIX (DC4) — d.overdue/d.open_tasks/d.projects are read below
      // with plain dot-access, unlike the brief-related fields further down
      // this same function, which are all consistently guarded. Safe today
      // only because routes/dashboard.js always returns these three keys
      // unconditionally on every success response — normalized once here so
      // a future backend change that makes any of them conditionally absent
      // (the way latest_brief/critical_projects already are, per role)
      // degrades to "0/empty" instead of crashing the whole dashboard.
      d.overdue = d.overdue || { count: 0, amount: 0 };
      d.open_tasks = d.open_tasks || { total: 0, from_ai: 0 };
      d.projects = d.projects || [];
      // The 4 KPI tiles read a lot better as ₦28.5m than ₦28,450,000 once
      // the grid has collapsed to one column — checked at render time, not
      // in a media query, because there is no CSS way to swap which STRING
      // a tile contains, only how it is styled.
      var kpiMoney = window.innerWidth < 480 ? nairaShort : naira;
      // Collections and a Sales Executive never get a brief back at all
      // (routes/dashboard.js only fetches one for Owner/Sales Director) —
      // d.latest_brief is already null for them, same as canSeeBrief being
      // false; both checks below agree.
      var brief = canSeeBrief ? d.latest_brief : null;
      var drafts = (brief && brief.payload && brief.payload.follow_ups) || [];
      var risks = (brief && brief.payload && brief.payload.risks) || [];

      // TASK 2.5 — buyer-name clickthrough in the brief. aiBrief.js now
      // attaches customer_id alongside customer_name on every risks/
      // follow_ups entry (aiBrief.js's resolveRefs/buildFallbackBrief), so
      // this is a direct lookup rather than a guess against a separately-
      // loaded list — covers every buyer the brief actually mentions, not
      // just ones that also happen to be in today's at-risk view.
      var buyerIdByName = {};
      risks.concat(drafts).forEach(function (r) {
        if (r.customer_name && r.customer_id) buyerIdByName[r.customer_name] = r.customer_id;
      });

      var lines = [];
      if (canSeeAtRisk && atRisk.length) lines.push('<span class="greeting-line clay"><b>' + atRisk.length + '</b> ' + (atRisk.length === 1 ? 'buyer needs' : 'buyers need') + ' chasing</span>');
      if (d.overdue.count) lines.push('<span class="greeting-line clay"><b>' + nairaShort(d.overdue.amount) + '</b> overdue</span>');
      if (d.due_next_7_days) lines.push('<span class="greeting-line"><b>' + nairaShort(d.due_next_7_days) + '</b> due this week</span>');
      if (d.open_tasks.total) lines.push('<span class="greeting-line gold"><b>' + d.open_tasks.total + '</b> open ' + (d.open_tasks.total === 1 ? 'task' : 'tasks') + '</span>');
      if (!lines.length) lines.push('<span class="greeting-line">Nothing is overdue. Nothing is due this week.</span>');

      var projectPills = d.projects.length > 1
        ? '<div class="filter-row">' +
            '<button class="pill' + (projectFilter ? '' : ' is-on') + '" data-project="">All projects</button>' +
            d.projects.map(function (p) {
              return '<button class="pill' + (projectFilter === p.id ? ' is-on' : '') + '" data-project="' + esc(p.id) + '">' + esc(p.name) + '</button>';
            }).join('') +
          '</div>'
        : '';

      // SECTION 1 — the browser's own permission prompt can only ever be
      // triggered by a real user gesture (a click), never fired
      // automatically on page load — so this is a banner with a button,
      // not the OS prompt appearing on its own. Shown once per browser
      // (R.dismissPushBanner/localStorage) whether granted or dismissed;
      // Notification.permission itself is what stops it reappearing after
      // the browser's own prompt is answered either way.
      var showPushBanner = R.shouldShowPushBanner();

      // CHAT-3 — a proactive nudge below the KPI row when the backend's own
      // at-risk list (GET /dashboard/at-risk, loaded above) is non-empty.
      // Dismissed per browser session: sessionStorage, so it stays gone for
      // this visit and comes back on the next one if buyers are still at risk.
      var atRiskBannerDismissed = false;
      try { atRiskBannerDismissed = window.sessionStorage.getItem(AT_RISK_BANNER_KEY) === '1'; } catch (e) { /* storage blocked: just show it */ }
      var atRiskCount = canSeeAtRisk ? atRisk.length : 0;
      var atRiskBanner = atRiskCount > 0 && !atRiskBannerDismissed
        ? '<div class="notice at-risk-banner mt-2 mb-0" id="at-risk-banner" role="status">' +
            '<span><b>' + atRiskCount + '</b> ' + (atRiskCount === 1 ? 'buyer needs' : 'buyers need') + ' attention today — ' +
              '<a href="#/at-risk">view at-risk</a></span>' +
            '<button type="button" class="icon-btn at-risk-banner-close" id="btn-dismiss-at-risk" aria-label="Dismiss">×</button>' +
          '</div>'
        : '';

      view.innerHTML =
        (showPushBanner
          ? '<div class="notice info mb-2" id="push-banner">' +
              '<div class="flex-row justify-between align-center gap-10">' +
                '<span>Turn on notifications for payments, the morning brief, and buyers falling behind — even when this tab is closed.</span>' +
                '<div class="btn-row">' +
                  '<button class="btn primary" id="btn-enable-push">Enable notifications</button>' +
                  '<button class="btn-quiet" id="btn-dismiss-push">Not now</button>' +
                '</div>' +
              '</div>' +
            '</div>'
          : '') +

        // SECTION 15 — "a prominent warning card... visible to owner
        // only". First thing on the screen, before even the greeting —
        // d.critical_projects is already [] for every other role (see
        // routes/dashboard.js), so this never renders for them regardless.
        (d.critical_projects && d.critical_projects.length
          ? '<div class="notice mb-2">' +
              d.critical_projects.map(function (p) {
                return '<b>' + esc(p.project_name) + '</b> is showing signs of operational stress ' +
                  '(health score ' + p.health_score + '/100). Review immediately.';
              }).join('<br>') +
            '</div>'
          : '') +

        // Keep the checklist visible until it is actually complete. Hiding it
        // at an arbitrary halfway point strands an owner with unfinished
        // setup work and no reminder or shortcut back to it.
        (onboarding && onboarding.completed_count < onboarding.total_count ? onboardingCardHtml(onboarding) : '') +

        '<div class="greeting"><h1>' + esc(greeting()) + '</h1>' +
          '<div class="greeting-lines">' + lines.join('') + '</div></div>' +

        projectPills +

        // ZONE 1 — the numbers, first: moved ahead of the brief so the
        // three-zone order on screen (numbers, brief, who to call) matches
        // the order this HTML is actually built in.
        // ₦28,450,000 at 18px (the mobile .stat-value size) is the widest
        // thing on a 4-up grid squeezed to one column — nairaShort's
        // ₦28.5m fits the tile instead of wrapping or overflowing it.
        '<div class="grid cols-4">' +
          stat('Collected this month', kpiMoney(d.collected_this_month), {
            tone: 'moss', sub: R.plural(d.collected_this_month_count, 'payment'),
            notes: d.escrow ? escrowNotes(d.escrow.in_escrow_matched_in_month, d.escrow.in_escrow_unmatched, d.escrow.unmatched_label, kpiMoney) : [],
          }) +
          stat('Outstanding', kpiMoney(d.outstanding_total), { sub: R.plural(d.outstanding_count, 'installment') }) +
          stat('Overdue', kpiMoney(d.overdue.amount), {
            tone: 'clay',
            sub: d.overdue.count ? R.plural(d.overdue.count, 'installment') : 'All current',
          }) +
          stat('Due in 7 days', kpiMoney(d.due_next_7_days), { sub: R.plural(d.due_next_7_days_count, 'installment') }) +
        '</div>' +
        '<p class="page-sub mt-1 mb-0">' + esc(projectFilter ? 'One project' : 'All projects') +
          (R.state.user.role === 'sales_rep' ? ', your own reservations' : '') + ', as of ' + esc(fmtDate(d.as_of)) +
          '. Outstanding and overdue are all time; cancelled reservations are left out.' +
          (d.unallocated_credit ? ' ' + esc(naira(d.unallocated_credit)) + ' of unallocated credit.' : '') +
          (d.units ? ' Units: ' + d.units.available + ' available, ' + d.units.reserved + ' reserved, ' + d.units.sold + ' sold.' : '') + '</p>' +

        atRiskBanner +

        // The collections forecast card (Intelligence's small version). Filled
        // after first paint, so the dashboard never waits on — or fails for — it.
        '<div id="rev-summary-slot"></div>' +

        // ZONE 2 — the Morning Brief, full width and dominant. Owner and
        // Sales Director only. Collections and a Sales Executive see their
        // own KPIs above instead; there is nothing strategic here for
        // either of them to read, and no button that would only 403 if
        // pressed.
        (canSeeBrief
          ? '<div class="brief mt-2">' +
              '<div class="brief-head">' +
                '<span class="eyebrow">Morning Brief</span>' +
                // "Today at 07:14" rather than a bare date. Checking the dashboard
                // at 8pm, the only thing worth knowing about the brief is whether
                // it is this morning's — and a date cannot answer that.
                '<span class="brief-meta">' + esc(brief
                  ? [R.fmtRelative(brief.created_at) || brief.brief_date,
                     brief.generated_by === 'fallback' ? 'rule-based' : ''].filter(Boolean).join(' · ')
                  : '') + '</span>' +
              '</div>' +
              '<p class="brief-body' + (brief ? '' : ' is-muted') + '" id="brief-summary">' +
                (brief
                  ? linkifyBuyerNames(brief.summary, buyerIdByName)
                  : esc('No brief yet. The first one is written automatically at 7:00 AM Lagos time, or you can generate it now.')) +
              '</p>' +

              // A degraded morning is stated, not disguised. Without this a
              // rule-based brief reads as the AI's work, and nobody knows to look
              // at it more carefully or to try again.
              (brief && brief.payload && brief.payload.model_error
                ? '<div class="notice info mt-1 mb-0">' +
                    (brief.payload.fallback_reason === 'daily_cap'
                      ? 'This workspace has used today\'s AI allowance, so this brief was built from the rules. '
                      : 'The AI was unavailable this morning, so this brief was built from the rules. ') +
                    'The figures are correct; only the wording is plainer.' +
                  '</div>'
                : '') +

              // SECTION 11 — Market Intelligence Agent folds its weekly
              // report into the SAME brief row (marketIntelAgent.js's own
              // comment on why), so this only ever appears on the Monday it
              // was generated and every day after until the next Monday
              // refreshes it — never a second, competing brief section.
              (brief && brief.payload && brief.payload.market_intelligence && brief.payload.market_intelligence.summary
                ? '<div class="notice mt-1 mb-0">' +
                    '<b>Market Intelligence</b><br>' + esc(brief.payload.market_intelligence.summary) +
                    (brief.payload.market_intelligence.signals || []).map(function (s) {
                      return '<div class="page-sub mt-1">' + esc(s.detail) + '</div>';
                    }).join('') +
                  '</div>'
                : '') +

              // SECTION 15 — Monday only (aiBrief.js only ever computes
              // this that one day), owner only — the same field exists in
              // brief.payload for a Sales Director too (the brief row is
              // shared, not role-specific), but this block is what
              // actually decides whether it is shown.
              (R.can('projectHealth.read') && brief && brief.payload && brief.payload.project_health_summary
                ? '<div class="notice mt-1 mb-0">' +
                    '<b>Project health</b> — ' +
                    R.plural(brief.payload.project_health_summary.critical_count, 'project') + ' critical, ' +
                    R.plural(brief.payload.project_health_summary.warning_count, 'project') + ' warning.<br>' +
                    brief.payload.project_health_summary.projects.map(function (p) {
                      return esc(p.project_name) + ': ' + p.health_score + '/100';
                    }).join(' · ') +
                  '</div>'
                : '') +

              // SECTION 11 — Document Agent flags anything unsigned 21+ days.
              (brief && brief.payload && (brief.payload.high_priority_documents || []).length
                ? '<div class="notice warn mt-1 mb-0">' +
                    '<b>Unsigned documents</b><br>' +
                    brief.payload.high_priority_documents.map(function (d) {
                      return esc(d.customer_name) + ' — ' + esc(formatDocType(d.doc_type)) + ', ' + d.days_unsigned + ' days unsigned';
                    }).join('<br>') +
                  '</div>'
                : '') +

              // Buyers needing attention — the Payment Stress category (Elevated
              // and Critical), deterministic and attached to the payload by
              // aiBrief.js, so it is present whether today's brief was written
              // by AI or the rule-based fallback. A brief generated before this
              // existed carries no such key and simply shows no block.
              (brief && brief.payload && (brief.payload.buyers_needing_attention || []).length
                ? '<div class="notice mt-1 mb-0">' +
                    '<b>Buyers needing attention</b><br>' +
                    brief.payload.buyers_needing_attention.map(function (r) {
                      return esc(r.customer_name) +
                        (r.unit_number ? ' — Unit ' + esc(r.unit_number) : '') +
                        (r.project ? ' (' + esc(r.project) + ')' : '') +
                        ' — ' + stressBadge({ category: r.category }, { noFact: true });
                    }).join('<br>') +
                  '</div>'
                : '') +

              // FEATURE — buyer sentiment analysis. Same deterministic,
              // code-computed treatment as the block just above —
              // present regardless of whether the model or the fallback
              // wrote today's brief.
              (brief && brief.payload && (brief.payload.at_risk_sentiment || []).length
                ? '<div class="notice mt-1 mb-0">' +
                    brief.payload.at_risk_sentiment.map(function (s) {
                      return esc(s.customer_name) + ' — sentiment flagged as at-risk based on recent messages';
                    }).join('<br>') +
                  '</div>'
                : '') +

              (risks.length
                ? '<ol class="risk-list">' + risks.slice(0, 3).map(function (r, i) {
                    var buyerId = buyerIdByName[r.customer_name];
                    // data-buyer is what wireRiskRows(view) below already
                    // listens for — the same attribute the At-Risk card's
                    // own "Open" button uses — so a row with a resolved id
                    // opens the buyer drawer for free, no new wiring needed.
                    return '<li class="risk-list-row"' + (buyerId ? ' data-buyer="' + esc(buyerId) + '"' : '') + '>' +
                      '<span class="risk-list-num">' + (i + 1) + '.</span>' +
                      '<span class="risk-list-text">' +
                        '<b>' + esc(r.customer_name) + '</b>' +
                        ' / ' + esc(nairaShort(r.overdue_amount)) +
                        ' · ' + esc(R.plural(r.missed_count, 'missed installment')) +
                        ' · ' + esc(R.plural(r.days_late, 'day')) + ' overdue' +
                      '</span>' +
                      '<span class="risk-list-dot ' + riskDotClass(r.days_late) + '"></span>' +
                    '</li>';
                  }).join('') + '</ol>' +
                  (risks.length > 3
                    ? '<a class="btn-quiet risk-list-viewall" href="#/at-risk">View all ' + risks.length + ' →</a>'
                    : '')
                : '') +
              '<div class="brief-actions">' +
                R.ctl('brief.generate', '<button class="btn brass" id="btn-brief">Regenerate brief</button>') +
                // Every click is a paid model call. Saying so is cheaper than
                // discovering someone clicked it forty times because the wording
                // looked off.
                '<span class="brief-meta" id="brief-status">Writes a new brief — one AI call</span>' +
              '</div>' +
            '</div>'
          : '') +

        // Two revenue streams read as one number without this. Only shown once
        // there is actually a rental portfolio to report on — a pure off-plan
        // developer does not need "₦0 rental income" taking up a row forever.
        (d.collected_rental_this_month
          ? '<div class="grid cols-2 mt-2">' +
              stat('Sales income this month', naira(d.collected_sales_this_month), { tone: 'moss' }) +
              stat('Rental income this month', naira(d.collected_rental_this_month), { tone: 'gold' }) +
            '</div>'
          : '') +

        // AUDIT FIX (NF5) — the API has computed this split since outright
        // sales shipped; nothing ever rendered it, so a developer selling
        // both outright and installment units had no way to see which
        // actually drove this month's number. Same "only shown once there
        // is something to report" convention as the rental split above.
        (d.collected_outright_this_month
          ? '<div class="grid cols-2 mt-2">' +
              stat('Outright sales this month', naira(d.collected_outright_this_month), { tone: 'gold' }) +
              stat('Installment collections this month', naira(d.collected_installment_this_month)) +
            '</div>'
          : '') +

        // Outright sales not yet paid in full, by status. "Past pay-by date" is a flag for the team
        // (a task was filed), not an overdue installment, so it is kept out of At risk below.
        outrightBookCard(d.outright) +

        // ZONE 3 — at risk, full width, the third and last thing this screen
        // leads with. Capped at 5 (not 6): "who to call" is a short list to
        // scan before the first call of the day, not a second table.
        (canSeeAtRisk
          ? '<div class="mt-2">' + card('At risk', atRisk.length
              ? atRisk.slice(0, 5).map(riskRow).join('')
              : R.emptyState('All clear — no overdue buyers today.', null, null, 'check-circle'),
              { flush: true, actions: atRisk.length > 5 ? '<a class="btn-quiet" href="#/at-risk">See all ' + atRisk.length + '</a>' : '' }) + '</div>'
          : '') +

        // Everything below here is progressive disclosure: collapsed by
        // default (draftsSectionOpen/tasksSectionOpen both start false,
        // R.resetScreenState), so the screen a person actually lands on is
        // numbers, brief, who to call — nothing else, until they ask for it.
        (canSeeBrief ? collapsibleDashboardSection({
            open: draftsSectionOpen,
            count: drafts.length,
            showLabel: 'Show ' + R.plural(drafts.length, 'drafted message'),
            toggleId: 'btn-toggle-drafts',
            cardTitle: 'Drafted follow-ups',
            cardActions:
              '<button class="btn-quiet" id="btn-drafts-send-all">Send all</button>' +
              (drafts.length > 5
                ? (showAllDrafts
                    ? '<button class="btn-quiet" id="btn-drafts-collapse">Show fewer</button>'
                    : '<button class="btn-quiet" id="btn-drafts-see-all">See all ' + drafts.length + '</button>')
                : ''),
            // SECTION 15 — the in-progress queue banner sits above the draft
            // list itself, visible regardless of showAllDrafts, so leaving
            // the dashboard mid-sequence and coming back still shows where
            // the queue is.
            bodyHtml: whatsappQueueBannerHtml() + (showAllDrafts ? drafts : drafts.slice(0, 5)).map(draftRow).join(''),
          }) : '') +

        collapsibleDashboardSection({
          open: tasksSectionOpen,
          count: tasks.length,
          showLabel: 'Show ' + R.plural(tasks.length, 'open task'),
          toggleId: 'btn-toggle-tasks',
          cardTitle: 'Tasks',
          cardActions: '<a class="btn-quiet" href="#/tasks">All tasks</a>',
          bodyHtml: tasks.slice(0, 7).map(taskRow).join(''),
        });

      var setup = view.querySelector('.onboarding-card');
      if (setup) foldCards('dashboard', [setup]);

      R.qsa('[data-project]', view).forEach(function (pill) {
        pill.addEventListener('click', function () {
          projectFilter = pill.dataset.project || null;
          R.reload();
        });
      });

      if (R.can('forecast.read')) {
        var revSlot = R.el('rev-summary-slot');
        api('/reports/revenue-forecast/summary' + scope).then(function (s) {
          // A re-render may have replaced the dashboard while this was in flight.
          if (revSlot && revSlot.isConnected) revSlot.innerHTML = revSummaryCard(s);
        }).catch(function () { /* the card is an extra; its failure is not the dashboard's */ });
      }

      R.onClick(view, '#btn-enable-push', async function () {
        await R.subscribeToPush();
        R.dismissPushBanner();
        toast('Notifications enabled.', 'ok');
        R.refreshNotifBell();
        R.reload();
      });

      R.onClick(view, '#btn-dismiss-push', function () {
        R.dismissPushBanner();
        R.reload();
      });

      R.onClick(view, '#btn-dismiss-at-risk', function () {
        try { window.sessionStorage.setItem(AT_RISK_BANNER_KEY, '1'); } catch (e) { /* storage blocked: gone until the next render */ }
        var banner = document.getElementById('at-risk-banner');
        if (banner) banner.remove();
      });

      R.onClick(view, '#btn-toggle-drafts', function () { draftsSectionOpen = !draftsSectionOpen; R.reload(); });
      R.onClick(view, '#btn-toggle-tasks', function () { tasksSectionOpen = !tasksSectionOpen; R.reload(); });

      R.onClick(view, '#btn-drafts-see-all', function () { showAllDrafts = true; R.reload(); });
      R.onClick(view, '#btn-drafts-collapse', function () { showAllDrafts = false; R.reload(); });

      R.onClick(view, '#btn-drafts-send-all', function () {
        R.whatsappQueue.start(drafts);
        R.reload();
      });
      R.onClick(view, '#btn-drafts-queue-skip', function () {
        R.whatsappQueue.skip();
        R.reload();
      });
      R.onClick(view, '#btn-drafts-queue-done', function () {
        R.whatsappQueue.done();
        R.reload();
      });

      // R.onClick disables the button for the duration, which is the debounce:
      // a frustrated developer cannot queue twenty model calls by clicking
      // twenty times.
      R.onClick(view, '#btn-brief', async function () {
        R.el('brief-status').textContent = 'reading payments, schedules and documents…';
        try {
          var fresh = await api.post('/brief/generate');
          toast(fresh.generated_by === 'fallback'
            ? 'Brief rebuilt from the rules — the AI was unavailable.'
            : 'Brief regenerated.', 'ok');
          await R.reload();
        } finally {
          var status = R.el('brief-status');
          if (status) status.textContent = 'Writes a new brief — one AI call';
        }
      });

      wireDrafts(view);
      wireTasks(view);
      wireRiskRows(view);
    },
  };

  // Documentation's whole dashboard: what still needs doing on paper, and
  // nothing else — matches routes/dashboard.js's documentationDashboard,
  // which is the only thing GET /dashboard returns for this role.
  async function renderDocumentationDashboard(view) {
    var d = await api('/dashboard');

    view.innerHTML =
      '<div class="greeting"><h1>' + esc(greeting()) + '</h1>' +
        '<div class="greeting-lines">' +
          (d.pending_letters
            ? '<span class="greeting-line gold"><b>' + d.pending_letters + '</b> ' + (d.pending_letters === 1 ? 'letter' : 'letters') + ' to generate</span>'
            : '') +
          (d.unsigned_deeds
            ? '<span class="greeting-line clay"><b>' + d.unsigned_deeds + '</b> unsigned ' + (d.unsigned_deeds === 1 ? 'deed' : 'deeds') + '</span>'
            : '') +
          (!d.pending_letters && !d.unsigned_deeds
            ? '<span class="greeting-line">Nothing pending.</span>'
            : '') +
        '</div></div>' +

      '<div class="grid cols-4 mt-2">' +
        stat('Pending', String(d.by_status.pending)) +
        stat('Generated', String(d.by_status.generated)) +
        stat('Sent', String(d.by_status.sent)) +
        stat('Signed', String(d.by_status.signed), { tone: 'moss' }) +
      '</div>' +

      '<div class="mt-2">' +
        card(null, '<div class="center-pad">' +
          '<a class="btn primary" href="#/documents">Go to Documents</a>' +
        '</div>') +
      '</div>';
  }

  function inventoryHtml(units) {
    var total = units.available + units.reserved + units.sold;
    if (!total) return '<div class="empty compact">No units yet. <a class="link-quiet" href="#/projects">Create a project</a> to add some.</div>';
    var pct = function (n) { return (n / total) * 100; };
    return '<div class="units-bar">' +
        '<div class="seg-sold" data-w="' + pct(units.sold) + '"></div>' +
        '<div class="seg-reserved" data-w="' + pct(units.reserved) + '"></div>' +
        '<div class="seg-available" data-w="' + pct(units.available) + '"></div>' +
      '</div>' +
      '<div class="units-legend">' +
        '<span><i class="swatch sold"></i>Sold ' + units.sold + '</span>' +
        '<span><i class="swatch reserved"></i>Reserved ' + units.reserved + '</span>' +
        '<span><i class="swatch available"></i>Available ' + units.available + '</span>' +
        '<span class="faint">' + R.plural(total, 'unit') + '</span>' +
      '</div>';
  }

  // Wraps every occurrence of a known buyer name in `text` with a clickable
  // span carrying data-buyer — picked up by the same wireRiskRows/[data-buyer]
  // wiring the At-Risk card already uses. Longest names first, so "Chidi
  // Okafor" matches before a shorter name that happens to be a substring of
  // it. Always returns escaped, safe-to-insert HTML, even with an empty map.
  function linkifyBuyerNames(text, nameMap) {
    // AUDIT FIX (DC3) — pattern.exec(text) coerces a non-string text to
    // the string "undefined" for MATCHING purposes only; the text.slice()
    // calls below still operate on the real (non-string) variable, which
    // throws if a match is ever found. Currently unreachable (every
    // aiBrief.js code path populates brief.summary), but a malformed or
    // manually-edited brief row would otherwise crash the whole dashboard.
    if (typeof text !== 'string') return esc(text);
    var names = Object.keys(nameMap).filter(Boolean).sort(function (a, b) { return b.length - a.length; });
    if (!names.length) return esc(text);
    var pattern = new RegExp('(' + names.map(function (n) {
      return n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }).join('|') + ')', 'g');
    var out = '', lastIndex = 0, match;
    while ((match = pattern.exec(text))) {
      out += esc(text.slice(lastIndex, match.index));
      out += '<span class="brief-buyer-link" data-buyer="' + esc(nameMap[match[0]]) + '">' + esc(match[0]) + '</span>';
      lastIndex = match.index + match[0].length;
    }
    out += esc(text.slice(lastIndex));
    return out;
  }

  // Design item 1 — the brief's own numbered risk list. Four discrete
  // buckets off days_late, not the AI's own low/medium/high severity field
  // (a coarser, narrative read) — a plain, deterministic threshold on one
  // number, so the same buyer always gets the same colour regardless of
  // which words a model or the fallback wrote around them.
  function riskDotClass(daysLate) {
    var d = Number(daysLate) || 0;
    if (d >= 300) return 'risk-dot-red';
    if (d >= 90) return 'risk-dot-amber';
    if (d >= 30) return 'risk-dot-yellow';
    return 'risk-dot-grey';
  }

  function riskRow(c) {
    var phone = c.customer.phone ? String(c.customer.phone) : '';
    // R.waLink normalizes 0803… to 234803…. Stripping non-digits (what this
    // used to do) produced wa.me/08031234567, which opens WhatsApp and then
    // says the number is incorrect — on the screen reps use most.
    var whatsapp = R.waLink(phone);
    var project = (c.unit && c.unit.re_projects && c.unit.re_projects.name) || '';
    var meta = [project, c.unit && c.unit.unit_number ? 'Unit ' + c.unit.unit_number : '',
      R.plural(c.overdue_count, 'missed payment')].filter(Boolean).map(esc).join(' · ');

    var flags = '';
    // TASK 2.24 — graduated by how late: 1-30 days reads as amber (the
    // .late-tag base style), 31-365 as red, 365+ as bold red. The LEGAL
    // escalation badge just below stays red regardless of day count — that
    // one signals a stage, not a duration, and the two must not be confused.
    if (c.days_late) {
      var lateClass = c.days_late > 365 ? 'late-tag severe' : c.days_late > 30 ? 'late-tag danger' : 'late-tag';
      flags += '<span class="' + lateClass + '">' + R.plural(c.days_late, 'day') + ' late</span>';
    }
    if (c.escalation && c.escalation.stage !== 'none') flags += badge(c.escalation.stage);
    // The one Payment Stress category (it replaced a "DEFAULT RISK HIGH" tag
    // driven by a score). Shown only when the server sent one: no permission or
    // not assessed yet reads as nothing. The "N days late" tag above is the
    // overdue fact an Insufficient Data buyer always carries.
    if (c.payment_stress) flags += stressBadge(c.payment_stress, { noFact: true });
    if (c.promise) {
      flags += '<span class="promise-tag' + (c.promise.status === 'broken' ? ' broken' : '') + '">' +
        (c.promise.status === 'broken' ? 'Broke promise of ' : 'Promised ') + esc(fmtDate(c.promise.promised_date)) +
        '</span>';
    }

    return '<div class="record">' +
      // Clicking anywhere in the top row (name, meta, or amount) opens the
      // buyer — no separate "Open" button competing with Call/WhatsApp/Log a
      // promise for space in record-actions below. Same guard as the brief's
      // own numbered risk list just above: omit data-buyer entirely rather
      // than render it empty when c.customer.id is missing, so a click here
      // can never fire openCustomer('') and 500 the buyer drawer's fetches.
      '<div class="record-top' + (c.customer.id ? ' is-clickable" data-buyer="' + esc(c.customer.id) : '') + '">' +
        '<div><div class="record-name">' + esc(c.customer.full_name) + '</div>' +
        '<div class="record-meta">' + meta + '</div></div>' +
        '<div class="record-amount">' + naira(c.overdue_amount) + '</div>' +
      '</div>' +
      (flags ? '<div class="record-flags">' + flags + '</div>' : '') +
      riskFacts(c) +
      '<div class="record-actions">' +
        (phone ? '<a class="action-link" href="tel:' + esc(phone) + '" data-customer-id="' + esc(c.customer.id) + '" data-customer-name="' + esc(c.customer.full_name) + '">Call</a>' : '') +
        (whatsapp ? '<a class="action-link" target="_blank" rel="noopener" href="' + esc(whatsapp) + '">WhatsApp</a>' : '') +
        // A promise the morning sweep already flagged open or broken still
        // needs a way out that isn't "wait for the buyer to pay" — paid in
        // cash at the office, or withdrawn on a second call. Without this the
        // only path off the at-risk list was the automatic one.
        (c.promise
          ? R.ctl('promise.write', '<button class="action-link" data-resolve-promise="' + esc(c.promise.id) + '" data-resolve-status="kept">Mark kept</button>' +
            '<button class="action-link" data-resolve-promise="' + esc(c.promise.id) + '" data-resolve-status="cancelled">Cancel promise</button>')
          : R.ctl('promise.write', '<button class="action-link" data-promise="' + esc(c.oldest_schedule_id) + '" data-name="' + esc(c.customer.full_name) + '">Log a promise</button>')) +
        // SECTION 8 — surfaces once escalationService has already moved this
        // reservation to its worst stage; opening the case itself is still a
        // deliberate, owner-only click (legal.manage), never automatic.
        (c.escalation && c.escalation.stage === 'legal'
          ? R.ctl('reservation.legalCase', '<button class="action-link" data-open-legal-case="' + esc(c.reservation_id) + '" data-customer-id="' + esc(c.customer.id) +
            '" data-name="' + esc(c.customer.full_name) + '">Open legal case</button>')
          : '') +
      '</div>' +
    '</div>';
  }

  // The four things worth knowing before dialling. Absent on a row that was not given them.
  function riskFacts(c) {
    if (c.total_outstanding === undefined) return '';
    var fact = function (label, value) {
      return '<div><dt>' + esc(label) + '</dt><dd>' + esc(value) + '</dd></div>';
    };
    var contact = c.last_contact
      ? fmtDate(c.last_contact.at) + ' · ' + String(c.last_contact.type).replace(/_/g, ' ')
      : 'None logged';
    return '<dl class="record-facts">' +
      fact('Total still owed', c.total_outstanding === null ? '—' : naira(c.total_outstanding)) +
      fact('Next due', c.next_due ? fmtDate(c.next_due) : 'Nothing further scheduled') +
      fact('Last payment', c.last_payment ? fmtDate(c.last_payment) : 'None recorded') +
      fact('Last contact', contact) +
    '</dl>';
  }

  // Same rows, a different first call. 'priority' is the server's own order.
  var RISK_ORDERS = [
    ['priority', 'Priority'],
    ['amount', 'Largest overdue', function (a, b) { return Number(b.overdue_amount) - Number(a.overdue_amount); }],
    ['late', 'Longest late', function (a, b) { return Number(b.days_late) - Number(a.days_late); }],
    ['quiet', 'Longest without contact', function (a, b) {
      var x = a.last_contact ? a.last_contact.at : '', y = b.last_contact ? b.last_contact.at : '';
      return x < y ? -1 : x > y ? 1 : 0;
    }],
  ];

  function wireRiskRows(root) {
    R.qsa('[data-promise]', root).forEach(function (button) {
      button.addEventListener('click', function () { promiseModal(button.dataset.promise, button.dataset.name); });
    });
    R.qsa('[data-resolve-promise]', root).forEach(function (button) {
      button.addEventListener('click', async function () {
        var status = button.dataset.resolveStatus;
        var ok = await R.confirm({
          title: status === 'kept' ? 'Mark promise kept' : 'Cancel this promise',
          message: status === 'kept'
            ? 'Marks this promise kept without waiting for the sweep — use this when the money arrived outside Paystack, e.g. paid in cash at the office.'
            : 'Withdraws this promise. Use this when the buyer walked it back on a later call.',
          confirmLabel: status === 'kept' ? 'Mark kept' : 'Cancel promise',
        });
        if (!ok) return;
        try {
          await api.patch('/promises/' + button.dataset.resolvePromise + '/status', { status: status });
          toast(status === 'kept' ? 'Promise marked kept.' : 'Promise cancelled.', 'ok');
          R.reload();
        } catch (err) { toast(err.message, 'err'); }
      });
    });
    R.qsa('[data-buyer]', root).forEach(function (node) {
      node.addEventListener('click', function () { openCustomer(node.dataset.buyer); });
    });
    R.onClick(root, '[data-open-legal-case]', async function (button) {
      await openLegalCaseModal(button.dataset.openLegalCase, button.dataset.customerId, button.dataset.name);
    });
  }

  // SECTION 8 — opening a legal case from the at-risk row or the buyer
  // drawer. Owner only (legal.manage) — the button that leads here is
  // itself hidden from anyone else.
  async function openLegalCaseModal(reservationId, customerId, customerName) {
    var confirmed = await R.confirm({
      title: 'Open a legal case for ' + customerName + '?',
      message: 'This records the legal case and prepares a formal demand letter in the background. Nothing is sent to ' +
        customerName + ': you get a task with a drafted message to review and send yourself if you decide to. ' +
        'This cannot be undone from here.',
      confirmLabel: 'Open legal case',
      danger: true,
    });
    if (!confirmed) return;

    // Audit C1-L12: no automatic message to the buyer, no rendering in the request.
    await api.post('/legal-cases', { customer_id: customerId, reservation_id: reservationId });
    toast('Legal case opened. The demand letter is being prepared, and a task with a drafted message is in your Tasks. Nothing was sent to the buyer.', 'ok');
    R.reload();
  }

  // Logged while the rep still has the buyer on the phone. Anything that takes
  // longer than the call itself does not get filled in.
  function promiseModal(scheduleId, customerName) {
    R.modal({
      title: 'Log a promise to pay',
      body:
        '<p class="muted mb-2">' + esc(customerName) + ' said they would pay. Write down when, and the morning sweep will notice if the date passes.</p>' +
        '<div class="field-row">' +
          '<div class="field"><label for="p-date">Promised date</label>' +
            '<input class="input" id="p-date" name="promised_date" type="date" required min="' + R.todayISO() + '"></div>' +
          '<div class="field"><label for="p-amount">Amount promised</label>' +
            '<div class="input-money"><input class="input" id="p-amount" name="promised_amount" type="text" inputmode="decimal" autocomplete="off" spellcheck="false" data-money placeholder="Optional"></div></div>' +
        '</div>' +
        '<div class="field"><label for="p-who">Who did you speak to?</label>' +
          '<input class="input" id="p-who" name="spoke_to" placeholder="The buyer, their spouse, their PA…"></div>' +
        '<div class="field"><label for="p-notes">Notes</label>' +
          '<textarea class="textarea" id="p-notes" name="notes" placeholder="Anything worth remembering next time"></textarea></div>',
      submitLabel: 'Save promise',
      onSubmit: async function (form, close) {
        var v = R.values(form);
        await api.post('/promises', {
          schedule_id: scheduleId,
          promised_date: v.promised_date,
          // exactly what was typed, judged by the one amount rule (amount.js); blank = no amount promised
          promised_amount: window.AmountRule.parse(v.promised_amount, { required: false }),
          spoke_to: v.spoke_to || null,
          notes: v.notes || null,
        });
        close();
        toast('Promise logged.', 'ok');
        R.reload();
      },
    });
  }

  // SECTION 15 — read fresh on every render (dashboard reload, or coming
  // back from WhatsApp Web) rather than cached, since R.whatsappQueue.current()
  // is sessionStorage-backed and can change from outside this render entirely.
  function whatsappQueueBannerHtml() {
    var queue = R.whatsappQueue.current();
    // AUDIT FIX (DC2) — queue is read straight off sessionStorage
    // (readWhatsappQueue), which survives a reload and outlives this
    // browser tab's own code — a shape it wrote before a future change to
    // this object's fields would sit there un-versioned and mismatched.
    // Guarding queue.items being an array (not just queue itself) is what
    // keeps that a "the banner quietly doesn't show" case rather than a
    // full dashboard crash.
    if (!queue || !Array.isArray(queue.items)) return '';
    return '<div class="notice info mb-2 flex-row justify-between align-center gap-10">' +
      '<span>Sending ' + (queue.index + 1) + ' of ' + queue.total +
        ' — ' + esc(queue.items[queue.index] ? queue.items[queue.index].name : '') + '</span>' +
      '<div class="btn-row">' +
        '<button class="btn-quiet" id="btn-drafts-queue-skip">Skip</button>' +
        '<button class="btn-quiet" id="btn-drafts-queue-done">Done</button>' +
      '</div>' +
    '</div>';
  }

  function draftRow(draft, i) {
    return '<div class="draft">' +
      '<div class="record-name"><span class="tag-ai" title="Drafted by Archta. Nothing is sent until you send it.">Draft</span>' + esc(draft.customer_name) + '</div>' +
      '<div class="draft-text" data-draft="' + i + '">' + esc(draft.whatsapp_draft) + '</div>' +
      (draft.email_draft ? '<div class="draft-text hidden" data-draft-email="' + i + '">' + esc(draft.email_draft) + '</div>' : '') +
      '<div class="btn-row">' +
        '<button class="btn-quiet" data-copy="' + i + '">Copy for WhatsApp</button>' +
        (draft.email_draft ? '<button class="btn-quiet" data-copy-email="' + i + '">Copy email</button>' : '') +
      '</div>' +
    '</div>';
  }

  // Drafts are proposals: the AI writes, a human sends. Copy-to-clipboard is
  // the whole interaction — no message leaves the building automatically.
  function wireDrafts(root) {
    R.qsa('[data-copy]', root).forEach(function (button) {
      button.addEventListener('click', function () {
        var text = R.qs('[data-draft="' + button.dataset.copy + '"]', root).textContent;
        R.copyText(text).then(function () {
          button.textContent = 'Copied ✓';
          button.classList.add('is-done');
          setTimeout(function () {
            button.textContent = 'Copy for WhatsApp';
            button.classList.remove('is-done');
          }, 1700);
        }).catch(function () { toast('Could not copy. Select the text instead.', 'err'); });
      });
    });

    R.qsa('[data-copy-email]', root).forEach(function (button) {
      button.addEventListener('click', function () {
        var text = R.qs('[data-draft-email="' + button.dataset.copyEmail + '"]', root).textContent;
        R.copyText(text).then(function () {
          button.textContent = 'Copied ✓';
          button.classList.add('is-done');
          setTimeout(function () {
            button.textContent = 'Copy email';
            button.classList.remove('is-done');
          }, 1700);
        }).catch(function () { toast('Could not copy. Select the text instead.', 'err'); });
      });
    });
  }

  // 'ai' covers everything Archta raises by itself, rule-based or written by a model, so it is
  // named for that; anything else was typed by a person.
  function taskOrigin(t) {
    return t.source === 'ai'
      ? '<span class="tag-ai" title="Raised by Archta from your records">System</span>'
      : '<span class="tag-manual" title="Added by your team">Manual</span>';
  }

  // Urgency comes from the due date; a task carries no separate priority.
  function taskUrgency(t) {
    if (!t.due_date) return { rank: 3, html: '' };
    var due = String(t.due_date).slice(0, 10), today = R.todayISO();
    if (due < today) return { rank: 0, html: '<span class="late-tag danger">Overdue</span>' };
    if (due === today) return { rank: 1, html: '<span class="late-tag">Due today</span>' };
    return { rank: 2, html: '' };
  }

  function taskRow(t) {
    var reservation = t.re_reservations;
    var customer = reservation && reservation.re_customers;
    var unit = reservation && reservation.re_units;
    var buyer = !customer ? ''
      : customer.id && R.can('customers.read')
        ? '<button type="button" class="link-btn" data-task-buyer="' + esc(customer.id) + '">' + esc(customer.full_name) + '</button>'
        : esc(customer.full_name);
    var meta = [buyer,
      unit && unit.unit_number ? esc('Unit ' + unit.unit_number) : '',
      unit && unit.re_projects && unit.re_projects.name ? esc(unit.re_projects.name) : '',
      esc(t.due_date ? 'Due ' + fmtDate(t.due_date) : 'No due date'),
      esc(t.assignee_name ? 'With ' + t.assignee_name : 'Unassigned')].filter(Boolean).join(' · ');

    return '<div class="task">' +
      '<div class="task-body">' +
        '<div class="task-title">' + taskOrigin(t) + taskUrgency(t).html + ' ' + esc(t.title) + '</div>' +
        '<div class="task-meta">' + meta + '</div>' +
      '</div>' +
      '<div class="btn-row">' +
        '<button class="btn-quiet" data-done="' + esc(t.id) + '">Done</button>' +
        '<button class="btn-quiet" data-dismiss="' + esc(t.id) + '">Dismiss</button>' +
      '</div>' +
    '</div>';
  }

  function wireTasks(root) {
    R.qsa('[data-task-buyer]', root).forEach(function (link) {
      link.addEventListener('click', function () { openCustomer(link.dataset.taskBuyer); });
    });
    R.onClick(root, '[data-done]', async function (button) {
      await api.patch('/tasks/' + button.dataset.done + '/status', { status: 'done' });
      R.refreshCounts();
      await R.reload();
    });
    R.onClick(root, '[data-dismiss]', async function (button) {
      await api.patch('/tasks/' + button.dataset.dismiss + '/status', { status: 'dismissed' });
      R.refreshCounts();
      await R.reload();
    });
  }

  /* ══ AT RISK ════════════════════════════════════════════════════════════ */
  R.screens['at-risk'] = {
    render: async function (view) {
      var scope = projectFilter ? '?project_id=' + encodeURIComponent(projectFilter) : '';
      var results = await Promise.all([api('/dashboard/at-risk' + scope), api('/promises?status=broken')]);
      var atRisk = results[0], broken = results[1];

      var exposure = atRisk.reduce(function (sum, c) { return sum + Number(c.overdue_amount || 0); }, 0);

      view.innerHTML =
        head('At risk', 'Buyers with a missed installment, worst first. A broken promise outranks a bigger number.') +
        '<div class="grid cols-3 mb-2">' +
          stat('Buyers at risk', String(atRisk.length), { tone: atRisk.length ? 'clay' : null }) +
          stat('Total exposure', naira(exposure), { tone: 'clay' }) +
          stat('Broken promises', String(broken.length), { tone: broken.length ? 'clay' : null }) +
        '</div>' +
        (atRisk.length > 1
          ? '<div class="filter-row" role="group" aria-label="Order">' + RISK_ORDERS.map(function (o) {
              return '<button type="button" class="pill' + (o[0] === 'priority' ? ' is-on' : '') + '" data-risk-order="' + o[0] + '">' + o[1] + '</button>';
            }).join('') + '</div>'
          : '') +
        '<div id="risk-list">' + card(null, atRisk.length
          ? atRisk.map(riskRow).join('')
          : R.emptyState('All clear — no overdue buyers today.', null, null, 'check-circle'),
          { flush: true }) + '</div>';

      wireRiskRows(view);
      R.qsa('[data-risk-order]', view).forEach(function (pill) {
        pill.addEventListener('click', function () {
          var chosen = RISK_ORDERS.filter(function (o) { return o[0] === pill.dataset.riskOrder; })[0];
          var sorted = chosen[2] ? atRisk.slice().sort(chosen[2]) : atRisk;
          R.qsa('[data-risk-order]', view).forEach(function (other) { other.classList.toggle('is-on', other === pill); });
          var list = R.el('risk-list');
          list.innerHTML = card(null, sorted.map(riskRow).join(''), { flush: true });
          wireRiskRows(list);
        });
      });
    },
  };

  /* ══ TASKS ══════════════════════════════════════════════════════════════ */
  R.screens.tasks = {
    render: async function (view, params, query) {
      var status = query.status || 'open';
      var tasks = await api('/tasks?status=' + encodeURIComponent(status));
      // Open work reads most urgent first: overdue, then due today, then by date, undated last.
      if (status === 'open') {
        tasks = tasks.slice().sort(function (a, b) {
          return taskUrgency(a).rank - taskUrgency(b).rank ||
            String(a.due_date || '').localeCompare(String(b.due_date || ''));
        });
      }

      view.innerHTML =
        head('Tasks', 'One list for what you decided and what the AI suggested.',
          '<button class="btn primary" id="btn-new-task">New task</button>') +
        '<div class="filter-row">' +
          ['open', 'done', 'dismissed'].map(function (s) {
            return '<a class="pill' + (status === s ? ' is-on' : '') + '" href="#/tasks?status=' + s + '">' +
              s.charAt(0).toUpperCase() + s.slice(1) + '</a>';
          }).join('') +
        '</div>' +
        card(null, tasks.length
          ? tasks.map(status === 'open' ? taskRow : doneTaskRow).join('')
          : status === 'open'
            ? R.emptyState('No open tasks.', 'Follow-ups you create, and the ones the AI suggests, both land here.', null, 'checkmark')
            : R.emptyState(
                'No ' + status + ' tasks',
                status === 'done'
                  ? 'Tasks you mark done move here — nothing has been completed yet.'
                  : 'Tasks you dismiss move here — nothing has been dismissed yet.',
                '<button class="btn primary" id="btn-empty-task">Add a task</button>'
              ),
          { flush: true });

      if (status === 'open') wireTasks(view);

      R.qsa('#btn-new-task, #btn-empty-task', view).forEach(function (b) {
        b.addEventListener('click', function () {
          R.modal({
            title: 'New task',
            body:
              '<div class="field"><label for="t-title">Task</label>' +
                '<input class="input" id="t-title" name="title" required placeholder="Call Mrs Adeyemi about her February installment"></div>' +
              '<div class="field"><label for="t-due">Due date</label>' +
                '<input class="input" id="t-due" name="due_date" type="date"></div>' +
              '<div class="field"><label for="t-notes">Notes</label>' +
                '<textarea class="textarea" id="t-notes" name="notes"></textarea></div>',
            submitLabel: 'Add task',
            onSubmit: async function (form, close) {
              var v = R.values(form);
              if (!v.title) throw new Error('Give the task a title.');
              await api.post('/tasks', { title: v.title, due_date: v.due_date || null, notes: v.notes || null });
              close();
              toast('Task added.', 'ok');
              R.refreshCounts();
              R.reload();
            },
          });
        });
      });
    },
  };

  function doneTaskRow(t) {
    return '<div class="task"><div class="task-body">' +
      '<div class="task-title muted">' + taskOrigin(t) + ' ' + esc(t.title) + '</div>' +
      '<div class="task-meta">' + esc('Created ' + fmtDate(t.created_at) + (t.assignee_name ? ' · ' + t.assignee_name : '')) + '</div>' +
    '</div></div>';
  }

  /* ══ LOG BOOK ═══════════════════════════════════════════════════════════
     FEATURE — team attendance & log book. Free-text operational notes
     (an incident, a visitor, a decision), filterable by project and type —
     the Operations-group counterpart to Tasks: things that happened, rather
     than things still to do. */
  var LOG_ENTRY_TYPES = [
    ['incident', 'Incident'], ['update', 'Update'], ['communication', 'Communication'],
    ['decision', 'Decision'], ['visitor', 'Visitor'],
  ];

  R.screens.logs = {
    render: async function (view, params, query) {
      var projectId = query.project_id || '';
      var entryType = query.entry_type || '';

      var qs = [];
      if (projectId) qs.push('project_id=' + encodeURIComponent(projectId));
      if (entryType) qs.push('entry_type=' + encodeURIComponent(entryType));

      var results = await Promise.all([
        api('/logs' + (qs.length ? '?' + qs.join('&') : '')),
        api('/projects'),
      ]);
      var entries = results[0], projects = results[1];

      view.innerHTML =
        head('Log Book', 'Incidents, visitors, decisions and updates your team writes down. Changes made in the app are recorded separately, in Settings → Activity log.',
          '<button class="btn primary" id="btn-new-log">New entry</button>') +
        '<div class="filter-row">' +
          '<select class="select" id="log-filter-project">' +
            '<option value="">All projects</option>' +
            projects.map(function (p) {
              return '<option value="' + esc(p.id) + '"' + (projectId === p.id ? ' selected' : '') + '>' + esc(p.name) + '</option>';
            }).join('') +
          '</select>' +
          '<select class="select" id="log-filter-type">' +
            '<option value="">All types</option>' +
            LOG_ENTRY_TYPES.map(function (t) {
              return '<option value="' + t[0] + '"' + (entryType === t[0] ? ' selected' : '') + '>' + t[1] + '</option>';
            }).join('') +
          '</select>' +
          (entries.length
            ? '<input class="input filter-search" type="search" id="log-search" placeholder="Search these entries" aria-label="Search these entries">' +
              '<label class="vel-date">From <input class="input" type="date" id="log-from"></label>' +
              '<label class="vel-date">To <input class="input" type="date" id="log-to"></label>'
            : '') +
        '</div>' +
        '<div id="log-list">' + card(null, entries.length
          ? entries.map(logEntryRow).join('')
          : R.emptyState('No log entries', projectId || entryType
              ? 'Nothing matches this filter.'
              : 'Write down what happened on site or in the office, for example: “Surveyor visited Block C”, “Buyer asked to change unit”, “Fence damaged, contractor told”.',
              '<button class="btn primary" id="btn-empty-log">Add an entry</button>'),
          { flush: true }) + '</div>';

      // Over the entries already loaded (the newest 500 for the two filters above).
      function narrow() {
        var words = R.el('log-search').value.trim().toLowerCase();
        var from = R.el('log-from').value, to = R.el('log-to').value;
        var shown = entries.filter(function (e) {
          var day = e.created_at ? localDateStr(new Date(e.created_at)) : '';
          if ((from && day < from) || (to && day > to)) return false;
          return !words || [e.content, e.entry_type, e.users && (e.users.full_name || e.users.email), e.re_projects && e.re_projects.name]
            .filter(Boolean).join(' ').toLowerCase().indexOf(words) !== -1;
        });
        R.el('log-list').innerHTML = card(null, shown.length
          ? shown.map(logEntryRow).join('')
          : R.emptyState('No entries match', 'Try other words or a wider date range.'), { flush: true });
      }
      if (entries.length) {
        ['log-search', 'log-from', 'log-to'].forEach(function (id) { R.el(id).addEventListener('input', narrow); });
      }

      function goto() {
        var next = [];
        var p = R.el('log-filter-project').value;
        var t = R.el('log-filter-type').value;
        if (p) next.push('project_id=' + encodeURIComponent(p));
        if (t) next.push('entry_type=' + encodeURIComponent(t));
        window.location.hash = '#/logs' + (next.length ? '?' + next.join('&') : '');
      }
      R.el('log-filter-project').addEventListener('change', goto);
      R.el('log-filter-type').addEventListener('change', goto);

      R.qsa('#btn-new-log, #btn-empty-log', view).forEach(function (b) {
        b.addEventListener('click', function () {
          R.modal({
            title: 'New log entry',
            body:
              '<div class="field"><label for="log-type">Type</label>' +
                '<select class="select" id="log-type" name="entry_type" required>' +
                  LOG_ENTRY_TYPES.map(function (t) { return '<option value="' + t[0] + '">' + t[1] + '</option>'; }).join('') +
                '</select></div>' +
              '<div class="field"><label for="log-project">Project (optional)</label>' +
                '<select class="select" id="log-project" name="project_id">' +
                  '<option value="">Not tied to a project</option>' +
                  projects.map(function (p) { return '<option value="' + esc(p.id) + '">' + esc(p.name) + '</option>'; }).join('') +
                '</select></div>' +
              '<div class="field"><label for="log-content">What happened</label>' +
                '<textarea class="textarea" id="log-content" name="content" rows="4" required></textarea></div>',
            submitLabel: 'Add entry',
            onSubmit: async function (form, close) {
              var v = R.values(form);
              if (!v.content || !v.content.trim()) throw new Error('Describe what happened.');
              await api.post('/logs', {
                entry_type: v.entry_type, content: v.content.trim(), project_id: v.project_id || null,
              });
              close();
              toast('Logged.', 'ok');
              R.reload();
            },
          });
        });
      });
    },
  };

  function logEntryRow(entry) {
    var who = entry.users ? (entry.users.full_name || entry.users.email) : 'Someone';
    var type = LOG_ENTRY_TYPES.find(function (t) { return t[0] === entry.entry_type; });
    return '<div class="log-entry">' +
      '<div class="flex-row justify-between gap-10">' +
        '<div>' + badge(entry.entry_type) + ' <b>' + esc(type ? type[1] : entry.entry_type) + '</b>' +
          (entry.re_projects ? ' <span class="page-sub">· ' + esc(entry.re_projects.name) + '</span>' : '') + '</div>' +
        '<span class="page-sub nowrap">' + esc(R.fmtDateTime(entry.created_at)) + '</span>' +
      '</div>' +
      '<p class="mt-1">' + esc(entry.content) + '</p>' +
      '<div class="page-sub">Logged by ' + esc(who) + '</div>' +
    '</div>';
  }

  /* ══ PROJECTS ═══════════════════════════════════════════════════════════ */
  R.screens.projects = {
    render: async function (view) {
      // dashboard.read is granted to every role (routes/dashboard.js's own
      // comment: "every authenticated role may open this endpoint"), so this
      // second fetch needs no extra permission check beyond already being on
      // this screen. d.units is the same shape the dashboard used to show
      // its own inventory bar with — moved here, where the actual units live.
      var results = await Promise.all([api('/projects'), api('/dashboard')]);
      var projects = results[0], dashboardData = results[1];
      // Inventory is the developer's own book, not a rep's — permissions.js
      // documents Units/Projects as read-only for sales_rep explicitly. A
      // writable button in front of a read-only route is not a permission
      // model (same file's own words), so it's gated here, not just server-side.
      var canWrite = R.can('inventory.write');

      // SECTION 2 — milestone management is owner + sales_director only,
      // matching construction.manage in permissions.js.
      // SECTION 12 — owner only, same tier as the investor report.
      // SECTION 13 — owner/sales_director, same tier as every other
      // moderation-adjacent action in this product.

      view.innerHTML =
        head('Projects', 'Each development you are selling.',
          R.ctl('inventory.write', '<button class="btn primary" id="btn-new-project">New project</button>')) +
        // Moved here from the dashboard (it belongs with the units it
        // describes, not the morning briefing) — documentationDashboard
        // (routes/dashboard.js) returns a completely different shape with
        // no .units at all, so this only renders for a role that actually
        // gets one back.
        (projects.length && dashboardData && dashboardData.units
          ? card('Inventory', inventoryHtml(dashboardData.units)) + '<div class="mb-2"></div>'
          : '') +
        (projects.length
          ? '<div class="grid cols-3">' + projects.map(projectCard).join('') + '</div>'
          : card(null, R.emptyState(
              'No projects yet',
              'A project is one development — "Lekki Gardens Phase 2". Units, buyers and payments all hang off it.',
              R.ctl('inventory.write', '<button class="btn primary" id="btn-first-project">Create your first project</button>')
            ), { flush: true }));

      R.qsa('#btn-new-project, #btn-first-project', view).forEach(function (b) {
        b.addEventListener('click', projectModal);
      });

      R.qsa('[data-project-open]', view).forEach(function (node) {
        node.addEventListener('click', function (event) {
          if (event.target.closest('[data-stop]')) return;
          projectFilter = node.dataset.projectOpen;
          R.go('#/units?project=' + node.dataset.projectOpen);
        });
      });

      R.onClick(view, '[data-edit-project]', function (button) {
        projectModal(projects.filter(function (p) { return p.id === button.dataset.editProject; })[0]);
      });

      R.onClick(view, '[data-project-progress]', function (button) {
        openMilestonesModal(button.dataset.projectProgress, button.dataset.projectName);
      });

      R.onClick(view, '[data-project-contractors]', async function (button) {
        await openContractorsModal(button.dataset.projectContractors, button.dataset.projectName);
      });

      R.onClick(view, '[data-project-community]', async function (button) {
        await openCommunityModerationModal(button.dataset.projectCommunity, button.dataset.projectName);
      });

      R.onClick(view, '[data-project-timeline]', async function (button) {
        await openProjectTimelineModal(button.dataset.projectTimeline, button.dataset.projectName);
      });
    },
  };

  // Money received against what buyers have contracted to pay. Sent only to a role that sees the
  // whole workspace's money.
  function projectCollections(p) {
    var m = p.money;
    if (!m) return '';
    if (!m.contracted) return '<p class="page-sub mt-2 mb-0">No sales recorded yet.</p>';
    var pct = Math.min(100, Math.round((m.collected / m.contracted) * 100));
    return '<div class="mt-2"><div class="meter"><i data-w="' + pct + '"></i></div>' +
      '<div class="page-sub mt-1">' + esc(nairaShort(m.collected) + ' of ' + nairaShort(m.contracted) + ' collected (' + pct + '%)') +
        (m.overdue ? ' · <span class="text-danger">' + esc(nairaShort(m.overdue) + ' overdue') + '</span>' : '') + '</div></div>';
  }

  function projectCard(p) {
    var total = p.units_total || 0;
    var taken = (p.units_sold || 0) + (p.units_reserved || 0);
    var pct = total ? Math.round((taken / total) * 100) : 0;

    return '<div class="card cursor-pointer" data-project-open="' + esc(p.id) + '">' +
      '<div class="card-body">' +
        '<div class="flex-row justify-between align-start">' +
          '<div><div class="project-card-title">' + esc(p.name) + '</div>' +
          '<div class="page-sub">' + esc(p.location || 'No location set') + '</div></div>' +
          badge(p.status) +
        '</div>' +
        '<div class="mt-2"><div class="meter accent"><i data-w="' + pct + '"></i></div>' +
          '<div class="units-legend mt-1 fs-11-5">' +
            '<span>' + (p.units_sold || 0) + ' sold</span>' +
            '<span>' + (p.units_reserved || 0) + ' reserved</span>' +
            '<span>' + (p.units_available || 0) + ' available</span>' +
            '<span>' + R.plural(total, 'unit') + ' in all</span>' +
          '</div>' +
        '</div>' +
        projectCollections(p) +
        R.ctl('project.edit', '<button class="btn-quiet mt-2" data-stop data-edit-project="' + esc(p.id) + '">Edit</button>') +
        R.ctl('project.construction', '<button class="btn-quiet mt-2" data-stop data-project-progress="' + esc(p.id) + '" data-project-name="' + esc(p.name) + '">Construction progress</button>') +
        R.ctl('project.contractors', '<button class="btn-quiet mt-2" data-stop data-project-contractors="' + esc(p.id) + '" data-project-name="' + esc(p.name) + '">Contractors</button>') +
        R.ctl('project.community', '<button class="btn-quiet mt-2" data-stop data-project-community="' + esc(p.id) + '" data-project-name="' + esc(p.name) + '">Community</button>') +
        // SECTION 7 (feature expansion) — longitudinal project timeline.
        // Same inventory.read tier as the project card itself, so no
        // permission check gates this button — anyone who can see the
        // card at all can see its history.
        '<button class="btn-quiet mt-2" data-stop data-project-timeline="' + esc(p.id) + '" data-project-name="' + esc(p.name) + '">Timeline</button>' +
      '</div>' +
    '</div>';
  }

  var PROJECT_STATUS_CHOICES = [['active', 'Active'], ['planning', 'Planning'], ['sold_out', 'Sold out'], ['archived', 'Archived']];

  // New project, or the same form filled in to correct an existing one.
  function projectModal(existing) {
    var project = existing && existing.id ? existing : null;
    var value = function (field) {
      return project && project[field] != null ? ' value="' + esc(project[field]) + '"' : '';
    };
    R.modal({
      title: project ? 'Edit project' : 'New project',
      body:
        '<div class="field"><label for="pr-name">Project name</label>' +
          '<input class="input" id="pr-name" name="name" required placeholder="Lekki Gardens Phase 2"' + value('name') + '></div>' +
        '<div class="field-row">' +
          '<div class="field"><label for="pr-loc">Location</label>' +
            '<input class="input" id="pr-loc" name="location" placeholder="Ajah, Lagos"' + value('location') + '></div>' +
          '<div class="field"><label for="pr-units">Planned units</label>' +
            '<input class="input" id="pr-units" name="total_units" type="number" min="0" placeholder="40"' + value('total_units') + '></div>' +
        '</div>' +
        '<div class="field"><label for="pr-status">Status</label>' +
          '<select class="select" id="pr-status" name="status">' +
            PROJECT_STATUS_CHOICES.map(function (s) {
              return '<option value="' + s[0] + '"' + (project && project.status === s[0] ? ' selected' : '') + '>' + s[1] + '</option>';
            }).join('') +
          '</select></div>',
      submitLabel: project ? 'Save changes' : 'Create project',
      onSubmit: async function (form, close) {
        var v = R.values(form);
        if (!v.name) throw new Error('Give the project a name.');
        if (project) {
          // Only what was changed is sent, so an untouched field is never rewritten.
          var changes = {};
          if (v.name !== (project.name || '')) changes.name = v.name;
          if ((v.location || '') !== (project.location || '')) changes.location = v.location || null;
          if (v.total_units !== '' && v.total_units != null && Number(v.total_units) !== Number(project.total_units)) changes.total_units = Number(v.total_units);
          if (v.status !== project.status) changes.status = v.status;
          if (Object.keys(changes).length) await api.patch('/projects/' + project.id, changes);
          close();
          toast('Project saved.', 'ok');
        } else {
          await api.post('/projects', v);
          close();
          toast('Project created. Add its units next.', 'ok');
        }
        R.reload();
      },
    });
  }

  // Correct a buyer's name, contacts or source. A Sales Executive reaches only their own
  // buyers (the server checks again on save).
  function editBuyerModal(c) {
    var sources = ['referral', 'walk-in', 'instagram', 'facebook', 'whatsapp', 'billboard', 'agent', 'website', 'other'];
    if (c.source && sources.indexOf(c.source) === -1) sources = sources.concat(c.source);
    R.modal({
      title: 'Edit buyer',
      body:
        '<div class="field"><label for="ce-name">Full name</label>' +
          '<input class="input" id="ce-name" name="full_name" required value="' + esc(c.full_name || '') + '"></div>' +
        '<div class="field-row">' +
          '<div class="field"><label for="ce-phone">Phone</label>' +
            '<input class="input" id="ce-phone" name="phone" type="tel" value="' + esc(c.phone || '') + '"></div>' +
          '<div class="field"><label for="ce-email">Email</label>' +
            '<input class="input" id="ce-email" name="email" type="email" value="' + esc(c.email || '') + '"></div>' +
        '</div>' +
        '<div class="field"><label for="ce-source">How did they find you?</label>' +
          '<select class="select" id="ce-source" name="source">' +
            '<option value="">Not recorded</option>' +
            sources.map(function (s) {
              return '<option value="' + esc(s) + '"' + (c.source === s ? ' selected' : '') + '>' + esc(s.charAt(0).toUpperCase() + s.slice(1)) + '</option>';
            }).join('') +
          '</select></div>' +
        '<p class="field-hint">Reminders, receipts and portal links go to the new phone and email from now on. ' +
          'Documents already generated keep the old details until you generate them again.</p>',
      submitLabel: 'Save changes',
      onSubmit: async function (form, close) {
        var v = R.values(form);
        if (!v.full_name) throw new Error('A name is required.');
        var changes = {};
        ['full_name', 'phone', 'email', 'source'].forEach(function (field) {
          if ((v[field] || '') !== (c[field] || '')) changes[field] = v[field] || '';
        });
        if (Object.keys(changes).length) await api.patch('/customers/' + c.id, changes);
        close();
        toast('Buyer saved.', 'ok');
        if (changes.phone && !window.ArchtaPhone.parsePhone(changes.phone).valid) {
          toast('That phone number is not valid, so no messages will be sent to it.', 'err');
        }
        // The list behind the drawer is redrawn; on a buyer's own address that also reopens
        // the drawer, otherwise it is reopened here.
        var ownRoute = window.location.hash.indexOf('#/customers/') === 0;
        await R.reload();
        if (!ownRoute) openCustomer(c.id);
      },
    });
  }

  // SECTION 2 — construction milestone management. Fetched before the modal
  // opens (rather than into a loading skeleton inside it) because there is
  // no natural single "submit" here — five milestones, each with its own
  // Save and its own photo upload — so the modal is built once with real
  // data, the same reason allocateOverpaymentModal() fetches first too.
  async function openMilestonesModal(projectId, projectName) {
    var milestones = await api('/projects/' + projectId + '/milestones');

    var panel = R.modal({
      title: esc(projectName) + ' — Construction progress',
      wide: true,
      body: milestones.map(milestoneEditor).join(''),
      // No submitLabel — five independent Save buttons, not one shared
      // submit (see openAccountModal()'s own comment on this exact
      // pattern). The no-op onSubmit stops Enter in a date/number field
      // from silently closing the dialog.
      onSubmit: function () {},
    });

    wireMilestoneEditors(panel, projectId, projectName);
  }

  // SECTION 7 (feature expansion) — longitudinal project timeline. Same
  // fetch-first modal shape as the three siblings above — this one has no
  // action at all, only a read-only history, so it uses R.confirm's cancel-
  // only affordance rather than a form.
  var PROJECT_EVENT_META = {
    reservation_created: ['🔑', 'Reservation created'],
    payment_received: ['💰', 'Payment received'],
    buyer_defaulted: ['⚠️', 'Buyer went into arrears'],
    buyer_recovered: ['✅', 'Buyer caught up'],
    restructure: ['🔄', 'Plan restructured'],
    document_generated: ['📄', 'Document generated'],
    milestone_completed: ['🏗️', 'Construction milestone completed'],
    construction_delay: ['⏳', 'Construction delay'],
    buyer_communications: ['💬', 'Buyer contacted'],
    legal_action: ['⚖️', 'Legal action taken'],
    handover: ['🏠', 'Unit handed over'],
    project_completed: ['🎉', 'Project completed'],
  };

  function describeProjectEvent(e) {
    var d = e.event_data || {};
    // Escaped once, here, at the source — every branch below builds its
    // sentence out of this already-safe value rather than each remembering
    // to escape a buyer's name itself.
    var buyer = d.customer_name ? esc(d.customer_name) : null;
    switch (e.event_type) {
      case 'reservation_created':
        return (buyer || 'A buyer') + ' reserved a unit' + (d.plan_total_amount ? ' — ' + esc(naira(d.plan_total_amount)) : '');
      case 'payment_received':
        return (buyer || 'A buyer') + ' paid ' + esc(naira(d.amount)) + (d.method ? ' (' + esc(String(d.method).replace(/_/g, ' ')) + ')' : '');
      case 'buyer_defaulted':
        return (buyer || 'A buyer') + ' missed a payment' + (d.overdue_count ? ' (' + Number(d.overdue_count) + ' installment(s) overdue)' : '');
      case 'buyer_recovered':
        return (buyer || 'A buyer') + ' caught up — no arrears remaining';
      case 'restructure':
        return (buyer ? buyer + '’s' : 'A buyer’s') + ' plan was restructured'
          + (d.rescheduled_amount ? ' — ' + esc(naira(d.rescheduled_amount)) + ' rescheduled' : '');
      case 'document_generated':
        return (d.doc_type ? esc(String(d.doc_type).replace(/_/g, ' ')) : 'A document') + ' generated' + (buyer ? ' for ' + buyer : '');
      case 'milestone_completed':
        return (d.milestone_name ? esc(d.milestone_name) : 'A construction milestone') + ' completed';
      case 'legal_action':
        return 'Legal case opened' + (buyer ? ' for ' + buyer : '');
      case 'handover':
        return 'Unit handed over' + (buyer ? ' to ' + buyer : '');
      case 'project_completed':
        return 'This project was marked sold out / completed';
      default:
        return PROJECT_EVENT_META[e.event_type] ? esc(PROJECT_EVENT_META[e.event_type][1]) : esc(e.event_type);
    }
  }

  async function openProjectTimelineModal(projectId, projectName) {
    var results = await Promise.all([
      api('/projects/' + projectId + '/timeline'),
      // SECTION 8 (feature expansion) — institutional memory. null for any
      // project that has not actually completed yet — nothing renders for
      // that case, same "nothing rather than a placeholder" convention as
      // the rest of this feature expansion.
      api('/projects/' + projectId + '/summary'),
    ]);
    var events = results[0], summary = results[1];

    R.modal({
      title: esc(projectName) + ' — Timeline',
      wide: true,
      cancelLabel: 'Close',
      body:
        (summary
          ? '<div class="notice info mb-2"><b>Institutional memory</b><p class="mt-1 mb-0">' + esc(summary.summary_text) + '</p>' +
              (summary.generated_by === 'fallback' ? '<p class="page-sub mt-1 mb-0">Generated from recorded metrics — the AI model was unavailable when this was written.</p>' : '') +
            '</div>'
          : '') +
        (events.length
          ? '<div>' + events.map(function (e) {
              var meta = PROJECT_EVENT_META[e.event_type] || ['•', e.event_type];
              return '<div class="flex-row gap-10 mb-2 align-start">' +
                '<span class="shrink-0">' + meta[0] + '</span>' +
                '<div><div>' + describeProjectEvent(e) + '</div>' +
                  '<div class="page-sub">' + esc(R.fmtDateTime(e.created_at)) + '</div></div>' +
              '</div>';
            }).join('') + '</div>'
          : R.emptyState('Nothing recorded yet', 'This project\'s history — reservations, payments, defaults, restructures and more — will build up here over time.')),
      // No submitLabel — a read-only history has no form to submit.
      onSubmit: function () {},
    });
  }

  var CONTRACTOR_TYPES = ['foundation', 'roofing', 'finishing', 'electrical', 'plumbing', 'landscaping', 'other'];

  // SECTION 12 — contractors and their payment schedules for one project,
  // owner only. Same fetch-first, no-submitLabel shape as
  // openMilestonesModal above: several independent actions (add a
  // contractor, add a payment, mark one paid), not one shared submit.
  async function openContractorsModal(projectId, projectName) {
    var results = await Promise.all([
      api('/projects/' + projectId + '/contractors'),
      api('/projects/' + projectId + '/contractor-payments'),
    ]);
    var contractorList = results[0];
    var payments = results[1].payments;
    var forecast = results[1].forecast;

    var panel = R.modal({
      title: esc(projectName) + ' — Contractors',
      wide: true,
      body:
        (forecast.shortfall
          ? '<div class="notice mb-2">' + esc(forecast.shortfall.message) + '</div>'
          : '<div class="notice info mb-2">No projected shortfall at the current collection rate '
            + '(' + esc(nairaShort(forecast.avg_monthly_collection)) + '/month average, last 3 months).</div>') +

        '<div class="page-sub label-caps mb-1">Contractors</div>' +
        (contractorList.length
          ? contractorList.map(function (c) {
              return '<div class="flex-row justify-between gap-10 mb-1">' +
                '<span>' + esc(c.name) + ' <span class="page-sub">(' + esc(c.type) + ')</span></span>' +
                '<span class="page-sub">' + esc(c.phone || '') + '</span>' +
              '</div>';
            }).join('')
          : '<p class="muted mb-2">No contractors added yet.</p>') +
        '<div class="field-row mt-1">' +
          '<div class="field"><label for="ct-name">Contractor name</label><input class="input" id="ct-name" name="ct_name"></div>' +
          '<div class="field"><label for="ct-type">Trade</label><select class="select" id="ct-type" name="ct_type">' +
            CONTRACTOR_TYPES.map(function (t) { return '<option value="' + t + '">' + t.charAt(0).toUpperCase() + t.slice(1) + '</option>'; }).join('') +
          '</select></div>' +
        '</div>' +
        '<div class="field"><label for="ct-phone">Phone</label><input class="input" id="ct-phone" name="ct_phone"></div>' +
        '<button class="btn-quiet mb-2" type="button" id="btn-add-contractor">Add contractor</button>' +

        '<div class="divider"></div>' +
        '<div class="page-sub label-caps mb-1 mt-1">Payment schedule</div>' +
        (payments.length
          ? payments.map(function (p) {
              return '<div class="drawer-section">' +
                '<div class="flex-row justify-between gap-10">' +
                  '<span>' + esc(p.re_contractors ? p.re_contractors.name : '') + '</span>' + badge(p.status) +
                '</div>' +
                '<div class="page-sub mt-1">' + esc(naira(p.amount)) + ' due ' + esc(fmtDate(p.due_date)) +
                  (p.description ? ' — ' + esc(p.description) : '') + '</div>' +
                (p.status !== 'paid'
                  ? '<button class="btn-quiet mt-1" data-mark-paid="' + esc(p.id) + '">Mark paid</button>'
                  : '<div class="page-sub mt-1">Paid ' + esc(fmtDate(p.paid_date)) + '</div>') +
              '</div>';
            }).join('')
          : '<p class="muted mb-2">No payments scheduled yet.</p>') +
        '<div class="field-row mt-1">' +
          '<div class="field"><label for="cp-contractor">Contractor</label><select class="select" id="cp-contractor" name="cp_contractor">' +
            options(contractorList, 'id', 'name') +
          '</select></div>' +
          '<div class="field"><label for="cp-amount">Amount</label><div class="input-money"><input class="input" id="cp-amount" name="cp_amount" type="text" inputmode="decimal" autocomplete="off" spellcheck="false" data-money></div></div>' +
        '</div>' +
        '<div class="field"><label for="cp-due">Due date</label><input class="input" id="cp-due" name="cp_due" type="date"></div>' +
        '<div class="field"><label for="cp-desc">Description</label><input class="input" id="cp-desc" name="cp_desc"></div>' +
        (contractorList.length
          ? '<button class="btn-quiet" type="button" id="btn-add-payment">Schedule payment</button>'
          : '<p class="field-hint">Add a contractor first.</p>'),
      onSubmit: function () {},
    });

    R.onClick(panel.root, '#btn-add-contractor', async function () {
      var name = R.qs('#ct-name', panel.root).value.trim();
      var type = R.qs('#ct-type', panel.root).value;
      var phone = R.qs('#ct-phone', panel.root).value.trim();
      if (!name) throw new Error('Enter a contractor name.');
      await api.post('/projects/' + projectId + '/contractors', { name: name, type: type, phone: phone || null });
      panel.close();
      toast('Contractor added.', 'ok');
      openContractorsModal(projectId, projectName);
    });

    R.onClick(panel.root, '#btn-add-payment', async function () {
      var v = {
        contractor_id: R.qs('#cp-contractor', panel.root).value,
        // exactly what was typed, judged by the one amount rule (amount.js)
        amount: window.AmountRule.parse(R.qs('#cp-amount', panel.root).value, { blank: 'Amount and due date are required.' }),
        due_date: R.qs('#cp-due', panel.root).value,
        description: R.qs('#cp-desc', panel.root).value.trim() || null,
      };
      if (!v.due_date) throw new Error('Amount and due date are required.');
      await api.post('/projects/' + projectId + '/contractor-payments', v);
      panel.close();
      toast('Payment scheduled.', 'ok');
      openContractorsModal(projectId, projectName);
    });

    R.onClick(panel.root, '[data-mark-paid]', async function (button) {
      await api.patch('/contractor-payments/' + button.dataset.markPaid, { status: 'paid' });
      panel.close();
      toast('Marked paid.', 'ok');
      openContractorsModal(projectId, projectName);
    });
  }

  // SECTION 13 — moderating one project's community: read every post (staff
  // sees exactly what a buyer sees, plus Pin/Remove), owner/sales_director
  // only (community.moderate). "No buyer can see another buyer's personal
  // financial details" — this reuses the identical listPosts shape the
  // portal itself renders, which never carries one.
  async function openCommunityModerationModal(projectId, projectName) {
    var posts = await api('/community/' + projectId);

    var panel = R.modal({
      title: esc(projectName) + ' — Community',
      wide: true,
      cancelLabel: 'Close',
      body: posts.length
        ? posts.map(function (p) {
            return '<div class="drawer-section">' +
              '<div class="flex-row justify-between gap-10">' +
                '<span>' + (p.pinned ? badge('pinned') + ' ' : '') + '<b>' + esc(p.author_name) + '</b></span>' +
                '<span class="page-sub nowrap">' + esc(fmtDate(p.created_at)) + '</span>' +
              '</div>' +
              '<div class="mt-1">' + esc(p.content) + '</div>' +
              (p.replies.length
                ? '<div class="mt-1 community-replies">' + p.replies.map(function (r) {
                    return '<div class="mt-1"><b class="fs-12">' + esc(r.author_name) + '</b> ' + esc(r.content) + '</div>';
                  }).join('') + '</div>'
                : '') +
              '<div class="btn-row mt-1">' +
                '<button class="btn-quiet" data-community-pin="' + esc(p.id) + '" data-pinned="' + (p.pinned ? '0' : '1') + '">' +
                  (p.pinned ? 'Unpin' : 'Pin') + '</button>' +
                '<button class="btn-quiet" data-community-remove="' + esc(p.id) + '">Remove</button>' +
              '</div>' +
            '</div>';
          }).join('')
        : '<p class="muted">No posts yet.</p>',
      onSubmit: function () {},
    });

    R.onClick(panel.root, '[data-community-pin]', async function (button) {
      await api.patch('/community/post/' + button.dataset.communityPin + '/pin', { pinned: button.dataset.pinned === '1' });
      panel.close();
      openCommunityModerationModal(projectId, projectName);
    });
    R.onClick(panel.root, '[data-community-remove]', async function (button) {
      var confirmed = await R.confirm({
        title: 'Remove this post?',
        message: 'This removes the post (and any replies stay attached to it) from the community. It can be restored from the database only.',
        confirmLabel: 'Remove',
        danger: true,
      });
      if (!confirmed) return;
      await api('/community/post/' + button.dataset.communityRemove, { method: 'DELETE' });
      panel.close();
      toast('Post removed.', 'ok');
      openCommunityModerationModal(projectId, projectName);
    });
  }

  function milestoneEditor(m) {
    var photos = Array.isArray(m.photos) ? m.photos : [];
    return '<div class="milestone-editor mb-3" data-milestone-row="' + esc(m.id) + '">' +
      '<div class="flex-row justify-between align-start">' +
        '<div class="cell-primary">' + esc(m.name) + '</div>' +
        badge(m.status) +
      '</div>' +
      '<div class="field-row mt-1">' +
        '<div class="field"><label>Target date</label>' +
          '<input class="input" type="date" data-field="target_date" value="' + esc(m.target_date || '') + '"></div>' +
        '<div class="field"><label>Completion %</label>' +
          '<input class="input" type="number" min="0" max="100" data-field="completion_percentage" value="' + esc(m.completion_percentage) + '"></div>' +
      '</div>' +
      (photos.length
        ? '<div class="milestone-photos mt-1">' + photos.map(function (p) {
            return '<img class="milestone-thumb" src="' + esc(p.url) + '" alt="' + esc(m.name) + ' photo">';
          }).join('') + '</div>'
        : '') +
      '<div class="flex-row gap-8 mt-1">' +
        '<button class="btn-quiet" type="button" data-save-milestone="' + esc(m.id) + '">Save</button>' +
        (photos.length < 10
          ? '<button class="btn-quiet" type="button" data-pick-photo="' + esc(m.id) + '">Add photo</button>' +
            '<input type="file" class="hidden" data-photo-file="' + esc(m.id) + '" accept="image/jpeg,image/png,image/webp" multiple>'
          : '<span class="page-sub">10 photos — the most this milestone can hold</span>') +
      '</div>' +
    '</div>';
  }

  // The modal lives in its own overlay outside #view (see realestate.js's
  // modal()), so R.reload() — which only re-renders the Projects screen
  // behind it — would leave the open dialog showing stale data after a
  // save or an upload. Closing and reopening with a fresh fetch is the
  // straightforward way to keep the two in sync; the Projects list behind
  // it also gets a reload so its own state (nothing today, but future
  // fields might) is not left stale either.
  function wireMilestoneEditors(panel, projectId, projectName) {
    var root = panel.root;

    R.qsa('[data-save-milestone]', root).forEach(function (button) {
      button.addEventListener('click', async function () {
        var row = button.closest('[data-milestone-row]');
        var milestoneId = button.dataset.saveMilestone;
        var payload = {
          target_date: R.qs('[data-field="target_date"]', row).value || null,
          completion_percentage: Number(R.qs('[data-field="completion_percentage"]', row).value || 0),
        };
        button.disabled = true;
        try {
          await api.patch('/projects/' + projectId + '/milestones/' + milestoneId, payload);
          toast(
            payload.completion_percentage === 100
              // A milestone reaching 100% notifies every buyer in the
              // project — worth a clear beat rather than folding into a
              // generic "saved" toast.
              ? 'Milestone saved — buyers in this project are being notified.'
              : 'Milestone saved.',
            'ok'
          );
          panel.close();
          openMilestonesModal(projectId, projectName);
        } catch (err) {
          toast(err.message, 'err');
          button.disabled = false;
        }
      });
    });

    R.qsa('[data-pick-photo]', root).forEach(function (button) {
      button.addEventListener('click', function () {
        R.qs('[data-photo-file="' + button.dataset.pickPhoto + '"]', root).click();
      });
    });

    R.qsa('[data-photo-file]', root).forEach(function (input) {
      input.addEventListener('change', async function () {
        var files = Array.prototype.slice.call(input.files || []);
        if (!files.length) return;
        var milestoneId = input.dataset.photoFile;

        var photos = [];
        for (var i = 0; i < files.length; i++) {
          var file = files[i];
          if (file.size > 6 * 1024 * 1024) {
            toast(file.name + ' is larger than 6MB — skipped.', 'err');
            continue;
          }
          var base64 = await new Promise(function (resolve, reject) {
            var reader = new FileReader();
            reader.onload = function () { resolve(String(reader.result).split(',')[1]); };
            reader.onerror = function () { reject(new Error('could not be read')); };
            reader.readAsDataURL(file);
          });
          photos.push({ content: base64, content_type: file.type });
        }
        input.value = '';
        if (!photos.length) return;

        // One photo per request. The server's body limit for this route
        // fits one 6MB photo after base64 encoding, not several, so sending
        // the whole selection in a single request failed with a 413 as soon
        // as two large photos were picked together.
        var added = 0;
        for (var j = 0; j < photos.length; j++) {
          try {
            await api.post('/projects/' + projectId + '/milestones/' + milestoneId + '/photos', { photos: [photos[j]] });
            added++;
          } catch (err) {
            toast(err.message, 'err');
            break;
          }
        }
        if (added) {
          toast(added + ' of ' + photos.length + ' photo' + (photos.length > 1 ? 's' : '') + ' added.', added === photos.length ? 'ok' : 'err');
          panel.close();
          openMilestonesModal(projectId, projectName);
        }
      });
    });
  }

  /* ══ UNITS ══════════════════════════════════════════════════════════════ */
  R.screens.units = {
    render: async function (view, params, query) {
      if (query.project) projectFilter = query.project;

      var results = await Promise.all([
        api('/units' + (projectFilter ? '?project_id=' + encodeURIComponent(projectFilter) : '')),
        api('/projects'),
      ]);
      var units = results[0], projects = results[1];

      if (query.q) {
        var needle = query.q.toLowerCase();
        units = units.filter(function (u) { return String(u.unit_number).toLowerCase().indexOf(needle) >= 0; });
      }

      // A1, A2 … A10, A11 … A100, then B1 — not the plain alphabetical order
      // the API returns (order('unit_number') is a string sort in Postgres).
      units = sortUnitsNaturally(units);
      var counts = { available: 0, reserved: 0, sold: 0 };
      units.forEach(function (u) { if (counts[u.status] !== undefined) counts[u.status] += 1; });
      var total = units.length;
      var status = counts[query.status] !== undefined ? query.status : '';
      if (status) units = units.filter(function (u) { return u.status === status; });

      if (!projects.length) {
        view.innerHTML = head('Units', 'Inventory across your developments.') +
          card(null, R.emptyState('Create a project first', 'Units belong to a development.',
            '<a class="btn primary" href="#/projects">Go to projects</a>'), { flush: true });
        return;
      }

      // Inventory is the developer's own book, not a rep's — permissions.js
      // documents Units/Projects as read-only for sales_rep explicitly.
      var canWrite = R.can('inventory.write');

      view.innerHTML =
        head('Units', status ? units.length + ' of ' + R.plural(total, 'unit') + ' shown' : R.plural(total, 'unit') + ' in view',
          canWrite
            ? R.ctl('buyer.importData', '<button class="btn" id="btn-import-units">Import data</button>') +
              R.ctl('inventory.write', '<button class="btn" id="btn-bulk-units">Add many</button>' +
                '<button class="btn primary" id="btn-new-unit">Add unit</button>')
            : '') +

        '<div class="filter-row">' +
          '<button class="pill' + (projectFilter ? '' : ' is-on') + '" data-project="">All projects</button>' +
          projects.map(function (p) {
            return '<button class="pill' + (projectFilter === p.id ? ' is-on' : '') + '" data-project="' + esc(p.id) + '">' + esc(p.name) + '</button>';
          }).join('') +
        '</div>' +
        '<div class="filter-row" role="group" aria-label="Status">' +
          [['', 'Any status', total], ['available', 'Available', counts.available], ['reserved', 'Reserved', counts.reserved], ['sold', 'Sold', counts.sold]]
            .map(function (s) {
              return '<button class="pill' + (status === s[0] ? ' is-on' : '') + '" data-unit-status="' + s[0] + '">' + s[1] + ' (' + s[2] + ')</button>';
            }).join('') +
        '</div>' +

        card(null, table(
          [{ label: 'Unit' }, { label: 'Project', hideMobile: true }, { label: 'Type', hideMobile: true },
            { label: 'Size', num: true, hideMobile: true },
            { label: 'Price', num: true }, { label: 'Status' }, { label: '', sort: false }],
          units,
          function (u) {
            return '<tr>' +
              '<td class="cell-primary">' + esc(u.unit_number) + '</td>' +
              '<td class="muted hide-mobile">' + esc((u.re_projects && u.re_projects.name) || '') + '</td>' +
              '<td class="muted hide-mobile">' + esc(u.unit_type || '—') + '</td>' +
              '<td class="num muted hide-mobile">' + (u.size_sqm ? esc(u.size_sqm) + ' m²' : '—') + '</td>' +
              '<td class="num">' + naira(u.list_price) + '</td>' +
              '<td>' + badge(u.status) +
                (u.holder ? '<div class="page-sub"><button type="button" class="link-btn" data-holder="' + esc(u.holder.id) + '">' + esc(u.holder.full_name) + '</button></div>' : '') +
              '</td>' +
              '<td class="right nowrap">' +
                '<button class="btn-quiet" data-media="' + esc(u.id) + '" data-unit="' + esc(u.unit_number) + '">' +
                  (mediaCount(u) ? 'Media ' + mediaCount(u) : 'Media') +
                '</button> ' +
                R.ctl('inventory.write', '<button class="btn-quiet" data-edit-unit="' + esc(u.id) + '">Edit details</button> ') +
                (u.status === 'available'
                  ? R.ctl('reservation.create', '<button class="btn-quiet" data-reserve="' + esc(u.id) + '">Reserve</button> ') +
                    R.ctl('record.delete', '<button class="btn-quiet" data-delete-unit="' + esc(u.id) +
                      '" data-label="Unit ' + esc(u.unit_number) + '">Delete</button>')
                  : '') +
              '</td>' +
            '</tr>';
          },
          status && !units.length && total
            ? { emptyTitle: 'No units with this status.', emptyHint: 'Choose another status above.' }
            : canWrite
            ? {
                cards: true,
                sortable: true,
                emptyTitle: 'No units added yet.',
                emptyHint: 'Add them one at a time, in bulk, or import a CSV.',
                emptyAction: R.ctl('inventory.write', '<button class="btn primary" id="btn-empty-unit">Add unit</button>'),
                emptyIcon: 'building',
              }
            // A read-only role's own screen has no Add/Import buttons — telling
            // them how to add units their screen doesn't let them add is a
            // dead end, not a hint.
            : { cards: true, sortable: true, emptyTitle: 'No units added yet.', emptyHint: 'Units will appear here once your team adds them.', emptyIcon: 'building' }
        ), { flush: true });

      R.qsa('[data-unit-status]', view).forEach(function (pill) {
        pill.addEventListener('click', function () {
          var parts = [];
          if (projectFilter) parts.push('project=' + projectFilter);
          if (pill.dataset.unitStatus) parts.push('status=' + pill.dataset.unitStatus);
          if (query.q) parts.push('q=' + encodeURIComponent(query.q));
          R.go('#/units' + (parts.length ? '?' + parts.join('&') : ''));
        });
      });
      R.qsa('[data-holder]', view).forEach(function (link) {
        link.addEventListener('click', function () { openCustomer(link.dataset.holder); });
      });

      R.qsa('[data-project]', view).forEach(function (pill) {
        pill.addEventListener('click', function () {
          projectFilter = pill.dataset.project || null;
          R.go('#/units' + (projectFilter ? '?project=' + projectFilter : ''));
          R.reload();
        });
      });

      if (canWrite) {
        R.qsa('#btn-new-unit, #btn-empty-unit', view).forEach(function (b) {
          b.addEventListener('click', function () { unitModal(projects); });
        });
        R.qs('#btn-bulk-units', view).addEventListener('click', function () { bulkUnitModal(projects); });
        R.onClick(view, '#btn-import-units', function () { importWizard('units', { projects: projects }); });
      }

      // R.onClick (not a bare addEventListener) so the button shows a
      // spinner and is protected against a double-click while
      // units/customers/reps are still being pre-fetched for the modal,
      // same as the restructure and renew-tenancy buttons elsewhere.
      R.onClick(view, '[data-reserve]', async function (button) {
        await reservationModal({ unitId: button.dataset.reserve });
      });

      R.onClick(view, '[data-delete-unit]', async function (button) {
        await deleteModal('units', button.dataset.deleteUnit, button.dataset.label);
      });

      R.qsa('[data-media]', view).forEach(function (button) {
        button.addEventListener('click', function () {
          var unit = units.find(function (u) { return u.id === button.dataset.media; });
          unitMediaModal(unit);
        });
      });

      R.qsa('[data-edit-unit]', view).forEach(function (button) {
        button.addEventListener('click', function () {
          var unit = units.find(function (u) { return u.id === button.dataset.editUnit; });
          editUnitModal(unit);
        });
      });
    },
  };

  /* ══ DELETE AND RESTORE ═════════════════════════════════════════════════
     Nothing is really deleted. The confirmation says what goes with it and
     says plainly that it can be brought back, because a warning that
     overstates the danger gets clicked through as fast as one that
     understates it. */
  async function deleteModal(resource, id, label) {
    var impact = await api('/recycle/' + resource + '/' + id + '/impact');

    var panel = R.modal({
      title: 'Delete ' + (label || 'this record') + '?',
      body:
        '<div class="notice mb-2">This also removes ' + esc(impact.takes_with_it) + '.</div>' +
        '<p class="muted mb-2">Nothing is permanently erased — the records stay in the database and in the ' +
        'activity log, and you can restore them from the bin in Settings.</p>' +
        '<div class="field"><label for="del-reason">Reason (optional)</label>' +
          '<input class="input" id="del-reason" name="reason" placeholder="Duplicate entry"></div>',
      submitLabel: 'Delete',
      onSubmit: async function (form, close) {
        var result = await api('/recycle/' + resource + '/' + id, {
          method: 'DELETE',
          body: JSON.stringify({ reason: R.values(form).reason || null }),
        });
        close();
        toast('Deleted ' + result.total + ' record(s). Restore from Settings → Bin.', 'ok');
        R.refreshCounts();
        R.reload();
      },
    });

    // Scoped to this modal's own root — an unscoped document-wide lookup
    // here would restyle whichever modal's submit button the selector
    // happens to hit first if more than one were ever open at once (the
    // exact bug modal()'s own formId-per-instance scheme was hardened
    // against once already; see the comment on modalSeq in realestate.js).
    var submit = R.qs('[type="submit"]', panel.root);
    if (submit) { submit.classList.remove('primary'); submit.classList.add('danger'); }
  }

  function mediaCount(unit) {
    var media = unit.metadata && unit.metadata.media;
    return Array.isArray(media) ? media.length : 0;
  }

  // What a rep needs on the phone: "what does it look like?" answered without
  // hanging up. Files go to a public media bucket, separate from the private
  // one holding allocation letters — a floor plan is marketing, a buyer's
  // letter is not.
  function unitMediaModal(unit) {
    var media = (unit.metadata && Array.isArray(unit.metadata.media)) ? unit.metadata.media : [];

    // SECTION 6 — grouped by kind rather than one flat grid, so "which of
    // these is the brochure?" is answered by which section it's in, not by
    // reading every label. Site map keeps its own group too — the four kinds
    // routes/units.js already accepts (unchanged), just no longer mixed
    // together on screen.
    var mediaGroups = [
      ['floor_plan', 'Floor plans'], ['photo', 'Unit photos'], ['brochure', 'Brochure'], ['site_map', 'Site maps'],
    ];

    function mediaGrid(kind) {
      var items = media.filter(function (m) { return m.kind === kind; });
      if (!items.length) return '';
      return items.map(function (m) {
        var isPdf = /\.pdf$/i.test(m.url);
        return '<a class="card media-card" href="' + esc(m.url) + '" target="_blank" rel="noopener">' +
          (isPdf
            ? '<div class="media-thumb-icon">▤</div>'
            : '<img src="' + esc(m.url) + '" alt="' + esc(m.label || m.kind) + '" class="media-thumb-img">') +
          '<div class="card-body media-card-body">' +
            '<div class="fs-12">' + esc(m.label || String(m.kind).replace(/_/g, ' ')) + '</div>' +
            '<div class="cell-meta">' + esc(fmtDate(m.uploaded_at)) + '</div>' +
          '</div></a>';
      }).join('');
    }

    R.modal({
      title: 'Unit ' + unit.unit_number + ' — floor plans, photos and brochure',
      wide: true,
      body:
        (media.length
          ? mediaGroups.map(function (g) {
              var grid = mediaGrid(g[0]);
              return grid ? '<div class="page-sub label-caps mb-1">' + g[1] + '</div><div class="grid cols-3 mb-2">' + grid + '</div>' : '';
            }).join('')
          : '<p class="muted mb-2">Nothing attached to this unit yet.</p>') +

        (!R.may('inventory.write') ? '' : '<div class="divider"></div>' +
        '<div class="field-row">' +
          '<div class="field"><label for="m-kind">What is it?</label>' +
            '<select class="select" id="m-kind" name="kind">' +
              '<option value="floor_plan">Floor plan</option>' +
              '<option value="photo">Photo</option>' +
              '<option value="site_map">Site map</option>' +
              '<option value="brochure">Brochure</option>' +
            '</select></div>' +
          '<div class="field"><label for="m-label">Label</label>' +
            '<input class="input" id="m-label" name="label" placeholder="Ground floor"></div>' +
        '</div>' +
        '<div class="field"><label for="m-file">Files</label>' +
          '<input class="input" id="m-file" type="file" accept="image/jpeg,image/png,image/webp,application/pdf" multiple required>' +
          '<p class="field-hint">JPEG, PNG, WebP or PDF, up to 6MB each. These are publicly readable so a rep can send one straight to a buyer.</p>' +
          '<p class="field-hint" id="m-progress"></p></div>'),
      submitLabel: R.may('inventory.write') ? 'Upload' : undefined,
      cancelLabel: R.may('inventory.write') ? 'Cancel' : 'Close',
      onSubmit: async function (form, close) {
        var input = R.el('m-file');
        var files = Array.prototype.slice.call(input.files || []);
        if (!files.length) throw new Error('Choose at least one file to upload.');

        var v = R.values(form);
        var progress = R.el('m-progress');
        var uploaded = 0;
        var failures = [];

        // Sequential, not parallel — the progress line only means something if
        // one upload finishes before the next starts, and it is one file at a
        // time on a rep's phone data connection anyway.
        for (var i = 0; i < files.length; i++) {
          var file = files[i];
          progress.textContent = 'Uploading ' + (i + 1) + ' of ' + files.length + '…';

          try {
            if (file.size > 6 * 1024 * 1024) throw new Error('larger than 6MB');

            var base64 = await new Promise(function (resolve, reject) {
              var reader = new FileReader();
              reader.onload = function () { resolve(String(reader.result).split(',')[1]); };
              reader.onerror = function () { reject(new Error('could not be read')); };
              reader.readAsDataURL(file);
            });

            await api.post('/units/' + unit.id + '/media', {
              content: base64,
              content_type: file.type,
              kind: v.kind,
              label: v.label || null,
            });
            uploaded += 1;
          } catch (err) {
            failures.push(file.name + ' (' + err.message + ')');
          }
        }

        progress.textContent = '';
        close();

        // Whatever succeeded is already saved — one bad file in a batch of ten
        // should not cost the other nine, so this closes and reloads either way
        // and simply names what did not make it.
        if (failures.length) {
          toast(uploaded + ' of ' + files.length + ' uploaded. Failed: ' + failures.join(', '), 'err');
        } else {
          toast(R.plural(uploaded, 'file') + ' uploaded.', 'ok');
        }
        R.reload();
      },
    });
  }

  function unitModal(projects) {
    R.modal({
      title: 'Add a unit',
      body:
        '<div class="field"><label for="u-project">Project</label>' +
          '<select class="select" id="u-project" name="project_id" required>' + options(projects, 'id', 'name', projectFilter) + '</select></div>' +
        '<div class="field-row">' +
          '<div class="field"><label for="u-number">Unit number</label>' +
            '<input class="input" id="u-number" name="unit_number" required placeholder="B12"></div>' +
          '<div class="field"><label for="u-type">Type</label>' +
            '<input class="input" id="u-type" name="unit_type" placeholder="3-bed terrace"></div>' +
        '</div>' +
        '<div class="field-row">' +
          '<div class="field"><label for="u-size">Size (m²)</label>' +
            '<input class="input" id="u-size" name="size_sqm" type="number" min="0" step="0.1" placeholder="145"></div>' +
          '<div class="field"><label for="u-price">List price</label>' +
            '<div class="input-money"><input class="input" id="u-price" name="list_price" type="text" inputmode="decimal" autocomplete="off" spellcheck="false" data-money required placeholder="45000000"></div></div>' +
        '</div>' +
        '<div class="field"><label for="u-plan">Floor plan URL</label>' +
          '<input class="input" id="u-plan" name="floor_plan_url" type="url" placeholder="https://…">' +
          '<p class="field-hint">Optional. Must be https. Shown to reps when a buyer asks what the unit looks like.</p></div>',
      submitLabel: 'Add unit',
      onSubmit: async function (form, close) {
        var v = R.values(form);
        if (!v.unit_number || v.list_price === '') throw new Error('Unit number and list price are required.');
        var unitPrice = window.AmountRule.parse(v.list_price); // exactly as typed (amount.js)
        await api.post('/units', {
          project_id: v.project_id,
          unit_number: v.unit_number,
          unit_type: v.unit_type || null,
          size_sqm: v.size_sqm,
          list_price: unitPrice,
          metadata: v.floor_plan_url ? { floor_plan_url: v.floor_plan_url } : {},
        });
        close();
        toast('Unit added.', 'ok');
        R.reload();
      },
    });
  }

  // SECTION 6 — the rich-profile fields (bedrooms, bathrooms, parking,
  // floor, furnishing) plus the price/type fields unitModal only ever set
  // at creation. Owner/sales_director only — the button that opens this is
  // itself hidden from anyone else (see R.screens.units above, canWrite).
  var FURNISHING_OPTIONS = [
    ['unfurnished', 'Unfurnished'], ['semi-furnished', 'Semi-furnished'], ['fully-furnished', 'Fully furnished'],
  ];

  function editUnitModal(unit) {
    R.modal({
      title: 'Edit unit ' + unit.unit_number,
      wide: true,
      body:
        '<div class="field-row">' +
          '<div class="field"><label for="eu-type">Type</label>' +
            '<input class="input" id="eu-type" name="unit_type" value="' + esc(unit.unit_type || '') + '" placeholder="3-bed terrace"></div>' +
          '<div class="field"><label for="eu-size">Size (m²)</label>' +
            '<input class="input" id="eu-size" name="size_sqm" type="number" min="0" step="0.1" value="' + esc(unit.size_sqm || '') + '"></div>' +
        '</div>' +
        '<div class="field"><label for="eu-price">List price</label>' +
          '<div class="input-money"><input class="input" id="eu-price" name="list_price" type="text" inputmode="decimal" autocomplete="off" spellcheck="false" data-money required value="' + esc(unit.list_price || '') + '"></div></div>' +
        '<div class="field-row">' +
          '<div class="field"><label for="eu-bed">Bedrooms</label>' +
            '<input class="input" id="eu-bed" name="bedrooms" type="number" min="0" step="1" value="' + esc(unit.bedrooms ?? '') + '"></div>' +
          '<div class="field"><label for="eu-bath">Bathrooms</label>' +
            '<input class="input" id="eu-bath" name="bathrooms" type="number" min="0" step="1" value="' + esc(unit.bathrooms ?? '') + '"></div>' +
        '</div>' +
        '<div class="field-row">' +
          '<div class="field"><label for="eu-parking">Parking spaces</label>' +
            '<input class="input" id="eu-parking" name="parking_spaces" type="number" min="0" step="1" value="' + esc(unit.parking_spaces ?? '') + '"></div>' +
          '<div class="field"><label for="eu-floor">Floor level</label>' +
            '<input class="input" id="eu-floor" name="floor_level" type="number" step="1" value="' + esc(unit.floor_level ?? '') + '" placeholder="0 = ground floor"></div>' +
        '</div>' +
        '<div class="field"><label for="eu-furnishing">Furnishing</label>' +
          '<select class="select" id="eu-furnishing" name="furnishing_status">' +
            options(FURNISHING_OPTIONS.map(function (f) { return { id: f[0], name: f[1] }; }), 'id', 'name', unit.furnishing_status || 'unfurnished') +
          '</select></div>' +
        '<div class="field"><label for="eu-desc">Description</label>' +
          '<textarea class="input" id="eu-desc" name="description" rows="3" placeholder="A short description a buyer would read">' + esc(unit.description || '') + '</textarea></div>',
      submitLabel: 'Save',
      onSubmit: async function (form, close) {
        var v = R.values(form);
        var editedPrice = window.AmountRule.parse(v.list_price, { blank: 'Set a list price.' }); // exactly as typed (amount.js)
        await api.patch('/units/' + unit.id, {
          unit_type: v.unit_type || null,
          size_sqm: v.size_sqm,
          list_price: editedPrice,
          bedrooms: v.bedrooms,
          bathrooms: v.bathrooms,
          parking_spaces: v.parking_spaces,
          floor_level: v.floor_level,
          furnishing_status: v.furnishing_status,
          description: v.description || null,
        });
        close();
        toast('Unit details updated.', 'ok');
        R.reload();
      },
    });
  }

  // How inventory actually gets entered: one paste of forty units, not forty
  // form submissions.
  function bulkUnitModal(projects) {
    // The handle is captured rather than looking the form up by id: modal form
    // ids are now unique per instance, so #modal-form no longer exists.
    var panel = R.modal({
      title: 'Add many units',
      wide: true,
      body:
        '<div class="field"><label for="b-project">Project</label>' +
          '<select class="select" id="b-project" name="project_id" required>' + options(projects, 'id', 'name', projectFilter) + '</select></div>' +
        '<div class="field-row three">' +
          '<div class="field"><label for="b-prefix">Prefix</label>' +
            '<input class="input" id="b-prefix" name="prefix" placeholder="B" value="A"></div>' +
          '<div class="field"><label for="b-from">From</label>' +
            '<input class="input" id="b-from" name="from" type="number" min="1" value="1"></div>' +
          '<div class="field"><label for="b-to">To</label>' +
            '<input class="input" id="b-to" name="to" type="number" min="1" value="20"></div>' +
        '</div>' +
        '<div class="field-row">' +
          '<div class="field"><label for="b-type">Type (all)</label>' +
            '<input class="input" id="b-type" name="unit_type" placeholder="3-bed terrace"></div>' +
          '<div class="field"><label for="b-price">List price (all)</label>' +
            '<div class="input-money"><input class="input" id="b-price" name="list_price" type="text" inputmode="decimal" autocomplete="off" spellcheck="false" data-money required placeholder="45000000"></div></div>' +
        '</div>' +
        '<p class="field-hint" id="b-preview"></p>',
      submitLabel: 'Create units',
      onSubmit: async function (form, close) {
        var v = R.values(form);
        var from = Number(v.from), to = Number(v.to);
        if (!(to >= from)) throw new Error('"To" must be the same as or higher than "From".');
        if (to - from + 1 > 500) throw new Error('That is more than 500 units. Split it into batches.');
        var bulkPrice = window.AmountRule.parse(v.list_price, { blank: 'Set a list price.' }); // exactly as typed (amount.js)

        var units = [];
        for (var i = from; i <= to; i++) {
          units.push({
            unit_number: (v.prefix || '') + i,
            unit_type: v.unit_type || null,
            list_price: bulkPrice,
          });
        }
        units.sort(function (a, b) { return naturalSort(a.unit_number, b.unit_number); });

        var created = await api.post('/units/bulk', { project_id: v.project_id, units: units });
        close();
        toast('Created ' + created.length + ' units.', 'ok');
        R.reload();
      },
    });

    // Live preview: "A1 … A20 (20 units)". Cheap, and it stops the mistake
    // where somebody creates 1–2000 by leaving the default in.
    var form = panel.form;
    var update = function () {
      var v = R.values(form);
      var count = Number(v.to) - Number(v.from) + 1;
      R.el('b-preview').textContent = count > 0
        ? 'Creates ' + (v.prefix || '') + v.from + ' … ' + (v.prefix || '') + v.to + '  (' + count + ' units)'
        : '';
    };
    ['b-prefix', 'b-from', 'b-to'].forEach(function (id) {
      R.el(id).addEventListener('input', update);
    });
    update();
  }

  // The template route sits under /api/re, which needs the Bearer token and
  // workspace header a plain <a href> never sends — the link used to open a
  // 401 JSON error instead of the CSV. Fetched through R.downloadCsv instead.
  function wireImportTemplateLink(panel) {
    R.qsa('[data-import-template]', panel.root).forEach(function (button) {
      button.addEventListener('click', async function () {
        var kind = button.dataset.importTemplate;
        try {
          await R.downloadCsv('/imports/template/' + kind, 'archta-' + kind + '-template.csv');
        } catch (err) {
          toast(err.message, 'err');
        }
      });
    });
  }

  /* ══ MW-1 — CSV import wizard ════════════════════════════════════════════
     Four steps in one modal: Upload → Map columns → Validate → Import.
     The simple, contact-list import: buyers (name, phone, email) and units
     (unit number, block, price). Posts the column-mapped rows to
     POST /customers/import or POST /units/import, which validate every row
     again server-side and skip, never fail on, the bad ones. The full-
     history buyers import (unit + plan + paid to date) is still
     importCustomersModal, labelled "Import with payment history". */
  var WIZARD_MAX_BYTES = 5 * 1024 * 1024;
  var WIZARD_MAX_ROWS = 5000; // simpleImportService.MAX_ROWS
  var WIZARD_FIELDS = {
    customers: [
      { key: 'full_name', label: 'Name', required: true, variants: IMPORT_FIELDS.customers.full_name.concat(['customer', 'buyer', 'client name']) },
      { key: 'phone', label: 'Phone', required: true, variants: IMPORT_FIELDS.customers.phone.concat(['phone no', 'telephone', 'tel', 'whatsapp']) },
      { key: 'email', label: 'Email', required: false, variants: IMPORT_FIELDS.customers.email.concat(['email address', 'e-mail']) },
    ],
    units: [
      { key: 'unit_number', label: 'Unit number', required: true, variants: IMPORT_FIELDS.units.unit_number.concat(['plot', 'plot no', 'house no']) },
      { key: 'block', label: 'Block', required: false, variants: ['block', 'Block', 'block no', 'block name', 'block number'] },
      { key: 'list_price', label: 'Price', required: true, variants: IMPORT_FIELDS.units.list_price.concat(['list price', 'selling price', 'cost']) },
    ],
  };

  // Mirrors src/services/simpleImportService.js — advisory only (the server
  // re-checks every row), but the preview should agree with what it will do.
  // The phone rules are not written here: frontend/phone.js is the one reader, the
  // same file the server uses, so the preview cannot say "OK" to a number the import
  // then refuses.
  function wizardPhone(raw) {
    return window.ArchtaPhone.parsePhone(raw);
  }

  // The notice under a buyer's contact line: nothing for a good Nigerian number, a plain
  // note for an international one, a clear warning for one that cannot be used.
  function phoneNotice(raw) {
    var p = window.ArchtaPhone.parsePhone(raw);
    if (p.kind === 'empty') return '';
    if (!p.valid) {
      return '<div class="notice warn mt-2" role="alert"><b>This phone number is not valid.</b> ' + esc(p.message) +
        ' No message, receipt or reminder is sent to it until it is corrected.</div>';
    }
    return p.verified ? '' : '<p class="page-sub mt-2">International number, not verified.</p>';
  }

  // The preview's verdict on a price cell is the server's: the same cell() in amount.js, so a row
  // the preview calls valid is a row the import accepts, and the reverse. Zero is allowed, as it
  // is for an import (a unit can be listed with a price still to be set).
  function wizardPriceError(raw) {
    var r = window.AmountRule.cell(raw, { allowZero: true });
    if (r.ok) return null;
    if (r.reason === 'too_large') return 'Price is too large (the most is ₦100,000,000,000)';
    if (r.reason === 'too_many_decimals') return 'Invalid price: at most 2 decimal places';
    return 'Invalid price: write it like 500000, 500,000 or ₦500,000.00 (no exponent, minus sign, $ or letters)';
  }

  // utils/csv.js blankIfPlaceholder: "n/a" or "-" in a cell is an empty cell.
  var PLACEHOLDER_CELL = /^(n\.?\s*\/?\s*a\.?|nil|nill|none|null|not available|not applicable|no e-?mail|no phone|-+|–+|—+|\.+|x{2,})$/i;

  function wizardValidate(kind, rec) {
    var t = function (v) {
      var s = String(v == null ? '' : v).trim();
      return PLACEHOLDER_CELL.test(s) ? '' : s;
    };
    if (kind === 'customers') {
      if (!t(rec.full_name)) return { error: 'Missing required field: name' };
      if (!t(rec.phone)) return { error: 'Missing required field: phone' };
      var phone = wizardPhone(rec.phone);
      if (!phone.valid) return { error: 'Invalid phone number: ' + phone.message + (window.ArchtaPhone.droppedPlusHint(rec.phone) ? ' ' + window.ArchtaPhone.droppedPlusHint(rec.phone) : '') };
      if (t(rec.email) && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(t(rec.email))) return { error: 'Invalid email' };
      return { key: phone.digits, note: phone.verified ? null : 'International, not verified' };
    }
    if (!t(rec.unit_number)) return { error: 'Missing required field: unit number' };
    if (!t(rec.list_price)) return { error: 'Missing required field: price' };
    var priceError = wizardPriceError(rec.list_price);
    if (priceError) return { error: priceError };
    return { key: t(rec.unit_number).toLowerCase() };
  }

  function importWizard(kind, opts) {
    opts = opts || {};
    var fields = WIZARD_FIELDS[kind];
    var noun = kind === 'units' ? 'units' : 'buyers';
    var state = { step: 1, fileName: '', headers: [], data: [], mapping: {}, projectId: projectFilter || '', checked: null, result: null, preview: null };
    var STEPS = ['Upload', 'Map columns', 'Validate', 'Import'];

    var panel = R.modal({
      title: kind === 'units' ? 'Import units' : 'Import buyers',
      wide: true,
      body: '<div id="wz"></div>',
      submitLabel: 'Next',
      onSubmit: async function (form, close) {
        if (state.step === 1) {
          if (kind === 'units' && !state.projectId) throw new Error('Choose the project these units belong to.');
          if (!state.data.length) throw new Error('Choose a CSV file with a header row and at least one data row.');
          if (state.data.length > WIZARD_MAX_ROWS) throw new Error('This file has ' + state.data.length + ' rows. Split it into files of at most ' + WIZARD_MAX_ROWS + '.');
          autoMap();
          return go(2);
        }
        if (state.step === 2) {
          var unmapped = fields.filter(function (f) { return f.required && state.mapping[f.key] == null; });
          if (unmapped.length) throw new Error('Map the required fields first: ' + unmapped.map(function (f) { return f.label; }).join(', ') + '.');
          state.checked = validateAll();
          // Plans: would these rows fit? Asked of the server (a dry run, nothing written) because
          // only it knows which of them are buyers already here and so take no room. It re-checks
          // on the import itself; this only lets the preview say so first.
          state.preview = kind === 'customers'
            ? await api.post('/customers/import', { rows: state.data.map(mappedRecord), dry_run: true }).catch(function () { return null; })
            : null;
          return go(3);
        }
        if (state.step === 3) {
          if (!state.checked.validCount) throw new Error('No row in this file would import. Go back and check the column mapping.');
          if (planBlock()) throw new Error(planBlock().message);
          go(4);
          return runImport();
        }
        close();
      },
    });

    var foot = R.qs('.modal-foot', panel.root);
    var submitBtn = R.qs('[type="submit"]', panel.root);
    var backBtn = document.createElement('button');
    backBtn.type = 'button';
    backBtn.className = 'btn';
    backBtn.textContent = 'Back';
    foot.insertBefore(backBtn, submitBtn);
    backBtn.addEventListener('click', function () { if (state.step > 1 && state.step < 4) go(state.step - 1); });

    function go(step) { state.step = step; render(); }

    // null when the file fits; otherwise { message } — nothing is imported partially.
    function planBlock() {
      var preview = state.preview;
      var limit = preview && preview.plan_limit;
      if (kind !== 'customers' || !limit || limit.allowed !== false) return null;
      if (limit.reason === 'lapsed') return { message: 'Your subscription has lapsed, so new buyers cannot be added right now. Nothing will be imported. Your existing buyers, payments and receipts are unaffected — contact Archta to renew.' };
      var fresh = preview.would_import;
      return { message: 'This file has ' + R.plural(fresh, 'new buyer') + ' to add, but your ' + limit.plan_label + ' plan allows ' + limit.max +
        ' buyers and you already have ' + limit.used + ', so there is room for ' + limit.room + ' more. Nothing will be imported — not even the rows that fit. ' +
        'Remove at least ' + R.plural(fresh - limit.room, 'new row') + ' from the file, or contact Archta to move to a larger plan.' };
    }

    function mappedRecord(row) {
      var rec = {};
      fields.forEach(function (f) {
        var idx = state.mapping[f.key];
        rec[f.key] = idx == null ? '' : String(row[idx] == null ? '' : row[idx]).trim();
      });
      return rec;
    }

    function autoMap() {
      fields.forEach(function (f) {
        if (state.mapping[f.key] != null && state.mapping[f.key] < state.headers.length) return;
        var wanted = f.variants.map(normalizeColumnLabel);
        var idx = state.headers.findIndex(function (h) { return wanted.indexOf(normalizeColumnLabel(h)) !== -1; });
        state.mapping[f.key] = idx === -1 ? null : idx;
      });
    }

    function validateAll() {
      var seen = {};
      var results = state.data.map(function (row) {
        var rec = mappedRecord(row);
        var v = wizardValidate(kind, rec);
        if (!v.error) {
          if (seen[v.key]) v = { error: 'Duplicate of an earlier row' };
          else seen[v.key] = true;
        }
        return { rec: rec, error: v.error || null, note: v.error ? null : (v.note || null) };
      });
      var reasons = {};
      results.forEach(function (r) { if (r.error) reasons[r.error] = (reasons[r.error] || 0) + 1; });
      var failCount = results.filter(function (r) { return r.error; }).length;
      var intlCount = results.filter(function (r) { return r.note; }).length;
      return { results: results, failCount: failCount, validCount: results.length - failCount, reasons: reasons, intlCount: intlCount };
    }

    async function runImport() {
      submitBtn.disabled = true;
      backBtn.disabled = true;
      var rows = state.data.map(mappedRecord);
      var body = kind === 'units' ? { project_id: state.projectId, rows: rows } : { rows: rows };
      try {
        state.result = await api.post('/' + kind + '/import', body);
      } catch (err) {
        state.result = { failed: err.message };
      }
      render();
      if (!state.result.failed && state.result.imported) R.reload();
      if (opts.onDone) opts.onDone(state.result);
    }

    function stepper() {
      return '<ol class="wz-steps" aria-label="Import steps">' + STEPS.map(function (label, i) {
        var n = i + 1;
        return '<li class="' + (n === state.step ? 'is-current' : n < state.step ? 'is-done' : '') + '"' +
          (n === state.step ? ' aria-current="step"' : '') + '><span>' + n + '</span> ' + esc(label) + '</li>';
      }).join('') + '</ol>';
    }

    function render() {
      var box = R.qs('#wz', panel.root);
      var html = stepper();
      if (state.step === 1) html += renderUpload();
      else if (state.step === 2) html += renderMapping();
      else if (state.step === 3) html += renderValidate();
      else html += renderImport();
      box.innerHTML = html;

      backBtn.classList.toggle('hidden', state.step === 1 || state.step === 4);
      submitBtn.classList.toggle('hidden', state.step === 4 && !state.result);
      submitBtn.dataset.locked = String(state.step === 3 && Boolean(planBlock()));
      submitBtn.disabled = submitBtn.dataset.locked === 'true';
      submitBtn.textContent = state.step === 3
        ? 'Import ' + (state.checked ? state.checked.validCount : 0) + ' ' + noun
        : state.step === 4 ? 'Done' : 'Next';
      R.qsa('[data-close]', panel.root).forEach(function (b) { if (b.textContent === 'Cancel') b.classList.toggle('hidden', state.step === 4); });

      if (state.step === 1) wireUpload(box);
      if (state.step === 2) wireMapping(box);
    }

    function renderUpload() {
      return (kind === 'units'
          ? '<div class="field"><label for="wz-project">Project</label>' +
              '<select class="select" id="wz-project" required>' +
                '<option value="">Choose a project…</option>' + options(opts.projects || [], 'id', 'name', state.projectId) +
              '</select></div>'
          : '') +
        '<label class="wz-drop" id="wz-drop" for="wz-file">' +
          '<input type="file" id="wz-file" accept=".csv,text/csv" class="wz-file-input">' +
          '<strong>' + (state.fileName ? esc(state.fileName) : 'Drop a CSV file here') + '</strong>' +
          '<span class="page-sub">' + (state.fileName
            ? R.plural(state.data.length, 'data row') + ', ' + R.plural(state.headers.length, 'column') + ' — choose another to replace it'
            : 'or click to choose one · up to 5MB · first row must be the column headings') + '</span>' +
        '</label>' +
        '<p class="field-error hidden" id="wz-file-error" role="alert"></p>';
    }

    function wireUpload(box) {
      var project = R.qs('#wz-project', box);
      if (project) project.addEventListener('change', function () { state.projectId = project.value; });
      var drop = R.qs('#wz-drop', box);
      var input = R.qs('#wz-file', box);
      input.addEventListener('change', function () { if (input.files[0]) readFile(input.files[0]); });
      ['dragenter', 'dragover'].forEach(function (ev) {
        drop.addEventListener(ev, function (e) { e.preventDefault(); drop.classList.add('is-over'); });
      });
      ['dragleave', 'drop'].forEach(function (ev) {
        drop.addEventListener(ev, function (e) { e.preventDefault(); drop.classList.remove('is-over'); });
      });
      drop.addEventListener('drop', function (e) {
        var file = e.dataTransfer && e.dataTransfer.files[0];
        if (file) readFile(file);
      });
    }

    function fileError(msg) {
      var node = R.qs('#wz-file-error', panel.root);
      if (node) { node.textContent = msg; node.classList.remove('hidden'); }
    }

    function readFile(file) {
      if (!/\.csv$/i.test(file.name) && file.type !== 'text/csv') return fileError('That is not a CSV file. Save the spreadsheet as CSV first.');
      if (file.size > WIZARD_MAX_BYTES) return fileError('That file is ' + (file.size / 1048576).toFixed(1) + 'MB — the limit is 5MB.');
      var reader = new FileReader();
      reader.onload = function () {
        var rows = parseCsvRows(reader.result);
        if (rows.length < 2) return fileError('No data rows found. The first row must be the column headings, with data below it.');
        state.fileName = file.name;
        state.headers = rows[0].map(function (h) { return String(h).trim(); });
        state.data = rows.slice(1);
        state.titleRows = rows.titleRows || 0;
        state.mapping = {};
        state.checked = null;
        render();
      };
      reader.onerror = function () { fileError('Could not read that file.'); };
      reader.readAsText(file);
    }

    function renderMapping() {
      var sample = state.data[0] || [];
      var headerOptions = function (selected) {
        return '<option value="">— Not mapped —</option>' + state.headers.map(function (h, i) {
          return '<option value="' + i + '"' + (selected === i ? ' selected' : '') + '>' + esc(h || 'Column ' + (i + 1)) + '</option>';
        }).join('');
      };
      return '<p class="page-sub mb-2">Drag a column from your file onto an Archta field, or pick it from the list.' +
        (state.titleRows ? ' ' + R.plural(state.titleRows, 'title row') + ' above your column headings ignored.' : '') + '</p>' +
        '<div class="wz-map">' +
          '<div><div class="eyebrow mb-1">Your file’s columns</div>' +
            '<ul class="wz-cols">' + state.headers.map(function (h, i) {
              return '<li class="wz-col" draggable="true" data-col="' + i + '">' +
                '<span class="wz-col-name">' + esc(h || 'Column ' + (i + 1)) + '</span>' +
                '<span class="page-sub wz-col-sample">' + esc(String(sample[i] == null ? '' : sample[i]).slice(0, 40)) + '</span></li>';
            }).join('') + '</ul></div>' +
          '<div><div class="eyebrow mb-1">Archta fields</div>' +
            fields.map(function (f) {
              return '<div class="wz-field" data-field="' + f.key + '">' +
                '<label for="wz-map-' + f.key + '">' + esc(f.label) +
                  (f.required ? ' <span class="wz-req">required</span>' : ' <span class="page-sub">optional</span>') + '</label>' +
                '<select class="select" id="wz-map-' + f.key + '" data-map="' + f.key + '">' + headerOptions(state.mapping[f.key]) + '</select>' +
              '</div>';
            }).join('') +
          '</div>' +
        '</div>';
    }

    function wireMapping(box) {
      R.qsa('[data-map]', box).forEach(function (select) {
        select.addEventListener('change', function () {
          state.mapping[select.dataset.map] = select.value === '' ? null : Number(select.value);
        });
      });
      R.qsa('.wz-col', box).forEach(function (col) {
        col.addEventListener('dragstart', function (e) { e.dataTransfer.setData('text/plain', col.dataset.col); });
      });
      R.qsa('.wz-field', box).forEach(function (target) {
        target.addEventListener('dragover', function (e) { e.preventDefault(); target.classList.add('is-over'); });
        target.addEventListener('dragleave', function () { target.classList.remove('is-over'); });
        target.addEventListener('drop', function (e) {
          e.preventDefault();
          target.classList.remove('is-over');
          var idx = Number(e.dataTransfer.getData('text/plain'));
          if (!isFinite(idx)) return;
          state.mapping[target.dataset.field] = idx;
          R.qs('select', target).value = String(idx);
        });
      });
    }

    function renderValidate() {
      var c = state.checked;
      var total = c.results.length;
      var failPct = total ? (c.failCount / total) * 100 : 0;
      var reasons = Object.keys(c.reasons).sort(function (a, b) { return c.reasons[b] - c.reasons[a]; });
      var blocked = planBlock();
      return (blocked ? '<div class="notice" role="alert" id="wz-plan-block"><b>This import will not fit your plan.</b> ' + esc(blocked.message) + '</div>' : '') +
        '<div class="notice ' + (c.failCount ? (failPct > 20 ? '' : 'warn') : 'ok') + ' wz-summary">' +
          '<b>' + c.validCount + '</b> of ' + total + ' rows ready to import' +
          (c.failCount ? '; <b>' + c.failCount + '</b> will be skipped.' : '.') +
          (c.intlCount ? ' <b>' + c.intlCount + '</b> ' + (c.intlCount === 1 ? 'is an international number' : 'are international numbers') + ' (not verified).' : '') +
          (reasons.length ? '<ul class="wz-reasons">' + reasons.map(function (r) {
            return '<li>' + esc(r) + ': ' + c.reasons[r] + '</li>';
          }).join('') + '</ul>' : '') +
        '</div>' +
        (failPct > 20
          ? '<div class="notice" role="alert"><b>Warning:</b> ' + Math.round(failPct) + '% of rows fail validation. ' +
              'Check the column mapping before importing — this usually means a column is mapped to the wrong field.</div>'
          : '') +
        (kind === 'customers' ? '<p class="page-sub">Buyers whose phone number is already in this workspace are skipped too — the server checks that when you import.</p>'
          : '<p class="page-sub">Unit numbers already in this project are skipped too — the server checks that when you import.</p>') +
        '<div class="table-wrap"><table class="data wz-preview"><thead><tr><th>#</th>' +
          fields.map(function (f) { return '<th>' + esc(f.label) + '</th>'; }).join('') + '<th>Status</th></tr></thead><tbody>' +
          c.results.slice(0, 10).map(function (r, i) {
            return '<tr class="' + (r.error ? 'is-bad' : '') + '"><td class="muted">' + (i + 1) + '</td>' +
              fields.map(function (f) { return '<td>' + esc(r.rec[f.key]) + '</td>'; }).join('') +
              '<td>' + (r.error ? '<span class="wz-bad">' + esc(r.error) + '</span>' : '<span class="wz-ok">OK</span>' + (r.note ? ' <span class="page-sub">' + esc(r.note) + '</span>' : '')) + '</td></tr>';
          }).join('') +
        '</tbody></table></div>' +
        (total > 10 ? '<p class="page-sub mt-1">Showing the first 10 of ' + total + ' rows.</p>' : '');
    }

    function renderImport() {
      var r = state.result;
      if (!r) {
        return '<div class="wz-progress" role="status" aria-live="polite">' +
          '<div class="wz-bar"><span></span></div>' +
          '<p class="page-sub mt-1">Importing ' + R.plural(state.data.length, 'row') + '…</p></div>';
      }
      if (r.failed) return '<div class="notice" role="alert">Import failed: ' + esc(r.failed) + ' Nothing was imported.</div>';
      return '<div class="notice ' + (r.imported ? 'ok' : '') + '" role="status"><b>' + r.imported + ' records imported, ' + r.skipped + ' skipped</b></div>' +
        (r.errors && r.errors.length
          ? '<div class="page-sub">Skipped rows:</div><ul class="wz-reasons">' + r.errors.slice(0, 20).map(function (e) {
              return '<li>Row ' + e.row + ': ' + esc(e.error) + '</li>';
            }).join('') + '</ul>' + (r.errors.length > 20 ? '<p class="page-sub">…and ' + (r.errors.length - 20) + ' more.</p>' : '')
          : '');
    }

    render();
    return panel;
  }

  /* ══ BUYERS ═════════════════════════════════════════════════════════════ */
  var CUSTOMERS_PER_PAGE = 50;

  // ── PAYMENT STRESS ─────────────────────────────────────────────────────
  // ONE category per buyer, from paymentStressService.js: Stable, Watch, Elevated,
  // Critical, or Insufficient data. It DESCRIBES payment behaviour on record and
  // predicts nothing, so nothing on screen says "likely to default" or shows a
  // probability. It is the ONLY rating of a buyer on any staff screen: the 0-100
  // credit score and the default-risk score are not sent to the browser at all, so
  // two ratings of one buyer can never disagree on the same screen. Absent for a
  // role without paymentStress.read (Documentation), and never in the buyer portal.
  var STRESS_LABELS = {
    stable: 'Stable', watch: 'Watch', elevated: 'Elevated', critical: 'Critical', insufficient_data: 'Insufficient data',
  };
  var STRESS_ORDER = ['critical', 'elevated', 'watch', 'stable', 'insufficient_data'];

  // EVERY category carries the overdue fact — days since the oldest unpaid past-due
  // installment — so "Stable" is never read as "nothing is late" and "we cannot rate
  // this buyer" is never read as "this buyer is fine".
  function stressOverdueFact(days) {
    return days > 0 ? R.plural(days, 'day') + ' overdue' : 'Not overdue';
  }

  function stressBadge(s, options) {
    if (!s || !STRESS_LABELS[s.category]) return '<span class="page-sub">Not assessed</span>';
    var out = '<span class="badge stress-' + esc(s.category) + '">' + esc(STRESS_LABELS[s.category]) + '</span>';
    if (!(options && options.noFact)) {
      out += ' <span class="page-sub stress-fact">' + esc(stressOverdueFact(s.days_overdue)) + '</span>';
    }
    return out;
  }

  var STRESS_TREND = { worse: 'Worse than', better: 'Better than', same: 'Same as' };

  // The drawer block: the category, its trend (only once there is an earlier
  // snapshot a week or more older), why in plain counts, any restructure note, and
  // the evidence behind it.
  function stressPanel(c) {
    var s = c.payment_stress;
    if (!s) {
      return '<div class="stress-panel mb-2"><div class="page-sub label-caps mb-1">Payment stress</div>' +
        '<span class="page-sub">Not assessed yet. Buyers with an open balance are assessed each morning.</span></div>';
    }
    var trend = s.trend && s.previous
      ? ' <span class="page-sub">' + esc(STRESS_TREND[s.trend]) + ' ' + esc(fmtDate(s.previous.as_of)) +
          ' (' + esc(STRESS_LABELS[s.previous.category]) + ')</span>'
      : '';
    var why = (s.reasons || []).length
      ? '<ul class="stress-reasons mb-1">' + s.reasons.map(function (r) { return '<li>' + esc(r) + '</li>'; }).join('') + '</ul>'
      : (s.category === 'insufficient_data'
          ? '<p class="page-sub mb-1">Not enough payment history on record to rate this buyer yet' +
              (s.untimed_installments ? ' (' + R.plural(s.untimed_installments, 'installment') + ' were entered after the fact, so their timing is not counted)' : '') + '.</p>'
          : '<p class="page-sub mb-1">No payment-behaviour signals on record.</p>');
    var restructured = s.restructured_on
      ? '<p class="page-sub mb-1">Restructured on ' + esc(fmtDate(s.restructured_on)) + ', limited history: the delay, part-payment and consistency signals read the new plan only.</p>'
      : '';
    return '<div class="stress-panel mb-2">' +
      '<div class="page-sub label-caps mb-1">Payment stress</div>' +
      '<div class="mb-1">' + stressBadge(s) + trend + '</div>' +
      why + restructured +
      '<details class="stress-inputs"><summary class="page-sub">Evidence</summary>' +
        '<p class="page-sub mb-1">As of ' + esc(fmtDate(s.as_of)) + '. Counts from this buyer\'s own payment history; this describes what is on record and does not predict what the buyer will do.</p>' +
        (s.pattern ? '<p class="page-sub mb-0">' + esc(s.pattern) + '</p>' : '') +
      '</details>' +
    '</div>';
  }

  // FEATURE — buyer sentiment analysis. A colored dot plus the label, per
  // the product spec's own wording — green/positive, grey/neutral,
  // amber/concerned, red/at-risk.
  var SENTIMENT_META = {
    positive: ['sentiment-positive', 'Positive'],
    neutral: ['sentiment-neutral', 'Neutral'],
    concerned: ['sentiment-concerned', 'Concerned'],
    at_risk: ['sentiment-at-risk', 'At-risk'],
  };
  function sentimentIndicator(value) {
    var meta = SENTIMENT_META[value];
    if (!meta) return '';
    return '<div class="page-sub mb-2"><span class="sentiment-dot ' + meta[0] + '"></span> Sentiment: ' + meta[1] + '</div>';
  }

  // FEATURE — dynamic reminder timing. Mirrors
  // contactTimingService.describeOptimalContact server-side exactly (same
  // day labels, same morning/afternoon/evening buckets) — a display-only
  // computation from two numbers the API already sends, not worth its own
  // round trip.
  var CONTACT_DAY_LABELS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
  function optimalContactHint(c) {
    if (c.optimal_contact_day == null || c.optimal_contact_hour == null) return null;
    var part = c.optimal_contact_hour < 12 ? 'mornings' : c.optimal_contact_hour < 17 ? 'afternoons' : 'evenings';
    return CONTACT_DAY_LABELS[c.optimal_contact_day] + ' ' + part;
  }

  R.screens.customers = {
    render: async function (view, params, query) {
      // #/customers/<id> opens the buyer straight from a search result.
      // The id stays in the hash while the drawer is open — so the URL is
      // linkable/shareable and Back behaves — and is only rewritten to the
      // bare list route once the drawer actually closes (see openCustomer).
      // The list is drawn behind it as well: returning before it left a
      // skeleton there for as long as the drawer stayed open (audit C3-L6).
      var openId = params[0] || null;

      if (query.project) projectFilter = query.project;

      var search = query.q || '';
      // A role without paymentStress.read (Documentation) gets no such column at all,
      // rather than a column of "Not assessed" it has no business seeing.
      var showStress = R.can('paymentStress.read');
      var stressFilter = showStress ? (query.stress || '') : '';
      var blacklistFilter = false;
      var sort = '';
      var page = 1;
      // Audit C3-M4: the server sends one page of the columns this list draws, with
      // every filter (search, project, stress category, blacklisted) applied BEFORE
      // paging, and the total. The full record is read when the drawer opens.
      function listUrl() {
        var qs = ['view=list', 'page=' + page, 'per_page=' + CUSTOMERS_PER_PAGE];
        if (search) qs.push('search=' + encodeURIComponent(search));
        if (projectFilter) qs.push('project_id=' + encodeURIComponent(projectFilter));
        if (stressFilter) qs.push('stress=' + encodeURIComponent(stressFilter));
        if (blacklistFilter) qs.push('blacklisted=true');
        if (sort) qs.push('sort=' + sort);
        return '/customers?' + qs.join('&');
      }
      async function fetchList() {
        var result = await api(listUrl());
        // A page past the end (the list shrank since it was drawn): go to the last one.
        if (!result.rows.length && result.total > 0 && page > 1) {
          page = Math.max(1, Math.ceil(result.total / CUSTOMERS_PER_PAGE));
          result = await api(listUrl());
        }
        return result;
      }
      var customerResults = await Promise.all([fetchList(), api('/projects')]);
      var list = customerResults[0];
      var customers = list.rows;
      var buyerProjects = customerResults[1];
      // SECTION 4 — bulk actions. id -> the buyer's list row (name, phone), so a
      // selection made on one page survives moving to another (the rows of the
      // other page are no longer in memory) — cleared only by leaving this screen
      // entirely, same lifetime as projectFilter/leaderboardSort above.
      var selected = {};
      var canBlacklist = R.can('customers.blacklist');

      function selectedIds() { return Object.keys(selected).filter(function (id) { return selected[id]; }); }
      function selectedCustomers() {
        return selectedIds().map(function (id) { return selected[id]; });
      }
      // Moves to another page or filter: ask the server, then draw.
      async function reloadList() {
        try {
          list = await fetchList();
          customers = list.rows;
          renderPage();
        } catch (err) {
          toast(err.message, 'err');
        }
      }

      function renderPage() {
        // The filter row only draws once somebody in the workspace has a category
        // (nothing is assessed before the first morning job).
        var stressVisible = showStress && list.stress_assessed;
        var pageCount = Math.max(1, Math.ceil(list.total / CUSTOMERS_PER_PAGE));
        var start = (page - 1) * CUSTOMERS_PER_PAGE;
        var p = {
          page: page,
          pageCount: pageCount,
          slice: customers,
          label: list.total ? 'Showing ' + (start + 1) + '-' + (start + customers.length) + ' of ' + list.total : '',
        };
        var ids = selectedIds();
        var pageIds = p.slice.map(function (c) { return c.id; });
        var allOnPageSelected = pageIds.length > 0 && pageIds.every(function (id) { return selected[id]; });

        view.innerHTML =
          head('Buyers', R.plural(list.total, 'buyer') + (search ? ' matching “' + search + '”' : ''),
            R.ctl('buyer.export', '<button class="btn" id="btn-export-buyers">Export CSV</button>') +
            R.ctl('buyer.importData', '<button class="btn" id="btn-import-data-buyers">Import data</button>') +
            // The full-history import (unit, plan, amount paid to date) —
            // kept alongside MW-1's simple wizard, and named for what it adds.
            R.ctl('buyer.importHistory', '<button class="btn" id="btn-import-buyers">Import with payment history</button>') +
            // Only for a role that may add one (audit C3-M3: it was offered to Collections and
            // Documentation, and the form then answered that they cannot).
            R.ctl('buyer.add', '<button class="btn primary" id="btn-new-buyer">Add buyer</button>')) +

          projectFilterPills(buyerProjects) +

          // Where the category first appears empty: nothing is assessed until a
          // morning job has run, so a new pilot workspace would otherwise look at a
          // blank column. The button (owner and sales director) runs the same
          // assessment now; everyone else just reads when it happens.
          (showStress && !stressVisible && list.total
            ? '<div class="notice info mb-2" id="stress-empty"><b>Payment stress has not been assessed yet.</b> ' +
                'It is assessed every morning for buyers with an open balance.' +
                R.ctl('stress.assess', ' <button class="btn" id="btn-assess-now" type="button">Assess now</button>') +
              '</div>'
            : '') +

          '<div class="filter-row">' +
            (stressVisible
              ? [['', 'All']].concat(STRESS_ORDER.map(function (k) { return [k, STRESS_LABELS[k]]; }))
                  .map(function (t) {
                    return '<button class="pill' + (stressFilter === t[0] ? ' is-on' : '') + '" data-stress-filter="' + t[0] + '">' + t[1] + '</button>';
                  }).join('')
              : '') +
            // SECTION 7 — a plain toggle pill, not another category: a buyer
            // can be blacklisted at any stress level, so this filters
            // independently of, not alongside, the category pills above.
            '<button class="pill' + (blacklistFilter ? ' is-on' : '') + '" data-blacklist-filter>Blacklisted</button>' +
            '<select class="select filter-sort" id="buyer-sort" aria-label="Sort buyers">' +
              [['', 'Newest first'], ['oldest', 'Oldest first'], ['name', 'Name A to Z']].map(function (s) {
                return '<option value="' + s[0] + '"' + (sort === s[0] ? ' selected' : '') + '>' + s[1] + '</option>';
              }).join('') +
            '</select>' +
          '</div>' +

          // SECTION 4 — only shown once something IS selected, above the
          // table it acts on. Send WhatsApp has no permission gate (every
          // role that can see this screen may message a buyer); the other
          // three each check the tier the spec calls for.
          (ids.length
            ? '<div class="bulk-action-bar">' +
                '<span class="bulk-count">' + R.plural(ids.length, 'buyer') + ' selected</span>' +
                '<div class="btn-row">' +
                  '<button class="btn-quiet" id="btn-bulk-whatsapp">Send WhatsApp</button>' +
                  R.ctl('buyer.export', '<button class="btn-quiet" id="btn-bulk-export">Export selected</button>') +
                  R.ctl('buyer.bulkPortalLink', '<button class="btn-quiet" id="btn-bulk-portal">Send portal link</button>') +
                  R.ctl('buyer.bulkConsent', '<button class="btn-quiet" id="btn-bulk-consent">Record WhatsApp consent</button>') +
                  R.ctl('buyer.bulkWaive', '<button class="btn danger" id="btn-bulk-waive">Bulk waive next overdue</button>') +
                  '<button class="btn-quiet" id="btn-bulk-clear">Clear</button>' +
                '</div>' +
              '</div>'
            : '') +

          // .buyers-table / .buyer-row / .by-* are the phone layout's hooks (realestate.css, "Buyers"):
          // below 640px each buyer restacks into a small card so the name, phone and Delete are all on
          // screen instead of scrolled off the right edge.
          '<div class="buyers-table">' + card(null, table(
            [{ label: '<input type="checkbox" id="select-all-buyers" aria-label="Select every buyer on this page"' + (allOnPageSelected ? ' checked' : '') + '>', raw: true },
              { label: 'Name' }, { label: 'Phone' }, { label: 'Email', hideMobile: true },
              { label: 'Source', hideMobile: true }, { label: 'Added', hideMobile: true }]
              .concat(showStress ? [{ label: 'Payment stress', hideMobile: true }] : [], [{ label: '' }]),
            p.slice,
            function (c) {
              return '<tr class="is-clickable buyer-row" data-open="' + esc(c.id) + '">' +
                '<td class="by-select" data-stop><input type="checkbox" class="row-select" data-select="' + esc(c.id) + '" aria-label="Select ' + esc(c.full_name || 'this buyer') + '"' +
                  (selected[c.id] ? ' checked' : '') + '></td>' +
                '<td class="cell-primary by-name">' + esc(c.full_name) +
                  (c.blacklisted ? ' ' + badge('blacklisted') : '') +
                  // On a phone the column below is hidden (it pushed the badge off
                  // the edge of a scrolling table); the category rides under the name.
                  (showStress ? '<div class="cell-meta stress-under-name">' + stressBadge(c.payment_stress) + '</div>' : '') + '</td>' +
                '<td class="mono muted by-phone">' + esc(c.phone || '—') + '</td>' +
                '<td class="muted hide-mobile by-email" title="' + esc(c.email || '') + '">' + esc(c.email || '—') + '</td>' +
                '<td class="muted hide-mobile">' + esc(c.source || '—') + '</td>' +
                '<td class="muted hide-mobile">' + esc(fmtDate(c.created_at)) + '</td>' +
                (showStress ? '<td class="hide-mobile">' + stressBadge(c.payment_stress) + '</td>' : '') +
                // data-stop keeps the row's own click handler from firing and
                // opening the drawer behind the confirmation/checkbox.
                '<td class="right by-actions">' + R.ctl('record.delete', '<button class="btn-quiet" data-stop data-delete-customer="' + esc(c.id) +
                    '" data-label="' + esc(c.full_name) + '">Delete</button>') + '</td>' +
              '</tr>';
            },
            {
              emptyTitle: search ? 'Nobody matched that' : stressFilter ? 'Nobody in this category' : blacklistFilter ? 'No blacklisted buyers' : 'No buyers yet.',
              emptyHint: search ? 'Try a phone number or part of a surname.'
                : R.may('buyer.add') ? 'Add them one at a time, or import the list you already have.' : 'Buyers added by your sales team appear here.',
              // Only the genuinely-empty-account case gets the icon and CTA —
              // "no buyers yet" and "no buyers matched this search" are
              // different problems, and "Import buyers" is not the answer
              // to the second one.
              emptyIcon: (!search && !stressFilter && !blacklistFilter) ? 'person' : undefined,
              emptyAction: (!search && !stressFilter && !blacklistFilter)
                ? R.ctl('buyer.importHistory', '<button class="btn primary" id="btn-empty-import-buyers">Import buyers</button>') : undefined,
            }
          ), { flush: true }) + '</div>' +
          paginationControls(p);

        R.qsa('[data-open]', view).forEach(function (row) {
          row.addEventListener('click', function (event) {
            if (event.target.closest('[data-stop]')) return;
            openCustomer(row.dataset.open);
          });
        });

        R.onClick(view, '[data-delete-customer]', async function (button) {
          await deleteModal('customers', button.dataset.deleteCustomer, button.dataset.label);
        });

        R.onClick(view, '#btn-assess-now', async function () {
          var result = await api.post('/payment-stress/assess');
          toast(result.assessed
            ? 'Assessed ' + R.plural(result.assessed, 'buyer') + ' with an open balance.'
            : 'No buyer has an open balance to assess yet.', result.assessed ? 'ok' : 'info');
          R.reload();
        });

        R.qsa('[data-stress-filter]', view).forEach(function (btn) {
          btn.addEventListener('click', function () {
            stressFilter = btn.dataset.stressFilter;
            // The categories and blacklist toggle are independent controls,
            // but selecting an explicit category (especially All) should
            // return the operator to the complete buyer list rather than
            // leaving the previous blacklist-only constraint in place.
            blacklistFilter = false;
            page = 1;
            reloadList();
          });
        });

        var blacklistPill = R.qs('[data-blacklist-filter]', view);
        if (blacklistPill) {
          blacklistPill.addEventListener('click', function () {
            blacklistFilter = !blacklistFilter;
            page = 1;
            reloadList();
          });
        }

        wireProjectFilterPills(view);

        var sortSelect = R.qs('#buyer-sort', view);
        if (sortSelect) sortSelect.addEventListener('change', function () {
          sort = sortSelect.value;
          page = 1;
          reloadList();
        });

        // SECTION 4 — every checkbox click just flips `selected` and
        // re-renders; the whole bar (and the header checkbox's own state)
        // is derived from that one object, so there is nowhere else for
        // selection state to drift out of sync.
        R.qsa('[data-select]', view).forEach(function (box) {
          box.addEventListener('click', function (event) {
            event.stopPropagation();
            var row = customers.filter(function (c) { return c.id === box.dataset.select; })[0];
            selected[box.dataset.select] = box.checked && row ? row : false;
            renderPage();
          });
        });
        var selectAll = R.qs('#select-all-buyers', view);
        if (selectAll) {
          selectAll.addEventListener('click', function () {
            customers.forEach(function (c) { selected[c.id] = selectAll.checked ? c : false; });
            renderPage();
          });
        }

        var newBuyer = R.qs('#btn-new-buyer', view);
        if (newBuyer) newBuyer.addEventListener('click', customerModal);
        // importCustomersModal now fetches its own Project list before
        // opening — R.onClick gives that fetch a spinner and a toast if it
        // fails, which a bare addEventListener wouldn't for an async handler.
        R.onClick(view, '#btn-import-buyers', importCustomersModal);
        R.onClick(view, '#btn-import-data-buyers', function () { importWizard('customers'); });
        R.onClick(view, '#btn-empty-import-buyers', importCustomersModal);
        R.onClick(view, '#btn-export-buyers', async function () {
          await R.downloadCsv('/reports/export/customers', 'archta-buyers.csv');
          toast('Exported. Check your downloads.', 'ok');
        });

        R.onClick(view, '#btn-bulk-clear', function () {
          selected = {};
          renderPage();
        });

        R.onClick(view, '#btn-bulk-whatsapp', function () {
          bulkWhatsAppModal(selectedCustomers());
        });

        R.onClick(view, '#btn-bulk-export', async function () {
          await R.downloadCsv('/reports/export/customers?ids=' + selectedIds().join(','), 'archta-buyers-selected.csv');
          toast('Exported. Check your downloads.', 'ok');
        });

        R.onClick(view, '#btn-bulk-portal', async function () {
          var ids2 = selectedIds();
          var chosen = selectedCustomers();
          var named = chosen.slice(0, 8).map(function (c) { return c.full_name + (c.email ? '' : ' (no email)'); }).join(', ') +
            (chosen.length > 8 ? ' and ' + (chosen.length - 8) + ' more' : '');
          var confirmed = await R.confirm({
            title: 'Send portal link to ' + R.plural(ids2.length, 'buyer') + '?',
            message: 'Emails a personal payment-account link to every selected buyer who has an email on file. Buyers with no email are skipped. Selected: ' + named + '.',
            confirmLabel: 'Send',
          });
          if (!confirmed) return;
          var result = await api.post('/customers/bulk-portal-link', { customer_ids: ids2 });
          // #21: a send the email service refused is counted as not delivered, not as sent.
          var notDelivered = Math.max(0, (result.total || 0) - (result.sent || 0) - (result.skipped_no_email || 0));
          toast(result.sent + ' portal link(s) sent' +
            (notDelivered ? ', ' + notDelivered + ' not delivered (check Settings → Notifications → Email)' : '') +
            (result.skipped_no_email ? ', ' + result.skipped_no_email + ' skipped (no email)' : '') + '.', notDelivered && !result.sent ? 'err' : 'ok');
        });

        R.onClick(view, '#btn-bulk-consent', async function () {
          await bulkConsentModal(selectedIds(), function () {
            selected = {};
            renderPage();
          });
        });

        R.onClick(view, '#btn-bulk-waive', async function () {
          await bulkWaiveModal(selectedIds(), function () {
            selected = {};
            renderPage();
          });
        });

        var prev = R.qs('[data-page-prev]', view);
        if (prev) prev.addEventListener('click', function () { page -= 1; reloadList(); });
        var next = R.qs('[data-page-next]', view);
        if (next) next.addEventListener('click', function () { page += 1; reloadList(); });
      }

      renderPage();
      if (openId) openCustomer(openId);
    },
  };

  // SECTION 4 — bulk WhatsApp. Real anchor clicks, one per buyer, same as
  // every other WhatsApp link in this app (see the module doc's own note on
  // R.openFile/popup blockers) — a rep clicks each one themselves rather
  // than the app trying to auto-sequence window.open calls, which a phone's
  // popup blocker would drop for every buyer after the first anyway. A
  // drafted per-buyer message (from the daily brief) is Section 15's job on
  // the dashboard; this is the plain, always-available generic version.
  var BULK_WHATSAPP_GENERIC_MESSAGE = 'Hi, this is a quick check-in about your account with us. Please reach out if you have any questions.';
  function bulkWhatsAppModal(buyers) {
    R.modal({
      title: 'Send WhatsApp to ' + R.plural(buyers.length, 'buyer'),
      body:
        '<p class="page-sub mb-2">Click each buyer to open their WhatsApp chat with a pre-filled message.</p>' +
        '<div class="btn-row">' +
          buyers.map(function (c) {
            var link = R.waLink(c.phone);
            if (!link) return '<span class="btn-quiet" title="No valid phone number">' + esc(c.full_name) + ' (no phone)</span>';
            return '<a class="btn-quiet" target="_blank" rel="noopener" href="' + link +
              '&text=' + encodeURIComponent(BULK_WHATSAPP_GENERIC_MESSAGE) + '">' + esc(c.full_name) + '</a>';
          }).join('') +
        '</div>',
    });
  }

  // SECTION 4 — bulk waive. Two-step: a dry run shows the reps exactly what
  // they are about to write off before the confirmation form even appears
  // (imports.js's own preview-then-commit shape), so "how much money is
  // this" is answered before the reason field is filled in, not after.
  async function bulkWaiveModal(customerIds, onDone) {
    var preview = await api.post('/payments/bulk-waive-next-overdue', { customer_ids: customerIds, dry_run: true });
    if (!preview.rows.length) {
      toast('None of the selected buyers have an overdue installment to waive.', 'err');
      return;
    }
    R.modal({
      title: 'Bulk waive next overdue installment',
      body:
        '<p class="page-sub mb-2">This waives the next overdue installment for ' + R.plural(preview.rows.length, 'buyer') +
          ', totalling <b>' + esc(naira(preview.total_amount)) + '</b>.' +
          (preview.skipped_count ? ' ' + R.plural(preview.skipped_count, 'buyer') + ' with no overdue installment will be skipped.' : '') +
        '</p>' +
        '<div class="mb-2">' + preview.rows.map(function (r) {
          return '<div class="flex-row justify-between gap-10 mb-1"><span>' + esc(r.buyer_name) + '</span><span class="mono">' + esc(naira(r.amount)) + '</span></div>';
        }).join('') + '</div>' +
        '<div class="field"><label for="bw-reason">Reason</label>' +
          '<textarea class="textarea" id="bw-reason" name="reason" required rows="2" placeholder="Why are these being waived?"></textarea></div>',
      submitLabel: 'Waive ' + naira(preview.total_amount),
      onSubmit: async function (form, close) {
        var v = R.values(form);
        if (!v.reason) throw new Error('A reason is required.');
        var result = await api.post('/payments/bulk-waive-next-overdue', {
          customer_ids: customerIds, reason: v.reason, dry_run: false,
        });
        close();
        toast(result.waived_count + ' installment(s) waived, ' + naira(result.total_amount) + ' total.', 'ok');
        onDone();
      },
    });
  }

  function customerModal() {
    // Design item 5 — sectioned per the brief's own Add Buyer breakdown
    // (Personal Details / Property / Payment Plan / Assignment), but only
    // Personal Details actually exists as fields on this specific modal —
    // property, plan and rep assignment happen afterwards, in the New
    // Reservation flow (reservationModal, below), a genuinely separate
    // step in this product: a buyer record can exist with no unit, no
    // plan and no rep at all. Adding those three sections here with
    // nothing in them would mean inventing fields this form has never had.
    R.modal({
      title: 'Add a buyer',
      body: formSection('Personal Details',
        '<div class="field"><label for="c-name">Full name</label>' +
          '<input class="input" id="c-name" name="full_name" required placeholder="Mrs Adeyemi Okonkwo"></div>' +
        '<div class="field-row">' +
          '<div class="field"><label for="c-phone">Phone</label>' +
            '<input class="input" id="c-phone" name="phone" type="tel" placeholder="08031234567"></div>' +
          '<div class="field"><label for="c-email">Email</label>' +
            '<input class="input" id="c-email" name="email" type="email" placeholder="adeyemi@example.com"></div>' +
        '</div>' +
        '<div class="field"><label for="c-source">How did they find you?</label>' +
          '<select class="select" id="c-source" name="source">' +
            '<option value="">Not recorded</option>' +
            ['referral', 'walk-in', 'instagram', 'facebook', 'whatsapp', 'billboard', 'agent', 'website', 'other']
              .map(function (s) { return '<option value="' + s + '">' + s.charAt(0).toUpperCase() + s.slice(1) + '</option>'; }).join('') +
          '</select></div>' +
        // SECTION 5 — a DIFFERENT thing from the "How did they find you?"
        // dropdown above: this is another buyer's actual referral_code,
        // which links referred_by_customer_id and opens the referral
        // reward workflow. Optional and separate on purpose — "referral"
        // as a source is just a label; a code is a specific person who
        // gets credit.
        '<div class="field"><label for="c-referral">Referred by (code, optional)</label>' +
          '<input class="input input-uppercase" id="c-referral" name="referral_code" placeholder="e.g. 7K2QX9LM"></div>'),
      submitLabel: 'Add buyer',
      onSubmit: async function (form, close) {
        var v = R.values(form);
        if (!v.full_name) throw new Error('A name is required.');
        if (!v.referral_code) delete v.referral_code;

        // SECTION 14 — a Sales Executive with no signal still gets "saved",
        // queued in IndexedDB for the next reconnect, rather than a network
        // error on a form they may have just spent five minutes filling in
        // on a site visit. Every other role gets the ordinary error.
        var result = await R.offlineQueue.submitOrQueue('new_buyer', '/customers', v);
        close();
        toast(result.queued ? 'No connection — buyer saved and will sync automatically.' : 'Buyer added.', 'ok');
        // Saved either way — a rep with the buyer in front of them must not lose the record —
        // but a number that cannot be used is said out loud, while they can still correct it.
        if (v.phone && !window.ArchtaPhone.parsePhone(v.phone).valid) {
          toast('That phone number is not valid, so no messages will be sent to it. Open the buyer to correct it.', 'err');
        }
        if (!result.queued) R.reload();
      },
    });
  }

  // The onboarding moment: 150 existing buyers, their units, their plans and
  // what they have already paid, in one paste.
  var IMPORT_OUTCOME_LABEL = {
    buyer_only: 'buyer only',
    buyer_and_reservation: 'buyer + reservation',
    buyer_and_plan: 'buyer + reservation + payment plan',
    outright_sale: 'outright sale',
  };

  async function importCustomersModal() {
    // Only needed for the Project dropdown below, and the common case (a
    // buyer-only file with no unit_number column at all) never opens it —
    // fetched lazily here rather than by the Buyers screen on every load.
    var projects = await api('/projects');
    var mapping = {};
    var missing = REQUIRED_IMPORT_FIELDS.customers;

    var panel = R.modal({
      title: 'Import buyers from CSV',
      wide: true,
      body:
        '<p class="muted mb-2">One row per buyer. A <code>unit_number</code> column reserves that unit for them ' +
        'automatically — add <code>total_amount</code>, <code>number_of_installments</code>, <code>frequency</code>, ' +
        '<code>start_date</code> and <code>amount_paid_to_date</code> too and the payment plan is created in the same ' +
        'pass. For an <b>outright sale</b> write <code>outright</code> in <code>sale_type</code>, put the price in ' +
        '<code>total_amount</code>, leave the installment columns empty, and give <code>pay_by_date</code> (still owing) ' +
        'or <code>paid_date</code> (paid in full that day). On an installment row <code>paid_date</code> is when the amount paid was received; ' +
        'leave it out and the money is kept as <b>date unknown</b> (never guessed), and you can add the date later. Everything beyond the buyer\'s name is optional; a <code>unit_number</code> with no plan columns just ' +
        'reserves the unit with no schedule attached. Map your own column headings below. ' +
        '<button type="button" class="link-quiet" data-import-template="customers">Download the template</button></p>' +
        '<div class="notice info compact">' +
          'Imported payments settle the schedule silently — no receipts are emailed for money that arrived months ago.' +
        '</div>' +
        '<div class="field"><label for="ic-project">Project</label>' +
          '<select class="select" id="ic-project" name="project_id">' +
            '<option value="">No default — every row with a unit_number needs its own "project" column</option>' +
            options(projects, 'id', 'name') +
          '</select>' +
          '<p class="field-hint">Only matters for a row that has a <code>unit_number</code>. A row\'s own ' +
            '"project" column overrides this; a row with neither is skipped with an error, not silently guessed.</p></div>' +
        '<div class="field"><label for="ic-file">CSV file</label>' +
          '<input class="input" id="ic-file" type="file" accept=".csv,text/csv"></div>' +
        '<div class="field"><label for="ic-csv">…or paste it</label>' +
          '<textarea class="textarea mono-input" id="ic-csv" name="csv" rows="7" placeholder="full_name,phone,email,project,unit_number,list_price,total_amount,number_of_installments,start_date,amount_paid_to_date"></textarea></div>' +
        '<div id="ic-mapping" class="hidden mt-2"></div>' +
        '<div id="ic-result"></div>',
      submitLabel: 'Preview import',
      onSubmit: async function (form, close) {
        var v = R.values(form);
        // The results are on screen (see below): the button now only closes them.
        if (form.dataset.finished === 'true') { close(); R.reload(); return; }
        if (!v.csv) throw new Error('Paste the CSV or choose a file.');
        if (missing.length) throw new Error('Map the required fields first: ' + missing.join(', ') + '.');

        var previewed = form.dataset.previewed === 'true';
        var remapped = R.remapCsv(v.csv, mapping);
        var result = await api.post('/imports/customers', {
          csv: remapped, project_id: v.project_id || null, dry_run: !previewed,
        });

        if (!previewed) {
          // Plans: a file that would take the workspace past its buyer limit is refused whole.
          // The preview says so now; nothing has been written, and the Import button never appears.
          var planLimit = result.plan_limit;
          var planBlocked = Boolean(planLimit && planLimit.allowed === false);
          var nothing = !result.rows;
          form.dataset.previewed = planBlocked || nothing ? 'false' : 'true';
          R.el('ic-result').innerHTML =
            (planBlocked ? '<div class="notice" role="alert" id="ic-plan-block"><b>This import will not fit your plan.</b> ' + esc(planLimit.message) + '</div>' : '') +
            '<div class="notice ' + (result.errors.length ? '' : 'ok') + '">' +
              esc(result.rows + ' rows ready' + (result.errors.length ? ', ' + result.errors.length + ' with problems' : '') + '.') +
            '</div>' +
            (result.errors.length
              ? '<div class="mt-1 import-errors">' +
                  result.errors.map(function (e) { return 'Row ' + e.row + ': ' + esc(e.error); }).join('<br>') + '</div>'
              : '') +
            ((result.warnings || []).length
              ? '<div class="notice warn compact mt-1">' +
                  (result.warnings || []).slice(0, 25).map(function (w) { return 'Row ' + w.row + ': ' + esc(w.warning); }).join('<br>') + '</div>'
              : '') +
            '<div class="mt-1 import-preview">' +
              result.preview.slice(0, 25).map(function (p) {
                var outcome = IMPORT_OUTCOME_LABEL[p.outcome] || 'buyer only';
                return '<b>' + esc(p.full_name) + '</b> <span class="mono opacity-60">[' + esc(outcome) + ']</span>' +
                  (p.conflict ? ' <b class="clay">⚠ conflict</b>' : '') +
                  ' — ' + esc(p.actions.join('; '));
              }).join('<br>') +
            '</div>';
          R.qs('[type="submit"]', form.closest('.modal')).textContent =
            planBlocked || nothing ? 'Preview import' : 'Import ' + result.rows + ' rows';
          if (planBlocked) R.qs('[type="submit"]', form.closest('.modal')).classList.add('hidden');
          return;
        }

        var summary = 'Imported ' + result.customers_created + ' buyers, ' + result.reservations +
          ' reservations, ' + result.payments + ' payments.';
        var failed = result.errors || [];
        if (!failed.length) {
          close();
          toast(summary, 'ok');
          R.reload();
          return;
        }
        // Rows that failed are kept on screen with their reasons: closing here would throw
        // away the only list of what still has to be entered.
        form.dataset.finished = 'true';
        R.el('ic-result').innerHTML =
          '<div class="notice" role="alert"><b>' + esc(summary) + ' ' + esc(R.plural(failed.length, 'problem')) +
            ' — nothing was created for a row listed here.</b></div>' +
          '<div class="mt-1 import-errors">' +
            failed.slice().sort(function (a, b) { return a.row - b.row; })
              .map(function (e) { return 'Row ' + e.row + ': ' + esc(e.error); }).join('<br>') + '</div>' +
          '<p class="field-hint">Row numbers count the heading as row 1, as your spreadsheet does. ' +
            'Correct these rows and import only them again.</p>';
        R.qs('[type="submit"]', form.closest('.modal')).textContent = 'Done';
        R.el('ic-result').scrollIntoView({ block: 'nearest' });
      },
    });

    var submitBtn = R.qs('[type="submit"]', panel.root);
    submitBtn.classList.add('hidden');
    wireImportTemplateLink(panel);

    function refreshMapping() {
      var csvText = R.el('ic-csv').value;
      renderColumnMapping(R.el('ic-mapping'), csvText, 'customers', function (nextMapping, nextMissing) {
        mapping = nextMapping;
        missing = nextMissing;
        submitBtn.classList.toggle('hidden', !csvText || missing.length > 0);
        submitBtn.textContent = 'Preview import';
      });
      panel.form.dataset.previewed = 'false';
      panel.form.dataset.finished = 'false';
      R.el('ic-result').innerHTML = '';
    }

    R.el('ic-csv').addEventListener('input', refreshMapping);

    R.el('ic-file').addEventListener('change', function (e) {
      var file = e.target.files[0];
      if (!file) return;
      var reader = new FileReader();
      reader.onload = function () {
        R.el('ic-csv').value = reader.result;
        refreshMapping();
      };
      reader.readAsText(file);
    });
  }

  // The screen a rep opens with the buyer on the phone: everything about them,
  // without leaving the list behind it.
  // '' when the count could not be read: better no number than a wrong one.
  function activeLinkText(n) {
    return n == null ? '' : n === 1 ? '1 active link' : n + ' active links';
  }

  async function openCustomer(id) {
    var panel = R.drawer({ eyebrow: 'Buyer', title: 'Loading…' });

    // R.drawer (realestate.js) closes itself on the × button, Escape, a
    // scrim click, or a handler here calling panel.close() outright (e.g.
    // "Create a reservation" below) — with no onClose hook exposed. A
    // MutationObserver on the drawer's fixed overlay parent catches every
    // one of those paths in one place: once the drawer's own scrim node is
    // no longer a child, it really is closed, so only then does the URL
    // fall back to the bare list route.
    var scrim = panel.root.parentNode;
    if (scrim && scrim.parentNode) {
      var overlayEl = scrim.parentNode;
      var hashObserver = new MutationObserver(function () {
        if (scrim.parentNode) return;
        hashObserver.disconnect();
        // Replaced by a fresh openCustomer() (a refresh after an action), not dismissed: the new
        // drawer is showing this buyer, so the URL must keep naming them.
        if (scrim.dataset.replaced) return;
        if (window.location.hash.indexOf('#/customers/') === 0) window.location.hash = '#/customers';
      });
      hashObserver.observe(overlayEl, { childList: true });
    }

    try {
      var canSeeMessages = R.can('messages.read');
      // SECTION 16 — same tier as logging a call (activities.write), so
      // whoever can already see the Activity section below can see this too.
      var canScheduleMessages = R.can('activities.write');
      var results = await Promise.all([
        api('/customers/' + id),
        api('/customers/' + id + '/activities'),
        canSeeMessages ? api('/customers/' + id + '/messages') : Promise.resolve([]),
        canScheduleMessages ? api('/scheduled-messages?customer_id=' + id) : Promise.resolve([]),
        // Decision Ledger — every buyer can see their own drawer's history,
        // same tier as the Activity section right above (customers.read).
        api('/customers/' + id + '/decisions'),
      ]);
      var c = results[0];
      var activities = results[1];
      var thread = results[2];
      var scheduledMessages = results[3];
      var decisions = results[4];
      var reservations = c.re_reservations || [];

      panel.root.querySelector('.page-title').textContent = c.full_name;
      panel.root.querySelector('.drawer-head .eyebrow').textContent =
        [c.phone, c.email].filter(Boolean).join(' · ') || 'No contact details';

      var totalPlan = 0, totalPaid = 0, overdue = 0, rowsAll = 0, rowsPaid = 0;
      reservations.forEach(function (r) {
        asArray(r.re_installment_plans).forEach(function (plan) {
          totalPlan += Number(plan.total_amount || 0);
          asArray(plan.re_installment_schedule).forEach(function (s) {
            if (s.status !== 'waived') rowsAll += 1;
            if (s.status === 'paid') { totalPaid += Number(s.amount_due || 0); rowsPaid += 1; }
            if (s.status === 'overdue') overdue += Number(s.amount_due || 0);
          });
        });
      });

      // The money figures are the server's (financeFigures), the same as every page.
      var fig = c.figures;
      if (fig && fig.contracted !== null) {
        totalPlan = fig.contracted;
        totalPaid = fig.collected + fig.credit;
        overdue = fig.overdue;
      }

      // Without financial.view every amount here is null, so a share of naira
      // would read "0% settled" (audit C3-L2); the share of installments paid
      // is true and carries no figure.
      var hideMoney = R.moneyHidden();
      var pct = hideMoney
        ? (rowsAll ? Math.round((rowsPaid / rowsAll) * 100) : 0)
        : (totalPlan ? Math.round((totalPaid / totalPlan) * 100) : 0);
      var credit = c.unallocated_credit;

      panel.body.innerHTML =
        // Payment Stress: ONE category, absent for a role without
        // paymentStress.read (Documentation). The credit score and the
        // behavioural fingerprint that used to sit here as ratings of their own
        // are now inputs inside this block.
        (R.can('paymentStress.read') ? stressPanel(c) : '') +

        // FEATURE — buyer sentiment analysis. Null until this buyer has
        // sent at least one portal message or WhatsApp reply — nothing
        // renders rather than a "no signal yet" placeholder, same
        // convention the contact-timing hint just below already follows.
        (sentimentIndicator(c.latest_sentiment)) +

        // FEATURE — dynamic reminder timing. Null until at least 3 payments
        // exist (contactTimingService's own threshold) — nothing renders
        // rather than a "no pattern yet" placeholder nobody asked for.
        (optimalContactHint(c)
          ? '<p class="page-sub mb-2">Best time to reach — ' + esc(optimalContactHint(c)) + '</p>'
          : '') +

        // SECTION 7 — the badge on the Buyers row is a glance; this is the
        // reason, front and center every time someone opens this specific
        // buyer, since forgetting WHY somebody was blacklisted is how a
        // blacklist stops being trusted.
        (c.blacklisted
          ? '<div class="notice mb-2">Blacklisted' + (c.blacklist_reason ? ' — ' + esc(c.blacklist_reason) : '') + '</div>'
          : '') +

        // A credit from an overpayment that nobody has allocated yet stays
        // visible every time this drawer is opened, not just in the moment it
        // happened — otherwise it is forgotten the instant the drawer closes.
        (credit
          ? (R.may('payment.reallocate')
              ? '<div class="notice warn" id="d-credit-notice">Unallocated credit of ' + esc(naira(credit.amount)) + ' — tap to allocate</div>'
              : '<div class="notice warn">Unallocated credit of ' + esc(naira(credit.amount)) + ' — Collections or the Head of Sales can allocate it.</div>')
          : '') +

        // FEATURE — hardship request count, owner/sales_director only (the
        // server only ever includes hardship_requests for that tier — see
        // routes/customers.js).
        (c.hardship_requests
          ? '<div class="notice ' + (c.hardship_requests.pending ? 'warn' : 'info') + ' mb-2" id="d-hardship-notice">' +
              R.plural(c.hardship_requests.total, 'hardship request') +
              (c.hardship_requests.pending ? ' — ' + R.plural(c.hardship_requests.pending, 'pending') + ', tap to review' : '') +
            '</div>'
          : '') +

        '<div class="grid cols-3">' +
          stat('Contracted', nairaShort(totalPlan)) +
          stat('Paid', nairaShort(totalPaid), { tone: 'moss' }) +
          stat('Overdue', nairaShort(overdue), { tone: overdue ? 'clay' : null }) +
        '</div>' +
        (fig && !hideMoney && (fig.outstanding || fig.waived || fig.credit || fig.unallocated_credit || fig.retained)
          ? '<p class="page-sub mb-0 mt-1">' + [
              'Outstanding ' + naira(fig.outstanding),
              fig.waived ? 'waived ' + naira(fig.waived) : '',
              fig.credit ? 'credit ' + naira(fig.credit) : '',
              fig.unallocated_credit ? naira(fig.unallocated_credit) + ' unallocated credit' : '',
              fig.retained ? 'retained from cancelled ' + naira(fig.retained) : '',
            ].filter(Boolean).join(' · ') + ' · as of ' + esc(fmtDate(fig.as_of)) + '</p>'
          : '') +
        '<div class="mt-2"><div class="meter"><i data-w="' + pct + '"></i></div>' +
        '<div class="page-sub">' + (hideMoney
          ? rowsPaid + ' of ' + R.plural(rowsAll, 'installment') + ' paid · amounts are hidden for your role'
          : pct + '% of the plan settled') + '</div></div>' +

        phoneNotice(c.phone) +
        '<div class="btn-row mt-2">' +
          R.ctl('buyer.edit', '<button class="btn-quiet" id="d-edit-buyer">Edit details</button>') +
          (c.phone ? '<a class="btn-quiet" href="tel:' + esc(c.phone) + '" data-customer-id="' + esc(c.id) + '" data-customer-name="' + esc(c.full_name) + '">Call</a>' : '') +
          (R.waLink(c.phone) ? '<a class="btn-quiet" target="_blank" rel="noopener" href="' + esc(R.waLink(c.phone)) + '">WhatsApp</a>' : '') +
          // Two independent actions, not one button with a shared side effect.
          // Emailing and copying used to happen together — send_email was tied
          // to whether an email existed, so there was no way to hand a rep a
          // WhatsApp link without also silently emailing the buyer. Each button
          // below issues its OWN portal link and reports its OWN outcome.
          R.ctl('buyer.portalLink', '<button class="btn-quiet" id="d-portal-email"' +
            (c.email ? '' : ' disabled title="Add buyer email first"') + '>Email link</button>' +
            '<button class="btn-quiet" id="d-portal-copy">Copy link</button>' +
            '<button class="btn-quiet" id="d-portal-revoke">Revoke links</button>' +
            '<span class="field-hint" id="d-portal-count">' + esc(activeLinkText(c.active_portal_links)) + '</span>') +
          R.ctl('buyer.scheduleMessage', '<button class="btn-quiet" id="d-schedule-message"' + (c.phone ? '' : ' disabled title="Add buyer phone first"') + '>Schedule message</button>') +
          // SECTION 7 — owner only (permissions.js's customers.blacklist),
          // same tier as the routes themselves.
          (c.blacklisted
            ? R.ctl('buyer.blacklist', '<button class="btn-quiet" id="d-unblacklist">Unblacklist</button>')
            : R.ctl('buyer.blacklist', '<button class="btn-quiet" id="d-blacklist">Blacklist buyer</button>')) +
          // WhatsApp consent used to be an opt-out button here (AUDIT FIX NF2). It is now
          // the "WhatsApp messages" block below: consent is recorded per buyer, with how,
          // when and by whom, and withdrawn is the same state as the old opt-out.
          // A buyer who asks, by phone or in person, for their data to be erased. This only
          // opens a request for the OWNER to decide; nothing is erased by this click.
          R.ctl('buyer.erasureRequest', '<button class="btn-quiet" id="d-erasure-request">Request data erasure</button>') +
          // Audit C1-L15 — everything held about this buyer, for a data access request.
          // Owner and sales director; recorded in the activity log.
          R.ctl('buyer.exportData', '<button class="btn-quiet" id="d-export-json">Export data (JSON)</button>' +
              '<button class="btn-quiet" id="d-export-csv">Export data (CSV)</button>') +
        '</div>' +

        '<div id="d-wa-consent"></div>' +

        // Escrow (migrations/096) — filled in below once the panel is up.
        '<div id="d-escrow"></div>' +

        reservations.map(function (r) {
          var unit = r.re_units || {};
          var project = unit.re_projects || {};
          // A restructured or renewed reservation carries every plan it has
          // ever had (migrations/005's uniq_re_active_plan_per_reservation
          // allows exactly one ACTIVE one, but superseded ones stay in the
          // array forever) — Supabase gives no ordering guarantee on a nested
          // embed, so the summary above must pick the active one by status,
          // not by array position.
          var allPlans = asArray(r.re_installment_plans);
          var plan = allPlans.find(function (p) { return p.status === 'active'; }) || allPlans[0];
          var schedule = asArray(plan && plan.re_installment_schedule)
            .slice() // never sort the array the API handed us in place
            .sort(function (a, b) { return a.installment_number - b.installment_number; });

          // Paid rows collapse behind a summary line by default — a buyer
          // eighteen months into a plan has eighteen settled rows nobody needs
          // to see every time this drawer opens. Unpaid and overdue rows,
          // where the actual work is, always show.
          var openRows = schedule.filter(function (s) { return s.status !== 'paid'; });
          var paidRows = schedule.filter(function (s) { return s.status === 'paid'; });
          var paidTotal = paidRows.reduce(function (sum, s) { return sum + Number(s.amount_due || 0); }, 0);
          var rep = r.re_sales_reps;
          var repName = rep && rep.users ? (rep.users.full_name || rep.users.email) : null;

          return '<div class="drawer-section">' +
            '<div class="flex-row justify-between gap-10">' +
              '<div><b>' + esc(unit.unit_number ? 'Unit ' + unit.unit_number : 'Reservation') + '</b>' +
              '<div class="page-sub">' + esc([project.name, project.location].filter(Boolean).join(', ')) + '</div></div>' +
              badge(r.status) +
              // FEATURE — joint sales.
              (asArray(r.re_joint_sales).length ? ' <span class="badge joint-sale">Joint sale</span>' : '') +
            '</div>' +
            R.ctl('reservation.changeRep', '<div class="page-sub mt-1">Rep: ' + esc(repName || 'Unassigned') +
                  ' <button class="btn-quiet" data-change-rep="' + esc(r.id) + '" data-rep-name="' + esc(repName || '') + '">Change rep</button></div>') +
            R.ctl('reservation.jointSale', '<div class="page-sub mt-1"><button class="btn-quiet" data-joint-sale="' + esc(r.id) +
                  '" data-buyer-name="' + esc(c.full_name) + '">' +
                  (asArray(r.re_joint_sales).length ? 'Edit joint sale' : 'Set up joint sale') + '</button></div>') +
            // The statement is made of naira figures: the same two permissions
            // the route checks (the server still re-checks them).
            (plan
              ? R.ctl('reservation.statement', '<div class="page-sub mt-1"><button class="btn-quiet" data-statement="' + esc(r.id) + '" data-unit="' + esc((r.re_units && r.re_units.unit_number) || '') + '">Download statement of account</button></div>')
              : '') +
            (r.escalation_stage === 'legal'
              ? R.ctl('reservation.legalCase', '<div class="notice mt-1">Escalated to legal review. ' +
                  '<button class="btn-quiet" data-open-legal-case="' + esc(r.id) + '" data-customer-id="' + esc(c.id) +
                  '" data-name="' + esc(c.full_name) + '">Open legal case</button></div>')
              : '') +
            (r.status === 'completed'
              ? R.ctl('reservation.handover', '<div class="page-sub mt-1"><button class="btn-quiet" data-manage-handover="' + esc(r.id) +
                  '" data-buyer-name="' + esc(c.full_name) + '">Handover checklist</button></div>')
              : '') +
            (r.property_type === 'outright' && plan
              // FEATURE — outright sales. One amount, one row — the generic
              // "N installments" line and the paid-rows-collapse UI (built
              // for a buyer eighteen months into a real schedule) have
              // nothing to summarize here, so this is just the row itself.
              ? '<div class="page-sub mt-1">Outright sale · ' + naira(plan.total_amount) + '</div>' +
                '<div class="mt-1">' + schedule.map(function (row) { return scheduleRow(row, r.outright_status || null); }).join('') + '</div>' +
                outrightRecord(r, plan)
              : plan
              ? '<div class="page-sub mt-1">' + plan.number_of_installments + ' ' + esc(plan.frequency) +
                ' installments · ' + naira(plan.total_amount) + ' · from ' + esc(fmtDate(plan.start_date)) + '</div>' +
                '<div class="mt-1">' + openRows.map(scheduleRow).join('') + '</div>' +
                (paidRows.length
                  // A paid installment folds away — but a payment that needs
                  // review must not be hidden behind that fold, so the group
                  // opens by itself while any row in it is awaiting review.
                  ? (function (needReview) {
                      return '<div class="sched-paid-summary">' +
                        '<span class="page-sub">' + R.plural(paidRows.length, 'paid installment') + ' — ' + esc(naira(paidTotal)) + ' total</span>' +
                        (needReview ? '<span class="badge review-needed">' + needReview + ' need review</span>' : '') +
                        '<button class="btn-quiet" data-toggle-paid="' + esc(r.id) + '">' + (needReview ? 'Hide' : 'Show') + '</button>' +
                      '</div>' +
                      '<div class="' + (needReview ? '' : 'hidden') + '" data-paid-rows="' + esc(r.id) + '">' + paidRows.map(scheduleRow).join('') + '</div>';
                    })(paidRows.filter(function (s) {
                      return asArray(s.flagged_payments).some(function (f) { return !f.reviewed_at; });
                    }).length)
                  : '')
              : '<div class="page-sub mt-1">Outright purchase — no installment plan.</div>') +
            // SECTION 6 — plan history. Only shown once there IS a history:
            // a reservation on its first, never-restructured plan has one row
            // and nothing to compare it against. Newest first — the most
            // recent restructure is the one someone opening this just asked
            // "what changed" about.
            (allPlans.length > 1
              ? '<div class="mt-2"><button class="btn-quiet" data-toggle-plan-history="' + esc(r.id) + '">Show plan history (' + allPlans.length + ')</button></div>' +
                '<div class="hidden mt-1" data-plan-history="' + esc(r.id) + '">' +
                  allPlans.slice().sort(function (a, b) { return (b.created_at || '').localeCompare(a.created_at || ''); })
                    .map(function (p) { return planHistoryRow(p); }).join('') +
                '</div>'
              : '') +
          '</div>';
        }).join('') +

        (reservations.length ? '' : '<div class="drawer-section">' +
          R.emptyState('No reservations yet', 'This buyer has not been allocated a unit.',
            R.ctl('reservation.create', '<button class="btn primary" id="d-reserve">Create a reservation</button>')) + '</div>') +

        '<div class="drawer-section">' +
          '<div class="flex-row justify-between gap-10">' +
            '<b>Activity</b>' +
            R.ctl('buyer.logActivity', '<button class="btn-quiet" id="d-log-activity">Log activity</button>') +
          '</div>' +
          (activities.length
            ? '<div class="mt-1">' + activities.map(activityRow).join('') + '</div>'
            : '<p class="page-sub mt-1">No calls, visits or notes logged yet.</p>') +
        '</div>' +

        // Decision Ledger — shown only once there is something to show, same
        // convention as every other conditional section on this drawer.
        // Makes the learning loop visible per buyer: what Archta suggested,
        // what the team actually did, and (once known) how it turned out.
        (decisions.length
          ? '<div class="drawer-section">' +
              '<b>Decision History</b>' +
              '<div class="mt-1">' + decisions.map(decisionRow).join('') + '</div>' +
            '</div>'
          : '') +

        // SECTION 16 — shown only once there is something to show, same
        // convention as every other conditional section on this drawer.
        (canScheduleMessages && scheduledMessages.length
          ? '<div class="drawer-section"><b>Scheduled messages</b>' +
              '<div class="mt-1">' + scheduledMessages.map(scheduledMessageRow).join('') + '</div>' +
            '</div>'
          : '') +

        (canSeeMessages
          ? '<div class="drawer-section">' +
              '<b>Messages' +
              (thread.filter(function (m) { return m.sender_type === 'buyer' && !m.read_at; }).length
                ? ' <span class="badge clay">' + thread.filter(function (m) { return m.sender_type === 'buyer' && !m.read_at; }).length + ' unread</span>'
                : '') +
              '</b>' +
              '<div class="message-thread mt-1">' +
                (thread.length
                  ? thread.map(function (m) {
                      return '<div class="message-row ' + (m.sender_type === 'staff' ? 'mine' : 'theirs') + '">' +
                        '<div class="message-bubble">' + esc(m.message) + '</div>' +
                        '<div class="page-sub">' + (m.sender_type === 'staff' ? (m.users ? esc(m.users.full_name || m.users.email) : 'Staff') : esc(c.full_name)) +
                          ' · ' + esc(R.fmtDateTime(m.created_at)) + '</div>' +
                      '</div>';
                    }).join('')
                  : '<p class="page-sub">No messages yet.</p>') +
              '</div>' +
              R.ctl('buyer.sendMessage', '<div class="field mt-2"><textarea class="input" id="d-message-input" rows="2" aria-label="Reply to ' + esc(c.full_name) + '" placeholder="Reply to ' + esc(c.full_name) + '"></textarea></div>' +
              '<button class="btn-quiet" id="d-send-message">Send</button>') +
            '</div>'
          : '');
      R.applyDynamicStyles(panel.body);

      escrowSummaryFor(reservations.map(function (r) { return r.id; })).then(function (holdings) {
        var slot = R.qs('#d-escrow', panel.body);
        if (slot) slot.innerHTML = escrowSummaryHtml(holdings);
      });

      // R.onClick — same reasoning as the unit-row Reserve buttons: shows a
      // spinner and blocks a double-click while the modal's own
      // units/customers/reps pre-fetch is still in flight.
      R.onClick(panel.body, '#d-edit-buyer', function () { editBuyerModal(c); });

      R.onClick(panel.body, '#d-reserve', async function () {
        panel.close();
        await reservationModal({ customerId: c.id });
      });

      // Keeps the number beside "Revoke links" true without reloading the drawer.
      function showLinkCount(change) {
        if (c.active_portal_links == null && change > 0) return;
        c.active_portal_links = Math.max(0, (c.active_portal_links || 0) + change);
        var count = R.qs('#d-portal-count', panel.body);
        if (count) count.textContent = activeLinkText(c.active_portal_links);
      }

      // Each mints its own link (a fresh token, same underlying buyer account)
      // and reports its own result — R.onClick disables only the button it is
      // wired to, so triggering one never disables or affects the other.
      R.onClick(panel.body, '#d-portal-email', async function () {
        var result = await api.post('/customers/' + c.id + '/portal-link', { send_email: true });
        showLinkCount(1);   // a link was issued whether or not the email left
        if (result.emailed === 'sent') {
          toast('Sent to ' + c.email, 'ok');
        } else {
          // send_email:true was requested but the send did not go through
          // (Resend unconfigured, or it failed) — say so rather than claiming
          // success on an email that never left.
          toast('Could not email the link — check Settings → Notifications.', 'err');
        }
      });

      R.onClick(panel.body, '#d-portal-copy', async function (button) {
        var result = await api.post('/customers/' + c.id + '/portal-link', { send_email: false });
        await R.copyText(result.url);
        button.textContent = 'Copied ✓';
        button.classList.add('is-done');
        setTimeout(function () {
          button.textContent = 'Copy link';
          button.classList.remove('is-done');
        }, 1700);
        showLinkCount(1);
      });

      // Links are forwarded, so revoking is how a buyer's page is closed again: every link
      // issued to this buyer stops working, and nobody else's is touched.
      R.onClick(panel.body, '#d-portal-revoke', async function () {
        var n = c.active_portal_links;
        var confirmed = await R.confirm({
          title: 'Revoke portal links for ' + c.full_name + '?',
          message: (n > 0 ? R.plural(n, 'link') + ' will stop working.'
              : n === 0 ? 'No active links are on record. Any older link will still be shut off.'
              : 'Every link issued to this buyer will stop working.') +
            ' They will need a new link to see their account.',
          confirmLabel: 'Revoke links',
          danger: true,
        });
        if (!confirmed) return;
        await api.post('/customers/' + c.id + '/portal-revoke');
        showLinkCount(-Infinity);
        toast('Links revoked.', 'ok');
      });

      // SECTION 16 — scheduleMessageModal reopens the drawer on success
      // rather than patching the DOM in place, since a newly-scheduled
      // message also needs the "Scheduled messages" section itself to
      // appear (it is only rendered at all once scheduledMessages.length > 0).
      var scheduleButton = R.qs('#d-schedule-message', panel.body);
      if (scheduleButton) {
        scheduleButton.addEventListener('click', function () {
          scheduleMessageModal(c.id, c.full_name, function () { openCustomer(id); });
        });
      }

      R.onClick(panel.body, '[data-cancel-scheduled]', async function (button) {
        await api('/scheduled-messages/' + button.dataset.cancelScheduled, { method: 'DELETE' });
        toast('Scheduled message cancelled.', 'ok');
        openCustomer(id);
      });

      // SECTION 7 — blacklist. Unblacklist needs no reason (it is reversing
      // a decision already explained on the way in); blacklisting does, via
      // blacklistModal, same "require a reason" pattern as waiveModal.
      R.onClick(panel.body, '#d-blacklist', async function () {
        await blacklistModal(c.id, c.full_name);
        openCustomer(id);
      });

      R.onClick(panel.body, '#d-unblacklist', async function () {
        var confirmed = await R.confirm({
          title: 'Unblacklist ' + c.full_name + '?',
          message: 'They can be added to a new reservation again once this is lifted.',
          confirmLabel: 'Unblacklist',
        });
        if (!confirmed) return;
        await api.post('/customers/' + c.id + '/unblacklist');
        toast(c.full_name + ' unblacklisted.', 'ok');
        openCustomer(id);
      });

      function exportBuyer(format) {
        return async function () {
          try {
            await R.downloadCsv('/customers/' + c.id + '/export?format=' + format,
              'buyer-' + String(c.id).slice(0, 8) + '-' + R.todayISO() + '.' + format);
            toast('Export downloaded. It is recorded in the activity log.', 'ok');
          } catch (err) { toast(err.message, 'err'); }
        };
      }
      R.onClick(panel.body, '#d-export-json', exportBuyer('json'));
      R.onClick(panel.body, '#d-export-csv', exportBuyer('csv'));

      R.onClick(panel.body, '#d-erasure-request', async function () {
        var confirmed = await R.confirm({
          title: 'Request erasure of ' + c.full_name + '\'s data?',
          message: 'This asks the owner to review the request. Nothing is erased until the owner approves it and carries it out, ' +
            'and records the law requires us to keep (payments, receipts, letters) are not removed.',
          confirmLabel: 'Send request',
        });
        if (!confirmed) return;
        await api.post('/customers/' + c.id + '/erasure-request', {});
        toast('Erasure request sent to the owner.', 'ok');
      });

      loadWhatsAppConsent(panel.body, c, function () { openCustomer(id); });

      R.onClick(panel.body, '[data-pay]', async function (button) {
        panel.close();
        recordPaymentModal(button.dataset.pay, button.dataset.outstanding, c.full_name, c.id);
      });

      wireReviewFlags(panel.body, function () { openCustomer(id); });

      R.onClick(panel.body, '[data-waive]', async function (button) {
        await waiveModal(button.dataset.waive, button.dataset.installment, c.full_name);
        openCustomer(id); // the row has to reflect the new status immediately
      });

      R.onClick(panel.body, '[data-change-rep]', async function (button) {
        await changeRepModal(button.dataset.changeRep, button.dataset.repName);
        openCustomer(id); // the row has to reflect the new rep immediately
      });

      R.onClick(panel.body, '[data-joint-sale]', async function (button) {
        await jointSaleModal(button.dataset.jointSale, button.dataset.buyerName);
        openCustomer(id); // the badge has to reflect the new joint sale immediately
      });

      R.onClick(panel.body, '[data-statement]', async function (button) {
        // downloadCsv is a bearer-authenticated fetch -> blob -> anchor click
        // and does not care what the bytes are.
        var unitPart = String(button.dataset.unit || 'reservation').replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'reservation';
        await R.downloadCsv('/reservations/' + button.dataset.statement + '/statement', 'Statement-' + unitPart + '-' + R.todayISO() + '.pdf');
      });

      R.onClick(panel.body, '[data-open-legal-case]', async function (button) {
        await openLegalCaseModal(button.dataset.openLegalCase, button.dataset.customerId, button.dataset.name);
        openCustomer(id);
      });

      R.onClick(panel.body, '[data-manage-handover]', async function (button) {
        try {
          await manageHandoverModal(button.dataset.manageHandover, button.dataset.buyerName);
        } catch (err) {
          if (err.status === 404) {
            var wantsChecklist = await R.confirm({
              title: 'No handover checklist yet',
              message: 'Create one now for ' + button.dataset.buyerName + '?',
              confirmLabel: 'Create checklist',
            });
            if (wantsChecklist) await createHandoverChecklistModal(button.dataset.manageHandover);
          } else {
            throw err;
          }
        }
      });

      var hardshipNotice = R.qs('#d-hardship-notice', panel.body);
      if (hardshipNotice) {
        hardshipNotice.addEventListener('click', async function () {
          panel.close();
          await hardshipReviewModal(c.id, c.full_name);
          openCustomer(id);
        });
      }

      R.onClick(panel.body, '#d-log-activity', async function () {
        await logActivityModal(c.id);
        openCustomer(id);
      });

      R.onClick(panel.body, '#d-send-message', async function () {
        var input = R.qs('#d-message-input', panel.body);
        var text = (input.value || '').trim();
        if (!text) return;
        await api.post('/customers/' + c.id + '/messages', { message: text });
        openCustomer(id);
      });

      R.onClick(panel.body, '[data-delete-activity]', async function (button) {
        var confirmed = await R.confirm({
          title: 'Delete this activity note?',
          message: 'This removes it from the buyer\'s activity timeline.',
          confirmLabel: 'Delete',
          danger: true,
        });
        if (!confirmed) return;
        await api('/customers/' + c.id + '/activities/' + button.dataset.deleteActivity, { method: 'DELETE' });
        openCustomer(id);
      });

      R.qsa('[data-toggle-paid]', panel.body).forEach(function (button) {
        button.addEventListener('click', function () {
          var rows = R.qs('[data-paid-rows="' + button.dataset.togglePaid + '"]', panel.body);
          var wasHidden = rows.classList.contains('hidden');
          rows.classList.toggle('hidden');
          button.textContent = wasHidden ? 'Hide' : 'Show';
        });
      });

      // SECTION 6 — plan history, and each historical plan's own schedule,
      // collapse behind the same show/hide idiom as data-toggle-paid above
      // rather than a real tab: this drawer has no tab component at all
      // (it's one continuous scroll of drawer-section blocks), so a second
      // show/hide toggle nested inside the first is the idiom already
      // established here, not a new one.
      R.qsa('[data-toggle-plan-history]', panel.body).forEach(function (button) {
        button.addEventListener('click', function () {
          var section = R.qs('[data-plan-history="' + button.dataset.togglePlanHistory + '"]', panel.body);
          var wasHidden = section.classList.contains('hidden');
          section.classList.toggle('hidden');
          button.textContent = (wasHidden ? 'Hide' : 'Show') + ' plan history (' +
            asArray(reservations.find(function (r) { return r.id === button.dataset.togglePlanHistory; }).re_installment_plans).length + ')';
        });
      });

      R.qsa('[data-toggle-plan-schedule]', panel.body).forEach(function (button) {
        button.addEventListener('click', function () {
          var rows = R.qs('[data-plan-schedule="' + button.dataset.togglePlanSchedule + '"]', panel.body);
          var wasHidden = rows.classList.contains('hidden');
          rows.classList.toggle('hidden');
          button.textContent = wasHidden ? 'Hide schedule' : 'Show schedule';
        });
      });

      var creditNotice = R.qs('#d-credit-notice', panel.body);
      if (creditNotice) {
        creditNotice.addEventListener('click', function () {
          allocateOverpaymentModal(credit.payment_id, null, c.id, credit.amount, function (resolved) {
            if (resolved) openCustomer(id);
          });
        });
      }
    } catch (err) {
      panel.body.innerHTML = '<div class="notice">' + esc(err.message) + '</div>';
    }
  }

  /* Moves ONE reservation to a different rep, from the buyer drawer. Owner
     and Sales Director only (reservations.reassign) — the button that opens
     this is itself hidden from anyone else (see openCustomer above). */
  async function changeRepModal(reservationId, currentRepName) {
    // Settles when the dialog closes, so a caller that awaits this and then refreshes does it after the
    // change, not at the moment the dialog opens.
    var closedDone; var closedP = new Promise(function (r) { closedDone = r; });
    var raw = await api('/sales-reps');
    var reps = raw.map(function (r) {
      return { id: r.id, name: (r.users && (r.users.full_name || r.users.email)) || 'Unnamed rep' };
    });

    R.modal({
      onClose: closedDone,
      title: 'Change sales rep',
      body:
        (currentRepName ? '<p class="muted mb-2">Currently ' + esc(currentRepName) + '.</p>' : '') +
        '<div class="field"><label for="cr-target">New rep</label>' +
          '<select class="select" id="cr-target" name="sales_rep_id">' +
            '<option value="">Unassign</option>' +
            options(reps, 'id', 'name') +
          '</select></div>',
      submitLabel: 'Save',
      onSubmit: async function (form, close) {
        var v = R.values(form);
        await api.patch('/reservations/' + reservationId + '/sales-rep', { sales_rep_id: v.sales_rep_id || null });
        close();
        toast('Sales rep updated.', 'ok');
      },
    });
    return closedP;
  }

  function activityRow(a) {
    var me = RE.state.user;
    var canDelete = R.can('activities.write') && (me.role !== 'sales_rep' || a.logged_by_user_id === me.id);
    return '<div class="activity-row">' +
      '<div class="flex-row justify-between gap-10">' +
        '<span>' + badge(a.activity_type) +
          (a.outcome ? ' ' + badge(a.outcome) : '') + '</span>' +
        '<span class="page-sub nowrap">' + esc(R.fmtRelative(a.created_at)) + '</span>' +
      '</div>' +
      '<div class="mt-1">' + esc(a.notes) + '</div>' +
      '<div class="page-sub mt-1">' + esc((a.users && (a.users.full_name || a.users.email)) || 'Someone') +
        (canDelete ? R.ctl('buyer.logActivity', ' · <button class="btn-quiet" data-delete-activity="' + esc(a.id) + '">Delete</button>') : '') +
      '</div>' +
    '</div>';
  }

  // Decision Ledger — one row per recommendation-vs-decision comparison.
  // archta_recommendation/human_decision shapes vary by recommendation_type
  // (a channel choice looks nothing like a hardship review), so this reads
  // whichever `reason`/descriptive field each shape actually carries rather
  // than assuming one fixed layout.
  function describeDecision(d) {
    var rec = d.archta_recommendation || {};
    var human = d.human_decision || {};
    if (rec.reason) return rec.reason;
    if (rec.title) return rec.title;
    if (rec.channel || human.channel) {
      return 'Archta suggested ' + (rec.channel || 'a contact') + '; logged as ' + (human.channel || human.action || 'handled') + '.';
    }
    return d.was_override ? 'Team chose a different action than Archta suggested.' : "Team followed Archta's suggestion.";
  }

  function decisionRow(d) {
    return '<div class="activity-row">' +
      '<div class="flex-row justify-between gap-10">' +
        '<span>' + badge(d.recommendation_type) + ' ' + badge(d.was_override ? 'override' : 'followed') + '</span>' +
        '<span class="page-sub nowrap">' + esc(R.fmtRelative(d.created_at)) + '</span>' +
      '</div>' +
      '<div class="mt-1">' + esc(describeDecision(d)) + '</div>' +
      '<div class="page-sub mt-1">' +
        (d.outcome_type
          ? badge(d.outcome_type) + (d.days_to_outcome != null ? ' · ' + d.days_to_outcome + ' day(s)' : '')
          : 'Outcome pending') +
      '</div>' +
    '</div>';
  }

  // SECTION 16 — one row per scheduled WhatsApp message. Cancel only ever
  // shows for a still-pending one — a sent/failed/cancelled row is history,
  // same "past state, no further action" convention badge() itself already
  // carries everywhere else in this app.
  function scheduledMessageRow(m) {
    return '<div class="sched-history-row flex-row justify-between gap-10">' +
      '<div><div>' + esc(m.message) + '</div>' +
        '<div class="page-sub">' + badge(m.status) + ' · for ' + esc(R.fmtDateTime(m.scheduled_for)) + '</div></div>' +
      (m.status === 'pending'
        ? R.ctl('buyer.scheduleMessage', '<button class="btn-quiet" data-cancel-scheduled="' + esc(m.id) + '">Cancel</button>')
        : '') +
    '</div>';
  }

  // SECTION 16 — message text + a date/time picker. datetime-local rather
  // than separate date/time fields: one native control, no timezone-offset
  // arithmetic to get wrong client-side — the browser hands back a local
  // wall-clock string and `new Date(...)` on it (done server-side, in
  // scheduledMessageService.schedule) reads it in the browser's own zone.
  function scheduleMessageModal(customerId, customerName, onScheduled) {
    R.modal({
      title: 'Schedule a message — ' + customerName,
      body:
        '<div class="field"><label for="sm-message">Message</label>' +
          '<textarea class="textarea" id="sm-message" name="message" rows="4" required placeholder="Hi, just a reminder about..."></textarea></div>' +
        '<div class="field"><label for="sm-when">Send at</label>' +
          '<input class="input" id="sm-when" name="scheduled_for" type="datetime-local" required>' +
          '<p class="field-hint">Sent over WhatsApp within the hour after this time. A time inside your quiet hours ' +
            '(Settings → Notifications) waits until they end.</p></div>',
      submitLabel: 'Schedule',
      onSubmit: async function (form, close) {
        var v = R.values(form);
        if (!v.message) throw new Error('Enter a message.');
        if (!v.scheduled_for) throw new Error('Choose a date and time.');
        await api.post('/scheduled-messages', {
          customer_id: customerId,
          message: v.message,
          scheduled_for: new Date(v.scheduled_for).toISOString(),
        });
        close();
        toast('Message scheduled.', 'ok');
        onScheduled();
      },
    });
  }

  /* FEATURE — reviewing a buyer's hardship requests from the drawer's
     hardship notice. Owner/sales_director only (the notice itself only
     ever renders for that tier — see openCustomer above). */
  async function hardshipReviewModal(customerId, customerName) {
    // Settles when the dialog closes, so a caller that awaits this and then refreshes does it after the
    // change, not at the moment the dialog opens.
    var closedDone; var closedP = new Promise(function (r) { closedDone = r; });
    var requests = await api('/hardship-requests?customer_id=' + customerId);

    var panel = R.modal({
      onClose: closedDone,
      title: 'Payment pause requests — ' + customerName,
      cancelLabel: 'Close',
      body: requests.length
        ? requests.map(function (r) {
            return '<div class="drawer-section">' +
              '<div class="flex-row justify-between gap-10">' + badge(r.status) +
                '<span class="page-sub nowrap">' + esc(fmtDate(r.created_at)) + '</span></div>' +
              '<div class="mt-1">' + R.plural(r.pause_months, 'month') + ' requested</div>' +
              '<div class="page-sub mt-1">' + esc(r.reason) + '</div>' +
              (r.status === 'pending'
                ? '<div class="btn-row mt-1">' +
                    '<button class="btn-quiet" data-hardship-approve="' + esc(r.id) + '">Approve</button>' +
                    '<button class="btn-quiet" data-hardship-deny="' + esc(r.id) + '">Deny</button>' +
                  '</div>'
                : '') +
            '</div>';
          }).join('')
        : '<p class="muted">No hardship requests on file.</p>',
      onSubmit: function () {},
    });

    R.onClick(panel.root, '[data-hardship-approve]', async function (button) {
      await api.patch('/hardship-requests/' + button.dataset.hardshipApprove + '/review', { status: 'approved' });
      toast('Payment pause approved.', 'ok');
      panel.close();
    });
    R.onClick(panel.root, '[data-hardship-deny]', async function (button) {
      await api.patch('/hardship-requests/' + button.dataset.hardshipDeny + '/review', { status: 'denied' });
      toast('Request denied.', 'ok');
      panel.close();
    });
    return closedP;
  }

  var ACTIVITY_TYPES = [
    ['call', 'Call'], ['visit', 'Visit'], ['whatsapp', 'WhatsApp'], ['email', 'Email'], ['note', 'Note'], ['site_visit', 'Site visit'],
  ];
  var ACTIVITY_OUTCOMES = [
    ['', 'None'], ['interested', 'Interested'], ['not_interested', 'Not interested'],
    ['promised_payment', 'Promised payment'], ['no_answer', 'No answer'], ['follow_up_needed', 'Follow-up needed'],
  ];

  async function logActivityModal(customerId) {
    // Settles when the dialog closes, so a caller that awaits this and then refreshes does it after the
    // change, not at the moment the dialog opens.
    var closedDone; var closedP = new Promise(function (r) { closedDone = r; });
    R.modal({
      onClose: closedDone,
      title: 'Log activity',
      body:
        '<div class="field"><label for="la-type">Type</label>' +
          '<select class="select" id="la-type" name="activity_type">' +
            ACTIVITY_TYPES.map(function (t) { return '<option value="' + t[0] + '">' + t[1] + '</option>'; }).join('') +
          '</select></div>' +
        '<div class="field"><label for="la-notes">Notes</label>' +
          '<textarea class="input" id="la-notes" name="notes" rows="3" required placeholder="What happened, what was said"></textarea></div>' +
        '<div class="field"><label for="la-outcome">Outcome (optional)</label>' +
          '<select class="select" id="la-outcome" name="outcome">' +
            ACTIVITY_OUTCOMES.map(function (o) { return '<option value="' + o[0] + '">' + o[1] + '</option>'; }).join('') +
          '</select></div>',
      submitLabel: 'Log activity',
      onSubmit: async function (form, close) {
        var v = R.values(form);
        // SECTION 14 — logging a call from a site visit with no signal is
        // exactly the case this queue exists for.
        var result = await R.offlineQueue.submitOrQueue('log_activity', '/customers/' + customerId + '/activities', {
          activity_type: v.activity_type,
          notes: v.notes,
          outcome: v.outcome || null,
        });
        close();
        toast(result.queued ? 'No connection — activity saved and will sync automatically.' : 'Activity logged.', 'ok');
      },
    });
    return closedP;
  }

  // A fully paid installment keeps its Record button, visibly disabled, so
  // the row reads "nothing left to record" rather than "something is
  // missing". The button itself takes no pointer events (and is disabled,
  // so the keyboard cannot reach it either); the hover tooltip lives on the
  // wrapper, because an element with pointer-events: none never receives
  // the hover that would show its own title.
  function paidRecordButton() {
    var tip = 'This installment is already fully paid';
    return '<span class="record-paid" title="' + esc(tip) + '">' +
      '<button type="button" class="btn-quiet" disabled aria-disabled="true" tabindex="-1" aria-label="Record — ' + esc(tip) + '">Record</button>' +
    '</span>';
  }

  // What Paystack reported after a card payment (migrations/127, audit C3-M2).
  // A flag for a person: Archta never voids on it. The owner has a task saying
  // what to check. A won dispute is not a warning, so it is not in red.
  var PROVIDER_STATUS_TEXT = {
    refunded: 'Refunded at Paystack: check and void if the money left',
    partially_refunded: 'Partly refunded at Paystack: check the amount',
    disputed: 'Disputed at Paystack: respond in your Paystack dashboard',
    dispute_lost: 'Dispute lost at Paystack: money returned to the buyer',
    dispute_won: 'Dispute won at Paystack',
    dispute_resolved: 'Dispute resolved at Paystack: check the outcome',
  };
  function providerStatusHtml(status) {
    if (!status || !PROVIDER_STATUS_TEXT[status]) return '';
    return '<div class="cell-meta' + (status === 'dispute_won' ? '' : ' clay') + '">' + esc(PROVIDER_STATUS_TEXT[status]) + '</div>';
  }

  // "Needs review" — a payment carrying a review_reason (migrations/104: today,
  // a Paystack charge settled in a currency other than NGN). One badge per
  // flagged payment: tap or hover shows the reason (a real <button>, so touch
  // and keyboard work — `title` alone does nothing on a phone). An owner or
  // sales director also gets "Mark reviewed"; everyone else only sees the flag.
  // The flag is never removed: a reviewed payment reads "Reviewed" instead.
  // items: [{ id, reason, reviewed_at }]
  function reviewFlagHtml(items) {
    return asArray(items).map(function (f) {
      var done = Boolean(f.reviewed_at);
      return '<span class="review-flag">' +
        '<button type="button" class="badge ' + (done ? 'review-done' : 'review-needed') + '" data-review-toggle ' +
          'aria-expanded="false" title="' + esc(f.reason || '') + '">' + (done ? 'Reviewed' : 'Needs review') + '</button>' +
        (!done ? R.ctl('payment.review', '<button type="button" class="btn-quiet" data-review-mark="' + esc(f.id) + '">Mark reviewed</button>') : '') +
        '<span class="review-reason hidden">' + esc(f.reason || '') +
          (done ? ' Reviewed ' + esc(fmtDate(f.reviewed_at)) + '.' : '') + '</span>' +
      '</span>';
    }).join('');
  }

  // after(paymentId, result) runs once a payment has been marked reviewed.
  function wireReviewFlags(root, after) {
    R.qsa('[data-review-toggle]', root).forEach(function (button) {
      button.addEventListener('click', function () {
        var reason = R.qs('.review-reason', button.parentNode);
        if (!reason) return;
        var nowHidden = reason.classList.toggle('hidden');
        button.setAttribute('aria-expanded', nowHidden ? 'false' : 'true');
      });
    });
    R.onClick(root, '[data-review-mark]', async function (button) {
      var id = button.dataset.reviewMark;
      var result = await api.post('/payments/' + id + '/review');
      toast('Marked as reviewed.', 'ok');
      if (after) after(id, result);
    });
  }

  // Dashboard: open outright sales by status. Nothing is drawn when there are none.
  function outrightBookCard(book) {
    if (!book) return '';
    var keys = ['awaiting_payment', 'part_paid', 'past_pay_by'];
    var total = keys.reduce(function (n, k) { return n + ((book[k] && book[k].count) || 0); }, 0);
    if (!total) return '';
    return '<div class="mt-2">' + card('Outright sales awaiting payment',
      '<div class="grid cols-3 outright-card">' + keys.map(function (k) {
        var e = book[k] || { label: k, count: 0, balance: null };
        var st = { key: k, label: e.label };
        return '<div class="stat"><div class="stat-label">' + R.outrightBadge(st) + '</div>' +
          '<div class="stat-value">' + e.count + '</div>' +
          (e.balance !== null && e.balance !== undefined && e.count ? '<span class="stat-sub page-sub">' + naira(e.balance) + ' to collect</span>' : '') +
        '</div>';
      }).join('') + '</div>' +
      (book.past_pay_by && book.past_pay_by.count
        ? '<p class="page-sub mt-1">' + R.plural(book.past_pay_by.count, 'sale') + ' past the pay-by date. Each has a task for the rep and for collections; the buyer has not been messaged and the unit is still held.</p>'
        : ''),
      { flush: false }) + '</div>';
  }

  // An outright sale's record under its row: amount, pay-by date, paid, balance — and, when it was
  // sold below list, the discount and who approved it. Money fields are null without financial.view.
  function outrightRecord(r, plan) {
    var st = r.outright_status;
    if (!st) return '';
    var d = r.outright_discount;
    var line = function (label, value) { return value === null || value === undefined || value === '' ? '' : '<dt>' + esc(label) + '</dt><dd>' + value + '</dd>'; };
    return '<div class="sale-record">' +
      '<div class="flex-row justify-between gap-10"><b>Outright sale</b>' + R.outrightBadge(st) + '</div>' +
      '<dl>' +
        line('Amount to pay', st.amount_due !== null && st.amount_due !== undefined ? '<span class="mono">' + naira(st.amount_due) + '</span>' : '') +
        line('Pay by', st.pay_by ? esc(fmtDate(st.pay_by)) : '') +
        line('Paid so far', st.amount_paid !== null && st.amount_paid !== undefined ? '<span class="mono">' + naira(st.amount_paid) + '</span>' : '') +
        line('Balance', st.balance !== null && st.balance !== undefined && st.key !== 'paid' ? '<span class="mono">' + naira(st.balance) + '</span>' : '') +
      '</dl>' +
      (st.key === 'past_pay_by'
        ? '<div class="page-sub mt-1">The pay-by date has passed with a balance. Nothing has been sent to the buyer and the unit is still held — your team has a task to follow up.</div>'
        : '') +
      (d
        ? '<div class="label mt-2">Sold below list price</div><dl>' +
            line('List price', '<span class="mono">' + naira(d.list_price) + '</span>') +
            line('Agreed price', '<span class="mono">' + naira(d.agreed_price) + '</span>') +
            line('Discount', '<span class="mono">' + naira(d.discount_amount) + '</span> (' + esc(String(Number(d.discount_percent))) + '%)') +
            line('Reason', esc(d.reason_label || d.reason_code)) +
            line('Note', d.reason_text ? esc(d.reason_text) : '') +
            line('Approved by', d.approved_by_name ? esc(d.approved_by_name) : '') +
            line('Approved on', d.approved_at ? esc(fmtDate(d.approved_at)) : '') +
          '</dl>'
        : '') +
    '</div>';
  }

  // saleStatus (optional): an outright sale's status, which replaces the generic status badge and
  // the word "due" — one amount owed by a pay-by date is neither installment nor overdue.
  function scheduleRow(s, saleStatus) {
    // Waiving only ever applies to money still owed — a paid row has nothing
    // left to write off, and an already-waived one has been through this once.
    var waivable = (s.status === 'pending' || s.status === 'overdue') && R.can('payments.waive');
    // amount_paid / amount_outstanding come from GET /customers/:id, only for
    // roles that may see money (Documentation gets neither, and cannot
    // record a payment anyway). Same figures and the same rules as the
    // Payments panel's scheduleActionRow: Record pre-fills what is still
    // owed, and a fully covered installment reads as paid with a disabled Record.
    var hasAmounts = s.amount_paid != null && s.amount_due != null;
    var paid = hasAmounts ? Number(s.amount_paid) : 0;
    var fullyPaid = s.status === 'paid' || (hasAmounts && paid >= Number(s.amount_due));
    var remaining = hasAmounts
      ? (s.amount_outstanding != null ? Number(s.amount_outstanding) : Math.max(0, Number(s.amount_due) - paid))
      : s.amount_due;
    var recordable = !fullyPaid && (s.status === 'pending' || s.status === 'overdue') && R.can('payments.record');
    return '<div class="sched ' + esc(saleStatus ? 'sale-' + saleStatus.key : (fullyPaid ? 'paid' : s.status)) + '">' +
      '<span class="sched-n">' + s.installment_number + '</span>' +
      '<span class="sched-main"><span class="mono">' + naira(s.amount_due) + '</span>' +
        '<span class="page-sub">' + (saleStatus ? 'pay by' : 'due') + ' <span class="nowrap">' + esc(fmtDate(s.due_date)) + '</span>' +
          (s.paid_at ? ' · paid <span class="nowrap">' + esc(fmtDate(s.paid_at)) + '</span>' : '') + '</span>' +
        (hasAmounts && paid > 0
          ? '<span class="page-sub" data-paid-line>Paid: ' + naira(paid) + ' of ' + naira(s.amount_due) + '</span>'
          : '') +
        reviewFlagHtml(s.flagged_payments) +
      '</span>' +
      (saleStatus ? R.outrightBadge(saleStatus) : badge(fullyPaid ? 'paid' : s.status)) +
      (recordable
        ? R.ctl('payment.record', '<button class="btn-quiet" data-pay="' + esc(s.id) + '" data-outstanding="' + esc(remaining) + '">Record</button>')
        : (fullyPaid && R.can('payments.record') ? paidRecordButton() : '')) +
      (waivable
        ? R.ctl('payment.waive', '<button class="btn-quiet" data-waive="' + esc(s.id) + '" data-installment="' + esc(s.installment_number) + '">Waive</button>')
        : '') +
    '</div>';
  }

  // SECTION 6 — one row per plan in a reservation's Plan history. total_amount
  // (null for Documentation — see routes/customers.js's stripFinancials) reads
  // as "—" rather than ₦0, the same convention naira() already uses elsewhere
  // for a stripped figure. carried_amount_paid only ever appears on a
  // restructured plan (it is what made the restructure's new total the
  // BALANCE rather than the full contract value — see CLAUDE.md's
  // "Renegotiating a plan"), so it is omitted entirely on an original plan.
  function planHistoryRow(p) {
    var schedule = asArray(p.re_installment_schedule)
      .slice().sort(function (a, b) { return a.installment_number - b.installment_number; });
    return '<div class="sched-history-row">' +
      '<div class="flex-row justify-between gap-10">' +
        '<div><b>' + (p.restructured_at ? 'Restructured' : 'Original plan') + '</b>' +
          '<div class="page-sub">Created ' + esc(fmtDate(p.created_at)) + '</div></div>' +
        badge(p.status || 'active') +
      '</div>' +
      '<div class="page-sub mt-1">' + p.number_of_installments + ' ' + esc(p.frequency) +
        ' installments · ' + (p.total_amount != null ? naira(p.total_amount) : '—') +
        (p.carried_amount_paid ? ' (' + naira(p.carried_amount_paid) + ' carried forward, already paid)' : '') +
      '</div>' +
      (p.restructure_reason ? '<div class="page-sub mt-1">Reason: ' + esc(p.restructure_reason) + '</div>' : '') +
      (schedule.length
        ? '<div class="mt-1"><button class="btn-quiet" data-toggle-plan-schedule="' + esc(p.id) + '">Show schedule</button></div>' +
          '<div class="hidden mt-1" data-plan-schedule="' + esc(p.id) + '">' + schedule.map(scheduleRow).join('') + '</div>'
        : '') +
    '</div>';
  }

  /* ══ RESERVATIONS ═══════════════════════════════════════════════════════ */
  R.screens.reservations = {
    render: async function (view, params, query) {
      var status = query.status || '';
      if (query.project) projectFilter = query.project;
      var reservationQs = [];
      if (status) reservationQs.push('status=' + status);
      if (projectFilter) reservationQs.push('project_id=' + encodeURIComponent(projectFilter));
      var reservationResults = await Promise.all([
        api('/reservations' + (reservationQs.length ? '?' + reservationQs.join('&') : '')),
        api('/projects'),
      ]);
      var reservations = reservationResults[0];
      var reservationProjects = reservationResults[1];
      // reports.export, reservations.restructure and reservations.renewTenancy
      // are all DIRECTORS-only (owner + sales_director) — a sales rep has
      // none of them, but 'reservations' is still in their nav for their own
      // book, so each has to be hidden individually rather than the whole
      // screen gated at the route.

      view.innerHTML =
        head('Reservations', 'Unit, buyer, rep and payment plan.',
          R.ctl('reservation.export', '<button class="btn" id="btn-export-reservations">Export CSV</button>') +
          R.ctl('reservation.create', '<button class="btn primary" id="btn-new-res">New reservation</button>')) +

        projectFilterPills(reservationProjects) +

        '<div class="filter-row">' +
          '<a class="pill' + (status ? '' : ' is-on') + '" href="#/reservations">All</a>' +
          ['reserved', 'confirmed', 'completed', 'cancelled'].map(function (s) {
            return '<a class="pill' + (status === s ? ' is-on' : '') + '" href="#/reservations?status=' + s + '">' +
              s.charAt(0).toUpperCase() + s.slice(1) + '</a>';
          }).join('') +
        '</div>' +

        '<div class="res-table">' + card(null, table(
          [{ label: 'Buyer' }, { label: 'Unit' }, { label: 'Plan', hideMobile: true }, { label: 'Value', num: true },
            { label: 'Reserved', hideMobile: true }, { label: 'Status' }, { label: '', sort: false }],
          reservations,
          function (r) {
            var unit = r.re_units || {};
            var plan = asArray(r.re_installment_plans)[0];
            var rental = r.property_type === 'rental';
            var outright = r.property_type === 'outright';
            var sale = outright ? r.outright_status : null;
            var customer = r.re_customers;
            return '<tr>' +
              '<td class="cell-primary">' +
                (customer && customer.id
                  ? '<span class="name-link" data-open-buyer="' + esc(customer.id) + '">' + esc(customer.full_name) + '</span>'
                  : esc((customer && customer.full_name) || '—')) +
                '<div class="cell-meta">' + esc((customer && customer.phone) || '') + '</div></td>' +
              '<td>' + esc(unit.unit_number || '—') +
                '<div class="cell-meta">' + esc((unit.re_projects && unit.re_projects.name) || '') + '</div></td>' +
              '<td class="muted hide-mobile">' +
                (rental
                  ? (plan ? plan.number_of_installments + '-month lease' : 'Rental') +
                    (r.tenancy_end_date ? '<div class="cell-meta">ends ' + esc(fmtDate(r.tenancy_end_date)) + '</div>' : '')
                  : (outright
                    ? 'Outright sale' + (sale && sale.pay_by ? '<div class="cell-meta">pay by ' + esc(fmtDate(sale.pay_by)) + '</div>' : '')
                    : (plan ? plan.number_of_installments + ' installments' : 'Outright'))) +
              '</td>' +
              '<td class="num">' + naira(plan ? (rental ? plan.total_amount / plan.number_of_installments : plan.total_amount) : unit.list_price) +
                (rental && plan ? '<div class="cell-meta">/month</div>' : '') +
              '</td>' +
              '<td class="muted hide-mobile">' + esc(fmtDate(r.reserved_at)) + '</td>' +
              '<td>' + badge(r.status) + (r.escalation_stage && r.escalation_stage !== 'none' ? ' ' + badge(r.escalation_stage) : '') +
                // An outright sale carries its own status — never "overdue" — and, part paid, the balance.
                (sale && r.status !== 'cancelled' ? ' ' + R.outrightBadge(sale) +
                  (sale.key === 'part_paid' && sale.balance !== null && sale.balance !== undefined
                    ? '<div class="cell-meta">balance ' + naira(sale.balance) + '</div>' : '') : '') +
                // FEATURE — joint sales.
                (asArray(r.re_joint_sales).length ? ' <span class="badge joint-sale">Joint sale</span>' : '') +
                ' <span data-escrow-slot="' + esc(r.id) + '"></span>' +
              '</td>' +
              '<td class="right nowrap">' + rowMenu([
                rental
                  ? R.ctl('reservation.renew', '<button class="btn-quiet" data-renew="' + esc(r.id) + '" data-buyer-name="' +
                      esc((r.re_customers && r.re_customers.full_name) || '') + '">Renew tenancy</button>')
                  : asArray(r.re_installment_plans).length && !outright
                    ? R.ctl('reservation.restructure', '<button class="btn-quiet" data-restructure="' + esc(r.id) + '" data-buyer-name="' +
                      esc((r.re_customers && r.re_customers.full_name) || '') + '">Restructure</button>')
                    : '',
                // FEATURE — joint sales. DIRECTORS-tier, same as Restructure.
                R.ctl('reservation.jointSale', '<button class="btn-quiet" data-joint-sale="' + esc(r.id) + '" data-buyer-name="' +
                    esc((r.re_customers && r.re_customers.full_name) || '') + '">Joint sale</button>'),
                R.ctl('reservation.status', '<button class="btn-quiet" data-res-menu="' + esc(r.id) + '" data-status="' + esc(r.status) +
                  '" data-rental="' + (rental ? '1' : '') + '" data-buyer-name="' + esc((r.re_customers && r.re_customers.full_name) || '') + '">Change</button>'),
              ]) +
              '</td>' +
            '</tr>';
          },
          status
            ? { cards: true, sortable: true, emptyTitle: 'No ' + status + ' reservations', emptyHint: 'A reservation ties a buyer to a unit and starts their payment schedule.' }
            : {
                cards: true,
                sortable: true,
                emptyTitle: 'No reservations yet.',
                emptyHint: R.may('reservation.create') ? 'A reservation ties a buyer to a unit and starts their payment schedule.' : 'Reservations your sales team creates appear here.',
                emptyIcon: 'key',
                emptyAction: R.ctl('reservation.create', '<button class="btn primary" id="btn-empty-res">New reservation</button>'),
              }
        ), { flush: true }) + '</div>';

      // "Held in escrow" (migrations/096): one summary request for every row
      // on screen, painted into each row's slot once it answers.
      escrowSummaryFor(reservations.map(function (r) { return r.id; }).slice(0, 200)).then(function (holdings) {
        holdings.forEach(function (h) {
          var slot = R.qs('[data-escrow-slot="' + h.reservation_id + '"]', view);
          if (slot && !slot.innerHTML) {
            slot.innerHTML = '<a class="badge escrow-held" href="#/escrow/' + esc(h.id) + '">In escrow</a>';
          }
        });
      });

      R.qsa('[data-open-buyer]', view).forEach(function (node) {
        node.addEventListener('click', function () { openCustomer(node.dataset.openBuyer); });
      });

      wireProjectFilterPills(view);

      R.onClick(view, '#btn-new-res, #btn-empty-res', async function () { await reservationModal({}); });

      R.onClick(view, '#btn-export-reservations', async function () {
        await R.downloadCsv('/reports/export/schedule', 'archta-reservations.csv');
        toast('Exported. Check your downloads.', 'ok');
      });

      R.qsa('[data-res-menu]', view).forEach(function (button) {
        button.addEventListener('click', function () {
          reservationStatusModal(button.dataset.resMenu, button.dataset.status, button.dataset.buyerName, Boolean(button.dataset.rental));
        });
      });

      R.onClick(view, '[data-restructure]', async function (button) {
        await restructureModal(button.dataset.restructure, button.dataset.buyerName);
      });

      R.onClick(view, '[data-renew]', async function (button) {
        await renewTenancyModal(button.dataset.renew, button.dataset.buyerName);
      });

      R.onClick(view, '[data-joint-sale]', async function (button) {
        await jointSaleModal(button.dataset.jointSale, button.dataset.buyerName);
      });
    },
  };

  /* ══ JOINT SALE ═════════════════════════════════════════════════════════
     FEATURE — joint sales. Co-sellers on one deal, splitting commission by
     percentage. Two fixed row shapes (internal rep / external agent)
     rather than a per-row type switcher — simpler to get right, and a
     deal's co-sellers do not change type mid-edit. */
  function jointSalePartyRow(type, party) {
    party = party || {};
    var repRow = type === 'internal_rep';
    return '<div class="field-row js-party-row" data-party-type="' + type + '">' +
      (repRow
        ? '<div class="field"><label>Sales rep</label><select class="select js-party-user" data-user-id="' + esc(party.user_id || '') + '"></select></div>'
        : '<div class="field"><label>Agent name</label><input class="input js-party-name" value="' + esc(party.agent_name || '') + '" placeholder="Full name"></div>' +
          // AUDIT FIX (F12) — required: this is how the agent's commission
          // statement is actually sent (jointSaleService.notifyExternalParties
          // emails it, and only emails it); an agent saved with no email was
          // silently skipped with no statement ever reaching them.
          '<div class="field"><label>Email</label><input class="input js-party-email" type="email" required value="' + esc(party.agent_email || '') + '"></div>' +
          '<div class="field"><label>Phone</label><input class="input js-party-phone" value="' + esc(party.agent_phone || '') + '"></div>') +
      // AUDIT FIX (FE4) — the split-% field and the remove button share ONE
      // grid cell (via flex) instead of each being its own cell in the
      // fixed 2-column .field-row grid: an internal_rep row now has 2 real
      // cells (select, this combined one) and an external_agent row has 4
      // (name/email/phone, this combined one) — both divide evenly, where
      // 3 and 5 did not, which used to leave the remove button orphaned
      // alone on its own row.
      '<div class="field flex-row align-end">' +
        '<div class="field flex-1 mb-0"><label>Split %</label><input class="input js-party-pct" type="number" min="0.01" max="100" step="0.01" value="' + esc(party.commission_split_percentage || '') + '"></div>' +
        '<button type="button" class="icon-btn js-remove-party" aria-label="Remove">×</button>' +
      '</div>' +
    '</div>';
  }

  async function jointSaleModal(reservationId, buyerName) {
    // Settles when the dialog closes, so a caller that awaits this and then refreshes does it after the
    // change, not at the moment the dialog opens.
    var closedDone; var closedP = new Promise(function (r) { closedDone = r; });
    var results = await Promise.all([
      api('/sales-reps'),
      api('/reservations/' + reservationId + '/joint-sale').catch(function () { return null; }),
    ]);
    var reps = results[0], existing = results[1];

    var initialRows = (existing && existing.parties && existing.parties.length)
      ? existing.parties.map(function (p) { return jointSalePartyRow(p.party_type, p); }).join('')
      : jointSalePartyRow('internal_rep') + jointSalePartyRow('external_agent');

    var panel = R.modal({
      onClose: closedDone,
      title: 'Joint sale — ' + buyerName,
      wide: true,
      body:
        '<p class="field-hint mb-2">Co-sellers on this deal and their commission split. Splits must total 100%.</p>' +
        '<div id="js-parties">' + initialRows + '</div>' +
        '<div class="btn-row mt-1">' +
          '<button type="button" class="btn-quiet" id="js-add-rep">+ Add sales rep</button>' +
          '<button type="button" class="btn-quiet" id="js-add-agent">+ Add external agent</button>' +
        '</div>',
      submitLabel: 'Save joint sale',
      onSubmit: async function (form, close) {
        var rows = R.qsa('.js-party-row', panel.form);
        var parties = rows.map(function (row) {
          var type = row.dataset.partyType;
          var pct = Number(R.qs('.js-party-pct', row).value);
          if (type === 'internal_rep') {
            return { party_type: type, user_id: R.qs('.js-party-user', row).value, commission_split_percentage: pct };
          }
          return {
            party_type: type,
            agent_name: R.qs('.js-party-name', row).value.trim(),
            agent_email: R.qs('.js-party-email', row).value.trim() || null,
            agent_phone: R.qs('.js-party-phone', row).value.trim() || null,
            commission_split_percentage: pct,
          };
        });

        var total = parties.reduce(function (sum, p) { return sum + (p.commission_split_percentage || 0); }, 0);
        if (Math.abs(total - 100) > 0.05) {
          throw new Error('Splits must total 100% — these total ' + Math.round(total * 100) / 100 + '%.');
        }

        await api.post('/reservations/' + reservationId + '/joint-sale', { parties: parties });
        close();
        toast('Joint sale saved.', 'ok');
        R.reload();
      },
    });

    // Rep dropdowns are populated after the modal exists (so the select
    // element is already in the DOM to select against), same reasoning
    // the reservation form's own "New reservation" rep field is built
    // from a pre-fetched list rather than an inline fetch per row.
    function populateRepSelect(select) {
      var chosen = select.dataset.userId;
      select.innerHTML = '<option value="">Choose a rep</option>' + reps.map(function (rep) {
        var userId = rep.users && rep.users.id || rep.user_id || '';
        var name = (rep.users && (rep.users.full_name || rep.users.email)) || 'Rep';
        return '<option value="' + esc(userId) + '"' + (userId === chosen ? ' selected' : '') + '>' + esc(name) + '</option>';
      }).join('');
    }
    R.qsa('.js-party-user', panel.form).forEach(populateRepSelect);

    function addRow(type) {
      var container = R.el('js-parties');
      container.insertAdjacentHTML('beforeend', jointSalePartyRow(type));
      var added = container.lastElementChild;
      var select = R.qs('.js-party-user', added);
      if (select) populateRepSelect(select);
      wireRemove(added);
    }
    function wireRemove(row) {
      R.qs('.js-remove-party', row).addEventListener('click', function () { row.remove(); });
    }
    R.qsa('.js-party-row', panel.form).forEach(wireRemove);

    R.el('js-add-rep').addEventListener('click', function () { addRow('internal_rep'); });
    R.el('js-add-agent').addEventListener('click', function () { addRow('external_agent'); });
    return closedP;
  }

  /* ══ CAMPAIGNS ══════════════════════════════════════════════════════════
     FEATURE — email/SMS/WhatsApp campaign tracking. Reading the list is
     campaigns.read (owner + director); creating and sending is owner-only
     (campaigns.write/campaigns.send) — see permissions.js's own comment. */
  var CAMPAIGN_AUDIENCES = [
    ['all', 'All buyers'], ['overdue', 'Overdue buyers only'],
    ['project', 'Buyers in a specific project'], ['payment_stress', 'Buyers by payment stress…'],
  ];
  var CAMPAIGN_STRESS_FLOORS = [
    ['watch', 'Watch, Elevated or Critical'], ['elevated', 'Elevated or Critical'], ['critical', 'Critical only'],
  ];

  function campaignAudienceLabel(filter) {
    filter = filter || {};
    var found = CAMPAIGN_AUDIENCES.find(function (a) { return a[0] === (filter.audience || 'all'); });
    var label = found ? found[1] : 'All buyers';
    if (filter.audience === 'payment_stress') {
      var floor = CAMPAIGN_STRESS_FLOORS.find(function (f) { return f[0] === filter.payment_stress_min; });
      label = 'Payment stress: ' + (floor ? floor[1] : 'unknown');
    }
    // The credit-score audience was retired. A campaign saved with it keeps its
    // record, but cannot be sent: the server refuses it with an explanation.
    if (filter.audience === 'credit_below') label = 'Retired audience (credit score) — cannot be sent';
    return label;
  }

  R.screens.campaigns = {
    render: async function (view) {
      var canWrite = R.can('campaigns.write');
      var canSend = R.can('campaigns.send');
      var list = await api('/campaigns');

      view.innerHTML =
        head('Campaigns', 'Bulk email, SMS and WhatsApp sends to a chosen slice of your buyer list.',
          R.ctl('campaign.write', '<button class="btn primary" id="btn-new-campaign">New campaign</button>')) +
        card(null, table(
          [{ label: 'Name' }, { label: 'Type' }, { label: 'Audience', hideMobile: true }, { label: 'Status' },
            { label: 'Sent', num: true, hideMobile: true },
            // AUDIT FIX (D2) — shown separately from Failed: a skip (no
            // email/phone on file, opted out) is not a delivery problem,
            // and folding it into "Failed" made a buyer list with a lot of
            // missing contact info read as a send that went badly wrong.
            { label: 'Skipped', num: true, hideMobile: true },
            { label: 'Failed', num: true, hideMobile: true }, { label: '', sort: false }],
          list,
          function (c) {
            return '<tr>' +
              '<td class="cell-primary">' + esc(c.name) + '</td>' +
              '<td class="muted">' + esc(c.type) + '</td>' +
              '<td class="muted hide-mobile">' + esc(campaignAudienceLabel(c.target_filter)) + '</td>' +
              '<td>' + badge(c.status) + '</td>' +
              '<td class="num hide-mobile">' + c.sent_count + '</td>' +
              '<td class="num hide-mobile muted">' + (c.skipped_count || 0) + '</td>' +
              '<td class="num hide-mobile ' + (c.failed_count ? 'clay' : 'muted') + '">' + c.failed_count + '</td>' +
              '<td class="right">' +
                (c.status !== 'sent'
                  ? R.ctl('campaign.send', '<button class="btn-quiet" data-send-campaign="' + esc(c.id) + '" data-name="' + esc(c.name) + '">Send</button>')
                  : '') +
                (c.sent_count || c.failed_count || c.skipped_count
                  ? '<button class="btn-quiet" data-campaign-results="' + esc(c.id) + '">Results</button>'
                  : '') +
              '</td>' +
            '</tr>';
          },
          {
            sortable: true,
            cards: true,
            emptyTitle: 'No campaigns yet',
            emptyHint: 'Reach a slice of your buyer list — overdue, a project, or everyone — in one send.',
            emptyAction: R.ctl('campaign.write', '<button class="btn primary" id="btn-empty-campaign">New campaign</button>') || null,
          }
        ), { flush: true });

      // AUDIT FIX (FE2) — R.onClick disables the button (and shows
      // is-working) for the whole duration of the handler, re-enabling only
      // in a finally — the raw addEventListener this replaced had no such
      // guard, so an impatient double-click (or a retry after a slow
      // network — this product is built around unreliable Nigerian
      // connections) could fire the send request twice before the first
      // one's response ever came back.
      var byId = {};
      list.forEach(function (c) { byId[c.id] = c; });
      R.onClick(view, '[data-campaign-results]', function (node) { return campaignResultsModal(byId[node.dataset.campaignResults]); });

      R.onClick(view, '[data-send-campaign]', async function (node) {
        var confirmed = await reviewCampaign(byId[node.dataset.sendCampaign]);
        if (!confirmed) return;
        var result = await api.post('/campaigns/' + node.dataset.sendCampaign + '/send', {});
        toast('Sent to ' + result.sent_count + ' buyers' + (result.failed_count ? ', ' + result.failed_count + ' failed' : '') + '.', 'ok');
        R.reload();
      });

      R.qsa('#btn-new-campaign, #btn-empty-campaign', view).forEach(function (b) {
        b.addEventListener('click', newCampaignModal);
      });
    },
  };

  // Read before sending: the channel, who gets it and how many today, the words, and who is left
  // out. Resolves true only on the send button.
  async function reviewCampaign(c) {
    var audience = null;
    try {
      audience = await api.post('/campaigns/preview-audience', { target_filter: c.target_filter || {} });
    } catch (err) {
      // A role that may send but not preview still reviews the rest; the server checks on send.
      if (err.status !== 403) throw err;
    }
    var channel = { email: 'Email', sms: 'SMS', whatsapp: 'WhatsApp' }[c.type] || c.type;
    var left = c.type === 'whatsapp'
      ? 'Only buyers whose WhatsApp consent is recorded receive it. Anyone who has opted out, or has no usable number, is skipped.'
      : 'Buyers who have opted out, or have no ' + (c.type === 'sms' ? 'usable phone number' : 'email address') + ' on file, are skipped.';
    var names = audience && audience.sample.length
      ? audience.sample.slice(0, 8).map(function (s) { return s.full_name; }).join(', ') + (audience.count > 8 ? ' and ' + (audience.count - 8) + ' more' : '')
      : '';
    var row = function (label, html) { return '<div><dt>' + esc(label) + '</dt><dd>' + html + '</dd></div>'; };

    return new Promise(function (resolve) {
      R.modal({
        // Escape, the backdrop and Cancel all end here; a send has already resolved true.
        onClose: function () { resolve(false); },
        title: 'Review before sending',
        wide: true,
        body:
          '<dl class="review-list">' +
            row('Campaign', esc(c.name)) +
            row('Channel', esc(channel)) +
            row('Audience', esc(campaignAudienceLabel(c.target_filter))) +
            (audience ? row('Buyers now', esc(R.plural(audience.count, 'buyer')) + (names ? '<div class="page-sub">' + esc(names) + '</div>' : '')) : '') +
            row('Message', '<div class="review-message">' + esc(c.message_body) + '</div>') +
          '</dl>' +
          '<p class="page-sub">' + esc(left) + '</p>' +
          (audience && audience.over_limit
            ? '<div class="notice info mb-2">That is more than ' + audience.max_recipients + ', the most one campaign can reach.</div>' : '') +
          '<p class="muted mb-0">Sending cannot be undone.</p>',
        submitLabel: audience ? 'Send to ' + R.plural(audience.count, 'buyer') : 'Send now',
        onSubmit: function (form, close) { resolve(true); close(); },
      });
    });
  }

  async function campaignResultsModal(c) {
    var result = await api('/campaigns/' + c.id + '/deliveries');
    R.modal({
      title: 'Results: ' + c.name,
      wide: true,
      body:
        '<p class="page-sub">' + result.campaign.sent_count + ' sent · ' + (result.campaign.skipped_count || 0) + ' skipped · ' + result.campaign.failed_count + ' failed' +
          (result.total > result.deliveries.length ? '. Showing the latest ' + result.deliveries.length + ' of ' + result.total + '.' : '') + '</p>' +
        table([{ label: 'Buyer' }, { label: 'Result' }, { label: 'When', hideMobile: true }, { label: 'Reason' }],
          result.deliveries,
          function (d) {
            return '<tr>' +
              '<td class="cell-primary">' + esc((d.re_customers && d.re_customers.full_name) || '—') + '</td>' +
              '<td>' + badge(d.status) + '</td>' +
              '<td class="muted hide-mobile">' + esc(d.sent_at ? R.fmtDateTime(d.sent_at) : '—') + '</td>' +
              '<td class="muted">' + esc(d.error_message || '—') + '</td>' +
            '</tr>';
          },
          { sortable: true, emptyTitle: 'Nothing was recorded for this campaign.' }),
    });
  }

  async function newCampaignModal() {
    var projects = await api('/projects');
    // #19: SMS only with the workspace's own Termii key; one campaign reaches at most
    // max_recipients buyers. The server refuses both anyway; this says so up front.
    var channels = await api('/campaigns/channels');
    var smsReady = channels.sms && channels.sms.available;
    var panel = R.modal({
      title: 'New campaign',
      wide: true,
      body:
        '<div class="field"><label for="cmp-name">Name</label>' +
          '<input class="input" id="cmp-name" name="name" required placeholder="March overdue reminder"></div>' +
        '<div class="field"><label for="cmp-type">Channel</label>' +
          '<select class="select" id="cmp-type" name="type">' +
            '<option value="email">Email</option>' +
            '<option value="sms"' + (smsReady ? '' : ' disabled') + '>' + (smsReady ? 'SMS' : 'SMS (needs your Termii key)') + '</option>' +
            '<option value="whatsapp">WhatsApp</option>' +
          '</select>' +
          (smsReady ? '' : '<p class="field-hint">' + esc((channels.sms && channels.sms.reason) || 'Add your Termii key in Settings to send SMS') + ' (Settings → Notifications → SMS).</p>') +
          '</div>' +
        '<div class="field"><label for="cmp-audience">Audience</label>' +
          '<select class="select" id="cmp-audience" name="audience">' +
            CAMPAIGN_AUDIENCES.map(function (a) { return '<option value="' + a[0] + '">' + a[1] + '</option>'; }).join('') +
          '</select></div>' +
        '<div class="field-row" id="cmp-project-row" hidden>' +
          '<div class="field"><label for="cmp-project">Project</label>' +
            '<select class="select" id="cmp-project" name="project_id">' +
              projects.map(function (p) { return '<option value="' + esc(p.id) + '">' + esc(p.name) + '</option>'; }).join('') +
            '</select></div>' +
        '</div>' +
        '<div class="field-row" id="cmp-stress-row" hidden>' +
          '<div class="field"><label for="cmp-stress">Payment stress</label>' +
            '<select class="select" id="cmp-stress" name="payment_stress_min">' +
              CAMPAIGN_STRESS_FLOORS.map(function (f) { return '<option value="' + f[0] + '"' + (f[0] === 'elevated' ? ' selected' : '') + '>' + f[1] + '</option>'; }).join('') +
            '</select>' +
            '<p class="field-hint">Buyers with an open balance whose current category is at or above this. Buyers not yet assessed are not included.</p></div>' +
        '</div>' +
        '<div class="field"><label for="cmp-body">Message</label>' +
          '<textarea class="textarea" id="cmp-body" name="message_body" rows="4" required></textarea></div>' +
        '<button type="button" class="btn-quiet mb-2" id="cmp-preview">Preview recipients</button>' +
        '<p class="field-hint" id="cmp-preview-result"></p>',
      submitLabel: 'Save campaign',
      onSubmit: async function (form, close) {
        var v = R.values(form);
        if (!v.name || !v.message_body) throw new Error('Give the campaign a name and a message.');
        await api.post('/campaigns', {
          name: v.name, type: v.type, message_body: v.message_body,
          target_filter: buildTargetFilter(v),
        });
        close();
        toast('Campaign saved as a draft.', 'ok');
        R.reload();
      },
    });

    function buildTargetFilter(v) {
      if (v.audience === 'project') return { audience: 'project', project_id: v.project_id };
      if (v.audience === 'payment_stress') return { audience: 'payment_stress', payment_stress_min: v.payment_stress_min };
      return { audience: v.audience };
    }

    R.qs('#cmp-audience', panel.form).addEventListener('change', function (e) {
      R.el('cmp-project-row').hidden = e.target.value !== 'project';
      R.el('cmp-stress-row').hidden = e.target.value !== 'payment_stress';
    });

    R.qs('#cmp-preview', panel.form).addEventListener('click', async function (button) {
      button.disabled = true;
      try {
        var v = R.values(panel.form);
        var result = await api.post('/campaigns/preview-audience', { target_filter: buildTargetFilter(v) });
        R.el('cmp-preview-result').textContent = R.plural(result.count, 'buyer') + ' would receive this' +
          (result.sample.length ? ' — e.g. ' + result.sample.slice(0, 3).map(function (s) { return s.full_name; }).join(', ') : '') +
          (result.over_limit
            ? '. That is more than ' + result.max_recipients + ', the most one campaign can reach: narrow the audience (a project, or payment stress) and send it in parts.'
            : '');
      } catch (err) {
        toast(err.message, 'err');
      } finally {
        button.disabled = false;
      }
    });
  }

  /* ══ HANDOVER CHECKLIST ══════════════════════════════════════════════════
     SECTION 11. Owner/sales_director only (handover.manage). Created once,
     manually — see reservationStatusModal above for the prompt this answers,
     and manageHandoverModal (buyer drawer) for reviewing snagging items
     reported afterward. */
  async function createHandoverChecklistModal(reservationId) {
    R.modal({
      title: 'Create handover checklist',
      body:
        '<div class="field"><label for="ho-date">Handover date</label>' +
          '<input class="input" id="ho-date" name="handover_date" type="date" value="' + esc(R.todayISO()) + '"></div>' +
        '<div class="field"><label><input type="checkbox" id="ho-keys" name="keys_handed"> Keys handed over</label></div>' +
        '<div class="field-row">' +
          '<div class="field"><label for="ho-electricity">Electricity meter reading</label>' +
            '<input class="input" id="ho-electricity" name="electricity"></div>' +
          '<div class="field"><label for="ho-water">Water meter reading</label>' +
            '<input class="input" id="ho-water" name="water"></div>' +
        '</div>' +
        '<div class="field"><label for="ho-docs">Documents provided (comma separated)</label>' +
          '<input class="input" id="ho-docs" name="documents_provided" placeholder="Warranty booklet, User manual"></div>',
      submitLabel: 'Create checklist',
      onSubmit: async function (form, close) {
        var v = R.values(form);
        await api.post('/reservations/' + reservationId + '/handover', {
          handover_date: v.handover_date || null,
          keys_handed: v.keys_handed,
          meter_readings: { electricity: v.electricity || null, water: v.water || null },
          documents_provided: (v.documents_provided || '').split(',').map(function (s) { return s.trim(); }).filter(Boolean),
        });
        close();
        toast('Handover checklist created.', 'ok');
      },
    });
  }

  // SECTION 11 — reviewing snagging items reported against a completed
  // reservation's checklist, and acting on each (acknowledge / mark fixed /
  // dispute), from the buyer drawer.
  async function manageHandoverModal(reservationId, buyerName) {
    var checklist = await api('/reservations/' + reservationId + '/handover');
    var items = checklist.snagging_items || [];

    var panel = R.modal({
      title: 'Handover — ' + buyerName,
      wide: true,
      cancelLabel: 'Close',
      body:
        '<div class="grid cols-3 mb-2">' +
          stat('Status', checklist.status.replace(/_/g, ' ')) +
          stat('Keys handed', checklist.keys_handed ? 'Yes' : 'No') +
          stat('Snagging items', String(items.length)) +
        '</div>' +
        // created_by is null only for a checklist the buyer's own snag report
        // opened. Until someone takes it over it can produce no certificate, no
        // sign-off and no satisfaction survey (handoverService).
        (!checklist.created_by
          ? '<div class="notice warn compact mb-2">' +
              'This checklist was opened automatically when the buyer reported a defect — no handover was recorded by your team. ' +
              'Fixing every item will <strong>not</strong> issue a Handover Certificate or send the satisfaction survey until you take it over.' +
              '<div class="btn-row mt-1"><button class="btn-quiet" data-handover-adopt="' + esc(checklist.id) + '">Take over this checklist</button></div>' +
            '</div>'
          : '') +
        (items.length
          ? items.map(function (s) {
              return '<div class="drawer-section">' +
                '<div class="flex-row justify-between gap-10">' + badge(s.status) +
                  '<span class="page-sub nowrap">' + esc(fmtDate(s.created_at)) + '</span></div>' +
                '<div class="mt-1">' + esc(s.description) + '</div>' +
                (s.photo_url ? '<a href="' + esc(s.photo_url) + '" target="_blank" rel="noopener" class="btn-quiet mt-1">View photo</a>' : '') +
                (s.developer_response ? '<div class="page-sub mt-1">Response: ' + esc(s.developer_response) + '</div>' : '') +
                (s.status !== 'fixed'
                  ? '<div class="btn-row mt-1">' +
                      '<button class="btn-quiet" data-snag-ack="' + esc(s.id) + '">Acknowledge</button>' +
                      '<button class="btn-quiet" data-snag-fix="' + esc(s.id) + '">Mark fixed</button>' +
                    '</div>'
                  : '') +
              '</div>';
            }).join('')
          : '<p class="muted">No snagging items reported yet.</p>'),
      onSubmit: function () {},
    });

    R.onClick(panel.root, '[data-handover-adopt]', async function (button) {
      await api.patch('/handover/' + button.dataset.handoverAdopt, { adopt: true });
      toast('You now own this handover checklist.', 'ok');
      panel.close();
      manageHandoverModal(reservationId, buyerName);
    });
    R.onClick(panel.root, '[data-snag-ack]', async function (button) {
      await api.patch('/handover/snag/' + button.dataset.snagAck, { status: 'acknowledged' });
      toast('Snagging item acknowledged.', 'ok');
      panel.close();
      manageHandoverModal(reservationId, buyerName);
    });
    R.onClick(panel.root, '[data-snag-fix]', async function (button) {
      await api.patch('/handover/snag/' + button.dataset.snagFix, { status: 'fixed' });
      toast('Snagging item marked fixed.', 'ok');
      panel.close();
      manageHandoverModal(reservationId, buyerName);
    });
  }

  /* ══ RENEW A TENANCY ═════════════════════════════════════════════════════
     The rental equivalent of restructuring. 60 days before a lease ends the
     morning sweep files a task asking whether to renew or end it
     (src/services/rentalService.js) — this is the "renew" side of that
     decision. The old plan, its schedule and its payments are left exactly as
     they were; a new plan is created for the new period, and the tenancy end
     date moves forward to match. */
  async function renewTenancyModal(reservationId, tenantName) {
    var state = await api('/reservations/' + reservationId + '/renew-tenancy');

    var panel = R.modal({
      title: 'Renew ' + (tenantName ? tenantName + '’s' : 'this') + ' tenancy',
      wide: true,
      body:
        '<div class="grid cols-2 mb-2">' +
          stat('Current monthly rent', state.current_monthly_rent ? naira(state.current_monthly_rent) : '—') +
          stat('Current tenancy ends', fmtDate(state.current_tenancy_end_date), { tone: 'clay' }) +
        '</div>' +

        '<div class="notice info compact">' +
          'The current plan and its payment history are kept exactly as they are. A new rent schedule is ' +
          'created for the renewal period, and the tenancy end date moves forward to match.' +
        '</div>' +

        '<div class="field-row">' +
          '<div class="field"><label for="rn-rent">Monthly rent</label>' +
            '<div class="input-money"><input class="input" id="rn-rent" name="monthly_rent" type="text" inputmode="decimal" autocomplete="off" spellcheck="false" data-money value="' +
              (state.current_monthly_rent || '') + '"></div></div>' +
          '<div class="field"><label for="rn-duration">Renewal duration (months)</label>' +
            '<input class="input" id="rn-duration" name="duration_months" type="number" min="1" max="120" value="12"></div>' +
        '</div>' +
        '<div class="field"><label for="rn-start">Renewal start date</label>' +
          '<input class="input" id="rn-start" name="start_date" type="date" value="' +
            (state.current_tenancy_end_date || R.todayISO()) + '">' +
          '<p class="field-hint">Defaults to the day the current tenancy ends, so the tenant\'s paid-for period is never shortened.</p></div>' +

        '<div class="field"><label for="rn-reason">Note (optional)</label>' +
          '<input class="input" id="rn-reason" name="reason" placeholder="Renewed at the same rate"></div>' +

        '<p class="field-hint" id="rn-preview"></p>',
      submitLabel: 'Renew the tenancy',
      onSubmit: async function (form, close) {
        var v = R.values(form);
        var renewalRent = window.AmountRule.parse(v.monthly_rent, { blank: 'Set the monthly rent and the renewal duration.' });
        if (!v.duration_months) {
          throw new Error('Set the monthly rent and the renewal duration.');
        }
        var result = await api.post('/reservations/' + reservationId + '/renew-tenancy', {
          monthly_rent: renewalRent,
          duration_months: v.duration_months,
          start_date: v.start_date || null,
          reason: v.reason || null,
        });
        close();
        toast('Tenancy renewed — new end date ' + fmtDate(result.new_tenancy_end_date) + '.', 'ok');
        R.reload();
      },
    });

    var updateRenewalPreview = function () {
      var v = R.values(panel.form);
      var months = Number(v.duration_months);
      var rentNow = moneyOrNull(v.monthly_rent);
      if (rentNow && months > 0 && v.start_date) {
        var endDate = addMonthsClamped(v.start_date, months);
        R.el('rn-preview').textContent = months + ' × ' + naira(rentNow) +
          ' per month, from ' + fmtDate(v.start_date) + ' — new tenancy end date ' + fmtDate(endDate);
      } else {
        R.el('rn-preview').textContent = '';
      }
    };

    ['rn-rent', 'rn-duration', 'rn-start'].forEach(function (id) {
      R.el(id).addEventListener('input', updateRenewalPreview);
      R.el(id).addEventListener('change', updateRenewalPreview);
    });
    updateRenewalPreview();
  }

  /* ══ RESTRUCTURE A PAYMENT PLAN ═════════════════════════════════════════
     The alternative to cancelling. A buyer three installments down agrees new
     terms; the money they have already paid carries forward and their receipts
     still refer to the schedule they were issued against.

     The preview is fetched from the server, using the same function that will
     build the real schedule — so what the rep reads to the buyer on the phone
     is exactly what gets written. */
  async function restructureModal(reservationId, buyerName) {
    var state = await api('/reservations/' + reservationId + '/restructure');

    var panel = R.modal({
      title: 'Restructure ' + (buyerName ? buyerName + '’s' : 'this') + ' payment plan',
      wide: true,
      body:
        '<div class="grid cols-3 mb-2">' +
          stat('Contract value', naira(state.contract_value)) +
          stat('Already paid', naira(state.total_paid), { tone: 'moss' }) +
          stat('To reschedule', naira(state.remaining), { tone: 'gold' }) +
        '</div>' +

        '<p class="field-hint mb-2">' +
          'Current terms: ' + state.current.number_of_installments + ' ' + esc(state.current.frequency) +
          ' installments from ' + esc(fmtDate(state.current.start_date)) + '. ' +
          state.paid_rows + ' paid, ' + state.unpaid_rows + ' unpaid.' +
          (state.waived ? ' ' + naira(state.waived) + ' was waived and is not rescheduled.' : '') +
        '</p>' +

        '<div class="notice info compact">' +
          'The old plan is kept and marked superseded. Paid installments and their receipts are untouched; ' +
          'the ' + state.unpaid_rows + ' unpaid one(s) are waived and replaced by the schedule below.' +
        '</div>' +

        '<div class="field-row three">' +
          '<div class="field"><label for="rs-count">New installments</label>' +
            '<input class="input" id="rs-count" name="number_of_installments" type="number" min="1" max="120" value="12"></div>' +
          '<div class="field"><label for="rs-freq">Frequency</label>' +
            '<select class="select" id="rs-freq" name="frequency">' +
              '<option value="monthly">Monthly</option><option value="quarterly">Quarterly</option>' +
            '</select></div>' +
          '<div class="field"><label for="rs-start">First payment due</label>' +
            '<input class="input" id="rs-start" name="start_date" type="date" value="' + R.todayISO() + '"></div>' +
        '</div>' +

        '<div class="field"><label for="rs-reason">Why?</label>' +
          '<input class="input" id="rs-reason" name="reason" placeholder="Buyer requested a 3-month moratorium">' +
          '<p class="field-hint">Recorded in the activity log. A renegotiated schedule is a change to the terms of a sale, and this is the note that explains it later.</p></div>' +

        '<div id="rs-preview"></div>',
      submitLabel: 'Restructure the plan',
      onSubmit: async function (form, close) {
        var v = R.values(form);
        if (!v.number_of_installments || !v.start_date) {
          throw new Error('Set the number of installments and the first due date.');
        }
        var result = await api.post('/reservations/' + reservationId + '/restructure', {
          number_of_installments: v.number_of_installments,
          frequency: v.frequency,
          start_date: v.start_date,
          reason: v.reason || null,
        });
        close();
        toast('Plan restructured — ' + naira(result.carried_amount_paid) + ' carried forward, '
          + result.schedule.length + ' new installments.', 'ok');
        R.reload();
      },
    });

    // Live preview of the actual dates and amounts, debounced so typing "18"
    // is one request rather than two.
    var timer = null;
    var refresh = function () {
      clearTimeout(timer);
      timer = setTimeout(async function () {
        var v = R.values(panel.form);
        if (!v.number_of_installments || !v.start_date) return;
        try {
          var proposed = await api('/reservations/' + reservationId + '/restructure'
            + '?number_of_installments=' + encodeURIComponent(v.number_of_installments)
            + '&frequency=' + encodeURIComponent(v.frequency)
            + '&start_date=' + encodeURIComponent(v.start_date));

          var target = R.el('rs-preview');
          if (proposed.proposed_error) {
            target.innerHTML = '<div class="notice mt-1">' + esc(proposed.proposed_error) + '</div>';
            return;
          }
          var rows = proposed.proposed || [];
          target.innerHTML = rows.length
            ? '<div class="label mt-2">New schedule</div><div>' + rows.map(function (row) {
                return '<div class="sched"><span class="sched-n">' + row.installment_number + '</span>' +
                  '<span class="sched-main"><span class="mono">' + naira(row.amount_due) + '</span>' +
                  '<span class="page-sub">due <span class="nowrap">' + esc(fmtDate(row.due_date)) + '</span></span></span></div>';
              }).join('') + '</div>'
            : '';
        } catch (err) {
          R.el('rs-preview').innerHTML = '<div class="notice mt-1">' + esc(err.message) + '</div>';
        }
      }, 280);
    };

    ['rs-count', 'rs-freq', 'rs-start'].forEach(function (id) {
      R.el(id).addEventListener('input', refresh);
      R.el(id).addEventListener('change', refresh);
    });
    refresh();
  }

  // The modal has to load units, buyers and reps before it can draw itself,
  // so it is async. Every call site now goes through R.onClick, which
  // awaits it directly — spinner on the triggering button, and errors
  // (including "no available units" / "add a buyer first" below) toasted
  // automatically instead of each site needing its own .catch().
  // ── #20 (audit C2-M3) — the buyer picker ─────────────────────────────────
  // A placeholder first (nothing is chosen for the person), a name with its phone so two
  // buyers of one name can be told apart, and the selected buyer kept in the list whatever
  // the search shows.
  var BUYER_PICKER_FIRST_PAGE = 200;
  var BUYER_PICKER_SEARCH_LIMIT = 50;

  function buyerPickerOptions(list, selected) {
    var chosen = selected ? String(selected) : '';
    return '<option value=""' + (chosen ? '' : ' selected') + '>Choose a buyer…</option>' +
      list.map(function (c) {
        return '<option value="' + esc(c.id) + '"' + (String(c.id) === chosen ? ' selected' : '') + '>' +
          esc(c.full_name || 'Unnamed buyer') + (c.phone ? ' — ' + esc(c.phone) : '') + '</option>';
      }).join('');
  }

  function wireBuyerPickerSearch(firstPage, initialHint) {
    var search = R.el('r-customer-search');
    var select = R.el('r-customer');
    var hint = R.el('r-customer-hint');
    if (!search || !select) return;
    var known = {};
    var remember = function (list) { list.forEach(function (c) { known[String(c.id)] = c; }); };
    remember(firstPage);
    var timer = null;
    var seq = 0;
    var redraw = function (list, text) {
      var current = select.value;
      var shown = list;
      if (current && !list.some(function (c) { return String(c.id) === current; }) && known[current]) shown = [known[current]].concat(list);
      select.innerHTML = buyerPickerOptions(shown, current);
      hint.textContent = text;
      // One match and nothing chosen yet: choose it, and tell the form it changed.
      if (!current && list.length === 1) {
        select.value = String(list[0].id);
        select.dispatchEvent(new Event('change', { bubbles: true }));
      }
    };
    // Enter in the search box searches; it must not submit the reservation.
    search.addEventListener('keydown', function (e) { if (e.key === 'Enter') e.preventDefault(); });
    search.addEventListener('input', function () {
      clearTimeout(timer);
      var term = search.value.trim();
      if (term.length < 2) { seq += 1; redraw(firstPage, initialHint); return; }
      timer = setTimeout(async function () {
        var mine = ++seq;
        hint.textContent = 'Searching…';
        try {
          // Audit C3-M4: the slim list (id, name, phone… — all the picker shows), not every column.
          var found = (await api('/customers?view=list&per_page=' + BUYER_PICKER_SEARCH_LIMIT + '&search=' + encodeURIComponent(term))).rows;
          if (mine !== seq) return; // a newer search is on its way
          remember(found);
          redraw(found, !found.length
            ? 'No buyer matches "' + term + '".'
            : found.length >= BUYER_PICKER_SEARCH_LIMIT
              ? 'The first ' + BUYER_PICKER_SEARCH_LIMIT + ' matches. Type more to narrow it.'
              : R.plural(found.length, 'buyer') + ' match. Pick one below.');
        } catch (err) {
          if (mine === seq) hint.textContent = 'The search did not work: ' + err.message;
        }
      }, 300);
    });
  }

  async function reservationModal(preset) {
    // SECTION 7 — the id of the last recommendation shown (if any) and
    // whether the rep clicked "Use this" on it, so onSubmit below can log
    // the outcome once it knows whether a reservation actually resulted.
    var currentRecommendation = null;
    var recommendationAccepted = false;

    var results = await Promise.all([
      api('/units?status=available'),
      // #20 (audit C2-M3): a first page only. Anyone else is found with the search box,
      // which asks the server, so a workspace past this size loses nobody.
      api('/customers?view=list&per_page=' + BUYER_PICKER_FIRST_PAGE).then(function (r) { return r.rows; }),
      // A Sales Executive may not read the rep list (salesReps.read); the server attaches their
      // own reservations to them, so the form does not ask and does not show the field.
      R.can('salesReps.read') ? api('/sales-reps') : Promise.resolve([]),
      // The outright pay-by default and the discount reasons. If this cannot be read (offline, or
      // an older server) the form still works: the server applies its own default date, and a
      // price below list is refused there with its own message.
      api('/reservations/outright-defaults').catch(function () { return null; }),
    ]);
    var units = results[0], customers = results[1], reps = results[2];
    var outrightDefaults = results[3] || {
      pay_by_date: '', pay_by_days: 14, today: R.todayISO(), discount_reasons: [], can_discount: false, min_reason_text_length: 10,
    };

    if (!units.length) {
      return toast('No available units. Add units before reserving one.', 'err');
    }
    if (!customers.length) {
      return toast('Add a buyer first.', 'err');
    }
    var firstPageFull = customers.length >= BUYER_PICKER_FIRST_PAGE;
    // The buyer this form was opened from is always in the list and selected, even when
    // they are not among the newest (before #20 the form silently preselected someone else).
    if (preset.customerId && !customers.some(function (c) { return String(c.id) === String(preset.customerId); })) {
      try {
        var presetBuyer = await api('/customers/' + encodeURIComponent(preset.customerId));
        if (presetBuyer && presetBuyer.id) customers = [presetBuyer].concat(customers);
      } catch (err) { /* not readable here: the list and the search still work */ }
    }
    var initialBuyerHint = firstPageFull
      ? 'Showing the ' + BUYER_PICKER_FIRST_PAGE + ' newest buyers. Search to find anyone else.'
      : 'Search, or pick from the list.';

    units = sortUnitsNaturally(units);
    var unitList = units.map(function (u) {
      return {
        id: u.id,
        label: 'Unit ' + u.unit_number + ' — ' + ((u.re_projects && u.re_projects.name) || '') + ' — ' + naira(u.list_price),
        price: u.list_price,
      };
    });

    var panel = R.modal({
      title: 'New reservation',
      wide: true,
      body:
        formSection('Buyer',
          '<div class="field"><label for="r-customer">Buyer</label>' +
            '<input class="input mb-1" id="r-customer-search" type="search" autocomplete="off" aria-label="Search buyers" placeholder="Search by name, phone or email">' +
            '<select class="select" id="r-customer" name="customer_id" required>' +
              buyerPickerOptions(customers, preset.customerId) + '</select>' +
            '<p class="field-hint" id="r-customer-hint">' + esc(initialBuyerHint) + '</p></div>' +
          // Which inquiry this reservation came from (Sales Velocity). Only drawn for
          // someone who can see inquiries; the choices are filled in once a buyer is picked.
          (R.can('inquiries.read')
            ? '<div class="field" id="r-inquiry-field"><label for="r-inquiry">Linked inquiry</label>' +
                '<select class="select" id="r-inquiry" name="inquiry_id">' +
                  '<option value="auto">Link automatically if this buyer has one open inquiry</option>' +
                  '<option value="none">Not from an inquiry</option>' +
                '</select>' +
                '<p class="field-hint">Linking a reservation to its inquiry is what lets Archta measure how long a sale took from first contact.</p></div>'
            : '')
        ) +

        formSection('Unit',
          '<div class="field"><label for="r-unit">Unit</label>' +
            '<select class="select" id="r-unit" name="unit_id" required>' + options(unitList, 'id', 'label', preset.unitId) + '</select></div>' +
          '<div class="field"><label for="r-property-type">What is this?</label>' +
            '<select class="select" id="r-property-type" name="property_type">' +
              '<option value="off_plan">Off-plan sale</option>' +
              '<option value="outright">Outright sale</option>' +
              '<option value="rental">Rental / tenancy</option>' +
            '</select></div>'
        ) +

        (!R.can('salesReps.read') ? '' : formSection('Assignment',
          '<div class="field"><label for="r-rep">Sales rep</label>' +
            '<select class="select" id="r-rep" name="sales_rep_id">' +
              '<option value="">Unassigned</option>' +
              reps.map(function (rep) {
                return '<option value="' + esc(rep.id) + '">' +
                  esc((rep.users && (rep.users.full_name || rep.users.email)) || 'Rep') +
                  (rep.commission_rate ? ' — ' + rep.commission_rate + '% commission' : '') + '</option>';
              }).join('') +
            '</select>' +
            '<p class="field-hint">Commission accrues to this rep on every payment against this reservation.</p></div>'
        )) +

        formSection('Payment Plan',
          // Off-plan / outright: a plan is optional (an outright buyer often
          // pays in full, off-book).
          '<label class="check mb-2" id="r-has-plan-row"><input type="checkbox" id="r-has-plan" name="has_plan" checked>' +
            '<span>Set up an installment plan</span></label>' +

          '<div id="r-plan">' +
            '<div class="field-row">' +
              '<div class="field"><label for="r-total">Total amount</label>' +
                '<div class="input-money"><input class="input" id="r-total" name="total_amount" type="text" inputmode="decimal" autocomplete="off" spellcheck="false" data-money></div></div>' +
              '<div class="field"><label for="r-count">Number of installments</label>' +
                '<input class="input" id="r-count" name="number_of_installments" type="number" min="1" max="120" value="12"></div>' +
            '</div>' +
            '<div class="field-row">' +
              '<div class="field"><label for="r-freq">Frequency</label>' +
                '<select class="select" id="r-freq" name="frequency">' +
                  '<option value="monthly">Monthly</option><option value="quarterly">Quarterly</option>' +
                '</select></div>' +
              '<div class="field"><label for="r-start">First payment due</label>' +
                '<input class="input" id="r-start" name="start_date" type="date" value="' + R.todayISO() + '"></div>' +
            '</div>' +
            '<p class="field-hint" id="r-preview"></p>' +

            // SECTION 7 — needs both a buyer and a unit picked (the
            // recommendation is built from THIS unit's price and THIS buyer's
            // credit score), so it stays disabled until both selects have a
            // value — see wirePlanRecommendation().
            '<button class="btn-quiet mb-2" type="button" id="r-ai-recommend" disabled>AI Recommendation</button>' +
            '<div class="hidden" id="r-ai-suggestion"></div>' +
          '</div>' +

          // Rental: always has a rent schedule — "Monthly rent amount" and
          // "Tenancy duration in months" replace "Total amount" and "Number of
          // installments", and the schedule is generated from those two values
          // exactly the way an off-plan plan is (monthly_rent × months = total,
          // months = installment count) — installmentService needs no change.
          '<div id="r-plan-rental" class="hidden">' +
            '<div class="field-row">' +
              '<div class="field"><label for="r-rent">Monthly rent amount</label>' +
                '<div class="input-money"><input class="input" id="r-rent" name="monthly_rent" type="text" inputmode="decimal" autocomplete="off" spellcheck="false" data-money></div></div>' +
              '<div class="field"><label for="r-duration">Initial lease period</label>' +
                '<select class="select" id="r-duration" name="duration_months">' +
                  '<option value="6">6 months</option>' +
                  '<option value="12" selected>1 year</option>' +
                  '<option value="24">2 years</option>' +
                  '<option value="36">3 years</option>' +
                '</select></div>' +
            '</div>' +
            '<div class="field"><label for="r-tenancy-start">Tenancy start date</label>' +
              '<input class="input" id="r-tenancy-start" name="tenancy_start_date" type="date" value="' + R.todayISO() + '"></div>' +
            '<p class="field-hint" id="r-rental-preview"></p>' +
          '</div>' +

          // FEATURE — outright sales. No schedule to configure: one amount,
          // due today, settled by one payment — so this replaces the whole
          // "Set up an installment plan" checkbox and its fields rather than
          // sitting alongside them, same treatment the rental block above
          // gets for its own reason.
          '<div id="r-plan-outright" class="hidden">' +
            '<div class="field"><label for="r-outright-amount">Full sale amount</label>' +
              '<div class="input-money"><input class="input" id="r-outright-amount" name="outright_amount" type="text" inputmode="decimal" autocomplete="off" spellcheck="false" data-money></div>' +
              '<p class="field-hint" id="r-outright-list"></p></div>' +
            // Below the list price: who may, and why. Drawn only while the amount is below list.
            '<div id="r-discount" class="hidden">' +
              '<div class="notice warn compact" id="r-discount-refused" hidden></div>' +
              '<div id="r-discount-fields">' +
                '<div class="field"><label for="r-discount-reason">Why is this below the list price?</label>' +
                  '<select class="select" id="r-discount-reason" name="discount_reason">' +
                    '<option value="">Choose a reason…</option>' +
                    (outrightDefaults.discount_reasons || []).map(function (r) {
                      return '<option value="' + esc(r.code) + '">' + esc(r.label) + '</option>';
                    }).join('') +
                  '</select></div>' +
                '<div class="field hidden" id="r-discount-text-field"><label for="r-discount-text">Explain (at least ' + esc(outrightDefaults.min_reason_text_length || 10) + ' characters)</label>' +
                  '<textarea class="textarea" id="r-discount-text" name="discount_reason_text" rows="2" maxlength="500"></textarea></div>' +
                '<p class="field-hint">The list price, the agreed price, the discount and who approved it are recorded on this sale and cannot be edited afterwards.</p>' +
              '</div>' +
            '</div>' +
            '<div class="field"><label for="r-pay-by">Pay by</label>' +
              '<input class="input" id="r-pay-by" name="pay_by" type="date" min="' + esc(outrightDefaults.today || R.todayISO()) + '" value="' + esc(outrightDefaults.pay_by_date || '') + '">' +
              '<p class="field-hint">The date the buyer is expected to pay by (' + esc(outrightDefaults.pay_by_days || 14) + ' days is this workspace\'s default — change it under Settings). ' +
                'If it passes unpaid, your team gets a task; the buyer is not messaged and the unit is not released. ' +
                'Allocation letter generates automatically the moment this is paid in full.</p></div>' +
          '</div>'
        ),
      submitLabel: 'Create reservation',
      onSubmit: async function (form, close) {
        var v = R.values(form);
        var payload = {
          unit_id: v.unit_id, customer_id: v.customer_id, sales_rep_id: v.sales_rep_id || null,
          property_type: v.property_type,
        };
        // 'auto' sends nothing (the server links the one open inquiry that fits);
        // 'none' sends null (explicitly not from an inquiry); an id links that one.
        if (v.inquiry_id === 'none') payload.inquiry_id = null;
        else if (v.inquiry_id && v.inquiry_id !== 'auto') payload.inquiry_id = v.inquiry_id;

        if (v.property_type === 'rental') {
          var rentAmount = window.AmountRule.parse(v.monthly_rent, { blank: 'A rental needs a monthly rent amount, a duration and a tenancy start date.' });
          if (!v.duration_months || !v.tenancy_start_date) {
            throw new Error('A rental needs a monthly rent amount, a duration and a tenancy start date.');
          }
          var months = Number(v.duration_months);
          payload.tenancy_start_date = v.tenancy_start_date;
          payload.tenancy_end_date = addMonthsClamped(v.tenancy_start_date, months);
          payload.plan = {
            // rent × months in whole kobo, so the total is exact (1234.56 × 3 is not 3703.6800000000003)
            total_amount: Math.round(rentAmount * 100) * months / 100,
            number_of_installments: months,
            frequency: 'monthly',
            start_date: v.tenancy_start_date,
          };
        } else if (v.property_type === 'outright') {
          var outrightValue = window.AmountRule.parse(v.outright_amount, { blank: 'An outright sale needs a full sale amount.' });
          // number_of_installments/frequency/start_date are set server-side
          // (routes/reservations.js) for an outright sale regardless of what
          // travels here — total_amount is the one real input.
          payload.plan = { total_amount: outrightValue };
          if (v.pay_by) payload.pay_by = v.pay_by;
          var listPrice = unitPriceOf(v.unit_id);
          if (listPrice !== null && outrightValue < listPrice) {
            if (!outrightDefaults.can_discount) {
              throw new Error('Only the owner or a sales director can sell below the list price (' + naira(listPrice) + ').');
            }
            if (!v.discount_reason) throw new Error('Choose why this sale is below the list price.');
            var chosenReason = (outrightDefaults.discount_reasons || []).filter(function (r) { return r.code === v.discount_reason; })[0];
            if (chosenReason && chosenReason.requires_text && String(v.discount_reason_text || '').trim().length < (outrightDefaults.min_reason_text_length || 10)) {
              throw new Error('Explain the discount in at least ' + (outrightDefaults.min_reason_text_length || 10) + ' characters.');
            }
            payload.discount_reason = v.discount_reason;
            if (v.discount_reason_text) payload.discount_reason_text = v.discount_reason_text;
          }
        } else if (v.has_plan) {
          var planTotal = window.AmountRule.parse(v.total_amount, { blank: 'A plan needs a total, a count and a start date.' });
          if (!v.number_of_installments || !v.start_date) {
            throw new Error('A plan needs a total, a count and a start date.');
          }
          payload.plan = {
            total_amount: planTotal,
            number_of_installments: v.number_of_installments,
            frequency: v.frequency,
            start_date: v.start_date,
          };
        }

        // SECTION 14 — offline, this queues instead of creating outright;
        // there is then no real reservation.id yet, so the plan-
        // recommendation follow-up below (which needs one) only runs on
        // the ordinary, online path.
        var result = await R.offlineQueue.submitOrQueue('new_reservation', '/reservations', payload);

        if (!result.queued) {
          var created = result.data;
          // SECTION 7 — logs the outcome regardless of which way it went:
          // accepted (this reservation is the one it produced) or shown and
          // not used. Never blocks the reservation itself on this call.
          if (currentRecommendation) {
            try {
              await api.patch('/reservations/plan-recommendations/' + currentRecommendation.id, {
                accepted: recommendationAccepted,
                reservation_id: recommendationAccepted ? created.reservation.id : null,
              });
            } catch (err) { /* logging the decision must not block a reservation that already exists */ }
          }
        }

        close();
        toast(result.queued
          ? 'No connection — reservation saved and will sync automatically.'
          : (v.property_type === 'rental' ? 'Tenancy created.'
            : v.property_type === 'outright' ? 'Outright sale reserved — record the payment to complete it.'
            : 'Reservation created.'), 'ok');
        if (!result.queued) R.reload();
      },
    });

    // Default the plan total to the unit's list price, and show what each
    // installment works out at. The last one carries the rounding remainder,
    // which is why the preview says "approximately".
    var form = panel.form;
    var unitSelect = R.el('r-unit');
    var total = R.el('r-total');

    var unitPriceOf = function (unitId) {
      var chosen = unitList.find(function (u) { return u.id === unitId; });
      return chosen && chosen.price !== null && chosen.price !== undefined && chosen.price !== '' ? Number(chosen.price) : null;
    };

    // Outright: the amount starts at the unit's list price; once it is lower the discount reason
    // appears (or, for someone who may not discount, the refusal — said before they submit).
    var outrightAmount = R.el('r-outright-amount');
    var syncOutright = function (resetAmount) {
      var list = unitPriceOf(unitSelect.value);
      if (resetAmount && list !== null) outrightAmount.value = list;
      R.el('r-outright-list').textContent = list !== null ? 'List price ' + naira(list) + '.' : '';
      var typedOutright = moneyOrNull(outrightAmount.value);
      var below = list !== null && typedOutright !== null && typedOutright < list;
      R.el('r-discount').classList.toggle('hidden', !below);
      var refused = R.el('r-discount-refused');
      refused.hidden = !(below && !outrightDefaults.can_discount);
      refused.textContent = below && !outrightDefaults.can_discount
        ? 'Only the owner or a sales director can sell below the list price. Set the amount to ' + naira(list) + ' or ask one of them to create this sale.'
        : '';
      R.el('r-discount-fields').classList.toggle('hidden', !(below && outrightDefaults.can_discount));
    };
    var syncDiscountText = function () {
      var code = R.el('r-discount-reason').value;
      var reason = (outrightDefaults.discount_reasons || []).filter(function (r) { return r.code === code; })[0];
      R.el('r-discount-text-field').classList.toggle('hidden', !(reason && reason.requires_text));
    };

    var setPrice = function () {
      var chosen = unitList.find(function (u) { return u.id === unitSelect.value; });
      if (chosen && !total.value) total.value = chosen.price;
      syncOutright(true);
      updatePreview();
    };

    var updatePreview = function () {
      var v = R.values(form);
      var count = Number(v.number_of_installments);
      var totalNow = moneyOrNull(v.total_amount);
      R.el('r-preview').textContent = (totalNow && count > 0)
        ? count + ' × approximately ' + naira(Math.floor(totalNow / count)) + ', ' + v.frequency +
          ', starting ' + fmtDate(v.start_date)
        : '';
    };

    var updateRentalPreview = function () {
      var v = R.values(form);
      var months = Number(v.duration_months);
      var rentTyped = moneyOrNull(v.monthly_rent);
      if (rentTyped && months > 0 && v.tenancy_start_date) {
        var endDate = addMonthsClamped(v.tenancy_start_date, months);
        R.el('r-rental-preview').textContent = months + ' × ' + naira(rentTyped) +
          ' per month, from ' + fmtDate(v.tenancy_start_date) + ' — tenancy ends ' + fmtDate(endDate);
      } else {
        R.el('r-rental-preview').textContent = '';
      }
    };

    wireBuyerPickerSearch(customers, initialBuyerHint);

    // Fill the "Linked inquiry" choices from the picked buyer's open inquiries. A failure
    // (no migration yet, no access) just leaves the two fixed choices.
    var inquirySelect = R.el('r-inquiry');
    var loadInquiryChoices = async function () {
      if (!inquirySelect) return;
      var buyerId = R.el('r-customer').value;
      var keep = inquirySelect.value;
      inquirySelect.innerHTML =
        '<option value="auto">Link automatically if this buyer has one open inquiry</option>' +
        '<option value="none">Not from an inquiry</option>';
      if (!buyerId) return;
      try {
        var found = await api('/inquiries?status=open&customer_id=' + encodeURIComponent(buyerId));
        if (R.el('r-customer').value !== buyerId) return; // the buyer changed while this loaded
        (found.inquiries || []).forEach(function (i) {
          var label = (i.project ? i.project.name : 'Any project') + ' — ' + inquirySourceLabel(i.source) + ', ' + fmtDate(i.inquired_at);
          inquirySelect.insertAdjacentHTML('beforeend', '<option value="' + esc(i.id) + '">' + esc(label) + '</option>');
        });
        if (keep && inquirySelect.querySelector('option[value="' + keep + '"]')) inquirySelect.value = keep;
      } catch (err) { /* leave the two fixed choices */ }
    };
    if (inquirySelect) {
      R.el('r-customer').addEventListener('change', loadInquiryChoices);
      loadInquiryChoices();
    }

    unitSelect.addEventListener('change', setPrice);
    ['r-total', 'r-count', 'r-freq', 'r-start'].forEach(function (id) {
      R.el(id).addEventListener('input', updatePreview);
      R.el(id).addEventListener('change', updatePreview);
    });
    ['r-rent', 'r-duration', 'r-tenancy-start'].forEach(function (id) {
      R.el(id).addEventListener('input', updateRentalPreview);
      R.el(id).addEventListener('change', updateRentalPreview);
    });

    // The whole point of requirement #10: picking "Rental" swaps the plan
    // fields for rent fields rather than showing both at once. "Outright"
    // (FEATURE — outright sales) gets the same treatment, its own single
    // amount field replacing the installment-plan fields entirely.
    R.el('r-property-type').addEventListener('change', function (e) {
      var rental = e.target.value === 'rental';
      var outright = e.target.value === 'outright';
      R.el('r-plan-rental').classList.toggle('hidden', !rental);
      R.el('r-plan-outright').classList.toggle('hidden', !outright);
      R.el('r-has-plan-row').classList.toggle('hidden', rental || outright);
      R.el('r-plan').classList.toggle('hidden', rental || outright || !R.el('r-has-plan').checked);
      if (rental) updateRentalPreview();
      if (outright) syncOutright(!outrightAmount.value);
    });
    outrightAmount.addEventListener('input', function () { syncOutright(false); });
    R.el('r-discount-reason').addEventListener('change', syncDiscountText);

    // SECTION 7 — needs a real unit AND a real buyer picked first (the
    // recommendation is built from this unit's price and this buyer's own
    // credit score), so the button stays disabled until both selects have a
    // value, same reasoning "New reservation" itself requires both.
    var aiButton = R.el('r-ai-recommend');
    var suggestionBox = R.el('r-ai-suggestion');
    var customerSelect = R.el('r-customer');
    var updateAiButtonState = function () {
      aiButton.disabled = !unitSelect.value || !customerSelect.value;
    };
    unitSelect.addEventListener('change', updateAiButtonState);
    customerSelect.addEventListener('change', updateAiButtonState);
    updateAiButtonState();

    aiButton.addEventListener('click', async function () {
      aiButton.disabled = true;
      aiButton.classList.add('is-working');
      try {
        var rec = await api.post('/reservations/plan-recommendation', {
          customer_id: customerSelect.value, unit_id: unitSelect.value,
        });
        currentRecommendation = rec;
        recommendationAccepted = false;
        suggestionBox.classList.remove('hidden');
        suggestionBox.innerHTML =
          '<div class="notice info mt-1">' +
            '<div class="flex-row justify-between align-start gap-10">' +
              '<div>' +
                '<b>' + rec.recommended_installments + ' ' + esc(rec.recommended_frequency) + ' installments, ' +
                  rec.recommended_deposit_percent + '% deposit</b>' +
                '<div class="page-sub mt-1">' + esc(rec.reasoning) + '</div>' +
                (rec.generated_by === 'fallback'
                  ? '<div class="page-sub mt-1">' + (rec.fallback_reason === 'daily_cap'
                      ? 'Rule-based suggestion: this workspace has used today\'s AI allowance.'
                      : rec.fallback_reason === 'not_configured'
                        ? 'Rule-based suggestion — AI is not configured for this workspace.'
                        : 'Rule-based suggestion: the AI did not answer this time.') + '</div>'
                  : '') +
              '</div>' +
              '<button class="icon-btn" type="button" id="r-ai-dismiss" aria-label="Dismiss">×</button>' +
            '</div>' +
            '<div class="btn-row mt-1"><button class="btn-quiet" type="button" id="r-ai-use">Use this</button></div>' +
          '</div>';

        R.qs('#r-ai-dismiss', suggestionBox).addEventListener('click', function () {
          suggestionBox.classList.add('hidden');
          suggestionBox.innerHTML = '';
        });
        R.qs('#r-ai-use', suggestionBox).addEventListener('click', function () {
          R.el('r-count').value = rec.recommended_installments;
          R.el('r-freq').value = rec.recommended_frequency;
          recommendationAccepted = true;
          updatePreview();
          toast('Plan fields updated. Deposit suggestion (' + rec.recommended_deposit_percent + '%) is not auto-recorded — collect it as a separate payment if the buyer pays it upfront.', 'ok');
        });
      } catch (err) {
        toast(err.message, 'err');
      } finally {
        aiButton.disabled = false;
        aiButton.classList.remove('is-working');
      }
    });

    R.el('r-has-plan').addEventListener('change', function (e) {
      R.el('r-plan').classList.toggle('hidden', !e.target.checked);
    });

    setPrice();
  }

  // Item 5 — what each status actually means, spelled out once here rather
  // than assumed. Rental reads "ends the tenancy" where a sale reads "takes
  // it off the market" for the same 'completed' value, same distinction the
  // dynamic warning below already draws.
  function reservationStatusMeanings(isRental) {
    return [
      ['Reserved', 'The unit is held for this buyer. Nothing has been confirmed yet — no signed agreement, no plan finalised.'],
      ['Confirmed', 'The buyer has committed — agreement signed and/or first payment made. The unit stays off the market for them.'],
      ['Completed', isRental
        ? 'The tenancy has ended. The unit returns to available and can be let again.'
        : 'The sale is fully closed. The unit is marked sold and taken off the market for good.'],
      ['Cancelled', 'The reservation is withdrawn. The unit returns to available for anyone else to reserve.'],
    ];
  }

  // Audit C1-M8 — once money is recorded on a reservation, cancelling or
  // completing it (or re-opening it) is the owner's or a sales director's, with
  // an outcome (cancelling only) and a reason. The dialog asks the server first
  // (GET /reservations/:id/closure-check) so a Sales Executive is told before
  // pressing anything; the server re-checks under the reservation lock either way.
  function isClosingMove(from, to) { return to !== from && (to === 'cancelled' || to === 'completed'); }
  function isReopeningMove(from, to) {
    return to !== from && (from === 'cancelled' || from === 'completed') && (to === 'reserved' || to === 'confirmed');
  }

  function reservationStatusModal(id, current, buyerName, isRental) {
    var check = null;       // the pre-check's answer, once it arrives
    var checkFailed = false;
    var panel = R.modal({
      title: 'Change reservation status',
      body:
        '<p class="muted mb-2">Currently <b>' + esc(current) + '</b>.</p>' +
        '<div class="field"><label for="rs-status">New status</label>' +
          '<select class="select" id="rs-status" name="status">' +
            ['reserved', 'confirmed', 'completed', 'cancelled'].map(function (s) {
              return '<option value="' + s + '"' + (s === current ? ' selected' : '') + '>' +
                s.charAt(0).toUpperCase() + s.slice(1) + '</option>';
            }).join('') +
          '</select></div>' +
        '<div id="rs-warn"></div>' +
        '<div id="rs-money"></div>' +
        '<div id="rs-close-fields" hidden>' +
          '<div class="field" id="rs-outcome-field"><label for="rs-outcome">What happened to the money?</label>' +
            '<select class="select" id="rs-outcome" name="outcome"><option value="">Choose…</option></select>' +
            '<div class="page-sub mt-1" id="rs-outcome-hint"></div></div>' +
          '<div class="field"><label for="rs-reason">Reason</label>' +
            '<textarea class="textarea" id="rs-reason" name="reason" rows="3" maxlength="1000" ' +
              'placeholder="Why this reservation is being closed, in a sentence or two"></textarea></div>' +
          '<p class="page-sub">Archta records this; it does not move or refund any money.</p>' +
        '</div>' +
        '<dl class="status-legend mt-2">' +
          reservationStatusMeanings(isRental).map(function (pair) {
            return '<dt>' + esc(pair[0]) + '</dt><dd>' + esc(pair[1]) + '</dd>';
          }).join('') +
        '</dl>',
      submitLabel: 'Update',
      onSubmit: async function (form, close) {
        var v = R.values(form);
        var next = v.status;
        var needsDetails = check && check.has_money && check.may_close_with_money && isClosingMove(current, next);
        var extra = {};
        if (needsDetails) {
          var reason = (v.reason || '').trim();
          if (next === 'cancelled' && !v.outcome) throw new Error('Choose what happened to the money: refunded, forfeited or transferred.');
          if (reason.length < (check.reason_min || 10)) {
            throw new Error('Give a reason of at least ' + (check.reason_min || 10) + ' characters.');
          }
          extra.reason = reason;
          if (next === 'cancelled') extra.outcome = v.outcome;
        }

        // Cancelling is the one transition that cannot be undone by picking a
        // different option afterwards: it frees the unit, so somebody else can
        // reserve it in the meantime and the original buyer's allocation is
        // gone. A misclick by a collections officer would be a self-inflicted
        // double allocation, so it gets a typed confirmation rather than an
        // "are you sure" nobody reads.
        if (next === 'cancelled' && current !== 'cancelled') {
          close();
          return confirmCancellation(id, buyerName, extra);
        }

        await api.patch('/reservations/' + id + '/status', Object.assign({ status: next }, extra));
        close();
        toast('Reservation updated.', 'ok');

        // SECTION 11 — "when a reservation is marked completed: prompt the
        // owner to create a handover checklist." Rental's own 'completed'
        // means the TENANCY ended (the buyer moving out, unit back on the
        // market) rather than a buyer taking possession, so this only
        // fires for an off-plan/outright sale actually closing.
        if (next === 'completed' && current !== 'completed' && !isRental && R.can('handover.manage')) {
          var wantsChecklist = await R.confirm({
            title: 'Create a handover checklist?',
            message: buyerName + '’s unit is now marked completed. Start the handover checklist now?',
            confirmLabel: 'Create checklist',
          });
          if (wantsChecklist) await createHandoverChecklistModal(id);
        }

        R.reload();
      },
    });

    // The consequence appears as soon as the option is chosen, before the
    // button is pressed.
    var select = R.qs('#rs-status', panel.form);
    var warn = R.qs('#rs-warn', panel.form);
    var moneyBox = R.qs('#rs-money', panel.form);
    var closeFields = R.qs('#rs-close-fields', panel.form);
    var outcomeField = R.qs('#rs-outcome-field', panel.form);
    var outcomeSelect = R.qs('#rs-outcome', panel.form);
    var outcomeHint = R.qs('#rs-outcome-hint', panel.form);
    var submit = R.qs('[type="submit"]', panel.root);
    var describe = function () {
      var next = select.value;
      warn.innerHTML =
        next === 'cancelled' && current !== 'cancelled'
          ? '<div class="notice mt-1">The unit returns to <b>available</b> and can be reserved by someone else. ' +
            'The payment history stays, but the allocation does not.</div>'
          : next === 'completed'
            ? (isRental
                ? '<div class="notice info mt-1">The tenancy ends and the unit returns to <b>available</b> to let again.</div>'
                : '<div class="notice info mt-1">The unit is marked <b>sold</b> and taken off the market permanently.</div>')
            : '';

      var closing = isClosingMove(current, next);
      var reopening = isReopeningMove(current, next);
      var guarded = (closing || reopening) && check && check.has_money;
      var figures = check && check.money_recorded != null
        ? ' (' + naira(check.money_recorded) + ' paid' + (check.escrow_held > 0 ? ', ' + naira(check.escrow_held) + ' held in escrow' : '') + ')'
        : '';
      var blocked = guarded && !check.may_close_with_money;
      moneyBox.innerHTML = blocked
        ? '<div class="notice warn mt-1">Money has been recorded on this reservation' + esc(figures) + '. ' +
          'Only an owner or a sales director can ' + (reopening ? 're-open' : next === 'completed' ? 'complete' : 'cancel') + ' it.</div>'
        : guarded
          ? '<div class="notice info mt-1">Money has been recorded on this reservation' + esc(figures) + '. ' +
            (reopening ? 'Re-opening it is recorded against your name.' : 'Say what happened to it and why.') + '</div>'
          : (closing || reopening) && checkFailed
            ? '<div class="notice mt-1">Could not check whether money is recorded on this reservation; the server will.</div>'
            : '';
      closeFields.hidden = !(guarded && closing && check.may_close_with_money);
      outcomeField.hidden = next !== 'cancelled';
      if (submit) submit.disabled = Boolean(blocked);
    };
    select.addEventListener('change', describe);
    outcomeSelect.addEventListener('change', function () {
      var chosen = (check && check.outcomes || []).filter(function (o) { return o.code === outcomeSelect.value; })[0];
      outcomeHint.textContent = chosen ? chosen.hint : '';
    });
    describe();

    api('/reservations/' + id + '/closure-check').then(function (answer) {
      check = answer && answer.available ? answer : null;
      if (check) {
        outcomeSelect.innerHTML = '<option value="">Choose…</option>' + (check.outcomes || []).map(function (o) {
          return '<option value="' + esc(o.code) + '">' + esc(o.label) + '</option>';
        }).join('');
      }
      describe();
    }).catch(function () { checkFailed = true; describe(); });
  }

  // Typing the word is the point. A confirm dialog with a button is dismissed
  // reflexively; a word has to be read first. extra carries the outcome and
  // reason when money is recorded (C1-M8).
  function confirmCancellation(id, buyerName, extra) {
    var panel = R.modal({
      title: 'Cancel this reservation?',
      body:
        '<div class="notice mb-2">This frees the unit for anyone else to reserve. ' +
        (buyerName ? esc(buyerName) + ' loses their allocation.' : 'The buyer loses their allocation.') +
        '</div>' +
        '<p class="muted mb-2">Their payments and receipts are kept, and the change is recorded in the activity log against your name.</p>' +
        '<div class="field"><label for="cx-word">Type <b>CANCEL</b> to confirm</label>' +
          '<input class="input" id="cx-word" name="word" autocomplete="off" spellcheck="false" placeholder="CANCEL"></div>',
      submitLabel: 'Cancel the reservation',
      onSubmit: async function (form, close) {
        if (R.values(form).word.toUpperCase() !== 'CANCEL') {
          throw new Error('Type CANCEL exactly to confirm, or close this box to leave it alone.');
        }
        await api.patch('/reservations/' + id + '/status', Object.assign({ status: 'cancelled' }, extra || {}));
        close();
        toast('Reservation cancelled. The unit is available again.', 'ok');
        R.reload();
      },
    });

    // Scoped to this modal's own root — see the comment in deleteModal().
    var submit = R.qs('[type="submit"]', panel.root);
    if (submit) { submit.classList.remove('primary'); submit.classList.add('danger'); }
  }

  /* ══ PAYMENTS ═══════════════════════════════════════════════════════════ */
  var PAYMENTS_HISTORY_PER_PAGE = 50;
  var PAYMENTS_SCHEDULE_PER_PAGE = 50; // buyers per page, not installment rows

  // This screen was already permission-agnostic before Sales Rep got read
  // access here: it fetches /payments and /payments/schedule directly and
  // trusts the server's row-level filter (permissions.js's payments.read /
  // payments.schedule now include sales_rep, scoped to their own buyers via
  // salesRepIdsFor — CLAUDE.md's "Row-level filtering" section), and its
  // write actions (Record, the Paystack Link button, Void) are separately
  // gated on payments.record/payments.void below, which a rep still does not
  // have. So nothing here needed to change for a rep to see their own
  // buyers' payment status read-only, exactly as intended.
  //
  // What still needs doing OUTSIDE this file: realestate.js's NAV_BY_ROLE
  // has no 'payments' entry for sales_rep, so there is no sidebar link to
  // this screen for that role yet — the route itself works if reached
  // directly (#/payments). Adding the nav entry is a one-line change in
  // realestate.js, which this pass does not own/touch.
  // Shared by Payments, Buyers, Reservations and Commissions below — the
  // exact pill pattern already used on Dashboard/Units/Documents (module-level
  // projectFilter, "All projects" plus one pill per project, click → R.reload()).
  // Extracted here rather than copy-pasted a fourth/fifth/sixth time.
  function projectFilterPills(projects) {
    if (!projects || projects.length <= 1) return '';
    return '<div class="filter-row">' +
      '<button class="pill' + (projectFilter ? '' : ' is-on') + '" data-project="">All projects</button>' +
      projects.map(function (p) {
        return '<button class="pill' + (projectFilter === p.id ? ' is-on' : '') + '" data-project="' + esc(p.id) + '">' + esc(p.name) + '</button>';
      }).join('') +
    '</div>';
  }

  function wireProjectFilterPills(view) {
    R.qsa('[data-project]', view).forEach(function (pill) {
      pill.addEventListener('click', function () {
        projectFilter = pill.dataset.project || null;
        R.reload();
      });
    });
  }

  R.screens.payments = {
    render: async function (view, params, query) {
      var tab = query.tab || 'all';
      if (tab === 'due') tab = 'all'; // pre-redesign bookmark or link
      if (query.project) projectFilter = query.project;

      if (tab === 'history') {
        var historyResults = await Promise.all([
          api('/payments?limit=200' + (projectFilter ? '&project_id=' + encodeURIComponent(projectFilter) : '')),
          api('/projects'),
        ]);
        var payments = historyResults[0];
        var allProjects = historyResults[1];
        var historyPage = 1;

        var renderHistory = function () {
          var p = paginate(payments, PAYMENTS_HISTORY_PER_PAGE, historyPage);
          historyPage = p.page;

          view.innerHTML =
            head('Payments', 'Every naira received, most recent first.',
              R.ctl('payment.export', '<button class="btn" id="btn-export-payments">Export CSV</button>')) +
            paymentTabs(tab) +
            projectFilterPills(allProjects) +
            '<div class="pay-history-table">' + card(null, table(
              [{ label: 'Date' }, { label: 'Buyer' }, { label: 'Unit', hideMobile: true },
                { label: 'Method', hideMobile: true },
                { label: 'Amount', num: true }, { label: '' }],
              p.slice,
              function (row) {
                var s = row.re_installment_schedule || {};
                var reservation = (s.re_installment_plans && s.re_installment_plans.re_reservations) || {};
                var unit = reservation.re_units || {};
                var buyerName = (reservation.re_customers && reservation.re_customers.full_name) || '';
                // pay-* classes are the phone layout's hooks (realestate.css,
                // "Payments → History"): below 640px each payment restacks into a
                // small card so Receipt and Void are on screen, not scrolled off.
                return '<tr class="pay-history-row' + (row.voided_at ? ' is-voided' : '') + '">' +
                  // paid_at is the date received; when it was typed in on a later
                  // day (C1-M9, migrations/126), say when, and why if over 30 days.
                  '<td class="muted pay-date">' + esc(fmtDate(row.paid_at)) +
                    (row.received_on && row.created_at && fmtDate(row.created_at) !== fmtDate(row.paid_at)
                      ? '<div class="cell-meta">recorded ' + esc(fmtDate(row.created_at)) +
                          (row.received_reason ? ' — ' + esc(row.received_reason) : '') + '</div>'
                      : '') + '</td>' +
                  '<td class="cell-primary pay-buyer">' + esc(buyerName || '—') + '</td>' +
                  '<td class="muted hide-mobile">' + esc(unit.unit_number || '—') +
                    '<div class="cell-meta">' + esc((unit.re_projects && unit.re_projects.name) || '') + '</div></td>' +
                  '<td class="muted hide-mobile">' + paymentOrigin(row) + '</td>' +
                  '<td class="num moss pay-amount"><span class="pay-amt">' + naira(row.amount) + '</span>' +
                    (row.voided_at ? '<div class="cell-meta">voided — ' + esc(row.void_reason || '') + '</div>' : '') +
                    // Said under the figure too: the Method column is hidden on a phone,
                    // and this amount is not money received a second time.
                    (row.reallocated_from_payment_id ? '<div class="cell-meta">moved credit</div>' : '') +
                    // Absent until migration 104 is applied (no column, so no
                    // flag to show) — the row renders exactly as before.
                    (row.review_reason && !row.voided_at
                      ? '<div class="cell-meta review-cell">' +
                          reviewFlagHtml([{ id: row.id, reason: row.review_reason, reviewed_at: row.reviewed_at }]) + '</div>'
                      : '') +
                    // Absent until migration 127 is applied.
                    providerStatusHtml(row.provider_status) + '</td>' +
                  '<td class="right nowrap pay-actions">' + (row.voided_at
                    ? '<span class="muted">Voided</span>'
                    : (row.reallocated_from_payment_id ? ''
                        : R.ctl('payment.receipt', '<button class="btn-quiet" data-receipt="' + esc(row.id) + '">Receipt</button> ')) +
                      R.ctl('payment.void', '<button class="btn-quiet" data-void="' + esc(row.id) + '" data-amount="' + esc(row.amount) +
                          '" data-name="' + esc(buyerName) + '">Void</button>')) + '</td>' +
                '</tr>';
              },
              {
                emptyTitle: 'No payments recorded yet.',
                emptyHint: 'Record one against a due installment, or wait for the next Paystack payment to settle.',
                emptyIcon: 'receipt',
              }
            ), { flush: true }) + '</div>' +
            paginationControls(p);

          R.onClick(view, '[data-receipt]', async function (button) {
            var result = await api.post('/payments/' + button.dataset.receipt + '/receipt');
            await R.openRemoteFile(result.download_url, result.file_name);
            toast('Receipt ' + result.receipt_number + ' ready.', 'ok');
          });

          R.qsa('[data-void]', view).forEach(function (button) {
            button.addEventListener('click', async function () {
              var voided = await voidPaymentModal(button.dataset.void, button.dataset.amount, button.dataset.name);
              if (voided) renderHistory();
            });
          });

          wireReviewFlags(view, function (id, result) {
            payments.forEach(function (p) { if (p.id === id) { p.reviewed_at = result.reviewed_at; p.reviewed_by = result.reviewed_by; } });
            renderHistory();
          });

          R.onClick(view, '#btn-export-payments', async function () {
            await R.downloadCsv('/reports/export/payments', 'archta-payments.csv');
            toast('Exported. Check your downloads.', 'ok');
          });

          wireProjectFilterPills(view);

          var prev = R.qs('[data-page-prev]', view);
          if (prev) prev.addEventListener('click', function () { historyPage -= 1; renderHistory(); });
          var next = R.qs('[data-page-next]', view);
          if (next) next.addEventListener('click', function () { historyPage += 1; renderHistory(); });
        };

        renderHistory();
        return;
      }

      if (['all', 'overdue', 'due_week'].indexOf(tab) === -1) tab = 'all';

      // Fetched once, ungrouped and unfiltered by status — "X of Y paid" and
      // "remaining balance" per buyer need the buyer's WHOLE plan, not just
      // whichever slice the active tab cares about, so grouping and tab
      // filtering both happen client-side against this one fetch.
      var scheduleResults = await Promise.all([
        api('/payments/schedule?limit=all' + (projectFilter ? '&project_id=' + encodeURIComponent(projectFilter) : '')),
        api('/projects'),
        api('/payments/summary' + (projectFilter ? '?project_id=' + encodeURIComponent(projectFilter) : '')),
      ]);
      var schedule = scheduleResults[0];
      var scheduleProjects = scheduleResults[1];
      var summary = scheduleResults[2];
      var buyers = groupScheduleByBuyer(schedule, summary.by_reservation);
      // Sorted before paging, so a choice orders every buyer and not just one page.
      var byDue = function (a, b) {
        // Most urgent first: earliest still-open due date, buyers with
        // nothing open (shouldn't happen once filtered, but guarded anyway)
        // sort last.
        var ea = a.earliestOpenDue || '9999-99-99';
        var eb = b.earliestOpenDue || '9999-99-99';
        return ea < eb ? -1 : ea > eb ? 1 : 0;
      };
      var BUYER_ORDERS = [
        ['due', 'Earliest due first', byDue],
        ['remaining', 'Largest remaining first', function (a, b) { return b.remaining - a.remaining; }],
        ['name', 'Name A to Z', function (a, b) { return String(a.customer.full_name || '').localeCompare(String(b.customer.full_name || '')); }],
      ];
      var buyerOrder = 'due';
      var filtered = filterBuyersForTab(buyers, tab).sort(byDue);
      var schedulePage = 1;

      var totalOutstanding = filtered.reduce(function (sum, b) { return sum + b.remaining; }, 0);
      var openRowCount = filtered.reduce(function (sum, b) {
        if (tab === 'overdue') return sum + b.rows.filter(function (r) { return r.status === 'overdue'; }).length;
        if (tab === 'due_week') return sum + b.dueThisWeekRows.length;
        return sum + b.rows.filter(function (r) { return r.status === 'pending' || r.status === 'overdue'; }).length;
      }, 0);
      var thirdStatLabel = tab === 'overdue' ? 'Overdue installments' : tab === 'due_week' ? 'Due this week' : 'Open installments';

      var renderSchedule = function () {
        var p = paginate(filtered, PAYMENTS_SCHEDULE_PER_PAGE, schedulePage);
        schedulePage = p.page;

        view.innerHTML =
          head('Payments', tab === 'overdue' ? 'Buyers with an installment past its due date.'
            : tab === 'due_week' ? 'Buyers with an installment due in the next 7 days.'
            : 'Every buyer who still owes something.') +
          paymentTabs(tab) +
          projectFilterPills(scheduleProjects) +
          '<div class="grid cols-3 mb-2">' +
            stat('Buyers', String(filtered.length)) +
            stat('Outstanding', naira(totalOutstanding), { tone: tab === 'overdue' ? 'clay' : null }) +
            stat(thirdStatLabel, String(openRowCount)) +
          '</div>' +
          '<p class="page-sub mb-2">' + esc(projectFilter ? 'One project' : 'All projects') + ', as of ' + esc(fmtDate(summary.figures.as_of)) + '. ' +
            (summary.figures.outstanding === null ? '' :
              'Outstanding is what these buyers still owe after all money received' +
              (summary.figures.unallocated_credit ? ' (' + naira(summary.figures.unallocated_credit) + ' unallocated credit not yet put on an installment)' : '') +
              '. Cancelled reservations are left out.') + '</p>' +

          (filtered.length > 1
            ? '<div class="filter-row"><select class="select filter-sort" id="sched-sort" aria-label="Sort buyers">' +
                BUYER_ORDERS.map(function (o) {
                  return '<option value="' + o[0] + '"' + (buyerOrder === o[0] ? ' selected' : '') + '>' + o[1] + '</option>';
                }).join('') + '</select></div>'
            : '') +

          '<div class="sched-buyer-table">' + card(null, table(
            [{ label: 'Buyer' }, { label: 'Unit' }, { label: 'Paid', hideMobile: true }, { label: 'Oldest unpaid due' }, { label: 'Remaining', num: true }],
            p.slice,
            buyerRow,
            {
              emptyTitle: tab === 'overdue' ? 'Nothing is overdue' : tab === 'due_week' ? 'Nothing due this week' : 'Nothing outstanding',
              emptyHint: 'Reservations with an open payment plan appear here.',
            }
          ), { flush: true }) + '</div>' +
          paginationControls(p);

        // Item 6 — a buyer's name opens their full installment list in a
        // drawer rather than expanding a row inline: a buyer 18 months into
        // a plan used to unfold eighteen rows right into the middle of the
        // table, pushing every buyer below them off screen.
        R.qsa('[data-open-schedule]', view).forEach(function (node) {
          node.addEventListener('click', function () { openPaymentSchedule(node.dataset.openSchedule); });
        });

        wireProjectFilterPills(view);

        var orderSelect = R.qs('#sched-sort', view);
        if (orderSelect) orderSelect.addEventListener('change', function () {
          buyerOrder = orderSelect.value;
          filtered.sort(BUYER_ORDERS.filter(function (o) { return o[0] === buyerOrder; })[0][2]);
          schedulePage = 1;
          renderSchedule();
        });

        var prev = R.qs('[data-page-prev]', view);
        if (prev) prev.addEventListener('click', function () { schedulePage -= 1; renderSchedule(); });
        var next = R.qs('[data-page-next]', view);
        if (next) next.addEventListener('click', function () { schedulePage += 1; renderSchedule(); });
      };

      renderSchedule();
    },
  };

  function paymentTabs(active) {
    return '<div class="filter-row">' +
      [['all', 'All'], ['overdue', 'Overdue'], ['due_week', 'Due this week'], ['history', 'History']].map(function (t) {
        return '<a class="pill' + (active === t[0] ? ' is-on' : '') + '" href="#/payments?tab=' + t[0] + '">' + t[1] + '</a>';
      }).join('') +
      (R.can('escrow.read') ? '<a class="pill" href="#/escrow">Escrow</a>' : '') +
    '</div>';
  }

  // One row per installment plan (== one row per buyer — a reservation has
  // at most one active plan). /payments/schedule already excludes a
  // restructured reservation's superseded plan server-side, so grouping by
  // plan_id here can never mix two different "number_of_installments"
  // totals for the same buyer together.
  function groupScheduleByBuyer(schedule, byReservation) {
    var byPlan = {};
    var todayStr = localDateStr(new Date());
    var weekAheadStr = localDateStr(new Date(Date.now() + 6 * 86400000));

    schedule.forEach(function (row) {
      var plan = row.re_installment_plans;
      var reservation = plan.re_reservations;
      if (!byPlan[plan.id]) {
        byPlan[plan.id] = {
          reservationId: reservation.id,
          customer: reservation.re_customers || {},
          unit: reservation.re_units || {},
          project: (reservation.re_units && reservation.re_units.re_projects) || {},
          numberOfInstallments: plan.number_of_installments,
          rows: [],
        };
      }
      byPlan[plan.id].rows.push(row);
    });

    return Object.keys(byPlan).map(function (planId) {
      var b = byPlan[planId];
      b.rows.sort(function (x, y) { return x.installment_number - y.installment_number; });
      b.paidCount = b.rows.filter(function (r) { return r.status === 'paid'; }).length;
      // A waived row's amount_outstanding is still computed as due-minus-paid
      // server-side (the column does not know about waiving) — excluded here
      // the same way receiptService/portalService exclude a reallocated
      // payment from a "how much is owed" total: it is not real debt any more.
      b.remaining = b.rows.reduce(function (sum, r) {
        return sum + (r.status === 'waived' ? 0 : Number(r.amount_outstanding || 0));
      }, 0);
      // The server's figure, when it was asked for: net of credit not yet on an installment.
      var book = byReservation && byReservation[b.reservationId];
      if (book && book.outstanding !== null) {
        b.remaining = book.outstanding;
        b.unallocated = book.unallocated_credit;
        b.credit = book.credit;
      }
      b.hasOverdue = b.rows.some(function (r) { return r.status === 'overdue'; });
      b.dueThisWeekRows = b.rows.filter(function (r) {
        return r.status === 'pending' && r.due_date >= todayStr && r.due_date <= weekAheadStr;
      });
      var openRows = b.rows.filter(function (r) { return r.status === 'pending' || r.status === 'overdue'; });
      b.earliestOpenDue = openRows.length
        ? openRows.reduce(function (min, r) { return r.due_date < min ? r.due_date : min; }, openRows[0].due_date)
        : null;
      return b;
    });
  }

  function filterBuyersForTab(buyers, tab) {
    if (tab === 'overdue') return buyers.filter(function (b) { return b.hasOverdue; });
    if (tab === 'due_week') return buyers.filter(function (b) { return b.dueThisWeekRows.length > 0; });
    return buyers.filter(function (b) { return b.remaining > 0; });
  }

  // One row per buyer. The name opens their installment list in a drawer
  // (openPaymentSchedule, below) rather than expanding inline.
  function buyerRow(b) {
    return '<tr class="buyer-summary-row">' +
      '<td class="cell-primary">' +
        '<span class="name-link" data-open-schedule="' + esc(b.reservationId) + '">' + esc(b.customer.full_name || '—') + '</span>' +
        (b.hasOverdue ? ' ' + badge('overdue') : '') +
      '</td>' +
      '<td class="muted">' + esc(b.unit.unit_number || '—') +
        '<div class="cell-meta">' + esc(b.project.name || '') + '</div></td>' +
      '<td class="muted hide-mobile">' + b.paidCount + ' of ' + b.numberOfInstallments + ' paid</td>' +
      '<td class="muted sched-due">' + (b.earliestOpenDue ? esc(fmtDate(b.earliestOpenDue)) : '—') + '</td>' +
      '<td class="num">' + naira(b.remaining) +
        (b.credit ? '<div class="page-sub">credit ' + naira(b.credit) + '</div>' : '') +
        (b.unallocated ? '<div class="page-sub">' + naira(b.unallocated) + ' unallocated credit</div>' : '') +
        '<button class="btn-quiet ml-1" data-open-schedule="' + esc(b.reservationId) + '">' + (R.may('payment.record') ? 'View / record' : 'View') + '</button></td>' +
    '</tr>';
  }

  // Item 6 — a buyer's installment list used to unfold inline in the table
  // (a buyer 18 months into a plan meant 18 rows shoving everyone below them
  // off screen). This is the same "name opens a focused drawer" pattern as
  // the Buyers screen's openCustomer, but scoped to payments only — no Call,
  // WhatsApp, blacklist or messaging here, none of it is what this screen is
  // for. Re-fetches by reservation_id (routes/payments.js's /schedule
  // already supports it) rather than reusing the row already on screen, so
  // a Record made from inside the drawer shows up here immediately too.
  async function openPaymentSchedule(reservationId) {
    var panel = R.drawer({ eyebrow: 'Payments', title: 'Loading…' });

    async function load() {
      var fetched = await Promise.all([
        api('/payments/schedule?limit=all&reservation_id=' + encodeURIComponent(reservationId)),
        api('/payments/summary'),
      ]);
      var b = groupScheduleByBuyer(fetched[0], fetched[1].by_reservation)[0];
      if (!b) { panel.close(); return; }

      panel.root.querySelector('.page-title').textContent = b.customer.full_name || 'Buyer';
      panel.root.querySelector('.drawer-head .eyebrow').textContent =
        [b.unit.unit_number ? 'Unit ' + b.unit.unit_number : '', b.project.name].filter(Boolean).join(' · ') || 'Payments';

      panel.body.innerHTML =
        (b.customer.phone || b.customer.email
          ? '<p class="page-sub mb-2">' + esc([b.customer.phone, b.customer.email].filter(Boolean).join(' · ')) + '</p>'
          : '') +
        // Stays in view while the installments scroll under it.
        '<div class="drawer-sticky"><div class="grid cols-2">' +
          stat('Paid', b.paidCount + ' of ' + b.numberOfInstallments) +
          stat('Remaining', naira(b.remaining), { tone: b.remaining ? 'clay' : 'moss' }) +
        '</div></div>' +
        scheduleDrawerRows(b);

      wireScheduleRowActions(panel.body, load);
    }

    load();
  }

  // What is still to pay first; paid installments fold away underneath, open by themselves while
  // one of them has a payment waiting to be reviewed.
  function scheduleDrawerRows(b) {
    var row = function (s) { return scheduleActionRow(s, b.customer); };
    var paid = b.rows.filter(function (s) { return s.status === 'paid'; });
    var open = b.rows.filter(function (s) { return s.status !== 'paid'; });
    if (!paid.length || !open.length) return b.rows.map(row).join('');
    var needsReview = paid.some(function (s) {
      return asArray(s.flagged_payments).some(function (f) { return !f.reviewed_at; });
    });
    return open.map(row).join('') +
      '<details class="paid-fold"' + (needsReview ? ' open' : '') + '><summary>' + esc(R.plural(paid.length, 'paid installment')) + '</summary>' +
        paid.map(row).join('') + '</details>';
  }

  // Where a recorded payment came from. A Paystack link names its installment in a reference of
  // Archta's own; anything else was typed in by a person, whatever method they chose.
  function paymentOrigin(row) {
    if (row.reallocated_from_payment_id) return 'Moved credit';
    var method = String(row.method).replace(/_/g, ' ');
    if (row.method === 'paystack' && /^REINST-[0-9a-f-]{36}-\d+$/i.test(String(row.paystack_reference || ''))) return 'Paystack link';
    return esc(method) + '<div class="cell-meta">entered by staff</div>';
  }

  // One installment line inside the payment schedule drawer — same
  // badge/layout idiom as scheduleRow() (the buyer-drawer's own schedule),
  // just with the Record/Link actions this screen has always offered
  // instead of Waive.
  function scheduleActionRow(s, customer) {
    var recordable = (s.status === 'pending' || s.status === 'overdue') && R.can('payments.record');
    return '<div class="sched ' + esc(s.status) + '">' +
      '<span class="sched-n">' + s.installment_number + '</span>' +
      '<span class="sched-main"><span class="mono">' + naira(s.amount_due) + '</span>' +
        '<span class="page-sub">' + (s.status === 'overdue' ? 'overdue since ' : 'due ') +
          '<span class="nowrap">' + esc(fmtDate(s.due_date)) + '</span>' +
          (s.paid_at ? ' · paid <span class="nowrap">' + esc(fmtDate(s.paid_at)) + '</span>' : '') + '</span>' +
        reviewFlagHtml(s.flagged_payments) + '</span>' +
      badge(s.status) +
      (recordable
        ? R.ctl('payment.record', '<button class="btn-quiet" data-record="' + esc(s.id) + '" data-outstanding="' + esc(s.amount_outstanding) +
          '" data-name="' + esc(customer.full_name || '') + '" data-customer="' + esc(customer.id || '') + '">Record</button>')
        : (s.status === 'paid' && R.can('payments.record') ? paidRecordButton() : '')) +
      (recordable && customer.email
        ? R.ctl('payment.link', '<button class="btn-quiet" data-link="' + esc(s.id) + '">Link</button>' +
          // Hidden until the button above is clicked — generating and
          // copying a payment link used to fire the instant it was clicked,
          // with no way to back out of a misclick. The amount is filled in from
          // the server at that click.
          '<span class="link-confirm hidden" data-link-confirm="' + esc(s.id) + '">' +
            '<span class="link-confirm-text">Send Paystack link to ' + esc(customer.full_name || 'this buyer') +
              ' for <b class="mono" data-link-amount></b>?</span>' +
            '<button class="btn-quiet" data-link-yes="' + esc(s.id) + '" data-email="' + esc(customer.email) + '">Confirm</button>' +
            '<button class="btn-quiet" data-link-no="' + esc(s.id) + '">Cancel</button>' +
          '</span>')
        : '') +
    '</div>';
  }

  // A figure about to be charged is shown to the kobo, not rounded to the naira.
  function exactNaira(amount) {
    var n = Number(amount || 0);
    if (Math.round(n * 100) % 100 === 0) return naira(n);
    return '₦' + n.toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  // Shared by the Payments schedule drawer and openCustomer's own payment
  // buttons. onRecorded is optional — the drawer passes its own load() so a
  // Record made from inside it refreshes that same drawer in place, on top
  // of the whole-screen R.reload() recordPaymentModal always does.
  function wireScheduleRowActions(root, onRecorded) {
    wireReviewFlags(root, function () { if (onRecorded) onRecorded(); else R.reload(); });

    R.qsa('[data-record]', root).forEach(function (button) {
      button.addEventListener('click', function () {
        recordPaymentModal(button.dataset.record, button.dataset.outstanding, button.dataset.name, button.dataset.customer, onRecorded);
      });
    });

    // The server says the amount, or that links are not set up, before anything is asked.
    R.onClick(root, '[data-link]', async function (button) {
      var id = button.dataset.link;
      var quote = await api('/payments/' + id + '/link-preview');
      var prompt = R.qs('[data-link-confirm="' + id + '"]', root);
      R.qs('[data-link-amount]', prompt).textContent = exactNaira(quote.amount);
      R.qs('[data-link-yes]', prompt).dataset.amount = quote.amount;
      button.classList.add('hidden');
      prompt.classList.remove('hidden');
    });

    R.qsa('[data-link-no]', root).forEach(function (button) {
      button.addEventListener('click', function () {
        var id = button.dataset.linkNo;
        R.qs('[data-link-confirm="' + id + '"]', root).classList.add('hidden');
        R.qs('[data-link="' + id + '"]', root).classList.remove('hidden');
      });
    });

    R.onClick(root, '[data-link-yes]', async function (button) {
      var id = button.dataset.linkYes;
      var result = await api.post('/payments/' + id + '/init', {
        customer_email: button.dataset.email,
        expected_amount: Number(button.dataset.amount),
      });
      await R.copyText(result.authorization_url);
      toast('Paystack link for ' + exactNaira(result.amount) + ' copied to your clipboard.', 'ok');
      R.qs('[data-link-confirm="' + id + '"]', root).classList.add('hidden');
      R.qs('[data-link="' + id + '"]', root).classList.remove('hidden');
    });
  }

  // 'YYYY-MM-DD' for today in Lagos (the product's calendar), whatever the
  // device's own timezone, and calendar arithmetic on such a date.
  function lagosTodayIso() {
    try {
      return new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Lagos', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
    } catch (e) { return new Date().toISOString().slice(0, 10); }
  }
  function isoAddDays(iso, days) {
    var p = String(iso).split('-');
    return new Date(Date.UTC(Number(p[0]), Number(p[1]) - 1, Number(p[2]) + days)).toISOString().slice(0, 10);
  }

  function recordPaymentModal(scheduleId, outstanding, customerName, customerId, onRecorded) {
    // Rounded to kobo before it pre-fills the field. An unrounded float
    // (1083333.2300000002) fails step="0.01", and the browser then blocks
    // the submit without running onSubmit at all — F-011's silent failure.
    var due = Math.round(Number(outstanding || 0) * 100) / 100;
    var prefill = due > 0 ? due.toFixed(2) : '';
    // One key per opened form: a retry after an error the client never saw
    // the answer to (a dropped connection after the server recorded it) is
    // refused by the server as a duplicate instead of recorded twice.
    var idempotencyKey = (window.crypto && crypto.randomUUID)
      ? crypto.randomUUID()
      : 'pay-' + Date.now() + '-' + Math.random().toString(36).slice(2);

    // Audit C1-M9 — the date the money arrived, not the day it is typed in.
    // Today (Lagos) by default; the browser refuses a future date; more than
    // 30 days back asks a director for a reason and tells anyone else who can
    // record it. The server checks all of it again. Sent explicitly every time,
    // so a submission replayed later by the offline queue keeps its own date.
    var receivedToday = lagosTodayIso();
    var receivedEarliest = isoAddDays(receivedToday, -30);
    var mayBackdate = R.can('payments.backdate');

    var panel = R.modal({
      title: 'Record a payment',
      body:
        (customerName ? '<p class="muted mb-2">From <b>' + esc(customerName) + '</b>.</p>' : '') +

        formSection('Amount',
          '<div class="field"><label for="pay-amount">Amount received</label>' +
            // Installments can carry kobo-level remainders when a contract
            // total does not divide evenly (for example 2,083,333.33).
            // A TEXT field, not type="number" (cleanup item 1): a number input accepts "e", so
            // "5e26" was a valid entry and Number("5e26") a finite amount. amount.js blocks
            // e, +, -, spaces and commas as they are typed and judges the text as typed on submit.
            '<div class="input-money"><input class="input" id="pay-amount" name="amount" type="text" inputmode="decimal" autocomplete="off" spellcheck="false" data-money required value="' + esc(prefill) + '"></div>' +
            '<p class="field-hint">Part payments are fine. The installment settles once it is fully covered.</p>' +
            '<div id="pay-warn"></div></div>'
        ) +

        formSection('Transaction Details',
          '<div class="field"><label for="pay-received">Date received</label>' +
            '<input class="input" id="pay-received" name="received_on" type="date" required value="' + esc(receivedToday) + '" max="' + esc(receivedToday) + '"' +
              (mayBackdate ? '' : ' min="' + esc(receivedEarliest) + '"') + '>' +
            '<p class="field-hint">The day the money reached the account. Up to 30 days back' +
              (mayBackdate ? '; earlier needs a reason.' : '; earlier needs an owner or a sales director.') + '</p>' +
            '<div id="pay-received-note"></div></div>' +
          '<div class="field" id="pay-received-reason-field" hidden><label for="pay-received-reason">Why this date is more than 30 days ago</label>' +
            '<textarea class="textarea" id="pay-received-reason" name="received_reason" rows="2" maxlength="500" placeholder="e.g. found on the March bank statement during reconciliation"></textarea></div>' +
          '<div class="field"><label for="pay-method">Method</label>' +
            '<select class="select" id="pay-method" name="method">' +
              '<option value="bank_transfer">Bank transfer</option>' +
              '<option value="cash">Cash</option>' +
              '<option value="pos">POS</option>' +
              '<option value="paystack">Paystack</option>' +
            '</select></div>' +
          '<div class="field"><label for="pay-ref">Reference</label>' +
            '<input class="input" id="pay-ref" name="reference" placeholder="Bank reference or teller number"></div>' +
          '<div class="field"><label for="pay-payer">Payer name <span class="muted">(if not ' + esc(customerName || 'the buyer') + ')</span></label>' +
            '<input class="input" id="pay-payer" name="payer_name" placeholder="e.g. a spouse, company or lawyer\'s account"></div>'
        ),
      submitLabel: 'Record payment',
      onSubmit: async function (form, close) {
        var v = R.values(form);
        // The text exactly as typed, judged by the one amount rule (amount.js — the server judges
        // again with the same code). A number rounded out of "5e26" is never sent.
        var amountValue = window.AmountRule.parse(v.amount, { blank: 'Enter the amount received.' });
        var receivedOn = v.received_on || receivedToday;
        if (receivedOn > receivedToday) throw new Error('The date received can\'t be in the future.');
        var receivedReason = (v.received_reason || '').trim();
        if (receivedOn < receivedEarliest) {
          if (!mayBackdate) throw new Error('A payment received before ' + fmtDate(receivedEarliest) + ' can only be recorded by an owner or a sales director.');
          if (receivedReason.length < 10) throw new Error('Say why this payment is being recorded more than 30 days after it arrived (at least 10 characters).');
        }

        var result;
        try {
          result = await api.post('/payments/' + scheduleId + '/record', {
            amount: amountValue,
            method: v.method,
            reference: v.reference || null,
            payer_name: v.payer_name || null,
            received_on: receivedOn,
            received_reason: receivedOn < receivedEarliest ? receivedReason : null,
          }, { 'X-Idempotency-Key': idempotencyKey });
        } catch (err) {
          // A toast as well as the in-form notice R.modal adds: the notice
          // lands at the bottom of a long form, where it can be out of view,
          // and a failed payment must never look like nothing happened.
          toast('Payment not recorded: ' + err.message, 'err');
          throw err;
        }
        close();

        // Say what actually happened. "Receipt generated, buyer emailed" and
        // "receipt generated, email not configured" are different outcomes and
        // the person who just took ₦2m needs to know which one they got.
        var effects = result.effects || {};
        var notes = [];
        if (effects.receipt === 'generated') notes.push('receipt generated');
        else if (String(effects.receipt).indexOf('pending') === 0) notes.push('receipt still being generated');
        if (effects.buyer_email === 'sent') notes.push('buyer emailed');
        else if (effects.buyer_email === 'skipped') notes.push('no email sent');
        else if (effects.buyer_email === 'failed') notes.push('the buyer email was not delivered');
        if (String(effects.commission).indexOf('accrued') === 0) notes.push(effects.commission);

        toast('Payment recorded' + (notes.length ? ' — ' + notes.join(', ') : '') + '.', 'ok');

        // Not blocked — a buyer really can pay the same amount twice in one
        // day — but flagged immediately, while whoever just recorded it can
        // still remember whether it really was a second transfer. Void it
        // from Payments → History if it was not.
        if (result.possible_duplicate) {
          toast('A payment of the same amount was already recorded on this installment in the last 24 hours. Check this isn\'t a duplicate entry.', 'err');
        }
        // Audit C1-L6: the payment IS recorded; only the installment's status lagged.
        // Never record it again for this — that would be a second payment.
        if (result.schedule_update_failed) toast(SCHEDULE_LAG_MESSAGE, 'err');

        // An overpayment gets its own message, not a clause in a list. It is
        // the thing the buyer will phone about — and immediately after it, a
        // chance to actually do something about it rather than a note to
        // "agree with the buyer later" that nobody comes back to.
        if (result.overpayment > 0) {
          toast(naira(result.overpayment) + ' more than this installment required.', 'err');

          if (customerId) {
            // The credit is a real column on the payment row now (server
            // computed it before this response came back), so there is
            // nothing to mark client-side — dismissing this picker without
            // allocating still leaves it correctly visible next time this
            // buyer's record is opened, on any device.
            await allocateOverpaymentModal(result.id, scheduleId, customerId, result.overpayment);
          }
        }

        R.refreshCounts();
        R.reload();
        if (onRecorded) onRecorded();
      },
    });

    // Warn while they type, not after they submit. Recording ₦5,000,000 against
    // a ₦500,000 installment is usually a missed decimal point, and the moment
    // to catch it is before the row exists.
    var amount = R.qs('#pay-amount', panel.form);
    var warn = R.qs('#pay-warn', panel.form);

    var receivedInput = R.qs('#pay-received', panel.form);
    var receivedNote = R.qs('#pay-received-note', panel.form);
    var reasonField = R.qs('#pay-received-reason-field', panel.form);
    var describeReceived = function () {
      var value = receivedInput.value;
      var old = Boolean(value) && value < receivedEarliest;
      reasonField.hidden = !(old && mayBackdate);
      receivedNote.innerHTML = !value || value === receivedToday ? ''
        : value > receivedToday ? '<div class="notice warn mt-1">That date is in the future.</div>'
          : old && !mayBackdate
            ? '<div class="notice warn mt-1">More than 30 days ago. Ask an owner or a sales director to record this one.</div>'
            : '<div class="notice info mt-1">Recorded as received on ' + esc(fmtDate(value)) + '. Today\'s date is kept as when it was recorded.</div>';
    };
    receivedInput.addEventListener('input', describeReceived);
    receivedInput.addEventListener('change', describeReceived);

    amount.addEventListener('input', function () {
      var value = moneyOrNull(amount.value) || 0;
      if (due > 0 && value > due) {
        warn.innerHTML = '<div class="notice mt-1">' +
          esc(naira(value - due)) + ' more than the ' + esc(naira(due)) + ' outstanding on this installment. ' +
          'It will be recorded, and flagged as a credit for you to allocate.</div>';
      } else if (due > 0 && value > 0 && value < due) {
        warn.innerHTML = '<div class="notice info mt-1">Part payment — ' +
          esc(naira(due - value)) + ' will remain outstanding.</div>';
      } else {
        warn.innerHTML = '';
      }
    });
  }

  /* ══ WAIVE AN INSTALLMENT ══════════════════════════════════════════════
     A write-off, not a payment — a goodwill gesture, a dispute settled
     another way, a bad debt finally accepted. The reason is required because,
     unlike a payment, there is no receipt behind this to explain later why the
     money stopped being owed. */
  // ── WhatsApp: automatic sending, and buyers' consent ────────────────────
  // A buyer's stored phone number is not consent to be messaged. These three
  // helpers are the screens for the rules in whatsappPolicy.js: the workspace
  // switch (Settings), one buyer's consent (the buyer drawer) and many at once
  // on a staff attestation (the buyers list). The server re-checks every one.
  var waConsentOptionsPromise = null;
  function waConsentOptions() {
    if (!waConsentOptionsPromise) {
      waConsentOptionsPromise = api('/whatsapp/consent-options').catch(function (err) {
        waConsentOptionsPromise = null;
        throw err;
      });
    }
    return waConsentOptionsPromise;
  }

  // Settings → WhatsApp: connection status, the automatic-sending switch and the
  // test-message step. Filled in after the card renders (it needs its own request).
  async function loadWhatsAppAutomation(view) {
    var host = R.qs('#wa-automation', view);
    if (!host) return;
    if (!R.can('whatsapp.automation')) {
      host.innerHTML = '<p class="field-hint">You can still copy messages and send them manually.</p>';
      return;
    }

    var state;
    try { state = await api('/whatsapp/automation'); }
    catch (err) {
      host.innerHTML = '<p class="field-hint">Could not load the WhatsApp status. ' + esc(err.message || '') + '</p>';
      return;
    }

    var on = state.automation_enabled;
    var blockerText = (state.blockers || []).map(function (b) { return esc(b.text); }).join(' ');
    var tested = state.test_succeeded_at
      ? 'A test message succeeded on ' + esc(R.fmtDateTime(state.test_succeeded_at)) + '.'
      : 'No test message has succeeded on this connection yet.';

    host.innerHTML =
      '<div class="wa-status-rows">' +
        '<div class="flex-row justify-between gap-10 mb-1"><span>Connection</span>' +
          (state.connected
            ? '<span class="badge active">Connected</span>'
            : '<span class="badge pending">Not connected</span>') + '</div>' +
        '<div class="flex-row justify-between gap-10 mb-1"><span>Automatic sending</span>' +
          (on ? '<span class="badge active">On</span>' : '<span class="badge pending">Off</span>') + '</div>' +
      '</div>' +
      (state.connected ? '' :
        '<p class="field-hint">Nothing is sent over WhatsApp from this workspace until you connect your own number above.</p>') +
      (!on && state.automation_disabled_reason
        ? '<div class="notice mb-2" role="status">Switched off: ' + esc(state.automation_disabled_reason) + '</div>' : '') +
      '<p class="field-hint">' + (on
        ? 'Reminders, agents, receipts and scheduled messages are sent automatically, only to buyers whose consent is recorded. ' +
          'Outside receipts and replies, nothing automatic goes out in your quiet hours (Settings → Notifications).'
        : 'While this is off, Archta sends no WhatsApp message by itself: no agents, reminders, receipts or scheduled messages.') + '</p>' +
      '<div class="field mt-2"><label for="wa-test-to">Test message</label>' +
        '<div class="flex-row gap-10">' +
          '<input class="input" id="wa-test-to" type="tel" inputmode="tel" autocomplete="off" maxlength="24" placeholder="Your own WhatsApp number">' +
          '<button class="btn" type="button" id="btn-wa-test"' + (state.connected ? '' : ' disabled') + '>Send test</button>' +
        '</div>' +
        '<p class="field-hint" id="wa-test-result">' + tested + '</p></div>' +
      '<div class="btn-row">' +
        (on
          ? '<button class="btn danger" type="button" id="btn-wa-auto-off">Switch off automatic sending</button>'
          : '<button class="btn primary" type="button" id="btn-wa-auto-on"' + (state.can_enable ? '' : ' disabled') + '>Switch on automatic sending</button>') +
        (R.can('settings.write') && state.connected
          ? '<button class="btn-quiet" type="button" id="btn-wa-disconnect">Disconnect WhatsApp</button>' : '') +
      '</div>' +
      (!on && blockerText ? '<p class="field-hint">' + blockerText + '</p>' : '') +
      '<p class="field-hint">You can still copy messages and send them manually.</p>';

    R.onClick(host, '#btn-wa-test', async function () {
      var to = R.qs('#wa-test-to', host).value;
      var out = R.qs('#wa-test-result', host);
      var result = await api.post('/whatsapp/test', { to: to });
      if (result.valid) {
        toast('Test message accepted by WhatsApp.', 'ok');
        loadWhatsAppAutomation(view);
      } else {
        var reason = result.reason || 'The test message did not go through.';
        out.textContent = reason;
        toast('Test message failed.', 'warn');
        // A refusal of the credentials switches automatic sending off on the
        // server. The panel must not go on saying "On": draw it again from the
        // returned state, keeping the reason on screen.
        if (result.state && result.state.automation_enabled !== on) {
          await loadWhatsAppAutomation(view);
          var again = R.qs('#wa-test-result', host);
          if (again) again.textContent = reason;
        }
      }
    });
    R.onClick(host, '#btn-wa-auto-on', async function () {
      var confirmed = await R.confirm({
        title: 'Switch on automatic WhatsApp sending?',
        message: 'Archta will send reminders, receipts and agent messages over your WhatsApp number without anyone pressing send — ' +
          'but only to buyers whose consent you have recorded. You can switch it off at any time.',
        confirmLabel: 'Switch on',
      });
      if (!confirmed) return;
      await api.put('/whatsapp/automation', { enabled: true });
      toast('Automatic WhatsApp sending is on.', 'ok');
      loadWhatsAppAutomation(view);
    });
    R.onClick(host, '#btn-wa-auto-off', async function () {
      await api.put('/whatsapp/automation', { enabled: false });
      toast('Automatic WhatsApp sending is off.', 'ok');
      loadWhatsAppAutomation(view);
    });
    R.onClick(host, '#btn-wa-disconnect', async function () {
      var confirmed = await R.confirm({
        title: 'Disconnect WhatsApp?',
        message: 'Your access token is removed and every WhatsApp send stops immediately, including scheduled messages. ' +
          'Reconnecting later does not switch automatic sending back on — it needs a new test message first.',
        confirmLabel: 'Disconnect',
      });
      if (!confirmed) return;
      await api.put('/settings/whatsapp', { whatsapp_token: '' });
      toast('WhatsApp disconnected.', 'ok');
      R.reload();
    });
  }

  var WA_CONSENT_BADGE = { granted: 'active', withdrawn: 'failed', not_recorded: 'pending' };
  var WA_CONSENT_LABEL = { granted: 'Agreed', withdrawn: 'Opted out', not_recorded: 'Not recorded' };

  // The buyer drawer's "WhatsApp messages" block.
  async function loadWhatsAppConsent(root, c, onChanged) {
    var host = R.qs('#d-wa-consent', root);
    if (!host) return;
    var canRecord = R.can('customers.whatsappConsent');
    var canReverseOptOut = R.can('customers.whatsappOptOut');
    var rec = null;
    var methods = [];
    var loadError = null;
    if (canRecord) {
      try {
        var loaded = await Promise.all([api('/whatsapp/consent/' + c.id), waConsentOptions()]);
        rec = loaded[0];
        methods = loaded[1].methods || [];
      } catch (err) { rec = null; loadError = err.message || 'please try again'; }
    }
    var source = rec || c;
    var status = (c.whatsapp_opt_out || source.whatsapp_opt_out) ? 'withdrawn' : (source.whatsapp_consent_status || 'not_recorded');
    var methodLabel = (methods.filter(function (m) { return m.value === source.whatsapp_consent_method; })[0] || {}).label;

    var detail;
    if (status === 'granted') {
      detail = 'Agreed' + (methodLabel ? ' — ' + esc(methodLabel.charAt(0).toLowerCase() + methodLabel.slice(1)) :
          (source.whatsapp_consent_method === 'bulk_attestation' ? ' — recorded in bulk by staff attestation' : '')) +
        (source.whatsapp_consent_at ? ', ' + esc(R.fmtDate(source.whatsapp_consent_at)) : '') + '.' +
        (rec && rec.recorded_by_name ? ' Recorded by ' + esc(rec.recorded_by_name) +
          (source.whatsapp_consent_recorded_at ? ' on ' + esc(R.fmtDate(source.whatsapp_consent_recorded_at)) : '') + '.' : '') +
        (source.whatsapp_consent_note ? ' Note: ' + esc(source.whatsapp_consent_note) : '');
    } else if (status === 'withdrawn') {
      detail = 'This buyer has opted out. They are never sent automatic WhatsApp messages.' +
        (source.whatsapp_consent_at ? ' Since ' + esc(R.fmtDate(source.whatsapp_consent_at)) + '.' : '');
    } else {
      detail = 'No consent recorded. Archta does not send this buyer automatic WhatsApp messages. ' +
        'You can still copy messages and send them manually.';
    }

    // No recording buttons when the record could not be loaded: a form with no
    // way to say how the buyer agreed cannot be submitted, so say what is wrong.
    var canGrant = canRecord && !loadError && status !== 'granted' && (status !== 'withdrawn' || canReverseOptOut);
    var canWithdraw = canRecord && !loadError && status !== 'withdrawn';
    host.innerHTML =
      '<div class="mt-2 mb-2">' +
        '<div class="flex-row justify-between gap-10"><b>WhatsApp messages</b>' +
          '<span class="badge ' + WA_CONSENT_BADGE[status] + '">' + WA_CONSENT_LABEL[status] + '</span></div>' +
        '<p class="field-hint">' + detail + '</p>' +
        (loadError ? '<p class="field-hint" role="alert">Could not load the consent record: ' + esc(loadError) + '</p>' : '') +
        ((canGrant || canWithdraw)
          ? '<div class="btn-row">' +
              (canGrant ? '<button class="btn-quiet" type="button" id="d-wa-grant">Record consent</button>' : '') +
              (canWithdraw ? '<button class="btn-quiet" type="button" id="d-wa-withdraw">Record opt-out</button>' : '') +
            '</div>'
          : '') +
      '</div>';

    R.onClick(host, '#d-wa-grant', function () {
      whatsappConsentModal(c, methods, onChanged);
    });
    R.onClick(host, '#d-wa-withdraw', async function () {
      var confirmed = await R.confirm({
        title: 'Record that ' + c.full_name + ' opted out of WhatsApp?',
        message: 'They will not be sent automatic WhatsApp messages. This is recorded in the activity log.',
        confirmLabel: 'Record opt-out',
      });
      if (!confirmed) return;
      await api.put('/whatsapp/consent/' + c.id, { status: 'withdrawn' });
      toast(c.full_name + ' recorded as opted out of WhatsApp.', 'ok');
      onChanged();
    });
  }

  function whatsappConsentModal(c, methods, onChanged) {
    var today = new Date().toISOString().slice(0, 10);
    R.modal({
      title: 'Record WhatsApp consent',
      body:
        '<p class="muted mb-2"><b>' + esc(c.full_name) + '</b> agreed to receive WhatsApp messages from you. ' +
          'Record it only if they actually said so.</p>' +
        '<div class="field"><label for="wc-method">How did they agree?</label>' +
          '<select class="select" id="wc-method" name="method" required>' +
            '<option value="">Choose…</option>' +
            methods.map(function (m) { return '<option value="' + esc(m.value) + '">' + esc(m.label) + '</option>'; }).join('') +
          '</select></div>' +
        '<div class="field"><label for="wc-date">When?</label>' +
          '<input class="input" id="wc-date" name="obtained_at" type="date" max="' + today + '" value="' + today + '" required></div>' +
        '<div class="field"><label for="wc-note">Note (optional)</label>' +
          '<input class="input" id="wc-note" name="note" maxlength="300" placeholder="e.g. said yes at the site visit">' +
          '<p class="field-hint">Recorded in the activity log, with your name.</p></div>',
      submitLabel: 'Record consent',
      onSubmit: async function (form, close) {
        var v = R.values(form);
        if (!v.method) throw new Error('Say how they agreed.');
        await api.put('/whatsapp/consent/' + c.id, { status: 'granted', method: v.method, obtained_at: v.obtained_at, note: v.note || null });
        close();
        toast('Consent recorded for ' + c.full_name + '.', 'ok');
        onChanged();
      },
    });
  }

  // Many buyers, one attestation by the person at the screen.
  async function bulkConsentModal(ids, done) {
    var options = await waConsentOptions();
    var today = new Date().toISOString().slice(0, 10);
    if (ids.length > options.bulk_max) {
      toast('Record at most ' + options.bulk_max + ' buyers at a time (you selected ' + ids.length + ').', 'warn');
      return;
    }
    R.modal({
      title: 'Record WhatsApp consent',
      body:
        '<p class="muted mb-2">For <b>' + R.plural(ids.length, 'selected buyer') + '</b>. Buyers who have opted out are left as they are, ' +
          'and buyers whose consent is already recorded are not changed.</p>' +
        '<div class="field"><label for="bc-date">When did they agree?</label>' +
          '<input class="input" id="bc-date" name="obtained_at" type="date" max="' + today + '" value="' + today + '" required></div>' +
        '<label class="check mb-2"><input type="checkbox" id="bc-attest" name="attest" value="1"> <span>' + esc(options.bulk_attestation_text) + '</span></label>' +
        '<p class="field-hint">Your name, the time and these words are kept in the activity log.</p>',
      submitLabel: 'Record consent',
      onSubmit: async function (form, close) {
        var v = R.values(form);
        if (!v.attest) throw new Error('Tick the box to confirm.');
        var result = await api.post('/whatsapp/consent/bulk', { customer_ids: ids, attest: true, obtained_at: v.obtained_at });
        close();
        toast(result.recorded + ' recorded' + (result.skipped ? ', ' + result.skipped + ' left as they were' : '') + '.', 'ok');
        done();
      },
    });
  }

  function waiveModal(scheduleId, installmentNumber, customerName) {
    return new Promise(function (resolve) {
      var panel = R.modal({
        title: 'Waive installment ' + installmentNumber,
        body:
          (customerName ? '<p class="muted mb-2">For <b>' + esc(customerName) + '</b>.</p>' : '') +
          '<div class="field"><label for="waive-reason">Reason</label>' +
            '<textarea class="textarea" id="waive-reason" name="reason" rows="3" required ' +
              'placeholder="Why is this being written off?"></textarea>' +
            '<p class="field-hint">Recorded in the activity log.</p></div>',
        submitLabel: 'Waive installment',
        onSubmit: async function (form, close) {
          var v = R.values(form);
          if (!v.reason) throw new Error('A reason is required.');
          await api.patch('/payments/' + scheduleId + '/waive', { reason: v.reason });
          close();
          toast('Installment waived.', 'ok');
          resolve(true);
        },
      });
      // Scoped to this modal's own root — see the comment in deleteModal().
      var submit = R.qs('[type="submit"]', panel.root);
      if (submit) { submit.classList.remove('primary'); submit.classList.add('danger'); }
      qsaCloseWatch(panel, resolve);
    });
  }

  // SECTION 7 — blacklist. Same shape as waiveModal above: a reason is
  // required (there is no receipt behind this decision the way a payment
  // has one, so the reason IS the record), and the buyer's name is shown so
  // whoever clicked confirms who they are about to blacklist.
  function blacklistModal(customerId, customerName) {
    return new Promise(function (resolve) {
      var panel = R.modal({
        title: 'Blacklist ' + customerName,
        body:
          '<p class="muted mb-2">They cannot be added to a new reservation while blacklisted. ' +
            'Existing reservations are not affected.</p>' +
          '<div class="field"><label for="bl-reason">Reason</label>' +
            '<textarea class="textarea" id="bl-reason" name="reason" rows="3" required ' +
              'placeholder="Why are they being blacklisted?"></textarea></div>',
        submitLabel: 'Blacklist buyer',
        onSubmit: async function (form, close) {
          var v = R.values(form);
          if (!v.reason) throw new Error('A reason is required.');
          await api.post('/customers/' + customerId + '/blacklist', { reason: v.reason });
          close();
          toast(customerName + ' blacklisted.', 'ok');
          resolve(true);
        },
      });
      var submit = R.qs('[type="submit"]', panel.root);
      if (submit) { submit.classList.remove('primary'); submit.classList.add('danger'); }
      qsaCloseWatch(panel, resolve);
    });
  }

  /* ══ VOID A WRONGLY RECORDED PAYMENT ═══════════════════════════════════
     Not a delete — the entry stays in the ledger, dimmed, with the reason
     attached, because a payment is a financial fact even when it was
     entered wrong. Any commission it earned is voided with it. */
  function voidPaymentModal(paymentId, amount, customerName) {
    return new Promise(function (resolve) {
      var panel = R.modal({
        title: 'Void this payment',
        body:
          '<p class="muted mb-2">' + esc(naira(amount)) + (customerName ? ' from ' + esc(customerName) : '') +
            '. The entry stays on the record, marked voided — it stops counting toward what is owed, ' +
            'and any commission it earned is voided with it.</p>' +
          '<div class="field"><label for="void-reason">Reason</label>' +
            '<textarea class="textarea" id="void-reason" name="reason" rows="3" required ' +
              'placeholder="Why was this entered wrongly?"></textarea>' +
            '<p class="field-hint">Recorded in the activity log.</p></div>',
        submitLabel: 'Void payment',
        onSubmit: async function (form, close) {
          var v = R.values(form);
          if (!v.reason) throw new Error('A reason is required.');
          var voided = await api.post('/payments/' + paymentId + '/void', { reason: v.reason });
          close();
          toast('Payment voided.', 'ok');
          if (voided && voided.schedule_update_failed) toast(SCHEDULE_LAG_MESSAGE, 'err');
          resolve(true);
        },
      });
      // Scoped to this modal's own root — see the comment in deleteModal().
      var submit = R.qs('[type="submit"]', panel.root);
      if (submit) { submit.classList.remove('primary'); submit.classList.add('danger'); }
      qsaCloseWatch(panel, resolve);
    });
  }

  // Every dismissal path a modal can take — the × button, "Cancel", the
  // backdrop, Escape — resolves the same outer promise with `false` if
  // nothing has resolved it already. `resolve` is a no-op the second time it
  // is called, so a real Confirm followed by the modal's own close() calling
  // this again costs nothing.
  function qsaCloseWatch(panel, resolve) {
    R.qsa('[data-close]', panel.root).forEach(function (button) {
      button.addEventListener('click', function () { resolve(false); });
    });
    panel.root.addEventListener('mousedown', function (e) {
      if (e.target === panel.root) resolve(false);
    });
  }

  /* ══ ESCROW — RECORD-KEEPING ONLY (migrations/096) ══════════════════════
     Money a buyer paid into a lawyer's or other custodian's account. Archta
     RECORDS the holding and the releases the custodian reports; it never
     holds or moves the funds, and every escrow surface says so in
     ESCROW_DISCLAIMER's exact words. Status is derived by the database
     from the releases — nothing here ever sends one. Documentation gets
     every amount as null from the server; this screen shows "—" for it. */
  var ESCROW_DISCLAIMER = 'Archta records this information only. It does not hold or move these funds.';
  var ESCROW_STATUSES = [['held', 'Held'], ['partially_released', 'Partially released'], ['released', 'Released']];
  var CUSTODIAN_TYPES = [['lawyer', 'Lawyer'], ['solicitor', 'Solicitor'], ['other', 'Other authorised third party']];
  var ESCROW_DOC_KINDS = [['custodian_confirmation', 'Custodian confirmation'], ['release_proof', 'Proof of release'], ['other', 'Other']];

  function escrowDisclaimer() {
    return '<div class="notice info mb-2 escrow-disclaimer">' + esc(ESCROW_DISCLAIMER) + '</div>';
  }

  function escrowMoney(value) {
    return value == null ? '—' : naira(value);
  }

  function escrowStatusLabel(status) {
    var found = ESCROW_STATUSES.filter(function (s) { return s[0] === status; })[0];
    return found ? found[1] : status;
  }

  function escrowBadge(status) {
    return '<span class="badge escrow-' + esc(status) + '">' + esc(escrowStatusLabel(status)) + '</span>';
  }

  function escrowOptions(pairs, selected) {
    return pairs.map(function (p) {
      return '<option value="' + esc(p[0]) + '"' + (p[0] === selected ? ' selected' : '') + '>' + esc(p[1]) + '</option>';
    }).join('');
  }

  function readFileBase64(file) {
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onload = function () { resolve(String(reader.result).split(',')[1]); };
      reader.onerror = function () { reject(new Error('could not be read')); };
      reader.readAsDataURL(file);
    });
  }

  // The "Held in escrow" line on the buyer panel and the reservation list.
  // One request for every reservation on screen; a failure is silent because
  // this is a summary beside the real content, never the content itself.
  async function escrowSummaryFor(reservationIds) {
    if (!R.can('escrow.read') || !reservationIds.length) return [];
    try {
      var result = await api('/escrow/summary?reservation_ids=' + reservationIds.map(encodeURIComponent).join(','));
      return result.holdings || [];
    } catch (err) {
      return [];
    }
  }

  function escrowSummaryHtml(holdings) {
    if (!holdings.length) return '';
    return '<div class="drawer-section">' +
      '<div class="card-title mb-1">Held in escrow</div>' +
      holdings.map(function (h) {
        return '<div class="flex-row justify-between gap-10 mb-1">' +
          '<a class="name-link" href="#/escrow/' + esc(h.id) + '">' + esc(h.custodian_name) + '</a>' +
          '<span>' + (h.amounts_hidden ? '' : '<span class="num">' + esc(escrowMoney(h.outstanding)) + ' held</span> ') +
            escrowBadge(h.status) + '</span>' +
        '</div>';
      }).join('') +
      '<p class="field-hint">' + esc(ESCROW_DISCLAIMER) + '</p>' +
    '</div>';
  }

  function newEscrowHoldingModal(preset) {
    var p = preset || {};
    return new Promise(function (resolve, reject) {
      (p.reservationId ? Promise.resolve([]) : api('/reservations')).then(function (reservations) {
        var panel = R.modal({
          title: 'Record an escrow holding',
          wide: true,
          body:
            escrowDisclaimer() +
            (p.reservationId
              ? '<input type="hidden" name="reservation_id" value="' + esc(p.reservationId) + '">' +
                (p.label ? '<p class="muted mb-2">' + esc(p.label) + '</p>' : '')
              : '<div class="field"><label for="esc-res">Reservation</label>' +
                  '<select class="select" id="esc-res" name="reservation_id" required>' +
                    '<option value="">Choose a reservation…</option>' +
                    reservations.map(function (r) {
                      var unit = r.re_units || {};
                      return '<option value="' + esc(r.id) + '">' +
                        esc(((r.re_customers && r.re_customers.full_name) || 'Buyer') + ' — ' +
                          (unit.unit_number || 'unit') + ((unit.re_projects && unit.re_projects.name) ? ', ' + unit.re_projects.name : '')) +
                      '</option>';
                    }).join('') +
                  '</select></div>') +
            formSection('Custodian',
              '<div class="grid cols-2">' +
                '<div class="field"><label for="esc-cname">Name</label>' +
                  '<input class="input" id="esc-cname" name="custodian_name" required placeholder="Barr. Adeyemi"></div>' +
                '<div class="field"><label for="esc-ctype">Type</label>' +
                  '<select class="select" id="esc-ctype" name="custodian_type">' + escrowOptions(CUSTODIAN_TYPES, 'lawyer') + '</select></div>' +
                '<div class="field"><label for="esc-firm">Firm</label>' +
                  '<input class="input" id="esc-firm" name="custodian_firm" placeholder="Adeyemi & Co"></div>' +
                '<div class="field"><label for="esc-contact">Contact</label>' +
                  '<input class="input" id="esc-contact" name="custodian_contact" placeholder="Phone or email"></div>' +
                '<div class="field"><label for="esc-acct">Account reference</label>' +
                  '<input class="input" id="esc-acct" name="custodian_account_ref" placeholder="Client account name or number"></div>' +
              '</div>') +
            formSection('Funds',
              '<div class="grid cols-2">' +
                '<div class="field"><label for="esc-amount">Amount held (₦)</label>' +
                  '<div class="input-money"><input class="input" id="esc-amount" name="amount_held" type="text" inputmode="decimal" autocomplete="off" spellcheck="false" data-money required></div></div>' +
                '<div class="field"><label for="esc-date">Date received by custodian</label>' +
                  '<input class="input" id="esc-date" name="received_on" type="date" required max="' + R.todayISO() + '"></div>' +
                '<div class="field"><label for="esc-ref">Transaction reference</label>' +
                  '<input class="input" id="esc-ref" name="transaction_ref"></div>' +
              '</div>' +
              '<div class="field"><label for="esc-notes">Notes</label>' +
                '<textarea class="textarea" id="esc-notes" name="notes" rows="2"></textarea></div>'),
          submitLabel: 'Record holding',
          onSubmit: async function (form, close) {
            var v = R.values(form);
            if (!v.reservation_id) throw new Error('Choose the reservation this money is held for.');
            v.amount_held = window.AmountRule.parse(v.amount_held, { blank: 'Enter the amount held.' }); // as typed (amount.js)
            var created = await api.post('/escrow', v);
            close();
            toast('Escrow holding recorded.', 'ok');
            resolve(created);
          },
        });
        qsaCloseWatch(panel, resolve);
      }, reject);
    });
  }

  function escrowReleaseModal(holding) {
    return new Promise(function (resolve) {
      var panel = R.modal({
        title: 'Record a release',
        body:
          escrowDisclaimer() +
          '<p class="muted mb-2">' + esc(holding.custodian_name) + ' reports paying out part or all of what they hold. ' +
            (holding.outstanding != null ? 'Still held: ' + esc(naira(holding.outstanding)) + '.' : '') + '</p>' +
          '<div class="grid cols-2">' +
            '<div class="field"><label for="rel-amount">Amount (₦)</label>' +
              '<div class="input-money"><input class="input" id="rel-amount" name="amount" type="text" inputmode="decimal" autocomplete="off" spellcheck="false" data-money required></div></div>' +
            '<div class="field"><label for="rel-date">Date released</label>' +
              '<input class="input" id="rel-date" name="released_on" type="date" required max="' + R.todayISO() + '"></div>' +
            '<div class="field"><label for="rel-to">Recipient</label>' +
              '<input class="input" id="rel-to" name="recipient" required placeholder="Developer, buyer, …"></div>' +
            '<div class="field"><label for="rel-ref">Reference</label>' +
              '<input class="input" id="rel-ref" name="reference"></div>' +
          '</div>' +
          '<div class="field"><label for="rel-notes">Notes</label>' +
            '<textarea class="textarea" id="rel-notes" name="notes" rows="2"></textarea>' +
            '<p class="field-hint">A recorded release cannot be edited. A mistake is voided with a reason.</p></div>',
        submitLabel: 'Record release',
        onSubmit: async function (form, close) {
          var releaseValues = R.values(form);
          releaseValues.amount = window.AmountRule.parse(releaseValues.amount, { blank: 'Enter the amount released.' }); // as typed (amount.js)
          if (holding.outstanding != null && releaseValues.amount > holding.outstanding) {
            throw new Error('That is more than the ' + naira(holding.outstanding) + ' still held.');
          }
          await api.post('/escrow/' + holding.id + '/releases', releaseValues);
          close();
          toast('Release recorded.', 'ok');
          resolve(true);
        },
      });
      qsaCloseWatch(panel, resolve);
    });
  }

  function escrowVoidModal(holdingId, release) {
    return new Promise(function (resolve) {
      var panel = R.modal({
        title: 'Void this release',
        body:
          '<p class="muted mb-2">' + esc(escrowMoney(release.amount)) + ' to ' + esc(release.recipient) +
            '. The entry stays on the record, marked voided, and stops counting toward what has been released.</p>' +
          '<div class="field"><label for="rel-void-reason">Reason</label>' +
            '<textarea class="textarea" id="rel-void-reason" name="reason" rows="3" required placeholder="Why was this entered wrongly?"></textarea>' +
            '<p class="field-hint">Recorded in the activity log. A void cannot be undone.</p></div>',
        submitLabel: 'Void release',
        onSubmit: async function (form, close) {
          var v = R.values(form);
          if (!v.reason) throw new Error('A reason is required.');
          await api.post('/escrow/' + holdingId + '/releases/' + release.id + '/void', { reason: v.reason });
          close();
          toast('Release voided.', 'ok');
          resolve(true);
        },
      });
      var submit = R.qs('[type="submit"]', panel.root);
      if (submit) { submit.classList.remove('primary'); submit.classList.add('danger'); }
      qsaCloseWatch(panel, resolve);
    });
  }

  function escrowDocumentModal(holding) {
    return new Promise(function (resolve) {
      var liveReleases = (holding.releases || []).filter(function (r) { return !r.voided_at; });
      var panel = R.modal({
        title: 'Attach a document',
        body:
          '<div class="grid cols-2">' +
            '<div class="field"><label for="ed-kind">Kind</label>' +
              '<select class="select" id="ed-kind" name="doc_kind">' + escrowOptions(ESCROW_DOC_KINDS, 'custodian_confirmation') + '</select></div>' +
            '<div class="field"><label for="ed-release">For release (optional)</label>' +
              '<select class="select" id="ed-release" name="release_id"><option value="">—</option>' +
                liveReleases.map(function (r) {
                  return '<option value="' + esc(r.id) + '">' + esc(fmtDate(r.released_on) + ' — ' + r.recipient) + '</option>';
                }).join('') +
              '</select></div>' +
          '</div>' +
          '<div class="field"><label for="ed-file">File</label>' +
            '<input class="input" id="ed-file" type="file" accept="image/jpeg,image/png,image/webp,application/pdf" required>' +
            '<p class="field-hint">PDF, JPEG, PNG or WebP, up to 6MB. Stored privately; downloads are short-lived links.</p></div>',
        submitLabel: 'Attach',
        onSubmit: async function (form, close) {
          var file = (R.el('ed-file').files || [])[0];
          if (!file) throw new Error('Choose a file.');
          if (file.size > 6 * 1024 * 1024) throw new Error('That file is larger than 6MB.');
          var v = R.values(form);
          await api.post('/escrow/' + holding.id + '/documents', {
            content: await readFileBase64(file),
            content_type: file.type,
            file_name: file.name,
            doc_kind: v.doc_kind,
            release_id: v.release_id || null,
          });
          close();
          toast('Document attached.', 'ok');
          resolve(true);
        },
      });
      qsaCloseWatch(panel, resolve);
    });
  }

  function escrowDeleteModal(holding) {
    var panel = R.modal({
      title: 'Delete this escrow holding?',
      body:
        '<div class="notice mb-2">This also removes its recorded releases and attached documents.</div>' +
        '<p class="muted mb-2">Nothing is permanently erased — the records stay in the database and in the ' +
        'activity log, and you can restore them from the bin in Settings.</p>' +
        '<div class="field"><label for="esc-del-reason">Reason (optional)</label>' +
          '<input class="input" id="esc-del-reason" name="reason" placeholder="Recorded against the wrong buyer"></div>',
      submitLabel: 'Delete',
      onSubmit: async function (form, close) {
        await api('/recycle/escrow/' + holding.id, {
          method: 'DELETE',
          body: JSON.stringify({ reason: R.values(form).reason || null }),
        });
        close();
        toast('Escrow holding deleted. Restore from Settings → Bin.', 'ok');
        R.go('#/escrow');
      },
    });
    var submit = R.qs('[type="submit"]', panel.root);
    if (submit) { submit.classList.remove('primary'); submit.classList.add('danger'); }
  }

  async function renderEscrowDetail(view, holdingId) {
    var result = await api('/escrow/' + encodeURIComponent(holdingId));
    var h = result.holding;
    var canManage = R.can('escrow.manage');
    var hidden = Boolean(h.amounts_hidden);

    // The rel-* classes and the two <span>s are the hooks realestate.css's
    // 640px block uses to restack each release as a card (date, recipient and
    // amount on one line; notes, voided reason, reference and Void beneath).
    // Above 640px none of them match a rule, so the table is the table it was.
    var releasesHtml = (h.releases || []).length
      ? '<div class="table-wrap"><table class="data escrow-releases"><thead><tr>' +
          '<th>Date</th><th>Recipient</th><th>Reference</th><th class="num">Amount</th><th></th>' +
        '</tr></thead><tbody>' +
        h.releases.map(function (r) {
          return '<tr class="escrow-release-row' + (r.voided_at ? ' is-voided' : '') + '">' +
            '<td class="muted rel-date">' + esc(fmtDate(r.released_on)) + '</td>' +
            '<td class="cell-primary rel-recipient"><span class="rel-name">' + esc(r.recipient) + '</span>' +
              (r.notes ? '<div class="cell-meta rel-notes">' + esc(r.notes) + '</div>' : '') + '</td>' +
            '<td class="muted rel-ref' + (r.reference ? '' : ' is-empty') + '">' + esc(r.reference || '—') + '</td>' +
            '<td class="num rel-amount"><span class="rel-amt">' + esc(escrowMoney(r.amount)) + '</span>' +
              (r.voided_at ? '<div class="cell-meta rel-void-note">voided — ' + esc(r.void_reason || '') + '</div>' : '') + '</td>' +
            '<td class="right nowrap rel-actions">' + (r.voided_at
              ? '<span class="muted">Voided</span>'
              : R.ctl('escrow.manage', '<button class="btn-quiet" data-void-release="' + esc(r.id) + '">Void</button>')) + '</td>' +
          '</tr>';
        }).join('') +
        '</tbody></table></div>'
      : R.emptyState('No releases recorded.', 'When the custodian pays out part or all of what they hold, record it here.');

    var docsHtml = (h.documents || []).length
      ? h.documents.map(function (d) {
          var kind = ESCROW_DOC_KINDS.filter(function (k) { return k[0] === d.doc_kind; })[0];
          return '<div class="flex-row justify-between gap-10 mb-1">' +
            '<div><b>' + esc(d.file_name || 'Document') + '</b>' +
              '<div class="page-sub">' + esc((kind ? kind[1] : d.doc_kind) + ' · ' + fmtDate(d.created_at)) + '</div></div>' +
            (result.can_download_documents
              ? '<button class="btn-quiet" data-escrow-doc="' + esc(d.id) + '">Download</button>'
              : '<span class="muted">Not available to your role</span>') +
          '</div>';
        }).join('')
      : '<p class="muted">No documents attached.</p>';

    var payment = h.payment;
    var paymentHtml = payment
      ? (payment.missing
          ? '<p class="muted">Linked payment no longer exists in the live record.</p>'
          : '<p>' + esc(fmtDate(payment.paid_at)) + ' · ' + esc(String(payment.method || '').replace(/_/g, ' ')) +
              (payment.amount != null ? ' · ' + esc(naira(payment.amount)) : '') +
              (payment.voided_at ? ' · <span class="clay">voided</span>' : '') + '</p>')
      : '';

    var custodianType = (CUSTODIAN_TYPES.filter(function (t) { return t[0] === h.custodian_type; })[0] || [null, h.custodian_type])[1];

    view.innerHTML =
      head('Escrow — ' + h.custodian_name,
        [(h.customer && h.customer.full_name), (h.unit && 'Unit ' + h.unit.unit_number), (h.project && h.project.name)]
          .filter(Boolean).join(' · '),
        '<a class="btn" href="#/escrow">All holdings</a>' +
        R.ctl('escrow.manage', '<button class="btn" id="btn-escrow-doc">Attach document</button>') +
        (h.status !== 'released' ? R.ctl('escrow.manage', '<button class="btn primary" id="btn-escrow-release">Record release</button>') : '') +
        R.ctl('record.delete', '<button class="btn" id="btn-escrow-delete">Delete</button>')) +
      escrowDisclaimer() +
      (hidden ? '' :
        '<div class="grid cols-3 mb-2">' +
          stat('Held', escrowMoney(h.amount_held)) +
          stat('Released', escrowMoney(h.released_total), { tone: 'moss' }) +
          stat('Still held', escrowMoney(h.outstanding)) +
        '</div>') +
      card('Custodian',
        '<div class="flex-row justify-between gap-10 mb-1"><b>' + esc(h.custodian_name) + '</b>' + escrowBadge(h.status) + '</div>' +
        '<p class="page-sub">' + esc([custodianType, h.custodian_firm, h.custodian_contact].filter(Boolean).join(' · ')) + '</p>' +
        (h.custodian_account_ref ? '<p class="page-sub">Account: ' + esc(h.custodian_account_ref) + '</p>' : '') +
        '<p class="page-sub">Received ' + esc(fmtDate(h.received_on)) +
          (h.transaction_ref ? ' · Ref ' + esc(h.transaction_ref) : '') + '</p>' +
        (h.notes ? '<p class="mt-1">' + esc(h.notes) + '</p>' : '') +
        (paymentHtml ? '<div class="mt-2"><div class="form-section-label">Recorded payment</div>' + paymentHtml + '</div>' : '')) +
      card('Releases', releasesHtml, { flush: (h.releases || []).length > 0 }) +
      card('Documents', docsHtml);

    R.onClick(view, '#btn-escrow-release', async function () {
      if (await escrowReleaseModal(h)) R.reload();
    });
    R.onClick(view, '#btn-escrow-doc', async function () {
      if (await escrowDocumentModal(h)) R.reload();
    });
    R.onClick(view, '#btn-escrow-delete', function () { escrowDeleteModal(h); });
    R.onClick(view, '[data-void-release]', async function (button) {
      var release = h.releases.filter(function (r) { return r.id === button.dataset.voidRelease; })[0];
      if (release && await escrowVoidModal(h.id, release)) R.reload();
    });
    R.onClick(view, '[data-escrow-doc]', async function (button) {
      var file = await api('/escrow/' + h.id + '/documents/' + button.dataset.escrowDoc + '/download');
      await R.openRemoteFile(file.download_url, file.file_name || undefined);
    });
  }

  R.screens.escrow = {
    render: async function (view, params, query) {
      if (params[0]) return renderEscrowDetail(view, params[0]);

      var qs = [];
      if (query.project) qs.push('project_id=' + encodeURIComponent(query.project));
      if (query.status) qs.push('status=' + encodeURIComponent(query.status));
      if (query.custodian) qs.push('custodian=' + encodeURIComponent(query.custodian));
      var results = await Promise.all([
        api('/escrow' + (qs.length ? '?' + qs.join('&') : '')),
        api('/projects'),
      ]);
      var data = results[0];
      var projects = results[1] || [];
      var canManage = R.can('escrow.manage');

      var link = function (changes) {
        var next = { project: query.project || '', status: query.status || '', custodian: query.custodian || '' };
        Object.keys(changes).forEach(function (k) { next[k] = changes[k]; });
        var parts = Object.keys(next).filter(function (k) { return next[k]; })
          .map(function (k) { return k + '=' + encodeURIComponent(next[k]); });
        return '#/escrow' + (parts.length ? '?' + parts.join('&') : '');
      };

      var t = data.totals;
      view.innerHTML =
        head('Escrow', 'Money held by a lawyer or other custodian, and what they have released.',
          (R.hasFeature('escrow') ? R.ctl('escrow.manage', '<button class="btn primary" id="btn-new-escrow">Record holding</button>') : '')) +
        (!R.planIncludes('escrow') ? '<div class="notice plan-note warn mb-2">' + R.lockLine('escrow', 'Escrow tracking') + ' What you already recorded stays readable; recording new holdings is paused.</div>' : '') +
        escrowDisclaimer() +
        (t
          ? '<div class="grid cols-3 mb-2">' +
              stat('Held', naira(t.amount_held), { sub: R.plural(t.count, 'holding') }) +
              stat('Released', naira(t.released), { tone: 'moss' }) +
              stat('Still held', naira(t.outstanding)) +
            '</div>'
          : '') +
        (projects.length > 1
          ? '<div class="filter-row">' +
              '<a class="pill' + (query.project ? '' : ' is-on') + '" href="' + esc(link({ project: '' })) + '">All projects</a>' +
              projects.map(function (p) {
                return '<a class="pill' + (query.project === p.id ? ' is-on' : '') + '" href="' + esc(link({ project: p.id })) + '">' + esc(p.name) + '</a>';
              }).join('') +
            '</div>'
          : '') +
        '<div class="filter-row">' +
          '<a class="pill' + (query.status ? '' : ' is-on') + '" href="' + esc(link({ status: '' })) + '">Any status</a>' +
          ESCROW_STATUSES.map(function (s) {
            return '<a class="pill' + (query.status === s[0] ? ' is-on' : '') + '" href="' + esc(link({ status: s[0] })) + '">' + esc(s[1]) + '</a>';
          }).join('') +
          '<form id="escrow-custodian-form" class="escrow-custodian-filter">' +
            '<label class="vel-date">Custodian <input class="input" name="custodian" placeholder="Name of lawyer or firm" value="' + esc(query.custodian || '') + '"></label>' +
            '<button class="btn-quiet" type="submit">Filter</button>' +
          '</form>' +
        '</div>' +
        card(null, table(
          [{ label: 'Custodian' }, { label: 'Buyer' }, { label: 'Unit', hideMobile: true },
            { label: 'Received', hideMobile: true }, { label: 'Held', num: true }, { label: 'Released', num: true, hideMobile: true },
            { label: 'Status' }],
          data.holdings,
          function (h) {
            return '<tr>' +
              '<td class="cell-primary"><a class="name-link" href="#/escrow/' + esc(h.id) + '">' + esc(h.custodian_name) + '</a>' +
                '<div class="cell-meta">' + esc(h.custodian_firm || '') + '</div></td>' +
              '<td>' + esc((h.customer && h.customer.full_name) || '—') + '</td>' +
              '<td class="muted hide-mobile">' + esc((h.unit && h.unit.unit_number) || '—') +
                '<div class="cell-meta">' + esc((h.project && h.project.name) || '') + '</div></td>' +
              '<td class="muted hide-mobile">' + esc(fmtDate(h.received_on)) + '</td>' +
              '<td class="num">' + esc(escrowMoney(h.amount_held)) + '</td>' +
              '<td class="num moss hide-mobile">' + esc(escrowMoney(h.released_total)) + '</td>' +
              '<td>' + escrowBadge(h.status) + '</td>' +
            '</tr>';
          },
          {
            cards: true,
            emptyTitle: 'No escrow holdings recorded.',
            emptyHint: 'When a buyer pays into a lawyer\'s or other custodian\'s account, record it here to track what is held and what has been released.',
          }
        ), { flush: true });

      R.onClick(view, '#btn-new-escrow', async function () {
        var created = await newEscrowHoldingModal();
        if (created) R.go('#/escrow/' + created.id);
      });
      var custodianForm = R.el('escrow-custodian-form');
      if (custodianForm) {
        custodianForm.addEventListener('submit', function (e) {
          e.preventDefault();
          R.go(link({ custodian: (R.values(custodianForm).custodian || '').trim() }));
        });
      }
    },
  };

  /* ══ OVERPAYMENT ALLOCATION ═════════════════════════════════════════════
     A buyer sends more than one installment required. The excess is real
     money already recorded — what it is not yet is ASSIGNED to anything, and
     "agree with the buyer which installment it goes against" used to be the
     whole plan. This is that conversation, made concrete: every other open
     installment for the same buyer, one tap to apply the credit to it.

     The credit itself is a column on the original payment row
     (re_payments.overpayment) — the server surfaces it on the buyer's
     record (c.unallocated_credit), so it is visible to any staff member on
     any device, not just the one that recorded the payment. */

  // `onResolved(true)` fires only once the excess has actually been applied
  // somewhere — that is the one signal the caller needs, to know whether to
  // refresh a drawer that might now be showing the persistent notice.
  async function allocateOverpaymentModal(paymentId, excludeScheduleId, customerId, overpaymentAmount, onResolved) {
    var rows = await api('/payments/schedule?customer_id=' + encodeURIComponent(customerId) + '&limit=200');
    var candidates = rows.filter(function (s) {
      return s.id !== excludeScheduleId && (s.status === 'pending' || s.status === 'overdue');
    });

    var panel = R.modal({
      title: 'Allocate the credit',
      wide: true,
      body:
        '<p class="muted mb-2">' + esc(naira(overpaymentAmount)) +
          ' was paid over what this installment required. Pick which installment it should go against instead.</p>' +
        (candidates.length
          ? '<div>' + candidates.map(function (s) {
              var reservation = s.re_installment_plans.re_reservations;
              var unit = reservation.re_units || {};
              return '<div class="sched ' + esc(s.status) + '">' +
                '<span class="sched-n">' + s.installment_number + '</span>' +
                '<span class="sched-main"><span class="mono">' + naira(s.amount_outstanding) + '</span>' +
                  '<span class="page-sub">' + (unit.unit_number ? 'Unit ' + esc(unit.unit_number) + ' · ' : '') +
                    'due <span class="nowrap">' + esc(fmtDate(s.due_date)) + '</span></span></span>' +
                badge(s.status) +
                R.ctl('payment.reallocate', '<button class="btn-quiet" data-allocate="' + esc(s.id) + '">Apply here</button>') +
              '</div>';
            }).join('') + '</div>'
          : '<p class="muted">This buyer has no other pending or overdue installment to allocate it to right now.</p>'),
      cancelLabel: 'Decide later',
    });

    R.qsa('[data-allocate]', panel.root).forEach(function (button) {
      button.addEventListener('click', async function () {
        if (button.disabled) return;
        button.disabled = true;
        try {
          // Moves the existing credit — it is not a second transfer, so this
          // does not go through /record a second time (that was the bug: a
          // brand-new payment row for money that never arrived twice).
          var moved = await api.post('/payments/' + paymentId + '/reallocate', {
            to_schedule_id: button.dataset.allocate,
          });
          panel.close();
          toast('Credit allocated. No receipt or message: no new money arrived.', 'ok');
          if (moved && moved.schedule_update_failed) toast(SCHEDULE_LAG_MESSAGE, 'err');
          if (onResolved) onResolved(true);
        } catch (err) {
          button.disabled = false;
          toast(err.message, 'err');
        }
      });
    });

    // "Decide later", the × button, the backdrop or Escape all leave the
    // credit exactly as unallocated as it was before this opened — the
    // persistent notice (set the moment the overpayment was recorded) is what
    // carries that forward, so nothing extra needs to happen here.
    if (onResolved) qsaCloseWatch(panel, function () { onResolved(false); });
  }

  /* ══ DOCUMENTS ══════════════════════════════════════════════════════════ */
  R.screens.documents = {
    render: async function (view, params, query) {
      if (query.project) projectFilter = query.project;
      var results = await Promise.all([api('/documents'), api('/reservations'), api('/projects')]);
      var allDocuments = results[0], reservations = results[1], projects = results[2];
      var canBulkGenerate = R.can('documents.bulkGenerate');

      // SECTION 8 — client-side, same as the Dashboard/Units screens'
      // projectFilter idiom (module-level, shared across screens): both
      // lists this screen already loads carry project_id now (widened in
      // routes/documents.js and routes/reservations.js specifically for
      // this), so there is nothing worth a new server-side query param for.
      var documents = projectFilter
        ? allDocuments.filter(function (d) {
            var unit = d.re_reservations && d.re_reservations.re_units;
            return unit && unit.project_id === projectFilter;
          })
        : allDocuments;

      var projectPills = projects.length > 1
        ? '<div class="filter-row">' +
            '<button class="pill' + (projectFilter ? '' : ' is-on') + '" data-project="">All projects</button>' +
            projects.map(function (p) {
              return '<button class="pill' + (projectFilter === p.id ? ' is-on' : '') + '" data-project="' + esc(p.id) + '">' + esc(p.name) + '</button>';
            }).join('') +
          '</div>'
        : '';

      view.innerHTML =
        head('Documents', 'Allocation letters, legal documents and receipts, stored privately and served through short-lived links.',
          R.ctl('document.create', '<button class="btn primary" id="btn-new-doc">New document</button>') +
            // SECTION 8 — only shown while filtered to ONE project: "generate
            // all" needs a project to scope to, the same reason the button
            // does not appear on the unfiltered "every document" view.
            (canBulkGenerate && projectFilter
              ? R.ctl('document.bulkGenerate', '<button class="btn" id="btn-generate-all">Generate all</button>')
              : '')) +

        projectPills +

        card(null, table(
          // Type and Buyer used to be two separate columns — on a phone,
          // hiding Unit/Generated alone still left Buyer's own column wide
          // enough (a real name easily runs to two or three words) to push
          // the Download/Generate button off-screen anyway. Folding Buyer
          // in under Type as a second line reclaims that whole column,
          // the same cell-primary/cell-meta idiom already used for
          // Project+Location and Tenant+Unit elsewhere on this screen set.
          [{ label: 'Document' }, { label: 'Unit', hideMobile: true }, { label: 'Status' },
            { label: 'Generated', hideMobile: true }, { label: 'Expiry', hideMobile: true }, { label: '', sort: false }],
          currentDocumentRows(documents),
          documentRow,
          {
            cards: true,
            sortable: true,
            emptyTitle: 'No documents yet.',
            emptyHint: R.may('document.generate') ? 'Generate an allocation letter to get started.' : 'Documents for your buyers appear here once the office creates them.',
            emptyIcon: 'document',
            emptyAction: R.ctl('document.create', '<button class="btn primary" id="btn-empty-doc">New document</button>'),
          }
        ), { flush: true }) +
        '<p class="page-sub mt-1">A document generated here records what was agreed with the buyer. On its own it is not proof of legal title or ownership.</p>';

      R.onClick(view, '[data-generate]', async function (button) {
        var result = await api.post('/documents/' + button.dataset.generate + '/generate');
        await R.openRemoteFile(result.download_url, result.file_name);
        if (result.signing_url) signingLinkModal(result); else toast('Document generated.', 'ok');
        R.reload();
      });

      R.onClick(view, '[data-sign-link]', async function (button) {
        signingLinkModal(await api.post('/documents/' + button.dataset.signLink + '/signing-link', {}));
      });

      R.onClick(view, '[data-download]', async function (button) {
        var result = await api('/documents/' + button.dataset.download + '/download');
        await R.openRemoteFile(result.download_url, result.file_name);
      });

      // SECTION 10 — a collapsed-summary/detail-row pair: table()'s rowFn
      // returns a string, and a <tbody> does not care whether that is one
      // <tr> or several.
      R.qsa('[data-toggle-versions]', view).forEach(function (button) {
        button.addEventListener('click', function () {
          var row = R.qs('[data-versions-detail="' + button.dataset.toggleVersions + '"]', view);
          var wasHidden = row.classList.contains('hidden');
          row.classList.toggle('hidden');
          button.textContent = wasHidden ? 'Hide previous versions' : button.dataset.versionsLabel;
        });
      });

      R.qsa('[data-project]', view).forEach(function (pill) {
        pill.addEventListener('click', function () {
          projectFilter = pill.dataset.project || null;
          R.reload();
        });
      });

      // SECTION 8 — the preview count is computed from data already on the
      // page (reservations + documents, both now carrying project_id), not
      // a second request: it is the same "active reservations in this
      // project without a live allocation letter" set the server itself
      // will process, just counted client-side first so the confirmation
      // can say a real number before anything is generated.
      R.onClick(view, '#btn-generate-all', async function (button) {
        var projectReservations = reservations.filter(function (r) {
          return r.status !== 'cancelled' && r.re_units && r.re_units.project_id === projectFilter;
        });
        var alreadyHas = {};
        allDocuments.forEach(function (d) {
          if (d.doc_type === 'allocation_letter') alreadyHas[d.reservation_id] = true;
        });
        var toGenerate = projectReservations.filter(function (r) { return !alreadyHas[r.id]; }).length;
        var projectName = (projects.filter(function (p) { return p.id === projectFilter; })[0] || {}).name || 'this project';

        if (!toGenerate) {
          toast('Every active reservation in ' + projectName + ' already has an allocation letter.', 'ok');
          return;
        }

        var confirmed = await R.confirm({
          title: 'Generate ' + R.plural(toGenerate, 'allocation letter') + '?',
          message: 'Generates an allocation letter for every active reservation in ' + projectName +
            ' that does not already have one. This may take a minute for a large project.',
          confirmLabel: 'Generate all',
        });
        if (!confirmed) return;

        button.textContent = 'Generating ' + toGenerate + ' document(s)…';
        var result = await api.post('/documents/bulk-generate', { project_id: projectFilter, doc_type: 'allocation_letter' });
        toast(
          result.generated + ' generated, ' + result.skipped + ' already existed' +
            (result.failed ? ', ' + result.failed + ' failed' : '') + '.',
          result.failed ? 'err' : 'ok'
        );
        R.reload();
      });

      R.qsa('#btn-new-doc, #btn-empty-doc', view).forEach(function (b) { b.addEventListener('click', function () {
        if (!reservations.length) return toast('Create a reservation first.', 'err');

        var list = reservations.map(function (r) {
          var unit = r.re_units || {};
          return {
            id: r.id,
            label: ((r.re_customers && r.re_customers.full_name) || 'Buyer') +
              (unit.unit_number ? ' — Unit ' + unit.unit_number : ''),
          };
        });

        // SECTION 8 — deed_of_assignment, subscriber_agreement and
        // power_of_attorney join allocation_letter as choices here.
        // lease_agreement/other are left off this list on purpose: real,
        // creatable doc_types with no template yet (routes/documents.js's
        // own comment) — offering them here would just walk a rep into the
        // "no template for this yet" error on generate.
        var DOC_TYPE_OPTIONS = [
          ['allocation_letter', 'Allocation letter'],
          ['deed_of_assignment', 'Deed of assignment'],
          ['subscriber_agreement', "Subscriber's agreement"],
          ['power_of_attorney', 'Power of attorney'],
        ];

        var panel = R.modal({
          title: 'New document',
          body:
            '<div class="field"><label for="doc-type">Document type</label>' +
              '<select class="select" id="doc-type" name="doc_type">' +
                DOC_TYPE_OPTIONS.map(function (t) { return '<option value="' + t[0] + '">' + t[1] + '</option>'; }).join('') +
              '</select></div>' +
            // Focused first (modal() focuses the first real input), so typing
            // to narrow the list is possible the instant the dialog opens —
            // useful the moment a project has more than a handful of buyers.
            '<div class="field"><label for="doc-search">Search buyer</label>' +
              '<input class="input" id="doc-search" type="text" placeholder="Type a name to filter…" autocomplete="off"></div>' +
            '<div class="field"><label for="doc-res">Reservation</label>' +
              '<select class="select" id="doc-res" name="reservation_id">' + options(list, 'id', 'label') + '</select></div>' +
            '<p class="field-hint" id="doc-type-hint">The letter uses the letterhead from Settings. Set your company name and logo there first if you have not.</p>',
          // Creating a request and generating the file are two permissions: a Sales Executive
          // may ask for a document but not issue it.
          submitLabel: R.may('document.generate') ? 'Create and generate' : 'Request document',
          onSubmit: async function (form, close) {
            var v = R.values(form);
            var created = await api.post('/documents', {
              reservation_id: v.reservation_id,
              doc_type: v.doc_type,
            });
            close();
            if (!R.may('document.generate')) {
              toast('Requested. The office will generate it.', 'ok');
              R.reload();
              return;
            }
            toast('Generating…');
            try {
              var result = await api.post('/documents/' + created.id + '/generate');
              await R.openRemoteFile(result.download_url, result.file_name);
              if (result.signing_url) signingLinkModal(result); else toast('Document ready.', 'ok');
            } catch (err) {
              // Puppeteer is absent on some runtimes. The document row still
              // exists, so say what happened rather than pretending it worked.
              toast('Document created but could not be rendered: ' + err.message, 'err');
            }
            R.reload();
          },
        });

        R.qs('#doc-type', panel.root).addEventListener('change', function (e) {
          var signable = e.target.value !== 'allocation_letter';
          R.el('doc-type-hint').textContent = signable
            ? 'Archta will try to send the buyer a signing link by email and WhatsApp, then show you whether it reached them and let you copy the link to send yourself.'
            : 'The letter uses the letterhead from Settings. Set your company name and logo there first if you have not.';
        });

        // Client-side only — the list is already loaded in full above, so
        // there is nothing worth round-tripping to the server for.
        var search = R.qs('#doc-search', panel.root);
        var select = R.qs('#doc-res', panel.root);
        search.addEventListener('input', function () {
          var q = search.value.trim().toLowerCase();
          var options_ = R.qsa('option', select);
          var selectedStillVisible = false;
          options_.forEach(function (opt) {
            var match = !q || opt.textContent.toLowerCase().indexOf(q) !== -1;
            opt.hidden = !match;
            if (match && opt.selected) selectedStillVisible = true;
          });
          // Filtering out the buyer that was selected must not leave a
          // hidden option silently chosen underneath — the dropdown jumps
          // to whichever name is still on screen instead.
          if (!selectedStillVisible) {
            var firstVisible = options_.filter(function (opt) { return !opt.hidden; })[0];
            if (firstVisible) firstVisible.selected = true;
          }
        });
      }); });
    },
  };

  /* ══ GROUP DASHBOARD (SECTION 1 — multi-branch / multi-company) ═════════
     Only reachable via the sidebar's Group link, itself only shown when
     GET /auth/me reported is_group_owner OR is_branch_viewer. The route
     still works if typed directly by someone who is neither — the API
     answers both flags false rather than 403ing, and this screen renders the
     "create a group" empty state instead, same as any other owner-only
     screen degrades gracefully rather than assuming the nav already
     gatekept it.

     A branch VIEWER (granted explicit access to a subset of branches —
     groupService.grantBranchAccess — without owning the group) sees exactly
     the same stats/table a subset of the owner's own screen would show for
     those branches, and nothing an owner-only action: no Add/Remove branch,
     no access management. The two states share one render path because the
     numbers themselves are identical in shape either way — only the actions
     available around them differ. */

  /* ══ BRANCH MANAGER PERMISSIONS (migrations/097) ═══════════════════════
     The owner's editor for one Branch Manager's toggles. The list, its
     labels and its defaults come from the server (permissions.js's
     BRANCH_MANAGER_TOGGLES via branchToggleCatalog) — nothing about what a
     toggle grants is written here. `save(toggles)` is whichever endpoint the
     caller uses: the branch's own team settings or the group screen. */
  function openBranchPermissionsModal(opts) {
    var catalog = opts.permissions || [];
    return new Promise(function (resolve) {
      var panel = R.modal({
        title: 'Permissions — ' + (opts.name || 'Branch Manager'),
        body:
          '<p class="muted mb-2">Always included: this branch’s buyers, reservations, payments and dashboard, ' +
            'and inviting Sales Executives, Collections and Documentation Officers into this branch. ' +
            'Never included, whatever is switched on: other branches, the group dashboard, workspace settings, ' +
            'provider keys, billing or anything owner-only.</p>' +
          catalog.map(function (t) {
            return '<label class="flex-row gap-10 mb-2 bm-toggle">' +
              '<input type="checkbox" name="bm_' + esc(t.key) + '"' + (t.enabled ? ' checked' : '') + '>' +
              '<span><b>' + esc(t.label) + '</b>' + (t.default ? ' <span class="muted">(on by default)</span>' : '') +
                '<span class="page-sub bm-toggle-hint">' + esc(t.hint) + '</span></span>' +
            '</label>';
          }).join(''),
        submitLabel: 'Save permissions',
        onSubmit: async function (form, close) {
          var toggles = {};
          catalog.forEach(function (t) {
            var box = R.qs('[name="bm_' + t.key + '"]', form);
            toggles[t.key] = Boolean(box && box.checked);
          });
          await opts.save(toggles);
          close();
          toast('Permissions saved. They apply on the manager’s next request.', 'ok');
          resolve(true);
        },
      });
      qsaCloseWatch(panel, resolve);
    });
  }

  // Under a branch's name on the owner's dashboard: where it is, who runs it, what is waiting.
  function branchStateLines(b) {
    var lines = '';
    if (b.location) lines += '<div class="page-sub">' + esc(b.location) + '</div>';
    if (b.manager) lines += '<div class="page-sub">Manager: ' + esc(b.manager.name || b.manager.email || '') + '</div>';
    if (b.state === 'invitation_pending') {
      lines += '<div class="page-sub"><span class="badge invited">Invitation pending</span> ' + esc(b.invitation.name || b.invitation.email) + '</div>';
    } else if (b.invitation && b.invitation.expired) {
      lines += '<div class="page-sub">Invitation to ' + esc(b.invitation.email) + ' expired — invite again.</div>';
    }
    return lines;
  }

  // Archived and removed branches: named with their state, never with figures.
  function notCountedCard(data) {
    var rows = (data.archived_branches || []).concat(data.removed_branches || []);
    if (!rows.length) return '';
    return card('Not counted above', table(
      [{ label: 'Branch' }, { label: 'State' }, { label: '' }],
      rows,
      function (b) {
        return '<tr>' +
          '<td class="cell-primary">' + esc(b.name) + '</td>' +
          '<td>' + (b.state === 'archived' ? 'Archived' : 'Removed from group') + '</td>' +
          '<td class="right">' + (b.state === 'archived'
            ? '<a class="btn-quiet" href="#/settings?tab=bin&of=branches">Restore from the Bin</a>'
            : '') + '</td>' +
        '</tr>';
      }
    ), { flush: true });
  }

  // Workspaces the owner holds that the totals leave out — usually their first office, after it
  // was turned into a team. One removed on purpose is already listed under "Not counted above".
  function uncountedNote(workspaces, data) {
    var removed = (data.removed_branches || []).map(function (b) { return b.branch_id; });
    var rows = workspaces.filter(function (w) { return removed.indexOf(w.team_id) === -1; });
    if (!rows.length) return '';
    return '<div class="notice warn mb-2" id="uncounted-note" role="status">' +
      '<strong>Not counted in this group.</strong> The totals below leave out ' +
      (rows.length === 1 ? 'this workspace you own:' : 'these workspaces you own:') +
      rows.map(function (w) {
        return '<div class="mt-1">' + esc(w.name) + ' ' +
          R.ctl('branch.add', '<button class="btn-quiet" data-add-workspace="' + esc(w.team_id) + '" data-name="' + esc(w.name) + '">Add to group</button>') +
        '</div>';
      }).join('') +
    '</div>';
  }

  function createBranchModal(groups) {
    // One key per time the form is opened: pressing Create twice makes one branch.
    var key = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 12);
    R.modal({
      title: 'Create branch',
      body:
        (groups.length > 1
          ? '<div class="field"><label for="cb-group">Group</label><select class="select" id="cb-group" name="group_id">' +
              groups.map(function (g) { return '<option value="' + esc(g.id) + '">' + esc(g.name) + '</option>'; }).join('') +
            '</select></div>'
          : '') +
        '<div class="field"><label for="cb-name">Branch name</label>' +
          '<input class="input" id="cb-name" name="name" required maxlength="120" placeholder="Abuja"></div>' +
        '<div class="field"><label for="cb-location">Location <span class="muted">(optional)</span></label>' +
          '<input class="input" id="cb-location" name="location" maxlength="120" placeholder="Wuse 2, Abuja"></div>' +
        '<div class="field"><label for="cb-manager">Branch Manager’s name <span class="muted">(optional)</span></label>' +
          '<input class="input" id="cb-manager" name="manager_name" maxlength="120" autocomplete="off"></div>' +
        '<div class="field"><label for="cb-email">Branch Manager’s email <span class="muted">(optional)</span></label>' +
          '<input class="input" id="cb-email" name="manager_email" type="email" maxlength="254" autocomplete="off" placeholder="name@example.com"></div>' +
        '<p class="field-hint">A new, empty workspace that you own, already in this group. It starts with your company name, logo and portal colour, ' +
          'which the branch can change. No buyers, units, payments or keys are copied. With an email, we send an invitation that works once and expires in 7 days.</p>',
      submitLabel: 'Create branch',
      onSubmit: async function (form, close) {
        var values = R.values(form);
        var result = await api.post('/group/branches/new', {
          group_id: values.group_id || groups[0].id, name: values.name, location: values.location,
          manager_name: values.manager_name, manager_email: values.manager_email, key: key,
        });
        close();
        toast(result.created ? 'Branch created.' : 'That branch was already created.', 'ok');
        await R.refreshWorkspaces();
        await R.reload();
        if (result.invite_error) {
          toast('The branch was created, but the invitation was not sent: ' + result.invite_error + ' Use Invite on the branch.', 'err');
        } else if (result.invitation) {
          showInviteLink(result.invitation.email, result.invitation);
        }
      },
    });
  }

  R.screens.group = {
    render: async function (view) {
      var data = await api('/group/dashboard');

      if (!data.is_group_owner && !data.is_branch_viewer) {
        // Only someone who can actually create one is offered the button —
        // a Branch Manager (or any non-owner) typing #/group by hand used to
        // get a "Create a group" the server then refused with a 403.
        if (!R.can('group.manage')) {
          view.innerHTML = head('Group dashboard', 'A consolidated view across every branch of a group.') +
            card(null, R.emptyState(
              'Nothing to show here',
              'The group dashboard belongs to the group’s owner. Your own branch’s numbers are on the Command Center.',
              '<a class="btn" href="#/dashboard">Go to Command Center</a>'
            ));
          return;
        }
        view.innerHTML = head('Group dashboard', 'A consolidated view across every branch workspace you own.') +
          card(null, R.emptyState(
            'You do not own a group yet',
            'A group rolls up collections, buyers, overdue and GDV across several branch workspaces you own — Mshel Abuja, Mshel Lagos, Mshel Kano under one Mshel Homes Group, for example.',
            R.hasFeature('groupDashboards')
              ? '<button class="btn primary" id="btn-create-group">Create a group</button>'
              : '<span class="plan-lock-line">' + R.lockLine('groupDashboards', 'Group and multi-company dashboards') + '</span>'
          ));

        var createGroupButton = R.qs('#btn-create-group', view);
        if (!createGroupButton) return;
        createGroupButton.addEventListener('click', function () {
          R.modal({
            title: 'Create a group',
            body: '<div class="field"><label for="grp-name">Group name</label>' +
              '<input class="input" id="grp-name" name="name" required placeholder="Mshel Homes Group"></div>',
            submitLabel: 'Create',
            onSubmit: async function (form, close) {
              await api.post('/group', { name: R.values(form).name });
              close();
              toast('Group created.', 'ok');
              R.reload();
            },
          });
        });
        return;
      }

      var isOwner = data.is_group_owner;
      var totals = data.totals;
      var branches = data.branches;
      var branchIds = branches.map(function (b) { return b.branch_id; });
      // Candidates for "Add branch": workspaces this person owns outright
      // that are not already rolled into this group. me.workspaces (from
      // GET /auth/me, already loaded into RE.state.user) is the same list
      // the workspace switcher itself draws from — no second fetch needed.
      var ownedElsewhere = (R.state.user.workspaces || []).filter(function (w) {
        return w.role === 'owner' && branchIds.indexOf(w.team_id) === -1;
      });

      // Owner-only grant management, fetched alongside the dashboard rather
      // than gating a second screen on it — a group owner managing who can
      // see which branch is a small enough list to belong right here.
      var grants = isOwner ? await api('/group/access') : [];

      view.innerHTML = head('Group dashboard',
          (isOwner ? 'Consolidated across ' : 'Granted access to ') + branches.length +
          (branches.length === 1 ? ' branch.' : ' branches.'),
          isOwner
            ? R.ctl('branch.create', '<button class="btn primary" id="btn-create-branch">Create branch</button>') +
              ' <button class="btn-quiet" id="btn-add-branch">Add branch</button>'
            : '') +

        (isOwner ? uncountedNote(ownedElsewhere, data) : '') +

        '<div class="grid cols-4 mb-2">' +
          stat('Total buyers', String(totals.total_buyers)) +
          stat('Total collections', naira(totals.collected_total), {
            tone: 'moss',
            notes: escrowNotes(totals.collected_total_in_escrow, totals.in_escrow_unmatched, totals.in_escrow_unmatched_label),
          }) +
          stat('Total overdue', naira(totals.receivables_overdue), { tone: totals.receivables_overdue ? 'clay' : null }) +
          stat('Total GDV', naira(totals.gross_development_value)) +
        '</div>' +

        card('By branch', table(
          [{ label: 'Branch' }, { label: 'Buyers', num: true, hideMobile: true },
            { label: 'Collected', num: true }, { label: 'Overdue', num: true },
            { label: 'GDV', num: true, hideMobile: true }].concat(isOwner ? [{ label: '' }] : []),
          branches,
          function (b) {
            return '<tr>' +
              '<td class="cell-primary">' + esc(b.name) + (isOwner ? branchStateLines(b) : '') +
                '<div class="cell-meta show-mobile">' + R.plural(b.total_buyers, 'buyer') + '</div></td>' +
              '<td class="num hide-mobile">' + b.total_buyers + '</td>' +
              '<td class="num moss"><div class="cell-meta show-mobile">Collected</div>' + naira(b.collected_total) +
                (b.collected_total_in_escrow > 0 ? '<div class="page-sub">of which ' + naira(b.collected_total_in_escrow) + ' in escrow</div>' : '') +
                (b.in_escrow_unmatched > 0 ? '<div class="page-sub">' + naira(b.in_escrow_unmatched) + ' in escrow, not matched to a recorded payment</div>' : '') + '</td>' +
              '<td class="num ' + (b.receivables_overdue ? 'clay' : 'muted') + '"><div class="cell-meta show-mobile">Overdue</div>' + naira(b.receivables_overdue) + '</td>' +
              '<td class="num hide-mobile">' + naira(b.gross_development_value) + '</td>' +
              (isOwner ? '<td class="right nowrap people-actions">' +
                '<button class="btn-quiet" data-branch-invite="' + esc(b.branch_id) + '" data-name="' + esc(b.name) + '">Invite</button> ' +
                '<button class="btn-quiet" data-branch-managers="' + esc(b.branch_id) + '" data-name="' + esc(b.name) + '">Managers</button> ' +
                (b.invitation ? R.ctl('branch.revokeInvite', '<button class="btn-quiet" data-revoke-invite="' + esc(b.branch_id) + '" data-member="' + esc(b.invitation.member_id) + '" data-person="' + esc(b.invitation.email) + '">Revoke invite</button>') + ' ' : '') +
                R.ctl('branch.archive', '<button class="btn-quiet" data-archive-branch="' + esc(b.branch_id) + '" data-name="' + esc(b.name) + '">Archive</button>') + ' ' +
                '<button class="btn-quiet" data-remove-branch="' + esc(b.branch_id) + '" data-name="' + esc(b.name) + '">Remove</button></td>' : '') +
            '</tr>';
          },
          { cards: true, emptyTitle: 'No branches yet', emptyHint: isOwner ? 'Create a branch, or add a workspace you already own.' : 'Nothing has been granted to you yet.' }
        ), { flush: true }) +

        (isOwner ? notCountedCard(data) : '') +

        (isOwner ? card('Branch access',
          '<p class="field-hint mb-1">Give someone read-only access to one branch’s numbers on this dashboard, without making them a member of that branch’s own team.</p>' +
          '<button class="btn-quiet mb-1" id="btn-grant-access">Grant access</button>' +
          table(
            [{ label: 'Person' }, { label: 'Branch' }, { label: '' }],
            grants,
            function (g) {
              return '<tr>' +
                '<td class="cell-primary wrap-any">' + esc(g.user_name || g.user_email || g.user_id) + '</td>' +
                '<td>' + esc(g.branch_name || '') +
                  (g.status === 'invited' ? '<div class="page-sub">' + (g.invitation_expired ? 'Link expired — send a new one' : 'Waiting for them to open the link') + '</div>' : '') + '</td>' +
                '<td class="right">' + (g.status === 'invited'
                  ? '<button class="btn-quiet" data-withdraw-access="' + esc(g.id) + '" data-person="' + esc(g.user_email || '') + '">Withdraw</button>'
                  : '<button class="btn-quiet" data-revoke-access="' + esc(g.team_id) + '" data-user="' + esc(g.user_id) + '" data-person="' + esc(g.user_name || g.user_email || '') + '">Revoke</button>') + '</td>' +
              '</tr>';
            },
            { emptyTitle: 'Nobody has been granted branch access', emptyHint: 'Everyone else sees only the branch they already belong to.' }
          ), { flush: true }) : '');

      if (!isOwner) return;

      var createBranchButton = R.qs('#btn-create-branch', view);
      if (createBranchButton) createBranchButton.addEventListener('click', function () { createBranchModal(data.groups); });

      R.onClick(view, '[data-add-workspace]', async function (button) {
        var teamId = button.dataset.addWorkspace;
        R.modal({
          title: 'Add ' + button.dataset.name + ' to the group?',
          body:
            (data.groups.length > 1
              ? '<div class="field"><label for="aw-group">Group</label><select class="select" id="aw-group" name="group_id">' +
                  data.groups.map(function (g) { return '<option value="' + esc(g.id) + '">' + esc(g.name) + '</option>'; }).join('') +
                '</select></div>'
              : '') +
            '<p class="field-hint">Its totals join this dashboard. Its buyers, payments and documents stay where they are.</p>',
          submitLabel: 'Add to group',
          onSubmit: async function (form, close) {
            await api.post('/group/branches', { group_id: R.values(form).group_id || data.groups[0].id, team_id: teamId });
            close();
            toast('Branch added.', 'ok');
            R.reload();
          },
        });
      });

      R.onClick(view, '[data-archive-branch]', async function (button) {
        var ok = await R.confirm({
          title: 'Archive ' + button.dataset.name + '?',
          message: 'It leaves the group totals and the workspace switcher, its staff can no longer sign in to it, waiting invitations stop working and scheduled messages pause. ' +
            'Nothing is deleted: restore it from the Bin.',
          confirmLabel: 'Archive',
        });
        if (!ok) return;
        await api('/group/branches/' + button.dataset.archiveBranch + '/archive', { method: 'POST' });
        toast('Branch archived.', 'ok');
        await R.refreshWorkspaces();
        R.reload();
      });

      R.onClick(view, '[data-revoke-invite]', async function (button) {
        var ok = await R.confirm({
          title: 'Revoke the invitation?',
          message: 'The link sent to ' + button.dataset.person + ' will stop working. The branch stays, and you can invite again.',
          confirmLabel: 'Revoke',
        });
        if (!ok) return;
        await api('/group/branches/' + button.dataset.revokeInvite + '/invitations/' + button.dataset.member, { method: 'DELETE' });
        toast('Invitation revoked.', 'ok');
        R.reload();
      });

      R.qs('#btn-add-branch', view).addEventListener('click', function () {
        if (!ownedElsewhere.length) {
          return toast('Every workspace you own is already a branch of this group.', 'err');
        }
        R.modal({
          title: 'Add branch',
          body: '<div class="field"><label for="grp-branch">Workspace</label>' +
            '<select class="select" id="grp-branch" name="team_id">' +
              ownedElsewhere.map(function (w) {
                return '<option value="' + esc(w.team_id) + '">' + esc(w.name) + '</option>';
              }).join('') +
            '</select></div>' +
            '<p class="field-hint">The branch keeps its own buyers, payments and documents — only its totals join this dashboard.</p>',
          submitLabel: 'Add',
          onSubmit: async function (form, close) {
            await api.post('/group/branches', { group_id: data.groups[0].id, team_id: R.values(form).team_id });
            close();
            toast('Branch added.', 'ok');
            R.reload();
          },
        });
      });

      // Branch managers (migrations/097): a full team invite into ONE branch,
      // through the same invite flow as the branch's own team settings.
      R.onClick(view, '[data-branch-invite]', async function (button) {
        var teamId = button.dataset.branchInvite;
        R.modal({
          title: 'Invite into ' + button.dataset.name,
          body:
            '<div class="field"><label for="bi-email">Email</label>' +
              '<input class="input" id="bi-email" name="email" type="email" required placeholder="name@example.com"></div>' +
            '<div class="field"><label for="bi-role">Role</label>' +
              '<select class="select" id="bi-role" name="role">' +
                [['branch_manager', 'Branch Manager'], ['sales_director', 'Head of Sales'], ['sales_rep', 'Sales Executive'],
                  ['collections', 'Collections Officer'], ['documentation', 'Documentation Officer']].map(function (r) {
                  return '<option value="' + r[0] + '">' + esc(r[1]) + '</option>';
                }).join('') +
              '</select></div>' +
            '<p class="field-hint">They join this branch only — never the group dashboard or any other branch. ' +
              'They join by opening a seven-day invitation link, which we email and also show you to send yourself. ' +
              'A Branch Manager starts with buyers, reservations and collections switched on; change that under Managers.</p>',
          submitLabel: 'Send invite',
          onSubmit: async function (form, close) {
            var values = R.values(form);
            var result = await api.post('/group/branches/' + teamId + '/invite', { email: values.email, role: values.role });
            close();
            showInviteLink(values.email, result);
          },
        });
      });

      R.onClick(view, '[data-branch-managers]', async function (button) {
        var teamId = button.dataset.branchManagers;
        var data = await api('/group/branches/' + teamId + '/managers');
        var panel = R.modal({
          title: 'Branch Managers — ' + button.dataset.name,
          body: data.managers.length
            ? data.managers.map(function (m) {
                var on = m.permissions.filter(function (p) { return p.enabled; }).map(function (p) { return p.label; });
                return '<div class="flex-row justify-between gap-10 mb-2">' +
                  '<div><b>' + esc(m.full_name || m.email) + '</b> ' + badge(m.status) +
                    '<div class="page-sub">' + esc(on.length ? on.join(', ') : 'Base access only') + '</div></div>' +
                  '<button class="btn-quiet" type="button" data-edit-manager="' + esc(m.id) + '">Permissions</button>' +
                '</div>';
              }).join('')
            : '<p class="muted">No Branch Manager in this branch yet. Use Invite to appoint one.</p>',
        });
        R.qsa('[data-edit-manager]', panel.root).forEach(function (editButton) {
          editButton.addEventListener('click', async function () {
            var manager = data.managers.filter(function (m) { return m.id === editButton.dataset.editManager; })[0];
            panel.close();
            await openBranchPermissionsModal({
              name: manager.full_name || manager.email,
              permissions: manager.permissions,
              save: function (toggles) {
                return api.patch('/group/branches/' + teamId + '/managers/' + manager.id, { permissions: toggles });
              },
            });
          });
        });
      });

      R.onClick(view, '[data-remove-branch]', async function (button) {
        var ok = await R.confirm({
          title: 'Remove ' + button.dataset.name + '?',
          message: 'This branch keeps every buyer, payment and document, and its people keep their access. It stops being counted in this group’s totals, ' +
            'and a Branch Manager invitation still waiting stops working.',
          confirmLabel: 'Remove',
        });
        if (!ok) return;
        await api('/group/branches/' + button.dataset.removeBranch, { method: 'DELETE' });
        toast('Branch removed from the group.', 'ok');
        R.reload();
      });

      R.qs('#btn-grant-access', view).addEventListener('click', function () {
        R.modal({
          title: 'Grant branch access',
          body: '<div class="field"><label for="grp-access-branch">Branch</label>' +
            '<select class="select" id="grp-access-branch" name="team_id">' +
              branches.map(function (b) {
                return '<option value="' + esc(b.branch_id) + '">' + esc(b.name) + '</option>';
              }).join('') +
            '</select></div>' +
            '<div class="field"><label for="grp-access-email">Person’s email</label>' +
            '<input class="input" id="grp-access-email" name="email" type="email" required placeholder="name@example.com"></div>' +
            '<p class="field-hint">They get access only by opening an invitation link, which we email and also show you to send yourself. ' +
              'It works once and expires in 7 days. It gives them no role and no ability to act inside the branch — only its numbers on this dashboard.</p>',
          submitLabel: 'Send link',
          onSubmit: async function (form, close) {
            var values = R.values(form);
            var result = await api.post('/group/branches/' + values.team_id + '/access', { email: values.email });
            close();
            R.reload();
            showInviteLink(values.email, result);
          },
        });
      });

      R.onClick(view, '[data-withdraw-access]', async function (button) {
        var ok = await R.confirm({
          title: 'Withdraw the invitation?',
          message: 'The link sent to ' + button.dataset.person + ' will stop working.',
          confirmLabel: 'Withdraw',
        });
        if (!ok) return;
        await api('/group/access/invitations/' + button.dataset.withdrawAccess, { method: 'DELETE' });
        toast('Invitation withdrawn.', 'ok');
        R.reload();
      });

      R.onClick(view, '[data-revoke-access]', async function (button) {
        var ok = await R.confirm({
          title: 'Revoke access?',
          message: button.dataset.person + ' will no longer see this branch on their group dashboard.',
          confirmLabel: 'Revoke',
        });
        if (!ok) return;
        await api('/group/branches/' + button.dataset.revokeAccess + '/access/' + button.dataset.user, { method: 'DELETE' });
        toast('Access revoked.', 'ok');
        R.reload();
      });
    },
  };

  /* ══ COMMISSIONS ════════════════════════════════════════════════════════ */
  R.screens.commissions = {
    render: async function (view, params, query) {
      // 'summary' (by rep) and 'performance' need commissions.readAll — a
      // sales rep only ever has commissions.read (their own entries). Landing
      // them on the default they cannot open would 403 the whole screen on
      // the one click most people take to get here (the sidebar link, which
      // carries no ?tab=).
      var tab = query.tab || (R.can('commissions.readAll') ? 'summary' : 'entries');
      if (query.project) projectFilter = query.project;

      if (tab === 'performance') {
        var performance = await api('/commissions/performance');
        view.innerHTML = head('Sales performance', 'Who is selling, and who is collecting.') + commissionTabs(tab) +
          card(null, table(
            [{ label: 'Rep' }, { label: 'Reservations', num: true, hideMobile: true },
              { label: 'This month', num: true, hideMobile: true },
              { label: 'Portfolio', num: true, hideMobile: true }, { label: 'Collected', num: true },
              { label: 'Rate', num: true, hideMobile: true },
              { label: 'At risk', num: true, hideMobile: true }, { label: 'Commission', num: true }],
            performance,
            function (p) {
              return '<tr>' +
                '<td class="cell-primary">' + esc(p.name) + (p.active ? '' : ' <span class="badge none">inactive</span>') + '</td>' +
                '<td class="num hide-mobile">' + p.reservations_total + '</td>' +
                '<td class="num hide-mobile">' + p.reservations_this_month + '</td>' +
                '<td class="num muted hide-mobile">' + nairaShort(p.portfolio_value) + '</td>' +
                '<td class="num moss">' + nairaShort(p.collected) + '</td>' +
                '<td class="num hide-mobile ' + (p.collection_rate >= 70 ? 'moss' : p.collection_rate < 40 ? 'clay' : '') + '">' + p.collection_rate + '%</td>' +
                '<td class="num hide-mobile ' + (p.buyers_at_risk ? 'clay' : 'muted') + '">' + p.buyers_at_risk + '</td>' +
                '<td class="num gold">' + naira(p.commission_earned) + '</td>' +
              '</tr>';
            },
            {
              emptyTitle: 'No sales reps yet',
              emptyHint: 'Add reps in Settings, then assign them to reservations.',
              emptyAction: '<a class="btn-quiet" href="#/settings?tab=team">Go to Settings</a>',
            }
          ), { flush: true });
        return;
      }

      if (tab === 'entries') {
        // FEATURE — joint sales. "My own" regardless of role, same
        // reasoning as the entries list above it — see
        // jointSaleService.myJointSaleCommissions's own header for why
        // this is a split of the SAME rows the entries table already
        // lists, not separate commission money.
        var entriesResults = await Promise.all([
          api('/commissions' + (projectFilter ? '?project_id=' + encodeURIComponent(projectFilter) : '')),
          api('/commissions/joint-sales'),
          api('/projects'),
        ]);
        var entries = entriesResults[0], jointCommissions = entriesResults[1], commissionProjects = entriesResults[2];
        view.innerHTML = head('Commission entries', 'One row per payment. This is where a rep\'s total comes from.') +
          commissionTabs(tab) +
          projectFilterPills(commissionProjects) +
          card(null, table(
            [{ label: 'Date', hideMobile: true }, { label: 'Rep' }, { label: 'Buyer' },
              { label: 'Payment', num: true, hideMobile: true },
              { label: 'Rate', num: true, hideMobile: true }, { label: 'Commission', num: true },
              { label: 'Status' }, { label: '' }],
            entries,
            function (c) {
              var reservation = c.re_reservations || {};
              return '<tr>' +
                '<td class="muted hide-mobile">' + esc(fmtDate(c.created_at)) + '</td>' +
                '<td>' + esc((c.re_sales_reps && c.re_sales_reps.users && (c.re_sales_reps.users.full_name || c.re_sales_reps.users.email)) || '—') + '</td>' +
                '<td class="muted">' + esc((reservation.re_customers && reservation.re_customers.full_name) || '—') + '</td>' +
                '<td class="num muted hide-mobile">' + naira(c.base_amount) + '</td>' +
                '<td class="num muted hide-mobile">' + c.rate + '%</td>' +
                '<td class="num gold">' + naira(c.amount) + '</td>' +
                '<td>' + badge(c.status) + '</td>' +
                // The middle step of accrued → approved → paid (CLAUDE.md:
                // "a director approves, only the owner pays") — until now
                // there was no way to move a row out of 'accrued' short of
                // the owner paying it outright.
                '<td class="right">' + (c.status === 'accrued'
                  ? R.ctl('commission.approve', '<button class="btn-quiet" data-approve="' + esc(c.id) + '">Approve</button>')
                  : '') + '</td>' +
              '</tr>';
            },
            {
              emptyTitle: 'No commission accrued yet',
              emptyHint: 'Commission accrues when a payment lands against a reservation with a rep on it.',
              emptyAction: '<a class="btn-quiet" href="#/payments">Go to Payments</a>',
            }
          ), { flush: true }) +

          // FEATURE — joint sales. Only rendered once there is something to
          // show — a rep who has never been tagged as a co-seller on a deal
          // sees nothing extra here, same "no card for zero rows" rule the
          // rest of this screen already follows.
          (jointCommissions.length
            ? '<div class="mt-2">' + card('Joint sale commissions', table(
                [{ label: 'Buyer' }, { label: 'Unit', hideMobile: true }, { label: 'Total commission', num: true, hideMobile: true },
                  { label: 'Your split', num: true }, { label: 'Your share', num: true }],
                jointCommissions,
                function (jc) {
                  return '<tr>' +
                    '<td class="cell-primary">' + esc(jc.customer_name || '—') + '</td>' +
                    '<td class="muted hide-mobile">' + esc(jc.unit_number || '—') + '</td>' +
                    '<td class="num muted hide-mobile">' + naira(jc.total_amount) + '</td>' +
                    '<td class="num muted">' + jc.split_percentage + '%</td>' +
                    '<td class="num gold">' + naira(jc.your_share) + '</td>' +
                  '</tr>';
                }
              ), { flush: true }) + '</div>'
            : '');

        R.qsa('[data-approve]', view).forEach(function (button) {
          button.addEventListener('click', async function () {
            var confirmed = await R.confirm({
              title: 'Approve commission',
              message: 'Approve this commission for payout? The owner still has to mark it paid.',
              confirmLabel: 'Approve',
            });
            if (!confirmed) return;

            await api.patch('/commissions/status', { ids: [button.dataset.approve], status: 'approved' });
            toast('Commission approved.', 'ok');
            R.reload();
          });
        });

        wireProjectFilterPills(view);
        return;
      }

      var summary = await api('/commissions/summary');
      var totalEarned = summary.reduce(function (s, r) { return s + r.earned; }, 0);
      var totalOwed = summary.reduce(function (s, r) { return s + r.outstanding; }, 0);

      view.innerHTML =
        head('Commissions', 'What each rep has earned, and what is still owed to them.') +
        commissionTabs(tab) +
        '<div class="grid cols-3 mb-2">' +
          stat('Total earned', naira(totalEarned), { tone: 'gold' }) +
          stat('Owed to reps', naira(totalOwed), { tone: totalOwed ? 'gold' : null }) +
          stat('Reps earning', String(summary.length)) +
        '</div>' +

        card(null, table(
          [{ label: 'Rep' }, { label: 'Rate', num: true, hideMobile: true },
            { label: 'Collected on', num: true, hideMobile: true },
            { label: 'Earned', num: true }, { label: 'Owed', num: true },
            { label: 'Paid out', num: true, hideMobile: true }, { label: '' }],
          summary,
          function (r) {
            return '<tr>' +
              '<td class="cell-primary">' + esc(r.name) + '</td>' +
              '<td class="num muted hide-mobile">' + r.commission_rate + '%</td>' +
              '<td class="num muted hide-mobile">' + nairaShort(r.collected_base) + '</td>' +
              '<td class="num gold">' + naira(r.earned) + '</td>' +
              '<td class="num">' + naira(r.outstanding) + '</td>' +
              '<td class="num moss hide-mobile">' + naira(r.paid) + '</td>' +
              '<td class="right">' + (r.outstanding > 0
                ? R.ctl('commission.pay', '<button class="btn-quiet" data-payout="' + esc(r.sales_rep_id) + '" data-name="' + esc(r.name) + '">Mark paid</button>')
                : '') + '</td>' +
            '</tr>';
          },
          {
            emptyTitle: 'No commission yet',
            emptyHint: 'Set a rate on each rep in Settings, then assign them to reservations.',
            emptyAction: '<a class="btn-quiet" href="#/settings?tab=team">Go to Settings</a>',
          }
        ), { flush: true });

      R.qsa('[data-payout]', view).forEach(function (button) {
        button.addEventListener('click', async function () {
          var confirmed = await R.confirm({
            title: 'Mark commission paid',
            message: 'Mark everything currently owed to ' + button.dataset.name + ' as paid out? This does not move any money — it records that you have.',
            confirmLabel: 'Mark as paid',
          });
          if (!confirmed) return;

          var entries = await api('/commissions?sales_rep_id=' + button.dataset.payout);
          var ids = entries.filter(function (e) { return e.status === 'accrued' || e.status === 'approved'; })
            .map(function (e) { return e.id; });
          if (!ids.length) return toast('Nothing outstanding.', 'err');

          var result = await api.patch('/commissions/status', { ids: ids, status: 'paid' });
          toast('Marked ' + naira(result.total) + ' as paid.', 'ok');
          R.reload();
        });
      });
    },
  };

  function commissionTabs(active) {
    // 'By rep' and 'Performance' both need commissions.readAll, which a
    // sales rep never has — offering a tab that always 403s on click is the
    // same bug as landing on one by default.
    var canReadAll = R.can('commissions.readAll');
    var tabs = canReadAll
      ? [['summary', 'By rep'], ['entries', 'Entries'], ['performance', 'Performance']]
      : [['entries', 'Entries']];
    return '<div class="filter-row">' +
      tabs.map(function (t) {
        return '<a class="pill' + (active === t[0] ? ' is-on' : '') + '" href="#/commissions?tab=' + t[0] + '">' + t[1] + '</a>';
      }).join('') +
    '</div>';
  }

  /* ══ REPORTS ════════════════════════════════════════════════════════════ */
  var LEGAL_CASE_STATUSES = [
    ['active', 'Active'], ['settled', 'Settled'], ['judgment_obtained', 'Judgment obtained'],
    ['withdrawn', 'Withdrawn'], ['closed', 'Closed'],
  ];

  // SECTION 8 — owner only (legal.manage), the entry point PATCH
  // /legal-cases/:id has in this app: lawyer details, status, settlement,
  // and a download link for whichever demand letter(s) have been generated
  // for this reservation (documentService.getDownloadUrl, reused as-is).
  async function manageLegalCaseModal(caseId) {
    var legalCase = await api('/legal-cases/' + caseId);

    R.modal({
      title: 'Legal case — ' + (legalCase.re_customers ? legalCase.re_customers.full_name : 'buyer'),
      wide: true,
      body:
        (legalCase.demand_letters && legalCase.demand_letters.length
          ? '<p class="field-hint">' +
              legalCase.demand_letters.map(function (d) {
                return R.ctl('document.download', '<button type="button" class="btn-quiet" data-download-doc="' + esc(d.id) + '">Download demand letter (' +
                  esc(fmtDate(d.generated_at)) + ')</button>');
              }).join(' ') +
            '</p>'
          // The letter is prepared after the case is opened (audit C1-L12), so "none
          // yet" can mean "still being prepared" as well as "failed".
          : '<p class="field-hint">No demand letter yet. It may still be being prepared; if it does not appear, generate it here. ' +
              '<button type="button" class="btn-quiet" data-generate-demand-letter>Generate demand letter</button></p>') +
        '<div class="field"><label for="lc-status">Status</label>' +
          '<select class="select" id="lc-status" name="status">' +
            options(LEGAL_CASE_STATUSES.map(function (s) { return { id: s[0], name: s[1] }; }), 'id', 'name', legalCase.status) +
          '</select></div>' +
        '<div class="field-row">' +
          '<div class="field"><label for="lc-lawyer-name">Lawyer name</label>' +
            '<input class="input" id="lc-lawyer-name" name="lawyer_name" value="' + esc(legalCase.lawyer_name || '') + '"></div>' +
          '<div class="field"><label for="lc-lawyer-phone">Lawyer phone</label>' +
            '<input class="input" id="lc-lawyer-phone" name="lawyer_phone" value="' + esc(legalCase.lawyer_phone || '') + '"></div>' +
        '</div>' +
        '<div class="field"><label for="lc-lawyer-email">Lawyer email</label>' +
          '<input class="input" id="lc-lawyer-email" name="lawyer_email" type="email" value="' + esc(legalCase.lawyer_email || '') + '"></div>' +
        '<div class="field-row">' +
          '<div class="field"><label for="lc-settlement-amount">Settlement amount</label>' +
            '<div class="input-money"><input class="input" id="lc-settlement-amount" name="settlement_amount" type="text" inputmode="decimal" autocomplete="off" spellcheck="false" data-money value="' + esc(legalCase.settlement_amount || '') + '"></div></div>' +
          '<div class="field"><label for="lc-settlement-date">Settlement date</label>' +
            '<input class="input" id="lc-settlement-date" name="settlement_date" type="date" value="' + esc((legalCase.settlement_date || '').slice(0, 10)) + '"></div>' +
        '</div>' +
        '<div class="field"><label for="lc-notes">Notes</label>' +
          '<textarea class="input" id="lc-notes" name="notes" rows="3">' + esc(legalCase.notes || '') + '</textarea></div>',
      submitLabel: 'Save',
      onSubmit: async function (form, close) {
        var v = R.values(form);
        await api.patch('/legal-cases/' + caseId, {
          status: v.status,
          lawyer_name: v.lawyer_name || null,
          lawyer_phone: v.lawyer_phone || null,
          lawyer_email: v.lawyer_email || null,
          // blank clears it; zero is a real settlement; anything else is judged as typed (amount.js)
          settlement_amount: window.AmountRule.parse(v.settlement_amount, { required: false, allowZero: true }),
          settlement_date: v.settlement_date || null,
          notes: v.notes || null,
        });
        close();
        toast('Legal case updated.', 'ok');
      },
    });

    R.onClick(R.el('overlay'), '[data-download-doc]', async function (button) {
      var result = await api('/documents/' + button.dataset.downloadDoc + '/download');
      await R.openRemoteFile(result.download_url, result.file_name);
    });
    R.onClick(R.el('overlay'), '[data-generate-demand-letter]', async function (button) {
      await api.post('/legal-cases/' + caseId + '/demand-letter', {});
      button.parentNode.textContent = 'The demand letter is being prepared. Reopen this case in a minute or two to download it.';
    });
  }

  var FINANCING_STATUSES = [
    ['pending', 'Pending'], ['submitted', 'Submitted'], ['under_review', 'Under review'],
    ['approved', 'Approved'], ['rejected', 'Rejected'], ['disbursed', 'Disbursed'],
  ];

  // SECTION 9 — owner only (financing.manage). No GET /financing-requests/:id
  // route exists (the spec's own route list has none) — the row already
  // sitting in the Reports screen's fetched list is enough to populate this.
  async function manageFinancingModal(id, requests) {
    var request = requests.find(function (r) { return r.id === id; });
    if (!request) return;

    R.modal({
      title: 'Financing request — ' + (request.re_customers ? request.re_customers.full_name : 'buyer'),
      body:
        '<p class="field-hint">' + esc(request.bank_name) + ' · ' + esc(naira(request.amount_requested)) +
          (request.notes ? '<br>' + esc(request.notes) : '') + '</p>' +
        '<div class="field"><label for="fr-status">Status</label>' +
          '<select class="select" id="fr-status" name="status">' +
            options(FINANCING_STATUSES.map(function (s) { return { id: s[0], name: s[1] }; }), 'id', 'name', request.status) +
          '</select></div>' +
        '<div class="field"><label for="fr-reference">Bank reference</label>' +
          '<input class="input" id="fr-reference" name="bank_reference" value="' + esc(request.bank_reference || '') + '"></div>' +
        '<div class="field"><label for="fr-notes">Notes</label>' +
          '<textarea class="input" id="fr-notes" name="notes" rows="3">' + esc(request.notes || '') + '</textarea></div>',
      submitLabel: 'Save',
      onSubmit: async function (form, close) {
        var v = R.values(form);
        await api.patch('/financing-requests/' + id, {
          status: v.status,
          bank_reference: v.bank_reference || null,
          notes: v.notes || null,
        });
        close();
        toast('Financing request updated.', 'ok');
      },
    });
  }

  var LEADERBOARD_PERIODS = ['this_month', 'last_3_months', 'this_year', 'all_time'];
  var LEADERBOARD_PERIOD_LABELS = { this_month: 'This month', last_3_months: 'Last 3 months', this_year: 'This year', all_time: 'All time' };
  // Column key -> [label shown in the "Sort by" pill, comparator]. Every
  // comparator sorts DESCENDING (highest first) except default_rate, where
  // lower is better — sorting a "default rate" column ascending-by-default
  // would put the worst-performing rep on top, the opposite of every other
  // column here.
  var LEADERBOARD_SORTS = {
    total_collected: ['Collected', function (a, b) { return b.total_collected - a.total_collected; }],
    total_contracted: ['Contracted', function (a, b) { return b.total_contracted - a.total_contracted; }],
    deals_closed: ['Deals closed', function (a, b) { return b.deals_closed - a.deals_closed; }],
    collection_rate: ['Collection rate', function (a, b) { return b.collection_rate - a.collection_rate; }],
    default_rate: ['Default rate', function (a, b) { return a.default_rate - b.default_rate; }],
    commission_earned: ['Commission earned', function (a, b) { return b.commission_earned - a.commission_earned; }],
  };
  var leaderboardSort = 'total_collected'; // module-level: survives a sort-pill click's local re-render, resets on navigation away like projectFilter above

  // SECTION 4 (feature expansion) — recovery playbook. One row per
  // escalation stage: the observed numbers once there is enough evidence,
  // the same "not enough data yet" wording the commissioning spec itself
  // asked for while there isn't. "Observed", not "predicted" — this is a
  // historical rate, never a forecast, per that spec's own safeguard.
  function recoveryPlaybookRow(s) {
    if (!s.has_enough_data) {
      return '<div class="card-section">' +
        '<b>' + esc(s.escalation_label) + '</b>' +
        '<p class="page-sub mb-0 mt-1">Not enough data yet (' + s.sample_size + ' of 10 needed) — ' +
          'the playbook will populate as your team logs more actions.</p>' +
      '</div>';
    }
    var actionLabel = s.best_action_type ? s.best_action_type.replace(/_/g, ' ') : null;
    return '<div class="card-section">' +
      '<div class="flex-row justify-between gap-10">' +
        '<b>' + esc(s.escalation_label) + '</b>' +
        '<span class="mono">' + Math.round(s.recovery_rate * 100) + '% observed recovery rate</span>' +
      '</div>' +
      '<p class="page-sub mb-0 mt-1">' +
        (s.avg_days_to_recovery != null ? 'Average recovery: ' + s.avg_days_to_recovery + ' day(s) after contact. ' : '') +
        (s.best_channel ? 'Best channel: ' + esc(s.best_channel.charAt(0).toUpperCase() + s.best_channel.slice(1)) + '. ' : '') +
        (actionLabel ? 'Best action: ' + esc(actionLabel.charAt(0).toUpperCase() + actionLabel.slice(1)) + '.' : '') +
      '</p>' +
    '</div>';
  }

  // SECTION 5 (feature expansion) — developer DNA profile. One row per
  // metric; the peer figure only ever appears once peer_benchmark.eligible
  // (5+ other workspaces have their own row) — never one other workspace's
  // own number, always the anonymized platform-wide average.
  var DNA_METRICS = [
    ['avg_buyer_default_rate', 'Buyer default rate', function (v) { return Math.round(v * 100) + '%'; }],
    ['milestone_completion_rate', 'Construction milestone completion', function (v) { return Math.round(v * 100) + '%'; }],
    ['promise_kept_rate', 'Promise kept rate', function (v) { return Math.round(v * 100) + '%'; }],
    ['restructuring_rate', 'Buyers who restructure', function (v) { return Math.round(v * 100) + '%'; }],
    ['avg_days_reservation_to_allocation_letter', 'Days to allocation letter', function (v) { return Math.round(v); }],
    ['avg_credit_score', 'Average buyer credit score', function (v) { return Math.round(v); }],
    // Beside the credit-score average, not instead of it: the average keeps its
    // history and its peer benchmark. Absent until a workspace has 10 rated buyers.
    ['stress_elevated_share', 'Rated buyers at Elevated or Critical payment stress', function (v) { return Math.round(v * 100) + '%'; }],
    ['rep_gini_coefficient', 'Sales rep deal concentration', function (v) { return v.toFixed(2); }],
  ];

  function dnaMetricsHtml(dna, benchmark) {
    var eligible = benchmark && benchmark.eligible;
    return '<div class="grid cols-2">' +
      DNA_METRICS.map(function (m) {
        var key = m[0], label = m[1], format = m[2];
        var value = dna[key];
        if (value == null) return '';
        var sub = eligible && benchmark.averages[key] != null
          ? 'Similar developers: ' + format(benchmark.averages[key])
          : null;
        return stat(label, format(value), sub ? { sub: sub } : undefined);
      }).join('') +
    '</div>' +
    (eligible ? '' : '<p class="page-sub mt-2 mb-0">Compared against similar developers once ' +
      benchmark.min_required + ' or more workspaces on the platform have their own profile ' +
      '(' + benchmark.peer_count + ' so far).</p>');
  }

  function leaderboardTableHtml(rows) {
    var sorted = rows.slice().sort(LEADERBOARD_SORTS[leaderboardSort][1]);
    return table(
      [{ label: 'Rank' }, { label: 'Rep' }, { label: 'Deals closed', num: true, hideMobile: true },
        { label: 'Contracted', num: true, hideMobile: true }, { label: 'Collected', num: true },
        { label: 'Collection rate', num: true, hideMobile: true }, { label: 'Default rate', num: true, hideMobile: true },
        { label: 'Commission earned', num: true }],
      sorted,
      function (r, i) {
        return '<tr>' +
          '<td class="muted">' + (i + 1) + '</td>' +
          '<td class="cell-primary">' + esc(r.name) + (r.active ? '' : ' <span class="muted">(inactive)</span>') + '</td>' +
          '<td class="num hide-mobile">' + r.deals_closed + '</td>' +
          '<td class="num hide-mobile">' + nairaShort(r.total_contracted) + '</td>' +
          '<td class="num moss">' + nairaShort(r.total_collected) + '</td>' +
          '<td class="num hide-mobile ' + (r.collection_rate >= 70 ? 'moss' : r.collection_rate < 40 ? 'clay' : '') + '">' + r.collection_rate + '%</td>' +
          '<td class="num hide-mobile ' + (r.default_rate > 10 ? 'clay' : '') + '">' + r.default_rate + '%</td>' +
          '<td class="num gold">' + nairaShort(r.commission_earned) + '</td>' +
        '</tr>';
      },
      { emptyTitle: 'No sales reps with reservations in this period' }
    );
  }

  // SECTION 13 — the same 31-day figures the backend hands back
  // (bucketPaymentsByDayOfMonth), rendered 7-wide. Color intensity buckets
  // into 5 fixed classes rather than an inline style — this app's CSP has no
  // 'unsafe-inline' in style-src (see R.applyDynamicStyles's own comment
  // elsewhere in this file), so a computed color can't be a style attribute
  // any more than a computed bar height can.
  function heatmapGrid(heatmap) {
    var days = (heatmap && heatmap.days) || [];
    var max = (heatmap && heatmap.max_amount) || 0;
    if (!max) return R.emptyState('Not enough data yet.', 'Reports will populate as payments are recorded.', null, 'chart');
    return '<div class="heatmap-grid">' +
      days.map(function (d) {
        var bucket = d.amount <= 0 ? 0 : Math.min(4, Math.ceil((d.amount / max) * 4));
        return '<div class="hm-cell hm-' + bucket + '" title="Day ' + d.day + ': ' + esc(naira(d.amount)) + ' across ' + R.plural(d.count, 'payment') + '">' +
          '<span class="hm-day">' + d.day + '</span>' +
        '</div>';
      }).join('') +
    '</div>' +
    '<div class="page-sub mt-1">Darker = more collected on that day of the month, historically.</div>';
  }

  // SECTION 12 — mirrors routes/reports.js's CUSTOM_REPORT_FIELDS exactly
  // (key, label). Static on both ends, so duplicating the list here is a
  // fixed, one-time cost rather than an endpoint whose only job would be
  // handing back an array that never changes at runtime.
  var CUSTOM_REPORT_FIELD_OPTIONS = [
    ['buyer_name', 'Buyer name'], ['email', 'Email'], ['phone', 'Phone'],
    ['unit_number', 'Unit number'], ['project_name', 'Project name'],
    ['total_contracted', 'Total contracted'], ['total_paid', 'Total paid'],
    ['balance', 'Balance'], ['overdue_amount', 'Overdue amount'],
    ['payment_status', 'Outright status'], ['payment_stress', 'Payment stress'], ['sales_rep_name', 'Sales rep name'],
    ['reservation_date', 'Reservation date'], ['last_payment_date', 'Last payment date'],
    ['next_due_date', 'Next due date'], ['escalation_stage', 'Escalation stage'],
    ['referral_code', 'Referral code'],
  ];
  var CUSTOM_REPORT_DEFAULT_FIELDS = CUSTOM_REPORT_FIELD_OPTIONS.map(function (f) { return f[0]; });

  // PROMPT 7 — Financial Reconciliation. Not a literal tab (this screen has
  // no tab system at all — see the Reports render() below, one continuous
  // scroll of card() sections gated by permission, same as every report
  // beside it), so this is a card in that same scroll rather than a new UI
  // pattern introduced for one feature.
  function reconciliationItemsTable(items) {
    return table(
      [{ label: 'Reference' }, { label: 'Archta amount', num: true }, { label: 'Provider amount', num: true },
        { label: 'Status' }, { label: 'Notes' }],
      items || [],
      function (item) {
        return '<tr>' +
          '<td class="mono">' + esc(item.provider_reference || '—') + '</td>' +
          '<td class="num">' + (item.archta_amount != null ? naira(item.archta_amount) : '—') + '</td>' +
          '<td class="num">' + (item.provider_amount != null ? naira(item.provider_amount) : '—') + '</td>' +
          '<td>' + badge(item.status) + '</td>' +
          '<td class="muted">' + esc(item.notes || '') + '</td>' +
        '</tr>';
      },
      { emptyTitle: 'No items on this run' }
    );
  }

  async function viewReconciliationRunModal(runId) {
    var run = await api('/reports/reconciliation/runs/' + runId);
    R.modal({
      title: (run.provider === 'paystack' ? 'Paystack' : 'Bank transfer') + ' reconciliation — '
        + fmtDate(run.period_start) + ' to ' + fmtDate(run.period_end),
      wide: true,
      body:
        '<div class="grid cols-3 mb-2">' +
          stat('Status', run.status === 'clean' ? 'Clean' : 'Discrepancies', { tone: run.status === 'clean' ? 'moss' : 'clay' }) +
          stat('Archta total', naira(run.archta_total)) +
          stat('Provider total', naira(run.provider_total)) +
        '</div>' +
        reconciliationItemsTable(run.items),
      // No submitLabel/onSubmit — read-only, so the modal's built-in
      // Cancel-only behavior (relabelled) is exactly right: nothing to
      // submit, just a way to close it.
      cancelLabel: 'Close',
    });
  }

  function reconciliationRunsTable(runs) {
    if (!runs || !runs.length) return '<p class="page-sub">No reconciliation has been run yet.</p>';
    return table(
      [{ label: 'Date' }, { label: 'Provider' }, { label: 'Period' }, { label: 'Matched', num: true },
        { label: 'Unmatched', num: true }, { label: 'Status' }, { label: '' }],
      runs,
      function (r) {
        return '<tr>' +
          '<td class="muted">' + esc(fmtDate(r.created_at)) + '</td>' +
          '<td>' + esc(r.provider === 'paystack' ? 'Paystack' : 'Bank transfer') + '</td>' +
          '<td class="muted">' + esc(fmtDate(r.period_start)) + ' – ' + esc(fmtDate(r.period_end)) + '</td>' +
          '<td class="num">' + r.matched_count + '</td>' +
          '<td class="num">' + r.unmatched_count + '</td>' +
          '<td>' + badge(r.status) + '</td>' +
          '<td class="right"><button class="btn-quiet" data-view-reconciliation="' + esc(r.id) + '">View</button></td>' +
        '</tr>';
      },
      { emptyTitle: 'No reconciliation runs yet' }
    );
  }

  function reconciliationCard(runs, defaultFrom, defaultTo) {
    return card('Reconciliation',
      '<p class="page-sub mb-2">Match Archta\'s own payment ledger against what actually settled — Paystack\'s ' +
        'own transaction list, or an uploaded bank statement.</p>' +
      '<div class="flex-row gap-10 align-end flex-wrap mb-2">' +
        '<div class="field mb-0"><label for="recon-from">From</label>' +
          '<input class="input" type="date" id="recon-from" value="' + esc(defaultFrom) + '"></div>' +
        '<div class="field mb-0"><label for="recon-to">To</label>' +
          '<input class="input" type="date" id="recon-to" value="' + esc(defaultTo) + '"></div>' +
        '<button class="btn primary" id="btn-run-paystack-reconciliation">Run Paystack reconciliation</button>' +
        '<button class="btn" id="btn-upload-bank-statement">Upload bank statement (CSV)</button>' +
      '</div>' +
      reconciliationRunsTable(runs),
      { flush: true }
    );
  }

  function uploadBankStatementModal() {
    R.modal({
      title: 'Upload bank statement',
      wide: true,
      body:
        '<p class="muted mb-2">Matched by amount and date, within 2 days — a bank statement carries no ' +
          'reference Archta ever generated. Columns: <code>reference</code> (optional), <code>amount</code>, ' +
          '<code>date</code>.</p>' +
        '<div class="field"><label for="recon-file">CSV file</label>' +
          '<input class="input" id="recon-file" type="file" accept=".csv,text/csv"></div>' +
        '<div class="field"><label for="recon-csv">…or paste it</label>' +
          '<textarea class="textarea mono-input" id="recon-csv" name="csv" rows="7" ' +
            'placeholder="reference,amount,date&#10;TRF-0091,500000,2026-09-03"></textarea></div>',
      submitLabel: 'Reconcile',
      onSubmit: async function (form, close) {
        var v = R.values(form);
        if (!v.csv) throw new Error('Paste the statement or choose a file.');
        var run = await api.post('/reports/reconciliation/bank-transfer', { csv: v.csv });
        close();
        toast(run.matched_count + ' matched, ' + run.unmatched_count + ' unmatched.', run.status === 'clean' ? 'ok' : 'err');
        R.reload();
      },
    });

    R.el('recon-file').addEventListener('change', function (e) {
      var file = e.target.files[0];
      if (!file) return;
      var reader = new FileReader();
      reader.onload = function () { R.el('recon-csv').value = reader.result; };
      reader.readAsText(file);
    });
  }

  /* ══ APPROVALS ══════════════════════════════════════════════════════════
   * PROMPT 8 — Unified Approval/Workflow Engine. One queue across every
   * pending request the product currently has (hardship, financing) —
   * restructure and bulk-waive never show up here since they have no
   * separate request/decide step (approvalService.js's own header) and are
   * recorded already resolved, purely for the shared history a specific
   * request's own flow can still show in full (routes/hardshipRequests.js,
   * routes/financingRequests.js) — this screen is deliberately a thin
   * queue, not a second copy of either screen's own rich detail.
   */
  var APPROVAL_TYPE_PERMISSION = {
    erasure: 'erasure.review',
    hardship: 'hardship.review',
    financing: 'financing.manage',
    restructure: 'reservations.restructure',
    bulk_waive: 'payments.waive',
    contact_change: 'contacts.review',
  };
  var APPROVAL_TYPE_LABELS = {
    erasure: 'Data erasure', contact_change: 'Contact details change', hardship: 'Payment pause', financing: 'Bank financing', restructure: 'Plan restructure',
    bulk_waive: 'Bulk waive', payment_plan_modification: 'Payment plan modification',
    joint_sale: 'Joint sale', undo_action: 'Undo action',
  };
  var APPROVER_ROLE_LABELS = { owner: 'Owner', sales_director: 'Sales Director' };
  // What approving does, said before it is done.
  var APPROVE_EFFECTS = {
    hardship: 'The buyer\'s remaining installment dates move back by the months requested and the buyer is told. Nothing owed is forgiven.',
    financing: 'The financing request is marked approved. It changes no installment and moves no money.',
  };

  /* ── Data-erasure requests (NDPR) ──────────────────────────────────────────
   * A buyer asks from the portal; the owner decides here, with a reason, reads
   * a preview of exactly what would go and what would stay, and only then
   * carries it out. Approving erases nothing. Owner only ('erasure.review');
   * the server re-checks, this only decides what is drawn. */
  var ERASURE_STATUS_LABELS = { pending: 'Awaiting your decision', approved: 'Approved, not yet erased' };

  function erasureDecisionModal(row, approve) {
    var buyer = row.buyer.full_name || row.buyer.reference;
    var m = R.modal({
      title: (approve ? 'Approve' : 'Reject') + ' erasure request',
      body:
        '<p class="muted lh-loose">' + esc(buyer) + (approve
          ? '. Approving records your decision and erases nothing yet. You will see a preview of exactly what would be erased and what must be kept before anything happens.'
          : '. The buyer sees your reason in their portal.') + '</p>' +
        '<div class="field"><label for="er-reason">Reason (required)</label>' +
          '<textarea class="textarea" id="er-reason" name="reason" rows="3" required minlength="3" maxlength="1000"></textarea></div>',
      submitLabel: approve ? 'Approve' : 'Reject',
      onSubmit: async function (form, close) {
        var v = R.values(form);
        await api.post('/approvals/' + row.id + (approve ? '/approve' : '/reject'), { reason: v.reason || '' });
        close();
        toast(approve ? 'Approved. Review the preview before erasing.' : 'Rejected.', 'ok');
        R.reload();
      },
    });
    if (!approve) {
      var submit = m.root.querySelector('[type="submit"]');
      if (submit) { submit.classList.remove('primary'); submit.classList.add('danger'); }
    }
  }

  function erasureListHtml(items, empty) {
    if (!items || !items.length) return '<p class="page-sub">' + esc(empty) + '</p>';
    return '<ul class="er-list">' + items.map(function (i) {
      return '<li><span>' + esc(i.label) + (i.reason ? '<span class="er-why">' + esc(i.reason) + '</span>' : '') +
        (i.until ? '<span class="er-why">Kept until ' + esc(fmtDate(i.until)) + '</span>' : '') + '</span>' +
        '<span class="mono">' + (i.count > 1 ? esc(String(i.count)) : '') + '</span></li>';
    }).join('') + '</ul>';
  }

  function erasurePreviewHtml(p, canExecute) {
    var partial = p.mode === 'partial';
    return '<div class="notice ' + (partial ? 'info' : '') + '">' + esc(p.headline) + '</div>' +
      '<p class="mt-2"><b>' + esc(p.buyer.full_name) + '</b> <span class="muted">(' + esc(p.buyer.reference) + ')</span></p>' +
      '<div class="er-section"><div class="er-h">Erased now</div>' +
        erasureListHtml(p.erase_now, 'No personal text was found to erase.') + '</div>' +
      (p.delete_now.length
        ? '<div class="er-section"><div class="er-h">Permanently deleted</div>' + erasureListHtml(p.delete_now, '') + '</div>'
        : '') +
      (p.retained.length
        ? '<div class="er-section"><div class="er-h">Kept, and why</div>' + erasureListHtml(p.retained, '') +
            '<p class="page-sub">The retention period (' + esc(String(p.retention.years)) + ' years from ' + esc(p.retention.basis) +
            ') is a placeholder pending legal advice.</p></div>'
        : '') +
      '<div class="er-section"><div class="er-h">What happens afterwards</div><ul class="er-plain">' +
        p.afterwards.map(function (line) { return '<li>' + esc(line) + '</li>'; }).join('') + '</ul></div>' +
      '<div class="er-section"><div class="er-h">What this cannot do</div><ul class="er-plain">' +
        p.limitations.map(function (line) { return '<li>' + esc(line) + '</li>'; }).join('') + '</ul></div>' +
      (canExecute
        ? '<label class="er-confirm"><input type="checkbox" required> ' +
            'I have read this. I understand it cannot be undone.</label>'
        : '<p class="notice info mt-2">Approve the request first. Erasing is a separate step.</p>');
  }

  async function erasurePreviewModal(row) {
    var preview;
    try { preview = await api('/erasure/' + row.id + '/preview'); }
    catch (err) { toast(err.message, 'err'); return; }
    var canExecute = row.status === 'approved';
    var m = R.modal({
      title: 'Erasure preview',
      wide: true,
      body: erasurePreviewHtml(preview, canExecute),
      submitLabel: canExecute ? (preview.mode === 'hard_delete' ? 'Delete permanently' : 'Erase now') : '',
      cancelLabel: canExecute ? 'Cancel' : 'Close',
      onSubmit: async function (form, close) {
        var result = await api.post('/erasure/' + row.id + '/execute', { confirm: true });
        close();
        toast(result.mode === 'hard_delete'
          ? 'The buyer was permanently deleted.'
          : 'Personal text erased. Their identity stays until ' + fmtDate(result.retention_until) + '.', 'ok');
        R.reload();
      },
    });
    var submit = m.root.querySelector('[type="submit"]');
    if (submit) { submit.classList.remove('primary'); submit.classList.add('danger'); }
  }

  // What a buyer asked to change, current → proposed. The proposed value came
  // from the buyer's portal and nobody has confirmed it is theirs, so the row
  // says to check with them on the contact already on file.
  var CONTACT_FIELD_LABELS = { email: 'Email', phone: 'Phone' };
  function contactChangeDetailHtml(r) {
    if (r.request_type !== 'contact_change' || !r.contact_change) return '';
    var c = r.contact_change;
    return '<div class="page-sub">' + esc(c.buyer_name || 'A buyer') + '</div>' +
      (c.changes || []).map(function (ch) {
        return '<div class="page-sub">' + esc(CONTACT_FIELD_LABELS[ch.field] || ch.field) + ': ' +
          '<span class="mono">' + esc(ch.current || '(none)') + '</span> → ' +
          '<strong class="mono">' + esc(ch.proposed || '(none)') + '</strong></div>';
      }).join('') +
      '<div class="page-sub">Confirm with the buyer on the contact already on file before approving.</div>';
  }

  async function rejectApprovalModal(row) {
    var m = R.modal({
      title: 'Reject ' + (APPROVAL_TYPE_LABELS[row.request_type] || row.request_type).toLowerCase(),
      body:
        '<p class="muted mb-2">Rejecting changes nothing on the buyer\'s record or schedule.</p>' +
        '<div class="field"><label for="ar-reason">Reason (optional)</label>' +
          '<textarea class="textarea" id="ar-reason" name="rejection_reason" rows="3" ' +
            'placeholder="Shared with the buyer where this flow tells them why."></textarea></div>',
      submitLabel: 'Reject',
      onSubmit: async function (form, close) {
        var v = R.values(form);
        await api.post('/approvals/' + row.id + '/reject', { rejection_reason: v.rejection_reason || '' });
        close();
        toast('Rejected.', 'ok');
        R.reload();
      },
    });
    // modal() itself has no 'danger' option (only confirmDialog's own thin
    // wrapper applies one) — swapped by hand here, same two lines
    // confirmDialog uses internally.
    var submit = m.root.querySelector('[type="submit"]');
    if (submit) { submit.classList.remove('primary'); submit.classList.add('danger'); }
  }

  /* ══ INTELLIGENCE — predictive revenue ══════════════════════════════════
     How much cash can this business realistically expect to collect, from
     which projects, and when can it commit that to construction?

     One forecast, from GET /reports/revenue-forecast (forecastService). Three
     figures that are never merged: what the schedules CONTRACT (scheduled),
     what the model EXPECTS to arrive (expected — probability-weighted, so an
     estimate), and what actually arrived (collected, from real payments).
     Overdue money is its own stock, shown in its own card. With too little
     history the server answers from the contractual schedule alone and says
     so; the notice below the controls is always on screen, in both modes.

     Presentation only. Which rows come back (a Sales Executive's own book, no
     buyer names without financial.view, no accuracy view for anyone but the
     owner and directors) is decided by the server; the screen draws what it
     is given and skips whatever arrives as null. */
  var revHorizon = 6;
  var revScenario = 'base';
  var revTab = 'project';
  var revProject = null;
  var REV_SCENARIOS = [['base', 'Base'], ['best', 'Best case'], ['worst', 'Worst case']];
  var REV_HORIZONS = [3, 6, 12];

  function revMoney(n) { return window.innerWidth < 480 ? nairaShort(n) : naira(n); }
  function revScenarioLabel(key) {
    for (var i = 0; i < REV_SCENARIOS.length; i++) if (REV_SCENARIOS[i][0] === key) return REV_SCENARIOS[i][1];
    return key;
  }
  function revPills(attr, items, current) {
    return items.map(function (it) {
      return '<button type="button" class="pill' + (it[0] === current ? ' is-on' : '') + '" data-' + attr + '="' + esc(it[0]) + '"' +
        ' aria-pressed="' + (it[0] === current ? 'true' : 'false') + '">' + esc(it[1]) + '</button>';
    }).join('');
  }

  // The data-sufficiency notice. Never hidden, never collapsed: it is what
  // tells a reader how far to trust every figure under it.
  function revBasisNotice(f) {
    var dp = f.data_points;
    if (!f.data_sufficient) {
      return '<div class="notice info rev-basis" role="status">' +
        '<b>' + esc(f.label) + '</b>' +
        'Predictions switch on once at least ' + dp.buyers_required + ' buyers have ' + dp.months_required +
        ' or more completed months of payment history. Until then these figures are what your installment schedules say ' +
        'should arrive, with no allowance for late or missed payments and no estimate of how much overdue money comes back.' +
        '<div class="rev-basis-counts">Payments used: ' + dp.payments_used + ' · Buyers used: ' + dp.buyers_used +
          ' of ' + dp.buyers_total + ' on payment plans</div>' +
      '</div>';
    }
    return '<div class="notice info rev-basis" role="status">' +
      '<b>Predictive estimate</b>' +
      'Built from ' + R.plural(dp.payments_used, 'payment') + ' across ' + dp.buyers_used + ' of ' + R.plural(dp.buyers_total, 'buyer') +
      ' with enough history (' + f.reliability.coverage_percent + '% of buyers). ' +
      'These are estimates from past behaviour, not guaranteed income.' +
    '</div>';
  }

  // The book itself, from the same figures as Payments and Reports: what is owed, not a prediction.
  function revBookCard(f) {
    var b = f.figures;
    if (!b || b.contracted === null || b.contracted === undefined) return '';
    return '<div class="mb-2">' + card('Your book today',
      '<div class="grid cols-4">' +
        stat('Contracted', nairaShort(b.contracted)) +
        stat('Cash received to date', nairaShort(b.cash_received), { tone: 'moss', sub: R.plural(b.payments_count, 'payment') }) +
        stat('Outstanding', nairaShort(b.outstanding), { sub: b.waived ? nairaShort(b.waived) + ' waived' : '' }) +
        stat('Overdue', nairaShort(b.overdue), { tone: b.overdue ? 'clay' : null }) +
      '</div>' +
      '<p class="page-sub mb-0 mt-1">All time, ' + (revProject ? 'this project' : 'your whole book') + ', as of ' + esc(fmtDate(b.as_of)) + '.' +
        (b.undated_count ? ' Includes ' + R.plural(b.undated_count, 'undated imported payment') + '.' : '') + '</p>',
      { flush: false }) + '</div>';
  }

  function revTiles(f) {
    var sc = f.scenarios_available ? revScenario : 'base';
    var expected = f.totals.expected[sc];
    var recovery = f.totals.projected_recovery[sc];
    var level = f.reliability.level;
    var levelWord = { high: 'High', moderate: 'Moderate', limited: 'Limited', insufficient: 'Schedule only' }[level] || level;
    return '<div class="grid cols-3 mb-2">' +
      stat('Expected collections', revMoney(expected), {
        tone: 'gold',
        sub: f.data_sufficient
          ? 'Next ' + f.horizon + ' months, ' + revScenarioLabel(sc).toLowerCase() + ' · of ' + nairaShort(f.totals.scheduled) + ' scheduled'
          : f.label,
        notes: f.in_escrow ? escrowNotes(f.in_escrow.deducted_from_expected_this_month, f.in_escrow.unmatched, f.in_escrow.unmatched_label, revMoney).map(function (n, i) { return i === 0 && n ? n.replace('of which ', 'excludes ').replace(' in escrow', ' held in escrow') : n; }) : [],
      }) +
      stat('Overdue exposure', revMoney(f.overdue.total), {
        tone: f.overdue.total > 0 ? 'clay' : null,
        sub: (f.overdue.count ? R.plural(f.overdue.count, 'installment') : 'Nothing overdue') +
          (f.overdue.total > 0 ? (f.data_sufficient ? ' · est. recovery ' + nairaShort(recovery) : ' · no recovery estimate') : ''),
      }) +
      stat('Data reliability', levelWord, {
        tone: level === 'high' ? 'moss' : (level === 'limited' ? 'clay' : null),
        sub: f.data_sufficient
          ? f.reliability.coverage_percent + '% of buyers have enough history'
          : 'No confidence figure — need ' + f.data_points.buyers_required + ' buyers with ' + f.data_points.months_required + '+ months',
        // What the word rates: the history behind the estimate, not whether anybody will pay.
        notes: f.data_sufficient ? ['How much history there is, not a guarantee of payment'] : [],
      }) +
    '</div>';
  }

  // Grouped bars, one group per month: scheduled (grey), expected (hollow —
  // an estimate), collected (solid — a fact). Heights are percentages of the
  // tallest value on screen, carried as data-h (CSP forbids a style attribute;
  // R.applyDynamicStyles turns them into heights after render).
  function revChart(f) {
    var sc = f.scenarios_available ? revScenario : 'base';
    var peak = 0;
    f.months.forEach(function (m) {
      [m.scheduled, m.expected ? m.expected[sc] : 0, m.actual || 0].forEach(function (v) { if (v > peak) peak = v; });
    });
    if (!peak) return R.emptyState('Nothing scheduled in this window', 'Months appear here once installments fall due.', null, 'chart');

    var slot = function (cls, value) {
      if (value == null || value <= 0) return '<div class="rev-slot"></div>';
      return '<div class="rev-slot"><div class="rev-bar ' + cls + '" data-h="' + Math.max(2, Math.round((value / peak) * 100)) + '"></div></div>';
    };
    var groups = f.months.map(function (m, i) {
      var abbr = m.label.slice(0, 3);
      var yearLine = (i === 0 || abbr === 'Jan') ? '<span>' + esc(m.label.slice(-2)) + '</span>' : '';
      var expected = m.expected ? m.expected[sc] : null;
      var tip = m.label + ' — scheduled ' + naira(m.scheduled) +
        (expected != null ? ', expected ' + naira(expected) : '') +
        (m.actual != null ? ', collected ' + naira(m.actual) + (m.actual_is_partial ? ' so far' : '') : '');
      return '<div class="rev-month' + (m.status === 'current' ? ' is-current' : '') + '" title="' + esc(tip) + '">' +
        '<div class="rev-bars">' +
          slot('sched', m.scheduled) + slot('exp', expected) + slot('act' + (m.actual_is_partial ? ' is-partial' : ''), m.actual) +
        '</div>' +
        '<div class="rev-month-label">' + esc(abbr) + yearLine + '</div>' +
      '</div>';
    }).join('');

    return '<div class="rev-chart-scroll">' +
      '<div class="rev-chart' + (f.months.length > 9 ? ' is-wide' : '') + '" role="img" ' +
        'aria-label="Bars of scheduled, expected and collected cash for each month. The table below lists the same figures.">' +
        groups + '</div></div>' +
      '<div class="rev-legend">' +
        '<span><i class="rev-key sched"></i>Scheduled (contract)</span>' +
        '<span><i class="rev-key exp"></i>Expected (' + esc(revScenarioLabel(sc).toLowerCase()) + ')</span>' +
        '<span><i class="rev-key act"></i>Collected (real payments)</span>' +
      '</div>';
  }

  function revMonthsTable(f) {
    var sc = f.scenarios_available ? revScenario : 'base';
    return table(
      [{ label: 'Month' }, { label: 'Scheduled', num: true, hideMobile: true }, { label: 'Expected', num: true }, { label: 'Collected', num: true }],
      f.months,
      function (m) {
        var note = m.status === 'current' ? '<div class="cell-meta">so far this month</div>' : (m.status === 'completed' ? '<div class="cell-meta">completed</div>' : '');
        return '<tr' + (m.status === 'current' ? ' class="is-current"' : '') + '>' +
          '<td class="cell-primary">' + esc(m.label) + note + '</td>' +
          '<td class="num hide-mobile mono">' + esc(revMoney(m.scheduled)) + '</td>' +
          '<td class="num mono">' + (m.expected ? esc(revMoney(m.expected[sc])) : '<span class="page-sub">—</span>') + '</td>' +
          '<td class="num mono">' + (m.actual != null ? esc(revMoney(m.actual)) : '<span class="page-sub">—</span>') + '</td>' +
        '</tr>';
      });
  }

  function revBreakdown(f) {
    var sc = f.scenarios_available ? revScenario : 'base';
    var tabs = [['project', 'By project']];
    if (f.breakdown.reps) tabs.push(['rep', 'By rep']);
    if (f.breakdown.buyers) tabs.push(['buyer', 'By buyer']);
    var tab = tabs.some(function (t) { return t[0] === revTab; }) ? revTab : 'project';
    var rows = tab === 'project' ? f.breakdown.projects : (tab === 'rep' ? f.breakdown.reps : f.breakdown.buyers);
    var isBuyer = tab === 'buyer';
    var cols = [{ label: isBuyer ? 'Buyer' : (tab === 'rep' ? 'Sales rep' : 'Project') },
      { label: 'Scheduled', num: true, hideMobile: true }, { label: 'Expected', num: true }, { label: 'Overdue', num: true }];
    if (isBuyer && f.data_sufficient) cols.push({ label: 'On time', num: true, hideMobile: true });

    var body = table(cols, rows, function (r) {
      var name = isBuyer && r.customer_id
        ? '<a href="#/customers/' + esc(r.customer_id) + '">' + esc(r.name) + '</a>' : esc(r.name);
      return '<tr>' +
        '<td class="cell-primary">' + name + '</td>' +
        '<td class="num hide-mobile mono">' + esc(revMoney(r.scheduled)) + '</td>' +
        '<td class="num mono">' + esc(revMoney(r.expected[sc])) + '</td>' +
        '<td class="num mono' + (r.overdue_exposure > 0 ? ' clay' : '') + '">' + (r.overdue_exposure > 0 ? esc(revMoney(r.overdue_exposure)) : '—') + '</td>' +
        (isBuyer && f.data_sufficient ? '<td class="num hide-mobile mono">' + (r.on_time_probability_percent == null ? '—' : r.on_time_probability_percent + '%') + '</td>' : '') +
      '</tr>';
    }, { emptyTitle: 'Nothing to break down yet' });

    return '<div class="filter-row">' + revPills('rev-tab', tabs, tab) + '</div>' + body +
      (isBuyer && rows.length >= 50 ? '<div class="page-sub mt-1">Largest 50 buyers by expected collections.</div>' : '') +
      '<div class="page-sub mt-1">Scheduled and expected cover the next ' + f.horizon + ' months; overdue is the stock as of today.</div>';
  }

  function revOverdueCard(f) {
    var o = f.overdue;
    var sc = f.scenarios_available ? revScenario : 'base';
    if (!o.count) {
      return card('Overdue exposure', R.emptyState('Nothing is overdue', 'Every installment that has fallen due has been paid.', null, 'chart'));
    }
    var buckets = '<div class="grid cols-4 rev-buckets mb-2">' + o.buckets.map(function (b) {
      return stat(b.label, nairaShort(b.amount), { sub: b.count ? R.plural(b.count, 'installment') : 'None', tone: b.amount > 0 && b.key !== '1-30' ? 'clay' : null });
    }).join('') + '</div>';
    var detail = '';
    if (o.rows) {
      detail = table(
        [{ label: 'Buyer' }, { label: 'Overdue', num: true }, { label: 'Oldest', num: true, hideMobile: true },
          { label: f.data_sufficient ? 'Est. recovery' : 'Recovery', num: true }],
        o.rows,
        function (r) {
          return '<tr>' +
            '<td class="cell-primary"><a href="#/customers/' + esc(r.customer_id) + '">' + esc(r.name) + '</a>' +
              '<div class="cell-meta">' + R.plural(r.installments, 'installment') + '</div></td>' +
            '<td class="num mono clay">' + esc(revMoney(r.overdue_amount)) + '</td>' +
            '<td class="num hide-mobile mono">' + r.oldest_age_days + ' days</td>' +
            '<td class="num mono">' + (r.recovery_percent == null
              ? '<span class="page-sub" title="Not enough history to estimate">—</span>'
              : esc(revMoney(r.projected_recovery)) + ' <span class="page-sub">(' + r.recovery_percent + '%)</span>') + '</td>' +
          '</tr>';
        }, { sortable: true });
    }
    return card('Overdue exposure',
      '<p class="page-sub mb-2">Money already past due, shown on its own — it is not inside any month\'s scheduled figure. ' +
        (f.data_sufficient
          ? 'Projected recovery is the estimated share of it collected within these ' + f.horizon + ' months (' + esc(revScenarioLabel(sc).toLowerCase()) + '): <b class="mono">' + esc(revMoney(f.totals.projected_recovery[sc])) + '</b>. It is capped, and falls the longer money stays overdue.'
          : 'No recovery is estimated until there is enough payment history.') + '</p>' +
      buckets + detail);
  }

  function revOutflowsCard(f) {
    var ob = f.outflows;
    if (!ob) return '';
    return '<div class="mt-2">' + card('Cash you could commit to construction',
      '<p class="page-sub mb-2">Base case, cumulative. ' + esc(ob.note) + '</p>' +
      table(
        [{ label: 'By end of' }, { label: 'Expected in', num: true }, { label: 'Contractor payments', num: true, hideMobile: true }, { label: 'Net', num: true }],
        ob.by_month,
        function (m) {
          var label = new Date(m.period_start + 'T00:00:00Z').toLocaleDateString('en-GB', { month: 'short', year: 'numeric', timeZone: 'UTC' });
          return '<tr><td class="cell-primary">' + esc(label) + '</td>' +
            '<td class="num mono">' + esc(revMoney(m.cumulative_expected_base)) + '</td>' +
            '<td class="num hide-mobile mono">' + esc(revMoney(m.cumulative_contractor_payments)) + '</td>' +
            '<td class="num mono' + (m.net_base < 0 ? ' clay' : ' moss') + '">' + esc(revMoney(m.net_base)) + '</td></tr>';
        })) + '</div>';
  }

  function revVariance(v, pct) {
    if (v == null) return '<span class="page-sub">—</span>';
    var sign = v > 0 ? '+' : '';
    return '<span class="mono ' + (v < 0 ? 'clay' : (v > 0 ? 'moss' : '')) + '">' + sign + esc(revMoney(v)) +
      (pct != null ? ' <span class="page-sub rev-pct">(' + sign + pct + '%)</span>' : '') + '</span>';
  }

  // Forecast vs what actually arrived, completed months only. The server
  // never sends a variance for a month still in progress, and sends
  // available:false until there are two completed months with a saved forecast.
  function revAccuracyCard(acc) {
    if (!acc || !acc.available) return '';
    var rows = acc.rows.filter(function (r) { return r.completed && r.has_forecast; });
    var ov = acc.overestimate;
    return '<div class="mt-2">' + card('Forecast accuracy',
      (ov.flagged
        ? '<div class="notice rev-overestimate" role="status">The model overestimated collections in <b>' + ov.months_over + ' of the last ' + ov.months_compared +
            '</b> completed months. Treat the base case as optimistic, and lean on the worst case before committing cash.</div>'
        : '<p class="page-sub mb-2">What the forecast said at the start of each completed month, against what was actually collected. ' +
            'Overestimated ' + ov.months_over + ' of the last ' + ov.months_compared + '.</p>') +
      table(
        [{ label: 'Month' }, { label: 'Forecast', num: true }, { label: 'Collected', num: true }, { label: 'Variance', num: true }],
        rows,
        function (r) {
          return '<tr><td class="cell-primary">' + esc(r.label) +
              '<div class="cell-meta hide-mobile">' + (r.mode === 'predictive' ? 'predictive' : 'schedule only') + ', saved ' + esc(fmtDate(r.snapshot_date)) + '</div></td>' +
            '<td class="num mono">' + esc(revMoney(r.forecast.base)) + '</td>' +
            '<td class="num mono">' + esc(revMoney(r.actual)) + '</td>' +
            '<td class="num">' + revVariance(r.variance, r.variance_percent) + '</td></tr>';
        })) + '</div>';
  }

  // ── Decision Ledger + AI feedback — two owner / Head-of-Sales sections ───
  // Both are workspace-wide reads, gated by the same permissions the server
  // re-checks (analytics.decisionLedger, ai.feedbackSummary). A role without
  // them gets neither a section nor a request. They sit under the forecast, and
  // also show when there is nothing to forecast yet — they do not depend on it.
  function humanize(key) {
    var t = String(key || '').replace(/_/g, ' ');
    return t.charAt(0).toUpperCase() + t.slice(1);
  }
  function pct(rate) { return Math.round(Number(rate) * 100) + '%'; }

  function decisionLedgerCard(d) {
    var title = 'Recommendations: followed or overridden';
    if (!d) return card(title, '<p class="page-sub">Could not load this just now. Try again shortly.</p>');
    var rate = d.override_rate;
    if (!rate) {
      return card(title, R.emptyState('Not enough decisions yet',
        'Archta compares each recommendation with what your team actually did. Rates appear once at least ' +
        d.min_sample_size + ' decisions are on record (' + (d.total_decisions || 0) + ' so far).', null, 'chart'));
    }
    var summary = '<div class="grid cols-3 mb-2">' +
      stat('Followed', pct(1 - rate.rate), { tone: 'moss', sub: R.plural(rate.followed, 'recommendation') }) +
      stat('Overridden', pct(rate.rate), { tone: rate.rate >= 0.5 ? 'clay' : null, sub: R.plural(rate.overridden, 'recommendation') }) +
      stat('On record', String(rate.sample_size), { sub: 'decisions compared' }) +
    '</div>';

    var comparison;
    if (d.outcome_comparison && d.outcome_comparison.length) {
      comparison = '<h3 class="card-subtitle mb-1">How each choice turned out</h3>' + table(
        [{ label: 'Choice' }, { label: 'Good outcome', num: true }, { label: 'Poor outcome', num: true },
          { label: 'Avg days', num: true, hideMobile: true }, { label: 'Avg recovered', num: true, hideMobile: true }],
        d.outcome_comparison,
        function (g) {
          return '<tr><td class="cell-primary">' + (g.group === 'overrode' ? 'Overrode Archta' : 'Followed Archta') +
              '<div class="cell-meta">' + R.plural(g.sample_size, 'closed decision') + '</div></td>' +
            '<td class="num mono moss">' + esc(pct(g.positive_rate)) + '</td>' +
            '<td class="num mono' + (g.negative_rate > 0 ? ' clay' : '') + '">' + esc(pct(g.negative_rate)) + '</td>' +
            '<td class="num hide-mobile mono">' + esc(String(g.avg_days_to_outcome)) + '</td>' +
            '<td class="num hide-mobile mono">' + (g.avg_amount_recovered == null ? '<span class="page-sub">—</span>' : esc(naira(g.avg_amount_recovered))) + '</td></tr>';
        }) +
        '<p class="page-sub mt-1">Good = paid or promised. Poor = ignored or escalated. Only decisions with a recorded outcome count, and a choice needs at least ' +
          d.min_sample_size + ' of them to be compared.</p>';
    } else {
      comparison = '<p class="page-sub">Overrides cannot be compared with followed recommendations yet — each choice needs at least ' +
        d.min_sample_size + ' decisions with a recorded outcome.</p>';
    }

    var patterns = (d.top_override_patterns && d.top_override_patterns.length)
      ? '<h3 class="card-subtitle mt-2 mb-1">Where overrides cluster</h3><p class="page-sub">' +
        d.top_override_patterns.map(function (p) {
          return esc(humanize(p.recommendation_type)) + ' <span class="mono">(' + p.sample_size + ')</span>';
        }).join(' · ') + '</p>'
      : '';
    return card(title, summary + comparison + patterns);
  }

  function aiFeedbackCard(f) {
    var title = 'How Archta Intelligence answers were rated';
    if (!f) return card(title, '<p class="page-sub">Could not load this just now. Try again shortly.</p>');
    if (!f.total) {
      return card(title, R.emptyState('No ratings yet',
        'Your team can rate any Archta Intelligence answer with a thumbs up or down. Ratings and the answers that missed will show here.', null, 'chart'));
    }
    var summary = '<div class="grid cols-3 mb-2">' +
      stat('Helpful', String(f.positive), { tone: 'moss', sub: f.positive_rate == null ? 'ratings' : pct(f.positive_rate) + ' of ratings' }) +
      stat('Not helpful', String(f.negative), { tone: f.negative > 0 ? 'clay' : null, sub: 'ratings' }) +
      stat('Total', String(f.total), { sub: f.positive_rate == null ? 'rates show from ' + f.min_sample_size + ' ratings' : 'ratings' }) +
    '</div>';
    var byType = table(
      [{ label: 'Answer type' }, { label: 'Helpful', num: true }, { label: 'Not', num: true }, { label: 'Rate', num: true }],
      f.by_type,
      function (t) {
        return '<tr><td class="cell-primary">' + esc(humanize(t.category)) + '</td>' +
          '<td class="num mono moss">' + t.positive + '</td>' +
          '<td class="num mono' + (t.negative > 0 ? ' clay' : '') + '">' + t.negative + '</td>' +
          '<td class="num mono">' + (t.positive_rate == null ? '<span class="page-sub" title="Needs ' + f.min_sample_size + ' ratings">—</span>' : esc(pct(t.positive_rate))) + '</td></tr>';
      });
    var recent = f.recent_low_rated.length
      ? '<h3 class="card-subtitle mt-2 mb-1">Recent answers rated not helpful</h3>' +
        f.recent_low_rated.map(function (r) {
          return '<div class="fb-item">' +
            '<div class="cell-meta">' + esc(humanize(r.category)) + ' · ' + esc(fmtDate(r.created_at)) + '</div>' +
            '<div class="cell-primary">' + esc(r.question) + '</div>' +
            '<div class="page-sub">' + esc(r.answer) + '</div></div>';
        }).join('')
      : '';
    return card(title, summary + byType + recent);
  }

  // Fetches only what this role may see; '' for a role that may see neither.
  async function intelligenceInsightSections() {
    var wantLedger = R.can('analytics.decisionLedger');
    var wantFeedback = R.can('ai.feedbackSummary');
    if (!wantLedger && !wantFeedback) return '';
    var loaded = await Promise.all([
      wantLedger ? api('/analytics/decision-ledger').catch(function () { return null; }) : null,
      wantFeedback ? api('/ai/feedback/summary').catch(function () { return null; }) : null,
    ]);
    return (wantLedger ? '<div class="mt-2" id="ins-decision-ledger">' + decisionLedgerCard(loaded[0]) + '</div>' : '') +
      (wantFeedback ? '<div class="mt-2" id="ins-ai-feedback">' + aiFeedbackCard(loaded[1]) + '</div>' : '');
  }

  R.screens.intelligence = {
    render: async function (view) {
      var canAsk = R.can('ai.ask');
      var askButton = canAsk ? '<button class="btn" type="button" id="btn-open-ai-chat">Ask Archta Intelligence</button>' : '';
      var wireAsk = function () {
        R.onClick(view, '#btn-open-ai-chat', function () {
          var bubble = document.getElementById('ai-chat-bubble');
          if (bubble) bubble.click();
        });
      };
      var intro = 'How much cash to expect, from which projects, and when you can commit it.';

      if (!R.can('forecast.read')) {
        view.innerHTML = head('Intelligence', intro, askButton) +
          card(null, R.emptyState('The revenue forecast is not part of your role',
            'Ask the workspace owner if you need to see projected collections.'));
        wireAsk();
        return;
      }

      var projectQuery = revProject ? '&project_id=' + encodeURIComponent(revProject) : '';
      var f;
      try {
        var loaded = await Promise.all([
          api('/reports/revenue-forecast?horizon=' + revHorizon + projectQuery),
          R.can('forecast.accuracy')
            ? api('/reports/revenue-forecast/accuracy' + (revProject ? '?project_id=' + encodeURIComponent(revProject) : '')).catch(function () { return null; })
            : Promise.resolve(null),
          api('/projects').catch(function () { return []; }),
        ]);
        f = loaded[0];
        var accuracy = loaded[1];
        var projects = loaded[2] || [];
      } catch (err) {
        // A remembered project that has since been deleted: forget it and start again.
        if (err && err.status === 404 && revProject) { revProject = null; return R.reload(); }
        throw err;
      }

      if (!f.has_reservations) {
        view.innerHTML = head('Intelligence', intro, askButton) +
          card(null, R.emptyState('Nothing to forecast yet',
            'Once buyers are on payment plans, this screen shows what they are expected to pay and when.')) +
          await intelligenceInsightSections();
        wireAsk();
        return;
      }

      var controls =
        '<div class="rev-controls">' +
          '<div class="filter-row" role="group" aria-label="Forecast window">' +
            revPills('rev-horizon', REV_HORIZONS.map(function (h) { return [h, h + ' months']; }), revHorizon) + '</div>' +
          (projects.length > 1
            ? '<select class="select" id="rev-project" aria-label="Project">' +
                '<option value="">All projects</option>' +
                projects.map(function (p) {
                  return '<option value="' + esc(p.id) + '"' + (revProject === p.id ? ' selected' : '') + '>' + esc(p.name) + '</option>';
                }).join('') + '</select>'
            : '') +
        '</div>';

      var scenarioPills = f.scenarios_available
        ? '<div class="filter-row rev-scenarios" role="group" aria-label="Scenario">' + revPills('rev-scenario', REV_SCENARIOS, revScenario) + '</div>'
        : '<span class="page-sub">One projection — the contract</span>';

      var insightSections = await intelligenceInsightSections();

      view.innerHTML =
        head('Intelligence', intro, askButton) +
        controls +
        revBasisNotice(f) +
        revTiles(f) +
        revBookCard(f) +
        card('Scheduled, expected and collected', '<div class="rev-scenario-row">' + scenarioPills + '</div>' + revChart(f)) +
        '<div class="mt-2">' + card('Month by month', revMonthsTable(f), { flush: true }) + '</div>' +
        '<div class="mt-2">' + card('Where it comes from', revBreakdown(f)) + '</div>' +
        '<div class="mt-2">' + revOverdueCard(f) + '</div>' +
        revOutflowsCard(f) +
        revAccuracyCard(accuracy) +
        insightSections +
        '<p class="page-sub mt-2">As of ' + esc(fmtDate(f.as_of)) + '. Estimates from your own payment history under fixed rules' +
          (f.methodology_version ? ' (method ' + esc(f.methodology_version) + ')' : '') + ' — not a promise of income. ' +
          'Waived installments, voided payments and superseded plans are left out.</p>';

      R.applyDynamicStyles(view);
      wireAsk();

      R.onClick(view, '[data-rev-horizon]', function (btn) { revHorizon = Number(btn.dataset.revHorizon); R.reload(); });
      R.onClick(view, '[data-rev-scenario]', function (btn) { revScenario = btn.dataset.revScenario; R.reload(); });
      R.onClick(view, '[data-rev-tab]', function (btn) { revTab = btn.dataset.revTab; R.reload(); });
      var projectSelect = R.el('rev-project');
      if (projectSelect) {
        projectSelect.addEventListener('change', function () { revProject = projectSelect.value || null; R.reload(); });
      }
    },
  };

  // The dashboard's small version of the same forecast: this month, three
  // numbers, a way into the full screen. Nothing at all when the workspace has
  // no reservations — an empty card is noise.
  function revSummaryCard(s) {
    if (!s || !s.has_reservations) return '';
    return '<div class="mt-2" id="rev-summary-card">' + card('Collections forecast — ' + s.period_label,
      '<div class="grid cols-3">' +
        stat('Expected this month', revMoney(s.expected), { sub: s.data_sufficient ? 'An estimate, not guaranteed' : s.label }) +
        stat('Collected so far', revMoney(s.collected_so_far), {
          tone: 'moss', sub: 'Recorded payments',
          notes: s.in_escrow && s.in_escrow.deducted_from_expected_this_month > 0 ? ['net of ' + revMoney(s.in_escrow.deducted_from_expected_this_month) + ' held in escrow'] : [],
        }) +
        stat('Remaining', revMoney(s.remaining), { sub: 'Still expected by month end' }) +
      '</div>',
      { actions: '<a class="btn-quiet" href="#/intelligence">Open Intelligence</a>' }) + '</div>';
  }

  /* ══ INQUIRIES — the sales funnel's staff form ═══════════════════════════
     Sales Velocity Intelligence, batch A. Where someone who has shown interest is
     logged (with the privacy notice attested), moved between the stages staff
     record (Inquiry → Qualified → Inspection), marked lost with a coded reason,
     and corrected by voiding — never by editing or deleting. The later stages
     (Reservation, Initial payment, Completed sale) are READ from the books and are
     never typed in here. All of it is routes/inquiries.js → inquiryService.js. */
  var inquiryConfig = null;   // GET /inquiries/config, kept so a modal does not refetch it

  function humanCode(value) {
    var s = String(value || '').replace(/_/g, ' ');
    return s.charAt(0).toUpperCase() + s.slice(1);
  }
  function labelFromList(list, value) {
    var hit = (list || []).find(function (x) { return x.value === value; });
    return hit ? hit.label : humanCode(value);
  }
  function inquirySourceLabel(value) { return labelFromList(inquiryConfig && inquiryConfig.sources, value); }
  function inquiryStageLabel(key) {
    var hit = ((inquiryConfig && inquiryConfig.stages) || []).find(function (s) { return s.key === key; });
    return hit ? hit.label : humanCode(key);
  }
  // The next stage staff can record: the first enabled recorded stage after where the inquiry is.
  function nextRecordedStage(current) {
    var order = ['inquiry', 'qualified', 'inspection'];
    var from = order.indexOf(current);
    var stages = (inquiryConfig && inquiryConfig.stages) || [];
    for (var i = from + 1; i < order.length; i++) {
      var s = stages.find(function (x) { return x.key === order[i]; });
      if (s && s.enabled) return s;
    }
    return null;
  }
  function backdateField(id, hint) {
    var today = new Date();
    var earliest = new Date(today.getTime() - (inquiryConfig.max_backdate_days || 30) * 86400000);
    return '<div class="field"><label for="' + id + '">When did this happen?</label>' +
      '<input class="input" id="' + id + '" name="entered_at" type="date" min="' + localDateStr(earliest) +
        '" max="' + localDateStr(today) + '">' +
      '<p class="field-hint">' + esc(hint || 'Leave empty for now. You can enter a date up to ' + (inquiryConfig.max_backdate_days || 30) + ' days back.') + '</p></div>';
  }
  function objectionField(id) {
    return '<div class="field"><label for="' + id + '">Main objection, if they raised one</label>' +
      '<select class="select" id="' + id + '" name="objection"><option value="">None raised</option>' +
        options(inquiryConfig.objections, 'value', 'label') + '</select></div>';
  }

  // "3-bed Terrace duplex · budget ₦45,000,000" — plain text; the caller escapes it.
  function inquiryInterest(i) {
    var what = [i.interest_bedrooms != null ? i.interest_bedrooms + '-bed' : '',
      i.interest_unit_type || (i.interest_unit_type_key === 'other' ? 'Other type' : '')].filter(Boolean).join(' ');
    return [what, i.budget != null ? 'budget ' + naira(i.budget) : ''].filter(Boolean).join(' · ');
  }

  function inquiryRow(i) {
    var lost = i.status === 'lost';
    var stage = lost ? '<span class="badge cancelled">Lost</span>'
      : '<span class="badge">' + esc(inquiryStageLabel(i.position ? i.position.stage : i.current_stage)) + '</span>';
    var next = !lost && !(i.position && i.position.converted) ? nextRecordedStage(i.current_stage) : null;
    var canWrite = R.can('inquiries.write');
    return '<tr>' +
      '<td class="cell-primary">' + esc((i.customer && i.customer.full_name) || 'Unnamed') +
        '<div class="page-sub">' + esc((i.customer && i.customer.phone) || 'No phone') + '</div></td>' +
      '<td>' + esc(i.project ? i.project.name : 'Any project') +
        (inquiryInterest(i) ? '<div class="page-sub">' + esc(inquiryInterest(i)) + '</div>' : '') + '</td>' +
      '<td class="hide-mobile">' + esc(inquirySourceLabel(i.source)) + '</td>' +
      '<td>' + stage + '</td>' +
      '<td class="hide-mobile">' + esc(i.assigned_rep ? i.assigned_rep.name : 'Unassigned') + '</td>' +
      '<td class="muted hide-mobile">' + esc(fmtDate(i.last_stage_at || i.inquired_at)) + '</td>' +
      '<td class="right">' +
        '<button class="btn-quiet" data-inquiry-open="' + esc(i.id) + '">Details</button>' +
        (canWrite && next ? R.ctl('inquiry.write', '<button class="btn-quiet" data-inquiry-advance="' + esc(i.id) + '" data-stage="' + esc(next.key) + '">Move to ' + esc(next.label) + '</button>') : '') +
        (canWrite && !lost && !(i.position && i.position.converted) ? R.ctl('inquiry.write', '<button class="btn-quiet" data-inquiry-lost="' + esc(i.id) + '">Mark lost</button>') : '') +
      '</td></tr>';
  }

  R.screens.inquiries = {
    render: async function (view, params, query) {
      var status = ['open', 'lost', 'all'].indexOf(query.status) !== -1 ? query.status : 'open';
      var projectId = query.project_id || '';
      var path = '/inquiries?status=' + status + (projectId ? '&project_id=' + encodeURIComponent(projectId) : '');
      var loaded = await Promise.all([api(path), api('/inquiries/config'), api('/projects')]);
      var result = loaded[0], projects = loaded[2];
      inquiryConfig = loaded[1];
      var canWrite = R.can('inquiries.write');
      var byId = {};
      result.inquiries.forEach(function (i) { byId[i.id] = i; });

      view.innerHTML =
        head('Inquiries', 'People who have shown interest, and how far each has got.',
          R.ctl('funnel.configure', '<button class="btn" id="btn-funnel-config">Funnel settings</button>') +
          (canWrite && R.hasFeature('inquiries') ? R.ctl('inquiry.write', '<button class="btn primary" id="btn-log-inquiry">Log inquiry</button>') : '')) +
        '<div class="filter-row">' +
          ['open', 'lost', 'all'].map(function (s) {
            return '<a class="pill' + (status === s ? ' is-on' : '') + '" href="#/inquiries?status=' + s +
              (projectId ? '&project_id=' + encodeURIComponent(projectId) : '') + '">' + humanCode(s) + '</a>';
          }).join('') +
          '<select class="select inq-project-select" id="inq-project" aria-label="Project"><option value="">All projects</option>' +
            options(projects, 'id', 'name', projectId) + '</select>' +
          (result.inquiries.length > 1
            ? '<input class="input filter-search" type="search" id="inq-search" placeholder="Search by name, phone or project" aria-label="Search inquiries">' : '') +
        '</div>' +
        '<details class="explain mb-2"><summary>How stages are counted</summary>' +
          '<p class="page-sub">Reservation, ' + esc(inquiryStageLabel('initial_payment')) + ' and ' + esc(inquiryStageLabel('completed')) +
            ' are read from the reservation and its payments — they are never typed in here. ' +
            'A reservation is linked to its inquiry when it is created.</p></details>' +
        card(null, table(
          [{ label: 'Person' }, { label: 'Interested in' }, { label: 'Source', hideMobile: true }, { label: 'Stage' },
            { label: 'Assigned to', hideMobile: true }, { label: 'Last stage', hideMobile: true }, { label: '', sort: false }],
          result.inquiries, inquiryRow,
          {
            cards: true,
            sortable: result.total <= result.inquiries.length,
            emptyAction: canWrite && R.hasFeature('inquiries') && status !== 'lost'
              ? R.ctl('inquiry.write', '<button class="btn primary" type="button" id="btn-empty-inquiry">Log inquiry</button>') : undefined,
            emptyTitle: status === 'lost' ? 'No lost inquiries.' : 'No inquiries yet.',
            emptyHint: canWrite ? 'Log the next person who asks about a property, so the journey from first contact to sale can be measured.' : null,
          }
        ), { flush: true }) +
        (result.total > result.inquiries.length
          ? '<p class="page-sub mt-1">Showing the latest ' + result.inquiries.length + ' of ' + result.total + '. Narrow by project to see the rest.</p>' : '');

      var projectSelect = R.el('inq-project');
      if (projectSelect) projectSelect.addEventListener('change', function () {
        location.hash = '#/inquiries?status=' + status + (projectSelect.value ? '&project_id=' + encodeURIComponent(projectSelect.value) : '');
      });

      R.qsa('#btn-log-inquiry, #btn-empty-inquiry', view).forEach(function (logButton) {
        logButton.addEventListener('click', function () { logInquiryModal(projects); });
      });
      var search = R.el('inq-search');
      if (search) search.addEventListener('input', function () {
        var words = search.value.trim().toLowerCase();
        R.qsa('table.data tbody tr', view).forEach(function (row) {
          row.hidden = !!words && row.textContent.toLowerCase().indexOf(words) === -1;
        });
      });
      var configButton = R.el('btn-funnel-config');
      if (configButton) configButton.addEventListener('click', function () { funnelConfigModal(); });

      R.onClick(view, '[data-inquiry-open]', function (b) { return inquiryDetailModal(b.dataset.inquiryOpen); });
      R.onClick(view, '[data-inquiry-advance]', function (b) { advanceInquiryModal(byId[b.dataset.inquiryAdvance], b.dataset.stage); });
      R.onClick(view, '[data-inquiry-lost]', function (b) { lostInquiryModal(byId[b.dataset.inquiryLost]); });
    },
  };

  async function logInquiryModal(projects) {
    var reps = R.can('inquiries.assign') ? await api('/sales-reps') : [];
    var panel = R.modal({
      title: 'Log inquiry',
      wide: true,
      body:
        formSection('Person',
          '<div class="field"><label for="iq-name">Full name</label>' +
            '<input class="input" id="iq-name" name="full_name" required maxlength="200" autocomplete="off"></div>' +
          '<div class="field-row">' +
            '<div class="field"><label for="iq-phone">Phone</label>' +
              '<input class="input" id="iq-phone" name="phone" type="tel" required maxlength="40" placeholder="0803 123 4567" autocomplete="off"></div>' +
            '<div class="field"><label for="iq-email">Email (optional)</label>' +
              '<input class="input" id="iq-email" name="email" type="email" maxlength="254" autocomplete="off"></div>' +
          '</div>' +
          '<p class="field-hint">If this phone number already belongs to someone in your workspace, the inquiry is added to that person.</p>'
        ) +
        formSection('Interest',
          '<div class="field-row">' +
            '<div class="field"><label for="iq-source">Where did they come from?</label>' +
              '<select class="select" id="iq-source" name="source" required><option value="">Choose…</option>' +
                options(inquiryConfig.sources, 'value', 'label') + '</select></div>' +
            '<div class="field"><label for="iq-project">Project</label>' +
              '<select class="select" id="iq-project" name="project_id"><option value="">Not decided</option>' +
                options(projects, 'id', 'name') + '</select></div>' +
          '</div>' +
          '<div class="field-row">' +
            '<div class="field"><label for="iq-type">Unit type</label>' +
              '<select class="select" id="iq-type" name="interest_unit_type_key"><option value="">Not decided</option>' +
                options(inquiryConfig.unit_types || [], 'value', 'label') + '<option value="other">Other</option></select></div>' +
            '<div class="field"><label for="iq-beds">Bedrooms (optional)</label>' +
              '<input class="input" id="iq-beds" name="interest_bedrooms" type="number" min="0" max="50" step="1"></div>' +
          '</div>' +
          '<div class="field" id="iq-type-other" hidden><label for="iq-type-text">Which type?</label>' +
            '<input class="input" id="iq-type-text" name="interest_unit_type" maxlength="60" placeholder="Duplex, flat, land…"></div>' +
          '<div class="field"><label for="iq-budget">Budget in ₦ (optional)</label>' +
            '<input class="input" id="iq-budget" name="budget" type="text" inputmode="decimal" autocomplete="off" spellcheck="false" data-money data-label="Budget"></div>' +
          (reps.length
            ? '<div class="field"><label for="iq-rep">Assign to</label>' +
                '<select class="select" id="iq-rep" name="assigned_rep_id"><option value="">Unassigned</option>' +
                  reps.map(function (r) {
                    return '<option value="' + esc(r.id) + '">' + esc((r.users && (r.users.full_name || r.users.email)) || 'Sales rep') + '</option>';
                  }).join('') + '</select></div>'
            : '') +
          backdateField('iq-when', 'Leave empty for now. Enter the day they first got in touch if you are logging it late.')
        ) +
        formSection('Privacy notice',
          '<label class="check"><input type="checkbox" name="notice_given" data-label="Privacy notice" required>' +
            '<span>' + esc(inquiryConfig.notice_attestation) + '</span></label>' +
          '<p class="field-hint">Their details are kept to follow up this inquiry. If it goes quiet, the owner is asked to review whether to erase them' +
            (inquiryConfig.prospect_retention_months ? ' after ' + esc(inquiryConfig.prospect_retention_months) + ' months (a placeholder period pending legal advice)' : '') + '.</p>'
        ),
      submitLabel: 'Log inquiry',
      onSubmit: async function (form, close) {
        var v = R.values(form);
        if (!v.notice_given) throw new Error('Confirm that you gave the privacy notice.');
        if (!v.source) throw new Error('Choose where they came from.');
        var logged = await api.post('/inquiries', {
          new_customer: { full_name: v.full_name, phone: v.phone, email: v.email || null },
          source: v.source, project_id: v.project_id || null,
          interest_bedrooms: v.interest_bedrooms,
          interest_unit_type_key: v.interest_unit_type_key || null,
          // The typed text belongs to "Other"; a listed type carries its own name.
          interest_unit_type: v.interest_unit_type_key === 'other' ? v.interest_unit_type || null : null,
          budget: window.AmountRule.parse(v.budget, { required: false }), // as typed (amount.js)
          assigned_rep_id: v.assigned_rep_id || null,
          inquired_at: v.entered_at || undefined,
          notice_given: true,
        });
        close();
        toast('Inquiry logged.', 'ok');
        // An unreadable number is kept as typed but never matched to anyone and never messaged.
        if (logged && logged.phone_status === 'invalid') {
          toast('That phone number could not be read, so this person cannot be matched to a later inquiry or messaged until it is corrected.', 'err');
        }
        R.reload();
      },
    });
    var typeSelect = panel.form.querySelector('#iq-type');
    typeSelect.addEventListener('change', function () {
      panel.form.querySelector('#iq-type-other').hidden = typeSelect.value !== 'other';
    });
  }

  function advanceInquiryModal(inquiry, stageKey) {
    if (!inquiry) return;
    var label = inquiryStageLabel(stageKey);
    R.modal({
      title: 'Move to ' + label,
      body:
        '<p class="muted mb-2">' + esc((inquiry.customer && inquiry.customer.full_name) || 'This person') + ' — now at ' +
          esc(inquiryStageLabel(inquiry.current_stage)) + '.</p>' +
        backdateField('iq-adv-when') + objectionField('iq-adv-obj'),
      submitLabel: 'Move to ' + label,
      onSubmit: async function (form, close) {
        var v = R.values(form);
        await api.post('/inquiries/' + inquiry.id + '/stage', {
          stage: stageKey, entered_at: v.entered_at || undefined, objection: v.objection || undefined,
        });
        close();
        toast('Moved to ' + label + '.', 'ok');
        R.reload();
      },
    });
  }

  function lostInquiryModal(inquiry) {
    if (!inquiry) return;
    R.modal({
      title: 'Mark inquiry lost',
      body:
        '<p class="muted mb-2">' + esc((inquiry.customer && inquiry.customer.full_name) || 'This person') +
          '. A lost inquiry stops being followed up by the Sales Agent. If you marked it by mistake you can void the loss.</p>' +
        '<div class="field"><label for="iq-lost-reason">Why was it lost?</label>' +
          '<select class="select" id="iq-lost-reason" name="loss_reason" required><option value="">Choose…</option>' +
            options(inquiryConfig.loss_reasons, 'value', 'label') + '</select></div>' +
        objectionField('iq-lost-obj') + backdateField('iq-lost-when'),
      submitLabel: 'Mark lost',
      onSubmit: async function (form, close) {
        var v = R.values(form);
        if (!v.loss_reason) throw new Error('Choose why it was lost.');
        await api.post('/inquiries/' + inquiry.id + '/lost', {
          loss_reason: v.loss_reason, objection: v.objection || undefined, entered_at: v.entered_at || undefined,
        });
        close();
        toast('Marked lost.', 'ok');
        R.reload();
      },
    });
  }

  async function inquiryDetailModal(id) {
    var d = await api('/inquiries/' + encodeURIComponent(id));
    var canWrite = R.can('inquiries.write') && !d.voided_at;
    var live = (d.events || []).filter(function (e) { return !e.voided_at; });
    var latest = live.length ? live[live.length - 1] : null;
    var events = (d.events || []).map(function (e) {
      var name = e.stage_key === 'lost' ? 'Marked lost' : inquiryStageLabel(e.stage_key);
      return '<div class="task"><div class="task-body">' +
        '<div class="task-title' + (e.voided_at ? ' muted' : '') + '">' + esc(name) +
          (e.loss_reason ? ' — ' + esc(labelFromList(inquiryConfig.loss_reasons, e.loss_reason)) : '') +
          (e.voided_at ? ' <span class="badge cancelled">voided</span>' : '') + '</div>' +
        '<div class="task-meta">' + esc(fmtDate(e.entered_at)) +
          (e.objection ? ' · objection: ' + esc(labelFromList(inquiryConfig.objections, e.objection)) : '') +
          (e.source && e.source !== 'staff' ? ' · ' + esc(e.source) : '') +
          (e.voided_at ? ' · ' + esc(labelFromList(inquiryConfig.void_reasons, e.void_reason)) : '') + '</div>' +
      '</div>' +
      (canWrite && latest && e.id === latest.id && e.stage_key !== 'inquiry'
        ? R.ctl('inquiry.write', '<button class="btn-quiet" data-void-event="' + esc(e.id) + '">Void</button>') : '') +
      '</div>';
    }).join('');
    var reservations = (d.reservations || []).map(function (r) {
      return '<div class="task"><div class="task-body"><div class="task-title">Unit ' + esc(r.unit_number || '—') +
        (r.project_name ? ' — ' + esc(r.project_name) : '') + '</div>' +
        '<div class="task-meta">' + esc(humanCode(r.status)) + ' · ' + esc(fmtDate(r.created_at)) +
          (r.initial_payment_reached
            ? ' · ' + esc(inquiryStageLabel('initial_payment') + (r.initial_payment_at ? ' ' + fmtDate(r.initial_payment_at) : ', date not recorded'))
            : '') + '</div></div></div>';
    }).join('');

    var panel = R.modal({
      title: (d.customer && d.customer.full_name) || 'Inquiry',
      wide: true,
      cancelLabel: 'Close',
      body:
        '<p class="muted mb-2">' + esc(inquirySourceLabel(d.source)) + ' · ' + esc(d.project ? d.project.name : 'Any project') +
          ' · ' + esc((d.customer && d.customer.phone) || 'No phone') + '</p>' +
        (inquiryInterest(d) ? '<p class="muted mb-2">Interested in: ' + esc(inquiryInterest(d)) + '</p>' : '') +
        (d.voided_at ? '<p class="notice mb-2">This inquiry was voided (' + esc(labelFromList(inquiryConfig.void_reasons, d.void_reason)) + '). It is kept on record.</p>' : '') +
        formSection('Stage history', events || '<p class="muted">Nothing recorded.</p>') +
        formSection('Reservations from this inquiry', reservations || '<p class="muted">None yet.</p>') +
        (canWrite ? R.ctl('inquiry.write', '<div class="mt-2"><button class="btn-quiet" type="button" id="iq-void-inquiry">Void this inquiry…</button></div>') : ''),
    });

    function askVoid(title, message, send) {
      R.modal({
        title: title,
        body: '<p class="muted mb-2">' + esc(message) + '</p>' +
          '<div class="field"><label for="iq-void-reason">Reason</label>' +
            '<select class="select" id="iq-void-reason" name="reason" required><option value="">Choose…</option>' +
              options(inquiryConfig.void_reasons, 'value', 'label') + '</select></div>',
        submitLabel: 'Void',
        onSubmit: async function (form, close) {
          var v = R.values(form);
          if (!v.reason) throw new Error('Choose a reason.');
          await send(v.reason);
          close();
          toast('Voided.', 'ok');
          R.reload();
        },
      });
    }
    R.onClick(panel.form, '[data-void-event]', function (b) {
      askVoid('Void this stage entry',
        'The entry stays on record, marked voided. Voiding a loss reopens the inquiry.',
        function (reason) { return api.post('/inquiries/' + d.id + '/events/' + b.dataset.voidEvent + '/void', { reason: reason }); });
    });
    var voidInquiry = R.el('iq-void-inquiry');
    if (voidInquiry) voidInquiry.addEventListener('click', function () {
      askVoid('Void this inquiry',
        'Use this for an inquiry logged in error or twice. It leaves every count; the record itself is kept.',
        function (reason) { return api.post('/inquiries/' + d.id + '/void', { reason: reason }); });
    });
  }

  function funnelConfigModal() {
    var stages = inquiryConfig.stages;
    var minimum = inquiryConfig.minimum_initial_payment || { type: 'none', value: null };
    var panel = R.modal({
      title: 'Funnel settings',
      body:
        '<p class="muted mb-2">Rename how a stage reads on screen, or switch off Qualified or Inspection if you do not use them. ' +
          'Reports always measure the same six steps whatever you call them.</p>' +
        stages.map(function (s) {
          return '<div class="field"><label for="fc-' + esc(s.key) + '">' + esc(s.default_label) +
              (s.recorded ? '' : ' (read from the reservation)') + '</label>' +
            '<input class="input" id="fc-' + esc(s.key) + '" name="label__' + esc(s.key) + '" maxlength="40" value="' + esc(s.label) + '">' +
            (s.optional
              ? '<label class="check mt-1"><input type="checkbox" name="on__' + esc(s.key) + '"' + (s.enabled ? ' checked' : '') +
                '><span>Use this stage</span></label>' : '') +
          '</div>';
        }).join('') +
        formSection('Initial payment',
          '<div class="field"><label for="fc-min-type">A reservation counts as paid once its payments reach</label>' +
            '<select class="select" id="fc-min-type" name="min_type">' +
              options([{ value: 'none', label: 'Any payment' }, { value: 'amount', label: 'A naira amount' },
                { value: 'percent', label: 'A percentage of the unit price' }], 'value', 'label', minimum.type) +
            '</select></div>' +
          '<div class="field" id="fc-min-field"' + (minimum.type === 'none' ? ' hidden' : '') + '>' +
            '<label for="fc-min-value" id="fc-min-label">' + (minimum.type === 'percent' ? 'Percent of unit price' : 'Amount in ₦') + '</label>' +
            '<input class="input" id="fc-min-value" name="min_value" type="text" inputmode="decimal" autocomplete="off" spellcheck="false" data-money data-label="Minimum initial payment"' +
              ' value="' + esc(minimum.value == null ? '' : minimum.value) + '"></div>'
        ),
      submitLabel: 'Save',
      onSubmit: async function (form, close) {
        var v = R.values(form);
        var labels = {}, disabled = [];
        stages.forEach(function (s) {
          var typed = (v['label__' + s.key] || '').trim();
          if (typed && typed !== s.default_label) labels[s.key] = typed;
          if (s.optional && !v['on__' + s.key]) disabled.push(s.key);
        });
        var minValue = null;
        if (v.min_type !== 'none') {
          // an amount in naira, or a percent of the unit price (never more than 100) — as typed (amount.js)
          minValue = window.AmountRule.parse(v.min_value, {
            blank: 'Enter the minimum initial payment, or choose "Any payment".',
            max: v.min_type === 'percent' ? 100 : undefined, maxText: '100',
          });
        }
        await api.put('/inquiries/config', {
          labels: labels, disabled: disabled,
          minimum_initial_payment: { type: v.min_type, value: minValue },
        });
        close();
        toast('Saved.', 'ok');
        R.reload();
      },
    });
    var minType = panel.form.querySelector('#fc-min-type');
    minType.addEventListener('change', function () {
      panel.form.querySelector('#fc-min-field').hidden = minType.value === 'none';
      panel.form.querySelector('#fc-min-label').textContent = minType.value === 'percent' ? 'Percent of unit price' : 'Amount in ₦';
    });
  }

  R.screens.approvals = {
    render: async function (view, params, query) {
      var pending = await api('/approvals/pending');
      // Erasure requests have their own section for the owner (the decision
      // needs a reason, and approving is not the end: there is a preview and a
      // separate, irreversible step). Anyone else still sees them below as
      // "Needs Owner".
      var canErase = R.can('erasure.review');
      var erasureQueue = canErase ? await api('/erasure/queue') : [];
      if (canErase) pending = pending.filter(function (r) { return r.request_type !== 'erasure'; });
      var erasureById = {};
      erasureQueue.forEach(function (r) { erasureById[r.id] = r; });

      view.innerHTML =
        head('Approvals', 'Every pending request across the product, in one queue.') +
        (erasureQueue.length
          ? '<div class="mb-2">' + card('Data-erasure requests', table(
              [{ label: 'Buyer' }, { label: 'Requested' }, { label: 'Status' }, { label: '' }],
              erasureQueue,
              function (r) {
                return '<tr>' +
                  '<td class="cell-primary">' + esc(r.buyer.full_name || r.buyer.reference) +
                    (r.origin === 'staff' ? '<div class="page-sub">Requested by staff for the buyer</div>'
                      : r.origin === 'prospect_retention' ? '<div class="page-sub">Retention review: no activity for a long time</div>' : '') + '</td>' +
                  '<td class="muted">' + esc(fmtDate(r.requested_at)) + '</td>' +
                  '<td>' + esc(ERASURE_STATUS_LABELS[r.status] || r.status) +
                    (r.decision_reason ? '<div class="page-sub">' + esc(r.decision_reason) + '</div>' : '') + '</td>' +
                  '<td class="right">' + (r.status === 'pending'
                    ? '<button class="btn-quiet" data-erasure-preview="' + esc(r.id) + '">Preview</button>' +
                      '<button class="btn-quiet" data-erasure-reject="' + esc(r.id) + '">Reject</button>' +
                      '<button class="btn sm primary" data-erasure-approve="' + esc(r.id) + '">Approve</button>'
                    : '<button class="btn sm danger" data-erasure-preview="' + esc(r.id) + '">Review and erase</button>') +
                  '</td></tr>';
              }
            ), { flush: true }) + '</div>'
          : '') +
        card(null, table(
          [{ label: 'Type' }, { label: 'Buyer or unit' }, { label: 'Requested' }, { label: 'Waiting on' }, { label: '', sort: false }],
          pending,
          function (r) {
            var canDecide = R.can(APPROVAL_TYPE_PERMISSION[r.request_type]);
            return '<tr>' +
              '<td class="cell-primary">' + esc(APPROVAL_TYPE_LABELS[r.request_type] || r.request_type) +
                contactChangeDetailHtml(r) + '</td>' +
              '<td>' + (r.record
                ? esc(r.record.buyer) + (r.record.unit ? '<div class="page-sub">Unit ' + esc(r.record.unit) + '</div>' : '')
                : '<span class="muted">—</span>') + '</td>' +
              '<td class="muted">' + esc(fmtDate(r.requested_at)) +
                (r.requester_name ? '<div class="page-sub">by ' + esc(r.requester_name) + '</div>' : '') + '</td>' +
              '<td>' + esc(APPROVER_ROLE_LABELS[r.current_approver_role] || r.current_approver_role) + '</td>' +
              '<td class="right">' + (canDecide
                ? '<button class="btn-quiet" data-reject-approval="' + esc(r.id) + '">Reject</button>' +
                  '<button class="btn sm primary" data-approve-approval="' + esc(r.id) + '">Approve</button>'
                : '<span class="page-sub">Needs ' + esc(APPROVER_ROLE_LABELS[r.current_approver_role] || r.current_approver_role) + '</span>') +
              '</td>' +
            '</tr>';
          },
          {
            sortable: true, cards: true,
            emptyTitle: 'All clear — nothing is waiting on a decision right now.',
            emptyHint: 'Some actions wait here for a second person before they happen. A payment pause or a buyer’s change of phone or email waits for the Head of Sales or the owner; bank financing and data erasure wait for the owner.',
          }
        ), { flush: true }) +
        '<p class="page-sub mt-1">Every decision is recorded with who made it and when, in Settings → Activity log.</p>';

      var pendingById = {};
      pending.forEach(function (r) { pendingById[r.id] = r; });

      R.onClick(view, '[data-approve-approval]', async function (button) {
        var row = pendingById[button.dataset.approveApproval];
        var ok = await R.confirm({
          title: 'Approve ' + (APPROVAL_TYPE_LABELS[row.request_type] || row.request_type).toLowerCase(),
          message: row.request_type === 'contact_change'
            ? 'The buyer\'s record is updated to the new details straight away. Only approve if you have confirmed the change with the buyer on the contact details already on file.'
            : (APPROVE_EFFECTS[row.request_type] || 'This carries out the underlying action immediately — same as approving it from its own screen.'),
          confirmLabel: 'Approve',
        });
        if (!ok) return;
        try {
          await api.post('/approvals/' + row.id + '/approve', {});
          toast('Approved.', 'ok');
          R.reload();
        } catch (err) { toast(err.message, 'err'); }
      });

      R.onClick(view, '[data-reject-approval]', function (button) {
        rejectApprovalModal(pendingById[button.dataset.rejectApproval]);
      });
      R.onClick(view, '[data-erasure-approve]', function (button) { erasureDecisionModal(erasureById[button.dataset.erasureApprove], true); });
      R.onClick(view, '[data-erasure-reject]', function (button) { erasureDecisionModal(erasureById[button.dataset.erasureReject], false); });
      R.onClick(view, '[data-erasure-preview]', function (button) { erasurePreviewModal(erasureById[button.dataset.erasurePreview]); });
    },
  };

  // How the headline money figures add up (financeFigures). Contracted is always
  // collected + waived + outstanding; credit and retained money sit outside that line.
  function moneyBridge(f, projectId, projects) {
    var project = (projects || []).filter(function (p) { return p.id === projectId; })[0];
    var line = function (label, amount, note) {
      return '<div class="flex-row justify-between gap-10 mb-1"><span>' + esc(label) +
        (note ? ' <span class="page-sub">' + esc(note) + '</span>' : '') + '</span><span class="mono">' + naira(amount) + '</span></div>';
    };
    return '<div class="mt-2 mb-2">' + card('How the money adds up',
      '<p class="page-sub mb-2">' + esc(project ? project.name : 'All projects') + ', all time, as of ' + esc(fmtDate(f.as_of)) +
        '. Cancelled reservations are not in contracted, outstanding or overdue.</p>' +
      line('Contracted', f.contracted) +
      line('Collected against contracts', f.collected) +
      line('Waived', f.waived) +
      line('Outstanding', f.outstanding) +
      (f.contracted === null ? '' :
        '<p class="page-sub mb-2">Collected + waived + outstanding = ' + naira((Math.round(f.collected * 100) + Math.round(f.waived * 100) + Math.round(f.outstanding * 100)) / 100) + '</p>') +
      line('of which overdue', f.overdue) +
      (f.unallocated_credit ? line('Unallocated credit', f.unallocated_credit, 'received, not yet on an installment') : '') +
      '<div class="card-section">' +
        '<p class="page-sub mb-1">What makes up cash received</p>' +
        line('Collected against contracts', f.collected) +
        line('Credit', f.credit, 'paid beyond what is contracted') +
        line('Retained from cancelled', f.retained) +
        (f.unlinked ? line('Not linked to a reservation', f.unlinked) : '') +
        line('Cash received', f.cash_received) +
      '</div>' +
      (f.undated_count ? '<p class="page-sub mb-0">Includes ' + R.plural(f.undated_count, 'undated imported payment') + ' (' + naira(f.undated_amount) + '), left out of monthly figures.</p>' : '') +
      (f.refunds_without_amount ? '<p class="page-sub mb-0">' + R.plural(f.refunds_without_amount, 'refund') + ' reported without an amount could not be subtracted.</p>' : '') +
      (f.holds_without_plan ? '<p class="page-sub mb-0">' + R.plural(f.holds_without_plan, 'reservation') + ' without a payment plan is not in contracted.</p>' : ''),
      { flush: false }) + '</div>';
  }

  // Under the 12-month chart: what the window leaves out.
  function collectionsNote(c) {
    return '<div class="page-sub mt-1">The chart covers the last 12 months, as of ' + esc(fmtDate(c.as_of)) + '. All time: ' +
      naira(c.all_time.amount) + ' from ' + R.plural(c.all_time.count, 'payment') + '.' +
      (c.first_payment_date ? ' Earliest dated payment ' + esc(fmtDate(c.first_payment_date)) + '.' : '') +
      (c.undated.count
        ? '<div class="mt-1">' + R.plural(c.undated.count, 'undated imported payment') + ' (' + naira(c.undated.amount) + ') not shown in any month.' +
            R.ctl('payment.undated', ' <button type="button" class="btn-quiet" id="btn-undated">Add the dates</button>') + '</div>'
        : '') +
      '</div>';
  }

  // Give imported payments the date they were actually received. One date per save:
  // tick the payments it applies to. A payment that has a date is never changed.
  async function undatedPaymentsModal() {
    var rows = await api('/payments/undated');
    R.modal({
      title: 'Undated imported payments',
      wide: true,
      submitLabel: rows.length ? 'Save date' : null,
      body: rows.length
        ? '<p class="muted mb-2">Choose the date the money was received, then tick the payments received on that date.</p>' +
          '<label class="field"><span>Date received</span><input class="input" type="date" name="paid_on" max="' + esc(lagosTodayIso()) + '" required></label>' +
          '<div id="undated-list">' + rows.map(function (p) {
            return '<label class="check mb-1"><input type="checkbox" value="' + esc(p.id) + '"> <span>' +
              esc((p.buyer || 'Buyer') + ' · ' + (p.unit_number ? 'unit ' + p.unit_number + ' · ' : '') + (p.project || '') +
                (p.installment_number ? ' · installment ' + p.installment_number : '')) + ' — <span class="mono">' + naira(p.amount) + '</span></span></label>';
          }).join('') + '</div>'
        : '<p class="muted">Every payment has a date.</p>',
      onSubmit: async function (form, close) {
        var values = R.values(form);
        var ids = R.qsa('#undated-list input:checked').map(function (box) { return box.value; });
        if (!ids.length) throw new Error('Tick at least one payment.');
        var result = await api.post('/payments/undated/dates', { ids: ids.slice(0, 500), paid_on: values.paid_on });
        toast(R.plural(result.updated, 'payment') + ' dated.', 'ok');
        close();
        R.reload();
      },
    });
  }

  R.screens.reports = {
    render: async function (view, params, query) {
      if (query.project) projectFilter = query.project;
      var scope = projectFilter ? '?project_id=' + encodeURIComponent(projectFilter) : '';
      var scopeAnd = projectFilter ? '&project_id=' + encodeURIComponent(projectFilter) : '';
      var reportsProjects = await api('/projects');
      var today = localDateStr(new Date());
      var monthStart = today.slice(0, 7) + '-01';

      // 'reports.investor' is owner-only (CLAUDE.md: "only the chairman sees
      // the investor's view"); 'reports.collections'/'reports.rental' are
      // owner+sales_director. A single Promise.all over all three used to
      // reject WHOLE-SCREEN the moment a Sales Director (who is in nav for
      // 'reports', same as owner — neither is in NAV_BY_ROLE's restricted
      // list) hit the investor-only endpoint. Each section now fetches only
      // what its own permission allows, and renders only what it got.
      var canInvestor = R.can('reports.investor');
      var canCollections = R.can('reports.collections');
      var canRental = R.can('reports.rental');
      var canExport = R.can('reports.export');
      var canReferrals = R.can('reports.referrals');
      var canForecast = R.can('reports.forecast');
      // SECTION 8 — owner only, same as reports.investor: this is exposure,
      // not a sales-book number a director's own reports.collections/
      // reports.rental tier would otherwise cover.
      var canLegal = R.can('legal.manage');
      // SECTION 9 — same owner-only tier as legal cases: "Owner can mark the
      // request as submitted... from the financing requests screen."
      var canFinancing = R.can('financing.manage');
      // SECTION 11/12/13 — leaderboard, custom report builder, payment
      // heatmap. All three DIRECTORS-tier (permissions.js), same as
      // reports.collections/reports.rental beside them.
      var canLeaderboard = R.can('reports.leaderboard');
      var canCustomExport = R.can('reports.customExport');
      var canHeatmap = R.can('reports.heatmap');
      // SECTION 18 — same DIRECTORS tier as the three above.
      var canSatisfaction = R.can('reports.satisfaction');
      // FEATURE — VAT compliance. Same DIRECTORS tier as every other report
      // on this screen — the return this workspace's own accountant needs,
      // not the owner-only strategic view reports.investor is.
      var canVat = R.can('reports.vat');
      // SECTION 3 (feature expansion) — communication effectiveness. Same
      // owner-only tier as reports.forecast beside it — both are a
      // workspace-wide operating pattern, not any one director's own book.
      var canCommEffectiveness = R.can('analytics.outcomes');
      // Plans: the collections report and the outcome analytics are Growth features, and the
      // CSV exports too. The server refuses them on a plan without; asking would only fail the
      // whole screen, so a locked card stands in for each (the role check above still applies).
      var planCollections = R.planIncludes('collectionsDashboard');
      var planExports = R.planIncludes('exports');
      // PROMPT 7 — Financial Reconciliation. Owner-only (permissions.js),
      // same tier as reports.investor/reports.forecast beside it.
      var canReconciliation = R.can('reports.reconciliation');
      var leaderboardPeriod = LEADERBOARD_PERIODS.indexOf(query.period) >= 0 ? query.period : 'all_time';

      var results = await Promise.all([
        canInvestor ? api('/reports/investor' + scope) : Promise.resolve(null),
        canCollections && planCollections ? api('/reports/collections?months=12' + scopeAnd) : Promise.resolve(null),
        canRental ? api('/reports/rental') : Promise.resolve(null),
        canReferrals ? api('/reports/referrals') : Promise.resolve(null),
        canForecast ? api('/reports/forecast') : Promise.resolve(null),
        canLegal ? api('/legal-cases/summary') : Promise.resolve(null),
        canLegal ? api('/legal-cases?status=active') : Promise.resolve(null),
        canFinancing ? api('/financing-requests') : Promise.resolve(null),
        canLeaderboard ? api('/reports/leaderboard?period=' + leaderboardPeriod + scopeAnd) : Promise.resolve(null),
        canHeatmap ? api('/reports/payment-heatmap' + scope) : Promise.resolve(null),
        canSatisfaction ? api('/reports/satisfaction') : Promise.resolve(null),
        canVat ? api('/reports/vat' + scope) : Promise.resolve(null),
        canCommEffectiveness && planCollections ? api('/analytics/communication-effectiveness') : Promise.resolve(null),
        // SECTION 4 (feature expansion) — recovery playbook. Same
        // analytics.outcomes gate as communication effectiveness beside it.
        canCommEffectiveness && planCollections ? api('/analytics/recovery-playbook') : Promise.resolve(null),
        // SECTION 5 (feature expansion) — developer DNA profile. Its own
        // permission (analytics.developerDna) — a different data domain
        // than the outcome-database routes above, same owner-only tier.
        R.can('analytics.developerDna') ? api('/analytics/developer-dna') : Promise.resolve(null),
        // PROMPT 7 — Financial Reconciliation. Summary rows only (no items —
        // see reconciliationService.listRuns's own comment); a specific
        // run's items are fetched on demand when its "View" is clicked.
        canReconciliation ? api('/reports/reconciliation/runs') : Promise.resolve(null),
      ]);
      var report = results[0], collections = results[1], rental = results[2], referralStats = results[3], forecast = results[4];
      var legalSummary = results[5], legalCases = results[6], financingRequests = results[7];
      var leaderboard = results[8], heatmap = results[9], satisfaction = results[10];
      var vatReport = results[11];
      var commEffectiveness = results[12];
      var recoveryPlaybook = results[13];
      var developerDna = results[14];
      var reconciliationRuns = results[15];
      var t = report && report.totals;
      // Only a developer who actually runs a rental portfolio sees this
      // section — nothing to report on is nothing to show.
      var hasRentals = rental && (rental.occupancy.occupied > 0 || rental.upcoming_renewals.length > 0);

      // peakAmount is the real figure ("Peak month ₦x") and is only shown
      // when a month actually collected something. peakScale is purely the
      // bar-height denominator and always keeps the +1 divide-by-zero guard
      // — a brand-new workspace with zero collections must not display a
      // literal "Peak month ₦1", but the bars still need a safe divisor.
      var months = collections ? collections.months : [];
      var peakAmount = collections
        ? Math.max.apply(null, months.map(function (m) { return m.amount; }).concat([0]))
        : 0;
      var peakScale = Math.max(peakAmount, 1);
      var hasCollectionsData = Boolean(months.length && peakAmount > 0);
      var MONTH_ABBR = { '01': 'Jan', '02': 'Feb', '03': 'Mar', '04': 'Apr', '05': 'May', '06': 'Jun',
        '07': 'Jul', '08': 'Aug', '09': 'Sep', '10': 'Oct', '11': 'Nov', '12': 'Dec' };

      view.innerHTML =
        head('Reports', 'The summary you send to investors, without rebuilding it in PowerPoint.',
          canExport && !planExports
            ? '<span class="plan-lock-line">' + R.lockLine('exports', 'CSV export') + '</span>'
            : canExport
            ? R.ctl('report.export', '<button class="btn" data-export="customers">Export buyers</button>' +
              '<button class="btn" data-export="schedule">Export schedule</button>' +
              '<button class="btn" data-export="payments">Export payments</button>' +
              '<button class="btn primary" id="btn-print">Print / PDF</button>')
            : '') +

        // Project scope for the whole screen — a dropdown, not pills, since
        // reports are opened far less often than Payments/Buyers/Reservations
        // and every card below that supports project_id (investor summary,
        // collections trend, VAT, payment heatmap, rep leaderboard) reads the
        // same `scope`/`scopeAnd` string built from this one selection.
        (reportsProjects.length > 1
          ? '<div class="filter-row">' +
              '<select class="select" id="reports-filter-project">' +
                '<option value="">All projects</option>' +
                reportsProjects.map(function (p) {
                  return '<option value="' + esc(p.id) + '"' + (projectFilter === p.id ? ' selected' : '') + '>' + esc(p.name) + '</option>';
                }).join('') +
              '</select>' +
            '</div>'
          : '') +

        // SECTION 6 — owner-only, same tier as the investor view it sits
        // above. forecast is null on the very first load of a workspace with
        // no OPENAI_API_KEY AND no cached row yet — getOrGenerateForecast
        // always returns SOMETHING (a rule-based projection at minimum), so
        // null here only means the fetch itself hasn't resolved.
        (canForecast && forecast
          ? card('Completion outlook',
              '<div class="flex-row justify-between align-start gap-10 mb-2">' +
                '<p class="page-sub">' + (forecast.generated_by === 'fallback' ? 'Rule-based projection' : 'AI-generated') +
                  ' · ' + esc(fmtDate(forecast.generated_at)) + (forecast.cached ? ' · cached' : '') + '</p>' +
                '<button class="btn-quiet" id="btn-regenerate-forecast">Regenerate</button>' +
              '</div>' +
              // Projected collections used to be three tiles here, from a
              // second, separate forecast. Cash now has ONE forecast —
              // Intelligence — built from payment history, with its schedule,
              // overdue and actuals kept apart; this card keeps what is not
              // cash (completion dates, default risk, recommended actions).
              '<div class="notice info compact mb-2">' +
                'Projected collections now live in <a href="#/intelligence">Intelligence</a> — one forecast of cash, ' +
                'built from your payment history and compared against what was actually collected.' +
              '</div>' +

              (forecast.payload.project_completions.length
                ? '<div class="card-section">' +
                    '<div class="page-sub label-caps mb-1">Projected completion, at current collection rate</div>' +
                    forecast.payload.project_completions.map(function (p) {
                      return '<div class="flex-row justify-between gap-10 mb-1">' +
                        '<span>' + esc(p.project_name) + '</span>' +
                        '<span class="mono">' + (p.projected_completion_date ? esc(fmtDate(p.projected_completion_date)) : 'Not enough data') + '</span>' +
                      '</div>';
                    }).join('') +
                  '</div>'
                : '') +

              '<div class="card-section">' +
                // Driven by the Payment Stress category (Elevated and Critical),
                // not by the model, and it predicts nothing. A forecast stored before
                // this change has no such list (and its old one is never shown).
                '<div class="page-sub label-caps mb-1">Buyers needing attention</div>' +
                (forecast.payload.buyers_needing_attention
                  ? (forecast.payload.buyers_needing_attention.length
                      ? forecast.payload.buyers_needing_attention.map(function (r) {
                          return '<div class="mb-1"><b>' + esc(r.customer_name) + '</b> ' + stressBadge({ category: r.category }, { noFact: true }) +
                            ((r.reasons || []).length ? '<div class="page-sub">' + esc(r.reasons.join('; ')) + '</div>' : '') + '</div>';
                        }).join('')
                      : '<p class="page-sub mb-0">No buyers currently need attention.</p>')
                  : '<p class="page-sub mb-0">Regenerate the forecast to see buyers needing attention.</p>') +
              '</div>' +

              (forecast.payload.recommended_actions.length
                ? '<div class="card-section">' +
                    '<div class="page-sub label-caps mb-1">Recommended actions</div>' +
                    '<ul class="mb-0">' + forecast.payload.recommended_actions.map(function (a) { return '<li>' + esc(a) + '</li>'; }).join('') + '</ul>' +
                  '</div>'
                : ''),
              { flush: false })
          : '') +

        // SECTION 3 (feature expansion) — communication effectiveness. Only
        // once there is at least one real insight to show — a workspace
        // with too few outcomes yet (every group under min_sample_size)
        // gets nothing here rather than an empty card with a title and no
        // content, same "nothing renders rather than a placeholder"
        // convention the rest of this screen already follows.
        (canCommEffectiveness && commEffectiveness && commEffectiveness.top_insights.length
          ? '<div class="mt-2">' + card('Communication insights',
              '<ul class="mb-0">' +
                commEffectiveness.top_insights.map(function (insight) { return '<li class="mb-1">' + esc(insight) + '</li>'; }).join('') +
              '</ul>'
            ) + '</div>'
          : '') +

        // SECTION 4 (feature expansion) — recovery playbook. 'none' (no
        // arrears — nothing to recover) is excluded from the list itself;
        // the other four stages always render, either the observed
        // numbers or the same "not enough data yet" line every other
        // insufficient-sample state in this feature expansion uses.
        (canCommEffectiveness && recoveryPlaybook
          ? '<div class="mt-2">' + card('Recovery playbook',
              recoveryPlaybook.filter(function (s) { return s.escalation_stage !== 'none'; }).map(recoveryPlaybookRow).join('')
            ) + '</div>'
          : '') +

        // SECTION 5 (feature expansion) — developer DNA profile. Nothing
        // renders until the Monday sweep has computed a row at all (a
        // brand-new workspace's first Monday hasn't happened yet) — same
        // "nothing rather than an empty card" convention as the rest of
        // this screen.
        (developerDna && developerDna.dna
          ? '<div class="mt-2">' + card('Developer DNA', dnaMetricsHtml(developerDna.dna, developerDna.peer_benchmark)) + '</div>'
          : '') +

        (canInvestor
          ? '<div class="grid cols-4 mb-2">' +
              stat('Gross development value', nairaShort(t.gross_development_value)) +
              stat('Contracted', nairaShort(t.contracted_value), { tone: 'gold' }) +
              stat('Cash received to date', nairaShort(t.collected_total), { tone: 'moss', notes: escrowNotes(t.collected_total_in_escrow, t.in_escrow_unmatched, null, nairaShort) }) +
              stat('Receivables outstanding', nairaShort(t.receivables_outstanding), {
                sub: t.receivables_overdue ? nairaShort(t.receivables_overdue) + ' overdue' : 'none overdue',
                tone: t.receivables_overdue ? 'clay' : null,
              }) +
            '</div>'
          : '') +

        (canInvestor && report.figures ? moneyBridge(report.figures, projectFilter, reportsProjects) : '') +

        // SECTION 12 — the other side of the ledger: money going OUT to
        // contractors, on the same investor-only screen as money coming in.
        (canInvestor && report.contractor_payments
          ? '<div class="grid cols-3 mb-2">' +
              stat('Contractor payments — paid', nairaShort(report.contractor_payments.paid_total), { tone: 'moss' }) +
              stat('Contractor payments — pending', nairaShort(report.contractor_payments.pending_total)) +
              stat('Contractor payments — overdue', nairaShort(report.contractor_payments.overdue_total), {
                sub: R.plural(report.contractor_payments.overdue_count, 'payment'),
                tone: report.contractor_payments.overdue_count ? 'clay' : null,
              }) +
            '</div>'
          : '') +

        (canCollections && !planCollections
          ? card('Collections, last 12 months',
              R.emptyState('Unlocked on ' + (R.planRequired('collectionsDashboard') || 'a higher plan'),
                'The collections report and its history are part of the ' + (R.planRequired('collectionsDashboard') || 'next') + ' plan and above. Your payments, receipts and overdue list are unaffected.'))
          : '') +

        (canCollections && planCollections
          ? card('Collections, last 12 months',
              (hasCollectionsData
                ? '<div class="bars">' + months.map(function (m) {
                    var height = Math.max(2, Math.round((m.amount / peakScale) * 100));
                    // The amount is a visible label, not just a title tooltip —
                    // hover does nothing on the touch/mobile devices this app
                    // primarily runs on. title= stays as a bonus for mouse users.
                    // Suppressed below 15% height: on a twelve-bar chart a tall
                    // peak next to several near-flat months left the small
                    // bars' labels overlapping each other and the bar below.
                    return '<div title="' + esc(m.month + ': ' + naira(m.amount)) + '">' +
                      (height > 15 ? '<div class="bar-label">' + esc(nairaShort(m.amount)) + '</div>' : '') +
                      '<div class="bar-track"><div class="bar" data-h="' + height + '"></div></div>' +
                      '<div class="bar-label">' + esc(MONTH_ABBR[m.month.slice(5)] || m.month.slice(5)) + '</div></div>';
                  }).join('') + '</div>' +
                  '<div class="page-sub mt-1">Peak month ' + naira(peakAmount) + '</div>'
                : R.emptyState(collections.all_time.count
                    ? 'No dated payments in the last 12 months'
                    : 'No collections recorded yet')) +
              collectionsNote(collections))
          : '') +

        (canInvestor
          ? card('By project', table(
              [{ label: 'Project' }, { label: 'Units', hideMobile: true }, { label: 'Available', num: true, hideMobile: true },
                { label: 'Reserved', num: true, hideMobile: true }, { label: 'Sold', num: true, hideMobile: true },
                { label: 'Sell-through', num: true, hideMobile: true },
                { label: 'Contracted', num: true, hideMobile: true }, { label: 'Collected', num: true },
                { label: 'Collection rate', num: true, hideMobile: true },
                { label: 'Overdue', num: true }],
              report.projects,
              function (p) {
                return '<tr>' +
                  '<td class="cell-primary">' + esc(p.name) + '<div class="cell-meta">' + esc(p.location || '') + '</div>' +
                    // The phone layout hides the unit columns: say it here instead.
                    '<div class="cell-meta show-mobile">' + p.units.available + ' available · ' + p.units.reserved + ' reserved · ' + p.units.sold + ' sold</div></td>' +
                  '<td class="muted hide-mobile">' + p.units.total +
                    (p.units.planned && p.units.planned !== p.units.total ? '<div class="cell-meta">' + p.units.planned + ' planned</div>' : '') + '</td>' +
                  '<td class="num hide-mobile">' + p.units.available + '</td>' +
                  '<td class="num hide-mobile">' + p.units.reserved + '</td>' +
                  '<td class="num hide-mobile">' + p.units.sold + '</td>' +
                  '<td class="num muted hide-mobile">' + p.sell_through_rate + '%</td>' +
                  '<td class="num hide-mobile">' + nairaShort(p.contracted_value) + '</td>' +
                  '<td class="num moss">' + nairaShort(p.collected_total) + '</td>' +
                  '<td class="num hide-mobile ' + (p.collection_rate >= 70 ? 'moss' : p.collection_rate < 40 ? 'clay' : '') + '">' + p.collection_rate + '%</td>' +
                  '<td class="num ' + (p.receivables_overdue ? 'clay' : 'muted') + '">' + nairaShort(p.receivables_overdue) + '</td>' +
                '</tr>';
              },
              { emptyTitle: 'No projects to report on yet' }
            ), { flush: true })
          : '') +

        // SECTION 5 — cash-bonus totals are deliberately absent (see
        // routes/reports.js's own comment): cash leaves this product's
        // bookkeeping the moment it's handed over, so only what "credit"
        // actually moved is summed here.
        (canReferrals
          ? card('Referral network',
              '<div class="grid cols-3">' +
                stat('Total referrals', String(referralStats.total_referrals)) +
                stat('Conversion rate', referralStats.conversion_rate + '%', {
                  sub: referralStats.completed_referrals + ' converted',
                  tone: referralStats.conversion_rate >= 30 ? 'moss' : null,
                }) +
                stat('Credits given', nairaShort(referralStats.total_credits_given), { tone: 'gold' }) +
              '</div>', { flush: false })
          : '') +

        // FEATURE — VAT compliance. The one deliverable this feature exists
        // for: the return this workspace's own accountant files, built from
        // the same per-payment vat_amount snapshot the receipt shows, so the
        // two can never disagree (routes/reports.js's own comment).
        (canVat && vatReport
          ? card('VAT',
              '<div class="grid cols-3 mb-2">' +
                stat('VATable sales', nairaShort(vatReport.total_vatable_sales)) +
                stat('VAT collected', nairaShort(vatReport.total_vat_collected), { tone: 'gold' }) +
                stat('Payments', String(vatReport.payment_count)) +
              '</div>' +
              (vatReport.period_breakdown.length
                ? table(
                    [{ label: 'Month' }, { label: 'VATable sales', num: true }, { label: 'VAT collected', num: true }, { label: 'Payments', num: true }],
                    vatReport.period_breakdown,
                    function (m) {
                      return '<tr>' +
                        '<td>' + esc(MONTH_ABBR[m.month.slice(5, 7)] + ' ' + m.month.slice(0, 4)) + '</td>' +
                        '<td class="num">' + esc(nairaShort(m.vatable_sales)) + '</td>' +
                        '<td class="num gold">' + esc(nairaShort(m.vat_collected)) + '</td>' +
                        '<td class="num">' + m.payment_count + '</td>' +
                      '</tr>';
                    },
                    { emptyTitle: 'No VAT-inclusive payments yet' }
                  )
                : '<p class="page-sub mt-1">VAT is not enabled, or no payment has recorded a VAT amount yet.</p>'),
              { flush: true })
          : '') +

        // SECTION 11 — sales rep leaderboard. Period is a URL query param
        // (full re-fetch on change, same idiom as query.project's scope
        // above); sort is a local, in-memory re-order (leaderboardSort,
        // module-level like projectFilter) so clicking "Sort by" doesn't
        // cost a network round trip for data already on the page.
        (canLeaderboard
          ? card('Sales rep leaderboard',
              '<div class="filter-row mb-1">' +
                LEADERBOARD_PERIODS.map(function (p) {
                  return '<a class="pill' + (leaderboardPeriod === p ? ' is-on' : '') + '" href="#/reports?period=' + p + '">' +
                    esc(LEADERBOARD_PERIOD_LABELS[p]) + '</a>';
                }).join('') +
              '</div>' +
              '<div class="filter-row mb-1">' +
                Object.keys(LEADERBOARD_SORTS).map(function (key) {
                  return '<a class="pill' + (leaderboardSort === key ? ' is-on' : '') + '" data-leaderboard-sort="' + key + '">' +
                    esc(LEADERBOARD_SORTS[key][0]) + '</a>';
                }).join('') +
              '</div>' +
              '<div id="leaderboard-table">' + leaderboardTableHtml(leaderboard.rows) + '</div>',
              { flush: true })
          : '') +

        // SECTION 12 — custom report builder. No preview fetch: the field
        // list is static (CUSTOM_REPORT_FIELDS on the server), so the whole
        // card is just a checklist and an Export button.
        (canCustomExport && !planExports
          ? card('Custom report builder', R.emptyState('Unlocked on ' + (R.planRequired('exports') || 'a higher plan'),
              'CSV exports are part of the ' + (R.planRequired('exports') || 'next') + ' plan and above.'))
          : '') +
        (canCustomExport && planExports
          ? card('Custom report builder',
              '<p class="page-sub mb-2">Choose the columns you want, then export a CSV with only those.</p>' +
              '<div class="grid cols-3 mb-2" id="custom-report-fields">' +
                CUSTOM_REPORT_FIELD_OPTIONS.map(function (f) {
                  return '<label class="check"><input type="checkbox" value="' + esc(f[0]) + '"' +
                    (CUSTOM_REPORT_DEFAULT_FIELDS.indexOf(f[0]) >= 0 ? ' checked' : '') + '> ' + esc(f[1]) + '</label>';
                }).join('') +
              '</div>' +
              '<button class="btn primary" id="btn-custom-export">Export selected fields</button>',
              { flush: false })
          : '') +

        // SECTION 13 — payment-day heatmap. Day-of-month, not a real
        // calendar (see routes/reports.js's own comment on
        // bucketPaymentsByDayOfMonth for why day 15 has no single weekday to
        // anchor to across a workspace's whole history) — laid out 7-wide in
        // day order, which reads as calendar-like without claiming a
        // precision the data doesn't have.
        (canHeatmap
          ? card('When buyers pay', heatmapGrid(heatmap), { flush: false })
          : '') +

        // SECTION 18 — buyer satisfaction. completed_count is the honest
        // denominator (sent-but-unanswered surveys carry no score), so a
        // workspace that just started handing over units sees "no
        // responses yet" rather than a misleading 0.0 average.
        (canSatisfaction && satisfaction
          ? card('Buyer satisfaction',
              satisfaction.completed_count
                ? '<div class="grid cols-3 mb-2">' +
                    stat('Overall experience', satisfaction.average_overall_score != null ? satisfaction.average_overall_score + ' / 5' : '—') +
                    stat('Construction quality', satisfaction.average_construction_quality_score != null ? satisfaction.average_construction_quality_score + ' / 5' : '—') +
                    stat('Sales experience', satisfaction.average_sales_experience_score != null ? satisfaction.average_sales_experience_score + ' / 5' : '—') +
                  '</div>' +
                  '<div class="page-sub mb-1">' + R.plural(satisfaction.completed_count, 'response') + '</div>' +
                  (satisfaction.recent_comments.length
                    ? satisfaction.recent_comments.map(function (c) {
                        return '<div class="sched-history-row"><div class="page-sub">' + esc(c.customer_name) + ' · ' + esc(fmtDate(c.completed_at)) + '</div>' +
                          '<div>' + esc(c.comments) + '</div></div>';
                      }).join('')
                    : '')
                : R.emptyState('No survey responses yet', 'Sent automatically once a handover checklist is signed off.'),
              { flush: false })
          : '') +

        // "How full is the building" and "how much sold" are different
        // questions with different answers — folding rental units into the
        // sales occupancy numbers above would answer neither correctly.
        (hasRentals
          ? card('Rental portfolio',
              '<div class="grid cols-3">' +
                stat('Occupancy', rental.occupancy.rate + '%', {
                  tone: rental.occupancy.rate >= 70 ? 'moss' : null,
                  sub: rental.occupancy.occupied + ' occupied · ' + rental.occupancy.vacant + ' vacant',
                }) +
                stat('Rental income this month', naira(rental.monthly_rental_income), { tone: 'gold' }) +
                stat('Current monthly rent roll', naira(rental.current_monthly_rent_roll)) +
              '</div>', { flush: false }) +

            card('Renewals due in the next 90 days', table(
              [{ label: 'Tenant' }, { label: 'Unit', hideMobile: true }, { label: 'Monthly rent', num: true },
                { label: 'Tenancy ends' }, { label: '' }],
              rental.upcoming_renewals,
              function (r) {
                return '<tr>' +
                  '<td class="cell-primary">' + esc(r.tenant_name || '—') + '</td>' +
                  '<td class="hide-mobile">' + esc(r.unit_number || '—') + '<div class="cell-meta">' + esc(r.project_name || '') + '</div></td>' +
                  '<td class="num">' + naira(r.current_monthly_rent) + '</td>' +
                  '<td class="muted">' + esc(fmtDate(r.tenancy_end_date)) +
                    '<div class="cell-meta">' + R.plural(r.days_remaining, 'day') + ' left</div></td>' +
                  '<td class="right">' + (R.ctl('reservation.renew', '<button class="btn-quiet" data-renew="' + esc(r.reservation_id) +
                    '" data-buyer-name="' + esc(r.tenant_name || '') + '">Renew tenancy</button>') || '<span class="muted">Head of Sales renews</span>') + '</td>' +
                '</tr>';
              },
              { emptyTitle: 'Nothing expiring soon', emptyHint: 'Renewals due in the next 90 days will appear here.' }
            ), { flush: true })
          : '') +

        // SECTION 8 — active cases, total exposure, what settled this month.
        (canLegal
          ? card('Legal cases',
              '<div class="grid cols-3">' +
                stat('Active cases', String(legalSummary.active_count), { tone: legalSummary.active_count ? 'clay' : null }) +
                stat('Total in dispute', nairaShort(legalSummary.total_in_dispute), { tone: 'clay' }) +
                stat('Settled this month', legalSummary.settled_this_month_count + ' · ' + nairaShort(legalSummary.settled_this_month_amount), { tone: 'moss' }) +
              '</div>', { flush: false })
          : '') +

        (canLegal
          ? card(null, table(
              [{ label: 'Buyer' }, { label: 'Unit', hideMobile: true }, { label: 'Lawyer', hideMobile: true }, { label: '' }],
              legalCases,
              function (c) {
                var unit = c.re_reservations && c.re_reservations.re_units;
                return '<tr>' +
                  '<td class="cell-primary">' + esc((c.re_customers && c.re_customers.full_name) || '—') + '</td>' +
                  '<td class="muted hide-mobile">' + esc((unit && unit.unit_number) || '—') +
                    '<div class="cell-meta">' + esc((unit && unit.re_projects && unit.re_projects.name) || '') + '</div></td>' +
                  '<td class="muted hide-mobile">' + esc(c.lawyer_name || '—') + '</td>' +
                  '<td class="right"><button class="btn-quiet" data-manage-case="' + esc(c.id) + '">Manage</button></td>' +
                '</tr>';
              },
              { emptyTitle: 'No active legal cases' }
            ), { flush: true })
          : '') +

        // SECTION 9 — bank financing requests, owner only.
        (canFinancing
          ? card('Financing requests', table(
              [{ label: 'Buyer' }, { label: 'Bank', hideMobile: true }, { label: 'Amount', num: true },
                { label: 'Status' }, { label: '' }],
              financingRequests,
              function (f) {
                return '<tr>' +
                  '<td class="cell-primary">' + esc((f.re_customers && f.re_customers.full_name) || '—') + '</td>' +
                  '<td class="muted hide-mobile">' + esc(f.bank_name) + '</td>' +
                  '<td class="num">' + naira(f.amount_requested) + '</td>' +
                  '<td>' + badge(f.status) + '</td>' +
                  '<td class="right"><button class="btn-quiet" data-manage-financing="' + esc(f.id) + '">Manage</button></td>' +
                '</tr>';
              },
              { emptyTitle: 'No financing requests yet' }
            ), { flush: true })
          : '') +

        // PROMPT 7 — Financial Reconciliation. Owner-only, at the bottom of
        // the same permission-gated scroll every other report on this
        // screen already uses.
        (canReconciliation
          ? reconciliationCard(reconciliationRuns, monthStart, today)
          : '');

      // Collections bars carry their height as data-h (a CSP with no
      // 'unsafe-inline' in style-src blocks a literal style="height:…"
      // attribute) — this is the one step that turns that number into an
      // actual bar. Same helper the CSS-computed-size convention already
      // uses everywhere else in the app.
      R.applyDynamicStyles(view);
      groupReports(view);

      // Only rendered when canExport. reports.export is DIRECTORS in
      // permissions.js — the same group as reports.collections/reports.rental
      // — so a Sales Director has it too, same as the owner; this null guard
      // is for a role with none of the three (sales_rep, collections,
      // documentation — none of whom even have 'reports' in NAV_BY_ROLE)
      // forcing this URL directly rather than reaching it from the sidebar.
      var printButton = R.qs('#btn-print', view);
      if (printButton) printButton.addEventListener('click', function () { window.print(); });

      var reportsProjectSelect = R.el('reports-filter-project');
      if (reportsProjectSelect) {
        reportsProjectSelect.addEventListener('change', function () {
          projectFilter = reportsProjectSelect.value || null;
          R.reload();
        });
      }

      R.onClick(view, '[data-renew]', async function (button) {
        await renewTenancyModal(button.dataset.renew, button.dataset.buyerName);
      });

      R.onClick(view, '[data-manage-case]', async function (button) {
        await manageLegalCaseModal(button.dataset.manageCase);
        R.reload();
      });

      R.onClick(view, '[data-manage-financing]', async function (button) {
        await manageFinancingModal(button.dataset.manageFinancing, financingRequests);
        R.reload();
      });

      R.onClick(view, '#btn-regenerate-forecast', async function () {
        await api('/reports/forecast?regenerate=true');
        toast('Forecast regenerated.', 'ok');
        R.reload();
      });

      // PROMPT 7 — Financial Reconciliation.
      R.onClick(view, '#btn-run-paystack-reconciliation', async function (button) {
        var from = R.el('recon-from').value, to = R.el('recon-to').value;
        button.disabled = true;
        button.textContent = 'Running…';
        try {
          var run = await api.post('/reports/reconciliation/run', { period_start: from, period_end: to });
          toast(run.matched_count + ' matched, ' + run.unmatched_count + ' unmatched.', run.status === 'clean' ? 'ok' : 'err');
          R.reload();
        } catch (err) {
          toast(err.message, 'err');
          button.disabled = false;
          button.textContent = 'Run Paystack reconciliation';
        }
      });

      R.onClick(view, '#btn-upload-bank-statement', function () { uploadBankStatementModal(); });

      R.onClick(view, '[data-view-reconciliation]', async function (button) {
        await viewReconciliationRunModal(button.dataset.viewReconciliation);
      });

      // Your data, in a file you keep. Also the only backup a developer
      // controls without a Supabase login.
      R.onClick(view, '[data-export]', async function (button) {
        var kind = button.dataset.export;
        await R.downloadCsv('/reports/export/' + kind, 'archta-' + kind + '.csv');
        toast('Exported. Check your downloads.', 'ok');
      });

      // SECTION 11 — sort is local, in-memory: the data for every rep is
      // already on the page (leaderboard.rows), so re-ordering it needs no
      // round trip. Only the table + sort pills re-render, not the period
      // pills or the rest of the screen.
      R.onClick(view, '[data-leaderboard-sort]', function (button) {
        leaderboardSort = button.dataset.leaderboardSort;
        R.qsa('[data-leaderboard-sort]', view).forEach(function (pill) {
          pill.classList.toggle('is-on', pill.dataset.leaderboardSort === leaderboardSort);
        });
        var target = R.qs('#leaderboard-table', view);
        if (target) target.innerHTML = leaderboardTableHtml(leaderboard.rows);
      });

      // SECTION 12 — at least one field required, same rule the server
      // enforces (buildCustomReportColumns) — checked here first so a click
      // with nothing selected gets an immediate answer instead of a 400
      // round trip.
      R.onClick(view, '#btn-undated', undatedPaymentsModal);

      R.onClick(view, '#btn-custom-export', async function () {
        var checked = R.qsa('#custom-report-fields input[type="checkbox"]:checked', view)
          .map(function (input) { return input.value; });
        if (!checked.length) {
          toast('Choose at least one field first.', 'err');
          return;
        }
        await R.downloadCsv('/reports/custom-export?fields=' + checked.join(','), 'archta-custom-report.csv');
        toast('Exported. Check your downloads.', 'ok');
      });
    },
  };

  /* ══ SETTINGS ═══════════════════════════════════════════════════════════ */
  R.screens.settings = {
    render: async function (view, params, query) {
      // A Branch Manager (migrations/097) runs their branch's team and nothing
      // else in Settings — no workspace identity, provider keys, templates or
      // bin — so they get the Team tab alone, whatever the URL asks for.
      if (R.state.user && R.state.user.role === 'branch_manager') {
        return teamTab(view, '<div class="filter-row"><a class="pill is-on" href="#/settings?tab=team">Team &amp; reps</a></div>');
      }
      // Sales Executives, Collections and Documentation have no Settings at all (their nav hides
      // it). A typed or bookmarked address gets a plain answer, not a failed request.
      if (!R.can('settings.read')) {
        view.innerHTML = head('Settings', '') +
          card(null, R.emptyState('Not available', 'Workspace settings are for the owner and Head of Sales. Your own profile and password are under your name, bottom left of the sidebar.'));
        return;
      }
      var tab = query.tab || 'workspace';

      var tabs = '<div class="filter-row">' +
        [['workspace', 'Workspace'], ['team', 'Team & reps'], ['attendance', 'Attendance'], ['notifications', 'Notifications'], ['templates', 'Document templates'],
          ['brand', 'Portal brand'], ['activity', 'Activity log'], ['bin', 'Bin']].filter(function (t) {
          // The brand tab belongs to whoever holds brand.manage (owner, sales director).
          return t[0] !== 'brand' || R.can('brand.manage');
        }).map(function (t) {
          return '<a class="pill' + (tab === t[0] ? ' is-on' : '') + '" href="#/settings?tab=' + t[0] + '">' + t[1] + '</a>';
        }).join('') + '</div>';

      if (tab === 'activity') return activityTab(view, tabs);
      if (tab === 'team') return teamTab(view, tabs);
      if (tab === 'attendance') return attendanceTab(view, tabs, query.month);
      if (tab === 'notifications') return notificationsTab(view, tabs);
      if (tab === 'templates') return templatesTab(view, tabs);
      if (tab === 'brand' && R.can('brand.manage')) return brandTab(view, tabs);
      if (tab === 'bin') return binTab(view, tabs, query.of || 'customers');
      return workspaceTab(view, tabs);
    },
  };

  // The workspace logo picker, shared by the Team tab and the Portal brand tab: one widget, one
  // set of client-side checks (the server re-checks type, content and size), two endpoints.
  // The one check-and-send for a chosen logo file; false when it was refused (and said why).
  async function sendLogo(file, path) {
    // Checked here too, not just via the file input's accept/the server's own validation — an
    // early, specific message beats waiting on a round trip to be told the same thing.
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) {
      toast('Use a JPEG, PNG or WebP image.', 'err');
      return false;
    }
    if (file.size > 2 * 1024 * 1024) {
      toast('That image is larger than 2MB.', 'err');
      return false;
    }
    var base64 = await new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onload = function () { resolve(String(reader.result).split(',')[1]); };
      reader.onerror = function () { reject(new Error('That file could not be read.')); };
      reader.readAsDataURL(file);
    });
    try {
      await api.post(path, { content: base64, content_type: file.type, file_name: file.name });
    } catch (err) {
      // A missing bucket (503) and a refused file already say what is wrong; anything else
      // the server only calls "Something went wrong".
      if (err.status === 500) throw new Error('The logo could not be uploaded just now. Nothing was changed; please try again.');
      throw err;
    }
    return true;
  }

  function wireCompanyLogo(view) {
    var button = R.qs('#btn-company-logo', view);
    if (button) {
      var input = R.qs('#company-logo-file', view);
      button.addEventListener('click', function () { input.click(); });
      input.addEventListener('change', async function () {
        var file = input.files && input.files[0];
        if (!file) return;
        button.disabled = true;
        try {
          if (await sendLogo(file, '/settings/logo')) { toast('Logo updated.', 'ok'); R.reload(); }
        } catch (err) {
          toast(err.message, 'err');
        } finally {
          button.disabled = false;
          input.value = '';
        }
      });
    }
    R.onClick(view, '#btn-company-logo-remove', async function () {
      var confirmed = await R.confirm({
        title: 'Remove the logo?',
        message: 'Receipts, statements and letters made from now on will carry your company name without a logo.',
        confirmLabel: 'Remove logo',
        danger: true,
      });
      if (!confirmed) return;
      await api('/settings/logo', { method: 'DELETE' });
      toast('Logo removed.', 'ok');
      R.reload();
    });
  }

  function wireLogoUpload(view, path) {
    var logoUpload = R.qs('#logo-upload', view);
    if (!logoUpload) return;
    var logoFile = R.qs('#logo-file', view);
    var openLogoPicker = function () { logoFile.click(); };
    logoUpload.addEventListener('click', openLogoPicker);
    logoUpload.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openLogoPicker(); }
    });

    logoFile.addEventListener('change', async function () {
      var file = logoFile.files && logoFile.files[0];
      if (!file) return;

      logoUpload.classList.add('is-working');
      try {
        if (await sendLogo(file, path)) { toast('Logo updated.', 'ok'); R.reload(); }
      } catch (err) {
        toast(err.message, 'err');
      } finally {
        logoUpload.classList.remove('is-working');
        logoFile.value = '';
      }
    });
  }

  // ── Portal brand ─────────────────────────────────────────────────────────
  // What a buyer sees on the portal and the signing page, in place of Archta's. The rules for
  // the name and colour are frontend/brand.js — the same file the API validates with — so the
  // preview below can never accept what the server will refuse. "Powered by Archta" is shown
  // here read-only: the platform operator alone changes it.
  async function brandTab(view, tabs) {
    var BR = window.ArchtaBrand;
    var brand = await api('/settings/brand');

    var logoBlock =
      '<div class="flex-row gap-16">' +
        '<div class="logo-upload" id="logo-upload" tabindex="0" role="button" aria-label="' + (brand.logo_url ? 'Change logo' : 'Add logo') + '">' +
          (brand.logo_url ? '<img src="' + esc(brand.logo_url) + '" alt="Logo">' : '<div class="logo-upload-empty">Add logo</div>') +
          '<div class="logo-upload-overlay">' + (brand.logo_url ? 'Change' : 'Add logo') + '</div>' +
        '</div>' +
        '<input type="file" id="logo-file" accept="image/jpeg,image/png,image/webp" class="hidden">' +
        '<div><div class="cell-primary mb-3px">Logo</div>' +
          '<p class="page-sub mt-0">JPEG, PNG or WebP, up to 2MB. This is your workspace logo, so it also appears on allocation letters and receipts.</p></div>' +
      '</div>';

    view.innerHTML = head('Settings', 'What your buyers see on their portal and signing pages: your name, your logo, your colour.') + tabs +
      '<div class="grid cols-2">' +
        '<div>' +
          card('Portal brand', '<form id="form-brand" novalidate>' +
            '<div class="field"><label for="b-name">Display name</label>' +
              '<input class="input" id="b-name" maxlength="80" autocomplete="off" value="' + esc(brand.display_name || '') + '" placeholder="' + esc(brand.effective_name || 'Adron Homes') + '">' +
              '<p class="field-hint">Shown in the portal header. Leave blank to use your company name from Workspace settings.</p>' +
              '<p class="field-error hidden" id="b-name-error" role="alert"></p></div>' +
            '<div class="field"><label for="b-color">Accent colour</label>' +
              '<div class="flex-row gap-10">' +
                '<input type="color" id="b-picker" aria-label="Pick an accent colour" value="' + esc(brand.accent_color || '#1e4f63') + '">' +
                '<input class="input mono-input" id="b-color" maxlength="7" autocomplete="off" value="' + esc(brand.accent_color || '') + '" placeholder="#1E4F63">' +
              '</div>' +
              '<p class="field-hint">Used for buttons and links. Text on it turns black or white automatically. A colour too light to read as a link is refused. Leave blank for the default.</p>' +
              '<p class="field-error hidden" id="b-color-error" role="alert"></p></div>' +
            '<button class="btn primary mt-1" type="submit">Save brand</button>' +
          '</form>') +
          '<div class="mt-2">' + card('Logo', logoBlock) + '</div>' +
          '<div class="mt-2">' + card('"Powered by" line',
            '<p class="fs-13-5 lh-loose">' + (brand.show_powered_by
              ? 'A small “Powered by Archta” line is shown at the bottom of your buyers’ portal and signing pages.'
              : 'The “Powered by Archta” line is hidden on your buyers’ pages.') +
            '</p><p class="page-sub mt-1">This is not a setting you can change here. To change it, contact Archta support.</p>') + '</div>' +
        '</div>' +
        '<div>' +
          card('Preview — what a buyer sees',
            '<div id="brand-preview" class="brand-preview">' +
              '<div class="portal-header"><span class="portal-mark" id="bp-mark" hidden></span>' +
                '<img class="portal-logo" id="bp-logo" alt="" hidden><span class="portal-brand" id="bp-name"></span></div>' +
              '<div class="stat-label">Balance</div><div class="stat-value gold">₦4,500,000</div>' +
              // The same classes the buyer pages use: "Pay now" is the tinted button there, and the
              // solid one is what they see to continue or to sign.
              '<div class="mt-1"><button type="button" class="btn brass" id="bp-pay">Pay now</button> ' +
                '<button type="button" class="btn primary" id="bp-btn">Sign document</button> ' +
                '<button type="button" class="drill ml-1" id="bp-link">View receipt</button></div>' +
              '<div class="mt-1"><span class="badge low">Next payment 30 Jan by 6pm</span></div>' +
              '<div class="portal-footer-line mt-2" id="bp-powered"' + (brand.show_powered_by ? '' : ' hidden') + '>Powered by Archta</div>' +
            '</div>') +
        '</div>' +
      '</div>';

    var nameInput = R.el('b-name');
    var colorInput = R.el('b-color');
    var picker = R.el('b-picker');
    var preview = R.el('brand-preview');

    // Redraws the preview from what is typed. The name and logo go in through textContent / an
    // <img> property, never HTML, same as the portal itself.
    function update() {
      var typed = nameInput.value.replace(/\s+/g, ' ').trim();
      var nameError = '';
      var shownName = brand.effective_name || 'Your company';
      if (typed) {
        var n = BR.validateDisplayName(typed);
        if (n.ok) shownName = n.value; else nameError = n.error;
      }
      R.el('b-name-error').textContent = nameError;
      R.el('b-name-error').classList.toggle('hidden', !nameError);

      var hex = colorInput.value.trim();
      var colorError = '';
      var theme = null;
      if (hex) {
        var t = BR.themeFor(hex);
        if (t.ok) theme = t; else colorError = t.error;
      }
      R.el('b-color-error').textContent = colorError;
      R.el('b-color-error').classList.toggle('hidden', !colorError);
      BR.setThemeVars(preview.style, theme);

      R.el('bp-name').textContent = shownName;
      var mark = R.el('bp-mark');
      var logo = R.el('bp-logo');
      if (brand.logo_url && /^https:\/\//.test(brand.logo_url)) {
        logo.src = brand.logo_url;
        logo.alt = shownName;
        logo.hidden = false;
        mark.hidden = true;
        logo.onerror = function () { logo.hidden = true; mark.hidden = false; };
      } else {
        logo.hidden = true;
      }
      var letter = BR.monogramFor(shownName);
      mark.textContent = letter || '◆';
      mark.classList.toggle('is-monogram', Boolean(letter));
      mark.hidden = !logo.hidden;
    }

    nameInput.addEventListener('input', update);
    colorInput.addEventListener('input', function () {
      if (/^#[0-9a-fA-F]{6}$/.test(colorInput.value.trim())) picker.value = colorInput.value.trim().toLowerCase();
      update();
    });
    picker.addEventListener('input', function () { colorInput.value = picker.value; update(); });
    update();

    guardedSubmit(R.qs('#form-brand', view), async function () {
      var name = nameInput.value.replace(/\s+/g, ' ').trim();
      var hex = colorInput.value.trim();
      // Refuse here with the same rules and message the server would give; the server checks again.
      if (name) { var nv = BR.validateDisplayName(name); if (!nv.ok) throw new Error(nv.error); }
      if (hex) { var tv = BR.themeFor(hex); if (!tv.ok) throw new Error(tv.error); }
      await api.put('/settings/brand', { display_name: name || null, accent_color: hex || null });
      toast('Portal brand saved.', 'ok');
      R.reload();
    });

    wireLogoUpload(view, '/settings/brand/logo');
  }

  // Item 13 — every placeholder documentService actually substitutes into a
  // document template, spelled out once in plain language rather than a
  // bare list of tag names.
  var TEMPLATE_PLACEHOLDERS = [
    ['buyer_name', "the buyer's full name"],
    ['unit_number', 'the unit number, e.g. A101'],
    ['unit_type', 'e.g. 3-bedroom flat'],
    ['project_name', 'the project/estate name'],
    ['project_location', "the project's address"],
    ['total_amount', 'the contract or plan value'],
    ['date', "today's date"],
    ['company_name', 'your company name'],
    ['reference_number', "this document's own reference number"],
    ['signature_block', "the buyer's actual signature"],
  ];

  // SECTION 8 — document template editor. Owner-only content behind a tab
  // anyone who can open Settings can click through to (same as every other
  // owner-gated card on the Workspace tab) — the API itself (settings.write)
  // is the real gate; this just avoids a confusing empty screen for someone
  // who taps the tab without the permission to save anything here.
  async function templatesTab(view, tabs) {
    view.innerHTML = head('Settings', 'The default Nigerian-law template for each legal document type, customizable per workspace.') + tabs +
      (R.can('settings.write')
        ? '<div class="card"><div class="card-body">' +
            '<div class="field"><label for="tpl-select">Document type</label>' +
              '<select class="select" id="tpl-select"></select></div>' +
            // Item 13 — the placeholder legend used to trail the textarea as
            // a dense one-line footnote, after a big block of HTML most
            // owners are not comfortable editing. Leading with it as a
            // proper list, plus a live preview below the textarea (the
            // receipt template card already does this), lets someone check
            // their change actually worked without having to read the
            // markup itself.
            '<div class="template-placeholder-legend mb-2">' +
              '<div class="page-sub label-caps mb-1">Placeholders — insert any of these anywhere in the template</div>' +
              '<div class="template-placeholder-list">' +
                TEMPLATE_PLACEHOLDERS.map(function (p) { return '<code>{{' + p[0] + '}}</code> <span class="page-sub">' + p[1] + '</span>'; }).join('') +
              '</div>' +
              '<p class="field-hint mt-1"><code>{{signature_block}}</code> — the buyer\'s actual signature — must appear ' +
                'somewhere in the template, or saving is refused.</p>' +
            '</div>' +
            '<div class="field"><label for="tpl-html">Template HTML <span class="muted">(this uses HTML formatting — if you\'re not comfortable editing markup, it\'s safe to leave as the default, or ask a developer)</span></label>' +
              '<textarea class="textarea mono-input" id="tpl-html" rows="14"></textarea>' +
            '</div>' +
            '<div class="field"><label>Preview</label><div class="receipt-preview" id="tpl-preview"></div></div>' +
            '<div class="btn-row"><button class="btn primary" id="tpl-save">Save</button>' +
              '<button class="btn" id="tpl-reset">Reset to default</button></div>' +
            '<p class="page-sub mt-1" id="tpl-status"></p>' +
          '</div></div>' +

          // SECTION 5 — receipt header/footer only: what a receipt actually
          // STATES (amount, receipt number, installment breakdown) is never
          // editable here, same boundary receiptService.buildReceiptHtml
          // enforces server-side.
          '<div class="card"><div class="card-head"><div class="card-title">Receipt template</div></div>' +
            '<div class="card-body">' +
              '<p class="field-hint mb-2">Customize the letterhead and footer of your payment receipts. ' +
                'The amount, receipt number and installment details are never editable — there is nothing financial ' +
                'to get wrong here. Both fields are optional and use HTML formatting; leave them blank to use the ' +
                'plain default letterhead if you\'re not comfortable editing markup.</p>' +
              '<label class="check mb-1"><input type="checkbox" id="rtpl-logo" checked> Show company logo in the default header</label>' +
              '<label class="check mb-2"><input type="checkbox" id="rtpl-address" checked> Show company address/phone in the default footer</label>' +
              '<div class="grid cols-2">' +
                '<div class="field"><label for="rtpl-header">Header HTML <span class="muted">(optional — replaces the default letterhead)</span></label>' +
                  '<textarea class="textarea mono-input" id="rtpl-header" rows="6" maxlength="2000" placeholder="Leave blank to use the default company name + logo"></textarea></div>' +
                '<div class="field"><label>Preview</label><div class="receipt-preview" id="rtpl-header-preview"></div></div>' +
              '</div>' +
              '<div class="grid cols-2">' +
                '<div class="field"><label for="rtpl-footer">Footer HTML <span class="muted">(optional — replaces the default disclaimer/contact line)</span></label>' +
                  '<textarea class="textarea mono-input" id="rtpl-footer" rows="4" maxlength="1000" placeholder="Leave blank to use the default disclaimer"></textarea></div>' +
                '<div class="field"><label>Preview</label><div class="receipt-preview" id="rtpl-footer-preview"></div></div>' +
              '</div>' +
              '<button class="btn primary" id="rtpl-save">Save receipt template</button>' +
            '</div></div>'
        : '<div class="card"><div class="card-body"><p class="muted">Only the workspace owner can customize document templates.</p></div></div>');

    if (!R.can('settings.write')) return;

    var receiptTemplate = await api('/settings/receipt-template');
    R.el('rtpl-logo').checked = receiptTemplate.show_logo !== false;
    R.el('rtpl-address').checked = receiptTemplate.show_developer_address !== false;
    R.el('rtpl-header').value = receiptTemplate.header_html || '';
    R.el('rtpl-footer').value = receiptTemplate.footer_html || '';

    function refreshReceiptPreview() {
      // The developer's own content, previewed in their own browser as
      // they type it — the same trust boundary the template actually
      // renders under server-side (receiptService's own comment: owner-
      // authored HTML, not buyer-supplied), so innerHTML here is fine.
      R.el('rtpl-header-preview').innerHTML = R.el('rtpl-header').value || '<span class="muted">Default letterhead</span>';
      R.el('rtpl-footer-preview').innerHTML = R.el('rtpl-footer').value || '<span class="muted">Default disclaimer</span>';
    }
    refreshReceiptPreview();
    R.el('rtpl-header').addEventListener('input', refreshReceiptPreview);
    R.el('rtpl-footer').addEventListener('input', refreshReceiptPreview);

    R.onClick(view, '#rtpl-save', async function () {
      var headerHtml = R.el('rtpl-header').value;
      var footerHtml = R.el('rtpl-footer').value;
      if (headerHtml.length > 2000) throw new Error('Header HTML must be 2000 characters or fewer.');
      if (footerHtml.length > 1000) throw new Error('Footer HTML must be 1000 characters or fewer.');

      await api.patch('/settings/receipt-template', {
        header_html: headerHtml,
        footer_html: footerHtml,
        show_logo: R.el('rtpl-logo').checked,
        show_developer_address: R.el('rtpl-address').checked,
      });
      toast('Receipt template saved.', 'ok');
    });

    var templates = await api('/documents/templates');
    var select = R.el('tpl-select');
    select.innerHTML = templates.map(function (t) {
      return '<option value="' + t.doc_type + '">' +
        formatDocType(t.doc_type) + (t.is_custom ? ' (customized)' : ' (default)') + '</option>';
    }).join('');

    // Same trust boundary as refreshReceiptPreview above — owner-authored
    // HTML, previewed in their own browser. The placeholders stay literal
    // ({{buyer_name}} etc.) rather than substituted — real buyer data only
    // ever fills them in at generation time — but seeing the structure
    // render is still the whole point: someone unsure about their markup
    // can tell at a glance whether a tag was left unclosed, not by reading
    // the HTML itself.
    function refreshTemplatePreview() {
      R.el('tpl-preview').innerHTML = R.el('tpl-html').value || '<span class="muted">Nothing to preview yet.</span>';
    }

    function renderCurrent() {
      var t = templates.filter(function (x) { return x.doc_type === select.value; })[0];
      R.el('tpl-html').value = t.template_html;
      R.el('tpl-status').textContent = t.is_custom
        ? 'This workspace has customized this template.'
        : 'Using the shipped default template.';
      refreshTemplatePreview();
    }
    renderCurrent();
    select.addEventListener('change', renderCurrent);
    R.el('tpl-html').addEventListener('input', refreshTemplatePreview);

    R.onClick(view, '#tpl-save', async function () {
      var updated = await api.put('/documents/templates/' + select.value, { template_html: R.el('tpl-html').value });
      var idx = templates.findIndex(function (x) { return x.doc_type === select.value; });
      templates[idx] = updated;
      select.options[select.selectedIndex].text = select.value.replace(/_/g, ' ') + ' (customized)';
      R.el('tpl-status').textContent = 'This workspace has customized this template.';
      toast('Template saved.', 'ok');
    });

    R.onClick(view, '#tpl-reset', async function () {
      var updated = await api.put('/documents/templates/' + select.value, { template_html: '' });
      var idx = templates.findIndex(function (x) { return x.doc_type === select.value; });
      templates[idx] = updated;
      select.options[select.selectedIndex].text = select.value.replace(/_/g, ' ') + ' (default)';
      renderCurrent();
      toast('Reset to the default template.', 'ok');
    });
  }

  async function workspaceTab(view, tabs) {
    // FEATURE — VAT compliance. Its own endpoint (not folded into GET
    // /settings) because it is owner-only end to end, same as Paystack/
    // WhatsApp above — only fetched at all when this caller can act on it,
    // matching those two cards' own conditional render.
    var canConfigureVat = R.can('settings.write');
    var results = await Promise.all([api('/settings'), canConfigureVat ? api('/settings/vat') : Promise.resolve(null)]);
    var settings = results[0], vatSettings = results[1];

    view.innerHTML = head('Settings', 'Workspace configuration — letterhead, provider keys, commission default and who gets told what. Your own profile and password are under your name, bottom left of the sidebar.') + tabs +
      '<div class="grid cols-2">' +
        '<div>' +
          card('Company', '<form id="form-org">' +
            '<div class="field"><label for="s-company">Company name</label>' +
              '<input class="input" id="s-company" name="company_name" value="' + esc(settings.company_name || '') + '" placeholder="Adron Homes"></div>' +
            '<div class="field"><label for="s-logo">Logo</label>' +
              (settings.logo_url ? '<img class="company-logo-preview" src="' + esc(settings.logo_url) + '" alt="Current logo">' : '') +
              '<div class="company-logo-row">' +
                '<input class="input" id="s-logo" name="logo_url" type="url" value="' + esc(settings.logo_url || '') + '" placeholder="https://…">' +
                R.ctl('settings.logo', '<button type="button" class="btn" id="btn-company-logo">Upload logo</button>' +
                  '<input type="file" id="company-logo-file" accept="image/jpeg,image/png,image/webp" class="hidden">') +
              '</div>' +
              '<p class="field-hint">JPEG, PNG or WebP, up to 2MB. Printed on receipts, statements and letters. ' +
                'The address box accepts only the address of a logo already uploaded here.</p>' +
              (settings.logo_url ? R.ctl('settings.logo', '<button type="button" class="btn-quiet" id="btn-company-logo-remove">Remove logo</button>') : '') +
            '</div>' +
            '<div class="field"><label for="s-address">Address</label>' +
              '<input class="input" id="s-address" name="address" value="' + esc(settings.address || '') + '"></div>' +
            '<div class="field-row">' +
              '<div class="field"><label for="s-phone">Phone</label>' +
                '<input class="input" id="s-phone" name="phone" value="' + esc(settings.phone || '') + '"></div>' +
              '<div class="field"><label for="s-website">Website</label>' +
                '<input class="input" id="s-website" name="website" value="' + esc(settings.website || '') + '"></div>' +
            '</div>' +
            '<div class="field"><label for="s-regno">Registration number <span class="muted">(CAC RC/BN, optional)</span></label>' +
              '<input class="input" id="s-regno" name="registration_number" value="' + esc(settings.registration_number || '') + '" placeholder="RC 1234567">' +
              '<p class="field-hint">Printed on allocation letters and receipts alongside your address. Leave blank until you\'re CAC-registered.</p></div>' +
            R.ctl('settings.save', '<button class="btn primary mt-1" type="submit" data-settings-save>Save company details</button>') +
          '</form>') +

          card('Payments — Paystack',
            (R.can('settings.write')
              ? '<p class="field-hint mb-2">Without your own Paystack keys, buyers cannot pay online. Add your Paystack public and secret keys so payments go directly into your account.</p>' +
                '<form id="form-paystack">' +
                  '<div class="field"><label for="s-pk-public">Public key</label>' +
                    '<input class="input" id="s-pk-public" autocomplete="off" name="paystack_public_key" value="' + esc(settings.paystack_public_key || '') + '" placeholder="pk_live_…"></div>' +
                  '<div class="field"><label for="s-pk-secret">Secret key</label>' +
                    '<input class="input" id="s-pk-secret" name="paystack_secret_key" type="password" autocomplete="new-password" placeholder="' +
                      (settings.paystack_configured ? 'Configured, ending in ' + esc(settings.paystack_secret_key_last4) + ' — leave blank to keep' : 'sk_live_…') + '">' +
                    '<p class="field-hint">Never shown again once saved. Leave blank to keep the current key.</p></div>' +
                  '<div class="field-row">' +
                    '<button class="btn primary" type="submit">Save</button>' +
                    '<button class="btn" type="button" id="btn-test-paystack">Test key</button>' +
                  '</div>' +
                '</form>'
              : '<p class="muted">' +
                (settings.paystack_configured
                  ? 'Configured, ending in ' + esc(settings.paystack_secret_key_last4) + '.'
                  : 'Not configured — card payments use the platform default account.') +
                ' Only the workspace owner can change this.</p>')) +

          // SECTION 5 — off (reward type 'none') until a developer opts in, so
          // a workspace that never opens this card is never on the hook for a
          // reward nobody configured — see migrations/024's default.
          card('Referral rewards', '<p class="field-hint mb-2">Every buyer gets their own code automatically. ' +
            'Choose what happens when someone they referred makes their first payment.</p>' +
            '<form id="form-referrals">' +
              '<div class="field"><label for="s-ref-type">Reward</label>' +
                '<select class="select" id="s-ref-type" name="referral_reward_type">' +
                  ['none', 'credit', 'cash'].map(function (t) {
                    var labels = { none: 'No reward — track referrals only', credit: 'Balance credit (applied automatically)', cash: 'Cash bonus (paid manually — files a task for the owner)' };
                    return '<option value="' + t + '"' + (settings.referral_reward_type === t ? ' selected' : '') + '>' + labels[t] + '</option>';
                  }).join('') +
                '</select></div>' +
              '<div class="field"><label for="s-ref-amount">Reward amount (₦)</label>' +
                '<input class="input" id="s-ref-amount" name="referral_reward_amount" type="text" inputmode="decimal" autocomplete="off" spellcheck="false" data-money value="' + esc(settings.referral_reward_amount || 0) + '"></div>' +
              R.ctl('settings.save', '<button class="btn primary mt-1" type="submit" data-settings-save>Save reward</button>') +
            '</form>') +
        '</div>' +

        '<div>' +
          // SECTION 5/9 — no platform-wide fallback the way Email/SMS have
          // one (see notificationService.resolveWhatsAppCredentials) — a
          // workspace without its own WhatsApp Business number has no WhatsApp
          // sending at all; nothing is ever sent from a shared Archta number.
          // #wa-automation (filled by loadWhatsAppAutomation) shows the
          // connection, the automatic-sending switch and the test message.
          card('WhatsApp',
            (R.can('settings.write')
              ? '<p class="field-hint mb-2">Connect your own WhatsApp Business number (a Meta Business app with WhatsApp Cloud API enabled). Archta has no shared number: nothing is sent over WhatsApp until you connect one, and automatic sending stays off until you switch it on below.</p>' +
                // Item 9 — this is not a secret, it is an address Meta needs
                // to be told about: without it pasted into the Meta App
                // dashboard, incoming WhatsApp messages and delivery
                // statuses have nowhere to arrive. It only ever accepts a
                // request signed with the App secret below, so publishing
                // it here (and to Meta) is safe.
                '<div class="field"><label for="s-wa-webhook-url">Webhook URL</label>' +
                  '<div class="flex-row gap-10">' +
                    '<input class="input mono" id="s-wa-webhook-url" value="' + esc((window.__API_BASE__ || '') + '/webhooks/whatsapp') + '" readonly>' +
                    '<button class="btn-quiet" type="button" id="btn-copy-wa-webhook">Copy</button>' +
                  '</div>' +
                  '<p class="field-hint">Paste this into the Meta App dashboard, under WhatsApp → Configuration → Callback URL.</p>' +
                '</div>' +
                '<form id="form-whatsapp">' +
                  '<div class="field"><label for="s-wa-phone">Phone number ID</label>' +
                    '<input class="input" id="s-wa-phone" autocomplete="off" name="whatsapp_phone_number_id" inputmode="numeric" value="' + esc(settings.whatsapp_phone_number_id || '') + '">' +
                    '<p class="field-hint">Digits only, from WhatsApp → API Setup. One number can be connected to one Archta workspace.</p></div>' +
                  '<div class="field"><label for="s-wa-business">Business account ID</label>' +
                    '<input class="input" id="s-wa-business" autocomplete="off" name="whatsapp_business_account_id" value="' + esc(settings.whatsapp_business_account_id || '') + '"></div>' +
                  '<div class="field"><label for="s-wa-token">Access token</label>' +
                    '<input class="input" id="s-wa-token" name="whatsapp_token" type="password" autocomplete="new-password" placeholder="' +
                      (settings.whatsapp_configured ? 'Configured, ending in ' + esc(settings.whatsapp_token_last4) + ' — leave blank to keep' : 'EAAG…') + '">' +
                    '<p class="field-hint">Never shown again once saved. Leave blank to keep the current token.</p></div>' +
                  '<div class="field"><label for="s-wa-app-secret">App secret</label>' +
                    '<input class="input" id="s-wa-app-secret" name="whatsapp_app_secret" type="password" autocomplete="new-password" placeholder="' +
                      (settings.whatsapp_app_secret_configured ? 'Configured, ending in ' + esc(settings.whatsapp_app_secret_last4) + ' — leave blank to keep' : 'From the Meta App dashboard') + '">' +
                    '<p class="field-hint">From App settings → Basic on the Meta App dashboard. Needed to receive replies: a message sent to your number is accepted only when Meta signed it with this secret, so without it buyers\' replies (STOP included) are refused and automatic sending cannot be switched on. Never shown again once saved.</p></div>' +
                  '<button class="btn primary mt-1" type="submit">Save</button>' +
                '</form>'
              : '<p class="muted">' +
                (settings.whatsapp_configured
                  ? 'Configured.'
                  : 'Not connected.') +
                ' Only the workspace owner can change the connection.</p>') +
            '<div id="wa-automation" class="mt-3"></div>') +

          // FEATURE — VAT compliance. Owner only, same tier as Paystack and
          // WhatsApp above — this decides what every receipt from here on
          // states was charged in tax, workspace-wide.
          (canConfigureVat
            ? card('VAT Configuration', '<p class="field-hint mb-2">' +
                'Nigeria standard rate is 7.5%. Applies to every payment recorded from the moment you save this, ' +
                'not retroactively — past receipts keep showing whatever was true when they were issued.</p>' +
                '<form id="form-vat">' +
                  '<label class="check mb-2"><input type="checkbox" id="s-vat-enabled" name="enabled"' +
                    (vatSettings.enabled ? ' checked' : '') + '> <span>Enable VAT</span></label>' +
                  '<div class="field"><label for="s-vat-rate">VAT rate (%)</label>' +
                    '<input class="input" id="s-vat-rate" name="rate" type="number" min="0" max="100" step="0.1" value="' + esc(vatSettings.rate) + '"></div>' +
                  '<div class="field"><label for="s-vat-inclusive">Prices are</label>' +
                    '<select class="select" id="s-vat-inclusive" name="inclusive">' +
                      '<option value="false"' + (!vatSettings.inclusive ? ' selected' : '') + '>VAT-exclusive (added on top)</option>' +
                      '<option value="true"' + (vatSettings.inclusive ? ' selected' : '') + '>VAT-inclusive (already included)</option>' +
                    '</select></div>' +
                  '<button class="btn primary mt-1" type="submit">Save VAT settings</button>' +
                '</form>')
            : '') +

          // SECTION 25 — owner only, same tier as everything else this
          // workspace's whole book is worth (the investor report, the full
          // audit export).
          (R.can('settings.backup')
            ? card('Data backup', '<p class="field-hint mb-2">Every buyer, reservation, payment, document, unit, project, ' +
                'commission, activity and audit entry as one CSV each, zipped. Once a day.</p>' +
                '<button class="btn" type="button" id="btn-workspace-backup">Download backup</button>')
            : '') +

          // Visible to every role, not gated behind settings.write — these
          // are the same three documents anyone creating an account already
          // agreed to on the sign-up screen; a team member should be able to
          // find them again without asking the owner.
          card('Legal', '<p class="field-hint mb-2">The terms your workspace operates under, and how buyer and staff data is handled.</p>' +
            '<div class="btn-row">' +
              '<a class="btn" href="/privacy.html" target="_blank" rel="noopener">Privacy policy</a>' +
              '<a class="btn" href="/terms.html" target="_blank" rel="noopener">Terms &amp; conditions</a>' +
              '<a class="btn" href="/refund-policy.html" target="_blank" rel="noopener">Refund policy</a>' +
            '</div>') +
        '</div>' +
      '</div>';

    lockSettingsForms(view, ['#form-org', '#form-referrals']);
    wireCompanyLogo(view);
    var settingCards = Array.prototype.filter.call(view.querySelectorAll('.card'), titleOfBlock);
    if (settingCards.length) {
      var holder = settingCards[0];
      while (holder.parentNode !== view) holder = holder.parentNode;
      jumpBar(settingCards.map(function (c) { return { label: titleOfBlock(c), target: c }; }), holder);
    }
    guardedSubmit(R.qs('#form-org', view), async function (form) {
      await api.put('/settings', R.values(form));
      toast('Company details saved.', 'ok');
    });

    // Owner-only cards — absent from the DOM entirely for anyone else, so
    // these two forms only exist to wire up when they were actually rendered.
    var paystackForm = R.qs('#form-paystack', view);
    if (paystackForm) {
      guardedSubmit(paystackForm, async function (form) {
        var v = R.values(form);
        var payload = { paystack_public_key: v.paystack_public_key || null };
        // Blank means "leave the saved key alone" — the field never shows the
        // real value again once set, so blank cannot mean "clear it".
        if (v.paystack_secret_key) payload.paystack_secret_key = v.paystack_secret_key;
        await api.put('/settings/paystack', payload);
        toast('Paystack settings saved.', 'ok');
        R.reload();
      });
    }

    guardedSubmit(R.qs('#form-referrals', view), async function (form) {
      var v = R.values(form);
      // zero is a real setting ("no reward"); anything else is judged as typed (amount.js)
      v.referral_reward_amount = window.AmountRule.parse(v.referral_reward_amount, { allowZero: true, blank: 'Enter the reward amount (0 for none).' });
      await api.put('/settings', v);
      toast('Referral reward saved.', 'ok');
    });

    R.onClick(view, '#btn-test-paystack', async function () {
      var secretKey = R.qs('#s-pk-secret', view).value.trim();
      if (!secretKey) { toast('Enter a secret key to test first.', 'err'); return; }
      var result = await api.post('/settings/paystack/test', { secret_key: secretKey });
      toast(result.valid ? 'Paystack key is valid.' : (result.reason || 'Paystack rejected this key.'), result.valid ? 'ok' : 'err');
    });

    var vatForm = R.qs('#form-vat', view);
    if (vatForm) {
      guardedSubmit(vatForm, async function (form) {
        var v = R.values(form);
        await api.patch('/settings/vat', { enabled: v.enabled, rate: v.rate, inclusive: v.inclusive === 'true' });
        toast('VAT settings saved.', 'ok');
        R.reload();
      });
    }

    R.onClick(view, '#btn-copy-wa-webhook', async function (button) {
      await R.copyText(R.qs('#s-wa-webhook-url', view).value);
      button.textContent = 'Copied ✓';
      setTimeout(function () { button.textContent = 'Copy'; }, 1700);
    });

    var whatsappForm = R.qs('#form-whatsapp', view);
    if (whatsappForm) {
      guardedSubmit(whatsappForm, async function (form) {
        var v = R.values(form);
        var payload = {
          whatsapp_phone_number_id: v.whatsapp_phone_number_id || null,
          whatsapp_business_account_id: v.whatsapp_business_account_id || null,
        };
        if (v.whatsapp_token) payload.whatsapp_token = v.whatsapp_token;
        if (v.whatsapp_app_secret) payload.whatsapp_app_secret = v.whatsapp_app_secret;
        await api.put('/settings/whatsapp', payload);
        toast('WhatsApp settings saved.', 'ok');
        R.reload();
      });
    }

    loadWhatsAppAutomation(view);

    // R.onClick already disables the button and shows is-working for the
    // duration, and toasts a thrown error — no manual try/catch needed here,
    // same as every other button on this screen.
    R.onClick(view, '#btn-workspace-backup', async function () {
      var result = await api.post('/settings/backup', {});
      // R.openFile clicks a real anchor — CLAUDE.md's own "Downloads go
      // through R.openFile()" gotcha: a bare window.open here would be
      // dropped by a mobile popup blocker since the signed URL had to be
      // awaited first.
      R.openFile(result.url, 'archta-backup-' + R.todayISO() + '.zip');
      toast('Backup ready — ' + result.tables.length + ' files, ' + Math.round(result.size_bytes / 1024) + ' KB.', 'ok');
    });
  }

  // TASK 2.11 — split out of workspaceTab: escalation email, reply-to,
  // receipt/alert toggles, and the two provider cards (Resend, Termii) that
  // used to live on the Workspace tab. Every field, every endpoint and every
  // test button here is unchanged from workspaceTab's own — this is a move,
  // not a rebuild, since all of it already worked.
  // SECTION 14 — labels + a one-line description of when each type sends,
  // so a developer editing "document_ready" without opening the code still
  // knows what triggers it. overdue_reminder and welcome are shown as
  // "Not yet sent automatically" — see notificationService.js's own
  // comment on why those two are configurable but not wired to a live send.
  var EMAIL_TEMPLATE_META = {
    receipt: ['Payment receipt', 'Sent to the buyer every time a payment is recorded.'],
    portal_link: ['Portal link', 'Sent when staff email a buyer their payment-account link.'],
    document_ready: ['Document ready to sign', 'Sent when a deed, subscriber’s agreement or power of attorney is generated.'],
    overdue_reminder: ['Overdue reminder', 'Not yet sent automatically — buyer reminders currently go by SMS only.'],
    welcome: ['Welcome', 'Not yet sent automatically — this deployment sends no email at sign-up.'],
  };
  var EMAIL_TEMPLATE_VARIABLES = ['buyer_name', 'amount', 'unit', 'due_date', 'portal_link'];

  function emailTemplateRow(t) {
    var meta = EMAIL_TEMPLATE_META[t.template_type] || [t.template_type, ''];
    return '<div class="drawer-section">' +
      '<div class="flex-row justify-between gap-10">' +
        '<div><b>' + esc(meta[0]) + '</b><div class="page-sub">' + esc(meta[1]) + '</div></div>' +
        (t.is_custom ? badge('generated') : badge('pending')) +
      '</div>' +
      '<div class="mt-1"><button class="btn-quiet" data-toggle-email-template="' + esc(t.template_type) + '">' +
        (t.is_custom ? 'Edit' : 'Customize') + '</button></div>' +
      '<div class="hidden mt-2" data-email-template-editor="' + esc(t.template_type) + '">' +
        '<div class="field"><label for="et-subject-' + esc(t.template_type) + '">Subject</label>' +
          '<input class="input" id="et-subject-' + esc(t.template_type) + '" value="' + esc(t.subject) + '" maxlength="200"></div>' +
        '<div class="field"><label for="et-body-' + esc(t.template_type) + '">Body (HTML)</label>' +
          '<textarea class="textarea mono-input" id="et-body-' + esc(t.template_type) + '" rows="8" maxlength="5000">' + esc(t.body_html) + '</textarea>' +
          '<p class="field-hint">Available variables: ' +
            EMAIL_TEMPLATE_VARIABLES.map(function (v) { return '<code>{{' + v + '}}</code>'; }).join(', ') + '</p></div>' +
        '<div class="field-row">' +
          '<button class="btn primary" data-save-email-template="' + esc(t.template_type) + '">Save</button>' +
          (t.is_custom ? '<button class="btn" data-reset-email-template="' + esc(t.template_type) + '">Reset to default</button>' : '') +
        '</div>' +
      '</div>' +
    '</div>';
  }

  // Workspace settings are read by a Head of Sales and saved by the owner alone: the fields
  // are shown read-only, with the reason, instead of a Save button the server would refuse.
  function lockSettingsForms(view, selectors) {
    if (R.may('settings.save')) return;
    selectors.forEach(function (selector) {
      var form = R.qs(selector, view);
      if (!form) return;
      R.qsa('input, select, textarea', form).forEach(function (field) { field.disabled = true; });
      form.insertAdjacentHTML('beforeend', '<p class="field-hint">Only the workspace owner can change these.</p>');
    });
  }

  async function notificationsTab(view, tabs) {
    var canManageTemplates = R.can('settings.write');
    var results = await Promise.all([
      api('/settings'),
      canManageTemplates ? api('/settings/email-templates') : Promise.resolve([]),
    ]);
    var settings = results[0];
    var emailTemplates = results[1];

    view.innerHTML = head('Settings', 'Who gets told what, and which of your own providers send it.') + tabs +
      '<div class="grid cols-2">' +
        '<div>' +
          card('Notifications', '<form id="form-notify">' +
            '<div class="field"><label for="s-md">Escalation email</label>' +
              '<input class="input" id="s-md" name="notify_md_email" type="email" value="' + esc(settings.notify_md_email || '') + '" placeholder="md@company.com">' +
              '<p class="field-hint">Where final-notice and unassigned-arrears alerts go. Usually the MD.</p></div>' +
            '<div class="field"><label for="s-reply">Reply-to address</label>' +
              '<input class="input" id="s-reply" name="reply_to_email" type="email" value="' + esc(settings.reply_to_email || '') + '" placeholder="sales@company.com">' +
              '<p class="field-hint">Where a buyer\'s reply to a receipt lands.</p></div>' +
            '<label class="check"><input type="checkbox" name="notify_on_payment"' + (settings.notify_on_payment !== false ? ' checked' : '') + '>' +
              '<span>Email the buyer a receipt when a payment is recorded</span></label>' +
            '<label class="check"><input type="checkbox" name="notify_on_overdue"' + (settings.notify_on_overdue !== false ? ' checked' : '') + '>' +
              '<span>Alert the sales rep each morning when their buyer misses a payment</span></label>' +
            '<label class="check"><input type="checkbox" name="notify_payment_reminders"' + (settings.notify_payment_reminders ? ' checked' : '') + '>' +
              '<span>Text buyers automatically — 3 days before a payment is due, and the morning after one is missed' +
              '<br><span class="field-hint mt-2px">Goes to your customers and costs per SMS, so this one is off until you turn it on. ' +
              'Buyers past a gentle reminder are skipped — those are conversations, not texts.</span></span></label>' +
            '<div class="field mt-2"><label for="s-rate">Default commission rate</label>' +
              '<input class="input" id="s-rate" name="default_commission_rate" type="number" min="0" max="100" step="0.1" value="' + esc(settings.default_commission_rate || 0) + '">' +
              '<p class="field-hint">Percent. Applied to a new sales rep unless you set theirs individually.</p></div>' +
            '<div class="field"><label for="s-payby">Outright sales: days to pay</label>' +
              '<select class="select" id="s-payby" name="outright_pay_by_days">' +
                (settings.outright_pay_by_options || [7, 14, 30]).map(function (n) {
                  return '<option value="' + n + '"' + (Number(settings.outright_pay_by_days || 14) === n ? ' selected' : '') + '>' + n + ' days</option>';
                }).join('') +
              '</select>' +
              '<p class="field-hint">Pre-fills the "Pay by" date when someone creates an outright sale; it can still be changed for each sale. ' +
                'Changing this does not move the pay-by date of a sale that already exists.</p></div>' +
            R.ctl('settings.save', '<button class="btn primary mt-1" type="submit" data-settings-save>Save preferences</button>') +
          '</form>') +

          // Item 12 — moved under Notifications (was stacked under SMS in
          // the right column) so the two "what gets said" cards — general
          // preferences and the templates that back them — sit together,
          // rather than the templates trailing the two unrelated provider
          // credential cards on the other side.
          (canManageTemplates
            ? card('Email templates', emailTemplates.map(emailTemplateRow).join(''))
            : '') +
        '</div>' +

        '<div>' +
          card('Email',
            (R.can('settings.write')
              ? '<p class="field-hint mb-2">Optional. Without this, receipts, portal links and alerts still send — they just arrive from Archta rather than your own domain.</p>' +
                '<form id="form-email">' +
                  '<div class="field"><label for="s-resend-key">Resend API key</label>' +
                    '<input class="input" id="s-resend-key" name="resend_api_key" type="password" autocomplete="new-password" placeholder="' +
                      (settings.resend_configured ? 'Configured, ending in ' + esc(settings.resend_api_key_last4) + ' — leave blank to keep' : 're_…') + '">' +
                    '<p class="field-hint">Never shown again once saved. Leave blank to keep the current key.</p></div>' +
                  '<div class="field"><label for="s-resend-from">From email address</label>' +
                    '<input class="input" id="s-resend-from" autocomplete="off" name="resend_from_email" type="email" value="' + esc(settings.resend_from_email || '') + '" placeholder="receipts@yourcompany.com">' +
                    '<p class="field-hint">Must belong to a domain verified in your own Resend account, or Resend will refuse to send.</p></div>' +
                  '<div class="field-row">' +
                    '<button class="btn primary" type="submit">Save</button>' +
                    '<button class="btn" type="button" id="btn-test-email">Send test email</button>' +
                  '</div>' +
                '</form>'
              : '<p class="muted">' +
                (settings.resend_configured
                  ? 'Configured — sending from ' + esc(settings.resend_from_email || 'your domain') + '.'
                  : 'Not configured — email sends from Archta\'s default address.') +
                ' Only the workspace owner can change this.</p>')) +

          card('SMS — Termii',
            (R.can('settings.write')
              ? '<p class="field-hint mb-2">SMS is sent only through your own Termii account. Without a key and sender ID here, no text goes out: not payment confirmations, not due-date reminders, not SMS campaigns. Email and WhatsApp are not affected.</p>' +
                '<form id="form-termii">' +
                  '<div class="field"><label for="s-termii-sender">Sender ID</label>' +
                    '<input class="input" id="s-termii-sender" autocomplete="off" name="termii_sender_id" value="' + esc(settings.termii_sender_id || '') + '" placeholder="AdronHomes" maxlength="11">' +
                    '<p class="field-hint">Must already be registered with Termii — an unregistered sender ID is rejected at send time, not here.</p></div>' +
                  '<div class="field"><label for="s-termii-key">Termii API key</label>' +
                    '<input class="input" id="s-termii-key" name="termii_api_key" type="password" autocomplete="new-password" placeholder="' +
                      (settings.termii_configured ? 'Configured, ending in ' + esc(settings.termii_api_key_last4) + ' — leave blank to keep' : 'TLxxxxxxxxxxxxxxxxxxxxxxxxxxxx') + '">' +
                    '<p class="field-hint">Never shown again once saved. Leave blank to keep the current key.</p></div>' +
                  '<div class="field"><label for="s-termii-test-to">Test number</label>' +
                    '<input class="input" id="s-termii-test-to" type="tel" placeholder="0803…" autocomplete="off">' +
                    '<p class="field-hint">Where the test button below sends a real text.</p></div>' +
                  '<div class="field-row">' +
                    '<button class="btn primary" type="submit">Save</button>' +
                    '<button class="btn" type="button" id="btn-test-termii">Send test text</button>' +
                  '</div>' +
                '</form>'
              : '<p class="muted">' +
                (settings.termii_configured
                  ? 'Configured, sender ID ' + esc(settings.termii_sender_id || '—') + '.'
                  : 'Not configured — no SMS is sent until the owner adds a Termii key and sender ID.') +
                ' Only the workspace owner can change this.</p>')) +
        '</div>' +
      '</div>';

    lockSettingsForms(view, ['#form-notify']);
    guardedSubmit(R.qs('#form-notify', view), async function (form) {
      await api.put('/settings', R.values(form));
      toast('Preferences saved.', 'ok');
    });

    var emailForm = R.qs('#form-email', view);
    if (emailForm) {
      guardedSubmit(emailForm, async function (form) {
        var v = R.values(form);
        var payload = { resend_from_email: v.resend_from_email || null };
        if (v.resend_api_key) payload.resend_api_key = v.resend_api_key;
        await api.put('/settings/email', payload);
        toast('Email settings saved.', 'ok');
        R.reload();
      });
    }

    R.onClick(view, '#btn-test-email', async function () {
      var apiKey = R.qs('#s-resend-key', view).value.trim();
      var from = R.qs('#s-resend-from', view).value.trim();
      if (!apiKey || !from) { toast('Enter both an API key and a From address to test.', 'err'); return; }
      var result = await api.post('/settings/email/test', { resend_api_key: apiKey, resend_from_email: from });
      toast(result.valid ? 'Test email sent — check your inbox.' : (result.reason || 'Could not send the test email.'), result.valid ? 'ok' : 'err');
    });

    var termiiForm = R.qs('#form-termii', view);
    if (termiiForm) {
      guardedSubmit(termiiForm, async function (form) {
        var v = R.values(form);
        var payload = { termii_sender_id: v.termii_sender_id || null };
        if (v.termii_api_key) payload.termii_api_key = v.termii_api_key;
        await api.put('/settings/termii', payload);
        toast('SMS settings saved.', 'ok');
        R.reload();
      });
    }

    R.onClick(view, '#btn-test-termii', async function () {
      var apiKey = R.qs('#s-termii-key', view).value.trim();
      var senderId = R.qs('#s-termii-sender', view).value.trim();
      var to = R.qs('#s-termii-test-to', view).value.trim();
      if (!apiKey || !senderId) { toast('Enter both a sender ID and an API key to test.', 'err'); return; }
      if (!to) { toast('Enter a phone number to send the test to.', 'err'); return; }
      var result = await api.post('/settings/termii/test', { termii_api_key: apiKey, termii_sender_id: senderId, to: to });
      toast(result.valid ? 'Test text sent — check your phone.' : (result.reason || 'Could not send the test text.'), result.valid ? 'ok' : 'err');
    });

    // SECTION 14 — same show/hide-behind-a-toggle idiom as every other
    // "expand for detail" control on this screen set (plan history, previous
    // document versions), not a real tab: five editors on screen at once
    // would be a wall of textareas nobody scrolls past.
    R.qsa('[data-toggle-email-template]', view).forEach(function (button) {
      button.addEventListener('click', function () {
        var editor = R.qs('[data-email-template-editor="' + button.dataset.toggleEmailTemplate + '"]', view);
        editor.classList.toggle('hidden');
      });
    });

    R.onClick(view, '[data-save-email-template]', async function (button) {
      var type = button.dataset.saveEmailTemplate;
      var subject = R.qs('#et-subject-' + type, view).value.trim();
      var bodyHtml = R.qs('#et-body-' + type, view).value.trim();
      if (!subject || !bodyHtml) {
        toast('Both a subject and a body are required.', 'err');
        return;
      }
      await api.patch('/settings/email-templates/' + type, { subject: subject, body_html: bodyHtml });
      toast('Template saved.', 'ok');
      R.reload();
    });

    R.onClick(view, '[data-reset-email-template]', async function (button) {
      var type = button.dataset.resetEmailTemplate;
      var confirmed = await R.confirm({
        title: 'Reset this template?',
        message: 'This deletes your customization and goes back to the built-in email.',
        confirmLabel: 'Reset',
      });
      if (!confirmed) return;
      await api.patch('/settings/email-templates/' + type, { subject: '', body_html: '' });
      toast('Reset to the default.', 'ok');
      R.reload();
    });

    await quietHoursCard(view);
  }

  // Audit C2-L1 — quiet hours. Automated buyer messages (reminders, agents, scheduled
  // messages, campaigns) are held inside the window and go when it ends; receipts and
  // replies to a buyer's own message are never held. Editable by settings.write only.
  async function quietHoursCard(view) {
    var q;
    try { q = await api('/settings/quiet-hours'); } catch (e) { return; }
    var canEdit = R.can('settings.write') && q.available;
    function hourOptions(selected) {
      var out = '';
      for (var h = 0; h < 24; h++) {
        out += '<option value="' + h + '"' + (h === Number(selected) ? ' selected' : '') + '>' + (h < 10 ? '0' : '') + h + ':00</option>';
      }
      return out;
    }
    var dis = canEdit ? '' : ' disabled';
    var html = card('Quiet hours',
      '<form id="form-quiet-hours">' +
        '<label class="check"><input type="checkbox" name="enabled"' + (q.enabled ? ' checked' : '') + dis + '>' +
          '<span>Hold automated messages to buyers overnight (Lagos time)</span></label>' +
        '<div class="grid cols-2 mt-1">' +
          '<div class="field"><label for="qh-start">From</label><select class="select" id="qh-start" name="start"' + dis + '>' + hourOptions(q.start) + '</select></div>' +
          '<div class="field"><label for="qh-end">Until</label><select class="select" id="qh-end" name="end"' + dis + '>' + hourOptions(q.end) + '</select></div>' +
        '</div>' +
        '<p class="field-hint">Reminders, follow-ups, scheduled messages and the referral and construction notices that would go out in this window wait and go when it ends. ' +
          'Campaigns cannot be sent in it. Receipts, and replies to a buyer who has just written to you, are never held. ' +
          'Separately, a buyer gets at most ' + esc(q.daily_cap) + ' automated reminders or follow-ups a day.</p>' +
        (q.available ? '' : '<p class="field-hint">Quiet hours need a database update that has not been applied yet.</p>') +
        (canEdit ? '<button class="btn primary mt-1" type="submit">Save quiet hours</button>' : '') +
      '</form>');
    view.insertAdjacentHTML('beforeend', html);
    var form = R.qs('#form-quiet-hours', view);
    if (!form || !canEdit) return;
    form.addEventListener('submit', async function (event) {
      event.preventDefault();
      var button = form.querySelector('button[type=submit]');
      button.disabled = true;
      try {
        await api.put('/settings/quiet-hours', {
          enabled: form.elements.enabled.checked,
          start: Number(form.elements.start.value),
          end: Number(form.elements.end.value),
        });
        toast('Quiet hours saved.', 'ok');
        R.reload();
      } catch (err) {
        toast(err.message, 'err');
      } finally {
        button.disabled = false;
      }
    });
  }

  // Same disable-and-spin protection R.onClick already gives every button —
  // these three Settings forms submit directly rather than through
  // R.modal(), and were the one place in the app missing it entirely: no
  // visual feedback, and nothing stopping a double-click from firing two
  // concurrent requests (a real race on the password form, which bumps
  // token_version and returns a fresh token per request).
  function guardedSubmit(form, handler) {
    form.addEventListener('submit', async function (e) {
      e.preventDefault();
      var submit = R.qs('[type="submit"]', form);
      if (submit && submit.disabled) return;
      if (submit) { submit.disabled = true; submit.classList.add('is-working'); }
      try {
        await handler(form);
      } catch (err) {
        toast(err.message, 'err');
      } finally {
        if (submit) { submit.disabled = false; submit.classList.remove('is-working'); }
      }
    });
  }

  // ── Role-change guards ────────────────────────────────────────────────
  // There used to be a hand-copied ROLE_RANK map and a ROLE_LOSS_GROUPS list
  // here, mirroring src/services/permissions.js's own ROLE_RANK and
  // capabilitiesLostGoingFrom() literally field-for-field — exactly the
  // "second copy of a rule the server already computes" CLAUDE.md's
  // per-workspace-credentials and RBAC sections both warn against. Neither
  // copy is needed: realestate.js's request() already attaches the full
  // parsed JSON body to a failed request as `err.body`, and
  // PATCH /settings/team/:id already answers a downgrade attempted without
  // confirm_downgrade with exactly this shape in its 409 body —
  // { downgrade: true, current_role_label, new_role_label, loses: [...] }
  // (src/routes/settings.js, built from permissions.js's own ROLE_RANK and
  // ROLE_LOSS_GROUPS). Both call sites below now read that instead of
  // precomputing it — the first attempt costs nothing extra for a lateral
  // move or a promotion, and only a genuine downgrade ever needs a second
  // round trip. Self-inviting at a lower role is the same story: rather
  // than duplicating that check too, the invite submit below just lets
  // POST /settings/team/invite reject it (inviteService.js already throws
  // the identical message), and the modal's own error display shows it.

  // Shown once, to the person who just created the invitation: the email may never arrive,
  // and nothing can read the link back afterwards.
  function showInviteLink(email, result) {
    var link = result.invite_url.charAt(0) === '/' ? window.location.origin + result.invite_url : result.invite_url;
    R.modal({
      title: 'Invitation link',
      body:
        '<p>' + (result.emailed === 'sent' ? 'We emailed this link to ' : 'The email was not sent. Send this link yourself to ') +
          '<b>' + esc(email) + '</b>. It works once and expires in 7 days.</p>' +
        '<div class="field"><label for="invite-link">Link</label>' +
          '<input class="input" id="invite-link" readonly value="' + esc(link) + '"></div>' +
        '<p class="field-hint">Only an account signed in with ' + esc(email) + ' can use it. It is not shown again: send a new invitation if it is lost.</p>',
      submitLabel: 'Copy link',
      onSubmit: async function (form, close) {
        try {
          await navigator.clipboard.writeText(link);
          toast('Link copied.', 'ok');
          close();
        } catch (err) {
          toast('Could not copy. Select the link instead.', 'err');
        }
      },
    });
  }

  // Audit C1-L15 — the owner can require two-factor sign-in of everyone in the workspace
  // (PUT /settings/security). Their own must be on first; the server refuses otherwise.
  async function securityCard(view) {
    var sec;
    try { sec = await api('/settings/security'); } catch (e) { return; }
    var missing = Number(sec.members_without_2fa || 0);
    var html = card('Security',
      '<div class="field"><label><input type="checkbox" id="sec-require-2fa"' + (sec.require_2fa ? ' checked' : '') +
        (!sec.require_2fa && !sec.your_2fa_enabled ? ' disabled' : '') + '> Require two-factor sign-in for everyone in this workspace</label>' +
      '<p class="field-hint">' +
        (sec.require_2fa
          ? 'Required. Anyone without it switched on can sign in but cannot open anything in this workspace until they set it up from their account.'
          : (sec.your_2fa_enabled
            ? 'Optional at the moment. When required, people without it are asked to set it up before they can work.'
            : 'Switch on two-factor sign-in for your own account first (your name, bottom left).')) +
        (missing ? ' ' + missing + (missing === 1 ? ' person here does' : ' people here do') + ' not have it on yet.' : '') +
      '</p></div>');
    view.insertAdjacentHTML('beforeend', html);
    var box = R.qs('#sec-require-2fa', view);
    if (!box) return;
    box.addEventListener('change', async function () {
      var want = box.checked;
      if (want && missing) {
        var ok = await R.confirm({
          title: 'Require two-factor sign-in?',
          message: missing + (missing === 1 ? ' person' : ' people') + ' in this workspace will not be able to open anything here until they switch it on.',
          confirmLabel: 'Require it',
        });
        if (!ok) { box.checked = false; return; }
      }
      try {
        await api.put('/settings/security', { require_2fa: want });
        toast(want ? 'Two-factor sign-in is now required.' : 'Two-factor sign-in is no longer required.', 'ok');
        R.reload();
      } catch (err) {
        box.checked = !want;
        toast(err.message, 'err');
      }
    });
  }

  async function teamTab(view, tabs) {
    var results = await Promise.all([
      api('/settings/team'), api('/sales-reps?include_inactive=true'),
      // Workspace settings (settings.read) only feed the logo widget below,
      // which needs settings.write anyway; a Branch Manager has neither.
      R.can('settings.read') ? api('/settings') : Promise.resolve({}),
    ]);
    var team = results[0], reps = results[1], settings = results[2];
    function invitableRole(role) {
      return (team.invitable_roles || []).some(function (r) { return r.role === role; });
    }

    // The effective logo, from wherever it actually lives — GET /settings
    // already merges teams.logo_url for the response, so this widget works
    // identically for a solo workspace (re_org_settings.logo_url) and a team
    // (teams.logo_url), without needing to know which.
    var logoUrl = settings.logo_url;
    // Branding is workspace settings — "Cannot change workspace settings
    // (commission default, notifications, branding)" applies to a Sales
    // Director exactly as it does to PUT /settings, and POST /settings/logo
    // is gated the same way (owner only). A director can still reach this
    // screen (team management is theirs), so the upload widget itself is
    // what has to stay out of their way rather than 403 on click.
    var canEditLogo = R.can('settings.write');
    var logoBlock = canEditLogo
      ? '<div class="card mb-2"><div class="card-body flex-row gap-16">' +
          '<div class="logo-upload" id="logo-upload" tabindex="0" role="button" ' +
              'aria-label="' + (logoUrl ? 'Change workspace logo' : 'Add workspace logo') + '">' +
            (logoUrl
              ? '<img src="' + esc(logoUrl) + '" alt="Workspace logo">'
              : '<div class="logo-upload-empty">Add logo</div>') +
            '<div class="logo-upload-overlay">' + (logoUrl ? 'Change' : 'Add logo') + '</div>' +
          '</div>' +
          '<input type="file" id="logo-file" accept="image/jpeg,image/png,image/webp" class="hidden">' +
          '<div><div class="cell-primary mb-3px">Workspace logo</div>' +
            '<p class="page-sub mt-0">JPEG, PNG or WebP, up to 2MB. Shown here and on allocation letters and receipts.</p></div>' +
        '</div></div>'
      : '';

    view.innerHTML = head('Team & sales reps', team.is_team ? 'A shared workspace.' : 'A solo workspace.') + tabs +
      logoBlock +

      card('People', table(
        [{ label: 'Name' }, { label: 'Email', hideMobile: true }, { label: 'Role' },
          { label: 'Last active', hideMobile: true }, { label: 'Membership' }, { label: '' }],
        team.members,
        function (m) {
          // m.manageable is the server's own answer (permissions.
          // memberChangeRefusal) — an owner, Head of Sales or Branch Manager
          // row is the owner's alone to change.
          var canManage = m.role !== 'owner' && m.id && R.can('team.manageMembers') && m.manageable !== false;
          // Item 10 — "online" is real presence (re_sessions.last_used_at
          // within the last 5 minutes, computed server-side), not the
          // Membership badge beside it, which only ever says whether this
          // person has accepted their invite. Someone who signed in weeks
          // ago but is using the app right now on that same still-valid
          // token now correctly shows "Online now" here, not a stale
          // last-login date next to a badge that looks like it agrees.
          var lastActive = m.online
            ? '<span class="presence-online">● Online now</span>'
            : esc((m.last_active_at || m.last_login_at) ? R.fmtRelative(m.last_active_at || m.last_login_at) : 'never signed in');
          return '<tr>' +
            '<td class="cell-primary">' + esc(m.full_name || '—') + '</td>' +
            '<td class="muted hide-mobile">' + esc(m.email || '') + '</td>' +
            '<td class="muted">' + esc(m.role_label || m.role) +
              (m.status === 'invited' && m.invited_role && m.invited_role !== m.role
                ? '<div class="cell-meta">invited as ' + esc(m.invited_role) + '</div>' : '') +
              (m.invite_expired ? '<div class="cell-meta">link expired — invite them again</div>' : '') + '</td>' +
            '<td class="muted hide-mobile">' + lastActive + '</td>' +
            '<td>' + badge(m.status) + '</td>' +
            // The owner cannot be removed or re-roled — the API refuses it,
            // and offering the buttons anyway is just a dead end with a
            // confirmation on it. nowrap keeps up to three buttons on one
            // tidy line on desktop; people-actions lets them wrap onto their
            // own lines once the row is too narrow for that, on mobile.
            '<td class="right nowrap people-actions">' + (
              canManage
                ? R.ctl('team.manage', '<button class="btn-quiet" data-change-role="' + esc(m.id) + '" data-current="' + esc(m.role) +
                  '" data-name="' + esc(m.full_name || m.email || 'this person') + '">Change role</button> ')
                : ''
            ) + (
              m.role !== 'owner' && m.status === 'active' && m.id
                ? R.ctl('team.makeOwner', '<button class="btn-quiet" data-make-owner="' + esc(m.id) + '" data-name="' +
                  esc(m.full_name || m.email || 'this person') + '">Make owner</button> ')
                : ''
            ) + (m.branch_permissions && team.can_configure_branch_managers && m.status !== 'removed'
              ? '<button class="btn-quiet" data-branch-perms="' + esc(m.id) + '">Permissions</button> '
              : ''
            ) + (
              // Audit C2-L7: a waiting invitation can be sent again (a new link; the old one
              // stops working) or cancelled, without removing anybody.
              m.status === 'invited' && m.id && invitableRole(m.invited_role || m.role)
                ? R.ctl('team.invite', '<button class="btn-quiet" data-reinvite="' + esc(m.id) + '">Send again</button> ')
                : ''
            ) + (m.role !== 'owner' && m.status === 'invited' && m.id && m.manageable !== false
              ? R.ctl('team.manage', '<button class="btn-quiet" data-cancel-invite="' + esc(m.id) + '" data-name="' +
                esc(m.email || 'this person') + '">Cancel invite</button>')
              : m.role !== 'owner' && m.status !== 'removed' && m.id && m.manageable !== false
              ? R.ctl('team.manage', '<button class="btn-quiet" data-remove="' + esc(m.id) + '" data-name="' +
                esc(m.full_name || m.email || 'this person') + '">Remove</button>')
              : '') + '</td>' +
          '</tr>';
        },
        { cards: true, emptyTitle: 'Just you so far' }
      ), {
        flush: true,
        actions: team.is_team
          ? R.ctl('team.invite', '<button class="btn-quiet" id="btn-invite">Invite someone</button>')
          : '<button class="btn-quiet" id="btn-make-team">Turn this into a team</button>',
      }) +

      (team.is_team && team.team && R.can('settings.write')
        ? card('Team name',
            '<p class="muted mb-2">Your staff see this in the workspace list and on invitations. ' +
              'The company name printed for buyers is on the Workspace tab.</p>' +
            '<p><strong>' + esc(team.team.name) + '</strong></p>',
            { actions: '<button class="btn-quiet" id="btn-rename-team">Rename</button>' })
        : '') +

      card('Sales reps', table(
        [{ label: 'Rep' }, { label: 'Email', hideMobile: true }, { label: 'Commission', num: true }, { label: 'Status' }, { label: '' }],
        reps,
        function (rep) {
          return '<tr>' +
            '<td class="cell-primary">' + esc((rep.users && rep.users.full_name) || '—') + '</td>' +
            '<td class="muted hide-mobile">' + esc((rep.users && rep.users.email) || '') + '</td>' +
            '<td class="num">' + (rep.commission_rate || 0) + '%</td>' +
            '<td>' + badge(rep.active ? 'active' : 'none') + '</td>' +
            '<td class="right nowrap">' +
              '<button class="btn-quiet" data-profile="' + esc(rep.id) + '">Profile</button> ' +
              R.ctl('rep.write', '<button class="btn-quiet" data-rate="' + esc(rep.id) + '" data-current="' + esc(rep.commission_rate || 0) + '">Set rate</button>') +
            '</td>' +
          '</tr>';
        },
        {
          emptyTitle: 'No sales reps yet',
          emptyHint: 'A rep is a person in your workspace tagged for this product. Reservations are assigned to them and commission accrues on every payment.',
        }
      ), { flush: true, actions: R.ctl('rep.write', '<button class="btn-quiet" id="btn-add-rep">Add a rep</button>') });

    wireLogoUpload(view, '/settings/logo');

    // Bound before the awaits below, so the button works as soon as it is on screen.
    var renameTeam = R.qs('#btn-rename-team', view);
    if (renameTeam) {
      renameTeam.addEventListener('click', function () {
        R.modal({
          title: 'Rename the team',
          body:
            '<div class="field"><label for="tm-rename">Team name</label>' +
              '<input class="input" id="tm-rename" name="name" required maxlength="120" value="' + esc(team.team.name) + '"></div>',
          submitLabel: 'Save name',
          onSubmit: async function (form, close) {
            await api.patch('/settings/team', R.values(form));
            close();
            await R.refreshWorkspaces();
            toast('Team renamed.', 'ok');
            R.reload();
          },
        });
      });
    }

    if (R.can('security.require2fa')) await securityCard(view);

    R.onClick(view, '[data-branch-perms]', async function (button) {
      var member = team.members.filter(function (m) { return m.id === button.dataset.branchPerms; })[0];
      if (!member) return;
      var saved = await openBranchPermissionsModal({
        name: member.full_name || member.email,
        permissions: member.branch_permissions,
        save: function (toggles) {
          return api.patch('/settings/team/' + member.id + '/branch-permissions', { permissions: toggles });
        },
      });
      if (saved) R.reload();
    });

    var invite = R.qs('#btn-invite', view);
    if (invite) {
      invite.addEventListener('click', function () {
        // Only the roles THIS caller may hand out — team.invitable_roles,
        // from GET /settings/team — so an owner sees all four and a Sales
        // Director never sees "Head of Sales" offered only to be refused
        // after they have already typed the address (only the owner may
        // appoint a second one).
        R.modal({
          title: 'Invite someone',
          body:
            '<div class="field"><label for="inv-email">Email</label>' +
              '<input class="input" id="inv-email" name="email" type="email" required></div>' +
            '<div class="field"><label for="inv-role">Role</label>' +
              '<select class="select" id="inv-role" name="role">' +
                team.invitable_roles.map(function (r) {
                  return '<option value="' + esc(r.role) + '">' + esc(r.label) + '</option>';
                }).join('') +
              '</select></div>' +
            '<p class="field-hint">They join by opening an invitation link, whether or not they already have an account. ' +
              'We email it and also show it to you to send yourself. It works once and expires in 7 days.</p>',
          submitLabel: 'Send invite',
          onSubmit: async function (form, close) {
            var v = R.values(form);
            // Inviting your own address at a role below the one you already
            // hold is how somebody would otherwise demote themselves with no
            // other owner's say-so. src/services/inviteService.js already
            // rejects exactly that (comparing against permissions.js's own
            // ROLE_RANK) and throws the identical message below — this used
            // to duplicate that check client-side to fail before a round
            // trip, but it's rare enough (an admin inviting themselves) that
            // the one extra request isn't worth hand-copying the server's
            // rank table for.
            var result = await api.post('/settings/team/invite', v);
            close();
            R.reload();
            showInviteLink(v.email, result);
          },
        });
      });
    }

    R.qsa('[data-change-role]', view).forEach(function (button) {
      button.addEventListener('click', function () {
        R.modal({
          title: 'Change role — ' + button.dataset.name,
          body:
            '<div class="field"><label for="role-select">New role</label>' +
              '<select class="select" id="role-select" name="role">' +
                team.invitable_roles.map(function (r) {
                  return '<option value="' + esc(r.role) + '"' +
                    (r.role === button.dataset.current ? ' selected' : '') + '>' + esc(r.label) + '</option>';
                }).join('') +
              '</select></div>',
          submitLabel: 'Save',
          onSubmit: async function (form, close) {
            var newRole = R.values(form).role;

            // First attempt never claims confirm_downgrade — a lateral move
            // or a promotion just succeeds here, one request. A genuine
            // downgrade gets refused with a 409 carrying exactly what it
            // costs (permissions.js's ROLE_RANK and ROLE_LOSS_GROUPS,
            // computed server-side — see the comment above this function).
            try {
              await api.patch('/settings/team/' + button.dataset.changeRole, { role: newRole });
            } catch (err) {
              // Anything else is a real failure (e.g. "there must always be
              // at least one owner") — let it bubble to the modal's own
              // error display like any other rejected submit.
              if (!(err.status === 409 && err.body && err.body.downgrade)) throw err;

              var confirmed = await R.confirm({
                title: 'Change ' + button.dataset.name + '’s role?',
                message: 'You are about to change ' + button.dataset.name + ' from ' +
                  err.body.current_role_label + ' to ' + err.body.new_role_label + '. ' +
                  'They will immediately lose access to ' + err.body.loses.join('; ') + '. Are you sure?',
                confirmLabel: 'Change role',
                danger: true,
              });
              // Cancelling leaves the "Change role" modal open on the role
              // they had already picked, rather than closing the whole flow —
              // they may just want a different new role, not to give up.
              if (!confirmed) return;

              await api.patch('/settings/team/' + button.dataset.changeRole, { role: newRole, confirm_downgrade: true });
            }

            close();
            toast('Role updated.', 'ok');
            R.reload();
          },
        });
      });
    });

    var makeTeam = R.qs('#btn-make-team', view);
    if (makeTeam) {
      makeTeam.addEventListener('click', function () {
        R.modal({
          title: 'Turn this into a team workspace',
          body:
            '<p class="muted mb-2">Everything you have — projects, buyers, payments, documents — moves to the new team.</p>' +
            '<div class="field"><label for="tm-name">Team name</label>' +
              '<input class="input" id="tm-name" name="name" required placeholder="Adron Homes"></div>',
          submitLabel: 'Create team',
          onSubmit: async function (form, close) {
            var result = await api.post('/settings/team', R.values(form));
            close();

            // The API token itself needs no change — org scope is resolved
            // fresh from team_members on every request, never carried in the
            // token — but this screen's cached view of "am I a solo account
            // or a team" was set once at sign-in and has to be refreshed
            // explicitly, or the app goes on describing a workspace that no
            // longer exists until the next full sign-in.
            R.state.user = await R.authApi('/me');

            if (result.failed && result.failed.length) {
              toast('Team created, but some records did not move. Check the activity log.', 'err');
            } else {
              toast('Team created.', 'ok');
            }
            R.reload();
          },
        });
      });
    }

    R.onClick(view, '[data-remove]', async function (button) {
      await removeMemberModal(button.dataset.remove, button.dataset.name);
    });

    // A new link to the same address and role. The old link stops working at once.
    R.onClick(view, '[data-reinvite]', async function (button) {
      var member = team.members.filter(function (m) { return m.id === button.dataset.reinvite; })[0];
      if (!member) return;
      var result = await api.post('/settings/team/invite', { email: member.email, role: member.invited_role || member.role });
      R.reload();
      showInviteLink(member.email, result);
    });

    R.onClick(view, '[data-cancel-invite]', async function (button) {
      var confirmed = await R.confirm({
        title: 'Cancel the invitation to ' + button.dataset.name + '?',
        message: 'The link stops working at once. You can invite them again later.',
        confirmLabel: 'Cancel invite',
        danger: true,
      });
      if (!confirmed) return;
      await api.patch('/settings/team/' + button.dataset.cancelInvite, { status: 'removed' });
      toast('Invitation cancelled.', 'ok');
      R.reload();
    });

    R.qsa('[data-make-owner]', view).forEach(function (button) {
      button.addEventListener('click', function () {
        R.modal({
          title: 'Make ' + button.dataset.name + ' the workspace owner?',
          body:
            '<div class="notice mb-2">You will no longer be the owner — you move to <b>Head of Sales</b> instead. ' +
              esc(button.dataset.name) + ' becomes the only person who can transfer ownership again.</div>' +
            '<p class="muted">Everything else — projects, buyers, payments — stays exactly as it is.</p>',
          submitLabel: 'Transfer ownership',
          onSubmit: async function (form, close) {
            await api.post('/settings/team/transfer-owner', { member_id: button.dataset.makeOwner });
            close();
            toast('Ownership transferred.', 'ok');
            R.state.user = await R.authApi('/me');
            R.reload();
          },
        });
      });
    });

    R.qsa('[data-rate]', view).forEach(function (button) {
      button.addEventListener('click', function () {
        R.modal({
          title: 'Commission rate',
          body:
            '<div class="field"><label for="cr-rate">Rate (%)</label>' +
              '<input class="input" id="cr-rate" name="commission_rate" type="number" min="0" max="100" step="0.1" value="' + esc(button.dataset.current) + '"></div>' +
            '<p class="field-hint">Applies to future payments only. Commission already earned keeps the rate that was in force when it was earned.</p>',
          submitLabel: 'Save rate',
          onSubmit: async function (form, close) {
            await api.patch('/sales-reps/' + button.dataset.rate, { commission_rate: R.values(form).commission_rate });
            close();
            toast('Rate updated.', 'ok');
            R.reload();
          },
        });
      });
    });

    R.onClick(view, '[data-profile]', async function (button) {
      await repProfileModal(button.dataset.profile);
    });

    // R.onClick for the spinner/disable and automatic error toast on the
    // (rare, but real — a stale invite, a race with another admin) failure
    // path a bare addEventListener here had no try/catch for. `team` is
    // already sitting in this closure from the Promise.all above — no need
    // to hit /settings/team a second time for data that hasn't changed.
    R.onClick(view, '#btn-add-rep', async function () {
      var candidates = team.members.filter(function (m) { return m.user_id; });

      R.modal({
        title: 'Add a sales rep',
        body: candidates.length
          ? '<div class="field"><label for="rep-user">Person</label>' +
              '<select class="select" id="rep-user" name="user_id">' +
                candidates.map(function (m) {
                  return '<option value="' + esc(m.user_id) + '">' + esc(m.full_name || m.email) + '</option>';
                }).join('') + '</select></div>' +
            '<div class="field"><label for="rep-rate">Commission rate (%)</label>' +
              '<input class="input" id="rep-rate" name="commission_rate" type="number" min="0" max="100" step="0.1" placeholder="Leave blank for the workspace default"></div>'
          : '<p class="muted">Invite someone to the workspace first — a sales rep has to be a person with an account.</p>',
        submitLabel: candidates.length ? 'Add rep' : null,
        onSubmit: async function (form, close) {
          var v = R.values(form);
          await api.post('/sales-reps', {
            user_id: v.user_id,
            commission_rate: v.commission_rate == null ? undefined : v.commission_rate,
          });
          close();
          toast('Sales rep added.', 'ok');
          R.reload();
        },
      });
    });
  }

  // FEATURE — team attendance & log book. A calendar-style grid: one row per
  // active team member, one column per day of the selected month. Owner and
  // Sales Director only (attendance.read/attendance.manage in
  // permissions.js) — this tab is not reachable at all by any other role,
  // same convention every owner/director-only Settings section already
  // follows (see templatesTab's own comment on this).
  var ATTENDANCE_STATUSES = [
    ['present', 'Present', 'P'], ['late', 'Late', 'L'],
    ['half_day', 'Half day', 'H'], ['absent', 'Absent', 'A'],
  ];

  function attendanceStatusMeta(status) {
    return ATTENDANCE_STATUSES.find(function (s) { return s[0] === status; });
  }

  async function attendanceTab(view, tabs, monthParam) {
    if (!R.can('attendance.read')) {
      view.innerHTML = head('Attendance', '') + tabs +
        card(null, R.emptyState('Not available', 'Attendance is visible to the owner and Head of Sales.'));
      return;
    }

    var now = new Date();
    var month = /^\d{4}-\d{2}$/.test(monthParam || '') ? monthParam
      : String(now.getFullYear()) + '-' + String(now.getMonth() + 1).padStart(2, '0');
    var year = Number(month.slice(0, 4));
    var monthIndex = Number(month.slice(5, 7)) - 1;
    var daysInMonth = new Date(year, monthIndex + 1, 0).getDate();
    var days = [];
    for (var d = 1; d <= daysInMonth; d++) days.push(d);

    var results = await Promise.all([
      api('/settings/team'),
      api('/attendance?month=' + month),
    ]);
    var team = results[0], rows = results[1];

    // Invited-but-not-joined rows have no user_id yet — nothing to mark
    // attendance against until they actually have an account.
    var people = team.members.filter(function (m) { return m.user_id && m.status === 'active'; });

    var byPersonDay = {};
    rows.forEach(function (r) {
      byPersonDay[r.user_id + '|' + r.date] = r;
    });

    var canManage = R.can('attendance.manage');
    var monthLabel = new Date(year, monthIndex, 1).toLocaleDateString('en-GB', { month: 'long', year: 'numeric' });
    var prevMonth = monthIndex === 0 ? (year - 1) + '-12' : year + '-' + String(monthIndex).padStart(2, '0');
    var nextMonth = monthIndex === 11 ? (year + 1) + '-01' : year + '-' + String(monthIndex + 2).padStart(2, '0');

    view.innerHTML = head('Attendance', 'Who was in, and when — one grid per month.') + tabs +
      '<div class="filter-row justify-between align-center">' +
        '<div class="btn-row">' +
          '<a class="btn-quiet" href="#/settings?tab=attendance&month=' + prevMonth + '">&larr; Prev</a>' +
          '<b>' + esc(monthLabel) + '</b>' +
          '<a class="btn-quiet" href="#/settings?tab=attendance&month=' + nextMonth + '">Next &rarr;</a>' +
        '</div>' +
        '<div class="page-sub">' +
          ATTENDANCE_STATUSES.map(function (s) { return '<span class="attendance-legend-item">' + s[2] + ' = ' + s[1] + '</span>'; }).join('  ') +
        '</div>' +
      '</div>' +
      (people.length
        ? '<div class="table-wrap"><table class="data attendance-grid"><thead><tr>' +
            '<th>Name</th>' +
            days.map(function (dNum) { return '<th>' + dNum + '</th>'; }).join('') +
          '</tr></thead><tbody>' +
            people.map(function (p) {
              return '<tr>' +
                '<td class="cell-primary nowrap">' + esc(p.full_name || p.email) + '</td>' +
                days.map(function (dNum) {
                  var date = month + '-' + String(dNum).padStart(2, '0');
                  var mark = byPersonDay[p.user_id + '|' + date];
                  var meta = mark && attendanceStatusMeta(mark.status);
                  return '<td class="attendance-cell' + (canManage ? ' is-clickable' : '') + (meta ? ' status-' + mark.status : '') + '"' +
                    (canManage ? ' data-mark-attendance data-user-id="' + esc(p.user_id) + '" data-user-name="' + esc(p.full_name || p.email) +
                      '" data-date="' + date + '" data-status="' + (mark ? mark.status : '') + '"' : '') +
                    '>' + (meta ? meta[2] : '') + '</td>';
                }).join('') +
              '</tr>';
            }).join('') +
          '</tbody></table></div>'
        : card(null, R.emptyState('No one to mark yet', 'Invite a team member from the Team & reps tab first.'))) +
      (canManage
        ? '<p class="page-sub mt-2">Click any day to mark or correct that person\'s attendance.</p>'
        : '');

    if (canManage) {
      R.qsa('[data-mark-attendance]', view).forEach(function (cell) {
        cell.addEventListener('click', function () {
          var userId = cell.dataset.userId, userName = cell.dataset.userName;
          var date = cell.dataset.date, current = cell.dataset.status;
          R.modal({
            title: 'Mark attendance — ' + userName,
            body:
              '<p class="page-sub mb-2">' + esc(fmtDate(date)) + '</p>' +
              '<div class="field"><label for="att-status">Status</label>' +
                '<select class="select" id="att-status" name="status">' +
                  ATTENDANCE_STATUSES.map(function (s) {
                    return '<option value="' + s[0] + '"' + (current === s[0] ? ' selected' : '') + '>' + s[1] + '</option>';
                  }).join('') +
                '</select></div>' +
              '<div class="field-row">' +
                '<div class="field"><label for="att-in">Check-in</label><input class="input" id="att-in" name="check_in_time" type="time"></div>' +
                '<div class="field"><label for="att-out">Check-out</label><input class="input" id="att-out" name="check_out_time" type="time"></div>' +
              '</div>' +
              '<div class="field"><label for="att-notes">Notes</label><textarea class="textarea" id="att-notes" name="notes"></textarea></div>',
            submitLabel: 'Save',
            onSubmit: async function (form, close) {
              var v = R.values(form);
              await api.post('/attendance', {
                user_id: userId, date: date, status: v.status,
                check_in_time: v.check_in_time || null, check_out_time: v.check_out_time || null,
                notes: v.notes || null,
              });
              close();
              toast('Attendance saved.', 'ok');
              R.reload();
            },
          });
        });
      });
    }
  }

  // The bin. Soft delete is only a real safety net if the person who deleted
  // something by mistake can find it and put it back without asking anyone.
  async function binTab(view, tabs, of) {
    var kinds = [['customers', 'Buyers'], ['reservations', 'Reservations'], ['units', 'Units'],
      ['projects', 'Projects'], ['documents', 'Documents'], ['tasks', 'Tasks']];
    // Archived branches are the group owner's (migrations/137).
    if (R.can('group.manage')) kinds.push(['branches', 'Branches']);

    var rows = await api('/recycle/' + of + '?limit=200');

    // Each table has a different "what is this row" field, so the label is
    // picked per kind rather than guessed at generically.
    var labelOf = function (row) {
      return row.full_name || row.name || (row.unit_number ? 'Unit ' + row.unit_number : null)
        || row.title || (row.doc_type ? formatDocType(row.doc_type) : null)
        || String(row.id).slice(0, 8);
    };

    view.innerHTML = head('Bin', 'Deleted records are kept permanently. Restoring one brings back everything that went with it.') +
      tabs +
      '<div class="filter-row">' +
        kinds.map(function (k) {
          return '<a class="pill' + (of === k[0] ? ' is-on' : '') + '" href="#/settings?tab=bin&of=' + k[0] + '">' + k[1] + '</a>';
        }).join('') +
      '</div>' +

      card(null, table(
        [{ label: 'Record' }, { label: 'Deleted' }, { label: '' }],
        rows,
        function (row) {
          return '<tr>' +
            '<td class="cell-primary">' + esc(labelOf(row)) + '</td>' +
            '<td class="muted">' + esc(R.fmtRelative(row.deleted_at) || fmtDate(row.deleted_at)) + '</td>' +
            '<td class="right">' + R.ctl('bin.restore', '<button class="btn-quiet" data-restore="' + esc(row.id) + '">Restore</button>') + '</td>' +
          '</tr>';
        },
        {
          emptyTitle: 'Nothing deleted',
          emptyHint: 'Deleted records appear here and can be restored, unless restoring one would go over your plan\'s limits or clash with a record added since.',
        }
      ), { flush: true });

    R.onClick(view, '[data-restore]', async function (button) {
      var result = await api.post('/recycle/' + of + '/' + button.dataset.restore + '/restore');
      var total = Object.values(result.restored || {}).reduce(function (s, n) { return s + n; }, 0);
      toast(of === 'branches' ? 'Branch restored.' : 'Restored ' + total + ' record(s).', 'ok');
      if (of === 'branches') await R.refreshWorkspaces();
      // A reservation whose unit has since gone to another buyer stays in the
      // bin; the server says which, in a sentence meant to be shown as-is.
      (result.warnings || []).forEach(function (w) { toast(w, 'err'); });
      R.refreshCounts();
      R.reload();
    });
  }

  /* ══ REMOVING SOMEONE FROM THE TEAM ═════════════════════════════════════
     A departing rep's open reservations have to go somewhere. Without this
     step they keep pointing at a rep who is gone: nobody is responsible,
     nobody is chasing, no commission accrues, and the morning brief names
     someone who no longer has an account.

     The workload is fetched FIRST so the question is concrete — "Emeka has 40
     open reservations worth ₦1.8bn. Reassign them to:" — rather than a generic
     warning that gets clicked through. */
  async function removeMemberModal(memberId, name) {
    var work = await api('/settings/team/' + memberId + '/workload');

    var hasReps = work.reps && work.reps.length;

    var panel = R.modal({
      title: 'Remove ' + name + '?',
      body:
        (work.has_workload
          ? '<div class="notice mb-2">' +
              '<b>' + esc(name) + ' holds ' + work.open_reservations + ' open reservation' +
              (work.open_reservations === 1 ? '' : 's') + '</b>' +
              (work.open_value ? ' worth ' + esc(nairaShort(work.open_value)) : '') + '. ' +
              'Choose who takes them over.' +
            '</div>'
          : '<div class="notice info mb-2">' + esc(name) + ' has no open reservations to hand over.</div>') +

        (work.has_workload
          ? '<div class="field"><label for="rm-target">Reassign open reservations to</label>' +
              '<select class="select" id="rm-target" name="reassign_to">' +
                (hasReps
                  ? options(work.reps, 'id', 'name') + '<option value="">Leave unassigned for now</option>'
                  : '<option value="">Leave unassigned — no other active rep</option>') +
              '</select>' +
              '<p class="field-hint">' +
                'Only open reservations move. Completed and cancelled ones keep ' + esc(name) +
                '’s name, and commission they have already earned stays theirs — it was earned on money that ' +
                'had already arrived.' +
              '</p></div>'
          : '') +

        '<p class="muted fs-13">' +
          'Their sign-in stops working immediately, every session they have open ends, and their sales-rep ' +
          'record is deactivated rather than deleted so past sales still show who made them.' +
        '</p>',
      submitLabel: 'Remove ' + name,
      onSubmit: async function (form, close) {
        var v = R.values(form);
        var result = await api.patch('/settings/team/' + memberId, {
          status: 'removed',
          reassign_to: v.reassign_to || null,
        });
        close();

        var parts = ['Removed ' + name];
        if (result.reassigned && result.reassigned.moved) {
          parts.push(result.reassigned.moved + ' reservation(s) reassigned');
        }
        if (result.reassigned && result.reassigned.orphaned) {
          parts.push(result.reassigned.orphaned + ' left unassigned');
        }
        if (result.sessions_ended) parts.push('sessions ended');

        toast(parts.join(' — ') + '.', 'ok');
        R.reload();
      },
    });

    // Scoped to this modal's own root — see the comment in deleteModal().
    var submit = R.qs('[type="submit"]', panel.root);
    if (submit) { submit.classList.remove('primary'); submit.classList.add('danger'); }
  }

  /* FEATURE — a sales rep's profile from Settings → Team: what they are
     carrying right now, and a "Reassign all reservations" action for moving
     their WHOLE portfolio (not just the open deals the removal flow above
     moves) onto another rep in one deliberate action — a territory handover
     or portfolio rebalance while the rep is still active, not a response to
     them leaving. No submitLabel: like openAccountModal, this dialog holds
     one independent action wired to its own button rather than a form
     submit, so an onSubmit no-op keeps Enter from closing it. */
  async function repProfileModal(repId) {
    var summary = await api('/sales-reps/' + repId + '/summary');
    var rep = summary.rep;
    var hasTargets = summary.other_reps.length > 0;

    var panel = R.modal({
      title: rep.name,
      cancelLabel: 'Close',
      body:
        '<div class="grid cols-3 mb-2">' +
          stat('Commission', rep.commission_rate + '%') +
          stat('Reservations', String(summary.total_reservations)) +
          stat('Active', String(summary.active_reservations)) +
        '</div>' +
        (summary.total_reservations
          ? ('<div class="divider"></div>' +
            '<div class="field"><label for="rp-target">Reassign all reservations to</label>' +
              (hasTargets
                ? '<select class="select" id="rp-target" name="target_rep_id">' +
                    options(summary.other_reps.map(function (r) { return { id: r.id, name: r.name }; }), 'id', 'name') +
                  '</select>'
                : '<p class="muted">No other active rep in this workspace yet.</p>') +
            '</div>' +
            '<p class="field-hint">Moves every reservation this rep has ever held — including completed and cancelled ones — ' +
              'onto the rep chosen above. Commission already accrued stays credited to ' + esc(rep.name) +
              '; only future payments accrue to the new rep.</p>' +
            (hasTargets
              ? (R.may('rep.write')
                  ? R.ctl('rep.write', '<button class="btn danger" type="button" id="btn-reassign-all">Reassign all reservations</button>')
                  : '<p class="field-hint">Only the owner or Head of Sales can reassign these.</p>')
              : ''))
          : '<p class="muted mt-2">No reservations to reassign.</p>'),
      onSubmit: function () {},
    });

    R.onClick(panel.root, '#btn-reassign-all', async function () {
      var targetId = R.qs('#rp-target', panel.root).value;
      var confirmed = await R.confirm({
        title: 'Reassign all reservations?',
        message: 'This moves all ' + summary.total_reservations + ' of ' + rep.name +
          '’s reservations — including completed and cancelled ones — to another rep. This cannot be undone from here.',
        confirmLabel: 'Reassign',
        danger: true,
      });
      if (!confirmed) return;

      var result = await api.post('/sales-reps/' + repId + '/reassign', { target_rep_id: targetId });
      panel.close();
      toast(result.moved + ' reservation(s) reassigned to ' + result.to + '.', 'ok');
      R.reload();
    });
  }

  async function activityTab(view, tabs) {
    var results = await Promise.all([api('/audit?limit=150'), api('/audit/notifications?limit=60')]);
    var entries = results[0], notifications = results[1];
    // SECTION 24 — owner only (permissions.js's audit.export), narrower than
    // audit.read itself: a sales director may look at this screen, but
    // walking away with the whole log as a file is a different decision.
    var canExportAudit = R.can('audit.export');
    // FEATURE — system log with undo. Owner only (audit.undo, same tier as
    // several of the actions this can reverse).
    var canUndo = R.can('audit.undo');

    // Item 14 — the raw action code (e.g. "payment.recorded") used to be
    // its own column, in tiny monospace, right beside the plain-English
    // summary that already says the same thing more clearly. Folding it
    // in under the summary as a muted meta line (same cell-primary/
    // cell-meta idiom as everywhere else in this app) leaves one thing to
    // actually read per row instead of two competing descriptions of it.
    // A search box over the 150 already-fetched rows — filtering by actor,
    // summary or the action code — replaces scrolling a long unfiltered
    // list to find one thing.
    var activitySearch = '';

    function renderActionsTable() {
      var q = activitySearch.trim().toLowerCase();
      var filtered = !q ? entries : entries.filter(function (e) {
        return (e.actor_email || e.actor_kind || '').toLowerCase().indexOf(q) !== -1 ||
          (e.summary || '').toLowerCase().indexOf(q) !== -1 ||
          (e.action || '').toLowerCase().indexOf(q) !== -1;
      });

      return card('Actions', table(
        [{ label: 'When' }, { label: 'Who', hideMobile: true }, { label: 'What happened' }, { label: '' }],
        filtered,
        function (e) {
          return '<tr>' +
            '<td class="muted nowrap">' + esc(R.fmtDateTime(e.created_at)) + '</td>' +
            '<td class="muted hide-mobile">' + esc(e.actor_email || e.actor_kind) + '</td>' +
            '<td class="cell-primary">' + esc(e.summary || e.action) +
              '<div class="cell-meta mono">' + esc(e.action) +
                (e.reversed_at ? ' · undone ' + esc(R.fmtRelative(e.reversed_at)) : '') + '</div>' +
            '</td>' +
            '<td class="right">' +
              (e.reversible && !e.reversed_at
                ? R.ctl('audit.undo', '<button class="btn-quiet" data-undo-audit="' + esc(e.id) + '" data-summary="' + esc(e.summary || e.action) + '">Undo</button>')
                : '') +
            '</td>' +
          '</tr>';
        },
        q ? { emptyTitle: 'Nothing matches “' + activitySearch.trim() + '”' } : { emptyTitle: 'Nothing recorded yet' }
      ), { flush: true });
    }

    view.innerHTML = head('Activity log', 'Who did what, when. Append-only — nothing in this product can edit or delete it.',
      R.ctl('audit.export', '<button class="btn" id="btn-export-audit">Export audit log</button>')) + tabs +

      (canExportAudit
        ? '<p class="page-sub clay mb-2">This file may contain sensitive information. Do not share it unless required for legal purposes.</p>'
        : '') +

      '<div class="field mb-2"><input class="input" id="activity-search" type="text" placeholder="Search by person, or what happened…" value="' + esc(activitySearch) + '"></div>' +

      '<div id="activity-actions-table">' + renderActionsTable() + '</div>' +

      card('Messages sent', table(
        [{ label: 'When' }, { label: 'Channel' }, { label: 'To', hideMobile: true }, { label: 'Subject' }, { label: 'Result' }],
        notifications,
        function (n) {
          return '<tr>' +
            '<td class="muted nowrap">' + esc(R.fmtDateTime(n.created_at)) + '</td>' +
            '<td class="muted">' + esc(n.channel) + '</td>' +
            '<td class="muted hide-mobile">' + esc(n.recipient) + '</td>' +
            '<td class="muted">' + esc(n.subject || n.template || '') + '</td>' +
            '<td>' + badge(n.status) + (n.error ? '<div class="cell-meta">' + esc(n.error) + '</div>' : '') + '</td>' +
          '</tr>';
        },
        {
          emptyTitle: 'Nothing sent yet',
          emptyHint: 'Receipts and alerts appear here whether they were delivered, failed, or skipped because email is not configured.',
        }
      ), { flush: true });

    var exportButton = R.qs('#btn-export-audit', view);
    if (exportButton) {
      exportButton.addEventListener('click', async function () {
        try {
          await R.downloadCsv('/audit/export', 'archta-audit-log.csv');
          toast('Exported. Check your downloads.', 'ok');
        } catch (err) {
          toast(err.message || 'Export failed.', 'err');
        }
      });
    }

    // FEATURE — system log with undo. Re-wired after every search
    // keystroke re-renders the table, same reasoning wireScheduleRowActions
    // re-runs after every Payments render — a row hidden a moment ago (or
    // freshly re-created here) may hold a button that has never been wired.
    function wireUndoButtons() {
      R.qsa('[data-undo-audit]', view).forEach(function (button) {
        button.addEventListener('click', async function () {
          var confirmed = await R.confirm({
            title: 'Undo this action?',
            message: 'This will reverse: "' + button.dataset.summary + '". Undo is limited to 10 per day for this workspace.',
            confirmLabel: 'Undo',
          });
          if (!confirmed) return;
          try {
            await api.patch('/audit/' + button.dataset.undoAudit + '/undo', {});
            toast('Undone.', 'ok');
            R.reload();
          } catch (err) {
            toast(err.message || 'Could not undo this action.', 'err');
          }
        });
      });
    }
    wireUndoButtons();

    R.el('activity-search').addEventListener('input', function (event) {
      activitySearch = event.target.value;
      R.el('activity-actions-table').innerHTML = renderActionsTable();
      wireUndoButtons();
    });
  }

  // SECTION 2 — 2FA setup/disable, opened from openAccountModal (realestate.js)
  // via RE.twoFactorModal. No QR code image: rendering one would mean either
  // sending the TOTP secret to a third-party QR API (defeats the point of a
  // secret that is supposed to never leave a trusted channel) or vendoring a
  // QR-encoding library into a frontend that deliberately has no build step
  // and no dependency manager. Manual entry — the secret plus the same
  // otpauth:// URL a QR code would have encoded, both copyable — is every
  // authenticator app's own fallback for exactly this case, so nothing is
  // actually unreachable, just one tap slower.
  R.twoFactorModal = async function (me) {
    if (me.totp_enabled) return disable2faModal();
    return setup2faModal(me);
  };

  // Setting 2FA up needs the current password first (audit C1-M1) — a session
  // alone must not be enough to put a second factor on someone's account. An
  // account that signs in with Google only has no password, and skips that step.
  async function setup2faModal(me) {
    if (me && me.has_password) {
      R.modal({
        title: 'Set up two-factor authentication',
        body: '<p class="page-sub mb-2">Confirm it is you first.</p>' +
          '<div class="field"><label for="tfa-setup-password">Current password</label>' +
            '<input class="input" id="tfa-setup-password" name="current_password" type="password" autocomplete="current-password" required></div>',
        submitLabel: 'Continue',
        onSubmit: async function (form, close) {
          var password = R.qs('#tfa-setup-password', form).value;
          if (!password) throw new Error('Enter your current password.');
          var setup = await R.authApi.post('/2fa/setup', { current_password: password });
          close();
          setup2faCodeModal(setup);
        },
      });
      return;
    }
    var setupNoPassword;
    try {
      setupNoPassword = await R.authApi.post('/2fa/setup', {});
    } catch (err) {
      toast(err.message, 'err');
      return;
    }
    setup2faCodeModal(setupNoPassword);
  }

  function setup2faCodeModal(setup) {
    var panel = R.modal({
      title: 'Set up two-factor authentication',
      body: setup2faStepOneBody(setup),
      submitLabel: 'Verify code',
      onSubmit: async function (form, close) {
        var code = R.qs('#tfa-code', form).value.trim();
        if (!code) throw new Error('Enter the 6-digit code from your authenticator app.');
        var result = await R.authApi.post('/2fa/verify', { code: code });

        // Step two, in the same dialog: the backup codes, shown exactly
        // once. Swapping the modal body in place rather than closing and
        // reopening keeps this one continuous flow the owner cannot
        // accidentally dismiss between "verified" and "codes saved".
        form.innerHTML = setup2faStepTwoBody(result.backup_codes);
        var submitBtn = R.qs('[type="submit"]', panel.root);
        if (submitBtn) submitBtn.classList.add('hidden');
        var cancelBtn = R.qs('[data-close]', panel.root);
        if (cancelBtn) cancelBtn.textContent = 'Done';

        R.state.user.totp_enabled = true;
        // Audit C1-L15: a workspace that required it opens again from here.
        R.state.user.two_factor_required = false;
        if (R.renderTwoFactorBanner) R.renderTwoFactorBanner(R.state.user);
        toast('Two-factor authentication is now on.', 'ok');
      },
    });
  }

  function setup2faStepOneBody(setup) {
    return '<p class="page-sub mb-2">Scan or enter this manually in Google Authenticator, Authy, or any TOTP app.</p>' +
      '<div class="field"><label for="tfa-secret">Secret key</label>' +
        '<input class="input mono" id="tfa-secret" value="' + esc(setup.secret) + '" readonly></div>' +
      '<div class="field"><label for="tfa-url">Setup link</label>' +
        '<input class="input mono" id="tfa-url" value="' + esc(setup.otpauth_url) + '" readonly>' +
        '<p class="field-hint">Some authenticator apps and password managers can open this link directly.</p></div>' +
      '<div class="field"><label for="tfa-code">Code from your app</label>' +
        '<input class="input mono" id="tfa-code" name="code" autocomplete="one-time-code" inputmode="numeric" ' +
          'maxlength="6" placeholder="123456" required></div>';
  }

  function setup2faStepTwoBody(backupCodes) {
    return '<div class="notice mb-2">Save these backup codes now. Each works once if you ever lose access to your ' +
        'authenticator app, and they will not be shown again.</div>' +
      '<div class="mono mb-2 lh-19">' + backupCodes.map(esc).join('<br>') + '</div>';
  }

  // SECTION 3 — session management, opened from openAccountModal
  // (realestate.js) via RE.sessionsModal. Re-fetches and re-renders its own
  // body in place after every revoke, the same "one continuous flow, not a
  // close-and-reopen" idiom setup2faModal already uses.
  R.sessionsModal = async function () {
    var panel = R.modal({ title: 'Sessions', cancelLabel: 'Close', body: R.skeleton(3) });

    async function renderSessions() {
      var sessions = await R.authApi('/sessions');
      var otherCount = sessions.filter(function (s) { return !s.is_current; }).length;

      panel.form.innerHTML =
        '<p class="page-sub mb-2">Every device currently signed in as you.</p>' +
        sessions.map(sessionRow).join('') +
        (otherCount
          ? '<button class="btn mt-2" type="button" id="btn-sessions-revoke-all">Sign out all other devices (' + otherCount + ')</button>'
          : '');

      R.onClick(panel.form, '[data-revoke-session]', async function (button) {
        await R.authApi('/sessions/' + button.dataset.revokeSession, { method: 'DELETE' });
        toast('Session revoked.', 'ok');
        await renderSessions();
      });

      var revokeAll = R.qs('#btn-sessions-revoke-all', panel.form);
      if (revokeAll) {
        revokeAll.addEventListener('click', async function () {
          await R.authApi('/sessions', { method: 'DELETE' });
          toast('Signed out of all other devices.', 'ok');
          await renderSessions();
        });
      }
    }

    await renderSessions();
  };

  function sessionRow(s) {
    return '<div class="sched-history-row flex-row justify-between gap-10">' +
      '<div><b>' + esc(s.device_info || 'Unknown device') + (s.is_current ? ' <span class="muted">(this device)</span>' : '') + '</b>' +
        '<div class="page-sub">' + esc(s.ip_address || 'Unknown location') +
          ' · last active ' + esc(R.fmtRelative(s.last_used_at)) + '</div></div>' +
      (s.is_current ? '' : '<button class="btn-quiet" data-revoke-session="' + esc(s.id) + '">Sign out</button>') +
    '</div>';
  }

  async function disable2faModal() {
    R.modal({
      title: 'Disable two-factor authentication',
      body:
        '<p class="page-sub mb-2">Requires your password and a current code — this removes the extra step from every future sign-in.</p>' +
        '<div class="field"><label for="tfa-off-password">Current password</label>' +
          '<input class="input" id="tfa-off-password" name="current_password" type="password" autocomplete="current-password" required></div>' +
        '<div class="field"><label for="tfa-off-code">Authenticator code or backup code</label>' +
          '<input class="input mono" id="tfa-off-code" name="code" autocomplete="one-time-code" autocapitalize="characters" ' +
            'maxlength="11" placeholder="123456 or ABCDE-12345" required></div>',
      submitLabel: 'Disable 2FA',
      onSubmit: async function (form, close) {
        var v = R.values(form);
        await R.authApi.post('/2fa/disable', { current_password: v.current_password, code: v.code });
        R.state.user.totp_enabled = false;
        close();
        toast('Two-factor authentication is off.', 'ok');
      },
    });
  }

  // ── Plan and usage (migrations/120) ──────────────────────────────────────
  // The owner's view of the plan: which plan, billing period, renewal date and status, usage
  // against each limit with the 80% warning, and what each locked feature needs. A Sales
  // Director sees the same, read-only (permissions.js: plan.read). There is NO checkout and NO
  // payment button on purpose: billing is recorded by Archta, not paid here.
  var PLAN_STATUS_LABEL = { active: 'Active', grace: 'Grace period', lapsed: 'Lapsed' };
  function planStatusBadge(status) {
    var tone = status === 'lapsed' ? 'danger' : status === 'grace' ? 'warn' : 'ok';
    return '<span class="plan-status is-' + tone + '">' + esc(PLAN_STATUS_LABEL[status] || status) + '</span>';
  }
  function planUsageRow(row) {
    var unlimited = row.level === 'unlimited';
    var pct = unlimited ? 0 : Math.min(100, row.percent || 0);
    var note = '';
    if (row.level === 'warning') note = 'You are at ' + row.percent + '% of this limit. ' + (row.remaining) + ' more can be added.';
    else if (row.level === 'full') note = 'At the limit. Everything you have stays available; no new ' + esc(row.label.toLowerCase()) + ' can be added.';
    else if (row.level === 'over') note = 'Over the limit (a smaller plan than before). Nothing was removed; no new ' + esc(row.label.toLowerCase()) + ' can be added until you are back under it.';
    return '<div class="usage-row is-' + row.level + '" data-limit="' + esc(row.key) + '">' +
      '<div class="usage-top"><span class="usage-label">' + esc(row.label) + '</span>' +
        '<span class="usage-figure mono">' + esc(String(row.used)) + (unlimited ? ' · Unlimited' : ' of ' + esc(String(row.max))) + '</span></div>' +
      (unlimited ? '' :
        '<div class="meter usage-meter ' + (row.level === 'warning' ? 'warn' : row.level === 'ok' ? '' : 'danger') + '" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="' + pct + '" aria-label="' + esc(row.label) + ' used">' +
          '<i data-w="' + pct + '"></i></div>') +
      (note ? '<div class="usage-note">' + note + (row.overridden ? ' (limit set by Archta for this workspace)' : '') + '</div>'
        : (row.overridden ? '<div class="usage-note">Limit set by Archta for this workspace.</div>' : '')) +
      // Audit C1-L5: the count leaves prospects out (entitlements.countBuyers).
      (row.key === 'buyers' ? '<div class="usage-note">Prospects from the sales funnel are not counted until a unit is reserved for them.</div>' : '') +
    '</div>';
  }
  function planFeatureRow(f) {
    var state = f.available ? '<span class="feature-state is-on">Included</span>'
      : f.paused ? '<span class="feature-state is-paused">Paused until renewed</span>'
        : f.override === false ? '<span class="feature-state is-locked">Switched off for this workspace</span>'
          : '<span class="feature-state is-locked">Unlocked on ' + esc(f.unlocked_by_label || 'a higher plan') + '</span>';
    return '<div class="feature-row' + (f.available ? '' : ' is-locked') + '" data-feature="' + esc(f.key) + '">' +
      '<div><div class="feature-name">' + esc(f.label) + '</div><div class="feature-desc">' + esc(f.description) + '</div></div>' + state + '</div>';
  }

  R.screens.plan = {
    render: async function (view) {
      if (!R.can('plan.read')) {
        view.innerHTML = head('Plan and usage', 'What your workspace includes, and how much of it you are using.') +
          card(null, R.emptyState('This is not part of your role', 'The workspace owner can see the plan and its usage.'));
        return;
      }
      var d = await api('/plan');
      var price = d.plan === 'pilot'
        ? 'No charge'
        : (d.price_is_from ? 'From ' : '') + naira(d.period_amount) + ' per ' + (d.billing_period === 'annual' ? 'year' : 'month');
      var renewal = d.plan === 'pilot' ? 'No expiry'
        : d.renewal_date ? fmtDate(d.renewal_date) + (d.days_to_renewal === null ? '' : d.days_to_renewal >= 0
            ? ' (in ' + R.plural(d.days_to_renewal, 'day') + ')' : ' (' + R.plural(-d.days_to_renewal, 'day') + ' ago)') : '—';

      view.innerHTML =
        head('Plan and usage', 'What your workspace includes, and how much of it you are using.') +
        '<div class="grid cols-2 plan-top">' +
          card('Your plan',
            '<div class="plan-name">' + esc(d.plan_label) + (d.founding_customer ? ' <span class="badge">Founding customer price</span>' : '') + '</div>' +
            '<div class="plan-desc">' + esc(d.plan_description) + '</div>' +
            (d.support_label ? '<div class="plan-support">' + esc(d.support_label) + '</div>' : '') +
            '<dl class="plan-facts">' +
              '<div><dt>Status</dt><dd>' + planStatusBadge(d.status) + '</dd></div>' +
              '<div><dt>Billing</dt><dd>' + esc(d.billing_period === 'annual' ? 'Annual' : 'Monthly') + '</dd></div>' +
              '<div><dt>Price</dt><dd class="mono">' + esc(price) + '</dd></div>' +
              '<div><dt>Renews</dt><dd>' + esc(renewal) + '</dd></div>' +
              (d.status === 'grace' && d.grace_ends_on ? '<div><dt>Grace period ends</dt><dd>' + esc(fmtDate(d.grace_ends_on)) + '</dd></div>' : '') +
            '</dl>' +
            '<div class="plan-contact muted">Plan changes and renewals are recorded by Archta. Contact support to change your plan.</div>') +
          card('Usage',
            '<div class="usage-list">' + d.limits.map(planUsageRow).join('') + '</div>' +
            '<div class="usage-foot muted">We warn you at ' + esc(String(d.warn_percent)) + '% of a limit. At the limit, nothing you already have is affected — only adding more is paused.</div>') +
        '</div>' +
        card('What your plan includes',
          '<div class="feature-list">' + d.features.map(planFeatureRow).join('') + '</div>');
      // The banner across the top is the one place the notice is written; re-read it now so
      // it cannot be older than the figures just drawn.
      R.refreshPlan(true);
    },
  };

  // ── Sales Velocity (Sales Velocity Intelligence, batch B) ─────────────────
  // Every figure comes from GET /sales-velocity/overview and every number opens
  // the records behind it (GET /sales-velocity/drilldown). Which sections exist is
  // decided by what the server sent: a role without agent figures gets none.
  var VEL_PRESETS = [[30, '30 days'], [90, '90 days'], [180, '6 months'], [365, '12 months']];
  var VEL_RELIABILITY = { high: 'High reliability', medium: 'Medium reliability', low: 'Low reliability', insufficient: 'Insufficient data' };

  function velCounted(n, one, many) { return n === 1 ? one : many; }
  function velPct(rate) { return rate === null || rate === undefined ? '—' : (Math.round(rate * 1000) / 10) + '%'; }
  function velDays(days) { return days === null || days === undefined ? '—' : days + (days === 1 ? ' day' : ' days'); }
  function velBadge(level) { return '<span class="badge rel-' + esc(level) + '">' + (VEL_RELIABILITY[level] || esc(level)) + '</span>'; }
  // A number that opens its records. Nothing to open (zero, or no key) is plain text.
  function velNum(value, key, title, text) {
    var shown = esc(text === undefined ? String(value === null || value === undefined ? '—' : value) : text);
    if (!key || !value) return shown;
    return '<button type="button" class="drill" data-drill="' + esc(key) + '" data-title="' + esc(title) + '">' + shown + '</button>';
  }
  // A conversion: the rate and its range when there is enough evidence, the reason when not,
  // and the two counts (each openable) either way.
  function velRate(p, title, message) {
    var counts = velNum(p.numerator, p.drill_converted, title + ': converted') + ' of ' + velNum(p.denominator, p.drill, title);
    if (p.rate === null) {
      return '<div class="muted">' + esc(message || p.message || 'Insufficient data') + '</div><div class="page-sub">' + counts + '</div>';
    }
    return '<strong class="mono">' + velPct(p.rate) + '</strong> ' + velBadge(p.reliability) +
      '<div class="page-sub">' + counts +
      (p.interval ? ' · likely between ' + velPct(p.interval.low) + ' and ' + velPct(p.interval.high) : '') + '</div>';
  }
  function velExplain(x) {
    if (!x) return '';
    return '<div class="vel-explain">' +
      '<p class="vel-detected">' + esc(x.detected) + '</p>' +
      '<p class="page-sub">' + esc(x.evidence) + '</p>' +
      '<p class="page-sub">Period: ' + esc(x.period) + ' · ' + velBadge(x.reliability) + '</p>' +
      '<p class="page-sub"><strong>Suggested:</strong> ' + esc(x.action) + '</p></div>';
  }
  function velTile(label, valueHtml, sub) {
    return '<div class="stat"><div class="stat-label">' + esc(label) + '</div>' +
      '<div class="stat-value">' + valueHtml + '</div>' +
      (sub ? '<div class="stat-sub">' + sub + '</div>' : '') + '</div>';
  }
  function velSection(title, html, opts) { return '<div class="mt-2">' + card(title, html, opts) + '</div>'; }
  function velTable(columns, rows, rowFn, emptyTitle) {
    // One line when there is nothing: a new workspace would otherwise be a page of large empty boxes.
    if (!rows || !rows.length) return '<p class="muted">' + esc(emptyTitle || 'Nothing recorded in this period.') + '</p>';
    return table(columns.map(function (c) { return typeof c === 'string' ? { label: c } : c; }), rows, rowFn, { cards: true });
  }
  // A cell that carries its own column name, for the stacked rows on a phone.
  function velCell(label, html) { return '<td><span class="vel-th">' + esc(label) + '</span>' + html + '</td>'; }

  // Which figures wait for an inquiry to be old enough, and how many are so far.
  function velMaturity(d) {
    var days = d.minimum_evidence.maturity_days;
    return '<p class="page-sub mb-2 vel-maturity"><strong>' + esc(days) + '-day maturity:</strong> the potential bottleneck, agent conversion and comparisons with earlier periods use only inquiries at least ' + esc(days) +
      ' days old, so each has had time to convert (' + esc(d.bottleneck.basis.inquiries) + ' of ' + esc(d.overview.inquiries.value) + ' in this period). Other figures count every inquiry.</p>';
  }

  // Every payment and unit on record (financeFigures). The funnel's "paid" counts are only
  // inquiry-linked reservations made in the app, so a quiet funnel is not "nothing collected".
  function velMoney(d) {
    var m = d.money;
    if (!m) return '';
    var u = m.units;
    var cash = function (v) { return v === null ? 'Hidden' : naira(v); };
    return velSection('Money and stock',
      '<div class="grid cols-3">' +
        stat('Collected in this period', cash(m.collected_in_period), { tone: 'moss', sub: R.plural(m.collected_in_period_count, 'payment') }) +
        stat('Collected all time', cash(m.collected_all_time), { sub: R.plural(m.payments_count, 'payment') }) +
        stat('Units now', String(u.available) + ' available', { sub: String(u.reserved) + ' reserved · ' + String(u.sold) + ' sold · ' + String(u.total) + ' in all' }) +
      '</div>' +
      '<p class="page-sub mb-0 mt-1">' + (m.scope === 'own_records' ? 'Your own reservations' : 'Whole workspace') + ', as of ' + esc(fmtDate(m.as_of)) + '.' +
        (m.undated_count ? ' ' + R.plural(m.undated_count, 'undated imported payment') + ' (' + cash(m.undated_amount) + ') count in all time and in no period.' : '') +
        (m.paid_reservations_outside_funnel
          ? ' ' + R.plural(m.paid_reservations_outside_funnel, 'reservation') + ' with money received ' + (m.paid_reservations_outside_funnel === 1 ? 'is' : 'are') +
            ' not in the funnel below (imported, or not linked to an inquiry).'
          : '') + '</p>');
  }

  function velOverview(d) {
    var o = d.overview;
    var r2p = o.reservation_to_payment;
    var stageName = function (key) { var s = d.funnel.stages.find(function (x) { return x.key === key; }); return s ? s.label : key; };
    var rateValue = function (p, title) { return p.rate === null ? '<span class="muted">—</span>' : velNum(p.denominator, p.drill, title, velPct(p.rate)); };
    return '<div class="grid cols-4 vel-tiles">' +
      velTile('Inquiries', velNum(o.inquiries.value, o.inquiries.drill, 'Inquiries')) +
      (o.qualified ? velTile(stageName('qualified'), velNum(o.qualified.value, o.qualified.drill, stageName('qualified'))) : '') +
      velTile('Reservations', velNum(o.reservations.value, o.reservations.drill, 'Inquiries that reserved'), 'inquiries with a live reservation') +
      velTile(stageName('initial_payment') + ' (practical sale)', velNum(o.paid_reservations.value, o.paid_reservations.drill, stageName('initial_payment')), 'inquiries') +
      velTile(stageName('completed'), velNum(o.completed_sales.value, o.completed_sales.drill, stageName('completed')), 'marked completed (units show Sold)') +
      velTile('Inquiry to reservation', rateValue(o.inquiry_to_reservation, 'Qualified inquiries'), o.inquiry_to_reservation.rate === null ? esc(o.inquiry_to_reservation.message) : velBadge(o.inquiry_to_reservation.reliability)) +
      velTile('Reservation to payment', rateValue({ rate: r2p.rate, denominator: r2p.eligible, drill: r2p.drill }, 'Reservations'), r2p.rate === null ? esc(r2p.message) : velBadge(r2p.reliability)) +
      velTile('Average time to reserve', o.time_to_reservation.average_days === null ? '<span class="muted">—</span>' : velNum(o.time_to_reservation.count, 'time', 'Converted inquiries', velDays(o.time_to_reservation.average_days)),
        o.time_to_reservation.average_days === null ? esc(o.time_to_reservation.message) : velBadge(o.time_to_reservation.reliability)) +
    '</div>';
  }

  function velBottleneck(d) {
    var b = d.bottleneck;
    var html = velExplain(d.explanations.bottleneck);
    if (!b.found) return html;
    var e = b.evidence;
    var list = function (rows) { return rows.map(function (r) { return esc(r.label) + ' (' + r.count + ')'; }).join(', '); };
    var group = function (rows, nameOf) {
      return rows.map(function (r) { return esc(nameOf(r)) + ' ' + velPct(r.rate) + ' (' + r.numerator + ' of ' + r.denominator + ')'; }).join(' · ');
    };
    html += '<ul class="vel-facts">' +
      '<li>' + velNum(e.stalled, b.drill_stalled, 'Stopped before ' + b.to_label) + ' stopped here: ' + e.marked_lost + ' marked lost, ' + e.still_open + ' still open.</li>' +
      (e.objections.length ? '<li>Objections recorded: ' + list(e.objections) + '.</li>' : '<li>No objections were recorded for them.</li>') +
      (e.loss_reasons.length ? '<li>Why those lost were lost: ' + list(e.loss_reasons) + '.</li>' : '') +
      (e.median_days_between === null ? '' : '<li>Those who went on took a median of ' + velDays(e.median_days_between) + ' between the two stages.</li>') +
      (e.follow_up.rate === null ? '' : '<li>An activity was logged within ' + e.follow_up.within_days + ' days for ' + velPct(e.follow_up.rate) + ' of those who stopped (approximate: activities are logged per buyer).</li>') +
      (e.by_project.length ? '<li>By project: ' + group(e.by_project, function (r) { return r.label; }) + '.</li>' : '') +
      (e.by_agent && e.by_agent.length ? '<li>By agent, as currently assigned: ' + group(e.by_agent, function (r) { return r.name; }) + '.</li>' : '') +
      '</ul>';
    return html;
  }

  function velFunnel(d) {
    var top = d.funnel.stages.length ? d.funnel.stages[0].count : 0;
    var byTo = {};
    d.funnel.conversions.forEach(function (c) { byTo[c.to_key] = c; });
    var rows = velTable(['Stage', 'Inquiries', 'From the stage before', 'Dropped'], d.funnel.stages, function (s) {
      var c = byTo[s.key];
      var width = top ? Math.round((s.count / top) * 100) : 0;
      var name = s.key === 'initial_payment' ? s.label + ' (practical sale)' : s.label;
      var bottleneck = d.bottleneck.found && d.bottleneck.to_key === s.key;
      return '<tr><td class="cell-primary">' + esc(name) + (bottleneck ? ' <span class="badge stress-elevated">Potential bottleneck</span>' : '') +
          '<div class="vel-bar"><span data-w="' + width + '"></span></div></td>' +
        velCell('Inquiries', velNum(s.count, s.drill, name)) +
        velCell('From the stage before', c ? (c.rate === null ? '<span class="muted">Insufficient data</span>' : velPct(c.rate) + ' ' + velBadge(c.reliability)) : '—') +
        velCell('Dropped', c ? String(c.dropped) + (c.rate === null ? '' : ' (' + velPct(1 - c.rate) + ')') : '—') + '</tr>';
    });
    var implicit = d.funnel.implicit_qualified_passes;
    return rows + '<p class="page-sub vel-note">Each stage counts an inquiry that reached it or went beyond. Counted per inquiry, not per person.' +
      (implicit ? ' ' + implicit + ' reached a reservation with no "qualified" entry and are counted as qualified.' : '') + '</p>';
  }

  function velComparison(d) {
    var c = d.comparison;
    var keys = c.current.stages.map(function (s) { return s.key; });
    var find = function (side, key) { return side.stages.find(function (s) { return s.key === key; }); };
    var rateOf = function (side, key) {
      var x = side.conversions.find(function (y) { return y.to_key === key; });
      return x ? (x.rate === null ? '' : ' · ' + velPct(x.rate)) : '';
    };
    var html = '<p class="page-sub vel-note">Each inquiry is measured for the same ' + c.window_days + ' days from its first contact, so the periods are comparable. ' +
      (c.current.not_yet_mature ? c.current.not_yet_mature + velCounted(c.current.not_yet_mature, ' newer inquiry is', ' newer inquiries are') + ' not included yet.' : '') + '</p>' +
      velTable(['Stage', 'This period', 'Previous period'], keys, function (key) {
        var cur = find(c.current, key), prev = find(c.previous, key);
        return '<tr><td class="cell-primary">' + esc(cur.label) + '</td>' +
          velCell(fmtDate(c.current.from) + ' to ' + fmtDate(c.current.to), cur.count + rateOf(c.current, key)) +
          velCell(fmtDate(c.previous.from) + ' to ' + fmtDate(c.previous.to), prev.count + rateOf(c.previous, key)) + '</tr>';
      });
    var month = function (m) { return new Date(m + 'T00:00:00Z').toLocaleDateString('en-GB', { month: 'short', year: 'numeric', timeZone: 'UTC' }); };
    html += '<h3 class="vel-h">By month</h3>' + velTable(['Month', 'Inquiries', 'Reserved', 'Paid', 'Basis'], d.history, function (h) {
      if (h.status === 'maturing') {
        return '<tr><td class="cell-primary">' + esc(month(h.month)) + '</td><td colspan="4" class="muted">Still maturing: comparable from ' + esc(fmtDate(h.comparable_from)) + '</td></tr>';
      }
      var n = function (key) { var s = h.funnel.find(function (x) { return x.key === key; }); return s ? s.count : 0; };
      return '<tr><td class="cell-primary">' + esc(month(h.month)) + '</td>' +
        velCell('Inquiries', String(h.inquiries)) + velCell('Reserved', String(n('reservation'))) + velCell('Paid', String(n('initial_payment'))) +
        velCell('Basis', h.source === 'snapshot' ? 'As recorded ' + esc(fmtDate(h.recorded_on)) : 'From records today') + '</tr>';
    });
    return html;
  }

  function velPayments(d) {
    var r = d.overview.reservation_to_payment;
    var rows = [{ label: 'All reservations', key: 'all', block: r }].concat(r.by_sale_type.map(function (t) { return { label: t.label, key: t.key, block: t }; }));
    return velExplain(d.explanations.reservation_to_payment) +
      velTable(['Reservations', 'Eligible', 'Paid', 'Pending', 'Cancelled', 'Paid rate'], rows, function (row) {
        var b = row.block;
        return '<tr><td class="cell-primary">' + esc(row.label) + '</td>' +
          velCell('Eligible', velNum(b.eligible, b.drill, row.label)) +
          velCell('Paid', velNum(b.paid, b.drill_paid, row.label + ': paid')) +
          velCell('Pending', velNum(b.pending, b.drill_pending, row.label + ': pending')) +
          velCell('Cancelled', velNum(b.cancelled, b.drill_cancelled, row.label + ': cancelled')) +
          velCell('Paid rate', b.rate === null ? '<span class="muted">Insufficient data</span>' : velPct(b.rate) + ' ' + velBadge(b.reliability)) + '</tr>';
      }) + '<p class="page-sub vel-note">Reservations made from inquiries in this period. Reservation expiry is not tracked.</p>';
  }

  function velTime(d) {
    var t = d.time_to_reservation;
    var split = function (title, rows) {
      if (!rows) return '';
      return '<h3 class="vel-h">' + esc(title) + '</h3>' + velTable(['Group', 'Converted', 'Average', 'Median'], rows, function (r) {
        return '<tr><td class="cell-primary">' + esc(r.label) + '</td>' +
          velCell('Converted', velNum(r.count, r.drill, title + ': ' + r.label)) +
          velCell('Average', r.average_days === null ? '<span class="muted">Too few</span>' : velDays(r.average_days)) +
          velCell('Median', r.median_days === null ? '<span class="muted">Too few</span>' : velDays(r.median_days)) + '</tr>';
      });
    };
    return velExplain(d.explanations.time_to_reservation) +
      split('By lead source', t.by_source) + split('By project', t.by_project) + split('By property type', t.by_property_type) +
      split('By price band', t.by_price_band) + (t.by_agent ? split('By agent (as currently assigned)', t.by_agent) : '');
  }

  function velInventory(d) {
    var inv = d.inventory;
    var abs = inv.absorption;
    var age = inv.ageing;
    var absRow = function (w, label) {
      if (!w.available_history) {
        return '<tr><td class="cell-primary">' + esc(label) + '</td><td colspan="4" class="muted">' + esc(w.message) + '</td></tr>';
      }
      return '<tr><td class="cell-primary">' + esc(label) + (w.partial ? ' <span class="muted">(so far)</span>' : '') + '</td>' +
        velCell('Available at start', velNum(w.eligible, w.drill, label + ': available at start')) +
        velCell('Initial payment', velNum(w.practical, w.drill_practical, label + ': initial payment') + (w.practical_rate === null ? '' : ' · ' + velPct(w.practical_rate))) +
        velCell('Marked sold', velNum(w.sold, w.drill_sold, label + ': sold') + (w.rate === null ? '' : ' · ' + velPct(w.rate))) +
        velCell('Reliability', velBadge(w.reliability)) + '</tr>';
    };
    var ageRows = function (title, rows) {
      return '<h3 class="vel-h">' + esc(title) + '</h3>' + velTable(['Group', 'Available', 'Median days', 'Start unknown'], rows, function (r) {
        return '<tr><td class="cell-primary">' + esc(r.label) + '</td>' +
          velCell('Available', velNum(r.available, r.drill, title + ': ' + r.label)) +
          velCell('Median days', r.median_days === null ? '<span class="muted">Insufficient history</span>' : String(r.median_days)) +
          velCell('Start unknown', String(r.unknown)) + '</tr>';
      }, 'No units are available.');
    };
    return '<div class="grid cols-3 vel-tiles">' +
        velTile('Units', esc(inv.units)) +
        velTile('Available now', velNum(inv.available.value, inv.available.drill, 'Available units')) +
        velTile('Marked sold', velNum(inv.sold.value, inv.sold.drill, 'Sold units'), 'all time') +
      '</div>' +
      '<h3 class="vel-h">Absorption</h3>' + velExplain(d.explanations.absorption) +
      velTable(['Period', 'Available at start', 'Initial payment', 'Marked sold', 'Reliability'],
        [{ w: abs.period, label: 'Selected period' }].concat(abs.months.map(function (m) { return { w: m, label: m.month.slice(0, 7) }; })),
        function (row) { return absRow(row.w, row.label); }) +
      '<p class="page-sub vel-note">Of the units available at the start of each window. "Initial payment" is the practical sale and comes first; "Marked sold" is shown second and counts only sales staff have marked completed.</p>' +
      '<h3 class="vel-h">How long available units have been waiting</h3>' + velExplain(d.explanations.ageing) +
      '<div class="vel-chips">' + age.buckets.map(function (b) { return '<span class="vel-chip">' + esc(b.label) + ': ' + velNum(b.units, b.drill, 'Available ' + b.label) + '</span>'; }).join('') +
        '<span class="vel-chip">Start unknown: ' + esc(age.unknown) + '</span></div>' +
      ageRows('By project', age.by_project) + ageRows('By property type', age.by_property_type) + ageRows('By price band', age.by_price_band) +
      ageRows('By bedrooms', age.by_bedrooms) + ageRows('By size', age.by_size_band);
  }

  function velTypes(d) {
    var block = function (title, rows) {
      return '<h3 class="vel-h">' + esc(title) + '</h3>' + velTable(['Type', 'Asked for', 'Reserved', 'Conversion of those who asked'], rows, function (r) {
        return '<tr><td class="cell-primary">' + esc(r.label) + '</td>' +
          velCell('Asked for', velNum(r.inquiries, r.drill_inquiries, r.label + ': inquiries')) +
          velCell('Reserved', velNum(r.reservations, r.drill_reservations, r.label + ': reservations')) +
          velCell('Conversion', velRate(r.conversion, r.label)) + '</tr>';
      });
    };
    return block('By unit type', d.property_types.by_unit_type) + block('By bedrooms', d.property_types.by_bedrooms) +
      '<p class="page-sub vel-note">"Asked for" is what the inquiry recorded; "Reserved" is the type of the unit reserved. Off-plan and outright are under Reservation to payment. Rentals are left out.</p>';
  }

  function velBands(d) {
    var p = d.price_bands;
    if (!p.available) {
      var c = p.budget_coverage;
      return '<p class="muted">' + esc(p.message) + '</p><p class="page-sub">Budget coverage: ' + esc(c.with_budget) + ' of ' + esc(c.inquiries) + ' inquiries' + (c.share === null ? '' : ' (' + velPct(c.share) + ')') +
        '. Conversion needs at least ' + esc(c.minimum_with_budget) + ' with a budget, and ' + velPct(c.minimum_share) + ' coverage.</p>';
    }
    var t = p.thresholds;
    var range = { low: 'up to ' + naira(t.low_max), mid: 'above ' + naira(t.low_max) + ' to ' + naira(t.mid_max), high: 'above ' + naira(t.mid_max) };
    return velExplain(d.explanations.price_bands) +
      velTable(['Band', 'Units', 'Available', 'Reservations', 'Conversion'], p.bands, function (b) {
        return '<tr><td class="cell-primary">' + esc(b.label) + '<div class="page-sub">' + esc(range[b.key]) + '</div></td>' +
          velCell('Units', velNum(b.units, b.drill_units, b.label + ': units')) +
          velCell('Available', velNum(b.available, b.drill_available, b.label + ': available')) +
          velCell('Reservations', velNum(b.reservations, b.drill_reservations, b.label + ': reservations')) +
          velCell('Conversion', b.conversion ? velRate(b.conversion, b.label) : '<span class="muted">Not shown (' + velNum(b.inquiries_with_budget, b.drill_inquiries, b.label + ': inquiries') + ' with a budget here)</span>') + '</tr>';
      });
  }

  function velProjects(d) {
    return velTable(['Project', 'Inquiries', 'Conversion', 'Absorption', 'Reading'], d.projects, function (p) {
      var a = p.absorption;
      var label = p.classification ? d.classification_labels[p.classification] : p.classification_message;
      return '<tr><td class="cell-primary">' + esc(p.name) + '<div class="page-sub">' + p.available + ' of ' + p.units + ' units available</div></td>' +
        velCell('Inquiries', velNum(p.inquiries, p.drill_inquiries, p.name + ': inquiries')) +
        velCell('Conversion', velRate(p.conversion, p.name)) +
        velCell('Absorption', a.available_history && a.rate !== null ? velPct(a.practical_rate) + ' initial payment · ' + velPct(a.rate) + ' marked sold' : '<span class="muted">' + esc(a.message || '—') + '</span>') +
        velCell('Reading', p.classification ? '<strong>' + esc(label) + '</strong>' : '<span class="muted">' + esc(label) + '</span>') + '</tr>';
    }, 'No projects yet.');
  }

  function velAgents(d) {
    var a = d.agents;
    var mix = function (m) {
      var top = function (list) { return list.slice(0, 2).map(function (x) { return esc(x.label) + ' ' + x.count; }).join(', '); };
      return '<div class="page-sub">Sources: ' + top(m.sources) + '</div><div class="page-sub">Projects: ' + top(m.projects) + '</div>' +
        '<div class="page-sub">Budget recorded: ' + m.with_budget + ' of ' + m.inquiries + '</div>';
    };
    return velExplain(d.explanations.agents) +
      '<div class="vel-agents">' + velTable(['Agent and lead mix', 'Assigned', 'Qualified', 'Inspections', 'Reserved', 'Paid', 'Completed', 'Conversion', 'Time', 'Follow-up'], a.rows, function (r) {
        return '<tr><td class="cell-primary vel-agent">' + (a.ranked && r.rank ? '<span class="muted">' + r.rank + '.</span> ' : '') + esc(r.name) + mix(r.lead_mix) + '</td>' +
          velCell('Assigned', velNum(r.assigned.value, r.assigned.drill, r.name + ': assigned')) +
          velCell('Qualified', velNum(r.qualified.value, r.qualified.drill, r.name + ': qualified')) +
          velCell('Inspections', velNum(r.inspections.value, r.inspections.drill, r.name + ': inspections')) +
          velCell('Reserved', velNum(r.reservations.value, r.reservations.drill, r.name + ': reserved')) +
          velCell('Paid', velNum(r.paid_reservations.value, r.paid_reservations.drill, r.name + ': paid')) +
          velCell('Completed', velNum(r.completed.value, r.completed.drill, r.name + ': completed')) +
          velCell('Conversion (30+ days old)', r.mature_conversion.rate === null
            ? '<span class="muted">Too few (' + velNum(r.mature_conversion.denominator, r.mature_conversion.drill, r.name + ': mature inquiries') + ')</span>'
            : velPct(r.mature_conversion.rate) + ' (' + velNum(r.mature_conversion.denominator, r.mature_conversion.drill, r.name + ': mature inquiries') + ') ' + velBadge(r.mature_conversion.reliability)) +
          velCell('Time', r.time.average_days === null ? '<span class="muted">Too few</span>' : velDays(r.time.average_days)) +
          velCell('Follow-up (approx.)', r.follow_up.rate === null ? '<span class="muted">Too few</span>' : velPct(r.follow_up.rate)) + '</tr>';
      }) + '</div><p class="page-sub vel-note">Attribution is as currently assigned. Compare the lead mix before comparing people. Conversion here is reservations out of all assigned inquiries old enough to compare; the headline figure divides by qualified inquiries only, so the two differ.</p>';
  }

  function velRecommendations(d) {
    var rec = d.recommendations;
    if (!rec) return '';
    var html = '';
    if (!rec.available) html = '<p class="muted">' + esc(rec.message) + '</p>';
    else if (!rec.items.length) html = R.emptyState('No recommendations yet', 'Use "Assess now". Recommendations are raised only where there is enough evidence.');
    else {
      var STATUS = { open: 'Open', accepted: 'Accepted', dismissed: 'Dismissed', deferred: 'Deferred' };
      html = rec.items.map(function (i) {
        var open = i.status === 'open' || i.status === 'deferred';
        return '<div class="vel-rec"><p class="vel-detected">' + esc(i.title) + ' <span class="badge ' + (i.status === 'accepted' ? 'approved' : i.status === 'open' ? 'open' : 'dismissed') + '">' + STATUS[i.status] + '</span></p>' +
          '<p class="page-sub">' + esc(i.detail) + '</p>' +
          '<p class="page-sub">Period: ' + esc(fmtDate(i.period.from)) + ' to ' + esc(fmtDate(i.period.to)) + ' · raised ' + esc(fmtDate(i.raised_on)) + ' · ' + velBadge(i.reliability) + '</p>' +
          (i.decision ? '<p class="page-sub">' + esc(STATUS[i.status]) + ' by ' + esc(i.decision.decided_by) + ' on ' + esc(fmtDate(i.decision.decided_at)) + ': ' + esc(i.decision.reason) + '</p>' : '') +
          '<div class="vel-actions">' + (open ? ['accepted', 'dismissed', 'deferred'] : ['deferred']).map(function (x) {
            var label = open ? { accepted: 'Accept', dismissed: 'Dismiss', deferred: 'Defer' }[x] : 'Reopen for later';
            return R.ctl('velocity.decide', '<button type="button" class="btn-quiet" data-decide="' + esc(i.id) + '" data-decision="' + x + '">' + label + '</button>');
          }).join('') + '</div></div>';
      }).join('');
    }
    return velSection('Recommendations', html);
  }

  function velAttribution(d) {
    var a = d.attribution;
    var gone = a.deleted_buyer_inquiries_excluded;
    return '<p>' + velNum(a.attributed, a.drill_attributed, 'Reservations linked to an inquiry') +
      velCounted(a.attributed, ' reservation made in this period is', ' reservations made in this period are') + ' linked to an inquiry; ' +
      velNum(a.unattributed, a.drill_unattributed, 'Reservations with no inquiry') + velCounted(a.unattributed, ' is', ' are') + ' not. ' +
      velNum(a.imported_or_unknown_excluded, a.drill_excluded, 'Imported or older reservations') +
      velCounted(a.imported_or_unknown_excluded, ' imported or older reservation is', ' imported or older reservations are') + ' left out.' +
      (gone ? ' ' + gone + velCounted(gone, ' inquiry of a deleted buyer is', ' inquiries of deleted buyers are') + ' left out.' : '') + '</p>' +
      '<h3 class="vel-h">Why these figures can differ from the dashboard</h3>' +
      '<ul class="vel-facts">' + d.dashboard_differences.map(function (t) { return '<li>' + esc(t) + '</li>'; }).join('') + '</ul>';
  }

  async function velDrillModal(period, key, title) {
    var r = await api('/sales-velocity/drilldown?from=' + period.from + '&to=' + period.to + '&key=' + encodeURIComponent(key));
    var body;
    if (r.inquiries) {
      body = velTable(['Person', 'Stage', 'Source', 'Project', 'First contact', 'Agent'].filter(function (c) { return c !== 'Agent' || (r.inquiries[0] && r.inquiries[0].agent !== undefined); }), r.inquiries, function (i) {
        return '<tr><td class="cell-primary">' + esc(i.name) + '</td>' +
          velCell('Stage', esc(i.stage) + (i.lost ? ' (lost)' : '')) + velCell('Source', esc(i.source || '—')) +
          velCell('Project', esc(i.project || 'Not decided')) + velCell('First contact', esc(fmtDate(i.started_on))) +
          (i.agent !== undefined ? velCell('Agent', esc(i.agent)) : '') + '</tr>';
      });
    } else if (r.reservations) {
      body = velTable(['Buyer', 'Unit', 'Status', 'Sale', 'Initial payment', 'Made'], r.reservations, function (x) {
        return '<tr><td class="cell-primary">' + esc(x.name) + '</td>' +
          velCell('Unit', esc([x.unit_number, x.project].filter(Boolean).join(' · ') || '—')) + velCell('Status', esc(humanCode(x.status))) +
          velCell('Sale', esc(humanCode(x.sale_type)) + (x.origin === 'app' ? '' : ' (imported or older)')) +
          velCell('Initial payment', x.initial_payment ? 'Made' : 'Not yet') + velCell('Made', esc(fmtDate(x.made_on))) + '</tr>';
      });
    } else {
      body = velTable(['Unit', 'Project', 'Type', 'Price', 'Status', 'Days available'], r.units, function (u) {
        return '<tr><td class="cell-primary">' + esc(u.unit_number) + '</td>' +
          velCell('Project', esc(u.project || '—')) + velCell('Type', esc(u.unit_type || '—')) +
          velCell('Price', u.list_price === null ? '—' : naira(u.list_price)) + velCell('Status', esc(humanCode(u.status))) +
          velCell('Days available', u.status !== 'available' ? '—' : (u.days_available === null ? 'Unknown' : String(u.days_available))) + '</tr>';
      });
    }
    R.modal({
      title: title || 'Records',
      wide: true,
      cancelLabel: 'Close',
      body: '<p class="page-sub mb-2">' + r.total + ' record(s), ' + esc(period.from) + ' to ' + esc(period.to) +
        (r.total > r.limit ? '. Showing the first ' + r.limit + '.' : '') + '</p>' + body,
    });
  }

  function velDecisionModal(reasons, id, decision) {
    var verb = { accepted: 'Accept', dismissed: 'Dismiss', deferred: 'Defer' }[decision];
    R.modal({
      title: verb + ' recommendation',
      body: '<div class="field"><label for="vel-reason">Reason</label><select class="select" id="vel-reason" name="reason" required>' +
        '<option value="">Choose…</option>' + options(reasons[decision], 'value', 'label') + '</select></div>',
      submitLabel: verb,
      onSubmit: async function (form, close) {
        var v = R.values(form);
        if (!v.reason) throw new Error('Choose a reason.');
        await api.post('/sales-velocity/recommendations/' + encodeURIComponent(id) + '/decision', { decision: decision, reason: v.reason });
        close();
        toast('Recorded.', 'ok');
        R.reload();
      },
    });
  }

  R.screens.velocity = {
    render: async function (view, params, query) {
      var intro = 'How efficiently demand is turning into sales.';
      if (!R.can('salesVelocity.read')) {
        view.innerHTML = head('Sales Velocity', intro) +
          card(null, R.emptyState('Sales figures are not part of your role', 'Ask the workspace owner if you need them.'));
        return;
      }
      var q = [];
      if (query.from) q.push('from=' + encodeURIComponent(query.from));
      if (query.to) q.push('to=' + encodeURIComponent(query.to));
      var d;
      try {
        d = await api('/sales-velocity/overview' + (q.length ? '?' + q.join('&') : ''));
      } catch (err) {
        if (err && err.status === 400 && q.length) { location.hash = '#/velocity'; return; }
        throw err;
      }
      var period = { from: d.period.from, to: d.period.to };
      var canAssess = d.viewer.can_assess;

      view.innerHTML =
        head('Sales Velocity', intro, canAssess ? R.ctl('velocity.decide', '<button class="btn primary" type="button" id="btn-velocity-assess">Assess now</button>') : '') +
        '<div class="filter-row" role="group" aria-label="Period">' +
          VEL_PRESETS.map(function (p) {
            var on = !query.from && p[0] === 90 ? true : d.period.days === p[0];
            return '<button type="button" class="pill' + (on ? ' is-on' : '') + '" data-preset="' + p[0] + '">' + p[1] + '</button>';
          }).join('') +
          '<label class="vel-date">From <input class="input" type="date" id="vel-from" value="' + esc(period.from) + '" max="' + esc(d.today) + '"></label>' +
          '<label class="vel-date">To <input class="input" type="date" id="vel-to" value="' + esc(period.to) + '" max="' + esc(d.today) + '"></label>' +
        '</div>' +
        '<p class="page-sub mb-2">Inquiries first made between ' + esc(fmtDate(period.from)) + ' and ' + esc(fmtDate(period.to)) + '.' +
          (d.viewer.own_records ? ' The funnel shows your own inquiries; inventory is the whole workspace.' : '') + ' Every underlined number opens its records.</p>' +
        velMaturity(d) +
        velOverview(d) +
        velMoney(d) +
        velSection('Summary',
          '<p>' + esc(d.narrative) + '</p>' +
          '<div id="vel-ai"></div>' +
          (d.viewer.can_configure && !d.viewer.own_records
            ? R.ctl('velocity.narration', '<label class="check vel-ai-toggle"><input type="checkbox" id="vel-ai-on"' + (d.ai.enabled ? ' checked' : '') + '>' +
              '<span>Also word this summary with AI. Only totals are sent: no names, phones, emails or typed text.</span></label>')
            : '')) +
        velSection('Potential bottleneck', velBottleneck(d)) +
        velSection('Funnel', velFunnel(d), { flush: false }) +
        velSection('Compared with before', velComparison(d)) +
        velSection('Reservation to payment', velPayments(d)) +
        velSection('Time to reservation', velTime(d)) +
        velSection('Inventory', velInventory(d)) +
        velSection('Projects', velProjects(d)) +
        velSection('Property types', velTypes(d)) +
        velSection('Price bands', velBands(d)) +
        (d.agents ? velSection('Agents', velAgents(d)) : '') +
        velRecommendations(d) +
        velSection('What is counted', velAttribution(d));

      var sections = Array.prototype.filter.call(view.children, titleOfBlock);
      if (sections.length) {
        jumpBar(sections.map(function (block) { return { label: titleOfBlock(block), target: block }; }), view.querySelector('.filter-row').nextSibling);
        foldCards('velocity', sections);
      }

      var go = function (from, to) { location.hash = '#/velocity?from=' + from + '&to=' + to; };
      R.onClick(view, '[data-preset]', function (b) {
        var days = Number(b.dataset.preset);
        var from = new Date(Date.parse(d.today + 'T00:00:00Z') - (days - 1) * 86400000).toISOString().slice(0, 10);
        go(from, d.today);
      });
      ['vel-from', 'vel-to'].forEach(function (id) {
        var input = R.el(id);
        if (input) input.addEventListener('change', function () {
          var from = R.el('vel-from').value, to = R.el('vel-to').value;
          if (from && to && from <= to) go(from, to);
        });
      });
      R.onClick(view, '[data-drill]', function (b) { return velDrillModal(period, b.dataset.drill, b.dataset.title); });
      R.onClick(view, '[data-decide]', function (b) { velDecisionModal(d.recommendations.reasons, b.dataset.decide, b.dataset.decision); });
      R.onClick(view, '#btn-velocity-assess', async function () {
        var result = await api.post('/sales-velocity/assess', {});
        toast(result.recommendations_raised
          ? result.recommendations_raised + ' new recommendation(s).'
          : 'Assessed. Nothing new to recommend.', 'ok');
        R.reload();
      });
      var toggle = R.el('vel-ai-on');
      if (toggle) toggle.addEventListener('change', async function () {
        try {
          await api.put('/sales-velocity/settings', { ai_narration: toggle.checked });
          R.reload();
        } catch (err) { toggle.checked = !toggle.checked; toast(err.message, 'err'); }
      });
      // The AI wording arrives after the page: the rule-based summary above is complete without it,
      // and a failure shows nothing extra.
      if (d.ai.enabled) {
        api('/sales-velocity/narration').then(function (n) {
          var box = R.el('vel-ai');
          if (box && n && n.source === 'ai' && n.text) {
            box.innerHTML = '<p class="vel-ai-text">' + esc(n.text) + '</p><p class="page-sub">Worded by AI from totals for ' +
              esc(n.period.from) + ' to ' + esc(n.period.to) + '. Check it against the figures.</p>';
          }
        }).catch(function () {});
      }
    },
  };
})();
