-- Read-only. Changes nothing. Run it in the Supabase SQL editor and keep the result.
--
-- Lists live payments whose recorded overpayment is more than the payment itself
-- could have added — the formula migrations/128 corrects (prior + amount - due
-- counted an installment's earlier excess again). Nothing here corrects a row:
-- an inflated overpayment may already have been reallocated onto another
-- installment, and what to do about that is a person's decision.
--
-- "prior" is every live, unvoided payment on the same installment recorded
-- before this one (created_at, then id). A payment voided AFTER this one was
-- recorded counted at the time and does not here, so treat a row as a lead to
-- check, not a verdict.
--
-- Columns: workspace, payment, installment, when recorded, amount, overpayment
-- recorded, what the rule allows, the difference, and whether any of its credit
-- has already been moved onto another installment.
with pay as (
  select p.id, p.organization_id, p.schedule_id, p.created_at, p.amount, p.overpayment,
         s.amount_due,
         coalesce(sum(p.amount) over (
           partition by p.schedule_id order by p.created_at, p.id
           rows between unbounded preceding and 1 preceding), 0) as prior
    from re_payments p
    join re_installment_schedule s on s.id = p.schedule_id
   where p.deleted_at is null
     and p.voided_at is null
),
judged as (
  select pay.*,
         round(amount - greatest(0, least(amount, amount_due - prior)), 2) as overpayment_by_rule
    from pay
)
select organization_id,
       id as payment_id,
       schedule_id,
       created_at,
       amount,
       overpayment as overpayment_recorded,
       overpayment_by_rule,
       round(overpayment - overpayment_by_rule, 2) as inflated_by,
       exists (
         select 1 from re_payments r
          where r.reallocated_from_payment_id = judged.id
            and r.deleted_at is null and r.voided_at is null
       ) as credit_already_moved
  from judged
 where overpayment > overpayment_by_rule + 0.004
 order by organization_id, created_at;
