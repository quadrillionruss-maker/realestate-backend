// prepilotB.logic.js — fixes from the pre-pilot audit, Phase 2, Batch B.
//
// Called from logic.test.js with that file's own test helpers, so it counts in
// the same totals. Offline: an in-memory store stands in for Supabase, and
// `fetch` is replaced so nothing can leave the machine.
//
// WHAT IS PROVEN HERE
//   * #17 (C2-H1, C2-M2): an inbound WhatsApp delivery is acted on only when it
//     is signed with the App Secret of the workspace its number belongs to (or
//     the platform's, for a workspace with none) — a forged STOP signed with
//     another workspace's secret, an unsigned one, and one for an unknown
//     number are all refused, and a mutant that accepts more secrets FAILS;
//     a number held twice is refused rather than guessed between; automatic
//     sending cannot be switched on while replies cannot be verified
//   * #18 signing links: version-bound, refused once signed/replaced/erased,
//     and a concurrent second signature loses without touching the winner's PDF
//   * #19: SMS only on a workspace's own Termii key; campaign plan gate and
//     recipient cap; a stored daily allowance before every model call
//   * #20–#23: buyer picker, truthful delivery wording, no inline styles,
//     spreadsheet phone hint
//   * item 3 (C1-H4): Google sign-in goes through the lockout and 2FA, needs
//     the Terms, never links by email; linking needs the password and 2FA
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Module = require('module');

const ORG_A = 'aaaaaaaa-1111-4111-8111-111111111111';
const ORG_B = 'bbbbbbbb-2222-4222-8222-222222222222';

// The same source with one expression swapped, so a test can be shown to FAIL
// when the behaviour it guards is removed.
function loadMutant(rel, from, to) {
  const file = require.resolve(rel);
  let text = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
  const pairs = Array.isArray(from) ? from : [[from, to]];
  for (const [a, b] of pairs) {
    if (text.split(a).length !== 2) throw new Error(`mutation target must occur exactly once in ${rel}: ${a}`);
    text = text.replace(a, () => b);
  }
  const m = new Module(file, module);
  m.filename = file;
  m.paths = Module._nodeModulePaths(path.dirname(file));
  m._compile(text, file);
  return m.exports;
}

const sign = (raw, secret) => 'sha256=' + crypto.createHmac('sha256', secret).update(raw).digest('hex');

async function run(helpers) {
  await runReceiptLaterTests(helpers);
  await runWhatsAppWebhookTests(helpers);
  await runSigningTests(helpers);
  await runSmsAndCampaignTests(helpers);
  await runAiAllowanceTests(helpers);
  await runSmallBatchBTests(helpers);
  await runGoogleSignInTests(helpers);
}

// ── Item 3: Google sign-in (audit C1-H4) ─────────────────────────────────────
// A local RSA key stands in for Google's: `fetch` answers the certs URL with
// its public half, and tokens are signed with the private half, so
// verifyGoogleIdToken runs unchanged (signature, audience, issuer).
async function runGoogleSignInTests({ assert, test, testAsync, section }) {
  section('Pre-pilot B item 3 — Google sign-in: 2FA, lockout, Terms, never linked by email (C1-H4)');
  const jwt = require('jsonwebtoken');
  const speakeasy = require('speakeasy');
  const env = require('../config/env');
  const { encrypt } = require('../utils/credentials');
  const { supabaseAdmin } = require('../middleware/orgContext');
  const auth = require('../services/authService');
  const { usersStore } = require('./prepilot.logic');
  const read = (rel) => fs.readFileSync(path.join(__dirname, '..', '..', rel), 'utf8').replace(/\r\n/g, '\n');

  const CLIENT_ID = 'test-client.apps.googleusercontent.com';
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'test-kid', alg: 'RS256', use: 'sig' };
  const googleToken = (claims, { audience = CLIENT_ID } = {}) => jwt.sign(
    { email_verified: true, ...claims }, privateKey,
    { algorithm: 'RS256', keyid: 'test-kid', audience, issuer: 'https://accounts.google.com', expiresIn: '10m' },
  );

  const PASSWORD = 'the-right-password-123';
  const hash = await auth.hashPassword(PASSWORD);
  const secret = speakeasy.generateSecret({ length: 20 }).base32;
  const codeNow = () => speakeasy.totp({ secret, encoding: 'base32' });
  const account = (extra = {}) => ({
    id: crypto.randomUUID(), email: `g-${crypto.randomUUID().slice(0, 8)}@example.com`, full_name: 'Owner',
    company_name: null, avatar_url: null, created_at: '2026-01-01T00:00:00.000Z', token_version: 0,
    email_verified_at: '2026-01-01T00:00:00.000Z', accepted_terms_at: '2026-01-01T00:00:00.000Z',
    google_sub: null, password_hash: hash, failed_login_count: 0, locked_until: null,
    totp_enabled: false, totp_secret_encrypted: null, totp_backup_codes: [], totp_last_step: null, ...extra,
  });
  const twoFactor = (extra = {}) => account({ totp_enabled: true, totp_secret_encrypted: encrypt(secret), ...extra });

  // usersStore plus insert, with the two unique indexes users carries.
  const storeOf = (rows) => {
    const base = usersStore(rows);
    const from = (table) => {
      const b = base.from(table);
      b.insert = (row) => ({
        select: () => ({
          single: async () => {
            await null;
            const clash = rows.find((r) => r.email === row.email || (row.google_sub && r.google_sub === row.google_sub));
            if (clash) return { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint' } };
            const created = { ...account({ password_hash: null, accepted_terms_at: null }), ...row, id: crypto.randomUUID() };
            rows.push(created);
            return { data: JSON.parse(JSON.stringify(created)), error: null };
          },
        }),
      });
      return b;
    };
    return { from, rows };
  };

  const saved = { fetch: global.fetch, clientId: env.auth.googleClientId, from: supabaseAdmin.from, warn: console.warn, allow: env.auth.allowRegistration };
  global.fetch = async (url) => {
    if (url !== 'https://www.googleapis.com/oauth2/v3/certs') throw new Error('unexpected fetch in a test: ' + url);
    return { ok: true, json: async () => ({ keys: [jwk] }), headers: { get: () => 'public, max-age=3600' } };
  };
  env.auth.googleClientId = CLIENT_ID;
  env.auth.allowRegistration = true;
  console.warn = () => {};
  const withRows = async (rows, fn) => {
    supabaseAdmin.from = storeOf(rows).from;
    try { return await fn(); } finally { supabaseAdmin.from = saved.from; }
  };
  const failure = (p) => p.then(() => null, (e) => e);
  const pending = (token) => jwt.verify(token, env.jwt.secret, { algorithms: ['HS256'], audience: 're-2fa-pending' });

  try {
    await testAsync('a Google identity linked to a 2FA account gets only a 2FA-pending token; the code finishes the sign-in', async () => {
      const user = twoFactor({ google_sub: 'sub-2fa' });
      const rows = [user];
      const r = await withRows(rows, () => auth.loginWithGoogle(googleToken({ sub: 'sub-2fa', email: user.email })));
      assert.strictEqual(r.requires_2fa, true);
      assert.strictEqual(r.token, undefined, 'no session before the code');
      assert.strictEqual(pending(r.partial_token).id, user.id);
      // middleware/auth.js refuses any token that carries an audience.
      assert.strictEqual(jwt.decode(r.partial_token).aud, 're-2fa-pending');
      const done = await withRows(rows, () => auth.loginWithTotp({ partialToken: r.partial_token, code: codeNow() }));
      assert.ok(done.token);
    });

    await testAsync('MUTATION: without the 2FA branch Google hands out a full session — the test can tell', async () => {
      const mutant = loadMutant('../services/authService', '  if (user.totp_enabled) {\n    // As in login(): the claim goes back', '  if (false) {\n    // As in login(): the claim goes back');
      const user = twoFactor({ google_sub: 'sub-mutant' });
      const r = await withRows([user], () => mutant.loginWithGoogle(googleToken({ sub: 'sub-mutant', email: user.email })));
      assert.ok(r.token && !r.requires_2fa, 'the mutant skips the second factor, as the old code did');
    });

    await testAsync('signing in with Google again cannot clear failed 2FA codes (the count is kept, only the claim is returned)', async () => {
      const user = twoFactor({ google_sub: 'sub-count', failed_login_count: 3 });
      const r = await withRows([user], () => auth.loginWithGoogle(googleToken({ sub: 'sub-count', email: user.email })));
      assert.strictEqual(r.requires_2fa, true);
      assert.strictEqual(user.failed_login_count, 3, 'still 3, so four more wrong codes cannot follow');
    });

    await testAsync('a locked account is refused, and the lock stays; an unlocked one clears its count on success', async () => {
      const lockedUntil = new Date(Date.now() + 10 * 60_000).toISOString();
      const locked = account({ google_sub: 'sub-locked', failed_login_count: 5, locked_until: lockedUntil });
      const err = await withRows([locked], () => failure(auth.loginWithGoogle(googleToken({ sub: 'sub-locked', email: locked.email }))));
      assert.ok(err && err.statusCode === 401 && /locked/.test(err.message), err && err.message);
      assert.strictEqual(locked.locked_until, lockedUntil);
      const fine = account({ google_sub: 'sub-fine', failed_login_count: 2 });
      const ok = await withRows([fine], () => auth.loginWithGoogle(googleToken({ sub: 'sub-fine', email: fine.email })));
      assert.ok(ok.token);
      assert.strictEqual(fine.failed_login_count, 0);
    });

    await testAsync('MUTATION: without the attempt check a locked account signs in — the test can tell', async () => {
      const mutant = loadMutant('../services/authService',
        '  const claim = await claimAttempt(user);\n  if (!claim.allowed) {\n    console.warn(`[auth] Google sign-in against a locked account',
        '  const claim = { allowed: true };\n  if (!claim.allowed) {\n    console.warn(`[auth] Google sign-in against a locked account');
      const locked = account({ google_sub: 'sub-locked-m', failed_login_count: 5, locked_until: new Date(Date.now() + 600_000).toISOString() });
      const r = await withRows([locked], () => mutant.loginWithGoogle(googleToken({ sub: 'sub-locked-m', email: locked.email })));
      assert.ok(r.token, 'the mutant lets a locked account in');
    });

    await testAsync('an existing account with the same email is never linked: 409 GOOGLE_LINK_REQUIRED, no session, google_sub untouched', async () => {
      for (const existing of [account(), twoFactor(), account({ password_hash: null })]) {
        const rows = [existing];
        const err = await withRows(rows, () => failure(auth.loginWithGoogle(googleToken({ sub: 'sub-attacker', email: existing.email }), { acceptedTerms: true })));
        assert.ok(err, 'refused');
        assert.strictEqual(err.statusCode, 409);
        assert.strictEqual(err.code, 'GOOGLE_LINK_REQUIRED');
        assert.ok(/Sign in with your password, then link Google/.test(err.message));
        assert.strictEqual(existing.google_sub, null);
        assert.strictEqual(rows.length, 1, 'no second account either');
      }
    });

    await testAsync('a new account needs the Terms in the same request: refused without (nothing created), created with accepted_terms_at', async () => {
      const rows = [];
      const token = googleToken({ sub: 'sub-new', email: 'New.Person@Example.com', name: 'New Person' });
      const err = await withRows(rows, () => failure(auth.loginWithGoogle(token)));
      assert.strictEqual(err.statusCode, 400);
      assert.strictEqual(err.code, 'TERMS_REQUIRED');
      assert.strictEqual(rows.length, 0);
      const seen = [];
      const r = await withRows(rows, () => auth.loginWithGoogle(token, { acceptedTerms: true, beforeCreate: async (email) => { seen.push(email); } }));
      assert.strictEqual(r.created, true);
      assert.ok(r.token);
      assert.deepStrictEqual(seen, ['new.person@example.com']);
      assert.strictEqual(rows[0].email, 'new.person@example.com');
      assert.strictEqual(rows[0].google_sub, 'sub-new');
      assert.ok(rows[0].accepted_terms_at);
      assert.strictEqual(rows[0].password_hash, null);
    });

    await testAsync('the sign-up rules apply to Google too: a refusal from beforeCreate (an invited address without its link) creates nothing', async () => {
      const rows = [];
      const refusal = Object.assign(new Error('This email address has a pending invitation.'), { statusCode: 403 });
      const err = await withRows(rows, () => failure(auth.loginWithGoogle(googleToken({ sub: 'sub-invited', email: 'invited@example.com' }), {
        acceptedTerms: true, beforeCreate: async () => { throw refusal; },
      })));
      assert.strictEqual(err, refusal);
      assert.strictEqual(rows.length, 0);
      env.auth.allowRegistration = false;
      const closed = await withRows(rows, () => failure(auth.loginWithGoogle(googleToken({ sub: 'sub-closed', email: 'closed@example.com' }), { acceptedTerms: true })));
      env.auth.allowRegistration = true;
      assert.strictEqual(closed.statusCode, 403);
      assert.strictEqual(rows.length, 0);
    });

    await testAsync('an older Google account without Terms is asked first (count returned), then recorded; with 2FA it is recorded only after the code', async () => {
      const older = account({ google_sub: 'sub-old', accepted_terms_at: null, password_hash: null, failed_login_count: 1 });
      const err = await withRows([older], () => failure(auth.loginWithGoogle(googleToken({ sub: 'sub-old', email: older.email }))));
      assert.strictEqual(err.code, 'TERMS_REQUIRED');
      assert.strictEqual(older.failed_login_count, 1, 'asking for the Terms costs no attempt');
      const ok = await withRows([older], () => auth.loginWithGoogle(googleToken({ sub: 'sub-old', email: older.email }), { acceptedTerms: true }));
      assert.ok(ok.token);
      assert.ok(older.accepted_terms_at);

      const older2fa = twoFactor({ google_sub: 'sub-old-2fa', accepted_terms_at: null });
      const rows = [older2fa];
      const step = await withRows(rows, () => auth.loginWithGoogle(googleToken({ sub: 'sub-old-2fa', email: older2fa.email }), { acceptedTerms: true }));
      assert.strictEqual(step.requires_2fa, true);
      assert.strictEqual(older2fa.accepted_terms_at, null, 'not before the second factor');
      assert.strictEqual(pending(step.partial_token).terms, true);
      await withRows(rows, () => auth.loginWithTotp({ partialToken: step.partial_token, code: codeNow() }));
      assert.ok(older2fa.accepted_terms_at, 'recorded once the code was right');
    });

    await testAsync('Google tokens are checked: wrong audience, an unverified address, a foreign key — all refused', async () => {
      const user = account({ google_sub: 'sub-chk' });
      const wrongAud = await withRows([user], () => failure(auth.loginWithGoogle(googleToken({ sub: 'sub-chk', email: user.email }, { audience: 'someone-else' }))));
      assert.strictEqual(wrongAud.statusCode, 401);
      const unverified = await withRows([user], () => failure(auth.loginWithGoogle(googleToken({ sub: 'sub-chk', email: user.email, email_verified: false }))));
      assert.strictEqual(unverified.statusCode, 401);
      const other = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
      const forged = jwt.sign({ sub: 'sub-chk', email: user.email, email_verified: true }, other,
        { algorithm: 'RS256', keyid: 'test-kid', audience: CLIENT_ID, issuer: 'https://accounts.google.com', expiresIn: '10m' });
      const bad = await withRows([user], () => failure(auth.loginWithGoogle(forged)));
      assert.strictEqual(bad.statusCode, 401);
    });

    await testAsync('linking needs the password (counted) and, with 2FA, a code; the address must be the account\'s own', async () => {
      const user = twoFactor();
      const rows = [user];
      const cred = googleToken({ sub: 'sub-link', email: user.email });
      const noPw = await withRows(rows, () => failure(auth.linkGoogle(user.id, { idToken: cred })));
      assert.strictEqual(noPw.statusCode, 400);
      const wrongPw = await withRows(rows, () => failure(auth.linkGoogle(user.id, { idToken: cred, currentPassword: 'nope-nope-nope', code: codeNow() })));
      assert.strictEqual(wrongPw.statusCode, 401);
      assert.strictEqual(user.failed_login_count, 1, 'a wrong password here counts');
      const noCode = await withRows(rows, () => failure(auth.linkGoogle(user.id, { idToken: cred, currentPassword: PASSWORD })));
      assert.strictEqual(noCode.statusCode, 400);
      const wrongCode = await withRows(rows, () => failure(auth.linkGoogle(user.id, { idToken: cred, currentPassword: PASSWORD, code: '000000' === codeNow() ? '111111' : '000000' })));
      assert.strictEqual(wrongCode.statusCode, 400);
      const otherAddress = await withRows(rows, () => failure(auth.linkGoogle(user.id, {
        idToken: googleToken({ sub: 'sub-link', email: 'someone.else@example.com' }), currentPassword: PASSWORD, code: codeNow(),
      })));
      assert.strictEqual(otherAddress.statusCode, 400);
      assert.strictEqual(user.google_sub, null, 'nothing linked so far');
      const ok = await withRows(rows, () => auth.linkGoogle(user.id, { idToken: cred, currentPassword: PASSWORD, code: codeNow() }));
      assert.deepStrictEqual(ok, { linked: true, already_linked: false });
      assert.strictEqual(user.google_sub, 'sub-link');
      const again = await withRows(rows, () => auth.linkGoogle(user.id, { idToken: cred }));
      assert.strictEqual(again.already_linked, true, 'the same identity again is a no-op');
      const different = await withRows(rows, () => failure(auth.linkGoogle(user.id, { idToken: googleToken({ sub: 'sub-other', email: user.email }) })));
      assert.strictEqual(different.statusCode, 409);
      assert.strictEqual(user.google_sub, 'sub-link');
    });

    await testAsync('a password-less account cannot link (no password to prove) or unlink (it would lose its only way in); unlinking needs the password', async () => {
      const googleOnly = account({ password_hash: null });
      const link = await withRows([googleOnly], () => failure(auth.linkGoogle(googleOnly.id, { idToken: googleToken({ sub: 'sub-x', email: googleOnly.email }) })));
      assert.strictEqual(link.statusCode, 409);
      assert.strictEqual(googleOnly.google_sub, null);
      const linkedOnly = account({ password_hash: null, google_sub: 'sub-only' });
      const unlink = await withRows([linkedOnly], () => failure(auth.unlinkGoogle(linkedOnly.id, {})));
      assert.strictEqual(unlink.statusCode, 409);
      assert.strictEqual(linkedOnly.google_sub, 'sub-only');
      const linked = account({ google_sub: 'sub-pw' });
      const wrong = await withRows([linked], () => failure(auth.unlinkGoogle(linked.id, { currentPassword: 'not-it-at-all' })));
      assert.strictEqual(wrong.statusCode, 401);
      assert.strictEqual(linked.google_sub, 'sub-pw');
      const ok = await withRows([linked], () => auth.unlinkGoogle(linked.id, { currentPassword: PASSWORD }));
      assert.deepStrictEqual(ok, { unlinked: true });
      assert.strictEqual(linked.google_sub, null);
    });

    test('the routes: /google passes Terms and the sign-up link rule and answers the 2FA step; link and unlink need a session and are audited', () => {
      const route = read('src/routes/auth.js');
      // Batch H (migrations/134): beforeCreate also admits the account (pending / invited /
      // blocked / throttled) — after the link rule, which still runs first.
      assert.ok(/auth\.loginWithGoogle\(credential, \{\n\s+acceptedTerms: req\.body\?\.accepted_terms,\n\s+beforeCreate: async \(email\) => \{\n\s+link = await checkRegistrationLink\(email, req\.body\?\.invite_token\);\n\s+admitted = await admitNewAccount\(email, link, req\.ip\);\n\s+return admitted;/.test(route));
      assert.ok(/if \(result\.requires_2fa\) \{\n\s+return res\.json\(\{ requires_2fa: true, partial_token: result\.partial_token \}\);/.test(route));
      assert.ok(/router\.post\('\/me\/google', authenticate, credentialLimiter,/.test(route));
      assert.ok(/router\.delete\('\/me\/google', authenticate, credentialLimiter,/.test(route));
      assert.ok(/action: 'user\.google_linked'/.test(route) && /action: 'user\.google_unlinked'/.test(route));
      assert.ok(/const link = await checkRegistrationLink\(auth\.normalizeEmail\(email\), inviteToken\);/.test(route), '/register uses the same rule');
      assert.ok(!/google_sub/.test(route.split("router.get('/me'")[1].split('res.json(')[1].split('});')[0]), '/me returns google_linked, never the Google id');
    });

    test('the page: Google answers 2FA with the same form, asks for the Terms before an account exists, and the 2FA dialog reaches /api/auth', () => {
      const core = read('frontend/realestate.js');
      const html = read('frontend/index.html');
      const screens = read('frontend/screens.js');
      assert.ok(/if \(result\.requires_2fa\) \{\n\s+pendingTwoFactorToken = result\.partial_token;\n\s+showGateForm\('form-2fa'\);/.test(core.split('async function signInWithGoogle')[1]));
      assert.ok(/err\.code === 'TERMS_REQUIRED'/.test(core));
      assert.ok(/id="form-google-terms"/.test(html) && /id="google-accept-terms"/.test(html));
      assert.ok(/'form-google-terms'\]/.test(core), 'the Terms step is one of the gate forms');
      assert.ok(/authApi\.post\('\/me\/google'/.test(core));
      // R.api prefixes /re: an /auth path through it reaches /api/re/auth/…,
      // which does not exist (and a 401 there would sign the person out).
      assert.ok(!/(^|[^.\w])api(\.post|\.patch)?\('\/auth\//m.test(screens), 'no /auth call goes through R.api');
      assert.ok(/R\.authApi\.post\('\/2fa\/disable'/.test(screens));
    });
  } finally {
    global.fetch = saved.fetch;
    env.auth.googleClientId = saved.clientId;
    env.auth.allowRegistration = saved.allow;
    supabaseAdmin.from = saved.from;
    console.warn = saved.warn;
  }
}

// ── #20 picker, #21 truthful delivery + copy link, #22 no inline styles, #23 Excel hint ──
async function runSmallBatchBTests({ assert, test, testAsync, section, withFakeStore }) {
  section('Pre-pilot B #20–#23 — buyer picker, truthful delivery, CSP-safe bars, spreadsheet phone hint');
  const read = (rel) => fs.readFileSync(path.join(__dirname, '..', '..', rel), 'utf8').replace(/\r\n/g, '\n');
  const screens = read('frontend/screens.js');

  test('#20: the buyer picker starts on a placeholder, searches the server, and always lists the buyer it was opened from', () => {
    assert.ok(/<option value=""' \+ \(chosen \? '' : ' selected'\) \+ '>Choose a buyer…<\/option>/.test(screens), 'a placeholder, selected unless a buyer was chosen');
    // Batch G (audit C3-M4): the same server search, through the slim paged list.
    assert.ok(/api\('\/customers\?view=list&per_page=' \+ BUYER_PICKER_SEARCH_LIMIT \+ '&search=' \+ encodeURIComponent\(term\)\)\)\.rows/.test(screens), 'the search asks the server');
    assert.ok(/api\('\/customers\/' \+ encodeURIComponent\(preset\.customerId\)\)/.test(screens), 'a preset buyer outside the first page is fetched');
    assert.ok(!/options\(customers, 'id', 'full_name', preset\.customerId\)/.test(screens), 'the old capped select is gone');
    assert.ok(/if \(e\.key === 'Enter'\) e\.preventDefault\(\)/.test(screens), 'Enter in the search box does not submit the reservation');
  });

  test('#21: a send is reported as it happened; a provider\'s own refusal text is never passed on', () => {
    const { deliveryOutcome } = require('../services/documentService');
    assert.deepStrictEqual(deliveryOutcome({ status: 'sent' }), { status: 'sent', reason: null });
    assert.deepStrictEqual(deliveryOutcome({ status: 'skipped', reason: 'email not configured' }), { status: 'skipped', reason: 'email not configured' });
    const failed = deliveryOutcome({ status: 'failed', reason: 'You can only send testing emails to your own email address (owner@platform.example)' });
    assert.strictEqual(failed.status, 'failed');
    assert.ok(!/@/.test(failed.reason), failed.reason);
    assert.strictEqual(deliveryOutcome(undefined).status, 'failed');
    assert.ok(!/signing link (has been )?sent to the buyer/i.test(screens), 'no screen claims the link was sent');
    assert.ok(/signingLinkModal\(await api\.post\('\/documents\/' \+ button\.dataset\.signLink \+ '\/signing-link', \{\}\)\)/.test(screens));
    const route = read('src/routes/documents.js');
    assert.ok(!/signing link sent to the buyer/.test(route), 'the audit line no longer says sent');
  });

  await testAsync('#21: the staff signing link is refused for a signed, replaced, never-issued or erased-buyer version, and carries v', async () => {
    const env = require('../config/env');
    const jwt = require('jsonwebtoken');
    const docs = require('../services/documentService');
    const savedAppUrl = env.appUrl;
    env.appUrl = 'https://app.test';
    const DOC = 'dddddddd-0000-4000-8000-000000000021';
    const CUST = 'cccccccc-0000-4000-8000-000000000021';
    const world = (d = {}, c = {}) => ({
      re_documents: [{ id: DOC, organization_id: ORG_A, doc_type: 'subscriber_agreement', status: 'generated', signed_at: null, superseded_at: null, deleted_at: null, re_reservations: { customer_id: CUST }, ...d }],
      re_customers: [{ id: CUST, organization_id: ORG_A, portal_token_version: 4, erasure_partial_at: null, anonymised_at: null, deleted_at: null, ...c }],
    });
    const code = async (p) => { try { await p; return 'ok'; } catch (e) { return e.statusCode; } };
    try {
      await withFakeStore(world(), async () => {
        const r = await docs.staffSigningLink(ORG_A, DOC);
        assert.ok(r.signing_url.startsWith('https://app.test/sign.html#token='));
        assert.strictEqual(jwt.decode(r.signing_url.split('#token=')[1]).v, 4);
        assert.strictEqual(r.expires_in_days, 14);
        assert.deepStrictEqual(await docs.staffSigningLink(ORG_B, DOC), { notFound: true }, 'another workspace gets nothing');
      });
      for (const [d, c, expected] of [
        [{ status: 'signed', signed_at: '2026-12-01T00:00:00Z' }, {}, 409],
        [{ status: 'superseded', superseded_at: '2026-12-01T00:00:00Z' }, {}, 409],
        [{ status: 'pending' }, {}, 409],
        [{ doc_type: 'allocation_letter' }, {}, 400],
        [{}, { erasure_partial_at: '2026-12-10T00:00:00Z' }, 410],
      ]) {
        await withFakeStore(world(d, c), async () => assert.strictEqual(await code(docs.staffSigningLink(ORG_A, DOC)), expected, JSON.stringify([d, c])));
      }
    } finally { env.appUrl = savedAppUrl; }
  });

  test('#22: no style="" attribute is written by any page script (the production CSP refuses them); bars use data-w', () => {
    for (const rel of ['frontend/screens.js', 'frontend/realestate.js', 'frontend/portal.js', 'frontend/admin.js', 'frontend/sign.js']) {
      const offenders = read(rel).split('\n').filter((l) => { const t = l.trim(); return !t.startsWith('//') && !t.startsWith('*') && /style=\\?["']/.test(l); });
      assert.deepStrictEqual(offenders, [], rel);
    }
    assert.ok(/<i data-w="' \+ pct \+ '"><\/i>/.test(screens) && /<span data-w="' \+ width \+ '"><\/span>/.test(screens));
  });

  test('#23: a spreadsheet\'s scientific notation gets its own sentence; the reason code (shared with SQL) is unchanged', () => {
    const phone = require('../../frontend/phone.js');
    for (const v of ['2.34803E+12', '2,34803E+12', '8.03123e+9', ' 2.34803E+12 ']) {
      const r = phone.parsePhone(v);
      assert.strictEqual(r.reason, 'letters', v);
      assert.ok(/scientific notation/.test(r.message) && /as Text/.test(r.message), v);
    }
    assert.strictEqual(phone.parsePhone('0803ABC4567').message, 'The number contains letters.');
    const sis = require('../services/simpleImportService');
    const out = sis.validateCustomerRow ? sis.validateCustomerRow({ full_name: 'Ada', phone: '2.34803E+12' }) : null;
    if (out) assert.ok(/scientific notation/.test(JSON.stringify(out)), JSON.stringify(out));
  });
}

// ── #19 — SMS only on the workspace's own Termii key; campaigns: plan gate and cap ──
async function runSmsAndCampaignTests({ assert, testAsync, section, withFakeStore }) {
  section('Pre-pilot B #19 — SMS never on the platform key; campaign plan gate and recipient cap (C2-H2)');
  const env = require('../config/env');
  const notify = require('../services/notificationService');
  const campaigns = require('../services/campaignService');
  const entitlements = require('../services/entitlements');
  const { encrypt } = require('../utils/credentials');
  const realFetch = global.fetch;
  const outbound = [];
  const withNoNetwork = async (fn) => {
    outbound.length = 0;
    global.fetch = async (url) => { outbound.push(String(url)); return { ok: true, status: 200, json: async () => ({ message_id: 'm1' }) }; };
    try { return await fn(); } finally { global.fetch = realFetch; }
  };
  const settings = (extra = {}) => ({ organization_id: ORG_A, termii_api_key_encrypted: null, termii_sender_id: null, ...extra });
  const refusal = async (p) => { try { await p; return null; } catch (e) { return e; } };

  await testAsync('the platform Termii account is gone: env no longer reads it, and nothing outside notificationService talks to Termii', async () => {
    assert.strictEqual(env.termii, undefined);
    const src = fs.readFileSync(require.resolve('../services/notificationService'), 'utf8');
    assert.ok(!/env\.termii/.test(src), 'notificationService still reads a platform Termii value');
    const dir = path.join(__dirname, '..');
    const offenders = [];
    const walk = (d) => {
      for (const f of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, f.name);
        if (f.isDirectory()) { if (f.name !== 'test') walk(p); continue; }
        if (!f.name.endsWith('.js')) continue;
        const text = fs.readFileSync(p, 'utf8');
        if (/termii\.com/.test(text) && !p.endsWith(path.join('services', 'notificationService.js'))) offenders.push(p);
        if (/TERMII_API_KEY|TERMII_SENDER_ID/.test(text.replace(/\/\/[^\n]*/g, ''))) offenders.push(`${p} (reads the env)`);
      }
    };
    walk(dir);
    assert.deepStrictEqual(offenders, []);
  });

  await testAsync('no key of its own → sendSms is skipped with "Add your Termii key in Settings to send SMS", nothing leaves', async () => {
    for (const rows of [[], [settings()]]) {
      const t = { re_org_settings: rows, re_notifications: [] };
      await withFakeStore(t, () => withNoNetwork(async () => {
        const r = await notify.sendSms({ orgId: ORG_A, to: '08031234567', body: 'hello', template: 'payment_receipt_sms' });
        assert.strictEqual(r.status, 'skipped');
        assert.strictEqual(r.reason, 'Add your Termii key in Settings to send SMS');
        assert.deepStrictEqual(outbound, []);
        assert.strictEqual(t.re_notifications.length, 1);
        assert.strictEqual(t.re_notifications[0].status, 'skipped');
        assert.strictEqual(t.re_notifications[0].error, 'Add your Termii key in Settings to send SMS');
      }));
    }
  });

  await testAsync('a key without the workspace\'s own sender ID is not enough (the platform sender ID is not borrowed)', async () => {
    const t = { re_org_settings: [settings({ termii_api_key_encrypted: encrypt('TLkey') })], re_notifications: [] };
    await withFakeStore(t, () => withNoNetwork(async () => {
      const r = await notify.sendSms({ orgId: ORG_A, to: '08031234567', body: 'hello' });
      assert.strictEqual(r.status, 'skipped');
      assert.strictEqual(r.reason, 'Add your Termii sender ID in Settings to send SMS');
      assert.deepStrictEqual(outbound, []);
    }));
  });

  await testAsync('an unreadable key is a failure, not a fallback; the workspace\'s own key and sender ID send', async () => {
    await withFakeStore({ re_org_settings: [settings({ termii_api_key_encrypted: 'not-a-ciphertext', termii_sender_id: 'Adron' })], re_notifications: [] }, () => withNoNetwork(async () => {
      const r = await notify.sendSms({ orgId: ORG_A, to: '08031234567', body: 'hello' });
      assert.strictEqual(r.status, 'failed');
      assert.deepStrictEqual(outbound, []);
    }));
    const t = { re_org_settings: [settings({ termii_api_key_encrypted: encrypt('TLkey'), termii_sender_id: 'Adron' })], re_notifications: [] };
    await withFakeStore(t, () => withNoNetwork(async () => {
      const r = await notify.sendSms({ orgId: ORG_A, to: '08031234567', body: 'hello' });
      assert.strictEqual(r.status, 'sent');
      assert.strictEqual(outbound.length, 1);
      assert.ok(/termii\.com/.test(outbound[0]));
      assert.deepStrictEqual(await notify.smsAvailability(ORG_A), { available: true, reason: null });
    }));
  });

  await testAsync('mutant: with the platform fallback put back, a workspace with no key would send (the test above catches it)', async () => {
    const mutant = loadMutant('../services/notificationService', [
      ["  if (!data?.termii_api_key_encrypted) return { ...none, error: null, missing: SMS_NEEDS_KEY };",
        "  if (!data?.termii_api_key_encrypted) return { apiKey: 'PLATFORM', senderId: 'Archta', error: null, missing: null };"],
    ]);
    await withFakeStore({ re_org_settings: [], re_notifications: [] }, () => withNoNetwork(async () => {
      const r = await mutant.sendSms({ orgId: ORG_A, to: '08031234567', body: 'hello' });
      assert.strictEqual(r.status, 'sent');
      assert.strictEqual(outbound.length, 1);
    }));
  });

  await testAsync('the payment-receipt text and the due/overdue reminders reach SMS only through notify.sendSms', async () => {
    for (const rel of ['../services/paymentEvents', '../services/overdueAlerts', '../services/campaignService']) {
      const text = fs.readFileSync(require.resolve(rel), 'utf8');
      assert.ok(/notify\.sendSms\(/.test(text), `${rel} sends SMS through notify.sendSms`);
      assert.ok(!/termii/i.test(text.replace(/\/\/[^\n]*/g, '')), `${rel} has no Termii code of its own`);
    }
  });

  const campaignRow = (extra = {}) => ({
    id: 'c0000000-0000-4000-8000-000000000001', organization_id: ORG_A, name: 'March', type: 'sms', message_body: 'Hi',
    status: 'draft', target_filter: { audience: 'all' }, scheduled_for: null, deleted_at: null,
    sent_count: 0, failed_count: 0, skipped_count: 0, ...extra,
  });
  const buyers = (n) => Array.from({ length: n }, (_, i) => ({
    id: `b0000000-0000-4000-8000-${String(i).padStart(12, '0')}`, organization_id: ORG_A, full_name: `Buyer ${i}`,
    email: `b${i}@example.com`, phone: '08031234567', whatsapp_opt_out: false, marketing_opt_out: false, deleted_at: null,
  }));

  await testAsync('an SMS campaign without the workspace\'s key: refused at create, at scheduling and at send (400 SMS_NOT_CONFIGURED), nothing sent', async () => {
    const t = { re_org_settings: [settings()], re_campaigns: [campaignRow()], re_customers: buyers(3), re_campaign_deliveries: [], re_notifications: [] };
    await withFakeStore(t, () => withNoNetwork(async () => {
      const created = await refusal(campaigns.create({ orgId: ORG_A, userId: 'u1' }, { name: 'n', type: 'sms', message_body: 'm', target_filter: { audience: 'all' } }));
      assert.strictEqual(created?.statusCode, 400);
      assert.strictEqual(created.code, 'SMS_NOT_CONFIGURED');
      assert.strictEqual(created.message, 'Add your Termii key in Settings to send SMS');
      assert.strictEqual(t.re_campaigns.length, 1, 'no draft was written');

      const scheduled = await refusal(campaigns.update(ORG_A, t.re_campaigns[0].id, { scheduled_for: '2026-12-25T09:00:00Z' }));
      assert.strictEqual(scheduled?.code, 'SMS_NOT_CONFIGURED');
      assert.strictEqual(t.re_campaigns[0].status, 'draft');

      const sent = await refusal(campaigns.send(ORG_A, t.re_campaigns[0].id));
      assert.strictEqual(sent?.code, 'SMS_NOT_CONFIGURED');
      assert.strictEqual(t.re_campaigns[0].status, 'draft', 'refused before the claim, so it can be sent once a key is added');
      assert.strictEqual(t.re_campaign_deliveries.length, 0);
      assert.deepStrictEqual(outbound, []);
      const ch = await campaigns.channels(ORG_A);
      assert.strictEqual(ch.sms.available, false);
      assert.strictEqual(ch.max_recipients, env.campaigns.maxRecipients);
    }));
  });

  await testAsync('a campaign over the recipient cap is refused whole (400 CAMPAIGN_TOO_LARGE), nobody messaged, the draft kept', async () => {
    const saved = env.campaigns.maxRecipients;
    env.campaigns.maxRecipients = 2;
    try {
      const t = { re_org_settings: [settings()], re_campaigns: [campaignRow({ type: 'email' })], re_customers: buyers(3), re_campaign_deliveries: [], re_notifications: [] };
      await withFakeStore(t, () => withNoNetwork(async () => {
        const preview = await campaigns.previewAudience(ORG_A, { audience: 'all' });
        assert.strictEqual(preview.count, 3); assert.strictEqual(preview.over_limit, true); assert.strictEqual(preview.max_recipients, 2);
        const e = await refusal(campaigns.send(ORG_A, t.re_campaigns[0].id));
        assert.strictEqual(e?.statusCode, 400);
        assert.strictEqual(e.code, 'CAMPAIGN_TOO_LARGE');
        assert.ok(/3 buyers; one campaign can reach at most 2/.test(e.message), e.message);
        assert.strictEqual(t.re_campaigns[0].status, 'draft', 'the claim is given back');
        assert.strictEqual(t.re_campaign_deliveries.length, 0);
        assert.strictEqual(t.re_notifications.length, 0);
        assert.deepStrictEqual(outbound, []);
      }));
      // At the cap exactly, it is not refused for size.
      const t2 = { re_org_settings: [settings()], re_campaigns: [campaignRow({ type: 'email' })], re_customers: buyers(2), re_campaign_deliveries: [], re_notifications: [] };
      await withFakeStore(t2, () => withNoNetwork(async () => {
        const e = await refusal(campaigns.send(ORG_A, t2.re_campaigns[0].id));
        assert.ok(!e || e.code !== 'CAMPAIGN_TOO_LARGE', e && e.message);
      }));
    } finally {
      env.campaigns.maxRecipients = saved;
    }
  });

  await testAsync('the hourly sweep does not send a scheduled campaign for a workspace whose plan lacks campaigns', async () => {
    const past = '2026-01-01T00:00:00Z';
    const t = {
      re_subscriptions: [{ id: 's1', organization_id: ORG_A, plan: 'starter', status: 'active', ended_at: null, started_at: '2026-01-01T00:00:00Z', renewal_date: '2099-01-01', limit_overrides: {}, feature_overrides: {} }],
      re_org_settings: [settings({ termii_api_key_encrypted: encrypt('TLkey'), termii_sender_id: 'Adron' })],
      re_campaigns: [campaignRow({ status: 'scheduled', scheduled_for: past })], re_customers: buyers(2), re_campaign_deliveries: [], re_notifications: [],
    };
    entitlements.invalidate(ORG_A);
    try {
      await withFakeStore(t, () => withNoNetwork(async () => {
        const r = await campaigns.sendDueScheduledCampaigns();
        assert.strictEqual(r.sent, 0);
        assert.strictEqual(t.re_campaigns[0].status, 'scheduled');
        assert.deepStrictEqual(outbound, []);
      }));
    } finally { entitlements.invalidate(ORG_A); }
  });
}

// ── #19 (C2-M5) — a stored daily allowance of AI calls per workspace ──
async function runAiAllowanceTests({ assert, testAsync, section, withFakeStore }) {
  section('Pre-pilot B #19 — stored per-workspace AI allowance (C2-M5)');
  const env = require('../config/env');
  const { supabaseAdmin } = require('../middleware/orgContext');
  const aiUsage = require('../services/aiUsage');
  const aiSettings = require('../services/aiSettings');
  const { AI_DAILY_CAPS, AI_USAGE_KINDS } = require('../config/aiCaps');
  const calls = [];
  // On supabaseAdmin itself: it inherits rpc from supabaseRaw, but an earlier test may have
  // left an own property there. Put back exactly what was there (own property or none).
  const withRpc = async (answer, fn) => {
    calls.length = 0;
    const own = Object.getOwnPropertyDescriptor(supabaseAdmin, 'rpc');
    supabaseAdmin.rpc = async (name, args) => { calls.push({ name, args }); return answer(name, args); };
    // The allowance is about the count, so the workspace has AI switched on here.
    const realIsEnabled = aiSettings.isEnabled;
    aiSettings.isEnabled = async () => true;
    try { return await fn(); } finally {
      aiSettings.isEnabled = realIsEnabled;
      if (own) Object.defineProperty(supabaseAdmin, 'rpc', own); else delete supabaseAdmin.rpc;
    }
  };

  await testAsync('takeModelCall: counted → allowed; NULL → daily_cap; the Lagos day and the kind\'s own limit are passed', async () => {
    await withRpc(() => ({ data: 7, error: null }), async () => {
      const r = await aiUsage.takeModelCall(ORG_A, 'assistant', { now: new Date('2026-12-18T23:30:00Z') });
      assert.deepStrictEqual(r, { allowed: true, used: 7, limit: AI_DAILY_CAPS.assistant });
      assert.strictEqual(calls[0].name, 're_ai_usage_take');
      assert.deepStrictEqual(calls[0].args, { p_org: ORG_A, p_kind: 'assistant', p_day: '2026-12-19', p_limit: AI_DAILY_CAPS.assistant });
    });
    await withRpc(() => ({ data: null, error: null }), async () => {
      assert.deepStrictEqual(await aiUsage.takeModelCall(ORG_A, 'brief'), { allowed: false, reason: 'daily_cap' });
    });
  });

  await testAsync('takeModelCall fails closed on a database error, open only when migration 124 is not applied; an unknown kind or no workspace is refused', async () => {
    await withRpc(() => ({ data: null, error: { code: '57014', message: 'timeout' } }), async () => {
      assert.deepStrictEqual(await aiUsage.takeModelCall(ORG_A, 'brief'), { allowed: false, reason: 'unavailable' });
    });
    await withRpc(() => { throw new Error('socket hang up'); }, async () => {
      assert.deepStrictEqual(await aiUsage.takeModelCall(ORG_A, 'brief'), { allowed: false, reason: 'unavailable' });
    });
    await withRpc(() => ({ data: null, error: { code: 'PGRST202', message: 'Could not find the function' } }), async () => {
      assert.deepStrictEqual(await aiUsage.takeModelCall(ORG_A, 'brief'), { allowed: true, uncounted: true });
    });
    await withRpc(() => ({ data: 1, error: null }), async () => {
      assert.strictEqual((await aiUsage.takeModelCall(ORG_A, 'no_such_kind')).allowed, false);
      assert.strictEqual((await aiUsage.takeModelCall(null, 'brief')).allowed, false);
      assert.strictEqual(calls.length, 0, 'neither reaches the database');
    });
  });

  // The two calls an outsider can trigger (a buyer's WhatsApp message): past the
  // allowance, the keyword reading is used and the model is not called.
  const realFetch = global.fetch;
  const savedKey = env.openai.apiKey;
  const modelCalls = [];
  const withModel = async (fn) => {
    env.openai.apiKey = 'sk-test';
    modelCalls.length = 0;
    global.fetch = async (url) => { modelCalls.push(String(url)); throw new Error('no network in tests'); };
    try { return await fn(); } finally { global.fetch = realFetch; env.openai.apiKey = savedKey; }
  };

  await testAsync('WhatsApp intent past the allowance: keyword reading, no model call; within it, the model is asked', async () => {
    const bot = require('../services/whatsappBotService');
    await withModel(() => withRpc(() => ({ data: null, error: null }), async () => {
      assert.strictEqual(await bot.classifyIntent('what is my balance', { orgId: ORG_A }), bot.keywordIntent ? bot.keywordIntent('what is my balance') : 'check_balance');
      assert.deepStrictEqual(modelCalls, []);
      assert.strictEqual(calls[0].args.p_kind, 'whatsapp_intent');
    }));
    await withModel(() => withRpc(() => ({ data: 1, error: null }), async () => {
      await bot.classifyIntent('what is my balance', { orgId: ORG_A });
      assert.strictEqual(modelCalls.length, 1, 'within the allowance the model is called');
    }));
  });

  await testAsync('sentiment past the allowance: keyword reading, no model call, and the keyword result is NOT cached', async () => {
    const sentiment = require('../services/sentimentService');
    const t = { re_sentiment_cache: [] };
    await withFakeStore(t, () => withModel(() => withRpc(() => ({ data: null, error: null }), async () => {
      const r = await sentiment.classifyAndCache('I cannot pay, I am very upset', { orgId: ORG_A });
      assert.strictEqual(r, sentiment.keywordSentiment('I cannot pay, I am very upset'));
      assert.deepStrictEqual(modelCalls, []);
      assert.strictEqual(t.re_sentiment_cache.length, 0);
      assert.strictEqual(calls[0].args.p_kind, 'sentiment');
    })));
  });

  await testAsync('every model caller takes its allowance before its call (all kinds used; the narration keeps its own stored limit)', async () => {
    const CALLERS = {
      aiAssistantService: 'assistant', aiBrief: 'brief', planRecommendationService: 'plan_recommendation',
      projectSummaryService: 'project_summary', forecastService: 'forecast', marketIntelAgent: 'market_intel',
      sentimentService: 'sentiment', whatsappBotService: 'whatsapp_intent',
    };
    assert.deepStrictEqual(Object.values(CALLERS).sort(), [...AI_USAGE_KINDS].sort());
    const servicesDir = path.join(__dirname, '..', 'services');
    for (const f of fs.readdirSync(servicesDir).filter((n) => n.endsWith('.js'))) {
      const text = fs.readFileSync(path.join(servicesDir, f), 'utf8');
      if (!/api\.openai\.com/.test(text)) continue;
      const name = f.replace(/\.js$/, '');
      if (name === 'salesVelocityService') {
        assert.ok(/NARRATION_DAILY_LIMIT/.test(text), 'the narration keeps its stored daily limit');
        continue;
      }
      if (name === 'aiModelCheck') {
        // C2-L11: reads the model list only (GET /v1/models/{model}) — never a prompt, so no allowance.
        assert.ok(!/chat\/completions|\/v1\/responses|\/v1\/embeddings/.test(text), 'the model check never sends a prompt');
        assert.ok(/method: 'GET'/.test(text), 'the model check is a GET');
        continue;
      }
      assert.ok(CALLERS[name], `${name} calls the model but takes no allowance`);
      assert.ok(text.includes(`takeModelCall(`) && text.includes(`'${CALLERS[name]}'`), `${name} takes the '${CALLERS[name]}' allowance`);
    }
  });
}

// ── #18 — a signing link signs one live version, once, while the buyer's links stand ──
async function runSigningTests({ assert, testAsync, section, withFakeStore }) {
  section('Pre-pilot B #18 — signing: no superseded or signed version, no erased buyer, one signature (C2-M1)');
  const env = require('../config/env');
  const jwt = require('jsonwebtoken');
  const DOC = 'dddddddd-0000-4000-8000-000000000001';
  const CUST = 'cccccccc-0000-4000-8000-000000000001';
  const removed = [];
  // documentService with the renderer and Storage replaced, so a signature can be
  // applied offline; everything else (the queries, the conditional write) is the real code.
  global.__signTestStorage = {
    BUCKET: 're-documents', SIGNED_URL_TTL_SECONDS: 60, ensureBucket: async () => {},
    uploadPdf: async (p) => p, createSignedUrl: async (p) => `https://storage.test/${p}`,
    removePrivateObjects: async (paths) => { removed.push(...paths); return { removed: paths.length, failed: [] }; },
  };
  const docs = loadMutant('../services/documentService', [
    ["const { renderHtmlToPdf } = require('./pdfAdapter');", 'const renderHtmlToPdf = async () => Buffer.from("%PDF-1.4 test");'],
    ["const { BUCKET, SIGNED_URL_TTL_SECONDS, ensureBucket, uploadPdf, createSignedUrl, removePrivateObjects } = require('./documentStorage');",
      'const { BUCKET, SIGNED_URL_TTL_SECONDS, ensureBucket, uploadPdf, createSignedUrl, removePrivateObjects } = global.__signTestStorage;'],
  ]);
  const savedAppUrl = env.appUrl;
  env.appUrl = 'https://app.test';
  const tokenOf = (url) => url.split('#token=')[1];
  const world = (docExtra = {}, custExtra = {}) => ({
    re_documents: [{
      id: DOC, organization_id: ORG_A, doc_type: 'subscriber_agreement', status: 'generated', storage_path: 'x/1.pdf',
      version: 1, signed_at: null, superseded_at: null, deleted_at: null,
      re_reservations: { id: 'r1', re_customers: { id: CUST, full_name: 'Ada Buyer', portal_token_version: 0 }, re_units: {}, re_installment_plans: [] },
      ...docExtra,
    }],
    re_customers: [{ id: CUST, organization_id: ORG_A, full_name: 'Ada Buyer', portal_token_version: 0, erasure_partial_at: null, anonymised_at: null, deleted_at: null, ...custExtra }],
    re_audit_log: [],
  });
  const link = (v = 0) => tokenOf(docs.issueSigningUrl({ id: DOC, organization_id: ORG_A }, { portal_token_version: v }));
  const refusedWith = async (p, code) => { try { await p; return false; } catch (e) { return e.statusCode === code ? true : `${e.statusCode} ${e.message}`; } };

  try {
    await testAsync('a link carries the buyer\'s link version (v)', async () => {
      const claims = jwt.decode(link(3));
      assert.strictEqual(claims.v, 3);
      assert.strictEqual(claims.did, DOC);
    });

    await testAsync('an issued, unsigned, live version opens', async () => {
      await withFakeStore(world(), async () => {
        const { doc, orgId } = await docs.loadSigningContext(link());
        assert.strictEqual(doc.id, DOC); assert.strictEqual(orgId, ORG_A);
      });
    });

    await testAsync('a signed version → 409; a superseded one → 410; one never issued (pending) → 409', async () => {
      await withFakeStore(world({ signed_at: '2026-12-01T10:00:00Z', status: 'signed' }), async () => {
        assert.strictEqual(await refusedWith(docs.loadSigningContext(link()), 409), true);
      });
      await withFakeStore(world({ status: 'superseded', superseded_at: '2026-12-02T10:00:00Z' }), async () => {
        assert.strictEqual(await refusedWith(docs.loadSigningContext(link()), 410), true);
      });
      await withFakeStore(world({ status: 'pending' }), async () => {
        assert.strictEqual(await refusedWith(docs.loadSigningContext(link()), 409), true);
      });
    });

    await testAsync('a buyer under erasure (partial, or anonymised) → 410, old links included', async () => {
      const oldLink = jwt.sign({ did: DOC, org: ORG_A }, env.jwt.secret, { algorithm: 'HS256', audience: 're-sign', expiresIn: '14d' });
      for (const extra of [{ erasure_partial_at: '2026-12-10T10:00:00Z', portal_token_version: 1 }, { anonymised_at: '2026-12-11T10:00:00Z' }]) {
        await withFakeStore(world({}, extra), async () => {
          assert.strictEqual(await refusedWith(docs.loadSigningContext(link(extra.portal_token_version || 0)), 410), true);
          const aud = jwt.decode(link()).aud;
          const legacy = jwt.sign({ did: DOC, org: ORG_A }, env.jwt.secret, { algorithm: 'HS256', audience: aud, expiresIn: '14d' });
          assert.strictEqual(await refusedWith(docs.loadSigningContext(legacy), 410), true, 'a link minted before #18 (no v) is refused too');
        });
      }
      assert.ok(oldLink);
    });

    await testAsync('revoking the buyer\'s links (portal_token_version bumped) stops an earlier signing link → 401', async () => {
      await withFakeStore(world({}, { portal_token_version: 2 }), async () => {
        assert.strictEqual(await refusedWith(docs.loadSigningContext(link(1)), 401), true);
        const { doc } = await docs.loadSigningContext(link(2));
        assert.strictEqual(doc.id, DOC, 'a link minted at the current version still opens');
      });
    });

    await testAsync('two signatures at once: exactly one lands; the other is 409 and its PDF is removed', async () => {
      const tables = world();
      removed.length = 0;
      await withFakeStore(tables, async () => {
        const t = link();
        const results = await Promise.allSettled([
          docs.applySignature(t, { signatureType: 'typed', signatureData: 'Ada Buyer', ip: '10.0.0.1' }),
          docs.applySignature(t, { signatureType: 'typed', signatureData: 'Ada Buyer', ip: '10.0.0.2' }),
        ]);
        const ok = results.filter((r) => r.status === 'fulfilled');
        const refused = results.filter((r) => r.status === 'rejected');
        assert.strictEqual(ok.length, 1, JSON.stringify(results.map((r) => r.status)));
        assert.strictEqual(refused.length, 1);
        assert.strictEqual(refused[0].reason.statusCode, 409);
        assert.strictEqual(tables.re_documents[0].status, 'signed');
        assert.strictEqual(removed.length, 1, 'the losing signature\'s PDF is removed');
        assert.notStrictEqual(removed[0], tables.re_documents[0].signed_storage_path, 'and it is not the one the row points at');
        assert.strictEqual(tables.re_audit_log.filter((e) => e.action === 'document.signed').length, 1);
      });
    });

    await testAsync('mutant: without the conditional write, both signatures land (the test above catches it)', async () => {
      const mutant = loadMutant('../services/documentService', [
        ["const { renderHtmlToPdf } = require('./pdfAdapter');", 'const renderHtmlToPdf = async () => Buffer.from("%PDF-1.4 test");'],
        ["const { BUCKET, SIGNED_URL_TTL_SECONDS, ensureBucket, uploadPdf, createSignedUrl, removePrivateObjects } = require('./documentStorage');",
          'const { BUCKET, SIGNED_URL_TTL_SECONDS, ensureBucket, uploadPdf, createSignedUrl, removePrivateObjects } = global.__signTestStorage;'],
        [".is('signed_at', null)\n    .is('superseded_at', null)\n    .in('status', SIGNABLE_STATUSES)\n    .select();", '.select();'],
      ]);
      await withFakeStore(world(), async () => {
        const t = link();
        const results = await Promise.allSettled([
          mutant.applySignature(t, { signatureType: 'typed', signatureData: 'Ada', ip: null }),
          mutant.applySignature(t, { signatureType: 'typed', signatureData: 'Ada', ip: null }),
        ]);
        assert.strictEqual(results.filter((r) => r.status === 'fulfilled').length, 2);
      });
    });
  } finally {
    env.appUrl = savedAppUrl;
    delete global.__signTestStorage;
  }
}

// ── Batch A item 1, follow-up: a receipt the request stopped waiting for ────────
// Found by the staging burst (30 payments at once in one workspace): with each
// workspace held to its own share of PDF renderers, most receipts outlived the
// request's 15s wait, and those still queued after the pool's 60s were dropped —
// the buyer's email meanwhile said "Your receipt is attached" with nothing attached.
async function runReceiptLaterTests({ assert, testAsync, section }) {
  section('Pre-pilot A item 1 follow-up — a receipt still rendering is finished later, never silently dropped');
  const events = require('../services/paymentEvents');
  const queueTimeout = () => Object.assign(new Error('PDF render timed out waiting for a free renderer (60000ms)'), { code: 'PDF_QUEUE_TIMEOUT' });
  const fast = { attempts: 3, delayMs: 1 };
  // The retry timer is unref'd (it must never hold a shutting-down server open), so a
  // test process with nothing else pending would simply exit mid-test. Hold it open.
  const keepAlive = setInterval(() => {}, 1000);
  try {

  await testAsync('a render that finishes after the request gave up is kept ("generated")', async () => {
    assert.strictEqual(await events.finishReceiptLater('o', 'p', Promise.resolve({ ok: true }), { retry: fast, generate: async () => { throw new Error('not called'); } }), 'generated');
  });

  await testAsync('dropped from the queue → asked for again, and kept when it then succeeds', async () => {
    let calls = 0;
    const generate = async () => { calls += 1; if (calls < 2) throw queueTimeout(); return { ok: true }; };
    assert.strictEqual(await events.finishReceiptLater('o', 'p', Promise.reject(queueTimeout()), { retry: fast, generate }), 'generated');
    assert.strictEqual(calls, 2);
  });

  await testAsync('a render that ran past its limit is asked for again too (its browser was replaced)', async () => {
    let calls = 0;
    const renderTimeout = () => Object.assign(new Error('PDF render timed out after 45000ms'), { code: 'PDF_RENDER_TIMEOUT' });
    const generate = async () => { calls += 1; return { ok: true }; };
    assert.strictEqual(await events.finishReceiptLater('o', 'p', Promise.reject(renderTimeout()), { retry: fast, generate }), 'generated');
    assert.strictEqual(calls, 1);
  });

  await testAsync('dropped every time → stops after three more tries; any other error is not retried', async () => {
    let calls = 0;
    const always = async () => { calls += 1; throw queueTimeout(); };
    assert.strictEqual(await events.finishReceiptLater('o', 'p', Promise.reject(queueTimeout()), { retry: fast, generate: always }), 'failed');
    assert.strictEqual(calls, 3);
    calls = 0;
    assert.strictEqual(await events.finishReceiptLater('o', 'p', Promise.reject(new Error('template broke')), { retry: fast, generate: always }), 'failed');
    assert.strictEqual(calls, 0);
  });

  await testAsync('onPaymentRecorded: a receipt slower than the request\'s wait is reported "pending" and still finished', async () => {
    const env = require('../config/env');
    const receipts = require('../services/receiptService');
    const savedFlag = env.features.autoReceipts;
    const savedGen = receipts.generateReceipt;
    const savedCtx = receipts.loadPaymentContext;
    let finished = false;
    env.features.autoReceipts = true;
    receipts.generateReceipt = () => new Promise((r) => setTimeout(() => { finished = true; r({ pdf: Buffer.from('x') }); }, 60));
    receipts.loadPaymentContext = async () => null; // nothing else to do for this payment
    try {
      const mutant = loadMutant('../services/paymentEvents', 'const RECEIPT_TIMEOUT_MS = 15_000;', 'const RECEIPT_TIMEOUT_MS = 10;');
      const outcome = await mutant.onPaymentRecorded({ orgId: ORG_A, paymentId: 'pay-1' });
      assert.ok(/^pending/.test(outcome.receipt), outcome.receipt);
      await new Promise((r) => setTimeout(r, 120));
      assert.strictEqual(finished, true, 'the render was not abandoned');
    } finally {
      env.features.autoReceipts = savedFlag;
      receipts.generateReceipt = savedGen;
      receipts.loadPaymentContext = savedCtx;
    }
  });

  await testAsync('the buyer email says the receipt is attached only when it is', async () => {
    const src = fs.readFileSync(require.resolve('../services/paymentEvents'), 'utf8');
    assert.ok(/receipt\?\.pdf \? 'Your receipt is attached\.' : `Your receipt is not attached/.test(src), 'the intro is chosen by whether a PDF is attached');
    assert.ok(!/\. Your receipt is attached\.`/.test(src), 'no unconditional "attached" sentence is left');
  });
  } finally { clearInterval(keepAlive); }
}

// ── #17 — whose App Secret signs a WhatsApp delivery ───────────────────────────
async function runWhatsAppWebhookTests({ assert, test, testAsync, section, withFakeStore }) {
  section('Pre-pilot B #17 — a WhatsApp delivery is trusted only with its own workspace\'s App Secret (C2-H1, C2-M2)');
  const env = require('../config/env');
  const { encrypt } = require('../utils/credentials');
  const notify = require('../services/notificationService');
  const bot = require('../services/whatsappBotService');
  const policy = require('../services/whatsappPolicy');
  const automation = require('../services/whatsappAutomationService');

  const withPlatformSecret = async (value, fn) => {
    const saved = env.whatsapp.appSecret;
    env.whatsapp.appSecret = value;
    try { return await fn(); } finally { env.whatsapp.appSecret = saved; }
  };
  const settings = (org, number, secret) => ({
    organization_id: org, whatsapp_phone_number_id: number,
    whatsapp_app_secret_encrypted: secret ? encrypt(secret) : null,
  });

  test('the signature check: right secret yes; wrong secret, no prefix, no header, no secret no', () => {
    const raw = Buffer.from('{"entry":[]}');
    assert.strictEqual(notify.whatsAppSignatureMatches(raw, sign(raw, 's1'), 's1'), true);
    assert.strictEqual(notify.whatsAppSignatureMatches(raw, sign(raw, 's1'), 's2'), false);
    assert.strictEqual(notify.whatsAppSignatureMatches(raw, sign(raw, 's1').slice('sha256='.length), 's1'), false);
    assert.strictEqual(notify.whatsAppSignatureMatches(raw, undefined, 's1'), false);
    assert.strictEqual(notify.whatsAppSignatureMatches(raw, sign(raw, ''), ''), false);
    assert.strictEqual(notify.whatsAppSignatureMatches(Buffer.from('{"entry":[1]}'), sign(raw, 's1'), 's1'), false, 'a changed body fails');
  });

  await testAsync('secrets for a workspace: its own only (never the platform\'s, never another workspace\'s); none → the platform\'s; none at all → nothing', async () => {
    await withPlatformSecret('platform-secret', async () => {
      await withFakeStore({ re_org_settings: [settings(ORG_A, '1001', 'secret-a'), settings(ORG_B, '1002', null)] }, async () => {
        assert.deepStrictEqual(await notify.whatsAppSecretsForOrg(ORG_A), ['secret-a']);
        assert.deepStrictEqual(await notify.whatsAppSecretsForOrg(ORG_B), ['platform-secret']);
        assert.deepStrictEqual(await notify.whatsAppSecretsForOrg('cccccccc-3333-4333-8333-333333333333'), ['platform-secret'], 'no settings row at all');
      });
    });
    await withPlatformSecret('', async () => {
      await withFakeStore({ re_org_settings: [settings(ORG_A, '1001', 'secret-a'), settings(ORG_B, '1002', null)] }, async () => {
        assert.deepStrictEqual(await notify.whatsAppSecretsForOrg(ORG_B), [], 'no secret anywhere: nothing can verify, so nothing is accepted');
      });
    });
  });

  await testAsync('a saved secret that cannot be decrypted is refused — not replaced by the platform\'s', async () => {
    await withPlatformSecret('platform-secret', async () => {
      await withFakeStore({ re_org_settings: [{ organization_id: ORG_A, whatsapp_phone_number_id: '1001', whatsapp_app_secret_encrypted: 'not-a-ciphertext' }] }, async () => {
        assert.deepStrictEqual(await notify.whatsAppSecretsForOrg(ORG_A), []);
      });
    });
  });

  await testAsync('mutant: a workspace with its own secret that also accepts the platform\'s is caught', async () => {
    const mutant = loadMutant('../services/notificationService', 'return secret ? [secret] : [];', 'return secret ? [secret, env.whatsapp.appSecret].filter(Boolean) : [];');
    await withPlatformSecret('platform-secret', async () => {
      await withFakeStore({ re_org_settings: [settings(ORG_A, '1001', 'secret-a')] }, async () => {
        const got = await mutant.whatsAppSecretsForOrg(ORG_A);
        assert.notDeepStrictEqual(got, ['secret-a'], 'the mutant must differ from the rule the test above asserts');
      });
    });
  });

  await testAsync('the number → workspace lookup: one row names it; two rows (before migration 123) name nobody; spaces trimmed', async () => {
    await withFakeStore({ re_org_settings: [settings(ORG_A, '1001', null), settings(ORG_B, '1002', null), settings('dddddddd-4444-4444-8444-444444444444', '1002', null)] }, async () => {
      assert.strictEqual(await bot.resolveOrgByPhoneNumberId('1001'), ORG_A);
      assert.strictEqual(await bot.resolveOrgByPhoneNumberId(' 1001 '), ORG_A);
      assert.strictEqual(await bot.resolveOrgByPhoneNumberId('1002'), null, 'held twice: refused, not guessed');
      assert.strictEqual(await bot.resolveOrgByPhoneNumberId('9999'), null);
      assert.strictEqual(await bot.resolveOrgByPhoneNumberId(''), null);
    });
  });

  // The real router, mounted the way server.js mounts it (raw body, before JSON).
  const express = require('express');
  const webhooks = require('../routes/webhooks');
  const app = express();
  app.use('/api/webhooks', express.raw({ type: '*/*', limit: '1mb' }), webhooks);
  const server = await new Promise((r) => { const sv = app.listen(0, '127.0.0.1', () => r(sv)); });
  const base = `http://127.0.0.1:${server.address().port}/api/webhooks/whatsapp`;
  const realFetch = global.fetch;
  const outbound = [];
  const post = (body, signature) => {
    const raw = typeof body === 'string' ? body : JSON.stringify(body);
    return realFetch(base, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(signature ? { 'X-Hub-Signature-256': signature } : {}) }, body: raw })
      .then(async (r) => ({ status: r.status, raw }));
  };
  const delivery = (...changes) => ({
    object: 'whatsapp_business_account',
    entry: [{ changes: changes.map(([number, text, id]) => ({ value: { metadata: { phone_number_id: number }, messages: [{ from: '2348031234567', id, text: { body: text } }] } })) }],
  });
  // Acted on = its message id reached the dedup table (the first step after verification).
  const settle = () => new Promise((r) => setTimeout(r, 150));
  const world = (rows) => ({ re_org_settings: rows, re_processed_whatsapp_messages: [], re_customers: [], re_notifications: [] });

  try {
    global.fetch = async (url) => { outbound.push(String(url)); throw new Error('no network in tests'); };

    await testAsync('the C2-H1 forgery: B\'s number, signed with A\'s own secret → 401 and nothing acted on', async () => {
      const tables = world([settings(ORG_A, '1001', 'secret-a'), settings(ORG_B, '1002', 'secret-b')]);
      await withPlatformSecret('', () => withFakeStore(tables, async () => {
        const body = delivery(['1002', 'STOP', 'wamid.forged']);
        const r = await post(body, sign(JSON.stringify(body), 'secret-a'));
        await settle();
        assert.strictEqual(r.status, 401);
        assert.strictEqual(tables.re_processed_whatsapp_messages.length, 0);
      }));
    });

    await testAsync('the same delivery signed with B\'s own secret → 200 and acted on for B', async () => {
      const tables = world([settings(ORG_A, '1001', 'secret-a'), settings(ORG_B, '1002', 'secret-b')]);
      await withPlatformSecret('', () => withFakeStore(tables, async () => {
        const body = delivery(['1002', 'Hello', 'wamid.genuine']);
        const r = await post(body, sign(JSON.stringify(body), 'secret-b'));
        await settle();
        assert.strictEqual(r.status, 200);
        assert.deepStrictEqual(tables.re_processed_whatsapp_messages.map((m) => m.message_id), ['wamid.genuine']);
      }));
    });

    await testAsync('cause 2: no secret anywhere and no signature → 401 (it used to be let through)', async () => {
      const tables = world([settings(ORG_A, '1001', null), settings(ORG_B, '1002', null)]);
      await withPlatformSecret('', () => withFakeStore(tables, async () => {
        const r = await post(delivery(['1002', 'STOP', 'wamid.unsigned']));
        await settle();
        assert.strictEqual(r.status, 401);
        assert.strictEqual(tables.re_processed_whatsapp_messages.length, 0);
      }));
    });

    await testAsync('a workspace with no secret of its own: the platform\'s secret is accepted, any other is not', async () => {
      const tables = world([settings(ORG_A, '1001', 'secret-a'), settings(ORG_B, '1002', null)]);
      await withPlatformSecret('platform-secret', () => withFakeStore(tables, async () => {
        const forged = delivery(['1002', 'STOP', 'wamid.b1']);
        assert.strictEqual((await post(forged, sign(JSON.stringify(forged), 'secret-a'))).status, 401);
        const genuine = delivery(['1002', 'Hi', 'wamid.b2']);
        assert.strictEqual((await post(genuine, sign(JSON.stringify(genuine), 'platform-secret'))).status, 200);
        await settle();
        assert.deepStrictEqual(tables.re_processed_whatsapp_messages.map((m) => m.message_id), ['wamid.b2']);
      }));
    });

    await testAsync('a workspace WITH its own secret: a delivery signed with the platform\'s is refused', async () => {
      const tables = world([settings(ORG_A, '1001', 'secret-a')]);
      await withPlatformSecret('platform-secret', () => withFakeStore(tables, async () => {
        const body = delivery(['1001', 'STOP', 'wamid.a1']);
        assert.strictEqual((await post(body, sign(JSON.stringify(body), 'platform-secret'))).status, 401);
        await settle();
        assert.strictEqual(tables.re_processed_whatsapp_messages.length, 0);
      }));
    });

    await testAsync('one delivery naming two numbers, signed with A\'s secret: only A\'s message is acted on', async () => {
      const tables = world([settings(ORG_A, '1001', 'secret-a'), settings(ORG_B, '1002', 'secret-b')]);
      await withPlatformSecret('', () => withFakeStore(tables, async () => {
        const body = delivery(['1001', 'Hi', 'wamid.mixA'], ['1002', 'STOP', 'wamid.mixB']);
        const r = await post(body, sign(JSON.stringify(body), 'secret-a'));
        await settle();
        assert.strictEqual(r.status, 200);
        assert.deepStrictEqual(tables.re_processed_whatsapp_messages.map((m) => m.message_id), ['wamid.mixA']);
      }));
    });

    await testAsync('a number no workspace holds, or one held twice → 401; malformed JSON → 400', async () => {
      const tables = world([settings(ORG_A, '1001', 'secret-a'), settings(ORG_B, '1003', 'secret-b'), settings('dddddddd-4444-4444-8444-444444444444', '1003', 'secret-b')]);
      await withPlatformSecret('', () => withFakeStore(tables, async () => {
        const unknown = delivery(['5555', 'STOP', 'wamid.u']);
        assert.strictEqual((await post(unknown, sign(JSON.stringify(unknown), 'secret-a'))).status, 401);
        const twice = delivery(['1003', 'STOP', 'wamid.t']);
        assert.strictEqual((await post(twice, sign(JSON.stringify(twice), 'secret-b'))).status, 401);
        assert.strictEqual((await post('{not json', sign('{not json', 'secret-a'))).status, 400);
        await settle();
        assert.strictEqual(tables.re_processed_whatsapp_messages.length, 0);
      }));
    });

    await testAsync('a lookup that fails → 503 (Meta delivers it again), not 401 and not "accepted"', async () => {
      const { supabaseRaw } = require('../middleware/orgContext');
      const saved = supabaseRaw.from;
      supabaseRaw.from = () => {
        const b = { select: () => b, eq: () => b, limit: () => b, maybeSingle: async () => ({ data: null, error: { message: 'boom' } }),
          then: (res, rej) => Promise.resolve({ data: null, error: { message: 'boom', code: 'XX000' } }).then(res, rej) };
        return b;
      };
      try {
        const body = delivery(['1001', 'STOP', 'wamid.e']);
        assert.strictEqual((await post(body, sign(JSON.stringify(body), 'secret-a'))).status, 503);
      } finally { supabaseRaw.from = saved; }
    });

    test('nothing tried the network', () => { assert.deepStrictEqual(outbound.filter((u) => !u.includes('127.0.0.1')), []); });
  } finally {
    global.fetch = realFetch;
    await new Promise((r) => server.close(r));
  }

  // ── automatic sending needs replies to be receivable ─────────────────────────
  test('enable blockers: replies not verifiable → "no_app_secret"; an older caller without the field is not blocked by it', () => {
    const ok = { connected: true, testSucceededAt: '2026-12-01T10:00:00Z', connectionChangedAt: '2026-12-01T09:00:00Z' };
    assert.deepStrictEqual(policy.enableBlockers({ ...ok, inboundVerifiable: true }), []);
    assert.deepStrictEqual(policy.enableBlockers({ ...ok, inboundVerifiable: false }).map((b) => b.code), ['no_app_secret']);
    assert.deepStrictEqual(policy.enableBlockers(ok), []);
  });

  await testAsync('the automation state: no secret of its own and none on the platform → cannot be switched on, and says why', async () => {
    const row = { organization_id: ORG_A, whatsapp_token_encrypted: encrypt('t'), whatsapp_phone_number_id: '1001',
      whatsapp_app_secret_encrypted: null, whatsapp_automation_enabled: false,
      whatsapp_test_succeeded_at: '2026-12-01T10:00:00Z', whatsapp_connection_changed_at: '2026-12-01T09:00:00Z' };
    await withPlatformSecret('', () => withFakeStore({ re_org_settings: [row] }, async () => {
      const s = await automation.getState(ORG_A);
      assert.strictEqual(s.inbound_verifiable, false);
      assert.strictEqual(s.can_enable, false);
      assert.deepStrictEqual(s.blockers.map((b) => b.code), ['no_app_secret']);
      await assert.rejects(() => automation.enable(ORG_A, null), (e) => e.statusCode === 409 && e.code === 'AUTOMATION_BLOCKED');
    }));
    await withPlatformSecret('', () => withFakeStore({ re_org_settings: [{ ...row, whatsapp_app_secret_encrypted: encrypt('secret-a') }] }, async () => {
      const s = await automation.getState(ORG_A);
      assert.strictEqual(s.inbound_verifiable, true);
      assert.strictEqual(s.can_enable, true);
    }));
  });

  await testAsync('clearing the App Secret switches automatic sending off — unless the platform secret still verifies replies', async () => {
    const on = () => ({ organization_id: ORG_A, whatsapp_automation_enabled: true, whatsapp_app_secret_encrypted: null });
    let tables = { re_org_settings: [on()], re_audit_log: [] };
    await withPlatformSecret('', () => withFakeStore(tables, async () => {
      assert.strictEqual(await automation.noteAppSecretRemoved(ORG_A), true);
      assert.strictEqual(tables.re_org_settings[0].whatsapp_automation_enabled, false);
      assert.ok(/App Secret was removed/.test(tables.re_org_settings[0].whatsapp_automation_disabled_reason));
    }));
    tables = { re_org_settings: [on()], re_audit_log: [] };
    await withPlatformSecret('platform-secret', () => withFakeStore(tables, async () => {
      assert.strictEqual(await automation.noteAppSecretRemoved(ORG_A), false);
      assert.strictEqual(tables.re_org_settings[0].whatsapp_automation_enabled, true);
    }));
  });
}

module.exports = { run, loadMutant };
