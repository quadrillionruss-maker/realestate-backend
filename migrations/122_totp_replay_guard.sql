-- ============================================================
-- A 2FA code is accepted once. Extends 046_totp_2fa.sql (audit C1-L2).
--
-- A six-digit code stays valid for its 30-second step and the steps either side
-- (speakeasy's window of 1), so a code read over a shoulder or out of a log could
-- be used again inside that minute and a half. authService now records the step
-- of every code it accepts here, and accepts a code only for a LATER step, with a
-- conditional update, so two requests with the same code cannot both succeed.
--
-- Until this runs, sign-in works exactly as before (without the replay guard):
-- authService reads the missing column as "no guard" and logs a warning.
--
-- No privileges change: service_role's table grant on users covers the column.
-- Safe to re-run.
-- ============================================================

alter table users add column if not exists totp_last_step bigint;

comment on column users.totp_last_step is
  'The 30-second step (unix seconds / 30) of the last 2FA code accepted for this account. A code for this step or an earlier one is refused (migrations/122).';

insert into schema_migrations (filename) values ('122_totp_replay_guard.sql')
  on conflict (filename) do nothing;
