# Fixes batch — phases 1 to 6

Branch: fixes-2026-12-27. Nothing committed. CLAUDE.md not edited (updates owed are listed at the end of each phase).

## Phase 1 — line endings and the always-red test

**Cause of the red test (two, not one).**
1. CRLF working copy: the multi-line replacement was written with `\n`.
2. The target line itself had moved: commit d8792c7 changed `log.error(stack)` to
   `log.error(redactSecrets(stack))`, so it would have failed on an LF checkout too.

**Changed**
- `src/test/support/sourceText.js` (new): one LF-normalising reader for tests that edit source before running it.
- `src/test/prepilotE.logic.js`: current target, asserted to occur exactly once; the mutant's new `./linkTokens` require made absolute.
- `src/test/velocity.test.js`, `src/test/whatsapp.logic.js`, `src/test/logic.test.js` (phone, forecast, webhook route, PDF adapter, config.js mutations): use the same reader. `finance`, `prepilot`, `prepilotB` and the `loadMutant` helpers already normalised.
- `.gitattributes` (new): `* text=auto eol=lf`, images/fonts/pdf/zip marked binary.

**git status / renormalize.** Every file in the index is already LF, so **you do not need `git add --renormalize`**, and no untouched file is listed as modified. Your existing working copies stay CRLF on disk until Git next rewrites them (git may print "CRLF will be replaced by LF" for a file you edit; harmless). A fresh clone is LF. No behaviour change.

**Tests.** Before: logic 1639 passed, 1 failed. After: the processGuards mutation passes; full-suite result is recorded under phase 2.

## Phase 2 — buttons and forms match the viewer's role

**Reading taken.** "Served from the session" = the `permissions` list `GET /auth/me` already builds from
`permissions.js`. The frontend adds only which permission each control needs, and a test checks that
against the real route gates.

**Changed**
- `frontend/controls.js` (new): every role-gated control (permission, routes, markup markers) and the
  screens whose first request is refused without a permission.
- `frontend/realestate.js`: `R.may(id)`, `R.ctl(id, html)`; the router shows "Not available for your role"
  before a guarded screen requests anything; call-logging links only for roles that may log activity.
- `frontend/screens.js`: buttons, bulk bar, tabs and form entry points go through `R.may` / `R.ctl`.
  Settings forms a role cannot save are disabled with "Only the workspace owner can change these."
  The New reservation form no longer requests the sales rep list without `salesReps.read`.
- `frontend/index.html`, `frontend/service-worker.js` (`archta-shell-v47`, `controls.js` cached).
- `src/test/controls.test.js` (new), added to `scripts/run-tests.js` and `package.json` (`test:controls`);
  three existing source-text tests updated to the new form. No server code changed.

**Tests.** `npm test`: all 14 suites pass (the phase 1 fix included). `controls`: 31 passed. It fails if a
control is shown to a role the route refuses or hidden from one it allows, if a listed button is drawn
outside `R.ctl`, or if a changing call has no control and no explanation.

**Browser (staging, API :4001, page :4002, teardown clean).** Owner, sales director, sales rep, collections,
documentation, branch manager with "Buyers and reservations" on and off, 1280px and 390px.
- Before: a sales rep's New reservation form did not open (403 on `/sales-reps`). After: it opens.
- Before: At risk, Reservations, Payments, Documents, Commissions, Approvals, Campaigns and Inquiries sent
  refused requests for some roles when opened by address. After: "Not available", no request.
- Hidden, as the server already refused them: documentation and sales-off branch manager lose New
  reservation, Change, Email link, Copy for WhatsApp; sales rep, collections, documentation and branch
  manager lose Export CSV / Import with payment history; collections, documentation and sales-off branch
  manager lose Reserve; sales director's settings Save buttons are replaced by the owner-only note.
- No horizontal overflow on the screens walked.
- Screenshots (git-ignored): `test-results/fixes/phase2/` (before and after, ten screens), `phase2b/`
  (remaining screens, after only: they were not in the first walk), `phase2c/` (New reservation form).
  Approvals, Campaigns and Inquiries were re-checked as documentation and collections only; the other
  roles for those three rest on the test.

**Parked**
- (low) The "Copy for WhatsApp" button on drafted follow-up messages keeps its name: it copies a message, not a link.

**Product decisions.** None.

**CLAUDE.md updates owed:** `frontend/controls.js` in Layout; `R.may` / `R.ctl` and the screen guard under
"Roles and permissions"; `npm run test:controls`; `SHELL_CACHE` value.

## Phase 3 — portal links on the Buyers screen

**Reading taken.** "Copy for WhatsApp" means the buyer panel's portal-link button. An "active link" is one
issued since the last revoke and within the link lifetime (60 days by default). Links are signed, not
stored, so the count comes from the audit log. No migration.

**Changed**
- `frontend/screens.js`: "Copy link" (confirmation still "Copied ✓"); "Revoke links" with a confirm step
  naming how many links will stop working; the active-link count beside it.
- `frontend/controls.js`: Revoke follows the same permission as creating a link.
- `src/services/portalService.js`: `countActiveLinks`.
- `src/routes/customers.js`: the buyer view carries `active_portal_links` for roles that may revoke; revoke
  records and returns `links_revoked`. Revoke already wrote an audit entry. Permission checks unchanged.
- `src/services/satisfactionSurveyService.js`: the handover survey sends a working portal link and did not
  record it; it now does.
- `src/test/portalLinks.test.js` (new, `test:portal-links`, in `npm test`).

**Tests.** `portal-links` 12 passed: a revoked link fails, another buyer's keeps working, a new link works,
the count follows issue and revoke, role matrix for Email link, Copy link, Revoke links and bulk send, and a
sales rep gets 404 on a buyer someone else added. `npm test`: all 15 suites pass.

**Browser (staging, 1280px and 390px).** Owner, sales rep, branch manager: copied a link, it opened the
portal, revoked, the same link got 401, another buyer's link still worked, count 1 → 0. Documentation: no
Copy, Email, Revoke or bulk button. Sales rep: no bulk bar button, and only their own buyers listed. No
errors, no overflow. Screenshots: `test-results/fixes/phase3/` (the confirm-dialog shots were caught during
its fade-in).

**Parked**
- (low) Handover-survey links sent before this change are not in the count. Revoking still shuts them.

**Product decisions.** Every Copy or Email click makes its own link, so the count can be higher than the
number of messages a buyer actually received.

**CLAUDE.md updates owed:** "Revoke links" and the audit-based active-link count; `test:portal-links`.

## Phase 4 — workspace logo upload, and browser autofill

**Reading taken.** The upload saves into the same logo field every document already reads. Team accounts keep
that in two places (the team row and the settings row), so both are kept in step. No migration.

**Changed**
- `frontend/screens.js`: "Upload logo" beside the Logo URL field, a preview, "Remove logo" with a confirm
  step. Upload and Remove show only to roles that may edit company settings (owner).
- `frontend/screens.js`: the ten provider-credential fields (Paystack, WhatsApp, Resend, Termii) now use
  `autocomplete="off"`, or `new-password` on the secret ones.
- `frontend/realestate.css`: preview styles.
- `src/services/documentStorage.js`: the server checks size (2 MB), file extension, and the real type from the
  first bytes; SVG is refused. Path is `logos/<workspace id>/logo-<time>-<random>.<ext>`, the client's file
  name is never used, and an upload never overwrites. Old files are removed on replace.
- `src/routes/settings.js`: saving keeps the team and settings logo in step; new `DELETE /settings/logo`
  clears the field, deletes the file and writes an audit entry.
- `src/test/logo.test.js` (new, `test:logo`, in `npm test`).

**Tests.** `logo` 11 passed: PNG, JPEG, WebP, oversized, a text file renamed to .png, SVG, another
workspace's path, replace, remove, missing bucket, storage failure, renderer allowlist, autocomplete on all
ten fields. `npm test`: all 16 suites pass.

**Browser (staging, 1280px and 390px).** Upload worked and showed a preview; the renamed text file was refused
with a plain message; a receipt, a statement and a demand letter each showed the uploaded logo (PDFs opened
and viewed); Remove emptied the field and the old file stopped downloading; a payment with no logo recorded
and produced its receipt; Sales Director has no Upload or Remove button. No page errors, no overflow.
Screenshots: `test-results/fixes/phase4/`.

**Parked**
- (high) The demand letter for a buyer with **nothing overdue** says the account is "presently in arrears",
  demands the whole outstanding balance within 14 days (money not yet due), and shows "Number of Missed
  Installments 0". Not changed here. Do not send one to a buyer who is up to date.
- (low) Receipts run to a second page holding only the footer, with or without a logo.
- (low) A workspace converted from solo to team keeps its old logo file under the earlier folder when
  replaced.

**Product decisions**
- Should a demand letter be refused when nothing is overdue, and should it demand only the overdue amount?
  My recommendation: yes to both.
- The Logo URL field still accepts only addresses of logos uploaded to this product (existing server rule).
  Say if an outside address should be allowed; the PDF renderer would not load it as things stand.

**CLAUDE.md updates owed:** logo upload and removal (`DELETE /api/re/settings/logo`, random file names,
team/settings sync), credential-field autocomplete, `test:logo`, `SHELL_CACHE` `archta-shell-v47`.

## Phase 5 — readable file names for downloaded PDFs

**Reading taken.** The buyer named is the buyer on the record the PDF was built from. A stored document is
dated the day it was generated or signed (Lagos); a statement is dated today. A receipt with no usable name is
`Receipt RCPT-XXXXXXXX.pdf`; other types fall back to the type and date. No migration.

**The switch for the buyer's name:** `INCLUDE_BUYER_NAME` in `src/utils/pdfFileName.js`.

**Changed**
- `src/utils/pdfFileName.js` (new): the naming and sanitising rules, and the `filename` + `filename*` header.
- `src/services/documentNames.js` (new): the name of a stored document, read within the caller's workspace.
- Statement routes (staff and portal) send the new header. Stored documents (receipt, demand letter,
  allocation, deed, subscriber agreement, power of attorney) are signed for download under the name, and the
  API returns `file_name`.
- Email attachments (receipt, investor report, commission statement), the WhatsApp receipt and escrow
  document downloads use the same rules.
- `frontend/screens.js`, `realestate.js`, `portal.js`: save under the server's name. On the Documents screen
  **"Preview" is now "Download"**: these buttons save the file instead of opening it in a tab, because a file
  saved from a viewer tab cannot be given a name.
- `src/test/pdfNames.test.js` (new, `test:pdf-names`, in `npm test`); one older assertion in `logic.test.js`
  updated to the new statement name.

**Tests.** `pdf-names` 15 passed: normal, quotes, slashes, accents and other scripts, emoji, empty, very
long, CR/LF header injection, another workspace's document, a mislinked buyer. `npm test`: all 17 suites
passed; after the fix below, `pdf-names`, `logo`, `portal-links`, `brand` and `logic` were re-run.

**Found in the browser and fixed.** The storage library encodes a download name twice, so the buyer portal
saved accented names as `Ad%C3%A9b%C3%A1…`. The name is now added to the signed address directly.

**Browser (staging, 1280px and 390px).** Actual saved names, identical for staff and buyer portal:

| Download | 1280px | 390px (buyer typed as `Adébáyọ̀ "Dayo" O’Brien / Office 🎉`) |
|---|---|---|
| Receipt | `Receipt RCPT-FFEC7D95 - Ada Office.pdf` | `Receipt RCPT-FFEC7D95 - Adébáyọ̀ Dayo OBrien Office.pdf` |
| Statement | `Statement - Ada Office - 2026-12-27.pdf` | `Statement - Adébáyọ̀ Dayo OBrien Office - 2026-12-27.pdf` |
| Demand letter | `Demand letter - Ada Office - 2026-12-27.pdf` | `Demand letter - Adébáyọ̀ Dayo OBrien Office - 2026-12-27.pdf` |

No failed requests, console errors or overflow. Files: `test-results/fixes/phase5/`.

**Parked**
- (low) "Read the full document" on the signing page still opens in a tab; saved from there it keeps the
  stored file's number.
- (low) Email and WhatsApp attachment names are covered by code only; no message was sent.

**Product decisions.** Say if Documents should keep a view-in-tab button beside Download.

**CLAUDE.md updates owed:** the file-name rules and `INCLUDE_BUYER_NAME`, `test:pdf-names`, and "Preview" →
"Download".

## Phase 6 — payment-link prompt

**Reading taken.** The confirm step should state the exact figure that will be charged, to the kobo. No refund-hold
work. No migration.

**The ₦0 did not reproduce.** A 24-installment ₦52,000,000 plan with overdue installments showed the right
figure on staging before the change. The prompt used a figure held by the screen; it now asks the server at the
click, using the same calculation that creates the link, so the two cannot differ. If ₦0 appears on the live
site again, send the buyer and installment number.

**Changed**
- `src/routes/payments.js`: new `GET /payments/:scheduleId/link-preview` (same roles as creating a link)
  returns the amount, or why no link can be made. `POST …/init` takes `expected_amount` and refuses if the
  amount owed has changed since it was shown.
- `src/services/paystackService.js`: the checks and amount split into `paymentLinkQuote`, used by both.
- `frontend/screens.js`: asks the server first; shows `₦2,166,666.66`, not a rounded `₦2,166,667`.
- `frontend/realestate.css`: the question takes its own line under the installment.
- `frontend/controls.js`: the new route listed against the Link button.
- `src/test/payLink.test.js` (new, `test:pay-link`, in `npm test`).

**Tests.** `pay-link` 7 passed: overdue amount, part payment and voided payment, changed amount, fully covered,
keys missing, another workspace and roles. `npm test`: all 18 suites pass.

**Browser (staging, 1280px and 390px).** Keys missing: the "not set up" message, no prompt. Keys present (a
fake key; Confirm was not pressed, so nothing reached Paystack): prompt below the due date, no overlapping
text, Cancel restores the Link button. Screenshots: `test-results/fixes/phase6-keys/`, `phase6-nokeys/`,
`phase6-before/`.

**Parked**
- (low) Confirm with a real Paystack key was not exercised in a browser; the request is covered by tests.
- (low) The installment rows themselves still round to whole naira.

**CLAUDE.md updates owed:** `GET /payments/:scheduleId/link-preview`, `expected_amount`, `test:pay-link`.

## Phase 7 — money totals sweep (report only)

Nothing was changed in this phase, and staging was not used. Every place that reads payments in `src/`,
`migrations/` and `scripts/one-off/` was read. The figures marked "checked" were reproduced offline by running
the app's own calculation functions on made-up data; the rest come from reading the code.

**Summary**
- The shared figures in `src/services/financeFigures.js` are right for voided rows, moved credit, refunds and
  paging. The Dashboard, Payments summary, Collections report, Rental report, Intelligence, Sales Velocity, group
  figures and custom export use them.
- The problems are in places that do their own sum. Three are high severity and can happen with manual payments
  only: 7.1, 7.2 and 7.3.
- No total is cut off at 1,000 rows. The database client reads every unlimited query in full
  (`src/utils/pagedFetch.js`) and refuses above 500,000 rows. The SQL functions add up inside the database.
- Only `financeFigures.js` subtracts refunds.

**One distinction used below.** "Money received" must leave moved credit out, because it was counted on the
original payment. "What this installment has had" must include it. Including it there is correct, not a bug.

### Findings

**High**

**7.1 Credit left on a restructured plan can be spent twice.** `src/services/restructureService.js:144`,
`src/routes/customers.js:661`, `src/services/paystackService.js:1061`.
- Today: a restructure carries the whole payment forward, including any overpayment. The overpayment is still
  offered afterwards as unallocated credit, and can be applied to the new plan.
- Example (checked): ₦1,000,000 contract, ₦600,000 paid against a ₦500,000 installment, then restructured. The new
  plan is ₦400,000. Applying the same ₦100,000 leaves only ₦300,000 to collect on the installments, while the
  contract still shows ₦400,000 owed. The developer is ₦100,000 short.
- Correct: once a restructure has carried a payment forward, its credit is used up and cannot be offered or moved.

**7.2 A renewed tenancy can show nothing owed.** `src/services/portalService.js:408`,
`src/services/statementService.js:145`, `src/services/legalCaseService.js:80` (demand letter, and the bank
financing letter that reuses it).
- Today: last year's rent payments count as paid, but last year's rent is not in the contract total.
- Example (checked on the statement): ₦1,200,000 paid last year, ₦1,200,000 due this year, nothing paid. The
  statement shows balance ₦0 and overdue ₦1,200,000 on the same page. By the same arithmetic a demand letter would
  ask for ₦0. The shared figures correctly say ₦1,200,000.
- Correct: add the earlier term to the contract total, as `financeFigures.js` does, or count only this term's
  payments.

**7.3 The WhatsApp balance reply can tell a buyer the wrong amount.** `src/services/whatsappBotService.js:237`.
- Today: "Paid so far" adds the full amount of installments marked paid. Part payments and unused credit are
  missed, waived installments stay in the balance, and "Overdue" ignores part payments. After a restructure it
  describes only the new plan. "Next payment" (line 250) also quotes the full installment.
- Correct: use the shared buyer figures (`financeFigures.loadCustomerBook`).
- Only matters where the WhatsApp bot is switched on. Fix before switching it on for a pilot.

**Medium**

**7.4 Voiding one payment does not recalculate credit on the others.** `src/services/paystackService.js:1155`
onwards (`voidPayment`).
- Today: an installment of ₦500,000 receives ₦500,000 and then ₦100,000, and the extra ₦100,000 is moved to
  installment 2. If the ₦500,000 is voided, installment 1 still counts the ₦100,000 that moved away. The two
  installments then show ₦800,000 left to pay when ₦900,000 is owed. If the credit was not moved, it is still
  offered although installment 1 now needs it. The rep's commission on that payment is also too low.
- Correct: recalculate `overpayment` on the installment's other payments, and subtract credit moved out.
- The same subtraction is missing from every "what this installment has had" sum, listed below.

**7.5 Credit moved to the buyer's other unit is missed in per-unit documents.** The allocate window offers
installments on any of the buyer's units.
- Today: the first unit's statement, demand letter and restructure count the moved money; the second unit's do
  not. Restructuring the second unit bills it again. The same applies to receipts on the second unit.
  `re_reservation_money` (`migrations/125:121`) counts it on both units when a reservation is closed.
- Correct: take moved credit off the unit it left and add it to the unit it went to, as `financeFigures.js` does.
  The `re_reservation_money` part needs a migration.

**7.6 Sales rep "Collected" is not money collected.** `src/services/commissionService.js:392` (leaderboard, also
given to the AI assistant) and `:241` (rep performance).
- Today: adds the full amount of installments marked paid. Part payments and unused credit are missed, so reps'
  totals do not add up to the Collections report. Rep performance also drops money paid before a restructure, and
  its overdue figure ignores part payments.
- Correct: `finance.summarize(book, { repIds })`.

**7.7 The Payments CSV does not mark voided rows.** `src/routes/reports.js:714`.
- Today: voided payments and moved credit are in the file and nothing says so. Adding up "Amount paid" in Excel
  overstates collections.
- Correct: keep the rows and add a Status column (Received, Voided, Moved credit, Refunded).

**7.8 Receipts understate the balance after a part-paid installment is waived.** `src/services/receiptService.js:150`.
- Example (checked): two ₦500,000 installments, ₦200,000 paid on the first, which is then waived. A receipt
  generated or resent after the waiver says balance ₦300,000. The right figure is ₦500,000, because only the
  unpaid ₦300,000 was waived.
- Correct: use `restructureService.waivedKobo`, as the portal and statement do.

**7.9 A completed project's "total collected" is wrong.** `src/services/projectSummaryService.js:43`, fed by
`src/services/paymentEvents.js:403`.
- Today: adds up timeline entries. Moved credit is counted twice, voided payments stay in, and imported payments are
  missing.
- Correct: take the figure from the shared figures for that project.

**7.10 Bank reconciliation treats moved credit as a bank transfer.** `src/services/reconciliationService.js:349`.
- Today: a moved-credit row copies the method "bank transfer". It raises Archta's total and is listed as "No matching
  row found in the uploaded bank statement". It could also be matched to a different buyer's transfer of the same
  amount.
- Correct: leave out rows with `reallocated_from_payment_id`. The Paystack reconciliation is not affected.

**7.11 A failed read is treated as "nothing paid".**
- `src/services/paystackService.js:448`: the payment link would ask for the full installment again.
- `src/services/portalService.js:288`: the buyer would see nothing paid and the full balance owed.
- Correct: stop with an error. The older fallbacks at `paystackService.js:676` and `:820` have the same gap but run
  only when a migration is missing.

**7.12 `admin_total_collections` counts too much.** `migrations/068:67`, shown as "Total collected" on the operator
dashboard.
- Today: leaves out voided rows only. Moved credit is counted twice, deleted payments are included, and refunds are
  not subtracted.
- Correct: exclude `reallocated_from_payment_id` and `deleted_at`, and subtract refund events and refunded
  cancellations. **Needs a migration.** Only you see this figure; no customer does.

**7.13 Refunded cancellations stay in some reports.** This can happen today: a cancelled sale can be closed as
"refunded" without Paystack.
- VAT report (`src/routes/reports.js:360`): VAT collected and vatable sales stay too high. Check this one with your
  accountant, because it feeds a tax return.
- Investor report, split by sale type and VAT (`src/services/investorReportService.js:89`, `:101`): the split does
  not add up to the report's own total.
- Correct: skip those reservations, as `financeFigures.js` does.

**Before Paystack goes live**

**7.14 Paystack refunds are ignored outside the shared figures.** High once Paystack is on; no effect on manual
payments. This belongs with the refund work already planned.
- Portal, statement, receipt, demand letter, restructure, VAT and every "what this installment has had" sum still
  count refunded money as paid.
- Example (checked): ₦500,000 paid, then refunded. The shared figures say ₦1,000,000 owed; the statement says
  ₦500,000 paid and ₦500,000 owed.
- Commission on a refunded payment is not reversed.

**7.15 A lost dispute is still counted as collected everywhere, including the shared figures.**
`src/services/financeFigures.js:52` subtracts only `refund.processed` events. The Payments screen says "Dispute
lost at Paystack: money returned to the buyer", but no total drops. High once Paystack is on.

**Low**

- **7.16** Bulk waive shows and logs the full installment, not the unpaid part. `src/routes/payments.js:776`, `:785`.
- **7.17** Only the newest unused credit is shown on a buyer; older ones appear after it is used. Read errors hide
  the notice. `src/routes/customers.js:661`, `:675`.
- **7.18** Refunds and refunded cancellations are not subtracted in: payment heatmap (`src/routes/reports.js:632`),
  contractor cash-flow warning (`contractorService.js:170`), project health (`projectHealthService.js:126`), AI
  collections by project (`aiAssistantService.js:233`), the older AI sales forecast (`forecastService.js:196`),
  the collections-consistency score (`developerDnaService.js:187`) and the "initial payment reached" stage
  (`funnelRules.js:78`).
- **7.19** `contractorService.js:170`, `projectHealthService.js:126` and `aiAssistantService.js:233` read a failed
  query as zero collected. For contractors that raises a false shortfall warning.
- **7.20** The operator's "Payments recorded" counts moved credit as payments (`adminService.js:76`,
  `migrations/068:55`). The second needs a migration.
- **7.21** Some sums add naira decimals instead of whole kobo, then round: VAT, investor split, demand letter,
  reconciliation, payment link. No wrong figure was found, but the project rule is kobo.

### Every place checked

V = leaves out voided. M = treats moved credit correctly. R = subtracts refunds. "n/a" = the sum does not need it.
All of them read past 1,000 rows.

| Place | V | M | R | Finding |
|---|---|---|---|---|
| `financeFigures.js` buildBook, summarize, monthlyCollected | yes | yes | yes | 7.15 |
| `reports.js:405` collections, `:215` rental, custom export | yes | yes | yes | correct |
| `salesVelocityService.js:533`, `groupService.js:198`, `dashboard.js:136` | yes | yes | yes | correct |
| `forecastService.js` revenue forecast, money received | yes | yes | yes | correct |
| `investorReportService.js` main totals | yes | yes | yes | correct |
| `investorReportService.js:89`, `:101` sale type and VAT split | yes | yes | no | 7.13 |
| `reports.js:360` VAT | yes | yes | no | 7.13, 7.14 |
| `reports.js:714` Payments CSV | not marked | not marked | no | 7.7 |
| `reports.js:632` heatmap | yes | yes | no | 7.18 |
| `portalService.js:408` paid and balance | yes | yes | no | 7.2, 7.5, 7.11, 7.14 |
| `statementService.js:145` | yes | one unit only | no | 7.2, 7.5, 7.14 |
| `legalCaseService.js:80`, `financingService.js:61` | yes | one unit only | no | 7.2, 7.5, 7.14 |
| `receiptService.js:143` | yes | one unit only | no | 7.5, 7.8, 7.14 |
| `restructureService.js:144` | yes | one unit only | no | 7.1, 7.5, 7.14 |
| `whatsappBotService.js:239` | uses status | uses status | no | 7.3 |
| `commissionService.js:241`, `:392` | uses status | uses status | no | 7.6 |
| `commissionService.js:74` commission base | yes | yes | no | 7.4, 7.14 |
| `projectSummaryService.js:43` | no | no | no | 7.9 |
| `reconciliationService.js:261` Paystack | yes | yes | n/a | correct |
| `reconciliationService.js:359` bank | yes | no | n/a | 7.10 |
| `contractorService.js:170`, `projectHealthService.js:126`, `aiAssistantService.js:233` | yes | yes | no | 7.18, 7.19 |
| `forecastService.js:112` older AI forecast, `developerDnaService.js:187` | yes | yes | no | 7.18 |
| `inquiryService.js:428`, `salesVelocityService.js:67` initial payment | yes | yes | no | 7.18 |
| `escrowService.js:630` matching held funds to payments | yes | yes | no | 7.14 |
| `migrations/068:67` admin_total_collections | yes | no | no | 7.12 |
| `migrations/125:121` re_reservation_money | yes | one unit only | no | 7.5, 7.14 |
| `migrations/127:182` refund total per payment | n/a | n/a | yes | correct |

"What this installment has had" sums. All leave out voided rows and include credit moved in, which is correct. None
subtracts credit moved out (7.4) or refunds (7.14): `customers.js:613`, `payments.js:252`, `dashboard.js:56`,
`paystackService.js:302`, `:320`, `:448`, `:676`, `:800`, `:820`, `:1089`, `financeFigures.js` netOwedRows,
`forecastService.js:752`, `outrightSaleService.js:251` and `:367`, `paymentStressService.js:419` and `:612`,
`migrations/094`, `104`, `125:149`, `126`, `128`.

Reads payments but adds up no money: `defaultRiskService.js`, `behavioralFingerprintService.js`,
`contactTimingService.js`, `undoService.js`, `paystackEventService.js`, `migrations/100` (counts and dates),
`buyerExportService.js` (lists every payment, with voided and moved ones identifiable). The one-off scripts are
checks you run by hand; none feeds a screen.

### Suggested order

1. Before any pilot with real buyers: 7.1, 7.2 (if you have rentals), 7.3 (if the WhatsApp bot is on), 7.8, 7.11.
2. During the pilot: 7.4, 7.5, 7.6, 7.7, 7.9, 7.10, 7.13.
3. With the refund work, before Paystack goes live: 7.14, 7.15.
4. In one migration when convenient: 7.12, 7.20 and the database part of 7.5.

**Needs a product decision**
- 7.1: after a restructure, should leftover credit disappear because it has reduced the new plan (assumed above),
  or stay available and not reduce the new plan?
- 7.5: should credit be allowed to move between a buyer's units at all? Blocking it is the smaller fix.
- 7.13: whether VAT on a refunded sale should drop out of the month it was collected or show as a separate
  adjustment. Ask your accountant.

## Phase 8 — receipt and schedule rounding (report only)

No code was changed. Run on staging with a throwaway workspace, deleted afterwards (0 test users, projects and
teams left). Contract ₦52,000,000, 24 monthly installments.

**The schedule is exact.** `src/services/installmentService.js:64-71` works in kobo, rounds each installment down,
and puts all leftover kobo on the last one.

| Installment | Amount |
|---|---|
| 1 | ₦2,166,666.66 |
| 23 | ₦2,166,666.66 |
| 24 | ₦2,166,666.82 (carries the 16 kobo) |
| **Sum of all 24** | **₦52,000,000.00** |

- **Restructure** uses the same function, so it behaves the same. After paying one installment and restructuring over
  23 months: 22 × ₦2,166,666.66, last ₦2,166,666.82, sum ₦49,833,333.34, which is exactly the balance.
- **Rentals** divide rent × months by months, so every row equals the rent. **Outright sales** are one row.
- **CSV history import** uses the same function for the schedule (sum exact), but its own loop for money already paid,
  and that loop is not exact. See 8.2.

### Why "total paid to date" differs from the installments marked paid

The receipt adds up **money received**, not installments marked paid (`receiptService.js:138-160`). Staging, three
payments:

| Payment | Typed | Effect |
|---|---|---|
| 1 | ₦2,166,666.66 | installment 1 paid |
| 2 | ₦2,166,667 (the figure on screen) | installment 2 paid, ₦0.34 extra |
| 3 | ₦2,166,666 | installment 3 still unpaid, ₦0.66 short |

The receipt says total paid **₦6,499,999.66**. Installments marked paid add up to **₦4,333,333.32**. The difference,
₦2,166,666.34, is the part payment on installment 3 (₦2,166,666.00) plus the extra on installment 2 (₦0.34). Both
are correct; they count different things.

Other reasons the two can differ:
- A receipt shows the total **as of that payment**, so an old receipt printed again shows the old total.
- Unused credit counts in the total but settles no installment until it is applied.
- Voided payments are left out, and moved credit is counted once.
- After a restructure the receipt counts only the current plan (8.3).

### Findings

**8.1 Screens show whole naira, so buyers and staff cannot see the real figure. (High)**
Rows, reminders, the portal, the WhatsApp bot, alerts and the demand letter show **₦2,166,667**
(`frontend/realestate.js:86`, `portal.js:101`, `notificationService.js:769`, `legalCaseService.js:29` and others).
Receipts, statements, the payment-link prompt and the Record form prefill show kobo.
- A buyer who pays ₦2,166,667 gets ₦0.34 of credit. By the code (`screens.js:6751`), staff then see "**₦0** more than
  this installment required" and a window offering to move ₦0.
- A buyer who pays ₦2,166,666 stays **unpaid by ₦0.66**. Checked on staging: the installment stays open and the
  Dashboard's overdue figure is ₦0.66. Once the daily sweep marks it overdue it counts as a missed installment for
  escalation and risk, and shows as "₦1".
- Smallest fix: make new schedules whole naira, with the remainder on the last installment (for example
  23 × ₦2,166,666 and a last one of ₦2,166,682). Existing plans keep their kobo, so also show kobo wherever an
  amount has them.

**8.2 The history import creates payments of a fraction of a kobo. (High if you will import history)**
`src/routes/imports.js:767-803` subtracts in decimals.
- Checked on staging: typing ₦43,333,333.20 (exactly 20 installments) created **21** payments. The last is
  ₦0.000000014901161, stored on installment 21, and it would show as a ₦0 payment.
- Offline, the same loop leaves other totals a tiny fraction off the installment amount.
- Typing ₦4,333,333 (the whole-naira figure on screen, for two installments) left installment 2 short by ₦0.32 and
  therefore overdue.
- Smallest fix: do the loop in kobo, and treat a remainder under ₦1 as rounding.

**8.3 After a restructure, receipts and payment emails forget what was paid before. (High)**
`src/services/receiptService.js:111` reads only the current plan.
- Checked on staging: the buyer had paid ₦4,333,333.32 on a ₦52,000,000 contract. The receipt for the first payment on
  the new plan said total paid **₦2,166,666.66** of **₦49,833,333.34**.
- The "total paid" line in the payment email comes from the same function.
- Smallest fix: add the amount carried forward to the total paid, and show the full contract value.
- This was not in the Phase 7 list.

**Needs a product decision**
- 8.1: whole-naira schedules for new plans (recommended), or keep kobo and show it everywhere.

## Phase 9 — testing branches, branch managers and collections (report only)

No code was changed. **This is written from reading the code. The two-branch test itself has not been run**, on your
instruction to do no group work in this session.

### 1. Which plan each feature needs

| Feature | Lowest paid plan | On "pilot" |
|---|---|---|
| Group dashboard, creating a group, adding a branch, branch access links | Enterprise (`groupDashboards`) | allowed |
| Branch Manager role and its permissions | Enterprise (`branchManagers`) | allowed |
| Collections Officer role | any (counts towards the staff limit) | allowed |

- **A pilot workspace is refused nothing.** Pilot has every feature and no limits, and a workspace with no plan record
  is treated as pilot (`config/plans.js`, `planRules.js`).
- A group counts as having the feature if **at least one of its branches** is on a plan that includes it.
- On Starter or Growth, "Create a group" is replaced by a locked line naming Enterprise, and inviting a Branch Manager
  is refused.

### 2. Step by step, from a blank staging account

You need three email addresses you control: **MD** (group owner), **B** (only used to create the second branch) and
**BM** (the branch manager). There is no "create another workspace" button, and a person already in a team cannot
create one, so the second branch has to be made by a second account and handed over.

Run the server against staging (`CLAUDE.md`, "Testing and environments") and keep the admin dashboard open.

| # | Who | Screen and button | API |
|---|---|---|---|
| 1 | MD | Create account | `POST /api/auth/register` |
| 2 | You (operator) | Admin dashboard → **Sign-ups** → approve MD | `POST /api/admin/signups/:userId/approve` |
| 3 | MD | Settings → **Team & reps** → **Turn this into a team** → name "Branch One" → **Create team** | `POST /api/re/settings/team` |
| 4 | MD | Type **`#/group`** at the end of the address → **Create a group** → name → **Create** | `POST /api/re/group` |
| 5 | MD | Refresh the page (the sidebar link **Group dashboard** appears now) → **Add branch** → "Branch One" → **Add** | `POST /api/re/group/branches` |
| 6 | B | Create account, then you approve it (as 1 and 2). Do **not** invite B first | same |
| 7 | B | Settings → Team & reps → **Turn this into a team** → "Branch Two" | `POST /api/re/settings/team` |
| 8 | B | **Invite someone** → MD's email, role Head of Sales → copy the link | `POST /api/re/settings/team/invite` |
| 9 | MD | Open the link while signed in as MD → accept | `POST /api/auth/invite/accept` |
| 10 | B | Settings → Team & reps → on MD's row **Make owner** → **Transfer ownership** | `POST /api/re/settings/team/transfer-owner` |
| 11 | MD | Refresh → Group dashboard → **Add branch** → "Branch Two" → **Add** | `POST /api/re/group/branches` |
| 12 | MD | Group dashboard → on Branch Two's row **Invite** → BM's email, role **Branch Manager** → **Send invite** → copy the link | `POST /api/re/group/branches/:teamId/invite` |
| 13 | BM | Open the link, create the account with that same email (no approval needed) | `POST /api/auth/register` |
| 14 | MD | Optional: **Managers** → **Permissions** to switch things on or off | `GET/PATCH /api/re/group/branches/:teamId/managers/:memberId` |
| 15 | MD | Optional: **Branch access → Grant access** for a view-only person | `POST /api/re/group/branches/:teamId/access` |

To put data in each branch, choose the branch in the **Workspace** box at the bottom of the sidebar, then add a project,
a unit, a buyer, a plan and one payment. Give names that cannot be confused, for example buyers "ONE-Ada" and
"TWO-Bola", and different amounts (₦1,000,000 and ₦3,000,000).

Where there is no screen: none of the steps needs a script or the database. Only the sign-up approval needs the admin
dashboard. Changing a workspace's plan is admin dashboard → **Workspaces** → the workspace → **Edit plan**.

After the test, delete the accounts in the admin dashboard (members first, owners last). A group record stays behind
after its workspaces are wiped; it is harmless and empty.

### 3. The collections user

**Create:** choose the branch in the Workspace box → Settings → Team & reps → **Invite someone** → role **Collections
Officer** → copy the link → they open it and create the account.

| Should see and do | Should not see or do |
|---|---|
| Command Center, all buyers of that workspace (with amounts), At Risk, Payments and schedules, Tasks, search | Add or edit buyers, reservations, projects or units |
| Record a payment, send a payment link, move a credit, resend a receipt | Void, waive, backdate, restructure or cancel |
| Log promises to pay and calls, send a buyer their portal link, record WhatsApp consent | Documents, Reports, Intelligence, Campaigns, Approvals, Messages, Recycle bin, AI assistant |
| Read escrow records, Units (read only) | Settings, team management, commissions, Group |

### 4. What a correct result and an isolation failure look like

| Feature | Correct | Failure |
|---|---|---|
| Group dashboard (MD) | One row per branch. Buyers, Collected, Overdue and GDV match each branch's own Command Center and Payments; the four totals are their sum | A third workspace listed, or a total that is not the sum of the two |
| Branch Manager of Two | Only "TWO-" buyers anywhere. No Workspace box (one workspace), no Group link; typing `#/group` shows "Nothing to show here". No Settings | Any "ONE-" name in Buyers, search, At Risk, Payments, Tasks, Documents, Escrow or the bell |
| Toggles | Switching "Collections" off removes the Record button; the request is refused | The action still works after a refresh |
| Branch access (view only) | That one branch's row on the Group dashboard, and nothing else | Another branch's row, or buyers can be opened |
| Collections Officer | As the table above, that workspace only | The other branch's buyers, or a Void button that works |

Direct check for a leak: copy a "ONE-" buyer's id and Branch One's id, sign in as the manager of Two, and run this in
the browser console. It must print 404 (or 403), never 200.

```js
fetch(window.__API_BASE__ + '/re/customers/BUYER_ID', { headers: {
  Authorization: 'Bearer ' + localStorage.getItem('archta.token'), 'X-Workspace-Id': 'BRANCH_ONE_ID' } })
  .then(r => console.log(r.status))
```

(A header naming a workspace you do not belong to is ignored and your own is used, so the buyer is simply not found.)

### 5. Does it work on production today?

**I cannot confirm it.** I did not query production (staging only). What is known:
- Plan: unless you changed it in the admin dashboard, your workspace is pilot and nothing is locked.
- Your earlier screenshot of the production Group dashboard shows that groups (migration 021) work there.
- To check the rest, run this read-only query in the production Supabase SQL editor. Every column should say true:

```sql
select to_regclass('public.parent_organizations') is not null                  as groups_021,
       to_regclass('public.re_branch_access_grants') is not null               as access_093,
       exists (select 1 from information_schema.columns
                where table_name='team_members' and column_name='branch_permissions') as branch_manager_097,
       to_regprocedure('public.re_convert_solo_to_team(uuid,text,text)') is not null  as create_team_111,
       to_regclass('public.re_subscriptions') is not null                      as plans_120,
       exists (select 1 from information_schema.columns
                where table_name='re_branch_access_grants' and column_name='invite_token') as access_links_121;
```

The web app itself must also be on the current release; an old cached copy can lack buttons.

### Findings

- **9.1 (High if you sell branches) A second branch cannot be created by the person who owns the group.** It takes a
  second account, an operator approval, an invitation and an ownership transfer (steps 6 to 10). No screen explains it.
  With one workspace, **Add branch** only says "Every workspace you own is already a branch of this group."
  Smallest fix: a "Create branch" button that makes a new workspace owned by the group owner. This needs a database
  function.
- **9.2 (High) Nobody can find Group to begin with.** The sidebar link is shown only to someone who already owns a
  group (`frontend/realestate.js:2035`), so the only way to create the first one is to type `#/group`. Smallest fix:
  show the link to every owner whose plan includes it.
- **9.3 (Low)** After creating a group the sidebar link appears only after a page refresh.

**Needs a product decision**
- 9.1: should the group owner create branches directly (recommended), or keep branches as separately owned
  workspaces that are handed over?

## Phase 10 — pilot-readiness audit (report only)

The audit is in `reports/pilot-readiness-audit.md`, with the blockers summarised at the top. No code was changed.

**What was run.** Five journeys in a browser at 1280px and 390px on staging, messy CSVs through both importers, a
route-against-screen comparison, and a read of the configuration and outgoing messages.

**Main results.** Six code blockers: a moved credit tells the buyer money was received; the history import drops all
payments for an overpaid row; it hides its errors and accepts bad dates; credit can be spent twice after a restructure;
rounding and receipts after a restructure; and no screen can correct a buyer or project.

**Not tested.** Branch manager in the browser, the two-branch test, production, real message delivery, Google sign-in.

**Clean-up.** The staging test accounts and their data were deleted and checked (0 users, teams and groups left).
The first teardown left two accounts because a workspace owner cannot be deleted before the other members; they were
removed afterwards.

**Parked / needs a product decision:** listed in the audit.

Phases 1 to 10 are done. Nothing is committed.
