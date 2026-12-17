#!/usr/bin/env node
// Row 83: screenshots of every Settings section and of the chat states of
// the redesign, in the hidden test mode, plus the interaction checks of the
// new flows (owner 2026-12-17: the engine card's state badge and Start /
// Stop, engine off, Use loading, Models for <engine> and its search, Add a
// provider, Optimize, the engine Settings page and a model's own launch
// settings under Edit, the Memory / Skills inline confirms, the Close button).
//
// Usage (Linux, from the repository root):
//   npm run build
//   node scripts/settings-screenshots.mjs [--out <dir>] [--no-shots]
// (--out names the folder for the PNGs; without it they go to a folder
// under the OS temp dir, printed at the end)
//
// The machinery is scripts/readme-screenshots.mjs's: the app built in out/
// starts with PURR_TEST_HIDDEN=1 (Chromium's headless Ozone platform, no
// window on screen), a temporary HOME and user-data dir created under the
// OS temp dir and removed at the end, and only processes this script spawned
// are stopped. The models are scripted fakes on ephemeral 127.0.0.x ports:
// a "Strata" OpenAI-compatible server (the engine purr manages, its id
// purr:strata), a "Basalt on AI server" on 127.0.0.2 and the DeepSeek preset
// moved onto a loopback fake with PURR_TEST_PRESET_URLS. The default engine
// ports are mapped to a closed port. The machine and the engines purr finds
// (setup:probe, models, recommend, optimize, tuning, start, search) come
// from a fake laid over window.purr.setup, honoured only in the hidden test
// mode (backendSeams.ts setupApi); main's own setup code is not involved.
//
// Output: the PNGs in --out (default: a new folder under the OS temp dir).
// Exit code 1 when a check or a capture failed.
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { appEnv, createPrivateHome, createProcessTracker, pickFreePort, removePrivateHome } from './runtime-harness.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const argValue = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
const OUT_DIR = resolve(argValue('--out') ?? join(tmpdir(), `purr-settings-shots-${process.pid}`));
const SHOTS = !argv.includes('--no-shots');
const WIDTH = 1600;
const HEIGHT = 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let failures = 0;
let passes = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` :: ${detail}` : ''}`);
  if (ok) passes++;
  else failures++;
};

/* ---------------- the fake model servers ---------------- */

function fakeServer(host, modelIds, ctx) {
  const state = { up: true, sockets: new Set() };
  const server = createServer((req, res) => {
    if (!state.up) { res.writeHead(503); res.end(); return; }
    if (req.url === '/v1/models' || req.url === '/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: modelIds.map((id) => ({ id, object: 'model', owned_by: 'fake', ...(ctx ? { context_length: ctx, context_window: ctx } : {}) })) }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  server.on('connection', (s) => { state.sockets.add(s); s.on('close', () => state.sockets.delete(s)); });
  return new Promise((r) => server.listen(0, host, () => r({ server, state, port: server.address().port, host })));
}

/* ---------------- the app ---------------- */

const electronCmd = createRequire(import.meta.url)('electron');
if (!existsSync(join(ROOT, 'out/main/index.js'))) {
  console.log('FAIL out/main/index.js is missing: run `npm run build` first');
  process.exit(1);
}
const home = createPrivateHome('purr-r83-shots-');
const tracker = createProcessTracker();
process.on('exit', () => { tracker.stopAllSync(); removePrivateHome(home); });

const strata = await fakeServer('127.0.0.1', ['Inkling-2-Mini'], 131072);
const basalt = await fakeServer('127.0.0.2', ['qwen4'], 262144);
const deepseek = await fakeServer('127.0.0.1', ['deepseek-flash', 'deepseek-pro'], 1000000);
const closedPort = await pickFreePort();
const cdpPort = await pickFreePort();
const env = appEnv(home);
env.PURR_TEST_PROBE_PORTS = `11434=${closedPort},1234=${closedPort},8080=${closedPort}`;
env.PURR_TEST_PRESET_URLS = `deepseek=http://127.0.0.1:${deepseek.port}`;
env.PURR_TEST_SETTINGS_REFRESH_MS = '1000';
const closedBase = `http://127.0.0.1:${closedPort}`;
env.PURR_TEST_WIKI_BASE = closedBase;
env.PURR_TEST_GITHUB_SEARCH_BASE = closedBase;
env.PURR_TEST_STACKEXCHANGE_BASE = closedBase;
const appArgs = ['--ozone-platform=headless', `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${join(home, 'user-data')}`];
tracker.spawnTracked(electronCmd, [...appArgs, ROOT], { tag: 'app', env, cwd: ROOT });

async function finish(code) {
  await tracker.stopTracked();
  for (const f of [strata, basalt, deepseek]) { for (const s of f.state.sockets) s.destroy(); f.server.close(); }
  await sleep(300);
  removePrivateHome(home);
  if (SHOTS) console.log(`shots: ${OUT_DIR}`);
  console.log(`\n${passes} passed, ${failures} failed`);
  process.exit(code);
}

let page = null;
for (let i = 0; i < 80 && !page; i++) {
  await sleep(500);
  try {
    const list = await fetch(`http://127.0.0.1:${cdpPort}/json`, { signal: AbortSignal.timeout(400) }).then((r) => r.json());
    page = list.find((t) => t.type === 'page') ?? null;
  } catch { /* starting */ }
}
if (!page) { console.log('FAIL the app did not start'); await finish(1); }

const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('CDP connect failed')); });
let msgId = 0;
const pending = new Map();
ws.onmessage = (ev) => {
  const msg = JSON.parse(ev.data);
  if (!msg.id || !pending.has(msg.id)) return;
  const p = pending.get(msg.id);
  pending.delete(msg.id);
  if (msg.error) p.reject(new Error(JSON.stringify(msg.error)));
  else p.resolve(msg.result);
};
const send = (method, params = {}, timeoutMs = 60000) => new Promise((resolve, reject) => {
  const id = ++msgId;
  pending.set(id, { resolve, reject });
  setTimeout(() => { if (pending.delete(id)) reject(new Error(`CDP timeout: ${method}`)); }, timeoutMs);
  ws.send(JSON.stringify({ id, method, params }));
});
const evalJs = async (expression, timeoutMs = 60000) => {
  const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, timeoutMs);
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? 'page exception');
  return r.result?.value;
};
const waitFor = (expression, timeoutMs = 20000) => evalJs(`(async () => {
  const t0 = performance.now();
  while (performance.now() - t0 < ${timeoutMs}) {
    try { const v = (${expression}); if (v) return v; } catch { /* not yet */ }
    await new Promise((r) => setTimeout(r, 150));
  }
  return null;
})()`, timeoutMs + 10000);

await send('Runtime.enable');
await send('Page.enable');
await send('Emulation.setDeviceMetricsOverride', { width: WIDTH, height: HEIGHT, deviceScaleFactor: 1, mobile: false });
await waitFor(`!!document.querySelector('#composerInput') && !!window.purr`, 30000);

async function capture(name) {
  if (!SHOTS) return;
  await evalJs(`(() => { document.activeElement?.blur?.(); document.querySelectorAll('#toasts > *').forEach((t) => t.remove()); return true; })()`);
  await sleep(500);
  const shot = await send('Page.captureScreenshot', { format: 'png' });
  mkdirSync(OUT_DIR, { recursive: true });
  writeFileSync(join(OUT_DIR, name), Buffer.from(shot.data, 'base64'));
  console.log(`SHOT ${name}`);
}

/* ---------------- the fake world (setup channels) ---------------- */

const GB = 1e9;
const FAKE = `(() => {
  const GB = ${GB};
  const listeners = [];
  const hw = { platform: 'darwin', arch: 'arm64', cpuModel: 'Apple M4 Pro', cpuCores: 14, totalRamMiB: 24576, unifiedMiB: 24576, gpus: [{ vendor: 'apple', name: 'Apple M4 Pro', vramMiB: 0 }], modelsDir: '/tmp/purr-demo/models', freeDiskMiB: 182000, notes: [] };
  const cat = (id, engine, label, size, minRam, extra = {}) => ({ id, engine, label, sizeBytes: size, minVramMiB: 0, minRamMiB: minRam, context: 32768, source: { kind: 'hf', repo: 'demo/' + id, file: id + '.gguf', sha256: '' }, sourceUrl: 'https://example.com', checkedAt: '2026-12-01', ...extra });
  const W = {
    running: true,
    engines: () => [
      { id: 'strata', installed: 'purr', version: '0.2.30', running: W.running, startedByPurr: true, baseUrl: 'http://127.0.0.1:${strata.port}', supported: true },
      { id: 'ollama', installed: 'none', running: false, supported: true },
      { id: 'llamacpp', installed: 'none', running: false, supported: true },
      { id: 'basalt', installed: 'none', running: false, supported: false, unsupportedReason: 'Needs an NVIDIA RTX 50 card' },
      { id: 'vllm', installed: 'none', running: false, supported: false, unsupportedReason: 'Needs an NVIDIA GPU on Linux' },
    ],
    models: [
      { id: 'inkling-2-mini-sq10', engine: 'strata', label: 'Inkling-2-Mini SQ-10', sizeBytes: 11.1 * GB, downloaded: true, custom: false, running: true, removable: false, removeNote: 'Strata keeps its packs' },
      { id: 'qwen36-35b-a3b', engine: 'strata', label: 'Qwen3.6-35B-A3B', sizeBytes: 22.9 * GB, downloaded: true, custom: false, running: false, removable: true },
      { id: 'inkling-2-mini-sq20', engine: 'strata', label: 'Inkling-2-Mini SQ-20', sizeBytes: 19.8 * GB, downloaded: false, custom: false },
    ],
    calls: [],
  };
  const recs = [
    { engine: 'ollama', model: cat('qwen3-8b', 'ollama', 'Qwen3 8B', 5.0 * GB, 8192), fit: 'unified', spareMiB: 12000, reason: 'fits', speed: { low: 35, high: 40, basis: 'estimated', source: 'llama.cpp Metal results' } },
    { engine: 'llamacpp', model: cat('llama31-8b', 'llamacpp', 'Llama 3.1 8B', 4.9 * GB, 8192), fit: 'unified', spareMiB: 12000, reason: 'fits', speed: { low: 35, high: 39, basis: 'estimated', source: 'llama.cpp Metal results' } },
  ];
  const tooLarge = [{ engine: 'strata', model: cat('qwen36-35b-a3b-big', 'strata', 'Qwen3.6-35B-A3B', 22.9 * GB, 32768), reason: 'needs 32 GB memory, this Mac has 24 GB' }];
  const emit = (p) => { for (const l of listeners) l(p); };
  let seq = 0;
  const strataFields = (o) => [
    { key: 'spec', label: 'MTP spec (Strata --set spec=N)', value: o.spec ?? '4' },
    { key: 'context', label: 'Context (--context, e.g. 64k)', value: o.context ?? '32k' },
    { key: 'kv', label: 'KV cache (--kv)', value: o.kv ?? 'int8', options: ['int8', 'fp8', 'fp16'] },
    { key: 'drafting', label: 'Drafter (--drafting)', value: o.drafting ?? 'auto', options: ['auto', 'off'] },
    { key: 'mtp', label: 'MTP layer (--mtp)', value: o.mtp ?? 'on', options: ['on', 'off'] },
  ];
  let overrides = {};
  window.__fake = { W, emit, listeners };
  window.__purrTestSetup = {
    probe: async () => ({ hardware: hw, engines: W.engines() }),
    models: async () => W.models.map((m) => ({ ...m, running: m.running && W.running })),
    recommend: async () => recs,
    tooLarge: async () => tooLarge,
    catalog: async () => [...recs.map((r) => r.model), cat('inkling-2-mini-sq20', 'strata', 'Inkling-2-Mini SQ-20', 19.8 * GB, 20000)],
    optimize: async () => ({ engines: W.running ? [{ id: 'strata', label: 'Strata', running: true, installed: 'purr', managed: true, loadedModel: 'Inkling-2-Mini', findings: overrides.context ? [] : [{ kind: 'small-context', text: 'Context could be larger. 32k now; your memory allows 64k, which helps long coding tasks. Costs about 3 GB more memory.', apply: true }] }] : [] }),
    tuning: async () => ({ engine: 'strata', modelId: 'inkling-2-mini-sq10', line: 'Tuned for Apple M4 Pro: full GPU, MTP 4, 32k context', fields: strataFields(overrides), overridden: Object.keys(overrides).length > 0 }),
    tuningSet: async (req) => { W.calls.push(['tuningSet', req]); overrides = req.overrides ?? {}; return { engine: 'strata', modelId: req.modelId, line: 'Tuned', fields: strataFields(overrides), overridden: !!req.overrides }; },
    applyOptimize: async (req) => { W.calls.push(['applyOptimize', req]); const taskId = 'tune-' + (++seq); window.__fakeTask = taskId; return { applied: true, taskId, summary: 'Full GPU (Metal) · 64k context · MTP 4' }; },
    start: async (req) => { W.calls.push(['start', req]); const taskId = 'start-' + (++seq); window.__fakeTask = taskId; return { taskId }; },
    stop: async (req) => { W.calls.push(['stop', req]); W.running = false; return true; },
    remove: async (req) => { W.calls.push(['remove', req]); W.models = W.models.filter((m) => m.id !== req.modelId); return true; },
    download: async (req) => { W.calls.push(['download', req]); const taskId = 'dl-' + (++seq); return { taskId }; },
    cancel: async () => true,
    install: async (req) => { W.calls.push(['install', req]); const taskId = 'inst-' + (++seq); window.__fakeTask = taskId; return { taskId }; },
    engineLog: async () => ['strata launch --model inkling-2-mini-sq10', 'loading weights 11.1 GB', 'server ready on 127.0.0.1:${strata.port}'],
    pickEngineBinary: async () => ({ picked: false, ok: false, message: '' }),
    // owner 2026-12-17: the models page is per engine (Models for Strata), so
    // the search rows are Strata's
    search: async ({ query }) => ({ rows: /coder/i.test(query) ? [
      { id: 'hf:unsloth/Qwen3-Coder-30B-A3B-GGUF/Qwen3-Coder-30B-A3B-Q4_K_M.gguf', name: 'Qwen3-Coder-30B-A3B', engine: 'strata', source: { kind: 'hf', repo: 'unsloth/Qwen3-Coder-30B-A3B-GGUF', file: 'Qwen3-Coder-30B-A3B-Q4_K_M.gguf', sha256: 'x' }, sizeBytes: 18.6 * GB, fits: 'fits', needsMiB: 20000, reason: 'fits', downloadable: true },
      { id: 'hf:bartowski/Qwen2.5-Coder-14B-Instruct-GGUF/Qwen2.5-Coder-14B-Instruct-Q4_K_M.gguf', name: 'Qwen2.5-Coder-14B-Instruct', engine: 'strata', source: { kind: 'hf', repo: 'bartowski/Qwen2.5-Coder-14B-Instruct-GGUF', file: 'q.gguf', sha256: 'x' }, sizeBytes: 9.0 * GB, fits: 'fits', needsMiB: 10500, reason: 'fits', downloadable: true },
      { id: 'hf:unsloth/Qwen3-Coder-480B-A35B-GGUF/Q2_K.gguf', name: 'Qwen3-Coder-480B-A35B', engine: 'strata', source: { kind: 'hf', repo: 'unsloth/Qwen3-Coder-480B-A35B-GGUF', file: 'Q2_K.gguf', sha256: 'x' }, sizeBytes: 182 * GB, fits: 'too-large', needsMiB: 194560, reason: 'needs about 190 GB', downloadable: true },
    ] : [] }),
    onProgress: (cb) => { listeners.push(cb); return () => {}; },
  };
  return true;
})()`;

/* ---------------- the profile: connections and the managed engine ---------------- */

await evalJs(`(async () => {
  const s = await window.purr.settings.get();
  await window.purr.settings.set({ ...s, setupCompleted: true, managedEngine: { engine: 'strata', modelId: 'inkling-2-mini-sq10' }, endpoints: [
    { id: 'purr:strata', kind: 'openai', baseUrl: 'http://127.0.0.1:${strata.port}', label: 'Strata', detected: 'manual', online: false },
    { id: 'manual:basalt', kind: 'openai', baseUrl: 'http://127.0.0.2:${basalt.port}', label: 'Basalt on AI server', detected: 'manual', online: false },
    { id: 'manual:deepseek', kind: 'openai', baseUrl: 'https://api.deepseek.com', label: 'DeepSeek', detected: 'manual', online: false, preset: 'deepseek', apiKey: 'sk-test-fake-r83' },
  ] });
  return true;
})()`);
await send('Page.reload', {});
await sleep(1500);
await waitFor(`!!document.querySelector('#composerInput') && !!window.purr`, 30000);
await evalJs(FAKE);
// select the Strata model the managed engine serves
await waitFor(`document.querySelector('#modelPillText')?.textContent.length > 2`, 20000);
await evalJs(`(async () => { document.querySelector('#btnReconnect')?.click(); await new Promise((r) => setTimeout(r, 1500)); return true; })()`);

const openSettings = async (section) => {
  await evalJs(`(() => { if (!document.querySelector('#settingsPop').classList.contains('open')) document.querySelector('#btnSettings').click(); document.querySelector('.set-nav-item[data-section="${section}"]').click(); return true; })()`);
  await sleep(700);
};
const click = (sel) => evalJs(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return false; el.click(); return true; })()`);
const text = (sel) => evalJs(`document.querySelector(${JSON.stringify(sel)})?.textContent?.replace(/\\s+/g, ' ').trim() ?? ''`);

try {
  /* ---- AI: main page (owner 2026-12-17: no Now using card) ---- */
  await evalJs(`(() => { const sel = 'Inkling-2-Mini'; return true; })()`);
  await openSettings('ai');
  const ready = await waitFor(`document.querySelector('[data-engine-card="strata"] [data-role="model-in-use"]')`, 20000);
  check('AI: no Now using card, no Change model; the engine card offers Get more models for Strata', !!ready && !(await evalJs(`!!document.querySelector('#aiNowUsing') || !!document.querySelector('#aiChangeModel')`)) && (await text('[data-engine-card="strata"] [data-act="open-models"][data-engine="strata"]')) === 'Get more models for Strata');
  check('AI: the Strata card says Running in its state badge, with Stop and Restart (no switch)', (await text('[data-engine-card="strata"] [data-role="engine-state-badge"]')) === 'Running' && await evalJs(`(() => { const c = document.querySelector('[data-engine-card="strata"]'); return !!c.querySelector('[data-act="engine-stop"]') && !!c.querySelector('[data-act="engine-restart"]') && !c.querySelector('input[data-act="engine-switch"]'); })()`));
  check('AI: the model row order is Use, Edit, Delete', (await evalJs(`[...document.querySelectorAll('[data-model-id="qwen36-35b-a3b"] [data-act]')].map((b) => b.dataset.act).join(',')`)) === 'use-model,model-settings,delete-model', await evalJs(`[...document.querySelectorAll('[data-model-id="qwen36-35b-a3b"] [data-act]')].map((b) => b.dataset.act).join(',')`));
  check('AI: the engine card lists only its installed models', (await evalJs(`[...document.querySelectorAll('[data-engine-card="strata"] [data-role="model-row"]')].map((r) => r.dataset.modelId).join(',')`)) === 'inkling-2-mini-sq10,qwen36-35b-a3b');
  check('AI: Optimize keeps its accent while the engine runs', await evalJs(`!!document.querySelector('[data-engine-card="strata"] [data-act="open-optimize"].soft')`));
  check('AI: the model in use says In use (never Running)', (await text('[data-model-id="inkling-2-mini-sq10"] [data-role="model-in-use"]')) === 'In use');
  check('AI: the tip sits on the Strata card with Apply', /Tip: Context could be larger/.test(await text('[data-engine-card="strata"] #aiTip')));
  check('AI: the cloud section shows Basalt and DeepSeek with Edit, no Use', await evalJs(`(() => { const c = [...document.querySelectorAll('#aiMain [data-conn-card]')]; return c.length === 2 && c.every((x) => x.querySelector('[data-act="edit-conn"]') && !x.querySelector('[data-act="use-model"]')); })()`));
  check('AI: the Close button is visible in the top-right corner', await evalJs(`(() => { const b = document.querySelector('#btnSettingsPopClose').getBoundingClientRect(); const m = document.querySelector('#settingsPop .modal').getBoundingClientRect(); return b.width > 20 && Math.abs(b.right - m.right) < 40 && Math.abs(b.top - m.top) < 40; })()`));
  // owner 2026-12-17: the stop icon wears --bad at rest, the same red the
  // destructive buttons wear
  const stopRed = await evalJs(`(() => {
    const b = document.querySelector('[data-act="engine-stop"]');
    if (!b) return null;
    const probe = document.createElement('span');
    document.body.appendChild(probe);
    probe.style.color = 'var(--bad)';
    const want = getComputedStyle(probe).color;
    probe.remove();
    return getComputedStyle(b).color === want;
  })()`);
  check('AI: the engine stop icon wears the bad red at rest', stopRed === true, String(stopRed));
  await capture('01-ai-now-using.png');

  /* ---- Memory/inline delete confirm on a model ---- */
  await click('[data-act="delete-model"][data-model="qwen36-35b-a3b"]');
  await sleep(200);
  check('AI: delete a model asks inline (Delete / Keep)', /Delete Qwen3.6-35B-A3B \(22\.9 GB\) from disk\?/.test(await text('[data-role="model-delete-confirm"]')));
  await click('[data-act="delete-model-no"]');

  /* ---- Use: loading on the model row ---- */
  await click('[data-act="use-model"][data-model="qwen36-35b-a3b"]');
  await waitFor(`window.__fakeTask`, 5000);
  await evalJs(`(() => { const id = window.__fakeTask; window.__fake.emit({ taskId: id, kind: 'start-engine', phase: 'start', stage: 'Loading the model into memory', percent: 40 }); return true; })()`);
  await sleep(600);
  check('Use: the model row shows the loading bar with percent and seconds', /Loading into memory · 40% · \d+ s/.test(await text('[data-model-id="qwen36-35b-a3b"] [data-role="model-loading"]')), await text('[data-model-id="qwen36-35b-a3b"]'));
  await capture('02-ai-use-loading.png');
  await evalJs(`(() => { window.__fake.emit({ taskId: window.__fakeTask, kind: 'start-engine', phase: 'done', message: 'Strata ready; warm-up 18 tok/s' }); return true; })()`);
  await sleep(1200);

  /* ---- engine off ---- */
  strata.state.up = false;
  for (const s of strata.state.sockets) s.destroy();
  await click('[data-engine-card="strata"] [data-act="engine-stop"]');
  const off = await waitFor(`/^Off/.test(document.querySelector('[data-engine-card="strata"] [data-role="engine-line"]')?.textContent ?? '')`, 15000);
  check('Engine off: the Strata card says Off and its model Selected', !!off && (await text('[data-model-id="inkling-2-mini-sq10"] [data-role="model-in-use"]')) === 'Selected');
  check('Engine off: the state badge says Stopped and Start is offered', (await text('[data-engine-card="strata"] [data-role="engine-state-badge"]')) === 'Stopped' && await evalJs(`!!document.querySelector('[data-engine-card="strata"] [data-act="engine-start"]')`));
  check('Engine off: Optimize is a plain button (no accent) while the engine is off', await evalJs(`(() => { const b = document.querySelector('[data-engine-card="strata"] [data-act="open-optimize"]'); return !!b && !b.classList.contains('soft'); })()`));
  await capture('03-ai-engine-off.png');

  /* ---- chat: engine off card ---- */
  await click('#btnSettingsPopClose');
  await sleep(400);
  check('Close button closes the settings', !(await evalJs(`document.querySelector('#settingsPop').classList.contains('open')`)));
  const card = await waitFor(`document.querySelector('[data-role="engine-off-card"]')`, 10000);
  check('Chat: the engine-off card shows "Strata is off" with Start Strata', !!card && (await text('[data-role="engine-off-title"]')) === 'Strata is off' && /Start Strata/.test(await text('[data-role="engine-off-start"]')));
  check('Chat: "Or use a model that is ready now" lists only answering models', await evalJs(`(() => { const a = [...document.querySelectorAll('[data-role="engine-off-alt"]')].map((b) => b.textContent); return a.length >= 1 && a.every((t) => !/Inkling/.test(t)); })()`), await evalJs(`[...document.querySelectorAll('[data-role="engine-off-alt"]')].map((b) => b.textContent).join(' | ')`));
  check('Chat: the composer hint and model pill say off', /Start Strata or pick a model above/.test(await evalJs(`document.querySelector('#composerInput').placeholder`)) && /· off$/.test(await text('#composerModel')));
  await capture('10-chat-engine-off.png');

  /* ---- chat: Start from the card, then the banner states ---- */
  await click('[data-role="engine-off-start"]');
  await waitFor(`window.__fakeTask && window.__fakeTask.startsWith('start-')`, 5000);
  await sleep(300);
  await capture('11-chat-engine-off-starting.png');
  check('Chat: Start shows its progress inside the card', /Starting the server|Loading/.test(await text('[data-role="engine-off-progress"]')));
  // the boot banner: a start that did not come from the chat card (the engine card's Start)
  await evalJs(`(() => { window.__fake.emit({ taskId: window.__fakeTask, kind: 'start-engine', phase: 'error', reason: 'x' }); return true; })()`);
  await sleep(500);
  await openSettings('ai');
  await waitFor(`document.querySelector('[data-engine-card="strata"] [data-act="engine-start"]')`, 8000);
  await click('[data-engine-card="strata"] [data-act="engine-start"]');
  await waitFor(`window.__fakeTask`, 5000);
  await click('#btnSettingsPopClose');
  await sleep(400);
  check('Chat: the opening banner says Starting Strata...', (await text('[data-role="chat-boot-title"]')) === 'Starting Strata...');
  check('Chat: the composer hint says sent when ready', /sent when the model is ready/.test(await evalJs(`document.querySelector('#composerInput').placeholder`)));
  await capture('12-chat-starting.png');
  await evalJs(`(() => { window.__fake.emit({ taskId: window.__fakeTask, kind: 'start-engine', phase: 'start', stage: 'Loading the model into memory', percent: 55 }); return true; })()`);
  await sleep(700);
  check('Chat: the banner says Loading <model> into memory... 55%', /Loading .* into memory\.\.\. 55%/.test(await text('[data-role="chat-boot-title"]')), await text('[data-role="chat-boot-title"]'));
  check('Chat: the composer model pill says loading 55%', /loading 55%$/.test(await text('#composerModel')), await text('#composerModel'));
  await capture('13-chat-loading.png');
  strata.state.up = true;
  await evalJs(`(() => { window.__fake.W.running = true; window.__fake.emit({ taskId: window.__fakeTask, kind: 'start-engine', phase: 'done', message: 'warm-up 18 tok/s' }); return true; })()`);
  const readyLine = await waitFor(`document.querySelector('[data-role="chat-ready"]')?.textContent`, 10000);
  check('Chat: the green ready line names model and engine', /is ready on Strata\. Ask anything\./.test(readyLine ?? ''), readyLine ?? '');
  check('Chat: the composer model pill says ready', /· ready$/.test(await text('#composerModel')), await text('#composerModel'));
  await capture('14-chat-ready.png');

  /* ---- Models for Strata + search (owner 2026-12-17: engine-specific) ---- */
  await openSettings('ai');
  await waitFor(`document.querySelector('[data-engine-card="strata"] [data-act="open-models"]')`, 8000);
  await click('[data-engine-card="strata"] [data-act="open-models"]');
  await waitFor(`document.querySelector('#aiStoreList')`, 5000);
  check('Models for Strata: the title names the engine and a Back button leads back', (await text('#aiPage .st-page-title')) === 'Models for Strata' && await evalJs(`!!document.querySelector('#aiPage .st-back[data-act="back"]')`));
  check('Models for Strata: local installed first, then downloads; no servers or cloud', await evalJs(`(() => { const k = [...document.querySelectorAll('[data-store-row]')].map((r) => r.dataset.storeRow.split(':')[0]); const first = (p) => k.indexOf(p); return k.length >= 2 && first('local') === 0 && first('dl') > first('local') && first('remote') === -1; })()`), await evalJs(`[...document.querySelectorAll('[data-store-row]')].map((r) => r.dataset.storeRow).join(',')`));
  await capture('04-ai-change-model.png');
  await evalJs(`(() => { const i = document.querySelector('#aiModelSearch'); i.value = 'qwen coder'; i.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
  const rows = await waitFor(`document.querySelectorAll('[data-search-row]').length >= 3`, 8000);
  check('Models for Strata: the search shows fit (Fits your Mac / Too large for 24 GB) and Download', !!rows && /Fits your Mac/.test(await text('#aiStoreList')) && /Too large for 24 GB/.test(await text('#aiStoreList')));
  await capture('05-ai-change-model-search.png');

  /* ---- Add an engine ---- */
  await click('[data-act="back"]');
  await sleep(300);
  await click('#aiAddEngine');
  await sleep(500);
  check('Add an engine: the hardware line is read from the machine', /Your Mac: Apple M4 Pro · 24 GB memory \(read from this computer\)/.test(await text('#aiPage .st-sub')));
  check('Add an engine: the Recommended card and the other options (Too large, Not for this Mac)', /Recommended for your Mac/.test(await text('#aiRecommended')) && /Too large/.test(await text('#aiPage')) && /Not for this Mac/.test(await text('#aiPage')));
  await capture('06-ai-add-engine.png');
  await click('#aiInstallRec');
  await waitFor(`window.__fakeTask && window.__fakeTask.startsWith('inst-')`, 5000);
  await evalJs(`(() => { window.__fake.emit({ taskId: window.__fakeTask, kind: 'install-engine', phase: 'download', stage: 'Downloading Ollama', bytesDone: 2.6e9, bytesTotal: 5e9, bytesSi: true, logLine: '09:21:04  Checking free space: 182 GB free, needs 5.2 GB\\n09:21:04  Connecting to registry.ollama.ai' }); return true; })()`);
  await sleep(1200);
  check('Add an engine: the install shows Step 1 of 3, bar, figures, Cancel and Details', /Step 1 of 3/.test(await text('#aiInstall')) && await evalJs(`!!document.querySelector('#aiInstall details[open] [data-role="task-log"]') && !!document.querySelector('#aiInstall [data-act="task-cancel"]')`));
  await capture('07-ai-install-progress.png');
  await evalJs(`(() => { window.__fake.emit({ taskId: window.__fakeTask, kind: 'install-engine', phase: 'cancelled' }); return true; })()`);
  await sleep(500);
  await click('[data-act="back"]');
  await sleep(300);

  /* ---- Optimize ---- */
  await click('[data-act="open-optimize"][data-engine="strata"]');
  await waitFor(`document.querySelector('#aiAutoTune')`, 8000);
  check('Optimize: Auto-tune for my hardware and the findings with Apply', /Auto-tune for my hardware/.test(await text('#aiAutoTune')) && !!(await evalJs(`document.querySelector('[data-finding="small-context"] [data-act="apply-optimize"]')`)));
  await capture('08-ai-optimize.png');
  await click('#aiAutoTune [data-act="auto-tune"]');
  await waitFor(`window.__fakeTask && window.__fakeTask.startsWith('tune-')`, 5000);
  await sleep(300);
  await evalJs(`(() => { window.__fake.emit({ taskId: window.__fakeTask, kind: 'start-engine', phase: 'done', message: 'warm-up 21 tok/s' }); return true; })()`);
  const tuned = await waitFor(`document.querySelector('#aiAutoTune')?.getAttribute('data-state') === 'done'`, 8000);
  check('Optimize: Auto-tune ends with "Tuned for your Mac", the measured speed and Tune again', !!tuned && /measured 21 tok\/s after tuning \(was 18\)/.test(await text('#aiAutoTune')) && /Tune again/.test(await text('#aiAutoTune')), await text('#aiAutoTune'));
  await click('[data-act="back"]');
  await sleep(300);

  /* ---- engine Settings (owner 2026-12-17: only the engine's own settings) ---- */
  await click('[data-act="open-config"][data-engine="strata"]');
  await waitFor(`document.querySelector('[data-cfg-row="port"]')`, 8000);
  check('Settings: the engine page has Model to start, Server address and the two switches, no launch settings',
    !!(await evalJs(`document.querySelector('#aiDefaultModel') && document.querySelector('[data-cfg-row="port"]') && document.querySelector('#aiCfgAutostart') && document.querySelector('#setupKeepRunning') && document.querySelector('#aiCfgAdvanced')`))
      && !(await evalJs(`!!document.querySelector('#aiPage [data-cfg-row="context"], #aiPage [data-cfg-row="spec"], #aiCfgText')`)));
  // owner 2026-12-17: the last native selects are gone; every choice is the
  // dropdown component, whose menu is themed like the app (no OS popup)
  const ddState = await evalJs(`(() => ({ tag: document.querySelector('#aiDefaultModel')?.tagName, natives: document.querySelectorAll('#settingsPop select, #aiPage select').length }))()`);
  check('Settings: no native select left, the default model is the dropdown component', ddState.tag === 'DIV' && ddState.natives === 0, JSON.stringify(ddState));
  await click('#aiDefaultModel .dd-btn');
  await sleep(200);
  const ddMenu = await evalJs(`(() => {
    const btn = document.querySelector('#aiDefaultModel .dd-btn');
    const menu = document.getElementById(btn.getAttribute('aria-controls'));
    return { open: btn.getAttribute('aria-expanded'), first: menu?.querySelector('.mm-item')?.textContent ?? '' };
  })()`);
  check('Settings: the dropdown opens with its options in the app theme', ddMenu.open === 'true' && /The last one used/.test(ddMenu.first), JSON.stringify(ddMenu));
  await evalJs(`(() => { document.querySelector('#aiDefaultModel .dd-btn').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); return true; })()`);
  await sleep(150);
  check('Settings: Escape closes the dropdown again', (await evalJs(`document.querySelector('#aiDefaultModel .dd-btn').getAttribute('aria-expanded')`)) === 'false');
  await capture('09-ai-engine-settings.png');
  await click('[data-act="back"]');
  await sleep(300);

  /* ---- a model's own launch settings, inline under Edit on its row ---- */
  await click('[data-model-id="inkling-2-mini-sq10"] [data-act="model-settings"]');
  const runRow = await waitFor(`document.querySelector('[data-run-for="inkling-2-mini-sq10"] [data-cfg-row="context"]')`, 8000);
  check('Model settings: Edit opens the launch settings (context, MTP, KV) and the model settings under the row',
    !!runRow && await evalJs(`!!document.querySelector('[data-run-for="inkling-2-mini-sq10"] [data-cfg-row="spec"]') && !!document.querySelector('[data-run-for="inkling-2-mini-sq10"] [data-cfg-row="kv"]') && !!document.querySelector('[data-role="engine-model-editor"] [data-role="model-editor"]')`)
      && (await evalJs(`document.querySelector('[data-model-id="inkling-2-mini-sq10"] [data-act="model-settings"]')?.getAttribute('aria-expanded')`)) === 'true',
    await text('[data-model-id="inkling-2-mini-sq10"] + .st-model-editor [data-role="model-run"]'));
  await capture('09b-ai-model-settings.png');
  await evalJs(`(() => { const i = document.querySelector('[data-run-for="inkling-2-mini-sq10"] [data-cfg-key="context"]'); i.value = '64k'; i.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
  await click('[data-act="cfg-save"][data-model="inkling-2-mini-sq10"]');
  await sleep(500);
  check('Model settings: Save saves the model\'s override', await evalJs(`window.__fake.W.calls.some((c) => c[0] === 'tuningSet' && c[1].modelId === 'inkling-2-mini-sq10' && c[1].overrides && c[1].overrides.context === '64k')`));
  await click('[data-model-id="inkling-2-mini-sq10"] [data-act="model-settings"]');
  await sleep(300);

  /* ---- AI > Advanced: a download by name ---- */
  await evalJs(`(() => { document.querySelector('#aiAdvanced').open = true; return true; })()`);
  await sleep(300);
  const customRes = await evalJs(`(async () => {
    const sel = document.querySelector('#setupCustomKind');
    sel.value = 'ollama';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    const tag = document.querySelector('#setupCustomTag');
    tag.value = 'purr-test:1b';
    tag.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('#setupCustomGo').click();
    await new Promise((r) => setTimeout(r, 500));
    return { calls: JSON.stringify(window.__fake.W.calls.filter((c) => c[0] === 'download')), card: document.querySelector('[data-task-card]')?.getAttribute('data-task-name') ?? '', toasts: document.querySelector('#toasts').textContent };
  })()`);
  check('AI > Advanced: a download by Ollama tag starts the task and shows its card', /purr-test:1b/.test(customRes.calls) && /purr-test:1b/.test(customRes.card), JSON.stringify(customRes));
  await evalJs(`(() => { document.querySelector('#aiAdvanced').open = false; return true; })()`);

  /* ---- Add a provider ---- */
  await click('#aiAddProvider');
  await sleep(300);
  await click('[data-tile="cloud-deepseek"]');
  await sleep(200);
  check('Add a provider: five tiles and the key field of the picked one', (await evalJs(`document.querySelectorAll('#connWizardBody .st-tile').length`)) === 5 && /DeepSeek API key/.test(await text('#connWizardBody')));
  // owner 2026-12-17: every logo mark fills its tile slot like the others (the
  // OpenAI path used to sit in a box twice its size, rendering half as big)
  const logoInk = await evalJs(`(() => {
    const out = {};
    for (const tile of document.querySelectorAll('#connWizardBody .st-tile')) {
      const svg = tile.querySelector('.st-tile-logo svg');
      if (!svg) continue;
      const vb = svg.viewBox.baseVal;
      const boxes = [...svg.querySelectorAll('path, circle, rect, ellipse, polygon')].map((n) => n.getBBox());
      if (boxes.length === 0 || vb.width === 0) continue;
      const w = Math.max(...boxes.map((b) => b.x + b.width)) - Math.min(...boxes.map((b) => b.x));
      const h = Math.max(...boxes.map((b) => b.y + b.height)) - Math.min(...boxes.map((b) => b.y));
      // the mark must fill at least one axis of its box: a mark sitting in a
      // box twice its size (the OpenAI one before the fix) fills neither
      out[tile.getAttribute('data-tile')] = Number(Math.max(w / vb.width, h / vb.height).toFixed(2));
    }
    return out;
  })()`);
  // the "Other server" ellipsis glyph is small by design, not by a box bug
  delete logoInk.server;
  check('Add a provider: every logo mark fills its box like the others', Object.keys(logoInk).length >= 4 && Object.values(logoInk).every((r) => r > 0.9), JSON.stringify(logoInk));
  await evalJs(`(() => { const k = document.querySelector('#cwKey'); k.value = 'sk-test-fake-2'; k.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  const works = await waitFor(`/Key works/.test(document.querySelector('#cwTestLine')?.textContent ?? '')`, 10000);
  check('Add a provider: "Key works · N models available" after the key', !!works, await text('#cwTestLine'));
  check('Add a provider: the button says Save and use <model>', /^Save and use /.test(await text('#cwSave')), await text('#cwSave'));
  await capture('15-ai-add-provider.png');
  await click('[data-role="cw-cancel"]');
  await sleep(300);

  /* ---- Agent ---- */
  await openSettings('agent');
  // owner 2026-12-17: the Recommended/Careful/Fast preset chips were removed;
  // the three-way permission choice stays (positive control: the same query
  // finds the perm buttons, and a preset sample would be caught by the second)
  const agentPanel = await evalJs(`(() => {
    const p = document.querySelector('[data-section-panel="agent"]');
    const sample = document.createElement('button');
    sample.className = 'st-preset';
    p.appendChild(sample);
    const sampleCaught = p.querySelectorAll('.st-preset').length > 0;
    sample.remove();
    return { perms: p.querySelectorAll('[data-perm]').length, presets: p.querySelectorAll('.st-preset').length, sampleCaught };
  })()`);
  check('Agent: the three-way permission choice stays and the removed presets are gone',
    agentPanel.perms === 3 && agentPanel.presets === 0 && agentPanel.sampleCaught === true,
    JSON.stringify(agentPanel));
  check('Agent: Computer access is a switch and on by default', await evalJs(`document.querySelector('#setComputerAccess').classList.contains('st-switch') && document.querySelector('#setComputerAccess').checked`));
  await capture('16-agent.png');
  await evalJs(`(() => { document.querySelector('#agentAdvanced').open = true; return true; })()`);
  await capture('16b-agent-advanced.png');

  /* ---- Memory ---- */
  await evalJs(`(async () => { await window.purr.memory.add({ fact: 'Prefers answers in Romanian' }); await window.purr.memory.add({ fact: 'Cares about PC resources: keep answers light on CPU and memory' }); return true; })()`);
  await click('#btnSettingsPopClose');
  await sleep(300);
  await openSettings('memory');
  await click('[data-section-panel="memory"] [data-role="mem-remove"]');
  await sleep(200);
  check('Memory: delete asks inline (Delete this fact? Delete / Keep)', /Delete this fact\?/.test(await text('[data-role="mem-confirm"]')));
  await click('[data-role="mem-confirm-no"]');
  await sleep(200);
  check('Memory: Keep leaves the fact', (await evalJs(`document.querySelectorAll('#settingsMemory [data-fact]').length`)) === 2);

  /* ---- Memory search ---- */
  await evalJs(`(async () => { await window.purr.memory.add({ fact: 'Îmi place vară caldă' }); return true; })()`);
  await click('#btnSettingsPopClose');
  await sleep(300);
  await openSettings('memory');
  const setMemQuery = async (q) => {
    await evalJs(`(() => { const s = document.querySelector('#memSearch'); s.value = ${JSON.stringify(q)}; s.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
    await sleep(150);
  };
  const memRows = () => evalJs(`[...document.querySelectorAll('#settingsMemory [data-fact] .ep-name')].map((n) => n.textContent)`);
  await setMemQuery('romania');
  const romRows = await memRows();
  check('Memory: search narrows the list to the matching facts', romRows.length === 1 && /Romanian/.test(romRows[0] ?? ''), JSON.stringify(romRows));
  check('Memory: the count says how many of how many while searching', /1 of 3 facts/.test(await text('#memCount')), await text('#memCount'));
  await setMemQuery('vara');
  const varRows = await memRows();
  check('Memory: search folds diacritics, so "vara" finds "vară"', varRows.length === 1 && /vară/.test(varRows[0] ?? ''), JSON.stringify(varRows));
  await setMemQuery('zzz-no-match');
  check('Memory: a search with no match says so and lists nothing', (await memRows()).length === 0 && /No facts match/.test(await text('#settingsMemory')), await text('#settingsMemory'));
  await setMemQuery('');
  check('Memory: clearing the search brings every fact back', (await memRows()).length === 3, JSON.stringify(await memRows()));
  await capture('17-memory.png');

  /* ---- Skills ---- */
  await evalJs(`(async () => { try { await window.purr.skills.create({ name: 'pdf-reports', description: 'Turns tables and notes into a clean PDF report.', body: '# PDF reports' }); } catch {} return true; })()`);
  await click('#btnSettingsPopClose');
  await sleep(300);
  await openSettings('skills');
  await sleep(500);
  await click('[data-skill="pdf-reports"] [data-role="skill-remove"]');
  await sleep(200);
  check('Skills: delete asks inline (Delete its folder? Remove / Keep)', /Delete its folder\?/.test(await text('[data-role="skill-confirm"]')));
  await click('[data-role="skill-confirm-no"]');
  await capture('18-skills.png');

  /* ---- MCP ---- */
  await openSettings('mcp');
  await capture('19-mcp.png');

  /* ---- About ---- */
  await openSettings('about');
  check('About: login switch, theme choice, restore defaults', !!(await evalJs(`document.querySelector('#setOpenAtLogin') && document.querySelector('#themeSystem') && document.querySelector('#btnSettingsDefaultsAsk')`)));
  await click('#btnSettingsDefaultsAsk');
  check('About: Restore defaults confirms inline', /Reset all settings\?/.test(await text('#restoreDefaultsAsk')));
  await click('#btnSettingsDefaultsCancel');
  await capture('20-about.png');

  /* ---- light theme ---- */
  await click('#themeLight');
  await openSettings('ai');
  await sleep(500);
  await capture('21-ai-light.png');
  await click('#themeDark');

  /* ---- Esc closes ---- */
  await evalJs(`(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); return true; })()`);
  await sleep(200);
  check('Esc closes the settings', !(await evalJs(`document.querySelector('#settingsPop').classList.contains('open')`)));
} catch (e) {
  check('the scripted run', false, e instanceof Error ? e.message : String(e));
}

await finish(failures ? 1 : 0);
