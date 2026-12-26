-- Read-only. Changes nothing. Run it in the Supabase SQL editor and keep the result.
--
-- Audit C1-M7 (Phase 2 item 9): until this change, money moved from an overpaid
-- payment onto another installment (a reallocation row, reallocated_from_payment_id
-- set) never earned the sales rep commission. The ruling is that it does, from now
-- on. This lists the PAST reallocation rows that have no commission, per workspace,
-- with what the commission would have been at today's rate — so a person can decide
-- whether to pay any of it. Nothing here accrues or changes a row.
--
-- The base is what the row applied (amount less any credit it left over in turn),
-- the same base commissionService.accrueForPayment now uses. The rate is the one
-- the reservation recorded at sale time (migrations/020), else the rep's current
-- rate — the same precedence the code uses. A rep removed since, or a rate of 0,
-- shows as no commission due.
--
-- Columns, one row per workspace: reallocation rows with no commission, their base
-- in naira, the estimated commission in naira, and the earliest and latest of them.
with rows_without as (
  select p.organization_id,
         p.id,
         p.created_at,
         greatest(0, coalesce(p.amount, 0) - coalesce(p.overpayment, 0)) as base,
         coalesce(r.commission_rate, sr.commission_rate, 0) as rate
    from re_payments p
    join re_installment_schedule s on s.id = p.schedule_id
    join re_installment_plans pl on pl.id = s.plan_id
    join re_reservations r on r.id = pl.reservation_id
    left join re_sales_reps sr on sr.id = r.sales_rep_id
   where p.reallocated_from_payment_id is not null
     and p.deleted_at is null
     and p.voided_at is null
     and r.sales_rep_id is not null
     and not exists (select 1 from re_commissions c where c.payment_id = p.id)
)
select organization_id                                   as workspace,
       count(*)                                          as reallocations_without_commission,
       round(sum(base), 2)                               as base_naira,
       round(sum(round(base * rate / 100, 2)), 2)        as estimated_commission_naira,
       count(*) filter (where rate = 0)                  as of_which_rate_zero,
       min(created_at)                                   as earliest,
       max(created_at)                                   as latest
  from rows_without
 group by organization_id
 order by estimated_commission_naira desc;
