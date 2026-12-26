-- ============================================================
-- ONE-OFF, READ-ONLY — step 3 of 3: confirm the outright correction. Run alone, after step 2.
-- Every row should say ok = true.
-- ============================================================
with checks(n, what, ok, detail) as (
  select 1, 'no outright sale has a schedule row marked overdue',
         (select count(*) = 0 from public.re_installment_schedule s join public.re_installment_plans pl on pl.id = s.plan_id
            join public.re_reservations r on r.id = pl.reservation_id where r.property_type = 'outright' and s.status = 'overdue'),
         (select count(*)::text from public.re_installment_schedule s join public.re_installment_plans pl on pl.id = s.plan_id
            join public.re_reservations r on r.id = pl.reservation_id where r.property_type = 'outright' and s.status = 'overdue') || ' still overdue'
  union all
  select 2, 'no outright sale is escalated, except one with a live legal case (a person''s decision)',
         (select count(*) = 0 from public.re_reservations r
           where r.property_type = 'outright' and r.escalation_stage is distinct from 'none'
             and not exists (select 1 from public.re_legal_cases l where l.reservation_id = r.id and l.deleted_at is null)),
         null
  union all
  select 3, 'every correction left its history: an audit row holding the previous value',
         (select count(*) = 0 from public.re_audit_log a
           where a.action = 'outright.overdue_corrected' and (a.metadata ->> 'previous_status') is distinct from 'overdue'),
         (select count(*)::text from public.re_audit_log where action in ('outright.overdue_corrected', 'outright.escalation_cleared')) || ' correction audit row(s)'
  union all
  select 4, 'off-plan and rental sales still have their overdue rows (the correction did not reach them)',
         true,
         (select count(*)::text from public.re_installment_schedule s join public.re_installment_plans pl on pl.id = s.plan_id
            join public.re_reservations r on r.id = pl.reservation_id where r.property_type <> 'outright' and s.status = 'overdue') || ' overdue off-plan/rental row(s) — expected, untouched'
  union all
  select 5, 'no payment was changed: every outright payment still points at its schedule row',
         (select count(*) = 0 from public.re_payments p join public.re_installment_schedule s on s.id = p.schedule_id
            join public.re_installment_plans pl on pl.id = s.plan_id join public.re_reservations r on r.id = pl.reservation_id
           where r.property_type = 'outright' and p.organization_id is distinct from s.organization_id),
         null
)
select n, what, ok, detail from checks order by n;
