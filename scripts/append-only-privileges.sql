-- Read-only. Run in the Supabase SQL editor. Returns ONE ROW PER PROBLEM; no rows = every table is as intended.
-- append_only: no DELETE and no TRUNCATE for service_role, anon, authenticated or PUBLIC.
-- immutable:   also no UPDATE for service_role.   deletable: DELETE must still be held (the control).
with t(tbl, class) as (values
    ('re_audit_log', 'append_only'),
    ('re_payments', 'append_only'),
    ('re_decision_ledger', 'append_only'),
    ('re_action_outcomes', 'append_only'),
    ('re_forecast_snapshots', 'append_only'),
    ('re_notifications', 'append_only'),
    ('re_commissions', 'append_only'),
    ('re_escrow_holdings', 'append_only'),
    ('re_escrow_releases', 'append_only'),
    ('re_escrow_documents', 'append_only'),
    ('re_payment_promises', 'append_only'),
    ('re_documents', 'append_only'),
    ('re_messages', 'append_only'),
    ('re_activities', 'append_only'),
    ('re_agent_actions', 'append_only'),
    ('re_ai_conversations', 'append_only'),
    ('re_ai_feedback', 'append_only'),
    ('re_reconciliation_runs', 'append_only'),
    ('re_reconciliation_items', 'append_only'),
    ('re_admin_actions', 'append_only'),
    ('re_inquiries', 'append_only'),
    ('re_inquiry_stage_events', 'append_only'),
    ('re_signup_requests', 'append_only'),
    ('re_signup_blocks', 'append_only'),
    ('re_platform_alerts', 'append_only'),
    ('re_alert_deliveries', 'append_only'),
    ('re_process_starts', 'append_only'),
    ('re_payment_stress_snapshots', 'immutable'),
    ('re_unit_status_events', 'immutable'),
    ('re_reservation_status_events', 'immutable'),
    ('re_velocity_snapshots', 'immutable'),
    ('re_velocity_recommendations', 'immutable'),
    ('re_velocity_decisions', 'immutable'),
    ('re_velocity_narrations', 'immutable'),
    ('re_outright_discounts', 'immutable'),
    ('re_subscription_changes', 'immutable'),
    ('re_reservation_closures', 'immutable'),
    ('re_payment_provider_events', 'immutable'),
    ('re_portal_notifications', 'deletable')
), roles(r) as (values ('service_role'), ('anon'), ('authenticated'), ('public')),
privs(p) as (values ('DELETE'), ('TRUNCATE'), ('UPDATE')),
checked as (
  select t.tbl, t.class, roles.r as role, privs.p as privilege,
         has_table_privilege(roles.r, 'public.' || t.tbl, privs.p) as held,
         case
           when t.class = 'deletable' then privs.p = 'DELETE' and roles.r = 'service_role'
           when privs.p in ('DELETE', 'TRUNCATE') then false
           when privs.p = 'UPDATE' then t.class <> 'immutable' and roles.r = 'service_role'
         end as should_hold
    from t cross join roles cross join privs
   where not (privs.p = 'UPDATE' and roles.r <> 'service_role')
     and not (t.class = 'deletable' and (privs.p <> 'DELETE' or roles.r <> 'service_role'))
)
select tbl, class, role, privilege, held, should_hold
  from checked
 where held is distinct from should_hold
 order by tbl, role, privilege;
