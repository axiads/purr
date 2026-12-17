#!/usr/bin/env node
// Interaction tests for the row 02 projects sidebar (grouped sessions).
//
// Runs the built app (out/) under an ISOLATED HOME and an isolated --user-data-dir
// and drives it over CDP, exactly like test-settings-popover.mjs: the test
// process is named 'electron', not 'purr', so scripts/verify-runtime.mjs and
// the owner's running app are never touched, and nothing outside the temp home
// is read or written. It performs the sidebar's real actions (add through the
// IPC the + button flow ends in, the per-project + creating a session, the
// collapse toggles, the remove re-pointing sessions to General) and checks
// both the rendered sidebar and the request bodies/state main persisted.
//
// The native folder dialog behind #btnNewProject cannot be automated (the M2
// note in verify-runtime.mjs): the picker step is covered by V2 in row 07,
// everything after it (projects:add validation, grouping, inheritance) runs
// here through the same IPC channels.
//
// Usage: npm run build && node scripts/test-projects-ui.mjs
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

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
  check('projects-ui: the app is built (run npm run build first)', false, join(root, 'out/renderer/index.html'));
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
  if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails.exception?.description ?? r.exceptionDetails).slice(0, 300));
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
      if (await evalJs('!!(window.purr && window.purr.projects && window.purr.projects.list)')) return true;
    } catch { /* renderer-ul inca incarca */ }
    await sleep(250);
  }
  return false;
}

// boot() e async: API-ul exista in preload inainte ca sidebar-ul sa fie randat
async function waitSidebarReady() {
  for (let i = 0; i < 40; i++) {
    try {
      const n = await evalJs(`document.querySelectorAll('#sessionList .session-item').length`);
      if (n > 0) return true;
    } catch { /* contextul se recreate dupa reload */ }
    await sleep(250);
  }
  return false;
}

// forma sidebar-ului asa cum o vede utilizatorul: un rand pe grup, sesiunile
// din el, numarul afisat si starea de collapse
const SIDEBAR_SHAPE = `(() => {
  const list = document.querySelector('#sessionList');
  const out = [];
  let cur = null;
  for (const el of list.children) {
    if (el.classList.contains('s-group-head')) {
      cur = {
        group: el.querySelector('.s-group-name').textContent,
        projectId: el.getAttribute('data-project-id'),
        count: Number(el.querySelector('.s-group-count').textContent),
        collapsed: el.classList.contains('collapsed'),
        expanded: el.getAttribute('aria-expanded'),
        hasAdd: !!el.querySelector('.s-group-add'),
        hasDel: !!el.querySelector('.s-group-del'),
        sessions: [],
      };
      out.push(cur);
    } else if (el.classList.contains('session-item') && cur) {
      cur.sessions.push(el.querySelector('.s-name').textContent);
    }
  }
  return { groups: out, sessionItems: document.querySelectorAll('#sessionList .session-item').length };
})()`;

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

const home = mkdtempSync(join(tmpdir(), 'purr-projects-ui-'));
const foldRoot = mkdtempSync(join(tmpdir(), 'purr-projects-ui-fold-'));
const ALPHA = join(foldRoot, 'Alpha Project');
const BETA = join(foldRoot, 'Beta Project');
mkdirSync(join(ALPHA, '.purr'), { recursive: true });
mkdirSync(join(BETA, '.purr'), { recursive: true });
const ALPHA_INSTRUCTIONS = 'ALPHA-INSTRUCTIONS-ROW02';
writeFileSync(join(ALPHA, '.purr', 'instructions.md'), ALPHA_INSTRUCTIONS, 'utf8');

let child = null;

function launchApp(port) {
  // row 59 part 2: hidden test mode, so the folder dialog behind
  // projects:pick answers from the test queue (the only way a project root
  // is approved)
  const env = { ...process.env, HOME: home, DISPLAY: process.env.DISPLAY || ':0', PURR_TEST_HIDDEN: '1', PURR_TEST_NO_AUTO_PROBE: '1' };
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

// electron poate tine inca profilul cateva sute de ms dupa SIGTERM: dam timp
// procesului sa moara, apoi incercam stergerea temp home-ului cu retry
async function cleanup() {
  stopApp();
  await sleep(1500);
  for (let i = 0; i < 6; i++) {
    try { rmSync(home, { recursive: true, force: true }); rmSync(foldRoot, { recursive: true, force: true }); return; } catch { await sleep(500); }
  }
  console.log(`WARN could not remove the temp dirs: ${home}`);
}

process.on('exit', () => {
  // fallback best-effort pentru cai de eroare: drumul normal curata in cleanup()
  stopApp();
  try { rmSync(home, { recursive: true, force: true }); } catch { /* cleanup() reia */ }
  try { rmSync(foldRoot, { recursive: true, force: true }); } catch { /* cleanup() reia */ }
});

/* ---------------- the run ---------------- */

if (!existsSync(ELECTRON_BIN)) {
  check('projects-ui: electron binary present (npm install first)', false, ELECTRON_BIN);
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(1);
}

const storeFile = join(home, '.config/purr/purr-data.json');
const readDisk = () => { try { return JSON.parse(readFileSync(storeFile, 'utf8')); } catch { return null; } };

let port = await freePort(9433);
child = launchApp(port);
let wsUrl = await waitForCdp(port);
if (!wsUrl) {
  check('projects-ui: app launches with CDP under an isolated HOME', false, `no CDP page on port ${port}; see out/ build`);
  await cleanup();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(1);
}
check('projects-ui: app launches with CDP under an isolated HOME', true);
await connectCdp(wsUrl);
check('projects-ui: renderer boots with the projects API', await waitBooted());
check('projects-ui: the sidebar renders (General group holds the boot sessions)', await waitSidebarReady());

// 1. API surface + the New project button
const surface = await evalJs(`(() => ({
  keys: ['list', 'add', 'rename', 'remove', 'instructions', 'pick'].every((k) => typeof window.purr.projects[k] === 'function'),
  btn: !!document.querySelector('#btnNewProject'),
  btnClass: document.querySelector('#btnNewProject')?.className ?? '',
}))()`).catch((e) => ({ error: String(e) }));
check('projects-ui: PurrApi.projects is fully exposed and #btnNewProject exists',
  surface.keys === true && surface.btn === true && (surface.btnClass.includes('new-btn') || surface.btnClass.includes('icon-btn')), JSON.stringify(surface).slice(0, 200));

// 2. first boot: one General group, the first-run session under it, no
// project groups (row 57 part 2: no demo sessions any more, a fresh profile
// starts with one empty session)
let shape = await evalJs(SIDEBAR_SHAPE).catch((e) => ({ error: String(e) }));
check('projects-ui: before any project the sidebar is one General group with the one first-run session',
  shape.groups?.length === 1 && shape.groups[0].group === 'General' && shape.groups[0].projectId === null && shape.groups[0].sessions.length === 1 && shape.groups[0].hasAdd === false,
  JSON.stringify(shape).slice(0, 300));

// 3. add through the IPC the picker flow ends in (row 02 (a): main writes them)
const added = await evalJs(`(async () => {
  // row 59 part 2: a renderer-made path is refused; projects:pick (the
  // hidden-mode dialog queue) approves the root first
  let refused = '';
  try { await window.purr.projects.add({ rootFolder: ${JSON.stringify(ALPHA)} }); } catch (e) { refused = String(e.message); }
  if (!/folder picker/.test(refused)) return { refusedNot: refused };
  await window.purr.fs.testQueuePickFolder(${JSON.stringify(ALPHA)});
  await window.purr.projects.pick();
  const a = await window.purr.projects.add({ rootFolder: ${JSON.stringify(ALPHA)} });
  await window.purr.fs.testQueuePickFolder(${JSON.stringify(BETA)});
  await window.purr.projects.pick();
  const b = await window.purr.projects.add({ rootFolder: ${JSON.stringify(BETA)} });
  const list = await window.purr.projects.list();
  return { a, b, listIds: list.map((p) => p.id) };
})()`).catch((e) => ({ error: String(e) }));
const alphaOk = added.a?.name === 'Alpha Project' && /^proj-[0-9a-f]{8}$/.test(added.a?.id ?? '') && added.a?.instructions === ALPHA_INSTRUCTIONS;
check('projects-ui: projects:add returns proj-<uuid> projects, name from the folder, instructions cached',
  alphaOk && added.b?.name === 'Beta Project' && added.listIds?.length === 2, JSON.stringify(added).slice(0, 300));
const diskAfterAdd = readDisk();
check('projects-ui: main persisted both projects (the renderer never sent them)',
  diskAfterAdd?.projects?.length === 2 && diskAfterAdd?.projects?.[0]?.rootFolder === ALPHA && diskAfterAdd?.projects?.[1]?.rootFolder === BETA,
  JSON.stringify(diskAfterAdd?.projects?.map((p) => p.name)).slice(0, 200));

// 4. the duplicate refusal the row pins (positive control: the adds above worked)
const dup = await evalJs(`(async () => {
  try { await window.purr.projects.add({ rootFolder: ${JSON.stringify(ALPHA)} }); return 'resolved'; }
  catch (e) { return e.message; }
})()`).catch((e) => String(e));
check('projects-ui: a second project for the same folder is refused with the row text',
  // Electron imbraca eroarea main-ului: "Error invoking remote method 'projects:add': Error: <msg>"
  typeof dup === 'string' && dup.includes('That folder is already a project'), JSON.stringify(dup).slice(0, 160));

// 5. reload: the sidebar groups by project (boot reads the main cache)
await evalJs('location.reload()').catch(() => undefined);
await sleep(600);
await waitBooted();
await waitSidebarReady();
shape = await evalJs(SIDEBAR_SHAPE).catch((e) => ({ error: String(e) }));
const gNames = shape.groups?.map((g) => g.group);
check('projects-ui: after a reload the sidebar shows one head per project plus General',
  gNames?.length === 3 && gNames[0] === 'Alpha Project' && gNames[1] === 'Beta Project' && gNames[2] === 'General',
  JSON.stringify(shape).slice(0, 400));
check('projects-ui: project heads carry the + and the remove button; General does not; counts are right',
  shape.groups?.[0]?.hasAdd === true && shape.groups?.[0]?.hasDel === true && shape.groups?.[2]?.hasAdd === false && shape.groups?.[2]?.hasDel === false
    && shape.groups?.[0]?.count === 0 && shape.groups?.[1]?.count === 0 && shape.groups?.[2]?.count === 1 && shape.groups?.[2]?.sessions?.length === 1,
  JSON.stringify(shape.groups?.map((g) => [g.group, g.count, g.sessions.length])).slice(0, 300));

// 6. the + on a project creates a session inheriting rootFolder as workFolder
const plus = await evalJs(`(async () => {
  const head = document.querySelector('.s-group-head[data-project-id]');
  const pid = head.getAttribute('data-project-id');
  head.querySelector('.s-group-add').click();
  await new Promise((r) => setTimeout(r, 600));
  const st = await window.purr.store.get();
  const s = st.sessions.find((x) => x.projectId === pid);
  // head-ul a fost re-randat de click: citim numarul din nodul nou
  const head2 = document.querySelector('.s-group-head[data-project-id]');
  return { pid, count: Number(head2.querySelector('.s-group-count').textContent), session: s ? { workFolder: s.workFolder, title: s.title, projectId: s.projectId } : null };
})()`).catch((e) => ({ error: String(e) }));
check('projects-ui: the per-project + creates a session with workFolder = rootFolder and the projectId',
  plus.session?.workFolder === ALPHA && plus.session?.title === 'New session' && plus.session?.projectId === plus.pid && plus.count === 1,
  JSON.stringify(plus).slice(0, 300));

// 7. the inheritance survives a reload (persisted sessions keep the projectId).
// Row 57 part 2: General now holds only the empty first-run session, which
// is not the current one any more, so the row 49 part 9 rule does not list it
// (General shows 0)
await evalJs('location.reload()').catch(() => undefined);
await sleep(600);
await waitBooted();
await waitSidebarReady();
shape = await evalJs(SIDEBAR_SHAPE).catch((e) => ({ error: String(e) }));
check('projects-ui: after a reload the session still sits under its project',
  shape.groups?.[0]?.count === 1 && shape.groups?.[0]?.sessions?.length === 1 && shape.groups?.[0]?.sessions[0] === 'New session' && shape.groups?.[2]?.count === 0,
  JSON.stringify(shape.groups?.map((g) => [g.group, g.count])).slice(0, 300));

// 8. collapse and expand (row 42 part 8 changed the pinned behaviour: the
// head click SELECTS the project, the chevron keeps the collapse toggle; the
// collapsed class is still the state)
const collapsed = await evalJs(`(async () => {
  const head = document.querySelector('.s-group-head[data-project-id]');
  const before = document.querySelectorAll('#sessionList .session-item').length;
  head.querySelector('.s-chev').click();
  await new Promise((r) => setTimeout(r, 200));
  const h2 = document.querySelector('.s-group-head[data-project-id]');
  const during = document.querySelectorAll('#sessionList .session-item').length;
  h2.querySelector('.s-chev').click();
  await new Promise((r) => setTimeout(r, 200));
  const h3 = document.querySelector('.s-group-head[data-project-id]');
  const after = document.querySelectorAll('#sessionList .session-item').length;
  return { before, during, after, collapsedClass: h2.classList.contains('collapsed'), expandedAttr: h3.getAttribute('aria-expanded') };
})()`).catch((e) => ({ error: String(e) }));
check('projects-ui: clicking a project group chevron collapses it (sessions hidden) and expands again',
  collapsed.before === 1 && collapsed.during === 0 && collapsed.after === 1 && collapsed.collapsedClass === true && collapsed.expandedAttr === 'true',
  JSON.stringify(collapsed).slice(0, 300));

const generalCollapsed = await evalJs(`(async () => {
  const heads = [...document.querySelectorAll('.s-group-head')];
  const general = heads.find((h) => !h.getAttribute('data-project-id'));
  general.querySelector('.s-chev').click();
  await new Promise((r) => setTimeout(r, 200));
  const during = document.querySelectorAll('#sessionList .session-item').length;
  [...document.querySelectorAll('.s-group-head')].find((h) => !h.getAttribute('data-project-id')).querySelector('.s-chev').click();
  await new Promise((r) => setTimeout(r, 200));
  return { during, after: document.querySelectorAll('#sessionList .session-item').length };
})()`).catch((e) => ({ error: String(e) }));
check('projects-ui: the General group collapses too and holds its sessions when open',
  generalCollapsed.during === 1 && generalCollapsed.after === 1, JSON.stringify(generalCollapsed).slice(0, 200));

// 9. remove asks in a confirm modal first (owner 2026-12-17), and the
// confirmed removal re-points the project's sessions to General and persists
// (row 02 (c))
const removed = await evalJs(`(async () => {
  const head = document.querySelector('.s-group-head[data-project-id]');
  const pid = head.getAttribute('data-project-id');
  const name = head.querySelector('.s-group-name').textContent;
  const back = document.querySelector('#projectRemoveModal');
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  head.querySelector('.s-group-del').click();
  await wait(150);
  const opened = back.classList.contains('open');
  const text = document.querySelector('#projectRemoveText').textContent;
  // Escape closes the modal and nothing is removed
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await wait(150);
  const escClosed = back.classList.contains('open') === false
    && [...document.querySelectorAll('.s-group-head')].some((h) => h.getAttribute('data-project-id') === pid);
  // Keep leaves the project
  document.querySelector('.s-group-head[data-project-id="' + pid + '"] .s-group-del').click();
  await wait(150);
  document.querySelector('#btnProjectRemoveCancel').click();
  await wait(150);
  const kept = back.classList.contains('open') === false
    && [...document.querySelectorAll('.s-group-head')].some((h) => h.getAttribute('data-project-id') === pid);
  // the confirm removes it
  document.querySelector('.s-group-head[data-project-id="' + pid + '"] .s-group-del').click();
  await wait(150);
  const reopened = back.classList.contains('open');
  document.querySelector('#btnProjectRemoveOk').click();
  // the renderer persists through a 300 ms debounce, and a background
  // window's timers can be throttled past a fixed 800 ms wait (review of
  // row 07: 2 failures in 12 runs); wait for the persisted state instead,
  // up to 5 s, and still assert it below
  let st = null;
  const t0 = performance.now();
  await wait(800);
  while (true) {
    st = await window.purr.store.get();
    if (st.sessions.every((s) => (s.projectId ?? null) !== pid) || performance.now() - t0 > 5000) break;
    await wait(100);
  }
  const list = await window.purr.projects.list();
  const shapeHeads = [...document.querySelectorAll('.s-group-head')].map((h) => h.querySelector('.s-group-name').textContent);
  const toasts = document.querySelector('#toasts').textContent;
  const general = [...document.querySelectorAll('.s-group-head')].find((h) => !h.getAttribute('data-project-id'));
  return { pid, name, opened, text, escClosed, kept, reopened, heads: shapeHeads, listIds: list.map((p) => p.id), sessionProjectIds: st.sessions.map((s) => s.projectId ?? null), generalCount: Number(general.querySelector('.s-group-count').textContent), toast: toasts.includes('moved to General') };
})()`).catch((e) => ({ error: String(e) }));
check('projects-ui: the remove button asks in a confirm modal (Escape and Keep keep the project)',
  removed.opened === true && removed.escClosed === true && removed.kept === true && removed.reopened === true
    && typeof removed.text === 'string' && removed.text.includes(removed.name ?? '') && removed.text.includes('General'),
  JSON.stringify(removed).slice(0, 400));
check('projects-ui: the confirmed removal re-points its session to General, in the UI and in the store',
  removed.heads?.length === 2 && removed.heads?.includes('Beta Project') && removed.heads?.includes('General')
    && !removed.listIds?.includes(removed.pid) && removed.sessionProjectIds?.every((x) => x === null) && removed.generalCount === 1 && removed.toast === true,
  JSON.stringify(removed).slice(0, 400));
let diskAfterRemove = readDisk();
for (let i = 0; i < 20 && diskAfterRemove?.sessions?.some((s) => (s.projectId ?? null) === removed.pid); i++) {
  await sleep(100);
  diskAfterRemove = readDisk();
}
check('projects-ui: the store file holds one project and the re-pointed session (persisted, not just in memory)',
  diskAfterRemove?.projects?.length === 1 && diskAfterRemove?.projects?.[0]?.name === 'Beta Project'
    && diskAfterRemove?.sessions?.every((s) => s.projectId == null),
  JSON.stringify({ projects: diskAfterRemove?.projects?.map((p) => p.name), sessions: diskAfterRemove?.sessions?.map((s) => s.projectId ?? null) }).slice(0, 300));

// 10. instructions are re-read on demand and capped (the same helper everywhere)
const instr = await evalJs(`(async () => {
  const list = await window.purr.projects.list();
  const beta = list.find((p) => p.name === 'Beta Project');
  const before = await window.purr.projects.instructions({ id: beta.id });
  let unknown = 'resolved';
  try { await window.purr.projects.instructions({ id: 'proj-zzz' }); } catch (e) { unknown = e.message; }
  return { before: before.instructions, unknown };
})()`).catch((e) => ({ error: String(e) }));
check('projects-ui: instructions without a file give null; an unknown id is refused',
  instr.before === null && typeof instr.unknown === 'string' && instr.unknown.includes('Unknown project'), JSON.stringify(instr).slice(0, 200));
writeFileSync(join(BETA, '.purr', 'instructions.md'), 'z'.repeat(5000), 'utf8');
const instrAfter = await evalJs(`(async () => {
  const list = await window.purr.projects.list();
  const beta = list.find((p) => p.name === 'Beta Project');
  const r = await window.purr.projects.instructions({ id: beta.id });
  return r.instructions ? { len: r.instructions.length, endsWithMarker: r.instructions.endsWith(' [...truncated]'), head4000ok: r.instructions.slice(0, 4000) === 'z'.repeat(4000) } : { null: true };
})()`).catch((e) => ({ error: String(e) }));
check('projects-ui: a file written after the add is picked up on demand, capped at 4000 + the marker',
  instrAfter.len === 4015 && instrAfter.endsWithMarker === true && instrAfter.head4000ok === true, JSON.stringify(instrAfter).slice(0, 200));

// ---- row 46 part 4: the group-head icons (folder glyph for projects,
// chat bubble for General), taken from fileIcons.ts, never a colour of
// their own ----
const icons = await evalJs(`(() => {
  const heads = [...document.querySelectorAll('.s-group-head')];
  const beta = heads.find((h) => h.hasAttribute('data-project-id'));
  const general = heads.find((h) => !h.hasAttribute('data-project-id'));
  const shape = (head) => {
    const wrap = head.querySelector('.s-group-ico');
    const svg = wrap ? wrap.querySelector('svg') : null;
    const name = head.querySelector('.s-group-name');
    return {
      has: !!svg,
      paths: svg ? svg.querySelectorAll('path').length : -1,
      color: svg ? (svg.getAttribute('style') ?? '') : '',
      beforeName: !!(wrap && name && (wrap.compareDocumentPosition(name) & Node.DOCUMENT_POSITION_FOLLOWING)),
    };
  };
  return { beta: shape(beta), general: shape(general) };
})()`).catch((e) => ({ error: String(e) }));
check('row46-4: the project head carries the folder glyph (open, expanded) before the name, in the folderIcon colour',
  // merge with row 45: folderIcon() is --accent since row 45 part 10 (row
  // 46 takes the colour FROM folderIcon by design, so it follows)
  icons.beta?.has === true && icons.beta?.paths === 2 && icons.beta?.color?.includes('var(--accent)') && icons.beta?.beforeName === true,
  JSON.stringify(icons).slice(0, 300));
// cfaa7f5 (owner 2026-12-17) gave the General chat bubble the folder's
// accent colour and followed the pin in test-explorer; this guard still
// pinned the muted one and went red on that commit
check('row46-4: General carries the chat-bubble icon (two overlapping bubbles) in the accent colour, before the name',
  icons.general?.has === true && icons.general?.paths >= 2 && icons.general?.color?.includes('var(--accent)') && icons.general?.beforeName === true,
  JSON.stringify(icons).slice(0, 300));
const iconCollapsed = await evalJs(`(async () => {
  const head = document.querySelector('.s-group-head[data-project-id]');
  head.querySelector('.s-chev').click();
  await new Promise((r) => setTimeout(r, 200));
  const svg = document.querySelector('.s-group-head[data-project-id] .s-group-ico svg');
  const paths = svg ? svg.querySelectorAll('path').length : -1;
  document.querySelector('.s-group-head[data-project-id] .s-chev').click();
  await new Promise((r) => setTimeout(r, 200));
  return { paths };
})()`).catch((e) => ({ error: String(e) }));
check('row46-4: the folder glyph shows closed while the group is collapsed and open again when expanded',
  iconCollapsed.paths === 1, JSON.stringify(iconCollapsed));

// ---- row 46 part 5: the active project follows the selected session ----
const follow = await evalJs(`(async () => {
  const api = window.purr;
  const heads = () => [...document.querySelectorAll('.s-group-head')];
  const betaPid = heads().find((h) => h.hasAttribute('data-project-id'))?.getAttribute('data-project-id') ?? null;
  const activeHeadPid = () => heads().find((h) => h.classList.contains('active'))?.getAttribute('data-project-id') ?? null;
  const label = () => document.querySelector('#btnNewSessionLabel')?.textContent ?? '';
  const sessionUnder = (pidWanted) => {
    const list = document.querySelector('#sessionList');
    let cur = 'none';
    for (const el of list.children) {
      if (el.classList.contains('s-group-head')) cur = el.getAttribute('data-project-id') ?? 'general';
      else if (el.classList.contains('session-item') && (pidWanted === 'general' ? cur === 'general' : cur === pidWanted)) return el;
    }
    return null;
  };
  const out = { betaPid };
  // 1. clicking the Beta head still selects the project explicitly
  heads().find((h) => h.getAttribute('data-project-id') === betaPid).click();
  await new Promise((r) => setTimeout(r, 250));
  out.selected = { active: activeHeadPid(), label: label() };
  // 2. clicking a General session clears the active project at once
  const g = sessionUnder('general');
  if (g) { g.click(); await new Promise((r) => setTimeout(r, 250)); }
  out.afterGeneral = { active: activeHeadPid(), label: label(), session: document.querySelector('.session-item.active .s-name')?.textContent ?? '' };
  await new Promise((r) => setTimeout(r, 700)); // the debounced persist
  out.generalPersisted = (await api.store.get()).activeProjectId ?? null;
  // 3. the + under Beta creates AND selects a session of Beta: Beta follows
  //    (steps 4-5 run after the seed below: row 49 part 9 hides empty
  //    non-current sessions, and both sessions step 4 clicks would be empty)
  heads().find((h) => h.getAttribute('data-project-id') === betaPid).querySelector('.s-group-add').click();
  await new Promise((r) => setTimeout(r, 400));
  out.afterPlus = { active: activeHeadPid(), label: label() };
  return out;
})()`).catch((e) => ({ error: String(e) }));
// row 49 part 9: the sessions step 4 clicks (the General one and the Beta
// session created by the +) stop being listed once they are empty and not
// the current one - give them one message each through the store, reload,
// then run steps 4-5
const betaPidForSeed = follow?.betaPid ?? null;
if (betaPidForSeed) {
  await evalJs(`(async () => {
    for (let i = 0; i < 40; i++) {
      const st = await window.purr.store.get();
      const beta = (st.sessions ?? []).find((x) => x.projectId === ${JSON.stringify(betaPidForSeed)} && (x.messages ?? []).length === 0);
      if (beta) {
        const sessions = (st.sessions ?? []).map((x) => (x.projectId === ${JSON.stringify(betaPidForSeed)} || (!x.projectId && (x.messages ?? []).length === 0))
          ? { ...x, messages: [...(x.messages ?? []), { role: 'user', kind: 'text', text: 'row46 part 5 seed' }] }
          : x);
        await window.purr.store.save({ ...st, sessions });
        setTimeout(() => location.reload(), 50);
        return true;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    return false;
  })()`).catch(() => false);
  let r46p5Back = false;
  for (let i = 0; i < 60 && !r46p5Back; i++) {
    await sleep(500);
    try { r46p5Back = await evalJs(`!!(window.purr && document.querySelector('#btnSend'))`); } catch { /* the page reloads */ }
  }
  const followBack = await evalJs(`(async () => {
    const api = window.purr;
    const heads = () => [...document.querySelectorAll('.s-group-head')];
    const activeHeadPid = () => heads().find((h) => h.classList.contains('active'))?.getAttribute('data-project-id') ?? null;
    const label = () => document.querySelector('#btnNewSessionLabel')?.textContent ?? '';
    const sessionUnder = (pidWanted) => {
      const list = document.querySelector('#sessionList');
      let cur = 'none';
      for (const el of list.children) {
        if (el.classList.contains('s-group-head')) cur = el.getAttribute('data-project-id') ?? 'general';
        else if (el.classList.contains('session-item') && (pidWanted === 'general' ? cur === 'general' : cur === pidWanted)) return el;
      }
      return null;
    };
    const out = {};
    // 4. a General session clears it again; a Beta session sets it again
    const g2 = sessionUnder('general');
    if (g2) { g2.click(); await new Promise((r) => setTimeout(r, 250)); }
    out.backToGeneral = { active: activeHeadPid(), label: label() };
    const b = sessionUnder(${JSON.stringify(betaPidForSeed)});
    if (b) { b.click(); await new Promise((r) => setTimeout(r, 250)); }
    out.backToBeta = { active: activeHeadPid(), label: label() };
    await new Promise((r) => setTimeout(r, 700));
    out.betaPersisted = (await api.store.get()).activeProjectId ?? null;
    return out;
  })()`).catch((e) => ({ error: String(e) }));
  Object.assign(follow, followBack);
}
check('row46-5: selecting a General session clears the active project (no head highlighted, label reads "New session")',
  follow.afterGeneral?.active === null && follow.afterGeneral?.label === 'New session' && follow.generalPersisted === null,
  JSON.stringify(follow).slice(0, 400));
check('row46-5: the per-project + selects its session, so the project becomes active and the label names it',
  follow.afterPlus?.active === follow.betaPid && follow.afterPlus?.label === 'New session in Beta Project',
  JSON.stringify({ betaPid: follow.betaPid, afterPlus: follow.afterPlus }).slice(0, 300));
check('row46-5: clicking a session of project B highlights B and the label reads "New session in B" (persisted too)',
  follow.backToGeneral?.active === null && follow.backToBeta?.active === follow.betaPid
    && follow.backToBeta?.label === 'New session in Beta Project' && follow.betaPersisted === follow.betaPid,
  JSON.stringify(follow).slice(0, 400));
check('row46-5: clicking the project head still selects it explicitly',
  follow.selected?.active === follow.betaPid && follow.selected?.label === 'New session in Beta Project',
  JSON.stringify(follow.selected).slice(0, 200));

await cleanup();
console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
console.log('ALL_PROJECTS_UI_TESTS_PASSED');
process.exit(0);