# Commission earners: plan

Plan only. Nothing was built or changed. Everything below comes from reading the code; nothing was run.

## 1. What exists today

- A sale has one rep (`re_reservations.sales_rep_id`) and one rate, copied onto the sale when it is created (`commission_rate`).
- Each payment writes one `re_commissions` row, on the amount applied to the installment (overpayment excluded). The database allows one row per payment.
- A joint sale does not split that row. The whole amount sits under the rep; the co-sellers' shares are worked out when the screen or the agent's statement is drawn. "Mark paid" pays the whole row under the rep's name, and nothing records that a co-seller was paid.

## 2. The model

A sale may have an **earner list**: any number of lines, each one person and a rate.

- A person is a **staff rep** (`re_sales_reps`) or an **outside realtor** (new record, no login).
- Each line's rate is a percentage of money received.
- If a sale has a list, the list is the whole answer to "who earns". If it has none, it behaves exactly as today.
- `sales_rep_id` keeps its other job: who looks after the buyer (own-records access, tasks, alerts). It no longer has to be an earner.

The cases, on a ₦2,000,000 payment:

| Case | Lines | Earned |
|---|---|---|
| Realtor only | realtor 5% | ₦100,000 |
| Splitting one 5% rate | staff 2%, realtor 3% | ₦40,000 + ₦60,000 |
| Separate rates | staff 2%, realtor 5% | ₦40,000 + ₦100,000 |
| Referral levels | seller 5%, referrer 2%, second referrer 1% | ₦100,000 + ₦40,000 + ₦20,000 |

Splitting and separate rates are the same thing to the system: lines with rates. The form shows a running total ("5% of each payment; project default 5%") so a split is easy to check. Referral levels and rising rates are typed by hand, line by line. To raise a rate partway through a sale, edit the line; it applies from the next payment.

## 3. Database change (migration 138)

1. **`re_realtors`** (new): organization, name, phone, email, active, created by/at, `deleted_at`. Name is required; phone and email are optional.
2. **`re_sale_earners`** (new): organization, reservation, `sales_rep_id` or `realtor_id` (exactly one), rate `numeric(9,6)`, position, created by/at, `superseded_at`, `deleted_at`. One live line per person per sale. Live rates on a sale total at most 100 (deferred trigger).
3. **`re_commissions`**: add `realtor_id`; make `sales_rep_id` nullable; require exactly one of the two. Replace "one row per payment" with "one row per payment per person".
4. **`re_projects`**: add `default_commission_rate`, empty by default.
5. **Two functions**: one replaces a sale's list in one transaction (old lines are superseded, never deleted); one writes all of a payment's rows together under a lock, and refuses if the payment already has any row, voided ones included.

The second function matters. "One accrual per payment" is a rule the database enforces today. Without the function, a replayed payment after a list edit could add a row for the new person.

**Also needed:** both new tables in `admin_wipe_organization` (copy the definition in migration 124, the latest I found, and delete rows before reps and realtors); both in `appendOnlyTables.js`; the file in both lists in `schema.test.js`; soft-delete cascade from reservation to earner lines. The solo-to-team move picks up new tables by itself.

**Why not store realtors as reps with no login:** it would be a smaller change, but every rep dropdown, reassignment and ranking reads that table. A departing rep's buyers could be handed to someone who cannot sign in.

### Existing commissions stay as they are

- No existing `re_commissions` row is updated. Each already satisfies the new rules.
- No backfill. A sale with no list runs the current code and the current arithmetic.
- No project has a default rate until someone types one, so new sales also behave as before.

Apply migration 138 before deploying the code.

## 4. Rounding

For each payment, in integer kobo (using BigInt, since six-decimal rates overflow ordinary numbers):

1. Total = base × sum of rates, rounded half up.
2. Give each line its share rounded down.
3. Hand the leftover kobo, one each, to the largest remainders; ties go to list order.

Example: ₦1,000,000.33 at 1.67%, 1.67% and 1.66% gives ₦16,700.01 + ₦16,700.01 + ₦16,600.00 = ₦50,000.02, which is exactly 5%.

Lines therefore always add up to the payment's total, and each is within one kobo of its exact share. Staff type rates with up to two decimals, as now. Six are stored so converted joint sales stay exact.

## 5. Default rates

When a sale is created:

- **Staff rep only, no list:** the sale's rate is the project default; if the project has none, the rep's own rate, as today. This is stored on the sale, so later changes to the project or rep do not touch it.
- **Adding lines:** the first line is pre-filled with that rate. Further lines start **blank**, so adding a person never silently doubles the cost.

Only someone allowed to edit earners may set the project rate, even though the rest of the project form has a wider permission. Documentation never sees rates.

## 6. Events

| Event | Behaviour |
|---|---|
| **Void** | Voids every row on that payment. |
| **Void, already paid** | The row is voided, as today. Warn "₦X already paid to Y; recover it outside Archta" and file a task. |
| **Undo a payment** | Same as void. |
| **Undo a void** | Restores every row to the status it had, including `paid`. |
| **Refund or dispute (Paystack)** | No automatic change, as today. Staff void the payment. |
| **Partial refund** | Void, then record the kept amount. The new rows use the list as it is **now**. |
| **Cancellation** | Earned commission stays. If money is returned, void the payment. |
| **Restructure, rental renewal** | Same sale, same list. |
| **Moved credit** | Earns when applied, as today, using the list at that time. |
| **Edit earners mid-sale** | Applies to payments recorded from then on, including backdated ones entered later. Past rows never move. The form says how many payments are already recorded. |
| **Change rep / bulk reassign / team removal** | No list: as today. With a list: the departing rep's line moves to the new rep (rates added together if they are already on it). With no replacement, the line is removed. Other lines are untouched. |
| **Deactivated rep or realtor** | Keeps earning on sales already listing them; cannot be added to new ones. |

**Two things that break if missed:**

- `POST /payments/:id/void` looks up the payment's commission expecting at most one row (`.maybeSingle()`, `routes/payments.js`). With two rows, **the void itself fails**.
- Undo data stores a single `commission_id` (`paymentEvents.js`, the void route, `undoService.js`). It must store a list with statuses, and still read old single-id entries.

Before Paystack goes live, the planned "a refund reopens the installment" work also has to decide what a partial refund does to commission.

## 7. Replacing joint sales

The earner list takes over. "Joint sale" becomes "Earners", `POST /reservations/:id/joint-sale` is retired, and per-payment statements go to realtors from their own rows. The old tables stay, read-only.

### Moving existing joint sales

A one-off script in `scripts/one-off/` (preview, apply, verify), not part of the migration, because some sales need a person to decide.

- Each party's new rate = sale rate × their percentage. A 60/40 split of 5% becomes 3% and 2%. Any rounding difference goes to the last line.
- Internal parties map to their rep record (an inactive one is created if missing).
- External agents become realtors, matched by email. Same email with different names is flagged.
- The preview **flags and does not convert**:
  - no rate on the sale (nobody earns today; decide the rate);
  - no rep on the sale (agents get nothing today; converting would start paying them);
  - the sale's rep is not one of the parties (converting would stop their earnings);
  - the same person twice.
- Cancelled sales are skipped.

**Past payments are not re-split.** Their rows stay under the original rep. The preview lists what each co-seller is still owed on unpaid rows, to settle by hand. The "Joint sale commissions" card stays for those old rows only. It must be limited to rows older than the sale's list, or new money would appear twice.

## 8. Everything that assumes one earner

| Where | Change |
|---|---|
| New reservation form | Earners section; today it is one rep dropdown plus a hint. |
| Reservations list, buyer drawer | "Joint sale" badge and button become "Earners"; drawer shows the lines. `re_joint_sales(id)` embeds in `reservations.js`, `customers.js`. |
| Change rep, reassign, team removal screens | Say what happens to list lines (section 6). |
| Commissions → By rep | Becomes "By earner", with realtors. As written, all realtor rows would merge into one "Unassigned" line. |
| Commissions → Entries | Name column must handle realtors; add a filter by person. |
| Approve / Mark paid | Pay by person (rep or realtor), in one server request. |
| Commissions → Performance; Reports leaderboard | Staff only, as now. Commission figure = their own lines. Say that totals exclude realtors. Deals and collections still count for the rep who looks after the sale. |
| Intelligence assistant | Reads the leaderboard, so it would not know about realtors. Give it a payee total, or have it say staff only. |
| Payment events | Accrual must check the list before the "no rep" exit; push and result text handle several rows. |
| Payments screen | The result note expects text starting "accrued"; void dialog says "any commission". |
| Joint-sale statement PDF and email | Realtor statement, from their own row, when they have an email. |
| Settings → Team | Rep rates unchanged. New realtor list (add, edit, deactivate). |
| Settings default rate, project form | Add the project rate; explain which wins. |
| Custom report CSV | "Sales rep name" unchanged; add "Commission earners". |
| Realtor statement download (new) | CSV per realtor. They have no login, and email cannot be relied on: the platform's email account currently delivers only to its owner, unless the workspace has set its own. |
| Workspace backup | Add `re_realtors` and `re_sale_earners`; `commissions.csv` gains `realtor_id`. |
| System log | Record every list change (before and after); hide rates and amounts from Documentation. |
| `controls.js`, `permissions.js` | New action for editing earners; add it to the branch manager "Commissions" switch. |
| `SHELL_CACHE`, `CLAUDE.md` | Bump and update with the build. |

Not affected: buyer portal, receipts, forecast, Sales Velocity, investor report.

**Who sees what:** directors and the owner see and edit lists. A Sales Executive sees their own commission lines, including on sales another rep looks after, and reads the list on their own sales.

## 9. Existing problems this would make worse

Fix these in the same build. Several rows per payment reaches the limits sooner.

1. **Totals can be cut short.** The commission summary, performance, leaderboard and joint-sale queries read in one request. A default Supabase project returns at most 1,000 rows and says nothing. Use `utils/paging.js`.
2. **"Mark paid" can pay only part.** The screen collects ids from a list capped at the 200 newest rows.
3. **A voided commission can be revived.** `PATCH /commissions/status` does not check the current status or whether the payment was voided.
4. **A paid commission can be paid twice.** Undoing a void restores it as `accrued` even if it had been paid.

## 10. Withholding tax later

Do not build it now. It belongs at **payout**, not accrual: `re_commissions.amount` stays the gross figure earned. Later, add a payout record (person, gross, tax rate, tax, net, reference, date) that the paid rows point to, and a tax ID and person/company type on reps and realtors. Confirm the rates and rules with an accountant then. Commission is calculated on the whole amount received, including any tax built into the price.

## 11. Left out of version 1

- Referral codes, automatic levels or tiers, realtor portal or login
- Withholding tax, payout records, bank details, moving money
- Flat-amount commission
- Re-splitting past payments, or applying a new list backwards
- A ledger for recovering overpaid commission
- Merging duplicate realtors (warn on a matching phone or email instead)
- Realtor data erasure. Realtors' details are personal data, and the privacy notice does not mention them; whoever owns that wording should look.
- Free-text notes on earner lines

## 12. Build order

1. Migration, accrual, void and undo, and the fixes in section 9, with tests for rounding, replay and several rows per payment.
2. Realtor list, earner editing, commission screens, exports.
3. Joint sale conversion: preview on staging, then your review of the flagged sales.

All testing on staging.

## 13. Decisions for you

| # | Question | Recommendation |
|---|---|---|
| 1 | Project rate or the rep's own rate, when both exist? | Project rate. With no project rate, nothing changes. |
| 2 | Pre-fill rates on extra lines? | No. Only the first line. |
| 3 | Who may add earners and change rates? | Owner, sales director, and a branch manager with "Commissions" on. Not Sales Executives. The catch: a realtor must be added before the first payment is recorded, or they earn nothing on it. |
| 4 | Must a staff earner be set up as a sales rep first? | Yes. |
| 5 | Should an edit reach payments already recorded? | No. |
| 6 | Reassigning a rep who is on a list? | Move their line to the new rep. |
| 7 | Voiding a payment whose commission was paid? | Warn and file a task. No recovery ledger. |
| 8 | Cancelled sale with unpaid commission? | Keep it. Voiding the payment is the way to remove it. |
| 9 | Re-split past joint-sale payments? | No. Settle by hand from the preview list. |
| 10 | Credit used up by a restructure earns no commission today, though the money was received. Change that? | Leave it for version 1, but confirm you are content. |
| 11 | A "split one rate" calculator (enter 5% and 60/40)? | No. Type the rates; the running total is enough. |
