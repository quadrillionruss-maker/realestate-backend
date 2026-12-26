-- ============================================================
-- Pre-pilot audit, Phase 3, Batch I — platform alerts.
--
-- Admin → Health shows problems; nothing told anyone. This adds the store behind an
-- Alerts section that checks the platform every few minutes (src/services/platformAlerts.js)
-- and emails ADMIN_NOTIFY_EMAIL: once per alert while it stays open, under an hourly cap,
-- plus a daily digest at 08:30 Lagos.
--
-- What this adds:
--   re_platform_alerts      one row per alert occurrence. At most ONE LIVE row per key (open or
--       acknowledged; partial unique index), so several instances raising the same problem
--       share one alert, and one email. Resolved rows stay as history.
--   re_alert_deliveries     one row per email claimed: an alert's, or the day's digest (one
--       digest per Lagos day, partial unique index). The hourly cap counts these.
--   re_process_starts       one row per process boot (instance id, time, version), so a
--       restart loop is visible.
--   re_raise_alert(...)     open the alert for a key, or bump the live one, in one statement;
--       says whether it was newly opened (only a newly opened alert is emailed).
--   re_claim_alert_email(alert, cap)  claim the right to email one alert, under a lock that
--       also enforces the hourly cap: 'claimed' | 'capped' | 'already'.
--   re_platform_usage()     database size, and the total size of Storage objects, for the
--       size-against-plan checks. Reads storage.objects (its metadata->>'size') through dynamic
--       SQL, so it compiles where there is no storage schema; it then answers null for Storage.
--
-- No alert row ever carries buyer data, a token or a link: the server writes fixed
-- sentences with counts and names of jobs, files and buckets only.
--
-- All three tables are platform-level (no organization_id, like re_admin_actions), so the
-- workspace wipe does not name them, and they are append-only for the application (no
-- DELETE, no TRUNCATE; UPDATE stays: an alert is acknowledged and resolved in place).
-- Nothing here replaces admin_wipe_organization or any erasure function.
--
-- Until this is applied, the alert cycle answers "not set up" and does nothing else.
--
-- Safe to re-run.
-- ============================================================

create table if not exists re_platform_alerts (
  id uuid primary key default gen_random_uuid(),
  alert_key text not null check (length(alert_key) between 1 and 120),
  kind text not null check (length(kind) between 1 and 60),
  severity text not null check (severity in ('warning', 'critical')),
  scope text not null default 'database' check (scope in ('database', 'instance')),
  title text not null check (length(title) between 1 and 200),
  detail text check (detail is null or length(detail) <= 1000),
  status text not null default 'open' check (status in ('open', 'acknowledged', 'resolved')),
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  occurrences integer not null default 1 check (occurrences >= 1),
  acknowledged_at timestamptz,
  acknowledged_by text check (acknowledged_by is null or length(acknowledged_by) <= 60),
  resolved_at timestamptz,
  email_status text check (email_status is null or email_status in ('claimed', 'sent', 'failed', 'skipped', 'capped')),
  email_error text check (email_error is null or length(email_error) <= 300),
  emailed_at timestamptz,
  constraint re_platform_alerts_resolved_check check ((status = 'resolved') = (resolved_at is not null))
);

-- One live alert per key: what makes "the same alert is not re-sent while open" true
-- across instances.
create unique index if not exists uniq_re_platform_alerts_live
  on re_platform_alerts(alert_key) where status <> 'resolved';
create index if not exists idx_re_platform_alerts_recent
  on re_platform_alerts(last_seen_at desc);

create table if not exists re_alert_deliveries (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('alert', 'digest')),
  alert_id uuid references re_platform_alerts(id) on delete set null,
  digest_day date,
  status text not null default 'claimed' check (status in ('claimed', 'sent', 'failed', 'skipped')),
  error text check (error is null or length(error) <= 300),
  created_at timestamptz not null default now(),
  constraint re_alert_deliveries_digest_day_check check ((kind = 'digest') = (digest_day is not null))
);

create unique index if not exists uniq_re_alert_deliveries_digest_day
  on re_alert_deliveries(digest_day) where kind = 'digest';
create index if not exists idx_re_alert_deliveries_recent
  on re_alert_deliveries(kind, created_at desc);

create table if not exists re_process_starts (
  id uuid primary key default gen_random_uuid(),
  instance_id text not null check (length(instance_id) between 1 and 120),
  version text check (version is null or length(version) <= 60),
  started_at timestamptz not null default now()
);

create index if not exists idx_re_process_starts_recent
  on re_process_starts(started_at desc);

alter table re_platform_alerts enable row level security;
alter table re_alert_deliveries enable row level security;
alter table re_process_starts enable row level security;

-- ── Raise (or bump) an alert ─────────────────────────────────────────────────────
create or replace function re_raise_alert(
  p_key text, p_kind text, p_severity text, p_scope text, p_title text, p_detail text
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_id uuid;
  v_opened boolean;
  v_status text;
begin
  insert into re_platform_alerts (alert_key, kind, severity, scope, title, detail)
  values (p_key, p_kind, p_severity, coalesce(p_scope, 'database'), p_title, p_detail)
  on conflict (alert_key) where status <> 'resolved'
  do update set
    last_seen_at = now(),
    occurrences = re_platform_alerts.occurrences + 1,
    -- A worsening is shown; an easing is shown too (the detail is the current state).
    severity = excluded.severity,
    title = excluded.title,
    detail = excluded.detail
  returning id, (xmax = 0), status into v_id, v_opened, v_status;

  return jsonb_build_object('id', v_id, 'opened', v_opened, 'status', v_status);
end;
$$;

-- ── Claim the right to email one alert, under the hourly cap ──────────────────────
-- 'already': this alert was emailed (or capped) before. 'capped': the last hour already
-- holds p_cap alert emails; the alert is marked capped and waits for the digest.
-- 'claimed': the caller sends it and records the outcome on the alert.
create or replace function re_claim_alert_email(p_alert uuid, p_cap integer)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_status text;
  v_sent integer;
begin
  perform pg_advisory_xact_lock(hashtextextended('re_alert_email', 0));
  select email_status into v_status from re_platform_alerts where id = p_alert for update;
  if not found then
    raise exception 'alert_not_found' using errcode = 'P0002';
  end if;
  if v_status is not null then
    return 'already';
  end if;
  select count(*) into v_sent from re_alert_deliveries
   where kind = 'alert' and created_at > now() - interval '1 hour';
  if v_sent >= greatest(coalesce(p_cap, 0), 0) then
    update re_platform_alerts set email_status = 'capped' where id = p_alert;
    return 'capped';
  end if;
  insert into re_alert_deliveries (kind, alert_id) values ('alert', p_alert);
  update re_platform_alerts set email_status = 'claimed', emailed_at = now() where id = p_alert;
  return 'claimed';
end;
$$;

-- ── Database and Storage size ──────────────────────────────────────────────────
create or replace function re_platform_usage()
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_storage_bytes bigint := null;
  v_storage_objects bigint := null;
begin
  if to_regclass('storage.objects') is not null
     and exists (select 1 from information_schema.columns
                  where table_schema = 'storage' and table_name = 'objects' and column_name = 'metadata') then
    execute 'select coalesce(sum(coalesce((metadata->>''size'')::bigint, 0)), 0), count(*) from storage.objects'
      into v_storage_bytes, v_storage_objects;
  end if;
  return jsonb_build_object(
    'db_bytes', pg_database_size(current_database()),
    'storage_bytes', v_storage_bytes,
    'storage_objects', v_storage_objects
  );
end;
$$;

-- ── Privileges, re-asserted and checked against the database ─────────────────
do $$
declare
  t text;
  r text;
  f text;
  append_only text[] := array['re_platform_alerts', 're_alert_deliveries', 're_process_starts'];
  fns text[] := array[
    'public.re_raise_alert(text, text, text, text, text, text)',
    'public.re_claim_alert_email(uuid, integer)',
    'public.re_platform_usage()'];
begin
  if not exists (select 1 from pg_roles where rolname = 'service_role') then
    raise notice 'service_role absent — not a Supabase database, skipping grants';
    return;
  end if;

  foreach t in array append_only loop
    execute format('grant select, insert, update on public.%I to service_role', t);
    execute format('revoke all on public.%I from anon, authenticated', t);
    execute format('revoke delete, truncate on public.%I from service_role, anon, authenticated, PUBLIC', t);
  end loop;

  foreach f in array fns loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;

  -- Verify against the database, not against what the statements above were meant to do.
  foreach t in array append_only loop
    if not has_table_privilege('service_role', 'public.' || t, 'SELECT')
       or not has_table_privilege('service_role', 'public.' || t, 'INSERT')
       or not has_table_privilege('service_role', 'public.' || t, 'UPDATE') then
      raise exception 'migration 135: service_role cannot read and write %', t;
    end if;
    foreach r in array array['service_role', 'anon', 'authenticated'] loop
      if not exists (select 1 from pg_roles where rolname = r) then continue; end if;
      if has_table_privilege(r, 'public.' || t, 'DELETE') or has_table_privilege(r, 'public.' || t, 'TRUNCATE') then
        raise exception 'migration 135: % can still delete from %', r, t;
      end if;
      if r <> 'service_role' and (has_table_privilege(r, 'public.' || t, 'SELECT')
          or has_table_privilege(r, 'public.' || t, 'INSERT') or has_table_privilege(r, 'public.' || t, 'UPDATE')) then
        raise exception 'migration 135: % can reach %', r, t;
      end if;
    end loop;
  end loop;

  foreach f in array fns loop
    if not has_function_privilege('service_role', f, 'EXECUTE') then
      raise exception 'migration 135: service_role cannot call %', f;
    end if;
    foreach r in array array['anon', 'authenticated'] loop
      if not exists (select 1 from pg_roles where rolname = r) then continue; end if;
      if has_function_privilege(r, f, 'EXECUTE') then
        raise exception 'migration 135: % can call %', r, f;
      end if;
    end loop;
  end loop;
end $$;

-- Self-registers in the migrations ledger (migrations/082).
insert into schema_migrations (filename) values ('135_platform_alerts.sql')
  on conflict (filename) do nothing;
