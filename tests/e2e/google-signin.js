// tests/e2e/google-signin.js — item 3 (audit C1-H4): Google sign-in is held to the
// password sign-in's rules. End to end over REST, against STAGING.
//
//   node tests/e2e/google-signin.js
//
// The server runs with a made-up GOOGLE_CLIENT_ID, and Google's key URL is answered by
// support/stubProviders.js from a key pair generated here, so tokens signed by this script
// verify exactly as Google's would (RS256, audience, issuer). Nothing reaches Google.
//
//   1. an existing password account is never linked by email (409 GOOGLE_LINK_REQUIRED)
//   2. a new account needs the Terms in the same request (400 TERMS_REQUIRED, nothing made)
//   3. an invited address follows the invitation rule (refused without its link, joins with it)
//   4. linking needs the password, and the same address; /me says linked, never the Google id
//   5. with 2FA on, Google gets a 2FA-pending token only; it opens nothing; the code finishes
//   6. unlinking needs the password; afterwards Google is refused again; a Google-only
//      account cannot unlink; re-linking needs the code as well
//   7. a locked account is refused through Google too
//
// No database connection is opened by this script; accounts are torn down and verified.
'use strict';
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const speakeasy = require('speakeasy');
const { Stack, makeChecks } = require('./support/waHarness');

const CLIENT_ID = 'e2e-client.apps.googleusercontent.com';

(async () => {
  const stack = new Stack();
  const { check, section, summary } = makeChecks();
  let teardownError = null;
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  fs.writeFileSync(path.join(stack.stubDir, 'google-jwks.json'),
    JSON.stringify({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'e2e-kid', alg: 'RS256', use: 'sig' }] }));
  const google = (sub, email, extra = {}) => jwt.sign({ sub, email, email_verified: true, name: 'E2E Google', ...extra }, privateKey,
    { algorithm: 'RS256', keyid: 'e2e-kid', audience: CLIENT_ID, issuer: 'https://accounts.google.com', expiresIn: '10m' });
  const code = (secret, offsetSteps = 0) => speakeasy.totp({ secret, encoding: 'base32', time: Math.floor(Date.now() / 1000) + offsetSteps * 30 });

  try {
    section('0. A staging server with Google sign-in configured (fake client id, stubbed keys)');
    await stack.start({ extraEnv: { GOOGLE_CLIENT_ID: CLIENT_ID } });
    const cfg = await stack.call('GET', '/auth/config');
    check('GET /auth/config offers Google', cfg.status === 200 && cfg.body?.google_client_id === CLIENT_ID, cfg.body);

    const P = await stack.register('pw');
    P.role = 'owner';
    const subP = `${stack.tag}-sub-pw`;

    section('1. An existing password account is never linked by email');
    const take = await stack.call('POST', '/auth/google', { body: { credential: google(`${stack.tag}-sub-attacker`, P.email), accepted_terms: true } });
    check('Google with the address of a password account → 409 GOOGLE_LINK_REQUIRED, no token',
      take.status === 409 && take.body?.code === 'GOOGLE_LINK_REQUIRED' && !take.body?.token, take);
    const me0 = await stack.call('GET', '/auth/me', { token: P.token });
    check('...the account is still not linked', me0.status === 200 && me0.body?.google_linked === false, me0.body?.google_linked);
    check('...and /me never carries the Google id', me0.status === 200 && !('google_sub' in me0.body), Object.keys(me0.body || {}));

    section('2. A new account needs the Terms in the same request');
    const gEmail = `${stack.tag}-google@example.com`;
    const noTerms = await stack.call('POST', '/auth/google', { body: { credential: google(`${stack.tag}-sub-g`, gEmail) } });
    check('without accepted_terms → 400 TERMS_REQUIRED', noTerms.status === 400 && noTerms.body?.code === 'TERMS_REQUIRED', noTerms);
    const users0 = await stack.call('GET', '/admin/users', { admin: true });
    if (users0.status !== 200 || !Array.isArray(users0.body)) throw new Error(`GET /admin/users → HTTP ${users0.status}`);
    check('...and no account was created', !users0.body.some((u) => u.email === gEmail));
    const made = await stack.call('POST', '/auth/google', { body: { credential: google(`${stack.tag}-sub-g`, gEmail), accepted_terms: true } });
    check('with accepted_terms → 200, created, signed in', made.status === 200 && made.body?.created === true && !!made.body?.token, made.body && { created: made.body.created, status: made.status });
    if (made.body?.user?.id) stack.accounts.push({ label: 'google', email: gEmail, id: made.body.user.id, token: made.body.token, role: 'owner', workspace: null });
    const meG = await stack.call('GET', '/auth/me', { token: made.body?.token });
    check('...a Google-only account: linked, no password', meG.status === 200 && meG.body?.google_linked === true && meG.body?.has_password === false, meG.body && { g: meG.body.google_linked, p: meG.body.has_password });
    const again = await stack.call('POST', '/auth/google', { body: { credential: google(`${stack.tag}-sub-g`, gEmail) } });
    check('...signing in again needs nothing more (Terms on record) → 200, not created', again.status === 200 && again.body?.created === false && !!again.body?.token, again.status);
    const unlinkOnly = await stack.call('DELETE', '/auth/me/google', { token: made.body?.token, body: {} });
    check('a Google-only account cannot unlink (409) — it would lose its only way in', unlinkOnly.status === 409, unlinkOnly);

    section('3. An invited address follows the invitation rule');
    const W = await stack.workspace('inv');
    const invEmail = `${stack.tag}-invited@example.com`;
    const inv = await stack.call('POST', '/re/settings/team/invite', { token: W.owner.token, body: { email: invEmail, role: 'sales_rep' } });
    const link = /token=([0-9a-f]{64})/.exec(inv.body?.invite_url || '');
    check('an invitation for an address with no account', inv.status < 300 && !!link, inv.status);
    const noLink = await stack.call('POST', '/auth/google', { body: { credential: google(`${stack.tag}-sub-inv`, invEmail), accepted_terms: true } });
    check('Google sign-up for the invited address without its link → 403, nothing created', noLink.status === 403, noLink);
    const withLink = await stack.call('POST', '/auth/google', { body: { credential: google(`${stack.tag}-sub-inv`, invEmail), accepted_terms: true, invite_token: link && link[1] } });
    check('...with its link → created and joined that workspace as Sales Executive',
      withLink.status === 200 && withLink.body?.created === true
        && (withLink.body?.joined_workspaces || []).some((j) => j.team_id === W.owner.workspace && j.role === 'sales_rep'), withLink.body && { s: withLink.status, j: withLink.body.joined_workspaces, e: withLink.body.invite_error });
    if (withLink.body?.user?.id) stack.accounts.push({ label: 'invited', email: invEmail, id: withLink.body.user.id, token: withLink.body.token, role: 'sales_rep', workspace: W.owner.workspace });

    section('4. Linking needs the password and the same address');
    const wrongPw = await stack.call('POST', '/auth/me/google', { token: P.token, body: { credential: google(subP, P.email), current_password: 'not-the-password' } });
    check('wrong password → 401, and the session survives', wrongPw.status === 401, wrongPw);
    const stillIn = await stack.call('GET', '/auth/me', { token: P.token });
    check('...(the session still works)', stillIn.status === 200);
    const otherAddr = await stack.call('POST', '/auth/me/google', { token: P.token, body: { credential: google(subP, `${stack.tag}-someone@example.com`), current_password: P.password } });
    check('a Google account for another address → 400', otherAddr.status === 400, otherAddr);
    const linked = await stack.call('POST', '/auth/me/google', { token: P.token, body: { credential: google(subP, P.email), current_password: P.password } });
    check('right password, same address → linked', linked.status === 200 && linked.body?.linked === true && linked.body?.already_linked === false, linked);
    const me1 = await stack.call('GET', '/auth/me', { token: P.token });
    check('...GET /auth/me says google_linked', me1.body?.google_linked === true);
    const viaGoogle = await stack.call('POST', '/auth/google', { body: { credential: google(subP, P.email) } });
    check('Google now signs this account in (no 2FA yet) → token for the same user',
      viaGoogle.status === 200 && viaGoogle.body?.user?.id === P.id && !!viaGoogle.body?.token, viaGoogle.status);
    let audit = null;
    for (let i = 0; i < 8; i++) {   // the audit write is not awaited by the route
      audit = await stack.call('GET', '/re/audit?action=user.google_linked', { token: P.token });
      if (audit.status !== 200 || (Array.isArray(audit.body) && audit.body.length)) break;
      await new Promise((r) => setTimeout(r, 500));
    }
    check('...the link is in the audit log (user.google_linked)', audit.status === 200 && Array.isArray(audit.body) && audit.body.length === 1, audit.status);

    section('5. With 2FA on, Google gets only the 2FA step');
    const setup = await stack.call('POST', '/auth/2fa/setup', { token: P.token, body: { current_password: P.password } });
    check('2FA setup (password required)', setup.status === 200 && !!setup.body?.secret, setup.status);
    const secret = setup.body?.secret;
    const verify = await stack.call('POST', '/auth/2fa/verify', { token: P.token, body: { code: code(secret) } });
    check('2FA on', verify.status === 200 && Array.isArray(verify.body?.backup_codes), verify.status);
    const step = await stack.call('POST', '/auth/google', { body: { credential: google(subP, P.email) } });
    check('Google sign-in → requires_2fa with a partial token, NO session token',
      step.status === 200 && step.body?.requires_2fa === true && !!step.body?.partial_token && !step.body?.token, step.body && Object.keys(step.body));
    const partialUse = await stack.call('GET', '/re/dashboard', { token: step.body?.partial_token });
    check('...the partial token opens nothing (401 on /api/re)', partialUse.status === 401, partialUse.status);
    const done = await stack.call('POST', '/auth/login/2fa', { body: { partial_token: step.body?.partial_token, code: code(secret, 1) } });
    check('...the code finishes it → a session for the same user', done.status === 200 && done.body?.user?.id === P.id && !!done.body?.token, done.status);

    section('6. Unlinking needs the password; re-linking needs the code too');
    const unlinkWrong = await stack.call('DELETE', '/auth/me/google', { token: P.token, body: { current_password: 'not-the-password' } });
    check('unlink with a wrong password → 401', unlinkWrong.status === 401, unlinkWrong);
    const unlinked = await stack.call('DELETE', '/auth/me/google', { token: P.token, body: { current_password: P.password } });
    check('unlink with the password → unlinked', unlinked.status === 200 && unlinked.body?.unlinked === true, unlinked);
    const after = await stack.call('POST', '/auth/google', { body: { credential: google(subP, P.email) } });
    check('...Google is refused again (409 GOOGLE_LINK_REQUIRED)', after.status === 409 && after.body?.code === 'GOOGLE_LINK_REQUIRED', after);
    const relinkNoCode = await stack.call('POST', '/auth/me/google', { token: P.token, body: { credential: google(subP, P.email), current_password: P.password } });
    check('re-linking with 2FA on but no code → 400', relinkNoCode.status === 400, relinkNoCode);
    const relink = await stack.call('POST', '/auth/me/google', { token: P.token, body: { credential: google(subP, P.email), current_password: P.password, code: verify.body?.backup_codes?.[0] } });
    check('...with the password and a backup code → linked', relink.status === 200 && relink.body?.linked === true, relink);

    section('7. A locked account is refused through Google too');
    for (let i = 0; i < 5; i++) await stack.call('POST', '/auth/login', { body: { email: P.email, password: `wrong-${i}-password` } });
    const locked = await stack.call('POST', '/auth/google', { body: { credential: google(subP, P.email) } });
    check('after five wrong passwords, Google → 401 "temporarily locked", no token', locked.status === 401 && /locked/i.test(locked.body?.error || '') && !locked.body?.token && !locked.body?.partial_token, locked);
  } catch (e) {
    check('UNEXPECTED ERROR: ' + (e && e.stack || e), false);
  } finally {
    section('8. Teardown (verified; any error throws)');
    try {
      const t = await stack.teardown();
      check(`${t.deleted} account(s) deleted; ${t.usersChecked} users and ${t.workspacesChecked} workspaces listed; none left with tag ${stack.tag}`, t.problems.length === 0, t.problems);
    } catch (e) { teardownError = e; check('TEARDOWN CHECK THREW: ' + e.message, false); }
    const calls = stack.calls();
    console.log(`\nprovider calls intercepted (nothing left the machine): ${JSON.stringify(calls.reduce((a, c) => { a[c.kind] = (a[c.kind] || 0) + 1; return a; }, {}))}`);
    const errs = stack.serverLog.split('\n').filter((l) => /\[ERROR\]|Unhandled|TypeError|ReferenceError/.test(l));
    console.log(`server log lines that look like unexpected errors: ${errs.length}`);
    for (const l of errs.slice(0, 15)) console.log('   ' + l.slice(0, 220));
    await stack.stop();
    const failed = summary();
    process.exitCode = failed || teardownError ? 1 : 0;
  }
})();
