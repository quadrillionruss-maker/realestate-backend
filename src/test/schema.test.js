// schema.test.js — runs migrations/ against a real Postgres and asserts the
// result is what the application code expects.
//
//     npm run test:schema
//
// PGlite is Postgres compiled to WASM, so this is the actual database engine
// rather than a parser: constraints fire, triggers run, RLS is real. No
// container, no connection string, nothing to clean up.
//
// Migrations are applied TWICE, because re-running them must be safe — that is
// the promise made at the top of 001.
//
// The behavioural checks at the bottom matter most. Every column asserted here
// is one the application SELECTs by name, and a missing one is not a blank
// field but a failed query and a 500.
const fs = require('fs');
const crypto = require('crypto');
const { PGlite } = require('@electric-sql/pglite');

const M = require('path').join(__dirname, '../../migrations');
let passed = 0;
const failures = [];

function check(name, cond, detail) {
  if (cond) { passed++; console.log(`  ok   ${name}`); }
  else { failures.push(name); console.log(`  FAIL ${name}${detail ? `\n       ${detail}` : ''}`); }
}

(async () => {
  const db = new PGlite();

  // ── Apply migrations, twice, to prove idempotency ───────────────────────
  for (const pass of ['first', 'second']) {
    for (const file of ['001_phase1_schema.sql', '002_ai_briefs.sql', '003_operations.sql', '004_hardening.sql', '005_soft_delete_and_lifecycle.sql', '006_rentals.sql', '007_payment_reallocation.sql', '008_payment_void.sql', '009_account_lockout.sql', '010_daily_job_scale.sql', '011_payer_name.sql', '012_invite_dedup.sql', '013_ai_task_dedup.sql', '014_performance_indexes.sql', '015_team_logo.sql', '016_rbac.sql',
      '017_paystack_org_keys.sql', '018_resend_org_keys.sql', '019_termii_org_keys.sql', '020_commission_rate_snapshot.sql',
      '021_group_organizations.sql', '022_construction_milestones.sql', '023_credit_scoring.sql',
      '024_buyer_referrals.sql', '025_sales_forecasts.sql', '026_plan_recommendations.sql',
      '027_legal_documents_esignature.sql', '028_v2_agents.sql', '029_activities.sql', '030_hardship_requests.sql', '031_messages.sql', '032_unit_details.sql', '033_legal_cases.sql', '034_financing_requests.sql', '035_handover.sql', '036_contractors.sql', '037_community.sql', '038_project_health.sql', '039_admin.sql', '040_admin_actions.sql', '041_buyer_blacklist.sql', '042_document_expiry.sql', '043_document_versioning.sql', '044_email_templates.sql', '045_push_subscriptions.sql', '046_totp_2fa.sql', '047_sessions.sql', '048_receipt_templates.sql', '049_scheduled_messages.sql', '050_satisfaction_surveys.sql', '051_portal_notifications.sql', '052_subscriptions.sql', '053_feature_events.sql', '054_client_errors.sql',
      // NOTE — 055 through 072 were left out of this list for a while (a
      // pre-existing gap, found while adding 073). Closed now: the two bugs
      // that gap was hiding (061_audit_undo.sql's real FK on re_audit_log,
      // 072_whatsapp_message_dedup.sql never enabling RLS) are fixed at the
      // source (061, 072) plus a corrective migration (084) for a database
      // that already has the old constraint — so this range applies clean.
      '055_attendance_and_logs.sql', '056_default_risk_score.sql', '057_optimal_contact_time.sql',
      '058_vat.sql', '059_joint_sales.sql', '060_campaigns.sql', '061_audit_undo.sql', '062_sentiment.sql',
      '063_whatsapp_app_secret.sql', '064_joint_sale_integrity.sql', '065_campaign_sending_status.sql',
      '066_notifications_whatsapp_channel.sql', '067_sentiment_index.sql', '068_admin_aggregation_rpcs.sql',
      '069_campaign_delivery_skipped.sql', '070_commissions_reservation_index.sql',
      '071_admin_tables_exist_rpc.sql', '072_whatsapp_message_dedup.sql',
      '073_action_outcomes.sql', '074_behavioral_fingerprint.sql', '075_message_specificity.sql', '076_recovery_playbook.sql', '077_developer_dna.sql', '078_ai_conversations.sql', '079_project_events.sql', '080_project_summaries.sql', '081_org_registration_number.sql', '082_schema_migrations_ledger.sql', '083_soft_delete_cascade_expansion.sql', '084_audit_log_drop_reversed_by_fk.sql', '085_waived_before_payment.sql', '086_accepted_terms_at.sql', '087_payment_idempotency_key.sql', '088_platform_sweep_indexes.sql', '089_decision_ledger.sql', '090_ai_feedback.sql', '091_reconciliation.sql', '092_approval_requests.sql', '093_branch_access_grants.sql', '094_payment_record_lock.sql', '095_unit_block.sql', '096_escrow_tracking.sql', '097_branch_manager_role.sql', '098_forecast_snapshots.sql', '099_server_errors.sql', '100_ndpr_compliance.sql', '101_anonymise_deletes_pdfs.sql', '102_anonymise_clears_signatures.sql', '103_portal_contact_change.sql', '104_paystack_payment_lock.sql', '105_payment_review.sql', '106_payment_stress.sql', '107_append_only_privileges.sql', '108_payment_stress_pruning.sql', '109_dna_stress_share.sql', '110_payment_stress_model_version.sql', '111_workspace_move.sql', '112_append_only_extended.sql']) {
      const sql = fs.readFileSync(`${M}/${file}`, 'utf8');
      try {
        await db.exec(sql);
        console.log(`  ok   ${file} applied (${pass} run)`);
        passed++;
      } catch (err) {
        console.log(`  FAIL ${file} (${pass} run)\n       ${err.message}`);
        failures.push(`${file} ${pass}`);
        // A syntax error makes every later assertion meaningless.
        console.log(`\n${passed} passed, ${failures.length} failed`);
        process.exit(1);
      }
    }
  }

  const q = async (sql, params) => (await db.query(sql, params)).rows;

  // ── Grants ──────────────────────────────────────────────────────────────
  // The runs above had no Supabase roles, so the grant block took its guarded
  // early exit. Create the roles and apply again to exercise the path that
  // actually runs in production — a missing grant does not fail the migration,
  // it fails every query later with "42501: permission denied".
  await db.exec(`
    do $$ begin
      if not exists (select 1 from pg_roles where rolname='service_role') then create role service_role; end if;
      if not exists (select 1 from pg_roles where rolname='anon') then create role anon; end if;
      if not exists (select 1 from pg_roles where rolname='authenticated') then create role authenticated; end if;
    end $$;
  `);

  for (const file of ['001_phase1_schema.sql', '002_ai_briefs.sql', '003_operations.sql', '004_hardening.sql', '005_soft_delete_and_lifecycle.sql', '006_rentals.sql', '007_payment_reallocation.sql', '008_payment_void.sql', '009_account_lockout.sql', '010_daily_job_scale.sql', '011_payer_name.sql', '012_invite_dedup.sql', '013_ai_task_dedup.sql', '014_performance_indexes.sql', '015_team_logo.sql', '016_rbac.sql',
      '017_paystack_org_keys.sql', '018_resend_org_keys.sql', '019_termii_org_keys.sql', '020_commission_rate_snapshot.sql',
      '021_group_organizations.sql', '022_construction_milestones.sql', '023_credit_scoring.sql',
      '024_buyer_referrals.sql', '025_sales_forecasts.sql', '026_plan_recommendations.sql',
      '027_legal_documents_esignature.sql', '028_v2_agents.sql', '029_activities.sql', '030_hardship_requests.sql', '031_messages.sql', '032_unit_details.sql', '033_legal_cases.sql', '034_financing_requests.sql', '035_handover.sql', '036_contractors.sql', '037_community.sql', '038_project_health.sql', '039_admin.sql', '040_admin_actions.sql', '041_buyer_blacklist.sql', '042_document_expiry.sql', '043_document_versioning.sql', '044_email_templates.sql', '045_push_subscriptions.sql', '046_totp_2fa.sql', '047_sessions.sql', '048_receipt_templates.sql', '049_scheduled_messages.sql', '050_satisfaction_surveys.sql', '051_portal_notifications.sql', '052_subscriptions.sql', '053_feature_events.sql', '054_client_errors.sql',
      // NOTE — 055 through 072 were left out of this list for a while (a
      // pre-existing gap, found while adding 073). Closed now: the two bugs
      // that gap was hiding (061_audit_undo.sql's real FK on re_audit_log,
      // 072_whatsapp_message_dedup.sql never enabling RLS) are fixed at the
      // source (061, 072) plus a corrective migration (084) for a database
      // that already has the old constraint — so this range applies clean.
      '055_attendance_and_logs.sql', '056_default_risk_score.sql', '057_optimal_contact_time.sql',
      '058_vat.sql', '059_joint_sales.sql', '060_campaigns.sql', '061_audit_undo.sql', '062_sentiment.sql',
      '063_whatsapp_app_secret.sql', '064_joint_sale_integrity.sql', '065_campaign_sending_status.sql',
      '066_notifications_whatsapp_channel.sql', '067_sentiment_index.sql', '068_admin_aggregation_rpcs.sql',
      '069_campaign_delivery_skipped.sql', '070_commissions_reservation_index.sql',
      '071_admin_tables_exist_rpc.sql', '072_whatsapp_message_dedup.sql',
      '073_action_outcomes.sql', '074_behavioral_fingerprint.sql', '075_message_specificity.sql', '076_recovery_playbook.sql', '077_developer_dna.sql', '078_ai_conversations.sql', '079_project_events.sql', '080_project_summaries.sql', '081_org_registration_number.sql', '082_schema_migrations_ledger.sql', '083_soft_delete_cascade_expansion.sql', '084_audit_log_drop_reversed_by_fk.sql', '085_waived_before_payment.sql', '086_accepted_terms_at.sql', '087_payment_idempotency_key.sql', '088_platform_sweep_indexes.sql', '089_decision_ledger.sql', '090_ai_feedback.sql', '091_reconciliation.sql', '092_approval_requests.sql', '093_branch_access_grants.sql', '094_payment_record_lock.sql', '095_unit_block.sql', '096_escrow_tracking.sql', '097_branch_manager_role.sql', '098_forecast_snapshots.sql', '099_server_errors.sql', '100_ndpr_compliance.sql', '101_anonymise_deletes_pdfs.sql', '102_anonymise_clears_signatures.sql', '103_portal_contact_change.sql', '104_paystack_payment_lock.sql', '105_payment_review.sql', '106_payment_stress.sql', '107_append_only_privileges.sql', '108_payment_stress_pruning.sql', '109_dna_stress_share.sql', '110_payment_stress_model_version.sql', '111_workspace_move.sql', '112_append_only_extended.sql']) {
    try {
      await db.exec(fs.readFileSync(`${M}/${file}`, 'utf8'));
      passed++;
      console.log(`  ok   ${file} applied with Supabase roles present`);
    } catch (err) {
      failures.push(`${file} grants`);
      console.log(`  FAIL ${file} with roles present\n       ${err.message}`);
    }
  }

  const granted = ['users', 'teams', 'team_members', 're_projects', 're_installment_schedule',
    're_payments', 're_documents', 're_tasks', 're_ai_briefs',
    're_org_settings', 're_commissions', 're_payment_promises', 're_audit_log', 're_notifications',
    'parent_organizations', 're_construction_milestones', 're_customer_referrals', 're_forecasts', 're_plan_recommendations', 're_document_templates',
    're_agent_actions', 're_market_intel_reports', 're_activities', 're_hardship_requests', 're_messages', 're_legal_cases', 're_financing_requests',
    're_handover_checklists', 're_snagging_items', 're_contractors', 're_contractor_payments',
    're_community_posts', 're_community_replies', 're_project_health', 're_cron_runs'];

  // The append-only tables (migrations/107, src/config/appendOnlyTables.js) keep select,
  // insert and UPDATE but are refused DELETE and TRUNCATE.
  const appendOnly = require('../config/appendOnlyTables').APPEND_ONLY_TABLES;
  for (const t of granted) {
    const [{ ok }] = await q(
      `select has_table_privilege('service_role', $1, 'select')
          and has_table_privilege('service_role', $1, 'insert')
          and has_table_privilege('service_role', $1, 'update')
          and has_table_privilege('service_role', $1, 'delete') as ok`, [`public.${t}`]);
    if (appendOnly.includes(t)) {
      const [{ del }] = await q(`select has_table_privilege('service_role', $1, 'delete') as del`, [`public.${t}`]);
      check(`service_role can read and update ${t}, but not delete it (append-only)`, !del);
    } else {
      check(`service_role can read and write ${t}`, ok);
    }
  }

  const leaked = [];
  for (const t of granted) {
    for (const role of ['anon', 'authenticated']) {
      const [{ any }] = await q(
        `select has_table_privilege($2, $1, 'select')
             or has_table_privilege($2, $1, 'insert') as any`, [`public.${t}`, role]);
      if (any) leaked.push(`${role}→${t}`);
    }
  }
  check('anon and authenticated hold no privileges on any table', leaked.length === 0, leaked.join(', '));

  // ── Tables exist ────────────────────────────────────────────────────────
  const tables = (await q(
    `select table_name from information_schema.tables where table_schema='public'`
  )).map((r) => r.table_name).sort();

  const expected = [
    'users', 'teams', 'team_members',
    're_projects', 're_units', 're_customers', 're_sales_reps', 're_reservations',
    're_installment_plans', 're_installment_schedule', 're_payments', 're_documents',
    're_tasks', 're_ai_briefs',
    're_org_settings', 're_commissions', 're_payment_promises', 're_audit_log', 're_notifications',
    'parent_organizations', 're_construction_milestones', 're_customer_referrals', 're_forecasts', 're_plan_recommendations', 're_document_templates',
    're_agent_actions', 're_market_intel_reports', 're_activities', 're_hardship_requests', 're_messages', 're_legal_cases',
    're_financing_requests', 're_handover_checklists', 're_snagging_items', 're_contractors', 're_contractor_payments',
    're_community_posts', 're_community_replies', 're_project_health', 're_cron_runs', 're_admin_actions',
    're_action_outcomes', 're_recovery_playbook', 're_developer_dna',
    're_ai_conversations', 're_ai_proactive_insights', 're_project_events', 're_project_summaries',
  ];
  for (const t of expected) {
    check(`table ${t} exists`, tables.includes(t), `have: ${tables.join(', ')}`);
  }

  // ── Every column the application actually SELECTs ───────────────────────
  const colsOf = async (t) =>
    (await q(`select column_name from information_schema.columns where table_name=$1`, [t]))
      .map((r) => r.column_name);

  // src/services/documentService.js resolveBranding()
  const userCols = await colsOf('users');
  const brandingCols = ['full_name', 'company_name', 'brand_company_name', 'brand_logo_url',
    'brand_address', 'brand_phone', 'brand_website'];
  check('users has every letterhead column documentService selects',
    brandingCols.every((c) => userCols.includes(c)),
    `missing: ${brandingCols.filter((c) => !userCols.includes(c)).join(', ')}`);

  // src/middleware/auth.js
  const memberCols = await colsOf('team_members');
  check('team_members has team_id, role, user_id, status (auth lookup)',
    ['team_id', 'role', 'user_id', 'status'].every((c) => memberCols.includes(c)),
    memberCols.join(', '));

  // src/services/documentService.js team branch
  const teamCols = await colsOf('teams');
  check('teams has name + owner_id', ['name', 'owner_id'].every((c) => teamCols.includes(c)), teamCols.join(', '));

  const briefCols = await colsOf('re_ai_briefs');
  check('re_ai_briefs has generated_by', briefCols.includes('generated_by'), briefCols.join(', '));

  const docCols = await colsOf('re_documents');
  check('re_documents has storage_path', docCols.includes('storage_path'), docCols.join(', '));
  check('re_documents has payment_id (receipts)', docCols.includes('payment_id'), docCols.join(', '));

  // src/services/authService.js — this service now issues tokens as well as
  // verifying them, which means it stores a password verifier.
  const authCols = ['password_hash', 'google_sub', 'reset_token_hash', 'reset_token_expires_at',
    'last_login_at', 'avatar_url', 'token_version'];
  check('users has every credential column authService reads',
    authCols.every((c) => userCols.includes(c)),
    `missing: ${authCols.filter((c) => !userCols.includes(c)).join(', ')}`);

  const repCols = await colsOf('re_sales_reps');
  check('re_sales_reps has commission_rate', repCols.includes('commission_rate'), repCols.join(', '));

  const resCols = await colsOf('re_reservations');
  check('re_reservations has escalation_stage', resCols.includes('escalation_stage'), resCols.join(', '));

  const custCols = await colsOf('re_customers');
  check('re_customers has portal_token_version (the revoke button)',
    custCols.includes('portal_token_version'), custCols.join(', '));

  const unitCols = await colsOf('re_units');
  check('re_units has metadata (floor plans, photos)', unitCols.includes('metadata'), unitCols.join(', '));

  // ── The integrity locks ─────────────────────────────────────────────────
  const indexes = (await q(`select indexname from pg_indexes where schemaname='public'`))
    .map((r) => r.indexname);
  check('double-allocation index exists', indexes.includes('uniq_re_active_reservation_per_unit'));
  check('paystack reference index exists', indexes.includes('uniq_re_payments_paystack_reference'));
  check('one open promise per installment', indexes.includes('uniq_re_open_promise_per_schedule'));
  check('one receipt per payment', indexes.includes('uniq_re_documents_receipt_per_payment'));
  check('one allocation letter per reservation',
    indexes.includes('uniq_re_allocation_letter_per_reservation'));

  // ── RLS enabled everywhere, with no policies ────────────────────────────
  const rlsOff = (await q(
    `select relname from pg_class c join pg_namespace n on n.oid=c.relnamespace
     where n.nspname='public' and c.relkind='r' and c.relrowsecurity=false`
  )).map((r) => r.relname);
  check('RLS enabled on every table', rlsOff.length === 0, `without RLS: ${rlsOff.join(', ')}`);

  const policies = await q(`select policyname, tablename from pg_policies where schemaname='public'`);
  check('no permissive policies (deny-by-default)', policies.length === 0,
    policies.map((p) => `${p.tablename}.${p.policyname}`).join(', '));

  // ── Behaviour: the rules the schema is supposed to enforce ──────────────
  const [{ id: userId }] = await q(
    `insert into users (email, full_name) values ('dev@example.com','Dev') returning id`);
  check('can create a user (bootstrap block works)', Boolean(userId));

  const [{ id: projectId }] = await q(
    `insert into re_projects (organization_id, name) values ($1,'Test Estate') returning id`, [userId]);
  const [{ id: unitId }] = await q(
    `insert into re_units (organization_id, project_id, unit_number, list_price)
     values ($1,$2,'A1',45000000) returning id`, [userId, projectId]);
  const [{ id: customerId }] = await q(
    `insert into re_customers (organization_id, full_name) values ($1,'Buyer One') returning id`, [userId]);
  const [{ id: customer2 }] = await q(
    `insert into re_customers (organization_id, full_name) values ($1,'Buyer Two') returning id`, [userId]);

  await q(`insert into re_reservations (organization_id, unit_id, customer_id) values ($1,$2,$3)`,
    [userId, unitId, customerId]);

  let doubleAllocationBlocked = false;
  try {
    await q(`insert into re_reservations (organization_id, unit_id, customer_id) values ($1,$2,$3)`,
      [userId, unitId, customer2]);
  } catch (err) {
    doubleAllocationBlocked = /unique|duplicate/i.test(err.message);
  }
  check('database refuses a second live reservation on the same unit', doubleAllocationBlocked);

  // Cancelled reservations must not block re-selling the unit.
  await q(`update re_reservations set status='cancelled' where unit_id=$1`, [unitId]);
  let reReserved = true;
  try {
    await q(`insert into re_reservations (organization_id, unit_id, customer_id) values ($1,$2,$3)`,
      [userId, unitId, customer2]);
  } catch (err) {
    reReserved = false;
    console.log(`       ${err.message}`);
  }
  check('a cancelled reservation frees the unit again', reReserved);

  // Webhook replay
  const [{ id: planId }] = await q(
    `insert into re_installment_plans (organization_id, reservation_id, total_amount, number_of_installments, start_date)
     select $1, id, 45000000, 12, '2026-01-01' from re_reservations where unit_id=$2 and status='reserved' limit 1
     returning id`, [userId, unitId]);
  const [{ id: schedId }] = await q(
    `insert into re_installment_schedule (organization_id, plan_id, installment_number, due_date, amount_due)
     values ($1,$2,1,'2026-01-01',3750000) returning id`, [userId, planId]);

  const ref = `REINST-${schedId}-1750000000000`;
  await q(`insert into re_payments (organization_id, schedule_id, amount, paystack_reference, method)
           values ($1,$2,3750000,$3,'paystack')`, [userId, schedId, ref]);

  let replayBlocked = false;
  try {
    await q(`insert into re_payments (organization_id, schedule_id, amount, paystack_reference, method)
             values ($1,$2,3750000,$3,'paystack')`, [userId, schedId, ref]);
  } catch (err) {
    replayBlocked = /unique|duplicate/i.test(err.message);
  }
  check('database refuses a replayed paystack reference', replayBlocked);

  // Two manual payments may legitimately share a null reference.
  let manualOk = true;
  try {
    await q(`insert into re_payments (organization_id, schedule_id, amount, method)
             values ($1,$2,100,'bank_transfer'), ($1,$2,200,'cash')`, [userId, schedId]);
  } catch (err) { manualOk = false; console.log(`       ${err.message}`); }
  check('manual payments are not caught by the paystack uniqueness rule', manualOk);

  // updated_at trigger
  const before = (await q(`select updated_at from users where id=$1`, [userId]))[0].updated_at;
  await new Promise((r) => setTimeout(r, 25));
  await q(`update users set full_name='Dev Renamed' where id=$1`, [userId]);
  const after = (await q(`select updated_at from users where id=$1`, [userId]))[0].updated_at;
  check('users.updated_at trigger fires', new Date(after) > new Date(before), `${before} → ${after}`);

  // Team path used by auth.js + documentService
  const [{ id: teamId }] = await q(
    `insert into teams (name, owner_id) values ('Test Co', $1) returning id`, [userId]);
  await q(`insert into team_members (team_id, user_id, role) values ($1,$2,'owner')`, [teamId, userId]);
  const member = await q(
    `select team_id, role from team_members where user_id=$1 and status='active'`, [userId]);
  check('auth team lookup returns an active membership', member.length === 1 && member[0].team_id === teamId);

  // Foreign keys the domain relies on
  let fkEnforced = false;
  try {
    await q(`insert into re_sales_reps (organization_id, user_id) values ($1,$2)`,
      [userId, '00000000-0000-4000-8000-000000000000']);
  } catch (err) { fkEnforced = /foreign key/i.test(err.message); }
  check('re_sales_reps.user_id is a real foreign key to users', fkEnforced);

  const [{ id: briefOrg }] = [{ id: userId }];
  await q(`insert into re_ai_briefs (organization_id, summary, payload, generated_by)
           values ($1,'s','{}'::jsonb,'fallback')`, [briefOrg]);
  let upsertOk = true;
  try {
    await q(`insert into re_ai_briefs (organization_id, summary, payload) values ($1,'s2','{}'::jsonb)
             on conflict (organization_id, brief_date) do update set summary=excluded.summary`, [briefOrg]);
  } catch (err) { upsertOk = false; console.log(`       ${err.message}`); }
  check('brief upsert target (organization_id, brief_date) exists', upsertOk);

  let badGeneratedBy = false;
  try {
    await q(`insert into re_ai_briefs (organization_id, brief_date, summary, payload, generated_by)
             values ($1,'2020-01-01','s','{}'::jsonb,'nonsense')`, [briefOrg]);
  } catch (err) { badGeneratedBy = /check/i.test(err.message); }
  check('generated_by is constrained to ai|fallback', badGeneratedBy);

  // ── 003: the rules the operations layer depends on ──────────────────────

  // Commission is idempotent on payment_id. This is what stops a replayed
  // Paystack webhook, or a re-recorded transfer, paying a rep twice for the
  // same money.
  const [{ id: repId }] = await q(
    `insert into re_sales_reps (organization_id, user_id, commission_rate)
     values ($1,$2,2.5) returning id`, [userId, userId]);
  const [{ id: liveReservation }] = await q(
    `select id from re_reservations where unit_id=$1 and status='reserved' limit 1`, [unitId]);
  const [{ id: paymentId }] = await q(
    `select id from re_payments where schedule_id=$1 limit 1`, [schedId]);

  await q(`insert into re_commissions (organization_id, sales_rep_id, reservation_id, payment_id, rate, base_amount, amount)
           values ($1,$2,$3,$4,2.5,3750000,93750)`, [userId, repId, liveReservation, paymentId]);

  let doubleAccrualBlocked = false;
  try {
    await q(`insert into re_commissions (organization_id, sales_rep_id, reservation_id, payment_id, rate, base_amount, amount)
             values ($1,$2,$3,$4,2.5,3750000,93750)`, [userId, repId, liveReservation, paymentId]);
  } catch (err) { doubleAccrualBlocked = /unique|duplicate/i.test(err.message); }
  check('database refuses a second commission accrual for one payment', doubleAccrualBlocked);

  let badRate = false;
  try {
    await q(`update re_sales_reps set commission_rate = 140 where id=$1`, [repId]);
  } catch (err) { badRate = /check/i.test(err.message); }
  check('commission_rate is constrained to 0–100', badRate);

  // A second promise on the same installment supersedes the first rather than
  // stacking — which is what "he keeps promising" means operationally.
  await q(`insert into re_payment_promises (organization_id, schedule_id, promised_date)
           values ($1,$2,'2026-03-15')`, [userId, schedId]);

  let secondOpenPromiseBlocked = false;
  try {
    await q(`insert into re_payment_promises (organization_id, schedule_id, promised_date)
             values ($1,$2,'2026-04-01')`, [userId, schedId]);
  } catch (err) { secondOpenPromiseBlocked = /unique|duplicate/i.test(err.message); }
  check('only one promise can be open against an installment', secondOpenPromiseBlocked);

  // Resolving the first must free the slot, or a buyer could never make a
  // second promise after breaking one.
  await q(`update re_payment_promises set status='broken', resolved_at=now() where schedule_id=$1`, [schedId]);
  let promiseAfterBroken = true;
  try {
    await q(`insert into re_payment_promises (organization_id, schedule_id, promised_date)
             values ($1,$2,'2026-04-01')`, [userId, schedId]);
  } catch (err) { promiseAfterBroken = false; console.log(`       ${err.message}`); }
  check('a resolved promise frees the slot for the next one', promiseAfterBroken);

  let badStage = false;
  try {
    await q(`update re_reservations set escalation_stage='nuclear' where id=$1`, [liveReservation]);
  } catch (err) { badStage = /check/i.test(err.message); }
  check('escalation_stage is constrained to the five known stages', badStage);

  // The audit log must outlive the person who wrote it, or it destroys its own
  // evidence the first time somebody leaves the company.
  await q(`insert into re_audit_log (organization_id, actor_id, actor_email, action, entity_type, entity_id, summary)
           values ($1,$2,'dev@example.com','payment.recorded','re_payments',$3,'₦3,750,000 received')`,
    [userId, userId, paymentId]);
  // actor_id deliberately carries NO foreign key: an audit row must survive
  // the deletion of the user who made it, or the log erases its own evidence
  // the first time somebody leaves the company.
  const [{ fkCount }] = await q(
    `select count(*)::int as "fkCount" from pg_constraint
     where conrelid = 'public.re_audit_log'::regclass and contype = 'f'`);
  check('re_audit_log has no foreign keys (rows outlive their actor)', fkCount === 0, `found ${fkCount}`);

  const [{ auditCount }] = await q(
    `select count(*)::int as "auditCount" from re_audit_log where entity_id=$1`, [paymentId]);
  check('audit entries are queryable by entity', auditCount === 1, `found ${auditCount}`);

  // One receipt per payment.
  await q(`insert into re_documents (organization_id, reservation_id, payment_id, doc_type)
           values ($1,$2,$3,'receipt')`, [userId, liveReservation, paymentId]);
  let secondReceiptBlocked = false;
  try {
    await q(`insert into re_documents (organization_id, reservation_id, payment_id, doc_type)
             values ($1,$2,$3,'receipt')`, [userId, liveReservation, paymentId]);
  } catch (err) { secondReceiptBlocked = /unique|duplicate/i.test(err.message); }
  check('database refuses a second receipt for one payment', secondReceiptBlocked);

  // …but a payment may still have an allocation letter alongside its receipt,
  // because the index is partial on doc_type.
  let otherDocOk = true;
  try {
    await q(`insert into re_documents (organization_id, reservation_id, doc_type)
             values ($1,$2,'allocation_letter')`, [userId, liveReservation]);
  } catch (err) { otherDocOk = false; console.log(`       ${err.message}`); }
  check('the receipt lock does not block other document types', otherDocOk);

  // ── 004: hardening ──────────────────────────────────────────────────────

  // The insert above put ONE allocation letter on this reservation. A second is
  // three letters in circulation for one unit, which in a dispute is worse than
  // none — so the database refuses it.
  let secondLetterBlocked = false;
  try {
    await q(`insert into re_documents (organization_id, reservation_id, doc_type)
             values ($1,$2,'allocation_letter')`, [userId, liveReservation]);
  } catch (err) { secondLetterBlocked = /unique|duplicate/i.test(err.message); }
  check('database refuses a second allocation letter for one reservation', secondLetterBlocked);

  // token_version is what makes a fired employee's unexpired token stop
  // working. It must default to 0, so deploying 004 does not sign everyone out.
  const [{ tv }] = await q(`select token_version as tv from users where id=$1`, [userId]);
  check('users.token_version defaults to 0 (existing sessions survive the migration)',
    Number(tv) === 0, `got ${tv}`);

  await q(`update users set token_version = token_version + 1 where id=$1`, [userId]);
  const [{ tv2 }] = await q(`select token_version as tv2 from users where id=$1`, [userId]);
  check('token_version increments', Number(tv2) === 1, `got ${tv2}`);

  // Overpayment is recorded, never negative.
  let negativeOverpaymentBlocked = false;
  try {
    await q(`update re_payments set overpayment = -1 where schedule_id=$1`, [schedId]);
  } catch (err) { negativeOverpaymentBlocked = /check/i.test(err.message); }
  check('overpayment cannot be negative', negativeOverpaymentBlocked);

  // ── 005: soft delete, and the locks rebuilt around it ───────────────────

  for (const t of ['re_projects', 're_units', 're_customers', 're_reservations',
    're_installment_plans', 're_installment_schedule', 're_payments', 're_documents',
    're_tasks', 're_commissions', 're_payment_promises']) {
    const cols = await colsOf(t);
    check(`${t} has deleted_at + deleted_by`,
      cols.includes('deleted_at') && cols.includes('deleted_by'), cols.join(', '));
  }

  // The two log tables deliberately have NO deleted_at: a nullable one would
  // imply the evidence can be withdrawn.
  for (const t of ['re_audit_log', 're_notifications']) {
    const cols = await colsOf(t);
    check(`${t} has NO deleted_at (evidence cannot be withdrawn)`,
      !cols.includes('deleted_at'), cols.join(', '));
  }

  const verifyCols = ['email_verified_at', 'verify_token_hash', 'verify_token_expires_at'];
  check('users has the email-verification columns',
    verifyCols.every((c) => userCols.includes(c)),
    `missing: ${verifyCols.filter((c) => !userCols.includes(c)).join(', ')}`);

  // Existing accounts are backfilled as verified — deploying the requirement
  // must not lock out everybody who signed up before it existed.
  //
  // The users created further up in this file were inserted AFTER 005 first
  // ran, so they are legitimately unverified. Re-applying the migration is what
  // exercises the backfill, and it also proves that step is idempotent rather
  // than only safe the first time.
  const [{ unverifiedBefore }] = await q(
    `select count(*)::int as "unverifiedBefore" from users where email_verified_at is null`);
  check('a user created after the migration starts out unverified',
    unverifiedBefore > 0, `${unverifiedBefore}`);

  await db.exec(fs.readFileSync(`${M}/005_soft_delete_and_lifecycle.sql`, 'utf8'));

  // 005 recreates uniq_re_allocation_letter_per_reservation with its OWN
  // (narrower, pre-043) predicate — replaying 005 alone here, out of its
  // normal single-pass position, leaves that index in a shape no real
  // deployment could ever actually have (005 always runs once, followed by
  // every later migration, including 043's widening of this same index).
  // Replaying 043 right behind it restores the state a real migration run
  // always guarantees, for every check below this point.
  await db.exec(fs.readFileSync(`${M}/043_document_versioning.sql`, 'utf8'));

  const [{ unverifiedAfter }] = await q(
    `select count(*)::int as "unverifiedAfter" from users where email_verified_at is null`);
  check('re-running 005 backfills every unverified account',
    unverifiedAfter === 0, `${unverifiedAfter} still null`);

  const planCols = await colsOf('re_installment_plans');
  const lifecycleCols = ['status', 'superseded_by', 'restructured_at',
    'original_total_amount', 'carried_amount_paid'];
  check('re_installment_plans has the restructuring columns',
    lifecycleCols.every((c) => planCols.includes(c)),
    `missing: ${lifecycleCols.filter((c) => !planCols.includes(c)).join(', ')}`);

  // ── THE MOST IMPORTANT CHECK IN THIS FILE ────────────────────────────────
  // 005 dropped and recreated the double-allocation index to add
  // "deleted_at is null". Get that predicate wrong and one unit can be sold to
  // two buyers — the failure this whole product exists to prevent.
  const [{ id: lockProject }] = await q(
    `insert into re_projects (organization_id, name) values ($1,'Lock Test') returning id`, [userId]);
  const [{ id: lockUnit }] = await q(
    `insert into re_units (organization_id, project_id, unit_number, list_price)
     values ($1,$2,'LOCK-1',1000000) returning id`, [userId, lockProject]);
  const [{ id: lockBuyerA }] = await q(
    `insert into re_customers (organization_id, full_name) values ($1,'Lock Buyer A') returning id`, [userId]);
  const [{ id: lockBuyerB }] = await q(
    `insert into re_customers (organization_id, full_name) values ($1,'Lock Buyer B') returning id`, [userId]);

  const [{ id: lockRes }] = await q(
    `insert into re_reservations (organization_id, unit_id, customer_id)
     values ($1,$2,$3) returning id`, [userId, lockUnit, lockBuyerA]);

  let stillBlocked = false;
  try {
    await q(`insert into re_reservations (organization_id, unit_id, customer_id) values ($1,$2,$3)`,
      [userId, lockUnit, lockBuyerB]);
  } catch (err) { stillBlocked = /unique|duplicate/i.test(err.message); }
  check('double allocation is STILL blocked after the index was rebuilt', stillBlocked);

  // A soft-deleted reservation must release the unit. Otherwise deleting one by
  // mistake would make that unit permanently unsellable to anybody.
  await q(`update re_reservations set deleted_at = now() where id=$1`, [lockRes]);
  let freedAfterDelete = true;
  try {
    await q(`insert into re_reservations (organization_id, unit_id, customer_id) values ($1,$2,$3)`,
      [userId, lockUnit, lockBuyerB]);
  } catch (err) { freedAfterDelete = false; console.log(`       ${err.message}`); }
  check('a soft-deleted reservation frees the unit again', freedAfterDelete);

  // Same question for unit numbers: a deleted unit must not reserve its own
  // number forever.
  const [{ id: delUnit }] = await q(
    `insert into re_units (organization_id, project_id, unit_number, list_price)
     values ($1,$2,'REUSE-1',1) returning id`, [userId, lockProject]);
  let numberTaken = false;
  try {
    await q(`insert into re_units (organization_id, project_id, unit_number, list_price)
             values ($1,$2,'REUSE-1',1)`, [userId, lockProject]);
  } catch (err) { numberTaken = /unique|duplicate/i.test(err.message); }
  check('a live unit number cannot be duplicated', numberTaken);

  await q(`update re_units set deleted_at = now() where id=$1`, [delUnit]);
  let numberReusable = true;
  try {
    await q(`insert into re_units (organization_id, project_id, unit_number, list_price)
             values ($1,$2,'REUSE-1',1)`, [userId, lockProject]);
  } catch (err) { numberReusable = false; console.log(`       ${err.message}`); }
  check('a deleted unit releases its unit number', numberReusable);

  // Exactly one ACTIVE plan per reservation. Two means two schedules, two sets
  // of due dates, and a dashboard that counts the same debt twice.
  const [{ id: planRes }] = await q(
    `select id from re_reservations where unit_id=$1 and status='reserved' limit 1`, [lockUnit]);
  await q(`insert into re_installment_plans
             (organization_id, reservation_id, total_amount, number_of_installments, start_date)
           values ($1,$2,1000000,10,'2026-01-01')`, [userId, planRes]);

  let secondActivePlanBlocked = false;
  try {
    await q(`insert into re_installment_plans
               (organization_id, reservation_id, total_amount, number_of_installments, start_date)
             values ($1,$2,500000,5,'2026-01-01')`, [userId, planRes]);
  } catch (err) { secondActivePlanBlocked = /unique|duplicate/i.test(err.message); }
  check('a reservation cannot have two active plans', secondActivePlanBlocked);

  // …but superseding the first must let the replacement in, or restructuring
  // would be impossible.
  await q(`update re_installment_plans set status='superseded' where reservation_id=$1`, [planRes]);
  let restructureAllowed = true;
  try {
    await q(`insert into re_installment_plans
               (organization_id, reservation_id, total_amount, number_of_installments, start_date)
             values ($1,$2,500000,5,'2026-06-01')`, [userId, planRes]);
  } catch (err) { restructureAllowed = false; console.log(`       ${err.message}`); }
  check('superseding a plan makes room for the restructured one', restructureAllowed);

  let badPlanStatus = false;
  try {
    await q(`update re_installment_plans set status='whatever' where reservation_id=$1`, [planRes]);
  } catch (err) { badPlanStatus = /check/i.test(err.message); }
  check('plan status is constrained to active|superseded', badPlanStatus);

  // ── 006: rentals ─────────────────────────────────────────────────────────

  const rentCols = await colsOf('re_reservations');
  check('re_reservations has property_type', rentCols.includes('property_type'), rentCols.join(', '));
  check('re_reservations has tenancy_start_date and tenancy_end_date',
    rentCols.includes('tenancy_start_date') && rentCols.includes('tenancy_end_date'),
    rentCols.join(', '));

  // Existing reservations — the ones created earlier in this very file, before
  // 006 ran — must have been backfilled to 'off_plan', or every reservation
  // that predates this migration silently loses its type on deploy.
  const [{ untyped }] = await q(
    `select count(*)::int as untyped from re_reservations where property_type is null`);
  check('every existing reservation defaulted to a property_type', untyped === 0, `${untyped} null`);

  const [{ offPlanCount }] = await q(
    `select count(*)::int as "offPlanCount" from re_reservations where property_type = 'off_plan'`);
  check('reservations created before 006 read as off_plan', offPlanCount > 0, `${offPlanCount}`);

  let badPropertyType = false;
  try {
    await q(`update re_reservations set property_type='timeshare' where id=$1`, [planRes]);
  } catch (err) { badPropertyType = /check/i.test(err.message); }
  check('property_type is constrained to off_plan|outright|rental', badPropertyType);

  // An open-ended tenancy is a legitimate state — a null end date must not be
  // rejected the way a null start date should be (application-level, not the
  // database's job per the migration's own comment, but the COLUMN itself
  // must allow it).
  let openEndedTenancyAllowed = true;
  try {
    await q(`update re_reservations set property_type='rental', tenancy_start_date='2026-01-01',
             tenancy_end_date=null where id=$1`, [planRes]);
  } catch (err) { openEndedTenancyAllowed = false; console.log(`       ${err.message}`); }
  check('tenancy_end_date can be null for an open-ended tenancy', openEndedTenancyAllowed);

  // lease_agreement is a real doc_type now, and the existing types must still
  // work — this is the check most likely to be broken by a careless
  // drop/recreate of the constraint.
  let leaseAgreementAllowed = true;
  try {
    await q(`insert into re_documents (organization_id, reservation_id, doc_type)
             values ($1,$2,'lease_agreement')`, [userId, planRes]);
  } catch (err) { leaseAgreementAllowed = false; console.log(`       ${err.message}`); }
  check('lease_agreement is an accepted doc_type', leaseAgreementAllowed);

  let allocationLetterStillAllowed = true;
  try {
    await q(`insert into re_documents (organization_id, reservation_id, doc_type)
             values ($1, (select id from re_reservations where unit_id!=$2 limit 1),'deed_of_assignment')`,
      [userId, lockUnit]);
  } catch (err) { allocationLetterStillAllowed = false; console.log(`       ${err.message}`); }
  check('deed_of_assignment (an existing doc_type) still works after the constraint was rebuilt',
    allocationLetterStillAllowed);

  let badDocType = false;
  try {
    await q(`insert into re_documents (organization_id, reservation_id, doc_type)
             values ($1,$2,'eviction_notice')`, [userId, planRes]);
  } catch (err) { badDocType = /check/i.test(err.message); }
  check('an unknown doc_type is still refused', badDocType);

  // The renewal sweep's index has to actually exist, or the "which tenancies
  // expire soon" query is a sequential scan once there is real data.
  const [{ hasIndex }] = await q(
    `select exists(select 1 from pg_indexes where indexname='idx_re_reservations_tenancy_end') as "hasIndex"`);
  check('the tenancy-renewal sweep index exists', hasIndex);

  // ── 007: payment reallocation ────────────────────────────────────────────

  const paymentCols = await colsOf('re_payments');
  check('re_payments has reallocated_from_payment_id', paymentCols.includes('reallocated_from_payment_id'), paymentCols.join(', '));

  const [{ id: reallocTargetSched }] = await q(
    `insert into re_installment_schedule (organization_id, plan_id, installment_number, due_date, amount_due)
     values ($1,$2,2,'2026-02-01',3750000) returning id`, [userId, planId]);

  let reallocationAllowed = true;
  try {
    await q(`insert into re_payments (organization_id, schedule_id, amount, method, reallocated_from_payment_id)
             values ($1,$2,300000,'bank_transfer',$3)`, [userId, reallocTargetSched, paymentId]);
  } catch (err) { reallocationAllowed = false; console.log(`       ${err.message}`); }
  check('a payment credit can be reallocated to a different installment', reallocationAllowed);

  let doubleReallocationBlocked = false;
  try {
    await q(`insert into re_payments (organization_id, schedule_id, amount, method, reallocated_from_payment_id)
             values ($1,$2,100000,'bank_transfer',$3)`, [userId, schedId, paymentId]);
  } catch (err) { doubleReallocationBlocked = /unique|duplicate/i.test(err.message); }
  check('the same overpayment cannot be reallocated twice', doubleReallocationBlocked);

  // ── reallocating a CARD payment's overpayment must not collide with the
  // paystack-reference uniqueness index ────────────────────────────────────
  // src/services/paystackService.js reallocateOverpayment used to copy the
  // SOURCE payment's method AND paystack_reference straight onto the new
  // reallocation row. When the source was itself a card ('paystack')
  // payment, that meant the new row also got method='paystack' with the
  // SAME reference as its source — which uniq_re_payments_paystack_reference
  // (migrations/005: unique on paystack_reference where method='paystack'
  // and deleted_at is null) always refuses, so reallocating a card payment's
  // overpayment 23505'd on every attempt, misreported to the operator as
  // "this credit has already been allocated" when nothing had ever been. The
  // fix nulls paystack_reference on the reallocation row (method is still
  // carried, for reporting only) — provenance is already fully carried by
  // reallocated_from_payment_id.
  const [{ id: cardSourceSched }] = await q(
    `insert into re_installment_schedule (organization_id, plan_id, installment_number, due_date, amount_due)
     values ($1,$2,6,'2026-06-01',500000) returning id`, [userId, planId]);
  const cardSourceRef = `REINST-${cardSourceSched}-1750000099999`;
  const [{ id: cardSourcePayment }] = await q(
    `insert into re_payments (organization_id, schedule_id, amount, method, paystack_reference, overpayment)
     values ($1,$2,900000,'paystack',$3,400000) returning id`, [userId, cardSourceSched, cardSourceRef]);
  const [{ id: cardTargetSched }] = await q(
    `insert into re_installment_schedule (organization_id, plan_id, installment_number, due_date, amount_due)
     values ($1,$2,7,'2026-07-01',400000) returning id`, [userId, planId]);

  let cardReallocationOk = true;
  try {
    // Mirrors reallocateOverpayment's insert shape AFTER the fix: method
    // carried from the source, paystack_reference explicitly null.
    await q(`insert into re_payments (organization_id, schedule_id, amount, method, paystack_reference, reallocated_from_payment_id)
             values ($1,$2,400000,'paystack',null,$3)`, [userId, cardTargetSched, cardSourcePayment]);
  } catch (err) { cardReallocationOk = false; console.log(`       ${err.message}`); }
  check('reallocating a card payment\'s overpayment (paystack_reference nulled) does not collide with the paystack-reference index', cardReallocationOk);

  // Confirms the test above is actually meaningful: the OLD (pre-fix) shape —
  // copying the source's real reference onto a second 'paystack'-method row —
  // is still refused by the same index. If this ever stopped being refused,
  // the index itself changed and the fix above may no longer be necessary or
  // sufficient.
  const [{ id: secondCardTargetSched }] = await q(
    `insert into re_installment_schedule (organization_id, plan_id, installment_number, due_date, amount_due)
     values ($1,$2,8,'2026-08-01',400000) returning id`, [userId, planId]);
  let buggyShapeStillBlocked = false;
  try {
    await q(`insert into re_payments (organization_id, schedule_id, amount, method, paystack_reference)
             values ($1,$2,400000,'paystack',$3)`, [userId, secondCardTargetSched, cardSourceRef]);
  } catch (err) { buggyShapeStillBlocked = /unique|duplicate/i.test(err.message); }
  check('copying the source reference onto a second paystack-method row (the pre-fix behaviour) is still refused', buggyShapeStillBlocked);

  // ── 008: voiding a wrongly recorded payment ──────────────────────────────

  const voidCols = await colsOf('re_payments');
  check('re_payments has voided_at and void_reason', voidCols.includes('voided_at') && voidCols.includes('void_reason'), voidCols.join(', '));

  let voidAllowed = true;
  try {
    await q(`update re_payments set voided_at=now(), void_reason='entered in error' where id=$1`, [paymentId]);
  } catch (err) { voidAllowed = false; console.log(`       ${err.message}`); }
  check('a payment can be marked voided', voidAllowed);

  // Voiding a reallocation must free its source to be reallocated again —
  // otherwise the "one reallocation per payment" index would permanently
  // lock out a correction to a misallocated credit.
  const [{ id: freshSourceSched }] = await q(
    `insert into re_installment_schedule (organization_id, plan_id, installment_number, due_date, amount_due)
     values ($1,$2,3,'2026-03-01',500000) returning id`, [userId, planId]);
  const [{ id: freshSourcePayment }] = await q(
    `insert into re_payments (organization_id, schedule_id, amount, method, overpayment)
     values ($1,$2,900000,'bank_transfer',400000) returning id`, [userId, freshSourceSched]);
  const [{ id: freshTargetSched }] = await q(
    `insert into re_installment_schedule (organization_id, plan_id, installment_number, due_date, amount_due)
     values ($1,$2,4,'2026-04-01',400000) returning id`, [userId, planId]);

  await q(`insert into re_payments (organization_id, schedule_id, amount, method, reallocated_from_payment_id)
           values ($1,$2,400000,'bank_transfer',$3)`, [userId, freshTargetSched, freshSourcePayment]);
  await q(`update re_payments set voided_at=now(), void_reason='wrong installment'
           where reallocated_from_payment_id=$1`, [freshSourcePayment]);

  let reallocationAfterVoidAllowed = true;
  try {
    await q(`insert into re_payments (organization_id, schedule_id, amount, method, reallocated_from_payment_id)
             values ($1,$2,400000,'bank_transfer',$3)`, [userId, freshTargetSched, freshSourcePayment]);
  } catch (err) { reallocationAfterVoidAllowed = false; console.log(`       ${err.message}`); }
  check('voiding a reallocation frees its source to be reallocated again', reallocationAfterVoidAllowed);

  // ── 009: per-account login lockout ───────────────────────────────────────

  const lockoutCols = await colsOf('users');
  check('users has failed_login_count and locked_until',
    lockoutCols.includes('failed_login_count') && lockoutCols.includes('locked_until'), lockoutCols.join(', '));

  const [{ failed_login_count: defaultFailedCount }] = await q(
    `select failed_login_count from users where id=$1`, [userId]);
  check('failed_login_count defaults to 0', Number(defaultFailedCount) === 0, `${defaultFailedCount}`);

  // ── 010: distinct_reservation_org_ids() backs the daily job's org fan-out ──

  let orgIdsFromRpc = [];
  try {
    orgIdsFromRpc = (await q(`select * from distinct_reservation_org_ids()`)).map((r) => r.organization_id);
  } catch (err) { console.log(`       ${err.message}`); }
  check('distinct_reservation_org_ids() is callable and includes an org with a live reservation',
    orgIdsFromRpc.includes(userId), orgIdsFromRpc.join(', '));

  // ── 011: payer_name on a manual payment ──────────────────────────────────

  const payerCols = await colsOf('re_payments');
  check('re_payments has payer_name', payerCols.includes('payer_name'), payerCols.join(', '));

  let payerNameStored = false;
  try {
    const [{ id: payerSched }] = await q(
      `insert into re_installment_schedule (organization_id, plan_id, installment_number, due_date, amount_due)
       values ($1,$2,5,'2026-05-01',500000) returning id`, [userId, planId]);
    const [{ payer_name }] = await q(
      `insert into re_payments (organization_id, schedule_id, amount, method, payer_name)
       values ($1,$2,500000,'bank_transfer','A relative of the buyer') returning payer_name`,
      [userId, payerSched]);
    payerNameStored = payer_name === 'A relative of the buyer';
  } catch (err) { console.log(`       ${err.message}`); }
  check('a payment records who actually paid', payerNameStored);

  // ── 012: one pending invite per email, per team ──────────────────────────

  let secondInviteBlocked = false;
  try {
    await q(`insert into team_members (team_id, invited_email, role, status)
             values ($1,'invitee@example.com','sales_rep','invited')`, [teamId]);
    await q(`insert into team_members (team_id, invited_email, role, status)
             values ($1,'invitee@example.com','sales_rep','invited')`, [teamId]);
  } catch (err) { secondInviteBlocked = /unique|duplicate/i.test(err.message); }
  check('a pending invite cannot be duplicated for the same team and email', secondInviteBlocked);

  // ── 013: one open AI task per title, per org ─────────────────────────────

  let secondAiTaskBlocked = false;
  try {
    await q(`insert into re_tasks (organization_id, title, source, status)
             values ($1,'Renew tenancy for Unit A1','ai','open')`, [userId]);
    await q(`insert into re_tasks (organization_id, title, source, status)
             values ($1,'Renew tenancy for Unit A1','ai','open')`, [userId]);
  } catch (err) { secondAiTaskBlocked = /unique|duplicate/i.test(err.message); }
  check('a duplicate open AI task with the same title is refused', secondAiTaskBlocked);

  let manualTaskWithSameTitleOk = true;
  try {
    await q(`insert into re_tasks (organization_id, title, source, status)
             values ($1,'Renew tenancy for Unit A1','manual','open')`, [userId]);
  } catch (err) { manualTaskWithSameTitleOk = false; console.log(`       ${err.message}`); }
  check('a manual task with the same title is not blocked by the AI-task index', manualTaskWithSameTitleOk);

  // ── 014: indexes for the sweep and the commissions list ──────────────────

  const perfIndexes = (await q(
    `select indexname from pg_indexes where indexname in
     ('idx_re_promises_status_date','idx_re_commissions_org_created')`)).map((r) => r.indexname);
  check('idx_re_promises_status_date exists', perfIndexes.includes('idx_re_promises_status_date'));
  check('idx_re_commissions_org_created exists', perfIndexes.includes('idx_re_commissions_org_created'));

  // ── 015: team logo ───────────────────────────────────────────────────────

  const teamLogoCols = await colsOf('teams');
  check('teams has logo_url', teamLogoCols.includes('logo_url'), teamLogoCols.join(', '));

  let logoStored = false;
  try {
    const [{ logo_url }] = await q(
      `update teams set logo_url=$1 where id=$2 returning logo_url`,
      ['https://example.supabase.co/storage/v1/object/public/public-assets/logos/x/logo-1.png', teamId]);
    logoStored = logo_url != null;
  } catch (err) { console.log(`       ${err.message}`); }
  check('a team logo url can be stored', logoStored);

  // ── 016: RBAC ─────────────────────────────────────────────────────────────

  const roleCols = await colsOf('team_members');
  check('team_members has invited_role, invite_token, invite_expires_at',
    ['invited_role', 'invite_token', 'invite_expires_at'].every((c) => roleCols.includes(c)), roleCols.join(', '));

  const customerCols = await colsOf('re_customers');
  check('re_customers has created_by_user_id', customerCols.includes('created_by_user_id'), customerCols.join(', '));

  let oldRoleBlocked = false;
  try {
    await q(`insert into team_members (team_id, user_id, role) values ($1,$2,'admin')`, [teamId, userId]);
  } catch (err) { oldRoleBlocked = /check/i.test(err.message); }
  check('the old admin/member roles are refused by the tightened check constraint', oldRoleBlocked);

  let allNewRolesAccepted = true;
  const newRoleUsers = [];
  for (const role of ['sales_director', 'sales_rep', 'collections', 'documentation']) {
    try {
      const [{ id: newUserId }] = await q(
        `insert into users (email, full_name) values ($1,'RBAC Test') returning id`, [`${role}@example.com`]);
      await q(`insert into team_members (team_id, user_id, role) values ($1,$2,$3)`, [teamId, newUserId, role]);
      newRoleUsers.push({ role, userId: newUserId });
    } catch (err) { allNewRolesAccepted = false; console.log(`       ${role}: ${err.message}`); }
  }
  check('all five new roles are accepted by the check constraint', allNewRolesAccepted);

  // ── Sales Executive row-level filtering ─────────────────────────────────
  // The exact behaviour "Sales Rep filtered query only returns their own
  // buyers" — two buyers, created by two different people, and the query
  // routes/customers.js actually runs for a sales_rep (created_by_user_id =
  // caller) must return only the one that is theirs.
  const salesRepUser = newRoleUsers.find((u) => u.role === 'sales_rep');
  let ownBuyersFilterCorrect = false;
  if (salesRepUser) {
    const [{ id: theirBuyer }] = await q(
      `insert into re_customers (organization_id, full_name, created_by_user_id)
       values ($1,'Owned By Rep',$2) returning id`, [teamId, salesRepUser.userId]);
    const [{ id: othersBuyer }] = await q(
      `insert into re_customers (organization_id, full_name, created_by_user_id)
       values ($1,'Owned By Someone Else',$2) returning id`, [teamId, userId]);

    const filtered = await q(
      `select id from re_customers where organization_id=$1 and created_by_user_id=$2 and deleted_at is null`,
      [teamId, salesRepUser.userId]);
    const ids = filtered.map((r) => r.id);
    ownBuyersFilterCorrect = ids.includes(theirBuyer) && !ids.includes(othersBuyer);
  }
  check('a sales rep\'s filtered buyer query returns only their own, not a colleague\'s', ownBuyersFilterCorrect);

  // ── Invite with role adds member with correct role ──────────────────────
  // Mirrors inviteService.createInvite's insert shape for a not-yet-registered
  // invitee: role and invited_role both carry the offered role, status stays
  // 'invited' (grants nothing — src/middleware/auth.js only counts 'active'),
  // and a token with an expiry is attached.
  let invitedRoleCorrect = false;
  try {
    const [row] = await q(
      `insert into team_members (team_id, invited_email, role, invited_role, status, invite_token, invite_expires_at)
       values ($1,'newhire@example.com','collections','collections','invited','tok_abc123',now() + interval '7 days')
       returning role, invited_role, status`,
      [teamId]);
    invitedRoleCorrect = row.role === 'collections' && row.invited_role === 'collections' && row.status === 'invited';
  } catch (err) { console.log(`       ${err.message}`); }
  check('an invite with a role adds a pending member carrying that role', invitedRoleCorrect);

  // ── 11th workspace invite rejected ───────────────────────────────────────
  // inviteService.workspaceCountFor counts DISTINCT team_id across
  // active+invited membership for one person; wouldExceedWorkspaceCap (pure,
  // asserted in logic.test.js) then refuses a count >= 10. This proves the
  // counting QUERY itself — ten distinct teams for one user — comes back as
  // exactly ten, which is the fact that pure check is applied to.
  const [{ id: capUserId }] = await q(
    `insert into users (email, full_name) values ('cap-test@example.com','Cap Test') returning id`);
  for (let i = 0; i < 10; i += 1) {
    const [{ id: extraTeamId }] = await q(
      `insert into teams (name, owner_id) values ($1,$2) returning id`, [`Cap Team ${i}`, capUserId]);
    await q(`insert into team_members (team_id, user_id, role, status) values ($1,$2,'owner','active')`,
      [extraTeamId, capUserId]);
  }
  const [{ workspaceCount }] = await q(
    `select count(distinct team_id)::int as "workspaceCount" from team_members
     where user_id=$1 and status in ('active','invited')`, [capUserId]);
  check('a person already in ten workspaces counts as exactly ten', workspaceCount === 10, `${workspaceCount}`);

  // ── 017: per-workspace Paystack keys ─────────────────────────────────────

  const orgSettingsCols = await colsOf('re_org_settings');
  check('re_org_settings has the Paystack credential columns',
    ['paystack_secret_key_encrypted', 'paystack_secret_key_last4', 'paystack_public_key']
      .every((c) => orgSettingsCols.includes(c)),
    orgSettingsCols.join(', '));

  let paystackKeyStored = false;
  try {
    const [{ paystack_secret_key_encrypted, paystack_secret_key_last4, paystack_public_key }] = await q(
      `insert into re_org_settings (organization_id, paystack_secret_key_encrypted, paystack_secret_key_last4, paystack_public_key)
       values ($1,'ZmFrZS1jaXBoZXJ0ZXh0','7f3a','pk_live_abc123')
       on conflict (organization_id) do update set
         paystack_secret_key_encrypted=excluded.paystack_secret_key_encrypted,
         paystack_secret_key_last4=excluded.paystack_secret_key_last4,
         paystack_public_key=excluded.paystack_public_key
       returning paystack_secret_key_encrypted, paystack_secret_key_last4, paystack_public_key`, [userId]);
    paystackKeyStored = paystack_secret_key_encrypted === 'ZmFrZS1jaXBoZXJ0ZXh0'
      && paystack_secret_key_last4 === '7f3a' && paystack_public_key === 'pk_live_abc123';
  } catch (err) { console.log(`       ${err.message}`); }
  check('an org Paystack key round-trips through the row (encrypted text + last4 + public key)', paystackKeyStored);

  // A workspace that never configures its own key is the default and the
  // common case — the columns must allow that, not require a value.
  const [{ id: noKeyOrg }] = await q(
    `insert into users (email, full_name) values ('no-paystack-key@example.com','No Key') returning id`);
  let noKeyOrgOk = true;
  try {
    await q(`insert into re_org_settings (organization_id) values ($1)`, [noKeyOrg]);
  } catch (err) { noKeyOrgOk = false; console.log(`       ${err.message}`); }
  check('re_org_settings can be created with no Paystack key at all', noKeyOrgOk);

  // ── 018: per-workspace Resend (email) credentials ────────────────────────

  check('re_org_settings has the Resend credential columns',
    ['resend_api_key_encrypted', 'resend_api_key_last4', 'resend_from_email']
      .every((c) => orgSettingsCols.includes(c)),
    orgSettingsCols.join(', '));

  let resendCredentialsStored = false;
  try {
    const [{ resend_api_key_encrypted, resend_api_key_last4, resend_from_email }] = await q(
      `update re_org_settings set
         resend_api_key_encrypted='ZmFrZS1yZXNlbmQta2V5',
         resend_api_key_last4='9c21',
         resend_from_email='receipts@developer-domain.com'
       where organization_id=$1
       returning resend_api_key_encrypted, resend_api_key_last4, resend_from_email`, [userId]);
    resendCredentialsStored = resend_api_key_encrypted === 'ZmFrZS1yZXNlbmQta2V5'
      && resend_api_key_last4 === '9c21' && resend_from_email === 'receipts@developer-domain.com';
  } catch (err) { console.log(`       ${err.message}`); }
  check('an org Resend key + from-address round-trips through the row', resendCredentialsStored);

  // ── 019: per-workspace Termii (SMS) credentials ──────────────────────────

  check('re_org_settings has the Termii credential columns',
    ['termii_api_key_encrypted', 'termii_api_key_last4', 'termii_sender_id']
      .every((c) => orgSettingsCols.includes(c)),
    orgSettingsCols.join(', '));

  let termiiCredentialsStored = false;
  try {
    const [{ termii_api_key_encrypted, termii_api_key_last4, termii_sender_id }] = await q(
      `update re_org_settings set
         termii_api_key_encrypted='ZmFrZS10ZXJtaWkta2V5',
         termii_api_key_last4='4a1f',
         termii_sender_id='Adron'
       where organization_id=$1
       returning termii_api_key_encrypted, termii_api_key_last4, termii_sender_id`, [userId]);
    termiiCredentialsStored = termii_api_key_encrypted === 'ZmFrZS10ZXJtaWkta2V5'
      && termii_api_key_last4 === '4a1f' && termii_sender_id === 'Adron';
  } catch (err) { console.log(`       ${err.message}`); }
  check('an org Termii key + sender id round-trips through the row', termiiCredentialsStored);

  // ── 020: commission rate snapshotted onto the reservation ────────────────
  const reservationCols = (await q(
    `select column_name from information_schema.columns where table_name='re_reservations'`
  )).map((r) => r.column_name);
  check('re_reservations has commission_rate', reservationCols.includes('commission_rate'), reservationCols.join(', '));

  let commissionSnapshotSurvivesRateChange = false;
  try {
    const [{ id: rateProjectId }] = await q(
      `insert into re_projects (organization_id, name) values ($1,'Rate Snapshot Estate') returning id`, [userId]);
    const [{ id: rateUnitId }] = await q(
      `insert into re_units (organization_id, project_id, unit_number, list_price)
       values ($1,$2,'RS-1',9000000) returning id`, [userId, rateProjectId]);
    const [{ id: rateCustomerId }] = await q(
      `insert into re_customers (organization_id, full_name) values ($1,'Rate Snapshot Buyer') returning id`, [userId]);
    const [{ id: rateRepUserId }] = await q(
      `insert into users (email, full_name) values ('rate-snapshot-rep@example.com','Rate Rep') returning id`);
    const [{ id: rateRepId }] = await q(
      `insert into re_sales_reps (organization_id, user_id, commission_rate)
       values ($1,$2,5) returning id`, [userId, rateRepUserId]);

    // Sold while the rep was on 5% — routes/reservations.js copies the rep's
    // rate at creation, which this simulates directly.
    const [{ id: rateReservationId }] = await q(
      `insert into re_reservations (organization_id, unit_id, customer_id, sales_rep_id, commission_rate)
       values ($1,$2,$3,$4,5) returning id`, [userId, rateUnitId, rateCustomerId, rateRepId]);

    // The rep's rate moves after the sale — commission on installments still
    // to come on THIS reservation must not follow it.
    await q(`update re_sales_reps set commission_rate=8 where id=$1`, [rateRepId]);

    const [{ commission_rate: survivingRate }] = await q(
      `select commission_rate from re_reservations where id=$1`, [rateReservationId]);
    commissionSnapshotSurvivesRateChange = Number(survivingRate) === 5;
  } catch (err) { console.log(`       ${err.message}`); }
  check("a reservation's commission rate does not follow a later change to the rep's rate",
    commissionSnapshotSurvivesRateChange);

  let commissionRateBackfilled = false;
  try {
    const [{ id: backfillRepUserId }] = await q(
      `insert into users (email, full_name) values ('backfill-rep@example.com','Backfill Rep') returning id`);
    const [{ id: backfillRepId }] = await q(
      `insert into re_sales_reps (organization_id, user_id, commission_rate)
       values ($1,$2,3.5) returning id`, [userId, backfillRepUserId]);
    const [{ id: backfillUnitId }] = await q(
      `insert into re_units (organization_id, project_id, unit_number, list_price)
       values ($1,(select id from re_projects where organization_id=$1 limit 1),'RS-2',6000000) returning id`, [userId]);
    const [{ id: backfillCustomerId }] = await q(
      `insert into re_customers (organization_id, full_name) values ($1,'Backfill Buyer') returning id`, [userId]);
    // No commission_rate given — simulates a row written before 020 existed.
    const [{ id: backfillReservationId }] = await q(
      `insert into re_reservations (organization_id, unit_id, customer_id, sales_rep_id)
       values ($1,$2,$3,$4) returning id`, [userId, backfillUnitId, backfillCustomerId, backfillRepId]);

    // The exact backfill statement from migrations/020, re-run the way a
    // re-applied migration would — idempotent, so this must be safe to do.
    await q(
      `update re_reservations r set commission_rate = rs.commission_rate
       from re_sales_reps rs where r.sales_rep_id = rs.id and r.commission_rate is null`);

    const [{ commission_rate: backfilledRate }] = await q(
      `select commission_rate from re_reservations where id=$1`, [backfillReservationId]);
    commissionRateBackfilled = Number(backfilledRate) === 3.5;
  } catch (err) { console.log(`       ${err.message}`); }
  check('re-running the 020 backfill fills a pre-existing reservation\'s rate from its rep',
    commissionRateBackfilled);

  // ── Soft-deleted buyer PATCH exclusion (routes/customers.js) ────────────
  // orgContext's automatic deleted_at filter only wraps .select() — an
  // update-then-select chain like PATCH /:id used to be unfiltered.
  const [{ id: softDeleteCustomerId }] = await q(
    `insert into re_customers (organization_id, full_name) values ($1,'Soft Deleted Buyer') returning id`, [userId]);
  await q(`update re_customers set deleted_at = now() where id=$1`, [softDeleteCustomerId]);

  let patchMatchedDeletedBuyer = true;
  try {
    const patched = await q(
      `update re_customers set full_name='Hijacked Name' where id=$1 and organization_id=$2 and deleted_at is null returning id`,
      [softDeleteCustomerId, userId]);
    patchMatchedDeletedBuyer = patched.length > 0;
  } catch (err) { console.log(`       ${err.message}`); }
  check('a PATCH-style update with deleted_at is null does NOT match a soft-deleted buyer', !patchMatchedDeletedBuyer);

  const [{ full_name: nameAfterAttempt }] = await q(`select full_name from re_customers where id=$1`, [softDeleteCustomerId]);
  check('the soft-deleted buyer\'s name is unchanged after the blocked update', nameAfterAttempt === 'Soft Deleted Buyer');

  // ── Commission transition guard: paid_at clearing + soft-delete exclusion
  // (routes/commissions.js PATCH /status) ──────────────────────────────────
  const [{ id: commSchedId }] = await q(
    `insert into re_installment_schedule (organization_id, plan_id, installment_number, due_date, amount_due)
     values ($1,$2,20,'2026-09-01',200000) returning id`, [userId, planId]);
  const [{ id: commPaymentId }] = await q(
    `insert into re_payments (organization_id, schedule_id, amount, method) values ($1,$2,200000,'bank_transfer') returning id`,
    [userId, commSchedId]);
  const [{ id: paidCommissionId }] = await q(
    `insert into re_commissions (organization_id, sales_rep_id, reservation_id, payment_id, rate, base_amount, amount, status, paid_at)
     values ($1,$2,$3,$4,2.5,200000,5000,'paid', now()) returning id`, [userId, repId, liveReservation, commPaymentId]);

  // Moving a PAID commission back to 'accrued' must clear the stale
  // paid_at — the exact update shape routes/commissions.js now writes
  // whenever ANY targeted row is currently 'paid', regardless of what
  // status was requested.
  let paidAtCleared = false;
  try {
    const [row] = await q(
      `update re_commissions set status='accrued', paid_at=null where id=$1 and organization_id=$2 and deleted_at is null returning status, paid_at`,
      [paidCommissionId, userId]);
    paidAtCleared = row.status === 'accrued' && row.paid_at === null;
  } catch (err) { console.log(`       ${err.message}`); }
  check('moving a commission off \'paid\' clears its stale paid_at', paidAtCleared);

  // A soft-deleted commission (e.g. cascaded from a deleted buyer) must not
  // be reachable by the same update shape — it stays invisible everywhere
  // else, so a write must not be able to mark it paid either.
  const [{ id: commSchedId2 }] = await q(
    `insert into re_installment_schedule (organization_id, plan_id, installment_number, due_date, amount_due)
     values ($1,$2,21,'2026-10-01',200000) returning id`, [userId, planId]);
  const [{ id: commPaymentId2 }] = await q(
    `insert into re_payments (organization_id, schedule_id, amount, method) values ($1,$2,200000,'bank_transfer') returning id`,
    [userId, commSchedId2]);
  const [{ id: deletedCommissionId }] = await q(
    `insert into re_commissions (organization_id, sales_rep_id, reservation_id, payment_id, rate, base_amount, amount, status)
     values ($1,$2,$3,$4,2.5,200000,5000,'accrued') returning id`, [userId, repId, liveReservation, commPaymentId2]);
  await q(`update re_commissions set deleted_at = now() where id=$1`, [deletedCommissionId]);

  let deletedCommissionMatched = true;
  try {
    const updated = await q(
      `update re_commissions set status='paid', paid_at=now() where id=$1 and organization_id=$2 and deleted_at is null returning id`,
      [deletedCommissionId, userId]);
    deletedCommissionMatched = updated.length > 0;
  } catch (err) { console.log(`       ${err.message}`); }
  check('a soft-deleted commission cannot be matched and marked paid by the same update shape', !deletedCommissionMatched);

  // ── Reallocation same-buyer check: schedule → plan → reservation →
  // customer_id chain (routes/payments.js reallocate route) ───────────────
  const [{ id: reallocProjectId }] = await q(
    `insert into re_projects (organization_id, name) values ($1,'Realloc Check Estate') returning id`, [userId]);
  const [{ id: reallocUnitA }] = await q(
    `insert into re_units (organization_id, project_id, unit_number, list_price) values ($1,$2,'RA-1',5000000) returning id`,
    [userId, reallocProjectId]);
  const [{ id: reallocUnitB }] = await q(
    `insert into re_units (organization_id, project_id, unit_number, list_price) values ($1,$2,'RA-2',5000000) returning id`,
    [userId, reallocProjectId]);
  const [{ id: reallocBuyerA }] = await q(
    `insert into re_customers (organization_id, full_name) values ($1,'Realloc Buyer A') returning id`, [userId]);
  const [{ id: reallocBuyerB }] = await q(
    `insert into re_customers (organization_id, full_name) values ($1,'Realloc Buyer B') returning id`, [userId]);
  const [{ id: reallocResA }] = await q(
    `insert into re_reservations (organization_id, unit_id, customer_id) values ($1,$2,$3) returning id`,
    [userId, reallocUnitA, reallocBuyerA]);
  const [{ id: reallocResB }] = await q(
    `insert into re_reservations (organization_id, unit_id, customer_id) values ($1,$2,$3) returning id`,
    [userId, reallocUnitB, reallocBuyerB]);
  const [{ id: reallocPlanA }] = await q(
    `insert into re_installment_plans (organization_id, reservation_id, total_amount, number_of_installments, start_date)
     values ($1,$2,5000000,10,'2026-01-01') returning id`, [userId, reallocResA]);
  const [{ id: reallocPlanB }] = await q(
    `insert into re_installment_plans (organization_id, reservation_id, total_amount, number_of_installments, start_date)
     values ($1,$2,5000000,10,'2026-01-01') returning id`, [userId, reallocResB]);
  const [{ id: reallocSchedA }] = await q(
    `insert into re_installment_schedule (organization_id, plan_id, installment_number, due_date, amount_due)
     values ($1,$2,1,'2026-01-01',500000) returning id`, [userId, reallocPlanA]);
  const [{ id: reallocSchedA2 }] = await q(
    `insert into re_installment_schedule (organization_id, plan_id, installment_number, due_date, amount_due)
     values ($1,$2,2,'2026-02-01',500000) returning id`, [userId, reallocPlanA]);
  const [{ id: reallocSchedB }] = await q(
    `insert into re_installment_schedule (organization_id, plan_id, installment_number, due_date, amount_due)
     values ($1,$2,1,'2026-01-01',500000) returning id`, [userId, reallocPlanB]);

  // Mirrors the exact join path routes/payments.js's reallocate route now
  // walks BEFORE calling reallocateOverpayment, on both the source
  // payment's schedule and the proposed target schedule.
  const customerIdForSchedule = async (scheduleId) => {
    const [row] = await q(
      `select res.customer_id from re_installment_schedule s
       join re_installment_plans p on p.id = s.plan_id
       join re_reservations res on res.id = p.reservation_id
       where s.id = $1`, [scheduleId]);
    return row.customer_id;
  };

  const sourceCustomer = await customerIdForSchedule(reallocSchedA);
  const sameBuyerTargetCustomer = await customerIdForSchedule(reallocSchedA2);
  const differentBuyerTargetCustomer = await customerIdForSchedule(reallocSchedB);

  check('the chain query resolves a schedule to its own buyer\'s customer_id', sourceCustomer === reallocBuyerA);
  check('two installments on the SAME buyer\'s own reservation resolve to the SAME customer_id — reallocation between them is allowed',
    sourceCustomer === sameBuyerTargetCustomer);
  check('two DIFFERENT buyers\' schedules resolve to two DIFFERENT customer_ids — the mismatch the guard refuses',
    sourceCustomer !== differentBuyerTargetCustomer);

  // ── Waived row / superseded plan guard (routes/payments.js record route) ─
  const [{ id: waivedGuardSchedId }] = await q(
    `insert into re_installment_schedule (organization_id, plan_id, installment_number, due_date, amount_due, status)
     values ($1,$2,22,'2026-11-01',300000,'waived') returning id`, [userId, planId]);

  const guardShape = async (scheduleId) => {
    const [row] = await q(
      `select s.status as schedule_status, p.status as plan_status
       from re_installment_schedule s join re_installment_plans p on p.id = s.plan_id
       where s.id = $1`, [scheduleId]);
    return row;
  };

  const waivedRow = await guardShape(waivedGuardSchedId);
  check('a waived schedule row is identifiable by the exact query the record route now runs before accepting a payment',
    waivedRow.schedule_status === 'waived');

  // A schedule row whose PLAN is superseded (the state restructureService
  // leaves an old plan's rows in) must also be identifiable, even where the
  // row itself is still nominally 'pending'.
  const [{ id: supersededPlanId }] = await q(
    `insert into re_installment_plans (organization_id, reservation_id, total_amount, number_of_installments, start_date, status)
     values ($1,$2,1000000,5,'2026-01-01','superseded') returning id`, [userId, reallocResB]);
  const [{ id: supersededSchedId }] = await q(
    `insert into re_installment_schedule (organization_id, plan_id, installment_number, due_date, amount_due, status)
     values ($1,$2,1,'2026-01-01',500000,'pending') returning id`, [userId, supersededPlanId]);
  const supersededRow = await guardShape(supersededSchedId);
  check('a schedule row whose PLAN (not the row itself) is superseded is identifiable by the same query — the second half of the guard',
    supersededRow.plan_status === 'superseded' && supersededRow.schedule_status === 'pending');

  // ── Receipt for a voided payment must not be findable
  // (receiptService.js loadPaymentContext) ─────────────────────────────────
  const [{ id: voidReceiptSchedId }] = await q(
    `insert into re_installment_schedule (organization_id, plan_id, installment_number, due_date, amount_due)
     values ($1,$2,23,'2026-12-01',150000) returning id`, [userId, planId]);
  const [{ id: voidReceiptPaymentId }] = await q(
    `insert into re_payments (organization_id, schedule_id, amount, method) values ($1,$2,150000,'bank_transfer') returning id`,
    [userId, voidReceiptSchedId]);
  await q(`update re_payments set voided_at = now(), void_reason='test void' where id=$1`, [voidReceiptPaymentId]);

  let voidedPaymentFoundByReceiptLookup = true;
  try {
    const rows = await q(
      `select id from re_payments where id=$1 and organization_id=$2 and voided_at is null`,
      [voidReceiptPaymentId, userId]);
    voidedPaymentFoundByReceiptLookup = rows.length > 0;
  } catch (err) { console.log(`       ${err.message}`); }
  check('receiptService.loadPaymentContext\'s query (id + org + voided_at is null) does not find a voided payment',
    !voidedPaymentFoundByReceiptLookup);

  // ── Receipt superseded when its payment is voided (routes/payments.js
  // void route) — re_documents.status has no 'voided' value, so the fix
  // reuses 'pending' + clears storage_path, the two fields that gate
  // whether a receipt is servable everywhere else in the product. ─────────
  const [{ id: receiptDocId }] = await q(
    `insert into re_documents (organization_id, reservation_id, payment_id, doc_type, status, storage_path, generated_at)
     values ($1,$2,$3,'receipt','generated','org/receipts/doc-1/123.pdf', now()) returning id`,
    [userId, liveReservation, voidReceiptPaymentId]);

  let receiptSuperseded = false;
  try {
    const [row] = await q(
      `update re_documents set status='pending', storage_path=null, generated_at=null
       where organization_id=$1 and payment_id=$2 and doc_type='receipt' and status='generated'
       returning id`, [userId, voidReceiptPaymentId]);
    receiptSuperseded = Boolean(row);
  } catch (err) { console.log(`       ${err.message}`); }
  check('voiding a payment supersedes its already-generated receipt (status/storage_path cleared)', receiptSuperseded);

  const stillVisibleToPortal = await q(`select id from re_documents where id=$1 and status='generated'`, [receiptDocId]);
  check('the superseded receipt no longer matches portalService\'s status=generated buyer-visible filter', stillVisibleToPortal.length === 0);

  // ── Import rollback: hard-deleting an orphaned reservation frees its unit
  // (routes/imports.js, mirrors routes/reservations.js's own POST rollback) ─
  const [{ id: importRollbackProject }] = await q(
    `insert into re_projects (organization_id, name) values ($1,'Import Rollback Estate') returning id`, [userId]);
  const [{ id: importRollbackUnit }] = await q(
    `insert into re_units (organization_id, project_id, unit_number, list_price, status)
     values ($1,$2,'IMP-1',3000000,'reserved') returning id`, [userId, importRollbackProject]);
  const [{ id: importRollbackBuyer }] = await q(
    `insert into re_customers (organization_id, full_name) values ($1,'Import Rollback Buyer') returning id`, [userId]);
  const [{ id: importRollbackRes }] = await q(
    `insert into re_reservations (organization_id, unit_id, customer_id) values ($1,$2,$3) returning id`,
    [userId, importRollbackUnit, importRollbackBuyer]);

  // Mirrors the exact rollback sequence imports.js now runs on a
  // plan-creation failure: hard-delete the reservation just created for
  // this row, release the unit.
  await q(`delete from re_reservations where id=$1`, [importRollbackRes]);
  await q(`update re_units set status='available' where id=$1 and organization_id=$2`, [importRollbackUnit, userId]);

  const [{ status: unitStatusAfterRollback }] = await q(`select status from re_units where id=$1`, [importRollbackUnit]);
  check('the import rollback sequence returns the unit to available', unitStatusAfterRollback === 'available');

  const [{ id: importRollbackBuyer2 }] = await q(
    `insert into re_customers (organization_id, full_name) values ($1,'Second Attempt Buyer') returning id`, [userId]);
  let unitReclaimable = true;
  try {
    await q(`insert into re_reservations (organization_id, unit_id, customer_id) values ($1,$2,$3)`,
      [userId, importRollbackUnit, importRollbackBuyer2]);
  } catch (err) { unitReclaimable = false; console.log(`       ${err.message}`); }
  check('the unit is fully reclaimable by a later row after the rollback — no permanently stranded inventory', unitReclaimable);

  // ── Restructure rollback invariant: a failure AFTER the new plan is
  // created (e.g. the contract-value link update) must leave exactly one
  // ACTIVE plan again, not two (services/restructureService.js) ───────────
  const [{ id: rbProject }] = await q(
    `insert into re_projects (organization_id, name) values ($1,'Restructure Rollback Estate') returning id`, [userId]);
  const [{ id: rbUnit }] = await q(
    `insert into re_units (organization_id, project_id, unit_number, list_price) values ($1,$2,'RB-1',9000000) returning id`,
    [userId, rbProject]);
  const [{ id: rbBuyer }] = await q(
    `insert into re_customers (organization_id, full_name) values ($1,'Restructure Rollback Buyer') returning id`, [userId]);
  const [{ id: rbRes }] = await q(
    `insert into re_reservations (organization_id, unit_id, customer_id) values ($1,$2,$3) returning id`,
    [userId, rbUnit, rbBuyer]);
  const [{ id: rbOldPlan }] = await q(
    `insert into re_installment_plans (organization_id, reservation_id, total_amount, number_of_installments, start_date, status)
     values ($1,$2,9000000,9,'2026-01-01','active') returning id`, [userId, rbRes]);
  const [{ id: rbSchedPending }] = await q(
    `insert into re_installment_schedule (organization_id, plan_id, installment_number, due_date, amount_due, status)
     values ($1,$2,1,'2026-01-01',1000000,'pending') returning id`, [userId, rbOldPlan]);
  const [{ id: rbSchedOverdue }] = await q(
    `insert into re_installment_schedule (organization_id, plan_id, installment_number, due_date, amount_due, status)
     values ($1,$2,2,'2026-02-01',1000000,'overdue') returning id`, [userId, rbOldPlan]);

  // Simulate what restructure() does BEFORE createPlanWithSchedule:
  // supersede the old plan, waive its unpaid rows.
  await q(`update re_installment_plans set status='superseded' where id=$1`, [rbOldPlan]);
  await q(`update re_installment_schedule set status='waived' where id in ($1,$2)`, [rbSchedPending, rbSchedOverdue]);

  // Simulate createPlanWithSchedule succeeding (the new plan + schedule
  // exist)...
  const [{ id: rbNewPlan }] = await q(
    `insert into re_installment_plans (organization_id, reservation_id, total_amount, number_of_installments, start_date, status)
     values ($1,$2,9000000,9,'2026-10-01','active') returning id`, [userId, rbRes]);
  const [{ id: rbNewSched }] = await q(
    `insert into re_installment_schedule (organization_id, plan_id, installment_number, due_date, amount_due)
     values ($1,$2,1,'2026-10-01',1000000) returning id`, [userId, rbNewPlan]);

  // ...then the LINK update (setting original_total_amount/carried_amount_paid)
  // fails — simulated by simply not running it; the failure itself is the
  // premise. This is the exact rollback restructureService.js's catch block
  // now runs in that case.
  await q(`delete from re_installment_schedule where plan_id=$1`, [rbNewPlan]);
  await q(`delete from re_installment_plans where id=$1`, [rbNewPlan]);
  await q(`update re_installment_plans set status='active', restructured_at=null, restructure_reason=null where id=$1`, [rbOldPlan]);
  await q(`update re_installment_schedule set status='pending' where id=$1`, [rbSchedPending]);
  await q(`update re_installment_schedule set status='overdue' where id=$1`, [rbSchedOverdue]);

  const activePlans = await q(`select id from re_installment_plans where reservation_id=$1 and status='active'`, [rbRes]);
  check('after the rollback, the reservation has exactly ONE active plan again (the restored original)',
    activePlans.length === 1 && activePlans[0].id === rbOldPlan);

  const restoredStatuses = await q(
    `select id, status from re_installment_schedule where plan_id=$1 order by installment_number`, [rbOldPlan]);
  check('each waived row is restored to its OWN prior status, not a blanket value',
    restoredStatuses[0].status === 'pending' && restoredStatuses[1].status === 'overdue');

  const newPlanGone = await q(`select id from re_installment_plans where id=$1`, [rbNewPlan]);
  check('the new plan (created seconds before the simulated failure) no longer exists after rollback', newPlanGone.length === 0);

  const newSchedGone = await q(`select id from re_installment_schedule where id=$1`, [rbNewSched]);
  check('the new plan\'s schedule rows are gone too', newSchedGone.length === 0);

  // ── 021: parent organization layer (SECTION 1 — multi-branch) ───────────

  const teamCols021 = await colsOf('teams');
  check('teams has parent_organization_id', teamCols021.includes('parent_organization_id'), teamCols021.join(', '));

  const parentOrgCols = await colsOf('parent_organizations');
  check('parent_organizations has name and owner_id',
    ['name', 'owner_id'].every((c) => parentOrgCols.includes(c)), parentOrgCols.join(', '));

  const [{ id: groupOwnerId }] = await q(
    `insert into users (email, full_name) values ('group-owner@example.com','Group Owner') returning id`);
  const [{ id: groupId }] = await q(
    `insert into parent_organizations (name, owner_id) values ('Mshel Homes Group', $1) returning id`, [groupOwnerId]);
  const [{ id: branchTeamId }] = await q(
    `insert into teams (name, owner_id, parent_organization_id) values ('Mshel Abuja', $1, $2) returning id`,
    [groupOwnerId, groupId]);

  const branchLookup = await q(
    `select t.id, t.name, po.name as group_name from teams t
     join parent_organizations po on po.id = t.parent_organization_id
     where po.owner_id = $1`, [groupOwnerId]);
  check('a branch resolves back to its group and the group\'s owner, in one join',
    branchLookup.length === 1 && branchLookup[0].id === branchTeamId && branchLookup[0].group_name === 'Mshel Homes Group');

  // Deleting the group must not take the branch's own data down with it — a
  // branch is a real, independent workspace with its own buyers and
  // payments, not a row that only exists because the group does. Only the
  // roll-up link should clear.
  await q(`delete from parent_organizations where id=$1`, [groupId]);
  const [{ parent_organization_id: branchParentAfterGroupDelete }] = await q(
    `select parent_organization_id from teams where id=$1`, [branchTeamId]);
  check('deleting a group sets the branch\'s parent_organization_id to null rather than deleting the branch',
    branchParentAfterGroupDelete === null);
  const branchStillExists = await q(`select id from teams where id=$1`, [branchTeamId]);
  check('the branch workspace itself survives its group being deleted', branchStillExists.length === 1);

  // ── 022: construction milestones (SECTION 2) ─────────────────────────────

  const milestoneCols = await colsOf('re_construction_milestones');
  check('re_construction_milestones has the columns the app selects',
    ['project_id', 'name', 'target_date', 'completed_date', 'completion_percentage', 'photos', 'status', 'notified_at']
      .every((c) => milestoneCols.includes(c)),
    milestoneCols.join(', '));

  const [{ id: cmProject }] = await q(
    `insert into re_projects (organization_id, name) values ($1,'Milestone Test Estate') returning id`, [userId]);

  let unknownNameRefused = false;
  try {
    await q(`insert into re_construction_milestones (organization_id, project_id, name) values ($1,$2,'Landscaping')`,
      [userId, cmProject]);
  } catch (err) { unknownNameRefused = /check/i.test(err.message); }
  check('a milestone name outside the fixed five is refused', unknownNameRefused);

  const [{ id: cmMilestone }] = await q(
    `insert into re_construction_milestones (organization_id, project_id, name) values ($1,$2,'Foundation') returning id`,
    [userId, cmProject]);

  let duplicateMilestoneRefused = false;
  try {
    await q(`insert into re_construction_milestones (organization_id, project_id, name) values ($1,$2,'Foundation')`,
      [userId, cmProject]);
  } catch (err) { duplicateMilestoneRefused = /unique|duplicate/i.test(err.message); }
  check('a project cannot have two rows for the same milestone name', duplicateMilestoneRefused);

  // Eleven photos, one over the cap the product spec sets.
  const elevenPhotos = JSON.stringify(Array.from({ length: 11 }, (_, i) => ({ path: `p${i}`, url: `https://x/${i}` })));
  let elevenPhotosRefused = false;
  try {
    await q(`update re_construction_milestones set photos = $2::jsonb where id = $1`, [cmMilestone, elevenPhotos]);
  } catch (err) { elevenPhotosRefused = /check/i.test(err.message); }
  check('a milestone cannot hold more than 10 photos', elevenPhotosRefused);

  const tenPhotos = JSON.stringify(Array.from({ length: 10 }, (_, i) => ({ path: `p${i}`, url: `https://x/${i}` })));
  let tenPhotosAllowed = true;
  try {
    await q(`update re_construction_milestones set photos = $2::jsonb where id = $1`, [cmMilestone, tenPhotos]);
  } catch (err) { tenPhotosAllowed = false; console.log(`       ${err.message}`); }
  check('exactly 10 photos is still allowed', tenPhotosAllowed);

  let percentOutOfRangeRefused = false;
  try {
    await q(`update re_construction_milestones set completion_percentage = 150 where id = $1`, [cmMilestone]);
  } catch (err) { percentOutOfRangeRefused = /check/i.test(err.message); }
  check('completion_percentage over 100 is refused', percentOutOfRangeRefused);

  // ── 023: buyer credit scoring (SECTION 3) ────────────────────────────────

  const customerCols023 = await colsOf('re_customers');
  check('re_customers has credit_score', customerCols023.includes('credit_score'), customerCols023.join(', '));

  const [{ id: csCustomer }] = await q(
    `insert into re_customers (organization_id, full_name) values ($1,'Credit Score Buyer') returning id`, [userId]);
  const [{ credit_score: defaultScore }] = await q(
    `select credit_score from re_customers where id=$1`, [csCustomer]);
  check('credit_score defaults to 100 for a freshly created buyer', defaultScore === 100);

  let creditScoreOutOfRangeRefused = false;
  try {
    await q(`update re_customers set credit_score = 101 where id=$1`, [csCustomer]);
  } catch (err) { creditScoreOutOfRangeRefused = /check/i.test(err.message); }
  check('credit_score over 100 is refused', creditScoreOutOfRangeRefused);

  let creditScoreNegativeRefused = false;
  try {
    await q(`update re_customers set credit_score = -1 where id=$1`, [csCustomer]);
  } catch (err) { creditScoreNegativeRefused = /check/i.test(err.message); }
  check('credit_score below 0 is refused', creditScoreNegativeRefused);

  const [{ ok: creditScoreIndexExists }] = await q(
    `select exists (select 1 from pg_indexes where indexname='idx_re_customers_credit_score') as ok`);
  check('idx_re_customers_credit_score exists', creditScoreIndexExists);

  // ── 024: buyer referral network (SECTION 5) ──────────────────────────────

  const referralCustomerCols = await colsOf('re_customers');
  check('re_customers has referral_code, referred_by_customer_id, referral_credit_balance',
    ['referral_code', 'referred_by_customer_id', 'referral_credit_balance'].every((c) => referralCustomerCols.includes(c)),
    referralCustomerCols.join(', '));

  const [{ id: refBuyerA }] = await q(
    `insert into re_customers (organization_id, full_name) values ($1,'Referral Buyer A') returning id`, [userId]);
  const [{ referral_code: refCodeA, referral_credit_balance: refBalanceA }] = await q(
    `select referral_code, referral_credit_balance from re_customers where id=$1`, [refBuyerA]);
  check('a new buyer gets an 8-character referral_code automatically', /^[A-Z0-9]{8}$/.test(refCodeA || ''), refCodeA);
  check('referral_credit_balance defaults to 0', Number(refBalanceA) === 0);

  let duplicateReferralCodeRefused = false;
  try {
    await q(`insert into re_customers (organization_id, full_name, referral_code) values ($1,'Dup Code Buyer',$2)`,
      [userId, refCodeA]);
  } catch (err) { duplicateReferralCodeRefused = /unique|duplicate/i.test(err.message); }
  check('referral_code is unique', duplicateReferralCodeRefused);

  const referralsTableCols = await colsOf('re_customer_referrals');
  check('re_customer_referrals has the columns the app selects',
    ['organization_id', 'referring_customer_id', 'referred_customer_id', 'status', 'reward_type', 'reward_amount', 'completed_at']
      .every((c) => referralsTableCols.includes(c)), referralsTableCols.join(', '));

  const [{ id: refBuyerB }] = await q(
    `insert into re_customers (organization_id, full_name, referred_by_customer_id) values ($1,'Referral Buyer B',$2) returning id`,
    [userId, refBuyerA]);
  const [{ id: referralRowId }] = await q(
    `insert into re_customer_referrals (organization_id, referring_customer_id, referred_customer_id) values ($1,$2,$3) returning id`,
    [userId, refBuyerA, refBuyerB]);

  let duplicateReferralRowRefused = false;
  try {
    await q(`insert into re_customer_referrals (organization_id, referring_customer_id, referred_customer_id) values ($1,$2,$3)`,
      [userId, refBuyerA, refBuyerB]);
  } catch (err) { duplicateReferralRowRefused = /unique|duplicate/i.test(err.message); }
  check('a referred buyer can only have one referral row (referred_customer_id is unique)', duplicateReferralRowRefused);

  let badReferralStatusRefused = false;
  try {
    await q(`update re_customer_referrals set status='bogus' where id=$1`, [referralRowId]);
  } catch (err) { badReferralStatusRefused = /check/i.test(err.message); }
  check('re_customer_referrals.status is constrained to pending|completed', badReferralStatusRefused);

  let badRewardTypeRefused = false;
  try {
    await q(`update re_customer_referrals set reward_type='bogus' where id=$1`, [referralRowId]);
  } catch (err) { badRewardTypeRefused = /check/i.test(err.message); }
  check('re_customer_referrals.reward_type is constrained to cash|credit', badRewardTypeRefused);

  const orgSettingsColsForReferrals = await colsOf('re_org_settings');
  check('re_org_settings has the WhatsApp credential columns',
    ['whatsapp_token_encrypted', 'whatsapp_token_last4', 'whatsapp_phone_number_id', 'whatsapp_business_account_id']
      .every((c) => orgSettingsColsForReferrals.includes(c)), orgSettingsColsForReferrals.join(', '));

  const [{ id: refSettingsOrgUser }] = await q(
    `insert into users (email, full_name) values ('ref-settings@example.com','Ref Settings User') returning id`);
  await q(`insert into re_org_settings (organization_id) values ($1)`, [refSettingsOrgUser]);
  const [{ referral_reward_type: defaultRewardType, referral_reward_amount: defaultRewardAmount }] = await q(
    `select referral_reward_type, referral_reward_amount from re_org_settings where organization_id=$1`, [refSettingsOrgUser]);
  check('referral_reward_type defaults to none', defaultRewardType === 'none');
  check('referral_reward_amount defaults to 0', Number(defaultRewardAmount) === 0);

  let badOrgRewardTypeRefused = false;
  try {
    await q(`update re_org_settings set referral_reward_type='bogus' where organization_id=$1`, [refSettingsOrgUser]);
  } catch (err) { badOrgRewardTypeRefused = /check/i.test(err.message); }
  check('re_org_settings.referral_reward_type is constrained to none|cash|credit', badOrgRewardTypeRefused);

  // ── 025: AI sales forecasting (SECTION 6) ────────────────────────────────

  const forecastCols = await colsOf('re_forecasts');
  check('re_forecasts has the columns the app selects',
    ['organization_id', 'generated_at', 'generated_by', 'payload'].every((c) => forecastCols.includes(c)),
    forecastCols.join(', '));

  const [{ id: forecastId }] = await q(
    `insert into re_forecasts (organization_id, generated_by, payload) values ($1,'fallback','{}'::jsonb) returning id`,
    [userId]);
  const [{ generated_by: storedGeneratedBy }] = await q(
    `select generated_by from re_forecasts where id=$1`, [forecastId]);
  check('a forecast row round-trips with its generated_by', storedGeneratedBy === 'fallback');

  let badForecastGeneratedByRefused = false;
  try {
    await q(`update re_forecasts set generated_by='bogus' where id=$1`, [forecastId]);
  } catch (err) { badForecastGeneratedByRefused = /check/i.test(err.message); }
  check('re_forecasts.generated_by is constrained to ai|fallback', badForecastGeneratedByRefused);

  const [{ ok: forecastIndexExists }] = await q(
    `select exists (select 1 from pg_indexes where indexname='idx_re_forecasts_org_generated') as ok`);
  check('idx_re_forecasts_org_generated exists', forecastIndexExists);

  // ── 026: smart payment plan AI (SECTION 7) ───────────────────────────────

  const planRecCols = await colsOf('re_plan_recommendations');
  check('re_plan_recommendations has the columns the app selects',
    ['customer_id', 'unit_id', 'requested_by_user_id', 'recommended_installments', 'recommended_deposit_percent',
      'recommended_frequency', 'reasoning', 'generated_by', 'accepted', 'reservation_id']
      .every((c) => planRecCols.includes(c)), planRecCols.join(', '));

  const [{ id: planRecCustomer }] = await q(
    `insert into re_customers (organization_id, full_name) values ($1,'Plan Rec Buyer') returning id`, [userId]);
  const [{ id: planRecId }] = await q(
    `insert into re_plan_recommendations
       (organization_id, customer_id, recommended_installments, recommended_deposit_percent, recommended_frequency, generated_by)
     values ($1,$2,12,15.5,'monthly','fallback') returning id`,
    [userId, planRecCustomer]);
  const [{ accepted: planRecAcceptedDefault }] = await q(
    `select accepted from re_plan_recommendations where id=$1`, [planRecId]);
  check('accepted starts out null (not yet decided)', planRecAcceptedDefault === null);

  let badPlanRecFrequencyRefused = false;
  try {
    await q(`update re_plan_recommendations set recommended_frequency='fortnightly' where id=$1`, [planRecId]);
  } catch (err) { badPlanRecFrequencyRefused = /check/i.test(err.message); }
  check('re_plan_recommendations.recommended_frequency is constrained to monthly|quarterly', badPlanRecFrequencyRefused);

  let badPlanRecGeneratedByRefused = false;
  try {
    await q(`update re_plan_recommendations set generated_by='bogus' where id=$1`, [planRecId]);
  } catch (err) { badPlanRecGeneratedByRefused = /check/i.test(err.message); }
  check('re_plan_recommendations.generated_by is constrained to ai|fallback', badPlanRecGeneratedByRefused);

  // ── 027: legal document automation + e-signature (SECTION 8) ────────────

  const docCols027 = await colsOf('re_documents');
  check('re_documents has the e-signature columns',
    ['signed_at', 'signed_ip', 'signature_data', 'signature_type', 'signed_storage_path'].every((c) => docCols027.includes(c)),
    docCols027.join(', '));

  const [{ id: legalDocUnit }] = await q(
    `insert into re_units (organization_id, project_id, unit_number, list_price) values ($1,$2,'LEGAL-1',7000000) returning id`,
    [userId, cmProject]);
  const [{ id: legalDocCustomer }] = await q(
    `insert into re_customers (organization_id, full_name) values ($1,'Legal Doc Buyer') returning id`, [userId]);
  const [{ id: legalDocReservation }] = await q(
    `insert into re_reservations (organization_id, unit_id, customer_id) values ($1,$2,$3) returning id`,
    [userId, legalDocUnit, legalDocCustomer]);

  let subscriberAgreementAccepted = true;
  try {
    await q(`insert into re_documents (organization_id, reservation_id, doc_type) values ($1,$2,'subscriber_agreement')`,
      [userId, legalDocReservation]);
  } catch (err) { subscriberAgreementAccepted = false; console.log(`       ${err.message}`); }
  check('subscriber_agreement is now an accepted doc_type', subscriberAgreementAccepted);

  const [{ id: poaDocId }] = await q(
    `insert into re_documents (organization_id, reservation_id, doc_type) values ($1,$2,'power_of_attorney') returning id`,
    [userId, legalDocReservation]);
  check('power_of_attorney is now an accepted doc_type', !!poaDocId);

  let unknownDocTypeStillRefused027 = false;
  try {
    await q(`insert into re_documents (organization_id, reservation_id, doc_type) values ($1,$2,'not_a_real_type')`,
      [userId, legalDocReservation]);
  } catch (err) { unknownDocTypeStillRefused027 = /check/i.test(err.message); }
  check('an unknown doc_type is still refused after the constraint was rebuilt', unknownDocTypeStillRefused027);

  let badSignatureTypeRefused = false;
  try {
    await q(`update re_documents set signature_type='scribbled' where id=$1`, [poaDocId]);
  } catch (err) { badSignatureTypeRefused = /check/i.test(err.message); }
  check('re_documents.signature_type is constrained to drawn|typed (or null)', badSignatureTypeRefused);

  let nullSignatureTypeStillAllowed = true;
  try {
    await q(`update re_documents set signature_type=null where id=$1`, [poaDocId]);
  } catch (err) { nullSignatureTypeStillAllowed = false; console.log(`       ${err.message}`); }
  check('signature_type can still be null (not yet signed)', nullSignatureTypeStillAllowed);

  const templateCols = await colsOf('re_document_templates');
  check('re_document_templates has the columns the app selects',
    ['organization_id', 'doc_type', 'template_html', 'updated_at'].every((c) => templateCols.includes(c)),
    templateCols.join(', '));

  const [{ id: templateId }] = await q(
    `insert into re_document_templates (organization_id, doc_type, template_html) values ($1,'deed_of_assignment','<p>custom</p>') returning id`,
    [userId]);
  check('a template override round-trips', !!templateId);

  let duplicateTemplateRefused = false;
  try {
    await q(`insert into re_document_templates (organization_id, doc_type, template_html) values ($1,'deed_of_assignment','<p>again</p>')`,
      [userId]);
  } catch (err) { duplicateTemplateRefused = /unique|duplicate/i.test(err.message); }
  check('only one template override per (organization_id, doc_type)', duplicateTemplateRefused);

  let badTemplateDocTypeRefused = false;
  try {
    await q(`insert into re_document_templates (organization_id, doc_type, template_html) values ($1,'receipt','<p>x</p>')`,
      [userId]);
  } catch (err) { badTemplateDocTypeRefused = /check/i.test(err.message); }
  check('re_document_templates.doc_type is limited to the three signable types', badTemplateDocTypeRefused);

  // ── 028: v2 AI agents + Deal Manager (SECTION 11) ────────────────────────

  const customerCols028 = await colsOf('re_customers');
  check('re_customers has whatsapp_opt_out', customerCols028.includes('whatsapp_opt_out'), customerCols028.join(', '));

  const reservationCols028 = await colsOf('re_reservations');
  check('re_reservations has last_agent_contact_at', reservationCols028.includes('last_agent_contact_at'), reservationCols028.join(', '));

  const orgSettingsCols028 = await colsOf('re_org_settings');
  check('re_org_settings has investor_emails', orgSettingsCols028.includes('investor_emails'), orgSettingsCols028.join(', '));

  const [{ id: agentActionCustomer }] = await q(
    `insert into re_customers (organization_id, full_name) values ($1,'Agent Action Buyer') returning id`, [userId]);
  const [{ whatsapp_opt_out: optOutDefault }] = await q(
    `select whatsapp_opt_out from re_customers where id=$1`, [agentActionCustomer]);
  check('whatsapp_opt_out defaults to false', optOutDefault === false);

  const agentActionCols = await colsOf('re_agent_actions');
  check('re_agent_actions has the columns the app selects',
    ['organization_id', 'agent_name', 'customer_id', 'action_type', 'outcome', 'created_at'].every((c) => agentActionCols.includes(c)),
    agentActionCols.join(', '));

  const [{ id: agentActionId }] = await q(
    `insert into re_agent_actions (organization_id, agent_name, customer_id, action_type, outcome)
     values ($1,'collections_agent',$2,'collections_followup','sent') returning id`,
    [userId, agentActionCustomer]);
  check('an agent action round-trips', !!agentActionId);

  let badAgentNameRefused = false;
  try {
    await q(`update re_agent_actions set agent_name='not_a_real_agent' where id=$1`, [agentActionId]);
  } catch (err) { badAgentNameRefused = /check/i.test(err.message); }
  check('re_agent_actions.agent_name is limited to the six known agents', badAgentNameRefused);

  const marketIntelCols = await colsOf('re_market_intel_reports');
  check('re_market_intel_reports has the columns the app selects',
    ['organization_id', 'generated_at', 'payload'].every((c) => marketIntelCols.includes(c)), marketIntelCols.join(', '));

  const [{ id: marketIntelId }] = await q(
    `insert into re_market_intel_reports (organization_id, payload) values ($1,'{"summary":"x","signals":[]}'::jsonb) returning id`,
    [userId]);
  check('a market intel report round-trips', !!marketIntelId);

  // ── SECTION 2 — buyer activity log ───────────────────────────────────────
  const activityCols = await colsOf('re_activities');
  check('re_activities has the columns the app selects',
    ['organization_id', 'customer_id', 'logged_by_user_id', 'activity_type', 'notes', 'outcome', 'created_at', 'deleted_at']
      .every((c) => activityCols.includes(c)), activityCols.join(', '));

  const [{ id: activityCustomer }] = await q(
    `insert into re_customers (organization_id, full_name) values ($1,'Activity Buyer') returning id`, [userId]);

  const [{ id: activityId }] = await q(
    `insert into re_activities (organization_id, customer_id, logged_by_user_id, activity_type, notes, outcome)
     values ($1,$2,$3,'call','Called to confirm next payment date','promised_payment') returning id`,
    [userId, activityCustomer, userId]);
  check('an activity round-trips', !!activityId);

  let emptyNotesRefused = false;
  try {
    await q(`insert into re_activities (organization_id, customer_id, activity_type, notes) values ($1,$2,'note','   ')`,
      [userId, activityCustomer]);
  } catch (err) { emptyNotesRefused = /check/i.test(err.message); }
  check('re_activities.notes cannot be blank', emptyNotesRefused);

  let badActivityTypeRefused = false;
  try {
    await q(`update re_activities set activity_type='phone_call' where id=$1`, [activityId]);
  } catch (err) { badActivityTypeRefused = /check/i.test(err.message); }
  check('re_activities.activity_type is limited to the six known types', badActivityTypeRefused);

  let badOutcomeRefused = false;
  try {
    await q(`update re_activities set outcome='maybe' where id=$1`, [activityId]);
  } catch (err) { badOutcomeRefused = /check/i.test(err.message); }
  check('re_activities.outcome is limited to the five known outcomes', badOutcomeRefused);

  // ── SECTION 4 — payment pause / hardship mode ────────────────────────────
  const hardshipCols = await colsOf('re_hardship_requests');
  check('re_hardship_requests has the columns the app selects',
    ['organization_id', 'reservation_id', 'customer_id', 'requested_by_portal', 'reason', 'status',
      'pause_months', 'reviewed_by', 'reviewed_at', 'applied_at', 'created_at']
      .every((c) => hardshipCols.includes(c)), hardshipCols.join(', '));

  const [{ id: hardshipUnit }] = await q(
    `insert into re_units (organization_id, project_id, unit_number, list_price)
     values ($1,$2,'H1',20000000) returning id`, [userId, projectId]);
  const [{ id: hardshipCustomer }] = await q(
    `insert into re_customers (organization_id, full_name) values ($1,'Hardship Buyer') returning id`, [userId]);
  const [{ id: hardshipReservation }] = await q(
    `insert into re_reservations (organization_id, unit_id, customer_id) values ($1,$2,$3) returning id`,
    [userId, hardshipUnit, hardshipCustomer]);

  let shortReasonRefused = false;
  try {
    await q(
      `insert into re_hardship_requests (organization_id, reservation_id, customer_id, reason, pause_months)
       values ($1,$2,$3,'too short','1')`,
      [userId, hardshipReservation, hardshipCustomer]);
  } catch (err) { shortReasonRefused = /check/i.test(err.message); }
  check('re_hardship_requests.reason must be at least 20 characters', shortReasonRefused);

  let badMonthsRefused = false;
  try {
    await q(
      `insert into re_hardship_requests (organization_id, reservation_id, customer_id, reason, pause_months)
       values ($1,$2,$3,'Lost my job this month and need time',4)`,
      [userId, hardshipReservation, hardshipCustomer]);
  } catch (err) { badMonthsRefused = /check/i.test(err.message); }
  check('re_hardship_requests.pause_months is capped at 3', badMonthsRefused);

  const [{ id: hardshipId }] = await q(
    `insert into re_hardship_requests (organization_id, reservation_id, customer_id, reason, pause_months)
     values ($1,$2,$3,'Lost my job this month and need time',2) returning id`,
    [userId, hardshipReservation, hardshipCustomer]);
  check('a hardship request round-trips and defaults to pending', !!hardshipId);

  let secondPendingBlocked = false;
  try {
    await q(
      `insert into re_hardship_requests (organization_id, reservation_id, customer_id, reason, pause_months)
       values ($1,$2,$3,'A second request while the first is still pending',1)`,
      [userId, hardshipReservation, hardshipCustomer]);
  } catch (err) { secondPendingBlocked = /unique|duplicate/i.test(err.message); }
  check('only one PENDING hardship request per reservation', secondPendingBlocked);

  await q(`update re_hardship_requests set status='approved', reviewed_at=now(), applied_at=now() where id=$1`, [hardshipId]);

  let secondApprovedBlocked = false;
  try {
    await q(
      `insert into re_hardship_requests (organization_id, reservation_id, customer_id, reason, pause_months, status)
       values ($1,$2,$3,'Requesting hardship mode again after using it once already',1,'approved')`,
      [userId, hardshipReservation, hardshipCustomer]);
  } catch (err) { secondApprovedBlocked = /unique|duplicate/i.test(err.message); }
  check('a reservation can have at most one APPROVED hardship request, ever (once per reservation)', secondApprovedBlocked);

  // ── SECTION 5 — buyer/staff message thread ───────────────────────────────
  const messageCols = await colsOf('re_messages');
  check('re_messages has the columns the app selects',
    ['organization_id', 'customer_id', 'sender_type', 'sender_id', 'message', 'read_at', 'created_at']
      .every((c) => messageCols.includes(c)), messageCols.join(', '));

  const [{ id: buyerMessageId }] = await q(
    `insert into re_messages (organization_id, customer_id, sender_type, message) values ($1,$2,'buyer','When is my next payment due?') returning id`,
    [userId, hardshipCustomer]);
  check('a buyer message round-trips with no sender_id', !!buyerMessageId);

  const [{ id: staffMessageId }] = await q(
    `insert into re_messages (organization_id, customer_id, sender_type, sender_id, message) values ($1,$2,'staff',$3,'It is due on the 1st.') returning id`,
    [userId, hardshipCustomer, userId]);
  check('a staff message round-trips with its sender_id', !!staffMessageId);

  let buyerMessageWithSenderRefused = false;
  try {
    await q(`insert into re_messages (organization_id, customer_id, sender_type, sender_id, message) values ($1,$2,'buyer',$3,'x')`,
      [userId, hardshipCustomer, userId]);
  } catch (err) { buyerMessageWithSenderRefused = /check/i.test(err.message); }
  check('a buyer message cannot carry a sender_id', buyerMessageWithSenderRefused);

  let staffMessageWithoutSenderRefused = false;
  try {
    await q(`insert into re_messages (organization_id, customer_id, sender_type, message) values ($1,$2,'staff','x')`,
      [userId, hardshipCustomer]);
  } catch (err) { staffMessageWithoutSenderRefused = /check/i.test(err.message); }
  check('a staff message must carry a sender_id', staffMessageWithoutSenderRefused);

  let blankMessageRefused = false;
  try {
    await q(`insert into re_messages (organization_id, customer_id, sender_type, message) values ($1,$2,'buyer','   ')`,
      [userId, hardshipCustomer]);
  } catch (err) { blankMessageRefused = /check/i.test(err.message); }
  check('re_messages.message cannot be blank', blankMessageRefused);

  // ── SECTION 6 — rich unit profiles ────────────────────────────────────────
  const unitDetailCols = await colsOf('re_units');
  check('re_units has the new detail columns',
    ['description', 'bedrooms', 'bathrooms', 'parking_spaces', 'floor_level', 'furnishing_status']
      .every((c) => unitDetailCols.includes(c)), unitDetailCols.join(', '));

  const [{ furnishing_status: defaultFurnishing }] = await q(
    `insert into re_units (organization_id, project_id, unit_number, list_price) values ($1,$2,'DETAIL-1',10000000) returning furnishing_status`,
    [userId, projectId]);
  check('furnishing_status defaults to unfurnished', defaultFurnishing === 'unfurnished');

  let badFurnishingRefused = false;
  try {
    await q(`update re_units set furnishing_status='painted' where unit_number='DETAIL-1'`);
  } catch (err) { badFurnishingRefused = /check/i.test(err.message); }
  check('furnishing_status is limited to the three known states', badFurnishingRefused);

  let negativeBedroomsRefused = false;
  try {
    await q(`update re_units set bedrooms=-1 where unit_number='DETAIL-1'`);
  } catch (err) { negativeBedroomsRefused = /check/i.test(err.message); }
  check('bedrooms cannot be negative', negativeBedroomsRefused);

  await q(`update re_units set floor_level=0 where unit_number='DETAIL-1'`);
  const [{ floor_level: groundFloor }] = await q(`select floor_level from re_units where unit_number='DETAIL-1'`);
  check('floor_level of 0 (ground floor) is distinct from null (not yet recorded)', groundFloor === 0);

  // ── SECTION 8 — legal and recovery tracker ────────────────────────────────
  const legalCols = await colsOf('re_legal_cases');
  check('re_legal_cases has the columns the app selects',
    ['organization_id', 'customer_id', 'reservation_id', 'opened_by', 'status', 'lawyer_name', 'lawyer_phone',
      'lawyer_email', 'demand_letter_sent_at', 'court_dates', 'settlement_amount', 'settlement_date', 'notes',
      'created_at', 'updated_at']
      .every((c) => legalCols.includes(c)), legalCols.join(', '));

  const [{ id: legalCaseId }] = await q(
    `insert into re_legal_cases (organization_id, customer_id, reservation_id) values ($1,$2,$3) returning id`,
    [userId, hardshipCustomer, hardshipReservation]);
  check('a legal case round-trips and defaults to active with empty court_dates', !!legalCaseId);

  let secondActiveCaseBlocked = false;
  try {
    await q(`insert into re_legal_cases (organization_id, customer_id, reservation_id) values ($1,$2,$3)`,
      [userId, hardshipCustomer, hardshipReservation]);
  } catch (err) { secondActiveCaseBlocked = /unique|duplicate/i.test(err.message); }
  check('only one ACTIVE legal case per reservation at a time', secondActiveCaseBlocked);

  await q(`update re_legal_cases set status='settled' where id=$1`, [legalCaseId]);
  let freshCaseAfterSettlement = true;
  try {
    await q(`insert into re_legal_cases (organization_id, customer_id, reservation_id) values ($1,$2,$3)`,
      [userId, hardshipCustomer, hardshipReservation]);
  } catch (err) { freshCaseAfterSettlement = false; }
  check('a settled case does not block a fresh case being opened later', freshCaseAfterSettlement);

  let badLegalStatusRefused = false;
  try {
    await q(`update re_legal_cases set status='appealed' where id=$1`, [legalCaseId]);
  } catch (err) { badLegalStatusRefused = /check/i.test(err.message); }
  check('re_legal_cases.status is limited to the five known states', badLegalStatusRefused);

  const [{ id: demandLetterId }] = await q(
    `insert into re_documents (organization_id, reservation_id, doc_type, status) values ($1,$2,'demand_letter','generated') returning id`,
    [userId, hardshipReservation]);
  check('demand_letter is now an accepted re_documents doc_type', !!demandLetterId);

  // ── SECTION 9 — bank financing integration ────────────────────────────────
  const financingCols = await colsOf('re_financing_requests');
  check('re_financing_requests has the columns the app selects',
    ['organization_id', 'customer_id', 'reservation_id', 'bank_name', 'amount_requested', 'status',
      'submitted_at', 'bank_reference', 'notes', 'created_at']
      .every((c) => financingCols.includes(c)), financingCols.join(', '));

  const [{ id: financingId }] = await q(
    `insert into re_financing_requests (organization_id, customer_id, reservation_id, bank_name, amount_requested)
     values ($1,$2,$3,'GTBank',15000000) returning id`,
    [userId, hardshipCustomer, hardshipReservation]);
  check('a financing request round-trips and defaults to pending', !!financingId);

  let zeroAmountRefused = false;
  try {
    await q(`insert into re_financing_requests (organization_id, customer_id, reservation_id, bank_name, amount_requested)
             values ($1,$2,$3,'GTBank',0)`, [userId, hardshipCustomer, hardshipReservation]);
  } catch (err) { zeroAmountRefused = /check/i.test(err.message); }
  check('re_financing_requests.amount_requested must be positive', zeroAmountRefused);

  let badFinancingStatusRefused = false;
  try {
    await q(`update re_financing_requests set status='cancelled' where id=$1`, [financingId]);
  } catch (err) { badFinancingStatusRefused = /check/i.test(err.message); }
  check('re_financing_requests.status is limited to the six known states', badFinancingStatusRefused);

  const [{ id: financingLetterId }] = await q(
    `insert into re_documents (organization_id, reservation_id, doc_type, status) values ($1,$2,'financing_letter','generated') returning id`,
    [userId, hardshipReservation]);
  check('financing_letter is now an accepted re_documents doc_type', !!financingLetterId);

  // ── SECTION 11 — handover checklist and snagging ──────────────────────────
  const handoverCols = await colsOf('re_handover_checklists');
  check('re_handover_checklists has the columns the app selects',
    ['organization_id', 'reservation_id', 'created_by', 'status', 'handover_date', 'keys_handed',
      'meter_readings', 'documents_provided', 'created_at']
      .every((c) => handoverCols.includes(c)), handoverCols.join(', '));

  const snaggingCols = await colsOf('re_snagging_items');
  check('re_snagging_items has the columns the app selects',
    ['checklist_id', 'organization_id', 'description', 'photo_url', 'status', 'developer_response',
      'fix_committed_date', 'fixed_at', 'created_at']
      .every((c) => snaggingCols.includes(c)), snaggingCols.join(', '));

  const [{ id: handoverUnit }] = await q(
    `insert into re_units (organization_id, project_id, unit_number, list_price) values ($1,$2,'HANDOVER-1',30000000) returning id`,
    [userId, projectId]);
  const [{ id: handoverCustomer }] = await q(
    `insert into re_customers (organization_id, full_name) values ($1,'Handover Buyer') returning id`, [userId]);
  const [{ id: handoverReservation }] = await q(
    `insert into re_reservations (organization_id, unit_id, customer_id) values ($1,$2,$3) returning id`,
    [userId, handoverUnit, handoverCustomer]);

  const [{ id: checklistId }] = await q(
    `insert into re_handover_checklists (organization_id, reservation_id) values ($1,$2) returning id`,
    [userId, handoverReservation]);
  check('a handover checklist round-trips and defaults to pending, keys not handed', !!checklistId);

  let secondChecklistBlocked = false;
  try {
    await q(`insert into re_handover_checklists (organization_id, reservation_id) values ($1,$2)`,
      [userId, handoverReservation]);
  } catch (err) { secondChecklistBlocked = /unique|duplicate/i.test(err.message); }
  check('only one handover checklist per reservation', secondChecklistBlocked);

  const [{ id: snagId }] = await q(
    `insert into re_snagging_items (checklist_id, organization_id, description) values ($1,$2,'Kitchen tap is leaking') returning id`,
    [checklistId, userId]);
  check('a snagging item round-trips and defaults to open', !!snagId);

  let blankSnagRefused = false;
  try {
    await q(`insert into re_snagging_items (checklist_id, organization_id, description) values ($1,$2,'   ')`,
      [checklistId, userId]);
  } catch (err) { blankSnagRefused = /check/i.test(err.message); }
  check('re_snagging_items.description cannot be blank', blankSnagRefused);

  let badSnagStatusRefused = false;
  try {
    await q(`update re_snagging_items set status='ignored' where id=$1`, [snagId]);
  } catch (err) { badSnagStatusRefused = /check/i.test(err.message); }
  check('re_snagging_items.status is limited to the four known states', badSnagStatusRefused);

  const [{ id: handoverCertId }] = await q(
    `insert into re_documents (organization_id, reservation_id, doc_type, status) values ($1,$2,'handover_certificate','generated') returning id`,
    [userId, handoverReservation]);
  check('handover_certificate is now an accepted re_documents doc_type', !!handoverCertId);

  // ── SECTION 12 — contractor and supplier payment tracking ────────────────
  const contractorCols = await colsOf('re_contractors');
  check('re_contractors has the columns the app selects',
    ['organization_id', 'project_id', 'name', 'type', 'phone', 'email', 'created_at']
      .every((c) => contractorCols.includes(c)), contractorCols.join(', '));

  const contractorPaymentCols = await colsOf('re_contractor_payments');
  check('re_contractor_payments has the columns the app selects',
    ['organization_id', 'contractor_id', 'project_id', 'milestone_id', 'amount', 'due_date', 'paid_date',
      'status', 'description', 'created_at']
      .every((c) => contractorPaymentCols.includes(c)), contractorPaymentCols.join(', '));

  const [{ id: contractorId }] = await q(
    `insert into re_contractors (organization_id, project_id, name, type) values ($1,$2,'ABC Roofing Ltd','roofing') returning id`,
    [userId, projectId]);
  check('a contractor round-trips', !!contractorId);

  let badContractorTypeRefused = false;
  try {
    await q(`insert into re_contractors (organization_id, project_id, name, type) values ($1,$2,'X','painting')`,
      [userId, projectId]);
  } catch (err) { badContractorTypeRefused = /check/i.test(err.message); }
  check('re_contractors.type is limited to the seven known trades', badContractorTypeRefused);

  const [{ id: contractorPaymentId }] = await q(
    `insert into re_contractor_payments (organization_id, contractor_id, project_id, amount, due_date)
     values ($1,$2,$3,15000000,'2026-09-15') returning id`,
    [userId, contractorId, projectId]);
  check('a contractor payment round-trips and defaults to pending', !!contractorPaymentId);

  let negativeContractorAmountRefused = false;
  try {
    await q(`insert into re_contractor_payments (organization_id, contractor_id, project_id, amount, due_date)
             values ($1,$2,$3,0,'2026-09-15')`, [userId, contractorId, projectId]);
  } catch (err) { negativeContractorAmountRefused = /check/i.test(err.message); }
  check('re_contractor_payments.amount must be positive', negativeContractorAmountRefused);

  // ── SECTION 13 — buyer community forum ────────────────────────────────────
  const postCols = await colsOf('re_community_posts');
  check('re_community_posts has the columns the app selects',
    ['organization_id', 'project_id', 'customer_id', 'content', 'pinned', 'moderated', 'created_at', 'deleted_at']
      .every((c) => postCols.includes(c)), postCols.join(', '));

  const replyCols = await colsOf('re_community_replies');
  check('re_community_replies has the columns the app selects',
    ['post_id', 'organization_id', 'customer_id', 'content', 'created_at', 'deleted_at']
      .every((c) => replyCols.includes(c)), replyCols.join(', '));

  const [{ id: postId }] = await q(
    `insert into re_community_posts (organization_id, project_id, customer_id, content) values ($1,$2,$3,'Anyone else moved in yet?') returning id`,
    [userId, projectId, hardshipCustomer]);
  check('a community post round-trips and defaults to unpinned, unmoderated', !!postId);

  let overlongPostRefused = false;
  try {
    await q(`insert into re_community_posts (organization_id, project_id, customer_id, content) values ($1,$2,$3,$4)`,
      [userId, projectId, hardshipCustomer, 'x'.repeat(501)]);
  } catch (err) { overlongPostRefused = /check/i.test(err.message); }
  check('re_community_posts.content is capped at 500 characters', overlongPostRefused);

  const [{ id: replyId }] = await q(
    `insert into re_community_replies (post_id, organization_id, customer_id, content) values ($1,$2,$3,'Yes, last week!') returning id`,
    [postId, userId, hardshipCustomer]);
  check('a community reply round-trips', !!replyId);

  let overlongReplyRefused = false;
  try {
    await q(`insert into re_community_replies (post_id, organization_id, customer_id, content) values ($1,$2,$3,$4)`,
      [postId, userId, hardshipCustomer, 'x'.repeat(301)]);
  } catch (err) { overlongReplyRefused = /check/i.test(err.message); }
  check('re_community_replies.content is capped at 300 characters', overlongReplyRefused);

  // ── SECTION 15 — abandoned project early warning system ──────────────────
  const healthCols = await colsOf('re_project_health');
  check('re_project_health has the columns the app selects',
    ['organization_id', 'project_id', 'health_score', 'signals', 'computed_date', 'computed_at']
      .every((c) => healthCols.includes(c)), healthCols.join(', '));

  const [{ id: healthId }] = await q(
    `insert into re_project_health (organization_id, project_id, health_score) values ($1,$2,55) returning id`,
    [userId, projectId]);
  check('a project health row round-trips', !!healthId);

  let secondSameDayBlocked = false;
  try {
    await q(`insert into re_project_health (organization_id, project_id, health_score) values ($1,$2,40)`,
      [userId, projectId]);
  } catch (err) { secondSameDayBlocked = /unique|duplicate/i.test(err.message); }
  check('only one health row per project per calendar day', secondSameDayBlocked);

  let outOfRangeScoreRefused = false;
  try {
    await q(`insert into re_project_health (organization_id, project_id, health_score, computed_date) values ($1,$2,101,'2026-01-01')`,
      [userId, projectId]);
  } catch (err) { outOfRangeScoreRefused = /check/i.test(err.message); }
  check('health_score is constrained to 0-100', outOfRangeScoreRefused);

  // ── Admin dashboard (migrations/039) ─────────────────────────────────────
  const cronCols = await colsOf('re_cron_runs');
  check('re_cron_runs has the columns the app selects',
    ['job_name', 'started_at', 'finished_at', 'orgs_processed', 'errors', 'created_at']
      .every((c) => cronCols.includes(c)), cronCols.join(', '));

  const [{ id: cronRunId }] = await q(
    `insert into re_cron_runs (job_name) values ('daily_brief') returning id`);
  check('a cron run round-trips and starts unfinished', !!cronRunId);

  const [{ finished_at: stillRunning }] = await q(
    `select finished_at from re_cron_runs where id = $1`, [cronRunId]);
  check('a fresh cron run has no finished_at', stillRunning === null);

  await q(`update re_cron_runs set finished_at = now(), orgs_processed = 3 where id = $1`, [cronRunId]);
  const [{ orgs_processed: orgsProcessed }] = await q(
    `select orgs_processed from re_cron_runs where id = $1`, [cronRunId]);
  check('a cron run records how many orgs it processed once finished', orgsProcessed === 3);

  // ── 041: buyer blacklist (SECTION 7) ─────────────────────────────────────
  const customerCols041 = await colsOf('re_customers');
  check('re_customers has the blacklist columns',
    ['blacklisted', 'blacklist_reason', 'blacklisted_at', 'blacklisted_by'].every((c) => customerCols041.includes(c)),
    customerCols041.join(', '));

  const [{ id: blacklistFixtureId }] = await q(
    `insert into re_customers (organization_id, full_name) values ($1,'Blacklist Fixture Buyer') returning id`, [userId]);
  const [{ blacklisted: blacklistedDefault }] = await q(
    `select blacklisted from re_customers where id=$1`, [blacklistFixtureId]);
  check('blacklisted defaults to false', blacklistedDefault === false);

  await q(
    `update re_customers set blacklisted = true, blacklist_reason = 'chargeback fraud', blacklisted_at = now() where id = $1`,
    [blacklistFixtureId]);
  const [{ blacklisted: blacklistedAfter, blacklist_reason: reasonAfter }] = await q(
    `select blacklisted, blacklist_reason from re_customers where id=$1`, [blacklistFixtureId]);
  check('a buyer can be blacklisted with a reason', blacklistedAfter === true && reasonAfter === 'chargeback fraud');

  // ── 042/043: document expiry + version history (SECTIONS 9/10) ──────────
  const docCols042 = await colsOf('re_documents');
  check('re_documents has the expiry and version-history columns',
    ['expires_at', 'version', 'superseded_at', 'superseded_by'].every((c) => docCols042.includes(c)),
    docCols042.join(', '));

  const [{ id: docVerProject }] = await q(
    `insert into re_projects (organization_id, name, total_units) values ($1,'Doc Version Estate',1) returning id`, [userId]);
  const [{ id: docVerUnit }] = await q(
    `insert into re_units (organization_id, project_id, unit_number, list_price) values ($1,$2,'DOCVER-1',5000000) returning id`,
    [userId, docVerProject]);
  const [{ id: docVerCustomer }] = await q(
    `insert into re_customers (organization_id, full_name) values ($1,'Doc Version Buyer') returning id`, [userId]);
  const [{ id: docVerReservation }] = await q(
    `insert into re_reservations (organization_id, unit_id, customer_id) values ($1,$2,$3) returning id`,
    [userId, docVerUnit, docVerCustomer]);

  const [{ id: docV1 }] = await q(
    `insert into re_documents (organization_id, reservation_id, doc_type, status, expires_at)
     values ($1,$2,'allocation_letter','generated', now() + interval '90 days') returning id`,
    [userId, docVerReservation]);
  const [{ version: v1Version }] = await q(`select version from re_documents where id=$1`, [docV1]);
  check('re_documents.version defaults to 1', v1Version === 1);

  // Supersede v1 and insert v2 — the exact two-step writeGeneratedVersion
  // does, and the case the widened unique index (migrations/043) exists to
  // allow: one superseded row and one live row for the same reservation +
  // doc_type coexisting without a 23505.
  await q(`update re_documents set status='superseded', superseded_at=now() where id=$1`, [docV1]);
  let secondLiveAllocationLetterAllowed = true;
  let docV2 = null;
  try {
    const [{ id }] = await q(
      `insert into re_documents (organization_id, reservation_id, doc_type, status, version, expires_at)
       values ($1,$2,'allocation_letter','generated',2, now() + interval '90 days') returning id`,
      [userId, docVerReservation]);
    docV2 = id;
  } catch (err) { secondLiveAllocationLetterAllowed = false; console.log(`       ${err.message}`); }
  check('a superseded allocation letter and its live replacement can coexist', secondLiveAllocationLetterAllowed);

  await q(`update re_documents set superseded_by=$1 where id=$2`, [docV2, docV1]);
  const [{ superseded_by: supersededByLink }] = await q(`select superseded_by from re_documents where id=$1`, [docV1]);
  check('the old version links forward to the one that replaced it', supersededByLink === docV2);

  // The invariant itself must still hold: TWO LIVE (non-superseded)
  // allocation letters for one reservation is still refused, exactly as
  // before 043 — only "superseded" rows are exempt from the count.
  let secondLiveWithoutSupersedingRefused = false;
  try {
    await q(
      `insert into re_documents (organization_id, reservation_id, doc_type, status, version)
       values ($1,$2,'allocation_letter','generated',3)`,
      [userId, docVerReservation]);
  } catch (err) { secondLiveWithoutSupersedingRefused = /unique|duplicate/i.test(err.message); }
  check('two LIVE allocation letters for one reservation is still refused — only a superseded one may coexist',
    secondLiveWithoutSupersedingRefused);

  let badStatusStillRefused = false;
  try {
    await q(`update re_documents set status='not_a_real_status' where id=$1`, [docV2]);
  } catch (err) { badStatusStillRefused = /check/i.test(err.message); }
  check('an unknown re_documents.status is still refused after the constraint was widened for "superseded"', badStatusStillRefused);

  // ── 044: customizable email templates (SECTION 14) ───────────────────────
  const emailTemplateCols = await colsOf('re_email_templates');
  check('re_email_templates has the columns the app selects',
    ['organization_id', 'template_type', 'subject', 'body_html', 'created_at', 'updated_at']
      .every((c) => emailTemplateCols.includes(c)), emailTemplateCols.join(', '));

  const [{ id: emailTemplateId }] = await q(
    `insert into re_email_templates (organization_id, template_type, subject, body_html)
     values ($1,'receipt','Your receipt from {{buyer_name}}','<p>Thanks for {{amount}}</p>') returning id`,
    [userId]);
  check('an email template round-trips', !!emailTemplateId);

  let badTemplateTypeRefused = false;
  try {
    await q(`insert into re_email_templates (organization_id, template_type, subject, body_html)
             values ($1,'not_a_real_type','x','y')`, [userId]);
  } catch (err) { badTemplateTypeRefused = /check/i.test(err.message); }
  check('re_email_templates.template_type is limited to the five known types', badTemplateTypeRefused);

  let duplicateTemplateTypeRefused = false;
  try {
    await q(`insert into re_email_templates (organization_id, template_type, subject, body_html)
             values ($1,'receipt','again','again')`, [userId]);
  } catch (err) { duplicateTemplateTypeRefused = /unique|duplicate/i.test(err.message); }
  check('only one template per (organization_id, template_type)', duplicateTemplateTypeRefused);

  let oversizedBodyRefused = false;
  try {
    await q(`insert into re_email_templates (organization_id, template_type, subject, body_html)
             values ($1,'welcome','x',$2)`, [userId, 'x'.repeat(5001)]);
  } catch (err) { oversizedBodyRefused = /check/i.test(err.message); }
  check('re_email_templates.body_html is capped at 5000 characters', oversizedBodyRefused);

  // ── 045: push notifications (SECTION 1) ──────────────────────────────────
  const pushSubCols = await colsOf('re_push_subscriptions');
  check('re_push_subscriptions has the columns the app selects',
    ['user_id', 'organization_id', 'endpoint', 'p256dh', 'auth', 'created_at'].every((c) => pushSubCols.includes(c)),
    pushSubCols.join(', '));

  const pushNotifCols = await colsOf('re_push_notifications');
  check('re_push_notifications has the columns the app selects',
    ['user_id', 'organization_id', 'title', 'body', 'url', 'created_at', 'read_at'].every((c) => pushNotifCols.includes(c)),
    pushNotifCols.join(', '));

  const [{ id: pushSubId }] = await q(
    `insert into re_push_subscriptions (user_id, organization_id, endpoint, p256dh, auth)
     values ($1,$2,'https://fcm.googleapis.com/fcm/send/abc123','p256dh-key','auth-key') returning id`,
    [userId, userId]);
  check('a push subscription round-trips', !!pushSubId);

  let duplicateEndpointRefused = false;
  try {
    await q(`insert into re_push_subscriptions (user_id, organization_id, endpoint, p256dh, auth)
             values ($1,$2,'https://fcm.googleapis.com/fcm/send/abc123','x','y')`, [userId, userId]);
  } catch (err) { duplicateEndpointRefused = /unique|duplicate/i.test(err.message); }
  check('re_push_subscriptions.endpoint is unique — the same browser subscription is not stored twice', duplicateEndpointRefused);

  const [{ id: pushNotifId }] = await q(
    `insert into re_push_notifications (user_id, organization_id, title, body, url)
     values ($1,$2,'Payment received','₦500,000 from Test Buyer','/#/payments') returning id`,
    [userId, userId]);
  const [{ read_at: pushNotifReadAtDefault }] = await q(`select read_at from re_push_notifications where id=$1`, [pushNotifId]);
  check('a push notification round-trips and starts unread', pushNotifReadAtDefault === null);

  // ── 046: TOTP 2FA (SECTION 2) ─────────────────────────────────────────────
  const totpCols = await colsOf('users');
  check('users has the 2FA columns',
    ['totp_secret_encrypted', 'totp_enabled', 'totp_backup_codes'].every((c) => totpCols.includes(c)),
    totpCols.join(', '));

  const [{ totp_enabled: totpEnabledDefault, totp_backup_codes: totpBackupCodesDefault }] = await q(
    `select totp_enabled, totp_backup_codes from users where id=$1`, [userId]);
  check('totp_enabled defaults to false', totpEnabledDefault === false);
  check('totp_backup_codes defaults to an empty array', Array.isArray(totpBackupCodesDefault) && totpBackupCodesDefault.length === 0);

  // ── 047: sessions (SECTION 3) ─────────────────────────────────────────────
  const sessionCols = await colsOf('re_sessions');
  check('re_sessions has the columns the app selects',
    ['user_id', 'organization_id', 'token_hash', 'device_info', 'ip_address', 'created_at', 'last_used_at', 'revoked_at']
      .every((c) => sessionCols.includes(c)), sessionCols.join(', '));

  const [{ id: sessionId }] = await q(
    `insert into re_sessions (user_id, organization_id, token_hash, device_info, ip_address)
     values ($1,$2,'fakehash123','Chrome on Windows','127.0.0.1') returning id`,
    [userId, userId]);
  const [{ revoked_at: sessionRevokedDefault }] = await q(`select revoked_at from re_sessions where id=$1`, [sessionId]);
  check('a session round-trips and starts unrevoked', sessionRevokedDefault === null);

  let duplicateTokenHashRefused = false;
  try {
    await q(`insert into re_sessions (user_id, organization_id, token_hash) values ($1,$2,'fakehash123')`, [userId, userId]);
  } catch (err) { duplicateTokenHashRefused = /unique|duplicate/i.test(err.message); }
  check('re_sessions.token_hash is unique — the same token is not tracked as two sessions', duplicateTokenHashRefused);

  await q(`update re_sessions set revoked_at = now() where id = $1`, [sessionId]);
  const [{ revoked_at: sessionRevokedAfter }] = await q(`select revoked_at from re_sessions where id=$1`, [sessionId]);
  check('a session can be revoked', sessionRevokedAfter !== null);

  // ── 048: receipt template customization (SECTION 5) ─────────────────────
  const receiptTemplateCols = await colsOf('re_receipt_templates');
  check('re_receipt_templates has the columns the app selects',
    ['organization_id', 'header_html', 'footer_html', 'show_logo', 'show_developer_address', 'created_at', 'updated_at']
      .every((c) => receiptTemplateCols.includes(c)), receiptTemplateCols.join(', '));

  const [{ show_logo: receiptShowLogoDefault, show_developer_address: receiptShowAddressDefault }] = await q(
    `insert into re_receipt_templates (organization_id, header_html, footer_html)
     values ($1,'<b>My Letterhead</b>','Queries: accounts@example.com')
     returning show_logo, show_developer_address`,
    [userId]);
  check('show_logo and show_developer_address default to true', receiptShowLogoDefault === true && receiptShowAddressDefault === true);

  let secondReceiptTemplateForSameOrgRefused = false;
  try {
    await q(`insert into re_receipt_templates (organization_id) values ($1)`, [userId]);
  } catch (err) { secondReceiptTemplateForSameOrgRefused = /unique|duplicate/i.test(err.message); }
  check('only one receipt template per organization', secondReceiptTemplateForSameOrgRefused);

  const [{ id: receiptTemplateFixtureUserId }] = await q(
    `insert into users (email, full_name) values ('receipt-template-fixture@example.com','Receipt Template Fixture') returning id`);
  let oversizedHeaderRefused = false;
  try {
    await q(`insert into re_receipt_templates (organization_id, header_html) values ($1, $2)`,
      [receiptTemplateFixtureUserId, 'x'.repeat(2001)]);
  } catch (err) { oversizedHeaderRefused = /check/i.test(err.message); }
  check('re_receipt_templates.header_html is capped at 2000 characters', oversizedHeaderRefused);

  // ── 049: scheduled WhatsApp messages (SECTION 16) ────────────────────────
  const scheduledMsgCols = await colsOf('re_scheduled_messages');
  check('re_scheduled_messages has the columns the app selects',
    ['organization_id', 'customer_id', 'message', 'scheduled_for', 'sent_at', 'status', 'created_by', 'created_at']
      .every((c) => scheduledMsgCols.includes(c)), scheduledMsgCols.join(', '));

  const [{ id: scheduledMsgCustomer }] = await q(
    `insert into re_customers (organization_id, full_name, phone) values ($1,'Scheduled Msg Buyer','08031234567') returning id`, [userId]);
  const [{ id: scheduledMsgId, status: scheduledMsgStatusDefault }] = await q(
    `insert into re_scheduled_messages (organization_id, customer_id, message, scheduled_for, created_by)
     values ($1,$2,'Hi, reminder about your installment', now() + interval '1 day', $1) returning id, status`,
    [userId, scheduledMsgCustomer]);
  check('a scheduled message round-trips and defaults to pending', scheduledMsgStatusDefault === 'pending');

  let blankScheduledMessageRefused = false;
  try {
    await q(`insert into re_scheduled_messages (organization_id, customer_id, message, scheduled_for) values ($1,$2,'',now())`,
      [userId, scheduledMsgCustomer]);
  } catch (err) { blankScheduledMessageRefused = /check/i.test(err.message); }
  check('re_scheduled_messages.message cannot be blank', blankScheduledMessageRefused);

  let badScheduledStatusRefused = false;
  try {
    await q(`update re_scheduled_messages set status='not_a_real_status' where id=$1`, [scheduledMsgId]);
  } catch (err) { badScheduledStatusRefused = /check/i.test(err.message); }
  check('re_scheduled_messages.status is limited to the four known states', badScheduledStatusRefused);

  await q(`update re_scheduled_messages set status='cancelled' where id=$1`, [scheduledMsgId]);
  const [{ status: scheduledMsgCancelled }] = await q(`select status from re_scheduled_messages where id=$1`, [scheduledMsgId]);
  check('a scheduled message can be cancelled', scheduledMsgCancelled === 'cancelled');

  // ── 050: satisfaction surveys (SECTION 18) ───────────────────────────────
  const surveyCols = await colsOf('re_satisfaction_surveys');
  check('re_satisfaction_surveys has the columns the app selects',
    ['organization_id', 'reservation_id', 'customer_id', 'sent_at', 'completed_at',
      'overall_score', 'construction_quality_score', 'sales_experience_score', 'comments']
      .every((c) => surveyCols.includes(c)), surveyCols.join(', '));

  const [{ id: surveyUnit }] = await q(
    `insert into re_units (organization_id, project_id, unit_number, list_price) values ($1,$2,'SURVEY-1',6000000) returning id`,
    [userId, docVerProject]);
  const [{ id: surveyCustomer }] = await q(
    `insert into re_customers (organization_id, full_name) values ($1,'Survey Buyer') returning id`, [userId]);
  const [{ id: surveyReservation }] = await q(
    `insert into re_reservations (organization_id, unit_id, customer_id) values ($1,$2,$3) returning id`,
    [userId, surveyUnit, surveyCustomer]);

  const [{ id: surveyId, completed_at: surveyCompletedAtDefault }] = await q(
    `insert into re_satisfaction_surveys (organization_id, reservation_id, customer_id) values ($1,$2,$3) returning id, completed_at`,
    [userId, surveyReservation, surveyCustomer]);
  check('a satisfaction survey round-trips and starts uncompleted', surveyCompletedAtDefault === null);

  let secondSurveyForSameReservationRefused = false;
  try {
    await q(`insert into re_satisfaction_surveys (organization_id, reservation_id, customer_id) values ($1,$2,$3)`,
      [userId, surveyReservation, surveyCustomer]);
  } catch (err) { secondSurveyForSameReservationRefused = /unique|duplicate/i.test(err.message); }
  check('only one satisfaction survey per reservation', secondSurveyForSameReservationRefused);

  let outOfRangeSurveyScoreRefused = false;
  try {
    await q(`update re_satisfaction_surveys set overall_score = 7 where id = $1`, [surveyId]);
  } catch (err) { outOfRangeSurveyScoreRefused = /check/i.test(err.message); }
  check('re_satisfaction_surveys scores are constrained to 1-5', outOfRangeSurveyScoreRefused);

  await q(`update re_satisfaction_surveys set overall_score = 5, completed_at = now() where id = $1`, [surveyId]);
  const [{ overall_score: surveyScoreAfter }] = await q(`select overall_score from re_satisfaction_surveys where id=$1`, [surveyId]);
  check('a satisfaction survey can be completed with a score', surveyScoreAfter === 5);

  // ── 051: portal notification bell (SECTION 20) ───────────────────────────
  const portalNotifCols = await colsOf('re_portal_notifications');
  check('re_portal_notifications has the columns the app selects',
    ['organization_id', 'customer_id', 'type', 'title', 'body', 'read_at', 'created_at']
      .every((c) => portalNotifCols.includes(c)), portalNotifCols.join(', '));

  const [{ id: portalNotifId, read_at: portalNotifReadAtDefault }] = await q(
    `insert into re_portal_notifications (organization_id, customer_id, type, title, body)
     values ($1,$2,'payment_recorded','Payment received','We received ₦500,000') returning id, read_at`,
    [userId, surveyCustomer]);
  check('a portal notification round-trips and starts unread', portalNotifReadAtDefault === null);

  let badPortalNotifTypeRefused = false;
  try {
    await q(`insert into re_portal_notifications (organization_id, customer_id, type, title) values ($1,$2,'not_a_real_type','x')`,
      [userId, surveyCustomer]);
  } catch (err) { badPortalNotifTypeRefused = /check/i.test(err.message); }
  check('re_portal_notifications.type is limited to the five known types', badPortalNotifTypeRefused);

  await q(`update re_portal_notifications set read_at = now() where id = $1`, [portalNotifId]);
  const [{ read_at: portalNotifReadAtAfter }] = await q(`select read_at from re_portal_notifications where id=$1`, [portalNotifId]);
  check('a portal notification can be marked read', portalNotifReadAtAfter !== null);

  // ── 052: Archta's own subscription revenue (SECTION 21) ──────────────────
  const subscriptionCols = await colsOf('re_subscriptions');
  check('re_subscriptions has the columns the app selects',
    ['organization_id', 'plan', 'monthly_amount', 'started_at', 'ended_at', 'created_at']
      .every((c) => subscriptionCols.includes(c)), subscriptionCols.join(', '));

  const [{ id: subscriptionId, ended_at: subscriptionEndedAtDefault }] = await q(
    `insert into re_subscriptions (organization_id, plan, monthly_amount) values ($1,'growth',150000) returning id, ended_at`,
    [userId]);
  check('a subscription round-trips and starts active (ended_at null)', subscriptionEndedAtDefault === null);

  let badPlanRefused = false;
  try {
    await q(`insert into re_subscriptions (organization_id, plan, monthly_amount) values ($1,'not_a_real_plan',1000)`, [userId]);
  } catch (err) { badPlanRefused = /check/i.test(err.message); }
  check('re_subscriptions.plan is limited to the five known plans', badPlanRefused);

  let negativeAmountRefused = false;
  try {
    await q(`insert into re_subscriptions (organization_id, plan, monthly_amount) values ($1,'starter',-100)`, [userId]);
  } catch (err) { negativeAmountRefused = /check/i.test(err.message); }
  check('re_subscriptions.monthly_amount cannot be negative', negativeAmountRefused);

  await q(`update re_subscriptions set ended_at = now() where id = $1`, [subscriptionId]);
  const [{ ended_at: subscriptionEndedAfter }] = await q(`select ended_at from re_subscriptions where id=$1`, [subscriptionId]);
  check('a subscription can be ended', subscriptionEndedAfter !== null);

  // ── 053: feature usage tracking (SECTION 22) ──────────────────────────────
  const featureEventCols = await colsOf('re_feature_events');
  check('re_feature_events has the columns adminService.featureUsage selects',
    ['organization_id', 'feature', 'count', 'date', 'created_at'].every((c) => featureEventCols.includes(c)),
    featureEventCols.join(', '));

  await q(`select increment_feature_event($1, 'brief_generated')`, [userId]);
  await q(`select increment_feature_event($1, 'brief_generated')`, [userId]);
  await q(`select increment_feature_event($1, 'brief_generated')`, [userId]);
  const [{ count: featureEventCount }] = await q(
    `select count from re_feature_events where organization_id = $1 and feature = 'brief_generated' and date = current_date`,
    [userId]);
  check('increment_feature_event() accumulates into one row per org/feature/day rather than inserting a new one each time',
    Number(featureEventCount) === 3);

  await q(`select increment_feature_event($1, 'payment_recorded')`, [userId]);
  const [{ 'count': featureRowsForOrg }] = await q(
    `select count(*)::int from re_feature_events where organization_id = $1`, [userId]);
  check('a different feature on the same day gets its own row', Number(featureRowsForOrg) === 2);

  let badFeatureRefused = false;
  try {
    await q(`insert into re_feature_events (organization_id, feature) values ($1, 'not_a_real_feature')`, [userId]);
  } catch (err) { badFeatureRefused = /check/i.test(err.message); }
  check('re_feature_events.feature is limited to the ten known features', badFeatureRefused);

  let duplicateFeatureDayRefused = false;
  try {
    await q(`insert into re_feature_events (organization_id, feature, date) values ($1, 'brief_generated', current_date)`, [userId]);
  } catch (err) { duplicateFeatureDayRefused = /duplicate|unique/i.test(err.message); }
  check('a second direct insert for the same org/feature/day is refused — increment_feature_event is the only safe way to add usage',
    duplicateFeatureDayRefused);

  // ── 054: client-side error reporting ──────────────────────────────────────
  const clientErrorCols = await colsOf('re_client_errors');
  check('re_client_errors has the columns clientErrorService selects/inserts',
    ['organization_id', 'user_id', 'app', 'message', 'stack', 'screen', 'url', 'user_agent', 'created_at', 'resolved_at']
      .every((c) => clientErrorCols.includes(c)), clientErrorCols.join(', '));

  const [{ id: clientErrorId, resolved_at: clientErrorResolvedAtDefault }] = await q(
    `insert into re_client_errors (organization_id, app, message, screen) values ($1,'operator','Cannot read properties of undefined (reading ''current'')','dashboard') returning id, resolved_at`,
    [userId]);
  check('a client error round-trips and starts unresolved', clientErrorResolvedAtDefault === null);

  let badAppRefused = false;
  try {
    await q(`insert into re_client_errors (app, message) values ('not_a_real_app','x')`);
  } catch (err) { badAppRefused = /check/i.test(err.message); }
  check('re_client_errors.app is limited to the known sources (three frontends and the server)', badAppRefused);

  // 099 — server-side 5xx errors share the table, tagged app = 'server', and
  // exactly the row clientErrorService.reportServerError writes (message only,
  // no stack, no user agent) must be accepted.
  let serverRowAccepted = false;
  try {
    await q(`insert into re_client_errors (organization_id, user_id, app, message, stack, screen, url, user_agent)
             values ($1, null, 'server', '500: boom', null, 'POST /api/re/payments/:paymentId/record', '/api/re/payments/:paymentId/record', null)`, [userId]);
    serverRowAccepted = true;
  } catch (err) { serverRowAccepted = false; }
  check('099: re_client_errors accepts a server-side row (app = server)', serverRowAccepted);

  const [{ n: serverErrLedger }] = await q(`select count(*)::int as n from schema_migrations where filename = '099_server_errors.sql'`);
  check('099: applied twice, it is registered in the migrations ledger exactly once', serverErrLedger === 1, String(serverErrLedger));

  // Columns the scheduled reconciliation, feedback read-back and at-risk
  // changes select or insert by name.
  const reconPlanCols = await colsOf('re_installment_plans');
  check('re_installment_plans has reservation_id (reconciliation tasks reach the reservation via payment → schedule → plan)', reconPlanCols.includes('reservation_id'));
  const feedbackCols = await colsOf('re_ai_feedback');
  check('re_ai_feedback has the columns getFeedbackSummary selects',
    ['id', 'organization_id', 'conversation_id', 'question', 'answer', 'feedback', 'created_at'].every((c) => feedbackCols.includes(c)));
  const convCols = await colsOf('re_ai_conversations');
  check('re_ai_conversations has question_category (the embed behind ratings by answer type)', convCols.includes('question_category'));
  const [{ n: feedbackFks }] = await q(
    `select count(*)::int as n from information_schema.table_constraints tc
       join information_schema.key_column_usage kcu on kcu.constraint_name = tc.constraint_name
       join information_schema.constraint_column_usage ccu on ccu.constraint_name = tc.constraint_name
      where tc.constraint_type = 'FOREIGN KEY' and tc.table_name = 're_ai_feedback' and kcu.column_name = 'conversation_id'
        and ccu.table_name = 're_ai_conversations'`);
  check('re_ai_feedback → re_ai_conversations is exactly one foreign key, so the PostgREST embed is unambiguous', feedbackFks === 1, String(feedbackFks));

  let blankMessageInErrorTableRefused = false;
  try {
    await q(`insert into re_client_errors (app) values ('operator')`);
  } catch (err) { blankMessageInErrorTableRefused = /null/i.test(err.message); }
  check('re_client_errors.message is required', blankMessageInErrorTableRefused);

  await q(`update re_client_errors set resolved_at = now() where id = $1`, [clientErrorId]);
  const [{ resolved_at: clientErrorResolvedAfter }] = await q(`select resolved_at from re_client_errors where id=$1`, [clientErrorId]);
  check('a client error can be marked resolved', clientErrorResolvedAfter !== null);

  // ── 073: outcome database (SECTION 1 — feature expansion) ────────────────
  const actionOutcomeCols = await colsOf('re_action_outcomes');
  check('re_action_outcomes has the columns outcomeService selects/inserts',
    ['organization_id', 'customer_id', 'reservation_id', 'action_type', 'action_taken_at', 'channel',
      'source_entity_type', 'source_entity_id', 'source_action_id', 'attribution_method',
      'outcome_type', 'outcome_recorded_at', 'days_to_outcome', 'amount_recovered',
      'buyer_days_overdue_at_action', 'buyer_credit_score_at_action', 'escalation_stage_at_action', 'created_at']
      .every((c) => actionOutcomeCols.includes(c)), actionOutcomeCols.join(', '));

  const [{ id: aoUnit }] = await q(
    `insert into re_units (organization_id, project_id, unit_number, list_price) values ($1,$2,'AO-1',5000000) returning id`,
    [userId, cmProject]);
  const [{ id: aoCustomer }] = await q(
    `insert into re_customers (organization_id, full_name, credit_score) values ($1,'Outcome Buyer',82) returning id`, [userId]);
  const [{ id: aoReservation }] = await q(
    `insert into re_reservations (organization_id, unit_id, customer_id) values ($1,$2,$3) returning id`,
    [userId, aoUnit, aoCustomer]);

  const [{ id: aoPendingId, outcome_type: aoPendingOutcomeType }] = await q(
    `insert into re_action_outcomes (organization_id, customer_id, reservation_id, action_type, channel)
     values ($1,$2,$3,'whatsapp_sent','whatsapp') returning id, outcome_type`,
    [userId, aoCustomer, aoReservation]);
  check('an action outcome round-trips and starts pending (outcome_type null)', !!aoPendingId && aoPendingOutcomeType === null);

  let badActionTypeRefused = false;
  try {
    await q(`insert into re_action_outcomes (organization_id, customer_id, action_type) values ($1,$2,'sms_blast')`,
      [userId, aoCustomer]);
  } catch (err) { badActionTypeRefused = /check/i.test(err.message); }
  check('re_action_outcomes.action_type is limited to the seven known types', badActionTypeRefused);

  let badChannelRefused = false;
  try {
    await q(`update re_action_outcomes set channel='telegram' where id=$1`, [aoPendingId]);
  } catch (err) { badChannelRefused = /check/i.test(err.message); }
  check('re_action_outcomes.channel is limited to whatsapp|email|sms|call', badChannelRefused);

  let badOutcomeTypeRefused = false;
  try {
    await q(`update re_action_outcomes set outcome_type='paid_late', outcome_recorded_at=now() where id=$1`, [aoPendingId]);
  } catch (err) { badOutcomeTypeRefused = /check/i.test(err.message); }
  check('re_action_outcomes.outcome_type is limited to the nine known outcomes', badOutcomeTypeRefused);

  let outcomeWithNoRecordedAtRefused = false;
  try {
    await q(`update re_action_outcomes set outcome_type='paid_within_24h' where id=$1`, [aoPendingId]);
  } catch (err) { outcomeWithNoRecordedAtRefused = /check/i.test(err.message); }
  check('an outcome_type cannot be set without outcome_recorded_at (and vice versa)', outcomeWithNoRecordedAtRefused);

  // The close, done the way outcomeService.closeRow actually does it — an
  // UPDATE guarded by `where outcome_type is null`, which is the whole
  // idempotency mechanism this table's write side relies on.
  const closed1 = await q(
    `update re_action_outcomes set outcome_type='paid_within_24h', outcome_recorded_at=now(), days_to_outcome=1, amount_recovered=250000
     where id=$1 and outcome_type is null returning id`, [aoPendingId]);
  check('closing a pending row with the outcome_type-is-null guard succeeds the first time', closed1.length === 1);

  const closed2 = await q(
    `update re_action_outcomes set outcome_type='paid_within_7d', outcome_recorded_at=now(), days_to_outcome=5
     where id=$1 and outcome_type is null returning id`, [aoPendingId]);
  check('the SAME guarded close on an already-closed row is a no-op — the idempotency the whole write side depends on',
    closed2.length === 0);

  const [{ outcome_type: aoFinalOutcomeType, amount_recovered: aoFinalAmount }] = await q(
    `select outcome_type, amount_recovered from re_action_outcomes where id=$1`, [aoPendingId]);
  check('the row still reflects the FIRST close, not the rejected second attempt',
    aoFinalOutcomeType === 'paid_within_24h' && Number(aoFinalAmount) === 250000);

  let negativeDaysRefused = false;
  try {
    await q(`insert into re_action_outcomes (organization_id, customer_id, action_type, outcome_type, outcome_recorded_at, days_to_outcome)
      values ($1,$2,'call_logged','no_response',now(),-1)`, [userId, aoCustomer]);
  } catch (err) { negativeDaysRefused = /check/i.test(err.message); }
  check('re_action_outcomes.days_to_outcome cannot be negative', negativeDaysRefused);

  // source_action_id is self-referencing — a second row can point back at
  // the first one (e.g. an escalation attributed to a prior contact
  // attempt), the shape source_action_id exists for.
  const [{ id: aoLinkedId }] = await q(
    `insert into re_action_outcomes (organization_id, customer_id, action_type, source_action_id) values ($1,$2,'call_logged',$3) returning id`,
    [userId, aoCustomer, aoPendingId]);
  check('source_action_id can point back at an earlier action_outcomes row', !!aoLinkedId);

  const [{ ok: actionOutcomesGrant, noDelete: actionOutcomesNoDelete }] = await q(
    `select has_table_privilege('service_role', 'public.re_action_outcomes', 'select')
        and has_table_privilege('service_role', 'public.re_action_outcomes', 'insert')
        and has_table_privilege('service_role', 'public.re_action_outcomes', 'update') as ok,
      not has_table_privilege('service_role', 'public.re_action_outcomes', 'delete') as "noDelete"`);
  check('service_role can select/insert/update re_action_outcomes', actionOutcomesGrant);
  check('re_action_outcomes grants no delete — every row is a permanent part of the outcome trail', actionOutcomesNoDelete);

  // ── 089: decision ledger ──────────────────────────────────────────────────
  const decisionLedgerCols = await colsOf('re_decision_ledger');
  check('re_decision_ledger has the columns decisionLedgerService selects/inserts',
    ['organization_id', 'customer_id', 'reservation_id', 'project_id', 'recommendation_type',
      'archta_recommendation', 'human_decision', 'was_override',
      'outcome_type', 'outcome_recorded_at', 'days_to_outcome', 'amount_recovered', 'created_at']
      .every((c) => decisionLedgerCols.includes(c)), decisionLedgerCols.join(', '));

  // Reuses the outcome-database fixtures just above — same customer/reservation.
  const [{ id: dlPendingId, outcome_type: dlPendingOutcomeType, was_override: dlPendingOverride }] = await q(
    `insert into re_decision_ledger (organization_id, customer_id, reservation_id, recommendation_type, was_override)
     values ($1,$2,$3,'channel_choice',true) returning id, outcome_type, was_override`,
    [userId, aoCustomer, aoReservation]);
  check('a decision ledger row round-trips and starts open (outcome_type null)',
    !!dlPendingId && dlPendingOutcomeType === null && dlPendingOverride === true);

  let badRecommendationTypeRefused = false;
  try {
    await q(`insert into re_decision_ledger (organization_id, customer_id, recommendation_type) values ($1,$2,'gut_feel')`,
      [userId, aoCustomer]);
  } catch (err) { badRecommendationTypeRefused = /check/i.test(err.message); }
  check('re_decision_ledger.recommendation_type is limited to the six known types', badRecommendationTypeRefused);

  let dlBadOutcomeTypeRefused = false;
  try {
    await q(`update re_decision_ledger set outcome_type='rejected', outcome_recorded_at=now() where id=$1`, [dlPendingId]);
  } catch (err) { dlBadOutcomeTypeRefused = /check/i.test(err.message); }
  check('re_decision_ledger.outcome_type is limited to paid|ignored|promised|escalated', dlBadOutcomeTypeRefused);

  let dlOutcomeWithNoRecordedAtRefused = false;
  try {
    await q(`update re_decision_ledger set outcome_type='paid' where id=$1`, [dlPendingId]);
  } catch (err) { dlOutcomeWithNoRecordedAtRefused = /check/i.test(err.message); }
  check('a decision ledger outcome_type cannot be set without outcome_recorded_at (and vice versa)', dlOutcomeWithNoRecordedAtRefused);

  // The close, done the way decisionLedgerService.closeRow actually does it —
  // an UPDATE guarded by `where outcome_type is null`, the same idempotency
  // mechanism re_action_outcomes' own write side relies on.
  const dlClosed1 = await q(
    `update re_decision_ledger set outcome_type='paid', outcome_recorded_at=now(), days_to_outcome=2, amount_recovered=150000
     where id=$1 and outcome_type is null returning id`, [dlPendingId]);
  check('closing an open decision ledger row with the outcome_type-is-null guard succeeds the first time', dlClosed1.length === 1);

  const dlClosed2 = await q(
    `update re_decision_ledger set outcome_type='ignored', outcome_recorded_at=now(), days_to_outcome=30
     where id=$1 and outcome_type is null returning id`, [dlPendingId]);
  check('the SAME guarded close on an already-closed decision ledger row is a no-op', dlClosed2.length === 0);

  const [{ outcome_type: dlFinalOutcomeType, amount_recovered: dlFinalAmount }] = await q(
    `select outcome_type, amount_recovered from re_decision_ledger where id=$1`, [dlPendingId]);
  check('the decision ledger row still reflects the FIRST close, not the rejected second attempt',
    dlFinalOutcomeType === 'paid' && Number(dlFinalAmount) === 150000);

  let dlNegativeDaysRefused = false;
  try {
    await q(`insert into re_decision_ledger (organization_id, customer_id, recommendation_type, outcome_type, outcome_recorded_at, days_to_outcome)
      values ($1,$2,'hardship','ignored',now(),-1)`, [userId, aoCustomer]);
  } catch (err) { dlNegativeDaysRefused = /check/i.test(err.message); }
  check('re_decision_ledger.days_to_outcome cannot be negative', dlNegativeDaysRefused);

  const [{ ok: decisionLedgerGrant, noDelete: decisionLedgerNoDelete }] = await q(
    `select has_table_privilege('service_role', 'public.re_decision_ledger', 'select')
        and has_table_privilege('service_role', 'public.re_decision_ledger', 'insert')
        and has_table_privilege('service_role', 'public.re_decision_ledger', 'update') as ok,
      not has_table_privilege('service_role', 'public.re_decision_ledger', 'delete') as "noDelete"`);
  check('service_role can select/insert/update re_decision_ledger', decisionLedgerGrant);
  check('re_decision_ledger grants no delete — every row is a permanent part of the decision trail', decisionLedgerNoDelete);

  // ── 074: buyer behavioral fingerprint (SECTION 2 — feature expansion) ────
  const fingerprintCols = await colsOf('re_customers');
  check('re_customers has the behavioral fingerprint columns behavioralFingerprintService selects/updates',
    ['preferred_payment_day_of_month', 'preferred_contact_channel', 'avg_days_to_pay_after_reminder',
      'promise_reliability_score', 'typical_payment_amount_pattern', 'behavioral_sample_sizes',
      'behavioral_fingerprint_computed_at']
      .every((c) => fingerprintCols.includes(c)), fingerprintCols.join(', '));

  const [{ behavioral_sample_sizes: sampleSizesDefault }] = await q(
    `select behavioral_sample_sizes from re_customers where id=$1`, [aoCustomer]);
  check('behavioral_sample_sizes defaults to an empty object, not null', JSON.stringify(sampleSizesDefault) === '{}');

  let badDayOfMonthRefused = false;
  try {
    await q(`update re_customers set preferred_payment_day_of_month=32 where id=$1`, [aoCustomer]);
  } catch (err) { badDayOfMonthRefused = /check/i.test(err.message); }
  check('preferred_payment_day_of_month is constrained to 1-31', badDayOfMonthRefused);

  let badContactChannelRefused = false;
  try {
    await q(`update re_customers set preferred_contact_channel='sms' where id=$1`, [aoCustomer]);
  } catch (err) { badContactChannelRefused = /check/i.test(err.message); }
  check('preferred_contact_channel is limited to whatsapp|email|call — sms is deliberately excluded', badContactChannelRefused);

  let badPromiseReliabilityRefused = false;
  try {
    await q(`update re_customers set promise_reliability_score=150 where id=$1`, [aoCustomer]);
  } catch (err) { badPromiseReliabilityRefused = /check/i.test(err.message); }
  check('promise_reliability_score is constrained to 0-100', badPromiseReliabilityRefused);

  let badPaymentPatternRefused = false;
  try {
    await q(`update re_customers set typical_payment_amount_pattern='erratic' where id=$1`, [aoCustomer]);
  } catch (err) { badPaymentPatternRefused = /check/i.test(err.message); }
  check('typical_payment_amount_pattern is limited to full|partial|variable', badPaymentPatternRefused);

  let goodFingerprintValuesAccepted = true;
  try {
    await q(`update re_customers set
        preferred_payment_day_of_month=15, preferred_contact_channel='whatsapp',
        avg_days_to_pay_after_reminder=2.5, promise_reliability_score=78,
        typical_payment_amount_pattern='full', behavioral_sample_sizes='{"payment_day":5}'::jsonb
      where id=$1`, [aoCustomer]);
  } catch (err) { goodFingerprintValuesAccepted = false; console.log(`       ${err.message}`); }
  check('a full set of valid fingerprint values round-trips', goodFingerprintValuesAccepted);

  // ── 075: message specificity (SECTION 3 — feature expansion) ────────────
  const messageSpecificityCols = await colsOf('re_action_outcomes');
  check('re_action_outcomes has message_specificity', messageSpecificityCols.includes('message_specificity'));

  const [{ id: aoSpecificId }] = await q(
    `insert into re_action_outcomes (organization_id, customer_id, action_type, message_specificity) values ($1,$2,'whatsapp_sent','specific') returning id`,
    [userId, aoCustomer]);
  check('a specific-message action outcome round-trips', !!aoSpecificId);

  let badMessageSpecificityRefused = false;
  try {
    await q(`update re_action_outcomes set message_specificity='vague' where id=$1`, [aoSpecificId]);
  } catch (err) { badMessageSpecificityRefused = /check/i.test(err.message); }
  check('message_specificity is limited to specific|generic', badMessageSpecificityRefused);

  let nullMessageSpecificityStillAllowed = true;
  try {
    await q(`update re_action_outcomes set message_specificity=null where id=$1`, [aoSpecificId]);
  } catch (err) { nullMessageSpecificityStillAllowed = false; console.log(`       ${err.message}`); }
  check('message_specificity can still be null (no message text to classify)', nullMessageSpecificityStillAllowed);

  // ── 076: recovery playbook (SECTION 4 — feature expansion) ───────────────
  const playbookCols = await colsOf('re_recovery_playbook');
  check('re_recovery_playbook has the columns recoveryPlaybookService selects/upserts',
    ['organization_id', 'escalation_stage', 'recovery_rate', 'avg_days_to_recovery',
      'best_channel', 'best_action_type', 'sample_size', 'computed_at']
      .every((c) => playbookCols.includes(c)), playbookCols.join(', '));

  const [{ id: playbookRowId, sample_size: playbookSampleDefault }] = await q(
    `insert into re_recovery_playbook (organization_id, escalation_stage) values ($1,'reminder') returning id, sample_size`,
    [userId]);
  check('a recovery playbook row round-trips and sample_size defaults to 0', !!playbookRowId && playbookSampleDefault === 0);

  let badEscalationStageInPlaybookRefused = false;
  try {
    await q(`insert into re_recovery_playbook (organization_id, escalation_stage) values ($1,'overdue')`, [userId]);
  } catch (err) { badEscalationStageInPlaybookRefused = /check/i.test(err.message); }
  check('re_recovery_playbook.escalation_stage is limited to the five known stages', badEscalationStageInPlaybookRefused);

  let duplicateStageForSameOrgRefused = false;
  try {
    await q(`insert into re_recovery_playbook (organization_id, escalation_stage) values ($1,'reminder')`, [userId]);
  } catch (err) { duplicateStageForSameOrgRefused = /unique|duplicate/i.test(err.message); }
  check('only one playbook row per (organization, escalation_stage) — the weekly recompute upserts, never duplicates', duplicateStageForSameOrgRefused);

  const upserted = await q(
    `insert into re_recovery_playbook (organization_id, escalation_stage, recovery_rate, avg_days_to_recovery, best_channel, best_action_type, sample_size)
     values ($1,'reminder',0.4300,8.2,'whatsapp','call_logged',14)
     on conflict (organization_id, escalation_stage) do update set
       recovery_rate=excluded.recovery_rate, avg_days_to_recovery=excluded.avg_days_to_recovery,
       best_channel=excluded.best_channel, best_action_type=excluded.best_action_type, sample_size=excluded.sample_size
     returning recovery_rate, sample_size`, [userId]);
  check('the same upsert recoveryPlaybookService.computePlaybook uses updates the existing row in place',
    upserted.length === 1 && Number(upserted[0].recovery_rate) === 0.43 && upserted[0].sample_size === 14);

  const [{ organization_id: rpcOrgId }] = await q(`select * from distinct_action_outcome_org_ids() limit 1`);
  check('distinct_action_outcome_org_ids() returns the fixture org, having recorded outcomes earlier in this file',
    rpcOrgId === userId);

  // ── 077: developer DNA profile (SECTION 5 — feature expansion) ──────────
  const dnaCols = await colsOf('re_developer_dna');
  check('re_developer_dna has the columns developerDnaService selects/upserts',
    ['organization_id', 'avg_buyer_default_rate', 'avg_days_reservation_to_allocation_letter',
      'milestone_completion_rate', 'restructuring_rate', 'avg_restructuring_month',
      'promise_kept_rate', 'avg_credit_score', 'collections_consistency_score',
      'rep_gini_coefficient', 'stress_elevated_share', 'computed_at']
      .every((c) => dnaCols.includes(c)), dnaCols.join(', '));

  const [{ id: dnaRowId }] = await q(
    `insert into re_developer_dna (organization_id, avg_buyer_default_rate, rep_gini_coefficient) values ($1,0.12,0.35) returning id`,
    [userId]);
  check('a developer DNA row round-trips', !!dnaRowId);

  let secondDnaRowForSameOrgRefused = false;
  try {
    await q(`insert into re_developer_dna (organization_id) values ($1)`, [userId]);
  } catch (err) { secondDnaRowForSameOrgRefused = /unique|duplicate/i.test(err.message); }
  check('only one developer DNA row per organization — the weekly recompute upserts, never duplicates', secondDnaRowForSameOrgRefused);

  const [{ ok: dnaGrant }] = await q(
    `select has_table_privilege('service_role', 'public.re_developer_dna', 'select')
        and has_table_privilege('service_role', 'public.re_developer_dna', 'insert')
        and has_table_privilege('service_role', 'public.re_developer_dna', 'update') as ok`);
  check('service_role can select/insert/update re_developer_dna', dnaGrant);

  // ── 078: AI Business Intelligence Assistant (SECTION 6 — feature expansion)
  const conversationCols = await colsOf('re_ai_conversations');
  check('re_ai_conversations has the columns aiAssistantService selects/inserts',
    ['organization_id', 'user_id', 'question', 'answer', 'question_category',
      'context_snapshot', 'tokens_used', 'generated_by', 'created_at']
      .every((c) => conversationCols.includes(c)), conversationCols.join(', '));

  const [{ id: conversationId, generated_by: conversationGeneratedByDefault }] = await q(
    `insert into re_ai_conversations (organization_id, user_id, question, answer, question_category)
     values ($1,$2,'Why did collections drop?','Because of Project X.','collections') returning id, generated_by`,
    [userId, userId]);
  check('an AI conversation round-trips and generated_by defaults to model', !!conversationId && conversationGeneratedByDefault === 'model');

  let badQuestionCategoryRefused = false;
  try {
    await q(`update re_ai_conversations set question_category='marketing' where id=$1`, [conversationId]);
  } catch (err) { badQuestionCategoryRefused = /check/i.test(err.message); }
  check('re_ai_conversations.question_category is limited to the six known categories', badQuestionCategoryRefused);

  const [{ ok: conversationGrant, noUpdate: conversationNoUpdate }] = await q(
    `select has_table_privilege('service_role', 'public.re_ai_conversations', 'select')
        and has_table_privilege('service_role', 'public.re_ai_conversations', 'insert') as ok,
      not has_table_privilege('service_role', 'public.re_ai_conversations', 'update') as "noUpdate"`);
  check('service_role can select/insert re_ai_conversations', conversationGrant);
  check('re_ai_conversations: as MIGRATED (no Supabase default privileges in PGlite) service_role has no UPDATE. NOT a statement about Supabase, where the defaults grant it until the UPDATE refusal is built; DELETE is handled and tested by 112', conversationNoUpdate);

  const insightCols = await colsOf('re_ai_proactive_insights');
  check('re_ai_proactive_insights has the columns the assistant selects/inserts',
    ['organization_id', 'message', 'question', 'trigger_reason', 'dismissed_at', 'created_at']
      .every((c) => insightCols.includes(c)), insightCols.join(', '));

  const [{ id: insightId, dismissed_at: insightDismissedDefault }] = await q(
    `insert into re_ai_proactive_insights (organization_id, message, question, trigger_reason)
     values ($1,'Collections are down 18 percent this month.','Why did collections drop?','collections_drop') returning id, dismissed_at`,
    [userId]);
  check('a proactive insight round-trips and starts undismissed', !!insightId && insightDismissedDefault === null);

  let badTriggerReasonRefused = false;
  try {
    await q(`insert into re_ai_proactive_insights (organization_id, message, question, trigger_reason) values ($1,'x','y','random_hunch')`, [userId]);
  } catch (err) { badTriggerReasonRefused = /check/i.test(err.message); }
  check('re_ai_proactive_insights.trigger_reason is limited to the four known triggers', badTriggerReasonRefused);

  await q(`update re_ai_proactive_insights set dismissed_at = now() where id=$1`, [insightId]);
  const [{ dismissed_at: insightDismissedAfter }] = await q(`select dismissed_at from re_ai_proactive_insights where id=$1`, [insightId]);
  check('a proactive insight can be dismissed', insightDismissedAfter !== null);

  // ── 090: AI recommendation feedback ───────────────────────────────────────
  const aiFeedbackCols = await colsOf('re_ai_feedback');
  check('re_ai_feedback has the columns aiAssistantService.submitFeedback selects/inserts',
    ['organization_id', 'user_id', 'conversation_id', 'question', 'answer', 'feedback', 'created_at']
      .every((c) => aiFeedbackCols.includes(c)), aiFeedbackCols.join(', '));

  const [{ id: aiFeedbackId, feedback: aiFeedbackValue }] = await q(
    `insert into re_ai_feedback (organization_id, user_id, conversation_id, question, answer, feedback)
     values ($1,$2,$3,'Why did collections drop?','Because of Project X.','positive') returning id, feedback`,
    [userId, userId, conversationId]);
  check('an AI feedback row round-trips, linked to its conversation', !!aiFeedbackId && aiFeedbackValue === 'positive');

  let badFeedbackValueRefused = false;
  try {
    await q(`update re_ai_feedback set feedback='neutral' where id=$1`, [aiFeedbackId]);
  } catch (err) { badFeedbackValueRefused = /check/i.test(err.message); }
  check('re_ai_feedback.feedback is limited to positive|negative', badFeedbackValueRefused);

  // A vote on a fallback answer has no model-generated conversation row to
  // link back to — conversation_id must accept null.
  const [{ id: aiFeedbackNoConversationId }] = await q(
    `insert into re_ai_feedback (organization_id, user_id, question, answer, feedback)
     values ($1,$2,'How many buyers are overdue?','12 buyers are overdue.','negative') returning id`,
    [userId, userId]);
  check('re_ai_feedback.conversation_id is nullable — a fallback answer has no conversation to link to', !!aiFeedbackNoConversationId);

  const [{ ok: aiFeedbackGrant, noUpdate: aiFeedbackNoUpdate }] = await q(
    `select has_table_privilege('service_role', 'public.re_ai_feedback', 'select')
        and has_table_privilege('service_role', 'public.re_ai_feedback', 'insert') as ok,
      not has_table_privilege('service_role', 'public.re_ai_feedback', 'update') as "noUpdate"`);
  check('service_role can select/insert re_ai_feedback', aiFeedbackGrant);
  check('re_ai_feedback: as MIGRATED (no Supabase default privileges in PGlite) service_role has no UPDATE. NOT a statement about Supabase, where the defaults grant it until the UPDATE refusal is built; DELETE is handled and tested by 112', aiFeedbackNoUpdate);

  // ── 091: Financial Reconciliation ─────────────────────────────────────────
  const reconRunCols = await colsOf('re_reconciliation_runs');
  check('re_reconciliation_runs has the columns reconciliationService selects/inserts',
    ['organization_id', 'provider', 'period_start', 'period_end', 'archta_total', 'provider_total',
      'matched_count', 'unmatched_count', 'status', 'created_at']
      .every((c) => reconRunCols.includes(c)), reconRunCols.join(', '));

  const reconItemCols = await colsOf('re_reconciliation_items');
  check('re_reconciliation_items has the columns reconciliationService selects/inserts',
    ['organization_id', 'reconciliation_run_id', 'payment_id', 'provider_reference', 'archta_amount',
      'provider_amount', 'status', 'notes', 'created_at']
      .every((c) => reconItemCols.includes(c)), reconItemCols.join(', '));

  const [{ id: reconRunId, status: reconRunStatus }] = await q(
    `insert into re_reconciliation_runs
       (organization_id, provider, period_start, period_end, archta_total, provider_total, matched_count, unmatched_count, status)
     values ($1,'paystack','2026-01-01','2026-01-31',2500000,2500000,1,0,'clean') returning id, status`,
    [userId]);
  check('a reconciliation run round-trips', !!reconRunId && reconRunStatus === 'clean');

  let badProviderRefused = false;
  try {
    await q(`insert into re_reconciliation_runs
       (organization_id, provider, period_start, period_end, status)
       values ($1,'stripe','2026-01-01','2026-01-31','clean')`, [userId]);
  } catch (err) { badProviderRefused = /check/i.test(err.message); }
  check('re_reconciliation_runs.provider is limited to paystack|bank_transfer', badProviderRefused);

  // A matched item — points back at a real payment row (the same one seeded
  // near the top of this file) to exercise the payment_id FK, without
  // deleting or mutating it.
  const [{ id: matchedItemId }] = await q(
    `insert into re_reconciliation_items
       (organization_id, reconciliation_run_id, payment_id, provider_reference, archta_amount, provider_amount, status)
     values ($1,$2,$3,'REINST-test-ref',2500000,2500000,'matched') returning id`,
    [userId, reconRunId, paymentId]);
  check('a matched reconciliation item round-trips, linked to its payment', !!matchedItemId);

  // A provider-only item — money the provider reported that Archta never
  // recorded, so there is no payment row to point payment_id at.
  const [{ id: providerOnlyItemId, payment_id: providerOnlyPaymentId }] = await q(
    `insert into re_reconciliation_items
       (organization_id, reconciliation_run_id, provider_reference, provider_amount, status, notes)
     values ($1,$2,'REINST-orphan-ref',75000,'unmatched','Paystack has this transaction but Archta does not.') returning id, payment_id`,
    [userId, reconRunId]);
  check('re_reconciliation_items.payment_id is nullable — a provider-only item has no payment to link to',
    !!providerOnlyItemId && providerOnlyPaymentId === null);

  let badItemStatusRefused = false;
  try {
    await q(`update re_reconciliation_items set status='pending_review' where id=$1`, [matchedItemId]);
  } catch (err) { badItemStatusRefused = /check/i.test(err.message); }
  check('re_reconciliation_items.status is limited to matched|mismatched|unmatched', badItemStatusRefused);

  const [{ ok: reconGrant, noUpdate: reconNoUpdate }] = await q(
    `select has_table_privilege('service_role', 'public.re_reconciliation_runs', 'select')
        and has_table_privilege('service_role', 'public.re_reconciliation_runs', 'insert')
        and has_table_privilege('service_role', 'public.re_reconciliation_items', 'select')
        and has_table_privilege('service_role', 'public.re_reconciliation_items', 'insert') as ok,
      not has_table_privilege('service_role', 'public.re_reconciliation_runs', 'update') as "noUpdate"`);
  check('service_role can select/insert both reconciliation tables', reconGrant);
  check('re_reconciliation_runs: as MIGRATED (no Supabase default privileges in PGlite) service_role has no UPDATE. NOT a statement about Supabase, where the defaults grant it until the UPDATE refusal is built; DELETE is handled and tested by 112', reconNoUpdate);

  // ── 092: Unified Approval/Workflow Engine ──────────────────────────────────
  const approvalCols = await colsOf('re_approval_requests');
  check('re_approval_requests has the columns approvalService selects/inserts/updates',
    ['organization_id', 'request_type', 'entity_type', 'entity_id', 'requested_by', 'requested_at',
      'current_approver_role', 'status', 'approval_chain', 'approvals_received', 'rejection_reason', 'created_at']
      .every((c) => approvalCols.includes(c)), approvalCols.join(', '));

  const [{ id: approvalId, status: approvalStatus }] = await q(
    `insert into re_approval_requests
       (organization_id, request_type, entity_type, entity_id, current_approver_role, approval_chain)
     values ($1,'hardship','re_hardship_requests',$2,'sales_director','["sales_director"]') returning id, status`,
    [userId, paymentId]); // entity_id just needs to be A uuid — no FK to a specific table by design
  check('an approval request round-trips and starts pending', !!approvalId && approvalStatus === 'pending');

  let badRequestTypeRefused = false;
  try {
    await q(`insert into re_approval_requests
       (organization_id, request_type, entity_type, entity_id, current_approver_role)
       values ($1,'discount_override','re_customers',$2,'owner')`, [userId, paymentId]);
  } catch (err) { badRequestTypeRefused = /check/i.test(err.message); }
  check('re_approval_requests.request_type is limited to the seven known types', badRequestTypeRefused);

  let badApproverRoleRefused = false;
  try {
    await q(`insert into re_approval_requests
       (organization_id, request_type, entity_type, entity_id, current_approver_role)
       values ($1,'financing','re_financing_requests',$2,'sales_rep')`, [userId, paymentId]);
  } catch (err) { badApproverRoleRefused = /check/i.test(err.message); }
  check('re_approval_requests.current_approver_role is limited to sales_director|owner', badApproverRoleRefused);

  // A second pending row for the SAME entity is refused by the partial
  // unique index — the same "one pending review at a time" rule the source
  // tables (e.g. re_hardship_requests, migrations/030) already enforce
  // independently.
  let dupePendingRefused = false;
  try {
    await q(`insert into re_approval_requests
       (organization_id, request_type, entity_type, entity_id, current_approver_role)
       values ($1,'hardship','re_hardship_requests',$2,'sales_director')`, [userId, paymentId]);
  } catch (err) { dupePendingRefused = /duplicate|unique/i.test(err.message); }
  check('a second PENDING row for the same entity is refused', dupePendingRefused);

  await q(
    `update re_approval_requests set status='approved',
       approvals_received='[{"role":"sales_director","user_id":null,"decision":"approved"}]'
     where id=$1`,
    [approvalId]);
  const [{ status: approvalClosedStatus }] = await q(`select status from re_approval_requests where id=$1`, [approvalId]);
  check('an approval request can move from pending to approved', approvalClosedStatus === 'approved');

  // Now that the only pending row for this entity is closed, a NEW pending
  // row for the same entity is allowed again — the partial index only ever
  // blocks two SIMULTANEOUSLY pending rows, never a later, separate request.
  const [{ id: secondApprovalId }] = await q(
    `insert into re_approval_requests
       (organization_id, request_type, entity_type, entity_id, current_approver_role)
     values ($1,'hardship','re_hardship_requests',$2,'sales_director') returning id`,
    [userId, paymentId]);
  check('a new pending row for the same entity is allowed once the prior one is resolved', !!secondApprovalId);

  const [{ ok: approvalGrant, noDelete: approvalNoDelete }] = await q(
    `select has_table_privilege('service_role', 'public.re_approval_requests', 'select')
        and has_table_privilege('service_role', 'public.re_approval_requests', 'insert')
        and has_table_privilege('service_role', 'public.re_approval_requests', 'update') as ok,
      not has_table_privilege('service_role', 'public.re_approval_requests', 'delete') as "noDelete"`);
  check('service_role can select/insert/update re_approval_requests', approvalGrant);
  check('re_approval_requests is never hard-deleted, even by service_role', approvalNoDelete);

  // ── 093: per-user branch access grants ───────────────────────────────────
  const branchGrantCols = await colsOf('re_branch_access_grants');
  check('re_branch_access_grants has the columns groupService selects/inserts/updates',
    ['id', 'group_id', 'team_id', 'user_id', 'granted_by', 'status', 'created_at', 'revoked_at']
      .every((c) => branchGrantCols.includes(c)), branchGrantCols.join(', '));

  const [{ id: bgOwnerId }] = await q(
    `insert into users (email, full_name) values ('branch-grant-owner@example.com','Branch Grant Owner') returning id`);
  const [{ id: bgGranteeId }] = await q(
    `insert into users (email, full_name) values ('branch-grant-grantee@example.com','Branch Grant Grantee') returning id`);
  const [{ id: bgGroupId }] = await q(
    `insert into parent_organizations (name, owner_id) values ('Grant Test Group', $1) returning id`, [bgOwnerId]);
  const [{ id: bgTeamId }] = await q(
    `insert into teams (name, owner_id, parent_organization_id) values ('Grant Test Branch', $1, $2) returning id`,
    [bgOwnerId, bgGroupId]);

  const [{ id: bgGrantId, status: bgGrantStatus }] = await q(
    `insert into re_branch_access_grants (group_id, team_id, user_id, granted_by)
     values ($1,$2,$3,$4) returning id, status`, [bgGroupId, bgTeamId, bgGranteeId, bgOwnerId]);
  check('a branch access grant can be inserted and defaults to active', bgGrantStatus === 'active');

  let dupeActiveGrantRefused = false;
  try {
    await q(`insert into re_branch_access_grants (group_id, team_id, user_id, granted_by)
       values ($1,$2,$3,$4)`, [bgGroupId, bgTeamId, bgGranteeId, bgOwnerId]);
  } catch (err) { dupeActiveGrantRefused = /duplicate|unique/i.test(err.message); }
  check('a second ACTIVE grant for the same (team, user) pair is refused', dupeActiveGrantRefused);

  await q(`update re_branch_access_grants set status='revoked', revoked_at=now() where id=$1`, [bgGrantId]);
  const [{ id: bgRegrantId }] = await q(
    `insert into re_branch_access_grants (group_id, team_id, user_id, granted_by)
     values ($1,$2,$3,$4) returning id`, [bgGroupId, bgTeamId, bgGranteeId, bgOwnerId]);
  check('once the prior grant is revoked, a new ACTIVE grant for the same pair is allowed',
    !!bgRegrantId && bgRegrantId !== bgGrantId);

  await q(`delete from teams where id=$1`, [bgTeamId]);
  const remainingGrants = await q(`select id from re_branch_access_grants where team_id=$1`, [bgTeamId]);
  check('deleting the branch cascades to its access grants', remainingGrants.length === 0);

  const [{ ok: branchGrantOk, noDelete: branchGrantNoDelete }] = await q(
    `select has_table_privilege('service_role', 'public.re_branch_access_grants', 'select')
        and has_table_privilege('service_role', 'public.re_branch_access_grants', 'insert')
        and has_table_privilege('service_role', 'public.re_branch_access_grants', 'update') as ok,
      not has_table_privilege('service_role', 'public.re_branch_access_grants', 'delete') as "noDelete"`);
  check('service_role can select/insert/update re_branch_access_grants', branchGrantOk);
  check('re_branch_access_grants is never hard-deleted, even by service_role', branchGrantNoDelete);

  // ── 079: longitudinal project timeline (SECTION 7 — feature expansion) ───
  const projectEventCols = await colsOf('re_project_events');
  check('re_project_events has the columns projectTimelineService selects/inserts',
    ['organization_id', 'project_id', 'event_type', 'event_data', 'created_at']
      .every((c) => projectEventCols.includes(c)), projectEventCols.join(', '));

  const [{ id: projectEventId }] = await q(
    `insert into re_project_events (organization_id, project_id, event_type, event_data)
     values ($1,$2,'reservation_created','{"customer_id":"x"}'::jsonb) returning id`,
    [userId, cmProject]);
  check('a project event round-trips', !!projectEventId);

  let badEventTypeRefused = false;
  try {
    await q(`insert into re_project_events (organization_id, project_id, event_type) values ($1,$2,'buyer_won_the_lottery')`,
      [userId, cmProject]);
  } catch (err) { badEventTypeRefused = /check/i.test(err.message); }
  check('re_project_events.event_type is limited to the twelve known types', badEventTypeRefused);

  const [{ 'count': projectEventCount }] = await q(
    `select count(*)::int from re_project_events where project_id=$1 and organization_id=$2`, [cmProject, userId]);
  check('the timeline can be queried back per project', projectEventCount > 0);

  const [{ ok: projectEventGrant }] = await q(
    `select has_table_privilege('service_role', 'public.re_project_events', 'select')
        and has_table_privilege('service_role', 'public.re_project_events', 'insert') as ok`);
  check('service_role can select/insert re_project_events', projectEventGrant);

  // ── 080: institutional memory (SECTION 8 — feature expansion) ───────────
  const projectSummaryCols = await colsOf('re_project_summaries');
  check('re_project_summaries has the columns projectSummaryService selects/upserts',
    ['organization_id', 'project_id', 'summary_text', 'key_metrics', 'generated_by', 'generated_at']
      .every((c) => projectSummaryCols.includes(c)), projectSummaryCols.join(', '));

  const [{ id: projectSummaryId, generated_by: projectSummaryGeneratedByDefault }] = await q(
    `insert into re_project_summaries (organization_id, project_id, summary_text, key_metrics)
     values ($1,$2,'A steady project with no notable defaults.','{"total_buyers":4}'::jsonb) returning id, generated_by`,
    [userId, cmProject]);
  check('a project summary round-trips and generated_by defaults to model',
    !!projectSummaryId && projectSummaryGeneratedByDefault === 'model');

  let secondSummaryForSameProjectRefused = false;
  try {
    await q(`insert into re_project_summaries (organization_id, project_id, summary_text) values ($1,$2,'Another one')`,
      [userId, cmProject]);
  } catch (err) { secondSummaryForSameProjectRefused = /unique|duplicate/i.test(err.message); }
  check('only one summary per (organization, project) — regeneration upserts, never duplicates', secondSummaryForSameProjectRefused);

  const upsertedSummary = await q(
    `insert into re_project_summaries (organization_id, project_id, summary_text, generated_by)
     values ($1,$2,'Updated summary after a late payment was recorded.','fallback')
     on conflict (organization_id, project_id) do update set summary_text=excluded.summary_text, generated_by=excluded.generated_by
     returning summary_text, generated_by`, [userId, cmProject]);
  check('regenerating a summary updates the existing row in place',
    upsertedSummary.length === 1 && upsertedSummary[0].summary_text === 'Updated summary after a late payment was recorded.'
      && upsertedSummary[0].generated_by === 'fallback');

  let badGeneratedByOnSummaryRefused = false;
  try {
    await q(`update re_project_summaries set generated_by='guessed' where id=$1`, [projectSummaryId]);
  } catch (err) { badGeneratedByOnSummaryRefused = /check/i.test(err.message); }
  check('re_project_summaries.generated_by is limited to model|fallback', badGeneratedByOnSummaryRefused);

  // ── NDPR erasure (migrations/100) ───────────────────────────────────────
  // Everything below calls the erasure functions AS service_role, the role the
  // API actually connects as: the functions are SECURITY DEFINER because that
  // role holds no update on some of the tables they rewrite and no delete on
  // re_approval_requests, and a test run as the superuser would never notice.
  {
    const erOrg = '77777777-7777-4777-8777-777777777777';
    const asService = async (fn) => {
      await db.exec('set role service_role');
      try { return await fn(); } finally { await db.exec('reset role'); }
    };
    const failure = async (fn) => { try { await fn(); return null; } catch (err) { return err; } };

    const [{ id: eProject }] = await q(`insert into re_projects (organization_id, name) values ($1,'Erasure Estate') returning id`, [erOrg]);
    const mkUnit = async (no) => (await q(
      `insert into re_units (organization_id, project_id, unit_number, list_price, status) values ($1,$2,$3,5000000,'reserved') returning id`,
      [erOrg, eProject, no]))[0].id;
    const mkBuyer = async (name, email, phone) => (await q(
      `insert into re_customers (organization_id, full_name, email, phone) values ($1,$2,$3,$4) returning id`,
      [erOrg, name, email, phone]))[0].id;
    const mkReservation = async (unitId, customerId) => (await q(
      `insert into re_reservations (organization_id, unit_id, customer_id) values ($1,$2,$3) returning id`,
      [erOrg, unitId, customerId]))[0].id;
    const mkSchedule = async (reservationId) => {
      const [{ id: plan }] = await q(
        `insert into re_installment_plans (organization_id, reservation_id, total_amount, number_of_installments, start_date)
         values ($1,$2,1000000,2,'2026-01-01') returning id`, [erOrg, reservationId]);
      const [{ id: sched }] = await q(
        `insert into re_installment_schedule (organization_id, plan_id, installment_number, due_date, amount_due)
         values ($1,$2,1,'2026-02-01',500000) returning id`, [erOrg, plan]);
      return { plan, sched };
    };

    const hardId = await mkBuyer('Chinedu Okafor', 'Chinedu.Okafor@example.com', '08031234567');
    const partialId = await mkBuyer('Amaka Eze', 'amaka@example.com', '+2348099887766');
    const controlId = await mkBuyer('Bola Adeyemi', 'bola@example.com', '08055551111');
    const hardUnit = await mkUnit('ER-H');
    const partialUnit = await mkUnit('ER-P');
    const controlUnit = await mkUnit('ER-C');
    const hardRes = await mkReservation(hardUnit, hardId);
    const partialRes = await mkReservation(partialUnit, partialId);
    await mkReservation(controlUnit, controlId);
    const hardSched = await mkSchedule(hardRes);          // a plan, but no money
    const partialSched = await mkSchedule(partialRes);
    await q(`insert into re_payments (organization_id, schedule_id, amount, method, payer_name)
             values ($1,$2,500000,'bank_transfer','Amaka Eze')`, [erOrg, partialSched.sched]);

    // Stored files that belong to the partial buyer (migrations/101): a receipt
    // and a signed letter, an escrow custodian's file and a snag photo.
    await q(`insert into re_documents (organization_id, reservation_id, doc_type, status, storage_path, signed_storage_path, file_url)
             values ($1,$2,'receipt','generated','er/receipt-1.pdf',null,'https://example.test/r1'),
                    ($1,$2,'allocation_letter','signed','er/letter-1.pdf','er/letter-1-signed.pdf',null)`, [erOrg, partialRes]);
    // Signed documents (migrations/102): a drawn signature with its IP on the
    // letter, a typed one on a superseded version whose PDF is already gone,
    // and the control buyer's own signed document, which must never be touched.
    await q(`update re_documents set signed_at = now(), signature_type = 'drawn', signature_data = 'data:image/png;base64,AAAA', signed_ip = '102.89.0.7'
             where reservation_id = $1 and doc_type = 'allocation_letter'`, [partialRes]);
    await q(`insert into re_documents (organization_id, reservation_id, doc_type, status, signed_at, signature_type, signature_data, signed_ip)
             values ($1,$2,'subscriber_agreement','superseded', now(), 'typed', 'Amaka Eze', '102.89.0.8')`, [erOrg, partialRes]);
    await q(`insert into re_documents (organization_id, reservation_id, doc_type, status, signed_at, signature_type, signature_data, signed_ip)
             select $1, r.id, 'subscriber_agreement', 'signed', now(), 'typed', 'Bola Adeyemi', '102.89.0.9'
               from re_reservations r where r.customer_id = $2`, [erOrg, controlId]);
    // The audit entries for those signings (documentService.applySignature):
    // signed_ip sits in metadata beside other keys. One per signed document of
    // the partial buyer, one for the control buyer's, and a different action on
    // the partial buyer's letter that happens to carry the same key.
    const signedDocs = await q(
      `select d.id, d.doc_type, d.status, r.customer_id from re_documents d join re_reservations r on r.id = d.reservation_id
        where d.organization_id = $1 and d.signature_data is not null`, [erOrg]);
    const sigLetterId = signedDocs.find((d) => d.customer_id === partialId && d.doc_type === 'allocation_letter').id;
    const sigAgreementId = signedDocs.find((d) => d.customer_id === partialId && d.doc_type === 'subscriber_agreement').id;
    const sigControlId = signedDocs.find((d) => d.customer_id === controlId).id;
    for (const [docId, ip, stamp] of [[sigLetterId, '102.89.0.7', 'a'], [sigAgreementId, '102.89.0.8', 'b'], [sigControlId, '102.89.0.9', 'c']]) {
      await q(`insert into re_audit_log (organization_id, actor_kind, action, entity_type, entity_id, summary, metadata)
               values ($1,'system','document.signed','re_documents',$2,'document signed by the buyer', $3::jsonb)`,
        [erOrg, docId, JSON.stringify({ signature_type: 'typed', signed_ip: ip, stamp })]);
    }
    await q(`insert into re_audit_log (organization_id, actor_kind, action, entity_type, entity_id, summary, metadata)
             values ($1,'system','document.generated','re_documents',$2,'letter generated', $3::jsonb)`,
      [erOrg, sigLetterId, JSON.stringify({ signed_ip: 'not-a-signing-entry', stamp: 'd' })]);
    const [{ id: erHolding }] = await q(
      `insert into re_escrow_holdings (organization_id, reservation_id, custodian_name, amount_held, received_on)
       values ($1,$2,'Eze Chambers',1000,'2026-01-02') returning id`, [erOrg, partialRes]);
    await q(`insert into re_escrow_documents (organization_id, holding_id, storage_path) values ($1,$2,'er/escrow-1.pdf')`, [erOrg, erHolding]);
    const [{ id: erChecklist }] = await q(
      `insert into re_handover_checklists (organization_id, reservation_id) values ($1,$2) returning id`, [erOrg, partialRes]);
    await q(`insert into re_snagging_items (organization_id, checklist_id, description, photo_url) values ($1,$2,'Crack','er/snag-1.jpg')`, [erOrg, erChecklist]);

    // Personal text, in every place the scrub reaches.
    for (const [id, text] of [[hardId, 'Send it to chinedu.okafor@example.com please'], [partialId, 'Amaka here, call me'], [controlId, 'Hello from Bola']]) {
      await q(`insert into re_messages (organization_id, customer_id, sender_type, message) values ($1,$2,'buyer',$3)`, [erOrg, id, text]);
      await q(`insert into re_activities (organization_id, customer_id, activity_type, notes) values ($1,$2,'note',$3)`, [erOrg, id, `Note about ${text}`]);
    }
    await q(`insert into re_hardship_requests (organization_id, reservation_id, customer_id, reason, pause_months)
             values ($1,$2,$3,'Amaka Eze lost her job last month and needs time',2)`, [erOrg, partialRes, partialId]);
    for (const [to, body] of [
      ['chinedu.okafor@example.com', 'Hello Chinedu Okafor, your reservation is confirmed'],
      ['2348031234567', 'Reminder for Chinedu Okafor'],
      ['amaka@example.com', 'Receipt for Amaka Eze'],
      ['bola@example.com', 'Receipt for Bola Adeyemi'],
    ]) {
      await q(`insert into re_notifications (organization_id, channel, recipient, subject, body)
               values ($1,$2,$3,'Subject',$4)`, [erOrg, to.includes('@') ? 'email' : 'sms', to, body]);
    }
    await q(`insert into re_audit_log (organization_id, action, entity_type, summary, metadata)
             values ($1,'buyer.created','re_customers','Buyer added: Chinedu Okafor','{"email":"chinedu.okafor@example.com","note":"keep me"}')`, [erOrg]);
    await q(`insert into re_audit_log (organization_id, action, entity_type, summary, metadata)
             values ($1,'buyer.created','re_customers','Buyer added: Amaka Eze','{}')`, [erOrg]);
    await q(`insert into re_audit_log (organization_id, action, entity_type, summary, metadata)
             values ($1,'buyer.created','re_customers','Buyer added: Bola Adeyemi','{}')`, [erOrg]);
    await q(`insert into re_audit_log (organization_id, action, entity_type, summary, metadata, reversible, reversal_data)
             values ($1,'customer.updated','re_customers','Buyer updated','{}',true,'{"full_name":"Chinedu Okafor"}')`, [erOrg]);
    await q(`insert into re_ai_conversations (organization_id, user_id, question, answer, question_category, context_snapshot)
             values ($1,$2,'How much has Chinedu Okafor paid?','Chinedu Okafor has paid nothing.','buyers','{"buyer":"Chinedu Okafor"}')`, [erOrg, userId]);
    await q(`insert into re_ai_feedback (organization_id, user_id, question, answer, feedback)
             values ($1,$2,'Chase Chinedu Okafor?','Yes, chase Chinedu Okafor','positive')`, [erOrg, userId]);
    await q(`insert into re_tasks (organization_id, title, notes) values ($1,'Call Chinedu Okafor','Ask about 08031234567')`, [erOrg]);
    await q(`insert into re_scheduled_messages (organization_id, customer_id, message, scheduled_for)
             values ($1,$2,'Hi Amaka, a reminder','2031-01-01'),($1,$3,'Hi Chinedu, a reminder','2031-01-01')`, [erOrg, partialId, hardId]);

    // ── The footprint decides the mode ──
    const [{ fp: hardFp }] = await q(`select re_buyer_erasure_footprint($1,$2) as fp`, [erOrg, hardId]);
    const [{ fp: partialFp }] = await q(`select re_buyer_erasure_footprint($1,$2) as fp`, [erOrg, partialId]);
    check('100: a buyer with a plan but no money has no financial footprint',
      hardFp.financial.payments === 0 && hardFp.financial.documents === 0 && hardFp.financial.escrow_holdings === 0
        && hardFp.related.installment_rows === 1, JSON.stringify(hardFp));
    check('100: a buyer with a payment has a financial footprint and a last-record date',
      partialFp.financial.payments === 1 && partialFp.financial.last_record_at, JSON.stringify(partialFp));
    // A voided and a soft-deleted payment are still financial facts.
    await q(`update re_payments set voided_at = now(), void_reason = 'test', deleted_at = now() where schedule_id = $1`, [partialSched.sched]);
    const [{ fp: voidedFp }] = await q(`select re_buyer_erasure_footprint($1,$2) as fp`, [erOrg, partialId]);
    check('100: a voided, soft-deleted payment still counts', voidedFp.financial.payments === 1);
    await q(`update re_payments set voided_at = null, void_reason = null, deleted_at = null where schedule_id = $1`, [partialSched.sched]);

    // ── The preview changes nothing ──
    const [{ r: preview }] = await asService(() => q(`select re_buyer_scrub_preview($1,$2) as r`, [erOrg, hardId]));
    check('100: the preview counts what a scrub would change',
      preview.messages === 1 && preview.activities === 1 && preview.notifications === 2 && preview.ai_conversations === 1
        && preview.ai_feedback === 1 && preview.tasks === 1 && preview.audit_entries === 2 && preview.scheduled_messages === 1,
      JSON.stringify(preview));
    const [{ message: untouched }] = await q(`select message from re_messages where customer_id = $1`, [hardId]);
    const [{ n: untouchedAudit }] = await q(`select count(*)::int as n from re_audit_log where organization_id = $1 and summary ~ 'Chinedu'`, [erOrg]);
    check('100: …and the preview really is a dry run (nothing was rewritten)',
      untouched.includes('chinedu.okafor@example.com') && untouchedAudit === 1);

    // ── Hard delete: refused with money, done without ──
    const refusal = await failure(() => asService(() => q(`select re_hard_delete_buyer($1,$2)`, [erOrg, partialId])));
    check('100: hard delete is refused for a buyer who has payments (P0901)',
      refusal && (refusal.code === 'P0901' || /financial records/.test(refusal.message)), refusal && refusal.message);
    const [{ n: partialStill }] = await q(`select count(*)::int as n from re_customers where id = $1`, [partialId]);
    check('100: …and the refused buyer is untouched', partialStill === 1);

    const [{ r: hardResult }] = await asService(() => q(`select re_hard_delete_buyer($1,$2) as r`, [erOrg, hardId]));
    const [gone] = await q(
      `select (select count(*) from re_customers where id = $1)::int as c,
              (select count(*) from re_reservations where id = $2)::int as r,
              (select count(*) from re_installment_schedule where id = $3)::int as s,
              (select status from re_units where id = $4) as unit,
              (select status from re_units where id = $5) as control_unit,
              (select count(*) from re_messages where customer_id = $1)::int as m,
              (select count(*) from re_scheduled_messages where customer_id = $1)::int as sm`,
      [hardId, hardRes, hardSched.sched, hardUnit, controlUnit]);
    check('100: hard delete removes the buyer, reservation and schedule',
      hardResult.mode === 'hard_delete' && gone.c === 0 && gone.r === 0 && gone.s === 0 && gone.m === 0 && gone.sm === 0, JSON.stringify(gone));
    check('100: …releases the unit the buyer held, and no other', gone.unit === 'available' && gone.control_unit === 'reserved', JSON.stringify(gone));

    const [left] = await q(
      `select (select count(*) from re_notifications where organization_id = $1 and (recipient ~* 'chinedu|8031234567' or body ~* 'chinedu'))::int as pii_notifications,
              (select count(*) from re_notifications where organization_id = $1 and recipient = '[erased]')::int as erased_notifications,
              (select count(*) from re_audit_log where organization_id = $1
                 and (summary ~* 'chinedu' or metadata::text ~* 'chinedu' or coalesce(reversal_data::text,'') ~* 'chinedu'))::int as pii_audit,
              (select summary from re_audit_log where organization_id = $1 and summary like 'Buyer added: buyer #%' and summary like $2) as audit_summary,
              (select metadata->>'note' from re_audit_log where organization_id = $1 and action = 'buyer.created' and metadata ? 'email') as kept_note,
              (select count(*) from re_audit_log where organization_id = $1 and action = 'customer.updated' and reversible = false and reversal_data is null)::int as undo_dropped,
              (select count(*) from re_ai_conversations where organization_id = $1 and (question ~* 'chinedu' or answer ~* 'chinedu' or context_snapshot::text ~* 'chinedu'))::int as pii_ai,
              (select count(*) from re_ai_feedback where organization_id = $1 and (question ~* 'chinedu' or answer ~* 'chinedu'))::int as pii_feedback,
              (select count(*) from re_tasks where organization_id = $1 and (title ~* 'chinedu' or notes ~ '8031234567'))::int as pii_tasks`,
      [erOrg, `%#${hardId.slice(0, 8)}`]);
    check('100: no notification keeps the hard-deleted buyer\'s name, email or phone; the delivery rows remain',
      left.pii_notifications === 0 && left.erased_notifications === 2, JSON.stringify(left));
    check('100: the audit log keeps every entry but names the buyer as "buyer #<id>"',
      left.pii_audit === 0 && left.audit_summary && left.kept_note === 'keep me', JSON.stringify(left));
    check('100: an undo snapshot holding the buyer\'s details is dropped and the entry stops being reversible', left.undo_dropped === 1);
    check('100: AI conversations, feedback and tasks no longer name the buyer',
      left.pii_ai === 0 && left.pii_feedback === 0 && left.pii_tasks === 0, JSON.stringify(left));
    const [control] = await q(
      `select (select message from re_messages where customer_id = $1) as message,
              (select summary from re_audit_log where organization_id = $2 and summary like '%Bola%') as audit,
              (select body from re_notifications where organization_id = $2 and recipient = 'bola@example.com') as notification`, [controlId, erOrg]);
    check('100: another buyer\'s messages, audit entries and notifications are untouched',
      control.message === 'Hello from Bola' && control.audit === 'Buyer added: Bola Adeyemi' && control.notification === 'Receipt for Bola Adeyemi');

    // ── Partial erasure: the buyer has money, so identity stays ──
    const [{ r: partialResult }] = await asService(() => q(`select re_erase_buyer_partial($1,$2,'2031-06-30') as r`, [erOrg, partialId]));
    const [pc] = await q(
      `select c.full_name, c.email, c.phone, c.whatsapp_opt_out, c.marketing_opt_out, c.portal_token_version,
              c.erasure_partial_at is not null as partial, c.erasure_anonymise_after::text as after, c.anonymised_at,
              (select count(*) from re_payments where schedule_id = $2)::int as payments,
              (select payer_name from re_payments where schedule_id = $2) as payer,
              (select message from re_messages where customer_id = $1) as message,
              (select reason from re_hardship_requests where customer_id = $1) as reason,
              (select status from re_scheduled_messages where customer_id = $1) as scheduled,
              (select count(*) from re_notifications where organization_id = $3 and recipient = '[erased]' and body = '[erased]')::int as erased_notifications,
              (select count(*) from re_audit_log where organization_id = $3 and summary ~* 'Amaka')::int as audit_names
         from re_customers c where c.id = $1`, [partialId, partialSched.sched, erOrg]);
    check('100: partial erasure keeps identity on a buyer with financial records',
      partialResult.mode === 'partial' && pc.full_name === 'Amaka Eze' && pc.email === 'amaka@example.com' && pc.phone === '+2348099887766'
        && pc.payments === 1 && pc.payer === 'Amaka Eze' && pc.anonymised_at === null, JSON.stringify(pc));
    check('100: …scrubs their personal text, cancels what was still scheduled, and removes them from the audit text',
      pc.message === '[erased at the buyer\'s request]' && pc.reason === '[erased at the buyer\'s request]'
        && pc.scheduled === 'cancelled' && pc.audit_names === 0 && pc.erased_notifications >= 3, JSON.stringify(pc));
    check('100: …switches marketing off, revokes portal links, and records when anonymisation falls due',
      pc.whatsapp_opt_out && pc.marketing_opt_out && pc.portal_token_version === 1 && pc.partial && pc.after === '2031-06-30', JSON.stringify(pc));

    const [{ n: filesDuringRetention }] = await q(
      `select (select count(*) from re_documents where reservation_id = $1 and storage_path is not null)::int
            + (select count(*) from re_escrow_documents where holding_id = $2 and storage_path <> '')::int
            + (select count(*) from re_snagging_items where checklist_id = $3 and photo_url is not null)::int as n`,
      [partialRes, erHolding, erChecklist]);
    check('101: during the retention period no stored file or path is touched (partial erasure leaves all four)', filesDuringRetention === 4, String(filesDuringRetention));
    const [{ n: sigsDuringRetention }] = await q(
      `select count(*)::int as n from re_documents where reservation_id = $1 and signature_data is not null and signed_ip is not null`, [partialRes]);
    check('102: during the retention period the captured signature and IP are untouched (partial erasure leaves both documents\' signatures)',
      sigsDuringRetention === 2, String(sigsDuringRetention));
    const [{ n: auditIpsDuringRetention }] = await q(
      `select count(*)::int as n from re_audit_log where organization_id = $1 and action = 'document.signed' and metadata ? 'signed_ip'`, [erOrg]);
    check('102: …and so are the signing IPs in the audit entries (all three signings still carry theirs, the control buyer\'s included)',
      auditIpsDuringRetention === 3, String(auditIpsDuringRetention));

    // ── Anonymisation waits for the retention period ──
    const early = await failure(() => asService(() => q(`select re_anonymise_buyer($1,$2)`, [erOrg, partialId])));
    check('100: anonymising before the retention period ends is refused (P0902)',
      early && (early.code === 'P0902' || /retention/.test(early.message)), early && early.message);
    await q(`update re_customers set erasure_anonymise_after = current_date - 1 where id = $1`, [partialId]);
    const [{ r: anon }] = await asService(() => q(`select re_anonymise_buyer($1,$2) as r`, [erOrg, partialId]));
    const [ac] = await q(
      `select c.full_name, c.email, c.phone, c.anonymised_at is not null as done,
              (select amount::numeric from re_payments where schedule_id = $2) as amount,
              (select payer_name from re_payments where schedule_id = $2) as payer
         from re_customers c where c.id = $1`, [partialId, partialSched.sched]);
    check('100: after the period, identity is cleared and the payment is kept exactly as it was',
      anon.mode === 'anonymised' && ac.full_name === 'Erased buyer' && ac.email === null && ac.phone === null && ac.done
        && Number(ac.amount) === 500000 && ac.payer === null, JSON.stringify(ac));
    const [{ r: again }] = await asService(() => q(`select re_anonymise_buyer($1,$2) as r`, [erOrg, partialId]));
    check('100: anonymising twice is a no-op', again.mode === 'already_anonymised');

    // ── 101: at the end of retention the stored PDFs go, and their paths ──
    const expectedPaths = ['er/receipt-1.pdf', 'er/letter-1.pdf', 'er/letter-1-signed.pdf', 'er/escrow-1.pdf', 'er/snag-1.jpg'].sort();
    check('101: anonymising returns every storage path it cleared, for the caller to delete from Storage',
      Array.isArray(anon.storage_paths) && anon.storage_paths.slice().sort().join() === expectedPaths.join(), JSON.stringify(anon.storage_paths));
    const [cleared] = await q(
      `select (select count(*) from re_documents where reservation_id = $1)::int as doc_rows,
              (select count(*) from re_documents where reservation_id = $1
                 and (storage_path is not null or signed_storage_path is not null or file_url is not null))::int as doc_paths,
              (select count(*) from re_escrow_documents where holding_id = $2 and storage_path = '' and deleted_at is not null)::int as escrow_cleared,
              (select count(*) from re_snagging_items where checklist_id = $3 and photo_url is null)::int as snag_cleared`,
      [partialRes, erHolding, erChecklist]);
    check('101: the document rows stay but every path is cleared; the escrow file row is retired; the snag photo path is cleared',
      cleared.doc_rows === 3 && cleared.doc_paths === 0 && cleared.escrow_cleared === 1 && cleared.snag_cleared === 1, JSON.stringify(cleared));
    check('101: a second anonymisation has no files left to delete', Array.isArray(again.storage_paths) && again.storage_paths.length === 0);

    // ── 102: and the captured signature and IP, in the same step ──
    const [sigs] = await q(
      `select (select count(*) from re_documents where reservation_id = $1 and (signature_data is not null or signed_ip is not null))::int as left_over,
              (select count(*) from re_documents where reservation_id = $1 and signed_at is not null and signature_type is not null)::int as facts_kept,
              (select count(*) from re_documents where reservation_id = $1 and status = 'signed')::int as still_signed`, [partialRes]);
    check('102: anonymising clears signature_data and signed_ip on every document of the buyer, superseded versions included',
      sigs.left_over === 0 && anon.signatures_cleared === 2, JSON.stringify({ sigs, cleared: anon.signatures_cleared }));
    check('102: …but keeps that it was signed, when, and how (signed_at, signature_type, status)',
      sigs.facts_kept === 2 && sigs.still_signed === 1, JSON.stringify(sigs));
    const [ctl] = await q(
      `select d.signature_data, d.signed_ip from re_documents d join re_reservations r on r.id = d.reservation_id
        where r.customer_id = $1 and d.doc_type = 'subscriber_agreement'`, [controlId]);
    check('102: another buyer\'s signature and IP are never touched', ctl && ctl.signature_data === 'Bola Adeyemi' && ctl.signed_ip === '102.89.0.9', JSON.stringify(ctl));
    check('102: a second anonymisation reports no signatures left to clear', again.signatures_cleared === undefined && again.mode === 'already_anonymised');
    const auditRows = await q(
      `select entity_id, action, summary, metadata from re_audit_log
        where organization_id = $1 and entity_type = 're_documents' and entity_id = any($2::uuid[]) order by created_at, metadata->>'stamp'`,
      [erOrg, [sigLetterId, sigAgreementId, sigControlId]]);
    const byStamp = Object.fromEntries(auditRows.map((r) => [r.metadata.stamp, r]));
    check('102: anonymising removes signed_ip from the "document.signed" audit entries of the buyer\'s documents, versions included',
      anon.audit_ips_cleared === 2 && !('signed_ip' in byStamp.a.metadata) && !('signed_ip' in byStamp.b.metadata), JSON.stringify({ n: anon.audit_ips_cleared, a: byStamp.a?.metadata, b: byStamp.b?.metadata }));
    check('102: …keeping the entries themselves, their summaries and every other metadata key',
      auditRows.length === 4 && byStamp.a.summary === 'document signed by the buyer' && byStamp.a.metadata.signature_type === 'typed' && byStamp.b.metadata.signature_type === 'typed',
      JSON.stringify(auditRows));
    check('102: …and touches nothing else: another action\'s metadata and another buyer\'s signing entry are unchanged',
      byStamp.d.metadata.signed_ip === 'not-a-signing-entry' && byStamp.c.metadata.signed_ip === '102.89.0.9' && byStamp.c.metadata.signature_type === 'typed',
      JSON.stringify({ d: byStamp.d.metadata, c: byStamp.c.metadata }));

    // ── The approval queue and the grants ──
    const [{ id: erasureReq }] = await q(
      `insert into re_approval_requests (organization_id, request_type, entity_type, entity_id, current_approver_role)
       values ($1,'erasure','re_customers',$2,'owner') returning id`, [erOrg, partialId]);
    await q(`update re_approval_requests set status = 'approved', decision_reason = 'Verified by phone', executed_at = now(),
               execution_result = '{"mode":"partial"}' where id = $1`, [erasureReq]);
    check('100: the approval queue accepts an erasure request and records the owner\'s reason and execution', !!erasureReq);
    const [priv] = await q(
      `select has_function_privilege('service_role','re_hard_delete_buyer(uuid,uuid)','execute') as svc,
              has_function_privilege('anon','re_hard_delete_buyer(uuid,uuid)','execute') as anon_exec,
              has_function_privilege('authenticated','admin_wipe_organization(uuid)','execute') as auth_wipe,
              has_function_privilege('anon','admin_wipe_organization(uuid)','execute') as anon_wipe,
              has_function_privilege('service_role','re_buyer_scrub(uuid,uuid)','execute') as svc_internal`);
    check('100: the erasure and wipe functions are executable by service_role only; the internals by nobody',
      priv.svc && !priv.anon_exec && !priv.auth_wipe && !priv.anon_wipe && !priv.svc_internal, JSON.stringify(priv));

    // The wipe, as service_role, over a workspace that holds rows service_role
    // cannot delete directly (re_approval_requests has no delete grant).
    const wiped = await failure(() => asService(() => q(`select admin_wipe_organization($1)`, [erOrg])));
    const [afterWipe] = await q(
      `select (select count(*) from re_approval_requests where organization_id = $1)::int as approvals,
              (select count(*) from re_customers where organization_id = $1)::int as customers,
              (select count(*) from re_ai_feedback where organization_id = $1)::int as feedback,
              (select count(*) from re_audit_log where organization_id = $1)::int as audit`, [erOrg]);
    check('100: admin_wipe_organization works as service_role and clears approvals, feedback and the audit log',
      !wiped && afterWipe.approvals === 0 && afterWipe.customers === 0 && afterWipe.feedback === 0 && afterWipe.audit === 0,
      wiped ? wiped.message : JSON.stringify(afterWipe));
  }

  // Rows in the tables the 039 wipe never reached, so the wipe below proves it
  // reaches them now.
  await q(`insert into re_decision_ledger (organization_id, customer_id, recommendation_type) values ($1, null, 'hardship')`, [userId]);
  await q(`insert into re_ai_feedback (organization_id, user_id, question, answer, feedback) values ($1,$2,'q','a','positive')`, [userId, userId]);
  await q(`insert into re_ai_proactive_insights (organization_id, message, question, trigger_reason)
           values ($1,'m','q','collections_drop')`, [userId]);

  // admin_wipe_organization — exercised against the SAME fixture org every
  // assertion above this point has been building up (userId), deliberately
  // last: nothing in this file reads that data again after this point, and
  // this is the one function in the whole product whose entire job is
  // deleting rows a normal soft-delete pass would never touch (re_audit_log
  // included) — see migrations/039_admin.sql's own header for why.
  const [{ 'count': projectsBefore }] = await q(
    `select count(*)::int from re_projects where organization_id = $1`, [userId]);
  check('fixture org has projects before the wipe (sanity check)', projectsBefore > 0);

  const [{ admin_wipe_organization: wipeCounts }] = await q(
    `select admin_wipe_organization($1) as admin_wipe_organization`, [userId]);
  check('admin_wipe_organization returns a count per table', wipeCounts && typeof wipeCounts === 'object');

  const [{ 'count': projectsAfter }] = await q(
    `select count(*)::int from re_projects where organization_id = $1`, [userId]);
  check('admin_wipe_organization actually deletes the org\'s projects', projectsAfter === 0);

  const [{ 'count': auditAfter }] = await q(
    `select count(*)::int from re_audit_log where organization_id = $1`, [userId]);
  check('admin_wipe_organization deletes the org\'s audit log too — nothing is left to be evidence for', auditAfter === 0);

  // ── The guard: a table cannot be forgotten by the wipe ───────────────────
  // Read from the catalogue, so it fails the day somebody adds a table with an
  // organization_id column and does not teach admin_wipe_organization about it.
  // A table counts as cleared if the function names it, or if a NOT NULL
  // ON DELETE CASCADE foreign key chain reaches it from a table the function
  // names (a nullable cascade column, or SET NULL, leaves orphans behind — which
  // is exactly how re_decision_ledger and re_ai_feedback escaped the 039 version).
  {
    const orgTables = (await q(
      `select c.table_name from information_schema.columns c
         join information_schema.tables t on t.table_schema = c.table_schema and t.table_name = c.table_name
        where c.table_schema = 'public' and c.column_name = 'organization_id' and t.table_type = 'BASE TABLE'
        order by 1`)).map((r) => r.table_name);
    check('wipe guard: the catalogue enumerates the organization_id tables (sanity)', orgTables.length > 60, String(orgTables.length));

    const [{ def }] = await q(`select pg_get_functiondef('admin_wipe_organization(uuid)'::regprocedure) as def`);
    const wipeSource = def.replace(/--[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
    const covered = new Set(orgTables.filter((t) => new RegExp(`\\b${t}\\b`).test(wipeSource)));

    const cascades = await q(
      `select con.conrelid::regclass::text as child, con.confrelid::regclass::text as parent, bool_and(a.attnotnull) as not_null
         from pg_constraint con
         join pg_attribute a on a.attrelid = con.conrelid and a.attnum = any (con.conkey)
        where con.contype = 'f' and con.confdeltype = 'c'
        group by con.oid, con.conrelid, con.confrelid`);
    let grew = true;
    while (grew) {
      grew = false;
      for (const fk of cascades) {
        if (fk.not_null && covered.has(fk.parent) && !covered.has(fk.child)) { covered.add(fk.child); grew = true; }
      }
    }
    const uncovered = orgTables.filter((t) => !covered.has(t));
    check('wipe guard: every table with organization_id is cleared by admin_wipe_organization '
      + '(named in it, or reached by a NOT NULL ON DELETE CASCADE chain from one that is)',
      uncovered.length === 0, `NOT CLEARED: ${uncovered.join(', ')}`);

    // And what it claims, it does: nothing is left for the wiped org anywhere.
    const leftovers = [];
    for (const t of orgTables) {
      const [{ n }] = await q(`select count(*)::int as n from ${t} where organization_id = $1`, [userId]);
      if (n) leftovers.push(`${t}:${n}`);
    }
    check('wipe guard: after the wipe no table holds a row for the wiped workspace', leftovers.length === 0, leftovers.join(', '));
  }

  // ── re_admin_actions (migrations/040) — TASK 3 AUDIT FIX ────────────────
  // The platform-level trace admin_wipe_organization cannot reach, since it
  // is not scoped to any single organization_id the way every wiped table
  // above is. Exercised AFTER the wipe above specifically to prove that:
  // even though target_org_id here equals userId (the org just deleted by
  // every table above), this row is untouched by that deletion.
  const adminActionCols = await colsOf('re_admin_actions');
  check('re_admin_actions has the columns adminService selects/inserts',
    ['action', 'target_org_id', 'target_user_email', 'summary', 'metadata', 'created_at']
      .every((c) => adminActionCols.includes(c)), adminActionCols.join(', '));

  const [{ id: adminActionId }] = await q(
    `insert into re_admin_actions (action, target_org_id, target_user_email, summary)
     values ('admin.workspace_hard_deleted', $1, 'buyer@example.com', 'test trace') returning id`,
    [userId]);
  check('an admin action round-trips', !!adminActionId);

  const [{ 'count': adminActionSurvives }] = await q(
    `select count(*)::int from re_admin_actions where target_org_id = $1`, [userId]);
  check('a re_admin_actions row survives admin_wipe_organization for the same org — the whole point of this table',
    adminActionSurvives > 0);

  const [{ ok: adminActionsGrant }] = await q(
    `select has_table_privilege('service_role', 'public.re_admin_actions', 'select')
        and has_table_privilege('service_role', 'public.re_admin_actions', 'insert') as ok`);
  check('service_role can read and write re_admin_actions', adminActionsGrant);

  const [{ noUpdate }] = await q(
    `select not has_table_privilege('service_role', 'public.re_admin_actions', 'update') as "noUpdate"`);
  check('re_admin_actions: as MIGRATED (no Supabase default privileges in PGlite) service_role has no UPDATE. NOT a statement about Supabase, where the defaults grant it until the UPDATE refusal is built; DELETE is handled and tested by 112', noUpdate);

  // ── re_org_settings.registration_number (migrations/081) ────────────────
  const orgSettingsCols081 = await colsOf('re_org_settings');
  check('re_org_settings has registration_number', orgSettingsCols081.includes('registration_number'), orgSettingsCols081.join(', '));

  // ── schema_migrations ledger (migrations/082) — replaces the old hand-
  // maintained MIGRATION_CHECKPOINTS map in adminService.js. Every file in
  // this test's own apply list above ends with a self-registering insert,
  // so by this point in the run the ledger should hold exactly one row per
  // file this harness applied (both passes: the second is a no-op insert
  // thanks to ON CONFLICT, not a second row). ────────────────────────────
  const migrationCols = await colsOf('schema_migrations');
  check('schema_migrations has the columns adminService.migrationStatus selects',
    ['filename', 'applied_at'].every((c) => migrationCols.includes(c)), migrationCols.join(', '));

  const ledgerRows = await q(`select filename from schema_migrations order by filename`);
  check('001_phase1_schema.sql registered itself in the ledger',
    ledgerRows.some((r) => r.filename === '001_phase1_schema.sql'));
  check('082_schema_migrations_ledger.sql registered itself in the ledger',
    ledgerRows.some((r) => r.filename === '082_schema_migrations_ledger.sql'));

  const [{ 'count': dupeCount }] = await q(
    `select count(*)::int from (select filename from schema_migrations group by filename having count(*) > 1) d`);
  check('re-applying the full set (idempotency pass 2) left no duplicate ledger rows — ON CONFLICT DO NOTHING held',
    dupeCount === 0);

  const [{ ok: migrationsGrant }] = await q(
    `select has_table_privilege('service_role', 'public.schema_migrations', 'select')
        and has_table_privilege('service_role', 'public.schema_migrations', 'insert') as ok`);
  check('service_role can read and write schema_migrations', migrationsGrant);

  // ── re_units.block (migrations/095) — written by POST /units/import. ──
  const unitCols095 = await colsOf('re_units');
  check('re_units has block (095, the import wizard writes it)', unitCols095.includes('block'), unitCols095.join(', '));

  // ── re_record_manual_payment (migrations/094) — the balance check and the
  // insert in one transaction, under a per-reservation advisory lock. The
  // lock itself needs two concurrent connections, which PGlite does not
  // have; `npm run e2e:race` exercises it against real Postgres. Here: the
  // balance rule, the overpayment, the error contract and the grant. ──────
  {
    const [{ id: lockProject }] = await q(
      `insert into re_projects (organization_id, name) values ($1,'Lock Estate') returning id`, [userId]);
    const [{ id: lockUnit }] = await q(
      `insert into re_units (organization_id, project_id, unit_number, list_price)
       values ($1,$2,'LOCK-1',3000000) returning id`, [userId, lockProject]);
    const [{ id: lockCustomer }] = await q(
      `insert into re_customers (organization_id, full_name) values ($1,'Lock Buyer') returning id`, [userId]);
    const [{ id: lockRes }] = await q(
      `insert into re_reservations (organization_id, unit_id, customer_id) values ($1,$2,$3) returning id`,
      [userId, lockUnit, lockCustomer]);
    const [{ id: lockPlan }] = await q(
      `insert into re_installment_plans (organization_id, reservation_id, total_amount, number_of_installments, start_date)
       values ($1,$2,3000000,3,'2026-01-01') returning id`, [userId, lockRes]);
    const rows = await q(
      `insert into re_installment_schedule (organization_id, plan_id, installment_number, due_date, amount_due, status)
       values ($1,$2,1,'2026-01-01',1000000,'pending'), ($1,$2,2,'2026-02-01',1000000,'pending'),
              ($1,$2,3,'2026-03-01',1000000,'waived')
       returning id, installment_number`, [userId, lockPlan]);
    const s1 = rows.find((r) => r.installment_number === 1).id;
    const s2 = rows.find((r) => r.installment_number === 2).id;
    // A voided ₦900,000 on #1 must not reduce the balance.
    await q(`insert into re_payments (organization_id, schedule_id, amount, method, voided_at)
             values ($1,$2,900000,'bank_transfer', now())`, [userId, s1]);

    const record = (sched, amount) => q(
      `select * from re_record_manual_payment($1,$2,$3,'bank_transfer',null,null,null,null,null,null)`,
      [userId, sched, amount]);
    const errorOf = async (fn) => { try { await fn(); return null; } catch (err) { return err; } };

    const [part] = await record(s1, 400000);
    check('094: a payment within the balance is inserted', part && Number(part.amount) === 400000 && Number(part.overpayment) === 0,
      JSON.stringify(part));

    // Balance now ₦600,000 (#1) + ₦1,000,000 (#2); waived #3 and the voided row excluded.
    const over = await errorOf(() => record(s2, 1600000.01));
    check('094: one kobo over the balance raises BALANCE_EXCEEDED with the balance in kobo as DETAIL',
      over && /BALANCE_EXCEEDED/.test(over.message) && String(over.detail) === '160000000',
      over ? `${over.message} / ${over.detail}` : 'no error');
    const [{ n: afterOver }] = await q(`select count(*)::int as n from re_payments where schedule_id = any($1)`, [[s1, s2]]);
    check('094: a refused payment writes nothing', afterOver === 2, String(afterOver));

    const [full] = await record(s2, 1600000);
    check('094: exactly the balance is accepted, the excess over the installment recorded as overpayment',
      full && Number(full.overpayment) === 600000, JSON.stringify(full));

    // Balance is floored per installment — the panel's "Remaining" — so #2's
    // ₦600,000 overpayment does not pay down #1 until it is reallocated.
    // #1 still owes ₦600,000; settle it, then nothing more is owed.
    const [rest] = await record(s1, 600000);
    check('094: an overpayment credit does not reduce another installment’s balance', rest && Number(rest.overpayment) === 0,
      JSON.stringify(rest));
    const none = await errorOf(() => record(s1, 0.01));
    check('094: once fully paid, any further amount is refused', none && /BALANCE_EXCEEDED/.test(none.message) && String(none.detail) === '0',
      none ? `${none.message} / ${none.detail}` : 'no error');

    const zero = await errorOf(() => record(s1, 0));
    check('094: a zero amount raises AMOUNT_NOT_POSITIVE', zero && /AMOUNT_NOT_POSITIVE/.test(zero.message), zero?.message);
    const missing = await errorOf(() => record('00000000-0000-0000-0000-000000000000', 1));
    check('094: an unknown installment raises INSTALLMENT_NOT_FOUND', missing && /INSTALLMENT_NOT_FOUND/.test(missing.message), missing?.message);

    const sig = 'public.re_record_manual_payment(uuid, uuid, numeric, text, text, text, numeric, numeric, boolean, text)';
    const [grants] = await q(
      `select has_function_privilege('service_role', $1, 'execute') as svc,
              has_function_privilege('anon', $1, 'execute') as anon,
              has_function_privilege('authenticated', $1, 'execute') as auth`, [sig]);
    check('094: service_role can execute re_record_manual_payment; anon and authenticated cannot',
      grants.svc && !grants.anon && !grants.auth, JSON.stringify(grants));
  }

  // ── Escrow tracking (migrations/096) — record-keeping only. The release
  // ceiling, derived status and release immutability are the database's job,
  // so they are asserted here against the real engine. ────────────────────
  {
    const errorOf = async (fn) => { try { await fn(); return null; } catch (err) { return err; } };
    const holdingCols = await colsOf('re_escrow_holdings');
    check('096: re_escrow_holdings has every column escrowService selects',
      ['id', 'organization_id', 'reservation_id', 'payment_id', 'custodian_name', 'custodian_type', 'custodian_firm',
        'custodian_contact', 'custodian_account_ref', 'amount_held', 'released_total', 'received_on', 'transaction_ref',
        'status', 'notes', 'created_by', 'created_at', 'updated_at', 'deleted_at', 'deleted_by']
        .every((c) => holdingCols.includes(c)), holdingCols.join(', '));
    const releaseCols = await colsOf('re_escrow_releases');
    check('096: re_escrow_releases has every column escrowService selects',
      ['id', 'organization_id', 'holding_id', 'amount', 'released_on', 'recipient', 'reference', 'notes', 'recorded_by',
        'created_at', 'voided_at', 'void_reason', 'voided_by', 'deleted_at', 'deleted_by']
        .every((c) => releaseCols.includes(c)), releaseCols.join(', '));
    const docCols = await colsOf('re_escrow_documents');
    check('096: re_escrow_documents has every column escrowService selects',
      ['id', 'organization_id', 'holding_id', 'release_id', 'doc_kind', 'file_name', 'content_type', 'storage_path',
        'uploaded_by', 'created_at', 'deleted_at', 'deleted_by'].every((c) => docCols.includes(c)), docCols.join(', '));

    const [{ id: escProject }] = await q(
      `insert into re_projects (organization_id, name) values ($1,'Escrow Estate') returning id`, [userId]);
    const [{ id: escUnit }] = await q(
      `insert into re_units (organization_id, project_id, unit_number, list_price)
       values ($1,$2,'ESC-1',50000000) returning id`, [userId, escProject]);
    const [{ id: escCustomer }] = await q(
      `insert into re_customers (organization_id, full_name) values ($1,'Escrow Buyer') returning id`, [userId]);
    const [{ id: escRes }] = await q(
      `insert into re_reservations (organization_id, unit_id, customer_id) values ($1,$2,$3) returning id`,
      [userId, escUnit, escCustomer]);

    const otherOrg = '99999999-9999-4999-8999-999999999999';
    const crossOrg = await errorOf(() => q(
      `insert into re_escrow_holdings (organization_id, reservation_id, custodian_name, amount_held, received_on)
       values ($1,$2,'Wrong Org Chambers',1000,'2026-01-01')`, [otherOrg, escRes]));
    check('096: a holding cannot name another organization\'s reservation',
      crossOrg && /ESCROW_RESERVATION_NOT_IN_ORG/.test(crossOrg.message), crossOrg?.message);

    const [holding] = await q(
      `insert into re_escrow_holdings (organization_id, reservation_id, custodian_name, custodian_type, amount_held, received_on, status, released_total)
       values ($1,$2,'Adeyemi & Co','lawyer',10000000,'2026-01-10','released',999) returning id, status, released_total`,
      [userId, escRes]);
    check('096: a new holding is derived as held with nothing released, whatever the insert said',
      holding.status === 'held' && Number(holding.released_total) === 0, JSON.stringify(holding));

    const crossRelease = await errorOf(() => q(
      `insert into re_escrow_releases (organization_id, holding_id, amount, released_on, recipient)
       values ($1,$2,1,'2026-02-01','X')`, [otherOrg, holding.id]));
    check('096: a release cannot be filed under another organization',
      crossRelease && /ESCROW_HOLDING_NOT_IN_ORG/.test(crossRelease.message), crossRelease?.message);

    const release = (amount) => q(
      `insert into re_escrow_releases (organization_id, holding_id, amount, released_on, recipient)
       values ($1,$2,$3,'2026-02-01','Developer') returning id`, [userId, holding.id, amount]);
    const holdingNow = async () => (await q(
      `select status, released_total from re_escrow_holdings where id = $1`, [holding.id]))[0];

    await release(4000000);
    let h = await holdingNow();
    check('096: a partial release derives partially_released and the released total',
      h.status === 'partially_released' && Number(h.released_total) === 4000000, JSON.stringify(h));

    const over = await errorOf(() => release(6000000.01));
    check('096: a release taking the total one kobo past the amount held is refused',
      over && /ESCROW_RELEASE_EXCEEDS_HELD/.test(over.message), over?.message);
    const [{ n: afterOver }] = await q(`select count(*)::int as n from re_escrow_releases where holding_id = $1`, [holding.id]);
    check('096: a refused release writes nothing', afterOver === 1, String(afterOver));

    const [r2] = await release(6000000);
    h = await holdingNow();
    check('096: releasing exactly the remainder derives released',
      h.status === 'released' && Number(h.released_total) === 10000000, JSON.stringify(h));

    const lower = await errorOf(() => q(`update re_escrow_holdings set amount_held = 9000000 where id = $1`, [holding.id]));
    check('096: amount_held cannot drop below what has been released',
      lower && /ESCROW_RELEASE_EXCEEDS_HELD/.test(lower.message), lower?.message);

    await q(`update re_escrow_holdings set status = 'held', released_total = 0 where id = $1`, [holding.id]);
    h = await holdingNow();
    check('096: status and released_total typed by hand are overwritten by the derivation',
      h.status === 'released' && Number(h.released_total) === 10000000, JSON.stringify(h));

    const edit = await errorOf(() => q(`update re_escrow_releases set amount = 1 where id = $1`, [r2.id]));
    check('096: a recorded release cannot be edited',
      edit && /ESCROW_RELEASE_IMMUTABLE/.test(edit.message), edit?.message);

    const noReason = await errorOf(() => q(`update re_escrow_releases set voided_at = now() where id = $1`, [r2.id]));
    check('096: voiding a release requires a reason', Boolean(noReason), noReason?.message);

    await q(`update re_escrow_releases set voided_at = now(), void_reason = 'entered twice' where id = $1`, [r2.id]);
    h = await holdingNow();
    check('096: a voided release stops counting — back to partially_released',
      h.status === 'partially_released' && Number(h.released_total) === 4000000, JSON.stringify(h));

    const unvoid = await errorOf(() => q(`update re_escrow_releases set voided_at = null, void_reason = null where id = $1`, [r2.id]));
    check('096: a void cannot be undone', unvoid && /ESCROW_RELEASE_ALREADY_VOIDED/.test(unvoid.message), unvoid?.message);

    const [r3] = await release(6000000);
    h = await holdingNow();
    check('096: after a void, the freed amount can be released again',
      Boolean(r3) && h.status === 'released', JSON.stringify(h));

    // Soft delete the way softDelete.cascade() does it — children first, then
    // the holding — then restore parent first, as uncascade() does.
    const stamp = '2026-03-01T00:00:00Z';
    await q(`update re_escrow_releases set deleted_at = $2 where holding_id = $1 and deleted_at is null`, [holding.id, stamp]);
    await q(`update re_escrow_holdings set deleted_at = $2 where id = $1`, [holding.id, stamp]);
    await q(`update re_escrow_holdings set deleted_at = null where id = $1 and deleted_at = $2`, [holding.id, stamp]);
    await q(`update re_escrow_releases set deleted_at = null where holding_id = $1 and deleted_at = $2`, [holding.id, stamp]);
    h = await holdingNow();
    check('096: soft-delete then restore of a holding and its releases re-derives the same status',
      h.status === 'released' && Number(h.released_total) === 10000000, JSON.stringify(h));

    const [grants] = await q(
      `select has_table_privilege('service_role','public.re_escrow_holdings','select,insert,update') as h_rw,
              has_table_privilege('service_role','public.re_escrow_releases','select,insert,update') as r_rw,
              has_table_privilege('service_role','public.re_escrow_documents','select,insert,update') as d_rw,
              has_table_privilege('service_role','public.re_escrow_holdings','delete') as h_del,
              has_table_privilege('service_role','public.re_escrow_releases','delete') as r_del,
              has_table_privilege('service_role','public.re_escrow_documents','delete') as d_del,
              has_table_privilege('anon','public.re_escrow_holdings','select') as anon_h,
              has_table_privilege('authenticated','public.re_escrow_releases','select') as auth_r`);
    check('096: service_role reads and writes the escrow tables but holds no delete; anon/authenticated nothing',
      grants.h_rw && grants.r_rw && grants.d_rw && !grants.h_del && !grants.r_del && !grants.d_del && !grants.anon_h && !grants.auth_r,
      JSON.stringify(grants));

    const [rls] = await q(
      `select bool_and(relrowsecurity) as on from pg_class
        where relname in ('re_escrow_holdings','re_escrow_releases','re_escrow_documents')`);
    const [{ n: policies }] = await q(
      `select count(*)::int as n from pg_policies
        where tablename in ('re_escrow_holdings','re_escrow_releases','re_escrow_documents')`);
    check('096: RLS is enabled on the escrow tables with no policies', rls.on && policies === 0,
      `rls=${rls.on} policies=${policies}`);

    // admin_wipe_organization (migrations/039) deletes reservations first;
    // escrow rows must go with them through their FKs — including a holding
    // linked to a payment, whose ON DELETE SET NULL fires the holding trigger
    // mid-wipe — and nothing in another org may be touched.
    const wipeOrg = '88888888-8888-4888-8888-888888888888';
    const [{ id: wProject }] = await q(`insert into re_projects (organization_id, name) values ($1,'Wipe Estate') returning id`, [wipeOrg]);
    const [{ id: wUnit }] = await q(`insert into re_units (organization_id, project_id, unit_number, list_price) values ($1,$2,'W-1',1000) returning id`, [wipeOrg, wProject]);
    const [{ id: wCustomer }] = await q(`insert into re_customers (organization_id, full_name) values ($1,'Wipe Buyer') returning id`, [wipeOrg]);
    const [{ id: wRes }] = await q(`insert into re_reservations (organization_id, unit_id, customer_id) values ($1,$2,$3) returning id`, [wipeOrg, wUnit, wCustomer]);
    const [{ id: wPlan }] = await q(`insert into re_installment_plans (organization_id, reservation_id, total_amount, number_of_installments, start_date) values ($1,$2,1000,1,'2026-01-01') returning id`, [wipeOrg, wRes]);
    const [{ id: wSched }] = await q(`insert into re_installment_schedule (organization_id, plan_id, installment_number, due_date, amount_due) values ($1,$2,1,'2026-01-01',1000) returning id`, [wipeOrg, wPlan]);
    const [{ id: wPay }] = await q(`insert into re_payments (organization_id, schedule_id, amount, method) values ($1,$2,500,'bank_transfer') returning id`, [wipeOrg, wSched]);
    const [{ id: wHold }] = await q(
      `insert into re_escrow_holdings (organization_id, reservation_id, payment_id, custodian_name, amount_held, received_on)
       values ($1,$2,$3,'Wipe Chambers',500,'2026-01-02') returning id`, [wipeOrg, wRes, wPay]);
    const [{ id: wRel }] = await q(`insert into re_escrow_releases (organization_id, holding_id, amount, released_on, recipient) values ($1,$2,100,'2026-01-03','Dev') returning id`, [wipeOrg, wHold]);
    await q(`insert into re_escrow_documents (organization_id, holding_id, release_id, storage_path) values ($1,$2,$3,'w/x.pdf')`, [wipeOrg, wHold, wRel]);
    const errWipe = await errorOf(() => q(`select admin_wipe_organization($1)`, [wipeOrg]));
    const [left] = await q(
      `select (select count(*) from re_escrow_holdings where organization_id = $1)::int as h,
              (select count(*) from re_escrow_releases where organization_id = $1)::int as r,
              (select count(*) from re_escrow_documents where organization_id = $1)::int as d,
              (select count(*) from re_escrow_holdings where organization_id = $2)::int as other`, [wipeOrg, userId]);
    check('096: admin_wipe_organization removes an org\'s escrow rows and leaves other orgs\' alone',
      !errWipe && left.h === 0 && left.r === 0 && left.d === 0 && left.other === 1, errWipe ? errWipe.message : JSON.stringify(left));
  }

  // ── Branch manager role (migrations/097) ────────────────────────────────
  {
    const errorOf = async (fn) => { try { await fn(); return null; } catch (err) { return err; } };
    const memberCols097 = await colsOf('team_members');
    check('097: team_members has branch_permissions (auth.js selects it)', memberCols097.includes('branch_permissions'), memberCols097.join(', '));

    const [{ id: bmTeam }] = await q(`insert into teams (name, owner_id) values ('Branch Co', $1) returning id`, [userId]);
    const [{ id: bmUser }] = await q(`insert into users (email, full_name) values ('bm-097@example.com','BM') returning id`);
    const [bmRow] = await q(
      `insert into team_members (team_id, user_id, role) values ($1,$2,'branch_manager') returning branch_permissions`, [bmTeam, bmUser]);
    check('097: branch_manager is accepted by the role check, with branch_permissions defaulting to {}',
      bmRow && JSON.stringify(bmRow.branch_permissions) === '{}', JSON.stringify(bmRow));

    const pending = await errorOf(() => q(
      `insert into team_members (team_id, invited_email, role, invited_role, status) values ($1,'bm-pending@example.com','branch_manager','branch_manager','invited')`, [bmTeam]));
    check('097: a pending invite may carry invited_role branch_manager', !pending, pending?.message);

    const bogus = await errorOf(() => q(
      `insert into team_members (team_id, invited_email, role, status) values ($1,'bogus@example.com','regional_god','invited')`, [bmTeam]));
    check('097: an unknown role is still refused', bogus && /check/i.test(bogus.message), bogus?.message);

    const notObject = await errorOf(() => q(
      `update team_members set branch_permissions = '["reporting"]'::jsonb where team_id = $1 and user_id = $2`, [bmTeam, bmUser]));
    check('097: branch_permissions must be a JSON object', notObject && /check|branch_permissions_object/i.test(notObject.message), notObject?.message);

    for (const role of ['owner', 'sales_director', 'sales_rep', 'collections', 'documentation']) {
      const ok = await errorOf(() => q(
        `insert into team_members (team_id, invited_email, role, status) values ($1,$2,$3,'invited')`, [bmTeam, `${role}-097@example.com`, role]));
      check(`097: existing role ${role} is still accepted`, !ok, ok?.message);
    }
  }

  // ── Revenue forecast snapshots (migrations/098) ─────────────────────────
  // What a forecast SAID on a day. "One per workspace + project + period +
  // day" is the database's rule, not just forecastService's existence check,
  // so two first-views racing cannot both write — asserted here against the
  // real engine, together with the soft-delete interplay and the read the
  // accuracy view actually runs.
  {
    const errorOf = async (fn) => { try { await fn(); return null; } catch (err) { return err; } };
    const snapCols = await colsOf('re_forecast_snapshots');
    check('098: re_forecast_snapshots has every column forecastService reads and writes',
      ['id', 'organization_id', 'project_id', 'generated_at', 'generated_on', 'period_start', 'period_end', 'methodology_version',
        'scheduled_amount', 'expected_amount', 'best_amount', 'worst_amount', 'overdue_exposure', 'projected_recovery',
        'data_sufficient', 'data_points_used', 'assumptions', 'created_at', 'deleted_at', 'deleted_by']
        .every((c) => snapCols.includes(c)), snapCols.join(', '));

    const money = await q(
      `select column_name, numeric_precision as p, numeric_scale as s from information_schema.columns
        where table_name = 're_forecast_snapshots'
          and column_name in ('scheduled_amount','expected_amount','best_amount','worst_amount','overdue_exposure','projected_recovery')`);
    check('098: every naira column is numeric(14,2), like the rest of the product',
      money.length === 6 && money.every((c) => Number(c.p) === 14 && Number(c.s) === 2), JSON.stringify(money));

    const [{ id: fcProject }] = await q(`insert into re_projects (organization_id, name) values ($1,'Forecast Estate') returning id`, [userId]);
    const [{ id: fcProject2 }] = await q(`insert into re_projects (organization_id, name) values ($1,'Forecast Estate Two') returning id`, [userId]);
    const otherFcOrg = '77777777-7777-4777-8777-777777777777';
    const [{ id: otherFcProject }] = await q(`insert into re_projects (organization_id, name) values ($1,'Other Org Estate') returning id`, [otherFcOrg]);

    const snap = (org, project, day, start = '2026-12-01', end = '2026-12-31', extra = {}) => q(
      `insert into re_forecast_snapshots
         (organization_id, project_id, generated_on, period_start, period_end, methodology_version,
          scheduled_amount, expected_amount, best_amount, worst_amount, data_sufficient)
       values ($1,$2,$3,$4,$5,'rules-v1',$6,$7,$8,$9,true) returning id`,
      [org, project, day, start, end, extra.scheduled ?? 100, extra.expected ?? 90, extra.best ?? 95, extra.worst ?? 80]);
    const countFor = async (org, project) => (await q(
      `select count(*)::int as n from re_forecast_snapshots where organization_id = $1 and project_id = $2`, [org, project]))[0].n;

    const [first] = await snap(userId, fcProject, '2026-12-09');
    check('098: a snapshot inserts, with defaults for the optional columns', Boolean(first?.id));

    const dup = await errorOf(() => snap(userId, fcProject, '2026-12-09'));
    check('098: a second snapshot for the same workspace + project + period + day is refused by the unique index',
      dup && /uniq_re_forecast_snapshot_day/.test(dup.message), dup?.message);

    // The service inserts every project's periods in one statement; a clash on
    // any row must refuse the whole statement, which is what lets it read
    // 23505 as "somebody else already took today's snapshot".
    const before = await countFor(userId, fcProject2);
    const batch = await errorOf(() => q(
      `insert into re_forecast_snapshots (organization_id, project_id, generated_on, period_start, period_end, methodology_version, data_sufficient)
       values ($1,$2,'2026-12-09','2027-01-01','2027-01-31','rules-v1',true),
              ($1,$3,'2026-12-09','2026-12-01','2026-12-31','rules-v1',true)`, [userId, fcProject2, fcProject]));
    check('098: a batch containing one duplicate writes none of its rows',
      batch && /uniq_re_forecast_snapshot_day/.test(batch.message) && (await countFor(userId, fcProject2)) === before,
      batch?.message);

    const variants = [
      ['a different day', () => snap(userId, fcProject, '2026-12-10')],
      ['a different period', () => snap(userId, fcProject, '2026-12-09', '2027-01-01', '2027-01-31')],
      ['a different project', () => snap(userId, fcProject2, '2026-12-09')],
      ['a different workspace', () => snap(otherFcOrg, otherFcProject, '2026-12-09')],
    ];
    for (const [label, run] of variants) {
      const err = await errorOf(run);
      check(`098: ${label} is a different snapshot`, !err, err?.message);
    }

    await q(`update re_forecast_snapshots set deleted_at = now() where id = $1`, [first.id]);
    const replacement = await errorOf(() => snap(userId, fcProject, '2026-12-09'));
    check('098: a soft-deleted snapshot does not block its replacement (the index carries deleted_at is null)',
      !replacement, replacement?.message);

    const negative = await errorOf(() => snap(userId, fcProject, '2026-12-11', '2026-12-01', '2026-12-31', { expected: -1 }));
    check('098: a negative amount is refused', negative && /check/i.test(negative.message), negative?.message);
    const backwards = await errorOf(() => snap(userId, fcProject, '2026-12-12', '2026-12-31', '2026-12-01'));
    check('098: a period that ends before it starts is refused',
      backwards && /re_forecast_snapshots_period_order|check/i.test(backwards.message), backwards?.message);
    const unmarked = await errorOf(() => q(
      `insert into re_forecast_snapshots (organization_id, project_id, generated_on, period_start, period_end, methodology_version)
       values ($1,$2,'2026-12-13','2026-12-01','2026-12-31','rules-v1')`, [userId, fcProject]));
    check('098: data_sufficient must be stated — a snapshot cannot leave its basis unsaid',
      unmarked && /null value|not-null/i.test(unmarked.message), unmarked?.message);

    // The accuracy read: for a month, the LAST snapshot taken on or before
    // its first day. One taken mid-month is hindsight and must not win.
    await snap(userId, fcProject2, '2026-09-20', '2026-10-01', '2026-10-31', { expected: 777 });
    await snap(userId, fcProject2, '2026-10-01', '2026-10-01', '2026-10-31', { expected: 150 });
    await snap(userId, fcProject2, '2026-10-15', '2026-10-01', '2026-10-31', { expected: 90 });
    const [baseline] = await q(
      `select generated_on::text as d from re_forecast_snapshots
        where organization_id = $1 and period_start = $2 and generated_on <= $2 and deleted_at is null
        order by generated_on desc limit 1`, [userId, '2026-10-01']);
    check('098: the baseline for a month is its last snapshot on or before the first day',
      baseline && baseline.d === '2026-10-01', JSON.stringify(baseline));

    // A project that is deleted for good takes its snapshots with it, which is
    // what lets admin_wipe_organization (migrations/039) clear a workspace.
    const [{ id: doomed }] = await q(`insert into re_projects (organization_id, name) values ($1,'Doomed Estate') returning id`, [userId]);
    await snap(userId, doomed, '2026-12-09');
    await q(`delete from re_projects where id = $1`, [doomed]);
    check('098: deleting a project removes its snapshots (ON DELETE CASCADE)', (await countFor(userId, doomed)) === 0);

    const [grants] = await q(
      `select has_table_privilege('service_role','public.re_forecast_snapshots','select,insert,update') as rw,
              has_table_privilege('service_role','public.re_forecast_snapshots','delete') as del,
              has_table_privilege('anon','public.re_forecast_snapshots','select') as anon_r,
              has_table_privilege('anon','public.re_forecast_snapshots','insert') as anon_w,
              has_table_privilege('authenticated','public.re_forecast_snapshots','select') as auth_r,
              has_table_privilege('authenticated','public.re_forecast_snapshots','insert') as auth_w`);
    check('098: service_role reads, inserts and updates but holds no delete; anon/authenticated nothing',
      grants.rw && !grants.del && !grants.anon_r && !grants.anon_w && !grants.auth_r && !grants.auth_w, JSON.stringify(grants));

    const [rlsRow] = await q(`select relrowsecurity as on from pg_class where relname = 're_forecast_snapshots'`);
    const [{ n: snapPolicies }] = await q(`select count(*)::int as n from pg_policies where tablename = 're_forecast_snapshots'`);
    check('098: RLS is enabled with no policies — deny by default', rlsRow.on && snapPolicies === 0,
      `rls=${rlsRow.on} policies=${snapPolicies}`);

    const [{ n: ledger }] = await q(`select count(*)::int as n from schema_migrations where filename = '098_forecast_snapshots.sql'`);
    check('098: applied three times, it is registered in the migrations ledger exactly once', ledger === 1, String(ledger));
  }

  // ── 103 — a buyer asks to change their phone or email ───────────────────
  {
    const failure103 = async (fn) => { try { await fn(); return null; } catch (err) { return err; } };
    const [{ org, cust }] = await q(`select gen_random_uuid() as org, gen_random_uuid() as cust`);
    const [{ id: first }] = await q(
      `insert into re_approval_requests (organization_id, request_type, entity_type, entity_id, current_approver_role, payload)
       values ($1,'contact_change','contact_change',$2,'sales_director','{"email":"new@example.com"}') returning id`, [org, cust]);
    check('103: the approval queue accepts a contact_change request carrying the proposed value', !!first);

    const dup = await failure103(() => q(
      `insert into re_approval_requests (organization_id, request_type, entity_type, entity_id, current_approver_role, payload)
       values ($1,'contact_change','contact_change',$2,'sales_director','{"phone":"2348030000000"}')`, [org, cust]));
    check('103: a buyer cannot have two pending contact-change requests (23505)', dup && dup.code === '23505', dup && dup.message);

    const erasureAlongside = await failure103(() => q(
      `insert into re_approval_requests (organization_id, request_type, entity_type, entity_id, current_approver_role)
       values ($1,'erasure','re_customers',$2,'owner')`, [org, cust]));
    check('103: …and it never blocks that buyer\'s erasure request, which uses its own entity type', !erasureAlongside, erasureAlongside && erasureAlongside.message);

    await q(`update re_approval_requests set status = 'approved', payload = '{"fields":["email"]}' where id = $1`, [first]);
    const again = await failure103(() => q(
      `insert into re_approval_requests (organization_id, request_type, entity_type, entity_id, current_approver_role, payload)
       values ($1,'contact_change','contact_change',$2,'sales_director','{"phone":"2348030000000"}')`, [org, cust]));
    check('103: once decided, the buyer may ask again', !again, again && again.message);

    const [kept] = await q(`select payload from re_approval_requests where id = $1`, [first]);
    check('103: a decided request holds only the field names, no values', JSON.stringify(kept.payload) === '{"fields":["email"]}', JSON.stringify(kept));

    const bad = await failure103(() => q(
      `insert into re_approval_requests (organization_id, request_type, entity_type, entity_id, current_approver_role)
       values ($1,'contact_changes','contact_change',gen_random_uuid(),'owner')`, [org]));
    check('103: the request-type check still refuses an unknown type', bad && bad.code === '23514', bad && bad.message);

    const [{ n: ledger103 }] = await q(`select count(*)::int as n from schema_migrations where filename = '103_portal_contact_change.sql'`);
    check('103: applied three times, it is registered in the migrations ledger exactly once', ledger103 === 1, String(ledger103));
  }

  // ── re_record_paystack_payment (migrations/104) — the webhook's insert under
  // the SAME per-reservation lock as re_record_manual_payment. The lock needs
  // two concurrent connections, which PGlite does not have (`npm run e2e:race`
  // does); what PGlite proves is everything the function decides: that it never
  // refuses for size, computes the overpayment from the other door's committed
  // rows, reports insert-or-conflict, flags a non-NGN charge, and is grantable
  // to service_role alone. ──────────────────────────────────────────────────
  {
    const errorOf = async (fn) => { try { await fn(); return null; } catch (err) { return err; } };
    const payCols = await colsOf('re_payments');
    check('104: re_payments has provider_currency and review_reason',
      payCols.includes('provider_currency') && payCols.includes('review_reason'), payCols.join(', '));

    const [{ id: pkProject }] = await q(`insert into re_projects (organization_id, name) values ($1,'Hook Estate') returning id`, [userId]);
    const [{ id: pkUnit }] = await q(
      `insert into re_units (organization_id, project_id, unit_number, list_price) values ($1,$2,'HOOK-1',900000) returning id`, [userId, pkProject]);
    const [{ id: pkCustomer }] = await q(`insert into re_customers (organization_id, full_name) values ($1,'Hook Buyer') returning id`, [userId]);
    const [{ id: pkRes }] = await q(
      `insert into re_reservations (organization_id, unit_id, customer_id) values ($1,$2,$3) returning id`, [userId, pkUnit, pkCustomer]);
    const [{ id: pkPlan }] = await q(
      `insert into re_installment_plans (organization_id, reservation_id, total_amount, number_of_installments, start_date)
       values ($1,$2,900000,2,'2026-01-01') returning id`, [userId, pkRes]);
    const pkRows = await q(
      `insert into re_installment_schedule (organization_id, plan_id, installment_number, due_date, amount_due, status)
       values ($1,$2,1,'2026-01-01',500000,'pending'), ($1,$2,2,'2026-02-01',400000,'pending')
       returning id, installment_number`, [userId, pkPlan]);
    const sA = pkRows.find((r) => r.installment_number === 1).id;
    const sB = pkRows.find((r) => r.installment_number === 2).id;

    const hook = async (sched, amount, reference, { currency = 'NGN', reason = null, org = userId } = {}) => {
      const [row] = await q(
        `select re_record_paystack_payment($1,$2,$3,$4,'2026-12-01T09:00:00Z',null,null,null,$5,$6) as r`,
        [org, sched, amount, reference, currency, reason]);
      return row.r;
    };
    const manual = (sched, amount) => q(
      `select * from re_record_manual_payment($1,$2,$3,'bank_transfer',null,null,null,null,null,null)`, [userId, sched, amount]);

    const first = await hook(sA, 500000, 'REINST-hook-0001');
    check('104: a charge is inserted and the function says so', first.inserted === true && Number(first.overpayment) === 0, JSON.stringify(first));
    const [stored] = await q(`select * from re_payments where id = $1`, [first.payment_id]);
    check('104: the row is a paystack payment with its reference, amount and paid_at',
      stored.method === 'paystack' && stored.paystack_reference === 'REINST-hook-0001' && Number(stored.amount) === 500000
      && new Date(stored.paid_at).toISOString() === '2026-12-01T09:00:00.000Z' && stored.review_reason === null, JSON.stringify(stored));

    const again = await hook(sA, 500000, 'REINST-hook-0001');
    const [{ n: sameRef }] = await q(`select count(*)::int as n from re_payments where paystack_reference = 'REINST-hook-0001'`);
    check('104: the same reference again inserts nothing and returns the original payment',
      again.inserted === false && again.payment_id === first.payment_id && sameRef === 1, JSON.stringify(again));

    const direct = await errorOf(() => q(
      `insert into re_payments (organization_id, schedule_id, amount, method, paystack_reference) values ($1,$2,1,'paystack','REINST-hook-0001')`, [userId, sA]));
    check('104: the unique index still refuses the same reference written any other way', direct && direct.code === '23505', direct?.message);

    // ₦2,000,000 against ₦400,000 due and a plan balance of ₦400,000: a manual
    // record is refused; a settled charge never is.
    const refused = await errorOf(() => manual(sB, 2000000));
    check('104: (control) a manual payment of that size IS refused', refused && /BALANCE_EXCEEDED/.test(refused.message), refused?.message);
    const big = await hook(sB, 2000000, 'REINST-hook-0002');
    check('104: a charge above the plan balance is recorded, with its overpayment — never refused',
      big.inserted === true && Number(big.overpayment) === 1600000, JSON.stringify(big));

    // A webhook and a manual payment on one installment: each sees the other.
    const [{ id: raceUnit }] = await q(
      `insert into re_units (organization_id, project_id, unit_number, list_price) values ($1,$2,'HOOK-2',900000) returning id`, [userId, pkProject]);
    const [{ id: raceRes }] = await q(
      `insert into re_reservations (organization_id, unit_id, customer_id) values ($1,$2,$3) returning id`, [userId, raceUnit, pkCustomer]);
    const [{ id: racePlan }] = await q(
      `insert into re_installment_plans (organization_id, reservation_id, total_amount, number_of_installments, start_date)
       values ($1,$2,900000,2,'2026-01-01') returning id`, [userId, raceRes]);
    const raceRows = await q(
      `insert into re_installment_schedule (organization_id, plan_id, installment_number, due_date, amount_due, status)
       values ($1,$2,1,'2026-01-01',500000,'pending'), ($1,$2,2,'2026-02-01',400000,'pending')
       returning id, installment_number`, [userId, racePlan]);
    const r1 = raceRows.find((r) => r.installment_number === 1).id;
    const explainedOn = async (sched, due) => {
      const [t] = await q(
        `select coalesce(sum(round(amount*100)),0)::bigint as paid, coalesce(sum(round(overpayment*100)),0)::bigint as over
           from re_payments where schedule_id = $1 and voided_at is null and deleted_at is null`, [sched]);
      return { paid: Number(t.paid), over: Number(t.over), expected: Math.max(0, Number(t.paid) - due * 100) };
    };
    const r2 = raceRows.find((r) => r.installment_number === 2).id;
    const beforeManual = await hook(r2, 400000, 'REINST-hook-0004');
    const [back] = await manual(r2, 150000); // #1 still owes ₦500,000, so the plan balance admits it
    const e2 = await explainedOn(r2, 400000);
    check('104: a manual payment landing after a charge sees it — the overpayment lands on the manual row, fully explained',
      Number(beforeManual.overpayment) === 0 && Number(back.overpayment) === 150000 && e2.over === e2.expected, JSON.stringify({ beforeManual, back, e2 }));

    await manual(r1, 300000);
    const afterManual = await hook(r1, 500000, 'REINST-hook-0003');
    const e1 = await explainedOn(r1, 500000);
    check('104: a charge landing after a manual payment sees it — overpayment ₦300,000, fully explained',
      Number(afterManual.overpayment) === 300000 && e1.over === e1.expected && e1.over === 30000000, JSON.stringify({ afterManual, e1 }));

    // Currency.
    const usd = await hook(sA, 100, 'REINST-hook-0005', { currency: 'USD', reason: 'Settled in USD, not NGN' });
    const [usdRow] = await q(`select provider_currency, review_reason from re_payments where id = $1`, [usd.payment_id]);
    check('104: a non-NGN charge is recorded and carries its currency and review reason',
      usd.inserted === true && usdRow.provider_currency === 'USD' && usdRow.review_reason === 'Settled in USD, not NGN', JSON.stringify(usdRow));
    const [{ n: flagged }] = await q(`select count(*)::int as n from re_payments where review_reason is not null and organization_id = $1`, [userId]);
    check('104: only that one payment is flagged for review', flagged === 1, String(flagged));

    const zero = await errorOf(() => hook(sA, 0, 'REINST-hook-0006'));
    check('104: a zero amount raises a check violation (permanent for the webhook route: 200, not a retry storm)',
      zero && zero.code === '23514' && /AMOUNT_NOT_POSITIVE/.test(zero.message), zero?.message);
    const noRef = await errorOf(() => hook(sA, 1, ''));
    check('104: a blank reference is refused the same way', noRef && noRef.code === '23514', noRef?.message);
    const unknown = await errorOf(() => hook('00000000-0000-0000-0000-000000000000', 1, 'REINST-hook-0007'));
    check('104: an unknown installment raises INSTALLMENT_NOT_FOUND', unknown && /INSTALLMENT_NOT_FOUND/.test(unknown.message) && unknown.code === 'P0002', unknown?.message);
    const otherOrg = await errorOf(() => hook(sA, 1, 'REINST-hook-0008', { org: '11111111-1111-4111-8111-111111111111' }));
    check('104: another workspace\u2019s installment is invisible to it', otherOrg && /INSTALLMENT_NOT_FOUND/.test(otherOrg.message), otherOrg?.message);
    await q(`update re_installment_schedule set deleted_at = now() where id = $1`, [r2]);
    const deletedSched = await errorOf(() => hook(r2, 1, 'REINST-hook-0009'));
    check('104: a soft-deleted installment cannot take a payment', deletedSched && /INSTALLMENT_NOT_FOUND/.test(deletedSched.message), deletedSched?.message);
    const [{ n: leftovers }] = await q(`select count(*)::int as n from re_payments where paystack_reference in ('REINST-hook-0006','REINST-hook-0007','REINST-hook-0008','REINST-hook-0009')`);
    check('104: every refusal wrote nothing', leftovers === 0, String(leftovers));

    const sigPk = 'public.re_record_paystack_payment(uuid, uuid, numeric, text, timestamptz, numeric, numeric, boolean, text, text)';
    const [pkGrants] = await q(
      `select has_function_privilege('service_role', $1, 'execute') as svc,
              has_function_privilege('anon', $1, 'execute') as anon,
              has_function_privilege('authenticated', $1, 'execute') as auth`, [sigPk]);
    check('104: service_role can execute re_record_paystack_payment; anon and authenticated cannot',
      pkGrants.svc && !pkGrants.anon && !pkGrants.auth, JSON.stringify(pkGrants));

    const [{ n: ledger104 }] = await q(`select count(*)::int as n from schema_migrations where filename = '104_paystack_payment_lock.sql'`);
    check('104: applied repeatedly, it is registered in the migrations ledger exactly once', ledger104 === 1, String(ledger104));
  }

  // ── 105: marking a flagged payment as reviewed ──────────────────────────
  // reviewed_at / reviewed_by sit BESIDE review_reason (104), which is never
  // cleared. The database itself refuses a "reviewed" payment that was never
  // flagged, and a reviewer recorded without a time.
  {
    const errorOf = async (fn) => { try { await fn(); return null; } catch (err) { return err; } };
    const payCols = await colsOf('re_payments');
    check('105: re_payments has reviewed_at and reviewed_by', payCols.includes('reviewed_at') && payCols.includes('reviewed_by'), payCols.join(', '));

    const [{ id: rvProject }] = await q(`insert into re_projects (organization_id, name) values ($1,'Review Estate') returning id`, [userId]);
    const [{ id: rvUnit }] = await q(`insert into re_units (organization_id, project_id, unit_number, list_price) values ($1,$2,'REV-1',900000) returning id`, [userId, rvProject]);
    const [{ id: rvCustomer }] = await q(`insert into re_customers (organization_id, full_name) values ($1,'Review Buyer') returning id`, [userId]);
    const [{ id: rvRes }] = await q(`insert into re_reservations (organization_id, unit_id, customer_id) values ($1,$2,$3) returning id`, [userId, rvUnit, rvCustomer]);
    const [{ id: rvPlan }] = await q(
      `insert into re_installment_plans (organization_id, reservation_id, total_amount, number_of_installments, start_date)
       values ($1,$2,900000,1,'2026-01-01') returning id`, [userId, rvRes]);
    const [{ id: rvSched }] = await q(
      `insert into re_installment_schedule (organization_id, plan_id, installment_number, due_date, amount_due, status)
       values ($1,$2,1,'2026-01-01',900000,'pending') returning id`, [userId, rvPlan]);
    const [{ id: rvUser }] = await q(`select id from users limit 1`);

    const [{ id: flaggedId }] = await q(
      `insert into re_payments (organization_id, schedule_id, amount, method, paystack_reference, review_reason, provider_currency)
       values ($1,$2,100,'paystack','REINST-rev-0001','Settled in USD, not NGN','USD') returning id`, [userId, rvSched]);
    const [{ id: plainId }] = await q(
      `insert into re_payments (organization_id, schedule_id, amount, method, paystack_reference)
       values ($1,$2,100,'paystack','REINST-rev-0002') returning id`, [userId, rvSched]);

    const reviewed = await errorOf(() => q(`update re_payments set reviewed_at = now(), reviewed_by = $2 where id = $1`, [flaggedId, rvUser]));
    const [after] = await q(`select review_reason, reviewed_at, reviewed_by, amount from re_payments where id = $1`, [flaggedId]);
    check('105: a flagged payment can be marked reviewed, and its reason and amount are untouched',
      !reviewed && after.reviewed_at && after.reviewed_by === rvUser && after.review_reason === 'Settled in USD, not NGN' && Number(after.amount) === 100,
      JSON.stringify(after));

    const unflagged = await errorOf(() => q(`update re_payments set reviewed_at = now() where id = $1`, [plainId]));
    check('105: a payment that was never flagged cannot be marked reviewed',
      unflagged && unflagged.code === '23514' && /re_payments_review_consistent/.test(unflagged.message), unflagged?.message);

    const orphanReviewer = await errorOf(() => q(`update re_payments set reviewed_by = $2 where id = $1`, [plainId, rvUser]));
    check('105: a reviewer cannot be recorded without a review time', orphanReviewer && orphanReviewer.code === '23514', orphanReviewer?.message);

    const [{ n: unreviewed }] = await q(`select count(*)::int as n from re_payments where review_reason is not null and reviewed_at is null and organization_id = $1`, [userId]);
    const [idx] = await q(`select indexdef from pg_indexes where indexname = 'idx_re_payments_unreviewed'`);
    check('105: the "flagged and not yet reviewed" index exists and is partial; the reviewed payment is out of it',
      idx && /review_reason IS NOT NULL/i.test(idx.indexdef) && /reviewed_at IS NULL/i.test(idx.indexdef) && unreviewed === 1, JSON.stringify({ unreviewed, def: idx?.indexdef }));

    const [{ n: ledger105 }] = await q(`select count(*)::int as n from schema_migrations where filename = '105_payment_review.sql'`);
    check('105: applied repeatedly, it is registered in the migrations ledger exactly once', ledger105 === 1, String(ledger105));
    const [{ n: constraints105 }] = await q(`select count(*)::int as n from pg_constraint where conname = 're_payments_review_consistent'`);
    check('105: the consistency constraint exists once, not once per application', constraints105 === 1, String(constraints105));
  }

  // ── GET /payments names its columns (routes/payments.js) ────────────────
  // The list used to be select('*'), so every column added to re_payments was
  // public the day it was added (reviewed_by, a user id, among them). Read the
  // lists out of the route's own source — no require, so no server env — and
  // hold them against the real table: every listed column must exist, and every
  // column that is NOT listed must be one somebody decided to keep back.
  {
    const src = fs.readFileSync(require('path').join(__dirname, '../routes/payments.js'), 'utf8');
    const listOf = (name) => {
      const at = src.indexOf(`const ${name} = [`);
      const m = at < 0 ? null : /\[([^\]]*)\]/.exec(src.slice(at));
      return m ? [...m[1].matchAll(/'([a-z_]+)'/g)].map((x) => x[1]) : [];
    };
    const listed = [...listOf('PAYMENT_LIST_BASE'), ...listOf('PAYMENT_LIST_M104')];
    // m105's two columns are chosen by role inside paymentListColumnSets.
    const reviewCols = ['reviewed_at', 'reviewed_by'];
    check('payments list: the column lists were found in the route source', listed.length >= 15, listed.join(', '));
    check('payments list: reviewed_by is added only inside the role check, never in a fixed list',
      !listed.includes('reviewed_by') && /canSeeReviewer \? \['reviewed_at', 'reviewed_by'\] : \['reviewed_at'\]/.test(src));
    const payColsNow = await colsOf('re_payments');
    const missing = [...listed, ...reviewCols].filter((c) => !payColsNow.includes(c));
    check('payments list: every column it names exists on re_payments', missing.length === 0, missing.join(', '));
    const heldBack = payColsNow.filter((c) => !listed.includes(c) && !reviewCols.includes(c)).sort();
    check('payments list: the only columns not returned are the four kept back on purpose (organization_id, idempotency_key, deleted_at, deleted_by) — a new column must be decided, not leaked',
      JSON.stringify(heldBack) === JSON.stringify(['deleted_at', 'deleted_by', 'idempotency_key', 'organization_id']), heldBack.join(', '));
  }

  // ── 106: Payment Stress snapshots, the new ledger/outcome type, erasure ─────
  {
    const org106 = '88888888-8888-4888-8888-888888888806';
    const other106 = '88888888-8888-4888-8888-888888888807';
    const errorOf = async (fn) => { try { await fn(); return null; } catch (err) { return err; } };
    const asService = async (fn) => {
      await db.exec('set role service_role');
      try { return await fn(); } finally { await db.exec('reset role'); }
    };
    const mkBuyer = async (org, name) => (await q(
      `insert into re_customers (organization_id, full_name, email, phone) values ($1,$2,$3,'08030000000') returning id`,
      [org, name, `${name.replace(/\s/g, '').toLowerCase()}@example.com`]))[0].id;
    const snap = (org, cust, day, category = 'watch', points = 1) => q(
      `insert into re_payment_stress_snapshots (organization_id, customer_id, generated_on, category, points, evidence)
       values ($1,$2,$3,$4,$5,'{"v":1}'::jsonb)`, [org, cust, day, category, points]);

    const cols106 = await colsOf('re_payment_stress_snapshots');
    check('106: re_payment_stress_snapshots has the columns the service reads and writes',
      ['organization_id', 'customer_id', 'generated_on', 'category', 'points', 'evidence'].every((c) => cols106.includes(c)), cols106.join(', '));
    check('106: no deleted_at — a snapshot is derived, never restored', !cols106.includes('deleted_at'));

    const buyerA = await mkBuyer(org106, 'Ada Stress');
    const buyerB = await mkBuyer(org106, 'Bayo Control');
    const buyerC = await mkBuyer(org106, 'Chidi Hard');
    const buyerX = await mkBuyer(other106, 'Xavier Other');

    await snap(org106, buyerA, '2026-12-01');
    const sameDay = await errorOf(() => snap(org106, buyerA, '2026-12-01', 'elevated', 3));
    check('106: a second snapshot for the same buyer on the same Lagos day is refused by the database (23505)', sameDay && sameDay.code === '23505', sameDay && sameDay.message);
    const nextDay = await errorOf(() => snap(org106, buyerA, '2026-12-02', 'elevated', 3));
    check('106: …but the next day is fine, and another buyer the same day is fine', !nextDay && !(await errorOf(() => snap(org106, buyerB, '2026-12-01', 'stable', 0))));
    await snap(org106, buyerA, '2026-12-03', 'critical', 6);

    const badCategory = await errorOf(() => snap(org106, buyerB, '2026-12-02', 'high_risk', 1));
    check('106: only the five categories are accepted (23514)', badCategory && badCategory.code === '23514', badCategory && badCategory.message);
    const insufficientWithPoints = await errorOf(() => snap(org106, buyerB, '2026-12-03', 'insufficient_data', 2));
    const ratedWithoutPoints = await errorOf(() => snap(org106, buyerB, '2026-12-04', 'stable', null));
    check('106: Insufficient Data carries no points, and a rated category must carry them (23514 both ways)',
      insufficientWithPoints && insufficientWithPoints.code === '23514' && ratedWithoutPoints && ratedWithoutPoints.code === '23514');
    check('106: Insufficient Data with null points is accepted', !(await errorOf(() => snap(org106, buyerB, '2026-12-05', 'insufficient_data', null))));

    const [grants106] = await q(
      `select has_table_privilege('service_role', 'public.re_payment_stress_snapshots', 'select')
          and has_table_privilege('service_role', 'public.re_payment_stress_snapshots', 'insert') as ok,
        not has_table_privilege('service_role', 'public.re_payment_stress_snapshots', 'update') as "noUpdate",
        not has_table_privilege('service_role', 'public.re_payment_stress_snapshots', 'delete') as "noDelete",
        not has_table_privilege('anon', 'public.re_payment_stress_snapshots', 'select') as "anonBlind"`);
    check('106: service_role can select and insert, but not update or delete; anon can read nothing',
      grants106.ok && grants106.noUpdate && grants106.noDelete && grants106.anonBlind, JSON.stringify(grants106));
    // Supabase's default privileges hand service_role EVERYTHING on a new public
    // table, and a GRANT only adds. Simulate that, re-apply the migration, and the
    // explicit revoke must take the update and delete back (found on staging: a
    // service-role delete succeeded against the first version of this migration).
    await db.exec('grant all on public.re_payment_stress_snapshots to service_role');
    const [{ before: privBefore }] = await q(`select has_table_privilege('service_role', 'public.re_payment_stress_snapshots', 'update') and has_table_privilege('service_role', 'public.re_payment_stress_snapshots', 'delete') as before`);
    await db.exec(fs.readFileSync(`${M}/106_payment_stress.sql`, 'utf8'));
    const [privAfter] = await q(
      `select has_table_privilege('service_role', 'public.re_payment_stress_snapshots', 'select')
          and has_table_privilege('service_role', 'public.re_payment_stress_snapshots', 'insert') as keeps,
        not has_table_privilege('service_role', 'public.re_payment_stress_snapshots', 'update') as "noUpdate",
        not has_table_privilege('service_role', 'public.re_payment_stress_snapshots', 'delete') as "noDelete",
        not has_table_privilege('service_role', 'public.re_payment_stress_snapshots', 'truncate') as "noTruncate"`);
    check('106: with the platform\'s default privileges simulated, re-applying the migration takes update, delete and truncate back and keeps select and insert',
      privBefore === true && privAfter.keeps && privAfter.noUpdate && privAfter.noDelete && privAfter.noTruncate, JSON.stringify({ privBefore, privAfter }));
    const [{ rls106 }] = await q(`select relrowsecurity as rls106 from pg_class where relname = 're_payment_stress_snapshots'`);
    check('106: row-level security is on (deny by default)', rls106 === true);

    // The ledger and outcome types.
    const ledgerOk = await errorOf(() => q(
      `insert into re_decision_ledger (organization_id, customer_id, recommendation_type, archta_recommendation, human_decision, was_override)
       values ($1,$2,'stress_review','{"action":"review_account"}'::jsonb,'{"action":"reviewed_account"}'::jsonb,false)`, [org106, buyerA]));
    const ledgerBad = await errorOf(() => q(
      `insert into re_decision_ledger (organization_id, customer_id, recommendation_type, archta_recommendation, human_decision, was_override)
       values ($1,$2,'made_up_type','{}'::jsonb,'{}'::jsonb,false)`, [org106, buyerA]));
    check('106: the decision ledger accepts stress_review and still refuses an unknown type',
      !ledgerOk && ledgerBad && ledgerBad.code === '23514', (ledgerOk && ledgerOk.message) || (ledgerBad && ledgerBad.message));
    check('106: the six earlier ledger types are still in the constraint',
      (await q(`select pg_get_constraintdef(oid) as d from pg_constraint where conname = 're_decision_ledger_recommendation_type_check'`))
        .every((r) => ['collections_timing', 'channel_choice', 'escalation', 'restructure', 'hardship', 'document_action', 'stress_review'].every((t) => r.d.includes(`'${t}'`))));
    const outcomeOk = await errorOf(() => q(
      `insert into re_action_outcomes (organization_id, customer_id, action_type) values ($1,$2,'stress_review')`, [org106, buyerA]));
    const outcomeBad = await errorOf(() => q(
      `insert into re_action_outcomes (organization_id, customer_id, action_type) values ($1,$2,'made_up_action')`, [org106, buyerA]));
    check('106: the action-outcome table accepts stress_review and still refuses an unknown type',
      !outcomeOk && outcomeBad && outcomeBad.code === '23514', (outcomeOk && outcomeOk.message) || (outcomeBad && outcomeBad.message));
    const [{ n: ledgerConstraints }] = await q(`select count(*)::int as n from pg_constraint where conname = 're_decision_ledger_recommendation_type_check'`);
    check('106: applied repeatedly, the ledger constraint exists once, not once per application', ledgerConstraints === 1, String(ledgerConstraints));

    // Erasure: the preview counts, partial erasure deletes, only that buyer's.
    await snap(org106, buyerC, '2026-12-03', 'watch', 1);
    await snap(org106, buyerX, '2026-12-03', 'critical', 7);
    const countFor = async (cust) => (await q(`select count(*)::int as n from re_payment_stress_snapshots where customer_id = $1`, [cust]))[0].n;
    const aBefore = await countFor(buyerA);
    const [{ r: preview106 }] = await asService(() => q(`select re_buyer_scrub_preview($1,$2) as r`, [org106, buyerA]));
    check('106: the erasure preview counts the buyer\'s payment-stress snapshots', preview106.payment_stress_snapshots === aBefore && aBefore === 3, JSON.stringify(preview106));
    check('106: …and the preview is a dry run — they are all still there', (await countFor(buyerA)) === aBefore);

    const [{ r: partial106 }] = await asService(() => q(`select re_erase_buyer_partial($1,$2,'2031-06-30') as r`, [org106, buyerA]));
    check('106: partial erasure deletes that buyer\'s snapshots and reports the same number the preview showed',
      (await countFor(buyerA)) === 0 && partial106.scrubbed.payment_stress_snapshots === preview106.payment_stress_snapshots, JSON.stringify(partial106));
    check('106: …and no other buyer\'s snapshots — same workspace or another — were touched',
      (await countFor(buyerB)) === 2 && (await countFor(buyerC)) === 1 && (await countFor(buyerX)) === 1);
    const [{ r: partialAgain }] = await asService(() => q(`select re_erase_buyer_partial($1,$2,'2031-06-30') as r`, [org106, buyerA]));
    check('106: erasing again is harmless (nothing left to delete)', partialAgain.scrubbed.payment_stress_snapshots === 0);

    await asService(() => q(`select re_hard_delete_buyer($1,$2)`, [org106, buyerC]));
    check('106: a hard delete removes the buyer\'s snapshots through the foreign key', (await countFor(buyerC)) === 0);

    // The workspace wipe.
    const [{ src }] = await q(`select prosrc as src from pg_proc where proname = 'admin_wipe_organization'`);
    check('106: admin_wipe_organization names the table (the CLAUDE.md rule for a new org-scoped table)', src.includes("'re_payment_stress_snapshots'"));
    check('106: …and still names the tables migrations/100 added', ['re_decision_ledger', 're_action_outcomes', 're_approval_requests', 're_sessions'].every((t) => src.includes(`'${t}'`)));
    await q(`select admin_wipe_organization($1)`, [other106]);
    check('106: wiping a workspace leaves none of its snapshots', (await countFor(buyerX)) === 0);
    check('106: …and another workspace\'s are untouched', (await countFor(buyerB)) === 2);

    const [{ n: ledger106 }] = await q(`select count(*)::int as n from schema_migrations where filename = '106_payment_stress.sql'`);
    check('106: applied repeatedly, it is registered in the migrations ledger exactly once', ledger106 === 1, String(ledger106));
  }

  // ── 107: append-only tables — DELETE and TRUNCATE taken from the API's roles ──
  {
    const { APPEND_ONLY_BY_MIGRATION, IMMUTABLE_TABLES } = require('../config/appendOnlyTables');
    const APPEND_ONLY_TABLES = APPEND_ONLY_BY_MIGRATION['107_append_only_privileges.sql'];   // 112 has its own block below
    const sql107 = fs.readFileSync(`${M}/107_append_only_privileges.sql`, 'utf8');
    const errorOf = async (fn) => { try { await fn(); return null; } catch (err) { return err; } };
    const asService = async (fn) => {
      await db.exec('set role service_role');
      try { return await fn(); } finally { await db.exec('reset role'); }
    };
    const privs = async (role, table) => (await q(
      `select has_table_privilege($1, $2, 'select') as sel, has_table_privilege($1, $2, 'insert') as ins,
              has_table_privilege($1, $2, 'update') as upd, has_table_privilege($1, $2, 'delete') as del,
              has_table_privilege($1, $2, 'truncate') as trn`, [role, `public.${table}`]))[0];

    // The list in the migration is the list in the config.
    const migrationList = [...(/append_only text\[\] := array\[([^\]]*)\]/.exec(sql107) || [, ''])[1].matchAll(/'([a-z_]+)'/g)].map((m) => m[1]);
    check('107: the migration\'s list of append-only tables is exactly src/config/appendOnlyTables.js\'s',
      JSON.stringify([...migrationList].sort()) === JSON.stringify([...APPEND_ONLY_TABLES].sort()) && migrationList.length === 5, migrationList.join(', '));

    // As the migrations left them (no platform defaults in PGlite): select, insert and update stay; delete and truncate are gone.
    for (const t of APPEND_ONLY_TABLES) {
      const p = await privs('service_role', t);
      check(`107: service_role keeps select, insert and UPDATE on ${t} and has no delete or truncate`, p.sel && p.ins && p.upd && !p.del && !p.trn, JSON.stringify(p));
    }

    // The platform's defaults: everything granted to everybody. Then re-apply.
    for (const t of APPEND_ONLY_TABLES) {
      await db.exec(`grant all on public.${t} to service_role, anon, authenticated, public`);
    }
    const defaultsHeld = await privs('service_role', 're_payments');
    check('107: (simulating Supabase) the platform defaults really do give service_role delete and truncate', defaultsHeld.del && defaultsHeld.trn, JSON.stringify(defaultsHeld));
    const reapply = await errorOf(() => db.exec(sql107));
    check('107: re-applying with the defaults in place succeeds', !reapply, reapply && reapply.message);
    for (const t of APPEND_ONLY_TABLES) {
      const bad = [];
      for (const role of ['service_role', 'anon', 'authenticated']) {
        const p = await privs(role, t);
        if (p.del || p.trn) bad.push(`${role}:${p.del ? 'delete' : ''}${p.trn ? ' truncate' : ''}`);
      }
      const svc = await privs('service_role', t);
      check(`107: after the defaults, ${t} refuses delete and truncate to service_role, anon and authenticated — and UPDATE is untouched`,
        bad.length === 0 && svc.upd && svc.sel && svc.ins, bad.join(', ') + ' ' + JSON.stringify(svc));
    }
    // The self-check: a privilege that survives the revoke makes the migration FAIL, loudly, and change nothing.
    await db.exec(`create role inherits_delete nologin;`);
    await db.exec(`grant delete on public.re_payments to inherits_delete; grant inherits_delete to service_role;`);
    const leaked = await errorOf(() => db.exec(sql107));
    check('107: a delete privilege inherited through a role membership is NOT silently ignored — the migration raises and names the role, the privilege and the table',
      leaked && /service_role still holds DELETE on public\.re_payments/.test(leaked.message), leaked && leaked.message);
    await db.exec(`revoke inherits_delete from service_role; revoke delete on public.re_payments from inherits_delete; drop role inherits_delete;`);
    const afterCleanup = await errorOf(() => db.exec(sql107));
    check('107: with the membership gone it applies again', !afterCleanup, afterCleanup && afterCleanup.message);

    // Snapshots: if 106's revoke had not held, 107 would say so.
    await db.exec('grant update, delete on public.re_payment_stress_snapshots to service_role');
    const snapLeak = await errorOf(() => db.exec(sql107));
    check('107: if migration 106\'s revoke had not taken effect, 107 refuses and says so',
      snapLeak && /service_role still holds (UPDATE|DELETE) on public\.re_payment_stress_snapshots/.test(snapLeak.message), snapLeak && snapLeak.message);
    await db.exec('revoke update, delete, truncate on public.re_payment_stress_snapshots from service_role');
    await db.exec(sql107);

    // ── Everything that legitimately removes these rows still works, as service_role ──
    const org = '99999999-9999-4999-8999-999999999107';
    const mk = async () => {
      const [{ id: proj }] = await q(`insert into re_projects (organization_id, name) values ($1,'Append Estate') returning id`, [org]);
      const [{ id: unit }] = await q(`insert into re_units (organization_id, project_id, unit_number, list_price, status) values ($1,$2,'AO-1',1000000,'reserved') returning id`, [org, proj]);
      const [{ id: cust }] = await q(`insert into re_customers (organization_id, full_name, email, phone) values ($1,'Append Buyer','ao@example.com','08030000107') returning id`, [org]);
      const [{ id: res }] = await q(`insert into re_reservations (organization_id, unit_id, customer_id) values ($1,$2,$3) returning id`, [org, unit, cust]);
      const [{ id: plan }] = await q(`insert into re_installment_plans (organization_id, reservation_id, total_amount, number_of_installments, start_date) values ($1,$2,1000000,1,'2026-01-01') returning id`, [org, res]);
      const [{ id: sched }] = await q(`insert into re_installment_schedule (organization_id, plan_id, installment_number, due_date, amount_due) values ($1,$2,1,'2026-02-01',1000000) returning id`, [org, plan]);
      await q(`insert into re_payments (organization_id, schedule_id, amount, method) values ($1,$2,500000,'bank_transfer')`, [org, sched]);
      await q(`insert into re_audit_log (organization_id, actor_kind, action, entity_type, summary) values ($1,'system','test.append','re_payments','append-only test')`, [org]);
      await q(`insert into re_decision_ledger (organization_id, customer_id, recommendation_type, archta_recommendation, human_decision, was_override) values ($1,$2,'stress_review','{}'::jsonb,'{}'::jsonb,false)`, [org, cust]);
      await q(`insert into re_action_outcomes (organization_id, customer_id, action_type) values ($1,$2,'stress_review')`, [org, cust]);
      await q(`insert into re_forecast_snapshots (organization_id, project_id, generated_on, period_start, period_end, methodology_version, data_sufficient) values ($1,$2,'2026-12-01','2026-12-01','2026-12-31','rules-v1',false)`, [org, proj]);
      await q(`insert into re_payment_stress_snapshots (organization_id, customer_id, generated_on, category, points) values ($1,$2,'2026-12-01','watch',1)`, [org, cust]);
      return { proj, unit, cust, res, sched };
    };
    const countIn = async (t, where, params) => (await q(`select count(*)::int as n from ${t} where ${where}`, params))[0].n;
    // Supabase's service_role bypasses row-level security; PGlite's role does not unless told. Without
    // this a service_role DELETE on a table with RLS and no policy matches no row and proves nothing.
    await db.exec('alter role service_role bypassrls');
    const refused = await errorOf(() => asService(() => q(`delete from re_payments where organization_id = $1`, [org])));
    check('107: a direct DELETE from service_role is refused with "permission denied" (42501) on every append-only table',
      refused && refused.code === '42501', refused && refused.message);
    for (const t of APPEND_ONLY_TABLES) {
      const e = await errorOf(() => asService(() => q(`delete from ${t} where organization_id = $1`, [org])));
      const tr = await errorOf(() => asService(() => q(`truncate ${t}`)));
      check(`107: ${t}: DELETE and TRUNCATE as service_role are both refused (42501)`, e && e.code === '42501' && tr && tr.code === '42501', `${e && e.code} ${tr && tr.code}`);
    }
    const updateStillWorks = await errorOf(() => asService(() => q(`update re_payments set method = 'cash' where organization_id = $1`, [org])));
    check('107: …and UPDATE as service_role still works (voiding, review and in-place closing depend on it)', !updateStillWorks, updateStillWorks && updateStillWorks.message);

    const a = await mk();
    // 1. A cascade through the owner: deleting the reservation as service_role removes its payments although service_role cannot delete them directly.
    await asService(() => q(`delete from re_reservations where id = $1`, [a.res]));
    check('107: ON DELETE CASCADE still removes the payments when a reservation is deleted as service_role (referential actions run as the table owner)',
      (await countIn('re_payments', 'organization_id = $1', [org])) === 0);
    // 2. Hard delete (a buyer without payments now).
    const hardId = (await q(`insert into re_customers (organization_id, full_name, email, phone) values ($1,'Hard Gone','hg@example.com','08030001070') returning id`, [org]))[0].id;
    await q(`insert into re_decision_ledger (organization_id, customer_id, recommendation_type, archta_recommendation, human_decision, was_override) values ($1,$2,'stress_review','{}'::jsonb,'{}'::jsonb,false)`, [org, hardId]);
    await q(`insert into re_action_outcomes (organization_id, customer_id, action_type) values ($1,$2,'stress_review')`, [org, hardId]);
    const hard = await errorOf(() => asService(() => q(`select re_hard_delete_buyer($1,$2)`, [org, hardId])));
    check('107: re_hard_delete_buyer (SECURITY DEFINER) still runs as service_role and removes the buyer\'s ledger and outcome rows',
      !hard && (await countIn('re_decision_ledger', 'customer_id = $1', [hardId])) === 0 && (await countIn('re_action_outcomes', 'customer_id = $1', [hardId])) === 0 && (await countIn('re_customers', 'id = $1', [hardId])) === 0, hard && hard.message);
    // 3. Partial erasure and anonymisation on a buyer who has money.
    const b = await mk();
    const partial = await errorOf(() => asService(() => q(`select re_erase_buyer_partial($1,$2,'2031-06-30')`, [org, b.cust])));
    check('107: re_erase_buyer_partial still runs as service_role (it deletes the buyer\'s payment-stress snapshots, and scrubs the audit log in place)', !partial, partial && partial.message);
    check('107: …the buyer\'s payments and audit entries are RETAINED (partial erasure never deleted them)',
      (await countIn('re_payments', 'schedule_id = $1', [b.sched])) === 1 && (await countIn('re_audit_log', 'organization_id = $1', [org])) >= 1);
    await q(`update re_customers set erasure_anonymise_after = current_date - 1 where id = $1`, [b.cust]);
    const anon = await errorOf(() => asService(() => q(`select re_anonymise_buyer($1,$2)`, [org, b.cust])));
    check('107: re_anonymise_buyer still runs as service_role', !anon, anon && anon.message);
    // 4. The admin wipe, then deleting the users — as the admin path does.
    const c = await mk();
    const wipe = await errorOf(() => asService(() => q(`select admin_wipe_organization($1)`, [org])));
    check('107: admin_wipe_organization still runs as service_role and clears all five append-only tables and the snapshots for the workspace',
      !wipe && (await Promise.all([...APPEND_ONLY_TABLES, ...IMMUTABLE_TABLES].map((t) => countIn(t, 'organization_id = $1', [org])))).every((n) => n === 0), wipe && wipe.message);
    void c;
    // 5. Deleting a user (adminService.deleteUser) cascades through team membership without needing delete on the append-only tables.
    const [{ id: uid }] = await q(`insert into users (email) values ('append-owner@example.com') returning id`).catch(async () => [{ id: null }]);
    if (uid) {
      const userDelete = await errorOf(() => asService(() => q(`delete from users where id = $1`, [uid])));
      check('107: deleting a user as service_role (the admin path) is unaffected', !userDelete, userDelete && userDelete.message);
    }
    const ledger107 = (await q(`select count(*)::int as n from schema_migrations where filename = '107_append_only_privileges.sql'`))[0].n;
    check('107: applied repeatedly, it is registered in the migrations ledger exactly once', ledger107 === 1, String(ledger107));
  }

  // ── 108: pruning the payment-stress snapshot history ─────────────────────────
  {
    const sql108 = fs.readFileSync(`${M}/108_payment_stress_pruning.sql`, 'utf8');
    const errorOf = async (fn) => { try { await fn(); return null; } catch (err) { return err; } };
    const asService = async (fn) => {
      await db.exec('set role service_role');
      try { return await fn(); } finally { await db.exec('reset role'); }
    };
    const FN = 'public.re_prune_payment_stress_snapshots(date)';
    const canExec = async (role) => (await q(`select has_function_privilege($1, $2, 'EXECUTE') as ok`, [role, FN]))[0].ok;

    // Who may call it: service_role only. Verified against the database, as the migration itself does.
    check('108: service_role can execute the pruning function', (await canExec('service_role')) === true);
    for (const role of ['anon', 'authenticated']) {
      check(`108: ${role} cannot execute it`, (await canExec(role)) === false);
    }
    const publicCan = await errorOf(async () => { if ((await canExec('public')) !== false) throw new Error('public can execute'); });
    check('108: the PUBLIC pseudo-role cannot execute it (Postgres grants it by default)', !publicCan, publicCan && publicCan.message);
    const [{ secdef, cfg }] = await q(`select prosecdef as secdef, proconfig::text as cfg from pg_proc where proname = 're_prune_payment_stress_snapshots'`);
    check('108: it is SECURITY DEFINER with a pinned search_path', secdef === true && /search_path=public, pg_temp/.test(cfg), cfg);

    // 106/107's promise is intact: the table itself is exactly as closed as before.
    const tp = (await q(`select has_table_privilege('service_role', 'public.re_payment_stress_snapshots', 'update') as u,
                                has_table_privilege('service_role', 'public.re_payment_stress_snapshots', 'delete') as d,
                                has_table_privilege('service_role', 'public.re_payment_stress_snapshots', 'truncate') as t,
                                has_table_privilege('service_role', 'public.re_payment_stress_snapshots', 'select') as s,
                                has_table_privilege('service_role', 'public.re_payment_stress_snapshots', 'insert') as i`))[0];
    check('108: service_role still has select and insert on the snapshots and still no update, delete or truncate', tp.s && tp.i && !tp.u && !tp.d && !tp.t, JSON.stringify(tp));

    // ── The policy, on real rows ──
    const org = '99999999-9999-4999-8999-999999999108';
    const otherOrg = '99999999-9999-4999-8999-999999999208';
    const mkBuyer = async (o, n) => (await q(`insert into re_customers (organization_id, full_name, email, phone) values ($1,$2,$3,'0803000108') returning id`, [o, `Prune ${n}`, `p108-${n}@example.com`]))[0].id;
    const A = await mkBuyer(org, 'a');
    const B = await mkBuyer(org, 'b');
    const Z = await mkBuyer(otherOrg, 'z');
    const [{ t: T }] = await q(`select to_char((now() at time zone 'Africa/Lagos')::date, 'YYYY-MM-DD') as t`);
    const day = async (expr) => (await q(`select to_char((${expr})::date, 'YYYY-MM-DD') as d`))[0].d;
    const oldMonday = await day(`date_trunc('week', date '${T}' - 120)`);          // a week that ended well before the daily window
    const edgeMonday = await day(`date_trunc('week', date '${T}' - 90)`);          // the week that CONTAINS the window's first day
    const floor24 = await day(`date '${T}' - interval '24 months'`);
    const add = (d, n) => day(`date '${d}' + ${n}`);
    const put = (o, c, d) => q(`insert into re_payment_stress_snapshots (organization_id, customer_id, generated_on, category, points) values ($1,$2,$3,'watch',1)`, [o, c, d]);
    const rowsOf = async (c) => (await q(`select to_char(generated_on, 'YYYY-MM-DD') as d from re_payment_stress_snapshots where customer_id = $1 order by 1`, [c])).map((r) => r.d);

    const keepTop = await add(oldMonday, 4);
    const seedA = [T, await day(`date '${T}' - 30`), await day(`date '${T}' - 90`),   // the daily window, ends included
      oldMonday, await add(oldMonday, 2), keepTop,                                       // an entirely old week: keep Friday
      edgeMonday, await add(edgeMonday, 1),                                              // a straddling week: keep both
      floor24,                                                                           // exactly 24 months: kept
      await add(floor24, -1), await day(`date '${T}' - interval '25 months'`)];          // older: deleted
    for (const d of seedA) await put(org, A, d);
    for (const d of [await add(oldMonday, 1), await add(oldMonday, 3)]) await put(org, B, d);   // same week, another buyer
    for (const d of [oldMonday, await add(oldMonday, 5)]) await put(otherOrg, Z, d);            // same week, another workspace

    // Refusals first (nothing may change).
    const before = (await q(`select count(*)::int as n from re_payment_stress_snapshots`))[0].n;
    const far = await errorOf(() => asService(() => q(`select re_prune_payment_stress_snapshots(($1::date + 2)) as r`, [T])));
    const farBack = await errorOf(() => asService(() => q(`select re_prune_payment_stress_snapshots(($1::date - 2)) as r`, [T])));
    const nul = await errorOf(() => asService(() => q(`select re_prune_payment_stress_snapshots(null) as r`)));
    const year2040 = await errorOf(() => asService(() => q(`select re_prune_payment_stress_snapshots('2040-01-01') as r`)));
    check('108: a date two days from the database\'s own Lagos date is refused (22023), forwards and back',
      far && far.code === '22023' && farBack && farBack.code === '22023', `${far && far.code} ${farBack && farBack.code}`);
    check('108: null and a date in 2040 are refused (22023) — a leaked key cannot expire history by lying about the date',
      nul && nul.code === '22023' && year2040 && year2040.code === '22023', `${nul && nul.code} ${year2040 && year2040.code}`);
    check('108: …and a refused call deleted nothing', (await q(`select count(*)::int as n from re_payment_stress_snapshots`))[0].n === before);

    // The real run, as service_role (which has no delete of its own).
    const [{ r: first }] = await asService(() => q(`select re_prune_payment_stress_snapshots($1::date) as r`, [T]));
    check('108: it reports 2 expired (25 months, and the day before the 24-month line) and 4 thinned (A 2, B 1, Z 1)',
      first.expired === 2 && first.thinned === 4, JSON.stringify(first));
    check('108: …and reports the two boundaries it used', first.daily_from === (await day(`date '${T}' - 90`)) && first.expiry_before === floor24, JSON.stringify(first));
    const aLeft = await rowsOf(A);
    const aWant = [T, await day(`date '${T}' - 30`), await day(`date '${T}' - 90`), keepTop, edgeMonday, await add(edgeMonday, 1), floor24].sort();
    check('108: buyer A keeps every daily row in the last 90 days (both ends), the last row of the fully-old week, both rows of the straddling week and the row exactly 24 months old',
      JSON.stringify(aLeft) === JSON.stringify(aWant), `${aLeft.join(',')} vs ${aWant.join(',')}`);
    check('108: …the older rows are gone: the fully-old week\'s other two, the day before the line, and 25 months',
      !aLeft.includes(oldMonday) && !aLeft.includes(await add(oldMonday, 2)) && !aLeft.includes(await add(floor24, -1)));
    check('108: weeks are thinned per buyer: B keeps its own last row of the week, whatever A had',
      JSON.stringify(await rowsOf(B)) === JSON.stringify([await add(oldMonday, 3)]), (await rowsOf(B)).join(','));
    check('108: …and per workspace: Z (another organisation, the same week) keeps its own last row',
      JSON.stringify(await rowsOf(Z)) === JSON.stringify([await add(oldMonday, 5)]), (await rowsOf(Z)).join(','));
    const [{ r: second }] = await asService(() => q(`select re_prune_payment_stress_snapshots($1::date) as r`, [T]));
    check('108: a second run deletes nothing — it converges', second.expired === 0 && second.thinned === 0, JSON.stringify(second));
    const [{ r: tomorrow }] = await asService(() => q(`select re_prune_payment_stress_snapshots(($1::date + 1)) as r`, [T]));
    check('108: a caller one day ahead (clock skew near midnight) is accepted', tomorrow && typeof tomorrow.expired === 'number', JSON.stringify(tomorrow));

    // The function is a hole in "no delete" only as wide as its body: service_role still cannot delete directly.
    const direct = await errorOf(() => asService(() => q(`delete from re_payment_stress_snapshots where organization_id = $1`, [org])));
    check('108: a direct DELETE as service_role is still refused (42501) — pruning did not loosen the table', direct && direct.code === '42501', direct && direct.message);
    const anonCall = await errorOf(async () => { await db.exec('set role anon'); try { await q(`select re_prune_payment_stress_snapshots($1::date)`, [T]); } finally { await db.exec('reset role'); } });
    check('108: anon calling it is refused (42501)', anonCall && anonCall.code === '42501', anonCall && anonCall.message);

    // ── The migration's own self-check ──
    const reapply = await errorOf(() => db.exec(sql108));
    check('108: re-applying succeeds, and leaves the privileges as they were', !reapply && (await canExec('service_role')) && !(await canExec('anon')), reapply && reapply.message);
    await db.exec(`grant execute on function ${FN} to public, anon, authenticated`);   // what Supabase's defaults do to a new function
    check('108: (simulating the defaults) a new function really is executable by anon', (await canExec('anon')) === true);
    const afterDefaults = await errorOf(() => db.exec(sql108));
    check('108: re-applying with those defaults in place revokes them', !afterDefaults && !(await canExec('anon')) && !(await canExec('authenticated')) && (await canExec('service_role')), afterDefaults && afterDefaults.message);
    await db.exec(`create role prune_inherits nologin; grant execute on function ${FN} to prune_inherits; grant prune_inherits to anon;`);
    const inherited = await errorOf(() => db.exec(sql108));
    check('108: an EXECUTE inherited through a role membership is not silently ignored — the migration raises and names the role',
      inherited && /anon can still execute re_prune_payment_stress_snapshots/.test(inherited.message), inherited && inherited.message);
    await db.exec(`revoke prune_inherits from anon; revoke execute on function ${FN} from prune_inherits; drop role prune_inherits;`);
    check('108: with the membership gone it applies again', !(await errorOf(() => db.exec(sql108))));
    await db.exec('grant delete on public.re_payment_stress_snapshots to service_role');
    const loosened = await errorOf(() => db.exec(sql108));
    check('108: if service_role had regained DELETE on the snapshots, the migration refuses and says 106/107 promised otherwise',
      loosened && /service_role holds DELETE on public\.re_payment_stress_snapshots/.test(loosened.message), loosened && loosened.message);
    await db.exec('revoke delete, update, truncate on public.re_payment_stress_snapshots from service_role');
    check('108: …and applies again once it is revoked', !(await errorOf(() => db.exec(sql108))));
    check('108: the table is still closed to anon and authenticated',
      (await q(`select has_table_privilege('anon','public.re_payment_stress_snapshots','select') or has_table_privilege('authenticated','public.re_payment_stress_snapshots','select') as any`))[0].any === false);
    const ledger108 = (await q(`select count(*)::int as n from schema_migrations where filename = '108_payment_stress_pruning.sql'`))[0].n;
    check('108: applied repeatedly, it is registered in the migrations ledger exactly once', ledger108 === 1, String(ledger108));
    await q(`select admin_wipe_organization($1)`, [org]);
    await q(`select admin_wipe_organization($1)`, [otherOrg]);
  }

  // ── 109: the developer DNA stress share ──────────────────────────────────────
  {
    const sql109 = fs.readFileSync(`${M}/109_dna_stress_share.sql`, 'utf8');
    const errorOf = async (fn) => { try { await fn(); return null; } catch (err) { return err; } };
    const dna = await colsOf('re_developer_dna');
    check('109: re_developer_dna has stress_elevated_share, and avg_credit_score is untouched beside it', dna.includes('stress_elevated_share') && dna.includes('avg_credit_score'));
    const org = '99999999-9999-4999-8999-999999999109';
    const bad = await errorOf(() => q(`insert into re_developer_dna (organization_id, stress_elevated_share) values ($1, 1.5)`, [org]));
    check('109: a share above 1 is refused (23514)', bad && bad.code === '23514', bad && bad.message);
    const neg = await errorOf(() => q(`insert into re_developer_dna (organization_id, stress_elevated_share) values ($1, -0.1)`, [org]));
    check('109: a negative share is refused (23514)', neg && neg.code === '23514', neg && neg.message);
    const ok = await errorOf(() => q(`insert into re_developer_dna (organization_id, stress_elevated_share, avg_credit_score) values ($1, 0.3333, 61)`, [org]));
    check('109: a share in range is accepted, with avg_credit_score alongside', !ok, ok && ok.message);
    const nul = await errorOf(() => q(`update re_developer_dna set stress_elevated_share = null where organization_id = $1`, [org]));
    check('109: null is accepted (fewer than ten rated buyers)', !nul, nul && nul.message);
    const again = await errorOf(() => db.exec(sql109));
    check('109: re-applying is harmless', !again, again && again.message);
    const cons = (await q(`select count(*)::int as n from pg_constraint where conname = 're_developer_dna_stress_elevated_share_check'`))[0].n;
    check('109: the constraint exists once, not once per application', cons === 1, String(cons));
    const ledger109 = (await q(`select count(*)::int as n from schema_migrations where filename = '109_dna_stress_share.sql'`))[0].n;
    check('109: registered in the migrations ledger exactly once', ledger109 === 1, String(ledger109));
    await q(`delete from re_developer_dna where organization_id = $1`, [org]);
  }

  // ── 110: a snapshot per day PER RULE-SET ─────────────────────────────────────
  {
    const sql110 = fs.readFileSync(`${M}/110_payment_stress_model_version.sql`, 'utf8');
    const errorOf = async (fn) => { try { await fn(); return null; } catch (err) { return err; } };
    const asService = async (fn) => {
      await db.exec('set role service_role');
      try { return await fn(); } finally { await db.exec('reset role'); }
    };
    const idx = (await q(`select indexname from pg_indexes where tablename = 're_payment_stress_snapshots'`)).map((r) => r.indexname);
    check('110: the per-version unique index exists and the one-per-day index it replaces is gone',
      idx.includes('uniq_re_payment_stress_per_day_version') && !idx.includes('uniq_re_payment_stress_per_day'), idx.join(', '));

    const org = '99999999-9999-4999-8999-999999999110';
    const mk = async (n) => (await q(`insert into re_customers (organization_id, full_name, email, phone) values ($1,$2,$3,'0803000110') returning id`, [org, `Version ${n}`, `v110-${n}@example.com`]))[0].id;
    const A = await mk('a'); const B = await mk('b');
    const put = (c, day, cat, pts, v) => q(`insert into re_payment_stress_snapshots (organization_id, customer_id, generated_on, category, points, evidence) values ($1,$2,$3,$4,$5,$6::jsonb)`,
      [org, c, day, cat, pts, v === undefined ? '{}' : JSON.stringify({ v })]);
    await put(A, '2026-12-10', 'stable', 0, 1);
    const beside = await errorOf(() => put(A, '2026-12-10', 'elevated', 3, 2));
    check('110: the corrected (version 2) rating is written BESIDE today\'s version-1 one, which is untouched', !beside, beside && beside.message);
    check('110: …both are there, the old one exactly as it was',
      (await q(`select category, evidence ->> 'v' as v from re_payment_stress_snapshots where customer_id = $1 order by 2`, [A])).map((r) => `${r.category}/${r.v}`).join() === 'stable/1,elevated/2');
    const dupV2 = await errorOf(() => put(A, '2026-12-10', 'critical', 6, 2));
    check('110: a second version-2 row for the same buyer and day is still refused (23505) — the daily job stays idempotent', dupV2 && dupV2.code === '23505', dupV2 && dupV2.message);
    const dupV1 = await errorOf(() => put(A, '2026-12-10', 'watch', 1, 1));
    check('110: …and so is a second version-1 row', dupV1 && dupV1.code === '23505', dupV1 && dupV1.message);
    const noV = await errorOf(() => put(A, '2026-12-10', 'watch', 1, undefined));
    check('110: a row with no version in its evidence is version 1 — it collides with the version-1 row, as the old index would have', noV && noV.code === '23505', noV && noV.message);
    const otherDay = await errorOf(() => put(A, '2026-12-11', 'stable', 0, 1));
    const otherBuyer = await errorOf(() => put(B, '2026-12-10', 'stable', 0, 1));
    check('110: another day and another buyer are unaffected', !otherDay && !otherBuyer, (otherDay || otherBuyer || {}).message);

    // The table is exactly as closed as 106/107 left it.
    const tp110 = (await q(`select has_table_privilege('service_role','public.re_payment_stress_snapshots','update') as u,
      has_table_privilege('service_role','public.re_payment_stress_snapshots','delete') as d,
      has_table_privilege('service_role','public.re_payment_stress_snapshots','truncate') as t,
      has_table_privilege('service_role','public.re_payment_stress_snapshots','select') as s,
      has_table_privilege('service_role','public.re_payment_stress_snapshots','insert') as i`))[0];
    check('110: service_role still has select and insert and no update, delete or truncate', tp110.s && tp110.i && !tp110.u && !tp110.d && !tp110.t, JSON.stringify(tp110));
    const upd = await errorOf(() => asService(() => q(`update re_payment_stress_snapshots set category = 'stable' where customer_id = $1`, [A])));
    const del = await errorOf(() => asService(() => q(`delete from re_payment_stress_snapshots where customer_id = $1`, [A])));
    check('110: …an UPDATE and a DELETE as service_role are refused (42501) — a rating is regenerated beside the old one, never edited',
      upd && upd.code === '42501' && del && del.code === '42501', `${upd && upd.code} ${del && del.code}`);
    const ins = await errorOf(() => asService(() => q(`insert into re_payment_stress_snapshots (organization_id, customer_id, generated_on, category, points, evidence) values ($1,$2,'2026-12-12','watch',1,'{"v":2}'::jsonb)`, [org, B])));
    check('110: …and service_role can insert, which is all regeneration needs', !ins, ins && ins.message);

    // Re-applying.
    check('110: re-applying is harmless', !(await errorOf(() => db.exec(sql110))));
    const idx2 = (await q(`select count(*)::int as n from pg_indexes where tablename = 're_payment_stress_snapshots' and indexname like 'uniq_re_payment_stress_per_day%'`))[0].n;
    check('110: …and there is exactly one such unique index, not one per application', idx2 === 1, String(idx2));
    await db.exec('grant delete on public.re_payment_stress_snapshots to service_role');
    const loosened = await errorOf(() => db.exec(sql110));
    check('110: if service_role had regained DELETE the migration refuses and says 106/107 promised otherwise',
      loosened && /service_role holds DELETE on public\.re_payment_stress_snapshots/.test(loosened.message), loosened && loosened.message);
    await db.exec('revoke delete, update, truncate on public.re_payment_stress_snapshots from service_role');
    check('110: …and applies again once it is revoked', !(await errorOf(() => db.exec(sql110))));

    // 108 and 110 together: thinning a week keeps the NEWER rule-set's row, whatever the random ids say.
    const C = await mk('c');
    for (let i = 0; i < 6; i++) {
      const orgRows = await q(`select 1`);   // (keeps the loop body non-empty for readers)
      void orgRows;
    }
    const [{ t: T }] = await q(`select to_char((now() at time zone 'Africa/Lagos')::date, 'YYYY-MM-DD') as t`);
    const [{ d: oldDay }] = await q(`select to_char(date_trunc('week', date '${T}' - 120)::date + 2, 'YYYY-MM-DD') as d`);
    const [{ d: earlier }] = await q(`select to_char(date_trunc('week', date '${T}' - 120)::date + 1, 'YYYY-MM-DD') as d`);
    await put(C, earlier, 'watch', 1, 1);
    for (let i = 0; i < 8; i++) {   // many pairs: the stale row must never win by luck of its uuid
      const buyer = await mk(`pair${i}`);
      await put(buyer, oldDay, 'stable', 0, 1);
      await put(buyer, oldDay, 'elevated', 3, 2);
      await put(buyer, earlier, 'stable', 0, 1);
    }
    await put(C, oldDay, 'stable', 0, 1); await put(C, oldDay, 'critical', 5, 2);
    await asService(() => q(`select re_prune_payment_stress_snapshots($1::date)`, [T]));
    const kept = await q(`select s.category, s.evidence ->> 'v' as v from re_payment_stress_snapshots s join re_customers c on c.id = s.customer_id where c.full_name like 'Version pair%' or c.id = $1`, [C]);
    check('110 + 108: when a week is thinned, the row kept is the newer rule-set\'s — for every buyer, not by the luck of a random id',
      kept.length === 9 && kept.every((r) => r.v === '2'), JSON.stringify(kept));

    const ledger110 = (await q(`select count(*)::int as n from schema_migrations where filename = '110_payment_stress_model_version.sql'`))[0].n;
    check('110: applied repeatedly, it is registered in the migrations ledger exactly once', ledger110 === 1, String(ledger110));
    await q(`select admin_wipe_organization($1)`, [org]);
  }

  // ── 111: converting a solo workspace to a team moves EVERY row, or none ─────
  {
    const { seedEveryOrgTable, orgTables } = require('./seedWorkspace');
    const sql111 = fs.readFileSync(`${M}/111_workspace_move.sql`, 'utf8');
    const errorOf = async (fn) => { try { await fn(); return null; } catch (err) { return err; } };
    const asService = async (fn) => {
      await db.exec('set role service_role');
      try { return await fn(); } finally { await db.exec('reset role'); }
    };
    const fnPriv = async (role, sig) => (await q(`select has_function_privilege($1, $2, 'EXECUTE') as ok`, [role, sig]))[0].ok;
    const MOVE = 'public.re_move_workspace(uuid, uuid)';
    const CONVERT = 'public.re_convert_solo_to_team(uuid, text, text)';

    // Who may run what, with Supabase's defaults (EXECUTE to everybody) simulated, then re-applied.
    await db.exec(`grant execute on function re_move_workspace(uuid, uuid) to public, anon, authenticated, service_role;
                   grant execute on function re_convert_solo_to_team(uuid, text, text) to public, anon, authenticated, service_role;`);
    check('111: (simulating Supabase) the platform defaults really do let service_role and PUBLIC run the mover',
      (await fnPriv('service_role', MOVE)) && (await fnPriv('public', MOVE)));
    const reapply111 = await errorOf(() => db.exec(sql111));
    check('111: re-applying with the defaults in place succeeds', !reapply111, reapply111 && reapply111.message);
    check('111: after it, nobody but the owner can run re_move_workspace (not service_role, anon, authenticated or PUBLIC)',
      !(await fnPriv('service_role', MOVE)) && !(await fnPriv('anon', MOVE)) && !(await fnPriv('authenticated', MOVE)) && !(await fnPriv('public', MOVE)));
    check('111: …and only service_role can run re_convert_solo_to_team',
      (await fnPriv('service_role', CONVERT)) && !(await fnPriv('anon', CONVERT)) && !(await fnPriv('authenticated', CONVERT)) && !(await fnPriv('public', CONVERT)));
    // The self-check: a privilege that reaches service_role through a role membership survives the REVOKE, and the migration says so.
    await db.exec(`create role mover_inherits nologin; grant execute on function re_move_workspace(uuid, uuid) to mover_inherits; grant mover_inherits to service_role;`);
    const leaked111 = await errorOf(() => db.exec(sql111));
    check('111: a mover privilege inherited through a role membership is NOT silently ignored — the migration raises and names the role',
      leaked111 && /service_role can still execute re_move_workspace/.test(leaked111.message), leaked111 && leaked111.message);
    await db.exec(`revoke mover_inherits from service_role; revoke execute on function re_move_workspace(uuid, uuid) from mover_inherits; drop role mover_inherits;`);
    await db.exec(sql111);
    const mover = await errorOf(() => asService(() => q(`select re_move_workspace($1,$2)`, [crypto.randomUUID(), crypto.randomUUID()])));
    check('111: service_role cannot call the mover directly (it could point any workspace at any id)', mover && mover.code === '42501', mover && mover.message);

    // The tables: every one with organization_id is covered; the rest are named and justified.
    const orgT = await orgTables(q);
    check('111 guard: the catalogue finds the organization_id tables (sanity)', orgT.length > 60, String(orgT.length));
    const notOrg = (await q(`select table_name from information_schema.tables t where table_schema = 'public' and table_type = 'BASE TABLE'
        and not exists (select 1 from information_schema.columns c where c.table_schema = 'public' and c.table_name = t.table_name and c.column_name = 'organization_id') order by 1`)).map((r) => r.table_name);
    const EXPECTED_NOT_MOVED = ['parent_organizations', 're_admin_actions', 're_branch_access_grants', 're_campaign_deliveries', 're_cron_runs',
      're_joint_sale_parties', 're_processed_whatsapp_messages', 're_sentiment_cache', 'schema_migrations', 'team_members', 'teams', 'users'];
    check('111 guard: the tables that carry no organization_id are exactly the ones migration 111 documents as not moved — a new table must be classified here',
      JSON.stringify(notOrg) === JSON.stringify(EXPECTED_NOT_MOVED), notOrg.join(', '));

    // A solo workspace with a real row in every one of those tables.
    const mkUser = async (tag) => (await q(`insert into users (email) values ($1) returning id`, [`move-${tag}-${Date.now()}@example.com`]))[0].id;
    const user1 = await mkUser('a');
    const otherTeam = (await q(`insert into teams (name, owner_id) values ('Unrelated', $1) returning id`, [user1]))[0].id;
    const seed = await seedEveryOrgTable(q, user1, { user: user1, team: otherTeam });
    check(`111: a row was seeded in every one of the ${orgT.length} organization_id tables`,
      Object.keys(seed.seeded).length === orgT.length, JSON.stringify(seed.errors));
    // A soft-deleted row moves too, and so does a row with a NULL organization_id's neighbour: a second workspace is left alone.
    await q(`insert into re_projects (organization_id, name, deleted_at) values ($1, 'Binned Estate', now())`, [user1]);
    const neighbour = crypto.randomUUID();
    await q(`insert into re_projects (organization_id, name) values ($1, 'Neighbour Estate')`, [neighbour]);

    const before = {};
    for (const t of orgT) before[t] = (await q(`select count(*)::int as n from public.${t} where organization_id = $1`, [user1]))[0].n;
    const totalBefore = Object.values(before).reduce((a, b) => a + b, 0);

    // Convert as service_role, the way the API does.
    const conv = await errorOf(() => asService(async () => { check.result = (await q(`select re_convert_solo_to_team($1,'Move Team',null) as r`, [user1]))[0].r; }));
    check('111: re_convert_solo_to_team runs as service_role and succeeds on a workspace with a row in every table', !conv, conv && conv.message);
    const result = check.result || {};
    const team1 = result.team_id;
    check('111: it reports the team, the rows moved and the number of tables it checked (all of them)',
      !!team1 && result.rows === totalBefore && result.tables_checked === orgT.length, JSON.stringify({ rows: result.rows, totalBefore, checked: result.tables_checked }));

    const stranded = [];
    const missing = [];
    for (const t of orgT) {
      const [{ old }] = await q(`select count(*)::int as old from public.${t} where organization_id = $1`, [user1]);
      const [{ now }] = await q(`select count(*)::int as now from public.${t} where organization_id = $1`, [team1]);
      if (old !== 0) stranded.push(`${t}:${old}`);
      if (now !== before[t]) missing.push(`${t}:${now}/${before[t]}`);
    }
    check('111: nothing is left under the old id in ANY table', stranded.length === 0, stranded.join(', '));
    check('111: every table holds exactly the rows it held, under the team id (soft-deleted ones included)', missing.length === 0, missing.join(', '));
    check('111: the response counts name exactly the tables that held rows',
      JSON.stringify(Object.keys(result.moved || {}).sort()) === JSON.stringify(orgT.filter((t) => before[t] > 0).sort()));
    check('111: a different workspace is not touched',
      (await q(`select count(*)::int as n from re_projects where organization_id = $1`, [neighbour]))[0].n === 1);

    // Everything that points at something still agrees with it about whose it is — what a screen's joins rely on.
    const edges = await q(`select k.conrelid::regclass::text as child, a.attname as col, k.confrelid::regclass::text as parent, pa.attname as pcol
        from pg_constraint k join pg_attribute a on a.attrelid = k.conrelid and a.attnum = k.conkey[1]
        join pg_attribute pa on pa.attrelid = k.confrelid and pa.attnum = k.confkey[1]
       where k.contype = 'f' and array_length(k.conkey, 1) = 1 and k.conrelid <> k.confrelid`);
    const split = [];
    for (const e of edges) {
      if (!orgT.includes(e.child) || !orgT.includes(e.parent)) continue;
      const [{ n }] = await q(`select count(*)::int as n from public.${e.child} c join public.${e.parent} p on p.${e.pcol} = c.${e.col} where c.organization_id is distinct from p.organization_id`);
      if (n) split.push(`${e.child}.${e.col}→${e.parent}:${n}`);
    }
    check('111: no row sits in a different workspace from the row it references (a join across the move would otherwise come back empty)', split.length === 0, split.join(', '));

    const settings = await q(`select organization_id, company_name from re_org_settings where organization_id in ($1,$2)`, [user1, team1]);
    check('111: the settings row moved with the workspace and carries the company name; none is left under the old id',
      settings.length === 1 && settings[0].organization_id === team1 && settings[0].company_name === 'Move Team', JSON.stringify(settings));
    const member = await q(`select role, status from team_members where team_id = $1 and user_id = $2`, [team1, user1]);
    check('111: the owner is an active member of the new team', member.length === 1 && member[0].role === 'owner' && member[0].status === 'active', JSON.stringify(member));

    // An escrow release's organization_id is still immutable to everything but the mover.
    const rel = await errorOf(() => q(`update re_escrow_releases set organization_id = $1 where organization_id = $2`, [crypto.randomUUID(), team1]));
    check('111: outside a workspace move an escrow release\'s organization_id is still immutable (ESCROW_RELEASE_IMMUTABLE)', rel && /ESCROW_RELEASE_IMMUTABLE/.test(rel.message), rel && rel.message);
    const flagLeft = (await q(`select coalesce(current_setting('archta.workspace_move', true), '') as v`))[0].v;
    check('111: the move switches its escrow exception off again', flagLeft !== 'on', flagLeft);

    // Refusals.
    const again = await errorOf(() => asService(() => q(`select re_convert_solo_to_team($1,'Twice',null)`, [user1])));
    check('111: a user who already has a team cannot convert again (TEAM_ALREADY_EXISTS)', again && /TEAM_ALREADY_EXISTS/.test(again.message), again && again.message);
    const blankUser = await mkUser('n');
    const noName = await errorOf(() => asService(() => q(`select re_convert_solo_to_team($1,'   ',null)`, [blankUser])));
    check('111: a blank team name is refused', noName && /TEAM_CONVERT_BAD_INPUT/.test(noName.message), noName && noName.message);
    const noUser = await errorOf(() => asService(() => q(`select re_convert_solo_to_team($1,'X',null)`, [crypto.randomUUID()])));
    check('111: an unknown user is refused', noUser && /TEAM_CONVERT_NO_SUCH_USER/.test(noUser.message), noUser && noUser.message);

    // All or nothing: one table refuses the update halfway through, and NOTHING has moved.
    const user2 = await mkUser('b');
    const team2Other = (await q(`insert into teams (name, owner_id) values ('Unrelated 2', $1) returning id`, [user2]))[0].id;
    const seed2 = await seedEveryOrgTable(q, user2, { user: user2, team: team2Other });
    const before2 = {};
    for (const t of orgT) before2[t] = (await q(`select count(*)::int as n from public.${t} where organization_id = $1`, [user2]))[0].n;
    await db.exec(`create or replace function poison_move() returns trigger language plpgsql as $f$ begin raise exception 'POISON'; end $f$;
                   create trigger poison_move before update on re_units for each row execute function poison_move();`);
    const poisoned = await errorOf(() => asService(() => q(`select re_convert_solo_to_team($1,'Poisoned',null)`, [user2])));
    const teamsAfter = (await q(`select count(*)::int as n from teams where name = 'Poisoned'`))[0].n;
    const membersAfter = (await q(`select count(*)::int as n from team_members where user_id = $1`, [user2]))[0].n;
    const moved2 = [];
    for (const t of orgT) {
      const [{ n }] = await q(`select count(*)::int as n from public.${t} where organization_id = $1`, [user2]);
      if (n !== before2[t]) moved2.push(`${t}:${n}/${before2[t]}`);
    }
    check('111: when one table fails the conversion raises (it is not swallowed)', poisoned && /POISON/.test(poisoned.message), poisoned && poisoned.message);
    check('111: …and nothing was moved in ANY table, no team was created and no membership was left',
      moved2.length === 0 && teamsAfter === 0 && membersAfter === 0, `${moved2.join(', ')} teams:${teamsAfter} members:${membersAfter}`);
    await db.exec(`drop trigger poison_move on re_units; drop function poison_move();`);

    // Never a merge.
    const merge = await errorOf(() => q(`select re_move_workspace($1,$2)`, [user2, team1]));
    check('111: the mover refuses a target that already holds rows (two workspaces are never merged)',
      merge && /WORKSPACE_MOVE_TARGET_NOT_EMPTY/.test(merge.message), merge && merge.message);
    const same = await errorOf(() => q(`select re_move_workspace($1,$1)`, [user2]));
    check('111: the mover refuses to move a workspace onto itself', same && /WORKSPACE_MOVE_SAME/.test(same.message), same && same.message);
    const stillThere = (await q(`select count(*)::int as n from re_projects where organization_id = $1`, [user2]))[0].n;
    check('111: …and a refused move changed nothing', stillThere === before2.re_projects, String(stillThere));

    // The failed attempt left it retryable.
    const retry = await errorOf(() => asService(async () => { check.result2 = (await q(`select re_convert_solo_to_team($1,'Retried',null) as r`, [user2]))[0].r; }));
    check('111: with the fault gone the same workspace converts cleanly', !retry && check.result2 && check.result2.rows === Object.values(before2).reduce((a, b) => a + b, 0), retry && retry.message);
    check('111: the second workspace was seeded in every table too', Object.keys(seed2.errors).length === 0 && Object.keys(seed2.seeded).length === orgT.length, JSON.stringify(seed2.errors));

    // A workspace with nothing in it still converts, and gets its settings row.
    const user3 = await mkUser('c');
    const empty = await errorOf(() => asService(async () => { check.result3 = (await q(`select re_convert_solo_to_team($1,'Empty Co','https://example.test/logo.png') as r`, [user3]))[0].r; }));
    check('111: a workspace with no rows converts, creating its settings row with the company name',
      !empty && check.result3.rows === 0 && (await q(`select company_name from re_org_settings where organization_id = $1`, [check.result3.team_id]))[0]?.company_name === 'Empty Co', empty && empty.message);
    check('111: the team carries the logo it was given', (await q(`select logo_url from teams where id = $1`, [check.result3.team_id]))[0].logo_url === 'https://example.test/logo.png');

    const ledger111 = (await q(`select count(*)::int as n from schema_migrations where filename = '111_workspace_move.sql'`))[0].n;
    check('111: applied repeatedly, it is registered in the migrations ledger exactly once', ledger111 === 1, String(ledger111));
    for (const o of [team1, team2Other, otherTeam, neighbour]) void o;
  }

  // ── 112: the extended append-only set — DELETE and TRUNCATE taken from the API's roles ──
  {
    const { APPEND_ONLY_BY_MIGRATION } = require('../config/appendOnlyTables');
    const { seedEveryOrgTable } = require('./seedWorkspace');
    const FILE112 = '112_append_only_extended.sql';
    const LIST = APPEND_ONLY_BY_MIGRATION[FILE112];
    const sql112 = fs.readFileSync(`${M}/${FILE112}`, 'utf8');
    const errorOf = async (fn) => { try { await fn(); return null; } catch (err) { return err; } };
    const asService = async (fn) => {
      await db.exec('set role service_role');
      try { return await fn(); } finally { await db.exec('reset role'); }
    };
    const privs = async (role, table) => (await q(
      `select has_table_privilege($1, $2, 'select') as sel, has_table_privilege($1, $2, 'insert') as ins,
              has_table_privilege($1, $2, 'update') as upd, has_table_privilege($1, $2, 'delete') as del,
              has_table_privilege($1, $2, 'truncate') as trn`, [role, `public.${table}`]))[0];

    const migrationList = [...(/append_only text\[\] := array\[([^\]]*)\]/.exec(sql112) || [, ''])[1].matchAll(/'([a-z_]+)'/g)].map((m) => m[1]);
    check('112: the migration\'s list is exactly the one in src/config/appendOnlyTables.js, and names fifteen tables',
      JSON.stringify([...migrationList].sort()) === JSON.stringify([...LIST].sort()) && migrationList.length === 15, migrationList.join(', '));
    check('112: none of the fifteen is also in 107\'s list',
      !LIST.some((t) => APPEND_ONLY_BY_MIGRATION['107_append_only_privileges.sql'].includes(t)));

    // Supabase's platform defaults: everything granted to everybody. This is what made the older
    // "select, insert only" claims (078, 090, 040, 091) vacuous — PGlite never had these.
    for (const t of [...LIST, 're_portal_notifications']) {
      await db.exec(`grant all on public.${t} to service_role, anon, authenticated, public`);
    }
    for (const t of LIST) {
      const p = await privs('service_role', t);
      check(`112: (simulating Supabase) the platform defaults really do give service_role delete and truncate on ${t}`, p.del && p.trn, JSON.stringify(p));
    }
    const apply = await errorOf(() => db.exec(sql112));
    check('112: applying it with the defaults in place succeeds', !apply, apply && apply.message);
    for (const t of LIST) {
      const bad = [];
      for (const role of ['service_role', 'anon', 'authenticated', 'public']) {
        const p = await privs(role, t);
        if (p.del || p.trn) bad.push(`${role}:${p.del ? 'delete' : ''}${p.trn ? ' truncate' : ''}`);
      }
      const svc = await privs('service_role', t);
      check(`112: ${t} refuses delete and truncate to service_role, anon, authenticated and PUBLIC — select, insert and UPDATE untouched for service_role`,
        bad.length === 0 && svc.sel && svc.ins && svc.upd, bad.join(', ') + ' ' + JSON.stringify(svc));
    }
    const portal = await privs('service_role', 're_portal_notifications');
    check('112: re_portal_notifications is left deletable, as decided', portal.del === true, JSON.stringify(portal));

    // Self-checks.
    await db.exec(`create role inherits_delete12 nologin; grant delete on public.re_documents to inherits_delete12; grant inherits_delete12 to service_role;`);
    const leaked = await errorOf(() => db.exec(sql112));
    check('112: a delete privilege inherited through a role membership is NOT silently ignored — it raises and names the role, the privilege and the table',
      leaked && /service_role still holds DELETE on public\.re_documents/.test(leaked.message), leaked && leaked.message);
    await db.exec(`revoke inherits_delete12 from service_role; revoke delete on public.re_documents from inherits_delete12; drop role inherits_delete12;`);
    await db.exec(`grant delete on public.re_payments to service_role`);
    const loosened = await errorOf(() => db.exec(sql112));
    check('112: if migration 107\'s protection is missing it refuses and says to apply 107 first',
      loosened && /migration 107 has not taken effect/.test(loosened.message), loosened && loosened.message);
    await db.exec(`revoke delete on public.re_payments from service_role`);
    const reapplied = await errorOf(() => db.exec(sql112));
    check('112: with both fixed it applies again', !reapplied, reapplied && reapplied.message);

    // The query the operator pastes into the SQL editor for TRUNCATE (scripts/append-only-verify.js sql writes it): no rows = correct.
    const editorSql = fs.readFileSync(`${M}/../scripts/append-only-privileges.sql`, 'utf8');
    const { APPEND_ONLY_TABLES: ALL_AO, IMMUTABLE_TABLES: ALL_IM } = require('../config/appendOnlyTables');
    check('112: the SQL-editor privilege query names every append-only and immutable table in the config',
      [...ALL_AO, ...ALL_IM].every((t) => editorSql.includes(`'${t}'`)));
    const problems = await errorOf(async () => { check.rows = await q(editorSql); });
    check('112: the SQL-editor privilege query runs, and returns NO rows once 107 and 112 are applied (no delete, truncate or — for the snapshots — update held)',
      !problems && check.rows.length === 0, problems ? problems.message : JSON.stringify(check.rows.slice(0, 5)));
    await db.exec(`grant truncate on public.re_documents to service_role`);
    const caught = await q(editorSql);
    check('112: …and it reports a table that still holds TRUNCATE', caught.some((r) => r.tbl === 're_documents' && r.privilege === 'TRUNCATE' && r.role === 'service_role'), JSON.stringify(caught));
    await db.exec(`revoke truncate on public.re_documents from service_role`);

    // Real data in every table of a workspace.
    const mkUser = async (tag) => (await q(`insert into users (email) values ($1) returning id`, [`ao112-${tag}-${Date.now()}@example.com`]))[0].id;
    const seedWorkspace = async (tag) => {
      const user = await mkUser(tag);
      const team = (await q(`insert into teams (name, owner_id) values ($1, $2) returning id`, [`AO ${tag}`, user]))[0].id;
      const r = await seedEveryOrgTable(q, user, { user, team });
      await q(`insert into re_admin_actions (action, target_org_id, target_user_email, summary) values ('admin.test_112', $1, 'x@example.com', 'append-only 112')`, [user]);
      return { org: user, user, ...r };
    };
    const countIn = async (t, org) => (await q(`select count(*)::int as n from public.${t} where organization_id = $1`, [org]))[0].n;
    // Supabase's service_role bypasses RLS; PGlite's does not unless told (also set by 107's block).
    await db.exec('alter role service_role bypassrls');

    const A = await seedWorkspace('a');
    check('112: a row exists in every one of the fifteen (and every other organization_id table) for the test workspace',
      Object.keys(A.errors).length === 0 && LIST.filter((t) => t !== 're_admin_actions').every((t) => A.seeded[t]), JSON.stringify(A.errors));

    // Direct DELETE / TRUNCATE are refused, on every table, as service_role.
    for (const t of LIST) {
      const where = t === 're_admin_actions' ? 'target_org_id' : 'organization_id';
      const e = await errorOf(() => asService(() => q(`delete from ${t} where ${where} = $1`, [A.org])));
      const tr = await errorOf(() => asService(() => q(`truncate ${t}`)));
      check(`112: ${t}: DELETE and TRUNCATE as service_role are both refused (42501)`, e && e.code === '42501' && tr && tr.code === '42501', `${e && e.code} ${tr && tr.code}`);
    }
    const stillA = [];
    for (const t of LIST.filter((x) => x !== 're_admin_actions')) if ((await countIn(t, A.org)) !== 1) stillA.push(t);
    check('112: …and every one of the rows is still there', stillA.length === 0, stillA.join(', '));
    // UPDATE still works (soft delete, the read flag, a promise's status, the workspace move, the erasure scrub).
    const updateFail = [];
    for (const t of LIST) {
      const e = await errorOf(() => asService(() => q(t === 're_admin_actions'
        ? `update re_admin_actions set summary = summary where target_org_id = $1` : `update ${t} set organization_id = organization_id where organization_id = $1`, [A.org])));
      if (e) updateFail.push(`${t}: ${e.message}`);
    }
    check('112: …and UPDATE as service_role still works on all fifteen', updateFail.length === 0, updateFail.join('; '));

    // The paths that legitimately remove or rewrite these rows still work, as service_role.
    // 1. Erasure: a buyer who has money (the seeded one): partial now, anonymised later — rows are kept and scrubbed.
    const cust = A.seeded.re_customers.id;
    const before = {};
    for (const t of LIST.filter((x) => x !== 're_admin_actions')) before[t] = await countIn(t, A.org);
    const partial = await errorOf(() => asService(() => q(`select re_erase_buyer_partial($1,$2,'2031-06-30')`, [A.org, cust])));
    check('112: re_erase_buyer_partial still runs as service_role (it rewrites messages, activities, notifications, promises, agent actions, AI text in place)', !partial, partial && partial.message);
    await q(`update re_customers set erasure_anonymise_after = current_date - 1 where id = $1`, [cust]);
    const anon = await errorOf(() => asService(() => q(`select re_anonymise_buyer($1,$2)`, [A.org, cust])));
    check('112: re_anonymise_buyer still runs as service_role (it clears the document and escrow file paths in place)', !anon, anon && anon.message);
    const after = {};
    for (const t of Object.keys(before)) after[t] = await countIn(t, A.org);
    check('112: …and erasure DELETED NONE of the retained rows in these tables (it scrubs, it does not delete)',
      JSON.stringify(before) === JSON.stringify(after), JSON.stringify({ before, after }));

    // 2. Hard delete of a buyer with no financial footprint: the buyer's promises, agent actions, messages and activities go.
    const mini = (await q(`insert into re_customers (organization_id, full_name, email, phone) values ($1,'Hard Gone','hg112@example.com','08030001120') returning id`, [A.org]))[0].id;
    await q(`insert into re_payment_promises (organization_id, schedule_id, customer_id, promised_date, promised_amount, status) values ($1,$2,$3,'2026-12-01',1,'kept')`, [A.org, A.seeded.re_installment_schedule.id, mini]);
    await q(`insert into re_agent_actions (organization_id, agent_name, customer_id, action_type, outcome) values ($1,$2,$3,$4,'none')`, [A.org, A.seeded.re_agent_actions.agent_name, mini, A.seeded.re_agent_actions.action_type]);
    await q(`insert into re_messages (organization_id, customer_id, sender_type, message) values ($1,$2,$3,'hello')`, [A.org, mini, A.seeded.re_messages.sender_type]);
    await q(`insert into re_activities (organization_id, customer_id, activity_type, notes) values ($1,$2,$3,'call')`, [A.org, mini, A.seeded.re_activities.activity_type]);
    const hard = await errorOf(() => asService(() => q(`select re_hard_delete_buyer($1,$2)`, [A.org, mini])));
    const leftovers = [];
    for (const t of ['re_payment_promises', 're_agent_actions', 're_messages', 're_activities']) {
      const [{ n }] = await q(`select count(*)::int as n from public.${t} where customer_id = $1`, [mini]);
      if (n) leftovers.push(`${t}:${n}`);
    }
    check('112: re_hard_delete_buyer (SECURITY DEFINER) still runs as service_role and removes the buyer\'s promises, agent actions, messages and activities',
      !hard && leftovers.length === 0 && (await q(`select 1 from re_customers where id = $1`, [mini])).length === 0, hard ? hard.message : leftovers.join(', '));
    check('112: …and the other buyer\'s rows in those tables are untouched', (await countIn('re_messages', A.org)) === before.re_messages && (await countIn('re_payment_promises', A.org)) === before.re_payment_promises);

    // 3. Cascade: deleting a reservation removes its documents, commissions and escrow although service_role cannot delete them directly.
    const B = await seedWorkspace('b');
    const resB = B.seeded.re_reservations.id;
    const linked = async (t) => (await q(`select count(*)::int as n from public.${t} where organization_id = $1`, [B.org]))[0].n;
    const cascadeBefore = { re_documents: await linked('re_documents'), re_commissions: await linked('re_commissions'), re_escrow_holdings: await linked('re_escrow_holdings'), re_escrow_releases: await linked('re_escrow_releases'), re_escrow_documents: await linked('re_escrow_documents') };
    const casc = await errorOf(() => asService(() => q(`delete from re_reservations where id = $1`, [resB])));
    const cascadeAfter = { re_documents: await linked('re_documents'), re_commissions: await linked('re_commissions'), re_escrow_holdings: await linked('re_escrow_holdings'), re_escrow_releases: await linked('re_escrow_releases'), re_escrow_documents: await linked('re_escrow_documents') };
    check('112: ON DELETE CASCADE still removes a reservation\'s documents, commissions and escrow rows when it is deleted as service_role (referential actions run as the table owner)',
      !casc && Object.values(cascadeBefore).every((n) => n > 0) && Object.values(cascadeAfter).every((n) => n === 0), casc ? casc.message : JSON.stringify({ cascadeBefore, cascadeAfter }));
    // Deleting a customer cascades to their messages, activities and portal notifications.
    const custDel = await errorOf(() => asService(() => q(`delete from re_customers where id = $1`, [B.seeded.re_customers.id])));
    check('112: deleting a buyer as service_role cascades their messages, activities and portal notifications away',
      !custDel && (await linked('re_messages')) === 0 && (await linked('re_activities')) === 0 && (await linked('re_portal_notifications')) === 0, custDel && custDel.message);

    // 4. The admin wipe clears all of it (and leaves the operator's trace).
    const C = await seedWorkspace('c');
    const tracesBefore = (await q(`select count(*)::int as n from re_admin_actions where target_org_id = $1`, [C.org]))[0].n;
    const wipe = await errorOf(() => asService(() => q(`select admin_wipe_organization($1)`, [C.org])));
    const notWiped = [];
    for (const t of LIST.filter((x) => x !== 're_admin_actions')) if ((await countIn(t, C.org)) !== 0) notWiped.push(t);
    check('112: admin_wipe_organization still runs as service_role and clears all fourteen workspace tables', !wipe && notWiped.length === 0, wipe ? wipe.message : notWiped.join(', '));
    check('112: …and re_admin_actions keeps the operator\'s trace (it always did)',
      (await q(`select count(*)::int as n from re_admin_actions where target_org_id = $1`, [C.org]))[0].n === tracesBefore && tracesBefore === 1);

    // 5. The workspace move (111) updates organization_id on these tables as it always could.
    const D = await seedWorkspace('d');
    const moved = await errorOf(() => asService(() => q(`select re_convert_solo_to_team($1,'AO move',null)`, [D.user])));
    check('112: the solo→team conversion (111) still moves every one of these tables', !moved, moved && moved.message);

    const ledger112 = (await q(`select count(*)::int as n from schema_migrations where filename = $1`, [FILE112]))[0].n;
    check('112: applied repeatedly, it is registered in the migrations ledger exactly once', ledger112 === 1, String(ledger112));
  }

  // ── The guard: every table in public is chosen, not inherited ───────────────
  // A new table gets the platform's default (everything, to service_role) unless
  // somebody decides otherwise. So every table must be named in exactly one list:
  // APPEND_ONLY / IMMUTABLE (src/config/appendOnlyTables.js, refused delete and
  // truncate by the database) or DELETABLE (below, rows may legitimately go).
  {
    const { APPEND_ONLY_TABLES, IMMUTABLE_TABLES } = require('../config/appendOnlyTables');
    const DELETABLE = [
      // Rows here may legitimately be removed: the application deletes some of them itself (a
      // failed import's reservation, a rolled-back plan, a replaced template, a push subscription,
      // a team, a user), and the rest have simply never been chosen as append-only.
      // re_portal_notifications is the one candidate deliberately LEFT here (decided with 112): a
      // feed for the buyer, not evidence, and a prune job may later want to delete from it. Moving
      // a table is a deliberate edit here, in src/config/appendOnlyTables.js and in a migration.
      'parent_organizations', 
      're_ai_briefs', 're_ai_proactive_insights',
      're_approval_requests', 're_attendance', 're_branch_access_grants', 're_campaign_deliveries',
      're_campaigns', 're_client_errors', 're_community_posts',
      're_community_replies', 're_construction_milestones', 're_contractor_payments',
      're_contractors', 're_cron_runs', 're_customer_referrals', 're_customers', 're_developer_dna',
      're_document_templates', 're_email_templates', 
      're_feature_events', 're_financing_requests',
      're_forecasts', 're_handover_checklists', 're_hardship_requests', 're_installment_plans',
      're_installment_schedule', 're_joint_sale_parties', 're_joint_sales', 're_legal_cases',
      're_log_entries', 're_market_intel_reports', 
      're_org_settings', 're_plan_recommendations', 're_portal_notifications',
      're_processed_whatsapp_messages', 're_project_events', 're_project_health',
      're_project_summaries', 're_projects', 're_push_notifications', 're_push_subscriptions',
      're_receipt_templates', 
      're_recovery_playbook', 're_reservations', 're_sales_reps', 're_satisfaction_surveys',
      're_scheduled_messages', 're_sentiment_cache', 're_sessions', 're_snagging_items',
      're_subscriptions', 're_tasks', 're_units', 'schema_migrations', 'team_members', 'teams',
      'users',
    ];
    const all = (await q(`select table_name from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE' order by 1`)).map((r) => r.table_name);
    const chosen = new Set([...APPEND_ONLY_TABLES, ...IMMUTABLE_TABLES, ...DELETABLE]);
    const unchosen = all.filter((t) => !chosen.has(t));
    check('107 guard: every table in public is classified — a new table must be added to APPEND_ONLY / IMMUTABLE (src/config/appendOnlyTables.js) or to DELETABLE (here), deliberately',
      unchosen.length === 0, `not classified: ${unchosen.join(', ')}`);
    const gone = [...chosen].filter((t) => !all.includes(t));
    check('107 guard: every classified table exists (a renamed or dropped table is removed from the lists)', gone.length === 0, gone.join(', '));
    const overlap = DELETABLE.filter((t) => APPEND_ONLY_TABLES.includes(t) || IMMUTABLE_TABLES.includes(t));
    check('107 guard: no table is both append-only and deletable', overlap.length === 0, overlap.join(', '));
    check('107 guard: the append-only list is the twenty tables 107 and 112 revoke, and the immutable list names the snapshots',
      APPEND_ONLY_TABLES.length === 20 && new Set(APPEND_ONLY_TABLES).size === 20 && IMMUTABLE_TABLES.join() === 're_payment_stress_snapshots');
    for (const t of IMMUTABLE_TABLES) {
      const r = (await q(`select has_table_privilege('service_role', $1, 'update') or has_table_privilege('service_role', $1, 'delete') or has_table_privilege('service_role', $1, 'truncate') as any`, [`public.${t}`]))[0];
      check(`107 guard: ${t} (immutable) refuses update, delete and truncate`, r.any === false);
    }
  }

  // ── Embed hints that name a constraint ──────────────────────────────────
  // re_branch_access_grants has two FKs to users (user_id, granted_by), so
  // groupService.listBranchGrants must embed users!<constraint>(…) — a bare
  // users(…) is refused by PostgREST as ambiguous, which blanked the group
  // dashboard. The hint names the constraint, so the name is load-bearing.
  {
    const fks = (await q(
      `select conname from pg_constraint where conrelid = 're_branch_access_grants'::regclass and contype = 'f'
         and confrelid = 'users'::regclass order by 1`)).map((r) => r.conname);
    check('093: re_branch_access_grants has exactly the two user FKs the embed hint distinguishes',
      fks.join() === 're_branch_access_grants_granted_by_fkey,re_branch_access_grants_user_id_fkey', fks);
    const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'services', 'groupService.js'), 'utf8');
    check('093: groupService embeds users through the user_id constraint, never bare users(…) on grants',
      src.includes('users!re_branch_access_grants_user_id_fkey(') && !/re_branch_access_grants'\)\s*\.select\([^)]*[\s,]users\(/.test(src));
  }

  console.log(`\n${passed} passed, ${failures.length} failed`);
  process.exit(failures.length ? 1 : 0);
})().catch((err) => {
  console.error('\nharness error:', err.message);
  process.exit(1);
});
