-- Read-only check that migrations/136_function_execute_privileges.sql took effect. One row
-- per check; every "ok" must be true. "detail" names what is wrong. Changes nothing.
with fns as (
  select p.oid, p.oid::regprocedure::text as sig, p.proname
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public'
     and not exists (select 1 from pg_depend d
                      where d.classid = 'pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e')
),
exposed as (
  select fns.sig || ' → ' || r.role as d
    from fns cross join (values ('anon'), ('authenticated'), ('public')) r(role)
   where has_function_privilege(r.role, fns.oid, 'EXECUTE')
),
-- The functions the server calls by name (supabase .rpc()).
rpc(name) as (values
  ('admin_notification_counts_by_channel'), ('admin_tables_exist'), ('admin_total_collections'),
  ('admin_wipe_organization'), ('admin_workspace_counts'), ('distinct_action_outcome_org_ids'),
  ('distinct_reservation_org_ids'), ('increment_feature_event'), ('re_ai_usage_take'),
  ('re_buyer_storage_prefixes'), ('re_change_reservation_status'), ('re_change_subscription'),
  ('re_claim_alert_email'), ('re_convert_solo_to_team'), ('re_decide_signup'), ('re_plan_usage'),
  ('re_plan_write'), ('re_platform_usage'), ('re_prune_payment_stress_snapshots'),
  ('re_prune_velocity_snapshots'), ('re_raise_alert'), ('re_record_manual_payment'),
  ('re_record_paystack_payment'), ('re_record_provider_event'), ('re_reservation_money'),
  ('re_transfer_workspace_owner'), ('re_velocity_org_ids'), ('replace_joint_sale_parties')
),
checks(n, what, ok, detail) as (
  select 1, 'no function in public is executable by anon, authenticated or PUBLIC',
    not exists (select 1 from exposed),
    (select left(string_agg(d, '; ' order by d), 1800) from exposed)
  union all
  select 2, 'service_role can still execute every function the server calls (and that is installed)',
    not exists (select 1 from fns join rpc on rpc.name = fns.proname
                 where not has_function_privilege('service_role', fns.oid, 'EXECUTE')),
    (select string_agg(fns.sig, '; ') from fns join rpc on rpc.name = fns.proname
      where not has_function_privilege('service_role', fns.oid, 'EXECUTE'))
  union all
  select 3, 'the erasure and move internals are still closed to service_role',
    not exists (select 1 from fns where proname in ('re_buyer_scrub', 're_move_workspace', 're_anonymise_inquiries')
                 and has_function_privilege('service_role', fns.oid, 'EXECUTE')),
    null
  union all
  select 4, 'default privileges: a new function here is not executable by PUBLIC, anon or authenticated',
    exists (select 1 from pg_default_acl d
             where d.defaclobjtype = 'f' and d.defaclnamespace = 0 and d.defaclrole = current_user::regrole
               and not exists (select 1 from aclexplode(d.defaclacl) a
                                where a.grantee = 0 or a.grantee::regrole::text in ('anon', 'authenticated')))
    and not exists (select 1 from pg_default_acl d, aclexplode(d.defaclacl) a
             where d.defaclobjtype = 'f' and d.defaclrole = current_user::regrole
               and d.defaclnamespace = 'public'::regnamespace
               and (a.grantee = 0 or a.grantee::regrole::text in ('anon', 'authenticated'))),
    null
  union all
  select 5, 'registered in the migrations ledger',
    exists (select 1 from public.schema_migrations where filename = '136_function_execute_privileges.sql'),
    null
)
select n, what, ok, detail from checks order by n;
