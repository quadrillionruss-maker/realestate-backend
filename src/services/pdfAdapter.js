// pdfAdapter.js — HTML → PDF.
//
// The single place that knows a browser is involved. Everything else builds
// HTML strings and hands them here, so which Chromium runs, and how it is
// launched, is a one-file decision.
//
// ── TWO ENGINES, PICKED BY PLATFORM NOT BY NODE_ENV ────────────────────────
// Render's plan runs Linux and has no Chromium preinstalled; downloading the
// full `puppeteer` package there means ~300MB pulled into the build every
// deploy, sitting against a free/starter-tier disk and memory budget. So in
// production this uses `puppeteer-core` (no bundled browser, a few hundred KB)
// paired with `@sparticuz/chromium`, a Chromium build compiled specifically to
// run inside that kind of constrained Linux environment.
//
// That binary is Linux-only. It does not run on the Windows or macOS machine
// this is developed on, so local development keeps using full `puppeteer`,
// which downloads a browser for whatever OS `npm install` runs on. The
// decision is therefore made on **platform**, not on `NODE_ENV`: a Linux CI box
// running tests with NODE_ENV=test should still get the serverless engine
// treatment, and a developer should never have `@sparticuz/chromium` silently
// selected under them because someone set NODE_ENV=production locally.
//
// `PDF_ENGINE=core|full` overrides the auto-detection either way, for
// diagnosing a deploy without redeploying, or for forcing the full engine on a
// Linux dev box that has real puppeteer installed.
//
// `puppeteer` therefore lives in devDependencies (package.json) — the Render
// build (`npm ci --omit=dev`) never installs it, and never attempts the
// Chromium download that engine was going to throw away unused.
//
// ── ONE SHARED BROWSER, NOT ONE PER DOCUMENT ───────────────────────────────
// renderHtmlToPdf() renders on a lazily started, shared browser with a cap on
// concurrent pages (PdfRenderPool below). PDF_MAX_CONCURRENT, PDF_QUEUE_TIMEOUT_MS,
// PDF_RENDER_TIMEOUT_MS, PDF_IDLE_MS and PDF_MAX_RENDERS_PER_BROWSER tune it
// (config/env.js); PDF_POOL=false turns it off and every render launches its own
// browser again, which is the instant rollback.
//
// ── EVERY PAGE IS LOCKED DOWN (audit C1-H1) ────────────────────────────────
// A workspace owner — anyone who signs up — writes raw HTML that is rendered
// here (receipt header/footer, document templates). It used to run with
// JavaScript on and the network open: a script printed the renderer's identity
// into a real receipt, and a plain <img> reached 127.0.0.1. Now, on every page,
// before any HTML is set (lockDownPage):
//   • JavaScript is OFF;
//   • every request is refused except an image or font from the Storage origin
//     (SUPABASE_URL) and inline data: images (the signature block is one) —
//     requestPolicy / isRequestAllowed. A logo is always a file in our own
//     public-assets bucket on that origin (audit C2-L9), so no other host is loadable;
//   • the HTML has its active content stripped first (utils/htmlActive.js).
// A page whose images are slow is printed after contentTimeoutMs with what has
// loaded. Callers pass { orgId, branding }: orgId for the per-workspace slot
// limit below (branding is accepted and no longer widens what may load).

const env = require('../config/env');
const { stripActiveContent } = require('../utils/htmlActive');

// Container-only flags. `--single-process` and `--no-zygote` in particular
// exist to fit inside a memory-constrained Linux container (Render); on an
// ordinary Windows or macOS dev machine they do the opposite of help — this
// combination reliably crashed the renderer with "Protocol error
// (Page.printToPDF): Target closed" during testing, because a real desktop
// Chrome does not need to be told to skip its own sandbox and process model.
// So these are applied only where they were written for: a Linux host.
const CONTAINER_ARGS = [
  '--no-sandbox',
  '--disable-setuid-sandbox',
  // Containers give /dev/shm 64MB by default, which Chromium exhausts and
  // then crashes mid-render. This is the flag that makes PDFs work on Render.
  '--disable-dev-shm-usage',
  '--disable-gpu',
  '--no-first-run',
  '--no-zygote',
  '--single-process',
];

function resolveEngine() {
  const forced = env.pdf.engine;
  if (forced === 'core' || forced === 'full') return forced;
  // @sparticuz/chromium ships a Linux binary; anywhere else it cannot launch,
  // so platform — not environment — is the deciding fact.
  return process.platform === 'linux' ? 'core' : 'full';
}

async function launchCoreBrowser() {
  let chromium;
  let puppeteerCore;
  try {
    chromium = require('@sparticuz/chromium');
    puppeteerCore = require('puppeteer-core');
  } catch {
    throw new Error(
      '@sparticuz/chromium and puppeteer-core are not installed. Run: npm install @sparticuz/chromium puppeteer-core'
    );
  }

  return puppeteerCore.launch({
    args: chromium.args,
    defaultViewport: chromium.defaultViewport,
    executablePath: await chromium.executablePath(),
    headless: chromium.headless,
  });
}

async function launchFullBrowser() {
  let puppeteer;
  try {
    puppeteer = require('puppeteer');
  } catch {
    throw new Error(
      'puppeteer is not installed. Run: npm install puppeteer (development only — ' +
      'production renders through puppeteer-core + @sparticuz/chromium instead, see pdfAdapter.js)'
    );
  }
  // Only reached with this engine on non-Linux (a dev machine) or on Linux
  // via an explicit PDF_ENGINE=full override (say, testing real Chrome in a
  // Linux CI container) — apply the container flags in the second case only.
  const args = process.platform === 'linux' ? CONTAINER_ARGS : [];
  return puppeteer.launch({ headless: true, args });
}

async function launchBrowser() {
  return resolveEngine() === 'core' ? launchCoreBrowser() : launchFullBrowser();
}

// ── What a page may load ───────────────────────────────────────────────────
function storageOrigin() {
  try { return new URL(env.supabase.url).origin; } catch { return null; }
}

// The per-render policy: the set of origins images and fonts may come from —
// Storage only. Every uploaded image lives there, and since audit C2-L9 so does
// every logo a document may show (documentStorage.isOwnPublicAssetUrl): a logo
// on any other host is dropped before the HTML is built, and would be refused
// here anyway. It used to add the workspace's own logo origin, which let any
// workspace make the renderer fetch from a host of its choosing.
function requestPolicy() {
  const origins = new Set();
  const storage = storageOrigin();
  if (storage) origins.add(storage);
  return { origins };
}

const LOADABLE_TYPES = new Set(['image', 'font']);

// The one decision about a request. Documents, frames, scripts, stylesheets,
// fetches and navigations are always refused; an image or font only from an
// allowed origin, or inline as a data: URL.
function isRequestAllowed(url, resourceType, policy) {
  if (!LOADABLE_TYPES.has(resourceType)) return false;
  const value = String(url || '');
  if (value.startsWith('data:')) return /^data:(image|font|application\/(x-)?font)/i.test(value);
  let parsed;
  try { parsed = new URL(value); } catch { return false; }
  return Boolean(policy && policy.origins && policy.origins.has(parsed.origin));
}

// Must run before any HTML is set on the page. Every intercepted request is
// either continued or aborted — an unanswered one would hang the render.
async function lockDownPage(page, policy) {
  await page.setJavaScriptEnabled(false);
  await page.setRequestInterception(true);
  page.on('request', (request) => {
    let allowed = false;
    try { allowed = isRequestAllowed(request.url(), request.resourceType(), policy); } catch { allowed = false; }
    const settle = allowed ? request.continue() : request.abort('blockedbyclient');
    Promise.resolve(settle).catch(() => {});
  });
}

// `hooks.onPage` hands the page back to the caller as soon as it exists, so a
// render that is abandoned mid-flight (timeout) can still be closed from
// outside. The finally below is the guarantee: whichever way this settles,
// the page is closed.
async function renderOnePage(browser, html, hooks = {}, policy = requestPolicy()) {
  const page = await browser.newPage();
  if (hooks.onPage) hooks.onPage(page);
  try {
    await lockDownPage(page, policy);
    try {
      await page.setContent(stripActiveContent(html), { waitUntil: 'networkidle0', timeout: env.pdf.contentTimeoutMs });
    } catch (err) {
      // The HTML is in the page; only an image is still loading. Print without it.
      if (!(err && err.name === 'TimeoutError')) throw err;
    }
    return await page.pdf({
      format: 'A4',
      printBackground: true,
      margin: { top: '0', right: '0', bottom: '0', left: '0' },
    });
  } finally {
    await page.close().catch(() => {});
    if (hooks.onClosed) hooks.onClosed(page);
  }
}

// Close a browser without ever hanging on it: a wedged Chromium can ignore
// close() forever, so after a grace period the process is killed outright.
async function closeBrowser(browser, graceMs = 5000) {
  let timer;
  const killed = new Promise((resolve) => {
    timer = setTimeout(() => {
      try { browser.process?.()?.kill('SIGKILL'); } catch { /* already gone */ }
      resolve();
    }, graceMs);
    if (timer.unref) timer.unref();
  });
  try {
    await Promise.race([Promise.resolve().then(() => browser.close()).catch(() => {}), killed]);
  } finally {
    clearTimeout(timer);
  }
}

// Errors that mean "the browser died under this render", as opposed to "this
// document failed to render". Only the first kind is worth retrying on a
// fresh browser; the second would fail the same way again.
const CRASH_PATTERN = /Target closed|Session closed|Connection closed|has disconnected|Browser closed|Browser has been closed|Protocol error \([^)]*\): .*closed/i;

function isConnected(browser) {
  if (typeof browser.connected === 'boolean') return browser.connected;
  if (typeof browser.isConnected === 'function') return browser.isConnected();
  return true;
}

function looksLikeBrowserCrash(err, handle) {
  if (handle.dead || !isConnected(handle.browser)) return true;
  return CRASH_PATTERN.test(String(err && err.message));
}

function codedError(message, code) {
  const err = new Error(message);
  err.code = code;
  return err;
}

// ── The pool ───────────────────────────────────────────────────────────────
// ONE shared Chromium for many renders, with a cap on how many pages render
// against it at once. A page in a running browser is cheap; a browser process
// per document is not, and used to be what every receipt, statement and letter
// paid. The pool is also the only place that knows what to do when Chromium
// misbehaves, so no caller has to:
//
//   • slots      at most `maxConcurrent` renders at once; the rest queue
//   • fairness   at most `maxPerWorkspace` of those for any one workspace, so one
//                workspace (a bulk run, a slow template) never holds them all
//   • queueing   a render waits at most `queueTimeoutMs` for a slot
//   • stuck      a render holds a slot at most `renderTimeoutMs`
//   • crash      a render killed by a dead browser is retried ONCE on a fresh one
//   • idle       the browser closes after `idleMs` with nothing to do
//   • recycle    the browser is replaced after `maxRendersPerBrowser` renders
//   • no start   if the shared browser cannot launch, fall back to the old
//                one-browser-per-PDF path (when `fallback` is on)
//
// Every failure rejects the render with an ordinary Error, exactly like a PDF
// failure always did, so callers that already tolerate a failed PDF (a recorded
// payment is never lost over a receipt) need no change.
//
// A pool instance owns one browser at a time. The module-level default pool is
// what renderHtmlToPdf() uses; createPdfPool() makes a separate, scoped one for
// a caller that wants its own browser for its own lifetime (bulk-generate).
// The bucket for a render that names no workspace (it gets the same share as any one).
const NO_ORG = '__no_workspace__';

class PdfRenderPool {
  constructor(opts = {}) {
    const cfg = env.pdf;
    this.maxConcurrent = opts.maxConcurrent ?? cfg.maxConcurrent;
    this.maxPerWorkspace = Math.max(1, Math.min(opts.maxPerWorkspace ?? cfg.maxPerWorkspace, this.maxConcurrent));
    this.queueTimeoutMs = opts.queueTimeoutMs ?? cfg.queueTimeoutMs;
    this.renderTimeoutMs = opts.renderTimeoutMs ?? cfg.renderTimeoutMs;
    // 0 = never close on idle (a scoped pool is closed by its owner).
    this.idleMs = opts.idleMs ?? cfg.idleMs;
    this.maxRendersPerBrowser = opts.maxRendersPerBrowser ?? cfg.maxRendersPerBrowser;
    this._launch = opts.launch || launchBrowser;
    // Launch-per-PDF fallback. `false` disables it.
    this._fallbackLaunch = opts.fallback === false ? null : (opts.fallbackLaunch || opts.launch || launchBrowser);

    this._handle = null;      // the current browser: { browser, inflight, renders, retired, dead }
    this._launching = null;   // in-flight launch, shared by everyone who needs a browser
    this._active = 0;
    this._activeByOrg = new Map();   // workspace key → renders it holds right now
    this._queue = [];
    this._idleTimer = null;
    this.stats = {
      launches: 0, renders: 0, crashes: 0, retries: 0, fallbacks: 0,
      queueTimeouts: 0, renderTimeouts: 0, idleCloses: 0, recycles: 0, pagesOpen: 0,
    };
  }

  async _getHandle() {
    if (this._handle && !this._handle.retired && !this._handle.dead) return this._handle;
    if (!this._launching) {
      this._launching = (async () => {
        const browser = await this._launch();
        const handle = { browser, inflight: 0, renders: 0, retired: false, dead: false, closing: false };
        this.stats.launches += 1;
        if (typeof browser.on === 'function') {
          browser.on('disconnected', () => {
            handle.dead = true;
            if (this._handle === handle) this._handle = null;
          });
        }
        this._handle = handle;
        return handle;
      })().finally(() => { this._launching = null; });
    }
    return this._launching;
  }

  // Stop handing this browser new work; it is closed once what it has in
  // flight is done (or at once, if nothing is).
  _retire(handle) {
    handle.retired = true;
    if (this._handle === handle) this._handle = null;
    this._closeIfDrained(handle);
  }

  _closeIfDrained(handle) {
    if (handle.retired && handle.inflight === 0 && !handle.closing) {
      handle.closing = true;
      closeBrowser(handle.browser).catch(() => {});
    }
  }

  _cancelIdle() {
    if (this._idleTimer) { clearTimeout(this._idleTimer); this._idleTimer = null; }
  }

  _scheduleIdle() {
    if (!(this.idleMs > 0) || !this._handle) return;
    this._cancelIdle();
    this._idleTimer = setTimeout(() => {
      this._idleTimer = null;
      if (this._active === 0 && this._queue.length === 0 && this._handle) {
        this.stats.idleCloses += 1;
        this._retire(this._handle);
      }
    }, this.idleMs);
    // An idle timer must never be the reason the process stays alive.
    if (this._idleTimer.unref) this._idleTimer.unref();
  }

  // A free slot overall, and this workspace under its own share.
  _hasRoom(org) {
    return this._active < this.maxConcurrent && (this._activeByOrg.get(org) || 0) < this.maxPerWorkspace;
  }

  _take(org) {
    this._active += 1;
    this._activeByOrg.set(org, (this._activeByOrg.get(org) || 0) + 1);
  }

  // A waiter is only ever in the queue because it had no room when it asked, and
  // _dispatch runs on every release — so a caller with room now can take a slot
  // straight away without jumping anyone who could have run.
  _acquire(org = NO_ORG) {
    this._cancelIdle();
    if (this._hasRoom(org)) {
      this._take(org);
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const entry = { resolve, reject, timer: null, org };
      entry.timer = setTimeout(() => {
        const i = this._queue.indexOf(entry);
        if (i !== -1) this._queue.splice(i, 1);
        this.stats.queueTimeouts += 1;
        reject(codedError(
          `PDF render timed out waiting for a free renderer (${this.queueTimeoutMs}ms)`, 'PDF_QUEUE_TIMEOUT'
        ));
      }, this.queueTimeoutMs);
      this._queue.push(entry);
    });
  }

  _release(org = NO_ORG) {
    this._active -= 1;
    const held = (this._activeByOrg.get(org) || 1) - 1;
    if (held > 0) this._activeByOrg.set(org, held); else this._activeByOrg.delete(org);
    // Synchronously, in the same tick: the freed slot goes to the first waiter that
    // has room, so nobody can slip in between the release and the waiter waking.
    this._dispatch();
    if (this._active === 0) this._scheduleIdle();
  }

  // Oldest first, skipping a waiter whose workspace is at its share (it keeps its
  // place for the next release).
  _dispatch() {
    for (let i = 0; i < this._queue.length && this._active < this.maxConcurrent;) {
      const entry = this._queue[i];
      if (!this._hasRoom(entry.org)) { i += 1; continue; }
      this._queue.splice(i, 1);
      clearTimeout(entry.timer);
      this._take(entry.org);
      entry.resolve();
    }
  }

  // One attempt on one browser, bounded by renderTimeoutMs, page always closed.
  async _renderOn(handle, html, policy) {
    handle.inflight += 1;
    handle.renders += 1;
    this.stats.renders += 1;
    let page = null;
    let timer;
    // pagesOpen is bookkeeping for leak checks; counted once per page however
    // the render ends (a render abandoned on timeout may settle much later,
    // or never, once its browser is killed).
    let counted = false;
    const markClosed = () => { if (counted) { counted = false; this.stats.pagesOpen -= 1; } };
    const work = renderOnePage(handle.browser, html, {
      onPage: (p) => { page = p; counted = true; this.stats.pagesOpen += 1; },
      onClosed: markClosed,
    }, policy);
    try {
      return await Promise.race([
        work,
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            reject(codedError(`PDF render timed out after ${this.renderTimeoutMs}ms`, 'PDF_RENDER_TIMEOUT'));
          }, this.renderTimeoutMs);
        }),
      ]);
    } catch (err) {
      if (err && err.code === 'PDF_RENDER_TIMEOUT') {
        this.stats.renderTimeouts += 1;
        // The render is abandoned, not finished: close its page so Chromium
        // stops working on it (renderOnePage's own finally then settles), and
        // stop trusting this browser for new work — a render that never ends
        // is a sign it is wedged.
        work.catch(() => {});
        if (page) page.close().catch(() => {}).then(markClosed);
        this._retire(handle);
      }
      throw err;
    } finally {
      clearTimeout(timer);
      handle.inflight -= 1;
      if (this.maxRendersPerBrowser > 0 && handle.renders >= this.maxRendersPerBrowser && !handle.retired) {
        this.stats.recycles += 1;
        this._retire(handle);
      }
      this._closeIfDrained(handle);
    }
  }

  // The old launch-per-PDF path: its own browser, closed whatever happens.
  async _renderFallback(html, cause, policy) {
    if (!this._fallbackLaunch) throw cause;
    this.stats.fallbacks += 1;
    console.warn('[pdf] shared browser unavailable, rendering on a one-off browser:', cause && cause.message);
    const browser = await this._fallbackLaunch();
    try {
      return await renderOnePage(browser, html, {}, policy);
    } finally {
      await browser.close().catch(() => {});
    }
  }

  async _renderGuarded(html, policy) {
    let handle;
    try {
      handle = await this._getHandle();
    } catch (launchErr) {
      return this._renderFallback(html, launchErr, policy);
    }
    try {
      return await this._renderOn(handle, html, policy);
    } catch (err) {
      // A timed-out render is not retried: it would most likely stick again
      // and hold a slot for a second full timeout.
      if (err && err.code === 'PDF_RENDER_TIMEOUT') throw err;
      if (!looksLikeBrowserCrash(err, handle)) throw err;
      this.stats.crashes += 1;
      this.stats.retries += 1;
      this._retire(handle);
      let fresh;
      try {
        fresh = await this._getHandle();
      } catch (launchErr) {
        return this._renderFallback(html, launchErr, policy);
      }
      // A second failure propagates: one retry, not a loop. If that browser
      // died as well it is retired here too, or it would sit unclosed.
      try {
        return await this._renderOn(fresh, html, policy);
      } catch (err2) {
        if (err2 && err2.code !== 'PDF_RENDER_TIMEOUT' && looksLikeBrowserCrash(err2, fresh)) this._retire(fresh);
        throw err2;
      }
    }
  }

  // opts.orgId — whose render this is (the per-workspace share); opts.branding —
  // the workspace's branding, for the one extra origin its logo may load from.
  async render(html, opts = {}) {
    const org = opts.orgId || NO_ORG;
    const policy = requestPolicy();
    await this._acquire(org);
    try {
      return await this._renderGuarded(html, policy);
    } finally {
      this._release(org);
    }
  }

  // Closes the browser this pool launched, if any. Never launched at all if
  // render() was never called, so an empty batch opens no browser. Safe to call
  // more than once; a render after close() simply launches a new browser.
  async close() {
    this._cancelIdle();
    if (this._launching) await this._launching.catch(() => {});
    const handle = this._handle;
    if (!handle) return;
    this._handle = null;
    handle.retired = true;
    handle.closing = true;
    await closeBrowser(handle.browser);
  }
}

// The default pool: created on first use, so a process that never renders a
// PDF never starts a browser, and one that renders only occasionally holds
// none for longer than idleMs.
let defaultPool = null;
function getDefaultPool() {
  if (!defaultPool) defaultPool = new PdfRenderPool();
  return defaultPool;
}

// `pool` is optional. With one, the render runs on that pool. Without, it runs
// on the shared default pool — or, when PDF_POOL=false, on a browser launched for
// this one document, which is how every render worked before pooling. Either way
// the page is locked down (see the header). `orgId` and `branding` should always
// be passed: orgId gives the render its workspace's share of the slots (branding is
// still accepted; a logo loads only from Storage, like every other image).
async function renderHtmlToPdf(html, { pool, orgId, branding } = {}) {
  try {
    return await renderHtmlToPdfOnce(html, { pool, orgId, branding });
  } catch (err) {
    reportRenderFailure(err, orgId);
    throw err;
  }
}

async function renderHtmlToPdfOnce(html, { pool, orgId, branding } = {}) {
  if (pool) return pool.render(html, { orgId, branding });
  if (env.pdf.pooled) return getDefaultPool().render(html, { orgId, branding });

  const browser = await launchBrowser();
  try {
    return await renderOnePage(browser, html, {}, requestPolicy());
  } finally {
    // Always close, or a failed render leaks a Chromium process per attempt
    // until the container runs out of memory.
    await browser.close();
  }
}

// Batch I: a failed render is filed in the admin error feed as "JOB pdf" (the pdf_failing
// alert counts those). Only the error's name and code, never its message: a render error can
// quote the page, and the page is a buyer's receipt. Never throws.
function renderFailureSummary(err) {
  const name = err && typeof err.name === 'string' && /^[A-Za-z]{1,40}$/.test(err.name) ? err.name : 'Error';
  const code = err && typeof err.code === 'string' && /^[A-Z0-9_]{2,40}$/.test(err.code) ? ` [${err.code}]` : '';
  return `PDF render failed: ${name}${code}`;
}
function reportRenderFailure(err, orgId) {
  try {
    Promise.resolve(require('./clientErrorService').reportJobWarning('pdf', renderFailureSummary(err), { orgId: orgId || null }))
      .catch(() => {});
  } catch { /* reporting never throws */ }
}

// A pool scoped to its caller's lifetime (routes/documents.js's /bulk-generate:
// one HTTP request, several documents). Its own browser, closed by the owner
// with close(); no idle timer, and no launch-per-PDF fallback — launch failure
// is reported, as it always was here.
function createPdfPool() {
  return new PdfRenderPool({ idleMs: 0, fallback: false });
}

// Closes the default pool's browser. For a graceful shutdown.
async function shutdownPdfPool() {
  if (defaultPool) await defaultPool.close();
}

module.exports = {
  renderHtmlToPdf, createPdfPool, shutdownPdfPool, resolveEngine, LAUNCH_ARGS: CONTAINER_ARGS, renderFailureSummary,
  // The lockdown, exposed for the unit tests and the real-Chromium check (tests/e2e/pdf-lockdown.js).
  requestPolicy, isRequestAllowed, lockDownPage,
  // Exposed for the unit tests (injected launchers, stats, the shared pool).
  PdfRenderPool,
  _getDefaultPool: getDefaultPool,
  _resetDefaultPool: () => { defaultPool = null; },
};
