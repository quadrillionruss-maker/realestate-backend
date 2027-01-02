# Metric reconciliation: why the pages disagree

2026-12-25. Diagnosis only. No calculation, code, migration or commit was changed.

## Short answer

| # | Reported gap | Reproduced? | Verdict |
|---|---|---|---|
| 1 | Overdue: Reports ₦494.7m, Intelligence ₦486.1m | Yes | **Bug.** Reports ignores part payments on overdue installments. |
| 2 | Outstanding: Reports ₦542m, Payments ₦533.3m | Yes | **Bug.** Reports ignores part payments on every open installment. |
| 3 | Collected: ₦192.7m on Reports, ₦0 monthly on Sales Velocity | Partly | Sales Velocity has **no naira "collected" figure**. "₦0 this month or last 12 months" beside a lifetime total does reproduce on Reports, Dashboard and Intelligence: **unlabelled window** plus how imports date payments. |
| 4 | "No collections recorded" while Intelligence counts 108 payments | Yes | **Unlabelled window.** The chart is the last 12 months; the 108 is all time. |
| 5 | 15 units and 1 sold on Reports, 0 available on Sales Velocity | Yes | **Not a disagreement.** The other 14 are reserved, and Reports does not show "reserved". |

The reproduction also found worse errors than the five reported: **reallocated overpayments are counted as cash twice**, **the Payments page and Dashboard are wrong above 1,000 installment rows**, and **restructuring a plan lowers the contracted value**. See "Parked".

## Method

- Staging only, through the app's REST API, with disposable accounts (`scratchpad/metric-repro.js`, outside the repo).
- One thing was imitated: the overdue sweep (cron is off), by setting past-due rows to `overdue` through the staging REST API, scoped to the disposable workspace.
- **W1** adds one cause at a time and reads every page after each. **W2** is an imported book: 12 buyers × 9 payments starting 30 months ago, 1 outright sale, 2 units held without a plan.
- W2's numbers were **chosen** to match the review (15 units, 1 sold, 108 payments). This shows a mechanism that produces them, not that the reviewed workspace has this data. I have not seen that workspace.
- Incidents: the first W2 attempt hit HTTP 503 from staging, which also blocked teardown. Its two accounts were deleted afterwards and verified gone. A second attempt had one request exceed 60 s and tore down cleanly. The third ran in small import chunks and passed. All teardowns are verified: no matching users or workspaces remain.
- "Page" figures are computed from each page's own endpoint the way `frontend/screens.js` does it. No browser was used.

## Measured results

₦ millions. R = Reports, P = Payments, D = Dashboard, I = Intelligence.

| Step | Contracted R | Collected R / I month | Outstanding R / P / D | Overdue R / D / I |
|---|---|---|---|---|
| S1 6m plan, 4 past due, not yet swept | 6 | 0 / 0 | 6 / 6 / 6 | **0** / 5 / 5 |
| S2 +0.4m part payment, overdue row | 6 | 0.4 / 0.4 | **6** / 5.6 / **6** | **0** / 4.6 / 4.6 |
| S3 +0.1m part payment, future row | 6 | 0.5 / 0.5 | **6** / 5.5 / **6** | 0 / 4.6 / 4.6 |
| S4 after sweep | 6 | 0.5 / 0.5 | **6** / 5.5 / **6** | **5** / 4.6 / 4.6 |
| S5a second buyer 4m, 1m paid | 10 | 1.5 / 1.5 | 9 / 8.5 / 9 | 8 / 7.6 / 7.6 |
| S5b that reservation cancelled | 6 | 1.5 / 1.5 | 6 / **8.5** / **9** | 5 / 4.6 / 4.6 |
| S6a third buyer 6m, 2m paid | 12 | 3.5 / 3.5 | 10 / 12.5 / 13 | 9 / 8.6 / 8.6 |
| S6b that plan restructured | **10** | 3.5 / 3.5 | 10 / 12.5 / 13 | 5 / 4.6 / 4.6 |
| S7 +3m plan, one installment waived | 13 | 3.5 / 3.5 | 12 / 14.5 / 15 | 5 / 4.6 / 4.6 |
| S8a +3m plan, 1.5m paid on a 1m installment | 16 | 5 / 5 | 14 / 16.5 / 17 | 5 / 4.6 / 4.6 |
| S8b 0.5m excess reallocated (no new money) | 16 | **5.5** / 5 | 14 / 16 / 17 | 5 / 4.6 / 4.6 |
| S9 import, 2m "paid" on future installments | 19 | **7.5** / 5 | 15 / 17 / 18 | 5 / 4.6 / 4.6 |
| S10 +1,200 installment rows | 1219 | 7.5 / 5 | 1215 / **990** / **996** | 5 / 4.6 / 4.6 |

W2 (imported book):

| Step | Contracted | Collected to date (R) | R 12-month chart | R collected this month, D, I | Outstanding R = P = D | Overdue R / D / I | I payments used | Units (total / sold / reserved / available) |
|---|---|---|---|---|---|---|---|---|
| T1 before sweep | 236 | 128 | 0 (no payments) | 0 | 108 | **0** / 108 / 108 | 108 | 15 / 1 / 14 / 0 |
| T2 after sweep | 236 | 128 | 0 (no payments) | 0 | 108 | 108 / 108 / 108 | 108 | 15 / 1 / 14 / 0 |

Sales Velocity reported the same units in W2: 15, sold 1, available 0.

## Where each figure comes from

| Figure | Page | Producer |
|---|---|---|
| Contracted, collected, outstanding, overdue, units | Reports | `src/services/investorReportService.js:147-195` (route `GET /reports/investor`, `src/routes/reports.js:112-133`; screen `frontend/screens.js:10102-10113`, "By project" from `:10153`) |
| Collections, last 12 months | Reports | `src/routes/reports.js:404-455`; screen `screens.js:10133-10150` |
| Outstanding | Payments | `src/routes/payments.js:142-254`; screen `screens.js` `R.screens.payments` + `groupScheduleByBuyer` |
| Collected this month, outstanding, overdue, units | Dashboard | `src/routes/dashboard.js:104-289` |
| Overdue, collected by month, payments used | Intelligence | `src/services/forecastService.js:716-965` (ledger), `:1046-1220` (assembly), `:1428-1470` (loading) |
| Units, available, sold | Sales Velocity | `src/services/salesVelocityService.js:55-110`, `salesVelocityRules.js:423-706`; screen `R.screens.velocity` |
| The one overdue definition | shared | `src/services/overdueService.js:206-245` |

## Definitions as they are today

All figures are "as of the request" (Lagos date for "today"). Intelligence is cached for 30 s. All pages exclude voided and soft-deleted payments, and all include imported records except the Sales Velocity funnel.

### Overdue

| | Reports | Dashboard and Intelligence |
|---|---|---|
| Which rows | status = `overdue` only | `overdue`, plus `pending` past the 18:00 cutoff |
| Amount | full `amount_due` | `amount_due` minus live payments |
| Waived | excluded | excluded |
| Superseded plans | takes the **first** plan in the list, not the active one | active plan only |
| Cancelled reservations | excluded | excluded |
| Outright | excluded | excluded |
| Rentals | included | included |

### Outstanding

| | Reports | Payments | Dashboard |
|---|---|---|---|
| Amount | full `amount_due` | `amount_due` − live payments, floor 0 per row | full `amount_due` |
| Waived | excluded | excluded | excluded |
| Superseded plans | first plan, not necessarily active | active only | no plan filter |
| Cancelled reservations | excluded | **included** | **included** |
| Outright, rentals | included | included | included |
| Overpayment not yet reallocated | not netted | not netted | not netted |
| Row limit | none hit at this size | **1,000 rows, paid rows count too** | **1,000 rows** |

### Collected

| | Reports "to date" | Reports chart | Reports/Dashboard "this month" | Intelligence |
|---|---|---|---|---|
| Window | all time (optional from/to) | last 12 months, **UTC** month buckets | Lagos month start, **no end** | by Lagos month, not beyond today |
| Future-dated | included | outside the chart | **included** | excluded |
| Reallocation rows | **counted again** | **counted again** | **counted again** | excluded |
| Cancelled reservations' money | included | included | included | included |

### Contracted and units

- **Contracted (Reports):** non-cancelled reservations; `total_amount` of the first plan in the list, else the unit's list price. It ignores `original_total_amount`, so restructured plans shrink. Waived installments stay in.
- **Units:** every page counts `re_units.status`. Reports falls back to the project's declared `total_units` when a project has no unit rows. The "By project" table shows total and sold, not reserved or available.

### "Unlinked" reservations

A reservation with no payment plan counts in Reports' contracted value at list price and adds nothing to outstanding or overdue on any page. Intelligence loads only reservations whose unit has a project.

## Item by item

**1. Overdue: bug.** Reports does not subtract part payments (0.4m difference at S4). A second, separate difference: before the evening sweep Reports omits past-due rows that the other pages already count (S1: ₦0 against ₦5m; W2 T1: ₦0 against ₦108m).

**2. Outstanding: bug.** Reports does not subtract part payments on any open row (S3 and S4: 6m against 5.5m, which equals contracted − collected). Cancelled reservations push the other way: Payments and Dashboard keep counting them, Reports does not.

**Are ₦8.6m and ₦8.7m the same records?** Probably, but it cannot be proved from the screenshots.
- In the code, the records behind gap 1 (part payments on overdue rows) are a subset of those behind gap 2 (part payments on all open rows).
- The screen rounds to ₦0.1m. Gap 1 is therefore anywhere from 8.5 to 8.7, and gap 2 from 8.6 to 8.8. They may be identical, or differ by about ₦0.1m of part payments on installments not yet due.
- The review's ₦533.3m equals contracted − collected exactly, which suggests no cancellations, waivers or unallocated overpayments are distorting that workspace.
- To settle it: sum `amount_outstanding` against `amount_due` for its rows with a part payment, split by overdue and pending.

**3. Collected: not found as described.** The Sales Velocity code and its response hold no naira collected figure. The ₦0 was most likely "Collected this month" (Dashboard), "Collected so far" (Intelligence) or the Reports chart, all of which show 0 in W2 beside ₦128m to date. A screenshot would confirm which.

**4. "No collections recorded": unlabelled window, fed by import dating.** The history import dates each payment on the installment's **due date** (`src/routes/imports.js:728-813`), not when the money arrived. An old book therefore lands entirely outside the last 12 months. The empty-state text ("No collections recorded yet") is false, and sits below "Collected to date ₦128m". Intelligence's 108 counts all-time payments of buyers with enough history, not recent ones. Each imported date is an assumption, so this is also a data-quality issue.

**5. Units: labelling.** Total 15 = sold 1 + reserved 14 + available 0 on every page.

## Proposed definitions (not implemented)

| Concept | Proposed definition |
|---|---|
| **Contracted** | Sum over non-cancelled reservations with a plan of the active plan's contract value (`restructureService.contractValue()`). Holds without a plan are shown separately, not added. |
| **Collected** | Live payments (not voided, not deleted), **excluding reallocation rows**, dated no later than today, bucketed by Lagos date. Every figure states its window ("all time", "this month", "last 12 months"). Money on cancelled reservations stays in, and is shown as its own line. |
| **Outstanding** | Active plans of non-cancelled reservations: for each non-waived installment, `amount_due` − live payments, floor 0. Unallocated overpayment is shown separately. |
| **Overdue** | `overdueService.summarizeOverdue`, unchanged, everywhere. |
| **Units by status** | Counts of live `re_units` rows by status, always showing available, reserved and sold, which must add up to the total. A declared `total_units` is labelled "planned" and never mixed in. |

Outstanding will **not** equal contracted − collected when there are cancellations, waivers, overpayments or holds without a plan. If one screen shows all three, show those four as the bridge between them.

**Decisions needed from you**
1. Do waived amounts come out of contracted value?
2. Should an unallocated overpayment reduce outstanding at once?
3. Is money kept on a cancelled reservation "collected"? Refunds are recorded in two places: the closure outcome "refunded" (migration 125) and Paystack refund events (migration 127). Neither was tested here, and no definition above subtracts them yet. (Corrected: an earlier version said nothing records a refund.)
4. Should an import keep due-date payment dates, require a real date, or mark them "date unknown"?

**Pages that would change**

| Page or output | Changes |
|---|---|
| Reports investor tiles and "By project" (`investorReportService.js`) | contracted, collected, outstanding, overdue, show reserved |
| Reports collections chart and heatmap (`reports.js:404-455`, `:662-685`) | reallocations, Lagos months, paging, empty-state wording |
| Reports custom export (`reports.js:513-547`) | paid = actual payments, not `amount_due` of paid rows; overdue |
| Payments (`payments.js`, `screens.js`) | cancelled reservations, server-side total instead of 1,000 rows |
| Dashboard (`dashboard.js`) | outstanding, collected this month, paging |
| Group dashboard (`groupService.js:185-285`) | same as investor report |
| VAT summary (`investorReportService.js`) | reallocations |
| Buyer drawer (`screens.js` ~3767) | superseded plans, part payments |
| AI assistant and daily brief (`aiAssistantService.js:143-210`, `aiBrief.js:121-130`) | overdue |
| Intelligence | "payments used" label only |

## Tests

**Already comparing across pages**
- `src/test/logic.test.js`: forecast overdue equals `summarizeOverdue`; Dashboard overdue tile equals forecast overdue; statement equals portal (contract, paid, balance); investor, group and dashboard agree on the Lagos month boundary.
- `tests/e2e/outright.logic.js`: the screens share `isInstallmentPlan`.

**Missing**
- Reports against Intelligence or Dashboard for overdue.
- Reports against Payments and Dashboard for outstanding.
- A fixed scenario asserting each identity: part payment, cancellation, restructure, waiver, reallocation, future-dated payment.
- Contracted unchanged by a restructure.
- Collected unchanged by a reallocation, on every page.
- More than 1,000 rows.
- Unit counts across Reports, Dashboard and Sales Velocity.

## Parked

Outside the five items. "Measured" means reproduced above; "code" means read, not run.

| Severity | Finding | Evidence |
|---|---|---|
| **High** | A reallocated overpayment counts twice in collected (Reports, Dashboard; also chart, heatmap, group, VAT). An investor or tax figure can exceed money received. | Measured S8b (Reports); Dashboard same step; others code |
| **High** | Payments outstanding drops rows past 1,000 (ordered by due date): ₦990m shown where about ₦1,217m is owed. | Measured S10 |
| **High** | Dashboard outstanding is also cut at 1,000 rows. | Measured S10 |
| **High** | Restructuring lowers Reports' contracted value (12m → 10m). | Measured S6b |
| **High** | Payments and Dashboard keep a cancelled reservation's balance as owed. | Measured S5b |
| Medium | Future-dated imported payments count in "collected this month" and "to date". | Measured S9 |
| Medium | A group dashboard uses the same gross, first-plan, unpaged logic as the investor report. | Code |
| Medium | Buyer drawer adds up superseded plans, so a restructured buyer's contract may look doubled. | Code |
| Medium | AI assistant and daily brief quote gross overdue, without plan or cancellation filters in the assistant. | Code |
| Medium | Collections chart and investor top-level queries are unpaged; past 1,000 payments the chart would keep the oldest and lose recent months. | Code |
| Medium | Imported past-due rows read as not overdue on Reports until the next sweep. | Measured W2 T1 |
| Low | Collections chart buckets by UTC month, not Lagos. | Code |
| Low | Overdue differs by a sweep's timing between pages. | Measured S1 |
| Low | Staging returned 503 once during the run, and one request (likely the 15-row import) passed 60 s. Causes not investigated. | Observed |
