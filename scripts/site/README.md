# Archta marketing site

A separate, static site. It shares **nothing** with the app at runtime: its own stylesheet
(`assets/site.css`), self-hosted fonts, no JavaScript, no service worker, no API calls.
It lives in this repo so it can be reviewed with the product, and is deployed as **its own
Vercel project** with `site/` as the root directory. Tooling and this file live in `scripts/site/`
precisely so Vercel never publishes them.

```
site/                  what Vercel serves (and nothing else)
  *.html               generated — do not edit by hand (see "Build")
  assets/site.css      the one stylesheet (budget: 30 KB)
  assets/fonts/        Archivo Black, Public Sans, IBM Plex Mono (latin, woff2) + their OFL licences
  assets/img/          screenshots of the demonstration workspace, 800 and 1600 px WebP, + manifest.json
  vercel.json          CSP, X-Robots-Tag: noindex, cache headers
  robots.txt           Disallow: /
scripts/site/          tooling — kept OUT of site/ so it is never published
  build.js             writes the HTML pages; copies the three legal pages from frontend/
  demo.js              seeds a fictional workspace on STAGING, photographs it, deletes it
  check.js             serves site/ locally and checks every page at 1280px and 390px
  prelaunch.js         fails while any FOR REVIEW box or Temporary tag is left in the built pages
  README.md            this file
```

## Build and check (local only)

```bash
node scripts/site/build.js     # regenerate the pages (and re-copy the legal pages)
node scripts/site/check.js     # 1280px + 390px: console errors, overflow, alt text, page weight, footer links
npx serve site               # or: python -m http.server -d site 8080
```

## Screenshots

`node scripts/site/demo.js` uses **staging only** (`.env.staging`; it refuses the production
project). It starts its own server on :4001, registers a disposable account, seeds a fictional
workspace (60 buyers, 40 units in two projects, 36 reservations, back-dated payments), takes the
screenshots, then deletes the account through the admin API and **throws** if any user, team or
workspace row remains. If a run dies mid-way, clean up with
`node scripts/site/demo.js --cleanup <userId> <workspaceId>` (both are printed at the start).

Payments are recorded through the real API and then back-dated with the service client, because
the API always stamps "now". Every name is invented, every phone is `0800 000 xxxx` (a toll-free
prefix, never a person), every email is `@example.com`. Each figure on the site is captioned
"Demonstration data".

## Creating the Vercel project and preview (not done — needs you)

1. Vercel → **Add New → Project** → import this repository.
2. **Root Directory: `site`**. Framework Preset: **Other**. Build Command: empty. Output Directory: empty
   (Vercel serves the folder as it is).
3. Project → **Settings → Deployment Protection**: turn on **Vercel Authentication** for
   *all* deployments, production included, until launch. Only people signed in to your Vercel team can open it.
4. Deploy. You get a `*.vercel.app` preview. The pages carry `noindex` three ways
   (meta tag, `X-Robots-Tag` header, `robots.txt`), so search engines ignore it even if protection is lifted.
5. Do **not** add the `archta.io` domain yet.

Vercel's own toolbar injects a script into protected previews. The site's CSP (`script-src 'none'`)
blocks it, so the toolbar will not appear and your browser console may show one CSP notice on previews. The
pages themselves load no scripts.

## Before this goes live (checklist)

- [ ] `demo@archta.io` and `hello@archta.io` exist and have been tested (constants at the top of `scripts/site/build.js`).
- [ ] Every `FOR REVIEW` box and `Temporary` tag resolved. `node scripts/site/prelaunch.js` lists what is left and exits 1; it exits 0 only when none remain (it also reminds you of noindex and the legal draft banners).
- [ ] A lawyer has signed off privacy, terms and refund pages; then remove their `noindex` and the draft banner.
- [ ] Remove `noindex` in three places: the meta tag in `scripts/site/build.js`, the header in `vercel.json`, `robots.txt`.
- [ ] Add `og:title` / `og:description` / `og:image` (absolute URL on the real domain) — deliberately omitted until the domain exists.
- [ ] Re-run `node scripts/site/build.js` right before launch so the legal copies match the app's text, and read `git diff site/`.
- [ ] Replace the mailto with the API-stored demo form (a separate, approved batch: route, migration, honeypot, rate limit, notice, retention, erasure path, deletable-table classification).

## Moving the app to `app.archta.io` — what it will touch

Not done here. The marketing site is independent of all of this.

| Where | What changes |
|---|---|
| Render env `APP_URL` | becomes `https://app.archta.io`. It builds portal links, e-signature links (`/sign.html#token=`), invite links, Paystack callback URLs and the "Open Archta" email button |
| Render env `ALLOWED_ORIGINS` and `server.js` `PRODUCTION_ORIGINS` | add the new origin (CORS, with credentials). `logic.test.js` asserts the current value (around line 9940) and the `config.js` host list (around line 9063) |
| `frontend/config.js` | the hostname rules and `PRODUCTION_API` comment; no change if the API host stays |
| `frontend/vercel.json` | nothing for the app's own origin, but check `connect-src` if the API host moves too |
| `frontend/index.html` | `og:image` (and a TODO `og:url`) are absolute and name the old Vercel host |
| Google Cloud Console | add the new origin to "Authorized JavaScript origins" for Sign in with Google |
| Vercel (app project) | add the domain; keep the old `*.vercel.app` host answering or redirecting |
| Links already sent | buyers hold portal links, signing links and invites that contain the old host. They must keep working or redirect, or those buyers see a dead link |
| Every signed-in person | sessions, the offline queue, push subscriptions and the service worker are per-origin: everyone is signed out and must re-enable notifications once |
| Resend / Termii | verify the sending domain on `archta.io`; this also lifts the platform-email limit |
| Meta WhatsApp, Paystack webhooks | unaffected while the API host stays the same |
| `CLAUDE.md`, `docs/` | host names and the "Deployment" notes |
