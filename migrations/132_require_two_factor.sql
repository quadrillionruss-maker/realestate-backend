-- ============================================================
-- Pre-pilot audit, Phase 3, Batch F, item 17 (audit C1-L15) — an owner can require
-- two-factor sign-in for everyone in their workspace.
--
-- Two-factor sign-in (TOTP, migrations/046 — users.totp_enabled) used to be offered to the
-- workspace owner only. It is now offered to every staff role (routes/auth.js), and this
-- column lets the owner make it compulsory for the workspace:
--
--   re_org_settings.require_2fa  false (default) — 2FA is optional, as before.
--                                true — a member without 2FA switched on can still sign
--                                in and reach their own account (GET /auth/me and the
--                                /auth/2fa/* setup routes), but every workspace request
--                                (/api/re/*) answers 403 TWO_FACTOR_REQUIRED until they
--                                switch it on (middleware/twoFactor.js).
--
-- Set only by the owner (permissions.js 'security.require2fa'), and only once the owner's
-- own 2FA is on, so the person who switched it on is never the one it locks out.
--
-- No new table: re_org_settings is already org-scoped, already in admin_wipe_organization
-- and already classified. Nothing here has to run last. Idempotent.
-- ============================================================

alter table re_org_settings add column if not exists require_2fa boolean not null default false;

comment on column re_org_settings.require_2fa is
  'Audit C1-L15: when true, a member without two-factor sign-in on is refused every workspace request until they switch it on. Owner only.';

-- Self-registers in the migrations ledger (migrations/082).
insert into schema_migrations (filename) values ('132_require_two_factor.sql')
  on conflict (filename) do nothing;
