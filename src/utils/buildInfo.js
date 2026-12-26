// buildInfo.js — the build identifier shown on the sign-in screen ("BUILD <value>").
//
// It used to be `git rev-list --count HEAD`, run by routes/auth.js through execSync at IMPORT
// (cleanup item 11, after the 2026-12-20 cron incident): a child process started as a side effect
// of requiring a route module. Now:
//
//   1. the commit the host says it deployed (Render sets RENDER_GIT_COMMIT): its first 7 characters;
//   2. otherwise, read ONCE and lazily, at the first request that asks, the number of commits
//      (`git rev-list --count HEAD`, read-only, two-second limit);
//   3. otherwise null, and the sign-in screen simply drops the build line.
//
// Nothing here runs at require. `git` may be absent from a deploy target; any failure is a null,
// never an error, and is remembered so it is not retried on every request.

const path = require('path');

const REPO_ROOT = path.join(__dirname, '..', '..');

let cached;           // undefined = not read yet

function fromHost(vars) {
  const sha = String(vars.RENDER_GIT_COMMIT || '').trim();
  return /^[0-9a-f]{7,64}$/i.test(sha) ? sha.slice(0, 7).toLowerCase() : null;
}

function commitCount() {
  try {
    const { execFileSync } = require('child_process');   // lazily: requiring this file spawns nothing
    const out = execFileSync('git', ['rev-list', '--count', 'HEAD'], {
      cwd: REPO_ROOT, stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000, windowsHide: true,
    }).toString().trim();
    return /^\d+$/.test(out) ? out : null;
  } catch {
    return null;
  }
}

// `vars` and `count` are injectable for the tests; production calls buildNumber().
function buildNumber({ vars = process.env, count = commitCount, remember = true } = {}) {
  if (remember && cached !== undefined) return cached;
  const value = fromHost(vars) || count();
  if (remember) cached = value;
  return value;
}

function resetForTests() { cached = undefined; }

module.exports = { buildNumber, resetForTests, fromHost };
