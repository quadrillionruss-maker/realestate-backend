// run-tests.js — `npm test`: syntax, logic and schema, ALL of them, every time.
//
// The script used to be `a && b && c`, so the first suite to fail hid the rest:
// a red logic suite meant the schema suite (a real in-process Postgres, the one
// that proves the database itself refuses a double allocation or a replayed
// payment) never ran, and a developer saw one failure while a second was
// sitting behind it. Here every suite runs, each one's output is shown as it
// comes, and the exit code is non-zero if ANY of them failed. A suite that is
// killed by a signal or cannot start counts as failed.
//
// To run one suite on its own: npm run test:syntax | test:logic | test:schema.
const path = require('path');
const { spawnSync } = require('child_process');

const root = path.join(__dirname, '..');
const SUITES = [
  ['syntax', 'src/test/syntax.test.js'],
  ['logic', 'src/test/logic.test.js'],
  ['funnel', 'src/test/funnel.test.js'],
  ['velocity', 'src/test/velocity.test.js'],
  ['schema', 'src/test/schema.test.js'],
];

// Runs every suite in order and returns [{ name, failed, how, seconds }].
// A failed suite never stops the ones after it.
function runSuites(suites, { stdio = 'inherit', log = console.log } = {}) {
  const results = [];
  for (const [name, file] of suites) {
    log(`\n══ ${name} (${file}) ══`);
    const started = Date.now();
    const run = spawnSync(process.execPath, [path.resolve(root, file)], { cwd: root, stdio });
    const how = run.error ? `could not start: ${run.error.message}`
      : run.signal ? `killed by ${run.signal}`
        : `exit ${run.status}`;
    results.push({ name, failed: run.status !== 0, how, seconds: Math.round((Date.now() - started) / 1000) });
  }
  return results;
}

function main() {
  const results = runSuites(SUITES);
  console.log('\n══ summary ══');
  for (const r of results) console.log(`  ${r.failed ? 'FAIL' : 'ok  '} ${r.name.padEnd(7)} ${r.how} (${r.seconds}s)`);
  const failedNames = results.filter((r) => r.failed).map((r) => r.name);
  if (failedNames.length) {
    console.error(`\n${failedNames.length} of ${results.length} suites failed: ${failedNames.join(', ')}`);
    process.exit(1);
  }
  console.log(`\nall ${results.length} suites passed`);
}

if (require.main === module) main();

module.exports = { runSuites, SUITES };
