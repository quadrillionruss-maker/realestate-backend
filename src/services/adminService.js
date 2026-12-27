// adminService.js — platform-operator queries, across every workspace at once.
//
// Everything here uses supabaseRaw (via orgContext's supabaseAdmin, which only
// auto-filters deleted_at on tables it recognizes — see that file's own
// comment) with NO organization_id filter anywhere. That is the entire point
// of this file and also its entire risk: nothing downstream of
// src/routes/admin.js may ever be reachable without the ADMIN_SECRET check
// that route file gates every path behind.
//
// Read endpoints return plain arrays/objects, matching the rest of this
// codebase's convention (routes/reports.js and friends) rather than a
// {success:true, data:...} envelope.

const crypto = require('crypto');
const { supabaseAdmin: db, supabaseRaw } = require('../middleware/orgContext');
const { hashPassword, issueToken, MIN_PASSWORD_LENGTH, activeOrgIdsFor, IMPERSONATION_TTL_SECONDS } = require('./authService');
const { auditSystem } = require('./auditService');
const documentStorage = require('./documentStorage');
const env = require('../config/env');
const featureUsageService = require('./featureUsageService');
const notify = require('./notificationService');
const planRules = require('./planRules');
const planAdmin = require('./planAdminService');
const { lagosToday } = require('./overdueService');
const { monthStartOfDate, lagosDayStartInstant } = require('../utils/lagosTime');

const notFound = (message) => Object.assign(new Error(message), { statusCode: 404 });
const badRequest = (message) => Object.assign(new Error(message), { statusCode: 400 });
const conflict = (message) => Object.assign(new Error(message), { statusCode: 409 });

// TASK 3 AUDIT FIX (Critical #2) — the platform-level companion to
// auditSystem(), for exactly the actions auditSystem cannot durably record:
// anything that might delete the very re_audit_log row auditSystem would
// have written (a full workspace wipe), or anything with no single
// organization_id to scope to at all. Never fails the action it is
// recording, same discipline auditService.write() itself follows.
async function logAdminAction({ action, targetOrgId = null, targetUserEmail = null, summary = null, metadata = {} }) {
  try {
    await supabaseRaw.from('re_admin_actions').insert({
      action,
      target_org_id: targetOrgId,
      target_user_email: targetUserEmail,
      summary,
      metadata,
    });
  } catch (err) {
    console.warn(`[admin] could not record admin action "${action}":`, err.message);
  }
}

const round2 = (value) => Math.round(Number(value) * 100) / 100;
const sevenDaysAgo = () => new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
const startOfMonth = () => {
  const d = new Date();
  return new Date(d.getFullYear(), d.getMonth(), 1).toISOString();
};

// ── Overview ────────────────────────────────────────────────────────────────
async function overview() {
  const [
    { count: totalWorkspaces },
    { count: totalUsers },
    { count: activeWorkspaces },
    { count: totalBuyers },
    { count: totalPayments },
    // AUDIT FIX (P2) — used to fetch the `amount` column of every
    // non-voided payment on the whole platform just to sum it here; the
    // sum is now computed in Postgres (migrations/068).
    { data: totalCollectionsRow },
    { data: lastRun },
  ] = await Promise.all([
    supabaseRaw.from('teams').select('id', { count: 'exact', head: true }),
    supabaseRaw.from('users').select('id', { count: 'exact', head: true }),
    supabaseRaw.from('users').select('id', { count: 'exact', head: true }).gte('last_login_at', sevenDaysAgo()),
    db.from('re_customers').select('id', { count: 'exact', head: true }),
    db.from('re_payments').select('id', { count: 'exact', head: true }).is('voided_at', null),
    supabaseRaw.rpc('admin_total_collections'),
    supabaseRaw.from('re_cron_runs').select('job_name, started_at, finished_at').order('started_at', { ascending: false }).limit(1),
  ]);

  // Workspaces here means teams; a solo account (no teams row) is still a
  // real workspace but is counted through totalUsers instead — team count
  // alone would undercount the platform by every solo signup.
  const totalCollections = Number(totalCollectionsRow || 0);

  return {
    total_workspaces: totalWorkspaces || 0,
    total_users: totalUsers || 0,
    active_workspaces_7d: activeWorkspaces || 0,
    total_buyers: totalBuyers || 0,
    total_payments: totalPayments || 0,
    total_collections: totalCollections,
    last_cron_run: lastRun?.[0] || null,
  };
}

// ── Workspaces ──────────────────────────────────────────────────────────────
// One row per team PLUS one row per solo account (a user with no active team
// membership at all) — otherwise a solo developer, the majority of a
// self-serve product's signups, would simply not appear in this table.
async function listWorkspaces() {
  const [{ data: teams, error: teamsErr }, { data: members, error: membersErr }, { data: users, error: usersErr }] = await Promise.all([
    supabaseRaw.from('teams').select('id, name, owner_id, created_at'),
    supabaseRaw.from('team_members').select('team_id, user_id, status'),
    supabaseRaw.from('users').select('id, email, full_name, last_login_at, created_at'),
  ]);
  if (teamsErr) throw teamsErr;
  if (membersErr) throw membersErr;
  if (usersErr) throw usersErr;

  const userById = new Map((users || []).map((u) => [u.id, u]));
  const activeMemberIds = new Set(
    (members || []).filter((m) => m.status === 'active').map((m) => m.user_id)
  );

  const orgIds = [
    ...(teams || []).map((t) => t.id),
    // Solo: a user with no ACTIVE team_members row anywhere. Their
    // organization_id (resolveOrgId) is their own id.
    ...(users || []).filter((u) => !activeMemberIds.has(u.id)).map((u) => u.id),
  ];

  if (!orgIds.length) return [];

  // AUDIT FIX (P1) — this used to fetch the full organization_id column of
  // five platform-wide tables (including re_ai_briefs, which gains a new
  // row per org every single day forever) just to count rows per org here.
  // admin_workspace_counts (migrations/068) returns one already-grouped row
  // per organization instead of one row per underlying record.
  const [
    { data: workspaceCounts, error: countsErr },
    { data: briefs, error: briefErr },
    { data: agentActions, error: agentErr },
    { data: settings, error: settingsErr },
  ] = await Promise.all([
    supabaseRaw.rpc('admin_workspace_counts'),
    supabaseRaw.from('re_ai_briefs').select('organization_id, created_at').order('created_at', { ascending: false }),
    supabaseRaw.from('re_agent_actions').select('organization_id').gte('created_at', sevenDaysAgo()),
    supabaseRaw.from('re_org_settings').select('organization_id, whatsapp_token_encrypted, paystack_secret_key_encrypted'),
  ]);
  if (countsErr) throw countsErr;
  if (briefErr) throw briefErr;
  if (agentErr) throw agentErr;
  if (settingsErr) throw settingsErr;

  const countBy = (rows) => {
    const map = new Map();
    for (const row of rows || []) map.set(row.organization_id, (map.get(row.organization_id) || 0) + 1);
    return map;
  };
  const projectCounts = new Map((workspaceCounts || []).map((r) => [r.organization_id, Number(r.project_count)]));
  const unitCounts = new Map((workspaceCounts || []).map((r) => [r.organization_id, Number(r.unit_count)]));
  const customerCounts = new Map((workspaceCounts || []).map((r) => [r.organization_id, Number(r.customer_count)]));
  const reservationCounts = new Map((workspaceCounts || []).map((r) => [r.organization_id, Number(r.reservation_count)]));
  const paymentCounts = new Map((workspaceCounts || []).map((r) => [r.organization_id, Number(r.payment_count)]));
  const agentActionCounts = countBy(agentActions);

  const lastBriefByOrg = new Map();
  for (const row of briefs || []) {
    if (!lastBriefByOrg.has(row.organization_id)) lastBriefByOrg.set(row.organization_id, row.created_at);
  }
  const settingsByOrg = new Map((settings || []).map((s) => [s.organization_id, s]));
  // The portal footer switch (migrations/119). Read on its own and tolerantly: on a database
  // that has not run 119 the column is missing, and the workspace list must still load.
  const { data: brandRows } = await supabaseRaw.from('re_org_settings').select('organization_id, show_powered_by');
  for (const r of brandRows || []) {
    const entry = settingsByOrg.get(r.organization_id);
    if (entry) entry.show_powered_by = r.show_powered_by;
  }

  const rows = (teams || []).map((team) => {
    const owner = team.owner_id ? userById.get(team.owner_id) : null;
    const memberCount = (members || []).filter((m) => m.team_id === team.id && m.status === 'active').length;
    const orgSettings = settingsByOrg.get(team.id);
    return workspaceRow({
      orgId: team.id,
      name: team.name,
      ownerEmail: owner?.email || null,
      ownerLastLogin: owner?.last_login_at || null,
      createdAt: team.created_at,
      memberCount,
      projectCounts, unitCounts, customerCounts, reservationCounts, paymentCounts,
      agentActionCounts, lastBriefByOrg, orgSettings,
    });
  });

  for (const user of users || []) {
    if (activeMemberIds.has(user.id)) continue; // covered by a team row above
    const orgSettings = settingsByOrg.get(user.id);
    rows.push(workspaceRow({
      orgId: user.id,
      name: user.full_name || user.email,
      ownerEmail: user.email,
      ownerLastLogin: user.last_login_at,
      createdAt: user.created_at,
      memberCount: 1,
      projectCounts, unitCounts, customerCounts, reservationCounts, paymentCounts,
      agentActionCounts, lastBriefByOrg, orgSettings,
    }));
  }

  // Plan, status and renewal for each workspace (no current row = a pilot). Tolerant: a
  // database that has not run migrations/120 still lists its workspaces.
  const planByOrg = await planAdmin.summariesFor(rows.map((r) => r.organization_id)).catch((err) => {
    console.warn('[admin] could not read plans for the workspace list:', err.message);
    return new Map();
  });
  for (const row of rows) Object.assign(row, { plan_info: planByOrg.get(row.organization_id) || null });

  return rows.sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
}

function workspaceRow({
  orgId, name, ownerEmail, ownerLastLogin, createdAt, memberCount,
  projectCounts, unitCounts, customerCounts, reservationCounts, paymentCounts,
  agentActionCounts, lastBriefByOrg, orgSettings,
}) {
  return {
    organization_id: orgId,
    name,
    owner_email: ownerEmail,
    owner_last_login: ownerLastLogin,
    created_at: createdAt,
    member_count: memberCount,
    project_count: projectCounts.get(orgId) || 0,
    unit_count: unitCounts.get(orgId) || 0,
    buyer_count: customerCounts.get(orgId) || 0,
    reservation_count: reservationCounts.get(orgId) || 0,
    payment_count: paymentCounts.get(orgId) || 0,
    brief_last_generated_at: lastBriefByOrg.get(orgId) || null,
    agent_actions_7d: agentActionCounts.get(orgId) || 0,
    whatsapp_configured: Boolean(orgSettings?.whatsapp_token_encrypted),
    paystack_configured: Boolean(orgSettings?.paystack_secret_key_encrypted),
    show_powered_by: orgSettings?.show_powered_by !== false,
  };
}

// ── Users ───────────────────────────────────────────────────────────────────
async function listUsers() {
  const [{ data: users, error: usersErr }, { data: teams, error: teamsErr }, { data: members, error: membersErr }] = await Promise.all([
    supabaseRaw.from('users').select('id, email, full_name, created_at, last_login_at'),
    supabaseRaw.from('teams').select('id, name'),
    supabaseRaw.from('team_members').select('user_id, team_id, role, status'),
  ]);
  if (usersErr) throw usersErr;
  if (teamsErr) throw teamsErr;
  if (membersErr) throw membersErr;

  const teamById = new Map((teams || []).map((t) => [t.id, t]));
  const membershipByUser = new Map();
  for (const m of members || []) {
    if (m.status !== 'active') continue;
    if (!membershipByUser.has(m.user_id)) membershipByUser.set(m.user_id, m);
  }

  return (users || []).map((u) => {
    const membership = membershipByUser.get(u.id);
    const team = membership ? teamById.get(membership.team_id) : null;
    return {
      id: u.id,
      email: u.email,
      full_name: u.full_name,
      created_at: u.created_at,
      last_login_at: u.last_login_at,
      workspace_name: team ? team.name : (u.full_name || u.email),
      role: membership ? membership.role : 'owner', // solo account owns its own workspace outright
    };
  }).sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
}

// activeOrgIdsFor (which workspace(s) an audit entry about this user
// belongs in) now lives in authService.js — AUDIT FIX (C4) reuses the exact
// same resolution for a person's own security actions in routes/auth.js,
// rather than a second, drifting copy of this query.

// Generates a real random password rather than a guessable pattern — this is
// handed back once, in the response, for the admin to relay to whoever
// actually owns the account; it is never emailed (this deployment's Resend
// account cannot reliably reach a real user — see CLAUDE.md's "Sign-up and
// sign-in") and never logged.
function randomPassword() {
  // Base64url avoids characters (like `/`) that read ambiguously read aloud
  // or copy badly out of a terminal; 18 bytes clears MIN_PASSWORD_LENGTH
  // (12) with headroom.
  return crypto.randomBytes(18).toString('base64url');
}

async function resetUserPassword(userId) {
  const { data: user, error: findErr } = await supabaseRaw.from('users').select('id, email').eq('id', userId).maybeSingle();
  if (findErr) throw findErr;
  if (!user) throw notFound('User not found.');

  const password = randomPassword();

  // A reset issued from outside the account itself must not leave every
  // other open session standing — same reasoning authService's own
  // password-change path already applies to a self-service reset.
  // supabase-js has no atomic increment (authService.bumpTokenVersion works
  // around the same gap) — read-then-write is fine here since this is an
  // already-serialized admin action, not a concurrent hot path.
  const { data: current, error: readErr } = await supabaseRaw.from('users').select('token_version').eq('id', userId).maybeSingle();
  if (readErr) throw readErr;

  const { error } = await supabaseRaw.from('users').update({
    password_hash: await hashPassword(password),
    token_version: Number(current?.token_version || 0) + 1,
  }).eq('id', userId);
  if (error) throw error;

  // TASK 3 AUDIT FIX (Important #8) — an account-takeover-capable action
  // (any platform user's password, reset and handed back in cleartext) used
  // to leave only a console.log line, gone once Render's retention rolls
  // it off. Written into every workspace this affects, the same durable,
  // queryable mechanism a self-service password change already gets.
  for (const orgId of await activeOrgIdsFor(userId)) {
    await auditSystem({
      orgId,
      actorKind: 'admin',
      action: 'admin.password_reset',
      entityType: 'users',
      entityId: userId,
      summary: `${user.email}'s password was reset by a platform admin.`,
    });
  }

  // user.email intentionally omitted here — see hardDeleteUser's own comment
  // on why an operational console.log is the wrong place for it; the audit
  // entries above are the durable, PII-appropriate record.
  console.log(`[admin] password reset for user ${userId}`);
  return { email: user.email, password };
}

// The one true hard delete in this product. See migrations/039_admin.sql's
// header for why the multi-table part of this is a database function rather
// than a sequence of calls from here.
async function hardDeleteUser(userId) {
  const { data: user, error: findErr } = await supabaseRaw.from('users').select('id, email').eq('id', userId).maybeSingle();
  if (findErr) throw findErr;
  if (!user) throw notFound('User not found.');

  const { data: memberships, error: memErr } = await supabaseRaw
    .from('team_members')
    .select('team_id, status, role')
    .eq('user_id', userId);
  if (memErr) throw memErr;

  const activeTeamIds = (memberships || []).filter((m) => m.status === 'active').map((m) => m.team_id);

  // For every workspace this user is the LAST active member of (including
  // their own solo workspace, which has no team_members row at all), wipe
  // that workspace's data before removing them — see the migration for why
  // this can't be left to the users(id) cascade alone (organization_id on
  // domain tables carries no foreign key by design, per CLAUDE.md's org-
  // scoping section). Any workspace where someone else is still active is
  // left completely alone.
  const orgsToWipe = [];
  for (const teamId of activeTeamIds) {
    // Audit C1-M2: the count's error used to go unread, and an unread count is
    // undefined — which read as "nobody else is here" and wiped a workspace that
    // still had members. A count that cannot be read stops the delete.
    const { count, error: countErr } = await supabaseRaw
      .from('team_members')
      .select('user_id', { count: 'exact', head: true })
      .eq('team_id', teamId)
      .eq('status', 'active')
      .neq('user_id', userId);
    if (countErr) throw countErr;
    if (typeof count !== 'number') {
      throw new Error('Could not count the other members of one of this user\'s workspaces. Nothing was deleted.');
    }
    if (count === 0) orgsToWipe.push(teamId);
  }

  // The user's own id is a workspace too: their solo one, and, for anyone who
  // converted it to a team before migration 111, rows that conversion left behind
  // (scripts/find-stranded-solo-rows.sql). Audit C1-M6: it used to be wiped only
  // for someone in no team at all, so a team member's old solo rows outlived the
  // account. It is now wiped unless the person is still in a team AND the id was
  // converted into a workspace that stays: then those rows may be that workspace's
  // own history and are left for a person to move or clear. Files under the id are
  // removed only when no workspace that stays came from it, because a converted
  // workspace's older files are still filed under the old id (the move rewrites
  // rows, not storage paths).
  const { data: conversions, error: convErr } = await supabaseRaw
    .from('re_audit_log')
    .select('organization_id')
    .eq('action', 'team.created')
    .eq('metadata->>previous_organization_id', userId);
  if (convErr) throw convErr;
  const convertedIntoStaying = (conversions || []).some((c) => !orgsToWipe.includes(c.organization_id));
  if (!activeTeamIds.length || !convertedIntoStaying) orgsToWipe.push(userId);
  const orgsToWipeSet = new Set(orgsToWipe);

  // Audit C1-L7: deleting the owner of a workspace that stays (other people are
  // still active in it) used to set teams.owner_id to null (its foreign key is
  // ON DELETE SET NULL), leaving nobody able to do anything owner-only. Refused,
  // before anything is written or wiped: ownership moves first.
  const { data: ownedTeams, error: ownedErr } = await supabaseRaw
    .from('teams')
    .select('id')
    .eq('owner_id', userId);
  if (ownedErr) throw ownedErr;
  const ownerOfStaying = [
    ...(ownedTeams || []).map((t) => t.id),
    ...(memberships || []).filter((m) => m.status === 'active' && m.role === 'owner').map((m) => m.team_id),
  ].filter((teamId) => !orgsToWipeSet.has(teamId));
  if (ownerOfStaying.length) {
    throw conflict(
      `Cannot delete this user: they own ${new Set(ownerOfStaying).size === 1 ? 'a workspace' : `${new Set(ownerOfStaying).size} workspaces`} that other people still use. `
      + 'Have them transfer ownership first (Settings → Team → Transfer ownership), or remove the other members.'
    );
  }

  // Read before anything is written, used after (audit C1-M6). Construction
  // photos are filed by project, not by workspace, and the projects are gone
  // once a workspace is wiped. A group this person owns can never be used again
  // once they are gone (nothing reassigns a group's owner); deleting it detaches
  // its branches, which keep everything (teams.parent_organization_id is ON
  // DELETE SET NULL), and removes its access grants (ON DELETE CASCADE).
  const projectIdsByOrg = new Map();
  for (const orgId of orgsToWipe) {
    const { data: projects, error: projErr } = await supabaseRaw
      .from('re_projects').select('id').eq('organization_id', orgId);
    if (projErr) throw projErr;
    projectIdsByOrg.set(orgId, (projects || []).map((p) => p.id));
  }
  const { data: ownedGroups, error: groupsErr } = await supabaseRaw
    .from('parent_organizations').select('id').eq('owner_id', userId);
  if (groupsErr) throw groupsErr;
  const groupIds = (ownedGroups || []).map((g) => g.id);

  // TASK 3 AUDIT FIX (Critical #3) — every workspace this user is (or was)
  // an active member of gets a durable record that they were removed, not
  // just the ones being wiped below. A shared team's OWN re_audit_log
  // survives this (only a fully-wiped workspace's does not), so auditSystem
  // is the right, durable mechanism here — the platform-level log below is
  // only for the wipe case, where re_audit_log itself is about to be gone.
  for (const teamId of activeTeamIds) {
    if (orgsToWipeSet.has(teamId)) continue; // covered by logAdminAction below instead
    await auditSystem({
      orgId: teamId,
      actorKind: 'admin',
      action: 'admin.user_removed',
      entityType: 'users',
      entityId: null,
      summary: `${user.email} was permanently removed from this workspace by a platform admin.`,
    });
  }

  let storageRemoved = 0;
  const storageFailed = [];
  for (const orgId of orgsToWipe) {
    // TASK 3 AUDIT FIX (Critical #2) — this used to write into the org's own
    // re_audit_log, which admin_wipe_organization's own last statement then
    // deletes on every successful run, making the trace self-cancelling on
    // exactly the path it existed to cover. re_admin_actions is a separate,
    // platform-level table the wipe below cannot reach.
    await logAdminAction({
      action: 'admin.workspace_hard_deleted',
      targetOrgId: orgId,
      targetUserEmail: user.email,
      summary: `Workspace permanently deleted by platform admin, triggered by removing user ${user.email}.`,
    });
    const { data: wipeCounts, error: wipeErr } = await supabaseRaw.rpc('admin_wipe_organization', { target_org_id: orgId });
    if (wipeErr) throw wipeErr;
    console.log(`[admin] wiped organization ${orgId}:`, JSON.stringify(wipeCounts));

    // The rows are gone; now the files (audit C1-M6). Never fails the delete.
    const files = await removeWorkspaceStorage(orgId, projectIdsByOrg.get(orgId) || [], {
      ownFolders: orgId !== userId || !convertedIntoStaying,
    });
    storageRemoved += files.removed;
    storageFailed.push(...files.failed);
  }

  // Now the user row itself. team_members cascades (ON DELETE CASCADE); a
  // re_sales_reps row cascades too UNLESS it still has reservations
  // attached in a workspace that was deliberately left alone above — that
  // FK has no on-delete clause (RESTRICT by default), so it fails loudly
  // here rather than silently orphaning a shared team's commission trail.
  // Same for re_messages.sender_id, re_legal_cases.opened_by, and the
  // other RESTRICT-by-default personal references Task 3's audit flags.
  const { error: deleteErr } = await supabaseRaw.from('users').delete().eq('id', userId);
  if (deleteErr) {
    if (deleteErr.code === '23503') {
      throw conflict(
        'Cannot delete this user: they still have records referenced from a shared workspace '
        + '(a sales rep book with live reservations, sent buyer messages, an opened legal case, or similar). '
        + 'Reassign or resolve those first, or remove them from that workspace instead of hard-deleting the account.'
      );
    }
    throw deleteErr;
  }

  // After the account is gone (audit C1-M6): their profile photo, and the groups
  // they owned. The delete has happened; neither may fail it, and each is reported.
  const avatar = await documentStorage.removeObjectsUnder([`avatars/${userId}/`], { bucket: documentStorage.PUBLIC_ASSETS_BUCKET });
  storageRemoved += avatar.removed;
  storageFailed.push(...avatar.failed.map((f) => `${documentStorage.PUBLIC_ASSETS_BUCKET}:${f}`));

  let groupsDeleted = 0;
  if (groupIds.length) {
    const { data: gone, error: groupDelErr } = await supabaseRaw
      .from('parent_organizations').delete().in('id', groupIds).select('id');
    if (groupDelErr) console.error(`[admin] user ${userId}: could not delete the ${groupIds.length} group(s) they owned:`, groupDelErr.message);
    else groupsDeleted = (gone || []).length;
    await logAdminAction({
      action: 'admin.group_deleted',
      targetUserEmail: user.email,
      summary: `${groupsDeleted} of ${groupIds.length} group(s) deleted with their owner; their branches stay, detached.`,
      metadata: { group_ids: groupIds, deleted: groupsDeleted },
    });
  }
  if (storageFailed.length) {
    // Bucket and folder names are ids, not personal data.
    console.error(`[admin] user ${userId}: ${storageFailed.length} storage folder(s) could not be cleared: ${storageFailed.join(', ')}`);
  }

  // TASK 3 AUDIT FIX (Important #7) — user.email removed from this line.
  // console.log reaches Render's ephemeral, non-access-controlled log
  // retention; a feature built to satisfy a right-to-erasure request must
  // not itself write the erased person's email there. userId is a stable,
  // non-PII identifier and is enough to correlate with the durable records
  // above (re_admin_actions for a wipe, re_audit_log for a shared removal).
  console.log(`[admin] hard-deleted user ${userId}; wiped ${orgsToWipe.length} workspace(s); removed ${storageRemoved} stored file(s)`);
  return {
    deleted_user: user.email,
    workspaces_wiped: orgsToWipe.length,
    storage_removed: storageRemoved,
    storage_failed: storageFailed.length,
    groups_deleted: groupsDeleted,
    // The old personal id became a workspace that stays: the files under it (that
    // workspace's older ones) were kept, and so were its rows if the person was
    // still in a team; scripts/find-stranded-solo-rows.sql shows what is left.
    personal_workspace_kept: convertedIntoStaying,
  };
}

// Every file a wiped workspace stored (audit C1-M6): its tree in the private
// documents bucket, its unit media in the public media bucket, its backups, its
// logo, and its construction photos, which are filed by project. Never throws;
// returns what went and the folders that could not be cleared. ownFolders false
// keeps everything filed under the workspace id itself (see hardDeleteUser).
async function removeWorkspaceStorage(orgId, projectIds, { ownFolders = true } = {}) {
  // Construction photos: the older ones are filed by project alone; newer ones (C2-L3)
  // under the workspace, which the ${orgId}/ prefix below clears — named here too for
  // the case that keeps the workspace's own folders.
  const plan = [[documentStorage.MEDIA_BUCKET, [
    ...projectIds.map((id) => `construction/${id}/`),
    ...(ownFolders ? [] : projectIds.map((id) => `${orgId}/construction/${id}/`)),
  ]]];
  if (ownFolders) {
    plan.push(
      [documentStorage.BUCKET, [`${orgId}/`]],
      [documentStorage.MEDIA_BUCKET, [`${orgId}/`]],
      [env.storage.backupsBucket, [`${orgId}/`]],
      [documentStorage.PUBLIC_ASSETS_BUCKET, [`logos/${orgId}/`]],
    );
  }
  let removed = 0;
  const failed = [];
  for (const [bucket, prefixes] of plan) {
    if (!prefixes.length) continue;
    const result = await documentStorage.removeObjectsUnder(prefixes, { bucket });
    removed += result.removed;
    failed.push(...result.failed.map((f) => `${bucket}:${f}`));
  }
  return { removed, failed };
}

// ── Impersonate ─────────────────────────────────────────────────────────────
// A short-lived token for the WORKSPACE OWNER specifically — not "any member",
// since the point is reproducing what the account owner sees, and a team can
// have several members with different roles that would each see something
// different. `tv` (token_version) is read fresh, so a token minted here still
// respects a lock/removal that happens later the same way every other token
// does (src/middleware/auth.js).
//
// Audit C1-M13 (the user's ruling): the token is MARKED (imp, authService.issueToken)
// and lasts 30 minutes at most — the lifetime comes from authService, which the
// middleware also enforces, so the response and the token cannot drift apart. While
// it is used: every audit entry and session row names the administrator, the app shows
// a banner, and the owner's password, email, 2FA, sign-in methods, sessions and
// ownership cannot be changed (middleware/auth.refuseWhileImpersonating). The owner is
// told by email when it can be delivered, otherwise by an in-app notification.
const IMPERSONATE_TTL_MINUTES = IMPERSONATION_TTL_SECONDS / 60;

async function impersonateWorkspace(orgId) {
  const { data: team, error: teamErr } = await supabaseRaw.from('teams').select('id, owner_id').eq('id', orgId).maybeSingle();
  // A failed read is not "a solo workspace": the owner would be taken to be orgId.
  if (teamErr) throw teamErr;

  const ownerId = team ? team.owner_id : orgId; // no team row → orgId IS the (solo) owner's user id
  if (!ownerId) throw notFound('This workspace has no owner to impersonate.');

  const { data: owner, error } = await supabaseRaw.from('users').select('id, email, token_version').eq('id', ownerId).maybeSingle();
  if (error) throw error;
  if (!owner) throw notFound('Workspace owner not found.');

  const token = issueToken(owner, { impersonation: true });

  // The single most sensitive action this dashboard exposes — minting a
  // working credential indistinguishable from the real owner's own session —
  // previously left no trace anywhere. Written to the workspace's own audit
  // log (not a platform-level one): the owner is exactly who most needs to
  // be able to answer "was I ever impersonated, and when".
  await auditSystem({
    orgId,
    actorKind: 'admin',
    action: 'admin.workspace_impersonated',
    entityType: 'organization',
    entityId: null,
    summary: `Platform admin impersonated workspace owner ${owner.email} for up to ${IMPERSONATE_TTL_MINUTES} minutes.`,
    metadata: { expires_in_seconds: IMPERSONATION_TTL_SECONDS },
  });
  console.log(`[admin] impersonation token issued for workspace ${orgId} (owner ${ownerId})`);

  // AUDIT FIX (AD14) — the audit log entry just above is passive: the owner
  // only ever sees it if they go looking. Someone with ADMIN_SECRET holding
  // a token "indistinguishable from the real owner's own session" (this
  // function's own header, above) is exactly the kind of account access a
  // person should be told about as it happens, not something they might
  // never think to check for. Never lets a failed/unconfigured send turn
  // into a failed impersonation — sendEmail itself already never throws
  // (notificationService.js's own rule), so this is not wrapped further.
  const accessedAt = new Date().toLocaleString('en-GB', {
    day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'Africa/Lagos',
  });
  const emailed = await notify.sendEmail({
    orgId,
    to: owner.email,
    subject: 'Your Archta account was accessed by an administrator',
    html: notify.emailShell({
      heading: 'Administrator access notice',
      intro: `Your account was accessed by an Archta administrator at ${accessedAt} (Africa/Lagos time), `
        + `for up to ${IMPERSONATE_TTL_MINUTES} minutes. Anything they do is recorded in your Log Book as the administrator's, `
        + 'and they cannot change your password, email, two-factor sign-in or ownership. '
        + 'If you were not expecting this, contact support.',
      // Overrides emailShell's default footer ("...on behalf of your
      // property developer") — backwards for this one email: the
      // administrator here is Archta's own platform operator, not this
      // workspace's own staff.
      footer: 'Sent by Archta, the platform operator — not a message from your own workspace or staff.',
    }),
    relatedType: 'organization',
    relatedId: orgId,
  }).catch(() => ({ status: 'failed' }));

  // The user's ruling: email if it can be delivered, otherwise an in-app notice. sendEmail
  // answers 'sent' only when the provider accepted it ('skipped' without a key, 'failed'
  // on a refusal — a sandboxed Resend account refuses every address but its owner's).
  let notice = emailed && emailed.status === 'sent' ? 'email' : null;
  if (!notice) {
    const inApp = await require('./pushService').notify(orgId, [owner.id], {
      title: 'An Archta administrator opened your account',
      body: `At ${accessedAt} (Lagos), for up to ${IMPERSONATE_TTL_MINUTES} minutes. What they do is in your Log Book as the administrator's.`,
      url: '#/logs',
    }).catch(() => ({ logged: 0 }));
    notice = inApp && inApp.logged ? 'in_app' : 'none';
  }

  return { token, user_email: owner.email, expires_in_seconds: IMPERSONATION_TTL_SECONDS, owner_notified_by: notice };
}

// Runs the same generateDailyBrief() jobs/daily.js calls at 07:00, on demand,
// for one workspace — support diagnosing "why does today's brief look wrong"
// without waiting for tomorrow morning. Lazy require: aiBrief.js is a large
// module with its own web of service dependencies, none of which need to be
// loaded for every other admin route that never touches a brief.
async function sendTestBrief(orgId) {
  const [{ data: team }, { data: soloUser }] = await Promise.all([
    supabaseRaw.from('teams').select('id').eq('id', orgId).maybeSingle(),
    supabaseRaw.from('users').select('id').eq('id', orgId).maybeSingle(),
  ]);
  if (!team && !soloUser) throw notFound('Workspace not found.');

  const aiBrief = require('./aiBrief');
  const result = await aiBrief.generateDailyBrief(orgId);

  await auditSystem({
    orgId,
    actorKind: 'admin',
    action: 'admin.test_brief_sent',
    entityType: 'organization',
    entityId: null,
    summary: `Platform admin triggered an immediate brief regeneration (generated_by: ${result.generated_by}).`,
  });

  return { generated_by: result.generated_by, summary: result.summary };
}

// Deletes today's re_ai_briefs row (Africa/Lagos date, the same key
// storeBrief upserts on) for one workspace. Nothing regenerates it
// immediately — the next 07:00 cron run does, same as any other day this
// org never had a cached brief. Useful when a brief was generated before a
// data-affecting fix (a payment correction, a plan restructure) and would
// otherwise sit stale until tomorrow regardless of the underlying numbers
// having already changed.
async function resetBriefCache(orgId) {
  // AUDIT FIX (S3) — same existence check sendTestBrief above already makes.
  // Without it, a typo'd or stale orgId still writes an audit row claiming a
  // cache reset happened for a workspace that was never touched (the delete
  // above simply matches zero rows).
  const [{ data: team }, { data: soloUser }] = await Promise.all([
    supabaseRaw.from('teams').select('id').eq('id', orgId).maybeSingle(),
    supabaseRaw.from('users').select('id').eq('id', orgId).maybeSingle(),
  ]);
  if (!team && !soloUser) throw notFound('Workspace not found.');

  const { lagosToday } = require('./overdueService');
  const { error, count } = await supabaseRaw
    .from('re_ai_briefs')
    .delete({ count: 'exact' })
    .eq('organization_id', orgId)
    .eq('brief_date', lagosToday());
  if (error) throw error;

  await auditSystem({
    orgId,
    actorKind: 'admin',
    action: 'admin.brief_cache_reset',
    entityType: 'organization',
    entityId: null,
    summary: 'Platform admin cleared today\'s cached brief; it will regenerate at the next 07:00 run.',
  });

  return { cleared: Boolean(count) };
}

// ── The portal's "Powered by Archta" line ────────────────────────────────────
// Shown by default. A workspace can read it and cannot write it: this is the only place it
// changes, behind ADMIN_SECRET. A later plan will decide who else may; there is no plan system
// yet, so there is deliberately nothing here that looks like one.
async function setPoweredBy(orgId, show) {
  if (typeof show !== 'boolean') throw badRequest('show_powered_by must be true or false.');
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(orgId))) throw badRequest('Workspace id must be a UUID.');
  const [{ data: team }, { data: soloUser }] = await Promise.all([
    supabaseRaw.from('teams').select('id').eq('id', orgId).maybeSingle(),
    supabaseRaw.from('users').select('id').eq('id', orgId).maybeSingle(),
  ]);
  if (!team && !soloUser) throw notFound('Workspace not found.');

  const { error } = await supabaseRaw
    .from('re_org_settings')
    .upsert({ organization_id: orgId, show_powered_by: show }, { onConflict: 'organization_id' });
  if (error) {
    if (require('./brandingService').isMissingBrandColumn(error)) throw Object.assign(new Error('Migration 119 has not been applied yet.'), { statusCode: 503 });
    throw error;
  }

  // The workspace's own log names the field and nothing else; the platform's record says which way.
  await auditSystem({
    orgId,
    actorKind: 'admin',
    action: 'admin.portal_branding_changed',
    entityType: 're_org_settings',
    entityId: orgId,
    summary: 'Platform admin changed portal branding',
    metadata: { fields: ['show_powered_by'] },
  });
  await logAdminAction({
    action: 'portal_branding_changed',
    targetOrgId: orgId,
    summary: show ? 'Showed "Powered by Archta" on the portal' : 'Hid "Powered by Archta" on the portal',
    metadata: { show_powered_by: show },
  });
  return { show_powered_by: show };
}

// ── Agents ──────────────────────────────────────────────────────────────────
async function agentActionsLog({ orgId, agentName, outcome } = {}) {
  let query = supabaseRaw
    .from('re_agent_actions')
    .select('id, agent_name, organization_id, customer_id, action_type, outcome, created_at')
    .order('created_at', { ascending: false })
    .limit(500);
  if (orgId) query = query.eq('organization_id', orgId);
  if (agentName) query = query.eq('agent_name', agentName);
  if (outcome) query = query.eq('outcome', outcome);

  const { data: rows, error } = await query;
  if (error) throw error;
  if (!rows?.length) return [];

  const orgIds = [...new Set(rows.map((r) => r.organization_id).filter(Boolean))];
  const customerIds = [...new Set(rows.map((r) => r.customer_id).filter(Boolean))];

  const [{ data: teams }, { data: users }, { data: customers }] = await Promise.all([
    orgIds.length ? supabaseRaw.from('teams').select('id, name').in('id', orgIds) : Promise.resolve({ data: [] }),
    orgIds.length ? supabaseRaw.from('users').select('id, full_name, email').in('id', orgIds) : Promise.resolve({ data: [] }),
    customerIds.length ? db.from('re_customers').select('id, full_name').in('id', customerIds) : Promise.resolve({ data: [] }),
  ]);
  const teamById = new Map((teams || []).map((t) => [t.id, t.name]));
  const userById = new Map((users || []).map((u) => [u.id, u.full_name || u.email]));
  const customerById = new Map((customers || []).map((c) => [c.id, c.full_name]));

  return rows.map((r) => ({
    id: r.id,
    agent_name: r.agent_name,
    org_name: teamById.get(r.organization_id) || userById.get(r.organization_id) || r.organization_id,
    customer_name: customerById.get(r.customer_id) || null,
    action_type: r.action_type,
    outcome: r.outcome,
    created_at: r.created_at,
  }));
}

// ── Notifications ───────────────────────────────────────────────────────────
async function notificationStats() {
  // AUDIT FIX (P3) — this used to fetch the `channel` column of the
  // ENTIRE re_notifications table (append-only, retained forever per
  // CLAUDE.md's "Data retention" section) just to bucket counts by channel
  // in JavaScript; grouped in Postgres instead (migrations/068).
  const [{ count: total }, { count: failed }, { data: byChannelRows, error: byChannelErr }, { data: failedRows, error: failedErr }] = await Promise.all([
    supabaseRaw.from('re_notifications').select('id', { count: 'exact', head: true }),
    supabaseRaw.from('re_notifications').select('id', { count: 'exact', head: true }).eq('status', 'failed'),
    supabaseRaw.rpc('admin_notification_counts_by_channel'),
    // TASK 3 FOLLOW-UP FIX — the column is `error` (migrations/003), not
    // `reason`; nothing caught this at write time since supabase-js only
    // reports a bad column name once the query actually runs.
    supabaseRaw.from('re_notifications')
      .select('id, channel, recipient, error, created_at')
      .eq('status', 'failed')
      .order('created_at', { ascending: false })
      .limit(100),
  ]);
  if (byChannelErr) throw byChannelErr;
  if (failedErr) throw failedErr;

  const byType = {};
  for (const row of byChannelRows || []) byType[row.channel] = Number(row.cnt);

  return {
    total_sent: total || 0,
    total_failed: failed || 0,
    failed_rate: total ? Number(((failed || 0) / total * 100).toFixed(2)) : 0,
    by_type: byType,
    recent_failures: failedRows || [],
  };
}

// ── Health ──────────────────────────────────────────────────────────────────
// The scheduled jobs jobs/daily.js records into re_cron_runs. The newest row
// overall is nearly always an hourly one, so on its own it hid a bad morning
// within the hour; each job's own latest run is read separately.
const CRON_JOB_NAMES = ['daily_brief', 'evening_sweep', 'scheduled_messages', 'scheduled_campaigns', 'outright_pay_by', 'sales_velocity_snapshot'];

async function latestCronRuns() {
  const results = await Promise.all(CRON_JOB_NAMES.map((name) =>
    supabaseRaw.from('re_cron_runs').select('*').eq('job_name', name).order('started_at', { ascending: false }).limit(1)));
  const rows = [];
  results.forEach(({ data, error }, i) => {
    if (error) throw error;
    rows.push({ job_name: CRON_JOB_NAMES[i], run: (data && data[0]) || null });
  });
  return rows;
}

// Whether this database is as new as the code (services/schemaGuard.js), looked at afresh: the Health tab
// is the one place an operator is asking, so it never reads the cached verdict. Never throws: Health
// must still draw when the look itself fails.
async function schemaStatus() {
  const env = require('../config/env');
  const base = { enforced: Boolean(env.schemaGuard.enforce), skipped: Boolean(env.schemaGuard.skip) };
  try {
    const s = await require('./schemaGuard').guard().check({ force: true });
    return {
      ...base,
      status: s.status,
      reason: s.reason || null,
      pending: s.pending || [],
      missing: s.missing || [],
      unregistered: (s.unregistered || []).map((f) => f.file),
      newest_file: s.newest_file || null,
      newest_applied: s.newest_applied === undefined ? null : s.newest_applied,
      objects_checked: Boolean(s.objects_checked),
      checked_at: s.checked_at ? new Date(s.checked_at).toISOString() : null,
    };
  } catch (e) {
    return { ...base, status: 'unknown', reason: e && e.message ? e.message : 'could not check', pending: [], missing: [], unregistered: [], objects_checked: false };
  }
}

async function health() {
  const [{ data: lastRun }, { count: openaiCalls }, { count: failedWebhooks }, migrations, cronJobs, storage, schema] = await Promise.all([
    supabaseRaw.from('re_cron_runs').select('*').order('started_at', { ascending: false }).limit(1),
    supabaseRaw.from('re_agent_actions').select('id', { count: 'exact', head: true }).gte('created_at', startOfMonth()),
    supabaseRaw.from('re_notifications').select('id', { count: 'exact', head: true })
      .eq('status', 'failed').gte('created_at', sevenDaysAgo()),
    migrationStatus(),
    latestCronRuns(),
    require('./documentStorage').storageStatus(),
    schemaStatus(),
  ]);

  return {
    // Is the database as new as the code, and if not, which migrations and which objects.
    schema,
    last_cron_run: lastRun?.[0] || null,
    cron_jobs: cronJobs,
    // Whether the jobs are REGISTERED in this process (running / off (RE_DISABLE_CRON) / not started)
    // and which schedules are, not just the switch (jobs/jobsState.js). Per instance.
    jobs_state: require('../jobs/jobsState').snapshot(),
    openai_calls_this_month: openaiCalls || 0,
    failed_webhooks_7d: failedWebhooks || 0,
    migrations,
    storage,
    // Audit C1-M11: unhandled rejections this process has survived since it started
    // (each is also in the error feed, as "PROCESS unhandledRejection"). Per instance.
    process: require('../utils/processGuards').snapshot(),
    // Audit C2-L11: whether the OpenAI model named by OPENAI_BRIEF_MODEL is one the key
    // can use, as checked at startup (POST /admin/ai-model-check checks again).
    ai_model: require('./aiModelCheck').status(),
    // Would this server's CORS rule refuse the app's own address (APP_URL)? (originGuard.js)
    app_url: require('./originGuard').appUrlStatus(),
  };
}

// Reads which migration files exist on disk and cross-references them
// against schema_migrations (migrations/082) — every migration from 001
// onward ends with `insert into schema_migrations values ('NNN_name.sql')
// on conflict do nothing`, so a file's row exists here the moment it has
// actually been pasted into the Supabase SQL editor and run. This replaced
// a hand-maintained map from file prefix to the table it creates
// (MIGRATION_CHECKPOINTS): that map required a new entry every time a
// migration added a table, went stale twice in practice (once caught and
// patched, once not — 073 through 081 shipped with no entry and read as
// "not applied" regardless of the database's real state), and would keep
// going stale by the same mechanism forever. A straight ledger lookup has
// nothing to fall behind.
//
// A database that has not yet run 082 (or the updated 001, which also
// creates schema_migrations — see that file's own header) has no ledger
// table at all; that read is treated as "nothing registered yet" rather
// than thrown, so the Health tab still renders instead of 500ing on a
// database mid-upgrade.
async function migrationStatus() {
  const fs = require('fs');
  const path = require('path');
  const dir = path.join(__dirname, '..', '..', 'migrations');
  let files = [];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
  } catch {
    return [];
  }

  const { data: rows, error } = await supabaseRaw.from('schema_migrations').select('filename');
  // 42P01 = undefined_table, the raw Postgres code. PGRST205 is PostgREST's
  // OWN code for the same situation ("Could not find the table ... in the
  // schema cache") — a plain .from().select() through Supabase's REST layer
  // surfaces this one, not 42P01, when the table genuinely does not exist
  // yet (or exists but PostgREST's schema cache has not reloaded since it
  // was created) — confirmed against a real Supabase project that had not
  // yet run 082. Either way: this database hasn't run 082/updated-001 yet.
  if (error && error.code !== '42P01' && error.code !== 'PGRST205') throw error;

  const applied = new Set((rows || []).map((r) => r.filename));
  return files.map((file) => ({ file, applied: applied.has(file) }));
}

// AUDIT FIX (AD7) — a real build identifier in the sidebar instead of a
// static "Archta Admin" label. process.env.npm_package_version is what npm
// sets when a script is launched via `npm start`/`npm run` (true for local
// dev — CLAUDE.md's own `npm start`) — but render.yaml's startCommand is
// `node server.js` directly, which npm never wraps, so that variable is
// unset in the one environment this label most needs to be right in.
// Falling back to reading package.json's own "version" field directly means
// the sidebar shows a real number either way, not a blank.
function version() {
  let pkgVersion = null;
  try {
    pkgVersion = require('../../package.json').version || null;
  } catch {
    pkgVersion = null;
  }
  return { version: process.env.npm_package_version || pkgVersion || 'unknown' };
}

// ── SECTION 21 — Archta's own subscription revenue ──────────────────────────
// NOT developer customer revenue — that is the rest of this product
// (re_payments, collected installments). This is what a WORKSPACE pays
// Archta, tracked in re_subscriptions (migrations/052), a platform-wide
// table this file is the only reader of.
async function revenue() {
  const today = lagosToday();
  const thisMonth = monthStartOfDate(today);
  const monthStartIso = lagosDayStartInstant(thisMonth);

  // The twelve Lagos months ending with this one, each as the instants it spans.
  const monthStarts = [];
  for (let i = 11; i >= 0; i -= 1) {
    const [y, m] = thisMonth.split('-').map(Number);
    const d = new Date(Date.UTC(y, m - 1 - i, 1));
    const next = new Date(Date.UTC(y, m - i, 1));
    const key = (x) => `${x.getUTCFullYear()}-${String(x.getUTCMonth() + 1).padStart(2, '0')}`;
    monthStarts.push({ month: key(d), start: lagosDayStartInstant(`${key(d)}-01`), end: lagosDayStartInstant(`${key(next)}-01`) });
  }

  const [{ data: current, error: currentErr }, { data: atMonthStart, error: startErr }, { data: history, error: historyErr }] = await Promise.all([
    // Every current subscription, with what the status rules need (a pilot or a lapsed
    // workspace is not "paying" — see planRules.computeRevenue).
    supabaseRaw.from('re_subscriptions')
      .select('organization_id, plan, monthly_amount, status, renewal_date, grace_until, founding_lock').is('ended_at', null),
    // "Active at the start of this month" — the baseline churn and growth both read, so the
    // two numbers describe the same moment.
    supabaseRaw.from('re_subscriptions').select('organization_id, plan, monthly_amount')
      .lt('started_at', monthStartIso)
      .or(`ended_at.is.null,ended_at.gte.${monthStartIso}`),
    // Every subscription period there has ever been, for the 12-month trend — cheaper to read
    // once and bucket in memory than twelve range queries.
    supabaseRaw.from('re_subscriptions').select('plan, monthly_amount, started_at, ended_at'),
  ]);
  // A database that has not run migrations/120 has none of the status / renewal columns. The
  // Revenue tab must not 500 for that (found on staging): fall back to what 052 holds — every
  // current row is "active", and the two retired plan names (founder, scale) read as growth, the
  // same conversion 120 makes. MRR is then what it was before plans existed.
  const missing = (err) => err && require('./entitlements').isMissingSchema(err);
  if (missing(currentErr) || missing(startErr) || missing(historyErr)) {
    const legacy = (rows) => (rows || []).map((r) => ({ ...r, plan: r.plan === 'founder' || r.plan === 'scale' ? 'growth' : r.plan }));
    const [cur, start, hist] = await Promise.all([
      supabaseRaw.from('re_subscriptions').select('organization_id, plan, monthly_amount').is('ended_at', null),
      supabaseRaw.from('re_subscriptions').select('organization_id, plan, monthly_amount')
        .lt('started_at', monthStartIso).or(`ended_at.is.null,ended_at.gte.${monthStartIso}`),
      supabaseRaw.from('re_subscriptions').select('plan, monthly_amount, started_at, ended_at'),
    ]);
    for (const r of [cur, start, hist]) if (r.error) throw r.error;
    return planRules.computeRevenue({ current: legacy(cur.data), atMonthStart: legacy(start.data), history: legacy(hist.data), today, monthStarts });
  }
  if (currentErr) throw currentErr;
  if (startErr) throw startErr;
  if (historyErr) throw historyErr;

  return planRules.computeRevenue({ current, atMonthStart, history, today, monthStarts });
}

// ── SECTION 22 — feature usage across every workspace ───────────────────────
// re_feature_events (migrations/053) is one row per (org, feature, day),
// written by featureUsageService.track() from ten call sites across the
// product. This is the only reader — everything here is aggregation, no
// write.
async function featureUsage() {
  const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

  const { data: rows, error } = await supabaseRaw
    .from('re_feature_events')
    .select('organization_id, feature, count')
    .gte('date', since);
  if (error) throw error;

  const byFeature = {};
  const byOrg = new Map();
  for (const row of rows || []) {
    byFeature[row.feature] = (byFeature[row.feature] || 0) + row.count;
    if (!byOrg.has(row.organization_id)) byOrg.set(row.organization_id, {});
    const orgFeatures = byOrg.get(row.organization_id);
    orgFeatures[row.feature] = (orgFeatures[row.feature] || 0) + row.count;
  }

  const orgIds = [...byOrg.keys()];
  const [{ data: teams }, { data: users }] = await Promise.all([
    orgIds.length ? supabaseRaw.from('teams').select('id, name').in('id', orgIds) : Promise.resolve({ data: [] }),
    orgIds.length ? supabaseRaw.from('users').select('id, full_name, email').in('id', orgIds) : Promise.resolve({ data: [] }),
  ]);
  const teamById = new Map((teams || []).map((t) => [t.id, t.name]));
  const userById = new Map((users || []).map((u) => [u.id, u.full_name || u.email]));

  // Solo workspaces (no teams row) have their own id as organization_id —
  // same fallback listWorkspaces above already relies on.
  const workspaces = orgIds
    .map((orgId) => {
      const features = byOrg.get(orgId);
      const total = Object.values(features).reduce((sum, n) => sum + n, 0);
      return {
        organization_id: orgId,
        name: teamById.get(orgId) || userById.get(orgId) || orgId,
        features,
        total,
      };
    })
    .sort((a, b) => b.total - a.total);

  return {
    since,
    features: featureUsageService.FEATURES,
    by_feature: byFeature,
    workspaces,
  };
}

module.exports = {
  schemaStatus,
  overview,
  listWorkspaces,
  listUsers,
  resetUserPassword,
  hardDeleteUser,
  removeWorkspaceStorage,
  impersonateWorkspace,
  sendTestBrief,
  resetBriefCache,
  setPoweredBy,
  agentActionsLog,
  notificationStats,
  health,
  migrationStatus,
  logAdminAction,
  revenue,
  featureUsage,
  version,
  MIN_PASSWORD_LENGTH,
  badRequest,
  notFound,
};
