# Pilot blockers, import testing and Create branch — 28 December 2026

Nothing is committed. CLAUDE.md is not edited.

## Where it stands

Create branch passed its live test on staging (migration 137 applied there): **65 of 65 checks**, browser pass at 1280px and 390px. Not deployed.

To deploy: apply `migrations/137_group_branches.sql` on production first, run `scripts/one-off/2026-12-137-verify.sql`, then commit, push and deploy. The startup schema check expects 137.

## Create branch: live staging results

| # | What was tried | Result |
|---|---|---|
| 1 | Abuja creates a group, creates "Kaduna" with a manager email, adds the head office | Pass. Totals 0 buyers, ₦0 before adding Abuja; 1 buyer, ₦1,000,000 after |
| 2 | Invited manager signs up, then 88 calls aimed at Abuja and Kano, with and without their workspace id | Pass. Nothing of theirs returned or changed; group, settings and import calls refused |
| 3 | A separately signed-up "Kaduna2": invite, accept, transfer ownership, Add branch, make former owner Branch Manager | Pass. Counted once (+2 buyers, +₦800,000), no record lost or duplicated |
| 4 | Archive, restore from the Bin, remove, add back | Pass. Left the totals while archived or removed, history intact, audit entries written |
| 5 | Double click, two requests at once, unsent email, revoke, invite again | Pass. One branch; the owner gets a link to send |
| 6 | Solo owner | Pass. Told to turn the workspace into a team; all records moved with it |

Found by the browser pass and fixed: on a phone the branch table was unusable (buttons off screen, names not visible). It is now one card per branch.

The Branch Manager **cannot import** (403). The group owner switches into the branch and imports; tried with the buyer import only, which stayed in that branch.

Not run live: a manager invitation that fails to be created, the plan refusal (the pilot plan has no limit), an expired invitation, the logo copy (the test accounts had none), a real email arriving (staging sends none), and unit or payment-history import into a branch. The first three are covered by offline tests only. In item 3 the steps were run through the API, not clicked.

Smaller things seen, not changed:

- Creating a branch took about 7 seconds to answer and 16 to 20 before the screen caught up, measured from this PC against staging.
- The Bin heads an archived branch's date "Deleted".
- Already there before this work: the invite sign-up page says "Create your workspace" and asks an invitee for a company; the "Branch access" card text touches the card edge; the sign-in page's left panel is cut off at 1280×900.

## The six audit blockers: fixed

| | Fix |
|---|---|
| B1 | Moving a credit no longer creates a receipt or sends the buyer anything. It reads "Moved credit". |
| B2 | History import records overpayments, and a failed row leaves nothing behind. |
| B3 | Dates are read day-first and only real dates are accepted. A bad one is named by row. |
| B4 | Credit already counted by a plan restructure cannot be applied again. |
| B5 | Kobo show on screens and documents; receipts after a restructure state the whole contract. |
| B6 | Buyer and project details can be edited. |

## Import wizards, driven on staging with office-style files

Found and fixed:

- "n/a" or "-" as an email rejected the row (buyer list), or merged different people into one buyer (history import).
- The history import now recognises "Client Name", "Phone No.", "E-mail", "Total Price" and similar.
- A title row above the headings no longer breaks a file.
- Two people who share an email but have different phones stay two buyers.
- The preview warns when a row will be added to a buyer with a different name.

Left as is:

- Semicolon files with decimal commas ("12000000,00") are refused with a reason, not guessed.
- Installments are now whole naira. Money paid under an old exact split can leave a tiny part-payment (₦2 in the test file) on the next installment. The totals are correct.
- The history import writes row by row. I did not time it; a large file may outlast a request timeout.

## Create branch

**Reused:** `teams` + `team_members` (ownership), `parent_organizations` (group), the existing invitation (hashed token, 7 days), `permissions.js` (no new role or permission), the plan files, the audit log, the Bin.

**Half-way failures:** the branch, its owner membership and its settings are written by one database function under a lock, so all three exist or none. A per-form key makes a double click create one branch. The invitation is sent afterwards; if it fails, the branch stays (it has its owner) and the screen says to invite again.

**Plans** (`src/config/plans.js`): Pilot and Enterprise have no branch limit; Starter and Growth cannot create branches. A person can belong to at most 10 workspaces, archived branches included, so that is the practical ceiling on the pilot.

**Migration 137** adds columns and one function. It does not change the workspace wipe or erasure, so nothing has to run after it.

## Decisions for you to check

- A new branch has no subscription row, so it reads as **Pilot** (everything, no limits) until you set its plan.
- The "Group dashboard" link now shows to every workspace owner; before, you could not reach it without already owning a group.
- A solo owner must first turn their workspace into a team (Settings → Team & reps). The message saying so has no button, and the typed form is lost.
- The group dashboard now names any workspace you own that the totals leave out, with "Add to group". One you removed on purpose is not named there; it is listed under "Not counted above".
- Team-by-default sign-ups are not built. That is a later session.
- Archiving stops the morning job, the outright pay-by tasks, scheduled messages and campaigns. Payments, receipts and the buyer portal keep working. Pending messages send after a restore, however old.
- Copied to a new branch: company name, portal name and colour, logo. Not copied: keys, the two-factor requirement and every other setting.
- Editing a buyer's phone does not reset their WhatsApp consent.
- Receipt documents already created for moved credits are left in place.

## Checks

- `npm test`: all 18 suites pass (logic 1673, database 1905), run after the last change.
- Branch tests run owner → invitation → manager through the real sign-in and routes, with an in-memory database: isolation, double click, plan refusal, downgrade, archive/restore, revoke, expiry, remove and re-add counted once.
- Staging: 137 is in the ledger and the public key cannot call its function. All test accounts and their data were deleted afterwards.
- The service worker cache is now `archta-shell-v48`.

## CLAUDE.md updates owed

Migration 137; the branch routes, archive/remove and `BRANCH_ARCHIVED`; group limits in `plans.js`; Group link visibility; the import, moved-credit, rounding and date rules above; `archta-shell-v48`; and what is still owed from the earlier fixes batch and the cron incident.
