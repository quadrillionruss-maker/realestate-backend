# Archta Interactive Audit Report

Date: 2026-12-08  
Environment: local development app at `http://localhost:4000/`  
Browser: Microsoft Edge  
Account: disposable test account using `codex-audit-20261207-final2@example.com`

## Executive result

The first browser run used a restricted local API process and registration failed with a user-visible `TypeError: fetch failed`; the local server logged `POST /api/auth/register -> 500`. After restarting the API with outbound network permission, the same flow succeeded: `/health` returned 200, registration returned 201, and login returned 200 for a fresh disposable account. The browser session then reached the new-user dashboard and the authenticated onboarding journey resumed. The full application audit is still incomplete.

## Registration retest

| Check | Result | Evidence |
|---|---|---|
| API health with network-permitted process | PASS | `GET /health` returned HTTP 200 and `{"status":"ok"}` |
| Disposable registration | PASS | `POST /api/auth/register` returned HTTP 201 Created |
| Disposable login | PASS | `POST /api/auth/login` returned HTTP 200 |
| Restricted-process reproduction | FAIL | Same registration request returned HTTP 500 with `TypeError: fetch failed` and `/health` returned 503 degraded |

## Physically tested checklist

| Page | Element | Expected behavior | Actual behavior | Result | Issue / recommended fix |
|---|---|---|---|---|---|
| Sign in | Email field | Accept an email address | Field accepted input | PASS | None observed |
| Sign in | Password field | Accept password input | Field accepted input | PASS | None observed |
| Sign in | Show-password control | Toggle password visibility | Control was present and reachable in the sign-in view | PASS | Re-test after backend recovery |
| Sign in | Remember me | Toggle remembered-session preference | Present in the sign-in view | NOT TESTED | Authenticated session was unavailable |
| Sign in | Forgot password | Open recovery flow | Present in the sign-in view | NOT TESTED | Authenticated/backend recovery behavior not reached |
| Sign in | Create one | Navigate to registration | Navigated to the registration screen | PASS | None observed |
| Registration | Name, company, email, password fields | Accept valid registration data | All four fields accepted generated disposable data | PASS | None observed |
| Registration | Terms/privacy consent checkbox | Permit submission only after consent | Empty submission was blocked with `Please accept the Terms & Conditions and Privacy Policy to continue.`; after consent, submission became enabled | PASS | None observed in client-side gate |
| Registration | Terms & Conditions link | Open terms page | Opened the terms page successfully | PASS | Legal content is still draft/placeholder text; see findings |
| Registration | Privacy Policy link | Open privacy page | Link was present in the registration flow | NOT TESTED | Full privacy-page content and navigation were not completed in this run |
| Registration | Create account | Create account and enter dashboard | First restricted-process attempt returned `TypeError: fetch failed`; retest with network-permitted process returned HTTP 201 and the browser login reached the dashboard | PASS (retest) | Local process must retain outbound access to Supabase; map dependency failures to a stable user-facing 503 |
| Terms | Back navigation | Return to registration | Browser back returned to registration | PASS | None observed |

## Authenticated checklist

| Area | Elements / journey | Result | Reason |
|---|---|---|---|
| Dashboard | Greeting, KPIs, navigation, onboarding card | PASS | Fresh account reached dashboard; greeting, zero-state KPIs, sidebar, and 1/8 onboarding card rendered |
| Dashboard onboarding | Create first project | PASS | Link opened Projects; New project modal opened; disposable project was created and dashboard progress changed to 2/8 |
| Dashboard onboarding | Add units to a project | FAIL | Link opened `#/projects`, but the project card exposed no accessible Add units action or direct unit-creation control |
| Dashboard onboarding | Add a buyer | FAIL | Link navigated to `#/buyers`, which rendered `Not found — No screen at #/buyers`; sidebar uses `#/customers` |
| Dashboard onboarding | Reserve a unit for a buyer | FAIL | Link also navigated to `#/buyers` and rendered the same Not found screen |
| Dashboard onboarding | Record a payment | PASS | Link opened Payments and rendered the empty-state payment screen |
| Dashboard onboarding | Generate first daily brief | PASS with fallback | Button showed loading text, then generated a rule-based brief, updated progress to 3/8, and showed a non-blocking AI-unavailable toast |
| Dashboard onboarding | Invite a team member | PASS (entry point) | Link opened Settings → Team & reps; Turn this into a team opened a modal and Close dismissed it |
| Navigation | Projects, Units, Buyers, Reservations, Payments, Documents, Tasks, Reports, Settings | PARTIAL | Sidebar rendered; only dashboard, projects, payments, and settings/team were exercised in this continuation |
| Forms | Create/edit/save/refresh persistence | PASS (tested path) | Project creation and generated brief persisted after browser refresh; broader CRUD persistence remains untested |
| Modals | Open, close, validation, loading, error states | PARTIAL | Project creation and team-conversion modals opened; team modal closed successfully; remaining modal paths not yet tested |
| Authenticated CRUD | Create task, buyer, unit, reservation, then verify related state | PASS (tested path) | Disposable task, buyer, unit, and reservation were created; task completion persisted in the UI, unit changed to reserved, and Payments showed 12 open installments |
| Payment onboarding | Record a payment | FAIL | The onboarding link opened Payments, but the payment row exposed no Record payment button, link, or accessible row action |
| Tasks | New task, Done, Dismiss | PASS (tested path) | New task modal opened; a disposable task was created; Done removed it from Open tasks |
| Log Book | New entry and filters | PASS (tested path) | New log modal opened; disposable entry was saved and displayed; project/type filter controls were present |
| Documents | New document modal | PASS (entry point) | Modal opened with document type, buyer search, reservation, and Create and generate controls; generation was not submitted |
| Campaigns | New campaign modal | PASS (entry point) | Modal opened with channel, audience, message, preview, and save controls; no external send was performed |
| Settings | Workspace and Team & reps tabs | PASS (tested path) | Settings rendered workspace controls; Team & reps tab navigated correctly and team modal opened/closed |
| Global search | Search buyer and open detail | PASS (tested path) | Searching the disposable buyer and pressing Enter opened the buyer detail dialog with reservation, installment, activity, and communication actions |
| Notifications | Open notification panel and brief notification | PASS (tested path) | Notification panel opened and displayed the generated morning-brief notification |
| Payment form | Open Record a payment from buyer detail | PASS (entry point) | Record action opened the payment form with amount, method, reference, and payer fields; submission was intentionally not performed |
| Global/session controls | Notifications, sign out, sign back in | PASS (tested path) | Notification panel opened; sign out returned to the login form; the same disposable account signed back in and restored the 6/8 dashboard state |
| Responsive layout | Mobile viewport dashboard | PARTIAL | Dashboard rendered at a 390×844 viewport and remained accessible through the DOM; full visual touch-target and overflow inspection remains incomplete |
| Archta Intelligence | Open panel and quick prompt | PASS with configuration warning | Panel opened and the quick prompt returned `Archta Intelligence is not yet configured. Contact your administrator.` rather than failing silently |
| Approvals | Open queue | PASS | Route rendered the empty approval queue with a clear no-pending-items state |
| Reports | Period filters and custom CSV export | PASS (tested path) | Report period changed to `last_3_months`; unchecking a field and exporting produced `archta-custom-report.csv` |
| Project controls | Construction progress, Contractors, Community, Timeline | PARTIAL | Construction progress and Community opened project panels; Contractors became disabled in the tested state and Timeline did not open a panel |
| Unit controls | Media and Edit details | PARTIAL/FAIL | Media opened the attachment form; Edit details opened a Timeline panel instead of an edit form |
| Buyer filters | Blacklisted → All | FAIL | Blacklisted showed the empty filtered state, but clicking All did not restore the existing buyer list |
| Payment submission | Record first installment with bank-transfer reference | FAIL | `Record payment` remained open and the installment stayed pending after submission; no success/error feedback appeared |
| Buyer messaging | Send disposable message | PASS | Message appeared in the buyer detail Activity/Messages area after sending |
| Team conversion | Convert solo workspace to team and refresh | PASS | Team creation succeeded; after refresh the workspace showed Shared workspace and Chairman / MD role |
| Role invitation | Invite disposable Sales Executive | FAIL | Invitation failed with `there is no unique or exclusion constraint matching the ON CONFLICT specification` |
| Campaign delivery | Save, confirm, and send disposable email campaign | PASS | Campaign saved as draft, confirmation opened, send completed, and status changed to sent |
| Unit media upload | Upload disposable workspace image | FAIL | Upload failed with `request entity too large` for `sup.png`; the UI surfaced the failure |
| Deletion and restore | Delete disposable buyer and restore from Bin | PASS | Delete removed 15 related records; Bin restore completed and buyer visibility returned after refresh |
| Cascade cleanup | Delete buyer again and inspect dependent unit | FAIL | Buyer deletion reported 15 records deleted, but unit A-001 remained visible as `reserved` without a Delete action, indicating dependent-state cleanup is incomplete |
| Sidebar navigation | Click each primary sidebar item | FAIL | Visible sidebar links did not change the hash or screen when clicked; direct route navigation worked, so this is a UI interaction defect |
| Tables | Search, filters, sorting, pagination, row actions | NOT TESTED | No session |
| Role access | Owner versus other roles | NOT TESTED | No second role/session available |
| Responsive behavior | Narrow and wide viewport interaction | NOT TESTED | Authenticated screens unavailable |
| Destructive actions | Delete/archive operations | NOT TESTED | Not executed in disposable workspace |
| External side effects | Email invites, payment provider operations, real notifications | NOT TESTED | Deliberately not triggered |

## Findings

### F-001 — Registration depends on local process network access (Medium)

The initial physical registration journey failed with HTTP 500 and the raw message `TypeError: fetch failed` when the local API process had no outbound network permission. Restarting the process with network access made health, registration, login, and browser dashboard entry succeed. This is an environment/startup dependency issue rather than a persistent registration defect.

Recommended fix: document the network prerequisite for local development, add dependency diagnostics/timeouts, map the failure to a stable 503 response, and show a concise retry message in the UI.

### F-002 — Terms page is published as draft content (High)

The Terms & Conditions page visibly contains statements that it is a draft template and includes unresolved placeholders such as an effective date, operating entity, and legal contact email.

Recommended fix: replace placeholders with approved legal text before production release, or keep the page explicitly unavailable until reviewed and approved.

### F-003 — Authenticated audit has protected-path limitations (Medium)

The authenticated browser session is established and the disposable CRUD, onboarding, messaging, campaign, upload, role-invitation, deletion, restore, responsive, and report paths have been physically exercised. A second authenticated role could not be completed because the invitation endpoint failed with a database constraint error.

### F-004 — Two onboarding links route to a nonexistent screen (High)

The dashboard links `Add a buyer` and `Reserve a unit for a buyer` both use `#/buyers`, while the sidebar buyer route is `#/customers`. Both links rendered the Not found screen during physical browser testing.

Recommended fix: route the buyer step to the implemented buyer screen and route the reservation step to the implemented reservation workflow (or provide a clear prerequisite flow).

### F-005 — Add-units onboarding step has no direct accessible action (Medium)

`Add units to a project` routes to `#/projects`, but the resulting project card exposes no accessible Add units button or link. A new user can see the project but cannot discover the next action from the page through the tested controls.

Recommended fix: add a direct Add units CTA to the project card/detail screen and link the onboarding item directly to it.

### F-006 — Primary sidebar links are clickable but do not navigate (High)

During authenticated browser testing, clicking visible sidebar links such as Projects, Buyers, and Command Center left the URL and rendered screen unchanged. Direct navigation to the same hash routes did render the screens. This makes the primary navigation appear functional while failing its core action.

Recommended fix: inspect the sidebar click handler/overlay stacking and verify every link changes route in the browser; add an end-to-end navigation test for each sidebar item.

### F-007 — Payment onboarding has no actionable payment entry point (High)

After a reservation with a 12-installment plan existed, the dashboard `Record a payment` step opened Payments and displayed the outstanding buyer/unit row. The row had no button, link, or accessible action to record a payment, although the same payment form was reachable through Global Search → buyer detail → Record.

Recommended fix: add a visible Record payment action to each payment-plan row or link the onboarding step directly to a payment-entry form.

### F-008 — Archta Intelligence is unavailable in the tested workspace (Medium)

The Intelligence panel opens and accepts quick prompts, but the response states that Intelligence is not configured. The UI handles this with a visible message rather than a silent failure.

Recommended fix: configure the workspace/provider dependency before presenting Intelligence as an available capability, or label the feature as unavailable and provide setup guidance.

### F-009 — Unit Edit details opens the wrong panel (High)

On the Units screen, clicking `Edit details` for unit A-001 opened a project Timeline panel rather than an edit form for the unit.

Recommended fix: bind the row action to the unit-edit modal and add a browser test that verifies the modal title and fields match the selected unit.

### F-010 — Buyer filter cannot be cleared (Medium)

The Blacklisted filter displayed the expected empty state, but clicking All did not restore the existing buyer list during the same browser session.

Recommended fix: update the active filter state and refetch/render the unfiltered buyer list when All is selected.

### F-011 — Payment recording silently fails (High)

Submitting a disposable bank-transfer payment with reference `CODEX-AUDIT-PAY-001` left the form open, produced no visible error, and left the first installment pending. This is a silent failure in a core financial workflow.

Recommended fix: surface the API error, log the failed request, disable/re-enable the submit state deterministically, and verify the installment/payment record after success.

### F-012 — Team invitation database conflict (High)

Inviting a disposable Sales Executive failed with `there is no unique or exclusion constraint matching the ON CONFLICT specification`.

Recommended fix: align the invitation upsert conflict target with an actual unique constraint or use an explicit lookup/update path.

### F-013 — Unit media upload exceeds request limit (Medium)

Uploading the disposable image failed with `request entity too large`. The UI displayed the failure but did not provide a smaller-file guidance or retry path.

Recommended fix: enforce and communicate the same size limit client-side, return a clear 413 message, and provide retry guidance.

### F-014 — Buyer deletion leaves a reserved unit orphaned (High)

After deleting the disposable buyer and related records, unit A-001 remained in Units with status `reserved`, even though the buyer and reservation were removed from the Buyers view. The unit could not be deleted because its status/action state remained reserved.

Recommended fix: make buyer deletion atomically release or remove dependent reservations and return units to `available`, then verify the cascade before reporting success.

## Code-defined onboarding reference (not a browser result)

The source code defines an eight-step dashboard setup card: create a project, add units, add a buyer, create a reservation, record a payment, configure branding, invite a team member, and generate a brief. The current browser run verified the dashboard presentation and several transitions; the checklist above records the observed behavior and failures.

## Remediation applied

The following fixes were applied after the physical audit:

- Dashboard onboarding links now use `#/customers`, `#/reservations`, and `#/units`.
- Payment rows now expose a `View / record` action that opens the installment drawer.
- Buyer credit filters clear the blacklist constraint when `All` or another tier is selected.
- Pending invitations now use an explicit lookup/update path instead of an invalid partial-index conflict target.
- Buyer/reservation deletion releases affected units; restoration re-establishes coherent reservation inventory state.
- The JSON parser now allows the documented 6MB media payload after base64 expansion.
- The service-worker shell cache version was bumped so deployed frontend fixes reach existing clients.

### Remediation review (2026-12-08)

A code review of the remediation above found two defects in it, plus findings it had not covered. All are fixed in the working tree:

- **Invite lookup (F-012 follow-up):** the explicit lookup matched only `status = 'invited'`, but the partial unique index also covers withdrawn (`removed`) pending rows, so re-inviting a withdrawn address would hit a duplicate-key error. The lookup now matches any pending row for that team and email, and reopens it.
- **Unit release on delete (F-014 follow-up):** deleting a buyer released units for every reservation they had, cancelled ones included. A cancelled reservation does not hold its unit, so it could have flipped another buyer's reserved unit to `available`. Cancelled reservations are now skipped, both on buyer deletion and on direct reservation deletion.
- **Body limit (F-013 follow-up):** the global JSON limit went back to 2MB. Larger parsers now apply only to the upload routes: unit media and milestone photos at 10MB, logo and avatar at 4MB. Before this, logo and avatar uploads close to their 2MB file cap exceeded the global limit once base64-encoded. Milestone photos now upload one per request instead of all in one batch.
- **F-013:** an oversized body now returns a 413 with resize guidance instead of `request entity too large`.
- **F-001:** an unreachable dependency (`fetch failed`) now returns a stable 503 with `Retry-After` instead of a raw 500.
- **F-005:** resolved by the `#/units` onboarding link, since the Units screen has an Add unit action.
- The `ml-1` class used by the new payment-row button was missing from the stylesheet; added.

- **F-011 (root cause):** `GET /payments` computed `amount_outstanding` in floating point (for example `1083333.2300000002`). That value pre-filled the amount field and failed its `step="0.01"` check, so the browser blocked the submit before the handler ran, with no message shown to an automated click. Amounts are now computed in kobo, and the form rounds its prefill. Two other silent paths are closed. A bank reference already on another payment (`uniq_re_payments_paystack_reference`) now returns a clear 409 instead of a generic 500. Every modal now shows a toast when native validation blocks a submit, and scrolls its error notice into view. The payment form also toasts on any failure and sends an idempotency key so a retry cannot double-record.
- **Restore conflict:** restoring a buyer whose unit had been re-reserved used to fail part-way through on the one-live-reservation index. The conflict is now checked before anything is written. The buyer and their other records are restored, the conflicting reservation and its plan, payments and promises stay in the bin, and the Bin screen shows "Buyer restored, but their previous unit X is now reserved by someone else." Restoring that reservation directly returns a 409. A unit stuck at `reserved` with no holder (data deleted before the F-014 fix) no longer blocks a restore.

Still open: **F-002** (the Terms and Privacy pages need approved legal text, not a code change), and **F-006 / F-009**. The handlers for those two are wired correctly in the source, which points to a stale cached shell; the service-worker version bump should clear it, but that needs confirming in a browser re-test.

## Re-test prerequisites

1. Fix the broken onboarding routes, payment submission, team invitation, unit edit action, buyer filter, and deletion cascade.
2. Re-run the affected browser paths after fixes.
3. Retest the second-role permissions path after invitation creation succeeds.
