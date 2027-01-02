#!/usr/bin/env node
// append-only-verify.js — does the STAGING database really refuse what migrations 107 and
// 112 say it refuses, and do the paths that legitimately remove or rewrite those rows still
// work? (It needs no database password: everything goes through the REST API with the
// staging service-role key, the same key and the same door the application uses.)
//
//   node scripts/append-only-verify.js probe [--expect before|after] [--all] [--with-113] [--with-117] [--with-118] [--with-125] [--with-127] [--with-134] [--with-135]
//   node scripts/append-only-verify.js flows [--expect before|after]
//   node scripts/append-only-verify.js sql
//   node scripts/append-only-verify.js wipe
//   node scripts/append-only-verify.js wipe-sql
//
// probe  — for every table in src/config/appendOnlyTables.js (and re_portal_notifications as the
//          deletable control) sends a DELETE and an UPDATE that match NO row. Postgres checks the
//          privilege before it looks for rows, so "permission denied (42501)" means refused and
//          anything else that succeeds means ALLOWED. Writes nothing. --expect says what must
//          be true: `before` is the state with only migration 107 applied, `after` is 107 + 112;
//          the exit code is 1 on any mismatch. --all also lists every other table in public.
//          TRUNCATE cannot be probed through the API (and must not be run to find out):
//          `sql` prints the has_table_privilege query to run in the SQL editor for it.
// flows  — starts its own server on :4001 against staging with a one-off ADMIN_SECRET, registers
//          a disposable account, builds a workspace with a row in every protected table, converts
//          it to a team (migration 111), loads the screens' endpoints, then runs the paths that
//          touch protected rows: NDPR partial erasure and anonymisation, hard delete of a buyer
//          with no money, a reservation delete that cascades, and the admin wipe — checking after
//          each what was kept and what went. ALWAYS deletes the account, even on failure.
// sql    — prints the TRUNCATE (and DELETE/UPDATE) privilege query for the SQL editor.
// wipe   — (audit C1-M16) asks the staging database, through re_wipe_coverage() (migration 130),
//          which workspace tables admin_wipe_organization clears. Fails if any table with an
//          organization_id column is not cleared (named in the function, or reached by a NOT NULL
//          ON DELETE CASCADE chain from one that is — the Phase 1 query P8), and if any workspace
//          table created by migration 113 or later (read from the files in migrations/) is missing
//          from the database or not cleared. Re-running an older migration on its own puts back an
//          older, shorter wipe; this is how that is caught. Writes nothing.
// wipe-sql — prints the same check as one read-only query for the SQL editor (production, or a
//          database without 130).
//
// Staging only: refuses if .env.staging is missing or its SUPABASE_URL is the production project
// or the one in .env. Prints no secret.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { approveIfPending } = require('../tests/e2e/support/signupApproval');
const { spawn } = require('child_process');

const REPO = path.resolve(__dirname, '..');
const dotenv = require(path.join(REPO, 'node_modules', 'dotenv'));
const { APPEND_ONLY_BY_MIGRATION, APPEND_ONLY_TABLES, IMMUTABLE_TABLES } = require('../src/config/appendOnlyTables');

const projectRefs = require('../src/config/projectRefs'); // the ONE place the project refs are written (src/config/projectRefs.js)
const { stagingChildEnv } = require('../src/config/stagingGuard'); // a staging server must not inherit production's keys (item 6)
const PROD_REF = projectRefs.PRODUCTION_REF;
const NIL = '00000000-0000-0000-0000-000000000000';
const CONTROL = 're_portal_notifications';   // deliberately deletable
const F107 = '107_append_only_privileges.sql';
const F112 = '112_append_only_extended.sql';
const F113 = '113_sales_funnel_foundation.sql';
// Only probed with --with-113, so this script keeps verifying a database that has 107 and 112 and not yet 113.
const IMMUTABLE_113 = ['re_unit_status_events', 're_reservation_status_events'];
// Likewise migration 117's four, only with --with-117.
const IMMUTABLE_117 = ['re_velocity_snapshots', 're_velocity_recommendations', 're_velocity_decisions', 're_velocity_narrations'];
// Migration 118's discount record, only with --with-118.
const IMMUTABLE_118 = ['re_outright_discounts'];
// Migration 125's closure record, only with --with-125.
const IMMUTABLE_125 = ['re_reservation_closures'];
// Migration 127's Paystack refund and dispute events, only with --with-127.
const IMMUTABLE_127 = ['re_payment_provider_events'];
const PORT = 4001;
const BASE = `http://localhost:${PORT}`;

const argv = process.argv.slice(2);
const mode = argv[0];
const flag = (n) => argv.includes(`--${n}`);
const expectIdx = argv.indexOf('--expect');
const expect = expectIdx >= 0 ? argv[expectIdx + 1] : null;
if (!['probe', 'flows', 'sql', 'wipe', 'wipe-sql'].includes(mode) || (expect && !['before', 'after'].includes(expect))) {
  console.error('usage: append-only-verify.js probe|flows|sql|wipe|wipe-sql [--expect before|after] [--all]');
  process.exit(2);
}

// ── Workspace tables the migrations create (audit C1-M16) ────────────────────
// Every table a migration numbered WIPE_FROM or later creates with an organization_id
// column, or gives one later. Read from the files, so a new migration is picked up with
// no list to maintain here. 113 is where the wipe started being redefined by feature
// migrations (113, 117, 120, 124), each copying the previous one: a re-run of an older
// file on its own puts back a wipe that lacks the tables added after it.
const WIPE_FROM = 113;
function migrationWorkspaceTables(dir = path.join(REPO, 'migrations')) {
  const found = new Map();
  for (const file of fs.readdirSync(dir).filter((f) => /^\d{3}_.+\.sql$/.test(f)).sort()) {
    if (Number(file.slice(0, 3)) < WIPE_FROM) continue;
    const sql = fs.readFileSync(path.join(dir, file), 'utf8').replace(/--[^\n]*/g, '');
    const create = /create\s+table\s+(?:if\s+not\s+exists\s+)?(?:public\.)?([a-z_][a-z0-9_]*)\s*\(([\s\S]*?)\n\s*\)\s*;/gi;
    for (let m; (m = create.exec(sql));) {
      if (/\borganization_id\b/i.test(m[2]) && !found.has(m[1].toLowerCase())) found.set(m[1].toLowerCase(), file);
    }
    const alter = /alter\s+table\s+(?:if\s+exists\s+)?(?:only\s+)?(?:public\.)?([a-z_][a-z0-9_]*)\s+add\s+column\s+(?:if\s+not\s+exists\s+)?organization_id\b/gi;
    for (let m; (m = alter.exec(sql));) if (!found.has(m[1].toLowerCase())) found.set(m[1].toLowerCase(), file);
  }
  return found;
}

// The same check as re_wipe_coverage() plus the migration list, as ONE read-only query for
// the SQL editor — runs on a database that has not had 130 (production today). One row per
// problem; no rows back = the wipe clears every workspace table.
function wipeSql() {
  const known = [...migrationWorkspaceTables()].map(([t, f]) => `('${t}', '${f}')`).join(',\n    ');
  return `-- Read-only. Run in the Supabase SQL editor. Returns ONE ROW PER PROBLEM; no rows = admin_wipe_organization
-- clears every table with an organization_id column, and every workspace table migrations ${WIPE_FROM}+ create.
with recursive
wipe as (
  select regexp_replace(regexp_replace(coalesce(string_agg(p.prosrc, ' '), ''), '--[^\\n]*', '', 'g'), '/\\*.*?\\*/', '', 'g') as src
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace and n.nspname = 'public'
   where p.proname = 'admin_wipe_organization'),
org_tables as (
  select distinct c.relname::text as t
    from pg_attribute a
    join pg_class c on c.oid = a.attrelid and c.relkind in ('r', 'p')
    join pg_namespace n on n.oid = c.relnamespace and n.nspname = 'public'
   where a.attname = 'organization_id' and a.attnum > 0 and not a.attisdropped),
named as (select o.t from org_tables o, wipe w where w.src ~ ('\\m' || o.t || '\\M')),
cascades as (
  select cl.relname::text as child, pcl.relname::text as parent
    from pg_constraint con
    join pg_class cl on cl.oid = con.conrelid
    join pg_namespace n on n.oid = cl.relnamespace and n.nspname = 'public'
    join pg_class pcl on pcl.oid = con.confrelid
   where con.contype = 'f' and con.confdeltype = 'c'
     and not exists (select 1 from unnest(con.conkey) k join pg_attribute a on a.attrelid = con.conrelid and a.attnum = k where not a.attnotnull)),
reach(t) as (select t from named union select c.child from cascades c join reach r on c.parent = r.t),
known(t, migration) as (values
    ${known})
select o.t as table_name, 'not cleared by admin_wipe_organization' as problem, null::text as migration
  from org_tables o where o.t not in (select t from reach)
union all
select k.t, 'created by a migration but not in this database (migration not applied?)', k.migration
  from known k where k.t not in (select t from org_tables)
order by 1;`;
}
if (mode === 'wipe-sql') { console.log(wipeSql()); process.exit(0); }

// ── the SQL for the editor ───────────────────────────────────────────────────
function privilegeSql() {
  const rows = [
    ...APPEND_ONLY_TABLES.map((t) => `('${t}', 'append_only')`),
    ...IMMUTABLE_TABLES.map((t) => `('${t}', 'immutable')`),
    `('${CONTROL}', 'deletable')`,
  ].join(',\n    ');
  return `-- Read-only. Run in the Supabase SQL editor. Returns ONE ROW PER PROBLEM; no rows = every table is as intended.
-- append_only: no DELETE and no TRUNCATE for service_role, anon, authenticated or PUBLIC.
-- immutable:   also no UPDATE for service_role.   deletable: DELETE must still be held (the control).
with t(tbl, class) as (values
    ${rows}
), roles(r) as (values ('service_role'), ('anon'), ('authenticated'), ('public')),
privs(p) as (values ('DELETE'), ('TRUNCATE'), ('UPDATE')),
checked as (
  select t.tbl, t.class, roles.r as role, privs.p as privilege,
         has_table_privilege(roles.r, 'public.' || t.tbl, privs.p) as held,
         case
           when t.class = 'deletable' then privs.p = 'DELETE' and roles.r = 'service_role'
           when privs.p in ('DELETE', 'TRUNCATE') then false
           when privs.p = 'UPDATE' then t.class <> 'immutable' and roles.r = 'service_role'
         end as should_hold
    from t cross join roles cross join privs
   where not (privs.p = 'UPDATE' and roles.r <> 'service_role')
     and not (t.class = 'deletable' and (privs.p <> 'DELETE' or roles.r <> 'service_role'))
)
select tbl, class, role, privilege, held, should_hold
  from checked
 where held is distinct from should_hold
union all
-- Functions (migrations/136): none in public may be executable by anon, authenticated or PUBLIC.
select p.oid::regprocedure::text, 'function', r.r, 'EXECUTE', true, false
  from pg_proc p join pg_namespace n on n.oid = p.pronamespace
  cross join (values ('anon'), ('authenticated'), ('public')) r(r)
 where n.nspname = 'public' and has_function_privilege(r.r, p.oid, 'EXECUTE')
   and not exists (select 1 from pg_depend d where d.classid = 'pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e')
 order by 1, 3, 4;`;
}
if (mode === 'sql') { console.log(privilegeSql()); process.exit(0); }

// ── staging guard ────────────────────────────────────────────────────────────
const stagingPath = path.join(REPO, '.env.staging');
if (!fs.existsSync(stagingPath)) { console.error('REFUSING: .env.staging not found.'); process.exit(2); }
const stg = dotenv.parse(fs.readFileSync(stagingPath));
const prod = fs.existsSync(path.join(REPO, '.env')) ? dotenv.parse(fs.readFileSync(path.join(REPO, '.env'))) : {};
if (!stg.SUPABASE_URL || stg.SUPABASE_URL.includes(PROD_REF) || stg.SUPABASE_URL === prod.SUPABASE_URL) {
  console.error('REFUSING: .env.staging SUPABASE_URL is missing, the production project, or the same as .env.');
  process.exit(2);
}
const REST = stg.SUPABASE_URL.replace(/\/$/, '') + '/rest/v1';
const KEY = stg.SUPABASE_SERVICE_ROLE_KEY;
const sheaders = (extra) => ({ apikey: KEY, Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json', ...extra });

// A dropped connection to Supabase ("fetch failed") is retried, a few times, before it fails a run.
async function fetchRetry(url, init) {
  let last;
  for (let i = 0; i < 4; i++) {
    try { return await fetch(url, init); } catch (e) { last = e; await new Promise((r) => setTimeout(r, 600 * (i + 1))); }
  }
  throw last;
}
async function rest(method, p, body, extra) {
  const res = await fetchRetry(`${REST}${p}`, { method, headers: sheaders(extra), body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch { /* empty or not json */ }
  return { ok: res.ok, status: res.status, code: json && json.code, json, text };
}
async function countRows(table, filter) {
  const res = await fetchRetry(`${REST}/${table}?select=*${filter ? '&' + filter : ''}`, { method: 'HEAD', headers: sheaders({ Prefer: 'count=exact', Range: '0-0' }) });
  const m = /\/(\d+|\*)$/.exec(res.headers.get('content-range') || '');
  if (!res.ok && res.status !== 206) throw new Error(`count ${table} → HTTP ${res.status}`);
  return m && m[1] !== '*' ? Number(m[1]) : 0;
}
async function definitions() {
  const res = await fetchRetry(`${REST}/`, { headers: sheaders() });
  if (!res.ok) throw new Error(`could not read the API's table list (HTTP ${res.status})`);
  return (await res.json()).definitions || {};
}

// ── probe ────────────────────────────────────────────────────────────────────
async function probeTable(defs, table) {
  const props = (defs[table] || {}).properties || {};
  const col = props.id && props.id.format === 'uuid' ? 'id' : Object.keys(props).find((c) => props[c].format === 'uuid');
  if (!col) return { del: 'inconclusive (no uuid column)', upd: 'inconclusive (no uuid column)' };
  const read = (r) => (r.ok ? 'ALLOWED' : r.code === '42501' ? 'refused' : `inconclusive (${r.code || r.status})`);
  const del = await rest('DELETE', `/${table}?${col}=eq.${NIL}`, undefined, { Prefer: 'return=minimal' });
  const upd = await rest('PATCH', `/${table}?${col}=eq.${NIL}`, { [col]: NIL }, { Prefer: 'return=minimal' });
  return { del: read(del), upd: read(upd) };
}
function expectedFor(table, which) {
  // which: 'before' (107 only) or 'after' (107 + 112)
  if (IMMUTABLE_TABLES.includes(table)) return { del: 'refused', upd: 'refused' };
  if (table === CONTROL) return { del: 'ALLOWED', upd: 'ALLOWED' };
  const in107 = APPEND_ONLY_BY_MIGRATION[F107].includes(table);
  return { del: in107 || which === 'after' ? 'refused' : 'ALLOWED', upd: 'ALLOWED' };
}
async function runProbe() {
  const defs = await definitions();
  const with113 = flag('with-113');
  const tables = [
    ...APPEND_ONLY_BY_MIGRATION[F107], ...APPEND_ONLY_BY_MIGRATION[F112],
    ...(with113 ? APPEND_ONLY_BY_MIGRATION[F113] : []),
    // Migration 134's sign-up queue and blocks, only with --with-134.
    ...(flag('with-134') ? APPEND_ONLY_BY_MIGRATION['134_signup_approval.sql'] : []),
    // Migration 135's platform alerts, only with --with-135.
    ...(flag('with-135') ? APPEND_ONLY_BY_MIGRATION['135_platform_alerts.sql'] : []),
    ...IMMUTABLE_TABLES.filter((t) => (with113 || !IMMUTABLE_113.includes(t)) && (flag('with-117') || !IMMUTABLE_117.includes(t)) && (flag('with-118') || !IMMUTABLE_118.includes(t)) && (flag('with-125') || !IMMUTABLE_125.includes(t)) && (flag('with-127') || !IMMUTABLE_127.includes(t))),
    CONTROL,
  ];
  const results = [];
  for (const t of tables) results.push({ table: t, ...(await probeTable(defs, t)) });
  let mismatches = 0;
  console.log(`DELETE / UPDATE probes against staging (${new URL(stg.SUPABASE_URL).host}), each matching no row${expect ? `; expecting "${expect}"` : ''}\n`);
  console.log('table'.padEnd(32), 'delete'.padEnd(34), 'update');
  for (const r of results) {
    let note = '';
    if (expect) {
      const e = expectedFor(r.table, expect);
      const badDel = r.del !== e.del; const badUpd = !r.upd.startsWith('inconclusive') && r.upd !== e.upd;
      if (badDel || badUpd) { mismatches++; note = `   ✘ expected delete ${e.del}, update ${e.upd}`; }
    }
    console.log(r.table.padEnd(32), r.del.padEnd(34), r.upd + note);
  }
  if (flag('all')) {
    console.log('\nEvery other table in public (informational):');
    for (const t of Object.keys(defs).sort()) {
      if (tables.includes(t)) continue;
      const r = await probeTable(defs, t);
      console.log(t.padEnd(32), r.del.padEnd(34), r.upd);
    }
  }
  console.log('\nTRUNCATE cannot be probed through the API. Run `node scripts/append-only-verify.js sql` and paste the result into the SQL editor; no rows back = correct.');
  if (expect) console.log(mismatches ? `\n✘ ${mismatches} table(s) are not in the "${expect}" state` : `\n✔ all ${results.length} tables are in the "${expect}" state`);
  return mismatches === 0;
}

// ── flows ────────────────────────────────────────────────────────────────────
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// The platform-level tables have no organization_id: the admin trace, and the sign-up queue and
// blocks (migrations/134), and the platform alerts (migrations/135). They are probed like the
// rest, but no workspace flow writes to them.
const PLATFORM_TABLES = ['re_admin_actions', 're_signup_requests', 're_signup_blocks', 're_platform_alerts', 're_alert_deliveries', 're_process_starts'];
const PROTECTED = APPEND_ONLY_TABLES.filter((t) => !PLATFORM_TABLES.includes(t));
const results = [];
function record(ok, name, detail) { results.push({ ok, name, detail }); console.log(`  ${ok ? '✔' : '✘'} ${name}${detail ? ` — ${detail}` : ''}`); }
const D = (v) => (typeof v === 'string' ? v : JSON.stringify(v)).slice(0, 300);

async function runFlows() {
  const adminSecret = crypto.randomBytes(32).toString('hex');
  const API = `${BASE}/api`;
  const api = async (method, p, { token, body, admin } = {}) => {
    const headers = { Accept: 'application/json' };
    if (body) headers['Content-Type'] = 'application/json';
    if (token) headers.Authorization = `Bearer ${token}`;
    if (admin) headers.Authorization = `Bearer ${admin}`;
    const res = await fetch(API + p, { method, headers, body: body ? JSON.stringify(body) : undefined });
    const text = await res.text(); let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
    return { status: res.status, body: json ?? text };
  };
  const need = (r, what) => { if (r.status >= 400) throw new Error(`${what}: HTTP ${r.status} ${D(r.body)}`); return r.body; };

  console.log('▶ Start a server on the staging database (port 4001)');
  if (await fetch(`${BASE}/health`).then(() => true, () => false)) { console.error(`REFUSING: something is already listening on ${BASE}; teardown needs this script's own server.`); process.exit(2); }
  let log = '';
  const server = spawn(process.execPath, ['-r', 'dotenv/config', 'server.js'], {
    cwd: REPO, stdio: ['ignore', 'pipe', 'pipe'],
    env: stagingChildEnv(process.env, { PORT: String(PORT), DOTENV_CONFIG_PATH: '.env.staging', RE_DISABLE_CRON: 'true', SIGNUP_LIMIT_PER_IP_PER_HOUR: '1000', ADMIN_SECRET: adminSecret, NODE_ENV: 'development', ALLOWED_ORIGINS: BASE }),
  });
  server.stdout.on('data', (d) => { log += d; }); server.stderr.on('data', (d) => { log += d; });
  let healthy = false;
  for (let i = 0; i < 40 && !healthy; i++) { await sleep(750); try { healthy = (await fetch(`${BASE}/health`)).ok; } catch { /* booting */ } }
  if (!healthy) { server.kill(); console.error('server did not become healthy\n' + log.slice(-1500)); process.exit(1); }

  let userId = null; let email = null; let token = null; let org = null; let oldOrg = null;
  try {
    console.log('\n▶ 1. A disposable solo workspace with data');
    email = `aov-${Date.now()}-${crypto.randomBytes(3).toString('hex')}@example.com`;
    const reg = need(await api('POST', '/auth/register', { body: { email, password: 'Test1234!', full_name: 'Verify Tester', company_name: 'Verify Co', accepted_terms: true } }), 'register');
    await approveIfPending(api, adminSecret, reg);   // migrations/134: a new workspace waits for approval
    token = reg.token; userId = reg.user?.id || JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).sub;
    oldOrg = userId; org = userId;
    // Approval makes a new workspace a team at once, so its rows are written under the team id.
    const mine = await api('GET', '/re/settings/team', { token });
    const alreadyTeam = Boolean(mine.status === 200 && mine.body && mine.body.is_team);
    if (alreadyTeam) { org = mine.body.team.id; oldOrg = org; }
    const T = { token };
    const project = need(await api('POST', '/re/projects', { ...T, body: { name: 'Verify Estate' } }), 'project'); const projectId = project.id || project.project?.id;
    const mkUnit = async (n) => { const u = need(await api('POST', '/re/units', { ...T, body: { project_id: projectId, unit_number: n, list_price: 2000000 } }), 'unit'); return u.id || u.unit?.id; };
    const mkBuyer = async (name) => { const c = need(await api('POST', '/re/customers', { ...T, body: { full_name: name, phone: '08030000000', email: `${name.replace(/\s/g, '').toLowerCase()}@example.com` } }), 'customer'); return c.id || c.customer?.id; };
    const mkRes = async (unit, customer, withPlan = true) => {
      const r = need(await api('POST', '/re/reservations', { ...T, body: { unit_id: unit, customer_id: customer, ...(withPlan ? { plan: { total_amount: 2000000, number_of_installments: 2, frequency: 'monthly', start_date: '2027-01-15' } } : {}) } }), 'reservation');
      return r.id || r.reservation?.id;
    };
    const buyers = { A: await mkBuyer('Verify Alpha'), B: await mkBuyer('Verify Bravo'), C: await mkBuyer('Verify Charlie') };
    const res = { A: await mkRes(await mkUnit('V-A'), buyers.A), B: await mkRes(await mkUnit('V-B'), buyers.B, false), C: await mkRes(await mkUnit('V-C'), buyers.C) };
    const schedA = need(await api('GET', `/re/payments/schedule?limit=1000&reservation_id=${res.A}`, T), 'schedule');
    const inst1 = [...schedA].sort((a, b) => a.installment_number - b.installment_number)[0];
    need(await api('POST', `/re/payments/${inst1.id}/record`, { ...T, body: { amount: 500000, method: 'bank_transfer', reference: 'AOV-1' } }), 'record payment');
    need(await api('POST', `/re/customers/${buyers.A}/activities`, { ...T, body: { activity_type: 'call', notes: 'Verify call note' } }), 'activity');
    need(await api('POST', `/re/customers/${buyers.B}/activities`, { ...T, body: { activity_type: 'note', notes: 'Verify B note' } }), 'activity B');
    record(true, 'workspace, three buyers, three reservations, a payment and call notes created through the API');

    console.log('\n▶ 2. Rows in the protected tables the API cannot fill (service-role inserts into staging)');
    const ins = async (table, row) => { const r = await rest('POST', `/${table}`, row, { Prefer: 'return=representation' }); if (!r.ok) throw new Error(`insert ${table}: ${D(r.text)}`); return Array.isArray(r.json) ? r.json[0] : r.json; };
    const schedC = need(await api('GET', `/re/payments/schedule?limit=1000&reservation_id=${res.C}`, T), 'schedule C');
    const o = oldOrg;
    for (const who of ['A', 'B']) {
      await ins('re_messages', { organization_id: o, customer_id: buyers[who], sender_type: 'buyer', message: `Verify message ${who}` });
      await ins('re_agent_actions', { organization_id: o, agent_name: 'collections_agent', customer_id: buyers[who], action_type: 'followup', outcome: `Verify outcome ${who}` });
      await ins('re_portal_notifications', { organization_id: o, customer_id: buyers[who], type: 'document_ready', title: `Verify ${who}` });
    }
    await ins('re_payment_promises', { organization_id: o, schedule_id: inst1.id, customer_id: buyers.A, promised_date: '2027-01-20', promised_amount: 100 });
    await ins('re_notifications', { organization_id: o, channel: 'email', recipient: 'verify@example.com', body: 'Verify notification', status: 'skipped' });
    for (const who of ['A', 'C']) {
      const h = await ins('re_escrow_holdings', { organization_id: o, reservation_id: res[who], custodian_name: 'Verify Chambers', custodian_type: 'lawyer', amount_held: 1000000, received_on: '2027-01-10' });
      const rel = await ins('re_escrow_releases', { organization_id: o, holding_id: h.id, amount: 100000, released_on: '2027-01-12', recipient: 'Vendor' });
      await ins('re_escrow_documents', { organization_id: o, holding_id: h.id, release_id: rel.id, storage_path: `verify/${who}.pdf`, doc_kind: 'other' });
      await ins('re_documents', { organization_id: o, reservation_id: res[who], doc_type: 'allocation_letter', status: 'generated', storage_path: `verify/${who}-letter.pdf`, signature_data: 'Verify', signed_ip: '203.0.113.9' });
    }
    // A commission: the API only accrues one when the reservation has a sales rep, which this one does not.
    if ((await countRows('re_commissions', `reservation_id=eq.${res.A}`)) === 0) {
      const rep = await ins('re_sales_reps', { organization_id: o, user_id: userId });
      const pay = await rest('GET', `/re_payments?select=id&schedule_id=eq.${inst1.id}&limit=1`);
      if (!pay.ok || !pay.json.length) throw new Error('the recorded payment was not found');
      await ins('re_commissions', { organization_id: o, sales_rep_id: rep.id, reservation_id: res.A, payment_id: pay.json[0].id, rate: 1, base_amount: 500000, amount: 5000 });
    }
    const conv = await ins('re_ai_conversations', { organization_id: o, user_id: userId, question: 'Verify question', answer: 'Verify answer', question_category: 'collections' });
    await ins('re_ai_feedback', { organization_id: o, conversation_id: conv.id, question: 'Verify question', answer: 'Verify answer', feedback: 'positive' });
    const run = await ins('re_reconciliation_runs', { organization_id: o, provider: 'bank_transfer', period_start: '2027-01-01', period_end: '2027-01-07', status: 'clean' });
    await ins('re_reconciliation_items', { organization_id: o, reconciliation_run_id: run.id, status: 'matched' });
    await ins('re_decision_ledger', { organization_id: o, customer_id: buyers.A, recommendation_type: 'stress_review', archta_recommendation: {}, human_decision: {}, was_override: false });
    await ins('re_forecast_snapshots', { organization_id: o, project_id: projectId, generated_on: '2027-01-01', period_start: '2027-01-01', period_end: '2027-01-31', methodology_version: 'rules-v1', data_sufficient: false });
    await ins('re_admin_actions', { action: 'admin.verify_script', target_org_id: o, target_user_email: email, summary: 'append-only-verify.js disposable account' });
    // Migration 113's two (an inquiry and its first stage event) are filled through the API, which
    // writes both. Buyer C, because steps 5 and 6 count what erasure leaves for A and B.
    const inq = await api('POST', '/re/inquiries', { ...T, body: { source: 'walk_in', notice_given: true, project_id: projectId, customer_id: buyers.C } });
    const no113 = inq.status === 503 && !flag('with-113');
    if (no113) console.log('  · inquiries: migration 113 is not applied on staging (pass --with-113 once it is)');
    else need(inq, 'inquiry');
    void schedC;

    const orgTables = Object.entries(await definitions()).filter(([, d]) => d.properties && d.properties.organization_id).map(([t]) => t).sort();
    const snapshot = async (id) => { const s = {}; for (const t of orgTables) s[t] = await countRows(t, `organization_id=eq.${id}`); return s; };
    const before = await snapshot(o);
    const missing = PROTECTED.filter((t) => !before[t] && !(no113 && APPEND_ONLY_BY_MIGRATION[F113].includes(t)));
    record(missing.length === 0, `a row exists in every one of the ${PROTECTED.length} protected workspace tables`, missing.length ? `missing: ${missing.join(', ')}` : `${Object.values(before).filter(Boolean).length} of ${orgTables.length} organization_id tables hold rows`);

    console.log('\n▶ 3. Convert the solo workspace to a team (migration 111)');
    const team = alreadyTeam ? { status: 0 } : await api('POST', '/re/settings/team', { ...T, body: { name: 'Verify Team' } });
    if (alreadyTeam) {
      console.log('  · approval already made this workspace a team (migration 111 ran then): nothing to convert');
    } else if (team.status === 201) {
      org = team.body.team.id;
      const after = await snapshot(org); const left = await snapshot(oldOrg);
      // The conversion writes its own 'team.created' audit entry, under the NEW id: that one extra row is expected.
      const stranded = orgTables.filter((t) => left[t] > 0); const lost = orgTables.filter((t) => after[t] !== before[t] + (t === 're_audit_log' ? 1 : 0));
      record(stranded.length === 0, 'nothing is left under the old solo id in any table', stranded.map((t) => `${t}:${left[t]}`).join(', '));
      record(lost.length === 0, `every table holds the rows it held, under the team id (${team.body.rows} rows moved; the audit log also gains its own team.created entry)`, lost.map((t) => `${t}:${after[t]}/${before[t]}`).join(', '));
      record((team.body.failed || []).length === 0, 'the response reports no failed table');
    } else if (team.status === 503) {
      record(expect === 'before', 'conversion: migration 111 is not applied on staging, so the workspace stayed solo (the rest of the flows still run)' + (expect === 'before' ? ' — expected in the "before" state' : ''), D(team.body));
    } else { record(false, 'conversion', `HTTP ${team.status} ${D(team.body)}`); }

    console.log('\n▶ 4. The screens still load, with the data in them');
    const T2 = { token };
    const getRetry = async (p) => { let r; for (let i = 0; i < 3; i++) { r = await api('GET', p, T2); if (r.status !== 503) break; await sleep(1500); } return r; };   // a 503 is the session check timing out, not the screen
    const expectList = async (p, test, what) => { const r = await getRetry(p); const ok = r.status === 200 && test(r.body); record(ok, `GET ${p}`, ok ? what : `HTTP ${r.status} ${D(r.body)}`); };
    const arr = (b) => (Array.isArray(b) ? b : b.rows || b.data || b.items || Object.values(b).find(Array.isArray) || []);
    await expectList('/re/customers', (b) => arr(b).length >= 3, 'the three buyers');
    await expectList('/re/projects', (b) => arr(b).length >= 1, 'the project');
    await expectList('/re/units', (b) => arr(b).length >= 3, 'the units');
    await expectList('/re/reservations', (b) => arr(b).length >= 3, 'the reservations');
    await expectList(`/re/payments/schedule?limit=1000&reservation_id=${res.A}`, (b) => arr(b).length === 2, 'the two installments');
    await expectList('/re/documents', () => true, 'ok');
    await expectList('/re/commissions', () => true, 'ok');
    await expectList('/re/escrow', () => true, 'ok');
    await expectList('/re/tasks', () => true, 'ok');
    await expectList('/re/settings', (b) => !!b, 'ok');
    const dash = await getRetry('/re/dashboard'); record(dash.status === 200, 'GET /re/dashboard', dash.status === 200 ? 'ok' : `HTTP ${dash.status} ${D(dash.body)}`);

    console.log('\n▶ 5. NDPR: partial erasure and anonymisation of a buyer who has money (buyer A)');
    const snapProtected = async () => { const s = {}; for (const t of PROTECTED) s[t] = await countRows(t, `organization_id=eq.${org}`); return s; };
    const preErase = await snapProtected();
    const partial = await rest('POST', '/rpc/re_erase_buyer_partial', { p_org: org, p_customer: buyers.A, p_anonymise_after: '2031-06-30' });
    record(partial.ok, 're_erase_buyer_partial runs', partial.ok ? '' : D(partial.text));
    await rest('PATCH', `/re_customers?id=eq.${buyers.A}`, { erasure_anonymise_after: '2020-01-01' });
    const anon = await rest('POST', '/rpc/re_anonymise_buyer', { p_org: org, p_customer: buyers.A });
    record(anon.ok, 're_anonymise_buyer runs', anon.ok ? '' : D(anon.text));
    const postErase = await snapProtected();
    const changed = PROTECTED.filter((t) => postErase[t] !== preErase[t]);
    record(changed.length === 0, 'erasure and anonymisation deleted NO row in any protected table (they scrub in place)', changed.map((t) => `${t}:${preErase[t]}→${postErase[t]}`).join(', '));
    const docA = await rest('GET', `/re_documents?select=storage_path,signature_data,signed_ip&reservation_id=eq.${res.A}`);
    record(docA.ok && docA.json.every((d) => !d.storage_path && !d.signature_data && !d.signed_ip), 'the buyer\'s document rows stay, with file path, signature and signing IP cleared', D(docA.json));
    const msgA = await rest('GET', `/re_messages?select=message&customer_id=eq.${buyers.A}`);
    record(msgA.ok && msgA.json.length === 1 && !/Verify message/.test(msgA.json[0].message), 'the buyer\'s message is kept but its text is erased', D(msgA.json));

    console.log('\n▶ 6. NDPR: hard delete of a buyer with no money (buyer B)');
    const rowsB = async () => { const s = {}; for (const t of ['re_messages', 're_activities', 're_agent_actions', 're_portal_notifications', 're_payment_promises']) s[t] = await countRows(t, `customer_id=eq.${buyers.B}`); return s; };
    await ins('re_payment_promises', { organization_id: org, schedule_id: inst1.id, customer_id: buyers.B, promised_date: '2027-02-01', promised_amount: 100, status: 'kept' });
    const bBefore = await rowsB();
    const hard = await rest('POST', '/rpc/re_hard_delete_buyer', { p_org: org, p_customer: buyers.B });
    record(hard.ok, 're_hard_delete_buyer runs', hard.ok ? '' : D(hard.text));
    const bAfter = await rowsB();
    record(Object.values(bBefore).every((n) => n > 0) && Object.values(bAfter).every((n) => n === 0), 'the buyer\'s messages, activities, agent actions, portal notifications and promises are gone', JSON.stringify({ bBefore, bAfter }));
    record((await countRows('re_customers', `id=eq.${buyers.B}`)) === 0, 'the buyer is gone');
    record((await countRows('re_messages', `customer_id=eq.${buyers.A}`)) === 1, 'the other buyer\'s rows are untouched');

    console.log('\n▶ 7. A reservation delete cascades into the protected tables (buyer C)');
    const cBefore = {}; const via = { re_escrow_holdings: `reservation_id=eq.${res.C}`, re_documents: `reservation_id=eq.${res.C}`, re_commissions: `reservation_id=eq.${res.C}` };
    for (const [t, f] of Object.entries(via)) cBefore[t] = await countRows(t, f);
    const casc = await rest('DELETE', `/re_reservations?id=eq.${res.C}`, undefined, { Prefer: 'return=minimal' });
    record(casc.ok, 'DELETE re_reservations as service_role succeeds', casc.ok ? '' : D(casc.text));
    const gone = []; for (const [t, f] of Object.entries(via)) if (await countRows(t, f) !== 0) gone.push(t);
    record(gone.length === 0 && cBefore.re_escrow_holdings > 0 && cBefore.re_documents > 0, 'its escrow holding, releases, escrow documents, documents and commissions are removed with it', JSON.stringify({ cBefore, notGone: gone }));
    record((await countRows('re_escrow_holdings', `reservation_id=eq.${res.A}`)) === 1, 'another reservation\'s escrow is untouched');
  } catch (err) {
    record(false, 'a flow step failed', err.message);
  } finally {
    console.log('\n▶ 8. Admin wipe, then teardown (always)');
    try {
      if (userId) {
        const wipeBefore = org ? await Promise.all([...new Set([org, oldOrg])].map((id) => countRows('re_projects', `organization_id=eq.${id}`))) : [];
        const del = await api('DELETE', `/admin/users/${userId}`, { admin: adminSecret });
        record(del.status >= 200 && del.status < 300, `DELETE /api/admin/users/:id (runs admin_wipe_organization) → HTTP ${del.status}`, del.status < 300 ? '' : D(del.body));
        const defs = await definitions();
        const orgTables = Object.entries(defs).filter(([, d]) => d.properties && d.properties.organization_id).map(([t]) => t);
        const left = [];
        for (const id of new Set([org, oldOrg].filter(Boolean))) for (const t of orgTables) { const n = await countRows(t, `organization_id=eq.${id}`); if (n) left.push(`${t}:${n}`); }
        record(left.length === 0 && wipeBefore.some((n) => n > 0), 'the wipe left nothing in any organization_id table — protected ones included', left.join(', '));
        const trace = await countRows('re_admin_actions', `target_org_id=eq.${oldOrg}`);
        record(trace >= 1, 're_admin_actions keeps the operator\'s trace of it (one row stays on staging per run)', String(trace));
        const users = await rest('GET', `/users?select=id&email=eq.${encodeURIComponent(email)}`);
        record(users.ok && users.json.length === 0, 'the account itself is gone');
      } else record(true, '(no account was created)');
    } catch (e) { record(false, 'teardown failed — delete the account by hand', e.message); }
    const gone = new Promise((r) => server.once('exit', r)); server.kill(); await Promise.race([gone, sleep(3000)]);
  }
  const failed = results.filter((r) => !r.ok);
  console.log(`\n════ ${results.length - failed.length} passed, ${failed.length} failed ════`);
  for (const f of failed) console.log(`FAIL ${f.name}${f.detail ? ` — ${f.detail}` : ''}`);
  return failed.length === 0;
}

// ── wipe ─────────────────────────────────────────────────────────────────────
// Checks THROW on a failed query: a coverage check that cannot read the catalogue must not
// pass by reading nothing.
async function runWipe() {
  console.log(`admin_wipe_organization coverage on staging (${new URL(stg.SUPABASE_URL).host})\n`);
  const r = await rest('POST', '/rpc/re_wipe_coverage', {});
  if (!r.ok) {
    if (r.code === 'PGRST202' || r.status === 404) throw new Error('re_wipe_coverage() is not on this database: apply migrations/130_security_hygiene.sql first (or use `wipe-sql` in the SQL editor).');
    throw new Error(`re_wipe_coverage() → HTTP ${r.status} ${r.code || ''}`.trim());
  }
  const rows = Array.isArray(r.json) ? r.json : [];
  if (rows.length < 10) throw new Error(`re_wipe_coverage() returned ${rows.length} rows; expected every workspace table`);
  const byName = new Map(rows.map((row) => [row.table_name, row]));
  const uncovered = rows.filter((row) => row.covered !== true).map((row) => row.table_name);
  const known = migrationWorkspaceTables();
  const absent = [...known].filter(([t]) => !byName.has(t)).map(([t, f]) => `${t} (${f})`);
  const lacking = [...known].filter(([t]) => byName.has(t) && byName.get(t).covered !== true).map(([t, f]) => `${t} (${f})`);
  record(uncovered.length === 0, `every one of the ${rows.length} tables with an organization_id column is cleared by the wipe (named, or reached by a NOT NULL ON DELETE CASCADE chain)`,
    uncovered.length ? `NOT CLEARED: ${uncovered.join(', ')}` : `${rows.filter((row) => row.named).length} named in the function`);
  record(absent.length === 0, `every workspace table migrations ${WIPE_FROM}+ create is in the database (${known.size} found in the files)`,
    absent.length ? `MISSING (migration not applied?): ${absent.join(', ')}` : '');
  record(lacking.length === 0, `the wipe clears every one of them`, lacking.length ? `NOT CLEARED: ${lacking.join(', ')}` : '');
  const failed = results.filter((x) => !x.ok);
  console.log(`\n════ ${results.length - failed.length} passed, ${failed.length} failed ════`);
  return failed.length === 0;
}

(async () => {
  let ok = true;
  if (mode === 'wipe') ok = await runWipe();
  if (mode === 'probe') ok = await runProbe();
  if (mode === 'flows') { if (expect) ok = (await runProbe()) && ok; ok = (await runFlows()) && ok; }
  process.exit(ok ? 0 : 1);
})().catch((e) => { console.error('ERROR:', e.message); process.exit(1); });
