-- ============================================================
-- ONE-OFF, READ-ONLY — step 1 of 3: outright sales that were wrongly marked overdue.
--
-- Run this alone, from this file (do not save it as a snippet). It changes nothing.
-- Needs migrations/118 applied (it is read-only and does not use it, but the application that
-- stops creating these needs it) — but the script itself reads only tables that already exist.
--
-- THE FAULT. An outright sale is one amount owed by a pay-by date. Before the "outright sales
-- correctness" batch the 07:00 / 18:05 job (overdueService.markOverdue) flipped that one schedule
-- row to 'overdue' the evening after its date, and the escalation sweep then walked the
-- reservation up the escalation ladder (reminder -> formal notice -> final notice -> legal).
-- The code no longer does either. This pair of scripts repairs what it already did.
--
-- WHAT STEP 2 WOULD CHANGE (and nothing else):
--   * re_installment_schedule.status 'overdue' -> 'pending', on the schedule row of an OUTRIGHT
--     reservation only. The amount, the due date and every payment are untouched.
--   * re_reservations.escalation_stage / escalated_at -> 'none' / null, on an OUTRIGHT
--     reservation only, and only when it has no live legal case (a legal case is a person's
--     decision; those reservations are listed in section 5 and left exactly as they are).
--   * One re_audit_log row per row changed, holding the PREVIOUS value, so nothing is lost.
-- It deletes nothing, and does not touch an off-plan or rental reservation.
--
-- WHAT IT DOES NOT DO. A buyer's stored credit score and a stored Payment Stress snapshot were
-- computed while the row read overdue; they are recomputed by the product on the next payment, or
-- by `npm run backfill:credit-scores` and `npm run regenerate:payment-stress`. Messages already
-- sent to a buyer cannot be unsent.
--
-- READ THESE SECTIONS (ord 1 -> 6):
--   1  TOKEN       copy `detail` into step 2 (and 3). Step 2 refuses to run without it and refuses
--                  again if the set of rows changed after this ran.
--   2  OUTCOME     how many schedule rows and reservations step 2 would change, and the amount.
--   3  WORKSPACE   the same, per workspace.
--   4  PART PAID   rows that carry a live payment (a part payment) — they become 'pending' too:
--                  an outright sale with a balance is "Part paid" or "Awaiting payment", never overdue.
--   5  LEGAL       outright reservations with a live legal case: left alone, listed for a person.
--   6  END         confirms the lists above were complete.
-- Soft-deleted rows are included (a restored reservation must not come back wrongly overdue).
-- ============================================================

with rows_to_fix as (
  select s.id as schedule_id, s.organization_id, s.amount_due, s.due_date, r.id as reservation_id,
         exists (select 1 from public.re_payments p where p.schedule_id = s.id and p.voided_at is null) as has_payment
    from public.re_installment_schedule s
    join public.re_installment_plans pl on pl.id = s.plan_id
    join public.re_reservations r on r.id = pl.reservation_id
   where r.property_type = 'outright' and s.status = 'overdue'
),
stage_to_fix as (
  select r.id as reservation_id, r.organization_id, r.escalation_stage,
         exists (select 1 from public.re_legal_cases l where l.reservation_id = r.id and l.deleted_at is null) as has_legal_case
    from public.re_reservations r
   where r.property_type = 'outright' and (r.escalation_stage is distinct from 'none' or r.escalated_at is not null)
),
tok as (
  select left(md5(
           coalesce((select string_agg(schedule_id::text, ',' order by schedule_id) from rows_to_fix), '') || '|' ||
           coalesce((select string_agg(reservation_id::text || ':' || escalation_stage, ',' order by reservation_id) from stage_to_fix where not has_legal_case), '')
         ), 12) as token
),
sections as (
  select 1 as ord, 'TOKEN' as section, 'paste this into step 2 and step 3' as item,
         ((select count(*) from rows_to_fix) + (select count(*) from stage_to_fix where not has_legal_case))::bigint as n,
         (select token from tok) as detail
  union all
  select 2, 'OUTCOME', 'schedule rows overdue -> pending (outright only)', (select count(*) from rows_to_fix),
         'total ' || coalesce((select sum(amount_due) from rows_to_fix), 0)::text
  union all
  select 2, 'OUTCOME', 'reservations escalation reset to none (outright, no legal case)', (select count(*) from stage_to_fix where not has_legal_case), null
  union all
  select 3, 'WORKSPACE', left(w.organization_id::text, 8), count(*)::bigint,
         'overdue rows ' || count(*) filter (where kind = 'row') || ', escalated reservations ' || count(*) filter (where kind = 'stage')
    from (
      select organization_id, 'row' as kind from rows_to_fix
      union all select organization_id, 'stage' from stage_to_fix where not has_legal_case
    ) w group by w.organization_id
  union all
  select 4, 'PART PAID', left(schedule_id::text, 8), 1::bigint, 'reservation ' || left(reservation_id::text, 8) || ', due ' || due_date::text || ', amount ' || amount_due::text
    from rows_to_fix where has_payment
  union all
  select 5, 'LEGAL', left(reservation_id::text, 8), 1::bigint, 'stage ' || escalation_stage || ' — has a live legal case, left alone'
    from stage_to_fix where has_legal_case
  union all
  select 6, 'END', 'lists above are complete', 0::bigint, null
)
select ord, section, item, n, detail from sections order by ord, item;
