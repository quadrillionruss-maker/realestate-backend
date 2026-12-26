-- ============================================================
-- One WhatsApp number, one workspace. Extends 063_whatsapp_app_secret.sql and
-- 115_whatsapp_automation_consent.sql (audit C2-M2, with C2-H1; Phase 2 #17).
--
-- An inbound WhatsApp message names the number it was sent to
-- (metadata.phone_number_id) and nothing else, so that number is how the webhook
-- finds the workspace — and, since #17, whose App Secret must have signed it.
-- Two workspaces could save the same number id: the lookup then matched two rows,
-- returned nothing, and every message for that number was dropped, STOP included.
--
-- What this does, in order:
--   1. Stores the number id the way the application now writes it: surrounding
--      spaces trimmed, an empty string read as no number. Nothing else changes.
--   2. Refuses to go on if two workspaces still hold the same number id — it does
--      not choose between them. Run scripts/one-off/2026-12-123-preflight.sql to
--      see them (masked), disconnect the wrong one in that workspace's Settings,
--      then run this again.
--   3. A unique index on the number id, for rows that have one (any number of
--      workspaces may have none).
--
-- Until this runs, PUT /settings/whatsapp still refuses a number another
-- workspace holds (checked before the write), but two saves at the same moment
-- could both pass; the index is what makes it certain.
--
-- No table is added and no privileges change. Safe to re-run.
-- Verify: scripts/one-off/2026-12-123-verify.sql
-- ============================================================

update re_org_settings
   set whatsapp_phone_number_id = nullif(btrim(whatsapp_phone_number_id), '')
 where whatsapp_phone_number_id is not null
   and whatsapp_phone_number_id is distinct from nullif(btrim(whatsapp_phone_number_id), '');

do $$
declare
  dup_numbers int;
begin
  select count(*) into dup_numbers
    from (select whatsapp_phone_number_id
            from re_org_settings
           where whatsapp_phone_number_id is not null
           group by whatsapp_phone_number_id
          having count(*) > 1) d;
  if dup_numbers > 0 then
    raise exception
      'migration 123: % WhatsApp number id(s) are saved in more than one workspace. Run scripts/one-off/2026-12-123-preflight.sql, disconnect the wrong workspace in its Settings, then run this file again. The index was not created.',
      dup_numbers;
  end if;
end $$;

create unique index if not exists uniq_re_org_settings_whatsapp_phone_number_id
  on re_org_settings (whatsapp_phone_number_id)
  where whatsapp_phone_number_id is not null;

comment on index uniq_re_org_settings_whatsapp_phone_number_id is
  'One WhatsApp number id per workspace: the inbound webhook finds the workspace, and the App Secret that must have signed the delivery, from this column alone (migrations/123).';

insert into schema_migrations (filename) values ('123_whatsapp_number_unique.sql')
  on conflict (filename) do nothing;
