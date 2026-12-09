-- ============================================================
-- Buyer portal — a buyer asks to change their own phone or email.
--
-- Anyone holding a portal link could otherwise redirect a buyer's receipts and
-- reminders by editing the contact details, and a notice to the OLD address
-- would not help while mail delivery is limited (CLAUDE.md, "Sign-up and
-- sign-in"). So a change is a REQUEST: the buyer proposes, the owner or a
-- sales director approves in the existing approval queue
-- (re_approval_requests, migrations/092 and 100), and nothing on the buyer's
-- record changes until then.
--
--   1. The queue learns 'contact_change'.
--   2. `payload` holds the PROPOSED value(s) while the request is pending —
--      {"email": "...", "phone": "..."}, either or both. It never holds the
--      current value (the approver reads that off the buyer's own record), so a
--      request is only ever a statement of what the buyer wants. It is cleared
--      to {"fields": ["email"]} the moment the request is decided (approved
--      values live on re_customers; rejected values are not kept), and again
--      when a buyer's erasure is carried out. Nothing else reads it.
--
-- One pending request per buyer needs no new index: the existing
-- idx_re_approval_requests_entity_pending (organization_id, entity_type,
-- entity_id) where status = 'pending' (092) already enforces it, because a
-- contact change uses its own entity_type ('contact_change'), distinct from the
-- 're_customers' an erasure request uses — so one never blocks the other.
--
-- No new table, so admin_wipe_organization (100) and its coverage test are
-- unaffected: the rows live in a table the wipe already clears.
--
-- Safe to re-run.
-- ============================================================

alter table re_approval_requests drop constraint if exists re_approval_requests_request_type_check;
alter table re_approval_requests add constraint re_approval_requests_request_type_check
  check (request_type in (
    'payment_plan_modification', 'restructure', 'hardship', 'financing',
    'joint_sale', 'bulk_waive', 'undo_action', 'erasure', 'contact_change'
  ));

alter table re_approval_requests add column if not exists payload jsonb;

-- Self-registers in the migrations ledger (migrations/082) so the Health
-- tab's "applied" status is a straight lookup, not a hand-maintained map.
insert into schema_migrations (filename) values ('103_portal_contact_change.sql')
  on conflict (filename) do nothing;
