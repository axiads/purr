#!/usr/bin/env node
// Row 75 runtime check: a fake OpenAI-compatible server listing 20 models
// shows the recommended pick cards first.
//
// Hidden mode only (the row 30 rules): one app instance with
// PURR_TEST_HIDDEN=1, a private HOME and user-data dir created under the OS
// temp dir and removed at the end, a CDP port picked free; it stops only the
// processes it spawned. The fake is scripts/fake-cloud.mjs in its 'openai
// many' mode on an ephemeral loopback port; PURR_TEST_PRESET_URLS (honoured
// only with PURR_TEST_HIDDEN=1) moves the OpenAI root onto it, so no request
// leaves the machine and the key is a made-up string. Needs the build in
// release/linux-unpacked (npm run test:runtime makes it; verify-runtime.mjs
// runs this script too).
//
// The flow: Add connection > OpenAI > key > Save: the wizard shows the model
// choice (cards first, the Recommended one selected, then 'All models' with
// a search box over the 20 entries); Save again: the new connection selects
// gpt-6.2-sol by itself. Owner 2026-12-17: the footer picker is a plain model
// list (no cards): the Cloud group, the search box over the 20 entries, the
// selected model marked; the search filters, a row click selects that model.
//
// Usage: node scripts/verify-cloud-picks.mjs   (exit 1 on any failed check)
import { mkdirSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { appEnv, createPrivateHome, createProcessTracker, pickFreePort, removePrivateHome, spawnFakeServer } from './runtime-harness.mjs';

const scriptDir = fileURLToPath(new URL('.', import.meta.url));
const APP_BIN = `${scriptDir}../release/linux-unpacked/purr`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const privateHome = createPrivateHome('purr-verify-r75-');
const tracker = createProcessTracker();
process.on('exit', () => {
  tracker.stopAllSync();
  removePrivateHome(privateHome);
});

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` :: ${detail}` : ''}`);
  if (!ok) failures++;
};

async function finish() {
  await tracker.stopTracked();
  await sleep(300);
  removePrivateHome(privateHome);
  console.log(failures === 0 ? 'R75_RUNTIME_PASSED' : `${failures} R75 CHECK(S) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

if (!existsSync(APP_BIN)) {
  check('the built app exists (run npm run test:runtime or electron-builder --linux dir first)', false, APP_BIN);
  await finish();
}

const fake = await spawnFakeServer(tracker, process.execPath, [`${scriptDir}fake-cloud.mjs`, 'openai', 'many'], {
  tag: 'fake-cloud-openai-many',
  env: { ...process.env },
});
const userDataDir = `${privateHome}/purr-r75-user-data`;
mkdirSync(userDataDir, { recursive: true });
const cdpPort = await pickFreePort();
const env = appEnv(privateHome);
env.PURR_TEST_PRESET_URLS = `openai=http://127.0.0.1:${fake.port}`;
env.PURR_TEST_NO_AUTO_PROBE = '1'; // no default-port probing (11434/1234/8080 untouched)
// row 83: Settings > AI reads the engines (setup:probe) on every open; their
// default ports are mapped onto a closed port too, so 11434/1234/8080 stay untouched
const closedR75 = await pickFreePort();
env.PURR_TEST_PROBE_PORTS = `11434=${closedR75},1234=${closedR75},8080=${closedR75}`;
if (!env.DISPLAY && !env.WAYLAND_DISPLAY) env.DISPLAY = ':0';
tracker.spawnTracked(APP_BIN, [`--remote-debugging-port=${cdpPort}`, `--user-data-dir=${userDataDir}`], { tag: 'app-r75', env });

let page = null;
for (let i = 0; i < 60 && !page; i++) {
  await sleep(500);
  try {
    const l = await fetch(`http://127.0.0.1:${cdpPort}/json`, { signal: AbortSignal.timeout(400) }).then((r) => r.json());
    page = l.find((t) => t.type === 'page') ?? null;
  } catch { /* still starting */ }
}
check('the hidden app instance started', !!page);
if (!page) await finish();

const sock = new WebSocket(page.webSocketDebuggerUrl);
let sid = 0;
const pend = new Map();
sock.onmessage = (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.id && pend.has(msg.id)) {
    const { resolve, reject } = pend.get(msg.id);
    pend.delete(msg.id);
    msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result);
  }
};
await new Promise((res, rej) => { sock.onopen = res; sock.onerror = () => rej(new Error('ws connect failed')); });
const send = (method, params = {}) => new Promise((resolve, reject) => {
  const id = ++sid;
  pend.set(id, { resolve, reject });
  setTimeout(() => { if (pend.has(id)) { pend.delete(id); reject(new Error(`CDP timeout: ${method}`)); } }, 30000);
  sock.send(JSON.stringify({ id, method, params }));
});
await send('Runtime.enable');
const evalJs = async (expression) => {
  const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? 'page exception');
  return r.result?.value;
};
const waitFor = async (expr, tries = 40, gap = 250) => {
  let v;
  for (let i = 0; i < tries; i++) {
    v = await evalJs(expr);
    if (v) return v;
    await sleep(gap);
  }
  return v;
};

try {
  await sleep(3000);
  await evalJs(`document.querySelector('#setupSkip')?.click()`);
  await sleep(400);
  // row 83: Settings > AI > + Add a cloud provider > OpenAI > key: the key is
  // checked at once ('Key works · N models · recommended: X'), the button
  // reads 'Save and use X' and 'Choose another model' holds the picks
  await evalJs(`document.querySelector('#btnSettings').click()`);
  await sleep(250);
  // owner 2026-12-17: Add a provider is the AI page's button
  await evalJs(`(async () => {
    document.querySelector('#settingsPop .set-nav-item[data-section="ai"]')?.click();
    for (let i = 0; i < 60 && !document.querySelector('#aiAddProvider'); i++) await new Promise((r) => setTimeout(r, 100));
    document.querySelector('#aiAddProvider').click();
    return true;
  })()`);
  await sleep(300);
  await evalJs(`document.querySelector('[data-tile="cloud-openai"]').click()`);
  await sleep(250);
  await evalJs(`(() => {
    const k = document.querySelector('#cwKey');
    k.value = 'purr-test-good-key';
    k.dispatchEvent(new Event('input', { bubbles: true }));
    k.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  const shown = await waitFor(`!!document.querySelector('[data-role="cw-models"] [data-role="pick-card"]')`);
  const works = await evalJs(`({ line: document.querySelector('#cwTestLine')?.textContent ?? '', save: document.querySelector('#cwSave')?.textContent ?? '' })`);
  check('wizard: the pasted key is checked at once and the picks are ready (the page stays open)', !!shown);
  check('wizard (row 83): Key works · N models · recommended, and Save and use <the recommended pick>',
    /^Key works · \d+ models available · recommended: gpt-6\.2-sol$/.test(works.line) && works.save === 'Save and use gpt-6.2-sol', JSON.stringify(works));
  await evalJs(`(() => { const d = document.querySelector('[data-role="cw-models-more"]'); if (d) d.open = true; return true; })()`);
  const wiz = await evalJs(`(() => {
    const box = document.querySelector('[data-role="cw-models"]');
    const kids = [...box.children];
    const roles = kids.map((el) => el.getAttribute('data-role'));
    const cards = kids.filter((el) => el.getAttribute('data-role') === 'pick-card');
    return {
      open: document.querySelector('#connWizardModal').classList.contains('open'),
      roles: roles.slice(0, 6),
      cards: cards.map((c) => c.dataset.model + '|' + c.dataset.badge),
      activeCard: cards.find((c) => c.classList.contains('active'))?.dataset.model ?? null,
      detail: cards[0]?.querySelector('[data-role="pick-detail"]')?.textContent ?? '',
      line: cards[0]?.querySelector('[data-role="pick-line"]')?.textContent ?? '',
      rows: box.querySelectorAll('[data-role="cw-model-row"]').length,
      search: !!box.querySelector('[data-role="model-search"]'),
    };
  })()`);
  check('wizard: the three picks come first as cards, then All models, then the search box',
    wiz.open && wiz.roles[0] === 'pick-card' && wiz.roles[1] === 'pick-card' && wiz.roles[2] === 'pick-card'
      && wiz.roles[3] === 'all-models-head' && wiz.roles[4] === 'model-search',
    JSON.stringify(wiz));
  check('wizard: the cards are the documented picks with their badges, the Recommended one selected',
    wiz.cards.join(',') === 'gpt-6.2-sol|Recommended,gpt-6.2-astra|Reasoning,gpt-6-luna|Fast & cheap' && wiz.activeCard === 'gpt-6.2-sol',
    JSON.stringify(wiz.cards));
  check('wizard: a card shows the one line, the context window and the price',
    /everyday work/.test(wiz.line) && /1\.05M context/.test(wiz.detail) && /\$2 \/ \$10 per 1M tokens/.test(wiz.detail),
    `${wiz.line} | ${wiz.detail}`);
  check('wizard: All models lists the live list (20) plus the pre-listed extras', wiz.rows >= 20, String(wiz.rows));
  // the search filters the list
  await evalJs(`(() => {
    const s = document.querySelector('[data-role="cw-models"] [data-role="model-search"]');
    s.focus();
    s.value = 'fake-chat-b';
    s.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await sleep(200);
  const filtered = await evalJs(`[...document.querySelectorAll('[data-role="cw-model-row"]')].map((r) => r.dataset.model)`);
  check('wizard: the search filters All models', filtered.length === 4 && filtered.every((m) => m.startsWith('fake-chat-b')), JSON.stringify(filtered));
  // Save and use: the connection is saved and selects the Recommended pick
  await evalJs(`document.querySelector('#cwSave').click()`);
  const closed = await waitFor(`!document.querySelector('#connWizardModal').classList.contains('open')`, 40);
  check('wizard: Save and use saves and closes the page', !!closed);
  const pill = await waitFor(`(() => { const t = (document.querySelector('#modelPillText')?.textContent ?? '') + ' ' + (document.querySelector('#modelPill')?.title ?? ''); return t.includes('gpt-6.2-sol') ? t : ''; })()`, 40, 300);
  check('auto-select: the new connection selected the Recommended pick (gpt-6.2-sol)', /gpt-6\.2-sol/.test(pill ?? ''), String(pill));
  // the footer picker (owner 2026-12-17): the Cloud group, the search box,
  // the model rows; the selected one is marked
  if (await evalJs(`document.querySelector('#settingsPop')?.classList.contains('open') ?? false`)) {
    await evalJs(`document.querySelector('#btnSettings').click()`);
    await sleep(250);
  }
  await evalJs(`document.querySelector('#modelPill').click()`);
  await sleep(300);
  const picker = await waitFor(`(() => {
    const kids = [...document.querySelectorAll('#modelList > *')];
    if (!kids.some((k) => k.getAttribute('data-role') === 'picker-model')) return null;
    const rows = kids.filter((k) => k.getAttribute('data-role') === 'picker-model');
    return {
      roles: kids.slice(0, 3).map((k) => k.getAttribute('data-role') ?? k.className),
      group: kids[0]?.textContent.trim() ?? '',
      cards: kids.filter((k) => k.getAttribute('data-role') === 'pick-card').length,
      active: (rows.find((k) => k.classList.contains('active'))?.title ?? '').split(' on ')[0] || null,
      items: rows.length,
    };
  })()`, 30, 300);
  check('picker: the Cloud group, then the search box and the model rows (20+ models), no pick cards',
    !!picker && picker.roles[0] === 'picker-group' && picker.group === 'Cloud' && picker.roles[1] === 'model-search' && picker.roles[2] === 'picker-model' && picker.items >= 20 && picker.cards === 0,
    JSON.stringify(picker));
  check('picker: the selected Recommended model is marked active', picker?.active === 'gpt-6.2-sol', JSON.stringify(picker?.active));
  await evalJs(`(() => {
    const s = document.querySelector('#modelList [data-role="model-search"]');
    s.focus();
    s.value = 'astra';
    s.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await sleep(200);
  const pSearch = await evalJs(`(() => ({
    rows: [...document.querySelectorAll('#modelList [data-role="picker-model"]')].map((r) => (r.title ?? '').split(' on ')[0]),
    focused: document.activeElement?.getAttribute('data-role') ?? '',
  }))()`);
  check('picker: the search filters All models and keeps the focus',
    pSearch.rows.length >= 1 && pSearch.rows.every((n) => /astra/.test(n)) && pSearch.focused === 'model-search',
    JSON.stringify(pSearch));
  // picking a row selects that model (the search is cleared first)
  await evalJs(`(() => {
    const s = document.querySelector('#modelList [data-role="model-search"]');
    s.value = '';
    s.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`);
  await sleep(200);
  await evalJs(`[...document.querySelectorAll('#modelList [data-role="picker-model"]')].find((r) => (r.title ?? '').startsWith('gpt-6-luna on ')).click()`);
  const pill2 = await waitFor(`(() => { const t = (document.querySelector('#modelPillText')?.textContent ?? '') + ' ' + (document.querySelector('#modelPill')?.title ?? ''); return t.includes('gpt-6-luna') ? t : ''; })()`, 20);
  check('picker: a row click selects that model', /gpt-6-luna/.test(pill2 ?? ''), String(pill2));
  // the key never shows in the page
  const leak = await evalJs(`document.body.innerHTML.includes('purr-test-good-key')`);
  check('the key is not in the page', leak === false);
} catch (e) {
  check('the row 75 runtime check errored', false, String(e).slice(0, 300));
}
try { sock.close(); } catch { /* closed */ }
await finish();
