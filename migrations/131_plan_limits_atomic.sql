-- ============================================================
-- Pre-pilot audit, Phase 3, Batch F, item 12 (audit C1-L4) — plan limits enforced
-- atomically in the database.
--
-- The plan limits (buyers, staff, projects) were check-then-insert: the server counted,
-- compared with the plan, then inserted in a separate REST call. Two requests at the
-- limit both counted the same number and both inserted — a Starter workspace at 49 of
-- 50 buyers could end at 51, and a burst of invitations could hand out more seats than
-- the plan holds.
--
-- WHAT DECIDES AND WHAT ENFORCES. The policy stays in one place, the server
-- (src/services/planRules.js: which plan, overrides, grace, "lapsed", the words of every
-- refusal). It passes this function the ceiling it resolved (p_max). The database does
-- the part the server cannot do across two REST calls: count and write under one lock.
--
--   re_plan_usage(org, key)  the count, one definition — the server reads it too
--                            (entitlements.usageFor), so the Plan screen and the gate
--                            can never disagree:
--     buyers    live re_customers rows that are not prospects. A prospect has at least
--               one inquiry and no reservation of any kind, deleted ones included
--               (audit C1-L5, ruled: prospects do not count).
--     projects  live re_projects rows.
--     staff     active members plus invitations that can still be accepted (expiry, or
--               joined_at + 7 days for an undated one), and never fewer than 1 (a solo
--               workspace's owner holds the one seat).
--
--   re_plan_write(org, key, max, adding, rows, update_id)
--     Takes a transaction-scoped advisory lock on (limit, workspace), counts, refuses
--     with PLAN_LIMIT_REACHED (SQLSTATE P0001, detail = {"used","max","limit"}) if
--     used + adding > max, then inserts the rows — or, with update_id, updates that one
--     row (bringing a removed member back, re-using an invitation row takes a seat
--     too). One call, one transaction: a second writer for the same limit and
--     workspace waits at the lock and then counts the first one's row. A null max is
--     "no limit" (pilot, an unlimited override): written without counting.
--     Only the three limited tables, every row must name the workspace, and an update
--     touches a row only inside it. Columns not given take their defaults, as a
--     REST insert does.
--
-- Not covered here, deliberately: restoring a deleted buyer or project from the bin
-- (an update through the soft-delete cascade) keeps its own check-then-write (parked,
-- Low), and turning a prospect into a buyer by reserving a unit is never refused for
-- the limit (the ruling on C1-L5).
--
-- No table is added, and neither admin_wipe_organization nor any erasure function is
-- replaced, so nothing has to run last. Idempotent. Every grant is checked with
-- has_function_privilege; the migration raises (and changes nothing) if one is wrong.
-- ============================================================

create or replace function public.re_plan_usage(p_org uuid, p_key text)
returns integer
language plpgsql
stable
security invoker
set search_path = public
as $$
begin
  if p_key = 'buyers' then
    return (
      select count(*)::integer
        from re_customers c
       where c.organization_id = p_org
         and c.deleted_at is null
         and not (
           exists (select 1 from re_inquiries i where i.customer_id = c.id)
           and not exists (select 1 from re_reservations r where r.customer_id = c.id)
         )
    );
  elsif p_key = 'projects' then
    return (select count(*)::integer from re_projects where organization_id = p_org and deleted_at is null);
  elsif p_key = 'staff' then
    return greatest(1, (
      select count(*)::integer
        from team_members m
       where m.team_id = p_org
         and (m.status = 'active'
              or (m.status = 'invited'
                  and coalesce(m.invite_expires_at, m.joined_at + interval '7 days') > now()))
    ));
  end if;
  raise exception 're_plan_usage: unknown plan limit "%"', p_key using errcode = '22023';
end $$;

create or replace function public.re_plan_write(
  p_org uuid,
  p_key text,
  p_max integer,
  p_adding integer,
  p_rows jsonb,
  p_update_id uuid default null
)
returns jsonb
language plpgsql
volatile
security invoker
set search_path = public
as $$
declare
  v_table text;
  v_scope text;
  v_used  integer;
  v_cols  text;
  v_set   text;
  v_out   jsonb;
begin
  v_table := case p_key when 'buyers' then 're_customers' when 'projects' then 're_projects' when 'staff' then 'team_members' end;
  if v_table is null then
    raise exception 're_plan_write: unknown plan limit "%"', p_key using errcode = '22023';
  end if;
  -- team_members is scoped by team_id (the workspace id); the other two by organization_id.
  v_scope := case p_key when 'staff' then 'team_id' else 'organization_id' end;

  if p_org is null then
    raise exception 're_plan_write: a workspace is required' using errcode = '22023';
  end if;
  if p_rows is null or jsonb_typeof(p_rows) <> 'array' or jsonb_array_length(p_rows) = 0 then
    raise exception 're_plan_write: rows must be a non-empty array' using errcode = '22023';
  end if;
  if exists (select 1 from jsonb_array_elements(p_rows) e where jsonb_typeof(e) <> 'object') then
    raise exception 're_plan_write: every row must be an object' using errcode = '22023';
  end if;
  if p_update_id is null then
    if exists (select 1 from jsonb_array_elements(p_rows) e where (e ->> v_scope) is distinct from p_org::text) then
      raise exception 're_plan_write: every row must name this workspace in %', v_scope using errcode = '22023';
    end if;
  else
    if jsonb_array_length(p_rows) <> 1 then
      raise exception 're_plan_write: an update takes exactly one row' using errcode = '22023';
    end if;
    if (p_rows -> 0) ? v_scope and (p_rows -> 0 ->> v_scope) is distinct from p_org::text then
      raise exception 're_plan_write: an update cannot move a row to another workspace' using errcode = '22023';
    end if;
  end if;

  -- One writer at a time per limit and workspace. Released when this call's transaction ends.
  perform pg_advisory_xact_lock(hashtextextended('re_plan:' || p_key || ':' || p_org::text, 0));

  if p_max is not null then
    v_used := re_plan_usage(p_org, p_key);
    if v_used + greatest(coalesce(p_adding, 0), 0) > p_max then
      raise exception 'PLAN_LIMIT_REACHED'
        using errcode = 'P0001',
              detail = jsonb_build_object('used', v_used, 'max', p_max, 'limit', p_key)::text,
              hint = 'plan_limit';
    end if;
  end if;

  if p_update_id is null then
    -- The union of the rows' keys, in one fixed order for both lists. A column the rows do
    -- not mention takes its default; an unknown key is an error from the insert itself.
    select string_agg(quote_ident(k), ', ' order by k) into v_cols
      from (select distinct jsonb_object_keys(e) as k from jsonb_array_elements(p_rows) e) s;
    execute format(
      'with ins as (insert into %I (%s) select %s from jsonb_populate_recordset(null::%I, $1) returning *)
       select coalesce(jsonb_agg(to_jsonb(ins.*)), ''[]''::jsonb) from ins',
      v_table, v_cols, v_cols, v_table)
      into v_out using p_rows;
  else
    select string_agg(format('%1$I = s.%1$I', k), ', ' order by k) into v_set
      from (select jsonb_object_keys(p_rows -> 0) as k) s;
    if v_set is null then
      raise exception 're_plan_write: an update needs at least one column' using errcode = '22023';
    end if;
    execute format(
      'with upd as (update %I t set %s from jsonb_populate_record(null::%I, $1) s
                     where t.id = $2 and t.%I = $3 returning t.*)
       select coalesce(jsonb_agg(to_jsonb(upd.*)), ''[]''::jsonb) from upd',
      v_table, v_set, v_table, v_scope)
      into v_out using p_rows -> 0, p_update_id, p_org;
  end if;

  return v_out;
end $$;

-- ── Privileges ─────────────────────────────────────────────────────────────
do $$
declare
  f text;
  r text;
begin
  if not exists (select 1 from pg_roles where rolname = 'service_role') then
    raise notice 'service_role absent — not a Supabase database, skipping grants';
    return;
  end if;

  foreach f in array array['re_plan_usage(uuid, text)', 're_plan_write(uuid, text, integer, integer, jsonb, uuid)'] loop
    execute format('revoke all on function public.%s from public, anon, authenticated', f);
    execute format('grant execute on function public.%s to service_role', f);
    if not has_function_privilege('service_role', 'public.' || f, 'EXECUTE') then
      raise exception 'migration 131: service_role cannot execute %', f;
    end if;
    foreach r in array array['anon', 'authenticated'] loop
      if not exists (select 1 from pg_roles where rolname = r) then continue; end if;
      if has_function_privilege(r, 'public.' || f, 'EXECUTE') then
        raise exception 'migration 131: % can execute %. Nothing was changed.', r, f;
      end if;
    end loop;
  end loop;
end $$;

-- Self-registers in the migrations ledger (migrations/082).
insert into schema_migrations (filename) values ('131_plan_limits_atomic.sql')
  on conflict (filename) do nothing;
