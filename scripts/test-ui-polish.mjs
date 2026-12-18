#!/usr/bin/env node
// Interaction + layout tests for package 49 (ui-polish, README row 49).
//
// Same pattern as scripts/test-sidebar-width.mjs: the built app (out/) runs
// under an ISOLATED HOME and --user-data-dir, driven over CDP; the test
// process is named 'electron', so nothing of the owner's running app is
// touched and the real ~/.config/purr profile is never read or written.
// The engine probes are mapped onto dead ports (PURR_TEST_PROBE_PORTS), so
// the app starts with no engine online - the row's offline state - and the
// fakes below are only reached through the endpoints the test adds.
//
// What it proves, per part of the row:
//   1/2  the empty picker offers Add connection + Set up an engine, the
//        offline send answers 'No model connected' with both buttons, and a
//        trailing /v1 is stripped on save (unit + wizard flow);
//   3/5  the connection card: dot + name, one muted status line with the
//        context string, pencil + trash only, no URL/Copy/Models, the card
//        click expands the models list;
//   4    the trash confirmation modal with the row's exact sentence, Cancel
//        keeps, Delete removes (connection; the same modal serves skills,
//        MCP and memory);
//   5    the wizard: 7 tiles, Test answers the row's exact strings, Save
//        enabled once the test passed, 'Key rejected' opens the key row and
//        disables Save;
//   6    the agent help texts, the '?' examples, the three presets + Custom,
//        automatic context planning and no manual step limit;
//   7    telemetry: loopback keeps the VRAM block, a remote connection shows
//        the server-reported fields under 'Server'; the pulse hides when
//        nothing is connected; 'Retry connection';
//   8/14 the sidebar: fixed 288px (a persisted leftPanelWidth is ignored),
//        no resize handle, the menu button only below the breakpoint, the
//        New session button one line with the ellipsis + full title;
//   9    New session reuses the current empty session, empty non-active
//        sessions leave the list;
//   10/12 the editor: no title line, no Wrap button, flat tabs (active =
//        editor bg + accent top line), breadcrumb, wrap automatic (off for a
//        minified line > 2000 chars), Alt+Z toggles;
//   11   no accent bars on the active session/group; the selected project
//        header tinted --accent-soft with --accent text, both themes;
//   13   the chat dock: right of the editor, ~420px default, resizable
//        360-600 by the divider, persisted (chatDockWidth), the composer
//        never overflows its column.
//
// Usage: npm run build && node scripts/test-ui-polish.mjs
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir, networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerHooks } from 'node:module';
import { pickFreePort } from './runtime-harness.mjs';

// the .ts resolution hook (the test-guards.mjs pattern): settings.ts imports
// its siblings without an extension, which Node only resolves through a hook
registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (e) {
      if (typeof specifier === 'string' && specifier.startsWith('.') && !/\.(ts|mjs|cjs|js|json)$/.test(specifier)) {
        try {
          return nextResolve(specifier + '.ts', context);
        } catch { /* let the original error propagate */ }
      }
      throw e;
    }
  },
});

const scriptDir = fileURLToPath(new URL('.', import.meta.url));
const root = join(scriptDir, '..');
let passed = 0;
let failed = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' :: ' + detail : ''}`);
  if (ok) passed++;
  else failed++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const fail = (msg) => {
  console.log(`\n${passed} passed, ${failed} failed`);
  console.log(msg);
  process.exit(1);
};

/* ---------------- unit checks: the shared settings helpers ---------------- */

const settingsMod = await import('../src/shared/settings.ts');
const { stripTrailingV1, normalizeSettings, DEFAULT_SETTINGS } = settingsMod;

// on main the row 49 helpers do not exist yet: the unit checks report a
// failure each ("missing on this tree") instead of crashing the suite before
// the app-level checks run
const unitCheck = (name, fn) => {
  try {
    const { ok, detail } = fn();
    check(name, ok, detail);
  } catch (e) {
    check(name, false, `the helper is missing on this tree: ${String(e?.message ?? e).slice(0, 100)}`);
  }
};

unitCheck('49/5 (review 1): the running local engines are checked first - marked and the first one preselected', () => {
  const { runningWizardTiles } = settingsMod;
  const tiles = ['ollama', 'lmstudio', 'llamacpp', 'vllm', 'strata', 'basalt', 'other'];
  const none = runningWizardTiles(tiles, [{ id: 'auto-ollama', online: false }, { id: 'manual:x', online: true }]);
  const lm = runningWizardTiles(tiles, [{ id: 'auto-ollama', online: false }, { id: 'auto-openai', online: true }]);
  const both = runningWizardTiles(tiles, [{ id: 'auto-openai-8080', online: true }, { id: 'auto-ollama-env', online: true }]);
  return {
    ok: typeof runningWizardTiles === 'function' && none.length === 0 && JSON.stringify(lm) === '["lmstudio"]'
      && JSON.stringify(both) === '["ollama","llamacpp","strata"]',
    detail: JSON.stringify({ none, lm, both }),
  };
});
unitCheck('49/2: stripTrailingV1 strips a trailing /v1', () => ({ ok: stripTrailingV1('http://host:123/v1') === 'http://host:123', detail: String(stripTrailingV1('http://host:123/v1')) }));
unitCheck('49/2: stripTrailingV1 strips /v1/ too', () => ({ ok: stripTrailingV1('http://host:123/v1/') === 'http://host:123', detail: String(stripTrailingV1('http://host:123/v1/')) }));
unitCheck('49/2: stripTrailingV1 is case-insensitive', () => ({ ok: stripTrailingV1('http://host:123/V1') === 'http://host:123', detail: String(stripTrailingV1('http://host:123/V1')) }));
unitCheck('49/2: stripTrailingV1 leaves /v1x and inner /v1 alone', () => ({
  ok: stripTrailingV1('http://host/v1x') === 'http://host/v1x' && stripTrailingV1('http://host/v1/models') === 'http://host/v1/models',
  detail: String(stripTrailingV1('http://host/v1/models')),
}));
unitCheck('49/13: chatDockWidth 900 normalizes to 600', () => ({ ok: normalizeSettings({ ...DEFAULT_SETTINGS, chatDockWidth: 900 }).chatDockWidth === 600, detail: String(normalizeSettings({ ...DEFAULT_SETTINGS, chatDockWidth: 900 }).chatDockWidth) }));
unitCheck('49/13: chatDockWidth 100 normalizes to 360', () => ({ ok: normalizeSettings({ ...DEFAULT_SETTINGS, chatDockWidth: 100 }).chatDockWidth === 360, detail: String(normalizeSettings({ ...DEFAULT_SETTINGS, chatDockWidth: 100 }).chatDockWidth) }));
unitCheck('49/13: chatDockWidth 420 is kept', () => ({ ok: normalizeSettings({ ...DEFAULT_SETTINGS, chatDockWidth: 420 }).chatDockWidth === 420, detail: String(normalizeSettings({ ...DEFAULT_SETTINGS, chatDockWidth: 420 }).chatDockWidth) }));
unitCheck('49/13: chatDockWidth null / garbage normalizes to null', () => ({
  ok: normalizeSettings({ ...DEFAULT_SETTINGS, chatDockWidth: null }).chatDockWidth === null
    && normalizeSettings({ ...DEFAULT_SETTINGS, chatDockWidth: 'abc' }).chatDockWidth === null
    && normalizeSettings({ ...DEFAULT_SETTINGS, chatDockWidth: Number.NaN }).chatDockWidth === null,
  detail: JSON.stringify([normalizeSettings({ ...DEFAULT_SETTINGS, chatDockWidth: 'abc' }).chatDockWidth]),
}));

/* ---------------- the fake OpenAI-compatible servers ---------------- */

const GOOD_KEY = 'ui-polish-good-key';
const json = (res, code, body) => {
  res.writeHead(code, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};
const fake = createServer((req, res) => {
  const p = new URL(req.url ?? '/', 'http://ui-polish.local').pathname;
  if (p === '/loop/v1/models') return json(res, 200, { data: [{ id: 'ui-polish-model', context_length: 262144 }] });
  if (p === '/keyed/v1/models') {
    const auth = req.headers.authorization ?? '';
    if (auth === `Bearer ${GOOD_KEY}`) return json(res, 200, { data: [{ id: 'ui-polish-keyed' }] });
    return json(res, 401, { error: { message: 'invalid api key' } });
  }
  if (p === '/remote/v1/models') return json(res, 200, { data: [{ id: 'ui-polish-remote' }] });
  if (p === '/remote/health') return json(res, 200, { model: 'ui-polish-remote', max_context: 131072, loaded: true });
  if (p === '/remote/props') return json(res, 200, { n_ctx: 131072 });
  return json(res, 404, { error: 'not found' });
});
await new Promise((r) => fake.listen(0, '0.0.0.0', r));
const fakePort = fake.address().port;

function lanIp() {
  for (const list of Object.values(networkInterfaces())) {
    for (const i of list ?? []) if (i.family === 'IPv4' && !i.internal) return i.address;
  }
  return '0.0.0.0';
}
const REMOTE_HOST = lanIp();
const LOOP_URL = `http://127.0.0.1:${fakePort}/loop/v1`;
const KEYED_URL = `http://127.0.0.1:${fakePort}/keyed/v1`;
const REMOTE_URL = `http://${REMOTE_HOST}:${fakePort}/remote/v1`;

/* ---------------- the temp folders ---------------- */

const home = mkdtempSync(join(tmpdir(), 'purr-ui-polish-'));
const work = mkdtempSync(join(tmpdir(), 'purr-ui-polish-work-'));
mkdirSync(join(work, 'src/layouts'), { recursive: true });
writeFileSync(join(work, 'plain.txt'), 'line one\nline two\n');
writeFileSync(join(work, 'minified.js'), 'x'.repeat(2500) + '\ny\n');
writeFileSync(join(work, 'src/layouts/Base.astro'), '<html><body>base</body></html>\n');
const longProjectDir = mkdtempSync(join(tmpdir(), 'purr-ui-polish-proj-'));
const LONG_PROJECT = join(longProjectDir, 'ui-polish-a-very-long-project-name-for-the-ellipsis-check-0123456789');
mkdirSync(LONG_PROJECT, { recursive: true });

/* ---------------- CDP (the test-sidebar-width pattern) ---------------- */

const deadProbePorts = await Promise.all([pickFreePort(), pickFreePort(), pickFreePort()]);
const PROBE_PORTS_ENV = `11434=${deadProbePorts[0]},1234=${deadProbePorts[1]},8080=${deadProbePorts[2]}`;
const DEAD_ENDPOINT_PORT = deadProbePorts[0];

if (!existsSync(join(root, 'out/renderer/index.html'))) fail('ui-polish: the app is built (run npm run build first): ' + join(root, 'out/renderer/index.html'));

let ws = null;
let msgId = 0;
const pending = new Map();

function connectCdp(wsUrl) {
  return new Promise((resolve, reject) => {
    ws = new WebSocket(wsUrl);
    ws.onmessage = (ev) => {
      const m = JSON.parse(typeof ev.data === 'string' ? ev.data : ev.data.toString());
      if (m.id && pending.has(m.id)) {
        const { res, rej } = pending.get(m.id);
        pending.delete(m.id);
        if (m.error) rej(new Error(JSON.stringify(m.error)));
        else res(m.result);
      }
    };
    ws.onerror = () => reject(new Error('CDP websocket error'));
    ws.onopen = () => resolve();
  });
}

async function evalJs(expression) {
  const id = ++msgId;
  const p = new Promise((res, rej) => pending.set(id, { res, rej }));
  ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }));
  const r = await p;
  if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails.exception?.description ?? r.exceptionDetails).slice(0, 300));
  return r.result.value;
}

async function sendCdp(method, params = {}) {
  const id = ++msgId;
  const p = new Promise((res, rej) => pending.set(id, { res, rej }));
  ws.send(JSON.stringify({ id, method, params }));
  const r = await p;
  if (r.error) throw new Error(JSON.stringify(r.error));
  return r.result;
}

async function waitForCdp(port) {
  for (let i = 0; i < 60; i++) {
    try {
      const l = await fetch(`http://127.0.0.1:${port}/json`, { signal: AbortSignal.timeout(500) }).then((r) => r.json());
      const page = l.find((t) => t.type === 'page');
      if (page) return page.webSocketDebuggerUrl;
    } catch { /* still booting */ }
    await sleep(500);
  }
  return null;
}

async function waitBooted() {
  for (let i = 0; i < 60; i++) {
    try {
      if (await evalJs('!!(window.purr && window.purr.settings && window.purr.settings.get)')) return true;
    } catch { /* renderer still loading */ }
    await sleep(250);
  }
  return false;
}

// location.reload() destroys the evaluated context mid-flight: waitBooted can
// answer true on the OLD page. Wait for the navigation itself (a new
// performance.timeOrigin) before waiting for the boot.
async function reloadAndWait() {
  const t0 = await evalJs('performance.timeOrigin').catch(() => 0);
  await evalJs(`setTimeout(() => location.reload(), 50)`);
  for (let i = 0; i < 80; i++) {
    await sleep(250);
    const t = await evalJs('performance.timeOrigin').catch(() => null);
    if (t !== null && t !== t0) break;
  }
  return waitBooted();
}

const ELECTRON_BIN = join(root, 'node_modules/electron/dist/electron');
let child = null;

function launchApp(port) {
  const env = { ...process.env, HOME: home, DISPLAY: process.env.DISPLAY || ':0', PURR_TEST_HIDDEN: '1', PURR_TEST_PROBE_PORTS: PROBE_PORTS_ENV };
  delete env.ELECTRON_RUN_AS_NODE;
  return spawn(ELECTRON_BIN, ['.', `--remote-debugging-port=${port}`, `--user-data-dir=${join(home, '.config/purr')}`, '--no-sandbox'], {
    cwd: root, env, stdio: 'ignore', detached: true,
  });
}

function stopApp() {
  if (!child) return;
  try { process.kill(-child.pid, 'SIGTERM'); } catch { try { child.kill('SIGTERM'); } catch { /* already dead */ } }
  child = null;
}

async function cleanup() {
  stopApp();
  fake.close();
  await sleep(1200);
  for (const dir of [home, work, longProjectDir]) {
    for (let i = 0; i < 6; i++) {
      try { rmSync(dir, { recursive: true, force: true }); break; } catch { await sleep(400); }
    }
  }
}

process.on('exit', () => {
  stopApp();
  try { fake.close(); } catch { /* already closed */ }
  for (const dir of [home, work, longProjectDir]) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* cleanup() retries */ }
  }
});

if (!existsSync(ELECTRON_BIN)) fail('ui-polish: electron binary present (npm install first): ' + ELECTRON_BIN);

const port = await pickFreePort();
child = launchApp(port);
const wsUrl = await waitForCdp(port);
if (!wsUrl) fail(`ui-polish: no CDP page on port ${port}; see out/ build`);
check('49: app launches with CDP under an isolated HOME', true);
await connectCdp(wsUrl);
check('49: renderer boots with the purr API', await waitBooted());

// The hidden test window runs on a throttled/frozen animation timeline (the
// app's own right-panel drag code documents this: "a throttled animation
// timeline would freeze it"), so CSS transitions never finish here: the #app
// grid transition and the .s-group-head background transition would leave
// measurements mid-flight forever. A real (painted) window completes them;
// the test disables them so every measurement sees the landed state.
await evalJs(`(() => {
  const st = document.createElement('style');
  st.textContent = '*,*::before,*::after{transition:none !important;animation:none !important;}';
  document.head.appendChild(st);
})()`);

/* ================= part 1/2: the offline state ================= */

const pickerEmpty = await evalJs(`(async () => {
  document.querySelector('#modelPill').click();
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 100));
    if (document.querySelector('#modelList [data-role="picker-add-connection"]')) break;
  }
  const box = document.querySelector('#modelList');
  return {
    add: !!box?.querySelector('[data-role="picker-add-connection"]'),
    setup: !!box?.querySelector('[data-role="picker-setup-engine"]'),
    text: box?.textContent ?? ''
  };
})()`).catch((e) => ({ evalError: String(e) }));
check('49/1 + 57/3: the empty picker offers Connect a cloud API and Set up a local model, in that order',
  pickerEmpty.add === true && pickerEmpty.setup === true
    && /Connect a cloud API\s*Set up a local model/.test(pickerEmpty.text ?? ''), JSON.stringify(pickerEmpty).slice(0, 160));
check('49/2: the empty picker says No model connected', /No model connected/.test(pickerEmpty.text ?? ''), JSON.stringify(pickerEmpty).slice(0, 160));

const viaPicker = await evalJs(`(async () => {
  document.querySelector('[data-role="picker-add-connection"]').click();
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 100));
    if (document.querySelector('#connWizardModal')?.classList.contains('open')) break;
  }
  const tiles = [...document.querySelectorAll('[data-tile]')].map((t) => t.getAttribute('data-tile'));
  const res = {
    settingsOpen: document.querySelector('#settingsPop')?.classList.contains('open') === true,
    wizardOpen: document.querySelector('#connWizardModal')?.classList.contains('open') === true,
    tiles,
    tileLabels: [...document.querySelectorAll('#connWizardBody .st-tile')].map((t) => t.textContent.trim()),
    title: document.querySelector('#connWizardTitle')?.textContent ?? ''
  };
  document.querySelector('[data-role="cw-cancel"]')?.click();
  document.querySelector('#btnSettingsPopClose')?.click();
  await new Promise((r) => setTimeout(r, 200));
  return res;
})()`).catch((e) => ({ evalError: String(e) }));
check('49/1 + 83: Connect a cloud API opens Settings > AI > Add a provider',
  viaPicker.settingsOpen === true && viaPicker.wizardOpen === true && viaPicker.title === 'Add a provider',
  JSON.stringify(viaPicker).slice(0, 200));
// row 51 part 8 CHANGED this pin: step 1 keeps the seven local tiles and adds
// the second tile group 'Cloud' (OpenAI, Claude, DeepSeek, OpenRouter)
// row 83 CHANGED this pin (the owner's mockup): five tiles - the four cloud
// presets and Other server, which then shows the seven local kinds
check('83: Add a provider shows OpenAI, Claude, DeepSeek, OpenRouter and Other server',
  JSON.stringify(viaPicker.tiles) === JSON.stringify(['cloud-openai', 'cloud-anthropic', 'cloud-deepseek', 'cloud-openrouter', 'server'])
    && JSON.stringify(viaPicker.tileLabels) === JSON.stringify(['OpenAI', 'Claude', 'DeepSeek', 'OpenRouter', 'Other server']),
  JSON.stringify(viaPicker.tiles ?? viaPicker.evalError).slice(0, 200));
const localTiles = await evalJs(`(async () => {
    document.querySelector('#btnSettings').click();
    for (let i = 0; i < 30; i++) { await new Promise((r) => setTimeout(r, 100)); if (document.querySelector('#settingsPop')?.classList.contains('open')) break; }
    // owner 2026-12-17: '+ Add connection' left Advanced; the AI page's
    // '+ Add a cloud provider or another server' opens the same page (the
    // Add page step 1 has no Cancel, so the picker's visit may still be open)
    if (document.querySelector('#connWizardModal')?.classList.contains('open')) document.querySelector('#connWizardBack')?.click();
    for (let i = 0; i < 60 && !document.querySelector('#aiAddProvider'); i++) await new Promise((r) => setTimeout(r, 100));
    document.querySelector('#aiAddProvider').click();
    for (let i = 0; i < 30; i++) { await new Promise((r) => setTimeout(r, 100)); if (document.querySelector('#connWizardModal')?.classList.contains('open')) break; }
    document.querySelector('[data-tile="server"]').click();
    await new Promise((r) => setTimeout(r, 100));
    const kinds = [...document.querySelectorAll('[data-role="cw-kinds"] [data-tile]')].map((t) => t.getAttribute('data-tile'));
    if (kinds.join(',') !== 'ollama,lmstudio,llamacpp,vllm,strata,basalt,other') return { firstActive: false, addr: kinds.join(',') };
    const first = document.querySelector('[data-tile="ollama"]');
    const firstActive = first?.classList.contains('active') === true;
    first?.click();
    await new Promise((r) => setTimeout(r, 150));
    const addr = document.querySelector('#cwAddress')?.value ?? '';
    document.querySelector('[data-role="cw-cancel"]')?.click();
    document.querySelector('#btnSettingsPopClose')?.click();
    return { firstActive, addr };
  })()`).catch((e) => ({ evalError: String(e) }));
check('49/5: the local tiles prefill the usual address and the first is auto-checked',
  localTiles.firstActive === true && /^http:\/\/(localhost|127\.0\.0\.1):11434$/.test(localTiles.addr ?? ''),
  JSON.stringify(localTiles).slice(0, 200));

const viaSetup = await evalJs(`(async () => {
  document.querySelector('#modelPill').click();
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 100));
    if (document.querySelector('#modelList [data-role="picker-setup-engine"]')) break;
  }
  document.querySelector('[data-role="picker-setup-engine"]').click();
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 100));
    if (document.querySelector('#setupModal')?.classList.contains('open')) break;
  }
  const open = document.querySelector('#setupModal')?.classList.contains('open') === true;
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 100));
    if (!document.querySelector('#setupModal')?.classList.contains('open')) break;
  }
  return { open, closed: !document.querySelector('#setupModal')?.classList.contains('open') };
})()`).catch((e) => ({ evalError: String(e) }));
check('49/1: Set up an engine opens the setup wizard', viaSetup.open === true && viaSetup.closed === true, JSON.stringify(viaSetup).slice(0, 160));

const offlineSend = await evalJs(`(async () => {
  const inp = document.querySelector('#composerInput');
  inp.value = 'hello from the offline test';
  inp.dispatchEvent(new Event('input', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 150));
  document.querySelector('#btnSend').click();
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 100));
    if (document.querySelector('#messages [data-role="msg-add-connection"]')) break;
  }
  const text = document.querySelector('#messages')?.textContent ?? '';
  return {
    noModel: /No model connected/.test(text),
    addBtn: document.querySelector('#messages [data-role="msg-add-connection"]')?.textContent === 'Connect a cloud API',
    setupBtn: document.querySelector('#messages [data-role="msg-setup-engine"]')?.textContent === 'Set up a local model'
  };
})()`).catch((e) => ({ evalError: String(e) }));
check('49/2 + 57/3: a failed send shows No model connected + Connect a cloud API / Set up a local model',
  offlineSend.noModel === true && offlineSend.addBtn === true && offlineSend.setupBtn === true,
  JSON.stringify(offlineSend).slice(0, 200));

const offlineChrome = await evalJs(`(() => ({
  telemetryHidden: getComputedStyle(document.querySelector('#btnTelemetry')).display === 'none',
  retryLabel: (document.querySelector('#btnReconnect')?.textContent ?? '').trim(),
  leftHandleGone: !document.querySelector('#leftDragHandle'),
  toggleHidden: getComputedStyle(document.querySelector('#btnLeftToggle')).display === 'none',
  wLeft: getComputedStyle(document.documentElement).getPropertyValue('--w-left').trim(),
  panelW: Math.round(document.querySelector('#leftPanel').getBoundingClientRect().width),
  innerWidth: window.innerWidth
}))()`).catch((e) => ({ evalError: String(e) }));
check('49/7: the telemetry pulse hides when nothing is connected', offlineChrome.telemetryHidden === true, JSON.stringify(offlineChrome).slice(0, 160));
check('49/7: Reconnect engine is now Retry connection', offlineChrome.retryLabel === 'Retry connection', JSON.stringify(offlineChrome).slice(0, 120));
check('49/8+14: no sidebar resize handle, the menu button hides at normal widths, the sidebar is 288px',
  offlineChrome.leftHandleGone === true && offlineChrome.toggleHidden === true
    && offlineChrome.panelW === 288 && offlineChrome.wLeft === '288px' && offlineChrome.innerWidth >= 1150,
  JSON.stringify(offlineChrome).slice(0, 200));

/* ---- part 14: a persisted leftPanelWidth is ignored ---- */

await evalJs(`(async () => {
  const api = window.purr;
  const cur = await api.settings.get();
  await api.settings.set({ ...cur, leftPanelWidth: 400 });
})()`);
check('49/14: app back after the leftPanelWidth reload', await reloadAndWait());
const fixedWidth = await evalJs(`(async () => {
  const st = await window.purr.settings.get();
  return {
    persisted: st.leftPanelWidth,
    panelW: Math.round(document.querySelector('#leftPanel').getBoundingClientRect().width),
    handle: !!document.querySelector('#leftDragHandle')
  };
})()`).catch((e) => ({ evalError: String(e) }));
check('49/14: the sidebar stays 288px with a persisted leftPanelWidth of 400, no handle',
  fixedWidth.panelW === 288 && fixedWidth.handle === false, JSON.stringify(fixedWidth).slice(0, 160));

/* ---- part 14: the New session button stays one line with the ellipsis ---- */

/* ---- part 14 prep: the long-named project (measured with the accent phase,
   below, once a reload has put its header in the sidebar list) ---- */

const projAdd = await evalJs(`(async () => {
  const api = window.purr;
  // row 59 part 2: a project root is approved only by projects:pick (the
  // hidden-mode dialog queue answers it)
  await api.fs.testQueuePickFolder(${JSON.stringify(LONG_PROJECT)});
  await api.projects.pick();
  const p = await api.projects.add({ rootFolder: ${JSON.stringify(LONG_PROJECT)} });
  await new Promise((r) => setTimeout(r, 200));
  return { id: p?.id ?? null, name: p?.name ?? null };
})()`).catch((e) => ({ evalError: String(e) }));
check('49/14: the long-named project seeds', /ui-polish-a-very-long/.test(projAdd.name ?? ''), JSON.stringify(projAdd).slice(0, 160));

/* ---- part 1: an offline configured connection in the empty picker ----
   Added through the wizard's 'Save anyway' (the row's other save path), so the
   add flows through the same persist/notify path as every other connection */

const deadWizard = await evalJs(`(async () => {
  document.querySelector('#btnSettings').click();
  for (let i = 0; i < 40; i++) { await new Promise((r) => setTimeout(r, 100)); if (document.querySelector('#settingsPop')?.classList.contains('open')) break; }
  for (let i = 0; i < 60 && !document.querySelector('#aiAddProvider'); i++) await new Promise((r) => setTimeout(r, 100));
  document.querySelector('#aiAddProvider').click();
  for (let i = 0; i < 40; i++) { await new Promise((r) => setTimeout(r, 100)); if (document.querySelector('#connWizardModal')?.classList.contains('open')) break; }
  document.querySelector('[data-tile="server"]').click();
  document.querySelector('[data-tile="other"]').click();
  await new Promise((r) => setTimeout(r, 150));
  document.querySelector('#cwAddress').value = 'http://127.0.0.1:${DEAD_ENDPOINT_PORT}';
  document.querySelector('#cwName').value = 'UI Dead';
  document.querySelector('#cwTest').click();
  for (let i = 0; i < 80; i++) {
    await new Promise((r) => setTimeout(r, 100));
    const t = document.querySelector('#cwTestLine')?.textContent ?? '';
    if (t && t !== 'Testing...') break;
  }
  const testLine = document.querySelector('#cwTestLine')?.textContent ?? '';
  // row 58 part 4: the one Save runs the test itself; on a fail the same
  // button becomes 'Save anyway' (secondary) and a second click saves
  document.querySelector('#cwSave').click();
  for (let i = 0; i < 80; i++) {
    await new Promise((r) => setTimeout(r, 100));
    if (document.querySelector('#cwSave')?.textContent === 'Save anyway') break;
  }
  const saveBtn = document.querySelector('#cwSave');
  const saveDisabled = saveBtn?.textContent === 'Save anyway' && !saveBtn.classList.contains('primary');
  saveBtn?.click();
  const api = window.purr;
  let saved = false;
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 250));
    saved = (await api.settings.get()).endpoints.some((e) => e.label === 'UI Dead');
    if (saved) break;
  }
  document.querySelector('#btnSettingsPopClose')?.click();
  return { testLine, saveDisabled, saved };
})()`).catch((e) => ({ evalError: String(e) }));
check('49/5 + 58/4: an unreachable address answers Nothing answers at this address; Save turns into Save anyway, which still saves',
  deadWizard.testLine === 'Nothing answers at this address' && deadWizard.saveDisabled === true && deadWizard.saved === true,
  JSON.stringify(deadWizard).slice(0, 220));

const deadPicker = await evalJs(`(async () => {
  document.querySelector('#modelPill').click();
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 250));
    if (document.querySelector('#modelList [data-role="picker-offline-row"]')) break;
  }
  const row = document.querySelector('#modelList [data-role="picker-offline-row"]');
  const retry = document.querySelector('#modelList [data-role="picker-retry"]');
  return { row: row?.textContent ?? '', retry: !!retry };
})()`).catch((e) => ({ evalError: String(e) }));
check('49/1: the empty picker lists the offline connection with its reason + Retry',
  /UI Dead - (unreachable|timeout)/.test(deadPicker.row ?? '') && deadPicker.retry === true,
  JSON.stringify(deadPicker).slice(0, 200));

const deadCard = await evalJs(`(async () => {
  document.querySelector('#btnSettings').click();
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 100));
    if (document.querySelector('#settingsPop')?.classList.contains('open')) break;
  }
  // owner 2026-12-17: the Advanced connections list (Offline - <reason> +
  // Retry) is gone; the connection's Settings > AI card says it is not
  // answering (Retry stays in the model picker, checked above)
  const find = () => [...document.querySelectorAll('#settingsPop [data-conn-card]')].find((c) => c.querySelector('.st-name')?.textContent.trim() === 'UI Dead');
  let status = '';
  for (let i = 0; i < 40; i++) {
    status = find()?.querySelector('[data-role="conn-line"]')?.textContent ?? '';
    if (/not answering/.test(status)) break;
    await new Promise((r) => setTimeout(r, 250));
  }
  const retry = !!find()?.querySelector('[data-role="conn-retry"]');
  document.querySelector('#btnSettingsPopClose')?.click();
  const api = window.purr;
  const cur = await api.settings.get();
  await api.settings.set({ ...cur, endpoints: cur.endpoints.filter((e) => e.id !== 'manual:uidead') });
  return { status, retry };
})()`).catch((e) => ({ evalError: String(e) }));
// owner 2026-12-17 (later): the card also names why (the endpoint status reason)
check('49/1 (owner 2026-12-17): the offline connection\'s AI card says not answering, and why',
  /^127\.0\.0\.1:\d+ · not answering(: .+)?$/.test(deadCard.status ?? '') && deadCard.status.startsWith(`127.0.0.1:${DEAD_ENDPOINT_PORT} · not answering`) && deadCard.retry === false,
  JSON.stringify(deadCard).slice(0, 200));

/* ================= part 5: the wizard adds three connections ================= */

// opens the wizard on the 'other' tile, fills address/name, runs Test
async function wizardTest(tileId, address, name, key = null) {
  return evalJs(`(async () => {
    const pop = document.querySelector('#settingsPop');
    if (!pop.classList.contains('open')) document.querySelector('#btnSettings').click();
    for (let i = 0; i < 40; i++) { await new Promise((r) => setTimeout(r, 100)); if (pop.classList.contains('open')) break; }
    for (let i = 0; i < 60 && !document.querySelector('#aiAddProvider'); i++) await new Promise((r) => setTimeout(r, 100));
    document.querySelector('#aiAddProvider').click();
    for (let i = 0; i < 40; i++) { await new Promise((r) => setTimeout(r, 100)); if (document.querySelector('#connWizardModal')?.classList.contains('open')) break; }
    if (!'${tileId}'.startsWith('cloud-')) document.querySelector('[data-tile="server"]').click();
    document.querySelector('[data-tile="${tileId}"]').click();
    await new Promise((r) => setTimeout(r, 150));
    document.querySelector('#cwAddress').value = ${JSON.stringify(address)};
    ${key !== null ? `document.querySelector('#cwKey').value = ${JSON.stringify(key)};` : ''}
    document.querySelector('#cwName').value = ${JSON.stringify(name)};
    document.querySelector('#cwTest').click();
    for (let i = 0; i < 80; i++) {
      await new Promise((r) => setTimeout(r, 100));
      const t = document.querySelector('#cwTestLine')?.textContent ?? '';
      if (t && t !== 'Testing...') break;
    }
    return {
      testLine: document.querySelector('#cwTestLine')?.textContent ?? '',
      saveDisabled: document.querySelector('#cwSave')?.disabled === true,
      keyRow: !!document.querySelector('#cwKey')
    };
  })()`).catch((e) => ({ evalError: String(e) }));
}

const loopTest = await wizardTest('other', LOOP_URL, 'UI Loopback');
check('49/5: Test answers the exact connected string with the context',
  loopTest.testLine === 'Connected - 1 model: ui-polish-model (262k context)', JSON.stringify(loopTest).slice(0, 220));
check('49/5: Save is enabled after the test passed', loopTest.saveDisabled === false, JSON.stringify(loopTest).slice(0, 160));

const loopSaved = await evalJs(`(async () => {
  const api = window.purr;
  document.querySelector('#cwSave').click();
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 250));
    const st = await api.settings.get();
    if (st.endpoints.some((e) => e.label === 'UI Loopback')) break;
  }
  const st = await api.settings.get();
  const ep = st.endpoints.find((e) => e.label === 'UI Loopback');
  return {
    wizardClosed: !document.querySelector('#connWizardModal')?.classList.contains('open'),
    baseUrl: ep?.baseUrl ?? '',
    toast: [...document.querySelectorAll('.toast')].map((t) => t.textContent).join(' | ')
  };
})()`).catch((e) => ({ evalError: String(e) }));
check('49/2: the trailing /v1 is stripped on save and the endpoint persists',
  loopSaved.wizardClosed === true && loopSaved.baseUrl === `http://127.0.0.1:${fakePort}/loop`,
  JSON.stringify(loopSaved).slice(0, 220));
check('49/5 + 58/4: saving toasts Saved', /Saved/.test(loopSaved.toast ?? ''), JSON.stringify(loopSaved).slice(0, 200));

const loopCard = await evalJs(`(async () => {
  // owner 2026-12-17: the connection's card is its Settings > AI card (the
  // Advanced list is gone); its models open on its Edit page
  const pop = document.querySelector('#settingsPop');
  if (!pop.classList.contains('open')) document.querySelector('#btnSettings').click();
  const fresh = () => [...document.querySelectorAll('#settingsPop [data-conn-card]')].find((c) => c.querySelector('.st-name')?.textContent.trim() === 'UI Loopback');
  let status = '';
  for (let i = 0; i < 40; i++) {
    // the card element is replaced by every re-render: re-query it
    status = fresh()?.querySelector('[data-role="conn-line"]')?.textContent ?? '';
    if (/reachable · ui-polish-model/.test(status)) break;
    await new Promise((r) => setTimeout(r, 500));
  }
  const target = fresh();
  const card = {
    urlRowGone: !!target && !target.querySelector('[data-role="conn-url"]') && !target.textContent.includes('/loop'),
    copyGone: !!target && !target.querySelector('.ep-copy') && ![...target.querySelectorAll('button')].some((b) => /copy/i.test(b.textContent ?? '')),
    modelsBtnGone: !!target && ![...target.querySelectorAll('button')].some((b) => /models/i.test(b.textContent ?? '')),
    delGone: !!target && !target.querySelector('.ep-del') && !target.querySelector('[data-role="conn-remove"]'),
    editBtn: !!target?.querySelector('[data-act="edit-conn"]'),
    name: target?.querySelector('.st-name')?.textContent.trim() ?? ''
  };
  target?.querySelector('[data-act="edit-conn"]')?.click();
  let panelText = '';
  for (let i = 0; i < 60; i++) {
    panelText = document.querySelector('#connEditModels [data-role="conn-models-panel"]')?.textContent ?? '';
    if (/ui-polish-model/.test(panelText) && /262k context/.test(panelText)) break;
    await new Promise((r) => setTimeout(r, 500));
  }
  document.querySelector('#connWizardBack')?.click();
  return { status, panelText, ...card };
})()`).catch((e) => ({ evalError: String(e) }));
check('49/5 (owner 2026-12-17): the AI card line reads <host:port> · reachable · <model>',
  loopCard.status === `127.0.0.1:${fakePort} · reachable · ui-polish-model`, JSON.stringify(loopCard).slice(0, 220));
check('49/5 (owner 2026-12-17): the Edit page lists the models with their context',
  /ui-polish-model/.test(loopCard.panelText ?? '') && /262k context/.test(loopCard.panelText ?? ''), JSON.stringify(loopCard).slice(0, 220));
check('49/3+5 (owner 2026-12-17): no URL row, no Copy, no Models button, no delete on the card; the pencil only',
  loopCard.urlRowGone === true && loopCard.copyGone === true && loopCard.modelsBtnGone === true
    && loopCard.delGone === true && loopCard.editBtn === true,
  JSON.stringify(loopCard).slice(0, 240));
check('49/3: the card names the connection by its full label',
  loopCard.name === 'UI Loopback', JSON.stringify(loopCard).slice(0, 160));

const keyedNoKey = await wizardTest('other', KEYED_URL, 'UI Keyed');
check('49/5 + 58/4: a wrong or missing key answers Key rejected (the Test link leaves the one Save as it is)',
  keyedNoKey.testLine === 'Key rejected' && keyedNoKey.saveDisabled === false && keyedNoKey.keyRow === true,
  JSON.stringify(keyedNoKey).slice(0, 220));

const keyedWithKey = await evalJs(`(async () => {
  document.querySelector('#cwKey').value = ${JSON.stringify(GOOD_KEY)};
  document.querySelector('#cwTest').click();
  for (let i = 0; i < 80; i++) {
    await new Promise((r) => setTimeout(r, 100));
    const t = document.querySelector('#cwTestLine')?.textContent ?? '';
    if (t && t !== 'Testing...') break;
  }
  return {
    testLine: document.querySelector('#cwTestLine')?.textContent ?? '',
    saveDisabled: document.querySelector('#cwSave')?.disabled === true,
    addrKept: document.querySelector('#cwAddress')?.value ?? ''
  };
})()`).catch((e) => ({ evalError: String(e) }));
check('49/5: the typed address survives the re-render and the good key connects',
  keyedWithKey.testLine === 'Connected - 1 model: ui-polish-keyed' && keyedWithKey.saveDisabled === false
    && keyedWithKey.addrKept === `http://127.0.0.1:${fakePort}/keyed`,
  JSON.stringify(keyedWithKey).slice(0, 240));

const keyedSaved = await evalJs(`(async () => {
  const api = window.purr;
  document.querySelector('#cwSave').click();
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 250));
    const st = await api.settings.get();
    if (st.endpoints.some((e) => e.label === 'UI Keyed')) break;
  }
  const st = await api.settings.get();
  return { saved: st.endpoints.some((e) => e.label === 'UI Keyed'), wizardClosed: !document.querySelector('#connWizardModal')?.classList.contains('open') };
})()`).catch((e) => ({ evalError: String(e) }));
check('49/5: the keyed connection saves with its key', keyedSaved.saved === true && keyedSaved.wizardClosed === true, JSON.stringify(keyedSaved).slice(0, 160));

const remoteTest = await wizardTest('other', REMOTE_URL, 'UI Remote');
check('49/5: the remote (non-loopback) fake connects through the same wizard',
  remoteTest.testLine === 'Connected - 1 model: ui-polish-remote', JSON.stringify(remoteTest).slice(0, 220));
const remoteSaved = await evalJs(`(async () => {
  const api = window.purr;
  document.querySelector('#cwSave').click();
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 250));
    const st = await api.settings.get();
    if (st.endpoints.some((e) => e.label === 'UI Remote')) break;
  }
  document.querySelector('#btnSettingsPopClose')?.click();
  return (await api.settings.get()).endpoints.some((e) => e.label === 'UI Remote');
})()`).catch((e) => ({ evalError: String(e) }));
check('49/5: the remote connection saves', remoteSaved === true, JSON.stringify(remoteSaved).slice(0, 120));

/* ================= part 4: the trash confirmation modal ================= */

const trashFlow = await evalJs(`(async () => {
  const api = window.purr;
  document.querySelector('#btnSettings').click();
  for (let i = 0; i < 40; i++) { await new Promise((r) => setTimeout(r, 100)); if (document.querySelector('#settingsPop')?.classList.contains('open')) break; }
  // owner 2026-12-17: no trash on the card; Remove connection sits on the
  // connection's Edit page with an inline confirm (Delete / Keep)
  const W = '#connWizardModal';
  const wait = async (q) => { for (let i = 0; i < 30; i++) { if (document.querySelector(q)) return; await new Promise((r) => setTimeout(r, 100)); } };
  const find = () => [...document.querySelectorAll('#settingsPop [data-conn-card]')].find((c) => c.querySelector('.st-name')?.textContent.trim() === 'UI Keyed');
  find()?.querySelector('[data-act="edit-conn"]')?.click();
  await wait(W + ' [data-role="cw-remove"]');
  const title = document.querySelector(W + ' [data-role="cw-remove"]')?.textContent ?? '';
  document.querySelector(W + ' [data-role="cw-remove"]')?.click();
  await wait(W + ' [data-role="cw-remove-yes"]');
  const text = document.querySelector(W + ' .st-confirm-text')?.textContent ?? '';
  const okLabel = document.querySelector(W + ' [data-role="cw-remove-yes"]')?.textContent ?? '';
  [...document.querySelectorAll(W + ' button')].find((b) => b.textContent === 'Keep')?.click();
  await new Promise((r) => setTimeout(r, 250));
  const cancelled = !document.querySelector(W + ' [data-role="cw-remove-yes"]') && !!document.querySelector(W + ' [data-role="cw-remove"]');
  const stillThere = (await api.settings.get()).endpoints.some((e) => e.label === 'UI Keyed');
  document.querySelector(W + ' [data-role="cw-remove"]')?.click();
  await wait(W + ' [data-role="cw-remove-yes"]');
  document.querySelector(W + ' [data-role="cw-remove-yes"]')?.click();
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 150));
    if (!(await api.settings.get()).endpoints.some((e) => e.label === 'UI Keyed')) break;
  }
  const gone = !(await api.settings.get()).endpoints.some((e) => e.label === 'UI Keyed');
  const toast = [...document.querySelectorAll('.toast')].map((t) => t.textContent).join(' | ');
  document.querySelector('#btnSettingsPopClose')?.click();
  return { title, text, okLabel, cancelled, stillThere, gone, toast };
})()`).catch((e) => ({ evalError: String(e) }));
check('49/4 (owner 2026-12-17): Remove connection on the Edit page asks inline with the row exact sentence',
  trashFlow.title === 'Remove connection'
    && trashFlow.text === 'Delete connection "UI Keyed"? Its per-model settings are kept and come back if you add it again.'
    && trashFlow.okLabel === 'Delete',
  JSON.stringify(trashFlow).slice(0, 280));
check('49/4: Keep keeps the connection, Delete removes it and toasts',
  trashFlow.cancelled === true && trashFlow.stillThere === true && trashFlow.gone === true
    && /Connection deleted: UI Keyed/.test(trashFlow.toast ?? ''),
  JSON.stringify(trashFlow).slice(0, 240));

/* ================= part 7: telemetry, remote vs loopback ================= */

const telemRemote = await evalJs(`(async () => {
  document.querySelector('#modelPill').click();
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 250));
    if ([...document.querySelectorAll('#modelList .m-item')].some((m) => /ui-polish-remote/.test(m.textContent))) break;
  }
  const item = [...document.querySelectorAll('#modelList .m-item')].find((m) => /ui-polish-remote/.test(m.textContent));
  item?.click();
  await new Promise((r) => setTimeout(r, 400));
  const tel = document.querySelector('#btnTelemetry');
  if (getComputedStyle(tel).display === 'none') return { telHidden: true };
  tel.click();
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 250));
    const fields = document.querySelector('#serverFields');
    if (fields && fields.children.length > 0) break;
  }
  return {
    telHidden: false,
    hwHidden: getComputedStyle(document.querySelector('#hwBlock')).display === 'none',
    srvShown: getComputedStyle(document.querySelector('#serverBlock')).display !== 'none',
    addr: document.querySelector('#serverAddr')?.textContent ?? '',
    fields: [...(document.querySelector('#serverFields')?.children ?? [])].map((c) => c.textContent)
  };
})()`).catch((e) => ({ evalError: String(e) }));
check('49/7: a remote connection shows the server-reported fields under Server, no VRAM bar',
  telemRemote.telHidden === false && telemRemote.hwHidden === true && telemRemote.srvShown === true
    && String(telemRemote.addr ?? '').includes(String(fakePort))
    && (telemRemote.fields ?? []).length >= 2
    && (telemRemote.fields ?? []).some((f) => /Model/.test(f)) && (telemRemote.fields ?? []).some((f) => /Context/.test(f)),
  JSON.stringify(telemRemote).slice(0, 280));

const telemLoop = await evalJs(`(async () => {
  document.querySelector('#modelPill').click();
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 250));
    if ([...document.querySelectorAll('#modelList .m-item')].some((m) => /ui-polish-model/.test(m.textContent) && !/remote/.test(m.textContent))) break;
  }
  const item = [...document.querySelectorAll('#modelList .m-item')].find((m) => /ui-polish-model/.test(m.textContent) && !/remote/.test(m.textContent));
  item?.click();
  await new Promise((r) => setTimeout(r, 400));
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 500));
    if (getComputedStyle(document.querySelector('#hwBlock')).display !== 'none') break;
  }
  return {
    hwShown: getComputedStyle(document.querySelector('#hwBlock')).display !== 'none',
    srvHidden: getComputedStyle(document.querySelector('#serverBlock')).display === 'none'
  };
})()`).catch((e) => ({ evalError: String(e) }));
check('49/7: a loopback connection keeps the local VRAM block and hides the server block',
  telemLoop.hwShown === true && telemLoop.srvHidden === true, JSON.stringify(telemLoop).slice(0, 160));

/* ================= part 6: the agent settings ================= */

const agentChecks = await evalJs(`(async () => {
  document.querySelector('#btnSettings').click();
  for (let i = 0; i < 40; i++) { await new Promise((r) => setTimeout(r, 100)); if (document.querySelector('#settingsPop')?.classList.contains('open')) break; }
  document.querySelector('.set-nav-item[data-section="agent"]').click();
  await new Promise((r) => setTimeout(r, 200));
  const pop = document.querySelector('#settingsPop');
  // row 83: every row explains itself in its description line (.st-d)
  const texts = [...pop.querySelectorAll('[data-section-panel="agent"] .st-d')].map((el) => el.textContent.trim());
  const questions = texts;
  return {
    oldStepsGone: !document.querySelector('#setMaxSteps'),
    newSteps: !document.querySelector('#setMaxStepsCode'),
    texts,
    questionCount: questions.length,
    questionsHaveExamples: questions.every((t) => t.length > 10),
    cardsGone: !document.querySelector('#presetAgentRecommended') && !document.querySelector('#agentPresetState')
  };
})()`).catch((e) => ({ evalError: String(e) }));
// row 83: the mockup's words
const helpWanted = [
  // row 58 part 2: the permission mode is global (the help text says so)
  'Applies to every session until you change it (also in the composer).',
  'Lets the agent open web pages and search.',
  'Leave empty for DuckDuckGo, or your own SearXNG address.',
];
check('49/6, owner 2026-12-17: no Max agent steps field (runs have no step limit)', agentChecks.oldStepsGone === true && agentChecks.newSteps === true, JSON.stringify(agentChecks).slice(0, 160));
check('49/6: every help text is present, word for word',
  helpWanted.every((t) => (agentChecks.texts ?? []).includes(t)),
  JSON.stringify({ missing: helpWanted.filter((t) => !(agentChecks.texts ?? []).includes(t)) }).slice(0, 300));
check('49/6 + 83: each field explains itself (the description line replaces the ? tooltip)',
  (agentChecks.questionCount ?? 0) >= 6 && agentChecks.questionsHaveExamples === true,
  JSON.stringify({ count: agentChecks.questionCount }).slice(0, 120));

const permFlow = await evalJs(`(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // each step waits for the stored settings to settle before the next
  // control change: two persists in flight would overwrite each other
  const saved = async () => {
    const s = await window.purr.settings.get();
    return { perm: s.permMode, web: s.fetchUrls };
  };
  const waitSaved = async (pred) => {
    for (let i = 0; i < 40; i++) {
      const current = await saved();
      if (pred(current) && dom().confirm === (current.perm === 'ask') && dom().web === current.web) {
        // Main persistence can finish before the renderer applies its response.
        // Require the state to stay settled across the next renderer update.
        await sleep(100);
        const settled = await saved();
        if (pred(settled) && dom().confirm === (settled.perm === 'ask') && dom().web === settled.web) return true;
      }
      await sleep(100);
    }
    return false;
  };
  const dom = () => ({
    // row 58 part 2: 'confirm' = the three-way choice shows Ask
    confirm: document.querySelector('#setPermModeRow [aria-checked="true"]')?.dataset.perm === 'ask',
    web: document.querySelector('#setFetchUrls')?.checked ?? null,
  });
  // owner 2026-12-17: the preset cards are gone; the individual rows set
  // the same two settings
  const initialSaved = await saved();
  const initialDom = dom();
  document.querySelector('#setPermAuto').click();
  const autoOk = await waitSaved((s) => s.perm === 'auto-accept');
  const web = document.querySelector('#setFetchUrls');
  web.checked = false;
  web.dispatchEvent(new Event('change', { bubbles: true }));
  const noWebOk = await waitSaved((s) => s.web === false);
  document.querySelector('#setPermAsk').click();
  const askOk = await waitSaved((s) => s.perm === 'ask');
  web.checked = true;
  web.dispatchEvent(new Event('change', { bubbles: true }));
  const webBackOk = await waitSaved((s) => s.web === true);
  await sleep(200);
  return { initialSaved, initialDom, autoOk, noWebOk, askOk, webBackOk, dom: dom() };
})()`).catch((e) => ({ evalError: String(e) }));
check('owner 2026-12-17: the three agent preset cards are gone from the Agent section',
  agentChecks.cardsGone === true, JSON.stringify({ cardsGone: agentChecks.cardsGone }));
check('49/6: the default state is Ask + web on',
  permFlow.initialSaved?.perm === 'ask' && permFlow.initialSaved?.web === true
    && permFlow.initialDom?.confirm === true && permFlow.initialDom?.web === true,
  JSON.stringify(permFlow).slice(0, 240));
check('49/6: Auto-accept edits turns confirm off, the web switch turns web off',
  permFlow.autoOk === true && permFlow.noWebOk === true,
  JSON.stringify(permFlow).slice(0, 240));
check('49/6: Ask + the web switch on restore the default mapping',
  permFlow.askOk === true && permFlow.webBackOk === true && permFlow.dom?.confirm === true
    && permFlow.dom?.web === true,
  JSON.stringify(permFlow).slice(0, 240));

const automaticContext = await evalJs(`(() => {
  const panel = document.querySelector('[data-section-panel="agent"]');
  const result = {
    noReserve: !panel.querySelector('#setReserve'),
    noDivisor: !panel.querySelector('#setDivisor'),
    noEmptyAdvanced: !panel.querySelector('#agentAdvanced'),
    permissions: panel.querySelectorAll('[data-perm]').length,
  };
  document.querySelector('#btnSettingsPopClose')?.click();
  return result;
})()`).catch((e) => ({ evalError: String(e) }));
check('49/6: automatic context removes both tuning fields and their empty Advanced section',
  automaticContext.noReserve && automaticContext.noDivisor && automaticContext.noEmptyAdvanced
    && automaticContext.permissions === 3,
  JSON.stringify(automaticContext));

/* ================= part 9: New session reuse + empty listing ================= */

const sessionFlow = await evalJs(`(async () => {
  const api = window.purr;
  const count = async () => (await api.store.get()).sessions.length;
  const before = await count();
  document.querySelector('#btnNewSession').click();
  await new Promise((r) => setTimeout(r, 400));
  const afterFirst = await count();
  const focusedFirst = document.activeElement === document.querySelector('#composerInput');
  const inp = document.querySelector('#composerInput');
  inp.value = 'make this session non-empty';
  inp.dispatchEvent(new Event('input', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 150));
  document.querySelector('#btnSend').click();
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 250));
    const s = await api.store.get();
    const cur = s.sessions.find((x) => x.id === s.currentId);
    if ((cur?.messages.length ?? 0) > 0) break;
  }
  document.querySelector('#btnNewSession').click();
  await new Promise((r) => setTimeout(r, 400));
  const afterSecond = await count();
  // REUSE first: the current session is empty -> New session reuses it
  const beforeReuse = await count();
  document.querySelector('#btnNewSession').click();
  await new Promise((r) => setTimeout(r, 400));
  const afterReuse = await count();
  const reusedFocused = document.activeElement === document.querySelector('#composerInput');
  // LISTING: switch to a row that is NOT the current one; the empty session
  // must then leave the list
  const rowsBefore = [...document.querySelectorAll('#sessionList .session-item')].length;
  const switchRow = [...document.querySelectorAll('#sessionList .session-item')].find((r) => !r.classList.contains('active'));
  switchRow?.click();
  await new Promise((r) => setTimeout(r, 600));
  const rowsAfter = [...document.querySelectorAll('#sessionList .session-item')].length;
  const generalHead = [...document.querySelectorAll('#sessionList .s-group-head')].find((h) => /General/.test(h.textContent));
  const generalCount = generalHead?.querySelector('.s-group-count')?.textContent ?? '';
  return { before, afterFirst, focusedFirst, afterSecond, rowsBefore, rowsAfter, generalCount, beforeReuse, afterReuse, reusedFocused };
})()`).catch((e) => ({ evalError: String(e) }));
check('49/9: New session creates a session when the current one is not empty',
  sessionFlow.afterFirst === sessionFlow.before + 1 && sessionFlow.focusedFirst === true,
  JSON.stringify(sessionFlow).slice(0, 200));
check('49/9: the empty non-active session leaves the list, the count follows the visible rows',
  sessionFlow.rowsAfter === sessionFlow.before + 1 && sessionFlow.generalCount === String(sessionFlow.before + 1),
  JSON.stringify(sessionFlow).slice(0, 200));
check('49/9: New session reuses the current empty session in the same project',
  sessionFlow.afterReuse === sessionFlow.beforeReuse && sessionFlow.reusedFocused === true,
  JSON.stringify(sessionFlow).slice(0, 200));

/* ================= parts 10/12: the editor tabs ================= */

await evalJs(`(async () => {
  // row 59 part 2: the seeded work folder goes through the folder dialog
  // (hidden-mode queue), the only way main approves it
  await window.purr.fs.testQueuePickFolder(${JSON.stringify(work)});
  await window.purr.fs.pickFolder();
  const s = await window.purr.store.get();
  const sessions = (s.sessions ?? []).filter((x) => x.id !== 'ui-polish-editor');
  sessions.push({ id: 'ui-polish-editor', title: 'Editor seed', mode: 'files', files: [], messages: [], workFolder: ${JSON.stringify(work)}, created: Date.now() });
  await window.purr.store.save({ ...s, sessions, currentId: 'ui-polish-editor' });
})()`);
check('49/12: app back after the editor seed', await reloadAndWait());

const treeWait = await evalJs(`(async () => {
  for (let i = 0; i < 100; i++) {
    if (document.querySelector('#explorerTree .etree-row[data-rel="plain.txt"]')) return true;
    await new Promise((r) => setTimeout(r, 150));
  }
  return false;
})()`).catch(() => false);
check('49/12: the explorer lists the seeded folder', treeWait === true, '');

const waitTab = (rel) => evalJs(`(async () => {
  for (let i = 0; i < 80; i++) {
    if (document.querySelector('#editorTabs .etab[data-rel="${rel}"]')) return true;
    await new Promise((r) => setTimeout(r, 150));
  }
  return false;
})()`);

await evalJs(`document.querySelector('#explorerTree .etree-row[data-rel="plain.txt"]').click()`);
check('49/12: clicking a tree row opens the tab', await waitTab('plain.txt'));
const plainTab = await evalJs(`(() => {
  const tab = document.querySelector('#editorTabs .etab[data-rel="plain.txt"]');
  const ta = document.querySelector('#editorTa');
  const crumb = document.querySelector('#editorBreadcrumb');
  return {
    cls: tab ? [...tab.classList] : [],
    name: tab?.querySelector('.etab-name')?.textContent ?? '',
    titleGone: !document.querySelector('#editorTitleText'),
    wrapGone: !document.querySelector('#btnEditorWrap'),
    crumb: crumb?.textContent ?? '',
    crumbVisible: crumb ? getComputedStyle(crumb).display !== 'none' : false,
    wrapAttr: ta?.getAttribute('wrap') ?? ''
  };
})()`).catch((e) => ({ evalError: String(e) }));
check('49/12: the tab is flat - etab + active, no old act/primary classes',
  (plainTab.cls ?? []).includes('etab') && plainTab.cls?.includes('active')
    && !plainTab.cls?.includes('act') && !plainTab.cls?.includes('primary'),
  JSON.stringify(plainTab).slice(0, 200));
check('49/10+12: the title line and the Wrap button are gone', plainTab.titleGone === true && plainTab.wrapGone === true, JSON.stringify(plainTab).slice(0, 160));
check('49/12: a root file is named in its tab, with no duplicate breadcrumb',
  plainTab.name === 'plain.txt' && plainTab.crumb === '' && plainTab.crumbVisible === false, JSON.stringify(plainTab).slice(0, 160));
check('49/10: wrap is automatic on by default (soft)', plainTab.wrapAttr === 'soft', JSON.stringify(plainTab).slice(0, 160));

await evalJs(`document.querySelector('#explorerTree .etree-row[data-rel="minified.js"]').click()`);
check('49/10: a second tab opens', await waitTab('minified.js'));
const minTab = await evalJs(`(() => {
  const tab = document.querySelector('#editorTabs .etab[data-rel="minified.js"]');
  const ta = document.querySelector('#editorTa');
  return {
    active: tab?.classList.contains('active') ?? false,
    name: tab?.querySelector('.etab-name')?.textContent ?? '',
    crumb: document.querySelector('#editorBreadcrumb')?.textContent ?? '',
    wrapAttr: ta?.getAttribute('wrap') ?? ''
  };
})()`).catch((e) => ({ evalError: String(e) }));
check('49/10: a minified line (> 2000 chars) turns wrap off', minTab.wrapAttr === 'off' && minTab.active && minTab.name === 'minified.js' && minTab.crumb === '', JSON.stringify(minTab).slice(0, 200));

const altz = await evalJs(`(async () => {
  const fire = () => document.querySelector('#editorTa')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', altKey: true, bubbles: true, cancelable: true }));
  fire();
  await new Promise((r) => setTimeout(r, 250));
  const on = document.querySelector('#editorTa')?.getAttribute('wrap') ?? '';
  fire();
  await new Promise((r) => setTimeout(r, 250));
  const off = document.querySelector('#editorTa')?.getAttribute('wrap') ?? '';
  return { on, off };
})()`).catch((e) => ({ evalError: String(e) }));
check('49/10: Alt+Z toggles the wrap of the current tab (hidden toggle)',
  altz.on === 'soft' && altz.off === 'off', JSON.stringify(altz).slice(0, 160));

await evalJs(`(async () => {
  const row = (rel) => document.querySelector('#explorerTree .etree-row[data-rel="' + rel + '"]');
  const wait = async (rel, ms) => {
    for (let i = 0; i < ms / 100; i++) { if (row(rel)) return true; await new Promise((r) => setTimeout(r, 100)); }
    return false;
  };
  // the root's source folders (src) expand one level by default; the nested
  // layouts folder starts collapsed and must be opened by its row
  if (!(await wait('src/layouts/Base.astro', 2000))) {
    if (!(await wait('src/layouts', 3000))) { row('src')?.click(); await wait('src/layouts', 3000); }
    row('src/layouts')?.click();
    await wait('src/layouts/Base.astro', 3000);
  }
  row('src/layouts/Base.astro')?.click();
})()`);
check('49/12: a nested file opens', await waitTab('src/layouts/Base.astro'));
// owner 2026-12-18: the path breadcrumb is gone; the active tab names the file
const nestedCrumb = await evalJs(`({ crumb: !!document.querySelector('#editorBreadcrumb'), name: document.querySelector('#editorTabs .etab.active .etab-name')?.textContent ?? '' })`).catch(() => ({}));
check('49/12: a nested file is named by its active tab, with no path breadcrumb',
  nestedCrumb.crumb === false && nestedCrumb.name === 'Base.astro', JSON.stringify(nestedCrumb));

const tabStyle = await evalJs(`(() => {
  const tabs = [...document.querySelectorAll('#editorTabs .etab')];
  const active = tabs.find((t) => t.classList.contains('active'));
  const inactive = tabs.find((t) => !t.classList.contains('active'));
  const probe = document.createElement('div');
  probe.style.borderTop = '3px solid var(--accent)';
  probe.style.background = 'var(--surface)';
  document.body.appendChild(probe);
  const accent = getComputedStyle(probe).borderTopColor;
  const surface = getComputedStyle(probe).backgroundColor;
  probe.style.color = 'var(--text)';
  const text = getComputedStyle(probe).color;
  probe.style.color = 'var(--text-3)';
  const muted = getComputedStyle(probe).color;
  probe.remove();
  const acs = active ? getComputedStyle(active) : null;
  const ics = inactive ? getComputedStyle(inactive) : null;
  return {
    activeBorder: acs?.borderTopWidth ?? '', activeText: acs?.color ?? '', text,
    inactiveBorder: ics?.borderTopWidth ?? '', inactiveText: ics?.color ?? '', muted,
    activeBg: acs?.backgroundColor ?? '', surface,
    tabCount: tabs.length
  };
})()`).catch((e) => ({ evalError: String(e) }));
check('49/12: flat tabs keep no border, with editor background and brighter text on the active tab',
  tabStyle.activeBorder === '0px' && tabStyle.inactiveBorder === '0px'
    && tabStyle.activeText === tabStyle.text && tabStyle.inactiveText === tabStyle.muted
    && tabStyle.activeBg === tabStyle.surface && tabStyle.tabCount >= 3,
  JSON.stringify(tabStyle).slice(0, 240));

/* ================= part 13: the editor + chat dock ================= */

const splitWide = await evalJs(`(async () => {
  const app = document.querySelector('#app');
  const chatRight = document.querySelector('#chatColumn').getBoundingClientRect();
  const dockWithRightOpen = Math.round(chatRight.width);
  if (!app.classList.contains('right-off')) document.querySelector('#btnRightToggle')?.click();
  // Hidden window: frames are throttled (~4Hz), so used values stay stale
  // until a forced reflow or a rare frame lands them. Poll with forced
  // reflows until the grid settles (main at 992px), then until the dock
  // settles at the 420px default (ResizeObserver -> applySplitLayout runs on
  // a frame).
  const settle = async (fn, want, ms) => {
    for (let i = 0; i < ms / 100; i++) {
      void app.offsetHeight;
      const v = fn();
      if (Math.abs(v - want) <= 1) return v;
      await new Promise((r) => setTimeout(r, 100));
    }
    void app.offsetHeight;
    return fn();
  };
  await settle(() => Math.round(document.querySelector('main').getBoundingClientRect().width), 992, 3000);
  await settle(() => Math.round(document.querySelector('#chatColumn').getBoundingClientRect().width), 420, 3000);
  const mr = document.querySelector('main').getBoundingClientRect();
  const chat = document.querySelector('#chatColumn').getBoundingClientRect();
  const ed = document.querySelector('#editorSection').getBoundingClientRect();
  return {
    rightOff: app.classList.contains('right-off'),
    innerWidth: window.innerWidth,
    wRight: getComputedStyle(app).getPropertyValue('--w-right').trim(),
    gridCols: getComputedStyle(app).gridTemplateColumns,
    rightPanelW: Math.round(document.querySelector('#rightPanel').getBoundingClientRect().width),
    dockWithRightOpen,
    mainW: Math.round(mr.width),
    // row 56 part 6: the chat dock moved to the LEFT of the editor
    chatLeftOfEditor: chat.right <= ed.left + 1,
    dockW: Math.round(chat.width),
    dividerVisible: getComputedStyle(document.querySelector('#splitDivider')).display !== 'none'
  };
})()`).catch((e) => ({ evalError: String(e) }));
check('49/13 (row 56 part 6): with a file open the chat docks LEFT of the editor, ~420px (360-600 with the right panel open too)',
  splitWide.rightOff === true && splitWide.chatLeftOfEditor === true
    && splitWide.dockW >= 400 && splitWide.dockW <= 440
    && splitWide.dockWithRightOpen >= 360 && splitWide.dockWithRightOpen <= 600
    && splitWide.dividerVisible === true,
  JSON.stringify(splitWide).slice(0, 240));

const composerFit = await evalJs(`(() => {
  const col = document.querySelector('#chatColumn').getBoundingClientRect();
  const offenders = [];
  for (const el of document.querySelectorAll('.composer-bar *')) {
    const r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) continue;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden') continue;
    if (r.right > col.right + 1 || r.left < col.left - 1 || r.bottom > col.bottom + 1) {
      offenders.push((el.id || el.className || el.tagName) + '@' + Math.round(r.right));
    }
  }
  const composer = document.querySelector('.composer');
  const send = document.querySelector('#btnSend').getBoundingClientRect();
  return {
    offenders,
    overflow: composer ? composer.scrollWidth - composer.clientWidth : 0,
    sendInside: send.right <= col.right + 1 && send.left >= col.left - 1
  };
})()`).catch((e) => ({ evalError: String(e) }));
check('49/13: at 1280x800 every composer control lies inside the chat column, no overflow',
  Array.isArray(composerFit.offenders) && composerFit.offenders.length === 0
    && composerFit.overflow <= 1 && composerFit.sendInside === true,
  JSON.stringify(composerFit).slice(0, 240));

const dragFlow = await evalJs(`(async () => {
  const main = document.querySelector('main');
  const divider = document.querySelector('#splitDivider');
  const mr = main.getBoundingClientRect();
  // row 56 part 6: the dock is on the left, its width grows from main's left edge
  const targetX = mr.left + 520 + 3;
  const targetY = mr.top + mr.height / 2;
  // same hidden-window settle as splitWide: forced reflows until the dock's
  // used width lands on the dragged (520) / reset (420) value
  const settleW = async (want, ms) => {
    for (let i = 0; i < ms / 100; i++) {
      void document.body.offsetHeight;
      const w = Math.round(document.querySelector('#chatColumn').getBoundingClientRect().width);
      if (Math.abs(w - want) <= 2) return w;
      await new Promise((r) => setTimeout(r, 100));
    }
    void document.body.offsetHeight;
    return Math.round(document.querySelector('#chatColumn').getBoundingClientRect().width);
  };
  divider.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, clientX: targetX, clientY: targetY }));
  window.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: targetX, clientY: targetY }));
  window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, clientX: targetX, clientY: targetY }));
  await new Promise((r) => setTimeout(r, 300));
  const w = await settleW(520, 2000);
  const st = await window.purr.settings.get();
  divider.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 300));
  const w2 = await settleW(420, 2000);
  const st2 = await window.purr.settings.get();
  return { w, persisted: st.chatDockWidth, w2, persisted2: st2.chatDockWidth };
})()`).catch((e) => ({ evalError: String(e) }));
check('49/13: the divider resizes the dock (to ~520px) and persists chatDockWidth',
  Math.abs(dragFlow.w - 520) <= 12 && dragFlow.persisted !== null && Math.abs(dragFlow.persisted - 520) <= 12,
  JSON.stringify(dragFlow).slice(0, 200));
check('49/13: a double click resets the dock to the 420px default (chatDockWidth null)',
  Math.abs(dragFlow.w2 - 420) <= 8 && dragFlow.persisted2 === null,
  JSON.stringify(dragFlow).slice(0, 200));

/* ================= part 11: the selection markers ================= */

const accentFlow = await evalJs(`(async () => {
  // switch to a session row so one is active
  document.querySelectorAll('#sessionList .session-item')[0]?.click();
  await new Promise((r) => setTimeout(r, 400));
  const activeItem = document.querySelector('#sessionList .session-item.active');
  const itemBar = activeItem ? getComputedStyle(activeItem, '::before').content : 'missing';
  // select the long project: its header becomes active
  const head = [...document.querySelectorAll('#sessionList .s-group-head')].find((h) => /ui-polish-a-very-long/.test(h.textContent));
  head?.click();
  await new Promise((r) => setTimeout(r, 300));
  // row 49 part 14: with the project active, the New session button carries
  // its name - one line, ellipsis, the full label in the title
  const nsBtn = document.querySelector('#btnNewSession');
  const nsLab = document.querySelector('#btnNewSessionLabel');
  const nsCs = nsLab ? getComputedStyle(nsLab) : null;
  const nsRes = {
    label: nsLab?.textContent ?? '',
    title: nsLab?.getAttribute('title') ?? '',
    whiteSpace: nsCs?.whiteSpace ?? '',
    textOverflow: nsCs?.textOverflow ?? '',
    btnH: nsBtn ? Math.round(nsBtn.getBoundingClientRect().height) : 0,
    clipped: nsLab ? nsLab.scrollWidth > nsLab.clientWidth + 1 : false
  };
  const activeHead = document.querySelector('#sessionList .s-group-head.active');
  const headBar = activeHead ? getComputedStyle(activeHead, '::before').content : 'missing';
  const probe = document.createElement('div');
  probe.style.background = 'var(--accent-soft)';
  probe.style.color = 'var(--accent)';
  document.body.appendChild(probe);
  const softBg = getComputedStyle(probe).backgroundColor;
  const accentFg = getComputedStyle(probe).color;
  const radius = getComputedStyle(activeHead).borderRadius;
  const rowRadius = getComputedStyle(document.querySelector('#sessionList .session-item')).borderRadius;
  probe.remove();
  // snapshot at once: getComputedStyle returns a LIVE object; reading it in
  // the return below (after the theme toggles) would report the later
  // theme's value. Poll with forced reflows until the head's computed
  // background lands (the hidden window throttles frames).
  let headBg = '';
  let headColor = '';
  for (let i = 0; i < 20; i++) {
    void document.body.offsetHeight;
    const ah = document.querySelector('#sessionList .s-group-head.active');
    headBg = ah ? getComputedStyle(ah).backgroundColor : '';
    headColor = ah ? getComputedStyle(ah).color : '';
    if (headBg && headBg === softBg) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  const dark = document.documentElement.getAttribute('data-theme') ?? document.body.getAttribute('data-theme') ?? 'default';
  // switch the theme and wait for the attribute to actually change
  document.querySelector('#btnTheme')?.click();
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 100));
    if (document.documentElement.getAttribute('data-theme') !== dark) break;
  }
  await new Promise((r) => setTimeout(r, 400));
  const probe2 = document.createElement('div');
  probe2.style.background = 'var(--accent-soft)';
  probe2.style.color = 'var(--accent)';
  document.body.appendChild(probe2);
  const softBg2 = getComputedStyle(probe2).backgroundColor;
  const accentFg2 = getComputedStyle(probe2).color;
  probe2.remove();
  const themeAttr2 = document.documentElement.getAttribute('data-theme');
  // the head's computed background is stale in the hidden window until a
  // forced reflow lands it (probes are fresh elements, computed at once)
  let headBg2 = '';
  let headColor2 = '';
  for (let i = 0; i < 20; i++) {
    void document.body.offsetHeight;
    const ah = document.querySelector('#sessionList .s-group-head.active');
    headBg2 = ah ? getComputedStyle(ah).backgroundColor : '';
    headColor2 = ah ? getComputedStyle(ah).color : '';
    if (headBg2 && headBg2 === softBg2) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  const varOnHead2 = (() => {
    const ah = document.querySelector('#sessionList .s-group-head.active');
    return ah ? getComputedStyle(ah).getPropertyValue('--accent-soft').trim() : '';
  })();
  const varOnRoot2 = getComputedStyle(document.documentElement).getPropertyValue('--accent-soft').trim();
  document.querySelector('#btnTheme')?.click();
  await new Promise((r) => setTimeout(r, 200));
  return {
    itemBar, headBar,
    headBg, softBg,
    headColor, accentFg,
    radius, rowRadius, dark,
    nsRes,
    themeAttr2, varOnHead2, varOnRoot2,
    headBg2, softBg2,
    headColor2, accentFg2
  };
})()`).catch((e) => ({ evalError: String(e) }));
check('49/11: no left accent bars on the active session or project header',
  accentFlow.itemBar === 'none' && accentFlow.headBar === 'none', JSON.stringify(accentFlow).slice(0, 200));
check('49/14: the New session button is one line high with the long project name',
  accentFlow.nsRes?.btnH > 0 && accentFlow.nsRes?.btnH <= 44
    && /ui-polish-a-very-long/.test(accentFlow.nsRes?.label ?? ''),
  String(JSON.stringify(accentFlow.nsRes)).slice(0, 200));
check('49/14: the project name truncates with an ellipsis and the full label stays in the title',
  accentFlow.nsRes?.label.includes('ui-polish-a-very-long') === true
    && accentFlow.nsRes?.whiteSpace === 'nowrap' && accentFlow.nsRes?.textOverflow === 'ellipsis'
    && accentFlow.nsRes?.title === accentFlow.nsRes?.label && accentFlow.nsRes?.clipped === true,
  String(JSON.stringify(accentFlow.nsRes)).slice(0, 240));
check('49/11: the selected project header is tinted --accent-soft with --accent text, same radius as the rows (theme 1)',
  accentFlow.headBg === accentFlow.softBg && accentFlow.headColor === accentFlow.accentFg
    && accentFlow.radius === accentFlow.rowRadius,
  JSON.stringify(accentFlow).slice(0, 240));
check('49/11: the same tint holds in the other theme',
  accentFlow.headBg2 === accentFlow.softBg2 && accentFlow.headColor2 === accentFlow.accentFg2,
  JSON.stringify({ bg2: accentFlow.headBg2, soft2: accentFlow.softBg2, themeAttr2: accentFlow.themeAttr2, varOnHead2: accentFlow.varOnHead2, varOnRoot2: accentFlow.varOnRoot2 }).slice(0, 300));

/* ================= part 8: the drawer below the breakpoint ================= */

await sendCdp('Emulation.setDeviceMetricsOverride', { width: 760, height: 800, deviceScaleFactor: 1, mobile: false });
await sleep(500);
const drawerRes = await evalJs(`(async () => {
  const toggle = document.querySelector('#btnLeftToggle');
  const toggleVisible = getComputedStyle(toggle).display !== 'none';
  toggle.click();
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 100));
    if (document.querySelector('#leftPanel')?.classList.contains('open')) break;
  }
  const open = document.querySelector('#leftPanel')?.classList.contains('open') === true;
  const w = Math.round(document.querySelector('#leftPanel').getBoundingClientRect().width);
  return { toggleVisible, open, w, innerWidth: window.innerWidth };
})()`).catch((e) => ({ evalError: String(e) }));
check('49/8: below the breakpoint the menu button shows and opens the 288px drawer',
  drawerRes.toggleVisible === true && drawerRes.open === true && drawerRes.w === 288 && drawerRes.innerWidth === 760,
  JSON.stringify(drawerRes).slice(0, 200));
await sendCdp('Emulation.clearDeviceMetricsOverride');
await sleep(300);

/* ---- cleanup: the long project goes away ---- */

await evalJs(`(async () => {
  const api = window.purr;
  const list = await api.projects.list();
  const p = list.find((x) => /ui-polish-a-very-long/.test(x.name));
  if (p) await api.projects.remove({ id: p.id });
})()`).catch(() => undefined);

await cleanup();
console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
console.log('ALL_UI_POLISH_TESTS_PASSED');
process.exit(0);