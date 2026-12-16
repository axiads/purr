#!/usr/bin/env node
// Interaction tests for the M5A package 01 settings popover (the system prompt UI).
//
// Runs the built app (out/) under an ISOLATED HOME and an isolated --user-data-dir
// and drives it over CDP: the test process is named 'electron', not 'purr', so
// scripts/verify-runtime.mjs and the owner's running app are never touched, and
// nothing outside the temp home is read or written (standing rule: the owner's
// real ~/.config/purr profile is never touched). This is the interaction half of
// the row's V8 spec (pick Concise, restart, systemPrompt persisted) plus the
// typed-edit, blur, all-three-chips and restore-defaults paths, and it can run
// while the owner's app is up, which verify-runtime.mjs cannot (it stops every
// purr process).
//
// Usage: npm run build && node scripts/test-settings-popover.mjs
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

const DEFAULT_PROMPT = "Reply in the same language as the user's message.";
const CHIPS = [
  ['presetDefault', 'Default', DEFAULT_PROMPT],
  ['presetConcise', 'Concise', "Reply in the same language as the user's message. Be concise: short answers, no filler, at most a few sentences unless asked for more."],
  ['presetAnalyst', 'Strict Analyst', "Reply in the same language as the user's message. Act as a strict analyst: cite the evidence you used, distinguish facts from assumptions, flag uncertainty explicitly."],
];
const CUSTOM_PROMPT = 'Type answers like a weather report. Cheerful.';
const BLUR_PROMPT = 'Answer with one sentence, then stop.';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (!existsSync(join(root, 'out/renderer/index.html'))) {
  check('popover: the app is built (run npm run build first)', false, join(root, 'out/renderer/index.html'));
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

const home = mkdtempSync(join(tmpdir(), 'purr-popover-'));
let child = null;

function launchApp(port, extraEnv = {}) {
  const env = { ...process.env, HOME: home, DISPLAY: process.env.DISPLAY || ':0', ...extraEnv };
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
    try { rmSync(home, { recursive: true, force: true }); return; } catch { await sleep(500); }
  }
  console.log(`WARN could not remove the temp home: ${home}`);
}

process.on('exit', () => {
  // fallback best-effort pentru cai de eroare: drumul normal curata in cleanup()
  stopApp();
  try { rmSync(home, { recursive: true, force: true }); } catch { /* cleanup() reia */ }
});

/* ---------------- the run ---------------- */

if (!existsSync(ELECTRON_BIN)) {
  check('popover: electron binary present (npm install first)', false, ELECTRON_BIN);
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(1);
}

let port = await freePort(9333);
child = launchApp(port);
let wsUrl = await waitForCdp(port);
if (!wsUrl) {
  check('popover: app launches with CDP under an isolated HOME', false, `no CDP page on port ${port}; see out/ build`);
  await cleanup();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(1);
}
check('popover: app launches with CDP under an isolated HOME', true);
await connectCdp(wsUrl);
check('popover: renderer boots with the purr API', await waitBooted());

// 1. opening the popover fills the textarea with the default prompt
const initial = await evalJs(`(async () => {
  document.querySelector('#btnSettings').click();
  const ta = document.querySelector('#setSystemPrompt');
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 100));
    if (ta && ta.value) break;
  }
  return ta ? ta.value : null;
})()`).catch((e) => String(e));
check('popover: opening it shows the default system prompt in the textarea', initial === DEFAULT_PROMPT, JSON.stringify(initial).slice(0, 160));

// 2. a typed prompt commits on change through the existing persist (settings:set)
const typed = await evalJs(`(async () => {
  const ta = document.querySelector('#setSystemPrompt');
  ta.value = ${JSON.stringify(CUSTOM_PROMPT)};
  ta.dispatchEvent(new Event('change', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 400));
  return (await window.purr.settings.get()).systemPrompt;
})()`).catch((e) => String(e));
check('popover: a typed prompt commits on change through settings:set', typed === CUSTOM_PROMPT, JSON.stringify(typed).slice(0, 160));

// the real persisted body: the store file main wrote under the isolated home
let disk = null;
try { disk = JSON.parse(readFileSync(join(home, '.config/purr/purr-data.json'), 'utf8')); } catch { /* verificarea de mai sus il prinde */ }
check('popover: the committed prompt is written to purr-data.json, other settings untouched',
  disk?.settings?.systemPrompt === CUSTOM_PROMPT && disk?.settings?.speedDivisor === 4 && disk?.settings?.confirmDestructive === true,
  JSON.stringify({ systemPrompt: disk?.settings?.systemPrompt, speedDivisor: disk?.settings?.speedDivisor }).slice(0, 200));

// 3. each preset chip fills the textarea and persists at once (all three entry paths)
const CHIP_CHECKS = [
  ['presetDefault', 'Default', DEFAULT_PROMPT, 'popover: the Default chip fills the textarea and persists at once'],
  ['presetConcise', 'Concise', CHIPS[1][2], 'popover: the Concise chip fills the textarea and persists at once'],
  ['presetAnalyst', 'Strict Analyst', CHIPS[2][2], 'popover: the Strict Analyst chip fills the textarea and persists at once'],
];
for (const [id, label, prompt, name] of CHIP_CHECKS) {
  const r = await evalJs(`(async () => {
    const chip = document.querySelector('#${id}');
    if (!chip) return { error: 'chip missing' };
    chip.click();
    await new Promise((r) => setTimeout(r, 400));
    return { ta: document.querySelector('#setSystemPrompt').value, persisted: (await window.purr.settings.get()).systemPrompt };
  })()`).catch((e) => ({ error: String(e) }));
  check(name, r.ta === prompt && r.persisted === prompt, JSON.stringify(r).slice(0, 200));
}

// 4. blur alone commits too (the row: persist on change/blur)
const blurred = await evalJs(`(async () => {
  const ta = document.querySelector('#setSystemPrompt');
  ta.value = ${JSON.stringify(BLUR_PROMPT)};
  ta.dispatchEvent(new Event('blur'));
  await new Promise((r) => setTimeout(r, 400));
  return (await window.purr.settings.get()).systemPrompt;
})()`).catch((e) => String(e));
check('popover: the textarea also commits on blur', blurred === BLUR_PROMPT, JSON.stringify(blurred).slice(0, 160));

// 4b. the real order when a user edits the textarea and then clicks a chip:
// the textarea fires change and blur (it loses focus) before the chip's click.
// The textarea must end up showing what was persisted (the chip's prompt), not
// the typed text a late commit callback wrote back over it, and the two saves
// in flight at once must not fail each other (review-1 F1, F2).
const editThenChip = await evalJs(`(async () => {
  const ta = document.querySelector('#setSystemPrompt');
  const seen = [];
  const mo = new MutationObserver((recs) => { for (const r of recs) for (const n of r.addedNodes) seen.push(n.textContent || ''); });
  mo.observe(document.querySelector('#toasts'), { childList: true });
  ta.focus();
  ta.value = ${JSON.stringify(CUSTOM_PROMPT)};
  ta.dispatchEvent(new Event('change', { bubbles: true }));
  ta.blur();
  document.querySelector('#presetAnalyst').click();
  await new Promise((r) => setTimeout(r, 600));
  mo.disconnect();
  return { ta: ta.value, errors: seen.filter((t) => t.includes('Could not save')), persisted: (await window.purr.settings.get()).systemPrompt };
})()`).catch((e) => ({ error: String(e) }));
check('popover: edit then chip click - the textarea shows the persisted chip prompt',
  editThenChip.ta === CHIPS[2][2] && editThenChip.persisted === CHIPS[2][2] && editThenChip.errors?.length === 0, JSON.stringify(editThenChip).slice(0, 400));

// 4c. leaving the textarea fires change and blur: one edit is one save (one
// toast), and leaving it without an edit saves nothing (review-1 F1)
const oneSave = await evalJs(`(async () => {
  const ta = document.querySelector('#setSystemPrompt');
  const seen = [];
  const mo = new MutationObserver((recs) => { for (const r of recs) for (const n of r.addedNodes) seen.push(n.textContent || ''); });
  mo.observe(document.querySelector('#toasts'), { childList: true });
  ta.focus();
  ta.value = ${JSON.stringify(CUSTOM_PROMPT)};
  ta.dispatchEvent(new Event('change', { bubbles: true }));
  ta.blur();
  await new Promise((r) => setTimeout(r, 500));
  const afterEdit = seen.filter((t) => t.includes('System prompt saved')).length;
  ta.focus();
  ta.blur();
  await new Promise((r) => setTimeout(r, 500));
  const afterIdle = seen.filter((t) => t.includes('System prompt saved')).length;
  mo.disconnect();
  return { afterEdit, afterIdle, errors: seen.filter((t) => t.includes('Could not save')).length, persisted: (await window.purr.settings.get()).systemPrompt };
})()`).catch((e) => ({ error: String(e) }));
check('popover: one edit saves once; leaving the textarea unedited saves nothing',
  oneSave.afterEdit === 1 && oneSave.afterIdle === 1 && oneSave.errors === 0 && oneSave.persisted === CUSTOM_PROMPT, JSON.stringify(oneSave).slice(0, 400));

// 5. "Restore defaults" brings setting and textarea back to the default prompt
const restored = await evalJs(`(async () => {
  document.querySelector('#btnSettingsDefaults').click();
  await new Promise((r) => setTimeout(r, 400));
  return { persisted: (await window.purr.settings.get()).systemPrompt, ta: document.querySelector('#setSystemPrompt').value };
})()`).catch((e) => ({ error: String(e) }));
check('popover: Restore defaults resets the setting and the textarea', restored.persisted === DEFAULT_PROMPT && restored.ta === DEFAULT_PROMPT, JSON.stringify(restored).slice(0, 200));

// 5b. row 06 + row 11 (§5.3.4): the "Allow web access (fetch_url, web_search)"
// checkbox - the user's main action on the control: unchecking persists
// fetchUrls false through the existing settings:set IPC (and to
// purr-data.json), rechecking restores true; the label (visible text AND
// aria-label) names both tools the toggle covers
const fetchOff = await evalJs(`(async () => {
  const cb = document.querySelector('#setFetchUrls');
  if (!cb) return { error: 'checkbox missing' };
  const label = cb.parentElement?.textContent?.trim() ?? '';
  const ariaLabel = cb.getAttribute('aria-label') ?? '';
  const initial = cb.checked;
  cb.checked = false;
  cb.dispatchEvent(new Event('change', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 400));
  return { label, ariaLabel, initial, persisted: (await window.purr.settings.get()).fetchUrls };
})()`).catch((e) => ({ error: String(e) }));
let fetchDisk = null;
try { fetchDisk = JSON.parse(readFileSync(join(home, '.config/purr/purr-data.json'), 'utf8')); } catch { /* verificarea de mai sus il prinde */ }
check('popover: unchecking Allow web access persists fetchUrls false (row 06; label names web_search too, row 11)',
  // row 49 part 6 puts the help text under the label, so the visible text is
  // the pinned label plus the help line; the aria-label stays the exact pin
  fetchOff.initial === true && fetchOff.label.startsWith('Allow web access (fetch_url, web_search)') && fetchOff.ariaLabel === 'Allow web access (fetch_url, web_search)' && fetchOff.persisted === false && fetchDisk?.settings?.fetchUrls === false,
  JSON.stringify({ ...fetchOff, disk: fetchDisk?.settings?.fetchUrls }).slice(0, 240));
const fetchOn = await evalJs(`(async () => {
  const cb = document.querySelector('#setFetchUrls');
  cb.checked = true;
  cb.dispatchEvent(new Event('change', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 400));
  return (await window.purr.settings.get()).fetchUrls;
})()`).catch((e) => String(e));
check('popover: rechecking Allow web access restores fetchUrls true (row 06)', fetchOn === true, JSON.stringify(fetchOn).slice(0, 120));

// 5c. row 11 (plan §5.2): the search endpoint input - the user's main action
// on it: typing a URL and leaving the field persists searchEndpoint through
// the existing settings:set IPC (and to purr-data.json); an invalid value is
// normalized by main to '' (the DuckDuckGo default) and the input shows the
// stored value; a valid URL typed again persists, and clearing it persists ''
const searchSave = await evalJs(`(async () => {
  const input = document.querySelector('#setSearchEndpoint');
  if (!input) return { error: 'input missing' };
  const placeholder = input.getAttribute('placeholder') ?? '';
  input.value = 'http://127.0.0.1:9/search';
  input.dispatchEvent(new Event('change', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 400));
  const persisted = (await window.purr.settings.get()).searchEndpoint;
  const shown = input.value;
  input.value = 'ftp://x';
  input.dispatchEvent(new Event('change', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 400));
  const afterInvalid = (await window.purr.settings.get()).searchEndpoint;
  const shownInvalid = input.value;
  input.value = 'http://127.0.0.1:9/search';
  input.dispatchEvent(new Event('change', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 400));
  const persistedAgain = (await window.purr.settings.get()).searchEndpoint;
  input.value = '';
  input.dispatchEvent(new Event('change', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 400));
  const afterClear = (await window.purr.settings.get()).searchEndpoint;
  return { placeholder, persisted, shown, afterInvalid, shownInvalid, persistedAgain, afterClear };
})()`).catch((e) => ({ error: String(e) }));
let searchDisk = null;
try { searchDisk = JSON.parse(readFileSync(join(home, '.config/purr/purr-data.json'), 'utf8')); } catch { /* verificarea de mai sus il prinde */ }
check('popover: the search endpoint persists a valid URL, normalizes an invalid one to the default and clears (row 11)',
  searchSave.placeholder === 'DuckDuckGo (default)'
    && searchSave.persisted === 'http://127.0.0.1:9/search' && searchSave.shown === 'http://127.0.0.1:9/search'
    && searchSave.afterInvalid === '' && searchSave.shownInvalid === ''
    && searchSave.persistedAgain === 'http://127.0.0.1:9/search'
    && searchSave.afterClear === '' && searchDisk?.settings?.searchEndpoint === '',
  JSON.stringify({ ...searchSave, disk: searchDisk?.settings?.searchEndpoint }).slice(0, 300));

// 5b. row 25: the skills block in the popover. The fixture skill lives in
// THIS script's isolated user-data dir (the app runs with
// --user-data-dir=<home>/.config/purr) and goes away with the temp home:
// the owner's real profile is never read or written (addendum 5). Discovery
// is on demand (skills:list on every popover open), so the folder can be
// written while the app runs. The Import button is never clicked: it opens
// the native folder picker.
const popSkillDir = join(home, '.config/purr', 'skills', 'pop-demo');
mkdirSync(popSkillDir, { recursive: true });
writeFileSync(join(popSkillDir, 'SKILL.md'), [
  '---',
  'name: pop-demo',
  'description: The popover interaction fixture skill.',
  '---',
  '# Pop demo',
  '',
  'Body for the popover checks.',
  '',
].join('\n'));

const skillsUi = await evalJs(`(async () => {
  const pop = document.querySelector('#settingsPop');
  // a fresh render is needed: an earlier section may have left the popover
  // open (it loaded before the fixture existed), so close and open again
  if (pop.classList.contains('open')) { document.querySelector('#btnSettings').click(); await new Promise((r) => setTimeout(r, 250)); }
  document.querySelector('#btnSettings').click();
  let row = null;
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 100));
    row = [...pop.querySelectorAll('.ep-row')].find((el) => el.getAttribute('data-skill') === 'pop-demo');
    if (row) break;
  }
  if (!row) return { row: null, text: pop.textContent.replace(/\\s+/g, ' ').slice(0, 300) };
  const cb = row.querySelector('input[type="checkbox"]');
  const out = {
    row: row.textContent.replace(/\\s+/g, ' ').trim(),
    name: row.querySelector('.ep-name')?.textContent ?? '',
    badge: row.querySelector('.m-badge')?.textContent ?? '',
    aria: cb?.getAttribute('aria-label') ?? '',
    checkedBefore: cb?.checked ?? null,
    openBtn: [...row.querySelectorAll('button')].some((b) => b.textContent.trim() === 'Open folder'),
    // row 46 part 3: 'Import skill folder' became 'Add skill', the dropdown
    // component mounted as #btnAddSkill (the feature changed this pin)
    addSkillBtn: !!document.querySelector('#btnAddSkill'),
    count: document.querySelector('#skillCount')?.textContent ?? '',
  };
  // disable: the checkbox writes global:pop-demo into disabledSkills
  cb.click();
  await new Promise((r) => setTimeout(r, 600));
  out.disabledAfterOff = (await window.purr.settings.get()).disabledSkills ?? null;
  const row2 = [...pop.querySelectorAll('.ep-row')].find((el) => el.getAttribute('data-skill') === 'pop-demo');
  out.checkedAfterOff = row2?.querySelector('input[type="checkbox"]')?.checked ?? null;
  if (pop.classList.contains('open')) document.querySelector('#btnSettings').click(); // close
  return out;
})()`).catch((e) => ({ evalError: String(e) }));

// the disabled entry also reaches the settings file on disk while it is set
let popSkillDiskOff = null;
for (let i = 0; i < 10; i++) {
  try {
    popSkillDiskOff = JSON.parse(readFileSync(join(home, '.config/purr', 'purr-data.json'), 'utf8'));
    if (Array.isArray(popSkillDiskOff?.settings?.disabledSkills) && popSkillDiskOff.settings.disabledSkills.length > 0) break;
  } catch { await sleep(200); }
}
check('popover row 25: the disabled entry persists in purr-data.json while it is set',
  Array.isArray(popSkillDiskOff?.settings?.disabledSkills) &&
  popSkillDiskOff.settings.disabledSkills.length === 1 && popSkillDiskOff.settings.disabledSkills[0] === 'global:pop-demo',
  JSON.stringify(popSkillDiskOff?.settings?.disabledSkills ?? popSkillDiskOff).slice(0, 200));

// enable again: the entry comes back out, in memory and on disk
const skillsUiOn = await evalJs(`(async () => {
  const pop = document.querySelector('#settingsPop');
  if (!pop.classList.contains('open')) document.querySelector('#btnSettings').click();
  let row = null;
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 100));
    row = [...pop.querySelectorAll('.ep-row')].find((el) => el.getAttribute('data-skill') === 'pop-demo');
    if (row) break;
  }
  if (!row) return { row: null };
  const cb = row.querySelector('input[type="checkbox"]');
  const out = { checkedBeforeOn: cb?.checked ?? null };
  cb.click();
  await new Promise((r) => setTimeout(r, 600));
  out.disabledAfterOn = (await window.purr.settings.get()).disabledSkills ?? null;
  const row2 = [...pop.querySelectorAll('.ep-row')].find((el) => el.getAttribute('data-skill') === 'pop-demo');
  out.checkedAfterOn = row2?.querySelector('input[type="checkbox"]')?.checked ?? null;
  if (pop.classList.contains('open')) document.querySelector('#btnSettings').click(); // close
  return out;
})()`).catch((e) => ({ evalError: String(e) }));
check('popover row 25: re-ticking removes the entry again',
  skillsUiOn.checkedBeforeOn === false &&
  Array.isArray(skillsUiOn.disabledAfterOn) && skillsUiOn.disabledAfterOn.length === 0 && skillsUiOn.checkedAfterOn === true,
  JSON.stringify(skillsUiOn).slice(0, 200));

check('popover row 25: the fixture skill is listed with name, scope badge, checkbox, Open folder and the Add skill menu',
  skillsUi.row !== null && skillsUi.name === 'pop-demo' && skillsUi.badge === 'global' &&
  skillsUi.aria === 'Enable skill pop-demo' && skillsUi.checkedBefore === true &&
  skillsUi.openBtn === true && skillsUi.addSkillBtn === true && /1 skill/.test(skillsUi.count),
  JSON.stringify(skillsUi).slice(0, 300));
check('popover row 25: unticking writes global:pop-demo into disabledSkills',
  Array.isArray(skillsUi.disabledAfterOff) && skillsUi.disabledAfterOff.length === 1 &&
  skillsUi.disabledAfterOff[0] === 'global:pop-demo' && skillsUi.checkedAfterOff === false,
  JSON.stringify({ off: skillsUi.disabledAfterOff, evalError: skillsUi.evalError }).slice(0, 300));

// the IPC payloads are validated in main (row 25 / §5): a non-absolute
// projectRoot, an empty import folder and an unknown skill name are refused
const skillsIpc = await evalJs(`(async () => {
  const out = {};
  try { await window.purr.skills.list({ projectRoot: 'relative/path' }); out.listBad = 'accepted'; } catch (e) { out.listBad = 'refused'; }
  try { await window.purr.skills.import({ folder: '' }); out.importEmpty = 'accepted'; } catch (e) { out.importEmpty = 'refused'; }
  try { await window.purr.skills.open({ name: 'no-such-skill' }); out.openUnknown = 'accepted'; } catch (e) { out.openUnknown = 'refused'; }
  try { await window.purr.skills.open({ name: '../escape' }); out.openEscape = 'accepted'; } catch (e) { out.openEscape = 'refused'; }
  // review-1 F3: an absolute root that is no known project's folder is refused
  try { await window.purr.skills.list({ projectRoot: '/etc' }); out.listUnknownRoot = 'accepted'; } catch (e) { out.listUnknownRoot = 'refused'; }
  try { await window.purr.skills.open({ name: 'pop-demo', scope: 'project', projectRoot: '/etc' }); out.openUnknownRoot = 'accepted'; } catch (e) { out.openUnknownRoot = 'refused'; }
  try { await window.purr.skills.open({ name: 'pop-demo', scope: 'bogus' }); out.openBadScope = 'accepted'; } catch (e) { out.openBadScope = 'refused'; }
  // a global-only skill asked as a project skill is unknown (never opened)
  try { await window.purr.skills.open({ name: 'pop-demo', scope: 'project' }); out.openWrongScope = 'accepted'; } catch (e) { out.openWrongScope = 'refused'; }
  return out;
})()`).catch((e) => ({ evalError: String(e) }));
check('popover row 25: main validates the skills IPC payloads (relative root, empty import, unknown name refused)',
  skillsIpc.listBad === 'refused' && skillsIpc.importEmpty === 'refused' &&
  skillsIpc.openUnknown === 'refused' && skillsIpc.openEscape === 'refused' &&
  skillsIpc.listUnknownRoot === 'refused' && skillsIpc.openUnknownRoot === 'refused' &&
  skillsIpc.openBadScope === 'refused' && skillsIpc.openWrongScope === 'refused',
  JSON.stringify(skillsIpc).slice(0, 200));

// after re-enabling, the settings file on disk is back to the empty list
let popSkillDisk = null;
for (let i = 0; i < 10; i++) {
  try {
    popSkillDisk = JSON.parse(readFileSync(join(home, '.config/purr', 'purr-data.json'), 'utf8'));
    if (Array.isArray(popSkillDisk?.settings?.disabledSkills)) break;
  } catch { await sleep(200); }
}
check('popover row 25: disabledSkills is empty in purr-data.json after re-enabling',
  Array.isArray(popSkillDisk?.settings?.disabledSkills) && popSkillDisk.settings.disabledSkills.length === 0,
  JSON.stringify(popSkillDisk?.settings?.disabledSkills ?? popSkillDisk).slice(0, 200));
rmSync(popSkillDir, { recursive: true, force: true });

// 6. the V8 restart path: leave Concise picked, stop MY instance, relaunch, persisted
await evalJs(`(async () => {
  document.querySelector('#presetConcise').click();
  await new Promise((r) => setTimeout(r, 400));
})()`).catch(() => undefined);
stopApp();
await sleep(2000);
port = await freePort(port + 1);
child = launchApp(port);
wsUrl = await waitForCdp(port);
if (!wsUrl) {
  check('popover: app restarts under the same isolated home', false, `no CDP page on port ${port}`);
  await cleanup();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(1);
} else {
  await connectCdp(wsUrl);
  await waitBooted();
  const persisted = await evalJs(`window.purr.settings.get()`).catch((e) => ({ evalError: String(e) }));
  check('popover: the picked Concise prompt survives an app restart (V8)', persisted?.systemPrompt === CHIPS[1][2], JSON.stringify(persisted?.systemPrompt ?? persisted).slice(0, 200));
}

// 7. row 42 parts 14 + 16 inside the modal: ONE opaque header (surface
// background, bottom border) with ONE close button; every visible checkbox
// row keeps the box and the label on one line, the text wrapping beside it
const headUi = await evalJs(`(async () => {
  const pop = document.querySelector('#settingsPop');
  if (!pop.classList.contains('open')) { document.querySelector('#btnSettings').click(); await new Promise((r) => setTimeout(r, 400)); }
  const head = pop.querySelector('.set-modal-head');
  if (!head) return { head: false };
  const cs = getComputedStyle(head);
  const opaque = (c) => /^rgb\\(/.test(c) || (/^rgba\\(/.test(c) && /,\\s*1\\s*\\)$/.test(c));
  const rows = [];
  for (const item of [...pop.querySelectorAll('.set-modal-nav .set-nav-item')]) {
    item.click();
    await new Promise((r) => setTimeout(r, 120));
    for (const row of pop.querySelectorAll('.set-row.chk')) {
      if (!row.offsetParent) continue;
      const box = row.querySelector('input[type="checkbox"]');
      const lab = row.querySelector(':scope > span');
      if (!box || !lab) { rows.push({ ok: false, why: 'no box or label' }); continue; }
      const b = box.getBoundingClientRect(), l = lab.getBoundingClientRect();
      rows.push({ sec: item.dataset.section, ok: l.top >= b.top - 8 && l.top <= b.bottom && l.left >= b.right - 2, dt: Math.round(l.top - b.top), dx: Math.round(l.left - b.right) });
    }
  }
  document.querySelector('#btnSettings').click();
  return { head: true, opaqueHead: opaque(cs.backgroundColor), bg: cs.backgroundColor, borderB: cs.borderBottomWidth, closes: pop.querySelectorAll('button[aria-label="Close settings"]').length, rows };
})()`).catch((e) => ({ evalError: String(e) }));
check('row 42 part 14: one opaque header (surface background, bottom border) with ONE close button',
  headUi.head === true && headUi.opaqueHead === true && parseFloat(headUi.borderB) > 0 && headUi.closes === 1,
  JSON.stringify({ bg: headUi.bg, borderB: headUi.borderB, closes: headUi.closes, err: headUi.evalError }).slice(0, 220));
check('row 42 part 16: every checkbox row keeps the box and the label on one line, text beside the box',
  Array.isArray(headUi.rows) && headUi.rows.length >= 2 && headUi.rows.every((r) => r.ok === true),
  JSON.stringify(headUi.rows).slice(0, 300));

/* ---------------- row 46 part 3: Add skill (From URL / Create new / Remove) ----------------
   The app restarts under the SAME isolated home with the test-only env the
   row allows (PURR_TEST_HIDDEN=1 + PURR_TEST_SKILL_HTTP=1 + PURR_TEST_GITHUB_API,
   honoured only with PURR_TEST_HIDDEN=1) and the LOCAL fake skill server on an
   ephemeral port: the From URL checks fetch only that loopback fake, never the
   real network, and prove the fetch is user-initiated through the fake's
   recorded requests. */

const { createFakeSkillServer } = await import('./fake-skill-server.mjs');
const fakeSkill = createFakeSkillServer();
await new Promise((resolve) => fakeSkill.listen(0, '127.0.0.1', resolve));
const fakeSkillPort = fakeSkill.address().port;
const fakeSkillBase = `http://127.0.0.1:${fakeSkillPort}`;

stopApp();
await sleep(2000);
port = await freePort(port + 1);
child = launchApp(port, {
  PURR_TEST_HIDDEN: '1',
  PURR_TEST_SKILL_HTTP: '1',
  PURR_TEST_GITHUB_API: `${fakeSkillBase}/gh`,
});
wsUrl = await waitForCdp(port);
if (!wsUrl) {
  check('row 46 part 3: app restarts with the test-only skill env', false, `no CDP page on port ${port}`);
  fakeSkill.close();
  await cleanup();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(1);
}
await connectCdp(wsUrl);
check('row 46 part 3: app restarts with the test-only skill env', await waitBooted());

// the skills folder of this home starts empty (the row 25 fixture was removed)
const skillsDir46 = join(home, '.config/purr', 'skills');

// 1. the Add skill menu: the dropdown component with the three options
const addMenu = await evalJs(`(async () => {
  document.querySelector('#btnSettings').click();
  await new Promise((r) => setTimeout(r, 400));
  const nav = [...document.querySelectorAll('.set-nav-item')].find((n) => n.dataset.section === 'skills');
  nav.click();
  await new Promise((r) => setTimeout(r, 200));
  const btn = document.querySelector('#btnAddSkill .dd-btn');
  if (!btn) return { btn: false };
  btn.click();
  await new Promise((r) => setTimeout(r, 200));
  const menu = document.querySelector('.dd-menu.open') ?? [...document.querySelectorAll('.dd-menu')].find((m) => m.style.display !== 'none');
  const labels = menu ? [...menu.querySelectorAll('[role="option"]')].map((o) => o.textContent.trim()) : [];
  return { btn: true, labels, urlBlockHidden: document.querySelector('#skillUrlBlock').style.display === 'none' };
})()`).catch((e) => ({ evalError: String(e) }));
check('row 46 part 3: Add skill is a dropdown menu with From folder, From URL and Create new',
  addMenu.btn === true && addMenu.labels.length === 4 &&
  addMenu.labels[1] === 'From folder' && addMenu.labels[2] === 'From URL' && addMenu.labels[3] === 'Create new' &&
  addMenu.urlBlockHidden === true,
  JSON.stringify(addMenu).slice(0, 240));

// 2. From URL: pick the option, type the fake URL, Fetch shows the preview
// (nothing written yet), Install writes it; the fake's recorded requests
// prove the fetch went to exactly the typed URL, on the user's click
const urlFlow = await evalJs(`(async () => {
  const out = {};
  // clear stale toasts: this flow's assertions see only their own
  document.querySelector('#toasts').innerHTML = '';
  const btn = document.querySelector('#btnAddSkill .dd-btn');
  if (btn.getAttribute('aria-expanded') !== 'true') btn.click();
  await new Promise((r) => setTimeout(r, 150));
  const menu = document.querySelector('.dd-menu.open') ?? [...document.querySelectorAll('.dd-menu')].find((m) => m.style.display !== 'none');
  const opt = [...menu.querySelectorAll('[role="option"]')].find((o) => o.textContent.trim() === 'From URL');
  opt.click();
  await new Promise((r) => setTimeout(r, 150));
  out.urlBlockShown = document.querySelector('#skillUrlBlock').style.display !== 'none';
  document.querySelector('#setSkillUrl').value = ${JSON.stringify(`${fakeSkillBase}/skill-url-demo/SKILL.md`)};
  document.querySelector('#btnSkillUrlFetch').click();
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 100));
    if (document.querySelector('#skillUrlPreview').style.display !== 'none') break;
  }
  const prev = document.querySelector('#skillUrlPreview');
  out.previewShown = prev.style.display !== 'none';
  out.previewText = prev.textContent.replace(/\\s+/g, ' ');
  out.actionsShown = document.querySelector('#skillUrlActions').style.display !== 'none';
  document.querySelector('#btnSkillUrlInstall').click();
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 100));
    if (document.querySelector('[data-skill="skill-url-demo"]')) break;
  }
  const row = document.querySelector('[data-skill="skill-url-demo"]');
  out.rowListed = !!row;
  out.rowBadges = row ? [...row.querySelectorAll('.m-badge')].map((b) => b.textContent.trim()) : [];
  out.toast = [...document.querySelectorAll('#toasts *')].map((t) => t.textContent).join(' ');
  if (document.querySelector('#settingsPop').classList.contains('open')) document.querySelector('#btnSettings').click();
  return out;
})()`).catch((e) => ({ evalError: String(e) }));
let fakeRequests = null;
try {
  fakeRequests = await fetch(`${fakeSkillBase}/requests`, { signal: AbortSignal.timeout(2000) }).then((r) => r.json());
} catch { /* the check below reports it */ }
check('row 46 part 3: From URL fetches the typed URL, previews it, and Install lists the skill with the url source',
  urlFlow.urlBlockShown === true && urlFlow.previewShown === true && urlFlow.actionsShown === true &&
  /skill-url-demo/.test(urlFlow.previewText ?? '') && /ROW46-SKILL-BODY/.test(urlFlow.previewText ?? '') &&
  urlFlow.rowListed === true && urlFlow.rowBadges.includes('url') &&
  Array.isArray(fakeRequests) && fakeRequests.some((r) => r.url === '/skill-url-demo/SKILL.md'),
  JSON.stringify({ ...urlFlow, requests: fakeRequests }).slice(0, 300));
check('row 46 part 3: the installed skill carries the url source marker on disk',
  existsSync(join(skillsDir46, 'skill-url-demo', 'SKILL.md')) &&
  existsSync(join(skillsDir46, 'skill-url-demo', '.purr-source.json')) &&
  JSON.parse(readFileSync(join(skillsDir46, 'skill-url-demo', '.purr-source.json'), 'utf8')).source === 'url',
  skillsDir46);

// 3. the error path: a name/folder mismatch is refused with a toast, no preview
const urlError = await evalJs(`(async () => {
  document.querySelector('#btnSettings').click();
  await new Promise((r) => setTimeout(r, 300));
  const nav = [...document.querySelectorAll('.set-nav-item')].find((n) => n.dataset.section === 'skills');
  nav.click();
  await new Promise((r) => setTimeout(r, 150));
  document.querySelector('#toasts').innerHTML = '';
  const ddBtn3 = document.querySelector('#btnAddSkill .dd-btn');
  if (ddBtn3.getAttribute('aria-expanded') !== 'true') ddBtn3.click();
  await new Promise((r) => setTimeout(r, 150));
  const menu = document.querySelector('.dd-menu.open') ?? [...document.querySelectorAll('.dd-menu')].find((m) => m.style.display !== 'none');
  [...menu.querySelectorAll('[role="option"]')].find((o) => o.textContent.trim() === 'From URL').click();
  await new Promise((r) => setTimeout(r, 150));
  document.querySelector('#setSkillUrl').value = ${JSON.stringify(`${fakeSkillBase}/skill/mismatch/SKILL.md`)};
  document.querySelector('#btnSkillUrlFetch').click();
  await new Promise((r) => setTimeout(r, 1200));
  const out = {
    previewHidden: document.querySelector('#skillUrlPreview').style.display === 'none',
    toast: [...document.querySelectorAll('#toasts *')].map((t) => t.textContent).join(' '),
  };
  document.querySelector('#btnSkillUrlCancel').click();
  if (document.querySelector('#settingsPop').classList.contains('open')) document.querySelector('#btnSettings').click();
  return out;
})()`).catch((e) => ({ evalError: String(e) }));
check('row 46 part 3: a refused skill URL shows the reason as a toast and no preview',
  urlError.previewHidden === true && /refused/i.test(urlError.toast ?? '') && /folder name/i.test(urlError.toast ?? ''),
  JSON.stringify(urlError).slice(0, 240));

// 4. Create new: name + description + body -> a validated SKILL.md, listed
const createFlow = await evalJs(`(async () => {
  document.querySelector('#btnSettings').click();
  await new Promise((r) => setTimeout(r, 300));
  const nav = [...document.querySelectorAll('.set-nav-item')].find((n) => n.dataset.section === 'skills');
  nav.click();
  await new Promise((r) => setTimeout(r, 150));
  document.querySelector('#toasts').innerHTML = '';
  const ddBtn4 = document.querySelector('#btnAddSkill .dd-btn');
  if (ddBtn4.getAttribute('aria-expanded') !== 'true') ddBtn4.click();
  await new Promise((r) => setTimeout(r, 150));
  const menu = document.querySelector('.dd-menu.open') ?? [...document.querySelectorAll('.dd-menu')].find((m) => m.style.display !== 'none');
  [...menu.querySelectorAll('[role="option"]')].find((o) => o.textContent.trim() === 'Create new').click();
  await new Promise((r) => setTimeout(r, 150));
  const out = { createBlockShown: document.querySelector('#skillCreateBlock').style.display !== 'none' };
  // review-1 F1: the Create skill button must be VISIBLE to a user (a
  // programmatic click on a hidden button proves nothing about the UI)
  out.createBtnVisible = document.querySelector('#btnSkillCreate').getClientRects().length > 0;
  // review-1 F3: the menu button keeps reading 'Add skill' after a pick
  out.menuLabel = document.querySelector('#btnAddSkill .dd-btn')?.textContent.trim() ?? '';
  document.querySelector('#setSkillName').value = 'ui-created-demo';
  document.querySelector('#setSkillDesc').value = 'Created from the settings UI by the row 46 test.';
  document.querySelector('#setSkillBody').value = '# Created\\n\\nROW46-CREATE-BODY\\n';
  document.querySelector('#btnSkillCreate').click();
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 100));
    if (document.querySelector('[data-skill="ui-created-demo"]')) break;
  }
  const row = document.querySelector('[data-skill="ui-created-demo"]');
  out.rowListed = !!row;
  out.rowBadges = row ? [...row.querySelectorAll('.m-badge')].map((b) => b.textContent.trim()) : [];
  out.toast = [...document.querySelectorAll('#toasts *')].map((t) => t.textContent).join(' ');
  // an invalid name is refused with a toast, nothing listed
  document.querySelector('#setSkillName').value = 'Bad Name';
  document.querySelector('#setSkillDesc').value = 'x';
  document.querySelector('#btnSkillCreate').click();
  await new Promise((r) => setTimeout(r, 600));
  out.badNameToast = [...document.querySelectorAll('#toasts *')].map((t) => t.textContent).join(' ');
  out.badNameListed = !!document.querySelector('[data-skill="Bad Name"]');
  document.querySelector('#btnSkillCreateCancel').click();
  if (document.querySelector('#settingsPop').classList.contains('open')) document.querySelector('#btnSettings').click();
  return out;
})()`).catch((e) => ({ evalError: String(e) }));
check('row 46 review-1 F1: the Create skill button is visible in the Create new block',
  createFlow.createBtnVisible === true, JSON.stringify({ visible: createFlow.createBtnVisible }));
check('row 46 review-1 F3: the Add skill menu keeps its label after a pick',
  createFlow.menuLabel === 'Add skill', JSON.stringify({ label: createFlow.menuLabel }));
check('row 46 part 3: Create new writes a validated SKILL.md, lists it with the created source',
  createFlow.createBlockShown === true && createFlow.rowListed === true &&
  createFlow.rowBadges.includes('created') && /Skill created/.test(createFlow.toast ?? ''),
  JSON.stringify(createFlow).slice(0, 240));
check('row 46 part 3: an invalid skill name is refused with a toast and nothing is listed',
  createFlow.badNameListed === false && /name must be/i.test(createFlow.badNameToast ?? ''),
  JSON.stringify(createFlow).slice(0, 240));

// 5. Remove: the global skill row carries the remove control; removing takes
// the folder off disk (QUESTIONS.md 5: global skills only)
const removeFlow = await evalJs(`(async () => {
  document.querySelector('#btnSettings').click();
  await new Promise((r) => setTimeout(r, 300));
  const nav = [...document.querySelectorAll('.set-nav-item')].find((n) => n.dataset.section === 'skills');
  nav.click();
  await new Promise((r) => setTimeout(r, 200));
  document.querySelector('#toasts').innerHTML = '';
  const row = document.querySelector('[data-skill="ui-created-demo"]');
  if (!row) return { row: false };
  const del = row.querySelector('[data-role="skill-remove"]');
  if (!del) return { row: true, del: false };
  // row 47 part 7: the x asks first - nothing is removed until Remove.
  // Row 49 part 4 aligns the inline confirm to the shared modal: the question
  // is #confirmModal now (Cancel / Remove), the old inline confirm row is gone
  const confirmOpen = () => document.querySelector('#confirmModal')?.classList.contains('open');
  del.click();
  await new Promise((r) => setTimeout(r, 400));
  const armed = {
    confirmShown: confirmOpen(),
    confirmText: document.querySelector('#confirmText')?.textContent ?? '',
    stillListed: !!document.querySelector('[data-skill="ui-created-demo"]'),
    noRemovedToast: !/removed/i.test([...document.querySelectorAll('#toasts *')].map((t) => t.textContent).join(' ')),
  };
  // Cancel keeps the skill and drops the confirmation
  document.querySelector('#confirmCancel')?.click();
  await new Promise((r) => setTimeout(r, 300));
  const cancelled = { confirmGone: !confirmOpen(), stillListed: !!document.querySelector('[data-skill="ui-created-demo"]') };
  // x again, then Remove
  document.querySelector('[data-skill="ui-created-demo"] [data-role="skill-remove"]')?.click();
  await new Promise((r) => setTimeout(r, 200));
  document.querySelector('#confirmOk')?.click();
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 100));
    if (!document.querySelector('[data-skill="ui-created-demo"]')) break;
  }
  const out = {
    row: true, del: true, armed, cancelled,
    gone: !document.querySelector('[data-skill="ui-created-demo"]'),
    toast: [...document.querySelectorAll('#toasts *')].map((t) => t.textContent).join(' '),
  };
  if (document.querySelector('#settingsPop').classList.contains('open')) document.querySelector('#btnSettings').click();
  return out;
})()`).catch((e) => ({ evalError: String(e) }));
check('row 47 part 7: the skill x asks for confirmation first; nothing is removed and Cancel keeps the skill',
  removeFlow.armed?.confirmShown === true && /Remove the skill/.test(removeFlow.armed?.confirmText ?? '')
    && removeFlow.armed?.stillListed === true && removeFlow.armed?.noRemovedToast === true
    && removeFlow.cancelled?.confirmGone === true && removeFlow.cancelled?.stillListed === true,
  JSON.stringify({ armed: removeFlow.armed, cancelled: removeFlow.cancelled }).slice(0, 280));
check('row 46 part 3: Remove deletes the global skill from the list and from disk',
  removeFlow.row === true && removeFlow.del === true && removeFlow.gone === true &&
  /removed/i.test(removeFlow.toast ?? '') && !existsSync(join(skillsDir46, 'ui-created-demo')),
  JSON.stringify({ ...removeFlow, dirGone: !existsSync(join(skillsDir46, 'ui-created-demo')) }).slice(0, 240));

fakeSkill.close();

await cleanup();
console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
console.log('ALL_POPOVER_TESTS_PASSED');
process.exit(0);