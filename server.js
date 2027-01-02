// server.js — entry point for the Real Estate Sales Operations API.
//
// A standalone service: it owns its auth, its error handling and its
// scheduled work, and imports nothing from any other codebase. Start it with
// `npm start` (or `node server.js`); it listens on process.env.PORT, which is
// what Render, Railway and Fly all inject.

const env = require('./src/config/env');

// Refuse to boot without SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY and
// JWT_SECRET, before anything binds a port.
env.assertRequired();

// A process that loaded the PRODUCTION database configuration and is not on a recognised
// production host does not start: `npm start` on a developer machine with the local .env used to
// serve real customers' data from a laptop (and schedule their jobs). Only the deployed server,
// or RE_ALLOW_LOCAL_PRODUCTION=true named on purpose, gets past this line. See config/launchGuard.js.
{
  const launchGuard = require('./src/config/launchGuard');
  const launchArgs = { supabaseUrl: env.supabase.url, vars: process.env };
  const refusal = launchGuard.launchRefusal(launchArgs);
  if (refusal) {
    console.error(`\n[server] ${refusal.message}\n`);
    process.exit(1);
  }
  const overridden = launchGuard.localProductionWarning(launchArgs);
  if (overridden) console.warn(`\n[server] WARNING: ${overridden}\n`);
}

// What the process does with an error nobody caught (audit C1-M11): an unhandled
// rejection is logged, counted and filed in the admin error feed, and the process
// keeps serving; an uncaught exception is reported, then exits (code 1) for the
// platform to restart a clean process. See src/utils/processGuards.js.
require('./src/utils/processGuards').install();

const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');

const { authenticate } = require('./src/middleware/auth');
const { errorHandler, notFound } = require('./src/middleware/errorHandler');
const { supabaseAdmin } = require('./src/middleware/orgContext');
const reRoutes = require('./src/routes');
const authRoutes = require('./src/routes/auth');
const portalRoutes = require('./src/routes/portal');
const signRoutes = require('./src/routes/sign');
const webhookRoutes = require('./src/routes/webhooks');
const adminRoutes = require('./src/routes/admin');
const { shutdownPdfPool } = require('./src/services/pdfAdapter');
const { proxyHopCheck } = require('./src/middleware/proxyCheck');
const { responseCompression } = require('./src/middleware/responseCompression');

const app = express();

// Render (like most PaaS) terminates TLS at a proxy. Without this the rate
// limiter sees the proxy's IP for every request and throttles all users as one.
// The number of hops is TRUST_PROXY_HOPS (default 1, Render's own proxy); a
// request that arrives through more is logged once (middleware/proxyCheck.js).
app.set('trust proxy', env.trustProxyHops);
app.use(proxyHopCheck(env.trustProxyHops));

// Batch I: every response's status class, counted per minute for the last 15 minutes, for
// the server_errors alert (utils/requestStats.js). In memory, per instance; nothing else kept.
app.use(require('./src/utils/requestStats').countResponses);

// helmet's default Content-Security-Policy is `script-src 'self'`, which is
// right for a bare API and wrong the moment this process also serves the
// browser app: it blocks Google Identity Services and the webfonts outright.
// The policy below is the smallest one under which the app actually works —
// still no inline scripts (which is why the API base lives in config.js rather
// than a <script> block in the page), and no wildcard anywhere.
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", 'https://accounts.google.com'],
      // 'unsafe-inline' for styles only: the app sets width on progress bars
      // and unit-mix segments from data, which is a style attribute.
      // Fonts and the admin page's icons are served from our own origin
      // (frontend/fonts, frontend/icons — audit C3-L8), so no font or style
      // host is listed: a page makes no request to a third party for them.
      styleSrc: ["'self'", "'unsafe-inline'"],
      fontSrc: ["'self'"],
      // https: for images because a developer's logo is a URL they own.
      imgSrc: ["'self'", 'data:', 'https:'],
      // NOTE: this is what the served app itself may call out to, not who may
      // call in — env.cors.allowedOrigins (below, in the CORS section) answers
      // the opposite question and does not belong here.
      // The Supabase project's own origin: R.openRemoteFile() fetches a
      // signed Storage URL as a blob (so the token never sits in a tab's
      // address), and without this every document, receipt and escrow
      // download was refused by this very policy. Exactly this project's
      // origin, from config — never a *.supabase.co wildcard.
      connectSrc: ["'self'", 'https://accounts.google.com', new URL(env.supabase.url).origin],
      // 'self' for the template preview frame (frontend/preview-frame.html).
      frameSrc: ["'self'", 'https://accounts.google.com'],
      objectSrc: ["'none'"],
      baseUri: ["'self'"],
      formAction: ["'self'"],
    },
  },
  // Signed Supabase Storage URLs are opened in a new tab; the default
  // same-origin policy on this header blocks that in some browsers.
  crossOriginOpenerPolicy: { policy: 'same-origin-allow-popups' },
}));

// ── CORS ───────────────────────────────────────────────────────────────────
// Never `origin: true` in production — that accepts credentialed requests from
// any site on the internet.
//
// Three sources, unioned:
//   PRODUCTION_ORIGINS  the deployed frontend, baked in
//   ALLOWED_ORIGINS     anything else, per environment
//   DEV_ORIGINS         localhost, and only when NODE_ENV != production
const DEV_ORIGINS = [
  'http://localhost:3000',
  'http://localhost:4000',
  'http://localhost:5173',
  'http://localhost:5500',
  'http://127.0.0.1:5500',
];

// The canonical deployed frontend. In the file rather than only in
// ALLOWED_ORIGINS so that a fresh deploy, or a service recreated from
// render.yaml, serves a working app before anyone remembers to set the
// variable — a forgotten env var here presents as every request failing CORS,
// which reads like a broken API rather than a missing setting.
//
// Exact origins only, never a wildcard or a regex over *.vercel.app: Vercel
// preview URLs are attacker-registerable in the general case, and `credentials:
// true` below means an allowed origin can make authenticated requests.
//
// THREE PLACES KNOW A DEPLOYMENT HOST, INDEPENDENTLY, BECAUSE THEY ARE THREE
// SEPARATE DEPLOY TARGETS WITH NO SHARED BUILD STEP — moving the frontend or
// the API to a new domain means updating all three by hand, or requests
// start failing CORS/CSP with nothing in the Network tab explaining why:
//   1. PRODUCTION_ORIGINS here — which frontend origin this API accepts
//   2. frontend/config.js's PRODUCTION_API — which API host the browser calls
//   3. frontend/vercel.json's Content-Security-Policy connect-src — which
//      hosts the browser is even allowed to call (JSON has no comment syntax,
//      which is why this note lives here instead of there)
const PRODUCTION_ORIGINS = [
  'https://realestate-frontend-pi.vercel.app',
];

const allowedOrigins = new Set([
  ...PRODUCTION_ORIGINS,
  ...env.cors.allowedOrigins,
  ...(env.isDev ? DEV_ORIGINS : []),
]);

const corsOptions = {
  origin(origin, callback) {
    // No Origin header: server-to-server, curl, health checks.
    if (!origin) return callback(null, true);
    if (allowedOrigins.has(origin)) return callback(null, true);
    // The origin is recorded server-side only (originGuard, mounted below). The error
    // message returned to the caller must stay a constant string — errorHandler returns a sub-500
    // message verbatim, and this endpoint is unauthenticated, so interpolating
    // the raw Origin header here would make it a reflector for arbitrary
    // attacker-supplied text.
    callback(Object.assign(new Error('Origin not allowed.'), { statusCode: 403, refusedOrigin: origin }));
  },
  // PATCH is not optional here — every status transition in this API
  // (/reservations/:id/status, /tasks/:id/status, /documents/:id/status) uses
  // it, and the browser preflight fails without it.
  methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'],
  // X-Workspace-Id names WHICH of a person's workspaces this request is in.
  // It is not optional for anyone who belongs to more than one: the browser
  // sends it on every call, and a preflight that rejects it would leave a
  // multi-workspace user permanently in whichever one the server picked.
  //
  // X-Idempotency-Key is sent on "Record payment" (screens.js) and on every
  // write the offline queue replays (offline-queue.js). It was missing from this
  // list for as long as the frontend has sent it, which fails ONLY cross-origin
  // (the deployed frontend on Vercel, the API on Render) — same-origin dev and
  // staging never send a preflight. A browser refuses the whole request, so the
  // server never saw it. The list is derived from the frontend source in
  // logic.test.js ("CORS ↔ frontend"): add a header there and this must follow.
  //
  // X-Expect-Workspace rides on an offline-queue replay: the request is refused
  // (409) rather than resolved to another workspace (middleware/orgContext.js).
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Workspace-Id', 'X-Idempotency-Key', 'X-Expect-Workspace'],
  // Response headers a cross-origin page may read. Only the safelisted ones are
  // visible otherwise. The frontend reads none of these today (it takes the wait
  // from the JSON body and names downloads itself); they are exposed so the first
  // code that does read one does not get a silent null.
  exposedHeaders: ['Retry-After', 'Content-Disposition'],
  credentials: true,
};

app.use(cors(corsOptions));
app.options('*', cors(corsOptions));

// A refusal is told to the platform operator (admin error feed; a platform alert for the buyer
// portal, signing and sign-in). See services/originGuard.js. The 403 itself is unchanged.
const originGuard = require('./src/services/originGuard');
originGuard.configure({
  allowedOrigins,
  appUrl: env.appUrl,
  mounts: [
    ['/api/webhooks', webhookRoutes], ['/api/auth', authRoutes], ['/api/portal', portalRoutes],
    ['/api/sign', signRoutes], ['/api/admin', adminRoutes], ['/api/re', reRoutes],
  ],
});
app.use(originGuard.recordRefusals);

// ── Rate limiting ──────────────────────────────────────────────────────────
app.use(rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 600,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, error: 'Too many requests. Please slow down.' },
}));

// ── Response compression (audit C3-M4) ────────────────────────────────────
// Responses only; request bodies (the webhook's raw bytes included) are never
// touched. What is left uncompressed, and why: src/middleware/responseCompression.js.
app.use(responseCompression());

// ── Migration gate ─────────────────────────────────────────────────────────
// A database that is behind the code answers every /api request (the webhook included: Paystack
// retries a 503) with "Database update pending (migration N)" instead of a run of 400s and 500s, but
// only where it is enforced — production, or RE_ENFORCE_MIGRATION_GATE. /health, /api/admin and the
// static app are never gated. See middleware/migrationGate.js and services/schemaGuard.js.
// Requests being answered right now, for GET /api/admin/background (see utils/inflight.js).
app.use(require('./src/utils/inflight').requestCounter());

const schemaGuard = require('./src/services/schemaGuard');
const { migrationGate, healthHandler } = require('./src/middleware/migrationGate');
app.use(migrationGate({ env }));

// ── Webhooks ───────────────────────────────────────────────────────────────
// MOUNTED BEFORE express.json() ON PURPOSE. Paystack signs the raw request
// bytes; parsing to an object and re-serializing does not round-trip (key
// order and whitespace both move), so the signature would never verify again.
// express.raw() here keeps a Buffer for exactly this one path. Moving this
// below the JSON parser silently breaks every incoming payment.
app.use('/api/webhooks', express.raw({ type: '*/*', limit: '1mb' }), webhookRoutes);

// ── Body parsing ───────────────────────────────────────────────────────────
// Must come before the routes, or req.body is undefined in every handler.
//
// Uploads arrive as base64 inside JSON, which inflates a file by about a
// third. The routes below promise larger files than the 2mb default can
// carry (unit media and milestone photos: 6MB each; logo and avatar: 2MB),
// so each gets its own larger parser, mounted first. body-parser marks the
// request as parsed, so the global parser below skips it. Every other
// endpoint — including the unauthenticated /api/auth ones — keeps the tight
// 2mb ceiling rather than accepting 10mb bodies from anyone. The routes'
// own byte checks (MAX_MEDIA_BYTES, MAX_LOGO_BYTES) remain the business rule.
const UPLOAD_JSON_ROUTES = [
  ['/api/re/units/:id/media', '10mb'],
  ['/api/re/projects/:id/milestones/:milestoneId/photos', '10mb'],
  ['/api/re/settings/logo', '4mb'],
  // The same upload through the Portal brand tab. Its own entry: the path above does not cover it.
  ['/api/re/settings/brand/logo', '4mb'],
  ['/api/auth/me/avatar', '4mb'],
  // MW-1 — the import wizard accepts a CSV up to 5MB; mapped to JSON rows
  // it can exceed the 2mb default.
  ['/api/re/customers/import', '6mb'],
  ['/api/re/units/import', '6mb'],
  // Escrow custodian documents: same 6MB ceiling as a snagging photo
  // (documentStorage.uploadPrivateMedia).
  ['/api/re/escrow/:id/documents', '10mb'],
];
for (const [path, limit] of UPLOAD_JSON_ROUTES) {
  app.use(path, express.json({ limit }));
}
app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: true }));

// ── Health check ───────────────────────────────────────────────────────────
// Queries a table this service owns, so it reports on the database this API
// actually depends on. Render polls this to decide if a deploy is live.
//
// Unauthenticated by design (Render's poller carries no token), so the body
// stays minimal on purpose — no environment name, no raw database-error
// state, nothing beyond whether the service is serving traffic. That used to
// leak `environment: env.nodeEnv` and a live `database` field to anyone who
// asked; neither is worth exposing to an unauthenticated caller.
//
// It also says whether the database is as new as this code (services/schemaGuard.js): `schema`
// ('ok' | 'behind' | 'unknown' | 'checking') and `pending_migrations` (numbers only, no object
// names). Where the gate is enforced a database that is behind is a 503 — Render does not route to an
// instance whose schema is behind; elsewhere it is reported with status 'degraded'. Until 20 Dec 2026
// this read only re_projects, so a staging database missing six migrations answered "ok".
app.get('/health', healthHandler({
  env,
  probe: async () => {
    const { error } = await supabaseAdmin.from('re_projects').select('id').limit(1);
    return !error;
  },
}));

// ── Auth ───────────────────────────────────────────────────────────────────
// NOT behind `authenticate` — these are the endpoints you call when you do not
// yet have a token. This service now issues them as well as verifying them.
app.use('/api/auth', authRoutes);

// ── Buyer portal ───────────────────────────────────────────────────────────
// Also outside `authenticate`: a buyer holds a signed portal link, not a staff
// token, and the two are not interchangeable in either direction (the portal
// token carries aud:'re-portal', which the staff middleware never accepts).
app.use('/api/portal', portalRoutes);

// ── Document e-signature (SECTION 8) ────────────────────────────────────────
// Also outside `authenticate` — same shape as the portal above, a buyer
// holds a signed, document-scoped link (documentService.issueSigningUrl),
// not a staff token.
app.use('/api/sign', signRoutes);

// ── Platform admin ───────────────────────────────────────────────────────
// Deliberately outside `authenticate`/`orgContext` — this is not a staff
// session or a buyer link, it is a single shared operator secret with
// visibility across every workspace at once. Gated by its own
// Authorization: Bearer <ADMIN_SECRET> check inside routes/admin.js, and
// 503s entirely when ADMIN_SECRET is unset (see env.js).
app.use('/api/admin', adminRoutes);

// ── API ────────────────────────────────────────────────────────────────────
// authenticate populates req.user; orgContext (inside reRoutes) turns that
// into req.orgId, which every query filters on.
app.use('/api/re', authenticate, reRoutes);

// ── The browser app ────────────────────────────────────────────────────────
// Served from the same process so `npm start` gives you the whole product at
// one URL with no second server and no CORS to configure while developing.
// In production the frontend is usually deployed separately (Vercel); set
// SERVE_FRONTEND=false there if you would rather this process not serve it.
// Mounted after /api/* so it can never shadow an endpoint.
if (env.serveFrontend) {
  const path = require('path');
  // Explicit, ahead of the static mount below: frontend/admin.html is a
  // deliberately standalone page (its own HTML/CSS/JS, no shared files with
  // the operator app or the buyer portal — see that file's own header), so
  // it gets its own named route rather than relying on the static
  // middleware's extension-guessing to find it at the right path.
  app.get('/admin', (req, res) => {
    res.sendFile(path.join(__dirname, 'frontend', 'admin.html'));
  });
  // The template preview frame has a policy of its own (inline styles, sandboxed), for that one
  // page only. Read from vercel.json so both deployments send the same string. Its script is
  // requested by a sandboxed (opaque-origin) page, which helmet's same-origin CORP would refuse.
  const frameCsp = require('./frontend/vercel.json').headers
    .find((rule) => rule.source === '/preview-frame.html')
    .headers.find((h) => h.key === 'Content-Security-Policy').value;
  app.get(['/preview-frame.html', '/preview-frame'], (req, res, next) => {
    res.setHeader('Content-Security-Policy', frameCsp);
    next();
  });
  app.get('/preview-frame.js', (req, res, next) => {
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    next();
  });
  app.use(express.static(path.join(__dirname, 'frontend'), { extensions: ['html'] }));
}

app.use(notFound);
app.use(errorHandler); // must be last

// ── Scheduled work ─────────────────────────────────────────────────────────
// The ONLY place the jobs start (07:00 brief, 18:05 sweep, hourly sends, 07:30 Sales
// Velocity, 5-minute alert checks, 08:30 digest; all Africa/Lagos). Requiring jobs/daily.js
// starts nothing, and start() refuses any caller that is not this file, so a script, a test
// or a one-line `node -e` can never schedule production work by loading a module.
// RE_DISABLE_CRON=true (or 1, yes, on) keeps them off. Only when this file is the
// entry point: requiring server.js from somewhere else starts nothing.
const jobs = require('./src/jobs/daily');
if (require.main === module) {
  jobs.start({ entryPoint: __filename });
} else {
  // A host that wraps this file (requires it from its own script) gets a healthy API and no jobs.
  // Say so at boot and on Admin → Health; never start them on its behalf (jobs/jobsState.js).
  require('./src/jobs/jobsState').recordNotStarted(
    'server.js was loaded by another file (require) instead of being run as the entry point, and scheduled jobs '
    + 'start only when it is run. Nothing starts them automatically: run `node server.js` directly.');
}

// ── Storage check ──────────────────────────────────────────────────────────
// A bucket nobody created fails only when somebody first uploads to it. Say so
// at boot instead. Never blocks or fails the start.
require('./src/services/documentStorage').storageStatus()
  .then(({ problems }) => problems.forEach((problem) => console.warn(`  !  ${problem}`)))
  .catch(() => {});

// ── Listen ─────────────────────────────────────────────────────────────────
const server = app.listen(env.port, () => {
  // env.appUrl is the deployed URL (Render, etc); fall back to localhost only
  // when it's unset, so the boot-log banner in production points a developer
  // configuring the Paystack webhook at the real host instead of localhost.
  const baseUrl = env.appUrl || `http://localhost:${env.port}`;
  console.log('');
  console.log('  ●  Real Estate Sales Operations API');
  console.log(`  ↳  ${baseUrl}`);
  console.log(`  ↳  Environment: ${env.nodeEnv}`);
  console.log(`  ↳  Health:      ${baseUrl}/health`);
  console.log(`  ↳  API:         ${baseUrl}/api/re`);
  console.log(`  ↳  Sign in:     ${baseUrl}/api/auth/login`);
  console.log(`  ↳  Webhook:     ${baseUrl}/api/webhooks/paystack`);
  if (env.serveFrontend) {
    console.log(`  ↳  App:         ${baseUrl}/`);
  }
  // TASK 3 AUDIT FIX — env.adminSecretIsWeak also disables the feature
  // (routes/admin.js 503s exactly as if adminSecret were unset); the boot
  // banner would otherwise advertise a URL that never actually works.
  if (env.serveFrontend && env.adminSecret && !env.adminSecretIsWeak) {
    console.log(`  ↳  Admin:       ${baseUrl}/admin`);
  }
  // Audit C1-L11: error internals are returned only with this flag on, whatever
  // NODE_ENV says. Loud, because it must never be left on in production.
  if (env.debugErrors) {
    console.warn('  !  RE_DEBUG_ERRORS=true: 5xx answers include the error message and stack. Never on a production server.');
  }
  const appUrlProblem = originGuard.appUrlStatus().problem;
  if (appUrlProblem) console.warn(`  !  WARNING: ${appUrlProblem}`);
  console.log('');

  // Audit C2-L11: is the OpenAI model this deployment names one the key can use?
  // Shown in Admin → Health; a failure is logged and filed in the admin error feed
  // rather than only quietly turning every AI answer rule-based. Never blocks or
  // fails the start.
  require('./src/services/aiModelCheck').checkModel().catch(() => {});

  // Is the database as new as this code? Logs "pending migrations: …" when it is not, and fills the
  // verdict /health, the gate and Admin → Health read. Never blocks or fails the start.
  schemaGuard.guard().check().catch(() => {});

  // Batch I: one row per process start, so a restart loop shows in Admin → Health → Alerts.
  // Never blocks or fails the start (and does nothing before migrations/135).
  require('./src/services/platformAlerts').recordStart().catch(() => {});
});

// Render sends SIGTERM on deploy. Finish in-flight requests before exiting so
// a payment being recorded mid-deploy is not dropped.
const shutdown = (signal) => {
  console.log(`\n${signal} received. Shutting down gracefully...`);
  server.close(() => {
    console.log('Server closed.');
    // The shared PDF browser is a child process; close it rather than leave it
    // to be reaped. Never blocks the exit for long (closeBrowser kills after 5s).
    shutdownPdfPool().catch(() => {}).finally(() => process.exit(0));
  });
  setTimeout(() => process.exit(1), 10_000).unref();
};

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

module.exports = app;
