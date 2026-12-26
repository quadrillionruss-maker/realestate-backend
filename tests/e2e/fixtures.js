// fixtures.js — the Playwright `test` every spec in this folder should import
// instead of @playwright/test's own. Same API; one addition to `page`.
//
// frontend/config.js sends the browser's API calls to http://localhost:4000
// whenever the page is on localhost but NOT on port 4000. Specs run against
// the staging server on :4001 (playwright.config.js), so without this the
// page would load from staging while its API calls went to :4000 — the dev
// server whose .env points at the PRODUCTION database.
//
//   • __SAME_ORIGIN_API__ is config.js's own switch for "the API is the
//     server that served this page": calls go to /api on the page's origin.
//   • Anything that still tries :4000 or the production host is aborted, and
//     the test fails, naming the request.
const base = require('@playwright/test');
const projectRefs = require('../../src/config/projectRefs'); // the ONE place the project refs are written (src/config/projectRefs.js)

const PRODUCTION = projectRefs.productionEscapePattern();

const test = base.test.extend({
  page: async ({ page }, use) => {
    const escaped = [];
    await page.addInitScript(() => { window.__SAME_ORIGIN_API__ = true; });
    await page.route(PRODUCTION, (route) => {
      escaped.push(`${route.request().method()} ${route.request().url()}`);
      return route.abort();
    });
    await use(page);
    base.expect(escaped, 'requests that tried to leave the staging server').toEqual([]);
  },
});

module.exports = { test, expect: base.expect };
