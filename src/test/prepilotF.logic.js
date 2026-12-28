// prepilotF.logic.js — fixes from the pre-pilot audit, Phase 3, Batch F (plans, money
// consistency, data).
//
// Called from logic.test.js with that file's own test helpers, so it counts in the
// same totals. Offline: in-memory fakes stand in for Supabase, and `fetch` is never
// reached. The SQL half (migration 131) is proven in schema.test.js ("131").
'use strict';
const { loadMutant } = require('./prepilotB.logic');
const { fakeDb, withEnv } = require('./prepilotD.logic');

const failure = (p) => Promise.resolve(p).then(() => null, (e) => e);

// A real Express app on an ephemeral local port, with the caller's workspace context set the
// way authenticate → orgContext would. Local only (127.0.0.1).
async function serveRouter(mount, router, ctx, fn) {
  const express = require('express');
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { Object.assign(req, { headers: { ...req.headers } }, ctx()); next(); });
  app.use(mount, router);
  app.use((err, _req, res, _next) => res.status(err.statusCode || 500).json({ error: err.message, code: err.planDenial?.code }));
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const port = server.address().port;
  // node:http with no pooled agent, not fetch: fetch keeps sockets alive in its own pool, and on
  // Windows a process.exit while one of them is still closing aborts in libuv
  // ("!(handle->flags & UV_HANDLE_CLOSING)"). One connection per request, closed with it.
  const http = require('http');
  const call = (method, url, body) => new Promise((resolve, reject) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const req = http.request({ host: '127.0.0.1', port, path: url, method, agent: false,
      headers: payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {} }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { text += c; });
      res.on('end', () => { let json = null; try { json = JSON.parse(text); } catch (_) { /* not JSON */ } resolve({ status: res.statusCode, body: json }); });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
  try { return await fn(call); } finally { await new Promise((r) => server.close(r)); }
}

async function run(helpers) {
  await runGroupControlTests(helpers);
  await runGroupPlanTests(helpers);
  await runAtomicLimitTests(helpers);
  await runTaskAssigneeTests(helpers);
  await runLagosAndKoboTests(helpers);
  await runReplacedFilesTests(helpers);
  await runExportAndTwoFactorTests(helpers);
  await runQuietHoursTests(helpers);
}

// ── Items 10 and 11: group branch control (C1-M12) and the group's plan (C1-L3) ──────
const G = 'group-1';
const U1 = 'user-group-owner';     // owns the group; owned both branches once
const U2 = 'user-new-owner';       // T2's owner since its ownership moved
const V = 'user-viewer';           // holds read grants on both branches
const T1 = 'team-still-owned';
const T2 = 'team-moved';
const T3 = 'team-solo';

function groupTables() {
  return {
    parent_organizations: [{ id: G, name: 'Group', owner_id: U1, created_at: '2026-01-01' }],
    teams: [
      { id: T1, name: 'Branch One', parent_organization_id: G },
      { id: T2, name: 'Branch Two', parent_organization_id: G },
      { id: T3, name: 'Solo', parent_organization_id: null },
    ],
    team_members: [
      { id: 'm1', team_id: T1, user_id: U1, role: 'owner', status: 'active' },
      // re_transfer_workspace_owner: the new owner promoted, the old one demoted.
      { id: 'm2', team_id: T2, user_id: U2, role: 'owner', status: 'active' },
      { id: 'm3', team_id: T2, user_id: U1, role: 'sales_director', status: 'active' },
      { id: 'm4', team_id: T3, user_id: U1, role: 'owner', status: 'active' },
    ],
    re_branch_access_grants: [
      // fakeDb returns whole rows, so the PostgREST embeds are stored on the row.
      { id: 'g1', group_id: G, team_id: T1, user_id: V, status: 'active', created_at: '2026-02-01',
        teams: { id: T1, name: 'Branch One', parent_organization_id: G }, parent_organizations: { name: 'Group', owner_id: U1 } },
      { id: 'g2', group_id: G, team_id: T2, user_id: V, status: 'active', created_at: '2026-02-01',
        teams: { id: T2, name: 'Branch Two', parent_organization_id: G }, parent_organizations: { name: 'Group', owner_id: U1 } },
      { id: 'g3', group_id: G, team_id: T2, status: 'invited', invited_email: 'x@example.com',
        invite_expires_at: '2999-01-01T00:00:00Z', created_at: '2026-02-02' },
    ],
    re_units: [], re_reservations: [], re_payments: [], re_customers: [],
  };
}

// Plans by workspace id: the ids in `allowed` have group dashboards, the rest are refused.
async function withPlans(allowed, fn) {
  const ent = require('../services/entitlements');
  const saved = ent.checkFeature;
  const asked = [];
  ent.checkFeature = async (orgId, feature) => {
    asked.push(orgId);
    return allowed.includes(orgId)
      ? { allowed: true, feature }
      : { allowed: false, code: 'plan_feature_locked', reason: 'plan', feature, plan: 'starter', required_plan: 'enterprise', message: 'This needs the Enterprise plan.' };
  };
  try { return await fn(asked); } finally { ent.checkFeature = saved; }
}

async function runGroupControlTests({ assert, testAsync, section }) {
  section('Pre-pilot F item 10 — a group owner loses a branch the moment its ownership moves (C1-M12)');
  const group = require('../services/groupService');
  const everyone = [T1, T2, T3];

  await testAsync('managing a branch (invite, managers): the branch they still own works; the moved one is "not found"', async () => {
    const db = fakeDb(groupTables());
    await withEnv({ db }, async () => {
      assert.strictEqual((await group.assertOwnsBranch(U1, T1)).id, T1);
      const err = await failure(group.assertOwnsBranch(U1, T2));
      assert.ok(err && err.statusCode === 404 && /Branch not found/.test(err.message), String(err && err.message));
    });
  });

  await testAsync('granting read access to the moved branch is refused before anything is written', async () => {
    const db = fakeDb(groupTables());
    await withEnv({ db }, async () => withPlans(everyone, async () => {
      const err = await failure(group.grantBranchAccess(U1, T2, { userId: V }));
      assert.ok(err && err.statusCode === 404, String(err && err.message));
      assert.strictEqual(db.calls.inserts.length + db.calls.updates.length, 0);
    }));
  });

  await testAsync('revoking a grant or withdrawing an invitation on the moved branch: refused, nothing changes', async () => {
    const db = fakeDb(groupTables());
    await withEnv({ db }, async () => {
      assert.strictEqual((await failure(group.revokeBranchAccess(U1, T2, V))).statusCode, 404);
      assert.strictEqual((await failure(group.revokeInvitation(U1, 'g3'))).statusCode, 404);
      assert.strictEqual(db.calls.updates.length, 0);
    });
  });

  await testAsync('the group dashboard shows only the branch the owner still owns', async () => {
    const db = fakeDb(groupTables());
    await withEnv({ db }, async () => withPlans(everyone, async () => {
      const d = await group.getDashboard(U1);
      assert.deepStrictEqual(d.branches.map((b) => b.branch_id), [T1]);
      assert.strictEqual(d.totals.branches, 1);
    }));
  });

  await testAsync('read grants the old group owner gave stop counting on the moved branch; the other still works', async () => {
    const db = fakeDb(groupTables());
    await withEnv({ db }, async () => withPlans(everyone, async () => {
      assert.deepStrictEqual((await group.getBranchesGrantedTo(V)).map((b) => b.team_id), [T1]);
      const d = await group.getDashboard(V);
      assert.strictEqual(d.is_branch_viewer, true);
      assert.deepStrictEqual(d.branches.map((b) => b.branch_id), [T1]);
    }));
  });

  await testAsync('the owner\'s grant list leaves out the moved branch', async () => {
    const db = fakeDb(groupTables());
    await withEnv({ db }, async () => {
      const list = await group.listBranchGrants(U1);
      assert.ok(list.length > 0 && list.every((g) => g.team_id === T1), JSON.stringify(list.map((g) => g.team_id)));
    });
  });

  await testAsync('a waiting access link for the moved branch reads "withdrawn" and cannot be accepted', async () => {
    const db = fakeDb(groupTables());
    await withEnv({ db }, async () => {
      const d = await group.describeGrant(db.tables.re_branch_access_grants.find((g) => g.id === 'g3'));
      assert.strictEqual(d.valid, false);
      assert.strictEqual(d.reason, 'withdrawn');
    });
  });

  await testAsync('the NEW branch owner can take the branch out of the group; the old group owner cannot', async () => {
    const db = fakeDb(groupTables());
    await withEnv({ db }, async () => {
      assert.strictEqual((await failure(group.detachBranch(U1, T2))).statusCode, 404);
      assert.strictEqual(db.tables.teams.find((t) => t.id === T2).parent_organization_id, G);
      const out = await group.detachBranch(U2, T2);
      assert.strictEqual(out.parent_organization_id, null);
      assert.strictEqual(db.tables.teams.find((t) => t.id === T2).parent_organization_id, null);
    });
  });

  await testAsync('a group owner who still owns the branch can still detach it (unchanged)', async () => {
    const db = fakeDb(groupTables());
    await withEnv({ db }, async () => {
      assert.strictEqual((await group.detachBranch(U1, T1)).parent_organization_id, null);
    });
  });

  await testAsync('a removed owner (membership no longer active) has lost the branch too', async () => {
    const tables = groupTables();
    tables.team_members.find((m) => m.id === 'm1').status = 'removed';
    const db = fakeDb(tables);
    await withEnv({ db }, async () => {
      assert.strictEqual((await failure(group.assertOwnsBranch(U1, T1))).statusCode, 404);
    });
  });

  await testAsync('a failed membership read is an error, never "still owns it" or "owns nothing"', async () => {
    const db = fakeDb(groupTables(), { fail: (t) => (t === 'team_members' ? { message: 'boom' } : null) });
    await withEnv({ db }, async () => {
      const err = await failure(group.assertOwnsBranch(U1, T1));
      assert.ok(err && err.message === 'boom', String(err && err.message));
      assert.strictEqual((await failure(group.getDashboard(U1))).message, 'boom');
    });
  });

  await testAsync('mutation: without the branch-ownership check, the moved branch is reachable again (the tests catch it)', async () => {
    const mutant = loadMutant('../services/groupService',
      '  if (!(await ownsBranchNow(userId, teamId))) throw fail(notFound, 404);\n', '');
    const db = fakeDb(groupTables());
    await withEnv({ db }, async () => {
      assert.strictEqual((await mutant.assertOwnsBranch(U1, T2)).id, T2);
    });
  });
}

async function runGroupPlanTests({ assert, testAsync, section }) {
  section('Pre-pilot F item 11 — the group dashboard uses the group\'s plan, not the selected workspace\'s (C1-L3)');
  const group = require('../services/groupService');

  await testAsync('one Enterprise branch covers the group: the dashboard opens, whatever workspace is selected', async () => {
    const db = fakeDb(groupTables());
    await withEnv({ db }, async () => withPlans([T1], async (asked) => {
      const d = await group.getDashboard(U1);
      assert.deepStrictEqual(d.branches.map((b) => b.branch_id), [T1]);
      assert.ok(!asked.includes(T3), 'a workspace outside the group was consulted');
    }));
  });

  await testAsync('no branch of the group has the feature: a 403 plan refusal with its code', async () => {
    const db = fakeDb(groupTables());
    await withEnv({ db }, async () => withPlans([T3], async () => {
      const err = await failure(group.getDashboard(U1));
      assert.ok(err && err.statusCode === 403 && err.planDenial && err.planDenial.code === 'plan_feature_locked', String(err && err.message));
    }));
  });

  await testAsync('a branch the owner no longer owns does not license the group', async () => {
    const db = fakeDb(groupTables());
    await withEnv({ db }, async () => withPlans([T2], async () => {
      assert.strictEqual((await failure(group.getDashboard(U1))).statusCode, 403);
    }));
  });

  await testAsync('a viewer\'s dashboard follows the group\'s plan too', async () => {
    const db = fakeDb(groupTables());
    await withEnv({ db }, async () => {
      await withPlans([T1], async () => { assert.deepStrictEqual((await group.getDashboard(V)).branches.map((b) => b.branch_id), [T1]); });
      await withPlans([], async () => { assert.strictEqual((await failure(group.getDashboard(V))).statusCode, 403); });
    });
  });

  await testAsync('granting access checks the group\'s plan: refused (403) without it, nothing written', async () => {
    const db = fakeDb(groupTables());
    await withEnv({ db }, async () => withPlans([T3], async () => {
      const err = await failure(group.grantBranchAccess(U1, T1, { userId: V }));
      assert.ok(err && err.statusCode === 403, String(err && err.message));
      assert.strictEqual(db.calls.inserts.length + db.calls.updates.length, 0);
    }));
  });

  await testAsync('attaching the first branch to a new group: the joining workspace\'s plan counts', async () => {
    const tables = groupTables();
    tables.parent_organizations.push({ id: 'group-new', name: 'New', owner_id: U1 });
    const db = fakeDb(tables);
    await withEnv({ db }, async () => {
      await withPlans([], async () => {
        assert.strictEqual((await failure(group.attachBranch(U1, 'group-new', T3))).statusCode, 403);
        assert.strictEqual(db.tables.teams.find((t) => t.id === T3).parent_organization_id, null);
      });
      await withPlans([T3], async () => {
        assert.strictEqual((await group.attachBranch(U1, 'group-new', T3)).parent_organization_id, 'group-new');
      });
    });
  });

  await testAsync('the route no longer asks the selected workspace\'s plan for the dashboard', async () => {
    const fs = require('fs');
    const src = fs.readFileSync(require.resolve('../routes/group'), 'utf8');
    assert.ok(!/assertFeature\(req\.orgId, 'groupDashboards'/.test(src));
    for (const route of ["'/branches'", "'/branches/:teamId/access'", "'/branches/:teamId/invite'", "'/branches/:teamId/managers/:memberId'"]) {
      const line = src.split('\n').find((l) => l.includes(`router.`) && l.includes(route + ','));
      assert.ok(line && !line.includes('requireFeature'), `${route} still gated on the selected workspace`);
    }
  });
}

// ── Item 12: plan limits enforced atomically (C1-L4, migrations/131) ─────────────────
const ORG = 'org-limits';
const starter = (overrides) => ({
  id: 's-131', organization_id: ORG, plan: 'starter', billing_period: 'monthly', period_amount: 90000, monthly_amount: 90000,
  status: 'active', renewal_date: '2999-01-10', grace_until: null, founding_lock: false, locked_amount: null,
  limit_overrides: overrides, feature_overrides: {}, started_at: '2026-11-01T00:00:00Z', ended_at: null,
});

async function runAtomicLimitTests({ assert, testAsync, test, section }) {
  section('Pre-pilot F item 12 — plan limits counted and written under one database lock (C1-L4)');
  const fs = require('fs');
  const path = require('path');
  const ent = require('../services/entitlements');
  const fresh = () => ent.invalidate();

  await testAsync('the write goes through re_plan_write with the policy\'s ceiling, and returns the rows written', async () => {
    fresh();
    const seen = [];
    const db = fakeDb({ re_subscriptions: [starter({ buyers: 5 })], re_customers: [] }, { rpc: {
      re_plan_usage: () => 2,
      re_plan_write: (args) => { seen.push(args); return args.p_rows.map((r, i) => ({ id: `c${i}`, ...r })); },
    } });
    await withEnv({ db }, async () => {
      const out = await ent.writeWithinLimit(ORG, 'buyers', { rows: [{ organization_id: ORG, full_name: 'A' }], fallback: () => { throw new Error('no fallback after 131'); } });
      assert.strictEqual(out.error, null);
      assert.deepStrictEqual(out.data.map((r) => r.full_name), ['A']);
      assert.deepStrictEqual([seen[0].p_org, seen[0].p_key, seen[0].p_max, seen[0].p_adding, seen[0].p_update_id], [ORG, 'buyers', 5, 1, null]);
    });
  });

  await testAsync('the database refusing (another request got there first) is the usual plan 403, with the database\'s numbers', async () => {
    fresh();
    const db = fakeDb({ re_subscriptions: [starter({ buyers: 5 })], re_customers: [] }, { rpc: {
      re_plan_usage: () => 4,   // the policy saw room for one…
      re_plan_write: () => { throw { code: 'P0001', message: 'PLAN_LIMIT_REACHED', details: JSON.stringify({ used: 5, max: 5, limit: 'buyers' }) }; },
    } });
    await withEnv({ db }, async () => {
      const err = await failure(ent.writeWithinLimit(ORG, 'buyers', { rows: [{ organization_id: ORG, full_name: 'Late' }] }));
      assert.ok(err && err.statusCode === 403 && err.planDenial, String(err && err.message));
      assert.deepStrictEqual([err.planDenial.code, err.planDenial.limit, err.planDenial.used, err.planDenial.max], ['plan_limit_reached', 'buyers', 5, 5]);
      assert.ok(/limit of 5|up to 5/.test(err.message), err.message);
    });
  });

  await testAsync('the policy refusing never reaches the database', async () => {
    fresh();
    const db = fakeDb({ re_subscriptions: [starter({ projects: 1 })], re_projects: [] }, { rpc: { re_plan_usage: () => 1, re_plan_write: () => { throw new Error('must not be called'); } } });
    await withEnv({ db }, async () => {
      const err = await failure(ent.writeWithinLimit(ORG, 'projects', { rows: [{ organization_id: ORG, name: 'P' }] }));
      assert.ok(err && err.planDenial && err.planDenial.code === 'plan_limit_reached', String(err && err.message));
      assert.ok(!db.calls.rpc.includes('re_plan_write'));
    });
  });

  await testAsync('pilot (no ceiling): written with p_max null; a batch passes how many it adds', async () => {
    fresh();
    const seen = [];
    const db = fakeDb({ re_subscriptions: [] }, { rpc: { re_plan_write: (args) => { seen.push(args); return args.p_rows; } } });
    await withEnv({ db }, async () => {
      await ent.writeWithinLimit(ORG, 'buyers', { rows: [{ organization_id: ORG }, { organization_id: ORG }], batch: true });
      assert.deepStrictEqual([seen[0].p_max, seen[0].p_adding], [null, 2]);
    });
  });

  await testAsync('an update (a seat taken back) passes its row id and counts as one', async () => {
    fresh();
    const seen = [];
    const db = fakeDb({ re_subscriptions: [starter({ staff: 4 })], team_members: [] }, { rpc: { re_plan_usage: () => 2, re_plan_write: (args) => { seen.push(args); return [{ id: 'm1', status: 'active' }]; } } });
    await withEnv({ db }, async () => {
      const out = await ent.writeWithinLimit(ORG, 'staff', { rows: [{ status: 'active' }], updateId: 'm1' });
      assert.deepStrictEqual([seen[0].p_update_id, seen[0].p_adding, out.data[0].id], ['m1', 1, 'm1']);
    });
  });

  await testAsync('before migrations/131 (no function): the old write runs, after the same policy check', async () => {
    fresh();
    let fellBack = 0;
    const db = fakeDb({ re_subscriptions: [starter({ buyers: 5 })], re_customers: [{ id: 'x', organization_id: ORG }] });
    await withEnv({ db }, async () => {
      const out = await ent.writeWithinLimit(ORG, 'buyers', { rows: [{ organization_id: ORG }], fallback: async () => { fellBack += 1; return { data: [{ id: 'old' }], error: null }; } });
      assert.deepStrictEqual([fellBack, out.data[0].id], [1, 'old']);
    });
  });

  await testAsync('any other database error comes back as { error }, for the caller to throw — never swallowed, never a fallback', async () => {
    fresh();
    const db = fakeDb({ re_subscriptions: [] }, { rpc: { re_plan_write: () => { throw { code: '23505', message: 'duplicate key' }; } } });
    await withEnv({ db }, async () => {
      const out = await ent.writeWithinLimit(ORG, 'buyers', { rows: [{ organization_id: ORG }], fallback: () => { throw new Error('wrong path'); } });
      assert.strictEqual(out.error.code, '23505');
    });
  });

  await testAsync('usage is the database\'s count once 131 is there (one definition), the old count before', async () => {
    fresh();
    const withFn = fakeDb({ re_customers: [{ id: 'a', organization_id: ORG }] }, { rpc: { re_plan_usage: (a) => ({ buyers: 7, staff: 3, projects: 2 }[a.p_key]) } });
    await withEnv({ db: withFn }, async () => { assert.deepStrictEqual(await ent.usageFor(ORG), { buyers: 7, staff: 3, projects: 2 }); });
    const without = fakeDb({ re_customers: [{ id: 'a', organization_id: ORG }, { id: 'b', organization_id: ORG }], re_projects: [], team_members: [] });
    await withEnv({ db: without }, async () => { assert.deepStrictEqual(await ent.usageFor(ORG), { buyers: 2, staff: 1, projects: 0 }); });
  });

  await testAsync('a failed usage read is an error, never "0 used"', async () => {
    fresh();
    const db = fakeDb({}, { rpc: { re_plan_usage: () => { throw { code: '57014', message: 'timeout' }; } } });
    await withEnv({ db }, async () => { assert.strictEqual((await failure(ent.usageFor(ORG))).message, 'timeout'); });
  });

  test('every place that adds a buyer, a project or a staff seat writes through the lock', () => {
    const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
    const sites = [
      ['routes/customers.js', /writeWithinLimit\(req\.orgId, 'buyers', \{\s*rows, batch: true, verdict: room/],
      ['routes/customers.js', /writeWithinLimit\(req\.orgId, 'buyers', \{\s*rows: \[row\]/],
      ['routes/imports.js', /writeWithinLimit\(req\.orgId, 'buyers', \{\s*rows: \[buyer\], adding: 1, verdict: buyerRoom/],
      ['routes/projects.js', /writeWithinLimit\(req\.orgId, 'projects'/],
      ['services/inviteService.js', /writeWithinLimit\(orgId, 'staff'/],
      ['routes/settings.js', /writeWithinLimit\(req\.orgId, 'staff'/],
    ];
    for (const [file, pattern] of sites) assert.ok(pattern.test(read(file)), `${file} does not write through the lock`);
    // …and no bare insert into a limited table is left in those routes.
    assert.ok(!/from\('re_customers'\)\s*\.insert\(\{\s*organization_id: req\.orgId,\s*full_name,/.test(read('routes/customers.js')));
    assert.ok(!/from\('re_projects'\)\s*\.insert\(/.test(read('routes/projects.js').replace(/fallback: async \(\) => \{[^}]*\}/g, '')));
  });
}

// ── Item 14: a task's assignee must be in the workspace (C1-L8) ──────────────────────
async function runTaskAssigneeTests({ assert, testAsync, section }) {
  section('Pre-pilot F item 14 — tasks.assigned_to must be a member of the workspace (C1-L8)');
  const { isActiveMember } = require('../services/inviteService');
  const TEAM = '11111111-1111-4111-8111-111111111111';
  const OTHER = '22222222-2222-4222-8222-222222222222';
  const ME = '33333333-3333-4333-8333-333333333333';
  const REP = '44444444-4444-4444-8444-444444444444';
  const GONE = '55555555-5555-4555-8555-555555555555';
  const STRANGER = '66666666-6666-4666-8666-666666666666';   // B's owner, in Phase 1's live test
  const tables = () => ({
    team_members: [
      { id: 'a', team_id: TEAM, user_id: ME, role: 'owner', status: 'active' },
      { id: 'b', team_id: TEAM, user_id: REP, role: 'sales_rep', status: 'active' },
      { id: 'c', team_id: TEAM, user_id: GONE, role: 'sales_rep', status: 'removed' },
      { id: 'd', team_id: TEAM, user_id: null, invited_email: 'w@example.com', role: 'sales_rep', status: 'invited' },
      { id: 'e', team_id: OTHER, user_id: STRANGER, role: 'owner', status: 'active' },
    ],
    re_tasks: [], re_audit_log: [],
  });

  await testAsync('who counts as a member: active members and a solo workspace\'s owner; not removed, invited, other workspaces, or junk', async () => {
    const db = fakeDb(tables());
    await withEnv({ db }, async () => {
      assert.strictEqual(await isActiveMember(TEAM, ME), true);
      assert.strictEqual(await isActiveMember(TEAM, REP), true);
      assert.strictEqual(await isActiveMember(TEAM, GONE), false);
      assert.strictEqual(await isActiveMember(TEAM, STRANGER), false);
      assert.strictEqual(await isActiveMember(TEAM, 'not-a-uuid'), false);
      assert.strictEqual(await isActiveMember(ME, ME), true, 'a solo workspace (its id is the owner\'s) — no team_members row');
      assert.strictEqual(await isActiveMember(ME, REP), false, 'nobody else is in a solo workspace');
    });
  });

  await testAsync('a failed membership read is an error, never "yes"', async () => {
    const db = fakeDb(tables(), { fail: (t) => (t === 'team_members' ? { message: 'boom' } : null) });
    await withEnv({ db }, async () => { assert.strictEqual((await failure(isActiveMember(TEAM, REP))).message, 'boom'); });
  });

  await testAsync('POST /tasks: another workspace\'s owner is refused (400) and nothing is written; a member and no assignee work', async () => {
    const db = fakeDb(tables());
    await withEnv({ db }, async () => {
      await serveRouter('/tasks', require('../routes/tasks'), () => ({ orgId: TEAM, userId: ME, orgRole: 'owner', user: { id: ME, email: 'me@example.com' } }), async (call) => {
        const stranger = await call('POST', '/tasks', { title: 'Call the bank', assigned_to: STRANGER });
        assert.strictEqual(stranger.status, 400, JSON.stringify(stranger.body));
        assert.match(stranger.body.error, /not a member of this workspace/);
        const removed = await call('POST', '/tasks', { title: 'x', assigned_to: GONE });
        assert.strictEqual(removed.status, 400);
        assert.strictEqual(db.tables.re_tasks.length, 0);
        const ok = await call('POST', '/tasks', { title: 'Call the bank', assigned_to: REP });
        assert.strictEqual(ok.status, 201, JSON.stringify(ok.body));
        assert.strictEqual(db.tables.re_tasks[0].assigned_to, REP);
        const none = await call('POST', '/tasks', { title: 'Unassigned' });
        assert.strictEqual(none.status, 201);
      });
      // The route's audit entries are written after the response (not awaited): let them land
      // in the fake before it is taken away, so none reaches the real client.
      for (let i = 0; i < 100 && db.tables.re_audit_log.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
      assert.strictEqual(db.tables.re_audit_log.length, 2, 'one audit entry per task created');
    });
  });
}

// ── Item 15: Lagos dates (C1-L9) and kobo arithmetic (C1-L10) ────────────────────────
// 23:30 UTC on 30 November is 00:30 on 1 December in Lagos: the instant every UTC slip shows on.
const LAGOS_FIRST = '2026-11-30T23:30:00.000Z';

async function runLagosAndKoboTests({ assert, test, testAsync, section, atClock }) {
  section('Pre-pilot F item 15 — Lagos calendar days and kobo arithmetic (C1-L9, C1-L10)');
  const fs = require('fs');
  const path = require('path');
  const lagos = require('../utils/lagosTime');

  test('C1-L9: addMonths clamps to the target month\'s last day and crosses years', () => {
    assert.strictEqual(lagos.addMonths('2026-03-31', -1), '2026-02-28');
    assert.strictEqual(lagos.addMonths('2028-03-31', -1), '2028-02-29');
    assert.strictEqual(lagos.addMonths('2026-01-15', -3), '2025-10-15');
    assert.strictEqual(lagos.addMonths('2026-12-01', 1), '2027-01-01');
  });

  await testAsync('C1-L9: "today" is the Lagos day — at 23:30 UTC on 30 Nov it is already 1 Dec', () => atClock(LAGOS_FIRST, () => {
    assert.strictEqual(lagos.lagosTodayDate(), '2026-12-01');
    assert.strictEqual(new Date().toISOString().slice(0, 10), '2026-11-30', 'the UTC reading this replaces');
  }));

  test('C1-L9: csv.parseDate reads a written date as that calendar day in any server timezone', () => {
    const { parseDate } = require('../utils/csv');
    const saved = process.env.TZ;
    try {
      for (const tz of ['UTC', 'Africa/Lagos', 'Pacific/Kiritimati', 'America/Los_Angeles']) {
        process.env.TZ = tz;
        assert.strictEqual(parseDate('1 March 2026'), '2026-03-01', `"1 March 2026" under TZ=${tz}`);
        assert.strictEqual(parseDate('01/03/2026'), '2026-03-01');
        assert.strictEqual(parseDate('2026-03-01'), '2026-03-01');
        // A value with a time is an instant: the Lagos day it fell on.
        assert.strictEqual(parseDate(LAGOS_FIRST), '2026-12-01', `an instant under TZ=${tz}`);
      }
    } finally {
      if (saved === undefined) delete process.env.TZ; else process.env.TZ = saved;
    }
    assert.strictEqual(parseDate('not a date'), null);
  });

  await testAsync('C1-L9: a contractor payment marked paid at 00:30 Lagos is paid on the Lagos day', () => atClock(LAGOS_FIRST, async () => {
    const contractors = require('../services/contractorService');
    const db = fakeDb({ re_contractor_payments: [{ id: 'cp-1', organization_id: 'org-1', status: 'pending', amount: 100 }] });
    await withEnv({ db }, () => contractors.updatePayment({ orgId: 'org-1', userId: 'u-1', user: {} }, 'cp-1', { status: 'paid' }).catch(() => null));
    assert.strictEqual(db.tables.re_contractor_payments[0].paid_date, '2026-12-01');
  }));

  await testAsync('C1-L9: the overdue contractor sweep at 00:30 Lagos counts yesterday\'s due date as past', () => atClock(LAGOS_FIRST, async () => {
    const contractors = require('../services/contractorService');
    const db = fakeDb({
      re_contractor_payments: [
        { id: 'due-30', organization_id: 'org-1', status: 'pending', amount: 1000, due_date: '2026-11-30' },
        { id: 'due-01', organization_id: 'org-1', status: 'pending', amount: 1000, due_date: '2026-12-01' },
      ],
      teams: [{ id: 'org-1', owner_id: 'u-owner' }],
    });
    await withEnv({ db }, () => contractors.sweepOverdueContractorPayments());
    const status = Object.fromEntries(db.tables.re_contractor_payments.map((r) => [r.id, r.status]));
    assert.deepStrictEqual(status, { 'due-30': 'overdue', 'due-01': 'pending' }, 'the UTC "today" (30 Nov) missed the 30th');
  }));

  await testAsync('C1-L9/L10: the legal summary\'s "this month" is the Lagos month, its sums exact', () => atClock(LAGOS_FIRST, async () => {
    const legal = require('../services/legalCaseService');
    const db = fakeDb({ re_legal_cases: [
      { id: 'l1', organization_id: 'org-1', status: 'settled', settlement_amount: 0.1, settlement_date: '2026-12-01' },
      { id: 'l2', organization_id: 'org-1', status: 'settled', settlement_amount: 0.2, settlement_date: '2026-12-01' },
      { id: 'l3', organization_id: 'org-1', status: 'settled', settlement_amount: 99, settlement_date: '2026-11-30' },
    ] });
    const out = await withEnv({ db }, () => legal.summary('org-1'));
    assert.strictEqual(out.settled_this_month_count, 2, 'the UTC month (November) would count the 30 Nov case and not the two from 1 Dec');
    assert.strictEqual(out.settled_this_month_amount, 0.3);
  }));

  test('C1-L9: no UTC calendar arithmetic is left in the services the audit named', () => {
    const files = ['services/constructionService.js', 'services/contractorService.js', 'services/developerDnaService.js',
      'services/projectHealthService.js', 'services/legalCaseService.js', 'utils/csv.js'];
    for (const f of files) {
      const src = fs.readFileSync(path.join(__dirname, '..', f), 'utf8').replace(/\/\/.*$/gm, '');
      assert.ok(!/toISOString\(\)\.slice\(0, (7|10)\)/.test(src), `${f}: a UTC date read off toISOString()`);
      assert.ok(!/setUTC(Date|Month)\(/.test(src), `${f}: UTC month arithmetic`);
      assert.ok(!/getUTC(FullYear|Month)\(\)/.test(src), `${f}: a UTC calendar read`);
    }
  });

  test('C1-L9: the DNA and health monthly windows open at 00:30 Lagos on the 1st, not 01:00', () => {
    for (const f of ['services/developerDnaService.js', 'services/projectHealthService.js']) {
      const src = fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
      assert.ok(/lagosDayStartInstant\(/.test(src), `${f}: the window starts at a Lagos day start instant`);
      assert.ok(/lagosDateOf\(|lagosMonthOf\(/.test(src), `${f}: each row lands in its Lagos day or month`);
    }
  });

  // VAT (C1-L10)
  const { computeVatBreakdown } = require('../services/vatService');
  const on = (inclusive, rate = 7.5) => ({ enabled: true, rate, inclusive });

  test('C1-L10: exclusive VAT rounds half a kobo up, as the arithmetic says — never down by float error', () => {
    // 0.2 * 0.075 * 100 = 1.4999… in floats: the old round2 gave ₦0.01.
    assert.strictEqual(computeVatBreakdown(0.2, on(false)).vat_amount, 0.02);
    assert.strictEqual(computeVatBreakdown(3, on(false)).vat_amount, 0.23);
    const big = computeVatBreakdown(31_290_291, on(false));
    assert.strictEqual(big.vat_amount, 2_346_771.83);
    assert.strictEqual(big.total, 33_637_062.83);
  });

  test('C1-L10: inclusive VAT — subtotal + VAT equals the amount received, to the kobo, every time', () => {
    let seed = 7;
    const rand = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
    for (let i = 0; i < 5000; i += 1) {
      const amount = Math.round(rand() * 5e9) / 100;
      for (const rate of [7.5, 5, 12.5, 7.25]) {
        const b = computeVatBreakdown(amount, on(true, rate));
        assert.strictEqual(Math.round(b.subtotal * 100) + Math.round(b.vat_amount * 100), Math.round(amount * 100), `${amount} @ ${rate}%`);
        assert.strictEqual(b.total, amount);
      }
    }
    assert.deepStrictEqual(computeVatBreakdown(1_000_000, on(true)), {
      applied: true, vat_rate: 7.5, vat_amount: 69_767.44, vat_inclusive: true, subtotal: 930_232.56, total: 1_000_000,
    });
  });

  test('C1-L10: VAT disabled passes the amount through, rounded to the kobo', () => {
    const b = computeVatBreakdown(0.1 + 0.2, { enabled: false });
    assert.strictEqual(b.subtotal, 0.3);
    assert.strictEqual(b.vat_amount, null);
  });

  test('C1-L10: a receipt prints its VAT lines to the kobo, and they add up', () => {
    const { buildReceiptHtml } = require('../services/receiptService');
    const ctx = {
      payment: { id: 'p1', amount: 1_000_001, method: 'bank_transfer', paid_at: '2026-07-20T09:00:00Z',
        vat_amount: 75_000.08, vat_rate: 7.5, vat_inclusive: false },
      schedule: { id: 's1', installment_number: 1, due_date: '2026-07-01', amount_due: 1_000_001, status: 'paid' },
      plan: { id: 'pl1', total_amount: 1_000_001, number_of_installments: 1 },
      reservation: { id: 'r1' }, customer: { full_name: 'Buyer' }, unit: { unit_number: 'A1' }, project: { name: 'P' },
      totalPaid: 1_000_001, balance: 0,
    };
    const html = buildReceiptHtml(ctx, {}, 'RCPT-1');
    assert.ok(html.includes('₦75,000.08'), 'the VAT line was printed as ₦75,000');
    assert.ok(html.includes('₦1,075,001.08'), 'the incl.-VAT total');
    assert.ok(html.includes('Note: ₦1,000,001.00 is the amount actually received'));
    const inc = buildReceiptHtml({ ...ctx, payment: { ...ctx.payment, amount: 1_000_000, vat_amount: 69_767.44, vat_inclusive: true } }, {}, 'RCPT-2');
    assert.ok(inc.includes('₦930,232.56') && inc.includes('₦69,767.44'), 'inclusive: subtotal and VAT to the kobo');
  });

  await testAsync('C1-L10: commission totals per rep are exact sums in kobo', async () => {
    const commissions = require('../services/commissionService');
    const rep = { id: 'rep-1', commission_rate: 2, active: true, users: { id: 'u', full_name: 'Rep', email: null } };
    const rows = [];
    for (let i = 0; i < 1000; i += 1) {
      rows.push({ id: `c${i}`, organization_id: 'org-1', sales_rep_id: 'rep-1', amount: 0.1, base_amount: 0.7,
        status: i % 3 === 0 ? 'paid' : i % 3 === 1 ? 'approved' : 'accrued', re_sales_reps: rep });
    }
    const db = fakeDb({ re_commissions: rows });
    const [entry] = await withEnv({ db }, () => commissions.summaryByRep('org-1'));
    assert.strictEqual(entry.earned, 100);
    assert.strictEqual(entry.collected_base, 700);
    const k = (n) => Math.round(n * 100);
    assert.strictEqual(k(entry.paid) + k(entry.approved) + k(entry.accrued), k(entry.earned));
    assert.strictEqual(entry.paid, 33.4);
    assert.strictEqual(entry.outstanding, 66.6);
    const src = fs.readFileSync(path.join(__dirname, '../services/commissionService.js'), 'utf8');
    assert.ok(!/\+= Number\(/.test(src), 'no naira-float running total is left');
  });
}

// ── Item 16: replaced logos and photos are deleted; construction photos filed by workspace (C2-L3) ──
async function runReplacedFilesTests({ assert, testAsync, section }) {
  section('Pre-pilot F item 16 — replaced logos and avatars are deleted; construction photos filed under the workspace (C2-L3)');
  const fs = require('fs');
  const path = require('path');
  const { fakeStorage } = require('./prepilotD.logic');
  const ds = require('../services/documentStorage');
  const env = require('../config/env');
  const PUB = ds.PUBLIC_ASSETS_BUCKET;
  const ORG = '77777777-7777-4777-8777-777777777777';
  const OTHER = '88888888-8888-4888-8888-888888888888';
  const ME = '99999999-9999-4999-8999-999999999999';
  const urlOf = (p) => `${env.supabase.url}/storage/v1/object/public/${PUB}/${p}`;

  // fakeStorage plus the upload / public-URL / bucket calls an upload makes.
  const uploadable = (buckets) => {
    const s = fakeStorage(buckets);
    const raw = s.api.from.bind(s.api);
    s.api.from = (bucket) => Object.assign(raw(bucket), {
      // Recorded, not stored: the new file is always kept, so the listing need not show it.
      async upload(p) { s.uploads = [...(s.uploads || []), [bucket, p]]; return { data: { path: p }, error: null }; },
      getPublicUrl: (p) => ({ data: { publicUrl: bucket === PUB ? urlOf(p) : `${env.supabase.url}/storage/v1/object/public/${bucket}/${p}` } }),
    });
    s.api.listBuckets = async () => ({ data: Object.keys(buckets).map((name) => ({ name })), error: null });
    s.api.createBucket = async () => ({ data: {}, error: null });
    return s;
  };

  const folder = () => [
    `logos/${ORG}/logo-1700000000000.png`,   // replaced long ago
    `logos/${ORG}/logo-1700000000500.png`,   // still named by a settings row
    `logos/${ORG}/logo-1800000000000.png`,   // the new one
    `logos/${ORG}/logo-1900000000000.png`,   // a second upload racing this one: newer, kept
    `logos/${ORG}/brand.png`,                // not a name this code writes: never touched
    `logos/${OTHER}/logo-1000000000000.png`, // another workspace
  ];

  await testAsync('C2-L3: only older, unreferenced files this code wrote are removed — never the new one, a newer one, a referenced one, or another workspace\'s', async () => {
    const storage = fakeStorage({ [PUB]: folder() });
    await withEnv({ storage }, async () => {
      const r = await ds.removeReplacedPublicAssets(`logos/${ORG}`, `logos/${ORG}/logo-1800000000000.png`, [urlOf(`logos/${ORG}/logo-1700000000500.png`)]);
      assert.deepStrictEqual(r, { removed: 1, failed: false });
    });
    assert.deepStrictEqual(storage.left(PUB), folder().filter((p) => !p.endsWith('logo-1700000000000.png')).sort());
  });

  await testAsync('C2-L3: a storage failure is reported, never thrown; a folder without an id or a path outside it removes nothing', async () => {
    const broken = fakeStorage({ [PUB]: folder() }, { failList: () => ({ message: 'storage down' }) });
    await withEnv({ storage: broken }, async () => {
      const warn = console.warn; console.warn = () => {};
      try {
        assert.deepStrictEqual(await ds.removeReplacedPublicAssets(`logos/${ORG}`, `logos/${ORG}/logo-1800000000000.png`), { removed: 0, failed: true });
      } finally { console.warn = warn; }
    });
    const storage = fakeStorage({ [PUB]: folder() });
    await withEnv({ storage }, async () => {
      assert.strictEqual((await ds.removeReplacedPublicAssets('logos', 'logos/logo-1800000000000.png')).removed, 0);
      assert.strictEqual((await ds.removeReplacedPublicAssets(`logos/${ORG}`, `logos/${OTHER}/logo-1800000000000.png`)).removed, 0);
      assert.strictEqual((await ds.removeReplacedPublicAssets(`logos/${ORG}`, `logos/${ORG}/brand.png`)).removed, 0, 'an unstamped new path proves nothing about age');
    });
    assert.strictEqual(storage.left(PUB).length, folder().length);
  });

  await testAsync('C2-L3: POST /settings/logo deletes the logo it replaced and keeps the one the settings row still names', async () => {
    const db = fakeDb({
      teams: [{ id: ORG, owner_id: ME, name: 'Acme', logo_url: urlOf(`logos/${ORG}/logo-1700000000000.png`) }],
      re_org_settings: [{ organization_id: ORG, logo_url: urlOf(`logos/${ORG}/logo-1700000000500.png`) }],
      re_audit_log: [],
    });
    const storage = uploadable({ [PUB]: [`logos/${ORG}/logo-1700000000000.png`, `logos/${ORG}/logo-1700000000500.png`, `logos/${OTHER}/logo-1000000000000.png`] });
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]).toString('base64');
    await withEnv({ db, storage }, async () => {
      await serveRouter('/settings', require('../routes/settings'), () => ({ orgId: ORG, userId: ME, orgRole: 'owner', user: { id: ME, team_id: ORG, email: 'me@example.com' } }), async (call) => {
        const res = await call('POST', '/settings/logo', { content: png, content_type: 'image/png' });
        assert.strictEqual(res.status, 200, JSON.stringify(res.body));
        assert.match(res.body.logo_url, new RegExp(`/logos/${ORG}/logo-\\d+-[0-9a-f]{12}\\.png$`));
        assert.strictEqual(storage.uploads.length, 1);
      });
      for (let i = 0; i < 50 && db.tables.re_audit_log.length < 1; i++) await new Promise((r) => setTimeout(r, 10));
    });
    const removed = storage.calls.remove.flatMap(([, paths]) => paths);
    assert.deepStrictEqual(removed, [`logos/${ORG}/logo-1700000000000.png`], 'the replaced team logo, and nothing else');
    assert.ok(storage.left(PUB).includes(`logos/${ORG}/logo-1700000000500.png`), 'the settings row still names this one');
    assert.ok(storage.left(PUB).includes(`logos/${OTHER}/logo-1000000000000.png`));
  });

  test16Sources(assert, fs, path);

  await testAsync('C2-L3: workspace cleanup clears construction photos under the workspace, and still the older ones by project', async () => {
    const admin = require('../services/adminService');
    const PROJ = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const MS = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const media = () => [`${ORG}/construction/${PROJ}/${MS}/1-1.jpg`, `construction/${PROJ}/${MS}/0-1.jpg`, `${OTHER}/construction/x/${MS}/keep.jpg`];
    const storage = fakeStorage({ [ds.MEDIA_BUCKET]: media() });
    await withEnv({ storage }, () => admin.removeWorkspaceStorage(ORG, [PROJ]));
    assert.deepStrictEqual(storage.left(ds.MEDIA_BUCKET), [`${OTHER}/construction/x/${MS}/keep.jpg`]);
    const kept = fakeStorage({ [ds.MEDIA_BUCKET]: media() });
    await withEnv({ storage: kept }, () => admin.removeWorkspaceStorage(ORG, [PROJ], { ownFolders: false }));
    assert.deepStrictEqual(kept.left(ds.MEDIA_BUCKET), [`${OTHER}/construction/x/${MS}/keep.jpg`], 'the project\'s photos go even when the workspace folder is kept');
  });
}

function test16Sources(assert, fs, path) {
  const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
  const construction = read('services/constructionService.js');
  assert.ok(/uploadMedia\(\s*`\$\{req\.orgId\}\/construction\/\$\{projectId\}\//.test(construction), 'a new construction photo is filed under the workspace');
  const auth = read('routes/auth.js');
  assert.ok(/removeReplacedPublicAssets\(`avatars\/\$\{req\.user\.id\}`, stored\.path, \[data\.avatar_url\]\)/.test(auth), 'a replaced profile photo is cleared after the save');
  assert.ok(auth.indexOf('removeReplacedPublicAssets(') > auth.indexOf(".update({ avatar_url: stored.url })"), 'cleared after the new address is saved, not before');
}

// ── Item 17: one buyer's data export, and 2FA for every role (C1-L15) ─────────────────
async function runExportAndTwoFactorTests({ assert, test, testAsync, section }) {
  section('Pre-pilot F item 17 — one buyer\'s data export; two-factor sign-in for every role, required by the owner (C1-L15)');
  const fs = require('fs');
  const path = require('path');
  const perms = require('../services/permissions');
  const ORG = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const OTHER = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const OWNER = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
  const REP = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
  const BUYER = '12121212-1212-4121-8121-121212121212';
  const STRANGER_BUYER = '13131313-1313-4131-8131-131313131313';
  const settleAudit = async (db, n) => { for (let i = 0; i < 100 && (db.tables.re_audit_log || []).length < n; i++) await new Promise((r) => setTimeout(r, 10)); };

  test('C1-L15: who may export a buyer and who may require 2FA — and no branch-manager toggle reaches either', () => {
    for (const role of ['owner', 'sales_director']) assert.ok(perms.canAccess(role, 'customers.exportData'), role);
    for (const role of ['sales_rep', 'collections', 'documentation']) assert.ok(!perms.canAccess(role, 'customers.exportData'), role);
    assert.ok(perms.canAccess('owner', 'security.require2fa'));
    for (const role of ['sales_director', 'sales_rep', 'collections', 'documentation']) assert.ok(!perms.canAccess(role, 'security.require2fa'), role);
    const allOn = Object.fromEntries(Object.keys(perms.BRANCH_MANAGER_TOGGLES).map((k) => [k, true]));
    assert.ok(!perms.canAccess('branch_manager', 'customers.exportData', allOn));
    assert.ok(!perms.canAccess('branch_manager', 'security.require2fa', allOn));
  });

  test('C1-L15: the 2FA routes are open to every role, and turning it off is refused while a workspace requires it', () => {
    const src = fs.readFileSync(path.join(__dirname, '../routes/auth.js'), 'utf8');
    assert.ok(!/requireOwnerForTwoFactor/.test(src), 'no owner-only gate is left on /2fa/*');
    const disable = src.slice(src.indexOf("router.post('/2fa/disable'"), src.indexOf("router.post('/2fa/disable'") + 1200);
    assert.ok(disable.indexOf('workspacesRequiringTwoFactor(req.user)') > -1
      && disable.indexOf('workspacesRequiringTwoFactor(req.user)') < disable.indexOf('auth.disableTotp('), 'checked before 2FA is switched off');
    const index = fs.readFileSync(path.join(__dirname, '../routes/index.js'), 'utf8');
    assert.ok(index.indexOf('router.use(twoFactorGate)') > index.indexOf('router.use(orgContext)'), 'the gate runs on every /api/re route, after orgContext');
    assert.ok(index.indexOf('router.use(twoFactorGate)') < index.indexOf("router.use('/projects'"), 'and before any route');
  });

  // The gate (middleware/twoFactor.js)
  const twoFactor = require('../middleware/twoFactor');
  const gate = async (db, user, orgId = ORG) => {
    twoFactor.invalidate(orgId);
    let status = null; let body = null; let passed = false;
    const res = { status(s) { status = s; return this; }, json(b) { body = b; return this; } };
    await withEnv({ db }, () => twoFactor.twoFactorGate({ user, orgId }, res, () => { passed = true; }));
    return { passed, status, body };
  };

  await testAsync('C1-L15 gate: a workspace that requires 2FA refuses a member without it (403 TWO_FACTOR_REQUIRED) and passes one with it', async () => {
    const db = fakeDb({ re_org_settings: [{ organization_id: ORG, require_2fa: true }] });
    const off = await gate(db, { id: REP, totp_enabled: false });
    assert.deepStrictEqual([off.passed, off.status, off.body.code], [false, 403, 'TWO_FACTOR_REQUIRED']);
    assert.ok((await gate(db, { id: OWNER, totp_enabled: true })).passed);
    assert.ok((await gate(fakeDb({ re_org_settings: [{ organization_id: ORG, require_2fa: false }] }), { id: REP })).passed, 'not required');
    assert.ok((await gate(fakeDb({}), { id: REP })).passed, 'no settings row');
  });

  await testAsync('C1-L15 gate: migration 132 not applied reads as "not required"; any other read error refuses (503), never opens', async () => {
    const missing = fakeDb({}, { fail: (t) => (t === 're_org_settings' ? { code: '42703', message: 'column re_org_settings.require_2fa does not exist' } : null) });
    assert.ok((await gate(missing, { id: REP })).passed);
    const down = fakeDb({}, { fail: (t) => (t === 're_org_settings' ? { code: '57014', message: 'canceling statement due to statement timeout' } : null) });
    const err = console.error; console.error = () => {};
    try {
      const r = await gate(down, { id: REP });
      assert.deepStrictEqual([r.passed, r.status], [false, 503]);
    } finally { console.error = err; }
  });

  await testAsync('C1-L15 gate: the setting is cached per workspace, and invalidate() applies a change at once', async () => {
    const db = fakeDb({ re_org_settings: [{ organization_id: ORG, require_2fa: false }] });
    await withEnv({ db }, async () => {
      twoFactor.invalidate(ORG);
      assert.strictEqual(await twoFactor.workspaceRequiresTwoFactor(ORG), false);
      db.tables.re_org_settings[0].require_2fa = true;
      assert.strictEqual(await twoFactor.workspaceRequiresTwoFactor(ORG), false, 'cached');
      twoFactor.invalidate(ORG);
      assert.strictEqual(await twoFactor.workspaceRequiresTwoFactor(ORG), true);
    });
    twoFactor.invalidate(ORG);
  });

  // PUT /settings/security
  const securityDb = () => fakeDb({
    re_org_settings: [{ organization_id: ORG, require_2fa: false }],
    team_members: [
      { id: 't1', team_id: ORG, user_id: OWNER, role: 'owner', status: 'active' },
      { id: 't2', team_id: ORG, user_id: REP, role: 'sales_rep', status: 'active' },
    ],
    users: [{ id: OWNER, totp_enabled: true }, { id: REP, totp_enabled: false }],
    re_audit_log: [],
  });
  const asRole = (role, extra = {}) => () => ({ orgId: ORG, userId: role === 'owner' ? OWNER : REP, orgRole: role,
    user: { id: role === 'owner' ? OWNER : REP, team_id: ORG, email: 'x@example.com', totp_enabled: role === 'owner', ...extra } });

  await testAsync('C1-L15 PUT /settings/security: the owner requires 2FA (audited, applied at once); a director cannot; nor an owner without their own', async () => {
    const db = securityDb();
    await withEnv({ db }, async () => {
      twoFactor.invalidate(ORG);
      await serveRouter('/settings', require('../routes/settings'), asRole('owner'), async (call) => {
        const before = await call('GET', '/settings/security');
        assert.deepStrictEqual(before.body, { require_2fa: false, your_2fa_enabled: true, members_without_2fa: 1 });
        const bad = await call('PUT', '/settings/security', { require_2fa: 'yes' });
        assert.strictEqual(bad.status, 400);
        const on = await call('PUT', '/settings/security', { require_2fa: true });
        assert.strictEqual(on.status, 200, JSON.stringify(on.body));
        assert.strictEqual(db.tables.re_org_settings[0].require_2fa, true);
        assert.strictEqual(await twoFactor.workspaceRequiresTwoFactor(ORG), true, 'this instance applies it at once');
      });
      await serveRouter('/settings', require('../routes/settings'), asRole('sales_director'), async (call) => {
        assert.strictEqual((await call('PUT', '/settings/security', { require_2fa: false })).status, 403);
        assert.strictEqual((await call('GET', '/settings/security')).status, 403);
      });
      await serveRouter('/settings', require('../routes/settings'), asRole('owner', { totp_enabled: false }), async (call) => {
        db.tables.re_org_settings[0].require_2fa = false;
        const r = await call('PUT', '/settings/security', { require_2fa: true });
        assert.deepStrictEqual([r.status, r.body.code], [400, 'OWNER_TWO_FACTOR_OFF']);
        assert.strictEqual(db.tables.re_org_settings[0].require_2fa, false);
      });
      await settleAudit(db, 1);
    });
    assert.strictEqual(db.tables.re_audit_log.filter((a) => a.action === 'settings.require_2fa_on').length, 1);
    twoFactor.invalidate(ORG);
  });

  // The export
  const exportDb = () => fakeDb({
    re_customers: [
      { id: BUYER, organization_id: ORG, full_name: 'Ada Buyer', email: 'ada@example.com', phone: '08031234567', portal_token_version: 3 },
      { id: STRANGER_BUYER, organization_id: OTHER, full_name: 'Someone Else' },
    ],
    re_reservations: [{
      id: 'res-1', organization_id: ORG, customer_id: BUYER, status: 'active', reserved_at: '2026-01-02T10:00:00Z',
      re_units: { unit_number: 'A1', block: 'C', unit_type: '3-bed', list_price: 30_000_000, re_projects: { name: 'Lekki', location: 'Lagos' } },
      re_installment_plans: [{ id: 'plan-1', total_amount: 30_000_000, status: 'active',
        re_installment_schedule: [{ id: 'sch-2', installment_number: 2, amount_due: 15_000_000 }, { id: 'sch-1', installment_number: 1, amount_due: 15_000_000 }] }],
    }, { id: 'res-x', organization_id: OTHER, customer_id: STRANGER_BUYER }],
    re_payments: [
      { id: 'pay-1', organization_id: ORG, schedule_id: 'sch-1', amount: 15_000_000, paid_at: '2026-02-01T09:00:00Z', voided_at: null },
      { id: 'pay-2', organization_id: ORG, schedule_id: 'sch-2', amount: 100, paid_at: '2026-03-01T09:00:00Z', voided_at: '2026-03-02T09:00:00Z', void_reason: 'typo' },
      { id: 'pay-x', organization_id: OTHER, schedule_id: 'sch-x', amount: 1 },
    ],
    re_messages: [{ id: 'm1', organization_id: ORG, customer_id: BUYER, sender_type: 'buyer', message: 'Hello, "is it =1+1?"', created_at: '2026-01-03T00:00:00Z' }],
    re_activities: [{ id: 'a1', organization_id: ORG, customer_id: BUYER, activity_type: 'call', notes: 'Called', created_at: '2026-01-04T00:00:00Z' }],
    re_documents: [{ id: 'd1', organization_id: ORG, reservation_id: 'res-1', doc_type: 'allocation_letter', status: 'generated' }],
    re_audit_log: [],
  });

  await testAsync('C1-L15 export: JSON holds every section for this buyer only, voided payments marked, internal fields out; audited without the name', async () => {
    const db = exportDb();
    await withEnv({ db }, async () => {
      await serveRouter('/customers', require('../routes/customers'), asRole('owner'), async (call) => {
        const r = await call('GET', `/customers/${BUYER}/export`);
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        const e = r.body;
        assert.strictEqual(e.buyer.full_name, 'Ada Buyer');
        assert.ok(!('portal_token_version' in e.buyer));
        assert.deepStrictEqual(e.reservations.map((x) => x.id), ['res-1']);
        assert.strictEqual(e.reservations[0].unit.project.name, 'Lekki');
        assert.deepStrictEqual(e.reservations[0].plans[0].installments.map((i) => i.installment_number), [1, 2]);
        assert.deepStrictEqual(e.payments.map((p) => [p.id, p.voided]), [['pay-1', false], ['pay-2', true]]);
        assert.deepStrictEqual([e.messages.length, e.activities.length, e.documents.length], [1, 1, 1]);
        assert.deepStrictEqual(e.counts, { reservations: 1, installments: 2, payments: 2, messages: 1, documents: 1, activities: 1 });
        assert.strictEqual(JSON.stringify(e).includes('Someone Else'), false);
        assert.strictEqual((await call('GET', `/customers/${STRANGER_BUYER}/export`)).status, 404, 'another workspace\'s buyer');
        assert.strictEqual((await call('GET', `/customers/${BUYER}/export?format=xml`)).status, 400);
      });
      await settleAudit(db, 1);
    });
    const entries = db.tables.re_audit_log.filter((a) => a.action === 'customer.data_exported');
    assert.strictEqual(entries.length, 1);
    assert.ok(!JSON.stringify(entries[0]).includes('Ada'), 'no name in the audit entry');
    assert.deepStrictEqual(entries[0].metadata.counts.payments, 2);
  });

  await testAsync('C1-L15 export: CSV is one row per field, quoted and formula-safe; refused to every role but owner and director', async () => {
    const db = exportDb();
    await withEnv({ db }, async () => {
      await serveRouter('/customers', require('../routes/customers'), asRole('owner'), async (call) => {
        const r = await call('GET', `/customers/${BUYER}/export?format=csv`);
        assert.strictEqual(r.status, 200);
      });
      for (const role of ['sales_rep', 'collections', 'documentation']) {
        await serveRouter('/customers', require('../routes/customers'), asRole(role), async (call) => {
          assert.strictEqual((await call('GET', `/customers/${BUYER}/export`)).status, 403, role);
        });
      }
      await settleAudit(db, 1);
    });
    const exp = require('../services/buyerExportService');
    const raw = await withEnv({ db: exportDb() }, () => exp.gatherBuyerData(ORG, BUYER));
    const csv = exp.toCsvText(exp.shape(raw, { now: new Date('2026-12-19T00:00:00Z') }));
    const lines = csv.replace(/^\uFEFF/, '').split('\r\n');
    assert.strictEqual(lines[0], 'section,record_id,field,value');
    assert.ok(lines.includes(`buyer,${BUYER},full_name,Ada Buyer`));
    assert.ok(lines.includes('reservation,res-1,unit.project.name,Lekki'));
    assert.ok(lines.includes('payment,pay-2,voided,true'));
    assert.ok(lines.some((l) => l.startsWith('message,m1,message,') && l.includes('""is it =1+1?""')), 'quotes doubled');
    assert.ok(!lines.some((l) => /portal_token_version/.test(l)));
  });

  await testAsync('C1-L15 export: a buyer with more than one page of messages is exported whole', async () => {
    const db = exportDb();
    for (let i = 0; i < 2500; i += 1) db.tables.re_messages.push({ id: `mm${i}`, organization_id: ORG, customer_id: BUYER, message: 'x' });
    const exp = require('../services/buyerExportService');
    const raw = await withEnv({ db }, () => exp.gatherBuyerData(ORG, BUYER));
    assert.strictEqual(raw.messages.length, 2501);
  });
}

// ── Item 18: quiet hours and the per-buyer daily cap (C2-L1) ──────────────────────────
async function runQuietHoursTests({ assert, test, testAsync, section, atClock }) {
  section('Pre-pilot F item 18 — quiet hours (20:00–08:00 Lagos) and at most 2 automated messages per buyer per day (C2-L1)');
  const fs = require('fs');
  const path = require('path');
  const quiet = require('../services/quietHoursService');
  const notify = require('../services/notificationService');
  const { encrypt } = require('../utils/credentials');
  const ORG = 'org-quiet';
  const BUYER = 'buyer-quiet';
  // Lagos is UTC+1 all year: 22:00 Lagos is 21:00Z, 10:00 Lagos is 09:00Z.
  const NIGHT = '2026-12-20T21:00:00Z';
  const MORNING = '2026-12-21T07:00:00Z';   // 08:00 Lagos, the first minute after the window
  const DAY = '2026-12-20T09:00:00Z';       // 10:00 Lagos

  const realFetch = global.fetch;
  const outbound = [];
  const withNoNetwork = async (fn) => {
    outbound.length = 0;
    global.fetch = async (url) => { outbound.push(String(url)); return { ok: true, status: 200, json: async () => ({ message_id: 'm1' }) }; };
    try { return await fn(); } finally { global.fetch = realFetch; }
  };
  const settingsRow = (extra = {}) => ({
    organization_id: ORG, termii_api_key_encrypted: encrypt('TLkey'), termii_sender_id: 'Estate',
    quiet_hours_enabled: true, quiet_hours_start: 20, quiet_hours_end: 8, ...extra,
  });
  const tablesWith = (extra = {}) => ({ re_org_settings: [settingsRow()], re_notifications: [], re_scheduled_messages: [], re_tasks: [], ...extra });
  const sms = (extra = {}) => notify.sendSms({ orgId: ORG, to: '08031234567', body: 'Your installment is due on the 30th', template: 'overdue_reminder', customerId: BUYER, ...extra });

  test('C2-L1 the window: 20:00 up to 08:00 Lagos by default; it can be moved, need not wrap midnight, or be switched off', () => {
    const at = (iso, s) => quiet.isQuietAt(new Date(iso), s);
    assert.strictEqual(at('2026-12-20T18:59:00Z'), false, '19:59 Lagos');
    assert.strictEqual(at('2026-12-20T19:00:00Z'), true, '20:00 Lagos');
    assert.strictEqual(at('2026-12-20T23:30:00Z'), true, '00:30 Lagos');
    assert.strictEqual(at('2026-12-21T06:59:00Z'), true, '07:59 Lagos');
    assert.strictEqual(at('2026-12-21T07:00:00Z'), false, '08:00 Lagos');
    assert.strictEqual(quiet.isQuietHour(13, { enabled: true, start: 13, end: 14 }), true);
    assert.strictEqual(quiet.isQuietHour(14, { enabled: true, start: 13, end: 14 }), false);
    assert.strictEqual(quiet.isQuietHour(22, { enabled: true, start: 8, end: 8 }), false, 'start = end is never quiet');
    assert.strictEqual(quiet.isQuietHour(22, { enabled: false, start: 20, end: 8 }), false, 'switched off');
    assert.strictEqual(quiet.quietEndsAt(new Date(NIGHT)), MORNING.replace('Z', '.000Z'), 'from 22:00 → 08:00 tomorrow');
    assert.strictEqual(quiet.quietEndsAt(new Date('2026-12-21T02:00:00Z')), '2026-12-21T07:00:00.000Z', 'from 03:00 → 08:00 today');
    assert.strictEqual(quiet.quietEndsAt(new Date('2026-12-20T23:30:00Z')), '2026-12-21T07:00:00.000Z', 'from 00:30 Lagos (still the 20th in UTC) → 08:00 Lagos on the 21st');
    assert.deepStrictEqual([0, 23, '7', 24, -1, 7.5, 'x', null].map(quiet.validHour), [0, 23, 7, null, null, null, null, null]);
  });

  await testAsync('C2-L1 an automated SMS at 22:00 Lagos is held for 08:00 — nothing leaves; a receipt at the same minute is sent', async () => {
    const db = fakeDb(tablesWith());
    await withEnv({ db }, () => withNoNetwork(() => atClock(NIGHT, async () => {
      quiet.invalidate(ORG);
      const held = await sms({ automation: { capped: true } });
      assert.strictEqual(held.status, 'held');
      assert.strictEqual(held.send_at, '2026-12-21T07:00:00.000Z');
      assert.deepStrictEqual(outbound, [], 'nothing went to Termii');
      const row = db.tables.re_scheduled_messages[0];
      assert.ok(row, 'held in the queue');
      assert.strictEqual(row.source, 'quiet_hours');
      assert.strictEqual(row.channel, 'sms');
      assert.strictEqual(row.capped, true);
      assert.strictEqual(row.customer_id, BUYER);
      assert.strictEqual(row.scheduled_for, '2026-12-21T07:00:00.000Z');
      assert.strictEqual(row.template, 'overdue_reminder');
      assert.strictEqual(db.tables.re_notifications.length, 0, 'not logged as a send');

      const receipt = await notify.sendSms({ orgId: ORG, to: '08031234567', body: 'Payment received', template: 'payment_receipt_sms', customerId: BUYER });
      assert.strictEqual(receipt.status, 'sent', 'a receipt is not automated, so never held');
      assert.strictEqual(outbound.length, 1);
      assert.notStrictEqual(db.tables.re_notifications[0].automated, true, 'a receipt does not count towards the day');
    })));
  });

  await testAsync('C2-L1 the cap: a third capped message to one buyer in one Lagos day is skipped and logged; yesterday\'s do not count; campaigns count but are not limited', async () => {
    const sent = (at, extra = {}) => ({ organization_id: ORG, customer_id: BUYER, automated: true, status: 'sent', channel: 'sms', recipient: 'x', body: 'x', created_at: at, ...extra });
    // 23:30 Lagos on the 19th is yesterday; 01:30 Lagos on the 20th is today.
    const db = fakeDb(tablesWith({ re_notifications: [sent('2026-12-19T22:30:00Z'), sent('2026-12-20T00:30:00Z'), sent('2026-12-20T05:00:00Z', { customer_id: 'another-buyer' })] }));
    await withEnv({ db }, () => withNoNetwork(() => atClock(DAY, async () => {
      quiet.invalidate(ORG);
      const second = await sms({ automation: { capped: true } });
      assert.strictEqual(second.status, 'sent', 'one today → the second goes');
      const last = db.tables.re_notifications[db.tables.re_notifications.length - 1];
      assert.strictEqual(last.automated, true);
      assert.strictEqual(last.customer_id, BUYER);
      last.created_at = '2026-12-20T08:59:00Z';
      const third = await sms({ automation: { capped: true } });
      assert.strictEqual(third.status, 'skipped');
      assert.strictEqual(third.code, 'daily_cap');
      assert.strictEqual(outbound.length, 1, 'the third did not leave');
      const skippedRow = db.tables.re_notifications[db.tables.re_notifications.length - 1];
      assert.strictEqual(skippedRow.status, 'skipped');
      assert.match(skippedRow.error, /daily limit of 2 automated messages/);
      const campaign = await sms({ automation: { capped: false, cleared: true } });
      assert.strictEqual(campaign.status, 'sent', 'a campaign a person decided on is not limited by the agents\' cap');
      assert.strictEqual(db.tables.re_notifications[db.tables.re_notifications.length - 1].automated, true, '...but it counts');
    })));
  });

  await testAsync('C2-L1 before migration 133 (no columns) or with the window switched off, every send behaves exactly as before', async () => {
    // The settings read fails as PostgREST does for an unknown column; nothing applies.
    const db = fakeDb(tablesWith());
    const realFrom = db.from;
    db.from = (t) => {
      const b = realFrom(t);
      if (t !== 're_org_settings') return b;
      const origSelect = b.select;
      b.select = (cols, o) => (/quiet_hours/.test(cols || '')
        ? { eq: () => ({ maybeSingle: async () => ({ data: null, error: { code: '42703', message: 'column re_org_settings.quiet_hours_enabled does not exist' } }) }) }
        : origSelect(cols, o));
      return b;
    };
    await withEnv({ db }, () => withNoNetwork(() => atClock(NIGHT, async () => {
      quiet.invalidate(ORG);
      assert.strictEqual(await quiet.settingsFor(ORG), null);
      const r = await sms({ automation: { capped: true } });
      assert.strictEqual(r.status, 'sent');
      assert.strictEqual(db.tables.re_scheduled_messages.length, 0);
      assert.strictEqual(db.tables.re_notifications[0].automated, undefined, 'the new columns are not written before they exist');
    })));
    const off = fakeDb(tablesWith({ re_org_settings: [settingsRow({ quiet_hours_enabled: false })] }));
    await withEnv({ db: off }, () => withNoNetwork(() => atClock(NIGHT, async () => {
      quiet.invalidate(ORG);
      assert.strictEqual((await sms({ automation: { capped: true } })).status, 'sent');
    })));
    quiet.invalidate(ORG);
  });

  await testAsync('C2-L1 a hold that cannot be written does not send at night: the send is logged failed', async () => {
    const db = fakeDb(tablesWith(), { fail: (t, op) => (t === 're_scheduled_messages' && op === 'insert' ? { code: 'XX000', message: 'boom' } : null) });
    await withEnv({ db }, () => withNoNetwork(() => atClock(NIGHT, async () => {
      quiet.invalidate(ORG);
      const r = await sms({ automation: { capped: true } });
      assert.strictEqual(r.status, 'failed');
      assert.deepStrictEqual(outbound, []);
      assert.strictEqual(db.tables.re_notifications[0].status, 'failed');
    })));
    quiet.invalidate(ORG);
  });

  await testAsync('C2-L1 the hourly sweep: a held message waits through the window, goes at 08:00, stays capped, files no task when it cannot go', async () => {
    const buyer = { full_name: 'Ada Buyer', phone: '08031234567', email: null, whatsapp_opt_out: false };
    const heldRow = (id, extra = {}) => ({ id, organization_id: ORG, customer_id: BUYER, message: 'Reminder', scheduled_for: '2026-12-21T07:00:00.000Z',
      status: 'pending', channel: 'sms', source: 'quiet_hours', capped: true, template: 'overdue_reminder', re_customers: buyer, ...extra });
    const sched = require('../services/scheduledMessageService');

    const db = fakeDb(tablesWith({ re_scheduled_messages: [heldRow('h1', { scheduled_for: '2026-12-20T20:00:00.000Z' })] }));
    await withEnv({ db }, () => withNoNetwork(() => atClock(NIGHT, async () => {
      quiet.invalidate(ORG);
      const r = await sched.checkScheduledMessages(new Date());
      assert.strictEqual(r.waiting_for_quiet_hours, 1);
      assert.strictEqual(db.tables.re_scheduled_messages[0].status, 'pending');
      assert.deepStrictEqual(outbound, []);
    })));

    const sent = (at) => ({ organization_id: ORG, customer_id: BUYER, automated: true, status: 'sent', channel: 'sms', recipient: 'x', body: 'x', created_at: at });
    const db2 = fakeDb(tablesWith({
      re_scheduled_messages: [heldRow('h1'), heldRow('h2', { re_customers: { ...buyer, phone: null } }), heldRow('h3', { customer_id: 'busy-buyer' })],
      re_notifications: [sent('2026-12-21T00:10:00Z'), { ...sent('2026-12-21T00:10:00Z'), customer_id: 'busy-buyer' }, { ...sent('2026-12-21T00:20:00Z'), customer_id: 'busy-buyer' }],
    }));
    await withEnv({ db: db2 }, () => withNoNetwork(() => atClock(MORNING, async () => {
      quiet.invalidate(ORG);
      const r = await sched.checkScheduledMessages(new Date());
      const byId = Object.fromEntries(db2.tables.re_scheduled_messages.map((x) => [x.id, x.status]));
      assert.deepStrictEqual(byId, { h1: 'sent', h2: 'failed', h3: 'cancelled' });
      assert.strictEqual(r.over_daily_cap, 1);
      assert.strictEqual(outbound.length, 1, 'only h1 left');
      assert.strictEqual(db2.tables.re_tasks.length, 0, 'a held automated message that could not go files no task for a rep');
      const logged = db2.tables.re_notifications.find((n) => n.status === 'sent' && n.template === 'overdue_reminder');
      assert.ok(logged && logged.automated === true && logged.customer_id === BUYER, 'sent with its own template, counted');
    })));
    quiet.invalidate(ORG);
  });

  await testAsync('C2-L1 campaigns: "send now" is refused in quiet hours before the claim; a scheduled one waits for the morning', async () => {
    const campaigns = require('../services/campaignService');
    const camp = { id: 'camp-1', organization_id: ORG, type: 'sms', status: 'scheduled', scheduled_for: '2026-12-20T20:30:00Z', deleted_at: null, target_filter: {}, message_body: 'Open house' };
    const db = fakeDb(tablesWith({ re_campaigns: [{ ...camp, status: 'draft' }] }));
    await withEnv({ db }, () => atClock(NIGHT, async () => {
      quiet.invalidate(ORG);
      const err = await failure(campaigns.send(ORG, 'camp-1'));
      assert.ok(err, 'refused');
      assert.strictEqual(err.statusCode, 409);
      assert.strictEqual(err.code, 'QUIET_HOURS');
      assert.match(err.message, /20:00–08:00 Lagos/);
      assert.strictEqual(db.tables.re_campaigns[0].status, 'draft', 'not claimed');
    }));
    const db2 = fakeDb(tablesWith({ re_campaigns: [camp] }));
    await withEnv({ db: db2 }, () => atClock(NIGHT, async () => {
      quiet.invalidate(ORG);
      const r = await campaigns.sendDueScheduledCampaigns();
      assert.strictEqual(r.waiting_for_quiet_hours, 1);
      assert.strictEqual(r.sent + r.failed, 0);
      assert.strictEqual(db2.tables.re_campaigns[0].status, 'scheduled');
    }));
    quiet.invalidate(ORG);
  });

  await testAsync('C2-L1 GET/PUT /settings/quiet-hours: the owner sets it (audited, applied at once); bad hours and an empty window are refused; a director reads only', async () => {
    const OWNER = 'user-quiet-owner';
    const ctx = (role) => () => ({ orgId: ORG, userId: OWNER, orgRole: role, user: { id: OWNER, team_id: ORG, email: 'x@example.com', totp_enabled: true } });
    const db = fakeDb(tablesWith({ re_audit_log: [] }));
    await withEnv({ db }, async () => {
      quiet.invalidate(ORG);
      await serveRouter('/settings', require('../routes/settings'), ctx('owner'), async (call) => {
        const got = await call('GET', '/settings/quiet-hours');
        assert.strictEqual(got.status, 200);
        assert.deepStrictEqual(got.body, { available: true, enabled: true, start: 20, end: 8, daily_cap: 2 });
        assert.strictEqual((await call('PUT', '/settings/quiet-hours', { enabled: true, start: 24, end: 8 })).status, 400);
        assert.strictEqual((await call('PUT', '/settings/quiet-hours', { enabled: true, start: 9, end: 9 })).status, 400);
        assert.strictEqual((await call('PUT', '/settings/quiet-hours', { enabled: 'yes', start: 21, end: 7 })).status, 400);
        const put = await call('PUT', '/settings/quiet-hours', { enabled: true, start: 21, end: 7 });
        assert.strictEqual(put.status, 200);
        assert.strictEqual(db.tables.re_org_settings[0].quiet_hours_start, 21);
        assert.deepStrictEqual(await quiet.settingsFor(ORG), { enabled: true, start: 21, end: 7 }, 'the cache was cleared');
      });
      await serveRouter('/settings', require('../routes/settings'), ctx('sales_director'), async (call) => {
        assert.strictEqual((await call('GET', '/settings/quiet-hours')).status, 200);
        assert.strictEqual((await call('PUT', '/settings/quiet-hours', { enabled: false, start: 20, end: 8 })).status, 403);
      });
      for (let i = 0; i < 100 && !db.tables.re_audit_log.length; i++) await new Promise((r) => setTimeout(r, 10));
      assert.ok(db.tables.re_audit_log.some((a) => a.action === 'settings.quiet_hours_updated'));
    });
    quiet.invalidate(ORG);
  });

  test('C2-L1 who is automated: agents and overdue texts are capped; referral, construction and campaign sends count but are not capped; receipts, bot replies and the survey pass nothing', () => {
    const src = (f) => fs.readFileSync(path.join(__dirname, '..', 'services', f), 'utf8');
    assert.match(src('dealManager.js'), /automation: \{ capped: true \}/);
    assert.match(src('overdueAlerts.js'), /customerId: customer\.id,[\s\S]{0,200}automation: \{ capped: true \}/);
    assert.strictEqual((src('referralService.js').match(/automation: \{ capped: false \}/g) || []).length, 2);
    assert.match(src('constructionService.js'), /automation: \{ capped: false \}/);
    assert.strictEqual((src('campaignService.js').match(/automation: CAMPAIGN_AUTOMATION/g) || []).length, 3);
    for (const f of ['receiptService.js', 'whatsappBotService.js', 'satisfactionSurveyService.js', 'paymentEvents.js']) {
      if (fs.existsSync(path.join(__dirname, '..', 'services', f))) assert.ok(!/automation:/.test(src(f)), `${f} must not mark its sends automated`);
    }
  });
}

module.exports = { run, groupTables, withPlans, serveRouter };
