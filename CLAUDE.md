# Archta — Real Estate Sales Operations — Working Guide

A **standalone product**: an Express API, its own browser app, and a buyer
portal. It owns its authentication, error handling and scheduled work, and
imports nothing from any other codebase.

```
npm install
cp .env.example .env     # fill in the three required values
npm start                # → http://localhost:4000  (API and app, one process)
```

## Entry point

`server.js` at the repo root. It validates config, builds the Express app,
mounts the API, serves `frontend/`, and listens on `process.env.PORT`.

```
node server.js      ← the start command; also `npm start`
```

There is no `src/app.js`. If a host is configured to run one, it will fail
with "Cannot find module" — point it at `server.js` instead.

## Layout

```
server.js                  boot, middleware, mount, listen
render.yaml                Render blueprint (root dir, PDF engine, webhook URL)
playwright.config.js       browser specs (staging only — see "Testing and environments")
src/
  config/env.js            all process.env reads; assertRequired() at boot
  middleware/
    auth.js                HS256 bearer verification → req.user (team + workspace lookup, token_version)
    orgContext.js          req.user → req.orgId; supabaseAdmin (live-filtered) and supabaseRaw
    rbac.js                requirePermission / assertPermission / can(req, action), own-records helpers
    errorHandler.js        statusCode-aware; hides 5xx internals in production; files 5xx in the admin feed
  routes/                  thin HTTP layer, one file per resource; routes/index.js mounts the /api/re set
    auth.js                register / login / google / reset — NOT authenticated
    webhooks.js            Paystack, verified by HMAC — NOT authenticated
    portal.js              the buyer's own view — portal token, not staff token (also /consent, /erasure-request)
    sign.js                buyer e-signature links — document-scoped token, not staff token
    admin.js               platform-operator dashboard — ADMIN_SECRET bearer, not a staff token
    recycle.js             delete / restore / bin — the only delete path there is
    …and, behind authenticate → orgContext: ai, analytics, approvals, attendance, audit, brief,
    campaigns, clientErrors, commissions, community, contractorPayments, customers, dashboard,
    documents, erasure, escrow, financingRequests, group, handover, hardshipRequests, imports, legalCases,
    logs, payments, projects, promises, push, reports, reservations, salesReps,
    scheduledMessages, search, settings, tasks, units
  services/                all business logic and provider adapters
    access & identity      authService, inviteService, permissions, groupService
    money                  paystackService, installmentService, paymentEvents, receiptService,
                           commissionService, jointSaleService, restructureService, rentalService,
                           vatService, exchangeRateService, reconciliationService, escrowService,
                           contractorService, constructionService
    overdue & collections  overdueService, overdueAlerts, escalationService, promiseService,
                           hardshipService, financingService, legalCaseService, handoverService,
                           recoveryPlaybookService
    agents                 dealManager (orchestrator) + collectionsAgent, documentAgent, salesAgent,
                           financeAgent, marketIntelAgent — all here, there is no src/agents/
    AI & intelligence      aiBrief, aiAssistantService, aiEvaluationService, forecastService,
                           defaultRiskService, creditScoreService, behavioralFingerprintService,
                           contactTimingService, outcomeService, decisionLedgerService,
                           approvalService, developerDnaService, planRecommendationService,
                           sentimentService, projectHealthService, projectSummaryService,
                           projectTimelineService, investorReportService
    communication          notificationService, messageService, campaignService,
                           scheduledMessageService, whatsappBotService, pushService, portalService,
                           portalNotificationService, satisfactionSurveyService, communityService,
                           referralService
    documents              documentService, documentStorage, pdfAdapter
    platform               adminService, auditService, undoService, softDelete, backupService,
                           brandingService, onboardingService, featureUsageService,
                           clientErrorService, simpleImportService,
                           erasureService, ndprPolicy (pure: consent version, erasure routing, retention)
  jobs/daily.js            07:00 brief + agents + reconciliation, 18:05 post-cutoff sweep, hourly
                           scheduled messages and campaigns (Africa/Lagos)
  templates/               allocation letter, deed of assignment, demand letter, financing letter,
                           handover certificate, investor report, power of attorney, receipt,
                           subscriber agreement
  utils/                   amountInWords, concurrency (mapWithConcurrency), credentials, csv,
                           escapeHtml, money (toKobo/toNaira), searchFilter,
                           phone (re-exports frontend/phone.js — the one phone reader), phoneState
  test/                    syntax + logic + schema (offline), smoke.js (live, writes rows)
migrations/                idempotent SQL files, applied in numeric order
tests/
  e2e/                     payment-flow.js, payment-race.js (own staging server), *.spec.js (Playwright)
  ai-evaluation/           the case list aiEvaluationService runs
scripts/                   make-token.js, backfill-credit-scores.js
  one-off/                 SQL run by hand from the file (see "Phone numbers"): preview → apply → verify
docs/                      API, ARCHITECTURE, AI_WORKFORCE, DATABASE, PRD, TASKS, VISION, V4_ROADMAP
frontend/
  config.js                sets window.__API_BASE__
  vercel.json              security headers; CSP connect-src names the same hosts as config.js
  index.html               shell: sign-in gate + app
  realestate.css           the whole design system (the portal and the admin page reuse it or ride beside it)
  realestate.js            session, API, router, UI primitives
  screens.js               every screen
  portal.html/.js          the buyer's self-service page
  admin.html/.js/.css      the platform-operator dashboard
  sign.html/.js            the buyer's e-signature page
  offline-queue.js         a Sales Executive's queued writes (pure, unit-tested)
  service-worker.js        app-shell cache + offline reads (see "Service worker")
  terms.html, privacy.html, refund-policy.html
```

## Request pipeline

```
helmet → cors → rate limit
      → /api/webhooks   express.raw   ← BEFORE express.json, deliberately
      → express.json
      → /health         (no auth)
      → /api/auth       (no auth — these are the endpoints you call to get a token)
      → /api/portal     (portal token, aud:'re-portal')
      → /api/sign       (document-scoped signing token — not a staff token)
      → /api/admin      (ADMIN_SECRET bearer — not a staff or portal token)
      → /api/re         authenticate → orgContext → routes
      → frontend/       static
      → 404 → errorHandler
```

**The webhook mount order is load-bearing.** Paystack signs the raw request
bytes; parsing to an object and re-serializing does not round-trip, so moving
`/api/webhooks` below `express.json()` silently breaks every incoming payment.

`authenticate` verifies an HS256 bearer token (algorithm pinned — `alg:none`
and RS256-confusion are rejected) and looks up team membership. `orgContext`
then sets `req.orgId`.

**This service now issues tokens as well as verifying them.** `POST
/api/auth/login` mints the same HS256 token the middleware has always
accepted, so anything else signing with the same `JWT_SECRET` still works
alongside it. Passwords are stored as scrypt verifiers (Node's `crypto`, no
native dependency) — see `src/services/authService.js` for why not bcrypt.

Two token audiences exist and they are **not interchangeable in either
direction**: a staff token has no `aud`, a buyer-portal token carries
`aud: 're-portal'`. `middleware/auth.js` rejects any token with an `aud`;
`portalService.verifyPortalToken` pins the audience the other way. That is the
whole boundary between "an operator" and "somebody holding a link".

**A valid signature is not a live session.** Every staff token carries `tv`,
compared on each request against `users.token_version` (migrations/004).
Bumping that column invalidates every token ever issued to that user at once —
which is what happens on a password change, a password reset, and removal from
a team. Without it, an employee fired on Monday keeps full API access for the
remaining 30 days of their token, and changing their password would not revoke
it either. A token minted before 004 has no `tv` claim and is read as 0, so
deploying the migration does not sign the company out.

The check costs one primary-key read per request. If that ever matters, cache
it — do not remove it. On a database that has not run 004 it fails **open**
with a warning, because a deploy that locks out every user is worse.

## Sign-up and sign-in

**There is no email-verification step, and self-service password reset is
disabled.** Both existed once and both sent mail through Resend; both are off
because this deployment's Resend account is sandboxed to deliver only to its
own owner's address — a confirmation link or a reset link emailed to an actual
buyer or developer would simply never arrive, silently locking them out of an
account they just created or turning "forgot password" into a dead end. Gating
account access on mail that cannot be delivered is worse than not gating it at
all, so `POST /register` (`authService.register`) marks every account
`email_verified_at` immediately and returns a token — the person is signed in
and on the dashboard in the same request, no link to click. `POST
/forgot-password` (`routes/auth.js`) does no work at all: it neither generates
a token nor calls Resend, and answers every request with "Please contact
support to reset your password," which is also what the frontend shows the
moment "Forgot your password?" is clicked, before any request is made.

**This is reversible, not deleted.** `authService.requestPasswordReset` and
`resetPassword`, and `POST /reset-password`, are untouched and still work end
to end — only the route that used to call the first one and email its result
was gutted. Once Resend is on a plan that can actually deliver to a buyer,
restoring self-service reset is rewriting `POST /forgot-password` back to call
`requestPasswordReset` and send the email, not rebuilding the feature. The
email-verification machinery (`issueVerificationToken`, `verifyEmail`, `POST
/verify-email`, `POST /resend-verification`) was removed outright rather than
parked the same way — CLAUDE.md's "Nothing is ever deleted" is about buyer
data, not about every code path a product ever had, and a confirmation flow
with no live caller is a maintenance liability, not a paused feature.
`users.verify_token_hash`/`verify_token_expires_at` remain in the schema,
unused; no migration removed them.

**Every other use of Resend is untouched.** Payment receipts and buyer portal
links (`receiptService`, `portalService`) still send exactly as before —
`notificationService.sendEmail` was not touched by any of this, and neither
was per-workspace Resend configuration (see "Per-workspace credentials"
below). What changed is scoped to the two auth-flow senders that used to call
it: registration's confirmation email and the forgot-password reset email.

**Passwords are at least 9 characters** (`authService.MIN_PASSWORD_LENGTH`,
checked in `assertValidCredentials`; shorter is a 400), and
registration requires `accepted_terms: true` — a request without it is
refused with "You must accept the Terms & Conditions and Privacy Policy".
Anything that creates a disposable account (see "Testing and environments")
has to send both.

## Personal account vs. workspace settings

**Zero overlap, on purpose.** The account button (bottom left of the sidebar,
`btn-account`) opens `realestate.js`'s `openAccountModal()` — a modal covering
only what belongs to the *signed-in person*: photo, name, email, password,
sign out. Settings in the sidebar nav (`R.screens.settings`,
`screens.js`'s `workspaceTab()`) covers only what belongs to the *workspace*:
company branding, the three provider keys (Paystack, Resend, Termii),
notification routing, commission default, and team management under its own
tab. Neither screen shows a field the other one owns. This used to not be
true — the account button navigated straight to `#/settings`, and that
screen's "Your account" and "Sessions" cards edited the caller's own name and
password right next to the workspace's letterhead. That the same click target
(the account button) landed on the same screen as the sidebar's own "Settings"
link was the tell: two different affordances for two different concepts
converging on one screen is a sign they were never actually separated.

**The modal is a single `<form>` with no submit button, deliberately.**
`R.modal()`'s body is always one `<form>` element, and this dialog holds three
independent actions (save profile, change password, sign out) that must not
share one submit — a nested `<form>` isn't valid HTML, so they can't be three
separate forms either. Each action is a `type="button"`, wired individually
with `onClick`, exactly like the Paystack/Email/Termii "test" buttons in
Settings that already share a form with a `type="submit"` Save button and
must not trigger it. What's different here is there is no submit button *at
all* — so `modal()`'s own submit handler, which reads a missing `onSubmit` as
"close the dialog," would otherwise close this one every time Enter was
pressed in any field. `openAccountModal()` passes a no-op `onSubmit` for
exactly that reason: pressing Enter now does nothing, rather than silently
discarding whatever was being typed.

**Changing email or password bumps `token_version`, same as it always did for
password alone.** `PATCH /auth/me` (`routes/auth.js`) now accepts `email` as
well as `full_name`/`company_name`/`password`, gated the same way password
changes always were — an account with a password on file must supply
`current_password` to change *either* one, checked once and shared by both,
since both are ways of taking over who can sign in as this person. A fresh
token comes back either way, for the same reason a password change always
returned one: the caller who just made the change should not be the one
logged out by it.

**Avatar upload mirrors the team logo upload exactly**, one bucket
(`env.storage.publicAssetsBucket`), one size/type ceiling (2MB,
JPEG/PNG/WebP), one function shape — `documentStorage.uploadUserAvatar(userId,
buffer, contentType)` sits right next to `uploadTeamLogo`, keyed by user id
instead of team id so two people in one workspace never collide on a
filename. `POST /auth/me/avatar` is its own rate limiter
(`avatarLimiter`, per-user like the logo's `logoLimiter` is), not the shared
credential limiter — an upload is not a login attempt.

## Money

**Naira everywhere that is stored or sent; kobo only as an arithmetic
device.** Amounts in the database and in every API response are naira.
Newer money columns are `numeric(14,2)` (escrow, reconciliation, forecast
snapshots, referrals, legal cases, financing, contractors); the original core
(`re_installment_plans.total_amount`, `re_installment_schedule.amount_due`,
`re_payments.amount`, migrations/001) is unconstrained `numeric`. Both hold
the same thing: naira to two decimals.

Any comparison or sum that decides something — "is this installment covered",
"how much is outstanding", an overpayment, the schedule adding up to the plan
total, the overdue figure, the forecast ledger — is done in integer kobo and
turned back into naira at the edge. Use `src/utils/money.js`
(`toKobo(naira)` / `toNaira(kobo)`); do not hand-roll `* 100` or compare
naira floats (`0.1 + 0.2 >= 0.3` is false). `installmentService` builds
schedules in kobo so a plan always sums to its total to the kobo.
Kobo integers are never persisted and never returned by the API. A new
money column should be `numeric(14,2)`.

## Org scoping

`organization_id = user.team_id ?? user.id`. It points at a team for team
accounts and at the user for solo ones, which is why it carries no foreign
key. Every table has the column and every query filters it explicitly, because
the service-role client bypasses RLS by design. RLS is enabled with **no
policies** — deny-by-default — so the anon key can read nothing even if it
leaks. See `docs/DATABASE.md` for why a policy on `auth.uid()` would be
decorative here.

Team lookup degrades to "solo account" if there is no `team_members` table, so
the service runs against a database that only has the `re_*` tables.

Converting a solo workspace to a team (`POST /api/re/settings/team`) rewrites
`organization_id` on every table, because the id itself changes. Without that
backfill the data survives and the dashboard goes blank.

## Roles and permissions

Five roles, matching the actual jobs in a Nigerian developer's office —
`owner`, `sales_director`, `sales_rep`, `collections`, `documentation`
(`migrations/016_rbac.sql`). This replaced a generic `owner`/`admin`/`member`
ladder outright: a collections officer is not "an admin who also sells," a
documentation officer must never see what a buyer paid, and a sales
executive must never see another executive's book. `owner  → owner`,
`admin → sales_director`, `member → sales_rep` is the one-time backfill; a
solo account has no `team_members` row at all and reads as `owner` before
and after.

**The rules live in one file, `src/services/permissions.js`, and nowhere
else.** It is pure — no database, no Express — so it is the one thing in
this codebase's access model that is actually unit-tested
(`src/test/logic.test.js`'s "RBAC — permission matrix" section asserts
`canAccess(role, action)` directly, which is equivalent to asserting a route
403s, since that is literally what the route checks). `src/middleware/rbac.js`
is the thin Express adapter: `requirePermission('payments.waive')` mounted
per route, or `assertPermission(req, res, action)` inline where the
permission depends on the request body rather than the path (`PATCH
/commissions/status` is `commissions.approve` for a Sales Director and
`commissions.markPaid` for the owner alone). There is no
`requireRole(['owner','admin'])` helper any more — a route naming its own
role list is a second copy of the access model, and the second copy is the
one that goes stale.

**Row-level filtering is a second, separate question from "can they open
this screen".** `rbac.js`'s `isOwnRecordsOnly(role)` is true only for
`sales_rep`; `salesRepIdsFor(req)` resolves which `re_sales_reps` rows are
this caller, and every "own buyers / own reservations / own commissions"
filter in `routes/customers.js`, `routes/reservations.js`,
`routes/commissions.js`, `routes/documents.js`, `routes/search.js` and
`routes/tasks.js` is built on it. **`re_reservations.sales_rep_id` and
`re_commissions.sales_rep_id` reference `re_sales_reps(id)`, not
`users(id)`** — `re_sales_reps` is its own table with its own id and a
`user_id` pointing at the person. Filtering `sales_rep_id = req.userId`
directly matches nothing at all; the correct filter is two steps, exactly
what `salesRepIdsFor` does. Getting this wrong is the single most
consequential mistake this model can make: a rep either sees the whole
company's book or sees nothing. `re_customers.created_by_user_id`
(`migrations/016`) is the one exception — a buyer is owned by the *user* who
entered them, not by a `re_sales_reps` row, because someone can add a buyer
before an owner has ever tagged them as a rep.

**Documentation never sees a naira figure.** `financial.view` is not a
route gate — it's a content gate checked inside a handler that would
otherwise return money (`routes/customers.js`'s single-customer view strips
`list_price` / `total_amount` / `amount_due` to `null` rather than omitting
the reservation tree outright, so the screen still shows which unit and
which installment is due *when*, just never for how much).

**Invites are a signed link, not a same-request add.**
`src/services/inviteService.js` issues an opaque 32-byte token
(`invite_token`/`invite_expires_at`, `migrations/016`) good for seven days,
emailed via `notificationService.sendEmail`. Someone who already has an
account joins immediately (`status: 'active'` on the same request); someone
who doesn't gets a pending row that grants nothing (`middleware/auth.js`
only ever counts `status: 'active'`) until they register with that address —
`POST /auth/register` calls `claimPendingInvites` by email in the same
request — or accept explicitly via `POST /auth/invite/accept` after signing
in. Only the owner may invite a `sales_director`; a `sales_director` can
build their own team (`sales_rep`, `collections`, `documentation`) but not
appoint a second director (`permissions.canInviteRole`). **Ten workspaces
per person, checked at invite time** (`wouldExceedWorkspaceCap`), because
telling someone "you've been invited" and then refusing them at the door on
click is worse than refusing the invite while whoever sent it is still
looking at the form.

**A person can belong to more than one workspace, and the JWT still carries
no org scope** — that invariant from the token-audience boundary above did
not change. `middleware/auth.js` reads every `active` `team_members` row for
the caller and picks between them using an `X-Workspace-Id` header the
browser sends on every request (`frontend/realestate.js`'s `request()`),
falling back to the oldest membership if the header is absent or names a
workspace they've left — never erroring. `GET /auth/me` returns the full
`workspaces` list (name, role, which one is current) so the sidebar switcher
needs no call of its own, plus `permissions` — the exact `actionsFor(role)`
list `permissions.js` computes server-side — so the browser draws the same
model the API enforces rather than keeping a second copy of the rules by
hand in `screens.js`. Every one of those is presentation only: the frontend
hiding a button does not substitute for the server re-checking the same
permission on the request, which it always does.

## Branch managers and groups

**Multi-branch is one level: a group above its branches.** A group
(`parent_organizations`, migrations/021) holds several branch workspaces; each
branch is an ordinary `teams` row whose own id is its `organization_id`, so
**each branch is self-contained** — every query still filters on that one id
and nothing about a branch's isolation changed. The parent sees consolidated
reporting only through the group dashboard (`groupService.js`, keyed by
`parent_organizations.owner_id` and checked by id, never folded into the
permission matrix). `re_branch_access_grants` (migrations/093) lets the group
owner give a specific person read access to a subset of the group's branches
without making them a member. There is no second level.

**A branch manager is a full team member of exactly one branch**
(`team_members.role = 'branch_manager'`, migrations/097), invited and accepted
through `inviteService` like every other role — not a read-only grant. Because
membership is the isolation, a branch manager has **no cross-branch and no
organisation-wide access**: no group dashboard, no other branch, no workspace
settings, provider keys, approvals queue, imports, campaigns or bin.

What a branch manager may do is decided in `permissions.js` and nowhere else:

- a fixed **base** set (`BRANCH_MANAGER_BASE`): read the whole branch book (not
  narrowed to own records), the branch's money figures, search, logs, and build
  the branch's own team;
- a **whitelist of toggles** (`BRANCH_MANAGER_TOGGLES`) the owner switches per
  manager, stored as booleans in `team_members.branch_permissions` and
  edited through `PATCH /settings/team/:id/branch-permissions`: `sales`,
  `collections` (both on by default), `inventory`, `documents`, `reporting`,
  `commissions`, `corrections`, `escrow` (off by default). Unknown keys in the
  stored object are ignored and a non-boolean falls back to the default, so a
  malformed value can only ever narrow;
- a **never** set (`BRANCH_MANAGER_NEVER`): every owner-only action, plus
  settings, group, approvals, the AI assistant, imports, campaigns, the bin,
  and the workspace-wide intelligence reads (`analytics.decisionLedger`,
  `ai.feedbackSummary`). Checked at load time — the process refuses to boot if
  a base action or toggle names one — and asserted in `logic.test.js`.

Routes check `can(req, action)` (`middleware/rbac.js`), which resolves a branch
manager through base + toggles; every other role is a plain `canAccess` lookup.
`requirePermission(action)` is the same check as middleware.

**Who invites whom** (`permissions.canInviteRole`): only the owner may appoint a
`sales_director` or a `branch_manager`. A sales director or a branch manager
may invite `sales_rep`, `collections` and `documentation` into their own
workspace. Re-roling or removing an owner, a director or a branch manager is the
owner's alone (`permissions.memberChangeRefusal`), so nobody can remove the
person who appointed them.

## Per-workspace credentials

Three third-party services — Paystack, Resend and Termii — started as one
platform-wide account for every workspace on the deployment.
`PAYSTACK_SECRET_KEY`, `RESEND_API_KEY`/`RESEND_FROM` and
`TERMII_API_KEY`/`TERMII_SENDER_ID` (`.env`) are now a **fallback**, not the
whole story: a workspace can enter its own keys under Settings → Payments,
Settings → Notifications → Email, and Settings → Notifications → SMS, and
every payment operation and every send for that workspace uses them instead
(`migrations/017`, `018`, `019`). Nothing else in the product needs to know
which case it's in — `paystackService.resolvePaystackSecretKey(orgId)`,
`notificationService.resolveResendCredentials(orgId)` and
`notificationService.resolveTermiiCredentials(orgId)` are the three places
that decide, and every caller goes through them.

**A workspace's own secret key is encrypted at rest, never stored plain.**
`src/utils/credentials.js` — AES-256-GCM, so a tampered or truncated
ciphertext (a bit flip in a backup restore, a bug that mangles a column) fails
to decrypt *loudly* instead of silently handing back garbage that then gets
used as an API key. `CREDENTIALS_ENCRYPTION_KEY` (32 bytes, 64 hex chars) is a
separate secret from `JWT_SECRET` — losing it makes every already-stored
workspace key permanently undecryptable, so it needs the same backup
discipline. Public values (`paystack_public_key`, `resend_from_email`,
`termii_sender_id`) are not secrets and are stored plain, same reasoning as
everything else in `re_org_settings`.

**Never returned to the browser once saved.** Settings shows `*_last4` (the
plaintext's last four characters, computed once at save time) plus a
`*_configured` boolean — enough for someone to recognise their own key,
nothing worth stealing if the response ever leaked. The three "test" buttons
(`POST /settings/paystack/test`, `/email/test`, `/termii/test`) all test
whatever is still sitting in the form, not what's already saved, so a typo is
caught before it's committed — Paystack via a read-only transaction-list
call, Resend via an actual test send to the workspace owner's own address
(known — it's `req.user.email`), Termii via an actual test text to a phone
number the form asks for, because unlike an owner's email there is no
account-level phone number on file to default to, and neither provider has a
side-effect-free validity check.

**The webhook is one shared URL, verified against every known key — not the
key the reference names.** `paystackService.verifyWebhookSignature` tries the
platform key plus every workspace's own decrypted key against the incoming
HMAC and trusts nothing about the request body until one of them actually
matches. The alternative — read the `REINST-` reference first, look up which
org it names, verify only against that org's key — was rejected deliberately:
it would let an unauthenticated caller force a database lookup with no proof
of anything, exactly what today's single-key check rejects before touching
the database at all. HMAC-SHA512 against N keys costs microseconds each,
cheap enough at the scale this product actually runs at. One consequence: a
workspace with its own Paystack account still points its dashboard's webhook
at the same shared `/api/webhooks/paystack` URL — nothing to reconfigure.

**A decrypt failure is handled differently depending on what's at stake.**
`resolvePaystackSecretKey` throws rather than silently falling back to the
platform key — charging a buyer's card through the wrong Paystack account
because a workspace's key couldn't be read would settle real money into the
wrong business. `resolveResendCredentials` and `resolveTermiiCredentials`
neither throw — `sendEmail`/`sendSms` never fail the request that triggered
them (the three rules at the top of `notificationService.js`) — but neither
silently falls back to sending as "Archta"; the send is recorded `failed`
with a clear reason, same as any other misconfiguration.

## Deployment

Required env: `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `JWT_SECRET`. The
process exits at boot if any is missing. Everything else is optional and
degrades:

| Missing | Effect |
|---|---|
| `APP_URL` | Reset and portal links are built relative — set it in production |
| `GOOGLE_CLIENT_ID` | No Google button, and no third-party script is loaded at all |
| `RESEND_API_KEY` | Receipts and alerts are recorded `skipped`, never sent. Visible in Settings → Activity |
| `TERMII_API_KEY` | Same, for SMS |
| `OPENAI_API_KEY` | Brief still runs, rule-based, marked `generated_by: 'fallback'` |
| `PAYSTACK_SECRET_KEY` | Payment links 503; the webhook 503s — for any workspace that hasn't set its own Paystack keys. Bank transfers still work |
| `CREDENTIALS_ENCRYPTION_KEY` | A workspace cannot save its own Paystack or Resend keys (those two Settings forms 503) — the platform fallback keeps working exactly as before |
| `ERASURE_RETENTION_YEARS` | Defaults to 6. **A placeholder, pending legal advice** — see "NDPR / NDPA" below |
| `ALLOWED_ORIGINS` | No *additional* browser origin is allowed — `server.js` hardcodes the canonical production frontend origin (`PRODUCTION_ORIGINS`) as always-allowed with `credentials: true`, regardless of this variable |

Three deployment gotchas, all covered in `render.yaml`:

1. **Root directory.** If the repo holds other projects, point the service at
   the folder containing `server.js`.
2. **PDF rendering.** Allocation letters and receipts render through
   `puppeteer-core` + `@sparticuz/chromium` — a Chromium build made for exactly
   this kind of constrained Linux host, so no cache directory or separate
   install step is needed. `src/services/pdfAdapter.js` picks this engine by
   **platform**, not `NODE_ENV`: Linux gets `@sparticuz/chromium`, anything
   else (local dev) gets full `puppeteer`, which lives in `devDependencies` and
   is never installed by Render's `npm ci --omit=dev`. `PDF_ENGINE=core|full`
   forces one path if you ever need to diagnose a deploy. If rendering does
   fail, PDF generation is the one thing affected — a payment is still
   recorded and the buyer still emailed, the receipt is simply missing.
   `RE_AUTO_RECEIPTS=false` stops it trying.
3. **The webhook URL.** Point Paystack at
   `https://<service>/api/webhooks/paystack`, or online payments never settle
   the schedule.

The Storage bucket needs no setup — `re-documents` is created privately on
first document generation.

**The frontend's API host lives in `frontend/config.js`.** Localhost keeps
pointing at a local server; everything else uses the production constant at
the top of that file.

**`frontend/vercel.json` also names that same backend origin**, in the
Content-Security-Policy header's `connect-src` (the frontend is deployed on
Vercel separately from the API, hence its own header config rather than
`server.js`'s helmet setup). A CSP that doesn't list the API's real origin
there blocks every fetch to it outright — the browser refuses the request
before it leaves the page, which reads as "the app is broken" with nothing
useful in the Network tab pointing at *why*. When the production domain
changes, `connect-src` in `frontend/vercel.json` needs the same update
`frontend/config.js` does — JSON has no comment syntax to leave a note
in-file, which is why this paragraph is where that note lives instead.

`connect-src` also names the **production Supabase project's origin**,
because `R.openRemoteFile()` fetches a signed Storage URL as a blob (so the
token never sits in a tab's address bar). Without it every document,
receipt and escrow-document download fails with "Failed to fetch" — which
it did, from the day `openRemoteFile` shipped until this host was added.
Moving to a different Supabase project means updating that entry too.
`server.js`'s own helmet CSP has the same `connect-src` entry, but it is built
from `SUPABASE_URL` at boot (`new URL(env.supabase.url).origin`), so it follows the
environment by itself. **`frontend/vercel.json` does not** — it is a static file
with the production project's origin written into it; changing the Supabase
project means editing it by hand (and `PRODUCTION_API` in `frontend/config.js`
if the API host moved). A project change that misses it breaks every document,
receipt and escrow download with "Failed to fetch".

## Before first use

1. Run every file in `migrations/`, **in numeric order**, in the Supabase SQL
   editor — `001_phase1_schema.sql` through the highest-numbered file present
   (`101_anonymise_deletes_pdfs.sql` as of this writing). Order matters: later files
   alter constraints and functions earlier ones created. `001` is
   self-contained — it creates the identity tables (`users`, `teams`,
   `team_members`) as well as the domain ones, so an empty project is all it
   needs. Every migration is idempotent and registers itself in
   `schema_migrations` (migrations/082, read by the admin Health tab), so
   re-running the whole set after a change is safe and is how you pick up a new
   Grants block.

   **Render deploys code, not schema. Apply new migrations to production by
   hand, before deploying the code that needs them.** Migrations
   **094 – 101** are in that position and must be applied to production
   manually, in order, first:

   | | adds | code that needs it |
   |---|---|---|
   | `094_payment_record_lock` | `re_record_manual_payment` | manual payments (falls back to the unlocked path until applied) |
   | `095_unit_block` | `re_units.block` | the units import (`POST /units/import` writes `block`) |
   | `096_escrow_tracking` | three escrow tables and triggers | the Escrow screens and API |
   | `097_branch_manager_role` | `branch_manager` role + `branch_permissions` | inviting and running branch managers |
   | `098_forecast_snapshots` | `re_forecast_snapshots` | forecast snapshots and the accuracy view |
   | `099_server_errors` | allows `app = 'server'` in `re_client_errors` | server errors in the admin feed (refused and swallowed until applied) |
| `101_anonymise_deletes_pdfs` | `re_anonymise_buyer` also clears every storage path and returns them | the end-of-retention deletion of a buyer's stored PDFs (until applied, `anonymiseDue` finds no paths to remove) |
| `100_ndpr_compliance` | consent + erasure columns on `re_customers`, the `erasure` approval type, the erasure functions, and a complete `admin_wipe_organization` | the buyer portal itself (`GET /portal/me` selects the new columns), erasure, campaign marketing opt-out |

   Migration `114_phone_normalisation` (phone columns, trigger and SQL reader) is also pending for production,
   apply it by hand before deploying; nothing breaks without it, the status simply is not stored.

   If the API returns `42501: permission denied for table re_projects`, the
   tables exist but `service_role` holds no privileges on them — re-run the
   whole set. See the Grants section in `docs/DATABASE.md`.

2. Open the app and **create an account** — you are signed in immediately and
   land on the dashboard. See "Sign-up and sign-in" for why there is no
   confirmation email to click.

`npm run token -- <uuid> <email>` still exists. It is a debugging tool now
rather than the way in — useful for the smoke test, or for signing in as a
user created directly in SQL.

## Testing and environments

```bash
npm test                # syntax + logic + schema; no network, no database
npm run test:schema     # migrations against a real in-process Postgres (PGlite)
npm run e2e             # payment flow in a real browser, against STAGING (own server)
npm run e2e:race        # two concurrent payments on one reservation, against STAGING
npm run test:e2e        # Playwright specs (sign-in, onboarding) against a running staging server
RE_SMOKE_TOKEN=<jwt> npm run smoke      # live acceptance sequence; localhost:4000/api by default
```

**The local `.env` points at PRODUCTION.** `SUPABASE_URL` there is the
production Supabase project, even with `NODE_ENV=development`. Anything that
writes — `npm run smoke`, a disposable account, a browser test, a script that
inserts rows — lands in real customers' data. **Never run a data-writing test
against it.** Use staging.

**Staging.** A separate Supabase project (`archta-staging`) whose credentials
are in `.env.staging` (git-ignored; do not copy any secret between it and
`.env`, and do not print its values). Apply every new migration to staging
before production. Start a server on it with the port and the cron set
explicitly:

```bash
PORT=4001 RE_DISABLE_CRON=true DOTENV_CONFIG_PATH=.env.staging node -r dotenv/config server.js
```

- `PORT=4001` because the everyday dev server is on 4000 and its `.env` is
  production; `.env.staging`'s own `PORT` must not be trusted.
- `RE_DISABLE_CRON=true` because `.env.staging` leaves it empty, and a staging
  server would otherwise schedule the 07:00 / 18:05 / hourly jobs.
- Values already in the environment win: the later `dotenv.config()` in
  `config/env.js` does not override them, which is what makes the line above work.
- Staging has no platform `PAYSTACK_SECRET_KEY` or `OPENAI_API_KEY`, so the
  Paystack reconciliation (scheduled or manual) has nothing to talk to unless a
  workspace saves its own key, and the brief runs rule-based.

`npm run e2e` and `npm run e2e:race` start their **own** server on 4001 with a
one-off `ADMIN_SECRET` (never written to a file), refuse to run if the URL is
the production project, if `.env.staging` is missing or if 4001 is taken, and
always tear down. `e2e:race` needs migrations/094 on staging. Playwright specs
use `tests/e2e/fixtures.js`, which keeps the page on the staging server and
fails the test if anything reaches :4000 or the production host.

**The disposable-account pattern** (for any test that needs a signed-in user):

1. Register `<tag>-<timestamp>-<hex>@example.com` with `POST /api/auth/register`
   (`accepted_terms: true`, password ≥ 9 chars — no confirmation step exists).
   For roles, `POST /api/re/settings/team` to make a team, then
   `POST /api/re/settings/team/invite` per role; an invitee who already has an
   account joins immediately.
2. Seed through the API, or straight into staging with the service client for
   tables the API cannot fill (the decision ledger, AI feedback).
3. **Tear down in the same session**, even if a step failed. Start the staging
   server with a temporary `ADMIN_SECRET` (at least 32 characters, in that
   process only — never in a file), then `DELETE /api/admin/users/:id` for each
   account. Delete non-owner members **first and the owner last**: deleting the
   last active member of a workspace wipes the whole workspace
   (`admin_wipe_organization`), which is what you want for the data. Then check
   that no user matching your tag and no team, project or customer rows remain.
4. A browser that signs in repeatedly spends the global limiter (600 requests /
   15 minutes per IP, 429 "Too many requests") quickly — reuse one signed-in
   session across viewports instead of logging in per page.

`npm run smoke` **refuses to run against a non-localhost URL** unless
`RE_SMOKE_CONFIRM` names the host *and* today's date, as `<host>:<YYYY-MM-DD>`.
It writes real rows — a project, five units, two buyers, a reservation and a
₦3.75m payment — so it belongs on staging, and pointed at production those land
in a developer's actual inventory and collected-this-month figure. The date is
part of the value so a confirmation left in a shell profile goes stale on its
own.

`test:schema` runs the migrations against PGlite — Postgres compiled to WASM,
so constraints, triggers and RLS are real — applies them twice to prove
idempotency, then asserts every column the application SELECTs by name exists,
and that the database itself refuses a double allocation, a replayed Paystack
reference, a second commission accrual for one payment, a second open promise
on one installment, a second receipt for one payment, an escrow over-release and
the other rules listed under "Rules the database enforces" — and, run as `service_role`,
the NDPR erasure functions and the admin wipe's coverage of every
`organization_id` table. **A new migration
file must be added to both file lists in `src/test/schema.test.js`.**

`npm test` covers what must not silently break: schedules summing to the exact
plan total in kobo, month-end clamping (31 Jan → 28 Feb), timezone
independence, `REINST-` references round-tripping through a UUID, HTML
escaping in generated documents, amounts in words rounding in kobo, CSV
quoting and BOM handling, Nigerian phone normalization, escalation thresholds,
the rule-based brief, the permission matrix (including that a branch manager's
toggles can never reach an owner-only or workspace-wide action), the payment
balance rules, the forecast and its exclusions, platform-key reconciliation
scoping and task idempotency, and the server-error feed's dedupe and no-throw
guarantees.

`npm run smoke` runs the acceptance sequence against a live server: project →
5 units → 2 customers → reservation with a 12-month plan → **second
reservation on the same unit rejected with 409** → payment settles installment
1 → brief generates → dashboard reflects it. It writes real rows named
`Test Estate <timestamp>` — point it at staging.

## Nothing is ever deleted

There is no hard delete anywhere in this API. A delete stamps `deleted_at`,
cascades to children through the explicit map in
`src/services/softDelete.js`, and the rows stay in the database and the audit
log permanently. `POST /api/re/recycle/:resource/:id/restore` brings them back.

**The live filter is applied in `middleware/orgContext.js`, not per query.**
`supabaseAdmin.from(t).select(...)` on any soft-deletable table comes back
already scoped to `deleted_at is null`. There are ~150 query sites and the
hundred-and-fiftieth is the one somebody forgets, so forgetting is not
possible. It touches reads only — writes address rows by id, and the restore
path has to be able to write to a deleted row.

`supabaseRaw` is the unfiltered client. `softDelete.js` is its only legitimate
caller.

Two tables have no `deleted_at` at all: `re_audit_log` and `re_notifications`.
A nullable column there would imply the evidence can be withdrawn.

**Embedded resources are not filtered** — `re_reservations(re_customers(...))`
scopes the reservations, not the nested customers. The cascade is what covers
that: deleting a buyer deletes their reservations, so a live parent with a
deleted child is not a reachable state. A future table that breaks that
assumption needs an explicit filter.

## Data retention, and what that means for a buyer's own data

**Superseded in part by "NDPR / NDPA — consent and erasure" below**, which is
the answer to the gap this section used to describe. What is written here about
soft delete is still true of every ordinary delete; erasure is the one separate,
owner-approved path that really removes data.

"Nothing is ever deleted" (above) is a data-integrity guarantee — a receipt or
an allocation letter must survive to settle a dispute years later — and it has
a direct consequence: `re_customers` rows, once created, are retained
indefinitely. A "delete" from the product's own UI is a soft delete; the row,
its name, phone and email stay in the database and in every backup, restorable
by design.

A developer operating in Nigeria is subject to the NDPA (Nigeria Data
Protection Act) the same way a GDPR-covered business is subject to the right to
erasure. That path now exists (below); until it is used, `re_customers` rows
are still retained indefinitely.

**Logs are a second place PII can end up, separately from the database.**
`re_notifications` intentionally records every email/SMS attempt including its
recipient (see "Nothing is ever deleted" above — it has no `deleted_at`), which
is the audit trail doing its job. Application logs (`console.error` and
friends, which end up in Render's log retention) are a different matter: a raw
driver error's `.detail`/`.hint` can quote an offending row's actual column
values verbatim, so error-logging call sites should log `err.message` (written
for a human, never carries row data), not the raw error object. This is why
`routes/webhooks.js`'s catch blocks do that rather than `console.error(...,
err)` — the pattern is deliberate, not incidental, and worth matching in new
code that logs a caught driver error.

**A server-side 5xx now reaches the admin dashboard's error view** (see
"Intelligence — who owns what"): `errorHandler.js` files it into
`re_client_errors` as `app = 'server'`, with the message only — never a raw
driver error or row data. Requires migrations/099; until it is applied the feed
stays as it was and Render's log stream remains the only record.

## NDPR / NDPA — consent and erasure

`migrations/100_ndpr_compliance.sql`, `erasureService.js`, `ndprPolicy.js`
(pure, unit-tested), `routes/erasure.js`. **The wording of `privacy.html` and
`terms.html` was not touched** — legal text is changed by whoever owns it.

**Consent.** On a buyer's first portal visit, and again whenever
`ndprPolicy.PRIVACY_NOTICE_VERSION` changes, `portal.js` shows an
acknowledgement screen *instead of* the account (link to `privacy.html`, a
checkbox, Continue). `POST /portal/consent` must name the version it was shown;
it records `re_customers.consent_given_at / consent_notice_version /
consent_source` (columns, not a table) and a name-free audit entry. The
portal footer and a "Your data" card link to the policy. The gate is a
frontend gate; the API does not refuse a buyer who has not acknowledged.
**Bump the version string when privacy.html changes in substance.**

**The flow.** Buyer asks from the portal (`POST /portal/erasure-request`) →
a pending `erasure` row in `re_approval_requests` → the owner approves or
rejects **with a reason** through the usual `POST /approvals/:id/approve|reject`
(`decision_reason`; a rejection's reason is shown to the buyer) → the owner opens
the **preview** (`GET /erasure/:id/preview`) → the owner carries it out
(`POST /erasure/:id/execute`, body `{confirm: true}`). Approving erases
nothing. All of it is `erasure.review`: **owner only**, and never a branch
manager's. A director sees that a request exists in the approvals queue and
nothing more.

**Two outcomes, chosen by the data (`ndprPolicy.decideMode`).**
- **Hard delete** — the buyer has no payments (live, voided or soft-deleted),
  documents (receipts, letters, deeds), escrow holdings or legal cases. The
  buyer, their reservations and everything under them are deleted, units they
  held are released, snag photos are removed from Storage after the database
  commit. (Escrow holdings and legal cases are retained records too — a
  conservative reading of the owner's rule, which named payments, receipts and
  letters.)
- **Partial erasure, then anonymisation** — anything else. Immediately: personal
  free text is scrubbed everywhere it lives (messages, activities, hardship and
  financing text, promise notes, scheduled messages — unsent ones cancelled —,
  community posts, portal notifications, survey comments, notifications, AI
  conversations and feedback, insights, briefs, tasks, agent logs, ledger
  entries), every portal link is revoked (`portal_token_version` bump),
  `marketing_opt_out` and `whatsapp_opt_out` are set (`campaignService`
  honours the first on every channel). **Identity (name, phone, email) stays on
  the financial record and existing receipt / allocation-letter PDFs are never
  regenerated, redacted or removed during retention.** `jobs/daily.js` → `erasureService.anonymiseDue`
  then runs `re_anonymise_buyer` once `erasure_anonymise_after` has passed:
  name "Erased buyer", phone and email cleared, payer name cleared on their
  payments, **and their stored files deleted** — receipts, allocation letters and
  every other `re_documents` file, escrow custodian files, snag photos. The
  function clears each storage path in the same transaction and returns the
  paths (migrations/101); `anonymiseDue` removes the objects from the private
  bucket *after* that commit and logs any Storage refuses (`files_failed` in the
  audit entry; the paths are ids, not personal data). The document rows stay, and
  a download of a cleared one answers "not generated". Amounts, dates and
  references never change.

**The retention period is a placeholder pending legal advice.**
`ERASURE_RETENTION_YEARS` (default 6, `config/env.js`) counted from the buyer's
most recent financial record (`ndprPolicy.RETENTION_BASIS`); both the number and
the starting point are untested assumptions. Nothing hard-codes it: the date is
computed in Node and passed to SQL. The preview says "a placeholder pending
legal advice" wherever it shows the period.

**The erasing is SQL, not Node.** `re_hard_delete_buyer`, `re_erase_buyer_partial`,
`re_anonymise_buyer`, `re_buyer_scrub` (and `re_buyer_scrub_preview`, which runs
the scrub and rolls it back, so the preview's counts are the real ones) are one
transaction each and run under `npm run test:schema`. They are SECURITY DEFINER
with execute granted to `service_role` only, because `service_role` has no
update/delete on several tables they touch. The hard delete re-checks the
footprint inside its own transaction; the preview may be hours old.

**The audit log keeps every entry.** A buyer's name, email and phone inside a
summary, metadata or undo snapshot become "buyer #<first 8 of the id>"; an undo
snapshot that held them is dropped and the entry stops being reversible. The
erasure's own entries carry counts and a mode, never a name (asserted in
`logic.test.js`).

**What the scrub cannot do** — and the preview says so: text not linked to a
buyer by a record is found by the buyer's full name, email and phone *as stored*
(names under 4 characters are ignored); a first-name-only mention is missed.
Backups and snapshots are not edited. Copies already sent to the buyer, and what
a payment processor holds, are out of reach.

**Execution is claimed first** (`re_approval_requests.executed_at`), so two
clicks cannot run it twice; a failure releases the claim. `execution_result`
holds counts only.

## Admin workspace wipe

`admin_wipe_organization` (migrations/039, replaced in 100) clears **every**
table carrying `organization_id`. The 039 version left 17 behind
(`re_decision_ledger`, `re_ai_feedback`, `re_ai_conversations`,
`re_ai_proactive_insights`, `re_approval_requests`, `re_reconciliation_runs` and
`_items`, `re_subscriptions`, `re_feature_events`, `re_client_errors`,
`re_recovery_playbook`, `re_developer_dna`, both template tables, `re_push_*`,
`re_sessions`): a foreign key either did not exist, was SET NULL, was nullable,
or cascaded from `users` only. It is SECURITY DEFINER and revoked from
`public`/`anon` (039 left it executable by anyone who could reach PostgREST).
**`schema.test.js` "wipe guard" reads the catalogue** and fails if a table with
an `organization_id` column is neither named in the function nor reached by a
NOT NULL ON DELETE CASCADE chain from one that is, then checks no table holds a
row for the wiped workspace. A new org-scoped table therefore means a line in
that function.

## Due dates are 18:00 Africa/Lagos

An installment due on a date is due by **6pm on that date**, close of business.
`src/services/overdueService.js` is the only place that decides it —
`overdueThroughDate()`, `isPastDue()` and `describeDue()` — and the sweep, the
brief, the alerts, the reminders and the promise tracker all read it from there.
`RE_DUE_CUTOFF_HOUR` moves it; there is one value for the whole workspace,
because two cutoffs is the same as none.

`jobs/daily.js` therefore runs **twice**: 07:00 for the brief and the alerts,
and 18:05 for a marking-only sweep. Without the evening run an installment that
missed its deadline reads as "pending" for another thirteen hours, and a rep
looking at the screen at 7pm is told the money is still coming.

Buyer-facing wording comes from `describeDue()` ("30 Jul 2026 by 6pm"), so
nobody is held to a cutoff they were never told.

**Known gap — the buyer portal does not use `describeDue()`.** `portalService`
and `portal.js` show due dates as bare dates, without "by 6pm". A buyer reading
the portal is therefore not told the cutoff the system applies; the emails and
SMS that go through `describeDue()` are. Not fixed — flagged.

## Rules the database enforces, not the code

Unique partial indexes, a function and triggers, because the application must
not be the only thing standing between a developer and these. Eleven, in
the order they were added:

1. **one live reservation per unit** (double allocation) — `001`, `005`
2. **one payment per Paystack reference** (webhook replay) — `001`, `005`
3. **one commission accrual per payment** (paying a rep twice) — `005`
4. **one open promise per installment** (a promise stack instead of a latest word) — `003`
5. **one receipt per payment** (two receipts for one ₦5m transfer) — `003`, `043`
6. **one allocation letter per reservation** (three letters, disagreeing) — `004`, `043`
7. **one active plan per reservation** (two schedules counting the same debt) — `005`
8. **one reallocation per overpaid payment** — `007`: the same credit spent onto
   two installments by two concurrent clicks
9. **one payment per idempotency key** — `087`
10. **manual payments never exceed the plan balance, under a per-reservation lock** — `094`
    (`re_record_manual_payment`; see Payments)
11. **escrow releases never sum past the amount held** — `096` (trigger; see
    Escrow tracking, which also lists the other escrow invariants)

The same family, smaller: one approved and one pending hardship request per
reservation (`030`), one active legal case per reservation (`033`), one handover
checklist per reservation (`035`), one joint-sale record per reservation (`059`),
one open AI task per title (`013`), one forecast snapshot per workspace +
project + period + day (`098`).

**Every unique index here carries `deleted_at is null`** (migrations/005).
Without it a soft-deleted reservation would block its unit forever, and a
deleted allocation letter would make a replacement impossible. `npm run
test:schema` asserts both that double allocation is still refused and that a
soft-deleted reservation releases the unit — that pair is the regression to
watch if the predicate is ever touched.

An overpayment (`re_payments.overpayment`, `migrations/004`) is real money
already recorded, not yet assigned. Moving it onto a different installment
(`POST /payments/:paymentId/reallocate`) writes a **new** payment row rather
than editing the old one — the paid history stays exactly as it happened —
but marks it `reallocated_from_payment_id` so `commissionService` does not
pay the rep twice on the same transfer, and so every "total paid" sum
excludes it rather than counting that money a second time.

Regenerating any document is still fine — it rewrites the same row and the same
storage path. What rule 6 forbids is a second row, i.e. a second letter with
its own reference number.

## Renegotiating a plan

`POST /api/re/reservations/:id/restructure` supersedes the current plan and
builds a new one for the remaining balance. The old plan and its paid rows stay
exactly as they were, because the buyer's receipts refer to them; its unpaid
rows are set to `waived` so they stop counting as owed.

The new plan's `total_amount` is the **balance**, not the contract value —
`installmentService` guarantees the schedule sums to the plan total to the kobo
and that invariant is worth more than field convenience. The contract survives
as `original_total_amount = carried_amount_paid + total_amount`. Read contract
value through `restructureService.contractValue()` so nothing has to know
whether a plan was ever restructured.

## Rental tenancies

A reservation is `property_type`: `off_plan` (default), `outright` or
`rental` (migrations/006). Existing reservations were backfilled to
`off_plan`, so nothing already in the product changed shape.

**A rental's monthly-rent schedule is an installment plan, not a new
concept.** `total_amount = monthly_rent × duration_months`,
`number_of_installments = duration_months`, `frequency = 'monthly'` —
`installmentService` builds it unmodified, which is why rentals needed no
change to the plan or schedule tables at all, only to the reservation
(`tenancy_start_date`, nullable `tenancy_end_date` for an open-ended lease).

**Renewal is restructuring's sibling, not its reuse.** Both supersede the
expiring plan and create a new one (`uniq_re_active_plan_per_reservation`,
migrations/005, allows exactly one active plan either way), but a renewal
carries forward **nothing** — no balance, no `original_total_amount` — because
it is a fresh lease term, not a renegotiation of an existing debt. Paid rows,
their receipts and the whole prior schedule are left exactly as they were.
`rentalService.renewTenancy()`; `POST /api/re/reservations/:id/renew-tenancy`.

**60 days before `tenancy_end_date`, the morning job files a task** (`source:
'ai'`, same as every brief recommendation) asking whether to renew or end the
tenancy — `rentalService.checkTenancyRenewals()`, run once for every org
alongside the other 07:00 sweeps. It never renews anything itself: every AI
output here is a proposal a human acts on, and extending a lease is a
commercial decision, not a reminder.

The brief tells a tenant 30 days late on rent apart from a buyer who missed an
off-plan installment — "rent", not "installment"; "Tenancy Agreement", not
"Contract of Sale" — via `aiBrief.termsFor()`, read from `property_type` on
each row. Both the rule-based fallback and the OpenAI system prompt carry the
same distinction, so a model outage does not change which noun a tenant reads.

## Payments

Paystack references are namespaced `REINST-<schedule-uuid>-<timestamp>`. The
schedule id is itself a UUID containing `-`, so references are parsed by
pattern, never by splitting on the delimiter.

`handleRealEstateCharge(event)` returns `false` for references it does not
own, so `routes/webhooks.js` can be shared with another product on the same
Paystack account without a second endpoint.

Which Paystack account a given payment actually settles into — the platform's
or a workspace's own — and how the shared webhook verifies either, is covered
in "Per-workspace credentials" above.

**Money arrives by two doors and both call the same thing.** A recorded bank
transfer and a Paystack webhook both end in
`paymentEvents.onPaymentRecorded()`, which accrues commission, renders the
receipt, emails the buyer, closes any open promise, winds back escalation and
writes the audit entry. Nothing in that file throws: the payment is already in
the database, and a failed PDF must not turn a recorded ₦5m into a 500 and a
retried double payment.

Imports are the exception — `routes/imports.js` deliberately does **not** call
it. Emailing 400 buyers a receipt for money they transferred last year is the
worst possible first impression of a product that talks to your buyers for you.

**A payment can be voided, never deleted or edited.** `POST
/api/re/payments/:paymentId/void` (owner or sales director only, `migrations/008`) marks a
wrongly-entered payment `voided_at`/`void_reason` — the row, its amount and its
timestamp stay exactly as originally entered, because it is still a financial
fact, just no longer a live one. Voiding recomputes the installment it applied
to (`paystackService.applyPaymentsToSchedule` is bidirectional for exactly
this: a schedule row can drop back out of `paid` to `pending`/`overdue`, the
one case where a payment's effect is ever removed) and voids the commission it
earned, if any. Every place "how much has this buyer paid" gets computed —
`applyPaymentsToSchedule`, `initInstallmentPayment`'s outstanding-balance
check, `recordManualPayment`/`reallocateOverpayment`'s overpayment math,
`receiptService`/`portalService`'s totals, `restructureService`'s carried
balance, the dashboard and reports — filters `voided_at is null`. The
`GET /payments` ledger and the CSV export deliberately do not: a voided entry
stays visible there, dimmed, next to the correction, because a complete record
is the point.

**Manual payments are recorded under a per-reservation lock
(migrations/094).** `POST /payments/:scheduleId/record` calls the database
function `re_record_manual_payment`, which takes `pg_advisory_xact_lock` keyed
on the **reservation**, computes the balance, checks the amount and inserts —
one call, one transaction. It has to be one call: supabase-js talks to
PostgREST, where each call is its own transaction, so a lock taken in one is
gone before the next runs, and two concurrent requests used to both pass a
check-then-insert (two ₦1.5m entries against a ₦2m balance). The lock is a
database lock because the API runs as several processes.

The over-balance check is against **what the buyer still owes on the whole plan**
(every non-waived installment's `amount_due` minus its live payments, floored at
zero per installment) — not against the one installment. So overpaying an
installment is allowed up to the plan balance and the excess is recorded as
`overpayment` for reallocation, and a payment onto an installment that is
already fully paid is accepted as an overpayment while the plan still has
balance. The refusals, both a 400 with `code: 'BALANCE_EXCEEDED'`:
"Amount exceeds outstanding balance of ₦X" (X in naira, two decimals) and, when
the plan's balance is exactly zero, "This installment is already fully paid."
The buyer screens show the Record button of a fully covered installment
disabled (dimmed, no pointer events, tooltip on the wrapper) rather than
hidden — inside the folded "paid installments" list, once expanded.

**The Paystack webhook does NOT use the lock.** `handleRealEstateCharge`
records the payment Paystack already settled, keyed by its unique reference
(`uniq_re_payments_paystack_reference`); the money has moved, so refusing it for
exceeding a balance would lose a real payment. Replays are the database's job.
Until migrations/094 is applied, `recordManualPayment` falls back to the old
unlocked check-then-insert path (`isMissingFunction`), so nothing breaks — the
race just returns.

## Phone numbers

**One reader, everywhere: `frontend/phone.js`** (`parsePhone`, `toWhatsAppDigits`, `toE164`,
`samePhone`). It is a browser script and a Node module at once — `index.html` loads it before
`realestate.js`, and `src/utils/phone.js` just re-exports it — so the form, the import preview, the
API, the send and the duplicate check cannot disagree. Do not write a second parser; extend that file.
It used to be five (`waNumber`, `wizardPhone`, `simpleImportService.normalizePhone`,
`notificationService.normalizeNigerianPhone`, `contactChangeService.normalisePhone`), and the loosest
accepted any 13 digits beginning 234 (its only test was the length). Those names still exist and are
now one-line wrappers.

**The rules.** Nigerian: valid only as `234` + 10 digits, the first of the ten 7, 8 or 9, written as
`0803…`, `803…`, `+234…`, `234…`, `00234…`, `234(0)803…`, with spaces, dashes, dots and brackets
ignored. Anything Nigerian-shaped that fails (12 digits, 14 digits, a 6xx number) is **invalid**, never
"international". Other countries are accepted but **only when written with `+` or `00`**, 9–15 digits in
total, and are marked *international, not verified*. A digits-only number that is not Nigerian-shaped is
invalid on purpose: `70312345678` is a Nigerian typo, not Russia. A bracketed `(0)` after a stated country
code is dropped for any country (`+44 (0)7700…`). Provider-supplied numbers (Meta's `wa_id`, always
country code + number) are read with `{ trustedInternational: true }`.

**What is stored** (migrations/114; `phone_e164` is also added by 115 — either may run first):
`re_customers.phone` is **exactly what was entered and is never rewritten**; `phone_e164`
(`+2348031234567`, NULL unless valid) and `phone_status` (`valid_ng` | `international_unverified` |
`invalid`, NULL = no number) sit beside it. **A database trigger derives both from `phone`**
(`trg_re_customers_phone_derive`, BEFORE INSERT OR UPDATE OF phone, using `re_phone_parse`, an SQL port
of `parsePhone`), so no write path can forget, and the application never writes either column.
`schema.test.js` runs the SQL port and `parsePhone` over 4,000+ inputs and fails if they disagree —
**change `frontend/phone.js` and `re_phone_parse` together** (a new migration, not an edit of 114).
The trigger clears both for an anonymised buyer. `utils/phoneState.js` names the three states for code.

**Sending.** `notificationService` resolves every recipient through the reader: a number that is not
valid is **never sent to** — the attempt is logged `skipped` with `invalid phone number: <reason>` — and a
blank one is skipped silently as before. **Matching.** Duplicate detection compares the normalised form
(the wizard's existing-buyer check, the history import's `phoneKey`, the bot's inbound match — by `phone_e164`, with the reader
confirming each candidate, and the old last-ten-digits text match kept only for buyers not yet backfilled —, the
portal's "already your number" check); the history import used to compare the last ten digits of
whatever was typed. A number with no normal form matches nothing. **Showing.** The import preview names
the reason per row and counts international numbers; the buyer profile shows a warning for an invalid
number and a note for an international one; the WhatsApp link is offered only for a sendable number.
Adding a buyer with an invalid number still saves (a rep must not lose the record) and says so.

**Existing rows are a one-off, not a migration.** `scripts/one-off/2026-12-phone-normalise-1-preview.sql`
(read-only: counts by outcome, shared numbers, every invalid number masked to its last four digits, and
a TOKEN fingerprinting the numbers read), `-2-apply.sql` (refuses without the pasted token or if any
number changed since; one transaction; per workspace; writes only `phone_e164`/`phone_status`, never
`phone` or `organization_id`, checked by fingerprints before and after; idempotent), `-3-verify.sql`.
Run from the file, not saved as snippets; `schema.test.js` runs all three. Until applied, rows from
before 114 carry NULL and everything still works, because sending and matching parse `phone` itself.

**Known limits.** The reader has no country-code table, so `+80312345678` is "plausible"; a Nigerian
number written without its zero *and* with a typo can still be a valid-looking different number;
Termii's handling of international numbers is unverified; `search.js` still matches on the typed text
(digits only), not `phone_e164`; non-buyer numbers (lawyer, contractor, agent, project, workspace
phones) are free text and are not validated.

## Units

`re_units.block` (migrations/095) is optional free text — "Block C" in
"Block C, Unit 12". It is descriptive only: `unit_number` stays the unit's
identifier within its project, and `block` carries no index or uniqueness rule.
The units import wizard maps a `block` column to it.

## Escrow tracking (migrations/096)

**Tracking only. Archta never receives, holds, transfers or controls funds.**
It records money a buyer paid into a third party's custody (a lawyer, a
solicitor, another custodian) and the releases the custodian later made.
Nothing in `escrowService.js` or the migration touches Paystack or a bank, and
`frontend/terms.html` states that Archta is not an escrow provider — that has
to stay true, so any change here that moves, instructs or confirms movement of
money is out of scope by definition.

Three tables, all `numeric(14,2)`, all soft-deletable and cascaded explicitly in
`softDelete.js` (reservation → holding → releases and documents):
`re_escrow_holdings` (one custodian holding, always against a reservation),
`re_escrow_releases` (partial releases are several rows) and
`re_escrow_documents` (custodian confirmations and proofs of release, stored in
the private `re-documents` bucket through `documentStorage.uploadPrivateMedia`;
a link table, so they never appear on the Documents screen).

**Triggers enforce the rules, not the code** (the escrow release cap is one of
the database-enforced rules below): live releases never sum past `amount_held`;
`amount_held` cannot be lowered below what has been released; a holding's
`status` and `released_total` are *derived* by trigger from its releases
(whatever a caller writes is overwritten); a release's facts are immutable; the
holding's reservation belongs to the same organization. The release trigger
takes a row lock on the parent holding, so two simultaneous releases serialize.

**Releases are void-only**, the same rule `re_payments` follows: a mistaken
release is voided with a reason, one-way, never edited or deleted.

**Permissions.** `escrow.read` is every role, each narrowed — a Sales Executive
sees holdings on their own reservations (`salesRepIdsFor`), Documentation sees
every naira figure as `null` and is refused the custodian's files (which carry
amounts) via `financial.view`. `escrow.manage` (record, edit, release, void,
upload) is owner and sales director, and a branch manager only with the
`escrow` toggle. Screens: `#/escrow` (sidebar, `R.screens.escrow`), an escrow
summary in the buyer drawer, and "Held in escrow" markers on payment rows.

## CSV import wizard

Four steps in one modal — **Upload → Map columns → Validate → Import**
(`screens.js`, styles under `.wz-*`) — for buyers and for units.
The browser previews and validates first, but none of that is trusted:
`POST /api/re/customers/import` and `POST /api/re/units/import` (both
`imports.write`, rate-limited) re-validate every row through
`simpleImportService.js` and skip a bad row with a reason instead of failing
the batch. It is pure (no database, no Express; paging helpers take the query as
a function) so `logic.test.js` ("CSV import wizard") tests the rules directly.
Limits: 5,000 rows, Nigerian phone numbers normalised to `234` + 10 digits, the
unit `block` column mapped to `re_units.block`.

It is the **simple, contact-list import**. The older Import CSV
(`routes/imports.js`, mounted at `/api/re/imports`) is the full-history one —
buyer + unit + plan + amount paid to date — and is unchanged; the two coexist.
The wizard creates buyers and units only — no payments. `routes/imports.js`
deliberately does not call `paymentEvents.onPaymentRecorded` for the reason given
under Payments (no receipt emails for last year's money).

## Mobile

All in `realestate.css` / `realestate.js` / `index.html`.

- **Drawer, ≤ 820px.** The sidebar becomes a slide-in drawer over the content
  (`.sidebar.is-open`, a scrim, `openSidebar()` / `closeSidebar()`); the
  hamburger (`#btn-menu`) shows, the date line hides, grids collapse to one
  column, the page goes full-width, and form controls get touch sizing.
  Closed by the scrim, the × in the drawer, Escape, or navigating anywhere.
- **Bottom nav, ≤ 640px.** Five items — Dashboard, Buyers, At Risk, Payments,
  Tasks — fixed above the safe-area inset. Everything else (Reports, Settings,
  Units, Intelligence…) lives only in the drawer, so the hamburger stays. It is
  app navigation: `syncBottomNav()` shows it only while the signed-in shell is
  visible and never on an auth route. Content padding and toasts clear it.
- **Bell.** `#btn-notifications` is an inline-SVG outlined bell (never an emoji)
  with an unread badge; its dropdown is 320px wide, capped at the viewport minus
  24px. On a phone, focusing the search field hides the rest of the top bar
  (date line, bell, sign out) so search can use the whole width. The buyer
  portal has its own copy of the bell (`portal.html` / `portal.js`), also SVG.
- **Chat button.** The Archta Intelligence bubble is fixed bottom-right and, at
  ≤ 640px, sits above the bottom nav; the chat panel becomes a bottom sheet
  (72vh, full width).

## V2 — what this product actually is now

This used to be a single-AI-worker v1 (the daily brief, plus drafted
follow-ups, with agents, orchestration and Legal explicitly listed as NOT
being built). That list is gone because everything on it now exists and is
production code. **`docs/AI_WORKFORCE.md` is the source of truth for the
agents architecture** — read it before touching `dealManager.js` or any
`src/services/*Agent.js` file. In outline:

**The Deal Manager (`src/services/dealManager.js`) orchestrates five
specialist agents**, run from `src/jobs/daily.js`: Collections Agent
(escalation ladders, promise-to-pay tracking), Sales Agent (lead nurture,
site-visit scheduling), Document Agent (allocation letters, signature
chasing), Finance/Reporting Agent (investor summaries, cash-flow
projections) and Market Intelligence Agent (price trends, demand signals).
A sixth, Scheduling Agent, is in `docs/AI_WORKFORCE.md`'s own table but not
yet built. Every agent output is still a proposal by default, same rule v1
always had — a workspace opts into an agent actually SENDING by configuring
WhatsApp under Settings; without that, every agent still runs but only ever
produces tasks and brief items. `dealManager.clearance()` is what an agent
checks before acting, every time: WhatsApp configured, buyer hasn't opted
out, no human already handling this conversation, nothing already sent
today — checked fresh per action, never cached.

**Beyond the agents, this is now a considerably larger product than the
original installment-sales core.** Payment pause / hardship requests and
bank financing are both real buyer-submitted, staff-reviewed request flows
(see "Roles and permissions" above for exactly who may decide each);
`restructureService.js` renegotiates a plan directly, no review step of its
own. `jointSaleService.js` splits a unit's commission across co-selling
reps. `legalCaseService.js` tracks a case as a human decision, never
automatic. `campaignService.js` sends bulk email/SMS/WhatsApp to a chosen
slice of the buyer list with per-recipient delivery tracking.
`communityService.js` is a buyer forum scoped to one project. Construction
milestones and rental tenancies (see "Rental tenancies" above) are both
first-class reservation shapes. `routes/admin.js` is a platform-operator
dashboard gated by its own shared `ADMIN_SECRET` — entirely separate from a
workspace's own staff accounts and RBAC.

**An intelligence layer sits on top of all of it.** Archta Intelligence
(`aiAssistantService.js`) is a conversational assistant answering questions
over a workspace's own data, buyer identities tokenized before anything
reaches OpenAI (see that file's own header). The Decision Ledger
(`decisionLedgerService.js`) compares every AI recommendation against what a
human actually did and, where a real outcome follows, closes the loop — the
override rate and its real-world performance are visible for the first
time. `reconciliationService.js` matches Archta's own payment ledger against
Paystack's transaction list or an uploaded bank statement.
`approvalService.js` is a unified queue across the product's sensitive,
role-gated decisions.

Still true, and still the whole point: **every AI output a human can act on
remains a proposal, never an autonomous decision.** What changed since v1 is
how much of the operation now has an agent proposing something at all, not
who gets to say yes.

## Intelligence — who owns what

`#/intelligence` (`R.screens.intelligence`) is one screen, three kinds of read.
Top to bottom: the **revenue forecast** (see "Predictive revenue intelligence"
below; `forecast.read`), then two workspace-wide sections shown **only to the
owner and sales director**, each requested only when the role holds its
permission (the server re-checks): **Recommendations: followed or overridden**
(`GET /analytics/decision-ledger`, `analytics.decisionLedger`) and **How Archta
Intelligence answers were rated** (`GET /ai/feedback/summary`,
`ai.feedbackSummary`). A Sales Executive sees the forecast for their own book and
neither section; Collections and Documentation see none of the screen's
content. Both sections have an empty state below `outcomeService.MIN_SAMPLE_SIZE`
(5) rather than a rate computed from almost nothing.

| Service | Owns |
|---|---|
| `forecastService` | the revenue forecast, scenarios, snapshots, accuracy; also the owner-only AI sales forecast on Reports |
| `defaultRiskService` | a 0–100 default-risk score per *reservation* (higher = riskier), recomputed after each payment |
| `creditScoreService` | a 0–100 credit score per *buyer* (higher = safer): payment consistency, promise reliability, response, and so on; feeds the forecast's per-buyer probability |
| `behavioralFingerprintService` | a per-buyer behaviour profile from existing data; null below a minimum sample |
| `outcomeService` | `re_action_outcomes` — what happened after each action (paid within 24h/7d/30d, no response); `MIN_SAMPLE_SIZE`, `NO_RESPONSE_WINDOW_DAYS` |
| `decisionLedgerService` | `re_decision_ledger` (migrations/089) — each recommendation compared with what a human did, closed in place when an outcome follows; override rate and how overrides performed |
| `approvalService` | `re_approval_requests` (migrations/092) — one queue of the sensitive, role-gated decisions; it records, it never decides (hardship, financing, restructure and bulk-waive services still own the real state change) |
| `reconciliationService` | Archta's payment ledger against Paystack's transaction list, or an uploaded bank statement CSV (migrations/091) |
| `aiEvaluationService` | does Archta Intelligence answer *correctly*: runs `tests/ai-evaluation/cases.js` against a synthetic sentinel workspace, from the admin dashboard |

**Instrumentation never throws.** `outcomeService`, `decisionLedgerService` and
`approvalService` sit beside real business actions; a lost row must not turn a
recorded payment into a failed request.

**Reconciliation runs daily as well as on demand.** `jobs/daily.js` calls
`reconciliationService.runScheduledForOrg` in each workspace's turn of the 07:00
job — the same Paystack reconciliation as Reports → Reconciliation, over the last
7 **complete** days (ending yesterday, Lagos, so a payment whose webhook is still
in flight is never called unrecorded), for any workspace with a Paystack key,
its own or the platform's; a workspace with neither is skipped silently.
Bank-statement uploads stay manual. Each mismatch becomes one `source: 'ai'` task
(amount mismatch / "not recorded in Archta" / "not found at Paystack", titled by
the Paystack reference), and the same mismatch is **never filed twice**: the
windows of consecutive days overlap, so a task with that title in *any* status —
a done or dismissed one too — blocks a new one. At most 25 are filed per
workspace per run; the rest follow on later mornings. A failure is caught per
workspace and never stops the rest of the job. It only proposes — it never
changes a payment.

**Platform-key scoping (a security fix).** With the *platform's* Paystack key the
transaction list is every workspace's, so each workspace's reconciliation
keeps only transactions that are its own recorded payments or name one of its
own installment schedules (`reconciliationService.filterToOrg`). Without it,
every other workspace's payments read as "Paystack has a payment Archta never
recorded" — a cross-tenant leak once turned into tasks. A workspace with its
*own* key is not scoped: everything on its account is its own, so its unmatched
transactions are legitimate. Both cases are tested.

**Server errors reach the admin error feed.** `errorHandler.js` files every 5xx
into `re_client_errors` (the table the admin dashboard reads) as `app = 'server'`
(migrations/099), through `clientErrorService.reportServerError`. Stored: the
status and `err.message` (emails and long digit runs masked), the matched route
*pattern* (`POST /api/re/payments/:paymentId/record`), organisation and user ids
— never the stack, a driver's `details`/`hint`, or the raw URL. It is
fire-and-forget and never throws. Identical (route, message) errors are written
once per 10 minutes, and across all errors at most 30 rows per 10 minutes, both
in memory per instance, so a failing route cannot flood the table. Until 099 is
applied the insert is refused and swallowed.

## Predictive revenue intelligence

`#/intelligence` answers one question: how much cash can this business
realistically expect to collect, from which projects, and when can it commit
it to construction. It is `forecastService.js` extended, not a second service,
and it is **rules, no AI call** — nothing here needs `OPENAI_API_KEY`.

**Three figures, never merged.** *Scheduled* is what the active plans say falls
due in a month (a fact about the contract). *Expected* is the probability-
weighted cash the model thinks will arrive (an estimate; for the current month
it is cash already collected plus the weighted remainder). *Actual* is real,
live payments. **Overdue is its own stock** (past due today, net of
part-payments) and is never inside any future month's scheduled figure;
*projected recovery* is the estimated share of it collected in the window, and
sits inside expected. An outstanding balance is never presented as income.
Excluded everywhere: waived installments, voided payments (`voided_at`),
superseded plans (only the one active plan per reservation counts), cancelled
reservations. Reallocation rows are credit moved, not new cash — they reduce
what an installment still owes but are not counted as collected twice. A cancelled
reservation's real payments still count as *actual*: the cash did arrive.

**One ledger, many views.** `buildRevenueModel` builds a per-reservation
ledger in integer kobo; the workspace, project, rep, buyer, own-scope and
snapshot views are all sums over it, so a project can never disagree with the
total (asserted to the kobo in `logic.test.js`). Money goes through
`utils/money.js` (`toKobo`/`toNaira`); leaves are rounded as differences of
rounded cumulatives.

**The model.** Per-buyer on-time probability reuses the stored behaviour
signals instead of recomputing them: `creditScoreService.computeFromHistory`
(default events ÷ resolved installments), capped by the stored credit tier,
`default_risk_score` and `promise_reliability_score`, and shrunk toward the
workspace's pooled on-time rate so three good payments never read as
certainty. The share that misses its date becomes overdue and is recovered by
an age-decaying hazard (`RECOVERY_BY_AGE`), tilted by the last 90 days of
`re_action_outcomes` (`paid_within_*` raises it, `no_response` lowers it).
**The 60% cap is on the cumulative share**, not the monthly rate: across the
whole window no more than 60% of any overdue balance counts as recovered,
unless this workspace's own history (20+ samples of late money coming back)
supports more, to a ceiling of 90%. Scenarios: base; best (every buyer follows
their best run of three installments, faster recovery); worst (the larger of
the buyer's and the workspace's miss rate persists, minimal recovery). **The
constants are documented heuristics, not fitted values** — the accuracy view
exists so they can be tuned.

**Data sufficiency.** Predictive mode needs 10+ buyers with 3+ completed
months of resolved history. Below that the same code runs with P(on time)=1
and no recovery, which is exactly the contractual schedule, labelled "Based on
contractual schedule only", with no confidence figure and best = worst = base.
Every answer says how many payments and buyers were used.

**Snapshots and accuracy (`migrations/098_forecast_snapshots.sql`).**
`re_forecast_snapshots` is one row per workspace + project + period +
generation day, taken on the first view of each day (`getRevenueForecast` /
`getRevenueForecastSummary`) and by `jobs/daily.js` on the 1st (Lagos). The
unique index is what makes "once a day" true under a race: the service inserts
and reads `23505` as "already taken" (PostgREST cannot upsert onto a partial
index). **Actual collections are deliberately not stored** — `re_payments` is
the source of truth and a stored copy would go stale the moment a payment is
voided. A month's forecast is the **last snapshot taken on or before its first
day** (anything later is hindsight), and a variance exists only for a
*completed* period: `isPeriodComplete(period_end, today)` is the single guard.
The view needs 2+ completed months with a snapshot, and flags "overestimated in
4 of the last 6".

**Who sees what.** `GET /api/re/reports/revenue-forecast` (3/6/12 months,
`project_id`), `/revenue-forecast/accuracy`, `/revenue-forecast/summary` (the
dashboard card). `forecast.read` is owner, directors and Sales Executives;
`forecast.accuracy` is owner and directors (it reads whole-workspace snapshots,
from which one rep's slice cannot be rebuilt); a Branch Manager gets both with
the Branch reporting toggle. A Sales Executive gets the same arithmetic over
their own reservations only (`salesRepIdsFor`, never `sales_rep_id = userId`)
and no rep breakdown. Buyer rows and the overdue buyer table need
`financial.view`. Contractor outflows (net cash to commit to construction)
need `contractors.manage`. Collections and Documentation hold none of
`forecast.*`, so Documentation never reaches a naira figure here.

**Reports no longer shows a second forecast of cash.** The owner-only AI sales
forecast card keeps completion dates, default risks and recommended actions;
its three projected-collections tiles were replaced by a link to Intelligence,
so there is one forecast of cash on screen. `GET /reports/forecast` still
returns `projected_collections_3mo` — nothing displays it.

**Known limits.** The model is built from every live payment in the workspace
on each cache miss (30s per org, in-process, so per instance); that scales with
payment count. Nothing is calibrated against outcomes yet. Escrow funds are not
excluded from expected collections (escrow, migration 096, is untouched).

## Service worker

`frontend/service-worker.js` caches the app shell (HTML, CSS, JS) **cache-first**
for offline use and a Sales Executive's own data (buyers, reservations, units)
network-first, falling back to cache. Everything else passes straight through.
Because the shell is cache-first, **a deployed fix is invisible to anyone with
the old cache until the version changes**: bump `SHELL_CACHE` in the same change
as *any* edit to application JavaScript or CSS (`realestate.js`, `screens.js`,
`realestate.css`, `portal.*`, the HTML shells). The current value is
**`archta-shell-v23`** (it moves with every frontend change; the file is the truth); `DATA_CACHE` (`archta-data-v1`) changes only if the
cached data shapes do. Old caches are deleted on activate.

## Frontend gotchas that have already bitten once

**`[hidden]` needs the `!important` rule at the top of the stylesheet.** The
browser hides `[hidden]` elements through its own stylesheet, and *any* author
`display` declaration beats a UA one — specificity does not enter into it. So
`.gate { display: grid }` on `<main class="gate" hidden>` left the sign-in page
fully visible, stacked above the app shell in one 200vh document. Every
show/hide in this app uses the attribute, so that rule is load-bearing. Do not
give a hideable element a `display` value expecting `hidden` to win.

**Re-rendering must not scroll.** `renderRoute` compares a route *signature*
(name + params + query) and only blanks to a skeleton and jumps to the top when
the screen actually changes. Every mutation calls `reload()`, and on the
payments screen that used to mean clicking "Record" on row 40 and being returned
to row 1.

**Phone numbers go through `R.waLink()`.** `wa.me` needs `234803…` with no
leading zero; stripping non-digits from `08031234567` produces a link WhatsApp
opens and then rejects.

**Downloads go through `R.openFile()`,** which clicks a real anchor. Mobile
popup blockers drop `window.open` when the call is an `await` away from the tap
— and every one of ours is, because the signed URL has to be fetched first.

## Design

A light page with one dark column: warm limestone paper, a deep-navy sidebar,
and one teal accent — a records office rather than a SaaS dashboard. The product
holds other people's money and is buying trust, so restraint is the design. All
tokens are in `frontend/realestate.css` §1 (`:root`):

| token | value | role |
|---|---|---|
| `--bg` / `--bg-2` / `--bg-3` | `#EEEAE2` / `#E7E2D8` / `#DFDACD` | the page, warm limestone (deliberately not cream) |
| `--panel` / `--panel-2` / `--panel-3` | `#FBF9F4` / `#F2EFE7` / `#E9E4D8` | cards and raised surfaces |
| `--text` / `--text-dim` / `--text-faint` | `#1D1B17` / `#4A463D` / `#8B8577` | type |
| `--line` / `--line-strong` | `#DFDACB` / `#CBC4B0` | rules |
| `--accent` / `--accent-2` | `#1E4F63` / `#163B4B` | **the one working accent** — deep, desaturated cyanotype teal; primary buttons, links, active states |
| `--accent-soft` / `--accent-faint` | `#E4EEF1` / `#EFF5F6` | accent washes (info notices, the current row) |
| `--sidebar-bg` / `--sidebar-active-bg` | `#0B1F2E` / `#1A4A63` | the one dark surface: sidebar and the sign-in gate's brand panel (deep navy, matched to `sup.png`) |
| `--moss` / `--danger` / `--warn` | `#2F6B45` / `#B23A24` / `#96631C` | money in or healthy / late or destructive / caution (each with a `-soft` wash) |
| `--gold` / `--gold-deep` | `#C9A45C` / `#8A6526` | survives as exactly two things: the ◆ mark and the daily brief card's stamp — never a background wash |

Type has three faces, each with one job: **Archivo Black** (`--display`) for
page titles and headline moments only, **Public Sans** (`--sans`) for everything
else, **IBM Plex Mono** (`--mono`) for every figure so a column of naira lines
up on the comma. Radii are small and architectural.

Colour carries state and nothing else: **moss** for money in, **clay** (the
`.clay` / `tone: 'clay'` classes, rendered with `--danger`) for what is late,
dim for everything merely true. Naming debt to flag: the `tone: 'gold'` /
`.stat-value.gold` class now renders the **teal accent**, not gold — it is the
old name for "the highlighted figure". The sidebar scrim still uses an indigo
tint left over from the previous palette.

No glassmorphism, no stacked gradients, no neon, no floating robot. The buyer
portal links the same stylesheet, so it is recognisably the same company.

## Product decisions

Recorded so they are not relitigated by accident:

- **Escrow is tracking only.** Archta never receives, holds, transfers or
  controls funds; it records a custodian's holding and releases. `terms.html`
  says Archta is not an escrow provider and the product must keep that true.
- **Multi-branch is one level: a group above its branches.** Each branch is a
  self-contained workspace; the parent sees consolidated reporting by
  permission, never by merging the branches' data.
- **Branch managers are a full team invite with branch-scoped permissions the
  owner configures** (base set + whitelisted toggles). They get no cross-branch
  and no organisation-wide access, and no toggle can grant it.
- **Forecasts never present an outstanding balance as guaranteed income, and
  show no confidence figure when data is insufficient** — below the data floor
  (10 buyers with 3+ completed months) the screen says "Based on contractual
  schedule only", best = worst = base, and no recovery is estimated.
- **Every AI output a human can act on is a proposal**, never an autonomous
  decision (see V2).
- **Erasure is hard delete for a buyer with no financial records, otherwise
  partial now and anonymised after a retention period** (placeholder, pending
  legal advice). During retention no receipt or letter is regenerated, redacted
  or removed; when it ends the stored PDFs are deleted. The
  audit log keeps every entry with names replaced.

## Known gaps

Open, flagged, not solved — keep this list accurate in both directions (add what
is found, remove what is fixed):

- **Scheduling Agent is not built.** `docs/AI_WORKFORCE.md` lists it; there is no
  `schedulingAgent.js`.
- **Self-service password reset is off and email verification is removed**
  because the Resend account is sandboxed to deliver only to its owner until a
  domain is verified. See "Sign-up and sign-in" for how to restore reset.
- **The erasure retention period is a placeholder** (6 years from the last
  financial record) pending legal advice, and `privacy.html` §5 still describes
  erasure as manual and records as kept indefinitely. Its wording was not changed;
  someone must reconcile it with the product.
- **Anonymisation does not clear `re_documents.signature_data` / `signed_ip`** —
  the signature image and IP captured when a buyer signed a document. The PDFs
  and their paths are deleted at the end of retention; these two columns are not.
- **The erasure scrub finds free text by full name, email and phone as stored**;
  first-name mentions and unstored phone formats are missed. Backups are not edited.
- **No staff-initiated erasure request.** Only the portal creates one; a buyer who
  asks by phone has to be pointed at the portal.
- **The portal consent gate is not enforced by the API.** A buyer who has not
  acknowledged the notice is stopped by the page, not by the server.
- **Portal due dates lack the 6pm wording** (`describeDue()` is not used there).
- **The buyer-portal gaps batch and the security audit are pending.** (The missing privacy notice and consent are closed — see NDPR / NDPA.)
- **Funds held in escrow are not yet excluded from expected collections** in the
  revenue forecast.
- **Forecast constants are estimates**, not yet tuned to real data (the accuracy
  view exists so they can be).
- **The server-error feed dedupes in memory, per instance**, so it resets on a
  restart and each instance of a multi-instance deploy writes its own first row.
- **Scheduled reconciliation calls Paystack once per workspace per morning**,
  and persists a run row each time (so the 50-row runs list on Reports fills with
  scheduled runs). A shared platform account makes that one account called
  N times.

## Before building any feature

1. **Read the services that already own the area first** — the Layout and the
   Intelligence table above say which. Most features here are an extension of an
   existing service, a new route on an existing router, or a new section on an
   existing screen; a parallel service is how this codebase would end up with
   two definitions of "overdue".
2. **Extend, do not duplicate.** Reuse the shared definitions (`overdueService`
   for what is overdue, `money.js` for kobo, `permissions.js` for who may do
   what, `mapWithConcurrency` for per-org loops, `uniq_re_tasks_open_ai_title`
   for filing a task once).
3. **Report what exists before coding**: say what you found, what you will
   extend, and what a migration is needed for — and use the next free migration
   number only when a schema change is genuinely required.
4. Test on staging; never against the production-backed `.env`.

## Maintaining this file

**Any change to behaviour, schema or environment updates CLAUDE.md in the same
change.** That means a new or altered route, permission, role, migration,
environment variable, scheduled job, deploy step or test command; a decision
reversed; a known gap closed or discovered. Where this file and the code
disagree, the code wins — and the file gets fixed, not left. When you add a
migration, update "Before first use" and the migration lists in
`src/test/schema.test.js`; when you change frontend JavaScript or CSS, bump
`SHELL_CACHE` and update the value recorded under "Service worker".
