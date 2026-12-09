-- ============================================================
-- Server-side (5xx) errors in the admin error feed.
--
-- re_client_errors (migrations/054) was populated only by a FRONTEND
-- reporting a caught exception in itself. A raw backend 500, logged by
-- middleware/errorHandler.js, only ever reached Render's log stream, so an
-- operator watching the admin dashboard during a real backend incident saw
-- nothing. errorHandler now writes 5xx errors here too, tagged app = 'server'.
--
-- The only schema change is widening the app check constraint. Nothing else
-- about the table moves: server rows leave stack/user_agent null (message
-- only, by design — see clientErrorService.reportServerError) and reuse
-- screen/url for the matched route pattern, never the raw URL.
--
-- Deploy order is forgiving: until this runs, a server-error insert is
-- refused by the old constraint, and errorHandler swallows that. Nothing
-- breaks; the feed just stays as it was.
--
-- Safe to re-run.
-- ============================================================

alter table re_client_errors drop constraint if exists re_client_errors_app_check;
alter table re_client_errors
  add constraint re_client_errors_app_check
  check (app in ('operator', 'admin', 'portal', 'server'));

-- Self-registers in the migrations ledger (migrations/082) so the Health
-- tab's "applied" status is a straight lookup, not a hand-maintained map.
insert into schema_migrations (filename) values ('099_server_errors.sql')
  on conflict (filename) do nothing;
