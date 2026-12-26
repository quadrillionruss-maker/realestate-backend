-- ============================================================
-- BRANDED BUYER PORTAL — the developer's name, accent colour, and the "Powered by" line
--
-- A buyer opening a portal or signing link should see the developer's brand, not Archta's.
-- Three columns on re_org_settings (one row per workspace, already keyed by organization_id,
-- already RLS-on with no policy); no new table, so nothing to classify in
-- src/config/appendOnlyTables.js and nothing for admin_wipe_organization to add (the row is
-- already deleted by it).
--
--   brand_display_name   the name buyers see. NULL = fall back to the letterhead company name
--                        (re_org_settings.company_name, then the team name), as documents do.
--   brand_accent_color   '#rrggbb', lower-case, or NULL for Archta's default teal. The CHECK
--                        keeps anything but a colour out of a value that is written into a CSS
--                        variable. Contrast is checked by the application (frontend/brand.js),
--                        which a CHECK cannot do.
--   show_powered_by      the "Powered by Archta" footer line. Default TRUE. Only a platform
--                        admin switches it off (PATCH /api/admin/workspaces/:id/branding); the
--                        workspace's own settings can read it and never write it. A later plan
--                        will decide who may switch it off — there is no plan system yet.
--
-- The logo is not new: it is the existing workspace logo (teams.logo_url > re_org_settings
-- .logo_url > the owner's profile), resolved by brandingService.resolveLogoUrl.
--
-- Nothing is revoked or granted here: the columns inherit the table's existing privileges
-- (service_role only; anon and authenticated hold nothing — migrations/003, 107).
-- ============================================================

alter table re_org_settings add column if not exists brand_display_name text;
alter table re_org_settings add column if not exists brand_accent_color text;
alter table re_org_settings add column if not exists show_powered_by boolean not null default true;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 're_org_settings_brand_accent_color_check') then
    alter table re_org_settings add constraint re_org_settings_brand_accent_color_check
      check (brand_accent_color is null or brand_accent_color ~ '^#[0-9a-f]{6}$');
  end if;
  if not exists (select 1 from pg_constraint where conname = 're_org_settings_brand_display_name_check') then
    alter table re_org_settings add constraint re_org_settings_brand_display_name_check
      check (brand_display_name is null or (char_length(brand_display_name) between 2 and 80
                                            and brand_display_name !~ '[<>]'));
  end if;
end $$;

-- Self-registers in the migrations ledger (migrations/082).
insert into schema_migrations (filename) values ('119_portal_brand.sql')
  on conflict (filename) do nothing;
