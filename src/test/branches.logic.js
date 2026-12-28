// branches.logic.js — Create branch, its manager's isolation, archive/restore and remove
// (migrations/137).
//
// Called from logic.test.js with that file's own helpers. Offline: a fake store stands in for
// Supabase, a JavaScript stand-in for re_create_branch (the real function is tested against
// PostgreSQL in schema.test.js), and the invitation email is replaced. The requests go through
// the real authenticate → orgContext → /api/re chain, so what a branch manager can reach is what
// the server would let them reach.
const express = require('express');

const GROUP = 'group-1';
const HQ = 'team-hq';

async function run({ assert, testAsync, section, withFakeStore }) {
  const { supabaseRaw, supabaseAdmin, orgContext } = require('../middleware/orgContext');
  const { authenticate } = require('../middleware/auth');
  const authService = require('../services/authService');
  const invites = require('../services/inviteService');
  const notify = require('../services/notificationService');
  const entitlements = require('../services/entitlements');
  const plans = require('../config/plans');
  const groupService = require('../services/groupService');
  const reRoutes = require('../routes');

  const quiet = async (fn) => {
    const { warn, error, log } = console;
    console.warn = () => {}; console.error = () => {}; console.log = () => {};
    try { return await fn(); } finally { console.warn = warn; console.error = error; console.log = log; }
  };

  const users = [
    { id: 'u-owner', email: 'owner@example.test', full_name: 'Olu Owner', company_name: 'Acme Homes', token_version: 0 },
    { id: 'u-mgr', email: 'manager@example.test', full_name: 'Musa Manager', token_version: 0 },
    { id: 'u-other', email: 'other@example.test', full_name: 'Other Manager', token_version: 0 },
    { id: 'u-solo', email: 'solo@example.test', full_name: 'Solo Person', token_version: 0 },
  ];
  const member = (id, team, user, role, extra = {}) => ({
    id, team_id: team, user_id: user, role, invited_role: role, status: 'active', joined_at: '2026-01-01T00:00:00Z', ...extra,
  });
  const seed = () => ({
    users: users.map((u) => ({ ...u })),
    parent_organizations: [{ id: GROUP, owner_id: 'u-owner', name: 'Acme Group', created_at: '2026-01-01' }],
    teams: [{ id: HQ, owner_id: 'u-owner', name: 'Lagos HQ', parent_organization_id: GROUP, created_at: '2026-01-01' }],
    team_members: [member('m-hq', HQ, 'u-owner', 'owner')],
    re_org_settings: [{ organization_id: HQ, company_name: 'Acme Homes Ltd', brand_display_name: 'Acme', brand_accent_color: '#123456', paystack_secret_key_encrypted: 'keep-out' }],
    re_subscriptions: [], re_sessions: [], re_audit_log: [], re_branch_access_grants: [], re_notifications: [],
    re_customers: [{ id: '11111111-1111-4111-8111-111111111111', organization_id: HQ, full_name: 'HQ Buyer', phone: '08031234567' }],
    re_units: [], re_reservations: [], re_payments: [], re_projects: [], re_installment_plans: [], re_installment_schedule: [],
  });

  // re_create_branch, as the database function behaves (schema.test.js holds the real one to it).
  let tables;
  let made = 0;
  const rpc = async (name, args) => {
    if (name !== 're_create_branch') return { data: null, error: { code: 'PGRST202', message: 'no function' } };
    const again = tables.teams.find((t) => t.owner_id === args.p_owner && args.p_key && t.creation_key === args.p_key);
    if (again) return { data: { created: false, team_id: again.id }, error: null };
    const refuse = (message, details) => ({ data: null, error: { code: 'P0001', message, details } });
    if (!tables.team_members.some((m) => m.user_id === args.p_owner && m.status === 'active')) return refuse('NEEDS_TEAM');
    const live = tables.teams.filter((t) => t.parent_organization_id === args.p_group && !t.archived_at);
    if (args.p_max_branches !== null && live.length >= args.p_max_branches) return refuse('BRANCH_LIMIT', JSON.stringify({ used: live.length }));
    if (live.some((t) => t.name.toLowerCase() === args.p_name.toLowerCase())) return refuse('DUPLICATE_NAME');
    made += 1;
    const id = `team-branch-${made}`;
    tables.teams.push({ id, owner_id: args.p_owner, name: args.p_name, location: args.p_location, parent_organization_id: args.p_group, creation_key: args.p_key, created_at: `2026-02-0${made}` });
    tables.team_members.push(member(`m-${id}`, id, args.p_owner, 'owner', { joined_at: `2026-02-0${made}T00:00:00Z` }));
    tables.re_org_settings.push({ organization_id: id, company_name: args.p_company_name, brand_display_name: args.p_brand_name, brand_accent_color: args.p_accent });
    return { data: { created: true, team_id: id }, error: null };
  };

  const mail = [];
  const sendEmail = async (message) => { mail.push(message); return { status: 'sent' }; };

  // The store does not follow joins: give each membership the two the server asks for.
  const link = () => {
    for (const row of tables.team_members) {
      if (Object.getOwnPropertyDescriptor(row, 'teams')) continue;
      const join = (get) => ({ enumerable: true, configurable: true, get });
      Object.defineProperty(row, 'teams', join(() => tables.teams.find((t) => t.id === row.team_id) || null));
      Object.defineProperty(row, 'users', join(() => tables.users.find((u) => u.id === row.user_id) || null));
    }
  };

  async function inWorld(world, fn) {
    tables = world;
    const saved = [[supabaseRaw, 'rpc', supabaseRaw.rpc], [supabaseAdmin, 'rpc', supabaseAdmin.rpc], [notify, 'sendEmail', notify.sendEmail]];
    supabaseRaw.rpc = rpc; supabaseAdmin.rpc = rpc; notify.sendEmail = sendEmail;
    const app = express();
    app.use(express.json());
    app.use('/api/re', authenticate, orgContext, reRoutes);
    app.use((err, _req, res, _next) => res.status(err.statusCode || 500).json({ error: err.message, code: err.code }));
    const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    const call = async (userId, method, url, body, workspace) => {
      const user = tables.users.find((u) => u.id === userId);
      link();
      entitlements.invalidate();
      const res = await fetch(`http://127.0.0.1:${server.address().port}/api/re${url}`, {
        method,
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${authService.issueToken(user)}`,
          ...(workspace ? { 'x-workspace-id': workspace } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
      let json = null; try { json = await res.json(); } catch (_) { /* no body */ }
      return { status: res.status, json };
    };
    try {
      return await quiet(() => withFakeStore(tables, () => fn(call)));
    } finally {
      server.close();
      for (const [obj, key, value] of saved) obj[key] = value;
      entitlements.invalidate();
    }
  }

  const create = (call, body, who = 'u-owner') => call(who, 'POST', '/group/branches/new', { group_id: GROUP, ...body }, HQ);
  const accept = (url, userId) => invites.acceptInvite({ token: url.split('token=')[1], userId });

  section('Create branch — what may be typed');

  await testAsync('names and emails are checked before anything is read or written', async () => {
    const bad = (input, pattern) => assert.throws(() => groupService.readBranchInput(input, 'owner@example.test'), pattern, JSON.stringify(input));
    bad({ name: '' }, /Give the branch a name/);
    bad({ name: '   ' }, /Give the branch a name/);
    bad({ name: '---' }, /letter or number/);
    bad({ name: 'x'.repeat(121) }, /too long/);
    bad({ name: 'Abu‮ja' }, /cannot be shown/);
    bad({ name: 'Abuja', location: 'y'.repeat(121) }, /too long/);
    bad({ name: 'Abuja', manager_name: 'Musa' }, /manager's email/);
    for (const email of ['musa', 'musa@', 'a b@c.d', '@x.y']) bad({ name: 'Abuja', manager_email: email }, /not an email address/);
    bad({ name: 'Abuja', manager_email: 'OWNER@example.test' }, /your own address/);
    const ok = groupService.readBranchInput({ name: '  Abuja   Branch ', location: ' ', manager_email: ' Musa@Example.test ', key: 'short' }, 'owner@example.test');
    assert.deepStrictEqual([ok.name, ok.location, ok.managerEmail, ok.key], ['Abuja Branch', null, 'musa@example.test', null]);
  });

  section('Create branch — the whole flow, and what the manager can reach');

  await testAsync('owner creates with a manager email; the manager accepts and reaches their branch only', async () => {
    const world = seed();
    await inWorld(world, async (call) => {
      const res = await create(call, { name: 'Abuja', location: 'Wuse 2', manager_name: 'Musa', manager_email: 'manager@example.test', key: 'submit-0001' });
      assert.strictEqual(res.status, 201, JSON.stringify(res.json));
      const branch = res.json.branch.id;
      assert.deepStrictEqual(world.teams.find((t) => t.id === branch).parent_organization_id, GROUP);
      assert.strictEqual(res.json.invite_error, null);
      assert.ok(res.json.invitation.invite_url);
      const settings = world.re_org_settings.find((s) => s.organization_id === branch);
      assert.deepStrictEqual([settings.company_name, settings.brand_display_name, settings.brand_accent_color], ['Acme Homes Ltd', 'Acme', '#123456']);
      assert.strictEqual(settings.paystack_secret_key_encrypted, undefined, 'no key is copied');
      assert.strictEqual(world.re_customers.filter((c) => c.organization_id === branch).length, 0);
      assert.deepStrictEqual(world.re_audit_log.filter((a) => a.organization_id === branch).map((a) => a.action).sort(), ['group.branch_created', 'team.invited']);

      let dash = await call('u-owner', 'GET', '/group/dashboard', null, HQ);
      let row = dash.json.branches.find((b) => b.branch_id === branch);
      assert.deepStrictEqual([row.state, row.location, row.invitation.name], ['invitation_pending', 'Wuse 2', 'Musa']);
      assert.strictEqual(dash.json.totals.branches, 2, 'each branch counted once');

      const joined = await accept(res.json.invitation.invite_url, 'u-mgr');
      assert.strictEqual(joined.team_id, branch);
      assert.strictEqual(joined.role, 'branch_manager');
      dash = await call('u-owner', 'GET', '/group/dashboard', null, HQ);
      row = dash.json.branches.find((b) => b.branch_id === branch);
      assert.deepStrictEqual([row.state, row.manager.email, row.invitation], ['active', 'manager@example.test', null]);

      // A second branch with its own buyer: the thing the manager must not reach.
      const second = (await create(call, { name: 'Kano', key: 'submit-0002' })).json.branch.id;
      world.re_customers.push({ id: '22222222-2222-4222-8222-222222222222', organization_id: second, full_name: 'Kano Buyer', phone: '08031234568' });
      world.re_customers.push({ id: 'c-abuja', organization_id: branch, full_name: 'Abuja Buyer', phone: '08031234569' });

      // Naming another workspace in the header changes nothing: it is not theirs.
      for (const target of [second, HQ, branch]) {
        const list = await call('u-mgr', 'GET', '/customers', null, target);
        assert.strictEqual(list.status, 200, JSON.stringify(list.json));
        const names = (list.json.customers || list.json).map((c) => c.full_name);
        assert.deepStrictEqual(names, ['Abuja Buyer'], `asking for ${target}`);
      }
      for (const id of ['22222222-2222-4222-8222-222222222222', '11111111-1111-4111-8111-111111111111']) {
        assert.strictEqual((await call('u-mgr', 'GET', `/customers/${id}`, null, second)).status, 404, `read ${id}`);
        const patch = await call('u-mgr', 'PATCH', `/customers/${id}`, { full_name: 'Changed' }, second);
        assert.ok(patch.status === 404 || patch.status === 403, `write ${id}: ${patch.status}`);
      }
      assert.strictEqual(world.re_customers.find((c) => c.id === '22222222-2222-4222-8222-222222222222').full_name, 'Kano Buyer');
      const added = await call('u-mgr', 'POST', '/customers', { full_name: 'New Buyer', phone: '08031234570' }, second);
      assert.strictEqual(added.status, 201, JSON.stringify(added.json));
      assert.strictEqual(world.re_customers.find((c) => c.full_name === 'New Buyer').organization_id, branch, 'written to their own branch');

      const theirs = await call('u-mgr', 'GET', '/group/dashboard', null, second);
      assert.deepStrictEqual([theirs.json.is_group_owner, theirs.json.branches.length], [false, 0]);
      for (const [method, url, body] of [
        ['POST', '/group/branches/new', { group_id: GROUP, name: 'Theirs' }],
        ['POST', `/group/branches/${second}/invite`, { email: 'other@example.test' }],
        ['POST', `/group/branches/${second}/archive`],
        ['DELETE', `/group/branches/${second}`],
        ['GET', '/recycle/branches'],
        ['POST', `/recycle/branches/${second}/restore`],
      ]) {
        const out = await call('u-mgr', method, url, body, second);
        assert.strictEqual(out.status, 403, `${method} ${url} → ${out.status}`);
      }
    });
  });

  await testAsync('a double click makes one branch and sends one invitation', async () => {
    const world = seed();
    await inWorld(world, async (call) => {
      const body = { name: 'Abuja', manager_email: 'manager@example.test', key: 'submit-twice' };
      const before = mail.length;
      const first = await create(call, body);
      const second = await create(call, body);
      assert.strictEqual(first.status, 201);
      assert.deepStrictEqual([second.status, second.json.created, second.json.branch.id], [200, false, first.json.branch.id]);
      assert.strictEqual(world.teams.length, 2);
      assert.strictEqual(mail.length - before, 1);
      assert.strictEqual((await create(call, { name: 'abuja', key: 'submit-other' })).status, 409);
    });
  });

  await testAsync('an invitation that cannot be sent keeps the branch and says so', async () => {
    const world = seed();
    for (let i = 0; i < 10; i += 1) world.team_members.push(member(`full-${i}`, `elsewhere-${i}`, 'u-other', 'sales_rep'));
    await inWorld(world, async (call) => {
      const res = await create(call, { name: 'Abuja', manager_email: 'other@example.test', key: 'submit-capped' });
      assert.strictEqual(res.status, 201, JSON.stringify(res.json));
      assert.ok(/maximum/.test(res.json.invite_error), res.json.invite_error);
      assert.strictEqual(res.json.invitation, null);
      assert.strictEqual(world.teams.length, 2);
      assert.ok(world.team_members.some((m) => m.team_id === res.json.branch.id && m.role === 'owner'), 'never without an owner');
    });
  });

  await testAsync('a solo account is told to make a team first, and nothing is written', async () => {
    const world = seed();
    world.parent_organizations = [{ id: GROUP, owner_id: 'u-solo', name: 'Solo Group', created_at: '2026-01-01' }];
    world.teams = []; world.team_members = [];
    await inWorld(world, async (call) => {
      const res = await call('u-solo', 'POST', '/group/branches/new', { group_id: GROUP, name: 'Abuja' });
      assert.strictEqual(res.status, 409, JSON.stringify(res.json));
      assert.ok(/solo account/.test(res.json.error));
      assert.strictEqual(world.teams.length, 0);
    });
  });

  section('Create branch — the plan decides');

  const onPlan = (world, team, plan) => world.re_subscriptions.push({
    id: `sub-${team}`, organization_id: team, plan, billing_period: 'monthly', started_at: '2026-01-01', ended_at: null,
  });

  await testAsync('pilot and Enterprise have no branch limit; Starter and Growth cannot create; the numbers come from plans.js', async () => {
    assert.deepStrictEqual(plans.PLAN_ORDER.map((p) => plans.groupLimit(p, 'branches')), [null, 0, 0, null]);
    for (const plan of ['starter', 'growth']) {
      const world = seed();
      onPlan(world, HQ, plan);
      await inWorld(world, async (call) => {
        const res = await create(call, { name: 'Abuja', key: `submit-${plan}` });
        assert.strictEqual(res.status, 403, `${plan}: ${JSON.stringify(res.json)}`);
        assert.ok(/does not include/.test(res.json.error), res.json.error);
        assert.strictEqual(world.teams.length, 1);
      });
    }
    const world = seed();
    onPlan(world, HQ, 'enterprise');
    const limit = plans.PLANS.enterprise.groupLimits;
    plans.PLANS.enterprise.groupLimits = { branches: 2 };
    try {
      await inWorld(world, async (call) => {
        assert.strictEqual((await create(call, { name: 'Abuja', key: 'submit-within' })).status, 201);
        const over = await create(call, { name: 'Kano', key: 'submit-over-it' });
        assert.strictEqual(over.status, 403, JSON.stringify(over.json));
        assert.ok(/allows 2 branches and this group has 2/.test(over.json.error), over.json.error);
        assert.strictEqual(world.teams.length, 2);
      });
    } finally { plans.PLANS.enterprise.groupLimits = limit; }
  });

  await testAsync('a downgrade deletes nothing: the branches and their rows stay, only creating stops', async () => {
    const world = seed();
    await inWorld(world, async (call) => {
      const branch = (await create(call, { name: 'Abuja', key: 'submit-before' })).json.branch.id;
      world.re_customers.push({ id: 'c-abuja', organization_id: branch, full_name: 'Abuja Buyer' });
      onPlan(world, HQ, 'growth');
      const res = await create(call, { name: 'Kano', key: 'submit-after' });
      assert.strictEqual(res.status, 403, JSON.stringify(res.json));
      assert.ok(world.teams.some((t) => t.id === branch && t.parent_organization_id === GROUP));
      assert.ok(world.re_customers.some((c) => c.id === 'c-abuja'));
    });
  });

  section('Create branch — archive, restore, remove, revoke');

  await testAsync('archive leaves every row, drops it from the roll-up and shuts it; restore brings it back', async () => {
    const world = seed();
    await inWorld(world, async (call) => {
      const made1 = await create(call, { name: 'Abuja', manager_email: 'manager@example.test', key: 'submit-arch' });
      const branch = made1.json.branch.id;
      await accept(made1.json.invitation.invite_url, 'u-mgr');
      world.re_customers.push({ id: 'c-abuja', organization_id: branch, full_name: 'Abuja Buyer' });
      const rowsBefore = [world.teams.length, world.team_members.length, world.re_customers.length];
      let dash = (await call('u-owner', 'GET', '/group/dashboard', null, HQ)).json;
      assert.deepStrictEqual([dash.totals.branches, dash.totals.total_buyers], [2, 2]);

      assert.strictEqual((await call('u-owner', 'POST', `/group/branches/${branch}/archive`, null, branch)).status, 409, 'not the one being worked in');
      const done = await call('u-owner', 'POST', `/group/branches/${branch}/archive`, null, HQ);
      assert.strictEqual(done.status, 200, JSON.stringify(done.json));
      assert.deepStrictEqual([world.teams.length, world.team_members.length, world.re_customers.length], rowsBefore);
      dash = (await call('u-owner', 'GET', '/group/dashboard', null, HQ)).json;
      assert.deepStrictEqual([dash.totals.branches, dash.totals.total_buyers, dash.branches.length], [1, 1, 1]);
      assert.deepStrictEqual(dash.archived_branches.map((b) => [b.name, b.state]), [['Abuja', 'archived']]);
      assert.strictEqual((await call('u-owner', 'POST', `/group/branches/${branch}/invite`, { email: 'other@example.test' }, HQ)).status, 409);

      // The manager's only branch: refused outright, never dropped into an empty account of their own.
      const shut = await call('u-mgr', 'GET', '/customers', null, branch);
      assert.deepStrictEqual([shut.status, shut.json.code], [403, 'BRANCH_ARCHIVED']);
      // …but they can still accept an invitation elsewhere: the sign-in check lets that one call by.
      const probe = express();
      probe.use('/api/auth/invite/accept', authenticate, (req, res) => res.json({ memberships: req.user.memberships.length }));
      const listening = await new Promise((resolve) => { const s = probe.listen(0, '127.0.0.1', () => resolve(s)); });
      try {
        const res = await fetch(`http://127.0.0.1:${listening.address().port}/api/auth/invite/accept`, {
          method: 'POST', headers: { authorization: `Bearer ${authService.issueToken(world.users.find((u) => u.id === 'u-mgr'))}` },
        });
        assert.deepStrictEqual([res.status, (await res.json()).memberships], [200, 0]);
      } finally { listening.close(); }
      // The owner asking for it lands in another workspace of theirs.
      const elsewhere = await call('u-owner', 'GET', '/customers', null, branch);
      assert.deepStrictEqual((elsewhere.json.customers || elsewhere.json).map((c) => c.full_name), ['HQ Buyer']);

      const bin = await call('u-owner', 'GET', '/recycle/branches', null, HQ);
      assert.deepStrictEqual(bin.json.map((b) => b.name), ['Abuja']);
      const back = await call('u-owner', 'POST', `/recycle/branches/${branch}/restore`, null, HQ);
      assert.strictEqual(back.status, 200, JSON.stringify(back.json));
      dash = (await call('u-owner', 'GET', '/group/dashboard', null, HQ)).json;
      assert.deepStrictEqual([dash.totals.branches, dash.totals.total_buyers, dash.archived_branches.length], [2, 2, 0]);
      assert.strictEqual((await call('u-mgr', 'GET', '/customers', null, branch)).status, 200);
      assert.deepStrictEqual(world.re_audit_log.filter((a) => a.organization_id === branch && /archived|restored/.test(a.action)).map((a) => a.action),
        ['group.branch_archived', 'group.branch_restored']);
    });
  });

  await testAsync('a revoked invitation stops working and leaves a branch its owner can still run', async () => {
    const world = seed();
    await inWorld(world, async (call) => {
      const res = await create(call, { name: 'Abuja', manager_email: 'manager@example.test', key: 'submit-revoke' });
      const branch = res.json.branch.id;
      const out = await call('u-owner', 'DELETE', `/group/branches/${branch}/invitations/${res.json.invitation.member_id}`, null, HQ);
      assert.strictEqual(out.status, 200, JSON.stringify(out.json));
      await assert.rejects(accept(res.json.invitation.invite_url, 'u-mgr'), /not valid|withdrawn|already been used/);
      const dash = (await call('u-owner', 'GET', '/group/dashboard', null, HQ)).json;
      const row = dash.branches.find((b) => b.branch_id === branch);
      assert.deepStrictEqual([row.state, row.invitation], ['active', null]);
      assert.strictEqual((await call('u-owner', 'GET', '/customers', null, branch)).status, 200);
    });
  });

  await testAsync('an expired invitation reads as expired, not pending', async () => {
    const world = seed();
    await inWorld(world, async (call) => {
      const res = await create(call, { name: 'Abuja', manager_email: 'manager@example.test', key: 'submit-expire' });
      world.team_members.find((m) => m.id === res.json.invitation.member_id).invite_expires_at = '2020-01-01T00:00:00Z';
      const dash = (await call('u-owner', 'GET', '/group/dashboard', null, HQ)).json;
      const row = dash.branches.find((b) => b.branch_id === res.json.branch.id);
      assert.deepStrictEqual([row.state, row.invitation.expired], ['active', true]);
      await assert.rejects(accept(res.json.invitation.invite_url, 'u-mgr'), /expired/);
    });
  });

  await testAsync('removing from the group keeps everything, withdraws the manager invitation, and re-adding counts it once', async () => {
    const world = seed();
    await inWorld(world, async (call) => {
      const res = await create(call, { name: 'Abuja', manager_email: 'manager@example.test', key: 'submit-remove' });
      const branch = res.json.branch.id;
      world.re_customers.push({ id: 'c-abuja', organization_id: branch, full_name: 'Abuja Buyer' });
      const out = await call('u-owner', 'DELETE', `/group/branches/${branch}`, null, HQ);
      assert.strictEqual(out.status, 200, JSON.stringify(out.json));
      await assert.rejects(accept(res.json.invitation.invite_url, 'u-mgr'));
      let dash = (await call('u-owner', 'GET', '/group/dashboard', null, HQ)).json;
      assert.deepStrictEqual([dash.totals.branches, dash.totals.total_buyers], [1, 1]);
      assert.deepStrictEqual(dash.removed_branches.map((b) => [b.name, b.state]), [['Abuja', 'removed']]);
      const own = await call('u-owner', 'GET', '/customers', null, branch);
      assert.deepStrictEqual((own.json.customers || own.json).map((c) => c.full_name), ['Abuja Buyer'], 'access as before');

      const again = await call('u-owner', 'POST', '/group/branches', { group_id: GROUP, team_id: branch }, HQ);
      assert.strictEqual(again.status, 200, JSON.stringify(again.json));
      dash = (await call('u-owner', 'GET', '/group/dashboard', null, HQ)).json;
      assert.deepStrictEqual([dash.totals.branches, dash.totals.total_buyers, dash.removed_branches.length], [2, 2, 0]);
      assert.strictEqual(dash.branches.filter((b) => b.branch_id === branch).length, 1);
    });
  });
}

module.exports = { run };
