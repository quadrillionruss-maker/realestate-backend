-- ============================================================
-- APPEND-ONLY TABLES — take DELETE and TRUNCATE away from the API's roles
--
-- re_audit_log, re_payments, re_decision_ledger, re_action_outcomes,
-- re_forecast_snapshots.
--
-- ── THE PROBLEM ────────────────────────────────────────────────────────────
-- CLAUDE.md promises "nothing is ever deleted", and the migrations for these
-- tables say service_role has no DELETE. Neither was ever enforced. On Supabase
-- the platform's default privileges hand service_role EVERY privilege on every
-- new table in public, and a GRANT only adds to that, so the grants in the
-- earlier migrations (select, insert, update) never narrowed anything. Found by
-- probing staging with a delete that matches no row: ALLOWED on all five. The
-- guarantee held only because no application code calls .delete() on them. The
-- database would have let a compromised key, a bad script or a careless console
-- session erase an audit trail or a payment.
--
-- ── WHAT THIS DOES ─────────────────────────────────────────────────────────
-- Revokes DELETE and TRUNCATE on the five tables from service_role, anon,
-- authenticated and PUBLIC. UPDATE is NOT touched: a payment is voided and
-- reviewed, an outcome is closed in place, an audit entry is marked reversed.
--
-- ── WHAT STILL WORKS (verified in schema.test.js, then against staging) ────
--   * admin_wipe_organization, re_hard_delete_buyer, re_erase_buyer_partial,
--     re_anonymise_buyer: SECURITY DEFINER, they run as the function owner.
--   * ON DELETE CASCADE from a deleted reservation, buyer or user: referential
--     actions run as the owner of the table, not as the caller.
--   * Every insert and update the application makes.
--
-- ── IT CHECKS ITSELF ───────────────────────────────────────────────────────
-- A REVOKE that removes nothing is silent. A privilege can survive it if it was
-- granted by a different role than the one running this, or reaches service_role
-- through a role membership. So after revoking, this asks the database
-- (has_table_privilege, which sees inherited privileges too) and RAISES if
-- service_role, anon or authenticated can still delete or truncate any of the
-- five, or if service_role can still update, delete or truncate
-- re_payment_stress_snapshots (migrations/106's promise). A failed run changes
-- nothing: the whole statement rolls back, and the message names the role, the
-- privilege and the table.
--
-- The same list lives in src/config/appendOnlyTables.js; schema.test.js compares
-- the two, and classifies every table in public so a new one has to be chosen.
--
-- Safe to re-run.
-- ============================================================

do $$
declare
  t text;
  r text;
  p text;
  append_only text[] := array['re_audit_log', 're_payments', 're_decision_ledger', 're_action_outcomes', 're_forecast_snapshots'];
begin
  if not exists (select 1 from pg_roles where rolname = 'service_role') then
    raise notice 'service_role absent — not a Supabase database, skipping';
    return;
  end if;

  foreach t in array append_only loop
    if to_regclass('public.' || t) is null then
      raise exception 'migration 107: public.% does not exist — apply the earlier migrations first', t;
    end if;
    execute format('revoke delete, truncate on public.%I from service_role, anon, authenticated, PUBLIC', t);
  end loop;

  -- Verify against the database, not against what the REVOKE was meant to do.
  foreach t in array append_only loop
    foreach r in array array['service_role', 'anon', 'authenticated'] loop
      if not exists (select 1 from pg_roles where rolname = r) then continue; end if;
      foreach p in array array['DELETE', 'TRUNCATE'] loop
        if has_table_privilege(r, 'public.' || t, p) then
          raise exception 'migration 107: % still holds % on public.% after the revoke — the privilege is inherited through a role membership or was granted by another role. Nothing was changed. Inspect pg_class.relacl and pg_auth_members.', r, p, t;
        end if;
      end loop;
    end loop;
  end loop;

  -- migrations/106 promised the snapshot history is immutable; confirm it is.
  if to_regclass('public.re_payment_stress_snapshots') is null then
    raise exception 'migration 107: public.re_payment_stress_snapshots does not exist — apply migration 106 first';
  end if;
  foreach p in array array['UPDATE', 'DELETE', 'TRUNCATE'] loop
    if has_table_privilege('service_role', 'public.re_payment_stress_snapshots', p) then
      raise exception 'migration 107: service_role still holds % on public.re_payment_stress_snapshots — migrations/106''s revoke did not take effect. Nothing was changed.', p;
    end if;
  end loop;
end $$;

-- Self-registers in the migrations ledger (migrations/082).
insert into schema_migrations (filename) values ('107_append_only_privileges.sql')
  on conflict (filename) do nothing;
