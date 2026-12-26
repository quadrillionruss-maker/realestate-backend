-- ============================================================
-- ONE-OFF, READ-ONLY — step 1 of 3: sign-in links and tokens kept in stored text.
--
-- Run this alone, from this file (do not save it as a snippet). It changes nothing (it fills a
-- temporary table that disappears with the session). Deploy the application that stops storing
-- links BEFORE running these, or new ones arrive between step 1 and step 2.
--
-- THE FAULT. The message log kept the full body of everything sent, so buyer portal links,
-- document signing links and team invitation links could be read there by staff who could not
-- create them. Anybody holding one of those links can act as the person it was sent to.
--
-- WHAT IS FOUND, in EVERY text and json column of every table in the public schema:
--   * a signed token (portal, signing or session: three base64 parts starting "eyJ");
--   * a 64-character invitation or reset token after "token=" or "/auth/invite/".
-- Nothing else matches, so a browser push address with its own "?token=" is left alone.
--
-- WHAT IS LEFT ALONE ON PURPOSE: a message that has not been sent yet (a pending scheduled
-- message, a draft or scheduled campaign). Removing its link would break what the buyer
-- receives. Step 1 counts them.
--
-- READ THESE SECTIONS (ord 1 -> 6):
--   1  TOKEN     copy `detail` into step 2. It changes if the rows to redact change.
--   2  TABLE     rows that hold a link or token, per table and column.
--   3  WAITING   unsent messages that hold one, left alone.
--   4  BACKUPS   owner backup files already stored. The owner's backup export reads the SAME
--                rows (re_notifications and re_audit_log among them), so exports made after
--                step 2 are clean. Files made BEFORE it still hold the links: SQL cannot edit
--                them; delete them from the re-backups bucket in Supabase Storage.
--   6  END       confirms the list above was complete.
-- ============================================================

create temporary table if not exists _links_report (ord int, section text, item text, n bigint, detail text);
truncate _links_report;

do $preview$
declare
  p_jwt constant text := 'eyJ[A-Za-z0-9_-]{4,}[.][A-Za-z0-9_-]{4,}[.][A-Za-z0-9_-]{4,}';
  p_hex constant text := '([#?&]token=|/auth/invite/)[0-9a-f]{64}';
  c record;
  v_waiting text;
  v_n bigint;
  v_fp text;
  v_all text := '';
  v_total bigint := 0;
  v_waiting_n bigint;
begin
  for c in
    select col.table_name, col.column_name
      from information_schema.columns col
      join information_schema.tables t on t.table_schema = col.table_schema and t.table_name = col.table_name
     where col.table_schema = 'public' and t.table_type = 'BASE TABLE'
       and col.data_type in ('text', 'character varying', 'json', 'jsonb')
     order by col.table_name, col.column_name
  loop
    v_waiting := case c.table_name
      when 're_scheduled_messages' then 'status = ''pending'''
      when 're_campaigns' then 'status in (''draft'', ''scheduled'')'
      else 'false' end;

    execute format('select count(*), coalesce(md5(string_agg(md5(%1$I::text), '''' order by md5(%1$I::text))), '''')
                      from public.%2$I where (%1$I::text ~ %3$L or %1$I::text ~ %4$L) and not (%5$s)',
                   c.column_name, c.table_name, p_jwt, p_hex, v_waiting)
      into v_n, v_fp;
    if v_n > 0 then
      insert into _links_report values (2, 'TABLE', c.table_name || '.' || c.column_name, v_n, null);
      v_all := v_all || c.table_name || '.' || c.column_name || ':' || v_n || ':' || v_fp || ',';
      v_total := v_total + v_n;
    end if;

    if v_waiting <> 'false' then
      execute format('select count(*) from public.%2$I where (%1$I::text ~ %3$L or %1$I::text ~ %4$L) and (%5$s)',
                     c.column_name, c.table_name, p_jwt, p_hex, v_waiting)
        into v_waiting_n;
      if v_waiting_n > 0 then
        insert into _links_report values (3, 'WAITING', c.table_name || '.' || c.column_name, v_waiting_n, 'not sent yet: left alone');
      end if;
    end if;
  end loop;

  -- The two logs are always listed, so a zero is visible rather than missing.
  insert into _links_report
    select 2, 'TABLE', t.item, 0, null
      from (values ('re_notifications.body'), ('re_audit_log.summary')) as t(item)
     where not exists (select 1 from _links_report r where r.ord = 2 and r.item = t.item);

  if to_regclass('storage.objects') is not null then
    execute 'select count(*) from storage.objects where bucket_id = $1' into v_n using 're-backups';
    insert into _links_report values (4, 'BACKUPS', 'files already in the re-backups bucket', v_n, 'made before step 2: they still hold whatever the rows held');
  else
    insert into _links_report values (4, 'BACKUPS', 'no storage schema here', 0, null);
  end if;

  insert into _links_report values (1, 'TOKEN', 'paste this into step 2', v_total, left(md5(v_all), 12));
  insert into _links_report values (6, 'END', 'lists above are complete', 0, null);
end
$preview$;

select ord, section, item, n, detail from _links_report order by ord, item;
