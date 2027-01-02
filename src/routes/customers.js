const express = require('express');
const { redactSecrets, safePath } = require('../utils/linkTokens');
const { supabaseAdmin } = require('../middleware/orgContext');
const { can, requirePermission, isOwnRecordsOnly, assertPermission, MATCHES_NOTHING } = require('../middleware/rbac');
const { requireFeature, requireRoom } = require('../middleware/entitlements');
const entitlements = require('../services/entitlements');
const { issuePortalToken, portalUrl, countActiveLinks } = require('../services/portalService');
const notify = require('../services/notificationService');
const { audit } = require('../services/auditService');
const { sanitizeSearchTerm } = require('../utils/searchFilter');
const { mapWithConcurrency } = require('../utils/concurrency');
const creditScore = require('../services/creditScoreService');
const contactTiming = require('../services/contactTimingService');
const referrals = require('../services/referralService');
const messages = require('../services/messageService');
const outcomes = require('../services/outcomeService');
const behavioralFingerprint = require('../services/behavioralFingerprintService');
const decisionLedger = require('../services/decisionLedgerService');
const { lagosToday } = require('../services/overdueService');
const { isOutright } = require('../services/saleKind');
const outrightSale = require('../services/outrightSaleService');
const { loadReviewFlags } = require('../services/paystackService');
const { creditUsedByRestructure } = require('../services/restructureService');
const paymentStress = require('../services/paymentStressService');
const { toKobo, toNaira } = require('../utils/money');
const finance = require('../services/financeFigures');
const rateLimit = require('express-rate-limit');
const simpleImport = require('../services/simpleImportService');
const featureUsage = require('../services/featureUsageService');
const erasure = require('../services/erasureService');
const buyerExport = require('../services/buyerExportService');
const router = express.Router();

// AUDIT FIX — every route below keys off :id, and a request built from a
// stale or unresolved frontend value (a buyer link rendered before its id
// was known, e.g.) arrives here as an EMPTY path segment: GET
// /customers//activities, not a 404. Express still matches that against
// '/:id/activities' with id === '', so without this guard the empty string
// reaches Supabase and Postgres rejects it as invalid uuid input — a 500
// logged only to Render's console, with nothing in the admin dashboard's
// Client Errors feed (that table is populated by the FRONTEND reporting a
// caught exception in itself; a raw backend 500 like this one never reaches
// it). One router.param covers every :id route in this file, same UUID_RE
// pattern audit.js/reports.js/dashboard.js already each keep their own copy
// of, rather than repeating the check in all thirteen handlers.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
router.param('id', (req, res, next, id) => {
  if (!UUID_RE.test(id)) {
    // Logged here (not left to errorHandler.js, which only ever sees 5xx)
    // because this is the one clue to which SCREEN sent a malformed id —
    // the referer header, never row data, safe under CLAUDE.md's logging
    // rule — for tracing the frontend bug that produced it.
    console.warn(`[${new Date().toISOString()}] rejected non-uuid customer id "${redactSecrets(id)}" from ${safePath(req.get('referer')) || 'unknown referer'}`);
    return res.status(400).json({ error: 'Invalid customer id.' });
  }
  next();
});

// Shared by the single-buyer send (POST /:id/portal-link) and the bulk send
// (POST /bulk-portal-link) — one place building this email so the two never
// drift into slightly different wording for the same link.
async function sendPortalLinkEmail(orgId, customer, url, settings) {
  const defaultHtml = notify.emailShell({
    heading: 'Your account is online',
    intro: 'See what you have paid, what is next, and download your documents — any time, without calling the office.',
    ctaLabel: 'Open my account',
    ctaUrl: url,
    footer: 'This link is personal to you. Do not forward it.',
  });
  const defaultSubject = `Your payment account with ${settings?.company_name || 'us'}`;

  // SECTION 14 — a workspace's own portal_link template, if saved, wins.
  const content = await notify.resolveEmailContent(orgId, 'portal_link', {
    buyer_name: customer.full_name || '',
    amount: '',
    unit: '',
    due_date: '',
    portal_link: url,
  }, { subject: defaultSubject, html: defaultHtml });

  return notify.sendEmail({
    orgId,
    to: customer.email,
    subject: content.subject,
    html: content.html,
    text: `View your payment account: ${url}`,
    template: 'portal_link',
    replyTo: settings?.reply_to_email || null,
    relatedType: 're_customers',
    relatedId: customer.id,
  });
}

// ── The Buyers screen's list, one page at a time (audit C3-M4) ─────────────────
// GET /customers?view=list&page=&per_page=&search=&project_id=&stress=&blacklisted=true
// Only the columns the list draws, one page of them, and the total — the full record is
// read by the drawer (GET /customers/:id). Every filter the screen offers is applied here,
// before paging, so page 3 of "Critical" is page 3 of the Critical buyers, not page 3 of
// everybody with the non-Critical ones hidden. The own-records rule is the same as below.
const LIST_COLUMNS = 'id, full_name, phone, email, source, created_at, blacklisted';
const LIST_PER_PAGE_DEFAULT = 50;
const LIST_PER_PAGE_MAX = 200;   // the New Reservation picker's first page
const STRESS_CATEGORIES = ['stable', 'watch', 'elevated', 'critical', 'insufficient_data'];
const LIST_FETCH_PAGE = 1000;

const wholeNumber = (value, fallback, min, max) => {
  const n = Number(value);
  return Number.isInteger(n) ? Math.min(Math.max(n, min), max) : fallback;
};

async function buyerListPage(req) {
  const perPage = wholeNumber(req.query.per_page, LIST_PER_PAGE_DEFAULT, 1, LIST_PER_PAGE_MAX);
  const page = wholeNumber(req.query.page, 1, 1, 1_000_000);
  const stress = req.query.stress ? String(req.query.stress) : '';
  const showStress = can(req, 'paymentStress.read');
  if (stress && !STRESS_CATEGORIES.includes(stress)) throw Object.assign(new Error('Unknown payment stress category.'), { statusCode: 400 });
  if (stress && !showStress) throw Object.assign(new Error('You cannot filter by payment stress.'), { statusCode: 403 });

  let projectBuyerIds = null;
  if (req.query.project_id) {
    const { data: matches, error: matchErr } = await supabaseAdmin
      .from('re_reservations')
      .select('customer_id, re_units!inner(project_id)')
      .eq('organization_id', req.orgId)
      .eq('re_units.project_id', req.query.project_id);
    if (matchErr) throw matchErr;
    projectBuyerIds = [...new Set((matches || []).map((r) => r.customer_id))];
  }
  const term = req.query.search ? sanitizeSearchTerm(req.query.search) : '';
  // Sorted here, before paging: ordering one page in the browser would read as the whole list.
  const [sortColumn, ascending] = req.query.sort === 'name' ? ['full_name', true]
    : req.query.sort === 'oldest' ? ['created_at', true] : ['created_at', false];

  const base = (options) => {
    let q = supabaseAdmin.from('re_customers').select(LIST_COLUMNS, options).eq('organization_id', req.orgId);
    if (isOwnRecordsOnly(req.orgRole)) q = q.eq('created_by_user_id', req.userId);
    if (projectBuyerIds) q = q.in('id', projectBuyerIds.length ? projectBuyerIds : [MATCHES_NOTHING]);
    if (term) q = q.or(`full_name.ilike.%${term}%,phone.ilike.%${term}%,email.ilike.%${term}%`);
    if (req.query.blacklisted === 'true') q = q.eq('blacklisted', true);
    return q.order(sortColumn, { ascending }).order('id', { ascending });
  };

  // The categories are needed for the filter, and to say whether anything has been assessed.
  let categories = null;
  if (showStress) {
    try { categories = await paymentStress.currentCategories(req.orgId); } catch (err) {
      if (stress) throw err;   // a filter that cannot be applied must not answer "nobody"
      console.warn('[payment-stress] could not read categories for the buyer list:', err.message);
    }
  }

  let rows; let total;
  if (stress) {
    // A category lives in another table: read the (slim) filtered list whole, keep the
    // category, then page. Bounded by the workspace's buyer count; only the page is sent.
    const all = [];
    for (let offset = 0; ; offset += LIST_FETCH_PAGE) {
      const { data, error } = await base().range(offset, offset + LIST_FETCH_PAGE - 1);
      if (error) throw error;
      all.push(...(data || []));
      if (!data || data.length < LIST_FETCH_PAGE) break;
    }
    const matching = all.filter((c) => categories.get(c.id) === stress);
    total = matching.length;
    rows = matching.slice((page - 1) * perPage, page * perPage);
  } else {
    const from = (page - 1) * perPage;
    const { data, error, count } = await base({ count: 'exact' }).range(from, from + perPage - 1);
    if (error && error.code === 'PGRST103') {
      // A page past the end (the list shrank, or a stale link): PostgREST answers 416 rather
      // than an empty page. Say how many there are, so the screen can go to the last page.
      const head = await base({ count: 'exact', head: true });
      if (head.error) throw head.error;
      rows = [];
      total = head.count || 0;
    } else {
      if (error) throw error;
      rows = data || [];
      total = count || 0;
    }
  }

  if (showStress) await attachStressToList(req.orgId, rows);
  return {
    rows,
    total,
    page,
    per_page: perPage,
    stress_assessed: showStress ? Boolean(categories && categories.size) : false,
  };
}

router.get('/', requirePermission('customers.read'), async (req, res, next) => {
  try {
    if (req.query.view === 'list') return res.json(await buyerListPage(req));

    // Unbounded until now — a developer several years in has thousands of
    // buyers, and every one of them came back on every load of this screen.
    // Same cap shape as payments.js: a default that covers a normal
    // workspace, a ceiling nobody needs to exceed in one page.
    // Floored as well as capped — a negative or zero limit reached Postgres
    // unvalidated and surfaced as an opaque error rather than a clear 400.
    const limit = Math.max(1, Math.min(Number(req.query.limit) || 500, 2000));

    let query = supabaseAdmin
      .from('re_customers')
      .select('*')
      .eq('organization_id', req.orgId)
      .order('created_at', { ascending: false })
      .limit(limit);

    // A Sales Executive sees only the buyers THEY added. Everyone else who
    // can open this screen at all (owner, sales director, collections,
    // documentation) sees every buyer — created_by_user_id is provenance for
    // them, not an access filter.
    if (isOwnRecordsOnly(req.orgRole)) {
      query = query.eq('created_by_user_id', req.userId);
    }

    // A buyer has no project_id of its own (CLAUDE.md — a buyer is owned by
    // the user who entered them, not by a project) — "in project X" means
    // "has at least one reservation whose unit is in project X", resolved as
    // a separate lookup and folded into an `in (...)` filter, the same shape
    // as the sales-rep own-book filter just above.
    if (req.query.project_id) {
      const { data: matches, error: matchErr } = await supabaseAdmin
        .from('re_reservations')
        .select('customer_id, re_units!inner(project_id)')
        .eq('organization_id', req.orgId)
        .eq('re_units.project_id', req.query.project_id);
      if (matchErr) throw matchErr;
      const customerIds = [...new Set((matches || []).map((r) => r.customer_id))];
      query = query.in('id', customerIds.length ? customerIds : [MATCHES_NOTHING]);
    }

    if (req.query.search) {
      // Sales staff search by whatever they have to hand — a name, the phone
      // number from a WhatsApp thread, or an email.
      const term = sanitizeSearchTerm(req.query.search);
      query = query.or(`full_name.ilike.%${term}%,phone.ilike.%${term}%,email.ilike.%${term}%`);
    }

    const { data, error } = await query;
    if (error) throw error;

    // The stored 0-100 credit score is NOT returned to staff, whatever their role:
    // the one rating a buyer carries on screen is the Payment Stress category
    // (attached below), and a second number in the response is a second rating a
    // person could read off the network tab and compare. The score is still
    // computed and stored — the forecast, financing eligibility and outcome
    // tracking read it — it just is not part of what staff are sent.
    const rows = (data || []).map(({ credit_score: _score, ...rest }) => rest);

    // The one Payment Stress category per buyer, for the rows this caller was
    // already allowed to see (the own-buyers filter above has run).
    if (can(req, 'paymentStress.read')) await attachStressToList(req.orgId, rows);

    res.json(rows);
  } catch (e) { next(e); }
});

// Decision Ledger — brief-order override. The daily brief ranks who to
// contact first (payload.recommendations[0]); nothing before this recorded
// whether that buyer's page was actually opened first, or a different one
// was. Fires once per Lagos day, org-wide — not per-user: there is no
// precedent anywhere in this codebase for filtering a jsonb field via the
// Supabase JS client, and per-user would not remove the real ambiguity
// anyway, since recommendations[0] is one org-wide pick regardless of who
// opens what. Recorded against the RECOMMENDED customer (not whichever one
// was actually opened) so that buyer's own Decision History shows "Archta
// suggested you first today" even when the team worked someone else first.
// Wrapped so a failure here can never turn an ordinary buyer-detail read
// into a 500 — same "nothing here throws" rule decisionLedgerService.js's
// own header states.
async function maybeRecordBriefOrderDecision(req, openedCustomerId) {
  try {
    if (await decisionLedger.hasRecordedToday(req.orgId, 'collections_timing')) return;

    const { data: brief } = await supabaseAdmin
      .from('re_ai_briefs')
      .select('payload')
      .eq('organization_id', req.orgId)
      .eq('brief_date', lagosToday())
      .maybeSingle();
    // aiBrief.js's BRIEF_SCHEMA.recommendations items carry only
    // {title, reservation_id} — no customer_id/customer_ref — so resolving
    // to a customer needs its own lookup here.
    const topRecommendation = brief?.payload?.recommendations?.[0];
    if (!topRecommendation?.reservation_id) return;

    const { data: reservation } = await supabaseAdmin
      .from('re_reservations')
      .select('customer_id')
      .eq('id', topRecommendation.reservation_id)
      .eq('organization_id', req.orgId)
      .maybeSingle();
    const recommendedCustomerId = reservation?.customer_id || null;
    if (!recommendedCustomerId) return;

    await decisionLedger.recordDecision(req.orgId, {
      customerId: recommendedCustomerId,
      reservationId: topRecommendation.reservation_id,
      recommendationType: 'collections_timing',
      archtaRecommendation: {
        action: 'contact_first', reservation_id: topRecommendation.reservation_id,
        customer_id: recommendedCustomerId, title: topRecommendation.title,
      },
      humanDecision: { action: 'opened_customer', customer_id: openedCustomerId, user_id: req.userId },
      wasOverride: recommendedCustomerId !== openedCustomerId,
    });
  } catch (err) {
    console.warn('[customers] could not record brief-order decision:', err.message);
  }
}

// Full buyer history: every reservation, its plan, and every installment.
// This is the screen a rep opens with the customer on the phone.
// ── One buyer's complete data, for an NDPA access request (audit C1-L15) ─────
// JSON or CSV (?format=csv), owner and sales director only, audited every time with
// counts and the format — never the buyer's name. Its own per-person limit: an export
// is every word and every naira on one person, not something to pull in a loop.
const exportLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.userId || req.ip,
  message: { error: 'Too many buyer exports. Wait a while and try again.' },
});

router.get('/:id/export', exportLimiter, requirePermission('customers.exportData'), async (req, res, next) => {
  try {
    const format = String(req.query.format || 'json').toLowerCase();
    if (!['json', 'csv'].includes(format)) return res.status(400).json({ error: 'format must be json or csv.' });
    if (!/^[0-9a-f-]{36}$/i.test(String(req.params.id))) return res.status(404).json({ error: 'Customer not found' });

    const raw = await buyerExport.gatherBuyerData(req.orgId, req.params.id);
    if (!raw) return res.status(404).json({ error: 'Customer not found' });
    const exported = buyerExport.shape(raw);

    audit(req, {
      action: 'customer.data_exported',
      entityType: 're_customers',
      entityId: req.params.id,
      summary: `Buyer data exported (${format.toUpperCase()}) for a data access request`,
      metadata: { format, counts: exported.counts },
    });

    const stamp = exported.exported_at.slice(0, 10);
    const name = `buyer-${req.params.id.slice(0, 8)}-${stamp}.${format}`;
    res.set('Cache-Control', 'no-store');
    res.set('Content-Disposition', `attachment; filename="${name}"`);
    if (format === 'csv') {
      res.type('text/csv; charset=utf-8').send(buyerExport.toCsvText(exported));
    } else {
      res.type('application/json; charset=utf-8').send(JSON.stringify(exported, null, 2));
    }
  } catch (e) { next(e); }
});

router.get('/:id', requirePermission('customers.read'), async (req, res, next) => {
  try {
    const { data, error } = await supabaseAdmin
      .from('re_customers')
      .select(`
        *,
        re_reservations(
          id, status, reserved_at, sales_rep_id, escalation_stage, property_type,
          re_joint_sales(id),
          re_sales_reps(id, active, users(full_name, email)),
          re_units(unit_number, list_price, re_projects(name, location)),
          re_installment_plans(
            id, total_amount, number_of_installments, frequency, start_date, created_at,
            status, superseded_by, restructured_at, restructure_reason,
            original_total_amount, carried_amount_paid,
            re_installment_schedule(id, installment_number, due_date, amount_due, status, paid_at)
          )
        )`)
      .eq('id', req.params.id)
      .eq('organization_id', req.orgId)
      .maybeSingle();
    if (error) throw error;
    if (!data) return res.status(404).json({ error: 'Customer not found' });

    // Same boundary as the list above: a Sales Executive who is not this
    // buyer's own rep gets the same 404 a stranger would, not a 403 that
    // confirms the buyer exists.
    if (isOwnRecordsOnly(req.orgRole) && data.created_by_user_id !== req.userId) {
      return res.status(404).json({ error: 'Customer not found' });
    }

    if (can(req, 'financial.view')) {
      // Paid-so-far per installment, so the buyer panel can show a part
      // payment and pre-fill Record with what is actually still owed —
      // the same figures GET /payments/schedule gives the Payments panel:
      // live, non-voided payments, summed in kobo. Only inside this branch:
      // Documentation never sees a naira figure.
      await attachInstallmentPaidAmounts(req.orgId, data);
      data.unallocated_credit = await findUnallocatedCredit(req.orgId, data);
      // SECTION 2 (feature expansion) — behavioral fingerprint. One
      // server-formatted sentence rather than the frontend re-deriving the
      // same three conditional clauses a second time — computed here,
      // behind the same financial.view gate as everything else nulled
      // below for Documentation, since a payment-day/promise-reliability
      // pattern is exactly the kind of financial-behavior signal that
      // boundary already exists to keep from them.
      data.behavioral_fingerprint_summary = behavioralFingerprint.describeFingerprint(data);
    } else {
      // Documentation: "Reservations (read only — status only)". Every
      // amount is stripped rather than the nested plan/schedule being
      // omitted outright, so the screen still shows which unit and which
      // installment is due WHEN without saying how much it is due for.
      stripFinancials(data);
    }

    // An outright sale shows ONE status — Awaiting payment / Part paid / Paid / Past pay-by date
    // (outrightSaleService) — and, if it was priced below list, the discount record. Statuses are
    // visible to every role that can open this buyer; the naira figures only with financial.view.
    {
      const outrightRows = (data.re_reservations || []).filter(isOutright);
      if (outrightRows.length) {
        const withMoney = can(req, 'financial.view');
        const statuses = await outrightSale.statusesFor(req.orgId, outrightRows);
        const discounts = withMoney ? await outrightSale.discountsFor(req.orgId, outrightRows.map((r) => r.id)) : new Map();
        for (const r of outrightRows) {
          const status = statuses.get(r.id) || null;
          r.outright_status = status && !withMoney ? { ...status, amount_due: null, amount_paid: null, balance: null } : status;
          r.outright_discount = discounts.get(r.id) || null;
        }
      }
    }

    // Beside "Revoke links", for those who may revoke. A count that cannot be read never
    // stops the buyer from opening; the screen then shows no number.
    if (can(req, 'customers.portalAccess')) {
      data.active_portal_links = await countActiveLinks(req.orgId, data.id).catch((e) => {
        console.warn('[portal] active link count failed:', e.message);
        return null;
      });
    }

    // Contracted, paid, outstanding and overdue for this buyer, from the same arithmetic as
    // every other page (superseded plans are never added twice).
    {
      const figures = finance.summarize(await finance.loadCustomerBook(req.orgId, data.id), { customerId: data.id });
      data.figures = can(req, 'financial.view') ? figures : finance.redactSummary(figures);
    }

    // "Needs review" badges on the installments, for whoever can read payments
    // at all (payments.read). The flag text names a currency, never a figure,
    // but the gate is the same one the Payments screen uses: Documentation,
    // which has no payments.read, gets no payment annotations whatsoever.
    if (can(req, 'payments.read')) await attachReviewFlags(req.orgId, data);

    // Payment Stress: the category, why, and the counts behind it. The stored
    // credit score is not sent (see the list above).
    delete data.credit_score;
    if (can(req, 'paymentStress.read')) await attachStressToDetail(req.orgId, data);

    // FEATURE — hardship request count on the buyer drawer, owner/director
    // only (the same tier that reviews these requests — permissions.js's
    // hardship.review — since a count with no way to act on it is just a
    // number nobody else on the team needs).
    if (can(req, 'hardship.review')) {
      const { data: hardshipRows } = await supabaseAdmin
        .from('re_hardship_requests')
        .select('status')
        .eq('organization_id', req.orgId)
        .eq('customer_id', data.id);
      const rows = hardshipRows || [];
      data.hardship_requests = {
        total: rows.length,
        pending: rows.filter((r) => r.status === 'pending').length,
        approved: rows.filter((r) => r.status === 'approved').length,
      };
    }

    // FEATURE — unread message badge on the buyer drawer, for whoever can
    // read this thread at all (messages.read — same tier that can open it).
    if (can(req, 'messages.read')) {
      data.unread_messages = await messages.unreadCountForCustomer(req.orgId, data.id, 'buyer');
    }

    // Decision Ledger — wrapped internally so a failure here can never turn
    // this read into a 500 (see the helper's own header above); awaited
    // rather than fire-and-forget for the same reason this route already
    // awaits its other side effects, and it's a no-op query on every
    // request after the first one each Lagos day.
    await maybeRecordBriefOrderDecision(req, data.id);

    res.json(data);
  } catch (e) { next(e); }
});

// Decision Ledger — buyer drawer's "Decision History" section. Same
// financial.view gate stripFinancials()/the rest of this route already use:
// amount_recovered is a naira figure, and Documentation never sees one.
router.get('/:id/decisions', requirePermission('customers.read'), async (req, res, next) => {
  try {
    const customer = await findOwnCustomer(req);
    if (!customer) return res.status(404).json({ error: 'Customer not found' });

    const rows = await decisionLedger.getForCustomer(req.orgId, customer.id);
    res.json(can(req, 'financial.view')
      ? rows
      : rows.map((r) => ({ ...r, amount_recovered: null })));
  } catch (e) { next(e); }
});

// Documentation sees a buyer's reservation shape (which unit, which
// installment, its status and date) without a single naira figure — see
// permissions.js's financial.view. Mutates in place; called only on the
// single-customer response, never the list (re_customers itself carries no
// amount of its own).
// ── Payment Stress ──────────────────────────────────────────────────────────
// What a LIST row carries: the category and the overdue fact that travels with
// EVERY category (days since the oldest unpaid past-due installment, and how many
// are unpaid — counts and days, never an amount). Never the evidence. Never
// throws: a failure here must not blank the buyers screen.
const slimStress = (entry) => (entry ? {
  category: entry.category, label: entry.label, as_of: entry.as_of,
  days_overdue: entry.days_overdue || 0, missed_installments: entry.missed_installments || 0,
} : null);

async function attachStressToList(orgId, rows) {
  try {
    const found = await paymentStress.getForCustomers(orgId, (rows || []).map((r) => r.id));
    for (const row of rows || []) row.payment_stress = slimStress(found.get(row.id));
  } catch (err) {
    console.warn('[payment-stress] could not attach categories to the buyer list:', err.message);
    for (const row of rows || []) row.payment_stress = null;
  }
}

// The drawer: the same category with its trend and the counts behind it in words.
// It carries no other rating: the credit score and the default-risk score are not
// inputs to the category (paymentStressService's header), and showing them under it
// put a second, differently-scaled judgment of the same buyer on the same screen.
async function attachStressToDetail(orgId, customer) {
  try {
    const found = await paymentStress.getForCustomers(orgId, [customer.id], { withTrend: true });
    const entry = found.get(customer.id);
    if (!entry) { customer.payment_stress = null; return; }
    const evidence = entry.evidence || {};
    customer.payment_stress = {
      ...slimStress(entry),
      points: entry.points,
      trend: entry.trend,
      previous: entry.previous,
      reasons: paymentStress.describeEvidence(evidence),
      signals: evidence.signals || {},
      timed_installments: evidence.timed_installments ?? null,
      untimed_installments: evidence.untimed_installments ?? null,
      restructured_on: evidence.restructured_on || null,
      // A sentence about when and how this buyer tends to pay (not a rating).
      pattern: customer.behavioral_fingerprint_summary || null,
    };
  } catch (err) {
    console.warn('[payment-stress] could not attach the category to the buyer:', err.message);
    customer.payment_stress = null;
  }
}

function stripFinancials(customer) {
  // SECTION 3 — same boundary as every amount on this object.
  customer.credit_score = null;
  // SECTION 2 (feature expansion) — behavioral fingerprint. Same boundary:
  // a payment-day pattern and a promise-reliability percentage are
  // financial-behavior signals, not amounts, but the same reasoning
  // credit_score is stripped for applies to them. preferred_contact_channel
  // is left alone — which channel reaches a buyer fastest is operational,
  // not financial.
  customer.preferred_payment_day_of_month = null;
  customer.avg_days_to_pay_after_reminder = null;
  customer.promise_reliability_score = null;
  customer.typical_payment_amount_pattern = null;
  customer.behavioral_fingerprint_summary = null;
  for (const reservation of customer.re_reservations || []) {
    if (reservation.re_units) reservation.re_units.list_price = null;
    const plans = Array.isArray(reservation.re_installment_plans)
      ? reservation.re_installment_plans
      : [reservation.re_installment_plans].filter(Boolean);
    for (const plan of plans) {
      plan.total_amount = null;
      // FEATURE — plan history tab surfaces these two alongside total_amount;
      // same boundary, same reasoning: a naira figure, stripped rather than
      // the plan itself omitted, so status/dates still show.
      plan.original_total_amount = null;
      plan.carried_amount_paid = null;
      for (const row of plan.re_installment_schedule || []) row.amount_due = null;
    }
  }
}

// A payment that overpaid its installment leaves a real credit. This reads
// it from the database rather than the per-device reminder the UI used to
// keep in localStorage, so any staff member on any device sees the same
// unresolved credit — not just whoever's browser recorded the payment.
// Sets amount_paid and amount_outstanding on every installment nested in a
// customer's reservations (mutates in place). Same rule as GET
// /payments/schedule: non-voided payments only, summed in kobo so a part
// payment never comes back as 499999.99999999994. Chunked like that route,
// so a long restructured history cannot overflow one request's id list.
async function attachInstallmentPaidAmounts(orgId, customer) {
  const rows = [];
  for (const reservation of customer.re_reservations || []) {
    for (const plan of reservation.re_installment_plans || []) {
      for (const row of plan.re_installment_schedule || []) rows.push(row);
    }
  }
  if (!rows.length) return;

  const paidKobo = new Map();
  const ids = rows.map((r) => r.id);
  for (let i = 0; i < ids.length; i += 100) {
    const { data: payments, error } = await supabaseAdmin
      .from('re_payments')
      .select('schedule_id, amount')
      .eq('organization_id', orgId)
      .in('schedule_id', ids.slice(i, i + 100))
      .is('voided_at', null);
    if (error) throw error;
    for (const p of payments || []) {
      paidKobo.set(p.schedule_id, (paidKobo.get(p.schedule_id) || 0) + toKobo(p.amount || 0));
    }
  }

  for (const row of rows) {
    const paid = paidKobo.get(row.id) || 0;
    row.amount_paid = toNaira(paid);
    row.amount_outstanding = toNaira(Math.max(0, toKobo(row.amount_due || 0) - paid));
  }
}

// Sets flagged_payments ([{ id, reason, reviewed_at }]) on every installment
// nested in a customer's reservations (mutates in place). loadReviewFlags never
// throws and tolerates a database that has not run migrations 104/105, so the
// buyer drawer can never fail on a badge.
async function attachReviewFlags(orgId, customer) {
  const rows = [];
  for (const reservation of customer.re_reservations || []) {
    const plans = Array.isArray(reservation.re_installment_plans)
      ? reservation.re_installment_plans
      : [reservation.re_installment_plans].filter(Boolean);
    for (const plan of plans) {
      for (const row of plan.re_installment_schedule || []) rows.push(row);
    }
  }
  const flags = await loadReviewFlags(orgId, rows.map((r) => r.id));
  for (const row of rows) row.flagged_payments = flags.get(row.id) || [];
}

async function findUnallocatedCredit(orgId, customer) {
  const scheduleIds = [];
  for (const reservation of customer.re_reservations || []) {
    const plans = Array.isArray(reservation.re_installment_plans)
      ? reservation.re_installment_plans
      : [reservation.re_installment_plans].filter(Boolean);
    for (const plan of plans) {
      for (const row of plan.re_installment_schedule || []) scheduleIds.push(row.id);
    }
  }
  if (!scheduleIds.length) return null;

  const { data: overpaid } = await supabaseAdmin
    .from('re_payments')
    .select('id, overpayment, paid_at')
    .eq('organization_id', orgId)
    .in('schedule_id', scheduleIds)
    .gt('overpayment', 0)
    .is('voided_at', null)
    .order('paid_at', { ascending: false });
  if (!overpaid?.length) return null;

  // Excludes credit already moved elsewhere — a payment can only be the
  // source of one LIVE reallocation (migrations/007's unique index applies
  // to non-voided rows in practice, since a voided reallocation frees the
  // credit again), so this is exactly the "has this one been spent yet" check.
  const { data: spent } = await supabaseAdmin
    .from('re_payments')
    .select('reallocated_from_payment_id')
    .eq('organization_id', orgId)
    .in('reallocated_from_payment_id', overpaid.map((p) => p.id))
    .is('voided_at', null);
  const spentIds = new Set((spent || []).map((s) => s.reallocated_from_payment_id));
  // A restructure carries the whole payment into the new plan, credit included.
  const carriedIds = await creditUsedByRestructure(orgId, overpaid.map((p) => p.id));

  const live = overpaid.find((p) => !spentIds.has(p.id) && !carriedIds.has(p.id));
  if (!live) return null;

  return { payment_id: live.id, amount: Number(live.overpayment) };
}

// MW-1 — the CSV import wizard's buyers import. Body: { rows: [{ full_name,
// phone, email }] }, already column-mapped by the wizard. Every row is
// validated again here (simpleImportService); invalid ones and duplicates
// (same phone as an existing buyer, or an earlier row) are skipped with a
// reason. The valid rows go in as ONE insert — a single statement, so one
// transaction: all of them land or none do. Like routes/imports.js, this
// never calls paymentEvents or messages anyone.
const importLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.userId || req.ip,
  message: { error: 'Too many imports. Wait a few minutes and try again.' },
});

router.post('/import', importLimiter, requirePermission('imports.write'), requireFeature('importWizard'), async (req, res, next) => {
  try {
    const rows = req.body?.rows;
    if (!Array.isArray(rows) || !rows.length) return res.status(400).json({ error: 'rows must be a non-empty array' });
    if (rows.length > simpleImport.MAX_ROWS) {
      return res.status(400).json({ error: `Too many rows (${rows.length}). Split the file into batches of ${simpleImport.MAX_ROWS}.` });
    }

    const existing = await simpleImport.fetchAllPages((from, to) => supabaseAdmin
      .from('re_customers').select('id, phone').eq('organization_id', req.orgId).not('phone', 'is', null)
      .order('id').range(from, to));
    const existingPhones = new Set(existing.map((c) => simpleImport.normalizePhone(c.phone)).filter(Boolean));

    const { valid, errors } = simpleImport.validateRows('customers', rows, existingPhones);
    // Plans: if these rows would take the workspace past its buyer limit, NOTHING is imported
    // — not the first 50 that would have fit. The wizard's preview says so before this point;
    // this is the enforcement (a client can skip the preview).
    const room = valid.length
      ? await entitlements.checkAdd(req.orgId, 'buyers', { adding: valid.length, batch: true })
      : { allowed: true };

    // dry_run: what the import WOULD do, writing nothing. Only the server knows which rows are
    // buyers already here (they are skipped, so they take no room) — a preview that counted
    // every valid row refused files that fit.
    if (req.body?.dry_run) {
      return res.json({
        dry_run: true,
        would_import: valid.length,
        skipped: errors.length,
        errors,
        plan_limit: room.allowed
          ? { allowed: true }
          : { allowed: false, reason: room.reason, plan_label: entitlements.planLabel(room.plan), used: room.used, max: room.max, room: room.room ?? 0, message: room.message },
      });
    }
    if (!room.allowed) return res.status(403).json(entitlements.denialBody(room));
    let imported = 0;
    if (valid.length) {
      const rows = valid.map((v) => ({
        organization_id: req.orgId,
        full_name: v.full_name,
        phone: v.phone,
        email: v.email,
        created_by_user_id: req.userId,
      }));
      // Audit C1-L4: counted and written under one lock (migrations/131), all or nothing, so a
      // second import or a buyer added at the same moment cannot take the batch past the limit.
      const { data, error } = await entitlements.writeWithinLimit(req.orgId, 'buyers', {
        rows, batch: true, verdict: room,
        fallback: () => supabaseAdmin.from('re_customers').insert(rows).select('id'),
      });
      if (error) throw error;
      imported = data.length;
    }

    if (imported) {
      audit(req, {
        action: 'import.customers',
        entityType: 're_customers',
        entityId: null,
        summary: `Imported ${imported} buyers (${errors.length} skipped)`,
        metadata: { imported, skipped: errors.length, wizard: true },
      });
      featureUsage.track(req.orgId, 'import_used');
    }
    res.status(imported ? 201 : 200).json({ imported, skipped: errors.length, errors });
  } catch (e) { next(e); }
});

router.post('/', requirePermission('customers.create'), requireRoom('buyers'), async (req, res, next) => {
  try {
    const { full_name, email, phone, source, referral_code: referralCode } = req.body || {};
    if (!full_name) return res.status(400).json({ error: 'full_name is required' });

    const row = {
      organization_id: req.orgId,
      full_name,
      email: email || null,
      phone: phone || null,
      source: source || null,
      // Who added this buyer — the fact "a Sales Executive sees only their
      // own buyers" is built on (migrations/016). Recorded for every role,
      // not only sales_rep: it is provenance either way, and an owner or
      // director who adds a buyer today should not read as "nobody" if a
      // rep is added to the workspace tomorrow.
      created_by_user_id: req.userId,
    };
    // referral_code itself is left to the column's own DB default
    // (migrations/024) — same convention as never setting `id` by hand.
    // requireRoom answers the usual refusal early; the write itself is counted and
    // made under one lock (audit C1-L4, migrations/131), so two adds at the limit
    // cannot both get in.
    const written = await entitlements.writeWithinLimit(req.orgId, 'buyers', {
      rows: [row],
      fallback: async () => {
        const r = await supabaseAdmin.from('re_customers').insert(row).select();
        return { data: r.data, error: r.error };
      },
    });
    if (written.error) throw written.error;
    const data = written.data[0];

    // SECTION 5 — links referred_by_customer_id and opens the
    // re_customer_referrals workflow row. Never blocks buyer creation on a
    // bad or unused code — see referralService.linkReferral's own comment.
    let referral = null;
    if (referralCode) {
      referral = await referrals.linkReferral(req.orgId, data, referralCode);
    }

    audit(req, {
      action: 'customer.created',
      entityType: 're_customers',
      entityId: data.id,
      summary: `Buyer added: ${data.full_name}`
        + (referral ? ' — referred by an existing buyer' : ''),
      metadata: { source: data.source || null, referred_by_customer_id: referral?.referring_customer_id || null },
    });

    res.status(201).json(referral ? { ...data, referred_by_customer_id: referral.referring_customer_id } : data);
  } catch (e) { next(e); }
});

router.patch('/:id', requirePermission('customers.update'), async (req, res, next) => {
  try {
    const { full_name, email, phone, source, whatsapp_opt_out } = req.body || {};
    const updates = {};
    // The same cleaning as a typed form needs: trimmed, and an emptied box means "none".
    const clean = (value) => String(value ?? '').trim() || null;
    if (full_name !== undefined) {
      if (!clean(full_name)) return res.status(400).json({ error: 'A name is required.' });
      updates.full_name = clean(full_name);
    }
    if (email !== undefined) {
      updates.email = clean(email);
      if (updates.email && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(updates.email)) {
        return res.status(400).json({ error: 'That email address is not valid.' });
      }
    }
    if (phone !== undefined) updates.phone = clean(phone);
    if (source !== undefined) updates.source = clean(source);
    // AUDIT FIX (NF2) — narrower than customers.update (SELLERS, includes a
    // sales_rep): a consent setting affecting every automated send is a
    // director-level decision, checked inline rather than route-gated since
    // it depends on which field is actually present in this same PATCH.
    if (whatsapp_opt_out !== undefined) {
      if (!assertPermission(req, res, 'customers.whatsappOptOut')) return;
      updates.whatsapp_opt_out = Boolean(whatsapp_opt_out);
    }
    if (!Object.keys(updates).length) {
      return res.status(400).json({ error: 'No updatable fields provided' });
    }

    let query = supabaseAdmin
      .from('re_customers')
      .update(updates)
      .eq('id', req.params.id)
      .eq('organization_id', req.orgId)
      // orgContext's soft-delete filter only wraps .select() — an
      // update-then-select chain like this one is unfiltered by default, so
      // without this a PATCH could match and return a soft-deleted buyer's
      // full PII, which is invisible everywhere else in the product.
      .is('deleted_at', null);

    // A Sales Executive can only edit their own buyers — enforced as part of
    // the update's own WHERE clause, so someone else's row simply doesn't
    // match rather than needing a separate read-then-check.
    if (isOwnRecordsOnly(req.orgRole)) query = query.eq('created_by_user_id', req.userId);

    // A buyer whose data is being erased keeps only what the financial record
    // needs; writing details back onto them would undo that.
    const { data: before, error: beforeError } = await supabaseAdmin
      .from('re_customers').select('*')
      .eq('id', req.params.id).eq('organization_id', req.orgId)
      .maybeSingle();
    if (beforeError) throw beforeError;
    if (before && (before.erasure_partial_at || before.anonymised_at) && Object.keys(updates).some((k) => k !== 'whatsapp_opt_out')) {
      return res.status(409).json({ error: 'This buyer\'s data has been erased. Their details cannot be edited.' });
    }

    const { data, error } = await query.select().maybeSingle();
    if (error) throw error;
    if (!data) return res.status(404).json({ error: 'Customer not found' });

    // Who changed which of a buyer's details, and when — field NAMES only.
    // Never the old or the new value, and no name in the summary: the audit log
    // keeps every entry permanently (NDPR — CLAUDE.md), so a phone number or an
    // email written here could never be taken back out of it.
    const changed = Object.keys(updates);
    audit(req, {
      action: 'customer.updated',
      entityType: 're_customers',
      entityId: data.id,
      summary: `Buyer #${String(data.id).slice(0, 8)} updated: ${changed.join(', ')}`,
      metadata: { fields: changed },
    });

    res.json(data);
  } catch (e) { next(e); }
});

// SECTION 7 — blacklist. Owner only (permissions.js's customers.blacklist).
// Blacklisting an already-blacklisted buyer (or unblacklisting one who
// isn't) is a no-op 200, not a 409 — the caller asked for a STATE, not a
// transition, and a double-click on the button must not error.
router.post('/:id/blacklist', requirePermission('customers.blacklist'), async (req, res, next) => {
  try {
    const reason = String(req.body?.reason || '').trim();
    if (!reason) return res.status(400).json({ error: 'A reason is required to blacklist a buyer.' });

    // AUDIT FIX (F13) — read before the write so a repeat call (two owners,
    // a retry) can tell "this call actually changed something" from "this
    // buyer was already blacklisted" — the update below stays a no-op 200
    // either way, but only a REAL transition gets a new reversible audit
    // entry. Without this, two calls produced two reversible entries for
    // one underlying state; undoing the first correctly un-blacklists the
    // buyer, and undoing the second then matches zero rows but still gets
    // marked "reversed" — a misleading double "Undone" trail for a buyer
    // who was only ever blacklisted once.
    const { data: existing } = await supabaseAdmin
      .from('re_customers').select('blacklisted')
      .eq('id', req.params.id).eq('organization_id', req.orgId).maybeSingle();

    const { data, error } = await supabaseAdmin
      .from('re_customers')
      .update({
        blacklisted: true,
        blacklist_reason: reason,
        blacklisted_at: new Date().toISOString(),
        blacklisted_by: req.userId,
      })
      .eq('id', req.params.id)
      .eq('organization_id', req.orgId)
      .select('id, full_name, blacklisted, blacklist_reason, blacklisted_at')
      .maybeSingle();
    if (error) throw error;
    if (!data) return res.status(404).json({ error: 'Customer not found' });

    audit(req, {
      action: 'customer.blacklisted',
      entityType: 're_customers',
      entityId: data.id,
      summary: `${data.full_name || 'Buyer'} blacklisted — ${reason}`,
      metadata: { reason },
      // FEATURE — system log with undo.
      reversible: !existing?.blacklisted,
    });

    res.json(data);
  } catch (e) { next(e); }
});

router.post('/:id/unblacklist', requirePermission('customers.blacklist'), async (req, res, next) => {
  try {
    const { data, error } = await supabaseAdmin
      .from('re_customers')
      .update({ blacklisted: false, blacklist_reason: null, blacklisted_at: null, blacklisted_by: null })
      .eq('id', req.params.id)
      .eq('organization_id', req.orgId)
      .select('id, full_name, blacklisted')
      .maybeSingle();
    if (error) throw error;
    if (!data) return res.status(404).json({ error: 'Customer not found' });

    audit(req, {
      action: 'customer.unblacklisted',
      entityType: 're_customers',
      entityId: data.id,
      summary: `${data.full_name || 'Buyer'} unblacklisted`,
    });

    res.json(data);
  } catch (e) { next(e); }
});

// SECTION 3 — credit score breakdown. Gated the same way a naira figure
// on this screen always is: customers.read opens the door, financial.view
// decides whether what comes back has real numbers in it. A score is a
// judgment built FROM payment behaviour, so Documentation — who "must
// never see what a buyer paid" — gets the same 403 here it would get from
// any other financial content on this buyer.
router.get('/:id/credit-score', requirePermission('customers.read'), async (req, res, next) => {
  try {
    if (!can(req, 'financial.view')) {
      return res.status(403).json({ success: false, error: 'This role cannot view financial standing.' });
    }

    let query = supabaseAdmin
      .from('re_customers')
      .select('id, full_name, created_by_user_id')
      .eq('id', req.params.id)
      .eq('organization_id', req.orgId);
    if (isOwnRecordsOnly(req.orgRole)) query = query.eq('created_by_user_id', req.userId);

    const { data: customer, error } = await query.maybeSingle();
    if (error) throw error;
    if (!customer) return res.status(404).json({ error: 'Customer not found' });

    const { score, breakdown } = await creditScore.computeBreakdown(req.orgId, customer.id);
    res.json({ customer_id: customer.id, score, tier: creditScore.tier(score), breakdown });
  } catch (e) { next(e); }
});

// ── Activity log ─────────────────────────────────────────────────────────
// Free-text call/visit/WhatsApp/email notes against a buyer — see
// migrations/029. Read follows the SAME visibility as the buyer record
// itself: a Sales Executive who cannot open this buyer at all (the 404 above)
// cannot see their activity notes either, and one who can see the buyer sees
// every note logged on it, not just their own.
const ACTIVITY_TYPES = ['call', 'visit', 'whatsapp', 'email', 'note', 'site_visit'];
const ACTIVITY_OUTCOMES = ['interested', 'not_interested', 'promised_payment', 'no_answer', 'follow_up_needed'];

// Shared by GET/POST/DELETE below: confirms the buyer exists in this org and,
// for a Sales Executive, that it is one of THEIR OWN buyers — the identical
// ownership check GET /:id already applies, so a rep gets the same 404 a
// stranger would rather than a 403 that confirms the buyer exists.
async function findOwnCustomer(req) {
  let query = supabaseAdmin
    .from('re_customers')
    .select('id, full_name, phone, email, created_by_user_id')
    .eq('id', req.params.id)
    .eq('organization_id', req.orgId);
  if (isOwnRecordsOnly(req.orgRole)) query = query.eq('created_by_user_id', req.userId);
  const { data } = await query.maybeSingle();
  return data;
}

// A buyer or prospect who asked by phone or in person to have their data erased. Staff
// open the same request the portal opens; only the owner decides and carries it out
// (routes/erasure.js, 'erasure.review'). A Sales Executive can ask for their own buyers
// only, the same boundary every other route here applies.
router.post('/:id/erasure-request', requirePermission('erasure.request'), async (req, res, next) => {
  try {
    const found = await findOwnCustomer(req);
    if (!found) return res.status(404).json({ error: 'Customer not found' });
    const { data: customer, error } = await supabaseAdmin.from('re_customers')
      .select('id, anonymised_at, erasure_partial_at').eq('id', found.id).eq('organization_id', req.orgId).maybeSingle();
    if (error) throw error;
    if (!customer) return res.status(404).json({ error: 'Customer not found' });
    res.status(201).json(await erasure.requestErasureByStaff(req, customer));
  } catch (e) { next(e); }
});

router.get('/:id/activities', requirePermission('customers.read'), async (req, res, next) => {
  try {
    const customer = await findOwnCustomer(req);
    if (!customer) return res.status(404).json({ error: 'Customer not found' });

    const { data, error } = await supabaseAdmin
      .from('re_activities')
      .select('id, activity_type, notes, outcome, created_at, logged_by_user_id, users(full_name, email)')
      .eq('organization_id', req.orgId)
      .eq('customer_id', customer.id)
      .is('deleted_at', null)
      .order('created_at', { ascending: false });
    if (error) throw error;

    res.json(data);
  } catch (e) { next(e); }
});

router.post('/:id/activities', requirePermission('activities.write'), async (req, res, next) => {
  try {
    const customer = await findOwnCustomer(req);
    if (!customer) return res.status(404).json({ error: 'Customer not found' });

    const { activity_type, notes, outcome } = req.body || {};
    if (!ACTIVITY_TYPES.includes(activity_type)) {
      return res.status(400).json({ error: `activity_type must be one of: ${ACTIVITY_TYPES.join(', ')}` });
    }
    if (!String(notes || '').trim()) {
      return res.status(400).json({ error: 'notes is required' });
    }
    if (outcome !== undefined && outcome !== null && !ACTIVITY_OUTCOMES.includes(outcome)) {
      return res.status(400).json({ error: `outcome must be one of: ${ACTIVITY_OUTCOMES.join(', ')}` });
    }

    const { data, error } = await supabaseAdmin
      .from('re_activities')
      .insert({
        organization_id: req.orgId,
        customer_id: customer.id,
        logged_by_user_id: req.userId,
        activity_type,
        notes: String(notes).trim(),
        outcome: outcome || null,
      })
      .select('id, activity_type, notes, outcome, created_at, logged_by_user_id, users(full_name, email)')
      .single();
    if (error) throw error;

    audit(req, {
      action: 'activity.logged',
      entityType: 're_activities',
      entityId: data.id,
      summary: `${activity_type} logged for customer`,
      metadata: { customer_id: customer.id, activity_type, outcome: outcome || null },
    });

    // FEATURE — dynamic reminder timing. An activity's outcome is one of
    // contactTimingService's two signals (the other is a payment) —
    // awaited the same way paymentEvents.js awaits creditScore.recompute
    // and defaultRisk.recompute: the function itself never throws, so
    // awaiting it costs nothing and keeps this consistent with every other
    // derived-figure recompute in the product.
    await contactTiming.recompute(req.orgId, customer.id);

    // SECTION 1 (feature expansion) — outcome database. Only 'call' maps
    // onto the fixed action_type enum unambiguously — 'visit'/'site_visit'/
    // 'note' have no clean equivalent there, and 'whatsapp'/'email' logged
    // here are a REP'S OWN note that they messaged the buyer some other
    // way, not this product's own automated send, so they are left out
    // rather than conflated with the tracked whatsapp_sent/email_sent
    // channels dealManager and campaignService write.
    if (activity_type === 'call') {
      await outcomes.recordAction(req.orgId, {
        customerId: customer.id, actionType: 'call_logged', channel: 'call',
      });
    }

    res.status(201).json(data);
  } catch (e) { next(e); }
});

router.delete('/:id/activities/:activityId', requirePermission('activities.write'), async (req, res, next) => {
  try {
    const customer = await findOwnCustomer(req);
    if (!customer) return res.status(404).json({ error: 'Customer not found' });

    let query = supabaseAdmin
      .from('re_activities')
      .select('id, logged_by_user_id')
      .eq('id', req.params.activityId)
      .eq('organization_id', req.orgId)
      .eq('customer_id', customer.id)
      .is('deleted_at', null);
    const { data: activity } = await query.maybeSingle();
    if (!activity) return res.status(404).json({ error: 'Activity not found' });

    // A Sales Executive may tidy up their OWN notes on their OWN buyer, but
    // not a collections officer's or a colleague's — the same "own it, not
    // just see it" boundary the removal reassignment above draws around who
    // may act, versus who may merely look.
    if (isOwnRecordsOnly(req.orgRole) && activity.logged_by_user_id !== req.userId) {
      return res.status(404).json({ error: 'Activity not found' });
    }

    const { error } = await supabaseAdmin
      .from('re_activities')
      .update({ deleted_at: new Date().toISOString() })
      .eq('id', activity.id)
      .eq('organization_id', req.orgId);
    if (error) throw error;

    audit(req, {
      action: 'activity.deleted',
      entityType: 're_activities',
      entityId: activity.id,
      summary: 'Activity note deleted',
      metadata: { customer_id: customer.id },
    });

    // AUDIT FIX (NF13) — the sibling create route above recomputes this;
    // deleting a wrongly-logged activity that fed the optimal_contact_hour
    // mode calculation left the buyer's contact-timing hint stale on the
    // now-deleted entry until the next unrelated payment/activity trigger.
    await contactTiming.recompute(req.orgId, customer.id);

    res.json({ deleted: true });
  } catch (e) { next(e); }
});

// ── Message thread ─────────────────────────────────────────────────────
// Reading marks the OTHER party's messages read — a staff member opening
// this thread has, by definition, just read whatever the buyer sent.
router.get('/:id/messages', requirePermission('messages.read'), async (req, res, next) => {
  try {
    const customer = await findOwnCustomer(req);
    if (!customer) return res.status(404).json({ error: 'Customer not found' });

    const data = await messages.listForCustomer(req.orgId, customer.id);
    await messages.markRead(req.orgId, customer.id, 'staff');
    res.json(data);
  } catch (e) { next(e); }
});

router.post('/:id/messages', requirePermission('messages.write'), async (req, res, next) => {
  try {
    const customer = await findOwnCustomer(req);
    if (!customer) return res.status(404).json({ error: 'Customer not found' });

    const data = await messages.sendFromStaff(req, customer, req.body?.message);
    res.status(201).json(data);
  } catch (e) { next(e); }
});

// ── Buyer portal ───────────────────────────────────────────────────────────
// Issues a signed link the developer sends by WhatsApp. It answers "how much
// have I paid", "when is the next one" and "can I have my allocation letter"
// without anyone picking up a phone — see src/services/portalService.js for
// why it is a link rather than an account.
router.post('/:id/portal-link', requirePermission('customers.portalAccess'), async (req, res, next) => {
  try {
    let query = supabaseAdmin
      .from('re_customers')
      .select('id, organization_id, full_name, email, phone, portal_token_version, created_by_user_id')
      .eq('id', req.params.id)
      .eq('organization_id', req.orgId);
    if (isOwnRecordsOnly(req.orgRole)) query = query.eq('created_by_user_id', req.userId);

    const { data: customer, error } = await query.maybeSingle();
    if (error) throw error;
    if (!customer) return res.status(404).json({ error: 'Customer not found' });

    const token = issuePortalToken(customer);
    const url = portalUrl(token);

    let emailed = 'skipped';
    if (req.body?.send_email && customer.email) {
      const { data: settings } = await supabaseAdmin
        .from('re_org_settings').select('company_name, reply_to_email')
        .eq('organization_id', req.orgId).maybeSingle();
      const result = await sendPortalLinkEmail(req.orgId, customer, url, settings);
      emailed = result.status;
    }

    audit(req, {
      action: 'portal.link_issued',
      entityType: 're_customers',
      entityId: customer.id,
      summary: `Portal link issued for ${customer.full_name}`,
      metadata: { emailed },
    });

    res.json({ url, token, emailed, expires_in_days: require('../config/env').portal.tokenTtlDays });
  } catch (e) { next(e); }
});

// SECTION 4 — bulk send. Owner + sales director only (permissions.js's
// customers.bulkPortalLink) — narrower than the single-buyer send above
// (customers.portalAccess, which a rep or collections officer also has):
// emailing dozens of buyers in one click is a different, more consequential
// decision than handing one buyer their own link, the same reasoning
// audit.export sits narrower than audit.read.
router.post('/bulk-portal-link', requirePermission('customers.bulkPortalLink'), async (req, res, next) => {
  try {
    const customerIds = Array.isArray(req.body?.customer_ids) ? req.body.customer_ids : [];
    if (!customerIds.length) return res.status(400).json({ error: 'customer_ids is required.' });

    const { data: customers, error } = await supabaseAdmin
      .from('re_customers')
      .select('id, organization_id, full_name, email, portal_token_version')
      .eq('organization_id', req.orgId)
      .in('id', customerIds);
    if (error) throw error;

    const { data: settings } = await supabaseAdmin
      .from('re_org_settings').select('company_name, reply_to_email')
      .eq('organization_id', req.orgId).maybeSingle();

    // AUDIT FIX (P7) — an email send per buyer, run one at a time; a large
    // selection waited on this serially. mapWithConcurrency(4) matches
    // every other correctly-implemented sweep in this codebase.
    let sent = 0;
    let skippedNoEmail = 0;
    await mapWithConcurrency(customers || [], 4, async (customer) => {
      if (!customer.email) { skippedNoEmail += 1; return; }

      const token = issuePortalToken(customer);
      const url = portalUrl(token);
      const result = await sendPortalLinkEmail(req.orgId, customer, url, settings);
      if (result.status === 'sent') sent += 1;

      audit(req, {
        action: 'portal.link_issued',
        entityType: 're_customers',
        entityId: customer.id,
        summary: `Portal link issued for ${customer.full_name} — bulk send`,
        metadata: { emailed: result.status },
      });
    });

    res.json({ sent, skipped_no_email: skippedNoEmail, total: (customers || []).length });
  } catch (e) { next(e); }
});

// The revoke button. Bumping the version invalidates every link ever issued to
// this buyer — which matters, because links get forwarded.
router.post('/:id/portal-revoke', requirePermission('customers.portalAccess'), async (req, res, next) => {
  try {
    let query = supabaseAdmin
      .from('re_customers').select('id, full_name, portal_token_version, created_by_user_id')
      .eq('id', req.params.id).eq('organization_id', req.orgId);
    if (isOwnRecordsOnly(req.orgRole)) query = query.eq('created_by_user_id', req.userId);

    const { data: customer } = await query.maybeSingle();
    if (!customer) return res.status(404).json({ error: 'Customer not found' });

    const linksRevoked = await countActiveLinks(req.orgId, customer.id).catch(() => null);

    const { data, error } = await supabaseAdmin
      .from('re_customers')
      .update({ portal_token_version: Number(customer.portal_token_version || 0) + 1 })
      .eq('id', req.params.id)
      .eq('organization_id', req.orgId)
      .select('id, portal_token_version')
      .single();
    if (error) throw error;

    audit(req, {
      action: 'portal.revoked',
      entityType: 're_customers',
      entityId: customer.id,
      summary: `Portal access revoked for ${customer.full_name}`,
      metadata: { links_revoked: linksRevoked },
    });

    res.json({ revoked: true, portal_token_version: data.portal_token_version, links_revoked: linksRevoked });
  } catch (e) { next(e); }
});

module.exports = router;
