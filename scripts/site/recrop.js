// scripts/site/recrop.js — re-cuts screenshots from the raw PNGs saved by demo.js
// (test-results/site-raw/), so a crop can change without another staging run.
//
//   node scripts/site/recrop.js
//
// A crop only removes the bottom of the picture; nothing is drawn on or altered.
// Heights are in CSS pixels of the 1280px-wide capture (the PNGs are 1.25x).
const fs = require('fs');
const path = require('path');

const REPO = path.resolve(__dirname, '..', '..');
const RAW = path.join(REPO, 'test-results', 'site-raw');
const IMG = path.join(REPO, 'site', 'assets', 'img');
const { chromium } = require(path.join(REPO, 'node_modules', 'playwright'));

// output name → { src raw PNG (defaults to the name), vw capture width in CSS px, x/y/w/h the
// region kept, in CSS px (x, y default 0; w defaults to the full width) }.
// Why each is cropped is written next to it. Nothing is drawn on or altered.
const CROPS = {
  projects: { vw: 1280, h: 560 },     // two project cards, then empty page below them
  reports: { vw: 1280, h: 640 },      // stops above "Buyers needing attention", a payment-stress list the demo seed does not populate
  // Phone captures start below the top bar: its sign-out button is the app's "⎋" glyph, which
  // the phone's font draws as a circle with a slash — it reads as "no entry", not "sign out".
  'm-at-risk': { vw: 390, y: 60, h: 600 },
  'm-dashboard': { vw: 390, y: 60, h: 650 },
  // The Command Center without the sidebar: the four figures, the alert and the forecast card.
  'dashboard-main': { src: 'dashboard', vw: 1280, x: 236, y: 0, h: 630 },
  // The buyer drawer only (the blurred page behind it is not the subject): header, the two
  // totals and the installment list down to the first overdue row.
  // Phone width: the same drawer captured at 390px so its text is legible; it stacks each installment, so three fit.
  'm-schedule-panel': { src: 'm-schedule', vw: 390, y: 0, h: 725 },
  'schedule-panel': { src: 'schedule', vw: 1280, x: 700, y: 0, h: 836 },
};

(async () => {
  const manifestPath = path.join(IMG, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const chromePath = require(path.join(REPO, 'node_modules', 'puppeteer')).executablePath();
  const browser = await chromium.launch({ headless: true, executablePath: chromePath });
  const page = await (await browser.newContext()).newPage();

  for (const [name, spec] of Object.entries(CROPS)) {
    const { vw, h: cssHeight, x: cssX = 0, y: cssY = 0, w: cssW = null } = spec;
    const png = fs.readFileSync(path.join(RAW, (spec.src || name) + '.png'));
    for (const [suffix, width, quality] of [['1600', 1600, 0.8], ['800', 800, 0.78]]) {
      const out = await page.evaluate(async ({ data, cssHeight, width, quality, vw, cssX, cssY, cssW }) => {
        const img = new Image();
        await new Promise((res, rej) => { img.onload = res; img.onerror = rej; img.src = 'data:image/png;base64,' + data; });
        const scale = img.naturalWidth / vw; // 1.25 on desktop, 2 on the phone
        const sx = Math.round(cssX * scale), sy = Math.round(cssY * scale);
        const sw = Math.min(img.naturalWidth - sx, cssW ? Math.round(cssW * scale) : img.naturalWidth);
        const sh = Math.min(img.naturalHeight - sy, Math.round(cssHeight * scale));
        const w = Math.min(width, sw); const h = Math.round(sh * w / sw);
        const c = document.createElement('canvas'); c.width = w; c.height = h;
        const g = c.getContext('2d'); g.imageSmoothingQuality = 'high';
        g.drawImage(img, sx, sy, sw, sh, 0, 0, w, h);
        const blob = await new Promise((r) => c.toBlob(r, 'image/webp', quality));
        const buf = new Uint8Array(await blob.arrayBuffer()); let s = '';
        for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
        return { b64: btoa(s), w, h };
      }, { data: png.toString('base64'), cssHeight, width, quality, vw, cssX, cssY, cssW });
      fs.writeFileSync(path.join(IMG, `${name}-${suffix}.webp`), Buffer.from(out.b64, 'base64'));
      let m = manifest.find((x) => x.name === name);
      if (!m) { m = { name }; manifest.push(m); }
      if (suffix === '1600') { m.bigW = out.w; m.bigH = out.h; } else { m.smallW = out.w; m.smallH = out.h; }
      console.log(`${name}-${suffix}: ${out.w}x${out.h} ${Math.round(Buffer.from(out.b64, 'base64').length / 1024)} KB`);
    }
  }
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  await browser.close();
})();
