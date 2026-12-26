-- Read-only check that migrations/129_erasure_completeness.sql took effect. One row
-- per check; every "ok" must be true. Changes nothing.
with
  scrub as (
    select p.prosrc from pg_proc p where p.oid = to_regprocedure('public.re_buyer_scrub(uuid, uuid)')
  ),
  prefixes as (
    select p.prosecdef from pg_proc p where p.oid = to_regprocedure('public.re_buyer_storage_prefixes(uuid, uuid)')
  ),
  erased as (
    select id, full_name from re_customers where erasure_partial_at is not null or anonymised_at is not null
  ),
  checks(n, what, ok) as (
    select 1, 're_buyer_scrub reaches the project timeline (re_project_events)',
      coalesce((select prosrc like '%update re_project_events e%' from scrub), false)
    union all
    select 2, 're_buyer_scrub replaces closure reasons, received-date reasons and discount reasons',
      coalesce((select prosrc like '%update re_reservation_closures set reason = rr%'
                   and prosrc like '%update re_payments set received_reason = rr%'
                   and prosrc like '%update re_outright_discounts set reason_text = rr%' from scrub), false)
    union all
    select 3, 're_buyer_scrub still covers what 100 covered (messages, notifications, audit log)',
      coalesce((select prosrc like '%update re_messages set message = ph%'
                   and prosrc like '%update re_notifications%'
                   and prosrc like '%update re_audit_log%' from scrub), false)
    union all
    select 4, 'nobody can call re_buyer_scrub over the API (service_role, anon, authenticated)',
      not has_function_privilege('service_role', 'public.re_buyer_scrub(uuid, uuid)', 'EXECUTE')
      and not has_function_privilege('anon', 'public.re_buyer_scrub(uuid, uuid)', 'EXECUTE')
      and not has_function_privilege('authenticated', 'public.re_buyer_scrub(uuid, uuid)', 'EXECUTE')
    union all
    select 5, 're_buyer_storage_prefixes exists and runs as its owner (security definer)',
      coalesce((select prosecdef from prefixes), false)
    union all
    select 6, 'service_role can execute re_buyer_storage_prefixes; anon and authenticated cannot',
      has_function_privilege('service_role', 'public.re_buyer_storage_prefixes(uuid, uuid)', 'EXECUTE')
      and not has_function_privilege('anon', 'public.re_buyer_storage_prefixes(uuid, uuid)', 'EXECUTE')
      and not has_function_privilege('authenticated', 'public.re_buyer_storage_prefixes(uuid, uuid)', 'EXECUTE')
    union all
    select 7, 'no timeline event about an erased buyer still carries a name',
      not exists (
        select 1 from re_project_events e join erased c on c.id::text = e.event_data->>'customer_id'
         where coalesce(e.event_data->>'customer_name', '') not in ('', 'buyer #' || left(c.id::text, 8)))
    union all
    select 8, 'no timeline event about a buyer no longer on record still carries a name',
      not exists (
        select 1 from re_project_events e
         where coalesce(e.event_data->>'customer_name', '') <> ''
           and coalesce(e.event_data->>'customer_id', '') <> ''
           and e.event_data->>'customer_name' <> 'buyer #' || left(e.event_data->>'customer_id', 8)
           and not exists (select 1 from re_customers rc where rc.id::text = e.event_data->>'customer_id'))
    union all
    select 9, 'no closure, received-date or discount reason of an erased buyer keeps its text',
      not exists (
        select 1 from re_reservation_closures x join re_reservations r on r.id = x.reservation_id
         where r.customer_id in (select id from erased) and x.reason <> 'Removed at the buyer''s request.')
      and not exists (
        select 1 from re_payments p
          join re_installment_schedule s on s.id = p.schedule_id
          join re_installment_plans pl on pl.id = s.plan_id
          join re_reservations r on r.id = pl.reservation_id
         where r.customer_id in (select id from erased)
           and p.received_reason is not null and p.received_reason <> 'Removed at the buyer''s request.')
      and not exists (
        select 1 from re_outright_discounts x join re_reservations r on r.id = x.reservation_id
         where r.customer_id in (select id from erased)
           and x.reason_text is not null and x.reason_text <> 'Removed at the buyer''s request.')
    union all
    select 10, 'the erasure entry points still answer to service_role only',
      (select bool_and(has_function_privilege('service_role', f, 'EXECUTE')
                       and not has_function_privilege('anon', f, 'EXECUTE')
                       and not has_function_privilege('authenticated', f, 'EXECUTE'))
         from unnest(array['public.re_buyer_scrub_preview(uuid, uuid)', 'public.re_erase_buyer_partial(uuid, uuid, date)',
                           'public.re_anonymise_buyer(uuid, uuid)', 'public.re_hard_delete_buyer(uuid, uuid)']) f)
    union all
    select 11, 'registered in the migrations ledger',
      exists (select 1 from schema_migrations where filename = '129_erasure_completeness.sql')
  )
select n, what, ok from checks order by n;
