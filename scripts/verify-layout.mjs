// Verificare CDP a layout-ului coloanei centrale: composer-ul ramane ancorat
// jos in fereastra, iar lista de mesaje (cu carduri .run-card) face scroll intern.
//
// Usage (needs a display; run from the repository root):
//   1. npm run build
//   2. node scripts/verify-layout.mjs
//
// Porneste app-ul build-it (out/) prin node_modules/electron/dist/electron; cu
// PURR_APP_BIN set se foloseste alt binar (ex. release/linux-unpacked/purr).
// App-ul ruleaza cu un --user-data-dir de unica folosire (/tmp/purr-layout-verify),
// prime o sesiune seed-uia cu 6 mesaje de tip run (.run-card), se reincarca si
// masoara layout-ul. Sesiunea seed-uia e stearsa la final.
//
// Portul: PURR_CDP_PORT suprascrie portul CDP; altfel se alege un port liber
// (row 39: niciun harness nu seaga pe un port fix - socket-ul unei instante
// moarte poate bloca inca bind-ul, knowledge purr-verify-restart-port).
const PORT = process.env.PURR_CDP_PORT ? Number(process.env.PURR_CDP_PORT) : await pickFreePort();
import { rmSync, existsSync } from 'node:fs';
import { pickFreePort } from './runtime-harness.mjs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const scriptDir = fileURLToPath(new URL('.', import.meta.url));
const repoRoot = `${scriptDir}..`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const SESSION_ID = 'layout-verify-session';
const userDataDir = '/tmp/purr-layout-verify';
rmSync(userDataDir, { recursive: true, force: true });

const appBin = process.env.PURR_APP_BIN || `${repoRoot}/node_modules/electron/dist/electron`;
if (!existsSync(appBin)) {
  console.log('FAIL binar gasit doar partial:', appBin, '(ruleaza npm install si npm run build)');
  process.exit(1);
}
const appArgs = process.env.PURR_APP_BIN
  ? [`--remote-debugging-port=${PORT}`, `--user-data-dir=${userDataDir}`]
  : [repoRoot, `--remote-debugging-port=${PORT}`, `--user-data-dir=${userDataDir}`];

const env = { ...process.env };
// ELECTRON_RUN_AS_NODE=1 din sesiune ar face binarul sa ruleze ca Node simplu (see knowledge)
delete env.ELECTRON_RUN_AS_NODE;
if (!env.DISPLAY) env.DISPLAY = ':0';

const child = spawn(appBin, appArgs, { env, stdio: 'ignore', cwd: repoRoot });
let childExited = false;
child.on('exit', () => { childExited = true; });
process.on('exit', () => { try { child.kill('SIGKILL'); } catch { /* deja mort */ } });

let booted = false;
for (let i = 0; i < 60 && !childExited; i++) {
  await sleep(500);
  try {
    const l = await fetch(`http://127.0.0.1:${PORT}/json`, { signal: AbortSignal.timeout(400) }).then((r) => r.json());
    if (l.some((t) => t.type === 'page')) { booted = true; break; }
  } catch { /* inca porneste */ }
}
if (!booted) {
  console.log('FAIL app-ul nu a raspuns pe CDP', `http://127.0.0.1:${PORT}`, childExited ? `(process exited)` : '(timeout 30s)');
  process.exit(1);
}

// ---- conexiune CDP (acelasi pattern ca in verify-runtime.mjs) ----
const consoleErrors = [];
let ws = null;
let send = null;
let id = 0;
const pending = new Map();
async function connectCdp() {
  const list = await fetch(`http://127.0.0.1:${PORT}/json`).then((r) => r.json());
  const page = list.find((t) => t.type === 'page');
  if (!page) throw new Error(`no page target on port ${PORT}`);
  ws = new WebSocket(page.webSocketDebuggerUrl);
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result);
      return;
    }
    if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
      consoleErrors.push(msg.params.args.map((a) => a.value ?? a.description ?? '').join(' '));
    }
    if (msg.method === 'Log.entryAdded' && msg.params.entry.level === 'error') {
      consoleErrors.push(msg.params.entry.text);
    }
  };
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('ws connect failed')); });
  send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const mid = ++id;
      pending.set(mid, { resolve, reject });
      setTimeout(() => {
        if (pending.has(mid)) {
          pending.delete(mid);
          reject(new Error(`CDP timeout after 30s: ${method}`));
        }
      }, 30000);
      ws.send(JSON.stringify({ id: mid, method, params }));
    });
  await send('Runtime.enable');
  await send('Log.enable');
}
const evalJs = async (expression) => {
  if (!ws || ws.readyState !== 1 || !send) throw new Error('CDP not connected');
  const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? 'page exception');
  return r.result?.value;
};
try {
  await connectCdp();
} catch (e) {
  console.log('FAIL', e.message);
  process.exit(1);
}

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' :: ' + detail : ''}`);
  if (!ok) failures++;
};

// ---- seed: o sesiune cu 6 carduri .run-card, apoi reload ----
// window 1280x800 (main/index.ts): 6 carduri cu pasi depasesc cu certitudine
// zona vizibla, asa ca overflow-ul e garantat daca layout-ul se strica.
await evalJs(`(async () => {
  const s = (await window.purr.store.get()) ?? {};
  const msgs = [];
  for (let i = 1; i <= 6; i++) {
    msgs.push({ role: 'user', kind: 'text', text: 'Layout check message ' + i + ': enough text here to wrap onto a second line inside the user bubble.' });
    msgs.push({
      role: 'agent', kind: 'run', id: 'layout-run-' + i, status: 'done',
      title: 'Layout run card ' + i + ': extract and normalize the invoice data',
      steps: [
        { label: 'Read files', detail: '3 files read from the work folder', state: 'done', durS: '0.6s' },
        { label: 'Extract data', detail: '14 invoices identified in the pdf', state: 'done', durS: '1.2s' },
        { label: 'Normalize', detail: 'amounts and dates cleaned up', state: 'done', durS: '0.8s' },
      ],
      notes: [], tokens: 1200 + i * 137, speed: 18,
    });
  }
  const sessions = (s.sessions ?? []).filter((x) => x.id !== ${JSON.stringify(SESSION_ID)});
  sessions.push({ id: ${JSON.stringify(SESSION_ID)}, title: 'Layout verify', mode: 'chat', files: [], messages: msgs, workFolder: null, created: Date.now() });
  await window.purr.store.save({ ...s, sessions, currentId: ${JSON.stringify(SESSION_ID)} });
  setTimeout(() => location.reload(), 50);
})()`);

async function waitSeeded() {
  for (let attempt = 0; attempt < 20; attempt++) {
    await sleep(600);
    try {
      const n = await evalJs(`document.querySelectorAll('#messages .run-card').length`);
      if (n >= 6) return true;
    } catch { /* pagina se reincarca: mai tarziu */ }
  }
  return false;
}
const seeded = await waitSeeded();
check('setup: sesiunea cu 6 carduri .run-card e randata', seeded);
if (!seeded) {
  console.log(failures === 0 ? 'ALL_CHECKS_PASSED' : `${failures} CHECK(S) FAILED`);
  ws.close();
  process.exit(1);
}

// ---- masuratorile de layout ----
const MEASURE = `(() => {
  const q = (s) => document.querySelector(s);
  const msgs = q('#messages');
  const zone = q('.composer-zone');
  const comp = q('.composer');
  const main = q('main');
  const header = q('header');
  const bottom = (el) => el.getBoundingClientRect().bottom;
  return {
    runCards: document.querySelectorAll('#messages .run-card').length,
    innerHeight: window.innerHeight,
    innerWidth: window.innerWidth,
    composerBottom: bottom(comp),
    zoneBottom: bottom(zone),
    headerHeight: header.getBoundingClientRect().height,
    headerBottom: bottom(header),
    msgsScrollHeight: msgs.scrollHeight,
    msgsClientHeight: msgs.clientHeight,
    msgsOverflowY: getComputedStyle(msgs).overflowY,
    msgsScrollTop: msgs.scrollTop,
    msgsGapToBottom: msgs.scrollHeight - msgs.scrollTop - msgs.clientHeight,
    mainOverflow: main.scrollHeight - main.clientHeight,
    mainBottom: bottom(main),
    bodyOverflowY: getComputedStyle(document.body).overflowY,
    pageOverflow: document.documentElement.scrollHeight - window.innerHeight,
    zoneFlexShrink: getComputedStyle(zone).flexShrink,
  };
})()`;

function reportLayout(tag, m, withScrollCheck = true) {
  check(`${tag}: composer bottom <= window.innerHeight`, m.composerBottom <= m.innerHeight,
    `bottom=${m.composerBottom.toFixed(1)} innerHeight=${m.innerHeight}`);
  check(`${tag}: composer-zone bottom <= window.innerHeight`, m.zoneBottom <= m.innerHeight,
    `bottom=${m.zoneBottom.toFixed(1)}`);
  check(`${tag}: coloana centrala nu depaseste fereastra`, m.mainBottom <= m.innerHeight + 1 && m.mainOverflow <= 1 && m.pageOverflow <= 1,
    `mainBottom=${m.mainBottom.toFixed(1)} mainOverflow=${m.mainOverflow} pageOverflow=${m.pageOverflow}`);
  check(`${tag}: header-ul ramane la 48px, ancorat sus`, m.headerHeight === 48 && m.headerBottom <= 49,
    `height=${m.headerHeight} bottom=${m.headerBottom.toFixed(1)}`);
  check(`${tag}: lista de mesaje face scroll intern (scrollHeight > clientHeight)`, m.msgsScrollHeight > m.msgsClientHeight,
    `scrollHeight=${m.msgsScrollHeight} clientHeight=${m.msgsClientHeight}`);
  check(`${tag}: overflow-y:auto doar pe zona de mesaje, body nu face scroll`, m.msgsOverflowY === 'auto' && m.bodyOverflowY === 'hidden',
    `msgs=${m.msgsOverflowY} body=${m.bodyOverflowY}`);
  // auto-scroll se verifica doar la randarea initiala: dupa un resimulat al
  // viewport-ului browserul nu deruleaza la fund, ci renderMessages la fiecare randare
  if (withScrollCheck) {
    check(`${tag}: auto-scroll pe ultimul mesaj`, m.msgsScrollTop > 0 && m.msgsGapToBottom < 2,
      `scrollTop=${m.msgsScrollTop} gap=${m.msgsGapToBottom}`);
  }
  check(`${tag}: .composer-zone are flex-shrink:0`, m.zoneFlexShrink === '0', `flexShrink=${m.zoneFlexShrink}`);
}

const m1 = await evalJs(MEASURE);
check('setup: masuratoare pe 6 carduri', m1.runCards >= 5, `runCards=${m1.runCards}`);
reportLayout('6 carduri / 1280x800', m1);

// diagnostica: scrollTop deriva in timp (ce se schimba dupa render) sau e o
// cursa la ultima renderMessages? trace-ul se afiseaza doar cand e FAIL.
if (m1.msgsGapToBottom >= 2) {
  const trace = await evalJs(`(async () => {
    const msgs = document.querySelector('#messages');
    const zone = document.querySelector('.composer-zone');
    const snap = (tag) => ({
      tag,
      top: +msgs.scrollTop.toFixed(1),
      sh: msgs.scrollHeight,
      ch: msgs.clientHeight,
      zoneH: +zone.getBoundingClientRect().height.toFixed(1),
      lastBottomGap: +(msgs.lastElementChild.getBoundingClientRect().bottom - msgs.getBoundingClientRect().bottom).toFixed(1),
    });
    const out = [snap('t0')];
    await new Promise((r) => setTimeout(r, 500));
    out.push(snap('t500'));
    msgs.scrollTop = msgs.scrollHeight;
    out.push(snap('forced'));
    await new Promise((r) => setTimeout(r, 300));
    out.push(snap('forced+300'));
    // re-render cu layout-ul asezat (switchSession pe sesiunea activa): daca
    // scrollTop ajunge la max, lipsa initiala vine din ordinea din renderAll
    // (renderMessages inainte de renderSuggestions), nu din #messages
    document.querySelectorAll('.session-item')[0]?.click();
    await new Promise((r) => setTimeout(r, 400));
    out.push(snap('rerender'));
    return out;
  })()`).catch((e) => ({ evalError: String(e) }));
  console.log('TRACE auto-scroll ::', JSON.stringify(trace));
}

// ---- al doilea rulat cu fereastra scurta: composer-ul trebuie sa ramana jos
// si acolo (Browser.setWindowBounds; daca CDP-ul refuza, sari peste, marcat clar) ----
// ---- rulari suplimentare cu viewport resimulat: composer-ul trebuie sa ramana
// jos si acolo. Browser domain-ul nu e expus pe target-ul de pagina in Electron,
// asa ca viewport-ul se simuleaza cu Emulation.setDeviceMetricsOverride.
const emuPasses = [
  { width: m1.innerWidth, height: 520, tag: 'viewport lat 520px' },
  { width: 700, height: 800, tag: 'viewport ingust 700px (media query <=780px)' },
];
for (const pass of emuPasses) {
  try {
    await send('Emulation.setDeviceMetricsOverride', { width: pass.width, height: pass.height, deviceScaleFactor: 1, mobile: false });
    await sleep(400);
    const m2 = await evalJs(MEASURE);
    reportLayout(`6 carduri / ${pass.tag}`, m2, false);
    await send('Emulation.clearDeviceMetricsOverride');
  } catch (e) {
    console.log(`NOTE ${pass.tag}: simularea nu a putut fi facuta (${e.message}); verificarea nu a rulat`);
  }
}
console.log('NOTE auto-scroll nu se re-verifica dupa resimularea viewport-ului: resize-ul nu declancheaza renderMessages (verificat la 1280x800)');

// ---- curatare: sesiunea seed-uia iese din store ----
await evalJs(`(async () => {
  const s = (await window.purr.store.get()) ?? {};
  await window.purr.store.save({ ...s, sessions: (s.sessions ?? []).filter((x) => x.id !== ${JSON.stringify(SESSION_ID)}), currentId: s.currentId === ${JSON.stringify(SESSION_ID)} ? null : s.currentId });
})()`).catch(() => undefined);
rmSync(userDataDir, { recursive: true, force: true });

check('console: no page errors', consoleErrors.length === 0, JSON.stringify(consoleErrors.slice(0, 5)));

console.log(failures === 0 ? 'ALL_CHECKS_PASSED' : `${failures} CHECK(S) FAILED`);
ws.close();
process.exit(failures === 0 ? 0 : 1);