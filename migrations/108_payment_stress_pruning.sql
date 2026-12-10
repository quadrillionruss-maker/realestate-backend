-- ============================================================
-- PAYMENT STRESS — pruning the snapshot history
--
-- re_payment_stress_snapshots (migrations/106) takes one row per buyer per Lagos
-- day for every buyer with an open balance, forever. Migration 106 and 107 took
-- UPDATE, DELETE and TRUNCATE away from service_role so that history cannot be
-- rewritten by a bad script or a leaked key. That is the right default, and it
-- also means the application cannot tidy up after itself. This adds the ONE
-- sanctioned way to remove old rows.
--
-- ── THE POLICY (decided, not a default) ────────────────────────────────────
--   * the last 90 Lagos days stay as daily rows
--   * older than that, up to 24 months: ONE row per buyer per ISO week — the
--     week's last snapshot, i.e. how the week ended (on a day that has two, the one
--     written by the newer rules)
--   * older than 24 months: deleted
--
-- Nothing in the product reads further back than about 48 days (the trend
-- look-back); the long tail exists so the untuned thresholds in
-- config/paymentStress.js can be checked against what buyers then did. Weekly
-- resolution is enough for that. Keeping every daily row for 24 months would be
-- roughly four times the storage for no extra evidence.
--
-- A week is thinned only once the WHOLE week is older than the daily window, so
-- a week that straddles the boundary keeps every day until it is entirely old.
-- Running it twice in a row, or every day, converges: the second run deletes
-- nothing.
--
-- ── WHY A FUNCTION, AND WHAT IT REFUSES ────────────────────────────────────
-- SECURITY DEFINER, owned by the migration role (which owns the table), so it
-- can delete although service_role cannot. That makes it a deliberate hole in
-- 106/107's guarantee, so it is narrow:
--   * the policy is written in the function body, not passed in — a caller
--     cannot ask for "delete everything older than yesterday";
--   * the only argument is the Lagos date the caller believes it is, and the
--     function REFUSES it if it is more than one day from the database's own
--     Lagos date. A compromised key cannot pass a date in 2040 to expire history;
--   * EXECUTE is granted to service_role only (revoked from PUBLIC, anon and
--     authenticated, which Postgres and Supabase both grant by default);
--   * search_path is pinned.
-- It returns counts only. The caller (src/services/paymentStressService.js
-- pruneSnapshots, from jobs/daily.js) logs them. They are not written to the audit
-- log: that table is per-workspace and this runs across all of them.
--
-- ── IT CHECKS ITSELF ───────────────────────────────────────────────────────
-- After granting, the migration asks the database (has_function_privilege and
-- has_table_privilege, which both see inherited privileges) and RAISES if
--   * PUBLIC, anon or authenticated can still execute the function, or
--   * service_role cannot, or
--   * service_role has regained UPDATE, DELETE or TRUNCATE on the snapshot table
--     (106/107's promise: pruning must not have been bought by loosening it).
-- A failed run changes nothing.
--
-- Safe to re-run.
-- ============================================================

create or replace function re_prune_payment_stress_snapshots(p_today date)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  lagos_today date := (now() at time zone 'Africa/Lagos')::date;
  daily_floor date;     -- rows on or after this day stay daily
  expiry_floor date;    -- rows before this day are deleted outright
  thinned integer := 0;
  expired integer := 0;
begin
  if p_today is null or abs(p_today - lagos_today) > 1 then
    raise exception 'p_today (%) is not today in Africa/Lagos (%)', p_today, lagos_today
      using errcode = '22023';
  end if;

  daily_floor  := p_today - 90;
  expiry_floor := (p_today - interval '24 months')::date;

  delete from re_payment_stress_snapshots where generated_on < expiry_floor;
  get diagnostics expired = row_count;

  -- Only weeks that ENDED before the daily window began. date_trunc('week') is a
  -- Monday; + 6 is that week's Sunday.
  with ranked as (
    select id,
           row_number() over (
             partition by organization_id, customer_id, date_trunc('week', generated_on::timestamp)
             -- The week's last snapshot: the latest day, and on a day with two (a rating
             -- regenerated under newer rules sits beside the one it replaced — migrations/110)
             -- the NEWER rule-set, never the stale one. id is random and only breaks a final tie.
             order by generated_on desc,
                      length(coalesce(evidence ->> 'v', '1')) desc, coalesce(evidence ->> 'v', '1') desc,
                      generated_at desc, id desc
           ) as rn
      from re_payment_stress_snapshots
     where (date_trunc('week', generated_on::timestamp)::date + 6) < daily_floor
  )
  delete from re_payment_stress_snapshots s
   using ranked r
   where s.id = r.id and r.rn > 1;
  get diagnostics thinned = row_count;

  return jsonb_build_object(
    'expired', expired, 'thinned', thinned,
    'daily_from', daily_floor, 'expiry_before', expiry_floor);
end;
$$;

do $$
declare
  r text;
  p text;
begin
  if not exists (select 1 from pg_roles where rolname = 'service_role') then
    raise notice 'service_role absent — not a Supabase database, skipping grants';
    return;
  end if;

  revoke all on function re_prune_payment_stress_snapshots(date) from public, anon, authenticated;
  grant execute on function re_prune_payment_stress_snapshots(date) to service_role;

  -- Verify against the database, not against what the statements were meant to do.
  foreach r in array array['public', 'anon', 'authenticated'] loop
    if r <> 'public' and not exists (select 1 from pg_roles where rolname = r) then continue; end if;
    if has_function_privilege(r, 'public.re_prune_payment_stress_snapshots(date)', 'EXECUTE') then
      raise exception 'migration 108: % can still execute re_prune_payment_stress_snapshots after the revoke — the privilege is inherited through a role membership or was granted by another role. Inspect pg_proc.proacl and pg_auth_members.', r;
    end if;
  end loop;
  if not has_function_privilege('service_role', 'public.re_prune_payment_stress_snapshots(date)', 'EXECUTE') then
    raise exception 'migration 108: service_role cannot execute re_prune_payment_stress_snapshots — the daily job could not prune.';
  end if;

  -- 106/107's promise still holds: the table itself is as closed as it was.
  foreach p in array array['UPDATE', 'DELETE', 'TRUNCATE'] loop
    if has_table_privilege('service_role', 'public.re_payment_stress_snapshots', p) then
      raise exception 'migration 108: service_role holds % on public.re_payment_stress_snapshots — migrations 106/107 promised it does not. Nothing was changed.', p;
    end if;
  end loop;
  foreach r in array array['anon', 'authenticated'] loop
    if not exists (select 1 from pg_roles where rolname = r) then continue; end if;
    foreach p in array array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE'] loop
      if has_table_privilege(r, 'public.re_payment_stress_snapshots', p) then
        raise exception 'migration 108: % holds % on public.re_payment_stress_snapshots', r, p;
      end if;
    end loop;
  end loop;
end $$;

-- Self-registers in the migrations ledger (migrations/082).
insert into schema_migrations (filename) values ('108_payment_stress_pruning.sql')
  on conflict (filename) do nothing;
