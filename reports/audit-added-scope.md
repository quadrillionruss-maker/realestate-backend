# Added to the audit: the whole multi-branch system

Added by the owner on 2026-12-27, who calls the gap serious. It belongs in the phase 10 pilot-readiness
audit (and phase 9's how-to), report only. The owner also approved a real two-branch test on staging to
run right after phase 6.

## Seen so far (from reading the code; not yet tried in a running app)
1. No screen or route creates a new branch. "Add branch" only attaches a workspace you already own, and
   the app refuses a second workspace for someone who has one. Apparent workaround: another account
   creates it and transfers ownership.
2. The Group section of the sidebar appears only to someone who already owns a group or has branch access,
   so "Create a group" is reachable only by typing #/group.
3. No route found that deletes a group.

## To test
- Create a group and two branches the way an owner would; note every step that needs a workaround.
- Buyers, units, plans and payments in each branch.
- Group dashboard: totals and per-branch rows against what was entered.
- Add, remove and re-add a branch; what stays with the branch.
- Branch manager in each branch; toggles; what each role sees.
- Branch access links: grant, open, withdraw, revoke.
- Tenant isolation both ways: lists, search, direct ids, documents, exports, reports.
- Plans: pilot, a plan without the group features, enterprise.
- Whether it can work on production (migrations and plan).
- (the two-branch test and audit should recommend the fix for gap 1: a 'Create branch' button on the Group dashboard that creates a workspace owned by the group owner, already in the group. Not built; needs the owner's go-ahead.)

## Also for the audit: can a person reach every feature by clicking?
Raised by the owner: a feature that exists in the server but cannot be found in the app is an audit
finding, and earlier checks did not report this one. Their browser walks and test harness created the
group by calling the server directly, so the menu and the first-time screens were never exercised.

For every feature, start as a brand-new owner with no data and reach it using only the menu and buttons:
- every screen has a way in from the menu or a button, including before any record of that kind exists;
- every server action that a person should be able to start has a button for it (and can be undone or
  removed where they would expect to);
- no step needs a typed address, a second account used as a workaround, the admin console or a script.
In the browser passes, set things up through the screens, not through the API.
