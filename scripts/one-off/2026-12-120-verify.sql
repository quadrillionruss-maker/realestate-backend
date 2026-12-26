-- Read-only check that migrations/120_plans.sql took effect.
-- One row per check; every "ok" must be true. Changes nothing.
-- Expected output: 14 rows, ok = true on every one. (A row with ok = false names what to look at.)
with
  checks(n, what, ok) as (
    select 1, 're_subscriptions has the ten new columns',
      (select count(*) = 10 from information_schema.columns
        where table_schema = 'public' and table_name = 're_subscriptions'
          and column_name in ('billing_period', 'period_amount', 'status', 'renewal_date', 'grace_until',
                              'founding_lock', 'locked_amount', 'limit_overrides', 'feature_overrides', 'updated_at'))
    union all
    select 2, 'the plan CHECK allows pilot / starter / growth / enterprise and no longer names founder or scale',
      (select count(*) = 1 from pg_constraint
        where conrelid = 'public.re_subscriptions'::regclass and conname = 're_subscriptions_plan_check'
          and pg_get_constraintdef(oid) like '%pilot%' and pg_get_constraintdef(oid) like '%enterprise%'
          and pg_get_constraintdef(oid) not like '%founder%' and pg_get_constraintdef(oid) not like '%scale%')
    union all
    select 3, 'the pilot-is-free, founding-lock-amount, billing-period, status and overrides CHECKs are installed',
      (select count(*) = 6 from pg_constraint
        where conrelid = 'public.re_subscriptions'::regclass
          and conname in ('re_subscriptions_pilot_free', 're_subscriptions_founding_lock_amount',
                          're_subscriptions_billing_period_check', 're_subscriptions_status_check',
                          're_subscriptions_period_amount_check', 're_subscriptions_overrides_are_objects'))
    union all
    select 4, 'no row still holds a retired plan (founder, scale)',
      not exists (select 1 from re_subscriptions where plan in ('founder', 'scale'))
    union all
    select 5, 'no pilot row carries an amount, a renewal date, a lock or a non-active status',
      not exists (select 1 from re_subscriptions
                   where plan = 'pilot' and (monthly_amount <> 0 or period_amount <> 0 or status <> 'active'
                                             or renewal_date is not null or founding_lock))
    union all
    select 6, 'at most one current (ended_at is null) row per workspace, enforced by a unique index',
      exists (select 1 from pg_indexes where schemaname = 'public' and indexname = 'uniq_re_subscriptions_one_current')
      and not exists (select 1 from re_subscriptions where ended_at is null group by organization_id having count(*) > 1)
    union all
    select 7, 're_subscription_changes exists, has RLS on and no policy',
      (select relrowsecurity from pg_class where oid = 'public.re_subscription_changes'::regclass)
      and not exists (select 1 from pg_policies where schemaname = 'public' and tablename = 're_subscription_changes')
    union all
    select 8, 'service_role can select and insert the change ledger',
      has_table_privilege('service_role', 'public.re_subscription_changes', 'SELECT')
      and has_table_privilege('service_role', 'public.re_subscription_changes', 'INSERT')
    union all
    select 9, 'service_role cannot update, delete or truncate the change ledger',
      (select bool_and(not has_table_privilege('service_role', 'public.re_subscription_changes', p))
         from unnest(array['UPDATE', 'DELETE', 'TRUNCATE']) p)
    union all
    select 10, 'anon, authenticated and PUBLIC hold nothing on re_subscription_changes or re_subscriptions',
      (select bool_and(not has_table_privilege(r, 'public.' || t, p))
         from unnest(array['anon', 'authenticated', 'public']) r,
              unnest(array['re_subscription_changes', 're_subscriptions']) t,
              unnest(array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) p)
    union all
    select 11, 're_change_subscription exists; service_role can execute it, anon and authenticated cannot',
      has_function_privilege('service_role', 'public.re_change_subscription(uuid, jsonb, text, text, text, integer)', 'EXECUTE')
      and not has_function_privilege('anon', 'public.re_change_subscription(uuid, jsonb, text, text, text, integer)', 'EXECUTE')
      and not has_function_privilege('authenticated', 'public.re_change_subscription(uuid, jsonb, text, text, text, integer)', 'EXECUTE')
    union all
    select 12, 'admin_wipe_organization names re_subscription_changes',
      (select prosrc like '%re_subscription_changes%' from pg_proc where proname = 'admin_wipe_organization' limit 1)
    union all
    select 13, 'no organization_id foreign key was added to re_subscriptions or re_subscription_changes',
      not exists (select 1 from pg_constraint
                   where contype = 'f' and conrelid in ('public.re_subscriptions'::regclass, 'public.re_subscription_changes'::regclass))
    union all
    select 14, 'registered in the migrations ledger',
      exists (select 1 from schema_migrations where filename = '120_plans.sql')
  )
select n, what, ok from checks order by n;
