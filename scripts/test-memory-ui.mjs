#!/usr/bin/env node
// Interaction tests for the row 03 memory UI + the renderer extraction triggers.
//
// Runs the built app (out/) under an ISOLATED HOME and an isolated
// --user-data-dir and drives it over CDP: the test process is named
// 'electron', not 'purr', so scripts/verify-runtime.mjs and the owner's
// running app are never touched, and nothing outside the temp home is read
// or written (standing rule: the owner's real ~/.config/purr profile is
// never touched). A fake OpenAI-compatible engine runs inside this test
// process on a free port, seeded as a manual settings endpoint, so the
// background extraction has a deterministic local engine to answer.
//
// Covered (the row's interactive component + its triggers):
//   1. the settings popover memory section renders the seeded facts
//      (rows, scope + source badges, count),
//   2. the All/Global/Project chips filter (observable row sets + the
//      memory:list payloads when the bridge spy installs),
//   3. the per-row delete removes the row, the disk entry and toasts,
//   4. the Project chip is disabled on a session without a project,
//   5. switching away from a 4-message session extracts its facts
//      (source 'auto', the session's project as scope when it has one),
//   6. switching away from a 2-message session extracts nothing,
//   7. the 60 s throttle: a second extraction of the same session inside
//      the window sends no second engine request (the fixture numbers its
//      facts per request, so a leaked call would be observable),
//   8. sendReal appends the same shared facts block to its system message
//      (decision (d)) and sends no block when the scope has no facts,
//   9. the migration notice (row 89),
//   10. the Notes fills are per zone: a full global zone reads full, never
//      hides behind the sum with the project zones (2026-12-18),
//   11. a refused "tine minte" in chat toasts the full zone, saves nothing.
//
// Usage: npm run build && node scripts/test-memory-ui.mjs
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (!existsSync(join(root, 'out/renderer/index.html'))) {
  check('memory-ui: the app is built (run npm run build first)', false, join(root, 'out/renderer/index.html'));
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
      if (await evalJs('!!(window.purr && window.purr.memory && window.purr.memory.list)')) return true;
    } catch { /* renderer-ul inca incarca */ }
    await sleep(250);
  }
  return false;
}

/* ---------------- the fake engine: deterministic extraction answers ---------------- */

let engineRequests = 0;
let enginePort = 0;
let lastChatRequest = null;
const engineServer = createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/v1/models') {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ object: 'list', data: [{ id: 'mem-ui-model', object: 'model', owned_by: 'local' }] }));
    return;
  }
  if (req.method === 'GET' && req.url === '/count') {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ count: engineRequests }));
    return;
  }
  if (req.method === 'GET' && req.url === '/last-request') {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ messages: lastChatRequest?.messages ?? [] }));
    return;
  }
  if (req.method === 'POST' && req.url === '/v1/chat/completions') {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      engineRequests += 1;
      const chatReq = JSON.parse(body || '{}');
      lastChatRequest = chatReq;
      const messages = chatReq.messages || [];
      const isExtract = messages.some((m) => m.role === 'system' && String(m.content ?? '').includes('Reply with a JSON array and nothing else'));
      let reply;
      if (isExtract) {
        // the fixture numbers its facts per request: a leaked (throttled)
        // extraction would add higher-numbered facts, observable in memory.json.
        // row 88: each fact is grounded in the first user line (U1) so the
        // add-only grounding check keeps it.
        const firstUser = messages.find((m) => m.role === 'user');
        const marker = (String(firstUser?.content ?? '').match(/\[\[MEMUI:([A-Z]+)\]\]/) ?? [])[1] ?? 'NONE';
        reply = '```json\n' + JSON.stringify([
          { target: 'notes', fact: `auto fact for ${marker} req ${engineRequests}`, from: 'U1' },
          { target: 'notes', fact: `second auto fact for ${marker} req ${engineRequests}`, from: 'U1' },
        ]) + '\n```';
      } else {
        reply = '{"answer": "ok"}';
      }
      res.setHeader('content-type', 'text/event-stream');
      const parts = reply.match(/.{1,24}/gs) ?? [reply];
      let i = 0;
      const timer = setInterval(() => {
        if (i < parts.length) {
          res.write(`data: ${JSON.stringify({ id: 'chatcmpl-fake-mem', object: 'chat.completion.chunk', model: chatReq.model, choices: [{ index: 0, delta: { content: parts[i] }, finish_reason: null }] })}\n\n`);
          i++;
        } else {
          res.write(`data: ${JSON.stringify({ id: 'chatcmpl-fake-mem', object: 'chat.completion.chunk', model: chatReq.model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
          res.write('data: [DONE]\n\n');
          clearInterval(timer);
          res.end();
        }
      }, 5);
      res.on('close', () => clearInterval(timer));
    });
    return;
  }
  res.statusCode = 404;
  res.end('{}');
});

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

const home = mkdtempSync(join(tmpdir(), 'purr-memory-ui-'));
const dataDir = join(home, '.config/purr');
const projFolderA = join(home, 'proj-a');
const projFolderB = join(home, 'proj-b');
mkdirSync(projFolderA, { recursive: true });
mkdirSync(projFolderB, { recursive: true });

let child = null;

function launchApp(port) {
  const env = { ...process.env, HOME: home, DISPLAY: process.env.DISPLAY || ':0',
    // row 83: Settings > AI reads the engines on every open; in the hidden
    // test mode their default ports map onto a closed port (11434/1234/8080
    // never touched)
    PURR_TEST_HIDDEN: '1', PURR_TEST_PROBE_PORTS: `11434=${CLOSED_PORT},1234=${CLOSED_PORT},8080=${CLOSED_PORT}` };
  // ELECTRON_RUN_AS_NODE din sesiune ar face binarul sa ruleze ca Node simplu (see verify-runtime)
  delete env.ELECTRON_RUN_AS_NODE;
  return spawn(ELECTRON_BIN, ['.', `--remote-debugging-port=${port}`, `--user-data-dir=${dataDir}`, '--no-sandbox'], {
    cwd: root, env, stdio: 'ignore', detached: true,
  });
}

function stopApp() {
  if (!child) return;
  try { process.kill(-child.pid, 'SIGTERM'); } catch { try { child.kill('SIGTERM'); } catch { /* deja mort */ } }
  child = null;
}

// electron poate tine inca profilul cateva sute de ms dupa SIGTERM: dam timp
// procesului sa moara, apoi incercam stergerea temp home-ului cu retry
async function cleanup() {
  stopApp();
  try { engineServer.close(); } catch { /* n/a */ }
  await sleep(1500);
  for (let i = 0; i < 6; i++) {
    try { rmSync(home, { recursive: true, force: true }); return; } catch { await sleep(500); }
  }
  console.log(`WARN could not remove the temp home: ${home}`);
}

process.on('exit', () => {
  // fallback best-effort pentru cai de eroare: drumul normal curata in cleanup()
  stopApp();
  try { engineServer.close(); } catch { /* cleanup() reia */ }
  try { rmSync(home, { recursive: true, force: true }); } catch { /* cleanup() reia */ }
});

/* ---------------- the seeded profile ---------------- */

const PROJ_A = 'proj-uiaaa1';
const PROJ_B = 'proj-uibbb2';
const NOW = 1_700_000_000_000;

const seededData = {
  version: 3,
  theme: 'dark',
  selectedModel: 'mem-ui-model',
  selectedProvider: 'manual:memui-fake',
  currentId: 'sess-a',
  sessions: [
    {
      id: 'sess-a', title: 'Mem UI Project Session', mode: 'chat', files: [], workFolder: projFolderA, projectId: PROJ_A, created: NOW,
      messages: [
        { role: 'user', kind: 'text', text: 'hello from [[MEMUI:PROJ]]' },
        { role: 'agent', kind: 'text', text: 'nice to meet you' },
        { role: 'user', kind: 'text', text: 'second message' },
        { role: 'agent', kind: 'text', text: 'second answer' },
      ],
    },
    {
      id: 'sess-b', title: 'Mem UI General Session', mode: 'chat', files: [], workFolder: null, projectId: null, created: NOW,
      messages: [
        { role: 'user', kind: 'text', text: 'general [[MEMUI:GLOB]]' },
        { role: 'agent', kind: 'text', text: 'ok' },
        { role: 'user', kind: 'text', text: 'again' },
        { role: 'agent', kind: 'text', text: 'sure' },
      ],
    },
    {
      id: 'sess-c', title: 'Mem UI Short Session', mode: 'chat', files: [], workFolder: null, projectId: null, created: NOW,
      messages: [
        { role: 'user', kind: 'text', text: 'short [[MEMUI:SHORT]]' },
        { role: 'agent', kind: 'text', text: 'too short to extract' },
      ],
    },
    {
      id: 'sess-d', title: 'Mem UI Direct Session', mode: 'chat', files: [], workFolder: null, projectId: null, created: NOW,
      messages: [
        { role: 'user', kind: 'text', text: 'direct [[MEMUI:DIR]]' },
        { role: 'agent', kind: 'text', text: 'a' },
        { role: 'user', kind: 'text', text: 'b' },
        { role: 'agent', kind: 'text', text: 'c' },
      ],
    },
  ],
  settings: {
    endpoints: [{ id: 'manual:memui-fake', kind: 'openai', baseUrl: `http://127.0.0.1:PORT`, label: 'Memory UI fake', detected: 'manual', online: false }],
    defaultModel: 'mem-ui-model',
    contextReserveTokens: 1024,
    speedDivisor: 4,
    confirmDestructive: true,
    maxSteps: 12,
    systemPrompt: "Reply in the same language as the user's message.",
  },
  projects: [
    { id: PROJ_A, name: 'UI Test Project', rootFolder: projFolderA, createdAt: NOW },
    { id: PROJ_B, name: 'UI Test Project B', rootFolder: projFolderB, createdAt: NOW },
  ],
  migrations: ['v1-to-v2', 'v2-to-v3'],
};

// row 89: a version 2 file with both targets, so the popover opens straight on
// the two groups (no migration). The migration notice is tested separately by
// dropping a memory.v1.json into the data dir further down.
const seededMemory = {
  version: 2,
  facts: [
    { id: 'mem-uifact1', fact: 'Seeded user profile fact', scope: 'global', target: 'user', source: 'explicit', updatedAt: NOW + 1 },
    { id: 'mem-uifact2', fact: 'Seeded global auto note', scope: 'global', target: 'notes', source: 'auto', updatedAt: NOW + 2 },
    { id: 'mem-uifact3', fact: 'Seeded project note', scope: PROJ_A, target: 'notes', source: 'explicit', updatedAt: NOW + 3 },
    { id: 'mem-uifact4', fact: 'Seeded other project note', scope: PROJ_B, target: 'notes', source: 'explicit', updatedAt: NOW + 4 },
  ],
};

/* ---------------- the run ---------------- */

if (!existsSync(ELECTRON_BIN)) {
  check('memory-ui: electron binary present (npm install first)', false, ELECTRON_BIN);
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(1);
}

// port selection before the seed: the settings endpoint carries the fake URL
enginePort = await freePort(9455);
await new Promise((resolve, reject) => {
  engineServer.once('error', reject);
  engineServer.listen(enginePort, '127.0.0.1', resolve);
});

mkdirSync(dataDir, { recursive: true });
writeFileSync(join(dataDir, 'purr-data.json'), JSON.stringify({ ...seededData, settings: { ...seededData.settings, endpoints: seededData.settings.endpoints.map((e) => ({ ...e, baseUrl: `http://127.0.0.1:${enginePort}` })) } }, null, 2));
writeFileSync(join(dataDir, 'memory.json'), JSON.stringify(seededMemory, null, 2));

const memoryFile = join(dataDir, 'memory.json');
const dataFile = join(dataDir, 'purr-data.json');
const readMemory = () => { try { return JSON.parse(readFileSync(memoryFile, 'utf8')); } catch { return null; } };
const readData = () => { try { return JSON.parse(readFileSync(dataFile, 'utf8')); } catch { return null; } };
const engineCount = async () => {
  try { return (await fetch(`http://127.0.0.1:${enginePort}/count`, { signal: AbortSignal.timeout(2000) })).json().then((r) => r.count); } catch { return -1; }
};

let port = await freePort(9355);
child = launchApp(port);
let wsUrl = await waitForCdp(port);
if (!wsUrl) {
  check('memory-ui: app launches with CDP under an isolated HOME', false, `no CDP page on port ${port}; see out/ build`);
  await cleanup();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(1);
}
check('memory-ui: app launches with CDP under an isolated HOME', true);
await connectCdp(wsUrl);
check('memory-ui: renderer boots with the memory API', await waitBooted());

// the sidebar is ready when all four seeded sessions render
await evalJs(`(async () => {
  for (let i = 0; i < 60; i++) {
    if (document.querySelectorAll('#sessionList .session-item').length >= 4) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
})()`).catch(() => false);

/* 1. the memory section renders the seeded facts ---------------- */

const render1 = await evalJs(`(async () => {
  document.querySelector('#btnSettings').click();
  const box = document.querySelector('#settingsMemory');
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 100));
    if (box && box.querySelectorAll('.ep-row').length >= 4) break;
  }
  const groups = [...box.querySelectorAll('.mem-group')].map((g) => ({
    title: g.querySelector('.mem-group-title')?.textContent,
    // 2026-12-18: one fill line per store - Notes carries Global + each project
    fills: [...g.querySelectorAll('[data-role="mem-fill"]')].map((el) => ({ text: el.textContent, cls: el.className })),
    // row 89: the scope pill (Global / Project: <name>) and the source badge
    rows: [...g.querySelectorAll('.ep-row')].map((row) => ({
      fact: row.querySelector('.ep-name')?.textContent,
      scope: row.querySelector('[data-role="mem-scope"]')?.textContent,
      source: row.querySelector('[data-role="mem-source"]')?.textContent,
      hasDel: !!row.querySelector('[data-role="mem-remove"]'),
    })),
  }));
  return { groups, rowCount: box.querySelectorAll('.ep-row').length, count: document.querySelector('#memCount')?.textContent, allActive: document.querySelector('#memFilterAll')?.classList.contains('primary') };
})()`).catch((e) => ({ error: String(e) }));
check('memory-ui: the popover opens on two groups (User profile, Notes) with fills, source badges and delete buttons',
  render1.groups?.length === 2
    && render1.groups[0].title === 'User profile'
    && render1.groups[0].rows.length === 1
    && render1.groups[0].rows[0].fact === 'Seeded user profile fact'
    && render1.groups[0].rows[0].source === 'you'
    && render1.groups[0].rows[0].scope === 'Global'
    && render1.groups[0].rows[0].hasDel
    && render1.groups[0].fills.length === 1
    && /\/ 1,000 characters$/.test(render1.groups[0].fills[0]?.text ?? '')
    && render1.groups[1].title === 'Notes'
    && render1.groups[1].rows.length === 3
    && render1.groups[1].rows.some((r) => r.source === 'auto')
    && render1.groups[1].rows.some((r) => r.source === 'you')
    && render1.groups[1].fills.length === 3
    && render1.groups[1].fills[0]?.text === `Global: ${'Seeded global auto note'.length} / 1,500 characters`
    && render1.groups[1].fills[1]?.text === `Project: UI Test Project: ${'Seeded project note'.length} / 1,500 characters`
    && render1.groups[1].fills[2]?.text === `Project: UI Test Project B: ${'Seeded other project note'.length} / 1,500 characters`
    && render1.rowCount === 4
    && render1.count === '4 facts' && render1.allActive === true,
  JSON.stringify(render1).slice(0, 400));

/* 2. the chips filter: All 4, Global 2, Project(projA) 3 rows ---- */

// best-effort bridge spy: when the exposed object accepts the wrap, the
// actual memory:list payloads are asserted too; the row sets below stand alone
const spyState = await evalJs(`(() => {
  try {
    const mem = window.purr.memory;
    const orig = mem.list;
    window.__listCalls = [];
    Object.defineProperty(mem, 'list', {
      configurable: true,
      value: (req) => { window.__listCalls.push(req === undefined ? null : req); return orig(req); },
    });
    return 'spy-ok';
  } catch (e) { return 'spy-failed: ' + (e && e.message); }
})()`).catch((e) => `spy-failed: ${e}`);

async function chipRows(chipSel) {
  return evalJs(`(async () => {
    const chip = document.querySelector('${chipSel}');
    chip.click();
    const box = document.querySelector('#settingsMemory');
    const before = box.querySelectorAll('.ep-row').length;
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 100));
      const rows = box.querySelectorAll('.ep-row').length;
      const hints = box.querySelectorAll('.empty-hint').length;
      if (rows !== before || hints > 0) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    return {
      rows: [...box.querySelectorAll('.ep-row')].map((row) => row.querySelector('.ep-name')?.textContent),
      active: chip.classList.contains('primary'),
      calls: window.__listCalls ? [...window.__listCalls] : null,
    };
  })()`).catch((e) => ({ error: String(e) }));
}

const globalRows = await chipRows('#memFilterGlobal');
check('memory-ui: the Global chip lists only the global facts',
  globalRows.rows?.length === 2 && globalRows.rows.includes('Seeded user profile fact') && globalRows.rows.includes('Seeded global auto note') && globalRows.active === true,
  JSON.stringify(globalRows).slice(0, 250));
const projectRows = await chipRows('#memFilterProject');
check('memory-ui: the Project chip lists global + the session project facts (the other project stays out)',
  projectRows.rows?.length === 3 && projectRows.rows.includes('Seeded project note') && !projectRows.rows.includes('Seeded other project note'),
  JSON.stringify(projectRows).slice(0, 250));
const allRows = await chipRows('#memFilterAll');
check('memory-ui: the All chip lists every fact again',
  allRows.rows?.length === 4 && allRows.rows.includes('Seeded other project note'),
  JSON.stringify(allRows).slice(0, 250));
if (spyState === 'spy-ok') {
  const calls = allRows.calls ?? [];
  const sawGlobal = calls.some((c) => c && c.scope === 'global');
  const sawProject = calls.some((c) => c && c.scope === PROJ_A);
  const sawAll = calls.some((c) => c === null || c === undefined);
  check('memory-ui: the chips send the memory:list payloads All/Global/Project', sawAll && sawGlobal && sawProject,
    JSON.stringify({ spyState, calls }).slice(0, 250));
} else {
  console.log(`SKIP  memory-ui: the chips send the memory:list payloads All/Global/Project :: ${spyState} (the row sets above carry the evidence)`);
}

/* 3. the per-row delete: row gone, disk entry gone, toast ------- */
// row 49 part 4: the trash icon opens the confirmation modal and the fact is
// removed only on Forget (the old inline .ep-del removed at once)

const del1 = await evalJs(`(async () => {
  const box = document.querySelector('#settingsMemory');
  const row = [...box.querySelectorAll('.ep-row')].find((r) => r.querySelector('.ep-name')?.textContent === 'Seeded global auto note');
  if (!row) return { error: 'row missing' };
  // row 83: the mockup's inline confirmation "Delete this fact? Delete / Keep"
  row.querySelector('[data-role="mem-remove"]').click();
  await new Promise((r) => setTimeout(r, 100));
  const confirmText = box.querySelector('[data-role="mem-confirm"]')?.textContent ?? '';
  const stillBeforeOk = [...box.querySelectorAll('.ep-row')].some((r) => r.querySelector('.ep-name')?.textContent === 'Seeded global auto note');
  box.querySelector('[data-role="mem-confirm-yes"]')?.click();
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 100));
    const still = [...box.querySelectorAll('.ep-row')].some((r) => r.querySelector('.ep-name')?.textContent === 'Seeded global auto note');
    if (!still) break;
  }
  return {
    confirmText,
    stillBeforeOk,
    rowsLeft: box.querySelectorAll('.ep-row').length,
    toast: document.querySelector('#toasts')?.textContent ?? '',
    count: document.querySelector('#memCount')?.textContent,
  };
})()`).catch((e) => ({ error: String(e) }));
const diskAfterDel = readMemory();
check('memory-ui: the delete button removes the row, the disk entry and toasts',
  del1.rowsLeft === 3 && del1.toast.includes('Fact forgotten') && del1.count === '3 facts'
    && del1.stillBeforeOk === true && /Delete this fact\?/.test(del1.confirmText ?? '')
    && diskAfterDel && !diskAfterDel.facts.some((f) => f.id === 'mem-uifact2'),
  JSON.stringify({ del1, diskIds: diskAfterDel?.facts?.map((f) => f.id) }).slice(0, 300));

// leave the Project filter on: on a session without a project it must fall back to All (review 1)
const projFilterOn = await chipRows('#memFilterProject');
check('memory-ui: the Project chip is the active filter before the switch to General',
  projFilterOn.active === true && projFilterOn.rows?.length === 2,
  JSON.stringify(projFilterOn).slice(0, 250));

/* close the popover before the sidebar work */
await evalJs(`document.querySelector('#btnSettingsPopClose').click(); true`).catch(() => undefined);

/* 4+5+6. switchSession triggers: project scope, global scope, the 2-message control */

async function clickSession(title) {
  return evalJs(`(async () => {
    const item = [...document.querySelectorAll('#sessionList .session-item')].find((el) => el.querySelector('.s-name')?.textContent === ${JSON.stringify(title)});
    if (!item) return false;
    item.click();
    return true;
  })()`).catch(() => false);
}

// the Project chip on a session WITHOUT a project is disabled
await clickSession('Mem UI General Session'); // leaves sess-a: extraction #1 (project scope)
await sleep(300);
const projChipState = await evalJs(`(async () => {
  document.querySelector('#btnSettings').click();
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 100));
    if (document.querySelector('#settingsMemory .ep-row')) break;
  }
  const chip = document.querySelector('#memFilterProject');
  return {
    disabled: chip.disabled, label: chip.textContent,
    projectActive: chip.classList.contains('primary'),
    allActive: document.querySelector('#memFilterAll').classList.contains('primary'),
    rows: document.querySelectorAll('#settingsMemory .ep-row').length,
  };
})()`).catch((e) => ({ error: String(e) }));
check('memory-ui: the Project chip is disabled on a session without a project',
  projChipState.disabled === true && projChipState.label === 'Project',
  JSON.stringify(projChipState));
check('memory-ui: a Project filter left on falls back to All on a session without a project (chip not highlighted)',
  projChipState.projectActive === false && projChipState.allActive === true && projChipState.rows >= 3,
  JSON.stringify(projChipState));
await evalJs(`document.querySelector('#btnSettingsPopClose').click(); true`).catch(() => undefined);

await clickSession('Mem UI Short Session'); // leaves sess-b: extraction #2 (global scope)
await sleep(300);
await clickSession('Mem UI Project Session'); // leaves sess-c: 2 messages, nothing to extract

// wait for the two auto facts to land (the probe makes each extraction take a second)
let memState = null;
for (let i = 0; i < 60; i++) {
  await sleep(500);
  memState = readMemory();
  const facts = memState?.facts ?? [];
  if (facts.some((f) => f.fact.includes('auto fact for PROJ')) && facts.some((f) => f.fact.includes('auto fact for GLOB'))) break;
}
const autoFacts = (memState?.facts ?? []).filter((f) => f.source === 'auto');
const projFact = autoFacts.find((f) => f.fact.includes('auto fact for PROJ'));
const globFact = autoFacts.find((f) => f.fact.includes('auto fact for GLOB'));
const shortFact = (memState?.facts ?? []).find((f) => f.fact.includes('for SHORT'));
const countAfterSwitch = await engineCount();
check('memory-ui: switching away extracts the facts (project scope for the project session, global for General)',
  !!projFact && projFact.scope === PROJ_A && !!globFact && globFact.scope === 'global' && countAfterSwitch === 2,
  JSON.stringify({ projFact, globFact, countAfterSwitch }).slice(0, 300));
check('memory-ui: a 2-message session extracts nothing (absence when the gate is not met)',
  !shortFact && countAfterSwitch === 2,
  JSON.stringify({ shortFact: shortFact ?? null, countAfterSwitch }).slice(0, 200));

/* 7. the 60 s throttle, observed through the real IPC ---------- */

const dirFirst = await evalJs(`(async () => window.purr.memory.extract({ sessionId: 'sess-d' }))()`).catch((e) => ({ error: String(e) }));
const dirFacts1 = (readMemory()?.facts ?? []).filter((f) => f.fact.includes('for DIR'));
const countAfterD1 = await engineCount();
check('memory-ui: memory:extract over IPC extracts a 4-message session once',
  dirFirst?.extracted === 2 && dirFacts1.length === 2 && dirFacts1.every((f) => f.source === 'auto' && f.scope === 'global') && countAfterD1 === 3,
  JSON.stringify({ dirFirst, dirFacts: dirFacts1.map((f) => f.fact), countAfterD1 }).slice(0, 300));

// four more text messages into sess-d, straight into the persisted file:
// the threshold is met on the next call, so only the throttle can block it
const dataNow = readData();
const sessD = (dataNow?.sessions ?? []).find((s) => s.id === 'sess-d');
if (sessD) {
  sessD.messages.push(
    { role: 'user', kind: 'text', text: 'more [[MEMUI:DIR]]' },
    { role: 'agent', kind: 'text', text: 'd' },
    { role: 'user', kind: 'text', text: 'e' },
    { role: 'agent', kind: 'text', text: 'f' },
  );
  writeFileSync(dataFile, JSON.stringify(dataNow, null, 2));
}
// read the injection back: the threshold must be met on the next call, so a
// pass below can only come from the throttle, never from the message gate
const injectedCount = ((readData()?.sessions ?? []).find((s) => s.id === 'sess-d')?.messages ?? []).length;
check('memory-ui: the four extra messages landed in the persisted file before the second call', injectedCount === 8, String(injectedCount));
const dirSecond = await evalJs(`(async () => window.purr.memory.extract({ sessionId: 'sess-d' }))()`).catch((e) => ({ error: String(e) }));
const dirFacts2 = (readMemory()?.facts ?? []).filter((f) => f.fact.includes('for DIR'));
const countAfterD2 = await engineCount();
check('memory-ui: the 60 s throttle holds a second extraction of the same session (no new engine request, no new facts)',
  dirSecond?.extracted === 0 && dirFacts2.length === 2 && !dirFacts2.some((f) => f.fact.includes('req 4')) && countAfterD2 === 3,
  JSON.stringify({ dirSecond, dirFacts: dirFacts2.map((f) => f.fact), countAfterD2 }).slice(0, 300));

/* 8. the agent prompt injects the memory blocks (row 88); none without facts
   (row 62: the single-shot sendReal path is gone, every message runs through
   the agent runtime, whose system prompt carries the frozen memory snapshot) */

await clickSession('Mem UI General Session'); // leaves sess-a: threshold not met, no extraction
await sleep(400);
const sendComposer = async (text) => evalJs(`(() => {
  const ta = document.querySelector('#composerInput');
  ta.value = ${JSON.stringify(text)};
  ta.dispatchEvent(new Event('input', { bubbles: true }));
  document.querySelector('#btnSend').click();
  return true;
})()`).catch((e) => ({ error: String(e) }));
const lastRequest = async () => {
  try {
    const res = await fetch(`http://127.0.0.1:${enginePort}/last-request`, { signal: AbortSignal.timeout(2000) });
    return await res.json();
  } catch { return null; }
};
async function waitUserMessage(marker) {
  for (let i = 0; i < 40; i++) {
    const req = await lastRequest();
    // sendReal puts the history first and the current request last
    const users = (req?.messages ?? []).filter((m) => m.role === 'user');
    const user = users[users.length - 1];
    if (user && String(user.content ?? '').includes(marker)) return req;
    await sleep(250);
  }
  return null;
}

await sendComposer('hello facts please');
const reqWithFacts = await waitUserMessage('hello facts please');
const sysWithFacts = (reqWithFacts?.messages ?? []).find((m) => m.role === 'system');
// the full headers, not the bare words: the memory guidance itself says
// "shown above as USER PROFILE and NOTES", so the bare words are in every
// prompt and only the block headers prove the block was injected
check('memory-ui: the agent prompt injects the USER PROFILE and NOTES blocks for the session scope',
  !!sysWithFacts && String(sysWithFacts.content ?? '').includes('USER PROFILE (who the user is)')
    && String(sysWithFacts.content ?? '').includes('NOTES (your notes')
    && String(sysWithFacts.content ?? '').includes('Seeded user profile fact')
    && String(sysWithFacts.content ?? '').includes('auto fact for GLOB'),
  JSON.stringify({ content: String(sysWithFacts?.content ?? '').slice(0, 200) }).slice(0, 300));

// empty the global facts through the real remove IPC: a General session then
// sends without a block (no block when there are no facts). The switch to the
// Short session leaves the General one, whose extraction lands first, so the
// scope is empty at send time.
await clickSession('Mem UI Short Session'); // leaves the General session
await sleep(1600); // let that extraction finish before emptying the scope
const globalIds = (await evalJs(`(async () => (await window.purr.memory.list({ scope: 'global' })).map((f) => f.id))()`).catch(() => [])) ?? [];
for (const id of globalIds) {
  await evalJs(`window.purr.memory.remove({ id: ${JSON.stringify(id)} })`).catch(() => undefined);
}
await sleep(300);
await sendComposer('hello again');
const reqNoFacts = await waitUserMessage('hello again');
const sysNoFacts = (reqNoFacts?.messages ?? []).find((m) => m.role === 'system');
check('memory-ui: the agent prompt sends no memory block when the scope has no facts',
  !!sysNoFacts && !String(sysNoFacts.content ?? '').includes('USER PROFILE (who the user is)') && !String(sysNoFacts.content ?? '').includes('NOTES (your notes'),
  JSON.stringify({ content: String(sysNoFacts?.content ?? '').slice(0, 160) }).slice(0, 250));

/* 9. the migration notice (row 89): a memory.v1.json in the data dir shows the
   line with the path and a Dismiss that hides it and saves the settings flag.
   The seeded file is version 2, so no migration runs; the backup() probe only
   checks that memory.v1.json exists, so a dummy one is enough. */

const v1BackupFile = join(dataDir, 'memory.v1.json');
writeFileSync(v1BackupFile, JSON.stringify({ version: 1, facts: [] }, null, 2));
const noticeOn = await evalJs(`(async () => {
  document.querySelector('#btnSettings').click();
  const box = document.querySelector('#settingsMemory');
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 100));
    if (box.querySelector('[data-role="mem-migration"]')) break;
  }
  const notice = box.querySelector('[data-role="mem-migration"]');
  return {
    present: !!notice,
    text: notice?.textContent ?? '',
    path: notice?.querySelector('.mono')?.textContent ?? '',
    hasDismiss: !!notice?.querySelector('[data-role="mem-migration-dismiss"]'),
  };
})()`).catch((e) => ({ error: String(e) }));
check('memory-ui: a memory.v1.json in the data dir shows the migration notice with the path and a Dismiss',
  noticeOn.present === true && /memory\.v1\.json$/.test(noticeOn.path ?? '') && /memory\.v1\.json/.test(noticeOn.text ?? '') && noticeOn.hasDismiss === true,
  JSON.stringify(noticeOn).slice(0, 250));

const noticeOff = await evalJs(`(async () => {
  document.querySelector('[data-role="mem-migration-dismiss"]').click();
  const box = document.querySelector('#settingsMemory');
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 100));
    if (!box.querySelector('[data-role="mem-migration"]')) break;
  }
  const settings = await window.purr.settings.get();
  return { gone: !box.querySelector('[data-role="mem-migration"]'), dismissed: settings.memoryMigrationDismissed === true };
})()`).catch((e) => ({ error: String(e) }));
check('memory-ui: Dismiss hides the migration notice and saves the settings flag',
  noticeOff.gone === true && noticeOff.dismissed === true,
  JSON.stringify(noticeOff).slice(0, 200));

/* 10. row 88 + 2026-12-18: the Notes fills are per zone - a full global zone
   reads full (1,500 / 1,500, warning colour) instead of hiding behind the sum
   with the project zones (the old summed line read ~46% of 4,500 for the same
   store). The User profile keeps its single line. */

await evalJs(`document.querySelector('#btnSettingsPopClose').click(); true`).catch(() => undefined);
await sleep(200);
const mkFact = (id, fact, scope, target, source, i) => ({ id, fact, scope, target, source, updatedAt: NOW + i });
writeFileSync(memoryFile, JSON.stringify({ version: 2, facts: [
  // the user profile full: 3 x 300 + 100 = 1,000 = its budget
  mkFact('mem-fu1', 'a'.repeat(300), 'global', 'user', 'explicit', 1),
  mkFact('mem-fu2', 'b'.repeat(300), 'global', 'user', 'auto', 2),
  mkFact('mem-fu3', 'c'.repeat(300), 'global', 'user', 'explicit', 3),
  mkFact('mem-fu4', 'd'.repeat(100), 'global', 'user', 'auto', 4),
  // the global notes full: 5 x 300 = 1,500 = its budget
  ...[1, 2, 3, 4, 5].map((i) => mkFact(`mem-fn${i}`, 'n'.repeat(300), 'global', 'notes', 'auto', 10 + i)),
  // two projects, partial
  mkFact('mem-fpa', 'p'.repeat(300), PROJ_A, 'notes', 'explicit', 20),
  mkFact('mem-fpb', 'q'.repeat(250), PROJ_B, 'notes', 'explicit', 21),
] }, null, 2));
const fills10 = await evalJs(`(async () => {
  document.querySelector('#btnSettings').click();
  const box = document.querySelector('#settingsMemory');
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 100));
    if (box.querySelectorAll('.mem-group').length >= 2) break;
  }
  document.querySelector('#memFilterAll').click();
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 100));
    if (box.querySelectorAll('.ep-row').length >= 11) break;
  }
  return [...box.querySelectorAll('.mem-group')].map((g) => ({
    title: g.querySelector('.mem-group-title')?.textContent,
    fills: [...g.querySelectorAll('[data-role="mem-fill"]')].map((el) => ({ text: el.textContent, cls: el.className })),
  }));
})()`).catch((e) => ({ error: String(e) }));
const grp10 = (t) => (Array.isArray(fills10) ? fills10.find((g) => g.title === t) : null);
const userG10 = grp10('User profile');
const notesG10 = grp10('Notes');
check('memory-ui: the Notes fills are per zone - a full global zone reads full, the projects keep their own fill',
  userG10?.fills?.length === 1
    && userG10.fills[0]?.text === '1,000 / 1,000 characters' && /\bwarn\b/.test(userG10.fills[0]?.cls ?? '')
    && notesG10?.fills?.length === 3
    && notesG10.fills[0]?.text === 'Global: 1,500 / 1,500 characters' && /\bwarn\b/.test(notesG10.fills[0]?.cls ?? '')
    && notesG10.fills[1]?.text === 'Project: UI Test Project: 300 / 1,500 characters'
    && notesG10.fills[2]?.text === 'Project: UI Test Project B: 250 / 1,500 characters',
  JSON.stringify(fills10).slice(0, 400));

/* 11. row 42 part 18 + 2026-12-18: "tine minte X" in a chat whose zone is
   full tells the user which zone is full and that nothing was saved; the
   store on disk stays untouched. */

await evalJs(`document.querySelector('#btnSettingsPopClose').click(); true`).catch(() => undefined);
await clickSession('Mem UI General Session');
await sleep(300);
await sendComposer('ține minte X');
let toast11 = '';
for (let i = 0; i < 40; i++) {
  toast11 = (await evalJs(`(() => document.querySelector('#toasts')?.textContent ?? '')()`).catch(() => '')) ?? '';
  if (/is full/.test(toast11)) break;
  await sleep(250);
}
const diskUser11 = (readMemory()?.facts ?? []).filter((f) => f.target === 'user');
check('memory-ui: a refused remember in chat toasts the full zone and saves nothing',
  /User profile is full \(1,000 \/ 1,000 characters\); the fact was not saved/.test(toast11)
    && diskUser11.length === 4 && !diskUser11.some((f) => f.fact.includes('tine minte')),
  JSON.stringify({ toast11, userFacts: diskUser11.length }).slice(0, 300));

try { rmSync(v1BackupFile, { force: true }); } catch { /* n/a */ }

await cleanup();
console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
console.log('ALL_MEMORY_UI_TESTS_PASSED');