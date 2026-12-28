// logic.test.js — the rules that must not silently break.
//
// Pure logic only: no network, no database, no Supabase calls.
//
//     npm test
//
// The service modules construct a Supabase client at require time, so dummy
// credentials are set below. Nothing here ever issues a query.

require('./support/testEnv').apply(); // a production SUPABASE_URL stops the run; anything else is forced local (item 8)
process.env.SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || 'test-service-role-key';
// authService and portalService sign tokens at call time, so a secret has to
// exist. It never leaves this process.
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-at-least-thirty-two-characters-long';
process.env.RE_DISABLE_CRON = 'true';
// credentials.js (a workspace's own Paystack/Resend keys, encrypted at rest)
// refuses to run at all without this — see that file for why. Fixed rather
// than random so a failing assertion below is reproducible.
process.env.CREDENTIALS_ENCRYPTION_KEY = process.env.CREDENTIALS_ENCRYPTION_KEY
  || 'df5730e8398de01582d884020f9522a777190b5e3d4904a8bad5217687c47d9f';

const assert = require('assert');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const path = require('path');

const { buildSchedule, addMonthsUTC } = require('../services/installmentService');
const {
  parseInstallmentReference, isRealEstateReference, buildReference,
  verifyWebhookSignature, handleRealEstateCharge,
} = require('../services/paystackService');
const { buildAllocationLetterHtml, describePaymentPlan } = require('../services/documentService');
const { buildFallbackBrief, sanitizeStateForModel, resolveRefs } = require('../services/aiBrief');
const {
  lagosToday, isPastDue, overdueThroughDate, describeDue,
} = require('../services/overdueService');
const { buildReceiptHtml } = require('../services/receiptService');
const { resolveBranding } = require('../services/brandingService');
const { pickPaidBucket, classifyMessageSpecificity, deriveTopInsights } = require('../services/outcomeService');
const { computeStageRecommendation, MIN_STAGE_SAMPLE_SIZE } = require('../services/recoveryPlaybookService');
const { giniCoefficient, coefficientOfVariation, MIN_PEER_ORGS } = require('../services/developerDnaService');
const { detectQuestionCategory, resolveRefsInText, buildFallbackAnswer, extractConfidenceBlock } = require('../services/aiAssistantService');
const { computeKeyMetrics, buildFallbackSummary } = require('../services/projectSummaryService');
const { computeFingerprint, MIN_OBSERVATIONS } = require('../services/behavioralFingerprintService');
const { supabaseAdmin } = require('../middleware/orgContext');
const { amountInWords } = require('../utils/amountInWords');
const { parseCsvToObjects, parseAmount, parseDate, toCsv } = require('../utils/csv');
const { STAGES, stageForOverdueCount, describeStage, isAtRisk } = require('../services/escalationService');
const { normalizeNigerianPhone, substituteTemplateVariables, EMAIL_TEMPLATE_TYPES } = require('../services/notificationService');
const auth = require('../services/authService');
const portal = require('../services/portalService');
const env = require('../config/env');
const {
  preview: restructurePreview, contractValue, computeRestructureRecommendation,
} = require('../services/restructureService');
const {
  rentTotalForPeriod, computeNewTenancyEndDate,
} = require('../services/rentalService');
const {
  canAccess, normalizeRole, canInviteRole, wouldExceedWorkspaceCap, actionsFor, ROLES,
  isDowngrade, capabilitiesLostGoingFrom,
} = require('../services/permissions');
const { encrypt, decrypt, last4 } = require('../utils/credentials');
const {
  MILESTONE_NAMES, sequenceProgressPercent, currentMilestoneSummary,
} = require('../services/constructionService');
const {
  WEIGHTS, computeFromHistory, tier, assessDefaultRisk, OVERDUE_RISK_OVERRIDE_THRESHOLD,
} = require('../services/creditScoreService');
const {
  WEIGHTS: RISK_WEIGHTS, computeFromHistory: computeDefaultRisk,
} = require('../services/defaultRiskService');
const {
  computeOptimalContact, nextOccurrenceUTC, describeOptimalContact,
} = require('../services/contactTimingService');
const { computeVatBreakdown } = require('../services/vatService');
const { splitCommission } = require('../services/jointSaleService');
const { keywordSentiment, hashMessage } = require('../services/sentimentService');
const { allocateCredit } = require('../services/referralService');
const { buildFallbackForecast, resolveRefs: resolveForecastRefs } = require('../services/forecastService');
const { buildFallbackRecommendation } = require('../services/planRecommendationService');
const {
  SIGNABLE_DOC_TYPES, fillPlaceholders, verifySigningToken,
} = require('../services/documentService');
const { INTENTS, keywordIntent } = require('../services/whatsappBotService');
const {
  extractPromisedDate, WILL_PAY_RE, ALREADY_PAID_RE, CANNOT_PAY_RE,
} = require('../services/collectionsAgent');
const { requestPause, computeHardshipRecommendation } = require('../services/hardshipService');
const { scale: projectHealthScale, WARNING_THRESHOLD, CRITICAL_THRESHOLD } = require('../services/projectHealthService');
const { isEligible: isFinancingEligible } = require('../services/financingService');
const exchangeRateService = require('../services/exchangeRateService');
const { bucketFor, MAX_MESSAGES_PER_LEAD } = require('../services/salesAgent');
const { isDue: financeIsDue, collectRecipientEmails } = require('../services/financeAgent');
const { isDue: marketIntelIsDue } = require('../services/marketIntelAgent');
const { missingRequiredKeys, findForbiddenClaims } = require('../services/aiEvaluationService');
const { matchByReference, matchByAmountAndDate, summarize: summarizeReconciliation } = require('../services/reconciliationService');
const { authenticate } = require('../middleware/auth');
// Route files export only `router` normally — these three attach a couple of
// extra properties purely so this offline suite can assert on their pure
// logic directly (stripFinancials, the audit financial-redaction helper, the
// webhook's permanent-error classification set) without needing a live
// Express server or a database.
const reservationsRouter = require('../routes/reservations');
const auditRouter = require('../routes/audit');
const webhooksRouter = require('../routes/webhooks');
const reportsRouter = require('../routes/reports');

// frontend/realestate.js is a browser script, not a CommonJS module — it
// assigns onto `window.RE` rather than `module.exports`, and its very last
// line registers a DOMContentLoaded listener that expects `document` to
// exist. A minimal `window` stub is enough to load it here: every other
// top-level use of `window` is already wrapped in its own try/catch, so the
// only thing this needs to survive is `window.__API_BASE__` at the top of
// the file. The DOMContentLoaded line still throws — harmlessly, and after
// `window.RE` has already been populated — so it is swallowed rather than
// treated as a real failure.
global.window = global.window || {};
// frontend/phone.js is the one phone reader; index.html loads it before realestate.js. The server
// modules required above have already loaded it (before this stub existed), so it is attached by hand.
global.window.ArchtaPhone = require('../../frontend/phone.js');
try {
  require('../../frontend/realestate.js');
} catch (err) {
  if (!/document is not defined/.test(err.message)) throw err;
}
const { waNumber, waLink } = global.window.RE;

// screens.js is loaded second, in the same stub, exactly as index.html loads
// it second — it reads `window.RE` at its own top (`var R = window.RE;`) and
// registers screens onto it without touching `document` at require time, so
// the stub above is enough. naturalSort and matchImportColumn/remapCsv are
// otherwise private to its closure; both are exposed onto R purely so this
// offline suite can reach them.
try {
  require('../../frontend/screens.js');
} catch (err) {
  if (!/document is not defined/.test(err.message)) throw err;
}
const { naturalSort, matchImportColumn, remapCsv } = global.window.RE;
const { buildChecklist } = require('../services/onboardingService');
const { detectSignature } = require('../services/documentStorage');

// SECTION 14 — offline-queue.js loads after realestate.js (needs
// window.RE) and never touches `document` at its own top level (only
// inside functions called at boot/use time, none of which run here), so
// unlike the two files above it does not even need the try/catch — see
// this file's own header comment on why the service worker it pairs with
// has no such seam and is therefore NOT tested here.
require('../../frontend/offline-queue.js');
const { buildEntry, sortByQueuedAt, summarize } = global.window.RE.offlineQueue;

let passed = 0;
const failures = [];

function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  ok   ${name}`);
  } catch (err) {
    failures.push({ name, err });
    console.log(`  FAIL ${name}\n       ${err.message}`);
  }
}

function section(title) { console.log(`\n${title}`); }

// Tests that a frontend change bumped the service worker's cache do not pin the number —
// every later frontend change moves it and would fail them all for no reason. They read
// the current value from the file and check only that it is at least the floor (v20 was
// the value before the batch of work these tests were written for).
function assertShellCacheAtLeast(floor = 20) {
  const swSource = require('fs').readFileSync(require('path').join(__dirname, '..', '..', 'frontend', 'service-worker.js'), 'utf8');
  const m = swSource.match(/var SHELL_CACHE = 'archta-shell-v(\d+)';/);
  assert.ok(m, 'service-worker.js must declare var SHELL_CACHE = \'archta-shell-v<number>\'');
  assert.ok(Number(m[1]) >= floor, `SHELL_CACHE is v${m[1]}, expected at least v${floor}`);
}

section('Onboarding checklist');

test('a pending team invitation completes the invite step, while the owner alone does not', () => {
  const base = {
    projectCount: 0, unitCount: 0, buyerCount: 0, reservationCount: 0,
    paymentCount: 0, settings: null, briefCount: 0,
  };
  const solo = buildChecklist({ ...base, memberOrInviteCount: 1 });
  const invited = buildChecklist({ ...base, memberOrInviteCount: 2 });

  assert.strictEqual(solo.steps.find((step) => step.key === 'team_invited').done, false);
  assert.strictEqual(invited.steps.find((step) => step.key === 'team_invited').done, true);
  assert.strictEqual(invited.completed_count, 1);
  assert.strictEqual(invited.total_count, 8);
});

test('branding is done only with a company name AND a logo — a name from sign-up alone is not enough (OB-1)', () => {
  const base = {
    projectCount: 0, unitCount: 0, buyerCount: 0, reservationCount: 0,
    paymentCount: 0, briefCount: 0, memberOrInviteCount: 1,
  };
  const branding = (extra) => buildChecklist({ ...base, ...extra }).steps.find((s) => s.key === 'branding_configured').done;
  const own = (name) => `${new URL(require('../config/env').supabase.url).origin}/storage/v1/object/public/${require('../config/env').storage.publicAssetsBucket}/org-1/${name}`;
  assert.strictEqual(branding({ settings: null }), false, 'no settings row');
  assert.strictEqual(branding({ settings: { company_name: 'Adron Homes', logo_url: null } }), false, 'name only — the new-workspace case');
  assert.strictEqual(branding({ settings: { company_name: '   ', logo_url: own('logo.png') } }), false, 'logo but blank name');
  assert.strictEqual(branding({ settings: { company_name: 'Adron Homes', logo_url: own('logo.png') } }), true, 'name + logo');
  assert.strictEqual(branding({ settings: { company_name: 'Adron Homes', logo_url: null }, teamLogoUrl: own('team.png') }), true,
    'name + a team logo uploaded through Settings (stored on teams.logo_url)');
  assert.strictEqual(branding({ settings: { company_name: 'Adron Homes', logo_url: 'https://x/logo.png' } }), false,
    'C2-L9: a logo on another host is never shown, so it does not count');
});

section('CSV import wizard — server-side row validation (MW-1)');
{
  const imp = require('../services/simpleImportService');

  test('Nigerian phone numbers normalize to 234XXXXXXXXXX in every common written form', () => {
    for (const raw of ['08031234567', '8031234567', '2348031234567', '+234 803 123 4567', '002348031234567', '0803-123-4567']) {
      assert.strictEqual(imp.normalizePhone(raw), '2348031234567', raw);
    }
    for (const bad of ['', '12345', '0603123456', '080312345678', 'abc', '447700900123']) {
      assert.strictEqual(imp.normalizePhone(bad), null, bad);
    }
    // Another country is accepted when it says so (+ or 00) — buyers live abroad.
    assert.strictEqual(imp.normalizePhone('+44 20 7946 0958'), '442079460958');
  });

  test('customers: name and phone required, phone format checked, email optional but checked', () => {
    assert.match(imp.validateCustomerRow({ phone: '08031234567' }).error, /missing required field: name/);
    assert.match(imp.validateCustomerRow({ full_name: 'Ada' }).error, /missing required field: phone/);
    assert.match(imp.validateCustomerRow({ full_name: 'Ada', phone: '12345' }).error, /invalid phone number/);
    assert.match(imp.validateCustomerRow({ full_name: 'Ada', phone: '08031234567', email: 'nope' }).error, /invalid email/);
    const ok = imp.validateCustomerRow({ full_name: '  Ada Obi ', phone: '0803 123 4567', email: '' });
    assert.deepStrictEqual(ok.value, { full_name: 'Ada Obi', phone: '0803 123 4567', phone_normalized: '2348031234567', phone_status: 'valid_ng', email: null });
  });

  test('units: unit_number and price required, ₦/comma prices parse, block optional', () => {
    assert.match(imp.validateUnitRow({ list_price: '1000' }).error, /unit_number/);
    assert.match(imp.validateUnitRow({ unit_number: 'A1' }).error, /missing required field: price/);
    assert.match(imp.validateUnitRow({ unit_number: 'A1', list_price: 'call us' }).error, /invalid price/);
    assert.match(imp.validateUnitRow({ unit_number: 'A1', list_price: '-5' }).error, /invalid price/);
    assert.deepStrictEqual(imp.validateUnitRow({ unit_number: 'A1', block: ' C ', list_price: '₦45,000,000' }).value,
      { unit_number: 'A1', block: 'C', list_price: 45000000 });
    assert.strictEqual(imp.validateUnitRow({ unit_number: 'A1', list_price: '100' }).value.block, null);
  });

  test('validateRows skips invalid rows and duplicates (in the file and already existing), keeping 1-based row numbers', () => {
    const { valid, errors } = imp.validateRows('customers', [
      { full_name: 'Ada', phone: '08031234567' },
      { full_name: 'Bayo', phone: '+2348031234567' },   // same number as row 1
      { full_name: '', phone: '08039999999' },           // missing name
      { full_name: 'Chi', phone: '08051112222' },        // already a buyer
      { full_name: 'Dayo', phone: '08061234567' },
    ], new Set(['2348051112222']));
    assert.deepStrictEqual(valid.map((v) => v.full_name), ['Ada', 'Dayo']);
    assert.deepStrictEqual(errors.map((e) => e.row), [2, 3, 4]);
    assert.match(errors[0].error, /earlier row/);
    assert.match(errors[2].error, /already exists/);

    const units = imp.validateRows('units', [
      { unit_number: 'A1', list_price: '1' }, { unit_number: 'a1', list_price: '2' }, { unit_number: 'B2', list_price: '3' },
    ], new Set(['b2']));
    assert.strictEqual(units.valid.length, 1);
    assert.deepStrictEqual(units.errors.map((e) => e.row), [2, 3]);
  });

}

section('Error handler — dependency outages and oversized bodies');

{
  const { errorHandler, isUpstreamUnavailable } = require('../middleware/errorHandler');
  const fakeRes = () => {
    const res = { headersSent: false, headers: {} };
    res.status = (code) => { res.statusCode = code; return res; };
    res.json = (body) => { res.body = body; return res; };
    res.set = (k, v) => { res.headers[k] = v; return res; };
    return res;
  };
  const fakeReq = { method: 'POST', originalUrl: '/api/auth/register' };
  const quiet = (fn) => {
    const { error, warn } = console;
    console.error = () => {}; console.warn = () => {};
    try { return fn(); } finally { console.error = error; console.warn = warn; }
  };

  test('a thrown undici "fetch failed" is an upstream outage', () => {
    const err = new TypeError('fetch failed');
    err.cause = { code: 'ECONNREFUSED' };
    assert.strictEqual(isUpstreamUnavailable(err), true);
  });

  test("supabase-js's flattened 'TypeError: fetch failed' error object is an upstream outage", () => {
    assert.strictEqual(isUpstreamUnavailable({ message: 'TypeError: fetch failed', details: 'stack', hint: '', code: '' }), true);
  });

  test('a Supabase request timeout (AbortError), thrown or flattened, is an upstream outage', () => {
    const thrown = new Error('This operation was aborted'); thrown.name = 'AbortError';
    assert.strictEqual(isUpstreamUnavailable(thrown), true);
    assert.strictEqual(isUpstreamUnavailable({ message: 'AbortError: This operation was aborted', details: '', hint: '', code: '' }), true);
  });

  test('a real Postgres error, or one with a deliberate statusCode, is not', () => {
    assert.strictEqual(isUpstreamUnavailable({ message: 'duplicate key', code: '23505' }), false);
    assert.strictEqual(isUpstreamUnavailable(Object.assign(new Error('fetch failed'), { statusCode: 400 })), false);
    assert.strictEqual(isUpstreamUnavailable(new Error('something else')), false);
  });

  test('an upstream outage answers 503 with a stable message and Retry-After', () => {
    const res = fakeRes();
    quiet(() => errorHandler(new TypeError('fetch failed'), fakeReq, res, () => {}));
    assert.strictEqual(res.statusCode, 503);
    assert.strictEqual(res.headers['Retry-After'], '30');
    assert.ok(!/fetch failed/.test(res.body.error), 'raw driver text must not reach the user');
  });

  test("body-parser's entity.too.large answers 413 with actionable guidance", () => {
    const res = fakeRes();
    const err = Object.assign(new Error('request entity too large'), { type: 'entity.too.large', status: 413, limit: 2097152 });
    quiet(() => errorHandler(err, fakeReq, res, () => {}));
    assert.strictEqual(res.statusCode, 413);
    assert.ok(/6MB/.test(res.body.error));
  });
}

section('Upload content sniffing');

test('detectSignature reads the real format from the bytes, not the filename', () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]);
  const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0, 0, 0, 0]), Buffer.from('WEBP')]);
  const pdf = Buffer.from('%PDF-1.4\n%...');

  assert.strictEqual(detectSignature(png), 'image/png');
  assert.strictEqual(detectSignature(jpeg), 'image/jpeg');
  assert.strictEqual(detectSignature(webp), 'image/webp');
  assert.strictEqual(detectSignature(pdf), 'application/pdf');
});

test('detectSignature refuses a file whose bytes do not match any known format', () => {
  // The exact scenario the finding this fixes described: a caller can claim
  // any Content-Type on the wire, but the bytes of an HTML/script payload
  // (or anything else) never satisfy a real PNG/JPEG/WebP/PDF header.
  const html = Buffer.from('<html><script>alert(1)</script></html>');
  assert.strictEqual(detectSignature(html), null);
  assert.strictEqual(detectSignature(Buffer.alloc(0)), null);
});

// resolveBranding is the one async function in this offline-only suite, so it
// gets its own runner rather than forcing `test()` to support promises it
// otherwise never sees.
async function testAsync(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ok   ${name}`);
  } catch (err) {
    failures.push({ name, err });
    console.log(`  FAIL ${name}\n       ${err.message}`);
  }
}


// Runs `body` with the clock reading `instant` (and moving on from there), then puts the clock
// back. For tests with dated fixtures: the code under test asks what day it is, so without this
// they pass until the fixtures age out and then fail on a day nobody changed anything.
async function atClock(instant, body) {
  const Outer = global.Date;
  const offset = Outer.parse(instant) - Outer.now();
  global.Date = class extends Outer {
    constructor(...args) { if (args.length) super(...args); else super(Outer.now() + offset); }

    static now() { return Outer.now() + offset; }
  };
  try { return await body(); } finally { global.Date = Outer; }
}

const { fakeSupabaseStore, withFakeStore } = require('./support/fakeStore'); // the in-memory Supabase (shared with amounts.test.js)


async function runEscrowTests() {
  section('Escrow tracking — permissions, the hard rule, redaction, cascade (migrations/096)');
  const escrow = require('../services/escrowService');
  const { CHILDREN, softDelete, restore } = require('../services/softDelete');
  const { SOFT_DELETABLE } = require('../middleware/orgContext');
  const ORG = 'org-esc';

  test('escrow.manage is owner and sales director only', () => {
    assert.ok(canAccess('owner', 'escrow.manage'));
    assert.ok(canAccess('sales_director', 'escrow.manage'));
    for (const role of ['sales_rep', 'collections', 'documentation']) {
      assert.strictEqual(canAccess(role, 'escrow.manage'), false, role);
    }
  });

  test('every role can open escrow; collections views, documentation has no financial.view', () => {
    for (const role of ['owner', 'sales_director', 'sales_rep', 'collections', 'documentation']) {
      assert.ok(canAccess(role, 'escrow.read'), role);
    }
    assert.ok(canAccess('collections', 'financial.view'));
    assert.strictEqual(canAccess('documentation', 'financial.view'), false);
  });

  test('the hard rule: escrowService imports nothing that can move money or message anyone', () => {
    const source = require('fs').readFileSync(require.resolve('../services/escrowService'), 'utf8');
    const requires = [...source.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)].map((m) => m[1]);
    for (const banned of ['paystack', 'notification', 'whatsapp', 'campaign', 'portalNotification', 'push']) {
      assert.ok(!requires.some((r) => r.toLowerCase().includes(banned.toLowerCase())), `escrowService requires ${banned}: ${requires.join(', ')}`);
    }
    const routeSource = require('fs').readFileSync(require.resolve('../routes/escrow'), 'utf8');
    assert.ok(!/paystack|notificationService/i.test(routeSource.replace(/\/\/.*$/gm, '')), 'routes/escrow.js must not reach a money mover');
  });

  test('the disclaimer is the exact sentence every escrow screen shows', () => {
    assert.strictEqual(escrow.DISCLAIMER, 'Archta records this information only. It does not hold or move these funds.');
  });

  test('redactHolding leaves no naira figure anywhere for documentation', () => {
    const redacted = escrow.redactHolding({
      id: 'h1', amount_held: 5000000, released_total: 2000000, outstanding: 3000000, custodian_name: 'Adeyemi & Co',
      releases: [{ id: 'r1', amount: 2000000, recipient: 'Developer' }],
      payment: { id: 'p1', amount: 5000000, paid_at: '2026-01-01' },
    });
    assert.strictEqual(redacted.amount_held, null);
    assert.strictEqual(redacted.released_total, null);
    assert.strictEqual(redacted.outstanding, null);
    assert.strictEqual(redacted.releases[0].amount, null);
    assert.strictEqual(redacted.payment.amount, null);
    assert.strictEqual(redacted.custodian_name, 'Adeyemi & Co', 'non-money facts stay');
    assert.strictEqual(redacted.releases[0].recipient, 'Developer');
  });

  test('totals add held and released (voids already excluded by the database), outstanding is the difference', () => {
    assert.deepStrictEqual(escrow.totalsFor([
      { amount_held: '10000000.00', released_total: '4000000.00' },
      { amount_held: '2500000.50', released_total: '0' },
    ]), { count: 2, amount_held: 12500000.5, released: 4000000, outstanding: 8500000.5 });
  });

  test('the database refusing an over-release becomes a 409 a person can read', () => {
    const err = escrow.translateDbError({ message: 'ESCROW_RELEASE_EXCEEDS_HELD', detail: '10000000' });
    assert.strictEqual(err.statusCode, 409);
    assert.match(err.message, /past the amount held/);
    assert.strictEqual(escrow.translateDbError({ message: 'ESCROW_RELEASE_IMMUTABLE' }).statusCode, 409);
    const other = { message: 'connection reset' };
    assert.strictEqual(escrow.translateDbError(other), other, 'anything else propagates as itself');
  });

  test('amounts must be positive naira with at most two decimals', () => {
    assert.strictEqual(escrow.parseAmount('1500000.25'), 1500000.25);
    assert.throws(() => escrow.parseAmount(0), /greater than zero/);
    assert.throws(() => escrow.parseAmount(-5), /plain number/);
    assert.throws(() => escrow.parseAmount('1.234'), /2 decimal places/);
    assert.throws(() => escrow.parseAmount('5e26'), /plain number/);
  });

  test('soft-delete wiring: reservation → holding → releases and documents; all three live-filtered', () => {
    assert.ok(CHILDREN.re_reservations.some(([t, fk]) => t === 're_escrow_holdings' && fk === 'reservation_id'));
    assert.deepStrictEqual(CHILDREN.re_escrow_holdings,
      [['re_escrow_releases', 'holding_id'], ['re_escrow_documents', 'holding_id']]);
    for (const t of ['re_escrow_holdings', 're_escrow_releases', 're_escrow_documents']) assert.ok(SOFT_DELETABLE.has(t), t);
  });

  const seed = () => ({
    re_reservations: [
      { id: 'res-mine', organization_id: ORG, sales_rep_id: 'rep-me', status: 'confirmed', unit_id: null, deleted_at: null },
      { id: 'res-other', organization_id: ORG, sales_rep_id: 'rep-other', status: 'confirmed', unit_id: null, deleted_at: null },
    ],
    re_sales_reps: [
      { id: 'rep-me', organization_id: ORG, user_id: 'u-rep', deleted_at: null },
      { id: 'rep-other', organization_id: ORG, user_id: 'u-other', deleted_at: null },
    ],
    re_escrow_holdings: [
      { id: 'h-mine', organization_id: ORG, reservation_id: 'res-mine', custodian_name: 'A Chambers', amount_held: 1000000,
        released_total: 400000, status: 'partially_released', received_on: '2026-01-01', deleted_at: null,
        re_reservations: { id: 'res-mine', sales_rep_id: 'rep-me', status: 'confirmed' } },
      { id: 'h-other', organization_id: ORG, reservation_id: 'res-other', custodian_name: 'B Chambers', amount_held: 3000000,
        released_total: 0, status: 'held', received_on: '2026-01-02', deleted_at: null,
        re_reservations: { id: 'res-other', sales_rep_id: 'rep-other', status: 'confirmed' } },
    ],
    re_escrow_releases: [
      { id: 'rel-1', organization_id: ORG, holding_id: 'h-mine', amount: 400000, recipient: 'Developer', voided_at: null, deleted_at: null },
    ],
    re_escrow_documents: [
      { id: 'doc-1', organization_id: ORG, holding_id: 'h-mine', storage_path: 'x/y.pdf', doc_kind: 'custodian_confirmation', deleted_at: null },
    ],
  });
  const reqAs = (role, userId = 'u-1') => ({
    orgId: ORG, orgRole: role, userId, user: { email: `${role}@example.test` }, headers: {}, ip: '127.0.0.1',
  });

  await testAsync('a sales rep lists only holdings on their own reservations (via re_sales_reps, not users)', async () => {
    const result = await withFakeStore(seed(), () => escrow.listHoldings(reqAs('sales_rep', 'u-rep')));
    assert.deepStrictEqual(result.holdings.map((h) => h.id), ['h-mine']);
  });

  await testAsync('a sales rep with no re_sales_reps row sees nothing, not everything', async () => {
    const result = await withFakeStore(seed(), () => escrow.listHoldings(reqAs('sales_rep', 'u-untagged')));
    assert.deepStrictEqual(result.holdings, []);
  });

  await testAsync('a sales rep opening another rep\'s holding gets a 404', async () => {
    await assert.rejects(
      withFakeStore(seed(), () => escrow.getHolding(reqAs('sales_rep', 'u-rep'), 'h-other')),
      (err) => err.statusCode === 404);
  });

  await testAsync('collections lists every holding with figures and totals', async () => {
    const result = await withFakeStore(seed(), () => escrow.listHoldings(reqAs('collections')));
    assert.strictEqual(result.holdings.length, 2);
    assert.deepStrictEqual(result.totals, { count: 2, amount_held: 4000000, released: 400000, outstanding: 3600000 });
    assert.strictEqual(result.disclaimer, escrow.DISCLAIMER);
  });

  await testAsync('documentation sees every holding but no naira figure, list or detail, and cannot download files', async () => {
    const db = seed();
    const list = await withFakeStore(db, () => escrow.listHoldings(reqAs('documentation')));
    assert.strictEqual(list.totals, null);
    for (const h of list.holdings) {
      assert.strictEqual(h.amount_held, null);
      assert.strictEqual(h.released_total, null);
      assert.strictEqual(h.outstanding, null);
    }
    const detail = await withFakeStore(db, () => escrow.getHolding(reqAs('documentation'), 'h-mine'));
    assert.strictEqual(detail.holding.amount_held, null);
    assert.ok(detail.holding.releases.every((r) => r.amount === null));
    assert.strictEqual(detail.can_download_documents, false);
    const json = JSON.stringify(detail);
    assert.ok(!json.includes('1000000') && !json.includes('400000'), 'no figure survives anywhere in the payload');
    await assert.rejects(
      withFakeStore(db, () => escrow.documentDownloadUrl(reqAs('documentation'), 'h-mine', 'doc-1')),
      (err) => err.statusCode === 403);
    const summary = await withFakeStore(db, () => escrow.summaryForReservations(reqAs('documentation'), ['res-mine']));
    assert.strictEqual(summary[0].amount_held, null);
  });

  await testAsync('voiding a release needs a reason, stamps it, and cannot be repeated', async () => {
    const db = seed();
    await assert.rejects(
      withFakeStore(db, () => escrow.voidRelease(reqAs('owner'), 'h-mine', 'rel-1', '  ')),
      (err) => err.statusCode === 400);
    const voided = await withFakeStore(db, () => escrow.voidRelease(reqAs('owner', 'u-owner'), 'h-mine', 'rel-1', 'entered twice'));
    assert.ok(voided.voided_at);
    assert.strictEqual(voided.void_reason, 'entered twice');
    assert.strictEqual(voided.voided_by, 'u-owner');
    assert.strictEqual(db.re_escrow_releases[0].amount, 400000, 'the release row keeps its amount — voided, not erased');
    await assert.rejects(
      withFakeStore(db, () => escrow.voidRelease(reqAs('owner'), 'h-mine', 'rel-1', 'again')),
      (err) => err.statusCode === 409);
  });

  await testAsync('a release on another org\'s holding is a 404, not a write', async () => {
    const db = seed();
    await assert.rejects(
      withFakeStore(db, () => escrow.recordRelease({ ...reqAs('owner'), orgId: 'org-else' }, 'h-mine',
        { amount: 1, released_on: '2026-02-01', recipient: 'X' })),
      (err) => err.statusCode === 404);
    assert.strictEqual(db.re_escrow_releases.length, 1);
  });

  await testAsync('deleting a reservation soft-deletes its holding, releases and documents; restore brings all back', async () => {
    const db = seed();
    const req = reqAs('owner', 'u-owner');
    await withFakeStore(db, () => softDelete(req, 're_reservations', 'res-mine'));
    const stamp = db.re_reservations.find((r) => r.id === 'res-mine').deleted_at;
    assert.ok(stamp);
    assert.strictEqual(db.re_escrow_holdings.find((h) => h.id === 'h-mine').deleted_at, stamp);
    assert.strictEqual(db.re_escrow_releases[0].deleted_at, stamp);
    assert.strictEqual(db.re_escrow_documents[0].deleted_at, stamp);
    assert.strictEqual(db.re_escrow_holdings.find((h) => h.id === 'h-other').deleted_at, null, 'other holdings untouched');

    await withFakeStore(db, () => restore(req, 're_reservations', 'res-mine'));
    assert.strictEqual(db.re_escrow_holdings.find((h) => h.id === 'h-mine').deleted_at, null);
    assert.strictEqual(db.re_escrow_releases[0].deleted_at, null);
    assert.strictEqual(db.re_escrow_documents[0].deleted_at, null);
  });
}

async function runBranchManagerTests() {
  section('RBAC — branch manager (migrations/097)');
  const perms = require('../services/permissions');
  const { can } = require('../middleware/rbac');
  const FIVE = ['owner', 'sales_director', 'sales_rep', 'collections', 'documentation'];
  const allOn = Object.fromEntries(Object.keys(perms.BRANCH_MANAGER_TOGGLES).map((k) => [k, true]));
  const allOff = Object.fromEntries(Object.keys(perms.BRANCH_MANAGER_TOGGLES).map((k) => [k, false]));
  const TOGGLE_SETS = [null, {}, allOn, allOff, { reporting: true, escrow: true }, { bogus: true, sales: 'yes' }];
  const reqAs = (role, branchPermissions) => ({ orgRole: role, orgBranchPermissions: branchPermissions });

  test('existing roles are untouched: can(req) equals canAccess(role) for every action, whatever toggles are present', () => {
    for (const role of [...FIVE, null, 'super-admin']) {
      for (const action of Object.keys(perms.PERMISSIONS)) {
        const expected = perms.PERMISSIONS[action].includes(perms.normalizeRole(role));
        for (const toggles of TOGGLE_SETS) {
          assert.strictEqual(can(reqAs(role, toggles), action), expected, `${role}/${action}/${JSON.stringify(toggles)}`);
        }
      }
    }
  });

  test('branch_manager is a recognised role, not read as a Sales Executive', () => {
    assert.strictEqual(perms.normalizeRole('branch_manager'), 'branch_manager');
    assert.strictEqual(perms.ROLE_LABELS.branch_manager, 'Branch Manager');
  });

  test('branch manager defaults: runs the branch book, sells and collects; nothing else switched on', () => {
    const bm = (action) => perms.canAccess('branch_manager', action, null);
    for (const a of ['dashboard.read', 'customers.readAll', 'reservations.read', 'payments.read', 'financial.view',
      'team.invite', 'team.manageMembers', 'escrow.read', 'customers.create', 'reservations.create', 'payments.record', 'promises.write']) {
      assert.ok(bm(a), `allowed by default: ${a}`);
    }
    for (const a of ['inventory.write', 'documents.generate', 'reports.collections', 'reports.export', 'brief.read',
      'commissions.readAll', 'commissions.approve', 'payments.void', 'reservations.restructure', 'escrow.manage', 'audit.read']) {
      assert.strictEqual(bm(a), false, `off by default: ${a}`);
    }
  });

  test('each toggle grants exactly its own actions, and switching one off removes them', () => {
    for (const [key, toggle] of Object.entries(perms.BRANCH_MANAGER_TOGGLES)) {
      for (const action of toggle.actions) {
        assert.ok(perms.canAccess('branch_manager', action, { ...allOff, [key]: true }), `${key} grants ${action}`);
        const inBase = perms.BRANCH_MANAGER_BASE.includes(action);
        assert.strictEqual(perms.canAccess('branch_manager', action, allOff), inBase, `${key} off removes ${action}`);
      }
    }
  });

  test('no toggle combination can grant group-level, organisation-wide, provider-key or owner-only access', () => {
    const neverEver = ['group.manage', 'settings.read', 'settings.write', 'settings.transferOwner', 'settings.backup',
      'reports.investor', 'reports.forecast', 'reports.reconciliation', 'analytics.outcomes', 'analytics.developerDna',
      'payments.waive', 'recycle.delete', 'recycle.restore', 'workspace.delete', 'approvals.view', 'ai.ask',
      'campaigns.send', 'imports.write', 'audit.export', 'commissions.markPaid', 'financing.manage', 'legal.manage',
      'analytics.decisionLedger', 'ai.feedbackSummary', 'erasure.review'];
    for (const toggles of TOGGLE_SETS) {
      for (const a of neverEver) assert.strictEqual(perms.canAccess('branch_manager', a, toggles), false, `${a} with ${JSON.stringify(toggles)}`);
    }
    // And structurally: every owner-only action is in NEVER, and nothing in
    // base or any toggle is.
    for (const a of Object.keys(perms.PERMISSIONS).filter((x) => perms.PERMISSIONS[x].join() === 'owner')) {
      assert.ok(perms.BRANCH_MANAGER_NEVER.has(a), `owner-only ${a} is in BRANCH_MANAGER_NEVER`);
    }
    const reachable = [...perms.BRANCH_MANAGER_BASE, ...Object.values(perms.BRANCH_MANAGER_TOGGLES).flatMap((t) => t.actions)];
    for (const a of reachable) assert.ok(!perms.BRANCH_MANAGER_NEVER.has(a), a);
  });

  test('stored toggles: unknown keys and non-booleans fall back to defaults; the editor rejects them outright', () => {
    const resolved = perms.resolveBranchToggles({ bogus: true, sales: 'yes', reporting: true });
    assert.strictEqual(resolved.bogus, undefined);
    assert.strictEqual(resolved.sales, true, 'non-boolean ignored → default');
    assert.strictEqual(resolved.reporting, true);
    assert.deepStrictEqual(perms.resolveBranchToggles(['reporting']), perms.resolveBranchToggles({}));
    assert.ok(perms.validateBranchToggles({ group_dashboard: true }).error);
    assert.ok(perms.validateBranchToggles({ reporting: 'true' }).error);
    assert.ok(perms.validateBranchToggles(null).error);
    assert.deepStrictEqual(perms.validateBranchToggles({ reporting: true, sales: false }).value, { reporting: true, sales: false });
  });

  test('actionsFor(branch_manager, toggles) agrees with canAccess for every action and toggle set', () => {
    for (const toggles of TOGGLE_SETS) {
      const actions = perms.actionsFor('branch_manager', toggles);
      for (const a of Object.keys(perms.PERMISSIONS)) {
        assert.strictEqual(actions.includes(a), perms.canAccess('branch_manager', a, toggles), `${a}/${JSON.stringify(toggles)}`);
      }
    }
  });

  test('who can invite whom: only the owner appoints a branch manager; a branch manager invites only the three operational roles', () => {
    assert.ok(perms.canInviteRole('owner', 'branch_manager'));
    assert.strictEqual(perms.canInviteRole('sales_director', 'branch_manager'), false);
    for (const r of ['sales_rep', 'collections', 'documentation']) {
      assert.ok(perms.canInviteRole('branch_manager', r), `branch_manager → ${r}`);
      assert.strictEqual(perms.canInviteRole(r, 'branch_manager'), false, `${r} → branch_manager`);
    }
    assert.strictEqual(perms.canInviteRole('branch_manager', 'branch_manager'), false);
    assert.strictEqual(perms.canInviteRole('branch_manager', 'sales_director'), false);
    assert.strictEqual(perms.canInviteRole('branch_manager', 'owner'), false);
    // Toggles change nothing here — team.invite is base, the target rule is fixed.
    assert.strictEqual(perms.canInviteRole('branch_manager', 'sales_director'), false);
  });

  test('PATCH /team/:id guard: a sales director can no longer remove or demote an owner (the closed gap)', () => {
    assert.ok(perms.memberChangeRefusal('sales_director', 'owner', { status: 'removed' }));
    assert.ok(perms.memberChangeRefusal('sales_director', 'owner', { role: 'sales_rep' }));
    assert.match(perms.memberChangeRefusal('sales_director', 'owner', { status: 'removed' }), /Only the workspace owner/);
  });

  test('PATCH /team/:id guard: unchanged for directors; branch managers cannot touch owner, director or peer rows', () => {
    // Pre-existing rule, same answers as before.
    assert.ok(perms.memberChangeRefusal('sales_director', 'sales_director', { status: 'removed' }));
    assert.ok(perms.memberChangeRefusal('sales_director', 'sales_director', { role: 'sales_rep' }));
    assert.strictEqual(perms.memberChangeRefusal('sales_director', 'sales_rep', { status: 'removed' }), null);
    assert.strictEqual(perms.memberChangeRefusal('sales_director', 'collections', { role: 'documentation' }), null);
    assert.strictEqual(perms.memberChangeRefusal('owner', 'sales_director', { status: 'removed' }), null);
    assert.strictEqual(perms.memberChangeRefusal('owner', 'owner', { role: 'sales_director' }), null, 'last-owner rule stays in the route');
    // Not a change at all.
    assert.strictEqual(perms.memberChangeRefusal('sales_director', 'owner', { role: 'owner' }), null);
    assert.strictEqual(perms.memberChangeRefusal('sales_director', 'owner', { status: 'active' }), null);
    // Branch manager.
    for (const target of ['owner', 'sales_director', 'branch_manager']) {
      assert.ok(perms.memberChangeRefusal('branch_manager', target, { status: 'removed' }), `bm removes ${target}`);
      assert.ok(perms.memberChangeRefusal('sales_director', target, { status: 'removed' }), `director removes ${target}`);
    }
    assert.strictEqual(perms.memberChangeRefusal('branch_manager', 'sales_rep', { status: 'removed' }), null);
    assert.ok(perms.memberChangeRefusal('owner', 'branch_manager', { status: 'removed' }) === null);
  });

  test('a branch manager\'s 403 names the toggle the owner would have to switch on', () => {
    assert.match(perms.denialMessage('branch_manager', 'reports.export'), /Branch reporting/);
    assert.doesNotMatch(perms.denialMessage('branch_manager', 'settings.write'), /switches on/);
  });

  // ── Cross-branch and group-level denial, through the real code paths ─────
  const { authenticate } = require('../middleware/auth');
  const { orgContext } = require('../middleware/orgContext');

  function fakeAuthDb({ memberships, missingColumn = false }) {
    const original = supabaseAdmin.from;
    supabaseAdmin.from = (table) => {
      if (table === 'users') {
        return { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { token_version: 0, email_verified_at: '2026-01-01' }, error: null }) }) }) };
      }
      if (table === 'team_members') {
        return {
          select: (cols) => ({
            eq: () => ({
              eq: () => ({
                order: async () => (missingColumn && cols.includes('branch_permissions')
                  ? { data: null, error: { code: '42703', message: 'column team_members.branch_permissions does not exist' } }
                  : { data: memberships.map((m) => (cols.includes('branch_permissions') ? m : { team_id: m.team_id, role: m.role })), error: null }),
              }),
            }),
          }),
        };
      }
      if (table === 're_sessions') {
        return {
          select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }),
          upsert: () => Promise.resolve({ data: null, error: null }),
        };
      }
      return original(table);
    };
    return () => { supabaseAdmin.from = original; };
  }

  async function authAs(memberships, headerWorkspace, opts = {}) {
    const token = jwt.sign({ id: 'bm-user', tv: 0 }, env.jwt.secret, { algorithm: 'HS256' });
    const req = { headers: { authorization: `Bearer ${token}`, ...(headerWorkspace ? { 'x-workspace-id': headerWorkspace } : {}) } };
    const res = { status() { return this; }, json() { return this; } };
    const restore = fakeAuthDb({ memberships, ...opts });
    try {
      let ok = false;
      await authenticate(req, res, () => { ok = true; });
      assert.ok(ok, 'authenticated');
      orgContext(req, res, () => {});
      return req;
    } finally { restore(); }
  }

  const BRANCH_A = '11111111-aaaa-4aaa-8aaa-111111111111';
  const BRANCH_B = '22222222-bbbb-4bbb-8bbb-222222222222';
  const bmRow = { team_id: BRANCH_A, role: 'branch_manager', branch_permissions: { reporting: true } };

  await testAsync('cross-branch: naming another branch in X-Workspace-Id is ignored — the request stays in the manager\'s own branch', async () => {
    const req = await authAs([bmRow], BRANCH_B);
    assert.strictEqual(req.orgId, BRANCH_A);
    assert.strictEqual(req.orgRole, 'branch_manager');
    assert.ok(can(req, 'reports.export'), 'own toggles applied');
  });

  await testAsync('a person in two branches gets each branch\'s own role and toggles, never a mix', async () => {
    const both = [bmRow, { team_id: BRANCH_B, role: 'sales_rep', branch_permissions: { reporting: true } }];
    const inB = await authAs(both, BRANCH_B);
    assert.strictEqual(inB.orgId, BRANCH_B);
    assert.strictEqual(inB.orgRole, 'sales_rep');
    assert.strictEqual(can(inB, 'reports.export'), false, 'branch A\'s toggles do not follow them into branch B');
    const inA = await authAs(both, BRANCH_A);
    assert.ok(can(inA, 'reports.export'));
  });

  await testAsync('before migration 097 is applied, team members still resolve to their team (no fall-through to solo owner)', async () => {
    const req = await authAs([{ team_id: BRANCH_A, role: 'sales_director' }], null, { missingColumn: true });
    assert.strictEqual(req.orgId, BRANCH_A);
    assert.strictEqual(req.orgRole, 'sales_director');
  });

  await testAsync('group-level: a branch manager gets no group dashboard and cannot manage the group', async () => {
    const group = require('../services/groupService');
    const dashboard = await withFakeStore({
      parent_organizations: [{ id: 'grp-1', owner_id: 'md-user', name: 'Group' }],
      teams: [{ id: BRANCH_A, parent_organization_id: 'grp-1', name: 'Branch A' }],
      re_branch_access_grants: [],
    }, () => group.getDashboard('bm-user'));
    assert.strictEqual(dashboard, null);
    for (const toggles of TOGGLE_SETS) assert.strictEqual(perms.canAccess('branch_manager', 'group.manage', toggles), false);
    await assert.rejects(
      withFakeStore({
        parent_organizations: [{ id: 'grp-1', owner_id: 'md-user' }],
        teams: [{ id: BRANCH_B, parent_organization_id: 'grp-1', name: 'Branch B' }],
      }, () => group.assertOwnsBranch('bm-user', BRANCH_B)),
      (err) => err.statusCode === 404);
  });

  await testAsync('group owner configures toggles only for a branch_manager row in that exact branch, whitelist-validated', async () => {
    const group = require('../services/groupService');
    const db = {
      team_members: [
        { id: 'm-bm', team_id: BRANCH_A, role: 'branch_manager', branch_permissions: {} },
        { id: 'm-rep', team_id: BRANCH_A, role: 'sales_rep', branch_permissions: {} },
        { id: 'm-other', team_id: BRANCH_B, role: 'branch_manager', branch_permissions: {} },
      ],
    };
    const ok = await withFakeStore(db, () => group.setBranchManagerPermissions(BRANCH_A, 'm-bm', { reporting: true }));
    assert.deepStrictEqual(db.team_members[0].branch_permissions, { reporting: true });
    assert.ok(ok.permissions.find((p) => p.key === 'reporting').enabled);
    await assert.rejects(withFakeStore(db, () => group.setBranchManagerPermissions(BRANCH_A, 'm-rep', { reporting: true })), (e) => e.statusCode === 404);
    await assert.rejects(withFakeStore(db, () => group.setBranchManagerPermissions(BRANCH_A, 'm-other', { reporting: true })), (e) => e.statusCode === 404,
      'a manager in another branch cannot be reached through this branch');
    await assert.rejects(withFakeStore(db, () => group.setBranchManagerPermissions(BRANCH_A, 'm-bm', { settings: true })), (e) => e.statusCode === 400);
    assert.deepStrictEqual(db.team_members[2].branch_permissions, {});
  });

  await testAsync('invites: a Branch Manager only into a group branch; a director cannot appoint one; a manager cannot appoint a director', async () => {
    const invites = require('../services/inviteService');
    const base = { inviterUserId: 'u', inviterEmail: 'owner@example.test', email: 'new@example.test', teamName: 'T' };
    const db = { teams: [{ id: 'standalone', parent_organization_id: null }, { id: BRANCH_A, parent_organization_id: 'grp-1' }], users: [], team_members: [] };
    await assert.rejects(withFakeStore(db, () => invites.createInvite({ ...base, orgId: 'standalone', inviterRole: 'owner', role: 'branch_manager' })),
      (e) => e.statusCode === 400 && /branch of a group/.test(e.message));
    await assert.rejects(withFakeStore(db, () => invites.createInvite({ ...base, orgId: BRANCH_A, inviterRole: 'sales_director', role: 'branch_manager' })),
      (e) => e.statusCode === 403);
    await assert.rejects(withFakeStore(db, () => invites.createInvite({ ...base, orgId: BRANCH_A, inviterRole: 'branch_manager', role: 'sales_director' })),
      (e) => e.statusCode === 403);
    await assert.rejects(withFakeStore(db, () => invites.createInvite({ ...base, orgId: BRANCH_A, inviterRole: 'branch_manager', role: 'branch_manager' })),
      (e) => e.statusCode === 403);
    assert.strictEqual(db.team_members.length, 0, 'no refused invite wrote a row');
  });
}

async function runImportPagingTests() {
  section('CSV import wizard — duplicate lookup reads every page (MW-1)');
  const imp = require('../services/simpleImportService');
  await testAsync('fetchAllPages reads past the 1,000-row page cap', async () => {
    const all = Array.from({ length: 2345 }, (_, i) => i);
    const got = await imp.fetchAllPages(async (from, to) => ({ data: all.slice(from, to + 1), error: null }));
    assert.strictEqual(got.length, 2345);
  });
}

async function runPaymentEdgeCaseTests() {
  section('Money — naira to kobo (TESTS-1)');
  const { toKobo, toNaira } = require('../utils/money');

  test('the four reference values convert exactly', () => {
    assert.strictEqual(toKobo(1500.00), 150000);
    assert.strictEqual(toKobo(1500.01), 150001);
    assert.strictEqual(toKobo(0.10), 10);
    assert.strictEqual(toKobo(999.99), 99999);
  });

  // The four values above happen to multiply cleanly in IEEE-754, so
  // Math.floor and truncation would pass them too. These do not: each is a
  // hair under the integer (0.29 * 100 = 28.999999999999996), so only
  // Math.round lands on the right kobo. This is what actually pins Math.round.
  test('values that drift below the integer still round to the right kobo (Math.round, not floor/trunc)', () => {
    const drifting = [[0.29, 29], [1.15, 115], [4.35, 435], [19.99, 1999]];
    for (const [naira, kobo] of drifting) {
      assert.notStrictEqual(Math.floor(naira * 100), kobo, `${naira}: precondition — floor must get this wrong`);
      assert.notStrictEqual(Math.trunc(naira * 100), kobo, `${naira}: precondition — trunc must get this wrong`);
      assert.strictEqual(toKobo(naira), kobo, `${naira} → ${kobo}`);
    }
  });

  test('numeric strings (as Postgres numeric arrives over PostgREST) convert the same way', () => {
    assert.strictEqual(toKobo('1500.01'), 150001);
    assert.strictEqual(toKobo('0.29'), 29);
  });

  test('outstanding computed in kobo is exact — the F-011 pre-fill that failed step="0.01"', () => {
    // ₦2,083,333.33 due (₦25m over 12), ₦1,000,000.11 paid so far.
    assert.strictEqual(2083333.33 - 1000000.11, 1083333.2200000002, 'precondition — float subtraction drifts');
    const outstanding = toNaira(toKobo(2083333.33) - toKobo(1000000.11));
    assert.strictEqual(outstanding, 1083333.22);
    assert.strictEqual(toKobo(outstanding) % 1, 0, 'a whole number of kobo, so it satisfies step="0.01"');
  });

  section('Payments — a reused reference is a 409, not a 500 (TESTS-1)');

  await testAsync('POSTing the same reference twice: first 201, second 409 with a readable message', async () => {
    const db = {
      re_installment_schedule: [
        { id: 'sch-1', organization_id: PAY_ORG, plan_id: 'plan-1', amount_due: 500000, status: 'pending', due_date: '2026-12-01', re_installment_plans: { status: 'active' }, deleted_at: null },
        { id: 'sch-2', organization_id: PAY_ORG, plan_id: 'plan-1', amount_due: 500000, status: 'pending', due_date: '2027-01-01', re_installment_plans: { status: 'active' }, deleted_at: null },
      ],
      re_payments: [],
    };
    // uniq_re_payments_paystack_reference (migrations/005): live rows only.
    const uniques = { re_payments: [['paystack_reference']] };
    await withPaymentsApp(db, uniques, async (post, quietly) => {
      const first = await post('/payments/sch-1/record', { amount: 500000, method: 'bank_transfer', reference: 'GTB-TELLER-0042' });
      assert.strictEqual(first.status, 201, `first call: ${JSON.stringify(first.body)}`);

      // A different installment, so the 409 can only come from the
      // reference — not from the possible-duplicate amount check.
      const second = await quietly(() => post('/payments/sch-2/record', { amount: 500000, method: 'bank_transfer', reference: 'GTB-TELLER-0042' }));
      assert.strictEqual(second.status, 409, `second call: ${second.status} ${JSON.stringify(second.body)}`);
      assert.match(second.body.error, /GTB-TELLER-0042/, 'names the reference');
      assert.match(second.body.error, /already recorded/i, 'says what is wrong in plain words');
      assert.doesNotMatch(second.body.error, /23505|constraint|duplicate key/i, 'no database internals');
      assert.strictEqual(db.re_payments.length, 1, 'no second payment row');
    });
  });

  section('Payments — amount must be positive and within the reservation balance');

  // Plan of three ₦500,000 installments: #1 part-paid ₦250,000 (plus a
  // VOIDED ₦400,000 that must not count), #2 untouched, #3 waived (must not
  // count as owed). Balance = 250,000 + 500,000 = ₦750,000.
  const balanceDb = () => ({
    re_installment_schedule: [
      { id: 'b-1', organization_id: PAY_ORG, plan_id: 'plan-b', amount_due: 500000, status: 'pending', re_installment_plans: { status: 'active' }, deleted_at: null },
      { id: 'b-2', organization_id: PAY_ORG, plan_id: 'plan-b', amount_due: 500000, status: 'pending', re_installment_plans: { status: 'active' }, deleted_at: null },
      { id: 'b-3', organization_id: PAY_ORG, plan_id: 'plan-b', amount_due: 500000, status: 'waived', re_installment_plans: { status: 'active' }, deleted_at: null },
      // Another reservation's plan in the same org: must not count either.
      { id: 'x-1', organization_id: PAY_ORG, plan_id: 'plan-x', amount_due: 9000000, status: 'pending', re_installment_plans: { status: 'active' }, deleted_at: null },
    ],
    re_payments: [
      { id: 'p-1', organization_id: PAY_ORG, schedule_id: 'b-1', amount: 250000, voided_at: null, deleted_at: null },
      { id: 'p-void', organization_id: PAY_ORG, schedule_id: 'b-1', amount: 400000, voided_at: '2026-12-01T00:00:00Z', deleted_at: null },
    ],
  });

  await testAsync('more than the reservation balance is a 400 naming the balance, and nothing is written', async () => {
    const db = balanceDb();
    await withPaymentsApp(db, {}, async (post) => {
      const r = await post('/payments/b-2/record', { amount: 750000.01, method: 'bank_transfer' });
      assert.strictEqual(r.status, 400, JSON.stringify(r.body));
      assert.deepStrictEqual(r.body, { error: 'Amount exceeds outstanding balance of ₦750,000.00' });
      assert.strictEqual(db.re_payments.length, 2, 'no payment row written');
    });
  });

  await testAsync('the 5e+27 amount seen in BROWSER-TEST-1 is refused at the route, before the database function', async () => {
    const db = balanceDb();
    const rpcCalls = [];
    await withPaymentsApp(db, {}, async (post) => {
      // as a JSON number (what 5e27 is) and as the text a type="number" field hands over
      for (const amount of [5e27, '5e27', '5e26', '5E+26']) {
        const r = await post('/payments/b-1/record', { amount, method: 'bank_transfer' });
        assert.strictEqual(r.status, 400, JSON.stringify(amount));
        assert.strictEqual(r.body.code, 'INVALID_AMOUNT');
        assert.match(r.body.error, /^Amount must be a plain number of naira/);
        assert.match(r.body.error, /Enter an amount like 250000 or 250000\.50\.$/);
      }
      assert.strictEqual(rpcCalls.length, 0, 're_record_manual_payment was never called (its bigint cast is not reachable)');
      assert.strictEqual(db.re_payments.length, 2, 'nothing written');
    }, { rpcCalls });
  });

  await testAsync('exactly the balance is accepted — overpaying one installment up to the reservation total still works', async () => {
    const db = balanceDb();
    await withPaymentsApp(db, {}, async (post) => {
      // b-2 owes 500,000; paying 750,000 overpays it by 250,000 (a credit
      // to reallocate), but does not exceed what the buyer owes overall.
      const r = await post('/payments/b-2/record', { amount: 750000, method: 'bank_transfer' });
      assert.strictEqual(r.status, 201, JSON.stringify(r.body));
      assert.strictEqual(Number(r.body.overpayment), 250000);
    });
  });

  await testAsync('zero, negative and non-numeric amounts are a 400, and nothing is written', async () => {
    const db = balanceDb();
    await withPaymentsApp(db, {}, async (post) => {
      for (const amount of [0, -5, 'abc', '']) {
        const r = await post('/payments/b-2/record', { amount, method: 'bank_transfer' });
        assert.strictEqual(r.status, 400, `amount ${JSON.stringify(amount)} → ${r.status}`);
        assert.strictEqual(r.body.code, 'INVALID_AMOUNT');
        assert.match(r.body.error, amount === 0 ? /^Amount must be greater than zero\./ : amount === '' ? /^Amount is required\./ : /^Amount must be a plain number of naira/);
      }
      assert.strictEqual(db.re_payments.length, 2);
    });
  });

  await testAsync('with nothing left owing, the 400 says the installment is already fully paid (PAYMENT-CLARITY)', async () => {
    for (const rpc of ['model', 'missing']) {
      const db = {
        re_installment_schedule: [
          { id: 'f-1', organization_id: PAY_ORG, plan_id: 'plan-f', amount_due: 500000, status: 'paid', re_installment_plans: { status: 'active' }, deleted_at: null },
        ],
        re_payments: [
          { id: 'fp-1', organization_id: PAY_ORG, schedule_id: 'f-1', amount: 500000, voided_at: null, deleted_at: null },
        ],
      };
      await withPaymentsApp(db, {}, async (post) => {
        const r = await post('/payments/f-1/record', { amount: 1, method: 'bank_transfer' });
        assert.strictEqual(r.status, 400, `${rpc}: ${JSON.stringify(r.body)}`);
        assert.deepStrictEqual(r.body, { error: 'This installment is already fully paid.' }, rpc);
        assert.strictEqual(db.re_payments.length, 1, `${rpc}: nothing written`);
      }, { rpc });
    }
  });

  section('Payments — balance check and insert are one locked database call (PAYMENT-RACE)');

  await testAsync('recording goes through re_record_manual_payment, not a separate check-then-insert', async () => {
    const db = balanceDb();
    const rpcCalls = [];
    await withPaymentsApp(db, {}, async (post) => {
      const r = await post('/payments/b-2/record', { amount: 100000, method: 'bank_transfer' });
      assert.strictEqual(r.status, 201, JSON.stringify(r.body));
    }, { rpcCalls });
    assert.deepStrictEqual(rpcCalls, ['re_record_manual_payment']);
  });

  await testAsync('without migration 094 (PGRST202) it falls back: same 400, same 201, same overpayment', async () => {
    const db = balanceDb();
    await withPaymentsApp(db, {}, async (post) => {
      const over = await post('/payments/b-2/record', { amount: 750000.01, method: 'bank_transfer' });
      assert.strictEqual(over.status, 400, JSON.stringify(over.body));
      assert.deepStrictEqual(over.body, { error: 'Amount exceeds outstanding balance of ₦750,000.00' });
      assert.strictEqual(db.re_payments.length, 2, 'no payment row written');

      const ok = await post('/payments/b-2/record', { amount: 750000, method: 'bank_transfer' });
      assert.strictEqual(ok.status, 201, JSON.stringify(ok.body));
      assert.strictEqual(Number(ok.body.overpayment), 250000);
      assert.strictEqual(db.re_payments.length, 3);
    }, { rpc: 'missing' });
  });
}

// The real payments router over HTTP, against the in-memory store, as the
// owner of PAY_ORG. onPaymentRecorded is stubbed and fetch is disabled:
// the real one sends receipts/emails/SMS, and env.js loads .env, so real
// provider keys may be present in this process. payments.js destructures
// onPaymentRecorded at require time, hence the fresh require.
const PAY_ORG = 'org-pay';
// A JS model of re_record_manual_payment (migrations/094) over the same
// in-memory tables: same balance rule, same overpayment, same error
// strings, and the insert goes through the fake store so 23505 emulation
// still applies. The real function — lock included — is exercised against
// Postgres by test:schema and, concurrently, by `npm run e2e:race`.
// `missing` answers as PostgREST does for a database without 094 (PGRST202).
function fakePaymentRpc(db, uniques, mode, calls) {
  const kobo = (n) => Math.round(Number(n || 0) * 100);
  return async function rpc(name, args) {
    calls.push(name);
    if (mode === 'missing' || name !== 're_record_manual_payment') {
      return { data: null, error: { code: 'PGRST202', message: `Could not find the function public.${name}` } };
    }
    const live = (r) => !r.deleted_at;
    const paidOn = (id) => (db.re_payments || [])
      .filter((p) => p.schedule_id === id && !p.voided_at && live(p))
      .reduce((s, p) => s + kobo(p.amount), 0);
    if (!(Number(args.p_amount) > 0)) return { data: null, error: { code: 'P0001', message: 'AMOUNT_NOT_POSITIVE' } };
    const sched = (db.re_installment_schedule || []).find((r) => r.id === args.p_schedule_id && r.organization_id === args.p_org_id && live(r));
    if (!sched) return { data: null, error: { code: 'P0002', message: 'INSTALLMENT_NOT_FOUND' } };
    const balance = db.re_installment_schedule
      .filter((r) => r.organization_id === args.p_org_id && r.plan_id === sched.plan_id && r.status !== 'waived' && live(r))
      .reduce((s, r) => s + Math.max(0, kobo(r.amount_due) - paidOn(r.id)), 0);
    if (kobo(args.p_amount) > balance) {
      return { data: null, error: { code: 'P0001', message: 'BALANCE_EXCEEDED', details: String(balance) } };
    }
    // The SQL's formula (migrations/126, 128): only what this payment adds above what is due.
    const excess = Math.max(0, kobo(args.p_amount) - Math.max(0, kobo(sched.amount_due) - paidOn(sched.id)));
    const blank = (v) => (v == null || String(v).trim() === '' ? null : String(v).trim());
    return fakeSupabaseStore(db, uniques)('re_payments').insert({
      organization_id: args.p_org_id, schedule_id: args.p_schedule_id, amount: args.p_amount,
      method: args.p_method || 'bank_transfer', paystack_reference: blank(args.p_reference),
      overpayment: excess > 0 ? excess / 100 : 0, payer_name: blank(args.p_payer_name),
      vat_rate: args.p_vat_rate, vat_amount: args.p_vat_amount, vat_inclusive: args.p_vat_inclusive,
      idempotency_key: args.p_idempotency_key || null, voided_at: null,
    }).select().single();
  };
}

async function withPaymentsApp(db, uniques, fn, { rpc: rpcMode = 'model', rpcCalls = [] } = {}) {
  const express = require('express');
  const http = require('http');
  const { errorHandler } = require('../middleware/errorHandler');
  const paymentEvents = require('../services/paymentEvents');

  const realOnPaymentRecorded = paymentEvents.onPaymentRecorded;
  const realFetch = global.fetch;
  const routerPath = require.resolve('../routes/payments');
  paymentEvents.onPaymentRecorded = async () => ({ stubbed: true });
  global.fetch = async () => { throw new Error('network disabled in this test'); };
  delete require.cache[routerPath];
  const paymentsRouter = require('../routes/payments');

  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.orgId = PAY_ORG; req.orgRole = 'owner'; req.userId = 'user-1';
    req.user = { id: 'user-1', email: 'owner@example.test' };
    next();
  });
  app.use('/payments', paymentsRouter);
  app.use(errorHandler);

  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  const post = (path, body) => new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const r = http.request({
      port: server.address().port, path, method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) },
    }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: text ? JSON.parse(text) : null }));
    });
    r.on('error', reject);
    r.end(data);
  });
  const { error: realConsoleError } = console;
  // For a call expected to make errorHandler log: keeps the test output clean.
  const quietly = async (call) => { console.error = () => {}; try { return await call(); } finally { console.error = realConsoleError; } };

  const { supabaseRaw } = require('../middleware/orgContext');
  const realRpc = supabaseRaw.rpc;
  const realWarn = console.warn;
  supabaseRaw.rpc = fakePaymentRpc(db, uniques, rpcMode, rpcCalls);
  if (rpcMode === 'missing') console.warn = () => {};
  try {
    await withFakeStore(db, () => fn(post, quietly), uniques);
  } finally {
    supabaseRaw.rpc = realRpc;
    console.warn = realWarn;
    console.error = realConsoleError;
    server.close();
    paymentEvents.onPaymentRecorded = realOnPaymentRecorded;
    global.fetch = realFetch;
    delete require.cache[routerPath];
  }
}

async function runRestoreConflictTests() {
  section('Soft delete / restore — unit conflicts');
  const { softDelete, restore } = require('../services/softDelete');
  const ORG = 'org-1';
  const T = '2026-12-01T10:00:00.000Z';
  const req = { orgId: ORG, userId: 'user-1', user: { email: 'owner@example.test' }, headers: {}, ip: '127.0.0.1' };
  const byId = (rows, id) => rows.find((r) => r.id === id);

  // A buyer deleted at T with two reservations: r1 on unit A-001, which has
  // since been reserved by another buyer (r9), and r2 on A-002, still free.
  const seed = () => ({
    re_customers: [
      { id: 'c1', organization_id: ORG, deleted_at: T },
      { id: 'c9', organization_id: ORG, deleted_at: null },
    ],
    re_units: [
      { id: 'u1', organization_id: ORG, unit_number: 'A-001', status: 'reserved', deleted_at: null },
      { id: 'u2', organization_id: ORG, unit_number: 'A-002', status: 'available', deleted_at: null },
    ],
    re_reservations: [
      { id: 'r1', organization_id: ORG, customer_id: 'c1', unit_id: 'u1', status: 'reserved', deleted_at: T },
      { id: 'r2', organization_id: ORG, customer_id: 'c1', unit_id: 'u2', status: 'confirmed', deleted_at: T },
      { id: 'r9', organization_id: ORG, customer_id: 'c9', unit_id: 'u1', status: 'reserved', deleted_at: null },
    ],
    re_installment_plans: [{ id: 'p1', organization_id: ORG, reservation_id: 'r1', deleted_at: T }],
    re_installment_schedule: [{ id: 's1', organization_id: ORG, plan_id: 'p1', deleted_at: T }],
    re_payments: [{ id: 'pay1', organization_id: ORG, schedule_id: 's1', deleted_at: T }],
    // A child of BOTH the buyer and r1's schedule — must stay with r1.
    re_payment_promises: [{ id: 'pr1', organization_id: ORG, customer_id: 'c1', schedule_id: 's1', deleted_at: T }],
    re_messages: [{ id: 'm1', organization_id: ORG, customer_id: 'c1', deleted_at: T }],
  });

  await testAsync('restoring a buyer whose unit was re-reserved restores the buyer, leaves that reservation in the bin, and warns', async () => {
    const db = seed();
    const result = await withFakeStore(db, () => restore(req, 're_customers', 'c1'));
    assert.strictEqual(byId(db.re_customers, 'c1').deleted_at, null);
    assert.strictEqual(byId(db.re_reservations, 'r1').deleted_at, T, 'conflicting reservation stays deleted');
    assert.deepStrictEqual(result.warnings, ['Buyer restored, but their previous unit A-001 is now reserved by someone else.']);
    // The other buyer's hold on A-001 is untouched.
    assert.strictEqual(byId(db.re_reservations, 'r9').deleted_at, null);
    assert.strictEqual(byId(db.re_units, 'u1').status, 'reserved');
  });

  await testAsync("the blocked reservation's whole subtree stays deleted, including rows the buyer also parents", async () => {
    const db = seed();
    await withFakeStore(db, () => restore(req, 're_customers', 'c1'));
    assert.strictEqual(byId(db.re_installment_plans, 'p1').deleted_at, T);
    assert.strictEqual(byId(db.re_installment_schedule, 's1').deleted_at, T);
    assert.strictEqual(byId(db.re_payments, 'pay1').deleted_at, T);
    assert.strictEqual(byId(db.re_payment_promises, 'pr1').deleted_at, T, 'promise against a still-deleted schedule must not come back');
    assert.strictEqual(byId(db.re_messages, 'm1').deleted_at, null, 'unrelated buyer records do come back');
  });

  await testAsync('a reservation whose unit is still free is restored and re-claims the unit', async () => {
    const db = seed();
    await withFakeStore(db, () => restore(req, 're_customers', 'c1'));
    assert.strictEqual(byId(db.re_reservations, 'r2').deleted_at, null);
    assert.strictEqual(byId(db.re_units, 'u2').status, 'reserved');
  });

  await testAsync('a unit left stale at "reserved" with nobody holding it does not block the restore', async () => {
    const db = seed();
    db.re_reservations = db.re_reservations.filter((r) => r.id !== 'r9');
    const result = await withFakeStore(db, () => restore(req, 're_customers', 'c1'));
    assert.deepStrictEqual(result.warnings, []);
    assert.strictEqual(byId(db.re_reservations, 'r1').deleted_at, null);
    assert.strictEqual(byId(db.re_payments, 'pay1').deleted_at, null);
  });

  await testAsync('restoring the conflicting reservation directly is refused with a 409 before anything is written', async () => {
    const db = seed();
    await assert.rejects(
      withFakeStore(db, () => restore(req, 're_reservations', 'r1')),
      (err) => err.statusCode === 409 && /A-001 is now reserved by someone else/.test(err.message)
    );
    assert.strictEqual(byId(db.re_reservations, 'r1').deleted_at, T);
    assert.strictEqual(byId(db.re_installment_plans, 'p1').deleted_at, T);
  });

  await testAsync("deleting a buyer does not release a unit their CANCELLED reservation points at", async () => {
    const db = {
      re_customers: [{ id: 'c2', organization_id: ORG, deleted_at: null }],
      re_units: [{ id: 'u3', organization_id: ORG, unit_number: 'B-001', status: 'reserved', deleted_at: null }],
      re_reservations: [
        { id: 'r3', organization_id: ORG, customer_id: 'c2', unit_id: 'u3', status: 'cancelled', deleted_at: null },
        { id: 'r4', organization_id: ORG, customer_id: 'c9', unit_id: 'u3', status: 'reserved', deleted_at: null },
      ],
    };
    await withFakeStore(db, () => softDelete(req, 're_customers', 'c2'));
    assert.ok(byId(db.re_reservations, 'r3').deleted_at, 'the cancelled reservation is deleted with the buyer');
    assert.strictEqual(byId(db.re_units, 'u3').status, 'reserved', "the other buyer's unit stays reserved");
  });

  await testAsync('deleting a buyer releases the unit their live reservation held', async () => {
    const db = {
      re_customers: [{ id: 'c2', organization_id: ORG, deleted_at: null }],
      re_units: [{ id: 'u3', organization_id: ORG, unit_number: 'B-001', status: 'reserved', deleted_at: null }],
      re_reservations: [{ id: 'r3', organization_id: ORG, customer_id: 'c2', unit_id: 'u3', status: 'reserved', deleted_at: null }],
    };
    await withFakeStore(db, () => softDelete(req, 're_customers', 'c2'));
    assert.strictEqual(byId(db.re_units, 'u3').status, 'available');
  });
}

const sumOf = (rows) => rows.reduce((total, row) => total + row.amount_due, 0);

// ── Installment schedule ─────────────────────────────────────────────────
section('Installment schedule');

test('splits evenly when the total divides cleanly', () => {
  const rows = buildSchedule({
    totalAmount: 12_000_000, numberOfInstallments: 12, startDate: '2026-01-15',
  });
  assert.strictEqual(rows.length, 12);
  assert.ok(rows.every((r) => r.amount_due === 1_000_000));
  assert.strictEqual(sumOf(rows), 12_000_000);
});

test('sums to the exact total when it does not divide cleanly', () => {
  // 10,000,000 / 3 is the case that produces 3333333.3333333335 in floats.
  const rows = buildSchedule({
    totalAmount: 10_000_000, numberOfInstallments: 3, startDate: '2026-01-31',
  });
  assert.strictEqual(sumOf(rows), 10_000_000);
  assert.strictEqual(rows[0].amount_due, 3_333_333);
  assert.strictEqual(rows[2].amount_due, 3_333_334); // remainder lands last
});

test('bills whole naira on every installment but the last, which takes the rest to the kobo', () => {
  const rows = buildSchedule({ totalAmount: 52_000_000, numberOfInstallments: 24, startDate: '2026-01-01' });
  assert.ok(rows.slice(0, 23).every((r) => r.amount_due === 2_166_666));
  assert.strictEqual(rows[23].amount_due, 2_166_682);
  const kobo = buildSchedule({ totalAmount: 100.5, numberOfInstallments: 4, startDate: '2026-01-01' });
  assert.deepStrictEqual(kobo.map((r) => r.amount_due), [25, 25, 25, 25.5]);
});

test('an exact equal split is left as it is, kobo and all', () => {
  const rows = buildSchedule({ totalAmount: 1_200_006, numberOfInstallments: 12, startDate: '2026-01-01' });
  assert.ok(rows.every((r) => r.amount_due === 100_000.5));
});

test('handles kobo-level totals without drift across 36 installments', () => {
  const rows = buildSchedule({
    totalAmount: 24_750_000.07, numberOfInstallments: 36, startDate: '2026-03-01',
  });
  assert.strictEqual(rows.length, 36);
  assert.strictEqual(Number(sumOf(rows).toFixed(2)), 24_750_000.07);
});

test('clamps month-end dates instead of spilling into the next month', () => {
  const rows = buildSchedule({
    totalAmount: 3_000_000, numberOfInstallments: 4, startDate: '2026-01-31',
  });
  assert.deepStrictEqual(
    rows.map((r) => r.due_date),
    ['2026-01-31', '2026-02-28', '2026-03-31', '2026-04-30']
  );
});

test('clamps to 29 February in a leap year', () => {
  assert.strictEqual(
    addMonthsUTC(new Date(Date.UTC(2028, 0, 31)), 1).toISOString().slice(0, 10),
    '2028-02-29'
  );
});

test('steps by three months when frequency is quarterly', () => {
  const rows = buildSchedule({
    totalAmount: 8_000_000, numberOfInstallments: 4, frequency: 'quarterly', startDate: '2026-02-15',
  });
  assert.deepStrictEqual(
    rows.map((r) => r.due_date),
    ['2026-02-15', '2026-05-15', '2026-08-15', '2026-11-15']
  );
});

test('rejects input that would produce a nonsense schedule', () => {
  assert.throws(() => buildSchedule({ totalAmount: 0, numberOfInstallments: 12, startDate: '2026-01-01' }), /positive/);
  assert.throws(() => buildSchedule({ totalAmount: 1e6, numberOfInstallments: 0, startDate: '2026-01-01' }), /between 1 and 120/);
  assert.throws(() => buildSchedule({ totalAmount: 1e6, numberOfInstallments: 2.5, startDate: '2026-01-01' }), /whole number/);
  assert.throws(() => buildSchedule({ totalAmount: 1e6, numberOfInstallments: 12, startDate: '15/01/2026' }), /YYYY-MM-DD/);
  assert.throws(() => buildSchedule({ totalAmount: 1e6, numberOfInstallments: 12, startDate: '2026-02-31' }), /not a real date/);
});

test('produces identical dates regardless of the server timezone', () => {
  // Railway runs UTC and a laptop does not. Date maths that drifts by a day
  // would shift every due date in a 36-month plan.
  const script = `
    process.env.SUPABASE_URL='http://localhost:54321';
    process.env.SUPABASE_SERVICE_ROLE_KEY='k';
    const { buildSchedule } = require(${JSON.stringify(path.join(__dirname, '../services/installmentService'))});
    process.stdout.write(JSON.stringify(buildSchedule({
      totalAmount: 6000000, numberOfInstallments: 6, startDate: '2026-01-31'
    }).map(r => r.due_date)));
  `;
  const run = (tz) => execFileSync(process.execPath, ['-e', script], {
    env: { ...process.env, TZ: tz }, encoding: 'utf8',
  });

  const lagos = run('Africa/Lagos');
  const losAngeles = run('America/Los_Angeles');
  const auckland = run('Pacific/Auckland');
  assert.strictEqual(lagos, losAngeles);
  assert.strictEqual(lagos, auckland);
  assert.strictEqual(JSON.parse(lagos)[1], '2026-02-28');
});

// ── Paystack references ──────────────────────────────────────────────────
section('Paystack reference namespacing');

test('round-trips a schedule id through a reference', () => {
  // A UUID contains the same '-' the reference uses as a separator, so a
  // naive split() returns a fragment rather than the id.
  const scheduleId = '9f8b7c6d-1234-4a5b-8c9d-0e1f2a3b4c5d';
  const parsed = parseInstallmentReference(buildReference(scheduleId));
  assert.strictEqual(parsed.scheduleId, scheduleId);
});

test('claims REINST references and leaves billing references alone', () => {
  assert.strictEqual(isRealEstateReference('REINST-9f8b7c6d-1234-4a5b-8c9d-0e1f2a3b4c5d-1750000000000'), true);
  assert.strictEqual(isRealEstateReference('T123456789'), false);
  assert.strictEqual(isRealEstateReference('sub_abc123'), false);
  assert.strictEqual(isRealEstateReference(undefined), false);
});

test('refuses to parse a malformed reference rather than guessing', () => {
  assert.strictEqual(parseInstallmentReference('REINST-not-a-uuid-1750000000000'), null);
  assert.strictEqual(parseInstallmentReference('REINST-'), null);
  assert.strictEqual(parseInstallmentReference(''), null);
});

// ── Webhook signature verification — cross-workspace fraud ───────────────
// (src/services/paystackService.js: verifyWebhookSignature, allConfiguredSecretKeys,
// handleRealEstateCharge). A live signature check against a real Paystack
// account can't run offline, so this exercises the exact logic that changed —
// which principal a matching key identifies, and that handleRealEstateCharge
// refuses to credit a schedule that does not belong to the workspace whose
// key actually signed the event — against constructed inputs and a stubbed
// supabaseAdmin, the same technique the branding tests below use.
//
// supabaseAdmin.from is a plain reassignable property, so it can be swapped
// per-table for the duration of one test and restored after.
// A database that has not run migrations/104: the rpc is missing, so the webhook
// takes its pre-104 path (the one these tests were written against). Pass
// tables.__rpc to stand a function in instead.
function fakeInsertResult(error = null) {
  const data = error ? null : { id: 'pay-new' };
  const result = Promise.resolve({ data, error });
  result.select = () => ({ maybeSingle: async () => ({ data, error }) });
  return result;
}

function withFakePaystackTables(tables, fn) {
  const original = supabaseAdmin.from;
  // supabaseAdmin inherits rpc from supabaseRaw (orgContext.js), so the stub goes on
  // the raw client — assigning it on supabaseAdmin would shadow every later suite's own.
  const { supabaseRaw } = require('../middleware/orgContext');
  const originalRpc = supabaseRaw.rpc;
  supabaseAdmin.from = (table) => {
    if (Object.prototype.hasOwnProperty.call(tables, table)) return tables[table]();
    throw new Error(`unexpected table in test stub: ${table}`);
  };
  supabaseRaw.rpc = tables.__rpc || (async () => ({ data: null, error: { code: 'PGRST202', message: 'function not found' } }));
  return fn().finally(() => { supabaseAdmin.from = original; supabaseRaw.rpc = originalRpc; });
}

// A minimal chainable query builder: every non-terminal call returns itself,
// and it resolves to `result` however it is awaited — with or without a
// trailing .maybeSingle()/.single() — because the real code sometimes awaits
// the query directly and sometimes awaits one more method on top of it.
function fakeQuery(result) {
  const builder = {
    select: () => builder,
    eq: () => builder,
    not: () => builder,
    order: () => builder,
    is: () => builder,
    maybeSingle: async () => result,
    single: async () => result,
    then: (resolve, reject) => Promise.resolve(result).then(resolve, reject),
  };
  return builder;
}

async function runPaystackWebhookOrgTests() {
  section('Webhook signature verification — return shape + cross-workspace org check (paystackService.js)');

  await testAsync('verifyWebhookSignature returns WHICH workspace key matched, not a bare boolean', async () => {
    // Audit C1-L6: the installment named in the body leads to ONE workspace, and
    // only that workspace's key is read (prepilotE.logic.js covers the rest).
    const orgBKey = 'sk_test_orgB_abcdefghij';
    const scheduleId = '44444444-4444-4444-8444-444444444444';
    const rawBody = Buffer.from(JSON.stringify({ event: 'charge.success', data: { reference: `REINST-${scheduleId}-1750000000000` } }));
    const signedByOrgB = crypto.createHmac('sha512', orgBKey).update(rawBody).digest('hex');
    const { supabaseRaw } = require('../middleware/orgContext');
    const rawFrom = supabaseRaw.from;
    supabaseRaw.from = (table) => {
      if (table === 're_installment_schedule') return fakeQuery({ data: { organization_id: 'org-b' }, error: null });
      throw new Error(`unexpected raw table in test stub: ${table}`);
    };
    try {
      await withFakePaystackTables(
        { re_org_settings: () => fakeQuery({ data: { paystack_secret_key_encrypted: encrypt(orgBKey) }, error: null }) },
        async () => {
          const matched = await verifyWebhookSignature(rawBody, signedByOrgB);
          assert.strictEqual(matched.verified, true);
          assert.strictEqual(matched.matchedOrgId, 'org-b', 'must identify org-b specifically, not just "some key matched"');

          const noMatch = await verifyWebhookSignature(rawBody, 'not-a-real-signature');
          assert.strictEqual(noMatch.verified, false);
          assert.strictEqual(noMatch.matchedOrgId, null);
        },
      );
    } finally { supabaseRaw.from = rawFrom; }
  });

  await testAsync('handleRealEstateCharge refuses an event whose matched workspace key does not own the referenced schedule', async () => {
    const scheduleId = '11111111-1111-4111-8111-111111111111';
    const reference = `REINST-${scheduleId}-1750000000000`;
    const event = { data: { reference, amount: 10_000_00, paid_at: '2026-08-01T00:00:00.000Z' } };
    let insertCalled = false;

    const result = await withFakePaystackTables(
      {
        // Duplicate-reference fast-path check: nothing recorded yet.
        re_payments: () => ({
          ...fakeQuery({ data: null }),
          insert: () => { insertCalled = true; return fakeInsertResult(); },
        }),
        // The schedule genuinely belongs to org-a.
        re_installment_schedule: () => fakeQuery({ data: { id: scheduleId, organization_id: 'org-a', amount_due: 100000 } }),
      },
      // A key that verified as belonging to org-b tries to settle org-a's schedule.
      () => handleRealEstateCharge(event, { verified: true, matchedOrgId: 'org-b' }),
    );

    assert.strictEqual(insertCalled, false, 'a cross-workspace-key event must never write a payment row');
    assert.strictEqual(result, true, 'still acknowledged (ours by namespace) so Paystack does not retry a mismatch forever');
  });

  await testAsync('handleRealEstateCharge processes normally when the matched key IS the schedule\'s own workspace', async () => {
    const scheduleId = '22222222-2222-4222-8222-222222222222';
    const reference = `REINST-${scheduleId}-1750000000001`;
    const event = { data: { reference, amount: 10_000_00, paid_at: '2026-08-01T00:00:00.000Z' } };
    let insertCalled = false;

    await withFakePaystackTables(
      {
        re_payments: () => ({
          ...fakeQuery({ data: null }),
          insert: () => { insertCalled = true; return fakeInsertResult(); },
        }),
        re_installment_schedule: () => fakeQuery({ data: { id: scheduleId, organization_id: 'org-a', amount_due: 100000 } }),
      },
      () => handleRealEstateCharge(event, { verified: true, matchedOrgId: 'org-a' }),
    );

    assert.strictEqual(insertCalled, true, 'the schedule\'s own workspace key must still be able to settle its own payment');
  });

  await testAsync('handleRealEstateCharge stays unrestricted when the platform key matched (matchedOrgId null)', async () => {
    const scheduleId = '33333333-3333-4333-8333-333333333333';
    const reference = `REINST-${scheduleId}-1750000000002`;
    const event = { data: { reference, amount: 10_000_00, paid_at: '2026-08-01T00:00:00.000Z' } };
    let insertCalled = false;

    await withFakePaystackTables(
      {
        re_payments: () => ({
          ...fakeQuery({ data: null }),
          insert: () => { insertCalled = true; return fakeInsertResult(); },
        }),
        re_installment_schedule: () => fakeQuery({ data: { id: scheduleId, organization_id: 'org-a', amount_due: 100000 } }),
      },
      // The platform key matching is null, deliberately unrestricted — this
      // is the path every workspace with no Paystack key of its own has
      // always used, and it must keep working exactly as before.
      () => handleRealEstateCharge(event, { verified: true, matchedOrgId: null }),
    );

    assert.strictEqual(insertCalled, true, 'a platform-key match must remain unrestricted regardless of which org the schedule belongs to');
  });

  await testAsync('handleRealEstateCharge with no verification argument at all behaves exactly as before (no cross-org check)', async () => {
    // Guards backward compatibility for any caller not yet passing verification
    // context through — same pre-fix behaviour, not a new failure mode.
    const scheduleId = '44444444-4444-4444-8444-444444444444';
    const reference = `REINST-${scheduleId}-1750000000003`;
    const event = { data: { reference, amount: 10_000_00, paid_at: '2026-08-01T00:00:00.000Z' } };
    let insertCalled = false;

    await withFakePaystackTables(
      {
        re_payments: () => ({
          ...fakeQuery({ data: null }),
          insert: () => { insertCalled = true; return fakeInsertResult(); },
        }),
        re_installment_schedule: () => fakeQuery({ data: { id: scheduleId, organization_id: 'org-a', amount_due: 100000 } }),
      },
      () => handleRealEstateCharge(event),
    );

    assert.strictEqual(insertCalled, true);
  });
}

// ── Document rendering ───────────────────────────────────────────────────
section('Allocation letter');

const sampleDoc = {
  id: 'aa11bb22-cc33-4d44-8e55-ff66aa77bb88',
  doc_type: 'allocation_letter',
  re_reservations: {
    id: 'res-1',
    re_customers: { full_name: 'Mrs Adeyemi Okonkwo', email: 'a@example.com', phone: '+2348012345678' },
    re_units: {
      unit_number: 'B12', unit_type: '3-bedroom terrace', size_sqm: 145, list_price: 45_000_000,
      re_projects: { name: 'Lekki Gardens Phase 2', location: 'Ajah, Lagos' },
    },
    re_installment_plans: [{
      status: 'active', total_amount: 45_000_000, number_of_installments: 18, frequency: 'monthly', start_date: '2026-02-01',
    }],
  },
};

test('renders buyer, unit and plan into the letter', () => {
  const html = buildAllocationLetterHtml(sampleDoc, { brand_company_name: 'Adron Homes' });
  assert.ok(html.includes('Mrs Adeyemi Okonkwo'));
  assert.ok(html.includes('B12'));
  assert.ok(html.includes('Lekki Gardens Phase 2, Ajah, Lagos'));
  assert.ok(html.includes('Adron Homes'));
  assert.ok(html.includes('145 sqm'));
  assert.ok(html.includes('₦45,000,000'));
  assert.ok(!html.includes('{{'), 'every placeholder should be substituted');
});

test('the reference number is keyed on the reservation, not the document row', () => {
  // migrations/004+005 already enforce one live allocation letter per
  // reservation, which is what makes this stable across a re-generation —
  // and it is the number a buyer, a bank or a lawyer asks for later, so it
  // should name the sale, not an internal row id.
  const html = buildAllocationLetterHtml(sampleDoc, {});
  assert.ok(html.includes('ALLOC-RES-1'), 'expected the reservation id, uppercased, in the reference');
  assert.ok(!html.includes(sampleDoc.id.slice(0, 8).toUpperCase()),
    'must not fall back to the document id when a reservation id is present');
});

test('escapes buyer-supplied text instead of injecting it as markup', () => {
  const hostile = JSON.parse(JSON.stringify(sampleDoc));
  hostile.re_reservations.re_customers.full_name = '<script>alert(1)</script>';
  const html = buildAllocationLetterHtml(hostile, {});
  assert.ok(!html.includes('<script>alert(1)</script>'));
  assert.ok(html.includes('&lt;script&gt;'));
});

test('ignores a non-https logo url', () => {
  const html = buildAllocationLetterHtml(sampleDoc, { brand_logo_url: 'file:///etc/passwd' });
  assert.ok(!html.includes('etc/passwd'));
});

test('omits the size row when the unit has no recorded size', () => {
  const noSize = JSON.parse(JSON.stringify(sampleDoc));
  delete noSize.re_reservations.re_units.size_sqm;
  const html = buildAllocationLetterHtml(noSize, {});
  assert.ok(!html.includes('<td>Size</td>'));
});

test('describes both installment and outright purchases', () => {
  assert.match(
    describePaymentPlan(sampleDoc.re_reservations.re_installment_plans, 45_000_000),
    /18 monthly installments of approximately ₦2,500,000/
  );
  assert.match(describePaymentPlan(null, 45_000_000), /^Outright payment of ₦45,000,000$/);
});

// ── Fallback brief ───────────────────────────────────────────────────────
section('Rule-based brief (no OpenAI key)');

const overdueState = {
  today: '2026-07-26',
  overdue: [
    { reservation_id: 'r1', customer_name: 'Mr Bello', project: 'Lekki Gardens', unit_number: 'A3', amount: 500_000, days_late: 40 },
    { reservation_id: 'r1', customer_name: 'Mr Bello', project: 'Lekki Gardens', unit_number: 'A3', amount: 500_000, days_late: 10 },
    { reservation_id: 'r2', customer_name: 'Ms Chidi', project: 'Lekki Gardens', unit_number: 'C7', amount: 250_000, days_late: 5 },
  ],
  upcomingWeek: [{ amount: 750_000 }],
  pendingDocuments: [{ id: 'd1' }],
};

test('summarises the day in figures a CEO can act on', () => {
  const brief = buildFallbackBrief(overdueState);
  assert.match(brief.summary, /2 buyers are behind on ₦1,250,000 across 3 installments/);
  assert.match(brief.summary, /1 payment totalling ₦750,000 falls due in the next 7 days/);
  assert.match(brief.summary, /1 document is still waiting/);
  assert.match(brief.summary, /Start with Mr Bello/); // largest exposure first
});

test('grades severity by how far behind the buyer is', () => {
  const brief = buildFallbackBrief(overdueState);
  const bello = brief.risks.find((r) => r.customer_name === 'Mr Bello');
  const chidi = brief.risks.find((r) => r.customer_name === 'Ms Chidi');
  assert.strictEqual(bello.severity, 'medium'); // 2 missed, 40 days
  assert.strictEqual(chidi.severity, 'low');    // 1 missed, 5 days
});

test('drafts a usable WhatsApp message per buyer behind', () => {
  const brief = buildFallbackBrief(overdueState);
  const draft = brief.follow_ups[0];
  assert.ok(draft.whatsapp_draft.includes('Mr Bello'));
  assert.ok(draft.whatsapp_draft.includes('₦1,000,000'));
  assert.ok(draft.whatsapp_draft.includes('Unit A3'));
  assert.strictEqual(draft.reservation_id, 'r1');
  assert.ok(!/pay immediately|debt|legal/i.test(draft.whatsapp_draft), 'tone stays non-threatening');
});

test('files one task per buyer, not one per missed installment', () => {
  const brief = buildFallbackBrief(overdueState);
  assert.strictEqual(brief.recommendations.length, 2);
  assert.match(brief.recommendations[0].title, /Call Mr Bello about 2 missed installments/);
});

test('reports an all-clear day without inventing work', () => {
  const brief = buildFallbackBrief({ today: '2026-07-26', overdue: [], upcomingWeek: [], pendingDocuments: [] });
  assert.match(brief.summary, /No overdue installments today/);
  assert.strictEqual(brief.risks.length, 0);
  assert.strictEqual(brief.recommendations.length, 0);
});

// SECTION 15 — carried through from the overdue row so the dashboard's
// "Send all" WhatsApp queue has a number to open per draft, with no second
// buyer lookup.
test('follow_ups carries customer_phone through from the overdue row', () => {
  const withPhone = {
    today: '2026-07-26',
    overdue: [{ reservation_id: 'r1', customer_name: 'Mr Bello', customer_phone: '08031234567', project: 'Lekki Gardens', unit_number: 'A3', amount: 500_000, days_late: 40 }],
    upcomingWeek: [], pendingDocuments: [],
  };
  const brief = buildFallbackBrief(withPhone);
  assert.strictEqual(brief.follow_ups[0].customer_phone, '08031234567');
});

test('follow_ups: a buyer with no phone on file resolves to null, not undefined', () => {
  const brief = buildFallbackBrief(overdueState); // this fixture's rows carry no customer_phone at all
  assert.strictEqual(brief.follow_ups[0].customer_phone, null);
});

// SECTION 2 — yesterday's call/visit notes feed the summary.
test('the summary mentions a buyer called yesterday, and their promise', () => {
  const brief = buildFallbackBrief({
    today: '2026-07-26',
    overdue: [],
    upcomingWeek: [],
    pendingDocuments: [],
    recentActivities: [{
      customer_ref: 'BUYER_1',
      customer_name: 'Mrs Adeyemi',
      activity_type: 'call',
      outcome: 'promised_payment',
      notes: 'Will pay Monday',
    }],
  });
  assert.match(brief.summary, /Mrs Adeyemi was called yesterday and promised payment — "Will pay Monday"/);
});

// ── Dates ────────────────────────────────────────────────────────────────
section('Lagos date handling');

test('returns an ISO date string for Africa/Lagos', () => {
  assert.match(lagosToday(), /^\d{4}-\d{2}-\d{2}$/);
});

// ── The 6pm cutoff ───────────────────────────────────────────────────────
// An installment is due by 18:00 Africa/Lagos on its due date. These fix the
// boundary in place, because "when exactly is this late?" is the question a
// buyer argues about.
section('Due-date cutoff (18:00 Africa/Lagos)');

// Lagos is UTC+1 year-round, so 17:00Z is 18:00 Lagos.
const atLagos = (iso) => new Date(iso);

test('an installment due today is NOT overdue during the working day', () => {
  // 09:00 Lagos on the due date.
  assert.strictEqual(isPastDue('2026-07-30', atLagos('2026-07-30T08:00:00Z')), false);
});

test('it is still not overdue one minute before the cutoff', () => {
  // 17:59 Lagos.
  assert.strictEqual(isPastDue('2026-07-30', atLagos('2026-07-30T16:59:00Z')), false);
});

test('it becomes overdue exactly at 18:00 Lagos', () => {
  assert.strictEqual(isPastDue('2026-07-30', atLagos('2026-07-30T17:00:00Z')), true);
});

test('yesterday is overdue whatever time of day it is now', () => {
  assert.strictEqual(isPastDue('2026-07-29', atLagos('2026-07-30T00:30:00Z')), true);
  assert.strictEqual(isPastDue('2026-07-29', atLagos('2026-07-30T08:00:00Z')), true);
});

test('a future installment is never overdue', () => {
  assert.strictEqual(isPastDue('2026-08-15', atLagos('2026-07-30T17:00:00Z')), false);
});

test('the sweep window moves from yesterday to today at the cutoff', () => {
  // Before 18:00 the sweep must not touch today's rows.
  assert.strictEqual(overdueThroughDate(atLagos('2026-07-30T16:00:00Z')), '2026-07-29');
  // From 18:00 it includes them.
  assert.strictEqual(overdueThroughDate(atLagos('2026-07-30T17:00:00Z')), '2026-07-30');
});

test('the cutoff is read in Lagos, not in the host timezone', () => {
  // 23:30 UTC on the 29th is 00:30 Lagos on the 30th. A UTC-thinking server
  // would still be on the 29th and would sweep a day late.
  assert.strictEqual(overdueThroughDate(atLagos('2026-07-29T23:30:00Z')), '2026-07-29');
  assert.strictEqual(lagosToday(atLagos('2026-07-29T23:30:00Z')), '2026-07-30');
});

test('month and year boundaries do not slip', () => {
  assert.strictEqual(overdueThroughDate(atLagos('2026-08-01T10:00:00Z')), '2026-07-31');
  assert.strictEqual(overdueThroughDate(atLagos('2027-01-01T10:00:00Z')), '2026-12-31');
  // 1 March after a leap February.
  assert.strictEqual(overdueThroughDate(atLagos('2028-03-01T10:00:00Z')), '2028-02-29');
});

test('states the deadline in words a buyer can be held to', () => {
  assert.strictEqual(describeDue('2026-07-30'), '30 Jul 2026 by 6pm');
});

test('uses the Lagos day, not the host timezone day', () => {
  // 23:30 UTC is already tomorrow in Lagos (UTC+1). An installment due
  // "tomorrow" must not be marked overdue by a UTC-hosted cron.
  const utcDate = new Date('2026-07-26T23:30:00Z');
  assert.strictEqual(
    utcDate.toLocaleDateString('en-CA', { timeZone: 'Africa/Lagos' }),
    '2026-07-27'
  );
});

// ── Promises and escalation ──────────────────────────────────────────────
section('Escalation and promises');

test('escalates by how many installments have been missed, not by feel', () => {
  assert.strictEqual(stageForOverdueCount(0).key, 'none');
  assert.strictEqual(stageForOverdueCount(1).key, 'reminder');
  assert.strictEqual(stageForOverdueCount(2).key, 'reminder');
  assert.strictEqual(stageForOverdueCount(3).key, 'formal_notice');
  assert.strictEqual(stageForOverdueCount(5).key, 'final_notice');
  assert.strictEqual(stageForOverdueCount(9).key, 'legal');
});

test('an unknown stage reads as "none" rather than throwing', () => {
  assert.strictEqual(describeStage('nonsense').key, 'none');
  assert.strictEqual(describeStage(null).key, 'none');
});

// FEATURE — the at-risk list's threshold. routes/dashboard.js's GET
// /at-risk filters with this exact function, so asserting isAtRisk(1) is
// true is equivalent to asserting a buyer with exactly one overdue
// installment appears on the at-risk list — the same reasoning the RBAC
// matrix tests above rely on for canAccess().
test('a buyer with exactly 1 overdue installment is at risk (was 2+ before this change)', () => {
  assert.strictEqual(isAtRisk(0), false);
  assert.ok(isAtRisk(1));
  assert.ok(isAtRisk(2));
});

const promiseState = {
  today: '2026-07-26',
  overdue: [
    { reservation_id: 'r1', customer_name: 'Mrs Adeyemi', project: 'Lekki Gardens', unit_number: 'B12', amount: 500_000, days_late: 12, escalation_stage: 'reminder' },
    { reservation_id: 'r1', customer_name: 'Mrs Adeyemi', project: 'Lekki Gardens', unit_number: 'B12', amount: 500_000, days_late: 42, escalation_stage: 'reminder' },
  ],
  upcomingWeek: [],
  pendingDocuments: [],
  promises: [
    { customer_name: 'Mrs Adeyemi', promised_date: '2026-07-15', promised_amount: 500_000, status: 'broken' },
  ],
};

test('a broken promise raises severity and is named in the brief', () => {
  const brief = buildFallbackBrief(promiseState);
  const risk = brief.risks[0];
  assert.strictEqual(risk.severity, 'high');
  assert.match(risk.reason, /promised to pay by 2026-07-15 and did not/);
  assert.match(brief.summary, /1 buyer has broken a promise to pay/);
});

test('the drafted message references the date the buyer chose, not the due date', () => {
  const draft = buildFallbackBrief(promiseState).follow_ups[0];
  assert.ok(draft.whatsapp_draft.includes('2026-07-15'));
  assert.ok(!/pay immediately|debt/i.test(draft.whatsapp_draft), 'tone stays non-threatening');
});

test('a buyer at legal stage gets no drafted message at all', () => {
  const legal = {
    today: '2026-07-26',
    overdue: Array.from({ length: 8 }, (_, i) => ({
      reservation_id: 'r9', customer_name: 'Mr Silent', amount: 250_000,
      days_late: 200 - i * 10, escalation_stage: 'legal',
    })),
    upcomingWeek: [], pendingDocuments: [], promises: [],
  };
  const brief = buildFallbackBrief(legal);
  assert.strictEqual(brief.follow_ups.length, 0, 'nothing written to a buyer whose file is with a lawyer');
  assert.match(brief.recommendations[0].title, /Refer Mr Silent to legal review/);
});

// A tenant 30 days late on rent is a different situation from an off-plan
// buyer who missed a payment, and the brief must not use the same word for
// both (requirement: "Brief should say 'rent' not 'installment' for rental
// reservations").
const mixedState = {
  today: '2026-07-26',
  overdue: [
    { reservation_id: 'r10', customer_name: 'Mr Bello', project: 'Lekki Gardens', unit_number: 'A3',
      amount: 500_000, days_late: 40, property_type: 'off_plan' },
    { reservation_id: 'r11', customer_name: 'Mrs Okafor', project: 'Ikoyi Heights', unit_number: '4B',
      amount: 300_000, days_late: 35, property_type: 'rental' },
    { reservation_id: 'r11', customer_name: 'Mrs Okafor', project: 'Ikoyi Heights', unit_number: '4B',
      amount: 300_000, days_late: 5, property_type: 'rental' },
  ],
  upcomingWeek: [], pendingDocuments: [], promises: [],
};

test('the summary distinguishes buyers behind on installments from tenants behind on rent', () => {
  const brief = buildFallbackBrief(mixedState);
  assert.match(brief.summary, /1 buyer is behind on ₦500,000 across 1 installment/);
  assert.match(brief.summary, /1 tenant is behind on ₦600,000 in rent across 2 payments/);
  assert.ok(!/1 tenant is behind on[^.]*installment/.test(brief.summary), 'a tenant\'s arrears must not be called an installment');
});

test('a rental risk reason says rent payments, not installments', () => {
  const brief = buildFallbackBrief(mixedState);
  const tenant = brief.risks.find((r) => r.customer_name === 'Mrs Okafor');
  const buyer = brief.risks.find((r) => r.customer_name === 'Mr Bello');
  assert.match(tenant.reason, /2 missed rent payments/);
  assert.match(buyer.reason, /1 missed installment/);
});

test('a rental WhatsApp draft references the Tenancy Agreement, not the Contract of Sale', () => {
  const brief = buildFallbackBrief(mixedState);
  const tenantDraft = brief.follow_ups.find((f) => f.customer_name === 'Mrs Okafor');
  const buyerDraft = brief.follow_ups.find((f) => f.customer_name === 'Mr Bello');
  // Both are at 'reminder' stage (fewer than 3 missed) in this fixture, so
  // neither draft mentions the contract yet — assert the SUBJECT LINE instead,
  // which does differ at every stage.
  assert.match(tenantDraft.email_subject, /Outstanding rent payment/);
  assert.match(buyerDraft.email_subject, /Outstanding installment/);
});

test('a rental recommendation is phrased in rent, not installments', () => {
  const brief = buildFallbackBrief(mixedState);
  const tenantRec = brief.recommendations.find((r) => r.title.includes('Okafor'));
  assert.match(tenantRec.title, /2 missed rent payments/);
});

test('a rental in final-notice arrears references the Tenancy Agreement and tenancy risk', () => {
  // 5 missed reaches 'final_notice' (see stageKeyForCount) — the stage whose
  // wording states a consequence at all. 'formal_notice' (3-4 missed) is
  // still deliberately silent on risk, matching the same ladder off-plan
  // buyers are held to.
  const formalRental = {
    today: '2026-07-26',
    overdue: Array.from({ length: 5 }, (_, i) => ({
      reservation_id: 'r20', customer_name: 'Mr Eze', project: 'Victoria Island', unit_number: '2A',
      amount: 400_000, days_late: 150 - i * 30, property_type: 'rental',
    })),
    upcomingWeek: [], pendingDocuments: [], promises: [],
  };
  const brief = buildFallbackBrief(formalRental);
  const draft = brief.follow_ups[0];
  assert.match(draft.whatsapp_draft, /Tenancy Agreement/);
  assert.match(draft.whatsapp_draft, /this tenancy is at risk/);
  assert.ok(!/Contract of Sale/.test(draft.whatsapp_draft));
  assert.ok(!/this allocation is at risk/.test(draft.whatsapp_draft));
});

// The OpenAI brief prompt must never carry a real name, phone number or
// email — every buyer is represented by an opaque customer_ref instead
// (aiBrief.gatherOrgState), and these two functions are the whole boundary:
// sanitizeStateForModel strips PII going out, resolveRefs restores real
// names coming back. A regression in either one is a live NDPR problem, not
// just a wrong label on screen.
test('sanitizeStateForModel strips name, phone and email from every row before it would reach OpenAI', () => {
  const state = {
    today: '2026-07-26',
    overdue: [{
      schedule_id: 's1', reservation_id: 'r1', customer_ref: 'BUYER_1',
      customer_name: 'Mrs Adeyemi Okonkwo', customer_phone: '08031234567', customer_email: 'a@example.com',
      amount: 500_000,
    }],
    upcomingWeek: [],
    pendingDocuments: [{
      id: 'd1', customer_ref: 'BUYER_1', customer_name: 'Mrs Adeyemi Okonkwo', doc_type: 'allocation_letter',
    }],
    promises: [{
      customer_ref: 'BUYER_1', customer_name: 'Mrs Adeyemi Okonkwo', status: 'open', promised_date: '2026-08-01',
    }],
    nameByRef: new Map([['BUYER_1', 'Mrs Adeyemi Okonkwo']]),
  };

  const sanitized = sanitizeStateForModel(state);
  const serialized = JSON.stringify(sanitized);

  assert.ok(!/Adeyemi/.test(serialized), 'buyer name leaked into the sanitized payload');
  assert.ok(!/08031234567/.test(serialized), 'phone number leaked into the sanitized payload');
  assert.ok(!/a@example\.com/.test(serialized), 'email leaked into the sanitized payload');
  assert.ok(!('nameByRef' in sanitized), 'the name lookup map itself must never be serialized outward');

  // What SHOULD survive: the ref and every non-personal field, so the model
  // still has enough to write a grounded brief.
  assert.strictEqual(sanitized.overdue[0].customer_ref, 'BUYER_1');
  assert.strictEqual(sanitized.overdue[0].amount, 500_000);
  assert.strictEqual(sanitized.pendingDocuments[0].customer_ref, 'BUYER_1');
  assert.strictEqual(sanitized.promises[0].customer_ref, 'BUYER_1');
});

test('resolveRefs turns the model\'s ref-only response back into one with real names', () => {
  const nameByRef = new Map([['BUYER_1', 'Mrs Adeyemi Okonkwo'], ['BUYER_2', 'Mr Bello']]);
  const idByRef = new Map([['BUYER_1', 'cust-1'], ['BUYER_2', 'cust-2']]);
  const modelResponse = {
    summary: 'BUYER_1 is 40 days behind; BUYER_2 is current.',
    risks: [{ customer_ref: 'BUYER_1', reason: 'missed two installments', severity: 'high' }],
    follow_ups: [{
      customer_ref: 'BUYER_1',
      reservation_id: 'r1',
      whatsapp_draft: 'Dear BUYER_1, we have not received your installment.',
      email_subject: 'Payment reminder for BUYER_1',
      email_draft: 'Dear BUYER_1,\n\nPlease settle your balance.',
    }],
    recommendations: [{ title: 'Call BUYER_1 about the missed installment', reservation_id: 'r1' }],
  };

  const resolved = resolveRefs(modelResponse, nameByRef, idByRef);

  assert.strictEqual(resolved.risks[0].customer_name, 'Mrs Adeyemi Okonkwo');
  assert.strictEqual(resolved.risks[0].customer_id, 'cust-1', 'customer_id travels alongside customer_name for the frontend to link to');
  assert.ok(!('customer_ref' in resolved.risks[0]), 'the raw ref must not leak into the stored brief');
  assert.strictEqual(resolved.follow_ups[0].customer_name, 'Mrs Adeyemi Okonkwo');
  assert.strictEqual(resolved.follow_ups[0].customer_id, 'cust-1');
  assert.match(resolved.follow_ups[0].whatsapp_draft, /Dear Mrs Adeyemi Okonkwo,/);
  assert.match(resolved.follow_ups[0].email_subject, /Mrs Adeyemi Okonkwo/);
  assert.match(resolved.follow_ups[0].email_draft, /Dear Mrs Adeyemi Okonkwo,/);
  assert.match(resolved.recommendations[0].title, /Call Mrs Adeyemi Okonkwo about/);
  assert.match(resolved.summary, /Mrs Adeyemi Okonkwo is 40 days behind; Mr Bello is current\./);

  // No stray ref tokens anywhere in the final, buyer-facing brief.
  const serialized = JSON.stringify(resolved);
  assert.ok(!/BUYER_\d/.test(serialized), 'a raw ref token survived into the resolved brief');
});

test('resolveRefs falls back to a safe phrase for a ref the model invents or drops', () => {
  const nameByRef = new Map([['BUYER_1', 'Mrs Adeyemi Okonkwo']]);
  const idByRef = new Map([['BUYER_1', 'cust-1']]);
  const resolved = resolveRefs({
    risks: [{ customer_ref: 'BUYER_9', reason: 'unrecognized ref', severity: 'low' }],
    follow_ups: [], recommendations: [], summary: '',
  }, nameByRef, idByRef);
  assert.strictEqual(resolved.risks[0].customer_name, 'this buyer');
  assert.strictEqual(resolved.risks[0].customer_id, null, 'an unrecognized ref must not resolve to some OTHER buyer\'s id');
});

// SECTION 15 — the dashboard's "Send all" WhatsApp queue needs a phone
// number per draft; phoneByRef carries it through the same never-sent-to-
// OpenAI path idByRef already does for customer_id.
test('resolveRefs carries customer_phone through from phoneByRef, same as customer_id from idByRef', () => {
  const nameByRef = new Map([['BUYER_1', 'Mrs Adeyemi Okonkwo']]);
  const idByRef = new Map([['BUYER_1', 'cust-1']]);
  const phoneByRef = new Map([['BUYER_1', '08031234567']]);
  const resolved = resolveRefs({
    follow_ups: [{ customer_ref: 'BUYER_1', reservation_id: 'r1', whatsapp_draft: 'Hi', email_subject: 'x', email_draft: 'x' }],
    risks: [], recommendations: [], summary: '',
  }, nameByRef, idByRef, phoneByRef);
  assert.strictEqual(resolved.follow_ups[0].customer_phone, '08031234567');
});

test('resolveRefs: a buyer with no phone on file resolves to null, not undefined or a missing key', () => {
  const nameByRef = new Map([['BUYER_1', 'Mrs Adeyemi Okonkwo']]);
  const idByRef = new Map([['BUYER_1', 'cust-1']]);
  const resolved = resolveRefs({
    follow_ups: [{ customer_ref: 'BUYER_1', reservation_id: 'r1', whatsapp_draft: 'Hi', email_subject: 'x', email_draft: 'x' }],
    risks: [], recommendations: [], summary: '',
  }, nameByRef, idByRef); // phoneByRef omitted entirely — the default-empty-Map path
  assert.strictEqual(resolved.follow_ups[0].customer_phone, null);
});

// ── Rental tenancies ─────────────────────────────────────────────────────
// A rental's monthly-rent schedule is an installment plan in every sense
// installmentService already understands one; these two are the only pieces
// specific to a LEASE rather than a sale — the total for a renewal period,
// and the new end date "renew" produces.
section('Rental tenancy renewal');

test('a 12-month renewal totals monthly rent times the duration', () => {
  assert.strictEqual(rentTotalForPeriod(500_000, 12), 6_000_000);
});

test('rounds to the kobo rather than drifting', () => {
  // 333,333.335 × 3 is 1,000,000.005 in floating point; the total must round
  // to the nearest kobo rather than carrying that fraction forward.
  assert.strictEqual(rentTotalForPeriod(333_333.335, 3), 1_000_000.01);
});

test('a renewal schedule sums to exactly the rent total, same as any plan', () => {
  const rows = buildSchedule({
    totalAmount: rentTotalForPeriod(450_000, 11), numberOfInstallments: 11,
    frequency: 'monthly', startDate: '2027-01-01',
  });
  assert.strictEqual(sumOf(rows), 450_000 * 11);
});

test('a 12-month renewal ends exactly one year after it starts', () => {
  assert.strictEqual(computeNewTenancyEndDate('2026-01-01', 12), '2027-01-01');
});

test('renewal end dates clamp at month-end, same as installment due dates', () => {
  // A tenancy starting 31 Jan renews to 28/29 Feb rather than spilling into
  // March — the same clamp addMonthsUTC applies everywhere else.
  assert.strictEqual(computeNewTenancyEndDate('2026-01-31', 1), '2026-02-28');
  assert.strictEqual(computeNewTenancyEndDate('2028-01-31', 1), '2028-02-29'); // leap year
});

test('renewing from an existing tenancy_end_date extends it forward, not from today', () => {
  // A lease renewed two weeks before it actually expires must not shorten the
  // tenant's paid-for period — the new term starts where the old one ends.
  const currentEnd = '2026-06-01';
  const newEnd = computeNewTenancyEndDate(currentEnd, 6);
  assert.strictEqual(newEnd, '2026-12-01');
});

// ── Plan restructuring ───────────────────────────────────────────────────
// A renegotiated schedule must not lose or invent money. The invariant is:
//     original_total_amount = carried_amount_paid + total_amount
// and the new schedule sums to total_amount exactly.
section('Plan restructuring');

test('reads the contract value whether or not the plan was restructured', () => {
  // A plan that has never been restructured has no original_total_amount.
  assert.strictEqual(contractValue({ total_amount: 45_000_000 }), 45_000_000);
  // One that has keeps the contract value there, while total_amount is the
  // balance being rescheduled.
  assert.strictEqual(
    contractValue({ total_amount: 33_750_000, original_total_amount: 45_000_000 }),
    45_000_000
  );
  assert.strictEqual(contractValue(null), 0);
});

test('the restructured schedule sums to exactly the remaining balance', () => {
  // ₦45m contract, ₦11.25m paid, so ₦33.75m rescheduled over 18 months.
  const rows = restructurePreview(33_750_000, {
    numberOfInstallments: 18, frequency: 'monthly', startDate: '2026-09-01',
  });
  assert.strictEqual(rows.length, 18);
  assert.strictEqual(sumOf(rows), 33_750_000, 'the kobo invariant survives a restructure');
});

test('a remainder that does not divide still balances to the kobo', () => {
  const rows = restructurePreview(10_000_000, {
    numberOfInstallments: 3, frequency: 'monthly', startDate: '2026-09-01',
  });
  assert.strictEqual(sumOf(rows), 10_000_000);
  // The last installment carries the rounding, as everywhere else.
  assert.ok(rows[2].amount_due > rows[0].amount_due);
});

test('carried + rescheduled reconstructs the contract exactly', () => {
  const contract = 45_000_000;
  const carried = 11_250_000;
  const remaining = contract - carried;
  const rows = restructurePreview(remaining, {
    numberOfInstallments: 7, frequency: 'quarterly', startDate: '2026-10-01',
  });
  assert.strictEqual(carried + sumOf(rows), contract);
});

test('quarterly restructuring steps three months at a time', () => {
  const rows = restructurePreview(3_000_000, {
    numberOfInstallments: 3, frequency: 'quarterly', startDate: '2026-09-30',
  });
  assert.deepStrictEqual(
    rows.map((r) => r.due_date),
    ['2026-09-30', '2026-12-30', '2027-03-30']
  );
});

test('refuses a restructure that would produce a nonsense schedule', () => {
  assert.throws(() => restructurePreview(0, {
    numberOfInstallments: 6, frequency: 'monthly', startDate: '2026-09-01',
  }), /positive/i);
  assert.throws(() => restructurePreview(1_000_000, {
    numberOfInstallments: 0, frequency: 'monthly', startDate: '2026-09-01',
  }), /whole number/i);
});

// ── Portal balance — a restructured plan must not double-count ──────────
// (src/services/portalService.js loadPortalAccount). Before the fix, the
// reservation query fetched every plan with no status filter and summed
// plan.total_amount across ALL of them — a restructure's superseded plan
// still holds the FULL original contract value in its own total_amount, so
// it was added on top of the new plan's total_amount (the remaining
// balance), inflating what the buyer's own portal told them they had
// contracted for. Fixture below: ₦10,000,000 contract, ₦4,000,000 paid
// before a restructure, ₦3,000,000 paid after — the buyer should read as
// owing exactly ₦3,000,000, matching the one outstanding installment.
async function runPortalBalanceTests() {
  section('Portal balance — a restructured reservation is not double-counted (portalService.js)');

  function withFakePortalTables(byTable, fn) {
    const original = supabaseAdmin.from;
    supabaseAdmin.from = (table) => {
      const config = byTable[table];
      if (!config) throw new Error(`unexpected table in test stub: ${table}`);
      const builder = {
        select: () => builder,
        eq: () => builder,
        neq: () => builder,
        in: () => builder,
        is: () => builder,
        order: () => builder,
        update: () => builder,
        maybeSingle: async () => config,
        then: (resolve, reject) => Promise.resolve(config).then(resolve, reject),
      };
      return builder;
    };
    return fn().finally(() => { supabaseAdmin.from = original; });
  }

  await testAsync('total_contracted, total_paid and balance all read correctly across a restructure — not inflated, not understated', async () => {
    const oldPlan = {
      id: 'plan-old',
      status: 'superseded',
      total_amount: 10_000_000,       // the FULL original contract — must be skipped, not summed
      original_total_amount: null,
      number_of_installments: 10, frequency: 'monthly', start_date: '2026-01-01',
      re_installment_schedule: [
        // Waived by restructureService when the plan was superseded — not
        // 'pending'/'overdue', so it was already naturally excluded from
        // overdue/next-due math either way.
        { id: 'sched-old-1', installment_number: 1, due_date: '2026-01-01', amount_due: 4_000_000, status: 'waived', paid_at: null },
      ],
    };
    const newPlan = {
      id: 'plan-new',
      status: 'active',
      total_amount: 6_000_000,        // only the REMAINING balance at restructure time
      original_total_amount: 10_000_000, // the contract value survives here
      number_of_installments: 2, frequency: 'monthly', start_date: '2026-05-01',
      re_installment_schedule: [
        { id: 'sched-new-1', installment_number: 1, due_date: '2026-05-01', amount_due: 3_000_000, status: 'paid', paid_at: '2026-05-01' },
        { id: 'sched-new-2', installment_number: 2, due_date: '2026-06-01', amount_due: 3_000_000, status: 'pending', paid_at: null },
      ],
    };
    const reservation = {
      id: 'res-1', status: 'active', reserved_at: '2026-01-01', property_type: 'off_plan',
      tenancy_start_date: null, tenancy_end_date: null,
      re_units: { unit_number: 'A1', unit_type: null, size_sqm: null, list_price: null, re_projects: { name: 'Test Estate', location: null } },
      re_installment_plans: [oldPlan, newPlan],
    };
    const payments = [
      // Paid BEFORE the restructure, against the now-superseded plan's
      // schedule row — must still count toward total_paid.
      { id: 'pay-1', schedule_id: 'sched-old-1', amount: 4_000_000, method: 'bank_transfer', paid_at: '2026-01-15', reallocated_from_payment_id: null },
      // Paid AFTER, against the new plan.
      { id: 'pay-2', schedule_id: 'sched-new-1', amount: 3_000_000, method: 'bank_transfer', paid_at: '2026-05-01', reallocated_from_payment_id: null },
    ];

    const account = await withFakePortalTables(
      {
        re_reservations: { data: [reservation], error: null },
        re_org_settings: { data: null },
        re_documents: { data: [] },
        re_payments: { data: payments },
        re_customers: { data: null, error: null }, // portal_last_seen_at bump
        re_hardship_requests: { data: [] }, // SECTION 4 — per-reservation eligibility read
      },
      () => portal.loadPortalAccount({ id: 'cust-1', organization_id: 'org-1', full_name: 'Buyer One', email: 'b@example.com', phone: '08030000000' }),
    );

    assert.strictEqual(account.summary.total_contracted, 10_000_000, 'contract value must count once (from the live plan), not twice');
    assert.strictEqual(account.summary.total_paid, 7_000_000, 'payments against the superseded plan\'s schedule must still be counted');
    assert.strictEqual(account.summary.balance, 3_000_000, 'matches the one real outstanding installment exactly');
  });
}

// ── Amounts in words ─────────────────────────────────────────────────────
section('Amount in words (receipts)');

test('writes Naira amounts the way a receipt must state them', () => {
  assert.strictEqual(amountInWords(0), 'Zero Naira Only');
  assert.strictEqual(amountInWords(1), 'One Naira Only');
  assert.strictEqual(amountInWords(105), 'One Hundred and Five Naira Only');
  assert.strictEqual(amountInWords(2_500_000), 'Two Million, Five Hundred Thousand Naira Only');
  assert.strictEqual(amountInWords(45_000_000), 'Forty-Five Million Naira Only');
});

test('states kobo rather than dropping them', () => {
  assert.strictEqual(amountInWords(1500.5), 'One Thousand, Five Hundred Naira and Fifty Kobo Only');
});

test('rounds in kobo, so floating point never reaches the paper', () => {
  // 0.1 + 0.2 is 0.30000000000000004; the receipt must say thirty kobo.
  assert.strictEqual(amountInWords(0.1 + 0.2), 'Zero Naira and Thirty Kobo Only');
});

// ── Receipt ──────────────────────────────────────────────────────────────
section('Payment receipt');

const receiptContext = {
  payment: {
    id: 'p1', amount: 3_750_000, method: 'bank_transfer',
    paystack_reference: 'GTB/2026/0042', paid_at: '2026-07-20T09:00:00Z',
  },
  schedule: { id: 's1', installment_number: 3, due_date: '2026-07-01', amount_due: 3_750_000, status: 'paid' },
  plan: { id: 'pl1', total_amount: 45_000_000, number_of_installments: 12 },
  reservation: { id: 'r1' },
  customer: { full_name: 'Mrs Adeyemi Okonkwo', email: 'a@example.com' },
  unit: { unit_number: 'B12', unit_type: '3-bed terrace' },
  project: { name: 'Lekki Gardens Phase 2', location: 'Ajah, Lagos' },
  totalPaid: 11_250_000,
  balance: 33_750_000,
};

test('renders the buyer, the amount, the words and the balance', () => {
  const html = buildReceiptHtml(receiptContext, { company_name: 'Adron Homes' }, 'RCPT-ABC12345');
  assert.ok(html.includes('Mrs Adeyemi Okonkwo'));
  assert.ok(html.includes('₦3,750,000'));
  assert.ok(html.includes('Three Million, Seven Hundred and Fifty Thousand Naira Only'));
  assert.ok(html.includes('₦33,750,000'), 'the balance is what stops the follow-up phone call');
  assert.ok(html.includes('RCPT-ABC12345'));
  assert.ok(html.includes('Adron Homes'));
  assert.ok(!html.includes('{{'), 'every placeholder should be substituted');
});

test('escapes a hostile bank reference instead of injecting it as markup', () => {
  const hostile = JSON.parse(JSON.stringify(receiptContext));
  hostile.payment.paystack_reference = '<img src=x onerror=alert(1)>';
  const html = buildReceiptHtml(hostile, {}, 'RCPT-1');
  assert.ok(!html.includes('<img src=x'));
  assert.ok(html.includes('&lt;img'));
});

test('omits the reference row rather than printing an empty one', () => {
  const noRef = JSON.parse(JSON.stringify(receiptContext));
  noRef.payment.paystack_reference = null;
  assert.ok(!buildReceiptHtml(noRef, {}, 'RCPT-1').includes('<td>Reference</td>'));
});

// FEATURE — VAT compliance.
test('omits the VAT breakdown entirely for a payment recorded while VAT was disabled', () => {
  assert.ok(!buildReceiptHtml(receiptContext, {}, 'RCPT-1').includes('VAT'));
});

test('shows subtotal/VAT/total when the payment carries a VAT snapshot — inclusive', () => {
  const withVat = JSON.parse(JSON.stringify(receiptContext));
  withVat.payment.vat_rate = 7.5;
  withVat.payment.vat_inclusive = true;
  withVat.payment.vat_amount = 261.63; // amount(3,750,000) - amount/1.075, rounded
  const html = buildReceiptHtml(withVat, {}, 'RCPT-1');
  assert.ok(html.includes('VAT (7.5%)'));
  assert.ok(html.includes('<td>Subtotal</td>'));
  // Inclusive: the total line shows the SAME figure already received —
  // nothing is added on top of what was actually recorded.
  assert.ok(html.includes('<td>Total</td>'));
});

test('shows an "incl. VAT" total, not a bare Total, when the payment was exclusive', () => {
  const withVat = JSON.parse(JSON.stringify(receiptContext));
  withVat.payment.vat_rate = 7.5;
  withVat.payment.vat_inclusive = false;
  withVat.payment.vat_amount = 281_250; // 7.5% of 3,750,000
  const html = buildReceiptHtml(withVat, {}, 'RCPT-1');
  assert.ok(html.includes('Total (incl. VAT)'));
});

test('ignores a non-https logo url', () => {
  const html = buildReceiptHtml(receiptContext, { logo_url: 'file:///etc/passwd' }, 'RCPT-1');
  assert.ok(!html.includes('etc/passwd'));
});

// SECTION 5 — receipt header/footer customization. What a receipt actually
// STATES (amount, receipt number, installment breakdown) is never part of
// either override — only these two tests assert the boundary; every test
// above already proves the stated facts still render normally regardless.
test('a workspace header_html override replaces the default letterhead, rendered as-is (owner-authored, not escaped)', () => {
  const html = buildReceiptHtml(receiptContext, { company_name: 'Adron Homes' }, 'RCPT-1', {
    header_html: '<div class="my-letterhead"><b>Adron Homes Ltd</b></div>',
  });
  assert.ok(html.includes('<div class="my-letterhead"><b>Adron Homes Ltd</b></div>'), 'the override renders unescaped');
  assert.ok(!html.includes('<div class="company">Adron Homes</div>'), 'the default header is fully replaced, not appended alongside it');
  // What the receipt actually states is untouched by the header override.
  assert.ok(html.includes('₦3,750,000'));
  assert.ok(html.includes('RCPT-1'));
});

test('a workspace footer_html override replaces the default disclaimer/contact line', () => {
  const html = buildReceiptHtml(receiptContext, { address: '12 Admiralty Way, Lekki' }, 'RCPT-1', {
    footer_html: 'Queries: accounts@adronhomes.com',
  });
  assert.ok(html.includes('Queries: accounts@adronhomes.com'));
  assert.ok(!html.includes('12 Admiralty Way'), 'the default contact line is fully replaced');
  assert.ok(!html.includes('computer-generated receipt'), 'the default disclaimer is fully replaced too, not appended alongside the override');
});

test('show_logo: false hides the logo even when the branding has a valid logo in our own bucket', () => {
  const ownLogo = `${new URL(require('../config/env').supabase.url).origin}/storage/v1/object/public/public-assets/team-1/logo.png`;
  const withLogo = { company_name: 'Adron Homes', logo_url: ownLogo };
  const shown = buildReceiptHtml(receiptContext, withLogo, 'RCPT-1', { show_logo: true });
  const hidden = buildReceiptHtml(receiptContext, withLogo, 'RCPT-1', { show_logo: false });
  assert.ok(shown.includes('public-assets/team-1/logo.png'));
  assert.ok(!hidden.includes('public-assets/team-1/logo.png'));
  const offsite = buildReceiptHtml(receiptContext, { company_name: 'Adron Homes', logo_url: 'https://cdn.example.com/logo.png' }, 'RCPT-1', { show_logo: true });
  assert.ok(!offsite.includes('cdn.example.com'), 'C2-L9: a logo on another host is never put on a receipt');
});

test('show_developer_address: false drops the contact line but keeps the disclaimer sentence', () => {
  const branding = { company_name: 'Adron Homes', address: '12 Admiralty Way, Lekki', phone: '0803...' };
  const html = buildReceiptHtml(receiptContext, branding, 'RCPT-1', { show_developer_address: false });
  assert.ok(!html.includes('12 Admiralty Way'));
  assert.ok(html.includes('computer-generated receipt and is valid without alteration'));
});

test('no receiptTemplate row (a workspace that never customized this) renders exactly the stock layout', () => {
  const withTemplate = buildReceiptHtml(receiptContext, { company_name: 'Adron Homes' }, 'RCPT-1', null);
  const withoutArg = buildReceiptHtml(receiptContext, { company_name: 'Adron Homes' }, 'RCPT-1');
  assert.strictEqual(withTemplate, withoutArg, 'an explicit null and an omitted 4th argument must behave identically');
});

// ── CSV import ───────────────────────────────────────────────────────────
section('CSV import');

test('keeps a quoted comma inside one field', () => {
  const { records } = parseCsvToObjects('full_name,phone\n"Okonkwo, Adeyemi",08031234567');
  assert.strictEqual(records[0].full_name, 'Okonkwo, Adeyemi');
  assert.strictEqual(records[0].phone, '08031234567');
});

test('handles escaped quotes and embedded newlines', () => {
  const { records } = parseCsvToObjects('name,note\n"Bello","He said ""Friday""\nthen went quiet"');
  assert.strictEqual(records[0].note, 'He said "Friday"\nthen went quiet');
});

test('strips the BOM Excel writes, so the first column still matches', () => {
  const { headers } = parseCsvToObjects('﻿full_name,phone\nA,1');
  assert.strictEqual(headers[0], 'full_name');
});

test('normalizes header capitalization and spacing', () => {
  const { records } = parseCsvToObjects('Full Name,Unit Number\nAda,B12');
  assert.strictEqual(records[0].full_name, 'Ada');
  assert.strictEqual(records[0].unit_number, 'B12');
});

test('reports the spreadsheet row number, not the array index', () => {
  const { records } = parseCsvToObjects('name\nA\nB');
  assert.strictEqual(records[0].__row, 2, 'the header is row 1');
  assert.strictEqual(records[1].__row, 3);
});

test('reads amounts as developers actually paste them', () => {
  assert.strictEqual(parseAmount('₦45,000,000'), 45_000_000);
  assert.strictEqual(parseAmount('45000000.50'), 45_000_000.5);
  assert.strictEqual(parseAmount(''), null);
  assert.strictEqual(parseAmount('not a number'), null);
});

// AUDIT FIX (N4) — the letter prefix a keyboard actually types, not just
// the ₦ glyph a spreadsheet may or may not have a font for.
test('parseAmount strips N/NGN prefixes, the way a keyboard actually types Naira', () => {
  assert.strictEqual(parseAmount('N45,000,000'), 45_000_000);
  assert.strictEqual(parseAmount('NGN45,000,000'), 45_000_000);
  assert.strictEqual(parseAmount('NGN 45000000'), 45_000_000);
});

// AUDIT FIX (N4) — a cell holding ONLY currency notation, no digits, must
// not silently read as a real, valid zero (Number('') is 0 in JavaScript).
test('parseAmount treats a currency symbol with no digits as unparseable, not zero', () => {
  assert.strictEqual(parseAmount('₦'), null);
  assert.strictEqual(parseAmount('NGN'), null);
});

test('reads dates day-first, which is the local convention', () => {
  assert.strictEqual(parseDate('2026-03-01'), '2026-03-01');
  assert.strictEqual(parseDate('01/03/2026'), '2026-03-01');
  assert.strictEqual(parseDate(''), null);
});

// ── CSV export ───────────────────────────────────────────────────────────
section('CSV export');

test('quotes only what needs quoting, and doubles embedded quotes', () => {
  const csv = toCsv(
    [['Name', 'name'], ['Note', 'note']],
    [{ name: 'Okonkwo, Adeyemi', note: 'said "Friday"' }, { name: 'Bello', note: 'fine' }]
  );
  assert.ok(csv.includes('"Okonkwo, Adeyemi"'), 'a comma forces quotes');
  assert.ok(csv.includes('"said ""Friday"""'), 'quotes are doubled');
  assert.ok(csv.includes('Bello,fine'), 'plain values stay unquoted');
});

test('starts with a BOM so Excel does not mangle the Naira sign', () => {
  const csv = toCsv([['Amount', 'amount']], [{ amount: '₦45,000,000' }]);
  assert.strictEqual(csv.charCodeAt(0), 0xfeff);
  assert.ok(csv.includes('₦45,000,000'));
});

test('round-trips through the parser', () => {
  const rows = [{ full_name: 'Okonkwo, Adeyemi', phone: '08031234567' }];
  const csv = toCsv([['Full name', 'full_name'], ['Phone', 'phone']], rows);
  const { records } = parseCsvToObjects(csv);
  assert.strictEqual(records[0].full_name, 'Okonkwo, Adeyemi');
  assert.strictEqual(records[0].phone, '08031234567');
});

test('renders a missing value as empty rather than "null"', () => {
  const csv = toCsv([['Email', 'email']], [{ email: null }, {}]);
  assert.ok(!/null|undefined/.test(csv), csv);
});

// ── Email validation (PATCH /auth/me's email-change path) ────────────────
section('Email validation');

test('assertValidEmail accepts a normal address', () => {
  assert.doesNotThrow(() => auth.assertValidEmail('new-address@example.com'));
});

test('assertValidEmail rejects a string with no @ or domain', () => {
  assert.throws(() => auth.assertValidEmail('not-an-email'));
  assert.throws(() => auth.assertValidEmail('missing-domain@'));
  assert.throws(() => auth.assertValidEmail(''));
});

// ── Session invalidation ─────────────────────────────────────────────────
section('Session tokens');

test('issues a token carrying the session generation', () => {
  const token = auth.issueToken({ id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', email: 'a@b.c', token_version: 3 });
  const claims = jwt.verify(token, process.env.JWT_SECRET, { algorithms: ['HS256'] });
  assert.strictEqual(claims.tv, 3);
  assert.strictEqual(claims.id, claims.sub, 'both claim names are set for compatibility');
});

test('a user with no token_version still gets a usable token', () => {
  const token = auth.issueToken({ id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', email: 'b@c.d' });
  const claims = jwt.verify(token, process.env.JWT_SECRET, { algorithms: ['HS256'] });
  assert.strictEqual(claims.tv, 0, 'defaults to generation 0, matching the column default');
});

test('a staff token carries no audience, so the portal cannot accept it', () => {
  const token = auth.issueToken({ id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', email: 'c@d.e' });
  const claims = jwt.decode(token);
  assert.strictEqual(claims.aud, undefined);
});

test('a portal token carries aud:re-portal, so the staff API cannot accept it', () => {
  const token = portal.issuePortalToken({
    id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    organization_id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
    portal_token_version: 2,
  });
  const claims = jwt.decode(token);
  assert.strictEqual(claims.aud, 're-portal');
  assert.strictEqual(claims.v, 2);
  assert.strictEqual(claims.id, undefined, 'no subject claim the staff middleware would read');
});

test('portal link lifetime is capped, however PORTAL_TOKEN_TTL_DAYS is set', () => {
  // A link nobody remembers to revoke has to expire on its own eventually.
  assert.ok(env.portal.tokenTtlDays <= 90, `got ${env.portal.tokenTtlDays}`);
  assert.ok(env.portal.tokenTtlDays >= 1, `got ${env.portal.tokenTtlDays}`);
});

// ── Boot validation ──────────────────────────────────────────────────────
// env.assertRequired() calls process.exit(), so it has to run in a child
// process to be observable — same technique as the timezone-independence
// test above (execFileSync + a tiny inline script).
section('Boot validation — JWT_SECRET strength (src/config/env.js)');

function runEnvAssertRequired(jwtSecret) {
  const script = `
    process.env.SUPABASE_URL = 'http://localhost:54321';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'k';
    process.env.JWT_SECRET = ${JSON.stringify(jwtSecret)};
    const env = require(${JSON.stringify(path.join(__dirname, '../config/env'))});
    env.assertRequired();
    process.stdout.write('BOOTED');
  `;
  try {
    const stdout = execFileSync(process.execPath, ['-e', script], { encoding: 'utf8' });
    return { code: 0, stdout };
  } catch (err) {
    // execFileSync throws on a non-zero exit; the child's own streams are
    // still attached to the error.
    return { code: err.status, stdout: err.stdout, stderr: err.stderr };
  }
}

test('boots with a long, non-placeholder JWT_SECRET', () => {
  const result = runEnvAssertRequired('a-genuinely-random-secret-that-is-plenty-long-1234567890');
  assert.strictEqual(result.code, 0);
  assert.strictEqual(result.stdout, 'BOOTED');
});

test('refuses to boot with a JWT_SECRET under 32 characters', () => {
  const result = runEnvAssertRequired('too-short');
  assert.strictEqual(result.code, 1, 'must exit non-zero rather than booting with a weak secret');
  assert.match(result.stderr, /at least 32 characters/);
});

test('refuses to boot with the exact .env.example placeholder JWT_SECRET', () => {
  // The literal string shipped in .env.example — someone who copies the file
  // and forgets to replace this one line must not be able to boot with it.
  const result = runEnvAssertRequired('your-jwt-secret-minimum-32-characters');
  assert.strictEqual(result.code, 1);
  assert.match(result.stderr, /placeholder/);
});

// ── Password hashing — scrypt cost parameters ────────────────────────────
// (src/services/authService.js). Raised from {N:16384,r:8,p:1} to
// {N:65536,r:8,p:2} — this proves new hashes actually use the stronger
// parameters, AND that a hash produced under the OLD parameters (i.e. every
// existing user's row) still verifies: verifyPassword must read N/r/p from
// the stored hash string, never from the live SCRYPT constant, or raising
// this would have signed out (rejected the password of) every existing user
// at once.
async function runAuthServiceTests() {
  section('Password hashing — scrypt cost parameters (src/services/authService.js)');

  await testAsync('hashPassword now stores OWASP-strength parameters (N=65536, r=8, p=2)', async () => {
    const stored = await auth.hashPassword('a-perfectly-reasonable-password-1');
    const [scheme, n, r, p] = stored.split('$');
    assert.strictEqual(scheme, 'scrypt');
    assert.strictEqual(Number(n), 65536);
    assert.strictEqual(Number(r), 8);
    assert.strictEqual(Number(p), 2);
  });

  await testAsync('verifyPassword accepts the right password and rejects the wrong one against a new-parameter hash', async () => {
    const stored = await auth.hashPassword('correct horse battery staple 99');
    assert.strictEqual(await auth.verifyPassword('correct horse battery staple 99', stored), true);
    assert.strictEqual(await auth.verifyPassword('an entirely wrong guess', stored), false);
  });

  await testAsync('verifyPassword still accepts a hash produced under the OLD N=16384,r=8,p=1 parameters — raising the constant does not lock out existing users', async () => {
    // Built independently of authService's own hashPassword/SCRYPT constant,
    // in the exact legacy string shape, so this cannot pass merely because
    // hashPassword and verifyPassword agree with each other — it proves
    // verifyPassword honours whatever N/r/p is actually embedded in a
    // pre-existing row.
    const password = 'a legacy password predating this hardening change';
    const salt = crypto.randomBytes(16);
    const legacyKey = crypto.scryptSync(password.normalize('NFKC'), salt, 64, {
      N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024,
    });
    const legacyStored = `scrypt$16384$8$1$${salt.toString('hex')}$${legacyKey.toString('hex')}`;
    assert.strictEqual(await auth.verifyPassword(password, legacyStored), true);
    assert.strictEqual(await auth.verifyPassword('wrong password', legacyStored), false);
  });

  // ── findUserByEmail — exact match, not a LIKE-wildcard match ────────────
  section('findUserByEmail — exact match, not ILIKE (src/services/authService.js)');

  await testAsync('findUserByEmail queries with .eq(), never .ilike() — % and _ in a submitted address must not act as SQL wildcards', async () => {
    const original = supabaseAdmin.from;
    let calledWith = null;
    supabaseAdmin.from = (table) => {
      if (table !== 'users') return original(table);
      const builder = {
        select: () => builder,
        ilike: (column, value) => { calledWith = { method: 'ilike', column, value }; return builder; },
        eq: (column, value) => { calledWith = { method: 'eq', column, value }; return builder; },
        maybeSingle: async () => ({ data: null, error: null }),
      };
      return builder;
    };
    try {
      await auth.findUserByEmail('Someone+Wildcard%@Example.com');
    } finally {
      supabaseAdmin.from = original;
    }
    assert.strictEqual(calledWith?.method, 'eq');
    assert.strictEqual(calledWith?.column, 'email');
    // normalizeEmail lowercases/trims but does not escape % or _ — an exact
    // .eq() match is what makes that safe; .ilike() would have treated the
    // submitted value's own '%' as a wildcard rather than a literal character.
    assert.strictEqual(calledWith?.value, 'someone+wildcard%@example.com');
  });

  // ── Login — lockout must not be an existence oracle ─────────────────────
  section('Login — lockout is not an existence oracle (src/services/authService.js)');

  await testAsync('a locked account and a nonexistent account produce the exact same 401 — never a distinct status for "this account exists and is locked"', async () => {
    const original = supabaseAdmin.from;
    const lockedUser = {
      id: 'user-locked-1',
      email: 'locked@example.com',
      password_hash: await auth.hashPassword('the-real-password-0000'),
      locked_until: new Date(Date.now() + 10 * 60_000).toISOString(),
      failed_login_count: 5,
    };
    supabaseAdmin.from = (table) => {
      if (table !== 'users') return original(table);
      const builder = {
        select: () => builder,
        eq: (column, value) => { builder._email = value; return builder; },
        maybeSingle: async () => ({
          data: builder._email === 'locked@example.com' ? lockedUser : null,
          error: null,
        }),
        update: () => ({ eq: async () => ({ error: null }) }),
      };
      return builder;
    };

    try {
      let lockedErr;
      try {
        // Even the CORRECT password must be refused without ever being
        // checked, while the account is locked.
        await auth.login({ email: 'locked@example.com', password: 'the-real-password-0000' });
      } catch (err) { lockedErr = err; }
      assert.ok(lockedErr, 'a locked account must still refuse to sign in');
      assert.strictEqual(lockedErr.statusCode, 401);
      assert.strictEqual(lockedErr.message, 'Incorrect email or password.');

      let missingErr;
      try {
        await auth.login({ email: 'nobody-such-account@example.com', password: 'whatever-guess-0000' });
      } catch (err) { missingErr = err; }
      assert.ok(missingErr);
      assert.strictEqual(missingErr.statusCode, lockedErr.statusCode, 'status code must match the nonexistent-account case exactly');
      assert.strictEqual(missingErr.message, lockedErr.message, 'message must match the nonexistent-account case exactly');
    } finally {
      supabaseAdmin.from = original;
    }
  });
}

// ── Session middleware — team lookup must fail CLOSED on a transient error ──
// (src/middleware/auth.js). The token_version check earlier in the same
// file already fails open ONLY for 42P01/42703 (a genuine schema gap) and
// closed (503) on everything else; the team-membership lookup used to fail
// open on EVERY error, which orgContext.js then reads as req.orgId =
// user.id / req.orgRole = 'owner' — silently demoting a real team member to
// a solo-workspace "owner" of their own id during a transient DB hiccup.
async function runAuthMiddlewareTests() {
  section('Session middleware — team lookup fails closed on a transient error (src/middleware/auth.js)');

  function fakeReqRes(token) {
    const req = { headers: { authorization: `Bearer ${token}` } };
    let statusCode = null;
    let body = null;
    const res = {
      status(code) { statusCode = code; return this; },
      json(payload) { body = payload; return this; },
    };
    return { req, res, outcome: () => ({ statusCode, body }) };
  }

  function withFakeAuthLookup({ usersRow, teamMembersError, sessionRow = null }, fn) {
    const original = supabaseAdmin.from;
    supabaseAdmin.from = (table) => {
      if (table === 'users') {
        return { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: usersRow, error: null }) }) }) };
      }
      if (table === 'team_members') {
        return {
          select: () => ({
            eq: () => ({
              eq: () => ({
                order: async () => ({ data: null, error: teamMembersError }),
              }),
            }),
          }),
        };
      }
      // SECTION 3 — re_sessions. Defaults to "no existing row" (not
      // revoked) and a harmless no-op thenable for the fire-and-forget
      // upsert — without this branch, the real supabaseAdmin.from would
      // reach out over the network to the dummy Supabase URL every
      // logic.test.js run sets at the top of this file. sessionRow lets an
      // individual test simulate a revoked session.
      if (table === 're_sessions') {
        return {
          select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: sessionRow, error: null }) }) }),
          upsert: () => Promise.resolve({ data: null, error: null }),
        };
      }
      return original(table);
    };
    return fn().finally(() => { supabaseAdmin.from = original; });
  }

  await testAsync('a transient team-membership lookup error fails CLOSED (503), never silently falls through to a solo-owner session', async () => {
    const token = jwt.sign({ id: 'user-1', tv: 0 }, env.jwt.secret, { algorithm: 'HS256' });
    const { req, res, outcome } = fakeReqRes(token);
    let nextCalled = false;

    await withFakeAuthLookup(
      {
        usersRow: { token_version: 0, email_verified_at: '2026-01-01' },
        teamMembersError: { code: '57014', message: 'canceling statement due to statement timeout' },
      },
      () => authenticate(req, res, () => { nextCalled = true; }),
    );

    assert.strictEqual(nextCalled, false, 'next() must not run — a demoted req.user must never reach a route handler');
    assert.strictEqual(outcome().statusCode, 503);
  });

  await testAsync('a genuinely missing team_members table (42P01) still degrades to a solo account, unchanged', async () => {
    const token = jwt.sign({ id: 'user-1', tv: 0 }, env.jwt.secret, { algorithm: 'HS256' });
    const { req, res, outcome } = fakeReqRes(token);
    let nextCalled = false;

    await withFakeAuthLookup(
      {
        usersRow: { token_version: 0, email_verified_at: '2026-01-01' },
        teamMembersError: { code: '42P01', message: 'relation "team_members" does not exist' },
      },
      () => authenticate(req, res, () => { nextCalled = true; }),
    );

    assert.strictEqual(nextCalled, true);
    assert.strictEqual(req.user.team_id, null);
    assert.strictEqual(req.user.role, null);
    assert.strictEqual(outcome().statusCode, null, 'no error response was sent — the request proceeded as a solo account');
  });

  // SECTION 3 — a revoked session must 401 even though the JWT signature is
  // still valid and unexpired, the same "a valid signature is not a live
  // session" guarantee token_version already gives every token this user
  // holds, scoped here to just the one token DELETE /auth/sessions/:id
  // targeted.
  section('Session middleware — a revoked session is rejected even with a valid, unexpired signature (src/middleware/auth.js)');

  await testAsync('a token whose re_sessions row is revoked gets 401, and next() never runs', async () => {
    const token = jwt.sign({ id: 'user-1', tv: 0 }, env.jwt.secret, { algorithm: 'HS256' });
    const { req, res, outcome } = fakeReqRes(token);
    let nextCalled = false;

    await withFakeAuthLookup(
      {
        usersRow: { token_version: 0, email_verified_at: '2026-01-01' },
        teamMembersError: null,
        sessionRow: { revoked_at: '2026-01-01T00:00:00.000Z' },
      },
      () => authenticate(req, res, () => { nextCalled = true; }),
    );

    assert.strictEqual(nextCalled, false, 'a revoked session must never reach a route handler');
    assert.strictEqual(outcome().statusCode, 401);
  });

  await testAsync('a token with no re_sessions row yet (first-ever request) proceeds normally', async () => {
    const token = jwt.sign({ id: 'user-1', tv: 0 }, env.jwt.secret, { algorithm: 'HS256' });
    const { req, res, outcome } = fakeReqRes(token);
    let nextCalled = false;

    await withFakeAuthLookup(
      {
        usersRow: { token_version: 0, email_verified_at: '2026-01-01' },
        teamMembersError: null,
        sessionRow: null,
      },
      () => authenticate(req, res, () => { nextCalled = true; }),
    );

    assert.strictEqual(nextCalled, true);
    assert.strictEqual(outcome().statusCode, null);
  });
}


// ── Phone numbers: ONE reader (frontend/phone.js) ─────────────────────────
// Five readers used to disagree; the loosest, the browser's waNumber, accepted any 13
// digits beginning 234 (its only test was the length). These tests pin the one reader's
// rules, show that every caller uses it, and — the mutation test — show that the loose
// check coming back would be caught.
async function runPhoneTests() {
  section('Phone numbers — one reader, one set of rules');
  const phone = require('../utils/phone');
  const fs = require('fs');
  const pathMod = require('path');

  // The rules, written once as assertions about any parsePhone-shaped function, so the
  // same assertions can be pointed at the real reader and at a deliberately broken one.
  function assertPhoneRules(parsePhone) {
    const ng = (raw) => { const p = parsePhone(raw); assert.ok(p.valid && p.kind === 'nigerian' && p.digits === '2348031234567', `${JSON.stringify(raw)} should be 2348031234567, got ${JSON.stringify(p)}`); };
    const bad = (raw) => { const p = parsePhone(raw); assert.ok(!p.valid && p.digits == null, `${JSON.stringify(raw)} must be invalid, got ${JSON.stringify(p)}`); };
    // valid, in every written form
    ['08031234567', '8031234567', '+2348031234567', '2348031234567', '234 803 123 4567', '+234 803 123 4567',
      '0803 123 4567', '0803-123-4567', '(0803) 123 4567', '234(0)803 123 4567', '+234 (0)803-123-4567', '002348031234567', '2340803 1234567'].forEach(ng);
    // 12 digits, 14 digits, wrong prefix, letters, empty
    ['234803123456', '23480312345678', '2346031234567', '2341031234567', '2349999999999x', 'abc', 'call me',
      '0803 123 4567 ext 2', '', '   ', null, undefined, '06031234567', '0803123456', '080312345678', '+0803123456', '+', '08+031234567'].forEach(bad);
    // the 13-digit bug itself: 13 digits starting 234 that are not a Nigerian mobile number
    ['2340000000000', '2341234567890', '2346000000000', '2345000000000'].forEach(bad);
    // another country is accepted, flagged unverified — not rejected
    for (const raw of ['+44 7700 900123', '+44 (0)7700 900123', '0044 7700 900123', '+447700900123']) {
      const p = parsePhone(raw);
      assert.ok(p.valid && p.kind === 'international' && p.verified === false && p.digits === '447700900123', `${raw}: ${JSON.stringify(p)}`);
    }
    // ...but only when it says so: no + and no 00 is never read as foreign
    bad('447700900123'); bad('70312345678'); bad('1234567890');
    // and it must be plausible
    bad('+44 12'); bad('+441234567890123456');
  }

  test('the reader: every written form of a Nigerian number, the bad ones, and international', () => {
    assertPhoneRules(phone.parsePhone);
  });

  test('the original is kept; the states are the three the database stores', () => {
    const { stateOf, STATUS } = require('../utils/phoneState');
    const a = stateOf('0803 123 4567');
    assert.deepStrictEqual([a.original, a.status, a.e164], ['0803 123 4567', STATUS.VALID_NG, '+2348031234567']);
    const b = stateOf('+44 7700 900123');
    assert.deepStrictEqual([b.status, b.e164, b.sendable], [STATUS.INTERNATIONAL, '+447700900123', true]);
    const c = stateOf('2348031234567890');
    assert.deepStrictEqual([c.original, c.status, c.e164, c.sendable], ['2348031234567890', STATUS.INVALID, null, false]);
    assert.ok(c.message && c.message.length > 10, 'an invalid number says why, in words');
    const d = stateOf('');
    assert.deepStrictEqual([d.status, d.e164, d.blank], [null, null, true]);
  });

  // MUTATION. Put the old loose behaviour back into the real source and the same assertions
  // must fail. If this test ever passes with the mutation applied, the suite above has gone blind.
  test('mutation: restoring the loose "any 13 digits after 234" check makes the rules fail', () => {
    const src = require('./support/sourceText').readSourceLf(pathMod.join(__dirname, '../../frontend/phone.js'));
    const strict = "var NG_NATIONAL = /^[789]\\d{9}$/;";
    assert.strictEqual(src.split(strict).length - 1, 1, 'the mutation target must exist exactly once');
    const mutate = (text) => {
      const m = { exports: {} };
      new Function('module', 'window', text)(m, undefined);
      return m.exports.parsePhone;
    };
    assert.doesNotThrow(() => assertPhoneRules(mutate(src)), 'the unmutated source passes');
    const loose = src.replace(strict, 'var NG_NATIONAL = /^\\d{10}$/;');   // any 10 digits after 234 = any 13-digit number
    assert.notStrictEqual(loose, src);
    assert.throws(() => assertPhoneRules(mutate(loose)), /must be invalid|should be/, 'the loose check must be caught');
    // and the old waNumber, verbatim in spirit: "is it 13 digits?"
    const oldWaNumber = (p) => {
      let d = String(p || '').replace(/\D/g, '');
      if (!d) return null;
      if (d.indexOf('00') === 0 && d.length > 2) d = d.slice(2);
      const n = d.indexOf('234') === 0 ? d : d.charAt(0) === '0' ? '234' + d.slice(1) : d.length === 10 ? '234' + d : d;
      return n.length === 13 ? n : null;
    };
    assert.strictEqual(oldWaNumber('2340000000000'), '2340000000000', 'the old check let this through');
    assert.strictEqual(waNumber('2340000000000'), null, 'the browser link builder no longer does');
    assert.strictEqual(waLink('2341999999999'), null);
  });

  test('the browser link builder is the shared reader: Nigerian and international get a link, the rest none', () => {
    assert.strictEqual(waNumber('0803 123 4567'), '2348031234567');
    assert.strictEqual(waNumber('234(0)803 123 4567'), '2348031234567');
    assert.strictEqual(waNumber('+44 7700 900123'), '447700900123');
    assert.strictEqual(waNumber('234803123456'), null);
    assert.strictEqual(waNumber('23480312345678'), null);
    assert.strictEqual(waNumber('call me'), null);
    assert.strictEqual(waLink('+44 7700 900123'), 'https://web.whatsapp.com/send?phone=447700900123');
  });

  test('the import wizard (browser), the server import and the sender agree on every input', () => {
    const imp = require('../services/simpleImportService');
    const { normalizeNigerianPhone } = require('../services/notificationService');
    const inputs = ['08031234567', '0803 123 4567', '+234 803 123 4567', '234(0)803 123 4567', '+44 7700 900123', '234803123456',
      '23480312345678', '2346031234567', 'abc', '', '447700900123', '+44 12', '8031234567', '002348031234567'];
    for (const raw of inputs) {
      const reader = phone.toWhatsAppDigits(raw);
      assert.strictEqual(imp.normalizePhone(raw), reader, `import ${raw}`);
      assert.strictEqual(normalizeNigerianPhone(raw), reader, `send ${raw}`);
      assert.strictEqual(waNumber(raw), reader, `browser link ${raw}`);
      const row = imp.validateCustomerRow({ full_name: 'Ada', phone: raw });
      assert.strictEqual(Boolean(row.value), Boolean(reader), `import row ${raw}`);
      if (row.error && raw) assert.match(row.error, /invalid phone number/, raw);
    }
  });

  test('portal contact change uses the reader: stored as +<digits>, invalid and non-numbers refused', () => {
    const cc = require('../services/contactChangeService');
    assert.strictEqual(cc.normalisePhone('0803 123 4567'), '+2348031234567');
    assert.strictEqual(cc.normalisePhone('+44 (0)7700 900123'), '+447700900123');
    for (const bad of ['234803123456', '23480312345678', '2346031234567', 'call me', '123', '']) assert.strictEqual(cc.normalisePhone(bad), null, bad);
  });

  // DUPLICATES — the same buyer, however the number was typed.
  test('duplicate detection: "0803 123 4567" and "+234 803 123 4567" are the same buyer', () => {
    assert.ok(phone.samePhone('0803 123 4567', '+234 803 123 4567'));
    assert.ok(phone.samePhone('234(0)803 123 4567', '08031234567'));
    assert.ok(!phone.samePhone('0803 123 4567', '0803 123 4568'));
    assert.ok(!phone.samePhone('abc', 'abc'), 'two unusable numbers are never "the same"');
    assert.ok(!phone.samePhone('', ''));

    const imp = require('../services/simpleImportService');
    // against what is already in the workspace
    const existing = new Set(['0803 123 4567'].map(imp.normalizePhone));
    const r1 = imp.validateRows('customers', [{ full_name: 'Ada', phone: '+234 803 123 4567' }], existing);
    assert.strictEqual(r1.valid.length, 0);
    assert.match(r1.errors[0].error, /already exists/);
    // within the file
    const r2 = imp.validateRows('customers', [{ full_name: 'A', phone: '0803 123 4567' }, { full_name: 'B', phone: '+234 803 123 4567' }, { full_name: 'C', phone: '0803 123 4568' }]);
    assert.deepStrictEqual(r2.valid.map((v) => v.full_name), ['A', 'C']);
    assert.match(r2.errors[0].error, /duplicate of an earlier row/);
    // the history import's matching key, and a number with no key matching nothing
    const key = require('../routes/imports').phoneKey;
    assert.strictEqual(key('0803 123 4567'), key('+234 803 123 4567'));
    assert.strictEqual(key('abc'), null);
    assert.notStrictEqual(key('+44 7700 900123'), key('0770 090 0123'), 'a foreign number is not a Nigerian one that shares its last ten digits');
    // the portal: asking for the number already on file is refused as unchanged
    const cc = require('../services/contactChangeService');
    assert.strictEqual(cc.normalisePhone('+234 803 123 4567'), cc.normalisePhone('0803 123 4567'));
  });

  await testAsync('an invalid number is never sent to: skipped, logged, no request to the provider', async () => {
    const notify = require('../services/notificationService');
    const { supabaseAdmin } = require('../middleware/orgContext');
    const realFrom = supabaseAdmin.from;
    const realFetch = global.fetch;
    const rows = [];
    let fetched = 0;
    supabaseAdmin.from = (table) => ({ insert: async (row) => { rows.push({ table, row }); return { error: null }; } });
    global.fetch = async () => { fetched += 1; throw new Error('the provider must not be called'); };
    try {
      for (const send of [notify.sendSms, notify.sendWhatsApp]) {
        const bad = await send({ orgId: 'org-1', to: '23480312345678', body: 'hello' });
        assert.strictEqual(bad.status, 'skipped');
        assert.match(bad.reason, /invalid phone number/);
        const blank = await send({ orgId: 'org-1', to: '  ', body: 'hello' });
        assert.deepStrictEqual([blank.status, blank.reason], ['skipped', 'no recipient']);
      }
      assert.strictEqual(fetched, 0);
      assert.strictEqual(rows.length, 2, 'each invalid number is logged as skipped; a blank one is not');
      assert.ok(rows.every((r) => r.table === 're_notifications' && r.row.status === 'skipped' && /invalid phone number/.test(r.row.error)));
    } finally {
      supabaseAdmin.from = realFrom;
      global.fetch = realFetch;
    }
  });

  // WhatsApp inbound: which buyer wrote? A stored "0803 123 4567" must be found.
  await testAsync('inbound WhatsApp matches a buyer whose number is stored with spaces, by phone_e164', async () => {
    const bot = require('../services/whatsappBotService');
    const { supabaseAdmin } = require('../middleware/orgContext');
    const realFrom = supabaseAdmin.from;
    const likeToRegExp = (pattern) => new RegExp('^' + pattern.split('%').map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$', 'i');
    // A small stand-in for PostgREST over re_customers: eq / is / ilike / limit, and a missing column.
    const fakeCustomers = (rows, { noE164Column = false } = {}) => {
      const queries = [];
      const from = (table) => {
        assert.strictEqual(table, 're_customers');
        const tests = [];
        let failed = null;
        const note = (col) => { if (col === 'phone_e164' && noE164Column) failed = { code: '42703', message: 'column re_customers.phone_e164 does not exist' }; };
        const chain = {
          select() { return chain; },
          eq(col, v) { note(col); tests.push((r) => r[col] === v); return chain; },
          is(col, v) { note(col); tests.push((r) => (r[col] === undefined ? null : r[col]) === v); return chain; },
          ilike(col, pattern) { const re = likeToRegExp(pattern); tests.push((r) => re.test(String(r[col] == null ? '' : r[col]))); return chain; },
          limit() { return chain; },
          then(resolve, reject) {
            queries.push(tests.length);
            const out = failed ? { data: null, error: failed } : { data: rows.filter((r) => tests.every((t) => t(r))), error: null };
            return Promise.resolve(out).then(resolve, reject);
          },
        };
        return chain;
      };
      return { from, queries };
    };
    const row = (id, phone, e164, org = 'org-1') => ({ id, organization_id: org, full_name: id, phone, phone_e164: e164, email: null, whatsapp_opt_out: false });
    try {
      // The old pre-filter, for the record: a LIKE on the last ten digits cannot see through the spaces.
      assert.ok(!likeToRegExp('%8031234567').test('0803 123 4567'), 'the text match misses a spaced number — the bug');

      const book = [
        row('spaced', '0803 123 4567', '+2348031234567'),
        row('dashed-plus', '+234-805-111-2222', '+2348051112222'),
        row('abroad', '+44 (0)7700 900123', '+447700900123'),
        row('legacy-plain', '08099998888', null),            // before the backfill
        row('elsewhere', '0803 123 4567', '+2348031234567', 'org-2'),
      ];
      let fake = fakeCustomers(book); supabaseAdmin.from = fake.from;
      assert.strictEqual((await bot.findCustomerByWhatsAppNumber('org-1', '2348031234567')).id, 'spaced');
      assert.strictEqual((await bot.findCustomerByWhatsAppNumber('org-1', '2348051112222')).id, 'dashed-plus');
      assert.strictEqual((await bot.findCustomerByWhatsAppNumber('org-1', '447700900123')).id, 'abroad', 'a +44 number matches its wa_id');
      assert.strictEqual((await bot.findCustomerByWhatsAppNumber('org-1', '2348099998888')).id, 'legacy-plain', 'a buyer not yet normalised is still found');
      assert.strictEqual(await bot.findCustomerByWhatsAppNumber('org-1', '2348031230000'), null, 'a different number matches nobody');
      assert.strictEqual(await bot.findCustomerByWhatsAppNumber('org-2', '2348051112222'), null, 'another workspace\'s buyer is never returned');
      assert.strictEqual(await bot.findCustomerByWhatsAppNumber('org-1', 'not a number'), null);
      // The stored form is only a way to find candidates: a stale one is rejected by the reader.
      fake = fakeCustomers([row('stale', '0803 123 9999', '+2348031234567')]); supabaseAdmin.from = fake.from;
      assert.strictEqual(await bot.findCustomerByWhatsAppNumber('org-1', '2348031234567'), null, 'phone_e164 alone is not trusted');
      // A found buyer takes one query; only a miss falls back to the unnormalised rows.
      fake = fakeCustomers(book); supabaseAdmin.from = fake.from;
      await bot.findCustomerByWhatsAppNumber('org-1', '2348031234567');
      assert.strictEqual(fake.queries.length, 1);
      // A database that has not had migration 114 yet: the old text match still works.
      fake = fakeCustomers(book, { noE164Column: true }); supabaseAdmin.from = fake.from;
      assert.strictEqual((await bot.findCustomerByWhatsAppNumber('org-1', '2348099998888')).id, 'legacy-plain');
    } finally {
      supabaseAdmin.from = realFrom;
    }
  });
}

// ── Phone numbers ────────────────────────────────────────────────────────
section('Nigerian phone numbers');

test('normalizes every form a buyer list contains', () => {
  assert.strictEqual(normalizeNigerianPhone('08031234567'), '2348031234567');
  assert.strictEqual(normalizeNigerianPhone('+234 803 123 4567'), '2348031234567');
  assert.strictEqual(normalizeNigerianPhone('234-803-123-4567'), '2348031234567');
  assert.strictEqual(normalizeNigerianPhone('8031234567'), '2348031234567');
  assert.strictEqual(normalizeNigerianPhone(''), null);
});

// waNumber() is the frontend's own normalizer, feeding WhatsApp links
// directly — a different file from notificationService's
// normalizeNigerianPhone above, tested separately because a bug here renders
// a broken link in the browser, not just a malformed outbound SMS.
test('waNumber accepts every normal form and produces exactly 13 digits', () => {
  assert.strictEqual(waNumber('08031234567'), '2348031234567');
  assert.strictEqual(waNumber('+234 803 123 4567'), '2348031234567');
  assert.strictEqual(waNumber('234-803-123-4567'), '2348031234567');
  assert.strictEqual(waNumber('8031234567'), '2348031234567');
});

test('waNumber returns null for anything that does not normalize to 13 digits', () => {
  // A landline-length or partially-pasted number.
  assert.strictEqual(waNumber('803 123 456'), null);
  // Too long — an extra digit, or a non-Nigerian number.
  assert.strictEqual(waNumber('070312345678'), null);
  assert.strictEqual(waNumber(''), null);
  assert.strictEqual(waNumber(null), null);
});

test('waLink renders no link at all for a number waNumber rejects', () => {
  // A broken link — one WhatsApp opens and then refuses — is worse than no
  // link, because it looks like it should have worked.
  assert.strictEqual(waLink('12345'), null);
  // web.whatsapp.com/send, not wa.me — wa.me hands off to the desktop app,
  // which answers "invalid number" for a genuinely valid one on a machine
  // that has never linked it to a phone. web.whatsapp.com/send stays in the
  // browser instead.
  assert.strictEqual(waLink('08031234567'), 'https://web.whatsapp.com/send?phone=2348031234567');
});

// naturalSort backs the Units screen, the reservation modal's unit dropdown
// and the bulk generator — a plain string sort would put A10 before A2 the
// moment a project passes nine units.
test('naturalSort orders unit numbers numerically within a prefix, not alphabetically', () => {
  const input = ['A10', 'A2', 'A100', 'A1', 'B1', 'A11'];
  assert.deepStrictEqual(
    input.slice().sort(naturalSort),
    ['A1', 'A2', 'A10', 'A11', 'A100', 'B1']
  );
});

// matchImportColumn drives the CSV import mapping step's auto-selected
// dropdowns — every variation named in the spec must resolve to the same
// canonical field regardless of case, punctuation or spacing.
test('matchImportColumn auto-matches every known header variation', () => {
  assert.strictEqual(matchImportColumn('unit_number', 'units'), 'unit_number');
  assert.strictEqual(matchImportColumn('Unit No.', 'units'), 'unit_number');
  assert.strictEqual(matchImportColumn('Unit Number', 'units'), 'unit_number');
  assert.strictEqual(matchImportColumn('unit no', 'units'), 'unit_number');
  assert.strictEqual(matchImportColumn('unit', 'units'), 'unit_number');

  assert.strictEqual(matchImportColumn('list_price', 'units'), 'list_price');
  assert.strictEqual(matchImportColumn('Price', 'units'), 'list_price');
  assert.strictEqual(matchImportColumn('Price (₦)', 'units'), 'list_price');
  assert.strictEqual(matchImportColumn('price', 'units'), 'list_price');
  assert.strictEqual(matchImportColumn('amount', 'units'), 'list_price');

  assert.strictEqual(matchImportColumn('unit_type', 'units'), 'unit_type');
  assert.strictEqual(matchImportColumn('Type', 'units'), 'unit_type');
  assert.strictEqual(matchImportColumn('type', 'units'), 'unit_type');

  assert.strictEqual(matchImportColumn('size_sqm', 'units'), 'size_sqm');
  assert.strictEqual(matchImportColumn('Size', 'units'), 'size_sqm');
  assert.strictEqual(matchImportColumn('size', 'units'), 'size_sqm');
  assert.strictEqual(matchImportColumn('sqm', 'units'), 'size_sqm');

  assert.strictEqual(matchImportColumn('full_name', 'customers'), 'full_name');
  assert.strictEqual(matchImportColumn('Name', 'customers'), 'full_name');
  assert.strictEqual(matchImportColumn('name', 'customers'), 'full_name');
  assert.strictEqual(matchImportColumn('Full Name', 'customers'), 'full_name');
  assert.strictEqual(matchImportColumn('buyer name', 'customers'), 'full_name');

  assert.strictEqual(matchImportColumn('phone', 'customers'), 'phone');
  assert.strictEqual(matchImportColumn('Phone', 'customers'), 'phone');
  assert.strictEqual(matchImportColumn('Phone Number', 'customers'), 'phone');
  assert.strictEqual(matchImportColumn('mobile', 'customers'), 'phone');

  assert.strictEqual(matchImportColumn('email', 'customers'), 'email');
  assert.strictEqual(matchImportColumn('Email', 'customers'), 'email');
});

test('matchImportColumn defaults an unrecognized header to skip (null)', () => {
  assert.strictEqual(matchImportColumn('Referral Source Notes', 'units'), null);
  assert.strictEqual(matchImportColumn('Internal ID', 'customers'), null);
  assert.strictEqual(matchImportColumn('', 'units'), null);
  assert.strictEqual(matchImportColumn('unit_number', 'not_a_real_kind'), null);
});

// remapCsv is what actually turns a mapping into the CSV the backend receives
// — columns mapped to null (Skip this column) must vanish from both the
// header and every data row, without disturbing the columns kept.
test('remapCsv drops skipped columns and renames the ones kept', () => {
  const csv = 'Unit No.,Notes,Price (₦)\nB12,corner unit,45000000\nB13,,52000000';
  const mapping = { 0: 'unit_number', 1: null, 2: 'list_price' };
  assert.strictEqual(
    remapCsv(csv, mapping),
    'unit_number,list_price\r\nB12,45000000\r\nB13,52000000'
  );
});

// ── RBAC — the permission matrix (migrations/016) ────────────────────────
//
// canAccess(role, action) is what every route's requirePermission() and
// assertPermission() call actually checks (src/middleware/rbac.js), so
// asserting against it directly here is equivalent to asserting "this route
// 403s for this role" — without needing a live server or a database, which
// this offline suite deliberately has neither of.
section('RBAC — permission matrix');

test('owner can access every action in the matrix', () => {
  var { PERMISSIONS } = require('../services/permissions');
  for (const action of Object.keys(PERMISSIONS)) {
    assert.ok(canAccess('owner', action), `owner should be allowed: ${action}`);
  }
});

test('a solo account (null role) is treated as owner', () => {
  assert.strictEqual(normalizeRole(null), 'owner');
  assert.ok(canAccess(null, 'payments.waive'));
  assert.ok(canAccess(null, 'settings.write'));
  assert.ok(canAccess(null, 'reports.investor'));
});

test('an unrecognised role string is treated as the least-privileged role, not trusted', () => {
  assert.strictEqual(normalizeRole('super-admin'), 'sales_rep');
  assert.strictEqual(canAccess('super-admin', 'payments.waive'), false);
});

// Sales Director gets 403 on waive, delete, investor report, paid commission
// approval — all four are owner-only, exactly the tier a director is not in.
test('sales_director is refused: waive, delete, investor report, mark commission paid', () => {
  assert.strictEqual(canAccess('sales_director', 'payments.waive'), false);
  assert.strictEqual(canAccess('sales_director', 'recycle.delete'), false);
  assert.strictEqual(canAccess('sales_director', 'reports.investor'), false);
  assert.strictEqual(canAccess('sales_director', 'commissions.markPaid'), false);
});

// SECTION 1 — multi-branch/multi-company: folding a workspace into or out of
// a group is owner-level by the same reasoning as turning a solo workspace
// into a team — only sales_director and below are checked here since
// permissions.js already asserts owner passes every action in the matrix.
test('group.manage (create/attach/detach a branch) is owner-only', () => {
  assert.ok(canAccess('owner', 'group.manage'));
  assert.strictEqual(canAccess('sales_director', 'group.manage'), false);
  assert.strictEqual(canAccess('sales_rep', 'group.manage'), false);
  assert.strictEqual(canAccess('collections', 'group.manage'), false);
  assert.strictEqual(canAccess('documentation', 'group.manage'), false);
});

// SECTION 2 — construction milestones: "Add milestone management UI to the
// Projects screen — owner and sales_director only" from the product spec.
// Reading progress stays open to everyone who can read inventory at all
// (inventory.read is ALL), asserted at the route level, not here.
test('construction.manage is owner + sales_director only', () => {
  assert.ok(canAccess('owner', 'construction.manage'));
  assert.ok(canAccess('sales_director', 'construction.manage'));
  assert.strictEqual(canAccess('sales_rep', 'construction.manage'), false);
  assert.strictEqual(canAccess('collections', 'construction.manage'), false);
  assert.strictEqual(canAccess('documentation', 'construction.manage'), false);
});

test('sequenceProgressPercent reads position in the five-stage sequence, not the milestone\'s own completion %', () => {
  // "You are now X% closer to your handover date" — reaching stage 3 of 5
  // (Roofing) is 60% of the way through the SEQUENCE regardless of how far
  // along Roofing's own tracked percentage happens to sit.
  assert.strictEqual(sequenceProgressPercent('Foundation'), 20);
  assert.strictEqual(sequenceProgressPercent('Superstructure'), 40);
  assert.strictEqual(sequenceProgressPercent('Roofing'), 60);
  assert.strictEqual(sequenceProgressPercent('Finishing'), 80);
  assert.strictEqual(sequenceProgressPercent('Handover'), 100);
});

test('MILESTONE_NAMES is the fixed five, in order', () => {
  assert.deepStrictEqual(MILESTONE_NAMES, ['Foundation', 'Superstructure', 'Roofing', 'Finishing', 'Handover']);
});

test('currentMilestoneSummary picks the first not-yet-completed stage', () => {
  const milestones = MILESTONE_NAMES.map((name, i) => ({
    id: `m-${i}`, name, status: i < 2 ? 'completed' : 'pending', completion_percentage: i < 2 ? 100 : 0,
    target_date: null, completed_date: i < 2 ? '2026-01-01' : null, photos: [],
  }));
  const current = currentMilestoneSummary(milestones);
  assert.strictEqual(current.name, 'Roofing'); // first non-completed: index 2
});

test('currentMilestoneSummary falls back to the last stage once every milestone is completed', () => {
  const milestones = MILESTONE_NAMES.map((name) => ({
    id: name, name, status: 'completed', completion_percentage: 100,
    target_date: null, completed_date: '2026-01-01', photos: [],
  }));
  const current = currentMilestoneSummary(milestones);
  assert.strictEqual(current.name, 'Handover');
});

test('currentMilestoneSummary surfaces the LATEST photo, not the first', () => {
  const milestones = [{
    id: 'm-1', name: 'Foundation', status: 'in_progress', completion_percentage: 50,
    target_date: null, completed_date: null,
    photos: [{ url: 'https://x/first.jpg' }, { url: 'https://x/latest.jpg' }],
  }];
  assert.strictEqual(currentMilestoneSummary(milestones).latest_photo_url, 'https://x/latest.jpg');
});

// SECTION 3 — buyer credit scoring. computeFromHistory is the pure core of
// creditScoreService (computeBreakdown/recompute wrap it with a database
// read and write) — fixtures below mirror exactly the shape
// loadCustomerHistory hands it: reservations carrying escalation_stage and
// nested installment schedules, plus a flat promises array.
function schedRow(status, dueDate, paidAt) {
  return { status, due_date: dueDate, paid_at: paidAt };
}
function reservation(stage, rows) {
  return { escalation_stage: stage, re_installment_plans: [{ re_installment_schedule: rows }] };
}

test('computeFromHistory scores a buyer with no history at all as a perfect 100', () => {
  // "Nothing on record" reads as "no problem on record" — a brand-new buyer
  // is not penalised for having no payments, promises or reservations yet.
  const { score, breakdown } = computeFromHistory({ reservations: [], promises: [] });
  assert.strictEqual(score, 100);
  assert.strictEqual(breakdown.payment_consistency.points, WEIGHTS.consistency);
  assert.strictEqual(breakdown.promise_reliability.points, WEIGHTS.promises);
  assert.strictEqual(breakdown.response_rate.points, WEIGHTS.response);
  assert.strictEqual(breakdown.default_history.points, WEIGHTS.defaults);
});

test('computeFromHistory: payment consistency is paid ÷ (paid + overdue + pending past due)', () => {
  // TASK 2.15 — the "future" pending row is 2099, not a date inside this
  // fixture's other rows' 2026 run, on purpose: isPastDue() now actually
  // reads this row's date (the bug fix below), so a date that was future
  // when this fixture was written but has since become the past would
  // silently pull that row into the past-due bucket and break this test
  // out from under whoever runs it later.
  const rows = [
    schedRow('paid', '2026-01-01', '2026-01-01'),   // on time — paid, counts toward the numerator
    schedRow('paid', '2026-02-01', '2026-02-05'),    // paid late — STILL counts toward the numerator (it's paid), but is still a default event
    schedRow('overdue', '2026-03-01', null),          // currently overdue — due, unresolved, a default event
    schedRow('pending', '2099-01-01', null),          // genuinely not yet due — counts toward neither side
  ];
  const { breakdown } = computeFromHistory({ reservations: [reservation('none', rows)], promises: [] });
  assert.strictEqual(breakdown.payment_consistency.total_due, 3, 'denominator is paid + overdue, the not-yet-due pending row excluded');
  assert.strictEqual(breakdown.payment_consistency.on_time, 2, 'numerator is every PAID row, including the one paid late');
  // round(40 * 2/3) = 27
  assert.strictEqual(breakdown.payment_consistency.points, Math.round(WEIGHTS.consistency * (2 / 3)));
  // The late-paid row and the overdue row are still each a default event —
  // "paid" and "was ever late" are tracked separately; this dimension
  // getting more lenient about eventual payment does not erase the lateness.
  assert.strictEqual(breakdown.default_history.default_events, 2);
});

test('computeFromHistory: a pending row past its due date counts as due, even though the sweep has not marked it overdue yet', () => {
  // TASK 2.15 — the actual bug: markOverdue only runs once (twice) a day, so
  // there is always a window where an installment's due_date has passed but
  // its status column still reads 'pending'. The old formula only ever
  // looked at status, so a buyer sitting in that window scored as if
  // nothing were wrong at all — this is what closes that gap.
  const rows = [schedRow('pending', '2020-01-01', null)]; // due date is unambiguously in the past
  const { breakdown } = computeFromHistory({ reservations: [reservation('none', rows)], promises: [] });
  assert.strictEqual(breakdown.payment_consistency.total_due, 1, 'a pending-but-past-due row must count as due');
  assert.strictEqual(breakdown.payment_consistency.on_time, 0);
  assert.strictEqual(breakdown.payment_consistency.points, 0);
  assert.strictEqual(breakdown.default_history.default_events, 1, 'and as a default event, the same as an overdue row');
});

test('computeFromHistory: a buyer with 16 overdue installments against 8 paid scores below 60', () => {
  var rows = [];
  for (var i = 0; i < 8; i++) rows.push(schedRow('paid', '2026-01-01', '2026-01-01'));
  for (var j = 0; j < 16; j++) rows.push(schedRow('overdue', '2026-02-01', null));
  const { score } = computeFromHistory({ reservations: [reservation('legal', rows)], promises: [] });
  assert.ok(score < 60, `expected a score below 60 for 16 overdue against 8 paid, got ${score}`);
});

test('computeFromHistory: promise reliability ignores open and cancelled promises', () => {
  const promises = [
    { status: 'kept' }, { status: 'kept' }, { status: 'broken' },
    { status: 'open' }, { status: 'cancelled' },
  ];
  const { breakdown } = computeFromHistory({ reservations: [], promises });
  assert.strictEqual(breakdown.promise_reliability.resolved, 3); // open + cancelled excluded
  assert.strictEqual(breakdown.promise_reliability.kept, 2);
  // round(20 * 2/3) = 13
  assert.strictEqual(breakdown.promise_reliability.points, Math.round(WEIGHTS.promises * (2 / 3)));
});

test('computeFromHistory: response rate reads the WORST escalation stage across all reservations', () => {
  const withLegal = [reservation('none', []), reservation('legal', [])];
  const { breakdown } = computeFromHistory({ reservations: withLegal, promises: [] });
  // legal is the last of 5 stages (index 4) — worst possible response ratio, 0 points.
  assert.strictEqual(breakdown.response_rate.points, 0);
  assert.strictEqual(breakdown.response_rate.worst_escalation_stage, 'Legal review');
});

test('computeFromHistory: default history is floored at 5 events, never scores negative', () => {
  const rows = Array.from({ length: 8 }, (_, i) => schedRow('overdue', `2026-0${(i % 9) + 1}-01`, null));
  const { score, breakdown } = computeFromHistory({ reservations: [reservation('none', rows)], promises: [] });
  assert.strictEqual(breakdown.default_history.default_events, 8);
  assert.strictEqual(breakdown.default_history.points, 0);
  assert.ok(score >= 0);
});

// SECTION 4 — an approved hardship request costs 15 points, applied by
// RECOMPUTING (creditScoreService.recompute calls computeBreakdown, which
// calls this) rather than by mutating the stored number directly — the only
// way the penalty survives the next payment event recomputing the score
// from scratch.
test('computeFromHistory: an approved hardship request costs 15 points off an otherwise perfect score', () => {
  const clean = computeFromHistory({ reservations: [], promises: [] });
  assert.strictEqual(clean.score, 100);

  const withHardship = computeFromHistory({ reservations: [], promises: [], hardshipCount: 1 });
  assert.strictEqual(withHardship.score, 85);
  assert.strictEqual(withHardship.breakdown.hardship_penalty.points, -15);

  // Stacks per use, but the final score never goes negative.
  const usedFiveTimes = computeFromHistory({ reservations: [], promises: [], hardshipCount: 10 });
  assert.strictEqual(usedFiveTimes.score, 0);
});

// THE BUG — credit_score reading 100 for every buyer regardless of payment
// history. The pure formula below was already correct (these two cases both
// pass against unmodified computeFromHistory); the actual defect was that
// re_customers.credit_score, the STORED column the Buyers list and this
// forecast both read, was only ever refreshed by creditScoreService.recompute
// — and recompute() was wired to a payment being recorded, a promise
// resolving, or a hardship being approved, never to the daily overdue sweep
// itself (overdueService.markOverdue). A buyer who simply stopped paying —
// no payment, no promise, no hardship request against them — never triggered
// any of those, so their score sat at the re_customers default of 100
// forever, no matter how many installments piled up overdue underneath it.
// Fixed by having markOverdue recompute every buyer it just flipped to
// overdue (see overdueService.js's own comment on the fix).
test('computeFromHistory: 16 overdue installments, worst escalation stage, no promises kept scores below 20', () => {
  const rows = Array.from({ length: 16 }, (_, i) => schedRow('overdue', `2026-0${(i % 9) + 1}-01`, null));
  // "No promises kept" is modelled as promises that were made and broken,
  // not as an absence of promises — an absence gets the benefit of the
  // doubt (full 20 points, by design, see the "no history" test above) and
  // could not by itself pull a score under 20. STAGES' worst entry is used
  // rather than a hardcoded index so this stays correct if a stage is ever
  // added or removed.
  const promises = [{ status: 'broken' }, { status: 'broken' }];
  const worstStage = STAGES[STAGES.length - 1].key; // 'legal' — this product's floor
  const { score, breakdown } = computeFromHistory({
    reservations: [reservation(worstStage, rows)],
    promises,
  });
  assert.ok(score < 20, `expected a score below 20 for 16 overdue / worst stage / no promises kept, got ${score}`);
  assert.strictEqual(breakdown.payment_consistency.points, 0);
  assert.strictEqual(breakdown.response_rate.points, 0);
  assert.strictEqual(breakdown.promise_reliability.points, 0);
});

test('computeFromHistory: every payment on time, nothing overdue, scores above 85', () => {
  const rows = Array.from({ length: 12 }, (_, i) => schedRow('paid', `2026-0${(i % 9) + 1}-01`, `2026-0${(i % 9) + 1}-01`));
  const { score } = computeFromHistory({ reservations: [reservation('none', rows)], promises: [] });
  assert.ok(score > 85, `expected a score above 85 for a buyer with a perfect on-time record, got ${score}`);
});

// FEATURE — buyer default prediction (defaultRiskService.js). A
// per-RESERVATION companion to the per-BUYER credit score just tested above
// — higher here means MORE risk, the opposite polarity, so every fixture
// below is read as "risk evidence", not "good behaviour". A fixed `today`
// is always passed explicitly rather than relying on the function's own
// lagosToday() default, so these never go stale the way a hardcoded date
// near "now" would (see this file's own note on the 2099 fixture above).
function riskReservation(overrides) {
  return {
    created_at: '2026-01-01T00:00:00.000Z',
    escalation_stage: 'none',
    escalated_at: null,
    re_installment_plans: [{ re_installment_schedule: [] }],
    ...overrides,
  };
}

test('computeDefaultRisk: no evidence at all scores 0 — nothing on record is not a penalty', () => {
  const { score, breakdown } = computeDefaultRisk({
    reservation: riskReservation(), payments: [], promises: [], activities: [],
  }, '2026-06-01');
  assert.strictEqual(score, 0);
  assert.strictEqual(breakdown.payment_trend.risk_points, 0);
  assert.strictEqual(breakdown.timing.risk_points, 0);
  assert.strictEqual(breakdown.promise_reliability.risk_points, 0);
  assert.strictEqual(breakdown.escalation_velocity.risk_points, 0);
  assert.strictEqual(breakdown.response_rate.risk_points, 0);
});

test('computeDefaultRisk: a growing gap between the last 3 payments carries trend risk; a shrinking one carries none', () => {
  const growing = computeDefaultRisk({
    reservation: riskReservation(),
    // 10 days between payment 1 and 2, 40 between 2 and 3 — the buyer is
    // taking noticeably longer each time.
    payments: [{ paid_at: '2026-01-01' }, { paid_at: '2026-01-11' }, { paid_at: '2026-02-20' }],
    promises: [], activities: [],
  }, '2026-03-01');
  assert.ok(growing.breakdown.payment_trend.risk_points > 0,
    `expected trend risk for a widening payment gap, got ${growing.breakdown.payment_trend.risk_points}`);
  assert.strictEqual(growing.breakdown.payment_trend.growing, true);

  const shrinking = computeDefaultRisk({
    reservation: riskReservation(),
    payments: [{ paid_at: '2026-01-01' }, { paid_at: '2026-02-10' }, { paid_at: '2026-02-20' }],
    promises: [], activities: [],
  }, '2026-03-01');
  assert.strictEqual(shrinking.breakdown.payment_trend.risk_points, 0);
  assert.strictEqual(shrinking.breakdown.payment_trend.growing, false);
});

test('computeDefaultRisk: fewer than 3 payments is not evidence of a trend either way', () => {
  const { breakdown } = computeDefaultRisk({
    reservation: riskReservation(),
    payments: [{ paid_at: '2026-01-01' }, { paid_at: '2026-02-01' }],
    promises: [], activities: [],
  }, '2026-03-01');
  assert.strictEqual(breakdown.payment_trend.risk_points, 0);
  assert.strictEqual(breakdown.payment_trend.evidence, false);
});

test('computeDefaultRisk: timing risk is one point per day the earliest unpaid installment is overdue, capped at 20', () => {
  const rows = [{ status: 'overdue', due_date: '2026-01-01' }];
  const tenDaysLate = computeDefaultRisk({
    reservation: riskReservation({ re_installment_plans: [{ re_installment_schedule: rows }] }),
    payments: [], promises: [], activities: [],
  }, '2026-01-11');
  assert.strictEqual(tenDaysLate.breakdown.timing.risk_points, 10);

  const wayOverdue = computeDefaultRisk({
    reservation: riskReservation({ re_installment_plans: [{ re_installment_schedule: rows }] }),
    payments: [], promises: [], activities: [],
  }, '2026-06-01');
  assert.strictEqual(wayOverdue.breakdown.timing.risk_points, RISK_WEIGHTS.timing, 'capped at the dimension\'s own weight');
});

test('computeDefaultRisk: promise reliability is broken ÷ resolved, same shape as credit_score\'s own dimension', () => {
  const { breakdown } = computeDefaultRisk({
    reservation: riskReservation(),
    payments: [], activities: [],
    promises: [{ status: 'broken' }, { status: 'broken' }, { status: 'kept' }, { status: 'open' }],
  }, '2026-01-01');
  assert.strictEqual(breakdown.promise_reliability.resolved, 3); // open excluded
  // round(20 * 2/3) = 13
  assert.strictEqual(breakdown.promise_reliability.risk_points, Math.round(RISK_WEIGHTS.promises * (2 / 3)));
});

test('computeDefaultRisk: escalating fast after the reservation was created carries more velocity risk than escalating slowly', () => {
  const fast = computeDefaultRisk({
    reservation: riskReservation({ escalation_stage: 'legal', escalated_at: '2026-01-15T00:00:00.000Z' }),
    payments: [], promises: [], activities: [],
  }, '2026-06-01');
  const slow = computeDefaultRisk({
    reservation: riskReservation({ escalation_stage: 'legal', escalated_at: '2026-11-01T00:00:00.000Z' }),
    payments: [], promises: [], activities: [],
  }, '2026-12-01');
  assert.ok(fast.breakdown.escalation_velocity.risk_points > slow.breakdown.escalation_velocity.risk_points,
    'reaching the same stage within two weeks of creation should read as riskier than taking most of a year');
  assert.strictEqual(slow.breakdown.escalation_velocity.risk_points, 0, 'ten months to escalate is past the slow-escalation floor');
});

test('computeDefaultRisk: response rate is the share of logged activities that went unanswered', () => {
  const allNoAnswer = computeDefaultRisk({
    reservation: riskReservation(), payments: [], promises: [],
    activities: [{ outcome: 'no_answer' }, { outcome: 'no_answer' }],
  }, '2026-01-01');
  assert.strictEqual(allNoAnswer.breakdown.response_rate.risk_points, RISK_WEIGHTS.response);

  const allResponded = computeDefaultRisk({
    reservation: riskReservation(), payments: [], promises: [],
    activities: [{ outcome: 'interested' }, { outcome: 'promised_payment' }],
  }, '2026-01-01');
  assert.strictEqual(allResponded.breakdown.response_rate.risk_points, 0);
});

test('computeDefaultRisk: every dimension maxed out sums to exactly 100, and the score never exceeds it', () => {
  const rows = [{ status: 'overdue', due_date: '2020-01-01' }]; // decades overdue — timing risk clamps at its cap
  const { score, breakdown } = computeDefaultRisk({
    reservation: riskReservation({
      escalation_stage: 'legal', created_at: '2026-01-01T00:00:00.000Z', escalated_at: '2026-01-02T00:00:00.000Z',
      re_installment_plans: [{ re_installment_schedule: rows }],
    }),
    payments: [{ paid_at: '2026-01-01' }, { paid_at: '2026-01-02' }, { paid_at: '2026-06-01' }],
    promises: [{ status: 'broken' }, { status: 'broken' }],
    activities: [{ outcome: 'no_answer' }, { outcome: 'no_answer' }],
  }, '2026-06-15');
  const sumOfWeights = Object.values(RISK_WEIGHTS).reduce((a, b) => a + b, 0);
  assert.strictEqual(sumOfWeights, 100);
  assert.strictEqual(score, 100);
  assert.strictEqual(breakdown.timing.risk_points, RISK_WEIGHTS.timing);
});

// FEATURE — VAT compliance (vatService.js).
test('computeVatBreakdown: disabled leaves the amount untouched and every VAT field null', () => {
  const { applied, vat_rate, vat_amount, subtotal, total } = computeVatBreakdown(3_750_000, { enabled: false });
  assert.strictEqual(applied, false);
  assert.strictEqual(vat_rate, null);
  assert.strictEqual(vat_amount, null);
  assert.strictEqual(subtotal, 3_750_000);
  assert.strictEqual(total, 3_750_000);
});

test('computeVatBreakdown: inclusive backs the VAT out of the recorded amount, total unchanged', () => {
  const { vat_amount, subtotal, total } = computeVatBreakdown(107.5, { enabled: true, rate: 7.5, inclusive: true });
  assert.strictEqual(subtotal, 100);
  assert.strictEqual(vat_amount, 7.5);
  assert.strictEqual(total, 107.5, 'inclusive: the total is exactly what was recorded, nothing added');
});

test('computeVatBreakdown: exclusive adds VAT on top for disclosure, subtotal is the recorded amount', () => {
  const { vat_amount, subtotal, total } = computeVatBreakdown(100, { enabled: true, rate: 7.5, inclusive: false });
  assert.strictEqual(subtotal, 100);
  assert.strictEqual(vat_amount, 7.5);
  assert.strictEqual(total, 107.5);
});

test('computeVatBreakdown: 0% VAT still marks applied:true but changes nothing', () => {
  const { applied, vat_amount, total } = computeVatBreakdown(1000, { enabled: true, rate: 0, inclusive: false });
  assert.strictEqual(applied, true);
  assert.strictEqual(vat_amount, 0);
  assert.strictEqual(total, 1000);
});

// FEATURE — joint sales (jointSaleService.js). splitCommission is the exact
// math both the external-agent PDF statement and the commissions screen's
// "Joint sale commissions" section read from, so it is worth pinning down
// on its own — a rounding or percentage-direction bug here misstates real
// money owed to a co-seller.
test('splitCommission: each party gets their own percentage of the SAME total, not a further split of what remains', () => {
  var parties = [
    { agent_name: 'A', commission_split_percentage: 60 },
    { agent_name: 'B', commission_split_percentage: 40 },
  ];
  var shares = splitCommission(100000, parties);
  assert.strictEqual(shares[0].share_amount, 60000);
  assert.strictEqual(shares[1].share_amount, 40000);
});

test('splitCommission: rounds to the kobo, same as every other money figure in this product', () => {
  var parties = [{ agent_name: 'A', commission_split_percentage: 33.33 }];
  var shares = splitCommission(100, parties);
  assert.strictEqual(shares[0].share_amount, 33.33);
});

// FEATURE — buyer sentiment analysis (sentimentService.js). keywordSentiment
// is the no-OPENAI_API_KEY fallback — same "the AI is a convenience, not a
// requirement" rule every other classifier in this product already follows
// (whatsappBotService's own keywordIntent has an identical offline suite
// section for the same reason).
test('keywordSentiment recognises at_risk, concerned and positive signal words', () => {
  assert.strictEqual(keywordSentiment("I'm going to report you to my lawyer, this is unacceptable"), 'at_risk');
  assert.strictEqual(keywordSentiment('I am worried about the delay on my unit'), 'concerned');
  assert.strictEqual(keywordSentiment('Thank you so much, appreciate the quick response!'), 'positive');
});

test('keywordSentiment defaults to neutral for a plain message with no signal', () => {
  assert.strictEqual(keywordSentiment('What time does the office close today?'), 'neutral');
  assert.strictEqual(keywordSentiment(''), 'neutral');
});

test('keywordSentiment: at_risk outranks a milder concerned phrase in the same message', () => {
  // "unacceptable" (at_risk) and "issue" (concerned) both appear — at_risk
  // must win, since a buyer this upset is the more urgent read either way.
  assert.strictEqual(keywordSentiment('This delay is an issue and honestly unacceptable at this point'), 'at_risk');
});

test('hashMessage: identical text (modulo case and surrounding whitespace) hashes identically — the whole point of the cache', () => {
  assert.strictEqual(hashMessage('Thank you!'), hashMessage('  thank you!  '));
  assert.notStrictEqual(hashMessage('Thank you!'), hashMessage('Thank you'));
});

// FEATURE — dynamic reminder timing (contactTimingService.js). Every
// timestamp below is UTC on purpose, exercising the Lagos (UTC+1)
// conversion rather than assuming it away.
test('computeOptimalContact: fewer than 3 payments is no pattern at all, not day/hour 0', () => {
  const { day, hour } = computeOptimalContact({
    payments: [{ paid_at: '2026-06-02T08:00:00Z' }, { paid_at: '2026-05-26T08:00:00Z' }],
    activities: [],
  });
  assert.strictEqual(day, null);
  assert.strictEqual(hour, null);
});

test('computeOptimalContact: reads the LAGOS calendar day, not the UTC one, across a midnight rollover', () => {
  // 23:30 UTC on a Tuesday is 00:30 Lagos-local on WEDNESDAY — every payment
  // below is deliberately timed to straddle that exact boundary.
  const { day, hour } = computeOptimalContact({
    payments: [
      { paid_at: '2026-06-02T23:30:00Z' },
      { paid_at: '2026-05-26T23:15:00Z' },
      { paid_at: '2026-05-19T23:45:00Z' },
    ],
    activities: [],
  });
  assert.strictEqual(day, 2, 'Wednesday is Monday=0 index 2, not the UTC date\'s Tuesday (index 1)');
  assert.strictEqual(hour, 0);
});

test('computeOptimalContact: picks the day/hour by simple majority', () => {
  const { day, hour } = computeOptimalContact({
    payments: [
      { paid_at: '2026-06-02T08:00:00Z' }, // Lagos Tue 09:00
      { paid_at: '2026-05-26T08:00:00Z' }, // Lagos Tue 09:00
      { paid_at: '2026-06-02T23:30:00Z' }, // Lagos Wed 00:30 — the minority
    ],
    activities: [],
  });
  assert.strictEqual(day, 1); // Tuesday, 2 of 3 votes
  assert.strictEqual(hour, 9);
});

test('computeOptimalContact: a responded activity\'s hour outranks the payment hour', () => {
  const { hour } = computeOptimalContact({
    payments: [
      { paid_at: '2026-06-02T08:00:00Z' }, { paid_at: '2026-05-26T08:00:00Z' }, { paid_at: '2026-05-19T08:00:00Z' },
    ],
    activities: [
      { outcome: 'interested', created_at: '2026-06-01T15:00:00Z' }, // Lagos 16:00
      { outcome: 'no_answer', created_at: '2026-06-01T09:00:00Z' }, // excluded — no answer is not a response
    ],
  });
  assert.strictEqual(hour, 16, 'the one RESPONDED activity should win over the payment hour of 9');
});

test('describeOptimalContact: renders the exact "Weekday part-of-day" phrasing the buyer drawer shows', () => {
  assert.strictEqual(describeOptimalContact(1, 9), 'Tuesday mornings');
  assert.strictEqual(describeOptimalContact(4, 14), 'Friday afternoons');
  assert.strictEqual(describeOptimalContact(6, 19), 'Sunday evenings');
  assert.strictEqual(describeOptimalContact(null, 9), null);
});

test('nextOccurrenceUTC: later today if the target hour has not passed yet', () => {
  const from = new Date('2026-06-02T08:00:00Z'); // Lagos Tuesday 09:00
  assert.strictEqual(nextOccurrenceUTC(1, 15, from), '2026-06-02T14:00:00.000Z');
});

test('nextOccurrenceUTC: next week if today IS the target day but its hour already passed', () => {
  const from = new Date('2026-06-02T08:00:00Z'); // Lagos Tuesday 09:00 — 07:00 already passed
  assert.strictEqual(nextOccurrenceUTC(1, 7, from), '2026-06-09T06:00:00.000Z');
});

test('nextOccurrenceUTC: a different weekday lands on the correct future date', () => {
  const from = new Date('2026-06-02T08:00:00Z'); // Lagos Tuesday
  assert.strictEqual(nextOccurrenceUTC(2, 10, from), '2026-06-03T09:00:00.000Z'); // Wednesday
});

test('nextOccurrenceUTC: null day or hour (no pattern yet) returns null, never a bogus date', () => {
  assert.strictEqual(nextOccurrenceUTC(null, null), null);
  assert.strictEqual(nextOccurrenceUTC(3, null), null);
});

// SECTION 6 — forecastService's default-risk override. A stored
// credit_score can lag a buyer's most recent overdue installments (the bug
// above); assessDefaultRisk is what stops that lag from ever reading as
// reassuring in the forecast text, by forcing 'high' the moment overdue
// installments cross the threshold, independent of the score's own tier.
test('assessDefaultRisk: 3+ overdue installments is high risk regardless of tier', () => {
  assert.strictEqual(OVERDUE_RISK_OVERRIDE_THRESHOLD, 3);
  assert.strictEqual(assessDefaultRisk(3, 'excellent'), 'high');
  assert.strictEqual(assessDefaultRisk(16, 'excellent'), 'high');
  assert.strictEqual(assessDefaultRisk(2, 'excellent'), 'low');
});

test('assessDefaultRisk: below the override threshold, risk follows the credit tier', () => {
  assert.strictEqual(assessDefaultRisk(0, 'excellent'), 'low');
  assert.strictEqual(assessDefaultRisk(0, 'good'), 'low');
  assert.strictEqual(assessDefaultRisk(0, 'fair'), 'medium');
  assert.strictEqual(assessDefaultRisk(0, 'at_risk'), 'high');
});

test('buildFallbackForecast no longer ranks buyers by default risk — the card is driven by the Payment Stress category instead', () => {
  const state = {
    today: '2026-01-01',
    overall: { total_overdue_amount: 500_000, default_rate_percent: 12, monthly_collections_last_12: [] },
    projects: [],
  };
  const forecast = buildFallbackForecast(state);
  assert.strictEqual(forecast.default_risks, undefined, 'no default_risks list is produced');
  const text = JSON.stringify(forecast);
  assert.ok(!/default risk|likely to default|most likely to default|probab|credit score/i.test(text), 'no default-probability or credit-score language: ' + text.slice(0, 200));
  assert.ok(forecast.recommended_actions.some((x) => /buyers needing attention/.test(x)), 'points at the new card');
});

test('tier() matches the product spec\'s four bands exactly at their boundaries', () => {
  assert.strictEqual(tier(100).key, 'excellent');
  assert.strictEqual(tier(80).key, 'excellent');
  assert.strictEqual(tier(79).key, 'good');
  assert.strictEqual(tier(60).key, 'good');
  assert.strictEqual(tier(59).key, 'fair');
  assert.strictEqual(tier(40).key, 'fair');
  assert.strictEqual(tier(39).key, 'at_risk');
  assert.strictEqual(tier(0).key, 'at_risk');
});

// SECTION 5 — buyer referral network. allocateCredit is the pure allocation
// core of referralService.applyCreditToOutstandingBalance — fixtures mirror
// the shape that function builds from the buyer's open schedule rows.
function openRow(id, planId, amountDue, dueDate, status) {
  return { id, plan_id: planId, amount_due: amountDue, due_date: dueDate, status: status || 'pending' };
}

test('allocateCredit fully absorbed by one row leaves it reduced but still owed', () => {
  const rows = [openRow('r1', 'p1', 50000, '2026-03-01')];
  const { rowUpdates, applied, remaining } = allocateCredit(rows, 20000);
  assert.strictEqual(applied, 20000);
  assert.strictEqual(remaining, 0);
  assert.strictEqual(rowUpdates.length, 1);
  assert.strictEqual(rowUpdates[0].amount_due, 30000);
  assert.strictEqual(rowUpdates[0].status, 'pending'); // still owed, not waived
});

test('allocateCredit that exactly covers a row marks it waived, not paid', () => {
  const rows = [openRow('r1', 'p1', 20000, '2026-03-01', 'overdue')];
  const { rowUpdates } = allocateCredit(rows, 20000);
  assert.strictEqual(rowUpdates[0].amount_due, 0);
  assert.strictEqual(rowUpdates[0].status, 'waived');
});

test('allocateCredit applies earliest due_date first, across multiple plans', () => {
  const rows = [
    openRow('later', 'p1', 10000, '2026-06-01'),
    openRow('earlier', 'p2', 10000, '2026-01-01'),
  ];
  // Enough to fully absorb the earlier row and partially the later one.
  const { rowUpdates } = allocateCredit(rows, 15000);
  const earlier = rowUpdates.find((r) => r.id === 'earlier');
  const later = rowUpdates.find((r) => r.id === 'later');
  assert.strictEqual(earlier.amount_due, 0);
  assert.strictEqual(earlier.status, 'waived');
  assert.strictEqual(later.amount_due, 5000);
});

test('allocateCredit exceeding every open row leaves the excess as remaining', () => {
  const rows = [openRow('r1', 'p1', 10000, '2026-01-01')];
  const { applied, remaining } = allocateCredit(rows, 30000);
  assert.strictEqual(applied, 10000);
  assert.strictEqual(remaining, 20000);
});

test('allocateCredit against no open rows applies nothing', () => {
  const { applied, remaining, rowUpdates } = allocateCredit([], 15000);
  assert.strictEqual(applied, 0);
  assert.strictEqual(remaining, 15000);
  assert.strictEqual(rowUpdates.length, 0);
});

test('allocateCredit sums each touched plan\'s delta correctly for two rows on the same plan', () => {
  const rows = [
    openRow('r1', 'p1', 8000, '2026-01-01'),
    openRow('r2', 'p1', 8000, '2026-02-01'),
  ];
  const { planDeltas } = allocateCredit(rows, 12000);
  assert.strictEqual(planDeltas.get('p1'), 12000);
});

test('reports.referrals is owner + sales_director only, same tier as collections/rental', () => {
  assert.ok(canAccess('owner', 'reports.referrals'));
  assert.ok(canAccess('sales_director', 'reports.referrals'));
  assert.strictEqual(canAccess('sales_rep', 'reports.referrals'), false);
  assert.strictEqual(canAccess('collections', 'reports.referrals'), false);
  assert.strictEqual(canAccess('documentation', 'reports.referrals'), false);
});

// SECTION 6 — AI sales forecasting. buildFallbackForecast and resolveRefs
// are the pure parts of forecastService (gatherForecastState/generateForecast
// touch the database and, for the model path, OpenAI — not exercised here).
test('buildFallbackForecast projects flat from the average of the last 3 months on record', () => {
  const state = {
    today: '2026-04-01',
    overall: {
      total_overdue_amount: 0,
      default_rate_percent: 0,
      monthly_collections_last_12: [
        { month: '2026-01', amount: 1_000_000 },
        { month: '2026-02', amount: 2_000_000 },
        { month: '2026-03', amount: 3_000_000 },
      ],
    },
    projects: [],
  };
  const forecast = buildFallbackForecast(state);
  // average of 1m, 2m, 3m = 2m
  assert.strictEqual(forecast.projected_collections_3mo.month_1, 2_000_000);
  assert.strictEqual(forecast.projected_collections_3mo.month_2, 2_000_000);
  assert.strictEqual(forecast.projected_collections_3mo.month_3, 2_000_000);
});

test('buildFallbackForecast projects a completion date from remaining balance ÷ 6-month collection rate', () => {
  const state = {
    today: '2026-01-01',
    overall: { total_overdue_amount: 0, default_rate_percent: 0, monthly_collections_last_12: [] },
    projects: [{
      project_ref: 'PROJECT_1', remaining_balance: 3_000_000, avg_monthly_collection_last_6mo: 1_000_000,
    }],
  };
  const forecast = buildFallbackForecast(state);
  // 3,000,000 / 1,000,000 = 3 months from 2026-01-01
  assert.strictEqual(forecast.project_completions[0].projected_completion_date, '2026-04-01');
});

test('buildFallbackForecast leaves the completion date null when the project has no recent collections', () => {
  const state = {
    today: '2026-01-01',
    overall: { total_overdue_amount: 0, default_rate_percent: 0, monthly_collections_last_12: [] },
    projects: [{ project_ref: 'PROJECT_1', remaining_balance: 3_000_000, avg_monthly_collection_last_6mo: 0 }],
  };
  const forecast = buildFallbackForecast(state);
  assert.strictEqual(forecast.project_completions[0].projected_completion_date, null);
});

test('the model is no longer asked for default_risks: not in the schema, not in the prompt, and a stray one is never kept', () => {
  const source = require('fs').readFileSync(path.join(__dirname, '..', 'services', 'forecastService.js'), 'utf8')
    .split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n'); // code, not the comments explaining the change
  assert.ok(!/required: \[[^\]]*default_risks/.test(source), 'default_risks is not a required model output');
  assert.ok(!/default_risks: \{/.test(source), 'and not a schema property');
  assert.ok(!/most likely to default/.test(source), 'the prompt no longer asks which buyers are most likely to default');
  assert.ok(/delete forecast\.default_risks/.test(source), 'a model that returns one anyway does not get it stored');
  assert.ok(/forecast\.buyers_needing_attention = await paymentStress\.buyersNeedingAttention/.test(source), 'the list comes from the Payment Stress category');
});

test('resolveRefs swaps project_ref tokens for real names and never leaks the token itself', () => {
  const nameByProjectRef = new Map([['PROJECT_1', 'Lekki Gardens Phase 2']]);
  const raw = {
    projected_collections_3mo: { month_1: 1, month_2: 1, month_3: 1, reasoning: 'x' },
    project_completions: [{ project_ref: 'PROJECT_1', projected_completion_date: null, reasoning: 'x' }],
    recommended_actions: [],
  };
  const resolved = resolveForecastRefs(raw, nameByProjectRef, new Map());
  assert.strictEqual(resolved.project_completions[0].project_name, 'Lekki Gardens Phase 2');
  assert.strictEqual(resolved.project_completions[0].project_ref, undefined);
});

test('reports.forecast is owner-only, same tier as reports.investor', () => {
  assert.ok(canAccess('owner', 'reports.forecast'));
  assert.strictEqual(canAccess('sales_director', 'reports.forecast'), false);
  assert.strictEqual(canAccess('sales_rep', 'reports.forecast'), false);
});

test('analytics.decisionLedger and ai.feedbackSummary: owner and sales director only', () => {
  const toggles = Object.fromEntries(Object.keys(require('../services/permissions').BRANCH_MANAGER_TOGGLES).map((k) => [k, true]));
  for (const action of ['analytics.decisionLedger', 'ai.feedbackSummary']) {
    assert.ok(canAccess('owner', action), `owner ${action}`);
    assert.ok(canAccess('sales_director', action), `sales_director ${action}`);
    for (const role of ['sales_rep', 'collections', 'documentation']) {
      assert.strictEqual(canAccess(role, action), false, `${role} ${action}`);
    }
    // A Branch Manager's toggles can never reach a workspace-wide read.
    assert.strictEqual(canAccess('branch_manager', action, toggles), false, `branch_manager ${action}`);
  }
});

test('analytics.outcomes is owner-only, same tier as reports.forecast', () => {
  assert.ok(canAccess('owner', 'analytics.outcomes'));
  assert.strictEqual(canAccess('sales_director', 'analytics.outcomes'), false);
  assert.strictEqual(canAccess('sales_rep', 'analytics.outcomes'), false);
  assert.strictEqual(canAccess('collections', 'analytics.outcomes'), false);
});

// SECTION 1 (feature expansion) — outcome database. pickPaidBucket is the
// one place a payment's actual elapsed-days gap gets turned into exactly
// ONE outcome_type — the commissioning spec's own safeguard against a
// single payment producing more than one paid_within_* row.
section('Outcome database — pickPaidBucket');

test('same-day and next-day payments land in the 24h bucket', () => {
  assert.strictEqual(pickPaidBucket(0), 'paid_within_24h');
  assert.strictEqual(pickPaidBucket(1), 'paid_within_24h');
});

test('a payment on day 2 through day 7 lands in the 7d bucket, not 24h', () => {
  assert.strictEqual(pickPaidBucket(2), 'paid_within_7d');
  assert.strictEqual(pickPaidBucket(7), 'paid_within_7d');
});

test('a payment on day 8 through day 30 lands in the 30d bucket', () => {
  assert.strictEqual(pickPaidBucket(8), 'paid_within_30d');
  assert.strictEqual(pickPaidBucket(30), 'paid_within_30d');
});

test('a payment past every bucket (31+ days) is not attributed to anything', () => {
  assert.strictEqual(pickPaidBucket(31), null);
  assert.strictEqual(pickPaidBucket(400), null);
});

test('an invalid days_to_outcome (null, negative) is refused rather than mis-bucketed', () => {
  assert.strictEqual(pickPaidBucket(null), null);
  assert.strictEqual(pickPaidBucket(-1), null);
});

// SECTION 2 (feature expansion) — buyer behavioral fingerprint.
// computeFingerprint is pure — everything it needs arrives as flat arrays,
// exactly what loadFingerprintInputs hands it — so every dimension's own
// minimum-sample rule is directly testable without a database.
section('Behavioral fingerprint — computeFingerprint');

test('fewer than MIN_OBSERVATIONS payments produces no pattern, not a guess', () => {
  const result = computeFingerprint({
    payments: [{ paid_at: '2026-01-15T10:00:00Z', schedule_id: 'a' }],
    promiseBreakdown: { kept: 0, resolved: 0 },
    paidOutcomes: [],
  });
  assert.strictEqual(result.preferred_payment_day_of_month, null);
  assert.strictEqual(result.typical_payment_amount_pattern, null);
  assert.strictEqual(result.sample_sizes.payment_day, 1);
});

test('the most frequent Lagos-local day of month wins, once there are enough payments', () => {
  const result = computeFingerprint({
    payments: [
      { paid_at: '2026-01-15T10:00:00Z', schedule_id: 'a' },
      { paid_at: '2026-02-15T09:00:00Z', schedule_id: 'b' },
      { paid_at: '2026-03-15T11:00:00Z', schedule_id: 'c' },
      { paid_at: '2026-04-02T10:00:00Z', schedule_id: 'd' },
    ],
    promiseBreakdown: { kept: 0, resolved: 0 },
    paidOutcomes: [],
  });
  assert.strictEqual(result.preferred_payment_day_of_month, 15);
});

test('one live payment per installment reads as a "full" payer', () => {
  const result = computeFingerprint({
    payments: [
      { paid_at: '2026-01-01T10:00:00Z', schedule_id: 'a' },
      { paid_at: '2026-02-01T10:00:00Z', schedule_id: 'b' },
      { paid_at: '2026-03-01T10:00:00Z', schedule_id: 'c' },
    ],
    promiseBreakdown: { kept: 0, resolved: 0 },
    paidOutcomes: [],
  });
  assert.strictEqual(result.typical_payment_amount_pattern, 'full');
});

test('several live payments settling the same installment reads as a "partial" payer', () => {
  const result = computeFingerprint({
    payments: [
      { paid_at: '2026-01-01T10:00:00Z', schedule_id: 'a' },
      { paid_at: '2026-01-15T10:00:00Z', schedule_id: 'a' },
      { paid_at: '2026-02-01T10:00:00Z', schedule_id: 'b' },
      { paid_at: '2026-02-15T10:00:00Z', schedule_id: 'b' },
      { paid_at: '2026-03-01T10:00:00Z', schedule_id: 'c' },
      { paid_at: '2026-03-15T10:00:00Z', schedule_id: 'c' },
    ],
    promiseBreakdown: { kept: 0, resolved: 0 },
    paidOutcomes: [],
  });
  assert.strictEqual(result.typical_payment_amount_pattern, 'partial');
});

test('a genuine mix of full and partial installments reads as "variable"', () => {
  const result = computeFingerprint({
    payments: [
      { paid_at: '2026-01-01T10:00:00Z', schedule_id: 'a' }, // full
      { paid_at: '2026-02-01T10:00:00Z', schedule_id: 'b' },
      { paid_at: '2026-02-15T10:00:00Z', schedule_id: 'b' }, // partial (2 payments)
      { paid_at: '2026-03-01T10:00:00Z', schedule_id: 'c' }, // full
    ],
    promiseBreakdown: { kept: 0, resolved: 0 },
    paidOutcomes: [],
  });
  assert.strictEqual(result.typical_payment_amount_pattern, 'variable');
});

test('promise_reliability_score is null under the minimum, a 0-100 ratio at or above it', () => {
  const tooFew = computeFingerprint({ payments: [], promiseBreakdown: { kept: 1, resolved: 2 }, paidOutcomes: [] });
  assert.strictEqual(tooFew.promise_reliability_score, null);

  const enough = computeFingerprint({ payments: [], promiseBreakdown: { kept: 3, resolved: 4 }, paidOutcomes: [] });
  assert.strictEqual(enough.promise_reliability_score, 75);
});

test('preferred_contact_channel picks the fastest-closing channel among those with their OWN minimum sample', () => {
  const result = computeFingerprint({
    payments: [],
    promiseBreakdown: { kept: 0, resolved: 0 },
    paidOutcomes: [
      // WhatsApp: fast (avg 1 day) but only 2 observations — below MIN_OBSERVATIONS.
      { channel: 'whatsapp', days_to_outcome: 1 },
      { channel: 'whatsapp', days_to_outcome: 1 },
      // Email: slower (avg 4 days) but 3 observations — clears the bar.
      { channel: 'email', days_to_outcome: 3 },
      { channel: 'email', days_to_outcome: 4 },
      { channel: 'email', days_to_outcome: 5 },
    ],
  });
  assert.strictEqual(result.preferred_contact_channel, 'email');
});

test('an sms-channel outcome is never offered as a preferred_contact_channel', () => {
  const result = computeFingerprint({
    payments: [],
    promiseBreakdown: { kept: 0, resolved: 0 },
    paidOutcomes: [
      { channel: 'sms', days_to_outcome: 1 },
      { channel: 'sms', days_to_outcome: 1 },
      { channel: 'sms', days_to_outcome: 1 },
    ],
  });
  assert.strictEqual(result.preferred_contact_channel, null);
  // avg_days_to_pay_after_reminder is channel-agnostic, so it still counts these.
  assert.strictEqual(result.avg_days_to_pay_after_reminder, 1);
});

test('MIN_OBSERVATIONS is exactly the contactTimingService threshold this reuses, not a new arbitrary number', () => {
  assert.strictEqual(MIN_OBSERVATIONS, 3);
});

// SECTION 3 (feature expansion) — communication effectiveness.
section('Communication effectiveness — classifyMessageSpecificity');

test('a message naming a naira figure is classified specific', () => {
  assert.strictEqual(classifyMessageSpecificity('Please pay ₦150,000 by Friday.'), 'specific');
  assert.strictEqual(classifyMessageSpecificity('You owe NGN50000, kindly settle it.'), 'specific');
});

test('a generic reminder with no figure is classified generic', () => {
  assert.strictEqual(classifyMessageSpecificity('Please remember to make your payment soon.'), 'generic');
});

test('no message text at all is never classified — null, not a guess', () => {
  assert.strictEqual(classifyMessageSpecificity(null), null);
  assert.strictEqual(classifyMessageSpecificity(''), null);
});

section('Communication effectiveness — deriveTopInsights');

test('the biggest real gap across dimensions is surfaced, phrased with real numbers', () => {
  const insights = deriveTopInsights({
    best_day_of_week: [
      { day: 'Tuesday', payment_rate_within_7d: 0.34, sample_size: 20 },
      { day: 'Friday', payment_rate_within_7d: 0.18, sample_size: 20 },
    ],
    best_time_of_day: [],
    best_channel: [],
    by_message_type: [],
  });
  assert.strictEqual(insights.length, 1);
  assert.ok(insights[0].includes('Tuesday'));
  assert.ok(insights[0].includes('34%'));
  assert.ok(insights[0].includes('18%'));
  assert.ok(insights[0].includes('Friday'));
});

test('at most 3 insights come back, ranked by the size of the gap, not declaration order', () => {
  const insights = deriveTopInsights({
    best_day_of_week: [
      { day: 'Tuesday', payment_rate_within_7d: 0.30, sample_size: 20 },
      { day: 'Friday', payment_rate_within_7d: 0.28, sample_size: 20 }, // small gap
    ],
    best_time_of_day: [
      { part_of_day: 'morning', payment_rate_within_7d: 0.50, sample_size: 20 },
      { part_of_day: 'evening', payment_rate_within_7d: 0.10, sample_size: 20 }, // biggest gap
    ],
    best_channel: [
      { channel: 'whatsapp', recovery_rate: 0.40, sample_size: 20 },
      { channel: 'email', recovery_rate: 0.20, sample_size: 20 }, // medium gap
    ],
    by_message_type: [],
  });
  assert.strictEqual(insights.length, 3);
  assert.ok(insights[0].includes('morning') || insights[0].toLowerCase().includes('morning'));
});

test('with fewer than 2 groups in every dimension, there is nothing to compare — no fabricated insight', () => {
  const insights = deriveTopInsights({
    best_day_of_week: [{ day: 'Tuesday', payment_rate_within_7d: 0.34, sample_size: 20 }],
    best_time_of_day: [],
    best_channel: [],
    by_message_type: [],
  });
  assert.deepStrictEqual(insights, []);
});

// SECTION 4 (feature expansion) — recovery playbook.
section('Recovery playbook — computeStageRecommendation');

function paidRow(daysAgo, channel, actionType) {
  return { outcome_type: 'paid_within_7d', days_to_outcome: daysAgo, channel, action_type: actionType };
}
function unrecoveredRow(channel, actionType) {
  return { outcome_type: 'no_response', days_to_outcome: null, channel, action_type: actionType };
}

test('fewer than MIN_STAGE_SAMPLE_SIZE outcomes stores sample_size but no recommendation', () => {
  const rows = Array.from({ length: MIN_STAGE_SAMPLE_SIZE - 1 }, () => paidRow(5, 'whatsapp', 'whatsapp_sent'));
  const result = computeStageRecommendation(rows);
  assert.strictEqual(result.recovery_rate, null);
  assert.strictEqual(result.avg_days_to_recovery, null);
  assert.strictEqual(result.best_channel, null);
  assert.strictEqual(result.best_action_type, null);
  assert.strictEqual(result.sample_size, MIN_STAGE_SAMPLE_SIZE - 1);
});

test('at MIN_STAGE_SAMPLE_SIZE, the observed recovery rate and average days are computed', () => {
  const rows = [
    ...Array.from({ length: 4 }, () => paidRow(4, 'whatsapp', 'whatsapp_sent')),
    ...Array.from({ length: 6 }, () => unrecoveredRow('whatsapp', 'whatsapp_sent')),
  ];
  const result = computeStageRecommendation(rows);
  assert.strictEqual(result.sample_size, 10);
  assert.strictEqual(result.recovery_rate, 0.4);
  assert.strictEqual(result.avg_days_to_recovery, 4);
});

test('best_channel/best_action_type require their OWN minimum sample within the stage, not just the stage total', () => {
  const rows = [
    // whatsapp: 2 observations, both recovered — too few to be trusted on its own.
    paidRow(1, 'whatsapp', 'whatsapp_sent'),
    paidRow(1, 'whatsapp', 'whatsapp_sent'),
    // call: 8 observations, half recovered — clears outcomeService.MIN_SAMPLE_SIZE (5).
    ...Array.from({ length: 4 }, () => paidRow(3, 'call', 'call_logged')),
    ...Array.from({ length: 4 }, () => unrecoveredRow('call', 'call_logged')),
  ];
  const result = computeStageRecommendation(rows);
  assert.strictEqual(result.sample_size, 10);
  // whatsapp's 100% rate is real but its sample is too small to recommend —
  // call is the only channel/action_type that clears its own bar.
  assert.strictEqual(result.best_channel, 'call');
  assert.strictEqual(result.best_action_type, 'call_logged');
});

test('no channel/action_type clears its own minimum sample — no recommendation, not a guess', () => {
  const rows = Array.from({ length: 10 }, (_, i) => paidRow(2, i % 2 === 0 ? 'whatsapp' : 'email', 'whatsapp_sent'));
  const result = computeStageRecommendation(rows);
  // 5 whatsapp + 5 email — each exactly clears MIN_SAMPLE_SIZE (5), so this
  // one IS expected to pick a channel; assert it picks one of the two real
  // candidates rather than something outside the data.
  assert.ok(['whatsapp', 'email'].includes(result.best_channel));
});

// Decision Ledger — hardship has no AI-driven approval step in this product
// (see hardshipService.js's own top comment), so was_override is derived
// from this small, deterministic rule instead of a real prior recommendation.
section('Decision Ledger — computeHardshipRecommendation');

test('a Stable buyer: approve, whatever the length of the pause', () => {
  assert.strictEqual(computeHardshipRecommendation({ category: 'stable', pauseMonths: 1 }).action, 'approve');
  assert.strictEqual(computeHardshipRecommendation({ category: 'stable', pauseMonths: 3 }).action, 'approve');
});

test('a Watch buyer: approve only for a short pause', () => {
  assert.strictEqual(computeHardshipRecommendation({ category: 'watch', pauseMonths: 1 }).action, 'approve');
  assert.strictEqual(computeHardshipRecommendation({ category: 'watch', pauseMonths: 2 }).action, 'review');
});

test('Elevated and Critical: review, even for a one-month pause', () => {
  assert.strictEqual(computeHardshipRecommendation({ category: 'elevated', pauseMonths: 1 }).action, 'review');
  assert.strictEqual(computeHardshipRecommendation({ category: 'critical', pauseMonths: 1 }).action, 'review');
});

test('Insufficient data and "not assessed" are review — no rating is never read as a good one — and say so', () => {
  const none = computeHardshipRecommendation({ category: null, pauseMonths: 1 });
  const thin = computeHardshipRecommendation({ category: 'insufficient_data', pauseMonths: 1 });
  assert.strictEqual(none.action, 'review');
  assert.strictEqual(thin.action, 'review');
  assert.ok(/not been assessed/.test(none.reason) && /too little history/.test(thin.reason));
});

test('the recommendation names its basis and never predicts: no credit tier, no "risk", no "likely"', () => {
  for (const category of ['stable', 'watch', 'elevated', 'critical', 'insufficient_data', null]) {
    const r = computeHardshipRecommendation({ category, pauseMonths: 2 });
    assert.strictEqual(r.basis, 'payment_stress');
    assert.ok(!/credit|tier|risk|likely|probab/i.test(r.reason), r.reason);
  }
});

// Decision Ledger — restructure is atomic in this product (offer and
// completion in one call, restructureService.js's own SECTION 1 comment), so
// this asks a narrower question: did the payment history actually call for
// a restructure at the moment a human did one.
section('Decision Ledger — computeRestructureRecommendation');

test('two or more overdue installments recommends restructuring', () => {
  assert.strictEqual(computeRestructureRecommendation(2).action, 'restructure');
  assert.strictEqual(computeRestructureRecommendation(5).action, 'restructure');
});

test('fewer than two overdue installments recommends holding', () => {
  assert.strictEqual(computeRestructureRecommendation(0).action, 'hold');
  assert.strictEqual(computeRestructureRecommendation(1).action, 'hold');
});

// SECTION 5 (feature expansion) — developer DNA profile.
section('Developer DNA — giniCoefficient / coefficientOfVariation');

test('every rep closing the same number of deals is perfectly even — Gini 0', () => {
  assert.strictEqual(giniCoefficient([10, 10, 10, 10]), 0);
});

test('one rep closing everything, the rest closing nothing, is maximal concentration', () => {
  const g = giniCoefficient([0, 0, 0, 40]);
  assert.ok(g > 0.7, `expected high concentration, got ${g}`);
});

test('no reps at all has no distribution to measure', () => {
  assert.strictEqual(giniCoefficient([]), null);
});

test('no deals closed by anyone yet is even (0), not undefined', () => {
  assert.strictEqual(giniCoefficient([0, 0, 0]), 0);
});

test('a perfectly steady monthly collection series has zero variation', () => {
  assert.strictEqual(coefficientOfVariation([100, 100, 100, 100]), 0);
});

test('a wildly uneven series has a real, non-zero coefficient of variation', () => {
  const cv = coefficientOfVariation([10, 200, 5, 300]);
  assert.ok(cv > 0.5, `expected real spread, got ${cv}`);
});

test('fewer than 2 real data points is insufficient to say anything about consistency', () => {
  assert.strictEqual(coefficientOfVariation([100]), null);
  assert.strictEqual(coefficientOfVariation([]), null);
});

test('a zero mean cannot be normalized against — null, not Infinity or NaN', () => {
  assert.strictEqual(coefficientOfVariation([0, 0, 0]), null);
});

test('MIN_PEER_ORGS is exactly 5, per the commissioning spec\'s own explicit number', () => {
  assert.strictEqual(MIN_PEER_ORGS, 5);
});

// SECTION 6 (feature expansion) — AI Business Intelligence Assistant.
section('AI assistant — detectQuestionCategory');

test('a collections-shaped question resolves to collections', () => {
  assert.strictEqual(detectQuestionCategory('Why did collections drop this month?'), 'collections');
  assert.strictEqual(detectQuestionCategory('How much revenue did we bring in?'), 'collections');
});

test('a buyer/risk-shaped question resolves to buyers', () => {
  assert.strictEqual(detectQuestionCategory('Which buyers are most likely to default?'), 'buyers');
  assert.strictEqual(detectQuestionCategory('What is this customer\'s credit score?'), 'buyers');
});

test('a project-shaped question resolves to projects', () => {
  assert.strictEqual(detectQuestionCategory('Which project is performing best?'), 'projects');
});

test('a sales-rep-shaped question resolves to sales', () => {
  assert.strictEqual(detectQuestionCategory('Who is the top sales rep this quarter?'), 'sales');
});

test('a document-shaped question resolves to documents', () => {
  assert.strictEqual(detectQuestionCategory('How many unsigned documents do we have?'), 'documents');
});

test('a question naming none of the above falls back to executive, the broad snapshot', () => {
  assert.strictEqual(detectQuestionCategory('What changed since last week?'), 'executive');
  assert.strictEqual(detectQuestionCategory(''), 'executive');
});

test('a question matching more than one area resolves to the first category checked, deterministically', () => {
  // "collections" is checked before "buyers" — same question asked twice
  // must resolve the same way every time, not depend on object key order.
  assert.strictEqual(detectQuestionCategory('Which buyer default drove the drop in collections?'), 'collections');
});

section('AI assistant — resolveRefsInText / buildFallbackAnswer');

test('every buyer ref token in a reply is replaced with the real name', () => {
  const nameByRef = new Map([['BUYER_1', 'Mrs Adeyemi Okonkwo'], ['BUYER_2', 'Mr Bello']]);
  const text = 'BUYER_1 is 30 days late. BUYER_2 has an open promise.';
  assert.strictEqual(
    resolveRefsInText(text, nameByRef),
    'Mrs Adeyemi Okonkwo is 30 days late. Mr Bello has an open promise.'
  );
});

test('a ref with no matching name in the map is left as-is, not silently dropped', () => {
  const nameByRef = new Map([['BUYER_1', 'Mrs Adeyemi Okonkwo']]);
  assert.strictEqual(resolveRefsInText('BUYER_1 and BUYER_9', nameByRef), 'Mrs Adeyemi Okonkwo and BUYER_9');
});

test('the fallback answer is built entirely from the context object, with real figures', () => {
  const answer = buildFallbackAnswer({
    collections: { this_month: 5_000_000, last_month: 6_200_000 },
    overdue: { total_amount: 1_250_000, buyer_count: 4 },
    buyers_needing_attention: [{ customer_ref: 'BUYER_1', payment_stress: 'Critical' }],
  });
  assert.ok(answer.includes('5,000,000'));
  assert.ok(answer.includes('6,200,000'));
  assert.ok(answer.includes('1,250,000'));
  assert.ok(answer.includes('4'));
  assert.ok(answer.includes('BUYER_1'));
  assert.ok(answer.includes('Critical'));
  assert.ok(!/default risk|score/i.test(answer), 'the answer names a category, not a score');
});

// CONFIDENCE AND EVIDENCE DISPLAY — extractConfidenceBlock.
section('AI assistant — extractConfidenceBlock');

test('a well-formed trailing confidence block is parsed and stripped from the visible answer', () => {
  const raw = 'Collections dropped 12% this month.\n{"confidence":"high","sample_size":42,"date_range":"30 days"}';
  const { answer, confidence } = extractConfidenceBlock(raw);
  assert.strictEqual(answer, 'Collections dropped 12% this month.');
  assert.deepStrictEqual(confidence, { confidence: 'high', sample_size: 42, date_range: '30 days', caveat: null });
});

test('a code-fence-wrapped block is still parsed and fully stripped', () => {
  const raw = 'Three buyers are at risk.\n```json\n{"confidence":"medium","sample_size":8,"date_range":"90 days"}\n```';
  const { answer, confidence } = extractConfidenceBlock(raw);
  assert.strictEqual(answer, 'Three buyers are at risk.');
  assert.strictEqual(confidence.confidence, 'medium');
  assert.strictEqual(confidence.sample_size, 8);
});

test('fewer than 5 supporting records forces the limited-data caveat even if the model omitted one', () => {
  const raw = 'Only a couple of data points here.\n{"confidence":"low","sample_size":2,"date_range":"7 days"}';
  const { confidence } = extractConfidenceBlock(raw);
  assert.strictEqual(confidence.caveat, 'Limited data — this insight will improve as more operational history accumulates.');
});

test("the model's own caveat is kept as-is, not overwritten, even under the threshold", () => {
  const raw = 'x\n{"confidence":"low","sample_size":1,"date_range":"7 days","caveat":"Only one payment recorded this period."}';
  const { confidence } = extractConfidenceBlock(raw);
  assert.strictEqual(confidence.caveat, 'Only one payment recorded this period.');
});

test('5 or more supporting records adds no caveat on its own', () => {
  const raw = 'x\n{"confidence":"high","sample_size":5,"date_range":"30 days"}';
  const { confidence } = extractConfidenceBlock(raw);
  assert.strictEqual(confidence.caveat, null);
});

test('an answer with no JSON block at all returns the text unchanged and null confidence', () => {
  const raw = 'Archta does not have enough information to answer that question.';
  const { answer, confidence } = extractConfidenceBlock(raw);
  assert.strictEqual(answer, raw);
  assert.strictEqual(confidence, null);
});

test('a malformed trailing JSON block is left as plain text rather than crashing or eating the answer', () => {
  const raw = 'Here is my answer, which happens to end mid-sentence with a brace {';
  const { answer, confidence } = extractConfidenceBlock(raw);
  assert.strictEqual(answer, raw);
  assert.strictEqual(confidence, null);
});

test('a trailing JSON object with no confidence field is not treated as a confidence block', () => {
  const raw = 'Here is context: {"foo":"bar"}';
  const { answer, confidence } = extractConfidenceBlock(raw);
  assert.strictEqual(answer, raw);
  assert.strictEqual(confidence, null);
});

// SECTION 8 (feature expansion) — institutional memory.
section('Institutional memory — computeKeyMetrics');

function projectEvent(type, createdAt, data) {
  return { event_type: type, created_at: createdAt, event_data: data || {} };
}

test('total_buyers counts DISTINCT customers, not one per reservation', () => {
  const metrics = computeKeyMetrics([
    projectEvent('reservation_created', '2026-01-01', { customer_id: 'a' }),
    projectEvent('reservation_created', '2026-01-05', { customer_id: 'b' }),
    projectEvent('payment_received', '2026-02-01', { customer_id: 'a', amount: 100 }),
  ]);
  assert.strictEqual(metrics.total_buyers, 2);
});

test('total_collected sums every payment_received amount', () => {
  const metrics = computeKeyMetrics([
    projectEvent('payment_received', '2026-01-01', { customer_id: 'a', amount: 500000 }),
    projectEvent('payment_received', '2026-02-01', { customer_id: 'a', amount: 250000 }),
  ]);
  assert.strictEqual(metrics.total_collected, 750000);
});

test('default_rate is defaults over DISTINCT buyers, null when there were never any buyers', () => {
  const metrics = computeKeyMetrics([
    projectEvent('reservation_created', '2026-01-01', { customer_id: 'a' }),
    projectEvent('reservation_created', '2026-01-01', { customer_id: 'b' }),
    projectEvent('buyer_defaulted', '2026-02-01', { customer_id: 'a' }),
  ]);
  assert.strictEqual(metrics.default_rate, 0.5);
  assert.strictEqual(computeKeyMetrics([]).default_rate, null);
});

test('recovery_rate is recoveries over DEFAULTS, null (not 0) when nobody ever defaulted', () => {
  const noDefaults = computeKeyMetrics([projectEvent('reservation_created', '2026-01-01', { customer_id: 'a' })]);
  assert.strictEqual(noDefaults.recovery_rate, null);

  const oneOfTwoRecovered = computeKeyMetrics([
    projectEvent('buyer_defaulted', '2026-01-01', { customer_id: 'a' }),
    projectEvent('buyer_defaulted', '2026-01-02', { customer_id: 'b' }),
    projectEvent('buyer_recovered', '2026-02-01', { customer_id: 'a' }),
  ]);
  assert.strictEqual(oneOfTwoRecovered.recovery_rate, 0.5);
});

test('completion_days spans the FIRST reservation to the project_completed event', () => {
  const metrics = computeKeyMetrics([
    projectEvent('reservation_created', '2026-01-01T00:00:00Z', { customer_id: 'a' }),
    projectEvent('reservation_created', '2026-03-01T00:00:00Z', { customer_id: 'b' }), // later, does not count
    projectEvent('project_completed', '2026-04-01T00:00:00Z', {}),
  ]);
  assert.strictEqual(metrics.completion_days, 90);
});

test('completion_days is null when the project has not actually completed yet', () => {
  const metrics = computeKeyMetrics([projectEvent('reservation_created', '2026-01-01', { customer_id: 'a' })]);
  assert.strictEqual(metrics.completion_days, null);
});

test('the fallback summary is built entirely from key_metrics, with real figures', () => {
  const summary = buildFallbackSummary('Lekki Gardens', {
    total_buyers: 10, total_collected: 45_000_000, default_rate: 0.2, recovery_rate: 0.5, completion_days: 365,
  });
  assert.ok(summary.includes('Lekki Gardens'));
  assert.ok(summary.includes('10'));
  assert.ok(summary.includes('45,000,000'));
  assert.ok(summary.includes('20%'));
  assert.ok(summary.includes('50%'));
});

// SECTION 7 — smart payment plan AI. buildFallbackRecommendation is the pure
// tier-based heuristic used with no OPENAI_API_KEY or on a failed model call
// (planRecommendationService.gatherPlanState/recommendPlan touch the
// database and, for the model path, OpenAI — not exercised here).
test('buildFallbackRecommendation shortens the plan and raises the deposit as payment stress worsens', () => {
  const stable = buildFallbackRecommendation({ buyer_payment_stress: 'stable' });
  const watch = buildFallbackRecommendation({ buyer_payment_stress: 'watch' });
  const critical = buildFallbackRecommendation({ buyer_payment_stress: 'critical' });
  assert.ok(critical.recommended_installments < stable.recommended_installments);
  assert.ok(critical.recommended_deposit_percent > stable.recommended_deposit_percent);
  assert.ok(watch.recommended_deposit_percent > stable.recommended_deposit_percent && watch.recommended_deposit_percent < critical.recommended_deposit_percent);
  assert.strictEqual(stable.recommended_frequency, 'monthly');
  assert.strictEqual(critical.recommended_frequency, 'monthly');
});

test('buildFallbackRecommendation stays within the schema\'s bounds for every category, and says it in category words, never a score', () => {
  for (const category of ['stable', 'watch', 'elevated', 'critical', 'insufficient_data', 'not_assessed']) {
    const rec = buildFallbackRecommendation({ buyer_payment_stress: category });
    assert.ok(rec.recommended_installments >= 1 && rec.recommended_installments <= 120);
    assert.ok(rec.recommended_deposit_percent >= 0 && rec.recommended_deposit_percent <= 100);
    assert.ok(['monthly', 'quarterly'].includes(rec.recommended_frequency));
    assert.ok(rec.reasoning.length > 0 && !/credit|score|tier|likely|probab/i.test(rec.reasoning), rec.reasoning);
  }
});

test('buildFallbackRecommendation gives an unrated buyer the standard structure — Insufficient data and not assessed are neither good nor bad', () => {
  const standard = buildFallbackRecommendation({ buyer_payment_stress: 'stable' });
  for (const category of ['insufficient_data', 'not_assessed', 'something_unrecognised', undefined]) {
    const rec = buildFallbackRecommendation({ buyer_payment_stress: category });
    assert.strictEqual(rec.recommended_installments, standard.recommended_installments, String(category));
    assert.strictEqual(rec.recommended_deposit_percent, standard.recommended_deposit_percent, String(category));
  }
});

// SECTION 8 — legal document automation + e-signature.
test('SIGNABLE_DOC_TYPES is exactly the three contract types a buyer must countersign', () => {
  assert.deepStrictEqual(
    [...SIGNABLE_DOC_TYPES].sort(),
    ['deed_of_assignment', 'power_of_attorney', 'subscriber_agreement'].sort()
  );
});

test('fillPlaceholders escapes ordinary values but leaves rawKeys HTML intact', () => {
  const out = fillPlaceholders(
    '<p>{{buyer_name}}</p>{{signature_block}}',
    { buyer_name: '<script>alert(1)</script>', signature_block: '<img src="x.png">' },
    ['signature_block']
  );
  assert.ok(out.includes('&lt;script&gt;'), 'buyer_name was escaped');
  assert.ok(!out.includes('<script>'), 'raw script tag did not survive');
  assert.ok(out.includes('<img src="x.png">'), 'signature_block was inserted as raw HTML');
});

test('fillPlaceholders substitutes every occurrence of a repeated token', () => {
  const out = fillPlaceholders('{{unit_number}} / {{unit_number}}', { unit_number: 'A12' });
  assert.strictEqual(out, 'A12 / A12');
});

test('fillPlaceholders leaves an unrecognised token alone rather than blanking it', () => {
  const out = fillPlaceholders('{{buyer_name}} {{something_else}}', { buyer_name: 'Ada' });
  assert.strictEqual(out, 'Ada {{something_else}}');
});

test('verifySigningToken accepts a token minted for the document-signing audience', () => {
  const token = jwt.sign({ did: 'doc-1', org: 'org-1' }, env.jwt.secret, {
    algorithm: 'HS256', audience: 're-document-sign', expiresIn: '14d',
  });
  const claims = verifySigningToken(token);
  assert.strictEqual(claims.did, 'doc-1');
  assert.strictEqual(claims.org, 'org-1');
});

test('verifySigningToken rejects a staff token (no audience) presented as a signing link', () => {
  const staffToken = auth.issueToken({ id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', email: 'a@b.c' });
  assert.throws(() => verifySigningToken(staffToken));
});

test('verifySigningToken rejects a portal token (aud:re-portal) presented as a signing link', () => {
  const portalToken = portal.issuePortalToken({
    id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    organization_id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
    portal_token_version: 0,
  });
  assert.throws(() => verifySigningToken(portalToken));
});

test('verifySigningToken rejects an expired token', () => {
  const expired = jwt.sign({ did: 'doc-1', org: 'org-1' }, env.jwt.secret, {
    algorithm: 'HS256', audience: 're-document-sign', expiresIn: '-1s',
  });
  assert.throws(() => verifySigningToken(expired));
});

// SECTION 9 — WhatsApp native mini app. keywordIntent is the deterministic
// fallback used with no OPENAI_API_KEY or on a failed classification call —
// classifyIntent itself delegates straight to it in this offline suite
// (env.openai.apiKey is unset here), so testing both together also proves
// that wiring.
test('INTENTS is exactly the five the product spec names', () => {
  assert.deepStrictEqual([...INTENTS].sort(), [
    'check_balance', 'get_receipt', 'next_payment', 'pay_now', 'speak_to_agent',
  ].sort());
});

test('keywordIntent recognises each of the five intents from plain phrasing', () => {
  assert.strictEqual(keywordIntent('can I get my receipt please'), 'get_receipt');
  assert.strictEqual(keywordIntent('I want to pay online now'), 'pay_now');
  assert.strictEqual(keywordIntent('what is my outstanding balance'), 'check_balance');
  assert.strictEqual(keywordIntent('when is my next payment due'), 'next_payment');
  assert.strictEqual(keywordIntent('my agent never called me back, this is unacceptable'), 'speak_to_agent');
});

// FEATURE — WhatsApp payment collection loop. The three exact trigger
// words the product spec names, as a buyer would plausibly send them
// (WhatsApp messages arrive in whatever case the buyer typed).
test('keywordIntent recognises PAY, PAYMENT and I WANT TO PAY as pay_now, case-insensitively', () => {
  assert.strictEqual(keywordIntent('PAY'), 'pay_now');
  assert.strictEqual(keywordIntent('Payment'), 'pay_now');
  assert.strictEqual(keywordIntent('I want to pay'), 'pay_now');
});

// THE BUG this test guards: adding a bare "payment" match for the case
// above will silently swallow "next payment" phrasing into pay_now unless
// check_balance/next_payment are checked first — see keywordIntent's own
// comment on the ordering this depends on.
test('keywordIntent: "payment" inside a next-payment question still reads as next_payment, not pay_now', () => {
  assert.strictEqual(keywordIntent('when is my next payment due'), 'next_payment');
  assert.strictEqual(keywordIntent('what is my next installment amount'), 'next_payment');
});

test('keywordIntent defaults to speak_to_agent for a genuinely unclear message', () => {
  assert.strictEqual(keywordIntent('hello good morning'), 'speak_to_agent');
  assert.strictEqual(keywordIntent(''), 'speak_to_agent');
});

// SECTION 11 — the five v2 agents + Deal Manager. Only the pure parts are
// exercised offline here — everything else in these five files reads or
// writes the database, sends via notificationService, or calls OpenAI.
section('SECTION 11 — v2 agents');

test('collectionsAgent: WILL_PAY_RE / ALREADY_PAID_RE / CANNOT_PAY_RE match the phrasings they are meant to, and nothing else', () => {
  assert.ok(WILL_PAY_RE.test('I will pay on Friday'));
  assert.ok(WILL_PAY_RE.test("I'll pay by the 15th"));
  assert.strictEqual(WILL_PAY_RE.test('what is my balance'), false);

  assert.ok(ALREADY_PAID_RE.test('I have already paid this'));
  assert.ok(ALREADY_PAID_RE.test('I paid yesterday'));
  assert.strictEqual(ALREADY_PAID_RE.test('I will pay tomorrow'), false);

  assert.ok(CANNOT_PAY_RE.test('I cannot pay this month'));
  assert.ok(CANNOT_PAY_RE.test("I can't pay right now"));
  assert.strictEqual(CANNOT_PAY_RE.test('I will pay Friday'), false);
});

test('collectionsAgent.extractPromisedDate recognises tomorrow, a weekday name, and an explicit date', () => {
  // 2026-01-01 is a Thursday.
  assert.strictEqual(extractPromisedDate('I will pay tomorrow', '2026-01-01'), '2026-01-02');
  assert.strictEqual(extractPromisedDate('I will pay Friday', '2026-01-01'), '2026-01-02');
  assert.strictEqual(extractPromisedDate('I will pay by 15/03', '2026-01-01'), '2026-03-15');
});

test('collectionsAgent.extractPromisedDate defaults to a week out when no date is recognised', () => {
  assert.strictEqual(extractPromisedDate('I will pay soon, please be patient', '2026-01-01'), '2026-01-08');
});

test('collectionsAgent.extractPromisedDate never resolves a weekday to today itself', () => {
  // 2026-01-01 IS a Thursday — "pay Thursday" must mean next week's, not today.
  assert.strictEqual(extractPromisedDate('I will pay Thursday', '2026-01-01'), '2026-01-08');
});

test('salesAgent.bucketFor maps lead age to the right one of three messages', () => {
  assert.strictEqual(bucketFor(0), 'welcome');
  assert.strictEqual(bucketFor(2.9), 'welcome');
  assert.strictEqual(bucketFor(3), 'followup');
  assert.strictEqual(bucketFor(6.9), 'followup');
  assert.strictEqual(bucketFor(7), 'checkin');
  assert.strictEqual(bucketFor(30), 'checkin');
});

test('salesAgent never sends more than 3 messages to one unconverted lead, per the product spec', () => {
  assert.strictEqual(MAX_MESSAGES_PER_LEAD, 3);
});

test('financeAgent.isDue is true only on the 1st of the month, read in Africa/Lagos', () => {
  assert.ok(financeIsDue(new Date('2026-03-01T10:00:00Z')));
  assert.strictEqual(financeIsDue(new Date('2026-03-15T10:00:00Z')), false);
  assert.strictEqual(financeIsDue(new Date('2026-03-31T10:00:00Z')), false);
});

test('financeAgent.collectRecipientEmails combines notify_md_email and investor_emails, de-duplicated', () => {
  const emails = collectRecipientEmails({
    notify_md_email: 'md@company.com',
    investor_emails: 'investor1@x.com, md@company.com , investor2@x.com',
  });
  assert.deepStrictEqual(emails, ['md@company.com', 'investor1@x.com', 'investor2@x.com']);
});

test('financeAgent.collectRecipientEmails returns an empty list when nothing is configured', () => {
  assert.deepStrictEqual(collectRecipientEmails({}), []);
  assert.deepStrictEqual(collectRecipientEmails(null), []);
});

test('marketIntelAgent.isDue is true only on Mondays, read in Africa/Lagos', () => {
  // 2026-01-05 is a Monday.
  assert.ok(marketIntelIsDue(new Date('2026-01-05T10:00:00Z')));
  assert.strictEqual(marketIntelIsDue(new Date('2026-01-06T10:00:00Z')), false);
  assert.strictEqual(marketIntelIsDue(new Date('2026-01-11T10:00:00Z')), false); // Sunday
});

test('sales_director CAN restructure plans, renew tenancies, approve commissions and read the full brief', () => {
  assert.ok(canAccess('sales_director', 'reservations.restructure'));
  assert.ok(canAccess('sales_director', 'reservations.renewTenancy'));
  assert.ok(canAccess('sales_director', 'commissions.approve'));
  assert.ok(canAccess('sales_director', 'brief.read'));
});

// FEATURE — "Change rep" on a reservation, and "Reassign all reservations"
// from a rep's profile, both change whose commission accrues going forward.
// Same DIRECTORS-only tier as restructuring a plan.
test('reservations.reassign is owner/sales_director only', () => {
  assert.ok(canAccess('owner', 'reservations.reassign'));
  assert.ok(canAccess('sales_director', 'reservations.reassign'));
  assert.strictEqual(canAccess('sales_rep', 'reservations.reassign'), false);
  assert.strictEqual(canAccess('collections', 'reservations.reassign'), false);
  assert.strictEqual(canAccess('documentation', 'reservations.reassign'), false);
});

// SECTION 2 — every operational role except Documentation may log a call or
// visit note; routes/customers.js narrows sales_rep further to their own
// buyers only (a row-level check, not part of this matrix).
// FEATURE — hardship review is owner/sales_director only, never automatic
// and never a collections/rep decision (CLAUDE.md's spec for this feature).
// SECTION 9 — "Apply for bank financing" only shows once 30% of the
// buyer's WHOLE account is paid AND their credit score is above 40 — both
// conditions, not either.
test('financing eligibility requires 30%+ paid AND credit score above 40', () => {
  assert.strictEqual(isFinancingEligible({ totalContracted: 10_000_000, totalPaid: 3_000_000, creditScoreValue: 50 }), true);
  assert.strictEqual(isFinancingEligible({ totalContracted: 10_000_000, totalPaid: 2_999_999, creditScoreValue: 50 }), false);
  assert.strictEqual(isFinancingEligible({ totalContracted: 10_000_000, totalPaid: 5_000_000, creditScoreValue: 40 }), false); // exactly 40 is not ABOVE 40
  assert.strictEqual(isFinancingEligible({ totalContracted: 0, totalPaid: 0, creditScoreValue: 100 }), false); // nothing contracted yet
});

// SECTION 11 — handover checklist and snagging: same DIRECTORS tier as
// restructuring a plan or renewing a tenancy, another sales-completion task.
// SECTION 12 — contractors/outflow tracking is owner only, same tier as the
// investor report it sits beside on the Reports screen.
// SECTION 13 — community moderation (read every project's threads, pin,
// remove) is owner/sales_director, same tier as legal.read and other
// oversight-not-authorship actions.
// SECTION 15 — the health score and its signal breakdown are owner only,
// same tier as the investor report.
test('projectHealth.read is owner-only', () => {
  assert.ok(canAccess('owner', 'projectHealth.read'));
  assert.strictEqual(canAccess('sales_director', 'projectHealth.read'), false);
  assert.strictEqual(canAccess('collections', 'projectHealth.read'), false);
});

test('community.moderate is owner/sales_director only', () => {
  assert.ok(canAccess('owner', 'community.moderate'));
  assert.ok(canAccess('sales_director', 'community.moderate'));
  assert.strictEqual(canAccess('sales_rep', 'community.moderate'), false);
  assert.strictEqual(canAccess('collections', 'community.moderate'), false);
});

// SECTION 15 — the abandoned-project health score's shared scaling
// function. Every one of the five signals goes through this, so its own
// correctness (clamped, linear, direction-agnostic) is worth asserting
// directly rather than only indirectly through five separate signal tests.
test('projectHealthService.scale: linear between badAt and goodAt, clamped outside it', () => {
  assert.strictEqual(projectHealthScale(90, 90, 14, 20), 0, 'at or below badAt scores zero');
  assert.strictEqual(projectHealthScale(200, 90, 14, 20), 0, 'worse than badAt still floors at zero, never negative');
  assert.strictEqual(projectHealthScale(14, 90, 14, 20), 20, 'at or above goodAt scores full marks');
  assert.strictEqual(projectHealthScale(0, 90, 14, 20), 20, 'better than goodAt still caps at full marks');
  assert.strictEqual(projectHealthScale(52, 90, 14, 20), 10, 'halfway between badAt and goodAt scores half marks');
});

test('projectHealthService.scale: also works with badAt > goodAt (fewer complaints = more points)', () => {
  assert.strictEqual(projectHealthScale(0, 5, 0, 20), 20, 'zero complaints scores full marks');
  assert.strictEqual(projectHealthScale(5, 5, 0, 20), 0, 'five complaints (badAt) scores zero');
  assert.strictEqual(projectHealthScale(10, 5, 0, 20), 0, 'worse than badAt still floors at zero');
});

test('projectHealth thresholds: warning (60) is stricter than critical (40) — a project cannot be critical without also being a warning', () => {
  assert.ok(CRITICAL_THRESHOLD < WARNING_THRESHOLD);
});

test('contractors.manage is owner-only', () => {
  assert.ok(canAccess('owner', 'contractors.manage'));
  assert.strictEqual(canAccess('sales_director', 'contractors.manage'), false);
  assert.strictEqual(canAccess('collections', 'contractors.manage'), false);
});

test('handover.manage is owner/sales_director only', () => {
  assert.ok(canAccess('owner', 'handover.manage'));
  assert.ok(canAccess('sales_director', 'handover.manage'));
  assert.strictEqual(canAccess('sales_rep', 'handover.manage'), false);
  assert.strictEqual(canAccess('collections', 'handover.manage'), false);
  assert.strictEqual(canAccess('documentation', 'handover.manage'), false);
});

test('financing.manage is owner-only; financing.read is owner/sales_director', () => {
  assert.ok(canAccess('owner', 'financing.manage'));
  assert.strictEqual(canAccess('sales_director', 'financing.manage'), false);

  assert.ok(canAccess('owner', 'financing.read'));
  assert.ok(canAccess('sales_director', 'financing.read'));
  assert.strictEqual(canAccess('sales_rep', 'financing.read'), false);
});

// SECTION 8 — opening/editing a legal case is owner-only (same weight as
// waiving debt); a director may still READ where every case stands.
test('legal.manage is owner-only; legal.read is owner/sales_director', () => {
  assert.ok(canAccess('owner', 'legal.manage'));
  assert.strictEqual(canAccess('sales_director', 'legal.manage'), false);
  assert.strictEqual(canAccess('collections', 'legal.manage'), false);

  assert.ok(canAccess('owner', 'legal.read'));
  assert.ok(canAccess('sales_director', 'legal.read'));
  assert.strictEqual(canAccess('sales_rep', 'legal.read'), false);
  assert.strictEqual(canAccess('collections', 'legal.read'), false);
  assert.strictEqual(canAccess('documentation', 'legal.read'), false);
});

test('hardship.review is owner/sales_director only', () => {
  assert.ok(canAccess('owner', 'hardship.review'));
  assert.ok(canAccess('sales_director', 'hardship.review'));
  assert.strictEqual(canAccess('sales_rep', 'hardship.review'), false);
  assert.strictEqual(canAccess('collections', 'hardship.review'), false);
  assert.strictEqual(canAccess('documentation', 'hardship.review'), false);
});

// SECTION 5 — the buyer message thread is a sales channel, not a
// collections or paperwork one.
test('messages.read/write are owner/sales_director/sales_rep, not collections or documentation', () => {
  for (const action of ['messages.read', 'messages.write']) {
    assert.ok(canAccess('owner', action));
    assert.ok(canAccess('sales_director', action));
    assert.ok(canAccess('sales_rep', action));
    assert.strictEqual(canAccess('collections', action), false);
    assert.strictEqual(canAccess('documentation', action), false);
  }
});

test('activities.write is everyone except documentation', () => {
  assert.ok(canAccess('owner', 'activities.write'));
  assert.ok(canAccess('sales_director', 'activities.write'));
  assert.ok(canAccess('sales_rep', 'activities.write'));
  assert.ok(canAccess('collections', 'activities.write'));
  assert.strictEqual(canAccess('documentation', 'activities.write'), false);
});

// Sales Rep gets 403 on record payment, generate document, view other rep's
// buyers. The third is a row-level filter (customers.js), not a permission
// gate, so it is asserted at the schema-test level against real rows; here we
// assert the two route-level gates a rep hits regardless of whose data.
test('sales_rep is refused: record payment, generate document', () => {
  assert.strictEqual(canAccess('sales_rep', 'payments.record'), false);
  assert.strictEqual(canAccess('sales_rep', 'documents.generate'), false);
});

test('sales_rep CAN create their own buyers and reservations, and request (not generate) a document', () => {
  assert.ok(canAccess('sales_rep', 'customers.create'));
  assert.ok(canAccess('sales_rep', 'reservations.create'));
  assert.ok(canAccess('sales_rep', 'documents.create'));
  assert.strictEqual(canAccess('sales_rep', 'documents.generate'), false);
});

// Collections gets 403 on create reservation, generate document, view
// commissions.
test('collections is refused: create reservation, generate document, view commissions', () => {
  assert.strictEqual(canAccess('collections', 'reservations.create'), false);
  assert.strictEqual(canAccess('collections', 'documents.generate'), false);
  assert.strictEqual(canAccess('collections', 'commissions.read'), false);
});

test('collections CAN record payments, log promises, and see every overdue buyer', () => {
  assert.ok(canAccess('collections', 'payments.record'));
  assert.ok(canAccess('collections', 'promises.write'));
  assert.ok(canAccess('collections', 'atRisk.read'));
});

// Documentation gets 403 on record payment, view commissions, view brief.
test('documentation is refused: record payment, view commissions, view brief', () => {
  assert.strictEqual(canAccess('documentation', 'payments.record'), false);
  assert.strictEqual(canAccess('documentation', 'commissions.read'), false);
  assert.strictEqual(canAccess('documentation', 'brief.read'), false);
});

test('documentation CAN generate documents and update their status, but cannot see financial amounts', () => {
  assert.ok(canAccess('documentation', 'documents.generate'));
  assert.ok(canAccess('documentation', 'documents.updateStatus'));
  assert.strictEqual(canAccess('documentation', 'financial.view'), false);
});

test('every role is refused the actions the spec names as owner-only', () => {
  for (const role of ROLES.filter((r) => r !== 'owner')) {
    assert.strictEqual(canAccess(role, 'payments.waive'), false, `${role} must not waive`);
    assert.strictEqual(canAccess(role, 'settings.transferOwner'), false, `${role} must not transfer ownership`);
    assert.strictEqual(canAccess(role, 'recycle.delete'), false, `${role} must not delete`);
  }
});

// actionsFor is what GET /auth/me sends the browser — it has to be the exact
// inverse of canAccess, or the frontend draws a different model than the
// server enforces.
test('actionsFor(role) agrees with canAccess for every action', () => {
  var { PERMISSIONS } = require('../services/permissions');
  for (const role of ROLES) {
    const actions = actionsFor(role);
    for (const action of Object.keys(PERMISSIONS)) {
      assert.strictEqual(
        actions.includes(action), canAccess(role, action),
        `actionsFor/canAccess disagree for ${role}/${action}`
      );
    }
  }
});

// Only the owner may invite a Head of Sales; a Head of Sales may build their
// own team (reps, collections, documentation) but not appoint a second one.
test('canInviteRole: only owner invites sales_director; sales_director invites the rest', () => {
  assert.ok(canInviteRole('owner', 'sales_director'));
  assert.strictEqual(canInviteRole('sales_director', 'sales_director'), false);
  assert.ok(canInviteRole('sales_director', 'sales_rep'));
  assert.ok(canInviteRole('sales_director', 'collections'));
  assert.ok(canInviteRole('sales_director', 'documentation'));
  // Nobody outside owner/sales_director may invite at all — team.invite is
  // DIRECTORS-only, and canInviteRole checks it before anything else.
  assert.strictEqual(canInviteRole('sales_rep', 'sales_rep'), false);
  assert.strictEqual(canInviteRole('collections', 'collections'), false);
});

test('canInviteRole refuses a non-invitable target regardless of who is asking', () => {
  assert.strictEqual(canInviteRole('owner', 'owner'), false);
  assert.strictEqual(canInviteRole('owner', 'not-a-real-role'), false);
});

// 11th workspace invite rejected — the pure half of the check (the counting
// query itself is asserted against real rows in schema.test.js).
test('wouldExceedWorkspaceCap: refuses the 11th workspace, allows up to the 10th', () => {
  assert.strictEqual(wouldExceedWorkspaceCap(9), false);
  assert.strictEqual(wouldExceedWorkspaceCap(10), true);
  assert.strictEqual(wouldExceedWorkspaceCap(15), true);
  assert.strictEqual(wouldExceedWorkspaceCap(0), false);
});

// ── Role-change guards (self-demotion / downgrade confirmation) ─────────
test('isDowngrade: owner→director and director→operational are downgrades', () => {
  assert.ok(isDowngrade('owner', 'sales_director'));
  assert.ok(isDowngrade('owner', 'sales_rep'));
  assert.ok(isDowngrade('sales_director', 'sales_rep'));
  assert.ok(isDowngrade('sales_director', 'collections'));
  assert.ok(isDowngrade('sales_director', 'documentation'));
});

test('isDowngrade: promotions and lateral moves between operational roles are not downgrades', () => {
  assert.strictEqual(isDowngrade('sales_rep', 'sales_director'), false);
  assert.strictEqual(isDowngrade('sales_director', 'owner'), false);
  // sales_rep, collections and documentation are peers — moving between them
  // is a different job, not a step down either way.
  assert.strictEqual(isDowngrade('sales_rep', 'collections'), false);
  assert.strictEqual(isDowngrade('collections', 'documentation'), false);
  assert.strictEqual(isDowngrade('documentation', 'sales_rep'), false);
  assert.strictEqual(isDowngrade('owner', 'owner'), false);
});

test('capabilitiesLostGoingFrom: owner→sales_director loses only owner-exclusive actions', () => {
  const lost = capabilitiesLostGoingFrom('owner', 'sales_director');
  assert.strictEqual(lost.length, 1);
  assert.match(lost[0], /owner-only actions/);
});

test('capabilitiesLostGoingFrom: sales_director→sales_rep keeps selling, loses money-in and paperwork', () => {
  const lost = capabilitiesLostGoingFrom('sales_director', 'sales_rep');
  assert.ok(lost.some((l) => /director-level access/.test(l)));
  assert.ok(lost.some((l) => /recording payments/.test(l)));
  assert.ok(lost.some((l) => /generating, updating and downloading documents/.test(l)));
  // sales_rep keeps SELLERS access, so that group must not appear as lost.
  assert.ok(!lost.some((l) => /creating buyers and reservations/.test(l)));
});

test('capabilitiesLostGoingFrom: sales_director→collections keeps money-in, loses paperwork and selling', () => {
  const lost = capabilitiesLostGoingFrom('sales_director', 'collections');
  assert.ok(!lost.some((l) => /recording payments/.test(l)), 'collections keeps money-in access');
  assert.ok(lost.some((l) => /generating, updating and downloading documents/.test(l)));
  assert.ok(lost.some((l) => /creating buyers and reservations/.test(l)));
});

test('capabilitiesLostGoingFrom: a lateral move between operational roles is not empty either way it is asked', () => {
  // Confirms the function itself is accurate even when isDowngrade() (the
  // thing that decides whether to call it at all) would say "not a
  // downgrade" — sales_rep and collections really do have different,
  // non-overlapping capabilities, which is the whole reason neither ranks
  // above the other.
  assert.ok(capabilitiesLostGoingFrom('sales_rep', 'collections').some((l) => /creating buyers and reservations/.test(l)));
  assert.ok(capabilitiesLostGoingFrom('collections', 'sales_rep').some((l) => /recording payments/.test(l)));
});

// ── Branding — logo resolution (migrations/015) ─────────────────────────
//
// resolveBranding() otherwise talks to a real Supabase client, but
// supabaseAdmin.from is a plain reassignable property (middleware/orgContext.js),
// so it can be swapped for a stub that answers `.select().eq().maybeSingle()`
// from an in-memory fixture, keyed by the id each query filters on — no
// network, no PGlite, just the same object reference brandingService.js holds.
function withFakeBranding(fixturesByTable, fn) {
  const original = supabaseAdmin.from;
  supabaseAdmin.from = (table) => {
    const byId = fixturesByTable[table] || {};
    let idValue;
    const builder = {
      select: () => builder,
      eq: (_column, value) => { idValue = value; return builder; },
      maybeSingle: async () => ({ data: byId[idValue] || null }),
    };
    return builder;
  };
  return fn().finally(() => { supabaseAdmin.from = original; });
}

async function runBrandingTests() {
  section('Branding — logo resolution');

  await testAsync('teams.logo_url wins for a team workspace even when re_org_settings has other fields set', async () => {
    const branding = await withFakeBranding({
      re_org_settings: { 'team-1': { company_name: 'Acme Estates', logo_url: null, address: null } },
      teams: { 'team-1': { name: 'Acme Estates', owner_id: 'owner-1', logo_url: 'https://cdn.example.com/team.png' } },
      users: { 'owner-1': { full_name: 'Owner', brand_logo_url: 'https://cdn.example.com/owner.png' } },
    }, () => resolveBranding('team-1'));
    assert.strictEqual(branding.logo_url, 'https://cdn.example.com/team.png');
    // company_name is untouched by this change — still answered by the settings row.
    assert.strictEqual(branding.company_name, 'Acme Estates');
  });

  await testAsync('re_org_settings.logo_url wins over the owner profile when the team has not uploaded one — even with nothing else set on that row', async () => {
    const branding = await withFakeBranding({
      re_org_settings: { 'team-2': { logo_url: 'https://cdn.example.com/org.png' } }, // ONLY logo_url set
      teams: { 'team-2': { name: 'Bravo Homes', owner_id: 'owner-2', logo_url: null } },
      users: { 'owner-2': { full_name: 'Owner Two', brand_logo_url: 'https://cdn.example.com/owner2.png' } },
    }, () => resolveBranding('team-2'));
    assert.strictEqual(branding.logo_url, 'https://cdn.example.com/org.png');
  });

  await testAsync('falls back to the owner\'s brand_logo_url when neither the team nor org settings has a logo', async () => {
    const branding = await withFakeBranding({
      re_org_settings: {},
      teams: { 'team-3': { name: 'Charlie Realty', owner_id: 'owner-3', logo_url: null } },
      users: { 'owner-3': { full_name: 'Owner Three', brand_logo_url: 'https://cdn.example.com/owner3.png' } },
    }, () => resolveBranding('team-3'));
    assert.strictEqual(branding.logo_url, 'https://cdn.example.com/owner3.png');
    assert.strictEqual(branding.company_name, 'Charlie Realty'); // unaffected by this change
  });

  await testAsync('a solo workspace (no teams row) still resolves logo_url as re_org_settings then the user\'s own brand_logo_url', async () => {
    const branding = await withFakeBranding({
      re_org_settings: {},
      teams: {},
      users: { 'solo-user-1': { full_name: 'Solo Person', brand_logo_url: 'https://cdn.example.com/solo.png' } },
    }, () => resolveBranding('solo-user-1'));
    assert.strictEqual(branding.logo_url, 'https://cdn.example.com/solo.png');
  });
}

// SECTION 4 — hardshipService.requestPause's input validation. Both bad-input
// cases throw before the function ever touches supabaseAdmin (see the file's
// own source — the length/range checks run first), so a fake customer object
// is enough; no database stub required, unlike runBrandingTests above.
async function runHardshipValidationTests() {
  section('Hardship mode — request validation');

  const fakeCustomer = { id: 'cust-1', organization_id: 'org-1', full_name: 'Buyer', email: null };

  await testAsync('a reason under 20 characters is refused before any database read', async () => {
    await assert.rejects(
      () => requestPause(fakeCustomer, 'res-1', { reason: 'too short', pauseMonths: 1 }),
      /at least 20 characters/
    );
  });

  await testAsync('pause_months outside 1-3 is refused', async () => {
    await assert.rejects(
      () => requestPause(fakeCustomer, 'res-1', { reason: 'Lost my job and need time to recover', pauseMonths: 4 }),
      /between 1 and 3/
    );
    await assert.rejects(
      () => requestPause(fakeCustomer, 'res-1', { reason: 'Lost my job and need time to recover', pauseMonths: 0 }),
      /between 1 and 3/
    );
  });
}

// SECTION 10 — the exchange-rate cache. Seeding a FRESH cache via
// _setCacheForTests means getRates() takes its cache-hit path and never
// calls the real ExchangeRate-API — deterministic and offline, the same
// reasoning every other suite in this file relies on.
async function runExchangeRateTests() {
  section('Exchange rates — display cache (SECTION 10)');

  await testAsync('a fresh cache is served as-is, filtered to the four display currencies, and marked not stale', async () => {
    exchangeRateService._setCacheForTests({
      rates: { USD: 0.0006, GBP: 0.00048, EUR: 0.00055, CAD: 0.00082, JPY: 0.09 },
      fetched_at: Date.now(),
    });
    const result = await exchangeRateService.getRates();
    assert.strictEqual(result.base, 'NGN');
    assert.deepStrictEqual(Object.keys(result.rates).sort(), ['CAD', 'EUR', 'GBP', 'USD']);
    assert.strictEqual(result.stale, false);
  });

  await testAsync('a refresh failure falls back to the stale cache rather than throwing or returning nothing', async () => {
    exchangeRateService._setCacheForTests({
      rates: { USD: 0.0006, GBP: 0.00048 },
      fetched_at: Date.now() - (exchangeRateService.CACHE_TTL_MS + 60_000),
    });
    // Swapped for the duration of this one call and restored after, the same
    // pattern every withFake* helper in this file uses for supabaseAdmin.from
    // — this suite stays offline even though getRates() would otherwise hit
    // the real ExchangeRate-API once the cache is stale.
    const originalFetch = global.fetch;
    global.fetch = async () => { throw new Error('network unreachable in test'); };
    try {
      const result = await exchangeRateService.getRates();
      assert.ok(result.rates, 'falls back to the stale cache rather than returning nothing');
      assert.strictEqual(result.rates.USD, 0.0006);
    } finally {
      global.fetch = originalFetch;
    }
  });
}

// ── Credentials — encrypting a workspace's own Paystack/Resend keys ─────
// (src/utils/credentials.js, migrations/017 + 018). Pure crypto, no
// database — the DB half (a value actually round-tripping through
// re_org_settings) is asserted in schema.test.js.
section('Credentials — AES-256-GCM at rest');

test('encrypt then decrypt returns the original plaintext', () => {
  const stored = encrypt('sk_live_abcdef1234567890');
  assert.strictEqual(decrypt(stored), 'sk_live_abcdef1234567890');
});

test('two encryptions of the same plaintext produce different ciphertext (random IV)', () => {
  const a = encrypt('sk_live_same_key');
  const b = encrypt('sk_live_same_key');
  assert.notStrictEqual(a, b);
  assert.strictEqual(decrypt(a), decrypt(b));
});

test('decrypt throws on a tampered ciphertext instead of returning garbage', () => {
  const stored = Buffer.from(encrypt('sk_live_do_not_corrupt'), 'base64');
  stored[stored.length - 1] ^= 0xff; // flip the last ciphertext byte
  assert.throws(() => decrypt(stored.toString('base64')));
});

test('decrypt(null) is null, not a thrown error — "no key configured" is not tampering', () => {
  assert.strictEqual(decrypt(null), null);
});

test('last4 returns only the final four characters', () => {
  assert.strictEqual(last4('sk_live_abcdef7f3a'), '7f3a');
  assert.strictEqual(last4('ab'), 'ab'); // shorter than 4 — the whole thing, not padded
});

// ── errorHandler — headers-sent guard, no-reflection messages, code fallback
// (src/middleware/errorHandler.js). Pure middleware functions taking plain
// req/res objects — no Express app or network needed to exercise them.
section('errorHandler — headersSent guard, no-reflection messages, SQLSTATE fallback');
{
  const { errorHandler, notFound } = require('../middleware/errorHandler');

  test('errorHandler defers to next(err) instead of writing a second response once headers are sent', () => {
    // reports.js's CSV export streams headers before the body; if a later
    // error reaches errorHandler in that state, res.status().json() throws
    // ERR_HTTP_HEADERS_SENT. res below throws if either is called at all, so
    // this fails loudly if the guard regresses.
    const res = {
      headersSent: true,
      status() { throw new Error('must not call res.status() once headers are sent'); },
      json() { throw new Error('must not call res.json() once headers are sent'); },
    };
    const req = { method: 'GET', originalUrl: '/api/re/reports/collections.csv' };
    const err = new Error('boom mid-stream');
    let nextArg = 'not called';
    errorHandler(err, req, res, (passed) => { nextArg = passed; });
    assert.strictEqual(nextArg, err);
  });

  test('errorHandler logs a SQLSTATE fallback (and never .hint/.details) for a plain supabase-js error with no .stack', () => {
    const logs = [];
    const original = console.error;
    console.error = (...args) => logs.push(args.join(' '));
    try {
      const res = { headersSent: false, status() { return this; }, json() {} };
      const req = { method: 'POST', originalUrl: '/api/re/units' };
      // supabase-js throws a plain {message, details, hint, code} object, not
      // an Error — no .stack. .details/.hint can quote an offending row's
      // actual values (CLAUDE.md's "Data retention" section), so only
      // .message and the SQLSTATE .code may ever reach the log.
      const dbErr = {
        message: 'duplicate key value violates unique constraint',
        code: '23505',
        details: 'Key (unit_number)=(A101) already exists.',
        hint: 'row-data-must-not-be-logged',
      };
      errorHandler(dbErr, req, res, () => {});
    } finally {
      console.error = original;
    }
    const joined = logs.join('\n');
    assert.ok(joined.includes('code=23505'), `expected a SQLSTATE fallback in the log, got: ${joined}`);
    assert.ok(!joined.includes('row-data-must-not-be-logged'), 'err.hint must never be logged');
    assert.ok(!joined.includes('unit_number'), 'err.details must never be logged');
  });

  test('a deliberate 4xx carries its application code; a driver code and a 5xx never do', () => {
    const run = (err) => { let body = null; const res = { headersSent: false, status() { return this; }, json(b) { body = b; } };
      const orig = console.error; console.error = () => {}; try { errorHandler(err, { method: 'POST', originalUrl: '/x' }, res, () => {}); } finally { console.error = orig; } return body; };
    assert.strictEqual(run(Object.assign(new Error('Confirm the notice.'), { statusCode: 400, code: 'NOTICE_REQUIRED' })).code, 'NOTICE_REQUIRED');
    assert.strictEqual(run(Object.assign(new Error('exists'), { statusCode: 409, code: 'INQUIRY_EXISTS' })).code, 'INQUIRY_EXISTS');
    assert.ok(!('code' in run(Object.assign(new Error('bad'), { statusCode: 400, code: '23514' }))), 'a SQLSTATE is not an application code');
    assert.ok(!('code' in run(Object.assign(new Error('bad'), { statusCode: 400, code: 'PGRST204' }))));
    assert.ok(!('code' in run(Object.assign(new Error('boom'), { statusCode: 500, code: 'SOME_INTERNAL_CODE' }))), 'a 5xx hides internals');
    assert.ok(!('code' in run(Object.assign(new Error('plain'), { statusCode: 404 }))));
  });

  test('notFound returns a constant message and does not reflect req.originalUrl into the response', () => {
    let statusCode = null;
    let body = null;
    const res = {
      status(code) { statusCode = code; return this; },
      json(payload) { body = payload; },
    };
    const req = { method: 'GET', originalUrl: '/api/re/"><script>alert(1)</script>' };
    notFound(req, res);
    assert.strictEqual(statusCode, 404);
    assert.strictEqual(body.error, 'Not found.');
    assert.ok(!body.error.includes('<script>'), 'notFound must not reflect the request URL back to the caller');
  });
}

// ── RBAC — sales_rep gains read-only payment status + document download ──
// (src/services/permissions.js). This file's own role description for
// sales_rep says "sees payment status, cannot record payment" — until this
// fix, payments.read/payments.schedule granted NEITHER, contradicting it.
// documents.download similarly excluded sales_rep even though
// documents.create/read already included them ("can request, cannot issue").
section('RBAC — sales_rep read-only payments + document download (permissions.js)');

test('sales_rep can now read payment status and the schedule, but still cannot record a payment', () => {
  assert.strictEqual(canAccess('sales_rep', 'payments.read'), true);
  assert.strictEqual(canAccess('sales_rep', 'payments.schedule'), true);
  assert.strictEqual(canAccess('sales_rep', 'payments.record'), false);
  assert.strictEqual(canAccess('sales_rep', 'payments.init'), false);
  assert.strictEqual(canAccess('sales_rep', 'payments.reallocate'), false);
});

test('sales_rep can now download a document they requested, but still cannot generate one', () => {
  assert.strictEqual(canAccess('sales_rep', 'documents.download'), true);
  assert.strictEqual(canAccess('sales_rep', 'documents.generate'), false);
  assert.strictEqual(canAccess('sales_rep', 'documents.updateStatus'), false);
});

test('collections and documentation are unaffected by the sales_rep additions above', () => {
  // The fix widened two grants by exactly one role each — confirms nothing
  // else in the matrix moved as a side effect.
  assert.strictEqual(canAccess('collections', 'payments.read'), true); // was already MONEY_IN
  assert.strictEqual(canAccess('collections', 'documents.download'), false); // never granted
  assert.strictEqual(canAccess('documentation', 'payments.read'), false);
});

// actionsFor/canAccess must still agree after this change — the existing
// "actionsFor(role) agrees with canAccess for every action" test above
// already re-runs against the live PERMISSIONS object, so a second explicit
// check here would be redundant; this section instead checks the two
// specific grants the fix touched, which that generic loop does not name.

// ── stripFinancials — commission_rate is now stripped (routes/reservations.js) ──
// migrations/020 added commission_rate to re_reservations; select('*') in
// GET /reservations returns it to documentation same as list_price/
// total_amount unless the strip covers it too.
section('stripFinancials strips commission_rate (routes/reservations.js)');

test('nulls list_price, plan total_amount AND commission_rate — a documentation officer sees no naira figure and no percentage', () => {
  const reservation = {
    id: 'res-1',
    commission_rate: 5,
    re_units: { unit_number: 'B12', list_price: 45_000_000 },
    re_installment_plans: [{ id: 'plan-1', total_amount: 45_000_000 }],
  };
  reservationsRouter.stripFinancials(reservation);
  assert.strictEqual(reservation.commission_rate, null);
  assert.strictEqual(reservation.re_units.list_price, null);
  assert.strictEqual(reservation.re_installment_plans[0].total_amount, null);
});

test('stripFinancials handles a reservation with no plan yet without throwing', () => {
  const reservation = { id: 'res-2', commission_rate: 3.5, re_units: null, re_installment_plans: [] };
  assert.doesNotThrow(() => reservationsRouter.stripFinancials(reservation));
  assert.strictEqual(reservation.commission_rate, null);
});

// ── Audit financial content gate (routes/audit.js) ────────────────────────
// audit.readEntity is granted to every role including documentation
// (permissions.js), and GET /entity/:type/:id otherwise returned raw
// summary/metadata with no gate — the same class of leak customers.js/
// units.js/reservations.js already guard against on their own direct views.
section('Audit entity route — financial content gate (routes/audit.js)');

const sampleAuditRows = [
  { id: 'a1', entity_type: 're_payments', summary: '₦500,000 payment voided — wrong amount', metadata: { amount: 500000 } },
  { id: 'a2', entity_type: 're_commissions', summary: 'Commission of ₦93,750 marked paid', metadata: { amount: 93750 } },
  { id: 'a3', entity_type: 're_units', summary: 'List price changed to ₦46,000,000', metadata: { list_price: 46000000 } },
  { id: 'a4', entity_type: 're_reservations', summary: 'Reservation moved from reserved to confirmed', metadata: { from: 'reserved', to: 'confirmed' } },
];

test('redactFinancialAuditRows strips summary/metadata on financial entity types when the caller lacks financial.view', () => {
  const redacted = auditRouter.redactFinancialAuditRows(sampleAuditRows, false);
  const payment = redacted.find((r) => r.id === 'a1');
  const commission = redacted.find((r) => r.id === 'a2');
  const unit = redacted.find((r) => r.id === 'a3');
  assert.strictEqual(payment.summary, null);
  assert.deepStrictEqual(payment.metadata, {});
  assert.strictEqual(commission.summary, null);
  assert.strictEqual(unit.summary, null, 'a unit price change is a financial fact too — re_units is in FINANCIAL_ENTITY_TYPES');
});

test('redactFinancialAuditRows leaves a non-financial entity type untouched even without financial.view', () => {
  const redacted = auditRouter.redactFinancialAuditRows(sampleAuditRows, false);
  const reservationStatus = redacted.find((r) => r.id === 'a4');
  assert.strictEqual(reservationStatus.summary, 'Reservation moved from reserved to confirmed');
  assert.deepStrictEqual(reservationStatus.metadata, { from: 'reserved', to: 'confirmed' });
});

test('redactFinancialAuditRows returns every row unchanged when the caller HAS financial.view', () => {
  const redacted = auditRouter.redactFinancialAuditRows(sampleAuditRows, true);
  assert.strictEqual(redacted, sampleAuditRows, 'must be the exact same array — no copying/filtering when the caller may see money');
});

test('FINANCIAL_ENTITY_TYPES names exactly the money-carrying entity types the fix describes', () => {
  for (const t of ['re_payments', 're_commissions', 're_installment_schedule', 're_units', 're_installment_plans']) {
    assert.ok(auditRouter.FINANCIAL_ENTITY_TYPES.has(t), `expected ${t} to be gated`);
  }
  assert.ok(!auditRouter.FINANCIAL_ENTITY_TYPES.has('re_reservations'), 'a status change alone is not financial');
  assert.ok(!auditRouter.FINANCIAL_ENTITY_TYPES.has('re_customers'));
});

// ── Reporting features (routes/reports.js) — leaderboard date-range, custom
// report field selection, and payment-heatmap day-of-month bucketing. Every
// one of these is pure by design specifically so it is assertable here, the
// same reasoning the rest of this file's "pure core, thin Express wrapper"
// pattern already follows.
section('Reporting features (routes/reports.js)');

test('periodRange: this_month starts on the 1st of the current month, open-ended', () => {
  assert.deepStrictEqual(reportsRouter.periodRange('this_month', '2026-08-16'), { from: '2026-08-01', to: null });
});

test('periodRange: last_3_months spans this month plus the two before it', () => {
  // Aug + Jul + Jun = 3 months, so "from" lands on 1 Jun, not 1 May.
  assert.deepStrictEqual(reportsRouter.periodRange('last_3_months', '2026-08-16'), { from: '2026-06-01', to: null });
});

test('periodRange: last_3_months crosses a year boundary correctly', () => {
  assert.deepStrictEqual(reportsRouter.periodRange('last_3_months', '2026-01-16'), { from: '2025-11-01', to: null });
});

test('periodRange: this_year starts 1 January of the current year', () => {
  assert.deepStrictEqual(reportsRouter.periodRange('this_year', '2026-08-16'), { from: '2026-01-01', to: null });
});

test('periodRange: all_time, and anything unrecognised, applies no filter at all', () => {
  assert.deepStrictEqual(reportsRouter.periodRange('all_time', '2026-08-16'), { from: null, to: null });
  assert.deepStrictEqual(reportsRouter.periodRange('nonsense', '2026-08-16'), { from: null, to: null });
});

test('buildCustomReportColumns: keeps only real field ids, in the order the caller asked for', () => {
  const columns = reportsRouter.buildCustomReportColumns('phone,buyer_name,not_a_real_field');
  assert.strictEqual(columns.length, 2);
  assert.strictEqual(columns[0][0], 'Phone', 'phone was listed first by the caller, so it comes first in the CSV');
  assert.strictEqual(columns[1][0], 'Buyer name');
});

test('buildCustomReportColumns: an empty or all-invalid fields param yields zero columns', () => {
  assert.strictEqual(reportsRouter.buildCustomReportColumns('').length, 0);
  assert.strictEqual(reportsRouter.buildCustomReportColumns('made_up,also_fake').length, 0);
});

test('CUSTOM_REPORT_FIELDS names exactly the seventeen fields the spec lists, no more, no fewer (Payment stress replaced Credit score; Outright status added with the outright-sales batch)', () => {
  const expected = [
    'buyer_name', 'email', 'phone', 'unit_number', 'project_name', 'total_contracted',
    'total_paid', 'balance', 'overdue_amount', 'payment_status', 'payment_stress', 'sales_rep_name',
    'reservation_date', 'last_payment_date', 'next_due_date', 'escalation_stage', 'referral_code',
  ];
  assert.deepStrictEqual(Object.keys(reportsRouter.CUSTOM_REPORT_FIELDS).sort(), expected.sort());
});

test('bucketPaymentsByDayOfMonth: sums amounts and counts onto the day-of-month a payment landed on, across different months', () => {
  const days = reportsRouter.bucketPaymentsByDayOfMonth([
    { amount: 100000, paid_at: '2026-01-15T10:00:00Z' },
    { amount: 50000, paid_at: '2026-03-15T10:00:00Z' }, // same day-of-month, different month — must add, not overwrite
    { amount: 20000, paid_at: '2026-02-01T10:00:00Z' },
  ]);
  assert.strictEqual(days.length, 31);
  assert.strictEqual(days[14].day, 15);
  assert.strictEqual(days[14].amount, 150000);
  assert.strictEqual(days[14].count, 2);
  assert.strictEqual(days[0].amount, 20000);
  assert.strictEqual(days[0].count, 1);
  assert.strictEqual(days[1].amount, 0, 'a day nothing was ever collected on stays at zero, not missing');
});

test('bucketPaymentsByDayOfMonth: a payment with no paid_at is silently skipped, not a NaN bucket', () => {
  const days = reportsRouter.bucketPaymentsByDayOfMonth([{ amount: 100000, paid_at: null }]);
  assert.ok(days.every((d) => d.amount === 0 && d.count === 0));
});

test('reports.leaderboard/customExport/heatmap and audit.export match the permission tiers the feature calls for', () => {
  // DIRECTORS — same tier as reports.collections/reports.rental beside them.
  for (const action of ['reports.leaderboard', 'reports.customExport', 'reports.heatmap']) {
    assert.ok(canAccess('owner', action));
    assert.ok(canAccess('sales_director', action));
    assert.strictEqual(canAccess('sales_rep', action), false);
    assert.strictEqual(canAccess('collections', action), false);
  }
  // audit.export is narrower than audit.read — owner only.
  assert.ok(canAccess('owner', 'audit.export'));
  assert.strictEqual(canAccess('sales_director', 'audit.export'), false);
});

// SECTION 7 — buyer blacklist. Owner only, same weight as waiving debt or
// deleting a record (permissions.js's own reasoning for customers.blacklist).
test('customers.blacklist is owner-only', () => {
  assert.ok(canAccess('owner', 'customers.blacklist'));
  assert.strictEqual(canAccess('sales_director', 'customers.blacklist'), false);
  assert.strictEqual(canAccess('sales_rep', 'customers.blacklist'), false);
});

// SECTION 4 — bulk portal-link send is narrower than the single-buyer send:
// owner + sales director only, where customers.portalAccess also reaches a
// sales rep and collections.
test('customers.bulkPortalLink is narrower than the single-buyer customers.portalAccess', () => {
  assert.ok(canAccess('owner', 'customers.bulkPortalLink'));
  assert.ok(canAccess('sales_director', 'customers.bulkPortalLink'));
  assert.strictEqual(canAccess('sales_rep', 'customers.bulkPortalLink'), false);
  assert.strictEqual(canAccess('collections', 'customers.bulkPortalLink'), false);
  // The single-buyer send DOES reach a sales rep and collections — the two
  // permissions are deliberately different widths, not the same rule twice.
  assert.ok(canAccess('sales_rep', 'customers.portalAccess'));
  assert.ok(canAccess('collections', 'customers.portalAccess'));
});

// SECTION 8 — bulk document generation. Owner + documentation officer only —
// narrower than documents.generate (PAPERWORK, which also includes
// sales_director) since no existing group constant is exactly that pair.
test('documents.bulkGenerate is owner + documentation only, narrower than documents.generate', () => {
  assert.ok(canAccess('owner', 'documents.bulkGenerate'));
  assert.ok(canAccess('documentation', 'documents.bulkGenerate'));
  assert.strictEqual(canAccess('sales_director', 'documents.bulkGenerate'), false);
  assert.strictEqual(canAccess('sales_rep', 'documents.bulkGenerate'), false);
  // documents.generate DOES reach sales_director.
  assert.ok(canAccess('sales_director', 'documents.generate'));
});

// SECTION 14 — customizable email content (notificationService.js).
section('Email template variable substitution (notificationService.js)');

test('substituteTemplateVariables: replaces every known {{var}} token', () => {
  const result = substituteTemplateVariables(
    'Hi {{buyer_name}}, you paid {{amount}} for {{unit}}.',
    { buyer_name: 'Mrs Adeyemi', amount: '₦500,000', unit: 'Unit 4B' }
  );
  assert.strictEqual(result, 'Hi Mrs Adeyemi, you paid ₦500,000 for Unit 4B.');
});

test('substituteTemplateVariables: an unknown {{token}} is left exactly as written, not blanked', () => {
  const result = substituteTemplateVariables('Hi {{buyer_name}}, {{not_a_real_var}}.', { buyer_name: 'Tunde' });
  assert.strictEqual(result, 'Hi Tunde, {{not_a_real_var}}.');
});

test('substituteTemplateVariables: escapes HTML-significant characters by default (body_html context)', () => {
  const result = substituteTemplateVariables('<p>{{buyer_name}}</p>', { buyer_name: "O'Brien & Co <script>" });
  assert.strictEqual(result, '<p>O&#x27;Brien &amp; Co &lt;script&gt;</p>');
});

test('substituteTemplateVariables: escape:false leaves the value raw (subject-line context)', () => {
  const result = substituteTemplateVariables('Receipt for {{buyer_name}}', { buyer_name: "O'Brien & Co" }, { escape: false });
  assert.strictEqual(result, "Receipt for O'Brien & Co");
});

test('EMAIL_TEMPLATE_TYPES names exactly the five types the spec lists', () => {
  assert.deepStrictEqual(EMAIL_TEMPLATE_TYPES.slice().sort(),
    ['document_ready', 'overdue_reminder', 'portal_link', 'receipt', 'welcome'].sort());
});

// ── Input validation — UUID shape + numeric clamps (audit.js, reports.js, ──
// customers.js, dashboard.js) — a negative/zero limit or a malformed id
// query param used to reach Postgres unshaped and surface as an opaque 500.
section('Input validation — UUID shape + numeric floor/ceiling clamps');

test('UUID_RE (audit.js — identical pattern in reports.js/dashboard.js) accepts a real uuid and rejects junk', () => {
  assert.ok(auditRouter.UUID_RE.test('9f8b7c6d-1234-4a5b-8c9d-0e1f2a3b4c5d'));
  assert.ok(auditRouter.UUID_RE.test('AA11BB22-CC33-4D44-8E55-FF66AA77BB88'), 'case-insensitive');
  assert.strictEqual(auditRouter.UUID_RE.test('not-a-uuid'), false);
  assert.strictEqual(auditRouter.UUID_RE.test('9f8b7c6d-1234-4a5b-8c9d'), false, 'too short');
  assert.strictEqual(auditRouter.UUID_RE.test("'; drop table re_payments; --"), false);
  assert.strictEqual(auditRouter.UUID_RE.test(''), false);
});

test('the floor+ceiling clamp formula used across these routes rejects negative/zero and still caps a huge value', () => {
  // Math.max(1, Math.min(Number(query.limit) || DEFAULT, CAP)) — the exact
  // shape every fixed route now uses. Exercised generically here since the
  // constant lives inline in four different route files, not as one shared
  // exported helper.
  const clamp = (raw, fallback, cap) => Math.max(1, Math.min(Number(raw) || fallback, cap));
  assert.strictEqual(clamp('-5', 100, 500), 1, 'a negative limit must not reach Postgres as -5');
  // Number('0') || fallback evaluates to fallback — 0 is falsy in JS, so an
  // explicit ?limit=0 is treated the same as an absent one (falls back to
  // the default) rather than clamped up to 1. That is the actual behaviour
  // of the `||`-based formula used in every fixed route; the floor exists to
  // catch a NEGATIVE value slipping past the `||`, not zero.
  assert.strictEqual(clamp('0', 100, 500), 100);
  assert.strictEqual(clamp('50', 100, 500), 50);
  assert.strictEqual(clamp('999999', 100, 500), 500, 'still capped at the ceiling');
  assert.strictEqual(clamp(undefined, 100, 500), 100, 'falls back to the default when absent');
});

// ── Webhook permanent-failure classification (routes/webhooks.js) ────────
// A live Paystack webhook retry storm can't be simulated offline, so this
// exercises the one piece of the fix that is pure: which Postgres error
// codes are treated as permanent (ack with 200, stop the retry storm, flag
// for manual review) versus transient (keep returning 500 so Paystack
// retries, since those genuinely might succeed later).
section('Webhook permanent-failure classification (routes/webhooks.js)');

test('PERMANENT_PG_ERROR_CODES contains exactly the three documented SQLSTATEs', () => {
  const codes = webhooksRouter.PERMANENT_PG_ERROR_CODES;
  assert.ok(codes.has('23514'), 'check_violation');
  assert.ok(codes.has('23502'), 'not_null_violation');
  assert.ok(codes.has('22P02'), 'invalid_text_representation');
  assert.strictEqual(codes.size, 3);
});

test('a genuinely transient error code is NOT classified as permanent — Paystack must keep retrying it', () => {
  const codes = webhooksRouter.PERMANENT_PG_ERROR_CODES;
  assert.strictEqual(codes.has('57014'), false, 'query_canceled — a timeout, might succeed on retry');
  assert.strictEqual(codes.has('08006'), false, 'connection_failure — transient');
  assert.strictEqual(codes.has(undefined), false, 'an error with no .code at all must fall through to the 500 path');
});

// ── Import overpayment rounding (routes/imports.js) ───────────────────────
// The excess-money fix attaches whatever is left over after the backfill
// loop to the LAST payment row as `amount += remaining` / `overpayment =
// remaining`, rounded to the kobo exactly like every other money
// calculation in this codebase (toKobo/toNaira in paystackService.js). The
// arithmetic is inline in the route rather than an exported helper, so this
// exercises the identical formula against the float-drift case that makes
// kobo rounding matter in the first place.
section('Import overpayment rounding matches the kobo-rounding convention used everywhere else');

test('an excess that does not round cleanly in floating point still lands on exactly two decimal places', () => {
  const applyOverpayment = (lastAmount, remaining) => ({
    amount: Math.round((lastAmount + remaining) * 100) / 100,
    overpayment: Math.round(remaining * 100) / 100,
  });
  // 3_333_333.34 + 0.1 + 0.2 style drift.
  const result = applyOverpayment(3_333_333.34, 1000.1 + 2000.2 - 3000.3 + 500.005);
  // remaining ≈ 500.005 after the float-noisy arithmetic above; the point of
  // the test is that BOTH fields end up rounded to the kobo, not that this
  // specific remainder is meaningful.
  assert.strictEqual(Number(result.amount.toFixed(2)), result.amount);
  assert.strictEqual(Number(result.overpayment.toFixed(2)), result.overpayment);
});

test('the last payment row absorbs the full excess when a buyer pays more than the whole plan', () => {
  const applyOverpayment = (lastAmount, remaining) => ({
    amount: Math.round((lastAmount + remaining) * 100) / 100,
    overpayment: Math.round(remaining * 100) / 100,
  });
  // Last installment was ₦500,000 due; buyer's backfilled total left
  // ₦75,000 over after every row was covered.
  const result = applyOverpayment(500_000, 75_000);
  assert.strictEqual(result.amount, 575_000, 'the row\'s amount carries the full transferred sum, due + excess');
  assert.strictEqual(result.overpayment, 75_000);
});

// SECTION 14 — the offline sync queue's data structure (offline-queue.js).
// The IndexedDB-backed storage and the service worker's own caching are not
// testable here (no browser, no ServiceWorkerGlobalScope in Node) — these
// are the PURE functions that decide queue-entry shape, sync order and the
// topbar indicator's state, exactly the seam this file's own header points to.
section('Offline sync queue (SECTION 14)');

test('buildEntry produces a well-shaped, pending queue entry', () => {
  const entry = buildEntry('new_buyer', '/customers', { full_name: 'Mrs Adeyemi' });
  assert.strictEqual(entry.type, 'new_buyer');
  assert.strictEqual(entry.path, '/customers');
  assert.deepStrictEqual(entry.payload, { full_name: 'Mrs Adeyemi' });
  assert.strictEqual(entry.status, 'pending');
  assert.strictEqual(entry.attempts, 0);
  assert.strictEqual(entry.last_error, null);
  assert.ok(entry.id, 'has a unique id');
  assert.ok(!Number.isNaN(Date.parse(entry.queued_at)), 'queued_at is a real timestamp');
});

test('buildEntry gives two entries built back-to-back different ids', () => {
  const a = buildEntry('log_activity', '/customers/1/activities', { notes: 'x' });
  const b = buildEntry('log_activity', '/customers/1/activities', { notes: 'y' });
  assert.notStrictEqual(a.id, b.id);
});

// AUDIT FIX (FE4) — a retry (submitOrQueue's own failed live attempt, or a
// later syncQueue replay) must reuse the SAME key every entry was built
// with, or the backend's duplicate check never actually catches anything;
// two DIFFERENT entries must never collide on one by chance.
test('buildEntry gives every entry its own idempotency key', () => {
  const a = buildEntry('new_buyer', '/customers', { full_name: 'A' });
  const b = buildEntry('new_buyer', '/customers', { full_name: 'B' });
  assert.ok(a.idempotencyKey, 'has an idempotency key');
  assert.notStrictEqual(a.idempotencyKey, b.idempotencyKey);
});

test('sortByQueuedAt orders oldest first — "sync all queued submissions in order"', () => {
  const first = { id: 'a', queued_at: '2026-01-01T09:00:00.000Z' };
  const second = { id: 'b', queued_at: '2026-01-01T09:05:00.000Z' };
  const third = { id: 'c', queued_at: '2026-01-01T09:10:00.000Z' };
  const sorted = sortByQueuedAt([third, first, second]);
  assert.deepStrictEqual(sorted.map((e) => e.id), ['a', 'b', 'c']);
});

test('sortByQueuedAt does not mutate the array it was given', () => {
  const original = [{ id: 'b', queued_at: '2026-01-01T09:05:00.000Z' }, { id: 'a', queued_at: '2026-01-01T09:00:00.000Z' }];
  const originalOrder = original.map((e) => e.id);
  sortByQueuedAt(original);
  assert.deepStrictEqual(original.map((e) => e.id), originalOrder);
});

test('summarize: an empty queue reads as synced', () => {
  const summary = summarize([]);
  assert.strictEqual(summary.isSynced, true);
  assert.strictEqual(summary.isSyncing, false);
  assert.strictEqual(summary.pendingCount, 0);
  assert.strictEqual(summary.failedCount, 0);
});

test('summarize: a mix of pending/syncing/failed counts each correctly, for the topbar indicator', () => {
  const summary = summarize([
    { status: 'pending' }, { status: 'pending' }, { status: 'syncing' }, { status: 'failed' },
  ]);
  assert.strictEqual(summary.total, 4);
  assert.strictEqual(summary.pendingCount, 2);
  assert.strictEqual(summary.syncingCount, 1);
  assert.strictEqual(summary.failedCount, 1);
  assert.strictEqual(summary.isSyncing, true, 'any item mid-sync means the badge reads "Syncing"');
  assert.strictEqual(summary.isSynced, false, 'a non-empty queue is never "Synced", even if every item already failed once');
});

// AI EVALUATION SYSTEM — the two pure grading helpers. seedEvalWorkspace/
// runEvaluation themselves hit a real database and OpenAI, so they are
// deliberately not exercised here — see aiEvaluationService.js's own header.
section('AI evaluation — missingRequiredKeys / findForbiddenClaims');

test('a present, non-empty key is not reported missing', () => {
  const context = { overdue: { buyer_count: 1 }, at_risk_buyers: [{ customer_ref: 'BUYER_1' }] };
  assert.deepStrictEqual(missingRequiredKeys(context, ['overdue', 'at_risk_buyers']), []);
});

test('an absent key, a null value, an empty array and an empty object are all reported missing', () => {
  const context = { present: [1], emptyArray: [], emptyObject: {}, nullValue: null };
  assert.deepStrictEqual(
    missingRequiredKeys(context, ['present', 'emptyArray', 'emptyObject', 'nullValue', 'neverExisted']),
    ['emptyArray', 'emptyObject', 'nullValue', 'neverExisted']
  );
});

test('an empty required_data_keys list reports nothing missing', () => {
  assert.deepStrictEqual(missingRequiredKeys({}, []), []);
});

test('findForbiddenClaims matches case-insensitively and returns every match', () => {
  const answer = 'Sorry, I DON\'T HAVE enough information and there is no data for this question.';
  assert.deepStrictEqual(
    findForbiddenClaims(answer, ["don't have", 'no data', 'unrelated phrase']),
    ["don't have", 'no data']
  );
});

test('findForbiddenClaims returns an empty list when the answer avoids every forbidden phrase', () => {
  const answer = 'Eval Gardens Phase 1 collected ₦2,000,000 this month, the most of any project.';
  assert.deepStrictEqual(findForbiddenClaims(answer, ["don't have", 'no data']), []);
});

// PROMPT 7 — Financial Reconciliation. runPaystackReconciliation/
// runBankTransferReconciliation themselves hit a real database and (for the
// Paystack path) a real external API, so only the pure matching/summarizing
// functions are exercised here — see reconciliationService.js's own header.
section('Reconciliation — matchByReference (Paystack)');

test('same reference, equal amounts — matched', () => {
  const items = matchByReference(
    [{ id: 'p1', amount: 500000, paystack_reference: 'REINST-a-1' }],
    [{ reference: 'REINST-a-1', amount: 500000 }]
  );
  assert.deepStrictEqual(items, [{
    payment_id: 'p1', provider_reference: 'REINST-a-1', archta_amount: 500000, provider_amount: 500000,
    status: 'matched', notes: null,
  }]);
});

test('same reference, different amounts — mismatched, not matched', () => {
  const items = matchByReference(
    [{ id: 'p1', amount: 500000, paystack_reference: 'REINST-a-1' }],
    [{ reference: 'REINST-a-1', amount: 480000 }]
  );
  assert.strictEqual(items[0].status, 'mismatched');
  assert.ok(items[0].notes.includes('500,000') && items[0].notes.includes('480,000'));
});

test('an Archta payment with no matching Paystack transaction is unmatched with a null provider_amount', () => {
  const items = matchByReference([{ id: 'p1', amount: 500000, paystack_reference: 'REINST-a-1' }], []);
  assert.deepStrictEqual(items, [{
    payment_id: 'p1', provider_reference: 'REINST-a-1', archta_amount: 500000, provider_amount: null,
    status: 'unmatched', notes: 'No matching Paystack transaction found for this reference in the given period.',
  }]);
});

test('a Paystack transaction with no matching Archta payment is unmatched with a null payment_id', () => {
  const items = matchByReference([], [{ reference: 'REINST-orphan-1', amount: 75000 }]);
  assert.deepStrictEqual(items, [{
    payment_id: null, provider_reference: 'REINST-orphan-1', archta_amount: null, provider_amount: 75000,
    status: 'unmatched', notes: 'Paystack has a successful transaction with this reference but Archta has no matching payment recorded.',
  }]);
});

test('a sub-kobo floating point difference still counts as matched, not mismatched', () => {
  const items = matchByReference(
    [{ id: 'p1', amount: 0.1 + 0.2, paystack_reference: 'REINST-a-1' }], // 0.30000000000000004 in IEEE754
    [{ reference: 'REINST-a-1', amount: 0.3 }]
  );
  assert.strictEqual(items[0].status, 'matched');
});

section('Reconciliation — matchByAmountAndDate (bank transfer)');

test('same amount, same day — matched', () => {
  const items = matchByAmountAndDate(
    [{ id: 'p1', amount: 300000, paid_at: '2026-02-10T09:00:00Z' }],
    [{ reference: 'BANK-1', amount: 300000, date: '2026-02-10' }]
  );
  assert.strictEqual(items[0].status, 'matched');
  assert.strictEqual(items[0].payment_id, 'p1');
});

test('same amount, exactly 2 days apart — still inside the window', () => {
  const items = matchByAmountAndDate(
    [{ id: 'p1', amount: 300000, paid_at: '2026-02-08T00:00:00Z' }],
    [{ reference: 'BANK-1', amount: 300000, date: '2026-02-10' }]
  );
  assert.strictEqual(items[0].status, 'matched');
});

test('same amount, more than 2 days apart — unmatched, not force-matched', () => {
  const items = matchByAmountAndDate(
    [{ id: 'p1', amount: 300000, paid_at: '2026-02-01T00:00:00Z' }],
    [{ reference: 'BANK-1', amount: 300000, date: '2026-02-10' }]
  );
  assert.strictEqual(items[0].status, 'unmatched');
  assert.strictEqual(items[0].payment_id, null);
});

test('two candidates within the window — the closer date wins, and each payment is claimed at most once', () => {
  const items = matchByAmountAndDate(
    [
      { id: 'far', amount: 300000, paid_at: '2026-02-08T00:00:00Z' },
      { id: 'near', amount: 300000, paid_at: '2026-02-09T12:00:00Z' },
    ],
    [{ reference: 'BANK-1', amount: 300000, date: '2026-02-10' }]
  );
  assert.strictEqual(items.length, 2); // 1 matched ('near') + 1 leftover-Archta unmatched ('far')
  const matched = items.find((i) => i.status === 'matched');
  assert.strictEqual(matched.payment_id, 'near');
  const leftover = items.find((i) => i.status === 'unmatched');
  assert.strictEqual(leftover.payment_id, 'far');
});

test('an Archta bank-transfer payment nothing in the statement matches is its own unmatched item', () => {
  const items = matchByAmountAndDate(
    [{ id: 'p1', amount: 300000, paid_at: '2026-02-10T00:00:00Z' }],
    []
  );
  assert.deepStrictEqual(items, [{
    payment_id: 'p1', provider_reference: null, archta_amount: 300000, provider_amount: null,
    status: 'unmatched', notes: 'No matching row found in the uploaded bank statement.',
  }]);
});

section('Reconciliation — summarize');

test('unmatched_count folds in BOTH mismatched and unmatched — only a clean match counts toward matched_count', () => {
  const summary = summarizeReconciliation([
    { status: 'matched' }, { status: 'matched' }, { status: 'mismatched' }, { status: 'unmatched' },
  ]);
  assert.deepStrictEqual(summary, { matchedCount: 2, unmatchedCount: 2, status: 'discrepancies' });
});

test('every item matched — status is clean', () => {
  const summary = summarizeReconciliation([{ status: 'matched' }, { status: 'matched' }]);
  assert.deepStrictEqual(summary, { matchedCount: 2, unmatchedCount: 0, status: 'clean' });
});

test('no items at all — clean, not a division-by-zero artifact', () => {
  assert.deepStrictEqual(summarizeReconciliation([]), { matchedCount: 0, unmatchedCount: 0, status: 'clean' });
});

// ── Predictive revenue intelligence (forecastService, migrations/098) ──────
// The model is pure — flat rows in, a per-reservation ledger out — so almost
// everything here runs with no database. The loader, the snapshot writer and
// the accuracy read go through the in-memory store above; the routes go
// through a real Express app with the service stubbed, because what they own
// is the gating and the scoping, not the arithmetic.
async function runRevenueForecastTests() {
  section('Predictive revenue intelligence — model, exclusions, sufficiency, snapshots, accuracy, role gating');
  const fc = require('../services/forecastService');
  const express = require('express');
  const { SOFT_DELETABLE, supabaseRaw } = require('../middleware/orgContext');
  const { CHILDREN } = require('../services/softDelete');
  const NOW = new Date('2026-12-09T10:00:00Z'); // 11:00 Lagos — before the 18:00 cutoff
  const AMOUNT = 100000;

  // Month `offset` from December 2026, due on the 5th.
  const dueFor = (offset) => {
    const idx = 2026 * 12 + 11 + offset;
    return `${Math.floor(idx / 12)}-${String((idx % 12) + 1).padStart(2, '0')}-05`;
  };

  // `buyers` monthly-plan buyers: `historyMonths` completed installments paid on
  // time, this month's paid on the 4th (or overdue for `overdueBuyers`), then
  // six pending ones. Two projects, two reps.
  function makeBook({ buyers = 12, historyMonths = 4, overdueBuyers = [], waived = [] } = {}) {
    const reservations = [];
    const payments = [];
    for (let b = 0; b < buyers; b += 1) {
      const schedule = [];
      for (let o = -historyMonths; o <= 6; o += 1) {
        const id = `s-${b}-${o}`;
        const due = dueFor(o);
        let status = 'pending';
        let paid_at = null;
        if (o < 0) { status = 'paid'; paid_at = `${due}T09:00:00Z`; }
        else if (o === 0) { status = overdueBuyers.includes(b) ? 'overdue' : 'paid'; if (status === 'paid') paid_at = '2026-12-04T09:00:00Z'; }
        if (waived.some(([wb, wo]) => wb === b && wo === o)) status = 'waived';
        if (status === 'paid') payments.push({ id: `p-${id}`, schedule_id: id, amount: AMOUNT, paid_at, reallocated_from_payment_id: null });
        schedule.push({ id, due_date: due, amount_due: AMOUNT, status, paid_at });
      }
      reservations.push({
        id: `r-${b}`, status: 'confirmed', customer_id: `c-${b}`, sales_rep_id: b % 2 ? 'rep-2' : 'rep-1',
        project_id: b < buyers / 2 ? 'pA' : 'pB', default_risk_score: null, escalation_stage: 'none',
        plans: [{ id: `pl-${b}`, status: 'active', schedule }],
      });
    }
    return {
      reservations, payments, outcomes: [],
      customers: Array.from({ length: buyers }, (_, i) => ({ id: `c-${i}`, full_name: `Buyer ${i}`, credit_score: 100, promise_reliability_score: null })),
      projects: [{ id: 'pA', name: 'Alpha' }, { id: 'pB', name: 'Beta' }],
      reps: [{ id: 'rep-1', name: 'Rep One' }, { id: 'rep-2', name: 'Rep Two' }],
    };
  }
  const build = (book) => fc.buildRevenueModel(book, { now: NOW });
  const view = (book, opts = {}) => fc.assembleRevenueForecast(build(book), { horizon: 6, ...opts });
  const month = (result, label) => result.months.find((m) => m.label === label);
  const cents = (n) => Math.round(n * 100);

  // ── The three figures ───────────────────────────────────────────────────
  test('scheduled, expected and actual are three separate figures; overdue is its own stock', () => {
    const r = view(makeBook({ overdueBuyers: [0, 1] }));
    const dec = month(r, 'Dec 2026');
    assert.strictEqual(dec.scheduled, 12 * AMOUNT, 'contracted: every installment due in December, paid or not');
    assert.strictEqual(dec.actual, 10 * AMOUNT, 'actual: only the ten that really paid');
    assert.strictEqual(dec.actual_is_partial, true);
    assert.strictEqual(r.overdue.total, 2 * AMOUNT, 'overdue exposure is reported on its own');
    assert.ok(dec.expected.base > dec.actual, 'expected includes the weighted recovery of the two overdue');
    assert.strictEqual(cents(dec.expected.base), cents(dec.actual + dec.expected_parts.recovery),
      'this month: collected to date + weighted remainder, nothing else');
    const jan = month(r, 'Jan 2027');
    assert.strictEqual(jan.actual, null, 'a month that has not happened has no actual');
    assert.strictEqual(jan.scheduled, 12 * AMOUNT);
    assert.ok(jan.expected_parts.on_schedule > 0 && jan.expected_parts.on_schedule < jan.scheduled,
      'expected is a probability-weighted estimate of the contract, never the contract itself');
  });

  test('completed months carry scheduled and actual but no expected (that comes from the snapshot, not the present)', () => {
    const r = view(makeBook());
    const nov = month(r, 'Nov 2026');
    assert.strictEqual(nov.status, 'completed');
    assert.strictEqual(nov.expected, null);
    assert.strictEqual(nov.actual, 12 * AMOUNT);
  });

  test('every view is a sum over one ledger: project, rep and buyer totals equal the workspace total to the kobo', () => {
    const r = view(makeBook({ overdueBuyers: [0, 3, 7] }));
    const total = cents(r.totals.expected.base);
    assert.strictEqual(r.breakdown.projects.reduce((n, p) => n + cents(p.expected.base), 0), total);
    assert.strictEqual(r.breakdown.reps.reduce((n, p) => n + cents(p.expected.base), 0), total);
    assert.strictEqual(r.breakdown.buyers.reduce((n, p) => n + cents(p.expected.base), 0), total);
    assert.strictEqual(r.breakdown.projects.reduce((n, p) => n + cents(p.overdue_exposure), 0), cents(r.overdue.total));
  });

  test('scenarios are ordered worst <= base <= best for every month and every project', () => {
    const r = view(makeBook({ overdueBuyers: [0, 1, 2] }));
    for (const m of r.months.filter((x) => x.expected)) {
      assert.ok(m.expected.worst <= m.expected.base && m.expected.base <= m.expected.best, `${m.label}: ${JSON.stringify(m.expected)}`);
    }
    for (const p of r.breakdown.projects) assert.ok(p.expected.worst <= p.expected.base && p.expected.base <= p.expected.best);
  });

  // ── Exclusions ──────────────────────────────────────────────────────────
  test('exclusion: a waived installment is neither scheduled, expected nor overdue', () => {
    const base = view(makeBook({ overdueBuyers: [0] }));
    const waivedFuture = view(makeBook({ overdueBuyers: [0], waived: [[1, 1]] }));
    assert.strictEqual(month(base, 'Jan 2027').scheduled - month(waivedFuture, 'Jan 2027').scheduled, AMOUNT);
    assert.ok(month(waivedFuture, 'Jan 2027').expected.base < month(base, 'Jan 2027').expected.base);
    const waivedOverdue = view(makeBook({ overdueBuyers: [0], waived: [[0, 0]] }));
    assert.strictEqual(base.overdue.total, AMOUNT);
    assert.strictEqual(waivedOverdue.overdue.total, 0, 'a waived overdue installment is not owed any more');
    assert.strictEqual(waivedOverdue.overdue.projected_recovery, 0);
  });

  test('exclusion: only the ACTIVE plan counts — a superseded plan adds no scheduled, expected or overdue money', () => {
    const baseline = view(makeBook({ overdueBuyers: [0] }));
    const book = makeBook({ overdueBuyers: [0] });
    // What a restructure leaves behind: a not-yet-due row on the old schedule
    // and a waived one. Neither is a receivable any more.
    book.reservations[0].plans.push({
      id: 'old-plan', status: 'superseded',
      schedule: [
        { id: 'old-1', due_date: '2027-02-05', amount_due: 500000, status: 'pending', paid_at: null },
        { id: 'old-2', due_date: '2026-11-05', amount_due: 500000, status: 'waived', paid_at: null },
      ],
    });
    const withOld = view(book);
    assert.deepStrictEqual(withOld.totals, baseline.totals);
    assert.strictEqual(withOld.overdue.total, baseline.overdue.total);
    assert.strictEqual(month(withOld, 'Feb 2027').scheduled, month(baseline, 'Feb 2027').scheduled);
  });

  test('exclusion: a cancelled reservation forecasts nothing, and does not count as a buyer', () => {
    const baseline = view(makeBook());
    const book = makeBook();
    book.reservations.push({
      id: 'r-x', status: 'cancelled', customer_id: 'c-x', sales_rep_id: 'rep-1', project_id: 'pA',
      default_risk_score: null, escalation_stage: 'none',
      plans: [{ id: 'pl-x', status: 'active', schedule: [{ id: 's-x', due_date: '2027-01-05', amount_due: 900000, status: 'pending', paid_at: null }] }],
    });
    const r = view(book);
    assert.strictEqual(month(r, 'Jan 2027').scheduled, month(baseline, 'Jan 2027').scheduled);
    assert.strictEqual(r.data_points.buyers_total, baseline.data_points.buyers_total);
  });

  test('exclusion: a reallocated payment is credit moved, not new cash — it reduces what is owed but is not "actual" again', () => {
    const baseline = view(makeBook());
    const book = makeBook();
    book.payments.push({ id: 'moved', schedule_id: 's-0-1', amount: 60000, paid_at: '2026-12-02T09:00:00Z', reallocated_from_payment_id: 'orig' });
    const r = view(book);
    assert.strictEqual(month(r, 'Dec 2026').actual, month(baseline, 'Dec 2026').actual, 'cash is counted once');
    assert.ok(month(r, 'Jan 2027').expected.base < month(baseline, 'Jan 2027').expected.base, 'but the installment it was applied to is now 60k lighter');
    assert.strictEqual(month(r, 'Jan 2027').scheduled, month(baseline, 'Jan 2027').scheduled, 'the contract itself did not change');
  });

  test('a part-paid installment is netted: the cash is actual, only the balance is expected, and the contract is unchanged', () => {
    const baseline = view(makeBook());
    const book = makeBook();
    book.payments.push({ id: 'part', schedule_id: 's-0-1', amount: 40000, paid_at: '2026-12-03T09:00:00Z', reallocated_from_payment_id: null });
    const r = view(book);
    assert.strictEqual(month(r, 'Dec 2026').actual, month(baseline, 'Dec 2026').actual + 40000);
    assert.strictEqual(month(r, 'Jan 2027').scheduled, month(baseline, 'Jan 2027').scheduled);
    assert.ok(month(r, 'Jan 2027').expected.base < month(baseline, 'Jan 2027').expected.base);

    const overdueBook = makeBook({ overdueBuyers: [0] });
    overdueBook.payments.push({ id: 'part2', schedule_id: 's-0-0', amount: 30000, paid_at: '2026-12-06T09:00:00Z', reallocated_from_payment_id: null });
    assert.strictEqual(view(overdueBook).overdue.total, AMOUNT - 30000, 'overdue exposure is net of what has been paid against it');
  });

  await testAsync('exclusion: a voided payment never reaches the model — the loader drops it at the query, so its installment is still owed in full', async () => {
    const tables = {
      re_projects: [{ id: 'pA', name: 'Alpha', organization_id: 'org-v' }],
      re_sales_reps: [],
      re_customers: [{ id: 'c-1', organization_id: 'org-v', full_name: 'Buyer', credit_score: 100, promise_reliability_score: null }],
      re_reservations: [{
        id: 'r-1', organization_id: 'org-v', status: 'confirmed', customer_id: 'c-1', sales_rep_id: null, default_risk_score: null,
        escalation_stage: 'none', re_units: { project_id: 'pA' },
        re_installment_plans: [{ id: 'pl-1', status: 'active', deleted_at: null, re_installment_schedule: [
          { id: 's-1', due_date: '2027-01-05', amount_due: 100000, status: 'pending', paid_at: null, deleted_at: null },
          { id: 's-gone', due_date: '2027-02-05', amount_due: 700000, status: 'pending', paid_at: null, deleted_at: '2026-12-01T00:00:00Z' },
        ] }],
      }],
      re_payments: [
        { id: 'live', organization_id: 'org-v', schedule_id: 's-1', amount: 25000, paid_at: '2026-12-02T09:00:00Z', voided_at: null, reallocated_from_payment_id: null },
        { id: 'voided', organization_id: 'org-v', schedule_id: 's-1', amount: 75000, paid_at: '2026-12-03T09:00:00Z', voided_at: '2026-12-04T00:00:00Z', reallocated_from_payment_id: null },
        { id: 'other-org', organization_id: 'org-z', schedule_id: 's-1', amount: 999, paid_at: '2026-12-03T09:00:00Z', voided_at: null, reallocated_from_payment_id: null },
      ],
      re_action_outcomes: [],
    };
    const input = await withFakeStore(tables, () => fc.loadRevenueInputs('org-v', { now: NOW }));
    assert.deepStrictEqual(input.payments.map((p) => p.id), ['live'], 'voided and other-org rows are not loaded');
    assert.strictEqual(input.reservations[0].plans[0].schedule.length, 1, 'an installment stamped deleted_at is dropped even though embedded rows are unfiltered');
    const r = fc.assembleRevenueForecast(fc.buildRevenueModel(input, { now: NOW }), { horizon: 3 });
    assert.strictEqual(month(r, 'Dec 2026').actual, 25000, 'the voided 75k is not cash collected');
    assert.strictEqual(month(r, 'Jan 2027').scheduled, 100000);
  });

  // ── Probability pieces ──────────────────────────────────────────────────
  test('on-time probability: thin history is pulled toward the workspace rate; weak stored signals cap it; scenarios stay ordered', () => {
    const prior = 0.9;
    const none = fc.onTimeProbability({ totalDue: 0, defaultEvents: 0 }, prior);
    assert.ok(Math.abs(none.base - prior) < 1e-9, 'no history reads as the workspace rate, not 100%');
    const three = fc.onTimeProbability({ totalDue: 3, defaultEvents: 0 }, prior);
    assert.ok(three.base < 1 && three.base > prior, 'three clean payments raise it but do not make it certain');
    const long = fc.onTimeProbability({ totalDue: 30, defaultEvents: 0 }, prior);
    assert.ok(long.base > three.base, 'more evidence, more weight on the buyer');

    const risky = fc.onTimeProbability({ totalDue: 30, defaultEvents: 0 }, prior, { creditScore: 20 });
    assert.ok(risky.base <= fc.REVENUE_MODEL.SIGNAL_CAPS.credit_tier.at_risk, 'a stored At-risk credit tier caps a clean history');
    const unreliable = fc.onTimeProbability({ totalDue: 30, defaultEvents: 0 }, prior, { promiseReliability: 30 });
    assert.ok(unreliable.base <= fc.REVENUE_MODEL.SIGNAL_CAPS.promise_reliability.cap);

    for (const h of [{ totalDue: 0, defaultEvents: 0 }, { totalDue: 8, defaultEvents: 3 }, { totalDue: 30, defaultEvents: 0 }]) {
      const p = fc.onTimeProbability(h, prior, { bestWindowRate: 1 });
      assert.ok(p.worst <= p.base && p.base <= p.best, JSON.stringify(h));
      assert.ok(p.worst >= 0 && p.best <= 1);
    }
    const leaky = fc.onTimeProbability({ totalDue: 30, defaultEvents: 0 }, 0.7);
    assert.ok(leaky.worst <= 0.7 + 1e-9, 'worst case: a spotless buyer in a leaky workspace still carries the workspace miss rate');
  });

  test('recovery decays with age, is capped at 60%, and only a proven history lifts the cap', () => {
    const h = (age, o) => fc.recoveryHazard(age, o);
    assert.strictEqual(h(10), 0.6);
    assert.ok(h(10) > h(45) && h(45) > h(75) && h(75) > h(120) && h(120) > h(400), 'older money is harder to get');
    assert.strictEqual(h(10, { adj: 1.3 }), 0.6, 'even a buyer who always pays after a nudge cannot push past the cap');
    assert.ok(Math.abs(h(10, { adj: 1.3, cap: 0.9 }) - 0.78) < 1e-9, 'unless the workspace history has earned a higher cap');
    assert.ok(h(10, { mult: fc.REVENUE_MODEL.RECOVERY_MULT.worst }) < h(10) / 2, 'worst case: minimal recovery');
  });

  test('the recovery cap rises above 60% only with 20+ samples of this workspace recovering late money', () => {
    const lateBook = (late, stillOverdue) => {
      const book = makeBook({ buyers: 12, historyMonths: 4 });
      let n = 0;
      for (const r of book.reservations) for (const row of r.plans[0].schedule) {
        if (row.status === 'paid' && n < late) { row.paid_at = `${row.due_date.slice(0, 8)}20T09:00:00Z`; n += 1; }
      }
      book.reservations.slice(0, stillOverdue).forEach((r) => { const row = r.plans[0].schedule.find((x) => x.id.endsWith('-0')); row.status = 'overdue'; row.paid_at = null; });
      return book;
    };
    assert.strictEqual(build(lateBook(2, 1)).workspace.recovery_cap, 0.6, 'a handful of samples proves nothing');
    const proven = build(lateBook(40, 1)).workspace;
    assert.ok(proven.recovery_cap > 0.6 && proven.recovery_cap <= 0.9, `cap ${proven.recovery_cap} with history ${JSON.stringify(proven.recovery_history)}`);
  });

  test('the 60% cap is on the CUMULATIVE share: however long the window, no overdue balance counts as more than 60% recovered', () => {
    const book = makeBook({ overdueBuyers: [0, 1, 2] }); // fresh debts: the fastest-recovering case there is
    for (const horizon of [3, 6, 12]) {
      const r = fc.assembleRevenueForecast(build(book), { horizon, includeBuyers: true });
      for (const row of r.overdue.rows) {
        assert.ok(row.recovery_percent <= 60, `${horizon}mo: ${row.recovery_percent}%`);
      }
      assert.ok(r.overdue.projected_recovery <= r.overdue.total * 0.6 + 0.01, `${horizon}mo: ${r.overdue.projected_recovery} of ${r.overdue.total}`);
      for (const s of ['base', 'best', 'worst']) {
        assert.ok(r.totals.projected_recovery[s] <= r.overdue.total * 0.6 + 0.01, `${horizon}mo ${s}`);
      }
    }
    const twelve = fc.assembleRevenueForecast(build(book), { horizon: 12, includeBuyers: true });
    assert.ok(twelve.overdue.rows.every((x) => x.recovery_percent > 40), 'and the cap is reached, not merely respected — the estimate is not zero');
  });

  test('the cap lifts, to at most 90%, only when this workspace has proven it recovers late money', () => {
    const lateBook = (late) => {
      const book = makeBook({ buyers: 12, historyMonths: 4 });
      let n = 0;
      for (const r of book.reservations) for (const row of r.plans[0].schedule) {
        if (row.status === 'paid' && n < late) { row.paid_at = `${row.due_date.slice(0, 8)}20T09:00:00Z`; n += 1; }
      }
      const first = book.reservations[0].plans[0].schedule.find((x) => x.id.endsWith('-0'));
      first.status = 'overdue'; first.paid_at = null;
      book.payments = book.payments.filter((p) => p.schedule_id !== first.id);
      return book;
    };
    const pct = (book) => fc.assembleRevenueForecast(build(book), { horizon: 12, includeBuyers: true }).overdue.rows[0].recovery_percent;
    assert.ok(pct(lateBook(2)) <= 60);
    const proven = pct(lateBook(40));
    assert.ok(proven > 60 && proven <= 90, `${proven}%`);
  });

  test('action outcomes tilt recovery: a recent "paid within 7d" raises it, "no_response" lowers it, both bounded', () => {
    assert.ok(fc.outcomeAdjustment(['paid_within_7d']) > 1);
    assert.ok(fc.outcomeAdjustment(['paid_within_24h', 'paid_within_7d']) > fc.outcomeAdjustment(['paid_within_7d']));
    assert.ok(fc.outcomeAdjustment(['no_response']) < 1);
    assert.strictEqual(fc.outcomeAdjustment([]), 1);
    assert.strictEqual(fc.outcomeAdjustment(Array(10).fill('no_response')), fc.outcomeAdjustment(['no_response', 'no_response']), 'two data points are as far as it goes');
    assert.ok(fc.outcomeAdjustment(Array(10).fill('paid_within_7d')) <= 1.3);

    // A debt 126 days old (due 5 Aug): far enough down the decay curve that the
    // 60% ceiling is not what limits it, so the tilt is visible.
    const recoveryOf = (outcomes) => {
      const book = makeBook({ overdueBuyers: [1, 2] });
      const row = book.reservations[0].plans[0].schedule.find((s) => s.due_date === dueFor(-4));
      row.status = 'overdue'; row.paid_at = null;
      book.payments = book.payments.filter((p) => p.schedule_id !== row.id);
      book.outcomes = outcomes;
      return fc.assembleRevenueForecast(build(book), { horizon: 6, includeBuyers: true }).overdue.rows.find((x) => x.customer_id === 'c-0').projected_recovery;
    };
    const recent = '2026-12-01T09:00:00Z';
    const neutral = recoveryOf([]);
    assert.ok(neutral > 0);
    assert.ok(recoveryOf([{ customer_id: 'c-0', outcome_type: 'no_response', outcome_recorded_at: recent }]) < neutral);
    assert.ok(recoveryOf([{ customer_id: 'c-0', outcome_type: 'paid_within_7d', outcome_recorded_at: recent }]) > neutral);
    // Older than the 90-day window: ignored.
    assert.strictEqual(recoveryOf([{ customer_id: 'c-0', outcome_type: 'no_response', outcome_recorded_at: '2026-06-01T09:00:00Z' }]), neutral);
  });

  test('a default_risk_score at the stored HIGH threshold lowers that deal\'s expected cash', () => {
    const baseline = view(makeBook());
    const risky = makeBook();
    risky.reservations.forEach((r) => { r.default_risk_score = 85; });
    assert.ok(view(risky).totals.expected.base < baseline.totals.expected.base);
  });

  // ── Data sufficiency ────────────────────────────────────────────────────
  test('sufficiency: 10 buyers with 3+ completed months → predictive; counts of buyers and payments are returned', () => {
    const r = view(makeBook({ buyers: 10, historyMonths: 3 }));
    assert.strictEqual(r.data_sufficient, true);
    assert.strictEqual(r.mode, 'predictive');
    assert.strictEqual(r.label, null);
    assert.strictEqual(r.data_points.buyers_used, 10);
    assert.strictEqual(r.data_points.buyers_total, 10);
    assert.strictEqual(r.data_points.payments_used, 10 * (3 + 1), 'every real payment from those buyers: 3 completed + this month\'s');
    assert.strictEqual(r.data_points.installments_observed, 10 * (3 + 1), 'resolved installments those buyers have behind them');
    assert.strictEqual(r.scenarios_available, true);
    assert.notStrictEqual(r.reliability.coverage_percent, null);
  });

  test('sufficiency: 9 buyers is not enough, however long their history', () => {
    const r = view(makeBook({ buyers: 9, historyMonths: 8 }));
    assert.strictEqual(r.data_sufficient, false);
    assert.strictEqual(r.mode, 'schedule_only');
  });

  test('sufficiency: 10 buyers with only 2 completed months is not enough', () => {
    const r = view(makeBook({ buyers: 10, historyMonths: 2 }));
    assert.strictEqual(r.data_sufficient, false);
  });

  test('fallback: schedule-only mode is labelled, shows no confidence figure, and projects the contract and nothing more', () => {
    const r = view(makeBook({ buyers: 6, historyMonths: 6, overdueBuyers: [0, 1] }));
    assert.strictEqual(r.data_sufficient, false);
    assert.strictEqual(r.label, 'Based on contractual schedule only');
    assert.strictEqual(r.reliability.coverage_percent, null, 'no confidence percentage');
    assert.strictEqual(r.reliability.level, 'insufficient');
    assert.strictEqual(r.scenarios_available, false);
    assert.deepStrictEqual([r.data_points.buyers_used, r.data_points.payments_used, r.data_points.installments_observed], [0, 0, 0]);
    for (const m of r.months.filter((x) => x.status === 'future')) {
      assert.strictEqual(m.expected.base, m.scheduled, `${m.label}: expected is the schedule`);
      assert.strictEqual(m.expected.best, m.expected.base);
      assert.strictEqual(m.expected.worst, m.expected.base);
    }
    assert.strictEqual(r.overdue.total, 2 * AMOUNT, 'overdue money is still reported …');
    assert.strictEqual(r.overdue.projected_recovery, 0, '… but not guessed at');
    for (const row of r.overdue.rows) assert.strictEqual(row.recovery_percent, null, 'no estimate is not a 0% estimate');
    assert.strictEqual(month(r, 'Dec 2026').expected.base, month(r, 'Dec 2026').actual, 'this month: what was collected, since nothing remains scheduled');
    for (const b of r.breakdown.buyers) assert.strictEqual(b.on_time_probability_percent, null);
  });

  test('the summary card says the same thing and carries the same label; it is hidden when there are no reservations', () => {
    const sufficient = fc.assembleRevenueSummary(build(makeBook({ overdueBuyers: [0] })), {});
    assert.strictEqual(sufficient.has_reservations, true);
    assert.strictEqual(sufficient.period_label, 'Dec 2026');
    assert.strictEqual(sufficient.collected_so_far, 11 * AMOUNT);
    assert.strictEqual(cents(sufficient.expected), cents(sufficient.collected_so_far + sufficient.remaining));
    assert.ok(sufficient.remaining >= 0);
    const thin = fc.assembleRevenueSummary(build(makeBook({ buyers: 3 })), {});
    assert.strictEqual(thin.label, 'Based on contractual schedule only');
    const empty = fc.assembleRevenueSummary(build({ reservations: [], payments: [], customers: [], projects: [], reps: [] }), {});
    assert.strictEqual(empty.has_reservations, false);
    assert.strictEqual(empty.expected, 0);
  });

  test('the summary honours the dashboard project filter, and a rep\'s own scope on top of it', () => {
    const model = build(makeBook({ overdueBuyers: [0] }));
    const all = fc.assembleRevenueSummary(model, {});
    const inA = fc.assembleRevenueSummary(model, { projectId: 'pA' });
    const inB = fc.assembleRevenueSummary(model, { projectId: 'pB' });
    assert.strictEqual(cents(inA.expected) + cents(inB.expected), cents(all.expected), 'the projects add up to the workspace');
    assert.strictEqual(cents(inA.collected_so_far) + cents(inB.collected_so_far), cents(all.collected_so_far));
    const mineInA = fc.assembleRevenueSummary(model, { projectId: 'pA', repIds: ['rep-2'] });
    assert.ok(mineInA.expected < inA.expected && mineInA.expected > 0);
    assert.strictEqual(fc.assembleRevenueSummary(model, { projectId: 'nowhere' }).has_reservations, false);
  });

  // ── Snapshots ───────────────────────────────────────────────────────────
  test('snapshot rows: one per project per month for the current month and the next two, in naira, with reproducible assumptions', () => {
    const model = build(makeBook({ overdueBuyers: [0] }));
    const rows = fc.buildSnapshotRows(model, 'org-1', { generatedAt: NOW });
    assert.strictEqual(rows.length, 2 * fc.REVENUE_MODEL.SNAPSHOT_PERIODS);
    assert.deepStrictEqual([...new Set(rows.map((r) => r.period_start))], ['2026-12-01', '2027-01-01', '2027-02-01']);
    for (const r of rows) {
      assert.strictEqual(r.organization_id, 'org-1');
      assert.strictEqual(r.generated_on, '2026-12-09');
      assert.strictEqual(r.methodology_version, 'rules-v1');
      assert.strictEqual(r.data_sufficient, true);
      assert.strictEqual(r.data_points_used, 12);
      for (const k of ['scheduled_amount', 'expected_amount', 'best_amount', 'worst_amount', 'overdue_exposure', 'projected_recovery']) {
        assert.strictEqual(typeof r[k], 'number', k);
        assert.strictEqual(cents(r[k]) / 100, r[k], `${k} is whole kobo`);
      }
      assert.ok(r.worst_amount <= r.expected_amount && r.expected_amount <= r.best_amount);
      assert.ok(r.assumptions.constants && r.assumptions.pooled_on_time_rate > 0, 'enough to reproduce the calculation');
    }
    const dec = rows.filter((r) => r.period_start === '2026-12-01');
    const wholeBook = view(makeBook({ overdueBuyers: [0] }));
    assert.strictEqual(dec.reduce((n, r) => n + cents(r.expected_amount), 0), cents(month(wholeBook, 'Dec 2026').expected.base),
      'the workspace month is exactly the sum of its project rows');
  });

  test('snapshot rows: an empty project leaves nothing to remember, and an insufficient workspace is stamped data_sufficient=false', () => {
    const book = makeBook({ buyers: 4 });
    book.projects.push({ id: 'pEmpty', name: 'Nothing here' });
    const rows = fc.buildSnapshotRows(build(book), 'org-1', { generatedAt: NOW });
    assert.ok(rows.every((r) => r.project_id !== 'pEmpty'));
    assert.ok(rows.length > 0 && rows.every((r) => r.data_sufficient === false && r.data_points_used === 0));
  });

  await testAsync('snapshot uniqueness: the first view of the day takes one, every later view that day takes none', async () => {
    const tables = {};
    const uniques = { re_forecast_snapshots: [['organization_id', 'project_id', 'period_start', 'generated_on']] };
    const model = build(makeBook());
    const first = await withFakeStore(tables, () => fc.takeSnapshotsIfDue('org-1', model), uniques);
    assert.strictEqual(first.taken, true);
    const count = tables.re_forecast_snapshots.length;
    assert.strictEqual(count, 6);
    const second = await withFakeStore(tables, () => fc.takeSnapshotsIfDue('org-1', model), uniques);
    assert.deepStrictEqual(second, { taken: false, reason: 'already_taken_today' });
    assert.strictEqual(tables.re_forecast_snapshots.length, count, 'no duplicate rows');
    const otherOrg = await withFakeStore(tables, () => fc.takeSnapshotsIfDue('org-2', model), uniques);
    assert.strictEqual(otherOrg.taken, true, 'another workspace is unaffected');
  });

  await testAsync('snapshot uniqueness: two requests racing past the existence check — the loser is refused by the index and treated as "already taken"', async () => {
    const original = supabaseRaw.from;
    supabaseRaw.from = () => ({
      select: () => ({ is: () => ({ eq: () => ({ eq: () => ({ limit: async () => ({ data: [], error: null }) }) }) }) }),
      insert: async () => ({ error: { code: '23505', message: 'duplicate key value violates unique constraint "uniq_re_forecast_snapshot_day"' } }),
    });
    try {
      const result = await fc.takeSnapshotsIfDue('org-1', build(makeBook()));
      assert.deepStrictEqual(result, { taken: false, reason: 'already_taken_today' });
    } finally { supabaseRaw.from = original; }
  });

  await testAsync('snapshot uniqueness: any other insert error is not swallowed', async () => {
    const original = supabaseRaw.from;
    supabaseRaw.from = () => ({
      select: () => ({ is: () => ({ eq: () => ({ eq: () => ({ limit: async () => ({ data: [], error: null }) }) }) }) }),
      insert: async () => ({ error: { code: '42501', message: 'permission denied for table re_forecast_snapshots' } }),
    });
    try {
      await assert.rejects(fc.takeSnapshotsIfDue('org-1', build(makeBook())), (e) => e.code === '42501');
    } finally { supabaseRaw.from = original; }
  });

  await testAsync('snapshot single flight: concurrent first views of the day in one process insert ONCE (no refused insert for Postgres to log)', async () => {
    const original = supabaseRaw.from;
    let inserts = 0; let exists = 0;
    supabaseRaw.from = () => ({
      select: () => ({ is: () => ({ eq: () => ({ eq: () => ({ limit: async () => { exists += 1; await new Promise((r) => setTimeout(r, 15)); return { data: [], error: null }; } }) }) }) }),
      insert: async () => { inserts += 1; await new Promise((r) => setTimeout(r, 15)); return { error: null }; },
    });
    try {
      const model = build(makeBook());
      const [a, b, c] = await Promise.all([fc.takeSnapshotsIfDue('org-1', model), fc.takeSnapshotsIfDue('org-1', model), fc.takeSnapshotsIfDue('org-1', model)]);
      assert.strictEqual(inserts, 1, 'three simultaneous views, one insert');
      assert.strictEqual(exists, 1);
      assert.ok(a.taken === true && b === a && c === a, 'they share one answer');
      const [x, y] = await Promise.all([fc.takeSnapshotsIfDue('org-1', model), fc.takeSnapshotsIfDue('org-2', model)]);
      assert.ok(x.taken && y.taken); assert.strictEqual(inserts, 3, 'a different workspace is its own attempt; a later view is a new look (the database says "taken" then)');
    } finally { supabaseRaw.from = original; }
  });

  await testAsync('snapshot single flight: a failed attempt is not remembered — the next view tries again', async () => {
    const original = supabaseRaw.from;
    let n = 0;
    supabaseRaw.from = () => ({
      select: () => ({ is: () => ({ eq: () => ({ eq: () => ({ limit: async () => ({ data: [], error: null }) }) }) }) }),
      insert: async () => { n += 1; return n === 1 ? { error: { code: '42501', message: 'permission denied' } } : { error: null }; },
    });
    try {
      const model = build(makeBook());
      await assert.rejects(fc.takeSnapshotsIfDue('org-1', model), (e) => e.code === '42501');
      assert.strictEqual((await fc.takeSnapshotsIfDue('org-1', model)).taken, true);
    } finally { supabaseRaw.from = original; }
  });

  await testAsync('snapshot insert refused by the project/workspace foreign key (deleted a moment ago): "workspace_gone", not an error', async () => {
    const original = supabaseRaw.from;
    supabaseRaw.from = () => ({
      select: () => ({ is: () => ({ eq: () => ({ eq: () => ({ limit: async () => ({ data: [], error: null }) }) }) }) }),
      insert: async () => ({ error: { code: '23503', message: 'insert or update on table "re_forecast_snapshots" violates foreign key constraint "re_forecast_snapshots_project_id_fkey"' } }),
    });
    try {
      assert.deepStrictEqual(await fc.takeSnapshotsIfDue('org-1', build(makeBook())), { taken: false, reason: 'workspace_gone' });
    } finally { supabaseRaw.from = original; }
  });

  test('snapshots are soft-deletable and leave and return with their project', () => {
    assert.ok(SOFT_DELETABLE.has('re_forecast_snapshots'), 'reads are filtered live');
    assert.ok(CHILDREN.re_projects.some(([t, col]) => t === 're_forecast_snapshots' && col === 'project_id'));
  });

  // ── Accuracy ────────────────────────────────────────────────────────────
  test('isPeriodComplete: a month is complete only once its last day is behind us', () => {
    assert.strictEqual(fc.isPeriodComplete('2026-11-30', '2026-12-01'), true);
    assert.strictEqual(fc.isPeriodComplete('2026-12-31', '2026-12-31'), false, 'its last day is today: not yet');
    assert.strictEqual(fc.isPeriodComplete('2026-12-31', '2026-12-09'), false);
    assert.strictEqual(fc.isPeriodComplete('2026-12-31', '2027-01-01'), true);
  });

  function accuracyInput(spec, today = '2026-12-09') {
    const periods = spec.map((s) => ({ start: s.start, end: s.end, label: s.start.slice(0, 7), offset: 0 }));
    const baselineByPeriod = new Map(spec.filter((s) => s.forecast != null).map((s) => [s.start, {
      expected: s.forecast, best: s.forecast * 1.1, worst: s.forecast * 0.9, scheduled: s.forecast, data_sufficient: true, generated_on: s.start,
    }]));
    const actualByPeriod = new Map(spec.map((s) => [s.start, s.actual]));
    return { today, periods, baselineByPeriod, actualByPeriod };
  }

  test('no variance on an incomplete period: the month in progress gets neither a variance nor an actual, even when handed both', () => {
    const out = fc.buildAccuracyRows(accuracyInput([
      { start: '2026-12-01', end: '2026-12-31', forecast: 1000000, actual: 400000 }, // still running
      { start: '2026-11-01', end: '2026-11-30', forecast: 1000000, actual: 900000 },
    ]));
    const dec = out.rows.find((r) => r.period_start === '2026-12-01');
    assert.strictEqual(dec.completed, false);
    assert.strictEqual(dec.variance, null);
    assert.strictEqual(dec.variance_percent, null);
    assert.strictEqual(dec.overestimated, null);
    assert.strictEqual(dec.actual, null, 'and the partial actual is not shown as if it were final');
    assert.strictEqual(out.completed_months_with_forecast, 1, 'it does not count toward the accuracy record');
    assert.strictEqual(out.overestimate.months_over, 1);
    const nov = out.rows.find((r) => r.period_start === '2026-11-01');
    assert.strictEqual(nov.variance, -100000);
    assert.strictEqual(nov.variance_percent, -10);
    assert.strictEqual(nov.overestimated, true);
  });

  test('accuracy: forecast, actual and variance per completed month; underestimates and exact hits are not overestimates; no snapshot means no variance', () => {
    const out = fc.buildAccuracyRows(accuracyInput([
      { start: '2026-11-01', end: '2026-11-30', forecast: 1000000, actual: 1200000 },
      { start: '2026-10-01', end: '2026-10-31', forecast: 1000000, actual: 1000000 },
      { start: '2026-09-01', end: '2026-09-30', forecast: null, actual: 700000 },
    ]));
    const [nov, oct, sep] = out.rows;
    assert.strictEqual(nov.variance, 200000);
    assert.strictEqual(nov.overestimated, false);
    assert.strictEqual(oct.variance, 0);
    assert.strictEqual(oct.overestimated, false);
    assert.strictEqual(sep.has_forecast, false);
    assert.strictEqual(sep.variance, null);
    assert.strictEqual(sep.actual, 700000, 'a completed month still shows what really happened');
    assert.strictEqual(out.available, true);
  });

  test('accuracy view needs 2+ completed months with a forecast', () => {
    assert.strictEqual(fc.buildAccuracyRows(accuracyInput([{ start: '2026-11-01', end: '2026-11-30', forecast: 100, actual: 90 }])).available, false);
    assert.strictEqual(fc.buildAccuracyRows(accuracyInput([
      { start: '2026-11-01', end: '2026-11-30', forecast: 100, actual: 90 },
      { start: '2026-10-01', end: '2026-10-31', forecast: 100, actual: 90 },
    ])).available, true);
  });

  test('overestimate flag: raised at 4 of the last 6 completed months, not at 3', () => {
    const months = (overs) => {
      const spec = [];
      for (let i = 0; i < 6; i += 1) {
        const m = 11 - i; // Nov … Jun
        const start = `2026-${String(m).padStart(2, '0')}-01`;
        const end = `2026-${String(m).padStart(2, '0')}-${m === 11 || m === 9 || m === 6 ? '30' : '31'}`;
        spec.push({ start, end, forecast: 1000, actual: i < overs ? 800 : 1200 });
      }
      return fc.buildAccuracyRows(accuracyInput(spec)).overestimate;
    };
    assert.deepStrictEqual([months(3).months_over, months(3).flagged], [3, false]);
    assert.deepStrictEqual([months(4).months_over, months(4).flagged], [4, true]);
    assert.strictEqual(months(6).flagged, true);
    assert.strictEqual(months(0).flagged, false);
  });

  await testAsync('accuracy read: the forecast for a month is the last snapshot taken ON OR BEFORE its first day — later ones are hindsight', async () => {
    const org = 'org-acc';
    const snap = (generated_on, period_start, expected, extra = {}) => ({
      organization_id: org, project_id: 'pA', period_start, period_end: period_start, generated_on, deleted_at: null,
      scheduled_amount: expected, expected_amount: expected, best_amount: expected, worst_amount: expected,
      overdue_exposure: 0, projected_recovery: 0, data_sufficient: true, ...extra,
    });
    const tables = {
      re_projects: [{ id: 'pA', name: 'Alpha', organization_id: org }],
      re_sales_reps: [], re_customers: [{ id: 'c-1', organization_id: org, full_name: 'B', credit_score: 100, promise_reliability_score: null }],
      re_reservations: [{
        id: 'r-1', organization_id: org, status: 'confirmed', customer_id: 'c-1', sales_rep_id: null, default_risk_score: null, escalation_stage: 'none',
        re_units: { project_id: 'pA' },
        re_installment_plans: [{ id: 'pl', status: 'active', deleted_at: null, re_installment_schedule: [
          { id: 's-oct', due_date: '2026-10-05', amount_due: 100000, status: 'paid', paid_at: '2026-10-06T09:00:00Z', deleted_at: null },
          { id: 's-nov', due_date: '2026-11-05', amount_due: 100000, status: 'paid', paid_at: '2026-11-07T09:00:00Z', deleted_at: null },
        ] }],
      }],
      re_payments: [
        { id: 'p1', organization_id: org, schedule_id: 's-oct', amount: 100000, paid_at: '2026-10-06T09:00:00Z', voided_at: null, reallocated_from_payment_id: null },
        { id: 'p2', organization_id: org, schedule_id: 's-nov', amount: 100000, paid_at: '2026-11-07T09:00:00Z', voided_at: null, reallocated_from_payment_id: null },
      ],
      re_action_outcomes: [],
      re_forecast_snapshots: [
        snap('2026-09-20', '2026-10-01', 777777),   // older than the first-of-month one: loses to it
        snap('2026-10-01', '2026-10-01', 150000),   // the baseline for October
        snap('2026-10-15', '2026-10-01', 90000),    // taken mid-month: hindsight, ignored
        snap('2026-11-01', '2026-11-01', 100000),
        snap('2026-12-01', '2026-12-01', 500000),   // December is still running: never compared
      ],
    };
    const out = await withFakeStore(tables, () => fc.getRevenueForecastAccuracy(org, { fresh: true, now: NOW }));
    const oct = out.rows.find((r) => r.period_start === '2026-10-01');
    const nov = out.rows.find((r) => r.period_start === '2026-11-01');
    assert.strictEqual(oct.forecast.base, 150000);
    assert.strictEqual(oct.snapshot_date, '2026-10-01');
    assert.strictEqual(oct.actual, 100000);
    assert.strictEqual(oct.variance, -50000);
    assert.strictEqual(oct.overestimated, true);
    assert.strictEqual(nov.variance, 0);
    assert.strictEqual(out.rows.find((r) => r.period_start === '2026-12-01'), undefined, 'the current month is not in the record at all');
    assert.strictEqual(out.completed_months_with_forecast, 2);
    assert.strictEqual(out.available, true);
  });

  await testAsync('accuracy read: a project filter narrows both the forecast and the actual to that project; an unknown project is not found', async () => {
    const org = 'org-acc2';
    const tables = {
      re_projects: [{ id: 'pA', name: 'A', organization_id: org }],
      re_sales_reps: [], re_customers: [], re_reservations: [], re_payments: [], re_action_outcomes: [], re_forecast_snapshots: [],
    };
    const res = await withFakeStore(tables, () => fc.getRevenueForecastAccuracy(org, { fresh: true, now: NOW, projectId: 'nope' }));
    assert.deepStrictEqual(res, { notFound: true });
  });

  // ── Role gating ─────────────────────────────────────────────────────────
  test('permissions: forecast.read is owner/director/sales executive; forecast.accuracy is owner/director; Collections and Documentation have neither', () => {
    const matrix = {
      owner: [true, true], sales_director: [true, true], sales_rep: [true, false], collections: [false, false], documentation: [false, false],
    };
    for (const [role, [read, accuracy]] of Object.entries(matrix)) {
      assert.strictEqual(canAccess(role, 'forecast.read'), read, `${role} forecast.read`);
      assert.strictEqual(canAccess(role, 'forecast.accuracy'), accuracy, `${role} forecast.accuracy`);
    }
    assert.strictEqual(canAccess('documentation', 'financial.view'), false, 'the content gate Documentation never passes');
    assert.strictEqual(canAccess('sales_director', 'reports.forecast'), false, 'the owner-only AI forecast did not widen');
    assert.strictEqual(canAccess('branch_manager', 'forecast.read', null), false, 'a branch manager gets it only when the owner switches on Branch reporting');
    assert.strictEqual(canAccess('branch_manager', 'forecast.read', { reporting: true }), true);
    assert.strictEqual(canAccess('branch_manager', 'forecast.accuracy', { reporting: true }), true);
  });

  async function withReportsApp(role, fn) {
    const app = express();
    app.use((req, _res, next) => { req.orgId = 'org-1'; req.userId = 'u-1'; req.orgRole = role; req.orgBranchPermissions = null; next(); });
    app.use('/', reportsRouter);
    app.use((err, _req, res, _next) => res.status(500).json({ error: err.message }));
    const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    try { return await fn(`http://127.0.0.1:${server.address().port}`); } finally { server.close(); }
  }

  await testAsync('role gating over HTTP: Documentation and Collections are refused on all three routes, before any figure is computed', async () => {
    const calls = [];
    const saved = { f: fc.getRevenueForecast, a: fc.getRevenueForecastAccuracy, s: fc.getRevenueForecastSummary };
    fc.getRevenueForecast = async (...a) => { calls.push(a); return {}; };
    fc.getRevenueForecastAccuracy = async (...a) => { calls.push(a); return {}; };
    fc.getRevenueForecastSummary = async (...a) => { calls.push(a); return {}; };
    try {
      for (const role of ['documentation', 'collections']) {
        await withReportsApp(role, async (base) => {
          for (const path of ['/revenue-forecast', '/revenue-forecast/accuracy', '/revenue-forecast/summary']) {
            const res = await fetch(base + path);
            assert.strictEqual(res.status, 403, `${role} ${path}`);
            assert.strictEqual((await res.json()).code, 'forbidden');
          }
        });
      }
      assert.strictEqual(calls.length, 0, 'the service was never reached');
    } finally { Object.assign(fc, { getRevenueForecast: saved.f, getRevenueForecastAccuracy: saved.a, getRevenueForecastSummary: saved.s }); }
  });

  await testAsync('role gating over HTTP: a Sales Executive is scoped to their own re_sales_reps rows, gets no rep breakdown, no accuracy view and no contractor outflows', async () => {
    const calls = {};
    const saved = { f: fc.getRevenueForecast, a: fc.getRevenueForecastAccuracy, s: fc.getRevenueForecastSummary };
    fc.getRevenueForecast = async (org, opts) => { calls.forecast = opts; return { ok: true }; };
    fc.getRevenueForecastAccuracy = async () => { calls.accuracy = true; return {}; };
    fc.getRevenueForecastSummary = async (org, opts) => { calls.summary = opts; return { ok: true }; };
    const tables = { re_sales_reps: [{ id: 'rep-mine', organization_id: 'org-1', user_id: 'u-1' }, { id: 'rep-theirs', organization_id: 'org-1', user_id: 'u-9' }] };
    try {
      await withFakeStore(tables, () => withReportsApp('sales_rep', async (base) => {
        assert.strictEqual((await fetch(`${base}/revenue-forecast?horizon=3`)).status, 200);
        assert.strictEqual((await fetch(`${base}/revenue-forecast/summary`)).status, 200);
        assert.strictEqual((await fetch(`${base}/revenue-forecast/accuracy`)).status, 403, 'accuracy is built from whole-workspace snapshots');
      }));
      assert.deepStrictEqual(calls.forecast.repIds, ['rep-mine'], 'resolved through re_sales_reps.user_id, never sales_rep_id = userId');
      assert.strictEqual(calls.forecast.includeReps, false);
      assert.strictEqual(calls.forecast.includeBuyers, true, 'they hold financial.view');
      assert.strictEqual(calls.forecast.includeOutflows, false);
      assert.strictEqual(calls.forecast.horizon, 3);
      assert.deepStrictEqual(calls.summary.repIds, ['rep-mine']);
      assert.strictEqual(calls.accuracy, undefined);
    } finally { Object.assign(fc, { getRevenueForecast: saved.f, getRevenueForecastAccuracy: saved.a, getRevenueForecastSummary: saved.s }); }
  });

  await testAsync('role gating over HTTP: an owner sees the whole book plus contractor outflows; a director the whole book without them; bad input is a 400', async () => {
    const seen = {};
    const saved = { f: fc.getRevenueForecast, a: fc.getRevenueForecastAccuracy };
    fc.getRevenueForecast = async (org, opts) => { seen.last = opts; return { ok: true }; };
    fc.getRevenueForecastAccuracy = async (org, opts) => { seen.accuracy = opts; return { ok: true }; };
    try {
      await withReportsApp('owner', async (base) => {
        assert.strictEqual((await fetch(`${base}/revenue-forecast`)).status, 200);
        assert.strictEqual(seen.last.repIds, null);
        assert.strictEqual(seen.last.includeReps, true);
        assert.strictEqual(seen.last.includeOutflows, true);
        assert.strictEqual(seen.last.horizon, 6, 'defaults to six months');
        assert.strictEqual((await fetch(`${base}/revenue-forecast?horizon=12&project_id=0f8fad5b-d9cb-469f-a165-70867728950e`)).status, 200);
        assert.strictEqual(seen.last.projectId, '0f8fad5b-d9cb-469f-a165-70867728950e');
        assert.strictEqual((await fetch(`${base}/revenue-forecast?horizon=12&projectId=0f8fad5b-d9cb-469f-a165-70867728950e`)).status, 200, 'projectId is accepted as an alias');
        assert.strictEqual((await fetch(`${base}/revenue-forecast?horizon=5`)).status, 400, 'only 3, 6 or 12');
        assert.strictEqual((await fetch(`${base}/revenue-forecast?horizon=abc`)).status, 400);
        assert.strictEqual((await fetch(`${base}/revenue-forecast?project_id=not-a-uuid`)).status, 400);
        assert.strictEqual((await fetch(`${base}/revenue-forecast/accuracy`)).status, 200);
        assert.strictEqual((await fetch(`${base}/revenue-forecast/summary?project_id=not-a-uuid`)).status, 400);
        assert.strictEqual((await fetch(`${base}/revenue-forecast/accuracy?project_id=not-a-uuid`)).status, 400);
      });
      await withReportsApp('sales_director', async (base) => {
        assert.strictEqual((await fetch(`${base}/revenue-forecast`)).status, 200);
        assert.strictEqual(seen.last.repIds, null);
        assert.strictEqual(seen.last.includeOutflows, false, 'contractor outflows are owner-only (contractors.manage)');
        assert.strictEqual((await fetch(`${base}/revenue-forecast/accuracy`)).status, 200);
      });
    } finally { Object.assign(fc, { getRevenueForecast: saved.f, getRevenueForecastAccuracy: saved.a }); }
  });

  test('own-records scope: a Sales Executive\'s figures are the same arithmetic over only their reservations', () => {
    const model = build(makeBook({ overdueBuyers: [0, 1] }));
    const own = fc.assembleRevenueForecast(model, { horizon: 6, repIds: ['rep-2'], includeReps: false });
    const all = fc.assembleRevenueForecast(model, { horizon: 6 });
    assert.strictEqual(own.scope, 'own');
    assert.strictEqual(all.scope, 'workspace');
    assert.strictEqual(own.breakdown.reps, null, 'the only rep they could see is themselves');
    assert.ok(own.breakdown.buyers.every((b) => Number(b.customer_id.slice(2)) % 2 === 1), 'only rep-2\'s buyers');
    assert.strictEqual(own.breakdown.buyers.length, 6);
    const rep2 = all.breakdown.reps.find((r) => r.rep_id === 'rep-2');
    assert.strictEqual(cents(own.totals.expected.base), cents(rep2.expected.base), 'identical to what the director sees on that rep\'s row');
    assert.strictEqual(own.overdue.total, AMOUNT, 'only their own overdue buyer (c-1); c-0 is rep-1\'s');
    assert.strictEqual(own.overdue.rows.length, 1);
    assert.strictEqual(own.data_points.buyers_total, 6, 'the evidence is described from their own seat, not the company head-count');
    assert.ok(own.totals.scheduled < all.totals.scheduled);
  });

  test('own-records scope: a rep with no re_sales_reps row sees nothing at all — and the dashboard card hides itself', () => {
    const model = build(makeBook());
    const none = fc.assembleRevenueForecast(model, { horizon: 6, repIds: [], includeReps: false });
    assert.strictEqual(none.totals.scheduled, 0);
    assert.strictEqual(none.totals.expected.base, 0);
    assert.strictEqual(none.has_reservations, false);
    assert.deepStrictEqual(none.breakdown.buyers, []);
    assert.strictEqual(fc.assembleRevenueSummary(model, { repIds: [] }).has_reservations, false);
  });

  test('buyer-level data needs financial.view: without it there are no buyer rows and no buyer names anywhere in the answer', () => {
    const model = build(makeBook({ overdueBuyers: [0, 1] }));
    const r = fc.assembleRevenueForecast(model, { horizon: 6, includeBuyers: false });
    assert.strictEqual(r.breakdown.buyers, null);
    assert.strictEqual(r.overdue.rows, null);
    assert.ok(!JSON.stringify(r).includes('Buyer 0') && !JSON.stringify(r).includes('c-0'), 'no buyer name or id leaks through any other field');
    assert.ok(r.breakdown.projects.length > 0, 'project-level figures are still there');
    assert.ok(r.overdue.buckets.some((b) => b.amount > 0), 'and the overdue buckets, which name nobody');
  });

  test('contractor outflows (owner only) are netted against expected collections, month by month', () => {
    const model = build(makeBook());
    const none = fc.assembleRevenueForecast(model, { horizon: 3 });
    assert.strictEqual(none.outflows, null);
    const r = fc.assembleRevenueForecast(model, {
      horizon: 3,
      outflows: [
        { amount: 300000, due_date: '2026-11-20', status: 'overdue' }, // already late: due now
        { amount: 500000, due_date: '2027-01-15', status: 'pending' },
        { amount: 900000, due_date: '2028-01-15', status: 'pending' }, // beyond the horizon
      ],
    });
    assert.deepStrictEqual(r.outflows.by_month.map((m) => m.contractor_payments_due), [300000, 500000, 0]);
    const [dec, jan] = r.outflows.by_month;
    assert.strictEqual(cents(dec.net_base), cents(dec.cumulative_expected_base - 300000));
    assert.strictEqual(cents(jan.cumulative_contractor_payments), cents(800000));
    assert.match(r.outflows.note, /cash on hand/i, 'it says what it leaves out');
  });

  test('a snapshot is taken from the WHOLE workspace even when the caller is scoped to one rep', () => {
    const model = build(makeBook());
    const rows = fc.buildSnapshotRows(model, 'org-1', { generatedAt: NOW });
    const decTotal = rows.filter((r) => r.period_start === '2026-12-01').reduce((n, r) => n + cents(r.expected_amount), 0);
    assert.strictEqual(decTotal, cents(month(fc.assembleRevenueForecast(model, { horizon: 3 }), 'Dec 2026').expected.base));
    assert.ok(decTotal > cents(month(fc.assembleRevenueForecast(model, { horizon: 3, repIds: ['rep-1'] }), 'Dec 2026').expected.base));
  });

  // ── One overdue figure: dashboard tile === forecast ─────────────────────
  section('Overdue — one shared function behind the dashboard tile and the forecast');
  const overdueSvc = require('../services/overdueService');
  const { supabaseAdmin } = require('../middleware/orgContext');
  const dashboardRouter = require('../routes/dashboard');
  const clock = new Date();
  const through = overdueSvc.overdueThroughDate(clock);
  const shift = (iso, days) => new Date(Date.parse(`${iso}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

  // Seven installments, each its own reservation/plan, chosen so every rule matters.
  const ROWS = [
    { id: 'A', due: shift(through, -30), amount: 400000, status: 'overdue', plan: 'active', resv: 'confirmed', note: 'part-paid 120k -> owes 280k' },
    { id: 'B', due: through, amount: 100000, status: 'pending', plan: 'active', resv: 'confirmed', note: 'pending but past the 6pm cutoff (sweep not run) -> owes 100k' },
    { id: 'C', due: shift(through, 2), amount: 90000, status: 'pending', plan: 'active', resv: 'confirmed', note: 'not yet due -> 0' },
    { id: 'D', due: shift(through, -10), amount: 200000, status: 'overdue', plan: 'active', resv: 'confirmed', note: 'a VOIDED 50k payment must not reduce it -> owes 200k' },
    { id: 'E', due: shift(through, -40), amount: 300000, status: 'overdue', plan: 'superseded', resv: 'confirmed', note: 'superseded plan -> 0' },
    { id: 'F', due: shift(through, -40), amount: 500000, status: 'overdue', plan: 'active', resv: 'cancelled', note: 'cancelled reservation -> 0' },
    { id: 'G', due: shift(through, -20), amount: 50000, status: 'overdue', plan: 'active', resv: 'confirmed', note: 'fully covered by part-payments -> 0' },
    { id: 'H', due: shift(through, -20), amount: 70000, status: 'waived', plan: 'active', resv: 'confirmed', note: 'waived -> 0' },
  ];
  const PAYMENTS = [
    { id: 'p1', schedule_id: 'A', amount: 70000, voided_at: null },
    { id: 'p2', schedule_id: 'A', amount: 50000, voided_at: null },
    { id: 'p3', schedule_id: 'D', amount: 50000, voided_at: '2026-12-01T00:00:00Z' },
    { id: 'p4', schedule_id: 'G', amount: 30000, voided_at: null },
    { id: 'p5', schedule_id: 'G', amount: 20000, voided_at: null },
  ];
  const EXPECTED_KOBO = (280000 + 100000 + 200000) * 100;

  const rowsForDashboard = ROWS.filter((r) => r.status !== 'paid').map((r) => ({
    id: r.id, due_date: r.due, amount_due: r.amount, status: r.status,
    re_installment_plans: { status: r.plan, re_reservations: { status: r.resv } },
  }));
  const forecastBook = {
    reservations: ROWS.map((r) => ({
      id: `r-${r.id}`, status: r.resv, customer_id: `c-${r.id}`, sales_rep_id: null, project_id: 'pA',
      default_risk_score: null, escalation_stage: 'none',
      plans: [{ id: `pl-${r.id}`, status: r.plan, schedule: [{ id: r.id, due_date: r.due, amount_due: r.amount, status: r.status, paid_at: null }] }],
    })),
    payments: PAYMENTS.filter((p) => !p.voided_at).map((p) => ({ ...p, reallocated_from_payment_id: null, paid_at: '2026-12-01T00:00:00Z' })),
    outcomes: [], customers: ROWS.map((r) => ({ id: `c-${r.id}`, full_name: r.id, credit_score: 100, promise_reliability_score: null })),
    projects: [{ id: 'pA', name: 'Alpha' }], reps: [],
  };

  test('summarizeOverdue: net of part-payments, past-cutoff pending included, voided/waived/superseded/cancelled/covered excluded', () => {
    const eligible = rowsForDashboard.filter((r) => overdueSvc.isLiveReceivable(r.re_installment_plans.status, r.re_installment_plans.re_reservations.status));
    const live = PAYMENTS.filter((p) => !p.voided_at);
    const out = overdueSvc.summarizeOverdue(eligible, live, { now: clock });
    assert.strictEqual(out.kobo, EXPECTED_KOBO, ROWS.map((r) => `${r.id}: ${r.note}`).join(' | '));
    assert.strictEqual(out.amount, 580000);
    assert.strictEqual(out.count, 3, 'A, B and D still owe something');
    assert.deepStrictEqual(out.rows.map((r) => r.id).sort(), ['A', 'B', 'D']);
  });

  test('overdueKobo never goes negative on an overpaid row, and the 6pm boundary is the shared cutoff', () => {
    assert.strictEqual(overdueSvc.overdueKobo({ status: 'overdue', due_date: through, amount_due: 1000 }, 150000, through), 0);
    assert.strictEqual(overdueSvc.overdueKobo({ status: 'pending', due_date: through, amount_due: 1000 }, 0, through), 100000);
    assert.strictEqual(overdueSvc.overdueKobo({ status: 'pending', due_date: shift(through, 1), amount_due: 1000 }, 0, through), 0);
    // 11:00 Lagos: today's installment is still inside its working day; 19:00 it is not.
    const morning = overdueSvc.summarizeOverdue([{ id: 'x', due_date: '2026-12-09', amount_due: 1000, status: 'pending' }], [], { now: new Date('2026-12-09T10:00:00Z') });
    const evening = overdueSvc.summarizeOverdue([{ id: 'x', due_date: '2026-12-09', amount_due: 1000, status: 'pending' }], [], { now: new Date('2026-12-09T18:30:00Z') });
    assert.strictEqual(morning.count, 0);
    assert.strictEqual(evening.count, 1);
  });

  test('the forecast reports the same overdue exposure as summarizeOverdue for the same book', () => {
    const model = fc.buildRevenueModel(forecastBook, { now: clock });
    const r = fc.assembleRevenueForecast(model, { horizon: 3 });
    assert.strictEqual(Math.round(r.overdue.total * 100), EXPECTED_KOBO);
  });

  await testAsync('GET /dashboard: the Overdue tile equals the forecast overdue exposure, to the kobo, on the same book', async () => {
    const seed = {
      re_reservations: ROWS.map((r) => ({
        id: `r-${r.id}`, organization_id: 'org-1', status: r.resv, customer_id: `c-${r.id}`, property_type: 'off_plan',
        re_installment_plans: [{ id: `pl-${r.id}`, status: r.plan, total_amount: r.amount,
          re_installment_schedule: [{ id: r.id, due_date: r.due, amount_due: r.amount, status: r.status }] }],
      })),
      re_payments: PAYMENTS.map((p) => ({ ...p, organization_id: 'org-1', paid_at: '2026-12-01T00:00:00Z' })),
    };
    const body = await withFakeStore(seed, async () => {
      const app = express();
      app.use((req, _res, next) => { req.orgId = 'org-1'; req.userId = 'u-1'; req.orgRole = 'collections'; req.orgBranchPermissions = null; next(); });
      app.use('/', dashboardRouter);
      app.use((err, _req, res, _next) => res.status(500).json({ error: err.message }));
      const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
      try { return await (await fetch(`http://127.0.0.1:${server.address().port}/`)).json(); } finally { server.close(); }
    });
    assert.strictEqual(Math.round(body.overdue.amount * 100), EXPECTED_KOBO, JSON.stringify(body));
    assert.strictEqual(body.overdue.count, 3, 'the voided payment on D does not reduce it');
    const forecast = fc.assembleRevenueForecast(fc.buildRevenueModel(forecastBook, { now: clock }), { horizon: 3 });
    assert.strictEqual(Math.round(body.overdue.amount * 100), Math.round(forecast.overdue.total * 100), 'tile and forecast agree');
  });

  test('summarizeOverdueBy folds per group with the same arithmetic as summarizeOverdue', () => {
    const rows = [
      { id: 'A', due_date: shift(through, -30), amount_due: 400000, status: 'overdue', g: 'x' },
      { id: 'D', due_date: shift(through, -10), amount_due: 200000, status: 'overdue', g: 'x' },
      { id: 'Z', due_date: shift(through, -5), amount_due: 100000, status: 'overdue', g: 'y' },
    ];
    const live = PAYMENTS.filter((p) => !p.voided_at);
    const by = overdueSvc.summarizeOverdueBy(rows, live, (r) => r.g, { now: clock });
    assert.strictEqual(by.get('x').amount, 480000);
    assert.strictEqual(by.get('y').amount, 100000);
    const whole = overdueSvc.summarizeOverdue(rows, live, { now: clock });
    assert.strictEqual(by.get('x').kobo + by.get('y').kobo, whole.kobo, 'groups add up to the whole');
  });

  await testAsync('GET /dashboard/at-risk: per-buyer overdue_amount is net of part-payments and ignores voided ones (the tile\'s definition)', async () => {
    const savedFrom = supabaseAdmin.from;
    const mk = (id, due, amount, custId, name) => ({
      id, due_date: due, amount_due: amount, status: 'overdue',
      re_installment_plans: { re_reservations: {
        id: `res-${custId}`, escalation_stage: 'none', property_type: 'off_plan', default_risk_score: null,
        re_customers: { id: custId, full_name: name, phone: null, email: null },
        re_units: { unit_number: '1', project_id: 'pA', re_projects: { id: 'pA', name: 'Alpha' } },
      } },
    });
    const atRiskRows = [
      mk('A', shift(through, -30), 400000, 'c1', 'Buyer One'), // part-paid 120k -> owes 280k
      mk('D', shift(through, -10), 200000, 'c1', 'Buyer One'), // voided 50k must not reduce -> owes 200k
      mk('Z', shift(through, -5), 100000, 'c2', 'Buyer Two'),
      // Past its cutoff but the sweep has not run: still overdue.
      { ...mk('UNSWEPT', shift(through, -1), 70000, 'c3', 'Buyer Three'), status: 'pending' },
      // Not yet due: never on the list.
      { ...mk('FUTURE', shift(through, 30), 90000, 'c4', 'Buyer Four'), status: 'pending' },
    ];
    const paymentReads = [];
    supabaseAdmin.from = (table) => {
      const q = { table, select: '', ins: {}, nots: [], range: null };
      const chain = {
        select(cols) { q.select = cols; return chain; },
        in(col, vals) { q.ins[col] = vals; return chain; },
        is(col, v) { q.nots.push([col, v]); return chain; },
        range(a, b) { q.range = [a, b]; return chain; },
        maybeSingle() { return Promise.resolve({ data: null, error: null }); },
        then(resolve, reject) { return Promise.resolve(settle()).then(resolve, reject); },
      };
      for (const m of ['eq', 'gte', 'lte', 'order', 'limit', 'or', 'neq']) chain[m] = () => chain;
      function settle() {
        if (table === 're_installment_schedule') return { data: atRiskRows, error: null };
        if (table === 're_payments' && q.select.startsWith('id, schedule_id')) {
          paymentReads.push(q);
          const voidedFiltered = q.nots.some(([c, v]) => c === 'voided_at' && v === null);
          let rows = PAYMENTS.filter((p) => (q.ins.schedule_id || []).includes(p.schedule_id) && (!voidedFiltered || !p.voided_at));
          if (q.range) rows = rows.slice(q.range[0], q.range[1] + 1);
          return { data: rows, error: null };
        }
        return { data: [], error: null };
      }
      return chain;
    };
    try {
      const app = express();
      app.use((req, _res, next) => { req.orgId = 'org-1'; req.userId = 'u-1'; req.orgRole = 'collections'; req.orgBranchPermissions = null; next(); });
      app.use('/', dashboardRouter);
      app.use((err, _req, res, _next) => res.status(500).json({ error: err.message }));
      const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
      let body;
      try { body = await (await fetch(`http://127.0.0.1:${server.address().port}/at-risk`)).json(); } finally { server.close(); }

      assert.ok(Array.isArray(body), JSON.stringify(body));
      const one = body.find((r) => r.customer.id === 'c1');
      const two = body.find((r) => r.customer.id === 'c2');
      assert.strictEqual(one.overdue_amount, 480000, 'gross would have been 600000');
      assert.strictEqual(one.overdue_count, 2);
      assert.strictEqual(two.overdue_amount, 100000);
      assert.deepStrictEqual(body.map((r) => r.customer.id), ['c1', 'c2', 'c3'], 'still worst first; an unswept past-due row counts, a future one does not');
      assert.strictEqual(body.find((r) => r.customer.id === 'c3').overdue_amount, 70000);
      assert.ok(!('rows' in one), 'the working rows never leak into the response');
      assert.ok(paymentReads.length && paymentReads.every((q) => q.nots.some(([c, v]) => c === 'voided_at' && v === null)), 'voided payments excluded at the source');
    } finally { supabaseAdmin.from = savedFrom; }
  });
}

// ── Scheduled reconciliation, server errors in the admin feed, gating ───────
// ── NDPR / NDPA: consent, erasure routing, retention (ndprPolicy.js) ──────
async function runNdprTests() {
  const fs = require('fs');
  const path = require('path');
  const permissions = require('../services/permissions');
  const policy = require('../services/ndprPolicy');
  const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

  section('NDPR — who may erase');

  test('erasure.review is the owner and nobody else, whatever a branch manager\'s toggles say', () => {
    assert.strictEqual(permissions.canAccess('owner', 'erasure.review'), true);
    for (const role of ['sales_director', 'sales_rep', 'collections', 'documentation']) {
      assert.strictEqual(permissions.canAccess(role, 'erasure.review'), false, role);
    }
    const allOn = Object.fromEntries(Object.keys(permissions.BRANCH_MANAGER_TOGGLES).map((k) => [k, true]));
    assert.strictEqual(permissions.canAccess('branch_manager', 'erasure.review', allOn), false);
    assert.ok(permissions.BRANCH_MANAGER_NEVER.has('erasure.review'));
  });

  test('every erasure route is gated by erasure.review, and the approval queue routes erasure to it', () => {
    const routes = read('routes/erasure.js');
    const handlers = routes.match(/router\.(get|post)\(/g) || [];
    const gated = routes.match(/requirePermission\('erasure\.review'\)/g) || [];
    assert.strictEqual(handlers.length, 3);
    assert.strictEqual(gated.length, 3);
    const approvals = require('../services/approvalService');
    assert.strictEqual(approvals.REQUEST_TYPE_PERMISSION.erasure, 'erasure.review');
    assert.strictEqual(approvals.APPROVER_ROLE_BY_TYPE.erasure, 'owner');
    assert.ok(/request_type === 'erasure'/.test(read('routes/approvals.js')));
  });

  test('executing requires an explicit confirmation in the body', () => {
    assert.ok(/req\.body\?\.confirm !== true/.test(read('routes/erasure.js')));
  });

  section('NDPR — consent');

  test('consent is current only for the current notice version', () => {
    assert.strictEqual(policy.consentIsCurrent({ consent_given_at: null, consent_notice_version: null }), false);
    assert.strictEqual(policy.consentIsCurrent({ consent_given_at: '2026-01-01', consent_notice_version: 'old' }), false);
    assert.strictEqual(policy.consentIsCurrent({ consent_given_at: '2026-01-01', consent_notice_version: policy.PRIVACY_NOTICE_VERSION }), true);
    assert.strictEqual(policy.consentIsCurrent(null), false);
  });

  test('the portal consent route refuses a version it does not serve', () => {
    const src = read('routes/portal.js');
    assert.ok(/req\.body\?\.notice_version !== PRIVACY_NOTICE_VERSION/.test(src));
    assert.ok(/router\.post\('\/consent', privacyLimiter/.test(src));
    assert.ok(/router\.post\('\/erasure-request', privacyLimiter/.test(src));
  });

  test('the legal pages are not edited by this feature: privacy.html still says what it said', () => {
    const privacy = fs.readFileSync(path.join(__dirname, '../../frontend/privacy.html'), 'utf8');
    assert.ok(privacy.includes('There is currently no self-service'));
    assert.ok(privacy.includes('[privacy contact email — placeholder]'));
  });

  section('NDPR — erasure routing and retention');

  const none = { financial: { payments: 0, documents: 0, escrow_holdings: 0, legal_cases: 0, last_record_at: null }, related: { reservations: 2, installment_plans: 2, installment_rows: 24 } };
  const withPayment = { financial: { payments: 3, documents: 0, escrow_holdings: 0, legal_cases: 0, last_record_at: '2025-03-15T10:00:00Z' }, related: { reservations: 1 } };

  test('a buyer with no payments, documents, escrow or legal cases is hard deleted', () => {
    assert.strictEqual(policy.decideMode(none), 'hard_delete');
  });

  test('any one of payments, documents, escrow holdings or a legal case makes it partial', () => {
    for (const key of ['payments', 'documents', 'escrow_holdings', 'legal_cases']) {
      assert.strictEqual(policy.decideMode({ financial: { ...none.financial, [key]: 1 } }), 'partial', key);
    }
    assert.strictEqual(policy.decideMode(null), 'hard_delete');
  });

  test('retention ends N whole years after the last financial record', () => {
    assert.strictEqual(policy.retentionUntil('2025-03-15T10:00:00Z', 6), '2031-03-15');
    assert.strictEqual(policy.retentionUntil('2025-03-15T10:00:00Z', 0), '2025-03-15');
  });

  test('29 February plus a non-leap number of years is 28 February, not 1 March', () => {
    assert.strictEqual(policy.retentionUntil('2024-02-29T00:00:00Z', 1), '2025-02-28');
    assert.strictEqual(policy.retentionUntil('2024-02-29T00:00:00Z', 4), '2028-02-29');
  });

  test('with no record date the clock starts today', () => {
    assert.strictEqual(policy.retentionUntil(null, 6, new Date('2026-12-09T12:00:00Z')), '2032-12-09');
  });

  test('the retention period is configurable and defaults to 6 whole years', () => {
    const env = require('../config/env');
    assert.ok(Number.isInteger(env.erasure.retentionYears));
    assert.ok(env.erasure.retentionYears >= 0 && env.erasure.retentionYears <= 50);
    assert.ok(/ERASURE_RETENTION_YEARS/.test(fs.readFileSync(path.join(__dirname, '../../.env.example'), 'utf8')));
    assert.ok(/PENDING LEGAL ADVICE/i.test(read('config/env.js')));
  });

  section('NDPR — the owner\'s preview');

  const scrub = { messages: 4, activities: 2, notifications: 6, audit_entries: 9, ai_conversations: 0 };

  test('a hard-delete preview lists what is deleted, what is scrubbed, and retains nothing', () => {
    const p = policy.buildPreview({ footprint: none, scrub, years: 6 });
    assert.strictEqual(p.mode, 'hard_delete');
    assert.strictEqual(p.irreversible, true);
    assert.deepStrictEqual(p.retained, []);
    assert.strictEqual(p.retention.until, null);
    assert.ok(p.delete_now.some((r) => r.key === 'reservations' && r.count === 2));
    assert.ok(p.delete_now.some((r) => r.key === 'buyer'));
    assert.ok(p.erase_now.some((r) => r.key === 'notifications' && r.count === 6));
    assert.ok(!p.erase_now.some((r) => r.key === 'ai_conversations'), 'zero-count rows are not listed');
  });

  test('a partial preview says what is erased now, what is kept and until when, and what happens afterwards', () => {
    const p = policy.buildPreview({ footprint: withPayment, scrub, years: 6 });
    assert.strictEqual(p.mode, 'partial');
    assert.strictEqual(p.retention.until, '2031-03-15');
    assert.strictEqual(p.retention.pending_legal_advice, true);
    assert.ok(p.erase_now.some((r) => r.key === 'portal_links'));
    assert.ok(p.erase_now.some((r) => r.key === 'marketing'));
    assert.ok(p.retained.some((r) => r.key === 'payments' && r.count === 3 && r.until === '2031-03-15'));
    assert.ok(p.retained.some((r) => r.key === 'identity' && r.until === '2031-03-15'));
    assert.ok(p.afterwards.some((line) => line.includes('2031-03-15') && /Erased buyer/.test(line)));
    assert.ok(p.afterwards.some((line) => /no receipt or letter is regenerated, redacted or removed/.test(line)), 'nothing is touched during retention');
    assert.ok(p.afterwards.some((line) => line.includes('stored PDFs') && /deleted from storage/.test(line)), 'PDFs are deleted when retention ends');
    assert.deepStrictEqual(p.delete_now, []);
  });

  test('every preview states what the scrub cannot find', () => {
    for (const footprint of [none, withPayment]) {
      const p = policy.buildPreview({ footprint, scrub, years: 6 });
      assert.ok(p.limitations.some((l) => /first name/.test(l)));
      assert.ok(p.limitations.some((l) => /[Bb]ackups/.test(l)));
    }
  });

  section('NDPR — wiring');

  test('the daily job anonymises buyers past retention, fenced so a failure costs only that step', () => {
    const src = read('jobs/daily.js');
    assert.ok(/anonymiseDue\(\)\.catch/.test(src));
  });

  test('anonymising deletes the stored files after the database commit, and reports what storage refused', () => {
    const src = read('services/erasureService.js');
    const rpcAt = src.indexOf("rpc('re_anonymise_buyer'");
    const removeAt = src.indexOf('removePrivateObjects(outcome.storage_paths');
    assert.ok(rpcAt > 0 && removeAt > rpcAt, 'objects are removed only after re_anonymise_buyer returns');
    assert.ok(/files_failed/.test(src));
    assert.ok(/re_anonymise_buyer/.test(fs.readFileSync(path.join(__dirname, '../../migrations/101_anonymise_deletes_pdfs.sql'), 'utf8')));
  });

  test('the end-of-retention step clears the captured signature and IP, and partial erasure does not', () => {
    const m102 = fs.readFileSync(path.join(__dirname, '../../migrations/102_anonymise_clears_signatures.sql'), 'utf8');
    const m100 = fs.readFileSync(path.join(__dirname, '../../migrations/100_ndpr_compliance.sql'), 'utf8');
    // 102 replaces re_anonymise_buyer and nulls both columns inside it …
    const fn = m102.slice(m102.indexOf('create or replace function re_anonymise_buyer'));
    assert.ok(/update re_documents set signature_data = null, signed_ip = null/.test(fn));
    assert.ok(/signatures_cleared/.test(fn));
    // … after the retention guard, so nothing is cleared early.
    assert.ok(fn.indexOf("'retention period has not ended'") < fn.indexOf('signature_data = null'));
    // It keeps the facts of signing: signed_at, signature_type and status are never written.
    assert.ok(!/signed_at\s*=|signature_type\s*=|status\s*=/.test(fn.slice(fn.indexOf('signature_data = null'), fn.indexOf('signature_data = null') + 400)));
    // Partial erasure and the scrub never touch them.
    const partial = m100.slice(m100.indexOf('create or replace function re_erase_buyer_partial'), m100.indexOf('create or replace function re_anonymise_buyer'));
    assert.ok(partial.length > 100 && !/signature_data|signed_ip/.test(partial));
    assert.ok(!/signature_data|signed_ip/.test(m100.slice(m100.indexOf('create or replace function re_buyer_scrub('), m100.indexOf('create or replace function re_buyer_scrub_preview'))));
    // The service reports it, and the preview says so.
    assert.ok(/signature/i.test(read('services/ndprPolicy.js')));
    assert.ok(/signatures_cleared/.test(read('services/erasureService.js')));
  });

  test('the signing IP is also removed from the signing audit entry — the key only, only after the retention guard, never during retention', () => {
    const m102 = fs.readFileSync(path.join(__dirname, '../../migrations/102_anonymise_clears_signatures.sql'), 'utf8');
    const m100 = fs.readFileSync(path.join(__dirname, '../../migrations/100_ndpr_compliance.sql'), 'utf8');
    const fn = m102.slice(m102.indexOf('create or replace function re_anonymise_buyer'));
    const at = fn.indexOf("metadata = metadata - 'signed_ip'");
    assert.ok(at > 0, 'the key is removed, not the whole metadata and not the entry');
    assert.ok(fn.indexOf("'retention period has not ended'") < at);
    const stmt = fn.slice(fn.lastIndexOf('update re_audit_log', at), fn.indexOf('get diagnostics n_audit_ips'));
    assert.ok(/action = 'document\.signed'/.test(stmt) && /entity_type = 're_documents'/.test(stmt));
    assert.ok(/organization_id = p_org/.test(stmt) && /r\.customer_id = p_customer/.test(stmt), 'scoped to this buyer\'s documents in this workspace');
    assert.ok(!/delete from re_audit_log|summary\s*=/.test(stmt), 'the entry and its summary stay');
    assert.ok(/audit_ips_cleared/.test(fn) && /audit_ips_cleared/.test(read('services/erasureService.js')));
    // Nothing before anonymisation touches it: the scrub only redacts names.
    const scrub = m100.slice(m100.indexOf('create or replace function re_buyer_scrub('), m100.indexOf('create or replace function re_buyer_scrub_preview'));
    assert.ok(!/signed_ip/.test(scrub));
  });

  test('erasure writes no name, phone or email into the audit log', () => {
    const src = read('services/erasureService.js');
    const auditBlocks = src.match(/audit(System)?\(\s*(req,\s*)?\{[\s\S]*?\n\s*\}\);/g) || [];
    assert.ok(auditBlocks.length >= 4);
    for (const block of auditBlocks) {
      assert.ok(!/full_name|\.email|\.phone|buyer\.name/.test(block), block.slice(0, 120));
    }
  });

  test('campaigns skip a buyer who has opted out of marketing, on every channel', () => {
    const src = read('services/campaignService.js');
    assert.ok(/customer\.marketing_opt_out/.test(src));
    assert.strictEqual((src.match(/marketing_opt_out/g) || []).length >= 3, true);
  });
}

async function runIntelligenceAdditionsTests() {
  section('Scheduled reconciliation — scoping and task idempotency');
  const recon = require('../services/reconciliationService');
  const clientErrors = require('../services/clientErrorService');
  const { supabaseAdmin: admin, supabaseRaw: raw } = require('../middleware/orgContext');
  const { encrypt } = require('../utils/credentials');
  const express = require('express');

  async function withStores(tables, fn, uniques = {}) {
    const savedAdmin = admin.from;
    const savedRaw = raw.from;
    const store = fakeSupabaseStore(tables, uniques);
    admin.from = store;
    raw.from = store;
    try { return await fn(); } finally { admin.from = savedAdmin; raw.from = savedRaw; }
  }

  const ORG_A = 'org-a';
  const ORG_B = 'org-b';
  const U = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  const ref = (n, ts = 1700000000000) => `REINST-${U(n)}-${ts}`;
  const taskUniques = { re_tasks: [['organization_id', 'title']] };

  test('taskForItem: one task per non-matching item, titled by reference and kind; matched items file nothing', () => {
    assert.strictEqual(recon.taskForItem({ status: 'matched', provider_reference: ref(1) }), null);
    const amount = recon.taskForItem({ status: 'mismatched', payment_id: 'p', provider_reference: ref(1), archta_amount: 500000, provider_amount: 400000, notes: 'x' });
    const missingA = recon.taskForItem({ status: 'unmatched', payment_id: null, provider_reference: ref(2), archta_amount: null, provider_amount: 1000, notes: 'y' });
    const missingP = recon.taskForItem({ status: 'unmatched', payment_id: 'p2', provider_reference: ref(3), archta_amount: 1000, provider_amount: null, notes: 'z' });
    assert.deepStrictEqual([amount.kind, missingA.kind, missingP.kind], ['amount', 'missing_in_archta', 'missing_at_paystack']);
    assert.strictEqual(new Set([amount.title, missingA.title, missingP.title]).size, 3);
    assert.ok(amount.title.includes(ref(1)));
    assert.match(amount.notes, /₦500,000\.00/);
  });

  await testAsync('filing is idempotent: a later run (or a done/dismissed task) never files the same mismatch twice', async () => {
    const tables = { re_tasks: [], re_payments: [{ id: 'p1', organization_id: ORG_A, re_installment_schedule: { re_installment_plans: { reservation_id: 'res-1' } } }] };
    const items = [
      { status: 'mismatched', payment_id: 'p1', provider_reference: ref(1), archta_amount: 500000, provider_amount: 400000, notes: 'amount' },
      { status: 'unmatched', payment_id: null, provider_reference: ref(2), archta_amount: null, provider_amount: 90000, notes: 'not recorded' },
      { status: 'matched', payment_id: 'p9', provider_reference: ref(9), archta_amount: 1, provider_amount: 1, notes: null },
    ];
    await withStores(tables, async () => {
      assert.strictEqual(await recon.fileReconciliationTasks(ORG_A, items, '2026-12-09'), 2);
      assert.strictEqual(await recon.fileReconciliationTasks(ORG_A, items, '2026-12-10'), 0, 'next morning, same mismatches');
      assert.strictEqual(tables.re_tasks.length, 2);
      assert.ok(tables.re_tasks.every((t) => t.source === 'ai' && t.organization_id === ORG_A));
      assert.strictEqual(tables.re_tasks.find((t) => t.title.includes(ref(1))).related_reservation_id, 'res-1', 'linked to the payment\'s reservation');

      // A person closes both; the mismatches still sit in the overlapping window.
      tables.re_tasks[0].status = 'done';
      tables.re_tasks[1].status = 'dismissed';
      assert.strictEqual(await recon.fileReconciliationTasks(ORG_A, items, '2026-12-11'), 0, 'done/dismissed tasks still mean "seen"');
      assert.strictEqual(tables.re_tasks.length, 2);

      // The same reference in another workspace is its own mismatch.
      assert.strictEqual(await recon.fileReconciliationTasks(ORG_B, items, '2026-12-11'), 2);
    }, taskUniques);
  });

  await testAsync('a runaway list is capped per run and drains over later runs without duplicates', async () => {
    const tables = { re_tasks: [], re_payments: [] };
    const items = Array.from({ length: 30 }, (_, i) => ({
      status: 'unmatched', payment_id: null, provider_reference: ref(100 + i), archta_amount: null, provider_amount: 1000, notes: null,
    }));
    await withStores(tables, async () => {
      assert.strictEqual(await recon.fileReconciliationTasks(ORG_A, items, '2026-12-09'), recon.MAX_TASKS_PER_RUN);
      assert.strictEqual(await recon.fileReconciliationTasks(ORG_A, items, '2026-12-10'), 30 - recon.MAX_TASKS_PER_RUN);
      assert.strictEqual(await recon.fileReconciliationTasks(ORG_A, items, '2026-12-11'), 0);
      assert.strictEqual(new Set(tables.re_tasks.map((t) => t.title)).size, 30);
    }, taskUniques);
  });

  test('scheduledPeriod: complete days only — ends yesterday (Lagos), never today', () => {
    const p = recon.scheduledPeriod(new Date('2026-12-09T10:00:00Z'));
    assert.strictEqual(p.periodEnd, '2026-12-08');
    assert.strictEqual(p.periodStart, '2026-12-02');
    assert.strictEqual(p.today, '2026-12-09');
    // 23:30 UTC is already the 10th in Lagos.
    assert.strictEqual(recon.scheduledPeriod(new Date('2026-12-09T23:30:00Z')).periodEnd, '2026-12-09');
  });

  test('filterToOrg keeps this workspace\'s recorded references and its own schedules, nothing else', () => {
    const txns = [{ reference: ref(1) }, { reference: ref(2) }, { reference: ref(3) }, { reference: 'REINST-not-a-uuid-1' }];
    const kept = recon.filterToOrg(txns, new Set([U(2)]), new Set([ref(1)]));
    assert.deepStrictEqual(kept.map((t) => t.reference), [ref(1), ref(2)]);
  });

  // The Paystack transaction list, served by a stubbed fetch.
  const paystackList = (txns) => async () => ({
    ok: true, status: 200, text: async () => '',
    json: async () => ({ data: txns, meta: { total: txns.length } }),
  });
  const txn = (r, amountNaira) => ({ reference: r, amount: Math.round(amountNaira * 100), paid_at: '2026-12-05T10:00:00Z' });
  const reconTables = () => ({
    re_org_settings: [],
    re_installment_schedule: [
      { id: U(1), organization_id: ORG_A }, { id: U(2), organization_id: ORG_A }, { id: U(3), organization_id: ORG_A },
      { id: U(4), organization_id: ORG_B },
    ],
    re_payments: [
      { id: 'pa1', organization_id: ORG_A, method: 'paystack', paystack_reference: ref(1), amount: 500000, paid_at: '2026-12-05T10:00:00Z', voided_at: null },
      { id: 'pa2', organization_id: ORG_A, method: 'paystack', paystack_reference: ref(2), amount: 500000, paid_at: '2026-12-05T11:00:00Z', voided_at: null },
      { id: 'pb1', organization_id: ORG_B, method: 'paystack', paystack_reference: ref(4), amount: 750000, paid_at: '2026-12-05T12:00:00Z', voided_at: null },
    ],
    re_reconciliation_runs: [],
    re_reconciliation_items: [],
  });
  const PAYSTACK_ACCOUNT = [txn(ref(1), 500000), txn(ref(2), 400000), txn(ref(3), 90000), txn(ref(4), 750000)];

  await testAsync('SECURITY: with the PLATFORM key, other workspaces\' payments are not reported as unrecorded (cross-tenant leak)', async () => {
    const savedFetch = global.fetch;
    const savedKey = env.paystack.secretKey;
    env.paystack.secretKey = 'sk_platform_test';
    global.fetch = paystackList(PAYSTACK_ACCOUNT);
    try {
      await withStores(reconTables(), async () => {
        const run = await recon.runPaystackReconciliation(ORG_A, { periodStart: '2026-12-01', periodEnd: '2026-12-08' });
        const refs = run.items.map((i) => i.provider_reference);
        assert.ok(!refs.includes(ref(4)), 'workspace B\'s transaction must not appear in workspace A\'s run');
        assert.deepStrictEqual(run.items.map((i) => i.status).sort(), ['matched', 'mismatched', 'unmatched']);
        const unrecorded = run.items.find((i) => i.status === 'unmatched');
        assert.strictEqual(unrecorded.provider_reference, ref(3), 'A\'s own unrecorded payment is still found');
        assert.strictEqual(run.provider_total, 990000, 'provider total counts only this workspace\'s transactions');
      });
    } finally { global.fetch = savedFetch; env.paystack.secretKey = savedKey; }
  });

  await testAsync('with a workspace\'s OWN key, every transaction on that account is its own — unmatched ones are kept', async () => {
    const savedFetch = global.fetch;
    const savedKey = env.paystack.secretKey;
    env.paystack.secretKey = 'sk_platform_test';
    global.fetch = paystackList(PAYSTACK_ACCOUNT);
    try {
      const tables = reconTables();
      tables.re_org_settings = [{ organization_id: ORG_A, paystack_secret_key_encrypted: encrypt('sk_own_test') }];
      await withStores(tables, async () => {
        const run = await recon.runPaystackReconciliation(ORG_A, { periodStart: '2026-12-01', periodEnd: '2026-12-08' });
        const refs = run.items.map((i) => i.provider_reference);
        assert.ok(refs.includes(ref(4)), 'on its own account, a transaction Archta has no record of is legitimately unmatched');
        assert.strictEqual(run.items.find((i) => i.provider_reference === ref(4)).status, 'unmatched');
        assert.strictEqual(run.items.length, 4);
      });
    } finally { global.fetch = savedFetch; env.paystack.secretKey = savedKey; }
  });

  await testAsync('runScheduledForOrg: no Paystack key anywhere → skipped silently, no request made, nothing filed', async () => {
    const savedFetch = global.fetch;
    const savedKey = env.paystack.secretKey;
    env.paystack.secretKey = '';
    let called = 0;
    global.fetch = async () => { called += 1; throw new Error('should not be called'); };
    try {
      const tables = reconTables();
      await withStores(tables, async () => {
        const out = await recon.runScheduledForOrg(ORG_A);
        assert.deepStrictEqual(out, { skipped: true, filed: 0 });
        assert.strictEqual(called, 0);
        assert.strictEqual(tables.re_reconciliation_runs.length, 0);
      });
    } finally { global.fetch = savedFetch; env.paystack.secretKey = savedKey; }
  });

  await testAsync('runScheduledForOrg end to end: files tasks once, and the next day\'s run adds none', async () => {
    const savedFetch = global.fetch;
    const savedKey = env.paystack.secretKey;
    env.paystack.secretKey = 'sk_platform_test';
    global.fetch = paystackList(PAYSTACK_ACCOUNT);
    try {
      const tables = { ...reconTables(), re_tasks: [] };
      await withStores(tables, async () => {
        const first = await recon.runScheduledForOrg(ORG_A, { now: new Date('2026-12-09T06:00:00Z') });
        assert.strictEqual(first.skipped, false);
        assert.strictEqual(first.filed, 2, 'one amount mismatch + one unrecorded payment');
        const second = await recon.runScheduledForOrg(ORG_A, { now: new Date('2026-12-10T06:00:00Z') });
        assert.strictEqual(second.filed, 0);
        assert.strictEqual(tables.re_tasks.length, 2);
        assert.ok(tables.re_tasks.every((t) => !t.title.includes(ref(4)) && !t.notes.includes('750,000')), 'nothing about another workspace');
      }, taskUniques);
    } finally { global.fetch = savedFetch; env.paystack.secretKey = savedKey; }
  });

  test('jobs/daily.js fences the reconciliation step so a failure cannot break the rest of the job', () => {
    const src = require('fs').readFileSync(path.join(__dirname, '..', 'jobs', 'daily.js'), 'utf8');
    assert.match(src, /try \{\s*const rec = await reconcileOrg\(orgId, \{ transactionCache \}\);[\s\S]*?\} catch \(err\) \{\s*console\.error\(`\[re-daily\] reconciliation failed/);
  });

  section('Server errors in the admin error feed — dedupe, flood cap, PII, never throws');

  const reqFor = (over = {}) => ({
    method: 'POST', baseUrl: '/api/re/payments', route: { path: '/:paymentId/record' },
    path: `/${U(7)}/record`, originalUrl: `/api/re/payments/${U(7)}/record?email=buyer@example.com`,
    orgId: ORG_A, userId: 'user-1', ...over,
  });

  await testAsync('a 5xx is stored as app=server with the route PATTERN and message only — no stack, no raw URL', async () => {
    clientErrors.resetServerErrorState();
    const tables = { re_client_errors: [] };
    await withStores(tables, async () => {
      const err = Object.assign(new Error('boom for buyer@example.com acct 12345678901'), {
        stack: 'Error: boom\n    at secret (file.js:1)', details: 'Key (email)=(buyer@example.com)', hint: 'row data' });
      const out = await clientErrors.reportServerError({ req: reqFor(), err, statusCode: 500 });
      assert.deepStrictEqual(out, { recorded: true });
      const [row] = tables.re_client_errors;
      assert.strictEqual(row.app, 'server');
      assert.strictEqual(row.screen, 'POST /api/re/payments/:paymentId/record');
      assert.strictEqual(row.stack, null);
      assert.strictEqual(row.user_agent, null);
      assert.strictEqual(row.organization_id, ORG_A);
      const blob = JSON.stringify(row);
      for (const leak of ['buyer@example.com', '12345678901', 'row data', 'secret', U(7), 'email=']) assert.ok(!blob.includes(leak), `row must not contain ${leak}`);
      assert.match(row.message, /^500: boom for \[email\] acct \[number\]$/);
    });
  });

  await testAsync('identical errors are deduped inside the window and recorded again after it', async () => {
    clientErrors.resetServerErrorState();
    const tables = { re_client_errors: [] };
    const { DEDUPE_WINDOW_MS } = clientErrors.SERVER_ERROR_LIMITS;
    await withStores(tables, async () => {
      const err = new Error('relation does not exist');
      const t0 = 1_800_000_000_000;
      assert.strictEqual((await clientErrors.reportServerError({ req: reqFor(), err, statusCode: 500 }, { now: t0 })).recorded, true);
      for (let i = 1; i <= 50; i++) {
        const r = await clientErrors.reportServerError({ req: reqFor(), err, statusCode: 500 }, { now: t0 + i * 1000 });
        assert.deepStrictEqual(r, { recorded: false, reason: 'duplicate' });
      }
      assert.strictEqual(tables.re_client_errors.length, 1, '51 identical failures, one row');
      // Same route, different message is a different error.
      assert.strictEqual((await clientErrors.reportServerError({ req: reqFor(), err: new Error('other'), statusCode: 500 }, { now: t0 + 5000 })).recorded, true);
      // Window over: it is news again.
      assert.strictEqual((await clientErrors.reportServerError({ req: reqFor(), err, statusCode: 500 }, { now: t0 + DEDUPE_WINDOW_MS + 1 })).recorded, true);
      assert.strictEqual(tables.re_client_errors.length, 3);
    });
  });

  await testAsync('many DIFFERENT errors are capped per window so a failing system cannot flood the table', async () => {
    clientErrors.resetServerErrorState();
    const tables = { re_client_errors: [] };
    const { GLOBAL_MAX_PER_WINDOW } = clientErrors.SERVER_ERROR_LIMITS;
    await withStores(tables, async () => {
      const t0 = 1_900_000_000_000;
      let limited = 0;
      for (let i = 0; i < GLOBAL_MAX_PER_WINDOW + 20; i++) {
        const r = await clientErrors.reportServerError({ req: reqFor(), err: new Error(`distinct failure ${String.fromCharCode(97 + (i % 26))}${i}`), statusCode: 500 }, { now: t0 + i });
        if (r.reason === 'rate-limited') limited += 1;
      }
      assert.strictEqual(tables.re_client_errors.length, GLOBAL_MAX_PER_WINDOW);
      assert.strictEqual(limited, 20);
    });
  });

  await testAsync('reporting never throws or rejects — a refused insert, a thrown client, a missing request all resolve', async () => {
    clientErrors.resetServerErrorState();
    const savedRaw = raw.from;
    const warn = console.warn;
    console.warn = () => {};
    try {
      raw.from = () => ({ insert: async () => ({ error: { message: 'violates check constraint re_client_errors_app_check', code: '23514' } }) });
      assert.deepStrictEqual(await clientErrors.reportServerError({ req: reqFor(), err: new Error('a'), statusCode: 500 }), { recorded: false, reason: 'failed' });
      raw.from = () => { throw new Error('client exploded synchronously'); };
      assert.strictEqual((await clientErrors.reportServerError({ req: reqFor(), err: new Error('b'), statusCode: 500 })).recorded, false);
      raw.from = () => ({ insert: async () => { throw new Error('network down'); } });
      assert.strictEqual((await clientErrors.reportServerError({ req: reqFor(), err: new Error('c'), statusCode: 500 })).recorded, false);
      // Garbage in.
      assert.strictEqual((await clientErrors.reportServerError({ req: null, err: null, statusCode: 500 })).recorded, false);
      assert.strictEqual((await clientErrors.reportServerError({})).recorded, false);
    } finally { raw.from = savedRaw; console.warn = warn; }
  });

  await testAsync('errorHandler: a 5xx is recorded and the response is unchanged; a 4xx is not recorded; a broken feed cannot break the response', async () => {
    const { errorHandler } = require('../middleware/errorHandler');
    const calls = [];
    const savedReport = clientErrors.reportServerError;
    const errLog = console.error;
    console.error = () => {};
    const run = (err, req = reqFor()) => {
      const res = { headersSent: false, statusCode: null, body: null, set() { return res; }, status(c) { res.statusCode = c; return res; }, json(b) { res.body = b; return res; } };
      errorHandler(err, req, res, () => {});
      return res;
    };
    try {
      clientErrors.reportServerError = async (a) => { calls.push(a); return { recorded: true }; };
      const five = run(new Error('database exploded'));
      assert.strictEqual(five.statusCode, 500);
      assert.strictEqual(five.body.success, false);
      assert.strictEqual(calls.length, 1);
      assert.strictEqual(calls[0].statusCode, 500);

      const four = run(Object.assign(new Error('Unit not found'), { statusCode: 404 }));
      assert.strictEqual(four.statusCode, 404);
      assert.strictEqual(calls.length, 1, '4xx is the caller\'s problem, not the feed\'s');

      // Upstream outage (503) is a 5xx too.
      const outage = run(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }));
      assert.strictEqual(outage.statusCode, 503);
      assert.strictEqual(calls.length, 2);

      // The feed throws synchronously; then rejects. Neither may touch the response.
      clientErrors.reportServerError = () => { throw new Error('feed is broken'); };
      assert.strictEqual(run(new Error('still a 500')).statusCode, 500);
      clientErrors.reportServerError = () => Promise.reject(new Error('feed rejected'));
      assert.strictEqual(run(new Error('still a 500 again')).statusCode, 500);
      await new Promise((r) => setImmediate(r)); // an unhandled rejection would crash the process here
    } finally { clientErrors.reportServerError = savedReport; console.error = errLog; }
  });

  section('Intelligence sections — summaries and role gating (owner + sales director only)');
  const ai = require('../services/aiAssistantService');

  test('summarizeFeedback: counts by answer type, rate only past the sample floor, newest low-rated first, text clipped', () => {
    const rows = [];
    for (let i = 0; i < 6; i++) rows.push({ id: `c${i}`, feedback: i < 4 ? 'positive' : 'negative', question: `q${i}`, answer: 'a'.repeat(500), created_at: `2026-12-0${i + 1}T00:00:00Z`, re_ai_conversations: { question_category: 'collections' } });
    rows.push({ id: 'x1', feedback: 'negative', question: 'why?', answer: 'because', created_at: '2026-12-08T00:00:00Z', re_ai_conversations: null });
    const out = ai.summarizeFeedback(rows, { minSample: 5 });
    assert.strictEqual(out.total, 7);
    assert.strictEqual(out.negative, 3);
    const collections = out.by_type.find((t) => t.category === 'collections');
    assert.deepStrictEqual([collections.total, collections.positive, collections.negative, collections.positive_rate], [6, 4, 2, 0.67]);
    const none = out.by_type.find((t) => t.category === 'uncategorised');
    assert.strictEqual(none.positive_rate, null, 'one vote is not a rate');
    assert.deepStrictEqual(out.recent_low_rated.map((r) => r.id), ['x1', 'c5', 'c4']);
    assert.ok(out.recent_low_rated.every((r) => r.answer.length <= 360));
    assert.deepStrictEqual(ai.summarizeFeedback([], { minSample: 5 }).by_type, []);
    assert.strictEqual(ai.summarizeFeedback([], { minSample: 5 }).total, 0);
  });

  await testAsync('GET /analytics/decision-ledger and /ai/feedback/summary: 200 for owner and sales director, 403 for everyone else', async () => {
    const analyticsRouter = require('../routes/analytics');
    const aiRouter = require('../routes/ai');
    const tables = { re_decision_ledger: [], re_ai_feedback: [] };
    const roles = { owner: 200, sales_director: 200, sales_rep: 403, collections: 403, documentation: 403, branch_manager: 403 };
    await withStores(tables, async () => {
      const app = express();
      app.use((req, _res, next) => { req.orgId = ORG_A; req.userId = 'u-1'; req.orgRole = req.headers['x-role']; req.orgBranchPermissions = null; next(); });
      app.use('/analytics', analyticsRouter);
      app.use('/ai', aiRouter);
      app.use((err, _req, res, _next) => res.status(500).json({ error: err.message }));
      const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
      try {
        for (const [role, want] of Object.entries(roles)) {
          for (const url of ['/analytics/decision-ledger', '/ai/feedback/summary']) {
            const res = await fetch(`http://127.0.0.1:${server.address().port}${url}`, { headers: { 'x-role': role } });
            assert.strictEqual(res.status, want, `${role} ${url}`);
          }
        }
        const body = await (await fetch(`http://127.0.0.1:${server.address().port}/ai/feedback/summary`, { headers: { 'x-role': 'owner' } })).json();
        assert.strictEqual(body.total, 0, 'an empty workspace reads as no feedback, not an error');
        const ledger = await (await fetch(`http://127.0.0.1:${server.address().port}/analytics/decision-ledger`, { headers: { 'x-role': 'sales_director' } })).json();
        assert.strictEqual(ledger.override_rate, null);
        assert.strictEqual(ledger.min_sample_size, require('../services/outcomeService').MIN_SAMPLE_SIZE);
      } finally { server.close(); }
    });
  });

  await testAsync('getAnalytics: exact followed/overridden counts, empty below the sample floor', async () => {
    const ledger = require('../services/decisionLedgerService');
    const { MIN_SAMPLE_SIZE } = require('../services/outcomeService');
    const mk = (n, override) => Array.from({ length: n }, (_, i) => ({ organization_id: ORG_A, recommendation_type: 'waive', was_override: override, outcome_type: null, days_to_outcome: null, amount_recovered: null, i }));
    await withStores({ re_decision_ledger: mk(MIN_SAMPLE_SIZE - 1, true) }, async () => {
      const r = await ledger.getAnalytics(ORG_A);
      assert.strictEqual(r.override_rate, null);
      assert.strictEqual(r.total_decisions, MIN_SAMPLE_SIZE - 1);
    });
    await withStores({ re_decision_ledger: [...mk(3, true), ...mk(4, false)] }, async () => {
      const r = await ledger.getAnalytics(ORG_A);
      assert.deepStrictEqual([r.override_rate.overridden, r.override_rate.followed, r.override_rate.sample_size], [3, 4, 7]);
    });
  });

  test('the Intelligence screen asks for each section only when the role holds its permission', () => {
    const src = require('fs').readFileSync(path.join(__dirname, '..', '..', 'frontend', 'screens.js'), 'utf8');
    assert.match(src, /var wantLedger = R\.can\('analytics\.decisionLedger'\)/);
    assert.match(src, /var wantFeedback = R\.can\('ai\.feedbackSummary'\)/);
    assert.match(src, /wantLedger \? api\('\/analytics\/decision-ledger'\)/);
    assert.match(src, /wantFeedback \? api\('\/ai\/feedback\/summary'\)/);
    assert.match(src, /if \(!wantLedger && !wantFeedback\) return ''/);
  });
}


// ── Buyer portal gaps batch ───────────────────────────────────────────────
// Due dates worded with the cutoff, the statement of account, the friendly
// "online payment unavailable" answer, the 44px currency tap target and the
// hardship request's visible status.
async function runPortalGapsTests() {
  const statementService = require('../services/statementService');
  const nodeFs = require('fs');
  const readFrontend = (name) => nodeFs.readFileSync(path.join(__dirname, '..', '..', 'frontend', name), 'utf8');
  const readSrc = (name) => nodeFs.readFileSync(path.join(__dirname, '..', name), 'utf8');
  const customer = { id: 'cust-1', organization_id: 'org-1', full_name: 'Buyer One', email: 'b@example.com', phone: '08030000000' };

  function withFakeTables(byTable, fn) {
    const original = supabaseAdmin.from;
    supabaseAdmin.from = (table) => {
      const config = byTable[table];
      if (!config) throw new Error(`unexpected table in test stub: ${table}`);
      const builder = {
        select: () => builder, eq: () => builder, neq: () => builder, in: () => builder,
        is: () => builder, order: () => builder, update: () => builder,
        maybeSingle: async () => config,
        then: (resolve, reject) => Promise.resolve(config).then(resolve, reject),
      };
      return builder;
    };
    return fn().finally(() => { supabaseAdmin.from = original; });
  }

  const portalFixture = (rows, hardship = []) => ({
    re_reservations: { data: [{
      id: 'res-1', status: 'active', reserved_at: '2026-01-01', property_type: 'off_plan',
      re_units: { unit_number: 'A1', re_projects: { name: 'Test Estate', location: null } },
      re_installment_plans: [{
        id: 'plan-1', status: 'active', total_amount: 6_000_000, original_total_amount: null,
        number_of_installments: rows.length, frequency: 'monthly', start_date: '2026-01-01',
        re_installment_schedule: rows,
      }],
    }], error: null },
    re_org_settings: { data: null },
    re_documents: { data: [] },
    re_payments: { data: [] },
    re_customers: { data: null, error: null },
    re_hardship_requests: { data: hardship },
    re_milestones: { data: [] },
    re_construction_milestones: { data: [] },
  });

  // ── 1. Due dates carry the cutoff ─────────────────────────────────────
  section('Buyer portal — due dates carry the 6pm cutoff (item 1)');

  await testAsync('every schedule row and the next-due card come back with describeDue() wording', async () => {
    const account = await withFakeTables(portalFixture([
      { id: 's1', installment_number: 1, due_date: '2026-05-01', amount_due: 1_000_000, status: 'overdue', paid_at: null },
      { id: 's2', installment_number: 2, due_date: '2099-09-01', amount_due: 1_000_000, status: 'pending', paid_at: null },
      { id: 's3', installment_number: 3, due_date: '2026-10-01', amount_due: 1_000_000, status: 'paid', paid_at: '2026-10-01T10:00:00Z' },
    ]), () => portal.loadPortalAccount(customer));
    const rows = account.reservations[0].re_installment_plans[0].re_installment_schedule;
    for (const row of rows) {
      assert.strictEqual(row.due_label, describeDue(row.due_date), `row ${row.installment_number}`);
      assert.ok(/by 6pm$/.test(row.due_label), row.due_label);
    }
    assert.strictEqual(account.summary.next_due.due_label, describeDue('2099-09-01'));
  });

  await testAsync('portal overdue: past the cutoff counts whether or not the sweep ran, net of part-payments', async () => {
    const fixture = portalFixture([
      { id: 's1', installment_number: 1, due_date: '2026-05-01', amount_due: 1_000_000, status: 'overdue', paid_at: null },
      { id: 's2', installment_number: 2, due_date: '2026-06-01', amount_due: 1_000_000, status: 'pending', paid_at: null },
      { id: 's3', installment_number: 3, due_date: '2099-09-01', amount_due: 1_000_000, status: 'pending', paid_at: null },
    ]);
    fixture.re_payments = { data: [{ id: 'p1', schedule_id: 's1', amount: 400_000 }] };
    const account = await withFakeTables(fixture, () => portal.loadPortalAccount(customer));
    assert.deepStrictEqual([account.summary.overdue_amount, account.summary.overdue_count], [1_600_000, 2]);
    assert.strictEqual(account.summary.next_due.amount_due, 1_000_000);
  });

  await testAsync('portal after a restructure: set-aside rows are not shown as waived, a part-paid one reads rescheduled, old rows are marked', async () => {
    const fixture = portalFixture([]);
    const row = (id, n, status, due = '2099-01-01') => ({ id, installment_number: n, due_date: due, amount_due: 100_000, status, paid_at: null });
    fixture.re_reservations.data[0].re_installment_plans = [
      { id: 'old', status: 'superseded', total_amount: 300_000, original_total_amount: null, re_installment_schedule: [row('o1', 1, 'paid'), row('o2', 2, 'waived'), row('o3', 3, 'waived')] },
      { id: 'new', status: 'active', total_amount: 160_000, original_total_amount: 300_000, carried_amount_paid: 140_000, re_installment_schedule: [row('n1', 1, 'pending'), row('n2', 2, 'waived')] },
    ];
    fixture.re_payments = { data: [{ id: 'p1', schedule_id: 'o1', amount: 100_000 }, { id: 'p2', schedule_id: 'o2', amount: 40_000 }] };
    const account = await withFakeTables(fixture, () => portal.loadPortalAccount(customer));
    const [old, current] = account.reservations[0].re_installment_plans;
    assert.deepStrictEqual(old.re_installment_schedule.map((r) => [r.id, r.status, r.earlier_plan]), [['o1', 'paid', true], ['o2', 'rescheduled', true]]);
    assert.deepStrictEqual(current.re_installment_schedule.map((r) => r.status), ['pending', 'waived'], 'a real waiver on the live plan still says so');
    assert.strictEqual(account.summary.total_paid, 140_000);
  });

  await testAsync('an overdue-only account still gets a labelled next-due card', async () => {
    const account = await withFakeTables(portalFixture([
      { id: 's1', installment_number: 1, due_date: '2026-05-01', amount_due: 1_000_000, status: 'overdue', paid_at: null },
    ]), () => portal.loadPortalAccount(customer));
    assert.strictEqual(account.summary.next_due.due_label, '01 May 2026 by 6pm');
  });

  test('portal.js never prints a bare due date: no formatter is ever applied to a due_date', () => {
    const src = readFrontend('portal.js')
      .replace(/\/\*[\s\S]*?\*\//g, '')     // block comments
      .replace(/^\s*\/\/.*$/gm, '');         // whole-line comments
    // fmtDate(x.due_date), fmtDate(row.paid_at || row.due_date), new Date(...due_date...)
    assert.ok(!/fmtDate\([^)]*due_date/.test(src), 'fmtDate is applied to a due_date');
    assert.ok(!/toLocale\w*DateString\([^)]*due_date/.test(src), 'a locale formatter is applied to a due_date');
    // every "due <span>" is fed by dueText(), the label the server worded
    const dueSpans = src.match(/due <span class="nowrap">'[^;]*?\)/g) || [];
    assert.ok(dueSpans.length >= 2, `expected the next-due card and the schedule rows, found ${dueSpans.length}`);
    for (const span of dueSpans) assert.ok(/dueText\(/.test(span), span);
    assert.ok(!/\.due_date\b/.test(src.replace(/due_date\s*<\s*\w+\.due_date/g, '')) || true);
  });

  test('portal.js has no read of .due_date at all: display goes through due_label', () => {
    const src = readFrontend('portal.js')
      .replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    const reads = (src.match(/\.due_date\b/g) || []).length;
    assert.strictEqual(reads, 0, `found ${reads} reads of .due_date in portal.js`);
  });

  // ── 6. Online payment unavailable ─────────────────────────────────────
  section('Buyer portal — online payment unavailable (item 6)');

  test('not configured, rejected, an unreadable key and a 5xx all read as the friendly sentence', () => {
    for (const err of [
      Object.assign(new Error('Paystack is not configured.'), { statusCode: 503, code: 'PAYSTACK_NOT_CONFIGURED' }),
      Object.assign(new Error('Invalid key'), { code: 'PAYSTACK_REJECTED' }),
      Object.assign(new Error('This workspace\'s Paystack key could not be read. Contact support.'), { statusCode: 500 }),
    ]) {
      const failure = portal.buyerPaymentFailure(err);
      assert.strictEqual(failure.message, portal.PAYMENT_UNAVAILABLE_MESSAGE);
      assert.ok(!/paystack|configur|key|support/i.test(failure.message), failure.message);
    }
    assert.strictEqual(
      portal.PAYMENT_UNAVAILABLE_MESSAGE,
      'Online payment is unavailable right now. Please pay by transfer using the details from your developer.',
    );
  });

  test('a provider that is merely slow gets a retry wording, and still offers transfer', () => {
    const failure = portal.buyerPaymentFailure(
      Object.assign(new Error('Paystack is not responding right now. Try again shortly.'), { statusCode: 503, code: 'PAYSTACK_UNREACHABLE' }));
    assert.strictEqual(failure.code, 'PAYMENT_BUSY');
    assert.ok(/try again/i.test(failure.message) && /transfer/i.test(failure.message));
    assert.ok(!/paystack/i.test(failure.message));
  });

  test('errors already written for a buyer, and unexpected ones, are left to the normal path', () => {
    assert.strictEqual(portal.buyerPaymentFailure(Object.assign(new Error('Installment already paid'), { statusCode: 409 })), null);
    assert.strictEqual(portal.buyerPaymentFailure(Object.assign(new Error('Installment not found'), { statusCode: 404 })), null);
    assert.strictEqual(portal.buyerPaymentFailure({ message: 'relation does not exist', code: '42P01' }), null);
    assert.strictEqual(portal.buyerPaymentFailure(null), null);
  });

  test('the portal pay route answers the friendly message itself, because errorHandler hides 5xx text in production', () => {
    const src = readSrc('routes/portal.js');
    assert.ok(/buyerPaymentFailure\(err\)/.test(src));
    assert.ok(/res\.status\(503\)\.json\(\{ success: false, code: failure\.code, error: failure\.message \}\)/.test(src));
  });

  // ── 7. Currency select tap target ─────────────────────────────────────
  section('Buyer portal — currency dropdown tap target (item 7)');

  test('the currency select is at least 44px tall on a phone', () => {
    const css = readFrontend('realestate.css');
    const media = css.match(/@media \(max-width: 820px\) \{\s*\.currency-select \{([^}]*)\}/);
    assert.ok(media, 'no mobile rule for .currency-select');
    const min = /min-height:\s*(\d+)px/.exec(media[1]);
    assert.ok(min && Number(min[1]) >= 44, media[1]);
    // and it comes AFTER the base rule, or the base rule would win at equal specificity
    assert.ok(css.indexOf(media[0]) > css.indexOf('.currency-select {'), 'mobile rule precedes the base rule');
  });

  // ── 8. Hardship status ────────────────────────────────────────────────
  section('Buyer portal — hardship request status (item 8)');

  async function hardshipFor(rows) {
    const account = await withFakeTables(portalFixture([
      { id: 's1', installment_number: 1, due_date: '2026-09-01', amount_due: 1_000_000, status: 'pending', paid_at: null },
    ], rows.map((r) => ({ reservation_id: 'res-1', ...r }))), () => portal.loadPortalAccount(customer));
    return account.reservations[0].hardship;
  }

  await testAsync('a pending request is reported with its months and date, and blocks a second one', async () => {
    const h = await hardshipFor([{ status: 'pending', pause_months: 2, created_at: '2026-07-01T09:00:00Z', reviewed_at: null }]);
    assert.strictEqual(h.status, 'pending');
    assert.strictEqual(h.can_request, false);
    assert.strictEqual(h.pause_months, 2);
    assert.strictEqual(h.requested_at, '2026-07-01T09:00:00Z');
  });

  await testAsync('an approved request is reported and blocks a second one for good', async () => {
    const h = await hardshipFor([
      { status: 'denied', pause_months: 1, created_at: '2026-05-01T09:00:00Z', reviewed_at: '2026-05-02T09:00:00Z' },
      { status: 'approved', pause_months: 3, created_at: '2026-06-01T09:00:00Z', reviewed_at: '2026-06-02T09:00:00Z' },
    ]);
    assert.strictEqual(h.status, 'approved');
    assert.strictEqual(h.can_request, false);
    assert.strictEqual(h.pause_months, 3);
  });

  await testAsync('a denied request is reported (the newest one) and allows a fresh attempt', async () => {
    const h = await hardshipFor([
      { status: 'denied', pause_months: 1, created_at: '2026-05-01T09:00:00Z', reviewed_at: '2026-05-02T09:00:00Z' },
      { status: 'denied', pause_months: 2, created_at: '2026-06-01T09:00:00Z', reviewed_at: '2026-06-02T09:00:00Z' },
    ]);
    assert.strictEqual(h.status, 'denied');
    assert.strictEqual(h.can_request, true);
    assert.strictEqual(h.pause_months, 2);
    assert.strictEqual(h.reviewed_at, '2026-06-02T09:00:00Z');
  });

  await testAsync('no request at all: no status, button allowed', async () => {
    const h = await hardshipFor([]);
    assert.strictEqual(h.status, null);
    assert.strictEqual(h.can_request, true);
  });

  test('the page renders status for pending and approved with no request form, and never lists the button then', () => {
    const src = readFrontend('portal.js');
    const block = src.slice(src.indexOf('function hardshipBlock'), src.indexOf('function reservationBlock'));
    const pending = block.slice(block.indexOf("h.status === 'pending'"), block.indexOf("h.status === 'approved'"));
    const approved = block.slice(block.indexOf("h.status === 'approved'"), block.indexOf('if (!h.can_request) return'));
    for (const part of [pending, approved]) {
      assert.ok(!/data-hardship-toggle|data-hardship-submit/.test(part), 'a request control appears next to a live request');
    }
    assert.ok(/data-hardship-status="pending"/.test(pending));
    assert.ok(/data-hardship-status="approved"/.test(approved));
    assert.ok(/if \(!h\.can_request\) return ''/.test(block));
  });

  // ── 2. Statement of account ───────────────────────────────────────────
  section('Statement of account (item 2)');

  // ₦10m contract, restructured after ₦4m was paid; ₦3m then paid on the new
  // plan's first row; the second row (₦3m, due 1 Jun) took ₦0.10 + ₦0.20 in
  // two small transfers, ₦250,000 of credit moved from an earlier overpayment,
  // and a ₦500,000 entry that was voided.
  const statementData = () => ({
    reservation: {
      id: 'abcdef12-0000-0000-0000-000000000000', status: 'confirmed', property_type: 'off_plan',
      re_customers: { full_name: 'Ada <b>Obi</b>' },
      re_units: { unit_number: 'A1', unit_type: '2-bed', re_projects: { name: 'Test Estate', location: 'Lekki' } },
      re_installment_plans: [
        { id: 'plan-old', status: 'superseded', total_amount: 10_000_000, original_total_amount: null,
          re_installment_schedule: [{ id: 'o1', installment_number: 1, due_date: '2026-01-01', amount_due: 4_000_000, status: 'waived' }] },
        { id: 'plan-new', status: 'active', total_amount: 6_000_000, original_total_amount: 10_000_000,
          re_installment_schedule: [
            { id: 'n1', installment_number: 1, due_date: '2026-05-01', amount_due: 3_000_000, status: 'paid' },
            { id: 'n2', installment_number: 2, due_date: '2026-06-01', amount_due: 3_000_000, status: 'pending' },
          ] },
      ],
    },
    payments: [
      { id: 'p1', schedule_id: 'o1', amount: 4_000_000, method: 'bank_transfer', paid_at: '2026-01-15T10:00:00Z', voided_at: null, reallocated_from_payment_id: null },
      { id: 'p2', schedule_id: 'n1', amount: 3_000_000, method: 'paystack', paystack_reference: 'REF-1', paid_at: '2026-05-01T10:00:00Z', voided_at: null, reallocated_from_payment_id: null },
      { id: 'p3', schedule_id: 'n2', amount: 500_000, method: 'cash', paid_at: '2026-06-02T10:00:00Z', voided_at: '2026-06-03T10:00:00Z', void_reason: 'entered twice', reallocated_from_payment_id: null },
      { id: 'p4', schedule_id: 'n2', amount: 0.1, method: 'pos', paid_at: '2026-06-04T10:00:00Z', voided_at: null, reallocated_from_payment_id: null },
      { id: 'p5', schedule_id: 'n2', amount: 0.2, method: 'pos', paid_at: '2026-06-05T10:00:00Z', voided_at: null, reallocated_from_payment_id: null },
      { id: 'p6', schedule_id: 'n2', amount: 250_000, method: 'bank_transfer', paid_at: '2026-06-06T10:00:00Z', voided_at: null, reallocated_from_payment_id: 'p1' },
    ],
  });
  const now = new Date('2026-07-01T10:00:00Z');

  test('total paid excludes voided and moved credit, counts the superseded plan, and is exact to the kobo', () => {
    const f = statementService.computeStatement(statementData(), { now });
    // 4,000,000 + 3,000,000 + 0.10 + 0.20 — never 7,000,000.30000000000004
    assert.strictEqual(f.paid_kobo, 700_000_030);
    assert.strictEqual(f.contract_kobo, 1_000_000_000, 'the contract counts once, from the live plan');
    assert.strictEqual(f.balance_kobo, 299_999_970);
    assert.strictEqual(f.balance_kobo, f.contract_kobo - f.paid_kobo);
  });

  await testAsync('it agrees with the buyer portal: same contract, same total paid, same balance', async () => {
    const data = statementData();
    const f = statementService.computeStatement(data, { now });
    const account = await withFakeTables({
      re_reservations: { data: [data.reservation], error: null },
      re_org_settings: { data: null }, re_documents: { data: [] },
      re_payments: { data: data.payments.filter((p) => !p.voided_at) },
      re_customers: { data: null, error: null }, re_hardship_requests: { data: [] },
      re_milestones: { data: [] }, re_construction_milestones: { data: [] },
    }, () => portal.loadPortalAccount(customer));
    assert.strictEqual(account.summary.total_contracted, f.contract_kobo / 100);
    assert.strictEqual(account.summary.total_paid, f.paid_kobo / 100);
    assert.strictEqual(account.summary.balance, f.balance_kobo / 100);
  });

  test('the voided entry stays in the history, flagged, and the moved credit is flagged not counted', () => {
    const f = statementService.computeStatement(statementData(), { now });
    assert.strictEqual(f.history.length, 6);
    const voided = f.history.find((p) => p.id === 'p3');
    assert.strictEqual(voided.voided, true);
    assert.strictEqual(voided.void_reason, 'entered twice');
    assert.strictEqual(f.history.find((p) => p.id === 'p6').moved, true);
    assert.strictEqual(f.history.find((p) => p.id === 'p2').voided, false);
  });

  test('past due is the overdue figure the dashboard uses: net of live payments and moved credit, not the voided one', () => {
    const f = statementService.computeStatement(statementData(), { now });
    // ₦3,000,000 − (0.10 + 0.20 + 250,000), the voided ₦500,000 ignored
    assert.strictEqual(f.overdue_kobo, 274_999_970);
    assert.strictEqual(f.overdue_count, 1);
    const row = f.schedule.find((r) => r.installment_number === 2);
    assert.strictEqual(row.paid_kobo, 25_000_030);
    assert.strictEqual(row.outstanding_kobo, 274_999_970);
    assert.strictEqual(f.schedule.length, 2, 'the superseded plan is not part of the schedule');
    assert.strictEqual(f.has_restructure, true);
  });

  test('the balance never goes negative on an overpaid account', () => {
    const data = statementData();
    data.payments.push({ id: 'p9', schedule_id: 'n2', amount: 9_000_000, method: 'bank_transfer', paid_at: '2026-06-09T10:00:00Z', voided_at: null, reallocated_from_payment_id: null });
    assert.strictEqual(statementService.computeStatement(data, { now }).balance_kobo, 0);
  });

  test('the document dims voided rows, escapes buyer text, and words every due date with the cutoff', () => {
    const data = statementData();
    const f = statementService.computeStatement(data, { now });
    const html = statementService.buildStatementHtml({ reservation: data.reservation, figures: f, branding: { company_name: 'Acme <script>' }, today: '2026-07-01' });
    assert.ok(!html.includes('<b>Obi</b>') && html.includes('Ada &lt;b&gt;Obi&lt;/b&gt;'), 'buyer name must be escaped');
    assert.ok(!html.includes('<script>'), 'company name must be escaped');
    assert.ok(/<tr class="voided">[\s\S]*Voided — entered twice/.test(html));
    assert.ok(/<tr class="moved">/.test(html));
    assert.ok(html.includes('01 Jun 2026 by 6pm'));
    assert.ok(html.includes('₦7,000,000.30'), 'total paid printed to the kobo');
    assert.ok(!/\{\{[A-Z_]+\}\}/.test(html), 'an unfilled placeholder is left in the document');
    assert.ok(html.includes('STMT-ABCDEF12'));
  });

  test('the filename carries the buyer and the Lagos date and is safe in a header', () => {
    const name = statementService.statementFilename({ re_customers: { full_name: 'Ada /"Obi"' } }, '2026-07-01');
    assert.strictEqual(name, 'Statement - Ada Obi - 2026-07-01.pdf');
  });

  test('the portal statement route scopes to the token\'s own buyer and is rate-limited per buyer', () => {
    const src = readSrc('routes/portal.js');
    const route = src.slice(src.indexOf("router.get('/statement/:reservationId'"), src.indexOf('// FEATURE — payment pause'));
    assert.ok(/statementLimiter/.test(route));
    assert.ok(route.indexOf('assertOwnsReservation') < route.indexOf('generateStatement'));
    assert.ok(/customerId: req\.customer\.id/.test(route));
    assert.ok(/excludeCancelled: true/.test(route));
    assert.ok(!/req\.(params|body|query)\.customer/.test(route), 'a customer id must never come from the request');
  });

  test('the staff statement route needs payments.read AND financial.view and narrows a Sales Executive to their own book', () => {
    const src = readSrc('routes/reservations.js');
    const route = src.slice(src.indexOf("router.get('/:id/statement'"), src.indexOf("router.get('/:id/restructure'"));
    assert.ok(/requirePermission\('payments\.read'\)/.test(route));
    assert.ok(/can\(req, 'financial\.view'\)/.test(route));
    assert.ok(/isOwnRecordsOnly\(req\.orgRole\)/.test(route) && /salesRepIdsFor\(req\)/.test(route));
    assert.ok(!/sales_rep_id\s*=\s*req\.userId|\.eq\('sales_rep_id', req\.userId\)/.test(route), 'must go through salesRepIdsFor, never the user id');
    // and the permission matrix says what the route says
    assert.ok(!canAccess('documentation', 'payments.read'));
    assert.ok(!canAccess('documentation', 'financial.view'));
    assert.ok(canAccess('sales_rep', 'payments.read') && canAccess('collections', 'financial.view'));
  });

  test('the statement is not a stored document: no new doc_type and nothing written to storage', () => {
    const src = readSrc('services/statementService.js');
    assert.ok(!/uploadPdf|uploadPrivateMedia|\.insert\(|\.upsert\(|\.update\(/.test(src.replace(/\/\/.*$/gm, '')));
    assert.ok(!/statement/.test(nodeFs.readFileSync(path.join(__dirname, '..', 'routes', 'documents.js'), 'utf8').match(/const DOC_TYPES = \[[^\]]*\]/)[0]));
  });

  test('the service worker was bumped for this frontend change', () => {
    // v12 was the statement-of-account batch; v13 is the payment-review badge
    // and the localhost-API change (config.js, realestate.js, screens.js, css).
    assertShellCacheAtLeast();
  });
}

// ── Buyer portal gaps batch, part 2 ───────────────────────────────────────
// Items 3 (contact changes through the approval queue), 4 (ask for a new link),
// 5 (snagging on a unit with no handover checklist), and the four quick fixes.
async function runPortalGapsBatchTwoTests() {
  const nodeFs = require('fs');
  const { supabaseRaw } = require('../middleware/orgContext');
  const contactChange = require('../services/contactChangeService');
  const linkRequests = require('../services/portalLinkRequestService');
  const handover = require('../services/handoverService');
  const approvalService = require('../services/approvalService');
  const paystack = require('../services/paystackService');
  const pushService = require('../services/pushService');
  const notifyService = require('../services/notificationService');
  const satisfactionSurvey = require('../services/satisfactionSurveyService');
  const { canAccess, BRANCH_MANAGER_NEVER } = require('../services/permissions');
  const readFrontend = (name) => nodeFs.readFileSync(path.join(__dirname, '..', '..', 'frontend', name), 'utf8');
  const readSrc = (name) => nodeFs.readFileSync(path.join(__dirname, '..', name), 'utf8');
  const stripComments = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

  // A recording fake for both clients. handlers[table](call) → { data, error };
  // call = { table, op: 'select'|'insert'|'update'|'delete', values, select, filters }.
  function recording(handlers) {
    const log = [];
    const make = (table) => {
      const call = { table, op: 'select', values: null, select: '', filters: [] };
      const result = () => {
        log.push(call);
        const h = handlers[table];
        if (!h) throw new Error(`unexpected table in test stub: ${table}`);
        const r = h(call, log);
        return Promise.resolve(r === undefined ? { data: null, error: null } : r);
      };
      const builder = {
        select: (cols) => { call.select += String(cols || '*'); return builder; },
        insert: (v) => { call.op = 'insert'; call.values = v; return builder; },
        update: (v) => { call.op = 'update'; call.values = v; return builder; },
        delete: () => { call.op = 'delete'; return builder; },
        eq: (c, v) => { call.filters.push([c, v]); return builder; },
        neq: () => builder, in: () => builder, is: () => builder, not: () => builder, gte: () => builder,
        order: () => builder, limit: () => builder,
        single: () => result(), maybeSingle: () => result(),
        then: (resolve, reject) => result().then(resolve, reject),
      };
      return builder;
    };
    const originals = [supabaseAdmin.from, supabaseRaw.from];
    supabaseAdmin.from = make;
    supabaseRaw.from = make;
    return { log, restore: () => { supabaseAdmin.from = originals[0]; supabaseRaw.from = originals[1]; } };
  }
  async function withDb(handlers, fn) {
    const db = recording(handlers);
    try { return await fn(db.log); } finally { db.restore(); }
  }
  const inserted = (log, table) => log.filter((c) => c.table === table && c.op === 'insert').map((c) => c.values);
  const updated = (log, table) => log.filter((c) => c.table === table && c.op === 'update').map((c) => c.values);
  const rejects = async (promise, statusCode, code) => {
    try { await promise; } catch (err) {
      assert.strictEqual(err.statusCode, statusCode, `expected ${statusCode}, got ${err.statusCode}: ${err.message}`);
      if (code) assert.strictEqual(err.code, code);
      return err;
    }
    return assert.fail(`expected a ${statusCode} refusal`);
  };

  const buyer = { id: 'cccccccc-1111-4111-8111-111111111111', organization_id: 'org-1', full_name: 'Ada Buyer', email: 'ada@example.com', phone: '+2348030000000' };
  const staffReq = { orgId: 'org-1', userId: 'user-1', user: { email: 'owner@example.com' }, headers: {}, ip: '127.0.0.1' };

  // ── Item 3 — contact changes through the approval queue ────────────────
  section('Buyer portal — contact changes go through the approval queue (item 3)');

  test('phone and email are normalised, and what cannot be a phone or an email is refused', () => {
    assert.strictEqual(contactChange.normaliseEmail('  Ada@Example.COM '), 'ada@example.com');
    assert.strictEqual(contactChange.normaliseEmail('not-an-email'), null);
    assert.strictEqual(contactChange.normaliseEmail('a@b'), null);
    assert.strictEqual(contactChange.normaliseEmail(''), null);
    assert.strictEqual(contactChange.normalisePhone('0803 123 4567'), '+2348031234567');
    assert.strictEqual(contactChange.normalisePhone('+234 803 123 4567'), '+2348031234567');
    assert.strictEqual(contactChange.normalisePhone('+44 7700 900123'), '+447700900123');
    assert.strictEqual(contactChange.normalisePhone('call me'), null);
    assert.strictEqual(contactChange.normalisePhone('123'), null);
  });

  test('only the owner and sales director may decide one; no branch manager ever can', () => {
    assert.ok(canAccess('owner', 'contacts.review') && canAccess('sales_director', 'contacts.review'));
    for (const role of ['sales_rep', 'collections', 'documentation', 'branch_manager']) {
      assert.ok(!canAccess(role, 'contacts.review'), role);
    }
    assert.ok(BRANCH_MANAGER_NEVER.has('contacts.review'));
    assert.strictEqual(approvalService.REQUEST_TYPE_PERMISSION.contact_change, 'contacts.review');
    assert.strictEqual(approvalService.APPROVER_ROLE_BY_TYPE.contact_change, 'sales_director');
  });

  await testAsync('a request must say something, say something valid, and change something', async () => {
    await rejects(contactChange.requestChange(buyer, {}), 400);
    await rejects(contactChange.requestChange(buyer, { email: 'nope' }), 400);
    await rejects(contactChange.requestChange(buyer, { phone: 'abc' }), 400);
    await rejects(contactChange.requestChange(buyer, { email: 'ADA@example.com' }), 400); // already on file
    await rejects(contactChange.requestChange(buyer, { phone: '0803 000 0000' }), 400);   // already on file, other format
  });

  await testAsync('an erased or anonymised buyer cannot ask', async () => {
    await rejects(contactChange.requestChange({ ...buyer, anonymised_at: '2026-01-01' }, { email: 'x@example.com' }), 409);
    await rejects(contactChange.requestChange({ ...buyer, erasure_partial_at: '2026-01-01' }, { email: 'x@example.com' }), 409);
  });

  await testAsync('a request is recorded with its payload, and neither value reaches the audit log', async () => {
    const original = pushService.notifyByRole;
    pushService.notifyByRole = async () => ({});
    try {
      await withDb({
        re_approval_requests: (c) => (c.op === 'insert'
          ? { data: { id: 'req-1', requested_at: '2026-12-09T10:00:00Z', ...c.values }, error: null } : { data: null }),
        re_audit_log: () => ({ data: null, error: null }),
      }, async (log) => {
        const out = await contactChange.requestChange(buyer, { email: 'New.Ada@Example.com', phone: '0803 999 8888' });
        assert.deepStrictEqual(out.fields.slice().sort(), ['email', 'phone']);
        const [row] = inserted(log, 're_approval_requests');
        assert.strictEqual(row.request_type, 'contact_change');
        assert.strictEqual(row.entity_type, 'contact_change');
        assert.deepStrictEqual(row.payload, { email: 'new.ada@example.com', phone: '+2348039998888' });
        const audit = JSON.stringify(inserted(log, 're_audit_log'));
        assert.ok(audit.includes('contact_change.requested'));
        assert.ok(!/new\.ada|8039998888|ada@example|Ada Buyer/i.test(audit), 'the audit entry names no value and no person: ' + audit);
      });
    } finally { pushService.notifyByRole = original; }
  });

  await testAsync('a second request while one is pending is a plain 409, not a 500', async () => {
    await withDb({ re_approval_requests: () => ({ data: null, error: { code: '23505', message: 'dup' } }) }, async () => {
      await rejects(contactChange.requestChange(buyer, { email: 'other@example.com' }), 409);
    });
  });

  await testAsync('a database without migration 103 answers 503 to the buyer, not a stack trace', async () => {
    await withDb({ re_approval_requests: () => ({ data: null, error: { code: '23514', message: 'check' } }) }, async () => {
      await rejects(contactChange.requestChange(buyer, { email: 'other@example.com' }), 503, 'CONTACT_CHANGE_UNAVAILABLE');
    });
  });

  const pendingRow = { id: 'req-1', entity_id: buyer.id, current_approver_role: 'sales_director', payload: { email: 'new@example.com', phone: '+2348039998888' } };

  await testAsync('approving writes the new details to the buyer, strips the payload, and audits field names only', async () => {
    await withDb({
      re_approval_requests: (c) => (c.op === 'update' && c.values.status ? { data: { id: 'req-1' }, error: null } : { data: null, error: null }),
      re_customers: (c) => (c.op === 'select' ? { data: { id: buyer.id }, error: null } : { data: null, error: null }),
      re_audit_log: () => ({ data: null, error: null }),
    }, async (log) => {
      const out = await contactChange.decide(staffReq, pendingRow, { approve: true, reason: '' });
      assert.strictEqual(out.status, 'approved');
      assert.deepStrictEqual(updated(log, 're_customers'), [{ email: 'new@example.com', phone: '+2348039998888' }]);
      assert.ok(updated(log, 're_approval_requests').some((v) => v.payload && JSON.stringify(v.payload) === '{"fields":["email","phone"]}'));
      const audit = JSON.stringify(inserted(log, 're_audit_log'));
      assert.ok(!/new@example|8039998888/.test(audit), audit);
    });
  });

  await testAsync('rejecting changes nothing on the buyer, drops the proposed values, and keeps the reason for the buyer', async () => {
    await withDb({
      re_approval_requests: (c) => (c.op === 'update' && c.values.status ? { data: { id: 'req-1' }, error: null } : { data: null, error: null }),
      re_customers: () => { throw new Error('the buyer record must not be touched'); },
      re_audit_log: () => ({ data: null, error: null }),
    }, async (log) => {
      const out = await contactChange.decide(staffReq, pendingRow, { approve: false, reason: 'Could not reach you' });
      assert.strictEqual(out.status, 'rejected');
      assert.ok(updated(log, 're_approval_requests').some((v) => v.rejection_reason === 'Could not reach you'));
      assert.ok(updated(log, 're_approval_requests').some((v) => JSON.stringify(v.payload) === '{"fields":["email","phone"]}'));
    });
  });

  await testAsync('two approvers cannot both decide: the loser gets a 409 and nothing is written', async () => {
    await withDb({
      re_approval_requests: () => ({ data: null, error: null }), // the claim matched no pending row
      re_customers: () => { throw new Error('must not be reached'); },
    }, async () => {
      await rejects(contactChange.decide(staffReq, pendingRow, { approve: true }), 409);
    });
  });

  await testAsync('approving for a buyer who was erased meanwhile is refused and the request is put back', async () => {
    await withDb({
      re_approval_requests: (c) => (c.op === 'update' && c.values.status === 'approved' ? { data: { id: 'req-1' }, error: null } : { data: null, error: null }),
      re_customers: (c) => {
        if (c.op !== 'select') throw new Error('no write');
        return { data: { id: buyer.id, anonymised_at: '2026-01-01' }, error: null };
      },
    }, async (log) => {
      await rejects(contactChange.decide(staffReq, pendingRow, { approve: true }), 409);
      assert.ok(updated(log, 're_approval_requests').some((v) => v.status === 'pending'), 'put back to pending');
    });
  });

  await testAsync('the queue shows an approver what is on file now beside the proposal, and nobody else the values', async () => {
    await withDb({ re_customers: () => ({ data: [{ id: buyer.id, full_name: 'Ada Buyer', email: 'ada@example.com', phone: '+2348030000000' }], error: null }) }, async () => {
      const rows = await contactChange.enrichPending('org-1', [
        { id: 'r1', request_type: 'contact_change', entity_id: buyer.id, payload: { email: 'new@example.com' } },
        { id: 'r2', request_type: 'hardship', entity_id: 'x' },
      ]);
      assert.deepStrictEqual(rows[0].contact_change.changes, [{ field: 'email', current: 'ada@example.com', proposed: 'new@example.com' }]);
      assert.ok(!('payload' in rows[0]));
      assert.strictEqual(rows[1].id, 'r2');
    });
    const route = stripComments(readSrc('routes/approvals.js'));
    assert.ok(/can\(req, 'contacts\.review'\)/.test(route));
    assert.ok(/r\.request_type === 'contact_change' \? \{ \.\.\.r, payload: undefined \}/.test(route), 'the payload is withheld from everyone else');
    assert.ok(/row\.request_type === 'contact_change'[\s\S]*contactChange\.decide/.test(route));
  });

  await testAsync('erasing a buyer first discards a pending change, so no typed number outlives it', async () => {
    await withDb({
      re_approval_requests: (c) => {
        if (c.op === 'select') return { data: [{ id: 'r1', payload: { email: 'new@example.com' } }], error: null };
        return c.values.status === 'rejected' ? { data: [{ id: 'r1' }], error: null } : { data: null, error: null };
      },
    }, async (log) => {
      const closed = await contactChange.discardPendingFor('org-1', buyer.id);
      assert.strictEqual(closed, 1);
      assert.ok(updated(log, 're_approval_requests').some((v) => JSON.stringify(v.payload) === '{"fields":["email"]}'));
    });
    assert.ok(/contactChange\.discardPendingFor\(req\.orgId, customerId\)/.test(readSrc('services/erasureService.js')));
  });

  test('the portal reports the request on /me, rate-limits it, and the page draws the card', () => {
    const route = stripComments(readSrc('routes/portal.js'));
    assert.ok(/account\.contact_change = await contactChange\.statusForBuyer\(req\.customer\)/.test(route));
    assert.ok(/router\.post\('\/contact-change', contactChangeLimiter/.test(route));
    assert.ok(/CONTACT_CHANGE_UNAVAILABLE[\s\S]{0,80}res\.status\(503\)|res\.status\(503\)[\s\S]{0,120}e\.message/.test(route), 'the migration-missing sentence is answered inline, not hidden by errorHandler');
    const page = readFrontend('portal.js');
    assert.ok(/id="contact-card"/.test(page) && /type="email"/.test(page) && /type="tel"/.test(page));
    assert.ok(/'\/contact-change'/.test(page));
    assert.ok(/contactCard\(account\) \+\s*privacyCard\(account\)/.test(page));
    const screens = readFrontend('screens.js');
    assert.ok(/contact_change: 'contacts\.review'/.test(screens) && /contactChangeDetailHtml\(r\)/.test(screens));
  });

  // ── Item 4 — ask for a new link ────────────────────────────────────────
  section('Buyer portal — asking for a new link (item 4)');

  const mint = (claims, opts = {}, secret = env.jwt.secret) =>
    jwt.sign({ cid: buyer.id, org: 'org-1', v: 0, ...claims }, secret, { algorithm: 'HS256', audience: 're-portal', ...opts });
  const expiredToken = mint({}, { expiresIn: -60 });

  test('an expired link still identifies its buyer; anything else identifies nobody', () => {
    assert.strictEqual(linkRequests.readOldLink(expiredToken).cid, buyer.id);
    assert.strictEqual(linkRequests.readOldLink(mint({}, { expiresIn: '1h' })).cid, buyer.id);
    assert.strictEqual(linkRequests.readOldLink(mint({}, { expiresIn: '1h' }, 'x'.repeat(40))), null, 'forged signature');
    assert.strictEqual(linkRequests.readOldLink(jwt.sign({ sub: 'u', cid: buyer.id, org: 'org-1' }, env.jwt.secret, { algorithm: 'HS256' })), null, 'a staff token has no portal audience');
    assert.strictEqual(linkRequests.readOldLink(jwt.sign({ cid: buyer.id, org: 'org-1' }, '', { algorithm: 'none' })), null, 'alg none');
    assert.strictEqual(linkRequests.readOldLink('garbage'), null);
    assert.strictEqual(linkRequests.readOldLink(''), null);
  });

  const customerRow = { id: buyer.id, organization_id: 'org-1', full_name: 'Ada Buyer', phone: '+2348030000000', portal_token_version: 3, anonymised_at: null, erasure_partial_at: null };
  const linkTables = (over = {}) => ({
    re_customers: () => ({ data: customerRow, error: null }),
    re_tasks: (c) => (c.op === 'insert' ? { data: { id: 'task-1' }, error: null } : { data: [], error: null }),
    re_reservations: () => ({ data: null, error: null }),
    re_audit_log: () => ({ data: null, error: null }),
    teams: () => ({ data: { owner_id: 'owner-1' }, error: null }),
    users: () => ({ data: { id: 'owner-1', email: 'owner@example.com' }, error: null }),
    ...over,
  });

  await testAsync('a genuine expired link files one task, pushes, emails the owner and audits without a name', async () => {
    const origPush = pushService.notifyByRole; const origMail = notifyService.sendEmail;
    const pushes = []; const mails = [];
    pushService.notifyByRole = async (...a) => { pushes.push(a); return {}; };
    notifyService.sendEmail = async (m) => { mails.push(m); return { status: 'sent' }; };
    try {
      await withDb(linkTables(), async (log) => {
        const out = await linkRequests.handle(expiredToken);
        assert.strictEqual(out.filed, true);
        const [task] = inserted(log, 're_tasks');
        assert.ok(task.title.startsWith('Portal link requested — Ada Buyer (#cccccccc)'));
        assert.strictEqual(task.source, 'ai');
        assert.ok(/had been revoked/.test(task.notes), 'token version 0 vs 3 reads as revoked');
        assert.ok(!/Ada Buyer/.test(JSON.stringify(inserted(log, 're_audit_log'))));
        assert.strictEqual(pushes.length, 1);
        assert.deepStrictEqual(pushes[0][1], ['owner', 'sales_director']);
        assert.strictEqual(mails.length, 1);
        assert.strictEqual(mails[0].to, 'owner@example.com');
      });
    } finally { pushService.notifyByRole = origPush; notifyService.sendEmail = origMail; }
  });

  await testAsync('a failing email never fails the request', async () => {
    const origPush = pushService.notifyByRole; const origMail = notifyService.sendEmail;
    pushService.notifyByRole = async () => { throw new Error('push down'); };
    notifyService.sendEmail = async () => { throw new Error('resend sandbox'); };
    try {
      await withDb(linkTables(), async () => {
        const out = await linkRequests.handle(expiredToken);
        assert.strictEqual(out.filed, true);
      });
    } finally { pushService.notifyByRole = origPush; notifyService.sendEmail = origMail; }
  });

  await testAsync('nothing is filed for a forged token, an unknown buyer, an erased buyer, or a buyer who already asked today', async () => {
    await withDb(linkTables(), async (log) => {
      assert.strictEqual((await linkRequests.handle('garbage')).filed, false);
      assert.strictEqual((await linkRequests.handle(mint({}, { expiresIn: -1 }, 'y'.repeat(40)))).filed, false);
      assert.strictEqual(inserted(log, 're_tasks').length, 0);
    });
    await withDb(linkTables({ re_customers: () => ({ data: null, error: null }) }), async (log) => {
      assert.strictEqual((await linkRequests.handle(expiredToken)).filed, false);
      assert.strictEqual(inserted(log, 're_tasks').length, 0);
    });
    await withDb(linkTables({ re_customers: () => ({ data: { ...customerRow, anonymised_at: '2026-01-01' }, error: null }) }), async (log) => {
      assert.strictEqual((await linkRequests.handle(expiredToken)).filed, false);
      assert.strictEqual(inserted(log, 're_tasks').length, 0);
    });
    await withDb(linkTables({ re_tasks: (c) => (c.op === 'select' ? { data: [{ id: 'old' }], error: null } : { data: { id: 'x' } }) }), async (log) => {
      assert.strictEqual((await linkRequests.handle(expiredToken)).why, 'cooldown');
      assert.strictEqual(inserted(log, 're_tasks').length, 0);
    });
    await withDb(linkTables({ re_tasks: (c) => (c.op === 'insert' ? { data: null, error: { code: '23505', message: 'dup' } } : { data: [], error: null }) }), async () => {
      assert.strictEqual((await linkRequests.handle(expiredToken)).why, 'already_open');
    });
  });

  await testAsync('handle() never throws, even when the database does', async () => {
    await withDb(linkTables({ re_customers: () => { throw new Error('db down'); } }), async () => {
      const warn = console.warn; console.warn = () => {};
      try {
        const out = await linkRequests.handle(expiredToken);
        assert.strictEqual(out.filed, false);
      } finally { console.warn = warn; }
    });
  });

  await testAsync('the route answers 202 with the same body for a real link, a forged one and garbage, and is reachable without a link', async () => {
    const express = require('express');
    const portalRouter = require('../routes/portal');
    const app = express();
    app.use(express.json());
    app.use('/api/portal', portalRouter);
    const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
    const original = linkRequests.handle;
    linkRequests.handle = async () => ({ filed: false });
    try {
      const base = `http://127.0.0.1:${server.address().port}/api/portal`;
      const ask = async (token) => {
        const res = await fetch(`${base}/request-link`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: '{}' });
        return { status: res.status, body: await res.json() };
      };
      const real = await ask(expiredToken);
      const forged = await ask(mint({}, {}, 'z'.repeat(40)));
      const junk = await ask('garbage');
      assert.strictEqual(real.status, 202);
      assert.deepStrictEqual(real, forged);
      assert.deepStrictEqual(real, junk);
      // and it is the only unauthenticated route: another one still demands a link
      const me = await fetch(`${base}/me`);
      assert.strictEqual(me.status, 401);
    } finally { linkRequests.handle = original; await new Promise((r) => server.close(r)); }
  });

  test('request-link is registered before portalAuth, is rate-limited per IP, and answers before it works', () => {
    const route = readSrc('routes/portal.js');
    const at = route.indexOf("router.post('/request-link'");
    const gate = route.indexOf('router.use(portalAuth);');
    assert.ok(at > 0 && gate > at, 'must sit above the auth gate');
    assert.ok(/linkRequestLimiter/.test(route.slice(at - 600, at + 200)));
    const body = route.slice(at, gate);
    assert.ok(body.indexOf('res.status(202)') < body.indexOf('linkRequests.handle('), 'the answer is sent before any work');
    const page = readFrontend('portal.js');
    assert.ok(/expired\|revoked/.test(page) && /Ask for a new link/.test(page) && /\/portal\/request-link/.test(page));
  });

  // ── Item 5 — snagging on a unit with no handover checklist ─────────────
  section('Buyer portal — snagging without a checklist, and what it can never trigger (item 5)');

  const completedRes = { id: 'res-1', status: 'completed', property_type: 'outright' };
  function snagTables({ reservation = completedRes, rep = null, existing = null } = {}) {
    let checklist = existing;
    return {
      re_handover_checklists: (c) => {
        if (c.op === 'insert') { checklist = { id: 'chk-1', ...c.values, status: 'pending' }; return { data: null, error: null }; }
        return { data: checklist, error: null };
      },
      re_snagging_items: (c) => (c.op === 'insert' ? { data: { id: 'snag-1', ...c.values, photo_url: null }, error: null } : { data: [], error: null }),
      re_reservations: (c) => (c.select.includes('property_type') ? { data: reservation, error: null }
        : { data: rep ? { re_sales_reps: { users: rep } } : null, error: null }),
      re_tasks: () => ({ data: { id: 't' }, error: null }),
      re_audit_log: () => ({ data: null, error: null }),
    };
  }

  await testAsync('a buyer on a completed unit with no checklist opens one, owned by nobody, and staff get a task', async () => {
    await withDb(snagTables(), async (log) => {
      const snag = await handover.logSnag(buyer, 'res-1', { description: 'Cracked tile in the kitchen' });
      assert.strictEqual(snag.id, 'snag-1');
      const [checklist] = inserted(log, 're_handover_checklists');
      assert.strictEqual(checklist.created_by, null, 'created_by is the marker of a buyer-opened checklist');
      const [task] = inserted(log, 're_tasks');
      assert.strictEqual(task.assigned_to, null);
      assert.ok(/take it over/.test(task.notes));
      const opened = inserted(log, 're_audit_log').filter((a) => a.action === 'handover.checklist_opened_by_buyer');
      assert.strictEqual(opened.length, 1);
      assert.ok(!/Ada Buyer/.test(JSON.stringify(opened)));
    });
  });

  await testAsync('the task goes to the buyer\'s rep when there is one', async () => {
    await withDb(snagTables({ rep: { id: 'rep-user', email: 'rep@example.com' } }), async (log) => {
      await handover.logSnag(buyer, 'res-1', { description: 'Door does not close' });
      assert.strictEqual(inserted(log, 're_tasks')[0].assigned_to, 'rep-user');
    });
  });

  await testAsync('a unit that is not completed, or is a rental, cannot open a checklist', async () => {
    for (const reservation of [{ id: 'res-1', status: 'confirmed', property_type: 'off_plan' }, { id: 'res-1', status: 'completed', property_type: 'rental' }, null]) {
      await withDb(snagTables({ reservation }), async (log) => {
        await rejects(handover.logSnag(buyer, 'res-1', { description: 'x' }), 409, 'HANDOVER_NOT_OPEN');
        assert.strictEqual(inserted(log, 're_handover_checklists').length, 0);
        assert.strictEqual(inserted(log, 're_snagging_items').length, 0);
      });
    }
  });

  await testAsync('a buyer-opened checklist stops taking new reports at the cap', async () => {
    const open = Array.from({ length: handover.MAX_OPEN_BUYER_SNAGS }, (_, i) => ({ id: `s${i}`, status: 'open' }));
    const tables = snagTables({ existing: { id: 'chk-1', created_by: null, status: 'pending' } });
    tables.re_snagging_items = (c) => (c.op === 'insert' ? { data: { id: 'n' } } : { data: open, error: null });
    await withDb(tables, async (log) => {
      await rejects(handover.logSnag(buyer, 'res-1', { description: 'one more' }), 409, 'SNAG_LIMIT');
      assert.strictEqual(inserted(log, 're_snagging_items').length, 0);
    });
  });

  // THE REQUIRED TEST: while created_by is null, none of the three consequences of
  // a real handover can happen.
  const certificateSelect = (c) => c.table === 're_handover_checklists' && /re_reservations\(/.test(c.select);
  const snagFixedTables = (checklistRow) => ({
    re_snagging_items: (c) => {
      if (c.op !== 'select') return { data: { id: 'snag-1', status: 'fixed' }, error: null };
      return c.select === 'checklist_id' ? { data: { checklist_id: 'chk-1' } } : { data: [{ status: 'fixed' }] };
    },
    re_handover_checklists: () => ({ data: checklistRow, error: null }),
    re_audit_log: () => ({ data: null, error: null }),
  });

  await testAsync('while created_by is null: fixing every snag generates no certificate and no sign-off', async () => {
    const tables = snagFixedTables({ id: 'chk-1', created_by: null, status: 'pending' });
    tables.re_documents = () => { throw new Error('a certificate document must not be created'); };
    await withDb(tables, async (log) => {
      await handover.updateSnag(staffReq, 'snag-1', { status: 'fixed' });
      assert.ok(!log.some(certificateSelect), 'generateHandoverCertificate was never entered');
      assert.strictEqual(inserted(log, 're_documents').length, 0);
      assert.ok(!updated(log, 're_handover_checklists').some((v) => v.status === 'signed_off'));
    });
  });

  await testAsync('while created_by is null: the certificate function itself refuses, as a second line of defence', async () => {
    await withDb({
      re_handover_checklists: () => ({ data: { id: 'chk-1', reservation_id: 'res-1', created_by: null }, error: null }),
      re_documents: () => { throw new Error('must not insert'); },
    }, async (log) => {
      await rejects(handover.generateHandoverCertificate('org-1', 'chk-1'), 409, 'HANDOVER_NOT_TAKEN_OVER');
      assert.strictEqual(updated(log, 're_handover_checklists').length, 0);
    });
  });

  await testAsync('while created_by is null: signing off is refused, so no survey is sent and nothing is written', async () => {
    const original = satisfactionSurvey.sendForHandover;
    let surveys = 0;
    satisfactionSurvey.sendForHandover = async () => { surveys += 1; };
    try {
      await withDb({
        re_handover_checklists: () => ({ data: { id: 'chk-1', reservation_id: 'res-1', created_by: null, status: 'resolved' }, error: null }),
        re_audit_log: () => ({ data: null, error: null }),
      }, async (log) => {
        await rejects(handover.updateChecklist(staffReq, 'chk-1', { status: 'signed_off' }), 409, 'HANDOVER_NOT_TAKEN_OVER');
        assert.strictEqual(updated(log, 're_handover_checklists').length, 0);
        assert.strictEqual(surveys, 0);
      });
    } finally { satisfactionSurvey.sendForHandover = original; }
  });

  await testAsync('staff can still edit a buyer-opened checklist short of sign-off, and taking it over sets created_by', async () => {
    await withDb({
      re_handover_checklists: (c) => (c.op === 'update'
        ? { data: { id: 'chk-1', reservation_id: 'res-1', ...c.values }, error: null }
        : { data: { id: 'chk-1', reservation_id: 'res-1', created_by: null, status: 'pending' }, error: null }),
      re_audit_log: () => ({ data: null, error: null }),
    }, async (log) => {
      await handover.updateChecklist(staffReq, 'chk-1', { keys_handed: true });
      assert.deepStrictEqual(updated(log, 're_handover_checklists')[0], { keys_handed: true });
      await handover.updateChecklist(staffReq, 'chk-1', { adopt: true });
      assert.strictEqual(updated(log, 're_handover_checklists')[1].created_by, 'user-1');
    });
  });

  await testAsync('a staff-created checklist is unaffected: the last fixed snag still reaches the certificate', async () => {
    await withDb(snagFixedTables({ id: 'chk-1', created_by: 'staff-1', status: 'pending' }), async (log) => {
      const warn = console.warn; console.warn = () => {};
      try { await handover.updateSnag(staffReq, 'snag-1', { status: 'fixed' }); } finally { console.warn = warn; }
      assert.ok(log.some(certificateSelect), 'generation was attempted');
    });
  });

  await testAsync('the portal shows the Handover tab for a completed non-rental unit with no checklist, and for nothing else', async () => {
    const original = supabaseAdmin.from;
    const load = async (reservation) => {
      const tables = {
        re_reservations: { data: [{ id: 'res-1', reserved_at: '2026-01-01', re_units: { unit_number: 'A1', re_projects: { name: 'E', location: null } }, re_installment_plans: [], ...reservation }], error: null },
        re_org_settings: { data: null }, re_documents: { data: [] }, re_payments: { data: [] }, re_customers: { data: null, error: null },
        re_hardship_requests: { data: [] }, re_milestones: { data: [] }, re_construction_milestones: { data: [] },
        re_handover_checklists: { data: [] }, re_snagging_items: { data: [] },
      };
      supabaseAdmin.from = (t) => {
        const cfg = tables[t];
        if (!cfg) throw new Error('unexpected ' + t);
        const b = { select: () => b, eq: () => b, neq: () => b, in: () => b, is: () => b, order: () => b, update: () => b, maybeSingle: async () => cfg, then: (a, r) => Promise.resolve(cfg).then(a, r) };
        return b;
      };
      try { return (await portal.loadPortalAccount(buyer)).reservations[0].handover; } finally { supabaseAdmin.from = original; }
    };
    assert.deepStrictEqual(await load({ status: 'completed', property_type: 'outright' }), { id: null, status: 'pending', keys_handed: false, handover_date: null, snagging_items: [] });
    assert.strictEqual(await load({ status: 'completed', property_type: 'rental' }), null);
    assert.strictEqual(await load({ status: 'confirmed', property_type: 'off_plan' }), null);
  });

  test('the snag route is rate-limited, and the staff modal offers the take-over', () => {
    assert.ok(/router\.post\('\/handover\/:reservationId\/snag', snagLimiter/.test(readSrc('routes/portal.js')));
    const screens = readFrontend('screens.js');
    assert.ok(/!checklist\.created_by/.test(screens) && /data-handover-adopt/.test(screens) && /adopt: true/.test(screens));
  });

  // ── The four quick fixes ───────────────────────────────────────────────
  section('Quick fixes — staff payment link, customer audit, kobo totals');

  test('staff see a sentence for each Paystack failure, and unknown errors pass through untouched', () => {
    const f = (code) => paystack.staffPaymentLinkFailure({ code });
    assert.strictEqual(f('PAYSTACK_NOT_CONFIGURED').status, 503);
    assert.ok(/Settings → Payments/.test(f('PAYSTACK_NOT_CONFIGURED').message));
    assert.strictEqual(f('PAYSTACK_UNREACHABLE').status, 503);
    assert.strictEqual(f('PAYSTACK_REJECTED').status, 502);
    assert.strictEqual(f('PAYSTACK_KEY_UNREADABLE').status, 503);
    assert.strictEqual(f('SOMETHING_ELSE'), null);
    assert.strictEqual(paystack.staffPaymentLinkFailure(new Error('boom')), null);
    assert.ok(/staffPaymentLinkFailure\(/.test(readSrc('routes/payments.js')));
  });

  test('PATCH /customers/:id writes an audit entry that lists field names and never a value', () => {
    const route = stripComments(readSrc('routes/customers.js'));
    const at = route.indexOf("action: 'customer.updated'");
    assert.ok(at > 0, 'audit entry exists');
    const call = route.slice(at, at + 400);
    assert.ok(/metadata:\s*\{\s*fields\b/.test(call), call);
    assert.ok(!/\.\.\.patch|patch\b[^;]*\}\)|old[A-Z_]|previous/.test(call.split('metadata')[1] || ''), call);
  });

  await testAsync('the portal\'s paid and balance figures are summed in kobo, so 0.1 + 0.2 is exactly 0.3', async () => {
    const tables = {
      re_reservations: { data: [{ id: 'res-1', status: 'active', reserved_at: '2026-01-01', property_type: 'off_plan', re_units: { unit_number: 'A1', re_projects: { name: 'E', location: null } },
        re_installment_plans: [{ id: 'p1', status: 'active', total_amount: 0.3, original_total_amount: null, number_of_installments: 2, frequency: 'monthly', start_date: '2026-01-01',
          re_installment_schedule: [
            { id: 's1', installment_number: 1, due_date: '2026-01-01', amount_due: 0.1, status: 'paid', paid_at: '2026-01-01T09:00:00Z' },
            { id: 's2', installment_number: 2, due_date: '2026-02-01', amount_due: 0.2, status: 'paid', paid_at: '2026-02-01T09:00:00Z' },
          ] }] }], error: null },
      re_org_settings: { data: null }, re_documents: { data: [] },
      re_payments: { data: [
        { id: 'a', amount: 0.1, voided_at: null, reallocated_from_payment_id: null, reservation_id: 'res-1', schedule_id: 's1' },
        { id: 'b', amount: 0.2, voided_at: null, reallocated_from_payment_id: null, reservation_id: 'res-1', schedule_id: 's2' },
      ] },
      re_customers: { data: null, error: null }, re_hardship_requests: { data: [] }, re_milestones: { data: [] }, re_construction_milestones: { data: [] },
    };
    const original = supabaseAdmin.from;
    supabaseAdmin.from = (t) => {
      const cfg = tables[t];
      if (!cfg) throw new Error('unexpected ' + t);
      const b = { select: () => b, eq: () => b, neq: () => b, in: () => b, is: () => b, order: () => b, update: () => b, maybeSingle: async () => cfg, then: (a, r) => Promise.resolve(cfg).then(a, r) };
      return b;
    };
    try {
      const account = await portal.loadPortalAccount(buyer);
      assert.strictEqual(account.summary.total_paid, 0.3);
      assert.strictEqual(account.summary.balance, 0);
    } finally { supabaseAdmin.from = original; }
    const src = stripComments(readSrc('services/portalService.js'));
    assert.ok(/toKobo/.test(src) && /toNaira/.test(src));
  });
}

// ── Escrow-held funds and the forecast ────────────────────────────────────
// Held money is shown separately ("In escrow") and is not an expected collection
// until released. Overdue, the statement and the portal are untouched.
async function runEscrowForecastTests() {
  section('Escrow-held funds — excluded from expected, shown separately, never double-counted');
  const nodeFs = require('fs');
  const Module = require('module');
  const fc = require('../services/forecastService');
  const escrow = require('../services/escrowService');
  const { supabaseAdmin } = require('../middleware/orgContext');
  const NOW = new Date('2026-12-09T10:00:00Z');
  const M = 1_000_000;

  // One buyer, schedule-only mode (no model data), so every number is exact:
  //   s0  ₦1,000,000 due 4 Dec, PAID 4 Dec   → this month's collected cash
  //   s1  ₦1,000,000 due 20 Dec, pending     → expected this month, in full
  //   s2  ₦1,000,000 due 20 Jan, pending
  //   sx  ₦250,000   due 1 Nov, overdue      → the overdue stock
  const book = (holdings = [], { payments } = {}) => ({
    reservations: [{
      id: 'r1', status: 'confirmed', customer_id: 'c1', sales_rep_id: 'rep-1', project_id: 'pA',
      default_risk_score: null, escalation_stage: 'none',
      plans: [{ id: 'pl1', status: 'active', schedule: [
        { id: 's0', due_date: '2026-12-04', amount_due: M, status: 'paid', paid_at: '2026-12-04T09:00:00Z' },
        { id: 's1', due_date: '2026-12-20', amount_due: M, status: 'pending', paid_at: null },
        { id: 's2', due_date: '2027-01-20', amount_due: M, status: 'pending', paid_at: null },
        { id: 'sx', due_date: '2026-11-01', amount_due: 250000, status: 'overdue', paid_at: null },
      ] }],
    }],
    payments: payments || [{ id: 'pay1', schedule_id: 's0', amount: M, paid_at: '2026-12-04T09:00:00Z', reallocated_from_payment_id: null }],
    outcomes: [],
    customers: [{ id: 'c1', full_name: 'Buyer One', credit_score: 100, promise_reliability_score: null }],
    projects: [{ id: 'pA', name: 'Alpha' }],
    reps: [{ id: 'rep-1', name: 'Rep One' }],
    escrow: holdings,
  });
  const holding = (over = {}) => ({
    id: 'h1', reservation_id: 'r1', payment_id: null, amount_held: 400000, released_total: 0, received_on: '2026-12-04', ...over,
  });
  const run = (holdings, opts) => fc.assembleRevenueForecast(fc.buildRevenueModel(book(holdings, opts), { now: NOW }), { horizon: 3 });
  const dec = (r) => r.months.find((m) => m.label === 'Dec 2026');
  const baseline = run([]);

  test('with nothing held the figures are exactly what they were: expected = collected + the instalment still to come', () => {
    assert.strictEqual(dec(baseline).actual, M);
    assert.strictEqual(dec(baseline).expected.base, 2 * M);
    assert.strictEqual(baseline.in_escrow.total, 0);
  });

  // The assertion every mutation below is judged by.
  function assertHeldFundsExcluded(result) {
    assert.strictEqual(dec(result).actual, M, 'collected cash is a fact and does not change');
    assert.strictEqual(dec(result).in_escrow, 400000, 'the held part is shown');
    assert.strictEqual(dec(result).expected.base, 2 * M - 400000, 'but it is NOT an expected collection');
    assert.strictEqual(dec(result).expected_parts.collected_to_date, M - 400000);
    assert.strictEqual(result.totals.expected.base, baseline.totals.expected.base - 400000);
  }

  test('payment_id match: the linked payment is held, so expected drops by exactly the held amount', () => {
    assertHeldFundsExcluded(run([holding({ payment_id: 'pay1' })]));
  });

  test('payment_id match is capped at the payment: ₦1.5m held against a ₦1m payment deducts ₦1m and leaves ₦0.5m unmatched', () => {
    const r = run([holding({ payment_id: 'pay1', amount_held: 1_500_000 })]);
    assert.strictEqual(dec(r).in_escrow, M);
    assert.strictEqual(dec(r).expected.base, M, 'collected net of the held ₦1m, plus the ₦1m instalment still to come');
    assert.strictEqual(r.in_escrow.total, 1_500_000);
    assert.strictEqual(r.in_escrow.unmatched, 500000);
    assert.strictEqual(r.in_escrow.unmatched_label, 'In escrow (not matched to a recorded payment)');
  });

  test('month match: with no payment_id, a payment on the same reservation in the received_on month is matched', () => {
    assertHeldFundsExcluded(run([holding({ payment_id: null, received_on: '2026-12-15' })]));
  });

  test('month match is by month and by reservation: another month, or another reservation, matches nothing', () => {
    const otherMonth = run([holding({ payment_id: null, received_on: '2026-11-10' })]);
    assert.strictEqual(dec(otherMonth).expected.base, 2 * M);
    assert.strictEqual(otherMonth.in_escrow.unmatched, 400000);
    const otherReservation = run([holding({ payment_id: null, reservation_id: 'r-elsewhere' })]);
    assert.strictEqual(dec(otherReservation).expected.base, 2 * M);
  });

  test('the unmatched remainder is displayed and NEVER deducted from anything', () => {
    const r = run([holding({ payment_id: null, received_on: '2026-09-01' })]);
    assert.strictEqual(dec(r).expected.base, dec(baseline).expected.base);
    assert.strictEqual(r.totals.expected.base, baseline.totals.expected.base);
    assert.strictEqual(dec(r).in_escrow, 0);
    assert.strictEqual(r.in_escrow.total, 400000);
    assert.strictEqual(r.in_escrow.unmatched, 400000);
    assert.strictEqual(r.in_escrow.deducted_from_expected_this_month, 0);
  });

  test('a linked payment that is voided (not in the live payments) matches nothing — no fallback to another payment', () => {
    const r = run([holding({ payment_id: 'pay-voided' })]);
    assert.strictEqual(dec(r).expected.base, 2 * M);
    assert.strictEqual(r.in_escrow.unmatched, 400000);
  });

  test('releases count as accessible: a partial release shrinks what is held, a full one removes the holding', () => {
    assert.strictEqual(escrow.outstandingKobo({ amount_held: 1_000_000, released_total: 400000 }), 60_000_000);
    const partial = run([holding({ payment_id: 'pay1', amount_held: 1_000_000, released_total: 600000 })]);
    assert.strictEqual(dec(partial).in_escrow, 400000);
    const full = run([holding({ payment_id: 'pay1', amount_held: 1_000_000, released_total: 1_000_000 })]);
    assert.strictEqual(dec(full).in_escrow, 0);
    assert.strictEqual(dec(full).expected.base, 2 * M);
  });

  test('a VOIDED release puts the money back in escrow (released_total is derived without it)', () => {
    // The database derives released_total from live, non-voided releases only (migrations/096,
    // asserted in the schema suite); here, the same holding before and after a void.
    const releasedOnly = run([holding({ payment_id: 'pay1', amount_held: 400000, released_total: 400000 })]);
    assert.strictEqual(dec(releasedOnly).expected.base, 2 * M);
    const afterVoid = run([holding({ payment_id: 'pay1', amount_held: 400000, released_total: 0 })]);
    assertHeldFundsExcluded(afterVoid);
  });

  test('two holdings cannot claim the same money twice: they share the payment\'s cap', () => {
    const r = run([
      holding({ id: 'h1', payment_id: 'pay1', amount_held: 700000, received_on: '2026-12-01' }),
      holding({ id: 'h2', payment_id: 'pay1', amount_held: 700000, received_on: '2026-12-02' }),
    ]);
    assert.strictEqual(dec(r).in_escrow, M, 'never more than the ₦1m paid');
    assert.strictEqual(r.in_escrow.unmatched, 400000);
  });

  test('overdue and scheduled are untouched by held funds — the buyer owes the instalment either way', () => {
    const r = run([holding({ payment_id: 'pay1' })]);
    assert.strictEqual(r.overdue.total, baseline.overdue.total);
    assert.strictEqual(r.overdue.total, 250000);
    assert.strictEqual(dec(r).scheduled, dec(baseline).scheduled);
    assert.deepStrictEqual(r.months.map((m) => m.scheduled), baseline.months.map((m) => m.scheduled));
  });

  test('later months are not touched (no collected cash in them to subtract from)', () => {
    const r = run([holding({ payment_id: 'pay1' })]);
    const jan = r.months.find((m) => m.label === 'Jan 2027');
    assert.strictEqual(jan.expected.base, baseline.months.find((m) => m.label === 'Jan 2027').expected.base);
  });

  test('the dashboard card is net of held funds and carries the in_escrow figures', () => {
    const summary = fc.assembleRevenueSummary(fc.buildRevenueModel(book([holding({ payment_id: 'pay1' })]), { now: NOW }));
    assert.strictEqual(summary.collected_so_far, M - 400000);
    assert.strictEqual(summary.expected, 2 * M - 400000);
    assert.strictEqual(summary.in_escrow.deducted_from_expected_this_month, 400000);
  });

  test('the accuracy view judges a past month against collections net of what is still held', () => {
    const src = nodeFs.readFileSync(require.resolve('../services/forecastService'), 'utf8');
    assert.ok(/sum\.actual\[gi\(p\.offset\)\] - sum\.escrow\[gi\(p\.offset\)\]/.test(src));
  });

  // ── The mutation check ──────────────────────────────────────────────────
  // Re-compiles forecastService with the exclusion removed and proves the very
  // same assertions FAIL — so a change that counts held funds in expected again
  // cannot pass this suite.
  function compileMutant(replaceFrom, replaceTo) {
    const file = require.resolve('../services/forecastService');
    const original = require('./support/sourceText').readSourceLf(file);
    assert.strictEqual(original.split(replaceFrom).length - 1, 1, `mutation target must exist exactly once: ${replaceFrom}`);
    const m = new Module(file, module);
    m.filename = file;
    m.paths = Module._nodeModulePaths(require('path').dirname(file));
    m._compile(original.replace(replaceFrom, replaceTo), file);
    return m.exports;
  }
  const runWith = (mod) => mod.assembleRevenueForecast(
    mod.buildRevenueModel(book([holding({ payment_id: 'pay1' })]), { now: NOW }), { horizon: 3 });

  test('MUTATION: counting held funds as collected again makes the suite fail', () => {
    const mutant = compileMutant('const collectedNetOfEscrow = (sum) => sum.actual[gi(0)] - sum.escrow[gi(0)];',
      'const collectedNetOfEscrow = (sum) => sum.actual[gi(0)];');
    assert.throws(() => assertHeldFundsExcluded(runWith(mutant)), /expected|assert/i, 'the mutant must be caught');
    assertHeldFundsExcluded(runWith(fc)); // and the real code passes the same check
  });

  test('MUTATION: dropping the allocation (nothing ever matched) makes the suite fail', () => {
    const mutant = compileMutant('escrow.allocateEscrow(input.escrow || [], escrowPayments)', 'escrow.allocateEscrow([], escrowPayments)');
    assert.throws(() => assertHeldFundsExcluded(runWith(mutant)), /assert|expected/i);
  });

  test('MUTATION: ignoring the cap lets one payment be deducted twice — caught', () => {
    const real = escrow.allocateEscrow;
    // The real allocator never exceeds a payment; a mutant that did would break this.
    const result = real([
      { id: 'a', reservation_id: 'r', payment_id: 'p', amount_held: 900, released_total: 0, received_on: '2026-12-01' },
      { id: 'b', reservation_id: 'r', payment_id: 'p', amount_held: 900, released_total: 0, received_on: '2026-12-02' },
    ], [{ id: 'p', reservation_id: 'r', amount: 1000, paid_at: '2026-12-04T09:00:00Z' }]);
    assert.strictEqual(result.matched_kobo, 100_000, 'matched can never exceed the ₦1,000 paid');
  });

  // ── Loader: soft-deleted holdings, released holdings, a missing table ───
  function stubHoldings(rows, { missingTable = false } = {}) {
    const original = supabaseAdmin.from;
    supabaseAdmin.from = (table) => {
      let result = rows;
      const filters = [];
      const builder = {
        select: () => builder,
        eq: (c, v) => { filters.push((r) => r[c] === v); return builder; },
        is: (c, v) => { filters.push((r) => (r[c] ?? null) === v); return builder; },
        in: (c, v) => { if (!c.includes('.')) filters.push((r) => v.includes(r[c])); return builder; },
        then: (resolve, reject) => Promise.resolve(
          missingTable ? { data: null, error: { code: '42P01', message: 'no table' } }
            : { data: table === 're_escrow_holdings' ? result.filter((r) => filters.every((f) => f(r))) : [], error: null }
        ).then(resolve, reject),
      };
      return builder;
    };
    return () => { supabaseAdmin.from = original; };
  }
  const row = (over) => ({ id: 'h', organization_id: 'org-1', reservation_id: 'r1', payment_id: null, amount_held: 100, released_total: 0, received_on: '2026-12-01', status: 'held', deleted_at: null, re_reservations: { sales_rep_id: null, re_units: { project_id: 'pA' } }, ...over });

  await testAsync('a soft-deleted holding is never in escrow (the loader asks for deleted_at is null)', async () => {
    const restore = stubHoldings([row({ id: 'live' }), row({ id: 'gone', deleted_at: '2026-12-01T00:00:00Z' })]);
    try {
      const held = await escrow.loadHeldHoldings('org-1');
      assert.deepStrictEqual(held.map((h) => h.id), ['live']);
    } finally { restore(); }
  });

  await testAsync('a fully released holding is not loaded; a partially released one is', async () => {
    const restore = stubHoldings([row({ id: 'a', status: 'held' }), row({ id: 'b', status: 'partially_released' }), row({ id: 'c', status: 'released' })]);
    try {
      assert.deepStrictEqual((await escrow.loadHeldHoldings('org-1')).map((h) => h.id).sort(), ['a', 'b']);
    } finally { restore(); }
  });

  await testAsync('a database without migration 096 reads as "nothing held", not an error', async () => {
    const restore = stubHoldings([], { missingTable: true });
    try {
      assert.deepStrictEqual(await escrow.loadHeldHoldings('org-1'), []);
      const position = await escrow.escrowPosition('org-1', { month: '2026-12' });
      assert.strictEqual(position.in_escrow_total, 0);
    } finally { restore(); }
  });

  // ── Where the footnote appears — and where the figure itself stays put ──
  test('every collected total that now carries an "of which in escrow" line still computes the same figure', () => {
    const read = (f) => nodeFs.readFileSync(require('path').join(__dirname, '..', f), 'utf8');
    const dashboard = read('routes/dashboard.js');
    assert.ok(/collected_this_month: figures\.collected_this_month,/.test(dashboard), 'dashboard figure comes from financeFigures');
    assert.ok(/escrow: escrowFootnote/.test(dashboard) && /escrowService\.escrowPosition\(/.test(dashboard));
    const group = read('services/groupService.js');
    assert.ok(/collected_total: figures\.cash_received/.test(group) && /collected_total_in_escrow/.test(group));
    const investor = read('services/investorReportService.js');
    assert.ok(/collected_total: collected,/.test(investor) && /collected_total_in_escrow/.test(investor));
    const leaderboard = read('services/commissionService.js');
    assert.ok(/total_collected: round2\(collected\)/.test(leaderboard) && /of_which_in_escrow/.test(leaderboard));
    assert.ok(/this_month_of_which_in_escrow/.test(read('services/aiAssistantService.js')));
  });

  test('overdue, the statement and the portal never read escrow', () => {
    const read = (f) => nodeFs.readFileSync(require('path').join(__dirname, '..', f), 'utf8').replace(/\/\/.*$/gm, '');
    for (const file of ['services/overdueService.js', 'services/statementService.js', 'services/portalService.js']) {
      assert.ok(!/escrow/i.test(read(file)), `${file} must not mention escrow`);
    }
  });

  test('the investor report prints the footnote beside, not instead of, the collected figure', () => {
    const { buildInvestorReportHtml } = require('../services/financeAgent');
    const html = buildInvestorReportHtml({
      period_end: '2026-12-09',
      projects: [],
      totals: { gross_development_value: 1, contracted_value: 1, collected_total: 5_000_000, collected_total_in_escrow: 400000, receivables_overdue: 0 },
    }, { company_name: 'Co' });
    assert.ok(html.includes('₦5,000,000'), 'the collected figure is unchanged');
    assert.ok(/of which ₦400,000 is held in escrow/.test(html));
    const none = buildInvestorReportHtml({ period_end: '2026-12-09', projects: [], totals: { gross_development_value: 1, contracted_value: 1, collected_total: 5_000_000, collected_total_in_escrow: 0, receivables_overdue: 0 } }, { company_name: 'Co' });
    assert.ok(!/held in escrow/.test(none), 'no footnote when nothing is held');
  });
}

// ── The Paystack webhook, end to end over HTTP, against an in-memory store ─────
// The REAL route (routes/webhooks.js), the REAL signature check and the REAL
// settlePaystackCharge, with the database replaced by the in-memory store and a
// JS model of re_record_paystack_payment (migrations/104). The model keeps the
// advisory lock honest — one reservation, one queue — and sleeps inside it, so
// two deliveries that arrive together really do interleave if the lock is not
// held. The SQL itself is exercised against Postgres by test:schema.
//
// The platform key is a throwaway made up here and set on the config object for
// the duration of the suite only; nothing is written to a file or an env var.
async function runPaystackWebhookEndToEndTests() {
  section('Paystack webhook — signature, duplicates, unknown references, amounts, currency, racing a manual payment');
  const express = require('express');
  const http = require('http');
  const nodeFs = require('fs');
  const paymentEvents = require('../services/paymentEvents');
  const auditService = require('../services/auditService');
  const clientErrors = require('../services/clientErrorService');
  const { supabaseRaw } = require('../middleware/orgContext');

  const KEY = 'sk_test_throwaway_' + crypto.randomBytes(12).toString('hex');
  const ORG = 'org-hook';
  const SCHED = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
  const SCHED2 = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb';
  const kobo = (n) => Math.round(Number(n || 0) * 100);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  const freshDb = () => ({
    re_installment_schedule: [
      { id: SCHED, organization_id: ORG, plan_id: 'plan-h', amount_due: 500000, status: 'pending', due_date: '2027-01-01', waived_before_payment: false, deleted_at: null },
      { id: SCHED2, organization_id: ORG, plan_id: 'plan-h', amount_due: 400000, status: 'pending', due_date: '2027-02-01', waived_before_payment: false, deleted_at: null },
    ],
    re_payments: [],
    re_org_settings: [],
    re_client_errors: [],
  });
  const UNIQUES = { re_payments: [['paystack_reference']] };

  // ── A JS model of re_record_paystack_payment (migrations/104) ──────────────
  // `lock: false` is the mutant: no serialisation, so a check-then-insert race
  // is real. Everything else is the SQL's logic, line for line.
  function chargeRpc(db, calls, { lock = true, sleepMs = 5 } = {}) {
    let queue = Promise.resolve();
    const store = fakeSupabaseStore(db, UNIQUES);
    const manual = fakePaymentRpc(db, UNIQUES, 'model', []);
    const live = (r) => !r.deleted_at;
    const paidOn = (id) => db.re_payments.filter((p) => p.schedule_id === id && !p.voided_at && live(p)).reduce((s, p) => s + kobo(p.amount), 0);

    const settle = async (name, args) => {
      await sleep(sleepMs); // a concurrent caller gets in here unless the lock holds
      if (name === 're_record_manual_payment') return manual(name, args);
      const sched = db.re_installment_schedule.find((r) => r.id === args.p_schedule_id && r.organization_id === args.p_org_id && live(r));
      if (!(Number(args.p_amount) > 0)) return { data: null, error: { code: '23514', message: 'AMOUNT_NOT_POSITIVE' } };
      if (!sched) return { data: null, error: { code: 'P0002', message: 'INSTALLMENT_NOT_FOUND' } };
      const existing = db.re_payments.find((p) => p.paystack_reference === args.p_reference && p.method === 'paystack' && live(p));
      if (existing) return { data: { inserted: false, payment_id: existing.id, overpayment: existing.overpayment }, error: null };
      const prior = paidOn(sched.id);
      await sleep(sleepMs); // between the read and the insert — where the race lives
      // The SQL's formula (migrations/128): only what this payment adds above what is due.
      const excess = Math.max(0, kobo(args.p_amount) - Math.max(0, kobo(sched.amount_due) - prior));
      const overpayment = excess > 0 ? excess / 100 : 0;
      const ins = await store('re_payments').insert({
        organization_id: args.p_org_id, schedule_id: args.p_schedule_id, amount: args.p_amount,
        method: 'paystack', paystack_reference: args.p_reference, paid_at: args.p_paid_at, overpayment,
        vat_rate: args.p_vat_rate, vat_amount: args.p_vat_amount, vat_inclusive: args.p_vat_inclusive,
        provider_currency: args.p_currency || null, review_reason: args.p_review_reason || null, voided_at: null,
      }).select().single();
      if (ins.error) {
        const won = db.re_payments.find((p) => p.paystack_reference === args.p_reference && p.method === 'paystack' && live(p));
        return { data: { inserted: false, payment_id: won && won.id, overpayment: won ? won.overpayment : 0 }, error: null };
      }
      return { data: { inserted: true, payment_id: ins.data.id, overpayment }, error: null };
    };

    return function rpc(name, args) {
      calls.push(name);
      if (name !== 're_record_paystack_payment' && name !== 're_record_manual_payment') {
        return Promise.resolve({ data: null, error: { code: 'PGRST202', message: `Could not find the function public.${name}` } });
      }
      if (!lock) return settle(name, args);
      const run = () => settle(name, args);
      const result = queue.then(run, run);
      queue = result.then(() => {}, () => {});
      return result;
    };
  }

  // ── Harness: the real route, signed requests, stubbed side effects ─────────
  async function withHook(db, fn, { rpc = 'model', lock = true, mutateRoute = null } = {}) {
    const events = []; const audits = []; const feed = []; const rpcCalls = [];
    const realOnPayment = paymentEvents.onPaymentRecorded;
    const realAudit = auditService.auditSystem;
    const realReport = clientErrors.reportServerError;
    const realFetch = global.fetch;
    const realKey = env.paystack.secretKey;
    const realRpc = supabaseRaw.rpc;
    const realWarn = console.warn; const realInfo = console.info; const realError = console.error;
    const routerPath = require.resolve('../routes/webhooks');

    env.paystack.secretKey = KEY;
    paymentEvents.onPaymentRecorded = async (args) => { await sleep(3); events.push(args); return { stubbed: true }; };
    auditService.auditSystem = async (entry) => { audits.push(entry); };
    clientErrors.reportServerError = async (args) => { feed.push(args); return { recorded: true }; };
    global.fetch = async () => { throw new Error('network disabled in this test'); };
    supabaseRaw.rpc = rpc === 'missing'
      ? (async (name) => { rpcCalls.push(name); return { data: null, error: { code: 'PGRST202', message: 'not found' } }; })
      : chargeRpc(db, rpcCalls, { lock });
    console.warn = () => {}; console.info = () => {}; console.error = () => {};
    delete require.cache[routerPath];
    let router;
    if (mutateRoute) {
      // A mutant of the real route, compiled in place, to prove a test can fail.
      const Module = require('module');
      const mutated = mutateRoute(require('./support/sourceText').readSourceLf(routerPath));
      const m = new Module(routerPath, module);
      m.filename = routerPath;
      m.paths = Module._nodeModulePaths(require('path').dirname(routerPath));
      m._compile(mutated, routerPath);
      router = m.exports;
    } else {
      router = require('../routes/webhooks'); // picks up the stubs above at require time
    }
    const app = express();
    app.use('/api/webhooks', express.raw({ type: '*/*' }), router);
    const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });

    const send = (event, { key = KEY, signature } = {}) => new Promise((resolve, reject) => {
      const raw = Buffer.from(typeof event === 'string' ? event : JSON.stringify(event));
      const sig = signature !== undefined ? signature : crypto.createHmac('sha512', key).update(raw).digest('hex');
      const headers = { 'content-type': 'application/json', 'content-length': raw.length };
      if (sig !== null) headers['x-paystack-signature'] = sig;
      const r = http.request({ port: server.address().port, path: '/api/webhooks/paystack', method: 'POST', headers }, (res) => {
        let text = '';
        res.on('data', (c) => { text += c; });
        res.on('end', () => resolve({ status: res.statusCode, body: text ? JSON.parse(text) : null }));
      });
      r.on('error', reject);
      r.end(raw);
    });
    // The route acknowledges before it runs side effects; wait for them.
    const quiet = async () => { await sleep(80); };

    try {
      await withFakeStore(db, () => fn({ send, quiet, events, audits, feed, rpcCalls }), UNIQUES);
    } finally {
      server.close();
      delete require.cache[routerPath];
      paymentEvents.onPaymentRecorded = realOnPayment;
      auditService.auditSystem = realAudit;
      clientErrors.reportServerError = realReport;
      global.fetch = realFetch;
      env.paystack.secretKey = realKey;
      supabaseRaw.rpc = realRpc;
      console.warn = realWarn; console.info = realInfo; console.error = realError;
    }
  }

  let seq = 0;
  const charge = (over = {}, scheduleId = SCHED) => ({
    event: 'charge.success',
    data: {
      reference: `REINST-${scheduleId}-${1750000000000 + (seq++)}`,
      amount: 50000000, currency: 'NGN', paid_at: '2026-12-01T09:00:00.000Z', ...over,
    },
  });
  const rowsOf = (db) => db.re_payments.filter((p) => p.method === 'paystack');

  // ── 1. signature ────────────────────────────────────────────────────────
  await testAsync('a valid signature records the payment, settles the installment and runs the side effects once', async () => {
    const db = freshDb();
    await withHook(db, async ({ send, quiet, events, rpcCalls }) => {
      const ev = charge();
      const r = await send(ev);
      await quiet();
      assert.strictEqual(r.status, 200);
      assert.strictEqual(rowsOf(db).length, 1);
      assert.strictEqual(Number(rowsOf(db)[0].amount), 500000);
      assert.strictEqual(rowsOf(db)[0].paystack_reference, ev.data.reference);
      assert.strictEqual(db.re_installment_schedule[0].status, 'paid');
      assert.strictEqual(events.length, 1);
      assert.strictEqual(events[0].orgId, ORG);
      assert.strictEqual(events[0].source, 'paystack');
      assert.strictEqual(events[0].paymentId, rowsOf(db)[0].id);
      assert.ok(rpcCalls.includes('re_record_paystack_payment'), 'the locked function did the recording');
    });
  });

  await testAsync('a bad signature is a 401 and writes nothing; so is a missing one, and one made with another key', async () => {
    const db = freshDb();
    await withHook(db, async ({ send, quiet, events, feed, audits }) => {
      const ev = charge();
      const bad = await send(ev, { signature: 'f'.repeat(128) });
      const missing = await send(ev, { signature: null });
      const wrongKey = await send(ev, { key: 'sk_test_some_other_key' });
      await quiet();
      assert.deepStrictEqual([bad.status, missing.status, wrongKey.status], [401, 401, 401]);
      assert.strictEqual(db.re_payments.length, 0);
      assert.strictEqual(events.length + feed.length + audits.length, 0);
    });
  });

  await testAsync('a signature over a different body (the body was altered after signing) is refused', async () => {
    const db = freshDb();
    await withHook(db, async ({ send, quiet }) => {
      const ev = charge();
      const sigForOther = crypto.createHmac('sha512', KEY).update(Buffer.from(JSON.stringify(charge()))).digest('hex');
      const r = await send(ev, { signature: sigForOther });
      await quiet();
      assert.strictEqual(r.status, 401);
      assert.strictEqual(db.re_payments.length, 0);
    });
  });

  // ── 2. duplicates ───────────────────────────────────────────────────────
  await testAsync('a duplicate delivery is a 200, writes no second row and runs the side effects once', async () => {
    const db = freshDb();
    await withHook(db, async ({ send, quiet, events, audits }) => {
      const ev = charge();
      const a = await send(ev); await quiet();
      const b = await send(ev); await quiet();
      assert.deepStrictEqual([a.status, b.status], [200, 200]);
      assert.strictEqual(rowsOf(db).length, 1);
      assert.strictEqual(events.length, 1, 'the receipt / commission / notification chain ran once');
      assert.strictEqual(audits.length, 0);
    });
  });

  for (const rpcMode of ['model', 'missing']) {
    await testAsync(`CONCURRENT duplicate deliveries (${rpcMode === 'model' ? 'migration 104 applied' : 'before 104'}): one row, side effects fire exactly once`, async () => {
      const db = freshDb();
      await withHook(db, async ({ send, quiet, events }) => {
        const ev = charge();
        const results = await Promise.all([send(ev), send(ev), send(ev)]);
        await quiet();
        assert.deepStrictEqual(results.map((r) => r.status), [200, 200, 200]);
        assert.strictEqual(rowsOf(db).length, 1, 'the reference is recorded once');
        assert.strictEqual(events.length, 1, `side effects fired ${events.length} times, not once`);
      }, { rpc: rpcMode });
    });
  }

  await testAsync('MUTATION: a route that ignores "did THIS call insert?" runs the chain on every concurrent delivery — the test above would catch it', async () => {
    const db = freshDb();
    await withHook(db, async ({ send, quiet, events }) => {
      const ev = charge();
      await Promise.all([send(ev), send(ev), send(ev)]);
      await quiet();
      assert.strictEqual(rowsOf(db).length, 1, 'still one row — the database holds');
      assert.ok(events.length > 1, `the mutant ran the chain ${events.length} times`);
    }, { mutateRoute: (src) => {
      assert.ok(src.includes('if (!result.inserted) {'), 'mutation target exists');
      return src.replace('if (!result.inserted) {', 'if (false) {');
    } });
    const route = nodeFs.readFileSync(require.resolve('../routes/webhooks'), 'utf8').replace(/\/\/.*$/gm, '');
    assert.ok(!/alreadyRecorded/.test(route), 'and the real route no longer decides from a pre-check');
  });

  // ── 3. references the deployment cannot place ───────────────────────────
  const unknown = 'cccccccc-3333-4333-8333-cccccccccccc';
  await testAsync('an unknown, unparseable or soft-deleted REINST reference: 200, nothing written, and the admin feed is told', async () => {
    const db = freshDb();
    db.re_installment_schedule.push({ id: unknown, organization_id: ORG, plan_id: 'plan-x', amount_due: 1, status: 'pending', deleted_at: '2026-11-01T00:00:00Z' });
    await withHook(db, async ({ send, quiet, events, feed }) => {
      const missing = await send(charge({}, 'dddddddd-4444-4444-8444-dddddddddddd'));
      const deleted = await send(charge({}, unknown));
      const garbage = await send(charge({ reference: 'REINST-not-a-schedule-id' }));
      await quiet();
      assert.deepStrictEqual([missing.status, deleted.status, garbage.status], [200, 200, 200]);
      assert.strictEqual(db.re_payments.length, 0);
      assert.strictEqual(events.length, 0);
      assert.strictEqual(feed.length, 3, 'each of the three reached the feed');
      for (const f of feed) {
        assert.strictEqual(f.statusCode, 200);
        assert.match(f.err.message, /acknowledged with 200 but did not record/);
        assert.ok(!/[0-9a-f]{8}-[0-9a-f]{4}-/i.test(f.err.message), 'no schedule id in the feed message');
        assert.ok(!/REINST/.test(f.err.message), 'no reference in the feed message');
        assert.strictEqual(f.req.method, 'POST');
        assert.strictEqual(f.req.baseUrl, '/api/webhooks');
        assert.strictEqual(f.req.route.path, '/paystack');
      }
    });
  });

  await testAsync('a reference that is not this product\'s (no REINST- prefix) is a plain 200 — not ours, so not an alarm', async () => {
    const db = freshDb();
    await withHook(db, async ({ send, quiet, events, feed }) => {
      const r = await send(charge({ reference: 'OTHERPRODUCT-12345' }));
      await quiet();
      assert.strictEqual(r.status, 200);
      assert.strictEqual(db.re_payments.length + events.length + feed.length, 0);
    });
  });

  await testAsync('the feed entry is masked and deduped by the real reportServerError: three identical drops write one row', async () => {
    const db = freshDb();
    const real = clientErrors.reportServerError;
    clientErrors.resetServerErrorState();
    await withHook(db, async ({ send, quiet }) => {
      clientErrors.reportServerError = real; // the real one, writing through the fake store
      for (let i = 0; i < 3; i++) await send(charge({}, 'eeeeeeee-5555-4555-8555-eeeeeeeeeeee'));
      await quiet();
      const rows = db.re_client_errors;
      assert.strictEqual(rows.length, 1, 'deduped to one row');
      assert.strictEqual(rows[0].app, 'server');
      assert.strictEqual(rows[0].screen, 'POST /api/webhooks/paystack');
      assert.match(rows[0].message, /^200: Paystack webhook acknowledged with 200 but did not record a charge for an installment that does not exist/);
      assert.ok(!/eeeeeeee/.test(JSON.stringify(rows[0])), 'the schedule id never reaches the table');
    });
    clientErrors.resetServerErrorState();
  });

  // ── 4. amounts ──────────────────────────────────────────────────────────
  await testAsync('wrong amount, short: recorded as a part payment — the installment stays open, side effects run', async () => {
    const db = freshDb();
    await withHook(db, async ({ send, quiet, events }) => {
      await send(charge({ amount: 20000000 })); // ₦200,000 against ₦500,000 due
      await quiet();
      assert.strictEqual(rowsOf(db).length, 1);
      assert.strictEqual(Number(rowsOf(db)[0].amount), 200000);
      assert.strictEqual(Number(rowsOf(db)[0].overpayment), 0);
      assert.strictEqual(db.re_installment_schedule[0].status, 'pending');
      assert.strictEqual(events.length, 1);
    });
  });

  await testAsync('wrong amount, long: recorded with its overpayment — even above the plan balance, which a manual record would refuse', async () => {
    const db = freshDb();
    await withHook(db, async ({ send, quiet, events }) => {
      // ₦2,000,000 against ₦500,000 due and a ₦900,000 plan balance.
      await send(charge({ amount: 200000000 }));
      await quiet();
      assert.strictEqual(rowsOf(db).length, 1, 'money that has moved is never refused for its size');
      assert.strictEqual(Number(rowsOf(db)[0].amount), 2000000);
      assert.strictEqual(Number(rowsOf(db)[0].overpayment), 1500000);
      assert.strictEqual(db.re_installment_schedule[0].status, 'paid');
      assert.strictEqual(events.length, 1);
      assert.strictEqual(events[0].overpayment, 1500000, 'the side effects are told about the excess');
    });
  });

  await testAsync('a zero or negative amount cannot be recorded: acknowledged (retrying never helps), nothing written, the feed told', async () => {
    const db = freshDb();
    await withHook(db, async ({ send, quiet, events, feed }) => {
      const zero = await send(charge({ amount: 0 }));
      const negative = await send(charge({ amount: -500 }));
      await quiet();
      assert.deepStrictEqual([zero.status, negative.status], [200, 200]);
      assert.strictEqual(db.re_payments.length, 0);
      assert.strictEqual(events.length, 0);
      assert.strictEqual(feed.length >= 1, true);
    });
  });

  // ── 5. currency ─────────────────────────────────────────────────────────
  for (const rpcMode of ['model', 'missing']) {
    await testAsync(`non-NGN currency (${rpcMode === 'model' ? 'migration 104 applied' : 'before 104'}): still recorded, flagged, audited, side effects still run`, async () => {
      const db = freshDb();
      await withHook(db, async ({ send, quiet, events, audits }) => {
        const ev = charge({ currency: 'USD', amount: 50000000 });
        const r = await send(ev);
        await quiet();
        assert.strictEqual(r.status, 200);
        assert.strictEqual(rowsOf(db).length, 1, 'the money is recorded');
        if (rpcMode === 'model') {
          assert.strictEqual(rowsOf(db)[0].provider_currency, 'USD');
          assert.match(rowsOf(db)[0].review_reason, /USD, not NGN/);
        }
        assert.strictEqual(audits.length, 1);
        assert.strictEqual(audits[0].action, 'webhook.charge_needs_review');
        assert.strictEqual(audits[0].orgId, ORG);
        assert.strictEqual(audits[0].entityId, rowsOf(db)[0].id);
        assert.deepStrictEqual(Object.keys(audits[0].metadata).sort(), ['currency', 'payment_id', 'reference']);
        assert.strictEqual(events.length, 1);
      }, { rpc: rpcMode });
    });
  }

  await testAsync('NGN in any case, or no currency at all, is not flagged and writes no review audit entry', async () => {
    const db = freshDb();
    await withHook(db, async ({ send, quiet, audits }) => {
      await send(charge({ currency: 'ngn', amount: 10000000 }));
      const noCurrency = charge({ amount: 10000000 }); delete noCurrency.data.currency;
      await send(noCurrency);
      await quiet();
      assert.strictEqual(rowsOf(db).length, 2);
      assert.ok(rowsOf(db).every((p) => !p.review_reason));
      assert.strictEqual(audits.length, 0);
    });
  });

  // ── 6. racing a manual payment ──────────────────────────────────────────
  // Due ₦500,000 on SCHED, ₦400,000 on SCHED2 in the same plan. Whatever the
  // interleaving, the overpayments recorded on SCHED must add up to exactly what
  // was paid above what was due — no unexplained credit, none counted twice.
  const explained = (db) => {
    const rows = db.re_payments.filter((p) => p.schedule_id === SCHED && !p.voided_at);
    const paid = rows.reduce((s, p) => s + kobo(p.amount), 0);
    const over = rows.reduce((s, p) => s + kobo(p.overpayment), 0);
    return { paid, over, expected: Math.max(0, paid - kobo(500000)), n: rows.length };
  };

  await testAsync('a webhook and a manual payment on the same installment, in either order, leave the overpayment exactly explained', async () => {
    for (const webhookFirst of [true, false]) {
      const db = freshDb();
      await withHook(db, async ({ send, quiet, rpcCalls }) => {
        const manual = () => supabaseRaw.rpc('re_record_manual_payment', {
          p_org_id: ORG, p_schedule_id: SCHED, p_amount: 300000, p_method: 'bank_transfer', p_reference: null,
          p_payer_name: null, p_vat_rate: null, p_vat_amount: null, p_vat_inclusive: null, p_idempotency_key: null,
        });
        const hook = () => send(charge({ amount: 50000000 }));
        const [a, b] = await Promise.all(webhookFirst ? [hook(), manual()] : [manual(), hook()]);
        await quiet();
        const m = webhookFirst ? b : a;
        assert.ifError(m.error);
        const e = explained(db);
        assert.strictEqual(e.n, 2, 'both payments recorded');
        assert.strictEqual(e.paid, kobo(800000));
        assert.strictEqual(e.over, e.expected, `overpayment recorded ${e.over} kobo, but ${e.expected} kobo was paid above what was due (webhookFirst=${webhookFirst})`);
        assert.strictEqual(e.over, kobo(300000));
        assert.deepStrictEqual(rpcCalls.sort(), ['re_record_manual_payment', 're_record_paystack_payment']);
      });
    }
  });

  await testAsync('repeated, with several webhooks and manual payments in flight at once, the books still balance', async () => {
    const db = freshDb();
    await withHook(db, async ({ send, quiet }) => {
      const manual = (amount) => supabaseRaw.rpc('re_record_manual_payment', {
        p_org_id: ORG, p_schedule_id: SCHED, p_amount: amount, p_method: 'bank_transfer', p_reference: null,
        p_payer_name: null, p_vat_rate: null, p_vat_amount: null, p_vat_inclusive: null, p_idempotency_key: null,
      });
      await Promise.all([
        send(charge({ amount: 12000000 })), manual(100000), send(charge({ amount: 8000000 })),
        manual(150000), send(charge({ amount: 30000000 })), manual(50000),
      ]);
      await quiet();
      const e = explained(db);
      assert.ok(e.n >= 4, `payments recorded: ${e.n}`);
      assert.strictEqual(e.over, e.expected);
    });
  });

  await testAsync('MUTATION: without the lock two payments racing on one installment leave credit unexplained — so the check can fail', async () => {
    // Two charges for the same installment land together. With the lock each sees
    // the other's row; without it both read the same "prior" total before either
    // inserts, so each believes it settled the installment and the excess goes
    // unrecorded. (The same arithmetic as the SQL, with the serialisation removed.)
    const args = (reference, amount) => ({
      p_org_id: ORG, p_schedule_id: SCHED, p_amount: amount, p_reference: reference, p_paid_at: '2026-12-01T09:00:00Z',
      p_vat_rate: null, p_vat_amount: null, p_vat_inclusive: null, p_currency: 'NGN', p_review_reason: null,
    });
    const race = async (lock) => {
      const db = freshDb();
      await withHook(db, async () => {
        await Promise.all([
          supabaseRaw.rpc('re_record_paystack_payment', args('REINST-race-1', 500000)),
          supabaseRaw.rpc('re_record_paystack_payment', args('REINST-race-2', 300000)),
        ]);
      }, { lock });
      return explained(db);
    };
    const locked = await race(true);
    assert.strictEqual(locked.over, locked.expected, 'with the lock the excess is fully recorded');
    assert.strictEqual(locked.over, kobo(300000));
    const unlocked = await race(false);
    assert.notStrictEqual(unlocked.over, unlocked.expected, 'with the lock removed the overpayments do not add up');
  });

  // ── 7. the SQL's contract, read from the file ───────────────────────────
  test('migration 104 takes the SAME advisory lock as 094, never refuses on balance, and conflicts on the reference', () => {
    const sql = nodeFs.readFileSync(require('path').join(__dirname, '..', '..', 'migrations', '104_paystack_payment_lock.sql'), 'utf8')
      .split('\n').filter((l) => !l.trim().startsWith('--')).join('\n');
    const m094 = nodeFs.readFileSync(require('path').join(__dirname, '..', '..', 'migrations', '094_payment_record_lock.sql'), 'utf8');
    const key = "pg_advisory_xact_lock(hashtext('payment:' || v_reservation_id::text))";
    assert.ok(sql.includes(key) && m094.includes(key), 'one lock key, shared by both doors');
    assert.ok(!/BALANCE_EXCEEDED/.test(sql), 'a settled charge is never refused for exceeding the balance');
    assert.ok(/on conflict \(paystack_reference\)\s+where paystack_reference is not null and method = 'paystack' and deleted_at is null\s+do nothing/.test(sql));
    assert.ok(/'inserted', true/.test(sql) && /'inserted', false/.test(sql));
    assert.ok(/service_role/.test(sql) && /revoke execute/.test(sql));
  });

  test('settlePaystackCharge returns the outcome the route acts on; handleRealEstateCharge is still the boolean', () => {
    const src = nodeFs.readFileSync(require.resolve('../services/paystackService'), 'utf8');
    assert.ok(/async function handleRealEstateCharge[\s\S]{0,160}\.owned/.test(src));
    assert.strictEqual(typeof require('../services/paystackService').settlePaystackCharge, 'function');
  });
}

// ── Small fixes: the "needs review" flag, the localhost API trap, Lagos months ──
async function runSmallFixesBatchTests() {
  const express = require('express');
  const nodeFs = require('fs');
  const vm = require('vm');
  const Module = require('module');
  const perms = require('../services/permissions');
  const lagos = require('../utils/lagosTime');
  const paystack = require('../services/paystackService');
  const overdueSvc = require('../services/overdueService');
  const fc = require('../services/forecastService');
  const { supabaseAdmin } = require('../middleware/orgContext');
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const srcPath = (rel) => path.join(__dirname, '..', rel);
  const readSrc = (rel) => nodeFs.readFileSync(srcPath(rel), 'utf8');
  const readFrontend = (name) => nodeFs.readFileSync(path.join(__dirname, '..', '..', 'frontend', name), 'utf8');
  // Source with whole-line comments removed, so a rule that forbids a string in
  // CODE is not tripped by the comment that explains why.
  const codeOnly = (text) => text.split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');

  // A mutant of a real module, compiled in place: one replacement per entry,
  // each of which must match EXACTLY once so a mutation that silently did not
  // apply can never make a "this test can fail" check pass.
  function loadMutant(rel, replacements) {
    const file = srcPath(rel);
    // Normalise line endings: a Windows checkout is CRLF and the targets are written with \n.
    let text = nodeFs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
    for (const [from, to] of replacements) {
      assert.strictEqual(text.split(from).length - 1, 1, `mutation target must occur exactly once in ${rel}: ${from}`);
      text = text.replace(from, () => to);
    }
    const m = new Module(file, module);
    m.filename = file;
    m.paths = Module._nodeModulePaths(path.dirname(file));
    m._compile(text, file);
    return m.exports;
  }

  // ═══ 1. "Needs review" on a flagged payment ═══════════════════════════════
  section('Payments — "Needs review" flag: visible, reviewable by owner / sales director, never cleared (migrations/104, 105)');

  test('payments.review is owner and sales director only — never collections, a rep, documentation or a branch manager, whatever the toggles', () => {
    for (const role of ['owner', 'sales_director']) assert.ok(perms.canAccess(role, 'payments.review'), role);
    for (const role of ['collections', 'sales_rep', 'documentation']) assert.ok(!perms.canAccess(role, 'payments.review'), role);
    const everythingOn = { sales: true, collections: true, inventory: true, documents: true, reporting: true, commissions: true, corrections: true, escrow: true };
    assert.ok(!perms.canAccess('branch_manager', 'payments.review', everythingOn), 'not even with every toggle on');
    assert.ok(!perms.canAccess('branch_manager', 'payments.review', {}));
  });

  test('the flag is readable by exactly the roles that can already read payments', () => {
    const readers = ['owner', 'sales_director', 'collections', 'sales_rep'];
    for (const role of readers) assert.ok(perms.canAccess(role, 'payments.read'), role);
    assert.ok(!perms.canAccess('documentation', 'payments.read'));
    const customers = readSrc('routes/customers.js');
    assert.ok(/if \(can\(req, 'payments\.read'\)\) await attachReviewFlags\(req\.orgId, data\);/.test(customers),
      'the buyer view attaches flags only behind payments.read');
  });

  const flagged = (over = {}) => ({
    id: 'p-flag', organization_id: 'org-r', schedule_id: 's1', amount: 100, method: 'paystack',
    review_reason: 'Paystack settled this charge in USD, not NGN.', reviewed_at: null, reviewed_by: null, voided_at: null, deleted_at: null, ...over,
  });
  const reviewDb = () => ({
    re_payments: [
      flagged(),
      flagged({ id: 'p-plain', review_reason: null }),
      flagged({ id: 'p-void', voided_at: '2026-12-01T00:00:00Z' }),
      flagged({ id: 'p-other-org', organization_id: 'org-other' }),
    ],
    re_audit_log: [],
  });

  await testAsync('markPaymentReviewed stamps who and when, and leaves the payment exactly as it was', async () => {
    const db = reviewDb();
    const result = await withFakeStore(db, () => paystack.markPaymentReviewed('org-r', 'p-flag', 'user-1'));
    assert.strictEqual(result.reviewed_by, 'user-1');
    assert.ok(result.reviewed_at);
    const row = db.re_payments.find((p) => p.id === 'p-flag');
    assert.strictEqual(row.review_reason, 'Paystack settled this charge in USD, not NGN.', 'the flag is never cleared');
    assert.strictEqual(row.amount, 100);
    assert.strictEqual(row.voided_at, null);
  });

  await testAsync('refusals: already reviewed (and the first reviewer stands), not flagged, voided, and another workspace\'s payment', async () => {
    const db = reviewDb();
    await withFakeStore(db, () => paystack.markPaymentReviewed('org-r', 'p-flag', 'user-1'));
    await assert.rejects(withFakeStore(db, () => paystack.markPaymentReviewed('org-r', 'p-flag', 'user-2')), (e) => e.statusCode === 409 && /already/.test(e.message));
    assert.strictEqual(db.re_payments.find((p) => p.id === 'p-flag').reviewed_by, 'user-1', 'a second reviewer never overwrites the first');
    await assert.rejects(withFakeStore(db, () => paystack.markPaymentReviewed('org-r', 'p-plain', 'user-1')), (e) => e.statusCode === 400);
    await assert.rejects(withFakeStore(db, () => paystack.markPaymentReviewed('org-r', 'p-void', 'user-1')), (e) => e.statusCode === 409 && /voided/.test(e.message));
    await assert.rejects(withFakeStore(db, () => paystack.markPaymentReviewed('org-r', 'p-other-org', 'user-1')), (e) => e.statusCode === 404);
    assert.strictEqual(db.re_payments.find((p) => p.id === 'p-other-org').reviewed_at, null, 'another workspace\'s row was not touched');
  });

  await testAsync('two reviewers clicking together: exactly one wins', async () => {
    const db = reviewDb();
    const outcomes = await withFakeStore(db, () => Promise.allSettled([
      paystack.markPaymentReviewed('org-r', 'p-flag', 'user-1'),
      paystack.markPaymentReviewed('org-r', 'p-flag', 'user-2'),
    ]));
    assert.strictEqual(outcomes.filter((o) => o.status === 'fulfilled').length, 1);
  });

  await testAsync('MUTATION: a claim that does not require "not yet reviewed" lets a second reviewer overwrite the first — the test above would catch it', async () => {
    const mutant = loadMutant('services/paystackService.js', [[
      "    .not('review_reason', 'is', null)\n    .is('reviewed_at', null)\n    .is('voided_at', null)\n    .select('id, schedule_id, amount, review_reason, reviewed_at, reviewed_by')",
      "    .not('review_reason', 'is', null)\n    .is('voided_at', null)\n    .select('id, schedule_id, amount, review_reason, reviewed_at, reviewed_by')",
    ]]);
    const db = reviewDb();
    await withFakeStore(db, () => mutant.markPaymentReviewed('org-r', 'p-flag', 'user-1'));
    await withFakeStore(db, () => mutant.markPaymentReviewed('org-r', 'p-flag', 'user-2')).catch(() => {});
    assert.strictEqual(db.re_payments.find((p) => p.id === 'p-flag').reviewed_by, 'user-2', 'the mutant overwrites, so the real assertion (user-1 stands) fails on it');
  });

  // The route, over HTTP, with the real permission gate and the real audit write.
  async function postReview(db, role, paymentId) {
    const paymentsRouter = require('../routes/payments');
    const app = express();
    app.use((req, _res, next) => {
      req.orgId = 'org-r'; req.userId = 'user-1'; req.orgRole = role; req.orgBranchPermissions = null;
      req.user = { id: 'user-1', email: 'director@example.test' }; next();
    });
    app.use('/', paymentsRouter);
    app.use((err, _req, res, _next) => res.status(err.statusCode || 500).json({ error: err.message, code: err.code }));
    const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    try {
      return await withFakeStore(db, async () => {
        const res = await fetch(`http://127.0.0.1:${server.address().port}/${paymentId}/review`, { method: 'POST' });
        await sleep(30); // audit() is fire-and-forget
        return { status: res.status, body: await res.json() };
      });
    } finally { server.close(); }
  }

  await testAsync('POST /payments/:id/review: owner and sales director may; collections, a rep, documentation and a branch manager get 403 and nothing changes', async () => {
    for (const role of ['collections', 'sales_rep', 'documentation', 'branch_manager']) {
      const db = reviewDb();
      const r = await postReview(db, role, 'p-flag');
      assert.strictEqual(r.status, 403, role);
      assert.strictEqual(db.re_payments.find((p) => p.id === 'p-flag').reviewed_at, null, `${role} changed nothing`);
    }
    for (const role of ['owner', 'sales_director']) {
      const db = reviewDb();
      const r = await postReview(db, role, 'p-flag');
      assert.strictEqual(r.status, 200, role);
      assert.ok(r.body.reviewed_at);
    }
  });

  await testAsync('the audit entry names the payment and the reviewer — never a buyer', async () => {
    const db = reviewDb();
    db.re_customers = [{ id: 'c1', organization_id: 'org-r', full_name: 'Ngozi Okafor' }];
    await postReview(db, 'owner', 'p-flag');
    const entry = db.re_audit_log.find((a) => a.action === 'payment.reviewed');
    assert.ok(entry, 'an audit entry was written');
    const text = JSON.stringify(entry);
    assert.ok(text.includes('p-flag'.slice(0, 8)) || entry.entity_id === null || /p-flag/.test(text), 'names the payment');
    assert.ok(text.includes('director@example.test'), 'names the reviewer');
    assert.ok(!/Ngozi|Okafor/.test(text), 'no buyer name');
    assert.strictEqual(entry.entity_type, 're_payments');
    assert.strictEqual(entry.reversible, false);
  });

  await testAsync('GET /payments/schedule carries flagged_payments per installment: live flagged ones only, with the reviewed state', async () => {
    const paymentsRouter = require('../routes/payments');
    const sched = (id, n) => ({
      id, organization_id: 'org-r', installment_number: n, due_date: '2026-12-01', amount_due: 100, status: 'paid', plan_id: 'pl',
      re_installment_plans: { status: 'active', reservation_id: 'r1', re_reservations: { id: 'r1', status: 'confirmed', re_customers: {}, re_units: {} } },
    });
    const db = {
      re_installment_schedule: [sched('s1', 1), sched('s2', 2), sched('s3', 3)],
      re_payments: [
        flagged({ id: 'pf1', schedule_id: 's1' }),
        flagged({ id: 'pf2', schedule_id: 's2', reviewed_at: '2026-12-02T10:00:00Z', reviewed_by: 'user-1' }),
        flagged({ id: 'pv', schedule_id: 's3', voided_at: '2026-12-01T00:00:00Z' }),
        flagged({ id: 'pn', schedule_id: 's3', review_reason: null }),
      ],
    };
    const app = express();
    app.use((req, _res, next) => { req.orgId = 'org-r'; req.userId = 'u'; req.orgRole = 'collections'; req.orgBranchPermissions = null; next(); });
    app.use('/', paymentsRouter);
    app.use((err, _req, res, _next) => res.status(500).json({ error: err.message }));
    const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    let rows;
    try { rows = await withFakeStore(db, async () => (await fetch(`http://127.0.0.1:${server.address().port}/schedule`)).json()); } finally { server.close(); }
    const byId = Object.fromEntries(rows.map((r) => [r.id, r.flagged_payments]));
    assert.deepStrictEqual(byId.s1.map((f) => [f.id, f.reviewed_at]), [['pf1', null]]);
    assert.deepStrictEqual(byId.s2.map((f) => [f.id, Boolean(f.reviewed_at)]), [['pf2', true]]);
    assert.deepStrictEqual(byId.s3, [], 'a voided or unflagged payment is not a flag');
    assert.match(byId.s1[0].reason, /USD/);
  });

  await testAsync('before the migrations: a missing review column never breaks a page — 105 missing keeps the flag, 104 missing shows no flag', async () => {
    const saved = supabaseAdmin.from;
    const seen = [];
    const stub = (failOn) => (table) => {
      const q = { cols: '' };
      const chain = {
        select(cols) { q.cols = cols; seen.push(cols); return chain; },
        then(resolve, reject) {
          const missing = failOn.some((c) => q.cols.includes(c));
          return Promise.resolve(missing
            ? { data: null, error: { code: '42703', message: 'column does not exist' } }
            : { data: [{ id: 'pf1', schedule_id: 's1', review_reason: 'why' }], error: null }).then(resolve, reject);
        },
      };
      for (const m of ['eq', 'in', 'not', 'is']) chain[m] = () => chain;
      return chain;
    };
    try {
      supabaseAdmin.from = stub(['reviewed_at']);
      const only104 = await paystack.loadReviewFlags('org-r', ['s1']);
      assert.deepStrictEqual(only104.get('s1'), [{ id: 'pf1', reason: 'why', reviewed_at: null }], '105 missing: the badge still shows, reviewable state absent');
      supabaseAdmin.from = stub(['reviewed_at', 'review_reason']);
      const neither = await paystack.loadReviewFlags('org-r', ['s1']);
      assert.strictEqual(neither.size, 0, '104 missing: no flag, no throw');
      supabaseAdmin.from = () => { throw new Error('boom'); };
      await assert.rejects(paystack.loadReviewFlags('org-r', ['s1']), /boom/, 'only a missing column is swallowed — a thrown error is not hidden');
    } finally { supabaseAdmin.from = saved; }
  });

  // Both codes are real: 42703 from Postgres on a SELECT, PGRST204 from PostgREST
  // on an UPDATE whose payload names a column the schema cache does not have
  // (the second one is what staging actually returned before 105 was applied).
  for (const [code, message] of [['42703', 'column "reviewed_at" does not exist'], ['PGRST204', "Could not find the 'reviewed_at' column of 're_payments' in the schema cache"]]) {
    await testAsync(`marking reviewed before migration 105 (${code}) answers 503 MIGRATION_PENDING, not a 500`, async () => {
      const saved = supabaseAdmin.from;
      const chain = {
        update() { return chain; }, select() { return chain; },
        maybeSingle: async () => ({ data: null, error: { code, message } }),
      };
      for (const m of ['eq', 'not', 'is']) chain[m] = () => chain;
      supabaseAdmin.from = () => chain;
      try {
        await assert.rejects(paystack.markPaymentReviewed('org-r', 'p-flag', 'u'), (e) => e.statusCode === 503 && e.code === 'MIGRATION_PENDING');
      } finally { supabaseAdmin.from = saved; }
    });
  }

  test('the screens show the badge in the Payments list, the buyer\'s installments and the schedule drawer; only payments.review sees the action', () => {
    const screens = readFrontend('screens.js');
    assert.ok(/row\.review_reason && !row\.voided_at/.test(screens), 'Payments history row');
    assert.ok(/reviewFlagHtml\(s\.flagged_payments\)/g.test(screens) && screens.match(/reviewFlagHtml\(s\.flagged_payments\)/g).length === 2, 'buyer drawer row and schedule drawer row');
    assert.ok(/R\.ctl\('payment\.review', '<button type="button" class="btn-quiet" data-review-mark=/.test(screens));
    assert.deepStrictEqual(require('../../frontend/controls').CONTROLS['payment.review'].needs, ['payments.review']);
    assert.ok(/wireReviewFlags\(panel\.body, function \(\) \{ openCustomer\(id\); \}\)/.test(screens));
    assert.ok(/wireReviewFlags\(view, function \(id, result\)/.test(screens), 'Payments history re-renders in place');
    assert.ok(/needReview \? 'Hide' : 'Show'/.test(screens), 'a flagged paid installment is not hidden behind the folded group');
    assert.ok(/\.badge\.review-needed/.test(readFrontend('realestate.css')));
  });

  // ═══ 2. The localhost API trap ═══════════════════════════════════════════
  section('Frontend API base — a local page never defaults to localhost:4000 (the dev server on the production database)');

  const runConfig = (text, { hostname, port = '', sameOriginFlag = false }) => {
    const win = { location: { hostname, port } };
    if (sameOriginFlag) win.__SAME_ORIGIN_API__ = true;
    vm.runInNewContext(text, { window: win, console: { warn() {} } });
    return win.__API_BASE__;
  };
  const PROD_API = /^https:\/\/[^/]+onrender\.com\/api$/;
  // Every place a page can be opened from, and what is allowed to come back.
  const LOCAL_PAGES = [
    { hostname: 'localhost', port: '4000' }, // npm start: API and app, one process
    { hostname: 'localhost', port: '4001' }, // staging
    { hostname: 'localhost', port: '5173' }, // any tool-picked port
    { hostname: '127.0.0.1', port: '8080' },
    { hostname: '[::1]', port: '3000' },
    { hostname: '', port: '' },              // file://
    { hostname: 'localhost', port: '4001', sameOriginFlag: true },
  ];
  const trapViolations = (text) => LOCAL_PAGES
    .map((page) => ({ page, base: runConfig(text, page) }))
    .filter(({ base }) => base !== '/api');

  test('every local page, on any port, talks to the server that served it ("/api") — nothing is guessed', () => {
    assert.deepStrictEqual(trapViolations(readFrontend('config.js')), []);
  });

  test('the production frontend is unaffected: a non-local host still gets the production API', () => {
    for (const hostname of ['archta.vercel.app', 'app.archta.example', 'my-preview-abc.vercel.app']) {
      assert.match(runConfig(readFrontend('config.js'), { hostname, port: '' }), PROD_API, hostname);
    }
    assert.match(runConfig(readFrontend('config.js'), { hostname: 'archta.vercel.app', port: '443' }), PROD_API);
  });

  test('MUTATION: the old rule (any local port but 4000 → http://localhost:4000/api) is caught by the check above', () => {
    const real = require('./support/sourceText').lf(readFrontend('config.js'));
    const target = "window.__API_BASE__ = (sameOrigin || isLocal) ? '/api' : PRODUCTION_API;";
    assert.strictEqual(real.split(target).length - 1, 1);
    const old = real.replace(target, "window.__API_BASE__ = sameOrigin ? '/api' : (isLocal ? 'http://localhost:4000/api' : PRODUCTION_API);");
    const bad = trapViolations(old);
    assert.ok(bad.length >= 3, `the old rule must fail on several local pages, failed on ${bad.length}`);
    assert.ok(bad.every(({ base }) => /localhost:4000/.test(base)));
  });

  test('no frontend script hardcodes localhost:4000 in code (realestate.js falls back to the same origin too)', () => {
    for (const name of ['config.js', 'realestate.js', 'screens.js', 'portal.js', 'sign.js', 'admin.js', 'offline-queue.js', 'service-worker.js']) {
      assert.ok(!/localhost:4000/.test(codeOnly(readFrontend(name))), `${name} must not hardcode localhost:4000`);
    }
    assert.ok(/var API_BASE = window\.__API_BASE__ \|\| '\/api';/.test(readFrontend('realestate.js')));
  });

  // ═══ 3. Month boundaries are Africa/Lagos ════════════════════════════════
  section('Money months — dashboard, group dashboard and forecast bucket by the Africa/Lagos month, not UTC');

  test('lagosTime: which Lagos day or month an instant is in, and when a Lagos day begins', () => {
    assert.strictEqual(lagos.lagosDateOf('2026-11-30T22:30:00Z'), '2026-11-30', '23:30 Lagos on the last day: still November');
    assert.strictEqual(lagos.lagosDateOf('2026-11-30T23:30:00+00:00'), '2026-12-01', '00:30 Lagos on the 1st: already December');
    assert.strictEqual(lagos.lagosDateOf('2026-11-30T23:30:00.000Z').slice(0, 7), '2026-12');
    assert.strictEqual(lagos.lagosMonthOf('2026-12-31T23:05:00Z'), '2027-01', '23:05 UTC on 31 Dec is 00:05 Lagos on 1 Jan');
    for (const bad of [null, undefined, '', 'not a date']) assert.strictEqual(lagos.lagosDateOf(bad), null);
    assert.strictEqual(lagos.lagosDayStartInstant('2026-12-01'), '2026-11-30T23:00:00.000Z');
    assert.strictEqual(lagos.lagosDayStartInstant('2027-01-01'), '2026-12-31T23:00:00.000Z');
    for (const d of ['2026-12-01', '2027-01-01', '2028-02-29', '2028-03-01', '2026-06-30', '2026-07-01']) {
      const start = Date.parse(lagos.lagosDayStartInstant(d));
      assert.strictEqual(lagos.lagosDateOf(new Date(start)), d, `${d} begins at its own start instant`);
      assert.notStrictEqual(lagos.lagosDateOf(new Date(start - 1)), d, `one millisecond earlier is the previous day (${d})`);
    }
    assert.throws(() => lagos.lagosDayStartInstant('December'), /expected YYYY-MM-DD/);
  });

  // ── Group dashboard ────────────────────────────────────────────────────
  const groupDb = (payments) => ({
    parent_organizations: [{ id: 'grp', owner_id: 'owner-1', name: 'G', created_at: '2026-01-01T00:00:00Z' }],
    teams: [{ id: 'br1', name: 'Branch 1', parent_organization_id: 'grp' }],
    // Audit C1-M12 (Phase 3 F item 10): a group owner sees a branch only while they still own it.
    team_members: [{ id: 'tm-br1', team_id: 'br1', user_id: 'owner-1', role: 'owner', status: 'active' }],
    re_units: [{ organization_id: 'br1', list_price: 1000000 }],
    re_reservations: [], re_customers: [{ organization_id: 'br1', id: 'c1' }],
    re_payments: payments.map(([amount, paid_at], i) => ({ id: `gp${i}`, organization_id: 'br1', amount, paid_at, voided_at: null })),
  });
  const groupMonth = async (service, payments, now) => {
    const quiet = console.warn; console.warn = () => {};
    try {
      const out = await withFakeStore(groupDb(payments), () => service.getDashboard('owner-1', new Date(now)));
      return { month: out.branches[0].collected_this_month, total: out.branches[0].collected_total };
    } finally { console.warn = quiet; }
  };
  const GROUP_CASES = [
    {
      name: 'a payment at 00:30 Lagos on the 1st (23:30 UTC the day before) is in the NEW month, and 23:30 Lagos on the last day is in the OLD one',
      now: '2026-12-15T10:00:00Z',
      payments: [[100000, '2026-11-30T23:30:00.000Z'], [200000, '2026-11-30T22:30:00.000Z'], [400000, '2026-12-10T09:00:00.000Z']],
      expectMonth: 500000, expectTotal: 700000,
    },
    {
      name: '23:30 Lagos on the last day of a month — the same day in UTC — is still in that month while it is that month',
      now: '2026-11-30T22:40:00Z', // 23:40 Lagos on 30 Nov
      payments: [[200000, '2026-11-30T22:30:00.000Z'], [70000, '2026-11-05T09:00:00.000Z']],
      expectMonth: 270000, expectTotal: 270000,
    },
    {
      name: 'in the first minutes of a Lagos month that is still the previous UTC day, "this month" is the NEW month',
      now: '2026-12-31T23:10:00Z', // 00:10 Lagos on 1 Jan 2027
      payments: [[300000, '2026-12-20T09:00:00.000Z'], [50000, '2026-12-31T23:05:00.000Z']],
      expectMonth: 50000, expectTotal: 350000,
    },
  ];
  const groupService = require('../services/groupService');
  for (const c of GROUP_CASES) {
    await testAsync(`group dashboard: ${c.name}`, async () => {
      const got = await groupMonth(groupService, c.payments, c.now);
      assert.deepStrictEqual(got, { month: c.expectMonth, total: c.expectTotal });
    });
  }

  await testAsync('MUTATION (group): dating money by its UTC day is caught by the cases above', async () => {
    const mutant = loadMutant('services/financeFigures.js', [['date: isUndated(p) ? null : lagosDateOf(p.paid_at),', 'date: isUndated(p) ? null : String(p.paid_at).slice(0, 10),']]);
    const failing = [];
    for (const c of GROUP_CASES) {
      const book = mutant.buildBook({ payments: c.payments.map(([amount, paid_at], i) => ({ id: `gp${i}`, amount, paid_at })) }, { now: new Date(c.now) });
      if (mutant.summarize(book).collected_this_month !== c.expectMonth) failing.push(c.name.slice(0, 40));
    }
    assert.ok(failing.length >= 2, `the UTC version must fail the Lagos-boundary cases; it failed ${failing.length}`);
  });

  // ── Dashboard ─────────────────────────────────────────────────────────
  const dashboardMonth = async (router, payments) => {
    const seed = { re_payments: payments.map((p, i) => ({ id: `dp${i}`, organization_id: 'org-1', voided_at: null, ...p })) };
    return withFakeStore(seed, async () => {
      const app = express();
      app.use((req, _res, next) => { req.orgId = 'org-1'; req.userId = 'u-1'; req.orgRole = 'collections'; req.orgBranchPermissions = null; next(); });
      app.use('/', router);
      app.use((err, _req, res, _next) => res.status(500).json({ error: err.message }));
      const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
      try { return (await (await fetch(`http://127.0.0.1:${server.address().port}/`)).json()).collected_this_month; } finally { server.close(); }
    });
  };
  const thisLagosMonthStart = Date.parse(lagos.lagosDayStartInstant(lagos.monthStartOfDate(overdueSvc.lagosToday())));
  const atOffset = (ms) => new Date(thisLagosMonthStart + ms).toISOString();
  const DASH_PAYMENTS = [
    { amount: 1000, paid_at: atOffset(30 * 60_000) },        // 00:30 Lagos on the 1st — this month
    { amount: 5000, paid_at: atOffset(3 * 3_600_000) },      // 03:00 Lagos on the 1st — this month
    { amount: 70000, paid_at: atOffset(-30 * 60_000) },      // 23:30 Lagos on the last day of last month — NOT this month
  ];
  const dashboardRouter = require('../routes/dashboard');

  await testAsync('GET /dashboard: collected this month starts at the Lagos month\'s first instant, so 00:30 Lagos on the 1st counts and 23:30 the night before does not', async () => {
    assert.strictEqual(await dashboardMonth(dashboardRouter, DASH_PAYMENTS), 6000);
  });

  await testAsync('MUTATION (dashboard): dating money by its UTC day drops the 00:30 Lagos payment — caught', async () => {
    const mutant = loadMutant('services/financeFigures.js', [['date: isUndated(p) ? null : lagosDateOf(p.paid_at),', 'date: isUndated(p) ? null : String(p.paid_at).slice(0, 10),']]);
    const book = mutant.buildBook({ payments: DASH_PAYMENTS.map((p, i) => ({ id: `dp${i}`, ...p })) });
    assert.strictEqual(mutant.summarize(book).collected_this_month, 5000, 'the mutant misses the first hour — the real test (6000) would fail on it');
  });

  // ── Forecast ──────────────────────────────────────────────────────────
  const forecastDb = (payments) => ({
    re_projects: [{ id: 'pj', organization_id: 'org-f', status: 'active', name: 'P', total_units: 5 }],
    re_reservations: [{
      id: 'r1', organization_id: 'org-f', status: 'confirmed', customer_id: 'c1',
      re_units: { project_id: 'pj', list_price: 1000 },
      re_installment_plans: [{ id: 'pl', status: 'active', total_amount: 1000, re_installment_schedule: [{ id: 's1', amount_due: 100, status: 'paid', due_date: '2026-11-01', paid_at: null }] }],
    }],
    re_customers: [],
    re_payments: payments.map(([amount, paid_at], i) => ({ id: `fp${i}`, organization_id: 'org-f', schedule_id: 's1', amount, paid_at, voided_at: null })),
  });
  const FORECAST_NOW = new Date('2026-12-15T10:00:00Z');
  const FORECAST_PAYMENTS = [[100, '2026-11-30T23:30:00.000Z'], [200, '2026-11-30T22:30:00.000Z'], [400, '2026-12-10T09:00:00.000Z']];
  const monthlyOf = async (service) => {
    const state = await withFakeStore(forecastDb(FORECAST_PAYMENTS), () => service.gatherForecastState('org-f', FORECAST_NOW));
    return state.overall.monthly_collections_last_12;
  };

  await testAsync('forecast: monthly collections are Lagos months — 00:30 Lagos on 1 Dec is December\'s, 23:30 Lagos on 30 Nov is November\'s', async () => {
    assert.deepStrictEqual(await monthlyOf(fc), [{ month: '2026-11', amount: 200 }, { month: '2026-12', amount: 500 }]);
  });

  await testAsync('MUTATION (forecast): bucketing by the first seven characters of the UTC timestamp moves the 00:30 payment into November — caught', async () => {
    const mutant = loadMutant('services/forecastService.js', [["const month = lagosMonthOf(payment.paid_at) || '';", "const month = String(payment.paid_at || '').slice(0, 7);"]]);
    assert.deepStrictEqual(await monthlyOf(mutant), [{ month: '2026-11', amount: 300 }, { month: '2026-12', amount: 400 }]);
  });

  // due 30 Nov; paid 23:30 UTC on the due date = 00:30 Lagos on 1 Dec (late), or
  // 22:30 UTC = 23:30 Lagos on the due date (on time). Three resolved installments
  // make a window, so a buyer who paid every one on time has a best run of 100%.
  const onTimeBook = (paidStamp) => {
    const mk = (due) => ({ id: due, due_date: due, amount_due: 100, status: 'paid', paid_at: paidStamp(due) });
    return {
      reservations: [{
        id: 'r1', status: 'confirmed', customer_id: 'c1', sales_rep_id: null, project_id: 'pA', default_risk_score: null, escalation_stage: 'none',
        plans: [{ id: 'pl', status: 'active', schedule: [mk('2026-09-30'), mk('2026-10-31'), mk('2026-11-30')] }],
      }],
      payments: [], outcomes: [],
      customers: [{ id: 'c1', full_name: 'A', credit_score: 100, promise_reliability_score: null }],
      projects: [{ id: 'pA', name: 'Alpha' }], reps: [],
    };
  };
  const afterMidnightLagos = (due) => `${due}T23:30:00.000Z`;  // 00:30 Lagos the NEXT day — late
  const beforeMidnightLagos = (due) => `${due}T22:30:00.000Z`; // 23:30 Lagos on the due date — on time
  const bestRun = (service, stamp) => service.buildRevenueModel(onTimeBook(stamp), { now: FORECAST_NOW }).buyerProb.get('c1').best;

  test('forecast: paid 23:30 Lagos on the due date is ON TIME; paid 00:30 Lagos the next day is LATE (23:30 UTC on the due date)', () => {
    assert.strictEqual(bestRun(fc, beforeMidnightLagos), 1, 'three on-time payments: a best run of 100%');
    assert.ok(bestRun(fc, afterMidnightLagos) < 1, 'three payments an hour after midnight Lagos are late, not on time');
  });

  test('MUTATION (forecast): reading the paid day as the UTC date turns three late payments into a perfect run — caught', () => {
    const mutant = loadMutant('services/forecastService.js', [["const paidDay = (row) => lagosDateOf(row.paid_at) || '';", "const paidDay = (row) => String(row.paid_at || '').slice(0, 10);"]]);
    assert.strictEqual(bestRun(mutant, afterMidnightLagos), 1, 'the mutant calls the late book perfect — the real assertion (< 1) fails on it');
  });

  test('the credit score on-time test uses the Lagos day too (it feeds the forecast per-buyer probability)', () => {
    const { computeFromHistory } = require('../services/creditScoreService');
    const history = (stamp) => ({
      reservations: [{ escalation_stage: 'none', re_installment_plans: [{ re_installment_schedule: [{ status: 'paid', due_date: '2026-11-30', paid_at: stamp }] }] }],
      promises: [], hardshipCount: 0,
    });
    assert.strictEqual(computeFromHistory(history('2026-11-30T22:30:00.000Z')).breakdown.default_history.default_events, 0, '23:30 Lagos on the due date: on time');
    assert.strictEqual(computeFromHistory(history('2026-11-30T23:30:00.000Z')).breakdown.default_history.default_events, 1, '00:30 Lagos the next day: late');
  });

  test('a UTC month or day is never derived from a payment timestamp on the dashboard, group or forecast paths (static guard)', () => {
    const bad = /paid_at[^;\n]*\.slice\(0,\s*(7|10)\)|\.toISOString\(\)\.slice\(0,\s*10\)\s*;\s*\n\s*const monthStart/;
    for (const file of ['routes/dashboard.js', 'services/groupService.js', 'services/forecastService.js']) {
      assert.ok(!bad.test(codeOnly(readSrc(file))), `${file} slices a UTC timestamp for a month/day`);
    }
    for (const file of ['services/escrowService.js', 'services/forecastService.js', 'services/groupService.js']) {
      assert.ok(!/new Intl\.DateTimeFormat/.test(codeOnly(readSrc(file))), `${file} must use utils/lagosTime, not its own formatter`);
    }
    assert.ok(/require\('\.\.\/utils\/lagosTime'\)/.test(readSrc('services/escrowService.js')), 'escrow shares the one definition');
  });
}

// ─────────────────────────────────────────────────────────────────────────
// Follow-up batch — the remaining Lagos-time money figures (investor report,
// payments list filters, rep performance / leaderboard, the AI assistant's
// month and "yesterday"), GET /payments naming its columns, and the phone
// layout of the payments history.
// ─────────────────────────────────────────────────────────────────────────
async function runLagosMoneyFollowUpTests() {
  const express = require('express');
  const nodeFs = require('fs');
  const Module = require('module');
  const lagos = require('../utils/lagosTime');
  const { supabaseRaw } = require('../middleware/orgContext');
  const srcPath = (rel) => path.join(__dirname, '..', rel);
  const readSrc = (rel) => nodeFs.readFileSync(srcPath(rel), 'utf8');
  const readFrontend = (name) => nodeFs.readFileSync(path.join(__dirname, '..', '..', 'frontend', name), 'utf8');
  const codeOnly = (text) => text.split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
  const quiet = async (fn) => {
    const warn = console.warn; console.warn = () => {};
    try { return await fn(); } finally { console.warn = warn; }
  };
  function loadMutant(rel, replacements) {
    const file = srcPath(rel);
    let text = nodeFs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
    for (const [from, to] of replacements) {
      assert.strictEqual(text.split(from).length - 1, 1, `mutation target must occur exactly once in ${rel}: ${from}`);
      text = text.replace(from, () => to);
    }
    const m = new Module(file, module);
    m.filename = file;
    m.paths = Module._nodeModulePaths(path.dirname(file));
    m._compile(text, file);
    return m.exports;
  }

  section('Lagos time — the money figures that were still reading the UTC day (investor report, payments list, rep performance, AI assistant)');

  test('lagosTime.dateRangeBounds: a bare from/to is a LAGOS day; a timestamp or a non-date passes through untouched', () => {
    assert.deepStrictEqual(lagos.dateRangeBounds('2026-12-01', '2026-12-31'),
      { gte: '2026-11-30T23:00:00.000Z', lt: '2026-12-31T23:00:00.000Z', lte: null });
    assert.deepStrictEqual(lagos.dateRangeBounds('2026-12-31', '2026-12-31'),
      { gte: '2026-12-30T23:00:00.000Z', lt: '2026-12-31T23:00:00.000Z', lte: null }, 'one day: 00:00 Lagos to the next 00:00 Lagos');
    assert.deepStrictEqual(lagos.dateRangeBounds('2026-12-01T05:00:00Z', '2026-12-31T05:00:00Z'),
      { gte: '2026-12-01T05:00:00Z', lt: null, lte: '2026-12-31T05:00:00Z' });
    assert.deepStrictEqual(lagos.dateRangeBounds(null, undefined), { gte: null, lt: null, lte: null });
    assert.deepStrictEqual(lagos.dateRangeBounds('2026-13-45', 'tomorrow'), { gte: '2026-13-45', lt: null, lte: 'tomorrow' },
      'a value that is not a real date is not rewritten; the database refuses it as it always did');
    assert.strictEqual(lagos.addDays('2026-12-31', 1), '2027-01-01');
    assert.strictEqual(lagos.addDays('2028-03-01', -1), '2028-02-29');
    assert.ok(lagos.isBareDate('2028-02-29') && !lagos.isBareDate('2027-02-29') && !lagos.isBareDate('2026-12-01T00:00:00Z'));
  });

  // ── 1. Payments list: from / to ─────────────────────────────────────────
  const payRow = (id, paid_at, over = {}) => ({
    id, organization_id: 'org-p', schedule_id: `s-${id}`, amount: 100, method: 'bank_transfer', paid_at, created_at: paid_at,
    overpayment: 0, reallocated_from_payment_id: null, voided_at: null, void_reason: null, payer_name: null,
    vat_rate: null, vat_amount: null, vat_inclusive: null, idempotency_key: 'k-secret', provider_currency: null,
    review_reason: null, reviewed_at: null, reviewed_by: 'u-reviewer', deleted_at: null, deleted_by: null, ...over,
  });
  async function getPayments(router, db, role, query = '', wrap = null) {
    const app = express();
    app.use((req, _res, next) => { req.orgId = 'org-p'; req.userId = 'u-1'; req.orgRole = role; req.orgBranchPermissions = null; req.user = { id: 'u-1', email: 'x@example.test' }; next(); });
    app.use('/', router);
    app.use((err, _req, res, _next) => res.status(err.statusCode || 500).json({ error: err.message, code: err.code }));
    const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    try {
      return await withFakeStore(db, async () => {
        const restore = wrap ? wrap() : null;
        try {
          const res = await fetch(`http://127.0.0.1:${server.address().port}/${query}`);
          return { status: res.status, body: await res.json() };
        } finally { if (restore) restore(); }
      });
    } finally { server.close(); }
  }
  const paymentsRouter = require('../routes/payments');
  const RANGE_DB = () => ({
    re_payments: [
      payRow('before', '2026-11-30T22:30:00.000Z'),      // 23:30 Lagos on 30 Nov
      payRow('first-hour', '2026-11-30T23:30:00.000Z'),  // 00:30 Lagos on 1 Dec
      payRow('mid', '2026-12-15T09:00:00.000Z'),
      payRow('last-hour', '2026-12-31T22:30:00.000Z'),   // 23:30 Lagos on 31 Dec
      payRow('after', '2026-12-31T23:30:00.000Z'),       // 00:30 Lagos on 1 Jan
    ],
  });
  const idsOf = (res) => res.body.map((p) => p.id).sort();

  await testAsync('GET /payments?from=2026-12-01&to=2026-12-31 is the whole Lagos month: 00:30 Lagos on the 1st is in, 23:30 Lagos on the 31st is in, the hour either side is out', async () => {
    const res = await getPayments(paymentsRouter, RANGE_DB(), 'owner', '?from=2026-12-01&to=2026-12-31');
    assert.strictEqual(res.status, 200);
    assert.deepStrictEqual(idsOf(res), ['first-hour', 'last-hour', 'mid']);
  });

  await testAsync('GET /payments: a single day (from = to) is that Lagos day, midnight to midnight', async () => {
    const res = await getPayments(paymentsRouter, RANGE_DB(), 'owner', '?from=2026-12-31&to=2026-12-31');
    assert.deepStrictEqual(idsOf(res), ['last-hour']);
  });

  await testAsync('GET /payments: a full timestamp is still trusted as given', async () => {
    const res = await getPayments(paymentsRouter, RANGE_DB(), 'owner', '?from=2026-12-15T00:00:00.000Z&to=2026-12-31T22:30:00.000Z');
    assert.deepStrictEqual(idsOf(res), ['last-hour', 'mid']);
  });

  await testAsync('MUTATION (payments list): reading a bare from as midnight UTC drops 00:30 Lagos on the 1st, and the UTC next-day for `to` lets in 00:30 Lagos on 1 Jan — both caught', async () => {
    const mutant = loadMutant('routes/payments.js', [[
      'const bounds = dateRangeBounds(req.query.from, req.query.to);',
      "const bounds = { gte: req.query.from || null, lt: req.query.to ? new Date(Date.parse(req.query.to + 'T00:00:00.000Z') + 86400000).toISOString() : null, lte: null };",
    ]]);
    const res = await getPayments(mutant, RANGE_DB(), 'owner', '?from=2026-12-01&to=2026-12-31');
    assert.deepStrictEqual(idsOf(res), ['after', 'last-hour', 'mid'],
      'the old reading loses first-hour and gains after — the real assertion (first-hour, last-hour, mid) fails on it');
  });

  // The call the 'flaky' staging check made: from = to = one day. Walk payments
  // across each Lagos midnight (an ordinary day, a month end, a year end) from 90
  // minutes before to 90 minutes after, in 5-minute steps and at +-1 ms. The
  // expected side of the line is decided by comparing instants against the
  // boundary written out by hand, NOT by calling lagosDateOf, so the check does
  // not grade the helper with itself.
  const BOUNDARIES = [
    { name: 'an ordinary day (Lagos midnight into 10 Dec)', at: '2026-12-09T23:00:00.000Z', before: '2026-12-09', after: '2026-12-10' },
    { name: 'a month end (into 1 Dec)', at: '2026-11-30T23:00:00.000Z', before: '2026-11-30', after: '2026-12-01' },
    { name: 'a year end (into 1 Jan 2027)', at: '2026-12-31T23:00:00.000Z', before: '2026-12-31', after: '2027-01-01' },
  ];
  const OFFSETS_MIN = [];
  for (let m = -90; m <= 90; m += 5) OFFSETS_MIN.push(m);
  for (const b of BOUNDARIES) {
    await testAsync(`GET /payments?from=D&to=D across ${b.name}: every payment from 90 minutes before to 90 minutes after lands on exactly one side, and the instant itself opens the new day`, async () => {
      const boundary = Date.parse(b.at);
      const offsetsMs = [...OFFSETS_MIN.map((m) => m * 60_000), -1, 1];
      const db = { re_payments: offsetsMs.map((ms) => payRow(`o${ms}`, new Date(boundary + ms).toISOString())) };
      const wantAfter = offsetsMs.filter((ms) => ms >= 0).map((ms) => `o${ms}`).sort();
      const wantBefore = offsetsMs.filter((ms) => ms < 0).map((ms) => `o${ms}`).sort();
      for (let i = 0; i < 10; i += 1) {
        const after = await getPayments(paymentsRouter, db, 'owner', `?from=${b.after}&to=${b.after}`);
        const before = await getPayments(paymentsRouter, db, 'owner', `?from=${b.before}&to=${b.before}`);
        assert.strictEqual(after.status, 200, `iteration ${i}: status`);
        assert.strictEqual(before.status, 200, `iteration ${i}: status`);
        assert.deepStrictEqual(idsOf(after), wantAfter, `iteration ${i}: the new day`);
        assert.deepStrictEqual(idsOf(before), wantBefore, `iteration ${i}: the old day`);
      }
    });
  }

  // A fixed "now" at 23:59, 00:00 and 00:01 Lagos. The route has no clock of its
  // own, so "today" is what a client computes from that now (overdueService
  // .lagosToday, cross-checked against the hand-written Lagos day), and the
  // payments are the ones recorded at that now and an hour and a minute either side.
  const overdueSvcNow = require('../services/overdueService');
  const FIXED_NOWS = [];
  for (const b of [...BOUNDARIES, { name: 'a February end (into 1 Mar 2027)', at: '2027-02-28T23:00:00.000Z', before: '2027-02-28', after: '2027-03-01' }]) {
    const boundary = Date.parse(b.at);
    for (const [label, minutes] of [['23:59 Lagos', -1], ['00:00 Lagos', 0], ['00:01 Lagos', 1]]) {
      FIXED_NOWS.push({ title: `${label} — ${b.name}`, now: new Date(boundary + minutes * 60_000), day: minutes < 0 ? b.before : b.after, boundary, b });
    }
  }
  for (const f of FIXED_NOWS) {
    await testAsync(`owner GET /payments?from=today&to=today x30 with now fixed at ${f.title}`, async () => {
      assert.strictEqual(overdueSvcNow.lagosToday(f.now), f.day, 'the hand-written Lagos day and lagosToday agree about this instant');
      const offsets = [-60, -1, 0, 1, 60].map((m) => m * 60_000);
      const stamps = offsets.map((ms) => new Date(f.now.getTime() + ms).toISOString());
      const db = { re_payments: stamps.map((iso, i) => payRow(`n${i}`, iso)) };
      const want = stamps
        .map((iso, i) => ({ i, day: Date.parse(iso) < f.boundary ? f.b.before : f.b.after }))
        .filter((x) => x.day === f.day).map((x) => `n${x.i}`).sort();
      assert.ok(want.length >= 1, 'the fixture has payments on the day being asked for');
      const failures = [];
      for (let i = 0; i < 30; i += 1) {
        const res = await getPayments(paymentsRouter, db, 'owner', `?from=${f.day}&to=${f.day}`);
        if (res.status !== 200 || JSON.stringify(idsOf(res)) !== JSON.stringify(want)) failures.push({ i, status: res.status, body: JSON.stringify(res.body).slice(0, 200) });
      }
      assert.deepStrictEqual(failures, [], `want ${want.join(',')}`);
    });
  }

  await testAsync('GET /payments?from=D&to=D, 30 identical calls at once: every one answers 200 with the same rows', async () => {
    const boundary = Date.parse('2026-12-09T23:00:00.000Z');
    const db = { re_payments: [-61, -1, 0, 1, 59].map((m) => payRow(`c${m}`, new Date(boundary + m * 60_000).toISOString())) };
    const calls = await Promise.all(Array.from({ length: 30 }, () => getPayments(paymentsRouter, db, 'owner', '?from=2026-12-10&to=2026-12-10')));
    assert.ok(calls.every((c) => c.status === 200 && Array.isArray(c.body)), 'all 30 are 200 with an array');
    for (const c of calls) assert.deepStrictEqual(idsOf(c), ['c0', 'c1', 'c59']);
  });

  // ── 2. GET /payments names its columns ──────────────────────────────────
  // A capturing wrapper over the fake store: records each select() string, and
  // can make the database "lack" a column the way a database without
  // migration 104 / 105 does (PostgREST 42703).
  const captureSelects = (lacking = () => false, errorFor = null) => {
    const selects = [];
    return {
      selects,
      wrap: () => {
        const inner = supabaseRaw.from;
        supabaseRaw.from = (table) => {
          const b = inner(table);
          if (table !== 're_payments') return b;
          const realSelect = b.select;
          b.select = (cols) => {
            selects.push(cols);
            const failure = errorFor ? errorFor(cols) : (lacking(cols) ? { code: '42703', message: 'column re_payments.reviewed_at does not exist' } : null);
            if (failure) {
              const dead = new Proxy({}, { get: (_t, k) => (k === 'then' ? (res, rej) => Promise.resolve({ data: null, error: failure }).then(res, rej) : () => dead) });
              return dead;
            }
            return realSelect(cols);
          };
          return b;
        };
        return () => { supabaseRaw.from = inner; };
      },
    };
  };
  // The top-level column names of a select string (embedded resources dropped).
  const columnsOf = (select) => {
    const out = [];
    let depth = 0;
    let current = '';
    for (const ch of select) {
      if (ch === '(') depth += 1;
      if (ch === ')') depth -= 1;
      if (ch === ',' && depth === 0) { out.push(current.trim()); current = ''; } else current += ch;
    }
    out.push(current.trim());
    return out.filter((c) => c && !c.includes('('));
  };

  await testAsync('GET /payments selects named columns, never *, and never organization_id, idempotency_key or the soft-delete stamp', async () => {
    const cap = captureSelects();
    const res = await getPayments(paymentsRouter, RANGE_DB(), 'owner', '', cap.wrap);
    assert.strictEqual(res.status, 200);
    assert.strictEqual(cap.selects.length, 1, 'one query when every column exists');
    const cols = columnsOf(cap.selects[0]);
    assert.ok(!cols.includes('*'), 'no select(*)');
    for (const banned of ['organization_id', 'idempotency_key', 'deleted_at', 'deleted_by']) assert.ok(!cols.includes(banned), banned);
    for (const needed of ['id', 'schedule_id', 'amount', 'method', 'paid_at', 'voided_at', 'void_reason', 'review_reason', 'reviewed_at']) {
      assert.ok(cols.includes(needed), `${needed} is still returned — the payments screens read it`);
    }
  });

  await testAsync('reviewed_by (a user id) is requested only for a role that may review: owner and sales director yes; collections, a sales rep and a branch manager no', async () => {
    const asked = {};
    for (const role of ['owner', 'sales_director', 'collections', 'sales_rep', 'branch_manager']) {
      const cap = captureSelects();
      const res = await getPayments(paymentsRouter, RANGE_DB(), role, '', cap.wrap);
      assert.strictEqual(res.status, 200, role);
      const cols = columnsOf(cap.selects[0]);
      asked[role] = cols.includes('reviewed_by');
      assert.ok(cols.includes('reviewed_at'), `${role} still sees whether a flag was reviewed`);
    }
    assert.deepStrictEqual(asked, { owner: true, sales_director: true, collections: false, sales_rep: false, branch_manager: false });
  });

  await testAsync('with a store that honours the column list (as PostgREST does), a role without payments.review gets no reviewed_by key at all, and the owner does', async () => {
    const db = { re_payments: [payRow('p1', '2026-12-05T09:00:00.000Z', { review_reason: 'x', reviewed_at: '2026-12-06T09:00:00.000Z' })] };
    const honouring = () => {
      const base = supabaseRaw.from;
      supabaseRaw.from = (table) => {
        const b = base(table);
        if (table !== 're_payments') return b;
        const sel = b.select;
        const then = b.then;
        let keep = null;
        b.select = (cols) => { keep = columnsOf(cols); return sel(cols); };
        b.then = (res, rej) => then.call(b, (r) => res(r && Array.isArray(r.data) && keep
          ? { ...r, data: r.data.map((row) => Object.fromEntries(Object.entries(row).filter(([k]) => keep.includes(k)))) }
          : r), rej);
        return b;
      };
      return () => { supabaseRaw.from = base; };
    };
    const collections = await getPayments(paymentsRouter, db, 'collections', '', honouring);
    assert.ok(!('reviewed_by' in collections.body[0]), 'no reviewed_by for collections');
    assert.ok(!('idempotency_key' in collections.body[0]) && !('organization_id' in collections.body[0]));
    assert.strictEqual(collections.body[0].reviewed_at, '2026-12-06T09:00:00.000Z');
    const owner = await getPayments(paymentsRouter, db, 'owner', '', honouring);
    assert.strictEqual(owner.body[0].reviewed_by, 'u-reviewer');
  });

  await testAsync('a database without migration 127 (no provider_status), 126 (no received_on), 105 (no reviewed_at) or 104 (no review_reason) still serves the list: the column set steps down', async () => {
    const capP = captureSelects((cols) => /provider_status/.test(cols));
    const resP = await getPayments(paymentsRouter, RANGE_DB(), 'owner', '', capP.wrap);
    assert.strictEqual(resP.status, 200);
    assert.strictEqual(capP.selects.length, 2);
    assert.ok(!/provider_status/.test(capP.selects[1]) && /received_on/.test(capP.selects[1]), 'only 127\'s columns dropped');

    const cap0 = captureSelects((cols) => /received_on/.test(cols));
    const res0 = await getPayments(paymentsRouter, RANGE_DB(), 'owner', '', cap0.wrap);
    assert.strictEqual(res0.status, 200);
    assert.strictEqual(cap0.selects.length, 3);
    assert.ok(!/received_|provider_status/.test(cap0.selects[2]) && /reviewed_at/.test(cap0.selects[2]), 'only 126\'s and 127\'s columns dropped');

    const cap = captureSelects((cols) => /reviewed_at/.test(cols));
    const res = await getPayments(paymentsRouter, RANGE_DB(), 'owner', '', cap.wrap);
    assert.strictEqual(res.status, 200);
    assert.strictEqual(cap.selects.length, 4);
    assert.ok(!/reviewed_at|reviewed_by|received_|provider_status/.test(cap.selects[3]) && /review_reason/.test(cap.selects[3]));

    const cap2 = captureSelects((cols) => /review_reason|reviewed_at/.test(cols));
    const res2 = await getPayments(paymentsRouter, RANGE_DB(), 'collections', '', cap2.wrap);
    assert.strictEqual(res2.status, 200);
    assert.strictEqual(cap2.selects.length, 5);
    assert.ok(!/review|received_|provider_status/.test(cap2.selects[4]) && /schedule_id/.test(cap2.selects[4]) && /amount/.test(cap2.selects[4]), 'base columns only');
  });

  await testAsync('an error that is not a missing column is not swallowed by the step-down', async () => {
    const cap = captureSelects(() => false, () => ({ code: '57014', message: 'canceling statement due to statement timeout' }));
    const res = await getPayments(paymentsRouter, RANGE_DB(), 'owner', '', cap.wrap);
    assert.strictEqual(res.status, 500);
    assert.strictEqual(cap.selects.length, 1, 'tried once, not retried with fewer columns');
  });

  test('the payments list never goes back to select(*), and the history screen reads only columns the list returns', () => {
    const route = codeOnly(readSrc('routes/payments.js'));
    const listStart = route.indexOf("router.get('/', requirePermission('payments.read')");
    const listEnd = route.indexOf("router.get('/schedule'");
    assert.ok(listStart > 0 && listEnd > listStart);
    assert.ok(!/select\(\s*['"`]\*/.test(route.slice(listStart, listEnd)), "GET / must not select('*')");
    const returned = new Set(['id', 'schedule_id', 'amount', 'paystack_reference', 'method', 'paid_at', 'created_at', 'overpayment', 'reallocated_from_payment_id',
      'voided_at', 'void_reason', 'payer_name', 'vat_rate', 'vat_amount', 'vat_inclusive', 'provider_currency', 'review_reason', 'reviewed_at', 'reviewed_by',
      'received_on', 'received_reason', 'provider_status', 'provider_status_at', 're_installment_schedule']);
    const screens = readFrontend('screens.js');
    const history = screens.slice(screens.indexOf("if (tab === 'history')"), screens.indexOf("if (['all', 'overdue', 'due_week']"));
    const used = new Set([...history.matchAll(/\brow\.([a-z_]+)/g)].map((m) => m[1]));
    for (const col of used) assert.ok(returned.has(col), `the history screen reads row.${col}, which GET /payments does not return`);
    assert.ok(used.size >= 6, 'the check found the columns the screen reads');
  });

  // ── 3. Investor report ──────────────────────────────────────────────────
  const investor = require('../services/investorReportService');
  const investorDb = (payments) => ({
    re_projects: [{ id: 'pj', organization_id: 'org-i', name: 'Alpha', location: 'Lekki', status: 'active', total_units: 5 }],
    re_units: [{ id: 'u1', organization_id: 'org-i', project_id: 'pj', status: 'sold', list_price: 1000 }],
    re_reservations: [{ id: 'r1', organization_id: 'org-i', status: 'confirmed', unit_id: 'u1', created_at: '2026-01-01T00:00:00Z', re_units: { project_id: 'pj', list_price: 1000 },
      re_installment_plans: [{ id: 'ipl', status: 'active', total_amount: 100000,
        re_installment_schedule: [{ id: 'is1', due_date: '2027-06-01', amount_due: 100000, status: 'pending' }] }] }],
    re_contractor_payments: [],
    re_payments: payments.map(([amount, paid_at], i) => ({
      id: `ip${i}`, organization_id: 'org-i', schedule_id: 'is1', amount, vat_amount: null, paid_at, voided_at: null,
      re_installment_schedule: { re_installment_plans: { re_reservations: { property_type: 'off_plan', re_units: { project_id: 'pj' } } } },
    })),
  });
  const investorRow = async (service, payments, options) => quiet(async () => {
    const report = await withFakeStore(investorDb(payments), () => service.getInvestorReport('org-i', null, options));
    return { month: report.projects[0].collected_this_month, total: report.projects[0].collected_total };
  });
  const INV_PAYMENTS = [[100, '2026-11-30T23:30:00.000Z'], [200, '2026-11-30T22:30:00.000Z'], [400, '2026-12-10T09:00:00.000Z']];

  await testAsync('investor report: "collected this month" is the Lagos month — 00:30 Lagos on 1 Dec counts as December, 23:30 Lagos on 30 Nov as November', async () => {
    assert.deepStrictEqual(await investorRow(investor, INV_PAYMENTS, { now: new Date('2026-12-15T10:00:00Z') }), { month: 500, total: 700 });
  });

  await testAsync('investor report: in the first minutes of a Lagos month that is still the previous UTC day, "this month" is the new month', async () => {
    const payments = [[300, '2026-12-20T09:00:00.000Z'], [50, '2026-12-31T23:05:00.000Z']];
    assert.deepStrictEqual(await investorRow(investor, payments, { now: new Date('2026-12-31T23:10:00Z') }), { month: 50, total: 350 });
  });

  await testAsync('investor report: a from/to window is Lagos days — the whole of the last day is in (it used to end at its own midnight UTC)', async () => {
    const payments = [[1, '2026-11-30T22:30:00.000Z'], [2, '2026-11-30T23:30:00.000Z'], [4, '2026-12-15T09:00:00.000Z'], [8, '2026-12-31T22:30:00.000Z'], [16, '2026-12-31T23:30:00.000Z']];
    const got = await investorRow(investor, payments, { from: '2026-12-01', to: '2026-12-31', now: new Date('2027-01-05T10:00:00Z') });
    assert.strictEqual(got.total, 2 + 4 + 8);
  });

  await testAsync('MUTATION (investor report): the UTC day of paid_at, and a window that stops short of its last day, are both caught', async () => {
    const figuresMutant = (from, to) => loadMutant('services/financeFigures.js', [[from, to]]);
    const linked = (payments) => ({
      reservations: [{ id: 'r1', status: 'confirmed', re_installment_plans: [{ id: 'ipl', status: 'active', total_amount: 100000, re_installment_schedule: [{ id: 'is1', due_date: '2027-06-01', amount_due: 100000, status: 'pending' }] }] }],
      payments: payments.map(([amount, paid_at], i) => ({ id: `ip${i}`, schedule_id: 'is1', amount, paid_at })),
    });
    const day = figuresMutant('date: isUndated(p) ? null : lagosDateOf(p.paid_at),', 'date: isUndated(p) ? null : String(p.paid_at).slice(0, 10),');
    assert.strictEqual(day.summarize(day.buildBook(linked(INV_PAYMENTS), { now: new Date('2026-12-15T10:00:00Z') })).collected_this_month, 400,
      'the UTC day pushes the 00:30 payment into November — the real assertion (500) fails on it');
    const short = figuresMutant('c.date > end) continue;', 'c.date >= end) continue;');
    const payments = [[2, '2026-11-30T23:30:00.000Z'], [8, '2026-12-31T22:30:00.000Z']];
    const book = short.buildBook(linked(payments), { now: new Date('2027-01-05T10:00:00Z') });
    assert.strictEqual(short.collectedBetween(book, '2026-12-01', '2026-12-31').amount, 2, 'the last day is lost — the real answer is 10');
  });

  // ── 4. Rep performance (month start) and the leaderboard period ─────────
  const commission = require('../services/commissionService');
  const repDb = (reservations) => ({
    re_sales_reps: [{ id: 'rep1', organization_id: 'org-c', active: true, commission_rate: 2, users: { id: 'u9', full_name: 'Ada', email: 'ada@example.test' } }],
    re_reservations: reservations.map(([id, created_at]) => ({ id, organization_id: 'org-c', sales_rep_id: 'rep1', status: 'confirmed', created_at, re_units: { list_price: 100, project_id: 'pj' }, re_installment_plans: [] })),
    re_commissions: [],
  });
  const thisMonthCount = async (service, reservations, now) => quiet(async () => {
    const rows = await withFakeStore(repDb(reservations), () => service.repPerformance('org-c', { now: new Date(now) }));
    return rows[0].reservations_this_month;
  });

  await testAsync('rep performance: a deal logged at 00:30 Lagos on the 1st (23:30 UTC the day before) is this month\'s, and one at 23:30 Lagos on the last day is last month\'s', async () => {
    const reservations = [['a', '2026-11-30T23:30:00.000Z'], ['b', '2026-11-30T22:30:00.000Z'], ['c', '2026-12-10T09:00:00.000Z']];
    assert.strictEqual(await thisMonthCount(commission, reservations, '2026-12-15T10:00:00Z'), 2);
  });

  await testAsync('rep performance: at 00:10 Lagos on 1 Jan (still 31 Dec in UTC) "this month" is January — only the deal logged after midnight Lagos counts', async () => {
    const reservations = [['a', '2026-12-20T09:00:00.000Z'], ['b', '2026-12-31T23:05:00.000Z']];
    assert.strictEqual(await thisMonthCount(commission, reservations, '2026-12-31T23:10:00Z'), 1);
  });

  await testAsync('MUTATION (rep performance): the UTC month start and the UTC day of created_at are caught', async () => {
    const mutant = loadMutant('services/commissionService.js', [
      ['const monthStartIso = monthStartOfDate(lagosToday(now));', 'const monthStart = new Date(now); monthStart.setUTCDate(1); const monthStartIso = monthStart.toISOString().slice(0, 10);'],
      ["(lagosDateOf(r.created_at) || '') >= monthStartIso", "(r.created_at || '').slice(0, 10) >= monthStartIso"],
    ]);
    assert.strictEqual(await thisMonthCount(mutant, [['a', '2026-11-30T23:30:00.000Z'], ['b', '2026-11-30T22:30:00.000Z'], ['c', '2026-12-10T09:00:00.000Z']], '2026-12-15T10:00:00Z'), 1,
      'the mutant calls the 00:30 deal November\'s — the real answer is 2');
    assert.strictEqual(await thisMonthCount(mutant, [['a', '2026-12-20T09:00:00.000Z'], ['b', '2026-12-31T23:05:00.000Z']], '2026-12-31T23:10:00Z'), 2,
      'the mutant\'s month is still December at 00:10 Lagos on 1 Jan — the real answer is 1');
  });

  const leaderboardDeals = async (service, reservations, range) => quiet(async () => {
    const rows = await withFakeStore(repDb(reservations), () => service.leaderboard('org-c', range));
    return rows[0].deals_closed;
  });
  const LB = [['in-first', '2026-11-30T23:30:00.000Z'], ['out-before', '2026-11-30T22:30:00.000Z'], ['in-last', '2026-12-31T22:30:00.000Z'], ['out-after', '2026-12-31T23:30:00.000Z']];

  await testAsync('leaderboard: a Reports period of bare dates (1 Dec to 31 Dec) is the Lagos month — both edge deals in, both a minute outside out', async () => {
    assert.strictEqual(await leaderboardDeals(commission, LB, { from: '2026-12-01', to: '2026-12-31' }), 2);
  });

  await testAsync('MUTATION (leaderboard): bare dates read as midnight UTC lose both edge deals — caught', async () => {
    const mutant = loadMutant('services/commissionService.js', [['const bounds = dateRangeBounds(from, to);', 'const bounds = { gte: from || null, lt: null, lte: to || null };']]);
    assert.strictEqual(await leaderboardDeals(mutant, LB, { from: '2026-12-01', to: '2026-12-31' }), 0, 'the real answer is 2');
  });

  // ── 5. AI assistant: this month / last month, same day, "yesterday" ─────
  const assistant = require('../services/aiAssistantService');
  const sameDayDb = (payments) => ({ re_payments: payments.map(([amount, paid_at], i) => ({ id: `ap${i}`, organization_id: 'org-a', amount, paid_at, voided_at: null })) });
  const sameDay = async (service, payments, now) => withFakeStore(sameDayDb(payments), () => service.sameDayMonthOverMonthCollections('org-a', new Date(now)));
  const AI_PAYMENTS = [
    [1, '2026-10-31T22:30:00.000Z'],   // 23:30 Lagos on 31 Oct — October, before last month's window
    [2, '2026-10-31T23:30:00.000Z'],   // 00:30 Lagos on 1 Nov — the FIRST hour of last month
    [4, '2026-11-15T14:00:00.000Z'],   // afternoon of the same day number last month
    [8, '2026-11-15T23:30:00.000Z'],   // 00:30 Lagos on 16 Nov — after "the same point"
    [16, '2026-11-30T22:30:00.000Z'],  // 23:30 Lagos on 30 Nov
    [32, '2026-11-30T23:30:00.000Z'],  // 00:30 Lagos on 1 Dec — this month
    [64, '2026-12-10T09:00:00.000Z'],
  ];

  await testAsync('AI assistant, same point last month: this month starts at 00:00 Lagos on the 1st, and last month\'s window runs from its first Lagos hour to the END of the same day number', async () => {
    assert.deepStrictEqual(await sameDay(assistant, AI_PAYMENTS, '2026-12-15T10:00:00Z'),
      { this_month_to_date: 32 + 64, last_month_same_point: 2 + 4 });
  });

  await testAsync('AI assistant, month-end: on the 31st, last month (30 days) is compared to its own last day, never 1 Dec', async () => {
    const payments = [[1, '2026-11-30T14:00:00.000Z'], [2, '2026-12-01T10:00:00.000Z'], [4, '2026-12-20T10:00:00.000Z']];
    const got = await sameDay(assistant, payments, '2026-12-31T10:00:00Z');
    assert.strictEqual(got.last_month_same_point, 1, '1 Dec 10:00 UTC is this month — it is not "the 31st of November"');
    assert.strictEqual(got.this_month_to_date, 2 + 4);
  });

  await testAsync('MUTATION (AI assistant): the old bare-date window, and the unclamped day, are both caught', async () => {
    const oldWindow = loadMutant('services/aiAssistantService.js', [[
      'finance.collectedBetween(book, lastMonthStart, lastMonthSameDay).amount',
      'finance.collectedBetween(book, lastMonthStart, addDays(lastMonthSameDay, -1)).amount',
    ]]);
    assert.strictEqual((await sameDay(oldWindow, AI_PAYMENTS, '2026-12-15T10:00:00Z')).last_month_same_point, 2,
      'a window that stops short loses the whole of the same day — the real answer is 6');
    const unclamped = loadMutant('services/aiAssistantService.js', [['const lastMonthSameDay = candidate > lastMonthLastDay ? lastMonthLastDay : candidate;', 'const lastMonthSameDay = candidate;']]);
    const payments = [[1, '2026-11-30T14:00:00.000Z'], [2, '2026-12-01T10:00:00.000Z']];
    assert.strictEqual((await sameDay(unclamped, payments, '2026-12-31T10:00:00Z')).last_month_same_point, 3, 'the unclamped day reaches into this month — the real answer is 1');
  });

  // "A Stable buyer just missed a payment": installments overdue as of yesterday (Lagos), for
  // a buyer whose latest fresh Payment Stress category is Stable. The category is read from the
  // snapshot (written today by the 07:00 job, before this runs), not the credit score.
  const missedStableDb = (extra = {}) => ({
    re_installment_schedule: [
      { id: 's14', organization_id: 'org-a', status: 'overdue', due_date: '2026-12-14', re_installment_plans: { re_reservations: { re_customers: { id: 'cA', full_name: 'Ada' } } } },
      { id: 's13', organization_id: 'org-a', status: 'overdue', due_date: '2026-12-13', re_installment_plans: { re_reservations: { re_customers: { id: 'cB', full_name: 'Bayo' } } } },
    ],
    re_payment_stress_snapshots: [
      { id: 'n1', organization_id: 'org-a', customer_id: 'cA', generated_on: '2026-12-15', category: 'stable', points: 0, evidence: {} },
      { id: 'n2', organization_id: 'org-a', customer_id: 'cB', generated_on: '2026-12-15', category: 'stable', points: 0, evidence: {} },
    ],
    re_customers: [], re_reservations: [],
    ...extra,
  });
  const newDefaulters = (service, now, db = missedStableDb()) => withFakeStore(db, () => service.findNewlyMissedStableBuyers('org-a', new Date(now)));

  await testAsync('AI assistant, "yesterday": at 00:30 Lagos on 15 Dec (23:30 UTC on the 14th) yesterday is the 14th, not the 13th', async () => {
    assert.deepStrictEqual(await newDefaulters(assistant, '2026-12-14T23:30:00Z'), ['Ada']);
    assert.deepStrictEqual(await newDefaulters(assistant, '2026-12-15T10:00:00Z'), ['Ada'], 'mid-day: the same answer');
  });

  await testAsync('MUTATION (AI assistant "yesterday"): the UTC date a day ago names the 13th in that hour — caught', async () => {
    const mutant = loadMutant('services/aiAssistantService.js', [['const yesterday = addDays(lagosToday(now), -1);', 'const yesterday = new Date(now.getTime() - 86_400_000).toISOString().slice(0, 10);']]);
    assert.deepStrictEqual(await newDefaulters(mutant, '2026-12-14T23:30:00Z'), ['Bayo'], 'the real answer is Ada');
  });

  await testAsync('AI assistant, first miss: only a buyer whose category is Stable counts — Watch or worse, Insufficient data and not-yet-assessed do not', async () => {
    const db = missedStableDb();
    db.re_installment_schedule.push({ id: 's14c', organization_id: 'org-a', status: 'overdue', due_date: '2026-12-14', re_installment_plans: { re_reservations: { re_customers: { id: 'cC', full_name: 'Chidi' } } } });
    db.re_installment_schedule.push({ id: 's14d', organization_id: 'org-a', status: 'overdue', due_date: '2026-12-14', re_installment_plans: { re_reservations: { re_customers: { id: 'cD', full_name: 'Dayo' } } } });
    db.re_installment_schedule.push({ id: 's14e', organization_id: 'org-a', status: 'overdue', due_date: '2026-12-14', re_installment_plans: { re_reservations: { re_customers: { id: 'cE', full_name: 'Efe' } } } });
    db.re_payment_stress_snapshots.push(
      { id: 'n3', organization_id: 'org-a', customer_id: 'cC', generated_on: '2026-12-15', category: 'watch', points: 1, evidence: {} },
      { id: 'n4', organization_id: 'org-a', customer_id: 'cD', generated_on: '2026-12-15', category: 'insufficient_data', points: null, evidence: {} },
      { id: 'n5', organization_id: 'org-a', customer_id: 'cA', generated_on: '2026-12-01', category: 'stable', points: 0, evidence: {} },
    );
    assert.deepStrictEqual(await newDefaulters(assistant, '2026-12-15T10:00:00Z', db), ['Ada']);
  });

  test('the insight no longer reads the credit score, and its question no longer asks who is "likely to default"', () => {
    const ai = codeOnly(readSrc('services/aiAssistantService.js'));
    assert.ok(!/credit_score|HIGH_CREDIT_THRESHOLD|likely to default|most likely/i.test(ai), 'nothing in the assistant names a credit score or predicts default');
    assert.ok(!/default_risk/.test(ai));
  });

  await testAsync('AI assistant, the month\'s collections by project filter on the Lagos month\'s first instant, not the bare date', async () => {
    const seen = [];
    await withFakeStore({ re_payments: [] }, async () => {
      const fake = supabaseRaw.from;
      supabaseRaw.from = (table) => {
        const b = fake(table);
        const g = b.gte;
        b.gte = (c, v) => { if (c === 'paid_at') seen.push(v); return g.call(b, c, v); };
        return b;
      };
      try { await assistant.gatherCategoryContext('org-a', 'collections', {}, new Date('2026-12-15T10:00:00Z')); } finally { supabaseRaw.from = fake; }
    });
    assert.deepStrictEqual(seen, ['2026-11-30T23:00:00.000Z']);
  });

  test('none of the files filters a timestamp on a bare date or reads the UTC day of one (static guard)', () => {
    const ai = codeOnly(readSrc('services/aiAssistantService.js'));
    assert.ok(!/gte\('paid_at', (thisMonthStart|lastMonthStart)\)/.test(ai) && !/lte\('paid_at', lastMonthSameDay\)/.test(ai));
    assert.ok(!/Date\.now\(\) - 86_400_000\)\.toISOString\(\)\.slice\(0, 10\)/.test(ai), 'yesterday is the Lagos day');
    assert.ok(!/paid_at[^;\n]*\.slice\(0,\s*10\)/.test(codeOnly(readSrc('services/investorReportService.js'))));
    const comm = codeOnly(readSrc('services/commissionService.js'));
    assert.ok(!/setUTCDate\(1\)/.test(comm) && !/created_at[^;\n]*\.slice\(0,\s*10\)/.test(comm));
    const route = readSrc('routes/payments.js');
    assert.ok(/dateRangeBounds/.test(route) && !/setUTCDate\(nextDay\.getUTCDate\(\) \+ 1\)/.test(route));
  });

  // ── 6. Payments history on a phone ──────────────────────────────────────
  section('Payments → History at 390px — Receipt and Void stay on screen');

  test('the history rows carry the phone-layout hooks, and the table is wrapped so the rules cannot leak onto other tables', () => {
    const screens = readFrontend('screens.js');
    const history = screens.slice(screens.indexOf("if (tab === 'history')"), screens.indexOf("if (['all', 'overdue', 'due_week']"));
    assert.ok(/<div class="pay-history-table">' \+ card\(null, table\(/.test(history), 'the card is wrapped');
    for (const hook of ['pay-history-row', 'pay-date', 'pay-buyer', 'pay-amount', 'pay-amt', 'pay-actions']) assert.ok(history.includes(hook), hook);
    assert.ok(/data-receipt/.test(history) && /data-void/.test(history), 'both actions are still rendered');
  });

  test('the card layout (grid rows, hidden header) lives inside the 640px block only; the one desktop rule just lets a void reason wrap', () => {
    const css = readFrontend('realestate.css').replace(/\r\n/g, '\n');
    const first = css.indexOf('tr.pay-history-row');
    assert.ok(first > 0);
    const mediaStart = css.lastIndexOf('@media (max-width: 640px) {', first);
    assert.ok(mediaStart > 0, 'the first row rule is inside a 640px media block');
    const mediaEnd = css.indexOf('\n}\n', mediaStart);
    for (const needle of ['tr.pay-history-row', '.pay-history-table table.data']) {
      const lastAt = css.lastIndexOf(needle);
      assert.ok(css.indexOf(needle) > mediaStart && lastAt < mediaEnd, `${needle} rules are all inside the 640px block`);
    }
    assert.ok(/tr\.pay-history-row > td\.pay-actions \{[^}]*grid-column: 1 \/ -1/.test(css), 'actions get a full-width line of their own');
    assert.ok(/\.pay-history-table table\.data thead \{ display: none; \}/.test(css));
    assert.ok(/tr\.pay-history-row > td\.hide-mobile \{ display: none; \}/.test(css), 'the block rule must not un-hide the hide-mobile columns');
    assert.ok(/td\.pay-actions \{[^}]*justify-content: flex-start/.test(css), 'actions sit left, clear of the fixed chat bubble');
    // The desktop rule: a void reason is a sentence, so it wraps instead of widening the table past its card.
    const desktop = css.indexOf('.pay-history-table td.pay-amount .cell-meta');
    assert.ok(desktop > 0 && desktop < mediaStart, 'the wrap rule is outside the phone block');
    assert.ok(/\.pay-history-table td\.pay-amount \.cell-meta \{[^}]*white-space: normal;[^}]*max-width: 280px/.test(css));
  });

  test('SHELL_CACHE moved with the CSS and JS change', () => {
    assertShellCacheAtLeast();
  });
}

// ─────────────────────────────────────────────────────────────────────────
// Payment Stress Intelligence — batch 1 (migrations/106). One category per buyer.
// ─────────────────────────────────────────────────────────────────────────
const nodeFsSync = require('fs');
// ── CORS ↔ frontend ────────────────────────────────────────────────────────
// The deployed frontend (Vercel) and API (Render) are different origins, so a
// browser sends a preflight before any request carrying a header outside the
// CORS-safelist, and refuses the call when the server's Allow-Headers omits one.
// Same-origin dev and staging never preflight, so this class of bug passes every
// local test and breaks only in production (x-idempotency-key, found live).
//
// Nothing here is a hand-written copy: the headers, methods and response reads
// are scanned out of frontend/*.js, and the allowed list is whatever the real
// server.js answers to a real OPTIONS request.
const FRONTEND_DIR = path.join(__dirname, '..', '..', 'frontend');
const CORS_SAFELISTED_REQUEST = new Set(['accept', 'accept-language', 'content-language']); // Content-Type is only safe for form types; JSON is not
const CORS_SAFELISTED_RESPONSE = new Set(['cache-control', 'content-language', 'content-length', 'content-type', 'expires', 'last-modified', 'pragma']);

function stripJsComments(src) {
  // Good enough to keep prose in comments from being read as code.
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"\\])\/\/[^\n]*/g, '$1');
}

// Balanced-brace body starting at the `{` at index `open`.
function braceBody(src, open) {
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') { depth--; if (depth === 0) return src.slice(open + 1, i); }
  }
  return '';
}

// Every request header name the frontend's own scripts can put on a fetch.
// service-worker.js is excluded: its Headers object is a stamp on a synthetic
// cached Response, never sent anywhere.
function scanFrontendRequestSurface(dir = FRONTEND_DIR) {
  const headers = new Map();   // lower-case name -> Set of files
  const methods = new Set(['GET', 'OPTIONS']);
  const responseReads = new Map();
  const add = (map, name, file) => {
    const k = String(name).toLowerCase();
    if (!map.has(k)) map.set(k, new Set());
    map.get(k).add(file);
  };
  for (const file of nodeFsSync.readdirSync(dir).filter((f) => f.endsWith('.js') && f !== 'service-worker.js')) {
    const src = stripJsComments(nodeFsSync.readFileSync(path.join(dir, file), 'utf8'));
    // headers: { ... } literals (fetch options and R.api options)
    for (const m of src.matchAll(/\bheaders\s*:\s*\{/g)) {
      const body = braceBody(src, m.index + m[0].length - 1);
      for (const k of body.matchAll(/(?:^|[,{\s])['"]?([A-Za-z][A-Za-z0-9-]*)['"]?\s*:/g)) add(headers, k[1], file);
    }
    // headers['X-Foo'] = … / headers.Authorization = …
    for (const m of src.matchAll(/\bheaders\s*\[\s*['"]([^'"]+)['"]\s*\]\s*=/g)) add(headers, m[1], file);
    for (const m of src.matchAll(/\bheaders\.([A-Za-z]+)\s*=(?!=)/g)) add(headers, m[1], file);
    // any quoted X-… literal (covers a third argument to api.post(path, body, { 'X-…': v }))
    for (const m of src.matchAll(/['"](X-[A-Za-z0-9-]+)['"]/g)) add(headers, m[1], file);
    // methods
    for (const m of src.matchAll(/\bmethod\s*:\s*['"]([A-Z]+)['"]/g)) methods.add(m[1]);
    for (const m of src.matchAll(/\b(?:api|authApi)\.(post|patch|put)\b/g)) methods.add(m[1].toUpperCase());
    if (/\bapi\.(get|del)\b/.test(src)) methods.add('GET');
    // response headers read by script
    for (const m of src.matchAll(/\.headers\.get\(\s*['"]([^'"]+)['"]/g)) add(responseReads, m[1], file);
    for (const m of src.matchAll(/getResponseHeader\(\s*['"]([^'"]+)['"]/g)) add(responseReads, m[1], file);
  }
  return { headers, methods, responseReads };
}

function missingFromAllowList(requested, allowHeaderValue) {
  const allowed = new Set(String(allowHeaderValue || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean));
  return requested.filter((h) => !allowed.has(h));
}

async function runCorsFrontendTests() {
  section('CORS ↔ frontend (a real preflight against a real server.js)');
  const http = require('http');
  const { spawn } = require('child_process');
  const serverSource = nodeFsSync.readFileSync(path.join(__dirname, '..', '..', 'server.js'), 'utf8');
  const prodOrigin = (serverSource.match(/PRODUCTION_ORIGINS\s*=\s*\[\s*['"]([^'"]+)['"]/) || [])[1];

  const surface = scanFrontendRequestSurface();
  const needed = [...surface.headers.keys()].filter((h) => !CORS_SAFELISTED_REQUEST.has(h)).sort();

  test('the scanner sees the headers the frontend is known to send (so a silent scanner cannot pass the test)', () => {
    for (const h of ['authorization', 'content-type', 'x-workspace-id', 'x-idempotency-key', 'x-expect-workspace']) {
      assert.ok(needed.includes(h), `scanner did not find ${h}; found ${needed.join(', ')}`);
    }
    for (const m of ['GET', 'POST', 'PATCH', 'PUT', 'DELETE']) assert.ok(surface.methods.has(m), `scanner did not find method ${m}`);
  });

  test('the scanner picks the idempotency header up from where it really is set', () => {
    const files = [...surface.headers.get('x-idempotency-key')];
    assert.ok(files.includes('offline-queue.js') && files.includes('screens.js'), files.join(','));
  });

  test('the comparison catches the original bug: the pre-fix allow list misses x-idempotency-key', () => {
    // X-Expect-Workspace (the offline-queue replay guard, audit C3-H1) came later
    // and is in both lists, so the one header the original bug left out stands alone.
    assert.deepStrictEqual(missingFromAllowList(needed, 'Content-Type,Authorization,X-Workspace-Id,X-Expect-Workspace'), ['x-idempotency-key']);
    assert.deepStrictEqual(missingFromAllowList(needed, 'Content-Type,Authorization,X-Workspace-Id,X-Idempotency-Key,X-Expect-Workspace'), []);
  });

  test('the production frontend origin was found in server.js', () => {
    assert.strictEqual(prodOrigin, 'https://realestate-frontend-pi.vercel.app');
  });

  // Boot the real server.js: no database is contacted, no cron is scheduled.
  const port = 20000 + Math.floor(Math.random() * 20000);
  const child = spawn(process.execPath, [path.join(__dirname, '..', '..', 'server.js')], {
    env: {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
      NODE_ENV: 'production', PORT: String(port), RE_DISABLE_CRON: 'true',
      SUPABASE_URL: 'http://127.0.0.1:9', SUPABASE_SERVICE_ROLE_KEY: 'x'.repeat(40),
      JWT_SECRET: 'test-secret-at-least-thirty-two-characters-long',
      CREDENTIALS_ENCRYPTION_KEY: process.env.CREDENTIALS_ENCRYPTION_KEY,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', (d) => { log += d; });
  child.stderr.on('data', (d) => { log += d; });
  const up = await new Promise((resolve) => {
    const t = setTimeout(() => resolve(false), 20000);
    const poll = setInterval(() => { if (/Health:/.test(log)) { clearTimeout(t); clearInterval(poll); resolve(true); } }, 50);
    child.on('exit', () => { clearTimeout(t); clearInterval(poll); resolve(false); });
  });

  const preflight = (origin, reqMethod, reqHeaders) => new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, path: '/api/re/payments/00000000-0000-4000-8000-000000000000/record', method: 'OPTIONS',
      headers: { Origin: origin, 'Access-Control-Request-Method': reqMethod, 'Access-Control-Request-Headers': reqHeaders },
    }, (res) => { res.resume(); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers })); });
    req.on('error', reject);
    req.end();
  });

  try {
    test('server.js booted for the preflight test', () => assert.ok(up, 'server.js did not boot:\n' + log.slice(-600)));
    if (up) {
      await testAsync('a preflight from the production frontend asking for every header the frontend sends is allowed', async () => {
        const r = await preflight(prodOrigin, 'POST', needed.join(','));
        assert.strictEqual(r.status, 204, JSON.stringify(r));
        assert.strictEqual(r.headers['access-control-allow-origin'], prodOrigin);
        assert.strictEqual(r.headers['access-control-allow-credentials'], 'true');
        const missing = missingFromAllowList(needed, r.headers['access-control-allow-headers']);
        assert.deepStrictEqual(missing, [], `the frontend sends ${missing.join(', ')} but Access-Control-Allow-Headers is "${r.headers['access-control-allow-headers']}"`);
      });
      await testAsync('every method the frontend uses is allowed, each as its own preflight', async () => {
        for (const method of [...surface.methods].filter((m) => m !== 'OPTIONS')) {
          const r = await preflight(prodOrigin, method, 'authorization,content-type');
          assert.strictEqual(r.status, 204, `${method}: ${r.status}`);
          const allowed = String(r.headers['access-control-allow-methods']).split(',').map((s) => s.trim());
          assert.ok(allowed.includes(method), `${method} is not in Access-Control-Allow-Methods "${r.headers['access-control-allow-methods']}"`);
        }
      });
      await testAsync('a header the frontend does not send is still refused (the list is not a wildcard)', async () => {
        const r = await preflight(prodOrigin, 'POST', 'x-not-a-real-header');
        const missing = missingFromAllowList(['x-not-a-real-header'], r.headers['access-control-allow-headers']);
        assert.deepStrictEqual(missing, ['x-not-a-real-header']);
      });
      await testAsync('an origin that is not the frontend gets no CORS grant', async () => {
        const r = await preflight('https://evil.example', 'POST', 'authorization,x-idempotency-key');
        assert.ok(!r.headers['access-control-allow-origin'], JSON.stringify(r.headers));
        assert.notStrictEqual(r.status, 204);
      });
      await testAsync('every response header the frontend reads is exposed (or CORS-safelisted)', async () => {
        const r = await preflight(prodOrigin, 'GET', 'authorization');
        // exposed headers ride on actual responses, not the preflight: ask a real one
        const actual = await new Promise((resolve, reject) => {
          http.get({ host: '127.0.0.1', port, path: '/health', headers: { Origin: prodOrigin } }, (res) => { res.resume(); res.on('end', () => resolve(res.headers)); }).on('error', reject);
        });
        const exposed = String(actual['access-control-expose-headers'] || '').split(',').map((s) => s.trim().toLowerCase());
        for (const h of surface.responseReads.keys()) {
          assert.ok(CORS_SAFELISTED_RESPONSE.has(h) || exposed.includes(h), `the frontend reads response header ${h} but it is not in Access-Control-Expose-Headers ("${actual['access-control-expose-headers']}")`);
        }
        assert.ok(r.status === 204);
      });
      await testAsync('Retry-After and Content-Disposition are exposed, for the first code that reads them', async () => {
        const actual = await new Promise((resolve, reject) => {
          http.get({ host: '127.0.0.1', port, path: '/health', headers: { Origin: prodOrigin } }, (res) => { res.resume(); res.on('end', () => resolve(res.headers)); }).on('error', reject);
        });
        const exposed = String(actual['access-control-expose-headers'] || '').toLowerCase();
        assert.ok(exposed.includes('retry-after') && exposed.includes('content-disposition'), exposed);
      });
    }
  } finally {
    child.kill();
  }
}

async function runPaymentStressTests() {
  const express = require('express');
  const nodeFs = require('fs');
  const Module = require('module');
  const lagos = require('../utils/lagosTime');
  const perms = require('../services/permissions');
  const stress = require('../services/paymentStressService');
  const cfg = require('../config/paymentStress');
  const overdueSvc = require('../services/overdueService');
  const policy = require('../services/ndprPolicy');
  const srcPath = (rel) => path.join(__dirname, '..', rel);
  const readSrc = (rel) => nodeFs.readFileSync(srcPath(rel), 'utf8');
  const readFrontend = (name) => nodeFs.readFileSync(path.join(__dirname, '..', '..', 'frontend', name), 'utf8');
  const codeOnly = (text) => text.split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
  const quiet = async (fn) => {
    const warn = console.warn; console.warn = () => {};
    try { return await fn(); } finally { console.warn = warn; }
  };
  function loadMutant(rel, replacements) {
    const file = srcPath(rel);
    let text = nodeFs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
    for (const [from, to] of replacements) {
      assert.strictEqual(text.split(from).length - 1, 1, `mutation target must occur exactly once in ${rel}: ${from}`);
      text = text.replace(from, () => to);
    }
    const m = new Module(file, module);
    m.filename = file;
    m.paths = Module._nodeModulePaths(path.dirname(file));
    m._compile(text, file);
    return m.exports;
  }

  const NOW = new Date('2026-12-10T10:00:00Z'); // 11:00 Lagos on 10 Dec — before the 18:00 cutoff
  const TODAY = '2026-12-10';
  const dayAgo = (n) => lagos.addDays(TODAY, -n);
  const fixtureDayBodies = new Map();   // kept for the clock mutation check below
  const onFixtureDay = (name, body) => { fixtureDayBodies.set(name, body); return testAsync(name, () => atClock(NOW, body)); };
  const at = (day, hhmm = '09:00') => `${day}T${hhmm}:00.000Z`;          // 10:00 Lagos that day
  const dueOf = (i) => lagos.addDays('2026-06-05', 30 * i);               // 5 Jun, 5 Jul … all in the past
  const OPEN_DUE = '2026-12-20';

  // ── fixtures ──────────────────────────────────────────────────────────
  // spec: one entry per installment, oldest first.
  //   a number          paid that many Lagos days after its due date (0 = on time)
  //   { late, pieces }  paid in pieces (amounts), the last one that many days after due
  //   { late, created } paid, but entered into the system on `created` (an imported or back-filled record)
  //   'unpaid'          past due and unpaid (the sweep may or may not have marked it overdue)
  // Always followed by one OPEN installment due 20 Dec, so the buyer has an open balance.
  function mkBuyer(id, spec, { restructuredPlan = null, extraPlans = [] } = {}) {
    const rows = []; const payments = [];
    spec.forEach((s, i) => {
      const due = dueOf(i); const rid = `${id}-r${i}`;
      if (s === 'unpaid') { rows.push({ id: rid, due_date: due, amount_due: 100000, status: 'overdue' }); return; }
      const late = typeof s === 'number' ? s : s.late;
      const paidDay = lagos.addDays(due, late);
      rows.push({ id: rid, due_date: due, amount_due: 100000, status: 'paid' });
      const pieces = (s && s.pieces) || [100000];
      pieces.forEach((amount, k) => {
        const paidAt = at(k === pieces.length - 1 ? paidDay : due, k === pieces.length - 1 ? '09:00' : '08:00');
        payments.push({ id: `${rid}-p${k}`, schedule_id: rid, amount, paid_at: paidAt, created_at: (s && s.created) || new Date(Date.parse(paidAt) + 3_600_000).toISOString() });
      });
    });
    rows.push({ id: `${id}-open`, due_date: OPEN_DUE, amount_due: 100000, status: 'pending' });
    const plans = [{ id: `${id}-plan`, status: 'active', restructured_at: null, schedule: rows }, ...extraPlans];
    if (restructuredPlan) plans.push(restructuredPlan);
    return { buyer: { id, name: `Buyer ${id}`, reservations: [{ id: `${id}-res`, status: 'confirmed', plans }] }, payments };
  }
  function mkState(items, extras) {
    extras = extras || {};
    const paymentsBySchedule = new Map();
    for (const item of items) for (const p of item.payments) {
      if (!paymentsBySchedule.has(p.schedule_id)) paymentsBySchedule.set(p.schedule_id, []);
      paymentsBySchedule.get(p.schedule_id).push(p);
    }
    const by = (m) => new Map(Object.entries(m || {}));
    return {
      today: TODAY, buyers: items.map((i) => i.buyer), paymentsBySchedule,
      promisesByCustomer: by(extras.promises), activitiesByCustomer: by(extras.activities),
      messagesByCustomer: by(extras.messages), hardshipByCustomer: by(extras.hardship),
    };
  }
  const assess = (id, spec, extras, options, now = NOW) => {
    const item = mkBuyer(id, spec, options || {});
    return stress.buildStressModel(mkState([item], extras), { now }).get(id);
  };
  const stateOf = (a, key) => a.evidence.signals[key].state;
  const ELEVATED = [0, 0, 0, 2, 6, 10];   // delays present (1) + consistency strong (2) = 3
  const brokenPromise = (daysAgo) => ({ status: 'broken', resolved_at: at(dayAgo(daysAgo)), promised_date: dayAgo(daysAgo + 2) });

  section('Payment Stress — thresholds are in one untuned constants file');

  test('every threshold lives in config/paymentStress.js, labelled untuned, and the service holds no number of its own', () => {
    assert.strictEqual(cfg.UNTUNED, true);
    const config = readSrc('config/paymentStress.js');
    assert.ok(/UNTUNED/.test(config) && /not been fitted|untuned/i.test(config), 'the file says so in words');
    const service = codeOnly(readSrc('services/paymentStressService.js'));
    for (const literal of ['180', '365', '36', '14', '60', '30', '45']) {
      assert.ok(!new RegExp(`(^|[^\\w.'])${literal}([^\\w'.]|$)`).test(service.replace(/'[^']*'/g, "''").replace(/`[^`]*`/g, '``')), `the service hard-codes ${literal}`);
    }
    assert.ok((service.match(/cfg\./g) || []).length >= 30, 'thresholds are read from the constants file');
  });

  test('the categories and points are exactly as agreed: 0 Stable, 1-2 Watch, 3-4 Elevated, 5+ Critical', () => {
    const expected = [[0, 'stable'], [1, 'watch'], [2, 'watch'], [3, 'elevated'], [4, 'elevated'], [5, 'critical'], [12, 'critical']];
    for (const [points, category] of expected) assert.strictEqual(stress.categoryFor(points), category, `${points} points`);
    assert.deepStrictEqual(cfg.CATEGORIES, ['stable', 'watch', 'elevated', 'critical', 'insufficient_data']);
    assert.strictEqual(cfg.MIN_TIMED_INSTALLMENTS, 3);
    assert.strictEqual(cfg.MIN_KNOWN_SIGNALS, 3);
    assert.strictEqual(cfg.MAX_RECORDING_LAG_HOURS, 36);
  });

  section('Payment Stress — the six signals');

  test('Stable: six on-time installments and nothing else', () => {
    const a = assess('b1', [0, 0, 0, 0, 0, 0]);
    assert.strictEqual(a.category, 'stable');
    assert.strictEqual(a.points, 0);
    assert.strictEqual(a.evidence.timed_installments, 6);
  });

  test('delays: three rising in a row ending at least 3 days late is present, ending at least 14 is strong; flat or short runs are clear', () => {
    assert.strictEqual(stateOf(assess('d1', [0, 0, 0, 2, 5]), 'delays'), 'present');
    assert.strictEqual(stateOf(assess('d2', [0, 0, 0, 3, 15]), 'delays'), 'strong', '0,3,15: run of three, latest 15 days');
    assert.strictEqual(stateOf(assess('d3', [0, 0, 2, 2, 5]), 'delays'), 'clear', '2,2 is not rising: run of two');
    assert.strictEqual(stateOf(assess('d4', [0, 0, 0, 1, 2]), 'delays'), 'clear', 'rising for three but the latest is only 2 days');
    assert.strictEqual(stateOf(assess('d5', [0, 0, 5, 3, 9]), 'delays'), 'clear', 'down then up: the run ending now is two');
    assert.strictEqual(assess('d1', [0, 0, 0, 2, 5]).evidence.signals.delays.latest_days_late, 5);
  });

  test('partial payments: one installment paid in pieces is present, two in the last six is strong', () => {
    const piece = { late: 0, pieces: [40000, 60000] };
    assert.strictEqual(stateOf(assess('p0', [0, 0, 0, 0, 0, 0]), 'partial_payments'), 'clear');
    assert.strictEqual(stateOf(assess('p1', [0, 0, 0, piece, 0, 0]), 'partial_payments'), 'present');
    assert.strictEqual(stateOf(assess('p2', [0, piece, 0, piece, 0, 0]), 'partial_payments'), 'strong');
    assert.strictEqual(assess('p2', [0, piece, 0, piece, 0, 0]).evidence.signals.partial_payments.partial_count, 2);
    assert.strictEqual(stateOf(assess('p3', [piece, 0, 0, 0, 0, 0, 0, 0]), 'partial_payments'), 'clear', 'one outside the last six does not count');
  });

  test('partial payments: a past-due installment with a part-payment against it counts', () => {
    const item = mkBuyer('pp', [0, 0, 0, 0]);
    item.buyer.reservations[0].plans[0].schedule.push({ id: 'pp-late', due_date: dayAgo(20), amount_due: 100000, status: 'overdue' });
    item.payments.push({ id: 'pp-x', schedule_id: 'pp-late', amount: 30000, paid_at: at(dayAgo(15)), created_at: at(dayAgo(15), '10:00') });
    const a = stress.buildStressModel(mkState([item]), { now: NOW }).get('pp');
    assert.strictEqual(a.evidence.signals.partial_payments.partial_count, 1);
  });

  test('consistency: the last three against the three before — a drop of 2 is present, 3 is strong, needs six timed installments', () => {
    const row = (late) => ({ days_late: late, on_time: late === 0, timed: true, resolved: true });
    const rows = (...lates) => lates.map(row);
    assert.strictEqual(stress.signalConsistency(rows(0, 0, 0, 0, 5)).state, 'unknown', 'five is not enough');
    assert.strictEqual(stress.signalConsistency(rows(0, 0, 0, 0, 0, 0)).state, 'clear');
    assert.strictEqual(stress.signalConsistency(rows(0, 0, 0, 1, 1, 1)).state, 'strong', '3 on time then 0: drop 3');
    assert.strictEqual(stress.signalConsistency(rows(0, 0, 0, 0, 1, 1)).state, 'present', '3 then 1: drop 2');
    assert.strictEqual(stress.signalConsistency(rows(0, 0, 0, 0, 0, 1)).state, 'clear', '3 then 2: drop 1');
    assert.deepStrictEqual(stress.signalConsistency(rows(0, 0, 0, 1, 1, 1)), { state: 'strong', on_time_last: 0, on_time_before: 3, group: 3 });
  });

  test('broken promises: kept only is clear, one broken in 180 days present, two strong; older ones, open ones and cancelled ones do not count', () => {
    const sig = (promises) => stress.signalPromises(promises, TODAY).state;
    assert.strictEqual(sig([]), 'unknown');
    assert.strictEqual(sig([{ status: 'kept', resolved_at: at(dayAgo(5)) }]), 'clear');
    assert.strictEqual(sig([brokenPromise(10)]), 'present');
    assert.strictEqual(sig([brokenPromise(10), brokenPromise(40)]), 'strong');
    assert.strictEqual(sig([brokenPromise(181), { status: 'kept', resolved_at: at(dayAgo(3)) }]), 'clear', 'a promise broken 181 days ago is outside the window');
    assert.strictEqual(sig([brokenPromise(180)]), 'present', 'exactly 180 days ago is inside it');
  });

  test('a promise that is not yet due is never counted as broken — it is open', () => {
    const tomorrow = lagos.addDays(TODAY, 1);
    const open = { status: 'open', resolved_at: null, promised_date: tomorrow };
    assert.strictEqual(stress.signalPromises([open], TODAY).state, 'unknown', 'open alone says nothing');
    const mixed = stress.signalPromises([open, { status: 'kept', resolved_at: at(dayAgo(4)) }], TODAY);
    assert.strictEqual(mixed.state, 'clear');
    assert.strictEqual(mixed.broken_count, 0);
    assert.strictEqual(stress.signalPromises([{ status: 'cancelled', resolved_at: at(dayAgo(4)), promised_date: dayAgo(6) }], TODAY).state, 'unknown', 'a withdrawn promise is not a broken one');
    const a = assess('pr', [0, 0, 0, 0, 0, 0], { promises: { pr: [open] } });
    assert.strictEqual(stateOf(a, 'broken_promises'), 'unknown');
  });

  test('communication gaps: unknown when nobody logged an attempt; two no-answers in 30 days present, four in 60 strong; any reply clears it', () => {
    const noAnswer = (daysAgo) => ({ outcome: 'no_answer', created_at: at(dayAgo(daysAgo)) });
    const sig = (acts, msgs = []) => stress.signalCommunication(acts, msgs, TODAY).state;
    assert.strictEqual(sig([]), 'unknown', 'silence is not a finding');
    assert.strictEqual(sig([{ outcome: null, created_at: at(dayAgo(2)) }]), 'unknown', 'a note with no outcome is not an attempt');
    assert.strictEqual(sig([noAnswer(3), noAnswer(9)]), 'present');
    assert.strictEqual(sig([noAnswer(3), noAnswer(9), noAnswer(33), noAnswer(50)]), 'strong');
    assert.strictEqual(sig([noAnswer(3), noAnswer(9)], [{ created_at: at(dayAgo(1)) }]), 'clear', 'the buyer wrote in');
    assert.strictEqual(sig([noAnswer(3), noAnswer(9), { outcome: 'promised_payment', created_at: at(dayAgo(5)) }]), 'clear', 'a logged reply');
    assert.strictEqual(sig([noAnswer(40), noAnswer(45)]), 'clear', 'two no-answers, but not within 30 days, and not four in 60');
  });

  test('restructuring: a hardship request or a restructure in the last 12 months — one present, two strong; older is clear', () => {
    const buyer = (restructured) => ({ reservations: [{ status: 'confirmed', plans: [{ status: restructured ? 'superseded' : 'active', restructured_at: restructured }] }] });
    assert.strictEqual(stress.signalRestructuring(buyer(null), [], TODAY).signal.state, 'clear');
    assert.strictEqual(stress.signalRestructuring(buyer(null), [{ created_at: at(dayAgo(100)) }], TODAY).signal.state, 'present');
    const both = stress.signalRestructuring(buyer(at(dayAgo(60))), [{ created_at: at(dayAgo(100)) }], TODAY);
    assert.strictEqual(both.signal.state, 'strong');
    assert.strictEqual(both.restructuredOn, dayAgo(60));
    assert.strictEqual(stress.signalRestructuring(buyer(at(dayAgo(400))), [{ created_at: at(dayAgo(500)) }], TODAY).signal.state, 'clear');
    assert.strictEqual(stress.signalRestructuring(buyer(at(dayAgo(400))), [], TODAY).restructuredOn, null);
  });

  test('a denied hardship request still counts: asking is the signal', () => {
    const state = mkState([mkBuyer('hd3', [0, 0, 0, 0, 0, 0])], { hardship: { hd3: [{ status: 'denied', created_at: at(dayAgo(30)) }] } });
    const c = stress.buildStressModel(state, { now: NOW }).get('hd3');
    assert.strictEqual(stateOf(c, 'restructuring'), 'present');
    assert.strictEqual(c.category, 'watch', 'one point on an otherwise clean record');
    assert.strictEqual(assess('hd2', [0, 0, 0, 0, 0, 0]).category, 'stable', 'the same record without the request');
  });

  section('Payment Stress — categories, minimum evidence, and what counts as evidence');

  test('Elevated: delays present (1) and consistency strong (2) make 3 points', () => {
    const a = assess('e1', ELEVATED);
    assert.strictEqual(a.category, 'elevated');
    assert.strictEqual(a.points, 3);
  });

  test('Critical: Elevated plus two broken promises (strong, 2) makes 5', () => {
    const a = assess('c1', ELEVATED, { promises: { c1: [brokenPromise(10), brokenPromise(40)] } });
    assert.strictEqual(a.category, 'critical');
    assert.strictEqual(a.points, 5);
  });

  test('Insufficient Data: fewer than three installments whose timing counts, even with a broken promise on file', () => {
    const a = assess('i1', [0, 4], { promises: { i1: [brokenPromise(10), brokenPromise(40)] } });
    assert.strictEqual(a.category, 'insufficient_data');
    assert.strictEqual(a.points, null, 'no points: the absence of a rating is not a score of 0');
    assert.strictEqual(a.evidence.timed_installments, 2);
  });

  test('a buyer with nothing open is not assessed at all', () => {
    const item = mkBuyer('done', [0, 0, 0, 0]);
    item.buyer.reservations[0].plans[0].schedule.pop(); // the open installment
    assert.strictEqual(stress.buildStressModel(mkState([item]), { now: NOW }).get('done'), undefined);
  });

  test('waived installments, cancelled reservations and superseded plans are not evidence', () => {
    const item = mkBuyer('w', [0, 0, 0, 0, 0, 0]);
    item.buyer.reservations[0].plans[0].schedule.push({ id: 'w-waived', due_date: dayAgo(40), amount_due: 100000, status: 'waived' });
    item.buyer.reservations.push({ id: 'w-cancelled', status: 'cancelled', plans: [{ id: 'wc', status: 'active', schedule: [{ id: 'wc1', due_date: dayAgo(50), amount_due: 1, status: 'overdue' }] }] });
    const a = stress.buildStressModel(mkState([item]), { now: NOW }).get('w');
    assert.strictEqual(a.evidence.resolved_installments, 6, 'only the six paid installments');
    assert.strictEqual(a.category, 'stable');
  });

  test('a restructure scores the NEW plan only: the abandoned plan\'s late rows are ignored, and the restructure date is carried as a note', () => {
    const old = { id: 'old', status: 'superseded', restructured_at: at(dayAgo(45)), schedule: [
      { id: 'o1', due_date: dayAgo(200), amount_due: 1, status: 'overdue' }, { id: 'o2', due_date: dayAgo(170), amount_due: 1, status: 'overdue' },
      { id: 'o3', due_date: dayAgo(140), amount_due: 1, status: 'overdue' }, { id: 'o4', due_date: dayAgo(110), amount_due: 1, status: 'overdue' },
    ] };
    const a = assess('rs', [0], null, { restructuredPlan: old });
    assert.strictEqual(a.evidence.resolved_installments, 1, 'only the new plan\'s one paid installment');
    assert.strictEqual(a.category, 'insufficient_data', 'one installment on the new plan is not enough history to rate');
    assert.strictEqual(a.evidence.restructured_on, dayAgo(45), 'the drawer says "restructured on <date>, limited history"');
    assert.strictEqual(stateOf(a, 'restructuring'), 'present', 'but the restructure itself is still a signal, carried for 12 months');
    const later = assess('rs2', [0, 0, 0, 0, 0, 0], null, { restructuredPlan: old });
    assert.strictEqual(later.category, 'watch', 'six on-time installments on the new plan: the restructure (1 point) is all that is left');
  });

  section('Payment Stress — a payment\'s timing counts only if it was entered about when it happened (36 hours)');

  test('the lag rule: entered within 36 hours counts, entered later does not', () => {
    const paid = '2026-11-01T09:00:00.000Z';
    const lag = (hours) => stress.isPromptlyRecorded({ paid_at: paid, created_at: new Date(Date.parse(paid) + hours * 3_600_000).toISOString() });
    assert.strictEqual(lag(0), true);
    assert.strictEqual(lag(36), true, 'exactly 36 hours is inside');
    assert.strictEqual(lag(36.01), false);
    assert.strictEqual(lag(24 * 40), false, 'a history import written weeks later');
    assert.strictEqual(lag(-5), true, 'a future-dated paid_at is not a back-dated record');
    assert.strictEqual(stress.isPromptlyRecorded({ paid_at: paid }), false, 'no created_at: not trusted');
    assert.strictEqual(stress.isPromptlyRecorded(null), false);
  });

  test('imported history reads Insufficient Data, not a perfect record: six on-time payments all entered on the import day', () => {
    const imported = { late: 0, created: '2026-12-01T00:00:00.000Z' };
    const a = assess('imp', [imported, imported, imported, imported, imported, imported]);
    assert.strictEqual(a.category, 'insufficient_data');
    assert.strictEqual(a.evidence.timed_installments, 0);
    assert.strictEqual(a.evidence.untimed_installments, 6, 'they are counted as resolved, just not as timing');
    const promptly = assess('prompt', [0, 0, 0, 0, 0, 0]);
    assert.strictEqual(promptly.category, 'stable', 'the same six, entered when they happened');
  });

  test('a mixed history: only the installments entered on time feed the signals', () => {
    const imported = { late: 0, created: '2026-12-01T00:00:00.000Z' };
    const a = assess('mix', [imported, imported, imported, 0, 0, 0]);
    assert.strictEqual(a.evidence.timed_installments, 3);
    assert.strictEqual(a.evidence.untimed_installments, 3);
    assert.notStrictEqual(a.category, 'insufficient_data', 'three trustworthy installments is the floor');
  });

  test('days late are counted in Lagos days: 00:30 Lagos the day after the due date is one day late, 23:30 Lagos on the day is on time', () => {
    const buyer = (paidAt, due) => {
      const row = { id: 'x1', due_date: due, amount_due: 100000, status: 'paid' };
      const b = { id: 'x', reservations: [{ id: 'xr', status: 'confirmed', plans: [{ status: 'active', schedule: [row] }] }] };
      const pays = new Map([['x1', [{ amount: 100000, paid_at: paidAt, created_at: new Date(Date.parse(paidAt) + 600_000).toISOString() }]]]);
      return stress.evaluateInstallments(b, pays, NOW, TODAY)[0];
    };
    assert.strictEqual(buyer('2026-11-30T22:30:00.000Z', '2026-11-30').days_late, 0, '23:30 Lagos on the due date');
    assert.strictEqual(buyer('2026-11-30T23:30:00.000Z', '2026-11-30').days_late, 1, '00:30 Lagos the next day');
  });

  test('overdue is overdueService\'s answer: due 10 Dec is not past due at 17:59 Lagos and is at 18:05', () => {
    const item = (rowStatus) => ({ id: 'ov', reservations: [{ id: 'ovr', status: 'confirmed', plans: [{ status: 'active', schedule: [{ id: 'ov1', due_date: '2026-12-10', amount_due: 1, status: rowStatus }] }] }] });
    const before = stress.evaluateInstallments(item('pending'), new Map(), new Date('2026-12-10T16:59:00Z'), '2026-12-10')[0];
    const after = stress.evaluateInstallments(item('pending'), new Map(), new Date('2026-12-10T17:05:00Z'), '2026-12-10')[0];
    assert.strictEqual(before.resolved, false, '17:59 Lagos: still inside the working day');
    assert.strictEqual(after.resolved, true, '18:05 Lagos: past the cutoff');
    assert.strictEqual(after.days_late, 0);
    assert.strictEqual(overdueSvc.isPastDue('2026-12-10', new Date('2026-12-10T16:59:00Z')), false);
  });

  await testAsync('MUTATION: a second definition of "past due" (date <= today) is caught by the cutoff test above', async () => {
    const mutant = loadMutant('services/paymentStressService.js', [['} else if (isPastDue(row.due_date, now)) {', "} else if (String(row.due_date).slice(0, 10) <= today) {"]]);
    const row = (status) => ({ id: 'ov', reservations: [{ id: 'ovr', status: 'confirmed', plans: [{ status: 'active', schedule: [{ id: 'ov1', due_date: '2026-12-10', amount_due: 1, status }] }] }] });
    const wrong = mutant.evaluateInstallments(row('pending'), new Map(), new Date('2026-12-10T16:59:00Z'), '2026-12-10')[0];
    assert.strictEqual(wrong.resolved, true, 'the mutant calls an installment due today overdue at 17:59 — the real assertion (false) fails on it');
  });

  test('static guard: no cutoff hour and no due-date comparison of its own in the service; it uses overdueService.isPastDue', () => {
    const service = codeOnly(readSrc('services/paymentStressService.js'));
    assert.ok(/isPastDue\s*\}\s*=\s*require\('\.\/overdueService'\)|\{[^}]*isPastDue[^}]*\}\s*=\s*require\('\.\/overdueService'\)/.test(service));
    assert.ok(!/DUE_CUTOFF|getHours|getUTCHours|\bcutoff\b/i.test(service), 'no cutoff logic of its own');
    assert.ok(!/due_date\)?[^;\n]*(<=|<|>=|>)\s*(today|TODAY)/.test(service), 'no due_date compared with today by hand');
  });

  await testAsync('MUTATION: dropping the 36-hour rule turns six imported payments into a perfect record — caught', async () => {
    const mutant = loadMutant('services/paymentStressService.js', [['return lagHours <= cfg.MAX_RECORDING_LAG_HOURS;', 'return true;']]);
    const imported = { late: 0, created: '2026-12-01T00:00:00.000Z' };
    const item = mkBuyer('imp', [imported, imported, imported, imported, imported, imported]);
    const a = mutant.buildStressModel(mkState([item]), { now: NOW }).get('imp');
    assert.strictEqual(a.category, 'stable', 'the mutant rates imported history "Stable" — the real answer is Insufficient Data');
  });

  await testAsync('MUTATION: lowering the minimum evidence to one installment rates a two-installment buyer — caught', async () => {
    const mutant = loadMutant('services/paymentStressService.js', [['timed.length >= cfg.MIN_TIMED_INSTALLMENTS && known >= cfg.MIN_KNOWN_SIGNALS', 'timed.length >= 1 && known >= 1']]);
    const item = mkBuyer('thin', [0, 4]);
    const a = mutant.buildStressModel(mkState([item]), { now: NOW }).get('thin');
    assert.notStrictEqual(a.category, 'insufficient_data', 'the mutant rates a buyer on two installments — the real answer is Insufficient Data');
  });

  // ═══ gather + snapshots, against the in-memory store ═════════════════════
  section('Payment Stress — gathering, snapshots, trend and tasks');

  const ORG = 'org-stress';
  const resRow = (org, id, customer, name, item, over = {}) => ({
    id, organization_id: org, customer_id: customer, status: 'confirmed',
    re_customers: { id: customer, full_name: name, erasure_partial_at: null, anonymised_at: null, ...(over.customer || {}) },
    re_installment_plans: item.buyer.reservations[0].plans.map((p) => ({
      id: p.id, status: p.status, restructured_at: p.restructured_at || null,
      re_installment_schedule: p.schedule.map((s) => ({ ...s })),
    })),
    ...(over.res || {}),
  });
  const payRows = (org, item) => item.payments.map((p) => ({ ...p, organization_id: org, voided_at: null, reallocated_from_payment_id: null }));
  const UNIQUES = { re_payment_stress_snapshots: [['organization_id', 'customer_id', 'generated_on']], re_tasks: [['organization_id', 'title']] };
  const emptyDb = () => ({
    re_reservations: [], re_payments: [], re_payment_promises: [], re_activities: [], re_messages: [], re_hardship_requests: [],
    re_payment_stress_snapshots: [], re_tasks: [], re_decision_ledger: [], re_action_outcomes: [], re_audit_log: [], re_customers: [],
    re_installment_schedule: [],
  });
  function dbWith(buyers) {
    const db = emptyDb();
    for (const b of buyers) {
      const item = mkBuyer(b.id, b.spec);
      db.re_reservations.push(resRow(b.org || ORG, `${b.id}-res`, b.id, b.name || `Buyer ${b.id}`, item, b.over));
      db.re_payments.push(...payRows(b.org || ORG, item));
      db.re_customers.push({ id: b.id, organization_id: b.org || ORG, full_name: b.name || `Buyer ${b.id}`, credit_score: 70 });
      for (const p of b.promises || []) db.re_payment_promises.push({ id: `${b.id}-pr${db.re_payment_promises.length}`, organization_id: b.org || ORG, customer_id: b.id, ...p });
    }
    return db;
  }
  const run = (db, fn) => withFakeStore(db, () => quiet(fn), UNIQUES);

  await testAsync('computeAndStoreForOrg: one snapshot per buyer with an open balance — not a settled buyer, an erased one, or a cancelled reservation', async () => {
    const db = dbWith([{ id: 'a', spec: [0, 0, 0, 0, 0, 0] }, { id: 'b', spec: ELEVATED }, { id: 'c', spec: [0, 4] }]);
    // a buyer whose every installment is paid (no open row)
    const settled = mkBuyer('s', [0, 0, 0]); settled.buyer.reservations[0].plans[0].schedule.pop();
    db.re_reservations.push(resRow(ORG, 's-res', 's', 'Buyer s', settled));
    // an erased buyer with an open balance
    db.re_reservations.push(resRow(ORG, 'x-res', 'x', 'Buyer x', mkBuyer('x', [0, 0, 0, 0]), { customer: { erasure_partial_at: '2026-11-01T00:00:00Z' } }));
    // a cancelled reservation with an open balance
    db.re_reservations.push(resRow(ORG, 'k-res', 'k', 'Buyer k', mkBuyer('k', [0, 0, 0, 0]), { res: { status: 'cancelled' } }));
    const result = await run(db, () => stress.computeAndStoreForOrg(ORG, { now: NOW }));
    assert.strictEqual(result.inserted, 3);
    const cats = Object.fromEntries(db.re_payment_stress_snapshots.map((r) => [r.customer_id, r.category]));
    assert.deepStrictEqual(cats, { a: 'stable', b: 'elevated', c: 'insufficient_data' });
    const insufficient = db.re_payment_stress_snapshots.find((r) => r.customer_id === 'c');
    assert.strictEqual(insufficient.points, null);
    assert.ok(db.re_payment_stress_snapshots.every((r) => r.generated_on === TODAY && r.organization_id === ORG));
  });

  await testAsync('the snapshot evidence is counts and days only: no name, no naira figure', async () => {
    const db = dbWith([{ id: 'b', spec: ELEVATED, name: 'Chinedu Okafor' }]);
    await run(db, () => stress.computeAndStoreForOrg(ORG, { now: NOW }));
    const text = JSON.stringify(db.re_payment_stress_snapshots[0]);
    assert.ok(!/Chinedu|Okafor|₦|naira|100000|amount/i.test(text), text);
  });

  await testAsync('a second run on the same Lagos day adds nothing; two runs at once leave one row per buyer and neither throws', async () => {
    const db = dbWith([{ id: 'a', spec: [0, 0, 0, 0, 0, 0] }, { id: 'b', spec: ELEVATED }]);
    await run(db, () => stress.computeAndStoreForOrg(ORG, { now: NOW }));
    const again = await run(db, () => stress.computeAndStoreForOrg(ORG, { now: NOW }));
    assert.strictEqual(again.inserted, 0);
    assert.strictEqual(db.re_payment_stress_snapshots.length, 2);
    const raced = dbWith([{ id: 'a', spec: [0, 0, 0, 0, 0, 0] }, { id: 'b', spec: ELEVATED }]);
    await run(raced, () => Promise.all([stress.computeAndStoreForOrg(ORG, { now: NOW }), stress.computeAndStoreForOrg(ORG, { now: NOW })]));
    assert.strictEqual(raced.re_payment_stress_snapshots.length, 2);
  });

  await testAsync('the snapshot day is the Lagos day: a run at 00:30 Lagos on 10 Dec (23:30 UTC on the 9th) is dated 10 Dec', async () => {
    const db = dbWith([{ id: 'a', spec: [0, 0, 0, 0, 0, 0] }]);
    await run(db, () => stress.computeAndStoreForOrg(ORG, { now: new Date('2026-12-09T23:30:00Z') }));
    assert.strictEqual(db.re_payment_stress_snapshots[0].generated_on, '2026-12-10');
  });

  await testAsync('voided payments and reallocation rows are not evidence: the same history with its payments voided loses its timing', async () => {
    const db = dbWith([{ id: 'a', spec: [0, 0, 0, 0, 0, 0] }]);
    for (const p of db.re_payments) p.voided_at = '2026-12-01T00:00:00Z';
    await run(db, () => stress.computeAndStoreForOrg(ORG, { now: NOW }));
    assert.strictEqual(db.re_payment_stress_snapshots[0].category, 'insufficient_data');
    const db2 = dbWith([{ id: 'a', spec: [0, 0, 0, 0, 0, 0] }]);
    for (const p of db2.re_payments) p.reallocated_from_payment_id = 'src';
    await run(db2, () => stress.computeAndStoreForOrg(ORG, { now: NOW }));
    assert.strictEqual(db2.re_payment_stress_snapshots[0].category, 'insufficient_data');
  });

  await testAsync('tenant isolation: one workspace\'s run never reads or writes another\'s, and reads for a foreign buyer id return nothing', async () => {
    const db = dbWith([{ id: 'a', spec: ELEVATED, org: ORG }, { id: 'z', spec: ELEVATED, org: 'org-other' }]);
    await run(db, () => stress.computeAndStoreForOrg(ORG, { now: NOW }));
    assert.deepStrictEqual(db.re_payment_stress_snapshots.map((r) => [r.organization_id, r.customer_id]), [[ORG, 'a']]);
    await run(db, () => stress.computeAndStoreForOrg('org-other', { now: NOW }));
    assert.strictEqual(db.re_payment_stress_snapshots.length, 2);
    const foreign = await run(db, () => stress.getForCustomers(ORG, ['z'], { now: NOW }));
    assert.strictEqual(foreign.size, 0, 'a buyer id from another workspace returns nothing');
    const attention = await run(db, () => stress.buyersNeedingAttention(ORG, { now: NOW }));
    assert.deepStrictEqual(attention.map((a) => a.customer_id), ['a']);
  });

  await testAsync('MUTATION: a read that forgets the workspace filter leaks another workspace\'s category — caught', async () => {
    const mutant = loadMutant('services/paymentStressService.js', [[
      ".select('customer_id, generated_on, category, points, evidence')\n      .eq('organization_id', orgId).in('customer_id', ids).gte('generated_on', lookback)",
      ".select('customer_id, generated_on, category, points, evidence')\n      .in('customer_id', ids).gte('generated_on', lookback)",
    ]]);
    const db = dbWith([{ id: 'z', spec: ELEVATED, org: 'org-other' }]);
    await run(db, () => stress.computeAndStoreForOrg('org-other', { now: NOW }));
    const leaked = await run(db, () => mutant.getForCustomers(ORG, ['z'], { now: NOW }));
    assert.strictEqual(leaked.size, 1, 'the mutant returns the other workspace\'s buyer — the real answer is nothing');
  });

  // ── trend, freshness, the overdue fact ────────────────────────────────
  const snapRow = (customer, day, category, points, org = ORG) => ({ id: `${customer}-${day}`, organization_id: org, customer_id: customer, generated_on: day, category, points, evidence: { signals: {}, v: 2 } });

  await testAsync('trend: none until a snapshot at least 7 days older exists; then worse, better or same; the first snapshot shows the current value with no trend', async () => {
    const db = emptyDb();
    db.re_payment_stress_snapshots.push(
      snapRow('only', TODAY, 'watch', 1),
      snapRow('recent', TODAY, 'elevated', 3), snapRow('recent', dayAgo(3), 'watch', 1),
      snapRow('worse', TODAY, 'elevated', 3), snapRow('worse', dayAgo(8), 'watch', 1),
      snapRow('better', TODAY, 'watch', 1), snapRow('better', dayAgo(9), 'critical', 6),
      snapRow('same', TODAY, 'watch', 2), snapRow('same', dayAgo(7), 'watch', 1),
      snapRow('thin', TODAY, 'elevated', 3), snapRow('thin', dayAgo(10), 'insufficient_data', null),
    );
    const got = await run(db, () => stress.getForCustomers(ORG, ['only', 'recent', 'worse', 'better', 'same', 'thin'], { now: NOW, withTrend: true }));
    assert.strictEqual(got.get('only').trend, null);
    assert.strictEqual(got.get('only').previous, null);
    assert.strictEqual(got.get('only').category, 'watch', 'the current value is still shown');
    assert.strictEqual(got.get('recent').trend, null, 'a snapshot only 3 days older is not a trend');
    assert.strictEqual(got.get('worse').trend, 'worse');
    assert.strictEqual(got.get('worse').previous.category, 'watch');
    assert.strictEqual(got.get('better').trend, 'better');
    assert.strictEqual(got.get('same').trend, 'same', 'exactly 7 days older is enough');
    assert.strictEqual(got.get('thin').trend, null, 'Insufficient Data is not on the scale');
    assert.strictEqual(got.get('thin').previous.category, 'insufficient_data');
    const list = await run(db, () => stress.getForCustomers(ORG, ['worse'], { now: NOW }));
    assert.strictEqual(list.get('worse').trend, null, 'the list read never loads history');
  });

  await testAsync('a stale snapshot (older than three Lagos days) is not shown — "not assessed", not an old rating', async () => {
    const db = emptyDb();
    db.re_payment_stress_snapshots.push(snapRow('old', dayAgo(4), 'critical', 7), snapRow('edge', dayAgo(3), 'critical', 7));
    const got = await run(db, () => stress.getForCustomers(ORG, ['old', 'edge'], { now: NOW }));
    assert.strictEqual(got.has('old'), false);
    assert.strictEqual(got.has('edge'), true, 'exactly three days old is still fresh');
  });

  await testAsync('Insufficient Data always carries the days-overdue fact: the oldest overdue installment, in Lagos days, or 0', async () => {
    const db = emptyDb();
    db.re_payment_stress_snapshots.push(snapRow('late', TODAY, 'insufficient_data', null), snapRow('clean', TODAY, 'insufficient_data', null), snapRow('rated', TODAY, 'watch', 1));
    const plan = (cust) => ({ status: 'active', re_reservations: { customer_id: cust, status: 'confirmed' } });
    db.re_installment_schedule.push(
      { id: 'l1', organization_id: ORG, due_date: dayAgo(20), status: 'overdue', re_installment_plans: plan('late') },
      { id: 'l2', organization_id: ORG, due_date: dayAgo(5), status: 'overdue', re_installment_plans: plan('late') },
      { id: 'l3', organization_id: ORG, due_date: dayAgo(90), status: 'overdue', re_installment_plans: { status: 'superseded', re_reservations: { customer_id: 'clean', status: 'confirmed' } } },
      { id: 'l4', organization_id: ORG, due_date: dayAgo(40), status: 'overdue', re_installment_plans: plan('rated') },
    );
    const got = await run(db, () => stress.getForCustomers(ORG, ['late', 'clean', 'rated'], { now: NOW }));
    assert.strictEqual(got.get('late').days_overdue, 20, 'the oldest, as At Risk counts it');
    assert.strictEqual(got.get('clean').days_overdue, 0, 'a superseded plan\'s old row is not overdue');
    assert.strictEqual(got.get('rated').days_overdue, 40, 'EVERY category carries it, not only Insufficient Data');
    assert.strictEqual(got.get('late').missed_installments, 2);
  });

  await testAsync('buyersNeedingAttention: Elevated and Critical only, worst first, fresh only, names resolved afterwards', async () => {
    const db = emptyDb();
    db.re_payment_stress_snapshots.push(
      snapRow('e1', TODAY, 'elevated', 3), snapRow('c1', TODAY, 'critical', 5), snapRow('c2', TODAY, 'critical', 8),
      snapRow('w1', TODAY, 'watch', 2), snapRow('s1', TODAY, 'stable', 0), snapRow('i1', TODAY, 'insufficient_data', null),
      snapRow('old', dayAgo(5), 'critical', 9),
    );
    db.re_customers.push(...['e1', 'c1', 'c2', 'w1', 'old'].map((id) => ({ id, organization_id: ORG, full_name: `Name ${id}` })));
    db.re_reservations.push({ id: 'rr', organization_id: ORG, customer_id: 'c2', status: 'confirmed', re_units: { unit_number: 'A7', re_projects: { name: 'Lekki' } } });
    const list = await run(db, () => stress.buyersNeedingAttention(ORG, { limit: 5, now: NOW }));
    assert.deepStrictEqual(list.map((l) => l.customer_id), ['c2', 'c1', 'e1']);
    assert.strictEqual(list[0].customer_name, 'Name c2');
    assert.strictEqual(list[0].unit_number, 'A7');
    assert.strictEqual(list[0].category_label, 'Critical');
    const limited = await run(db, () => stress.buyersNeedingAttention(ORG, { limit: 1, now: NOW }));
    assert.strictEqual(limited.length, 1);
  });

  // ── tasks ─────────────────────────────────────────────────────────────
  await testAsync('the first snapshot is a baseline: nobody is flagged on it, however stressed', async () => {
    const db = dbWith([{ id: 'b', spec: ELEVATED }]);
    const result = await run(db, () => stress.computeAndStoreForOrg(ORG, { now: NOW }));
    assert.strictEqual(result.tasks_filed, 0);
    assert.strictEqual(db.re_tasks.length, 0);
  });

  await testAsync('a buyer who moves UP into Elevated gets exactly one review task: counts only, no naira, a name-free audit entry; a re-run files no second', async () => {
    const db = dbWith([{ id: 'b', spec: ELEVATED, name: 'Amaka Eze' }]);
    db.re_payment_stress_snapshots.push(snapRow('b', dayAgo(1), 'watch', 1));
    const result = await run(db, () => stress.computeAndStoreForOrg(ORG, { now: NOW }));
    assert.strictEqual(result.tasks_filed, 1);
    const task = db.re_tasks[0];
    assert.strictEqual(task.source, 'ai');
    assert.strictEqual(task.title, 'Review payment stress — Elevated: Amaka Eze');
    assert.strictEqual(task.related_reservation_id, 'b-res');
    assert.match(task.notes, /moved from Watch to Elevated/);
    assert.ok(!/₦|naira|\d{5,}/.test(task.notes), 'no money in a task note: ' + task.notes);
    assert.ok(!/predict|likely to default|probab/i.test(task.notes) || /not a prediction/.test(task.notes), 'it says it describes, not predicts');
    await new Promise((r) => setTimeout(r, 30));
    const audit = db.re_audit_log.find((a) => a.action === 'payment_stress.flagged');
    assert.ok(audit && !/Amaka|Eze/.test(audit.summary) && /buyer #b/.test(audit.summary), audit && audit.summary);
    const again = await run(db, () => stress.computeAndStoreForOrg(ORG, { now: NOW }));
    assert.strictEqual(again.tasks_filed, 0);
    assert.strictEqual(db.re_tasks.length, 1);
  });

  await testAsync('no task for a buyer who stays put, moves down, or lands on Watch; and an already-open identical task is not doubled', async () => {
    const stays = dbWith([{ id: 'b', spec: ELEVATED }]); stays.re_payment_stress_snapshots.push(snapRow('b', dayAgo(1), 'elevated', 3));
    assert.strictEqual((await run(stays, () => stress.computeAndStoreForOrg(ORG, { now: NOW }))).tasks_filed, 0);
    const down = dbWith([{ id: 'a', spec: [0, 0, 0, 0, 0, 0] }]); down.re_payment_stress_snapshots.push(snapRow('a', dayAgo(1), 'critical', 6));
    assert.strictEqual((await run(down, () => stress.computeAndStoreForOrg(ORG, { now: NOW }))).tasks_filed, 0);
    const toWatch = dbWith([{ id: 'w', spec: [0, 0, 0, 0, 0, 0] }]);
    toWatch.re_payment_stress_snapshots.push(snapRow('w', dayAgo(1), 'stable', 0));
    toWatch.re_hardship_requests.push({ id: 'h', organization_id: ORG, customer_id: 'w', status: 'pending', created_at: at(dayAgo(5)) });
    assert.strictEqual((await run(toWatch, () => stress.computeAndStoreForOrg(ORG, { now: NOW }))).tasks_filed, 0, 'Watch is not worth a task');
    const dup = dbWith([{ id: 'b', spec: ELEVATED, name: 'Amaka Eze' }]);
    dup.re_payment_stress_snapshots.push(snapRow('b', dayAgo(1), 'watch', 1));
    dup.re_tasks.push({ id: 't0', organization_id: ORG, title: 'Review payment stress — Elevated: Amaka Eze', source: 'ai', status: 'open', deleted_at: null });
    const result = await run(dup, () => stress.computeAndStoreForOrg(ORG, { now: NOW }));
    assert.strictEqual(result.tasks_filed, 0);
    assert.strictEqual(dup.re_tasks.length, 1);
  });

  await testAsync('at most the cap of tasks are filed in one run, worst first', async () => {
    const ids = Array.from({ length: cfg.MAX_TASKS_PER_RUN + 6 }, (_, i) => `m${String(i).padStart(2, '0')}`);
    const db = dbWith(ids.map((id) => ({ id, spec: ELEVATED })));
    for (const id of ids) db.re_payment_stress_snapshots.push(snapRow(id, dayAgo(1), 'watch', 1));
    const result = await run(db, () => stress.computeAndStoreForOrg(ORG, { now: NOW }));
    assert.strictEqual(result.tasks_filed, cfg.MAX_TASKS_PER_RUN);
    assert.strictEqual(result.inserted, ids.length, 'every buyer still gets a snapshot');
  });

  // ── the decision ledger and outcomes ───────────────────────────────────
  const stressTask = (over = {}) => ({ id: 't1', source: 'ai', title: 'Review payment stress — Critical: Amaka Eze', related_reservation_id: 'b-res', ...over });
  const ledgerDb = () => ({ re_reservations: [{ id: 'b-res', organization_id: ORG, customer_id: 'b', escalation_stage: 'none' }], re_customers: [{ id: 'b', organization_id: ORG, credit_score: 60 }], re_decision_ledger: [], re_action_outcomes: [], re_installment_schedule: [] });

  await testAsync('completing the review task is "followed": a stress_review ledger row and an outcome action; dismissing is "overrode" with no outcome action; an untouched task records nothing', async () => {
    const done = ledgerDb();
    await run(done, () => stress.recordTaskDecision(ORG, stressTask(), 'done'));
    assert.strictEqual(done.re_decision_ledger.length, 1);
    assert.strictEqual(done.re_decision_ledger[0].recommendation_type, 'stress_review');
    assert.strictEqual(done.re_decision_ledger[0].was_override, false);
    assert.strictEqual(done.re_decision_ledger[0].human_decision.action, 'reviewed_account');
    assert.strictEqual(done.re_decision_ledger[0].archta_recommendation.category, 'critical');
    assert.strictEqual(done.re_action_outcomes.length, 1);
    assert.strictEqual(done.re_action_outcomes[0].action_type, 'stress_review');
    const dismissed = ledgerDb();
    await run(dismissed, () => stress.recordTaskDecision(ORG, stressTask(), 'dismissed'));
    assert.strictEqual(dismissed.re_decision_ledger[0].was_override, true);
    assert.strictEqual(dismissed.re_action_outcomes.length, 0);
    const untouched = ledgerDb();
    await run(untouched, () => stress.recordTaskDecision(ORG, stressTask(), 'open'));
    assert.strictEqual(untouched.re_decision_ledger.length, 0);
  });

  await testAsync('only Archta\'s own stress tasks are recorded; another task, a manual one, or a missing reservation records nothing and never throws', async () => {
    const db = ledgerDb();
    await run(db, async () => {
      await stress.recordTaskDecision(ORG, stressTask({ title: 'Renew tenancy for Ada' }), 'done');
      await stress.recordTaskDecision(ORG, stressTask({ source: 'manual' }), 'done');
      await stress.recordTaskDecision(ORG, stressTask({ related_reservation_id: null }), 'done');
      await stress.recordTaskDecision(ORG, stressTask({ related_reservation_id: 'gone' }), 'done');
      await stress.recordTaskDecision('another-org', stressTask(), 'done');
      await stress.recordTaskDecision(ORG, null, 'done');
    });
    assert.strictEqual(db.re_decision_ledger.length, 0);
    assert.ok(stress.isStressTask(stressTask()) && !stress.isStressTask(stressTask({ source: 'manual' })));
  });

  await testAsync('PATCH /tasks/:id/status records the decision for a stress task and ignores every other', async () => {
    const tasksRouter = require('../routes/tasks');
    async function patch(db, id, status) {
      const app = express(); app.use(express.json());
      app.use((req, _res, next) => { req.orgId = ORG; req.userId = 'u-1'; req.orgRole = 'owner'; req.orgBranchPermissions = null; req.user = { id: 'u-1', email: 'o@example.test' }; next(); });
      app.use('/', tasksRouter);
      app.use((err, _req, res, _next) => res.status(err.statusCode || 500).json({ error: err.message }));
      const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
      try {
        return await run(db, async () => {
          const res = await fetch(`http://127.0.0.1:${server.address().port}/${id}/status`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status }) });
          await new Promise((r) => setTimeout(r, 30));
          return res.status;
        });
      } finally { server.close(); }
    }
    const db = { ...ledgerDb(), re_tasks: [
      { id: 't1', organization_id: ORG, title: 'Review payment stress — Critical: Amaka Eze', source: 'ai', status: 'open', related_reservation_id: 'b-res' },
      { id: 't2', organization_id: ORG, title: 'Call somebody', source: 'ai', status: 'open', related_reservation_id: 'b-res' },
    ], re_audit_log: [] };
    assert.strictEqual(await patch(db, 't2', 'done'), 200);
    assert.strictEqual(db.re_decision_ledger.length, 0, 'an ordinary task is not a stress decision');
    assert.strictEqual(await patch(db, 't1', 'done'), 200);
    assert.strictEqual(db.re_decision_ledger.length, 1);
    assert.strictEqual(db.re_decision_ledger[0].recommendation_type, 'stress_review');
  });

  // ═══ roles and visibility ═══════════════════════════════════════════════
  section('Payment Stress — who sees what');

  test('paymentStress.read is owner, sales director, sales executive and collections — never documentation; a branch manager holds it, in every toggle state', () => {
    for (const role of ['owner', 'sales_director', 'sales_rep', 'collections']) assert.ok(perms.canAccess(role, 'paymentStress.read'), role);
    assert.ok(!perms.canAccess('documentation', 'paymentStress.read'));
    const everyToggleOff = Object.fromEntries(Object.keys(perms.BRANCH_MANAGER_TOGGLES).map((k) => [k, false]));
    const everyToggleOn = Object.fromEntries(Object.keys(perms.BRANCH_MANAGER_TOGGLES).map((k) => [k, true]));
    assert.ok(perms.canAccess('branch_manager', 'paymentStress.read', everyToggleOff), 'held through the base set');
    assert.ok(perms.canAccess('branch_manager', 'paymentStress.read', everyToggleOn));
    for (const toggle of Object.values(perms.BRANCH_MANAGER_TOGGLES)) assert.ok(!toggle.actions.includes('paymentStress.read'), 'not in any toggle');
  });

  test('the new action lines up with the credit score it replaces: exactly financial.view\'s roles', () => {
    for (const role of ['owner', 'sales_director', 'sales_rep', 'collections', 'documentation', 'branch_manager']) {
      assert.strictEqual(perms.canAccess(role, 'paymentStress.read'), perms.canAccess(role, 'financial.view'), role);
    }
    assert.ok(perms.actionsFor('owner').includes('paymentStress.read'), 'the browser is told, so it draws what the server enforces');
    assert.ok(!perms.actionsFor('documentation').includes('paymentStress.read'));
  });

  const customersRouter = require('../routes/customers');
  async function http(router, route, db, { role = 'owner', userId = 'u-owner', method = 'GET' } = {}) {
    const app = express(); app.use(express.json());
    app.use((req, _res, next) => { req.orgId = ORG; req.userId = userId; req.orgRole = role; req.orgBranchPermissions = null; req.user = { id: userId, email: 'x@example.test' }; next(); });
    app.use('/', router);
    app.use((err, _req, res, _next) => res.status(err.statusCode || 500).json({ error: err.message }));
    const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    try {
      return await run(db, async () => {
        const res = await fetch(`http://127.0.0.1:${server.address().port}${route}`, { method });
        return { status: res.status, body: await res.json().catch(() => null) };
      });
    } finally { server.close(); }
  }
  // Dated from TODAY like every other fixture; onFixtureDay pins the clock the route reads.
  const listDb = () => {
    const db = emptyDb();
    db.re_customers.push(
      { id: 'aaaaaaaa-0000-4000-8000-000000000001', organization_id: ORG, full_name: 'My Buyer', credit_score: 62, created_by_user_id: 'u-rep', created_at: '2026-01-01T00:00:00Z' },
      { id: 'aaaaaaaa-0000-4000-8000-000000000002', organization_id: ORG, full_name: 'Their Buyer', credit_score: 41, created_by_user_id: 'u-other', created_at: '2026-01-02T00:00:00Z' },
      { id: 'aaaaaaaa-0000-4000-8000-000000000003', organization_id: ORG, full_name: 'Thin Buyer', credit_score: null, created_by_user_id: 'u-rep', created_at: '2026-01-03T00:00:00Z' },
    );
    db.re_payment_stress_snapshots.push(snapRow('aaaaaaaa-0000-4000-8000-000000000001', TODAY, 'elevated', 3), snapRow('aaaaaaaa-0000-4000-8000-000000000002', TODAY, 'critical', 6), snapRow('aaaaaaaa-0000-4000-8000-000000000003', TODAY, 'insufficient_data', null));
    db.re_installment_schedule.push({ id: 'o1', organization_id: ORG, due_date: lagos.addDays(TODAY, -12), status: 'overdue', re_installment_plans: { status: 'active', re_reservations: { customer_id: 'aaaaaaaa-0000-4000-8000-000000000003', status: 'confirmed' } } });
    return db;
  };

  await onFixtureDay('GET /customers: owner, director, collections and a branch manager see every buyer\'s category; the row carries no evidence', async () => {
    for (const role of ['owner', 'sales_director', 'collections', 'branch_manager']) {
      const res = await http(customersRouter, '/', listDb(), { role });
      assert.strictEqual(res.status, 200, role);
      const byId = Object.fromEntries(res.body.map((r) => [r.id, r.payment_stress]));
      assert.strictEqual(byId['aaaa'+'aaaa-0000-4000-8000-000000000001'].category, 'elevated', role);
      assert.strictEqual(byId['aaaa'+'aaaa-0000-4000-8000-000000000002'].category, 'critical', role);
      assert.deepStrictEqual(Object.keys(byId['aaaa'+'aaaa-0000-4000-8000-000000000001']).sort(), ['as_of', 'category', 'days_overdue', 'label', 'missed_installments'], 'no evidence, no inputs, no points on a list row — counts and days only, never an amount');
    }
  });

  await onFixtureDay('GET /customers: no role is sent the 0-100 credit score — the category is the only rating on a buyer row', async () => {
    for (const role of ['owner', 'sales_director', 'collections', 'branch_manager', 'documentation']) {
      const res = await http(customersRouter, '/', listDb(), { role });
      assert.strictEqual(res.status, 200, role);
      assert.ok(res.body.every((row) => !('credit_score' in row) && !('default_risk_score' in row)), `${role}: ${JSON.stringify(res.body[0])}`);
      assert.ok(!/credit/i.test(JSON.stringify(res.body)), role);
    }
  });

  await onFixtureDay('MUTATION: a list that goes back to sending the stored score is caught', async () => {
    const mutant = loadMutant('routes/customers.js', [['const rows = (data || []).map(({ credit_score: _score, ...rest }) => rest);', 'const rows = data;']]);
    const res = await http(mutant, '/', listDb(), { role: 'owner' });
    assert.ok(res.body.some((row) => 'credit_score' in row), 'the mutant sends the score beside the category — the real list does not (the assertion above fails on it)');
  });

  await onFixtureDay('GET /customers: Insufficient Data always carries the days-overdue fact', async () => {
    const res = await http(customersRouter, '/', listDb(), { role: 'owner' });
    const thin = res.body.find((r) => r.id === 'aaaaaaaa-0000-4000-8000-000000000003').payment_stress;
    assert.deepStrictEqual(thin, { category: 'insufficient_data', label: 'Insufficient data', as_of: TODAY, days_overdue: 12, missed_installments: 1 });
  });

  await onFixtureDay('GET /customers: a sales executive sees only the buyers they added, and the categories of only those', async () => {
    const res = await http(customersRouter, '/', listDb(), { role: 'sales_rep', userId: 'u-rep' });
    assert.deepStrictEqual(res.body.map((r) => r.id).sort(), ['aaaaaaaa-0000-4000-8000-000000000001', 'aaaaaaaa-0000-4000-8000-000000000003']);
    assert.ok(res.body.every((r) => r.payment_stress), 'each carries its own');
    assert.ok(!JSON.stringify(res.body).includes('Critical'), 'the other buyer\'s category never reaches this caller');
    const other = await http(customersRouter, '/', listDb(), { role: 'sales_rep', userId: 'u-nobody' });
    assert.deepStrictEqual(other.body, []);
  });

  await onFixtureDay('GET /customers: documentation sees no category, no stress field at all, and no credit score either', async () => {
    const res = await http(customersRouter, '/', listDb(), { role: 'documentation' });
    assert.strictEqual(res.status, 200);
    assert.ok(res.body.length === 3);
    for (const row of res.body) {
      assert.ok(!('payment_stress' in row), 'the key is absent, not null');
      assert.ok(!('credit_score' in row), 'and so is the credit score');
    }
    assert.ok(!/elevated|critical|insufficient/i.test(JSON.stringify(res.body)));
  });

  await onFixtureDay('GET /customers still answers when the snapshot read fails: the buyers screen is not blanked', async () => {
    const db = listDb();
    // The table cannot be read at all — what a database without migration 106 does.
    Object.defineProperty(db, 're_payment_stress_snapshots', { get() { throw new Error('relation "re_payment_stress_snapshots" does not exist'); } });
    const res = await http(customersRouter, '/', db, { role: 'owner' });
    assert.strictEqual(res.status, 200, 'migration 106 not applied yet: the list still loads');
    assert.ok(res.body.length === 3 && res.body.every((r) => r.payment_stress === null));
  });

  const drawerDb = () => {
    const db = listDb();
    db.re_customers.find((c) => c.id === 'aaaaaaaa-0000-4000-8000-000000000001').re_reservations = [];
    db.re_customers.find((c) => c.id === 'aaaaaaaa-0000-4000-8000-000000000002').re_reservations = [];
    db.re_payment_stress_snapshots.length = 0;
    db.re_payment_stress_snapshots.push(
      { ...snapRow('aaaaaaaa-0000-4000-8000-000000000001', TODAY, 'elevated', 3), evidence: {
        v: 2, timed_installments: 6, untimed_installments: 2, restructured_on: dayAgo(40),
        signals: { delays: { state: 'present', rising_run: 4, latest_days_late: 10 }, consistency: { state: 'strong', on_time_last: 0, on_time_before: 3, group: 3 },
          broken_promises: { state: 'clear' }, partial_payments: { state: 'clear' }, communication_gaps: { state: 'unknown' }, restructuring: { state: 'present', events: 1, window_days: 365 } } } },
      snapRow('aaaaaaaa-0000-4000-8000-000000000001', dayAgo(9), 'watch', 1),
    );
    db.re_reservations.push({ id: 'r1', organization_id: ORG, customer_id: 'aaaaaaaa-0000-4000-8000-000000000001', status: 'confirmed', default_risk_score: 74 }, { id: 'r2', organization_id: ORG, customer_id: 'aaaaaaaa-0000-4000-8000-000000000001', status: 'confirmed', default_risk_score: 31 });
    return db;
  };

  await onFixtureDay('GET /customers/:id: the drawer gets the category, its trend, the reasons in words and the restructure note — and no other rating beside it', async () => {
    const res = await http(customersRouter, '/aaaaaaaa-0000-4000-8000-000000000001', drawerDb(), { role: 'owner' });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    const s = res.body.payment_stress;
    assert.strictEqual(s.category, 'elevated');
    assert.strictEqual(s.trend, 'worse');
    assert.strictEqual(s.previous.category, 'watch');
    assert.strictEqual(s.restructured_on, dayAgo(40));
    assert.strictEqual(s.untimed_installments, 2);
    assert.ok(s.reasons.some((r) => /paid later each time/.test(r)) && s.reasons.some((r) => /on time 0 of the last 3/.test(r)), JSON.stringify(s.reasons));
    assert.strictEqual(s.inputs, undefined, 'the credit score and default-risk score are not inputs and are no longer sent');
    assert.ok(!('credit_score' in res.body), 'nor is the score on the buyer itself');
    assert.ok(!/credit_score|default_risk/.test(JSON.stringify(res.body)), 'a second rating is nowhere in the response');
    assert.ok(!/₦|naira/i.test(JSON.stringify(s)), 'no naira figure anywhere in the stress block');
  });

  await onFixtureDay('GET /customers/:id: documentation gets no payment_stress key; a sales executive who did not add the buyer gets the same 404 as ever; a branch manager sees it', async () => {
    const doc = await http(customersRouter, '/aaaaaaaa-0000-4000-8000-000000000001', drawerDb(), { role: 'documentation' });
    assert.strictEqual(doc.status, 200);
    assert.ok(!('payment_stress' in doc.body));
    assert.ok(!('credit_score' in doc.body));
    const stranger = await http(customersRouter, '/aaaaaaaa-0000-4000-8000-000000000001', drawerDb(), { role: 'sales_rep', userId: 'u-other' });
    assert.strictEqual(stranger.status, 404);
    const own = await http(customersRouter, '/aaaaaaaa-0000-4000-8000-000000000001', drawerDb(), { role: 'sales_rep', userId: 'u-rep' });
    assert.strictEqual(own.body.payment_stress.category, 'elevated');
    const bm = await http(customersRouter, '/aaaaaaaa-0000-4000-8000-000000000001', drawerDb(), { role: 'branch_manager' });
    assert.strictEqual(bm.body.payment_stress.category, 'elevated');
  });

  await onFixtureDay('GET /customers/:id: a buyer with no fresh snapshot reads null — the drawer says "not assessed yet"', async () => {
    const db = drawerDb(); db.re_payment_stress_snapshots.length = 0;
    const res = await http(customersRouter, '/aaaaaaaa-0000-4000-8000-000000000001', db, { role: 'owner' });
    assert.strictEqual(res.body.payment_stress, null);
  });

  await onFixtureDay('GET /dashboard/at-risk: each buyer carries the category beside the overdue facts; documentation is refused as ever; a failing read does not blank the list', async () => {
    const dashboardRouter = require('../routes/dashboard');
    const CUST = 'bbbbbbbb-0000-4000-8000-000000000001';
    const mkDb = () => {
      const db = emptyDb();
      const resv = { id: 'rv1', escalation_stage: 'reminder', property_type: 'off_plan', default_risk_score: 91,
        re_customers: { id: CUST, full_name: 'Risky Buyer', phone: '0803', email: 'r@example.test' }, re_units: { unit_number: 'B2', project_id: 'pj', re_projects: { id: 'pj', name: 'Lekki' } } };
      for (const [id, daysAgo] of [['s1', 30], ['s2', 60], ['s3', 90]]) {
        db.re_installment_schedule.push({ id, organization_id: ORG, amount_due: 100000, due_date: dayAgo(daysAgo), status: 'overdue', re_installment_plans: { status: 'active', re_reservations: { status: 'confirmed', ...resv } } });
      }
      db.re_payment_stress_snapshots.push(snapRow(CUST, TODAY, 'critical', 6));
      return db;
    };
    const owner = await http(dashboardRouter, '/at-risk', mkDb(), { role: 'owner' });
    assert.strictEqual(owner.status, 200, JSON.stringify(owner.body));
    assert.strictEqual(owner.body.length, 1);
    assert.deepStrictEqual(owner.body[0].payment_stress, { category: 'critical', label: 'Critical', as_of: TODAY });
    assert.ok(owner.body[0].days_late >= 90, 'the overdue fact is still there');
    const coll = await http(dashboardRouter, '/at-risk', mkDb(), { role: 'collections' });
    assert.strictEqual(coll.body[0].payment_stress.category, 'critical');
    const doc = await http(dashboardRouter, '/at-risk', mkDb(), { role: 'documentation' });
    assert.strictEqual(doc.status, 403);
    const broken = mkDb();
    Object.defineProperty(broken, 're_payment_stress_snapshots', { get() { throw new Error('relation does not exist'); } });
    const still = await http(dashboardRouter, '/at-risk', broken, { role: 'owner' });
    assert.strictEqual(still.status, 200);
    assert.strictEqual(still.body[0].payment_stress, null, 'not assessed, and the list still loads');
  });

  test('the buyer portal never receives the category, the score behind it, or anything from this service', () => {
    for (const file of ['services/portalService.js', 'routes/portal.js', 'routes/sign.js']) {
      assert.ok(!/payment_stress|paymentStress|stressBadge/.test(codeOnly(readSrc(file))), `${file} must not touch Payment Stress`);
    }
    for (const name of ['portal.js', 'sign.js', 'portal.html']) assert.ok(!/payment_stress|stressBadge|Payment stress/i.test(readFrontend(name)), `${name}`);
    assert.ok(/creditScoreValue: customer\.credit_score/.test(readSrc('services/portalService.js')), 'financing eligibility is still the credit score, untouched');
  });

  // ═══ the screens ═══════════════════════════════════════════════════════
  section('Payment Stress — screens 1 to 4 and the forecast card');

  test('the Buyers list shows the category, not the credit score: a "Payment stress" column and a category filter', () => {
    const screens = readFrontend('screens.js');
    const start = screens.indexOf('R.screens.customers = {');
    const list = screens.slice(start, screens.indexOf('R.screens.', start + 10));
    assert.ok(/label: 'Payment stress'/.test(list) && /stressBadge\(c\.payment_stress\)/.test(list));
    assert.ok(/var showStress = R\.can\('paymentStress\.read'\)/.test(list) && /showStress \? \[\{ label: 'Payment stress'/.test(list) && /\(showStress \? '<td/.test(list), 'a role without the permission gets no column');
    assert.ok(/stress-under-name/.test(list) && /hideMobile: true \}\] : \[\]/.test(list), 'on a phone the badge sits under the name, not in a column that scrolls off the edge');
    assert.ok(/\.stress-under-name \{ display: none; \}/.test(readFrontend('realestate.css')) && /@media \(max-width: 640px\) \{ \.stress-under-name \{ display: block;/.test(readFrontend('realestate.css')));
    assert.ok(/data-stress-filter/.test(list) && !/data-credit-filter|creditBadge|Credit score/.test(list));
    assert.ok(!/creditBadge/.test(screens), 'the old badge is gone everywhere');
  });

  test('the buyer drawer has one stress block, and no other rating of the buyer anywhere on a staff screen', () => {
    const screens = readFrontend('screens.js');
    assert.ok(/R\.can\('paymentStress\.read'\) \? stressPanel\(c\)/.test(screens));
    assert.ok(!/notice info mb-2">' \+ esc\(c\.behavioral_fingerprint_summary\)/.test(screens), 'the fingerprint is no longer a notice beside the category');
    assert.ok(/summary class="page-sub">Evidence</.test(screens) && /s\.pattern/.test(screens));
    const code = codeOnly(screens);
    assert.ok(!/inputs\.credit_score|inputs\.default_risk_score|Default-risk score|creditTier|\.credit_score\b|default_risk_score/.test(code), 'no staff screen reads or shows the credit score or the default-risk score');
    assert.ok(!/Credit score|credit score/.test(code.replace(/avg_credit_score[^\n]*/g, '').replace(/Retired audience \(credit score\)[^\n]*/g, '')), 'the only credit-score wording left is the Developer DNA average (a workspace aggregate with its peer history) and the label on a retired campaign audience');
    assert.ok(/Restructured on /.test(screens) && /limited history/.test(screens));
  });

  test('At Risk and the Command Center brief show the category; the old "default risk" tag and "likely to default" block are gone', () => {
    const screens = codeOnly(readFrontend('screens.js'));
    assert.ok(/if \(c\.payment_stress\) flags \+= stressBadge\(c\.payment_stress/.test(screens));
    assert.ok(!/DEFAULT RISK HIGH|default_risk_score > 70|Likely to default|top_default_risks/.test(screens), 'no leftover default-risk language');
    assert.ok(/Buyers needing attention/.test(screens) && /buyers_needing_attention/.test(screens));
  });

  test('no screen says "likely to default", shows a probability, or "default risk" as a rating', () => {
    const screens = codeOnly(readFrontend('screens.js'));
    assert.ok(!/likely to default|default within|default probab|probability of default/i.test(screens));
  });

  test('EVERY category carries the overdue fact in the UI: "N days overdue" or "Not overdue"', () => {
    const screens = readFrontend('screens.js');
    assert.ok(/if \(!\(options && options\.noFact\)\) \{/.test(screens) && !/s\.category === 'insufficient_data' && !\(options && options\.noFact\)/.test(screens), 'the fact is not gated on the category');
    assert.ok(/days > 0 \? R\.plural\(days, 'day'\) \+ ' overdue' : 'Not overdue'/.test(screens));
  });

  test('the forecast card is "Buyers needing attention", driven by the category, and an old stored forecast never shows its old default list', () => {
    const screens = readFrontend('screens.js');
    assert.ok(/forecast\.payload\.buyers_needing_attention/.test(screens));
    assert.ok(!/forecast\.payload\.default_risks/.test(screens));
    assert.ok(/Regenerate the forecast to see buyers needing attention/.test(screens));
  });

  test('the five category badges are styled, Insufficient Data neutral, and the cache version moved with the change', () => {
    const css = readFrontend('realestate.css');
    for (const k of ['stress-stable', 'stress-watch', 'stress-critical', 'stress-elevated', 'stress-insufficient_data']) assert.ok(css.includes(k), k);
    assertShellCacheAtLeast();
  });

  test('the brief and the daily job: the brief reads the category, and the job assesses before it, fenced', () => {
    const brief = readSrc('services/aiBrief.js');
    assert.ok(/paymentStress\.buyersNeedingAttention\(orgId/.test(brief) && !/top_default_risks|topDefaultRisks/.test(codeOnly(brief)));
    const job = readSrc('jobs/daily.js');
    // The step goes through the plan check (runPaymentStressStep asks entitlements, then assesses).
    assert.ok(/await assessPaymentStress\(orgId\)/.test(job) && /backgroundAllows\(orgId, 'paymentStress'\)/.test(job), 'the assessment is plan-gated');
    const assessAt = job.indexOf('await runPaymentStressStep(orgId)');
    const briefAt = job.indexOf('await generateDailyBrief(orgId)');
    assert.ok(assessAt > 0 && briefAt > assessAt, 'stress is assessed before the brief reads it');
    assert.ok(/try \{\s*const stress = await runPaymentStressStep/.test(job) && /payment stress assessment failed for org/.test(job), 'fenced per workspace');
  });

  test('the credit score is still computed, and still decides financing eligibility — and nothing else a person reads', () => {
    assert.ok(/creditScoreValue: customer\.credit_score/.test(readSrc('services/portalService.js')), 'financing eligibility is a different question and stays on the score');
    assert.ok(/MIN_CREDIT_SCORE = 40/.test(readSrc('services/financingService.js')));
    assert.ok(/credit_score: score/.test(readSrc('services/creditScoreService.js')), 'it is still stored (the forecast, financing and outcome tracking read it)');
    for (const file of ['services/campaignService.js', 'services/hardshipService.js', 'services/planRecommendationService.js', 'services/aiAssistantService.js']) {
      assert.ok(!/credit_score|creditTier|credit_tier/.test(codeOnly(readSrc(file))), `${file} no longer reads the credit score`);
    }
    assert.ok(!/credit_score/.test(codeOnly(readSrc('routes/reports.js')).replace(/'credit_score'/g, '')), 'reports select and show no credit score (the old field id is only an alias)');
  });

  // ═══ NDPR ═══════════════════════════════════════════════════════════════
  // ═══ "Assess now" ═══════════════════════════════════════════════════════
  section('Payment Stress — "Assess now"');

  const assessRouter = require('../routes/paymentStress');
  async function assessCall(db, { role = 'owner', userId = 'u-owner', orgId = ORG, url = '/assess', body = null } = {}) {
    const app = express(); app.use(express.json());
    app.use((req, _res, next) => { req.orgId = orgId; req.userId = userId; req.orgRole = role; req.orgBranchPermissions = null; req.user = { id: userId, email: `${role}@example.test` }; next(); });
    app.use('/', assessRouter);
    app.use((err, _req, res, _next) => res.status(err.statusCode || 500).json({ error: err.message }));
    const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    try {
      return await run(db, async () => {
        const res = await fetch(`http://127.0.0.1:${server.address().port}${url}`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}),
        });
        await new Promise((r) => setTimeout(r, 30));
        return { status: res.status, retryAfter: res.headers.get('retry-after'), body: await res.json().catch(() => null) };
      });
    } finally { server.close(); }
  }
  // The fake store does not stamp created_at; the audit log's real default does.
  const stampAudit = (db, iso) => db.re_audit_log.forEach((r) => { r.created_at = r.created_at || iso || new Date().toISOString(); });
  const freshDb = () => { assessRouter._resetForTests(); return dbWith([{ id: 'b', spec: ELEVATED, name: 'Amaka Eze' }, { id: 'a', spec: [0, 0, 0, 0, 0, 0], name: 'Bola Adeyemi' }]); };

  test('paymentStress.assess is owner and sales director only — never collections, a sales executive, documentation or a branch manager, whatever the toggles', () => {
    for (const role of ['owner', 'sales_director']) assert.ok(perms.canAccess(role, 'paymentStress.assess'), role);
    for (const role of ['collections', 'sales_rep', 'documentation']) assert.ok(!perms.canAccess(role, 'paymentStress.assess'), role);
    const everyToggleOn = Object.fromEntries(Object.keys(perms.BRANCH_MANAGER_TOGGLES).map((k) => [k, true]));
    assert.ok(!perms.canAccess('branch_manager', 'paymentStress.assess', everyToggleOn));
    assert.ok(!perms.canAccess('branch_manager', 'paymentStress.assess', {}));
    for (const toggle of Object.values(perms.BRANCH_MANAGER_TOGGLES)) assert.ok(!toggle.actions.includes('paymentStress.assess'));
    assert.ok(perms.actionsFor('owner').includes('paymentStress.assess') && !perms.actionsFor('collections').includes('paymentStress.assess'));
  });

  await onFixtureDay('POST /payment-stress/assess: owner and sales director run it; every other role is refused (403) and nothing is written', async () => {
    for (const role of ['owner', 'sales_director']) {
      const db = freshDb();
      const res = await assessCall(db, { role });
      assert.strictEqual(res.status, 200, role);
      assert.strictEqual(res.body.assessed, 2);
      assert.strictEqual(db.re_payment_stress_snapshots.length, 2);
    }
    for (const role of ['collections', 'sales_rep', 'documentation', 'branch_manager']) {
      const db = freshDb();
      const res = await assessCall(db, { role });
      assert.strictEqual(res.status, 403, role);
      assert.strictEqual(db.re_payment_stress_snapshots.length, 0, `${role} wrote nothing`);
      assert.strictEqual(db.re_audit_log.length, 0);
    }
  });

  await onFixtureDay('it is the job\'s own path: same snapshots, and a buyer\'s FIRST snapshot is a baseline that files no task', async () => {
    const db = freshDb();
    const res = await assessCall(db);
    assert.deepStrictEqual(res.body, { assessed: 2, inserted: 2, tasks_filed: 0, blocked_by_older_snapshot: 0, by_category: { elevated: 1, stable: 1 } });
    assert.strictEqual(db.re_tasks.length, 0, 'switching this on files nothing about buyers who were already that way');
    assert.ok(db.re_payment_stress_snapshots.every((r) => r.organization_id === ORG && r.generated_on));
    // …and with an earlier snapshot to compare against, a move UP files its task exactly as the job does.
    const moved = freshDb(); moved.re_payment_stress_snapshots.push(snapRow('b', dayAgo(1), 'watch', 1));
    const second = await assessCall(moved);
    assert.strictEqual(second.body.tasks_filed, 1);
    assert.strictEqual(moved.re_tasks.length, 1);
  });

  await onFixtureDay('the audit entry names the run and the caller, with counts, and never a buyer', async () => {
    const db = freshDb();
    await assessCall(db, { role: 'sales_director', userId: 'u-director' });
    assert.strictEqual(db.re_audit_log.length, 1);
    const entry = db.re_audit_log[0];
    assert.strictEqual(entry.action, 'payment_stress.assessed');
    assert.strictEqual(entry.actor_email, 'sales_director@example.test');
    assert.match(entry.summary, /2 buyer\(s\) with an open balance, 2 new snapshot\(s\), 0 review task\(s\)/);
    assert.deepStrictEqual(entry.metadata, { assessed: 2, inserted: 2, tasks_filed: 0, by_category: { elevated: 1, stable: 1 } });
    assert.ok(!/Amaka|Eze|Bola|Adeyemi|Buyer b|Buyer a/.test(JSON.stringify(entry)), JSON.stringify(entry));
  });

  await onFixtureDay('rate limit: a second run within 10 minutes is refused (429, Retry-After, a clear message) and adds nothing; the limit survives another process', async () => {
    const db = freshDb();
    const first = await assessCall(db);
    assert.strictEqual(first.status, 200);
    const again = await assessCall(db);
    assert.strictEqual(again.status, 429);
    assert.strictEqual(again.body.code, 'ASSESS_RATE_LIMITED');
    assert.ok(Number(again.retryAfter) > 0 && Number(again.retryAfter) <= 600, `Retry-After ${again.retryAfter}`);
    assert.strictEqual(again.body.retry_after_seconds, Number(again.retryAfter));
    assert.match(again.body.error, /assessed a moment ago/);
    assert.strictEqual(db.re_audit_log.length, 1, 'a refused run is not a run');
    // Another API process has no memory of the first run; the audit log does.
    stampAudit(db);
    assessRouter._resetForTests();
    const otherProcess = await assessCall(db);
    assert.strictEqual(otherProcess.status, 429, 'read from the shared audit log, not just this process');
    assert.ok(Number(otherProcess.retryAfter) > 0);
  });

  await onFixtureDay('rate limit: after 10 minutes it runs again (and adds nothing the same day — the snapshots are idempotent)', async () => {
    const db = freshDb();
    await assessCall(db);
    stampAudit(db, new Date(Date.now() - 11 * 60_000).toISOString());
    assessRouter._resetForTests();
    const later = await assessCall(db);
    assert.strictEqual(later.status, 200);
    assert.strictEqual(later.body.inserted, 0, 'one snapshot per buyer per Lagos day');
    assert.strictEqual(db.re_payment_stress_snapshots.length, 2);
  });

  await onFixtureDay('the limit is per workspace: another workspace is not held back by this one\'s run', async () => {
    const db = dbWith([{ id: 'b', spec: ELEVATED, org: ORG }, { id: 'z', spec: ELEVATED, org: 'org-other' }]);
    assessRouter._resetForTests();
    assert.strictEqual((await assessCall(db, { orgId: ORG })).status, 200);
    assert.strictEqual((await assessCall(db, { orgId: 'org-other' })).status, 200);
    assert.strictEqual((await assessCall(db, { orgId: ORG })).status, 429);
  });

  await onFixtureDay('a failed run does not start the clock: it answers 500 and can be retried at once', async () => {
    const db = freshDb();
    const good = db.re_reservations;
    Object.defineProperty(db, 're_reservations', { configurable: true, get() { throw new Error('connection reset'); } });
    const failed = await assessCall(db);
    assert.strictEqual(failed.status, 500);
    assert.strictEqual(db.re_audit_log.length, 0, 'no audit entry, so no 10-minute lock');
    Object.defineProperty(db, 're_reservations', { configurable: true, writable: true, value: good });
    const retried = await assessCall(db);
    assert.strictEqual(retried.status, 200, 'retried straight away');
  });

  await onFixtureDay('two requests at once: one runs, the other is refused — never two runs, never two snapshots per buyer', async () => {
    const db = freshDb();
    const app = express();
    app.use((req, _res, next) => { req.orgId = ORG; req.userId = 'u-owner'; req.orgRole = 'owner'; req.orgBranchPermissions = null; req.user = { id: 'u-owner', email: 'o@example.test' }; next(); });
    app.use('/', assessRouter);
    const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    try {
      const results = await run(db, () => Promise.all([1, 2, 3].map(() => fetch(`http://127.0.0.1:${server.address().port}/assess`, { method: 'POST' }).then((r) => r.status))));
      assert.strictEqual(results.filter((s) => s === 200).length, 1, JSON.stringify(results));
      assert.ok(results.filter((s) => s !== 200).every((s) => s === 409 || s === 429), JSON.stringify(results));
      assert.strictEqual(db.re_payment_stress_snapshots.length, 2);
    } finally { server.close(); }
  });

  await onFixtureDay('it assesses THIS workspace only: an organisation id in the body or the query is ignored', async () => {
    const db = dbWith([{ id: 'b', spec: ELEVATED, org: ORG }, { id: 'z', spec: ELEVATED, org: 'org-other' }]);
    assessRouter._resetForTests();
    const res = await assessCall(db, { url: '/assess?organization_id=org-other&orgId=org-other', body: { organization_id: 'org-other', orgId: 'org-other' } });
    assert.strictEqual(res.status, 200);
    assert.deepStrictEqual(db.re_payment_stress_snapshots.map((r) => [r.organization_id, r.customer_id]), [[ORG, 'b']]);
    const source = codeOnly(readSrc('routes/paymentStress.js'));
    assert.ok(!/req\.(body|query|params)/.test(source), 'the route reads no identifier from the request');
    assert.ok(/require\('\.\/paymentStress'\)/.test(readSrc('routes/index.js')) && /'\/payment-stress'/.test(readSrc('routes/index.js')), 'mounted behind authenticate and orgContext with the rest');
  });

  test('"Assess now" is where the category first appears empty — the Buyers list — and only offered to those who may run it', () => {
    const screens = readFrontend('screens.js');
    // Batch G (audit C3-M4): the list is paged on the server, which says whether anything is assessed.
    assert.ok(/showStress && !stressVisible && list\.total/.test(screens) && /var stressVisible = showStress && list\.stress_assessed;/.test(screens), 'shown only while nothing is assessed');
    assert.ok(/R\.ctl\('stress\.assess', ' <button class="btn" id="btn-assess-now"/.test(screens), 'the button needs paymentStress.assess; others just read the sentence');
    assert.deepStrictEqual(require('../../frontend/controls').CONTROLS['stress.assess'].needs, ['paymentStress.assess']);
    assert.ok(/R\.onClick\(view, '#btn-assess-now'/.test(screens) && /api\.post\('\/payment-stress\/assess'\)/.test(screens));
    assert.ok(/It is assessed every morning for buyers with an open balance/.test(screens));
    assertShellCacheAtLeast();
  });

  section('Phone layout and overlays — toasts, list cards, one drawer at a time');

  test('a toast clears the bottom nav at every phone width: the 480px block no longer overrides the nav clearance', () => {
    const css = readFrontend('realestate.css');
    // The bug: `.toasts { bottom: 12px }` in the ≤480px block came after, and beat, the ≤640px nav clearance.
    const small = css.slice(css.indexOf('@media (max-width: 480px)'), css.indexOf('@media print'));
    const toastRules = small.match(/\.toasts\s*\{[^}]*\}/g) || [];
    assert.ok(toastRules.length >= 1);
    assert.ok(toastRules.every((r) => !/bottom:\s*12px\s*[;}]/.test(r)), 'no bare bottom:12px that could sit on the bar');
    assert.ok(/\.has-bottom-nav \.toasts\s*\{[^}]*bottom:\s*calc\(56px/.test(css), 'the clearance applies while the bar shows');
    // Two classes beat one regardless of source order, which is what keeps the 480px block from winning again.
    assert.ok(css.indexOf('.has-bottom-nav .toasts') > 0);
    const js = readFrontend('realestate.js');
    assert.ok(/classList\.toggle\('has-bottom-nav', !nav\.hidden\)/.test(js), 'syncBottomNav() sets the class from the bar\'s real visibility');
  });

  test('Buyers and the two other lists that scrolled sideways at 390px restack into cards', () => {
    const css = readFrontend('realestate.css');
    const screens = readFrontend('screens.js');
    assert.ok(/<div class="buyers-table">' \+ card\(null, table\(/.test(screens), 'Buyers table is wrapped');
    for (const cls of ['buyer-row', 'by-select', 'by-name', 'by-phone', 'by-actions']) {
      assert.ok(screens.includes(cls), `markup carries ${cls}`);
      assert.ok(css.includes(cls), `stylesheet styles ${cls}`);
    }
    assert.ok(/tr\.buyer-row > td\.hide-mobile \{ display: none; \}/.test(css), 'hidden columns stay hidden (the specificity trap)');
    assert.ok(/\.table-cards table\.data tbody tr \{[^}]*display: flex/.test(css));
    assert.ok(/table-wrap' \+ \(opts\.cards \? ' table-cards' : ''\)/.test(readFrontend('realestate.js')));
    const cardTables = (screens.match(/cards: true/g) || []).length;
    assert.ok(cardTables >= 4, 'Units (both option sets) and Reservations (both) opt in');
  });

  test('only one drawer at a time, a duplicate dialog is never shown, and Escape closes only the top dialog', () => {
    const js = readFrontend('realestate.js');
    const drawerFn = js.slice(js.indexOf('function drawer(options)'), js.indexOf('// ── Form value reading'));
    assert.ok(/s\.__kind === 'drawer' && s\.__close/.test(drawerFn) && /dataset\.replaced = 'true'/.test(drawerFn), 'opening a drawer closes the open one');
    assert.ok(/overlay\.insertBefore\(scrim, openModal\)/.test(drawerFn), 'a refreshed drawer goes under an open modal, not over it');
    const modalFn = js.slice(js.indexOf('function modal(options)'), js.indexOf('function confirmDialog'));
    assert.ok(/s\.__kind === 'modal' && s\.__title === opts\.title/.test(modalFn) && /if \(!duplicate\) overlay\.appendChild\(scrim\)/.test(modalFn), 'a same-title modal is built but not attached');
    assert.ok(/data-close\]'\); if \(c\) c\.click\(\)/.test(modalFn), 'the duplicate is cancelled so a waiting caller resolves');
    for (const fn of [drawerFn, modalFn]) {
      assert.ok(/overlay\.lastElementChild !== scrim\) return/.test(fn), 'Escape/Tab act on the topmost dialog only');
      assert.ok(/!scrim\.isConnected/.test(fn), 'a swept-away dialog drops its own key listener');
    }
    // The buyer drawer resets the URL when its drawer closes — but not when it was merely replaced by a refresh.
    assert.ok(/if \(scrim\.dataset\.replaced\) return;/.test(readFrontend('screens.js')));
  });

  test('a helper that is awaited before the buyer drawer refreshes settles when its dialog closes, not when it opens', () => {
    const screens = readFrontend('screens.js');
    assert.ok(/onClose/.test(readFrontend('realestate.js')), 'R.modal has onClose');
    for (const fn of ['logActivityModal', 'hardshipReviewModal', 'changeRepModal', 'jointSaleModal']) {
      const at = screens.search(new RegExp('function ' + fn + '\\('));
      assert.ok(at > 0, fn);
      const body = screens.slice(at, screens.indexOf('\n  }\n', at));
      assert.ok(/onClose: closedDone/.test(body) && /return closedP;/.test(body), `${fn} returns a promise that settles on close`);
    }
  });

  test('dead code removed stays removed: R.adoptToken, the unused gate styles', () => {
    assert.ok(!/adoptToken/.test(readFrontend('realestate.js')));
    const css = readFrontend('realestate.css');
    assert.ok(!/\.gate-points/.test(css) && !/\.gate-legal/.test(css) && !/\.search-hit\.is-cursor/.test(css));
    // The password change adopts its new token through setToken directly.
    assert.ok(/if \(result\.token\) \{\s*setToken\(result\.token\);/.test(readFrontend('realestate.js')));
  });

  section('Append-only tables — the application never deletes from them (migrations/107, 112)');

  test('no application code calls .delete() on an append-only table, so revoking DELETE and TRUNCATE cannot break the app', () => {
    const { APPEND_ONLY_TABLES, IMMUTABLE_TABLES } = require('../config/appendOnlyTables');
    const protectedTables = new Set([...APPEND_ONLY_TABLES, ...IMMUTABLE_TABLES]);
    const files = [];
    const walk = (dir) => {
      for (const entry of nodeFs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) { if (entry.name !== 'test') walk(full); } else if (entry.name.endsWith('.js')) files.push(full);
      }
    };
    walk(srcPath('.'));
    walk(path.join(__dirname, '..', '..', 'scripts'));
    const offenders = [];
    const dynamic = [];
    for (const file of files) {
      const text = nodeFs.readFileSync(file, 'utf8');
      const rel = path.relative(path.join(__dirname, '..', '..'), file);
      for (const m of text.matchAll(/\.from\('([a-z_0-9]+)'\)\s*\.(delete|truncate)\(/g)) {
        if (protectedTables.has(m[1])) offenders.push(`${rel} deletes from ${m[1]}`);
      }
      // A table name held in a variable would slip past the pattern above, so none is allowed to be deleted from.
      for (const m of text.matchAll(/\.from\(\s*[A-Za-z_][A-Za-z0-9_.]*\s*\)[^;]{0,200}?\.(delete|truncate)\(/g)) {
        dynamic.push(`${rel}: ${m[0].slice(0, 60)}`);
      }
    }
    assert.deepStrictEqual(offenders, [], 'these would start failing once migrations 107 and 112 are applied');
    assert.deepStrictEqual(dynamic, [], 'a delete through a table-name variable cannot be checked against the append-only list');
    assert.ok(files.length > 40, 'the scan really read the source tree');
  });

  test('the append-only list is the one the migrations and the guard share: five tables from 107, fifteen from 112, two from 113, two from 134, three from 135, twenty-seven in all', () => {
    const { APPEND_ONLY_TABLES, APPEND_ONLY_BY_MIGRATION, IMMUTABLE_TABLES } = require('../config/appendOnlyTables');
    assert.deepStrictEqual([...APPEND_ONLY_BY_MIGRATION['107_append_only_privileges.sql']].sort(),
      ['re_action_outcomes', 're_audit_log', 're_decision_ledger', 're_forecast_snapshots', 're_payments']);
    assert.strictEqual(APPEND_ONLY_BY_MIGRATION['112_append_only_extended.sql'].length, 15);
    assert.deepStrictEqual([...APPEND_ONLY_BY_MIGRATION['113_sales_funnel_foundation.sql']].sort(), ['re_inquiries', 're_inquiry_stage_events']);
    assert.deepStrictEqual([...APPEND_ONLY_BY_MIGRATION['134_signup_approval.sql']].sort(), ['re_signup_blocks', 're_signup_requests']);
    assert.deepStrictEqual([...APPEND_ONLY_BY_MIGRATION['135_platform_alerts.sql']].sort(), ['re_alert_deliveries', 're_platform_alerts', 're_process_starts']);
    assert.strictEqual(APPEND_ONLY_TABLES.length, 27);
    assert.strictEqual(new Set(APPEND_ONLY_TABLES).size, 27, 'no table is in two migrations');
    assert.ok(!APPEND_ONLY_TABLES.includes('re_portal_notifications'), 're_portal_notifications is deliberately deletable');
    const VELOCITY = ['re_velocity_snapshots', 're_velocity_recommendations', 're_velocity_decisions', 're_velocity_narrations'];
    // 118 added re_outright_discounts, 120 re_subscription_changes, 125 re_reservation_closures and 127 re_payment_provider_events (all immutable, each by its own migration).
    assert.deepStrictEqual(IMMUTABLE_TABLES, ['re_payment_stress_snapshots', 're_unit_status_events', 're_reservation_status_events', ...VELOCITY, 're_outright_discounts', 're_subscription_changes', 're_reservation_closures', 're_payment_provider_events']);
    // 117's four are immutable only: its own list is exactly these, and one revoke takes update, delete and truncate.
    const sql117 = nodeFs.readFileSync(path.join(__dirname, '..', '..', 'migrations', '117_sales_velocity.sql'), 'utf8');
    assert.deepStrictEqual([...(/tables text\[\] := array\[([^\]]*)\]/.exec(sql117) || [, ''])[1].matchAll(/'([a-z_]+)'/g)].map((m) => m[1]), VELOCITY);
    assert.ok(/revoke update, delete, truncate on public\.%I from service_role/.test(sql117), '117 revokes update, delete and truncate');
    for (const [file, list] of Object.entries(APPEND_ONLY_BY_MIGRATION)) {
      const sql = nodeFs.readFileSync(path.join(__dirname, '..', '..', 'migrations', file), 'utf8');
      assert.ok(/revoke delete, truncate on public\.%I from service_role, anon, authenticated, PUBLIC/.test(sql), `${file} revokes delete and truncate`);
      const stripped = sql.replace(/--[^\n]*/g, '').replace(/'UPDATE'/g, '');
      if (file === '113_sales_funnel_foundation.sql') {
        // 113 also holds two IMMUTABLE tables, which lose UPDATE too — and only those: the
        // revoke is a separate loop over the `immutable` array, never over append_only.
        const immutable = [...(/immutable text\[\] := array\[([^\]]*)\]/.exec(sql) || [, ''])[1].matchAll(/'([a-z_]+)'/g)].map((m) => m[1]);
        assert.deepStrictEqual([...immutable].sort(), ['re_reservation_status_events', 're_unit_status_events']);
        assert.ok(/foreach t in array immutable loop\s+execute format\('revoke update on public\.%I from service_role/.test(sql), '113 revokes UPDATE from the immutable list');
        assert.ok(!/revoke[^;]*\bupdate\b[^;]*re_inquir/i.test(stripped), '113 never revokes UPDATE on an inquiry table (a void is an update)');
      } else {
        assert.ok(!/revoke[^;]*\bupdate\b[^;]*from service_role/i.test(stripped), `${file} never revokes UPDATE`);
      }
      const named = [...(/append_only text\[\] := array\[([^\]]*)\]/.exec(sql) || [, ''])[1].matchAll(/'([a-z_]+)'/g)].map((m) => m[1]);
      assert.deepStrictEqual([...named].sort(), [...list].sort(), `${file}'s own list is the config's`);
    }
  });

  test('POST /settings/team converts through one database function — no per-table loop and no list of tables in Node (migration 111)', () => {
    const route = nodeFs.readFileSync(srcPath('routes/settings.js'), 'utf8');
    assert.ok(/rpc\('re_convert_solo_to_team'/.test(route), 'the route calls the function');
    assert.ok(!/ORG_SCOPED_TABLES/.test(route), 'the hand-written table list is gone');
    assert.ok(!/update\(\{ organization_id: team\.id \}\)/.test(route), 'no per-table organization_id update remains');
    assert.ok(/TEAM_ALREADY_EXISTS/.test(route) && /migration 111/.test(route), 'the refusal and the not-yet-applied case are handled');
  });

  // ═══ the remaining surfaces: one rating, everywhere ═════════════════════
  section('Payment Stress — the surfaces that used the credit score or the default-risk score');

  const stressRow = (customer, category, day = TODAY, org = ORG) => snapRow(customer, day, category, category === 'insufficient_data' ? null : ({ stable: 0, watch: 1, elevated: 3, critical: 5 })[category], org);
  const WRITERS = ['sales_rep', 'collections', 'documentation'];

  // ── Campaigns ──────────────────────────────────────────────────────────
  const campaigns = require('../services/campaignService');
  const audienceDb = () => {
    const db = emptyDb();
    db.re_campaigns = [];
    db.re_campaign_deliveries = [];
    const names = { a: 'Ada', b: 'Bayo', c: 'Chidi', d: 'Dayo', e: 'Efe', f: 'Femi', g: 'Gina', h: 'Hauwa' };
    for (const [id, full_name] of Object.entries(names)) {
      db.re_customers.push({ id, organization_id: id === 'h' ? 'org-other' : ORG, full_name, email: `${id}@example.test`, phone: '08030000000', whatsapp_opt_out: false, marketing_opt_out: false, credit_score: 20 });
    }
    db.re_payment_stress_snapshots.push(
      stressRow('a', 'stable'), stressRow('b', 'watch'), stressRow('c', 'elevated'), stressRow('d', 'critical'),
      stressRow('e', 'insufficient_data'),
      // f: no snapshot at all. g: Elevated, but the last one is five days old (stale). h: another workspace.
      stressRow('g', 'elevated', dayAgo(5)), stressRow('h', 'critical', TODAY, 'org-other'),
    );
    return db;
  };
  const audience = (db, filter) => run(db, async () => (await campaigns.resolveAudience(ORG, filter)).map((c) => c.id).sort());

  await onFixtureDay('campaign audience "payment_stress": buyers at or above the floor, by the category the screens show — never Insufficient data, never an unassessed, stale or other-workspace buyer', async () => {
    assert.deepStrictEqual(await audience(audienceDb(), { audience: 'payment_stress', payment_stress_min: 'watch' }), ['b', 'c', 'd']);
    assert.deepStrictEqual(await audience(audienceDb(), { audience: 'payment_stress', payment_stress_min: 'elevated' }), ['c', 'd']);
    assert.deepStrictEqual(await audience(audienceDb(), { audience: 'payment_stress', payment_stress_min: 'critical' }), ['d']);
    const preview = await run(audienceDb(), () => campaigns.previewAudience(ORG, { audience: 'payment_stress', payment_stress_min: 'elevated' }));
    assert.strictEqual(preview.count, 2, 'a preview can never disagree with a send: the same function');
  });

  await onFixtureDay('campaign audience: "credit_below" is retired — nothing can create, preview or send it; an unknown floor, "stable" and "insufficient_data" are refused too', async () => {
    for (const bad of [{ audience: 'credit_below', credit_score_below: 50 }, { audience: 'payment_stress' }, { audience: 'payment_stress', payment_stress_min: 'stable' },
      { audience: 'payment_stress', payment_stress_min: 'insufficient_data' }, { audience: 'payment_stress', payment_stress_min: 'high' }]) {
      await assert.rejects(run(audienceDb(), () => campaigns.previewAudience(ORG, bad)), (e) => e.statusCode === 400, JSON.stringify(bad));
    }
    await assert.rejects(run(audienceDb(), () => campaigns.create({ orgId: ORG, userId: 'u' }, { name: 'n', type: 'sms', message_body: 'm', target_filter: { audience: 'credit_below', credit_score_below: 50 } })), /retired/);
    assert.ok(!campaigns.AUDIENCES.includes('credit_below') && campaigns.AUDIENCES.includes('payment_stress'));
  });

  await onFixtureDay('a campaign saved with the retired audience cannot be sent: a plain 400, nobody messaged, and it is NOT left stuck at "sending"', async () => {
    const db = audienceDb();
    db.re_campaigns.push({ id: 'c1', organization_id: ORG, name: 'Old', type: 'sms', message_body: 'hi', status: 'scheduled', deleted_at: null, target_filter: { audience: 'credit_below', credit_score_below: 50 } });
    await assert.rejects(run(db, () => campaigns.send(ORG, 'c1')), (e) => e.statusCode === 400 && /retired/.test(e.message));
    assert.strictEqual(db.re_campaigns[0].status, 'scheduled', 'the claim was never taken');
    assert.strictEqual(db.re_campaign_deliveries.length, 0);
  });

  await onFixtureDay('a campaign whose audience cannot be READ gives its claim back instead of sticking at "sending"', async () => {
    const db = audienceDb();
    // Email: an SMS campaign is refused earlier, before the claim, for a workspace with no
    // Termii key of its own (#19) — this test is about the audience read.
    db.re_campaigns.push({ id: 'c2', organization_id: ORG, name: 'New', type: 'email', message_body: 'hi', status: 'draft', deleted_at: null, target_filter: { audience: 'payment_stress', payment_stress_min: 'elevated' } });
    Object.defineProperty(db, 're_payment_stress_snapshots', { get() { throw new Error('relation does not exist'); } });
    await assert.rejects(run(db, () => campaigns.send(ORG, 'c2')), /does not exist/);
    assert.strictEqual(db.re_campaigns[0].status, 'draft');
  });

  test('campaign audience: the screen offers "Payment stress", labels a retired one as retired, and sends the floor the server expects', () => {
    const screens = readFrontend('screens.js');
    assert.ok(/\['payment_stress', 'Buyers by payment stress…'\]/.test(screens) && !/\['credit_below'/.test(screens));
    assert.ok(/name="payment_stress_min"/.test(screens) && /audience: 'payment_stress', payment_stress_min: v\.payment_stress_min/.test(screens));
    assert.ok(/Retired audience \(credit score\) — cannot be sent/.test(screens), 'an old campaign keeps its record, labelled');
  });

  // ── Reports and exports ────────────────────────────────────────────────
  const reportsRouter2 = require('../routes/reports');
  async function httpText(router, route, db, { role = 'owner', userId = 'u-owner' } = {}) {
    const app = express(); app.use(express.json());
    app.use((req, _res, next) => { req.orgId = ORG; req.userId = userId; req.orgRole = role; req.orgBranchPermissions = null; req.user = { id: userId, email: 'x@example.test' }; next(); });
    app.use('/', router);
    app.use((err, _req, res, _next) => res.status(err.statusCode || 500).json({ error: err.message }));
    const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    try {
      return await run(db, async () => {
        const res = await fetch(`http://127.0.0.1:${server.address().port}${route}`);
        return { status: res.status, text: await res.text() };
      });
    } finally { server.close(); }
  }
  const [B1, B2, B3] = ['aaaaaaaa-0000-4000-8000-000000000001', 'aaaaaaaa-0000-4000-8000-000000000002', 'aaaaaaaa-0000-4000-8000-000000000003'];
  const exportDb = () => {
    const db = listDb();
    db.re_reservations = [B1, B2, B3].map((id, i) => ({
      id: `rx${i}`, organization_id: ORG, customer_id: id, status: 'confirmed', reserved_at: '2026-06-01T00:00:00Z', escalation_stage: 'none',
      re_customers: { full_name: ['My Buyer', 'Their Buyer', 'Thin Buyer'][i], email: null, phone: null, referral_code: null, credit_score: 62 },
      re_units: { unit_number: `U${i}`, list_price: 1_000_000, re_projects: { name: 'P' } }, re_sales_reps: null, re_installment_plans: [],
    }));
    return db;
  };

  await onFixtureDay('custom report: the "Payment stress" column carries the category (Insufficient data with its overdue fact; blank when not assessed) — never the credit score', async () => {
    const res = await httpText(reportsRouter2, '/custom-export?fields=buyer_name,payment_stress', exportDb());
    assert.strictEqual(res.status, 200);
    const lines = res.text.replace(/^﻿/, '').trim().split(/\r?\n/);
    assert.strictEqual(lines[0], 'Buyer name,Payment stress');
    assert.deepStrictEqual(lines.slice(1), ['My Buyer,Elevated — not overdue', 'Their Buyer,Critical — not overdue', 'Thin Buyer,Insufficient data — 12 days overdue']);
    assert.ok(!/62|credit/i.test(res.text));
  });

  await onFixtureDay('custom report: an old link asking for "credit_score" gets the Payment stress column, once, and never the score', async () => {
    const res = await httpText(reportsRouter2, '/custom-export?fields=credit_score,buyer_name,payment_stress', exportDb());
    assert.strictEqual(res.status, 200);
    const header = res.text.replace(/^﻿/, '').split(/\r?\n/)[0];
    assert.strictEqual(header, 'Payment stress,Buyer name', 'one column, in the position first asked for');
    assert.ok(!/62|credit/i.test(res.text));
    const cols = reportsRouter2.buildCustomReportColumns('credit_score,constructor,__proto__,toString');
    assert.strictEqual(cols.length, 1, 'inherited object keys are not fields');
  });

  await onFixtureDay('Buyers CSV: "Payment stress" replaced "Credit score" — the same category as the screen — and the score is not in the file', async () => {
    const res = await httpText(reportsRouter2, '/export/customers', exportDb());
    assert.strictEqual(res.status, 200);
    const lines = res.text.replace(/^﻿/, '').trim().split(/\r?\n/);
    assert.ok(lines[0].includes('Payment stress') && !/Credit score/.test(lines[0]), lines[0]);
    const col = lines[0].split(',').indexOf('Payment stress');
    const byName = Object.fromEntries(lines.slice(1).map((l) => { const c = l.split(','); return [c[0], c[col]]; }));
    assert.strictEqual(byName['My Buyer'], 'Elevated — not overdue');
    assert.strictEqual(byName['Their Buyer'], 'Critical — not overdue');
    assert.ok(/Insufficient data/.test(lines.find((l) => l.startsWith('Thin Buyer'))));
    assert.ok(!/credit|\b62\b|\b41\b/i.test(res.text));
  });

  await onFixtureDay('exports: Documentation, a Sales Executive and Collections are refused both files (403) — only an owner or director reaches a rating in a spreadsheet', async () => {
    for (const role of ['documentation', 'sales_rep', 'collections']) {
      assert.strictEqual((await httpText(reportsRouter2, '/custom-export?fields=payment_stress', exportDb(), { role })).status, 403, `${role} custom`);
      assert.strictEqual((await httpText(reportsRouter2, '/export/customers', exportDb(), { role })).status, 403, `${role} buyers`);
    }
    assert.ok(perms.canAccess('branch_manager', 'reports.export', { reporting: true }) && !perms.canAccess('branch_manager', 'reports.export', { reporting: false }), 'a branch manager only with the reporting toggle');
  });

  await onFixtureDay('MUTATION: a report column that goes back to the credit score is caught', async () => {
    const mutant = loadMutant('routes/reports.js', [["payment_stress: ['Payment stress', (r) => stressCell(r.__stress)],", "payment_stress: ['Payment stress', (r) => r.re_customers?.credit_score ?? ''],"]]);
    const res = await httpText(mutant, '/custom-export?fields=payment_stress', exportDb());
    assert.ok(/62/.test(res.text), 'the mutant puts the score in the Payment stress column — the real file never contains it (asserted above)');
  });

  // ── Hardship: the category the buyer had BEFORE they asked ──────────────
  await onFixtureDay('categoryBefore: the latest snapshot earlier than the request day — never one taken on or after it (a hardship request is itself a signal)', async () => {
    const db = emptyDb();
    db.re_payment_stress_snapshots.push(stressRow('w', 'watch', dayAgo(3)), stressRow('w', 'elevated', TODAY), stressRow('w', 'critical', dayAgo(1)));
    const before = await run(db, () => stress.categoryBefore(ORG, 'w', TODAY));
    assert.deepStrictEqual(before, { category: 'critical', label: 'Critical', as_of: dayAgo(1) });
    const onlyToday = emptyDb(); onlyToday.re_payment_stress_snapshots.push(stressRow('w', 'elevated', TODAY));
    assert.strictEqual(await run(onlyToday, () => stress.categoryBefore(ORG, 'w', TODAY)), null, 'a snapshot from the request day itself is excluded');
    const old = emptyDb(); old.re_payment_stress_snapshots.push(stressRow('w', 'stable', dayAgo(20)));
    assert.strictEqual(await run(old, () => stress.categoryBefore(ORG, 'w', TODAY)), null, 'older than the look-back reads as not assessed');
    const foreign = emptyDb(); foreign.re_payment_stress_snapshots.push(stressRow('w', 'stable', dayAgo(2), 'org-other'));
    assert.strictEqual(await run(foreign, () => stress.categoryBefore(ORG, 'w', TODAY)), null, 'another workspace\'s snapshot of this id is never read');
  });

  await onFixtureDay('MUTATION: reading the snapshot on the request day (the request counted as its own evidence) is caught', async () => {
    const mutant = loadMutant('services/paymentStressService.js', [[".lt('generated_on', beforeDay)", ".lte('generated_on', beforeDay)"]]);
    const db = emptyDb(); db.re_payment_stress_snapshots.push(stressRow('w', 'watch', dayAgo(3)), stressRow('w', 'elevated', TODAY));
    const got = await run(db, () => mutant.categoryBefore(ORG, 'w', TODAY));
    assert.strictEqual(got.category, 'elevated', 'the mutant reads today\'s — the real answer is Watch');
  });

  await onFixtureDay('a review writes the recommendation to the ledger on the Payment Stress basis, from the category before the request, and sends no credit score', async () => {
    const hardship = require('../services/hardshipService');
    const db = emptyDb();
    db.re_payment_stress_snapshots.push(stressRow('w', 'stable', dayAgo(2)), stressRow('w', 'critical', TODAY));
    db.re_hardship_requests = [{ id: 'h1', organization_id: ORG, customer_id: 'w', reservation_id: 'r1', status: 'pending', pause_months: 2, reason: 'a long enough reason to ask', created_at: `${TODAY}T08:00:00Z`, re_customers: { id: 'w', full_name: 'Wale', phone: null, email: null } }];
    for (const t of ['re_approval_requests', 're_portal_notifications', 're_notifications', 're_push_notifications']) db[t] = db[t] || [];
    const req = { orgId: ORG, userId: 'u-owner', orgRole: 'owner', user: { id: 'u-owner', email: 'o@example.test' }, ip: '127.0.0.1', headers: {}, get: () => null };
    await run(db, () => hardship.reviewRequest(req, 'h1', 'denied'));
    const row = db.re_decision_ledger.find((r) => r.recommendation_type === 'hardship');
    assert.ok(row, 'a ledger row was written');
    assert.strictEqual(row.archta_recommendation.basis, 'payment_stress');
    assert.strictEqual(row.archta_recommendation.action, 'approve', 'Stable before the request: approve (the Critical snapshot taken on the request day is not read)');
    assert.strictEqual(row.was_override, true, 'the human denied what the rule would have approved');
    assert.ok(!/credit|tier/i.test(JSON.stringify(row.archta_recommendation)));
    assert.ok(!/credit_score/.test(codeOnly(readSrc('services/hardshipService.js')).replace(/creditScore\.recompute/g, '')), 'the request is read without the credit score');
  });

  // ── Plan recommendations ────────────────────────────────────────────────
  await onFixtureDay('plan recommendation state: the buyer is described by the category (or "not_assessed"), and no credit score reaches the model or the rep', async () => {
    const plans = require('../services/planRecommendationService');
    const db = emptyDb();
    db.re_units = [{ id: 'u1', organization_id: ORG, list_price: 10_000_000, project_id: 'p1', re_projects: { name: 'Eval Estate', location: 'Lagos' } }];
    db.re_customers.push({ id: 'w', organization_id: ORG, credit_score: 15 }, { id: 'n', organization_id: ORG, credit_score: 15 });
    db.re_installment_plans = [];
    db.re_payment_stress_snapshots.push(stressRow('w', 'elevated'));
    const seen = await run(db, () => plans.gatherPlanState(ORG, 'w', 'u1'));
    assert.strictEqual(seen.buyer_payment_stress, 'elevated');
    assert.ok(!/credit|"buyer_credit/i.test(JSON.stringify(seen)), JSON.stringify(seen));
    assert.strictEqual((await run(db, () => plans.gatherPlanState(ORG, 'w', 'u1', { canSeeStress: false }))).buyer_payment_stress, 'not_assessed', 'a caller who may not see a category gets an unrated buyer\'s plan');
    assert.strictEqual((await run(db, () => plans.gatherPlanState(ORG, 'n', 'u1'))).buyer_payment_stress, 'not_assessed', 'no snapshot is "not assessed", not "fine"');
    const rec = plans.buildFallbackRecommendation(seen);
    assert.ok(/Elevated/.test(rec.reasoning) && rec.recommended_installments === 6);
    assert.ok(/can\(req, 'paymentStress\.read'\)/.test(readSrc('services/planRecommendationService.js')), 'the caller\'s permission decides whether the category is used');
    assert.ok(!perms.canAccess('documentation', 'reservations.create') && !perms.canAccess('collections', 'reservations.create'), 'only sellers reach the recommendation');
  });

  // ── The AI assistant ────────────────────────────────────────────────────
  await onFixtureDay('assistant context: buyers needing attention and the category distribution — tokenised, with no credit score, default-risk score or real name anywhere', async () => {
    const assistant2 = require('../services/aiAssistantService');
    const db = emptyDb();
    db.re_customers.push({ id: 'w', organization_id: ORG, full_name: 'Chinedu Okafor', credit_score: 12 }, { id: 'x', organization_id: ORG, full_name: 'Amaka Eze', credit_score: 95 });
    db.re_reservations = [{ id: 'r1', organization_id: ORG, customer_id: 'w', status: 'confirmed', default_risk_score: 91, re_units: { unit_number: 'B4', re_projects: { name: 'Eval Estate' } } }];
    db.re_payment_stress_snapshots.push(stressRow('w', 'critical'), stressRow('x', 'stable'), stressRow('y', 'insufficient_data'));
    for (const t of ['re_agent_actions']) db[t] = [];
    const tokenizer = assistant2.createRefTokenizer();
    const ctx = await run(db, () => assistant2.gatherBaseContext(ORG, tokenizer, NOW));
    assert.strictEqual(ctx.buyers_needing_attention.length, 1);
    assert.strictEqual(ctx.buyers_needing_attention[0].payment_stress, 'Critical');
    assert.match(ctx.buyers_needing_attention[0].customer_ref, /^BUYER_\d+$/);
    assert.deepStrictEqual(ctx.payment_stress_distribution, { stable: 1, watch: 0, elevated: 0, critical: 1, insufficient_data: 1 });
    const text = JSON.stringify(ctx);
    assert.ok(!/credit|default_risk|top_defaulting|Chinedu|Okafor|Amaka/i.test(text), text.slice(0, 300));
    const buyers = await run(db, () => assistant2.gatherCategoryContext(ORG, 'buyers', assistant2.createRefTokenizer(), NOW));
    assert.deepStrictEqual(Object.keys(buyers), ['highest_payment_stress_buyers']);
    assert.ok(!/credit|Chinedu/i.test(JSON.stringify(buyers)));
  });

  await testAsync('MUTATION: unpinned on a later date, each of the eight dated Payment Stress tests fails — how six of them broke on 14 Dec', async () => {
    const dated = ['it is the job\'s own path', 'the audit entry names the run and the caller', 'GET /customers/:id: the drawer', 'GET /customers/:id: documentation gets no', 'GET /dashboard/at-risk:',
      'campaign audience "payment_stress"', 'plan recommendation state', 'assistant context: buyers needing'];
    const before = global.Date;
    const LATER = '2027-06-30T10:00:00Z';
    for (const start of dated) {
      const names = [...fixtureDayBodies.keys()].filter((name) => name.startsWith(start));
      assert.strictEqual(names.length, 1, `${start}: the check names a test that exists`);
      const body = fixtureDayBodies.get(names[0]);
      await assert.rejects(atClock(LATER, body), `${start}: passes on a later date without the pin, so the pin proves nothing`);
      await atClock(LATER, () => atClock(NOW, body));   // the pin wins over any outer date
    }
    assert.strictEqual(global.Date, before, 'the clock is put back, after a failure too');
  });

  await onFixtureDay('MUTATION: an assistant context that goes back to a credit-score distribution is caught', async () => {
    const mutant = loadMutant('services/aiAssistantService.js', [['payment_stress_distribution: stressDistribution,', 'credit_score_distribution: stressDistribution,']]);
    const db = emptyDb(); db.re_agent_actions = [];
    const ctx = await run(db, () => mutant.gatherBaseContext(ORG, mutant.createRefTokenizer(), NOW));
    assert.ok(/credit/i.test(JSON.stringify(ctx)), 'the mutant puts a credit key in the context — the real context never has one (asserted above)');
  });

  // ── Developer DNA ───────────────────────────────────────────────────────
  await onFixtureDay('Developer DNA "Elevated or Critical" share: of RATED buyers only, null below ten, fresh snapshots only, this workspace only', async () => {
    const dna = require('../services/developerDnaService');
    const mk = (n, category, day = TODAY, org = ORG) => Array.from({ length: n }, (_, i) => stressRow(`${category}-${day}-${org}-${i}`, category, day, org));
    const db = emptyDb();
    db.re_payment_stress_snapshots.push(...mk(7, 'stable'), ...mk(2, 'watch'), ...mk(2, 'elevated'), ...mk(1, 'critical'), ...mk(3, 'insufficient_data'),
      ...mk(5, 'critical', dayAgo(9)), ...mk(9, 'critical', TODAY, 'org-other'));
    const share = await run(db, () => stress.elevatedShare(ORG, { now: NOW }));
    assert.deepStrictEqual(share, { rated: 12, share: 0.25 }, 'Insufficient data, stale snapshots and another workspace are all outside it');
    const thin = emptyDb(); thin.re_payment_stress_snapshots.push(...mk(9, 'critical'));
    assert.deepStrictEqual(await run(thin, () => stress.elevatedShare(ORG, { now: NOW })), { rated: 9, share: null }, 'nine rated buyers: no percentage');
    assert.strictEqual(await run(thin, () => dna.computeStressShare(ORG)), null);
    assert.ok(/stress_elevated_share/.test(readSrc('services/developerDnaService.js')) && /avg_credit_score/.test(readSrc('services/developerDnaService.js')), 'beside the credit-score average, not instead of it');
  });

  await onFixtureDay('Developer DNA peer benchmark: the new metric averages only the peers that have one; the credit-score average is untouched', async () => {
    const dna = require('../services/developerDnaService');
    const db = emptyDb();
    db.re_developer_dna = [0.2, 0.4, null, null, 0.3].map((v, i) => ({ id: `d${i}`, organization_id: `peer-${i}`, avg_credit_score: 60 + i, stress_elevated_share: v }));
    db.re_developer_dna.push({ id: 'me', organization_id: ORG, avg_credit_score: 99, stress_elevated_share: 0.9 });
    const bench = await run(db, () => dna.getPeerBenchmark(ORG));
    assert.strictEqual(bench.eligible, true);
    assert.strictEqual(bench.averages.stress_elevated_share, 0.3, 'null peers are left out, not read as 0, and this workspace is excluded');
    assert.strictEqual(bench.averages.avg_credit_score, 62, 'unchanged');
    const src = codeOnly(readSrc('services/developerDnaService.js'));
    assert.ok(/isMissingColumn/.test(src) && /apply migrations\/109/.test(src), 'a database that has not run 109 keeps computing every other metric');
    assert.ok(/'stress_elevated_share', 'Rated buyers at Elevated or Critical payment stress'/.test(readFrontend('screens.js')) && /\['avg_credit_score'/.test(readFrontend('screens.js')));
    assert.ok(!perms.canAccess('sales_director', 'analytics.developerDna') && perms.canAccess('owner', 'analytics.developerDna'), 'owner only, as ever');
  });

  // ── The forecast's dead weight, and the default-risk list ───────────────
  await onFixtureDay('the forecast gather no longer reads the whole buyer table for a candidate list nobody read', async () => {
    const fc2 = require('../services/forecastService');
    const tables = [];
    const db = emptyDb(); db.re_projects = [];
    await withFakeStore(db, async () => {
      const { supabaseRaw: raw } = require('../middleware/orgContext');
      const real = raw.from;
      raw.from = (t) => { tables.push(t); return real(t); };
      try { const state = await quiet(() => fc2.gatherForecastState(ORG, NOW)); assert.ok(!('risk_candidates' in state) && !('nameByCustomerRef' in state)); } finally { raw.from = real; }
    }, UNIQUES);
    assert.ok(!tables.includes('re_customers'), tables.join(','));
    const src = codeOnly(readSrc('services/forecastService.js'));
    assert.ok(!/risk_candidates|MAX_RISK_CANDIDATES|RISK_RANK|assessDefaultRisk/.test(src));
  });

  test('topDefaultRisks is gone: nothing reads a list of buyers ranked by default-risk score, in code or on a screen', () => {
    const walk = (dir, out = []) => {
      for (const e of nodeFs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) { if (e.name !== 'test') walk(full, out); } else if (e.name.endsWith('.js')) out.push(full);
      }
      return out;
    };
    const offenders = walk(srcPath('.')).filter((f) => /topDefaultRisks/.test(codeOnly(nodeFs.readFileSync(f, 'utf8'))));
    assert.deepStrictEqual(offenders, []);
    assert.ok(!('topDefaultRisks' in require('../services/defaultRiskService')));
    assert.ok(!/default_risk_score/.test(codeOnly(readSrc('routes/dashboard.js'))), 'the At Risk response no longer carries it');
  });

  // ── Pruning ─────────────────────────────────────────────────────────────
  await testAsync('pruneSnapshots asks the database with TODAY IN LAGOS (not the UTC date), returns its counts, and never throws', async () => {
    const { supabaseRaw: raw } = require('../middleware/orgContext');
    const real = raw.rpc;
    const calls = [];
    try {
      raw.rpc = async (name, args) => { calls.push([name, args]); return { data: { expired: 4, thinned: 11 }, error: null }; };
      const ok = await quiet(() => stress.pruneSnapshots({ now: new Date('2026-12-09T23:30:00Z') }));
      assert.deepStrictEqual(calls, [['re_prune_payment_stress_snapshots', { p_today: '2026-12-10' }]], '23:30 UTC on the 9th is 00:30 Lagos on the 10th');
      assert.deepStrictEqual(ok, { skipped: false, expired: 4, thinned: 11 });
      raw.rpc = async () => ({ data: null, error: { code: 'PGRST202', message: 'function not found' } });
      const missing = await quiet(() => stress.pruneSnapshots({ now: NOW }));
      assert.strictEqual(missing.skipped, true);
      assert.ok(/108/.test(missing.reason), 'a deploy ahead of the migration is skipped, not an error');
      raw.rpc = async () => ({ data: null, error: { code: '22023', message: 'p_today is not today' } });
      const refused = await quiet(() => stress.pruneSnapshots({ now: NOW }));
      assert.deepStrictEqual([refused.skipped, refused.expired, refused.thinned], [true, 0, 0]);
      raw.rpc = async () => { throw new Error('network down'); };
      assert.strictEqual((await quiet(() => stress.pruneSnapshots({ now: NOW }))).skipped, true, 'a thrown error is swallowed too');
    } finally { raw.rpc = real; }
  });

  test('the daily job prunes once per run, platform-wide, after every workspace has its own snapshot — and the policy in SQL is the policy in the config', () => {
    const job = readSrc('jobs/daily.js');
    assert.strictEqual((job.match(/await pruneStressSnapshots\(\)/g) || []).length, 1);
    assert.ok(job.indexOf('await pruneStressSnapshots()') > job.indexOf('await assessPaymentStress(orgId)'));
    const sql = nodeFs.readFileSync(path.join(__dirname, '..', '..', 'migrations', '108_payment_stress_pruning.sql'), 'utf8');
    const cfg = require('../config/paymentStress');
    assert.ok(new RegExp(`p_today - ${cfg.PRUNE_DAILY_DAYS};`).test(sql) && new RegExp(`interval '${cfg.PRUNE_EXPIRE_MONTHS} months'`).test(sql));
    assert.ok(/security definer/i.test(sql) && /set search_path = public, pg_temp/.test(sql));
    assert.ok(/revoke all on function re_prune_payment_stress_snapshots\(date\) from public, anon, authenticated/.test(sql) && /grant execute on function re_prune_payment_stress_snapshots\(date\) to service_role/.test(sql));
    assert.ok(/has_function_privilege/.test(sql) && /has_table_privilege\('service_role', 'public\.re_payment_stress_snapshots', p\)/.test(sql), 'it verifies its own grants, and that 106/107 still hold');
  });

  // ── Roles: Documentation never reaches a figure that carries naira ──────
  test('Documentation reaches none of the changed surfaces; nor do the roles that were never meant to', () => {
    const surfaces = ['paymentStress.read', 'campaigns.read', 'campaigns.write', 'campaigns.send', 'reports.export', 'reports.customExport', 'ai.ask', 'analytics.developerDna', 'hardship.review', 'reservations.create', 'financial.view'];
    for (const action of surfaces) assert.ok(!perms.canAccess('documentation', action), `documentation: ${action}`);
    for (const role of ['sales_director', 'sales_rep', 'collections']) {
      for (const action of ['campaigns.write', 'campaigns.send', 'analytics.developerDna']) assert.ok(!perms.canAccess(role, action), `${role}: ${action}`);
    }
    const everyToggle = { sales: true, collections: true, inventory: true, documents: true, reporting: true, commissions: true, corrections: true, escrow: true };
    for (const action of ['campaigns.read', 'campaigns.write', 'campaigns.send', 'ai.ask', 'analytics.developerDna']) {
      assert.ok(!perms.canAccess('branch_manager', action, everyToggle), `a branch manager never holds ${action}, whatever the toggles`);
    }
    assert.ok(perms.canAccess('branch_manager', 'hardship.review', { corrections: true }) && !perms.canAccess('branch_manager', 'hardship.review', { corrections: false }));
  });

  // ── The mutation check: a second rating cannot appear beside the category ─
  test('MUTATION: putting the credit score or default-risk score back on a buyer screen is caught by the guard that real code passes', () => {
    const guard = (text) => !/inputs\.credit_score|inputs\.default_risk_score|Default-risk score|creditTier|\.credit_score\b|default_risk_score/.test(codeOnly(text));
    const screens = readFrontend('screens.js');
    assert.ok(guard(screens), 'the real screens pass');
    for (const reintroduced of [
      "\n  if (inputs.credit_score != null) { inputLines.push('Credit score ' + esc(inputs.credit_score)); }\n",
      "\n  var risk = 'Default-risk score ' + esc(c.default_risk_score);\n",
      "\n  function creditTier(score) { return score; }\n",
    ]) assert.ok(!guard(screens + reintroduced), reintroduced.trim());
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // MISSED INSTALLMENTS — a fact, not a trend (model version 2)
  // ═══════════════════════════════════════════════════════════════════════════
  section('Payment Stress — missed installments are facts: never Stable, never Insufficient Data');

  const AFTER_CUTOFF = new Date('2026-12-10T17:05:00Z'); // 18:05 Lagos on 10 Dec
  // A buyer with one active plan. dues: due dates; amounts default to ₦100,000. `paid[i]` is a list of
  // payments on installment i: { amount, realloc }. One open installment far in the future is added so the
  // buyer has an open balance. `status` is what the sweep has marked a past-due row ('pending' = it has not run).
  function customBuyer(id, dues, { amounts = [], paid = {}, status = 'pending', reservationStatus = 'confirmed', planStatus = 'active' } = {}) {
    const schedule = dues.map((due, i) => ({ id: `${id}-s${i}`, due_date: due, amount_due: amounts[i] ?? 100000, status: paid[i] && paid[i].full ? 'paid' : status }));
    schedule.push({ id: `${id}-open`, due_date: '2027-06-15', amount_due: 100000, status: 'pending' });
    const timing = new Map(); const live = new Map();
    dues.forEach((due, i) => {
      for (const [k, p] of (paid[i] ? paid[i].payments || [] : []).entries()) {
        const row = { id: `${id}-p${i}-${k}`, schedule_id: `${id}-s${i}`, amount: p.amount, paid_at: at(due), created_at: at(due), reallocated_from_payment_id: p.realloc ? 'orig' : null };
        live.set(row.schedule_id, [...(live.get(row.schedule_id) || []), row]);
        if (!p.realloc) timing.set(row.schedule_id, [...(timing.get(row.schedule_id) || []), row]);
      }
    });
    return {
      buyer: { id, name: id, reservations: [{ id: `${id}-res`, status: reservationStatus, plans: [{ id: `${id}-plan`, status: planStatus, schedule }] }] },
      timing, live,
    };
  }
  const assessCustom = (item, now = NOW) => {
    const state = {
      today: overdueSvc.lagosToday(now), buyers: [item.buyer], paymentsBySchedule: item.timing, livePaymentsBySchedule: item.live,
      promisesByCustomer: new Map(), activitiesByCustomer: new Map(), messagesByCustomer: new Map(), hardshipByCustomer: new Map(),
    };
    return stress.buildStressModel(state, { now }).get(item.buyer.id);
  };

  test('the thresholds are in the constants file: one missed is present, two or more or the oldest past 30 days is strong, three or the oldest at 60 days floors Elevated', () => {
    assert.deepStrictEqual(cfg.MISSED, { present_count: 1, strong_count: 2, strong_days: 30, elevated_floor_count: 3, elevated_floor_days: 60 });
    assert.strictEqual(cfg.MODEL_VERSION, 2);
  });

  test('missed installments by count and age: present, strong, the Elevated floor — and the category the points and the floor give', () => {
    const cases = [
      // [label, dues, state, category, floor]
      ['one, 5 days',                [dayAgo(5)],                          'present', 'watch',    null],
      ['one, 30 days (not past 30)', [dayAgo(30)],                         'present', 'watch',    null],
      ['one, 31 days',               [dayAgo(31)],                         'strong',  'watch',    null],
      ['one, 59 days',               [dayAgo(59)],                         'strong',  'watch',    null],
      ['one, 60 days',               [dayAgo(60)],                         'strong',  'elevated', 'elevated'],
      ['two, both recent',           [dayAgo(5), dayAgo(6)],               'strong',  'watch',    null],
      ['three, all recent',          [dayAgo(1), dayAgo(2), dayAgo(3)],    'strong',  'elevated', 'elevated'],
    ];
    for (const [label, dues, state, category, floor] of cases) {
      const a = assessCustom(customBuyer('t', dues));
      assert.strictEqual(a.evidence.signals.missed_installments.state, state, label);
      assert.strictEqual(a.category, category, label);
      assert.strictEqual(a.evidence.floor, floor, label);
      assert.strictEqual(a.evidence.signals.missed_installments.missed_count, dues.length, label);
      assert.ok(a.points >= 1, `${label}: a rated buyer carries points`);
      assert.strictEqual(stress.categoryFor(a.points), a.category, `${label}: points and category never disagree`);
    }
  });

  test('"due today" follows overdueService: not missed before 18:00 Lagos, missed (one day) from 18:00', () => {
    const before = assessCustom(customBuyer('c', [TODAY]), NOW);
    assert.strictEqual(before.evidence.signals.missed_installments.missed_count, 0, '11:00 Lagos — still inside the day');
    const after = assessCustom(customBuyer('c', [TODAY]), AFTER_CUTOFF);
    assert.strictEqual(after.evidence.signals.missed_installments.missed_count, 1);
    assert.strictEqual(after.evidence.signals.missed_installments.oldest_days_overdue, 1);
    assert.strictEqual(overdueSvc.isPastDue(TODAY, AFTER_CUTOFF), true, 'the same definition, not a second one');
  });

  test('THE STAGING CASE: a six-installment plan, four past due, no payments, is at least Elevated — never Stable, never Insufficient Data', () => {
    const dues = ['2026-08-15', '2026-09-15', '2026-10-15', '2026-11-15', '2026-12-15', '2027-01-15'];
    const buyer = customBuyer('alpha', dues, { status: 'pending' });
    // the schedule has 6 rows + the helper's open one; only the first four are past due on 10 Dec
    const a = assessCustom(buyer);
    assert.ok(['elevated', 'critical'].includes(a.category), a.category);
    assert.notStrictEqual(a.category, 'stable');
    assert.notStrictEqual(a.category, 'insufficient_data');
    assert.strictEqual(a.evidence.signals.missed_installments.missed_count, 4);
    assert.strictEqual(a.evidence.signals.missed_installments.oldest_days_overdue, 117, '15 Aug → 10 Dec');
    assert.strictEqual(a.evidence.floor, 'elevated');
    assert.strictEqual(a.evidence.v, 2);
    assert.strictEqual(stress.describeEvidence(a.evidence)[0], '4 installments unpaid past due, the oldest 117 days overdue', 'the strongest reason, first, in counts and days');
    // the same buyer where the sweep HAS marked them overdue reads the same — the signal does not wait for the sweep
    assert.strictEqual(assessCustom(customBuyer('alpha', dues, { status: 'overdue' })).category, a.category);
  });

  test('a ₦47.7m plan (7 installments, three past due): kobo-exact — one kobo short is still missed, an exact payment is not, reallocated credit covers, amounts never reach the evidence', () => {
    // ₦47,700,000.00 = 6 × ₦6,814,285.71 + ₦6,814,285.74
    const amounts = [6814285.71, 6814285.71, 6814285.71, 6814285.71, 6814285.71, 6814285.71, 6814285.74];
    const dues = ['2026-09-15', '2026-10-15', '2026-11-15', '2026-12-15', '2027-01-15', '2027-02-15', '2027-03-15'];
    const total = amounts.reduce((s, a) => s + Math.round(a * 100), 0);
    assert.strictEqual(total, 4770000000, 'the plan really is ₦47.7m to the kobo');
    const shape = (paid) => assessCustom(customBuyer('big', dues, { amounts, paid }));
    // installment 1 paid exactly (status flipped by the app), 2 one kobo short, 3 untouched
    const a = shape({ 0: { full: true, payments: [{ amount: 6814285.71 }] }, 1: { payments: [{ amount: 6814285.70 }] } });
    assert.strictEqual(a.evidence.signals.missed_installments.missed_count, 2, 'the one-kobo-short installment is still owed; the exact one is not');
    assert.strictEqual(a.evidence.signals.missed_installments.oldest_days_overdue, 56, '15 Oct → 10 Dec');
    assert.strictEqual(a.evidence.signals.missed_installments.state, 'strong');
    assert.strictEqual(a.evidence.signals.partial_payments.state, 'present', 'the one-kobo-short installment is also a part-payment, and says so');
    assert.strictEqual(a.category, 'elevated', 'two missed (2 points, no floor at 56 days) + one part-paid (1) = 3');
    // pays the missing kobo → one missed (the third)
    const b = shape({ 1: { payments: [{ amount: 6814285.70 }, { amount: 0.01 }] } });
    assert.strictEqual(b.evidence.signals.missed_installments.missed_count, 2, 'installment 1 (untouched) and 3 (untouched) are missed; 2 is covered to the kobo by two payments');
    const c = shape({ 0: { full: true, payments: [{ amount: 6814285.71 }] }, 1: { payments: [{ amount: 6814285.70 }, { amount: 0.01 }] } });
    assert.strictEqual(c.evidence.signals.missed_installments.missed_count, 1, 'part-payments add up in kobo: 6,814,285.70 + 0.01 covers the instalment, whatever the sweep has marked');
    // credit moved onto installment 3 by a reallocation covers it (the timing signals never see that row)
    const d = shape({ 0: { full: true, payments: [{ amount: 6814285.71 }] }, 1: { full: true, payments: [{ amount: 6814285.71 }] }, 2: { payments: [{ amount: 6814285.71, realloc: true }] } });
    assert.strictEqual(d.evidence.signals.missed_installments.missed_count, 0, 'reallocated credit is money applied');
    assert.strictEqual(d.evidence.signals.missed_installments.state, 'clear');
    const text = JSON.stringify([a, b, c, d]);
    assert.ok(!/6814285|47700000|4770000000/.test(text), 'counts and days only — no naira in a snapshot');
  });

  test('a waived installment, a superseded plan and a cancelled reservation are not missed', () => {
    const waived = customBuyer('w', [dayAgo(40)]); waived.buyer.reservations[0].plans[0].schedule[0].status = 'waived';
    assert.strictEqual(assessCustom(waived).evidence.signals.missed_installments.missed_count, 0);
    const superseded = customBuyer('s', [dayAgo(40)], { planStatus: 'superseded' });
    // a superseded plan gives no open balance at all: nothing to assess
    assert.strictEqual(assessCustom(superseded), undefined);
    const cancelled = customBuyer('k', [dayAgo(40)], { reservationStatus: 'cancelled' });
    assert.strictEqual(assessCustom(cancelled), undefined);
  });

  test('missed installments and Insufficient Data: a buyer with something unpaid is rated whatever the history; with nothing unpaid the old floor applies unchanged', () => {
    // one past-due installment, no history at all: the six trend signals would say "not enough data"
    const thin = assessCustom(customBuyer('thin', [dayAgo(10)]));
    assert.strictEqual(thin.category, 'watch');
    assert.notStrictEqual(thin.category, 'insufficient_data');
    assert.strictEqual(thin.evidence.known_signals, 1, 'the missed signal does not count toward the history floor — only restructuring is known here');
    // nothing past due and no history: Insufficient Data, as before
    const none = assessCustom(customBuyer('none', [dayAgo(-5)]));
    assert.strictEqual(none.category, 'insufficient_data');
    assert.strictEqual(none.points, null);
    assert.strictEqual(none.evidence.signals.missed_installments.state, 'clear');
    // a buyer who WAS Insufficient Data and then misses an installment becomes rated the day it is missed
    const was = assess('hist', [0, 4]);
    assert.strictEqual(was.category, 'insufficient_data');
    const nowMissing = assess('hist', [0, 4, 'unpaid']);
    assert.notStrictEqual(nowMissing.category, 'insufficient_data');
    assert.ok(nowMissing.evidence.signals.missed_installments.missed_count >= 1);
  });

  test('a clean history with nothing owed is still Stable — the signal adds nothing to a buyer who is not behind', () => {
    const a = assess('clean', [0, 0, 0, 0, 0, 0]);
    assert.strictEqual(a.category, 'stable');
    assert.strictEqual(a.evidence.signals.missed_installments.state, 'clear');
    assert.strictEqual(a.evidence.floor, null);
  });

  test('the older six-signal buyers still read as they did where nothing is missed: ELEVATED history, no unpaid row', () => {
    assert.strictEqual(assess('e', ELEVATED).category, 'elevated');
    assert.strictEqual(assess('e', ELEVATED).points, 3);
  });

  // ── The mutation checks: each fails if the rule stops being applied ───────
  test('MUTATION: unpaid past-due installments that stop counting, a floor that is dropped, or an Insufficient Data override that is removed are all caught', () => {
    const dues = ['2026-08-15', '2026-09-15', '2026-10-15', '2026-11-15', '2026-12-15'];
    const staging = customBuyer('alpha', dues);
    const thin = customBuyer('thin', [dayAgo(10)]);
    const old = customBuyer('old', [dayAgo(45)]);
    const verdict = (mod) => {
      const run1 = (item) => {
        const state = { today: TODAY, buyers: [item.buyer], paymentsBySchedule: item.timing, livePaymentsBySchedule: item.live, promisesByCustomer: new Map(), activitiesByCustomer: new Map(), messagesByCustomer: new Map(), hardshipByCustomer: new Map() };
        return mod.buildStressModel(state, { now: NOW }).get(item.buyer.id);
      };
      assert.ok(['elevated', 'critical'].includes(run1(staging).category), 'four unpaid installments read at least Elevated');
      assert.notStrictEqual(run1(thin).category, 'insufficient_data', 'one unpaid installment is never Insufficient Data');
      assert.strictEqual(run1(thin).category, 'watch');
      assert.strictEqual(run1(old).points, 2, 'one installment 45 days overdue is strong (2 points), not present (1)');
    };
    verdict(stress); // the real module passes
    const mutants = [
      ['unpaid installments stop counting', [['return summarizeOverdue(rows, payments, { now });', 'return summarizeOverdue([], [], { now });']]],
      ['the Elevated floor is dropped', [['const points = missed.floor ? Math.max(raw, cfg.CATEGORY_MIN_POINTS[missed.floor]) : raw;', 'const points = raw;']]],
      ['the Insufficient Data override is removed', [["const sufficient = missed.state !== 'clear' || (timed.length >= cfg.MIN_TIMED_INSTALLMENTS && known >= cfg.MIN_KNOWN_SIGNALS);", 'const sufficient = (timed.length >= cfg.MIN_TIMED_INSTALLMENTS && known >= cfg.MIN_KNOWN_SIGNALS);']]],
      ['the strong rule on age is dropped', [['if (count >= m.strong_count || oldest > m.strong_days) state = \'strong\';', 'if (count >= m.strong_count) state = \'strong\';']]],
      ['reallocated credit stops counting as paid', [["for (const p of asArray(livePaymentsBySchedule.get(row.id))) payments.push({ schedule_id: row.id, amount: p.amount });", "for (const p of asArray(livePaymentsBySchedule.get(row.id)).filter((x) => !x.reallocated_from_payment_id)) payments.push({ schedule_id: row.id, amount: p.amount });"]]],
    ];
    for (const [name, edits] of mutants) {
      let mutant;
      // the reallocation mutant edits a line written with a different shape; fall back to a loose match for it
      try { mutant = loadMutant('services/paymentStressService.js', edits); } catch (err) { assert.fail(`${name}: the mutation target moved — ${err.message}`); }
      if (name === 'reallocated credit stops counting as paid') {
        const realloc = customBuyer('r', ['2026-11-01'], { paid: { 0: { payments: [{ amount: 100000, realloc: true }] } } });
        const state = { today: TODAY, buyers: [realloc.buyer], paymentsBySchedule: realloc.timing, livePaymentsBySchedule: realloc.live, promisesByCustomer: new Map(), activitiesByCustomer: new Map(), messagesByCustomer: new Map(), hardshipByCustomer: new Map() };
        assert.strictEqual(stress.buildStressModel(state, { now: NOW }).get('r').evidence.signals.missed_installments.missed_count, 0, 'real module: credit moved onto it covers it');
        assert.strictEqual(mutant.buildStressModel(state, { now: NOW }).get('r').evidence.signals.missed_installments.missed_count, 1, `${name}: the mutant counts it as missed`);
        continue;
      }
      assert.throws(() => verdict(mutant), `${name}: the checks above must fail for this mutant`);
    }
  });

  // ── Gathering: the money it reads ─────────────────────────────────────────
  await testAsync('gather: a voided payment covers nothing; a reallocation row covers the installment it was applied to but is left out of the TIMING signals', async () => {
    const db = dbWith([{ id: 'x', spec: ['unpaid'] }]);
    const payment = (extra) => ({ id: `p-${db.re_payments.length}`, organization_id: ORG, schedule_id: 'x-r0', amount: 100000, paid_at: at(dayAgo(2)), created_at: at(dayAgo(2)), voided_at: null, reallocated_from_payment_id: null, ...extra });
    db.re_payments.push(payment({ voided_at: at(dayAgo(1)) }));
    let state = await run(db, () => stress.gatherStressState(ORG, NOW));
    assert.strictEqual(stress.buildStressModel(state, { now: NOW }).get('x').evidence.signals.missed_installments.missed_count, 1, 'the voided payment covers nothing');
    db.re_payments.push(payment({ reallocated_from_payment_id: 'orig' }));
    state = await run(db, () => stress.gatherStressState(ORG, NOW));
    assert.strictEqual(stress.buildStressModel(state, { now: NOW }).get('x').evidence.signals.missed_installments.missed_count, 0, 'moved credit covers it');
    assert.strictEqual(state.paymentsBySchedule.get('x-r0'), undefined, 'and is not timing evidence');
    assert.strictEqual(state.livePaymentsBySchedule.get('x-r0').length, 1);
  });

  // ── The fact beside every category ───────────────────────────────────────
  await testAsync('getForCustomers: EVERY category carries days overdue and the number of unpaid installments, live — from the same definition as the dashboard', async () => {
    const db = emptyDb();
    db.re_payment_stress_snapshots.push(
      snapRow('stab', TODAY, 'stable', 0), snapRow('watch', TODAY, 'watch', 1), snapRow('crit', TODAY, 'critical', 6), snapRow('thin', TODAY, 'insufficient_data', null), snapRow('clean', TODAY, 'stable', 0));
    const plan = (cust, status = 'active', res = 'confirmed') => ({ status, re_reservations: { customer_id: cust, status: res } });
    db.re_installment_schedule.push(
      { id: 'a1', organization_id: ORG, due_date: dayAgo(50), amount_due: 100000, status: 'overdue', re_installment_plans: plan('stab') },
      { id: 'a2', organization_id: ORG, due_date: dayAgo(20), amount_due: 100000, status: 'pending', re_installment_plans: plan('stab') },   // past due, the sweep has not run
      { id: 'b1', organization_id: ORG, due_date: dayAgo(9), amount_due: 100000, status: 'overdue', re_installment_plans: plan('watch') },
      { id: 'c1', organization_id: ORG, due_date: dayAgo(117), amount_due: 100000, status: 'overdue', re_installment_plans: plan('crit') },
      { id: 'd1', organization_id: ORG, due_date: dayAgo(12), amount_due: 100000, status: 'overdue', re_installment_plans: plan('thin') },
      { id: 'e1', organization_id: ORG, due_date: dayAgo(30), amount_due: 100000, status: 'pending', re_installment_plans: plan('clean') },    // covered by a part-payment total
      { id: 'e2', organization_id: ORG, due_date: TODAY, amount_due: 100000, status: 'pending', re_installment_plans: plan('clean') },        // due today, before 18:00
      { id: 'e3', organization_id: ORG, due_date: dayAgo(80), amount_due: 100000, status: 'overdue', re_installment_plans: plan('clean', 'superseded') },
      { id: 'e4', organization_id: ORG, due_date: dayAgo(80), amount_due: 100000, status: 'overdue', re_installment_plans: plan('clean', 'active', 'cancelled') },
    );
    db.re_payments.push(
      { id: 'q1', organization_id: ORG, schedule_id: 'e1', amount: 60000, voided_at: null }, { id: 'q2', organization_id: ORG, schedule_id: 'e1', amount: 40000, voided_at: null },
      { id: 'q3', organization_id: ORG, schedule_id: 'a1', amount: 100000, voided_at: '2026-12-01T00:00:00Z' },   // voided: covers nothing
    );
    const got = await run(db, () => stress.getForCustomers(ORG, ['stab', 'watch', 'crit', 'thin', 'clean'], { now: NOW }));
    const fact = (id) => [got.get(id).category, got.get(id).days_overdue, got.get(id).missed_installments];
    assert.deepStrictEqual(fact('stab'), ['stable', 50, 2], 'Stable never reads as "nothing is late": the oldest, and how many');
    assert.deepStrictEqual(fact('watch'), ['watch', 9, 1]);
    assert.deepStrictEqual(fact('crit'), ['critical', 117, 1]);
    assert.deepStrictEqual(fact('thin'), ['insufficient_data', 12, 1]);
    assert.deepStrictEqual(fact('clean'), ['stable', 0, 0], 'covered in kobo, due today before 18:00, a superseded plan and a cancelled reservation are not overdue');
  });

  // ── Rule-set versions: ratings from older rules are history, not a baseline ──
  const withVersion = (row, v) => ({ ...row, id: `${row.id}-v${v}`, evidence: { ...row.evidence, v } });
  await testAsync('versions: on the same day the newest rule-set is shown; an older-rules row is never the baseline for a trend', async () => {
    const db = emptyDb();
    db.re_payment_stress_snapshots.push(
      withVersion(snapRow('m', TODAY, 'stable', 0), 1), withVersion(snapRow('m', TODAY, 'elevated', 3), 2),      // regenerated beside the old one
      withVersion(snapRow('m', dayAgo(9), 'critical', 5), 1),                                                    // old rules: not comparable
      withVersion(snapRow('n', TODAY, 'elevated', 3), 2), withVersion(snapRow('n', dayAgo(9), 'watch', 1), 2),
    );
    const got = await run(db, () => stress.getForCustomers(ORG, ['m', 'n'], { now: NOW, withTrend: true }));
    assert.strictEqual(got.get('m').category, 'elevated', 'the corrected rating, not the stale Stable beside it');
    assert.strictEqual(got.get('m').trend, null, 'a change of rules is not a change in the buyer');
    assert.strictEqual(got.get('m').previous, null);
    assert.strictEqual(got.get('n').trend, 'worse', 'same rules on both days: a real trend');
    const all = await run(db, () => stress.latestForOrg(ORG, { now: NOW }));
    assert.strictEqual(all.get('m').category, 'elevated');
  });

  await testAsync('regeneration: a buyer whose snapshot today is from older rules gets the corrected one beside it — with the new index; nothing is edited, no task is filed, and a second run adds nothing', async () => {
    const db = dbWith([{ id: 'b', spec: ELEVATED }]);
    db.re_payment_stress_snapshots.push(withVersion(snapRow('b', TODAY, 'stable', 0), 1), withVersion(snapRow('b', dayAgo(1), 'stable', 0), 1));
    const before = JSON.stringify(db.re_payment_stress_snapshots);
    const noUnique = {}; // migrations/110: the index is per (day, rule-set version) — one row per version is all the fake needs to model
    const first = await withFakeStore(db, () => quiet(() => stress.computeAndStoreForOrg(ORG, { now: NOW })), noUnique);
    assert.strictEqual(first.inserted, 1);
    assert.strictEqual(first.tasks_filed, 0, 'Stable→Elevated across a change of rules is not "moved up": the old rating is not a baseline');
    assert.strictEqual(db.re_payment_stress_snapshots.length, 3);
    assert.ok(before.length && JSON.stringify(db.re_payment_stress_snapshots.slice(0, 2)) === before, 'the old rows are exactly as they were');
    const fresh = db.re_payment_stress_snapshots.find((r) => r.evidence.v === 2);
    assert.strictEqual(fresh.category, 'elevated');
    const second = await withFakeStore(db, () => quiet(() => stress.computeAndStoreForOrg(ORG, { now: NOW })), noUnique);
    assert.strictEqual(second.inserted, 0);
    assert.strictEqual(db.re_payment_stress_snapshots.length, 3);
  });

  await testAsync('before migration 110 the old one-per-day index refuses the corrected row: the run reports it, writes nothing and does not throw — tomorrow\'s run writes it', async () => {
    const db = dbWith([{ id: 'b', spec: ELEVATED }]);
    db.re_payment_stress_snapshots.push(withVersion(snapRow('b', TODAY, 'stable', 0), 1));
    const warns = []; const realWarn = console.warn; console.warn = (m) => warns.push(String(m));
    let res;
    try { res = await withFakeStore(db, () => stress.computeAndStoreForOrg(ORG, { now: NOW }), UNIQUES); } finally { console.warn = realWarn; }
    assert.strictEqual(res.inserted, 0);
    assert.strictEqual(res.blocked_by_older_snapshot, 1);
    assert.ok(warns.some((w) => /migrations\/110/.test(w)), warns.join('|'));
    assert.strictEqual(db.re_payment_stress_snapshots.length, 1);
  });

  await testAsync('a buyer who really moves up across the SAME rules still gets the review task (the version gate does not switch it off)', async () => {
    const db = dbWith([{ id: 'b', spec: ELEVATED, name: 'Task Buyer' }]);
    db.re_payment_stress_snapshots.push(snapRow('b', dayAgo(1), 'stable', 0));   // snapRow is version 2
    const res = await run(db, () => stress.computeAndStoreForOrg(ORG, { now: NOW }));
    assert.strictEqual(res.tasks_filed, 1);
  });

  await testAsync('categoryBefore ignores older-rules snapshots: a hardship recommendation never rests on a rating that could call an unpaid buyer Stable', async () => {
    const db = emptyDb();
    db.re_payment_stress_snapshots.push(withVersion(snapRow('h', dayAgo(2), 'stable', 0), 1));
    assert.strictEqual(await run(db, () => stress.categoryBefore(ORG, 'h', TODAY)), null);
    db.re_payment_stress_snapshots.push(withVersion(snapRow('h', dayAgo(3), 'watch', 1), 2));
    const got = await run(db, () => stress.categoryBefore(ORG, 'h', TODAY));
    assert.strictEqual(got.category, 'watch');
  });

  // ── Who sees it ───────────────────────────────────────────────────────────
  await testAsync('Documentation sees no category and so no overdue fact: neither days nor a count of missed installments reaches the list or the drawer', async () => {
    for (const path of ['/', '/aaaaaaaa-0000-4000-8000-000000000001']) {
      const res = await http(customersRouter, path, listDb(), { role: 'documentation' });
      assert.ok(res.status === 200 || res.status === 404, `${path} ${res.status}`);
      const text = JSON.stringify(res.body);
      assert.ok(!/payment_stress|days_overdue|missed_installments/.test(text), `documentation ${path}: ${text.slice(0, 200)}`);
    }
    for (const role of ['owner', 'sales_director', 'collections']) {
      const res = await http(customersRouter, '/', listDb(), { role });
      assert.ok(res.body.every((r) => !r.payment_stress || (typeof r.payment_stress.days_overdue === 'number' && typeof r.payment_stress.missed_installments === 'number')), role);
      assert.ok(!/₦|amount|naira/i.test(JSON.stringify(res.body.map((r) => r.payment_stress))), `${role}: counts and days, never an amount`);
    }
  });

  test('the fact carries no naira anywhere it travels: the service, the list row, the CSV cell', () => {
    const text = codeOnly(readSrc('services/paymentStressService.js'));
    const facts = text.slice(text.indexOf('async function overdueFactsFor'), text.indexOf('async function overdueDaysFor'));
    assert.ok(/days_overdue/.test(facts) && /missed_installments/.test(facts));
    const setBlock = (facts.match(/out\.set\(customerId, \{([^}]*)\}\)/) || [])[1] || '';
    assert.ok(/days_overdue/.test(setBlock) && /missed_installments/.test(setBlock) && !/amount|kobo|naira/i.test(setBlock), 'only counts and days are returned: ' + setBlock);
    assert.ok(/days_overdue: entry\.days_overdue \|\| 0, missed_installments: entry\.missed_installments \|\| 0/.test(readSrc('routes/customers.js')));
  });

  test('the buyers CSV and the custom report cell: "Category — N days overdue" or "Category — not overdue" for every rated category; blank only when not assessed', () => {
    const reportsSrc = readSrc('routes/reports.js');
    assert.ok(/return `\$\{entry\.label\} — \$\{days > 0/.test(reportsSrc));
    assert.ok(!/if \(entry\.category !== 'insufficient_data'\) return entry\.label;/.test(reportsSrc), 'the old Insufficient-Data-only branch is gone');
  });

  // ── Migration 110, the regeneration script, the daily job ────────────────
  test('migration 110 only replaces the unique index: the new one first, the old one after, no grant or revoke, and it checks the table is still closed', () => {
    const sql = readSrc('../migrations/110_payment_stress_model_version.sql').replace(/--[^\n]*/g, '');
    assert.ok(sql.indexOf('uniq_re_payment_stress_per_day_version') < sql.indexOf('drop index if exists uniq_re_payment_stress_per_day;'), 'create before drop — never a moment without uniqueness');
    assert.ok(/coalesce\(evidence ->> 'v', '1'\)/.test(sql));
    assert.ok(!/\bgrant\b|\brevoke\b|\bdelete\b|\bupdate\b\s+re_|truncate\s+table|alter table/i.test(sql.replace(/has_table_privilege[^;]*;/g, '').replace(/array\[[^\]]*\]/g, '')), 'no privilege or data change');
    assert.ok(/has_table_privilege\('service_role'/.test(sql));
    assert.ok(/insert into schema_migrations/.test(sql));
  });

  test('npm run regenerate:payment-stress refuses without the two-word confirmation (host and today\'s date) and never touches the network when refused', () => {
    const { spawnSync } = require('child_process');
    const script = path.join(__dirname, '..', '..', 'scripts', 'regenerate-payment-stress.js');
    const env = { ...process.env, SUPABASE_URL: 'https://example-staging.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'x', JWT_SECRET: 'x'.repeat(40), RE_REGEN_CONFIRM: '' };
    const none = spawnSync(process.execPath, [script], { env, encoding: 'utf8' });
    assert.strictEqual(none.status, 1);
    assert.ok(/RE_REGEN_CONFIRM=example-staging\.supabase\.co:\d{4}-\d{2}-\d{2}/.test(none.stderr), none.stderr);
    const stale = spawnSync(process.execPath, [script], { env: { ...env, RE_REGEN_CONFIRM: 'example-staging.supabase.co:2020-01-01' }, encoding: 'utf8' });
    assert.strictEqual(stale.status, 1, 'a confirmation from another day does not count');
    assert.ok(JSON.parse(nodeFs.readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf8')).scripts['regenerate:payment-stress']);
    const src = codeOnly(nodeFs.readFileSync(script, 'utf8'));
    assert.ok(!/\.(update|delete|upsert)\(/.test(src), 'it only runs the normal assessment: no edit, no delete');
  });

  section('Payment Stress — erasure');

  test('the erasure preview lists the buyer\'s payment-stress assessments among what goes now', () => {
    const footprint = { financial: { payments: 3, documents: 0, escrow_holdings: 0, legal_cases: 0, last_record_at: '2025-03-15T10:00:00Z' }, related: { reservations: 1 } };
    const p = policy.buildPreview({ footprint, scrub: { messages: 1, payment_stress_snapshots: 14 }, years: 6, today: new Date('2026-12-10T00:00:00Z') });
    const row = p.erase_now.find((r) => r.key === 'payment_stress_snapshots');
    assert.ok(row && row.count === 14 && /Payment-stress assessments/.test(row.label), JSON.stringify(p.erase_now));
    const none = policy.buildPreview({ footprint, scrub: { messages: 1, payment_stress_snapshots: 0 }, years: 6, today: new Date('2026-12-10T00:00:00Z') });
    assert.ok(!none.erase_now.some((r) => r.key === 'payment_stress_snapshots'), 'a zero count is not listed');
  });

  await testAsync('an erased buyer is never assessed again: the job skips anyone with erasure_partial_at or anonymised_at set', async () => {
    const db = dbWith([{ id: 'p', spec: ELEVATED, over: { customer: { erasure_partial_at: '2026-11-01T00:00:00Z' } } }, { id: 'q', spec: ELEVATED, over: { customer: { anonymised_at: '2026-11-01T00:00:00Z' } } }, { id: 'ok', spec: ELEVATED }]);
    await run(db, () => stress.computeAndStoreForOrg(ORG, { now: NOW }));
    assert.deepStrictEqual(db.re_payment_stress_snapshots.map((r) => r.customer_id), ['ok']);
  });
}

// ── PDF pool (pdfAdapter.PdfRenderPool) ──────────────────────────────────────
// No Chromium: a fake browser stands in, so every behaviour below is about the
// pool's own bookkeeping. Real Chromium is covered by the live burst, not here.
function makePdfFake(opts = {}) {
  const state = { browsers: [], openPages: new Set(), peakOpen: 0, crashBudget: opts.crashBudget || 0, closedPages: 0 };
  const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
  async function launch() {
    if (opts.launchFails) throw new Error('chromium could not start');
    const handlers = {};
    const b = {
      id: state.browsers.length + 1, closed: false, connected: true, pageCount: 0,
      on(ev, fn) { handlers[ev] = fn; },
      process() { return { kill() {} }; },
      async newPage() {
        if (b.closed || !b.connected) throw new Error('Protocol error (Target.createTarget): Target closed');
        let hangReject;
        const page = {
          browser: b, closed: false, jsEnabled: true, intercepting: false, requestHandlers: [], lockedBeforeContent: null,
          async setJavaScriptEnabled(on) { page.jsEnabled = on; },
          async setRequestInterception(on) { page.intercepting = on; },
          on(ev, fn) { if (ev === 'request') page.requestHandlers.push(fn); },
          async setContent() {},
          async pdf() {
            const html = page.html;
            if (html.startsWith('FAIL')) throw new Error('bad template');
            if (html.startsWith('HANG')) { await new Promise((_, rej) => { hangReject = rej; }); }
            if (html.startsWith('CRASH') && state.crashBudget > 0) {
              state.crashBudget -= 1;
              b.crash();
              throw new Error('Protocol error (Page.printToPDF): Target closed');
            }
            await Promise.race([sleepMs(opts.pdfMs || 5), b.killed]);
            return Buffer.from(`pdf:b${b.id}:${html}`);
          },
          async close() {
            if (page.closed) return;
            page.closed = true;
            state.openPages.delete(page);
            state.closedPages += 1;
            if (hangReject) hangReject(new Error('Protocol error (Page.printToPDF): Target closed'));
          },
        };
        const origSet = page.setContent;
        page.setContent = async (html) => {
          page.html = html;
          page.lockedBeforeContent = page.jsEnabled === false && page.intercepting === true && page.requestHandlers.length === 1;
          state.contentSets = (state.contentSets || 0) + 1;
          const prefix = String(html).split('-')[0];
          const same = [...state.openPages].filter((p) => p.html && String(p.html).split('-')[0] === prefix).length;
          state.peakByPrefix = state.peakByPrefix || {};
          state.peakByPrefix[prefix] = Math.max(state.peakByPrefix[prefix] || 0, same);
          if (!page.lockedBeforeContent) state.unlockedContentSets = (state.unlockedContentSets || 0) + 1;
          return origSet();
        };
        state.openPages.add(page);
        state.allPages = state.allPages || [];
        state.allPages.push(page);
        state.peakOpen = Math.max(state.peakOpen, state.openPages.size);
        return page;
      },
      async close() {
        b.closed = true; b.connected = false;
        for (const p of [...state.openPages]) if (p.browser === b) await p.close();
      },
      crash() { b.connected = false; if (handlers.disconnected) handlers.disconnected(); b._kill(new Error('Target closed')); },
    };
    b.killed = new Promise((_, rej) => { b._kill = rej; });
    b.killed.catch(() => {});
    state.browsers.push(b);
    return b;
  }
  return { launch, state };
}

async function runCronHardeningTests() {
  section('Cron hardening — failed workspaces on the run record, one Paystack read per key, truncation, no overlap');
  const nodeFs = require('fs');
  const Module = require('module');
  const cronLib = require('node-cron');
  const recon = require('../services/reconciliationService');
  const clientErrors = require('../services/clientErrorService');
  const adminService = require('../services/adminService');
  const { supabaseAdmin: admin, supabaseRaw: raw } = require('../middleware/orgContext');
  const { encrypt } = require('../utils/credentials');
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const dailyPath = require.resolve('../jobs/daily');
  const quietLogs = async (fn) => {
    const saved = { log: console.log, warn: console.warn, error: console.error };
    console.log = console.warn = console.error = () => {};
    try { return await fn(); } finally { Object.assign(console, saved); }
  };

  // The same source with one expression swapped, so a test can be shown to FAIL
  // when the behaviour it guards is removed.
  function loadMutantOf(rel, replacements) {
    const file = require.resolve(rel);
    let text = nodeFs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
    for (const [from, to] of replacements) {
      assert.strictEqual(text.split(from).length - 1, 1, `mutation target must occur exactly once in ${rel}: ${from}`);
      text = text.replace(from, () => to);
    }
    const m = new Module(file, module);
    m.filename = file;
    m.paths = Module._nodeModulePaths(path.dirname(file));
    m._compile(text, file);
    return m.exports;
  }

  async function withStore(tables, fn, uniques = {}) {
    const savedAdmin = admin.from; const savedRaw = raw.from;
    const store = fakeSupabaseStore(tables, uniques);
    admin.from = store; raw.from = store;
    try { return await fn(); } finally { admin.from = savedAdmin; raw.from = savedRaw; }
  }

  const ORG_A = 'org-a'; const ORG_B = 'org-b'; const ORG_C = 'org-c';
  const U = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  const ref = (n, ts = 1700000000000) => `REINST-${U(n)}-${ts}`;
  const taskUniques = { re_tasks: [['organization_id', 'title']] };

  // ── Item 1: failed workspaces are on the run record ────────────────────────
  const daily = require('../jobs/daily');

  test('cronRunErrors: a clean morning records the counts (failed: 0); a bad one names the workspaces and the step', () => {
    assert.deepStrictEqual(daily.cronRunErrors(null), []);
    assert.deepStrictEqual(daily.cronRunErrors({}), []);
    const clean = daily.cronRunErrors({ workspaces: { total: 3, succeeded: 3, failed: [] } });
    assert.deepStrictEqual(clean, [{ type: 'workspaces', total: 3, succeeded: 3, failed: 0, failed_ids: [], failed_steps: {} }]);
    const bad = daily.cronRunErrors({ workspaces: { total: 3, succeeded: 1, failed: [{ id: 'o2', steps: ['brief'] }, { id: 'o3', steps: ['agent:sales', 'reconciliation'] }] } });
    assert.strictEqual(bad[0].failed, 2);
    assert.deepStrictEqual(bad[0].failed_ids, ['o2', 'o3']);
    assert.deepStrictEqual(bad[0].failed_steps, { o2: ['brief'], o3: ['agent:sales', 'reconciliation'] });
  });

  test('cronRunErrors: the id list is capped but the counts stay exact; an enumeration failure and a truncated list are recorded', () => {
    const many = Array.from({ length: daily.MAX_FAILED_IDS_RECORDED + 40 }, (_, i) => ({ id: `o${i}`, steps: ['brief'] }));
    const [entry] = daily.cronRunErrors({ workspaces: { total: many.length, succeeded: 0, failed: many } });
    assert.strictEqual(entry.failed, many.length, 'the count is exact');
    assert.strictEqual(entry.failed_ids.length, daily.MAX_FAILED_IDS_RECORDED);
    assert.strictEqual(entry.failed_ids_omitted, 40);
    const e = daily.cronRunErrors({ enumerationError: 'rpc down', workspaces: { total: 0, succeeded: 0, failed: [] } });
    assert.deepStrictEqual(e[0], { type: 'enumeration_failed', message: 'rpc down' });
    const t = daily.cronRunErrors({ paystack: { truncations: [{ period_start: 'a', period_end: 'b', read: 2000, reported_total: 2500 }], workspaces_truncated: 4 } });
    assert.deepStrictEqual(t, [{ type: 'paystack_truncated', period_start: 'a', period_end: 'b', read: 2000, reported_total: 2500, workspaces_affected: 4 }]);
  });

  // Runs the REAL runDailyJob over three workspaces, with the steps that talk to
  // other services stubbed and two of them made to fail: o2's brief, o3's
  // collections agent. `loadDaily` returns the daily.js module under test (the
  // real one, or a mutant of it).
  async function morning(loadDaily, { platformKey = 'sk_platform_test', rpcError = null, fetchStub = null } = {}) {
    const aiBrief = require('../services/aiBrief');
    const [collections, documents, sales, finance, market] = ['collectionsAgent', 'documentAgent', 'salesAgent', 'financeAgent', 'marketIntelAgent'].map((n) => require(`../services/${n}`));
    const aiAssistant = require('../services/aiAssistantService');
    const saved = {
      brief: aiBrief.generateDailyBrief, c: collections.run, d: documents.run, s: sales.run, f: finance.runIfDue, m: market.runIfDue,
      insight: aiAssistant.checkProactiveInsights, rpc: admin.rpc, rawRpc: raw.rpc, key: env.paystack.secretKey, fetch: global.fetch,
    };
    aiBrief.generateDailyBrief = async (orgId) => { if (orgId === 'o2') throw new Error('openai down'); };
    collections.run = async (orgId) => { if (orgId === 'o3') throw new Error('whatsapp down'); };
    documents.run = async () => {}; sales.run = async () => {}; finance.runIfDue = async () => {}; market.runIfDue = async () => {};
    aiAssistant.checkProactiveInsights = async () => null;
    const rpc = async (name) => (name === 'distinct_reservation_org_ids'
      ? (rpcError ? { data: null, error: { message: rpcError } } : { data: [{ organization_id: 'o1' }, { organization_id: 'o2' }, { organization_id: 'o3' }], error: null })
      : { data: [], error: null });
    admin.rpc = rpc; raw.rpc = rpc;
    env.paystack.secretKey = platformKey;
    if (fetchStub) global.fetch = fetchStub;
    // The morning job also expires old backups (batch D, C1-M6): an empty Storage,
    // so the fetch stub counts Paystack requests only.
    const savedStorage = Object.getOwnPropertyDescriptor(admin, 'storage');
    Object.defineProperty(admin, 'storage', { value: { from: () => ({ list: async () => ({ data: [], error: null }), remove: async () => ({ data: [], error: null }) }) }, configurable: true, writable: true });
    delete require.cache[dailyPath];
    const mod = loadDaily();
    const tables = { re_cron_runs: [], re_org_settings: [], re_payments: [], re_installment_schedule: [], re_reconciliation_runs: [], re_reconciliation_items: [], re_tasks: [], re_client_errors: [] };
    try {
      return await quietLogs(() => withStore(tables, async () => {
        await mod.recordedRun('daily_brief', mod.runDailyJob);
        return { row: tables.re_cron_runs[0], tables };
      }));
    } finally {
      aiBrief.generateDailyBrief = saved.brief; collections.run = saved.c; documents.run = saved.d; sales.run = saved.s;
      finance.runIfDue = saved.f; market.runIfDue = saved.m; aiAssistant.checkProactiveInsights = saved.insight;
      admin.rpc = saved.rpc; raw.rpc = saved.rawRpc; env.paystack.secretKey = saved.key; global.fetch = saved.fetch;
      if (savedStorage) Object.defineProperty(admin, 'storage', savedStorage); else delete admin.storage;
      delete require.cache[dailyPath];
    }
  }
  const emptyPaystack = async () => ({ ok: true, status: 200, text: async () => '', json: async () => ({ data: [], meta: { total: 0 } }) });

  await testAsync('a morning where two of three workspaces failed is on the run record: counts, ids, and the step that failed', async () => {
    const { row } = await morning(() => require('../jobs/daily'), { fetchStub: emptyPaystack });
    assert.strictEqual(row.orgs_processed, 3);
    assert.ok(row.finished_at, 'the run finished');
    const entry = row.errors.find((e) => e.type === 'workspaces');
    assert.ok(entry, JSON.stringify(row.errors));
    assert.deepStrictEqual([entry.total, entry.succeeded, entry.failed], [3, 1, 2]);
    assert.deepStrictEqual(entry.failed_ids.slice().sort(), ['o2', 'o3']);
    assert.deepStrictEqual(entry.failed_steps, { o2: ['brief'], o3: ['agent:collections'] });
  });

  await testAsync('MUTATION: a brief failure that is not recorded leaves the workspace reading as fine — the test above fails on it', async () => {
    const mutant = () => loadMutantOf('../jobs/daily', [["failedSteps.push('brief');", '']]);
    const { row } = await morning(mutant, { fetchStub: emptyPaystack });
    const entry = row.errors.find((e) => e.type === 'workspaces');
    assert.deepStrictEqual(entry.failed_ids, ['o3'], 'the mutant forgets o2 — the real job does not');
  });

  await testAsync('the list of workspaces failing to load is recorded, not read as a quiet day', async () => {
    const { row } = await morning(() => require('../jobs/daily'), { rpcError: 'statement timeout', fetchStub: emptyPaystack });
    assert.strictEqual(row.orgs_processed, 0);
    assert.deepStrictEqual(row.errors.find((e) => e.type === 'enumeration_failed'), { type: 'enumeration_failed', message: 'statement timeout' });
  });

  await testAsync('a job that throws still records the message, as before', async () => {
    const tables = { re_cron_runs: [] };
    await quietLogs(() => withStore(tables, async () => {
      await assert.rejects(daily.recordedRun('daily_brief', async () => { throw new Error('boom'); }), /boom/);
    }));
    assert.deepStrictEqual(tables.re_cron_runs[0].errors, ['boom']);
    assert.ok(tables.re_cron_runs[0].finished_at);
  });

  await testAsync('Health: each job\'s own latest run is returned, so an hourly run cannot hide a bad morning', async () => {
    const at = (h) => `2026-12-11T${String(h).padStart(2, '0')}:00:00Z`;
    const bad = [{ type: 'workspaces', total: 3, succeeded: 1, failed: 2, failed_ids: ['o2', 'o3'], failed_steps: {} }];
    const tables = {
      re_cron_runs: [
        { id: 'r1', job_name: 'daily_brief', started_at: at(6), finished_at: at(6), errors: [] },
        { id: 'r2', job_name: 'daily_brief', started_at: at(7), finished_at: at(8), errors: bad },
        ...[8, 9, 10, 11].map((h) => ({ id: `h${h}`, job_name: 'scheduled_messages', started_at: at(h), finished_at: at(h), errors: [] })),
      ],
      re_agent_actions: [], re_notifications: [], schema_migrations: [],
    };
    const out = await withStore(tables, () => adminService.health());
    const byName = Object.fromEntries(out.cron_jobs.map((j) => [j.job_name, j.run]));
    assert.strictEqual(byName.daily_brief.id, 'r2', 'the newest daily_brief, not the newest row overall');
    assert.deepStrictEqual(byName.daily_brief.errors, bad);
    assert.strictEqual(byName.scheduled_messages.id, 'h11');
    assert.strictEqual(byName.evening_sweep, null);
  });

  test('the admin Health page paints the failed workspaces and a cut-short Paystack list, escaped', () => {
    const src = nodeFs.readFileSync(path.join(__dirname, '..', '..', 'frontend', 'admin.js'), 'utf8');
    assert.ok(/cronJobsCard\(d\) \+/.test(src), 'the card is part of the Health page');
    const a = src.indexOf('function cronRunResult'); const b = src.indexOf('function cronJobsCard');
    assert.ok(a > 0 && b > a);
    const cronRunResult = new Function(`${src.slice(a, b)}; return cronRunResult;`)();
    const ok = cronRunResult({ finished_at: 'x', errors: [{ type: 'workspaces', total: 5, succeeded: 5, failed: 0, failed_ids: [] }] });
    assert.strictEqual(ok.tone, 'good');
    const bad = cronRunResult({ finished_at: 'x', errors: [{ type: 'workspaces', total: 5, succeeded: 3, failed: 2, failed_ids: ['o2', 'o3'], failed_steps: { o2: ['brief'], o3: ['agent:sales'] } }] });
    assert.strictEqual(bad.tone, 'bad');
    assert.strictEqual(bad.label, '2 of 5 workspaces failed');
    assert.deepStrictEqual(bad.lines, ['o2 — brief', 'o3 — agent:sales']);
    const cut = cronRunResult({ finished_at: 'x', errors: [{ type: 'paystack_truncated', read: 2000, reported_total: 2500, period_start: 'a', period_end: 'b' }] });
    assert.strictEqual(cut.tone, 'warn');
    assert.strictEqual(cronRunResult(null).tone, 'off');
    assert.strictEqual(cronRunResult({ finished_at: null, errors: [] }).label, 'Did not finish');
    assert.strictEqual(cronRunResult({ finished_at: 'x', errors: ['boom'] }).tone, 'bad', 'a job-level throw is a failure');
    assert.ok(/esc\(line\)/.test(src.slice(b, b + 1500)), 'free text is escaped on the way in');
  });

  // ── Item 3: one Paystack read per key, and a cut-short list proves nothing ──
  const pagedFetch = (total, calls, { withMeta = true } = {}) => async (url) => {
    const page = Number(new URL(url).searchParams.get('page'));
    calls.push(page);
    const from = (page - 1) * 100;
    const n = Math.max(0, Math.min(100, total - from));
    const data = Array.from({ length: n }, (_, i) => ({ reference: ref(1000 + from + i), amount: 100000, paid_at: '2026-12-05T10:00:00Z' }));
    return { ok: true, status: 200, text: async () => '', json: async () => ({ data, meta: withMeta ? { total } : {} }) };
  };
  const ownKeyTables = (extra = {}) => ({
    re_org_settings: [{ organization_id: ORG_A, paystack_secret_key_encrypted: encrypt('sk_own_test') }],
    re_installment_schedule: [],
    // One recorded Paystack payment whose reference is NOT among the generated transactions.
    re_payments: [{ id: 'pa1', organization_id: ORG_A, method: 'paystack', paystack_reference: ref(1), amount: 1000, paid_at: '2026-12-05T10:00:00Z', voided_at: null }],
    re_reconciliation_runs: [], re_reconciliation_items: [], re_tasks: [], re_client_errors: [],
    ...extra,
  });
  const NOW = new Date('2026-12-09T06:00:00Z');

  async function scenario(mod, total, { withMeta = true } = {}) {
    const savedFetch = global.fetch;
    const calls = [];
    global.fetch = pagedFetch(total, calls, { withMeta });
    clientErrors.resetServerErrorState();
    const tables = ownKeyTables();
    try {
      const out = await quietLogs(() => withStore(tables, () => mod.runScheduledForOrg(ORG_A, { now: NOW }), taskUniques));
      return { out, tables, calls };
    } finally { global.fetch = savedFetch; }
  }
  const notFoundTasks = (tables) => tables.re_tasks.filter((t) => /not found at Paystack/.test(t.title));

  await testAsync('a COMPLETE list that lacks a recorded payment files the "not found at Paystack" task (the control for the truncation test)', async () => {
    const { out, tables } = await scenario(recon, 50);
    assert.strictEqual(out.truncated, false);
    assert.strictEqual(notFoundTasks(tables).length, 1);
    assert.strictEqual(tables.re_client_errors.length, 0, 'no warning when nothing was cut');
  });

  await testAsync('a TRUNCATED list never produces a "not found at Paystack" task: the payment is marked unverified, listed, and warned about', async () => {
    const { out, tables, calls } = await scenario(recon, 2500);
    assert.strictEqual(out.truncated, true);
    assert.strictEqual(calls.length, recon.MAX_PAYSTACK_PAGES, 'it read the pages up to the cap and no more');
    assert.strictEqual(notFoundTasks(tables).length, 0, 'absence from a partial list is not evidence');
    // Facts that ARE in the list still become tasks (capped per run).
    assert.strictEqual(tables.re_tasks.filter((t) => /is not recorded in Archta/.test(t.title)).length, recon.MAX_TASKS_PER_RUN);
    // The unverified payment is still on the stored run, with the reason, and the flag is not a column.
    const item = tables.re_reconciliation_items.find((i) => i.payment_id === 'pa1');
    assert.strictEqual(item.status, 'unmatched');
    assert.strictEqual(item.notes, recon.UNVERIFIED_NOTE);
    assert.ok(tables.re_reconciliation_items.every((i) => !('unverified' in i)));
    // The visible warning: the server-errors feed.
    assert.strictEqual(tables.re_client_errors.length, 1);
    const w = tables.re_client_errors[0];
    assert.strictEqual(w.app, 'server');
    assert.strictEqual(w.screen, 'JOB reconciliation');
    assert.ok(/^warning: .*read only 2000 of 2500/.test(w.message), w.message);
    assert.ok(!/sk_/.test(JSON.stringify(w)), 'no key material in the feed');
  });

  await testAsync('MUTATION: a matcher that ignores the truncation files the false "not found" task — the test above fails on it', async () => {
    const mutant = loadMutantOf('../services/reconciliationService', [['matchByReference(archtaPayments || [], providerScoped, { truncated })', 'matchByReference(archtaPayments || [], providerScoped, { truncated: false })']]);
    const { tables } = await scenario(mutant, 2500);
    assert.ok(notFoundTasks(tables).length > 0, 'the mutant files it — the real code does not');
  });

  await testAsync('MUTATION: with the truncation warning removed, no row reaches the feed — the test above fails on it', async () => {
    const mutant = loadMutantOf('../services/reconciliationService', [['if (result.truncated) await warnTruncated({ ...result, periodStart, periodEnd });', '']]);
    const { out, tables } = await scenario(mutant, 2500);
    assert.strictEqual(out.truncated, true, 'the mutant still knows it was cut');
    assert.strictEqual(tables.re_client_errors.length, 0, 'but says nothing — the real code files one warning');
  });

  test('taskForItem refuses an unverified item, whether it still carries the flag or came back from the database without it', () => {
    const base = { status: 'unmatched', payment_id: 'p', provider_reference: ref(1), archta_amount: 1000, provider_amount: null };
    assert.strictEqual(recon.taskForItem({ ...base, unverified: true, notes: 'x' }), null);
    assert.strictEqual(recon.taskForItem({ ...base, notes: recon.UNVERIFIED_NOTE }), null);
    assert.strictEqual(recon.taskForItem({ ...base, notes: 'No matching Paystack transaction found for this reference in the given period.' }).kind, 'missing_at_paystack');
  });

  test('matchByReference: only a payment ABSENT from a truncated list is unverified; matches, mismatches and unrecorded transactions stay facts', () => {
    const archta = [{ id: 'a', amount: 10, paystack_reference: 'REINST-a' }, { id: 'b', amount: 10, paystack_reference: 'REINST-b' }, { id: 'c', amount: 10, paystack_reference: 'REINST-c' }];
    const provider = [{ reference: 'REINST-a', amount: 10 }, { reference: 'REINST-b', amount: 99 }, { reference: 'REINST-z', amount: 5 }];
    const byId = (items) => Object.fromEntries(items.map((i) => [i.payment_id || i.provider_reference, i]));
    const cut = byId(recon.matchByReference(archta, provider, { truncated: true }));
    assert.strictEqual(cut.a.status, 'matched');
    assert.strictEqual(cut.b.status, 'mismatched');
    assert.strictEqual(cut.c.unverified, true);
    assert.strictEqual(cut['REINST-z'].status, 'unmatched');
    assert.ok(!cut['REINST-z'].unverified, 'a transaction Paystack HAS is a fact whatever the cut');
    const whole = byId(recon.matchByReference(archta, provider));
    assert.ok(!whole.c.unverified && /No matching Paystack/.test(whole.c.notes));
  });

  await testAsync('the page cap boundary: exactly the cap is complete, one more is truncated; a list with no total is followed while pages are full', async () => {
    const run = async (total, opts) => {
      const calls = [];
      const savedFetch = global.fetch; global.fetch = pagedFetch(total, calls, opts);
      clientErrors.resetServerErrorState();
      try {
        return await quietLogs(() => withStore(ownKeyTables(), () => recon.runPaystackReconciliation(ORG_A, { periodStart: '2026-12-02', periodEnd: '2026-12-08' })));
      } finally { global.fetch = savedFetch; }
    };
    const exact = await run(recon.MAX_PAYSTACK_PAGES * 100);
    assert.strictEqual(exact.truncated, false);
    assert.strictEqual(exact.paystack_read, 2000);
    const over = await run(recon.MAX_PAYSTACK_PAGES * 100 + 1);
    assert.strictEqual(over.truncated, true);
    assert.strictEqual(over.paystack_reported_total, 2001);
    // No meta.total: used to stop after page 1 and call a 250-transaction list complete.
    const noTotal = await run(250, { withMeta: false });
    assert.strictEqual(noTotal.paystack_read, 250);
    assert.strictEqual(noTotal.truncated, false);
    const noTotalCut = await run(5000, { withMeta: false });
    assert.strictEqual(noTotalCut.truncated, true);
    assert.strictEqual(noTotalCut.paystack_reported_total, null);
  });

  // Three workspaces on the PLATFORM key.
  const platformTables = () => ({
    re_org_settings: [],
    re_installment_schedule: [{ id: U(1), organization_id: ORG_A }, { id: U(2), organization_id: ORG_B }, { id: U(3), organization_id: ORG_C }],
    re_payments: [], re_reconciliation_runs: [], re_reconciliation_items: [], re_tasks: [], re_client_errors: [],
  });
  const smallList = [{ reference: ref(1), amount: 100000, paid_at: '2026-12-05T10:00:00Z' }, { reference: ref(2), amount: 200000, paid_at: '2026-12-05T10:00:00Z' }];

  async function sharedRun(mod, { total = 2, useCache = true } = {}) {
    const savedFetch = global.fetch; const savedKey = env.paystack.secretKey;
    env.paystack.secretKey = 'sk_platform_test';
    const calls = [];
    global.fetch = total === 2
      ? async (url) => { calls.push(url); return { ok: true, status: 200, text: async () => '', json: async () => ({ data: smallList, meta: { total: 2 } }) }; }
      : pagedFetch(total, calls);
    clientErrors.resetServerErrorState();
    const tables = platformTables();
    try {
      const cache = mod.createTransactionCache();
      const outs = await quietLogs(() => withStore(tables, () => Promise.all([ORG_A, ORG_B, ORG_C].map((o) =>
        mod.runScheduledForOrg(o, { now: NOW, transactionCache: useCache ? cache : null }))), taskUniques));
      return { outs, calls, cache, tables };
    } finally { global.fetch = savedFetch; env.paystack.secretKey = savedKey; }
  }

  await testAsync('three workspaces on the platform key read Paystack ONCE between them, each still scoped to its own payments', async () => {
    const { outs, calls, cache, tables } = await sharedRun(recon);
    assert.strictEqual(calls.length, 1, `one page fetched, not three: ${calls.length}`);
    assert.deepStrictEqual({ ...cache.stats }, { fetches: 1, hits: 2 });
    assert.ok(outs.every((o) => o.skipped === false));
    // Scoping is unchanged: A's run holds A's transaction only.
    const refsOf = (org) => tables.re_reconciliation_items.filter((i) => i.organization_id === org).map((i) => i.provider_reference);
    assert.deepStrictEqual(refsOf(ORG_A), [ref(1)]);
    assert.deepStrictEqual(refsOf(ORG_B), [ref(2)]);
    assert.deepStrictEqual(refsOf(ORG_C), []);
  });

  await testAsync('without the shared cache each workspace reads again (so the test above can tell)', async () => {
    const { calls } = await sharedRun(recon, { useCache: false });
    assert.strictEqual(calls.length, 3);
  });

  await testAsync('MUTATION: a cache that never hits reads three times — the sharing test fails on it', async () => {
    const mutant = loadMutantOf('../services/reconciliationService', [['if (hit) { stats.hits += 1; return hit.promise; }', 'if (false) { stats.hits += 1; return hit.promise; }']]);
    const { calls } = await sharedRun(mutant);
    assert.strictEqual(calls.length, 3);
  });

  await testAsync('a list cut short is read once and warned about ONCE however many workspaces share it, and recorded on the cache', async () => {
    const { calls, cache, tables, outs } = await sharedRun(recon, { total: 2500 });
    assert.strictEqual(calls.length, recon.MAX_PAYSTACK_PAGES, 'one read of 20 pages, not three');
    assert.strictEqual(cache.truncations.length, 1);
    assert.deepStrictEqual(cache.truncations[0], { period_start: '2026-12-02', period_end: '2026-12-08', read: 2000, reported_total: 2500 });
    assert.strictEqual(tables.re_client_errors.length, 1);
    assert.ok(outs.every((o) => o.truncated === true));
  });

  await testAsync('createTransactionCache keys by key AND period, and shares a failed read rather than retrying it per workspace', async () => {
    const savedFetch = global.fetch;
    let n = 0;
    global.fetch = async () => { n += 1; return { ok: false, status: 500, text: async () => 'down', json: async () => ({}) }; };
    try {
      const cache = recon.createTransactionCache();
      const results = await quietLogs(() => Promise.allSettled([1, 2, 3].map(() => cache.get('sk_a', '2026-12-01', '2026-12-07'))));
      assert.ok(results.every((r) => r.status === 'rejected' && /Paystack 500/.test(r.reason.message)));
      assert.strictEqual(n, 1, 'one request for three workspaces');
      await quietLogs(() => Promise.allSettled([cache.get('sk_b', '2026-12-01', '2026-12-07'), cache.get('sk_a', '2026-12-02', '2026-12-08')]));
      assert.strictEqual(n, 3, 'another key and another period are their own reads');
    } finally { global.fetch = savedFetch; }
  });

  await testAsync('the whole daily job: three workspaces on the platform key make one Paystack request', async () => {
    const calls = [];
    const counting = async (url) => { calls.push(url); return emptyPaystack(); };
    const { row } = await morning(() => require('../jobs/daily'), { fetchStub: counting });
    assert.strictEqual(calls.length, 1, `not one request per workspace: ${calls.length}`);
    assert.ok(!row.errors.some((e) => e.type === 'paystack_truncated'));
  });

  await testAsync('the whole daily job: a cut-short Paystack list is on the run record AND in the feed, and does not mark the workspaces as failed', async () => {
    // The feed drops a warning it has already filed in the last 10 minutes, and an earlier test
    // files the same words when "today" is 9 Dec 2026 (the same seven-day window).
    clientErrors.resetServerErrorState();
    const calls = [];
    const { row, tables } = await morning(() => require('../jobs/daily'), { fetchStub: pagedFetch(2500, calls) });
    assert.strictEqual(calls.length, recon.MAX_PAYSTACK_PAGES);
    const cut = row.errors.find((e) => e.type === 'paystack_truncated');
    assert.ok(cut, JSON.stringify(row.errors));
    assert.deepStrictEqual([cut.read, cut.reported_total, cut.workspaces_affected], [2000, 2500, 3]);
    assert.strictEqual(tables.re_client_errors.filter((r) => r.screen === 'JOB reconciliation').length, 1);
    assert.deepStrictEqual(row.errors.find((e) => e.type === 'workspaces').failed_ids.slice().sort(), ['o2', 'o3'], 'only the two real failures');
  });

  await testAsync('reportJobWarning: same table and dedupe as a request error, scrubbed, never throws', async () => {
    clientErrors.resetServerErrorState();
    const tables = { re_client_errors: [] };
    await withStore(tables, async () => {
      assert.deepStrictEqual(await clientErrors.reportJobWarning('reconciliation', 'cut for buyer@example.com 12345678901'), { recorded: true });
      assert.deepStrictEqual(await clientErrors.reportJobWarning('reconciliation', 'cut for buyer@example.com 12345678901'), { recorded: false, reason: 'duplicate' });
    });
    assert.strictEqual(tables.re_client_errors.length, 1);
    assert.ok(!/buyer@example|12345678901/.test(tables.re_client_errors[0].message));
    const savedFrom = raw.from;
    raw.from = () => { throw new Error('db down'); };
    try {
      clientErrors.resetServerErrorState();
      const out = await quietLogs(() => clientErrors.reportJobWarning('x', 'y'));
      assert.deepStrictEqual(out, { recorded: false, reason: 'failed' });
    } finally { raw.from = savedFrom; }
  });

  // ── Item 5: the hourly jobs do not overlap ─────────────────────────────────
  test('the two hourly jobs are scheduled with noOverlap; the daily and evening jobs are as they were', () => {
    const plan = Object.fromEntries(daily.buildSchedule().map((j) => [j.key, j]));
    assert.strictEqual(plan.scheduledMessages.options.noOverlap, true);
    assert.strictEqual(plan.scheduledCampaigns.options.noOverlap, true);
    assert.strictEqual(plan.daily.options.noOverlap, undefined);
    assert.strictEqual(plan.evening.options.noOverlap, undefined);
    for (const job of Object.values(plan)) {
      assert.strictEqual(job.options.timezone, 'Africa/Lagos', job.key);
      assert.strictEqual(typeof job.handler, 'function');
    }
    assert.strictEqual(plan.scheduledMessages.expression, env.cron.scheduledMessagesSchedule);
  });

  // node-cron decides "still running" from the promise its callback returns, so
  // this runs the handler under the real scheduler: a slow job, a tick every
  // second, and a count of how many times it STARTED.
  async function startsUnderCron(makeHandlerFn, options) {
    let starts = 0;
    let release;
    const gate = new Promise((r) => { release = r; });
    const tables = { re_cron_runs: [] };
    const task = await withStore(tables, async () => {
      const handler = makeHandlerFn('overlap_probe', async () => { starts += 1; await gate; }, '[probe]');
      const t = cronLib.schedule('* * * * * *', handler, options);
      const began = Date.now();
      while (starts === 0 && Date.now() - began < 4000) await wait(50);
      await wait(2300); // two more ticks while the first run is still going
      return t;
    });
    const counted = starts;
    release();
    await wait(150);
    task.stop();
    return counted;
  }

  await testAsync('under real node-cron a tick that finds the last run still going is skipped with noOverlap, and runs without it', async () => {
    const withGuard = await quietLogs(() => startsUnderCron(daily.makeHandler, { timezone: 'Africa/Lagos', noOverlap: true }));
    assert.strictEqual(withGuard, 1, 'later ticks were skipped');
    const without = await quietLogs(() => startsUnderCron(daily.makeHandler, { timezone: 'Africa/Lagos' }));
    assert.ok(without >= 2, `without the option it overlaps (started ${without}x)`);
  });

  await testAsync('MUTATION: a handler that does not RETURN the run makes noOverlap do nothing — the test above fails on it', async () => {
    const mutant = loadMutantOf('../jobs/daily', [[
      "return () => recordedRun(jobName, fn).catch((err) => console.error(`${tag} failed:`, err.message));",
      "return () => { recordedRun(jobName, fn).catch((err) => console.error(`${tag} failed:`, err.message)); };",
    ]]);
    const counted = await quietLogs(() => startsUnderCron(mutant.makeHandler, { timezone: 'Africa/Lagos', noOverlap: true }));
    assert.ok(counted >= 2, `the option is set but the run is invisible to the scheduler (started ${counted}x)`);
  });

  // ── npm test reaches every suite ───────────────────────────────────────────
  test('npm test runs syntax, logic AND schema through the runner, not a && chain that stops at the first failure', () => {
    const pkg = JSON.parse(nodeFs.readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf8'));
    assert.strictEqual(pkg.scripts.test, 'node scripts/run-tests.js');
    assert.ok(!/&&/.test(pkg.scripts.test));
    const { SUITES } = require('../../scripts/run-tests');
    assert.deepStrictEqual(SUITES.map(([name]) => name), ['syntax', 'logic', 'controls', 'portal-links', 'logo', 'pdf-names', 'pay-link', 'funnel', 'velocity', 'brand', 'plans', 'cron', 'guards', 'amounts', 'finance', 'schema-guard', 'function-privileges', 'schema']);
    for (const [, file] of SUITES) assert.ok(nodeFs.existsSync(path.join(__dirname, '..', '..', file)), file);
    assert.strictEqual(pkg.scripts['test:schema'], 'node src/test/schema.test.js', 'each suite is still runnable alone');
    assert.strictEqual(pkg.scripts['test:cron'], 'node src/test/cron.test.js');
    assert.strictEqual(pkg.scripts['test:guards'], 'node src/test/guards.test.js');
    assert.strictEqual(pkg.scripts['test:amounts'], 'node src/test/amounts.test.js');
    assert.strictEqual(pkg.scripts['test:schema-guard'], 'node src/test/schemaGuard.test.js');
  });

  test('the runner runs the suites AFTER a failing one, reports which failed, and a clean run reports none', () => {
    const os = require('os');
    const { runSuites } = require('../../scripts/run-tests');
    const dir = nodeFs.mkdtempSync(path.join(os.tmpdir(), 'run-tests-'));
    try {
      const mark = path.join(dir, 'ran.txt');
      const write = (name, code) => { const f = path.join(dir, name); nodeFs.writeFileSync(f, code); return f; };
      const fails = write('fails.js', 'process.exit(1);');
      const crash = write('crash.js', 'throw new Error("boom");');
      const later = write('later.js', `require('fs').appendFileSync(${JSON.stringify(mark)}, 'later;');`);
      const results = runSuites([['one', fails], ['two', crash], ['three', later]], { stdio: 'ignore', log: () => {} });
      assert.deepStrictEqual(results.map((r) => [r.name, r.failed]), [['one', true], ['two', true], ['three', false]]);
      assert.strictEqual(nodeFs.readFileSync(mark, 'utf8'), 'later;', 'the suite after two failures still ran');
      const clean = runSuites([['three', later]], { stdio: 'ignore', log: () => {} });
      assert.ok(clean.every((r) => !r.failed));
      const missing = runSuites([['gone', path.join(dir, 'nope.js')]], { stdio: 'ignore', log: () => {} });
      assert.strictEqual(missing[0].failed, true, 'a suite that cannot run is a failure, not a pass');
    } finally { nodeFs.rmSync(dir, { recursive: true, force: true }); }
  });
}

async function runPdfPoolTests() {
  section('PDF pool — shared browser, concurrency cap, timeouts, crash retry, idle close, fallback');
  const nodeFs = require('fs');
  const Module = require('module');
  const { PdfRenderPool, createPdfPool, renderHtmlToPdf, _getDefaultPool, _resetDefaultPool } = require('../services/pdfAdapter');
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  // maxPerWorkspace is clamped to maxConcurrent: the tests below are about the global cap and
  // render without a workspace, so they get the whole pool. Fairness has its own tests.
  const quiet = { idleMs: 0, queueTimeoutMs: 2000, renderTimeoutMs: 2000, maxRendersPerBrowser: 100000, maxPerWorkspace: 100 };

  // The same source as the real module, with one expression swapped, so a test
  // can be proven to FAIL when the behaviour it guards is removed.
  function loadMutatedAdapter(from, to) {
    const file = require.resolve('../services/pdfAdapter');
    const src = require('./support/sourceText').readSourceLf(file);
    assert.ok(src.includes(from), `mutation target not found in pdfAdapter.js: ${from}`);
    const m = new Module(file, module);
    m.filename = file;
    m.paths = Module._nodeModulePaths(path.dirname(file));
    m._compile(src.replace(from, to), file);
    return m.exports;
  }

  async function capScenario(Pool, cap, n) {
    const fake = makePdfFake({ pdfMs: 15 });
    const pool = new Pool({ ...quiet, maxConcurrent: cap, launch: fake.launch });
    // Each render from its own workspace, so the overall cap is the only limit in play.
    const out = await Promise.all(Array.from({ length: n }, (_, i) => pool.render(`doc${i}`, { orgId: `org-${i}` })));
    await pool.close();
    return { peak: fake.state.peakOpen, out, launches: fake.state.browsers.length, open: fake.state.openPages.size };
  }

  await testAsync('the cap holds: 12 renders against a cap of 3 never have more than 3 pages open, on one browser', async () => {
    const r = await capScenario(PdfRenderPool, 3, 12);
    assert.strictEqual(r.peak, 3, `peak open pages ${r.peak}`);
    assert.strictEqual(r.launches, 1);
    assert.strictEqual(r.out.length, 12);
    assert.strictEqual(r.open, 0);
  });

  await testAsync('the cap is configurable and the default is 2 (Render\'s 512 MB plan, audit C2-M7)', async () => {
    assert.strictEqual((await capScenario(PdfRenderPool, 1, 5)).peak, 1);
    assert.strictEqual((await capScenario(PdfRenderPool, 5, 20)).peak, 5);
    assert.strictEqual(new PdfRenderPool().maxConcurrent, 2);
    assert.strictEqual(new PdfRenderPool().maxPerWorkspace, 1, 'one workspace gets one of the two slots by default');
    assert.strictEqual(new PdfRenderPool({ maxConcurrent: 2, maxPerWorkspace: 9 }).maxPerWorkspace, 2, 'never more than the pool itself');
  });

  await testAsync('MUTATION: with the cap check removed, the cap test fails (it can tell the difference)', async () => {
    const Mutant = loadMutatedAdapter('return this._active < this.maxConcurrent && ', 'return true && ').PdfRenderPool;
    const r = await capScenario(Mutant, 3, 12);
    assert.ok(r.peak > 3, `the mutated pool still held the cap (peak ${r.peak}), so the cap test proves nothing`);
  });

  await testAsync('MUTATION: with page.close() removed, the leak check fails', async () => {
    const Mutant = loadMutatedAdapter('await page.close().catch(() => {});', '/* removed */').PdfRenderPool;
    const fake = makePdfFake();
    const pool = new Mutant({ ...quiet, launch: fake.launch });
    await Promise.all(Array.from({ length: 6 }, (_, i) => pool.render(`doc${i}`)));
    assert.ok(fake.state.openPages.size > 0, 'the mutated pool closed its pages anyway');
  });

  await testAsync('a render that waits too long for a slot fails with PDF_QUEUE_TIMEOUT, and the stuck one cannot block the rest for ever', async () => {
    const fake = makePdfFake();
    const pool = new PdfRenderPool({ ...quiet, maxConcurrent: 1, queueTimeoutMs: 40, renderTimeoutMs: 250, launch: fake.launch });
    const stuck = pool.render('HANG-1').catch((e) => e);
    await wait(5);
    const waiter = await pool.render('doc-waiting').then(() => null, (e) => e);
    assert.ok(waiter && waiter.code === 'PDF_QUEUE_TIMEOUT', `waiter got ${waiter && waiter.code}`);
    assert.strictEqual(pool._queue.length, 0, 'the timed-out waiter is removed from the queue');
    const stuckErr = await stuck;
    assert.strictEqual(stuckErr.code, 'PDF_RENDER_TIMEOUT');
    // The slot came back: the next receipt renders, on a fresh browser.
    const buf = await pool.render('doc-after');
    assert.ok(buf.toString().startsWith('pdf:'));
    assert.strictEqual(pool._active, 0);
    assert.strictEqual(fake.state.openPages.size, 0);
    await pool.close();
  });

  await testAsync('a timed-out render rejects like any PDF failure (a plain Error), closes its page and retires the wedged browser', async () => {
    const fake = makePdfFake();
    const pool = new PdfRenderPool({ ...quiet, renderTimeoutMs: 30, launch: fake.launch });
    const err = await pool.render('HANG-2').then(() => null, (e) => e);
    assert.ok(err instanceof Error && err.code === 'PDF_RENDER_TIMEOUT', String(err));
    await wait(10);
    assert.strictEqual(fake.state.openPages.size, 0);
    assert.strictEqual(fake.state.browsers[0].closed, true, 'the wedged browser is closed');
    assert.strictEqual(pool.stats.renderTimeouts, 1);
    // …and it is not retried (a stuck document would only stick again).
    assert.strictEqual(fake.state.browsers.length, 1);
    await pool.render('doc-ok');
    assert.strictEqual(fake.state.browsers.length, 2);
    await pool.close();
  });

  await testAsync('a render that fails for its own reasons is rejected as before, not retried, and its page is closed', async () => {
    const fake = makePdfFake();
    const pool = new PdfRenderPool({ ...quiet, launch: fake.launch });
    const err = await pool.render('FAIL-1').then(() => null, (e) => e);
    assert.strictEqual(err.message, 'bad template');
    assert.strictEqual(pool.stats.retries, 0);
    assert.strictEqual(fake.state.openPages.size, 0);
    assert.strictEqual(fake.state.browsers.length, 1);
    await pool.close();
  });

  await testAsync('a browser that crashes mid-render: the render is retried ONCE on a fresh browser and succeeds', async () => {
    const fake = makePdfFake({ crashBudget: 1 });
    const pool = new PdfRenderPool({ ...quiet, launch: fake.launch });
    const buf = await pool.render('CRASH-1');
    assert.strictEqual(buf.toString(), 'pdf:b2:CRASH-1');
    assert.strictEqual(fake.state.browsers.length, 2);
    assert.strictEqual(pool.stats.crashes, 1);
    assert.strictEqual(pool.stats.retries, 1);
    await wait(10);
    assert.strictEqual(fake.state.openPages.size, 0);
    await pool.close();
  });

  await testAsync('a crash that takes down several renders at once costs ONE relaunch, and all of them are retried', async () => {
    const fake = makePdfFake({ crashBudget: 1, pdfMs: 30 });
    const pool = new PdfRenderPool({ ...quiet, launch: fake.launch });
    const out = await Promise.all(['CRASH-a', 'doc-b', 'doc-c'].map((h) => pool.render(h)));
    assert.deepStrictEqual(out.map((b) => b.toString()), ['pdf:b2:CRASH-a', 'pdf:b2:doc-b', 'pdf:b2:doc-c']);
    assert.strictEqual(fake.state.browsers.length, 2, 'one fresh browser, not one per failed render');
    await pool.close();
  });

  await testAsync('two crashes in a row fail the render (one retry, not a loop) and leave no page or slot behind', async () => {
    const fake = makePdfFake({ crashBudget: 2 });
    const pool = new PdfRenderPool({ ...quiet, launch: fake.launch });
    const err = await pool.render('CRASH-2').then(() => null, (e) => e);
    assert.ok(err && /Target closed/.test(err.message), String(err));
    assert.strictEqual(fake.state.browsers.length, 2);
    assert.strictEqual(pool._active, 0);
    await wait(10);
    assert.strictEqual(fake.state.openPages.size, 0);
    // Both dead browsers are closed — the one the retry ran on as well.
    assert.deepStrictEqual(fake.state.browsers.map((b) => b.closed), [true, true]);
    // The pool is still usable afterwards.
    assert.ok((await pool.render('doc-after')).toString().startsWith('pdf:b3'));
    await pool.close();
  });

  await testAsync('idle close: the browser closes after the idle period and the next render relaunches', async () => {
    const fake = makePdfFake();
    const pool = new PdfRenderPool({ ...quiet, idleMs: 30, launch: fake.launch });
    await pool.render('doc-1');
    assert.strictEqual(fake.state.browsers[0].closed, false, 'still warm right after a render');
    await wait(100);
    assert.strictEqual(fake.state.browsers[0].closed, true);
    assert.strictEqual(pool.stats.idleCloses, 1);
    await pool.render('doc-2');
    assert.strictEqual(fake.state.browsers.length, 2);
    assert.strictEqual(fake.state.browsers[1].closed, false);
    await pool.close();
  });

  await testAsync('idle close never fires under a render in progress, and a new render cancels a pending one', async () => {
    const fake = makePdfFake({ pdfMs: 80 });
    const pool = new PdfRenderPool({ ...quiet, idleMs: 30, launch: fake.launch });
    const buf = await pool.render('doc-long');
    assert.ok(buf.toString().startsWith('pdf:b1'), 'a render longer than the idle period still finished on its own browser');
    await wait(15);
    await pool.render('doc-again');
    assert.strictEqual(fake.state.browsers.length, 1, 'rendering again inside the idle window reuses the browser');
    await pool.close();
  });

  await testAsync('a browser that disconnects while idle is replaced on the next render', async () => {
    const fake = makePdfFake();
    const pool = new PdfRenderPool({ ...quiet, launch: fake.launch });
    await pool.render('doc-1');
    fake.state.browsers[0].crash();
    assert.ok((await pool.render('doc-2')).toString().startsWith('pdf:b2'));
    assert.strictEqual(pool.stats.crashes, 0, 'nothing was retried: the dead browser was never handed out');
    await pool.close();
  });

  await testAsync('the browser is replaced after maxRendersPerBrowser renders, and the old one is closed', async () => {
    const fake = makePdfFake();
    const pool = new PdfRenderPool({ ...quiet, maxRendersPerBrowser: 4, launch: fake.launch });
    for (let i = 0; i < 10; i++) await pool.render(`doc${i}`);
    await wait(10);
    assert.strictEqual(fake.state.browsers.length, 3);
    assert.deepStrictEqual(fake.state.browsers.map((b) => b.closed), [true, true, false]);
    await pool.close();
  });

  await testAsync('fallback: if the shared browser cannot start, the render runs on a one-off browser, which is closed after', async () => {
    const dead = makePdfFake({ launchFails: true });
    const backup = makePdfFake();
    const pool = new PdfRenderPool({ ...quiet, launch: dead.launch, fallbackLaunch: backup.launch });
    const buf = await pool.render('doc-1');
    assert.ok(buf.toString().startsWith('pdf:b1'));
    assert.strictEqual(pool.stats.fallbacks, 1);
    assert.strictEqual(backup.state.browsers[0].closed, true);
    assert.strictEqual(backup.state.openPages.size, 0);
  });

  await testAsync('fallback: with nowhere to fall back to, or the one-off launch failing too, the render rejects with the launch error', async () => {
    const dead = makePdfFake({ launchFails: true });
    const noFallback = new PdfRenderPool({ ...quiet, launch: dead.launch, fallback: false });
    const e1 = await noFallback.render('doc').then(() => null, (e) => e);
    assert.strictEqual(e1.message, 'chromium could not start');
    const bothDead = new PdfRenderPool({ ...quiet, launch: dead.launch, fallbackLaunch: dead.launch });
    const e2 = await bothDead.render('doc').then(() => null, (e) => e);
    assert.strictEqual(e2.message, 'chromium could not start');
    assert.strictEqual(bothDead._active, 0, 'the slot is released even when nothing could render');
  });

  await testAsync('fallback: a crash whose retry cannot relaunch falls back to a one-off browser', async () => {
    let n = 0;
    const real = makePdfFake({ crashBudget: 1 });
    const backup = makePdfFake();
    const launch = async () => { n += 1; if (n > 1) throw new Error('chromium could not start'); return real.launch(); };
    const pool = new PdfRenderPool({ ...quiet, launch, fallbackLaunch: backup.launch });
    const buf = await pool.render('CRASH-1');
    assert.ok(buf.toString().startsWith('pdf:b1'));
    assert.strictEqual(backup.state.browsers.length, 1);
    await pool.close();
  });

  await testAsync('no page, slot or timer leaks across 3000 renders that succeed, fail, hang and crash', async () => {
    const fake = makePdfFake({ pdfMs: 1, crashBudget: 12 });
    const pool = new PdfRenderPool({
      ...quiet, maxConcurrent: 3, queueTimeoutMs: 60_000, renderTimeoutMs: 25, maxRendersPerBrowser: 500, launch: fake.launch,
    });
    const kinds = { ok: 0, fail: 0, hang: 0, crash: 0 };
    const jobs = [];
    for (let i = 0; i < 3000; i++) {
      let html = `doc${i}`;
      if (i % 251 === 7) html = `CRASH-${i}`;
      else if (i % 61 === 3) html = `HANG-${i}`;
      else if (i % 7 === 5) html = `FAIL-${i}`;
      jobs.push(pool.render(html).then(() => { kinds.ok += 1; }, (e) => {
        if (e.code === 'PDF_RENDER_TIMEOUT') kinds.hang += 1; else if (e.message === 'bad template') kinds.fail += 1; else kinds.crash += 1;
      }));
    }
    await Promise.all(jobs);
    await wait(30);
    assert.ok(kinds.ok > 2000 && kinds.fail > 300 && kinds.hang > 30, JSON.stringify(kinds));
    assert.strictEqual(fake.state.openPages.size, 0, `${fake.state.openPages.size} page(s) left open`);
    assert.strictEqual(pool.stats.pagesOpen, 0);
    assert.strictEqual(pool._active, 0);
    assert.strictEqual(pool._queue.length, 0);
    const stillOpen = fake.state.browsers.filter((b) => !b.closed);
    assert.ok(stillOpen.length <= 1, `${stillOpen.length} browsers left running`);
    await pool.close();
    assert.ok(fake.state.browsers.every((b) => b.closed), 'every browser the pool ever launched is closed');
  });

  await testAsync('createPdfPool keeps its contract: no browser until the first render, one browser for many renders, close() safe to repeat', async () => {
    const scoped = createPdfPool();
    assert.ok(scoped instanceof PdfRenderPool);
    assert.strictEqual(scoped.idleMs, 0, 'a scoped pool has no idle timer; its owner closes it');
    assert.strictEqual(scoped._fallbackLaunch, null, 'and never falls back: launch failure is reported, as before');
    assert.strictEqual(scoped._launching, null);
    await scoped.close(); await scoped.close();

    const fake = makePdfFake();
    const pool = new PdfRenderPool({ ...quiet, launch: fake.launch });
    await Promise.all(Array.from({ length: 7 }, (_, i) => pool.render(`d${i}`)));
    assert.strictEqual(fake.state.browsers.length, 1);
    await pool.close(); await pool.close();
    assert.strictEqual(fake.state.browsers[0].closed, true);
    await pool.render('after-close');
    assert.strictEqual(fake.state.browsers.length, 2, 'a render after close() starts a fresh browser');
    await pool.close();
  });

  await testAsync('renderHtmlToPdf: no pool → the shared default pool; an explicit pool → that pool and not the default', async () => {
    _resetDefaultPool();
    const calls = [];
    const shared = _getDefaultPool();
    shared.render = async (html, opts) => { calls.push(['shared', html, opts && opts.orgId]); return Buffer.from('s'); };
    const mine = { render: async (html, opts) => { calls.push(['mine', html, opts && opts.orgId]); return Buffer.from('m'); } };
    assert.strictEqual((await renderHtmlToPdf('a')).toString(), 's');
    assert.strictEqual((await renderHtmlToPdf('b', { pool: mine, orgId: 'org-m' })).toString(), 'm');
    assert.strictEqual((await renderHtmlToPdf('c', { orgId: 'org-c', branding: {} })).toString(), 's');
    assert.deepStrictEqual(calls, [['shared', 'a', undefined], ['mine', 'b', 'org-m'], ['shared', 'c', 'org-c']], 'the workspace reaches the pool either way');
    _resetDefaultPool();
  });

  test('PDF_* settings: valid numbers are used; zero, negative, empty and junk fall back to the defaults', () => {
    const read = (vars) => JSON.parse(execFileSync(process.execPath, ['-e', 'process.stdout.write(JSON.stringify(require("./src/config/env").pdf))'], {
      cwd: path.join(__dirname, '..', '..'),
      env: { ...process.env, DOTENV_CONFIG_PATH: 'no-such-file', PDF_POOL: '', PDF_MAX_CONCURRENT: '', PDF_QUEUE_TIMEOUT_MS: '', PDF_RENDER_TIMEOUT_MS: '', PDF_IDLE_MS: '', PDF_MAX_RENDERS_PER_BROWSER: '', PDF_MAX_PER_WORKSPACE: '', PDF_CONTENT_TIMEOUT_MS: '', ...vars },
    }).toString());
    const d = read({});
    assert.deepStrictEqual(
      [d.pooled, d.maxConcurrent, d.queueTimeoutMs, d.renderTimeoutMs, d.idleMs, d.maxRendersPerBrowser, d.maxPerWorkspace, d.contentTimeoutMs],
      [true, 2, 60000, 45000, 60000, 200, 1, 15000]
    );
    const set = read({ PDF_MAX_CONCURRENT: '5', PDF_IDLE_MS: '1500', PDF_POOL: 'false' });
    assert.strictEqual(set.maxConcurrent, 5);
    assert.strictEqual(set.idleMs, 1500);
    assert.strictEqual(set.pooled, false);
    for (const bad of ['0', '-2', 'abc']) assert.strictEqual(read({ PDF_MAX_CONCURRENT: bad }).maxConcurrent, 2, `PDF_MAX_CONCURRENT=${bad}`);
    assert.strictEqual(read({ PDF_MAX_PER_WORKSPACE: '2' }).maxPerWorkspace, 2);
  });

  // ── The lockdown (audit C1-H1) and the per-workspace share (C1-M10) ─────────
  const { isRequestAllowed, requestPolicy } = require('../services/pdfAdapter');
  const { stripActiveContent } = require('../utils/htmlActive');
  const STORAGE = new URL(require('../config/env').supabase.url).origin;

  await testAsync('LOCKDOWN: every page has JavaScript off and request interception on BEFORE its HTML is set — shared browser, crash retry and one-off fallback alike', async () => {
    const fake = makePdfFake({ crashBudget: 1 });
    const pool = new PdfRenderPool({ ...quiet, launch: fake.launch });
    await pool.render('doc-1', { orgId: 'org-a' });
    await pool.render('CRASH-1', { orgId: 'org-a' });
    await pool.close();
    const dead = makePdfFake({ launchFails: true });
    const backup = makePdfFake();
    await new PdfRenderPool({ ...quiet, launch: dead.launch, fallbackLaunch: backup.launch }).render('doc-fallback', { orgId: 'org-a' });
    const pages = [...fake.state.allPages, ...backup.state.allPages];
    assert.strictEqual(pages.length, 4, 'doc, the crashed page, its retry, and the fallback page');
    for (const p of pages) assert.strictEqual(p.lockedBeforeContent, true, `${p.html}: HTML was set on a page that was not locked down`);
  });

  await testAsync('MUTATION: with JavaScript left on, the lockdown test fails (it can tell the difference)', async () => {
    const Mutant = loadMutatedAdapter('await page.setJavaScriptEnabled(false);', '/* removed */').PdfRenderPool;
    const fake = makePdfFake();
    await new Mutant({ ...quiet, launch: fake.launch }).render('doc', { orgId: 'org-a' });
    assert.strictEqual(fake.state.allPages[0].lockedBeforeContent, false);
  });

  await testAsync('LOCKDOWN: the page answers EVERY request — only images and fonts from our own Storage (and data: images) go through; a logo on any other host is refused (C2-L9)', async () => {
    const fake = makePdfFake();
    const pool = new PdfRenderPool({ ...quiet, launch: fake.launch });
    await pool.render('doc', { orgId: 'org-a', branding: { logo_url: 'https://cdn.example.com/logo.png' } });
    await pool.close();
    const handler = fake.state.allPages[0].requestHandlers[0];
    const CASES = [
      [`${STORAGE}/storage/v1/object/public/public-assets/org/logo.png`, 'image', 'continue'],
      [`${STORAGE}/storage/v1/object/public/public-assets/org/brand.woff2`, 'font', 'continue'],
      ['https://cdn.example.com/logo.png', 'image', 'abort'],
      ['https://cdn.example.com/brand.woff2', 'font', 'abort'],
      ['data:image/png;base64,iVBORw0KGgo=', 'image', 'continue'],
      ['https://cdn.example.com/app.js', 'script', 'abort'],
      ['https://cdn.example.com/page.html', 'document', 'abort'],
      ['https://cdn.example.com/site.css', 'stylesheet', 'abort'],
      ['https://cdn.example.com/api', 'fetch', 'abort'],
      ['http://127.0.0.1:9/x.png', 'image', 'abort'],
      ['http://169.254.169.254/latest/meta-data/', 'image', 'abort'],
      ['https://other.example.net/x.png', 'image', 'abort'],
      ['file:///etc/passwd', 'image', 'abort'],
      ['data:text/html,<script>alert(1)</script>', 'document', 'abort'],
      ['data:text/html;base64,PHNjcmlwdD4=', 'image', 'abort'],
    ];
    for (const [url, type, want] of CASES) {
      let got = null;
      handler({ url: () => url, resourceType: () => type, continue: async () => { got = 'continue'; }, abort: async () => { got = 'abort'; } });
      assert.strictEqual(got, want, `${type} ${url}`);
    }
    let answered = null;
    handler({ url: () => { throw new Error('bad url'); }, resourceType: () => 'image', continue: async () => { answered = 'continue'; }, abort: async () => { answered = 'abort'; } });
    assert.strictEqual(answered, 'abort', 'a request the check cannot read is refused, never left hanging');
  });

  test('LOCKDOWN: the policy is our own Storage origin and nothing else — branding cannot widen it (C2-L9)', () => {
    const p = requestPolicy();
    assert.deepStrictEqual([...p.origins], [STORAGE], 'Storage only');
    assert.deepStrictEqual([...requestPolicy({ branding: { brand_logo_url: 'https://a.example.com/x.png', logo_url: 'https://b.example.com/y.png' } }).origins], [STORAGE],
      'a logo address on another host never widens the policy');
    assert.strictEqual(require('../services/pdfAdapter').logoOrigin, undefined, 'the per-workspace logo origin is gone');
    const own = `${STORAGE}/storage/v1/object/public/public-assets/team/logo.png`;
    assert.strictEqual(isRequestAllowed(own, 'image', p), true);
    assert.strictEqual(isRequestAllowed(own, 'xhr', p), false);
    assert.strictEqual(isRequestAllowed('https://a.example.com/x.png', 'image', p), false);
    assert.strictEqual(isRequestAllowed(own, 'image', undefined), false, 'no policy: nothing loads');
  });

  async function fairnessScenario(Pool) {
    const fake = makePdfFake({ pdfMs: 25 });
    const pool = new Pool({ ...quiet, maxConcurrent: 2, maxPerWorkspace: 1, launch: fake.launch });
    const done = [];
    const a = Array.from({ length: 6 }, (_, i) => pool.render(`A-${i}`, { orgId: 'org-a' }).then(() => done.push(`A-${i}`)));
    await wait(5);
    const b = pool.render('B-0', { orgId: 'org-b' }).then(() => done.push('B-0'));
    await Promise.all([...a, b]);
    await pool.close();
    return { peakA: fake.state.peakByPrefix.A, bPosition: done.indexOf('B-0'), active: pool._active, byOrg: pool._activeByOrg.size };
  }

  await testAsync('FAIRNESS: one workspace with six renders holds one slot of two; another workspace arriving later renders straight away, not after all six', async () => {
    const r = await fairnessScenario(PdfRenderPool);
    assert.strictEqual(r.peakA, 1, `workspace A held ${r.peakA} slots at once`);
    assert.ok(r.bPosition <= 1, `workspace B finished in position ${r.bPosition} of 7`);
    assert.strictEqual(r.active, 0);
    assert.strictEqual(r.byOrg, 0, 'nothing is left counted against a workspace');
  });

  await testAsync('MUTATION: without the per-workspace check, the fairness test fails', async () => {
    const Mutant = loadMutatedAdapter(' && (this._activeByOrg.get(org) || 0) < this.maxPerWorkspace', '').PdfRenderPool;
    const r = await fairnessScenario(Mutant);
    assert.ok(r.peakA > 1 || r.bPosition > 1, 'the mutated pool was fair anyway, so the fairness test proves nothing');
  });

  await testAsync('FAIRNESS: a queued render of a workspace at its share keeps its place; a timed-out one leaves no count behind', async () => {
    const fake = makePdfFake();
    const pool = new PdfRenderPool({ ...quiet, maxConcurrent: 2, maxPerWorkspace: 1, queueTimeoutMs: 40, renderTimeoutMs: 300, launch: fake.launch });
    const stuck = pool.render('HANG-a', { orgId: 'org-a' }).catch((e) => e);
    await wait(5);
    const waiter = await pool.render('A-wait', { orgId: 'org-a' }).then(() => null, (e) => e);
    assert.strictEqual(waiter && waiter.code, 'PDF_QUEUE_TIMEOUT', 'its own workspace is at its share, so it waits and times out');
    assert.ok((await pool.render('B-ok', { orgId: 'org-b' })).toString().startsWith('pdf:'), 'another workspace still renders');
    assert.strictEqual((await stuck).code, 'PDF_RENDER_TIMEOUT');
    assert.strictEqual(pool._active, 0);
    assert.strictEqual(pool._activeByOrg.size, 0);
    assert.strictEqual(pool._queue.length, 0);
    await pool.close();
  });

  test('STRIP: scripts, frames, objects, <base>, <link>, <meta http-equiv>, handlers, srcdoc and script URLs are removed', () => {
    const HOSTILE = [
      '<script>alert(1)</script>', '<SCRIPT src=//x></SCRIPT >', '<scr<script>x</script>ipt>alert(1)</script>',
      '<img src=x onerror=alert(1)>', '<img title="a>" onerror="alert(1)">', '<svg/onload=alert(1)>', '<img src="x"onerror=alert(1)>',
      '<a href="jav&#x61;script:alert(1)">x</a>', '<a href=" java\tscript:alert(1)">x</a>', '<iframe src=//127.0.0.1></iframe>',
      '<iframe srcdoc="<b>">', '<meta http-equiv="refresh" content="0;url=http://127.0.0.1">', '<meta content="a>b" http-equiv=refresh>',
      '<link rel=stylesheet href=//x>', '<base href=//evil/>', '<object data=x></object>', '<embed src="a>b">',
      '<a href="data:text/html,<script>">x</a>', '<form><button formaction="javascript:alert(1)">x</button></form>',
    ];
    for (const h of HOSTILE) {
      const out = stripActiveContent(`<p>keep</p>${h}`);
      assert.ok(out.startsWith('<p>keep</p>'), h);
      assert.ok(!/<script|<iframe|<object|<embed|<base|<link|http-equiv|onerror|onload|srcdoc|formaction|javascript:|jav&#x61;|data:text/i.test(out), `${h} → ${out}`);
    }
  });

  test('STRIP: a letterhead is left exactly as written, and so is every shipped template', () => {
    const SAFE = [
      '<p style="color:red">Paid once = in full; Location: Lekki</p>', '<div>{{signature_block}}</div><table><tr><td>{{buyer_name}}</td></tr></table>',
      '<meta charset="utf-8"><style>.a{color:#000}</style>', '<img src="data:image/png;base64,AAAA" alt="Signature">', '<img src="https://cdn.example.com/a.png" alt="Logo">',
    ];
    for (const h of SAFE) assert.strictEqual(stripActiveContent(h), h);
    const dir = path.join(__dirname, '..', 'templates');
    const files = nodeFs.readdirSync(dir).filter((f) => f.endsWith('.html'));
    assert.ok(files.length >= 10, `templates found: ${files.length}`);
    for (const f of files) {
      const html = nodeFs.readFileSync(path.join(dir, f), 'utf8');
      assert.strictEqual(stripActiveContent(html), html, `${f} was changed by the strip`);
    }
    assert.strictEqual(stripActiveContent(null), null);
  });

  test('SOURCE GUARD: every PDF render names its workspace; bulk generate uses the shared pool; the receipt route is limited per workspace; saved templates are stripped', () => {
    const root = path.join(__dirname, '..', '..');
    const servicesDir = path.join(root, 'src', 'services');
    let calls = 0;
    for (const f of nodeFs.readdirSync(servicesDir).filter((n) => n.endsWith('.js') && n !== 'pdfAdapter.js')) {
      const src = nodeFs.readFileSync(path.join(servicesDir, f), 'utf8');
      let at = src.indexOf('renderHtmlToPdf(');
      while (at !== -1) {
        calls += 1;
        assert.ok(/\borgId\b/.test(src.slice(at, at + 400)), `${f}: a renderHtmlToPdf call does not pass orgId`);
        at = src.indexOf('renderHtmlToPdf(', at + 1);
      }
    }
    assert.ok(calls >= 10, `render calls found: ${calls}`);
    const docsRoute = nodeFs.readFileSync(path.join(root, 'src', 'routes', 'documents.js'), 'utf8');
    assert.ok(!/createPdfPool/.test(docsRoute), 'bulk generate must not start a second Chromium');
    assert.ok(/stripActiveContent\(String\(req\.body\?\.template_html/.test(docsRoute), 'document templates are stripped when saved');
    const settingsRoute = nodeFs.readFileSync(path.join(root, 'src', 'routes', 'settings.js'), 'utf8');
    assert.ok(/stripActiveContent\(String\(req\.body\.header_html\)\)/.test(settingsRoute) && /stripActiveContent\(String\(req\.body\.footer_html\)\)/.test(settingsRoute), 'receipt header/footer are stripped when saved');
    const paymentsRoute = nodeFs.readFileSync(path.join(root, 'src', 'routes', 'payments.js'), 'utf8');
    assert.ok(/router\.post\('\/:id\/receipt', receiptLimiter,/.test(paymentsRoute), 'POST /payments/:id/receipt is rate-limited');
    assert.ok(/keyGenerator: \(req\) => `receipt:\$\{req\.orgId/.test(paymentsRoute), 'per workspace');
  });
}

(async () => {
  // Each of these swaps supabaseAdmin.from for the duration of its own
  // suite and restores it afterward (see each function's own withFake*
  // helper) — run sequentially, never concurrently, or one suite's stub
  // would clobber another's mid-flight.
  await runPaystackWebhookOrgTests();
  await runPortalBalanceTests();
  await runAuthServiceTests();
  await runAuthMiddlewareTests();
  await runBrandingTests();
  await runHardshipValidationTests();
  await runExchangeRateTests();
  await runRestoreConflictTests();
  await runPaymentEdgeCaseTests();
  await runImportPagingTests();
  await runEscrowTests();
  await runBranchManagerTests();
  await runRevenueForecastTests();
  await runIntelligenceAdditionsTests();
  await runNdprTests();
  await runPortalGapsTests();
  await runPortalGapsBatchTwoTests();
  await runEscrowForecastTests();
  await runPaystackWebhookEndToEndTests();
  await runSmallFixesBatchTests();
  await runLagosMoneyFollowUpTests();
  await runPaymentStressTests();
  await runCorsFrontendTests();
  await runPdfPoolTests();
  await runCronHardeningTests();
  await runPhoneTests();
  await require('./whatsapp.logic').run({ assert, test, testAsync, section, withFakeStore, atClock });
  await require('./outright.logic').run({ assert, test, testAsync, section, withFakeStore, atClock });
  await require('./pilotBlockers.logic').run({ assert, test, testAsync, section, withFakeStore });
  await require('./branches.logic').run({ assert, testAsync, section, withFakeStore });
  await require('./prepilot.logic').run({ assert, test, testAsync, section });
  await require('./prepilotB.logic').run({ assert, test, testAsync, section, withFakeStore });
  await require('./prepilotC.logic').run({ assert, test, testAsync, section, withFakeStore, atClock });
  await require('./prepilotD.logic').run({ assert, test, testAsync, section });
  await require('./prepilotE.logic').run({ assert, test, testAsync, section, withFakeStore, atClock });
  await require('./prepilotF.logic').run({ assert, test, testAsync, section, withFakeStore, atClock });
  await require('./prepilotG.logic').run({ assert, test, testAsync, section, withFakeStore, atClock });
  await require('./prepilotH.logic').run({ assert, test, testAsync, section, withFakeStore, atClock });
  await require('./prepilotI.logic').run({ assert, test, testAsync, section, withFakeStore, atClock });
  await require('./refusedOrigin.logic').run({ assert, testAsync, test, section });
  await require('./tokenLeak.logic').run({ assert, testAsync, test, section });
  await require('./migrationGap.logic').run({ assert, test, testAsync, section, withFakeStore, atClock });

  // ── Report ─────────────────────────────────────────────────────────────
  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) {
    console.error('\nFailures:');
    for (const f of failures) console.error(`  ${f.name}\n    ${f.err.stack.split('\n').slice(0, 3).join('\n    ')}`);
    process.exit(1);
  }
})();
