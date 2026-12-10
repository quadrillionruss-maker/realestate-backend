-- ============================================================
-- ONE-OFF — step 2 of 3: WIPE the codex-audit test account, its workspace and its test campaign.
--
-- Account:  codex-audit-20261207-final2@example.com   (decided: disposable)
-- Solo id:  5e0cdc66-896d-4f52-975e-baa4c9ec2ab4
-- Team id:  251f8f1f-d5a7-4bb3-89f3-7c2bde784f55
--
-- THIS DELETES DATA PERMANENTLY. Run step 1 first and read it. Run this file on its own.
--
-- ── WHAT IT DOES ────────────────────────────────────────────────────────────
-- The product's own admin path (adminService.hardDeleteUser, behind
-- DELETE /api/admin/users/:id), written out in SQL, in ONE statement — a DO block is a single
-- transaction, so any failure or any failed check undoes everything and nothing is deleted:
--   1. refuses unless the email, the solo id and the team id all agree with each other, the user
--      belongs to no other team, and the team has NO other member row — with ONE exception: a row
--      whose status is 'invited' and whose email matches codex-audit-…@example.com (the audit's own
--      test invite). Any other row, in any status (active, removed, a real-looking address, an
--      invite with no email), stops the script. If such an invited email also has a user account,
--      that account must hold nothing but that one invited row in this team: no other membership
--      or invite anywhere, no team of its own, no data under its own id (a login session or push
--      subscription does not count). Otherwise the script stops, and step 1 shows why.
--   2. writes the platform trace first, in re_admin_actions, exactly as the product does (that table
--      is not touched by the wipe, so the record survives — one row per workspace wiped)
--   3. admin_wipe_organization(team)  — the product's wipe: every table carrying organization_id,
--      the team's campaigns and their deliveries, the team and its memberships, and its audit log
--   4. admin_wipe_organization(solo)  — the SAME function on the old solo id. The product's own path
--      does not do this one: it wipes only the team, so the 16 rows left under the solo id by the old
--      conversion code would stay behind as orphans. Nothing is MOVED; they are deleted like the rest.
--   5. deletes the user row (its sessions and anything cascading from it go with it), then the
--      second (invited) user's account if there is one. The invited member row itself goes with the
--      team in step 3 (the wipe deletes the team's memberships).
--   6. checks, inside the same transaction, that no table holds a row for any of those ids, that the
--      team, the users, the invited member rows and every campaign are gone — and raises (undoing steps 2–5) if anything is left.
-- The wipe is SECURITY DEFINER and independent of migrations 107/112, so it behaves the same
-- whether or not 112 has been applied to production.
--
-- If it stops with an error nothing was changed: read the message, it names what was wrong.
-- Step 3 (a read-only check) confirms afterwards. Do not run this twice: the second run stops at
-- the first check ("no such user"), which is also how you know the first one worked.
-- ============================================================

do $wipe$
declare
  v_email constant text := 'codex-audit-20261207-final2@example.com';
  v_solo  constant uuid := '5e0cdc66-896d-4f52-975e-baa4c9ec2ab4';
  v_team  constant uuid := '251f8f1f-d5a7-4bb3-89f3-7c2bde784f55';
  v_user  uuid;
  v_owner uuid;
  v_n     bigint;
  v_t     text;
  v_left  text := '';
  -- The only other member rows the script tolerates: invited, and an address of this exact shape.
  -- (Stricter than the LIKE 'codex-audit-%@example.com' it was asked for: one '@', no spaces.)
  v_pat   constant text := '^codex-audit-[a-z0-9._+-]+@example\.com$';
  -- Tables where a user who merely signed in leaves rows under their own id. They cascade away
  -- with the user and do not count as "owns something".
  v_incidental constant text[] := array['re_sessions', 're_push_subscriptions', 're_push_notifications'];
  r        record;
  v_emails text[] := '{}';
  v_email2 text;
  v_u2     uuid;
  v_u2s    uuid[] := '{}';
  v_invited bigint := 0;
  v_counts_team jsonb;
  v_counts_solo jsonb;
begin
  -- ── 1. Refuse unless everything agrees ──────────────────────────────────────
  select id into v_user from public.users where email = v_email;
  if v_user is null then
    raise exception 'STOP: no user with email % (already deleted? then there is nothing to do). Nothing was changed.', v_email;
  end if;
  if v_user <> v_solo then
    raise exception 'STOP: the user % has id %, not the solo id %. Wrong account. Nothing was changed.', v_email, v_user, v_solo;
  end if;
  select owner_id into v_owner from public.teams where id = v_team;
  if not found then
    raise exception 'STOP: team % does not exist. Nothing was changed.', v_team;
  end if;
  if v_owner is distinct from v_user then
    raise exception 'STOP: team % is owned by %, not by this user. Nothing was changed.', v_team, v_owner;
  end if;
  -- Every other member row of the team, in any status, is judged one by one.
  for r in
    select m.id, m.user_id, m.role, m.status, m.invited_email, u.email as user_email
      from public.team_members m
      left join public.users u on u.id = m.user_id
     where m.team_id = v_team and m.user_id is distinct from v_user
     order by m.joined_at, m.id
  loop
    if r.status <> 'invited' then
      raise exception 'STOP: team % has another member row (% [%, %]) that is not an invite. It is not a one-person test workspace. Nothing was changed.',
        v_team, coalesce(r.user_email, r.invited_email, '?'), r.role, r.status;
    end if;
    if r.invited_email is null and r.user_email is null then
      raise exception 'STOP: team % has an invited member row with no email at all, so it cannot be recognised as the audit''s own. Nothing was changed.', v_team;
    end if;
    if (r.invited_email is not null and lower(r.invited_email) !~ v_pat)
       or (r.user_email is not null and lower(r.user_email) !~ v_pat) then
      raise exception 'STOP: team % has an invited member row for %, which is not a codex-audit-…@example.com address. Nothing was changed.',
        v_team, coalesce(r.invited_email, r.user_email);
    end if;
    v_invited := v_invited + 1;
    v_emails := v_emails || lower(coalesce(r.invited_email, r.user_email));
    if r.user_id is not null then v_u2s := v_u2s || r.user_id; end if;
  end loop;

  -- Does any of those invited emails also have a user account? Then that account must own nothing else.
  foreach v_email2 in array v_emails loop
    for v_u2 in select id from public.users where lower(email) = v_email2 loop
      if not (v_u2 = any (v_u2s)) then v_u2s := v_u2s || v_u2; end if;
    end loop;
  end loop;
  foreach v_u2 in array v_u2s loop
    if v_u2 in (v_user, v_solo, v_team) then
      raise exception 'STOP: an invited member resolves to the account being wiped itself (%). Nothing was changed.', v_u2;
    end if;
    select email into v_email2 from public.users where id = v_u2;
    if exists (select 1 from public.teams where owner_id = v_u2) then
      raise exception 'STOP: the invited address % has a user account that owns a team. Nothing was changed.', coalesce(v_email2, v_u2::text);
    end if;
    select count(*) into v_n from public.team_members m
     where (m.user_id = v_u2 or lower(coalesce(m.invited_email, '')) = lower(coalesce(v_email2, '-')))
       and not (m.team_id = v_team and m.status = 'invited');
    if v_n > 0 then
      raise exception 'STOP: the invited address % has a user account with % other membership/invite row(s) (here as non-invited, or in another team). Nothing was changed.', coalesce(v_email2, v_u2::text), v_n;
    end if;
    for v_t in
      select c.relname::text
        from pg_class c
        join pg_namespace n on n.oid = c.relnamespace
        join pg_attribute a on a.attrelid = c.oid and a.attname = 'organization_id' and not a.attisdropped
       where n.nspname = 'public' and c.relkind in ('r', 'p') and not (c.relname::text = any (v_incidental))
       order by 1
    loop
      execute format('select count(*) from public.%I where organization_id = $1', v_t) into v_n using v_u2;
      if v_n > 0 then v_left := v_left || v_t || ':' || v_n || ' '; end if;
    end loop;
    if v_left <> '' then
      raise exception 'STOP: the invited address % has a user account that owns data under its own id (%). Nothing was changed.', coalesce(v_email2, v_u2::text), v_left;
    end if;
  end loop;
  select count(*) into v_n from public.team_members where user_id = v_user and team_id <> v_team;
  if v_n > 0 then
    raise exception 'STOP: this user also belongs to % other team(s). Nothing was changed.', v_n;
  end if;
  if to_regprocedure('public.admin_wipe_organization(uuid)') is null then
    raise exception 'STOP: admin_wipe_organization(uuid) does not exist on this database. Nothing was changed.';
  end if;

  -- ── 2. The platform's own trace (survives the wipe) ─────────────────────────
  insert into public.re_admin_actions (action, target_org_id, target_user_email, summary) values
    ('admin.workspace_hard_deleted', v_team, v_email,
     'Workspace permanently deleted by hand in the SQL editor (one-off, 2026-12): the disposable codex-audit test account''s team workspace.'
       || case when v_invited > 0 then ' Its ' || v_invited || ' invited test member row(s) went with it (' || array_to_string(v_emails, ', ') || ')'
                 || case when cardinality(v_u2s) > 0 then '; ' || cardinality(v_u2s) || ' matching user account(s) with nothing of their own were deleted too.' else '; no user account existed for them.' end
               else '' end),
    ('admin.workspace_hard_deleted', v_solo, v_email,
     'Workspace permanently deleted by hand in the SQL editor (one-off, 2026-12): the same account''s old solo workspace, whose rows the pre-migration-111 conversion left behind.');

  -- ── 3 and 4. The product's wipe, on the team and then on the old solo id ────
  v_counts_team := public.admin_wipe_organization(v_team);
  v_counts_solo := public.admin_wipe_organization(v_solo);

  -- ── 5. The user ─────────────────────────────────────────────────────────────
  delete from public.users where id = v_user;
  if cardinality(v_u2s) > 0 then
    delete from public.users where id = any (v_u2s);
  end if;

  -- ── 6. Prove it, in the same transaction ────────────────────────────────────
  for v_t in
    select c.relname::text
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
      join pg_attribute a on a.attrelid = c.oid and a.attname = 'organization_id' and not a.attisdropped
     where n.nspname = 'public' and c.relkind in ('r', 'p')
     order by 1
  loop
    execute format('select count(*) from public.%I where organization_id in ($1, $2) or organization_id = any ($3)', v_t) into v_n using v_solo, v_team, v_u2s;
    if v_n > 0 then v_left := v_left || v_t || ':' || v_n || ' '; end if;
  end loop;
  if v_left <> '' then
    raise exception 'UNDONE: rows still exist after the wipe (%). Nothing was changed.', v_left;
  end if;
  if exists (select 1 from public.users where id = v_user or id = any (v_u2s) or lower(email) = v_email or lower(email) = any (v_emails)) then
    raise exception 'UNDONE: a user row is still there. Nothing was changed.';
  end if;
  if exists (select 1 from public.team_members where lower(coalesce(invited_email, '')) = any (v_emails) or user_id = any (v_u2s)) then
    raise exception 'UNDONE: an invited member row is still there. Nothing was changed.';
  end if;
  if exists (select 1 from public.teams where id = v_team) or exists (select 1 from public.team_members where team_id = v_team or user_id = v_user) then
    raise exception 'UNDONE: the team or a membership is still there. Nothing was changed.';
  end if;
  if exists (select 1 from public.re_campaigns where organization_id in (v_solo, v_team) or created_by = v_user) then
    raise exception 'UNDONE: a campaign is still there. Nothing was changed.';
  end if;

  raise notice 'DONE. invited member rows removed with the team: %; their user accounts deleted: %', v_invited, cardinality(v_u2s);
  raise notice 'DONE. team wipe: %', v_counts_team;
  raise notice 'DONE. solo wipe: %', v_counts_solo;
end
$wipe$;
