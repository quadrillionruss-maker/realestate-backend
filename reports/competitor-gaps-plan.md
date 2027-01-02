# Competitor gaps: questions and build plan (report only)

2 January 2027. Read from `main` and the four worktrees. No code changed. Nothing was run and no database was checked, so every behaviour below comes from reading the code.

This builds on the earlier report on payment confirmation, references, receipt checks, allocation letters, messy payments and imports (a session reply, not saved in `reports/`), and on `stage-payments-plan.md`. Their findings are not repeated.

## Short answers

| # | Question | Answer |
|---|---|---|
| 1 | Unequal installments by date | Only the code blocks it. The database already allows it, so **no migration** |
| 2 | Recovery report | **Not today.** It can be built from existing records, with no migration |
| 3 | Unconfirmed payments | No such state exists. Once built, it must count for no money but **pause chasing** |
| 4 | Builds | B and D are small. C is medium. A is large and needs a migration |

## Before any build

1. **Four worktrees hold uncommitted work:** `buyer-safety`, `gate-art`, `item11-team-default`, `ux-fixes`. All point at the same commit as `main`, so merging the branch names would merge nothing. `main` also holds the uncommitted preview fix.
2. **Migration 138 is taken** by `buyer-safety` (`138_ai_switch_and_queue_basis.sql`). The stage-payments and commission plans also say 138. Number each migration when it is built.
3. **Build A depends on `buyer-safety`.** Its new `reminderCheck.js` is the natural place to hold reminders.
4. **Every build with screens** edits `screens.js` and the service worker version, which all four worktrees and `main` also touch.

---

## 1. Unequal installments by date (30/20/20/20/10)

### What blocks it

| Where | What blocks it |
|---|---|
| `installmentService.buildSchedule` | Splits the total equally. Takes only a count, a frequency and a start date |
| `POST /reservations` | Requires `number_of_installments` and `start_date`; has no way to send rows |
| Restructure | `restructureService.preview` uses the same equal split. The preview is a `GET` with query terms, which cannot carry a list of rows |
| **Restructure of an uneven plan** | Would silently turn it into equal installments |
| Import | The CSV has only total, count, frequency, start date and amount paid. No way to give each row |
| New-sale and restructure forms | Ask for a count and a frequency; preview says "N × approximately" |
| Allocation letter wording | `documentService.describePaymentPlan` would say "N monthly installments of approximately…", which would be false |
| Plan summaries in the staff app | Read "N monthly" |

### What does not block it

- **Database:** each schedule row has its own amount and date, `frequency` already accepts `custom`, and no rule requires equal amounts.
- **Payments, overdue, forecast, statements, portal, receipts, pauses, commission:** all work row by row.
- **Rentals** use total ÷ count as the monthly rent. Keep rentals equal.

Two behaviours to know about. Escalation counts overdue installments, not naira, so a missed 30% row is treated like a missed 10% row. The database does not check that rows add up to the plan total; only the code does.

`stage-payments-plan.md` already names this as its first step. Build C is that step. Its work on undated rows is not needed here.

## 2. Recovery report

### Can Archta show it today?

No. `re_action_outcomes` looks close but cannot be used:

- it has no staff member on it;
- it includes automated reminders;
- it misses visits, logged WhatsApp notes and staff messages;
- it does not check that the money paid was overdue;
- it is not reversed when a payment is voided.

The source records can answer it: activity notes, staff messages, promises and scheduled messages all name the staff member, and payments carry the date received.

**The main weakness:** tapping a WhatsApp link or copying a drafted message records nothing. Follow-ups that staff do not log will not appear, and the report must say so.

### Definitions

| Term | Definition |
|---|---|
| **Overdue money paid** | Money received on an installment that was past due when it arrived, up to what that installment still owed |
| **Follow-up** | A logged call, visit, site visit, WhatsApp or email (not a plain note, not "no answer"); a staff reply to the buyer; a promise logged by staff; a staff-written scheduled message that was sent |
| **Not a follow-up** | Automated reminders, agent messages, campaigns, unlogged WhatsApp messages |
| **Time window** | The follow-up happened after the installment became past due, and no more than **14 days** before the money was received |
| **Same day** | Counts only when the payment time is exact (Paystack). A manual payment records a date, so the follow-up must be on an earlier day |
| **Staff credit** | The latest qualifying follow-up. Each naira counts once |
| **Month** | The month the money was received, Lagos time |

Labels use "paid after follow-up" only. A footnote says: "This shows timing. It does not show why a buyer paid."

**Excluded:** voided, refunded, moved-credit and undated payments, and outright sales. After a restructure, payments on the new plan are not overdue money until a new row falls due.

## 3. What an unconfirmed payment does

Today every recorded payment counts at once. With a separate pending table (as the earlier report proposed), an unconfirmed payment does **nothing by default**. That is right for money and wrong for chasing.

| Area | Default if nothing else is built | Recommended |
|---|---|---|
| Balance, collected, outstanding | Unchanged | Keep |
| Overdue status | Turns overdue at 6pm on the due date | Keep the one overdue rule; label the row "Awaiting confirmation" |
| Buyer reminders (SMS, WhatsApp, agent) | "We have not received…" | **Hold** |
| Staff "missed a payment" email | Sent | Include, marked awaiting confirmation |
| Escalation stage | Raised. Cleared on confirmation only if nothing else is overdue; the audit and timeline entries stay | **Hold** |
| Promise to pay | Marked **broken**. Confirmation does not undo it | **Hold.** This one is permanent today |
| Demand letter | States the money as owed | Refuse while pending |
| Credit and risk scores | Count it as late | Leave; they recalculate from the date received |
| Commission | None | None until confirmed, at the rep and rate in force then |
| Receipt, letter, outright completion | None | None until confirmed |
| Forecast | Treated as unpaid overdue, so partly expected | Leave for version 1 |
| Buyer portal | Shows nothing; "Pay now" still works | Show "A payment of ₦X dated D is being checked"; hide "Pay now" for that installment |
| Online and WhatsApp payment links | Can be made, so the buyer may pay twice | Refuse new links while pending covers the amount |
| Cancel, restructure, waive, pause | Allowed, as if no money arrived | Refuse until confirmed or rejected |
| Bank matching | Statement line shows unmatched | Leave for version 1 |

**Limit on the hold:** chasing pauses for at most **5 days** from submission, then resumes. Otherwise an entry nobody confirms silences a debtor for good.

Once confirmed, the payment carries the **date received**, not the confirmation date, so the buyer is not scored late. A finished month's "collected" figure can therefore rise afterwards, as it can with backdating today.

A link sent before the submission stays live at Paystack. A second payment would show as overpayment credit.

---

## 4. Build plan

### Build 0: existing faults

Fix the four from the earlier report first: the repeated bank reference, the `b12` duplicate unit, voiding an outright sale, and the hidden rejected bank rows. No migration. If you skip this, the reference fix moves into A and the unit fix into B.

### Build A: confirmation, sale reference, receipt check

Three parts that can also ship one at a time, in this order: reference, receipt check, confirmation.

**A1. Sale reference (no migration)**

- A code from the reservation ID, shown on the buyer screen, portal, statement and reminders.
- Bank matching looks for it in the `reference`, `narration` or `description` column (only `reference` is read today), then falls back to amount and date.
- **Files:** new `utils/saleReference.js`, `reconciliationService.js`, `portalService.js`, `portal.js`, `statementService.js` and its template, `overdueAlerts.js`, `whatsappBotService.js`, `screens.js`.
- **Money risk:** a wrong match. Require the code **and** the amount to agree, and a single candidate.
- **Tests:** code stays the same after restructure; match by code; wrong amount stays unmatched; two payments with one code; fallback unchanged.
- **Leave out:** search by code, codes chosen by the developer, matching one line to several payments.

**A2. Receipt check (no migration)**

- A public, rate-limited page. The buyer or a third party enters the receipt number and a short check code printed on the receipt.
- It shows developer, amount, date, masked buyer name, and **valid or voided**.
- **Files:** new `routes/verify.js`, `frontend/verify.html` and `verify.js`, `server.js`, `receiptService.js`, `templates/receipt.html`, `config/env.js`, `.env.example`, `render.yaml`.
- **Needs** a new secret, `RECEIPT_CHECK_SECRET`. Changing it later breaks every printed code.
- **Risk:** guessing codes, or showing another buyer. Use a long enough code, the same answer for every failure, and rate limits.
- **Money risk:** none; read only. A receipt must read "voided" as soon as its payment is voided.
- **Tests:** valid, voided, wrong code, erased buyer, rate limit.
- **Leave out:** QR code, checks for letters and statements. Receipts already issued have no code and are not regenerated.

**A3. Payment confirmation (migration)**

- A workspace switch, off by default. When on, a manual payment is saved as pending and a **different** person confirms or rejects it.
- The same `POST …/record` address returns "pending", so the offline queue needs no new path.
- Confirmation runs in **one database function**: lock, claim the submission, check the reference, insert the payment. Two separate calls could record it twice.
- The 30-day backdating rule is judged on the **submission** date, so a slow confirmation cannot fail it.

| | |
|---|---|
| **Migration** | Pending table, the switch, the confirm function; a database rule that confirmer ≠ submitter |
| **New table must also join** | Latest `admin_wipe_organization` (migration 124 is the latest I found), `appendOnlyTables.js`, erasure scrub (payer name, reasons), backup, `requiredSchema.js`, both lists in `schema.test.js` |
| **Files** | New `paymentSubmissionService.js`; `routes/payments.js`, `paystackService.js` (links), `permissions.js`, `controls.js`, `reminderCheck.js`, `overdueAlerts.js`, `escalationService.js`, `promiseService.js`, `legalCaseService.js`, `restructureService.js`, `hardshipService.js`, `rentalService.js`, `outrightSaleService.js`, `portalService.js`, `portal.js`, `whatsappBotService.js`, settings route, `screens.js`, `CLAUDE.md` |
| **Also** | Cancellation is decided in the database (`re_change_reservation_status`, migration 125), so the pending check goes there |
| **Money risks** | Double confirmation; confirmation refused because the balance was paid meanwhile (keep it pending and say why); paid twice online; real money invisible while nobody confirms |
| **Tests** | Same person refused; two clicks record once; each row of the table in section 3; hold expires; switch off behaves exactly as today; offline replay; received date survives; staging race test |
| **Leave out** | Paystack payments, imports and moved credit; amount thresholds; two approvers; proof-of-payment uploads; buyer submissions; auto-confirm from bank statements |

**Conflicts for A:** `buyer-safety` (reminders, agent, portal, bot, document and settings files, tests, migration number); `ux-fixes` and `item11` (`screens.js`, `settings.js`); `main` (`server.js`, `vercel.json`, `screens.js`).

### Allocation-letter hold: after A, before C

A small build of its own: a workspace "minimum percent paid" setting.

- **Why after A:** with confirmation on, one person cannot record money and unlock the letter alone.
- **Migration:** one setting column.
- **Files:** `documentService.js` (which covers single, bulk and regeneration), `routes/documents.js`, settings route, `screens.js`.
- **Money risk:** none to totals. "Paid" means live confirmed money, not waived amounts, against the contract value (not a restructured plan's balance).
- **Tests:** below, at and above the threshold; restructured plan; voided payment; outright sale; documentation staff see percentages only.
- **Leave out:** per-project thresholds, an override, withdrawing letters already issued.
- **Conflicts:** `buyer-safety` changes the same two document files.

### Build B: import problem report

A complete list of what is wrong with a file, before and after import.

- Show **all** rows and warnings (the server already returns them; the screen cuts at 25).
- A "Download problems" CSV: row, buyer, unit, "will be skipped" or "please check", and the reason.
- Add the warning for payments above the price.

| | |
|---|---|
| **Migration** | No |
| **Files** | `routes/imports.js`, `screens.js`, `realestate.css`, service worker, `logic.test.js` |
| **Money risks** | None from the report. The over-price case warns and does not block, so the excess is still stored as credit |
| **Tests** | Every warning type; more than 25; result after a partial import; CSV cells starting `=`, `+`, `-`, `@` are made safe |
| **Leave out** | Saved reports, editing rows on screen, fuzzy name matching, Excel files, the contact-list wizard |
| **Conflicts** | `screens.js` only; the import section looks untouched by the worktrees |

### Build C: unequal installments

- The builder accepts rows of date plus amount or percentage.
- Dates must ascend, with one row per date. Amounts must equal the total to the kobo; percentages must total 100. The last row takes the rounding.
- Restructure accepts rows that equal the remaining balance, and refuses if the balance changed after the preview.
- Import gets one optional column, `payment_schedule`: `2027-01-15=30%|2027-04-15=20%|…`. It must not be called `installments`, which already maps to the count.
- The letter lists each date and amount.

| | |
|---|---|
| **Migration** | No. Plans are saved as `custom` |
| **Files** | `installmentService.js`, `routes/reservations.js`, `restructureService.js`, `routes/imports.js`, `documentService.js`, `planRecommendationService.js`, `screens.js`, `logic.test.js`, `CLAUDE.md` |
| **Money risks** | Rows not summing to the total; rounding; paid-to-date landing on the wrong row in an import; a restructure flattening a plan |
| **Tests** | Equal plans produce identical schedules to today; exact kobo sums; bad input refused; restructure; import with part payment; letter wording |
| **Leave out** | Stages, rentals, saved templates such as "30/20/20/20/10", editing one row of a live plan (use restructure) |
| **Conflicts** | `buyer-safety` (`documentService.js`, `planRecommendationService.js`); `screens.js` |

**Ask the buyer's legal adviser** about the letter wording for uneven plans.

### Build D: recovery report

One Reports card: by month, overdue money paid, split into **paid after follow-up** and **no follow-up logged** (the two add to the total). A second table by staff member: amount, buyers, follow-ups logged. CSV download.

| | |
|---|---|
| **Migration** | No |
| **Files** | New `recoveryReportService.js`, `routes/reports.js`, `permissions.js`, `controls.js`, `screens.js`, service worker, tests, `CLAUDE.md` |
| **Money risks** | Read only. Risks are counting one naira twice, counting money not yet due, or disagreeing with other collected figures. Use the `financeFigures` payment book, integer kobo and paged reads |
| **Tests** | Window edges; same day, manual and Paystack; part payment; overpayment; void, refund, moved credit; two staff; soft-deleted note; totals tie |
| **Leave out** | Recording WhatsApp taps, configurable window, staff ranking or bonuses, automated-reminder comparison, per-project view |
| **Conflicts** | `screens.js`; `ux-fixes` changes it heavily |

A past month can change if a payment is voided or a note deleted, because the report is worked out when opened.

### Order

1. Commit and merge the worktrees.
2. Build 0.
3. B, then C.
4. A (reference, receipt check, confirmation), then the letter hold.
5. D.

---

## Decisions for you

| # | Decision | Recommendation |
|---|---|---|
| 1 | Order of builds | As above. Move A first if the pilot developer has had a false or repeated payment entry |
| 2 | Merge the worktrees first? | Yes, `buyer-safety` before A |
| 3 | Fix the four existing faults first? | Yes |
| 4 | Confirmation on or off by default | Off; a one-person office has no second person |
| 5 | Who may confirm | Owner, sales director, collections, and a branch manager with "Collections". Never the submitter |
| 6 | Pause chasing while pending? | Yes, for 5 days |
| 7 | Does the buyer see a pending payment? | Yes: amount and date only |
| 8 | One sale code everywhere | `REF-` plus 8 characters from the reservation ID |
| 9 | Receipt check method | Number plus check code now; QR later |
| 10 | Letter hold threshold | Off until a workspace sets one |
| 11 | Uneven plans: how are rows typed? | Percentages or amounts, not mixed in one plan |
| 12 | Recovery window | 14 days, fixed |
| 13 | Count "no answer" calls? | No |
| 14 | Count a staff-created payment link as a follow-up? | No in version 1; it is often made because the buyer asked |
| 15 | Who sees the recovery report | Owner and sales director |
| 16 | Which subscription plan | Confirmation, reference and receipt check on all plans; recovery report with the collections dashboard |
