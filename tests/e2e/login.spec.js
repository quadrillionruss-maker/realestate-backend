// login.spec.js — the real sign-in FORM, in a real browser, against a live
// server. See playwright.config.js's header for what this needs to run.
// From ./fixtures, not @playwright/test: same API, plus the guard that keeps
// the browser on the staging server (see that file).
const { test, expect } = require('./fixtures');

function uniqueEmail(tag) {
  return `e2e-${tag}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@example.com`;
}

// authService.MIN_PASSWORD_LENGTH is 9 — anything shorter 400s at register.
const PASSWORD = 'Correct-Horse-Battery-Staple-1';

// migrations/134: a new sign-up's workspace waits for the platform operator. These specs run
// against a server someone else started, so the admin secret comes from E2E_ADMIN_SECRET (the
// staging server's one-off ADMIN_SECRET, set in this shell only, never in a file).
async function approve(request, baseURL, registered) {
  if (registered.signup_status !== 'pending') return;
  const secret = process.env.E2E_ADMIN_SECRET;
  if (!secret) throw new Error('This account is waiting for approval: set E2E_ADMIN_SECRET to the staging server\'s ADMIN_SECRET.');
  const res = await request.post(`${baseURL}/api/admin/signups/${registered.user.id}/approve`, {
    headers: { Authorization: `Bearer ${secret}` }, data: { actor: 'e2e' },
  });
  if (!res.ok()) throw new Error(`approve failed: ${res.status()}`);
}

async function registerAccount(request, baseURL, email, { approved = true } = {}) {
  const res = await request.post(`${baseURL}/api/auth/register`, {
    data: { email, password: PASSWORD, full_name: 'E2E Test', company_name: 'E2E Co', accepted_terms: true },
  });
  if (!res.ok()) {
    throw new Error(`register failed: ${res.status()} ${await res.text()}`);
  }
  const body = await res.json();
  if (approved) await approve(request, baseURL, body);
  return body;
}

test('a freshly registered account can sign in through the real form', async ({ page, request, baseURL }) => {
  const email = uniqueEmail('login');
  await registerAccount(request, baseURL, email);

  await page.goto('/');
  await expect(page.locator('#gate')).toBeVisible();
  await expect(page.locator('#app')).toBeHidden();

  await page.fill('#login-email', email);
  await page.fill('#login-password', PASSWORD);
  await page.click('#login-submit');

  await expect(page.locator('#app')).toBeVisible();
  await expect(page.locator('#gate')).toBeHidden();
});

test('a sign-up still waiting for approval signs in to the waiting screen, not the app', async ({ page, request, baseURL }) => {
  const email = uniqueEmail('waiting');
  const registered = await registerAccount(request, baseURL, email, { approved: false });
  test.skip(registered.signup_status !== 'pending', 'migrations/134 is not applied on this server');

  await page.goto('/');
  await page.fill('#login-email', email);
  await page.fill('#login-password', PASSWORD);
  await page.click('#login-submit');

  await expect(page.locator('#waiting')).toBeVisible();
  await expect(page.locator('#waiting-title')).toHaveText('Waiting for approval');
  await expect(page.locator('#app')).toBeHidden();
  await page.click('#btn-waiting-signout');
  await expect(page.locator('#gate')).toBeVisible();
});

test('the wrong password is rejected inline, not by leaving the sign-in page', async ({ page, request, baseURL }) => {
  const email = uniqueEmail('badpw');
  await registerAccount(request, baseURL, email);

  await page.goto('/');
  await page.fill('#login-email', email);
  await page.fill('#login-password', 'definitely-the-wrong-password');
  await page.click('#login-submit');

  await expect(page.locator('#login-error')).toBeVisible();
  await expect(page.locator('#login-error')).not.toBeEmpty();
  await expect(page.locator('#app')).toBeHidden();
});
