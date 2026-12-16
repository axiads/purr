#!/usr/bin/env node
// Smoke test of a packaged Linux build: boots the app hidden and checks that
// its window loads, then stops it. The app runs in the hidden test mode
// (PURR_TEST_HIDDEN=1: no window on screen), with a private HOME and
// user-data dir under the OS temp dir (removed at the end), with the automatic
// probe of the default engine ports turned off (PURR_TEST_NO_AUTO_PROBE=1), so
// it never reads the real profile and never connects to a local engine. Only
// the process this script spawned (and its process group) is stopped.
//
// Usage: node scripts/smoke-packaged.mjs <path to purr binary or .AppImage>
// An AppImage is run with APPIMAGE_EXTRACT_AND_RUN=1 (no FUSE needed).
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { appEnv, createPrivateHome, createProcessTracker, pickFreePort, removePrivateHome } from './runtime-harness.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const target = process.argv[2] ? resolve(process.argv[2]) : '';
if (!target || !existsSync(target) || !statSync(target).isFile()) {
  console.log('usage: node scripts/smoke-packaged.mjs <path to purr binary or .AppImage>');
  process.exit(2);
}

let passed = 0;
let failed = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' :: ' + detail : ''}`);
  if (ok) passed++;
  else failed++;
};

const home = createPrivateHome('purr-smoke-home-');
const userData = join(home, 'user-data');
const tracker = createProcessTracker();
const env = appEnv(home);
env.PURR_TEST_NO_AUTO_PROBE = '1';
delete env.PURR_OLLAMA_URL;
if (target.endsWith('.AppImage')) {
  // the AppImage runtime extracts into $TMPDIR: keep that inside the private
  // home, so the extracted copy goes away with it
  env.APPIMAGE_EXTRACT_AND_RUN = '1';
  env.TMPDIR = join(home, 'tmp');
  mkdirSync(env.TMPDIR, { recursive: true });
}
if (!env.DISPLAY && !env.WAYLAND_DISPLAY) env.DISPLAY = ':0';

let ws = null;
try {
  const port = await pickFreePort();
  tracker.spawnTracked(target, [`--remote-debugging-port=${port}`, `--user-data-dir=${userData}`], { tag: 'app', env });
  let page = null;
  for (let i = 0; i < 120 && !page; i++) {
    await sleep(500);
    try {
      const list = await fetch(`http://127.0.0.1:${port}/json`, { signal: AbortSignal.timeout(400) }).then((r) => r.json());
      page = list.find((t) => t.type === 'page') ?? null;
    } catch {
      // still starting
    }
  }
  check('the packaged app starts and exposes its window over CDP', page !== null, target);
  if (page) {
    ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((res, rej) => {
      ws.onopen = res;
      ws.onerror = rej;
    });
    let id = 0;
    const pending = new Map();
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    };
    const evaluate = (expression) =>
      new Promise((res) => {
        const n = ++id;
        pending.set(n, (msg) => res(msg.result?.result?.value));
        ws.send(JSON.stringify({ id: n, method: 'Runtime.evaluate', params: { expression, returnByValue: true } }));
      });
    let state = null;
    for (let i = 0; i < 60; i++) {
      state = await evaluate(`({ ready: document.readyState, app: !!document.getElementById('app'), bridge: typeof window.purr, title: document.title, url: location.protocol })`);
      if (state && state.ready === 'complete' && state.app && state.bridge === 'object') break;
      await sleep(500);
    }
    check('the window document finished loading', state?.ready === 'complete', JSON.stringify(state));
    check('the app shell (#app) is in the DOM', state?.app === true);
    check('the preload bridge (window.purr) is exposed', state?.bridge === 'object');
    check('the window loads the packaged files (file: URL), not a dev server', state?.url === 'file:', String(state?.url));
  }
} finally {
  try {
    ws?.close();
  } catch {
    // already closed
  }
  await tracker.stopTracked('app');
  removePrivateHome(home);
}

console.log(`RESULT: ${passed} passed, ${failed} failed`);
console.log(failed === 0 ? 'SMOKE_PACKAGED_PASSED' : 'SMOKE_PACKAGED_FAILED');
process.exit(failed === 0 ? 0 : 1);
