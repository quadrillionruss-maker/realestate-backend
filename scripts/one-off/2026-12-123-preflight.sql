-- ============================================================
-- READ-ONLY — run BEFORE migrations/123_whatsapp_number_unique.sql.
-- Lists every WhatsApp number id saved in more than one workspace (the migration
-- refuses to run while there is one). Numbers are masked to their last four
-- digits; workspaces are named by id only. No row = nothing to resolve.
--
-- For each row: decide which workspace really owns that number, and in the
-- OTHER workspace(s) clear it under Settings → WhatsApp. Then run this again.
-- ============================================================
with norm as (
  select organization_id,
         nullif(btrim(whatsapp_phone_number_id), '') as number_id,
         (whatsapp_token_encrypted is not null)       as has_token,
         (whatsapp_app_secret_encrypted is not null)  as has_app_secret,
         updated_at
    from public.re_org_settings
   where whatsapp_phone_number_id is not null
),
dups as (
  select number_id from norm where number_id is not null
   group by number_id having count(*) > 1
)
select '…' || right(n.number_id, 4)            as number_id_last4,
       n.organization_id                        as workspace_id,
       n.has_token,
       n.has_app_secret,
       n.updated_at                             as settings_last_updated
  from norm n
  join dups d using (number_id)
 order by n.number_id, n.updated_at desc;

-- And, for the record, how many values the migration's first step will trim
-- (surrounding spaces) or empty (a blank string becomes "no number").
select count(*) filter (where whatsapp_phone_number_id <> btrim(whatsapp_phone_number_id)
                          and btrim(whatsapp_phone_number_id) <> '') as will_be_trimmed,
       count(*) filter (where btrim(whatsapp_phone_number_id) = '')  as will_become_empty
  from public.re_org_settings
 where whatsapp_phone_number_id is not null;
