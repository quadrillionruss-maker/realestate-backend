// tests/e2e/whatsapp-browser.js — the WhatsApp Settings panel, the buyer drawer's
// consent block and the bulk record, in a real browser at 1280px and 390px, against
// STAGING.
//
//   node tests/e2e/whatsapp-browser.js
//
// Cross-origin like production: the page is served from :4002, the API is :4001.
// Requests are OBSERVED, never intercepted. Nothing is sent: the server's providers
// are stubbed (support/stubProviders.js). No database connection is opened here.
// Every account is torn down and the teardown is verified.
'use strict';
const fs = require('fs');
const projectRefs = require('../../src/config/projectRefs'); // the ONE place the project refs are written (src/config/projectRefs.js)
const path = require('path');
const { Stack, makeChecks, REPO, FRONT, API, sleep } = require('./support/waHarness');
const { chromium } = require(path.join(REPO, 'node_modules', 'playwright'));

const OUT = path.join(REPO, 'test-results', 'e2e'); // git-ignored
const PRODUCTION = projectRefs.productionEscapePattern({ vercel: true });
const VIEWPORTS = [{ name: '1280', width: 1280, height: 900 }, { name: '390', width: 390, height: 844, mobile: true }];
const GOOD = 'EAAGoodTokenForE2E000000000002';
// The workspace's own Meta App Secret (#17): automatic sending cannot be switched on without one.
const APP_SECRET = 'e2e-browser-app-secret-' + require('crypto').randomBytes(8).toString('hex');

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const stack = new Stack();
  const { check, section, summary } = makeChecks();
  const observed = { console: [], failed: [], bad: [], external: new Set(), production: [], requests: 0 };
  let browser;
  let teardownError = null;

  // ── one signed-in page, with everything it does recorded ──────────────
  async function openAs(acct, vp) {
    const context = await browser.newContext({
      viewport: { width: vp.width, height: vp.height }, hasTouch: !!vp.mobile, isMobile: !!vp.mobile, serviceWorkers: 'block',
    });
    await context.addInitScript((token) => { window.localStorage.setItem('archta.token', token); }, acct.token);
    const page = await context.newPage();
    const label = `${acct.label}@${vp.name}`;
    const pending = new Map();
    page.__pending = pending;
    page.on('request', (rq) => {
      observed.requests++;
      const url = rq.url();
      pending.set(rq, Date.now());
      if (PRODUCTION.test(url)) observed.production.push(`${label} ${url}`);
      else if (!/^(data|blob):/.test(url) && !url.startsWith(FRONT) && !url.startsWith(API.replace(/\/api$/, ''))) observed.external.add(new URL(url).host);
    });
    page.on('requestfinished', (rq) => pending.delete(rq));
    page.on('requestfailed', (rq) => {
      pending.delete(rq);
      observed.failed.push(`${label} ${rq.method()} ${rq.url()} — ${rq.failure()?.errorText}`);
    });
    page.on('response', (rs) => {
      if (rs.status() >= 400) observed.bad.push(`${label} ${rs.status()} ${rs.request().method()} ${rs.url().replace(API, '/api')}`);
    });
    page.on('console', (msg) => { if (msg.type() === 'error') observed.console.push(`${label}: ${msg.text()}`); });
    page.on('pageerror', (e) => observed.console.push(`${label} pageerror: ${e.message}`));
    return { page, context, label };
  }

  // Waits for the page's own requests to finish; a request still open after 20s is "hung".
  async function settle(page, what) {
    const start = Date.now();
    await sleep(250);
    let quietSince = Date.now();
    while (Date.now() - start < 20000) {
      if (page.__pending.size) quietSince = Date.now();
      else if (Date.now() - quietSince > 400) return true;
      await sleep(100);
    }
    check(`no hung requests (${what})`, false, [...page.__pending.keys()].map((r) => r.url()));
    return false;
  }
  async function go(page, hash, what) {
    // A buyer drawer stays open across a hash change (older behaviour), so close it first.
    if (await page.locator('.drawer').count()) {
      await page.locator('.drawer [data-close]').first().click();
      await page.locator('.drawer').waitFor({ state: 'detached', timeout: 5000 });
    }
    await page.goto(`${FRONT}/${hash}`);
    await page.waitForFunction(() => document.getElementById('gate')?.hidden === true, null, { timeout: 20000 });
    await settle(page, what);
  }
  async function overflow(page, what) {
    const o = await page.evaluate(() => {
      const bad = [];
      const de = document.documentElement;
      if (de.scrollWidth > window.innerWidth + 1) bad.push(`page ${de.scrollWidth}>${window.innerWidth}`);
      for (const sel of ['.drawer', '.drawer-body', '.modal', '#wa-automation', '#d-wa-consent', '.bulk-action-bar']) {
        for (const el of document.querySelectorAll(sel)) {
          if (el.scrollWidth > el.clientWidth + 1 && el.clientWidth > 0) bad.push(`${sel} content ${el.scrollWidth}>${el.clientWidth}`);
          const r = el.getBoundingClientRect();
          if (r.width > 0 && (r.right > window.innerWidth + 1 || r.left < -1)) bad.push(`${sel} off screen ${Math.round(r.left)}..${Math.round(r.right)}`);
        }
      }
      return bad;
    });
    check(`no overflow: ${what}`, o.length === 0, o);
  }
  // (the pause lets a drawer or modal finish fading in, so the picture is readable)
  const shot = async (page, name) => { await sleep(500); await page.screenshot({ path: path.join(OUT, `wa-${name}.png`), fullPage: false }).catch(() => {}); };
  const text = async (loc) => (await loc.textContent({ timeout: 8000 }).catch(() => '')).replace(/\s+/g, ' ').trim();
  const count = (page, sel) => page.locator(sel).count();
  const panelState = async (page) => {
    const rows = await text(page.locator('#wa-automation .wa-status-rows'));
    return { connected: /Connection Connected/.test(rows.replace(/Connection\s*/, 'Connection ')) && !/Not connected/.test(rows), on: /Automatic sending\s*On\b/.test(rows), raw: rows };
  };
  const waitPanel = (page) => page.locator('#wa-automation .wa-status-rows').waitFor({ timeout: 15000 });
  const confirmClick = async (page, label) => {
    await page.locator('.modal').getByRole('button', { name: label, exact: true }).click();
  };

  try {
    section('0. Server, cross-origin page host, accounts and buyers');
    await stack.start();
    await stack.startFront();
    const A = await stack.workspace('ui', ['sales_director', 'sales_rep', 'collections', 'documentation', 'branch_manager']);
    const call = (acct, m, p, body) => stack.call(m, p, { token: acct.token, body });
    const mk = async (acct, name, phone) => {
      const r = await call(acct, 'POST', '/re/customers', { full_name: name, phone, email: `${stack.tag}-${name.replace(/\W+/g, '').toLowerCase()}@example.com` });
      if (r.status >= 300) throw new Error(`create ${name}: ${r.status} ${JSON.stringify(r.body)}`);
      return r.body.id;
    };
    const B = {};
    let n = 0;
    for (const vp of VIEWPORTS) {
      const nextPhone = () => `0803555${String(1000 + (n++))}`;
      B[vp.name] = {
        ada: await mk(A.owner, `Ada Browser ${vp.name}`, nextPhone()),
        bola: await mk(A.owner, `Bola Browser ${vp.name}`, nextPhone()),
        chi: await mk(A.owner, `Chi Optedout ${vp.name}`, nextPhone()),
        mine: await mk(A.sales_rep, `Dayo Mine ${vp.name}`, nextPhone()),
        bad: await mk(A.owner, `Efe BadNumber ${vp.name}`, '12345'),
      };
      await call(A.owner, 'PUT', `/re/whatsapp/consent/${B[vp.name].chi}`, { status: 'withdrawn' });
    }
    check('accounts for all six roles and buyers created', true);
    const chromePath = require(path.join(REPO, 'node_modules', 'puppeteer')).executablePath();
    browser = await chromium.launch({ headless: true, executablePath: chromePath });

    for (const vp of VIEWPORTS) {
      const b = B[vp.name];
      // start every viewport from "never connected"
      await call(A.owner, 'PUT', '/re/settings/whatsapp', { whatsapp_token: '', whatsapp_phone_number_id: null });

      // ── Owner: Settings panel ──────────────────────────────────────
      section(`Owner, Settings → WhatsApp at ${vp.name}px`);
      const o = await openAs(A.owner, vp);
      const page = o.page;
      await go(page, '#/settings', 'settings');
      await waitPanel(page);
      const panel = page.locator('#wa-automation');
      await panel.scrollIntoViewIfNeeded();
      let st = await panelState(page);
      check('not connected: badges "Not connected" and "Off"', /Not connected/.test(st.raw) && !st.on, st.raw);
      check('...Send test and Switch on are disabled', await page.locator('#btn-wa-test').isDisabled() && await page.locator('#btn-wa-auto-on').isDisabled());
      check('...the line "You can still copy messages and send them manually." is shown', /You can still copy messages and send them manually\./.test(await text(panel)));
      check('...no Disconnect button while not connected', await count(page, '#btn-wa-disconnect') === 0);
      await overflow(page, 'settings, not connected');
      await shot(page, `${vp.name}-settings-not-connected`);

      await page.fill('#s-wa-phone', '100000000000002');
      await page.fill('#s-wa-token', GOOD);
      await page.fill('#s-wa-app-secret', APP_SECRET);
      await page.locator('#form-whatsapp button[type=submit]').click();
      await page.waitForFunction(() => /Connection\s*Connected/.test(document.querySelector('#wa-automation .wa-status-rows')?.textContent || ''), null, { timeout: 15000 });
      await settle(page, 'save connection');
      check('...the App Secret is not echoed anywhere in the page', !(await page.content()).includes(APP_SECRET));
      st = await panelState(page);
      check('saved: Connected, automatic sending Off', /Connected/.test(st.raw) && !/Not connected/.test(st.raw) && !st.on, st.raw);
      check('...Switch on stays disabled until a test succeeds, with the reason shown', await page.locator('#btn-wa-auto-on').isDisabled() && /test message/i.test(await text(panel)), await text(panel));
      check('...the token is not echoed anywhere in the page', !(await page.content()).includes(GOOD));

      let m = stack.mark();
      await page.fill('#wa-test-to', 'abc');
      await page.click('#btn-wa-test');
      await settle(page, 'bad test');
      check('invalid test number: the reason is shown, nothing is sent', /phone/i.test(await text(page.locator('#wa-test-result'))) && stack.since(m, 'whatsapp').length === 0, await text(page.locator('#wa-test-result')));

      m = stack.mark();
      await page.fill('#wa-test-to', '08031110001');
      await page.click('#btn-wa-test');
      await page.waitForFunction(() => /A test message succeeded/.test(document.querySelector('#wa-test-result')?.textContent || ''), null, { timeout: 15000 });
      await settle(page, 'good test');
      check('test succeeds: one stubbed send, success time shown, Switch on enabled', stack.since(m, 'whatsapp').length === 1 && !(await page.locator('#btn-wa-auto-on').isDisabled()), stack.since(m, 'whatsapp'));

      await page.click('#btn-wa-auto-on');
      await page.locator('.modal').waitFor({ timeout: 5000 });
      check('switching on asks for confirmation and says who will be messaged', /only to buyers whose consent you have recorded/i.test(await text(page.locator('.modal'))));
      await overflow(page, 'switch-on dialog');
      await confirmClick(page, 'Switch on');
      await page.locator('#btn-wa-auto-off').waitFor({ timeout: 15000 });
      await settle(page, 'switch on');
      st = await panelState(page);
      check('automatic sending On', st.on, st.raw);
      await shot(page, `${vp.name}-settings-on`);
      await page.reload(); await waitPanel(page); await settle(page, 'reload');
      st = await panelState(page);
      check('still On after a reload', st.on, st.raw);

      await page.click('#btn-wa-auto-off');
      await page.locator('#btn-wa-auto-on').waitFor({ timeout: 15000 });
      await settle(page, 'switch off');
      check('Switch off → Off, with the reason', /Switched off:/.test(await text(panel)) && !(await panelState(page)).on, await text(panel));

      // credentials error while ON, through the test button
      await page.click('#btn-wa-auto-on');
      await confirmClick(page, 'Switch on');
      await page.locator('#btn-wa-auto-off').waitFor({ timeout: 15000 });
      await settle(page, 'switch on again');
      stack.setGraph('oauth');
      await page.fill('#wa-test-to', '08031110001');
      await page.click('#btn-wa-test');
      await page.waitForFunction(() => /Automatic sending\s*Off/.test(document.querySelector('#wa-automation .wa-status-rows')?.textContent || ''), null, { timeout: 15000 }).catch(() => {});
      await settle(page, 'credentials error');
      st = await panelState(page);
      check('credentials error on a test: the panel updates to Off at once (no stale "On")', !st.on, st.raw);
      check('...says why, and keeps the error on the result line', /Switched off:.*credentials/i.test(await text(panel)) && /OAuth|access token/i.test(await text(page.locator('#wa-test-result'))), await text(panel));
      stack.setGraph('ok');
      await page.reload(); await waitPanel(page); await settle(page, 'reload');
      check('...after reload with Meta fixed it is still Off and Switch on is disabled', !(await panelState(page)).on && await page.locator('#btn-wa-auto-on').isDisabled());

      // disconnect while ON
      await page.fill('#wa-test-to', '08031110001');
      await page.click('#btn-wa-test');
      await page.waitForFunction(() => !document.querySelector('#btn-wa-auto-on')?.disabled, null, { timeout: 15000 });
      await page.click('#btn-wa-auto-on');
      await confirmClick(page, 'Switch on');
      await page.locator('#btn-wa-auto-off').waitFor({ timeout: 15000 });
      await settle(page, 'on before disconnect');
      await page.click('#btn-wa-disconnect');
      await page.locator('.modal').waitFor({ timeout: 5000 });
      await confirmClick(page, 'Disconnect');
      await page.waitForFunction(() => /Not connected/.test(document.querySelector('#wa-automation .wa-status-rows')?.textContent || ''), null, { timeout: 15000 });
      await settle(page, 'disconnect');
      st = await panelState(page);
      check('disconnect while On: Not connected, Off, "disconnected" notice', !st.on && /Switched off: WhatsApp was disconnected/.test(await text(panel)), await text(panel));
      await shot(page, `${vp.name}-settings-disconnected`);
      await page.fill('#s-wa-token', GOOD);
      await page.locator('#form-whatsapp button[type=submit]').click();
      await page.waitForFunction(() => /Connection\s*Connected/.test(document.querySelector('#wa-automation .wa-status-rows')?.textContent || ''), null, { timeout: 15000 });
      await settle(page, 'reconnect');
      check('reconnect: still Off, and Switch on disabled until a new test', !(await panelState(page)).on && await page.locator('#btn-wa-auto-on').isDisabled());
      await overflow(page, 'settings, reconnected');

      // ── Owner: buyer drawer ────────────────────────────────────────
      section(`Owner, buyer drawer at ${vp.name}px`);
      const block = page.locator('#d-wa-consent');
      const badgeText = () => text(block.locator('.badge'));
      await go(page, `#/customers/${b.ada}`, 'drawer');
      await block.locator('.badge').waitFor({ timeout: 15000 });
      await block.scrollIntoViewIfNeeded();
      check('new buyer: "Not recorded", says they are not sent automatic messages', await badgeText() === 'Not recorded' && /does not send this buyer automatic/i.test(await text(block)), await text(block));
      check('...offers "Record consent" and "Record opt-out"', await count(page, '#d-wa-grant') === 1 && await count(page, '#d-wa-withdraw') === 1);
      await overflow(page, 'drawer');
      await shot(page, `${vp.name}-drawer-not-recorded`);

      await page.click('#d-wa-grant');
      const modal = page.locator('.modal');
      await modal.waitFor();
      check('record-consent modal: method, date and note; bulk attestation is not a choice', await count(page, '#wc-method') === 1 && await count(page, '#wc-date') === 1 && !/attestation/i.test(await text(page.locator('#wc-method'))), await text(page.locator('#wc-method')));
      await overflow(page, 'record-consent modal');
      await shot(page, `${vp.name}-consent-modal`);
      m = observed.bad.length;
      await modal.locator('button[type=submit]').click();
      await sleep(600);
      check('submitting with no method keeps the modal open (nothing posted)', await count(page, '.modal') === 1 && observed.bad.length === m);
      await page.selectOption('#wc-method', 'verbal');
      await page.fill('#wc-note', 'said yes at the site visit');
      await modal.locator('button[type=submit]').click();
      await modal.waitFor({ state: 'detached', timeout: 10000 });
      await page.waitForFunction(() => document.querySelector('#d-wa-consent .badge')?.textContent === 'Agreed', null, { timeout: 15000 });
      await settle(page, 'recorded');
      check('recorded: "Agreed", with who, when and the note', /Recorded by E2E ui-owner/i.test(await text(block)) && /site visit/.test(await text(block)), await text(block));
      check('...exactly one drawer open (no stacking)', await count(page, '.drawer') === 1, await count(page, '.drawer'));
      await page.reload(); await block.locator('.badge').waitFor({ timeout: 15000 }); await settle(page, 'reload drawer');
      check('...still "Agreed" after a reload', await badgeText() === 'Agreed');

      await page.click('#d-wa-withdraw');
      await page.locator('.modal').waitFor();
      await confirmClick(page, 'Record opt-out');
      await page.waitForFunction(() => document.querySelector('#d-wa-consent .badge')?.textContent === 'Opted out', null, { timeout: 15000 });
      await settle(page, 'opt out');
      check('opt-out recorded: "Opted out"; only the director-level "Record consent" remains', await count(page, '#d-wa-grant') === 1 && await count(page, '#d-wa-withdraw') === 0);
      check('...still one drawer', await count(page, '.drawer') === 1, await count(page, '.drawer'));
      const api1 = await call(A.owner, 'GET', `/re/customers/${b.ada}`);
      check('...the old whatsapp_opt_out flag is true too', api1.body.whatsapp_opt_out === true, api1.body.whatsapp_opt_out);
      await page.locator('.drawer [data-close]').first().click();
      await sleep(500);
      check('closing the drawer leaves none behind', await count(page, '.drawer') === 0);

      // invalid number warning in the profile
      await go(page, `#/customers/${b.bad}`, 'invalid number buyer');
      await page.locator('.drawer #d-wa-consent .badge').waitFor({ timeout: 15000 });
      check('a buyer with an invalid number shows a clear warning in the profile', /This phone number is not valid/i.test(await text(page.locator('.drawer-body'))), (await text(page.locator('.drawer-body'))).slice(0, 300));

      await page.locator('.drawer [data-close]').first().click(); // a drawer stays open across a hash change
      await page.locator('.drawer').waitFor({ state: 'detached', timeout: 5000 });

      // ── Owner: bulk ────────────────────────────────────────────────
      section(`Owner, bulk consent at ${vp.name}px`);
      await go(page, '#/customers', 'buyers list');
      await page.locator('[data-select]').first().waitFor({ timeout: 15000 });
      for (const id of [b.bola, b.chi, b.ada]) await page.locator(`[data-select="${id}"]`).click();
      await page.locator('#btn-bulk-consent').waitFor({ timeout: 5000 });
      await overflow(page, 'buyers list with the bulk bar');
      await page.click('#btn-bulk-consent');
      await page.locator('.modal').waitFor();
      check('bulk modal shows the attestation words and how many are selected', /I confirm these buyers agreed to receive WhatsApp messages from us/.test(await text(page.locator('.modal'))) && /3 selected buyers/.test(await text(page.locator('.modal'))), await text(page.locator('.modal')));
      await overflow(page, 'bulk modal');
      await shot(page, `${vp.name}-bulk-modal`);
      let bulkPosts = 0;
      const onReq = (rq) => { if (/\/whatsapp\/consent\/bulk/.test(rq.url()) && rq.method() === 'POST') bulkPosts++; };
      page.on('request', onReq);
      await page.locator('.modal button[type=submit]').click();
      await sleep(800);
      check('without ticking the box: refused in the modal, nothing posted', await count(page, '.modal') === 1 && bulkPosts === 0 && /tick/i.test(await text(page.locator('.modal'))), await text(page.locator('.modal')));
      await page.locator('#bc-attest').check();
      await page.locator('.modal button[type=submit]').click();
      await page.locator('.modal').waitFor({ state: 'detached', timeout: 10000 });
      await settle(page, 'bulk');
      page.off('request', onReq);
      const toast = await text(page.locator('.toast').last());
      check('ticked: recorded once; opted-out buyers left as they were (toast)', bulkPosts === 1 && /1 recorded, 2 left as they were/.test(toast), toast);
      const bolaState = (await call(A.owner, 'GET', `/re/whatsapp/consent/${b.bola}`)).body;
      check('...the not-recorded buyer is now granted by bulk_attestation', bolaState.whatsapp_consent_status === 'granted' && bolaState.whatsapp_consent_method === 'bulk_attestation', bolaState);
      await o.context.close();

      // ── Other roles ────────────────────────────────────────────────
      for (const role of ['sales_director', 'sales_rep', 'collections', 'documentation', 'branch_manager']) {
        section(`${role} at ${vp.name}px`);
        const s = await openAs(A[role], vp);
        const p = s.page;
        const buyer = role === 'sales_rep' ? b.mine : b.bola;

        await go(p, '#/settings', `${role} settings`);
        await sleep(800);
        const hasPanel = await count(p, '#wa-automation .wa-status-rows');
        if (role === 'sales_director') {
          await waitPanel(p);
          check('director: sees the panel with Send test and the switch', await count(p, '#btn-wa-test') === 1 && (await count(p, '#btn-wa-auto-on') + await count(p, '#btn-wa-auto-off')) === 1);
          check('director: no connection form and no Disconnect (owner only)', await count(p, '#form-whatsapp') === 0 && await count(p, '#btn-wa-disconnect') === 0);
          await overflow(p, 'director settings');
        } else {
          check(`${role}: no WhatsApp panel, switch or connection form`, hasPanel === 0 && await count(p, '#btn-wa-auto-on') === 0 && await count(p, '#btn-wa-auto-off') === 0 && await count(p, '#form-whatsapp') === 0);
        }

        await go(p, `#/customers/${buyer}`, `${role} drawer`);
        await p.locator('#d-wa-consent .badge').waitFor({ timeout: 15000 });
        const canRecord = role !== 'documentation';
        const grant = await count(p, '#d-wa-grant'); const withdraw = await count(p, '#d-wa-withdraw');
        check(`${role}: consent badge shown; ${canRecord ? 'record buttons present' : 'NO record buttons'}`,
          canRecord ? (grant + withdraw) >= 1 : grant + withdraw === 0, { grant, withdraw, block: await text(p.locator('#d-wa-consent')) });
        await overflow(p, `${role} drawer`);
        if (role === 'sales_rep' || role === 'collections') {
          const target = role === 'sales_rep' ? b.mine : b.chi;
          await call(A.owner, 'PUT', `/re/whatsapp/consent/${target}`, { status: 'withdrawn' });
          await go(p, `#/customers/${target}`, `${role} opted-out drawer`);
          await p.locator('#d-wa-consent .badge').waitFor({ timeout: 15000 });
          check(`${role}: on an opted-out buyer there is no "Record consent" (director level)`, await count(p, '#d-wa-grant') === 0 && await count(p, '#d-wa-withdraw') === 0, await text(p.locator('#d-wa-consent')));
        }
        if (role === 'sales_rep') {
          await go(p, '#/customers', 'rep list');
          check('sales_rep: sees only their own buyers', await count(p, `[data-select="${b.ada}"]`) === 0 && await count(p, `[data-select="${b.mine}"]`) === 1);
        }

        await go(p, '#/customers', `${role} list`);
        await sleep(500);
        if (await count(p, '[data-select]')) {
          await p.locator('[data-select]').first().click();
          await sleep(500);
          const bulkBtn = await count(p, '#btn-bulk-consent');
          check(`${role}: bulk "Record WhatsApp consent" ${role === 'sales_director' ? 'present' : 'absent'}`, role === 'sales_director' ? bulkBtn === 1 : bulkBtn === 0, bulkBtn);
        } else check(`${role}: buyers list has rows to select`, false);
        await shot(p, `${vp.name}-${role}-list`);
        await s.context.close();
      }
    }

    section('Observed across every page');
    // Two refusals are expected and are NOT this feature's, so they are listed and set aside:
    //   - GET /dashboard/at-risk: the sidebar badge asks for it whatever the role (older code);
    //   - GET /settings: this test types #/settings as a role that cannot open Settings, on purpose.
    // Anything else of 400 or above, and any other console error, fails.
    const NARROW = /^ui-(sales_rep|collections|documentation)@/;
    const expectedBad = (l) => NARROW.test(l) && /^\S+ 403 GET \/api\/re\/(dashboard\/at-risk|settings)(\?|$)/.test(l);
    const expectedConsole = (l) => NARROW.test(l)
      && (/Failed to load resource: .*403/.test(l) || /screen failed to render: Error: .* cannot do this[\s\S]*workspaceTab/.test(l));
    const badOther = observed.bad.filter((l) => !expectedBad(l));
    const consoleOther = observed.console.filter((l) => !expectedConsole(l));
    const setAside = [...new Set(observed.bad.filter(expectedBad).map((l) => l.replace(/^ui-(\w+)@\d+ /, '$1: ')))];
    console.log('  expected refusals set aside: ' + (setAside.join(' | ') || 'none'));
    check(`no console errors (${observed.requests} requests observed)`, consoleOther.length === 0, [...new Set(consoleOther)].slice(0, 10));
    check('no responses of 400 or above from anything the UI did', badOther.length === 0, [...new Set(badOther)].slice(0, 15));
    check('no failed requests', observed.failed.length === 0, observed.failed.slice(0, 10));
    check('nothing reached production or :4000', observed.production.length === 0, observed.production);
    console.log('  external hosts the page called: ' + ([...observed.external].join(', ') || 'none'));
  } catch (e) {
    check('UNEXPECTED ERROR: ' + (e && e.stack || e), false);
    console.log('  observed bad responses:', observed.bad.slice(-6), 'console:', observed.console.slice(-6));
    if (browser) {
      for (const c of browser.contexts()) for (const p of c.pages()) await shot(p, 'failure');
    }
  } finally {
    section('Teardown (verified; any error throws)');
    if (browser) await browser.close().catch(() => {});
    try {
      const t = await stack.teardown();
      check(`${t.deleted} accounts deleted; none left with tag ${stack.tag}`, t.problems.length === 0, t.problems);
    } catch (e) { teardownError = e; check('TEARDOWN CHECK THREW: ' + e.message, false); }
    if (stack.groups.length) console.log('  group rows that REST cannot delete: ' + stack.groups.map((g) => g.name).join(', '));
    await stack.stop();
    const failed = summary();
    process.exitCode = failed || teardownError ? 1 : 0;
  }
})();
