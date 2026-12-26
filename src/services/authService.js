// authService.js — credentials, sessions and Google sign-in.
//
// This is the file that changed what this service is. It used to only VERIFY
// bearer tokens; it now issues them as well. The middleware did not change:
// a token minted here is the same HS256 token, signed with the same
// JWT_SECRET, carrying the same `id` claim that src/middleware/auth.js has
// always expected. Anything already issuing tokens against that secret keeps
// working alongside this.
//
// ── Why scrypt and not bcrypt ──────────────────────────────────────────────
// bcrypt means a native module, which means a compiler on the deploy host and
// a class of build failure that has nothing to do with this product. scrypt is
// in Node's standard library, is memory-hard, and is what OWASP names as an
// acceptable alternative when Argon2 isn't available. No dependency, no build
// step, nothing to go wrong on Render.
//
// ── Enumeration ────────────────────────────────────────────────────────────
// Login and forgot-password answer identically whether or not the address
// exists. Login also runs a dummy hash comparison for unknown users, so the
// response time does not quietly leak the answer either.

const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const speakeasy = require('speakeasy');
const env = require('../config/env');
const { supabaseAdmin } = require('../middleware/orgContext');
const { encrypt, decrypt } = require('../utils/credentials');

// Cost parameters — OWASP's current scrypt minimum (N=2^16, r=8, p=1) or
// stronger; p=2 here for extra resistance to parallel (GPU/ASIC) attack
// hardware, at the cost of proportionally more CPU per login. They are
// stored in the hash string, so raising them later leaves old rows
// verifiable — verifyPassword below always re-derives with the N/r/p
// embedded in the STORED hash, never with this live constant, which is
// exactly what makes that safe: an existing user's row still reads
// scrypt$16384$8$1$... and still verifies correctly against it, while every
// password hashed (or reset) from now on gets the stronger parameters.
const SCRYPT = { N: 65_536, r: 8, p: 2, keylen: 64 };
// N * r * 128 * 2 must stay under this ceiling or Node throws
// ERR_CRYPTO_INVALID_SCRYPT_PARAM. At N=65536, r=8 that's ~128MB; rounded up
// to a clean 256MB so there is headroom without having to retune this again.
// A larger ceiling than an old row's own N*r*128*2 needs is harmless — it is
// only a cap, not an allocation — so this single constant covers both the
// new parameters above and any pre-existing N=16384 row verifyPassword reads.
const SCRYPT_MAXMEM = 256 * 1024 * 1024;

const MIN_PASSWORD_LENGTH = 9;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

// Independent of the per-IP limiter in routes/auth.js: a distributed
// attacker rotating source IPs exhausts that one but not this one, since it
// keys on the account rather than where the request came from.
const MAX_FAILED_LOGIN_ATTEMPTS = 5;
const LOCKOUT_MINUTES = 15;

const badRequest = (message) => Object.assign(new Error(message), { statusCode: 400 });
const unauthorized = (message) => Object.assign(new Error(message), { statusCode: 401 });
const conflict = (message, code) => Object.assign(new Error(message), { statusCode: 409 }, code ? { code } : {});

const normalizeEmail = (value) => String(value || '').trim().toLowerCase();

// ── Password hashing ───────────────────────────────────────────────────────
function scryptKey(password, salt) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(
      String(password).normalize('NFKC'), // "é" typed two ways must hash alike
      salt,
      SCRYPT.keylen,
      { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, maxmem: SCRYPT_MAXMEM },
      (err, key) => (err ? reject(err) : resolve(key))
    );
  });
}

async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = await scryptKey(password, salt);
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString('hex')}$${key.toString('hex')}`;
}

async function verifyPassword(password, stored) {
  // A NULL hash is a Google-only or pre-migration account. It must never be
  // read as "no password set, so any password works".
  if (!stored || typeof stored !== 'string') return false;

  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;

  const [, n, r, p, saltHex, keyHex] = parts;
  const salt = Buffer.from(saltHex, 'hex');
  const expected = Buffer.from(keyHex, 'hex');

  let actual;
  try {
    actual = await new Promise((resolve, reject) => {
      crypto.scrypt(
        String(password).normalize('NFKC'),
        salt,
        expected.length,
        { N: Number(n), r: Number(r), p: Number(p), maxmem: SCRYPT_MAXMEM },
        (err, key) => (err ? reject(err) : resolve(key))
      );
    });
  } catch {
    return false;
  }

  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

// Burned on a login attempt for an address that does not exist, so "no such
// user" and "wrong password" take about the same time to answer.
const DUMMY_HASH_PROMISE = hashPassword(crypto.randomBytes(24).toString('hex'));
async function burnTime() {
  try {
    await verifyPassword('not-the-password', await DUMMY_HASH_PROMISE);
  } catch {
    /* timing padding only; never fails a request */
  }
}

// ── Attempt accounting (audit C1-L2) ───────────────────────────────────────
// An attempt — a password, a 2FA code, or a backup code — is COUNTED BEFORE it
// is checked, by a conditional update (`failed_login_count` still equal to what
// was read), so parallel guesses each claim a different count: only the first
// MAX_FAILED_LOGIN_ATTEMPTS are ever checked, and the claim that reaches the
// limit sets the lock in the same write. A right answer resets the count, as
// before. It used to be read, check, then write count + 1: twenty guesses sent
// at once all read the same count and were all checked.
//
// A lockout that has run out (or a count left at the limit with no lock) starts
// a fresh count, so an account is never locked for longer than LOCKOUT_MINUTES.
//
// Bookkeeping must never be why a sign-in fails: a write that ERRORS lets the
// attempt through, with a warning, as the old code did. Losing the race five
// times running is not an error — it is a burst of attempts at one account, and
// the attempt is refused.
const CLAIM_RETRIES = 5;

async function claimAttempt(user) {
  let row = { failed_login_count: user.failed_login_count, locked_until: user.locked_until };
  for (let i = 0; i < CLAIM_RETRIES; i += 1) {
    const now = Date.now();
    const lockedUntil = row.locked_until ? Date.parse(row.locked_until) : NaN;
    if (lockedUntil > now) return { allowed: false, locked: true };
    const stored = Number(row.failed_login_count || 0);
    const base = Number.isFinite(lockedUntil) || stored >= MAX_FAILED_LOGIN_ATTEMPTS ? 0 : stored;
    const next = base + 1;
    const updates = {
      failed_login_count: next,
      locked_until: next >= MAX_FAILED_LOGIN_ATTEMPTS ? new Date(now + LOCKOUT_MINUTES * 60_000).toISOString() : null,
    };
    try {
      const { data, error } = await supabaseAdmin.from('users')
        .update(updates).eq('id', user.id).eq('failed_login_count', Number(row.failed_login_count || 0)).select('id');
      if (error) {
        console.warn('[auth] could not record a sign-in attempt:', error.message);
        return { allowed: true, counted: false };
      }
      if (data && data.length) return { allowed: true, counted: true, base, next };
      const fresh = await supabaseAdmin.from('users').select('failed_login_count, locked_until').eq('id', user.id).maybeSingle();
      if (fresh.error || !fresh.data) {
        console.warn('[auth] could not re-read the sign-in count:', fresh.error ? fresh.error.message : 'no row');
        return { allowed: true, counted: false };
      }
      row = fresh.data;
    } catch (err) {
      console.warn('[auth] could not record a sign-in attempt:', err.message);
      return { allowed: true, counted: false };
    }
  }
  console.warn(`[auth] sign-in attempt refused after ${CLAIM_RETRIES} lost races on one account: ${user.id}`);
  return { allowed: false, locked: false };
}

// Gives back one claimed attempt — a correct password whose session still waits
// for the second factor. Not a reset: a captured password must not be a way to
// clear the count between 2FA guesses. Only if nothing was claimed since.
async function refundAttempt(user, claim) {
  if (!claim || !claim.counted) return;
  try {
    await supabaseAdmin.from('users')
      .update({ failed_login_count: claim.base, locked_until: null })
      .eq('id', user.id).eq('failed_login_count', claim.next);
  } catch (err) {
    console.warn('[auth] could not return a sign-in attempt:', err.message);
  }
}

async function clearAttempts(userId, extra = {}) {
  await supabaseAdmin.from('users')
    .update({ ...extra, failed_login_count: 0, locked_until: null })
    .eq('id', userId);
}

// ── Validation ─────────────────────────────────────────────────────────────
function assertValidEmail(email) {
  if (!EMAIL_PATTERN.test(normalizeEmail(email))) {
    throw badRequest('Enter a valid email address.');
  }
}

function assertValidCredentials(email, password) {
  assertValidEmail(email);
  if (typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH) {
    throw badRequest(`Password must be at least ${MIN_PASSWORD_LENGTH} characters.`);
  }
  // Long passwords are good; unbounded ones are a way to make the server do
  // arbitrary work per request.
  if (password.length > 200) throw badRequest('Password must be under 200 characters.');
}

// ── Sessions ───────────────────────────────────────────────────────────────
// `id` is the claim src/middleware/auth.js reads; `sub` is set to the same
// value so a token from here also satisfies anything expecting the standard
// claim. `email` is carried for display only — the middleware never trusts it
// for authorization.
// `tv` is the session generation. middleware/auth.js compares it to
// users.token_version and rejects a mismatch, which is how a password change or
// a removal from a team kills tokens that have not expired yet. Defaults to 0
// so a caller that did not select the column still produces a usable token.
// `expiresIn` overrides env.jwt.expiresIn (30d) for a caller that needs a
// deliberately short-lived token — currently only adminService.impersonateWorkspace,
// which must NOT silently inherit the 30-day default meant for a real staff
// session. Omitted, this behaves exactly as it always has.
// Audit C1-M13: a platform administrator's impersonation token is marked (imp) and
// short. The middleware refuses a marked token whose lifetime is longer than this,
// so a marked token can never be a long session, and attributes everything done
// with it to the administrator.
const IMPERSONATION_MARK = 'platform_admin';
const IMPERSONATION_TTL_SECONDS = 30 * 60;

function issueToken(user, { expiresIn, impersonation = false } = {}) {
  const claims = { id: user.id, sub: user.id, email: user.email, tv: Number(user.token_version || 0) };
  if (impersonation) claims.imp = IMPERSONATION_MARK;
  return jwt.sign(
    claims,
    env.jwt.secret,
    { algorithm: 'HS256', expiresIn: impersonation ? IMPERSONATION_TTL_SECONDS : (expiresIn || env.jwt.expiresIn) }
  );
}

// Ends every existing session for one user, then hands back the new generation
// so the caller can mint a replacement token for whoever is still legitimately
// signed in — the person changing their own password should not be logged out
// by doing so.
//
// Never throws: a database without migration 004 has no such column, and a
// password change failing outright would be worse than one that does not revoke
// old sessions. The warning says which happened.
async function bumpTokenVersion(userId) {
  try {
    // Supabase's REST client has no atomic increment, so this is read-then-
    // write. A lost update between two concurrent callers is harmless here:
    // both of them are invalidating, and either result invalidates every token
    // issued before now.
    const { data: current, error: readError } = await supabaseAdmin
      .from('users')
      .select('token_version')
      .eq('id', userId)
      .maybeSingle();

    if (readError) {
      console.warn('[auth] could not read token_version:', readError.message);
      return null;
    }
    if (!current) return null;

    const next = Number(current.token_version || 0) + 1;

    const { error: writeError } = await supabaseAdmin
      .from('users')
      .update({ token_version: next })
      .eq('id', userId);

    if (writeError) {
      console.warn('[auth] could not invalidate existing sessions:', writeError.message);
      return null;
    }
    return next;
  } catch (err) {
    console.warn('[auth] session invalidation threw:', err.message);
    return null;
  }
}

const PUBLIC_USER_COLUMNS = 'id, email, full_name, company_name, avatar_url, created_at, token_version';

const publicUser = (user) => ({
  id: user.id,
  email: user.email,
  full_name: user.full_name || null,
  company_name: user.company_name || null,
  avatar_url: user.avatar_url || null,
});

async function findUserByEmail(email) {
  // .eq, not .ilike: the email column is stored lowercase behind a unique
  // index, and normalizeEmail already lowercases/trims — an exact match is
  // correct and loses nothing. .ilike interprets % and _ in the SUBMITTED
  // address as SQL wildcards (normalizeEmail does not escape them), so
  // "a%@x.com" would match any address starting "a" and ending "@x.com"
  // instead of failing to match anything, as a nonexistent literal address
  // should.
  const { data, error } = await supabaseAdmin
    .from('users')
    .select(`${PUBLIC_USER_COLUMNS}, password_hash, google_sub, email_verified_at, failed_login_count, locked_until, totp_enabled`)
    .eq('email', normalizeEmail(email))
    .maybeSingle();
  if (error) throw error;
  return data || null;
}

// The same account, by id (audit C1-L14). Account changes — the email or password on
// PATCH /auth/me, accepting an invitation — are keyed on the signed-in id and compare
// against the address stored NOW, never the one a token was minted with: a token keeps
// the email it was issued under for its whole life, and that may no longer be this
// account's address.
async function findUserById(userId) {
  if (!userId) return null;
  const { data, error } = await supabaseAdmin
    .from('users')
    .select(`${PUBLIC_USER_COLUMNS}, password_hash, google_sub, email_verified_at, failed_login_count, locked_until, totp_enabled`)
    .eq('id', userId)
    .maybeSingle();
  if (error) throw error;
  return data || null;
}

// AUDIT FIX (C4) — moved here from adminService.js (which still uses it,
// for the platform-admin password reset/hard-delete audit trail) so
// routes/auth.js can reuse the exact same "which workspace(s) does this
// audit event belong in" resolution for a person's OWN security actions
// (2FA, password, email, avatar), rather than a second, drifting copy of
// this query. A team member's security event belongs in every workspace
// they're an active member of — every co-worker's audit log should be able
// to show "this account's password changed" — not just whichever workspace
// happens to be selected in their browser right now (which the request
// might not even carry, e.g. mid-login before a session exists at all).
// Falls back to the user's own id, same as everywhere else in this product
// treats a solo account: CLAUDE.md's "organization_id = user.team_id ??
// user.id".
async function activeOrgIdsFor(userId) {
  const { data: memberships, error } = await supabaseAdmin
    .from('team_members')
    .select('team_id, status')
    .eq('user_id', userId);
  if (error) throw error;

  const activeTeamIds = (memberships || []).filter((m) => m.status === 'active').map((m) => m.team_id);
  return activeTeamIds.length ? activeTeamIds : [userId];
}

// Sign-up approval (migrations/134, Phase 3 Batch H): the status ('pending', or 'invited' for
// someone signing up with an invitation or access link) and the IP are written WITH the
// account, so an invited person is never pending for a moment. On a database without 134 the
// two columns are left out and the account behaves as before (approved). Returns the insert's
// { data, error } plus the status that was actually stored.
const isMissingSignupColumn = (error) => Boolean(error) && (error.code === 'PGRST204' || error.code === '42703')
  && /signup_/.test(String(error.message || ''));

async function insertNewUser(row, { signupStatus = null, signupIp = null } = {}) {
  if (!signupStatus) {
    const plain = await supabaseAdmin.from('users').insert(row).select(PUBLIC_USER_COLUMNS).single();
    return { ...plain, signupStatus: null };
  }
  const withSignup = { ...row, signup_status: signupStatus, signup_ip: signupIp ? String(signupIp).slice(0, 64) : null };
  const first = await supabaseAdmin.from('users').insert(withSignup).select(PUBLIC_USER_COLUMNS).single();
  if (first.error && isMissingSignupColumn(first.error)) {
    const plain = await supabaseAdmin.from('users').insert(row).select(PUBLIC_USER_COLUMNS).single();
    return { ...plain, signupStatus: 'approved' };
  }
  return { ...first, signupStatus };
}

// ── Register ───────────────────────────────────────────────────────────────
async function register({ email, password, full_name, company_name, acceptedTerms, signupStatus = 'pending', signupIp = null }) {
  if (!env.auth.allowRegistration) {
    throw Object.assign(new Error('Sign-up is closed. Ask your administrator for an invite.'), { statusCode: 403 });
  }
  // AUDIT FIX (L1) — consent used to be passive text under the form with
  // nothing enforcing or recording it. Required here, not just in the
  // frontend's own checkbox check, so this cannot be bypassed by calling
  // the API directly.
  if (acceptedTerms !== true) {
    throw badRequest('You must accept the Terms & Conditions and Privacy Policy to create an account.');
  }
  assertValidCredentials(email, password);

  const normalized = normalizeEmail(email);
  if (await findUserByEmail(normalized)) {
    // Registration is the one flow where hiding the answer helps nobody: the
    // person is standing at the form and needs to be told to sign in instead.
    throw Object.assign(new Error('An account with that email already exists. Sign in instead.'), { statusCode: 409 });
  }

  // No email-verification step: this deployment's Resend account is
  // sandboxed to send only to its own owner, so a confirmation link would
  // never reach an actual user. Every account is usable the instant it is
  // created — see CLAUDE.md's "Sign-up and sign-in" for the reasoning.
  const now = new Date().toISOString();

  const { data, error, signupStatus: storedStatus } = await insertNewUser({
    email: normalized,
    password_hash: await hashPassword(password),
    full_name: (full_name || '').trim() || null,
    company_name: (company_name || '').trim() || null,
    last_login_at: now,
    email_verified_at: now,
    // AUDIT FIX (L1) — durable record of consent, not just the passive
    // text that used to sit under the form.
    accepted_terms_at: now,
  }, { signupStatus, signupIp });

  // 23505 = someone registered the same address between the check and here.
  if (error?.code === '23505') {
    throw Object.assign(new Error('An account with that email already exists. Sign in instead.'), { statusCode: 409 });
  }
  if (error) throw error;

  return {
    token: issueToken(data),
    user: publicUser(data),
    email_verified: true,
    // 'pending' until the platform operator approves the workspace (migrations/134);
    // 'approved' on a database without it.
    signup_status: storedStatus || 'approved',
  };
}

// ── Login ──────────────────────────────────────────────────────────────────
async function login({ email, password }) {
  if (!email || !password) throw badRequest('Email and password are required.');

  const user = await findUserByEmail(email);

  // Checked before the password, not after — a locked account never runs
  // verifyPassword at all, so a guess made while locked out learns nothing
  // about how close it was, and burnTime() below pads the timing to match.
  //
  // The response for this case must be BYTE-IDENTICAL to a wrong password —
  // same status, same message. claimAttempt only ever runs for an
  // address with a real account, so `locked` can only ever be true for one:
  // a distinct 429 here (this used to be a 429 with its own message) turns
  // the response itself into an account-existence oracle — five wrong
  // guesses against a real address then a sixth attempt reads differently
  // (429) than the same sequence against an address that does not exist
  // (always 401) — which directly contradicts this file's own stated
  // anti-enumeration design (see the top-of-file comment). The lock is still
  // fully enforced; it is just never visible in the response shape. Whoever
  // owns this account still has a persisted signal of it: locked_until
  // itself, on the row.
  if (!user) {
    await burnTime();
    throw unauthorized('Incorrect email or password.');
  }
  // Counted before the password is checked (claimAttempt above); a locked
  // account, or one whose last attempts are still being counted, is refused
  // without the password ever being checked.
  const claim = await claimAttempt(user);
  if (!claim.allowed) {
    await burnTime();
    console.warn(`[auth] login attempt against a locked account: ${user.id}`);
    throw unauthorized('Incorrect email or password.');
  }

  if (!(await verifyPassword(password, user.password_hash))) {
    // Already counted. One message for every failure: which it was is not
    // the attacker's business.
    throw unauthorized('Incorrect email or password.');
  }

  // SECTION 2 — 2FA, checked BEFORE last_login_at/lockout are cleared below:
  // the password just verified is real, but the session is not fully
  // established until the second factor does too, so this account's
  // "successful login" bookkeeping waits for loginWithTotp to do it instead.
  // A short-lived, narrow-purpose token stands in for the real session in
  // the meantime — aud:'re-2fa-pending' means src/middleware/auth.js
  // rejects it outright against every real /api/re/* route, the same
  // boundary a buyer-portal token already relies on (see
  // portalService.js's own comment on aud:'re-portal').
  if (user.totp_enabled) {
    // The password was right, so its claim goes back — but the count is not
    // reset until the code is right too (see refundAttempt).
    await refundAttempt(user, claim);
    return { requires_2fa: true, partial_token: issue2faPendingToken(user) };
  }

  await clearAttempts(user.id, { last_login_at: new Date().toISOString() });

  // email_verified_at is read here only for accounts that predate this
  // deployment's removal of the verification gate — nothing in the app
  // branches on it any more, but it stays true to what the column says.
  return {
    token: issueToken(user),
    user: publicUser(user),
    email_verified: Boolean(user.email_verified_at),
  };
}

// ── Two-factor authentication (SECTION 2) ───────────────────────────────────
// Owner role only — enforced by routes/auth.js at setup/verify/disable time
// (permissions.js has no per-account, cross-workspace notion of "owner" to
// check here), not by anything in this file. Once enabled, totp_enabled is
// an ACCOUNT property, not a per-workspace one — it protects the person
// signing in, independent of which workspace they are about to select.
const TOTP_PENDING_AUDIENCE = 're-2fa-pending';
const TOTP_PENDING_TTL = '5m';
const TOTP_ISSUER = 'Archta';
const BACKUP_CODE_COUNT = 8;

// `termsAccepted`: a Google sign-in whose account had not yet accepted the
// Terms did so on this attempt; loginWithTotp records it once the code is right.
function issue2faPendingToken(user, { termsAccepted = false } = {}) {
  return jwt.sign(termsAccepted ? { id: user.id, terms: true } : { id: user.id }, env.jwt.secret, {
    algorithm: 'HS256',
    audience: TOTP_PENDING_AUDIENCE,
    expiresIn: TOTP_PENDING_TTL,
  });
}

function verify2faPendingToken(token) {
  try {
    return jwt.verify(token, env.jwt.secret, { algorithms: ['HS256'], audience: TOTP_PENDING_AUDIENCE });
  } catch (err) {
    throw unauthorized(err.name === 'TokenExpiredError'
      ? 'That took too long. Sign in again.'
      : 'This 2FA session is not valid. Sign in again.');
  }
}

// XXXXX-XXXXX, uppercase hex — easy to read back off a screen once, easy to
// type once. Never shown again after verifyTotpSetup returns them.
function generateBackupCodes() {
  return Array.from({ length: BACKUP_CODE_COUNT }, () => {
    const raw = crypto.randomBytes(5).toString('hex').toUpperCase();
    return `${raw.slice(0, 5)}-${raw.slice(5, 10)}`;
  });
}

// Generates a NEW secret and stores it encrypted, but leaves totp_enabled
// false — 2FA only actually turns on once verifyTotpSetup below confirms
// the owner scanned it correctly. Calling this again before verifying just
// replaces the pending secret; nothing is enabled by this step alone.
//
// Audit C1-M1: this used to switch 2FA OFF (totp_enabled: false, a new secret,
// the backup codes gone) for anyone holding a session, with no password and no
// code — while turning it off properly (disableTotp) demands both. Now:
//   * the current password is required (an account with one), counted like a
//     sign-in attempt, so a stolen session cannot switch on a second factor
//     the owner does not hold either;
//   * while 2FA is ON this refuses (409): setting it up again goes through
//     disableTotp, which needs the password AND a current code;
//   * the write is conditional on totp_enabled still being false, so a setup
//     racing a just-finished enrolment cannot undo it.
async function setupTotp(userId, email, { currentPassword } = {}) {
  const { data: user, error: readError } = await supabaseAdmin
    .from('users')
    .select('id, password_hash, totp_enabled, failed_login_count, locked_until')
    .eq('id', userId)
    .maybeSingle();
  if (readError) throw readError;
  if (!user) throw unauthorized('Account not found.');
  if (user.totp_enabled) {
    throw conflict('Two-factor authentication is already on. To set it up again, turn it off first — that needs your password and a current code.');
  }
  await assertCurrentPassword(user, currentPassword);

  const secret = speakeasy.generateSecret({ length: 20, name: `${TOTP_ISSUER} (${email})`, issuer: TOTP_ISSUER });

  const { data: written, error } = await supabaseAdmin
    .from('users')
    .update({ totp_secret_encrypted: encrypt(secret.base32), totp_backup_codes: [] })
    .eq('id', userId)
    .eq('totp_enabled', false)
    .select('id');
  if (error) throw error;
  if (!written || !written.length) throw conflict('Two-factor authentication was just turned on. Reload to see it.');

  return { secret: secret.base32, otpauth_url: secret.otpauth_url };
}

// The current password, for an account that has one (a Google-only account has
// none to give). Counted as an attempt, so a session cannot be used to guess it
// past the same lockout a sign-in hits; a right answer clears the count.
async function assertCurrentPassword(user, currentPassword) {
  if (!user.password_hash) return;
  if (!currentPassword) throw badRequest('Enter your current password.');
  const claim = await claimAttempt(user);
  if (!claim.allowed) throw unauthorized('Too many wrong attempts. This account is locked for a few minutes.');
  if (!(await verifyPassword(currentPassword, user.password_hash))) throw unauthorized('Current password is incorrect.');
  await refundAttempt(user, claim);
}

// Confirms enrollment. Only once the code verifies against the PENDING
// secret setupTotp just stored does 2FA actually turn on and backup codes
// get minted — generating working bypass codes for a secret nobody has
// confirmed they can actually read yet would be backwards.
async function verifyTotpSetup(userId, code) {
  const { data: user, error } = await supabaseAdmin
    .from('users')
    .select('totp_secret_encrypted, totp_enabled')
    .eq('id', userId)
    .maybeSingle();
  if (error) throw error;
  // Once on, this must not mint a fresh set of backup codes for whoever holds
  // the session (it used to: any valid code replaced them all).
  if (user?.totp_enabled) throw conflict('Two-factor authentication is already on.');
  if (!user?.totp_secret_encrypted) {
    throw badRequest('No 2FA setup is in progress. Start setup again.');
  }

  const step = totpStepOf(decrypt(user.totp_secret_encrypted), code);
  if (step === null) throw badRequest('That code is not correct. Check your authenticator app and try again.');
  // The code that switched 2FA on cannot then be used again to sign in.
  if (!(await claimTotpStep(userId, step))) throw badRequest('That code has just been used. Wait for the next one.');

  const backupCodes = generateBackupCodes();
  const hashedCodes = await Promise.all(backupCodes.map((c) => hashPassword(c)));

  const { data: enabled, error: enableError } = await supabaseAdmin
    .from('users')
    .update({ totp_enabled: true, totp_backup_codes: hashedCodes })
    .eq('id', userId)
    .eq('totp_enabled', false)
    .select('id');
  if (enableError) throw enableError;
  if (!enabled || !enabled.length) throw conflict('Two-factor authentication is already on.');

  return { backup_codes: backupCodes };
}

// ── One use per code (audit C1-L2, migrations/122) ──────────────────────────
// The 30-second step a code belongs to, or null if it is not valid now (the
// window of 1 accepts the step either side, for a phone's clock drift).
const TOTP_STEP_SECONDS = 30;
function totpStepOf(secret, code, nowMs = Date.now()) {
  const token = String(code || '').trim();
  if (!/^\d{6}$/.test(token)) return null;
  const time = Math.floor(nowMs / 1000);
  const found = speakeasy.totp.verifyDelta({ secret, encoding: 'base32', token, window: 1, time, step: TOTP_STEP_SECONDS });
  if (!found) return null;
  return Math.floor(time / TOTP_STEP_SECONDS) + found.delta;
}

// Records `step` as the last accepted one, only if it is LATER than the last —
// one conditional update, so the same code sent twice at once succeeds once.
// Before migrations/122 the column is not there: the guard is off (logged once)
// and sign-in works as it always did.
let replayGuardMissingWarned = false;
const isMissingColumn = (err) => Boolean(err) && (err.code === 'PGRST204' || err.code === '42703');
async function claimTotpStep(userId, step) {
  const { data, error } = await supabaseAdmin
    .from('users')
    .update({ totp_last_step: step })
    .eq('id', userId)
    .or(`totp_last_step.is.null,totp_last_step.lt.${step}`)
    .select('id');
  if (error) {
    if (isMissingColumn(error)) {
      if (!replayGuardMissingWarned) {
        replayGuardMissingWarned = true;
        console.warn('[auth] migrations/122 is not applied: 2FA codes are not yet single-use');
      }
      return true;
    }
    throw error;
  }
  return Boolean(data && data.length);
}

// Shared by disableTotp and loginWithTotp below. Tries a real TOTP code
// first, then falls back to matching (and reporting the index of) a backup
// code — the two live in different columns but read as one "prove you
// still hold the second factor" check to every caller.
//
// Either way the code is USED here, once (audit C1-L2): an authenticator code
// claims its step (claimTotpStep), and a backup code is burned with a
// conditional update — the stored list must still be exactly the one read — so
// two sign-ins with the same backup code, or two different codes burned at
// once, cannot both go through or bring a burned code back. `reused` says a
// right code was refused only because it had already been used.
async function verifyTotpOrBackupCode(user, code) {
  const trimmed = String(code || '').trim();
  if (!trimmed) return { valid: false, usedBackupCode: null };

  if (user.totp_secret_encrypted) {
    const step = totpStepOf(decrypt(user.totp_secret_encrypted), trimmed);
    if (step !== null) {
      if (!(await claimTotpStep(user.id, step))) return { valid: false, usedBackupCode: null, reused: true };
      return { valid: true, usedBackupCode: null };
    }
  }

  // Backup codes are minted upper-case (generateBackupCodes); one typed in lower
  // case is the same code.
  const codes = Array.isArray(user.totp_backup_codes) ? user.totp_backup_codes : [];
  for (let i = 0; i < codes.length; i += 1) {
    // codes.length is 8 at most — a plain sequential loop, not worth the
    // ceremony of mapWithConcurrency for eight scrypt comparisons.
    if (await verifyPassword(trimmed.toUpperCase(), codes[i])) return burnBackupCode(user.id, codes, codes[i]);
  }
  return { valid: false, usedBackupCode: null };
}

// Takes one backup code (its stored hash) off the list, only if the list is
// still exactly what was read; if another burn got there first, read again and
// retry, so two DIFFERENT codes used at once are both burned, and the same code
// used twice is burned once (the second finds it gone: `reused`).
async function burnBackupCode(userId, codes, hash) {
  let current = codes;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const at = current.indexOf(hash);
    if (at === -1) return { valid: false, usedBackupCode: null, reused: true };
    const remaining = current.slice();
    remaining.splice(at, 1);
    const { data, error } = await supabaseAdmin
      .from('users')
      .update({ totp_backup_codes: remaining })
      .eq('id', userId)
      .eq('totp_backup_codes', JSON.stringify(current))
      .select('id');
    if (error) throw error;
    if (data && data.length) return { valid: true, usedBackupCode: at };
    const fresh = await supabaseAdmin.from('users').select('totp_backup_codes').eq('id', userId).maybeSingle();
    if (fresh.error) throw fresh.error;
    current = Array.isArray(fresh.data && fresh.data.totp_backup_codes) ? fresh.data.totp_backup_codes : [];
  }
  return { valid: false, usedBackupCode: null, reused: true };
}

// Requires the current password AND a valid code — disabling 2FA removes
// the account's second factor entirely, so it needs proof of both factors,
// the same reasoning PATCH /auth/me already requires current_password to
// change an email or password.
async function disableTotp(userId, { currentPassword, code }) {
  const { data: user, error } = await supabaseAdmin
    .from('users')
    .select('id, password_hash, totp_secret_encrypted, totp_backup_codes, totp_enabled, failed_login_count, locked_until')
    .eq('id', userId)
    .maybeSingle();
  if (error) throw error;
  if (!user) throw unauthorized('Account not found.');
  if (!user.totp_enabled) throw badRequest('Two-factor authentication is not on.');

  // Password and code are both counted like a sign-in (claimAttempt), so a
  // session cannot be used to guess either past the lockout.
  await assertCurrentPassword(user, currentPassword);
  const claim = await claimAttempt(user);
  if (!claim.allowed) throw unauthorized('Too many wrong attempts. This account is locked for a few minutes.');
  const result = await verifyTotpOrBackupCode(user, code);
  if (!result.valid) throw badRequest(result.reused ? 'That code has already been used. Wait for the next one.' : 'That code is not correct.');
  await refundAttempt(user, claim);

  const { error: disableError } = await supabaseAdmin
    .from('users')
    .update({ totp_enabled: false, totp_secret_encrypted: null, totp_backup_codes: [] })
    .eq('id', userId);
  if (disableError) throw disableError;
}

// The second step of login, after login() above has already answered
// requires_2fa: true. partialToken is what that response handed back;
// exchanging it here for a real session token is exactly what a normal
// login() call would have returned had 2FA not been in the way.
async function loginWithTotp({ partialToken, code }) {
  const claims = verify2faPendingToken(partialToken);

  const { data: user, error } = await supabaseAdmin
    .from('users')
    .select(`${PUBLIC_USER_COLUMNS}, totp_secret_encrypted, totp_backup_codes, totp_enabled, email_verified_at, failed_login_count, locked_until, accepted_terms_at`)
    .eq('id', claims.id)
    .maybeSingle();
  if (error) throw error;
  if (!user || !user.totp_enabled) throw unauthorized('2FA is not enabled on this account.');

  // AUDIT FIX (S2) — same account-level lockout as a wrong password in
  // login() above, reusing the very columns/helper claimAttempt
  // already maintains. Without this, the password lockout is pointless
  // against an attacker who has captured a partial_token some other way
  // (e.g. an XSS on the login page, or a shared/logged terminal): they get
  // unlimited guesses at a 6-digit TOTP code or an 8-entry backup-code list,
  // both far more guessable than credentialLimiter's per-IP budget alone
  // would suggest. The partial token already proves the password was
  // correct, so there is no enumeration concern in answering distinctly here
  // the way login()'s locked-account branch has to.
  //
  // Counted BEFORE the code is checked (claimAttempt), so parallel guesses
  // cannot get past the lockout either.
  const claim = await claimAttempt(user);
  if (!claim.allowed) {
    console.warn(`[auth] 2FA attempt against a locked account: ${user.id}`);
    throw unauthorized('This account is temporarily locked. Try again later.');
  }

  // A used backup code is burned, and an authenticator code's step claimed,
  // inside verifyTotpOrBackupCode — single-use by design.
  const result = await verifyTotpOrBackupCode(user, code);
  if (!result.valid) {
    throw unauthorized(result.reused ? 'That code has already been used. Wait for the next one.' : 'That code is not correct.');
  }

  const now = new Date().toISOString();
  if (claims.terms === true && !user.accepted_terms_at) await recordTermsAccepted(user.id, now);
  await clearAttempts(user.id, { last_login_at: now });

  return {
    token: issueToken(user),
    user: publicUser(user),
    email_verified: Boolean(user.email_verified_at),
    // AUDIT FIX (C4) — lets the route log a backup-code login as its own
    // consequential action (one of a finite, now one-fewer, single-use set)
    // rather than an ordinary 2FA sign-in.
    used_backup_code: result.usedBackupCode !== null,
  };
}

// ── Password reset ─────────────────────────────────────────────────────────
// The token is random, single-use and time-boxed; only its SHA-256 is stored,
// so a leaked database row cannot be replayed as a reset link.
const hashResetToken = (token) => crypto.createHash('sha256').update(token).digest('hex');

async function requestPasswordReset(email) {
  const user = await findUserByEmail(email);

  // Always report success. "No account with that email" turns this form into
  // a way to test whether someone banks with you.
  if (!user) return { sent: false, user: null, resetUrl: null };

  const token = crypto.randomBytes(32).toString('hex');
  const expiresAt = new Date(Date.now() + env.auth.resetTokenTtlMinutes * 60_000).toISOString();

  const { error } = await supabaseAdmin
    .from('users')
    .update({ reset_token_hash: hashResetToken(token), reset_token_expires_at: expiresAt })
    .eq('id', user.id);
  if (error) throw error;

  const base = env.appUrl || '';
  return {
    sent: true,
    user,
    token,
    expiresAt,
    resetUrl: `${base}/index.html#/reset?token=${token}`,
  };
}

async function resetPassword({ token, password }) {
  if (!token) throw badRequest('Reset token is required.');
  assertValidCredentials('placeholder@example.com', password); // password rules only

  const { data: user, error } = await supabaseAdmin
    .from('users')
    .select('id, email, full_name, company_name, avatar_url, reset_token_expires_at, token_version')
    .eq('reset_token_hash', hashResetToken(token))
    .maybeSingle();
  if (error) throw error;

  if (!user || !user.reset_token_expires_at || new Date(user.reset_token_expires_at) < new Date()) {
    throw badRequest('That reset link has expired or already been used. Request a new one.');
  }

  const { error: updateError } = await supabaseAdmin
    .from('users')
    .update({
      password_hash: await hashPassword(password),
      reset_token_hash: null,       // single use
      reset_token_expires_at: null,
    })
    .eq('id', user.id);
  if (updateError) throw updateError;

  // A reset is the flow somebody uses when they think their account is
  // compromised, so every session opened with the old password ends here. The
  // token returned below carries the new generation, so the person who just
  // reset it stays signed in and nobody else does.
  const version = await bumpTokenVersion(user.id);

  return {
    token: issueToken({ ...user, token_version: version ?? user.token_version }),
    user: publicUser(user),
  };
}

// ── Google sign-in ─────────────────────────────────────────────────────────
// The browser runs Google Identity Services and posts us the ID token it got
// back. We verify that token's RS256 signature against Google's published
// keys — the token is not trusted because it arrived, it is trusted because
// it verifies. Node can import a JWK directly, so this needs no library.

const GOOGLE_CERTS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
const GOOGLE_ISSUERS = ['accounts.google.com', 'https://accounts.google.com'];

let googleKeyCache = { keys: null, expiresAt: 0 };

async function googleKeys() {
  if (googleKeyCache.keys && googleKeyCache.expiresAt > Date.now()) return googleKeyCache.keys;

  const response = await fetch(GOOGLE_CERTS_URL);
  if (!response.ok) throw new Error('Could not fetch Google signing keys.');
  const body = await response.json();

  // Respect Google's cache header — rotating keys mid-cache is the one way
  // this breaks in production, and it is entirely avoidable.
  const cacheControl = response.headers.get('cache-control') || '';
  const maxAge = Number((/max-age=(\d+)/.exec(cacheControl) || [])[1] || 3600);

  googleKeyCache = { keys: body.keys || [], expiresAt: Date.now() + maxAge * 1000 };
  return googleKeyCache.keys;
}

async function verifyGoogleIdToken(idToken) {
  if (!env.auth.googleClientId) {
    throw Object.assign(new Error('Google sign-in is not configured on this server.'), { statusCode: 503 });
  }
  if (!idToken) throw badRequest('Google credential is required.');

  const header = jwt.decode(idToken, { complete: true })?.header;
  if (!header?.kid) throw unauthorized('Malformed Google credential.');

  const jwk = (await googleKeys()).find((key) => key.kid === header.kid);
  if (!jwk) throw unauthorized('Google credential was signed with an unknown key.');

  let claims;
  try {
    claims = jwt.verify(idToken, crypto.createPublicKey({ key: jwk, format: 'jwk' }), {
      algorithms: ['RS256'],
      audience: env.auth.googleClientId,
      issuer: GOOGLE_ISSUERS,
    });
  } catch {
    throw unauthorized('Google sign-in failed. Try again.');
  }

  // An unverified email means Google itself does not vouch for the address,
  // so it cannot be used to claim an existing account with that address.
  if (claims.email && claims.email_verified === false) {
    throw unauthorized('That Google account has an unverified email address.');
  }
  return claims;
}

// Audit C1-H4. Google sign-in used to issue a full session with no 2FA, no
// lockout and no Terms acceptance, and to attach Google to any password account
// with the same email. Now it is held to everything a password sign-in is:
//   * the account found by `sub` goes through the same attempt accounting
//     (claimAttempt: a locked account is refused) and, with 2FA on, gets only a
//     2FA-pending token, exactly as login() does — Google stands in for the
//     password, never for the second factor;
//   * an account is never linked by email. A Google identity that matches no
//     account by `sub` but whose address belongs to an existing account is
//     refused (409 GOOGLE_LINK_REQUIRED): the person signs in with their
//     password (and 2FA) first and links Google from their account (linkGoogle);
//   * an account is created only with the Terms accepted in the same request
//     (400 TERMS_REQUIRED otherwise), and an older Google account that never
//     accepted them is asked to before its session is issued.
const GOOGLE_LINK_REQUIRED = 'GOOGLE_LINK_REQUIRED';
const TERMS_REQUIRED = 'TERMS_REQUIRED';

const GOOGLE_SIGNIN_COLUMNS = `${PUBLIC_USER_COLUMNS}, google_sub, email_verified_at, failed_login_count, locked_until, totp_enabled, accepted_terms_at`;

function termsRequired() {
  return Object.assign(
    new Error('Accept the Terms & Conditions and Privacy Policy to continue with Google.'),
    { statusCode: 400, code: TERMS_REQUIRED },
  );
}

function googleLinkRequired() {
  return conflict(
    'An Archta account already uses this email address. Sign in with your password, then link Google under Your account.',
    GOOGLE_LINK_REQUIRED,
  );
}

// Records the Terms acceptance once — only on a row that has none, so the
// first acceptance date is never overwritten.
async function recordTermsAccepted(userId, at) {
  const { error } = await supabaseAdmin.from('users')
    .update({ accepted_terms_at: at })
    .eq('id', userId)
    .is('accepted_terms_at', null);
  if (error) throw error;
}

// `beforeCreate(email)` lets the route apply its own sign-up rules (an invited
// address must use its invitation link) before an account is created. It is
// never called for an account that already exists.
async function loginWithGoogle(idToken, { acceptedTerms, beforeCreate } = {}) {
  const claims = await verifyGoogleIdToken(idToken);
  const email = claims.email ? normalizeEmail(claims.email) : '';
  const now = new Date().toISOString();

  // Match on `sub` only: it is the one Google identifier that is stable and
  // never reassigned.
  const { data: bySub, error: subError } = await supabaseAdmin
    .from('users')
    .select(GOOGLE_SIGNIN_COLUMNS)
    .eq('google_sub', claims.sub)
    .maybeSingle();
  if (subError) throw subError;

  if (bySub) return finishGoogleSignIn(bySub, { acceptedTerms, now });

  // Never linked by email: owning a Google account with this address is not
  // proof of the password (or the second factor) on the Archta account.
  if (email && await findUserByEmail(email)) throw googleLinkRequired();

  if (!env.auth.allowRegistration) {
    throw Object.assign(new Error('Sign-up is closed. Ask your administrator for an invite.'), { statusCode: 403 });
  }
  if (!email) throw unauthorized('That Google account did not share an email address.');
  if (acceptedTerms !== true) throw termsRequired();
  // beforeCreate may answer { signupStatus, signupIp } (sign-up approval, migrations/134).
  const signup = (beforeCreate && await beforeCreate(email)) || {};

  const { data: created, error: insertError, signupStatus: storedStatus } = await insertNewUser({
    email,
    google_sub: claims.sub,
    full_name: claims.name || null,
    avatar_url: claims.picture || null,
    last_login_at: now,
    // Verified by definition: verifyGoogleIdToken already refused an
    // unverified Google address, so asking them to confirm it again by email
    // would be theatre.
    email_verified_at: now,
    accepted_terms_at: now,
    // No password_hash: this account signs in with Google until someone
    // sets one.
  }, { signupStatus: signup.signupStatus || 'pending', signupIp: signup.signupIp || null });
  // 23505: the same address (or the same Google identity) was registered
  // between the checks above and this insert. Never fall through to a link.
  if (insertError && insertError.code === '23505') throw googleLinkRequired();
  if (insertError) throw insertError;

  return { token: issueToken(created), user: publicUser(created), created: true, signup_status: storedStatus || 'approved' };
}

// The account is the one this Google identity was linked to. Same order as
// login(): the lock first, then (Terms), then the second factor.
async function finishGoogleSignIn(user, { acceptedTerms, now }) {
  const claim = await claimAttempt(user);
  if (!claim.allowed) {
    console.warn(`[auth] Google sign-in against a locked account: ${user.id}`);
    throw unauthorized('This account is temporarily locked. Try again in a few minutes.');
  }

  const needsTerms = !user.accepted_terms_at;
  if (needsTerms && acceptedTerms !== true) {
    await refundAttempt(user, claim);
    throw termsRequired();
  }

  if (user.totp_enabled) {
    // As in login(): the claim goes back, the count is not reset, so signing
    // in with Google again cannot be used to clear failed 2FA codes. The Terms
    // acceptance travels in the pending token and is recorded only once the
    // code is right.
    await refundAttempt(user, claim);
    return { requires_2fa: true, partial_token: issue2faPendingToken(user, { termsAccepted: needsTerms }) };
  }

  if (needsTerms) await recordTermsAccepted(user.id, now);
  await clearAttempts(user.id, { last_login_at: now });
  return { token: issueToken(user), user: publicUser(user), created: false };
}

// Linking Google to the signed-in account. Requires what signing in with the
// password requires: the current password and, with 2FA on, a current code
// (or a backup code) — both counted against the lockout — so a session alone,
// a borrowed laptop, cannot attach a second way in. The Google address must
// be the account's own; the identity must not already belong to another
// account (uniq_users_google_sub).
async function linkGoogle(userId, { idToken, currentPassword, code } = {}) {
  const claims = await verifyGoogleIdToken(idToken);
  const { data: user, error } = await supabaseAdmin
    .from('users')
    .select('id, email, password_hash, google_sub, totp_enabled, totp_secret_encrypted, totp_backup_codes, failed_login_count, locked_until')
    .eq('id', userId)
    .maybeSingle();
  if (error) throw error;
  if (!user) throw unauthorized('Account not found.');

  if (user.google_sub) {
    if (user.google_sub === claims.sub) return { linked: true, already_linked: true };
    throw conflict('A different Google account is already linked. Unlink it first.');
  }
  if (!user.password_hash) {
    throw conflict('Set a password for this account before linking Google.');
  }
  if (!claims.email || normalizeEmail(claims.email) !== user.email) {
    throw badRequest(`Choose the Google account for ${user.email}. Only the same address can be linked.`);
  }

  await assertCurrentPassword(user, currentPassword);
  if (user.totp_enabled) {
    if (!String(code || '').trim()) throw badRequest('Enter the code from your authenticator app.');
    const claim = await claimAttempt(user);
    if (!claim.allowed) throw unauthorized('Too many wrong attempts. This account is locked for a few minutes.');
    const result = await verifyTotpOrBackupCode(user, code);
    if (!result.valid) throw badRequest(result.reused ? 'That code has already been used. Wait for the next one.' : 'That code is not correct.');
    await refundAttempt(user, claim);
  }

  const { data: written, error: writeError } = await supabaseAdmin
    .from('users')
    .update({ google_sub: claims.sub })
    .eq('id', userId)
    .is('google_sub', null)
    .select('id');
  if (writeError && writeError.code === '23505') {
    throw conflict('That Google account is already linked to another Archta account.');
  }
  if (writeError) throw writeError;
  if (!written || !written.length) throw conflict('A Google account was just linked. Reload to see it.');
  return { linked: true, already_linked: false };
}

// Unlinking needs the current password, and an account must keep a way in: a
// Google-only account (no password) is refused.
async function unlinkGoogle(userId, { currentPassword } = {}) {
  const { data: user, error } = await supabaseAdmin
    .from('users')
    .select('id, email, password_hash, google_sub, failed_login_count, locked_until')
    .eq('id', userId)
    .maybeSingle();
  if (error) throw error;
  if (!user) throw unauthorized('Account not found.');
  if (!user.google_sub) return { unlinked: false };
  if (!user.password_hash) {
    throw conflict('Set a password first. Without Google or a password there would be no way to sign in.');
  }
  await assertCurrentPassword(user, currentPassword);
  const { error: writeError } = await supabaseAdmin
    .from('users')
    .update({ google_sub: null })
    .eq('id', userId);
  if (writeError) throw writeError;
  return { unlinked: true };
}

module.exports = {
  register,
  login,
  loginWithGoogle,
  linkGoogle,
  unlinkGoogle,
  GOOGLE_LINK_REQUIRED,
  TERMS_REQUIRED,
  requestPasswordReset,
  resetPassword,
  hashPassword,
  verifyPassword,
  issueToken,
  IMPERSONATION_MARK,
  IMPERSONATION_TTL_SECONDS,
  bumpTokenVersion,
  publicUser,
  findUserByEmail,
  findUserById,
  normalizeEmail,
  assertValidEmail,
  verifyGoogleIdToken,
  MIN_PASSWORD_LENGTH,
  // SECTION 2
  setupTotp,
  verifyTotpSetup,
  disableTotp,
  loginWithTotp,
  activeOrgIdsFor,
  // Exposed for the unit tests (audit C1-M1, C1-L2).
  totpStepOf,
  MAX_FAILED_LOGIN_ATTEMPTS,
};
