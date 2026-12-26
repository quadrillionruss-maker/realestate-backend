-- ============================================================
-- ONE-OFF, READ-ONLY — step 3 of 3: confirm no sign-in link or token is left in stored text.
-- Run alone, after step 2. Every row should say ok = true. It changes nothing (it fills a
-- temporary table that disappears with the session).
-- ============================================================

create temporary table if not exists _links_checks (n int, what text, ok boolean, detail text);
truncate _links_checks;

do $verify$
declare
  p_jwt constant text := 'eyJ[A-Za-z0-9_-]{4,}[.][A-Za-z0-9_-]{4,}[.][A-Za-z0-9_-]{4,}';
  p_hex constant text := '([#?&]token=|/auth/invite/)[0-9a-f]{64}';
  c record;
  v_waiting text;
  v_n bigint;
  v_left bigint := 0;
  v_where text := '';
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
    execute format('select count(*) from public.%2$I where (%1$I::text ~ %3$L or %1$I::text ~ %4$L) and not (%5$s)',
                   c.column_name, c.table_name, p_jwt, p_hex, v_waiting)
      into v_n;
    if v_n > 0 then
      v_left := v_left + v_n;
      v_where := v_where || c.table_name || '.' || c.column_name || ' (' || v_n || ') ';
    end if;
  end loop;

  insert into _links_checks values (1, 'no stored text holds a sign-in link or token (unsent messages apart)', v_left = 0,
                                    case when v_left = 0 then null else v_where end);
  insert into _links_checks
    select 2, 'redacted messages kept their channel and status',
           not exists (select 1 from public.re_notifications where body like '%[removed]%' and (channel is null or status is null)),
           (select count(*)::text || ' redacted message(s)' from public.re_notifications where body like '%[removed]%');
  insert into _links_checks
    select 3, 'each workspace with a redacted message has an audit line saying so',
           not exists (select 1 from public.re_notifications n
                        where n.body like '%[removed]%'
                          and not exists (select 1 from public.re_audit_log a
                                           where a.organization_id = n.organization_id and a.action = 'log.links_redacted')),
           null;
end
$verify$;

select n, what, ok, detail from _links_checks order by n;
