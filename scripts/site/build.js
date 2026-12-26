// scripts/site/build.js — writes the marketing pages into site/*.html.
//
//   node scripts/site/build.js
//
// Plain static output, no runtime: Vercel serves site/ as it is. The only reason
// this is a script and not eight hand-kept HTML files is that the header, footer
// and head are identical everywhere and the legal pages are COPIES of the app's.
//
// LEGAL COPIES. privacy.html, terms.html and refund-policy.html are extracted
// from frontend/*.html at build time — the text between <div class="legal-page">
// and the page's own footer, untouched. Re-running this script after the app's
// text changes re-syncs them; `git diff site/` shows the drift. Until a lawyer signs
// off they stay noindex and keep their draft banner.
//
// CONTACT ADDRESSES live in the two constants below and nowhere else. They are
// the planned mailboxes; neither is confirmed to exist yet (see site/README.md).
const fs = require('fs');
const path = require('path');

const REPO = path.resolve(__dirname, '..', '..');
const SITE = path.join(REPO, 'site');
const DEMO_EMAIL = 'demo@archta.io';      // TEMPORARY — mailbox not confirmed
const HELLO_EMAIL = 'hello@archta.io';    // TEMPORARY — mailbox not confirmed

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// ── images ──────────────────────────────────────────────────────────────────
let manifest = {};
try { for (const s of JSON.parse(fs.readFileSync(path.join(SITE, 'assets', 'img', 'manifest.json'), 'utf8'))) manifest[s.name] = s; } catch { /* no screenshots captured yet */ }

// One figure = one real screenshot of the demonstration workspace, labelled as such.
function shot(name, alt, caption, { priority = false, sizes = '(min-width: 1120px) 1056px, 94vw', phone = false, mobile = null } = {}) {
  const m = manifest[name] || { bigW: 1600, bigH: 1075, smallW: 800, smallH: 538 };
  const loading = priority ? 'fetchpriority="high"' : 'loading="lazy" decoding="async"';
  const pm = mobile && manifest[mobile];
  // On a phone a desktop screenshot shrunk to 358px is unreadable, so a phone-width capture of
  // the same screen is offered instead (<source> carries its own width/height: no layout shift).
  const source = pm ? `<source media="(max-width: 640px)" srcset="assets/img/${mobile}-800.webp" width="${pm.smallW}" height="${pm.smallH}">` : '';
  const img = `<img src="assets/img/${name}-800.webp" srcset="assets/img/${name}-800.webp ${m.smallW}w, assets/img/${name}-1600.webp ${m.bigW}w" sizes="${sizes}" width="${m.bigW}" height="${m.bigH}" alt="${esc(alt)}" ${loading}>`;
  return `<figure class="shot${phone ? ' phone' : ''}">
  ${pm ? `<picture>${source}${img}</picture>` : img}
  <figcaption><span>${esc(caption)}</span><span class="tag">Demonstration data</span></figcaption>
</figure>`;
}

// ── the sentence about agents — marked for the owner's review ───────────────
// Every clause was checked against the code (dealManager.clearance, salesAgent,
// documentAgent, overdueAlerts); see the build report for what was kept and dropped.
const AGENT_REVIEW = `<div class="review">
  <p>Archta's agents send routine collections follow-ups, document-signature reminders, and welcome and follow-up messages to buyers who have been added but have not yet reserved a unit. They do this on WhatsApp, once your workspace has WhatsApp connected. Before each message they check that the buyer has not opted out, that your team has not worked on that buyer in the last 24 hours, and that the same message has not already gone to them today. Disconnecting WhatsApp in Settings stops the agents sending.</p>
</div>`;

// ── layout ──────────────────────────────────────────────────────────────────
const NAV = [['features.html', 'Features'], ['pricing.html', 'Pricing'], ['about.html', 'About'], ['contact.html', 'Contact']];

function layout({ file, title, description, body, bodyIsMain = false }) {
  const nav = NAV.map(([href, label]) => `<a href="${href}"${href === file ? ' aria-current="page"' : ''}>${label}</a>`).join('');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="${esc(description)}">
<meta name="robots" content="noindex, nofollow">
<meta name="color-scheme" content="light">
<link rel="icon" href="assets/favicon.svg" type="image/svg+xml">
<link rel="preload" href="assets/fonts/public-sans-latin-wght-normal.woff2" as="font" type="font/woff2" crossorigin>
<link rel="preload" href="assets/fonts/archivo-black-latin-400-normal.woff2" as="font" type="font/woff2" crossorigin>
<link rel="stylesheet" href="assets/site.css">
</head>
<body>
<a class="skip" href="#main">Skip to content</a>
<header class="site-header">
  <div class="wrap">
    <a class="brand" href="index.html" aria-label="Archta home"><i aria-hidden="true">◆</i>Archta</a>
    <nav class="nav" aria-label="Main">${nav}</nav>
    <a class="btn sm" href="contact.html#demo">Book a demo</a>
  </div>
</header>
<main id="main">
${body}
</main>
<footer class="site-footer">
  <div class="wrap">
    <div>
      <a class="brand" href="index.html"><i aria-hidden="true">◆</i>Archta</a>
      <p class="fine">Collections and cash-flow visibility for property developers. Screenshots on this site show a demonstration workspace with fictional data.</p>
      <p class="fine">© 2026 Archta</p>
    </div>
    <ul aria-label="Legal">
      <li><a href="privacy.html">Privacy Policy</a></li>
      <li><a href="terms.html">Terms of Service</a></li>
      <li><a href="refund-policy.html">Refund Policy</a></li>
    </ul>
  </div>
</footer>
</body>
</html>
`;
}

const demoLink = (label = 'Book a demo', cls = '') => `<a class="btn ${cls}" href="contact.html#demo">${label}</a>`;

// ── pages ───────────────────────────────────────────────────────────────────
const pages = {};

pages['index.html'] = {
  title: 'Archta — collections and cash-flow visibility for property developers',
  description: 'Archta helps property developers track installment payments, identify overdue buyers, automate collections follow-ups and see expected cash flow, all from one platform.',
  body: `
<section class="hero">
  <div class="wrap">
    <p class="eyebrow">Property collections and cash-flow visibility</p>
    <h1>See who has paid, who is late and what cash is coming.</h1>
    <p class="lede">Archta helps property developers track installment payments, identify overdue buyers, automate collections follow-ups, and gain clear visibility into expected cash flow, all from one platform.</p>
    <p class="lede">It also holds the rest of the sale: projects, units, reservations, documents and a portal for your buyers.</p>
    <div class="cta-row">${demoLink()}<a class="btn ghost" href="#how">How it works</a></div>
    ${shot('at-risk', 'The At risk screen of a demonstration workspace. Three summary figures — 13 buyers at risk, ₦100,791,667 total exposure, no broken promises — above a list of buyers with days late, an escalation stage and buttons to call, message on WhatsApp or log a promise. All names and figures are fictional.', 'Overdue and at-risk buyers in a demonstration workspace', { priority: true, mobile: 'm-at-risk' })}
    <p class="demo-note">Every screenshot on this site comes from a demonstration workspace. The buyers, units and figures are fictional.</p>
  </div>
</section>

<section class="section tint" id="problem">
  <div class="wrap">
    <div class="head">
      <p class="eyebrow">The problem</p>
      <h2>Between installments, the same questions keep coming back.</h2>
      <p class="lede">Plots and houses sold on payment plans stay on your books for months or years. In that time the same questions return: who has paid, who is late, who was chased and by whom, and how much will arrive next month. When the answers live in a spreadsheet and a chat thread, they depend on whoever updated them last.</p>
    </div>
  </div>
</section>

<section class="section" id="what">
  <div class="wrap">
    <div class="head">
      <p class="eyebrow">What Archta does</p>
      <h2>Four jobs, one platform.</h2>
    </div>
    <div class="grid two">
      <article class="card">
        <span class="mono-n">01</span>
        <h3>Track installment payments</h3>
        <p>Every plan becomes a schedule built to the kobo. Card and transfer payments made through Paystack settle the right installment automatically. Cash, POS and bank transfers are recorded by your team and land on the same schedule. A payment entered wrongly is voided with a reason, never edited, so the history stays true.</p>
      </article>
      <article class="card">
        <span class="mono-n">02</span>
        <h3>Identify overdue buyers</h3>
        <p>An installment is due by 6pm Lagos time on its date. After that it shows as overdue and the buyer moves up an escalation ladder. Each buyer with an open balance is given a Payment Stress category: Stable, Watch, Elevated, Critical, or Insufficient data. It describes payment history on record and does not predict anything. Promises to pay are logged and checked against what actually arrives.</p>
      </article>
      <article class="card">
        <span class="mono-n">03</span>
        <h3>Automate collections follow-ups</h3>
        <p>Every morning at 07:00 Lagos time Archta prepares a brief of what changed and drafts follow-ups for your team. Agents can also send routine messages for you, as described below.</p>
      </article>
      <article class="card">
        <span class="mono-n">04</span>
        <h3>See expected cash flow</h3>
        <p>Scheduled, expected and collected are kept apart. Scheduled is what your plans say falls due. Expected is a probability-weighted estimate. Collected is what was actually paid. Overdue balances sit in their own line and are never presented as income. With too little history, Archta says so and shows the contractual schedule only.</p>
      </article>
    </div>
    <div class="mt-2 measure">${AGENT_REVIEW}</div>
  </div>
</section>

<section class="section tint" id="how">
  <div class="wrap">
    <div class="head">
      <p class="eyebrow">How it works</p>
      <h2>From a unit on the list to a number you can plan around.</h2>
    </div>
    <ol class="steps">
      <li><h3>Set up your projects and units</h3><p>Add them one by one or import a CSV. A unit can hold only one live reservation, and the database itself refuses a second.</p></li>
      <li><h3>Reserve a unit with a payment plan</h3><p>Choose the number of installments and the start date. Archta builds the schedule. Off-plan, outright and rental deals use the same engine.</p></li>
      <li><h3>Record payments as they arrive</h3><p>Paystack payments settle on their own. Other payments are recorded by your team. Each one generates a receipt and updates the buyer's balance.</p></li>
      <li><h3>Start each morning with what needs attention</h3><p>See who became overdue, who is at risk, which promises broke and what is expected next. Forecasts update as payments land.</p></li>
    </ol>
  </div>
</section>

<section class="section" id="seen">
  <div class="wrap">
    <div class="head">
      <p class="eyebrow">In the product</p>
      <h2>The screens your team would use.</h2>
    </div>
    ${shot('dashboard-main', 'The Command Center dashboard of a demonstration workspace: collected this month, outstanding, overdue and due in seven days, a count of buyers who need chasing, an alert linking to the at-risk list, and the start of a collections forecast for December. All figures are fictional.', 'Dashboard', { sizes: '(min-width: 1120px) 1056px, 94vw', mobile: 'm-dashboard' })}
    <div class="mt-2 shot-narrow">
      ${shot('schedule-panel', 'A fictional buyer\'s installment schedule in a demonstration workspace: eight of twelve installments paid, each with its due and paid dates, and ₦30,000,000 remaining. On a wide screen the list continues to an overdue installment with buttons to record a payment or send a payment link.', 'A buyer\'s installment schedule', { sizes: '(min-width: 640px) 560px, 94vw', mobile: 'm-schedule-panel' })}
    </div>
    <p class="mt-2"><a class="btn ghost" href="features.html">See all features</a></p>
  </div>
</section>

<section class="section tint" id="beyond">
  <div class="wrap">
    <div class="head">
      <p class="eyebrow">Beyond collections</p>
      <h2>The rest of the sale lives in the same place.</h2>
    </div>
    <div class="grid three">
      <article class="card"><h3>Documents and e-signatures</h3><p>Allocation letters, receipts, deeds of assignment, subscriber agreements and powers of attorney, generated from your own data. Buyers can sign through a link.</p></article>
      <article class="card"><h3>A portal for your buyers</h3><p>Buyers see their own schedule, payments, documents and messages through a personal link.</p></article>
      <article class="card"><h3>Six roles, matched to the office</h3><p>Owner, Sales Director, Sales Executive, Collections, Documentation and Branch Manager. Documentation never sees a naira figure, and a Sales Executive sees only their own buyers.</p></article>
      <article class="card"><h3>Branches</h3><p>A company with more than one office can run each branch as its own workspace and see consolidated reporting from a group account.</p></article>
      <article class="card"><h3>Construction and handover</h3><p>Five build stages per project with photos, a handover checklist and a snagging list per unit, and contractor payments tracked against the same milestones.</p></article>
      <article class="card"><h3>Access and records</h3><p>Optional two-factor sign-in, a list of active sessions you can end remotely, and an audit trail of what changed and who changed it.</p></article>
    </div>
  </div>
</section>

<section class="section navy" id="nigeria">
  <div class="wrap">
    <div class="head">
      <p class="eyebrow">Built for Nigeria</p>
      <h2>Made for how a Nigerian developer's office runs.</h2>
    </div>
    <div class="grid two">
      <ul class="ticks">
        <li>Naira and kobo throughout. Schedules add up to the exact plan total.</li>
        <li>Due dates run on Africa/Lagos time, with a 6pm close of business, and buyers are told so.</li>
        <li>Paystack for card and transfer payments, plus manual recording for cash, POS and bank transfer.</li>
        <li>The WhatsApp button next to a buyer's number accepts it as 0803…, +234 803… or 00234 803…. If the number is not 234 followed by ten digits, it shows no link rather than a broken one.</li>
      </ul>
      <ul class="ticks">
        <li>WhatsApp for follow-ups, through your own WhatsApp Business connection.</li>
        <li>Email through Resend. Connect your own account in Settings. Email sent from Archta's own account is limited until its sending domain is verified.</li>
        <li>Buyers see a privacy notice in their portal and can ask for their data to be erased. The owner reviews each request.</li>
      </ul>
    </div>
  </div>
</section>

<section class="section" id="cta">
  <div class="wrap">
    <div class="head">
      <h2>See it with your own numbers in mind.</h2>
      <p class="lede">Book a demo and we will walk through a sample workspace, then talk about how your projects, buyers and plans would map onto it.</p>
    </div>
    <div class="cta-row">${demoLink()}<a class="btn ghost" href="pricing.html">How pricing works</a></div>
  </div>
</section>`,
};

pages['features.html'] = {
  title: 'Features — Archta',
  description: 'What Archta does: installment tracking, overdue and at-risk buyers, collections follow-ups, cash-flow forecasts, documents, a buyer portal and team roles.',
  body: `
<section class="hero">
  <div class="wrap">
    <p class="eyebrow">Features</p>
    <h1>What Archta does, job by job.</h1>
    <p class="lede">Collections and cash-flow visibility come first, and the rest of the sale sits beside them. Everything below is in the product today.</p>
    <ul class="toc" aria-label="On this page">
      <li><a href="#payments">Installment payments</a></li><li><a href="#overdue">Overdue and at-risk</a></li><li><a href="#followups">Follow-ups</a></li><li><a href="#cashflow">Cash flow</a></li><li><a href="#sales">Sales records</a></li><li><a href="#documents">Documents</a></li><li><a href="#portal">Buyer portal</a></li><li><a href="#team">Team and branches</a></li><li><a href="#more">Build, handover, escrow</a></li><li><a href="#security">Security and data</a></li>
    </ul>
  </div>
</section>

<section class="section" id="payments">
  <div class="wrap feature">
    <div>
      <p class="eyebrow">Installment payments</p>
      <h2>Every plan, to the kobo.</h2>
      <ul class="ticks">
        <li>Schedules are calculated in kobo and always add up to the plan total, including at month ends.</li>
        <li>Off-plan, outright and rental deals run on the same engine. A rental's monthly rent is a schedule like any other.</li>
        <li>Paystack payments settle the right installment automatically. Cash, POS and bank transfers are recorded by your team.</li>
        <li>An overpayment is held as recorded money until your team applies it to another installment on purpose.</li>
        <li>A wrong entry is voided with a reason. The original stays visible and every balance recalculates.</li>
        <li>A plan can be renegotiated mid-way. What was paid stays as it happened, and a new plan covers the balance.</li>
        <li>Buyers can ask for a payment pause or for bank-financing support from their portal, and your team reviews each request.</li>
      </ul>
    </div>
    ${shot('payments', 'The Payments screen of a demonstration workspace: a table of fictional buyers with their unit, how many installments are paid, an overdue flag and the amount remaining, with a button to view and record a payment.', 'Payments', { sizes: '(min-width: 900px) 640px, 94vw' })}
  </div>
</section>

<section class="section tint" id="overdue">
  <div class="wrap feature flip">
    <div>
      <p class="eyebrow">Overdue and at-risk buyers</p>
      <h2>Know who is slipping before it is a write-off.</h2>
      <ul class="ticks">
        <li>An installment is due by 6pm Africa/Lagos on its date, and one rule decides what counts as overdue across the whole product.</li>
        <li>A morning sweep marks missed installments and moves each buyer up an escalation ladder.</li>
        <li>Each buyer with an open balance gets one Payment Stress category, refreshed each morning: Stable, Watch, Elevated, Critical, or Insufficient data.</li>
        <li>The category is rule-based and built from the buyer's payment history: installments missed, payments getting later, part-payments, how often recent installments were on time, broken promises, contact attempts that went unanswered, and restructures or hardship requests. There are no probabilities and no prediction of default.</li>
        <li>A buyer with a missed installment never reads Stable. With too little history to see a pattern, the category reads Insufficient data rather than a guess. The thresholds are starting values that have not yet been tuned against outcomes.</li>
        <li>Promises to pay are recorded with a date and checked automatically, so a broken promise is visible.</li>
        <li>A legal case is opened only by a person, and is tracked against the buyer's record.</li>
      </ul>
    </div>
    ${shot('at-risk', 'The At risk screen of a demonstration workspace, listing fictional buyers worst first, each with the amount overdue, days late and an escalation stage such as Reminder or Formal notice.', 'Overdue and at-risk buyers', { sizes: '(min-width: 900px) 640px, 94vw' })}
  </div>
</section>

<section class="section" id="followups">
  <div class="wrap">
    <div class="head">
      <p class="eyebrow">Collections follow-ups</p>
      <h2>Follow-ups that happen on time.</h2>
    </div>
    <div class="grid two">
      <div>
        <ul class="ticks">
          <li>A daily brief at 07:00 Lagos time summarises what changed and drafts a follow-up for each buyer who needs one.</li>
          <li>WhatsApp messages can be written now and scheduled for later. Buyers who opt out are left alone.</li>
          <li>Campaigns send email or WhatsApp to a slice of your buyer list, with delivery tracked per recipient.</li>
          <li>Buyers can reply on WhatsApp to check a balance or log a promise to pay.</li>
          <li>Your team's tasks, notes and calls are logged against the buyer, so anyone can see who spoke to whom.</li>
        </ul>
      </div>
      <div>
        ${AGENT_REVIEW}
        <p class="dim">Email uses your own Resend account, connected in Settings. Platform email is limited until Archta's sending domain is verified, so plan to connect your own.</p>
      </div>
    </div>
  </div>
</section>

<section class="section tint" id="cashflow">
  <div class="wrap feature">
    <div>
      <p class="eyebrow">Expected cash flow</p>
      <h2>A forecast that keeps its facts apart.</h2>
      <ul class="ticks">
        <li>Scheduled, expected and collected are three separate figures and are never merged.</li>
        <li>Overdue balances are their own line. An outstanding balance is never presented as income.</li>
        <li>Base, best and worst scenarios for the next 3, 6 or 12 months, by project.</li>
        <li>Below a minimum of history the screen says it is based on the contractual schedule only, and shows no confidence figure.</li>
        <li>A forecast is saved once a day, so a month can later be compared with what happened.</li>
        <li>Reports include collections performance, a payment heatmap, a sales leaderboard, an investor report and CSV exports.</li>
        <li>Your payment ledger can be reconciled against Paystack's transaction list or a bank statement you upload.</li>
      </ul>
    </div>
    ${shot('intelligence', 'The Intelligence screen of a demonstration workspace: a predictive-estimate notice, expected collections, overdue exposure and data reliability, and a bar chart comparing scheduled, expected and collected amounts by month. All figures are fictional.', 'Revenue forecast', { sizes: '(min-width: 900px) 640px, 94vw' })}
  </div>
</section>

<section class="section" id="sales">
  <div class="wrap feature flip">
    <div>
      <p class="eyebrow">Sales records</p>
      <h2>Projects, units and reservations without double-selling.</h2>
      <ul class="ticks">
        <li>Projects and units with type, size, block and price. Import units and buyers from CSV, up to 5,000 rows at a time.</li>
        <li>A unit can hold one live reservation. The database refuses a second, even if two people click at once.</li>
        <li>A buyer record holds contact details, every reservation, a notes log and a shareable referral code.</li>
        <li>A blacklisted buyer cannot be reserved onto a new unit.</li>
        <li>Commissions accrue once per payment, and a unit's commission can be split between co-selling reps.</li>
      </ul>
    </div>
    ${shot('projects', 'The Projects screen of a demonstration workspace: an inventory bar showing 36 of 40 units reserved and 4 available, and two fictional projects, Sample Heights in Abuja and Sample Gardens in Lekki, Lagos.', 'Projects', { sizes: '(min-width: 900px) 640px, 94vw' })}
  </div>
</section>

<section class="section tint" id="documents">
  <div class="wrap">
    <div class="head">
      <p class="eyebrow">Documents and e-signatures</p>
      <h2>The paperwork, generated from the same records.</h2>
    </div>
    <div class="grid two">
      <ul class="ticks">
        <li>Allocation letters, receipts, deeds of assignment, subscriber agreements, powers of attorney, demand letters, financing letters, handover certificates and statements of account.</li>
        <li>Templates carry your letterhead, and you can edit the wording. You remain responsible for the legal content of anything you send.</li>
      </ul>
      <ul class="ticks">
        <li>Buyers review and sign through a personal link, with no printing or scanning.</li>
        <li>A document left unsigned can be chased, and each regeneration is kept as a new version.</li>
      </ul>
    </div>
  </div>
</section>

<section class="section" id="portal">
  <div class="wrap">
    <div class="head">
      <p class="eyebrow">Buyer portal</p>
      <h2>A page your buyers can open on their phone.</h2>
      <p class="lede">Each buyer gets a personal link. It is not a login, and you can revoke it.</p>
    </div>
    <ul class="ticks measure">
      <li>Their schedule, payment history, outstanding balance and documents.</li>
      <li>A message thread with your team, a community space for their project and a notification bell.</li>
      <li>Forms to ask for a payment pause or bank-financing support, and to give feedback after handover.</li>
      <li>A privacy notice on first visit and a way to ask for their data to be erased.</li>
    </ul>
  </div>
</section>

<section class="section tint" id="team">
  <div class="wrap">
    <div class="head">
      <p class="eyebrow">Team and branches</p>
      <h2>Each person sees what their job needs.</h2>
    </div>
    <div class="grid two">
      <ul class="ticks">
        <li>Six roles: Owner, Sales Director, Sales Executive, Collections, Documentation and Branch Manager.</li>
        <li>Documentation never sees a naira figure. A Sales Executive sees only their own buyers and reservations.</li>
        <li>New teammates join through a signed invitation link that expires after seven days.</li>
      </ul>
      <ul class="ticks">
        <li>A company with several offices runs each as its own workspace under one group account, with consolidated reporting for the group's owner.</li>
        <li>A Branch Manager runs one branch, and the owner switches on exactly what that manager may do. No setting gives access across branches.</li>
      </ul>
    </div>
  </div>
</section>

<section class="section" id="more">
  <div class="wrap">
    <div class="head">
      <p class="eyebrow">Build, handover and custody</p>
      <h2>Past the sale.</h2>
    </div>
    <div class="grid three">
      <article class="card"><h3>Construction</h3><p>Five stages per project, with target dates, actual dates and progress photos, plus a project health score.</p></article>
      <article class="card"><h3>Handover and contractors</h3><p>A handover checklist and snagging list per unit, and contractor payments tracked against the same milestones.</p></article>
      <article class="card"><h3>Rentals</h3><p>Monthly rent schedules, renewal as a fresh term, and a task filed 60 days before a lease ends.</p></article>
      <article class="card"><h3>Escrow tracking</h3><p>Records money a buyer paid into a lawyer's or custodian's hands and the releases made. Archta tracks it and never holds or moves funds.</p></article>
      <article class="card"><h3>Archta Intelligence</h3><p>Ask questions about your own workspace in plain language. Buyer identities are replaced with tokens before anything reaches the language model. Needs an OpenAI key to be enabled.</p></article>
      <article class="card"><h3>Approvals</h3><p>Waivers, plan changes, financing and erasure requests go through one queue and are decided by the role allowed to decide them.</p></article>
    </div>
  </div>
</section>

<section class="section tint" id="security">
  <div class="wrap">
    <div class="head">
      <p class="eyebrow">Security and data</p>
      <h2>Built for other people's money and paperwork.</h2>
    </div>
    <div class="grid two">
      <ul class="ticks">
        <li>Optional two-factor sign-in with an authenticator app, and a list of active sessions you can end remotely.</li>
        <li>Changing a password or removing a teammate ends their existing sessions at once.</li>
        <li>Your own Paystack, Resend and WhatsApp keys are encrypted at rest and never shown again once saved.</li>
      </ul>
      <ul class="ticks">
        <li>The database refuses a double allocation, a duplicate receipt, a replayed Paystack payment and a commission paid twice on one payment.</li>
        <li>An audit log records who changed what. Personal data in it is replaced when a buyer is erased.</li>
        <li>Buyers can ask for erasure from their portal. A buyer with no financial records is deleted. Otherwise data is cleared and anonymised after a retention period.</li>
      </ul>
    </div>
  </div>
</section>

<section class="section" id="cta">
  <div class="wrap">
    <div class="head"><h2>Want to see it running?</h2><p class="lede">We will walk through a sample workspace and talk about how your own projects would fit.</p></div>
    <div class="cta-row">${demoLink()}</div>
  </div>
</section>`,
};

pages['pricing.html'] = {
  title: 'Pricing — Archta',
  description: 'Archta pricing is arranged with each developer. What it depends on, and how to ask.',
  body: `
<section class="hero">
  <div class="wrap">
    <p class="eyebrow">Pricing</p>
    <h1>Pricing is arranged with you.</h1>
    <p class="lede">We do not publish a price list. Developers differ a lot in size and in what they need, so we agree a price after a conversation about your business.</p>
    <div class="cta-row">${demoLink()}<a class="btn ghost" href="contact.html">Contact us</a></div>
  </div>
</section>

<section class="section tint">
  <div class="wrap">
    <div class="head">
      <p class="eyebrow">What pricing depends on</p>
      <h2>The things we will ask about.</h2>
    </div>
    <div class="review">
      <p>These factors are a proposal for the owner to confirm or change. No figures and no tiers are shown anywhere on the site.</p>
    </div>
    <div class="grid three">
      <article class="card"><h3>Team size</h3><p>How many people on your team will sign in, and in which roles.</p></article>
      <article class="card"><h3>Active buyers</h3><p>How many buyers are on payment plans at the moment.</p></article>
      <article class="card"><h3>Branches</h3><p>Whether you run one office or several, each as its own workspace.</p></article>
      <article class="card"><h3>Channels</h3><p>Whether you use WhatsApp, email or both, and whether you connect your own accounts.</p></article>
      <article class="card"><h3>Onboarding and import help</h3><p>Whether you want help loading existing buyers, units and payment history.</p></article>
    </div>
  </div>
</section>

<section class="section">
  <div class="wrap">
    <div class="head">
      <p class="eyebrow">Good to know</p>
      <h2>Fees, billing and cancellation.</h2>
    </div>
    <p class="measure">Fees are set out in an order form agreed with you. The <a href="terms.html">Terms of Service</a> and <a href="refund-policy.html">Refund Policy</a> describe billing, cancellation and refunds. Both are drafts pending legal review.</p>
    <div class="cta-row">${demoLink()}</div>
  </div>
</section>`,
};

pages['about.html'] = {
  title: 'About — Archta',
  description: 'Who is behind Archta and what it is for.',
  body: `
<section class="hero">
  <div class="wrap">
    <p class="eyebrow">About</p>
    <h1>Built for property developers who sell on payment plans.</h1>
    <p class="lede">Archta is software for small and medium-sized property developers in Nigeria who sell plots and housing units on installment plans, starting with Lagos and Abuja.</p>
  </div>
</section>

<section class="section tint">
  <div class="wrap">
    <div class="head">
      <p class="eyebrow">Why it exists</p>
      <h2>Collecting on time is the job.</h2>
    </div>
    <p class="measure">A developer with a few hundred buyers on payment plans needs to know, on any morning, who has paid, who has not and what is coming. Archta puts that in one place, next to the units, reservations and documents it depends on.</p>
    <p class="measure">It is built around how a Nigerian developer's office is actually run: payments in naira and kobo, due dates on Lagos time, Paystack alongside cash and bank transfers, WhatsApp for conversations, and roles that match a real sales office.</p>
  </div>
</section>

<section class="section">
  <div class="wrap">
    <div class="head">
      <p class="eyebrow">Who is behind it</p>
      <h2>Led by Sayyid Yahaya.</h2>
    </div>
    <div class="box measure">
      <h3>Sayyid Yahaya</h3>
      <p class="dim m0">Founder and CEO</p>
    </div>
    <div class="review mt-2">
      <p>Status line for the owner to confirm: Archta is an early-stage product and is not yet incorporated. The Terms of Service and Privacy Policy are drafts pending legal review, and the operating entity will be named in them once incorporation is complete.</p>
    </div>
  </div>
</section>

<section class="section tint">
  <div class="wrap">
    <div class="head"><h2>Talk to us.</h2><p class="lede">A demo is a good way to see whether Archta fits.</p></div>
    <div class="cta-row">${demoLink()}<a class="btn ghost" href="contact.html">Contact</a></div>
  </div>
</section>`,
};

const demoMail = `mailto:${DEMO_EMAIL}?subject=${encodeURIComponent('Demo request')}&body=${encodeURIComponent('Name:\nCompany:\nPhone or WhatsApp:\nRoughly how many buyers are on payment plans today:\nHow you track payments now:\nAnything you want to see:\n')}`;

pages['contact.html'] = {
  title: 'Contact and book a demo — Archta',
  description: 'Book a demo of Archta or send a general enquiry.',
  body: `
<section class="hero">
  <div class="wrap">
    <p class="eyebrow">Contact</p>
    <h1>Book a demo.</h1>
    <p class="lede">We will walk you through a sample workspace and talk about how your projects, buyers and payment plans would map onto Archta.</p>
  </div>
</section>

<section class="section tint" id="demo">
  <div class="wrap contact">
    <div>
      <h2>Request a demo</h2>
      <p class="measure">Send us a short email and we will reply to arrange a time. It helps if you tell us:</p>
      <ul class="ticks measure">
        <li>your name, company and a phone or WhatsApp number;</li>
        <li>roughly how many buyers are on payment plans today;</li>
        <li>how you track payments now;</li>
        <li>anything in particular you want to see.</li>
      </ul>
      <p><a class="btn" href="${esc(demoMail)}">Email us to book a demo</a> <span class="temp">Temporary</span></p>
      <p class="dim">This opens your email app with the questions filled in. If nothing opens, write to <span class="addr">${DEMO_EMAIL}</span> instead. A request form is planned to replace this.</p>
      <div class="review"><p>The two addresses on this page are planned mailboxes that are not yet confirmed to exist. Do not publish this page until they are set up and tested.</p></div>
    </div>
    <aside class="box">
      <h3>What happens next</h3>
      <ol class="dim olist">
        <li>We reply to arrange a time.</li>
        <li>We show you a sample workspace.</li>
        <li>We talk through your projects, buyers and plans, and what pricing would depend on.</li>
      </ol>
      <h3>General enquiries</h3>
      <p class="dim m0">Write to <span class="addr">${HELLO_EMAIL}</span> <span class="temp">Temporary</span></p>
      <div class="review mt-1"><p>If you email us, we use your message only to reply to you. Wording to be confirmed with the lawyer.</p></div>
    </aside>
  </div>
</section>`,
};

// ── legal copies ────────────────────────────────────────────────────────────
function legalCopy(srcFile) {
  const html = fs.readFileSync(path.join(REPO, 'frontend', srcFile), 'utf8').replace(/\r\n/g, '\n');
  const start = html.indexOf('<div class="legal-page">');
  const end = html.indexOf('<footer class="portal-footer">');
  if (start < 0 || end < 0) throw new Error(`${srcFile}: could not find the legal-page block`);
  const block = html.slice(start, end).trimEnd();
  if (!block.endsWith('</div>')) throw new Error(`${srcFile}: legal-page block did not end where expected`);
  return block;
}
for (const [file, title, desc] of [
  ['privacy.html', 'Privacy Policy — Archta', 'Archta privacy policy (draft pending legal review).'],
  ['terms.html', 'Terms of Service — Archta', 'Archta terms and conditions (draft pending legal review).'],
  ['refund-policy.html', 'Refund Policy — Archta', 'Archta refund policy (draft pending legal review).'],
]) {
  pages[file] = { title, description: desc, body: `<div class="wrap">\n${legalCopy(file)}\n</div>` };
}

// ── write ───────────────────────────────────────────────────────────────────
for (const [file, p] of Object.entries(pages)) {
  fs.writeFileSync(path.join(SITE, file), layout({ file, ...p }));
}
fs.writeFileSync(path.join(SITE, 'assets', 'favicon.svg'), `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="#0B1F2E"/><path d="M16 7l7 9-7 9-7-9z" fill="#C9A45C"/></svg>\n`);
fs.writeFileSync(path.join(SITE, 'robots.txt'), 'User-agent: *\nDisallow: /\n');
console.log('built', Object.keys(pages).join(', '));
