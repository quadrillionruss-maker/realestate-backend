-- ============================================================
-- ONE-OFF — step 2 of 3: put wrongly-overdue OUTRIGHT sales right.
--
-- Run step 1 first, read it, paste its TOKEN below, then run this file on its own (not as a
-- saved snippet). One transaction: any failed check undoes everything and changes nothing.
--
-- WHAT IT CHANGES — outright reservations only, nothing else, on no other table except the audit log:
--   re_installment_schedule.status      'overdue' -> 'pending'
--   re_reservations.escalation_stage    -> 'none', escalated_at -> null (not when a live legal case exists)
--   re_audit_log                        one row per change, holding the previous value (history is kept)
-- Amounts, due dates, payments, receipts, documents, messages and every off-plan or rental row are
-- left exactly as they were; checked by fingerprints before and after.
--
-- HOW IT STAYS INSIDE THE RULES
--   * Tenant isolation: updated once per workspace, each statement filtered on that workspace's own
--     organization_id; no row is compared with or moved to another workspace.
--   * Append-only tables: only INSERTs into re_audit_log (never an update or a delete of any row there).
--   * Nothing is sent: no message, receipt or notification is written.
--
-- IT REFUSES TO RUN
--   * until the token has been pasted from step 1;
--   * if the set of rows to correct changed since step 1 (token mismatch) — run step 1 again.
-- Idempotent: after a successful run the set is empty; a second run says so and changes 0 rows.
-- ============================================================

do $apply$
declare
  v_token constant text := 'PASTE-THE-TOKEN-FROM-STEP-1-HERE';

  v_now_token text;
  v_org uuid;
  v_rows bigint;
  v_stages bigint;
  v_rows_total bigint := 0;
  v_stages_total bigint := 0;
  v_workspaces bigint := 0;
  v_sched_before bigint;
  v_sched_after bigint;
  v_amount_before text;
  v_amount_after text;
  v_other_before text;
  v_other_after text;
  v_left bigint;
begin
  if v_token = 'PASTE-THE-TOKEN-FROM-STEP-1-HERE' or v_token is null or btrim(v_token) = '' then
    raise exception 'STOP: step 1 has not been run. Run 2026-12-outright-overdue-1-preview.sql, read it, paste its TOKEN into this file, then run this. Nothing was changed.';
  end if;

  create temporary table _fix_rows on commit drop as
    select s.id as schedule_id, s.organization_id, s.amount_due, s.due_date, r.id as reservation_id
      from public.re_installment_schedule s
      join public.re_installment_plans pl on pl.id = s.plan_id
      join public.re_reservations r on r.id = pl.reservation_id
     where r.property_type = 'outright' and s.status = 'overdue';

  create temporary table _fix_stage on commit drop as
    select r.id as reservation_id, r.organization_id, r.escalation_stage, r.escalated_at
      from public.re_reservations r
     where r.property_type = 'outright' and (r.escalation_stage is distinct from 'none' or r.escalated_at is not null)
       and not exists (select 1 from public.re_legal_cases l where l.reservation_id = r.id and l.deleted_at is null);

  select left(md5(
           coalesce((select string_agg(schedule_id::text, ',' order by schedule_id) from _fix_rows), '') || '|' ||
           coalesce((select string_agg(reservation_id::text || ':' || escalation_stage, ',' order by reservation_id) from _fix_stage), '')
         ), 12) into v_now_token;

  if v_now_token is distinct from v_token then
    raise exception 'STOP: the rows to correct changed since step 1 (token % is now %). Run step 1 again and paste the new token. Nothing was changed.', v_token, v_now_token;
  end if;

  -- Fingerprints of everything that must NOT change.
  select count(*), left(md5(coalesce(string_agg(id::text || ':' || amount_due::text || ':' || due_date::text, ',' order by id), '')), 12)
    into v_sched_before, v_amount_before from public.re_installment_schedule;
  select left(md5(coalesce(string_agg(r.id::text || ':' || r.organization_id::text || ':' || r.property_type || ':' || r.status, ',' order by r.id), '')), 12)
    into v_other_before from public.re_reservations r;

  for v_org in select distinct organization_id from (select organization_id from _fix_rows union select organization_id from _fix_stage) o loop
    v_workspaces := v_workspaces + 1;

    -- The history first: the previous value of everything this run is about to change.
    insert into public.re_audit_log (organization_id, actor_kind, action, entity_type, entity_id, summary, metadata)
      select f.organization_id, 'system', 'outright.overdue_corrected', 're_installment_schedule', f.schedule_id,
             'Outright sale restored from overdue to pending — an outright sale is one amount owed by its pay-by date, never an overdue installment',
             jsonb_build_object('previous_status', 'overdue', 'new_status', 'pending', 'reservation_id', f.reservation_id,
                                'due_date', f.due_date, 'amount_due', f.amount_due, 'source', 'one-off 2026-12-outright-overdue')
        from _fix_rows f where f.organization_id = v_org;
    insert into public.re_audit_log (organization_id, actor_kind, action, entity_type, entity_id, summary, metadata)
      select f.organization_id, 'system', 'outright.escalation_cleared', 're_reservations', f.reservation_id,
             'Escalation on an outright sale cleared — an outright sale is never escalated as overdue',
             jsonb_build_object('previous_stage', f.escalation_stage, 'previous_escalated_at', f.escalated_at, 'new_stage', 'none', 'source', 'one-off 2026-12-outright-overdue')
        from _fix_stage f where f.organization_id = v_org;

    update public.re_installment_schedule s set status = 'pending'
      from _fix_rows f
     where f.organization_id = v_org and s.id = f.schedule_id and s.organization_id = v_org and s.status = 'overdue';
    get diagnostics v_rows = row_count;

    update public.re_reservations r set escalation_stage = 'none', escalated_at = null
      from _fix_stage f
     where f.organization_id = v_org and r.id = f.reservation_id and r.organization_id = v_org and r.property_type = 'outright';
    get diagnostics v_stages = row_count;

    v_rows_total := v_rows_total + v_rows;
    v_stages_total := v_stages_total + v_stages;
  end loop;

  -- Proof that nothing else moved.
  select count(*), left(md5(coalesce(string_agg(id::text || ':' || amount_due::text || ':' || due_date::text, ',' order by id), '')), 12)
    into v_sched_after, v_amount_after from public.re_installment_schedule;
  select left(md5(coalesce(string_agg(r.id::text || ':' || r.organization_id::text || ':' || r.property_type || ':' || r.status, ',' order by r.id), '')), 12)
    into v_other_after from public.re_reservations r;
  if v_sched_before <> v_sched_after or v_amount_before <> v_amount_after then
    raise exception 'STOP: a schedule row count, amount or due date changed. Everything is undone.';
  end if;
  if v_other_before <> v_other_after then
    raise exception 'STOP: a reservation id, workspace, type or status changed. Everything is undone.';
  end if;
  select count(*) into v_left
    from public.re_installment_schedule s join public.re_installment_plans pl on pl.id = s.plan_id
    join public.re_reservations r on r.id = pl.reservation_id
   where r.property_type = 'outright' and s.status = 'overdue';
  if v_left <> 0 then
    raise exception 'STOP: % outright schedule row(s) are still overdue. Everything is undone.', v_left;
  end if;

  if v_rows_total = 0 and v_stages_total = 0 then
    raise notice 'Nothing to correct — already done. 0 rows changed.';
  else
    raise notice 'Corrected % schedule row(s) and % reservation escalation(s) across % workspace(s). History kept in re_audit_log.', v_rows_total, v_stages_total, v_workspaces;
  end if;
end
$apply$;
