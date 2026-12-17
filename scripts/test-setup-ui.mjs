#!/usr/bin/env node
// Interaction tests for the row 21 setup UI: the first-run wizard (#setupModal)
// and (row 83) the Engines & models manager, now Settings > AI (aiSection.ts).
//
// Runs the built app (out/) under an ISOLATED HOME and an isolated
// --user-data-dir over CDP, with PURR_TEST_HIDDEN=1 (the renderer keeps
// painting and answering CDP while hidden) and PURR_TEST_NO_AUTO_PROBE=1 (the
// three default provider candidates drop, so the boot probe is deterministically
// offline and the wizard decision is testable). The fake release/HF server
// (scripts/fake-setup-server.mjs) backs every download through
// PURR_SETUP_TEST_ORIGIN: nothing here touches the real network and no real
// engine is installed (the llama.cpp release the fake serves is a Node script).
// Row 34 (D): every port comes from pickFreePort() (scripts/runtime-harness.mjs)
// - no fixed port anywhere in this script, so a parallel npm run test:runtime
// holding its dummies cannot collide with this run. The launched app gets the
// engine probes mapped onto fresh dead ports (never the defaults).
//
// Six boots on one profile, because the wizard only opens at boot and Skip
// dismisses it for good. Every boot runs with PURR_TEST_FAKE_HW (row 71: the
// faked RTX 3060 of the S3 fixture, honoured only with PURR_TEST_HIDDEN=1):
// the first screen must recommend Strata (owner rule 2026-12-16) whatever the
// test machine really has.
//   boot 1: the row-71 first screen renders (hardware summary, the big
//           'Recommended for your PC' card with the engine logo, the Other
//           options list with the disabled 'Too large' row), a recommendation
//           is selectable, 'I already have a server' opens the endpoints
//           settings without dismissing
//   boot 2: the wizard opens again (not dismissed); 'Use a cloud API' opens
//           the Connections add wizard; (boot 2b) Install runs step 2, the
//           failing step gets its Retry
//   boot 3: the llama.cpp recommendation (its catalog model pre-marked as
//           downloaded) completes [install, start] into step 3 "Ready"
//   boot 4: Skip closes the wizard and persists setupDismissed
//   boot 5: the wizard stays closed; Settings > AI carries the manager checks
//           (custom download validation + error + success, keep-running, HF
//           token, models folder row)
//
// Usage: npm run build && node scripts/test-setup-ui.mjs
import { spawn } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, readFileSync, existsSync, mkdirSync, writeFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pickFreePort } from './runtime-harness.mjs';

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

if (!existsSync(join(root, 'out/renderer/index.html'))) {
  check('setup-ui: the app is built (run npm run build first)', false, join(root, 'out/renderer/index.html'));
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(1);
}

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

/* ---------------- the fake release/HF server ---------------- */

const home = mkdtempSync(join(tmpdir(), 'purr-setup-ui-'));
const dataDir = join(home, '.config/purr');
const ELECTRON_BIN = join(root, 'node_modules/electron/dist/electron');
const setupPort = await pickFreePort();
const deadProbePorts = await Promise.all([pickFreePort(), pickFreePort(), pickFreePort()]);
const PROBE_PORTS_ENV = `11434=${deadProbePorts[0]},1234=${deadProbePorts[1]},8080=${deadProbePorts[2]}`;
const fake = spawn(process.execPath, [join(scriptDir, 'fake-setup-server.mjs')], {
  env: { ...process.env, FAKE_SETUP_PORT: String(setupPort) },
  stdio: 'ignore', detached: true,
});
let fakeUp = false;
for (let i = 0; i < 40; i++) {
  await sleep(250);
  try {
    const h = await fetch(`http://127.0.0.1:${setupPort}/health`, { signal: AbortSignal.timeout(400) }).then((r) => r.json());
    if (h?.ok) { fakeUp = true; break; }
  } catch { /* inca porneste */ }
}
check('setup-ui: the fake release/HF server started', fakeUp, `port ${setupPort}`);

/* ---------------- app launch: isolated home, process group we own ---------------- */

let child = null;
let cdpPort = 0;

function launchApp(port) {
  const env = {
    ...process.env,
    HOME: home,
    DISPLAY: process.env.DISPLAY || ':0',
    PURR_TEST_HIDDEN: '1',
    PURR_TEST_NO_AUTO_PROBE: '1',
    PURR_TEST_PROBE_PORTS: PROBE_PORTS_ENV,
    PURR_SETUP_TEST_ORIGIN: `http://127.0.0.1:${setupPort}`,
    // row 71: faked hardware for every boot (RTX 3060, 12 GB VRAM, 32 GB RAM,
    // the S3 fixture shape): the first screen must recommend Strata (owner
    // rule 2026-12-16) whatever the test machine really has. Honoured only
    // with PURR_TEST_HIDDEN=1 (hardware.ts, like the probe-port override).
    PURR_TEST_FAKE_HW: JSON.stringify({
      platform: 'linux', arch: 'x64', cpuModel: 'Fake Test CPU', cpuCores: 8,
      totalRamMiB: 32768, glibc: '2.35',
      gpus: [{ vendor: 'nvidia', name: 'NVIDIA GeForce RTX 3060', vramMiB: 12288, driver: '620.85.02', computeCap: '8.6' }],
      freeDiskMiB: 100000, notes: [],
    }),
  };
  // ELECTRON_RUN_AS_NODE din sesiune ar face binarul sa ruleze ca Node simplu
  delete env.ELECTRON_RUN_AS_NODE;
  return spawn(ELECTRON_BIN, ['.', `--remote-debugging-port=${port}`, `--user-data-dir=${dataDir}`, '--no-sandbox'], {
    cwd: root, env, stdio: 'ignore', detached: true,
  });
}

// review 1 (F5): the app's whole process group (Electron helpers and any engine
// it started) must be gone before the next boot reuses the profile and before
// the script exits: SIGTERM, wait, SIGKILL after 10 s, wait again.
function groupAlive(pid) {
  try { process.kill(-pid, 0); return true; } catch { return false; }
}
async function stopApp() {
  if (!child) return;
  const pid = child.pid;
  child = null;
  try { process.kill(-pid, 'SIGTERM'); } catch { /* deja mort */ }
  for (let i = 0; i < 100 && groupAlive(pid); i++) await sleep(100);
  if (groupAlive(pid)) {
    try { process.kill(-pid, 'SIGKILL'); } catch { /* deja mort */ }
    for (let i = 0; i < 50 && groupAlive(pid); i++) await sleep(100);
  }
  if (groupAlive(pid)) check('setup-ui: the app process group exited', false, `pgid ${pid}`);
}
function stopAppSync() {
  if (!child) return;
  try { process.kill(-child.pid, 'SIGKILL'); } catch { /* deja mort */ }
  child = null;
}

// boots the app on the same profile and waits until the boot provider probe has
// answered (the wizard decision happens right after it)
async function bootApp(label) {
  cdpPort = await pickFreePort();
  child = launchApp(cdpPort);
  const wsUrl = await waitForCdp(cdpPort);
  if (!wsUrl) throw new Error(`${label}: no CDP page on port ${cdpPort}`);
  await connectCdp(wsUrl);
  if (!(await waitBooted())) throw new Error(`${label}: the renderer did not boot`);
  await sleep(2500); // the boot probe + the wizard decision
}

async function cleanup() {
  await stopApp();
  try { process.kill(-fake.pid, 'SIGTERM'); } catch { try { fake.kill('SIGTERM'); } catch { /* deja mort */ } }
  await sleep(1200);
  for (let i = 0; i < 6; i++) {
    try { rmSync(home, { recursive: true, force: true }); return; } catch { await sleep(500); }
  }
  console.log(`WARN could not remove the temp home: ${home}`);
}

process.on('exit', () => {
  stopAppSync();
  try { process.kill(-fake.pid); } catch { /* cleanup() reia */ }
  try { rmSync(home, { recursive: true, force: true }); } catch { /* cleanup() reia */ }
});

if (!existsSync(ELECTRON_BIN)) {
  check('setup-ui: electron binary present (npm install first)', false, ELECTRON_BIN);
  await cleanup();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(1);
}

/* ---------------- the run ---------------- */

const modalOpen = () => evalJs(`document.querySelector('#setupModal')?.classList.contains('open') ?? false`);
const title = () => evalJs(`document.querySelector('#setupTitle')?.textContent ?? ''`);
const settings = () => evalJs(`(async () => await window.purr.settings.get())()`);
const taskRows = () => evalJs(`document.querySelectorAll('#settingsPop [data-task-card]').length`);
// review 1 (F4, frozen visual language): every class used inside #setupModal
// must already be defined by a rule of the app's stylesheet - no new class
const strayClasses = (root = '#setupModal') => evalJs(`(() => {
  const known = new Set();
  for (const sheet of document.styleSheets) {
    let rules = [];
    try { rules = [...sheet.cssRules]; } catch { continue; }
    const walk = (list) => { for (const r of list) { if (r.selectorText) for (const m of r.selectorText.matchAll(/\\.([A-Za-z_][\\w-]*)/g)) known.add(m[1]); if (r.cssRules) walk([...r.cssRules]); } };
    walk(rules);
  }
  const used = new Set();
  for (const el of document.querySelectorAll('${root}, ${root} *')) for (const c of el.classList) used.add(c);
  return [...used].filter((c) => !known.has(c));
})()`);
const toasts = () => evalJs(`[...document.querySelectorAll('.toast')].map((t) => t.textContent).join(' | ')`);
// row 69 (part 7): a message typed in the composer is answered by the engine
// the setup just connected (each fake answers with its own marker text)
async function chatAnswered(text, expected) {
  await evalJs(`(() => {
    const ta = document.querySelector('#composerInput');
    ta.value = ${JSON.stringify(text)};
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('#btnSend').click();
    return true;
  })()`);
  for (let i = 0; i < 100; i++) {
    const body = await evalJs(`document.querySelector('#chatColumn')?.innerText ?? ''`);
    if (body.includes(expected)) return { ok: true, body: '' };
    await sleep(200);
  }
  return { ok: false, body: (await evalJs(`document.querySelector('#chatColumn')?.innerText ?? ''`)).slice(-300) };
}
// row 69: the last task row's progress as the dialog shows it
// row 83: the task cards of Settings > AI (downloads, engine tasks); the
// phase is the card's data-phase, the name its label + what it acts on
const lastRowProgress = () => evalJs(`(() => {
  const rows = [...document.querySelectorAll('#settingsPop [data-task-card]')].filter((r) => r.getClientRects().length > 0);
  const last = rows[rows.length - 1];
  const bar = last?.querySelector('.st-bar > span');
  return {
    rows: rows.length,
    name: last?.getAttribute('data-task-name') ?? '',
    badge: last?.getAttribute('data-phase') ?? '',
    width: bar ? (bar.classList.contains('indet') ? 100 : parseFloat(bar.style.width)) : -1,
    indet: bar ? bar.classList.contains('indet') : false,
    stats: last?.querySelector('[data-role="task-stats"]')?.textContent ?? '',
    log: last?.querySelector('[data-role="task-log"]')?.textContent ?? '',
  };
})()`);
// row 83: Settings > AI (the old manager modal) opens on the AI section with
// its Advanced part open; aiPage() names the page shown
const settingsOpen = () => evalJs(`document.querySelector('#settingsPop')?.classList.contains('open') ?? false`);
async function openAi() {
  if (!(await settingsOpen())) await evalJs(`document.querySelector('#btnSettings').click()`);
  await sleep(250);
  await evalJs(`document.querySelector('.set-nav-item[data-section="ai"]').click()`);
  await evalJs(`(() => { const d = document.querySelector('#aiAdvanced'); if (d) d.open = true; return true; })()`);
  await sleep(1200);
}
// owner 2026-12-17: no Change model button; the engine card's 'Get more
// models for <engine>' opens 'Models for <engine>' with that engine's models
async function openStore(engineId = 'llamacpp') {
  await openAi();
  const q = `[data-engine-card="${engineId}"] [data-act="open-models"][data-engine="${engineId}"]`;
  for (let i = 0; i < 40 && !(await evalJs(`!!document.querySelector('${q}')`)); i++) await sleep(150);
  await evalJs(`document.querySelector('${q}')?.click()`);
  await sleep(500);
}
const engineNames = () => evalJs(`[...document.querySelectorAll('[data-engine-card] .st-name')].map((e) => e.textContent.trim()).join(',')`);

try {
  /* ---- boot 1: step 1 renders, selection, 'I already have a server' ---- */
  await bootApp('boot 1');
  check('setup-ui: the wizard opened at boot (no provider online, not dismissed)', await modalOpen(), await title());
  check('setup-ui: step 1 is titled "Get started"', /Get started/.test(await title()), await title());

  // row 71 part 2: the first screen is the hardware summary + the big
  // 'Recommended for your PC' card + the compact 'Other options' list; with
  // the faked RTX 3060 the recommendation is Strata (owner rule 2026-12-16)
  const step1 = await evalJs(`(() => {
    const rec = document.querySelector('#setupBody [data-rec="0"]');
    const other = document.querySelector('#setupOtherOptions');
    return {
      hwSummary: document.querySelector('#setupHwSummary')?.textContent ?? '',
      recEngine: rec?.querySelector('[data-role="rec-engine"]')?.textContent.trim() ?? '',
      recBadge: rec?.querySelector('.m-badge')?.textContent ?? '',
      recLogoSvg: !!rec?.querySelector('[data-role="rec-logo"] svg'),
      recModel: rec?.querySelector('[data-role="rec-model"]')?.textContent ?? '',
      recMeta: rec?.querySelector('[data-role="rec-meta"]')?.textContent ?? '',
      recWhy: rec?.querySelector('[data-role="rec-why"]')?.textContent ?? '',
      recPressed: rec?.getAttribute('aria-pressed') ?? '',
      recs: document.querySelectorAll('#setupBody [data-rec]').length,
      have: document.querySelector('#setupHaveServer')?.textContent.trim() ?? '',
      haveInOther: !!other?.querySelector('#setupHaveServer'),
      cloud: document.querySelector('#setupUseCloudApi')?.textContent.trim() ?? '',
      cloudInOther: !!other?.querySelector('#setupUseCloudApi'),
      tooLarge: [...document.querySelectorAll('#setupOtherOptions [data-toolarge]')].map((r) => r.getAttribute('aria-disabled')),
      tooLargeBadge: document.querySelector('#setupOtherOptions [data-toolarge] .m-badge')?.textContent ?? '',
      skip: document.querySelector('#setupSkip')?.textContent.trim() ?? '',
      install: document.querySelector('#setupInstall')?.textContent.trim() ?? '',
      installDisabled: document.querySelector('#setupInstall')?.disabled ?? null,
    };
  })()`);
  check('setup-ui: step 1 shows the hardware summary (faked RTX 3060, owner wording)',
    /NVIDIA GeForce RTX 3060/.test(step1.hwSummary) && /12 GB VRAM/.test(step1.hwSummary) && /32 GB RAM/.test(step1.hwSummary),
    step1.hwSummary);
  check('setup-ui: the recommended card names Strata with logo, model, size, VRAM and the RTX 30 why',
    step1.recEngine === 'Strata' && step1.recBadge === 'Recommended' && step1.recLogoSvg === true &&
    /Qwen3\.6-35B-A3B UD-Q4_K_XL/.test(step1.recModel) && /download 21\.3 GiB/.test(step1.recMeta) && /needs 12 GB VRAM and 32 GB RAM/.test(step1.recMeta) &&
    step1.recWhy === 'Strata is the fastest engine for RTX 30 cards',
    JSON.stringify(step1).slice(0, 300));
  check('setup-ui: step 1 carries the recommendations, first one selected', step1.recs >= 1 && step1.recPressed === 'true', JSON.stringify({ recs: step1.recs, first: step1.recPressed }));
  const stray1 = await strayClasses();
  check('setup-ui: step 1 uses only classes the stylesheet defines (frozen visual language)', stray1.length === 0, JSON.stringify(stray1));
  check('setup-ui: the Other options list carries the server/cloud escapes and a disabled Too large row',
    step1.haveInOther && /I already have a server/.test(step1.have) && step1.cloudInOther && /Use a cloud API/.test(step1.cloud) &&
    step1.tooLarge.length >= 1 && step1.tooLarge.every((d) => d === 'true') && step1.tooLargeBadge === 'Too large',
    JSON.stringify(step1).slice(0, 300));
  check('setup-ui: the foot has Skip and an enabled Install', step1.skip === 'Skip' && step1.install === 'Install' && step1.installDisabled === false, JSON.stringify(step1));

  // selecting another recommendation moves the pressed state (and with a single
  // card, clicking it keeps it pressed)
  const picked = await evalJs(`(() => {
    const cards = [...document.querySelectorAll('#setupBody [data-rec]')];
    if (cards.length < 2) { cards[0]?.click(); return { count: cards.length, pressed: cards.map((c) => c.getAttribute('aria-pressed')).join(',') }; }
    cards[1].click();
    return { count: cards.length, pressed: [...document.querySelectorAll('#setupBody [data-rec]')].map((c) => c.getAttribute('aria-pressed')).join(',') };
  })()`);
  // one card: clicking it keeps it pressed; several: only the clicked one
  const expectedPressed = picked.count < 2
    ? 'true'
    : Array.from({ length: picked.count }, (_, i) => (i === 1 ? 'true' : 'false')).join(',');
  check('setup-ui: clicking a recommendation selects it (aria-pressed)', picked.pressed === expectedPressed, JSON.stringify(picked));

  // 'I already have a server' opens the endpoints settings and does NOT dismiss
  await evalJs(`document.querySelector('#setupHaveServer').click()`);
  await sleep(400);
  const haveServer = await evalJs(`(() => ({
    popOpen: document.querySelector('#settingsPop')?.classList.contains('open') ?? false,
    modalOpen: document.querySelector('#setupModal')?.classList.contains('open') ?? false,
  }))()`);
  const s1 = await settings();
  check('setup-ui: "I already have a server" opens the settings popover and closes the wizard', haveServer.popOpen && !haveServer.modalOpen, JSON.stringify(haveServer));
  check('setup-ui: "I already have a server" does not set setupDismissed', !s1.setupDismissed, String(s1.setupDismissed));
  // close the popover for the restart
  await evalJs(`document.querySelector('#btnSettingsPopClose')?.click()`);
  await stopApp();

  /* ---- boot 2: 'Use a cloud API' opens the Connections wizard; then Install ---- */
  await bootApp('boot 2');
  check('setup-ui: the wizard opens again after "I already have a server" (R02)', await modalOpen(), await title());

  // row 71 part 2: 'Use a cloud API' opens the Connections add wizard and
  // closes the setup wizard, like 'I already have a server'
  await evalJs(`document.querySelector('#setupUseCloudApi').click()`);
  await sleep(400);
  const cloudState = await evalJs(`(() => ({
    popOpen: document.querySelector('#settingsPop')?.classList.contains('open') ?? false,
    modalOpen: document.querySelector('#setupModal')?.classList.contains('open') ?? false,
  }))()`);
  check('setup-ui: "Use a cloud API" opens the settings popover and closes the wizard', cloudState.popOpen && !cloudState.modalOpen, JSON.stringify(cloudState));
  await evalJs(`document.querySelector('#btnSettingsPopClose')?.click()`);
  await stopApp();
  await bootApp('boot 2b');
  check('setup-ui: the wizard opens again for the Install run', await modalOpen(), await title());

  await evalJs(`document.querySelector('#setupInstall').click()`);
  await sleep(600);
  const step2 = await evalJs(`(() => ({
    title: document.querySelector('#setupTitle')?.textContent ?? '',
    taskArea: !!document.querySelector('#setupTaskArea'),
    rows: document.querySelectorAll('#setupTaskArea > div').length,
    badge: document.querySelector('#setupTaskArea .m-badge')?.textContent ?? '',
    hasTrack: !!document.querySelector('#setupTaskArea .track'),
    firstRow: document.querySelector('#setupTaskArea > div')?.textContent ?? '',
  }))()`);
  check('setup-ui: Install moves to step 2 "Installing" with a task row', /Installing/.test(step2.title) && step2.taskArea && step2.rows >= 1, JSON.stringify(step2));
  // row 71 part 4: the Install button starts the recommended engine's steps
  check('setup-ui: Install on the faked RTX 3060 starts Strata\'s steps', /Strata/.test(step2.firstRow), step2.firstRow.slice(0, 200));

  // with the faked RTX 3060 the plan is Strata's; against the fake server the
  // Strata release fetch 404s, so the install row reaches error and gets its
  // Retry (no real installer ever runs)
  let errState = null;
  for (let i = 0; i < 300; i++) {
    errState = await evalJs(`(() => {
      const rows = [...document.querySelectorAll('#setupTaskArea > div')];
      const row = rows.find((r) => r.querySelector('.m-badge')?.textContent === 'error');
      return row ? { hasRetry: !!row.querySelector('[data-retry]'), stats: row.querySelector('.mono')?.textContent ?? '' } : null;
    })()`);
    if (errState) break;
    await sleep(150);
  }
  check('setup-ui: a failing plan step shows its error and a Retry button', !!errState && errState.hasRetry === true, JSON.stringify(errState));
  const stray2 = await strayClasses();
  check('setup-ui: step 2 uses only classes the stylesheet defines (frozen visual language)', stray2.length === 0, JSON.stringify(stray2));
  const wizardRows = () => evalJs(`document.querySelectorAll('#setupTaskArea > div').length`);
  const rowsBeforeRetry = await wizardRows();
  await evalJs(`document.querySelector('#setupTaskArea [data-retry]')?.click()`);
  await sleep(600);
  const rowsAfterRetry = await wizardRows();
  check('setup-ui: Retry runs the step again (a new task row appears)', rowsAfterRetry > rowsBeforeRetry, `${rowsBeforeRetry} -> ${rowsAfterRetry}`);

  // the llama.cpp recommendation's catalog model basename: pre-created in
  // modelsDir it makes listModels report the model as downloaded, so the plan
  // for that recommendation is [install, start] and can complete on the fake
  // server (a real catalog sha256 could never match fake bytes)
  const llamaBase = await evalJs(`(async () => {
    const recs = await window.purr.setup.recommend();
    const rec = recs.find((r) => r.engine === 'llamacpp');
    if (!rec) return '';
    const catalog = await window.purr.setup.catalog();
    const model = catalog.find((m) => m.id === rec.model.id);
    if (!model || model.source.kind !== 'hf') return '';
    return model.source.file.split('/').pop();
  })()`);
  check('setup-ui: a llama.cpp recommendation exists for the step-3 run', !!llamaBase, llamaBase);
  await stopApp();
  mkdirSync(join(dataDir, 'models'), { recursive: true });
  writeFileSync(join(dataDir, 'models', llamaBase), 'fake placeholder so the plan skips the download step');

  /* ---- boot 3: the llama.cpp plan completes into step 3 "Ready" (R05) ---- */
  await bootApp('boot 3');
  check('setup-ui: the wizard opens again after the failed run (R02)', await modalOpen(), await title());
  const cardClicked = await evalJs(`(() => {
    const cards = [...document.querySelectorAll('#setupBody [data-rec]')];
    const card = cards.find((c) => c.textContent.includes('llama.cpp'));
    if (!card) return false;
    card.click();
    return true;
  })()`);
  check('setup-ui: the llama.cpp recommendation can be selected', cardClicked);
  await evalJs(`document.querySelector('#setupInstall').click()`);
  let ready = false;
  for (let i = 0; i < 400; i++) {
    ready = /Ready/.test(await title());
    if (ready) break;
    await sleep(150);
  }
  check('setup-ui: the plan completes into step 3 "Ready" (R05)', ready, await title());
  const step3 = await evalJs(`(() => ({
    start: document.querySelector('#setupStartChatting')?.textContent.trim() ?? '',
    body: document.querySelector('#setupBody')?.textContent ?? '',
  }))()`);
  check('setup-ui: step 3 shows Start chatting and the selected engine', step3.start === 'Start chatting' && /llama\.cpp/.test(step3.body), JSON.stringify(step3).slice(0, 200));
  const stray3 = await strayClasses();
  check('setup-ui: step 3 uses only classes the stylesheet defines (frozen visual language)', stray3.length === 0, JSON.stringify(stray3));
  await evalJs(`document.querySelector('#setupStartChatting').click()`);
  await sleep(400);
  const sAfterReady = await settings();
  check('setup-ui: Start chatting closes the wizard without dismissing it (R02)', (await modalOpen()) === false && !sAfterReady.setupDismissed, String(sAfterReady.setupDismissed));
  // row 69 (parts 6/7): the Ready line names model and engine, and the first
  // message is answered by the fake llama-server the wizard started
  check('setup-ui: row 69 the Ready step says "Ready: <model> on llama.cpp"', /Ready: .+ on llama\.cpp/.test(step3.body), step3.body.slice(0, 160));
  const llamaChat = await chatAnswered('hello from the setup check', 'PONG-FROM-FAKE-LLAMA-SERVER');
  check('setup-ui: row 69 the first message after the wizard is answered by the started llama.cpp', llamaChat.ok, llamaChat.body);
  await stopApp();

  /* ---- boot 4 (row 69, relaunch): setup finished with llama.cpp, purr
     restarted, the engine (stopped at quit) is started again, no wizard ---- */
  const afterSetup = JSON.parse(readFileSync(join(dataDir, 'purr-data.json'), 'utf8')).settings ?? {};
  check('setup-ui: row 69 a finished setup is saved (setupCompleted, managed engine, connection)', afterSetup.setupCompleted === true && afterSetup.managedEngine?.engine === 'llamacpp' && (afterSetup.endpoints ?? []).some((e) => e.id === 'purr:llamacpp'), JSON.stringify({ c: afterSetup.setupCompleted, m: afterSetup.managedEngine }));
  // row 82: a second, unmanaged connection (a dead loopback address: port 9
  // refuses at once) so the Connections list has a card purr cannot control
  {
    const raw = JSON.parse(readFileSync(join(dataDir, 'purr-data.json'), 'utf8'));
    raw.settings.endpoints = [...(raw.settings.endpoints ?? []), { id: 'manual:r82-other', kind: 'openai', baseUrl: 'http://127.0.0.1:9', label: 'Other server', detected: 'manual', online: false }];
    writeFileSync(join(dataDir, 'purr-data.json'), JSON.stringify(raw));
  }
  await bootApp('boot 4');
  check('setup-ui: row 69 after a finished setup the relaunch shows no wizard', (await modalOpen()) === false, await title());
  let autoRunning = false;
  let pillSeen = new Set();
  for (let i = 0; i < 200; i++) {
    const st = await evalJs(`(() => ({ text: document.querySelector('#modelPillText')?.textContent ?? '', state: document.querySelector('#modelPill')?.getAttribute('data-state') ?? '' }))()`);
    pillSeen.add(st.text);
    const online = await evalJs(`(async () => { const p = await window.purr.engine.probe(); return p.providers.some((x) => x.id === 'purr:llamacpp'); })()`);
    if (online && !/Starting|Loading/.test(st.text)) { autoRunning = true; break; }
    await sleep(150);
  }
  check('setup-ui: row 69 the managed llama.cpp is started again at launch', autoRunning, JSON.stringify([...pillSeen]));
  check('setup-ui: row 69 the relaunch still shows no wizard once the engine runs', (await modalOpen()) === false);

  // owner 2026-12-17: the model picker has only the Local / Cloud model
  // lists, no server controls; the engine card in Settings > AI carries the
  // state badge (Running / Starting / Failed / Stopped) and the Start / Stop /
  // Restart icon buttons in place of the On/Off switch, with Optimize /
  // Settings / Log as icon buttons
  await evalJs(`document.querySelector('#modelPill').click()`);
  await sleep(500);
  const pickerCtl = await evalJs(`!!document.querySelector('#engineCtl')`);
  check('setup-ui: owner 2026-12-17 the model picker has no server controls (#engineCtl gone)', pickerCtl === false);
  await evalJs(`document.querySelector('#modelPill').click()`);
  await openAi();
  const CARD = '[data-engine-card="llamacpp"]';
  const ctlState = () => evalJs(`(() => {
    const card = document.querySelector('${CARD}');
    const badge = card?.querySelector('[data-role="engine-state-badge"]');
    const icons = card ? [...card.querySelectorAll('.st-head button.st-ico')] : [];
    return {
      state: badge?.getAttribute('data-state') ?? '',
      words: badge?.textContent.trim() ?? '',
      acts: icons.map((b) => b.getAttribute('data-act')),
      unlabelled: icons.filter((b) => !(b.getAttribute('aria-label') ?? '').trim()).length,
      sw: !!card?.querySelector('input[data-act="engine-switch"]'),
      systemBadge: !!card && [...card.querySelectorAll('.st-name .st-pill')].some((p) => p.textContent.trim() === 'system'),
      pill: document.querySelector('#modelPillText')?.textContent ?? '',
    };
  })()`);
  const waitCtl = async (want) => {
    let last = null;
    for (let i = 0; i < 150; i++) {
      last = await ctlState();
      if (last.state === want) return last;
      await sleep(150);
    }
    return last;
  };
  const c1 = await waitCtl('running');
  check('setup-ui: owner 2026-12-17 the engine card says Running in its badge, with Stop / Restart and Optimize / Settings / Log as labelled icons, no switch',
    c1.state === 'running' && c1.words === 'Running' && !c1.sw && !c1.systemBadge && c1.unlabelled === 0
      && ['engine-stop', 'engine-restart', 'open-optimize', 'open-config', 'toggle-log'].every((a) => c1.acts.includes(a)) && !c1.acts.includes('engine-start'),
    JSON.stringify(c1));
  await evalJs(`document.querySelector('${CARD} [data-act="engine-stop"]').click()`);
  const c2 = await waitCtl('stopped');
  check('setup-ui: row 69 Stop stops the engine (Stopped, the pill says so, Start offered)', c2.state === 'stopped' && c2.words === 'Stopped' && /llama\.cpp · Stopped/.test(c2.pill) && c2.acts.includes('engine-start') && !c2.acts.includes('engine-stop'), JSON.stringify(c2));
  await evalJs(`document.querySelector('${CARD} [data-act="engine-start"]').click()`);
  const c3 = await waitCtl('running');
  check('setup-ui: row 69 Start starts it again (Running)', c3.state === 'running', JSON.stringify(c3));
  await evalJs(`document.querySelector('${CARD} [data-act="engine-restart"]').click()`);
  await sleep(300);
  const c4 = await waitCtl('running');
  check('setup-ui: row 69 Restart brings it back (Running)', c4.state === 'running', JSON.stringify(c4));
  await evalJs(`document.querySelector('${CARD} [data-act="toggle-log"]').click()`);
  let logText = '';
  for (let i = 0; i < 30; i++) {
    logText = await evalJs(`document.querySelector('#aiLog-llamacpp')?.textContent ?? ''`);
    if (/fake llama-server listening/.test(logText) && /--- purr starts llamacpp/.test(logText)) break;
    await sleep(200);
  }
  check('setup-ui: row 69 Log shows the engine output on the card', /fake llama-server listening/.test(logText) && /--- purr starts llamacpp/.test(logText), logText.slice(-200));
  const strayP = await strayClasses(CARD);
  check('setup-ui: row 69 the engine card uses only classes the stylesheet defines', strayP.length === 0, JSON.stringify(strayP));
  // the other cards (servers and connections) carry no engine controls
  const others = await evalJs(`[...document.querySelectorAll('#settingsPop [data-conn-card]')].map((c) => ({ id: c.getAttribute('data-conn-card'), ctl: !!c.querySelector('[data-act^="engine-"]') }))`);
  check('setup-ui: row 82 the other cards have no engine controls', others.every((o) => !o.ctl), JSON.stringify(others));

  // owner 2026-12-17: the telemetry popover has no Optimize hint link
  // (Optimize lives on the engine card) and says the server state as a badge
  await evalJs(`(() => { const pop = document.querySelector('#settingsPop'); if (pop.classList.contains('open')) document.querySelector('#btnSettings').click(); })()`);
  await evalJs(`document.querySelector('#btnTelemetry')?.click()`);
  let tel = null;
  for (let i = 0; i < 40; i++) {
    tel = await evalJs(`(() => ({
      link: !!document.querySelector('#optimizeHintOpen'),
      hintShown: (document.querySelector('#optimizeHint')?.style.display ?? 'none') !== 'none',
      badge: document.querySelector('#engineState [data-role="engine-online"]')?.textContent.trim() ?? '',
      badgeCls: document.querySelector('#engineState [data-role="engine-online"]')?.className ?? '',
    }))()`);
    if (tel.badge) break;
    await sleep(150);
  }
  check('setup-ui: owner 2026-12-17 the telemetry popover has no Optimize link and shows the server state as a badge',
    !!tel && tel.link === false && tel.hintShown === false && tel.badge === 'Online' && /\bbadge\b/.test(tel.badgeCls), JSON.stringify(tel));
  await evalJs(`document.querySelector('#btnPopClose')?.click()`);
  await stopApp();

  // back to a fresh profile state for the Skip checks: no connection, no
  // managed engine, no finished setup (the wizard opens only then)
  const raw4 = JSON.parse(readFileSync(join(dataDir, 'purr-data.json'), 'utf8'));
  raw4.settings = { ...raw4.settings, endpoints: [], managedEngine: null, setupCompleted: false, defaultModel: null };
  writeFileSync(join(dataDir, 'purr-data.json'), JSON.stringify(raw4));

  /* ---- boot 4b: Skip closes the wizard and persists ---- */
  await bootApp('boot 4b');
  check('setup-ui: the wizard opens again before Skip (R02)', await modalOpen(), await title());
  await evalJs(`document.querySelector('#setupSkip').click()`);
  await sleep(700);
  const afterSkip = await modalOpen();
  const s3 = await settings();
  let diskDismissed = null;
  try { diskDismissed = JSON.parse(readFileSync(join(dataDir, 'purr-data.json'), 'utf8'))?.settings?.setupDismissed ?? null; } catch { /* verificarea de mai sus il prinde */ }
  check('setup-ui: Skip closes the wizard (R07)', afterSkip === false);
  check('setup-ui: Skip persists setupDismissed (R07)', s3.setupDismissed === true && diskDismissed === true, JSON.stringify({ s3: s3.setupDismissed, disk: diskDismissed }));
  await stopApp();

  /* ---- boot 5: the wizard stays closed; the manager interactions ---- */
  await bootApp('boot 5');
  check('setup-ui: the wizard stays closed after Skip (R07)', (await modalOpen()) === false);

  await openAi();
  const mgr = await evalJs(`(() => ({
    open: document.querySelector('#settingsPop')?.classList.contains('open') ?? false,
    ai: document.querySelector('[data-section-panel="ai"]')?.style.display !== 'none',
    engines: [...document.querySelectorAll('[data-engine-card] .st-name')].map((e) => e.textContent.trim()).join(','),
    token: document.querySelector('#setupHfToken')?.getAttribute('type') ?? '',
    choose: !!document.querySelector('#setupChooseFolder'),
    custom: !!document.querySelector('#setupCustomKind') && !!document.querySelector('#setupCustomGo'),
  }))()`);
  check('setup-ui: row 83 the engines and models live in Settings > AI (R06)', mgr.open && mgr.ai, JSON.stringify(mgr));
  const strayM = await strayClasses('#settingsPop');
  check('setup-ui: Settings uses only classes the stylesheet defines (row 83: new ones defined in index.html)', strayM.length === 0, JSON.stringify(strayM));
  const head = await evalJs(`({ now: !!document.querySelector('#aiNowUsing'), change: !!document.querySelector('#aiChangeModel'), more: document.querySelector('[data-engine-card="llamacpp"] [data-act="open-models"][data-engine="llamacpp"]')?.textContent.trim() ?? '' })`);
  check('setup-ui: owner 2026-12-17 no Now using card, no Change model; the engine card offers Get more models for llama.cpp', !head.now && !head.change && head.more === 'Get more models for llama.cpp', JSON.stringify(head));
  await openStore();
  const store = await evalJs(`({
    title: document.querySelector('#aiPage .st-page-title')?.textContent ?? '',
    back: !!document.querySelector('#aiPage .st-back[data-act="back"]'),
    dl: !!document.querySelector('#aiPage [data-act="download-model"][data-engine="llamacpp"]'),
    others: [...document.querySelectorAll('#aiPage [data-act="download-model"]')].filter((b) => b.getAttribute('data-engine') !== 'llamacpp').length,
  })`);
  check('setup-ui: owner 2026-12-17 the models page is Models for llama.cpp, with a Back button and only its models', store.title === 'Models for llama.cpp' && store.back && store.others === 0, JSON.stringify(store));
  check('setup-ui: a catalog llama.cpp model not on disk offers Download in Models for llama.cpp (review 1 F2)', store.dl === true);
  await evalJs(`document.querySelector('#aiPage [data-act="back"]')?.click()`);
  await sleep(400);
  check('setup-ui: AI lists the installed engines; Advanced has the token, folder and custom download (R06)', /llama\.cpp/.test(mgr.engines) && mgr.token === 'password' && mgr.choose && mgr.custom, JSON.stringify(mgr));

  // custom download validation: a bad repo and a bad file are refused with a
  // toast and no task row
  const rowsBeforeBad = await taskRows();
  const badRepo = await evalJs(`(() => {
    const sel = document.querySelector('#setupCustomKind');
    sel.value = 'hf';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    const repoIn = document.querySelector('#setupCustomRepo');
    repoIn.value = 'bad repo';
    repoIn.dispatchEvent(new Event('input', { bubbles: true }));
    const fileIn = document.querySelector('#setupCustomFile');
    fileIn.value = 'm.gguf';
    fileIn.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('#setupCustomGo').click();
    return new Promise((r) => setTimeout(() => r([...document.querySelectorAll('.toast')].map((t) => t.textContent).join(' | ')), 400));
  })()`);
  const rowsAfterBad = await taskRows();
  check('setup-ui: an invalid HF repository is refused with a toast, no task', /Hugging Face repository/.test(badRepo) && rowsAfterBad === rowsBeforeBad, JSON.stringify({ badRepo, rows: `${rowsBeforeBad}->${rowsAfterBad}` }));
  const badFile = await evalJs(`(() => {
    const repoIn = document.querySelector('#setupCustomRepo');
    repoIn.value = 'purr-test/tiny';
    repoIn.dispatchEvent(new Event('input', { bubbles: true }));
    const fileIn = document.querySelector('#setupCustomFile');
    fileIn.value = '../escape.gguf';
    fileIn.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('#setupCustomGo').click();
    return new Promise((r) => setTimeout(() => r([...document.querySelectorAll('.toast')].map((t) => t.textContent).join(' | ')), 400));
  })()`);
  const rowsAfterBadFile = await taskRows();
  check('setup-ui: a file path escaping the repository is refused, no task', /valid file path/.test(badFile) && rowsAfterBadFile === rowsAfterBad, JSON.stringify({ badFile, rows: `${rowsAfterBad}->${rowsAfterBadFile}` }));

  // a file the fake tree does not list: the task starts and ends in error
  await evalJs(`(() => {
    const fileIn = document.querySelector('#setupCustomFile');
    fileIn.value = 'nope.gguf';
    fileIn.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('#setupCustomGo').click();
  })()`);
  let nopeErr = false;
  for (let i = 0; i < 200; i++) {
    nopeErr = (await lastRowProgress()).badge === 'error';
    if (nopeErr) break;
    await sleep(150);
  }
  check('setup-ui: a file missing from the repository ends the task in error', nopeErr);

  // the valid custom download: tiny.gguf from the fake tree (sha from lfs.oid)
  await evalJs(`(() => {
    const fileIn = document.querySelector('#setupCustomFile');
    fileIn.value = 'tiny.gguf';
    fileIn.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('#setupCustomGo').click();
  })()`);
  let dlDone = false;
  let dlStats = '';
  for (let i = 0; i < 400; i++) {
    const st = await lastRowProgress();
    dlStats = st.stats;
    if (st.badge === 'done') { dlDone = true; break; }
    if (st.badge === 'error') break;
    await sleep(150);
  }
  check('setup-ui: the valid custom download completes', dlDone, dlStats);
  const gguf = existsSync(join(dataDir, 'models/tiny.gguf'));
  await sleep(1500)
  const modelRow = await evalJs(`[...document.querySelectorAll('[data-engine-card="llamacpp"] [data-role="model-row"] .st-mname')].some((e) => (e.getAttribute('title') ?? '').includes('tiny.gguf'))`);
  check('setup-ui: the GGUF landed in the models folder and the llama.cpp card lists it', gguf && modelRow, JSON.stringify({ gguf, modelRow }));

  // row 82 / 83: the installed row carries Use, Edit and the trash (owner
  // 2026-12-17: in that order); Download rows (Models for <engine>) never carry Tune (row 83: tuning is the engine's
  // Settings page); the trash asks inline, naming the model and its size,
  // and Keep deletes nothing
  const tinyRow = `[...document.querySelectorAll('[data-engine-card="llamacpp"] [data-role="model-row"]')].find((r) => (r.querySelector('.st-mname')?.getAttribute('title') ?? '').includes('tiny.gguf'))`;
  const rows82 = await evalJs(`(() => {
    const tiny = ${tinyRow};
    return {
      tinyActs: tiny ? [...tiny.querySelectorAll('[data-act]')].map((b) => b.getAttribute('data-act')) : [],
      useLabel: tiny?.querySelector('[data-act="use-model"]')?.textContent ?? '',
      size: tiny?.querySelector('.st-size')?.textContent ?? '',
    };
  })()`);
  // owner 2026-12-17 (63d0167): a model not loaded yet says Load model
  check('setup-ui: row 82/83 the installed model row: size, then Load model, Edit and Delete (trash) in that order', rows82.useLabel === 'Load model' && JSON.stringify(rows82.tinyActs) === JSON.stringify(['use-model', 'model-settings', 'delete-model']) && /GB/.test(rows82.size), JSON.stringify(rows82));
  // owner 2026-12-17: the row's Edit opens the model's own launch settings
  // inline; they load (the Edit button names its engine) instead of staying
  // on 'Reading the settings...'
  await evalJs(`(() => { const row = ${tinyRow}; row?.querySelector('[data-act="model-settings"]')?.click(); })()`);
  let runBox = null;
  for (let i = 0; i < 60; i++) {
    runBox = await evalJs(`(() => { const r = document.querySelector('[data-engine-card="llamacpp"] [data-role="model-run"]'); return r ? { text: r.textContent.replace(/\\s+/g, ' ').trim(), fields: !!r.querySelector('[data-run-for] [data-cfg-row]') } : null; })()`);
    if (runBox && runBox.fields) break;
    await sleep(150);
  }
  check('setup-ui: owner 2026-12-17 Edit on a model row loads its launch settings inline (not stuck on Reading the settings)', !!runBox && runBox.fields && !/Reading the settings/.test(runBox.text), JSON.stringify(runBox).slice(0, 300));
  await evalJs(`(() => { const row = ${tinyRow}; row?.querySelector('[data-act="model-settings"]')?.click(); })()`);
  await sleep(300);
  await openStore();
  const store82 = await evalJs(`(() => {
    const rows = [...document.querySelectorAll('#aiPage [data-store-row]')];
    const keys = rows.map((r) => r.getAttribute('data-store-row'));
    const dl = rows.filter((r) => r.querySelector('[data-act="download-model"]'));
    return { dlCount: dl.length, dlWithTune: dl.filter((r) => /Tune/.test(r.textContent)).length, firstLocal: keys.findIndex((k) => k.startsWith('local:')), firstDl: keys.findIndex((k) => k.startsWith('dl:')) };
  })()`);
  check('setup-ui: row 82 Download rows never carry Tune', store82.dlCount > 0 && store82.dlWithTune === 0, JSON.stringify(store82));
  check('setup-ui: row 82 installed models are listed before the ones to download', store82.firstLocal >= 0 && store82.firstLocal < store82.firstDl, JSON.stringify(store82));
  await evalJs(`document.querySelector('#aiPage [data-act="back"]')?.click()`);
  await sleep(400);
  await evalJs(`(() => { const row = ${tinyRow}; row?.querySelector('[data-act="delete-model"]')?.click(); })()`);
  await sleep(300);
  const confirm82 = await evalJs(`(() => ({
    // owner 2026-12-17: the confirm also says what goes and how (a block)
    text: (document.querySelector('[data-role="model-delete-confirm"]')?.textContent ?? '').replace(/\\s+/g, ' ').trim(),
    ok: document.querySelector('[data-act="delete-model-yes"]')?.textContent ?? '',
  }))()`);
  check('setup-ui: row 82/83 Remove asks first inline, naming the model and its size', /^Delete tiny.* \(\d/.test(confirm82.text) && /from disk\?/.test(confirm82.text) && confirm82.ok === 'Delete', JSON.stringify(confirm82));
  await evalJs(`document.querySelector('[data-act="delete-model-no"]')?.click()`);
  await sleep(300);
  check('setup-ui: row 82 Keep deletes nothing', existsSync(join(dataDir, 'models/tiny.gguf')));

  // R11: an engine crash reported after its start task gets a toast. Start the
  // custom model, SIGKILL the fake engine twice: the runner restarts once
  // (§6), the second death is reported and the renderer toasts it.
  // the Start button of the tiny.gguf row specifically: the catalog llama.cpp
  // models have Start buttons too and the first one in the DOM is not ours
  const startBtnFound = await evalJs(`!!(${tinyRow})?.querySelector('[data-act="use-model"]')`);
  await evalJs(`(${tinyRow})?.querySelector('[data-act="use-model"]')?.click()`);
  let started = false;
  let startDiag = '';
  for (let i = 0; i < 200; i++) {
    // row 83: the engine card's line says how it runs once it is running
    const st = await evalJs(`(() => ({
      line: document.querySelector('[data-engine-card="llamacpp"] [data-role="engine-line"]')?.textContent ?? '',

      toast: [...document.querySelectorAll('.toast')].map((t) => t.textContent).join(' | '),
    }))()`);
    startDiag = JSON.stringify({ btn: startBtnFound, ...st }).slice(0, 400);
    if (/^(Uses your|Runs on the CPU)/.test(st.line)) { started = true; break; }
    if (/^Did not start/.test(st.line)) break;
    await sleep(150);
  }
  check('setup-ui: the custom model starts the engine (running badge)', started, startDiag);
  const findLlamaServerPid = () => {
    for (const pid of readdirSync('/proc')) {
      if (!/^\d+$/.test(pid)) continue;
      try {
        const cmd = readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ');
        if (cmd.includes('llama-server') && cmd.includes('purr-setup-ui')) return Number(pid);
      } catch { /* the process is gone */ }
    }
    return null;
  };
  const pid1 = findLlamaServerPid();
  check('setup-ui: the fake engine process is findable', !!pid1, String(pid1));
  if (pid1) {
    try { process.kill(pid1, 'SIGKILL'); } catch { /* gone */ }
    await sleep(4000); // §6: at most one automatic restart
    const pid2 = findLlamaServerPid();
    check('setup-ui: the runner restarted the engine once', !!pid2 && pid2 !== pid1, `${pid1} -> ${pid2}`);
    if (pid2) {
      try { process.kill(pid2, 'SIGKILL'); } catch { /* gone */ }
      let crashToast = '';
      for (let i = 0; i < 60; i++) {
        crashToast = await toasts();
        if (/will not restart it in a loop|did not come back after the restart/.test(crashToast)) break;
        await sleep(250);
      }
      check('setup-ui: the second crash is reported with a toast (R11)', /will not restart it in a loop|did not come back after the restart/.test(crashToast), crashToast.slice(0, 200));
    }
  }

  // keep-running toggle (row 83: in the engine's Settings page): the switch
  // persists and toasts both ways
  await openAi();
  await evalJs(`document.querySelector('[data-act="open-config"][data-engine="llamacpp"]')?.click()`);
  for (let i = 0; i < 40 && !(await evalJs(`!!document.querySelector('#setupKeepRunning')`)); i++) await sleep(150);
  const keepOn = await evalJs(`(() => {
    const cb = document.querySelector('#setupKeepRunning');
    cb.checked = true;
    cb.dispatchEvent(new Event('change', { bubbles: true }));
    return new Promise((r) => setTimeout(async () => {
      const s = await window.purr.settings.get();
      r({ keep: s.keepEnginesRunning, toast: [...document.querySelectorAll('.toast')].map((t) => t.textContent).join(' | ') });
    }, 500));
  })()`);
  check('setup-ui: keep-engines-running persists when checked', keepOn.keep === true && /keep running/i.test(keepOn.toast), JSON.stringify(keepOn));
  const keepOff = await evalJs(`(() => {
    const cb = document.querySelector('#setupKeepRunning');
    cb.checked = false;
    cb.dispatchEvent(new Event('change', { bubbles: true }));
    return new Promise((r) => setTimeout(async () => {
      const s = await window.purr.settings.get();
      r({ keep: s.keepEnginesRunning, toast: [...document.querySelectorAll('.toast')].map((t) => t.textContent).join(' | ') });
    }, 500));
  })()`);
  check('setup-ui: keep-engines-running persists when unchecked', keepOff.keep === false, JSON.stringify(keepOff));

  await evalJs(`document.querySelector('#aiPage [data-act="back"]')?.click()`);
  await sleep(500);
  await evalJs(`(() => { const d = document.querySelector('#aiAdvanced'); if (d) d.open = true; return true; })()`);
  // the Hugging Face token field saves through persist
  const tokenSave = await evalJs(`(() => {
    const inp = document.querySelector('#setupHfToken');
    inp.value = 'hf_test_token_123';
    document.querySelector('#setupHfTokenSave').click();
    return new Promise((r) => setTimeout(async () => {
      const s = await window.purr.settings.get();
      r({ token: s.hfToken, has: s.hasHfToken === true, state: document.querySelector('[data-role="hf-token-state"]')?.textContent ?? null, input: !!document.querySelector('#setupHfToken'), html: document.documentElement.outerHTML.includes('hf_test_token_123'), toast: [...document.querySelectorAll('.toast')].map((t) => t.textContent).join(' | ') });
    }, 500));
  })()`);
  // row 59 part 1: the token goes to main once; the renderer sees only
  // hasHfToken and the 'Token set' row with Replace / Remove
  check('setup-ui: the HF token saves and toasts (main-only: hasHfToken, Token set, no value in the renderer)', tokenSave.token === '' && tokenSave.has === true && tokenSave.state === 'Token set' && tokenSave.input === false && tokenSave.html === false && /token saved/i.test(tokenSave.toast), JSON.stringify(tokenSave));
  const tokenRemove = await evalJs(`(() => {
    document.querySelector('[data-role="hf-token-remove"]').click();
    return new Promise((r) => setTimeout(async () => {
      const s = await window.purr.settings.get();
      r({ has: s.hasHfToken === true, input: !!document.querySelector('#setupHfToken') });
    }, 500));
  })()`);
  check('setup-ui: Remove clears the HF token (the input is back)', tokenRemove.has === false && tokenRemove.input === true, JSON.stringify(tokenRemove));

  // the models folder row shows the current folder
  const folderRow = await evalJs(`document.querySelector('#setupModelsDirPath')?.textContent ?? ''`);
  check('setup-ui: the models folder row shows the folder path', /models/.test(folderRow), folderRow);

  // Escape closes the settings, like the other overlays
  await evalJs(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
  await sleep(300);
  check('setup-ui: Escape closes the settings (row 83)', (await settingsOpen()) === false);

  /* ---- boot 6 (row 69, parts 1-7): Strata and Ollama end to end ----
     A fake `strata` CLI at the documented ~/.local/bin/strata (the temp HOME)
     prints the photo's lines and then serves the Strata shape on the port
     the probe map gives the Strata default port; a fake `ollama` in purr's engines folder runs
     scripts/fake-ollama.mjs as `ollama serve` on the port the map gives
     the Ollama default. Both are children of the app (its process group, stopped by
     stopApp); nothing real is installed, downloaded or reached. */
  await stopApp();
  const nodeBin = process.execPath;
  const strataBin = join(home, '.local', 'bin', 'strata');
  mkdirSync(join(home, '.local', 'bin'), { recursive: true });
  writeFileSync(strataBin, `#!/bin/sh\nFAKE_STRATA_PORT=${deadProbePorts[2]} exec "${nodeBin}" "${join(scriptDir, 'fake-strata-cli.mjs')}" "$@"\n`);
  chmodSync(strataBin, 0o755);
  const ollamaDir = join(dataDir, 'engines', 'ollama', 'v0.0.0-fake');
  mkdirSync(ollamaDir, { recursive: true });
  writeFileSync(join(ollamaDir, 'ollama'), `#!/bin/sh\nexec "${nodeBin}" "${join(scriptDir, 'fake-ollama.mjs')}" "$@"\n`);
  chmodSync(join(ollamaDir, 'ollama'), 0o755);

  await bootApp('boot 6');
  const openManager = async () => { await openAi(); };
  await openStore('strata');
  const strataDl = await evalJs(`(() => {
    const b = document.querySelector('#aiPage [data-act="download-model"][data-model="strata-inkling-2-mini-sq-10"]');
    if (!b) return false;
    b.click();
    return true;
  })()`);
  check('setup-ui: row 69 the manager offers the Strata pack download (fake strata found)', strataDl === true);
  const seen = [];
  let strataEnd = null;
  for (let i = 0; i < 300 && strataDl; i++) {
    const r = await lastRowProgress();
    if (r.name.includes('strata-inkling-2-mini-sq-10')) {
      seen.push(r);
      if (r.badge === 'done' || r.badge === 'error' || r.badge === 'cancelled') { strataEnd = r; break; }
    }
    await sleep(100);
  }
  const gbFrames = seen.filter((r) => !r.indet && /\d+\.\d GB \/ 11\.1 GB/.test(r.stats));
  const gbWidths = [...new Set(gbFrames.map((r) => r.width))];
  const grows = gbWidths.length >= 2 && gbWidths.every((w, i) => i === 0 || w >= gbWidths[i - 1]) && gbWidths[gbWidths.length - 1] > gbWidths[0];
  check('setup-ui: row 69 the Strata model files download moves the bar (width grows)', grows, JSON.stringify(gbWidths));
  check('setup-ui: row 69 the label shows the GB figures in plain words', gbFrames.some((r) => /^Downloading the model files · \d+\.\d GB \/ 11\.1 GB · \d+% · /.test(r.stats)), gbFrames.map((r) => r.stats).slice(-1)[0] ?? JSON.stringify(seen.slice(-1)));
  check('setup-ui: row 69 the engine download shows its percent', seen.some((r) => !r.indet && r.width === 65 && /Downloading the engine for Inkling-2-Mini · 65%/.test(r.stats)), JSON.stringify(seen.filter((r) => /engine/.test(r.stats)).map((r) => [r.width, r.indet, r.stats]).slice(0, 4)));
  check('setup-ui: row 69 a stage without a figure shows the indeterminate bar', seen.some((r) => r.indet && r.badge !== 'done'), JSON.stringify(seen.slice(0, 3)));
  check('setup-ui: row 69 the Log keeps every line of the engine output', !!strataEnd && /Getting your model ready/.test(strataEnd.log) && /Downloading the model files: 5\.8 of 11\.1 GB/.test(strataEnd.log), strataEnd ? strataEnd.log.slice(-200) : 'no end');
  check('setup-ui: row 69 the finished Strata download is a full bar with the final size', !!strataEnd && strataEnd.badge === 'done' && strataEnd.width === 100 && !strataEnd.indet && /^11\.1 GB · /.test(strataEnd.stats), JSON.stringify(strataEnd));
  const strayS = await strayClasses('#settingsPop');
  check('setup-ui: row 69 the progress rows use only classes the stylesheet defines', strayS.length === 0, JSON.stringify(strayS));

  // the launch left Strata serving: the download step itself probes it,
  // creates the connection and selects its model (part 6)
  await sleep(800);
  const strataSel = await evalJs(`(async () => {
    const s = await window.purr.settings.get();
    return { ep: (s.endpoints || []).some((e) => e.id === 'purr:strata'), model: s.defaultModel ?? null };
  })()`);
  check('setup-ui: row 69 the Strata connection is created and its model selected', strataSel.ep && strataSel.model === 'inkling-2-mini-sq-10', JSON.stringify(strataSel));
  await evalJs(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
  await sleep(300);
  const strataChat = await chatAnswered('hello strata', 'PONG-FROM-FAKE-STRATA');
  check('setup-ui: row 69 the first message is answered by the Strata the setup launched', strataChat.ok, strataChat.body);

  // Ollama: start (the child gets the mapped port), pull with progress, chat
  await openManager();
  // owner 2026-12-17: the Ollama card's Start button starts it (no switch)
  for (let i = 0; i < 40 && !(await evalJs(`!!document.querySelector('[data-engine-card="ollama"] [data-act="engine-start"]')`)); i++) await sleep(150);
  await evalJs(`document.querySelector('[data-engine-card="ollama"] [data-act="engine-start"]')?.click()`);
  let ollamaStart = null;
  for (let i = 0; i < 200; i++) {
    // running, and the start task over (no model row of the card still loading)
    const st = await evalJs(`({ line: document.querySelector('[data-engine-card="ollama"] [data-role="engine-line"]')?.textContent ?? '', loading: !!document.querySelector('[data-engine-card="ollama"] [data-role="model-loading"]') })`);
    if (/^(Uses your|Runs on the CPU)/.test(st.line) && !st.loading) { ollamaStart = st.line; break; }
    await sleep(150);
  }
  check('setup-ui: row 69 Start Ollama runs the engine on the mapped test port', !!ollamaStart, String(ollamaStart));
  await sleep(800);
  await evalJs(`(() => {
    const sel = document.querySelector('#setupCustomKind');
    sel.value = 'ollama';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    const tag = document.querySelector('#setupCustomTag');
    tag.value = 'purr-test:1b';
    tag.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('#setupCustomGo').click();
  })()`);
  await sleep(400);
  const pullToast = await toasts();
  const pullSeen = [];
  let pullEnd = null;
  for (let i = 0; i < 200; i++) {
    const r = await lastRowProgress();
    if (/purr-test:1b/.test(r.name)) {
      pullSeen.push(r);
      if (['done', 'error', 'cancelled'].includes(r.badge)) { pullEnd = r; break; }
    }
    await sleep(100);
  }
  const pullWidths = [...new Set(pullSeen.filter((r) => !r.indet && r.badge === 'download').map((r) => r.width))];
  check('setup-ui: row 69 the Ollama pull moves the bar and ends full', pullWidths.length >= 2 && !!pullEnd && pullEnd.badge === 'done' && pullEnd.width === 100, JSON.stringify({ pullToast, toasts: await toasts(), adv: await evalJs(`!!document.querySelector('#setupCustomGo') && document.querySelector('#aiAdvanced')?.open`), pullWidths, pullEnd, rows: (await lastRowProgress()).rows }).slice(0, 900));
  await evalJs(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
  await sleep(300);
  const ollamaSel = await evalJs(`(async () => {
    const s = await window.purr.settings.get();
    return { ep: (s.endpoints || []).find((e) => e.id === 'purr:ollama')?.baseUrl ?? null };
  })()`);
  check('setup-ui: row 69 the Ollama connection points at the mapped port, never the default port', ollamaSel.ep === `http://127.0.0.1:${deadProbePorts[0]}`, JSON.stringify(ollamaSel));
  const ollamaChat = await chatAnswered('hello ollama', 'Hello from the local engine');
  check('setup-ui: row 69 the first message is answered by the Ollama the setup started', ollamaChat.ok, ollamaChat.body);
} catch (e) {
  check('setup-ui: the run errored', false, String(e).slice(0, 300));
}

await cleanup();
console.log(`\n${passed} passed, ${failed} failed`);
if (failed === 0) console.log('ALL_SETUP_UI_TESTS_PASSED');
process.exit(failed === 0 ? 0 : 1);