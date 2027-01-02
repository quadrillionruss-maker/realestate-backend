# Archta pilot-readiness audit

27 December 2026. Branch `fixes-2026-12-27`, the code as it stands after fix phases 1 to 6. Report only: no code was changed.

## Summary: what blocks a pilot

Assumes a pilot that records payments by hand, with Paystack off. Each row is explained further down.

**Code blockers**

| # | Problem | What happens | Where |
|---|---|---|---|
| B1 | Moving credit tells the buyer you received money | Allocating a ₦250,000 credit emails and texts "We received ₦250,000" and issues a receipt for it. No money arrived. The buyer sees the receipt in the portal. | section 1 |
| B2 | History import drops payments | A buyer who paid more than the schedule total is created with **no payments at all**, so they read as owing everything. | section 1 |
| B3 | History import hides its errors | Failed rows are never shown. Bad dates leave half-created buyers. `01/03/25` is stored as 3 January. | section 1 |
| B4 | Credit can be spent twice after a restructure | The developer collects less than is owed. (Phase 7, item 7.1) | section 1 |
| B5 | Rounding and receipts | Paying the figure on screen can leave ₦0.66 unpaid and overdue. After a restructure, receipts forget earlier payments. (8.1, 8.3) | section 1 |
| B6 | Staff cannot correct a buyer | No screen edits a buyer's name, phone or email, or a project's details. The app says "Open the buyer to correct it" and there is nothing to use. | section 1 |

**Blockers only if you switch the feature on**

| Feature | Fix first |
|---|---|
| Payment reminders to buyers | S4: they quote the full installment even when most of it is paid |
| Rentals | 7.2: a renewed tenancy can show nothing owed |
| WhatsApp bot | 7.3: the balance reply can be wrong |
| Branches (groups) | 9.1 and 9.2: the second branch cannot be created, and Group cannot be found |

**Setup blockers (no code, but the pilot fails without them)**

1. Phases 1 to 6 are **not committed**, so production does not have them.
2. A verified sending domain in Resend. Without it, approval, invitation, receipt and portal-link emails do not reach other people.
3. `ADMIN_SECRET` set, or nobody can approve a new sign-up.
4. `CREDENTIALS_ENCRYPTION_KEY` set, or two-factor sign-in cannot be switched on. `render.yaml` does not list it.
5. The `public-assets` storage bucket created by hand, or logo upload fails.

**Has the import wizard been tested against real-looking data?** Before this audit, no. The tests covered the rules and clean generated rows. In this audit I ran messy office-style CSVs through both importers on staging. The buyer and unit wizards behaved well (S11). The payment-history import did not (B2, B3). Test it again with a real export from the pilot developer before they rely on it.

**What was not tested**: branch manager in the browser and the two-branch test (both need a group); production itself; real email, SMS, WhatsApp or Paystack delivery (stubbed); Google sign-in; PDFs other than the receipt and statement. Timings are from a laptop to staging and are not production timings. No tenant-isolation leak turned up, but this was not a security audit and that one is still pending.

Severity used below: **Blocker**, **Should-fix** (before the pilot), **Later**.

---

## 1. Money, permissions and tenant isolation

### B1. Moving credit sends a "we received" message and a receipt (Blocker)
- **Where:** `src/routes/payments.js:475` calls `onPaymentRecorded` after `reallocateOverpayment`. `src/services/paymentEvents.js` never checks `reallocated_from_payment_id`.
- **Steps:** record more than an installment needs, then Allocate the credit.
- **Seen:** the buyer is emailed and texted that ₦250,000 was received. A receipt is generated: "Received with thanks from ... the sum of ₦250,000.00 ... Bank transfer". Staff can download it and it appears under "Your documents" in the portal. In payment history the row looks like any bank transfer, with Receipt and Void buttons, and the history rows add up to ₦9.75m against ₦9.5m received.
- **Smallest fix:** when the row has `reallocated_from_payment_id`, send nothing and make no receipt (or word it "credit applied"). Label the row "Moved credit" and hide its Receipt button.

### B2. History import records nothing for an overpaid buyer (Blocker)
- **Where:** `src/routes/imports.js:803-808`. Only the last payment row gets an `overpayment` field, so the bulk insert sends null for the others and the database refuses the whole batch.
- **Steps:** "Import with payment history", a row where `amount_paid_to_date` is larger than the total (₦30m against ₦28.5m).
- **Seen:** buyer, reservation and plan exist; zero payments. The success message does not mention it (B3).
- **Smallest fix:** set `overpayment: 0` on every row.

### B3. History import: errors are discarded and dates are not checked (Blocker)
- **Where:** `frontend/screens.js:3669` shows only "Imported X buyers, Y reservations, Z payments" and drops `result.errors`. `src/utils/csv.js:104` does not range-check dates.
- **Seen:** the preview said "5 rows ready". `3/15/2025` became 2025-15-03 and `31/02/2025` became 2025-02-31; both failed at save time, leaving a buyer with no reservation and no message.
- Other dates, checked offline: `01/03/25` is read as 3 January (silently wrong for a day-first office); `5/6/25` as 6 May; `45667` (an Excel serial) as year 45667; `13/01/25` and `15th January 2025` are rejected. A two-digit year gives the unrelated message "a payment plan needs total_amount, number_of_installments AND start_date". Semicolon-separated files are not read.
- **Smallest fix:** show the failed rows with reasons; read day-first only and reject impossible dates in the preview; show the parsed start date in the preview; create nothing for a row that fails.

### B4. Credit left on a restructured plan can be spent twice (Blocker)
Phase 7 item 7.1: `src/services/restructureService.js:144`, `src/routes/customers.js:661`, `src/services/paystackService.js:1061`. Details and example in `reports/fixes-batch-report.md`. **Fix:** a restructure uses up the credit it carries forward.

### B5. Whole-naira screens, and receipts after a restructure (Blocker)
- 8.1: screens, reminders and the portal show ₦2,166,667 for ₦2,166,666.66 (`frontend/realestate.js:86`, `portal.js:101`, `notificationService.js:769`). Seen again in this audit: paying ₦0.34 over showed "**₦0** more than the ₦4,500,000 outstanding" and the toast "₦0 more than this installment required."
- 8.3: `src/services/receiptService.js:111` counts only the current plan.
- **Fix:** whole-naira schedules for new plans, show kobo where it exists, and add the carried amount on receipts.

### B6. No way to correct a buyer or a project (Blocker)
- **Where:** the API has `PATCH /customers/:id` and `PATCH /projects/:id`; no screen calls either. `frontend/screens.js:3571` tells the user to "Open the buyer to correct it".
- **Seen:** a mistyped phone or email stays. The only route is the buyer asking for a change from their portal, which needs a working phone or email.
- **Smallest fix:** an Edit button on the buyer drawer and on the project, behind `customers.update` and `inventory.write`.

### Should-fix

**S1. The approvals queue gives no information.** `frontend/screens.js:9912-9944`. A payment-pause row reads "Payment pause | date | Sales Director | Reject Approve". No buyer, months or reason, and the confirmation says only "This carries out the underlying action immediately". Fix: show buyer, unit, months and reason in the row and the confirmation.

**S2. The portal asks for the wrong installment.** `src/services/portalService.js:383` and `:401` pick the earliest *pending* row and use an overdue one only if nothing is pending. Seen: "Next payment ₦4,750,000 due 15 Jan 2027, Pay now" while ₦4,500,000 was overdue (the statement said ₦4,500,000). Also, a part-paid overdue row shows the full ₦4,750,000 with no note of what was paid. Fix: overdue first, and show the amount still owed.

**S3. "Pay now" with no Paystack, and nowhere to put bank details.** The button shows, then says "Online payment is unavailable right now. Please pay by transfer using the details from your developer." The product has no bank-account field anywhere. Fix: hide the button when Paystack is not configured; add bank name, account name and number in Settings and show them in the portal.

**S4. Reminders and overdue alerts quote the gross installment.** `src/services/overdueAlerts.js:258-260` (buyer text), `:61` and `:96` (staff emails). Checked on staging: ₦1,000,000 installment with ₦900,000 paid produced "a friendly reminder that ₦1,000,000 ... is due". Reminders are off by default (`notify_payment_reminders`). Fix: use `netOwedRows`, as the brief already does.

**S5. Payment texts claim a receipt was emailed when it may not have been.** `src/services/paymentEvents.js:216` (SMS) and `:238` (WhatsApp). Fix: add the sentence only when the email was sent with the receipt attached.

**S6 (7.8 and 7.11).** Receipts understate the balance after a part-paid installment is waived (`receiptService.js:150`); a failed database read is treated as "nothing paid" (`paystackService.js:448`, `portalService.js:288`).

**S7. No recovery if the phone and backup codes are both lost.** The operator's "Reset password" (`src/services/adminService.js:288`) does not clear two-factor, and no screen does. It takes a database edit. Fix: a "Reset two-factor" button on the operator dashboard, logged, with the same owner notice as other admin actions.

**S8. The backup-code step has mislabelled buttons.** `frontend/screens.js:12609-12612` renames the first `[data-close]`, which is the header ×, to "Done" and leaves the footer saying "Cancel" after two-factor is already on. There is no copy or download for the codes. Fix: target the footer button, add "Copy codes".

**S9. Construction milestones email every buyer without warning.** `src/services/constructionService.js:262-285`. Marking a stage complete sends "Good news — your development has reached X. You are now N% closer to your handover date." to every buyer on the project, with no company name. Nothing on screen says so. Fix: a confirmation stating how many buyers will be emailed, and the company name in the message.

**S10. Uploading a logo throws away unsaved company details.** `frontend/screens.js` logo handlers (about 10730-10775) reload the screen. Typed website or address is lost, and saving during the reload once wiped the new logo. Fix: update the preview without reloading.

**Carried from phase 7, during the pilot:** 7.4 (voiding does not recalculate credit), 7.5 (credit moved between units), 7.6 (rep "Collected"), 7.7 (Payments CSV does not mark voided rows), 7.9, 7.10, 7.13 (refunded sales in VAT: ask the accountant). Before Paystack: 7.14, 7.15.

### Permissions and isolation
- Loading every screen as owner, sales director, sales executive, collections and documentation produced no refused request. The automated control test found no button offered to a role that the server would refuse.
- **9.1 (High if you sell branches):** the group owner cannot create a second branch without another account. **9.2:** the Group link is hidden until a group exists.
- A branch manager's set was checked from code only.

---

## Part A. Configuration

### Environment variables (Render)

Required: the server will not start without them.

| Variable | Set to |
|---|---|
| `SUPABASE_URL` | the production project URL |
| `SUPABASE_SERVICE_ROLE_KEY` | its service-role key |
| `JWT_SECRET` | keep the current one; 32+ characters. Changing it signs everyone out |

Needed for the pilot.

| Variable | Controls | If unset | Set to |
|---|---|---|---|
| `NODE_ENV` | error hiding, migration check | errors show internals | `production` |
| `APP_URL` | links in portal, invite, signing and approval emails | links are broken or relative; signing links return nothing | `https://realestate-frontend-pi.vercel.app`, no trailing slash |
| `SERVE_FRONTEND` | whether the API also serves the app | serves it | `false` |
| `ADMIN_SECRET` | operator dashboard | dashboard answers 503; **no sign-up can be approved** | a random string of 32+ characters |
| `ADMIN_NOTIFY_EMAIL` | email to you on each sign-up | no email; the dashboard says so | your address |
| `CREDENTIALS_ENCRYPTION_KEY` | two-factor secrets, workspaces' own keys | **two-factor cannot be enabled**, keys cannot be saved | 64 hex characters. Back it up. Changing it locks out every two-factor user |
| `RESEND_API_KEY`, `RESEND_FROM` | all platform email | recorded "skipped", never sent | a key and a From address on a verified domain |

Leave unset.

| Variable | Why |
|---|---|
| `RE_DISABLE_CRON` | `.env.example` ships `true`. On Render it must be empty, or no morning jobs run |
| `PAYSTACK_SECRET_KEY` | manual-payments pilot. See S3 |
| `ALLOWED_ORIGINS` | the current frontend address is already allowed in `server.js` |
| `RE_DEBUG_ERRORS`, `RE_SKIP_MIGRATION_GATE`, `RE_ENFORCE_MIGRATION_GATE` | debugging; the gate is already on in production |
| `RE_ALLOW_LOCAL_PRODUCTION`, `RE_STAGING_OWN_ENV` | local and staging only |
| `TERMII_API_KEY`, `TERMII_SENDER_ID` | no longer read; each workspace enters its own |
| `SIGNUP_LIMIT_PER_IP_PER_HOUR` | default 5 is right |
| `PORT`, `TRUST_PROXY_HOPS` | Render sets the port; default 1 hop |

Optional.

| Variable | If unset |
|---|---|
| `OPENAI_API_KEY`, `OPENAI_BRIEF_MODEL` | brief is rule-based; AI assistant unavailable |
| `GOOGLE_CLIENT_ID` | no Google button |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` | no push notifications, silently |
| `WHATSAPP_VERIFY_TOKEN`, `WHATSAPP_APP_SECRET` | no incoming WhatsApp messages |
| `HEALTHCHECK_PING_URL` | nobody is told if the server stops. Worth setting for a pilot |
| `ALERT_EMAILS_PER_HOUR` (6), `PLATFORM_DB_LIMIT_MB` (500), `PLATFORM_STORAGE_LIMIT_MB` (1024) | defaults |

Defaults that are fine: `JWT_EXPIRES_IN` (30d), `SUPABASE_TIMEOUT_MS`, `ALLOW_REGISTRATION` (on), `PORTAL_TOKEN_TTL_DAYS` (60), `ERASURE_RETENTION_YEARS` (6, pending legal advice), `PROSPECT_RETENTION_MONTHS` (24), `FOUNDING_LOCK_CAP`, `CAMPAIGN_MAX_RECIPIENTS` (1000), `RESET_TOKEN_TTL_MINUTES` (unused), `RE_AUTO_RECEIPTS` (on), `RE_DUE_CUTOFF_HOUR` (18), the `RE_*_CRON` schedules, the `RE_*_BUCKET` names, the `PDF_*` settings.

`render.yaml` lists only some of these. `CREDENTIALS_ENCRYPTION_KEY`, `ADMIN_SECRET`, `ADMIN_NOTIFY_EMAIL` and the VAPID keys must be added by hand in the Render dashboard.

### Addresses written into the code

| Where | Value | If the app moves |
|---|---|---|
| `server.js` `PRODUCTION_ORIGINS` | `https://realestate-frontend-pi.vercel.app` | add the new address to `ALLOWED_ORIGINS` |
| `frontend/config.js` `PRODUCTION_API` | `https://realestate-backend-e55w.onrender.com/api` | edit, or the app cannot reach the server |
| `frontend/vercel.json` CSP `connect-src` | that backend and the production Supabase project | edit, or every request and every download fails |
| `frontend/index.html` `og:url`, `og:image` | `https://archta.io` (not live) and the Vercel address | only link previews are wrong |
| `APP_URL` | used for every emailed link | old links stop working |
| Paystack webhook | `https://<backend>/api/webhooks/paystack` | set in Paystack |
| `APP_URL` in Google Cloud | authorised origin | Google sign-in fails |
| VAPID subject | `mailto:support@archta.example` default | set `VAPID_SUBJECT` |
| Provider APIs | Resend, Paystack, Termii, Meta, OpenAI, exchange rates, Google | fixed, nothing to do |

PDF templates load no assets from the app's own host.

### Launch checklist, in order
1. Apply every file in `migrations/` (up to `136`) to production Supabase. Check the operator dashboard's Health tab afterwards.
2. In Supabase Storage create a public bucket `public-assets` (2 MB, JPEG, PNG, WebP).
3. Verify a sending domain in Resend.
4. Set the Render variables above. Confirm `RE_DISABLE_CRON` is empty.
5. Commit phases 1 to 6 and deploy the backend, then the frontend.
6. Open the operator dashboard with `ADMIN_SECRET`.
7. Sign up a test developer, approve it, upload a logo, enable two-factor, send one invitation to an outside address, record one payment and confirm the receipt arrives.
8. Delete the test workspace.

---

## Part B. Routes against screens

354 server routes were compared with every request the frontend makes.

**Routes no screen calls.** "Matters" marks the ones a pilot user would miss.

| Route | Note |
|---|---|
| `PATCH /customers/:id`, `PATCH /projects/:id` | **Matters** (B6) |
| `PATCH /escrow/:id` | a holding cannot be edited after entry (Later) |
| `PATCH /inquiries/:id` | an inquiry cannot be edited (Later) |
| `PATCH /campaigns/:id`, `GET /campaigns/:id/deliveries` | drafts cannot be edited; delivery detail not shown (Later) |
| `PATCH /documents/:id/status` | no manual status change (Later) |
| `POST /projects/:id/milestones`, `GET /projects/:id/health`, `POST /projects/:id/summary/regenerate` | unused |
| `GET /brief`, `GET /brief/history`, `GET /customers/:id/credit-score` | unused |
| `GET /reservations/:id/outright`, `GET /reservations/:id/default-risk` | unused |
| `GET /audit/entity/:type/:id`, `GET /analytics/outcomes`, `GET /plan/room/buyers`, `POST /imports/units` | unused |
| `DELETE /push/unsubscribe`, `POST /push/test` | push cannot be switched off from the app (Later) |
| `POST /auth/forgot-password`, `POST /auth/logout` | by design or unused |
| `POST /admin/ai-model-check`, `GET /admin/proxy-check`, background and migration checks | operator tools |

**Buttons a role cannot use:** none found by the automated control test; no screen made a refused request in the browser walk.

**The reverse: permitted but not in the menu** (`frontend/realestate.js`, about line 1954). A sales executive may use Tasks and Documents but has neither in the menu; collections and documentation have no Logs entry. **Should-fix** for the executive's Tasks, since work is assigned there.

The full role matrix, with branch manager in both states, is in Appendix 1.

---

## Part C. Five journeys (1280px and 390px, staging)

### (a) Sign up, approval, company setup, project, units
**Worked:** short password is explained; approval works; the 0-of-8 "Get set up" list; bulk units strips ₦ and commas.

| Severity | Finding |
|---|---|
| Should-fix | "Waiting for approval ... We will email you" gives no timeframe or contact, and the email needs a verified domain |
| Should-fix | Logo upload loses typed company details (S10) |
| Later | At 390px the "DRAWING REF" box overlaps the tagline |
| Later | Placeholders use what reads as a real company, "Adron Homes" |
| Later | Lists take seconds to refresh after creating, and show the empty state meanwhile |

### (b) Import, plan, payments, void, reallocate, documents
**Worked:** the buyer wizard maps columns itself and explains each bad row (scientific-notation phones, letters, two numbers); unit wizard rejects "45m" and "TBD" clearly; the plan preview and overpayment warning are good; a voided row stays visible with its reason; the statement labels moved credit.

| Severity | Finding |
|---|---|
| Blocker | B1, B2, B3, B5 |
| Should-fix (S11) | An email cell of "n/a" rejects the whole buyer (4 of 12 rows imported). Only 10 rows are previewed and failures cannot be downloaded. The unit wizard drops type and size without saying. Fix: treat n/a, nil and - as blank; offer a failed-rows file; say which columns are ignored |
| Should-fix | History import is a wall of technical field names, especially at 390px |
| Later | Voiding a payment whose credit was moved is refused without saying which row is the move |
| Later | Recording, allocating and voiding spun for 18 to 31 seconds here. Measure on production; receipts are generated while the user waits |
| Later | The statement's "Received" column (₦5,000,000 + ₦250,000) does not visibly match "Total paid ₦5,000,000" |
| Later | A long company name pushes the receipt signature to a second page |
| Later | A demand letter is offered only at the legal stage (7 or more overdue installments), not under "New document". Decide whether that is intended |
| Later | "Paystack" is offered as a method when recording by hand |

### (c) The buyer portal and the staff side
**Worked:** privacy gate; due dates do say "by 6pm" (the gap noted in `CLAUDE.md` is out of date); pause request with a clear 20-character rule; revoked link offers "Ask for a new link", which files a task and emails the owner.

| Severity | Finding |
|---|---|
| Should-fix | S1 (approving blind), S2 (wrong installment), S3 (Pay now, no bank details) |
| Later | "Your documents" lists receipts by date only, with no amount |
| Later | "Foundation 0% complete PENDING" shows when no construction stages were set up; "unfurnished" is lowercase |

### (d) Invite, accept, two-factor, do the job
**Worked:** the invite says plainly when the email was not sent and gives the link; the colleague registered from it with no approval wait; two-factor setup rejects a wrong code clearly; collections recorded a payment on a phone and the toast said no email was sent.

| Severity | Finding |
|---|---|
| Should-fix | S8 (backup-code buttons) |
| Should-fix | On a phone, after signing out from the menu the dim menu overlay stays over the sign-in form and swallows the first tap. `frontend/realestate.js:2282` `signOut` does not call `closeSidebar()` |
| Later | A solo owner must "Turn this into a team" before an Invite button appears, and is asked for a team name again |
| Later | The invited person sees "Create your workspace" and a "Company" field although they are joining one |
| Later | Their header says "Team workspace", not the company name (`realestate.js:2043`) |
| Later | No QR code for two-factor; the secret is typed by hand, which is hard on the phone that runs the authenticator |

### (e) Password reset and a lost device
**Worked:** wrong password is plain; "Lost your device? Use one of your backup codes instead" works.

| Severity | Finding |
|---|---|
| Should-fix | "Please contact support to reset your password." gives no way to contact anyone. Add the address or number |
| Should-fix | S7: phone and codes both lost needs a developer |

---

## Part D. Messages

**When a provider is missing:** email is logged "skipped" (Settings → Activity), never an error on screen. SMS is skipped with "Add your Termii key in Settings to send SMS"; there is no platform fallback. WhatsApp sends nothing unless the workspace connected its own number. Push does nothing, silently. A failed PDF leaves the payment recorded without a receipt.

### Automatic messages to buyers

| Trigger | Channel | Wording | Staff aware? |
|---|---|---|---|
| Payment recorded (on by default) | email | "Receipt for ₦X — Project · Unit N" / "We have received ₦X towards ... Your receipt is attached." | toast |
| same | SMS | "{company}: we received ₦X for Project · Unit. Balance ₦Y. Receipt sent to your email." | S5 |
| same, WhatsApp on | WhatsApp | "{company}: payment received! ₦X ... Your receipt has been emailed to you." | S5 |
| **Credit moved** | email, SMS | the same "we received" wording | **no: B1** |
| Before due date (off by default) | SMS | "{company}: a friendly reminder that ₦X for Unit N is due {date} by 6pm. Thank you." | no; S4 |
| Missed payment (off by default) | SMS | "{company}: we have not yet received ₦X ... If you have already paid, please ignore this message." | no; S4 |
| Pause approved | email, WhatsApp, portal | "Hi {name}, your request to pause payments for N month(s) has been approved. Your remaining installment dates have been moved back accordingly — nothing owed has been forgiven, ..." | yes |
| Pause refused | email, WhatsApp, portal | "...we have reviewed your request to pause payments (reason given: "{their words}") and are not able to approve it at this time. Please contact us to discuss your options." | yes. Quoting the buyer's own hardship back reads badly; drop the reason |
| Construction stage completed | email | "{project}: {stage} reached" / "Good news — your development has reached X..." | **no warning: S9** |
| Handover signed off | email, WhatsApp | "How was your experience with us?" / "Thank you for choosing us!..." | not said. No company name |
| Referred buyer first pays | email, WhatsApp | "Hi {name}, {other} used your referral code and made their first payment. You earned a ₦X referral bonus." | not said. It names one buyer to another |
| Financing approved | WhatsApp | "Good news, {name} — your bank financing request with {bank} has been approved. Our office will be in touch with next steps." | yes |
| Collections agent (only with WhatsApp automation on) | WhatsApp | a drafted reminder; **written by OpenAI when that key is set** | **not reviewed before sending** |
| Lead follow-up (same condition) | WhatsApp | "Hi {name}, thanks for your interest!..." / "just checking in..." / "still house-hunting?" | not reviewed; no company name |
| Signature chaser (same condition) | WhatsApp | "Hi {name}, a friendly reminder — your {document} is still waiting for your signature: {link}" | not reviewed |
| Buyer writes to the bot | WhatsApp | balance, next payment, payment link, "we've let your sales agent know", STOP and START replies | replies; see 7.3 |

### Messages a staff member starts
Portal link ("Your payment account with {company}"), signing request ("Please sign your {document}" and by text "Hi {name}, your {document} is ready to review and sign: {link}"), campaigns (subject is the campaign name, body as typed), scheduled messages, replies (text: "Your developer replied to your message — open your portal to read it.").

### To staff and others

| Trigger | To | Wording |
|---|---|---|
| Invitation | invitee | "You have been invited to {workspace}" / "Join as {role}" |
| Sign-up decision | applicant | "Your Archta workspace is approved" / "Your Archta sign-up ... was not approved. If you think this is a mistake, reply to this email." (make sure replies reach someone) |
| Missed payments | rep | "{n} of your buyers missed a payment" |
| Escalations | MD | "Collections needing your attention" |
| Buyer asks for a link | owner | "A buyer asked for a new portal link" |
| Buyer message or wants an agent | staff | "New message from {name}" / "{name} wants to speak with you" |
| Month end | MD and investor emails | "Investor report — {period}" |
| Joint sale payment | outside co-seller | "Commission statement — ₦X". Sent automatically with a PDF that names the buyer |
| Admin access | owner | "Your Archta account was accessed by an administrator" |
| WhatsApp switched off | owner | "Automatic WhatsApp sending was switched off" |
| Branch access | invitee | "Access to {branch}" |
| Push | staff | "Payment received", "Payment pause requested", "New overdue buyer(s)", "Morning brief ready", "A buyer asked for a new portal link" |

Portal notifications: "Payment received — We received ₦X. Thank you!", "Your allocation letter is ready", "Your {document} is ready to sign", "Your payment pause was approved", "Your payment pause request was reviewed", "New reply from your developer".

**PDFs** (`src/templates/`): receipt, statement of account, allocation letter, deed of assignment, subscriber agreement, power of attorney, demand letter, financing letter, handover certificate, investor report, and the co-seller commission statement. Have the developer's lawyer read the legal ones; their wording was not reviewed here.

On-screen toasts are listed in Appendix 2.

**Embarrassment risks, in order:** B1; S4 (chasing ₦1,000,000 from someone who owes ₦100,000); the refused-pause quote; unreviewed AI reminders; messages with no company name.

---

## Part E. A developer's first hour with no help

Order that works:
1. Sign up, then wait for approval.
2. Settings → Company: **save the details first, then upload the logo** (S10).
3. Your name (bottom left): enable two-factor.
4. Settings → Notifications: email sender; SMS key if wanted.
5. Projects, then units (bulk or CSV).
6. Team & reps: "Turn this into a team", invite, then "Add a rep".
7. Buyers: import or add; reserve units with plans.
8. Record a payment and check the receipt.
9. Send one portal link to yourself before sending any to buyers.

**Where the app gives no hint**
- That nothing reaches buyers until an email sender works; nothing warns on the dashboard.
- That payment receipts are emailed to buyers automatically, before the first one goes. Say so on the first Record form.
- That reminders are off.
- Which importer to use: "Import" and "Import with payment history" do not explain the difference or what the second writes.
- That a team must exist before reps can be tagged.
- What a "sales rep" is as opposed to a team member (the empty state does explain this once reached).
- Where bank details go: nowhere (S3).

**Empty states:** those seen (projects, units, buyers, reps) say what to do next.

**Stored with no screen:** `investor_emails` (used by the monthly investor report; only a database edit sets it). The other settings columns either have a screen or are set by the system.

---

## Suggested order of work
1. B1, B2, B3 (small, and they damage trust fastest).
2. B6, S2, S4, S5.
3. B4, B5, S6.
4. The setup checklist.
5. S1, S3, S7 to S10, the phone overlay.

---

## Appendix 1. Role matrix

From `src/services/permissions.js`. Y = allowed. A branch manager is shown with every switch off, with the defaults (sales and collections), and with every switch on.

| Action | Owner | Sales director | Sales rep | Collections | Documentation | BM off | BM default | BM all on |
|---|---|---|---|---|---|---|---|---|
| `activities.write` | Y | Y | Y | Y |  | Y | Y | Y |
| `ai.ask` | Y | Y |  |  |  |  |  |  |
| `ai.feedbackSummary` | Y | Y |  |  |  |  |  |  |
| `analytics.decisionLedger` | Y | Y |  |  |  |  |  |  |
| `analytics.developerDna` | Y |  |  |  |  |  |  |  |
| `analytics.outcomes` | Y |  |  |  |  |  |  |  |
| `approvals.view` | Y | Y |  |  |  |  |  |  |
| `atRisk.read` | Y | Y |  | Y |  | Y | Y | Y |
| `attendance.manage` | Y | Y |  |  |  |  |  |  |
| `attendance.read` | Y | Y |  |  |  |  |  |  |
| `audit.export` | Y |  |  |  |  |  |  |  |
| `audit.read` | Y | Y |  |  |  |  |  | Y |
| `audit.readEntity` | Y | Y | Y | Y | Y | Y | Y | Y |
| `audit.undo` | Y |  |  |  |  |  |  |  |
| `brand.manage` | Y | Y |  |  |  |  |  |  |
| `brief.generate` | Y | Y |  |  |  |  |  |  |
| `brief.read` | Y | Y |  |  |  |  |  | Y |
| `campaigns.read` | Y | Y |  |  |  |  |  |  |
| `campaigns.send` | Y |  |  |  |  |  |  |  |
| `campaigns.write` | Y |  |  |  |  |  |  |  |
| `commissions.approve` | Y | Y |  |  |  |  |  | Y |
| `commissions.markPaid` | Y |  |  |  |  |  |  |  |
| `commissions.read` | Y | Y | Y |  |  |  |  | Y |
| `commissions.readAll` | Y | Y |  |  |  |  |  | Y |
| `community.moderate` | Y | Y |  |  |  |  |  |  |
| `construction.manage` | Y | Y |  |  |  |  |  | Y |
| `contacts.review` | Y | Y |  |  |  |  |  |  |
| `contractors.manage` | Y |  |  |  |  |  |  |  |
| `customers.blacklist` | Y |  |  |  |  |  |  |  |
| `customers.bulkPortalLink` | Y | Y |  |  |  |  |  |  |
| `customers.create` | Y | Y | Y |  |  |  | Y | Y |
| `customers.exportData` | Y | Y |  |  |  |  |  |  |
| `customers.portalAccess` | Y | Y | Y | Y |  |  | Y | Y |
| `customers.read` | Y | Y | Y | Y | Y | Y | Y | Y |
| `customers.readAll` | Y | Y |  | Y | Y | Y | Y | Y |
| `customers.update` | Y | Y | Y |  |  |  | Y | Y |
| `customers.whatsappConsent` | Y | Y | Y | Y |  |  | Y | Y |
| `customers.whatsappConsentBulk` | Y | Y |  |  |  |  |  |  |
| `customers.whatsappOptOut` | Y | Y |  |  |  |  |  |  |
| `dashboard.read` | Y | Y | Y | Y | Y | Y | Y | Y |
| `documents.bulkGenerate` | Y |  |  |  | Y |  |  |  |
| `documents.create` | Y | Y | Y |  | Y |  | Y | Y |
| `documents.download` | Y | Y | Y |  | Y |  |  | Y |
| `documents.generate` | Y | Y |  |  | Y |  |  | Y |
| `documents.read` | Y | Y | Y |  | Y | Y | Y | Y |
| `documents.updateStatus` | Y | Y |  |  | Y |  |  | Y |
| `erasure.request` | Y | Y | Y |  |  | Y | Y | Y |
| `erasure.review` | Y |  |  |  |  |  |  |  |
| `escrow.manage` | Y | Y |  |  |  |  |  | Y |
| `escrow.read` | Y | Y | Y | Y | Y | Y | Y | Y |
| `financial.view` | Y | Y | Y | Y |  | Y | Y | Y |
| `financing.manage` | Y |  |  |  |  |  |  |  |
| `financing.read` | Y | Y |  |  |  |  |  |  |
| `forecast.accuracy` | Y | Y |  |  |  |  |  | Y |
| `forecast.read` | Y | Y | Y |  |  |  |  | Y |
| `funnel.configure` | Y | Y |  |  |  |  |  |  |
| `group.manage` | Y |  |  |  |  |  |  |  |
| `handover.manage` | Y | Y |  |  |  |  |  |  |
| `hardship.review` | Y | Y |  |  |  |  |  | Y |
| `imports.write` | Y | Y |  |  |  |  |  |  |
| `inquiries.assign` | Y | Y |  |  |  |  | Y | Y |
| `inquiries.read` | Y | Y | Y |  |  | Y | Y | Y |
| `inquiries.write` | Y | Y | Y |  |  |  | Y | Y |
| `inventory.read` | Y | Y | Y | Y | Y | Y | Y | Y |
| `inventory.write` | Y | Y |  |  |  |  |  | Y |
| `legal.manage` | Y |  |  |  |  |  |  |  |
| `legal.read` | Y | Y |  |  |  |  |  |  |
| `logs.read` | Y | Y | Y | Y | Y | Y | Y | Y |
| `logs.write` | Y | Y | Y | Y | Y | Y | Y | Y |
| `messages.read` | Y | Y | Y |  |  |  | Y | Y |
| `messages.write` | Y | Y | Y |  |  |  | Y | Y |
| `paymentStress.assess` | Y | Y |  |  |  |  |  |  |
| `paymentStress.read` | Y | Y | Y | Y |  | Y | Y | Y |
| `payments.backdate` | Y | Y |  |  |  |  |  |  |
| `payments.init` | Y | Y |  | Y |  |  | Y | Y |
| `payments.read` | Y | Y | Y | Y |  | Y | Y | Y |
| `payments.reallocate` | Y | Y |  | Y |  |  | Y | Y |
| `payments.receipt` | Y | Y |  | Y |  |  | Y | Y |
| `payments.record` | Y | Y |  | Y |  |  | Y | Y |
| `payments.review` | Y | Y |  |  |  |  |  |  |
| `payments.schedule` | Y | Y | Y | Y |  | Y | Y | Y |
| `payments.void` | Y | Y |  |  |  |  |  | Y |
| `payments.waive` | Y |  |  |  |  |  |  |  |
| `plan.read` | Y | Y |  |  |  |  |  |  |
| `projectHealth.read` | Y |  |  |  |  |  |  |  |
| `promises.read` | Y | Y |  | Y |  | Y | Y | Y |
| `promises.write` | Y | Y |  | Y |  |  | Y | Y |
| `recycle.delete` | Y |  |  |  |  |  |  |  |
| `recycle.read` | Y | Y |  |  |  |  |  |  |
| `recycle.restore` | Y | Y |  |  |  |  |  |  |
| `reports.collections` | Y | Y |  |  |  |  |  | Y |
| `reports.customExport` | Y | Y |  |  |  |  |  | Y |
| `reports.export` | Y | Y |  |  |  |  |  | Y |
| `reports.forecast` | Y |  |  |  |  |  |  |  |
| `reports.heatmap` | Y | Y |  |  |  |  |  | Y |
| `reports.investor` | Y |  |  |  |  |  |  |  |
| `reports.leaderboard` | Y | Y |  |  |  |  |  | Y |
| `reports.reconciliation` | Y |  |  |  |  |  |  |  |
| `reports.referrals` | Y | Y |  |  |  |  |  | Y |
| `reports.rental` | Y | Y |  |  |  |  |  | Y |
| `reports.satisfaction` | Y | Y |  |  |  |  |  | Y |
| `reports.vat` | Y | Y |  |  |  |  |  | Y |
| `reservations.closeWithMoney` | Y | Y |  |  |  |  |  |  |
| `reservations.create` | Y | Y | Y |  |  |  | Y | Y |
| `reservations.discount` | Y | Y |  |  |  |  |  |  |
| `reservations.jointSale` | Y | Y |  |  |  |  |  |  |
| `reservations.read` | Y | Y | Y |  | Y | Y | Y | Y |
| `reservations.reassign` | Y | Y |  |  |  |  |  | Y |
| `reservations.renewTenancy` | Y | Y |  |  |  |  |  | Y |
| `reservations.restructure` | Y | Y |  |  |  |  |  | Y |
| `reservations.updateStatus` | Y | Y | Y |  |  |  | Y | Y |
| `salesReps.read` | Y | Y |  | Y | Y | Y | Y | Y |
| `salesReps.write` | Y | Y |  |  |  |  |  | Y |
| `salesVelocity.assess` | Y | Y |  |  |  |  |  |  |
| `salesVelocity.read` | Y | Y | Y |  |  | Y | Y | Y |
| `salesVelocity.readAgents` | Y | Y |  |  |  |  |  |  |
| `search.read` | Y | Y | Y | Y | Y | Y | Y | Y |
| `security.require2fa` | Y |  |  |  |  |  |  |  |
| `settings.backup` | Y |  |  |  |  |  |  |  |
| `settings.read` | Y | Y |  |  |  |  |  |  |
| `settings.transferOwner` | Y |  |  |  |  |  |  |  |
| `settings.write` | Y |  |  |  |  |  |  |  |
| `tasks.read` | Y | Y | Y | Y | Y | Y | Y | Y |
| `tasks.write` | Y | Y | Y | Y | Y | Y | Y | Y |
| `team.invite` | Y | Y |  |  |  | Y | Y | Y |
| `team.manageMembers` | Y | Y |  |  |  | Y | Y | Y |
| `team.read` | Y | Y |  |  |  | Y | Y | Y |
| `team.workload` | Y | Y |  |  |  | Y | Y | Y |
| `whatsapp.automation` | Y | Y |  |  |  |  |  |  |
| `workspace.delete` | Y |  |  |  |  |  |  |  |

## Appendix 2. On-screen messages

Fixed wording only; "…" marks a filled-in value. Messages that show the server's own error text are not listed.

### Staff app (screens)

- Signing link copied. (`screens.js:161`)
- Notifications enabled. (`screens.js:1086`)
- Promise marked kept. … Promise cancelled. (`screens.js:1319`)
- Legal case opened. The demand letter is being prepared, and a task with a drafted message is in your Tasks. Nothing was sent to the buyer. (`screens.js:1348`)
- Promise logged. (`screens.js:1381`)
- Could not copy. Select the text instead. (`screens.js:1435`)
- Task added. (`screens.js:1558`)
- Project created. Add its units next. (`screens.js:1806`)
- Contractor added. (`screens.js:2001`)
- Payment scheduled. (`screens.js:2016`)
- Marked paid. (`screens.js:2023`)
- Post removed. (`screens.js:2079`)
- is larger than 6MB — skipped. (`screens.js:2167`)
- of  …  photo … s …  …  added. (`screens.js:2196`)
- Deleted  …  record(s). Restore from Settings → Bin. (`screens.js:2357`)
- of  …  uploaded. Failed:  … , (`screens.js:2484`)
- file …  uploaded. (`screens.js:2486`)
- Unit added. (`screens.js:2528`)
- Unit details updated. (`screens.js:2589`)
- Created  …  units. (`screens.js:2641`)
- Exported. Check your downloads. (`screens.js:3403`)
- portal link(s) sent (`screens.js:3431`)
- None of the selected buyers have an overdue installment to waive. (`screens.js:3492`)
- installment(s) waived,  …  total. (`screens.js:3515`)
- No connection — buyer saved and will sync automatically. … Buyer added. (`screens.js:3567`)
- That phone number is not valid, so no messages will be sent to it. Open the buyer to correct it. (`screens.js:3571`)
- Imported  …  buyers, (`screens.js:3669`)
- Could not email the link — check Settings → Notifications. (`screens.js:4078`)
- Links revoked. (`screens.js:4110`)
- Scheduled message cancelled. (`screens.js:4126`)
- unblacklisted. (`screens.js:4146`)
- Export downloaded. It is recorded in the activity log. (`screens.js:4155`)
- Erasure request sent to the owner. (`screens.js:4171`)
- Sales rep updated. (`screens.js:4335`)
- Message scheduled. (`screens.js:4428`)
- Payment pause approved. (`screens.js:4468`)
- Request denied. (`screens.js:4473`)
- No connection — activity saved and will sync automatically. … Activity logged. (`screens.js:4516`)
- Marked as reviewed. (`screens.js:4584`)
- Joint sale saved. (`screens.js:4936`)
- Sent to  …  buyers … ,  …  failed …  … . (`screens.js:5056`)
- Campaign saved as a draft. (`screens.js:5116`)
- Handover checklist created. (`screens.js:5180`)
- You now own this handover checklist. (`screens.js:5234`)
- Snagging item acknowledged. (`screens.js:5240`)
- Snagging item marked fixed. (`screens.js:5246`)
- Tenancy renewed — new end date  … . (`screens.js:5306`)
- Plan restructured —  …  carried forward, (`screens.js:5393`)
- No available units. Add units before reserving one. (`screens.js:5534`)
- Add a buyer first. (`screens.js:5537`)
- Plan fields updated. Deposit suggestion ( … %) is not auto-recorded — collect it as a separate payment if the buyer pays it upfront. (`screens.js:5956`)
- Reservation updated. (`screens.js:6057`)
- Reservation cancelled. The unit is available again. (`screens.js:6157`)
- Receipt  …  ready. (`screens.js:6286`)
- Paystack link for  …  copied to your clipboard. (`screens.js:6611`)
- Payment not recorded: (`screens.js:6717`)
- Payment recorded …  —  … ,  …  … . (`screens.js:6734`)
- A payment of the same amount was already recorded on this installment in the last 24 hours. Check this isn't a duplicate entry. (`screens.js:6741`)
- more than this installment required. (`screens.js:6752`)
- Test message accepted by WhatsApp. (`screens.js:6889`)
- Test message failed. (`screens.js:6894`)
- Automatic WhatsApp sending is on. (`screens.js:6914`)
- Automatic WhatsApp sending is off. (`screens.js:6919`)
- WhatsApp disconnected. (`screens.js:6931`)
- recorded as opted out of WhatsApp. (`screens.js:7004`)
- Consent recorded for  … . (`screens.js:7032`)
- Record at most  …  buyers at a time (you selected  … ). (`screens.js:7043`)
- recorded … ,  …  left as they were …  … . (`screens.js:7061`)
- Installment waived. (`screens.js:7083`)
- blacklisted. (`screens.js:7114`)
- Payment voided. (`screens.js:7146`)
- Escrow holding recorded. (`screens.js:7298`)
- Release recorded. (`screens.js:7337`)
- Release voided. (`screens.js:7361`)
- Document attached. (`screens.js:7404`)
- Escrow holding deleted. Restore from Settings → Bin. (`screens.js:7428`)
- Credit allocated. (`screens.js:7681`)
- Document generated. (`screens.js:7763`)
- Every active reservation in  …  already has an allocation letter. (`screens.js:7813`)
- Create a reservation first. (`screens.js:7836`)
- Requested. The office will generate it. (`screens.js:7886`)
- Generating… (`screens.js:7890`)
- Document ready. (`screens.js:7894`)
- Document created but could not be rendered: (`screens.js:7898`)
- Permissions saved. They apply on the manager’s next request. (`screens.js:7985`)
- Group created. (`screens.js:8030`)
- Every workspace you own is already a branch of this group. (`screens.js:8116`)
- Branch added. (`screens.js:8131`)
- Branch removed from the group. (`screens.js:8205`)
- Invitation withdrawn. (`screens.js:8241`)
- Access revoked. (`screens.js:8253`)
- Commission approved. (`screens.js:8379`)
- Nothing outstanding. (`screens.js:8439`)
- Marked  …  as paid. (`screens.js:8442`)
- Legal case updated. (`screens.js:8526`)
- Financing request updated. (`screens.js:8574`)
- matched,  …  unmatched. (`screens.js:8819`)
- Approved. Review the preview before erasing. … Rejected. (`screens.js:8880`)
- Rejected. (`screens.js:8975`)
- Inquiry logged. (`screens.js:9675`)
- That phone number could not be read, so this person cannot be matched to a later inquiry or messaged until it is corrected. (`screens.js:9678`)
- Moved to  … . (`screens.js:9705`)
- Marked lost. (`screens.js:9730`)
- Approved. (`screens.js:9942`)
- payment …  dated. (`screens.js:10023`)
- Forecast regenerated. (`screens.js:10591`)
- Choose at least one field first. (`screens.js:10648`)
- Use a JPEG, PNG or WebP image. (`screens.js:10702`)
- That image is larger than 2MB. (`screens.js:10706`)
- Logo updated. (`screens.js:10736`)
- Logo removed. (`screens.js:10754`)
- Portal brand saved. (`screens.js:10908`)
- Receipt template saved. (`screens.js:11024`)
- Template saved. (`screens.js:11063`)
- Reset to the default template. (`screens.js:11072`)
- Company details saved. (`screens.js:11249`)
- Paystack settings saved. (`screens.js:11263`)
- Referral reward saved. (`screens.js:11273`)
- Enter a secret key to test first. (`screens.js:11278`)
- Paystack key is valid. … Paystack rejected this key. (`screens.js:11280`)
- VAT settings saved. (`screens.js:11288`)
- WhatsApp settings saved. (`screens.js:11310`)
- Backup ready —  …  files,  …  KB. (`screens.js:11327`)
- Preferences saved. (`screens.js:11490`)
- Email settings saved. (`screens.js:11500`)
- Enter both an API key and a From address to test. (`screens.js:11508`)
- Test email sent — check your inbox. … Could not send the test email. (`screens.js:11510`)
- SMS settings saved. (`screens.js:11520`)
- Enter both a sender ID and an API key to test. (`screens.js:11529`)
- Enter a phone number to send the test to. (`screens.js:11530`)
- Test text sent — check your phone. … Could not send the test text. (`screens.js:11532`)
- Both a subject and a body are required. (`screens.js:11551`)
- Reset to the default. (`screens.js:11568`)
- Quiet hours saved. (`screens.js:11617`)
- Link copied. (`screens.js:11685`)
- Could not copy. Select the link instead. (`screens.js:11688`)
- Two-factor sign-in is now required. … Two-factor sign-in is no longer required. (`screens.js:11726`)
- Role updated. (`screens.js:11971`)
- Team created, but some records did not move. Check the activity log. (`screens.js:12001`)
- Team created. (`screens.js:12003`)
- Invitation cancelled. (`screens.js:12033`)
- Ownership transferred. (`screens.js:12049`)
- Rate updated. (`screens.js:12069`)
- Sales rep added. (`screens.js:12107`)
- Attendance saved. (`screens.js:12230`)
- Restored  …  record(s). (`screens.js:12282`)
- reservation(s) reassigned to  … . (`screens.js:12419`)
- Two-factor authentication is now on. (`screens.js:12618`)
- Session revoked. (`screens.js:12661`)
- Signed out of all other devices. (`screens.js:12669`)
- Two-factor authentication is off. (`screens.js:12703`)
- Recorded. (`screens.js:13174`)

### Portal, signing page and app shell

- Thank you. Your developer's sales office has been told and will send you a new link. (`portal.js:383`)
- We could not send that just now. Please contact your developer's sales office directly. (`portal.js:385`)
- Your request was sent. (`portal.js:522`)
- Thank you — we are confirming it now. You will get a receipt by email, … (`portal.js:680`)
- Payment confirmed. Your receipt is on its way. (`portal.js:1154`)
- Please explain in at least 20 characters. (`portal.js:1586`)
- Request submitted. Your developer will review it shortly. (`portal.js:1597`)
- Snagging item reported. (`portal.js:1645`)
- Application submitted. Your developer will review and forward it to the bank. (`portal.js:1682`)
- Reported. The developer's team will review it. (`portal.js:1769`)
- Please confirm you have read the document first. (`sign.js:213`)
- Please draw your signature first. (`sign.js:218`)
- Please type your full name. (`sign.js:222`)
- Call logged. / No connection — call logged and will sync automatically. (`realestate.js:950`)
- Not approved yet. We will email you when it is. (`realestate.js:2241`)
- Profile updated. Every other signed-in device has been signed out. (`realestate.js:2587`)
- Password changed. Every other signed-in device has been signed out. (`realestate.js:2627`)
