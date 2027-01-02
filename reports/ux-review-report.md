# UX plan and item 11 review: what was fixed

28 December 2026. Source: `ARCHTA_Product_Experience_UX_Improvement_Plan.docx` and the item 11 review.
Nothing is committed, pushed or deployed. No migration is needed. Production was not touched.

The work is in `.claude/worktrees/ux` (branch `ux-fixes`), on top of item 11's uncommitted changes.

## Checked how

- Offline suite: all 18 suites pass.
- Browser, against staging, at 1280px and 390px: 155 checks pass, including no sideways scroll, no
  page errors, no failed API calls and no button or badge cut off.
- Payment flow test (`npm run e2e`): all 10 steps pass. It ran from a temporary copy that reads the
  main folder's `.env.staging`; the copy was deleted.
- Staging accounts and data created by these runs were removed.
- Not checked: tablet width, keyboard and screen-reader use, and the other e2e scripts.

## Item 11 review findings

| Finding | Result |
|---|---|
| An invited person removed from a team lands in their own workspace without approval | Fixed. Their account goes back to "waiting for approval" and you are notified. |
| People table buttons cut off on a phone | Fixed. |
| `append-only-verify.js` fails on a team workspace | Fixed in code. The script was not run. |
| A new team uses one of the 10 workspaces | Left as is, as the review suggested. |

Yours to do after deploy: approve a throwaway sign-up on production, create a group, and confirm the
head office appears in the group totals. Also confirm migration 137 is applied on production.

## The UX plan, section by section

"Already there" means I found it in the product and changed nothing.

| Section | Fixed now | Already there, or left alone |
|---|---|---|
| Command Center | Set-up checklist folds and stays folded | Task and brief panels already folded. Visual hierarchy not redesigned |
| At Risk | Total still owed, next due, last payment, last contact; four sort orders | Actions already on each row |
| Tasks | "System" / "Manual" origin, overdue and due-today tags, buyer link, assignee name | No priority field: urgency comes from the due date (a field needs a database change) |
| Approvals | Buyer or unit, who asked, effect of approve and reject, better empty state | Decisions already recorded |
| Log Book | Search, date filters, example empty state, note saying where the audit trail is | **Plan's premise is off:** the Log Book holds notes your team writes. The audit trail is Settings, Activity log. Entries cannot link to a buyer or payment (database change) |
| Projects | Total units, collected of contracted, overdue | Responsive columns |
| Units | Status filters with counts, sortable columns, holder's name | Double allocation is already refused by the database. No new bulk actions |
| Buyers | Sort by newest, oldest or name; portal-link confirmation names the buyers | Search, delete and erasure safeguards, buyer panel links |
| Inquiries | Long explanation folded, search, sort, button in empty state | No "last contact" column |
| Sales Velocity | Jump bar, foldable sections | Insufficient data already shown as "—"; AI wording already labelled. No new charts |
| Reservations | Row actions in one menu, sortable, no awkward wrapping | Legal status already distinct. Filters do not stick while scrolling |
| Payments | Oldest unpaid due column, sorting, paid installments folded, totals pinned, how each payment arrived | Full-width panel on phone, voids kept visible, summary cards |
| Escrow | Labelled custodian filter; cards on phone | Disclaimer, statuses, release history |
| Commissions | Nothing | Summary cards, views and settings link exist |
| Documents | Note that a document is not proof of title; sortable | Versions, statuses, private short-lived links |
| Campaigns | Review screen with message and recipients before sending; per-recipient results; cards on phone | Opt-out and channel rules already enforced on the server |
| Reports | Grouped with an index; "AI sales forecast" renamed "Completion outlook" | Forecast of cash already lives only in Intelligence. Custom report builder unchanged |
| Intelligence | Overdue buyers sortable; reliability tile says it is not a guarantee; method version shown | Three separate figures, assumptions, exclusions |
| Settings | Jump bar | **Not regrouped** into the plan's new areas; that is a redesign for you to decide |
| Sidebar (4.1) | Collapses on desktop, remembered; stray close button on desktop removed | Phone drawer already worked |
| Design and states (4.2, 4.3) | Consistent table sorting; chat button no longer covers content on desktop | On a phone it can still sit over a row mid-scroll; scrolling clears it. Empty, loading and retry states exist |
| Money consistency (5) | Nothing new | Fixed on 25 December (`metric-fix-report.md`) |

## Found during the browser check and fixed

- The pinned payment totals took about half a phone screen. They now sit side by side.
- Campaign and Escrow buttons and badges were cut off on a phone.

## Behaviour changes to know about

- An invited account with no team and no branch access now needs approval (the review finding above).
- List endpoints return a few extra fields (at-risk, tasks, approvals, projects, units), and the buyer
  list accepts `sort`. Money and holder names follow the existing role rules.
- Payment history shows "Paystack link" or the method "entered by staff". It does not mark which
  payments a bank reconciliation has confirmed, which the plan also asked for.
- New file `frontend/tablesort.js`; app cache is now `archta-shell-v50`, so item 12 should use v51.

## Committing

Commit item 11 first, then the UX changes as their own commit. `CLAUDE.md` has no update for the UX work.
