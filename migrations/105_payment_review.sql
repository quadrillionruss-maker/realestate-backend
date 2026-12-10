-- ============================================================
-- MARKING A FLAGGED PAYMENT AS REVIEWED
--
-- migrations/104 added re_payments.review_reason: a payment that needs a
-- human's eyes (today, a Paystack charge settled in a currency other than
-- NGN). Until now nothing could say "a human has looked at this", so a flag
-- could only ever stay on the screen.
--
-- This adds the two facts that make "reviewed" a recorded event rather than a
-- cleared flag:
--
--   reviewed_at  when an owner or sales director marked it reviewed
--   reviewed_by  who (users.id; set null if that account is ever removed — the
--                audit entry still names them)
--
-- review_reason is NEVER cleared or edited. The payment stays exactly as it
-- was recorded, the same rule void follows (CLAUDE.md, "Payments"): reviewing
-- is an additional fact on the row, not a correction of it. An unreviewed flag
-- is `review_reason is not null and reviewed_at is null`.
--
-- Nothing here touches amount, overpayment, the schedule or commission:
-- reviewing a payment changes no money figure.
--
-- Until this is applied the application still shows the badge (it reads
-- review_reason from 104) and every page still loads; only the "Mark reviewed"
-- action answers that the migration is pending.
-- ============================================================

alter table re_payments add column if not exists reviewed_at timestamptz;
alter table re_payments add column if not exists reviewed_by uuid references users(id) on delete set null;

-- A payment can only have been reviewed if it was ever flagged, and reviewer
-- and time arrive together. Added idempotently (no "add constraint if not
-- exists" in Postgres).
do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conname = 're_payments_review_consistent' and conrelid = 're_payments'::regclass
  ) then
    alter table re_payments add constraint re_payments_review_consistent
      check (
        (reviewed_at is null and reviewed_by is null)
        or (reviewed_at is not null and review_reason is not null)
      );
  end if;
end $$;

-- What a "needs review" count or list reads: flagged and not yet reviewed.
create index if not exists idx_re_payments_unreviewed
  on re_payments (organization_id)
  where review_reason is not null and reviewed_at is null and deleted_at is null;

insert into schema_migrations (filename) values ('105_payment_review.sql')
  on conflict (filename) do nothing;
