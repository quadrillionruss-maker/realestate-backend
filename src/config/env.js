// env.js — one place that reads process.env.
//
// Values are exported on require so any module can read config, but the hard
// "refuse to boot" check is a separate call: server.js runs it at startup,
// while tests and one-off scripts can require modules without tripping it.

// Which file is the configuration? When DOTENV_CONFIG_PATH names one (a staging run:
// `node -r dotenv/config` with DOTENV_CONFIG_PATH=.env.staging), THAT file and nothing else.
// This used to be a bare dotenv.config(), which always reads ./.env as well, so a staging
// process still took every key its own file lacked from the production .env beside it.
// With no DOTENV_CONFIG_PATH it is ./.env, exactly as before. Values already in the
// environment always win, in both cases.
const loadedEnvFile = require('dotenv').config(process.env.DOTENV_CONFIG_PATH ? { path: process.env.DOTENV_CONFIG_PATH } : undefined);

const { flagOn } = require('./jobGuard');

// A process on the STAGING database must not carry production's keys, pings or alert address
// (stagingGuard.js says why and exactly what is removed). Done here, before the config object is
// built, so nothing below ever sees them. Names only are printed, never a value. On any other
// database this does nothing.
const stagingIsolation = require('./stagingGuard').isolateStaging(process.env, loadedEnvFile.parsed || {});
for (const line of stagingIsolation.warnings) console.warn(`[env] ${line}`);

const REQUIRED = ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'JWT_SECRET'];

// The exact literal shown in .env.example — someone who copies the file and
// forgets to replace this one line would otherwise boot a production server
// signing every session and every buyer-portal link with a secret published
// in this repo's own history.
const PLACEHOLDER_JWT_SECRET = 'your-jwt-secret-minimum-32-characters';
const MIN_JWT_SECRET_LENGTH = 32;

// A positive integer from the environment, or the fallback for anything else
// (unset, empty, zero, negative, not a number).
function posInt(raw, fallback) {
  const n = parseInt(raw, 10);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

const env = {
  port: parseInt(process.env.PORT || '4000', 10),
  // How many proxies stand in front of the API (Render's own: 1). req.ip — every
  // rate limit, the audit log's IP, sessions, signature evidence — is read that
  // many hops back from the right of X-Forwarded-For. Too few: every visitor
  // shares a proxy's address; too many: the visitor picks their own. See
  // middleware/proxyCheck.js and GET /api/admin/proxy-check (audit C1-M15).
  trustProxyHops: posInt(process.env.TRUST_PROXY_HOPS, 1),
  nodeEnv: process.env.NODE_ENV || 'development',
  isDev: process.env.NODE_ENV !== 'production',
  // Audit C1-L11: a 5xx answer carries the error's message and stack ONLY when this is
  // exactly "true" — never because NODE_ENV is unset or misspelt. For a local debugging
  // session; never on a server anyone else can reach.
  debugErrors: process.env.RE_DEBUG_ERRORS === 'true',

  // The migration guard (services/schemaGuard.js, middleware/migrationGate.js): is the database as new
  // as the code? It always REPORTS (boot log, /health, Admin → Health, a 503 naming the migration when
  // a request hits a missing object). It REFUSES traffic — /health 503, every /api request 503 — where
  // `enforce` is on: always in production, and wherever RE_ENFORCE_MIGRATION_GATE is on (every staging
  // test server gets it from stagingChildEnv). `skip` (RE_SKIP_MIGRATION_GATE) is the emergency
  // override: report, never refuse. Both fail safe through jobGuard.flagOn.
  schemaGuard: {
    enforce: process.env.NODE_ENV === 'production' || flagOn(process.env.RE_ENFORCE_MIGRATION_GATE),
    skip: flagOn(process.env.RE_SKIP_MIGRATION_GATE),
  },

  supabase: {
    url: process.env.SUPABASE_URL,
    serviceRoleKey: process.env.SUPABASE_SERVICE_ROLE_KEY,
    // A stalled query used to hang the request until Node's own TCP timeout
    // (minutes, if it ever gave up at all) — an operator's "Record payment"
    // click would just spin. This bounds it to something a person will
    // actually wait through before assuming it failed.
    timeoutMs: parseInt(process.env.SUPABASE_TIMEOUT_MS || '20000', 10),
  },

  // Tokens are HS256. This service now both issues (POST /api/auth/login) and
  // verifies them, so a session minted elsewhere with the same secret is still
  // accepted — the middleware did not change, only where tokens come from.
  jwt: {
    secret: process.env.JWT_SECRET,
    // Long enough that a working day never ends in a surprise logout.
    expiresIn: process.env.JWT_EXPIRES_IN || '30d',
  },

  auth: {
    // Set false once your team is onboarded to stop the open sign-up form.
    allowRegistration: process.env.ALLOW_REGISTRATION !== 'false',
    // Sent to Google Identity Services in the browser and used as the audience
    // when verifying the ID token here. Absent → the button is not rendered.
    googleClientId: process.env.GOOGLE_CLIENT_ID || '',
    resetTokenTtlMinutes: parseInt(process.env.RESET_TOKEN_TTL_MINUTES || '60', 10),
  },

  // Where the browser app lives. Used to build password-reset and buyer-portal
  // links, which are useless if they point at the API instead of the UI.
  appUrl: (process.env.APP_URL || '').replace(/\/+$/, ''),

  portal: {
    // A buyer signs in twice a year; a 60-day link is the difference between
    // "click here" and a support call.
    //
    // Hard-capped at 90 days, and the cap is the point: revoking a link is a
    // manual act, and the links that most need revoking — a dispute, a deal
    // that fell through — are exactly the ones nobody remembers to revoke. A
    // ceiling means every link eventually stops working on its own. Floored at
    // 1 so a typo cannot mint a link that is already expired.
    tokenTtlDays: Math.min(90, Math.max(1,
      parseInt(process.env.PORTAL_TOKEN_TTL_DAYS || '60', 10) || 60)),
  },

  // NDPR / NDPA erasure. PLACEHOLDER, PENDING LEGAL ADVICE: how many whole
  // years after a buyer's most recent financial record their identity fields
  // (name, phone, email) are kept before the daily job anonymises them. Not a
  // legal determination — it exists so the mechanism can run and be tested.
  // Whole years, 0–50; anything else falls back to 6. See ndprPolicy.js.
  erasure: {
    retentionYears: (() => {
      const n = parseInt(process.env.ERASURE_RETENTION_YEARS || '6', 10);
      return Number.isInteger(n) && n >= 0 && n <= 50 ? n : 6;
    })(),
    // PLACEHOLDER, PENDING LEGAL ADVICE: whole months of no activity after which a
    // prospect (someone who asked and never reserved) is put in front of the owner as
    // an erasure request. 0 switches the review off; anything unusable falls back to
    // the default. It never deletes anything itself. See config/salesFunnel.js.
    prospectRetentionMonths: (() => {
      const raw = process.env.PROSPECT_RETENTION_MONTHS;
      if (raw === undefined || raw === '') return 24;
      const n = parseInt(raw, 10);
      return Number.isInteger(n) && n >= 0 && n <= 240 ? n : 24;
    })(),
  },

  // Plans (config/plans.js). How many workspaces may hold the founding-customer price
  // lock; 0–1000, anything else falls back to the default in plans.js. Read per use so a
  // test (or a restart-free change of env in a script) sees the current value.
  plans: {
    foundingLockCap: (() => {
      const fallback = require('./plans').DEFAULT_FOUNDING_LOCK_CAP;
      const raw = process.env.FOUNDING_LOCK_CAP;
      if (raw === undefined || raw === '') return fallback;
      const n = parseInt(raw, 10);
      return Number.isInteger(n) && n >= 0 && n <= 1000 ? n : fallback;
    })(),
  },

  // Transactional email. Absent → notifications are recorded as 'skipped'
  // rather than failing the request that triggered them.
  resend: {
    apiKey: process.env.RESEND_API_KEY || '',
    from: process.env.RESEND_FROM || '',
  },

  // Termii (SMS) has NO platform account (#19, audit C2-H2): a workspace sends SMS only with
  // its own key and sender ID (Settings → Notifications → SMS). TERMII_API_KEY and
  // TERMII_SENDER_ID are no longer read; setting them changes nothing.

  // Bulk campaigns: the most buyers one campaign may reach (#19). A larger audience is
  // refused before anything is sent; split it by project or by payment stress.
  campaigns: {
    maxRecipients: posInt(process.env.CAMPAIGN_MAX_RECIPIENTS, 1000),
  },

  // WhatsApp Business (Meta Cloud API) — what is configured for the WHOLE
  // DEPLOYMENT is only the inbound webhook's handshake and its signature check
  // (the Meta App every developer's number is registered under). There are NO
  // sending credentials here, by decision: every workspace connects its own
  // WhatsApp Business number (Settings → WhatsApp, re_org_settings' whatsapp_*
  // columns) and a workspace that has not sends nothing over WhatsApp. The
  // WHATSAPP_TOKEN, WHATSAPP_PHONE_NUMBER_ID and WHATSAPP_BUSINESS_ACCOUNT_ID
  // variables were removed with the platform fallback — see
  // notificationService.resolveWhatsAppCredentials.
  whatsapp: {
    // SECTION 9 — the shared secret Meta's webhook verification handshake
    // (GET /api/webhooks/whatsapp?hub.verify_token=...) is checked against.
    // One value for the whole deployment, not per workspace, because a
    // Meta webhook subscription is configured once at the App level —
    // WHICH workspace an inbound message belongs to is resolved from the
    // message's own phone_number_id against re_org_settings, not from this.
    verifyToken: process.env.WHATSAPP_VERIFY_TOKEN || '',
    // AUDIT FIX (Security #1) — signs the platform's own App, the same way
    // env.paystack.secretKey signs the platform's own Paystack account;
    // migrations/063's whatsapp_app_secret_encrypted is the per-workspace
    // equivalent, resolved by notificationService.allConfiguredWhatsAppAppSecrets.
    appSecret: process.env.WHATSAPP_APP_SECRET || '',
  },

  cors: {
    allowedOrigins: (process.env.ALLOWED_ORIGINS || '')
      .split(',')
      .map((origin) => origin.trim())
      .filter(Boolean),
  },

  paystack: {
    secretKey: process.env.PAYSTACK_SECRET_KEY || '',
  },

  // Encrypts an org's OWN Paystack/Resend credentials at rest
  // (src/utils/credentials.js) — a separate concern from the platform's own
  // keys above, which are never stored in the database at all. Optional: a
  // workspace that never enters its own third-party keys never needs this
  // set, and the routes that would use it fail with a clear 503 rather than
  // storing anything unencrypted if it's missing.
  credentials: {
    encryptionKey: process.env.CREDENTIALS_ENCRYPTION_KEY || '',
  },

  // Feature switches for the work that costs money or writes to the world.
  features: {
    // Auto-render a receipt PDF when a payment is recorded. Puppeteer is heavy
    // and absent from some runtimes, so this can be turned off without
    // touching the payment path itself.
    autoReceipts: process.env.RE_AUTO_RECEIPTS !== 'false',
  },

  openai: {
    apiKey: process.env.OPENAI_API_KEY || '',
    briefModel: process.env.OPENAI_BRIEF_MODEL || 'gpt-5.6-luna',
  },

  storage: {
    documentsBucket: process.env.RE_DOCUMENTS_BUCKET || 're-documents',
    mediaBucket: process.env.RE_MEDIA_BUCKET || 're-media',
    // Its own bucket rather than reusing documentsBucket (SECTION 25) — that
    // bucket's allowedMimeTypes is a fixed list set at CREATE time on
    // Supabase's side; a bucket already provisioned in production before
    // this feature existed would keep rejecting a ZIP's content-type
    // forever, no matter what this file says. A backup is also a full
    // workspace export, not one document — worth its own bucket on that
    // basis alone.
    backupsBucket: process.env.RE_BACKUPS_BUCKET || 're-backups',
    // Provisioned directly in Supabase, not created by this app — unlike the
    // two buckets above, a missing public-assets bucket is a deploy-config
    // problem to surface, not one to silently paper over by creating it.
    publicAssetsBucket: process.env.RE_PUBLIC_ASSETS_BUCKET || 'public-assets',
  },

  cron: {
    // An off-switch fails safe (jobGuard.flagOn): 'true', '1', 'yes' and 'on' in any case.
    // It used to be exactly 'true', so `RE_DISABLE_CRON=True` left every job running.
    // Whether jobs START is decided by jobs/daily.js start() through jobGuard, which re-reads
    // the variable at that moment; this value is for the code that only wants to describe it.
    disabled: flagOn(process.env.RE_DISABLE_CRON),
    schedule: process.env.RE_BRIEF_CRON || '0 7 * * *',
    // The post-cutoff marking-only sweep — see overdueService for why the day
    // needs both a 07:00 and an 18:05 run.
    eveningSchedule: process.env.RE_EVENING_SWEEP_CRON || '5 18 * * *',
    // SECTION 16 — how often scheduledMessageService.checkScheduledMessages
    // runs. Hourly, not daily: a message scheduled for 2pm should not sit
    // unsent until the next morning's brief run.
    scheduledMessagesSchedule: process.env.RE_SCHEDULED_MESSAGES_CRON || '0 * * * *',
    // Sales Velocity snapshots and recommendations, after the 07:00 job has settled the day.
    salesVelocitySchedule: process.env.RE_SALES_VELOCITY_CRON || '30 7 * * *',
    // Platform alerts (migrations/135, services/platformAlerts.js): the check cycle, and the
    // daily digest to ADMIN_NOTIFY_EMAIL.
    alertsSchedule: process.env.RE_ALERTS_CRON || '*/5 * * * *',
    alertsDigestSchedule: process.env.RE_ALERTS_DIGEST_CRON || '30 8 * * *',
  },

  // Platform alerts (migrations/135). The size limits are the Supabase plan's: the defaults
  // are the Free plan's (500 MB database, 1 GB Storage), so an unset value alerts early rather
  // than never — set both on a paid plan. HEALTHCHECK_PING_URL is a dead-man's switch (for
  // example a healthchecks.io check), fetched after each successful job run and alert cycle;
  // it is a secret and is never logged or shown.
  alerts: {
    emailsPerHour: Math.min(100, posInt(process.env.ALERT_EMAILS_PER_HOUR, 6)),
    dbLimitMb: posInt(process.env.PLATFORM_DB_LIMIT_MB, 500),
    storageLimitMb: posInt(process.env.PLATFORM_STORAGE_LIMIT_MB, 1024),
    pingUrl: String(process.env.HEALTHCHECK_PING_URL || '').trim(),
  },

  // 'core' | 'full' | '' — pdfAdapter picks by platform when this is unset;
  // set explicitly to force one engine for local diagnosis.
  pdf: {
    engine: (process.env.PDF_ENGINE || '').toLowerCase(),
    // Shared-browser pool (pdfAdapter.js). PDF_POOL=false is the kill switch:
    // every render goes back to launching its own Chromium, as it did before.
    pooled: process.env.PDF_POOL !== 'false',
    // Pages rendering at once against the shared browser. 2, not 3: on Render's
    // 512 MB starter plan Node idles at ~150 MB and each page adds ~100–150 MB on
    // top of Chromium itself, so 3 at once left no headroom (audit C2-M7).
    maxConcurrent: posInt(process.env.PDF_MAX_CONCURRENT, 2),
    // Pages ONE workspace may render at once on the shared browser (never more than
    // maxConcurrent). With the default 2 and 1, one workspace — a bulk run, or a
    // template that loads slowly — can never hold every slot, so every other
    // workspace's receipts keep rendering (audit C1-M10).
    maxPerWorkspace: posInt(process.env.PDF_MAX_PER_WORKSPACE, 1),
    // How long a page may wait for its images (logo, signature) before it is printed
    // with whatever has loaded. Shorter than renderTimeoutMs on purpose: a logo host
    // that never answers costs a missing logo, not a failed receipt.
    contentTimeoutMs: posInt(process.env.PDF_CONTENT_TIMEOUT_MS, 15_000),
    // How long a render may WAIT for a free slot before it fails.
    queueTimeoutMs: posInt(process.env.PDF_QUEUE_TIMEOUT_MS, 60_000),
    // How long one render may HOLD a slot before it is abandoned.
    renderTimeoutMs: posInt(process.env.PDF_RENDER_TIMEOUT_MS, 45_000),
    // Close the shared browser after this long with nothing to render.
    idleMs: posInt(process.env.PDF_IDLE_MS, 60_000),
    // Replace the shared browser after this many renders (bounds Chromium's
    // memory growth). The old one finishes what it has in flight first.
    maxRendersPerBrowser: posInt(process.env.PDF_MAX_RENDERS_PER_BROWSER, 200),
  },

  overdue: {
    // Close of business, Lagos. 0-23, falls back to 18 on anything invalid.
    cutoffHour: (() => {
      const raw = parseInt(process.env.RE_DUE_CUTOFF_HOUR || '18', 10);
      return Number.isInteger(raw) && raw >= 0 && raw <= 23 ? raw : 18;
    })(),
  },

  // Whether this process serves frontend/ itself. Set false when the
  // frontend is deployed separately (Vercel) and this process is API-only.
  serveFrontend: process.env.SERVE_FRONTEND !== 'false',

  // SECTION 1 — Web Push. Absent → push notifications are recorded
  // 'skipped', same degrade shape as every other optional provider above.
  // Generate a pair once with `npx web-push generate-vapid-keys` — the
  // private key never leaves the server, the public one is handed to the
  // browser's own PushManager.subscribe() call.
  vapid: {
    publicKey: process.env.VAPID_PUBLIC_KEY || '',
    privateKey: process.env.VAPID_PRIVATE_KEY || '',
    // web-push requires a contact URI (mailto: or https:) so a push service
    // that needs to reach the sender about abuse has somewhere to go.
    subject: process.env.VAPID_SUBJECT || 'mailto:support@archta.example',
  },

  // Platform-operator access — every re_* table across every workspace, at
  // once, with no org filter. Not a user role: there is no user row and no
  // JWT here, just one shared secret compared with a timing-safe check
  // (src/routes/admin.js). Absent → every /api/admin/* route 503s rather
  // than either booting wide open or refusing to start at all; this is
  // optional infrastructure, not a required credential like JWT_SECRET.
  adminSecret: process.env.ADMIN_SECRET || '',

  // Sign-up approval (migrations/134): where a new sign-up's notice goes, on the platform
  // Resend key. Optional — without it nothing is emailed and the admin dashboard's
  // Sign-ups badge is the only signal (the dashboard says so).
  adminNotifyEmail: String(process.env.ADMIN_NOTIFY_EMAIL || '').trim(),

  // How many accounts one network may create in an hour (accounts made from an invitation
  // or access link do not count). Default 5, at most 1000. Only test servers raise it: an
  // e2e run registers a dozen accounts from one address.
  signupLimitPerIpPerHour: Math.min(1000, posInt(process.env.SIGNUP_LIMIT_PER_IP_PER_HOUR, 5)),
};

// What the staging check did, for Admin → Health and the tests: never a value, only names.
env.stagingIsolation = {
  staging: stagingIsolation.staging,
  removed: stagingIsolation.removed,
  replaced: stagingIsolation.replaced,
  pings_and_alert_emails_disabled: stagingIsolation.disabled,
};

// TASK 3 AUDIT FIX (Important #10) — present-but-weak used to be silently
// usable (only a console.warn, no enforcement anywhere). Deliberately NOT a
// boot-blocking failure the way a weak JWT_SECRET is: JWT_SECRET is
// required — the whole product (every session, every buyer-portal link)
// depends on it, so refusing to boot is proportionate. ADMIN_SECRET is
// optional infrastructure the core product never touches; taking down
// staff and buyer traffic over a weak value entered for a feature nobody
// may even be using tonight would be a wildly disproportionate blast
// radius. Instead, routes/admin.js treats a weak secret exactly like an
// absent one (503, the feature simply isn't usable) — a weak value can
// exist in the environment but can never actually gate real access.
env.adminSecretIsWeak = Boolean(env.adminSecret) && env.adminSecret.length < MIN_JWT_SECRET_LENGTH;

// Called by server.js before anything binds a port. Failing loudly at boot
// beats a 500 on the first request that happens to need a missing key.
env.assertRequired = () => {
  const missing = REQUIRED.filter((key) => !process.env[key]);
  if (missing.length) {
    console.error('Missing required environment variables:');
    missing.forEach((key) => console.error(`  - ${key}`));
    console.error('\nCopy .env.example to .env and fill in your values.');
    process.exit(1);
  }

  // Present is not the same as strong. JWT_SECRET signs every staff session
  // AND every buyer-portal link (portalService) — a short or default secret
  // is brute-forceable or simply publicly known, either of which lets anyone
  // forge a token for any user or any buyer's portal link.
  const jwtSecret = process.env.JWT_SECRET || '';
  const jwtProblems = [];
  if (jwtSecret === PLACEHOLDER_JWT_SECRET) {
    jwtProblems.push('JWT_SECRET is still the literal placeholder value from .env.example — generate a real one.');
  }
  if (jwtSecret.length < MIN_JWT_SECRET_LENGTH) {
    jwtProblems.push(`JWT_SECRET must be at least ${MIN_JWT_SECRET_LENGTH} characters (got ${jwtSecret.length}).`);
  }
  if (jwtProblems.length) {
    console.error('JWT_SECRET is not strong enough to boot with:');
    jwtProblems.forEach((problem) => console.error(`  - ${problem}`));
    console.error('\nGenerate one: node -e "console.log(require(\'crypto\').randomBytes(64).toString(\'hex\'))"');
    process.exit(1);
  }

  // ADMIN_SECRET is optional infrastructure (env.adminSecret's own comment
  // above), so this logs loudly rather than blocking boot the way a weak
  // JWT_SECRET does — see env.adminSecretIsWeak's own comment for why that
  // split is deliberate. routes/admin.js is what actually enforces this:
  // env.adminSecretIsWeak makes the admin feature 503 exactly as if the
  // secret were never set at all, so a weak value can sit in the
  // environment without ever being able to gate real access.
  if (env.adminSecretIsWeak) {
    console.error(`ADMIN_SECRET is only ${env.adminSecret.length} characters — too short to use. `
      + `It gates unrestricted cross-workspace read/write/delete access and needs to be at least as strong as `
      + `JWT_SECRET (${MIN_JWT_SECRET_LENGTH}+ characters, generated, never reused from another value in this file). `
      + 'The /api/admin/* routes and the /admin dashboard will 503 until this is fixed.');
  }
};

module.exports = env;
