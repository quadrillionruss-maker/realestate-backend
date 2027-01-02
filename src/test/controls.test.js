// controls.test.js — the staff app draws a control only for a role the matching route allows.
//
// Offline: reads the route files and the two screen scripts as text.
//
//     npm run test:controls
//
// frontend/controls.js lists every role-gated control, what it needs and the routes it leads to.
// This suite fails when:
//   • a control needs something other than exactly what its routes enforce (so it would be shown
//     to a role the server refuses, or hidden from one the server allows);
//   • a button listed there is drawn anywhere outside R.ctl(<that control>, …);
//   • a screen calls a route that no control lists and no exemption below explains.

require('./support/testEnv').apply(); // a production SUPABASE_URL stops the run

const assert = require('assert');
const path = require('path');

const perms = require('../services/permissions');
const { CONTROLS, may, SCREENS: GUARDED, mayOpen } = require('../../frontend/controls.js');
const { readSourceLf } = require('./support/sourceText');

const ROOT = path.join(__dirname, '..', '..');
const read = (rel) => readSourceLf(path.join(ROOT, rel));

let passed = 0;
let failed = 0;
function test(name, fn) {
  try { fn(); passed += 1; console.log(`  ok   ${name}`); } catch (err) {
    failed += 1;
    console.log(`  FAIL ${name}\n       ${err.message}`);
  }
}

// ── what the server enforces ─────────────────────────────────────────────────
// 'POST /customers/:id' → { file, gates: ['customers.update'] }
function serverRoutes() {
  const routes = new Map();
  const index = read('src/routes/index.js');
  for (const [, mount, file] of index.matchAll(/router\.use\('([^']+)', require\('\.\/([^']+)'\)\)/g)) {
    const source = read(`src/routes/${file}.js`);
    for (const [line, method, sub] of source.matchAll(/^router\.(get|post|put|patch|delete)\('([^']+)'.*$/gm)) {
      const gates = [...line.matchAll(/requirePermission\('([^']+)'\)/g)].map((m) => m[1]);
      routes.set(`${method.toUpperCase()} ${mount}${sub === '/' ? '' : sub}`, { file: `src/routes/${file}.js`, gates, source });
    }
  }
  return routes;
}
const ROUTES = serverRoutes();

// ── the screens ──────────────────────────────────────────────────────────────
const SCREENS = ['frontend/screens.js', 'frontend/realestate.js'];

// Index of every string and comment, so brackets inside them are not counted.
function maskLiterals(source) {
  const out = source.split('');
  let i = 0;
  const blank = (from, to) => { for (let k = from; k < to; k += 1) if (out[k] !== '\n') out[k] = ' '; };
  while (i < source.length) {
    const c = source[i];
    const next = source[i + 1];
    if (c === '/' && next === '/') { const end = source.indexOf('\n', i); const stop = end < 0 ? source.length : end; blank(i, stop); i = stop; continue; }
    if (c === '/' && next === '*') { const end = source.indexOf('*/', i + 2) + 2; blank(i, end); i = end; continue; }
    if (c === '\'' || c === '"' || c === '`') {
      let k = i + 1;
      while (k < source.length && source[k] !== c) k += source[k] === '\\' ? 2 : 1;
      blank(i + 1, k); i = k + 1; continue;
    }
    // A regular expression literal (its quotes would otherwise open a "string").
    if (c === '/' && /[(,=:[!&|?{;]\s*$/.test(source.slice(Math.max(0, i - 40), i))) {
      let k = i + 1;
      let inClass = false;
      while (k < source.length && source[k] !== '\n') {
        if (source[k] === '\\') { k += 2; continue; }
        if (source[k] === '[') inClass = true;
        else if (source[k] === ']') inClass = false;
        else if (source[k] === '/' && !inClass) break;
        k += 1;
      }
      blank(i + 1, k); i = k + 1; continue;
    }
    i += 1;
  }
  return out.join('');
}

// The [start, end] of every R.ctl('id', …) call.
function ctlCalls(source) {
  const masked = maskLiterals(source);
  const calls = [];
  for (const match of source.matchAll(/(?:R\.)?\bctl\('([^']+)',/g)) {
    const open = match.index + match[0].indexOf('(');
    let depth = 0;
    let k = open;
    for (; k < masked.length; k += 1) {
      if (masked[k] === '(') depth += 1;
      else if (masked[k] === ')') { depth -= 1; if (depth === 0) break; }
    }
    calls.push({ id: match[1], start: open, end: k });
  }
  return calls;
}

const lineOf = (source, index) => source.slice(0, index).split('\n').length;

console.log('\nEvery control needs exactly what its routes enforce');

test('every route a control names exists and is gated', () => {
  for (const [id, control] of Object.entries(CONTROLS)) {
    for (const route of control.routes) {
      const server = ROUTES.get(route);
      assert.ok(server, `${id}: there is no route ${route}`);
      assert.ok(server.gates.length || (control.inline || []).length, `${id}: ${route} has no requirePermission and the control declares no inline check`);
    }
  }
});

function enforced(control) {
  const needs = new Set(control.inline || []);
  for (const route of control.routes) ROUTES.get(route).gates.forEach((g) => needs.add(g));
  return [...needs].sort();
}

test('needs = the union of the route gates and the declared in-handler checks', () => {
  for (const [id, control] of Object.entries(CONTROLS)) {
    assert.deepStrictEqual([...control.needs].sort(), enforced(control), `${id}: the control and its routes disagree`);
    for (const permission of control.inline || []) {
      assert.ok(control.routes.some((r) => ROUTES.get(r).source.includes(`'${permission}'`)), `${id}: no route of this control checks ${permission}`);
    }
  }
});

// Every role, and a branch manager with each toggle off and on.
const SEATS = perms.MATRIX_ROLES.map((role) => ({ name: role, role }));
SEATS.push({ name: 'branch_manager (defaults)', role: 'branch_manager', toggles: {} });
for (const on of [true, false]) {
  SEATS.push({ name: `branch_manager (every toggle ${on ? 'on' : 'off'})`, role: 'branch_manager', toggles: Object.fromEntries(Object.keys(perms.BRANCH_MANAGER_TOGGLES).map((k) => [k, on])) });
}
for (const key of Object.keys(perms.BRANCH_MANAGER_TOGGLES)) {
  for (const on of [true, false]) SEATS.push({ name: `branch_manager (${key} ${on ? 'on' : 'off'})`, role: 'branch_manager', toggles: { [key]: on } });
}

for (const seat of SEATS) {
  test(`${seat.name}: shown exactly where the server allows`, () => {
    const actions = new Set(perms.actionsFor(seat.role, seat.toggles)); // what GET /auth/me sends
    for (const [id, control] of Object.entries(CONTROLS)) {
      const server = enforced(control).every((p) => perms.canAccess(seat.role, p, seat.toggles));
      assert.strictEqual(may(id, (a) => actions.has(a)), server, `${id}: ${server ? 'hidden from a role the route allows' : 'shown to a role the route refuses'}`);
    }
  });
}

console.log('\nEvery listed button is drawn only through R.ctl');

const sources = SCREENS.map((file) => { const text = read(file); return { file, text, calls: ctlCalls(text) }; });

test('a guarded screen needs exactly what the routes it reads enforce, and is closed to the same roles', () => {
  for (const [screen, rule] of Object.entries(GUARDED)) {
    for (const seat of SEATS) {
      const actions = new Set(perms.actionsFor(seat.role, seat.toggles));
      const server = rule.routes.every((route) => ROUTES.get(route).gates.length
        && ROUTES.get(route).gates.every((p) => perms.canAccess(seat.role, p, seat.toggles)));
      assert.strictEqual(mayOpen(screen, (a) => actions.has(a)), server, `${screen} for ${seat.name}`);
    }
  }
  assert.strictEqual(mayOpen('dashboard', () => false), true, 'an unlisted screen is never closed here');
  const router = read('frontend/realestate.js');
  assert.ok(router.indexOf('mayOpen(route.name, can)') > 0 && router.indexOf('mayOpen(route.name, can)') < router.indexOf('await screen.render('), 'the router asks before the screen requests anything');
});

test('every R.ctl id is a listed control', () => {
  for (const { file, text, calls } of sources) {
    for (const call of calls) assert.ok(CONTROLS[call.id], `${file}:${lineOf(text, call.start)} names an unknown control "${call.id}"`);
  }
});

test('no listed button is drawn outside R.ctl for its own control', () => {
  const problems = [];
  for (const [id, control] of Object.entries(CONTROLS)) {
    for (const marker of control.markers) {
      let drawn = 0;
      for (const { file, text, calls } of sources) {
        for (let at = text.indexOf(marker); at >= 0; at = text.indexOf(marker, at + 1)) {
          if (text[at - 1] === '[') continue; // a CSS selector that wires the button up
          drawn += 1;
          const inside = calls.some((c) => at > c.start && at < c.end && CONTROLS[c.id]
            && CONTROLS[c.id].needs.join() === control.needs.join());
          if (!inside) problems.push(`${file}:${lineOf(text, at)} draws ${marker} outside R.ctl('${id}')`);
        }
      }
      if (!drawn) problems.push(`${id}: ${marker} is not drawn anywhere (stale registry entry)`);
    }
  }
  assert.strictEqual(problems.length, 0, problems.join('\n       '));
});

console.log('\nNo screen calls a gated route that no control covers');

// Calls that change something or download a file, with path values collapsed to ':x'.
function screenCalls() {
  const found = [];
  for (const { file, text } of sources) {
    const pattern = /\b(?:api\.(post|patch|put)|R\.(downloadCsv)|api(?=\('[^\n]*?\{\s*method:\s*'DELETE'))\(\s*/g;
    for (const match of text.matchAll(pattern)) {
      const method = match[1] ? match[1].toUpperCase() : match[2] ? 'GET' : 'DELETE';
      // Read the first argument: string literals joined to expressions.
      let rest = text.slice(match.index + match[0].length);
      let route = '';
      for (;;) {
        const literal = rest.match(/^'([^']*)'/);
        if (literal) { route += literal[1]; rest = rest.slice(literal[0].length); } else {
          let depth = 0;
          let k = 0;
          for (; k < rest.length; k += 1) {
            if ('(['.includes(rest[k])) depth += 1;
            else if (')]'.includes(rest[k])) { if (!depth) break; depth -= 1; } else if (!depth && (rest[k] === ',' || rest[k] === '+')) break;
          }
          if (!k) break;
          route += ':x'; rest = rest.slice(k);
        }
        const plus = rest.match(/^\s*\+\s*/);
        if (!plus) break;
        rest = rest.slice(plus[0].length);
      }
      if (route.startsWith('/')) found.push({ file, line: lineOf(text, match.index), method, route: route.split('?')[0] });
    }
  }
  return found;
}

const matches = (call, registered) => {
  const [method, pattern] = registered.split(' ');
  if (method !== call.method) return false;
  const a = pattern.split('/');
  const b = call.route.split('/');
  return a.length === b.length && a.every((part, i) => part.startsWith(':') || b[i] === ':x' || part === b[i]);
};

// Calls that need no control, each with why. A prefix ending in '*' covers a whole screen.
const EXEMPT = {
  '/client-errors': 'open to every signed-in person',
  '/push/*': 'your own notifications',
  '/ai/*': 'the assistant is not drawn without ai.ask (R.can in realestate.js)',
  '/tasks*': 'tasks.write is every role',
  '/logs': 'logs.write is every role',
  '/reservations/plan-recommendation': 'inside the New reservation form (reservation.create)',
  '/reservations/plan-recommendations/:x': 'inside the New reservation form (reservation.create)',
  '/group*': 'Group screen: each control is drawn for the group owner only, and the nav only with group.manage',
  '/whatsapp/test': 'WhatsApp panel is loaded only with whatsapp.automation',
  '/whatsapp/automation': 'WhatsApp panel is loaded only with whatsapp.automation',
  '/whatsapp/consent/:x': 'consent buttons are drawn from R.can(customers.whatsappConsent / whatsappOptOut)',
  '/settings/whatsapp': 'form drawn only with settings.write',
  '/settings/paystack*': 'form drawn only with settings.write',
  '/settings/email*': 'form drawn only with settings.write',
  '/settings/termii*': 'form drawn only with settings.write',
  '/settings/vat': 'card drawn only with settings.write',
  '/settings/ai': 'card drawn only with settings.write',
  '/settings/backup': 'card drawn only with settings.backup (owner)',
  '/settings/quiet-hours': 'fields disabled without settings.write',
  '/settings/security': 'card drawn only with security.require2fa',
  '/settings/brand*': 'Portal brand tab is drawn only with brand.manage',
  '/settings/receipt-template': 'templates tab stops before this without settings.write',
  '/documents/templates/:x': 'templates tab stops before this without settings.write',
  '/settings/team': 'turning a solo workspace into a team (only its owner can be solo)',
  '/settings/team/:x/branch-permissions': 'button drawn only when the server says can_configure_branch_managers',
  '/attendance': 'cells are clickable only with attendance.manage',
  '/approvals/:x:x': 'Approvals screen: buttons drawn per request type from R.can',
  '/approvals/:x/approve': 'Approvals screen: buttons drawn per request type from R.can',
  '/approvals/:x/reject': 'Approvals screen: buttons drawn per request type from R.can',
  '/erasure/:x/execute': 'erasure section drawn only with erasure.review',
  '/hardship-requests/:x/review': 'the server sends the requests only with hardship.review',
  '/legal-cases/:x': 'Reports legal card drawn only with legal.manage',
  '/legal-cases/:x/demand-letter': 'Reports legal card drawn only with legal.manage',
  '/financing-requests/:x': 'Reports financing card drawn only with financing.manage',
  '/reports/reconciliation/*': 'Reports reconciliation card drawn only with reports.reconciliation',
  '/reports/custom-export': 'custom export card drawn only with reports.customExport',
  '/imports/template/:x': 'inside an import window (buyer.importData / buyer.importHistory)',
  '/:x/import': 'inside the import wizard (buyer.importData)',
};

const exempt = (route) => Object.keys(EXEMPT).some((key) => (key.endsWith('*')
  ? route.startsWith(key.slice(0, -1)) : route === key));

test('every changing call and download is covered by a control or explained', () => {
  const registered = Object.values(CONTROLS).flatMap((c) => c.routes);
  const calls = screenCalls();
  assert.ok(calls.length > 80, `only ${calls.length} calls found: the reader has stopped matching`);
  const loose = calls.filter((call) => !registered.some((r) => matches(call, r)) && !exempt(call.route));
  assert.strictEqual(loose.length, 0, loose.map((c) => `${c.file}:${c.line} ${c.method} ${c.route}`).join('\n       '));
});

test('MUTATION: an ungated copy of a button, and a wrong permission, are both caught', () => {
  const sample = "view.innerHTML = head('x', '<button id=\"btn-new-res\">New</button>' + R.ctl('reservation.create', '<button id=\"btn-new-res\">'));";
  const calls = ctlCalls(sample);
  const first = sample.indexOf('id="btn-new-res"');
  const second = sample.indexOf('id="btn-new-res"', first + 1);
  assert.ok(!calls.some((c) => first > c.start && first < c.end), 'the ungated copy is outside every R.ctl');
  assert.ok(calls.some((c) => second > c.start && second < c.end), 'the gated copy is inside one');
  assert.notDeepStrictEqual(['customers.read'], enforced(CONTROLS['reservation.create']));
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
