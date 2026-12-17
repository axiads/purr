#!/usr/bin/env node
// Interaction tests for package 34 (B): the reusable dropdown
// (src/renderer/src/dropdown.ts) that replaced every native <select> of the
// settings popover and the setup modal (README row 34 B).
//
// Runs the built app (out/) under an ISOLATED HOME and an isolated
// --user-data-dir and drives it over CDP, the same pattern as
// scripts/test-sidebar-width.mjs. Row 34 (D) from the start: every port comes
// from pickFreePort() (scripts/runtime-harness.mjs) and the app is launched
// with the engine probes mapped onto fresh dead ports, so a parallel
// npm run test:runtime holding its dummies cannot collide with this run.
//
// What it proves:
//   - the dropdown structure: the root keeps the id the native select had,
//     the button carries aria-haspopup=listbox / aria-expanded / aria-label,
//     the menu is a listbox of role=option rows;
//   row 49 part 5 removed the endpoint-kind dropdown with the inline form
//   (the connection wizard's tiles pick the kind now): the MCP section's
//   #setupCustomKind is the vehicle for the contract checks below, paired
//   with the composer's #permMode where two roots are needed (row 83: the
//   vehicle is Settings > AI > Advanced's download kind, #setupCustomKind)
//   (all sections stay in the DOM, hidden ones included);
//   - behaviour: click toggles; Arrow Up/Down, Home, End navigate; Enter
//     chooses; Escape closes and returns focus to the button; Tab closes; a
//     letter typeaheads to the first matching label; a click outside closes;
//     only one dropdown is open at a time;
//   - value/change: the root carries the select's value get/set (the setter
//     fires nothing, native semantics) and a user choice fires one bubbling
//     change event;
//   - clipping: the menu is positioned fixed against the viewport, flips
//     upward near the bottom edge and stays fully inside it while the
//     settings popover is scrolled; scroll and resize close it;
//   - no native <select> remains in the settings popover or the setup modal;
//   - row 44 (the portal): the open menu lives in a single overlay layer
//     under document.body (found through the button's aria-controls, the id
//     the menu carries), a dropdown inside a backdrop-filter container and
//     one inside a transform container open a menu whose bounding box is
//     inside the viewport and whose first option is the element under the
//     click point, a click inside the portaled menu (padding included)
//     counts as inside, the menu goes back to its root on close, and the
//     other composer menus (mode, reasoning) open in view.
//
// Usage: npm run build && node scripts/test-dropdown.mjs
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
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
  check('dropdown: the app is built (run npm run build first)', false, join(root, 'out/renderer/index.html'));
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

const home = mkdtempSync(join(tmpdir(), 'purr-dropdown-'));
const deadProbePorts = await Promise.all([pickFreePort(), pickFreePort(), pickFreePort()]);
const PROBE_PORTS_ENV = `11434=${deadProbePorts[0]},1234=${deadProbePorts[1]},8080=${deadProbePorts[2]}`;
let child = null;

function launchApp(port) {
  // hidden like verify-runtime (row 30): no window painted on the owner's screen
  const env = { ...process.env, HOME: home, DISPLAY: process.env.DISPLAY || ':0', PURR_TEST_HIDDEN: '1', PURR_TEST_NO_AUTO_PROBE: '1', PURR_TEST_PROBE_PORTS: PROBE_PORTS_ENV };
  // ELECTRON_RUN_AS_NODE din sesiune ar face binarul sa ruleze ca Node simplu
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
  await sleep(1500);
  for (let i = 0; i < 6; i++) {
    try { rmSync(home, { recursive: true, force: true }); return; } catch { await sleep(500); }
  }
  console.log(`WARN could not remove the temp home: ${home}`);
}

process.on('exit', () => {
  stopApp();
  try { rmSync(home, { recursive: true, force: true }); } catch { /* cleanup() reia */ }
});

/* ---------------- helpers in the page ---------------- */

// opens the settings popover and waits until it is rendered
const openPopover = `(async () => {
  const pop = document.querySelector('#settingsPop');
  if (!pop.classList.contains('open')) document.querySelector('#btnSettings').click();
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 100));
    if (pop.classList.contains('open') && document.querySelector('#setupCustomKind')) break;
  }
  // row 83: the vehicle lives in Settings > AI > Advanced
  pop.querySelector('.set-nav-item[data-section="ai"]').click();
  document.querySelector('#aiAdvanced').open = true;
  return pop.classList.contains('open');
})()`;
// row 83: shows the AI section with its Advanced part (the vehicle's home)
const SHOW_AI = `document.querySelector('#settingsPop').querySelector('.set-nav-item[data-section="ai"]').click(); document.querySelector('#aiAdvanced').open = true;`;

/* ---------------- the run ---------------- */

if (!existsSync(ELECTRON_BIN)) {
  check('dropdown: electron binary present (npm install first)', false, ELECTRON_BIN);
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(1);
}

const port = await pickFreePort();
child = launchApp(port);
const wsUrl = await waitForCdp(port);
if (!wsUrl) {
  check('dropdown: app launches with CDP under an isolated HOME', false, `no CDP page on port ${port}; see out/ build`);
  await cleanup();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(1);
}
check('dropdown: app launches with CDP under an isolated HOME', true);
await connectCdp(wsUrl);
check('dropdown: renderer boots with the purr API', await waitBooted());

// the boot probe drops (PURR_TEST_NO_AUTO_PROBE): the wizard opens; Skip
// dismisses it for good so the manager flow below is deterministic
await evalJs(`(async () => {
  const modal = document.querySelector('#setupModal');
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 100));
    if (modal.classList.contains('open')) break;
  }
  if (modal.classList.contains('open')) document.querySelector('#setupSkip').click();
  await new Promise((r) => setTimeout(r, 300));
})()`);

check('dropdown: the settings popover opens', await evalJs(openPopover));

/* ---- 1. the dropdown structure (ARIA) ---- */
// row 49 part 5: the kind dropdown is gone with the inline form; the
// transport dropdown of the MCP section carries the contract checks (the
// closed menu's display is its own, the hidden section does not change it)

const structure = await evalJs(`(() => {
  const rootEl = document.querySelector('#setupCustomKind');
  if (!rootEl) return { missing: true };
  const btn = rootEl.querySelector('button.dd-btn');
  const menu = rootEl.querySelector('.dd-menu');
  const opts = menu ? [...menu.querySelectorAll('[role="option"]')] : [];
  return {
    tag: rootEl.tagName,
    isDd: rootEl.classList.contains('dd'),
    haspop: btn?.getAttribute('aria-haspopup') ?? '',
    expanded: btn?.getAttribute('aria-expanded') ?? '',
    ariaLabel: btn?.getAttribute('aria-label') ?? '',
    menuRole: menu?.getAttribute('role') ?? '',
    menuDisplay: menu ? getComputedStyle(menu).display : '',
    optLabels: opts.map((o) => o.textContent),
    optSelected: opts.map((o) => o.getAttribute('aria-selected')),
    // the root sits directly before the MCP command input (settingsView
    // inserts it there); the old pin was 'in a .set-row'
    beforeCommand: rootEl.nextElementSibling?.id === 'setupCustomTag',
    // row 44 (decis de Claude): the menu carries a stable id and the button
    // aria-controls pointing to it (the closed menu still sits in the root)
    ariaControls: btn?.getAttribute('aria-controls') ?? '',
    menuId: menu?.id ?? '',
    menuInRoot: !!menu && rootEl.contains(menu),
  };
})()`).catch((e) => ({ evalError: String(e) }));
check('dropdown: the transport root keeps the select id, carries the listbox ARIA and the options',
  structure.tag === 'DIV' && structure.isDd === true && structure.haspop === 'listbox' && structure.expanded === 'false'
    && structure.ariaLabel === 'Custom download kind' && structure.menuRole === 'listbox' && structure.menuDisplay === 'none'
    && JSON.stringify(structure.optLabels) === JSON.stringify(['Ollama tag', 'Hugging Face file'])
    && JSON.stringify(structure.optSelected) === JSON.stringify(['true', 'false']) && structure.beforeCommand === true,
  JSON.stringify(structure).slice(0, 280));
check('dropdown: row 44 - the menu carries a stable id and the button aria-controls points to it',
  structure.ariaControls !== '' && structure.ariaControls === structure.menuId && structure.menuInRoot === true,
  JSON.stringify({ ariaControls: structure.ariaControls, menuId: structure.menuId }));

const noSelects = await evalJs(`(() => ({
  popSelects: document.querySelectorAll('#settingsPop select').length,
}))()`).catch((e) => ({ evalError: String(e) }));
check('dropdown: no native select remains in the settings popover', noSelects.popSelects === 0, JSON.stringify(noSelects));

/* ---- 2. click toggles ---- */

const toggle = await evalJs(`(async () => {
  const rootEl = document.querySelector('#setupCustomKind');
  const btn = rootEl.querySelector('button.dd-btn');
  // row 44: while open the menu lives in the portal layer under body, so it
  // is found through the button's aria-controls (same assertions as before)
  const menu = () => document.getElementById(btn.getAttribute('aria-controls'));
  btn.click();
  await new Promise((r) => setTimeout(r, 80));
  const openState = { open: menu().classList.contains('open'), expanded: btn.getAttribute('aria-expanded'), position: getComputedStyle(menu()).position, opacity: getComputedStyle(menu()).opacity };
  // an option click chooses: the open menu takes pointer events (the .open rule)
  const opts = [...menu().querySelectorAll('[role="option"]')];
  opts[1].click();
  await new Promise((r) => setTimeout(r, 80));
  const chosen = { value: rootEl.value, open: menu().classList.contains('open') };
  rootEl.value = 'ollama'; // put it back, the setter fires nothing
  btn.click();
  await new Promise((r) => setTimeout(r, 80));
  const reopened = menu().classList.contains('open');
  btn.click();
  await new Promise((r) => setTimeout(r, 80));
  const closedState = { open: menu().classList.contains('open'), expanded: btn.getAttribute('aria-expanded') };
  return { openState, chosen, reopened, closedState };
})()`).catch((e) => ({ evalError: String(e) }));
check('dropdown: a click toggles the menu open and closed (fixed and visible while open)',
  toggle.openState?.open === true && toggle.openState?.expanded === 'true' && toggle.openState?.position === 'fixed'
    && toggle.openState?.opacity === '1' && toggle.reopened === true && toggle.closedState?.open === false && toggle.closedState?.expanded === 'false',
  JSON.stringify(toggle).slice(0, 240));
check('dropdown: clicking an option chooses it and closes the menu',
  toggle.chosen?.value === 'hf' && toggle.chosen?.open === false, JSON.stringify(toggle?.chosen));

/* ---- 3. only one dropdown open at a time ---- */

const oneAtATime = await evalJs(`(async () => {
  const transport = document.querySelector('#setupCustomKind');
  const addSkill = document.querySelector('#permMode');
  // row 49 part 5: the kind dropdown is gone; the pair is transport + the
  // Add skill menu (both dropdown.ts roots; every section stays in the DOM).
  // Clicking the Add skill button only opens its menu - the onChange side
  // effects (folder import, URL mode) fire on an option pick, never here.
  // row 44: the open menus are found through each button's aria-controls
  const transportMenu = () => document.getElementById(transport.querySelector('button').getAttribute('aria-controls'));
  const skillMenu = () => document.getElementById(addSkill.querySelector('button').getAttribute('aria-controls'));
  transport.querySelector('button').click();
  await new Promise((r) => setTimeout(r, 80));
  addSkill.querySelector('button').click();
  await new Promise((r) => setTimeout(r, 80));
  const r1 = { transportOpen: transportMenu().classList.contains('open'), skillOpen: skillMenu().classList.contains('open') };
  addSkill.querySelector('button').click(); // close the skill menu again
  await new Promise((r) => setTimeout(r, 80));
  return r1;
})()`).catch((e) => ({ evalError: String(e) }));
check('dropdown: opening one dropdown closes the other (one open at a time)',
  oneAtATime.transportOpen === false && oneAtATime.skillOpen === true, JSON.stringify(oneAtATime));

/* ---- 4. keyboard: arrows, Home/End, Enter chooses ---- */

const keyboard = await evalJs(`(async () => {
  const rootEl = document.querySelector('#setupCustomKind');
  const btn = rootEl.querySelector('button.dd-btn');
  // row 44: the menu is found through the button's aria-controls once open
  const menu = () => document.getElementById(btn.getAttribute('aria-controls'));
  const opts = [...menu().querySelectorAll('[role="option"]')];
  let changes = 0;
  rootEl.addEventListener('change', () => { changes++; });
  const key = (k) => btn.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
  const ad = () => btn.getAttribute('aria-activedescendant');
  // closed: ArrowDown opens, the active option is the current value's
  key('ArrowDown');
  await new Promise((r) => setTimeout(r, 60));
  const openedOn = { open: menu().classList.contains('open'), ad: ad(), first: opts[0].id, second: opts[1].id };
  key('ArrowDown'); // -> http
  const down = ad();
  key('Home');
  const home = ad();
  key('End');
  const end = ad();
  key('ArrowUp'); // wraps from the last to the first
  const wrapUp = ad();
  key('ArrowDown'); // back to the second
  key('Enter');
  await new Promise((r) => setTimeout(r, 80));
  const chosen = { value: rootEl.value, label: btn.querySelector('span').textContent, open: menu().classList.contains('open'), changes, ad: ad() };
  // the row names "Enter/Space choose": Space chooses the active option the
  // same way Enter does (one more change event, menu closed)
  key('ArrowDown'); // reopen: the active option is the current value's (http)
  await new Promise((r) => setTimeout(r, 60));
  const spaceOpen = menu().classList.contains('open');
  key('ArrowUp'); // the active option becomes the first (stdio)
  key(' ');
  await new Promise((r) => setTimeout(r, 80));
  const spaceChosen = { value: rootEl.value, open: menu().classList.contains('open'), changes };
  // put it back without firing anything (native setter semantics)
  rootEl.value = 'ollama';
  const afterSet = { value: rootEl.value, changes };
  return { openedOn, down, home, end, wrapUp, chosen, spaceOpen, spaceChosen, afterSet };
})()`).catch((e) => ({ evalError: String(e) }));
check('dropdown: ArrowDown opens and the arrows/Home/End move the active option (wrapping)',
  keyboard.openedOn?.open === true && keyboard.openedOn?.ad === keyboard.openedOn?.first
    && keyboard.down === keyboard.openedOn?.second && keyboard.home === keyboard.openedOn?.first
    && keyboard.end === keyboard.openedOn?.second && keyboard.wrapUp === keyboard.openedOn?.first,
  JSON.stringify(keyboard).slice(0, 280));
check('dropdown: Enter chooses the active option (value, one change event, label, menu closed)',
  keyboard.chosen?.value === 'hf' && keyboard.chosen?.label === 'Hugging Face file'
    && keyboard.chosen?.open === false && keyboard.chosen?.changes === 1 && keyboard.chosen?.ad === null,
  JSON.stringify(keyboard?.chosen).slice(0, 240));
check('dropdown: Space chooses the active option (the row: "Enter/Space choose")',
  keyboard.spaceOpen === true && keyboard.spaceChosen?.value === 'ollama'
    && keyboard.spaceChosen?.open === false && keyboard.spaceChosen?.changes === 2,
  JSON.stringify({ spaceOpen: keyboard?.spaceOpen, spaceChosen: keyboard?.spaceChosen }).slice(0, 240));
check('dropdown: the value setter fires nothing (native select semantics)',
  keyboard.afterSet?.value === 'ollama' && keyboard.afterSet?.changes === 2, JSON.stringify(keyboard?.afterSet));

/* ---- 5. typeahead ---- */

const typeahead = await evalJs(`(async () => {
  const rootEl = document.querySelector('#setupCustomKind');
  const btn = rootEl.querySelector('button.dd-btn');
  // row 44: the menu is found through the button's aria-controls once open
  const menu = () => document.getElementById(btn.getAttribute('aria-controls'));
  let changes = 0;
  rootEl.addEventListener('change', () => { changes++; });
  btn.click();
  await new Promise((r) => setTimeout(r, 60));
  btn.dispatchEvent(new KeyboardEvent('keydown', { key: 'h', bubbles: true, cancelable: true }));
  await new Promise((r) => setTimeout(r, 80));
  const r1 = { value: rootEl.value, open: menu().classList.contains('open'), changes };
  rootEl.value = 'ollama';
  return r1;
})()`).catch((e) => ({ evalError: String(e) }));
check('dropdown: a letter typeaheads to (and selects) the first matching label',
  typeahead.value === 'hf' && typeahead.open === false && typeahead.changes === 1, JSON.stringify(typeahead));

/* ---- 6. Escape returns focus; Tab closes; outside click closes ---- */

const escapeFocus = await evalJs(`(async () => {
  // focus() inside a display:none subtree does nothing: the MCP section
  // (transport's home) shows first for this check
  ${SHOW_AI}
  await new Promise((r) => setTimeout(r, 150));
  const rootEl = document.querySelector('#setupCustomKind');
  const btn = rootEl.querySelector('button.dd-btn');
  // row 44: the menu is found through the button's aria-controls once open
  const menu = () => document.getElementById(btn.getAttribute('aria-controls'));
  btn.click();
  await new Promise((r) => setTimeout(r, 60));
  btn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  await new Promise((r) => setTimeout(r, 60));
  const r1 = { open: menu().classList.contains('open'), focused: document.activeElement === btn };
  // Tab closes (the default focus move is not simulated)
  btn.click();
  await new Promise((r) => setTimeout(r, 60));
  btn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
  await new Promise((r) => setTimeout(r, 60));
  const r2 = { open: menu().classList.contains('open'), expanded: btn.getAttribute('aria-expanded') };
  // a click outside closes
  btn.click();
  await new Promise((r) => setTimeout(r, 60));
  document.body.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 60));
  const r3 = { open: menu().classList.contains('open'), popStillOpen: document.querySelector('#settingsPop').classList.contains('open') };
  // the outside click above also closed the popover (settingsView rule): reopen
  if (!r3.popStillOpen) await (async () => { document.querySelector('#btnSettings').click(); await new Promise((r) => setTimeout(r, 300)); })();
  return { r1, r2, r3 };
})()`).catch((e) => ({ evalError: String(e) }));
check('dropdown: Escape closes and returns focus to the button',
  escapeFocus.r1?.open === false && escapeFocus.r1?.focused === true, JSON.stringify(escapeFocus?.r1));
check('dropdown: Tab closes the menu', escapeFocus.r2?.open === false && escapeFocus.r2?.expanded === 'false', JSON.stringify(escapeFocus?.r2));
check('dropdown: a click outside closes the menu (and the popover, its own rule)',
  escapeFocus.r3?.open === false, JSON.stringify(escapeFocus?.r3));

/* ---- 7. scroll and resize close the open menu ---- */

// guarantee the popover scrolls (the scroll event is the thing under test):
// row 49 part 5 moved the vehicle to the MCP section's transport dropdown,
// so seed ten MCP servers, close and reopen so the list renders (settingsView
// reloads on every open) and open the MCP section; at 1280x520 the modal body
// is short enough that the seeded rows definitely overflow. The fixtures are
// removed in the cleanup below
await sendCdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 520, deviceScaleFactor: 1, mobile: false });
await sleep(400);
const seededScroll = await evalJs(`(async () => {
  const api = window.purr;
  const cur = await api.settings.get();
  const servers = [];
  for (let i = 0; i < 10; i++) {
    servers.push({ id: 'mcp-dd-scroll-' + i, name: 'ddscroll' + i, transport: 'stdio', command: '/bin/true', enabled: false, enabledTools: [] });
  }
  await api.settings.set({ ...cur, mcpServers: servers });
  document.querySelector('#btnSettingsPopClose').click();
  await new Promise((r) => setTimeout(r, 150));
  document.querySelector('#btnSettings').click();
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 100));
    const p = document.querySelector('#settingsPop');
    if (p.classList.contains('open') && p.textContent.includes('ddscroll9')) break;
  }
  // row 42 part 17: the settings scroll inside the modal body now, not in
  // the backdrop; the servers live in the MCP section, so open it first
  const p = document.querySelector('#settingsPop');
  ${SHOW_AI}
  await new Promise((r) => setTimeout(r, 150));
  const scroller = p.querySelector('.set-modal-main');
  return { scrollable: scroller.scrollHeight > scroller.clientHeight };
})()`).catch((e) => ({ evalError: String(e) }));
check('dropdown: the seeded MCP servers make the settings modal body scroll (the scroll-close test has something to scroll)',
  seededScroll.scrollable === true, JSON.stringify(seededScroll));

const scrollClose = await evalJs(`(async () => {
  const pop = document.querySelector('#settingsPop');
  // row 42 part 17: the modal body is the scroller now (the backdrop never
  // scrolls); the transport dropdown lives in the MCP section
  ${SHOW_AI}
  await new Promise((r) => setTimeout(r, 150));
  const scroller = pop.querySelector('.set-modal-main');
  const rootEl = document.querySelector('#setupCustomKind');
  const btn = rootEl.querySelector('button.dd-btn');
  // row 44: the menu is found through the button's aria-controls once open
  const menu = () => document.getElementById(btn.getAttribute('aria-controls'));
  btn.click();
  await new Promise((r) => setTimeout(r, 60));
  const before = scroller.scrollTop;
  // scroll events are frame-synced and the window is hidden (frames throttle
  // under load): wait for the event itself instead of a guessed sleep
  const scrollFired = new Promise((resolve) => {
    const t = setTimeout(resolve, 800);
    scroller.addEventListener('scroll', () => { clearTimeout(t); resolve(); }, { once: true });
  });
  scroller.scrollTop = before + 40;
  await scrollFired;
  await new Promise((r) => setTimeout(r, 80));
  const afterScroll = menu().classList.contains('open');
  const scrolled = scroller.scrollTop !== before;
  btn.click();
  await new Promise((r) => setTimeout(r, 60));
  window.dispatchEvent(new Event('resize'));
  await new Promise((r) => setTimeout(r, 100));
  const afterResize = menu().classList.contains('open');
  scroller.scrollTop = 0;
  return { afterScroll, afterResize, scrolled };
})()`).catch((e) => ({ evalError: String(e) }));
check('dropdown: scrolling the settings modal body closes the open menu',
  scrollClose.scrolled === true && scrollClose.afterScroll === false, JSON.stringify(scrollClose));
check('dropdown: a window resize closes the open menu', scrollClose.afterResize === false, JSON.stringify(scrollClose));
await sendCdp('Emulation.clearDeviceMetricsOverride');
await sleep(300);

/* ---- 8. at 1280x600 scrolled to the bottom the menu flips up, fully inside ---- */

// row 42 part 17 changed the container: the settings are a centered modal
// now (max-height 84vh), so at 1280x600 the transport button can never come
// within a menu height of the window bottom (the rows below it plus the 8vh
// margin keep ~160px of space). The flip-up path is exercised at 1280x420,
// where the modal is short enough for the scrolled button to sit near the
// bottom edge - the same geometry the popover era reached at 600.
await sendCdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 420, deviceScaleFactor: 1, mobile: false });
await sleep(400);
const flip = await evalJs(`(async () => {
  const api = window.purr;
  const pop = document.querySelector('#settingsPop');
  // the transport dropdown lives in the MCP section: seed seven servers so
  // the section is tall enough to scroll at 420px. settingsView re-reads the
  // settings on every OPEN, so the seed goes in while the modal is closed
  // and the modal reopens after it (the same pattern the scroll fixtures use)
  const cur = await api.settings.get();
  const servers = [];
  for (let i = 0; i < 7; i++) servers.push({ id: 'mcp-dd-flip-' + i, name: 'ddflip' + i, transport: 'stdio', command: '/bin/true', enabled: false, enabledTools: [] });
  await api.settings.set({ ...cur, mcpServers: servers });
  if (pop.classList.contains('open')) document.querySelector('#btnSettingsPopClose').click();
  await new Promise((r) => setTimeout(r, 150));
  document.querySelector('#btnSettings').click();
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 100));
    if (pop.classList.contains('open')) break;
  }
  ${SHOW_AI}
  await new Promise((r) => setTimeout(r, 250));
  const scroller = pop.querySelector('.set-modal-main');
  const rootEl = document.querySelector('#setupCustomKind');
  const btn = rootEl.querySelector('button.dd-btn');
  // row 44: the menu is found through the button's aria-controls once open
  const menu = () => document.getElementById(btn.getAttribute('aria-controls'));
  // scroll until the transport button sits ~40px from the bottom edge: the
  // menu cannot fit below it, so the flip-up path is the one exercised
  scroller.scrollTop = 0;
  await new Promise((r) => setTimeout(r, 80));
  let r0 = btn.getBoundingClientRect();
  // wait for THIS scroll's event before opening: a late delivery would land
  // after open() and close the menu right away (frame-throttled hidden window)
  const scrollFired = new Promise((resolve) => {
    const t = setTimeout(resolve, 800);
    scroller.addEventListener('scroll', () => { clearTimeout(t); resolve(); }, { once: true });
  });
  scroller.scrollTop += Math.max(0, r0.bottom - (window.innerHeight - 40));
  await scrollFired;
  await new Promise((r) => setTimeout(r, 60));
  const r = btn.getBoundingClientRect();
  btn.click();
  await new Promise((r2) => setTimeout(r2, 120));
  const m = menu().getBoundingClientRect();
  const hit = document.elementFromPoint(m.left + 4, m.top + 4);
  const notClipped = !!hit && (hit === menu() || menu().contains(hit));
  const opts = [...menu().querySelectorAll('[role="option"]')];
  const out = {
    open: menu().classList.contains('open'),
    position: getComputedStyle(menu()).position,
    inside: m.top >= 0 && m.bottom <= window.innerHeight && m.left >= 0 && m.right <= window.innerWidth,
    flippedUp: m.bottom <= r.top + 1,
    spaceBelow: Math.round(window.innerHeight - r.bottom),
    btnBottom: Math.round(r.bottom), menuTop: Math.round(m.top), menuBottom: Math.round(m.bottom),
    innerHeight: window.innerHeight,
    notClipped,
    hit: hit ? hit.tagName.toLowerCase() + (hit.getAttribute('role') ?? '') : 'none',
    menuOffsetH: menu.offsetHeight,
  };
  btn.click(); // close again
  scroller.scrollTop = 0;
  // cleanup: the flip fixtures go away with the run
  const cur2 = await api.settings.get();
  await api.settings.set({ ...cur2, mcpServers: (cur2.mcpServers ?? []).filter((s) => !String(s.id).startsWith('mcp-dd-flip-')) });
  return out;
})()`).catch((e) => ({ evalError: String(e) }));
check('dropdown: at 1280x420 with the transport button near the bottom edge the menu flips upward, fully inside the viewport',
  flip.open === true && flip.position === 'fixed' && flip.inside === true && flip.flippedUp === true && flip.spaceBelow < (flip.menuBottom - flip.menuTop) + 20,  // row 83: no room below for the menu (the AI page ends under the button)
  JSON.stringify(flip).slice(0, 280));
check('dropdown: the flipped menu is not clipped by the scrolling popover (the point at its corner hits the menu)',
  flip.notClipped === true, JSON.stringify({ notClipped: flip.notClipped, hit: flip.hit }));
await sendCdp('Emulation.clearDeviceMetricsOverride');
await sleep(300);

/* ---- 9. row 83: Settings > AI (the old manager): no native select,
   #setupCustomKind is a dropdown; Escape on its open menu closes the menu
   only (the settings stay open) ---- */

const manager = await evalJs(`(async () => {
  const pop = document.querySelector('#settingsPop');
  if (!pop.classList.contains('open')) document.querySelector('#btnSettings').click();
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 100));
    if (pop.classList.contains('open') && document.querySelector('#setupCustomKind')) break;
  }
  ${SHOW_AI}
  await new Promise((r) => setTimeout(r, 300));
  const kind = document.querySelector('#setupCustomKind');
  const out = {
    modalOpen: pop.classList.contains('open'),
    modalSelects: pop.querySelectorAll('select').length + document.querySelectorAll('#setupModal select').length,
    kindTag: kind?.tagName ?? '',
    kindHasButton: !!kind?.querySelector('button.dd-btn'),
    kindOptions: kind ? [...kind.querySelectorAll('[role="option"]')].map((o) => o.textContent) : [],
    kindValue: kind?.value ?? '',
  };
  const kBtn = kind?.querySelector('button.dd-btn');
  const kMenu = () => (kBtn ? document.getElementById(kBtn.getAttribute('aria-controls')) : null);
  if (kBtn && kMenu()) {
    kBtn.click();
    await new Promise((r) => setTimeout(r, 60));
    const openedBefore = kMenu().classList.contains('open');
    kBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 200));
    out.escMenuOnly = {
      openedBefore,
      menuOpen: kMenu().classList.contains('open'),
      modalOpen: pop.classList.contains('open'),
      focused: document.activeElement === kBtn,
    };
  }
  return out;
})()`).catch((e) => ({ evalError: String(e) }));
check('dropdown: Settings > AI carries no native select and #setupCustomKind is the dropdown',
  manager.modalOpen === true && manager.modalSelects === 0 && manager.kindTag === 'DIV'
    && manager.kindHasButton === true && JSON.stringify(manager.kindOptions) === JSON.stringify(['Ollama tag', 'Hugging Face file'])
    && ['ollama', 'hf'].includes(manager.kindValue),  // the earlier checks left a choice
  JSON.stringify(manager).slice(0, 280));
check('dropdown: Escape on the open menu inside the settings closes the menu only (the settings stay open, focus on the button)',
  manager.escMenuOnly?.openedBefore === true && manager.escMenuOnly?.menuOpen === false
    && manager.escMenuOnly?.modalOpen === true && manager.escMenuOnly?.focused === true,
  JSON.stringify(manager.escMenuOnly ?? null));

/* ---- 10. row 44: the portal - the open menu lives under body, back to
   its root on close, and a click inside it (padding included) is inside ---- */

const portal = await evalJs(`(async () => {
  const rootEl = document.querySelector('#setupCustomKind');
  const btn = rootEl.querySelector('button.dd-btn');
  const menuId = btn.getAttribute('aria-controls');
  const out = {};
  btn.click();
  await new Promise((r) => setTimeout(r, 80));
  const menu = document.getElementById(menuId);
  out.open = menu.classList.contains('open');
  // the open menu is in the single overlay layer directly under body, not
  // inside the root (the root may carry backdrop-filter/transform: that is
  // what made position:fixed land at container-relative coordinates)
  out.portaled = menu.parentElement !== rootEl && menu.parentElement?.parentElement === document.body;
  out.layerId = menu.parentElement?.id ?? '';
  // a click inside the portaled menu counts as inside: the menu element
  // itself is its padding (the options are width:100%), so a click landing
  // on the menu must NOT close it
  menu.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 60));
  out.paddingClickKeepsOpen = menu.classList.contains('open');
  btn.click(); // toggle closed
  await new Promise((r) => setTimeout(r, 60));
  // on close the menu is back in the root and the layer went away with it
  const back = document.getElementById(menuId);
  out.backInRoot = !!back && rootEl.contains(back) && back !== menu.parentElement;
  out.layerGone = !document.getElementById('ddPortalLayer');
  return out;
})()`).catch((e) => ({ evalError: String(e) }));
check('dropdown: row 44 - the open menu is portaled to the single overlay layer under body and goes back to its root on close',
  portal.open === true && portal.portaled === true && portal.layerId === 'ddPortalLayer'
    && portal.backInRoot === true && portal.layerGone === true, JSON.stringify(portal));
check('dropdown: row 44 - a click inside the portaled menu (its padding) counts as inside (the menu stays open)',
  portal.paddingClickKeepsOpen === true, JSON.stringify({ paddingClickKeepsOpen: portal.paddingClickKeepsOpen }));

/* ---- 11. row 44: a dropdown inside a backdrop-filter container and one
   inside a transform container - the owner's bug (the composer has
   backdrop-filter): the menu must open IN VIEW, against the viewport ---- */

const portalGeom = await evalJs(`(async () => {
  // close the settings modal first: the geometry checks read elementFromPoint
  if (document.querySelector('#settingsPop')?.classList.contains('open')) document.querySelector('#btnSettingsPopClose')?.click();
  await new Promise((r) => setTimeout(r, 150));
  const mkBox = (extra) => {
    const d = document.createElement('div');
    d.style.cssText = 'position:fixed;left:60px;top:80px;width:220px;height:60px;' + extra;
    document.body.appendChild(d);
    return d;
  };
  const bd = mkBox('backdrop-filter:blur(2px);');
  const tr = mkBox('transform:translateZ(0);');
  // row 49 part 5: the kind dropdown is gone; the transport root carries both
  // container cases in turn (the assertions are about the container, not the
  // dropdown), and goes back to its settings row after each
  const transport = document.querySelector('#setupCustomKind');
  const transportHome = transport.parentElement;
  const out = {};
  for (const [name, box] of [['backdrop', bd], ['transform', tr]]) {
    const rootEl = transport;
    box.appendChild(rootEl);
    const btn = rootEl.querySelector('button.dd-btn');
    btn.click();
    await new Promise((r) => setTimeout(r, 80));
    const menu = document.getElementById(btn.getAttribute('aria-controls'));
    const m = menu.getBoundingClientRect();
    const first = menu.querySelector('[role="option"]');
    const fr = first.getBoundingClientRect();
    const hit = document.elementFromPoint(fr.left + fr.width / 2, fr.top + fr.height / 2);
    out[name] = {
      open: menu.classList.contains('open'),
      portaled: menu.parentElement !== rootEl && menu.parentElement?.parentElement === document.body,
      // the bounding box is inside the viewport ...
      inside: m.top >= 0 && m.bottom <= window.innerHeight && m.left >= 0 && m.right <= window.innerWidth,
      // ... and the element under the first option's click point IS the option
      hitOption: !!hit && (hit === first || first.contains(hit)),
      btnRect: [Math.round(btn.getBoundingClientRect().top), Math.round(btn.getBoundingClientRect().bottom)],
      menuRect: [Math.round(m.top), Math.round(m.bottom)],
      innerHeight: window.innerHeight,
    };
    btn.click(); // close: the menu goes back to its root
    await new Promise((r) => setTimeout(r, 60));
    out[name].backInRoot = rootEl.contains(document.getElementById(btn.getAttribute('aria-controls')));
  }
  // the roots go back to their settings rows, the boxes away
  transportHome.appendChild(transport);
  bd.remove();
  tr.remove();
  return out;
})()`).catch((e) => ({ evalError: String(e) }));
check('dropdown: row 44 - inside a backdrop-filter container the menu opens in view (box inside the viewport, first option under its click point)',
  portalGeom.backdrop?.open === true && portalGeom.backdrop?.portaled === true
    && portalGeom.backdrop?.inside === true && portalGeom.backdrop?.hitOption === true
    && portalGeom.backdrop?.backInRoot === true, JSON.stringify(portalGeom.backdrop ?? null).slice(0, 300));
check('dropdown: row 44 - inside a transform container the menu opens in view (same assertions)',
  portalGeom.transform?.open === true && portalGeom.transform?.portaled === true
    && portalGeom.transform?.inside === true && portalGeom.transform?.hitOption === true
    && portalGeom.transform?.backInRoot === true, JSON.stringify(portalGeom.transform ?? null).slice(0, 300));

/* ---- 12. row 44: the other composer controls that open menus (the reasoning
   dropdown) open in view. Row 48 part 1 removed the mode dropdown (#btnMode /
   #modeMenu are gone with it), so only the reasoning menu is checked here. ---- */

const composerMenus = await evalJs(`(async () => {
  const out = {};
  for (const [name, btnSel, menuSel] of [['reason', '#btnReason', '#reasonMenu']]) {
    const btn = document.querySelector(btnSel);
    btn.click();
    await new Promise((r) => setTimeout(r, 80));
    const menu = document.querySelector(menuSel);
    const m = menu.getBoundingClientRect();
    out[name] = {
      open: menu.classList.contains('open'),
      inside: m.top >= 0 && m.bottom <= window.innerHeight && m.left >= 0 && m.right <= window.innerWidth,
      rect: [Math.round(m.top), Math.round(m.bottom)],
      innerHeight: window.innerHeight,
    };
    btn.click(); // toggle closed again
    await new Promise((r) => setTimeout(r, 60));
    out[name].closedAgain = !menu.classList.contains('open');
  }
  return out;
})()`).catch((e) => ({ evalError: String(e) }));
check('dropdown: row 44 - the reasoning dropdown opens in view (inside the viewport)',
  composerMenus.reason?.open === true && composerMenus.reason?.inside === true && composerMenus.reason?.closedAgain === true,
  JSON.stringify(composerMenus.reason ?? null));

/* ---- 12b. row 44 review (F2): the composer's other controls stop the
   click's propagation (#btnReason, ...); a click on them is still an outside
   click for the open permission menu, which must close instead of staying
   portaled over the menu they open. Row 48 part 1 removed the mode dropdown,
   so only the reasoning control is checked here. ---- */

const permOutside = await evalJs(`(async () => {
  const out = {};
  for (const [name, btnSel, menuSel] of [['reason', '#btnReason', '#reasonMenu']]) {
    const btn = document.querySelector('#permMode button.dd-btn');
    btn.click();
    await new Promise((r) => setTimeout(r, 80));
    const menu = document.getElementById(btn.getAttribute('aria-controls'));
    const openedBefore = menu.classList.contains('open');
    document.querySelector(btnSel).click();
    await new Promise((r) => setTimeout(r, 80));
    out[name] = {
      openedBefore,
      permOpen: menu.classList.contains('open'),
      permBackInRoot: document.querySelector('#permMode').contains(menu),
      otherOpen: document.querySelector(menuSel).classList.contains('open'),
    };
    document.querySelector(btnSel).click(); // close the other menu again
    await new Promise((r) => setTimeout(r, 60));
  }
  return out;
})()`).catch((e) => ({ evalError: String(e) }));
for (const name of ['reason']) {
  check(`dropdown: row 44 review F2 - opening the ${name} menu closes the open permission menu (outside click through stopPropagation)`,
    permOutside[name]?.openedBefore === true && permOutside[name]?.permOpen === false
      && permOutside[name]?.permBackInRoot === true && permOutside[name]?.otherOpen === true,
    JSON.stringify(permOutside[name] ?? permOutside));
}

/* ---- 12c. owner 2026-12-17: every permission mode wears its own badge
   colour (ask teal, auto-accept green, bypass amber), read as computed
   styles of the composer pill against in-page probes of the same tokens. ---- */
const permBadges = await evalJs(`(async () => {
  const root = document.querySelector('#permMode');
  const btn = root.querySelector('button.dd-btn');
  // the hidden test window freezes the animation timeline (row 44), so the
  // pill's color transition would never finish and the computed color would
  // stay at the previous mode's; the backgrounds are not in the transition
  const btnTransition = btn.style.transition;
  btn.style.transition = 'none';
  const probe = document.createElement('span');
  document.body.appendChild(probe);
  const probeColor = (token) => { probe.style.color = token; return getComputedStyle(probe).color; };
  const probeBg = (value) => { probe.style.background = value; return getComputedStyle(probe).backgroundColor; };
  const out = {};
  for (const [i, mode] of ['ask', 'auto-accept', 'bypass'].entries()) {
    // the real path: open the menu and click the option (the dropdown calls
    // its spec onChange, a synthetic DOM change would not reach it)
    btn.click();
    await new Promise((r) => setTimeout(r, 80));
    const menu = document.getElementById(btn.getAttribute('aria-controls'));
    menu.querySelectorAll('.mm-item')[i].click();
    await new Promise((r) => setTimeout(r, 150));
    const s = getComputedStyle(btn);
    out[mode] = { perm: root.getAttribute('data-perm'), color: s.color, bg: s.backgroundColor };
  }
  out.probes = {
    // owner 2026-12-17 (64c3535): auto-accept wears a light blue, not --ok
    accent: probeColor('var(--accent)'), blue: probeColor('#6CB6FF'), warn: probeColor('var(--warn)'),
    accentSoft: probeBg('var(--accent-soft)'), blueMix: probeBg('color-mix(in srgb, #6CB6FF 12%, transparent)'),
    warnSoft: probeBg('var(--warn-soft)'),
  };
  probe.remove();
  btn.style.transition = btnTransition;
  return out;
})()`).catch((e) => ({ evalError: String(e) }));
check('dropdown: each permission mode wears its own badge colour (ask accent, auto-accept light blue, bypass warn)',
  permBadges.probes &&
    permBadges.ask?.color === permBadges.probes.accent && permBadges.ask?.bg === permBadges.probes.accentSoft &&
    permBadges['auto-accept']?.color === permBadges.probes.blue && permBadges['auto-accept']?.bg === permBadges.probes.blueMix &&
    permBadges.bypass?.color === permBadges.probes.warn && permBadges.bypass?.bg === permBadges.probes.warnSoft &&
    permBadges.ask?.perm === 'ask' && permBadges['auto-accept']?.perm === 'auto-accept' && permBadges.bypass?.perm === 'bypass',
  JSON.stringify(permBadges));

/* ---- 13. cleanup ---- */

await evalJs(`(async () => {
  const api = window.purr;
  const cur = await api.settings.get();
  await api.settings.set({
    ...cur,
    endpoints: cur.endpoints.filter((e) => !e.id.startsWith('manual:dd-scroll-')),
    mcpServers: (cur.mcpServers ?? []).filter((s) => !String(s.id).startsWith('mcp-dd-scroll-')),
  });
  if (document.querySelector('#settingsPop').classList.contains('open')) document.querySelector('#btnSettingsPopClose').click();
  return true;
})()`).catch(() => false);

await cleanup();
console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
console.log('ALL_DROPDOWN_TESTS_PASSED');
process.exit(0);