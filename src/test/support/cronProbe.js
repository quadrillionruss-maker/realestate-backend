// cronProbe.js — a preload for the tests in cron.test.js (`node -r cronProbe.js ...`).
//
// It watches what a child process does with cron, the network, files and other processes, and
// prints one line per event, `@@EV {json}`, which the parent parses. It can also BLOCK what it
// watches, so a test that is checking "importing this starts nothing" cannot reach a real
// database or provider even if the thing under test is wrong.
//
// Controlled by environment variables, all optional (set by the test, never by a person):
//   CRON_PROBE_STUB_CRON=1     node-cron is replaced by a recorder: schedules are noted, never armed
//   CRON_PROBE_BLOCK_NET=all   every outgoing socket connection is refused and recorded
//   CRON_PROBE_BLOCK_NET=external   only non-loopback connections are (loopback is left alone, so a
//                              server can run and talk to a dead local port)
//   CRON_PROBE_BLOCK_FS=1      calls that create, change or remove files are refused and recorded
//   CRON_PROBE_BLOCK_EXEC=1    child_process calls are refused and recorded
//
// Nothing here is loaded by the application. It lives under src/test/ and only a test requires it.
'use strict';

const fs = require('fs');
const Module = require('module');
const net = require('net');
const cp = require('child_process');

const probe = (global.__cronProbe = { current: null });

function emit(kind, detail) {
  try {
    process.stdout.write(`@@EV ${JSON.stringify({ kind, detail: String(detail).slice(0, 300), module: probe.current })}\n`);
  } catch { /* the probe must never be the thing that breaks the process under test */ }
}
probe.emit = emit;

// ── node-cron: always observed, optionally replaced ───────────────────────────
const stub = process.env.CRON_PROBE_STUB_CRON === '1';
const idleTask = { start() {}, stop() {}, destroy() {}, on() {}, getStatus() { return 'stopped'; } };
const realLoad = Module._load;
Module._load = function patchedLoad(request) {
  if (request !== 'node-cron') return realLoad.apply(this, arguments);
  const real = stub ? null : realLoad.apply(this, arguments);
  return {
    schedule(expr, fn, options) {
      emit('cron.schedule', JSON.stringify({ expr, options: options || {} }));
      return stub ? idleTask : real.schedule(expr, fn, options);
    },
    createTask(expr, fn, options) {
      emit('cron.createTask', JSON.stringify({ expr, options: options || {} }));
      return stub ? idleTask : real.createTask(expr, fn, options);
    },
    validate: (expr) => (stub ? true : real.validate(expr)),
    getTasks: () => (stub ? new Map() : real.getTasks()),
  };
};

// ── network ──────────────────────────────────────────────────────────────────
const blockNet = process.env.CRON_PROBE_BLOCK_NET;
if (blockNet) {
  const realConnect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function patchedConnect(...args) {
    const o = args[0] && typeof args[0] === 'object' ? args[0] : { port: args[0], host: args[1] };
    const host = String(o.host || o.path || 'localhost');
    const loopback = Boolean(o.path) || /^(localhost$|127\.|::1$|\[::1\]$)/.test(host);
    if (blockNet === 'all' || !loopback) {
      emit('net.connect', `${host}:${o.port || ''}`);
      throw new Error('network blocked by cronProbe');
    }
    return realConnect.apply(this, args);
  };
}

// ── files and child processes ──────────────────────────────────────────────────
if (process.env.CRON_PROBE_BLOCK_FS === '1') {
  const names = ['writeFile', 'writeFileSync', 'appendFile', 'appendFileSync', 'mkdir', 'mkdirSync', 'rm', 'rmSync',
    'unlink', 'unlinkSync', 'rename', 'renameSync', 'copyFile', 'copyFileSync', 'createWriteStream', 'rmdir', 'rmdirSync',
    'truncate', 'truncateSync'];
  for (const name of names) {
    if (typeof fs[name] !== 'function') continue;
    fs[name] = function blockedWrite(target) {
      emit(`fs.${name}`, String(target).replace(/\\/g, '/').split('/').slice(-3).join('/'));
      throw new Error('file writes blocked by cronProbe');
    };
  }
}
if (process.env.CRON_PROBE_BLOCK_EXEC === '1') {
  for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {
    cp[name] = function blockedExec(command) {
      emit(`child_process.${name}`, command);
      throw new Error('child processes blocked by cronProbe');
    };
  }
}
