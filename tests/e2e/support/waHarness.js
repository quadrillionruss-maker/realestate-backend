// tests/e2e/support/waHarness.js — shared plumbing for the WhatsApp automation /
// consent end-to-end tests (whatsapp-automation.js = REST, whatsapp-browser.js = browser).
//
// STAGING ONLY. The harness refuses to run unless .env.staging exists and does not
// name the production project. It starts its OWN server on :4001 (refusing if the
// port is taken), with
//   - provider calls stubbed (support/stubProviders.js): nothing is ever sent;
//   - a one-off ADMIN_SECRET and CREDENTIALS_ENCRYPTION_KEY, in that process only;
//   - cron off, receipt PDFs off;
// and a second tiny static server on :4002 serving frontend/ so the browser is
// genuinely CROSS-ORIGIN (page on :4002, API on :4001, config.js overridden).
// It never opens a database connection: everything goes through the app's REST API
// and the admin API of that server. Teardown deletes every account it made and then
// verifies, throwing on any error.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { spawn } = require('child_process');

const REPO = path.resolve(__dirname, '..', '..', '..');
const { ensureTeam } = require('./signupApproval');
const projectRefs = require('../../../src/config/projectRefs'); // the ONE place the project refs are written (src/config/projectRefs.js)
const { stagingChildEnv } = require('../../../src/config/stagingGuard'); // a staging server must not inherit production's keys (item 6)
const PROD_REF = projectRefs.PRODUCTION_REF;
const API_PORT = 4001;
const FRONT_PORT = 4002;
const BASE = `http://localhost:${API_PORT}`;
const API = `${BASE}/api`;
const FRONT = `http://localhost:${FRONT_PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function guardStaging() {
  const envPath = path.join(REPO, '.env.staging');
  if (!fs.existsSync(envPath)) throw new Error('REFUSING: .env.staging not found.');
  const url = (fs.readFileSync(envPath, 'utf8').match(/^SUPABASE_URL=(.*)$/m) || [])[1] || '';
  if (!url || url.includes(PROD_REF)) throw new Error(`REFUSING: .env.staging SUPABASE_URL is not a staging project (${url}).`);
  return new URL(url).host;
}

class Stack {
  constructor() {
    this.stubDir = fs.mkdtempSync(path.join(os.tmpdir(), 'archta-wa-e2e-'));
    this.adminSecret = crypto.randomBytes(32).toString('hex');
    this.tag = `wae2e-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`;
    this.accounts = [];     // every account created, for teardown
    this.groups = [];       // groups created (cannot be deleted over REST)
    this.serverLog = '';
    this.server = null;
    this.front = null;
  }

  // extraEnv: variables for this server process only (never written to a file).
  async start({ extraEnv = {} } = {}) {
    const host = guardStaging();
    if (await fetch(BASE + '/health').then(() => true, () => false)) throw new Error(`something is already listening on ${BASE}`);
    if (await fetch(FRONT + '/').then(() => true, () => false)) throw new Error(`something is already listening on ${FRONT}`);
    fs.writeFileSync(path.join(this.stubDir, 'control.json'), JSON.stringify({ graph: 'ok' }));
    this.server = spawn(process.execPath,
      ['-r', path.join(__dirname, 'stubProviders.js'), '-r', 'dotenv/config', 'server.js'], {
        cwd: REPO,
        env: stagingChildEnv(process.env, {
           PORT: String(API_PORT), DOTENV_CONFIG_PATH: '.env.staging', NODE_ENV: 'development',
          RE_DISABLE_CRON: 'true', SIGNUP_LIMIT_PER_IP_PER_HOUR: '1000', RE_AUTO_RECEIPTS: 'false', ADMIN_SECRET: this.adminSecret,
          // No platform WhatsApp App Secret: each workspace's own secret is what signs (#17).
          WHATSAPP_APP_SECRET: '',
          CREDENTIALS_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'),
          ALLOWED_ORIGINS: FRONT, APP_URL: FRONT, E2E_STUB_DIR: this.stubDir, E2E_AGENT_TRIGGER: '1', E2E_REPO: REPO,
          ...extraEnv,
        }),
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    this.server.stdout.on('data', (d) => { this.serverLog += d; });
    this.server.stderr.on('data', (d) => { this.serverLog += d; });
    let healthy = false;
    for (let i = 0; i < 60 && !healthy; i++) {
      await sleep(750);
      try { healthy = (await fetch(BASE + '/health')).ok; } catch { /* booting */ }
    }
    if (!healthy) throw new Error('server did not become healthy:\n' + this.serverLog.slice(-1500));
    this.dbHost = host;
  }

  // The cross-origin page host: frontend/ as-is except config.js, which points at :4001.
  startFront() {
    const root = path.join(REPO, 'frontend');
    const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
      '.png': 'image/png', '.svg': 'image/svg+xml', '.json': 'application/json', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json' };
    this.front = http.createServer((req, res) => {
      const pathname = decodeURIComponent(new URL(req.url, FRONT).pathname);
      if (pathname === '/config.js') {
        res.writeHead(200, { 'Content-Type': types['.js'] });
        return res.end(`window.__API_BASE__ = ${JSON.stringify(API)};`);
      }
      const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
      const file = path.normalize(path.join(root, rel));
      if (!file.startsWith(root) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); return res.end('not found'); }
      res.writeHead(200, { 'Content-Type': types[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
      fs.createReadStream(file).pipe(res);
    });
    return new Promise((resolve) => this.front.listen(FRONT_PORT, resolve));
  }

  // ── Stub control and observation ────────────────────────────────────────
  setGraph(mode) { fs.writeFileSync(path.join(this.stubDir, 'control.json'), JSON.stringify({ graph: mode })); }
  calls(kind) {
    let text = ''; try { text = fs.readFileSync(path.join(this.stubDir, 'calls.jsonl'), 'utf8'); } catch { return []; }
    const all = text.split('\n').filter(Boolean).map((l) => JSON.parse(l));
    return kind ? all.filter((c) => c.kind === kind) : all;
  }
  mark() { return this.calls().length; }
  since(mark, kind) { return this.calls().slice(mark).filter((c) => !kind || c.kind === kind); }

  async runAgent(agent, orgId, timeoutMs = 90000) {
    const id = `${agent}-${crypto.randomBytes(4).toString('hex')}.json`;
    fs.writeFileSync(path.join(this.stubDir, 'agent-requests', id), JSON.stringify({ agent, orgId }));
    const out = path.join(this.stubDir, 'agent-results', id);
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (fs.existsSync(out)) return JSON.parse(fs.readFileSync(out, 'utf8'));
      await sleep(250);
    }
    throw new Error(`agent ${agent} did not finish within ${timeoutMs}ms`);
  }

  // ── REST ─────────────────────────────────────────────────────────────────
  async call(method, p, { token, body, admin, headers = {}, raw } = {}) {
    const h = { Accept: 'application/json', ...headers };
    if (body !== undefined) h['Content-Type'] = 'application/json';
    if (token) h.Authorization = 'Bearer ' + token;
    if (admin) h.Authorization = 'Bearer ' + this.adminSecret;
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 60000);
    try {
      const res = await fetch((p.startsWith('http') ? '' : API) + p, {
        method, headers: h, signal: ctl.signal,
        body: raw !== undefined ? raw : (body !== undefined ? JSON.stringify(body) : undefined),
      });
      const text = await res.text();
      let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
      return { status: res.status, body: json ?? text };
    } finally { clearTimeout(timer); }
  }

  // ── Accounts ─────────────────────────────────────────────────────────────
  async register(label) {
    const email = `${this.tag}-${label}@example.com`.toLowerCase(); // stored lowercased
    const password = 'Test1234!';
    const r = await this.call('POST', '/auth/register', {
      body: { email, password, full_name: `E2E ${label}`, company_name: `E2E ${this.tag}`, accepted_terms: true } });
    if (r.status >= 300) throw new Error(`register ${label}: HTTP ${r.status} ${JSON.stringify(r.body).slice(0, 300)}`);
    const token = r.body.token;
    const id = r.body.user?.id || JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).sub;
    // migrations/134: a new workspace waits for the platform operator; a disposable account
    // approves itself through this server's admin API (no-op where nothing is pending).
    if (r.body.signup_status === 'pending') {
      const ok = await this.call('POST', `/admin/signups/${id}/approve`, { admin: true, body: { actor: 'e2e' } });
      if (ok.status !== 200) throw new Error(`approve ${label}: HTTP ${ok.status} ${JSON.stringify(ok.body).slice(0, 200)}`);
    }
    const acct = { label, email, password, token, id, workspace: null, role: null };
    this.accounts.push(acct);
    return acct;
  }

  // An owner with a team (so roles can be invited), and one account per role joined to it.
  async workspace(name, roles = []) {
    const owner = await this.register(`${name}-owner`);
    const team = await ensureTeam(this.call.bind(this), owner.token, `${this.tag} ${name}`);
    if (team.status >= 300) throw new Error(`create team ${name}: HTTP ${team.status} ${JSON.stringify(team.body)}`);
    if (team.body?.token) owner.token = team.body.token;
    owner.role = 'owner'; owner.workspace = team.body?.team?.id || team.body?.id || null;
    const members = { owner };
    if (roles.includes('branch_manager')) {
      // A branch manager can only join a workspace that is a branch of a group. The group row
      // is not removed by the admin wipe (parent_organizations is in no wipe list), so it is named
      // with this run's tag and reported at the end.
      const g = await this.call('POST', '/re/group', { token: owner.token, body: { name: `${this.tag} group` } });
      if (g.status >= 300) throw new Error(`create group: HTTP ${g.status} ${JSON.stringify(g.body)}`);
      const at = await this.call('POST', '/re/group/branches', { token: owner.token, body: { group_id: g.body.id, team_id: owner.workspace } });
      if (at.status >= 300) throw new Error(`attach branch: HTTP ${at.status} ${JSON.stringify(at.body)}`);
      this.groups.push({ id: g.body.id, name: `${this.tag} group` });
    }
    for (const role of roles) {
      const m = await this.register(`${name}-${role}`);
      const inv = await this.call('POST', '/re/settings/team/invite', { token: owner.token, body: { email: m.email, role } });
      if (inv.status >= 300) throw new Error(`invite ${role}: HTTP ${inv.status} ${JSON.stringify(inv.body)}`);
      // An invitee gets a seat only by using the link, even with an account already.
      const link = /token=([0-9a-f]{64})/.exec(inv.body.invite_url || '');
      if (!link) throw new Error(`invite ${role}: no invitation link came back`);
      const acc = await this.call('POST', '/auth/invite/accept', { token: m.token, body: { token: link[1] } });
      if (acc.status >= 300) throw new Error(`accept ${role}: HTTP ${acc.status} ${JSON.stringify(acc.body)}`);
      m.role = role;
      members[role] = m;
    }
    return members;
  }

  // Delete every account made (non-owners first, owners last), then VERIFY; every query
  // error throws, and so does any leftover.
  async teardown() {
    // Let any receipt render or other background write finish before the workspaces go (support/quiesce.js).
    await require('./quiesce').quiesce({ base: BASE, adminSecret: this.adminSecret });
    const problems = [];
    const nonOwners = this.accounts.filter((a) => a.role !== 'owner');
    const owners = this.accounts.filter((a) => a.role === 'owner');
    const ordered = [...nonOwners, ...owners];
    const del = async (a) => {
      const r = await this.call('DELETE', `/admin/users/${a.id}`, { admin: true });
      if (r.status >= 300) problems.push(`delete ${a.email}: HTTP ${r.status} ${JSON.stringify(r.body).slice(0, 200)}`);
    };
    // A member still referenced from the workspace (a Sales Executive with live reservations,
    // a message sent, a case opened) is refused with 409 while the workspace lives. Take them out
    // of it through the owner's own API, so deleting the owner (then its last active member)
    // wipes the workspace with everything in it; delete them after that.
    const blocked = [];
    for (const a of nonOwners) {
      const r = await this.call('DELETE', `/admin/users/${a.id}`, { admin: true });
      if (r.status === 409) blocked.push(a);
      else if (r.status >= 300) problems.push(`delete ${a.email}: HTTP ${r.status} ${JSON.stringify(r.body).slice(0, 200)}`);
    }
    if (blocked.length) {
      const ours = new Set(this.accounts.map((a) => a.email));
      for (const o of owners.filter((x) => x.workspace)) {
        const imp = await this.call('POST', `/admin/workspaces/${o.workspace}/impersonate`, { admin: true });
        if (imp.status >= 300 || !imp.body?.token) { problems.push(`teardown: impersonate ${o.email}: HTTP ${imp.status}`); continue; }
        const as = { token: imp.body.token, headers: { 'X-Workspace-Id': o.workspace } };
        const team = await this.call('GET', '/re/settings/team', as);
        if (team.status >= 300 || !Array.isArray(team.body?.members)) { problems.push(`teardown: team of ${o.email}: HTTP ${team.status}`); continue; }
        for (const m of team.body.members) {
          const email = m.users?.email || m.email;
          if (m.status !== 'active' || m.role === 'owner' || !ours.has(email)) continue;
          const rm = await this.call('PATCH', `/re/settings/team/${m.id}`, { ...as, body: { status: 'removed' } });
          if (rm.status >= 300) problems.push(`teardown: remove ${email} from ${o.email}'s workspace: HTTP ${rm.status}`);
        }
      }
    }
    for (const a of owners) await del(a);
    for (const a of blocked) await del(a);
    const users = await this.call('GET', '/admin/users', { admin: true });
    if (users.status !== 200 || !Array.isArray(users.body)) throw new Error(`teardown check: GET /admin/users → HTTP ${users.status}`);
    const leftUsers = users.body.filter((u) => String(u.email).includes(this.tag));
    const ws = await this.call('GET', '/admin/workspaces', { admin: true });
    if (ws.status !== 200 || !Array.isArray(ws.body)) throw new Error(`teardown check: GET /admin/workspaces → HTTP ${ws.status}`);
    const leftWs = ws.body.filter((w) => String(w.name || w.workspace_name || '').includes(this.tag) || String(w.owner_email || '').includes(this.tag));
    if (leftUsers.length) problems.push(`${leftUsers.length} user(s) still exist: ${leftUsers.map((u) => u.email).join(', ')}`);
    if (leftWs.length) problems.push(`${leftWs.length} workspace(s) still exist`);
    return { deleted: ordered.length, problems, usersChecked: users.body.length, workspacesChecked: ws.body.length };
  }

  async stop() {
    if (this.front) await new Promise((r) => this.front.close(r));
    if (this.server) { const gone = new Promise((r) => this.server.once('exit', r)); this.server.kill(); await Promise.race([gone, sleep(4000)]); }
    try { fs.rmSync(this.stubDir, { recursive: true, force: true }); } catch { /* temp */ }
  }
}

// A tiny assertion recorder: failures are collected, never thrown, so one run reports everything.
function makeChecks() {
  const results = [];
  let section = '';
  return {
    results,
    section(name) { section = name; console.log(`\n▶ ${name}`); },
    check(name, ok, detail) {
      results.push({ section, name, ok: Boolean(ok), detail });
      console.log(`  ${ok ? '✔' : '✘'} ${name}${ok || detail === undefined ? '' : '  → ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 400)}`);
      return Boolean(ok);
    },
    summary() {
      const failed = results.filter((r) => !r.ok);
      console.log(`\n════ ${results.length - failed.length} passed, ${failed.length} failed ════`);
      for (const f of failed) console.log(`FAIL [${f.section}] ${f.name} ${f.detail === undefined ? '' : JSON.stringify(f.detail).slice(0, 300)}`);
      return failed.length;
    },
  };
}

module.exports = { Stack, makeChecks, REPO, API, BASE, FRONT, sleep };
