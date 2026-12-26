// scripts/site/prelaunch.js — run this before the marketing site goes live.
//
//   node scripts/site/prelaunch.js
//
// Exits 1 (and lists every one) while any page in site/ still carries a "FOR REVIEW" box
// (class "review") or a "Temporary" tag (class "temp"). Exits 0 only when none remain.
//
// It reads the BUILT pages in site/*.html, so run `node scripts/site/build.js` first if you
// have changed build.js. It does not change anything and needs no network.
//
// The "Also check" lines at the end are reminders about things that are deliberate while the
// site is a private preview. They do not affect the exit code.
const fs = require('fs');
const path = require('path');

const SITE = process.env.SITE_DIR ? path.resolve(process.env.SITE_DIR) : path.resolve(__dirname, '..', '..', 'site'); // SITE_DIR: for testing this script
const MARKERS = [
  { cls: 'review', label: 'FOR REVIEW box' },
  { cls: 'temp', label: 'Temporary tag' },
];

const files = fs.readdirSync(SITE).filter((f) => f.endsWith('.html')).sort();
if (!files.length) { console.error('✘ no pages found in site/ — run node scripts/site/build.js first'); process.exit(2); }

const classTokens = (attr) => attr.split(/\s+/).filter(Boolean);
const lineOf = (text, index) => text.slice(0, index).split('\n').length;
const snippet = (text, index) => text.slice(index).replace(/^[^<]*>/, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 90);

const found = [];
for (const file of files) {
  const html = fs.readFileSync(path.join(SITE, file), 'utf8');
  const re = /class="([^"]*)"/g;
  let m;
  while ((m = re.exec(html))) {
    const tokens = classTokens(m[1]);
    for (const { cls, label } of MARKERS) {
      if (tokens.includes(cls)) found.push({ file, line: lineOf(html, m.index), label, text: snippet(html, re.lastIndex) });
    }
  }
}

if (found.length) {
  console.error(`✘ ${found.length} review marker${found.length === 1 ? '' : 's'} still in the built pages:\n`);
  for (const f of found) console.error(`  ${f.file}:${f.line}  ${f.label}  "${f.text}…"`);
  console.error('\nResolve each one in scripts/site/build.js (reword it or remove the marker), rebuild, and run this again.');
} else {
  console.log(`✔ no FOR REVIEW boxes or Temporary tags in ${files.length} pages`);
}

// ── reminders, not failures ────────────────────────────────────────────────
const notes = [];
const read = (name) => { try { return fs.readFileSync(path.join(SITE, name), 'utf8'); } catch { return ''; } };
if (/Disallow:\s*\/\s*$/m.test(read('robots.txt'))) notes.push('robots.txt still blocks all crawlers (site/robots.txt)');
if (/noindex/i.test(read('vercel.json'))) notes.push('vercel.json still sends X-Robots-Tag: noindex (site/vercel.json)');
const noindexPages = [];
for (const f of files) {
  const html = fs.readFileSync(path.join(SITE, f), 'utf8');
  if (/name="robots"[^>]*noindex/i.test(html)) noindexPages.push(f);
  if (/class="legal-notice"/.test(html)) notes.push(`${f} still shows the "draft pending legal review" banner (a copy of the app's page)`);
}
if (noindexPages.length) notes.push(`${noindexPages.length} of ${files.length} pages carry a noindex meta tag (set in scripts/site/build.js)`);
if (notes.length) {
  console.log('\nAlso check before going live (not counted above):');
  for (const n of [...new Set(notes)]) console.log('  · ' + n);
}

process.exit(found.length ? 1 : 0);
