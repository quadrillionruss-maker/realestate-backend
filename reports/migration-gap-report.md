# Migration gap report — staging ran on a database behind the code

**Status: complete. Run on staging at 1280 px and 390 px: velocity 96 passed, 1 failed (the parked 6 px overflow, K4); imports 37/0; hashed invites 25/0; branch-access links 23/0; 2FA for all six roles plus the require-2FA page 83/0; sign-up approval 41 passed, 2 failed (one finding, K7: the admin dashboard has no narrow-screen layout). Section 9 has the times, what went wrong on the way (all script or machine, except K7), and the staging sweep. Not done and said plainly in section 8: the 151-row query and the production checks, which only you can run.**
Written 2026-12-20 to 2026-12-26, Lagos. Staging only; nothing committed; CLAUDE.md, sp.html and site/ untouched; no value from any .env file appears here.

## 0. What I found first (read-only, over REST)

I asked staging's PostgREST what it has (`schema_migrations`, and the OpenAPI document it serves for the `public` schema: every table, every column, every callable function). No database connection, no write.

| Fact | Value |
|---|---|
| Rows in `schema_migrations` | **135** (files on disk: 135; none unregistered, none extra) |
| Newest filename | **`135_platform_alerts.sql`** |
| 130 applied | 2026-12-20 21:16:17 UTC = **22:16 Lagos** |
| 131 / 132 / 133 / 134 / 135 | 22:18 / 22:20 / 22:22 / 22:23 / 22:24 Lagos |
| 122 – 129 | 2026-12-19, 17:03 – 17:17 Lagos |
| Objects added since 121 that PostgREST cannot see | **none** (8 tables, 24 columns, 14 functions all present) |

So the incident window you exported (18:21 – 21:43 Lagos) ended **33 minutes before** 130 was applied, which fits your account: those runs hit a database without 130 – 135. **At the moment I am writing this, staging is no longer behind.** I did not apply anything; the timestamps show 130 – 135 going in, in numeric order, between 22:16 and 22:24 Lagos.

## 0.1 What the logged errors are (and are not)

The four "column does not exist" families in your export are **the code's own probes, not failures**. Each of these paths reads or writes the new column first, and on `42703`/`PGRST204` falls back to the old shape. That is deliberate (every deploy used to be allowed to run ahead of its migration), and it is what the log shows:

| Logged error | Code that produces it, then recovers | What happens next |
|---|---|---|
| `users.signup_status` does not exist (734) | `src/middleware/auth.js:143-148` — **every authenticated request** reads `…, signup_status`, and on that error reads again without it | request proceeds, account read as approved |
| `re_org_settings.require_2fa` (180) | `src/middleware/twoFactor.js:23-35` | gate off |
| `team_members.invite_token_hash` (64), `re_branch_access_grants.invite_token_hash` (4) | `src/utils/invites.js:43-46`, `:98-105` | looks the link up by the plain token |

Consequence for your hypothesis: **the missing columns, taken alone, would not make sign-up or sign-in return 503.** They prove the database was behind (and they are the reason the guard in task 8 is needed — a fallback that works is invisible), but I have **not** yet found what made `plans.js` and `velocity.js` abort. I will not repeat "the API couldn't reach staging" as a finding either: it was my wording, and nothing in the code prints it. That gets re-examined in task 6 with the real harness output.

## 1. MAP — every object the code needs that was added since migration 121

Method: the migration files were applied in PGlite (in-process Postgres, the same engine `npm run test:schema` uses) once up to 121 and once up to 135; the difference is the list below, so it is computed, not remembered. Code usage is a grep over `src/`, `frontend/` and `server.js` (tests excluded). "If missing" is what the code does today on a database without it, each line read in the file named.

### 1a. The items you named

| Item | Migration | File | Feature | Code that reads / writes it | If missing |
|---|---|---|---|---|---|
| `users.signup_status` | 134 | `134_signup_approval.sql` | sign-up approval gate | `middleware/auth.js`, `middleware/signupGate.js`, `routes/auth.js`, `services/authService.js`, `services/signupService.js` | probe + fallback (above); register inserts without it (`authService.js:359-376`) and the account reads as approved |
| `re_org_settings.require_2fa` | 132 | `132_require_two_factor.sql` | owner can require 2FA for the workspace | `middleware/twoFactor.js`, `routes/auth.js:529`, `routes/settings.js:340-352`, `frontend/realestate.js`, `frontend/screens.js` | gate off; saving the setting answers 503 "needs a database update" |
| `team_members.invite_token_hash` | 130 | `130_security_hygiene.sql` | invitations stored hashed | `services/inviteService.js`, `utils/invites.js` | lookup and storage by the plain token |
| `re_branch_access_grants.invite_token_hash` | 130 | same | branch access links stored hashed | same two files | same |
| `re_forecast_snapshots` | 098 | `098_forecast_snapshots.sql` | forecast snapshots | (older than the gap; its duplicate-key error is task 7) | — |
| `re_project_events` | 079 | `079_project_events.sql` | project timeline | (older) | — |
| `re_portal_notifications` | 051 | `051_portal_notifications.sql` | buyer portal bell | (older) | — |
| `re_push_notifications` | 045 | `045_push_subscriptions.sql` | web push | (older) | — |

The last four are the foreign-key violations in your list; they are old tables, not part of the gap. Their errors are task 7.

### 1b. Everything else added in 122 – 135

| Object | Mig. | Feature | Code files | If missing |
|---|---|---|---|---|
| `users.totp_last_step` (bigint) | 122 | a 2FA code works once | `services/authService.js` (`claimTotpStep`) | guard off, one warning, sign-in as before (`:651-668`) |
| unique index `uniq_re_org_settings_whatsapp_phone_number_id` | 123 | one WhatsApp number id per workspace | `routes/settings.js:1009` reads its `23505` | two workspaces could hold one number |
| table `re_ai_usage` (organization_id, usage_day, kind, calls, updated_at) | 124 | daily AI call caps | `services/aiUsage.js`, `config/aiCaps.js` | calls not counted, allowed (`aiUsage.js:43-48`) |
| fn `re_ai_usage_take(p_org, p_kind, p_day, p_limit)` | 124 | same | `services/aiUsage.js` | same |
| fn `admin_wipe_organization` **replaced** (names `re_ai_usage`) | 124 | workspace wipe | `services/adminService.js` via RPC | the wipe leaves the counters behind |
| table `re_reservation_closures` (12 columns) | 125 | cancelling / completing a reservation that holds money, with outcome | `services/reservationClosureService.js`, `routes/reservations.js`, `config/appendOnlyTables.js` | `{available:false}` (`reservationClosureService.js:69`) |
| fns `re_reservation_money`, `re_change_reservation_status` | 125 | same | `services/reservationClosureService.js` | status change without the closure record (`:112`) |
| `re_payments.received_on` (date), `received_reason` (text) | 126 | the date money actually arrived (back-dating) | `routes/payments.js`, `services/paystackService.js`, `frontend/screens.js`; `services/ndprPolicy.js` lists `received_reason` as scrubbed free text. *(`escrowService.js` also names `received_on`: that is `re_escrow_holdings.received_on` from 096, not this column.)* | list reads retry without the columns (`payments.js:53`, `:131`) |
| fn `re_record_manual_payment` **13-argument form** (replaces the 10-argument one) | 126, 128 | manual payment under the per-reservation lock | `services/paystackService.js:634`, `:916`, `:930` | falls back to the older signature |
| `re_payments.provider_status` (text), `provider_status_at` | 127 | a refunded / disputed payment is flagged | `routes/payments.js:56`, `services/paystackEventService.js`, `frontend/screens.js` | `loadReviewFlags` falls back (`paystackService.js:1213-1250`) |
| table `re_payment_provider_events` (14 columns) | 127 | Paystack refund and dispute events | `services/paystackEventService.js`, `config/appendOnlyTables.js` | see next row |
| fn `re_record_provider_event` | 127 | same | `routes/webhooks.js`, `services/paystackEventService.js` | owner task and audit entry only (`:299-306`) |
| fns `re_record_paystack_payment`, `re_record_manual_payment` **bodies replaced** | 128 | an overpayment counts once | `services/paystackService.js` | **no error at all: the old body keeps running**, so an overpayment would be counted twice (a money rule; this is the one gap with no symptom, which is why the exists-query checks function *bodies*) |
| fn `re_buyer_scrub` **replaced** (see 133) / new fn `re_buyer_storage_prefixes` | 129 | erasure removes stored files | `services/erasureService.js` | erasure answers 503 "apply migrations" (`:59-67`) |
| fn `re_wipe_coverage()` | 130 | wipe coverage readable over the API | `scripts/append-only-verify.js` only (no app code) | the verify script cannot run `wipe` |
| fn `re_transfer_workspace_owner(p_team, p_from_user, p_to_member)` | 130 | ownership moves in one transaction | `services/inviteService.js:462`, `services/groupService.js` | falls back to the old two-write path |
| `re_sessions.impersonated_by` | 130 | marks an administrator's impersonation session | `middleware/auth.js:363` | retried without it |
| unique indexes `uniq_re_team_members_invite_token_hash`, `uniq_re_branch_access_invite_token_hash` | 130 | one row per hashed link | — | — |
| fns `re_plan_usage(p_org, p_key)`, `re_plan_write(…6 args)` | 131 | plan limits checked and written atomically | `services/entitlements.js:174`, `:294` | falls back to the non-atomic path |
| `re_org_settings.quiet_hours_enabled`, `quiet_hours_start`, `quiet_hours_end` | 133 | quiet hours 20:00 – 08:00 | `services/quietHoursService.js`, `routes/settings.js:389` | rule off ("migration 133 not applied"); saving answers 503 |
| `re_scheduled_messages.channel, subject, template, related_type, related_id, source, capped` | 133 | held messages carry channel and origin | `services/quietHoursService.js` (writes), `services/scheduledMessageService.js` (reads `'*'`, defaults each) | the hold would fail; but the rule is off without the settings columns, so nothing tries |
| `re_notifications.customer_id`, `automated` | 133 | the per-buyer daily cap counts automated sends | `services/quietHoursService.js:97-98`, `services/notificationService.js:51` | `record()` ignores insert errors (`notificationService.js:260-268`), so the log row would be **silently lost** |
| fn `re_buyer_scrub` **replaced again** (copied from 129) | 133 | erasure scrubs held messages and `customer_id` rows | `services/erasureService.js` | older scrub keeps running: held-message text and `customer_id` rows are not scrubbed |
| `users.signup_ip`, `signup_decided_at` | 134 | sign-up approval | `services/authService.js`, `services/signupService.js` | as `signup_status` |
| table `re_signup_requests` (15 columns), `re_signup_blocks` (7) | 134 | the approval queue and blocked addresses | `services/signupService.js`, `config/appendOnlyTables.js` | "134 not applied" (`signupService.js:34-38`) |
| fn `re_decide_signup(p_user, p_decision, p_reason, p_email_hash, p_email_hint, p_actor)` | 134 | approve / reject in one transaction | `services/signupService.js` | same |
| tables `re_platform_alerts` (17 columns), `re_alert_deliveries` (7), `re_process_starts` (4) | 135 | admin alerts | `services/platformAlerts.js`, `config/appendOnlyTables.js` | "not set up", does nothing (`platformAlerts.js:70`) |
| fns `re_raise_alert`, `re_claim_alert_email`, `re_platform_usage` | 135 | same | `services/platformAlerts.js` | same |

Every column of every new table (and the added columns, indexes and the four replaced-function bodies) is a row of the exists-query in §2c: **151 rows**.

### 1c. The reverse check — columns, tables or functions the code uses that no migration creates

Method: every `.from('t')…select/insert/update/upsert/delete` chain in `src/` and `server.js` was parsed and checked against the schema the migrations build: **1,129 table references, 2,690 selected columns, 1,093 written keys, 2,082 filter columns (embedded `table.column` filters resolved), 29 `.rpc()` calls (names and parameter names).** The same run was repeated against **staging's live catalogue** (the REST OpenAPI document) instead of the migration-built one. Both runs give the same single result:

| Table | Column | Where | Effect |
|---|---|---|---|
| `re_tasks` | `updated_at` | `src/services/projectHealthService.js:170` (`.gte('updated_at', since)`) | **No migration has ever created it** (`re_tasks` has id, organization_id, assigned_to, related_reservation_id, title, notes, due_date, status, source, created_at, deleted_at, deleted_by). The query errors, the error is ignored, and the project-health "sales rep activity" signal counts zero finished tasks, always. Present since the first commit. **Parked** (not money, permissions or tenant isolation; no crash). |

Everything else the code names exists in both catalogues, including every function's parameter names. 0 missing tables, 0 missing functions.

**Limits of this check (said plainly):** chains written as `let q = db.from('t'); … q = q.eq('col', …)` are only partly followed; **54 write payloads and 49 selects are built from variables or template strings** and were not parsed; `select('*')` consumers that read a property are not checked. `npm run test:schema` and the e2e runs cover some of those; I did not.

## 2. APPLY LIST

### 2a. Order, with each verify script (run each one alone, right after its migration)

All six are already registered on staging (§0). The list is still the correct order for the record, for re-creating staging, and for production, whose state I have not read and will not touch.

| # | Migration | Verify script (`scripts/one-off/`) | Rows | Note |
|---|---|---|---|---|
| 1 | `130_security_hygiene.sql` | `2026-12-130-verify.sql` | 10 | then `node scripts/append-only-verify.js wipe` (read its flags first) |
| 2 | `131_plan_limits_atomic.sql` | `2026-12-131-verify.sql` | 5 | |
| 3 | `132_require_two_factor.sql` | `2026-12-132-verify.sql` | 3 | |
| 4 | `133_quiet_hours.sql` | `2026-12-133-verify.sql` | 9 | **replaces `re_buyer_scrub`** (copied from 129) |
| 5 | `134_signup_approval.sql` | `2026-12-134-verify.sql` | 10 | must be on the database **before** the code that needs it is deployed |
| 6 | `135_platform_alerts.sql` | `2026-12-135-verify.sql` | 8 | |

Already applied on staging, for completeness: 122 – 129 (verify scripts `2026-12-122-verify.sql` … `-129-verify.sql`; 123 also has `2026-12-123-preflight.sql`, which must be run **before** 123).

**Which must run last, because it replaces the wipe or an erasure function.** Only **133** does, and only `re_buyer_scrub`. Rules:
- numeric order; 133 after 129 (it is a copy of 129's body plus the 133 changes);
- never re-run 129 (or any older file that defines `re_buyer_scrub`) after 133 — it would silently put the shorter scrub back;
- **no pending migration replaces `admin_wipe_organization`**: its newest definition is 124, applied on 19 Dec. `re_wipe_coverage()` (130) reads that function's source, so it needs 124's version in place, which it is;
- 134 and 135 replace nothing; their tables are platform-level (no `organization_id`), so the wipe does not name them.

After all six: `node scripts/append-only-verify.js wipe` again.

### 2b. Is it applied? (Supabase SQL editor, read-only)

```sql
-- newest first; with everything applied the top row is 135_platform_alerts.sql and the count is 135
select filename, applied_at at time zone 'Africa/Lagos' as applied_lagos
  from schema_migrations order by filename desc limit 20;

select count(*) as registered, max(filename) as newest from schema_migrations;

-- which of the last 14 are NOT registered (no rows = all registered)
select f as not_applied
  from unnest(array[
    '122_totp_replay_guard.sql','123_whatsapp_number_unique.sql','124_ai_usage_caps.sql',
    '125_reservation_closures.sql','126_payment_received_on.sql','127_paystack_refunds_disputes.sql',
    '128_overpayment_counts_once.sql','129_erasure_completeness.sql','130_security_hygiene.sql',
    '131_plan_limits_atomic.sql','132_require_two_factor.sql','133_quiet_hours.sql',
    '134_signup_approval.sql','135_platform_alerts.sql']) f
 where f not in (select filename from schema_migrations);
```

A migration being registered does not prove its objects exist (someone can register by hand, or a later re-run of an older file can undo a replaced function). That is what §2c is for.

### 2c. One query: does every mapped object exist?

File: **`scripts/one-off/2026-12-122-135-exist.sql`** — one read-only statement, **151 rows**, columns `migration, kind, object, detail, status`, with `MISSING` rows sorted first. Kinds: `table`, `column` (every column of every new table, plus each added column), `function` (name and argument count), `index`, and `body` (the live source of the four replaced functions must contain the marker only the newest version has).

It is generated from the migration files and checked three ways in PGlite: all migrations → 0 missing; migrations to 129 only → exactly the 96 objects of 130 – 135 missing; everything except 133 → exactly 14 missing, all 133's. **Read over REST, staging shows all tables, columns and functions in it as present** (REST cannot see indexes or function bodies, so those 24 rows are for you to run: expect 151 × `ok`).

## 3. The re-run on a complete database (task 5)

Staging was at 135 of 135 when these ran. Each script starts its own server on :4001 with a one-off admin secret and tears down after itself. Times are Lagos, 20–21 Dec 2026. **Run 1** is the code as it stood after the `re_tasks` fix and nothing else; the failures it showed were then diagnosed and **run 2** (section 3c) is the code as it ships.

### 3a. Run 1

| Script | Start – end | Result |
|---|---|---|
| `npm test` (before the fix to my own new test) | — | logic 1614 passed, **1 failed** (my new test expected 452 tasks, the correct number is 453); everything else ok. Fixed; logic alone 1615/0 |
| payment-flow 1 | 22:53:28 – 22:55:33 | pass |
| payment-flow 2 | 22:55:33 – 22:57:22 | pass |
| payment-flow 3 | 22:57:22 – 22:59:12 | pass |
| payment-flow 4 | 22:59:12 – 23:01:50 | pass |
| payment-flow 5 | 23:01:50 – 23:04:46 | **fail, step 8** (see below) |
| payment-race | 23:04:46 – 23:09:32 | **pass, 6 of 6 rounds** (each: one 201, one 400, exactly one payment row) |
| plans | 23:09:32 – 23:45:00 (35 min) | **275 passed, 3 failed, 2 not verified. It ran to the end for the first time** |
| velocity | 23:45:00 – 00:02:36 (17.6 min) | **95 passed, 2 failed. It ran to the end for the first time**, including the closing step (cancel with outcome `refunded` and a reason) that the cleanup report could not reach |
| inquiries | 00:02:36 – 00:17:35 (15 min) | 135 passed, 2 failed |
| brand-portal | 00:17:35 – 00:28:53 | pass |

**What the logs say about connectivity.** Across all ten run-1 logs (the browser's API responses and the server's own log lines) the count of HTTP 503, `fetch failed`, `upstream unreachable` and any `→ 5xx` is **zero**. Every failure below has an exact assertion, a response and a cause; none is a timeout or a connection error.

### 3b. Each failure: what it was, whether it is the app or the test

**payment-flow 5, step 8, 23:03 Lagos.** Both records returned **HTTP 201** (33,352 ms and 50,013 ms: the server was rendering the receipt PDF). The API read, a second later, said installment 1 was `paid` with amount ₦1,000,000 (that check passed). The page badge still read `pending`. The record button's own refresh (`R.reload()` plus the drawer's `load()`) had not finished when the script looked, 1.2 s after the toast. The same code passed runs 1–4 and the amounts, the balance and the API status were right every time. **Cause: the test (a fixed 1.2 s wait).** The app is not proven to have a problem; what I can say is that the page took longer than 1.2 s to repaint after a 50 s record. Fix: step 6, 8 and 9 now poll the page up to 30 s for what the API already holds and say how long it took (`UI took N ms to show paid`). If it ever takes the full 30 s that will be an app finding.

**plans, 3 failures, all the same cause.** "7 changes made, 7 ledger rows" got 8; "B's ledger holds 1" got 2; "14 and 14" got 15. The extra row is `Sign-up approved: pilot plan assigned` (fields `plan`, `status`), written by `re_decide_signup` (**migration 134**) every time the harness approves the account it just registered. It is a correct ledger entry. **Cause: the test** — it expected exactly its own changes, and it could not have passed once 134 existed; the previous run never reached these steps. Fix: `plans.js` now asserts the approval row exists **exactly once and first** in each workspace's ledger, sets it aside, and then compares its own changes one for one as before. Everything else in plans (275 checks, including 1280px and 390px admin and the plan lock, founding lock, revenue, health and isolation steps) passed.

**velocity, 2 failures at 1280px.**
1. "agents are ranked by name, strongest first": the test took the **first** "Chidi Top" on the page. Since the "Time to reservation → By agent" table was added above the Agents table, the first match is that table (ordered by average days: Days Middle, Efe Low, Chidi Top). The screenshot of the Agents table itself shows `1. Chidi Top, 2. Days Middle, 3. Efe Low`, correct. **Cause: the test.** Fixed: it reads the `.vel-agents` table on its own.
2. "no table cut off": `Agents … : 6px`. The Agents table's scroll wrapper is 6 px wider than its box at 1280 px, so it can be scrolled sideways by 6 px. **Cause: the app (CSS/markup), cosmetic.** Ten columns plus the lead-mix text. Parked (K4), not fixed. 390 px passes.

**inquiries, 2 failures.**
1. "a payment recorded more than 36 hours after its date: the stage is reached, with no date": the test back-dates `paid_at` directly in the table. Since **migration 126** a payment's `received_on` must equal the Lagos date of `paid_at` (`re_payments_received_matches_paid_at`), so the update was refused. **Cause: the test's shortcut; the constraint is the correct rule.** Fixed: it updates both columns together.
2. "Use this stage tick boxes are square and sit beside their text": the boxes are 24×24 and in a flex row; the test demanded exactly 16×16. At ≤820 px the app gives form controls touch sizing (CLAUDE.md, Mobile). Square and beside the text both hold. **Cause: an over-exact test.** The check is now "square, 16–28 px, flex row".

**What this means for the earlier "staging unreachable" explanation.** See section 5. In short: with the schema complete, plans and velocity finished with zero 5xx, which fits the server's own log in the earlier runs (`503: upstream unreachable (TypeError: fetch failed)`, a network-layer error that a missing column cannot produce). It does not prove the missing columns played no part, see 5.

### 3c. Run 2, on the finished code (25 Dec 2026, Lagos)

All six scripts, run one after another by `archta-audit-handoff/scripts/run-mg-e2e.js run2 payment-flow:3 payment-race plans velocity inquiries brand-portal`. **Zero** HTTP 5xx, `fetch failed` or `upstream unreachable` lines in any of the eight logs.

| Script | Start – end | Result |
|---|---|---|
| payment-flow 1 | 19:56:36 – 19:58:40 | pass, 15 of 15 steps |
| payment-flow 2 | 19:58:40 – 20:00:47 | pass, 15 of 15 |
| payment-flow 3 | 20:00:47 – 20:02:40 | pass, 15 of 15 (the page repainted within 1.5 s each time; the run-1 stale badge did not recur) |
| payment-race | 20:02:40 – 20:05:37 | pass, 6 of 6 rounds |
| plans | 20:05:37 – 20:33:17 (27.7 min) | **pass: 280 passed, 0 failed, 2 not verified** (expired invitations; plan and ledger rows after teardown: neither can be read by that script) |
| velocity | 20:33:17 – 20:52:07 | **95 passed, 2 failed** at 1280 px: (a) the ranking check: **my own typo** ("Days Middle" for "Dayo Middle", so the lookup found nothing; the log shows the table correctly ranked `1. Chidi Top`, `2. Dayo Middle`), corrected afterwards; (b) the Agents table 6 px too wide at 1280 px, the cosmetic app issue parked as K4 |
| inquiries | 20:52:07 – 21:06:56 | **pass: 137 passed, 0 failed** |
| brand-portal | 21:06:56 – 21:19:58 | **pass: 121 passed, 0 failed** |

Each script's own teardown and leftover check, from its log: plans, 9 accounts deleted, no account, workspace or plan record of the run remains; velocity, 11 deleted, nothing in users, the test group or 25 workspace tables; inquiries, 6 deleted, sign-in after = 401, nothing in users, teams, the test group or 20 workspace tables; brand-portal, 6 deleted and 1 logo file removed, nothing in users, teams, Storage or 12 workspace tables; payment-race, deleted, sign-in after = 401.

**Run 3: not proven.** After correcting the typo I started `velocity` once more (21:21:20). It aborted after 5 s with "something is already listening on http://localhost:4001/health" and 0 checks run. A `metric-repro.js` process that was not mine (started 21:20:29) was starting a server on :4001; you told me it is another session that was queued waiting for this one to finish. I did not stop it and ran nothing else on staging after that. **So the corrected ranking check has not been run.** Re-run `node ../archta-audit-handoff/scripts/run-mg-e2e.js run3 velocity` when :4001 is free; expect 96 passed and the 6 px failure only.

**The code state each run saw.** Run 2 saw everything except one later change: the guard now refuses only on a definite "behind", and a failed look keeps the last definite answer (it used to also refuse when it had never had a good answer). That matters only on a database that is behind or when the check itself fails, so it changes nothing for a complete staging. The 71 guard checks were re-run on it; the full `npm test` (4,470 checks, 0 failed) ran just before it.

**Run 3 — velocity only, after correcting the ranking check (26 Dec, 22:19:17 – 22:38:45 Lagos): 96 passed, 1 failed.** The one failure is the parked cosmetic one (K4): at 1280 px the Agents table's scroll wrapper is 6 px wider than its box (`{"sideways":0,"cut":["AgentsAgents differ :6px"]}`). The ranking check now passes (Chidi Top, Dayo Middle, Efe Low). No 5xx, no "fetch failed", and the teardown found nothing left (11 accounts deleted; 25 workspace tables checked). Log: `logs/mg-run3-velocity.log`.

## 4. `re_tasks.updated_at` (projectHealthService.js:170) — fixed without a migration

`re_tasks` has no `updated_at` and no `completed_at` (columns: id, organization_id, assigned_to, related_reservation_id, title, notes, due_date, status, source, created_at, deleted_at, deleted_by). The old query filtered on `updated_at`, so PostgREST answered 42703 and the code read that as "no finished tasks": **the rep-activity signal always counted 0 tasks**, for every project, since the first commit.

**The fix.** There is no column that records when a task was finished, but there is a record of it: every status change a person makes goes through `PATCH /tasks/:id` and writes an audit entry `task.status_changed` with `metadata.to`. `completedTasksSince(orgId, since)` reads those entries (last 30 days, newest 1000), keeps the distinct tasks whose change was `to: 'done'`, then loads those tasks (200 per request) and keeps only the ones that are **still** `done` in this workspace. Each is matched to a project through its reservation, as before. If the audit read fails it warns and counts 0 (it never takes the daily job down). Exports added for the test: `repActivityLevel`, `completedTasksSince`.

**Tests** (`src/test/migrationGap.logic.js`, 9): the column list is the real one; a strict stand-in for `re_tasks` that answers 42703 for an unknown column reproduces the old bug; a finished task counts (1 task = 2 of the signal's 20 points); only a completion by a person, inside the window, still done, on this project and in this workspace counts; tasks and logged activities add up; a task done twice counts once; 453 tasks are read in chunks; an unreadable audit log warns and gives 0; a static check that no `re_tasks` query names `updated_at`.

**Do stored or displayed health scores change for existing data? No stored value changes, and a displayed one can only go up, from the next daily run.**
- Health scores are stored one row per project per day in `re_project_health` (`health_score`, `signals` JSON holding `rep_activity.tasks_completed`), written only by the daily job (`computeAndStoreForOrg`). They are never recomputed on a request. **No stored row is rewritten.** Past days keep the number they had (and `tasks_completed: 0`).
- From the next daily run, `tasks_completed` becomes the true count and each counted task adds 2 points of the signal's 20 (saturating at 10 tasks). So a project's score can only rise, by up to 20 points, and only if a person marked tasks done on that project's reservations in the last 30 days.
- Knock-on effects of a higher score: a project that was at 55–59 only because of the zero may fall out of the "below 60 for 3 days" warning task; one at 35–39 may leave the "critical" dashboard card (below 40); the buyer-portal notice (below a threshold for 14 days) can clear. Projects that were above 60 do not change status.
- **What counts depends on the audit log.** Completions made on screen are audited. Tasks closed by the system (the 60-day tenancy-renewal task, `rentalService.closeRenewalTask`) have no entry and, correctly, do not count as rep activity. Tasks finished before audit logging existed are not counted.
- No migration. I did not read production to estimate how many tasks would now count; the read-only query is the audit-log count in section 4's last bullet: `select count(distinct entity_id) from re_audit_log where action='task.status_changed' and metadata->>'to'='done' and created_at > now() - interval '30 days'` run per workspace in the SQL editor if you want the number before the next daily run.

## 5. Task 6 — what I said before, re-checked (statements from 18:21 Lagos on 20 Dec)

**The direct answer: why did `plans.js` and `velocity.js` abort with 503 before, and why do they pass now? I cannot prove which, and I will not say "staging load" or "the missing migrations" as if I could.**
- *What the evidence says it was:* the server's own log named the failure `503: upstream unreachable (TypeError: fetch failed)`, a network-layer error (the request to the database host did not complete). A missing column cannot produce that: it produces an immediate 42703 that the code answers with a fallback.
- *What the missing migrations could still have done:* on a database behind the code every authenticated request made at least one extra round trip (the `signup_status` re-read, and similar in the 2FA, invite and quiet-hours paths), so the same script made more calls over the same slow link, each one a chance to stall. That would make the schema gap a **multiplier**, not the cause. I have not measured it.
- *What changed between then and now:* migrations 130–135 were applied on staging (22:16–22:24 Lagos on 20 Dec, 33 minutes after the incident window closed), and time passed. With the schema complete, the same two scripts ran 35 min (run 1) / 27.7 min (run 2) for plans and 17.6 / 18.8 min for velocity with **zero 5xx and zero `fetch failed`** in about three hours of runs (1 h 35 min in run 1, 1 h 23 min in run 2). The machine was not fast (a payment record still took 33–50 s in run 1, which is the PDF render, not the database).
- *What would settle it:* staging's own log for the minutes of the two earlier 503s (times are in the cleanup report). Slow or timed-out statements then means database or link load; normal timings mean this machine's network. I cannot read that log. I did not take a fresh latency measurement of the staging host: another session is using it now and a measurement taken after the fact would not describe that afternoon anyway.

I went through `reports/cleanup-report.md` (sections 1, 5, 6, 7, 8, 13) and the notes after it. A statement is listed if it rests on staging being complete, or if it blamed connectivity.

| Statement | Stands? | Why / what to do |
|---|---|---|
| §1 item 3: velocity.js closure reason and outcome "fixed in the file, **not verified**; two runs aborted in setup by the staging connection (503 upstream unreachable)" | **Now verified.** | Run 1: the script got through setup and every API check, including the cancel with `outcome: refunded` and a reason, and the 6-eligible = 3 paid + 2 pending + 1 cancelled figure. The two 1280px failures are unrelated to the closure. The "503 upstream unreachable" explanation is **not repeated** on a complete schema (0 in ~2 h) but is still literally what the server printed at the time, see below. |
| §6: plans.js "158 passed, 0 failed, 2 not verified, **aborted** at its last step on `PUT …/plan` 503" | Partly. The 158 passes stand. | The earlier run never reached the ledger and isolation steps. Reached now: they failed for a test reason (migration 134's approval row), fixed, re-run in section 3c. |
| §6: "payment-flow, current code, **5 passes in 15**; every failure is a UI or network timeout" | **Not re-run as stated; the explanation is only partly supported.** | On a complete schema: 4 of 5 pass, and the fifth failed on a fixed 1.2 s wait that I have now replaced with a poll. Some of the earlier 10 failures were "reservation list not shown within 10 s", "sign-in did not reach the app in 15 s" and a 68 s record, which are what a database stalling (or doing twice the round trips) looks like. I cannot separate "slow link" from "extra probe round trips on a database behind the code" with the data I have, see below. |
| §6: velocity.js "both aborted in setup: `POST /auth/invite/accept` → 503 `TypeError: fetch failed`; one call took 148 s" | **The log lines stand as facts; the cause is open.** | `fetch failed` is a network-layer error (undici could not complete a request to the database host). A missing column cannot produce it: that produces an immediate 42703 and, in this code, a fallback. But on a database behind the code **every authenticated request made extra round trips** (the `signup_status` probe is re-read without the column on every request; the invite, 2FA and quiet-hours paths do the same), which raises the number of calls that can stall. **To settle it:** the times of those two 503s are in `reports/cleanup-report.md` and in the run logs; if staging's own log shows slow or timed-out statements at those minutes, it was the database or the link; if it shows normal timings, the cause was on this machine's network. I cannot see staging's log. |
| §1 and §13: "5 full npm test runs, 4,366 checks, 0 failed" | **Stands** for what it measured (offline suites, PGlite). | They do not touch staging. Re-run on the final code: 4,470 checks, 0 failed (section 3c). |
| §7 "staging after the runs: clean" | **Stands for the data I checked then; re-confirmed at the end of this session** (section 9). | |
| Earlier "health gate passed" before each run | **Correct as a statement about /health; wrong as a safety check.** | `/health` read only `re_projects`, so it passed on a database missing six migrations. That is what task 8 changed: every staging server the harnesses start now refuses to run on a database that is behind. |
| Final-stage notes (`batchE/F/H/I`, `final-browser`) that ran **before** 130–135 were applied | **Must be re-run** wherever they touched sign-up approval, 2FA, hashed invites, branch access links, quiet hours or the plan ledger: those paths fell back silently without their columns, so a pass proved only the fallback. Section 9 lists what I re-ran. | |

The logged column errors name only objects from migrations 130–135, so 126–129 (received-on, refunds and disputes, overpayments, erasure) were present on staging during the incident; the payment-flow and payment-race results were not produced on a database lacking a money migration.

## 6. Task 7 — the errors in the log that were not migrations

| Logged error | What it is | App or test | What I did |
|---|---|---|---|
| `uniq_re_forecast_snapshot_day`, 18:42 and 18:47 | Two **first views of the day** in one process (the dashboard card and the Intelligence screen, seconds apart) both passed the existence check, built rows and inserted; the unique index refused the loser, correctly, and the code already read that as "already taken". Nothing was duplicated; Postgres logs a refused insert as an ERROR. | App (harmless, avoidable) | `takeSnapshotsIfDue` now makes simultaneous callers for the same workspace and day **share one attempt** (a failed attempt is not remembered), and reads a foreign-key refusal (workspace deleted a moment ago) as `workspace_gone`, not an error. Across processes the index is still the arbiter. 3 new tests in `logic.test.js`. |
| `re_forecast_snapshots_project_id_fkey` 18:45, `re_project_events_project_id_fkey` 18:23, `re_portal_notifications_customer_id_fkey` 18:23, `re_push_notifications_user_id_fkey` 18:23 | Best-effort writes arriving **after the workspace had been deleted**. Each writer (`projectTimelineService.logEvent`, `portalNotificationService.notify`, `pushService.notify`, the forecast insert) swallows the refusal with a `console.warn`; the database refused every one, so no orphan row exists. The work in flight was the receipt PDF render, which carries on after the request's 15 s cutoff and then logs a `document_generated` event and notifies the buyer, and a forecast GET still running when a failed step jumped straight to teardown. | **Test ordering.** Teardown ran the moment the browser closed. | New `utils/inflight.js` counts requests being answered and tracked background work (the receipt render after the cutoff, with its retries); `GET /api/admin/background` (admin secret, counts only) returns them; `tests/e2e/support/quiesce.js` polls it until two quiet polls in a row (bounded at 90 s, never throws, says what it was still waiting for) and **every harness that deletes accounts calls it first** (payment-flow, payment-race, plans, velocity, inquiries, brand-portal, receipt-burst and the shared `waHarness.teardown`). 6 tests, including one that fails if a harness deletes before it waits. |
| `bigint out of range`, 18:28 | The clean-up's own **control run on the old code** posting `5e26` (that was the 500 it set out to fix). | Neither now | The only request-supplied amount that reaches a SQL `::bigint` cast is `p_amount` of `re_record_manual_payment`, called only from `POST /payments/:id/record` **after** `parseNaira` (plain decimal, ≤ ₦100,000,000,000). `amounts.test.js` (161 checks) sends `5e26`, `5e27`, `1e21`, `100000000000.01`, 20 nines and the rest and asserts 400, no table touched, no database function called. The Paystack path (`re_record_paystack_payment`) is webhook-only and HMAC-verified. payment-flow also proves in a real browser that a forced `5e26` sends no request. |
| 734 `users.signup_status`, 180 `re_org_settings.require_2fa`, 64 `team_members.invite_token_hash`, 4 `re_branch_access_grants.invite_token_hash` | **Probes**, section 0.1: the code asks for the new column and, on 42703/PGRST204, asks again without it. They are not failed requests. | App working as designed | None needed; task 8 now **names** the gap instead of leaving it to the log. |
| 10 `BALANCE_EXCEEDED`, 1 `founding_lock_cap_reached` | Expected (the race test and the founding-lock test). | — | — |

## 7. Task 8 — the pending-migration guard

**Why the old check missed it.** `/health` ran `select id from re_projects limit 1` and nothing else, so it said "ok" on a database missing every column added since 121.

**What now happens** (`src/services/schemaGuard.js`, `src/config/requiredSchema.js`, `src/middleware/migrationGate.js`):
- **What it compares.** The repo's migration files against `schema_migrations` (every file from 122 on must be registered; the newest one is the headline), and the tables, columns and functions migrations 122–135 add (every table, column and function: 127 of the 151 rows of the exists query, in `requiredSchema.js`) against **PostgREST's own description of the database** (one request, the OpenAPI document). A registered migration whose objects are not visible (half applied, stale PostgREST cache) is also "behind".
- **Boot.** `server.js` runs the check at start and logs once, e.g. `[schema] pending migrations: 133 (missing: re_org_settings.quiet_hours_end)`, and `database is up to date (newest migration 135)` when fine.
- **`/health`** keeps its minimal body and adds `schema` (`ok | behind | unknown | checking`) and `pending_migrations` (numbers only, no table or column names): `{"status":"migration_pending","schema":"behind","pending_migrations":[133]}`. HTTP 503 where the gate is enforced; elsewhere 200 with `status: "degraded"`.
- **Production (`NODE_ENV=production`)** refuses traffic while behind: `/health` is 503 (so Render does not route to the instance) and **every `/api/*` request except `/api/admin`** answers `503 {"error":"Database update pending (migration N)","code":"MIGRATION_PENDING","migration":N,"pending":[…]}` with `Retry-After: 30`. The webhook is included: Paystack retries a 503, so a payment is delayed, not lost. Before the first verdict, and whenever a look fails, **nothing is refused**: only a definite "behind" is. **`/api/admin` and the static app are never gated**, so the operator can open Admin → Health and see why.
- **Dependent requests anywhere.** `errorHandler` maps a missing-object error (42703, 42P01, 42883, PGRST202/204/205) **that belongs to a known migration** to the same 503 naming it, in every environment. An unknown column (a typo, or `re_tasks.updated_at` was exactly that) stays a 500: a bug is not a pending migration.
- **Admin Health** has a "Database schema" card first: green "Up to date, newest migration N", or a banner "Database update pending: migrations 130, 133" with the list of missing objects and unregistered files. It looks afresh each time the tab opens.
- **It clears itself.** A behind verdict is looked at again every 20 s; applying the migration is noticed without a restart. A failed look (a timeout, a Supabase blip, PostgREST's description unavailable) keeps the last definite answer, "ok" or "behind", and never becomes a refusal; with no answer yet it refuses nothing.
- **Staging test servers** (every harness, via `stagingChildEnv`) get `RE_ENFORCE_MIGRATION_GATE=true`, so a harness pointed at a database that is behind **fails at start** with the pending list in the server log, not three hours later.

**Tests** (`src/test/schemaGuard.test.js`, new suite `schema-guard`, 71 checks, ~20 s, in `npm test`): the manifest is **exactly** what migrations 122–135 add, proved by applying the files one at a time in PGlite and diffing the real catalogue after each (a new migration without an entry fails the test and says which); `evaluate` over the real catalogue is ok; a missing newest file; a file the database has never heard of; **a database missing one column** (`re_org_settings.quiet_hours_end` → migration 133 and that column); the exact staging incident (130–135 absent: all six named); a missing table; a missing function; registered-but-not-visible; no catalogue; no registry; the error-text mapping on the four logged messages verbatim, PostgREST wording, and **real Postgres messages produced by PGlite on the pre-122 schema**; the cached, single-flight state machine; the gate and `/health` over a bare Express app (production behind, development, skipped, a failed first look, recovery); `errorHandler` 503 versus 500; the Admin Health card; `server.js` mounts the gate before the webhook and the JSON parser.

**Decisions I made that you may want to overrule**
1. **Deploying this code to production before applying 122–135 there will not go live** — that is the feature. Apply all pending migrations to production first. (CLAUDE.md already says so; now the server enforces it.)
2. **`RE_SKIP_MIGRATION_GATE=true`** turns the refusal off (it still reports and logs). **It must never be set on Render, not even temporarily; needing it is an incident, not a routine step** (the fix is to apply the missing migration). It is not set anywhere, `.env.example` says so in capitals, and a test in `schemaGuard.test.js` fails if `render.yaml` ever names it. Say so in the deploy notes (section 11).
3. **`/health` names migration numbers** to an unauthenticated caller (numbers only). The old comment said "minimal on purpose"; I judged a number a fair price for the one health check that can say "stop routing here".
4. **The check reads PostgREST's OpenAPI document with the service key** (one request every 5 min, every 20 s while behind). If that request is ever unavailable the registry alone decides and Admin Health says so.
6. **Only a definite "behind" refuses.** A production instance whose very first look at the database fails serves traffic (and says `schema: unknown` on `/health`) until a look succeeds; it will not refuse on a blip. The cost: a database that is behind AND unreadable at that second lets requests through for up to 15 s.
5. **`stagingChildEnv` now sets one default** (`RE_ENFORCE_MIGRATION_GATE=true`); a launcher can override it. `guards.test.js` was updated for it.

## 8. Not verified, and why

- **The 151-row exists query (`scripts/one-off/2026-12-122-135-exist.sql`): I have not run it, and cannot** (it runs in the SQL editor; I have no database connection). I proved the query in PGlite (all applied: 0 missing; to 129 only: exactly the 96 objects of 130–135; all but 133: exactly its 14), and over REST I confirmed all 127 table, column and function rows are present on staging. The other 24 (indexes and function bodies) REST cannot see. **Please run it on staging, and on production before deploying, and paste the result: expect 151 × `ok`.**
- **That the plan and ledger rows are gone from the tables after teardown** (plans.js reads no table; `schema.test.js` proves the wipe clears both).
- **Expired and 7-day-old invitations on staging** (dates cannot be moved without a database connection; covered offline).
- **Whether the earlier 503s were the link or the database** (section 5): needs staging's own log for those minutes.
- **How many tasks would now count in the health signal on production data** (section 4).
- **The behind-state banner in Admin Health** was not shown in a browser in this work: it is covered by the unit tests of `adminService.schemaStatus` and `schemaGuard`, and it has never been shown on a really-behind database, because staging is complete.

## 9. Browser passes and staging state

The final run of each pass (1280 px and 390 px in one run; times are Lagos, the machine clock; logs in `archta-audit-handoff/logs/`):

| Pass | Passed | Failed | When | Log |
|---|---|---|---|---|
| Import wizards (buyers, units) | 37 | 0 | 22:40 – 22:43 | `mg-browser-imports.log` |
| Hashed invitation links | 25 | 0 | 00:51 – 00:54 | `mg-browser-r4-invites.log` |
| Branch access links | 23 | 0 | 23:24 – 23:27 | `mg-browser-r3-branch.log` |
| 2FA, six roles, plus "the workspace requires 2FA" | 83 | 0 | 01:10 – 01:22 | `mg-browser-r5-twofactor.log` |
| Sign-up approval (admin Sign-ups, waiting screen, sign-out) | 41 | 2 | 01:08 – 01:10 | `mg-browser-r5-hsignup.log` |

The two failures are one finding (K7): at a 390 px window the admin dashboard is 982 px wide, so "no horizontal overflow on the reject dialog" and "…on Sign-ups" fail with `page 982>390`. Everything else in that pass, including approving and rejecting from the dashboard, passed.

**What went wrong on the way. Every item below was the script or the machine, not the app, except the last.**
1. **2FA, first run: the server did not start.** Another session saved `src/routes/dashboard.js` at 22:44:15 with a duplicate `const monthStart` while my server was booting. The file is fine since; it was not my change. Re-run.
2. **Invites and branch, first runs: a register or sign-in sat on its spinner for 30 s.** The machine was shared with another session's `npm test` (API calls took 2 to 6 s each). The waits are now 60 s, and the scripts print each page's API calls and Playwright's call log when a step fails.
3. **Script defects found by those traces, all fixed in `mg-browser.js`:** the invite check counted a hidden element that is always in the page (`.waiting`) instead of checking it is hidden; the existing-account flow clicked a tab that does not exist and swallowed the error, and then filled the sign-in form before the invitation preview replaced it with the register form; the branch check read the register form before the page had filled it; the 2FA check looked for the backup codes through a field the app removes after "Verify code" and read them as one run of characters (they are `<br>`-separated); the 390 px 2FA run reused accounts that already had 2FA on (its dialog was "Disable"), so it now has its own accounts; the "require 2FA" check used a member who had 2FA on, so it now uses a member who never turned it on, in a workspace whose owner turned it on through the API; and that member's expected 403s are now declared expected.
4. **Sign-up approval, Reject at 390 px.** Playwright said a table cell intercepted the click. The geometry dump showed the real hit at that point was the Reject button, and a page width of 984 px: phone emulation shrinks the over-wide admin page to fit and Playwright's click lands off target. The script now opens the admin dashboard in a narrow desktop window. **The app finding behind it is K7 (parked).**
5. **My first invites and branch runs leaked 5 test users and 1 workspace.** The browser registered the new people and the step then failed before the script recorded them for teardown. Found by the staging sweep, removed through the admin API (a throwaway server on :4012; users with those tags afterwards: 0, workspaces: 0), and `mg-browser.js` now adopts every account carrying the run's tag into the teardown. Every later run's teardown reported "problems: none".

**Staging at the end (REST sweep, 26 Dec 01:23 Lagos).** Workspaces (`teams`): **0**. Users: **1**, and it is not from any run of mine: `e2e-1797803588555-5d8ada@example.com`, created 20 Dec at 22:53 Lagos, a pending sign-up with its `re_signup_requests` row, left by an earlier session (Batch H's waiting-screen test). It was left in place at first because it was not mine, then **deleted on the owner's say-so at 08:24 Lagos on 26 Dec** through the admin API (a throwaway server on :4012: HTTP 200, its solo workspace wiped, 0 storage files; the user and its sign-up request row were gone when checked over REST). Users and workspaces left by my own runs: **0**. Seen at the same check and **not touched**: one user and one workspace tagged `wae2e-my439zqz-dfc1`, created at 08:19, belonging to another session's harness that was still running on :4001/:4002; it tears itself down. **Final sweep, 26 Dec 08:50 Lagos, run once after :4001 and :4002 had been free for 60 seconds: users on staging 0, workspaces (`teams`) 0.** That run's account had cleaned itself up. (The first run's summary file, `mg-browser-summary.txt`, labels UTC as Lagos: its times are one hour behind.)

**What the browser did also cover**, on a complete schema: the admin dashboard at 1280 px and 390 px in `plans.js`; the operator app at both widths in `velocity.js` and `inquiries.js`; the sign-up approval, plan limits and brand pages in `brand-portal.js`.

## 10. Outside the brief

- `tests/e2e/payment-flow.js`, `plans.js`, `velocity.js`, `inquiries.js` expectations (three stale since migrations 126 and 134, one a fixed wait). All test-side, listed in section 3b.
- `.env.example` gained `RE_ENFORCE_MIGRATION_GATE` and `RE_SKIP_MIGRATION_GATE` (documented, both empty).
- `.env.example` now says in capitals that `RE_SKIP_MIGRATION_GATE` is never set on Render, and a test in `schemaGuard.test.js` fails if `render.yaml`, `frontend/vercel.json` or `package.json` names it.
- **Production checks P2 to P27** (from `final-report.md` §7) as three read-only scripts, one statement each, one result row per check, in `archta-audit-handoff/scripts/production-checks-P01-P10.sql`, `-P11-P20.sql` and `-P21-P27.sql`. P2's table list was brought up to the 39 tables the code now protects (7 were missing from the original list) and P7 now looks for migration 124, the latest to redefine the wipe. They were run offline against an in-process Postgres with all 135 migrations: all 23 checks execute and the negative controls (a grant, a table without row-level security, a policy, a definer function open to public, an unwiped table, a Google-linked 2FA user) each turn their check red. **On that clean schema P2 and P5 list lines that belong to the in-process Postgres, which lacks Supabase's default grants:** five append-only tables show `service_role UPDATE held=false` and `re_portal_notifications DELETE held=false` (P2), and eight security-definer functions are reported executable by public (P5: `admin_workspace_counts`, `admin_total_collections`, `admin_notification_counts_by_channel`, `admin_tables_exist`, `increment_feature_event`, `replace_joint_sale_parties`, and the two status-event trigger functions). Staging's earlier probe through the API said anon calls were refused, but **this P5 query has never run on a real database, so if it lists those names on production, treat it as a real finding.** Not run against any real database.
- The browser scripts `mg-browser.js` and `batchH-browser.js` changed as described in section 9. `mg-browser-body.js` is an older fragment of `mg-browser.js`, unfixed; the file that runs is `mg-browser.js`.
- New helper scripts (read-only except the cleanup): `final-sweep.js`, `production-checks-*.sql`.
## 11. CLAUDE.md updates owed (I was told not to edit it)

- Deployment: the migration guard, `/health`'s new body, `RE_ENFORCE_MIGRATION_GATE`, `RE_SKIP_MIGRATION_GATE`, and that a code deploy to production waits for the migrations. **Deploy notes must say, in so many words: `RE_SKIP_MIGRATION_GATE` is never set on Render, not even temporarily; if it seems needed, treat it as an incident.**
- "Before first use" lists migrations up to 101 and calls 094–101 "pending"; it is behind by 34 files.
- `GET /api/admin/background`, `utils/inflight.js`, the harness `quiesce` step; the `schema-guard` suite and `npm run test:schema-guard`; `src/config/requiredSchema.js` must get an entry for every migration that adds a table, column or function.
- Phase-3 notes: the project-health rep-activity signal now reads the audit log (section 4).

## 12. Parked (found, not fixed, not asked about)

(Numbered K1 to K6 so they are not confused with the production checks P1 to P27 in the audit's final report. K1, the `re_tasks.updated_at` read, was fixed and is in section 4.)

| # | Finding | Severity |
|---|---|---|
| K2 | `notificationService.record()` never checks the insert's `error` (`:260-268`), so a failed notification-log insert is silently lost; on a database behind 133 that included the daily-cap evidence. Moot while the guard refuses a database that is behind; real for any other insert failure. | low–medium |
| K3 | **SIGTERM does not wait for the receipt render in the background** (`server.js` shutdown closes the server, then the PDF pool, with a 10 s cap). A deploy mid-render can lose a receipt PDF (the payment is safe; the receipt can be regenerated). | low |
| K4 | Sales Velocity → Agents table scrolls sideways by 6 px at 1280 px (10 columns plus lead-mix text). Cosmetic; velocity.js's "no table cut off" check stays red at 1280 px until it is fixed. | cosmetic |
| K5 | The four best-effort writers (`projectTimelineService.logEvent`, `portalNotificationService.notify`, `pushService.notify`) log a foreign-key refusal after a workspace delete as a generic warning; they could say "workspace gone" quietly. | cosmetic |
| K6 | Harness fixed waits and "an account left behind when a step fails on a 503" noted in the cleanup report remain in the scripts I did not otherwise touch. | low |
| K7 | **The admin dashboard has no narrow-screen layout.** At a 390 px window it is 982 px wide (a 259 px sidebar plus content; `admin.css` has two `@media` rules, for modal forms and tap targets), so it scrolls sideways, and on a phone the browser shrinks it to fit. It is the platform operator's tool, used on a desktop, which is why this is parked. It makes the "no horizontal overflow" checks of the Sign-ups section fail at 390 px (`batchH-browser.js`, 2 checks). | cosmetic |