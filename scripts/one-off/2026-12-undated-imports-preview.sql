-- READ-ONLY. How many imported payments may be dated by their installment's due date
-- (the old import wrote the due date as the payment date). Changes nothing.
--
-- A match is only a candidate: a buyer may really have paid on the due date. Nothing is
-- rewritten automatically. Rows that are dated in the future are certainly guesses.
--
-- Needs migrations/113 (re_reservations.created_via). 'unknown' is included because a
-- reservation made before 113 may be an import the backfill could not tell apart.
select
  r.organization_id,
  r.created_via,
  count(*)                                                                   as payments_dated_on_due_date,
  sum(p.amount)                                                              as naira,
  count(*) filter (where (p.paid_at at time zone 'Africa/Lagos')::date
                         > (now() at time zone 'Africa/Lagos')::date)        as dated_in_the_future
from re_payments p
join re_installment_schedule s on s.id = p.schedule_id
join re_installment_plans pl   on pl.id = s.plan_id
join re_reservations r         on r.id = pl.reservation_id
where r.created_via in ('import', 'unknown')
  and p.voided_at is null
  and p.deleted_at is null
  and (p.paid_at at time zone 'Africa/Lagos')::date = s.due_date
group by r.organization_id, r.created_via
order by payments_dated_on_due_date desc;
