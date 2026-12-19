#!/usr/bin/env node
// Row 80 runtime check (no silent hangs): the run card always says what the
// run waits for, a slow engine is never cut, a dead one ends with ONE plain
// message and Retry, Stop and Esc abort the request.
//
// Hidden mode only (the row 30 rules): one app instance with
// PURR_TEST_HIDDEN=1, a private HOME and user-data dir created under the OS
// temp dir and removed at the end, a CDP port picked free; it stops only the
// processes it spawned. The engine is scripts/fake-slow-engine.mjs on an
// ephemeral loopback port (a seeded manual connection points at it; no
// default port is probed: PURR_TEST_NO_AUTO_PROBE). PURR_TEST_STREAM_TIMEOUTS
// (honoured only with PURR_TEST_HIDDEN=1) scales the model deadlines down to
// 1.5 s (first token) and 0.8 s (between chunks), so the slow writer below is
// several times longer than every deadline. Needs the build in
// release/linux-unpacked (npm run test:runtime makes it; verify-runtime.mjs
// runs this script too).
//
// Usage: node scripts/verify-no-silent-hangs.mjs   (exit 1 on any failed check)
import { mkdirSync, existsSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { appEnv, createPrivateHome, createProcessTracker, pickFreePort, removePrivateHome, spawnFakeServer } from './runtime-harness.mjs';

const scriptDir = fileURLToPath(new URL('.', import.meta.url));
const APP_BIN = `${scriptDir}../release/linux-unpacked/purr`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const privateHome = createPrivateHome('purr-verify-r80-');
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
  console.log(failures === 0 ? 'R80_RUNTIME_PASSED' : `${failures} R80 CHECK(S) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

if (!existsSync(APP_BIN)) {
  check('the built app exists (run npm run test:runtime or electron-builder --linux dir first)', false, APP_BIN);
  await finish();
}

const fake = await spawnFakeServer(tracker, process.execPath, [`${scriptDir}fake-slow-engine.mjs`], {
  tag: 'fake-slow-engine',
  env: { ...process.env },
});
const engineUrl = `http://127.0.0.1:${fake.port}`;
const userDataDir = `${privateHome}/purr-r80-user-data`;
mkdirSync(userDataDir, { recursive: true });
writeFileSync(`${userDataDir}/purr-data.json`, JSON.stringify({
  version: 3, theme: 'dark', currentId: 'r80-s', projects: [],
  selectedProvider: 'manual:r80', selectedModel: 'slow-model',
  sessions: [{ id: 'r80-s', title: 'Row 80', files: [], messages: [], workFolder: null, created: Date.now() }],
  settings: { setupDismissed: true, permMode: 'ask', endpoints: [{ id: 'manual:r80', kind: 'openai', baseUrl: engineUrl, label: 'Slow engine', detected: 'manual', online: false }] },
}));
const cdpPort = await pickFreePort();
const env = appEnv(privateHome);
env.PURR_TEST_NO_AUTO_PROBE = '1'; // no default-port probing (11434/1234/8080 untouched)
env.PURR_TEST_STREAM_TIMEOUTS = '1500,800';
if (!env.DISPLAY && !env.WAYLAND_DISPLAY) env.DISPLAY = ':0';
tracker.spawnTracked(APP_BIN, [`--remote-debugging-port=${cdpPort}`, `--user-data-dir=${userDataDir}`], { tag: 'app-r80', env });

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

const engineStats = () => fetch(`${engineUrl}/stats`).then((r) => r.json());
const sendText = (text) => evalJs(`(() => {
  const ta = document.querySelector('#composerInput');
  ta.value = ${JSON.stringify(text)};
  ta.dispatchEvent(new Event('input', { bubbles: true }));
  document.querySelector('#btnSend').click();
})()`);
const lastCard = `[...document.querySelectorAll('#messages .run-card')].pop()`;
/** samples the last card's running state every 150 ms until it is final
    (owner 2026-12-19: the header's tok/s is gone with the move of the figures
    to the footer; while it runs the card shows the header status, the bar's
    percent and the answer flowing in) */
const watchRun = (timeoutMs) => evalJs(`(async () => {
  const lines = [];
  const t0 = performance.now();
  while (performance.now() - t0 < ${timeoutMs}) {
    const card = ${lastCard};
    const st = card?.querySelector('.run-status');
    const fill = card?.querySelector('.run-bar>div');
    const ans = card?.querySelector('.agent-answer');
    const cur = (st?.textContent ?? '') + '|' + (fill?.style.width ?? '') + '|' + (ans?.textContent ?? '');
    if (st && cur !== lines[lines.length - 1]) lines.push(cur);
    if (card && card.dataset.status !== 'running' && lines.length > 0) break;
    await new Promise((r) => setTimeout(r, 150));
  }
  const card = ${lastCard};
  return {
    lines,
    final: !!card && card.dataset.status !== 'running',
    answer: card?.querySelector('.agent-answer')?.textContent ?? '',
    notes: [...(card?.querySelectorAll('.run-note') ?? [])].map((n) => n.textContent),
    buttons: [...(card?.querySelectorAll('.run-intervene button') ?? [])].map((b) => b.textContent),
    text: card?.innerText ?? '',
  };
})()`);

try {
  let booted = false;
  for (let i = 0; i < 60 && !booted; i++) {
    await sleep(500);
    try { booted = await evalJs(`!!(window.purr && document.querySelector('#btnSend') && /slow-model/.test((document.querySelector('#modelPillText')?.textContent ?? '') + ' ' + (document.querySelector('#modelPill')?.title ?? '')))`); } catch { /* loading */ }
  }
  check('the app booted on the fake slow engine', booted);

  // (1) a slow engine: prefill with progress, then a slow writer
  await sendText('v80-slow tell me about Riemann');
  const slow = await watchRun(25000);
  // owner 2026-12-17 (6f10bb8): no seconds on the card; right after Send the
  // header shows its live status (the mood line) and it keeps changing
  check('slow engine: right after Send the card runs with a live status (mood line) that keeps changing',
    slow.lines.length >= 2 && /^(Purring|Sniffing files|Chasing the bug|Meow-thinking|Kneading the code|Stalking the answer|Napping on the keyboard)/.test(slow.lines[0] ?? '')
      && !slow.lines.some((l) => /\d+(\.\d+)?s\b/.test(l.split('|')[0])), JSON.stringify(slow.lines.slice(0, 4)));
  check('slow engine: the engine-reported prompt progress shows as the bar percent',
    slow.lines.some((l) => /\|\d+%/.test(l)), JSON.stringify(slow.lines.slice(0, 8)));
  // owner 2026-12-19 (b4aa69e): the tok/s figure left the card header; the
  // ended card's footer row carries it
  check('slow engine: the header shows no tok/s while it writes, and the ended card carries it in its footer',
    !slow.lines.some((l) => /tok\/s/.test(l)) && slow.final && /tok\/s/.test(slow.text), JSON.stringify({ lines: slow.lines.slice(-2), text: slow.text.slice(-120) }));
  check('slow engine: the run is never cut (answer complete, no banner), although it took several deadlines',
    slow.final && /^Slow answer( word){39}/.test(slow.answer.trim()) && slow.notes.length === 0, JSON.stringify({ answer: slow.answer.slice(0, 80), notes: slow.notes }));
  const s1 = await engineStats();
  check('slow engine: the loopback engine was asked for its prompt progress, one request only', s1.returnProgress >= 1 && s1.requests === 1, JSON.stringify(s1));

  // (2) Stop: a real button in the composer, aborts the request
  await sendText('v80-slow stop me');
  const stopBtn = await waitFor(`(() => { const b = document.querySelector('#btnStopRun'); return b && b.style.display !== 'none' && b.classList.contains('act') && !!b.querySelector('svg rect') && b.textContent.trim() === 'Stop' && !${lastCard}?.querySelector('.link-stop') ? true : false; })()`, 30, 100);
  // Stop shows from the pending start on; the steer hint once the run is
  // registered, a moment later: wait for it
  const hint = (await waitFor(`(() => { const h = document.querySelector('#steerHint'); return h && h.style.display !== 'none' ? h.textContent : ''; })()`, 40, 100)) || '';
  check('Stop: one real Stop button (.act, square glyph) in the composer while the run is active, none in the card header', stopBtn === true);
  check('steer: the composer explains the note input while a run is active', /^Send a note to the running task: it reads it on its next step\./.test(hint), hint);
  await sleep(500);
  const before = await engineStats();
  await evalJs(`document.querySelector('#btnStopRun').click()`);
  const stopped = await watchRun(5000);
  await sleep(300);
  const after = await engineStats();
  check('Stop: the run ends at once and the request to the engine is closed',
    stopped.final && /Stopped/.test(stopped.text) && after.closedByClient > before.closedByClient, JSON.stringify({ before, after, text: stopped.text.slice(0, 120) }));

  // (3) Esc stops too
  await sendText('v80-slow escape me');
  await waitFor(`!!${lastCard}?.querySelector('.run-status')`, 30, 100);
  await sleep(400);
  const b2 = await engineStats();
  await evalJs(`document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
  const esc = await watchRun(5000);
  await sleep(300);
  const a2 = await engineStats();
  check('Esc: stops the active run and closes the request', esc.final && /Stopped/.test(esc.text) && a2.closedByClient > b2.closedByClient, JSON.stringify({ b2, a2 }));

  // (4) a dead engine: one retry, then ONE plain message with Retry
  const b3 = await engineStats();
  await sendText('v80-hang are you there');
  const hang = await watchRun(20000);
  await sleep(300);
  const a3 = await engineStats();
  // owner 2026-12-17 (6f10bb8): the live phase line is gone; while the engine
  // hangs the header shows the rotating mood, and the end message below names
  // the retry
  check('dead engine: the card shows its running status (a mood line) while the engine hangs',
    hang.lines.length >= 1 && hang.lines.some((l) => /^(Purring|Sniffing files|Chasing the bug|Meow-thinking|Kneading the code|Stalking the answer|Napping on the keyboard)/.test(l)), JSON.stringify(hang.lines));
  check('dead engine: the run ends with ONE plain message naming the engine, and Retry',
    hang.final && hang.notes.length === 1 && /^Slow engine is running but slow-model did not answer: The model timed out: nothing came for 1\.5 s \(no first token\), even after one retry\./.test(hang.notes[0])
      && hang.answer === '' && hang.text.split('did not answer').length === 2 && hang.buttons.includes('Retry'),
    JSON.stringify({ notes: hang.notes, answer: hang.answer, buttons: hang.buttons }));
  // the run's own requests carry return_progress (a loopback engine); the
  // background memory extraction after the run's done does not, and it
  // never goes out while a run is active
  const runReqs = a3.log.slice(b3.log.length).filter((r) => r.progress)
  const duringRun = a3.log.slice(b3.log.length).filter((r) => !r.progress && runReqs.length === 2 && r.at < runReqs[1].at + 1400)
  check('dead engine: exactly one retry, both requests closed by purr, no background request during the run',
    runReqs.length === 2 && a3.closedByClient - b3.closedByClient >= 2 && duringRun.length === 0, JSON.stringify({ b3: b3.log.length, a3: a3.log.slice(b3.log.length), closed: [b3.closedByClient, a3.closedByClient] }));
} catch (e) {
  check('the row 80 runtime check errored', false, String(e).slice(0, 300));
}
try { sock.close(); } catch { /* closed */ }
await finish();
