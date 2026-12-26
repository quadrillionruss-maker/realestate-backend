// permissions.js — who may do what. One table, no database, no Express.
//
// THE WHOLE POINT OF THIS FILE IS THAT IT IS PURE. Every rule below is a
// plain array of role names, and `canAccess(role, action)` is a lookup. That
// makes the entire access model assertable offline — src/test/logic.test.js
// checks it directly, with no server, no HTTP harness and no Postgres — which
// is the only way a permission matrix ever actually gets tested in a project
// that deliberately has no test framework.
//
// Scattering `if (req.orgRole !== 'owner')` across twenty route files is the
// alternative, and the twenty-first is the one somebody forgets. Routes call
// requirePermission('payments.waive'); the fact that waiving is owner-only
// lives here and nowhere else.
//
// ── THE ROLES ──────────────────────────────────────────────────────────────
// These are the five jobs that exist in a Nigerian property developer's
// office, not a generic owner/admin/member ladder:
//
//   owner           Chairman / MD. Everything, including the things nobody
//                   else may ever do: waiving debt, deleting records,
//                   workspace settings, investor reports, paying commission.
//   sales_director  Head of Sales. The whole sales book — every buyer, every
//                   rep, every commission — but no money out and no settings.
//   sales_rep       Sales Executive. THEIR OWN buyers and reservations only.
//                   Sees payment status, cannot record payment.
//   collections     Collections / Accounts Officer. Every overdue buyer
//                   across every rep, records payments, logs promises.
//                   No commissions, no reports, no documents, no selling.
//   documentation   Documentation / Legal Officer. Generates and tracks
//                   letters and deeds. Sees no money at all.
//
//   branch_manager  Manager of ONE branch inside a group (migrations/021,
//                   097). Runs that branch day to day within what the owner
//                   allows: a fixed base set plus per-manager toggles from
//                   BRANCH_MANAGER_TOGGLES below. Never settings, provider
//                   keys, the group, or anything owner-only — see
//                   BRANCH_MANAGER_NEVER.
//
// A solo account has no team_members row; orgContext reads it as 'owner'.

// The five roles the matrix below is written in terms of. branch_manager is
// deliberately NOT one of them: it is resolved through its own base set and
// toggles (branchManagerActions), so adding it changed nothing any existing
// role may do.
const MATRIX_ROLES = ['owner', 'sales_director', 'sales_rep', 'collections', 'documentation'];
const ROLES = [...MATRIX_ROLES, 'branch_manager'];

// What a human calls each one. Used by the invite form, the team list and the
// workspace switcher, so the wording is written once.
const ROLE_LABELS = {
  owner: 'Chairman / MD',
  sales_director: 'Head of Sales',
  sales_rep: 'Sales Executive',
  collections: 'Collections Officer',
  documentation: 'Documentation Officer',
  branch_manager: 'Branch Manager',
};

// Roles that can be handed out through an invite. `owner` is absent
// deliberately: ownership moves through POST /settings/team/transfer-owner,
// which promotes one person and demotes the caller in the same request, and
// never through an email.
const INVITABLE_ROLES = ['sales_director', 'sales_rep', 'collections', 'documentation', 'branch_manager'];

const ALL = MATRIX_ROLES;
const OWNER = ['owner'];
const DIRECTORS = ['owner', 'sales_director'];
const MONEY_IN = ['owner', 'sales_director', 'collections'];
const PAPERWORK = ['owner', 'sales_director', 'documentation'];
const SELLERS = ['owner', 'sales_director', 'sales_rep'];

// ── Seniority, for role-CHANGE guards only ──────────────────────────────────
// A different question from the matrix above: not "what may this role do"
// but "is moving from role A to role B a step down". sales_rep, collections
// and documentation sit at the same rank deliberately — each is its own job
// with its own, non-overlapping slice of the matrix (a rep sells, collections
// chases money, documentation issues paperwork), so none of the three is
// "lower" than either of the others. Only owner→director and director→(any
// of the three) are ever a downgrade; moving between the three is lateral.
const ROLE_RANK = { owner: 3, sales_director: 2, branch_manager: 2, sales_rep: 1, collections: 1, documentation: 1 };

function isDowngrade(fromRole, toRole) {
  return ROLE_RANK[normalizeRole(toRole)] < ROLE_RANK[normalizeRole(fromRole)];
}

// What a downgrade actually costs, in words a person recognises rather than
// a wall of permission slugs like "reports.readAll". Built from the SAME
// group constants the matrix above is built from — OWNER, DIRECTORS,
// MONEY_IN, PAPERWORK, SELLERS — specifically so this can't quietly drift out
// of sync with what the matrix really grants: a role belongs to a group here
// exactly when it appears in that same array up above.
const ROLE_LOSS_GROUPS = [
  { roles: OWNER, label: "owner-only actions — waiving a buyer's debt, deleting records from the bin, workspace settings and provider keys, the investor report, and marking commission paid out" },
  { roles: DIRECTORS, label: 'director-level access — the whole sales book, restructuring plans and renewing tenancies, importing and exporting data, approving commissions, the daily brief, recording escrow holdings and releases, and managing the team' },
  { roles: MONEY_IN, label: 'recording payments, logging payment promises, and sending buyers their portal link' },
  { roles: PAPERWORK, label: 'generating, updating and downloading documents' },
  { roles: SELLERS, label: 'creating buyers and reservations' },
  { roles: ['branch_manager'], label: "running this branch — its team, and whatever the owner has switched on for its manager" },
];

// Every group fromRole belongs to that toRole does not — this is why it stays
// accurate for a director dropping to collections (keeps MONEY_IN, loses
// PAPERWORK and SELLERS) versus dropping to sales_rep (the opposite), rather
// than one generic "here is what a lower tier loses" sentence that would be
// wrong for two of the three operational roles.
function capabilitiesLostGoingFrom(fromRole, toRole) {
  const from = normalizeRole(fromRole);
  const to = normalizeRole(toRole);
  return ROLE_LOSS_GROUPS
    .filter((g) => g.roles.includes(from) && !g.roles.includes(to))
    .map((g) => g.label);
}

// ── The matrix ─────────────────────────────────────────────────────────────
// `owner` appears in every list. The role definition says "full access to
// everything", and relying on an implicit fallthrough would mean the one
// action somebody forgets to whitelist is the one the chairman cannot do.
const PERMISSIONS = {
  // ── Owner only ───────────────────────────────────────────────────────────
  // Money that stops being owed, records that leave the live set, the
  // workspace's own identity, the investor's view of the book, and the moment
  // commission becomes cash. A sales director approves a payout; only the
  // chairman pays it.
  'payments.waive': OWNER,
  'recycle.delete': OWNER,
  'settings.write': OWNER,
  // Audit C1-L15: requiring two-factor sign-in of everyone in the workspace. The owner's
  // call alone — it can lock people out of their work — and never a branch manager's.
  'security.require2fa': OWNER,
  // Audit C1-L15: one buyer's complete data (profile, reservations, payments, messages,
  // documents list, activities) as JSON or CSV, for an NDPA access request. Owner and
  // sales director: it is every naira figure and every word exchanged with that buyer,
  // so not Documentation (never a naira figure), not a Sales Executive, and not a branch
  // manager (no toggle grants it). Audited every time.
  'customers.exportData': DIRECTORS,
  // The buyer portal's brand (display name, logo, accent colour): the developer's face to
  // their buyers, set by the owner or a sales director. The "Powered by Archta" line is NOT
  // governed here at all — a workspace can read it and never write it (platform admin only).
  'brand.manage': DIRECTORS,
  'settings.transferOwner': OWNER,
  'reports.investor': OWNER,
  // FEATURE — a full CSV of every audit row this workspace has ever
  // produced (every actor, every action, every IP) is the single most
  // sensitive export this product offers. audit.read itself is
  // DIRECTORS-tier (a sales director may look at the log on screen), but
  // walking away with the whole thing as a file is a different, narrower
  // decision — the same owner-only tier as the investor report.
  'audit.export': OWNER,
  // SECTION 25 — a ZIP of every CSV this workspace has, every table, every
  // row, no per-record redaction. Same owner-only tier as audit.export just
  // above, for the same reason: the whole book leaving as a file is a wider
  // decision than any one screen a director already has access to.
  'settings.backup': OWNER,
  // SECTION 6 — a collections/default-risk forecast is strategic, same
  // owner-only tier as the investor report it sits beside on the Reports
  // screen.
  'reports.forecast': OWNER,
  // PROMPT 7 — Financial Reconciliation. Same owner-only tier as
  // reports.forecast just above: matching Archta's own ledger against what
  // Paystack (or an uploaded bank statement) actually settled is a
  // financial-integrity check on the business itself, not a director's own
  // book of deals.
  'reports.reconciliation': OWNER,
  // PROMPT 8 — Unified Approval/Workflow Engine. DIRECTORS can SEE the
  // pending queue (between owner and sales_director, one of them can decide
  // every request type it holds), but deciding a specific row re-checks the
  // real underlying permission for its request_type — approvalService.js's
  // own REQUEST_TYPE_PERMISSION map — so a sales_director cannot approve a
  // financing or bulk_waive request just because they can see the list.
  'approvals.view': DIRECTORS,
  // NDPR/NDPA erasure (migrations/100). Deciding a buyer's request to be
  // erased, previewing it and carrying it out are ONE owner-only permission:
  // the act is irreversible and removes records a director may be relying on,
  // and a branch manager reaches it through neither toggle nor base set
  // (BRANCH_MANAGER_NEVER takes every owner-only action automatically).
  // approvals.view still lets a director SEE that a request exists; the row
  // carries no buyer detail.
  'erasure.review': OWNER,
  // A buyer asks, from the portal, to change their own phone or email
  // (migrations/103). Anyone holding a portal link could otherwise redirect a
  // buyer's receipts and reminders, so the change waits for a person: the owner
  // or a sales director approves it in the approval queue. Never a branch
  // manager (listed in BRANCH_MANAGER_NEVER below): it rewrites a buyer's
  // contact record, and approvals.view is not theirs either.
  'contacts.review': DIRECTORS,
  // SECTION 1 (feature expansion) — outcome-database analytics (recovery
  // rates by action type, best day/channel to contact, promise reliability
  // by credit band). Same owner-only tier as reports.forecast just above:
  // a workspace-wide pattern derived from every rep's actions, not any one
  // director's own book.
  'analytics.outcomes': OWNER,
  // SECTION 5 (feature expansion) — the developer DNA profile and its peer
  // benchmark. Same owner-only tier — a workspace-wide operating
  // fingerprint compared against other workspaces, not any one director's
  // own book.
  'analytics.developerDna': OWNER,
  // Decision Ledger — override rate, outcome comparison, top override
  // patterns. Owner and Sales Director: the #/intelligence section that shows
  // it is a read of how the sales team treated Archta's recommendations,
  // which is exactly what the Head of Sales manages. (Owner-only until the
  // Intelligence screen surfaced it; the other two analytics reads above
  // stay owner-only.) A Branch Manager never gets it — it is workspace-wide.
  'analytics.decisionLedger': DIRECTORS,
  // How Archta Intelligence's answers were rated (GET /ai/feedback/summary,
  // the second #/intelligence section). Same tier as the ledger beside it:
  // workspace-wide, and it quotes the questions people asked.
  'ai.feedbackSummary': DIRECTORS,
  'commissions.markPaid': OWNER,
  // FEATURE — system log with undo. Reversing a recorded payment, a void,
  // a waived debt, a blacklist or a generated legal document is the same
  // weight as the actions themselves — several of which are already
  // owner-only (payments.waive, customers.blacklist) — so undo does not
  // hand a director a back door to reverse a decision only the owner
  // could make in the first place.
  'audit.undo': OWNER,
  // There is no delete-workspace route in this product, and there must not be
  // one built casually: CLAUDE.md's "nothing is ever deleted" is the whole
  // data-integrity story. The permission is reserved so that if such a route
  // is ever built it is owner-only from its first line.
  'workspace.delete': OWNER,
  // Creating a group and folding a workspace into/out of one — gated on
  // whichever workspace is currently selected in the browser (req.orgRole),
  // same as every other permission here. Group OWNERSHIP itself is a
  // separate, orthogonal fact checked in src/services/groupService.js by
  // parent_organizations.owner_id, not by this matrix — see routes/group.js.
  'group.manage': OWNER,
  // FEATURE — opening a legal case, and everything that follows from it
  // (a demand letter, the buyer being told they are in legal recovery), is
  // the same weight as waiving debt or deleting a record: owner-only, never
  // a director's call.
  'legal.manage': OWNER,
  // FEATURE — contractor/supplier outflows and the cash-flow forecast built
  // from them are construction-cost and financial-planning information,
  // the same owner-only tier as the investor report — "Contractors tab...
  // (owner only)" in the product spec.
  'contractors.manage': OWNER,
  // FEATURE — the abandoned-project early warning score and its signal
  // breakdown. Same owner-only tier as the investor report and forecast it
  // sits beside on the Reports/Dashboard screens.
  'projectHealth.read': OWNER,
  // FEATURE — campaign tracking. "Owner can create a campaign" in the
  // product spec, verbatim — a bulk send to a whole buyer list (or an
  // overdue/credit-score-filtered slice of it) is a bigger blast radius
  // than the single-buyer or per-project sends elsewhere in this product,
  // so it sits at the same tier as waiving debt or deleting a record.
  'campaigns.write': OWNER,
  'campaigns.send': OWNER,
  // FEATURE — the owner is the one who actually talks to the bank; moving a
  // financing request forward is that same conversation, not a sales
  // decision a director could make on their behalf.
  'financing.manage': OWNER,
  // FEATURE — blacklisting a buyer (refusing to sell to them again, ever)
  // is the same weight as waiving debt or deleting a record: the chairman's
  // call, not a director's judgment.
  'customers.blacklist': OWNER,

  // ── Owner + Sales Director ───────────────────────────────────────────────
  'reservations.restructure': DIRECTORS,
  'reservations.renewTenancy': DIRECTORS,
  // FEATURE — moving a reservation to a different rep changes whose
  // commission accrues on every future payment, the same weight as a
  // restructure. A Sales Executive may see the "Change rep" control appear on
  // a colleague's reservation (reservations.read is broader than SELLERS-only
  // in some views) but never touch it.
  'reservations.reassign': DIRECTORS,
  // Price an outright sale below the unit's list price. The person who sets the price IS the
  // approver, and must give a reason (src/config/outrightSale.js), so a Sales Executive may
  // never — and a branch manager does not hold it through any toggle either.
  'reservations.discount': DIRECTORS,
  // Cancelling or completing a reservation once money is recorded on it (audit C1-M8):
  // the owner or a sales director, stating an outcome (refunded / forfeited / transferred)
  // and a reason, recorded in re_reservation_closures (migrations/125). Re-opening such a
  // reservation is the same decision. Without money, reservations.updateStatus suffices.
  'reservations.closeWithMoney': DIRECTORS,
  // FEATURE — joint sales. Setting who splits commission on a deal, and by
  // how much, is the same DIRECTORS-tier decision as reassigning a rep
  // just above. Reading the split is gated by reservations.read instead
  // (broader — SELLERS + documentation), since an internal rep on the deal
  // needs to see their own terms, and reservations.read already narrows a
  // Sales Executive to their own book.
  'reservations.jointSale': DIRECTORS,
  // FEATURE — "pause requires owner or sales_director approval (never
  // automatic)". Same tier as commissions.approve: a judgment call with
  // money and a buyer relationship riding on it.
  'hardship.review': DIRECTORS,
  // FEATURE — moderating the buyer community forum (reading every project's
  // threads, pinning an announcement, removing a post). The buyers who
  // posted still own the content; this is oversight, not authorship.
  'community.moderate': DIRECTORS,
  // FEATURE — creating and managing a handover checklist, and acting on a
  // buyer's snagging reports, is a sales-completion task the same tier as
  // restructuring a plan or renewing a tenancy.
  'handover.manage': DIRECTORS,
  // FEATURE — reading the legal-case list and a case's own detail. Opening
  // and editing a case (legal.manage, above) stays owner-only; a director
  // can still see where every file stands without being able to act on one.
  'legal.read': DIRECTORS,
  // FEATURE — reading the financing-request queue. Advancing one
  // (financing.manage, above) stays owner-only.
  'financing.read': DIRECTORS,
  // FEATURE — team attendance. "Owner can mark attendance" in the product
  // spec, and the route matrix names owner/sales_director for both reading
  // and marking — the same DIRECTORS tier as team.read/team.manageMembers,
  // since attendance is workplace oversight of the team, not a sales action.
  'attendance.read': DIRECTORS,
  'attendance.manage': DIRECTORS,
  // FEATURE — campaign tracking. Seeing what went out and to whom is a
  // narrower decision than sending it — same DIRECTORS tier as audit.read
  // versus audit.export's owner-only tier for the same reason.
  'campaigns.read': DIRECTORS,
  'imports.write': DIRECTORS,
  'reports.export': DIRECTORS,
  'reports.collections': DIRECTORS,
  'reports.rental': DIRECTORS,
  // FEATURE — VAT compliance. Same DIRECTORS tier as the other operational
  // reports on this screen (collections/rental) — a tax compliance figure,
  // not the owner-only strategic view reports.investor is.
  'reports.vat': DIRECTORS,
  // SECTION 5 — referral totals and credits given are business performance
  // numbers, same tier as collections/rental, not the owner-only investor
  // P&L view.
  'reports.referrals': DIRECTORS,
  // FEATURE — sales rep leaderboard, custom CSV report builder, and the
  // payment-day heatmap. Same DIRECTORS tier as every other report on this
  // screen (reports.collections/reports.rental/reports.referrals) — none of
  // the three surfaces a figure those two roles could not already see
  // elsewhere (per-rep numbers are already in reports.collections' spirit,
  // and the custom export only ever draws from fields financial.view already
  // permits DIRECTORS to see).
  'reports.leaderboard': DIRECTORS,
  'reports.customExport': DIRECTORS,
  'reports.heatmap': DIRECTORS,
  // FEATURE — buyer satisfaction survey averages/comments. Same DIRECTORS
  // tier as every other report on this screen.
  'reports.satisfaction': DIRECTORS,
  // FEATURE — Predictive Revenue Intelligence (forecastService's rule-based
  // cash-collections model, #/intelligence). NOT reports.forecast: that one
  // is the owner-only AI sales forecast and widening it would widen the AI
  // card too. forecast.accuracy is the workspace-wide "how right were we"
  // record built from snapshots of the WHOLE book, so it is directors-only —
  // a sales rep's own slice of it cannot be reconstructed from those rows.
  'forecast.accuracy': DIRECTORS,
  // SECTION 6 (feature expansion) — the AI Business Intelligence Assistant.
  // The commissioning spec's own explicit tier: owner and sales_director,
  // the same pair who already see every figure the assistant's context
  // draws from (financial.view, reports.leaderboard, reports.forecast's
  // neighbours) — a Sales Executive asking it "why did collections drop"
  // would be asking about buyers outside their own book.
  'ai.ask': DIRECTORS,
  'commissions.approve': DIRECTORS,
  'commissions.readAll': DIRECTORS,
  'brief.read': DIRECTORS,
  'brief.generate': DIRECTORS,
  'audit.read': DIRECTORS,
  'team.read': DIRECTORS,
  'team.workload': DIRECTORS,
  'team.invite': DIRECTORS,
  'team.manageMembers': DIRECTORS,
  'salesReps.write': DIRECTORS,
  'settings.read': DIRECTORS,
  // Inventory is the developer's own book, not a rep's: a sales executive
  // reads projects and units and never edits them. Not spelled out in the
  // role definitions, but "Units and Projects (read only)" for sales_rep is,
  // and a writable route with a read-only screen in front of it is not a
  // permission model.
  'inventory.write': DIRECTORS,
  // SECTION 2 — construction milestone tracking: setting dates,
  // percentages and photos is inventory-adjacent (same tier as
  // inventory.write) rather than a sale-facing action, so a sales_rep
  // reads progress (inventory.read is ALL) but does not edit it.
  'construction.manage': DIRECTORS,
  // Restoring from the bin is the counterpart to deleting. Deleting is
  // owner-only; putting something back is not destructive, so a sales
  // director may — but a rep, a collections officer and a documentation
  // officer have no business in the bin at all.
  'recycle.restore': DIRECTORS,
  'recycle.read': DIRECTORS,
  // Voiding is a correction to a financial fact, the same weight as waiving
  // one. It was owner/admin before this model existed and stays at the
  // equivalent tier rather than widening to collections.
  'payments.void': DIRECTORS,
  // Recording a manual payment received more than 30 days ago (audit C1-M9): the owner or
  // a sales director, with a reason stored on the payment (migrations/126). Up to 30 days
  // back is anyone with payments.record.
  'payments.backdate': DIRECTORS,
  // Marking a flagged payment (re_payments.review_reason, migrations/104) as
  // looked at. Owner and sales director only; deliberately NOT in any branch
  // manager toggle, so it is not reachable by the "corrections" switch either.
  'payments.review': DIRECTORS,
  // FEATURE — escrow tracking (migrations/096). Recording a custodian's
  // holding, a release against it, voiding a release and attaching the
  // custodian's paperwork. Record-keeping only: Archta never holds or moves
  // these funds, so this is the same DIRECTORS tier as voiding a payment —
  // a correction to the financial record — not anything owner-only.
  'escrow.manage': DIRECTORS,

  // FEATURE — call/visit notes. Everyone who actually talks to a buyer
  // (selling, or chasing them) may log one; Documentation's remit is letters
  // and deeds, not conversations, so it is the one operational role missing
  // here — no existing group constant is exactly "everyone but
  // Documentation", so this is spelled out rather than forced into MONEY_IN
  // or SELLERS. routes/customers.js narrows sales_rep further, to their own
  // buyers only, the same isOwnRecordsOnly filter every other own-records
  // rule in this file uses.
  'activities.write': ['owner', 'sales_director', 'sales_rep', 'collections'],

  // FEATURE — bulk allocation-letter generation, one project at a time.
  // Narrower than documents.generate (PAPERWORK — owner, sales_director,
  // documentation): generating dozens of legal documents in one click is
  // owner-or-documentation-officer's call specifically, not a sales
  // director's — no existing group constant is exactly that pair, so it is
  // spelled out here rather than forced into PAPERWORK.
  'documents.bulkGenerate': ['owner', 'documentation'],

  // ── Owner + Sales Director + Collections ─────────────────────────────────
  // Money arriving, and everything that is really "chasing it".
  'payments.record': MONEY_IN,
  'payments.init': MONEY_IN,
  // + Sales Rep, read-only: this file's own role description says "sees
  // payment status, cannot record payment" — payments.record above is the
  // half that stays MONEY_IN-only. routes/payments.js narrows both of these
  // to a rep's own buyers with the same isOwnRecordsOnly/salesRepIdsFor
  // row-level filter reservations.read already uses.
  'payments.schedule': [...MONEY_IN, 'sales_rep'],
  'payments.read': [...MONEY_IN, 'sales_rep'],
  'payments.reallocate': MONEY_IN,
  'promises.read': MONEY_IN,
  'promises.write': MONEY_IN,
  // Not in the spec's route matrix by name, but a receipt is a payment
  // record before it is paperwork — the same tier that records the money
  // is the one that resends proof of it. Documentation's remit is allocation
  // letters and deeds specifically, not payment receipts.
  'payments.receipt': MONEY_IN,
  // Also not named in the spec. A portal link hands a buyer their own
  // payment history — the same people who touch a buyer's sale or their
  // arrears (selling, or chasing them) have reason to send one; a
  // Documentation Officer, whose remit is letters and deeds, does not.
  'customers.portalAccess': ['owner', 'sales_director', 'sales_rep', 'collections'],
  // FEATURE — bulk portal-link send. Narrower than the single-buyer send
  // above: emailing dozens of buyers in one click is a director-level
  // decision, not something a rep or collections officer triggers on their
  // own initiative.
  'customers.bulkPortalLink': DIRECTORS,
  // AUDIT FIX (NF2) — a buyer's WhatsApp opt-out/opt-in used to be settable
  // ONLY by the buyer themselves texting STOP/START; there was no product
  // path to honour the same request made by phone or email. A consent
  // setting affecting every automated send (reminders, receipts, campaigns)
  // is a director-level decision, the same tier as a bulk portal-link send
  // just above, not something a rep toggles on their own initiative.
  'customers.whatsappOptOut': DIRECTORS,
  // Recording that ONE buyer agreed (or no longer agrees) to WhatsApp messages
  // (re_customers.whatsapp_consent_*). A stored phone number is not consent, so
  // this is what lets an automated message reach them. Whoever talks to the buyer
  // can record what the buyer told them; a Sales Executive only for their own
  // buyers (the route narrows it, created_by_user_id like every other write
  // there). Moving a buyer OUT of 'withdrawn' is an opt-in reversal and needs
  // customers.whatsappOptOut as well, checked in whatsappConsentService.
  'customers.whatsappConsent': ['owner', 'sales_director', 'sales_rep', 'collections'],
  // The same record for many buyers at once, on a staff attestation that they all
  // agreed. Director-level, like every other bulk send-adjacent action here.
  'customers.whatsappConsentBulk': DIRECTORS,
  // The workspace switch for AUTOMATIC WhatsApp sending, and the test message that
  // must succeed before it can be switched on. "Owner or admin": this codebase's
  // admin is the sales director. Connecting the number itself (the credentials)
  // stays settings.write, owner only.
  'whatsapp.automation': DIRECTORS,
  // The at-risk list is the collections officer's whole morning. A sales rep
  // sees their own buyers' status on the buyer screen instead.
  'atRisk.read': MONEY_IN,

  // ── Owner + Sales Director + Documentation ───────────────────────────────
  'documents.generate': PAPERWORK,
  'documents.updateStatus': PAPERWORK,
  // + Sales Rep: documents.create/read below already include them ("can
  // request, cannot issue" — routes/documents.js's own comment). Excluding
  // download meant a rep could request a document for their own buyer and
  // then never retrieve the finished file.
  'documents.download': [...PAPERWORK, 'sales_rep'],

  // ── Owner + Sales Director + Sales Rep ───────────────────────────────────
  // Selling. A rep creates buyers and reservations; the row-level filters in
  // the routes are what keep them to their own.
  'customers.create': SELLERS,
  'customers.update': SELLERS,
  'reservations.create': SELLERS,
  'reservations.updateStatus': SELLERS,
  // FEATURE — the buyer message thread. Collections and Documentation are
  // deliberately absent: this is a sales relationship channel (routes/
  // customers.js narrows sales_rep further, to their own buyers only), not a
  // collections tool or a paperwork one.
  'messages.read': SELLERS,
  'messages.write': SELLERS,
  // FEATURE — the revenue forecast. A Sales Executive gets it for their OWN
  // book only (routes/reports.js narrows with isOwnRecordsOnly/salesRepIdsFor
  // before a single figure is summed). Collections and Documentation are
  // deliberately absent: Documentation sees no naira figure anywhere, and
  // Collections works the overdue list, not the sales book's projections.
  // Buyer-level rows are additionally gated by financial.view inside the
  // handler, so a role added here later without it never sees one.
  'forecast.read': SELLERS,

  // ── Read surfaces, filtered per role rather than route-gated ─────────────
  // Everyone below sees a DIFFERENT subset of the same endpoint. The route
  // decides what comes back; this only decides whether the door opens.
  //
  // documents.create is the "request a document" tier: POST /documents writes
  // a pending row and generates nothing, which is exactly the sales rep's
  // "can request, cannot issue". Documentation is included because an officer
  // whose job is issuing letters must be able to raise the row they will then
  // generate — the spec listed this under the selling tier, but a
  // documentation officer who cannot create a document row could only ever
  // generate letters somebody else requested for them.
  'documents.create': ['owner', 'sales_director', 'sales_rep', 'documentation'],
  'documents.read': ['owner', 'sales_director', 'sales_rep', 'documentation'],
  // Collections is absent from reservations.read on purpose — they work the
  // schedule and the at-risk list, not the sales pipeline.
  'reservations.read': ['owner', 'sales_director', 'sales_rep', 'documentation'],
  // A sales rep sees only their own commission lines; owner and director see
  // everyone's. Collections and documentation see none at all.
  'commissions.read': SELLERS,
  // Every buyer, versus only the ones you entered. Documentation gets in but
  // the response is stripped of every figure — see financial.view.
  'customers.read': ALL,
  'customers.readAll': ['owner', 'sales_director', 'collections', 'documentation'],
  'salesReps.read': ['owner', 'sales_director', 'collections', 'documentation'],
  'tasks.read': ALL,
  'tasks.write': ALL,
  // FEATURE — the log book. Free-text incident/visitor/decision notes, the
  // same "anyone who works here can write one down" spirit as tasks and
  // activities above — not restricted by the spec, so it stays open rather
  // than invented-narrower.
  'logs.read': ALL,
  'logs.write': ALL,
  'dashboard.read': ALL,
  'inventory.read': ALL,
  'search.read': ALL,
  'audit.readEntity': ALL,
  // FEATURE — escrow tracking. Every role may open it, each seeing a
  // different slice: routes/escrow.js narrows a Sales Executive to holdings
  // on their own reservations (isOwnRecordsOnly/salesRepIdsFor), strips
  // every naira figure for Documentation (financial.view below) and refuses
  // them the custodian's files, which carry amounts of their own.
  'escrow.read': ALL,

  // Not a route — a content gate. "Documentation CANNOT see payments,
  // commissions, or financial amounts", so every handler that returns money
  // strips it when this is false. It is the one rule that has to hold on a
  // screen the role is otherwise allowed to open.
  'financial.view': ['owner', 'sales_director', 'sales_rep', 'collections'],
  // Payment Stress (paymentStressService.js): ONE category per buyer, derived from
  // payment behaviour — the same category of fact as credit_score, so exactly
  // financial.view's roles, and Documentation sees none of it. Like financial.view
  // it is a content gate, not a route: each handler that returns a buyer attaches
  // the category only when this is true, and the row-level scoping those handlers
  // already apply (a Sales Executive's own buyers; a branch manager's branch) is
  // what narrows it. The buyer portal never receives it. Not in any branch-manager
  // toggle: a manager holds it through BRANCH_MANAGER_BASE, for their own branch.
  'paymentStress.read': ['owner', 'sales_director', 'sales_rep', 'collections'],
  // "Assess now": run the assessment for the whole workspace on demand (routes/
  // paymentStress.js). Workspace-wide, so owner and sales director only — never a
  // branch manager (BRANCH_MANAGER_NEVER) and never a toggle.
  'paymentStress.assess': DIRECTORS,

  // ── The sales funnel (Sales Velocity Intelligence) ───────────────────────
  // Who asked, and where each of them has got to. A pipeline, so the same people as
  // reservations.create: owner, sales director and Sales Executive. Collections works
  // the overdue list and Documentation the paperwork; neither is part of selling, so
  // neither is here (a decision, not an omission). The route narrows a Sales
  // Executive to inquiries assigned to them or logged by them (salesRepIdsFor — never
  // sales_rep_id = userId). A branch manager reads their own branch through the base
  // set and writes through the Buyers and reservations toggle.
  'inquiries.read': SELLERS,
  'inquiries.write': SELLERS,
  // Hand an inquiry to somebody else: changes whose figures it lands in, so directors.
  'inquiries.assign': DIRECTORS,
  // Rename the funnel's stages and switch the optional ones off — a workspace setting.
  'funnel.configure': DIRECTORS,
  // The workspace's own plan, usage against its limits and what each plan unlocks (GET /plan,
  // the "Plan and usage" screen). Read-only for both: the owner sees it and so does a Sales
  // Director; neither can change it — plans are set by the platform operator. Everybody else
  // gets none of the screen (a branch manager included: it is workspace-wide, below).
  'plan.read': DIRECTORS,
  // Sales Velocity: the funnel, inventory and price-band figures. A Sales Executive's funnel is
  // narrowed to their own inquiries (salesVelocityService); a branch manager reads their one
  // branch. Collections and Documentation have no part in selling and none here.
  'salesVelocity.read': SELLERS,
  // Compare sales reps with one another, and act on what the figures recommend ("Assess now",
  // accept / dismiss / defer): directors only, never a branch manager whatever the toggles.
  'salesVelocity.readAgents': DIRECTORS,
  'salesVelocity.assess': DIRECTORS,
  // Ask for a person's data to be erased on their behalf (a buyer or prospect who asked
  // by phone). It only OPENS a request: the owner alone decides and carries it out
  // (erasure.review). Same people as write the sales book.
  'erasure.request': SELLERS,
};

// Maximum workspaces one person may belong to. A product limit, not a
// database constraint: a unique index that refuses the eleventh row could not
// explain itself, and "reject the invite" is the behaviour asked for — the
// rejection happens when somebody tries to add them, not silently later when
// they click the link.
const MAX_WORKSPACES_PER_USER = 10;

// ── Branch manager ─────────────────────────────────────────────────────────
// Resolved here and nowhere else. A branch manager is a member of exactly one
// branch workspace, so every action below is automatically scoped to that
// branch's organization_id by the same filter every other role relies on —
// what this decides is only "which of that branch's doors open".
//
// BASE: always on. Reading the whole branch book (a manager is not narrowed
// to their own records the way a Sales Executive is), the branch's money
// figures, and building the branch's own team (canInviteRole narrows WHO).
const BRANCH_MANAGER_BASE = [
  'dashboard.read', 'inventory.read', 'search.read', 'audit.readEntity',
  'customers.read', 'customers.readAll', 'reservations.read',
  'payments.read', 'payments.schedule', 'promises.read', 'atRisk.read',
  'documents.read', 'tasks.read', 'tasks.write', 'logs.read', 'logs.write',
  'activities.write', 'salesReps.read', 'escrow.read', 'financial.view', 'paymentStress.read',
  'inquiries.read', 'erasure.request', 'salesVelocity.read',
  'team.read', 'team.workload', 'team.invite', 'team.manageMembers',
];

// TOGGLES: the fixed whitelist the owner configures per manager. Defaults
// are conservative — the two things a branch manager exists to do every day
// (sell, and chase money in) are on; editing inventory, issuing documents,
// reporting, commission, corrections to financial records and escrow are
// off until the owner switches them on.
const BRANCH_MANAGER_TOGGLES = {
  sales: {
    label: 'Buyers and reservations',
    hint: 'Add and edit buyers, log and move inquiries, create reservations and change their status, message buyers, send portal links.',
    default: true,
    actions: ['customers.create', 'customers.update', 'reservations.create', 'reservations.updateStatus',
      'documents.create', 'customers.portalAccess', 'messages.read', 'messages.write',
      'inquiries.write', 'inquiries.assign', 'customers.whatsappConsent'],
  },
  collections: {
    label: 'Collections',
    hint: 'Record payments, send payment links, log promises, reallocate overpayments, resend receipts.',
    default: true,
    actions: ['payments.record', 'payments.init', 'payments.reallocate', 'payments.receipt', 'promises.write'],
  },
  inventory: {
    label: 'Projects and units',
    hint: 'Create and edit projects and units, and update construction progress.',
    default: false,
    actions: ['inventory.write', 'construction.manage'],
  },
  documents: {
    label: 'Documents',
    hint: 'Generate allocation letters and other documents, update their status, download them.',
    default: false,
    actions: ['documents.generate', 'documents.updateStatus', 'documents.download'],
  },
  reporting: {
    label: 'Branch reporting',
    hint: "This branch's operational reports, CSV exports, the daily brief, the activity log and the revenue forecast.",
    default: false,
    actions: ['reports.collections', 'reports.rental', 'reports.vat', 'reports.referrals', 'reports.leaderboard',
      'reports.customExport', 'reports.heatmap', 'reports.satisfaction', 'reports.export', 'brief.read', 'audit.read',
      'forecast.read', 'forecast.accuracy'],
  },
  commissions: {
    label: 'Commissions',
    hint: "See and approve this branch's commission, tag sales reps and set their rates.",
    default: false,
    actions: ['commissions.read', 'commissions.readAll', 'commissions.approve', 'salesReps.write'],
  },
  corrections: {
    label: 'Corrections',
    hint: 'Void payments, restructure plans, reassign reps, renew tenancies, review hardship requests.',
    default: false,
    actions: ['payments.void', 'reservations.restructure', 'reservations.reassign', 'reservations.renewTenancy', 'hardship.review'],
  },
  escrow: {
    label: 'Escrow records',
    hint: 'Record escrow holdings and releases held by a lawyer or other custodian.',
    default: false,
    actions: ['escrow.manage'],
  },
};

// What no base action and no toggle may ever grant, whatever the owner
// switches on: every owner-only action in the matrix (computed, so a new one
// is covered the day it is added), plus the organisation-wide reads a
// director has that are not "this branch's day-to-day" — workspace settings
// and provider keys, the approval queue, the AI assistant over the whole
// book, bulk imports and campaigns, and the bin. Checked at load time below
// and asserted in src/test/logic.test.js.
const BRANCH_MANAGER_NEVER = new Set([
  ...Object.keys(PERMISSIONS).filter((a) => PERMISSIONS[a].length === 1 && PERMISSIONS[a][0] === 'owner'),
  'settings.read', 'settings.write', 'settings.transferOwner', 'settings.backup',
  'group.manage', 'workspace.delete', 'approvals.view', 'ai.ask', 'imports.write',
  'campaigns.read', 'campaigns.write', 'campaigns.send', 'customers.bulkPortalLink', 'customers.whatsappOptOut',
  'customers.whatsappConsentBulk', 'whatsapp.automation',
  'recycle.read', 'recycle.restore', 'recycle.delete', 'documents.bulkGenerate', 'brief.generate',
  // Workspace-wide intelligence reads. analytics.decisionLedger used to be
  // owner-only and so was covered by the computed set above; widening it to
  // directors must not open it to a branch manager.
  'analytics.decisionLedger', 'ai.feedbackSummary',
  'contacts.review',
  // Pricing an outright sale below list is a director's decision, never a branch manager's.
  'reservations.discount',
  // Closing a reservation that has money on it is the owner's or a sales director's (C1-M8).
  'reservations.closeWithMoney',
  // Recording a payment as received more than 30 days ago is the owner's or a sales director's (C1-M9).
  'payments.backdate',
  // Assesses every buyer in the workspace: workspace-wide, like the reads above.
  'paymentStress.assess',
  // A workspace setting, like settings.write.
  'funnel.configure',
  // The workspace's plan and usage: workspace-wide, like settings.read.
  'plan.read',
  // Workspace identity, like settings.write: the buyer portal's brand is not a branch's to set.
  'brand.manage',
  // Comparing reps and deciding recommendations are the directors'.
  'salesVelocity.readAgents', 'salesVelocity.assess',
]);

(function assertBranchManagerWhitelist() {
  const all = [...BRANCH_MANAGER_BASE, ...Object.values(BRANCH_MANAGER_TOGGLES).flatMap((t) => t.actions)];
  for (const action of all) {
    if (!PERMISSIONS[action]) throw new Error(`permissions.js: branch manager names unknown action ${action}`);
    if (BRANCH_MANAGER_NEVER.has(action)) throw new Error(`permissions.js: branch manager may never hold ${action}`);
  }
})();

// Stored booleans (team_members.branch_permissions) → the effective toggle
// set. Only whitelisted keys are read and only a real boolean overrides a
// default, so a malformed or hostile stored value can only ever fall back to
// the defaults, never widen anything.
function resolveBranchToggles(stored) {
  const raw = stored && typeof stored === 'object' && !Array.isArray(stored) ? stored : {};
  const out = {};
  for (const [key, toggle] of Object.entries(BRANCH_MANAGER_TOGGLES)) {
    out[key] = typeof raw[key] === 'boolean' ? raw[key] : toggle.default;
  }
  return out;
}

// Validates an owner's edit. Unknown keys and non-booleans are refused rather
// than silently dropped, so the editor can never believe it saved something
// it did not.
function validateBranchToggles(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { error: 'permissions must be an object of toggle → true/false.' };
  }
  const clean = {};
  for (const [key, value] of Object.entries(input)) {
    if (!BRANCH_MANAGER_TOGGLES[key]) return { error: `Unknown permission "${key}".` };
    if (typeof value !== 'boolean') return { error: `"${key}" must be true or false.` };
    clean[key] = value;
  }
  return { value: clean };
}

function branchManagerActions(stored) {
  const toggles = resolveBranchToggles(stored);
  const actions = new Set(BRANCH_MANAGER_BASE);
  for (const [key, toggle] of Object.entries(BRANCH_MANAGER_TOGGLES)) {
    if (toggles[key]) toggle.actions.forEach((a) => actions.add(a));
  }
  for (const never of BRANCH_MANAGER_NEVER) actions.delete(never);
  return actions;
}

// The catalogue the owner's editor draws, with this manager's current values.
function branchToggleCatalog(stored) {
  const values = resolveBranchToggles(stored);
  return Object.entries(BRANCH_MANAGER_TOGGLES).map(([key, t]) => ({
    key, label: t.label, hint: t.hint, default: t.default, enabled: values[key],
  }));
}

// `branchPermissions` is read only for a branch_manager; for every other role
// it is ignored entirely, so the five matrix roles behave exactly as before.
function canAccess(role, action, branchPermissions) {
  const allowed = PERMISSIONS[action];
  // An unknown action is a programming error, and the safe reading of one is
  // "nobody". Failing open here would mean a typo in a route silently removed
  // its own gate.
  if (!allowed) return false;
  const normalized = normalizeRole(role);
  if (normalized === 'branch_manager') return branchManagerActions(branchPermissions).has(action);
  return allowed.includes(normalized);
}

// A solo workspace has no membership row, so req.user.role is null and the
// account owns everything it can see. Anything unrecognised is treated as the
// least-privileged role rather than trusted.
function normalizeRole(role) {
  if (!role) return 'owner';
  return ROLES.includes(role) ? role : 'sales_rep';
}

function rolesFor(action) {
  return PERMISSIONS[action] ? PERMISSIONS[action].slice() : [];
}

// Every action a role may take. Used by GET /auth/me so the browser draws the
// same model the server enforces, rather than a second copy of these rules
// maintained by hand in screens.js.
function actionsFor(role, branchPermissions) {
  return Object.keys(PERMISSIONS).filter((action) => canAccess(role, action, branchPermissions));
}

// Only the owner may hand out the deputy's job. A sales director can build
// their own team — reps, collections, documentation — but cannot appoint
// another director, because that is the role that can then see the whole book.
//
// A branch manager is appointed by the owner alone too, and may in turn invite
// only the three operational roles — never a Head of Sales and never another
// branch manager. (Whether the workspace is actually a branch of a group is a
// database fact, checked by inviteService and PATCH /settings/team/:id.)
const OWNER_APPOINTED_ROLES = ['sales_director', 'branch_manager'];

function canInviteRole(inviterRole, targetRole) {
  if (!INVITABLE_ROLES.includes(targetRole)) return false;
  if (!canAccess(inviterRole, 'team.invite')) return false;
  if (OWNER_APPOINTED_ROLES.includes(targetRole)) return normalizeRole(inviterRole) === 'owner';
  return true;
}

// May `callerRole` change (re-role or remove) a member who currently holds
// `targetRole`? Returns null when allowed, or the sentence to refuse with.
// Owner, Head of Sales and Branch Manager rows are the owner's to change:
// otherwise a Head of Sales could remove the owner who appointed them (the
// gap this closes), and a branch manager could demote a director or a peer.
// Re-activating a row, or setting a role to the value it already has, is not
// a change. The last-owner rule is separate and stays in the route, since
// it needs a count.
const PROTECTED_MEMBER_ROLES = ['owner', 'sales_director', 'branch_manager'];

function memberChangeRefusal(callerRole, targetRole, { role, status } = {}) {
  const changesRole = Boolean(role) && role !== targetRole;
  const removes = status === 'removed';
  if (!changesRole && !removes) return null;
  if (normalizeRole(callerRole) === 'owner') return null;
  if (!PROTECTED_MEMBER_ROLES.includes(targetRole)) return null;
  return `Only the workspace owner can change or remove ${
    targetRole === 'owner' ? 'an owner' : `a ${ROLE_LABELS[targetRole]}`}.`;
}

// True when adding one more workspace would put this person past the cap.
// Counted at invite time deliberately: telling somebody "you have been
// invited" and then refusing them at the door is worse than refusing the
// invite while the person sending it is still looking at the form.
function wouldExceedWorkspaceCap(currentCount) {
  return Number(currentCount || 0) >= MAX_WORKSPACES_PER_USER;
}

// The sentence the API answers a 403 with. Written from the role's point of
// view — "a Sales Executive cannot record payments" tells somebody what is
// true about their job, which "Forbidden" does not.
function denialMessage(role, action) {
  const label = ROLE_LABELS[normalizeRole(role)] || 'This role';
  if (normalizeRole(role) === 'branch_manager') {
    const toggle = Object.values(BRANCH_MANAGER_TOGGLES).find((t) => t.actions.includes(action));
    return toggle && !BRANCH_MANAGER_NEVER.has(action)
      ? `${label} cannot do this unless the owner switches on "${toggle.label}" for you.`
      : `${label} cannot do this.`;
  }
  const who = rolesFor(action).map((r) => ROLE_LABELS[r] || r);
  return who.length
    ? `${label} cannot do this. Allowed: ${who.join(', ')}.`
    : `${label} cannot do this.`;
}

module.exports = {
  ROLES,
  MATRIX_ROLES,
  BRANCH_MANAGER_BASE,
  BRANCH_MANAGER_TOGGLES,
  BRANCH_MANAGER_NEVER,
  resolveBranchToggles,
  validateBranchToggles,
  branchToggleCatalog,
  memberChangeRefusal,
  PROTECTED_MEMBER_ROLES,
  ROLE_LABELS,
  INVITABLE_ROLES,
  PERMISSIONS,
  MAX_WORKSPACES_PER_USER,
  canAccess,
  normalizeRole,
  rolesFor,
  actionsFor,
  canInviteRole,
  wouldExceedWorkspaceCap,
  denialMessage,
  ROLE_RANK,
  isDowngrade,
  capabilitiesLostGoingFrom,
};
