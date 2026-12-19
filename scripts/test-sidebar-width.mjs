#!/usr/bin/env node
// Interaction + layout tests for package 31 (sidebar-width, README row 31).
//
// Runs the built app (out/) under an ISOLATED HOME and an isolated
// --user-data-dir and drives it over CDP, the same pattern as
// scripts/test-settings-popover.mjs: the test process is named 'electron',
// not 'purr', so nothing of the owner's running app is touched and the real
// ~/.config/purr profile is never read or written (standing rule).
//
// What it proves:
//   - the wider sidebar: --w-left 288px, the drawer aside.left 288px at
//     760x800 (reached with Emulation.setDeviceMetricsOverride, cleared
//     afterwards, never by resizing - the window minWidth is 1100);
//   - the popover fits: every visible descendant of #settingsPop ends inside
//     the popover content box (1px tolerance) at 1280x800 and at 760x800
//     with the drawer open, seeded with an endpoint whose label and URL are
//     both over 60 characters;
//   - the connection card carries the label in its name title (row 49 part
//     5: no URL row on the card); the full URL stays selectable in the Edit
//     wizard's address field (row 49 part 3);
//   - the add-connection wizard (row 49 part 5): '+ Add connection' opens
//     the modal, step 1 the choice tiles, step 2 the address input on its
//     own full-width line;
//   - the add flow still works end to end (invalid address refused with the
//     toast, valid address persisted via 'Save anyway', rendered as a card,
//     removed through the confirmation modal - row 49 parts 2/4);
//   - the center column stays at least 640px at 1280x800 with the right
//     panel open.
//
// Usage: npm run build && node scripts/test-sidebar-width.mjs
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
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

const LONG_LABEL = 'Row 31 verify: an intentionally long label that must not overflow the settings popover';
const UI_LABEL = 'Row31 UI add';
const BAD_URL = 'not-a-url';
// row 34 (D): every port comes from pickFreePort() (scripts/runtime-harness.mjs) -
// no fixed port anywhere in this script, so a parallel npm run test:runtime
// holding its dummies cannot collide with this run. The launched app gets the
// engine probes mapped onto fresh dead ports (never the defaults).
const LONG_PORT = await pickFreePort();
const UI_PORT = await pickFreePort();
const LONG_URL = `http://localhost:${LONG_PORT}/row-31-verify/an/intentionally/long/url/path/that/overflows/the/old/popover`;
const UI_URL = `http://localhost:${UI_PORT}`;
const deadProbePorts = await Promise.all([pickFreePort(), pickFreePort(), pickFreePort()]);
const PROBE_PORTS_ENV = `11434=${deadProbePorts[0]},1234=${deadProbePorts[1]},8080=${deadProbePorts[2]}`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (!existsSync(join(root, 'out/renderer/index.html'))) {
  check('sidebar: the app is built (run npm run build first)', false, join(root, 'out/renderer/index.html'));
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

// raw CDP command (the metrics override of the narrow drawer, row 31)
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

const home = mkdtempSync(join(tmpdir(), 'purr-sidebar-'));
let child = null;

function launchApp(port) {
  // hidden like verify-runtime (row 30): no window painted on the owner's screen
  const env = { ...process.env, HOME: home, DISPLAY: process.env.DISPLAY || ':0', PURR_TEST_HIDDEN: '1', PURR_TEST_PROBE_PORTS: PROBE_PORTS_ENV };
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

/* ---------------- the run ---------------- */

if (!existsSync(ELECTRON_BIN)) {
  check('sidebar: electron binary present (npm install first)', false, ELECTRON_BIN);
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(1);
}

const port = await pickFreePort();
child = launchApp(port);
let wsUrl = await waitForCdp(port);
if (!wsUrl) {
  check('sidebar: app launches with CDP under an isolated HOME', false, `no CDP page on port ${port}; see out/ build`);
  await cleanup();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(1);
}
check('sidebar: app launches with CDP under an isolated HOME', true);
await connectCdp(wsUrl);
check('sidebar: renderer boots with the purr API', await waitBooted());

/* ---- 1. the wider sidebar and the wrapping rules (computed styles) ---- */

const cssRes = await evalJs(`(() => {
  const rootVars = getComputedStyle(document.documentElement).getPropertyValue('--w-left').trim();
  const aside = document.querySelector('#leftPanel').getBoundingClientRect().width;
  // owner 2026-12-17: the Advanced connections list is gone, so no .set-row
  // is rendered until a model editor opens; a probe row reads the same rule
  const setRow = document.createElement('div');
  setRow.className = 'set-row';
  document.querySelector('#settingsPop .set-modal-main').appendChild(setRow);
  const wrap = getComputedStyle(setRow).flexWrap;
  setRow.remove();
  return { rootVars, aside: Math.round(aside), wrap, innerWidth: window.innerWidth };
})()`).catch((e) => ({ evalError: String(e) }));
check('sidebar: --w-left is 288px and the sidebar measures 288px at the default width',
  cssRes.rootVars === '288px' && cssRes.aside === 288 && cssRes.innerWidth >= 1150,
  JSON.stringify(cssRes).slice(0, 200));
check('sidebar: #settingsPop .set-row wraps (flex-wrap: wrap)', cssRes.wrap === 'wrap', JSON.stringify(cssRes).slice(0, 120));

/* ---- 2. seed the long endpoint, open the popover ---- */

const seeded = await evalJs(`(async () => {
  const api = window.purr;
  const cur = await api.settings.get();
  await api.settings.set({
    ...cur,
    endpoints: [...cur.endpoints.filter((e) => e.id !== 'manual:row31-verify'), { id: 'manual:row31-verify', kind: 'openai', baseUrl: ${JSON.stringify(LONG_URL)}, label: ${JSON.stringify(LONG_LABEL)}, detected: 'manual', online: false }],
  });
  document.querySelector('#btnSettings').click();
  const pop = document.querySelector('#settingsPop');
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 100));
    if (pop.textContent.includes(${JSON.stringify(LONG_LABEL)})) break;
  }
  return { open: pop.classList.contains('open'), seeded: (await api.settings.get()).endpoints.some((e) => e.id === 'manual:row31-verify') };
})()`).catch((e) => ({ evalError: String(e) }));
check('sidebar: the long endpoint seeds and the popover renders it', seeded.open === true && seeded.seeded === true, JSON.stringify(seeded).slice(0, 160));

/* ---- 3. the connection card (owner 2026-12-17: the Settings > AI card of
   the connection, no longer the Advanced list): the full label in its name,
   no URL row (the line names host:port only); row 49 part 3 keeps the full
   URL selectable in the Edit page's address field ---- */

const CARD_Q = '#settingsPop [data-conn-card="manual:row31-verify"]';
const titles = await evalJs(`(() => {
  const card = document.querySelector('${CARD_Q}');
  return { name: card?.querySelector('.st-name')?.textContent.trim() ?? null, urlRowGone: !!card && !card.querySelector('[data-role="conn-url"]') && !card.textContent.includes(${JSON.stringify(LONG_URL)}) };
})()`).catch((e) => ({ evalError: String(e) }));
check('sidebar: the card name carries the full label and the URL row is gone',
  titles.name === LONG_LABEL && titles.urlRowGone === true, JSON.stringify(titles).slice(0, 200));

const editWizard = await evalJs(`(async () => {
  document.querySelector('${CARD_Q} [data-act="edit-conn"]')?.click();
  const modal = document.querySelector('#connWizardModal');
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 100));
    if (modal?.classList.contains('open') && document.querySelector('#cwAddress')) break;
  }
  const addr = document.querySelector('#cwAddress');
  const res = { open: modal?.classList.contains('open') === true, title: document.querySelector('#connWizardTitle')?.textContent ?? '', value: addr?.value ?? null };
  document.querySelector('#connWizardFoot [data-role="cw-cancel"]')?.click();
  await new Promise((r) => setTimeout(r, 150));
  return res;
})()`).catch((e) => ({ evalError: String(e) }));
check('sidebar: the Edit wizard opens with the full URL in its address field (selectable)',
  editWizard.open === true && editWizard.title === `Edit ${LONG_LABEL}` && editWizard.value === LONG_URL,
  JSON.stringify(editWizard).slice(0, 240));

/* ---- 4. the long name stays inside its card (owner 2026-12-17: the card
   name wraps; the .ep-row ellipsis belongs to the model rows) ---- */

const ellipsis = await evalJs(`(() => {
  const card = document.querySelector('${CARD_Q}');
  const el = card?.querySelector('.st-name');
  if (!el) return { missing: true };
  const r = el.getBoundingClientRect(), c = card.getBoundingClientRect();
  return { inside: r.left >= c.left - 1 && r.right <= c.right + 1, nameRight: Math.round(r.right), cardRight: Math.round(c.right) };
})()`).catch((e) => ({ evalError: String(e) }));
check('sidebar: the long connection name stays inside its card',
  ellipsis.inside === true, JSON.stringify(ellipsis).slice(0, 160));

/* ---- 5. the add-connection wizard (row 49 part 5): '+ Add connection'
   opens the modal; step 1 shows the choice tiles; the 'Other' tile opens
   step 2 with the address filling its own full-width line ---- */

// owner 2026-12-17: Advanced has no '+ Add connection'; the AI page's
// '+ Add a cloud provider or another server' opens the same page
await evalJs(`document.querySelector('#aiAddProvider').click()`);
const wizardLayout = await evalJs(`(() => {
  const modal = document.querySelector('#connWizardModal');
  // row 83: the Add a provider page - five tiles; Other server opens the
  // kind of server and the address
  const tiles = document.querySelector('[data-role="cw-tiles"]');
  const tileCount = tiles ? tiles.querySelectorAll('[data-tile]').length : 0;
  document.querySelector('[data-tile="server"]')?.click();
  document.querySelector('[data-tile="other"]')?.click();
  const url = document.querySelector('#cwAddress');
  if (!url) return { modalOpen: modal?.classList.contains('open') === true, tileCount, step2: false };
  const urlRow = url.closest('.st-inline');
  const urlRowKids = [...urlRow.children].filter((el) => el.tagName !== '#comment').map((el) => el.id || el.tagName.toLowerCase());
  // 'the address fills its line' is measured against the line's own content
  // box (clientWidth minus padding), as in the row 46 pin
  const cs = getComputedStyle(urlRow);
  const contentWidth = urlRow.clientWidth - (parseFloat(cs.paddingLeft) || 0) - (parseFloat(cs.paddingRight) || 0);
  // owner 2026-12-17: Settings content is zoomed (.88), so the rect is the
  // scaled box while clientWidth is in layout pixels: compare layout pixels
  const urlWidth = url.offsetWidth;
  return {
    modalOpen: modal?.classList.contains('open') === true,
    tileCount,
    step2: true,
    urlRowKids,
    urlFillsRow: urlWidth >= contentWidth - 2,
    contentWidth: Math.round(contentWidth),
    urlWidth: Math.round(urlWidth),
  };
})()`).catch((e) => ({ evalError: String(e) }));
check('sidebar: + Add connection opens the Add a provider page with the five tiles',
  wizardLayout.modalOpen === true && wizardLayout.tileCount === 5, JSON.stringify(wizardLayout).slice(0, 200));
check('sidebar: the Other tile opens step 2 and the address input fills its own full-width line',
  wizardLayout.step2 === true && wizardLayout.urlFillsRow === true
    && Array.isArray(wizardLayout.urlRowKids) && wizardLayout.urlRowKids[wizardLayout.urlRowKids.length - 1] === 'cwAddress',
  JSON.stringify(wizardLayout).slice(0, 240));
// close the wizard again: the fit probe that follows measures the default view
await evalJs(`document.querySelector('#connWizardFoot [data-role="cw-cancel"]')?.click()`);

/* ---- 6. the popover fit: every visible descendant inside the content box ---- */

const fitProbe = `(() => {
  const pop = document.querySelector('#settingsPop');
  const pr = pop.getBoundingClientRect();
  const cs = getComputedStyle(pop);
  const bw = parseFloat(cs.borderLeftWidth) || 0;
  const pl = parseFloat(cs.paddingLeft) || 0;
  const prr = parseFloat(cs.paddingRight) || 0;
  const contentRight = pr.right - bw - prr;
  const offenders = [];
  for (const el of pop.querySelectorAll('*')) {
    const r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) continue;
    const ecs = getComputedStyle(el);
    if (ecs.display === 'none' || ecs.visibility === 'hidden') continue;
    if (r.right > contentRight + 1) {
      offenders.push(el.tagName.toLowerCase() + (typeof el.className === 'string' && el.className ? '.' + el.className.split(' ')[0] : '') + '@' + Math.round(r.right));
    }
  }
  return { offenders, innerWidth: window.innerWidth, popWidth: Math.round(pr.width), popOpen: pop.classList.contains('open') };
})()`;

const fitWide = await evalJs(fitProbe).catch((e) => ({ evalError: String(e) }));
check('sidebar: at 1280x800 every visible #settingsPop descendant stays inside the popover content box (1px)',
  fitWide.innerWidth >= 1150 && fitWide.popOpen === true && fitWide.popWidth > 0
    && Array.isArray(fitWide.offenders) && fitWide.offenders.length === 0,
  JSON.stringify(fitWide).slice(0, 240));

// the narrow drawer: Emulation.setDeviceMetricsOverride (cleared afterwards),
// never a resize - the window minWidth is 1100
await sendCdp('Emulation.setDeviceMetricsOverride', { width: 760, height: 800, deviceScaleFactor: 1, mobile: false });
await sleep(400);
const drawer = await evalJs(`(async () => {
  // the toggle click lands outside #settingsPop, whose document-level
  // handler closes it: reopen and wait for the render before measuring
  document.querySelector('#btnLeftToggle').click();
  const panel = document.querySelector('#leftPanel');
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 50));
    if (panel.classList.contains('open')) break;
  }
  const pop = document.querySelector('#settingsPop');
  if (!pop.classList.contains('open')) document.querySelector('#btnSettings').click();
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 100));
    if (pop.classList.contains('open') && pop.textContent.includes(${JSON.stringify(LONG_LABEL)})) break;
  }
  return { open: panel.classList.contains('open'), popOpen: pop.classList.contains('open'), innerWidth: window.innerWidth, width: Math.round(panel.getBoundingClientRect().width) };
})()`).catch((e) => ({ evalError: String(e) }));
check('sidebar: at 760x800 the drawer opens through the sidebar toggle and is 288px wide',
  drawer.open === true && drawer.width === 288, JSON.stringify(drawer).slice(0, 160));
const fitNarrow = await evalJs(fitProbe).catch((e) => ({ evalError: String(e) }));
check('sidebar: at 760x800 with the drawer open every visible #settingsPop descendant stays inside the popover content box (1px)',
  fitNarrow.innerWidth === 760 && fitNarrow.popOpen === true && fitNarrow.popWidth > 0
    && Array.isArray(fitNarrow.offenders) && fitNarrow.offenders.length === 0,
  JSON.stringify(fitNarrow).slice(0, 240));
await sendCdp('Emulation.clearDeviceMetricsOverride');
await sleep(300);

/* ---- 7. the center column keeps at least 640px with the right panel open ---- */

// owner 2026-12-19: a folder-less chat starts with the right panel off (the
// panel button opens the canvas there), so the probe opens it, measures
// after the grid's .2s transition and puts it back
const center = await evalJs(`(async () => {
  const app = document.querySelector('#app');
  const opened = app.classList.contains('right-off');
  if (opened) document.querySelector('#btnRightToggle').click();
  await new Promise((r) => setTimeout(r, 450));
  const out = {
    rightOff: app.classList.contains('right-off'),
    width: Math.round(document.querySelector('main').getBoundingClientRect().width),
  };
  if (opened) document.querySelector('#btnRightToggle').click();
  await new Promise((r) => setTimeout(r, 300));
  return out;
})()`).catch((e) => ({ evalError: String(e) }));
check('sidebar: the center column is at least 640px at 1280x800 with the right panel open',
  center.rightOff === false && center.width >= 640, JSON.stringify(center).slice(0, 160));

/* ---- 8. the add flow still works (row 49 parts 2/4/5): invalid address
   refused with the toast, valid address persisted via 'Save anyway' and
   rendered as a card (owner 2026-12-17: its Settings > AI card), removed
   through Remove connection on its Edit page with the inline confirm ---- */

const invalidAdd = await evalJs(`(async () => {
  const api = window.purr;
  const before = (await api.settings.get()).endpoints.length;
  document.querySelector('#aiAddProvider').click();
  document.querySelector('[data-tile="server"]')?.click();
  document.querySelector('[data-tile="ollama"]')?.click();
  document.querySelector('#cwAddress').value = ${JSON.stringify(BAD_URL)};
  document.querySelector('#cwTest').click();
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 100));
    if (/must start with http/.test(document.querySelector('#toasts')?.textContent ?? '')) break;
  }
  const res = {
    toast: [...document.querySelectorAll('.toast')].map((t) => t.textContent).join(' | '),
    after: (await api.settings.get()).endpoints.length,
    before,
  };
  document.querySelector('#connWizardFoot [data-role="cw-cancel"]')?.click();
  await new Promise((r) => setTimeout(r, 150));
  return res;
})()`).catch((e) => ({ evalError: String(e) }));
check('sidebar: an invalid address is refused with the toast and nothing is added',
  /must start with http/.test(invalidAdd.toast ?? '') && invalidAdd.after === invalidAdd.before,
  JSON.stringify(invalidAdd).slice(0, 200));

const validAdd = await evalJs(`(async () => {
  const api = window.purr;
  document.querySelector('#aiAddProvider').click();
  document.querySelector('[data-tile="server"]')?.click();
  document.querySelector('[data-tile="ollama"]')?.click();
  document.querySelector('#cwAddress').value = ${JSON.stringify(UI_URL)};
  document.querySelector('#cwName').value = ${JSON.stringify(UI_LABEL)};
  // row 58 part 4: the one Save tests first (nothing answers here), then
  // the same button reads 'Save anyway' and a second click saves
  document.querySelector('#cwSave').click();
  for (let i = 0; i < 80; i++) {
    await new Promise((r) => setTimeout(r, 100));
    if (document.querySelector('#cwSave')?.textContent === 'Save anyway') break;
  }
  document.querySelector('#cwSave').click();
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 100));
    const st = await api.settings.get();
    if (st.endpoints.some((e) => e.label === ${JSON.stringify(UI_LABEL)})) break;
  }
  const st = await api.settings.get();
  const ep = st.endpoints.find((e) => e.label === ${JSON.stringify(UI_LABEL)});
  await new Promise((r) => setTimeout(r, 300));
  const cardNames = [...document.querySelectorAll('#settingsPop [data-conn-card] .st-name')].map((r) => r.textContent.trim());
  return { ep: ep ? { kind: ep.kind, baseUrl: ep.baseUrl, label: ep.label } : null, cardNames };
})()`).catch((e) => ({ evalError: String(e) }));
check('sidebar: the wizard persists the new connection (Save anyway) and renders its card',
  validAdd.ep?.kind === 'ollama' && validAdd.ep?.baseUrl === UI_URL && validAdd.ep?.label === UI_LABEL
    && Array.isArray(validAdd.cardNames) && validAdd.cardNames.includes(UI_LABEL),
  JSON.stringify(validAdd).slice(0, 220));

const removed = await evalJs(`(async () => {
  const api = window.purr;
  const name = [...document.querySelectorAll('#settingsPop [data-conn-card] .st-name')].find((r) => r.textContent.trim() === ${JSON.stringify(UI_LABEL)});
  const card = name?.closest('[data-conn-card]');
  if (!card) return { missing: true };
  card.querySelector('[data-act="edit-conn"]').click();
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 100));
    if (document.querySelector('#connWizardModal [data-role="cw-remove"]')) break;
  }
  document.querySelector('#connWizardModal [data-role="cw-remove"]')?.click();
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 100));
    if (document.querySelector('#connWizardModal [data-role="cw-remove-yes"]')) break;
  }
  const confirmText = document.querySelector('#connWizardModal .st-confirm-text')?.textContent ?? '';
  const stillBeforeOk = (await api.settings.get()).endpoints.some((e) => e.label === ${JSON.stringify(UI_LABEL)});
  document.querySelector('#connWizardModal [data-role="cw-remove-yes"]')?.click();
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 100));
    const st = await api.settings.get();
    if (!st.endpoints.some((e) => e.label === ${JSON.stringify(UI_LABEL)})) break;
  }
  const st = await api.settings.get();
  return {
    confirmText,
    stillBeforeOk,
    still: st.endpoints.some((e) => e.label === ${JSON.stringify(UI_LABEL)}),
    toast: [...document.querySelectorAll('.toast')].map((t) => t.textContent).join(' | '),
  };
})()`).catch((e) => ({ evalError: String(e) }));
check('sidebar: Remove connection on the Edit page asks inline, Delete removes the connection and toasts',
  removed.stillBeforeOk === true && /Delete connection/.test(removed.confirmText ?? '')
    && removed.still === false && /Connection deleted/.test(removed.toast ?? ''),
  JSON.stringify(removed).slice(0, 260));

/* ---- 9. owner 2026-12-17: the 'Chat' section title above the General group ---- */

const chatTitle = await evalJs(`(() => {
  const list = document.querySelector('#sessionList');
  const title = list.querySelector('.s-section-title');
  const heads = [...list.querySelectorAll('.s-group-head')];
  const general = heads.find((h) => h.querySelector('.s-group-name')?.textContent.trim() === 'General');
  return {
    text: title?.textContent ?? null,
    // the title must sit BEFORE the General header in document order
    beforeGeneral: !!title && !!general && (title.compareDocumentPosition(general) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
    uppercased: title ? getComputedStyle(title).textTransform : null,
  };
})()`).catch((e) => ({ evalError: String(e) }));
check('sidebar: the Chat section title renders above the General group, uppercase like Projects',
  chatTitle.text === 'Chat' && chatTitle.beforeGeneral === true && chatTitle.uppercased === 'uppercase',
  JSON.stringify(chatTitle).slice(0, 160));

// the same at phone width: the drawer shows the title too
await sendCdp('Emulation.setDeviceMetricsOverride', { width: 375, height: 812, deviceScaleFactor: 1, mobile: false });
await sleep(400);
const chatNarrow = await evalJs(`(async () => {
  const panel = document.querySelector('#leftPanel');
  if (!panel.classList.contains('open')) document.querySelector('#btnLeftToggle').click();
  for (let i = 0; i < 20; i++) { await new Promise((r) => setTimeout(r, 50)); if (panel.classList.contains('open')) break; }
  const t = document.querySelector('#sessionList .s-section-title');
  const r = t?.getBoundingClientRect();
  return { open: panel.classList.contains('open'), visible: !!t && r.width > 0 && r.height > 0, text: t?.textContent ?? null };
})()`).catch((e) => ({ evalError: String(e) }));
check('sidebar: at 375x812 the open drawer shows the Chat title',
  chatNarrow.open === true && chatNarrow.visible === true && chatNarrow.text === 'Chat',
  JSON.stringify(chatNarrow).slice(0, 160));
await sendCdp('Emulation.clearDeviceMetricsOverride');
await sleep(300);

/* ---- 10. cleanup: the seeded long endpoint goes away, popover closes ---- */

const cleaned = await evalJs(`(async () => {
  const api = window.purr;
  const cur = await api.settings.get();
  await api.settings.set({ ...cur, endpoints: cur.endpoints.filter((e) => e.id !== 'manual:row31-verify') });
  document.querySelector('#btnSettingsPopClose').click();
  const after = await api.settings.get();
  return { ids: after.endpoints.map((e) => e.id), open: document.querySelector('#settingsPop').classList.contains('open') };
})()`).catch((e) => ({ evalError: String(e) }));
check('sidebar: the seeded endpoint is removed and the popover closed',
  Array.isArray(cleaned.ids) && !cleaned.ids.includes('manual:row31-verify') && cleaned.open === false,
  JSON.stringify(cleaned).slice(0, 160));

await cleanup();
console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
console.log('ALL_SIDEBAR_TESTS_PASSED');
process.exit(0);