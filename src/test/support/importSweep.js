// importSweep.js — requires EVERY module under src/ (except src/test/) in one process, so that
// cron.test.js can check that importing them starts nothing. Run with the cronProbe preload:
//
//     node -r ./cronProbe.js importSweep.js
//
// After each module it compares the number of live (ref'd) timers: a timer that keeps the
// process alive after an import is a background job in the making, and is reported. Everything
// else (cron schedules, connections, file writes, child processes) is reported by the probe as
// it happens, tagged with the module being required at the time.
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..', '..');
const SRC = path.join(ROOT, 'src');
const TEST_DIR = path.join(SRC, 'test');

function walk(dir) {
  const found = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (full === TEST_DIR) continue;
    if (entry.isDirectory()) found.push(...walk(full));
    else if (entry.name.endsWith('.js')) found.push(full);
  }
  return found;
}

// Every setInterval an import creates, with the module that was being required, so the test can say
// not just "no live timer was left" but "these N intervals exist and every one is unref'd".
const intervals = [];
const realSetInterval = global.setInterval;
global.setInterval = function trackedSetInterval(...args) {
  const timer = realSetInterval.apply(this, args);
  intervals.push({ module: global.__cronProbe.current, timer });
  return timer;
};

const refTimers = () => process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length;
// CRON_SWEEP_EXTRA: absolute paths of extra modules to require (test fixtures that prove the
// detector sees what it is meant to see). Never set outside cron.test.js.
const extra = String(process.env.CRON_SWEEP_EXTRA || '').split(path.delimiter).filter(Boolean);
const files = [...walk(SRC).sort(), ...extra];
const failed = [];
let loaded = 0;

for (const file of files) {
  const rel = extra.includes(file) ? `extra:${path.basename(file)}` : path.relative(ROOT, file).replace(/\\/g, '/');
  global.__cronProbe.current = rel;
  const before = refTimers();
  try {
    require(file);
    loaded += 1;
  } catch (err) {
    failed.push({ module: rel, error: String(err && err.message).slice(0, 160) });
  }
  const grew = refTimers() - before;
  if (grew > 0) global.__cronProbe.emit('timer.ref', `${grew} live timer(s) after import`);
}
global.__cronProbe.current = null;

process.stdout.write(`@@SWEEP ${JSON.stringify({ total: files.length, loaded, failed, modules: files.filter((f) => !extra.includes(f)).map((f) => path.relative(ROOT, f).replace(/\\/g, '/')), intervals: intervals.map((i) => ({ module: i.module, ref: i.timer.hasRef() })) })}\n`);
