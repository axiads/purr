#!/usr/bin/env node
// Interaction tests for the per-model config editor in the settings modal.
// Row 15 (model controls design sec. 5) pinned the old Models section; row 46
// parts 1-2 merged the models into the Connections section (one card per
// endpoint, the models expand inline under it) and restructured the editor
// (header name + endpoint, 'Output' group, 'Sampling' chips first with the
// seven fields under 'Advanced', 'server default' placeholders, save on
// blur). The invalid-number, empty-input, cap and not-detected rules are
// unchanged. The context-window field left the editor (QUESTIONS.md pick).
// Owner 2026-12-17: the models panel moved from Settings > AI > Advanced to
// each connection's Edit page (#connEditModels); the editor lost its header,
// its sampling 'Advanced' toggle (every field shows) and its Reset button;
// the open row's Edit becomes a close (X) and Custom focuses temperature.
//
// Runs the built app (out/) under an ISOLATED HOME and an isolated
// --user-data-dir and drives it over CDP, the same harness as
// test-settings-popover.mjs: the test process is named 'electron', not 'purr',
// so verify-runtime.mjs and the owner's running app are never touched, and
// nothing outside the temp home is read or written. The probed models come
// from an in-process fake OpenAI server seeded as a manual endpoint before
// launch (the detect.ts contract: GET /v1/models -> { data: [{ id }] }, while
// /api/tags must NOT answer with JSON or the server looks like Ollama).
//
// Every persisted claim is checked twice: through window.purr.settings.get()
// and through the purr-data.json file main wrote under the isolated home.
// External settings.set calls are always followed by a popover reopen: the
// renderer keeps its own settings copy and only re-reads it on open.
//
// Usage: npm run build && node scripts/test-model-settings.mjs
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, readFileSync, existsSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pickFreePort } from './runtime-harness.mjs';
const CLOSED_PORT = await pickFreePort(); // row 83: nothing listens there

const scriptDir = fileURLToPath(new URL('.', import.meta.url));
const root = join(scriptDir, '..');
let passed = 0;
let failed = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' :: ' + detail : ''}`);
  if (ok) passed++;
  else failed++;
};

const EP_ID = 'manual:row15-fake';
const EP_LABEL = 'Row 15 fake';
const MODEL_A = 'row15-alpha.gguf';
const MODEL_B = 'row15-beta.gguf';
const KEY_A = `${EP_ID}::${MODEL_A}`;
const KEY_B = `${EP_ID}::${MODEL_B}`;
// owner 2026-12-17: the configs of models the probe did not list show on
// their own connection's Edit page, so the orphan lives on EP_ID
const ORPHAN_KEY = `${EP_ID}::ghost-model`;
const DEFAULT_PROMPT = "Reply in the same language as the user's message.";
// the editor selector, reused by every in-page call below
const EDITOR_Q = `#settingsPop [data-role="model-editor"][data-model-key="${KEY_A}"]`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (!existsSync(join(root, 'out/renderer/index.html'))) {
  check('model-settings: the app is built (run npm run build first)', false, join(root, 'out/renderer/index.html'));
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(1);
}

/* ---------------- the fake OpenAI engine (in process) ---------------- */

const engineServer = createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  if (req.method === 'GET' && url.pathname === '/v1/models') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ object: 'list', data: [{ id: MODEL_A }, { id: MODEL_B }] }));
    return;
  }
  // /api/tags must NOT answer with JSON: probeKind would call the server Ollama
  res.writeHead(404, { 'content-type': 'text/plain' });
  res.end('not found');
});

/* ---------------- CDP ---------------- */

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

function cdpSend(method, params = {}) {
  const id = ++msgId;
  const p = new Promise((res, rej) => pending.set(id, { res, rej }));
  ws.send(JSON.stringify({ id, method, params }));
  return p;
}

async function evalJs(expression) {
  const id = ++msgId;
  const p = new Promise((res, rej) => pending.set(id, { res, rej }));
  ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }));
  const r = await p;
  if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails.exception?.description ?? r.exceptionDetails).slice(0, 200));
  return r.result.value;
}

async function waitForCdp(port) {
  for (let i = 0; i < 60; i++) {
    try {
      const l = await fetch(`http://127.0.0.1:${port}/json`, { signal: AbortSignal.timeout(500) }).then((r) => r.json());
      const page = l.find((t) => t.type === 'page');
      if (page) return page.webSocketDebuggerUrl;
    } catch { /* inca porneste */ }
    await sleep(500);
  }
  return null;
}

async function waitBooted() {
  for (let i = 0; i < 60; i++) {
    try {
      if (await evalJs('!!(window.purr && window.purr.settings && window.purr.settings.get)')) return true;
    } catch { /* renderer-ul inca incarca */ }
    await sleep(250);
  }
  return false;
}

/* ---------------- app launch: isolated home, process group we own ---------------- */

const ELECTRON_BIN = join(root, 'node_modules/electron/dist/electron');

async function freePort(from) {
  for (let p = from; p < from + 30; p++) {
    try {
      await fetch(`http://127.0.0.1:${p}/json`, { signal: AbortSignal.timeout(250) });
      // something answers: not free
    } catch {
      return p;
    }
  }
  return from;
}

const home = mkdtempSync(join(tmpdir(), 'purr-model-settings-'));
let child = null;
let enginePort = 0;

function launchApp(port) {
  const env = { ...process.env, HOME: home, DISPLAY: process.env.DISPLAY || ':0',
    // row 83: Settings > AI reads the engines on every open; in the hidden
    // test mode their default ports map onto a closed port (11434/1234/8080
    // never touched)
    PURR_TEST_HIDDEN: '1', PURR_TEST_PROBE_PORTS: `11434=${CLOSED_PORT},1234=${CLOSED_PORT},8080=${CLOSED_PORT}` };
  // ELECTRON_RUN_AS_NODE din sesiune ar face binarul sa ruleze ca Node simplu (see verify-runtime)
  delete env.ELECTRON_RUN_AS_NODE;
  return spawn(ELECTRON_BIN, ['.', `--remote-debugging-port=${port}`, `--user-data-dir=${join(home, '.config/purr')}`, '--no-sandbox'], {
    cwd: root, env, stdio: 'ignore', detached: true,
  });
}

function stopApp() {
  if (!child) return;
  try { process.kill(-child.pid, 'SIGTERM'); } catch { try { child.kill('SIGTERM'); } catch { /* deja mort */ } }
  child = null;
}

async function cleanup() {
  stopApp();
  engineServer.close();
  await sleep(1500);
  for (let i = 0; i < 6; i++) {
    try { rmSync(home, { recursive: true, force: true }); return; } catch { await sleep(500); }
  }
  console.log(`WARN could not remove the temp home: ${home}`);
}

process.on('exit', () => {
  stopApp();
  try { engineServer.close(); } catch { /* cleanup() reia */ }
  try { rmSync(home, { recursive: true, force: true }); } catch { /* cleanup() reia */ }
});

/* ---------------- the run ---------------- */

if (!existsSync(ELECTRON_BIN)) {
  check('model-settings: electron binary present (npm install first)', false, ELECTRON_BIN);
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(1);
}

enginePort = await freePort(9477);
await new Promise((resolve, reject) => {
  engineServer.once('error', reject);
  engineServer.listen(enginePort, '127.0.0.1', resolve);
});

// the seeded profile: the fake engine as a manual endpoint, so the boot probe
// lists its models under this endpoint's id (detect.ts candidates())
const dataDir = join(home, '.config/purr');
mkdirSync(dataDir, { recursive: true });
const dataFile = join(dataDir, 'purr-data.json');
writeFileSync(dataFile, JSON.stringify({
  version: 3,
  theme: 'dark',
  selectedModel: MODEL_A,
  selectedProvider: EP_ID,
  currentId: 'sess-row15',
  sessions: [
    { id: 'sess-row15', title: 'Row 15 test', mode: 'chat', files: [], workFolder: null, created: 1700000000000, messages: [] },
  ],
  settings: {
    endpoints: [{ id: EP_ID, kind: 'openai', baseUrl: `http://127.0.0.1:${enginePort}`, label: EP_LABEL, detected: 'manual', online: false }],
    defaultModel: MODEL_A,
    contextReserveTokens: 1024,
    speedDivisor: 4,
    confirmDestructive: true,
    maxSteps: 12,
    systemPrompt: DEFAULT_PROMPT,
    fetchUrls: true,
    modelConfigs: [],
  },
  projects: [],
  migrations: ['v1-to-v2', 'v2-to-v3'],
}, null, 2));

const readData = () => { try { return JSON.parse(readFileSync(dataFile, 'utf8')); } catch { return null; } };
const diskConfigs = () => (readData()?.settings?.modelConfigs ?? []).map((c) => c.key);

let port = await freePort(9377);
child = launchApp(port);
let wsUrl = await waitForCdp(port);
if (!wsUrl) {
  check('model-settings: app launches with CDP under an isolated HOME', false, `no CDP page on port ${port}; see out/ build`);
  await cleanup();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(1);
}
check('model-settings: app launches with CDP under an isolated HOME', true);
await connectCdp(wsUrl);
check('model-settings: renderer boots with the purr API', await waitBooted());

// every toast the app raises from now on, with its icon, for the toast checks
await evalJs(`(() => {
  window.__row15Toasts = [];
  new MutationObserver((recs) => {
    for (const r of recs) for (const n of r.addedNodes) {
      if (n.nodeType === 1 && n.classList && n.classList.contains('toast')) {
        window.__row15Toasts.push({ ico: n.querySelector('.t-ico')?.textContent ?? '', text: n.textContent ?? '' });
      }
    }
  }).observe(document.querySelector('#toasts'), { childList: true });
  return true;
})()`);
const toastCount = () => evalJs(`window.__row15Toasts.length`);
const toastsSince = async (mark) => evalJs(`window.__row15Toasts.slice(${mark})`);

// open the settings modal and wait for the probed models to render: row 46
// part 1 merged the models into the Connections section; row 49 part 5 made
// the card itself the toggle (the 'Models (N)' button is gone), so the card
// head is clicked before the rows appear
async function openPop() {
  // the boot probe populates the engine store a moment AFTER the renderer
  // boots, and the modal renders that store when it opens (a snapshot: a
  // probe landing later does not re-render an open modal). Wait for the
  // store before opening - without this the row checks raced the boot probe
  // and failed under load (row 34 REPORT.md, "Existing tests changed").
  await evalJs(`(async () => {
    const t0 = performance.now();
    while (performance.now() - t0 < 12000) {
      try {
        const st = await window.purr.engine.status();
        if ((st.models ?? []).length > 0) return true;
      } catch { /* the API is not up yet */ }
      await new Promise((r) => setTimeout(r, 200));
    }
    return false;
  })()`);
  await evalJs(`document.querySelector('#btnSettings').click()`);
  // owner 2026-12-17: the per-model settings left Settings > AI > Advanced;
  // they live on the connection's Edit page (#connEditModels), opened by the
  // Edit button of its card in Settings > AI
  const ready = await evalJs(`(async () => {
    const pop = document.querySelector('#settingsPop');
    for (let i = 0; i < 80; i++) {
      await new Promise((r) => setTimeout(r, 100));
      if (!document.querySelector('#connWizardModal').classList.contains('open')) {
        pop.querySelector('[data-act="edit-conn"][data-conn="${EP_ID}"]')?.click();
      }
      if (pop.querySelector('#connEditModels [data-model-key="${KEY_A}"]')) return true;
    }
    return false;
  })()`);
  if (!ready) return false;
  await sleep(150);
  return true;
}
async function closePop() {
  await evalJs(`document.querySelector('#btnSettingsPopClose').click()`);
  await sleep(150);
}
// an external settings.set changed the store behind the renderer's back: the
// popover reopen re-reads settings, so the next UI edit does not send stale data
async function resync() {
  await closePop();
  return openPop();
}

check('model-settings: the popover renders the probed models', await openPop());

/* ---- in-page helpers ---- */

const setField = (key, field, value) => evalJs(`(() => {
  const ed = document.querySelector('#settingsPop [data-role="model-editor"][data-model-key=${JSON.stringify(key)}]');
  if (!ed) return 'no editor';
  const el = ed.querySelector('[data-field=${JSON.stringify(field)}]');
  if (!el) return 'no field';
  el.value = ${JSON.stringify(value)};
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return 'ok';
})()`);
const readField = (key, field) => evalJs(`(() => {
  const ed = document.querySelector('#settingsPop [data-role="model-editor"][data-model-key=${JSON.stringify(key)}]');
  return ed ? ed.querySelector('[data-field=${JSON.stringify(field)}]')?.value ?? null : null;
})()`);
const readPlaceholder = (key, field) => evalJs(`(() => {
  const ed = document.querySelector('#settingsPop [data-role="model-editor"][data-model-key=${JSON.stringify(key)}]');
  return ed ? ed.querySelector('[data-field=${JSON.stringify(field)}]')?.placeholder ?? null : null;
})()`);
const cfgOf = (key) => evalJs(`(async () => {
  const s = await window.purr.settings.get();
  return (s.modelConfigs ?? []).find((c) => c.key === ${JSON.stringify(key)}) ?? null;
})()`);
const configCount = () => evalJs(`(async () => ((await window.purr.settings.get()).modelConfigs ?? []).length)()`);
// wait until the persisted state satisfies the predicate (the editor saves go
// through one queued chain; a poll beats a guessed sleep). Package 66: main
// updates its in-memory settings BEFORE the disk write of settings:set, so
// settings.get can see a save whose reply has not reached the renderer yet
// (slow disks: the GitHub runners). The wait therefore also waits for the
// write on disk and then lets the renderer take the reply and re-render (two
// in-page IPC round trips) before the caller reads the editor or the toasts.
async function waitCfg(key, predicate, timeoutMs = 6000) {
  await waitCfgMain(key, predicate, timeoutMs);
  const pred = new Function('cfg', `return (${predicate});`);
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (pred((readData()?.settings?.modelConfigs ?? []).find((c) => c.key === key) ?? null)) break;
    await sleep(50);
  }
  await evalJs(`(async () => {
    for (let i = 0; i < 2; i++) {
      await window.purr.settings.get();
      await new Promise((r) => setTimeout(r, 20));
    }
    return true;
  })()`);
  return cfgOf(key);
}
function waitCfgMain(key, predicate, timeoutMs) {
  return evalJs(`(async () => {
    const t0 = performance.now();
    let cfg = null;
    while (performance.now() - t0 < ${timeoutMs}) {
      const s = await window.purr.settings.get();
      cfg = (s.modelConfigs ?? []).find((c) => c.key === ${JSON.stringify(key)}) ?? null;
      if (${predicate}) return cfg;
      await new Promise((r) => setTimeout(r, 100));
    }
    return cfg;
  })()`);
}

/* ---- R01 (row 46 part 1, owner 2026-12-17): the connection's Edit page
   holds its models panel, one .ep-row per probed model ---- */

const block = await evalJs(`(() => {
  const pop = document.querySelector('#settingsPop');
  const labs = [...pop.querySelectorAll('.pop-lab > span')].map((s) => s.textContent);
  const panel = pop.querySelector('#connEditModels [data-role="conn-models-panel"]');
  const rows = panel ? [...panel.querySelectorAll('.ep-row[data-model-key]')].map((r) => ({
    key: r.getAttribute('data-model-key'),
    name: r.querySelector('.ep-name')?.textContent ?? '',
    badges: [...r.querySelectorAll('.m-badge')].map((b) => b.textContent),
    edit: r.querySelector('[data-role="model-edit"]')?.textContent ?? '',
    editRole: r.querySelector('[data-role="model-edit"]')?.getAttribute('data-role') ?? '',
  })) : [];
  const navLabels = [...pop.querySelectorAll('.set-nav-item')].map((s) => s.textContent.trim());
  const advLabs = [...pop.querySelectorAll('#aiAdvanced .st-h3')].map((s) => s.textContent.trim());
  const oldList = !!pop.querySelector('#settingsEndpoints, #btnAddConnection, #settingsModelsAbsent');
  return { labs, rows, panel: !!panel, navLabels, advLabs, oldList };
})()`);
check('row83: no Models nav section; the first section is AI (it holds the connections)',
  !block.navLabels.includes('Models') && block.navLabels[0] === 'AI',
  JSON.stringify(block.navLabels));
check('owner 2026-12-17: the models panel lives on the connection\'s Edit page; Advanced has no connections list',
  block.panel === true && block.oldList === false && !block.advLabs.includes('Connections and per-model settings') && !block.labs.includes('models'),
  JSON.stringify({ labs: block.labs, adv: block.advLabs, oldList: block.oldList }));
const rowA = block.rows.find((r) => r.key === KEY_A);
const rowB = block.rows.find((r) => r.key === KEY_B);
check('row15 (owner 2026-12-17): one row per probed model with name and Edit, no connection badge',
  !!rowA && !!rowB && rowA.name === MODEL_A && !rowA.badges.includes(EP_LABEL) && rowA.edit === 'Edit' && rowA.editRole === 'model-edit'
    && rowB.name === MODEL_B && !rowB.badges.includes(EP_LABEL),
  JSON.stringify({ rows: block.rows }).slice(0, 300));

/* ---- R02/R03 (row 46 part 2): Edit expands the restructured editor ---- */

await evalJs(`document.querySelector('#settingsPop [data-model-key=${JSON.stringify(KEY_A)}] [data-role="model-edit"]').click()`);
check('owner 2026-12-17: the open row\'s Edit becomes a close (X)',
  await evalJs(`(() => { const b = document.querySelector('#settingsPop .ep-row[data-model-key=${JSON.stringify(KEY_A)}] [data-role="model-edit"]'); return !!b && b.textContent === '' && b.getAttribute('aria-expanded') === 'true' && /^Close/.test(b.getAttribute('aria-label') ?? ''); })()`));
// review-1 F1: the Edit click re-renders the block, detaching its own button
// before the click reaches the document's outside-click handler; the modal
// must stay open (a real user click bubbles exactly like this one)
check('row15: clicking Edit keeps the settings modal open',
  await evalJs(`document.querySelector('#settingsPop').classList.contains('open')`));
const editor = await evalJs(`(() => {
  const ed = document.querySelector('${EDITOR_Q}');
  if (!ed) return null;
  return {
    head: !!ed.querySelector('[data-role="mc-head"]'),
    fields: [...ed.querySelectorAll('[data-field]')].map((el) => el.getAttribute('data-field')),
    // row 34 (B): the native select is a custom dropdown; the options are the
    // role=option rows of its listbox (same labels, same order)
    thinkOptions: [...(ed.querySelector('[data-field="reasoning"]')?.querySelectorAll('[role="option"]') ?? [])].map((o) => o.textContent),
    // row 46 part 2: the preset chips come FIRST and carry the 'Custom' chip
    presets: [...ed.querySelectorAll('[data-preset]')].map((b) => b.textContent),
    reset: !!ed.querySelector('[data-role="model-reset"]'),
    advanced: !!ed.querySelector('[data-role="mc-advanced"]'),
    groupLabels: [...ed.children].filter((el) => el.textContent === 'Output' || el.textContent === 'Sampling').map((el) => el.textContent),
    maxPlaceholder: ed.querySelector('[data-field="maxOutputTokens"]')?.placeholder ?? '',
    agentPlaceholder: ed.querySelector('[data-field="agentTurnTokens"]')?.placeholder ?? '',
    ctxField: !!ed.querySelector('[data-field="contextWindow"]'),
  };
})()`);
check('owner 2026-12-17: the editor has no header (the row above names the model)',
  editor?.head === false, JSON.stringify({ head: editor?.head }));
check('owner 2026-12-17: the editor has the Output group, the Sampling chips first with Custom, no Advanced toggle and no Reset',
  !!editor && JSON.stringify(editor.groupLabels) === JSON.stringify(['Output', 'Sampling'])
    && JSON.stringify(editor.presets) === JSON.stringify(['Server default', 'Precise', 'Balanced', 'Creative', 'Custom'])
    && editor.advanced === false && editor.ctxField === true && editor.reset === false,
  JSON.stringify(editor).slice(0, 400));
check('row46: the thinking dropdown keeps the Auto/Off/Low/Medium/High options',
  JSON.stringify(editor?.thinkOptions) === JSON.stringify(['Auto', 'Off', 'Low', 'Medium', 'High']),
  JSON.stringify(editor?.thinkOptions));
check('row46: one placeholder wording everywhere - server default',
  editor?.maxPlaceholder === 'server default' && editor?.agentPlaceholder === 'server default',
  JSON.stringify({ max: editor?.maxPlaceholder, agent: editor?.agentPlaceholder }));
// owner 2026-12-17: the seven sampling fields show directly (no Advanced toggle)
check('owner 2026-12-17: every field, the seven sampling ones included, shows without a click',
  JSON.stringify(editor?.fields) === JSON.stringify(['contextWindow', 'maxOutputTokens', 'agentTurnTokens', 'reasoning', 'temperature', 'topP', 'topK', 'minP', 'repeatPenalty', 'presencePenalty', 'seed']),
  JSON.stringify(editor?.fields));
// owner 2026-12-17: Custom takes the user to the temperature field
await evalJs(`(document.activeElement?.blur(), document.querySelector('${EDITOR_Q} [data-preset="custom"]').click(), true)`);
check('owner 2026-12-17: Custom focuses the temperature field',
  (await evalJs(`document.activeElement?.getAttribute('data-field') ?? null`)) === 'temperature',
  String(await evalJs(`document.activeElement?.getAttribute('data-field') ?? null`)));
await evalJs(`(document.activeElement?.blur(), true)`);
check('row46: the sampling inputs use the same server-default placeholder',
  (await readPlaceholder(KEY_A, 'temperature')) === 'server default',
  String(await readPlaceholder(KEY_A, 'temperature')));

/* ---- review-1 F2: the row 15 context-window override stays editable ---- */
check('row46 review-1 F2: the context window input sits in the Output group with the server-default placeholder',
  (await readPlaceholder(KEY_A, 'contextWindow')) === 'server default',
  String(await readPlaceholder(KEY_A, 'contextWindow')));
check('row46 review-1 F2: the context window input accepts 32768', (await setField(KEY_A, 'contextWindow', '32768')) === 'ok');
{
  const ctxSaved = await waitCfg(KEY_A, 'cfg && cfg.contextWindow === 32768');
  check('row46 review-1 F2: the committed config carries contextWindow 32768', !!ctxSaved && ctxSaved.contextWindow === 32768, JSON.stringify(ctxSaved));
  check('row46 review-1 F2: clearing the context window input removes it', (await setField(KEY_A, 'contextWindow', '')) === 'ok');
  const ctxCleared = await waitCfg(KEY_A, '!cfg || cfg.contextWindow === undefined');
  check('row46 review-1 F2: the cleared config no longer carries contextWindow', ctxCleared === null || ctxCleared.contextWindow === undefined, JSON.stringify(ctxCleared));
}

/* ---- package 66: a clear committed while the previous save is still pending ----
   On the GitHub runners the disk write of settings:set is slow, so the clear
   above reached the editor before the 32768 save had answered; the editor
   compared '' with its pre-save copy ('not set'), called it unchanged and
   dropped it. Committing set, clear and a third field in ONE tick pins that
   window open on any machine: the third field is the last queued save, so
   once it is persisted the clear has run too and must have removed the
   context window. */
{
  const queued = await evalJs(`(() => {
    const ed = document.querySelector('${EDITOR_Q}');
    const ctx = ed?.querySelector('[data-field="contextWindow"]');
    const topK = ed?.querySelector('[data-field="topK"]');
    if (!ctx || !topK) return 'no field';
    ctx.value = '32768';
    ctx.dispatchEvent(new Event('change', { bubbles: true }));
    ctx.value = '';
    ctx.dispatchEvent(new Event('change', { bubbles: true }));
    topK.value = '7';
    topK.dispatchEvent(new Event('change', { bubbles: true }));
    return 'ok';
  })()`);
  const after = await waitCfg(KEY_A, 'cfg && cfg.sampling && cfg.sampling.topK === 7');
  check('pkg66: a clear committed before the previous save answered is not dropped',
    queued === 'ok' && !!after && after.contextWindow === undefined && after.sampling.topK === 7,
    JSON.stringify({ queued, after }));
  check('pkg66: the context window input shows the cleared value after the saves', (await readField(KEY_A, 'contextWindow')) === '');
  await setField(KEY_A, 'topK', '');
  check('pkg66: the editor is back to no config', (await waitCfg(KEY_A, '!cfg')) === null);
}

/* ---- package 68: the re-render after a save must not commit the focused field ----
   With the window focused (a visible run on a loaded desktop) and the focus in
   the context window field, every re-render after a queued save replaced the
   focused input and Chromium fired blur on it as it was removed. The blur
   committed the value that re-render had written (32768, an intermediate
   saved state), so 32768 came back after the clear, and every later save
   re-rendered, blurred and saved again. CDP focus emulation makes the page
   behave as focused on any machine (the hidden test window is never focused),
   so this fails deterministically without the fix. */
{
  await cdpSend('Emulation.setFocusEmulationEnabled', { enabled: true });
  const queued = await evalJs(`(() => {
    const ed = document.querySelector('${EDITOR_Q}');
    const ctx = ed?.querySelector('[data-field="contextWindow"]');
    const topK = ed?.querySelector('[data-field="topK"]');
    if (!ctx || !topK) return 'no field';
    ctx.focus();
    if (document.activeElement !== ctx || !document.hasFocus()) return 'not focused';
    ctx.value = '32768';
    ctx.dispatchEvent(new Event('change', { bubbles: true }));
    ctx.value = '';
    ctx.dispatchEvent(new Event('change', { bubbles: true }));
    topK.value = '7';
    topK.dispatchEvent(new Event('change', { bubbles: true }));
    return 'ok';
  })()`);
  const after = await waitCfg(KEY_A, 'cfg && cfg.sampling && cfg.sampling.topK === 7');
  await sleep(300);
  const mark68 = await toastCount();
  await sleep(1200);
  const later = await cfgOf(KEY_A);
  const savesWhileIdle = (await toastsSince(mark68)).length;
  check('pkg68: with the focus in the field, the re-renders after the queued saves do not bring 32768 back',
    queued === 'ok' && !!after && after.contextWindow === undefined && after.sampling.topK === 7
      && !!later && later.contextWindow === undefined,
    JSON.stringify({ queued, after, later }));
  check('pkg68: no save loop once the queued saves are done', savesWhileIdle === 0, `saves while idle: ${savesWhileIdle}`);
  check('pkg68: the focused context window input shows the cleared value',
    (await evalJs(`document.activeElement?.getAttribute('data-field') ?? null`)) === 'contextWindow'
      && (await readField(KEY_A, 'contextWindow')) === '');
  // a real blur of an input the user did not edit saves nothing
  await evalJs(`(document.activeElement?.blur(), true)`);
  // and a value the user did type still commits on blur alone (no change event)
  await evalJs(`(() => {
    const seed = document.querySelector('${EDITOR_Q} [data-field="seed"]');
    seed.focus();
    seed.value = '42';
    seed.blur();
    return true;
  })()`);
  const blurSaved = await waitCfg(KEY_A, 'cfg && cfg.sampling && cfg.sampling.seed === 42');
  check('pkg68: a typed value still commits on blur', !!blurSaved && blurSaved.sampling.seed === 42 && blurSaved.contextWindow === undefined, JSON.stringify(blurSaved));
  await cdpSend('Emulation.setFocusEmulationEnabled', { enabled: false });
  await setField(KEY_A, 'seed', '');
  await waitCfg(KEY_A, 'cfg && cfg.sampling && cfg.sampling.seed === undefined');
  await setField(KEY_A, 'topK', '');
  check('pkg68: the editor is back to no config', (await waitCfg(KEY_A, '!cfg')) === null);
}

/* ---- R10/R07: a valid number commits through settings:set to disk ---- */

let mark = await toastCount();
check('row15: the temperature input accepts 0.3', (await setField(KEY_A, 'temperature', '0.3')) === 'ok');
let saved = await waitCfg(KEY_A, 'cfg && cfg.sampling && cfg.sampling.temperature === 0.3');
check('row15: the committed config carries sampling.temperature 0.3', !!saved && saved.sampling.temperature === 0.3, JSON.stringify(saved));
check('row15: the input shows the normalized value after the save', (await readField(KEY_A, 'temperature')) === '0.3');
let newToasts = await toastsSince(mark);
check('row15: a committed field toasts the save without an error icon',
  newToasts.some((t) => t.text.includes('Model settings saved') && t.ico === '✓') && !newToasts.some((t) => t.text.includes('Could not save')),
  JSON.stringify(newToasts));

check('row15: top_k 40 joins the same config', (await setField(KEY_A, 'topK', '40')) === 'ok');
saved = await waitCfg(KEY_A, 'cfg && cfg.sampling && cfg.sampling.temperature === 0.3 && cfg.sampling.topK === 40');
check('row15: sampling keeps temperature and top_k together', !!saved && saved.sampling.temperature === 0.3 && saved.sampling.topK === 40, JSON.stringify(saved));

const disk = readData();
check('row15: the saved config is written to purr-data.json',
  JSON.stringify(disk?.settings?.modelConfigs) === JSON.stringify([{ key: KEY_A, sampling: { temperature: 0.3, topK: 40 } }]),
  JSON.stringify(disk?.settings?.modelConfigs));

/* ---- review-1 F2: Tab after a commit keeps the focus on the next field ---- */

// a user's Tab fires change on the field and moves the focus to the next one
// before the save resolves; the re-render after the save must not drop it
const tabbed = await evalJs(`(() => {
  const ed = document.querySelector('${EDITOR_Q}');
  const el = ed.querySelector('[data-field="minP"]');
  el.value = '0.05';
  el.dispatchEvent(new Event('change', { bubbles: true }));
  ed.querySelector('[data-field="repeatPenalty"]').focus();
  return document.activeElement?.getAttribute('data-field') ?? null;
})()`);
saved = await waitCfg(KEY_A, 'cfg && cfg.sampling && cfg.sampling.minP === 0.05');
await sleep(200);
check('row15: the focus stays on the next field after a commit re-renders the editor',
  tabbed === 'repeatPenalty' && !!saved
    && (await evalJs(`document.activeElement?.getAttribute('data-field') ?? null`)) === 'repeatPenalty',
  JSON.stringify({ tabbed, active: await evalJs(`document.activeElement?.getAttribute('data-field') ?? null`) }));
await setField(KEY_A, 'minP', '');
saved = await waitCfg(KEY_A, 'cfg && cfg.sampling && cfg.sampling.minP === undefined');
check('row15: the emptied min_p leaves the config', !!saved && saved.sampling.minP === undefined, JSON.stringify(saved));

/* ---- R06: an invalid number is not saved, never clamped, toasts with '!' ---- */

mark = await toastCount();
await setField(KEY_A, 'temperature', '5'); // outside 0..2
await sleep(500);
saved = await cfgOf(KEY_A);
newToasts = await toastsSince(mark);
check('row15: an out-of-range temperature is not saved and the input reverts',
  !!saved && saved.sampling.temperature === 0.3 && (await readField(KEY_A, 'temperature')) === '0.3',
  JSON.stringify({ saved, input: await readField(KEY_A, 'temperature') }));
check('row15: the out-of-range toast carries the ! icon and names the field',
  newToasts.some((t) => t.ico === '!' && t.text.includes('temperature')),
  JSON.stringify(newToasts));

mark = await toastCount();
await setField(KEY_A, 'temperature', 'abc'); // non-numeric
await sleep(500);
saved = await cfgOf(KEY_A);
newToasts = await toastsSince(mark);
check('row15: a non-numeric temperature is not saved and the input reverts',
  !!saved && saved.sampling.temperature === 0.3 && (await readField(KEY_A, 'temperature')) === '0.3',
  JSON.stringify({ saved, input: await readField(KEY_A, 'temperature') }));
check('row15: the non-numeric toast carries the ! icon and names the field',
  newToasts.some((t) => t.ico === '!' && t.text.includes('temperature')),
  JSON.stringify(newToasts));

// an integer field rejects a fraction (top_k must be an integer, section 1.1)
mark = await toastCount();
await setField(KEY_A, 'topK', '1.5');
await sleep(500);
saved = await cfgOf(KEY_A);
newToasts = await toastsSince(mark);
check('row15: a fractional top_k is not saved (integer field)',
  !!saved && saved.sampling.topK === 40 && newToasts.some((t) => t.ico === '!' && t.text.includes('top_k')),
  JSON.stringify({ saved, toasts: newToasts }));

/* ---- R07: empty means the field is not sent ---- */

await setField(KEY_A, 'temperature', ''); // empty: removed from the config
saved = await waitCfg(KEY_A, 'cfg && cfg.sampling && cfg.sampling.topK === 40 && cfg.sampling.temperature === undefined');
check('row15: an emptied temperature is removed, top_k stays', !!saved && saved.sampling.temperature === undefined && saved.sampling.topK === 40, JSON.stringify(saved));

await setField(KEY_A, 'topK', ''); // the last field: the config is no config
saved = await waitCfg(KEY_A, 'cfg === null');
check('row15: emptying the last field removes the whole config', saved === null, JSON.stringify(saved));
check('row15: the removed config is gone from purr-data.json too', !diskConfigs().includes(KEY_A), JSON.stringify(diskConfigs()));

/* ---- R04: a preset chip replaces the whole sampling and saves at once ---- */

await setField(KEY_A, 'temperature', '0.1');
await setField(KEY_A, 'topK', '5');
saved = await waitCfg(KEY_A, 'cfg && cfg.sampling && cfg.sampling.temperature === 0.1 && cfg.sampling.topK === 5');
check('row15: the seed config for the preset checks exists', !!saved, JSON.stringify(saved));

mark = await toastCount();
await evalJs(`document.querySelector('${EDITOR_Q} [data-preset="creative"]').click()`);
saved = await waitCfg(KEY_A, 'cfg && cfg.sampling && cfg.sampling.temperature === 1 && cfg.sampling.topP === 0.95 && cfg.sampling.topK === undefined');
check('row15: Creative replaces the WHOLE sampling (top_k gone) and saves at once',
  !!saved && saved.sampling.temperature === 1 && saved.sampling.topP === 0.95 && saved.sampling.topK === undefined,
  JSON.stringify(saved));
check('row15: the sampling inputs are filled from the preset',
  (await readField(KEY_A, 'temperature')) === '1' && (await readField(KEY_A, 'topP')) === '0.95' && (await readField(KEY_A, 'topK')) === '',
  JSON.stringify({ temp: await readField(KEY_A, 'temperature'), topP: await readField(KEY_A, 'topP'), topK: await readField(KEY_A, 'topK') }));
newToasts = await toastsSince(mark);
check('row15: the chip toasts its preset name', newToasts.some((t) => t.text.includes('Sampling set to Creative')), JSON.stringify(newToasts));

mark = await toastCount();
await evalJs(`document.querySelector('${EDITOR_Q} [data-preset="server"]').click()`);
saved = await waitCfg(KEY_A, 'cfg === null');
check('row15: Server default clears all seven sampling fields (the config goes)', saved === null, JSON.stringify(saved));
// CI (slower runners): the editor re-renders a beat after the config goes;
// wait for the inputs to clear (up to 5 s) instead of reading them once
for (let i = 0; i < 50; i++) {
  if ((await readField(KEY_A, 'temperature')) === '' && (await readField(KEY_A, 'topP')) === '' && (await readField(KEY_A, 'topK')) === '' && (await readField(KEY_A, 'seed')) === '') break;
  await new Promise((r) => setTimeout(r, 100));
}
check('row15: every sampling input is empty after Server default',
  (await readField(KEY_A, 'temperature')) === '' && (await readField(KEY_A, 'topP')) === '' && (await readField(KEY_A, 'topK')) === '' && (await readField(KEY_A, 'seed')) === '',
  JSON.stringify({ temp: await readField(KEY_A, 'temperature'), topP: await readField(KEY_A, 'topP'), topK: await readField(KEY_A, 'topK'), seed: await readField(KEY_A, 'seed') }));
newToasts = await toastsSince(mark);
check('row15: Server default toasts too', newToasts.some((t) => t.text.includes('Sampling set to Server default')), JSON.stringify(newToasts));

/* ---- R05 (owner 2026-12-17): no Reset button in the editor; a field
   cleared by hand removes the config ---- */

await setField(KEY_A, 'agentTurnTokens', '4096');
saved = await waitCfg(KEY_A, 'cfg && cfg.agentTurnTokens === 4096');
check('row15: agent turn tokens 4096 commits', !!saved && saved.agentTurnTokens === 4096, JSON.stringify(saved));
const resetShown = await evalJs(`!!document.querySelector('${EDITOR_Q} [data-role="model-reset"]')`);
check('owner 2026-12-17: no Reset in the editor, even while the model has a config', resetShown === false);
await setField(KEY_A, 'agentTurnTokens', '');
saved = await waitCfg(KEY_A, 'cfg === null');
check('owner 2026-12-17: clearing the last field by hand removes the config', saved === null, JSON.stringify(saved));

/* ---- R02: the default thinking select (row 46: the placeholder is the
   fixed 'server default' wording, no computed value any more) ---- */

await evalJs(`(() => {
  const ed = document.querySelector('${EDITOR_Q}');
  const sel = ed.querySelector('[data-field="reasoning"]');
  sel.value = 'low';
  sel.dispatchEvent(new Event('change', { bubbles: true }));
  return true;
})()`);
saved = await waitCfg(KEY_A, 'cfg && cfg.reasoning === "low"');
check('row15: default thinking Low saves reasoning low', !!saved && saved.reasoning === 'low', JSON.stringify(saved));

await evalJs(`(() => {
  const ed = document.querySelector('${EDITOR_Q}');
  const sel = ed.querySelector('[data-field="reasoning"]');
  sel.value = 'off';
  sel.dispatchEvent(new Event('change', { bubbles: true }));
  return true;
})()`);
saved = await waitCfg(KEY_A, 'cfg && cfg.reasoning === "off"');
check('row46: thinking off saves and the agent-turn placeholder stays server default',
  !!saved && saved.reasoning === 'off' && (await readPlaceholder(KEY_A, 'agentTurnTokens')) === 'server default',
  JSON.stringify({ saved, placeholder: await readPlaceholder(KEY_A, 'agentTurnTokens') }));

await evalJs(`(() => {
  const ed = document.querySelector('${EDITOR_Q}');
  const sel = ed.querySelector('[data-field="reasoning"]');
  sel.value = '';
  sel.dispatchEvent(new Event('change', { bubbles: true }));
  return true;
})()`);
saved = await waitCfg(KEY_A, 'cfg === null');
check('row15: Auto removes the reasoning and, with no field left, the config',
  saved === null && (await readPlaceholder(KEY_A, 'agentTurnTokens')) === 'server default',
  JSON.stringify({ saved, placeholder: await readPlaceholder(KEY_A, 'agentTurnTokens') }));

/* ---- R09: configs of absent models live under 'not detected' with Reset
   only (owner 2026-12-17: on their own connection's Edit page) ---- */

// the probed model gets a config first, so the orphan reset has to prove it
// leaves the other configs alone
await setField(KEY_A, 'temperature', '0.5');
saved = await waitCfg(KEY_A, 'cfg && cfg.sampling && cfg.sampling.temperature === 0.5');
check('row15: the seed config for the not-detected checks exists', !!saved, JSON.stringify(saved));
await evalJs(`(async () => {
  const s = await window.purr.settings.get();
  await window.purr.settings.set({ ...s, modelConfigs: [...s.modelConfigs, { key: '${ORPHAN_KEY}' }] });
  return true;
})()`);
check('model-settings: the popover reopens with the orphan config seeded', await resync());
const orphanRow = await evalJs(`(() => {
  const lab = document.querySelector('#connEditModels [data-role="models-absent-lab"]');
  const row = document.querySelector('#connEditModels [data-role="model-absent"][data-model-key=${JSON.stringify(ORPHAN_KEY)}]');
  return {
    labVisible: lab ? getComputedStyle(lab).display !== 'none' : false,
    row: row ? {
      name: row.querySelector('.ep-name')?.textContent ?? '',
      reset: !!row.querySelector('[data-role="model-reset"]'),
      edit: !!row.querySelector('[data-role="model-edit"]'),
    } : null,
  };
})()`);
check('row15: the absent model is listed under not detected with Reset only',
  orphanRow.labVisible && orphanRow.row?.name === 'ghost-model'
    && orphanRow.row?.reset === true && orphanRow.row?.edit === false,
  JSON.stringify(orphanRow));
await evalJs(`document.querySelector('#connEditModels [data-model-key=${JSON.stringify(ORPHAN_KEY)}] [data-role="model-reset"]').click()`);
saved = await waitCfg(ORPHAN_KEY, 'cfg === null');
check('row15: Reset on the not-detected row removes the config', saved === null, JSON.stringify(saved));
saved = await cfgOf(KEY_A);
check('row15: the probed model kept its config through the orphan reset', !!saved && saved.sampling.temperature === 0.5, JSON.stringify(saved));
// clean up: the probed model's config goes by clearing its field (no Reset
// in the editor since 2026-12-17); open the editor if the reopen closed it
await evalJs(`document.querySelector('${EDITOR_Q}') || document.querySelector('#settingsPop [data-model-key=${JSON.stringify(KEY_A)}] [data-role="model-edit"]').click()`);
await setField(KEY_A, 'temperature', '');
saved = await waitCfg(KEY_A, 'cfg === null');
check('row15: the probed model config is reset clean', saved === null, JSON.stringify(saved));

/* ---- R08: at the 50-config cap, Edit on a model without one shows the toast ---- */

await evalJs(`(async () => {
  const s = await window.purr.settings.get();
  const ghosts = [];
  for (let i = 0; i < 50; i++) ghosts.push({ key: '${EP_ID}::ghost-' + i });
  await window.purr.settings.set({ ...s, modelConfigs: ghosts });
  return true;
})()`);
check('model-settings: the popover reopens with the 50 seeded configs', await resync());
mark = await toastCount();
await evalJs(`document.querySelector('#settingsPop [data-model-key=${JSON.stringify(KEY_B)}] [data-role="model-edit"]').click()`);
await sleep(400);
newToasts = await toastsSince(mark);
const notExpanded = await evalJs(`!document.querySelector('#settingsPop [data-role="model-editor"][data-model-key=${JSON.stringify(KEY_B)}]')`);
const countAtCap = await configCount();
check('row15: at 50 configs, Edit on a model without one toasts and saves nothing',
  countAtCap === 50 && notExpanded && newToasts.some((t) => t.ico === '!' && t.text.includes('Too many model configurations; reset one first')),
  JSON.stringify({ countAtCap, notExpanded, toasts: newToasts }));

// reset one ghost from the not-detected list, then Edit expands
await evalJs(`document.querySelector('#connEditModels [data-model-key="${EP_ID}::ghost-0"] [data-role="model-reset"]').click()`);
await waitCfg(`${EP_ID}::ghost-0`, 'cfg === null');
await evalJs(`document.querySelector('#settingsPop [data-model-key=${JSON.stringify(KEY_B)}] [data-role="model-edit"]').click()`);
const expandsAfterReset = await evalJs(`!!document.querySelector('#settingsPop [data-role="model-editor"][data-model-key=${JSON.stringify(KEY_B)}]')`);
const countAfterReset = await configCount();
check('row15: at 49 configs Edit expands again', expandsAfterReset && countAfterReset === 49, JSON.stringify({ expandsAfterReset, countAfterReset }));
// clean up the ghosts; the reopen re-syncs the renderer's settings copy
await evalJs(`(async () => {
  const s = await window.purr.settings.get();
  await window.purr.settings.set({ ...s, modelConfigs: [] });
  return true;
})()`);
check('model-settings: the popover reopens after the cap cleanup', await resync());

/* ---- restart: the configs survive the app process ---- */

// KEY_B's editor is the expanded one (single expansion state); open KEY_A's
await evalJs(`document.querySelector('#settingsPop [data-model-key=${JSON.stringify(KEY_A)}] [data-role="model-edit"]').click()`);
await setField(KEY_A, 'temperature', '0.7');
await setField(KEY_A, 'seed', '12345');
saved = await waitCfg(KEY_A, 'cfg && cfg.sampling && cfg.sampling.temperature === 0.7 && cfg.sampling.seed === 12345');
check('row15: temperature 0.7 and seed 12345 commit before the restart',
  !!saved && saved.sampling.temperature === 0.7 && saved.sampling.seed === 12345, JSON.stringify(saved));
stopApp();
await sleep(2000);
port = await freePort(port + 1);
child = launchApp(port);
wsUrl = await waitForCdp(port);
if (!wsUrl) {
  check('model-settings: app restarts under the same isolated home', false, `no CDP page on port ${port}`);
  await cleanup();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(1);
}
await connectCdp(wsUrl);
await waitBooted();
saved = await cfgOf(KEY_A);
check('model-settings: the model config survives the app restart',
  !!saved && saved.sampling.temperature === 0.7 && saved.sampling.seed === 12345, JSON.stringify(saved));
check('model-settings: the popover reopens after the restart', await openPop());
await evalJs(`document.querySelector('#settingsPop [data-model-key=${JSON.stringify(KEY_A)}] [data-role="model-edit"]').click()`);
// owner 2026-12-17: the sampling fields show directly, no Advanced toggle
check('row15: the editor shows the persisted values after the restart',
  (await readField(KEY_A, 'temperature')) === '0.7' && (await readField(KEY_A, 'seed')) === '12345',
  JSON.stringify({ temp: await readField(KEY_A, 'temperature'), seed: await readField(KEY_A, 'seed') }));

await cleanup();
console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
console.log('ALL_MODEL_SETTINGS_TESTS_PASSED');
process.exit(0);