# Cleanup report — the parked items from the cron incident report (#1 to #12)

Written for: the owner of Archta, to decide what to accept and what to schedule next. Date of the work: 2026-12-20. Nothing was committed. `CLAUDE.md`, `.env`, `sp.html` and `site/` were not edited. Production was never contacted; every database action was on staging (`.env.staging`, port 4001, `RE_DISABLE_CRON=true`). No migration was written or applied (item 2 needs none; section 3 says why).

## 1. The short version

| # | Item | Status |
|---|---|---|
| 1 | Amount input: one rule, browser and server | **Done and tested** (161 checks, after the CSV follow-up in section 12). The original `5e26` was **seen again on the old code and the cause is not proven** (section 5). |
| 2 | 500 for an absurd amount | **Done by item 1.** No migration needed. |
| 3 | `tests/e2e/velocity.js` closure reason and outcome | **Fixed in the file, NOT verified by a run.** Two runs, both aborted in their setup by the staging connection (HTTP 503 "upstream unreachable") before they reached the closing step. |
| 4 | `npm start` refuses production off a recognised host | **Done and tested** (real `node server.js` boots in `guards`). |
| 5 | Confirmation gate on the backfill and every other script | **Done**, one shared helper, tested. |
| 6 | Staging must not inherit production variables; pings and alert emails off | **Done and tested.** `.env.staging` now has `RE_DISABLE_CRON=true`. |
| 7 | One constant for the project refs; a test that fails on a new copy | **Done and tested.** |
| 8 | Unit suites can never use a production URL | **Done and tested.** |
| 9 | Admin Health: running / off / not started, with the schedules | **Done and tested.** |
| 10 | A host that wraps `server.js` is told, not auto-started | **Done and tested.** |
| 11 | No child process at import in `routes/auth.js` | **Done and tested.** |
| 12 | Timers left at import | **Confirmed unref'd**, test added, no other change. |

**Unit tests: 5 full `npm test` runs in a row, 4,366 checks each, 0 failed every time** (baseline in the incident report was 4,133). After the CSV follow-up (section 12) one more full run: **4,375 checks, 0 failed, exit 0**, 3 min 21 s.

**Browser (e2e) runs: I could not get 5 passes in a row, and I want to be plain about why.** Staging's database host was unreachable or very slow from this machine for most of the afternoon (section 6 has the measurements). The payment-flow test failed on timing, not on a wrong amount, in 10 of 15 runs of the current code (one of those was a bug in my own new harness step, since fixed) and in 10 of 12 runs of the code as it stood before this cleanup. That comparison is the evidence that the failures are the environment, not this change. Please re-run `npm run e2e` five times when the connection is steady (section 8).

## 2. What changed, by item

### Item 1 — amounts are plain decimals

**The rule** (one file, `frontend/amount.js`, loaded by the browser and `require`d by the server, like `phone.js`): digits, at most one dot, at most two decimals. No exponent, no sign, no spaces, no commas. Zero is refused unless the field says it may be zero. Maximum ₦100,000,000,000 (the code had no other ceiling). The message is exactly `… Enter an amount like 250000 or 250000.50.` and the answer is a **400 with `code: INVALID_AMOUNT`**, never a 500. Money is judged as text and returned as exact kobo, so nothing rounds `5e26` into some other number.

**Browser.** Every money field is now `type="text" inputmode="decimal" autocomplete="off" data-money` (not `type="number"`, which is the thing that lets in the letter `e`). A guard on the document blocks `e E + - space ,` as keys, refuses a paste that would not be a plain amount, and flags an autofilled value. Submitting reads the text exactly as it sits in the field (`R.values` no longer turns it into a number) and `AmountRule.parse` judges it; a bad value shows the one sentence and sends nothing. Fields converted: record payment, promised amount, contractor payment, unit price (add, edit, bulk), renew-tenancy rent, new reservation total / rent / outright amount (and their live previews), escrow held and release, legal settlement, inquiry budget, minimum value, referral reward, the buyer-portal financing amount, and the two platform-plan amounts on the admin page.

**Server — every route that takes an amount** (the check runs before any database read, so a refused amount touches no table, calls no database function and makes no request):

| Route / service | Field | Notes |
|---|---|---|
| `POST /payments/:id/record` (and `recordManualPayment`) | `amount` | judged before the schedule is read, so the migration 094 bigint cast is unreachable for an absurd value |
| `POST /payments/:id/init`, portal `POST /pay/:id` | none | **take no amount from the request** (it is the installment's own balance); a test asserts it stays that way |
| `POST /reservations` (outright, off-plan, rental) | `plan.total_amount` | `buildSchedule` also refuses a total over the ceiling |
| `POST /reservations/:id/renew-tenancy` | `monthly_rent` | rent × months must also fit under the ceiling, checked **before** the old plan is superseded |
| `POST /units`, `/units/bulk`, `PATCH /units/:id` | `list_price` | |
| `POST /escrow`, `POST /escrow/:id/releases` | `amount_held`, `amount` | |
| `POST /projects/:id/contractor-payments` | `amount` | |
| `POST /promises` | `promised_amount` | optional |
| `PATCH /legal-cases/:id` | `settlement_amount` | optional, zero allowed |
| `PUT /settings` | `referral_reward_amount` (zero allowed), `default_commission_rate` (percent) | |
| `PATCH /settings/vat`, `POST/PATCH /sales-reps`, joint-sale split | percentages | same plain-decimal rule, 0–100 (split 0.01–100) |
| platform plan editor (`planRules.buildChange`) | `locked_amount`, agreed `amount` | |
| portal financing request | `amount_requested` | |
| CSV imports (units, buyer history, contact list, bank-statement reconciliation) | every money cell | per cell, the row is refused with the column name and the reason |

**Spreadsheet cells** (this paragraph is superseded by section 12, which lists every format before and now) read formatting people really use: spaces of any kind, `₦`, `N` or `NGN` at the front, properly grouped commas, and trailing zeros past the second decimal (`₦ 1,500,000.00`, `NGN250000`, `1500000.0000`). They refuse `5E+26` (what a spreadsheet writes for a long number), `-5`, `$5`, `1,5,0`, `250000.505` and anything unreadable. **Decision for you:** zero stays allowed in imports (the history import still warns on a suspicious zero), as before.

**Left as it was on purpose:** inquiries have their own stricter parser and a cap of ₦999,999,999,999.99; it already refuses exponents, signs and commas, and is tested.

**Product decision I took and you may reverse:** a direct unit create or edit now refuses a price of **zero** (the screen always asked for at least 1). Units imported from a spreadsheet may still be zero, with the existing warning.

### Item 2

The ceiling in kobo is 1e13; the bigint in migration 094 holds about 9.2e18, three orders of magnitude of headroom, and the route refuses before the function is called. **No SQL is needed.** A database `CHECK` on the amount columns would be defence in depth; it is listed under Parked, not written.

### Item 3 — `tests/e2e/velocity.js`

Migration 125 refuses closing a reservation that has money recorded without a reason of at least 10 characters (`CLOSE_REASON_REQUIRED`), and cancelling one also needs an outcome. The test now sends a reason when it completes the paid reservation and a reason plus `outcome: 'refunded'` when it cancels. **This is not proven by a run.** I ran `tests/e2e/velocity.js` twice (section 6). Both stopped during the setup of the two disposable workspaces, with "1 passed, 0 failed, run aborted", before the script reached the step that closes a reservation, so the fix has never been exercised end to end. What I did check without a run: the body fields it sends (`status`, `outcome`, `reason`) are exactly the ones `PATCH /reservations/:id/status` reads; `refunded` is one of the allowed outcome codes (`reservationClosureService.CLOSURE_OUTCOMES`); both reasons are longer than the 10-character minimum; completion takes no outcome (a stray one is dropped by the service); and the reservation the script cancels has no payment on it, so the extra outcome and reason cannot be refused for being sent without money. The rule itself (migration 125, `CLOSE_REASON_REQUIRED`, `CLOSE_OUTCOME_REQUIRED`) is covered by `schema.test.js` and `prepilotC.logic.js`, which pass. **Re-run `node tests/e2e/velocity.js` once the staging connection answers steadily.**

### Item 4 — `npm start` safety

`server.js` refuses to start (exit 1, "refusing to start…", before it listens or schedules anything) when the process loaded the **production database configuration and is not on a recognised production host**. A recognised host is Render: `RENDER=true`, or any non-empty `RENDER_SERVICE_ID`. Lookalikes (`RENDER=false`, `NODE_ENV=production`, a `PORT`) are not. The override is `RE_ALLOW_LOCAL_PRODUCTION=true`; **only the word `true`** (any case) works — `1`, `yes`, `on` and typos do not — and when used it prints a warning. Logic: `src/config/launchGuard.js` (pure). Documented in `.env.example`. **What this means for you:** your local `.env` points at production, so `npm start` on your machine now refuses. That is the point. Use staging (`DOTENV_CONFIG_PATH=.env.staging`, `PORT=4001`) or set the override for one command only.

### Item 5 — scripts that write

One shared helper, `scripts/lib/writeGuard.js`. `backfill-credit-scores.js` now needs `RE_BACKFILL_CONFIRM=<host>:<YYYY-MM-DD>` (Lagos date) and `regenerate-payment-stress.js` uses the same helper with `RE_REGEN_CONFIRM`. Both **refuse a production configuration off Render even with a correct confirmation** unless `RE_ALLOW_LOCAL_PRODUCTION=true` is also set. I checked every script under `scripts/`: `make-token.js` signs a token and never opens a database connection (left alone); `append-only-verify.js` and `scripts/site/demo.js` are staging-only and refuse a production URL; the other `scripts/site/*` files touch no database. A test reads the folder and **fails if a new script that talks to the database is neither gated nor on the reviewed list**.

### Item 6 — staging does not inherit production

`.env.staging` had `RE_DISABLE_CRON` **empty**; it is now `true` (edited without printing any value). A new `.env.staging.example` (placeholders only) documents it. `src/config/stagingGuard.js`, run first in `env.js`: when the database is the staging project, `HEALTHCHECK_PING_URL` and `ADMIN_NOTIFY_EMAIL` are **always** removed from the process with a loud warning naming them (never a value), so pings and alert emails are off; `CREDENTIALS_ENCRYPTION_KEY`, `VAPID_*`, `RESEND_*`, `OPENAI_*`, `PAYSTACK_*`, `TERMII_*` and `WHATSAPP_*` that came from the shell are removed unless `.env.staging` itself defines them. Every e2e harness and script that starts a staging server now builds its child environment through `stagingChildEnv`. A harness that blanks a key on purpose declares it in `RE_STAGING_OWN_ENV` (the mechanism exists because without it the guard would replace a deliberately blank `RESEND_API_KEY` with the staging file's real one). `.env.example` now ships `RE_DISABLE_CRON=true` by default, documents `RE_ALLOW_LOCAL_PRODUCTION` (unset) and `RE_STAGING_OWN_ENV`.

### Item 7 — one place for the project refs

`src/config/projectRefs.js` is the only file (besides `frontend/vercel.json`, a static file that cannot `require` anything) that writes either ref. `jobGuard.js`, `append-only-verify.js`, `scripts/site/demo.js`, `tests/audit/roles-audit.js` and every e2e file now import it. A test in `guards` scans the repository and **fails on any other literal copy of either ref**, and checks that `vercel.json`'s CSP names exactly the production Supabase origin.

### Item 8 — unit suites cannot use a production URL

The runner (`scripts/run-tests.js`) refuses to start if the shell exports the production URL and hands every suite a local `SUPABASE_URL`. The five unit suites call `support/testEnv.js` first (they used to default the variable, which left an exported production URL in place). Tested by running a suite and the runner with the production URL exported.

### Items 9 and 10 — Admin Health and wrapped hosts

`src/jobs/jobsState.js` records what was registered. Admin Health shows **Scheduled jobs: running / off (RE_DISABLE_CRON) / not started** and the list of registered schedules (key, expression, timezone, no-overlap). If a host `require`s `server.js` instead of running it, the boot log says `[re-daily] scheduled jobs were not started: server.js was loaded by another file…` and Admin Health shows "not started" with that reason. Nothing auto-starts. Tested with real `server.js` boots under each of the three states.

### Item 11 — `build_number`

`routes/auth.js` no longer runs `git rev-list --count HEAD` at import. `src/utils/buildInfo.js` returns the first 7 characters of `RENDER_GIT_COMMIT` (a short SHA, **not a count any more**), otherwise reads the count once, lazily, at first use, with a safe `null`. The cron suite's allow-list of child processes at import is now empty; a test fails if any module spawns one.

### Item 12 — rate-limit timers

Confirmed they are `unref`'d. The cron suite now fails if any module leaves a ref'd timer at import. No other change.

## 3. Files touched by this cleanup

New: `frontend/amount.js`; `src/utils/amount.js`, `src/utils/buildInfo.js`; `src/config/projectRefs.js`, `launchGuard.js`, `stagingGuard.js`; `src/jobs/jobsState.js`; `scripts/lib/writeGuard.js`; `src/test/guards.test.js`, `src/test/amounts.test.js`; `src/test/support/fakeStore.js` (moved out of `logic.test.js`), `src/test/support/testEnv.js`; `.env.staging.example`; this report.

Changed (backend): `server.js`, `src/config/env.js`, `src/config/jobGuard.js`, `src/jobs/daily.js`, `src/services/platformAlerts.js`, `adminService.js`, `paystackService.js`, `installmentService.js`, `rentalService.js`, `escrowService.js`, `contractorService.js`, `promiseService.js`, `financingService.js`, `legalCaseService.js`, `vatService.js`, `jointSaleService.js`, `planRules.js`, `simpleImportService.js`, `reconciliationService.js`; `src/routes/auth.js`, `payments.js`, `reservations.js`, `units.js`, `settings.js`, `salesReps.js`, `imports.js`.

Changed (frontend): `index.html`, `portal.html`, `admin.html` (load `amount.js`), `realestate.js`, `screens.js`, `portal.js`, `admin.js`, `service-worker.js` (`amount.js` added to the shell; **`SHELL_CACHE` is now `archta-shell-v45`** (moved from v44 by the CSV follow-up, section 12)).

Changed (tooling and tests): `scripts/run-tests.js`, `backfill-credit-scores.js`, `regenerate-payment-stress.js`, `append-only-verify.js`, `scripts/site/demo.js` (lives under `scripts/`, not `site/`; staging-only, edited only to import the ref and strip the child env); `package.json` (`test:guards`, `test:amounts`); `.env.example`; `.env.staging` (one variable, no values printed); the five unit suites (`logic`, `funnel`, `velocity`, `brand`, `plans`), `cron.test.js`, `importSweep.js`; `tests/e2e/payment-flow.js`, `payment-race.js`, `velocity.js`, `plans.js`, `brand-portal.js`, `inquiries.js`, `receipt-burst.js`, `fixtures.js`, `whatsapp-browser.js`, `support/waHarness.js`; `tests/audit/roles-audit.js`.

## 4. Test counts

`npm test` now runs 10 suites. Five consecutive full runs, each 3m20s–3m25s:

| Suite | Checks | | Suite | Checks |
|---|---|---|---|---|
| syntax | 264 (was 252) | | brand | 66 |
| logic | 1,606 | | plans | 120 |
| funnel | 87 | | cron | 51 (was 48) |
| velocity | 68 | | **guards (new)** | **66** |
| schema | 1,886 | | **amounts (new)** | **161** (152 in runs 1–5) |
| | | | **Total** | **4,375** (was 4,133; 4,366 in runs 1–5) |

Run 1–5: 4,366 passed, 0 failed, exit 0, 201 / 202 / 201 / 201 / 205 seconds. `guards` covers items 4–8, 10 and 11 including real `node server.js` boots in an empty directory with a network-blocking probe. `amounts` covers every route in section 2 for exponent, negative, zero, huge, too many decimals, non-numeric and empty, asserting 400 `INVALID_AMOUNT`, no table changed, no database function called and no outgoing request, plus positive controls. A mutation check confirmed `amounts` fails if the record route stops using the rule (3 failures when I swapped it for `Number(amount)`; reverted). Date-dependent checks use a faked clock.

Two failures I introduced and fixed along the way: the brand suite forbids the word "Archta" in `portal.js`, so the browser global is called `AmountRule`, not `ArchtaAmount`; and the plans suite expected the words "locked amount" in the founding-lock message, so that field is labelled "The locked amount".

## 5. The `5e26` investigation (item 1)

**What I can say for certain.**
- The sent amount `5.000000000000001e+26` is exactly what `Math.round(5e26 * 100) / 100` produces, so at submit the field text was `5e26` (or `5e+26`).
- **It happened again today, on the code as it stood before this cleanup** (copy of the tree in my scratch folder): one of the four control runs, `POST record returned 500` with that body. The harness's own log line, written a moment earlier, said the field held `"500000"`.
- In that same failed request **`reference` was `null`**, although the harness had typed `E2E-PART-1` into the reference field after the amount. In every successful request the reference is present. So the form that was submitted was not in the state the harness had left it: the amount and the reference were both different, which points at the modal being rebuilt (or a different form instance being submitted) between the harness's fill and its click, not at the keyboard.
- With event tracing added to that old copy of the harness (8 more runs) the sequence on the amount field was always clean: `focus → beforeinput insertText "500000" → input → change → blur`. It did not recur, so I never saw the moment of change.

**What I could not determine.** Where the text `5e26` came from. I have not proven the rebuilt-form theory, and I do not know what writes `5e26` into a freshly built field. `Number.prototype.toFixed(2)` returns exponential text for a number of 1e21 or more (the modal pre-fills the outstanding balance with `toFixed(2)`), which fits the shape but would need an outstanding balance of 5e26, which I found no source for.

**Is it a harness bug?** Not shown to be. It is a real way for the form to send a strange number. **What closes it regardless of cause:** the field is text, the keyboard cannot type an exponent, `R.values` no longer converts, the submit judges the exact text and refuses `5e26` with the sentence, and the server refuses it again with a 400. The harness now has a step that forces `5e26` into the field and checks that nothing is sent, and its failure message prints the request body. If it recurs it will say so.

**The other intermittent failure (the original `npm run e2e` flake), explained.** The old harness waited 30 seconds for the answer to Record payment. On this machine **recording a payment takes 23–38 seconds**, because the request waits for the receipt PDF (full Puppeteer starts a cold Chrome on Windows). Measured: 26.2, 25.9, 34.5, 34.7, 26.2, 26.7, 26.3, 38.4, 24.6, 23.2, 28.8 s, and 68 s once during a network stall. So a 30-second wait is a coin flip. In the old code 3 of 12 runs failed exactly there ("sent no request" — the request had been sent; the harness message was wrong, and is now accurate). The wait is now 120 s and the harness logs `record answered in N ms`. Render uses a different Chromium build; I did not measure it there.

## 6. Every e2e run (all on staging, own server on :4001, own throwaway admin secret, torn down)

**Why so many failed.** From this machine, requests to the staging database host intermittently hit a 10-second connect timeout and sometimes took 2–8 seconds. 26 of the 156 probes my network gate logged failed or took longer than 2.5 s, e.g. `ERR:10703`, `200:8230`, `UND_ERR_CONNECT_TIMEOUT` (this was not fixed by forcing IPv4). The test servers then answered 503 "upstream unreachable (TypeError: fetch failed)". I gated each later run on six quiet requests, which helped only partly.

**payment-flow, current code (what I would call the real answer), 15 runs:**

| Run | Result | Cause |
|---|---|---|
| A1 | fail, step 5 | **my harness bug**: the "message shown" check ran after a valid digit had cleared it. Fixed. |
| A2 | fail, step 4 | reservation list not shown within 10 s |
| B1 | fail, step 6 | record answered in 68 s (network stall); screen not refreshed in time |
| B2 | fail, step 2 | `POST /reservations` → 503 upstream unreachable |
| B3, B4 | fail, step 4 | reservation list not shown within 10 s |
| G1, G2 | **pass** (15/15 steps) | record 26/26 s, 35/35 s |
| G3 | fail, step 4 | as above |
| G4 | fail, step 3 | sign-in did not reach the app in 15 s |
| G5 | fail, step 4 | as above |
| G6 | **pass** | |
| G7 | fail, step 6 | UI not refreshed after a 26 s record |
| G8, G9 | **pass** | |

5 passes in 15; the best streak is 2. **Every failure is a UI or network timeout; none is a wrong amount, a wrong balance or a refused valid payment.** In every run that reached it, the amount guards passed (blocked keys, `5e26` refused with no request sent) and teardown deleted the disposable user (HTTP 200, sign-in afterwards 401).

**Control: payment-flow on the code as it stood before this cleanup (same network, same gate), 12 runs:** 2 passes in 12. Failures: sign-in 15 s (2), reservation or buyer list not shown within 10 s (3), "sent no request" at the 30-second wait (3), UI not refreshed (1), and the one `5e26` 500 (1). So the older code fails at least as often today; the failures are not caused by this change.

**payment-race (`npm run e2e:race`)**, 1 run: rounds 1–4 passed (each round one 201 and one 400, exactly one payment row), then round 5's setup failed (`create reservation failed: HTTP 404 Customer not found`, a customer read straight after it was created, while the network was unstable). Reported as **4 of 6 rounds, aborted**, not as a pass. The assertions that matter (no double payment) held in every round that ran.

**velocity.js**, 2 runs, both aborted in setup, neither reached the closure step:
- Run 1: exit 1 after 409 s, "1 passed, 0 failed, run aborted". `POST /api/auth/invite/accept` answered 503 "upstream unreachable (TypeError: fetch failed)" while the second workspace's invited members were being set up. 30 requests: median 6.4 s, 95th percentile 29.1 s, slowest 40 s.
- Run 2: exit 1 after 7 min 39 s, "1 passed, 0 failed, run aborted". One call took 148 s, then `login director` answered 503. 20 requests: median 4.9 s, slowest 148 s.
- Teardown ran in both: 7 accounts deleted, and the script's own leftover check found nothing in users, the test group or 25 workspace tables of either workspace (the velocity tables included).

**plans.js**, 1 run: **158 passed, 0 failed, 2 not verified, run aborted** (exit 1, 1,607 s, about 27 minutes). It aborted at its last step: `PUT /api/admin/workspaces/:id/plan` answered 503 "upstream unreachable (TypeError: fetch failed)", the same staging-connection drop seen elsewhere, not a plan-rule failure. Every check before that passed. The two "not verified" lines are the script's own and were there by design: (1) an expired invitation and one with no expiry older than 7 days cannot be set up on staging without a database connection (`plans.test.js` covers both over the in-memory store); (2) the plan and ledger rows of the two workspaces are not read from the tables, because the script reads no table (it checks the workspaces are gone and the plan route answers 404, and `schema.test.js` proves the wipe clears both tables). Its teardown deleted 9 accounts through the admin API and its own leftover check found no account, workspace or plan record of the run.

Other e2e scripts were not run, as instructed.

## 7. Staging after the runs

Checked through the admin API on a temporary staging server (port 4001, a throwaway `ADMIN_SECRET` held only in that process, never written to a file), after the last run had finished and its harness had torn down:

| Check | Result |
|---|---|
| Users on staging | **0** |
| Users whose email carries a test tag | **0** |
| Workspaces | **0** |
| Workspaces named e2e or test | **0** |

The server was stopped afterwards (by its process id) and port 4001 is free.

**Orphaned files: not provable through the admin API, and one teardown reported a failure.** The admin API has no storage-listing endpoint and I was told never to connect to a database directly, so I could not list the buckets. What I could do is add up the `storage_removed` and `storage_failed` counters that every harness teardown prints from the admin delete. Across 36 teardown responses 35 reported `storage_failed: 0`. One did not: the run `final2-payment-flow-3` (2026-12-20 16:54 UTC) logged "1 storage folder(s) could not be cleared: public-assets:logos/<that user's id>/", `removed 0 stored file(s)`. (The second velocity run, which finished after those 36 were counted, logged no "could not be cleared" line.) That folder is the workspace logo folder. The payment-flow test never uploads a logo or an avatar (no upload step in the script), so the folder almost certainly never existed, and the failure coincides with the staging connection errors of that hour (the same log shows a snapshot insert refused for a project the wipe had just removed). I cannot prove that, so it is stated as an open item, not as clean: **someone with the Supabase dashboard should open the `public-assets` bucket on `archta-staging` and confirm there is no `logos/<id>` folder left over.** It would hold no personal data (no run uploads a logo), and the deletion code itself already logs the folder by id, which is how this was found.

## 8. Not verified, and what to do about it

- **Five consecutive e2e passes.** Not achieved today (section 6). Re-run `npm run e2e` five times when the staging host answers steadily, and `npm run e2e:race` once. If the sign-in (15 s), reservation-list (10 s) or refresh waits keep failing on a healthy connection, the harness timeouts are too tight for a machine where a payment takes 25–35 s (Parked).
- **The cause of `5e26`** (section 5).
- **velocity.js reaching the closure step** (sections 6 and 13): three runs in all, none reached it; every one was ended by a 503 from the staging connection. **Item 3 (the closure reason and outcome in that script) is still not proven by a run.**
- **plans.js, complete run** (sections 6 and 13): two runs, 158 checks passed then a 503 at the last step, and a re-run of 33 passed then a 503 at the buyer-limit step. No run has completed.
- **Orphaned files in staging storage: answered in section 13.** The buckets can be listed with the Storage REST endpoint. `public-assets`, `re-media` and `re-backups` are empty (the logo-folder failure in section 7 left nothing behind); `re-documents` holds 53 files from 10–16 December, none from today's runs, left in place.
- **A real mobile or desktop browser with an old service-worker cache.** The shell version moved to v45; I did not test an upgrade from an older version in a browser.
- **Render.** Not deployed or contacted. The Linux path of the host check is covered by its pure function, not run on Linux.
- **`npm run smoke`**, `e2e:burst`, `e2e:pdf`, the WhatsApp harnesses, the Playwright specs (`npm run test:e2e`) and `scripts/append-only-verify.js` / `scripts/site/demo.js` were not run. The last two were edited (staging-only; the edit is the ref import and the stripped child env) and syntax-checked.
- **The percentage fields on the screens** (VAT rate, commission rates, split %) are still `type="number"` in the browser; the server now refuses their non-plain forms.

## 9. Anything outside the brief

- Moving `fakeSupabaseStore` out of `logic.test.js` into `src/test/support/fakeStore.js` so `amounts` shares the one fake.
- `renew-tenancy`: an absent `monthly_rent` keeps the older "monthly_rent and duration_months are required"; a rent that is present (0, empty, `5e26`) now gets the one amount message and code.
- Percentages (VAT, commission, split) are judged by the same plain-decimal rule; they were bare `Number()` reads before.
- Platform plan editor amounts (admin page) follow the rule.
- `scripts/site/demo.js` and the other `tests/` and `scripts/` files named in section 3 were edited to use the shared ref and child-env helpers.
- Zero price refused for direct unit create/edit (section 2, a product decision).
- `build_number` is now a 7-character SHA on Render, not a commit count.

## 10. CLAUDE.md updates owed (I was told not to edit it)

- **`SHELL_CACHE`** is `archta-shell-v45` (the file says v23; it was already stale before this work).
- New files and layout: `frontend/amount.js`, `src/utils/amount.js`, `src/utils/buildInfo.js`, `src/config/projectRefs.js` / `launchGuard.js` / `stagingGuard.js` / `jobGuard.js`, `src/jobs/jobsState.js`, `scripts/lib/writeGuard.js`, `src/test/support/*`, `.env.staging.example`.
- Environment: `RE_ALLOW_LOCAL_PRODUCTION`, `RE_STAGING_OWN_ENV`, `RE_BACKFILL_CONFIRM`; `RE_DISABLE_CRON=true` is the default in `.env.example` and `.env.staging`; the launch refusal and what a recognised host is.
- Testing section: `npm test` is 10 suites and 4,375 checks; `test:guards`, `test:amounts`, `test:cron`; the unit suites refuse an exported production URL; the e2e harnesses strip production variables from staging servers.
- Money section: the one amount rule, the ceiling, `INVALID_AMOUNT`, text money inputs, CSV cell formatting, and that `/init` and portal `/pay` take no amount.
- Admin Health jobs state; `build_number` now a short SHA.
- Known gaps: remove "item 4/5/7" style gaps now closed; add those under Parked below that you accept.

## 11. Parked (found, not fixed, not asked about)

| Severity | What |
|---|---|
| Medium | **Recording a payment takes 23–38 s on this machine** because the request waits for the receipt PDF to render in a cold Chrome. Staff stare at a spinner, a second click is only saved from double-recording by the idempotency key, and a slow connection pushes it past a proxy timeout. Not measured on Render. Fix direction: respond after the payment row exists and render the receipt afterwards. |
| Medium | The browser e2e harnesses have tight fixed waits (sign-in 15 s, reservation list 10 s, post-record refresh) that fail at roughly 50–80% on a slow connection or a slow machine, which makes "5 in a row" unreachable on a bad day. Wait for network-idle or scale the waits. |
| Low | The unit suites still read the local `.env` for every value except `SUPABASE_URL` (secrets, keys). They have no network and use a local URL, so nothing reaches production, but they are not fully hermetic. |
| Low | A database `CHECK` on the money columns (amount ≤ ceiling) would be a second wall behind the route. Not needed for item 2; not written. |
| Low | A cell like `500.000` (a European thousands dot) reads as ₦500, and `0,500` as ₦500: zeros past the second decimal and a leading `0` group are treated as formatting. Unchanged from before the cleanup; a Nigerian file does not write numbers that way, but a wrong figure is possible if one does. |
| Low | `size_sqm` in the units CSV import is still read by the lenient CSV parser (accepts forms the money rule refuses). It is an area, not money. |
| Low | When a workspace is wiped, a background forecast snapshot can still be in flight for one of its projects and is refused by the foreign key (`[revenue-forecast] could not take the daily snapshot … re_forecast_snapshots_project_id_fkey`). It is caught and logged and loses nothing, but it is noise in the server log and in the admin error view. Seen once, during `final2-payment-flow-3`'s teardown. |
| Low | `payment-race` fails its setup on a transient "Customer not found" read-after-write; it should retry its own setup reads. (It passed 6 of 6 on the re-check in section 13.) |
| Medium | The e2e harnesses give up their teardown after one failed delete (`velocity.js` left 7 staging accounts after a 503 in section 13). The delete should retry, as the clean-up scripts do; a leftover account is test data on staging only, but it fills the plan limits of later runs. |
| Info | Staging's database host from this machine times out about one request in three at times. Worth checking the network, VPN or IPv6 route before the next run of browser tests. |

## 12. Follow-up: which amount formats the CSV imports read (asked for before acceptance)

Written for: the owner. You asked which formats the CSV imports accepted before and refuse now, and that Excel text (`500,000`, `₦500,000`, `NGN 500000`, `500000.00`, spaces) be cleaned first and the strict rule applied after. This section answers it. It changes the import cell reader and the import screen's preview; nothing else.

### What changed

1. **One cell reader.** `cell()` and `cellMessage()` are new in `frontend/amount.js` (the one judge). It cleans a cell and then applies the strict rule: spaces around the cell and between the currency marker and the digits (any number of them, and the non-breaking spaces Excel and Word export), one `₦`, `N` or `NGN` at the front in any case, properly grouped thousands commas, and zeros past the second decimal. `moneyCell()` in `src/utils/amount.js` now only calls it (it used to hold its own copy of the cleaning). Every import reads cells through it: units (both imports), buyer history (`amount_paid_to_date`, `total_amount` for plans and outright sales, `list_price`) and the bank statement for reconciliation. The contact-list **buyers** import has no money column at all (name, phone, email), so there was nothing to change there.
2. **A regression of mine, fixed.** The cleanup as I first delivered it allowed only **one** space after the currency marker, so `₦  500,000` and `NGN  500000` (two or more spaces) were refused. They were accepted before the cleanup. They are read again.
3. **The import screen's preview disagreed with the server.** The browser's preview of a units file (`wizardPrice` in `screens.js`) still used the old lenient reader, so it called `5e26`, `1,5,0` or `500,000.505` valid, and the server then refused the row at import. The preview now calls the same `AmountRule.cell()`, so a row it calls valid imports and a row it refuses is refused. Its reasons are short sentences (for example "Invalid price: write it like 500000, 500,000 or ₦500,000.00 (no exponent, minus sign, $ or letters)").
4. **A cell's refusal no longer says "no commas".** The old sentence (written for typed fields) told a person to leave out commas and spaces, which a spreadsheet cell may carry. A cell's message now says a ₦ sign, NGN and thousands commas are fine and names what is not (exponent, sign, $, letters, spaces inside the number).
5. `SHELL_CACHE` moved to `archta-shell-v45` (frontend JavaScript changed).

### Read now, in every import (all of these give the same amount)

`500000` · `500,000` · `₦500,000` · `₦ 500,000` · `₦  500,000` (any number of spaces) · `₦500,000.00` · `NGN 500000` · `NGN500,000` · `N500,000` · `N 500,000` · `ngn 500000` · `500000.00` · `500000.0` · `  500,000  ` · `500,000.00 ` · a tab or a non-breaking space around or after the marker · `500000.000` (zeros past the second decimal) · `1,500,000.50`.

### Accepted before the cleanup, refused now

Each row says what the old reader (`parseAmount`, still in `csv.js`, now only used for `size_sqm`) did with it. "Paid" means `amount_paid_to_date`.

| Cell | Before | Now | Why |
|---|---|---|---|
| `5e26`, `5E+26`, `1e3`, `1.5E+6` | read as a number (₦5×10²⁶, ₦1,000, ₦1,500,000) | refused | you asked for exponents to be refused; this is the original bug |
| `+500000` | ₦500,000 | refused | a sign |
| `$500,000`, `$ 500000`, `500,000$` | ₦500,000 (the dollar sign was dropped) | refused | a dollar figure read as naira is wrong by a factor of about a thousand. **Your call:** I kept it refused. |
| `500,000₦`, `₦₦500` | ₦500,000, ₦500 | refused | the currency marker is read at the front only |
| `500 000`, `1 500 000`, `500\u00a0000` | ₦500,000, ₦1,500,000 | refused | spaces inside the digits. **Your call:** the same text could be a typo (`5 000` read as ₦5,000 when ₦50,000 was meant); a space-grouped file is a one-line change if you want it read. |
| `50,0000`, `1,50,000`, `5,00`, `500,00`, `1,5,0`, `12,34,567`, `1,000,`, `,500` | the commas were dropped, whatever the grouping: ₦500,000, ₦150,000, ₦500, ₦50,000, ₦150, ... | refused | commas that are not thousands groups are a typo or another country's format; dropping them silently produced a wrong amount. **Your call:** loosening to "drop every comma" is possible. |
| `1.234,56` | ₦1.23456 | refused | European decimal comma |
| `500,000.505`, `500000.456` | stored with the extra decimals (advanced imports) or rounded without a word (units wizard) | refused | more than 2 decimals; a naira has two |
| `.5`, `500000.`, `500,000.` | ₦0.50, ₦500,000 | refused | a dot with no digits on one side |
| `0x10`, `0b11` | ₦16, ₦3 | refused | not a decimal |
| `100,000,000,001` up to `999,999,999,999.99` | accepted (the units wizard stopped at ₦10 trillion; the others had no limit) | refused | above the ₦100 billion ceiling |
| **Paid:** `-500000`, `-500,000`, `₦-500,000`, `-₦500,000`, `N-5` | **read as ₦-500,000 paid**; the row imported and recorded no payment, with no message | refused | negative money. The old import dropped the payment history the file claimed, silently; units and the bank statement already refused negatives. |
| **Paid:** `abc`, `N/A`, `-`, `₦ -`, `TBD`, `(500,000)`, `500,000 NGN`, `500,000 naira`, `1.500.000`, `500_000` | **silently ₦0 paid** and the row imported | the row is refused, naming `amount_paid_to_date` | garbage turning into "nothing paid" hides a mistake. **Your call:** Excel's accounting format shows zero as `-`, so a file saved from such a column now needs `0` or a blank there. A blank cell still means nothing paid. |
| **total_amount** unreadable (same list) | no total: the generic "a payment plan needs total_amount, number_of_installments AND start_date", or, with no count and no date on the row, a buyer imported with no plan and no message | the row is refused, naming the column and the cell | same reason |

Refused before and still refused: `-500000` for a unit price or a bank-statement amount, `abc`, `N/A`, `-`, a lone `₦`/`NGN`, `Infinity`, `NaN`, and a blank price.

### Zero

| Field | Zero | |
|---|---|---|
| unit price (both unit imports) | **read**; the advanced import adds a "check this row" warning | unchanged |
| `amount_paid_to_date` | **read** (nothing paid) | unchanged |
| `list_price` in the buyer-history import | read | unchanged |
| `total_amount` (a plan or an outright sale) | **refused**, "total_amount parsed as ₦0 … check this value" | unchanged |
| bank-statement amount | **refused** | unchanged (was `<= 0`) |

### Tests (161 in `amounts`, 9 new; whole suite 4,375, 0 failed)

Every named format and every refused family is run through: the cell reader on the server and in the browser (same result to the kobo); the contact-list units import (`validateUnitRow`); `POST /imports/units` (dry run, nothing written, a zero is a warning); `POST /imports/customers` (all three money columns, the refused cells rotated through them, zero rules); the bank-statement reconciliation (the statement total equals the sum of what each cell was read as; refused cells and zero are row errors); and the import screen's own preview function, lifted out of `screens.js` and run against the same lists. A source check fails if `moneyCell` grows cleaning of its own again or the old `wizardPrice` returns. **Mutation checks:** allowing only one space after the marker made 6 tests fail; putting the old lenient preview reader back made 2 fail; both reverted.

### Not verified

No browser run of the import screen (it needs a signed-in session on staging, and the staging connection is still unreliable, section 6). The preview is covered by running its own function over the lists, not by clicking through it.

### Your call, in one place

1. Keep `$` refused? (Yes, recommended.)
2. Read spaces inside digits (`500 000`)? Currently refused.
3. Drop every comma, or keep refusing misplaced ones (`50,0000`, `1,50,000`)? Currently refused.
4. Should `-` or `N/A` in `amount_paid_to_date` mean zero? Currently the row is refused.
5. **Zero-priced units:** see the answer in the hand-over note: the database and both imports allow a price of zero; only the direct create/edit form refuses it.

## 13. Re-check of what was not verified (run after section 12, same evening)

Written for: the owner. Staging only (`.env.staging`, port 4001, `RE_DISABLE_CRON=true`, a throwaway `ADMIN_SECRET` in each server process only). No code was changed by this re-check, because no run showed a real bug.

**Health gate (before any run).** 20 requests to `/health`: 0 failed, slowest 1,175 ms, median 512 ms. 20 requests to a cheap route that reads the staging database (`GET /api/admin/workspaces`): 0 failed, slowest 2,158 ms, median 1,051 ms. Nothing over 10 s, so the gate passed. It did not hold: two of the three runs below were ended by the connection within minutes.

| # | Run | Result |
|---|---|---|
| 1 | `npm run e2e:race` | **6 of 6 rounds passed**, exit 0, 6 min 50 s. Each round: one 201, one 400, exactly one payment row. Teardown: `DELETE` user HTTP 200, sign-in afterwards 401. **Verified** (round 5 setup, which failed last time, passed). |
| 2 | `tests/e2e/plans.js` | **33 passed, 0 failed, 2 not verified, run aborted**, exit 1, 17 min. At the buyer-limit step `POST /api/re/customers` answered 503 ("upstream unreachable (TypeError: fetch failed)", the server log's own words). Teardown: 9 accounts deleted, leftover check clean. **Not verified:** only the first third of the checks ran. The earlier run (section 6) reached 158 passes before its own 503. Neither run completed. |
| 3 | `tests/e2e/velocity.js` | **2 passed, 0 failed, run aborted, TEARDOWN FAILED**, exit 1, 13 min. `POST /api/re/inquiries` answered 503 (`fetch failed`) in "Workspace A: inventory, inquiries and reservations", long before the closing step. 90 calls: median 6.5 s, 95th percentile 27.8 s, slowest 75.9 s. Its teardown then also hit a 503 on its first delete and gave up. **Not verified. The closing step has still never run.** |

**What the failed teardown left, and what I did about it.** 7 accounts, all `e2e-vel-*` addresses created 20:34 to 20:38 UTC, which is the run's own window: two owners, a documentation officer, a branch manager and three sales reps (two workspaces). I listed them through the admin API, then deleted exactly those 7 by id through the admin API, non-owners first and the two owners last (all HTTP 200, 0 stored files removed, 0 storage failures). Nothing else was touched.

**Staging storage (item 4).** It can be listed: the Storage REST endpoint with the staging service key from `.env.staging` (the script refuses to run unless that URL names the staging project; no key or URL was printed). One `re-documents` listing failed with `fetch failed` and succeeded on a repeat (a read, not a test run).

| Bucket | Files |
|---|---|
| `re-media` | 0 |
| `re-backups` | 0 |
| `public-assets` | 0 (so the failed `logos/<id>/` deletion in section 7 left nothing: **that open item is closed**) |
| `re-documents` | **53 files, 4,635,084 bytes**, in 29 top-level folders named by workspace id: 37 receipt PDFs (`<workspace id>/receipts/…`) and 16 other documents (`<workspace id>/<document id>…`) |

Every one of the 53 was created between **10 and 16 December** (10 Dec: 27, 11 Dec: 8, 12 Dec: 4, 13 Dec: 8, 16 Dec: 6); **none was created today**. Every workspace those folders belong to is gone from staging (0 workspaces). So today's runs left nothing in storage, and these are older test leftovers. **I deleted none of them**, because the rule was to delete only objects that clearly belong to test accounts of this session's runs, and these do not. They are orphans holding test PDFs, no live data. To remove them: tell me to, and I will delete exactly those 29 folders and list each file; or in the Supabase dashboard (project `archta-staging`) open Storage, bucket `re-documents`, and delete the 29 workspace-id folders.

**Staging after everything (item 5).** Through the admin API: users 0, test-tagged users 0, workspaces 0, workspaces named e2e or test 0. Port 4001 is free and none of my processes is left.

**What this changes in "Not verified".** Verified now: the payment race (6/6) and the storage state. Still not verified: a complete `plans.js` run, and `velocity.js` past its setup, which is the only way to prove item 3. Both were ended by the connection, not by an assertion, and both are worth one run when the staging host answers for fifteen minutes in a row rather than for twenty requests. Separately noted: a harness that gives up its teardown after one 503 leaves accounts behind (it did here); it should retry the delete, which is a harness change I did not make (Parked below).

