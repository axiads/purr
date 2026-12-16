#!/usr/bin/env node
// Interaction tests for the row 21 setup UI: the first-run wizard (#setupModal)
// and the Engines & models manager (#btnSetupManager -> the same modal).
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
// Five boots on one profile, because the wizard only opens at boot and Skip
// dismisses it for good:
//   boot 1: step 1 renders, a recommendation is selectable, 'I already have a
//           server' opens the endpoints settings without dismissing
//   boot 2: the wizard opens again (not dismissed); Install runs step 2, the
//           failing step gets its Retry
//   boot 3: the llama.cpp recommendation (its catalog model pre-marked as
//           downloaded) completes [install, start] into step 3 "Ready"
//   boot 4: Skip closes the wizard and persists setupDismissed
//   boot 5: the wizard stays closed; the manager carries the interaction checks
//           (custom download validation + error + success, keep-running, HF
//           token, models folder row)
//
// Usage: npm run build && node scripts/test-setup-ui.mjs
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync, existsSync, mkdirSync, writeFileSync, readdirSync } from 'node:fs';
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
const taskRows = () => evalJs(`document.querySelectorAll('#setupTaskArea > div').length`);
// review 1 (F4, frozen visual language): every class used inside #setupModal
// must already be defined by a rule of the app's stylesheet - no new class
const strayClasses = () => evalJs(`(() => {
  const known = new Set();
  for (const sheet of document.styleSheets) {
    let rules = [];
    try { rules = [...sheet.cssRules]; } catch { continue; }
    const walk = (list) => { for (const r of list) { if (r.selectorText) for (const m of r.selectorText.matchAll(/\\.([A-Za-z_][\\w-]*)/g)) known.add(m[1]); if (r.cssRules) walk([...r.cssRules]); } };
    walk(rules);
  }
  const used = new Set();
  for (const el of document.querySelectorAll('#setupModal, #setupModal *')) for (const c of el.classList) used.add(c);
  return [...used].filter((c) => !known.has(c));
})()`);
const toasts = () => evalJs(`[...document.querySelectorAll('.toast')].map((t) => t.textContent).join(' | ')`);

try {
  /* ---- boot 1: step 1 renders, selection, 'I already have a server' ---- */
  await bootApp('boot 1');
  check('setup-ui: the wizard opened at boot (no provider online, not dismissed)', await modalOpen(), await title());
  check('setup-ui: step 1 is titled "Get started"', /Get started/.test(await title()), await title());

  const step1 = await evalJs(`(() => {
    const names = [...document.querySelectorAll('#setupBody .ep-name')].map((e) => e.textContent.trim());
    return {
      engineRows: ['Ollama', 'llama.cpp', 'Strata', 'Basalt', 'vLLM'].every((n) => names.includes(n)),
      hwRows: document.querySelectorAll('#setupBody .ep-row').length,
      recs: document.querySelectorAll('#setupBody [data-rec]').length,
      have: document.querySelector('#setupHaveServer')?.textContent.trim() ?? '',
      skip: document.querySelector('#setupSkip')?.textContent.trim() ?? '',
      install: document.querySelector('#setupInstall')?.textContent.trim() ?? '',
      installDisabled: document.querySelector('#setupInstall')?.disabled ?? null,
      firstPressed: document.querySelector('#setupBody [data-rec]')?.getAttribute('aria-pressed') ?? '',
    };
  })()`);
  check('setup-ui: step 1 lists the five engines and the hardware rows', step1.engineRows && step1.hwRows >= 5, JSON.stringify(step1).slice(0, 200));
  check('setup-ui: step 1 carries at least one recommendation, first one selected', step1.recs >= 1 && step1.firstPressed === 'true', JSON.stringify({ recs: step1.recs, first: step1.firstPressed }));
  const stray1 = await strayClasses();
  check('setup-ui: step 1 uses only classes the stylesheet defines (frozen visual language)', stray1.length === 0, JSON.stringify(stray1));
  check('setup-ui: step 1 has the three buttons', /I already have a server/.test(step1.have) && step1.skip === 'Skip' && step1.install === 'Install' && step1.installDisabled === false, JSON.stringify(step1));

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

  /* ---- boot 2: the wizard opens again; Install runs step 2; Retry ---- */
  await bootApp('boot 2');
  check('setup-ui: the wizard opens again after "I already have a server" (R02)', await modalOpen(), await title());

  await evalJs(`document.querySelector('#setupInstall').click()`);
  await sleep(600);
  const step2 = await evalJs(`(() => ({
    title: document.querySelector('#setupTitle')?.textContent ?? '',
    taskArea: !!document.querySelector('#setupTaskArea'),
    rows: document.querySelectorAll('#setupTaskArea > div').length,
    badge: document.querySelector('#setupTaskArea .m-badge')?.textContent ?? '',
    hasTrack: !!document.querySelector('#setupTaskArea .track'),
  }))()`);
  check('setup-ui: Install moves to step 2 "Installing" with a task row', /Installing/.test(step2.title) && step2.taskArea && step2.rows >= 1, JSON.stringify(step2));

  // the plan runs against the fake server: llama.cpp install may succeed (then
  // the catalog model download fails on the fake tree) or the install itself
  // fails; either way a row reaches error and gets its Retry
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
  const rowsBeforeRetry = await taskRows();
  await evalJs(`document.querySelector('#setupTaskArea [data-retry]')?.click()`);
  await sleep(600);
  const rowsAfterRetry = await taskRows();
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
  await stopApp();

  /* ---- boot 4: Skip closes the wizard and persists ---- */
  await bootApp('boot 4');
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

  await evalJs(`document.querySelector('#btnSettings').click()`);
  await sleep(250);
  await evalJs(`document.querySelector('#btnSetupManager').click()`);
  await sleep(800);
  const mgr = await evalJs(`(() => ({
    open: document.querySelector('#setupModal')?.classList.contains('open') ?? false,
    title: document.querySelector('#setupTitle')?.textContent ?? '',
    engines: [...document.querySelectorAll('#setupEngineArea .ep-row .ep-name')].map((e) => e.textContent.trim()).join(','),
    keep: !!document.querySelector('#setupKeepRunning'),
    token: document.querySelector('#setupHfToken')?.getAttribute('type') ?? '',
    choose: !!document.querySelector('#setupChooseFolder'),
    custom: !!document.querySelector('#setupCustomKind') && !!document.querySelector('#setupCustomGo'),
  }))()`);
  check('setup-ui: the manager opens from the settings popover (R06)', mgr.open && /Engines & models/.test(mgr.title), mgr.title);
  const strayM = await strayClasses();
  check('setup-ui: the manager uses only classes the stylesheet defines (frozen visual language)', strayM.length === 0, JSON.stringify(strayM));
  const dlBtn = await evalJs(`(() => {
    const rows = [...document.querySelectorAll('#setupModelArea .ep-row')];
    return rows.some((r) => r.querySelector('[data-act="download-model"][data-engine="llamacpp"]'));
  })()`);
  check('setup-ui: a catalog llama.cpp model not on disk offers Download in the manager (review 1 F2)', dlBtn === true);
  check('setup-ui: the manager lists the five engines + settings + custom row (R06)', /llama\.cpp/.test(mgr.engines) && mgr.keep && mgr.token === 'password' && mgr.choose && mgr.custom, JSON.stringify(mgr));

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
    nopeErr = await evalJs(`(() => {
      const rows = [...document.querySelectorAll('#setupTaskArea > div')];
      const last = rows[rows.length - 1];
      return last?.querySelector('.m-badge')?.textContent === 'error';
    })()`);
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
    const st = await evalJs(`(() => {
      const rows = [...document.querySelectorAll('#setupTaskArea > div')];
      const last = rows[rows.length - 1];
      return { badge: last?.querySelector('.m-badge')?.textContent ?? '', stats: last?.querySelector('.mono')?.textContent ?? '' };
    })()`);
    dlStats = st.stats;
    if (st.badge === 'done') { dlDone = true; break; }
    if (st.badge === 'error') break;
    await sleep(150);
  }
  check('setup-ui: the valid custom download completes', dlDone, dlStats);
  const gguf = existsSync(join(dataDir, 'models/tiny.gguf'));
  const modelRow = await evalJs(`[...document.querySelectorAll('#setupModelArea .ep-name')].some((e) => (e.getAttribute('title') ?? '').includes('tiny.gguf'))`);
  check('setup-ui: the GGUF landed in the models folder and the manager lists it', gguf && modelRow, JSON.stringify({ gguf, modelRow }));

  // R11: an engine crash reported after its start task gets a toast. Start the
  // custom model, SIGKILL the fake engine twice: the runner restarts once
  // (§6), the second death is reported and the renderer toasts it.
  // the Start button of the tiny.gguf row specifically: the catalog llama.cpp
  // models have Start buttons too and the first one in the DOM is not ours
  const startBtnFound = await evalJs(`(() => {
    const row = [...document.querySelectorAll('#setupModelArea .ep-row')].find((r) => (r.querySelector('.ep-name')?.getAttribute('title') ?? '').includes('tiny.gguf'));
    return !!row?.querySelector('[data-act="start-model"]');
  })()`);
  await evalJs(`(() => {
    const row = [...document.querySelectorAll('#setupModelArea .ep-row')].find((r) => (r.querySelector('.ep-name')?.getAttribute('title') ?? '').includes('tiny.gguf'));
    row?.querySelector('[data-act="start-model"]')?.click();
  })()`);
  let started = false;
  let startDiag = '';
  for (let i = 0; i < 200; i++) {
    const st = await evalJs(`(() => {
      const running = [...document.querySelectorAll('#setupEngineArea .ep-row')].some((r) => r.querySelector('.ep-name')?.textContent.trim() === 'llama.cpp' && [...r.querySelectorAll('.m-badge')].some((b) => b.textContent === 'running'));
      const rows = [...document.querySelectorAll('#setupTaskArea > div')].map((r) => ({
        name: r.querySelector('.ep-name')?.textContent ?? '',
        badge: r.querySelector('.m-badge')?.textContent ?? '',
        stats: r.querySelector('.mono')?.textContent ?? '',
      }));
      return { running, rows, toast: [...document.querySelectorAll('.toast')].map((t) => t.textContent).join(' | ') };
    })()`);
    startDiag = JSON.stringify({ btn: startBtnFound, ...st }).slice(0, 400);
    if (st.running) { started = true; break; }
    // the last task row is the start task; a terminal non-done row means it
    // failed (earlier rows belong to the download checks above)
    const last = st.rows[st.rows.length - 1];
    if (last && (last.badge === 'error' || last.badge === 'cancelled')) break;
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

  // keep-running toggle: the checkbox persists and toasts both ways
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
  const folderRow = await evalJs(`(() => {
    const rows = [...document.querySelectorAll('#setupSettingsArea .ep-row')];
    const row = rows.find((r) => r.querySelector('.ep-name')?.textContent.trim() === 'Models folder');
    return row ? row.querySelector('.mono')?.textContent ?? '' : '';
  })()`);
  check('setup-ui: the models folder row shows the folder path', /models/.test(folderRow), folderRow);

  // Escape closes the manager, like the other overlays
  await evalJs(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
  await sleep(300);
  check('setup-ui: Escape closes the manager', (await modalOpen()) === false);
} catch (e) {
  check('setup-ui: the run errored', false, String(e).slice(0, 300));
}

await cleanup();
console.log(`\n${passed} passed, ${failed} failed`);
if (failed === 0) console.log('ALL_SETUP_UI_TESTS_PASSED');
process.exit(failed === 0 ? 0 : 1);