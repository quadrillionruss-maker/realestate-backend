-- ============================================================
-- ONE-OFF — step 2 of 3: remove sign-in links and tokens from stored text.
--
-- Run step 1 first, read it, paste its token into the one marked line below, then run this file
-- on its own (not as a saved snippet). One transaction: any failed check undoes everything.
--
-- WHAT IT CHANGES: only the matched link or token inside a text or json value, replaced by
-- "[removed]" (the words around it stay). No row is deleted or added to a log it was read from
-- except one audit entry per workspace saying that this was done, with counts and no content.
-- Each row keeps its id, time, channel, status and workspace; checked by fingerprint.
-- Unsent scheduled messages and campaigns are left alone.
--
-- IT REFUSES TO RUN
--   * until a token from step 1 has been pasted;
--   * if the rows to redact changed since step 1 — run step 1 again.
-- Idempotent: after a successful run there is nothing left; step 1 then gives a new token and a
-- second run changes 0 rows.
-- ============================================================

do $apply$
declare
  v_token constant text := '<<PASTE TOKEN>>';

  p_jwt constant text := 'eyJ[A-Za-z0-9_-]{4,}[.][A-Za-z0-9_-]{4,}[.][A-Za-z0-9_-]{4,}';
  p_hex constant text := '([#?&]token=|/auth/invite/)[0-9a-f]{64}';
  c record;
  o record;
  v_waiting text;
  v_n bigint;
  v_fp text;
  v_all text := '';
  v_total bigint := 0;
  v_left bigint := 0;
  v_notif_before text;
  v_notif_after text;
  v_audit_before text;
  v_audit_after text;
  v_started timestamptz := clock_timestamp();
begin
  if v_token !~ '^[0-9a-f]{12}$' then
    raise exception 'STOP: step 1 has not been run. Run 2026-12-redact-links-1-preview.sql, read it, paste its token into this file, then run this. Nothing was changed.';
  end if;

  create temporary table _links_found (tbl text, col text, col_type text, waiting text, n bigint) on commit drop;

  for c in
    select col.table_name, col.column_name, col.udt_name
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
      insert into _links_found values (c.table_name, c.column_name, c.udt_name, v_waiting, v_n);
      v_all := v_all || c.table_name || '.' || c.column_name || ':' || v_n || ':' || v_fp || ',';
      v_total := v_total + v_n;
    end if;
  end loop;

  if left(md5(v_all), 12) is distinct from v_token then
    raise exception 'STOP: the rows to redact changed since step 1 (token % is now %). Run step 1 again and paste the new token. Nothing was changed.', v_token, left(md5(v_all), 12);
  end if;

  -- Fingerprints of what must NOT change in the two logs.
  select left(md5(coalesce(string_agg(id::text || created_at::text || coalesce(channel, '') || coalesce(status, '') || organization_id::text, ',' order by id), '')), 12)
    into v_notif_before from public.re_notifications;
  select left(md5(coalesce(string_agg(id::text || created_at::text || action || organization_id::text, ',' order by id), '')), 12)
    into v_audit_before from public.re_audit_log;

  for c in select * from _links_found order by tbl, col loop
    execute format('update public.%2$I
                       set %1$I = regexp_replace(regexp_replace(%1$I::text, %3$L, ''[removed]'', ''g''), %4$L, ''\1[removed]'', ''g'')::%6$I
                     where (%1$I::text ~ %3$L or %1$I::text ~ %4$L) and not (%5$s)',
                   c.col, c.tbl, p_jwt, p_hex, c.waiting, c.col_type);

    execute format('select count(*) from public.%2$I where (%1$I::text ~ %3$L or %1$I::text ~ %4$L) and not (%5$s)',
                   c.col, c.tbl, p_jwt, p_hex, c.waiting)
      into v_n;
    v_left := v_left + v_n;
  end loop;

  if v_left <> 0 then
    raise exception 'STOP: % value(s) still hold a link or token. Everything is undone.', v_left;
  end if;

  select left(md5(coalesce(string_agg(id::text || created_at::text || coalesce(channel, '') || coalesce(status, '') || organization_id::text, ',' order by id), '')), 12)
    into v_notif_after from public.re_notifications;
  select left(md5(coalesce(string_agg(id::text || created_at::text || action || organization_id::text, ',' order by id), '')), 12)
    into v_audit_after from public.re_audit_log;
  if v_notif_before <> v_notif_after or v_audit_before <> v_audit_after then
    raise exception 'STOP: a log row''s id, time, channel, status, action or workspace changed. Everything is undone.';
  end if;

  -- One line in each affected workspace's audit log. Counts only.
  if v_total > 0 then
    for o in
      select organization_id, count(*) as n from public.re_notifications where body like '%[removed]%' group by organization_id
    loop
      insert into public.re_audit_log (organization_id, actor_kind, action, entity_type, summary, metadata)
        values (o.organization_id, 'system', 'log.links_redacted', 're_notifications',
                'Sign-in links were removed from stored messages; every message, its time and its status are kept',
                jsonb_build_object('messages', o.n, 'source', 'one-off 2026-12-redact-links', 'run_at', v_started));
    end loop;
  end if;

  if v_total = 0 then
    raise notice 'Nothing to redact — already done. 0 values changed.';
  else
    raise notice 'Redacted % value(s). Take no notice of backups made before now: they still hold the links.', v_total;
  end if;
end
$apply$;
