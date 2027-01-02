// signupApproval.js — disposable test accounts and sign-up approval (migrations/134).
//
// On a database with 134 a new account's own workspace waits for the platform operator: every
// /api/re request is 403 SIGNUP_PENDING until it is approved. A staging script that registers
// an owner and then builds a workspace approves its own account through the admin API of the
// server it started (a one-off ADMIN_SECRET, never written to a file), exactly as the operator
// would. Where the register answer carries no 'pending' status (a database without 134, or an
// account made with an invitation link), this does nothing.
//
// `api` is the calling script's own helper: api(method, path, { admin, body }) → { status, body }.
'use strict';

function userIdOf(registered) {
  if (registered && registered.user && registered.user.id) return registered.user.id;
  return JSON.parse(Buffer.from(String(registered.token).split('.')[1], 'base64url').toString()).sub;
}

async function approveIfPending(api, adminSecret, registered) {
  if (!registered || registered.signup_status !== 'pending') return false;
  if (!adminSecret) throw new Error('this account is waiting for approval and no admin secret was given to approve it');
  const r = await api('POST', `/admin/signups/${userIdOf(registered)}/approve`, { admin: adminSecret, body: { actor: 'e2e' } });
  if (!r || r.status !== 200) {
    throw new Error(`approving the disposable account: HTTP ${r && r.status} ${JSON.stringify(r && r.body).slice(0, 200)}`);
  }
  return true;
}

// Approving a sign-up now makes the workspace a team (signupService.makeTeam), so "create a team
// with this name" means renaming the one that is there. Where none is (a database without 134),
// it is made as before. Same answer shape as POST /re/settings/team.
async function ensureTeam(api, token, name) {
  const now = await api('GET', '/re/settings/team', { token });
  if (!(now && now.status === 200 && now.body && now.body.is_team)) {
    return api('POST', '/re/settings/team', { token, body: { name } });
  }
  const renamed = await api('PATCH', '/re/settings/team', { token, body: { name } });
  if (renamed.status !== 200) return renamed;
  return { ...renamed, status: 201, body: { team: { ...now.body.team, name }, moved: {}, rows: 0, failed: [] } };
}

module.exports = { approveIfPending, ensureTeam, userIdOf };
