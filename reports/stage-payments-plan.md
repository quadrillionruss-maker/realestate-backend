# Construction-stage payments: plan (report only)

31 December 2026. Read from the `main` working tree and the three worktrees. No code changed, no migration written. Nothing was run; every behaviour below comes from reading the code.

## Before anything else

1. **Uneven installments do not exist.** `installmentService.buildSchedule` only splits a total equally. A 30/20/20/20/10 plan cannot be created today, with dates or with stages. This has to be built first.
2. **Your example has a stage the product does not have.** Stages are fixed by a database check: Foundation, Superstructure, Roofing, Finishing, Handover. There is no "Windows".
3. **The three waiting branches have no commits.** `gate-art`, `item11-team-default` and `ux-fixes` all point at `df135a8`, the same commit as `main`. Their work is uncommitted files in `.claude/worktrees/`, so merging the branches now would merge nothing. `item11` and `ux` also change several of the same files. `main` itself holds the uncommitted preview fix.
4. **A completed stage cannot be undone from the screen.** Lowering the percentage saves the number but leaves the stage "completed" (details in 1.1). This is true today, with or without stage payments.

## Part 1: what exists

### 1.1 Milestones

- **Storage:** `re_construction_milestones` (migration 022). One row per project per stage: target date, completed date, percentage, status, up to 10 photos, `notified_at`. Rows are created the first time someone opens them.
- **Scope:** per project. Nothing per block or per unit.
- **Who completes one:** `construction.manage`: owner, sales director, and a branch manager with the "Projects and units" permission. `PATCH /projects/:id/milestones/:milestoneId`, `constructionService.updateMilestone`.
- **What completes it:** status "completed", or the percentage reaching 100. Stages can be completed in any order.
- **Side effects:** every buyer on the project is emailed once, a timeline event is logged, and an audit entry is written (not reversible).
- **Undo:** the screen sends only the target date and percentage, so it cannot set the status back. The API can, though the completed date stays unless it is also cleared, and buyers are never re-emailed.

### 1.2 Link to installments

None. `re_installment_schedule.due_date` is `date not null`, and no schedule row refers to a stage. Only contractor payments (money out) have a `milestone_id`.

### 1.3 Every reader of a due date

"Undated" means a stage installment whose stage is not yet released, under the design in Part 2.

**Gives a wrong answer or fails with an undated row. Must change.**

| File | Function | What would happen |
|---|---|---|
| `services/creditScoreService.js` | `computeFromHistory` | A buyer who paid early is counted as **late** |
| `services/developerDnaService.js` | `computeAvgDefaultRate` | Same |
| `services/paymentStressService.js` | `evaluateInstallments` | Same, and the days-late figure is not a number |
| `services/defaultRiskService.js` | `dueRows` / timing risk | The risk score can become not-a-number |
| `services/hardshipService.js` | `applyPause` | Crashes on the date maths, after some rows have already moved |
| `services/referralService.js` | `allocateCredit` | Referral credit goes to unreleased stages **before** dated debts |
| `services/forecastService.js` | `buildRevenueModel` | The money silently disappears from scheduled and expected |
| `services/portalService.js` | `loadPortalAccount` | Label reads "by 6pm"; "next payment" can stick on the undated row |
| `services/collectionsAgent.js` | `findNearestOpenSchedule` | "Nearest" can stick on the undated row |
| `services/whatsappBotService.js` | `handleNextPayment`, `handlePayNow` | Buyer is told "due 1 January 1970" |
| `services/receiptService.js` | receipt "purpose" line | Receipt prints "due 1 January 1970" |
| `services/statementService.js` | `loadStatementData`, `scheduleBlock` | Statement reads "by 6pm" |
| `services/documentService.js` | `describePaymentPlan` | Letter says "N monthly installments of approximately…", false for any uneven or staged plan |
| `services/financeFigures.js` | `load` (open rows) | Passes the text "null" on as a date |
| `routes/reports.js` | `nextDue`, `loadCustomReportRows` | "Next due date" can read "null" |
| `frontend/screens.js` | `groupScheduleByBuyer`, `scheduleRow`, `scheduleActionRow`, `restructureModal`, `allocateOverpaymentModal` | Blank dates; earliest-due can stick |
| `frontend/portal.js` | `dueText`, schedule list | Shows the server's "by 6pm" |
| `ux-fixes` branch, `routes/dashboard.js` | `callContext` (new) | "Next due" can become "null" |

**Already leaves undated rows alone** (they filter by date in the database, or read only the `overdue` status, which an undated row never gets):

| File | Function |
|---|---|
| `services/overdueService.js` | `markOverdue`, `isPastDue`, `isOpenPastDue`, `summarizeOverdue` (the last two by accident of text comparison; make it explicit) |
| `services/overdueAlerts.js` | `notifyOverdue`, `remindUpcoming` |
| `services/aiBrief.js` | `gatherOrgState` |
| `services/aiAssistantService.js` | `gatherBaseContext`, `findNewlyMissedStableBuyers` |
| `services/escalationService.js` | `sweepEscalations` |
| `services/legalCaseService.js` | `paymentHistory` (demand letter counts) |
| `services/outcomeService.js` | `snapshotBuyerContext` |
| `services/campaignService.js`, `services/commissionService.js`, `services/planRecommendationService.js` | overdue counts |
| `services/paystackService.js` | `applyPaymentsToSchedule` (voiding a payment returns the row to pending) |
| `routes/dashboard.js` | `GET /`, `GET /at-risk` |
| `routes/payments.js` | `GET /schedule` (undated sort last), bulk waive |
| `routes/reports.js` | CSV due-date columns (blank; label them) |

**Not affected:** outright sales, rentals and renewal, contractor payments, tasks, promises (judged on the promised date), payment heatmap (payment dates only), recovery estimates (overdue money only), and the database payment-lock functions (balances only).

**Penalties:** none exist in the product.

**Creates schedules:** `routes/reservations.js`, `routes/imports.js` and `restructureService.js`, all through `createPlanWithSchedule`. None can express a stage.

## Part 2: smallest safe design

### 2.1 The key choice

An unreleased stage installment has **no due date**. The alternative, putting the expected date in `due_date` with a flag beside it, fails the wrong way: any reader that misses the flag calls the buyer overdue. With no date, a missed reader shows a blank or a bug, never a false demand (except the scoring bugs above, which the tests must cover).

### 2.2 Rules

- Each installment has **either** a date **or** a stage. Existing rows have dates and behave as now.
- The **expected date** is the stage's target date, read live, so one edit moves every forecast. A plan cannot use a stage with no target date.
- **Completing and releasing are two actions.** Completion records building progress. "Make payments due" is separate, previewed and confirmed. A mistyped 100% must never create debt.
- **Due date = the later of the completion date and the release day, plus the plan's grace days.** A back-dated completion can never make someone overdue at once.
- **Grace:** default 14 days, minimum 4, so the three-day reminder still fires.
- **Who can release:** a new permission, owner and sales director only.
- **One overdue definition:** stays in `overdueService.js`. Add there `isAwaitingStage(row)` and one "next open installment" picker (dated rows first), and use them everywhere.
- **Paying early** already works, because payment routes look at status, not date. A paid row with no date counts as on time.

### 2.3 Release preview

Buyers affected; money becoming due (net of payments already made); the due date; how many have already paid; buyers with no email; buyers on an approved payment pause.

### 2.4 Undo

| Row | Effect |
|---|---|
| Paid | Unchanged. The money and receipt stand |
| Part-paid | Date removed; the payment stays on the row |
| Unpaid, not yet overdue | Date removed |
| Unpaid and overdue | Date removed, status back to pending, then recalculate scores and lower the escalation stage, and send the buyer a correction |

Undo has its own preview. It refuses if an affected reservation has an open legal case, and lists any demand letters already issued. Messages already sent cannot be recalled. A new release dates from the new release day.

### 2.5 The four cases

- **A stage differs by block or unit:** not in version 1; a stage applies to the whole project. A developer building blocks far apart can set each up as its own project before selling.
- **A buyer joins after a stage is released:** that installment gets today plus grace, shown on the reservation form before saving. If the stage is complete but not released, they join the coming release.
- **A plan mixing dates and stages:** supported; "30% at signing" is an ordinary dated row.
- **A developer whose dates do not move when building is late:** they use dated installments, exactly as today. Nothing changes for them.

### 2.6 What the buyer sees

- **Before release:** "₦X, due after Roofing is completed. Expected around March 2027; this may change." A "Pay early" button. Not counted as overdue or as the next payment while any dated installment is open. If the target date has passed: "Expected date to be confirmed".
- **After release:** "Due 14 March 2027 by 6pm", then normal behaviour. They get an email and a portal notice with the amount and date, held during quiet hours.
- **After an undo:** back to the "before" wording, with a one-line correction.

### 2.7 Forecast

Target date in the future: count the money in the month of target date plus grace. Target date passed: leave it out of expected and show it as a separate "Waiting on construction" figure. A late building must not inflate this month.

## Part 3

### 3.1 Migration

Yes, one (next free number: 138).

- `re_installment_schedule`: `due_date` becomes optional; add `milestone_id`.
- Check: a row has a due date or a stage, and an undated row can never be `overdue`.
- `re_installment_plans`: add `grace_days`.
- `re_construction_milestones`: add `payments_released_at` and `payments_released_by`.
- Two database functions, release and undo, so each happens completely or not at all.

Apply it before deploying. Existing data is unaffected. **Once any stage row exists, rolling back to the old code is unsafe**, because the old code meets the failures in 1.3.

### 3.2 Files affected

- **New:** the migration; a small stage-release service and its routes.
- **Changed services:** `installmentService`, `overdueService`, `constructionService`, `permissions`, plus every file in the first table of 1.3, and `restructureService`, `paymentEvents` (de-escalation), `softDelete`/`erasureService` (check only).
- **Routes:** `reservations`, `projects`, `payments`, `reports`.
- **Frontend:** reservation form (uneven rows editor), Projects milestone window (release, undo, preview), Payments and buyer screens, `portal.js`, `service-worker.js` version.
- **Other:** `CLAUDE.md`, `schema.test.js`, `logic.test.js`.

### 3.3 Risks to money figures

- Buyers marked late who paid early (scores, stress category, risk).
- Money vanishing from the forecast, or a late project inflating it.
- A release or undo that half-completes.
- Referral credit landing on the wrong installment.
- Two clicks releasing twice, or a payment arriving during an undo.
- Uneven amounts not summing to the plan total to the kobo.
- Legal documents describing the plan wrongly.

Contracted, collected and outstanding should not change at all. Overdue should only ever contain dated rows.

### 3.4 Tests

1. **No change for existing plans:** same overdue, forecast, statement and portal output before and after, on one fixed data set.
2. Uneven and percentage splits sum exactly, in kobo.
3. An undated row is never overdue at any time of day, in every reader in the first table.
4. Paid early counts as on time in credit, stress, risk and developer scores.
5. Release: due date rule, back-dated completion, double click, preview figures equal to the result.
6. Undo with paid, part-paid and overdue rows; with a legal case open.
7. Late joiner, mixed plan, hardship pause, restructure, referral credit, voided payment.
8. Database checks in `schema.test.js`; a staging browser run from reservation to portal, before and after release.

### 3.5 Leave out of version 1

Per-block or per-unit stages; custom stage names; importing staged plans; restructuring into stages (a restructure produces a dated plan, with a warning); automatic release on completion; branch-manager release; penalties.

### 3.6 Decisions for you

| Decision | Recommendation |
|---|---|
| "Windows" is not a stage | Map it to Finishing. Custom stages can come later |
| Release separate from completion? | Yes |
| Who can release | Owner and sales director |
| Default grace | 14 days, editable per plan, minimum 4 |
| Stage due during an approved payment pause | Due no earlier than the end of the pause |
| Undo when a legal case is open | Refuse |
| Developers with buyers already mid-construction | Enter those by hand in version 1. Ask your pilot how many there are; if many, import moves into version 1 |
| Wording for allocation letter and agreements | Get it from whoever owns your legal text before release |
| Which subscription plan includes it | All plans, as part of the core schedule |

### 3.7 Order of work

1. Commit and merge the three waiting branches.
2. Uneven (percentage) installments with dates only. Useful on its own.
3. Harden the readers in 1.3 against a missing date, with tests.
4. Migration, release, undo, portal and forecast.
