// playwright.config.js — browser end-to-end smoke tests.
//
// Unlike src/test/ (offline: syntax/logic/schema, run by `npm test`, no
// network and no browser), these drive a real browser against a REAL running
// server — the one layer the offline suite structurally cannot reach, since
// server.js serves the API and frontend/ from the same process (see
// CLAUDE.md's "Entry point").
//
// Requires the server already running (`npm start`) against a real,
// migrated Supabase project — there is no in-process fake for Storage, email
// or a browser session the way schema.test.js fakes Postgres with PGlite.
// Registration needs no confirmation step (see CLAUDE.md's "Sign-up and
// sign-in"), so each spec seeds its own throwaway account via the API rather
// than depending on a pre-existing test user.
//
// Defaults to STAGING: http://localhost:4001, the port tests/e2e/payment-flow.js
// also uses. localhost:4000 is the everyday dev server, and the local .env
// behind it points at the PRODUCTION database — specs that register accounts
// must not run there. Start a staging server for these first:
//
//   PORT=4001 DOTENV_CONFIG_PATH=.env.staging node -r dotenv/config server.js
//
// E2E_BASE_URL overrides the default: from the environment first, then from
// .env.staging (only that one key is read from it here). tests/e2e/fixtures.js
// keeps the browser's own API calls on that server too, and fails any test
// that tries to reach :4000 or the production host.
// Not wired into CI (.github/workflows/test.yml) yet — that workflow only
// runs the fully-offline suite, because these need real Supabase credentials
// CI does not have configured.
const fs = require('fs');
const path = require('path');
const { defineConfig } = require('@playwright/test');

function stagingBaseUrl() {
  const file = path.join(__dirname, '.env.staging');
  if (!fs.existsSync(file)) return null;
  return require('dotenv').parse(fs.readFileSync(file)).E2E_BASE_URL || null;
}

module.exports = defineConfig({
  testDir: './tests/e2e',
  // These run against a real remote Supabase project: a sign-in alone
  // (scrypt verify + session reads) measured ~3.5s on staging, and each login
  // spec ~20s end to end with three running in parallel. The defaults (5s
  // per expect, 30s per test) failed on timing alone.
  timeout: 60_000,
  expect: { timeout: 15_000 },
  fullyParallel: true,
  retries: process.env.CI ? 1 : 0,
  reporter: 'list',
  use: {
    baseURL: process.env.E2E_BASE_URL || stagingBaseUrl() || 'http://localhost:4001',
    trace: 'retain-on-failure',
  },
});
