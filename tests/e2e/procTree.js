// tests/e2e/procTree.js — memory of a process and everything it started.
//
// A PDF renderer is a Chromium child of the server, so the server's own RSS says
// nothing about what rendering costs. This sums the resident memory of a root
// process and all its descendants. Windows (WorkingSetSize) and Linux/macOS
// (ps rss); sampled by polling, so a spike shorter than the interval is missed.
const { execFile } = require('child_process');

function run(cmd, args) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { maxBuffer: 64 * 1024 * 1024, windowsHide: true }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
  });
}

async function listProcesses() {
  if (process.platform === 'win32') {
    const out = await run('powershell', ['-NoProfile', '-NonInteractive', '-Command',
      'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,WorkingSetSize,Name | ConvertTo-Json -Compress']);
    const rows = JSON.parse(out);
    return (Array.isArray(rows) ? rows : [rows]).map((r) => ({
      pid: r.ProcessId, ppid: r.ParentProcessId, bytes: Number(r.WorkingSetSize) || 0, name: r.Name,
    }));
  }
  const out = await run('ps', ['-eo', 'pid=,ppid=,rss=,comm=']);
  return out.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => {
    const [pid, ppid, rss, ...name] = l.split(/\s+/);
    return { pid: Number(pid), ppid: Number(ppid), bytes: Number(rss) * 1024, name: name.join(' ') };
  });
}

// { bytes, count, chromium } for rootPid and all its descendants.
async function treeSnapshot(rootPid) {
  const all = await listProcesses();
  const kids = new Map();
  for (const p of all) { if (!kids.has(p.ppid)) kids.set(p.ppid, []); kids.get(p.ppid).push(p); }
  const byPid = new Map(all.map((p) => [p.pid, p]));
  const stack = [byPid.get(rootPid)].filter(Boolean);
  let bytes = 0; let count = 0; let chromium = 0;
  const seen = new Set();
  while (stack.length) {
    const p = stack.pop();
    if (seen.has(p.pid)) continue;
    seen.add(p.pid);
    bytes += p.bytes; count += 1;
    if (/chrome|chromium/i.test(p.name)) chromium += 1;
    for (const k of kids.get(p.pid) || []) stack.push(k);
  }
  return { bytes, count, chromium };
}

// Polls until stop() is called; resolves with the peaks seen.
function samplePeak(rootPid, intervalMs = 500) {
  let stopped = false;
  const peak = { bytes: 0, count: 0, chromium: 0, samples: 0 };
  const loop = (async () => {
    while (!stopped) {
      try {
        const s = await treeSnapshot(rootPid);
        peak.samples += 1;
        peak.bytes = Math.max(peak.bytes, s.bytes);
        peak.count = Math.max(peak.count, s.count);
        peak.chromium = Math.max(peak.chromium, s.chromium);
      } catch { /* a sample that fails is just a missing sample */ }
      await new Promise((r) => setTimeout(r, intervalMs));
    }
  })();
  return { async stop() { stopped = true; await loop; return peak; } };
}

module.exports = { treeSnapshot, samplePeak };
