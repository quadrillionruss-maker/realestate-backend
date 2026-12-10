-- ============================================================
-- APPEND-ONLY TABLES, EXTENDED — take DELETE and TRUNCATE from the API's roles
--
-- Ten records the application never removes, and five older tables whose
-- migrations promised "select and insert only" but never made it true.
--
--   re_notifications, re_commissions, re_escrow_holdings, re_escrow_releases,
--   re_escrow_documents, re_payment_promises, re_documents, re_messages,
--   re_activities, re_agent_actions
--   re_ai_conversations, re_ai_feedback, re_reconciliation_runs,
--   re_reconciliation_items, re_admin_actions
--
-- ── WHY ────────────────────────────────────────────────────────────────────
-- Same finding as migrations/107, same cause. On Supabase the platform's default
-- privileges give service_role EVERY privilege on every new table in public, and a
-- GRANT only adds. So `grant select, insert on re_ai_conversations to service_role`
-- (078), the same for re_ai_feedback (090), re_admin_actions (040) and the
-- reconciliation tables (091) never narrowed anything, and the schema tests that
-- said "append-only" passed only because PGlite has no platform defaults. Probed on
-- staging with a delete matching no row: ALLOWED on all fifteen. The other ten were
-- never claimed to be protected; they are evidence (a delivery record, a commission,
-- a custodian's holding and its releases, a promise to pay, a receipt or letter, a
-- message, a call note, what an agent did) and the application never deletes one.
--
-- ── WHAT THIS DOES ─────────────────────────────────────────────────────────
-- Revokes DELETE and TRUNCATE on the fifteen from service_role, anon,
-- authenticated and PUBLIC. UPDATE is NOT touched, on any of them: soft delete
-- (deleted_at), a payment promise's status, a message's read flag, the solo→team
-- move (migrations/111) and the erasure scrub all need it. Refusing UPDATE, and
-- guarding which columns may change, is a separate piece of work.
--
-- ── WHAT STILL WORKS (asserted in schema.test.js, then probed on staging) ──
--   * admin_wipe_organization, re_hard_delete_buyer: SECURITY DEFINER, they run as
--     the function owner. The hard delete removes a buyer's re_payment_promises and
--     re_agent_actions explicitly (their foreign key to the buyer is SET NULL, so
--     they would otherwise outlive the buyer); the wipe removes every table.
--   * re_erase_buyer_partial / re_anonymise_buyer / re_buyer_scrub: they UPDATE
--     these tables in place (personal text is replaced, never the row deleted).
--   * ON DELETE CASCADE from a deleted reservation, buyer, payment, holding or
--     user: referential actions run as the owner of the table, not the caller.
--   * Every insert and update the application makes.
--   re_admin_actions is not touched by the wipe on purpose — it is the trace of
--   what an operator did to a workspace — and nothing in the application updates
--   or deletes it (adminService only inserts).
--
-- ── IT CHECKS ITSELF ───────────────────────────────────────────────────────
-- A REVOKE that removes nothing is silent. After revoking, this asks the database
-- (has_table_privilege, which sees inherited privileges too) and RAISES if
-- service_role, anon or authenticated can still delete or truncate any of the
-- fifteen. A failed run changes nothing, and the message names the role, the
-- privilege and the table.
--
-- The list lives in src/config/appendOnlyTables.js too; schema.test.js compares
-- the two, and classifies every table in public.
--
-- Safe to re-run.
-- ============================================================

do $$
declare
  t text;
  r text;
  p text;
  append_only text[] := array[
    're_notifications', 're_commissions', 're_escrow_holdings', 're_escrow_releases', 're_escrow_documents',
    're_payment_promises', 're_documents', 're_messages', 're_activities', 're_agent_actions',
    're_ai_conversations', 're_ai_feedback', 're_reconciliation_runs', 're_reconciliation_items', 're_admin_actions'
  ];
begin
  if not exists (select 1 from pg_roles where rolname = 'service_role') then
    raise notice 'service_role absent — not a Supabase database, skipping';
    return;
  end if;

  foreach t in array append_only loop
    if to_regclass('public.' || t) is null then
      raise exception 'migration 112: public.% does not exist — apply the earlier migrations first', t;
    end if;
    execute format('revoke delete, truncate on public.%I from service_role, anon, authenticated, PUBLIC', t);
  end loop;

  -- Verify against the database, not against what the REVOKE was meant to do.
  foreach t in array append_only loop
    foreach r in array array['service_role', 'anon', 'authenticated'] loop
      if not exists (select 1 from pg_roles where rolname = r) then continue; end if;
      foreach p in array array['DELETE', 'TRUNCATE'] loop
        if has_table_privilege(r, 'public.' || t, p) then
          raise exception 'migration 112: % still holds % on public.% after the revoke — the privilege is inherited through a role membership or was granted by another role. Nothing was changed. Inspect pg_class.relacl and pg_auth_members.', r, p, t;
        end if;
      end loop;
    end loop;
  end loop;

  -- 107's tables must still be refused: nothing here may have loosened them.
  foreach t in array array['re_audit_log', 're_payments', 're_decision_ledger', 're_action_outcomes', 're_forecast_snapshots'] loop
    foreach p in array array['DELETE', 'TRUNCATE'] loop
      if has_table_privilege('service_role', 'public.' || t, p) then
        raise exception 'migration 112: service_role holds % on public.% — migration 107 has not taken effect. Nothing was changed. Apply 107 first.', p, t;
      end if;
    end loop;
  end loop;
end $$;

-- Self-registers in the migrations ledger (migrations/082).
insert into schema_migrations (filename) values ('112_append_only_extended.sql')
  on conflict (filename) do nothing;
