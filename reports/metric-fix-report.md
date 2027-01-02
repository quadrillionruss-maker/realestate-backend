# One set of financial figures across every page

2026-12-25. Builds on [metric-reconciliation.md](metric-reconciliation.md). Nothing was committed, no migration was run, and no stored money value is rewritten by any of this.

## Summary

- All shared figures now come from one module, [financeFigures.js](../src/services/financeFigures.js). Payments, Reports, Intelligence, Dashboard and Sales Velocity call it, as do the group dashboard, investor report, exports, buyer panel, AI assistant and daily brief.
- The identity **contracted = collected + waived + outstanding** holds per reservation, project and workspace, and Reports shows it.
- All bugs in the diagnosis report are fixed: part payments ignored, overpayment counted twice, the 1,000-row cut, restructuring lowering contracted, and cancelled reservations still owed.
- **No migration is needed.**
- **Decide before shipping:** restructuring a plan still re-bills amounts that had been waived (Parked, High).

## Definitions

Per reservation; every total is a sum of reservations. Money is added in kobo.

| Concept | Definition |
|---|---|
| **Contracted** | The current plan's contract value (`restructureService.contractValue`: the original total after a restructure), plus what was paid on an earlier term the current plan does not include (a rental renewal). Waived amounts do not reduce it. Cancelled reservations and holds without a plan are 0 (holds are counted and noted). |
| **Waived** | The unpaid part of the current plan's waived installments. |
| **Collected** | Money applied to the contract: live payments, less credit moved out (plus moved in), less refunds, capped at contracted − waived. |
| **Credit** | Money applied beyond that cap. Shown as "credit ₦X". |
| **Outstanding** | contracted − collected − waived. Never negative. An unassigned overpayment reduces it at once. |
| **Overdue** | `overdueService.summarizeOverdue`, per installment, on the current active plan of a live, non-outright reservation. |
| **Unallocated credit** | Money paid above an installment and not yet moved to another. Shown beside overdue, which it does not reduce. |
| **Retained from cancelled** | Money applied on a cancelled reservation. A closure with outcome "refunded" retains nothing and counts no cash. |
| **Cash received** | collected + credit + retained + payments linked to no reservation. |
| **Refunds** | Paystack `refund.processed` events are subtracted from their payment. A refund event with no comparable amount is counted and noted, not subtracted. |
| **Period figures** | Dated payments only, up to today, in Lagos months. Reallocation rows are never new money. |
| **Undated payment** | An imported payment with no date in the file. Counted in all-time figures, in no period, shown as "Date unknown". |
| **Units by status** | Counts of live unit rows: available, reserved, sold, other. A project's declared `total_units` is shown as "planned", never mixed in. |

Two readings I applied, stated earlier in the session and not objected to: in the identity, "collected" is money applied to the contract (cash received is that plus credit, retained and unlinked); and closing a reservation as "refunded" treats all money on it as refunded, because no refund amount is recorded there.

"Collected to date" on the Reports tile is now labelled **"Cash received to date"**, because it includes credit and retained money.

## The five gaps

**1. Overdue: Reports ₦494.7m against Intelligence ₦486.1m. Fixed.** Reports ignored part payments and, before the evening sweep, omitted past-due rows. Both now use `summarizeOverdue` through the shared module.

**2. Outstanding: Reports ₦542m against Payments ₦533.3m. Fixed.** Same cause on all open installments. Whether the ₦8.6m and ₦8.7m are the same records **cannot be proved** from the screenshots: the screen rounds to ₦0.1m, so gap 1 is anywhere from 8.5 to 8.7 and gap 2 from 8.6 to 8.8. In the code, gap 1's records are a subset of gap 2's. Payments also now excludes cancelled reservations and reduces outstanding by unallocated credit.

**3. Sales Velocity "monthly collected: ₦0". No such naira figure exists; the zero-looking sections are explained and a real money figure added.** Fields checked:

| Section | Fields | Can read 0 while payments exist? |
|---|---|---|
| Overview tiles | `overview.paid_reservations`, `reservation_to_payment` | Yes |
| Funnel | `funnel.stages` (initial payment) | Yes |
| Reservation to payment | eligible, paid, pending, cancelled, rate, by sale type | Yes |
| Compared with before / monthly history | Reserved and Paid counts per month | Yes |
| Inventory absorption | "Initial payment" count | Yes |
| Projects, property types, price bands, agents | paid and initial-payment counts | Yes |

None is a sum of money. They count only inquiry-linked reservations made in the app, and an undated or late-recorded payment sets no initial-payment date. That is the funnel's intended cohort, so the counts are unchanged. The page now has **Money and stock** (collected in the period, collected all time, undated count, units now, all from the shared module) and says how many paid reservations are not in the funnel. Tested with imported payments that have no date and no inquiry link.

**4. "No collections recorded" against 108 payments. Fixed.** The chart is labelled "last 12 months", with the all-time amount and count, earliest dated payment and undated count beside it. The empty state says "No dated payments in the last 12 months" when payments exist. Imports no longer use the due date as the payment date. Intelligence shows a "Your book today" card labelled all time.

**5. Units. Fixed.** Reports' "By project" shows Available, Reserved and Sold (on a phone, on one line under the project name). Every page counts units with `unitsByStatus`.

## What changed

Line numbers are as of this report.

| File | Change |
|---|---|
| `src/services/financeFigures.js` (new) | `buildBook` :85, `summarize`, `unitsByStatus`, `monthlyCollected`, `collectedBetween`, `load`, `loadCustomerBook`, `netOwedRows` |
| `src/utils/pagedFetch.js` (new), `src/middleware/orgContext.js:39` | Every database read past 1,000 rows is paged in full; a failed page fails the read |
| `src/utils/paidDate.js` (new) | The "date unknown" marker |
| `src/services/investorReportService.js:54-190` | All figures and the from/to window from the module |
| `src/services/groupService.js:198-220` | Same, per branch |
| `src/routes/dashboard.js:98-222` | Same; at-risk list excludes superseded and cancelled and uses the one overdue rule; promises read in chunks |
| `src/routes/payments.js:144` | New `GET /payments/summary` |
| `src/routes/payments.js:173-202` | `limit=all`; cancelled reservations excluded |
| `src/routes/payments.js:605, :633` | New `GET /payments/undated`, `POST /payments/undated/dates` (`payments.backdate`; only changes rows still marked unknown; audited) |
| `src/routes/reports.js:249-286` | Rental income and vacancy from the module |
| `src/routes/reports.js:369` | VAT: Lagos months, no reallocation rows |
| `src/routes/reports.js:412-421` | Collections response is now `{as_of, months, all_time, undated, first_payment_date}` |
| `src/routes/reports.js:486, :574` | Custom export money columns from the ledger |
| `src/routes/reports.js:613, :638` | Heatmap: no reallocations, no undated |
| `src/routes/reports.js:731, :784` | CSV exports say "Date unknown" |
| `src/services/forecastService.js:182, :1195, :1479` | Figures from the module; undated rows are not forecast evidence |
| `src/services/salesVelocityService.js:532` | `money` block |
| `src/routes/customers.js:431` | `figures` for the buyer panel (superseded plans no longer added twice) |
| `src/routes/imports.js:400-816` | `paid_date` accepted on installment rows; otherwise marked unknown |
| `src/services/paystackService.js:296-346` | A covered installment with an undated payment has no paid date |
| `src/services/aiAssistantService.js:142-189, :659`, `aiBrief.js:238` | Collections and overdue net of part payments, without reallocations, cancelled or superseded rows |
| `creditScoreService`, `developerDnaService`, `defaultRiskService`, `behavioralFingerprintService`, `contactTimingService` | Undated payments are not read as early or late |
| `projectHealthService`, `contractorService`, `developerDnaService` | Reallocation rows not counted as collections |
| `src/services/escrowService.js:143` | Removed `.limit(500)` under a summed total |
| `statementService`, `receiptService`, `buyerExportService`, `frontend/realestate.js`, `frontend/portal.js` | Unknown dates print "Date unknown" |
| `frontend/screens.js` | Dashboard scope line (:852), buyer panel (:3786), Payments (:6328), Intelligence card (:9023), Reports bridge, chart note and add-dates dialog (:9937-9981), Velocity section (:12763) |
| `frontend/realestate.css`, `frontend/service-worker.js` | Phone-only unit line; `SHELL_CACHE` v45 → v46 |

## Reads past 1,000 rows

A scan found 233 of 346 database read statements with no paging. Rather than edit each one, the client itself now pages any such read ([pagedFetch.js](../src/utils/pagedFetch.js)), so all of them are covered, including ones added later. It also covers explicit limits above 1,000 and the three read-only workspace-listing RPCs, with a 500,000-row ceiling that errors rather than truncates.

Those that handled money (all covered):

| Area | Where |
|---|---|
| Dashboard | `routes/dashboard.js` (replaced by the module) |
| Payments | `routes/payments.js` schedule and history |
| Reports and exports | `routes/reports.js` VAT, collections, heatmap, rental; `services/buyerExportService.js:61`; `services/investorReportService.js`, `groupService.js` |
| Buyers | `routes/customers.js` payments for paid-so-far and unallocated credit (about :603-:666) |
| Intelligence and AI | `services/forecastService.js` (already paged), `aiAssistantService.js`, `aiBrief.js`, `developerDnaService.js`, `projectHealthService.js`, `behavioralFingerprintService.js` |
| Commissions and reps | `routes/commissions.js`, `routes/salesReps.js`, `services/commissionService.js` |
| Daily jobs and collections | `overdueService.js`, `overdueAlerts.js`, `campaignService.js`, `reconciliationService.js`, `contractorService.js`, `escrowService.js` |

Explicit limits left in place because they are display lists, not sums: `routes/commissions.js:55` (list, 500), `routes/logs.js:22`, `adminService.js:776, :825`, `clientErrorService.js:51`, `inquiryService.js:917, :934`, `platformAlerts.js`, `salesVelocityService.js:281`, `projectHealthService.js:185` (activity signal). `.in()` lists with thousands of ids can overflow a request URL; the new code chunks them by 100. Older ones were not all checked (Parked).

## Migration

**None.** `re_payments.paid_at` is `NOT NULL`, so "date unknown" is written as `1970-01-01T00:00:00Z`, which every "since <date>" filter already excludes and every screen and export shows as "Date unknown". The cost: any future code reading `paid_at` must use `isUndated` from [paidDate.js](../src/utils/paidDate.js).

## Existing data affected by the import rule

- **Staging:** none. It currently holds 0 imported reservations and 0 live payments.
- **Production:** not looked at. Run [2026-12-undated-imports-preview.sql](../scripts/one-off/2026-12-undated-imports-preview.sql) (read-only). It counts, per workspace, imported payments dated on their installment's due date, and how many of those are dated in the future. It needs migration 113 applied. It was run against a freshly migrated local database, not production.

Nothing is rewritten. Those rows keep their due-date dates and still appear in period figures. The "add the dates" dialog only works on payments already marked unknown, so correcting old rows needs a separate, approved one-off.

## Tests

`npm test`: all 12 suites pass.

New [finance.test.js](../src/test/finance.test.js) (`npm run test:finance`): one dataset (part payments, overpayment, reallocation, waiver, cancelled with retained money, cancelled and refunded, partial refund, restructure, undated import, payment with no reservation, more than 1,100 installments and payments, unallocated credit, credit beyond the contract, units in all three states). It runs the real routes and database client against an in-memory database server capped at 1,000 rows, and asserts that Payments, Reports, Intelligence, Dashboard and Sales Velocity return the same figures and that the identity holds. The clock is fixed.

Mutation results, all caught (22 of 22 checks pass):

| Broken on purpose | Caught |
|---|---|
| Paging removed | yes |
| Part payments ignored in outstanding | yes |
| Moved overpayment counted twice | yes |
| Waived reducing contracted | yes |
| Waived not shown | yes |
| Cancelled still owed | yes |
| Retained money dropped | yes |
| Refunded closure still counted | yes |
| Refunds not subtracted | yes |
| Restructure lowering contracted | yes |
| Credit not capped (negative outstanding) | yes, after adding a credit case; the first dataset missed it |
| Overdue ignoring part payments | yes |
| Unallocated credit lost | yes |
| Unlinked money dropped | yes |
| Undated money treated as dated | yes |
| Units miscounted | yes |

Existing tests changed because they were tied to the old queries: the dashboard overdue and month fixtures, the group, dashboard, investor and assistant date mutations (now aimed at the shared module), the at-risk fixture (now states plan and reservation status), two source-text checks, the outright import message, and the suite list. Each still tests the same behaviour.

## Staging runs

All on staging, through the REST API only.

| Run | Result |
|---|---|
| `payment-flow.js` | All steps passed; teardown verified |
| `payment-race.js` | 6 of 6 rounds passed |
| `plans.js` | 280 passed, 0 failed, 2 not verified (below) |
| `velocity.js` | 96 passed, 1 failed: the Agents table is 6px wider than its box at 1280px (scrolls; not changed here; parked) |
| Browser pass, 1280px and 390px, page and API on different origins, final code | **92 passed, 0 failed**, clean console and no failed calls on every screen; teardown verified |

The browser pass covers dashboard, at-risk, payments and its drawer, reports, intelligence, Sales Velocity, the buyer drawer, the restructure dialog, the buyer portal, and saving a date in the "undated payments" dialog. The first attempt (54/13) failed on faults in the script, not the app.

`payment-flow.js`, `payment-race.js`, `plans.js` and `velocity.js` ran before the at-risk and restructure fixes.

**Five passes re-run once on the final code** (26 Dec, 08:25–08:50 Lagos, one at a time, 1280px and 390px):

| Pass | Passed | Failed | Previous run |
|---|---|---|---|
| Sign-up approval (`batchH-browser.js`) | 41 | 2 | 41 / 2 |
| 2FA, six roles and "workspace requires 2FA" (`mg-browser.js`) | 83 | 0 | 83 / 0 |
| Hashed invitation links | 25 | 0 | 25 / 0 |
| Branch access links | 23 | 0 | 23 / 0 |
| Import wizards | 37 | 0 | 37 / 0 |
| **Total** | **209** | **2** | |

The 2 failures are the known finding K7 from the migration gap report: the admin dashboard has no narrow-screen layout (981px wide in a 390px window). This change does not touch it. Each teardown reported no problems.

## Follow-up, 26 December

**Restructuring leaves waived amounts out** (your decision): new balance = contract − paid − waived.
- `restructureService.js`: `waivedKobo` and `carriedWaivedKobo`. What earlier restructures left out is derived (contract − carried − new total), so no migration and no stored value is rewritten. Plans restructured before this re-billed the waived amount and derive 0, so they are unchanged.
- The same rule now applies to the module (`financeFigures.js`), the buyer statement, the portal balance (with a "waived, not owed" line) and the demand letter.
- The restructure dialog states the waived amount. A failed payments read now stops the restructure; before, it was read as "nothing paid", which would bill the whole contract again.
- Tests: four in `finance.test.js` (27/27 in the file), a new dataset case, and a mutation that re-bills waived money and is caught. On staging, contracted, waived, collected and outstanding were identical before and after, and the new plan billed exactly ₦1,000,000. `npm test`: all 12 suites passed.

**Also fixed:** the dashboard at-risk list now uses the one overdue rule (seen in the browser), and "How the money adds up" heads its second block "What makes up cash received".

## Buyer documents and portal, checked on staging

One restructured reservation with a waived installment, both PDFs opened and read against the staff screen (13 checks passed, both widths):

| Figure | Screen | Statement PDF | Demand letter | Portal |
|---|---|---|---|---|
| Contracted | ₦1,200,000 | ₦1,200,000 | ₦1,200,000 | ₦1,200,000 |
| Paid | ₦266,000 | ₦266,000 | ₦266,000 | ₦266,000 |
| Waived | ₦100,000 | ₦100,000 (note under the schedule) | ₦100,000 | ₦100,000 |
| Outstanding | ₦834,000 | ₦834,000 | ₦834,000 | ₦834,000 |
| Overdue | ₦162,000, 2 | ₦162,000 | 2 missed | ₦162,000, 2 |

Fixed on the way:
- The demand letter had no waived line, so contracted less paid (₦934,000) did not equal its outstanding (₦834,000). It now has "Amount Waived".
- The demand letter counted only installments already stamped overdue, and the portal summed their full amounts. Both now use the one overdue rule, net of part-payments, and a failed payments read stops the letter.
- **Portal labels:** after a restructure, untouched old installments are no longer listed as "Waived"; a part-paid one reads "Rescheduled", and old rows are marked "earlier plan".

## Not verified

- **Production data.** Nothing on production was read, so whether the two review gaps (₦8.6m and ₦8.7m) come from the same records is still unproven.
- **From `plans.js`:** expired invitation dates, and reading the plan and ledger rows directly from the tables.
- **Playwright `*.spec.js` specs** were not run.
- **The date-preview SQL** ran on an in-process Postgres with all migrations, not on staging.

## Parked

| Severity | Finding |
|---|---|
| **Must-do before Paystack goes live** | A refund does not reopen the installment. Decided 26 Dec: it reopens, shows on the statement and portal, creates a staff task, and gets no automatic buyer message or escalation until staff review it. Not built now: it needs a migration (a review hold on the installment) and every sender (sweep, alerts, escalation, agents, campaigns, reminders, bot) has to honour it. Until then a refunded installment stays "paid", so nothing is sent; the book subtracts the refund from collected, but restructure, statement and portal ignore it. |
| Medium | Unpaid rent on a superseded rental term drops out of contracted when the tenancy is renewed. |
| Medium | A closure with outcome "transferred" would count the money twice if it were also recorded on the new reservation. |
| Medium | A lost Paystack dispute is not subtracted from collected. |
| Medium | `POST /payments/:id/record` took 23 to 35 seconds in the staging payment-flow run; cause not investigated. |
| Medium | A refunded reservation that is re-opened counts its old payments again. |
| Low | The assistant, morning brief, campaigns, escalation and overdue alerts still pick up only installments already stamped overdue (`aiAssistantService.js:147`, `:675`, `aiBrief.js:125`, `campaignService.js:169`, `escalationService.js:103`, `overdueAlerts.js:71`), so one past its cutoff is missed until the next sweep. |
| **Needs your decision** | The demand letter demands the whole outstanding balance (₦834,000 in the test) within 14 days, though only the arrears (₦162,000) are past due. Unchanged by this work; whether the contract allows calling in the whole balance is a legal question. |
| Low | The statement's "Next payment" can be a past date (the oldest unpaid installment), while the portal's is the next one not yet due. |
| Low | The statement's payment history repeats installment numbers after a restructure, with no "earlier plan" mark. The demand letter rounds to whole naira. |
| Low | Sales Velocity: the Agents table is 6px wider than its box at 1280px. |
| Low | Some older `.in()` queries are not chunked and could overflow the request URL in a very large workspace. |
| Low | Every page that shows these figures now reads the workspace's whole book per request. Fine at current sizes; at tens of thousands of installments it should be cached or aggregated in the database. |
| Low | Daily jobs' workspace list depends on the RPCs being present. |

## CLAUDE.md updates owed

I did not edit it. To record: the shared module and these definitions; `pagedFetch`; the "date unknown" rule and `paid_date` on installment import rows; the three new payments routes; the new collections response; `npm run test:finance`; `SHELL_CACHE` v46.
