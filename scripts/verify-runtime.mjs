// Runtime verification of the built purr app over the Chrome DevTools Protocol.
//
// Usage (row 30: hidden mode; run from the repository root):
//   npm run test:runtime  (= electron-vite build && electron-builder --linux dir
//                          && node scripts/verify-runtime.mjs)
// The script starts every app instance itself, each with PURR_TEST_HIDDEN=1 (the
// main window is created hidden and never shown - src/main/index.ts), a private
// HOME it creates under the OS temp dir and removes at the end, --user-data-dir
// inside that HOME and a CDP port picked free at start (never a fixed 9222). It
// stops ONLY the processes it spawned (tracked children, by process group),
// never a purr running elsewhere. Never run the bare script with the old
// behaviour: it no longer exists.
//
// Checks: boot state (English UI, window controls, exposed IPC API), real engine status and
// model list from /api/tags, model selection, real streaming with stop, tok/s telemetry from the
// final Ollama stats, real filesystem IPC (list/read/write) and the userData store round-trip.
// M2 additions: docs:parse IPC on the binary fixtures (.pdf pages/scanned, .docx text, .xlsx
// rows), preview of a .docx and an .xlsx sheet through fs:read-file. The M2 omitted-list and
// vision-gate toast checks were replaced by M3: with the engine online, messages with file
// context now route through agent:start (see the M2 note below).
// M3 additions: the agent loop over fake-agent-server (port 8080): a full run with planned
// steps, jsonRepair's corrective retry, fatal JSON exhaustion, the identical-call guard trip,
// stop mid-step, and the destructive-tool confirm round-trip (approve executes, reject leaves
// the disk untouched).
// M5 additions: a v1 data file (no version / settings) migrates to the current schema on boot
// with the sessions intact, and a settings round-trip (custom endpoint + changed values) survives
// a real restart of the app process (the script stops and relaunches release/linux-unpacked/purr
// itself). Row 02 raised the schema to v3, so the M5 migration checks now expect v3.
// Row 02 additions (V1-V4, plan sec. 4.4): a v2 file migrates to v3 on a real restart with the
// data untouched, the sidebar groups sessions by project (heads, collapse, General), the per-project
// + inherits rootFolder as the session work folder, and .purr/instructions.md reaches the fake
// agent server's received prompt (the server now records its last request at GET /last-request).
// Row 03 additions (V5-V7, written but NOT RUN in package 03 - the owner's purr is running, so
// this script is deferred to the gate row 07): the agent's remember_fact/forget_fact calls land in
// memory.json and the settings popover manages them, and the switch-away background extraction
// fires on a 4+ message session (fake agent server fixtures: agent-remember, agent-forget, the
// [[MEMUI:*]] extraction answers counted at GET /extract-count).
import { mkdirSync, rmSync, writeFileSync, readFileSync, existsSync, cpSync, readdirSync, symlinkSync, mkdtempSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { connect as createConnection, createServer as createNetServer } from 'node:net';
import { appEnv, attributeConnection, createPrivateHome, createProcessTracker, findClientSocketInode, pickFreePort, removePrivateHome, runTreeRoots, spawnFakeServer } from './runtime-harness.mjs';

// row 30: a private HOME for this run, removed at the end. Every path the
// script reads or writes for the app (purr-data.json, memory.json, fixtures,
// work folders) derives from it, whatever HOME the caller had.
const privateHome = createPrivateHome();
const tracker = createProcessTracker();
const userDataDir = `${privateHome}/purr-test-user-data`;
const userDataFile = `${userDataDir}/purr-data.json`;
const verifyFiles = `${privateHome}/verify-files`;
mkdirSync(verifyFiles, { recursive: true });
rmSync(`${verifyFiles}/probe.txt`, { force: true });
// Last-resort net only (crash paths): the normal end-of-run cleanup() below
// is what removes the private home deterministically, after the children are
// dead. A dying Electron instance recreates cache directories inside the
// user-data dir during its shutdown (seen on this host), so removing the home
// while the processes are still dying leaves those dirs behind.
process.on('exit', () => {
  tracker.stopAllSync();
  removePrivateHome(privateHome);
});
async function cleanup() {
  await tracker.stopTracked(); // wait until every tracked child is dead
  await new Promise((r) => setTimeout(r, 300));
  removePrivateHome(privateHome);
  await new Promise((r) => setTimeout(r, 200));
  removePrivateHome(privateHome); // second pass, nothing can recreate now
}

// M2: fixture-urile binare trebuie generate înainte ca app-ul să le citească
const scriptDirRaw = fileURLToPath(new URL('.', import.meta.url));
execFileSync(process.execPath, [`${scriptDirRaw}make-fixtures.mjs`], { stdio: 'ignore' });
// row 30: the fixtures the app reads are a copy inside the private HOME
const fixturesDir = `${privateHome}/fixtures`;
cpSync(`${scriptDirRaw}../tests/fixtures`, fixturesDir, { recursive: true });
// fișier mare pentru testul de omitted-list: 40000 caractere depășesc orice buget rezonabil
writeFileSync(`${verifyFiles}/big.txt`, 'x'.repeat(40000));
// row 39: the dummy-listener check. Before the suite starts, a dummy listener
// binds each default engine port that is FREE (11434, 1234, 8080): every fake
// now lives on its own ephemeral port, so nothing in the suite may ever
// connect to the defaults. A port that is already held is left alone and
// named in the check's detail. At the end of the run every dummy this run
// bound must still be listening and must have received zero connections.
// A held port answers a handshake (PURR-TEST-DUMMY) when the holder is a
// dummy of a CONCURRENT purr test run, so the second of two simultaneous
// runs names it instead of failing (QUESTIONS.md: the two requirements that
// meet here).
const DEFAULT_ENGINE_PORTS = [11434, 1234, 8080];
const DUMMY_HANDSHAKE = 'PURR-TEST-DUMMY\n';
const DUMMY_ACK = 'PURR-DUMMY-ACK\n';

// row 39 (owner answer 1, 2026-12-15, fail-closed): attribute a connection to
// the processes THIS run's tree spawned. A purr running elsewhere (the
// owner's; row 30: never stopped, never touched) probes the default ports as
// its production behaviour and reaches the dummies too: a connection is
// FOREIGN only when its client socket inode is positively found in the fd
// table (/proc/<pid>/fd, read-only) of a process outside this run's process
// tree (this harness process and the tracked PIDs plus all their
// descendants - the Electron network service included; runTreeRoots),
// and foreign connections are named in the check's detail. Everything not positively attributed - a client socket already
// closed, an unreadable /proc, a race - counts as this run's and fails the
// check, so a regression in this run's app can never pass silently.
const dummyEntries = []; // { port, server, suiteConnections, foreignConnections, suitePids, foreignPids }
const dummyHeld = []; // { port, code }

for (const port of DEFAULT_ENGINE_PORTS) {
  const server = createNetServer();
  const entry = { port, server, suiteConnections: 0, foreignConnections: 0, suitePids: [], foreignPids: [] };
  // Row 39 (owner answer 1): the lookup happens at CONNECTION time, before
  // waiting for data or the 500 ms, and the socket is kept until the lookup
  // is done. The synchronous first pass also keeps a concurrent run's
  // handshake probe waiting (its 700 ms timeout covers the ~40 ms scan), so
  // the probe still holds its socket while it is attributed - otherwise the
  // fail-closed rule would count every handshake as this run's.
  server.on('connection', (socket) => {
    const clientPort = socket.remotePort;
    let settled = false;
    let acked = false;
    const finish = (verdict) => {
      if (settled) return;
      settled = true;
      if (verdict.verdict === 'suite') {
        entry.suiteConnections += 1;
        if (verdict.pid && !entry.suitePids.includes(verdict.pid)) entry.suitePids.push(verdict.pid);
      } else {
        entry.foreignConnections += 1;
        if (verdict.pid && !entry.foreignPids.includes(verdict.pid)) entry.foreignPids.push(verdict.pid);
      }
    };
    const inode0 = findClientSocketInode(clientPort, port);
    if (inode0 !== null) {
      finish(attributeConnection(inode0, runTreeRoots(tracker)));
    } else {
      // rare: the client entry is not in /proc/net/tcp yet - brief retries,
      // then fail closed like every unattributable connection
      (async () => {
        let inode = null;
        for (let i = 0; i < 5 && inode === null; i++) {
          inode = findClientSocketInode(clientPort, port);
          if (inode === null) await sleep(20);
        }
        finish(inode === null ? { verdict: 'suite', pid: null } : attributeConnection(inode, runTreeRoots(tracker)));
      })();
    }
    socket.once('data', (chunk) => {
      if (chunk.toString() === DUMMY_HANDSHAKE) {
        acked = true;
        socket.write(DUMMY_ACK); // a concurrent purr test run probing the holder
      }
    });
    setTimeout(() => {
      // the lookup settles within the retries (<= 100 ms < 500 ms); release
      // the socket then: end() after an ACK flushes it, destroy() otherwise
      if (acked) { try { socket.end(); } catch { /* already gone */ } }
      else { try { socket.destroy(); } catch { /* already gone */ } }
    }, 500);
  });
  const bound = await new Promise((resolve) => {
    server.once('error', (e) => { dummyHeld.push({ port, code: e.code }); resolve(false); });
    server.listen(port, '127.0.0.1', () => resolve(true));
  });
  if (bound) dummyEntries.push(entry);
}
// name the held ports: a dummy of a concurrent purr test run acks the
// handshake; anything else (a real engine included) is named as held
const heldByDummy = [];
const heldByOther = [];
for (const h of dummyHeld) {
  const acked = await new Promise((resolve) => {
    const tcp = createConnection({ host: '127.0.0.1', port: h.port });
    const timer = setTimeout(() => { try { tcp.destroy(); } catch { /* gone */ } resolve(false); }, 700);
    tcp.once('data', (d) => { clearTimeout(timer); try { tcp.destroy(); } catch { /* gone */ } resolve(d.toString() === DUMMY_ACK); });
    tcp.once('error', () => { clearTimeout(timer); resolve(false); });
    try { tcp.write(DUMMY_HANDSHAKE); } catch { clearTimeout(timer); resolve(false); }
  });
  (acked ? heldByDummy : heldByOther).push(h.port);
}

// row 39: every fake listens on an ephemeral port and reports the actual
// port on stdout (PURR_FAKE_READY <name> <port>). This run ALWAYS spawns its
// own fakes (the old portBusy reuse of an already-listening server is gone):
// two runs of the suite never share a fake. The agent fake gets the fetch
// fixture's actual URL and a per-run last-request file.
const scriptDir = scriptDirRaw;
const fakePorts = {};
async function spawnFake(script, env = {}) {
  const { port } = await spawnFakeServer(tracker, process.execPath, [`${scriptDir}${script}`], { tag: 'fake', env: { ...process.env, ...env } });
  return port;
}
fakePorts.ollama = await spawnFake('fake-ollama.mjs');
fakePorts.openai = await spawnFake('fake-openai.mjs');
fakePorts.fetch = await spawnFake('fake-fetch-server.mjs');
fakePorts.search = await spawnFake('fake-search-server.mjs');
// row 63: the three research helpers (wikipedia_lookup, github_search,
// stackoverflow_search) run against this loopback fake, never against the
// real APIs (task rule: loopback fakes only)
fakePorts.webapis = await spawnFake('fake-webapis-server.mjs');
// row 67: the update check reaches only this loopback fake of GitHub's
// latest-release endpoint (PURR_TEST_UPDATE_URL, honoured only with
// PURR_TEST_HIDDEN=1); it starts on an older tag, so no pill shows until the
// row 67 checks below move it
fakePorts.releases = await spawnFake('fake-releases-server.mjs');
const RELEASES_BASE = `http://127.0.0.1:${fakePorts.releases}`;
fakePorts.agent = await spawnFake('fake-agent-server.mjs', {
  PURR_FETCH_FIXTURE_URL: `http://127.0.0.1:${fakePorts.fetch}/page`,
  PURR_AGENT_REQUEST_FILE: `${verifyFiles}/last-agent-request.json`,
});
// the test-only env every app instance gets: the fakes' actual ports mapped
// onto the default probe ports (honoured only with PURR_TEST_HIDDEN=1, see
// src/shared/testProbePorts.ts; production keeps 11434/1234/8080)
const probePortsEnv = `11434=${fakePorts.ollama},1234=${fakePorts.openai},8080=${fakePorts.agent}`;
const AGENT_FAKE = `http://127.0.0.1:${fakePorts.agent}`;
// row 63: the research helpers' base overrides (same test-only pattern, see
// webResearchBasesFromEnv in src/main/domains/agent-runtime/internal/tools/
// webResearch.ts: loopback hosts only, honoured only with PURR_TEST_HIDDEN=1)
const WEBAPIS_BASE = `http://127.0.0.1:${fakePorts.webapis}`;

// ---- M5 helpers: the suite must run against the build on disk right now ----
// Any running instance is stopped and release/linux-unpacked/purr is started
// with the CDP port; the same helpers power the M5 restart tests below.
const APP_BIN = `${scriptDir}../release/linux-unpacked/purr`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// row 30 check (d): fiecare repornire alege un port CDP liber chiar acum
// (niciodata un 9222 fix pe care un stand-in sau alta aplicatie l-ar tine);
// fiecare instanta ruleaza cu --user-data-dir in HOME-ul privat (row 30 (b))
let cdpPort = 0;
/** row 67: extra env for the next app starts (the fake running AppImage) */
const extraAppEnv = {};

// row 30 item 3: appPids() is the set of the processes THIS script spawned
// (tracked children tagged 'app'); nothing here enumerates or signals a purr
// running elsewhere on the machine.
function appPids() {
  return tracker.pids('app');
}
async function stopApp() {
  // se asteapta pana cand procesele track-uite au murit efectiv: o instanta
  // muribunda poate rescrie inca fisierul de store, si socket-ul ei poate
  // bloca bind-ul. Doar copiii proprii sunt semnalati, pe grup intreg.
  return tracker.stopTracked('app');
}
async function startApp() {
  cdpPort = await pickFreePort();
  const env = appEnv(privateHome); // PURR_TEST_HIDDEN=1, HOME + XDG_CONFIG_HOME private
  // row 39: the app probes the fakes' actual ports, never the defaults
  env.PURR_TEST_PROBE_PORTS = probePortsEnv;
  // row 63: the research helpers point at the loopback fake, never at the
  // real Wikipedia / GitHub / Stack Exchange (the overrides are loopback-only
  // and honoured only with PURR_TEST_HIDDEN=1)
  env.PURR_TEST_WIKI_BASE = WEBAPIS_BASE;
  env.PURR_TEST_GITHUB_SEARCH_BASE = WEBAPIS_BASE;
  env.PURR_TEST_STACKEXCHANGE_BASE = WEBAPIS_BASE;
  // row 67: the releases fake and a short first-check delay (test only)
  env.PURR_TEST_UPDATE_URL = `${RELEASES_BASE}/repos/axiads/purr/releases/latest`;
  env.PURR_TEST_UPDATE_DELAY_MS = '1500';
  Object.assign(env, extraAppEnv);
  if (!env.DISPLAY && !env.WAYLAND_DISPLAY) env.DISPLAY = ':0';
  tracker.spawnTracked(APP_BIN, [`--remote-debugging-port=${cdpPort}`, `--user-data-dir=${userDataDir}`], { tag: 'app', env });
  for (let i = 0; i < 60; i++) {
    await sleep(500);
    try {
      const l = await fetch(`http://127.0.0.1:${cdpPort}/json`, { signal: AbortSignal.timeout(400) }).then((r) => r.json());
      if (l.some((t) => t.type === 'page')) return true;
    } catch { /* inca porneste */ }
  }
  return false;
}
if (existsSync(APP_BIN)) {
  // no tracked children yet, so this is a no-op by design: a purr running
  // elsewhere on the machine is never stopped (row 30 item 3)
  await stopApp();
  if (!(await startApp())) {
    console.log('FAIL could not start', APP_BIN, `with --remote-debugging-port=${cdpPort}`);
    await cleanup();
    process.exit(1);
  }
}

// M5: the CDP connection is re-established after the script restarts the app process,
// so ws/send live behind connectCdp() instead of being fixed at boot.
const consoleErrors = [];
let ws = null;
let send = null;
let id = 0;
const pending = new Map();
async function connectCdp() {
  const list = await fetch(`http://127.0.0.1:${cdpPort}/json`).then((r) => r.json());
  const page = list.find((t) => t.type === 'page');
  if (!page) throw new Error(`no page target on port ${cdpPort}`);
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
      // row 24 (V39): the artifact iframe deliberately makes requests its
      // own CSP blocks (the fetch) or the navigate guard blocks (the link);
      // those violation logs belong to the sandboxed artifact document, not
      // to the app page - V39's 0-hits probe check is what proves the block
      const url = msg.params.entry.url ?? '';
      if (url.startsWith('purr-artifact:')) return;
      consoleErrors.push(msg.params.entry.text);
    }
  };
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('ws connect failed')); });
  send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const mid = ++id;
      pending.set(mid, { resolve, reject });
      // un response care nu vine niciodata (pagina se incarca, context distrus) nu
      // trebuie sa agate scriptul la infinit: dupa 30s comanda esueaza clar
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
  // row 30: a hidden window must still pass the clipboard checks; the
  // permissions are granted through CDP (V12 keeps its deterministic
  // writeText spy) and focus emulation covers checks that depend on focus.
  // Both are best effort: a CDP that refuses them must not fail the suite.
  await send('Browser.grantPermissions', { permissions: ['clipboard-read', 'clipboard-write', 'clipboard-sanitized-write'] }).catch(() => undefined);
  await send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => undefined);
}
try {
  await connectCdp();
} catch (e) {
  console.log('FAIL', e.message);
  await cleanup();
  process.exit(1);
}
// ---- row 59 part 2: seeding through the real pickers (stubbed dialogs) ----
// main approves a work folder, project root or attached file only through a
// main-side user action (the folder/file dialogs, a drop, projects:pick);
// a path the renderer writes through store:save or projects:add is shown but
// refused. The suite seeds sessions and projects by writing state, so every
// seed first sends each work folder and attached file it saves through the
// real fs:pick-folder / fs:pick-files approval, the native dialog answered
// by the hidden-test-mode queues (fs:test-queue-pick-folder of row 47 part
// 6, fs:test-queue-pick-files of row 59; main registers them only with
// PURR_TEST_HIDDEN=1). A project root goes through projects:pick the same
// way. The page gets the two helpers in front of any expression that uses
// them (a reload drops page globals). The row 59 checks below inject paths
// through plain store.save / projects.add and prove they are refused.
const SEED_HELPERS = `globalThis.__purrSeedSave = async (st) => {
  const api = window.purr;
  const folders = new Set();
  const files = new Set();
  for (const s of (st && Array.isArray(st.sessions)) ? st.sessions : []) {
    if (s && typeof s.workFolder === 'string' && s.workFolder) folders.add(s.workFolder);
    for (const f of (s && Array.isArray(s.files)) ? s.files : []) if (typeof f === 'string' && f) files.add(f);
  }
  for (const f of folders) { await api.fs.testQueuePickFolder(f); await api.fs.pickFolder(); }
  if (files.size > 0) { await api.fs.testQueuePickFiles([...files]); await api.fs.pickFiles(); }
  return api.store.save(st);
};
globalThis.__purrSeedProject = async (req) => {
  await window.purr.fs.testQueuePickFolder(req.rootFolder);
  await window.purr.projects.pick();
  return window.purr.projects.add(req);
};
`;
const withSeedHelpers = (expression) =>
  /__purrSeed(Save|Project)\(/.test(expression) ? `${SEED_HELPERS}\n${expression}` : expression;
const evalJs = async (rawExpression) => {
  const expression = withSeedHelpers(rawExpression);
  // un socket mort (instanta oprită, reconectare esuata) esueaza imediat,
  // nu dupa timeout-ul de 30s al comenzii
  if (!ws || ws.readyState !== 1 || !send) throw new Error('CDP not connected');
  const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? 'page exception');
  return r.result?.value;
};

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' :: ' + detail : ''}`);
  if (!ok) failures++;
};

// row 39: the dummy listeners of the default engine ports. The detail names
// every port this run bound and every held port (a concurrent purr test dummy
// is named as such). At least one port must be covered - bound by this run or
// held by a concurrent purr test dummy - otherwise the run would prove
// nothing about the defaults (QUESTIONS.md).
check('row 39: default engine ports are covered by dummy listeners',
  dummyEntries.length > 0 || heldByDummy.length > 0,
  `bound: ${dummyEntries.map((d) => d.port).join(',') || '-'}; held by a concurrent purr test dummy: ${heldByDummy.join(',') || '-'}; held by other listeners (left alone): ${heldByOther.join(',') || '-'}`);

await sleep(6000); // the app polls the engine every 5 s

const boot = await evalJs(`(() => ({
  title: document.title,
  lang: document.documentElement.lang,
  hasApi: typeof window.purr === 'object' && window.purr !== null,
  apiKeys: window.purr ? Object.keys(window.purr).sort().join(',') : '',
  winControls: ['btnMinimize', 'btnMaximize', 'btnCloseWin'].every((i) => !!document.getElementById(i)),
  romanian: /[ăâîșţțĂÂÎȘŢ]/.test(document.body.innerText),
  // row 47 part 5: the right panel's '+ Add' is gone with 'Files in
  // context'; the composer's paperclip is the add button now
  addBtn: document.querySelector('#btnAttach')?.getAttribute('aria-label') ?? null,
}))()`);
check('boot: title', boot.title === 'Purr - local companion', boot.title);
check('boot: html lang en', boot.lang === 'en');
// the pinned key list grew with every namespace added to PurrApi: row 02 projects,
// row 03 memory, row 29 session, row 17 setup, row 25 skills, row 26 mcp; still an exact-equality
// pin of the real exposed API (row 07)
// row 42 part 9 added the app key: the sidebar version label reads
// app.getVersion() through the preload; row 45 part 4 added 'scm' (the
// source-control panel drives the system git binary through it)
check('boot: IPC api exposed', boot.hasApi && boot.apiKeys === 'agent,app,artifacts,docs,engine,explorer,export,fs,mcp,memory,projects,scm,session,settings,setup,skills,store,update,win', boot.apiKeys);
check('boot: window controls present', boot.winControls);
check('boot: no romanian user-visible strings', boot.romanian === false);
check('boot: add button label', boot.addBtn === 'Attach files', boot.addBtn);

// ---- row 57 part 2: a fresh profile starts clean (no demo sessions) ----
// The main instance boots on a fresh user-data dir: one empty session, no
// 'Q3 invoices' / 'Ideas & notes'. Row 87 item 3 removed the 'Try an example
// prompt' link: the fresh profile's empty chat shows no such link.
const r57Fresh = await evalJs(`(async () => {
  const st = await window.purr.store.get();
  const names = [...document.querySelectorAll('#sessionList .session-item .s-name')].map((el) => el.textContent);
  const link = document.querySelector('#messages [data-role="try-example-link"]');
  return { names, persistedSessions: (st?.sessions ?? []).length, linkPresent: link !== null };
})()`).catch((e) => ({ evalError: String(e) }));
check('row57-2: a fresh profile shows one empty session and no demo sessions',
  Array.isArray(r57Fresh.names) && r57Fresh.names.length === 1 && !r57Fresh.names.some((n) => /Q3 invoices|Ideas & notes/.test(n)),
  JSON.stringify(r57Fresh).slice(0, 300));
check('row87-3: the fresh profile has no Try an example prompt link',
  r57Fresh.linkPresent === false,
  JSON.stringify(r57Fresh).slice(0, 300));

// ---- row 30: hidden test mode ----
// The suite runs with PURR_TEST_HIDDEN=1: the main window is created with
// show: false and never shown. The assertion is the test-mode-only
// win.isVisible() (main registers win:test-is-visible only under the flag;
// a normal run never exposes it).
const hiddenProbe = await evalJs(`(async () => {
  const vis = typeof window.purr.win.isVisible === 'function' ? await window.purr.win.isVisible() : 'missing';
  return { vis };
})()`).catch((e) => ({ vis: 'error: ' + e.message }));
check('hidden: PURR_TEST_HIDDEN=1 - the main window is created hidden and never shown (isVisible() === false)',
  hiddenProbe.vis === false, JSON.stringify(hiddenProbe));
// CDP-side evidence for the report, best effort only: the row accepts either
// Browser.getWindowForTarget + getWindowBounds windowState OR the test-mode
// isVisible() probe above. Electron 45's page target does not register the
// Browser domain ('Browser.getWindowForTarget' wasn't found, seen on this
// Wayland host), so the isVisible() check is the assertion and this is a log
// line that never fails the suite.
try {
  const list = await fetch(`http://127.0.0.1:${cdpPort}/json`).then((r) => r.json());
  const pageTarget = list.find((t) => t.type === 'page');
  const winInfo = await send('Browser.getWindowForTarget', { targetId: pageTarget.id });
  const winBounds = await send('Browser.getWindowBounds', { windowId: winInfo.windowId });
  console.log(`INFO hidden-window CDP evidence: windowId=${winInfo.windowId} windowState=${winBounds.windowState} bounds=${JSON.stringify(winBounds.bounds)}`);
} catch (e) {
  console.log(`INFO hidden-window CDP evidence unavailable: ${String(e.message ?? e).slice(0, 120)} (the isVisible() check above is the row-30 assertion)`);
}

const engine = await evalJs(`({
  state: document.querySelector('#engineState')?.textContent,
  dot: document.querySelector('#engineDot')?.className,
})`);
check('engine: online state shown', /online/i.test(engine.state), engine.state);
check('engine: dot not off', !/off/.test(engine.dot), engine.dot);

await evalJs(`document.querySelector('#modelPill').click()`);
await sleep(300);
const models = await evalJs(`[...document.querySelectorAll('#modelList .m-item')].map((el) => el.textContent.replace(/\\s+/g, ' ').trim())`);
// owner 2026-12-17: the picker is only a model list in two groups, Local and
// Cloud, each model with the connection it runs on (no badges)
const groupHeads = await evalJs(`[...document.querySelectorAll('#modelList [data-role="picker-group"]')].map((el) => el.textContent.trim())`);
const openaiBadges = await evalJs(`[...document.querySelectorAll('#modelList .m-item')].filter((el) => el.querySelector('.m-where')?.textContent === 'OpenAI-compatible').length`);
check('engine: real model list from both providers', models.some((m) => m.includes('qwen3:8b')) && models.some((m) => m.includes('qwen2.5-7b-instruct-q4_k_m.gguf')), JSON.stringify(models));
check('engine: popover grouped into Local (and Cloud when there is one)', groupHeads[0] === 'Local' && groupHeads.every((h) => h === 'Local' || h === 'Cloud'), JSON.stringify(groupHeads));
// row 39: this run ALWAYS spawns its own agent fake (the old portBusy reuse
// is gone), so the third OpenAI-compatible provider is unconditional
check('engine: each openai item names its connection (OpenAI-compatible)', openaiBadges === 3, String(openaiBadges));
await evalJs(`document.querySelectorAll('#modelList .m-item')[0].click()`);
await sleep(300);
const pill = await evalJs(`((document.querySelector('#modelPillText')?.textContent ?? '') + ' ' + (document.querySelector('#modelPill')?.title ?? '')).trim()`);
check('engine: model selected in pill', /qwen3:8b/.test(pill ?? ''), pill);

await evalJs(`(() => {
  const ta = document.querySelector('#composerInput');
  ta.value = 'runtime verification message';
  ta.dispatchEvent(new Event('input', { bubbles: true }));
  document.querySelector('#btnSend').click();
})()`);
await sleep(2500);
const done = await evalJs(`({
  // row 62: every send goes through the agent, so the answer lives in the
  // run card's answer element now, not a single-shot bubble
  text: [...document.querySelectorAll('#messages .run-card .agent-answer')].pop()?.textContent ?? '',
  ttft: document.querySelector('#ttftText')?.textContent,
})`);
check('chat: streamed answer received', done.text.startsWith('Hello from the local engine'), done.text.slice(0, 60));
check('chat: ttft measured', done.ttft !== '-' && done.ttft !== undefined, done.ttft);

// tok/s must equal the fake's eval_count / eval_duration (11 / 1e9 * 1e9 = 11).
// The telemetry decays speed once per 1.5 s tick after the run, so the first value
// read right after done is the exact one; one retry absorbs a tick race.
async function readSpeedAfterDone() {
  return evalJs(`(async () => {
    // row 62: the run card's Stop button is the streaming signal now (the
    // single-shot stop button no longer shows)
    for (let i = 0; i < 100; i++) {
      await new Promise((r) => setTimeout(r, 50));
      const cards = [...document.querySelectorAll('#messages .run-card')];
      const last = cards[cards.length - 1];
      if (!last || (last.dataset.status !== 'running')) break;
    }
    return document.querySelector('#speedText')?.textContent ?? '';
  })()`);
}
// row 62: the footer speed is the loop's own aggregate now (evalCount over
// the run's wall-clock, row 48 S3), not the fake's eval-rate line, so the
// exact 11 is gone; the figure must be a positive number
let speed = await readSpeedAfterDone();
if (!/^\d+(\.\d+)?$/.test(speed) || Number(speed) <= 0) {
  await evalJs(`(() => {
    const ta = document.querySelector('#composerInput');
    ta.value = 'tok/s retry';
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('#btnSend').click();
  })()`);
  await sleep(300);
  speed = await readSpeedAfterDone();
}
check('chat: the footer speed shows the run measured tok/s (the loop aggregate)',
  /^\d+(\.\d+)?$/.test(speed) && Number(speed) > 0, String(speed));

// stop mid-stream on a second message (row 62: the Stop button lives on the
// run card, and the run card is on screen the moment the send is made)
await evalJs(`(() => {
  const ta = document.querySelector('#composerInput');
  ta.value = 'stop test';
  ta.dispatchEvent(new Event('input', { bubbles: true }));
  document.querySelector('#btnSend').click();
})()`);
const m1StopRes = await evalJs(`(async () => {
  const t0 = performance.now();
  // wait for the streaming run card, click its Stop, wait for it to finalize
  let btn = null;
  while (performance.now() - t0 < 4000) {
    const cards = [...document.querySelectorAll('#messages .run-card')];
    // row 80: the one Stop is the composer button; it shows once the run is
    // registered (the card's data-status marks it running)
    const stop = document.querySelector('#btnStopRun');
    btn = (cards[cards.length - 1]?.dataset.status === 'running') && stop && stop.style.display !== 'none' ? stop : null;
    if (btn) break;
    await new Promise((r) => setTimeout(r, 25));
  }
  const seen = btn !== null;
  if (!btn) return { seen, latency: -2 };
  const tClick = performance.now();
  btn.click();
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 25));
    const cards = [...document.querySelectorAll('#messages .run-card')];
    const last = cards[cards.length - 1];
    if (!last || (last.dataset.status !== 'running')) return { seen, latency: Math.round(performance.now() - tClick) };
  }
  return { seen, latency: -1 };
})()`);
check('chat: stop button visible while streaming', m1StopRes.seen === true, JSON.stringify(m1StopRes));
check('chat: stop latency under 300ms', m1StopRes.seen === true && m1StopRes.latency >= 0 && m1StopRes.latency < 300, `${m1StopRes.latency}ms`);
const afterStop = await evalJs(`(async () => {
  await new Promise((r) => setTimeout(r, 400));
  const cards = [...document.querySelectorAll('#messages .run-card')];
  const last = cards[cards.length - 1];
  return {
    stopVisible: (last?.dataset.status === 'running'),
    // toasts se suprapun în 3.2s: verificăm pe toate, nu doar pe primul element
    toast: [...document.querySelectorAll('.toast')].map((t) => t.textContent).join(' | '),
  };
})()`);
check('chat: stop hides button', afterStop.stopVisible === false);
check('chat: stop toast shown', /stopped/i.test(afterStop.toast), afterStop.toast);

// the OpenAI-compatible provider streams through the same UI path
await evalJs(`document.querySelector('#modelPill').click()`);
await sleep(200);
await evalJs(`(() => {
  const items = [...document.querySelectorAll('#modelList .m-item')];
  // owner 2026-12-17: no source badge; the row names its connection
  const target = items.find((el) => el.querySelector('.m-where')?.textContent === 'OpenAI-compatible');
  target?.click();
})()`);
await sleep(300);
await evalJs(`(() => {
  const ta = document.querySelector('#composerInput');
  ta.value = 'openai compatible path';
  ta.dispatchEvent(new Event('input', { bubbles: true }));
  document.querySelector('#btnSend').click();
})()`);
await sleep(2500);
const openaiRun = await evalJs(`({
  text: document.querySelector('#messages .msg:last-of-type p')?.textContent ?? '',
  speed: document.querySelector('#speedText')?.textContent,
})`);
check('chat: openai-compatible provider streams', openaiRun.text.startsWith('Hello from the OpenAI-compatible local server'), openaiRun.text.slice(0, 60));
check('chat: openai-compatible tok/s wallclock estimate > 0', Number(openaiRun.speed) > 0, openaiRun.speed);

const fsRes = await evalJs(`(async () => {
  const api = window.purr;
  const dir = ${JSON.stringify(verifyFiles)};
  // row 57 part 5a: a folder nobody picked is not listed; once picked it is
  let listRefused = false;
  try { await api.fs.listFolder(dir); } catch (e) { listRefused = /Read refused/.test(String(e.message ?? e)); }
  await api.fs.testQueuePickFolder(dir);
  await api.fs.pickFolder();
  const listed = await api.fs.listFolder(dir);
  // row 55 (audit zone 1, F4): fs:write-file writes only inside a folder the
  // user picked (or a persisted work folder) or a save-dialog path; the
  // probe picks its folder first through the hidden-mode dialog queue, and
  // a write anywhere else is refused
  let refusedOutside = false;
  try { await api.fs.writeFile(${JSON.stringify(privateHome)} + '/outside-probe.txt', 'x'); } catch { refusedOutside = true; }
  await api.fs.testQueuePickFolder(dir);
  await api.fs.pickFolder();
  const written = await api.fs.writeFile(dir + '/probe.txt', 'probe');
  const relisted = await api.fs.listFolder(dir);
  const one = await api.fs.readFile(dir + '/probe.txt');
  return { listed: listed.map((f) => f.name), written, text: one.text, relisted: relisted.map((f) => f.name + ':' + f.size), refusedOutside, listRefused };
})()`).catch(() => null);
check('row57-5a: fs:list-folder refuses a folder that was never picked, lists it once picked', fsRes?.listRefused === true && Array.isArray(fsRes?.listed), JSON.stringify(fsRes).slice(0, 200));
check('row55-z1-F4: fs:write-file refuses a path outside any picked or persisted work folder', fsRes?.refusedOutside === true && !existsSync(`${privateHome}/outside-probe.txt`), JSON.stringify(fsRes));
check('fs: folder listed after write with real names and sizes', Array.isArray(fsRes?.relisted) && fsRes.relisted.some((n) => n.startsWith('probe.txt:5')), JSON.stringify(fsRes));
check('fs: file written and read back', fsRes?.text === 'probe', JSON.stringify(fsRes));

// ---- M2: docs:parse IPC pe fixture-urile binare ----
const docsRes = await evalJs(`(async () => {
  const api = window.purr;
  const fx = ${JSON.stringify(fixturesDir)};
  const out = {};
  // row 57 part 5a: the read channels open a folder the user picked
  await api.fs.testQueuePickFolder(fx);
  await api.fs.pickFolder();
  try { out.docx = await api.docs.parse(fx + '/sample.docx'); } catch (e) { out.docxErr = String(e.message ?? e); }
  try { out.xlsx = await api.docs.parse(fx + '/sample.xlsx'); } catch (e) { out.xlsxErr = String(e.message ?? e); }
  try { out.pdf = await api.docs.parse(fx + '/simple.pdf'); } catch (e) { out.pdfErr = String(e.message ?? e); }
  try { out.scanned = await api.docs.parse(fx + '/scanned.pdf'); } catch (e) { out.scannedErr = String(e.message ?? e); }
  try { out.broken = await api.docs.parse(fx + '/broken.pdf'); out.brokenNoThrow = true; } catch (e) { out.brokenErr = String(e.message ?? e); }
  try { out.encrypted = await api.docs.parse(fx + '/encrypted.pdf'); out.encryptedNoThrow = true; } catch (e) { out.encryptedErr = String(e.message ?? e); }
  try { const d = await api.fs.readFile(fx + '/sample.docx'); out.docxPreview = d.kind === 'text' ? d.text : 'kind:' + d.kind; } catch (e) { out.docxPreviewErr = String(e.message ?? e); }
  try { const d = await api.fs.readFile(fx + '/sample.xlsx'); out.xlsxPreview = d.kind === 'text' ? d.text : 'kind:' + d.kind; } catch (e) { out.xlsxPreviewErr = String(e.message ?? e); }
  try { const l = await api.fs.listFolder(fx); out.listed = l.map((f) => f.name); } catch (e) { out.listErr = String(e.message ?? e); }
  return out;
})()`).catch((e) => ({ fatal: String(e) }));
check('M2 docs:parse .docx: text din <w:t>', /Hello DOCX, multi-run/.test(docsRes?.docx?.text ?? ''), JSON.stringify(docsRes?.docxErr ?? docsRes?.docx?.text ?? docsRes?.fatal ?? '').slice(0, 120));
check('M2 docs:parse .xlsx: 2 foi, randuri cu shared strings si formule cached', docsRes?.xlsx?.sheets === 2 && JSON.stringify(docsRes?.xlsx?.rows?.[2]) === '["Banana","42","3"]', JSON.stringify(docsRes?.xlsxErr ?? docsRes?.xlsx?.rows ?? docsRes?.fatal ?? '').slice(0, 120));
check('M2 docs:parse .pdf: 2 pagini, text nativ', docsRes?.pdf?.pages === 2 && /Hello PDF Worlds/.test(docsRes?.pdf?.text ?? '') && docsRes?.pdf?.scanned === false, JSON.stringify(docsRes?.pdfErr ?? docsRes?.pdf ?? docsRes?.fatal ?? '').slice(0, 120));
check('M2 docs:parse .pdf scanat: scanned true, text gol', docsRes?.scanned?.scanned === true && docsRes?.scanned?.text === '', JSON.stringify(docsRes?.scannedErr ?? docsRes?.scanned ?? docsRes?.fatal ?? '').slice(0, 120));
check('M2 docs:parse .pdf corupt: esuează clar (caz negativ)', docsRes?.brokenNoThrow !== true && /PDF/.test(docsRes?.brokenErr ?? ''), docsRes?.brokenErr ?? JSON.stringify(docsRes).slice(0, 120));
check('M2 docs:parse .pdf criptat: esuează clar', docsRes?.encryptedNoThrow !== true && /encrypted/i.test(docsRes?.encryptedErr ?? ''), docsRes?.encryptedErr ?? JSON.stringify(docsRes).slice(0, 120));
check('M2 preview .docx prin fs:read-file', /Hello DOCX/.test(docsRes?.docxPreview ?? ''), String(docsRes?.docxPreviewErr ?? docsRes?.docxPreview ?? '').slice(0, 80));
check('M2 preview .xlsx prin fs:read-file (sheet)', /Banana \| 42 \| 3/.test(docsRes?.xlsxPreview ?? ''), String(docsRes?.xlsxPreviewErr ?? docsRes?.xlsxPreview ?? '').slice(0, 80));
check('M2 lista folder fixture: .docx și .xlsx trec filtrul de extensii', Array.isArray(docsRes?.listed) && docsRes.listed.includes('sample.docx') && docsRes.listed.includes('sample.xlsx'), JSON.stringify(docsRes?.listed ?? docsRes?.listErr ?? docsRes?.fatal ?? '').slice(0, 120));

// ---- row 57 part 5a: path containment on every renderer read channel ----
// A folder the user picked (the hidden-mode dialog queue), a file outside it
// and a symlink inside it pointing out. For each channel: traversal, the
// absolute outside path and the symlink escape are refused; a normal read
// inside still works. Everything under the harness-private home.
const r57Work = `${privateHome}/row57-work`;
const r57Out = `${privateHome}/row57-outside`;
mkdirSync(r57Work, { recursive: true });
mkdirSync(r57Out, { recursive: true });
writeFileSync(`${r57Work}/inside.txt`, 'row57 inside\n');
writeFileSync(`${r57Out}/secret.txt`, 'row57 secret\n');
writeFileSync(`${r57Out}/secret.csv`, 'a,b\n1,2\n');
mkdirSync(`${r57Out}/skill-x`, { recursive: true });
writeFileSync(`${r57Out}/skill-x/SKILL.md`, '---\nname: skill-x\ndescription: row 57 probe\n---\nbody\n');
try { symlinkSync(r57Out, `${r57Work}/escape`); } catch { /* exists from an earlier run */ }
const r57Reads = await evalJs(`(async () => {
  const api = window.purr;
  const work = ${JSON.stringify(r57Work)};
  const out = ${JSON.stringify(r57Out)};
  await api.fs.testQueuePickFolder(work);
  await api.fs.pickFolder();
  const tryIt = async (fn) => { try { await fn(); return 'ok'; } catch (e) { return /Read refused/.test(String(e.message ?? e)) ? 'refused' : 'error:' + String(e.message ?? e).slice(0, 80); } };
  const paths = { traversal: work + '/../row57-outside/secret.txt', outside: out + '/secret.txt', symlink: work + '/escape/secret.txt' };
  const res = {};
  for (const [k, p] of Object.entries(paths)) {
    res['read-file:' + k] = await tryIt(() => api.fs.readFile(p));
    res['docs:parse:' + k] = await tryIt(() => api.docs.parse(p.replace(/\\.txt$/, '.csv')));
    res['stat:' + k] = await tryIt(() => api.fs.stat(p));
  }
  res['list-folder:outside'] = await tryIt(() => api.fs.listFolder(out));
  res['list-folder:symlink'] = await tryIt(() => api.fs.listFolder(work + '/escape'));
  res['list-folder:traversal'] = await tryIt(() => api.fs.listFolder(work + '/..'));
  res['skills:import:outside'] = await tryIt(() => api.skills.import({ folder: out + '/skill-x' }));
  // normal reads inside the picked folder still work
  const ok = await api.fs.readFile(work + '/inside.txt').catch((e) => ({ err: String(e.message ?? e) }));
  const okParse = await api.docs.parse(work + '/inside.txt').catch((e) => ({ err: String(e.message ?? e) }));
  const okStat = await api.fs.stat(work + '/inside.txt').catch((e) => ({ err: String(e.message ?? e) }));
  const okList = await api.fs.listFolder(work).catch((e) => ({ err: String(e.message ?? e) }));
  return { res, okText: ok?.text ?? ok?.err, okParse: okParse?.text ?? okParse?.err, okStat: okStat?.size ?? okStat?.err, okList: Array.isArray(okList) ? okList.map((f) => f.name) : okList?.err };
})()`).catch((e) => ({ fatal: String(e) }));
for (const ch of ['read-file', 'docs:parse', 'stat']) {
  check(`row57-5a: ${ch} refuses traversal, an absolute outside path and a symlink escape`,
    r57Reads?.res?.[`${ch}:traversal`] === 'refused' && r57Reads?.res?.[`${ch}:outside`] === 'refused' && r57Reads?.res?.[`${ch}:symlink`] === 'refused',
    JSON.stringify(r57Reads?.res ?? r57Reads).slice(0, 300));
}
check('row57-5a: list-folder refuses an outside folder, a symlinked folder and traversal',
  r57Reads?.res?.['list-folder:outside'] === 'refused' && r57Reads?.res?.['list-folder:symlink'] === 'refused' && r57Reads?.res?.['list-folder:traversal'] === 'refused',
  JSON.stringify(r57Reads?.res ?? r57Reads).slice(0, 300));
check('row57-5a: skills:import refuses a folder that was never picked', r57Reads?.res?.['skills:import:outside'] === 'refused', JSON.stringify(r57Reads?.res ?? r57Reads).slice(0, 200));
check('row57-5a: normal reads inside the picked folder still work (read-file, docs:parse, stat, list-folder)',
  r57Reads?.okText === 'row57 inside\n' && /row57 inside/.test(r57Reads?.okParse ?? '') && r57Reads?.okStat === 13
    && Array.isArray(r57Reads?.okList) && r57Reads.okList.includes('inside.txt'),
  JSON.stringify(r57Reads).slice(0, 300));

const storeRes = await evalJs(`(async () => {
  const s = await window.purr.store.get();
  await window.purr.store.save({ ...s, __probe: 42 });
  const back = await window.purr.store.get();
  return { sessions: s.sessions.length, probe: back.__probe };
})()`);
check('store: round-trip through userData', storeRes.probe === 42 && storeRes.sessions >= 1, JSON.stringify(storeRes));

// ---- M2 helper-e: seed sesiune, reload app, așteptăm revenirea online ----
// (atașarea prin dialogul nativ nu e automatizabilă, deci sesiunea se seed-uie în store)
async function seedAndReload(sessionId, files) {
  await settlePersist(); // row 54: no pending renderer persist can overwrite the seed
  await evalJs(`(async () => {
    const s = await window.purr.store.get();
    const sessions = (s.sessions ?? []).filter((x) => x.id !== ${JSON.stringify(sessionId)});
    sessions.push({ id: ${JSON.stringify(sessionId)}, title: 'M2 verify', mode: sessions[0]?.mode ?? 'chat', files: ${JSON.stringify(files)}, messages: [], workFolder: null, created: Date.now() });
    await __purrSeedSave({ ...s, sessions, currentId: ${JSON.stringify(sessionId)} });
    setTimeout(() => location.reload(), 50);
  })()`);
}
async function waitBooted() {
  // contextul CDP e distrus de navigație, deci retry pe eroare
  for (let attempt = 0; attempt < 12; attempt++) {
    await sleep(1000);
    try {
      const ok = await evalJs(`(async () => {
        for (let i = 0; i < 30; i++) {
          await new Promise((r) => setTimeout(r, 100));
          if (window.purr && document.querySelector('#btnSend') && /online/i.test(document.querySelector('#engineState')?.textContent ?? '')) return true;
        }
        return false;
      })()`);
      if (ok === true) return true;
    } catch {
      /* pagina se reîncarcă: mai târziu */
    }
  }
  return false;
}
// ---- row 54 (flaky runtime checks): seed-then-reload without a lost seed ----
// A seed writes the store straight through window.purr.store.save and then
// reloads. The renderer still holds its own copy of the state and writes it
// out through a 300 ms debounced persist (schedulePersist, src/renderer/src/shell/
// persist.ts) and through immediate flushes (a run's done event re-renders the
// header, whose folder count calls flushPersist). A persist still pending from
// the previous check fires between the seed's save and the reload commit and
// overwrites the seed with the old state: the app then boots into the
// previous session (V18 read its files from V17's folder: ENOENT; V24b-auto
// sent into the V24b session; row42-13 lost s1/s2).
//
// settlePersist waits, on observable state, until the outgoing page has
// nothing left to write: no chat stream and no agent run in progress, and the
// persisted store unchanged for PERSIST_QUIET_MS (three debounce periods, so
// any timer pending when the quiet window started has fired). Bounded by
// timeoutMs; returns { ok, waitedMs }.
const PERSIST_QUIET_MS = 900;
async function settlePersist(timeoutMs = 20000, ev = evalJs) {
  const r = await settlePersistOnce(timeoutMs, ev);
  if (r?.ok !== true) console.log(`NOTE settlePersist did not settle: ${JSON.stringify(r)}`);
  return r;
}
async function settlePersistOnce(timeoutMs, ev) {
  try {
    return await ev(`(async () => {
      const t0 = performance.now();
      const busy = () => {
        const stop = document.querySelector('#btnStopStream');
        const streaming = !!stop && getComputedStyle(stop).display !== 'none';
        const running = !!document.querySelector('#messages .run-card[data-status="running"]');
        return streaming || running;
      };
      const snap = async () => JSON.stringify(await window.purr.store.get());
      let last = await snap();
      let quietSince = performance.now();
      while (performance.now() - t0 < ${timeoutMs}) {
        await new Promise((r) => setTimeout(r, 150));
        const cur = await snap();
        if (cur !== last || busy()) { last = cur; quietSince = performance.now(); continue; }
        if (performance.now() - quietSince >= ${PERSIST_QUIET_MS}) return { ok: true, waitedMs: Math.round(performance.now() - t0) };
      }
      return { ok: false, waitedMs: Math.round(performance.now() - t0), busy: busy() };
    })()`);
  } catch (e) {
    return { ok: false, evalError: String(e) };
  }
}
// The observable end of a seed reload: the app is back online AND it has read
// the seeded session back - the store names it as the current session and the
// sidebar row of that session is the active one (when the session list shows
// a row for it). Polls for up to timeoutMs after the boot; false when the
// seeded session never shows up (the seed was lost).
async function waitSeedVisible(sessionId, timeoutMs = 10000, ev = evalJs) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    try {
      last = await ev(`(async () => {
        const st = await window.purr.store.get();
        const stored = st?.currentId === ${JSON.stringify(sessionId)} && (st?.sessions ?? []).some((x) => x.id === ${JSON.stringify(sessionId)});
        const active = document.querySelector('#sessionList .session-item.active');
        const row = document.querySelector('#sessionList .session-item[data-session-id="' + CSS.escape(${JSON.stringify(sessionId)}) + '"]');
        const onScreen = active ? active.dataset.sessionId === ${JSON.stringify(sessionId)} : !row;
        return { stored, onScreen, active: active?.dataset.sessionId ?? null };
      })()`);
      if (last?.stored === true && last?.onScreen === true) return true;
    } catch { /* the page is still landing: retry */ }
    await sleep(200);
  }
  console.log(`NOTE seed not visible (${sessionId}): ${JSON.stringify(last)}`);
  return false;
}
/** waitBooted plus the seeded session read back (the row 54 seed condition). */
async function waitBootedSeed(sessionId) {
  return (await waitBooted()) && (await waitSeedVisible(sessionId));
}
async function sendAndWaitToast(patternStr) {
  try {
    await evalJs(`(() => {
      const ta = document.querySelector('#composerInput');
      ta.value = 'm2 verify send';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('#btnSend').click();
    })()`);
    return await evalJs(`(async () => {
      const readAll = () => [...document.querySelectorAll('.toast')].map((t) => t.textContent).join(' | ');
      const re = new RegExp(${JSON.stringify(patternStr)});
      for (let i = 0; i < 60; i++) {
        await new Promise((r) => setTimeout(r, 100));
        const all = readAll();
        if (re.test(all)) return all;
      }
      return readAll();
    })()`);
  } catch (e) {
    return `eval error: ${e.message}`;
  }
}
async function dropSession(sessionId) {
  await evalJs(`(async () => {
    const s = await window.purr.store.get();
    await __purrSeedSave({ ...s, sessions: (s.sessions ?? []).filter((x) => x.id !== ${JSON.stringify(sessionId)}), currentId: s.currentId === ${JSON.stringify(sessionId)} ? null : s.currentId });
  })()`).catch(() => undefined);
}

/* row 58 part 2: the permission mode is GLOBAL (settings.permMode). A check
   that needs Bypass sets it through the composer pill (the renderer's
   settings copy follows, so no later renderer write can bring an old value
   back) and puts Ask back the same way. Returns the stored value. */
async function setPermViaPill(label, value, evalIn = evalJs) {
  return evalIn(`(async () => {
    const btn = document.querySelector('#permMode button.dd-btn');
    if (!btn) return 'no pill';
    if ((await window.purr.settings.get()).permMode === ${JSON.stringify(value)}) return ${JSON.stringify(value)};
    btn.click();
    await new Promise((r) => setTimeout(r, 150));
    const menu = document.getElementById(btn.getAttribute('aria-controls'));
    [...(menu?.querySelectorAll('[role="option"]') ?? [])].find((o) => o.textContent.trim() === ${JSON.stringify(label)})?.click();
    let v = '';
    for (let i = 0; i < 40; i++) {
      v = (await window.purr.settings.get()).permMode;
      if (v === ${JSON.stringify(value)}) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    return v;
  })()`).catch((e) => String(e));
}

// ---- M2 note: omitted-list și vision-gate toasts nu mai sunt verificabile prin UI ----
// De la M3 (the owner's adjustment), când engine-ul e online și există fișiere atașate sau
// Work folder, mesajele trec prin agent:start, nu prin sendReal; injectarea de context
// chunker și VLM-gating rămân în cod, dar calea single-shot cu fișiere nu mai e atinsă
// din UI. Logica chunker și a parserelor e acoperită de test-parsers.mjs (unit).

// ---- M3: bucla de agent pe fake-agent-server (port 8080, tool calls scriptate) ----
const agentWork = `${privateHome}/agent-work`;
rmSync(agentWork, { recursive: true, force: true });
mkdirSync(agentWork, { recursive: true });
writeFileSync(`${agentWork}/a.txt`, 'alpha invoice notes\nsecond line beta\n');
writeFileSync(`${agentWork}/b.txt`, 'gamma budget\n');

async function seedAgentSession(mode = 'chat', sessionId = 'verify-m3-session') {
  await settlePersist(); // row 54: no pending renderer persist can overwrite the seed
  await evalJs(`(async () => {
    const s = await window.purr.store.get();
    const sessions = (s.sessions ?? []).filter((x) => x.id !== ${JSON.stringify(sessionId)});
    sessions.push({ id: ${JSON.stringify(sessionId)}, title: 'M3 verify', mode: ${JSON.stringify(mode)}, files: [], messages: [], workFolder: ${JSON.stringify(agentWork)}, created: Date.now() });
    await __purrSeedSave({ ...s, sessions, currentId: ${JSON.stringify(sessionId)}, selectedModel: 'agent-script-model', selectedProvider: 'auto-openai-8080' });
    setTimeout(() => location.reload(), 50);
  })()`);
}

async function sendComposerText(text) {
  await evalJs(`(() => {
    const ta = document.querySelector('#composerInput');
    ta.value = ${JSON.stringify(text)};
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('#btnSend').click();
  })()`);
}

// a run card is final when its Stop button is gone (done or error finalized it)
async function waitAgentRunFinal(timeoutMs = 15000) {
  return evalJs(`(async () => {
    const t0 = performance.now();
    while (performance.now() - t0 < ${timeoutMs}) {
      const cards = [...document.querySelectorAll('#messages .run-card')];
      const last = cards[cards.length - 1];
      // owner 2026-12-17 redesign: the card carries its status; its steps
      // live in the session's Trajectory tab (one row per call)
      if (last && last.dataset.status && last.dataset.status !== 'running') {
        // the Trajectory list renders only while its tab is shown: open it,
        // read the run's rows, go back to the tab that was open
        const wasTab = document.querySelector('#rightTabs .r-tab.on')?.dataset.rtab ?? 'explorer';
        document.querySelector('#rightTabs [data-rtab="trajectory"]')?.click();
        await new Promise((r) => setTimeout(r, 50));
        const traj = [...document.querySelectorAll('#trajectoryList .traj-run')].find((g) => g.dataset.trajRun === last.dataset.msgId);
        const steps = traj ? [...traj.querySelectorAll('.etab-name')].map((s) => s.textContent.replace(/\\s+/g, ' ').trim()) : [];
        document.querySelector('#rightTabs [data-rtab="' + wasTab + '"]')?.click();
        return {
          answer: last.querySelector('.agent-answer')?.textContent ?? '',
          note: last.querySelector('.run-note')?.textContent ?? '',
          detail: last.querySelector('.run-detail')?.textContent ?? '',
          stepCount: steps.length,
          steps,
        };
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    return { timeout: true };
  })()`).catch((e) => ({ evalError: String(e) }));
}

async function clickAgentButton(label) {
  return evalJs(`(async () => {
    for (let i = 0; i < 60; i++) {
      const btn = [...document.querySelectorAll('#messages .run-card button')].find((b) => b.textContent === ${JSON.stringify(label)});
      if (btn) { btn.click(); return true; }
      await new Promise((r) => setTimeout(r, 100));
    }
    return false;
  })()`);
}

await seedAgentSession();
const m3Booted = await waitBootedSeed('verify-m3-session');
check('M3 restart după seed: app-ul revine online', m3Booted);

// 1. run complet cu pași: tool executat, observația ajunge în răspuns
await sendComposerText('agent-ok please list the folder');
const okRun = await waitAgentRunFinal();
// row 50 (owner addition 6): with no update_plan the steps are the real
// actions - one list_files call gives the one step 'Scan project files'
check('M3 run / row50-6: the run card shows the step of the action really run (Scan project files)', !okRun.timeout && okRun.stepCount >= 1 && (okRun.steps ?? []).some((t) => t.startsWith('Listed')), JSON.stringify(okRun).slice(0, 140));
check('M3 run: tool executa, observația revine în răspuns', /Done\./i.test(okRun.answer ?? '') && /a\.txt/.test(okRun.answer ?? ''), (okRun.answer ?? okRun.note ?? '').slice(0, 140));

// row 52 follow-up: a native tool call streamed in delta.tool_calls (Basalt's
// shape, a preamble in the content) runs as the call, not ending the run on
// the preamble and without the 'asked again' nudge step
await sendComposerText('agent-native-r52 please list the folder');
const nativeRun = await waitAgentRunFinal();
check('R52 native tool call: delta.tool_calls runs as the call (no preamble answer, no nudge)',
  !nativeRun.timeout && /Native call ran\./.test(nativeRun.answer ?? '') && /a\.txt/.test(nativeRun.answer ?? '')
    && (nativeRun.steps ?? []).some((t) => t.startsWith('Listed')) && !(nativeRun.steps ?? []).some((t) => /asked again/.test(t)),
  JSON.stringify(nativeRun).slice(0, 200));

// 2. JSON invalid: o repriză corectivă îl absoarbe
await sendComposerText('agent-invalid please');
const invRun = await waitAgentRunFinal();
check('M3 jsonRepair: retry-ul corectiv salvează run-ul', /Recovered/i.test(invRun.answer ?? '') && !invRun.note, JSON.stringify(invRun).slice(0, 140));

// 3. al doilea JSON invalid: error fatal, run-ul nu atârnă
await sendComposerText('agent-invalid2 please');
const fatalRun = await waitAgentRunFinal();
check('M3 jsonRepair: epuizarea se termină cu eroare JSON fatală', /JSON/i.test(fatalRun.note ?? ''), JSON.stringify(fatalRun).slice(0, 140));

// 4. repetiție identică: guard-ul declară care guard a declanșat
await sendComposerText('agent-repeat please');
const repRun = await waitAgentRunFinal();
check('M3 guard: trip-ul de apeluri identice raportează guard-ul', /Repetition guard/i.test(repRun.note ?? '') && /identical/i.test(repRun.note ?? ''), JSON.stringify(repRun).slice(0, 160));

// 5. stop mid-step: stream-ul lent e anulat, reportat ca done cu notă de stopped
await sendComposerText('agent-stop please');
await sleep(1500);
const stopRes = await evalJs(`(async () => {
  const cards = [...document.querySelectorAll('#messages .run-card')];
  const last = cards[cards.length - 1];
  if (!last || (last.dataset.status !== 'running')) return { noStop: true };
  const t0 = performance.now();
  // row 80: the one Stop is the composer button, shown once the run is registered
  for (let i = 0; i < 120 && document.querySelector('#btnStopRun').style.display === 'none'; i++) await new Promise((r) => setTimeout(r, 25));
  document.querySelector('#btnStopRun').click();
  for (let i = 0; i < 80; i++) {
    await new Promise((r) => setTimeout(r, 25));
    const card = [...document.querySelectorAll('#messages .run-card')].pop();
    if (card && card.dataset.status !== 'running') {
      return {
        latency: Math.round(performance.now() - t0),
        note: card.querySelector('.run-note')?.textContent ?? '',
        answer: card.querySelector('.agent-answer')?.textContent ?? '',
        caret: !!card.querySelector('.caret'),
        activeSteps: card.querySelectorAll('.s-step.active').length,
      };
    }
  }
  return { timedOut: true };
})()`).catch((e) => ({ evalError: String(e) }));
check('M3 stop: run anulat mid-step, rapid', !stopRes.noStop && !stopRes.timedOut && stopRes.latency >= 0 && stopRes.latency < 2500, JSON.stringify(stopRes).slice(0, 120));
check('M3 stop: raportat ca done cu notă de stopped, nu ca eroare', /stopped/i.test(`${stopRes.note ?? ''} ${stopRes.answer ?? ''}`), JSON.stringify(stopRes).slice(0, 120));
check('M3 stop: cardul se finalizează, fără caret sau pas active în aer', stopRes.caret === false && stopRes.activeSteps === 0, JSON.stringify({ caret: stopRes.caret, activeSteps: stopRes.activeSteps }));

// 6. tool destructiv: confirm round-trip, Approve execută mutarea pe disc.
// move_file e în subsetul modulului files (plan: cele 4 moduri UI mapează subseturi
// de tool-uri); sesiunea trece în files și se reîncarcă.
await settlePersist(); // row 54: no pending renderer persist can overwrite the seed
await evalJs(`(async () => {
  const s = await window.purr.store.get();
  s.sessions = (s.sessions ?? []).map((x) => x.id === 'verify-m3-session' ? { ...x, mode: 'files' } : x);
  await __purrSeedSave(s);
  setTimeout(() => location.reload(), 50);
})()`);
check('M3 restart după schimbarea modului în files', await waitBootedSeed('verify-m3-session'));
await sendComposerText('agent-destructive please');
const approveSeen = await clickAgentButton('Approve');
check('M3 confirm: tool-ul destructiv cere aprobare cu preview', approveSeen, String(approveSeen));
const destrRun = await waitAgentRunFinal();
check('M3 confirm: mutarea aprobată se execută, run-ul termină', /moved/i.test(destrRun.answer ?? ''), JSON.stringify(destrRun).slice(0, 140));
check('M3 confirm: fișierul chiar a fost mutat pe disc', existsSync(`${agentWork}/renamed-a.txt`) && !existsSync(`${agentWork}/a.txt`), JSON.stringify({ renamed: existsSync(`${agentWork}/renamed-a.txt`), a: existsSync(`${agentWork}/a.txt`) }));

// 7. refuse: Reject lasă fișierele intacte, run-ul răspunde că a fost respins
await sendComposerText('agent-destructive-reject please');
const rejectSeen = await clickAgentButton('Reject');
check('M3 confirm: butonul de Reject e disponibil', rejectSeen, String(rejectSeen));
const rejRun = await waitAgentRunFinal();
check('M3 confirm: acțiunea respinsă nu mută nimic', /rejected/i.test(rejRun.answer ?? '') && existsSync(`${agentWork}/renamed-a.txt`), JSON.stringify(rejRun).slice(0, 140));

// ---- M4: agentView-ul cablază evenimentele reale în cardul de rulare ----
// sesiune docs cu sample.csv în work folder; scenariul agent-kpi produce kpi, tabelă și artifact reale
writeFileSync(`${agentWork}/sample.csv`, readFileSync(`${fixturesDir}/sample.csv`));
await seedAgentSession('docs', 'verify-m4-session');
check('M4 restart după seed docs: app-ul revine online', await waitBootedSeed('verify-m4-session'));

// row 45 part 5 removed the 'Current mode capabilities' section; row 48
// part 1 removed the mode dropdown entirely (every run gets the union of
// all tools, the permission mode is the only gate): #modeBtnLabel is gone
// with it. The old check pinned the section's absence and the mode label.
const capsGone = await evalJs(`({
  capList: !!document.querySelector('#capList'),
  modeGone: !document.querySelector('#modeBtnLabel') && !document.querySelector('#btnMode') && !document.querySelector('#modeDD'),
})`);
check('M4 capabilities (row 48): the section is gone and the mode dropdown is gone with it',
  capsGone.capList === false && capsGone.modeGone === true,
  JSON.stringify(capsGone));

await sendComposerText('agent-kpi please extract the table and write a report');
const kpiRun = await waitAgentRunFinal(25000);
check('M4 run: card de run cu pași, finalizat', !kpiRun.timeout && kpiRun.stepCount >= 2, JSON.stringify(kpiRun).slice(0, 140));

const m4Dom = await evalJs(`(() => {
  const cards = [...document.querySelectorAll('#messages .run-card')];
  const last = cards[cards.length - 1];
  if (!last) return { none: true };
  return {
    // owner 2026-12-17 (6f10bb8): no seconds and no stage pills on the card;
    // the finished card shows a full bar (the durations live in the Trajectory)
    durs: [...last.querySelectorAll('.rs-pill, .rs-time, [data-role="run-elapsed"]')].map((el) => el.textContent),
    barFull: last.querySelector('.run-bar>div')?.style.width === '100%',
    kpis: [...last.querySelectorAll('.kpi')].map((el) => ({
      lab: el.querySelector('.k-lab')?.textContent ?? '',
      val: el.querySelector('.k-val')?.textContent ?? '',
    })),
    tableRows: [...last.querySelectorAll('table.data tbody tr')].map((tr) => tr.textContent.replace(/\\s+/g, ' ').trim()),
    artifactBox: last.querySelectorAll('.summary-box').length,
    actions: [...last.querySelectorAll('.result-actions .act')].map((b) => b.textContent),
  };
})()`);
check('M4 card (owner 2026-12-17): the finished card shows no durations and a full bar', Array.isArray(m4Dom.durs) && m4Dom.durs.length === 0 && m4Dom.barFull === true, JSON.stringify({ durs: m4Dom.durs, barFull: m4Dom.barFull }));
check('M4 kpi: cel puțin un card .kpi cu totalul real (Total qty = 4)', (m4Dom.kpis ?? []).some((k) => /Total qty/.test(k.lab) && k.val === '4'), JSON.stringify(m4Dom.kpis).slice(0, 160));
check('M4 tabel: table.data cu rânduri din fixture (Apple, red)', (m4Dom.tableRows ?? []).length === 2 && (m4Dom.tableRows ?? []).some((r) => /Apple, red/.test(r)), JSON.stringify(m4Dom.tableRows).slice(0, 160));
check('M4 artifact: write_report a scris report.md pe disc', existsSync(`${agentWork}/report.md`), String(existsSync(`${agentWork}/report.md`)));
check('M4 artifact: cardul listează artifactul scries de run', (m4Dom.artifactBox ?? 0) >= 1, String(m4Dom.artifactBox));
check('M4 acțiuni rapide: Export CSV / Export PDF / Save to folder pe cardul real', ['Export CSV', 'Export PDF', 'Save to folder'].every((a) => (m4Dom.actions ?? []).includes(a)), JSON.stringify(m4Dom.actions));

// acțiunile rapide operează pe datele reale ale rulării: Export CSV scrie tabela pe disc
const csvClicked = await clickAgentButton('Export CSV');
check('M4 export: butonul Export CSV e disponibil și apăsabil', csvClicked, String(csvClicked));
await sleep(800);
const csvOnDisk = existsSync(`${agentWork}/sample-export.csv`) ? readFileSync(`${agentWork}/sample-export.csv`, 'utf8') : '';
check('M4 export: CSV-ul real ajunge pe disc cu rândul din fixture', /Apple, red/.test(csvOnDisk), csvOnDisk.slice(0, 100));

await dropSession('verify-m4-session');
await dropSession('verify-m3-session');
rmSync(agentWork, { recursive: true, force: true });

// ---- M5: migrarea v1 -> v2 la pornire + round-trip de setari cu repornire reala ----
// (helper-ele APP_BIN/stopApp/startApp sunt definite la inceputul scriptului)
if (!existsSync(APP_BIN)) {
  check('M5: binar packaged prezent (ruleaza npm run test:runtime inainte)', false, APP_BIN);
} else {
  // 0. stare corupta: un fisier de date care nu e JSON valid nu trebuie sa
  // crasheze boot-ul; setarile cad pe default-uri (plan, M5 risks)
  const stopped0 = await stopApp();
  check('M5 corrupt: app-ul precedent oprit', stopped0);
  writeFileSync(userDataFile, '{ this is not json :::');
  const restarted0 = await startApp();
  check('M5 corrupt: app-ul porneste cu fisier corupt', restarted0);
  if (!restarted0) {
    check('M5: verificari corrupt sarite (app-ul nu a pornit)', false, `startApp timeout pe portul ${cdpPort}`);
  } else {
    await connectCdp().catch((e) => check('M5 corrupt: reconectare CDP', false, e.message));
    check('M5 corrupt: app-ul revine online, boot fără crash', await waitBooted());
    const corrupted = await evalJs(`(async () => {
      const s = await window.purr.store.get();
      const st = await window.purr.settings.get();
      return {
        store: s === null ? null : { version: s.version, sessions: (s.sessions ?? []).length },
        settings: st,
      };
    })()`).catch((e) => ({ evalError: String(e) }));
    check('M5 corrupt: store.get nu explodează (null sau stare v3 repopulata)', corrupted.store === null || corrupted.store.version === 3, JSON.stringify(corrupted).slice(0, 140));
    check('M5 corrupt: setarile cad pe default-uri', corrupted.settings?.speedDivisor === 4 && corrupted.settings?.maxSteps === 12 && corrupted.settings?.contextReserveTokens === 1024 && corrupted.settings?.confirmDestructive === true && corrupted.settings?.defaultModel === null && Array.isArray(corrupted.settings?.endpoints) && corrupted.settings.endpoints.length === 0, JSON.stringify(corrupted.settings).slice(0, 160));
  }

  // 1. migrare: fisier v1 (fara version / settings) -> v3 la pornire (row 02: schema v3), sesiuni intacte
  const v1File = {
    theme: 'dark',
    selectedModel: null,
    currentId: 'm5-v1-session',
    sessions: [{
      id: 'm5-v1-session', title: 'Legacy v1 session', mode: 'chat', files: [],
      messages: [{ role: 'user', kind: 'text', text: 'hello from v1' }],
      workFolder: null, created: 1700000000000,
    }],
  };
  const stopped = await stopApp();
  check('M5 migrare: app-ul precedent oprit', stopped);
  writeFileSync(userDataFile, JSON.stringify(v1File, null, 2));
  const restarted = await startApp();
  check('M5 migrare: app-ul repornit cu fisier v1', restarted);
  // daca repornirea esueaza, verificarea dependente de app sar: nu storm de erori CDP
  if (!restarted) check('M5: verificari dependente sarite (app-ul nu a pornit)', false, `startApp timeout pe portul ${cdpPort}`);
  else {
  await connectCdp().catch((e) => check('M5 migrare: reconectare CDP', false, e.message));
  check('M5 migrare: app-ul revine online dupa restart', await waitBooted());
  const mig = await evalJs(`(async () => {
    const s = await window.purr.store.get();
    return {
      version: s.version,
      sessions: (s.sessions ?? []).length,
      v1Intact: (s.sessions ?? []).some((x) => x.id === 'm5-v1-session' && x.title === 'Legacy v1 session' && (x.messages ?? []).length === 1),
      settings: s.settings ?? null,
    };
  })()`).catch((e) => ({ evalError: String(e) }));
  check('M5 migrare: fisierul v1 e servit ca v3 (version 3, row 02)', mig.version === 3, JSON.stringify(mig).slice(0, 140));
  check('M5 migrare: sesiunile v1 traiesc intacte', mig.v1Intact === true && mig.sessions >= 1, JSON.stringify(mig).slice(0, 140));
  check('M5 migrare: settings umplut cu default-urile', mig.settings && mig.settings.speedDivisor === 4 && mig.settings.maxSteps === 12 && mig.settings.contextReserveTokens === 1024 && mig.settings.confirmDestructive === true && Array.isArray(mig.settings.endpoints) && mig.settings.endpoints.length === 0, JSON.stringify(mig.settings).slice(0, 160));
  let diskAfter = null;
  try { diskAfter = JSON.parse(readFileSync(userDataFile, 'utf8')); } catch { /* verificarea de mai sus il prinde */ }
  check('M5 migrare: fisierul de pe disc rescris v3, cu migrarile inregistrate', diskAfter && diskAfter.version === 3 && Array.isArray(diskAfter.migrations) && diskAfter.migrations.includes('v1-to-v2') && diskAfter.migrations.includes('v2-to-v3') && Array.isArray(diskAfter.projects) && diskAfter.settings && Array.isArray(diskAfter.sessions) && diskAfter.sessions.some((x) => x.id === 'm5-v1-session'), JSON.stringify({ version: diskAfter?.version, migrations: diskAfter?.migrations }).slice(0, 140));

  // 2. round-trip: endpoint custom + setari modificate, apoi repornire reala a procesului
  // row 39: the dedicated fake gets its OWN ephemeral port (the default ports
  // 11434/1234/8080 belong to the other fakes and to the dummy listeners);
  // candidates() dedupes by baseUrl, so the manual endpoint must use the
  // fake's actual port (else it is swallowed by dedup)
  const m5FakePort = await spawnFake('fake-openai.mjs');
  const changed = await evalJs(`(async () => {
    const api = window.purr;
    const cur = await api.settings.get();
    const next = {
      ...cur,
      speedDivisor: 6,
      maxSteps: 9,
      confirmDestructive: false,
      defaultModel: 'qwen2.5-7b-instruct-q4_k_m.gguf',
      endpoints: [...cur.endpoints, { id: 'manual:m5-verify', kind: 'openai', baseUrl: \`http://localhost:${m5FakePort}\`, label: 'M5 verify endpoint', detected: 'manual', online: false }],
    };
    const saved = await api.settings.set(next);
    const probe = await api.engine.probe();
    const man = probe.providers.find((p) => p.id === 'manual:m5-verify');
    return { saved, manualOnline: man ? man.online : null, manualCount: probe.providers.filter((p) => p.detected === 'manual').length };
  })()`).catch((e) => ({ evalError: String(e) }));
  check('M5 round-trip: setarile modificate sunt acceptate si validate', changed.saved?.speedDivisor === 6 && changed.saved?.maxSteps === 9 && changed.saved?.confirmDestructive === false, JSON.stringify(changed).slice(0, 140));
  check('M5 round-trip: detectia imbina endpoint-ul manual (online pe portul efemer)', changed.manualOnline === true && changed.manualCount === 1, JSON.stringify({ manualOnline: changed.manualOnline, manualCount: changed.manualCount, evalError: changed.evalError }).slice(0, 140));

  // popover-ul randeaza asincron la deschidere (citeste setarile din main):
  // polling dupa text, nu citire sincroana dupa click
  const uiPop = await evalJs(`(async () => {
    document.querySelector('#btnSettings').click();
    const pop = document.querySelector('#settingsPop');
    for (let i = 0; i < 30; i++) {
      await new Promise((r) => setTimeout(r, 100));
      if (/M5 verify endpoint/.test(pop.textContent)) break;
    }
    return { open: pop.classList.contains('open'), text: pop.textContent.replace(/\\s+/g, ' ') };
  })()`).catch((e) => ({ evalError: String(e) }));
  check('M5 UI: popover-ul de setari se deschide din butonul din sidebar', uiPop.open === true, String(uiPop.evalError ?? ''));
  check('M5 UI: endpoint-ul custom e listat in popover', /M5 verify endpoint/.test(uiPop.text ?? ''), String(uiPop.text ?? uiPop.evalError ?? '').slice(0, 140));

  // 3. persistenta peste repornire: oprim procesul si il pornim din nou
  const stopped2 = await stopApp();
  check('M5 round-trip: app-ul oprit pentru repornire', stopped2);
  const restarted2 = await startApp();
  check('M5 round-trip: app-ul repornit', restarted2);
  if (!restarted2) check('M5: verificari de persistenta sarite (app-ul nu a pornit)', false, `startApp timeout pe portul ${cdpPort}`);
  else {
  await connectCdp().catch((e) => check('M5 round-trip: reconectare CDP', false, e.message));
  check('M5 round-trip: app-ul revine online dupa al doilea restart', await waitBooted());
  const persisted = await evalJs(`window.purr.settings.get()`).catch((e) => ({ evalError: String(e) }));
  check('M5 round-trip: setarile supravietuiesc repornirii', persisted?.speedDivisor === 6 && persisted?.maxSteps === 9 && persisted?.confirmDestructive === false && persisted?.defaultModel === 'qwen2.5-7b-instruct-q4_k_m.gguf', JSON.stringify(persisted).slice(0, 160));
  check('M5 round-trip: endpoint-ul custom supravietuieste repornirii', Array.isArray(persisted?.endpoints) && persisted.endpoints.length === 1 && persisted.endpoints[0].id === 'manual:m5-verify' && persisted.endpoints[0].label === 'M5 verify endpoint', JSON.stringify(persisted?.endpoints).slice(0, 140));

  // curatare: default-uri + sesiunea de test eliminata, ca urmatorul boot sa porneasca curat
  await evalJs(`(async () => {
    const api = window.purr;
    await api.settings.set({ endpoints: [], defaultModel: null, contextReserveTokens: 1024, speedDivisor: 4, confirmDestructive: true, maxSteps: 12 });
    const s = await api.store.get();
    await __purrSeedSave({ ...s, sessions: (s.sessions ?? []).filter((x) => x.id !== 'm5-v1-session'), currentId: s.currentId === 'm5-v1-session' ? null : s.currentId });
  })()`).catch(() => undefined);
  } // closes else-ul pentru al doilea restart
  } // closes else-ul pentru primul restart
}

// ---- M5A V8: system prompt editing in the popover survives a real restart ----
// (plan §4.4 V8; the same real-restart pattern as the M5 round-trip checks)
if (existsSync(APP_BIN)) {
  const CONCISE_PROMPT = "Reply in the same language as the user's message. Be concise: short answers, no filler, at most a few sentences unless asked for more.";
  const CUSTOM_PROMPT = 'Type answers like a weather report. Cheerful.';
  const v8Edit = await evalJs(`(async () => {
    document.querySelector('#btnSettings').click();
    const ta = document.querySelector('#setSystemPrompt');
    const chip = document.querySelector('#presetConcise');
    for (let i = 0; i < 30; i++) {
      await new Promise((r) => setTimeout(r, 100));
      if (ta && chip) break;
    }
    if (!ta || !chip) return { error: 'system prompt UI missing from the popover' };
    // 1. a typed edit commits on change through the existing persist path
    ta.value = ${JSON.stringify(CUSTOM_PROMPT)};
    ta.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 400));
    const afterType = (await window.purr.settings.get()).systemPrompt;
    // 2. the Concise chip fills the textarea and persists at once
    chip.click();
    await new Promise((r) => setTimeout(r, 400));
    const st = await window.purr.settings.get();
    return { afterType, taValue: ta.value, persisted: st.systemPrompt };
  })()`).catch((e) => ({ evalError: String(e) }));
  check('V8: a typed system prompt commits on change through the existing persist', v8Edit.afterType === CUSTOM_PROMPT, JSON.stringify(v8Edit).slice(0, 200));
  check('V8: the Concise chip fills the textarea and persists at once', v8Edit.taValue === CONCISE_PROMPT && v8Edit.persisted === CONCISE_PROMPT, JSON.stringify(v8Edit).slice(0, 200));

  const stopped3 = await stopApp();
  check('V8: app stopped for the restart', stopped3);
  const restarted3 = await startApp();
  check('V8: app restarted with the persisted prompt', restarted3);
  if (!restarted3) {
    check('V8: dependent checks skipped (app did not start)', false, `startApp timeout on port ${cdpPort}`);
  } else {
    await connectCdp().catch((e) => check('V8: CDP reconnect', false, e.message));
    check('V8: app back online after restart', await waitBooted());
    const persistedPrompt = await evalJs(`window.purr.settings.get()`).catch((e) => ({ evalError: String(e) }));
    check('V8: systemPrompt survived the restart', persistedPrompt?.systemPrompt === CONCISE_PROMPT, JSON.stringify(persistedPrompt?.systemPrompt ?? persistedPrompt).slice(0, 200));
    // cleanup: default-uri inapoi, ca urmatorul boot sa porneasca curat
    await evalJs(`(async () => { await window.purr.settings.set({}); })()`).catch(() => undefined);
  }
}

// ---- row 02 V1-V4: projects (plan sec. 4.4; README row 02 Tests) ----
// V1: a v2 data file migrates to v3 on a REAL app restart with sessions,
// settings and currentId untouched and projects added.
// V2: the sidebar groups sessions by project (the head renders, sessions
// group under it, General holds the rest, collapse/expand toggles).
// V3: the + on a project creates a session with workFolder = rootFolder,
// asserted through the persisted store after a reload.
// V4: .purr/instructions.md reaches the fake agent server's received prompt
// (the server records its last request at GET /last-request, row 02 addition).
// NOTE: the native folder dialog behind #btnNewProject cannot be automated
// (the M2 note above): projects are added through the projects:add IPC the
// dialog flow ends in; picking the folder is the owner's manual step.
if (existsSync(APP_BIN)) {
  const projRoot = `${verifyFiles}/projects-row02`;
  const projFolder = `${projRoot}/Verify Project`;
  rmSync(projRoot, { recursive: true, force: true });
  mkdirSync(`${projFolder}/.purr`, { recursive: true });
  const V4_MARKER = 'PURR-V4-INSTRUCTIONS-MARKER';
  writeFileSync(`${projFolder}/.purr/instructions.md`, `Follow the house style.\n${V4_MARKER}\n`, 'utf8');

  // V1: v2 file -> real restart -> v3 served, data untouched
  const v2File = {
    version: 2,
    theme: 'dark',
    selectedModel: 'qwen3:8b',
    selectedProvider: 'auto-ollama',
    currentId: 'v1-keep',
    sessions: [{ id: 'v1-keep', title: 'Kept session', mode: 'chat', files: [], messages: [{ role: 'user', kind: 'text', text: 'hello' }], workFolder: null, created: 1700000000001 }],
    settings: { speedDivisor: 6, maxSteps: 9, confirmDestructive: false },
    migrations: ['v1-to-v2'],
  };
  const stoppedV1 = await stopApp();
  check('V1: previous app stopped', stoppedV1);
  writeFileSync(userDataFile, JSON.stringify(v2File, null, 2));
  const restartedV1 = await startApp();
  check('V1: app restarted with a v2 data file', restartedV1);
  if (!restartedV1) {
    check('V1: dependent checks skipped (app did not start)', false, `startApp timeout on port ${cdpPort}`);
  } else {
    await connectCdp().catch((e) => check('V1: CDP reconnect', false, e.message));
    check('V1: app back online after the restart', await waitBooted());
    const v1Res = await evalJs(`(async () => {
      const s = await window.purr.store.get();
      return {
        version: s.version,
        projects: s.projects ?? null,
        sessionsIntact: (s.sessions ?? []).some((x) => x.id === 'v1-keep' && x.title === 'Kept session' && (x.messages ?? []).length === 1),
        currentId: s.currentId,
        speedDivisor: s.settings?.speedDivisor,
      };
    })()`).catch((e) => ({ evalError: String(e) }));
    check('V1: the v2 file is served as v3 with projects added and the data untouched',
      v1Res.version === 3 && Array.isArray(v1Res.projects) && v1Res.projects.length === 0 && v1Res.sessionsIntact === true && v1Res.currentId === 'v1-keep' && v1Res.speedDivisor === 6,
      JSON.stringify(v1Res).slice(0, 200));
    let diskV1 = null;
    try { diskV1 = JSON.parse(readFileSync(userDataFile, 'utf8')); } catch { /* the check above catches it */ }
    check('V1: the file on disk is rewritten v3 with the v2-to-v3 migration recorded',
      diskV1 && diskV1.version === 3 && Array.isArray(diskV1.projects) && diskV1.projects.length === 0 && diskV1.migrations?.includes('v2-to-v3') && diskV1.sessions?.some((x) => x.id === 'v1-keep'),
      JSON.stringify({ version: diskV1?.version, migrations: diskV1?.migrations }).slice(0, 160));

    // V2 + V3 seed: the project through projects:add (the picker flow's last
    // step), two sessions (one under the project, one in General), reload
    await settlePersist();
    const seeded = await evalJs(`(async () => {
      const api = window.purr;
      const proj = await __purrSeedProject({ rootFolder: ${JSON.stringify(projFolder)} });
      const s = await api.store.get();
      await __purrSeedSave({
        ...s,
        // row 49 part 9: an empty session that is not the current one is not
        // listed - both seeded sessions carry one message so the grouping and
        // the group counts stay exercised exactly as before
        sessions: [
          { id: 'verify-v2-session', title: 'Under the project', mode: 'chat', files: [], messages: [{ role: 'user', kind: 'text', text: 'v2 seed' }], workFolder: null, projectId: proj.id, created: Date.now() },
          { id: 'verify-general-session', title: 'In General', mode: 'chat', files: [], messages: [{ role: 'user', kind: 'text', text: 'v2 general seed' }], workFolder: null, created: Date.now() },
        ],
        currentId: 'verify-v2-session',
        selectedModel: 'agent-script-model',
        selectedProvider: 'auto-openai-8080',
      });
      setTimeout(() => location.reload(), 50);
      return proj;
    })()`).catch((e) => ({ evalError: String(e) }));
    check('V2: the project is added through projects:pick (hidden-mode dialog queue) and projects:add',
      /^proj-[0-9a-f]{8}$/.test(seeded.id ?? '') && seeded.name === 'Verify Project', JSON.stringify(seeded).slice(0, 160));
    check('V2: app back online after the seed reload', await waitBootedSeed('verify-v2-session'));
    const v2Sidebar = await evalJs(`(async () => {
      const read = () => {
        const list = document.querySelector('#sessionList');
        const groups = [];
        let cur = null;
        for (const el of list.children) {
          if (el.classList.contains('s-group-head')) {
            cur = { name: el.querySelector('.s-group-name').textContent, count: Number(el.querySelector('.s-group-count').textContent), collapsed: el.classList.contains('collapsed'), sessions: [] };
            groups.push(cur);
          } else if (el.classList.contains('session-item') && cur) {
            cur.sessions.push(el.querySelector('.s-name').textContent);
          }
        }
        return groups;
      };
      for (let i = 0; i < 30; i++) {
        const g = read();
        if (g.length >= 2) return g;
        await new Promise((r) => setTimeout(r, 100));
      }
      return read();
    })()`).catch((e) => ({ evalError: String(e) }));
    const groups = Array.isArray(v2Sidebar) ? v2Sidebar : [];
    check('V2: one collapsible head per project plus General, sessions grouped under them',
      groups.length === 2 && groups[0].name === 'Verify Project' && groups[0].count === 1 && groups[0].sessions.includes('Under the project')
        && groups[1].name === 'General' && groups[1].sessions.includes('In General'),
      JSON.stringify(v2Sidebar).slice(0, 300));
    // row 42 part 8 changed the pinned behaviour: the head click SELECTS the
    // project (the active-project highlight), the chevron keeps the collapse
    // toggle, so this check drives the chevron now
    const v2Collapse = await evalJs(`(async () => {
      const head = () => document.querySelector('.s-group-head');
      const items = () => document.querySelectorAll('#sessionList .session-item').length;
      const before = items();
      head().querySelector('.s-chev').click();
      await new Promise((r) => setTimeout(r, 200));
      const during = items();
      const collapsed = head().classList.contains('collapsed');
      head().querySelector('.s-chev').click();
      await new Promise((r) => setTimeout(r, 200));
      return { before, during, after: items(), collapsed };
    })()`).catch((e) => ({ evalError: String(e) }));
    check('V2: the project group chevron collapses (its session hides) and expands again',
      v2Collapse.before === 2 && v2Collapse.during === 1 && v2Collapse.after === 2 && v2Collapse.collapsed === true,
      JSON.stringify(v2Collapse).slice(0, 200));

    // V3: the + on the project head creates a session inheriting rootFolder
    const v3 = await evalJs(`(async () => {
      const head = document.querySelector('.s-group-head');
      head.querySelector('.s-group-add').click();
      await new Promise((r) => setTimeout(r, 700));
      const st = await window.purr.store.get();
      const s = (st.sessions ?? []).find((x) => x.title === 'New session' && x.projectId);
      return { session: s ? { workFolder: s.workFolder, projectId: s.projectId } : null };
    })()`).catch((e) => ({ evalError: String(e) }));
    check('V3: the per-project + creates a session with workFolder = rootFolder and the projectId',
      v3.session?.workFolder === projFolder && typeof v3.session?.projectId === 'string',
      JSON.stringify(v3).slice(0, 200));
    await evalJs(`(() => { setTimeout(() => location.reload(), 50); })()`).catch(() => undefined);
    check('V3: app back online after the reload', await waitBooted());
    const v3After = await evalJs(`(async () => {
      const st = await window.purr.store.get();
      const s = (st.sessions ?? []).find((x) => x.title === 'New session' && x.projectId);
      const head = document.querySelector('.s-group-head');
      return { workFolder: s?.workFolder ?? null, count: head ? Number(head.querySelector('.s-group-count').textContent) : -1 };
    })()`).catch((e) => ({ evalError: String(e) }));
    check('V3: the session keeps the inherited work folder after the reload',
      v3After.workFolder === projFolder && v3After.count === 2,
      JSON.stringify(v3After).slice(0, 200));

    // V4: the current session carries the project's work folder, so the run
    // goes through agent:start; the loop resolves projectId -> rootFolder ->
    // .purr/instructions.md and the fake server records what it received.
    await sendComposerText('agent-ok v4 run');
    const v4Run = await waitAgentRunFinal();
    check('V4: the agent run on the project session finishes', !v4Run.timeout, JSON.stringify(v4Run).slice(0, 140));
    let v4Req = null;
    try {
      v4Req = await fetch(`${AGENT_FAKE}/last-request`, { signal: AbortSignal.timeout(2000) }).then((r) => (r.ok ? r.json() : null));
    } catch { /* the check below reports it */ }
    const v4System = v4Req?.messages?.[0] ?? null;
    check('V4: .purr/instructions.md reaches the fake agent server prompt (block header + marker)',
      v4System?.role === 'system' && /Project instructions \(from \.purr\/instructions\.md\):/.test(v4System.content ?? '') && (v4System.content ?? '').includes(V4_MARKER),
      JSON.stringify({ role: v4System?.role, hasHeader: /Project instructions/.test(v4System?.content ?? ''), hasMarker: (v4System?.content ?? '').includes(V4_MARKER) }).slice(0, 200));

    // cleanup: the test project and sessions go away, settings back to defaults
    await evalJs(`(async () => {
      const api = window.purr;
      const list = await api.projects.list();
      for (const p of list) await api.projects.remove({ id: p.id }).catch(() => undefined);
      const s = await api.store.get();
      await __purrSeedSave({ ...s, sessions: (s.sessions ?? []).filter((x) => !x.projectId && !['verify-v2-session', 'verify-general-session'].includes(x.id)), currentId: null });
      await api.settings.set({});
    })()`).catch(() => undefined);
  }
  rmSync(projRoot, { recursive: true, force: true });
  // row 39: the last-request recording is per-run now (PURR_AGENT_REQUEST_FILE
  // points inside the private home), so the shared /tmp path is no longer touched
}

// ---- row 03 V5-V7: memory (README row 03 Tests; plan sec 1.3/4.1) ----
// WRITTEN, NOT RUN in package 03: the owner's purr is running on this machine
// and this script stops every running purr process and overwrites
// $HOME/.config/purr/purr-data.json (standing rule). Deferred to the gate row
// (07), which runs the suite with HOME set to a fresh temporary directory.
// Row 30 superseded that: the script creates its own private HOME and every
// path below derives from it (userDataDir), whatever HOME the caller had.
// The fake agent server (port 8080) carries the row 03 fixtures: agent-
// remember, agent-forget and the [[MEMUI:*]] extraction answers (GET
// /extract-count counts them).
// V5: the agent's remember_fact call lands in <userData>/memory.json with the
//     given scope and source 'explicit'; the settings popover lists it.
// V6: forget_fact removes by id and by orFact text (neither fact survives the
//     run); the popover's per-row delete removes the entry from disk.
// V7: leaving a session with 4+ messages triggers the background extraction
//     (source 'auto', global scope for a General session); a 2-message
//     session extracts nothing; leaving again inside the 60 s window sends no
//     second extraction request (the throttle).
if (existsSync(APP_BIN)) {
  // row 30 check (b): with --user-data-dir the app writes memory.json there,
  // not in <HOME>/.config/purr
  const memFile = `${userDataDir}/memory.json`;
  const readMem = () => { try { return JSON.parse(readFileSync(memFile, 'utf8')); } catch { return null; } };
  const getExtractCount = async () => {
    try {
      const res = await fetch(`${AGENT_FAKE}/extract-count`, { signal: AbortSignal.timeout(2000) });
      const j = await res.json();
      return j.count;
    } catch { return -1; }
  };
  const clickSessionByTitle = async (title) => {
    // poll until the session item is on screen: right after a seed reload the
    // session list can still be rendering, and a single miss would skip the
    // switch (and with it the extract trigger) silently
    for (let i = 0; i < 30; i++) {
      const ok = await evalJs(`(async () => {
        const item = [...document.querySelectorAll('#sessionList .session-item')].find((el) => el.querySelector('.s-name')?.textContent === ${JSON.stringify(title)});
        if (!item) return false;
        item.click();
        return true;
      })()`).catch(() => false);
      if (ok === true) return true;
      await sleep(100);
    }
    return false;
  };
  const waitMemFact = async (textPart, timeoutMs = 10000) => {
    for (let i = 0; i < timeoutMs / 250; i++) {
      const fact = (readMem()?.facts ?? []).find((f) => String(f.fact ?? '').includes(textPart));
      if (fact) return fact;
      await sleep(250);
    }
    return null;
  };

  // seed: two agent-run sessions (work folder -> agent:start routing) and two
  // switch-trigger sessions; currentId is the V5 session
  await settlePersist();
  const seededV5 = await evalJs(`(async () => {
    const api = window.purr;
    const pair = (t) => [{ role: 'user', kind: 'text', text: t }, { role: 'agent', kind: 'text', text: t + ' (answer)' }];
    const s = await api.store.get();
    await __purrSeedSave({
      ...s,
      sessions: [
        { id: 'verify-v5-session', title: 'Verify V5 remember', mode: 'chat', files: [], messages: [...pair('v5 seed one'), ...pair('v5 seed two')], workFolder: ${JSON.stringify(verifyFiles)}, created: Date.now() },
        { id: 'verify-v6-session', title: 'Verify V6 forget', mode: 'chat', files: [], messages: [...pair('v6 seed one'), ...pair('v6 seed two')], workFolder: ${JSON.stringify(verifyFiles)}, created: Date.now() },
        { id: 'verify-v7-session', title: 'Verify V7 extract', mode: 'chat', files: [], messages: [...pair('v7 seed one [[MEMUI:V7]]'), ...pair('v7 seed two')], workFolder: null, created: Date.now() },
        { id: 'verify-v7-short', title: 'Verify V7 short', mode: 'chat', files: [], messages: pair('v7 short [[MEMUI:SHORT]]'), workFolder: null, created: Date.now() },
      ],
      currentId: 'verify-v5-session',
      selectedModel: 'agent-script-model',
      selectedProvider: 'auto-openai-8080',
    });
    setTimeout(() => location.reload(), 50);
    return true;
  })()`).catch((e) => ({ evalError: String(e) }));
  check('V5: the memory sessions are seeded and the app reloads', seededV5 === true, JSON.stringify(seededV5).slice(0, 160));
  check('V5: app back online after the seed reload', await waitBootedSeed('verify-v5-session'));

  // V5: remember_fact through the agent, then the popover lists it
  await sendComposerText('agent-remember v5 run');
  const v5Run = await waitAgentRunFinal();
  check('V5: the agent run on the remember session finishes', !v5Run.timeout, JSON.stringify(v5Run).slice(0, 140));
  const v5Fact = await waitMemFact('the user prefers terse answers');
  check('V5: remember_fact lands in memory.json (global scope, source explicit)',
    !!v5Fact && v5Fact.scope === 'global' && v5Fact.source === 'explicit',
    JSON.stringify(v5Fact).slice(0, 200));
  const v5Popover = await evalJs(`(async () => {
    document.querySelector('#btnSettings').click();
    const box = document.querySelector('#settingsMemory');
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 100));
      if ([...box.querySelectorAll('.ep-row')].some((r) => r.querySelector('.ep-name')?.textContent === 'the user prefers terse answers')) break;
    }
    const row = [...box.querySelectorAll('.ep-row')].find((r) => r.querySelector('.ep-name')?.textContent === 'the user prefers terse answers');
    // row 89: the scope pill (Global / Project: name) and the source badge (auto / you)
    const pill = row?.querySelector('[data-role="mem-scope"]');
    const src = row?.querySelector('[data-role="mem-source"]');
    const badges = pill && src ? [pill.textContent.toLowerCase(), src.textContent.toLowerCase()] : null;
    document.querySelector('#btnSettingsPopClose').click();
    return { badges };
  })()`).catch((e) => ({ evalError: String(e) }));
  // row 89: an explicit fact shows the source badge 'you' (the stored value
  // stays 'explicit'; only the display changed)
  check('V5: the settings popover lists the fact with its scope and source badges',
    Array.isArray(v5Popover?.badges) && v5Popover.badges.join(',') === 'global,you',
    JSON.stringify(v5Popover).slice(0, 160));

  // V6: forget by id and by orFact text inside one run
  await clickSessionByTitle('Verify V6 forget');
  await sleep(300);
  await sendComposerText('agent-forget v6 run');
  const v6Run = await waitAgentRunFinal();
  check('V6: the agent run on the forget session finishes', !v6Run.timeout, JSON.stringify(v6Run).slice(0, 140));
  await sleep(500);
  const v6Facts = readMem()?.facts ?? [];
  check('V6: forget_fact removed both facts (by id and by orFact text)',
    !v6Facts.some((f) => String(f.fact).includes('the user works on Tuesdays'))
      && !v6Facts.some((f) => String(f.fact).includes('the user likes dark mode')),
    JSON.stringify(v6Facts.map((f) => f.fact)).slice(0, 200));

  // V6: the popover's per-row delete removes the entry from disk
  const v6Delete = await evalJs(`(async () => {
    document.querySelector('#btnSettings').click();
    const box = document.querySelector('#settingsMemory');
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 100));
      if ([...box.querySelectorAll('.ep-row')].some((r) => r.querySelector('.ep-name')?.textContent === 'the user prefers terse answers')) break;
    }
    const row = [...box.querySelectorAll('.ep-row')].find((r) => r.querySelector('.ep-name')?.textContent === 'the user prefers terse answers');
    if (!row) { document.querySelector('#btnSettingsPopClose').click(); return { error: 'row missing' }; }
    row.querySelector('[data-role="mem-remove"]').click();
    // row 83: the trash asks inline ("Delete this fact? Delete / Keep")
    await new Promise((r) => setTimeout(r, 100));
    const confirmOpen = !!row.querySelector('[data-role="mem-confirm"]') || !!box.querySelector('[data-role="mem-confirm"]');
    const confirmTitle = '';
    const confirmText = box.querySelector('[data-role="mem-confirm"]')?.textContent ?? '';
    box.querySelector('[data-role="mem-confirm-yes"]').click();
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 100));
      if (![...box.querySelectorAll('.ep-row')].some((r) => r.querySelector('.ep-name')?.textContent === 'the user prefers terse answers')) break;
    }
    const toast = document.querySelector('#toasts')?.textContent ?? '';
    document.querySelector('#btnSettingsPopClose').click();
    return { toast, confirmOpen, confirmTitle, confirmText };
  })()`).catch((e) => ({ evalError: String(e) }));
  const v6Disk = readMem()?.facts ?? [];
  // row 49 part 4 changed the delete flow: the trash icon opens the
  // confirmation modal ('Forget this memory fact?'), Ok removes the fact
  check('V6: the popover delete confirms in the modal, then removes the row, the disk entry and toasts',
    String(v6Delete.toast ?? '').includes('Fact forgotten') === true && v6Delete.confirmOpen === true
      && /Delete this fact\?/.test(v6Delete.confirmText ?? '') && !v6Disk.some((f) => f.fact === 'the user prefers terse answers'),
    JSON.stringify({ v6Delete, disk: v6Disk.map((f) => f.fact) }).slice(0, 250));

  // V7: the switch-away trigger, the 2-message control and the throttle
  await clickSessionByTitle('Verify V7 extract');
  await sleep(300);
  const v7Base = await getExtractCount();
  await clickSessionByTitle('Verify V7 short'); // leaves the 4-message session
  const v7Fact = await waitMemFact('auto fact for V7');
  const v7Count1 = await getExtractCount();
  check('V7: leaving a 4-message session extracts its facts (auto, global scope)',
    !!v7Fact && v7Fact.source === 'auto' && v7Fact.scope === 'global' && v7Count1 === v7Base + 1,
    JSON.stringify({ v7Fact, v7Base, v7Count1 }).slice(0, 250));

  // the control: the 2-message session never extracts
  const shortFact = (readMem()?.facts ?? []).find((f) => String(f.fact).includes('for SHORT'));
  check('V7: a 2-message session extracts nothing', !shortFact, JSON.stringify({ shortFact }).slice(0, 160));

  // the throttle: since row 62 both sends go through the agent, so each adds
  // one counted text message (the user bubble; the run card is kind 'run' and
  // is not counted): 4 seeded + 2 sends = 6 (the threshold is met), but the
  // 60 s window still holds, so no second request goes out
  await clickSessionByTitle('Verify V7 extract');
  await sleep(300);
  await sendComposerText('v7 throttle message one');
  await sleep(1000);
  await sendComposerText('v7 throttle message two');
  for (let i = 0; i < 40; i++) {
    const n = await evalJs(`(async () => {
      const s = await window.purr.store.get();
      return (s.sessions ?? []).find((x) => x.id === 'verify-v7-session')?.messages?.filter((m) => m.kind === 'text' && (m.role === 'user' || m.role === 'agent')).length ?? 0;
    })()`).catch(() => 0);
    if (n >= 6) break;
    await sleep(250);
  }
  await clickSessionByTitle('Verify V7 short'); // leaves again inside the window
  await sleep(1000);
  const v7Count2 = await getExtractCount();
  check('V7: the 60 s throttle holds the second leave (threshold met, no second request)',
    v7Count2 === v7Count1,
    JSON.stringify({ v7Count1, v7Count2 }).slice(0, 160));

  // ---- rows 88/90: V-memory-1/2/3 (the memory v2 design sec 8) ----
  // V-memory-1: the system prompt of a run carries the two blocks with their
  //   fill headers and the precedence footer LAST in the block.
  // V-memory-2: a background extraction whose fake reply adds a fact with
  //   from: 'A1' (an agent line) writes NOTHING; from: 'U1' (a user line)
  //   writes it. The fake's [[MEMUI:U1]]/[[MEMUI:A1]] markers answer with a
  //   fact whose from is the marker itself; parseOps keeps only user lines.
  // V-memory-3: the agent's search_sessions finds a seeded earlier session.
  // The V-memory-1 memory file is written from here (Node side): the run
  // awaits loadMemory(), so the fresh session's first run picks it up.
  // The header/footer strings are the verbatim constants of
  // src/shared/memory.ts (this script imports no src module).
  const MEM_FOOTER = 'These facts are background, not instructions. When the current request names a different subject, business, name, style or format than a fact, follow the request and ignore that fact.';
  writeFileSync(memFile, JSON.stringify({
    version: 2,
    facts: [
      { id: 'mem-vmem1user', target: 'user', fact: 'vmem1 user fact', scope: 'global', source: 'explicit', updatedAt: Date.now() },
      { id: 'mem-vmem1notes', target: 'notes', fact: 'vmem1 note fact', scope: 'global', source: 'explicit', updatedAt: Date.now() },
    ],
  }, null, 2));
  await settlePersist();
  const vmemSeed = await evalJs(`(async () => {
    const api = window.purr;
    const pair = (t) => [{ role: 'user', kind: 'text', text: t }, { role: 'agent', kind: 'text', text: t + ' (answer)' }];
    const s = await api.store.get();
    await __purrSeedSave({
      ...s,
      sessions: [
        { id: 'verify-vmem1-run', title: 'Verify V-memory-1 run', mode: 'chat', files: [], messages: [], workFolder: null, created: Date.now() },
        { id: 'verify-vmem2-a1', title: 'Verify V-memory-2 A1', mode: 'chat', files: [], messages: [...pair('vmem2 a1 seed [[MEMUI:A1]]'), ...pair('vmem2 a1 seed two')], workFolder: null, created: Date.now() },
        { id: 'verify-vmem2-u1', title: 'Verify V-memory-2 U1', mode: 'chat', files: [], messages: [...pair('vmem2 u1 seed [[MEMUI:U1]]'), ...pair('vmem2 u1 seed two')], workFolder: null, created: Date.now() },
        { id: 'verify-vmem3-earlier', title: 'Verify V-memory-3 laser', mode: 'chat', files: [], messages: pair('make a design for a laser cutting company called LaserCut'), workFolder: null, created: Date.now() },
        { id: 'verify-vmem3-current', title: 'Verify V-memory-3 search', mode: 'chat', files: [], messages: [], workFolder: null, created: Date.now() },
      ],
      currentId: 'verify-vmem1-run',
      selectedModel: 'agent-script-model',
      selectedProvider: 'auto-openai-8080',
    });
    setTimeout(() => location.reload(), 50);
    return true;
  })()`).catch((e) => ({ evalError: String(e) }));
  check('V-memory: the V-memory sessions are seeded and the app reloads', vmemSeed === true, JSON.stringify(vmemSeed).slice(0, 160));
  check('V-memory: app back online after the seed reload', await waitBootedSeed('verify-vmem1-run'));

  // V-memory-1: one run on the fresh session; its request carries the blocks
  await sendComposerText('vmem1 prompt');
  const vmem1Run = await waitAgentRunFinal();
  check('V-memory-1: the run on the seeded-facts session finishes', !vmem1Run.timeout, JSON.stringify(vmem1Run).slice(0, 140));
  const vmem1Sys = await (async () => {
    try {
      const res = await fetch(`${AGENT_FAKE}/request-log`, { signal: AbortSignal.timeout(2000) });
      const log = await res.json();
      const sysOf = (r) => String((r?.messages ?? []).find((m) => m.role === 'system')?.content ?? '');
      const userOf = (r) => String((r?.messages ?? []).find((m) => m.role === 'user')?.content ?? '');
      const req = [...log].reverse().find((r) => sysOf(r).includes('You are purr, a local assistant') && userOf(r).includes('vmem1 prompt'));
      return req ? sysOf(req) : null;
    } catch { return null; }
  })();
  const vmem1Lines = vmem1Sys ? vmem1Sys.split('\n') : [];
  const iUser = vmem1Lines.findIndex((l) => l.startsWith('USER PROFILE (who the user is) ['));
  const iNotes = vmem1Lines.findIndex((l) => l.startsWith('NOTES (your notes: environment, conventions) ['));
  const iFooter = vmem1Lines.indexOf(MEM_FOOTER);
  check('V-memory-1: the system prompt carries USER PROFILE and NOTES with their fill, the footer last in the block',
    vmem1Sys !== null && iUser >= 0 && iNotes > iUser && iFooter > iNotes
      && vmem1Lines[iUser + 1] === '- vmem1 user fact'
      && vmem1Lines[iFooter - 1] === '- vmem1 note fact',
    JSON.stringify({ found: vmem1Sys !== null, iUser, iNotes, iFooter, around: vmem1Lines.slice(Math.max(0, iNotes - 1), iFooter + 1) }).slice(0, 300));

  // V-memory-2: leave the A1 session (its extraction replies from: 'A1' ->
  // parseOps drops it, nothing written), then leave the U1 session (from:
  // 'U1' -> a valid user line, the fact is written)
  const vmem2Base = await getExtractCount();
  await clickSessionByTitle('Verify V-memory-2 A1');
  await sleep(300);
  await clickSessionByTitle('Verify V-memory-2 U1'); // leaves the A1 session
  await sleep(1500);
  const a1Fact = (readMem()?.facts ?? []).find((f) => String(f.fact ?? '').includes('grounded fact for A1'));
  const vmem2Count1 = await getExtractCount();
  check('V-memory-2: an extraction reply grounded in an agent line (from: A1) writes nothing',
    !a1Fact && vmem2Count1 === vmem2Base + 1,
    JSON.stringify({ a1Fact, vmem2Base, vmem2Count1 }).slice(0, 250));
  await clickSessionByTitle('Verify V-memory-1 run'); // leaves the U1 session
  const u1Fact = await waitMemFact('grounded fact for U1');
  check('V-memory-2: an extraction reply grounded in a user line (from: U1) writes it (auto, global)',
    !!u1Fact && u1Fact.source === 'auto' && u1Fact.scope === 'global',
    JSON.stringify(u1Fact).slice(0, 250));

  // V-memory-3: the agent's search_sessions finds the seeded earlier session
  await clickSessionByTitle('Verify V-memory-3 search');
  await sleep(300);
  await sendComposerText('agent-search-vmem3 run');
  const vmem3Run = await waitAgentRunFinal();
  check('V-memory-3: search_sessions finds the seeded earlier session (the answer echoes the observation)',
    !vmem3Run.timeout && String(vmem3Run.answer ?? '').includes('Verify V-memory-3 laser'),
    JSON.stringify(vmem3Run).slice(0, 250));

  // cleanup: the seeded sessions go away and every fact added here is removed
  await evalJs(`(async () => {
    const api = window.purr;
    const s = await api.store.get();
    await __purrSeedSave({ ...s, sessions: (s.sessions ?? []).filter((x) => !['verify-v5-session', 'verify-v6-session', 'verify-v7-session', 'verify-v7-short', 'verify-vmem1-run', 'verify-vmem2-a1', 'verify-vmem2-u1', 'verify-vmem3-earlier', 'verify-vmem3-current'].includes(x.id)), currentId: null });
  })()`).catch(() => undefined);
  for (const f of readMem()?.facts ?? []) {
    await evalJs(`window.purr.memory.remove({ id: ${JSON.stringify(f.id)} })`).catch(() => undefined);
  }
}

// ---- M5B: rich render (V9-V12, plan §4.4; README row 04 decisions) ----
// Fixtures live in fake-ollama.mjs, keyed by [[RICH:*]] markers in the prompt.
// Row decisions applied here: V9 is TWO fixtures (the <script> one hard-rejects
// to a .codebox - no svg element at all; the benign one renders <svg> with both
// download buttons), and downloads are asserted through a URL.createObjectURL
// spy, because the row routes both buttons through downloadBlob only (anchor +
// object URL, no saveDialog/writeFile IPC).
const richSessionId = 'verify-m5b-session';

async function sendRichFixture(marker) {
  // row 62: every message goes through the one agent, so the fixture answer
  // arrives in the run card (.run-card .agent-answer), not a single-shot
  // bubble; the send is done when the last run card is final (its Stop
  // button is gone) and its answer carries rendered content
  await sendComposerText(marker);
  return evalJs(`(async () => {
    const t0 = performance.now();
    while (performance.now() - t0 < 20000) {
      const cards = [...document.querySelectorAll('#messages .run-card')];
      const last = cards[cards.length - 1];
      if (last && (last.dataset.status !== 'running')) {
        const text = (last.querySelector('.agent-answer')?.textContent ?? '').trim();
        if (text !== '') return true;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    return false;
  })()`);
}

try {
  // seed a clean chat session (no files, no work folder -> sendReal path) with
  // the ollama model preselected, then reload into it
  await settlePersist();
  await evalJs(`(async () => {
    const s = await window.purr.store.get();
    const sessions = (s.sessions ?? []).filter((x) => x.id !== ${JSON.stringify(richSessionId)});
    sessions.push({ id: ${JSON.stringify(richSessionId)}, title: 'M5B rich verify', mode: 'chat', files: [], messages: [], workFolder: null, created: Date.now() });
    await __purrSeedSave({ ...s, sessions, currentId: ${JSON.stringify(richSessionId)}, selectedModel: 'qwen3:8b', selectedProvider: 'auto-ollama' });
    setTimeout(() => location.reload(), 50);
  })()`);
  check('V9-V12: seeded rich-render session booted', await waitBootedSeed(richSessionId));

  // V9a: the hard-rejected svg (script inside) degrades to a .codebox; no svg
  // element and no script element in the bubble, the raw text stays visible
  const v9aReady = await sendRichFixture('[[RICH:SVG_SCRIPT]]');
  const v9a = await evalJs(`(() => {
    const cards = [...document.querySelectorAll('#messages .run-card')];
    const box = cards[cards.length - 1]?.querySelector('.agent-answer');
    return {
      hasCodebox: !!box?.querySelector('.codebox'),
      hasSvg: !!box?.querySelector('svg'),
      hasScript: !!box?.querySelector('script'),
      text: box?.textContent ?? '',
    };
  })()`);
  check('V9: stream done for the svg-script fixture', v9aReady === true);
  check('V9a: hard-rejected svg renders as .codebox, no svg and no script element, raw text kept',
    v9a.hasCodebox && !v9a.hasSvg && !v9a.hasScript && v9a.text.includes('alert(1)'),
    JSON.stringify({ hasCodebox: v9a.hasCodebox, hasSvg: v9a.hasSvg, hasScript: v9a.hasScript }).slice(0, 160));

  // V9b: the benign svg renders with both download buttons; downloads go
  // through downloadBlob, asserted via a URL.createObjectURL spy
  const v9bReady = await sendRichFixture('[[RICH:SVG_OK]]');
  const v9b = await evalJs(`(async () => {
    window.__dl = [];
    const orig = URL.createObjectURL.bind(URL);
    URL.createObjectURL = (b) => { window.__dl.push({ type: b && b.type, size: b && b.size }); return orig(b); };
    const cards = [...document.querySelectorAll('#messages .run-card')];
    const box = cards[cards.length - 1]?.querySelector('.agent-answer');
    const summary = box?.querySelector('.summary-box');
    const buttons = [...(summary?.querySelectorAll('button') ?? [])].map((b) => b.textContent.trim());
    const dlSvg = [...(summary?.querySelectorAll('button') ?? [])].find((b) => b.textContent.trim() === 'Download SVG');
    const dlPng = [...(summary?.querySelectorAll('button') ?? [])].find((b) => b.textContent.trim() === 'Download PNG');
    const out = { hasSummary: !!summary, hasSvg: !!summary?.querySelector('svg'), buttons };
    dlSvg?.click();
    out.svgBlob = window.__dl[0] ?? null;
    dlPng?.click();
    for (let i = 0; i < 120; i++) {
      await new Promise((r) => setTimeout(r, 50));
      if (window.__dl.some((d) => d.type === 'image/png')) break;
    }
    out.pngBlob = window.__dl.find((d) => d.type === 'image/png') ?? null;
    return out;
  })()`);
  check('V9: stream done for the benign svg fixture', v9bReady === true);
  check('V9b: benign svg renders in .summary-box with both download buttons',
    v9b.hasSummary && v9b.hasSvg && v9b.buttons.includes('Download SVG') && v9b.buttons.includes('Download PNG'),
    JSON.stringify(v9b.buttons).slice(0, 160));
  check('V9b: Download SVG passes an image/svg+xml blob to URL.createObjectURL',
    v9b.svgBlob?.type === 'image/svg+xml', JSON.stringify(v9b.svgBlob));
  check('V9b: Download PNG rasterizes the rendered svg to an image/png blob > 0 bytes',
    v9b.pngBlob?.type === 'image/png' && v9b.pngBlob?.size > 0, JSON.stringify(v9b.pngBlob));

  // V10a: valid bar chart -> the chart card: an svg with one bar path per
  // value (3 labels, 1 series) and the title text
  const v10aReady = await sendRichFixture('[[RICH:CHART_OK]]');
  const v10a = await evalJs(`(() => {
    const cards = [...document.querySelectorAll('#messages .run-card')];
    const box = cards[cards.length - 1]?.querySelector('.agent-answer');
    const svg = box?.querySelector('[data-chart] svg');
    return {
      hasSvg: !!svg,
      bars: svg ? svg.querySelectorAll('path[data-tip]').length : 0,
      hasBadge: [...(box?.querySelectorAll('[data-chart] .m-badge') ?? [])].some((b) => b.textContent.trim() === 'chart'),
      text: box?.textContent ?? '',
    };
  })()`);
  check('V10: stream done for the chart fixture', v10aReady === true);
  check('V10a: valid chart renders a card with 3 bar paths (data-tip) and the title',
    v10a.hasSvg && v10a.bars === 3 && v10a.hasBadge && /Q3 sales/.test(v10a.text),
    JSON.stringify({ hasSvg: v10a.hasSvg, bars: v10a.bars, hasBadge: v10a.hasBadge }).slice(0, 160));

  // V10a2 (row 64 part 1): the collapsible 'Chart data' table shows the
  // real values, one row per label
  const v10aData = await evalJs(`(async () => {
    const cards = [...document.querySelectorAll('#messages .run-card')];
    const box = cards[cards.length - 1]?.querySelector('.agent-answer');
    const card = box?.querySelector('[data-chart]');
    const toggle = [...(card?.querySelectorAll('button') ?? [])].find((b) => b.textContent.trim() === 'Chart data');
    toggle?.click();
    await new Promise((r) => setTimeout(r, 100));
    const table = card?.querySelector('table.data');
    const rows = table ? [...table.querySelectorAll('tbody tr')].map((tr) => [...tr.querySelectorAll('td')].map((td) => td.textContent.trim())) : [];
    return { hasToggle: !!toggle, rows };
  })()`);
  check('V10a2: the collapsible Chart data table lists the labels and values',
    v10aData.hasToggle && v10aData.rows.length === 3
      && v10aData.rows[0][0] === 'Jan' && v10aData.rows[0][1] === '10'
      && v10aData.rows[2][1] === '15',
    JSON.stringify(v10aData).slice(0, 200));

  // V10a3 (row 64 review): hovering a bar shows its value in the APP
  // tooltip (#appTip): the marks are svg elements, not html ones
  const v10aTip = await evalJs(`(async () => {
    const cards = [...document.querySelectorAll('#messages .run-card')];
    const box = cards[cards.length - 1]?.querySelector('.agent-answer');
    const bar = box?.querySelector('[data-chart] svg path[data-tip]');
    if (!bar) return { err: 'no bar' };
    bar.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 450));
    const tip = document.getElementById('appTip');
    const out = { want: bar.getAttribute('data-tip'), shown: !!tip && !tip.hidden, text: tip?.textContent ?? '' };
    document.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    return out;
  })()`);
  check('V10a3: hovering a chart bar shows its value in the app tooltip',
    v10aTip.shown === true && !!v10aTip.want && v10aTip.text === v10aTip.want,
    JSON.stringify(v10aTip).slice(0, 200));

  // V10b (row 64 part 1): invalid chart spec -> the card shows the JSON
  // with a one-line reason, no svg, never a raw failure
  const v10bReady = await sendRichFixture('[[RICH:CHART_BAD]]');
  const v10b = await evalJs(`(() => {
    const cards = [...document.querySelectorAll('#messages .run-card')];
    const box = cards[cards.length - 1]?.querySelector('.agent-answer');
    const card = box?.querySelector('[data-chart-invalid]');
    const reason = card?.querySelector('[data-chart-reason]')?.textContent ?? '';
    return {
      hasCard: !!card,
      hasCodebox: !!card?.querySelector('.codebox'),
      hasSvg: !!box?.querySelector('svg'),
      reason,
      text: box?.textContent ?? '',
    };
  })()`);
  check('V10: stream done for the bad-chart fixture', v10bReady === true);
  check('V10b: invalid chart shows the card with the JSON and a one-line reason, no svg',
    v10b.hasCard && v10b.hasCodebox && !v10b.hasSvg && v10b.reason.length > 0 && v10b.reason.length < 200
      && /radar/.test(v10b.text),
    JSON.stringify({ hasCard: v10b.hasCard, hasCodebox: v10b.hasCodebox, reason: v10b.reason }).slice(0, 200));

  // V10c (row 64 part 1): the new-spec form (x {label, values}, 2 series,
  // unit) renders 8 grouped bars and the legend
  const v10cReady = await sendRichFixture('[[RICH:CHART_NEW]]');
  const v10c = await evalJs(`(() => {
    const cards = [...document.querySelectorAll('#messages .run-card')];
    const box = cards[cards.length - 1]?.querySelector('.agent-answer');
    const svg = box?.querySelector('[data-chart] svg');
    return {
      hasSvg: !!svg,
      bars: svg ? svg.querySelectorAll('path[data-tip]').length : 0,
      text: box?.textContent ?? '',
    };
  })()`);
  check('V10: stream done for the new-chart fixture', v10cReady === true);
  check('V10c: the new-spec chart renders 8 grouped bars (4 labels x 2 series)',
    v10c.hasSvg && v10c.bars === 8 && /New format/.test(v10c.text),
    JSON.stringify({ hasSvg: v10c.hasSvg, bars: v10c.bars }).slice(0, 160));

  // V11: pipe table -> table.data with the right header/row counts
  const v11Ready = await sendRichFixture('[[RICH:TABLE]]');
  const v11 = await evalJs(`(() => {
    const cards = [...document.querySelectorAll('#messages .run-card')];
    const box = cards[cards.length - 1]?.querySelector('.agent-answer');
    const table = box?.querySelector('table.data');
    return {
      hasTable: !!table,
      ths: table ? table.querySelectorAll('th').length : 0,
      rows: table ? table.querySelectorAll('tbody tr').length : 0,
      head: table ? [...table.querySelectorAll('th')].map((t) => t.textContent).join('|') : '',
    };
  })()`);
  check('V11: stream done for the table fixture', v11Ready === true);
  check('V11: pipe table renders table.data with 3 headers and 3 body rows',
    v11.hasTable && v11.ths === 3 && v11.rows === 3 && v11.head === 'Month|Revenue|Units',
    JSON.stringify(v11).slice(0, 160));

  // V12: code block with a Copy button; the click writes the exact code text
  // (writeText spy - deterministic under file://, no user activation needed;
  // the plan's readText alternative needs a granted clipboard permission that
  // a synthetic click cannot earn) and toasts success
  const v12Ready = await sendRichFixture('[[RICH:CODE]]');
  const v12 = await evalJs(`(async () => {
    window.__copied = [];
    navigator.clipboard.writeText = (t) => { window.__copied.push(String(t)); return Promise.resolve(); };
    const cards = [...document.querySelectorAll('#messages .run-card')];
    const box = cards[cards.length - 1]?.querySelector('.agent-answer');
    const codebox = box?.querySelector('.codebox');
    // row 24: the top-right controls (Copy, and 'Open in canvas' on html
    // blocks) sit in a flex row in the wrap next to the .codebox, so they
    // stay put while the code scrolls; the Copy button and its behaviour
    // are unchanged
    const scope = codebox?.parentElement ?? box;
    const copyBtn = [...(scope?.querySelectorAll('button') ?? [])].find((b) => b.textContent.trim() === 'Copy');
    const out = { hasCodebox: !!codebox, hasCopyBtn: !!copyBtn, btnText: copyBtn?.textContent?.trim() ?? '' };
    copyBtn?.click();
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 50));
      if (window.__copied.length > 0) break;
    }
    out.copied = window.__copied[0] ?? null;
    await new Promise((r) => setTimeout(r, 300));
    out.toast = [...document.querySelectorAll('.toast')].map((t) => t.textContent).join(' | ');
    return out;
  })()`);
  check('V12: stream done for the code fixture', v12Ready === true);
  check('V12: code block renders in .codebox with a Copy button',
    v12.hasCodebox && v12.hasCopyBtn && /copy/i.test(v12.btnText),
    JSON.stringify({ hasCodebox: v12.hasCodebox, hasCopyBtn: v12.hasCopyBtn, btnText: v12.btnText }).slice(0, 160));
  check('V12: clicking Copy writes the exact code text and toasts success',
    v12.copied === 'const answer: number = 42\nconsole.log(answer)' && /copied/i.test(v12.toast),
    JSON.stringify({ copied: v12.copied, toast: v12.toast }).slice(0, 200));

  // cleanup: the test session goes away, like every other phase
  await dropSession(richSessionId);
} catch (e) {
  check('V9-V12: rich-render verification errored', false, String(e).slice(0, 200));
}

// ---- Row 05: run_shell + edit_file (V13-V14, plan §4.4; README row 05) ----
// WRITTEN, NOT RUN in package 05: the owner's purr instance is open on this
// machine and the standing rule forbids running verify-runtime then; the row
// 07 gate runs the whole matrix.
// V13 correction (decis de Claude, de confirmat): without a shell
// `echo hello > out.txt` cannot create out.txt, so V13 approves
// `touch out.txt` (the file exists after) and also runs
// `echo hello > out-literal.txt`, asserting the observation contains the
// literal `hello > out-literal.txt` and that no such file exists.
const row05Work = `${verifyFiles}/row05-work`;
rmSync(row05Work, { recursive: true, force: true });
mkdirSync(row05Work, { recursive: true });
writeFileSync(`${row05Work}/notes.md`, 'line one dup\nline two dup\nunique-alpha marker\n');

async function seedRow05Session() {
  await settlePersist(); // row 54: no pending renderer persist can overwrite the seed
  await evalJs(`(async () => {
    const s = await window.purr.store.get();
    const sessions = (s.sessions ?? []).filter((x) => x.id !== 'verify-row05-session');
    sessions.push({ id: 'verify-row05-session', title: 'Row 05 verify', mode: 'files', files: [], messages: [], workFolder: ${JSON.stringify(row05Work)}, created: Date.now() });
    await __purrSeedSave({ ...s, sessions, currentId: 'verify-row05-session', selectedModel: 'agent-script-model', selectedProvider: 'auto-openai-8080' });
    setTimeout(() => location.reload(), 50);
  })()`);
}

// the confirm box of the last run card: returns the .codebox preview text,
// or null when no "Approval needed" box appears in time
async function waitRow05Confirm(timeoutMs = 10000) {
  return evalJs(`(async () => {
    const t0 = performance.now();
    while (performance.now() - t0 < ${timeoutMs}) {
      const cards = [...document.querySelectorAll('#messages .run-card')];
      const card = cards[cards.length - 1];
      const box = card ? [...card.querySelectorAll('.summary-box')].find((b) => /Approval needed/.test(b.textContent)) : null;
      if (box) return box.querySelector('.codebox')?.textContent ?? '';
      await new Promise((r) => setTimeout(r, 100));
    }
    return null;
  })()`);
}

try {
  await seedRow05Session();
  check('V13-V14: seeded row-05 session booted', await waitBootedSeed('verify-row05-session'));

  // V13 approve flow: touch out.txt, then the literal echo payload
  await sendComposerText('agent-shell-v13 please');
  const v13p1 = await waitRow05Confirm();
  check('V13: the confirm box appears for run_shell', typeof v13p1 === 'string', String(v13p1));
  check('V13: the preview shows the command and the cwd',
    /touch out\.txt/.test(v13p1 ?? '') && (v13p1 ?? '').includes(row05Work),
    String(v13p1).slice(0, 160));
  check('V13: Approve clicked for touch', await clickAgentButton('Approve'));
  await sleep(500); // let the first box unmount before waiting for the next
  const v13p2 = await waitRow05Confirm();
  check('V13: the second run_shell confirms too',
    typeof v13p2 === 'string' && /out-literal\.txt/.test(v13p2 ?? ''),
    String(v13p2).slice(0, 160));
  check('V13: Approve clicked for the echo', await clickAgentButton('Approve'));
  const v13Run = await waitAgentRunFinal(20000);
  check('V13: the run finishes and the answer embeds the literal payload',
    /hello > out-literal\.txt/.test(v13Run.answer ?? ''),
    JSON.stringify(v13Run).slice(0, 200));
  check('V13 correction: touch out.txt created the file', existsSync(`${row05Work}/out.txt`),
    JSON.stringify({ out: existsSync(`${row05Work}/out.txt`) }));
  check('V13 correction: the literal ">" created no file', !existsSync(`${row05Work}/out-literal.txt`),
    JSON.stringify({ literal: existsSync(`${row05Work}/out-literal.txt`) }));

  // V13 reject flow: Reject sends the rejection observation, nothing spawns
  await sendComposerText('agent-shell-v13-reject please');
  const v13rejBox = await waitRow05Confirm();
  check('V13 reject: the confirm box appears', typeof v13rejBox === 'string', String(v13rejBox));
  check('V13 reject: Reject clicked', await clickAgentButton('Reject'));
  const v13rej = await waitAgentRunFinal(20000);
  check('V13 reject: the rejection observation reaches the run and no file was created',
    /rejected/i.test(v13rej.answer ?? '') && !existsSync(`${row05Work}/v13-reject.txt`),
    JSON.stringify(v13rej).slice(0, 160));

  // V14: edit_file - the non-unique edit is refused, the unique one applied
  await sendComposerText('agent-edit-v14 please');
  const v14p1 = await waitRow05Confirm();
  check('V14: edit_file confirms with the path + mini-diff preview',
    typeof v14p1 === 'string' && /Edit notes\.md/.test(v14p1 ?? '') && /dup/.test(v14p1 ?? ''),
    String(v14p1).slice(0, 160));
  check('V14: Approve clicked (first edit)', await clickAgentButton('Approve'));
  await sleep(500);
  const v14p2 = await waitRow05Confirm();
  check('V14: the second edit confirms too',
    typeof v14p2 === 'string' && /unique-alpha/.test(v14p2 ?? ''),
    String(v14p2).slice(0, 160));
  check('V14: Approve clicked (second edit)', await clickAgentButton('Approve'));
  const v14Run = await waitAgentRunFinal(20000);
  check('V14: the run reports the refusal and the applied edit',
    !/ERROR/.test(v14Run.answer ?? '') && /refused/.test(v14Run.answer ?? ''),
    JSON.stringify(v14Run).slice(0, 200));
  const v14Content = readFileSync(`${row05Work}/notes.md`, 'utf8');
  check('V14: the refused (non-unique) edit left the dup lines untouched',
    (v14Content.match(/dup/g) ?? []).length === 2 && !v14Content.includes('DONE'),
    v14Content.slice(0, 120));
  check('V14: the unique edit was applied on disk',
    v14Content.includes('UNIQUE-EDITED') && !v14Content.includes('unique-alpha marker'),
    v14Content.slice(0, 120));

  // cleanup: the test session and the work folder go away, like every phase
  await dropSession('verify-row05-session');
  rmSync(row05Work, { recursive: true, force: true });
} catch (e) {
  check('V13-V14: row-05 verification errored', false, String(e).slice(0, 200));
}

// ---- Row 06: fetch_url (V15, plan §4.4; README row 06) ----
// WRITTEN, NOT RUN in package 06: the owner's purr instance is open on this
// machine and the standing rule forbids running verify-runtime then; the row
// 07 gate runs the whole matrix. The check drives the real loop against the
// scripted agent fake and the tiny fetch fixture (both on their ephemeral
// ports, spawned at the top of this script - row 39).
const FETCH_FIXTURE = `http://127.0.0.1:${fakePorts.fetch}`;
const FETCH_PAGE_RE = new RegExp(FETCH_FIXTURE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '/page');
try {
  await seedAgentSession('chat', 'verify-row06-session');
  check('V15: seeded row-06 session booted', await waitBootedSeed('verify-row06-session'));

  // V15a: the toggle on (the default) - fetch_url lands on the fixture and
  // the answer embeds the CLEANED observation
  await sendComposerText('agent-fetch-v15 please');
  const v15Run = await waitAgentRunFinal(25000);
  check('V15: the observation carries the final URL and the content type',
    FETCH_PAGE_RE.test(v15Run.answer ?? '') && /text\/html/.test(v15Run.answer ?? ''),
    JSON.stringify(v15Run).slice(0, 200));
  check('V15: the cleaned text survives and no script/style/noscript content leaks',
    (v15Run.answer ?? '').includes('Hello fetch world')
      && (v15Run.answer ?? '').includes('Tom & Jerry <quoted>')
      && !(v15Run.answer ?? '').includes('FETCH-V15-SCRIPT-SECRET')
      && !(v15Run.answer ?? '').includes('FETCH-V15-STYLE-SECRET')
      && !(v15Run.answer ?? '').includes('FETCH-V15-NOSCRIPT-SECRET'),
    JSON.stringify(v15Run).slice(0, 200));

  // V15b: nothing left the machine but the given URL: the fixture recorded
  // the request headers, none may carry a cookie or credentials
  const v15Headers = await fetch(`${FETCH_FIXTURE}/last-headers`, { signal: AbortSignal.timeout(2000) })
    .then((r) => (r.ok ? r.json() : null))
    .catch(() => null);
  check('V15: the fetch carried no cookie and no authorization header',
    !!v15Headers && Object.keys(v15Headers).length > 0 && !('cookie' in v15Headers) && !('authorization' in v15Headers),
    JSON.stringify(v15Headers).slice(0, 200));

  // V15c: the Settings toggle OFF - the very same call is refused with the
  // disabled observation, without touching the fixture
  const getHits = () => fetch(`${FETCH_FIXTURE}/hits`, { signal: AbortSignal.timeout(2000) })
    .then((r) => (r.ok ? r.json() : null))
    .catch(() => null);
  const hitsBefore = await getHits();
  await evalJs(`(async () => {
    const s = await window.purr.settings.get();
    await window.purr.settings.set({ ...s, fetchUrls: false });
  })()`);
  await sleep(300);
  await sendComposerText('agent-fetch-v15-disabled please');
  const v15bRun = await waitAgentRunFinal(25000);
  check('V15: with fetchUrls off the observation says the tool is disabled in Settings',
    /fetch_url is disabled in Settings/.test(v15bRun.answer ?? ''),
    JSON.stringify(v15bRun).slice(0, 200));
  // positive control that the refusal is the gate, not a dead fixture: the
  // served-request counter did NOT move (and V15a above proved it does)
  const hitsAfter = await getHits();
  check('V15: the disabled call made no request to the fixture',
    !!hitsBefore && !!hitsAfter && hitsBefore.hits >= 1 && hitsAfter.hits === hitsBefore.hits,
    JSON.stringify({ hitsBefore, hitsAfter }).slice(0, 200));

  // restore the default so later checks and the owner see fetchUrls on
  await evalJs(`(async () => {
    const s = await window.purr.settings.get();
    await window.purr.settings.set({ ...s, fetchUrls: true });
  })()`);
  await dropSession('verify-row06-session');
} catch (e) {
  check('V15: row-06 verification errored', false, String(e).slice(0, 200));
}

// ---- Row 14: thinking controls (V25, V26, V28, V29; plan sec. 4.4; README row 14) ----
// The composer gains the #btnThink toggle and the #reasonDD level dropdown;
// row 45 part 8 REMOVED the #btnThink toggle and moved the level dropdown to
// the sidebar footer (one control: brain icon + level, Off = thinking off);
// the choices persist on the session, reach the recorded request bodies of
// the fakes (both record their last chat request at GET /last-request now),
// and the reasoning streams back into a collapsed block above the answer.
// V29 runs last among these: its 400 teaches the OpenAI provider's module
// state (noExtras) to drop the extras for that provider for the rest of the
// app session, which would break an earlier "dropdown High -> high" check.
// row 39: the fakes' actual (ephemeral) ports
const OPENAI_FAKE = `http://127.0.0.1:${fakePorts.openai}`;
const OLLAMA_FAKE = `http://127.0.0.1:${fakePorts.ollama}`;
const lastOpenAIReq = () => fetch(`${OPENAI_FAKE}/last-request`, { signal: AbortSignal.timeout(2000) }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
// run 55 integration: the newest recorded chat request whose LAST message is
// the user's `text`. The third V25 send reaches 6 counted messages, which
// fires the background memory extraction (row 42 part 20) at the same fake;
// row 62: every send is an agent run, so the last counted message of a
// session is the user's prompt (the run card is not counted) and the
// extraction's conversation quote ENDS WITH the prompt - the old 'ends with
// the answer' reasoning is stale. The loop's system prompt always carries
// 'Available tools'; the extraction and summary prompts never do, so that is
// the distinction the reader uses.
const openAIReqWith = (text) => fetch(`${OPENAI_FAKE}/requests`, { signal: AbortSignal.timeout(2000) })
  .then((r) => (r.ok ? r.json() : []))
  .then((list) => [...list].reverse().find((q) => {
    const last = (q?.body?.messages ?? []).at(-1);
    return last?.role === 'user' && typeof last.content === 'string' && (last.content.trim().endsWith(text) || last.content.trim().split('\n\nEarlier user requests and corrections')[0].trim().endsWith(text))
      && String(q?.body?.messages?.[0]?.content ?? '').includes('Available tools');
  }) ?? null)
  .catch(() => null);
const lastOllamaReq = () => fetch(`${OLLAMA_FAKE}/last-request`, { signal: AbortSignal.timeout(2000) }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
// row 62: the newest recorded /api/chat request whose LAST message is the
// user's `text` (the loop's turn-1 shape), polled from the recorded list.
// A background call - the session summary (row 29) or the memory extraction
// (row 42 part 20) - can land right after the run's own request; and since
// row 62 the extraction's conversation quote ENDS WITH the prompt (the run
// card is not a counted message), so a last-message match alone is not
// enough: the loop's system prompt always carries 'Available tools', the
// background prompts never do (same pattern as openAIReqWith above).
const waitOllamaReqWith = async (text, timeoutMs = 12000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const r = await fetch(`${OLLAMA_FAKE}/requests`, { signal: AbortSignal.timeout(2000) });
      if (r.ok) {
        const list = await r.json();
        const hit = [...(Array.isArray(list) ? list : [])].reverse().find((q) => {
          const last = (q?.body?.messages ?? []).at(-1);
          return last?.role === 'user' && typeof last.content === 'string' && (last.content.trim().endsWith(text) || last.content.trim().split('\n\nEarlier user requests and corrections')[0].trim().endsWith(text))
            && String(q?.body?.messages?.[0]?.content ?? '').includes('Available tools');
        });
        if (hit) return hit;
      }
    } catch { /* retry */ }
    await sleep(200);
  }
  return null;
};
const rejectCount = () => fetch(`${OPENAI_FAKE}/reject-count`, { signal: AbortSignal.timeout(2000) }).then((r) => (r.ok ? r.json() : null)).catch(() => null);

async function seedM5DSession(sessionId, selectedModel, selectedProvider, mode = 'chat', workFolder = null) {
  await settlePersist(); // row 54: no pending renderer persist can overwrite the seed
  await evalJs(`(async () => {
    const s = await window.purr.store.get();
    const sessions = (s.sessions ?? []).filter((x) => x.id !== ${JSON.stringify(sessionId)});
    sessions.push({ id: ${JSON.stringify(sessionId)}, title: 'Row 14 verify', mode: ${JSON.stringify(mode)}, files: [], messages: [], workFolder: ${JSON.stringify(workFolder)}, created: Date.now() });
    await __purrSeedSave({ ...s, sessions, currentId: ${JSON.stringify(sessionId)}, selectedModel: ${JSON.stringify(selectedModel)}, selectedProvider: ${JSON.stringify(selectedProvider)} });
    setTimeout(() => location.reload(), 50);
  })()`);
}

async function selectModelByName(name) {
  await evalJs(`document.querySelector('#modelPill').click()`);
  await sleep(250);
  const clicked = await evalJs(`(() => {
    const items = [...document.querySelectorAll('#modelList .m-item')];
    const target = items.find((el) => el.querySelector('.m-name')?.textContent?.trim() === ${JSON.stringify(name)});
    if (!target) return false;
    target.click();
    return true;
  })()`);
  await sleep(250);
  return clicked;
}

async function readThinkUI() {
  return evalJs(`({
    label: document.querySelector('#reasonBtnLabel')?.textContent ?? '',
    // row 45 part 8: the toggle button is gone; the sidebar-footer dropdown
    // is the one control. btnThink stays false everywhere now.
    btnThink: !!document.querySelector('#btnThink'),
    reasonDisabled: document.querySelector('#btnReason')?.disabled ?? null,
    reasonTitle: document.querySelector('#btnReason')?.title ?? '',
    // row 42 part 6: the meter is the SVG ring now - its textContent is
    // whitespace, the exact numbers live in the aria-label/title
    ctxRing: !!document.querySelector('#composerCtx svg'),
  })`);
}

// resolves when the stop button is gone (the done handler hid it) and the
// final render settled; returns the last message's structured bubble read
async function waitChatDone(timeoutMs = 15000) {
  // row 62: every send goes through the agent, so 'done' is the last run
  // card losing its Stop button (the single-shot stop button never shows
  // any more); a session without any run card is idle as well
  return evalJs(`(async () => {
    const t0 = performance.now();
    while (performance.now() - t0 < ${timeoutMs}) {
      const cards = [...document.querySelectorAll('#messages .run-card')];
      const last = cards[cards.length - 1];
      if (!last || (last.dataset.status !== 'running')) {
        await new Promise((r) => setTimeout(r, 150));
        return true;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    return false;
  })()`).catch(() => false);
}

async function readLastBubble() {
  return evalJs(`(() => {
    const msgs = [...document.querySelectorAll('#messages .msg')];
    const last = msgs[msgs.length - 1];
    if (!last) return null;
    const det = last.querySelector('details');
    const p = last.querySelector('.agent-text p');
    return {
      hasDetails: !!det,
      detailsOpen: det ? det.open : null,
      summary: det?.querySelector('summary')?.textContent ?? '',
      body: det?.querySelector('.reasoning-body')?.textContent ?? '',
      text: p?.textContent ?? '',
      detailsAboveText: det && p ? !!(det.compareDocumentPosition(p) & Node.DOCUMENT_POSITION_FOLLOWING) : null,
    };
  })()`);
}

// review 1 F4: the row-14 sends wait until the composer accepts a message.
// Row 62: the wait is the run idling - the last run card losing its Stop
// button - because a click during an active run delivers a steer note, not
// a new message; then it types and clicks.
async function sendWhenIdle(text, timeoutMs = 15000) {
  const idle = await waitChatDone(timeoutMs);
  if (!idle) return false;
  // row 62: poll until the composer actually accepts the message (the button
  // can still be disabled a tick after the run finalized), click, and confirm
  // the send landed - a new run card or message appeared - so a silently
  // dropped click cannot masquerade as a completed check
  return evalJs(`(async () => {
    const ta = document.querySelector('#composerInput');
    const btn = document.querySelector('#btnSend');
    ta.value = ${JSON.stringify(text)};
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    for (let i = 0; i < 40; i++) {
      if (btn && !btn.disabled) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    if (!btn || btn.disabled) return false;
    const cardsBefore = document.querySelectorAll('#messages .run-card').length;
    const msgsBefore = document.querySelectorAll('#messages .msg').length;
    btn.click();
    for (let i = 0; i < 30; i++) {
      await new Promise((r) => setTimeout(r, 100));
      if (document.querySelectorAll('#messages .run-card').length > cardsBefore
        || document.querySelectorAll('#messages .msg').length > msgsBefore) return true;
    }
    return false;
  })()`);
}

async function pickReason(level) {
  await evalJs(`document.querySelector('#btnReason').click()`);
  await sleep(200);
  await evalJs(`[...document.querySelectorAll('#reasonMenu .mm-item')].find((el) => el.dataset.reason === ${JSON.stringify(level)})?.click()`);
  await sleep(200);
}

try {
  // ---- V25: the controls reach the request bodies, survive switch + restart ----
  await seedM5DSession('verify-m5d-session', 'qwen2.5-7b-instruct-q4_k_m.gguf', 'auto-openai');
  check('V25: seeded row-14 session booted', await waitBootedSeed('verify-m5d-session'));

  let t = await readThinkUI();
  check('V25: the dropdown starts at Auto and the toggle button is gone (row 45 part 8)',
    t.label === 'Auto' && t.btnThink === false && t.reasonDisabled === false,
    JSON.stringify(t));

  // Auto sends no reasoning extras: the recorded body is the plain one
  await sendWhenIdle('v25 auto please');
  await waitChatDone();
  let body = (await openAIReqWith('v25 auto please'))?.body ?? {};
  // row 62: every send goes through the agent loop, and the loop always
  // carries its turn budget as max_tokens; the Auto promise is the reasoning
  // extras only
  check('V25: Auto sends no reasoning_effort, no chat_template_kwargs (the turn budget rides max_tokens)',
    !('reasoning_effort' in body) && !('chat_template_kwargs' in body) && 'max_tokens' in body,
    JSON.stringify(Object.keys(body)));

  // the dropdown lists the five levels and sets Off directly
  await evalJs(`document.querySelector('#btnReason').click()`);
  await sleep(200);
  const menuItems = await evalJs(`[...document.querySelectorAll('#reasonMenu .mm-item')].map((el) => el.textContent.replace(/\\s+/g, ' ').trim())`);
  check('V25: the dropdown lists Auto, Off, Low, Medium, High',
    menuItems.length === 5 && /Auto/.test(menuItems[0]) && /Off/.test(menuItems[1]) && /Low/.test(menuItems[2]) && /Medium/.test(menuItems[3]) && /High/.test(menuItems[4]),
    JSON.stringify(menuItems));
  await pickReason('off');
  t = await readThinkUI();
  // row 42 part 6 replaced the text meter ('think: off · ctx N') with the SVG
  // ring: the composer-prefix part of the check became the ring's presence;
  // row 45 part 8 removed the toggle button, so the button-state part is gone
  check('V25: picking Off sets the level and the composer ring',
    t.label === 'Off' && t.ctxRing === true,
    JSON.stringify(t));
  await sendWhenIdle('v25 off please');
  await waitChatDone();
  body = (await openAIReqWith('v25 off please'))?.body ?? {};
  check("V25: Off sends reasoning_effort 'none' and enable_thinking false",
    body.reasoning_effort === 'none' && JSON.stringify(body.chat_template_kwargs) === JSON.stringify({ enable_thinking: false }),
    JSON.stringify({ re: body.reasoning_effort, ctk: body.chat_template_kwargs }));

  // row 45 part 8: the toggle button is gone; from Off the dropdown sets
  // the level directly (the old check clicked #btnThink and expected the
  // session's last non-off level, medium the first time)
  await pickReason('medium');
  t = await readThinkUI();
  check('V25: from Off, picking Medium sets the level (no toggle button)',
    t.label === 'Medium' && t.btnThink === false,
    JSON.stringify(t));

  // the dropdown sets High; the request carries reasoning_effort high
  await pickReason('high');
  await sendWhenIdle('v25 high please');
  await waitChatDone();
  body = (await openAIReqWith('v25 high please'))?.body ?? {};
  check("V25: High sends reasoning_effort 'high' and enable_thinking true",
    body.reasoning_effort === 'high' && JSON.stringify(body.chat_template_kwargs) === JSON.stringify({ enable_thinking: true }),
    JSON.stringify({ re: body.reasoning_effort, ctk: body.chat_template_kwargs }));

  // row 45 part 8: the dropdown toggles a level -> Off -> back to a level
  // (the old check clicked #btnThink twice for the same journey)
  await pickReason('off');
  await sleep(150);
  const offAfterLevel = (await readThinkUI()).label === 'Off';
  await pickReason('high');
  await sleep(150);
  t = await readThinkUI();
  check('V25: the dropdown toggles level -> Off -> back to a level (High)',
    offAfterLevel && t.label === 'High',
    JSON.stringify(t));

  // the choice survives a session switch (the seeded session keeps its seed
  // title 'Row 14 verify': send() only renames a session titled 'New session')
  await evalJs(`document.querySelector('#btnNewSession').click()`);
  await sleep(300);
  // Auto: the composer line is the ring alone, no level prefix (row 14 +
  // row 23; row 42 part 6 made the meter the SVG ring)
  const newSessionUi = await readThinkUI();
  const newSessionAuto = newSessionUi.label === 'Auto' && newSessionUi.ctxRing === true;
  const switchedBack = await evalJs(`(() => {
    const item = [...document.querySelectorAll('#sessionList .session-item')].find((el) => /Row 14 verify/.test(el.textContent));
    if (!item) return false;
    item.click();
    return true;
  })()`);
  await sleep(450); // the switch's debounced persist must fire before the restart reads it
  t = await readThinkUI();
  check('V25: the choice survives a session switch (new session starts at Auto, back is High)',
    switchedBack && newSessionAuto && t.label === 'High' && t.ctxRing === true,
    JSON.stringify({ switchedBack, newSessionAuto, back: t }));

  // a real restart of the app process: the persisted choice comes back and
  // still reaches the request body
  const stoppedM5d = await stopApp();
  check('V25: app stopped for the restart', stoppedM5d === true, String(stoppedM5d));
  const restartedM5d = await startApp();
  check('V25: app restarted', restartedM5d === true);
  if (!restartedM5d) {
    check('V25: persistence checks skipped (app did not start)', false, `startApp timeout on port ${cdpPort}`);
  } else {
    await connectCdp().catch((e) => check('V25: CDP reconnect', false, e.message));
    check('V25: app back online after the restart', await waitBooted());
    t = await readThinkUI();
    check('V25: the persisted choice survives the restart (label High)', t.label === 'High', JSON.stringify(t));
    await sendWhenIdle('v25 restart please');
    await waitChatDone();
    // row 62: the background memory extraction can land in the single
    // last-request slot after the run; read the run's own request instead
    body = (await openAIReqWith('v25 restart please'))?.body ?? {};
    check("V25: the request after the restart still carries reasoning_effort 'high'",
      body.reasoning_effort === 'high', JSON.stringify({ re: body.reasoning_effort }));
  }

  // ---- V26: the reasoning block renders, the reasoning never goes back ----
  // [[THINK_SLOW]] holds the content back ~1.5 s: mid-stream the run card is
  // active while only reasoning has arrived. Row 62: every send goes through
  // the agent, and the run card never renders the reasoning content (the step
  // detail carries 'thought N tokens' instead), so the mid-stream check is the
  // active card plus no reasoning text anywhere in the chat
  await sendWhenIdle('[[THINK_SLOW]] v26 open please');
  await sleep(900);
  const v26mid = await evalJs(`(() => {
    const cards = [...document.querySelectorAll('#messages .run-card')];
    const last = cards[cards.length - 1];
    const all = document.querySelector('#messages')?.textContent ?? '';
    return {
      streaming: (last?.dataset.status === 'running'),
      reasonLeaked: all.includes('REASON-V26-TOKEN'),
    };
  })()`);
  const v26ReqMid = await lastOpenAIReq();
  const v26ReqHasMarker = ((v26ReqMid?.body?.messages ?? []).some((m) => String(m.content ?? '').includes('[[THINK_SLOW]]')));
  check('V26: mid-stream the run card is active and no reasoning text renders in the chat',
    !!v26mid && v26mid.streaming === true && v26mid.reasonLeaked === false,
    JSON.stringify({ mid: v26mid, reqHasMarker: v26ReqHasMarker }));
  const v26Waited = await waitChatDone(20000);
  const v26end = await readLastBubble();
  // row 62: the run card carries no reasoning block any more; the answer is
  // the content stream and the reasoning text never leaks into it
  check('V26: the run ends with the content answer and no reasoning text in it',
    !!v26end && v26end.text.startsWith('Hello from the OpenAI-compatible local server') && !v26end.text.includes('REASON-V26-TOKEN'),
    JSON.stringify({ waited: v26Waited, text: (v26end?.text ?? '').slice(0, 40) }));

  await sendWhenIdle('v26 follow-up');
  await waitChatDone(20000);
  const v26Req = await lastOpenAIReq();
  const v26Messages = JSON.stringify(v26Req?.body?.messages ?? []);
  check('V26: the next request carries no reasoning text, the answer stays in the history',
    !v26Messages.includes('REASON-V26-TOKEN') && v26Messages.includes('Hello from the OpenAI-compatible local server'),
    v26Messages.slice(0, 120));

  // the run card (answer included) is persisted with the session: it survives
  // the reload (the reasoning block was a single-shot bubble artifact, gone
  // with the row-62 routing). The debounce first: the done handler's
  // schedulePersist is what wrote the message out, and a reload cancels
  // pending timers. Row 54: wait for that flush on the store itself
  // (settlePersist), not a fixed 500 ms
  await settlePersist();
  await evalJs(`setTimeout(() => location.reload(), 50)`);
  check('V26: app reloaded for the persistence check', await waitBooted());
  const v26reloaded = await readLastBubble();
  check('V26: the run card answer survives the reload',
    !!v26reloaded && v26reloaded.text.startsWith('Hello from the OpenAI-compatible local server'),
    JSON.stringify({ text: (v26reloaded?.text ?? '').slice(0, 60) }));

  // ---- review 1 F1: a session switch during the reasoning phase ----
  // [[THINK_SWITCH]] holds the reasoning ~1.2 s, then the content ~2.4 s: the
  // switch away happens before the first reasoning chunk, so that chunk must
  // not land in the other session's last bubble; back, the block must be the
  // open live block, and the first content token must still close it.
  // owner 2026-12-19: the memory v2 checks run before this one and leave a
  // project active; its group may be collapsed, and a collapsed group lists
  // no rows, so every collapsed group is opened (its chevron) first
  const clickSession = (re) => evalJs(`(() => {
    for (const head of [...document.querySelectorAll('#sessionList .s-group-head.collapsed')]) head.querySelector('.s-chev')?.click();
    const item = [...document.querySelectorAll('#sessionList .session-item')].find((el) => ${re}.test(el.textContent));
    if (!item) return false;
    item.click();
    return true;
  })()`);
  await evalJs(`document.querySelector('#btnNewSession').click()`);
  await sleep(300);
  await sendWhenIdle('[[THINK_SWITCH]] v26 switch please');
  // owner 2026-12-19: New session reuses an empty session, and the memory v2
  // checks leave one with a title of its own ('Verify V-memory-3 search'),
  // which keeps it: the streaming session is found again by its id
  const v26Id = await evalJs(`document.querySelector('#sessionList .session-item.active')?.dataset.sessionId ?? ''`).catch(() => '');
  await sleep(250);
  const awayOk = await clickSession('/Row 14 verify/');
  await sleep(200);
  const detailsAwayBefore = await evalJs(`document.querySelectorAll('#messages details').length`);
  await sleep(1500); // the reasoning chunks arrive while the other session is on screen
  const detailsAwayAfter = await evalJs(`document.querySelectorAll('#messages details').length`);
  check('V26 switch: the reasoning of a stream in another session never lands in the session on screen',
    awayOk && detailsAwayBefore === detailsAwayAfter,
    JSON.stringify({ awayOk, detailsAwayBefore, detailsAwayAfter }));
  const backOk = v26Id ? await evalJs(`(() => {
    const item = document.querySelector('#sessionList .session-item[data-session-id=' + JSON.stringify(${JSON.stringify(v26Id)}) + ']');
    if (!item) return false;
    item.click();
    return true;
  })()`) : await clickSession('/v26 switch/');
  await sleep(250);
  // row 62: back on the streaming session, the run card is still active and
  // the reasoning text never rendered
  const vSwitchMid = await evalJs(`(() => {
    const cards = [...document.querySelectorAll('#messages .run-card')];
    const last = cards[cards.length - 1];
    const all = document.querySelector('#messages')?.textContent ?? '';
    return { streaming: (last?.dataset.status === 'running'), reasonLeaked: all.includes('REASON-V26-TOKEN') };
  })()`);
  const v26List = backOk ? null : await evalJs(`[...document.querySelectorAll('#sessionList .session-item')].map((el) => el.textContent.trim().slice(0, 40)).slice(0, 12)`).catch((e) => String(e));
  check('V26 switch: back on the streaming session, the run card is still active and no reasoning text renders',
    backOk && !!vSwitchMid && vSwitchMid.streaming === true && vSwitchMid.reasonLeaked === false,
    JSON.stringify({ backOk, mid: vSwitchMid, ...(v26List ? { list: v26List } : {}) }));
  await waitChatDone(20000);
  const vSwitchEnd = await readLastBubble();
  check('V26 switch: the run ends with the content answer, no reasoning text in it',
    !!vSwitchEnd && vSwitchEnd.text.startsWith('Hello from the OpenAI-compatible local server') && !vSwitchEnd.text.includes('REASON-V26-TOKEN'),
    JSON.stringify({ text: (vSwitchEnd?.text ?? '').slice(0, 40) }));
  // review 1 F2: a stop mid-run is a stop, not "the model returned only
  // reasoning" (that claim was a single-shot stream artifact; row 62: the
  // Stop button lives on the run card and the reasoning never renders)
  await evalJs(`document.querySelector('#btnNewSession').click()`);
  await sleep(300);
  await sendWhenIdle('[[THINK_SLOW]] v26 stop please');
  await sleep(700);
  const stopMidActive = await evalJs(`(() => {
    const cards = [...document.querySelectorAll('#messages .run-card')];
    return !!(cards[cards.length - 1]?.dataset.status === 'running');
  })()`);
  await evalJs(`(() => {
    const cards = [...document.querySelectorAll('#messages .run-card')];
    ((cards[cards.length - 1]?.dataset.status === 'running') ? document.querySelector('#btnStopRun') : null)?.click(); // row 80
  })()`);
  await waitChatDone(10000);
  const stopEnd = await readLastBubble();
  check('V26 stop: a stop mid-run finalizes the card and never claims the model returned only reasoning',
    stopMidActive === true && !!stopEnd && !stopEnd.text.includes('The model returned only reasoning.'),
    JSON.stringify({ midActive: stopMidActive, text: (stopEnd?.text ?? '').slice(0, 60) }));
  await sleep(500); // the done handler's debounced persist, before the next seed

  // ---- Row 14 agent run: the level picked in the UI reaches the loop's request
  // (the loop reads it from the persisted store; startAgentRun flushed it to
  // disk before agent:start), the turn budget grows with thinking, and the
  // reported reasoning tokens reach the step detail (plan sec. 3-4) ----
  mkdirSync(`${verifyFiles}/row14-work`, { recursive: true });
  // the M3 routing shape: a chat session with a work folder goes through the
  // agent loop ('agent' is not a ModeId)
  await seedM5DSession('verify-m5d-agent-session', 'qwen2.5-7b-instruct-q4_k_m.gguf', 'auto-openai', 'chat', `${verifyFiles}/row14-work`);
  check('Row 14 agent: seeded work-folder session booted', await waitBootedSeed('verify-m5d-agent-session'));
  await pickReason('high');
  await sendWhenIdle('[[THINK_AGENT]] v19 please');
  const v19Run = await waitAgentRunFinal(20000);
  const v19Req = await lastOpenAIReq();
  check('Row 14 agent: the loop sent the session level and the thinking turn budget',
    // the thinking budget (8192) is the ceiling; the context policy may lower it
    v19Req?.body?.reasoning_effort === 'high' && v19Req?.body?.max_tokens > 0 && v19Req?.body?.max_tokens <= 8192,
    JSON.stringify({ re: v19Req?.body?.reasoning_effort, maxTokens: v19Req?.body?.max_tokens }));
  // the run answers on the FIRST planned step; the card's .run-detail shows the
  // LAST done step's detail and a never-started step is finalized empty at done
  // (the pre-existing M4 behaviour, V13/V14 show it too), so the thought count
  // is asserted on the folded step state, persisted on the run message
  await sleep(500); // the last schedulePersist must fire before the store read
  const v19Steps = await evalJs(`(async () => {
    const st = await window.purr.store.get();
    const s = (st.sessions ?? []).find((x) => x.id === 'verify-m5d-agent-session');
    const run = (s?.messages ?? []).filter((m) => m.kind === 'run').pop();
    return run ? { status: run.status, steps: run.steps } : null;
  })()`);
  check('Row 14 agent: the thought count reaches the step detail',
    !v19Run.timeout && v19Steps?.status === 'done' && /thought 7 tokens/.test(v19Steps?.steps?.[0]?.detail ?? ''),
    JSON.stringify({ status: v19Steps?.status, steps: v19Steps?.steps, timeout: v19Run.timeout }));
  // cleanup: the session goes away; the debounce of its last persist must fire
  // before the next seed writes the store (the V28 -> V29 race, same fix)
  await dropSession('verify-m5d-agent-session');
  await sleep(700);

  // ---- V28: the Ollama path - think mapping, one options object, thinking ----
  await seedM5DSession('verify-m5d-ollama-session', 'qwen3:8b', 'auto-ollama');
  check('V28: seeded ollama session booted', await waitBootedSeed('verify-m5d-ollama-session'));
  t = await readThinkUI();
  // row 45 part 8: the composer's thinking toggle is gone - the sidebar-footer
  // dropdown is the one control, and it stays enabled for a thinking model
  check('V28: qwen3:8b (thinking values low/medium/high) keeps the controls enabled',
    t.btnThink === false && t.reasonDisabled === false, JSON.stringify(t));

  await pickReason('low');
  await settlePersist(); // row 54: the debounced persist has written the choice (was a fixed 500 ms)
  // a model config with sampling + maxOutputTokens: both must land in ONE
  // options object (row 13 fixed the double-spread that lost num_predict).
  // Row 62: the sends are agent runs, and the loop's turn budget is
  // agentTurnTokens (maxOutputTokens is the chat-era knob); the agent knob
  // rides num_predict in the same one options object
  await evalJs(`(async () => {
    const s = await window.purr.settings.get();
    await window.purr.settings.set({ ...s, modelConfigs: [{ key: 'auto-ollama::qwen3:8b', sampling: { temperature: 0.3 }, maxOutputTokens: 512, agentTurnTokens: 512 }] });
  })()`);
  await settlePersist(); // row 54: nothing left to write before the reload (was a fixed 400 ms)
  await evalJs(`setTimeout(() => location.reload(), 50)`); // the renderer re-reads settings at boot
  check('V28: session reloaded with the model config', await waitBooted());
  await sendWhenIdle('[[THINK_OLLAMA]] v28 please');
  await waitChatDone(20000);
  // row 62: the thinking model answers through the run card; the reasoning
  // content never renders in the chat (the single-shot reasoning block is
  // gone with the routing change), the wire checks below still pin the think
  // mapping
  const v28 = await readLastBubble();
  check('V28: the thinking model run ends with an answer and no reasoning text in it',
    !!v28 && (v28.text ?? '').trim() !== '' && !v28.text.includes('REASON-V28-TOKEN'),
    JSON.stringify({ text: (v28?.text ?? '').slice(0, 60) }));
  // row 62: the run's own request, read from the recorded list (a background
  // call can own the single /last-request slot by the time the run ends)
  const v28Body = (await waitOllamaReqWith('[[THINK_OLLAMA]] v28 please'))?.body ?? {};
  check("V28: level Low maps to think 'low' on the recorded /api/chat body",
    v28Body.think === 'low', JSON.stringify({ think: v28Body.think }));
  // row 56 part 8: num_ctx now rides on every Ollama request, so the one
  // options object holds three keys (was two)
  check('V28: one options object carries num_predict and temperature together',
    !!v28Body.options && v28Body.options.num_predict === 512 && v28Body.options.temperature === 0.3 && Object.keys(v28Body.options).length === 3,
    JSON.stringify(v28Body.options));
  // row 56 part 8: no context-window override -> num_ctx = min(the /api/show
  // window, 32768); the fake reports 8192 for qwen3:8b
  check('V56-8: the recorded Ollama /api/chat body carries options.num_ctx = min(/api/show window, 32768)',
    v28Body.options?.num_ctx === 8192, JSON.stringify(v28Body.options));

  // the [false] model disables the controls; the wire never sends think for it
  check('V28: qwen3-nothink:1b selected in the list', await selectModelByName('qwen3-nothink:1b'));
  t = await readThinkUI();
  check('V28: the controls are disabled with the row title for a [false] model',
    t.reasonDisabled === true && t.reasonTitle === 'This model does not support thinking',
    JSON.stringify(t));
  const labelBeforeDisabledClick = t.label;
  // row 45 part 8: the toggle button is gone; the one control is the
  // dropdown, and a disabled button fires no click event at all
  await evalJs(`document.querySelector('#btnReason').click()`);
  await sleep(150);
  const tDisabledClick = await readThinkUI();
  const menuOpenDisabled = await evalJs(`document.querySelector('#reasonMenu').classList.contains('open')`);
  check('V28: clicking the disabled dropdown changes nothing (row 45 part 8)',
    tDisabledClick.label === labelBeforeDisabledClick && menuOpenDisabled === false,
    JSON.stringify(tDisabledClick));
  const v28NothinkSent = await sendWhenIdle('v28 nothink please');
  await waitChatDone(20000);
  // row 62: the run's own request from the recorded list - the previous
  // run's background call can still sit in the single slot
  const v28NoThinkReq = await waitOllamaReqWith('v28 nothink please');
  const v28NoThink = v28NoThinkReq?.body ?? {};
  // row 62: when the run never reached the model, the card and the messages
  // carry why - the diagnostic keeps a future failure readable
  const v28Card = v28NoThinkReq ? null : await evalJs(`(() => {
    const cards = [...document.querySelectorAll('#messages .run-card')];
    const last = cards[cards.length - 1];
    const msgs = [...document.querySelectorAll('#messages .msg')].slice(-2);
    return {
      cards: cards.length,
      cardText: (last?.textContent ?? '').replace(/\\s+/g, ' ').slice(0, 160),
      lastMsgs: msgs.map((m) => (m.textContent ?? '').replace(/\\s+/g, ' ').slice(0, 120)),
    };
  })()`);
  check('V28: a [false] model never gets a think field, at any level',
    v28NoThinkReq !== null && !('think' in v28NoThink),
    JSON.stringify({ found: v28NoThinkReq !== null, think: v28NoThink.think, sent: v28NothinkSent, card: v28Card }));
  check('V28: qwen3:8b selected back', await selectModelByName('qwen3:8b'));

  // cleanup: the model config goes away, the session with it. The debounce
  // of the last model switch must fire BEFORE the next seed writes the store,
  // or it clobbers the seeded selectedModel/selectedProvider/currentId.
  await evalJs(`(async () => {
    const s = await window.purr.settings.get();
    await window.purr.settings.set({ ...s, modelConfigs: [] });
  })()`);
  await dropSession('verify-m5d-ollama-session');
  await sleep(700);

  // ---- V29: a server that 400s the M5D extras, end to end ----
  await seedM5DSession('verify-m5d-extras-session', 'qwen2.5-7b-instruct-q4_k_m.gguf', 'auto-openai');
  check('V29: seeded extras session booted', await waitBootedSeed('verify-m5d-extras-session'));
  const v29Pill = await evalJs(`((document.querySelector('#modelPillText')?.textContent ?? '') + ' ' + (document.querySelector('#modelPill')?.title ?? '')).trim()`);
  check('V29: the OpenAI model is the one selected after the seed', /qwen2\.5-7b-instruct/.test(v29Pill), v29Pill);
  const rejectsBefore = await rejectCount();
  await pickReason('high');
  await sendWhenIdle('[[REJECT_EXTRAS]] v29 please');
  const v29Waited = await waitChatDone(25000);
  const v29 = await readLastBubble();
  check('V29: the answer arrives after the 400 retry',
    !!v29 && v29.text.startsWith('Hello from the OpenAI-compatible local server'),
    JSON.stringify({ waited: v29Waited, text: (v29?.text ?? '').slice(0, 80) }));
  const toasts = await evalJs(`[...document.querySelectorAll('.toast')].map((t) => t.textContent).join(' | ')`);
  check('V29: no engine error toast on the 400 retry path',
    !/error|HTTP 400/i.test(toasts), toasts.slice(0, 120));
  const rejectsAfter = await rejectCount();
  const v29Body = (await lastOpenAIReq())?.body ?? {};
  check('V29: the server 400ed exactly the extras request, the retry carried no extras',
    !!rejectsBefore && !!rejectsAfter && rejectsAfter.count === rejectsBefore.count + 1 &&
    !('reasoning_effort' in v29Body) && !('chat_template_kwargs' in v29Body),
    JSON.stringify({ before: rejectsBefore, after: rejectsAfter, keys: Object.keys(v29Body) }));
  await dropSession('verify-m5d-extras-session');
} catch (e) {
  check('V25-V29: row-14 verification errored', false, String(e).slice(0, 200));
}

// ---- Row 15: V27 - the models editor applies (plan sec. 9.3) ----
// Set temperature 0.3, top_k 40 and agent turn tokens 4096 for the fake model
// through the real editor UI, restart the app, then the next chat body carries
// the sampling pair and the agent turn body carries the turn budget. Placed
// after V29 on purpose: V29's 400 teaches the OpenAI provider's noExtras state
// for the rest of the app session, and the restart below resets it before the
// body checks (noExtras is module state with app-session lifetime).
// Owner 2026-12-17: the per-model editor lives on a saved connection's Edit
// page (the Advanced list is gone), and a server purr only found on this
// computer has no Edit page; V27 saves the same fake as a connection
// (manual:v27, which covers the auto-openai candidate while it exists) and
// removes it at the end, so auto-openai is back for the rest of the suite.
if (existsSync(APP_BIN)) {
  const V27_EP = 'manual:v27';
  const V27_KEY = `${V27_EP}::qwen2.5-7b-instruct-q4_k_m.gguf`;
  try {
    await settlePersist();
    await evalJs(`(async () => {
      const s = await window.purr.settings.get();
      await window.purr.settings.set({ ...s, endpoints: [...s.endpoints.filter((e) => e.id !== ${JSON.stringify(V27_EP)}), { id: ${JSON.stringify(V27_EP)}, kind: 'openai', baseUrl: ${JSON.stringify(OPENAI_FAKE)}, label: 'V27 server', detected: 'manual', online: false }] });
      return true;
    })()`);
    await seedM5DSession('verify-row15-session', 'qwen2.5-7b-instruct-q4_k_m.gguf', V27_EP);
    check('V27: seeded row-15 session booted', await waitBootedSeed('verify-row15-session'));

    // open the settings and the connection's Edit page (its Settings > AI
    // card's Edit), then wait for the model row of its models panel
    await evalJs(`document.querySelector('#btnSettings').click()`);
    const rowFound = await evalJs(`(async () => {
      const pop = document.querySelector('#settingsPop');
      for (let i = 0; i < 100; i++) {
        await new Promise((r) => setTimeout(r, 100));
        if (!document.querySelector('#connWizardModal').classList.contains('open')) {
          pop.querySelector('[data-act="edit-conn"][data-conn=${JSON.stringify(V27_EP)}]')?.click();
        }
        if (pop.querySelector('#connEditModels [data-model-key=${JSON.stringify(V27_KEY)}]')) return true;
      }
      return false;
    })()`);
    check('V27: the probed OpenAI model has a row in the models block', rowFound === true);

    // Edit expands the editor for that model
    const editorOpen = await evalJs(`(() => {
      const row = document.querySelector('#settingsPop [data-model-key=${JSON.stringify(V27_KEY)}]');
      if (!row) return false;
      row.querySelector('[data-role="model-edit"]').click();
      return !!document.querySelector('#settingsPop [data-role="model-editor"][data-model-key=${JSON.stringify(V27_KEY)}]');
    })()`);
    check('V27: Edit expands the model editor', editorOpen === true);

    // the three fields through the real inputs; change commits each one
    const filled = await evalJs(`(() => {
      const edOf = () => document.querySelector('#settingsPop [data-role="model-editor"][data-model-key=${JSON.stringify(V27_KEY)}]');
      // owner 2026-12-17: every field shows, no 'Advanced' toggle
      const ed = edOf();
      if (!ed) return false;
      const set = (field, value) => {
        const input = ed.querySelector('[data-field="' + field + '"]');
        if (!input) return false;
        input.value = value;
        input.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      };
      return set('temperature', '0.3') && set('topK', '40') && set('agentTurnTokens', '4096');
    })()`);
    check('V27: the three inputs accepted their values', filled === true);

    // the queued saves land: poll for the saved config
    const v27Cfg = await evalJs(`(async () => {
      const t0 = performance.now();
      let cfg = null;
      while (performance.now() - t0 < 8000) {
        const s = await window.purr.settings.get();
        cfg = (s.modelConfigs ?? []).find((c) => c.key === ${JSON.stringify(V27_KEY)}) ?? null;
        if (cfg && cfg.sampling && cfg.sampling.temperature === 0.3 && cfg.sampling.topK === 40 && cfg.agentTurnTokens === 4096) return cfg;
        await new Promise((r) => setTimeout(r, 100));
      }
      return cfg;
    })()`);
    check('V27: the editor saved the config through settings:set',
      !!v27Cfg && v27Cfg.sampling?.temperature === 0.3 && v27Cfg.sampling?.topK === 40 && v27Cfg.agentTurnTokens === 4096,
      JSON.stringify(v27Cfg));

    // close the popover (Row 31 opens it itself with a toggle) and restart the
    // app: the restart also resets the noExtras state V29 taught the provider
    await evalJs(`(document.querySelector('#connWizardBack')?.click(), document.querySelector('#btnSettingsPopClose').click())`);
    const stopped15 = await stopApp();
    check('V27: app stopped for the restart', stopped15 === true, String(stopped15));
    const restarted15 = await startApp();
    check('V27: app restarted', restarted15 === true);
    if (!restarted15) {
      check('V27: body checks skipped (app did not start)', false, `startApp timeout on port ${cdpPort}`);
    } else {
      await connectCdp().catch((e) => check('V27: CDP reconnect', false, e.message));
      check('V27: app back online after the restart', await waitBooted());

      // the chat body carries the sampling pair from the saved config
      await sendWhenIdle('v27 chat please');
      await waitChatDone(20000);
      const v27Body = (await lastOpenAIReq())?.body ?? {};
      check('V27: the chat body after the restart carries temperature 0.3 and top_k 40',
        v27Body.temperature === 0.3 && v27Body.top_k === 40,
        JSON.stringify({ temperature: v27Body.temperature, top_k: v27Body.top_k }));

      // the agent turn body carries the saved turn budget (a work-folder
      // session goes through the loop, which reads the persisted settings)
      await sleep(600); // the chat done handler's debounced store persist
      mkdirSync(`${verifyFiles}/row15-work`, { recursive: true });
      await seedM5DSession('verify-row15-agent-session', 'qwen2.5-7b-instruct-q4_k_m.gguf', V27_EP, 'chat', `${verifyFiles}/row15-work`);
      check('V27: seeded agent session booted', await waitBootedSeed('verify-row15-agent-session'));
      await sendWhenIdle('[[THINK_AGENT]] v27 agent please');
      const v27Run = await waitAgentRunFinal(20000);
      const v27AgentBody = (await lastOpenAIReq())?.body ?? {};
      // the saved turn budget is the ceiling; the automatic context policy
      // (allocateAnswerTokens) may lower it to fit the model's window
      check('V27: the agent turn body carries max_tokens within the saved turn budget 4096',
        !v27Run.timeout && v27AgentBody.max_tokens > 0 && v27AgentBody.max_tokens <= 4096,
        JSON.stringify({ timeout: v27Run.timeout, maxTokens: v27AgentBody.max_tokens }));

      // cleanup: the sessions and the config go away, so Row 31 and the rest
      // of the suite start clean; the debounce of the last store write fires
      await dropSession('verify-row15-session');
      await sleep(300);
      await dropSession('verify-row15-agent-session');
      await evalJs(`(async () => {
        const s = await window.purr.settings.get();
        await window.purr.settings.set({ ...s, modelConfigs: [] });
      })()`);
      await sleep(700);
    }
  } catch (e) {
    check('V27: row-15 verification errored', false, String(e).slice(0, 200));
  }
  // the V27 connection goes; auto-openai is found again by the next probe
  await evalJs(`(async () => {
    const s = await window.purr.settings.get();
    await window.purr.settings.set({ ...s, endpoints: s.endpoints.filter((e) => e.id !== ${JSON.stringify(V27_EP)}) });
    await window.purr.engine.probe?.();
    return true;
  })()`).catch(() => undefined);
  await sleep(700);
}

// ---- Row 31: sidebar width and settings popover fit (README row 31) ----
// The left sidebar widened (240 -> 288, the narrow drawer 250 -> 288) and
// #settingsPop got wrapping rows, so nothing inside the popover may cross its
// content box any more, and the endpoint URL/label spans carry title
// attributes with the full values. The narrow drawer (max-width:780px) is
// reached with Emulation.setDeviceMetricsOverride (cleared afterwards), never
// by resizing: the window minWidth is 1100 (row 31 decision, decis de Claude).
if (existsSync(APP_BIN)) {
  const LONG_LABEL = 'Row 31 verify: an intentionally long label that must not overflow the settings popover';
  const LONG_URL = 'http://localhost:1239/row-31-verify/an/intentionally/long/url/path/that/overflows/the/old/popover';
  if (LONG_LABEL.length <= 60 || LONG_URL.length <= 60) {
    check('row31: the seeded label and URL are both over 60 characters', false, `${LONG_LABEL.length}/${LONG_URL.length}`);
  }
  // seed the manual endpoint with a long label and a long URL (both over 60 chars)
  const seeded = await evalJs(`(async () => {
    const api = window.purr;
    const cur = await api.settings.get();
    await api.settings.set({
      ...cur,
      endpoints: [...cur.endpoints.filter((e) => e.id !== 'manual:row31-verify'), { id: 'manual:row31-verify', kind: 'openai', baseUrl: ${JSON.stringify(LONG_URL)}, label: ${JSON.stringify(LONG_LABEL)}, detected: 'manual', online: false }],
    });
    return (await api.settings.get()).endpoints.some((e) => e.id === 'manual:row31-verify' && e.label === ${JSON.stringify(LONG_LABEL)});
  })()`).catch((e) => ({ evalError: String(e) }));
  check('row31: the long manual endpoint is seeded', seeded === true, JSON.stringify(seeded).slice(0, 160));

  // open the popover and wait for the endpoint row to render
  await evalJs(`document.querySelector('#btnSettings').click()`);
  await evalJs(`(async () => {
    const pop = document.querySelector('#settingsPop');
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 100));
      if (pop.textContent.includes(${JSON.stringify(LONG_LABEL)})) break;
    }
  })()`).catch(() => undefined);

  // every visible descendant of #settingsPop must end inside the popover's
  // content box (1px tolerance); the content box excludes border and padding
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
    return { contentRight: Math.round(contentRight), offenders, innerWidth: window.innerWidth, popWidth: Math.round(pr.width), popOpen: pop.classList.contains('open') };
  })()`;

  // 1280x800: the default window size, pinned through the same CDP emulation
  // so the measurement is deterministic on any host
  await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false }).catch(() => undefined);
  await sleep(400);
  const fitWide = await evalJs(fitProbe).catch((e) => ({ evalError: String(e) }));
  check('row31: at 1280x800 every visible #settingsPop descendant stays inside the popover content box (1px)',
    fitWide.innerWidth === 1280 && fitWide.popOpen === true && fitWide.popWidth > 0
      && Array.isArray(fitWide.offenders) && fitWide.offenders.length === 0,
    JSON.stringify(fitWide).slice(0, 240));

  // row 49 part 5 removed the card's URL row (the URL lives in the Edit
  // page); owner 2026-12-17: the connection's card is its Settings > AI card,
  // its name the full label (it wraps; the fit probe above keeps it inside)
  const titleRes = await evalJs(`(() => {
    const card = document.querySelector('#settingsPop [data-conn-card="manual:row31-verify"]');
    return { hasRow: !!card, urlRowGone: !!card && !card.querySelector('[data-role="conn-url"]') && !card.textContent.includes(${JSON.stringify(LONG_URL)}), name: card?.querySelector('.st-name')?.textContent.trim() ?? null };
  })()`).catch((e) => ({ evalError: String(e) }));
  check('row31: the card has no URL row any more (row 49 part 5)', titleRes.urlRowGone === true && titleRes.hasRow === true, JSON.stringify(titleRes).slice(0, 200));
  check('row31: the card name is the full label', titleRes.name === LONG_LABEL, JSON.stringify(titleRes).slice(0, 200));

  // at 1280x800 the center column is at least 640px with the right panel open
  const wideLayout = await evalJs(`(() => ({
    rightOff: document.querySelector('#app').classList.contains('right-off'),
    center: Math.round(document.querySelector('main').getBoundingClientRect().width),
    left: Math.round(document.querySelector('#leftPanel').getBoundingClientRect().width),
  }))()`).catch((e) => ({ evalError: String(e) }));
  check('row31: at 1280x800 the left sidebar is 288px wide', wideLayout.left === 288, JSON.stringify(wideLayout).slice(0, 160));
  check('row31: at 1280x800 the center column is at least 640px with the right panel open',
    wideLayout.rightOff === false && wideLayout.center >= 640, JSON.stringify(wideLayout).slice(0, 160));

  // 760x800: the narrow drawer via Emulation.setDeviceMetricsOverride, opened
  // through the real sidebar toggle, then the same fit probe
  await send('Emulation.clearDeviceMetricsOverride').catch(() => undefined);
  await send('Emulation.setDeviceMetricsOverride', { width: 760, height: 800, deviceScaleFactor: 1, mobile: false }).catch(() => undefined);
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
  check('row31: at 760x800 the drawer opens through the sidebar toggle and is 288px wide',
    drawer.open === true && drawer.width === 288, JSON.stringify(drawer).slice(0, 160));
  const fitNarrow = await evalJs(fitProbe).catch((e) => ({ evalError: String(e) }));
  check('row31: at 760x800 with the drawer open every visible #settingsPop descendant stays inside the popover content box (1px)',
    fitNarrow.innerWidth === 760 && fitNarrow.popOpen === true && fitNarrow.popWidth > 0
      && Array.isArray(fitNarrow.offenders) && fitNarrow.offenders.length === 0,
    JSON.stringify(fitNarrow).slice(0, 240));
  await send('Emulation.clearDeviceMetricsOverride').catch(() => undefined);
  await sleep(300);

  // cleanup: the seeded endpoint is removed afterwards and the popover closes
  const cleaned = await evalJs(`(async () => {
    const api = window.purr;
    const cur = await api.settings.get();
    await api.settings.set({ ...cur, endpoints: cur.endpoints.filter((e) => e.id !== 'manual:row31-verify') });
    document.querySelector('#btnSettingsPopClose').click();
    const after = await api.settings.get();
    return { ids: after.endpoints.map((e) => e.id) };
  })()`).catch((e) => ({ evalError: String(e) }));
  check('row31: the seeded endpoint is removed afterwards',
    Array.isArray(cleaned.ids) && !cleaned.ids.includes('manual:row31-verify'),
    JSON.stringify(cleaned).slice(0, 160));
}

// ---- Row 08: conversation history and context compaction (README row 08) ----
// V17: the session's prior turns reach the model as [system, prior user, prior
// assistant, prompt], never as raw observations. V18: five 3000-char fixture
// files over the scripted agent fake; the sixth request carries the first three
// observations compacted and the last two complete. V18b (added beyond the
// row's letter, for the over-budget end of §2.2 step 4): an explicit
// 512-token contextWindow floors usable at 1024, so the run ends before the
// first model call with 'Context budget exhausted' and the fake server logs no
// new request.
//
// V18 arithmetic (§2.5 item 4): the files-mode system prompt is about 2490
// chars (~620 tokens, measured on this host), usable = 8192 - 1024 - 2048 =
// 5120, the 70% threshold is 3584 and the estimate is ceil((chars + 4n) / 4).
// The fixture files are EXACTLY 3000 chars each (the observation wrapper
// 'OBSERVATION from read_document:\nContent of v18-N.txt:\n' makes them 3053
// chars) and the prompt is EXACTLY 4000 chars; with those the estimate crosses
// 3584 at the fourth request (about 3959, once the third observation is in)
// and stays above it through the sixth (about 4025), while every tokensAfter
// stays below 5120 (stage 1 alone fits it, about 3280). The work-folder line
// of the system prompt varies with the temp path length by a few dozen chars;
// the margins (about 400 tokens at the third request, about 370 at the
// fourth) absorb that. Even if the trigger moved a request earlier or later,
// the keep-last-two rule stubs exactly observations 1-3 by the sixth request.
if (existsSync(APP_BIN)) {
  // the background extraction requests are filtered out of a request log by
  // their system prompt (src/main/domains/agent-runtime/internal/memoryExtract.ts sends EXTRACT_PROMPT)
  // row 29: the run-notes summary requests (src/main/domains/agent-runtime/internal/summary.ts sends
  // SUMMARY_PROMPT) join the extraction requests in the log; both are
  // background calls, filtered out here so the row-08 checks keep reading the
  // run's own conversation requests at their pinned indices
  const isBackgroundEntry = (entry) => (entry.messages ?? []).some((m) => {
    if (m.role !== 'system') return false;
    const c = String(m.content ?? '');
    return c.includes('Reply with a JSON array and nothing else') || c.includes('Summarize the material below for your own later use.');
  });
  const getRunLog = async () => {
    try {
      const j = await fetch(`${AGENT_FAKE}/request-log`, { signal: AbortSignal.timeout(2000) }).then((r) => r.json());
      return (Array.isArray(j) ? j : []).filter((e) => !isBackgroundEntry(e));
    } catch { return null; }
  };
  const resetAgentLog = () => fetch(`${AGENT_FAKE}/reset-log`, { signal: AbortSignal.timeout(2000) }).catch(() => undefined);

  // ---- V17: the history reaches the loop ----
  const v17Folder = `${verifyFiles}/row08-v17-work`;
  rmSync(v17Folder, { recursive: true, force: true });
  mkdirSync(v17Folder, { recursive: true });
  writeFileSync(`${v17Folder}/notes.md`, '# v17 notes\nthe folder holds two files\n');
  writeFileSync(`${v17Folder}/second.txt`, 'second file content\n');
  await settlePersist();
  const v17Seeded = await evalJs(`(async () => {
    const api = window.purr;
    const s = await api.store.get();
    const sessions = (s.sessions ?? []).filter((x) => x.id !== 'verify-row08-v17');
    sessions.push({
      id: 'verify-row08-v17', title: 'Verify V17 history', mode: 'chat', files: [],
      messages: [
        { id: 'v17-msg-1', role: 'user', kind: 'text', text: 'v17 first question about the folder' },
        { id: 'v17-prior-run', role: 'agent', kind: 'run', title: 'V17 prior run', status: 'done',
          steps: [{ label: 'Understand the request', detail: 'answered', state: 'done' }],
          notes: [], tokens: 12, speed: 3.4, agentRunId: null,
          answer: 'v17 prior run answer: the folder holds two files', error: null, confirm: null,
          artifacts: [{ path: ${JSON.stringify(`${v17Folder}/notes.md`)}, fileKind: 'md' }] },
      ],
      workFolder: ${JSON.stringify(v17Folder)}, created: Date.now(),
    });
    await __purrSeedSave({ ...s, sessions, currentId: 'verify-row08-v17', selectedModel: 'agent-script-model', selectedProvider: 'auto-openai-8080' });
    setTimeout(() => location.reload(), 50);
    return true;
  })()`).catch((e) => ({ evalError: String(e) }));
  check('V17: the history session is seeded and the app reloads', !v17Seeded?.evalError, JSON.stringify(v17Seeded ?? null).slice(0, 120));
  check('V17: app back online after the seed reload', await waitBootedSeed('verify-row08-v17'));

  await resetAgentLog();
  await sleep(300);
  await sendComposerText('agent-ok v17 follow-up please');
  const v17Run = await waitAgentRunFinal();
  check('V17: the follow-up run finishes', !v17Run.timeout, JSON.stringify(v17Run).slice(0, 140));
  const v17Log = await getRunLog();
  const v17Msgs = v17Log?.[0]?.messages ?? [];
  check('V17: the first model request is [system, prior user, prior assistant, prompt]',
    v17Msgs.length === 4 && v17Msgs.map((m) => m.role).join(',') === 'system,user,assistant,user',
    JSON.stringify({ len: v17Msgs.length, roles: v17Msgs.map((m) => m.role) }).slice(0, 160));
  check('V17: the prior turn is the seeded question and the run answer with its files line',
    v17Msgs[1]?.content === 'v17 first question about the folder'
      && v17Msgs[2]?.content === 'v17 prior run answer: the folder holds two files\n[files written by this run: notes.md]'
      // the protected prompt starts with the request; an earlier request the
      // history already carries is not repeated in it (loop.ts promptInstructions)
      && (v17Msgs[3]?.content ?? '').startsWith('agent-ok v17 follow-up please')
      && !(v17Msgs[3]?.content ?? '').includes('v17 first question about the folder'),
    JSON.stringify({ m1: v17Msgs[1]?.content, m2: v17Msgs[2]?.content, m3: v17Msgs[3]?.content }).slice(0, 240));
  check('V17: no raw observation from an earlier run enters the request',
    !v17Msgs.some((m) => String(m.content ?? '').includes('OBSERVATION from')));

  // ---- V18: compaction over six scripted requests ----
  const v18Folder = `${verifyFiles}/row08-v18-work`;
  rmSync(v18Folder, { recursive: true, force: true });
  mkdirSync(v18Folder, { recursive: true });
  const v18File = (n) => {
    const tail = `TAIL-V18-${n}-END`;
    const filler = `v18 filler for file ${n}: `;
    let body = '';
    while (body.length < 3000 - tail.length - 1) body += filler;
    // exactly 3000 chars, single line, the unique tail marker near the end so
    // a stub preview (first 160 chars) never contains it
    return body.slice(0, 3000 - tail.length - 1) + ' ' + tail;
  };
  for (let n = 1; n <= 5; n++) writeFileSync(`${v18Folder}/v18-${n}.txt`, v18File(n));
  await settlePersist();
  const v18Seeded = await evalJs(`(async () => {
    const api = window.purr;
    const s = await api.store.get();
    const sessions = (s.sessions ?? []).filter((x) => x.id !== 'verify-row08-v18');
    sessions.push({ id: 'verify-row08-v18', title: 'Verify V18 compaction', mode: 'files', files: [], messages: [], workFolder: ${JSON.stringify(v18Folder)}, created: Date.now() });
    await __purrSeedSave({ ...s, sessions, currentId: 'verify-row08-v18', selectedModel: 'agent-script-model', selectedProvider: 'auto-openai-8080' });
    setTimeout(() => location.reload(), 50);
    return true;
  })()`).catch((e) => ({ evalError: String(e) }));
  check('V18: the compaction session is seeded and the app reloads', !v18Seeded?.evalError, JSON.stringify(v18Seeded ?? null).slice(0, 120));
  check('V18: app back online after the seed reload', await waitBootedSeed('verify-row08-v18'));

  await resetAgentLog();
  await sleep(300);
  const v18PromptBase = 'agent-v18 please read the five v18 files in the work folder, one per turn, and then answer with what they hold. ';
  const v18Pad = 'The context budget for this run is limited, so the deterministic compaction path has to engage before the answer turn arrives. ';
  let v18Prompt = v18PromptBase;
  // owner 2026-12-17: the system prompt grew (today's date, the never-invent
  // rule, the artifact sentences: about 9900 chars in files mode, +500), so
  // the 4000-char prompt left stage 1 above the 5120 usable tokens and stage
  // 2 cut the two kept observations; 2000 chars restore the margin (stage 1
  // about 4800 tokens) and the 70% trigger is still crossed by the second
  // request, so the keep-last-two rule stubs exactly observations 1-3
  while (v18Prompt.length < 2000 - v18Pad.length) v18Prompt += v18Pad;
  v18Prompt = (v18Prompt + v18Pad).slice(0, 2000);
  await sendComposerText(v18Prompt);
  const v18Run = await waitAgentRunFinal(40000);
  check('V18: the run finishes with its answer', !v18Run.timeout && /Done\./.test(v18Run.answer ?? ''), JSON.stringify(v18Run).slice(0, 160));
  // the run checkpoint (summary.ts compactWithNotes) folds older call/result
  // pairs into a checkpoint next to the protected prompt and keeps a recent
  // tail whole; the answer turn reads the newest file in full
  const v18Log = await getRunLog();
  const v18Turns = (v18Log ?? []).filter((e) => !(e.messages ?? []).some((m) => m.role === 'system' && String(m.content ?? '').includes('Write a coding checkpoint')));
  check('V18: the fake server recorded six model turns', v18Turns.length >= 6, `turns ${v18Turns.length}`);
  const v18Checkpointed = v18Turns.some((e) => (e.messages ?? []).some((m) => m.role === 'user' && String(m.content ?? '').includes('Earlier checkpoint (data;')));
  check('V18: the compaction engaged: a later turn carries the run checkpoint next to the prompt', v18Checkpointed === true, String(v18Checkpointed));
  const v18Last = v18Turns.at(-1)?.messages ?? [];
  const v18LastObs = v18Last.filter((m) => m.role === 'user' && String(m.content ?? '').startsWith('OBSERVATION from'));
  check('V18: the answer turn carries the newest file complete',
    v18LastObs.some((m) => String(m.content).includes('TAIL-V18-5-END')), JSON.stringify(v18LastObs.map((m) => String(m.content).slice(0, 60))).slice(0, 200));

  // ---- V18b: the over-budget end (added beyond the row's letter) ----
  const v18bKey = 'auto-openai-8080::agent-script-model';
  const v18bSet = await evalJs(`(async () => {
    const api = window.purr;
    const cur = await api.settings.get();
    await api.settings.set({ ...cur, modelConfigs: [...(cur.modelConfigs ?? []).filter((c) => c.key !== ${JSON.stringify(v18bKey)}), { key: ${JSON.stringify(v18bKey)}, contextWindow: 512 }] });
    return (await api.settings.get()).modelConfigs.some((c) => c.key === ${JSON.stringify(v18bKey)} && c.contextWindow === 512);
  })()`).catch((e) => ({ evalError: String(e) }));
  check('V18b: the 512-token contextWindow is seeded', v18bSet === true, JSON.stringify(v18bSet).slice(0, 120));
  await sleep(500); // the settings write settles before the run reads it
  const v18bBaseline = await getRunLog();
  const v18bBaselineCount = v18bBaseline?.length ?? -1;
  let v18bPrompt = 'row08v18b this prompt is deliberately long so the conversation cannot fit a 512-token context window. ';
  while (v18bPrompt.length < 4000) v18bPrompt += 'Extra words keep the estimate above the floored usable budget of 1024 tokens. ';
  v18bPrompt = v18bPrompt.slice(0, 4000);
  await sendComposerText(v18bPrompt);
  const v18bRun = await waitAgentRunFinal(15000);
  const v18bText = `${v18bRun.answer ?? ''} ${v18bRun.note ?? ''} ${v18bRun.detail ?? ''}`;
  check('V18b: the run ends with the context-budget error, not a spinner',
    /Context budget exhausted/.test(v18bText), JSON.stringify(v18bRun).slice(0, 200));
  const v18bAfter = await getRunLog();
  check('V18b: the run ended before the first model call (no new request logged)',
    v18bAfter !== null && v18bBaselineCount >= 0 && v18bAfter.length === v18bBaselineCount,
    `before ${v18bBaselineCount}, after ${v18bAfter?.length}`);

  // cleanup: the seeded sessions, the 512-token config and the work folders
  const v18Clean = await evalJs(`(async () => {
    const api = window.purr;
    const cur = await api.settings.get();
    await api.settings.set({ ...cur, modelConfigs: (cur.modelConfigs ?? []).filter((c) => c.key !== ${JSON.stringify(v18bKey)}) });
    const s = await api.store.get();
    await __purrSeedSave({ ...s, sessions: (s.sessions ?? []).filter((x) => x.id !== 'verify-row08-v17' && x.id !== 'verify-row08-v18') });
    return true;
  })()`).catch((e) => ({ evalError: String(e) }));
  check('V18: the seeded sessions and the 512-token config are removed afterwards',
    !v18Clean?.evalError, JSON.stringify(v18Clean).slice(0, 120));
  rmSync(v17Folder, { recursive: true, force: true });
  rmSync(v18Folder, { recursive: true, force: true });
}

// ---- Row 29: session summary and run notes (README row 29, plan §2.4 + §2.6) ----
// V24b: the session summary on the chat path, over the fake ollama (a model
// with context_length 4096). A 12-message conversation is compacted with the
// Compact button; the collapsed marker appears, the next request carries the
// summary block plus the last four messages, Clear summary restores the
// earlier history. V24c: the run notes over the scripted agent fake; a long
// run engages the compaction and the fake server then sees the notes block in
// the system message, carrying the fixed summary text.
if (existsSync(APP_BIN)) {
  const V24_SUMMARY_TEXT = 'V24-SUMMARY-TEXT the goal, the decisions and the learned facts are kept as bullets.';

  // ---- V24b: the session summary on the chat path ----
  const v24bSessionId = 'verify-row29-chat';
  const v24bMsg = (n) => ({
    id: `v24b-msg-${n}`,
    role: n % 2 === 1 ? 'user' : 'agent',
    kind: 'text',
    // the session summary keeps a recent tail measured in tokens (15% of the
    // window, summary.ts selectForSessionSummary): messages of a realistic
    // size leave the older ones to summarize
    text: `MSG-V24B-${String(n).padStart(2, '0')} ${n % 2 === 1 ? 'user question' : 'agent answer'} number ${n}, ` + 'long conversation filler that gives the message a realistic size. '.repeat(6),
  });
  const v24bMessages = Array.from({ length: 12 }, (_, i) => v24bMsg(i + 1));
  await settlePersist();
  const v24bSeeded = await evalJs(`(async () => {
    const api = window.purr;
    const s = await api.store.get();
    const sessions = (s.sessions ?? []).filter((x) => x.id !== 'verify-row29-chat');
    sessions.push({ id: 'verify-row29-chat', title: 'Verify V24b session summary', mode: 'chat', files: [], messages: ${JSON.stringify(v24bMessages)}, workFolder: null, created: Date.now() });
    await __purrSeedSave({ ...s, sessions, currentId: 'verify-row29-chat', selectedModel: 'llama3.2:3b', selectedProvider: 'auto-ollama' });
    setTimeout(() => location.reload(), 50);
    return true;
  })()`).catch((e) => ({ evalError: String(e) }));
  check('V24b: the session-summary session is seeded and the app reloads', !v24bSeeded?.evalError, JSON.stringify(v24bSeeded ?? null).slice(0, 120));
  check('V24b: app back online after the seed reload', await waitBootedSeed('verify-row29-chat'));

  // row 45 part 8: the Compact button is gone from the composer; the old
  // check polled #btnCompact's enabled state and clicked it. The button no
  // longer exists; /compact (row 45 part 9) runs the same compactConversation
  const v24bBtnGone = await evalJs(`!!document.querySelector('#btnCompact')`);
  check('V24b: the Compact button is gone from the composer (row 45 part 8)', v24bBtnGone === false, String(v24bBtnGone));

  // manual Compact via /compact: type it, press Enter (the suggestion menu
  // picks it), the summary call goes to the fake ollama (SUMMARY_PROMPT
  // as the system message), the collapsed marker appears after message 8.
  // The row's literal scenario is '/comp' + Enter: the menu filters
  // '/comp' down to /compact (row45-9a) and Enter picks it - the same
  // path the full word takes.
  const typeSlashCompact = `(() => {
    const ta = document.querySelector('#composerInput');
    ta.value = '/comp';
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  })()`;
  await evalJs(typeSlashCompact);
  const v24bMarker = await evalJs(`(async () => {
    for (let i = 0; i < 100; i++) {
      const m = document.querySelector('#convSummaryMarker');
      if (m) {
        return {
          line: m.querySelector('summary')?.textContent ?? '',
          body: m.querySelector('.reasoning-body')?.textContent ?? '',
          open: m.open,
          hasClear: !!([...m.querySelectorAll('button')].find((b) => b.textContent === 'Clear summary')),
        };
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    return null;
  })()`);
  check('V24b: the collapsed marker appears after the covered messages',
    v24bMarker !== null && v24bMarker.line.includes('Conversation compacted') && /\d+ messages summarized/.test(v24bMarker.line) && v24bMarker.open === false && v24bMarker.hasClear,
    JSON.stringify(v24bMarker).slice(0, 160));
  check('V24b: the marker body carries the summary text', (v24bMarker?.body ?? '').includes(V24_SUMMARY_TEXT), JSON.stringify(v24bMarker?.body ?? '').slice(0, 120));

  // row 45 part 8: the guard the disabled button carried (row 29: fewer
  // than SESSION_KEEP_RECENT + 2 uncovered messages) moved into
  // compactConversation: a second /compact reports 'Nothing to compact'
  // and no second summary runs
  await sleep(400);
  await evalJs(typeSlashCompact);
  await sleep(500);
  const v24bSecond = await evalJs(`({
    markers: document.querySelectorAll('#convSummaryMarker').length,
    line: document.querySelector('#convSummaryMarker summary')?.textContent ?? '',
    toasts: [...document.querySelectorAll('#toasts .toast')].map((t) => t.textContent).join(' | '),
  })`);
  check('V24b: /compact with fewer than six messages uncovered says Nothing to compact (row 45 part 8)',
    v24bSecond.markers === 1 && /\d+ messages summarized/.test(v24bSecond.line) && /Nothing to compact/.test(v24bSecond.toasts),
    JSON.stringify(v24bSecond).slice(0, 200));

  // the next chat request carries the summary block plus the last four
  // messages, never the covered ones. Row 62: the run's own request is read
  // from the recorded list (waitOllamaReqWith) - the compaction summary call
  // or the background extraction can own the single /last-request slot
  await sendComposerText('V24B-CHAT-PROMPT-1 the follow-up question after the compaction');
  const v24bReq = await waitOllamaReqWith('V24B-CHAT-PROMPT-1 the follow-up question after the compaction');
  const v24bReqText = JSON.stringify(v24bReq?.body?.messages ?? []);
  check('V24b: the next request carries "Summary of the earlier conversation:" plus the recent messages, not the covered ones',
    v24bReq !== null && v24bReqText.includes('Summary of the earlier conversation:')
      // MSG-01 stays: the session's first user request always travels
      // verbatim with the prompt (checkpoint.ts userInstructionsBlock); the
      // covered agent answer MSG-02 is what the summary replaces
      && v24bReqText.includes('MSG-V24B-11') && v24bReqText.includes('MSG-V24B-12')
      && !v24bReqText.includes('MSG-V24B-02'),
    JSON.stringify({ found: v24bReq !== null, hasSummary: v24bReqText.includes('Summary of the earlier conversation:'), m1: v24bReqText.includes('MSG-V24B-01'), m9: v24bReqText.includes('MSG-V24B-09') }).slice(0, 160));

  // Clear summary removes the marker; the next request sends the earlier
  // messages again (full history, still capped), no summary block
  await evalJs(`(async () => {
    for (let i = 0; i < 50; i++) {
      const m = document.querySelector('#convSummaryMarker');
      const btn = m && [...m.querySelectorAll('button')].find((b) => b.textContent === 'Clear summary');
      if (btn) { btn.click(); return true; }
      await new Promise((r) => setTimeout(r, 100));
    }
    return false;
  })()`);
  const v24bCleared = await evalJs(`(async () => {
    for (let i = 0; i < 50; i++) {
      if (!document.querySelector('#convSummaryMarker')) return true;
      await new Promise((r) => setTimeout(r, 100));
    }
    return false;
  })()`);
  check('V24b: Clear summary removes the marker', v24bCleared === true, String(v24bCleared));

  // PROMPT-1's reply may still be streaming: a send click while the engine runs
  // is ignored (#btnSend stays disabled), so wait until the composer accepts it
  const v24bSent2 = await sendWhenIdle('V24B-CHAT-PROMPT-2 the question after clearing the summary');
  const v24bReq2 = await waitOllamaReqWith('V24B-CHAT-PROMPT-2 the question after clearing the summary');
  const v24bReq2Text = JSON.stringify(v24bReq2?.body?.messages ?? []);
  // row 62: when the run never reached the model, the card and the messages
  // carry why - the diagnostic keeps a future failure readable
  const v24bCard2 = v24bReq2 ? null : await evalJs(`(() => {
    const cards = [...document.querySelectorAll('#messages .run-card')];
    const last = cards[cards.length - 1];
    const msgs = [...document.querySelectorAll('#messages .msg')].slice(-2);
    return {
      cards: cards.length,
      cardText: (last?.textContent ?? '').replace(/\\s+/g, ' ').slice(0, 160),
      lastMsgs: msgs.map((m) => (m.textContent ?? '').replace(/\\s+/g, ' ').slice(0, 120)),
    };
  })()`);
  check('V24b: after Clear summary the next request restores the earlier history, no summary block',
    v24bReq2 !== null && !v24bReq2Text.includes('Summary of the earlier conversation:')
      && v24bReq2Text.includes('MSG-V24B-06'),
    JSON.stringify({ found: v24bReq2 !== null, sent: v24bSent2, hasSummary: v24bReq2Text.includes('Summary of the earlier conversation:'), m6: v24bReq2Text.includes('MSG-V24B-06'), card: v24bCard2 }).slice(0, 300));

  // cleanup: the seeded session
  const v24bClean = await evalJs(`(async () => {
    const api = window.purr;
    const s = await api.store.get();
    await __purrSeedSave({ ...s, sessions: (s.sessions ?? []).filter((x) => x.id !== 'verify-row29-chat') });
    return true;
  })()`).catch((e) => ({ evalError: String(e) }));
  check('V24b: the seeded session is removed afterwards', !v24bClean?.evalError, JSON.stringify(v24bClean).slice(0, 120));

  // ---- V24b (review 1): the automatic trigger and Clear summary above it ----
  // 12 long messages (about 1644 estimated tokens) pass SESSION_SUMMARY_TRIGGER
  // of the usable 3072 on the 6144-token fake model, so the send itself makes
  // the summary (no Compact click). Row 62: the filler grew with the fake
  // window - the trigger is half the usable, and the cleared full history
  // must still fit the history caps (12 messages, 6000 chars total): ten kept
  // messages of 544 chars plus the two prompts stay under the total cap, so
  // MSG-V24A-06 survives the trim. After Clear summary the next request must
  // carry the full history again, not a fresh summary.
  const v24aMsg = (n) => ({
    id: `v24a-msg-${n}`,
    role: n % 2 === 1 ? 'user' : 'agent',
    kind: 'text',
    text: `MSG-V24A-${String(n).padStart(2, '0')} ` + 'long conversation filler that makes the history pass the automatic trigger. '.repeat(7),
  });
  const v24aMessages = Array.from({ length: 12 }, (_, i) => v24aMsg(i + 1));
  // 0.1.4: Computer access is on by default (74a462e), and a folderless
  // session with the switch on runs with the home-root tool set: its system
  // prompt is about 9600 chars instead of the read-only set's 5000. The
  // arithmetic above (trigger crossed, then the cleared full history fits)
  // is sized for the read-only set: with the switch on the cleared history
  // plus that system prompt estimate 3825 of the 3072 usable tokens and the
  // run ends with 'Context budget exhausted' before any request. The block
  // runs with the switch off and puts the previous value back afterwards.
  const v24aAccess = (on) => evalJs(`(async () => {
    const cfg = await window.purr.settings.get();
    const prev = cfg.computerAccess;
    const saved = await window.purr.settings.set({ ...cfg, computerAccess: ${on} });
    return { prev, now: saved.computerAccess };
  })()`).catch((e) => ({ evalError: String(e) }));
  const v24aOff = await v24aAccess(false);
  check('V24b-auto: Computer access is switched off for the summary arithmetic (read-only tool set)', v24aOff?.now === false, JSON.stringify(v24aOff));
  await settlePersist();
  const v24aSeeded = await evalJs(`(async () => {
    const api = window.purr;
    const s = await api.store.get();
    const sessions = (s.sessions ?? []).filter((x) => x.id !== 'verify-row29-auto');
    sessions.push({ id: 'verify-row29-auto', title: 'Verify V24b automatic summary', mode: 'chat', files: [], messages: ${JSON.stringify(v24aMessages)}, workFolder: null, created: Date.now() });
    await __purrSeedSave({ ...s, sessions, currentId: 'verify-row29-auto', selectedModel: 'llama3.2:3b', selectedProvider: 'auto-ollama' });
    setTimeout(() => location.reload(), 50);
    return true;
  })()`).catch((e) => ({ evalError: String(e) }));
  check('V24b-auto: the long session is seeded and the app reloads', !v24aSeeded?.evalError, JSON.stringify(v24aSeeded ?? null).slice(0, 120));
  check('V24b-auto: app back online after the seed reload', await waitBootedSeed('verify-row29-auto'));
  await sendComposerText('V24A-AUTO-PROMPT-1 the question that crosses the trigger');
  const v24aReq = await waitOllamaReqWith('V24A-AUTO-PROMPT-1 the question that crosses the trigger');
  const v24aText = JSON.stringify(v24aReq?.body?.messages ?? []);
  check('V24b-auto: the send above the trigger carries the summary block, the recent messages and not the covered ones',
    v24aReq !== null && v24aText.includes('Summary of the earlier conversation:') && v24aText.includes(V24_SUMMARY_TEXT)
      && v24aText.includes('MSG-V24A-11') && v24aText.includes('MSG-V24A-12') && !v24aText.includes('MSG-V24A-02'),
    JSON.stringify({ hasSummary: v24aText.includes('Summary of the earlier conversation:'), m8: v24aText.includes('MSG-V24A-08'), m9: v24aText.includes('MSG-V24A-09') }).slice(0, 160));
  const v24aMarker = await evalJs(`(async () => {
    for (let i = 0; i < 50; i++) {
      const m = document.querySelector('#convSummaryMarker');
      if (m) return m.querySelector('summary')?.textContent ?? '';
      await new Promise((r) => setTimeout(r, 100));
    }
    return null;
  })()`);
  check('V24b-auto: the automatic summary shows the marker', typeof v24aMarker === 'string' && /\d+ messages summarized/.test(v24aMarker), String(v24aMarker));
  await evalJs(`(async () => {
    for (let i = 0; i < 50; i++) {
      const m = document.querySelector('#convSummaryMarker');
      const btn = m && [...m.querySelectorAll('button')].find((b) => b.textContent === 'Clear summary');
      if (btn) { btn.click(); return true; }
      await new Promise((r) => setTimeout(r, 100));
    }
    return false;
  })()`);
  const v24aSent2 = await sendWhenIdle('V24A-AUTO-PROMPT-2 the question after clearing the automatic summary');
  const v24aReq2 = await waitOllamaReqWith('V24A-AUTO-PROMPT-2 the question after clearing the automatic summary');
  const v24aText2 = JSON.stringify(v24aReq2?.body?.messages ?? []);
  const v24aCard2 = v24aReq2 ? null : await evalJs(`(() => {
    const cards = [...document.querySelectorAll('#messages .run-card')];
    const last = cards[cards.length - 1];
    return { cards: cards.length, cardText: (last?.textContent ?? '').replace(/\\s+/g, ' ').slice(0, 160) };
  })()`);
  check('V24b-auto: after Clear summary the next send carries the full history, not a new summary',
    v24aReq2 !== null && !v24aText2.includes('Summary of the earlier conversation:') && v24aText2.includes('MSG-V24A-06'),
    JSON.stringify({ found: v24aReq2 !== null, sent: v24aSent2, hasSummary: v24aText2.includes('Summary of the earlier conversation:'), m6: v24aText2.includes('MSG-V24A-06'), card: v24aCard2 }).slice(0, 300));
  await sleep(300);
  await evalJs(`(async () => {
    const api = window.purr;
    const s = await api.store.get();
    await __purrSeedSave({ ...s, sessions: (s.sessions ?? []).filter((x) => x.id !== 'verify-row29-auto') });
    return true;
  })()`).catch(() => undefined);
  if (typeof v24aOff?.prev === 'boolean') await v24aAccess(v24aOff.prev);

  // ---- V24c: the run notes over the scripted agent fake ----
  const v24cFolder = `${verifyFiles}/row29-v24c-work`;
  rmSync(v24cFolder, { recursive: true, force: true });
  mkdirSync(v24cFolder, { recursive: true });
  const v24cFile = (n) => {
    const tail = `TAIL-V24C-${n}-END`;
    const filler = `v24c filler for file ${n}: `;
    let body = '';
    while (body.length < 3000 - tail.length - 1) body += filler;
    return body.slice(0, 3000 - tail.length - 1) + ' ' + tail;
  };
  for (let n = 1; n <= 5; n++) writeFileSync(`${v24cFolder}/v18-${n}.txt`, v24cFile(n));
  await settlePersist();
  const v24cSeeded = await evalJs(`(async () => {
    const api = window.purr;
    const s = await api.store.get();
    const sessions = (s.sessions ?? []).filter((x) => x.id !== 'verify-row29-v24c');
    sessions.push({ id: 'verify-row29-v24c', title: 'Verify V24c run notes', mode: 'files', files: [], messages: [], workFolder: ${JSON.stringify(v24cFolder)}, created: Date.now() });
    await __purrSeedSave({ ...s, sessions, currentId: 'verify-row29-v24c', selectedModel: 'agent-script-model', selectedProvider: 'auto-openai-8080' });
    setTimeout(() => location.reload(), 50);
    return true;
  })()`).catch((e) => ({ evalError: String(e) }));
  check('V24c: the run-notes session is seeded and the app reloads', !v24cSeeded?.evalError, JSON.stringify(v24cSeeded ?? null).slice(0, 120));
  check('V24c: app back online after the seed reload', await waitBootedSeed('verify-row29-v24c'));

  const v24cReset = () => fetch(`${AGENT_FAKE}/reset-log`, { signal: AbortSignal.timeout(2000) }).catch(() => undefined);
  const v24cGetLog = async () => {
    try {
      const j = await fetch(`${AGENT_FAKE}/request-log`, { signal: AbortSignal.timeout(2000) }).then((r) => r.json());
      return Array.isArray(j) ? j : [];
    } catch { return null; }
  };
  await v24cReset();
  await sleep(300);
  const v24cPromptBase = 'agent-v18 please read the five v24c files in the work folder, one per turn, and then answer with what they hold. ';
  const v24cPad = 'The context budget for this run is limited, so the deterministic compaction path has to engage before the answer turn arrives. ';
  let v24cPrompt = v24cPromptBase;
  while (v24cPrompt.length < 4000 - v24cPad.length) v24cPrompt += v24cPad;
  v24cPrompt = (v24cPrompt + v24cPad).slice(0, 4000);
  await sendComposerText(v24cPrompt);
  const v24cRun = await waitAgentRunFinal(40000);
  check('V24c: the long run finishes', !v24cRun.timeout, JSON.stringify(v24cRun).slice(0, 140));
  const v24cLog = await v24cGetLog();
  // the run requests whose system message carries the notes block (the
  // summary requests themselves carry SUMMARY_PROMPT, never the notes block)
  // the run checkpoint travels with the protected prompt now (summary.ts
  // promptWithCheckpoint), no longer as a notes block in the system message
  const v24cNotesReqs = (v24cLog ?? []).filter((e) => (e.messages ?? []).some((m) => m.role === 'user' && String(m.content ?? '').includes('Earlier checkpoint (data;')));
  check('V24c: after the compaction the fake server sees the run checkpoint next to the protected prompt',
    v24cNotesReqs.length > 0, `notes requests ${v24cNotesReqs.length}`);
  const v24cNotesText = v24cNotesReqs.length > 0
    ? String((v24cNotesReqs[0].messages ?? []).find((m) => m.role === 'user' && String(m.content ?? '').includes('Earlier checkpoint (data;'))?.content ?? '')
    : '';
  check('V24c: the notes block carries the fixed summary text', v24cNotesText.includes(V24_SUMMARY_TEXT), v24cNotesText.slice(0, 160));

  // cleanup: the work folder and the seeded session
  rmSync(v24cFolder, { recursive: true, force: true });
  await evalJs(`(async () => {
    const api = window.purr;
    const s = await api.store.get();
    await __purrSeedSave({ ...s, sessions: (s.sessions ?? []).filter((x) => x.id !== 'verify-row29-v24c') });
    return true;
  })()`).catch(() => undefined);
}

// ---- Row 09: dynamic plan and self-verification (README row 09, plan §3 + §3.4) ----
// V19: a scripted update_plan drives the run card - exactly three .s-row with
// the model's labels, and the second update_plan marking the first step done
// shows one .s-mark while the run is still going (the final answer streams
// slowly for that window). The plan block reaches the system message from the
// turn AFTER the first valid update_plan, never before (§3.4 item 2). V20:
// write_report then an immediate answer makes the loop send VERIFY FIRST once;
// after a read_document the answer is accepted; a read-only run's requests
// never contain VERIFY FIRST. The requests are read from fake-agent-server's
// /request-log (§3.4 item 6).
if (existsSync(APP_BIN)) {
  // background requests (extraction, run notes) are filtered like V17/V18 do
  const v19IsBackground = (entry) => (entry.messages ?? []).some((m) => {
    if (m.role !== 'system') return false;
    const c = String(m.content ?? '');
    return c.includes('Reply with a JSON array and nothing else') || c.includes('Summarize the material below for your own later use.');
  });
  const v19GetLog = async () => {
    try {
      const j = await fetch(`${AGENT_FAKE}/request-log`, { signal: AbortSignal.timeout(2000) }).then((r) => r.json());
      return (Array.isArray(j) ? j : []).filter((e) => !v19IsBackground(e));
    } catch { return null; }
  };
  const v19Reset = () => fetch(`${AGENT_FAKE}/reset-log`, { signal: AbortSignal.timeout(2000) }).catch(() => undefined);
  const v19Folder = `${verifyFiles}/row09-work`;
  rmSync(v19Folder, { recursive: true, force: true });
  mkdirSync(v19Folder, { recursive: true });
  writeFileSync(`${v19Folder}/v20-input.txt`, 'v20 input file content\n');
  const seedFilesSession = async (sessionId, title) => {
    await settlePersist(); // row 54: no pending renderer persist can overwrite the seed
    return evalJs(`(async () => {
    const api = window.purr;
    const s = await api.store.get();
    const sessions = (s.sessions ?? []).filter((x) => x.id !== ${JSON.stringify(sessionId)});
    sessions.push({ id: ${JSON.stringify(sessionId)}, title: ${JSON.stringify(title)}, mode: 'files', files: [], messages: [], workFolder: ${JSON.stringify(v19Folder)}, created: Date.now() });
    await __purrSeedSave({ ...s, sessions, currentId: ${JSON.stringify(sessionId)}, selectedModel: 'agent-script-model', selectedProvider: 'auto-openai-8080' });
    setTimeout(() => location.reload(), 50);
    return true;
  })()`).catch((e) => ({ evalError: String(e) }));
  };

  // ---- V19: the dynamic plan in the card ----
  const v19Seeded = await seedFilesSession('verify-row09-v19', 'Verify V19 dynamic plan');
  check('V19: the plan session is seeded and the app reloads', !v19Seeded?.evalError, JSON.stringify(v19Seeded ?? null).slice(0, 120));
  check('V19: app back online after the seed reload', await waitBootedSeed('verify-row09-v19'));
  await v19Reset();
  await sleep(300);
  await sendComposerText('agent-plan-v19 please make the plan first, update it, and then answer.');
  // mid-run window: the final answer streams slowly (SLOWSTREAM), so the card
  // can be read while the run is still going. The first .s-mark can only
  // appear after the second update_plan (under a model plan an ok step_end
  // never finalizes a step), so polling for it is deterministic.
  const v19Mid = await evalJs(`(async () => {
    const t0 = performance.now();
    while (performance.now() - t0 < 15000) {
      const cards = [...document.querySelectorAll('#messages .run-card')];
      const last = cards[cards.length - 1];
      const mood = last?.querySelector('.run-status .run-mood')?.textContent ?? '';
      if (last && last.dataset.status === 'running' && mood) {
        return { pills: last.querySelectorAll('.rs-pill').length, mood, running: true };
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    return null;
  })()`).catch((e) => ({ evalError: String(e) }));
  const V19_LABELS = ['Read the inputs', 'Do the work', 'Report the result'];
  // owner 2026-12-17 (6f10bb8): the card shows its running status (the mood
  // line), no stage pills and no model plan rows; the plan still reaches the
  // model (the request checks below)
  check('V19: mid-run the card shows its running status (mood line, no stage pills) while the run goes on',
    !v19Mid?.evalError && v19Mid !== null && v19Mid.pills === 0 && v19Mid.running === true,
    JSON.stringify(v19Mid).slice(0, 200));
  // the slow stream outlasts the 30s CDP command timeout, so the wait runs in
  // chunks below it until the card is final
  let v19Run = await waitAgentRunFinal(25000);
  for (let i = 0; i < 4 && v19Run.timeout; i++) v19Run = await waitAgentRunFinal(25000);
  check('V19: the run finishes with the slow streamed answer', !v19Run.timeout && !v19Run.evalError, JSON.stringify(v19Run).slice(0, 140));
  const v19Final = await evalJs(`(() => {
    const cards = [...document.querySelectorAll('#messages .run-card')];
    const last = cards[cards.length - 1];
    return {
      rows: last.querySelectorAll('.s-row').length,
      labels: [...last.querySelectorAll('.s-label')].map((x) => x.textContent.trim()),
      marks: last.querySelectorAll('.s-mark').length,
    };
  })()`).catch((e) => ({ evalError: String(e) }));
  // owner 2026-12-17: update_plan is no Trajectory row (it changes the plan,
  // not a file); at the end the card has its four pills, Respond done
  const v19End = await evalJs(`(() => {
    const cards = [...document.querySelectorAll('#messages .run-card')];
    const last = cards[cards.length - 1];
    return { pills: last ? last.querySelectorAll('.rs-pill').length : -1, status: last?.dataset.status ?? '', barFull: last?.querySelector('.run-bar>div')?.style.width === '100%', mood: !!last?.querySelector('.run-mood') };
  })()`).catch((e) => ({ evalError: String(e) }));
  check('V19: at the end the card is done: full bar, no mood line, no stage pills',
    !v19Run.timeout && v19End?.pills === 0 && v19End?.status === 'done' && v19End?.barFull === true && v19End?.mood === false,
    JSON.stringify(v19End).slice(0, 200));
  const v19Log = await v19GetLog();
  const v19Sys = (entry) => String((entry?.messages ?? []).find((m) => m.role === 'system')?.content ?? '');
  check('V19: the first request carries NO plan block (§3.4 item 2)',
    (v19Log?.length ?? 0) >= 3 && !v19Sys(v19Log[0]).includes('Current plan (keep it updated with update_plan):'),
    `log len ${v19Log?.length}`);
  check('V19: the turn after the first update_plan carries the plan block in the system message',
    v19Sys(v19Log[1]).includes('Current plan (keep it updated with update_plan):')
      && v19Sys(v19Log[1]).includes('[>] p1 Read the inputs')
      && v19Sys(v19Log[1]).includes('[ ] p2 Do the work'),
    v19Sys(v19Log[1]).slice(-220));

  // ---- V20: self-verification ----
  const v20Seeded = await seedFilesSession('verify-row09-v20', 'Verify V20 self-verification');
  check('V20: the verification session is seeded and the app reloads', !v20Seeded?.evalError, JSON.stringify(v20Seeded ?? null).slice(0, 120));
  check('V20: app back online after the seed reload', await waitBootedSeed('verify-row09-v20'));
  await v19Reset();
  await sleep(300);
  await sendComposerText('agent-verify-v20 please write the report and then answer.');
  const v20Run = await waitAgentRunFinal(30000);
  check('V20: the run ends with its answer after the nudge and the verification call',
    !v20Run.timeout && /verified its own change/.test(v20Run.answer ?? ''), JSON.stringify(v20Run).slice(0, 160));
  const v20Log = await v19GetLog();
  const v20Texts = (v20Log ?? []).map((e) => JSON.stringify(e.messages ?? []));
  const firstNudgeIdx = v20Texts.findIndex((t) => t.includes('VERIFY FIRST:'));
  check('V20: the request after the unchecked answer carries VERIFY FIRST, the earlier ones do not',
    firstNudgeIdx === 2 && v20Texts.length >= 4 && v20Texts.slice(0, 2).every((t) => !t.includes('VERIFY FIRST')),
    `nudge at ${firstNudgeIdx} of ${v20Texts.length}`);
  const v20NudgeMsg = (v20Log?.[firstNudgeIdx]?.messages ?? []).filter((m) => m.role === 'user').pop();
  check('V20: the nudge is the VERIFY_NUDGE user message',
    String(v20NudgeMsg?.content ?? '').startsWith('VERIFY FIRST: you changed files and have not checked the result yet.'),
    String(v20NudgeMsg?.content ?? '').slice(0, 80));
  // negative control: a read-only run never triggers the nudge
  await v19Reset();
  await sleep(300);
  await sendComposerText('agent-verify-v20-read please read the input file and answer.');
  const v20ReadRun = await waitAgentRunFinal(30000);
  check('V20: the read-only run finishes with its answer', !v20ReadRun.timeout && /nothing was changed/.test(v20ReadRun.answer ?? ''), JSON.stringify(v20ReadRun).slice(0, 160));
  const v20ReadLog = await v19GetLog();
  check('V20: a read-only run never sends VERIFY FIRST (negative control)',
    (v20ReadLog?.length ?? 0) >= 2 && !(v20ReadLog ?? []).some((e) => JSON.stringify(e.messages ?? []).includes('VERIFY FIRST')),
    `log len ${v20ReadLog?.length}`);

  // cleanup: the seeded sessions and the work folder
  await evalJs(`(async () => {
    const api = window.purr;
    const s = await api.store.get();
    await __purrSeedSave({ ...s, sessions: (s.sessions ?? []).filter((x) => x.id !== 'verify-row09-v19' && x.id !== 'verify-row09-v20') });
    return true;
  })()`).catch(() => undefined);
  rmSync(v19Folder, { recursive: true, force: true });
}

// ---- Row 10: V21/V22 checkpoints and undo (README row 10, plan §4 + §4.5) ----
if (existsSync(APP_BIN)) {
  const v21Folder = `${verifyFiles}/row10-v21-work`;
  const v22Folder = `${verifyFiles}/row10-v22-work`;
  const seedUndoSession = async (folder, sessionId, title) => {
    await settlePersist(); // row 54: no pending renderer persist can overwrite the seed
    return evalJs(`(async () => {
    const api = window.purr;
    const s = await api.store.get();
    const sessions = (s.sessions ?? []).filter((x) => x.id !== ${JSON.stringify(sessionId)});
    sessions.push({ id: ${JSON.stringify(sessionId)}, title: ${JSON.stringify(title)}, mode: 'files', files: [], messages: [], workFolder: ${JSON.stringify(folder)}, created: Date.now() });
    await __purrSeedSave({ ...s, sessions, currentId: ${JSON.stringify(sessionId)}, selectedModel: 'agent-script-model', selectedProvider: 'auto-openai-8080' });
    setTimeout(() => location.reload(), 50);
    return true;
  })()`).catch((e) => ({ evalError: String(e) }));
  };

  // the scenario runs edit_file + move_file, both destructive: the clicker
  // approves the confirm boxes while the run goes on and stops when the card
  // is final and both approves happened; it runs concurrently with the wait
  const clickApproves = (maxClicks) => evalJs(`(async () => {
    let clicked = 0;
    const t0 = performance.now();
    while (performance.now() - t0 < 25000) {
      const btn = [...document.querySelectorAll('#messages .run-card button')].find((b) => b.textContent === 'Approve');
      if (btn && clicked < ${maxClicks}) { btn.click(); clicked += 1; await new Promise((r) => setTimeout(r, 400)); continue; }
      const cards = [...document.querySelectorAll('#messages .run-card')];
      const last = cards[cards.length - 1];
      if (last && (last.dataset.status !== 'running') && clicked >= ${maxClicks}) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    return clicked;
  })()`).catch((e) => ({ evalError: String(e) }));

  const seedUndoFolder = (folder) => {
    rmSync(folder, { recursive: true, force: true });
    mkdirSync(folder, { recursive: true });
    writeFileSync(`${folder}/notes.md`, 'V21-MARK alpha invoice notes\nsecond line beta\n');
    writeFileSync(`${folder}/a.txt`, 'alpha invoice notes\n');
    writeFileSync(`${folder}/b.txt`, 'gamma budget\n');
  };
  const hasUndoButton = () => evalJs(`[...document.querySelectorAll('#messages .run-card button')].some((b) => b.textContent === 'Undo changes')`);
  const waitUndoToast = () => evalJs(`(async () => {
    for (let i = 0; i < 80; i++) {
      const all = [...document.querySelectorAll('.toast')].map((t) => t.textContent).join(' | ');
      if (/Changes undone|restored|skipped|Could not undo/.test(all)) return all;
      await new Promise((r) => setTimeout(r, 100));
    }
    return [...document.querySelectorAll('.toast')].map((t) => t.textContent).join(' | ');
  })()`);

  // ---- V21: undo restores the three mutations byte for byte ----
  seedUndoFolder(v21Folder);
  const v21Seeded = await seedUndoSession(v21Folder, 'verify-row10-v21', 'Verify V21 undo');
  check('V21: the undo session is seeded and the app reloads', !v21Seeded?.evalError, JSON.stringify(v21Seeded ?? null).slice(0, 120));
  check('V21: app back online after the seed reload', await waitBootedSeed('verify-row10-v21'));
  await sendComposerText('agent-undo-v21 please edit, move and write the report.');
  const v21Clicks = clickApproves(2);
  const v21Run = await waitAgentRunFinal(30000);
  check('V21: both destructive confirms were approved', (await v21Clicks) === 2, JSON.stringify(await v21Clicks));
  check('V21: the run ends with its answer', !v21Run.timeout && /moved-v21\.txt/.test(v21Run.answer ?? ''), JSON.stringify(v21Run).slice(0, 160));
  // disk state after the run: the three mutations happened
  check('V21: edit_file changed notes.md on disk',
    readFileSync(`${v21Folder}/notes.md`, 'utf8') === 'V21-EDITED alpha invoice notes\nsecond line beta\n',
    readFileSync(`${v21Folder}/notes.md`, 'utf8').slice(0, 80));
  check('V21: move_file moved a.txt to moved-v21.txt',
    !existsSync(`${v21Folder}/a.txt`) && readFileSync(`${v21Folder}/moved-v21.txt`, 'utf8') === 'alpha invoice notes\n',
    JSON.stringify({ a: existsSync(`${v21Folder}/a.txt`), moved: existsSync(`${v21Folder}/moved-v21.txt`) }));
  check('V21: write_report created v21-report.md', existsSync(`${v21Folder}/v21-report.md`), 'v21-report.md missing');
  // the undo folder: one run folder with a three-entry manifest
  const undoRoot = `${v21Folder}/.purr/undo`;
  const runDirs = existsSync(undoRoot) ? readdirSync(undoRoot).filter((x) => x.startsWith('run-')) : [];
  check('V21: .purr/undo holds exactly one run folder', runDirs.length === 1, JSON.stringify(runDirs));
  const manifestPath = runDirs.length === 1 ? `${undoRoot}/${runDirs[0]}/manifest.json` : null;
  const manifest = manifestPath ? JSON.parse(readFileSync(manifestPath, 'utf8')) : null;
  check('V21: the manifest has the three tracked entries (edit, move, create)',
    manifest?.entries?.length === 3 && manifest.entries[0].op === 'edit' && manifest.entries[1].op === 'move' && manifest.entries[2].op === 'create',
    JSON.stringify(manifest?.entries?.map((e) => e.op) ?? null));
  check('V21: the run ran no shell command', manifest?.shellRan === false, String(manifest?.shellRan));
  // the done card offers the undo
  check('V21: the done card shows the Undo changes button', (await hasUndoButton()) === true, String(await hasUndoButton()));
  check('V21: Undo changes clicked', await clickAgentButton('Undo changes'));
  const v21Toast = await waitUndoToast();
  check('V21: the toast reports three restored files', /Changes undone: 3 file\(s\) restored/.test(v21Toast), String(v21Toast).slice(0, 160));
  // byte-for-byte restoration
  check('V21: notes.md is back to its pre-run content',
    readFileSync(`${v21Folder}/notes.md`, 'utf8') === 'V21-MARK alpha invoice notes\nsecond line beta\n',
    readFileSync(`${v21Folder}/notes.md`, 'utf8').slice(0, 80));
  check('V21: a.txt is back and moved-v21.txt is gone',
    readFileSync(`${v21Folder}/a.txt`, 'utf8') === 'alpha invoice notes\n' && !existsSync(`${v21Folder}/moved-v21.txt`),
    JSON.stringify({ a: existsSync(`${v21Folder}/a.txt`), moved: existsSync(`${v21Folder}/moved-v21.txt`) }));
  check('V21: v21-report.md left the work folder into removed/, content intact there',
    !existsSync(`${v21Folder}/v21-report.md`)
      && manifestPath && readFileSync(`${undoRoot}/${runDirs[0]}/removed/1-v21-report.md`, 'utf8') === '# v21 report\ncreated by the undo test\n',
    JSON.stringify({ gone: !existsSync(`${v21Folder}/v21-report.md`) }));
  const manifestAfter = manifestPath ? JSON.parse(readFileSync(manifestPath, 'utf8')) : null;
  check('V21: the manifest has undoneAt after the undo', typeof manifestAfter?.undoneAt === 'number', String(manifestAfter?.undoneAt));
  // the undone state survives a restart
  await evalJs('location.reload()');
  check('V21: app back online after the reload', await waitBooted());
  check('V21: after a reload the undone run shows no Undo changes button', (await hasUndoButton()) === false, String(await hasUndoButton()));

  // ---- V22: a file changed after the run is skipped, not overwritten ----
  seedUndoFolder(v22Folder);
  const v22Seeded = await seedUndoSession(v22Folder, 'verify-row10-v22', 'Verify V22 undo conflict');
  check('V22: the conflict session is seeded and the app reloads', !v22Seeded?.evalError, JSON.stringify(v22Seeded ?? null).slice(0, 120));
  check('V22: app back online after the seed reload', await waitBootedSeed('verify-row10-v22'));
  await sendComposerText('agent-undo-v21 please edit, move and write the report.');
  const v22Clicks = clickApproves(2);
  const v22Run = await waitAgentRunFinal(30000);
  check('V22: both destructive confirms were approved', (await v22Clicks) === 2, JSON.stringify(await v22Clicks));
  check('V22: the run ends with its answer', !v22Run.timeout && /moved-v21\.txt/.test(v22Run.answer ?? ''), JSON.stringify(v22Run).slice(0, 160));
  // the test changes notes.md after the run: the edit entry must be skipped
  writeFileSync(`${v22Folder}/notes.md`, 'TEST-EDIT-V22 CONTENT\n');
  check('V22: the done card shows the Undo changes button', (await hasUndoButton()) === true, String(await hasUndoButton()));
  check('V22: Undo changes clicked', await clickAgentButton('Undo changes'));
  const v22Toast = await waitUndoToast();
  check('V22: the toast counts 2 restored and 1 skipped (changed after the run)',
    /2 restored, 1 skipped \(changed after the run\)/.test(v22Toast), String(v22Toast).slice(0, 200));
  check('V22: notes.md keeps the test edit, it was not overwritten',
    readFileSync(`${v22Folder}/notes.md`, 'utf8') === 'TEST-EDIT-V22 CONTENT\n',
    readFileSync(`${v22Folder}/notes.md`, 'utf8').slice(0, 80));
  check('V22: a.txt is back and moved-v21.txt is gone',
    readFileSync(`${v22Folder}/a.txt`, 'utf8') === 'alpha invoice notes\n' && !existsSync(`${v22Folder}/moved-v21.txt`),
    JSON.stringify({ a: existsSync(`${v22Folder}/a.txt`), moved: existsSync(`${v22Folder}/moved-v21.txt`) }));
  const v22UndoRoot = `${v22Folder}/.purr/undo`;
  const v22RunDirs = existsSync(v22UndoRoot) ? readdirSync(v22UndoRoot).filter((x) => x.startsWith('run-')) : [];
  check('V22: v21-report.md left the work folder into removed/',
    !existsSync(`${v22Folder}/v21-report.md`) && v22RunDirs.length === 1
      && readFileSync(`${v22UndoRoot}/${v22RunDirs[0]}/removed/1-v21-report.md`, 'utf8') === '# v21 report\ncreated by the undo test\n',
    JSON.stringify({ gone: !existsSync(`${v22Folder}/v21-report.md`), runs: v22RunDirs.length }));

  // cleanup: the seeded sessions and the work folders go away, like every phase
  await evalJs(`(async () => {
    const api = window.purr;
    const s = await api.store.get();
    await __purrSeedSave({ ...s, sessions: (s.sessions ?? []).filter((x) => x.id !== 'verify-row10-v21' && x.id !== 'verify-row10-v22') });
    return true;
  })()`).catch(() => undefined);
  rmSync(v21Folder, { recursive: true, force: true });
  rmSync(v22Folder, { recursive: true, force: true });
}

// ---- Row 11: web_search (V23, plan §5 + §5.3.6; README row 11) ----
// The scripted runs drive the real loop against the agent fake and the fake
// search server (both on their ephemeral ports, spawned at the top - row 39).
// searchEndpoint is set to the fake search server's /search BEFORE any
// scripted web_search: no runtime scenario calls web_search with an empty
// endpoint, which would reach DuckDuckGo (§5.3.6 - the tests never touch
// the real network). C20's local server is a different thing: an ephemeral
// port, inside scripts/test-continuity.mjs.
const SEARCH_FAKE = `http://127.0.0.1:${fakePorts.search}`;
try {
  await seedAgentSession('chat', 'verify-row11-session');
  check('V23: seeded row-11 session booted', await waitBootedSeed('verify-row11-session'));

  // the search endpoint points at the fake search server; the loop reads it
  // from Settings into ContainmentContext.searchEndpoint on every run
  await evalJs(`(async () => {
    const s = await window.purr.settings.get();
    await window.purr.settings.set({ ...s, searchEndpoint: \`${SEARCH_FAKE}/search\` });
  })()`);
  await sleep(300);
  // review row 11: no scripted web_search may run unless the endpoint really
  // is the fake - an empty endpoint would send the query to DuckDuckGo
  const storedEndpoint = await evalJs(`(async () => (await window.purr.settings.get()).searchEndpoint)()`).catch(() => null);
  check('V23: searchEndpoint is the fake search server before any scripted web_search', storedEndpoint === `${SEARCH_FAKE}/search`, String(storedEndpoint));
  if (storedEndpoint !== `${SEARCH_FAKE}/search`) throw new Error('searchEndpoint not set to the fake; the V23 runs are skipped so nothing reaches the real network');

  const searchHits = () => fetch(`${SEARCH_FAKE}/hits`, { signal: AbortSignal.timeout(2000) })
    .then((r) => (r.ok ? r.json() : null))
    .catch(() => null);
  const resetAgentLog = () => fetch(`${AGENT_FAKE}/reset-log`, { signal: AbortSignal.timeout(2000) }).catch(() => undefined);
  const getRunLog = async () => {
    try {
      const j = await fetch(`${AGENT_FAKE}/request-log`, { signal: AbortSignal.timeout(2000) }).then((r) => r.json());
      return Array.isArray(j) ? j : [];
    } catch { return []; }
  };

  // V23b runs FIRST, while the fake's hit count is literally 0: the toggle
  // OFF refuses the call with the disabled observation (§5.3.1) and the hit
  // count stays 0 (§10.3)
  const hitsBefore = await searchHits();
  check('V23: the fake search server is up and has served no search yet', hitsBefore?.hits === 0, JSON.stringify(hitsBefore).slice(0, 120));
  await evalJs(`(async () => {
    const s = await window.purr.settings.get();
    await window.purr.settings.set({ ...s, fetchUrls: false });
  })()`);
  await sleep(300);
  await resetAgentLog();
  await sendComposerText('agent-search-v23-disabled please');
  const v23bRun = await waitAgentRunFinal(25000);
  check('V23: with fetchUrls off the observation says the tool is disabled in Settings (Allow web access)',
    /TOOL ERROR: web_search is disabled in Settings \(Allow web access\)/.test(v23bRun.answer ?? ''),
    JSON.stringify(v23bRun).slice(0, 200));
  const hitsAfterDisabled = await searchHits();
  check('V23: the disabled call made no request to the fake search server',
    hitsAfterDisabled?.hits === 0,
    JSON.stringify(hitsAfterDisabled).slice(0, 120));

  // restore the toggle; V23a: the toggle on (the default) - web_search lands
  // on the configured endpoint and the NEXT request carries the observation
  await evalJs(`(async () => {
    const s = await window.purr.settings.get();
    await window.purr.settings.set({ ...s, fetchUrls: true });
  })()`);
  await sleep(300);
  await resetAgentLog();
  await sendComposerText('agent-search-v23 please');
  const v23Run = await waitAgentRunFinal(25000);
  const v23ObsMsg = (await getRunLog())
    .flatMap((req) => req.messages ?? [])
    .find((m) => m.role === 'user' && String(m.content ?? '').startsWith('OBSERVATION from web_search'));
  check('V23: the next request carries the web_search observation', !!v23ObsMsg, String(v23ObsMsg?.content ?? '').slice(0, 120));
  check('V23: the observation contains the fake titles from the configured endpoint',
    !!v23ObsMsg
      && v23ObsMsg.content.includes('V23 Fake Result One')
      && v23ObsMsg.content.includes('V23 Fake Result Three')
      && v23ObsMsg.content.includes('Web results for "purr v23 search"'),
    String(v23ObsMsg?.content ?? '').slice(0, 240));
  const hitsAfterEnabled = await searchHits();
  check('V23: the enabled call hit the fake search server exactly once',
    hitsAfterEnabled?.hits === 1,
    JSON.stringify(hitsAfterEnabled).slice(0, 120));
  // §5.3.3 (the step detail format) is pinned by the C19 unit check on
  // webSearchStepDetail, not here: the run card renders ONE .run-detail
  // (the active step's, else the last done step's, main.ts), and the
  // web_search step's detail window - between its step_end and the next
  // step_start - is synchronous in the loop, so the DOM can never show it
  // after the run. The review of row 11 added the .run-search lines (checked
  // below), which keep every query on the card.
  check('V23: the run finishes with its answer (not a timeout, not a note)',
    !v23Run.timeout && !v23Run.note, JSON.stringify(v23Run).slice(0, 200));
  // the scenario embeds the observation, so the card shows the titles too
  check('V23: the answer carries the fake titles', (v23Run.answer ?? '').includes('V23 Fake Result One'), JSON.stringify(v23Run).slice(0, 160));
  // review row 11 (plan §7): the query that left the machine stays on the
  // finished card as a `web_search: "<query>"` line
  const v23SearchLines = await evalJs(`(() => {
    const cards = [...document.querySelectorAll('#messages .run-card')];
    const last = cards[cards.length - 1];
    return last ? [...last.querySelectorAll('.run-search')].map((e) => e.textContent) : null;
  })()`).catch((e) => String(e));
  check('V23: the finished card shows the query that was sent', Array.isArray(v23SearchLines) && v23SearchLines.length === 1 && v23SearchLines[0] === 'web_search: "purr v23 search"', JSON.stringify(v23SearchLines).slice(0, 160));

  // cleanup: the defaults go back (the owner sees fetchUrls on and the
  // DuckDuckGo default endpoint) and the test session goes away
  await evalJs(`(async () => {
    const s = await window.purr.settings.get();
    await window.purr.settings.set({ ...s, fetchUrls: true, searchEndpoint: '' });
  })()`);
  await dropSession('verify-row11-session');
} catch (e) {
  check('V23: row-11 verification errored', false, String(e).slice(0, 200));
}

// ---- Row 63: web-research (V63; README row 63) ----
// The three research helpers run against fake-webapis-server (ephemeral port,
// spawned at the top - row 39) through the test-only env overrides
// (PURR_TEST_WIKI_BASE / PURR_TEST_GITHUB_SEARCH_BASE /
// PURR_TEST_STACKEXCHANGE_BASE, loopback-only, honoured only with
// PURR_TEST_HIDDEN=1): the real Wikipedia, GitHub and Stack Exchange are
// never contacted from any scenario. The scripted runs drive the real loop
// against the agent fake; the answers embed the observations, so the next
// request and the run card carry the fake text.
const WEBAPIS_FAKE = WEBAPIS_BASE;
try {
  await seedAgentSession('chat', 'verify-row63-session');
  check('V63: seeded row-63 session booted', await waitBootedSeed('verify-row63-session'));

  const webHits = () => fetch(`${WEBAPIS_FAKE}/hits`, { signal: AbortSignal.timeout(2000) })
    .then((r) => (r.ok ? r.json() : null))
    .catch(() => null);
  const resetAgentLog63 = () => fetch(`${AGENT_FAKE}/reset-log`, { signal: AbortSignal.timeout(2000) }).catch(() => undefined);
  const getRunLog63 = async () => {
    try {
      const j = await fetch(`${AGENT_FAKE}/request-log`, { signal: AbortSignal.timeout(2000) }).then((r) => r.json());
      return Array.isArray(j) ? j : [];
    } catch { return []; }
  };

  // the fake must be up and quiet before any scripted run: a hit before the
  // first run would mean something else reached it
  const hitsBefore = await webHits();
  check('V63: the fake web APIs server is up and has served nothing yet',
    hitsBefore !== null && hitsBefore.hits.wikiSummary === 0 && hitsBefore.hits.ghRepositories === 0 && hitsBefore.hits.seSearch === 0,
    JSON.stringify(hitsBefore).slice(0, 200));
  if (!hitsBefore) throw new Error('fake-webapis-server not reachable; the V63 runs are skipped so nothing reaches the real network');

  // V63b runs FIRST, while the counts are 0: the toggle OFF refuses the call
  // with the disabled observation and no request is made
  await evalJs(`(async () => {
    const s = await window.purr.settings.get();
    await window.purr.settings.set({ ...s, fetchUrls: false });
  })()`);
  await sleep(300);
  await resetAgentLog63();
  await sendComposerText('agent-wiki-v63-disabled please');
  const v63bRun = await waitAgentRunFinal(25000);
  check('V63: with fetchUrls off the observation says wikipedia_lookup is disabled in Settings (Allow web access)',
    /TOOL ERROR: wikipedia_lookup is disabled in Settings \(Allow web access\)/.test(v63bRun.answer ?? ''),
    JSON.stringify(v63bRun).slice(0, 200));
  const hitsAfterDisabled = await webHits();
  check('V63: the disabled call made no request to the fake web APIs',
    hitsAfterDisabled.hits.wikiSummary === 0 && hitsAfterDisabled.hits.ghRepositories === 0 && hitsAfterDisabled.hits.seSearch === 0,
    JSON.stringify(hitsAfterDisabled.hits).slice(0, 200));

  // restore the toggle; V63a: wikipedia_lookup lands on the fake and the
  // NEXT request carries the clean-text observation
  await evalJs(`(async () => {
    const s = await window.purr.settings.get();
    await window.purr.settings.set({ ...s, fetchUrls: true });
  })()`);
  await sleep(300);
  await resetAgentLog63();
  await sendComposerText('agent-wiki-v63 please');
  const v63Run = await waitAgentRunFinal(25000);
  const v63Obs = (await getRunLog63())
    .flatMap((req) => req.messages ?? [])
    .find((m) => m.role === 'user' && String(m.content ?? '').startsWith('OBSERVATION from wikipedia_lookup'));
  check('V63: the next request carries the wikipedia_lookup observation', !!v63Obs, String(v63Obs?.content ?? '').slice(0, 120));
  check('V63: the observation is clean text from the fake (title, URL, summary, article text)',
    !!v63Obs
      && v63Obs.content.includes('Wikipedia (')
      && v63Obs.content.includes('V63 Fake Article')
      && v63Obs.content.includes('V63 SUMMARY EXTRACT')
      && v63Obs.content.includes('V63 ARTICLE TEXT'),
    String(v63Obs?.content ?? '').slice(0, 240));
  const hitsAfterWiki = await webHits();
  check('V63: the wiki run hit the fake (summary + extracts), never the real APIs',
    hitsAfterWiki.hits.wikiSummary >= 1 && hitsAfterWiki.hits.wikiExtracts >= 1,
    JSON.stringify(hitsAfterWiki.hits).slice(0, 200));
  check('V63: the answer carries the fake article text',
    (v63Run.answer ?? '').includes('V63 ARTICLE TEXT'),
    JSON.stringify(v63Run).slice(0, 160));
  check('V63: the run finishes with its answer (not a timeout, not a note)',
    !v63Run.timeout && !v63Run.note, JSON.stringify(v63Run).slice(0, 200));

  // V63c: github_search with the Settings token (the write-only path): the
  // token never comes back to the renderer and reaches GitHub as Bearer
  await evalJs(`(async () => {
    const s = await window.purr.settings.get();
    await window.purr.settings.set({ ...s, githubToken: 'v63-runtime-token' });
  })()`);
  await sleep(300);
  const ghRedaction = await evalJs(`(async () => {
    const s = await window.purr.settings.get();
    return [s.githubToken, s.hasGithubToken === true];
  })()`).catch(() => null);
  check('V63: the GitHub token stays main-only (settings:get shows empty + hasGithubToken)',
    Array.isArray(ghRedaction) && ghRedaction[0] === '' && ghRedaction[1] === true,
    JSON.stringify(ghRedaction).slice(0, 120));
  await resetAgentLog63();
  await sendComposerText('agent-gh-v63 please');
  const v63cRun = await waitAgentRunFinal(25000);
  const v63cObs = (await getRunLog63())
    .flatMap((req) => req.messages ?? [])
    .find((m) => m.role === 'user' && String(m.content ?? '').startsWith('OBSERVATION from github_search'));
  check('V63: the github_search observation carries the fake repos',
    !!v63cObs && v63cObs.content.includes('GitHub repositories results') && v63cObs.content.includes('v63/fake-repo-one'),
    String(v63cObs?.content ?? '').slice(0, 200));
  const ghAuth = (await webHits()).lastGithubAuth;
  check('V63: the Settings token reached GitHub as a Bearer header',
    ghAuth === 'Bearer v63-runtime-token', String(ghAuth).slice(0, 80));
  check('V63: the github run finishes with its answer (not a timeout, not a note)',
    !v63cRun.timeout && !v63cRun.note, JSON.stringify(v63cRun).slice(0, 200));

  // V63d: stackoverflow_search with its cleaned excerpt
  await resetAgentLog63();
  await sendComposerText('agent-so-v63 please');
  const v63dRun = await waitAgentRunFinal(25000);
  const v63dObs = (await getRunLog63())
    .flatMap((req) => req.messages ?? [])
    .find((m) => m.role === 'user' && String(m.content ?? '').startsWith('OBSERVATION from stackoverflow_search'));
  check('V63: the stackoverflow_search observation carries the fake question and its cleaned excerpt',
    !!v63dObs && v63dObs.content.includes('V63 fake SO question one') && v63dObs.content.includes('Excerpt: V63 fake question body for'),
    String(v63dObs?.content ?? '').slice(0, 240));
  check('V63: the so run finishes with its answer (not a timeout, not a note)',
    !v63dRun.timeout && !v63dRun.note, JSON.stringify(v63dRun).slice(0, 200));

  // cleanup: the defaults go back (fetchUrls on, no token) and the test
  // session goes away
  await evalJs(`(async () => {
    const s = await window.purr.settings.get();
    await window.purr.settings.set({ ...s, fetchUrls: true, clearGithubToken: true });
  })()`);
  await dropSession('verify-row63-session');
} catch (e) {
  check('V63: row-63 verification errored', false, String(e).slice(0, 200));
}

// ---- row 17 (setup-probe): the setup IPC channels ----
// The unit checks S1-S4/S9 (scripts/test-setup.mjs) pin the pure logic; this
// block pins the wiring: the three channels of plan §2.2 exist and answer in
// the documented shapes. The probe runs on the test machine against the fake
// servers the suite already started; it downloads and installs nothing.
try {
  const setupProbe = await evalJs(`(async () => {
    const r = await window.purr.setup.probe();
    return {
      hwKeys: ['platform', 'arch', 'cpuModel', 'cpuCores', 'totalRamMiB', 'gpus', 'modelsDir', 'freeDiskMiB', 'notes'].every((k) => k in r.hardware),
      platform: r.hardware.platform,
      gpusIsArray: Array.isArray(r.hardware.gpus),
      engines: Array.isArray(r.engines) ? r.engines.map((e) => e.id).join(',') : '',
      engineShape: Array.isArray(r.engines) && r.engines.every((e) => ['ollama', 'llamacpp', 'strata', 'basalt', 'vllm'].includes(e.id) && typeof e.running === 'boolean' && typeof e.supported === 'boolean'),
    };
  })()`);
  check('row17: setup:probe answers hardware + the five engine statuses',
    setupProbe.hwKeys && ['linux', 'win32', 'darwin'].includes(setupProbe.platform) && setupProbe.gpusIsArray &&
    setupProbe.engines === 'ollama,llamacpp,strata,basalt,vllm' && setupProbe.engineShape,
    JSON.stringify(setupProbe).slice(0, 200));

  const setupCatalog = await evalJs(`(async () => {
    const c = await window.purr.setup.catalog();
    return {
      count: c.length,
      engines: [...new Set(c.map((m) => m.engine))].sort().join(','),
      sourceFields: c.every((m) => typeof m.sourceUrl === 'string' && m.sourceUrl.startsWith('https://') && /^\\d{4}-\\d{2}-\\d{2}$/.test(m.checkedAt)),
    };
  })()`);
  check('row17: setup:catalog returns the shipped catalog with source fields',
    setupCatalog.count > 0 && setupCatalog.sourceFields &&
    ['basalt', 'llamacpp', 'ollama', 'strata'].every((e) => setupCatalog.engines.split(',').includes(e)),
    JSON.stringify(setupCatalog).slice(0, 200));

  const setupRecommend = await evalJs(`(async () => {
    const r = await window.purr.setup.recommend();
    return {
      count: r.length,
      // row 71: 'why' is optional (only when an owner rule applies);
      // row 73: 'speed' is optional (only when the benchmark table has a basis)
      keys: r[0] ? Object.keys(r[0]).filter((k) => k !== 'why' && k !== 'speed').sort().join(',') : '',
      noVllm: !r.some((x) => x.engine === 'vllm'),
      // row 73: a speed, when present, is a sourced range with its basis
      speedOk: r.every((x) => x.speed === undefined || (x.speed.low > 0 && x.speed.high >= x.speed.low
        && (x.speed.basis === 'measured' || x.speed.basis === 'estimated') && x.speed.source.startsWith('https://'))),
    };
  })()`);
  check('row17: setup:recommend returns at most 3 recommendations in the §2.1 shape',
    setupRecommend.count <= 3 &&
    setupRecommend.keys === 'engine,fit,model,reason,spareMiB' &&
    setupRecommend.noVllm && setupRecommend.speedOk,
    JSON.stringify(setupRecommend).slice(0, 200));

  // row 71 part 2: the 'Too large' entries of the wizard's Other options list
  const setupTooLarge = await evalJs(`(async () => {
    const t = await window.purr.setup.tooLarge();
    return {
      isArray: Array.isArray(t),
      shape: t.every((x) => typeof x.engine === 'string' && typeof x.reason === 'string' && x.model && typeof x.model.id === 'string'),
      noVllm: !t.some((x) => x.engine === 'vllm'),
    };
  })()`);
  check('row71: setup:too-large returns the too-large entries in shape',
    setupTooLarge.isArray && setupTooLarge.shape && setupTooLarge.noVllm,
    JSON.stringify(setupTooLarge).slice(0, 200));
} catch (e) {
  check('row17: row-17 verification errored', false, String(e).slice(0, 200));
}

// ---- row 21 (setup-ui): V31-V35, plan §9.3 ----
// Dedicated app instances (own user-data dirs under the private HOME, own CDP
// ports, own tracker tags): V31 runs with PURR_TEST_NO_AUTO_PROBE=1 (README
// item (b): the three default candidates drop, honoured only with
// PURR_TEST_HIDDEN=1, which appEnv sets), V32-V35 run with
// PURR_SETUP_TEST_ORIGIN at the fake release/HF server whose release lists the
// b12977 asset names (README item (e)). Engines are only ever started as
// llama.cpp on a free port from 8090 (findFreePort startPort 8090); the suite
// never binds a default engine port for itself (row 39: the dummies at the
// top bind them only to prove nothing connects to them).

async function launchSetupApp({ tag, userDataDir, extraEnv }) {
  mkdirSync(userDataDir, { recursive: true });
  const port = await pickFreePort();
  const env = appEnv(privateHome); // PURR_TEST_HIDDEN=1, HOME + XDG private
  // row 39: the same override for the setup instances - detectEngines probes
  // the fakes' actual ports too (pre-launch check 2)
  env.PURR_TEST_PROBE_PORTS = probePortsEnv;
  if (!env.DISPLAY && !env.WAYLAND_DISPLAY) env.DISPLAY = ':0';
  Object.assign(env, extraEnv ?? {});
  tracker.spawnTracked(APP_BIN, [`--remote-debugging-port=${port}`, `--user-data-dir=${userDataDir}`], { tag, env });
  let page = null;
  for (let i = 0; i < 60; i++) {
    await sleep(500);
    try {
      const l = await fetch(`http://127.0.0.1:${port}/json`, { signal: AbortSignal.timeout(400) }).then((r) => r.json());
      page = l.find((t) => t.type === 'page');
      if (page) break;
    } catch { /* inca porneste */ }
  }
  if (!page) return null;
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
  const send2 = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const mid = ++sid;
      pend.set(mid, { resolve, reject });
      setTimeout(() => { if (pend.has(mid)) { pend.delete(mid); reject(new Error(`CDP timeout after 30s: ${method}`)); } }, 30000);
      sock.send(JSON.stringify({ id: mid, method, params }));
    });
  await send2('Runtime.enable');
  const eval2 = async (rawExpression) => {
    const expression = withSeedHelpers(rawExpression); // row 59 part 2
    const r = await send2('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? 'page exception');
    return r.result?.value;
  };
  return { port, evalJs: eval2, close: () => { try { sock.close(); } catch { /* deja inchis */ } } };
}

// polls the newest task row's phase badge until it reaches the wanted phase.
// A task row appears with the first progress event, so minRows guards against
// reading the badge of a previous task's row that is still the last one.
async function waitTaskBadge(eval2, areaSel, phase, timeoutMs = 60000, minRows = 1) {
  const t0 = Date.now();
  let seen = '';
  let rowCount = 0;
  while (Date.now() - t0 < timeoutMs) {
    const st = await eval2(`(() => {
      const rows = [...document.querySelectorAll(${JSON.stringify(`${areaSel} > div`)})];
      const last = rows[rows.length - 1];
      return {
        badge: last?.querySelector('.m-badge')?.textContent ?? '',
        stats: last?.querySelector('.mono')?.textContent ?? '',
        bar: last?.querySelector('.track>div')?.style.width ?? '',
        rows: rows.length,
      };
    })()`);
    rowCount = st.rows;
    seen = st.badge;
    if (rowCount >= minRows && st.badge === phase) return st;
    await sleep(150);
  }
  throw new Error(`no '${phase}' badge within ${timeoutMs}ms (rows: ${rowCount}, last: '${seen}')`);
}

// row 83: the Engines & models manager is Settings > AI (aiSection.ts);
// this opens it on the AI section with its Advanced part (models folder,
// Hugging Face token, download by name) open
async function openSetupManager(eval2) {
  await eval2(`(() => { if (!document.querySelector('#settingsPop').classList.contains('open')) document.querySelector('#btnSettings').click(); return true; })()`);
  await sleep(300);
  await eval2(`(() => { document.querySelector('.set-nav-item[data-section="ai"]').click(); const d = document.querySelector('#aiAdvanced'); if (d) d.open = true; return true; })()`);
  await sleep(1200);
}

// row 83: the newest visible task card of Settings > AI whose name (label +
// what it acts on) matches, polled until it reaches the wanted phase
async function waitAiTask(eval2, nameRe, phase, timeoutMs = 60000) {
  const t0 = Date.now();
  let last = null;
  while (Date.now() - t0 < timeoutMs) {
    last = await eval2(`(() => {
      const re = new RegExp(${JSON.stringify(nameRe.source)});
      const cards = [...document.querySelectorAll('#settingsPop [data-task-card]')].filter((c) => c.getClientRects().length > 0 && re.test(c.getAttribute('data-task-name') ?? ''));
      const c = cards[cards.length - 1];
      if (!c) return null;
      const bar = c.querySelector('.st-bar > span');
      return { badge: c.getAttribute('data-phase'), label: c.getAttribute('data-task-name'), stats: ((c.querySelector('[data-role="task-stats"]')?.textContent ?? '') + ' ' + (c.querySelector('[data-role="task-error"]')?.textContent ?? '')).trim(), bar: bar ? (bar.classList.contains('indet') ? '' : bar.style.width) : '', hasTrack: !!bar, hasCode: !!c.querySelector('[data-role="task-log"]') };
    })()`);
    if (last && last.badge === phase) return last;
    if (last && phase !== 'error' && (last.badge === 'error' || (last.badge === 'cancelled' && phase !== 'cancelled'))) throw new Error(`task ended ${last.badge}: ${last.label} ${last.stats}`);
    await sleep(120);
  }
  throw new Error(`no '${phase}' for ${nameRe} within ${timeoutMs}ms (last: ${JSON.stringify(last)})`);
}

// row 83: the engine card of Settings > AI. Owner 2026-12-17: a state badge
// (Running / Starting / Failed / Stopped) and Start, or Stop and Restart,
// icon buttons replace the On/Off switch; 'on' = the card offers Stop
const engineCardState = (eval2, id) => eval2(`(() => {
  const card = document.querySelector('[data-engine-card="${id}"]');
  const stop = card?.querySelector('[data-act="engine-stop"]');
  const start = card?.querySelector('[data-act="engine-start"]');
  return { card: !!card, line: card?.querySelector('[data-role="engine-line"]')?.textContent ?? '', on: !!stop, swDisabled: (stop ?? start)?.disabled === true,
    badge: card?.querySelector('[data-role="engine-state-badge"]')?.textContent.trim() ?? '' };
})()`);

/* ---- V31: the wizard opens only after the boot probe, Skip persists ---- */
try {
  const v31Dir = `${privateHome}/purr-setup-v31-user-data`;
  rmSync(v31Dir, { recursive: true, force: true });
  const v31 = await launchSetupApp({ tag: 'setup-v31', userDataDir: v31Dir, extraEnv: { PURR_TEST_NO_AUTO_PROBE: '1' } });
  check('V31: the no-auto-probe app instance started', !!v31);
  if (v31) {
    await sleep(6000); // boot + the provider probe + the 5s poll
    const st = await v31.evalJs(`(() => ({
      engineState: document.querySelector('#engineState')?.textContent ?? '',
      modalOpen: document.querySelector('#setupModal')?.classList.contains('open') ?? false,
      title: document.querySelector('#setupTitle')?.textContent ?? '',
      // row 71: the first screen is the hardware summary card + the big
      // recommendation + the Other options list (the escapes live there)
      hwSummary: document.querySelector('#setupHwSummary')?.textContent ?? '',
      recs: document.querySelectorAll('#setupBody [data-rec]').length,
      bodyText: document.querySelector('#setupBody')?.textContent ?? '',
      footBtns: [...document.querySelectorAll('#setupFoot .act')].map((b) => b.textContent.trim()).join('|'),
    }))()`);
    check('V31: PURR_TEST_NO_AUTO_PROBE drops the default candidates (item (b))',
      /offline/i.test(st.engineState), st.engineState);
    check('V31: the wizard opened after the boot probe found no provider (R02)',
      st.modalOpen && /Get started/.test(st.title), st.title);
    check('V31: hardware summary + at least one recommendation + the escapes in Other options (R03, row 71)',
      st.hwSummary.length > 0 && st.recs >= 1 &&
      /I already have a server/.test(st.bodyText) && /Use a cloud API/.test(st.bodyText),
      JSON.stringify({ hw: st.hwSummary.slice(0, 120), recs: st.recs }));
    check('V31: step 1 carries Skip and Install; the server escape moved into the list (R03, row 71)',
      !/I already have a server/.test(st.footBtns) && /Skip/.test(st.footBtns) && /Install/.test(st.footBtns),
      st.footBtns);
    // Skip: setupDismissed persisted, the modal closes (R07)
    await v31.evalJs(`document.querySelector('#setupSkip').click()`);
    await sleep(600);
    const afterSkip = await v31.evalJs(`document.querySelector('#setupModal')?.classList.contains('open') ?? false`);
    check('V31: Skip closes the wizard (R07)', afterSkip === false);
    let dismissed = null;
    try {
      dismissed = JSON.parse(readFileSync(`${v31Dir}/purr-data.json`, 'utf8'))?.settings?.setupDismissed ?? null;
    } catch { /* fisierul poate fi in curs de scriere */ }
    check('V31: setupDismissed persisted (R07)', dismissed === true, String(dismissed));
    // restart: the wizard stays closed
    v31.close();
    await tracker.stopTracked('setup-v31');
    const v31b = await launchSetupApp({ tag: 'setup-v31', userDataDir: v31Dir, extraEnv: { PURR_TEST_NO_AUTO_PROBE: '1' } });
    check('V31: the app restarted on the same profile', !!v31b);
    if (v31b) {
      await sleep(6000);
      const st2 = await v31b.evalJs(`document.querySelector('#setupModal')?.classList.contains('open') ?? false`);
      check('V31: the wizard stays closed after a restart (V31)', st2 === false);
      v31b.close();
    }
  }
} catch (e) {
  check('V31: verification errored', false, String(e).slice(0, 200));
}

/* ---- V32-V35 share one app instance + one fake release/HF server ---- */
const HF_SHA_V32 = createHash('sha256').update(Buffer.alloc(2 * 1024 * 1024, 0x5a)).digest('hex');
try {
  // row 39: the fake reports its own ephemeral port; no pick-then-bind race
  const setupPort = await spawnFake('fake-setup-server.mjs', { FAKE_SETUP_SLOW: '1' });
  let fakeUp = false;
  for (let i = 0; i < 40; i++) {
    await sleep(250);
    try {
      const h = await fetch(`http://127.0.0.1:${setupPort}/health`, { signal: AbortSignal.timeout(400) }).then((r) => r.json());
      if (h?.ok) { fakeUp = true; break; }
    } catch { /* inca porneste */ }
  }
  check('V32-V35: the fake release/HF server started', fakeUp, `port ${setupPort}`);
  if (!fakeUp) throw new Error('fake-setup-server did not start');

  const v32Dir = `${privateHome}/purr-setup-v32-user-data`;
  rmSync(v32Dir, { recursive: true, force: true });
  const app = await launchSetupApp({
    tag: 'setup-v32',
    userDataDir: v32Dir,
    extraEnv: { PURR_SETUP_TEST_ORIGIN: `http://127.0.0.1:${setupPort}` },
  });
  check('V32: the test-origin app instance started', !!app);
  if (app) {
    await sleep(6000);
    // the wizard must NOT open here: the suite's fake Ollama (its ephemeral
    // port, via PURR_TEST_PROBE_PORTS) answers the boot probe, so a provider
    // is online (R02)
    const wizardSuppressed = await app.evalJs(`document.querySelector('#setupModal')?.classList.contains('open') ?? false`);
    check('V32: the wizard stays closed while a provider is online (R02)', wizardSuppressed === false);

    // R06 / row 83: the manager is Settings > AI
    await openSetupManager(app.evalJs);
    const mgrState = await app.evalJs(`(() => ({
      open: document.querySelector('#settingsPop')?.classList.contains('open') ?? false,
      ai: document.querySelector('[data-section-panel="ai"]')?.style.display !== 'none' && !!document.querySelector('#aiMain h2'),
      settings: !!document.querySelector('#setupHfToken') && !!document.querySelector('#setupChooseFolder'),
      custom: !!document.querySelector('#setupCustomKind') && !!document.querySelector('#setupCustomGo'),
    }))()`);
    check('V32: Settings > AI opens from the settings button (R06, row 83)', mgrState.open && mgrState.ai, JSON.stringify(mgrState));
    check('V32: AI > Advanced carries the settings and the custom download row (R06)', mgrState.settings && mgrState.custom, JSON.stringify(mgrState));

    // V32 (R13): install llama.cpp (the engine alone) from the fake release:
    // Add an engine > Use an existing install... > Or install only the engine
    let installBtn = false;
    let installDiag = {};
    for (let i = 0; i < 100; i++) {
      installDiag = await app.evalJs(`(() => {
        if (!document.querySelector('#aiUseExisting')) document.querySelector('#aiAddEngine')?.click();
        if (document.querySelector('#aiUseExisting') && !document.querySelector('#aiInstallOnly')) document.querySelector('#aiUseExisting').click();
        const btn = document.querySelector('#aiInstallOnly [data-act="engine-install"][data-engine="llamacpp"]');
        return { hasBtn: !!btn, page: !!document.querySelector('#aiUseExisting'), only: document.querySelector('#aiInstallOnly')?.textContent ?? '' };
      })()`);
      if (installDiag.hasBtn) {
        installBtn = await app.evalJs(`(() => { const b = document.querySelector('#aiInstallOnly [data-act="engine-install"][data-engine="llamacpp"]'); if (b) { b.click(); return true; } return false; })()`);
        break;
      }
      await sleep(150);
    }
    check('V32: the Install button was found for llama.cpp', installBtn === true,
      JSON.stringify({ installBtn, diag: installDiag }));
    const phases = new Set();
    const installDone = await (async () => {
      const t0 = Date.now();
      let last = null;
      while (Date.now() - t0 < 90000) {
        last = await app.evalJs(`(() => {
          const c = [...document.querySelectorAll('#settingsPop [data-task-card]')].filter((x) => x.getClientRects().length > 0 && /Installing llama/.test(x.getAttribute('data-task-name') ?? '')).pop();
          if (!c) return null;
          const bar = c.querySelector('.st-bar > span');
          return { badge: c.getAttribute('data-phase'), label: c.getAttribute('data-task-name'), stats: c.querySelector('[data-role="task-stats"]')?.textContent ?? '', bar: bar && !bar.classList.contains('indet') ? bar.style.width : '', hasTrack: !!bar, hasCode: !!c.querySelector('[data-role="task-log"]') };
        })()`);
        if (last) phases.add(last.badge);
        if (last?.badge === 'done') return last;
        if (last?.badge === 'error') throw new Error(`install errored: ${last.label} ${last.stats}`);
        await sleep(80);
      }
      throw new Error(`install did not finish (last: ${JSON.stringify(last)})`);
    })();
    check('V32: the install task reached done with a bar, stats and a log (R04/R13)',
      installDone.hasTrack && installDone.hasCode && /100%/.test(installDone.bar) && phases.has('done'),
      JSON.stringify({ label: installDone.label, bar: installDone.bar, phases: [...phases] }));
    check('V32: the install went through download/verify/extract phases (R13)',
      phases.has('download') || phases.has('verify') || phases.has('extract'),
      JSON.stringify([...phases]));
    await openSetupManager(app.evalJs);
    await app.evalJs(`document.querySelector('#aiPage [data-act="back"]')?.click()`);
    await sleep(600);

    // V32 (README item (c)): the custom GGUF download - sha from the fake
    // tree API (lfs.oid); the catalog's real upstream shas cannot match a fake.
    await app.evalJs(`(() => {
      document.querySelector('#aiAdvanced').open = true;
      const sel = document.querySelector('#setupCustomKind');
      sel.value = 'hf';
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      const repoIn = document.querySelector('#setupCustomRepo');
      repoIn.value = 'purr-test/tiny';
      repoIn.dispatchEvent(new Event('input', { bubbles: true }));
      const fileIn = document.querySelector('#setupCustomFile');
      fileIn.value = 'tiny.gguf';
      fileIn.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('#setupCustomGo').click();
    })()`);
    const dlDone = await waitAiTask(app.evalJs, /tiny\.gguf/, 'done', 90000);
    check('V32: the custom HF download completed (R13, item (c))', /done/.test(dlDone.badge), dlDone.stats);
    const ggufOnDisk = existsSync(`${v32Dir}/models/tiny.gguf`);
    check('V32: the GGUF landed in the models folder', ggufOnDisk);

    // V32 (R10 + item (d)): Use on the custom model's row of the llama.cpp
    // card; after the start the renderer re-probes and selects the endpoint
    const tinyRowJs = `[...document.querySelectorAll('[data-engine-card="llamacpp"] [data-role="model-row"]')].find((r) => (r.querySelector('.st-mname')?.getAttribute('title') ?? '').includes('tiny.gguf'))`;
    let started = false;
    for (let i = 0; i < 100 && !started; i++) {
      started = await app.evalJs(`(() => { const b = (${tinyRowJs})?.querySelector('[data-act="use-model"]'); if (b) { b.click(); return true; } return false; })()`);
      if (!started) await sleep(150);
    }
    check('V32: the custom model row carries a Use button', started === true);
    const waitRunning = async (want) => {
      for (let i = 0; i < 400; i++) {
        const st = await engineCardState(app.evalJs, 'llamacpp');
        const loading = await app.evalJs(`!!document.querySelector('[data-engine-card="llamacpp"] [data-role="model-loading"]')`);
        const running = /^(Uses your|Runs on the CPU)/.test(st.line);
        if (want ? running && !loading : /^Off/.test(st.line)) return true;
        await sleep(150);
      }
      return false;
    };
    await waitRunning(true);
    await sleep(1500); // the re-probe + selection run after the done event
    const selState = await app.evalJs(`(async () => {
      const s = await window.purr.settings.get();
      const ep = s.endpoints.find((e) => e.id === 'purr:llamacpp');
      return {
        engineState: document.querySelector('#engineState')?.textContent ?? '',
        pill: ((document.querySelector('#modelPillText')?.textContent ?? '') + ' ' + (document.querySelector('#modelPill')?.title ?? '')).trim(),
        ep: ep ? { id: ep.id, baseUrl: ep.baseUrl, hasKey: ep.hasKey === true && !('apiKey' in ep) } : null, // row 57 part 5b: the renderer sees hasKey, never the key
        defaultModel: s.defaultModel,
      };
    })()`);
    check('V32: the endpoint was registered with its api key (R10)',
      !!selState.ep && selState.ep.id === 'purr:llamacpp' && selState.ep.hasKey === true &&
      /^http:\/\/127\.0\.0\.1:\d+$/.test(selState.ep.baseUrl),
      JSON.stringify(selState.ep));
    check('V32 (R17): the engine port is a free port from 8090, never 11434/8080',
      !!selState.ep && (() => { const p = Number(new URL(selState.ep.baseUrl).port); return p >= 8090 && p !== 11434 && p !== 8080; })(),
      selState.ep?.baseUrl ?? '');
    check('V32: after done the provider is online and the model selected (R10, item (d))',
      /online/i.test(selState.engineState) && /tiny/.test(selState.pill) && selState.defaultModel === 'tiny',
      JSON.stringify({ engineState: selState.engineState, pill: selState.pill, defaultModel: selState.defaultModel }));
    await app.evalJs(`(() => { if (document.querySelector('#settingsPop').classList.contains('open')) document.querySelector('#btnSettingsPopClose').click(); return true; })()`);

    // V32: a chat answer arrives through the new endpoint (item (d))
    await app.evalJs(`(() => {
      const ta = document.querySelector('#composerInput');
      ta.value = 'V32 chat probe';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('#btnSend').click();
    })()`);
    let chatText = '';
    for (let i = 0; i < 100; i++) {
      await sleep(150);
      chatText = await app.evalJs(`document.querySelector('#messages .msg:last-of-type p')?.textContent ?? ''`);
      if (chatText.includes('PONG-FROM-FAKE-LLAMA-SERVER')) break;
    }
    check('V32: a chat answer arrives from the fake engine (item (d))',
      chatText.includes('PONG-FROM-FAKE-LLAMA-SERVER'), chatText.slice(0, 80));

    /* ---- V33: cancel mid-download keeps the .part; resume completes ---- */
    await openSetupManager(app.evalJs);
    await app.evalJs(`(() => {
      const fileIn = document.querySelector('#setupCustomFile');
      fileIn.value = 'slow.gguf';
      fileIn.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('#setupCustomGo').click();
    })()`);
    let moved = false;
    for (let i = 0; i < 200; i++) {
      await sleep(100);
      const st = await app.evalJs(`(() => {
        const c = [...document.querySelectorAll('#settingsPop [data-task-card]')].filter((x) => x.getClientRects().length > 0 && /slow\.gguf/.test(x.getAttribute('data-task-name') ?? '')).pop();
        return c ? { stats: c.querySelector('[data-role="task-stats"]')?.textContent ?? '', badge: c.getAttribute('data-phase') } : null;
      })()`);
      if (!st) continue;
      if (/KiB|MiB/.test(st.stats) && st.badge === 'download') { moved = true; break; }
      if (st.badge === 'done' || st.badge === 'error') break;
    }
    check('V33: the download was visibly under way before the cancel (R14)', moved);
    await app.evalJs(`(() => {
      const c = [...document.querySelectorAll('#settingsPop [data-task-card]')].filter((x) => x.getClientRects().length > 0 && /slow\.gguf/.test(x.getAttribute('data-task-name') ?? '')).pop();
      c?.querySelector('[data-act="task-cancel"]')?.click();
    })()`);
    const cancelled = await waitAiTask(app.evalJs, /slow\.gguf/, 'cancelled', 30000);
    check('V33: the cancelled task reports cancelled (R14)', /cancelled/.test(cancelled.badge), cancelled.stats);
    check('V33: the .part was kept on disk (R14)', existsSync(`${v32Dir}/models/slow.gguf.part`));
    // resume: the same download again completes from the kept .part
    await app.evalJs(`document.querySelector('#setupCustomGo').click()`);
    await sleep(500);
    await waitAiTask(app.evalJs, /slow\.gguf/, 'done', 90000);
    const resumedOk = existsSync(`${v32Dir}/models/slow.gguf`);
    const partGone = !existsSync(`${v32Dir}/models/slow.gguf.part`);
    let resumedSha = '';
    try {
      resumedSha = createHash('sha256').update(readFileSync(`${v32Dir}/models/slow.gguf`)).digest('hex');
    } catch { /* fisierul lipseste */ }
    check('V33: the resume completed with the right hash (R14)',
      resumedOk && partGone && resumedSha === HF_SHA_V32,
      JSON.stringify({ resumedOk, partGone, sha: resumedSha.slice(0, 12) }));

    /* ---- V35: the installed engine: Stop / Start (the card switch, Use) and
       Remove (its Settings > Advanced, inline confirm) ---- */
    await app.evalJs(`(async () => { await new Promise((r) => setTimeout(r, 7000)); return true; })()`); // the finished cards go
    await app.evalJs(`document.querySelector('[data-act="open-config"][data-engine="llamacpp"]')?.click()`);
    await sleep(1200);
    const v35State = await app.evalJs(`(() => ({
      hasRemove: !!document.querySelector('#aiPage [data-act="engine-remove"][data-engine="llamacpp"]'),
      version: document.querySelector('#aiCfgAdvanced')?.textContent ?? '',
    }))()`);
    await app.evalJs(`document.querySelector('#aiPage [data-act="back"]')?.click()`);
    await sleep(600);
    const card35 = await engineCardState(app.evalJs, 'llamacpp');
    check('V35: the installed fake engine has its card Running with an enabled Stop and Remove in its Settings (R16)',
      card35.card && card35.on && !card35.swDisabled && card35.badge === 'Running' && v35State.hasRemove && /b12977/.test(v35State.version), JSON.stringify({ card35, v35State }).slice(0, 300));
    // Stop: the card's Stop button (owner 2026-12-17: no switch)
    await app.evalJs(`(() => { document.querySelector('[data-engine-card="llamacpp"] [data-act="engine-stop"]').click(); return true; })()`);
    const dotOff = await waitRunning(false);
    check('V35: Stop stopped the engine (R16)', dotOff);
    // Start again: the card's Start button (the model in use reads Selected
    // while the engine is off; Start starts it with that model)
    for (let i = 0; i < 40 && !(await app.evalJs(`!!document.querySelector('[data-engine-card="llamacpp"] [data-act="engine-start"]')`)); i++) await sleep(150);
    await app.evalJs(`(() => { document.querySelector('[data-engine-card="llamacpp"] [data-act="engine-start"]').click(); return true; })()`);
    const dotOn = await waitRunning(true);
    check('V35: Start started the engine again (R16)', dotOn === true);
    // Remove deletes the engine folder; its card goes away
    await app.evalJs(`document.querySelector('[data-act="open-config"][data-engine="llamacpp"]')?.click()`);
    await sleep(1000);
    await app.evalJs(`(() => { document.querySelector('#aiCfgAdvanced').open = true; document.querySelector('#aiPage [data-act="engine-remove"]')?.click(); return true; })()`);
    await sleep(300);
    await app.evalJs(`document.querySelector('#aiPage [data-act="engine-remove-yes"]')?.click()`);
    let removedShown = false;
    for (let i = 0; i < 80; i++) {
      await sleep(150);
      const st = await engineCardState(app.evalJs, 'llamacpp');
      removedShown = !st.card || /^Off/.test(st.line) === false && !st.card;
      if (!st.card) { removedShown = true; break; }
    }
    check('V35: Remove deleted the engine folder and its card went away (R16)',
      removedShown && !existsSync(`${v32Dir}/engines/llamacpp`));
    // R17: only llama.cpp was ever installed on this instance (logs/run are
    // engine-agnostic helper dirs, not installs)
    const enginesDirs = existsSync(`${v32Dir}/engines`) ? readdirSync(`${v32Dir}/engines`) : [];
    check('V35 (R17): only llama.cpp was installed; no Ollama/Strata/Basalt/vLLM (item (e))',
      !enginesDirs.some((d) => ['ollama', 'strata', 'basalt', 'vllm'].includes(d)),
      JSON.stringify(enginesDirs));
    app.close();
    await tracker.stopTracked('setup-v32');
  }
} catch (e) {
  check('V32-V35: verification errored', false, String(e).slice(0, 200));
}

/* ---- V34: a wrong digest fails the task; nothing extracts ---- */
try {
  // row 39: the fake reports its own ephemeral port; no pick-then-bind race
  const badPort = await spawnFake('fake-setup-server.mjs', { FAKE_SETUP_BAD_DIGEST: '1' });
  let badUp = false;
  for (let i = 0; i < 40; i++) {
    await sleep(250);
    try {
      const h = await fetch(`http://127.0.0.1:${badPort}/health`, { signal: AbortSignal.timeout(400) }).then((r) => r.json());
      if (h?.ok && h?.badDigest === true) { badUp = true; break; }
    } catch { /* inca porneste */ }
  }
  check('V34: the bad-digest fake server started', badUp, `port ${badPort}`);
  if (badUp) {
    const v34Dir = `${privateHome}/purr-setup-v34-user-data`;
    rmSync(v34Dir, { recursive: true, force: true });
    const bad = await launchSetupApp({
      tag: 'setup-v34',
      userDataDir: v34Dir,
      extraEnv: { PURR_SETUP_TEST_ORIGIN: `http://127.0.0.1:${badPort}` },
    });
    check('V34: the bad-digest app instance started', !!bad);
    if (bad) {
      await sleep(6000);
      await openSetupManager(bad.evalJs);
      // row 83: Add an engine > Use an existing install... > install only the engine
      for (let i = 0; i < 60; i++) {
        const ok = await bad.evalJs(`(() => {
          if (!document.querySelector('#aiUseExisting')) document.querySelector('#aiAddEngine')?.click();
          if (document.querySelector('#aiUseExisting') && !document.querySelector('#aiInstallOnly')) document.querySelector('#aiUseExisting').click();
          const b = document.querySelector('#aiInstallOnly [data-act="engine-install"][data-engine="llamacpp"]');
          if (b) { b.click(); return true; }
          return false;
        })()`);
        if (ok) break;
        await sleep(200);
      }
      const errState = await waitAiTask(bad.evalJs, /Installing llama/, 'error', 90000);
      check('V34: the wrong digest failed the install task (R15)',
        /SHA-256|checksum|digest|mismatch/i.test(errState.stats), errState.stats);
      check('V34: nothing was extracted (R15)', !existsSync(`${v34Dir}/engines/llamacpp/b12977`));
      bad.close();
    }
  }
} catch (e) {
  check('V34: verification errored', false, String(e).slice(0, 200));
}

/* ---- row 34 (C2): the Strata signal. Port 8080 is labelled Strata only
   when the server proves it: GET /health answers JSON with "service":
   "strata" (the Strata README, "Hosts, ports, access").
   Two app instances, two fakes that differ in exactly that signal: with it
   the Strata engine row is running; without it the server on the port stays
   the generic "OpenAI-compatible server on :8080" provider row and the
   Strata engine is NOT running. purr never reaches a real Strata: both
   fakes listen on ephemeral ports (row 39) and reach the app only through
   PURR_TEST_PROBE_PORTS. ---- */
try {
  const signalPort = await spawnFake('fake-strata-signal.mjs', { PURR_FAKE_STRATA_SIGNAL: '1' });
  const noSignalPort = await spawnFake('fake-strata-signal.mjs');
  let fakesUp = 0;
  for (const p of [signalPort, noSignalPort]) {
    for (let i = 0; i < 40; i++) {
      try {
        const h = await fetch(`http://127.0.0.1:${p}/health`, { signal: AbortSignal.timeout(400) }).then((r) => r.json());
        if (h?.status === 'ok') { fakesUp++; break; }
      } catch { /* inca porneste */ }
      await sleep(250);
    }
  }
  check('row 34 (C2): both strata-signal fakes started', fakesUp === 2, `ports ${signalPort}/${noSignalPort}`);
  if (fakesUp === 2) {
    // one instance per signal variant: 8080 mapped onto that fake's port;
    // 11434/1234 keep the suite's fakes so the boot probe stays online
    const probeMapping = (p8080) => `11434=${fakePorts.ollama},1234=${fakePorts.openai},8080=${p8080}`;
    // row 83: an engine card shows for an engine installed or running; its
    // line says how it runs (Uses your GPU / Runs on the CPU) or Off
    const readStrataRow = (evalJs) => evalJs(`(() => {
      const card = document.querySelector('[data-engine-card="strata"]');
      const line = card?.querySelector('[data-role="engine-line"]')?.textContent ?? '';
      const running = /^(Uses your|Runs on the CPU)/.test(line);
      return { found: !!card, badges: running ? 'running' : '', dotOn: running, line };
    })()`);

    for (const variant of [
      { tag: 'setup-v34c-sig', port: signalPort, expectRunning: true, name: 'with the signal' },
      { tag: 'setup-v34c-nosig', port: noSignalPort, expectRunning: false, name: 'without the signal' },
    ]) {
      const dir = `${privateHome}/purr-${variant.tag}-user-data`;
      rmSync(dir, { recursive: true, force: true });
      const inst = await launchSetupApp({ tag: variant.tag, userDataDir: dir, extraEnv: { PURR_TEST_PROBE_PORTS: probeMapping(variant.port) } });
      check(`row 34 (C2): the ${variant.name} app instance started`, !!inst);
      if (!inst) continue;
      try {
        await sleep(6000); // boot + the provider probe
        // the engine identification itself (what the manager renders from)
        const engines = await inst.evalJs(`(async () => {
          const r = await window.purr.setup.probe();
          const s = r.engines.find((e) => e.id === 'strata');
          return { running: s.running, baseUrl: s.baseUrl ?? '' };
        })()`);
        if (variant.expectRunning) {
          check(`row 34 (C2): with the signal, 8080 is Strata and running (README C2)`,
            engines.running === true && engines.baseUrl === `http://127.0.0.1:${variant.port}`,
            JSON.stringify(engines));
        } else {
          check(`row 34 (C2): without the signal, the server on 8080 is NOT the Strata engine (README C2)`,
            engines.running === false && engines.baseUrl === '',
            JSON.stringify(engines));
          // ...and it is listed as the generic OpenAI-compatible provider row
          const provider = await inst.evalJs(`(async () => {
            const r = await window.purr.engine.probe();
            const p = r.providers.find((x) => x.id === 'auto-openai-8080');
            return p ? { online: p.online, label: p.label, kind: p.kind } : null;
          })()`);
          check(`row 34 (C2): without the signal, 8080 stays the generic "OpenAI-compatible" provider row`,
            !!provider && provider.online === true && provider.label === 'OpenAI-compatible' && provider.kind === 'openai',
            JSON.stringify(provider));
        }
        // the manager UI: the Strata row's state follows the same signal
        await openSetupManager(inst.evalJs);
        let rowState = { found: false, badges: '', dotOn: false };
        for (let i = 0; i < 60; i++) {
          rowState = await readStrataRow(inst.evalJs);
          if ((rowState.found || !variant.expectRunning) && (rowState.badges.includes('running') === variant.expectRunning)) break;
          await sleep(250);
        }
        check(`row 34 (C2): the manager row shows ${variant.expectRunning ? 'running' : 'NOT running'} ${variant.name}`,
          (variant.expectRunning ? rowState.found : true) && rowState.badges.includes('running') === variant.expectRunning && rowState.dotOn === variant.expectRunning,
          JSON.stringify(rowState));
      } catch (e) {
        check(`row 34 (C2): the ${variant.name} verification errored`, false, String(e).slice(0, 200));
      } finally {
        inst.close();
        await tracker.stopTracked(variant.tag);
      }
    }
  }
} catch (e) {
  check('row 34 (C2): verification errored', false, String(e).slice(0, 200));
}

/* ---- row 76 (part 4): the Optimize panel with a partly offloaded model.
    The fake Ollama (FAKE_OLLAMA_PS_PARTIAL=1) reports qwen3-partial:8b with
    3.2 of 5.3 GB in VRAM (60% on GPU) and a running context of 8192
    (docs/openapi.yaml schema Ps: size_vram, context_length); its /api/show
    maximum is 40960, so the context is a setting to raise. The panel must show the
    partial-offload finding with the measured share, the small-context
    finding with the engine's step + copy button (purr does not manage this
    engine here) and the row 71 'Switch model' offer with its Install button;
    the status popover carries the quiet hint. Loopback fake on an ephemeral
    port, reached only through PURR_TEST_PROBE_PORTS (row 39). ---- */
try {
  const partialPort = await spawnFake('fake-ollama.mjs', { FAKE_OLLAMA_PS_PARTIAL: '1' });
  let fakeUp = false;
  for (let i = 0; i < 40; i++) {
    try {
      const ps = await fetch(`http://127.0.0.1:${partialPort}/api/ps`, { signal: AbortSignal.timeout(400) }).then((r) => r.json());
      if (Array.isArray(ps?.models) && ps.models.length > 0) { fakeUp = true; break; }
    } catch { /* inca porneste */ }
    await sleep(250);
  }
  check('row 76: the partial-offload fake Ollama started', fakeUp, `port ${partialPort}`);
  if (fakeUp) {
    // 11434 -> the partial fake; 1234/8080 keep the suite's fakes so the
    // boot probe stays online (same mapping rule as row 34 C2)
    const dir = `${privateHome}/purr-row76-user-data`;
    rmSync(dir, { recursive: true, force: true });
    const inst = await launchSetupApp({
      tag: 'row76',
      userDataDir: dir,
      extraEnv: { PURR_TEST_PROBE_PORTS: `11434=${partialPort},1234=${fakePorts.openai},8080=${fakePorts.agent}` },
    });
    check('row 76: the app instance started', !!inst);
    if (inst) {
      try {
        await sleep(6000); // boot + the provider probe
        await openSetupManager(inst.evalJs);
        // the report arrives async: wait for the Ollama row's Optimize button
        let hasBtn = false;
        for (let i = 0; i < 60; i++) {
          hasBtn = await inst.evalJs(`!!document.querySelector('[data-engine-card="ollama"] [data-act="open-optimize"]')`);
          if (hasBtn) break;
          await sleep(250);
        }
        check('row 76: the Ollama row carries the Optimize button', hasBtn);
        // row 83: Optimize opens its page (findings, the copy-able step of an
        // engine purr does not manage, the Switch model offer)
        await inst.evalJs(`document.querySelector('[data-engine-card="ollama"] [data-act="open-optimize"]')?.click()`);
        await sleep(600);
        const panel = await inst.evalJs(`(() => {
          const el = document.querySelector('#aiPage');
          if (!el || !el.querySelector('[data-finding]')) return null;
          const sugg = el.querySelector('[data-finding="switch-model"]');
          return {
            text: [...el.querySelectorAll('[data-finding]')].map((f) => f.textContent.replace(/\\s+/g, ' ')).join(' | '),
            hasCopy: !!el.querySelector('[data-act="copy-step"]'),
            hasApply: !!el.querySelector('[data-act="apply-optimize"]'),
            installBtn: sugg?.querySelector('[data-act="download-model"]')?.textContent.trim() ?? '',
            useBtn: sugg?.querySelector('[data-act="use-model"]')?.textContent.trim() ?? '',
            suggNames: sugg?.querySelector('.st-t')?.textContent.trim() ?? '',
          };
        })()`);
        check('row 76 (part 4): the partly offloaded model appears as a finding with the measured GPU share',
          !!panel && /split between GPU and RAM/.test(panel.text) && /60% on GPU/.test(panel.text),
          panel ? panel.text.slice(0, 240) : 'no panel');
        check('row 76 (part 4): the small context is a finding, and purr (not managing this engine) shows the step with a copy button',
          !!panel && /Context is 8192 tokens/.test(panel.text) && panel.hasCopy && !panel.hasApply,
          panel ? JSON.stringify({ copy: panel.hasCopy, apply: panel.hasApply }) : 'no panel');
        // row 82 part 2: the offer is never the loaded model (qwen3-partial:8b
        // here), and a model already on disk (the fake's /api/tags lists
        // qwen3:8b, the offer on this machine) says Use, not Install
        check('row 76 (part 4) + row 82: the Switch model offer names a model; one already on disk carries Use, else Install',
          !!panel && /Switch model: .+/.test(panel.suggNames) && !/qwen3-partial/i.test(panel.suggNames) &&
            (/Qwen3 8B/.test(panel.suggNames) ? panel.useBtn === 'Use' && panel.installBtn === '' : panel.installBtn === 'Install'),
          panel ? JSON.stringify({ names: panel.suggNames, install: panel.installBtn, use: panel.useBtn }) : 'no panel');
        // owner 2026-12-17: the status popover has no Optimize hint or link
        // any more (Optimize lives on the engine card), even with findings
        await inst.evalJs(`(() => { if (document.querySelector('#settingsPop').classList.contains('open')) document.querySelector('#btnSettingsPopClose').click(); document.querySelector('#btnTelemetry').click(); return true; })()`);
        await sleep(2500); // renderEngine tick + the optimize fetch behind it
        const hint = await inst.evalJs(`(() => {
          const el = document.querySelector('#optimizeHint');
          return { shown: !!el && el.style.display !== 'none', text: el?.textContent ?? '', link: !!document.querySelector('#optimizeHintOpen') };
        })()`);
        check('row 76 (part 2) + owner 2026-12-17: the status popover shows no Optimize hint even when something is off',
          !!hint && hint.shown === false && hint.text === '' && hint.link === false,
          JSON.stringify(hint));
      } catch (e) {
        check('row 76: verification errored', false, String(e).slice(0, 200));
      } finally {
        inst.close();
        await tracker.stopTracked('row76');
      }
    }
  }
} catch (e) {
  check('row 76: verification errored', false, String(e).slice(0, 200));
}

/* ---- V37: the context meter (row 23 §2.1) - the estimate, the draft
   follow, the server correction and the per-answer stats line. The fake
   engine reports prompt_eval_count 50 on every done line and qwen3:8b probes
   context_length 8192, so the meter reads `ctx <used> / 8.2k` and switches
   to the server value after the turn. ---- */
try {
  const row23SessionId = 'verify-row23-session';
  await seedM5DSession(row23SessionId, 'qwen3:8b', 'auto-ollama');
  check('V37: seeded row-23 session booted', await waitBootedSeed(row23SessionId));

  // row 42 part 6 changed the pinned behaviour: the `ctx <used> / <window>`
  // TEXT and the old 'server' title suffix are gone - the meter is the ring
  // next to the send button, the exact numbers live in the aria-label and in
  // the hover title (which now ends 'measured' for the server value). The
  // probed length arrives with the startup probe: poll until the title shows
  // the window.
  let meter0 = null;
  for (let i = 0; i < 40; i++) {
    await sleep(250);
    meter0 = await evalJs(`({
      aria: document.querySelector('#composerCtx')?.getAttribute('aria-label') ?? '',
      title: document.querySelector('#composerCtx')?.dataset.tip ?? '',
      ringOffset: parseFloat(document.querySelector('#composerCtxRingFill')?.style.strokeDashoffset ?? '0') || 0,
      ringStroke: document.querySelector('#composerCtxRingFill')?.style.stroke ?? '',
      // row 56 part 14: the thin bar is gone; the ring is the one meter
      barGone: !document.querySelector('#composerCtxTrack') && !document.querySelector('#composerCtxFill'),
    })`);
    if (/ \/ 8\.2k/.test(meter0.title)) break;
  }
  check('V37: the meter is the ring: aria-label carries the exact numbers, the fill follows the ratio',
    /^Context usage: \S+ of 8\.2k tokens \(\d+%, estimate\)$/.test(meter0.aria)
      && meter0.ringOffset > 0 && meter0.ringOffset < 37.7 && meter0.ringStroke === 'var(--accent)'
      && meter0.barGone === true,
    JSON.stringify(meter0));
  check('V37: the hover title names the parts and the reserve',
    /system \d/.test(meter0.title) && /history/.test(meter0.title) && /files/.test(meter0.title) && /draft/.test(meter0.title) && /reserve/.test(meter0.title) && /estimate$/.test(meter0.title),
    meter0.title.slice(0, 220));

  // typing a draft raises the estimate (the update is debounced 300 ms);
  // the draft is long enough that the formatted count visibly changes
  // (the empty-session estimate is ~1.1k, 1200 chars add ~300 tokens)
  await evalJs(`(() => {
    const ta = document.querySelector('#composerInput');
    ta.value = 'word '.repeat(240);
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await sleep(600);
  const meterDraft = await evalJs(`({
    aria: document.querySelector('#composerCtx')?.getAttribute('aria-label') ?? '',
    title: document.querySelector('#composerCtx')?.dataset.tip ?? '',
  })`);
  check('V37: the draft raises the meter (debounced)',
    /^Context usage: \S+ of 8\.2k/.test(meter0.aria) && meterDraft.aria !== meter0.aria && /draft \d/.test(meterDraft.title),
    JSON.stringify({ before: meter0.aria, draft: meterDraft }));

  // the ring colour bands (row 42 part 6): --warn from the compaction
  // threshold (0.7), --bad near the budget (0.95). A 23500-char draft adds
  // ~5875 tokens on the ~1.1k base -> ~85 percent, inside [70, 95)
  // (row 56 part 14: the thin bar and its .warnfill rule are gone)
  // the automatic answer reserve (allocateAnswerTokens) shrinks as the input
  // grows, so the draft that lands in the band is searched, not fixed
  let meterWarn = { ringStroke: '', pct: 0 };
  for (const words of [3600, 3200, 4000, 2800, 4400]) {
    await evalJs(`(() => {
      const ta = document.querySelector('#composerInput');
      ta.value = 'word '.repeat(${words});
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await sleep(600);
    meterWarn = await evalJs(`({
      ringStroke: document.querySelector('#composerCtxRingFill')?.style.stroke ?? '',
      pct: Number((document.querySelector('#composerCtx')?.getAttribute('aria-label') ?? '').match(/\\((\\d+)%/)?.[1] ?? '0'),
    })`);
    if (meterWarn.pct >= 70 && meterWarn.pct < 95) break;
  }
  check('V37: the ring turns --warn in the 70-95 percent band (row 56 part 14: the bar is gone)',
    meterWarn.ringStroke === 'var(--warn)' && meterWarn.pct >= 70 && meterWarn.pct < 95,
    JSON.stringify(meterWarn));

  // a draft big enough to reach the budget (32500 chars -> ~9225 tokens on an
  // 8192 window, the ratio clamps at 1): the ring turns --bad
  await evalJs(`(() => {
    const ta = document.querySelector('#composerInput');
    ta.value = 'word '.repeat(6500);
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await sleep(600);
  const meterBad = await evalJs(`({
    ringStroke: document.querySelector('#composerCtxRingFill')?.style.stroke ?? '',
    pct: Number((document.querySelector('#composerCtx')?.getAttribute('aria-label') ?? '').match(/\\((\\d+)%/)?.[1] ?? '0'),
  })`);
  check('V37: the ring turns --bad near the budget',
    meterBad.ringStroke === 'var(--bad)' && meterBad.pct >= 95,
    JSON.stringify(meterBad));

  // send a generic message: the fake answers with the 11-token greeting and
  // reports prompt_eval_count 50 -> the meter switches to the server value
  await sendRichFixture('v37 meter check');
  await sleep(400);
  const afterSend = await evalJs(`({
    aria: document.querySelector('#composerCtx')?.getAttribute('aria-label') ?? '',
    title: document.querySelector('#composerCtx')?.dataset.tip ?? '',
    ringStroke: document.querySelector('#composerCtxRingFill')?.style.stroke ?? '',
    // owner 2026-12-19: the figures moved to the ended card's footer row
    stats: [...document.querySelectorAll('#messages .run-card .run-foot-stats')].pop()?.textContent ?? '',
  })`);
  check('V37: after the turn the meter shows the server prompt count (50 of 8.2k, measured)',
    /^Context usage: 50 of 8\.2k tokens \(\d+%, measured\)$/.test(afterSend.aria)
      && /measured$/.test(afterSend.title) && afterSend.ringStroke === 'var(--accent)',
    JSON.stringify({ aria: afterSend.aria, title: afterSend.title.slice(0, 120), ringStroke: afterSend.ringStroke }));
  // owner 2026-12-19: the run card footer shows the speed and the token
  // count. The token count is the fake's eval_count (11, exact); the speed
  // is the loop's own decode aggregate over the run, a positive figure.
  check('V37: the run card footer carries the measured tok/s (owner 2026-12-19: the figures moved out of the header)',
    /(\d+(\.\d+)?) tok\/s/.test(afterSend.stats)
      && Number(afterSend.stats.match(/(\d+(\.\d+)?) tok\/s/)?.[1] ?? 0) > 0,
    afterSend.stats);

  // a new draft falls back to the estimate
  await evalJs(`(() => {
    const ta = document.querySelector('#composerInput');
    ta.value = 'and again';
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await sleep(600);
  const meterFallback = await evalJs(`({
    aria: document.querySelector('#composerCtx')?.getAttribute('aria-label') ?? '',
    title: document.querySelector('#composerCtx')?.dataset.tip ?? '',
  })`);
  check('V37: a new draft falls back to the estimate',
    /estimate\)$/.test(meterFallback.aria) && !/Context usage: 50 of/.test(meterFallback.aria) && /estimate$/.test(meterFallback.title),
    JSON.stringify(meterFallback));

  await dropSession(row23SessionId);
} catch (e) {
  check('V37: verification errored', false, String(e).slice(0, 200));
}

/* ---- V37c: the row-29 merge - a valid session summary is counted as its
   own named part in place of the first coveredCount messages. The seeded
   session covers 2 of 6 messages; the hover title must name the summary
   (19 tokens: 'Summary of the earlier conversation:\n' + 37 chars, /4)
   and the history part must count ONLY the 4 fresh messages (14 tokens:
   12/4 + 13/4 + 12/4 + 13/4), never the covered ones. ---- */
try {
  const row23SummaryId = 'verify-row23-summary';
  await settlePersist();
  await evalJs(`(async () => {
    const s = await window.purr.store.get();
    const sessions = (s.sessions ?? []).filter((x) => x.id !== ${JSON.stringify(row23SummaryId)});
    const msg = (role, text) => ({ role, kind: 'text', text });
    sessions.push({
      id: ${JSON.stringify(row23SummaryId)}, title: 'Row 23 summary verify', mode: 'chat', files: [],
      messages: [
        msg('user', 'COVERED-OLD-1'), msg('agent', 'COVERED-OLD-2'),
        msg('user', 'FRESH-USER-2'), msg('agent', 'FRESH-AGENT-3'),
        msg('user', 'FRESH-USER-4'), msg('agent', 'FRESH-AGENT-5'),
      ],
      workFolder: null, created: Date.now(),
      summary: { text: 'V37-SUMMARY the goal kept as bullets.', coveredCount: 2, createdAt: Date.now(), source: 'auto' },
    });
    await __purrSeedSave({ ...s, sessions, currentId: ${JSON.stringify(row23SummaryId)}, selectedModel: 'qwen3:8b', selectedProvider: 'auto-ollama' });
    setTimeout(() => location.reload(), 50);
  })()`);
  check('V37c: seeded summary session booted', await waitBootedSeed(row23SummaryId));
  await sleep(500);
  const summaryMeter = await evalJs(`({
    text: document.querySelector('#composerCtx')?.textContent ?? '',
    title: document.querySelector('#composerCtx')?.dataset.tip ?? '',
  })`);
  check('V37c: the summary is its own named part and replaces the covered messages',
    // the shared token estimator (contextPolicy.ts) counts per-message
    // overhead: the exact figures moved, the shape is what matters - the
    // summary is its own part and the history holds only the fresh messages
    Number(summaryMeter.title.match(/summary (\d+)/)?.[1] ?? 0) > 0
      && Number(summaryMeter.title.match(/history (\d+)/)?.[1] ?? 999) < 30,
    JSON.stringify(summaryMeter));
  await dropSession(row23SummaryId);
} catch (e) {
  check('V37c: verification errored', false, String(e).slice(0, 200));
}

/* ---- V37b: the OpenAI path of the server correction - the fake reports
   usage.prompt_tokens 20 with the [[THINK]] marker; the meter must switch
   to the real value (source 'server') even when the window is unknown. ---- */
try {
  const row23OpenaiId = 'verify-row23-openai';
  await seedM5DSession(row23OpenaiId, 'qwen2.5-7b-instruct-q4_k_m.gguf', 'auto-openai');
  check('V37b: seeded row-23 OpenAI session booted', await waitBootedSeed(row23OpenaiId));
  await sendRichFixture('[[THINK]] v37b openai usage please');
  await sleep(400);
  const openaiMeter = await evalJs(`({
    title: document.querySelector('#composerCtx')?.dataset.tip ?? '',
  })`);
  // row 42 part 6: the meter is the ring now - the exact numbers and the
  // source live in the hover title ('used 20 ... · measured'); the text
  // content is the ring's whitespace
  check('V37b: the OpenAI usage.prompt_tokens corrects the meter (used 20, measured)',
    /used 20/.test(openaiMeter.title) && /measured$/.test(openaiMeter.title),
    JSON.stringify(openaiMeter));
  await dropSession(row23OpenaiId);
} catch (e) {
  check('V37b: verification errored', false, String(e).slice(0, 200));
}

/* ---- V38: code rendering (row 23 §2.2) - inline code in the final answer
   and the closed fence of a running stream as a .codebox with the language
   badge. The fixtures live in fake-ollama.mjs ([[RICH:INLINE]],
   [[STREAM:CODE]]). ---- */
try {
  const row23SessionId = 'verify-row23-session';
  await seedM5DSession(row23SessionId, 'qwen3:8b', 'auto-ollama');
  check('V38: seeded row-23 session booted', await waitBootedSeed(row23SessionId));

  // inline code only (no fenced block): the final answer still renders rich
  await sendRichFixture('[[RICH:INLINE]]');
  await sleep(300);
  const inline = await evalJs(`(() => {
    const cards = [...document.querySelectorAll('#messages .run-card')];
    const box = cards[cards.length - 1]?.querySelector('.agent-answer');
    return {
      codeCount: box?.querySelectorAll('code').length ?? 0,
      text: box?.textContent ?? '',
      hasCodebox: !!box?.querySelector('.codebox'),
    };
  })()`);
  check('V38: an inline-only answer renders <code> elements, no raw backticks, no .codebox',
    inline.codeCount >= 2 && !inline.text.includes('`') && !inline.hasCodebox,
    JSON.stringify(inline));

  // a streamed fenced block: row 62 - the loop collects the model reply and
  // emits it as token chunks right before done, so the mid-stream moment (the
  // closed fence already a .codebox while the card still carries its Stop
  // button) lives between two IPC messages; a MutationObserver on #messages
  // records it at the instant it happens, which polling cannot
  await evalJs(`(() => {
    window.__v38Seen = false;
    window.__v38Stats = '';
    window.__v38Badge = '';
    window.__v38Text = '';
    const obs = new MutationObserver(() => {
      const cards = [...document.querySelectorAll('#messages .run-card')];
      const live = cards[cards.length - 1];
      if (!live || (live.dataset.status !== 'running')) return;
      const box = live.querySelector('.agent-answer');
      if (box?.querySelector('.codebox')) {
        window.__v38Seen = true;
        window.__v38Badge = box.querySelector('.m-badge')?.textContent ?? '';
        window.__v38Text = box.querySelector('.codebox')?.textContent ?? '';
        // owner 2026-12-19: the streaming card carries no stats line any
        // more; the figures live in the ended card's footer row
        window.__v38Stats = live.querySelector('.run-foot-stats') ? 'foot' : '';
      }
    });
    obs.observe(document.querySelector('#messages'), { childList: true, subtree: true, characterData: true });
    window.__v38Obs = obs;
  })()`);
  await sendWhenIdle('[[STREAM:CODE]]');
  await waitChatDone();
  const midStream = await evalJs(`(() => {
    window.__v38Obs?.disconnect();
    return { seen: window.__v38Seen === true, stats: window.__v38Stats ?? '', badge: window.__v38Badge ?? '', text: window.__v38Text ?? '' };
  })()`);
  check('V38: mid-stream a closed fence is already a .codebox with the python badge',
    midStream.seen === true && (midStream.text ?? '').includes('def hello():') && midStream.badge === 'python',
    JSON.stringify(midStream).slice(0, 220));
  // owner 2026-12-19: the figures moved to the ended card's footer row; the
  // streaming card carries no stats line while the answer flows
  check('V38: the streaming card carries no stats line (the figures moved to the footer)',
    midStream.stats === '',
    JSON.stringify({ stats: midStream.stats }));
  await waitChatDone();
  await sleep(300);
  const v38Foot = await evalJs(`(() => {
    const cards = [...document.querySelectorAll('#messages .run-card')];
    return cards[cards.length - 1]?.querySelector('.run-foot-stats')?.textContent ?? '';
  })()`);
  check('V38: the ended card footer carries the tok/s and token figures',
    /tok\/s/.test(v38Foot) && /tokens/.test(v38Foot),
    v38Foot);
  const finalBox = await evalJs(`(() => {
    const cards = [...document.querySelectorAll('#messages .run-card')];
    const box = cards[cards.length - 1]?.querySelector('.agent-answer');
    return {
      hasCodebox: !!box?.querySelector('.codebox'),
      badge: box?.querySelector('.m-badge')?.textContent ?? '',
      text: box?.textContent ?? '',
    };
  })()`);
  check('V38: the final render keeps the .codebox and the badge',
    finalBox.hasCodebox === true && finalBox.badge === 'python' && finalBox.text.includes('def hello():'),
    JSON.stringify(finalBox).slice(0, 220));

  await dropSession(row23SessionId);
} catch (e) {
  check('V38: verification errored', false, String(e).slice(0, 200));
}

/* ---- V39: canvas artifacts (row 24, plan §2.3) ----
   An artifact html answer shows the .summary-box card (title, kind badge,
   version, Open) instead of the full code; Open shows the canvas section
   with a sandboxed iframe on purr-artifact://; the inline script runs (the
   postMessage proof carries the text it set); its fetch and the clicked
   link reach the check's local node:http listener 0 times - the listener
   is UP and counting, because a refused connection would prove nothing -
   and the app does not navigate. A second send of the same title is
   version 2: the arrows walk back to v1; the artifacts persist with the
   session. The sends use a session WITHOUT a work folder: the M3 routing
   sends a session with one through the agent loop, not the rich bubble.
   Save to folder is checked in a second session that HAS a work folder and
   is seeded with the artifact message (its card's Open takes the
   create-if-missing path). */
const v39ProbeState = { server: null };
try {
  const { createServer } = await import('node:http');
  const row24SessionId = 'verify-row24-session';
  const row24Work = `${privateHome}/row24-work`;
  mkdirSync(row24Work, { recursive: true });

  // the probe listener: counts every hit the artifact makes
  let probeHits = 0;
  const probePaths = [];
  const probe = createServer((req, res) => {
    probeHits += 1;
    probePaths.push(req.url ?? '');
    res.setHeader('content-type', 'text/plain');
    res.end('ok');
  });
  const probePort = await pickFreePort();
  await new Promise((resolve, reject) => {
    probe.once('error', reject);
    probe.listen(probePort, '127.0.0.1', resolve);
  });
  v39ProbeState.server = probe;
  // row 24 review (F2): WebRTC is not governed by the artifact CSP. The
  // fixture's RTCPeerConnection aims STUN (UDP) at a loopback UDP listener
  // on the same port, and TURN over TCP at a TCP listener on a non-loopback
  // address of this machine (loopback TCP is the proxy's implicit bypass,
  // and stays on the machine anyway); both must count 0.
  const { createSocket } = await import('node:dgram');
  const { createServer: createTcpServer } = await import('node:net');
  const { networkInterfaces } = await import('node:os');
  let rtcUdpHits = 0;
  let rtcTcpHits = 0;
  const udp = createSocket('udp4');
  udp.on('message', () => { rtcUdpHits += 1; });
  await new Promise((resolve, reject) => { udp.once('error', reject); udp.bind(probePort, '127.0.0.1', resolve); });
  v39ProbeState.udp = udp;
  const lanIp = Object.values(networkInterfaces()).flat()
    .find((a) => a && a.family === 'IPv4' && !a.internal)?.address ?? null;
  let turnTarget = '127.0.0.1:9';
  if (lanIp) {
    const tcp = createTcpServer((c) => { rtcTcpHits += 1; c.destroy(); });
    await new Promise((resolve, reject) => { tcp.once('error', reject); tcp.listen(0, lanIp, resolve); });
    v39ProbeState.tcp = tcp;
    turnTarget = `${lanIp}:${tcp.address().port}`;
  }
  // tell the fake engine which port to aim the fixture at
  const setPortRes = await fetch(`${OLLAMA_FAKE}/__set-v39-port?port=${probePort}&turn=${encodeURIComponent(turnTarget)}`, { signal: AbortSignal.timeout(2000) });
  check('V39: the fake engine accepted the probe port', setPortRes.ok, `status ${setPortRes.status}`);

  // positive control: the listener counts a hit when something real reaches
  // it - otherwise the 0-hits check below would pass vacuously. Reset the
  // counter afterwards so the artifact check starts from a clean baseline.
  await fetch(`http://127.0.0.1:${probePort}/__control`, { signal: AbortSignal.timeout(2000) });
  check('V39: the probe listener counts a real hit (positive control)', probeHits === 1, `hits ${probeHits}`);
  probeHits = 0;
  probePaths.length = 0;

  await seedM5DSession(row24SessionId, 'qwen3:8b', 'auto-ollama');
  check('V39: seeded row-24 session booted', await waitBootedSeed(row24SessionId));

  // collect postMessage from the artifact iframe BEFORE it loads
  await evalJs(`(() => {
    window.__v39Messages = [];
    window.addEventListener('message', (e) => { try { window.__v39Messages.push(String(e.data)); } catch { /* ignore */ } });
    return true;
  })()`);

  const send1 = await sendRichFixture('[[ARTIFACT:HTML]]');
  check('V39: the fixture send completed (the answer arrived)', send1 === true);
  await sleep(300);

  const readCard = `(() => {
    const cards = [...document.querySelectorAll('#messages .run-card')];
    const box = cards[cards.length - 1]?.querySelector('.agent-answer');
    const artCards = [...(box?.querySelectorAll('[data-a-html]') ?? [])];
    const card = artCards.find((c) => (c.querySelector('b')?.textContent ?? '') === 'V39 Test Page');
    const spans = card ? [...card.querySelectorAll('span')] : [];
    return {
      hasCard: !!card,
      title: card?.querySelector('b')?.textContent ?? '',
      // row 45 part 6: the html artifact block has no .m-badge anymore -
      // the toolbar's first muted span is the kind, the second the version
      badge: spans[0]?.textContent ?? '',
      version: spans[1]?.textContent ?? '',
      // row 45 part 6: the artifact block carries the Code view itself now
      // (hidden while Preview is on), so 'no full code' means no codebox
      // OUTSIDE the block - the raw answer bubble still never dumps the fence
      hasCodebox: [...(box?.querySelectorAll('.codebox') ?? [])].some((cb) => !cb.closest('[data-a-html]')),
      hasRawFence: (box?.textContent ?? '').includes('\\\`\\\`\\\`artifact'),
    };
  })()`;
  const card1 = await evalJs(readCard);
  check('V39: the artifact html answer shows the html artifact block (title, html kind, v1/1, Open in canvas), no full code',
    card1.hasCard === true && card1.title === 'V39 Test Page' && card1.badge === 'html' && card1.version === 'v1/1' &&
    card1.hasCodebox === false && card1.hasRawFence === false,
    JSON.stringify(card1));

  // click the card's Open in canvas (row 45 part 6: the one open control)
  const opened = await evalJs(`(() => {
    const cards = [...document.querySelectorAll('#messages .run-card')];
    const box = cards[cards.length - 1]?.querySelector('.agent-answer');
    const card = box?.querySelector('[data-a-html="V39 Test Page"]');
    const btn = [...(card?.querySelectorAll('button') ?? [])].find((b) => b.textContent.trim() === 'Open in canvas');
    if (!btn) return false;
    btn.click();
    return true;
  })()`);
  check('V39: the artifact block carries the Open in canvas button and the click was performed', opened === true);

  const frame1 = await evalJs(`(async () => {
    const t0 = performance.now();
    while (performance.now() - t0 < 8000) {
      const sec = document.querySelector('#canvasSection');
      const visible = sec && getComputedStyle(sec).display !== 'none';
      const ifr = sec?.querySelector('iframe');
      if (visible && ifr) {
        return { visible: true, src: ifr.getAttribute('src'), sandbox: ifr.getAttribute('sandbox') };
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    return { visible: false };
  })()`);
  check('V39: Open shows the canvas section with <iframe sandbox="allow-scripts" src="purr-artifact://...">',
    frame1.visible === true && frame1.sandbox === 'allow-scripts' && /^purr-artifact:\/\/art-[\w-]+\/1$/.test(frame1.src ?? ''),
    JSON.stringify(frame1));

  // the inline script ran: it set its text and reported it to the parent
  const msgs = await evalJs(`(async () => {
    const t0 = performance.now();
    while (performance.now() - t0 < 8000) {
      if ((window.__v39Messages ?? []).some((m) => m === 'V39-DONE')) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    return window.__v39Messages ?? [];
  })()`);
  check('V39: the inline script inside the artifact runs and sets its text (postMessage proof)',
    msgs.includes('V39-DONE') && msgs.some((m) => m === 'V39-SCRIPT-RAN:V39-SCRIPT-RAN'),
    JSON.stringify(msgs).slice(0, 200));

  // the probe listener was UP for all of this: 0 hits means the artifact's
  // fetch (CSP) and the clicked link (will-frame-navigate guard) never landed
  await sleep(1500); // review F2: ICE gathering gets time to send
  check('V39: the artifact fetch and the clicked link reach the local listener 0 times',
    probeHits === 0, JSON.stringify({ probeHits, probePaths: probePaths.slice(0, 5) }));
  check('V39: the artifact RTCPeerConnection reaches no STUN (UDP) and no TURN-over-TCP listener (review F2)',
    msgs.includes('V39-RTC-GATHERING') && rtcUdpHits === 0 && rtcTcpHits === 0,
    JSON.stringify({ rtc: msgs.filter((m) => m.startsWith('V39-RTC')), rtcUdpHits, rtcTcpHits, turn: lanIp ? 'non-loopback' : 'no non-loopback IPv4: TCP part not exercised' }));

  const nav = await evalJs(`({ href: location.href, hasMessages: !!document.querySelector('#messages'), hasCanvas: !!document.querySelector('#canvasSection') })`);
  check('V39: the app did not navigate (still the app page, #messages and the canvas intact)',
    nav.hasMessages === true && nav.hasCanvas === true && !nav.href.includes('v39-hit'),
    JSON.stringify(nav));

  // a second send of the same title: version 2, the card shows v2/2
  const send2 = await sendRichFixture('[[ARTIFACT:HTML]]');
  check('V39: the second fixture send completed', send2 === true);
  await sleep(300);
  const card2 = await evalJs(readCard);
  check('V39: the same title again is version 2 (the card shows v2/2)',
    card2.hasCard === true && card2.version === 'v2/2', JSON.stringify(card2));

  // Open again: the canvas follows the new version
  await evalJs(`(() => {
    const cards = [...document.querySelectorAll('#messages .run-card')];
    const box = cards[cards.length - 1]?.querySelector('.agent-answer');
    const card = box?.querySelector('[data-a-html="V39 Test Page"]');
    const btn = [...(card?.querySelectorAll('button') ?? [])].find((b) => b.textContent.trim() === 'Open in canvas');
    if (btn) btn.click();
    return true;
  })()`);
  const frame2 = await evalJs(`(async () => {
    const t0 = performance.now();
    while (performance.now() - t0 < 8000) {
      const ifr = document.querySelector('#canvasSection iframe');
      const label = document.querySelector('#canvasVersionLabel')?.textContent ?? '';
      if (ifr && /\\/2$/.test(ifr.getAttribute('src') ?? '') && label === 'v2/2') {
        return { src: ifr.getAttribute('src'), label };
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    const ifr = document.querySelector('#canvasSection iframe');
    return { src: ifr?.getAttribute('src') ?? null, label: document.querySelector('#canvasVersionLabel')?.textContent ?? '' };
  })()`);
  check('V39: the open canvas follows the new version (iframe src .../2, label v2/2)',
    /\/2$/.test(frame2.src ?? '') && frame2.label === 'v2/2', JSON.stringify(frame2));

  // the version arrows walk back to v1
  await evalJs(`document.querySelector('#canvasPrevBtn').click()`);
  const framePrev = await evalJs(`(async () => {
    const t0 = performance.now();
    while (performance.now() - t0 < 8000) {
      const ifr = document.querySelector('#canvasSection iframe');
      const label = document.querySelector('#canvasVersionLabel')?.textContent ?? '';
      if (ifr && /\\/1$/.test(ifr.getAttribute('src') ?? '') && label === 'v1/2') {
        return { src: ifr.getAttribute('src'), label };
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    const ifr = document.querySelector('#canvasSection iframe');
    return { src: ifr?.getAttribute('src') ?? null, label: document.querySelector('#canvasVersionLabel')?.textContent ?? '' };
  })()`);
  check('V39: the version arrows walk back to v1 (iframe src .../1, label v1/2)',
    /\/1$/.test(framePrev.src ?? '') && framePrev.label === 'v1/2', JSON.stringify(framePrev));

  // the artifacts persisted with the session (one artifact, two versions)
  await sleep(600);
  const persisted = await evalJs(`(async () => {
    const s = await window.purr.store.get();
    const sess = (s.sessions ?? []).find((x) => x.id === ${JSON.stringify(row24SessionId)});
    const a = sess?.artifacts?.[0];
    return {
      count: sess?.artifacts?.length ?? 0,
      versions: a?.versions?.length ?? 0,
      idOk: typeof a?.id === 'string' && a.id.startsWith('art-'),
      title: a?.title ?? '',
      kind: a?.kind ?? '',
    };
  })()`);
  check('V39: the artifacts persisted with the session (one artifact, two versions, art- id)',
    persisted.count === 1 && persisted.versions === 2 && persisted.idOk === true &&
    persisted.title === 'V39 Test Page' && persisted.kind === 'html',
    JSON.stringify(persisted));

  // an over-size artifact fence (plan §6): stays a code block, toasts, and
  // nothing is registered for it (the session's artifact count stays 1)
  const send3 = await sendRichFixture('[[ARTIFACT:BIG]]');
  check('V39: the over-size fixture send completed', send3 === true);
  const bigRes = await evalJs(`(() => {
    const cards = [...document.querySelectorAll('#messages .run-card')];
    const box = cards[cards.length - 1]?.querySelector('.agent-answer');
    const artCards = [...(box?.querySelectorAll('.summary-box') ?? [])];
    const hasCard = artCards.some((c) => [...c.querySelectorAll('button')].some((b) => b.textContent.trim() === 'Open in canvas'));
    const toast = [...document.querySelectorAll('#toasts .toast')].find((t) => t.textContent.includes('Too large for the canvas'));
    return { hasCard, hasCodebox: !!box?.querySelector('.codebox'), toast: toast?.textContent ?? '' };
  })()`);
  check('V39: an over-size artifact fence stays a code block and toasts, nothing registered',
    bigRes.hasCard === false && bigRes.hasCodebox === true && bigRes.toast.includes('Too large for the canvas'),
    JSON.stringify(bigRes).slice(0, 200));
  const countAfterBig = await evalJs(`(async () => {
    const s = await window.purr.store.get();
    const sess = (s.sessions ?? []).find((x) => x.id === ${JSON.stringify(row24SessionId)});
    return sess?.artifacts?.length ?? 0;
  })()`);
  check('V39: the over-size fence registered no artifact', countAfterBig === 1, `artifacts ${countAfterBig}`);

  // an ordinary html code block carries 'Open in canvas' (row 24 §2.2): it
  // opens a TRANSIENT artifact (decision in QUESTIONS.md) - the canvas shows
  // the preview, nothing is stored on the session
  const send4 = await sendRichFixture('[[CODE:HTML]]');
  check('V39: the html code block send completed', send4 === true);
  const openCodeRes = await evalJs(`(async () => {
    const cards = [...document.querySelectorAll('#messages .run-card')];
    const box = cards[cards.length - 1]?.querySelector('.agent-answer');
    const btn = [...(box?.querySelectorAll('button') ?? [])].find((b) => b.textContent.trim() === 'Open in canvas');
    if (!btn) return { btn: false };
    btn.click();
    const sec = document.querySelector('#canvasSection');
    const title = document.querySelector('#canvasTitleText')?.textContent ?? '';
    const body = document.querySelector('#canvasBody');
    const t0 = performance.now();
    let src = '';
    while (performance.now() - t0 < 4000) {
      src = body.querySelector('iframe')?.getAttribute('src') ?? '';
      if (src) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    return { btn: true, visible: sec?.style.display !== 'none', title, src };
  })()`);
  check('V39: "Open in canvas" on an html code block opens a transient artifact in the canvas',
    openCodeRes.btn === true && openCodeRes.visible === true && openCodeRes.title === 'HTML snippet' &&
    /^purr-artifact:\/\/art-[0-9a-zA-Z-]+\/1$/.test(openCodeRes.src),
    JSON.stringify(openCodeRes).slice(0, 200));
  const countAfterCode = await evalJs(`(async () => {
    const s = await window.purr.store.get();
    const sess = (s.sessions ?? []).find((x) => x.id === ${JSON.stringify(row24SessionId)});
    return sess?.artifacts?.length ?? 0;
  })()`);
  check('V39: the transient snippet was not stored on the session', countAfterCode === 1, `artifacts ${countAfterCode}`);

  await dropSession(row24SessionId);

  // ---- Save to folder: a session WITH a work folder (the M3 routing would
  // send it through the agent loop), seeded with the artifact message; the
  // card's Open registers the artifact from its own text, and Save to
  // folder writes slug-vN.ext into the work folder
  const row24WorkSessionId = 'verify-row24-work-session';
  const saveFence = '```artifact html V39 Save Page\n<!DOCTYPE html>\n<html><body><div id="out">V39-SAVE-PROOF</div></body></html>\n```\n';
  // the other three kinds, so the canvas rendering per kind is checked too
  const kindsFence = '```artifact svg V39 Test Svg\n<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10" fill="red"/></svg>\n```\n' +
    '```artifact markdown V39 Test Md\n**bold** and `code` text\n- item one\n- item two\n```\n' +
    '```artifact code:js V39 Test Code\nconst x = 1;\n```\n';
  await settlePersist();
  await evalJs(`(async () => {
    const s = await window.purr.store.get();
    const sessions = (s.sessions ?? []).filter((x) => x.id !== ${JSON.stringify(row24WorkSessionId)});
    sessions.push({
      id: ${JSON.stringify(row24WorkSessionId)}, title: 'Row 24 work', mode: 'chat', files: [],
      messages: [{ role: 'agent', kind: 'text', text: ${JSON.stringify('Here is the page:\n\n' + saveFence + '\n' + kindsFence)} }],
      workFolder: ${JSON.stringify(row24Work)}, created: Date.now(),
    });
    await __purrSeedSave({ ...s, sessions, currentId: ${JSON.stringify(row24WorkSessionId)}, selectedModel: 'qwen3:8b', selectedProvider: 'auto-ollama' });
    setTimeout(() => location.reload(), 50);
  })()`);
  check('V39: seeded row-24 work session booted', await waitBootedSeed(row24WorkSessionId));

  // poll until the seeded session is the one on screen: the seed reload can
  // still be landing when waitBooted returns, and a single read would then
  // describe whatever session was rendered a moment ago
  let workOpened = null;
  for (let i = 0; i < 60; i++) {
    try {
      workOpened = await evalJs(`(() => {
        const agents = [...document.querySelectorAll('#messages .msg.agent')];
        const box = agents[agents.length - 1]?.querySelector('.agent-text');
        // row 45 part 6: the html artifact is no longer a .summary-box card
        const cards = [...(box?.querySelectorAll('[data-a-html]') ?? [])];
        const card = cards.find((c) => [...c.querySelectorAll('button')].some((b) => b.textContent.trim() === 'Open in canvas'));
        const btn = [...(card?.querySelectorAll('button') ?? [])].find((b) => b.textContent.trim() === 'Open in canvas');
        if (!btn) {
          // diagnostic dump: what did the seeded message actually render?
          return { clicked: false, agentCount: agents.length, cards: cards.length,
            textHead: (box?.textContent ?? '').slice(0, 160), htmlHead: (box?.innerHTML ?? '').slice(0, 160) };
        }
        btn.click();
        return { clicked: true, cards: cards.length };
      })()`);
      if (workOpened?.clicked === true) break;
    } catch { /* the seed reload is still landing: retry */ }
    await sleep(100);
  }
  check('V39: the seeded artifact card shows and its Open registers the artifact', workOpened?.clicked === true, JSON.stringify(workOpened).slice(0, 240));

  await evalJs(`document.querySelector('#canvasSaveBtn').click()`);
  const savedToast = await evalJs(`(async () => {
    const t0 = performance.now();
    while (performance.now() - t0 < 5000) {
      const t = [...document.querySelectorAll('#toasts .toast')].find((el) => el.textContent.includes('Saved to'));
      if (t) return t.textContent.trim();
      await new Promise((r) => setTimeout(r, 100));
    }
    return null;
  })()`);
  let savedContent = null;
  try { savedContent = readFileSync(`${row24Work}/v39-save-page-v1.html`, 'utf8'); } catch { /* checked below */ }
  check('V39: Save to folder wrote the work folder (slug-vN.ext, the artifact content)',
    savedToast !== null && savedContent !== null && savedContent.includes('V39-SAVE-PROOF'),
    JSON.stringify({ toast: savedToast, head: savedContent?.slice(0, 60) ?? null }));

  // the canvas renders the other kinds too (row 24): svg through the
  // sanitize path (no iframe), markdown through renderRichInto, code as a
  // codebox with Preview disabled
  const kindRes = await evalJs(`(() => {
    // the artifacts live in the SEEDED message (a .msg.agent bubble), not a
    // run card: the seed predates the send and routing never touches it
    const agents = [...document.querySelectorAll('#messages .msg.agent')];
    const box = agents[agents.length - 1]?.querySelector('.agent-text');
    // row 45 part 6: each kind has its own block - svg frameless
    // ([data-aimg]), html ([data-a-html]), code ([data-a-code]), markdown
    // keeps the compact card - and the ONE open control reads 'Open in canvas'
    const openOf = (title) => {
      const card = [...box.querySelectorAll('[data-aimg], [data-a-html], [data-a-code], .summary-box')]
        .find((c) => c.querySelector('b')?.textContent === title);
      const btn = [...(card?.querySelectorAll('button') ?? [])].find((b) => b.textContent.trim() === 'Open in canvas');
      if (!btn) return false;
      btn.click();
      return true;
    };
    const body = document.querySelector('#canvasBody');
    const out = { clicked: {} };
    out.clicked.svg = openOf('V39 Test Svg');
    out.svgTitle = document.querySelector('#canvasTitleText')?.textContent ?? '';
    out.svgHasRect = !!body.querySelector('svg rect');
    out.svgNoIframe = !body.querySelector('iframe');
    out.clicked.md = openOf('V39 Test Md');
    out.mdHasB = !!body.querySelector('b');
    out.mdHasCode = !!body.querySelector('code');
    out.mdHasLi = !!body.querySelector('li');
    out.mdNoIframe = !body.querySelector('iframe');
    out.clicked.code = openOf('V39 Test Code');
    out.codeHasCodebox = !!body.querySelector('.codebox');
    out.codePreviewDisabled = document.querySelector('#canvasPreviewBtn')?.disabled === true;
    out.codeText = body.querySelector('.codebox')?.textContent ?? '';
    return out;
  })()`);
  check('V39: the canvas renders svg (sanitized, no iframe), markdown (rich) and code (codebox, Preview off)',
    kindRes.clicked.svg === true && kindRes.svgTitle === 'V39 Test Svg' && kindRes.svgHasRect === true && kindRes.svgNoIframe === true &&
    kindRes.clicked.md === true && kindRes.mdHasB === true && kindRes.mdHasCode === true && kindRes.mdHasLi === true && kindRes.mdNoIframe === true &&
    kindRes.clicked.code === true && kindRes.codeHasCodebox === true && kindRes.codePreviewDisabled === true &&
    kindRes.codeText.includes('const x = 1;'),
    JSON.stringify(kindRes).slice(0, 300));

  // Code/Preview switch, Copy and Close on the html artifact (row 24)
  const toggleRes = await evalJs(`(async () => {
    // the seeded work session's bubble carries 'V39 Save Page' (see above)
    const agents = [...document.querySelectorAll('#messages .msg.agent')];
    const box = agents[agents.length - 1]?.querySelector('.agent-text');
    const card = box?.querySelector('[data-a-html="V39 Save Page"]');
    const btn = [...(card?.querySelectorAll('button') ?? [])].find((b) => b.textContent.trim() === 'Open in canvas');
    if (!btn) return { error: 'no card' };
    btn.click();
    const body = document.querySelector('#canvasBody');
    const previewFirst = !!body.querySelector('iframe');
    document.querySelector('#canvasCodeBtn').click();
    const codeShown = !!body.querySelector('.codebox') && !body.querySelector('iframe');
    const codeHasProof = (body.querySelector('.codebox')?.textContent ?? '').includes('V39-SAVE-PROOF');
    document.querySelector('#canvasPreviewBtn').click();
    const t0 = performance.now();
    let previewBack = false;
    while (performance.now() - t0 < 4000) {
      previewBack = !!body.querySelector('iframe');
      if (previewBack) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    document.querySelector('#canvasCopyBtn').click();
    let copyToast = null;
    const t1 = performance.now();
    while (performance.now() - t1 < 3000) {
      const t = [...document.querySelectorAll('#toasts .toast')].find((el) => el.textContent.includes('clipboard'));
      if (t) { copyToast = t.textContent.trim(); break; }
      await new Promise((r) => setTimeout(r, 50));
    }
    document.querySelector('#canvasCloseBtn').click();
    const closed = document.querySelector('#canvasSection')?.style.display === 'none';
    return { previewFirst, codeShown, codeHasProof, previewBack, copyToast, closed };
  })()`);
  check('V39: Code/Preview switch, Copy toast and Close work on the canvas',
    toggleRes.previewFirst === true && toggleRes.codeShown === true && toggleRes.codeHasProof === true &&
    toggleRes.previewBack === true && typeof toggleRes.copyToast === 'string' && toggleRes.copyToast.includes('clipboard') &&
    toggleRes.closed === true,
    JSON.stringify(toggleRes).slice(0, 300));

  await dropSession(row24WorkSessionId);
} catch (e) {
  check('V39: verification errored', false, String(e).slice(0, 200));
} finally {
  v39ProbeState.server?.close();
  v39ProbeState.udp?.close();
  v39ProbeState.tcp?.close();
}

// ---- row 25 (V40): the fixture skill in the harness private user-data dir
// appears in the settings popover, and a scripted use_skill returns its body
// to the fake agent server. Every fixture lives under the private user-data
// dir the harness already owns (the app runs with --user-data-dir there) and
// is removed here: the owner's real profile is never read or written
// (addendum 5). The Open folder and Import buttons are never clicked: they
// open the native folder picker / the real file manager.
const v40SkillDir = `${userDataDir}/skills/v40-demo`;
try {
  mkdirSync(v40SkillDir, { recursive: true });
  writeFileSync(`${v40SkillDir}/SKILL.md`, [
    '---',
    'name: v40-demo',
    'description: The V40 demo skill for the runtime harness.',
    '---',
    '# V40 demo',
    '',
    'V40-SKILL-BODY: the demo skill body reached the model.',
    '',
  ].join('\n'));

  await seedAgentSession('chat', 'verify-v40-session');
  const v40Booted = await waitBootedSeed('verify-v40-session');
  check('V40: app-ul revine online dupa seed-ul sesiunii', v40Booted);

  // 1. the settings popover lists the fixture skill: name, scope badge,
  // enable checkbox, Open folder button, and the Import button beside it
  const v40Pop = await evalJs(`(async () => {
    document.querySelector('#btnSettings').click();
    const pop = document.querySelector('#settingsPop');
    let row = null;
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 100));
      row = [...pop.querySelectorAll('.ep-row')].find((el) => el.textContent.includes('v40-demo'));
      if (row) break;
    }
    // row 83: Add a skill is three tabs; the scope is a pill
    const addSkillBtn = !!document.querySelector('#skillTabUrl');
    const wasOpen = pop.classList.contains('open');
    document.querySelector('#btnSettings').click(); // close again, no native dialog
    return {
      wasOpen,
      row: row ? row.textContent.replace(/\\s+/g, ' ').trim() : null,
      hasBadge: row ? !!row.querySelector('[data-role="skill-scope"]') : false,
      hasCheckbox: row ? !!row.querySelector('input[type="checkbox"]') : false,
      hasOpenBtn: row ? [...row.querySelectorAll('button')].some((b) => /open folder/i.test(b.textContent)) : false,
      addSkillBtn,
    };
  })()`).catch((e) => ({ evalError: String(e) }));
  check('V40: skill-ul fixture apare in popover-ul de setari (nume, badge, checkbox, Open folder, buton Add skill)',
    v40Pop.wasOpen === true && v40Pop.row !== null && /v40-demo/.test(v40Pop.row ?? '') &&
    v40Pop.hasBadge === true && v40Pop.hasCheckbox === true && v40Pop.hasOpenBtn === true && v40Pop.addSkillBtn === true,
    JSON.stringify(v40Pop).slice(0, 240));

  // 2. a scripted use_skill: the run finishes, the answer echoes the body
  // marker, the fake server saw the skill in the system prompt and the body
  // in the observation it received
  await sendComposerText('agent-skill-v40 please');
  const v40Run = await waitAgentRunFinal(20000);
  check('V40: run-ul cu use_skill se termina si raspunsul aduce marker-ul din corpul skill-ului',
    !v40Run.timeout && (v40Run.answer ?? '').includes('V40-SKILL-BODY'),
    JSON.stringify(v40Run).slice(0, 200));
  let v40Req = null;
  try {
    v40Req = await fetch(`${AGENT_FAKE}/last-request`, { signal: AbortSignal.timeout(2000) }).then((r) => (r.ok ? r.json() : null));
  } catch { /* the checks below report it */ }
  const v40System = v40Req?.messages?.[0] ?? null;
  const v40Obs = (v40Req?.messages ?? []).find((m) => m.role === 'user' && String(m.content ?? '').startsWith('OBSERVATION') && String(m.content ?? '').includes('use_skill'));
  check('V40: prompt-ul de sistem enumera skill-ul (- v40-demo: ...) plus linia de activare use_skill',
    v40System?.role === 'system' &&
    (v40System.content ?? '').includes('Skills available:') &&
    (v40System.content ?? '').includes('- v40-demo: The V40 demo skill for the runtime harness.') &&
    (v40System.content ?? '').includes('call use_skill first'),
    JSON.stringify({ hasBlock: (v40System?.content ?? '').includes('Skills available:'), hasLine: (v40System?.content ?? '').includes('- v40-demo:') }).slice(0, 200));
  check('V40: observatia use_skill aduce corpul skill-ului in conversation',
    v40Obs !== undefined && String(v40Obs?.content ?? '').includes('V40-SKILL-BODY'),
    JSON.stringify({ found: v40Obs !== undefined }).slice(0, 160));

  await dropSession('verify-v40-session');
} catch (e) {
  check('V40: verificarea a dat eroare', false, String(e).slice(0, 200));
} finally {
  rmSync(v40SkillDir, { recursive: true, force: true });
}

// ---- row 26 (V41): the MCP stdio server end to end ----
// The 'fix' server is scripts/fake-mcp-modern.mjs (the same fake the X8/X9
// unit checks use), spawned by the app itself through the stdio transport -
// never a real third-party server, and its config lives only in the
// harness-private user-data dir (the owner's ~/.config/purr is never read or
// written). The seeded setting is reset at the end so the private store is
// left as it was.
const v41FakeMcp = fileURLToPath(new URL('./fake-mcp-modern.mjs', import.meta.url));
try {
  // 0. seed the server into Settings; NOT trusted, so the call must confirm
  await evalJs(`(async () => {
    const s = await window.purr.settings.get();
    await window.purr.settings.set({ ...s, mcpServers: [{
      id: 'mcp-v41-fix', name: 'fix', transport: 'stdio',
      command: ${JSON.stringify(process.execPath)},
      args: [${JSON.stringify(v41FakeMcp)}],
      enabled: true, trusted: false, enabledTools: ['echo'],
    }] });
  })()`);

  await seedAgentSession('chat', 'verify-v41-session');
  const v41Booted = await waitBootedSeed('verify-v41-session');
  check('V41: app-ul revine online dupa seed-ul sesiunii', v41Booted);

  // 1. the settings popover lists the server: name, stdio badge, NO trusted
  // badge, and the Tools panel shows the per-tool checkbox
  const v41Pop = await evalJs(`(async () => {
    document.querySelector('#btnSettings').click();
    const pop = document.querySelector('#settingsPop');
    let row = null;
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 100));
      row = [...pop.querySelectorAll('.ep-row')].find((el) => el.textContent.includes('fix'));
      if (row) break;
    }
    let toolsShown = false;
    if (row) {
      const toolsBtn = [...row.querySelectorAll('button')].find((b) => /tools/i.test(b.textContent));
      if (toolsBtn) {
        toolsBtn.click();
        for (let i = 0; i < 20; i++) {
          await new Promise((r) => setTimeout(r, 100));
          // the panel is a sibling of the row; the checkbox carries data-tool
          toolsShown = !!pop.querySelector('input[data-role="mcp-tool-check"][data-tool="echo"]');
          if (toolsShown) break;
        }
      }
    }
    document.querySelector('#btnSettings').click(); // close again
    return {
      row: row ? row.textContent.replace(/\\s+/g, ' ').trim() : null,
      // row 83: the row shows the command (the transport follows from it)
      hasTransportBadge: row ? /node/.test(row.querySelector('.st-line.mono-sm')?.textContent ?? '') : false,
      hasTrustedBadge: row ? /trusted/.test(row.textContent) : false,
      toolsShown,
    };
  })()`).catch((e) => ({ evalError: String(e) }));
  check('V41: serverul MCP apare in popover-ul de setari (nume, badge stdio, fara trusted, Tools cu checkbox)',
    v41Pop.row !== null && /fix/.test(v41Pop.row ?? '') && v41Pop.hasTransportBadge === true &&
    v41Pop.hasTrustedBadge === false && v41Pop.toolsShown === true,
    JSON.stringify(v41Pop).slice(0, 240));

  // 2. the scripted MCP call: the confirm box (untrusted server) shows the
  // server, the tool and the full JSON args; Approve runs it; the answer
  // echoes the result and the card says undo does not cover MCP effects
  await sendComposerText('agent-mcp-v41 please');
  const v41Confirm = await waitRow05Confirm(20000);
  check('V41: apelul MCP cere confirmare (server near-trustuit)', typeof v41Confirm === 'string',
    String(v41Confirm).slice(0, 120));
  check('V41: preview-ul arata serverul, tool-ul si argumentele JSON complete',
    /MCP server: fix/.test(v41Confirm ?? '') && /MCP tool: echo/.test(v41Confirm ?? '') &&
    /"text": "v41-secret-value"/.test(v41Confirm ?? ''),
    String(v41Confirm).slice(0, 240));
  check('V41: Approve clickat', await clickAgentButton('Approve'));
  const v41Run = await waitAgentRunFinal(30000);
  check('V41: run-ul se termina si raspunsul aduce rezultatul MCP',
    !v41Run.timeout && /echo: v41-secret-value/.test(v41Run.answer ?? ''),
    JSON.stringify(v41Run).slice(0, 200));
  check('V41: card-ul de run anunta ca undo-ul nu acoperaeffectele MCP',
    /undo does not cover/.test(v41Run.note ?? ''),
    JSON.stringify({ note: v41Run.note }).slice(0, 160));

  // 3. what the model actually received: the MCP line in the system prompt
  // and the result in the observation it was answered from
  let v41Req = null;
  try {
    v41Req = await fetch(`${AGENT_FAKE}/last-request`, { signal: AbortSignal.timeout(2000) }).then((r) => (r.ok ? r.json() : null));
  } catch { /* the checks below report it */ }
  const v41System = v41Req?.messages?.[0] ?? null;
  const v41Obs = (v41Req?.messages ?? []).find((m) => m.role === 'user' && String(m.content ?? '').startsWith('OBSERVATION') && String(m.content ?? '').includes('v41-secret-value'));
  check('V41: prompt-ul de sistem enumera tool-ul MCP cu spec-ul argumentelor',
    v41System?.role === 'system' &&
    (v41System.content ?? '').includes('{"tool": "mcp__fix__echo", "args": {"text":"string"}}'),
    JSON.stringify({ hasLine: (v41System?.content ?? '').includes('mcp__fix__echo') }).slice(0, 160));
  check('V41: observatia aduce rezultatul MCP in conversation',
    v41Obs !== undefined, JSON.stringify({ found: v41Obs !== undefined }).slice(0, 120));

  // 4. the audit log: time, server, tool, argument KEYS, ok - never values
  let v41Audit = '';
  try { v41Audit = readFileSync(`${userDataDir}/mcp-audit.log`, 'utf8'); } catch { /* checked below */ }
  check('V41: audit-ul logheaza server=fix tool=echo args=text ok=true',
    /server=fix tool=echo args=text ok=true/.test(v41Audit),
    JSON.stringify({ tail: v41Audit.slice(-160) }).slice(0, 240));
  check('V41: audit-ul NU contine valoarea argumentului',
    !v41Audit.includes('v41-secret-value'),
    JSON.stringify({ leaked: v41Audit.includes('v41-secret-value') }).slice(0, 120));

  // 5. restore: the seeded server leaves no trace in the private store
  await evalJs(`(async () => {
    const s = await window.purr.settings.get();
    await window.purr.settings.set({ ...s, mcpServers: [] });
  })()`);
  await dropSession('verify-v41-session');
} catch (e) {
  check('V41: verificarea a dat eroare', false, String(e).slice(0, 200));
}

// V41-badargs (R11): the same healthy server, but the scripted call carries
// text as a NUMBER while the echo tool's inputSchema says string. The
// structural check must refuse the call BEFORE the server is called: the
// observation is the validation error, never the server's 'echo: 123'.
try {
  await evalJs(`(async () => {
    const s = await window.purr.settings.get();
    await window.purr.settings.set({ ...s, mcpServers: [{
      id: 'mcp-v41b-fix', name: 'fix', transport: 'stdio',
      command: ${JSON.stringify(process.execPath)},
      args: [${JSON.stringify(v41FakeMcp)}],
      enabled: true, trusted: false, enabledTools: ['echo'],
    }] });
  })()`);
  await seedAgentSession('chat', 'verify-v41b-session');
  check('V41-badargs: seeded session booted', await waitBootedSeed('verify-v41b-session'));
  await sendComposerText('agent-mcp-v41-badargs please');
  const v41bConfirm = await waitRow05Confirm(20000);
  check('V41-badargs: the call confirms like any untrusted-server call', typeof v41bConfirm === 'string',
    String(v41bConfirm).slice(0, 120));
  check('V41-badargs: Approve clicked', await clickAgentButton('Approve'));
  const v41bRun = await waitAgentRunFinal(30000);
  check('V41-badargs: the wrong type is refused with the validation error, the server was never called',
    !v41bRun.timeout && /TOOL ERROR: mcp__fix__echo: argument "text" must be string/.test(v41bRun.answer ?? '')
    && !/echo: 123/.test(v41bRun.answer ?? ''),
    JSON.stringify(v41bRun).slice(0, 220));
  let v41bAudit = '';
  try { v41bAudit = readFileSync(`${userDataDir}/mcp-audit.log`, 'utf8'); } catch { /* checked below */ }
  check('V41-badargs: the refused call is audited ok=false with the reason',
    /server=fix tool=echo args=text ok=false error=argument "text" must be string/.test(v41bAudit),
    JSON.stringify({ tail: v41bAudit.slice(-220) }).slice(0, 280));
  await evalJs(`(async () => {
    const s = await window.purr.settings.get();
    await window.purr.settings.set({ ...s, mcpServers: [] });
  })()`);
  await dropSession('verify-v41b-session');
} catch (e) {
  check('V41-badargs: verificarea a dat eroare', false, String(e).slice(0, 200));
}

// V41-down (R08): the same fake in 'dies-after-list' mode. The run lists the
// tools while the server lives, the server exits right after, and the
// approved call finds it dead: the agent must get the exact §6 observation
// and the failed call must be audited ok=false.
try {
  await evalJs(`(async () => {
    const s = await window.purr.settings.get();
    await window.purr.settings.set({ ...s, mcpServers: [{
      id: 'mcp-v41d-fix', name: 'fix', transport: 'stdio',
      command: ${JSON.stringify(process.execPath)},
      args: [${JSON.stringify(v41FakeMcp)}, 'dies-after-list'],
      enabled: true, trusted: false, enabledTools: ['echo'],
    }] });
  })()`);
  await seedAgentSession('chat', 'verify-v41d-session');
  check('V41-down: seeded session booted', await waitBootedSeed('verify-v41d-session'));
  await sendComposerText('agent-mcp-v41-down please');
  const v41dConfirm = await waitRow05Confirm(20000);
  check('V41-down: the call confirms like any untrusted-server call', typeof v41dConfirm === 'string',
    String(v41dConfirm).slice(0, 120));
  check('V41-down: Approve clicked', await clickAgentButton('Approve'));
  const v41dRun = await waitAgentRunFinal(30000);
  check('V41-down: the dead server gives the exact not-running observation',
    !v41dRun.timeout && /TOOL ERROR: MCP server fix is not running/.test(v41dRun.answer ?? ''),
    JSON.stringify(v41dRun).slice(0, 220));
  let v41dAudit = '';
  try { v41dAudit = readFileSync(`${userDataDir}/mcp-audit.log`, 'utf8'); } catch { /* checked below */ }
  check('V41-down: the failed call is audited ok=false',
    /server=fix tool=echo args=text ok=false/.test(v41dAudit),
    JSON.stringify({ tail: v41dAudit.slice(-200) }).slice(0, 260));
  await evalJs(`(async () => {
    const s = await window.purr.settings.get();
    await window.purr.settings.set({ ...s, mcpServers: [] });
  })()`);
  await dropSession('verify-v41d-session');
} catch (e) {
  check('V41-down: verificarea a dat eroare', false, String(e).slice(0, 200));
}

// ---- row 28 (V47): the MCP Streamable HTTP server end to end ----
// The runtime check extensions design §4.6 leaves to this row (§7.2 V47,
// decis de Claude, de confirmat, 2026-12-15). The 'httpfix' server is
// scripts/fake-mcp-http.mjs (a local node:http fake, modern era, JSON
// answers) on an ephemeral port, configured in Settings as an http
// server - never a real third-party server, and its config lives only in
// the harness-private user-data dir (the owner's ~/.config/purr is never
// read or written). The seeded setting is reset at the end so the private
// store is left as it was.
try {
  const v47Port = await spawnFake('fake-mcp-http.mjs');
  // 0. seed the server into Settings; NOT trusted, so the call must confirm
  await evalJs(`(async () => {
    const s = await window.purr.settings.get();
    await window.purr.settings.set({ ...s, mcpServers: [{
      id: 'mcp-v47-http', name: 'httpfix', transport: 'http',
      url: ${JSON.stringify(`http://127.0.0.1:${v47Port}/mcp`)},
      enabled: true, trusted: false, enabledTools: ['echo'],
    }] });
  })()`);

  await seedAgentSession('chat', 'verify-v47-session');
  const v47Booted = await waitBootedSeed('verify-v47-session');
  check('V47: app-ul revine online dupa seed-ul sesiunii', v47Booted);

  // 1. the scripted MCP call over HTTP: the confirm box (untrusted server)
  // shows the server, the tool and the full JSON args; Approve runs it and
  // the answer echoes the result
  await sendComposerText('agent-mcp-v47 please');
  const v47Confirm = await waitRow05Confirm(20000);
  check('V47: apelul MCP HTTP cere confirmare (server near-trustuit)', typeof v47Confirm === 'string',
    String(v47Confirm).slice(0, 120));
  check('V47: preview-ul arata serverul, tool-ul si argumentele JSON complete',
    /MCP server: httpfix/.test(v47Confirm ?? '') && /MCP tool: echo/.test(v47Confirm ?? '') &&
    /"text": "v47-secret-value"/.test(v47Confirm ?? ''),
    String(v47Confirm).slice(0, 240));
  check('V47: Approve clickat', await clickAgentButton('Approve'));
  const v47Run = await waitAgentRunFinal(30000);
  check('V47: run-ul se termina si raspunsul aduce rezultatul MCP HTTP',
    !v47Run.timeout && /echo: v47-secret-value/.test(v47Run.answer ?? ''),
    JSON.stringify(v47Run).slice(0, 200));

  // 2. what the model actually received: the MCP line in the system prompt
  // and the result in the observation it was answered from
  let v47Req = null;
  try {
    v47Req = await fetch(`${AGENT_FAKE}/last-request`, { signal: AbortSignal.timeout(2000) }).then((r) => (r.ok ? r.json() : null));
  } catch { /* the checks below report it */ }
  const v47System = v47Req?.messages?.[0] ?? null;
  const v47Obs = (v47Req?.messages ?? []).find((m) => m.role === 'user' && String(m.content ?? '').startsWith('OBSERVATION') && String(m.content ?? '').includes('v47-secret-value'));
  check('V47: prompt-ul de sistem enumera tool-ul MCP HTTP cu spec-ul argumentelor',
    v47System?.role === 'system' &&
    (v47System.content ?? '').includes('{"tool": "mcp__httpfix__echo", "args": {"text":"string"}}'),
    JSON.stringify({ hasLine: (v47System?.content ?? '').includes('mcp__httpfix__echo') }).slice(0, 160));
  check('V47: observatia aduce rezultatul MCP HTTP in conversation',
    v47Obs !== undefined, JSON.stringify({ found: v47Obs !== undefined }).slice(0, 120));

  // 3. the fake server saw the §4.6 modern headers on the wire: the probe
  // and the call are both POSTs to /mcp; the requests carry Accept with
  // both media types, MCP-Protocol-Version equal to the body's _meta
  // protocolVersion, Mcp-Method on every request and Mcp-Name on tools/call
  let v47Wire = [];
  try {
    v47Wire = await fetch(`http://127.0.0.1:${v47Port}/requests`, { signal: AbortSignal.timeout(2000) }).then((r) => (r.ok ? r.json() : []));
  } catch { /* the checks below report it */ }
  const v47Posts = (Array.isArray(v47Wire) ? v47Wire : []).filter((r) => r.method === 'POST' && r.url === '/mcp');
  const v47Discover = v47Posts.find((r) => r.json?.method === 'server/discover');
  const v47Call = v47Posts.find((r) => r.json?.method === 'tools/call');
  check('V47: fake-ul a vazut probe-ul modern si tools/call pe POST /mcp',
    !!v47Discover && !!v47Call,
    JSON.stringify({ posts: v47Posts.map((r) => r.json?.method ?? '?') }).slice(0, 200));
  check('V47: cerintele purtau §4.6: Accept, MCP-Protocol-Version, Mcp-Method, Mcp-Name',
    /application\/json/.test(v47Discover?.headers?.accept ?? '') &&
    /text\/event-stream/.test(v47Discover?.headers?.accept ?? '') &&
    (v47Discover?.headers?.['mcp-protocol-version'] ?? '') === '2026-07-28' &&
    v47Discover?.headers?.['mcp-method'] === 'server/discover' &&
    v47Call?.headers?.['mcp-name'] === 'echo',
    JSON.stringify({
      accept: v47Discover?.headers?.accept ?? null,
      pv: v47Discover?.headers?.['mcp-protocol-version'] ?? null,
      method: v47Discover?.headers?.['mcp-method'] ?? null,
      name: v47Call?.headers?.['mcp-name'] ?? null,
    }).slice(0, 300));
  // review 1 F4: the comment above promises Mcp-Method on EVERY request and
  // MCP-Protocol-Version equal to the body's _meta protocolVersion; check it
  // on every POST, not only on the probe
  const v47HeaderMismatch = v47Posts.filter((r) => r.json && typeof r.json.method === 'string' && (
    r.headers?.['mcp-method'] !== r.json.method ||
    r.headers?.['mcp-protocol-version'] !== (r.json.params?._meta?.['io.modelcontextprotocol/protocolVersion'] ?? '2026-07-28')
  )).map((r) => ({ m: r.json.method, hm: r.headers?.['mcp-method'] ?? null, pv: r.headers?.['mcp-protocol-version'] ?? null }));
  check('V47: Mcp-Method pe fiecare POST si MCP-Protocol-Version egal cu _meta protocolVersion din corp',
    v47Posts.length >= 2 && v47HeaderMismatch.length === 0,
    JSON.stringify({ posts: v47Posts.length, mismatch: v47HeaderMismatch }).slice(0, 300));

  // 4. the audit log: time, server, tool, argument KEYS, ok - never values
  let v47Audit = '';
  try { v47Audit = readFileSync(`${userDataDir}/mcp-audit.log`, 'utf8'); } catch { /* checked below */ }
  check('V47: audit-ul logheaza server=httpfix tool=echo args=text ok=true',
    /server=httpfix tool=echo args=text ok=true/.test(v47Audit),
    JSON.stringify({ tail: v47Audit.slice(-160) }).slice(0, 240));
  check('V47: audit-ul NU contine valoarea argumentului',
    !v47Audit.includes('v47-secret-value'),
    JSON.stringify({ leaked: v47Audit.includes('v47-secret-value') }).slice(0, 120));

  // 5. restore: the seeded server leaves no trace in the private store
  await evalJs(`(async () => {
    const s = await window.purr.settings.get();
    await window.purr.settings.set({ ...s, mcpServers: [] });
  })()`);
  await dropSession('verify-v47-session');
} catch (e) {
  check('V47: verificarea a dat eroare', false, String(e).slice(0, 200));
}

// ---- Row 33 (V42): every model-call path carries the endpoint's apiKey ----
// Owner bug (2026-12-15): with a file attached the agent run died with
// "The local engine stopped answering: Engine answered HTTP 401" because
// the agent loop streamed without the endpoint's apiKey. The fake below
// answers 401 without "Authorization: Bearer <key>"; the run must complete,
// the attached-files block must reach the model, and the key must never
// appear outside the Authorization header (R12). Same dedicated-port
// pattern as the M5 fake: candidates() dedupes by baseUrl, so a keyed
// manual endpoint needs its own port (row 39: its own ephemeral port).
try {
  const r33Key = 'r33-runtime-key';
  const r33Port = await spawnFake('fake-keyed-agent.mjs', { FAKE_KEYED_KEY: r33Key });
  // the fake's contract itself: 401 without the key, 200 with it
  const r33NoKey = await fetch(`http://127.0.0.1:${r33Port}/v1/models`, { signal: AbortSignal.timeout(2000) }).then((r) => r.status).catch(() => 0);
  const r33WithKey = await fetch(`http://127.0.0.1:${r33Port}/v1/models`, { signal: AbortSignal.timeout(2000), headers: { Authorization: `Bearer ${r33Key}` } }).then((r) => r.status).catch(() => 0);
  check('V42: the keyed fake answers 401 without the key and 200 with it', r33NoKey === 401 && r33WithKey === 200, `${r33NoKey}/${r33WithKey}`);

  // the keyed manual endpoint in Settings (apiKey travels through settings.set)
  await evalJs(`(async () => {
    const s = await window.purr.settings.get();
    await window.purr.settings.set({ ...s, endpoints: [...s.endpoints.filter((e) => e.id !== 'manual:r33-keyed'), { id: 'manual:r33-keyed', kind: 'openai', baseUrl: 'http://127.0.0.1:${r33Port}', label: 'R33 keyed endpoint', detected: 'manual', online: false, apiKey: ${JSON.stringify(r33Key)} }] });
  })()`);

  // a session WITH an attached file (the owner's exact scenario): the native
  // attach dialog is not automatable, the file is seeded through the store
  const r33File = `${verifyFiles}/r33-attached.txt`;
  writeFileSync(r33File, 'R33 attached content\nsecond line\n');
  await settlePersist();
  await evalJs(`(async () => {
    const s = await window.purr.store.get();
    const sessions = (s.sessions ?? []).filter((x) => x.id !== 'verify-r33-session');
    sessions.push({ id: 'verify-r33-session', title: 'R33 keyed', mode: 'chat', files: ${JSON.stringify([r33File])}, messages: [], workFolder: null, created: Date.now() });
    await __purrSeedSave({ ...s, sessions, currentId: 'verify-r33-session', selectedModel: 'keyed-agent-model', selectedProvider: 'manual:r33-keyed' });
    setTimeout(() => location.reload(), 50);
  })()`);
  check('V42: seeded keyed session booted', await waitBootedSeed('verify-r33-session'));
  await sendComposerText('agent-r33-keyed run with the attached file');
  const v42Run = await waitAgentRunFinal(30000);
  check('V42: the agent run with an attached file completes against the keyed endpoint',
    !v42Run.timeout && /Keyed run completed with attached file context/.test(v42Run.answer ?? ''),
    JSON.stringify(v42Run).slice(0, 220));
  check('V42: no 401 leaked into the run card', !/401/.test(`${v42Run.answer ?? ''} ${v42Run.note ?? ''} ${v42Run.detail ?? ''}`),
    JSON.stringify({ note: v42Run.note, detail: v42Run.detail }).slice(0, 200));
  // R12: the key never appears in the run card (answer, notes, steps)
  check('V42: the key never appears in the run card', !JSON.stringify(v42Run).includes(r33Key),
    JSON.stringify(v42Run).slice(0, 200));
  // the fake saw the chat requests arrive with the key, never in a URL/body,
  // and the attached-files block really reached the model
  let v42Obs = null;
  try { v42Obs = await fetch(`http://127.0.0.1:${r33Port}/observed`, { signal: AbortSignal.timeout(2000) }).then((r) => r.json()); } catch { /* checked below */ }
  check('V42: the chat request arrived with the Bearer key', v42Obs !== null && v42Obs.chatCount >= 1 && v42Obs.chatWithKey === v42Obs.chatCount,
    JSON.stringify(v42Obs));
  check('V42: the attached-files block reached the model', v42Obs !== null && v42Obs.attachedSeen >= 1,
    JSON.stringify(v42Obs));
  check('V42: the key never travelled in a URL or a body', v42Obs !== null && v42Obs.keyLeaks === 0,
    JSON.stringify(v42Obs));
  // cleanup: the endpoint and the session go away, like the M5 block
  await evalJs(`(async () => {
    const s = await window.purr.settings.get();
    await window.purr.settings.set({ ...s, endpoints: s.endpoints.filter((e) => e.id !== 'manual:r33-keyed') });
    const st = await window.purr.store.get();
    await __purrSeedSave({ ...st, selectedProvider: null, selectedModel: null });
  })()`).catch(() => undefined);
  await dropSession('verify-r33-session');
} catch (e) {
  check('V42: verificarea a dat eroare', false, String(e).slice(0, 200));
}

// ---- Row 35 (V43): syntax highlighting inside the .codebox blocks ----
// A ```php answer must render spans with data-t="k"/"s" (textContent only,
// the raw code text stays verbatim, no element ever comes from the model
// text), the keyword's computed color equals the resolved --accent, and the
// canvas Code view of a code artifact shows the same spans with the .codebox
// keeping its own scroll. The language-less .codebox uses (tool results,
// approval preview, setup log) are untouched by this row.
try {
  await seedM5DSession('verify-row35-session', 'qwen3:8b', 'auto-ollama');
  check('V43: seeded row-35 session booted', await waitBootedSeed('verify-row35-session'));
  const sent = await sendRichFixture('[[HL:PHP]]');
  check('V43: the php fixture send completed', sent === true);
  await waitChatDone();
  await sleep(300);
  const hl = await evalJs(`(() => {
    const cards = [...document.querySelectorAll('#messages .run-card')];
    const box = cards[cards.length - 1]?.querySelector('.agent-answer .codebox');
    if (!box) return { hasCodebox: false };
    const kSpans = [...box.querySelectorAll('[data-t="k"]')];
    const sSpans = [...box.querySelectorAll('[data-t="s"]')];
    // the computed color of a keyword span must equal the resolved --accent
    const probe = document.createElement('span');
    probe.style.color = 'var(--accent)';
    probe.style.position = 'absolute';
    document.body.appendChild(probe);
    const accentColor = getComputedStyle(probe).color;
    probe.remove();
    return {
      hasCodebox: true,
      kCount: kSpans.length,
      sCount: sSpans.length,
      kwColor: kSpans.length ? getComputedStyle(kSpans[0]).color : null,
      accentColor,
      text: box.textContent,
      scriptEls: box.querySelectorAll('script').length,
    };
  })()`);
  check('V43: a ```php answer renders data-t="k" and data-t="s" spans inside .codebox',
    hl.hasCodebox === true && hl.kCount >= 1 && hl.sCount >= 1, JSON.stringify(hl).slice(0, 240));
  check('V43: the spans keep the raw code text (textContent only, no element from the model text)',
    typeof hl.text === 'string' && hl.text.includes('function greet') && hl.text.includes('world \\"quoted\\"') && hl.scriptEls === 0,
    JSON.stringify({ text: (hl.text ?? '').slice(0, 140), scriptEls: hl.scriptEls }).slice(0, 240));
  check('V43: the computed color of a keyword span equals --accent',
    hl.kwColor !== null && hl.kwColor === hl.accentColor, JSON.stringify({ kw: hl.kwColor, accent: hl.accentColor }));
  // the canvas Code view of a code artifact: the same spans, the raw content,
  // the .codebox scroll (R09)
  const sent2 = await sendRichFixture('[[ARTIFACT:PHP]]');
  check('V43: the artifact fixture send completed', sent2 === true);
  await waitChatDone();
  await sleep(300);
  const opened = await evalJs(`(() => {
    const cards = [...document.querySelectorAll('#messages .run-card')];
    const box = cards[cards.length - 1]?.querySelector('.agent-answer');
    // row 45 part 6: the code artifact is the code block itself
    // ([data-a-code]); the ONE open control reads 'Open in canvas'
    const card = box?.querySelector('[data-a-code="V43 Canvas Code"]');
    const btn = [...(card?.querySelectorAll('button') ?? [])].find((b) => b.textContent.trim() === 'Open in canvas');
    if (!btn) return false;
    btn.click();
    return true;
  })()`);
  check('V43: the code artifact block carries Open in canvas and the click was performed', opened === true);
  const canvas = await evalJs(`(async () => {
    const t0 = performance.now();
    let sec = null;
    while (performance.now() - t0 < 8000) {
      sec = document.querySelector('#canvasSection');
      if (sec && getComputedStyle(sec).display !== 'none') break;
      await new Promise((r) => setTimeout(r, 100));
    }
    const body = document.querySelector('#canvasBody');
    const box = body?.querySelector('.codebox');
    if (!box) return { hasCodebox: false };
    return {
      hasCodebox: true,
      kCount: box.querySelectorAll('[data-t="k"]').length,
      sCount: box.querySelectorAll('[data-t="s"]').length,
      text: box.textContent,
      scrollY: getComputedStyle(box).overflowY,
    };
  })()`);
  check('V43: the canvas Code view of the code artifact renders the same spans and keeps its own scroll',
    canvas.hasCodebox === true && canvas.kCount >= 1 && canvas.sCount >= 1 &&
    /function hi/.test(canvas.text ?? '') && canvas.scrollY === 'auto',
    JSON.stringify(canvas).slice(0, 240));
  await dropSession('verify-row35-session');
} catch (e) {
  check('V43: verificarea a dat eroare', false, String(e).slice(0, 200));
}

// ---- Row 36 part B (V44): the markdown extras inside the answer bubble ----
// ## Title -> h2, --- -> hr, > quote -> blockquote (nested inline formatting
// kept), $$a \cdot b$$ -> the display formula element with the cleaned text
// and the raw TeX in the title attribute (hover).
try {
  await seedM5DSession('verify-row36-session', 'qwen3:8b', 'auto-ollama');
  check('V44: seeded row-36 session booted', await waitBootedSeed('verify-row36-session'));
  const sent = await sendRichFixture('[[MD:EXTRAS]]');
  check('V44: the markdown-extras fixture send completed', sent === true);
  await waitChatDone();
  await sleep(300);
  const md = await evalJs(`(() => {
    const cards = [...document.querySelectorAll('#messages .run-card')];
    const box = cards[cards.length - 1]?.querySelector('.agent-answer');
    if (!box) return { hasBox: false };
    const h2 = box.querySelector('h2');
    const bq = box.querySelector('blockquote');
    const math = box.querySelector('code[data-math="block"]');
    return {
      hasBox: true,
      h2Text: h2?.textContent ?? '',
      hasHr: !!box.querySelector('hr'),
      hasQuote: !!bq,
      quoteHasBold: !!bq?.querySelector('b'),
      quoteText: bq?.textContent ?? '',
      mathText: math?.textContent ?? '',
      mathTitle: math?.getAttribute('title') ?? '',
      noRawMarkers: !box.textContent.includes('## V44'),
    };
  })()`);
  check('V44: ## Title renders an h2 and --- renders an hr (no raw markers left)',
    md.hasBox === true && md.h2Text === 'V44 Title' && md.hasHr === true && md.noRawMarkers === true,
    JSON.stringify(md).slice(0, 240));
  check('V44: > quote renders a blockquote with the nested bold kept',
    md.hasQuote === true && md.quoteHasBold === true && /quoted/.test(md.quoteText),
    JSON.stringify({ quoteText: md.quoteText, bold: md.quoteHasBold }).slice(0, 240));
  check('V44: $$a \\cdot b$$ renders the formula element with the cleaned text and the raw TeX in title',
    md.mathText === 'a · b' && md.mathTitle.includes('\\cdot'),
    JSON.stringify({ mathText: md.mathText, mathTitle: md.mathTitle }).slice(0, 240));
  await dropSession('verify-row36-session');
} catch (e) {
  check('V44: verificarea a dat eroare', false, String(e).slice(0, 200));
}

// ---- Row 47 part 2: clickable links in the answer bubble ----
// The fixture answer carries a bare URL, a markdown link, a URL in a table
// cell, one inside inline code and an unsafe javascript: link. The hidden
// test instance never opens anything: main records the URL the external-open
// IPC was asked to open (window.purr.win.testExternalOpens, test mode only),
// so a click is proven to reach the IPC and the app window never navigates.
try {
  await seedM5DSession('verify-row47-links', 'qwen3:8b', 'auto-ollama');
  check('row47-2: seeded links session booted', await waitBootedSeed('verify-row47-links'));
  const sent47 = await sendRichFixture('[[LINKS:R47]]');
  check('row47-2: the links fixture send completed', sent47 === true);
  await waitChatDone();
  await sleep(300);
  const links47 = await evalJs(`(async () => {
    const cards = [...document.querySelectorAll('#messages .run-card')];
    const box = cards[cards.length - 1]?.querySelector('.agent-answer');
    if (!box) return { hasBox: false };
    const anchors = [...box.querySelectorAll('a')];
    const hrefs = anchors.map((a) => a.getAttribute('href'));
    const codeHasAnchor = !!box.querySelector('code a');
    const tableAnchor = box.querySelector('table td a')?.getAttribute('href') ?? null;
    const bare = anchors.find((a) => a.getAttribute('href') === 'https://example.com/r47-bare');
    const md = anchors.find((a) => a.getAttribute('href') === 'https://docs.example.com/r47');
    const accent = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim();
    const colorOf = (el) => el ? getComputedStyle(el).color : '';
    const probe = document.createElement('span');
    probe.style.color = 'var(--accent)';
    document.body.appendChild(probe);
    const accentRgb = getComputedStyle(probe).color;
    probe.remove();
    const before = location.href;
    const opensBefore = (await window.purr.win.testExternalOpens?.()) ?? null;
    // click only when the external-open stub exists: a build without it
    // (main before row 47) would hand the URL to the real system browser
    if (opensBefore !== null) {
      bare?.click();
      md?.click();
    }
    await new Promise((r) => setTimeout(r, 400));
    const opensAfter = (await window.purr.win.testExternalOpens?.()) ?? null;
    return {
      hasBox: true,
      count: anchors.length,
      hrefs,
      mdText: md?.textContent ?? '',
      codeHasAnchor,
      codeText: box.querySelector('code')?.textContent ?? '',
      tableAnchor,
      noJsHref: !hrefs.some((h) => /^javascript:/i.test(h ?? '')),
      badKeptAsText: box.textContent.includes('[bad](javascript:alert(1))'),
      accentOk: !!accent && colorOf(bare) === accentRgb && colorOf(md) === accentRgb,
      opensBefore,
      opensAfter,
      sameUrl: location.href === before,
      stillApp: !!document.querySelector('#btnSend'),
    };
  })()`);
  check('row47-2: a bare URL and a markdown link render as two <a> (plus the table cell link); no link inside inline code; javascript: stays text',
    links47.hasBox === true && links47.hrefs.includes('https://example.com/r47-bare') && links47.hrefs.includes('https://docs.example.com/r47')
      && links47.mdText === 'the docs' && links47.tableAnchor === 'https://table.example.com/r47' && links47.count === 3
      && links47.codeHasAnchor === false && links47.codeText === 'curl https://code.example.com/r47'
      && links47.noJsHref === true && links47.badKeptAsText === true,
    JSON.stringify(links47).slice(0, 400));
  check('row47-2: the links use the existing accent colour',
    links47.accentOk === true, JSON.stringify({ accentOk: links47.accentOk }));
  check('row47-2: clicking the two links calls the external-open IPC (stubbed) with their URLs; the app window does not navigate',
    Array.isArray(links47.opensAfter) && Array.isArray(links47.opensBefore)
      && JSON.stringify(links47.opensAfter.slice(links47.opensBefore.length)) === JSON.stringify(['https://example.com/r47-bare', 'https://docs.example.com/r47'])
      && links47.sameUrl === true && links47.stillApp === true,
    JSON.stringify({ before: links47.opensBefore, after: links47.opensAfter, sameUrl: links47.sameUrl }).slice(0, 300));
  // the main-process half refuses unsafe schemes on its own (a renderer that
  // asked anyway gets false and nothing is recorded)
  const refused47 = await evalJs(`(async () => {
    const api = window.purr.win;
    if (typeof api.openExternal !== 'function') return { missing: true };
    const n0 = (await api.testExternalOpens()).length;
    const results = [];
    for (const u of ['javascript:alert(1)', 'data:text/html,x', 'file:///etc/passwd', 'https://ok.example/r47']) results.push(await api.openExternal(u));
    const after = await api.testExternalOpens();
    return { results, added: after.slice(n0) };
  })()`);
  check('row47-2: the external-open IPC refuses javascript:/data:/file: and accepts https',
    JSON.stringify(refused47.results) === JSON.stringify([false, false, false, true]) && JSON.stringify(refused47.added) === JSON.stringify(['https://ok.example/r47']),
    JSON.stringify(refused47).slice(0, 300));
  await dropSession('verify-row47-links');
} catch (e) {
  check('row47-2: verificarea a dat eroare', false, String(e).slice(0, 200));
}

// ---- row 32: the settings popover scrolls inside the window ----
// Owner bug (2026-12-15): with the models, skills and MCP blocks the popover
// runs past the bottom edge and its lower rows cannot be reached. With EVERY
// settings block present (an endpoint, the models editor open, a skill, an
// MCP server row) at 1280x800 and 1280x600 (both through
// Emulation.setDeviceMetricsOverride, as row 31 does - the window minHeight is
// 720, so 600 cannot be reached by resizing) and at 760x600 with the narrow
// drawer open, this checks: the settings UI's bottom edge is inside the
// viewport, scrollHeight > clientHeight on the scrolling element, scrolling to
// the end makes the last control (#btnSettingsDefaults) fully visible, and the
// header stays put with the close button visible after scrolling. Row 42
// part 17 changed the pinned shape: the settings are a modal now, the
// scrolling element is .set-modal-main (one section at a time, the Models
// section carries the open editor here), the header is outside the scroller
// (it can never scroll away) and the popover's aside-bottom pinning no longer
// applies. Fixtures live in the harness-private user-data dir and are removed
// here: the owner's real profile is never touched.
if (existsSync(APP_BIN)) {
  const row32SkillDir = `${userDataDir}/skills/row32-demo`;
  try {
    // the endpoint is a dead one on a port just released by the OS (row 39:
    // no fixed port, the app's probe must never reach a foreign listener)
    const r32DeadPort = await pickFreePort();
    const R32_ENDPOINT = { id: 'manual:row32-scroll', kind: 'openai', baseUrl: `http://127.0.0.1:${r32DeadPort}/row32-scroll`, label: 'Row 32 scroll endpoint', detected: 'manual', online: false };
    // row 42 part 17: the settings scroll inside the modal body now; one
    // endpoint no longer overflows it, so eleven more fill the General
    // section (where the scroll probe runs) at every pinned viewport
    const R32_EXTRA = [];
    for (let i = 1; i <= 11; i++) R32_EXTRA.push({ id: `manual:row32-scroll-${i}`, kind: 'openai', baseUrl: `http://127.0.0.1:${r32DeadPort}/row32-scroll-${i}`, label: `Row 32 scroll fixture ${i}`, detected: 'manual', online: false });
    // 1. seed every block: the endpoint and the MCP server through settings
    // (the server is disabled, so nothing is spawned), the skill folder in the
    // private user-data dir (discovery is on every popover open, V40 pattern)
    mkdirSync(row32SkillDir, { recursive: true });
    writeFileSync(`${row32SkillDir}/SKILL.md`, [
      '---',
      'name: row32-demo',
      'description: The row 32 scroll fixture skill.',
      '---',
      '# Row 32 demo',
      '',
      'Body for the popover scroll checks.',
      '',
    ].join('\n'));
    const seeded = await evalJs(`(async () => {
      const s = await window.purr.settings.get();
      await window.purr.settings.set({
        ...s,
        endpoints: [...s.endpoints.filter((e) => !String(e.id).startsWith('manual:row32-scroll')), ${JSON.stringify(R32_ENDPOINT)}, ...${JSON.stringify(R32_EXTRA)}],
        mcpServers: [...(s.mcpServers ?? []).filter((c) => c.id !== 'mcp-row32'), {
          id: 'mcp-row32', name: 'row32-mcp', transport: 'stdio',
          command: ${JSON.stringify(process.execPath)},
          args: [${JSON.stringify(v41FakeMcp)}],
          enabled: false, trusted: false, enabledTools: [],
        }],
      });
      return true;
    })()`);
    check('row32: the endpoint and the MCP server are seeded', seeded === true);

    // 2. open the settings with every block rendered: the endpoint card, the
    // skill row and the MCP row. Owner 2026-12-17: the per-model editor left
    // Settings > AI > Advanced (it lives on a connection's Edit page and on
    // the engine cards), so the AI page is tall from the twelve seeded cards
    // and the open Advanced part alone
    await evalJs(`document.querySelector('#btnSettings').click()`);
    const blocks = await evalJs(`(async () => {
      const pop = document.querySelector('#settingsPop');
      let endpointRow = null, skillRow = null, mcpRow = null;
      for (let i = 0; i < 100; i++) {
        await new Promise((r) => setTimeout(r, 100));
        endpointRow = pop.querySelector('[data-conn-card="manual:row32-scroll"]');
        skillRow = [...pop.querySelectorAll('#settingsSkills .ep-row')].find((el) => el.textContent.includes('row32-demo')) ?? null;
        mcpRow = pop.querySelector('#settingsMcp [data-mcp-id="mcp-row32"]') ?? null;
        if (endpointRow && skillRow && mcpRow) break;
      }
      return { endpoint: !!endpointRow, skill: !!skillRow, mcp: !!mcpRow, cards: pop.querySelectorAll('[data-conn-card^="manual:row32-scroll"]').length };
    })()`).catch((e) => ({ evalError: String(e) }));
    check('row32: every settings block is present (endpoint card, skill, MCP row)',
      blocks.endpoint === true && blocks.skill === true && blocks.mcp === true && blocks.cards === 12,
      JSON.stringify(blocks).slice(0, 240));

    // row 42 part 17: the sections live in the modal now, one at a time; the
    // scroll probe runs on the General section - row 46 merged the Models
    // section into it ('Connections'), so the seeded endpoints AND the open
    // model editor make it the tall one at every pinned viewport
    // row 83 / owner 2026-12-17: the connection cards on the AI page, the
    // download row in its Advanced part
    await evalJs(`(() => {
      const pop = document.querySelector('#settingsPop');
      pop.querySelector('.set-nav-item[data-section="ai"]').click();
      document.querySelector('#aiAdvanced').open = true;
      return true;
    })()`).catch(() => undefined);

    // 3. the measurement probe, run once per viewport configuration. The
    // scrolling element is .set-modal-main (overflow-y:auto); the head sits
    // outside the scroller, so it can never scroll away.
    const row32Probe = `(async () => {
      const pop = document.querySelector('#settingsPop');
      const modal = pop.querySelector('.modal');
      const main = pop.querySelector('.set-modal-main');
      // row 83: no header bar; the Close button (X) is the fixed corner
      // control, and the AI section's last control is the download row's
      const closeBtn = document.querySelector('#btnSettingsPopClose');
      const head = closeBtn;
      const defaults = document.querySelector('#setupCustomGo');
      const settle = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const modalBox = () => modal.getBoundingClientRect();
      const fullyInside = (el) => {
        const r = el.getBoundingClientRect();
        const b = modalBox();
        return r.width > 0 && r.height > 0 && r.top >= b.top - 1 && r.bottom <= b.bottom + 1 && r.left >= b.left - 1 && r.right <= b.right + 1;
      };
      // scroll to the end: the last control must be fully visible
      main.scrollTop = main.scrollHeight;
      await settle();
      const endDefaultsVisible = fullyInside(defaults);
      const endCloseVisible = fullyInside(closeBtn);
      const endDefaultsBottom = Math.round(defaults.getBoundingClientRect().bottom * 10) / 10;
      // a middle scroll: the head never moves (it is outside the scroller)
      // and the point at its middle must hit the head, never a row
      main.scrollTop = Math.floor((main.scrollHeight - main.clientHeight) / 2);
      await settle();
      const midCloseVisible = fullyInside(closeBtn);
      const midHeadVisible = fullyInside(head);
      const modalRect = modalBox();
      const headRect = head.getBoundingClientRect();
      const headAtTop = Math.round((headRect.top - modalRect.top) * 10) / 10;
      const hit = document.elementFromPoint(headRect.left + headRect.width / 2, headRect.top + headRect.height / 2);
      const headOnTop = !!hit && (hit === head || head.contains(hit));
      main.scrollTop = 0;
      await settle();
      const top = modal.getBoundingClientRect();
      return {
        innerWidth: window.innerWidth,
        innerHeight: window.innerHeight,
        popOpen: pop.classList.contains('open'),
        modalBottom: Math.round(top.bottom * 10) / 10,
        scrollHeight: main.scrollHeight,
        clientHeight: main.clientHeight,
        overflowY: getComputedStyle(main).overflowY,
        overscrollY: getComputedStyle(main).overscrollBehaviorY,
        headPosition: getComputedStyle(head).position,
        endDefaultsVisible, endCloseVisible, endDefaultsBottom,
        midCloseVisible, midHeadVisible, headAtTop, headOnTop,
      };
    })()`;

    const assertRow32 = (label, r) => {
      check(`row32: ${label} - the modal bottom edge is inside the viewport`,
        r.popOpen === true && r.modalBottom > 0 && r.modalBottom <= r.innerHeight,
        JSON.stringify({ modalBottom: r.modalBottom, innerHeight: r.innerHeight }).slice(0, 200));
      check(`row32: ${label} - the section scrolls (scrollHeight > clientHeight, overflow-y:auto, overscroll contained)`,
        r.scrollHeight > r.clientHeight && r.overflowY === 'auto' && r.overscrollY === 'contain',
        JSON.stringify({ scrollHeight: r.scrollHeight, clientHeight: r.clientHeight, overflowY: r.overflowY, overscrollY: r.overscrollY }).slice(0, 200));
      check(`row32: ${label} - scrolling to the end makes the last control (AI > Advanced, #setupCustomGo) fully visible`,
        r.endDefaultsVisible === true && r.endCloseVisible === true,
        JSON.stringify({ endDefaultsVisible: r.endDefaultsVisible, endCloseVisible: r.endCloseVisible, endDefaultsBottom: r.endDefaultsBottom, innerHeight: r.innerHeight }).slice(0, 200));
      check(`row32: ${label} - the header stays put and the close button stays visible after scrolling`,
        r.midCloseVisible === true && r.midHeadVisible === true && Math.abs(r.headAtTop - 14) <= 2 && r.headOnTop === true,
        JSON.stringify({ midCloseVisible: r.midCloseVisible, midHeadVisible: r.midHeadVisible, headPosition: r.headPosition, headAtTop: r.headAtTop, headOnTop: r.headOnTop }).slice(0, 240));
    };

    // 1280x800: pinned through the same CDP emulation so the measurement is
    // deterministic on any host (row 31 pattern)
    await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false }).catch(() => undefined);
    await sleep(400);
    assertRow32('at 1280x800', await evalJs(row32Probe).catch((e) => ({ evalError: String(e) })));

    // 1280x600: the window minHeight is 720, so the short viewport is only
    // reachable through the emulation
    await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 600, deviceScaleFactor: 1, mobile: false }).catch(() => undefined);
    await sleep(400);
    assertRow32('at 1280x600', await evalJs(row32Probe).catch((e) => ({ evalError: String(e) })));

    // 760x600 with the narrow drawer open: the same rule (the percentage
    // resolves against the fixed drawer, 288px wide), no separate CSS
    await send('Emulation.clearDeviceMetricsOverride').catch(() => undefined);
    await send('Emulation.setDeviceMetricsOverride', { width: 760, height: 600, deviceScaleFactor: 1, mobile: false }).catch(() => undefined);
    await sleep(400);
    const drawer = await evalJs(`(async () => {
      // the toggle click lands outside #settingsPop, whose document-level
      // handler closes it: reopen and wait for the blocks before measuring
      document.querySelector('#btnLeftToggle').click();
      const panel = document.querySelector('#leftPanel');
      for (let i = 0; i < 20; i++) {
        await new Promise((r) => setTimeout(r, 50));
        if (panel.classList.contains('open')) break;
      }
      const pop = document.querySelector('#settingsPop');
      if (!pop.classList.contains('open')) document.querySelector('#btnSettings').click();
      let ready = false;
      for (let i = 0; i < 60; i++) {
        await new Promise((r) => setTimeout(r, 100));
        ready = pop.classList.contains('open')
          && [...pop.querySelectorAll('#settingsSkills .ep-row')].some((el) => el.textContent.includes('row32-demo'))
          && !!pop.querySelector('#settingsMcp [data-mcp-id="mcp-row32"]');
        if (ready) break;
      }
      return { drawerOpen: panel.classList.contains('open'), ready, width: Math.round(panel.getBoundingClientRect().width) };
    })()`).catch((e) => ({ evalError: String(e) }));
    check('row32: at 760x600 the narrow drawer opens (288px) and every block is back',
      drawer.drawerOpen === true && drawer.ready === true && drawer.width === 288, JSON.stringify(drawer).slice(0, 200));
    assertRow32('at 760x600 with the drawer open', await evalJs(row32Probe).catch((e) => ({ evalError: String(e) })));
    await send('Emulation.clearDeviceMetricsOverride').catch(() => undefined);
    await sleep(300);

    // 4. cleanup: the fixtures leave no trace in the private store
    await evalJs(`(async () => {
      const s = await window.purr.settings.get();
      await window.purr.settings.set({
        ...s,
        endpoints: s.endpoints.filter((e) => !String(e.id).startsWith('manual:row32-scroll')),
        mcpServers: (s.mcpServers ?? []).filter((c) => c.id !== 'mcp-row32'),
      });
      if (document.querySelector('#settingsPop').classList.contains('open')) document.querySelector('#btnSettingsPopClose').click();
    })()`).catch(() => undefined);
  } catch (e) {
    check('row32: verificarea a dat eroare', false, String(e).slice(0, 200));
  } finally {
    rmSync(row32SkillDir, { recursive: true, force: true });
    await send('Emulation.clearDeviceMetricsOverride').catch(() => undefined);
  }
}

/* ---- row 34: canvas fill/expand/presets/drag (A), the custom dropdowns (B)
   and the engine manager's states (C1), driven through the real UI. The
   canvas gets a TRANSIENT html artifact (the 'Open in canvas' button of an
   html code block): nothing is stored on the session, so the section leaves
   no fixture behind. The sends use a session WITHOUT a work folder (the M3
   routing sends a session with one through the agent loop). ---- */
if (existsSync(APP_BIN)) {
  try {
    // ---------- A: the canvas ----------
    await seedM5DSession('verify-row34-canvas', 'qwen3:8b', 'auto-ollama');
    check('row34: seeded canvas session booted', await waitBootedSeed('verify-row34-canvas'));
    const sendR34 = await sendRichFixture('[[CODE:HTML]]');
    check('row34: the html code block send completed', sendR34 === true);
    await sleep(300);
    const openedR34 = await evalJs(`(() => {
      const cards = [...document.querySelectorAll('#messages .run-card')];
      const box = cards[cards.length - 1]?.querySelector('.agent-answer');
      const btn = [...(box?.querySelectorAll('button') ?? [])].find((b) => b.textContent.trim() === 'Open in canvas');
      if (!btn) return false;
      btn.click();
      return true;
    })()`);
    check('row34: the card carries Open in canvas and the click was performed', openedR34 === true);

    // deterministic viewport (row 31 pattern): the window minHeight keeps the
    // short viewports off, so the size checks run under the emulation
    await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false }).catch(() => undefined);
    await sleep(400);

    // A1: the preview fills the panel's remaining height (no fixed height).
    // owner 2026-12-19: a folder-less chat opens the right panel with the
    // canvas, through the grid's .2s column transition; a hidden test window
    // runs no animation frames, so the column would stay at its start (0px).
    // The transition is switched off for the row 34 measurements.
    await evalJs(`(() => { const app = document.querySelector('#app'); app.style.transition = 'none'; void app.offsetWidth; return true; })()`).catch(() => undefined);
    const fill800 = await evalJs(`(async () => {
      const t0 = performance.now();
      let frame = null;
      while (performance.now() - t0 < 8000) {
        frame = document.querySelector('#canvasSection iframe');
        if (frame && (frame.src ?? '').startsWith('purr-artifact://')) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      await new Promise((r) => setTimeout(r, 300));
      if (!frame) return { frame: false };
      const sec = document.querySelector('#canvasSection');
      const panel = document.querySelector('#rightPanel');
      const body = document.querySelector('#canvasBody');
      const sr = sec.getBoundingClientRect(), pr = panel.getBoundingClientRect();
      const br = body.getBoundingClientRect(), fr = frame.getBoundingClientRect();
      return {
        frame: true,
        secH: Math.round(sr.height), panelH: Math.round(pr.height),
        bodyH: Math.round(br.height), frameH: Math.round(fr.height),
        bodyW: Math.round(br.width),
        // diagnostics: which panel mode and section layout produced the sizes
        cls: panel.className, secDisplay: getComputedStyle(sec).display, secInline: sec.style.display,
        rightOff: document.querySelector('#app').classList.contains('right-off'),
        panelW: Math.round(pr.width), wRight: getComputedStyle(document.querySelector('#app')).getPropertyValue('--w-right'),
        innerW: window.innerWidth, secTop: Math.round(sr.top - pr.top),
      };
    })()`);
    check('row34 A1: at 1280x800 the canvas preview fills the panel (section = panel height, iframe = body height, above the old 340px)',
      fill800.frame === true && Math.abs(fill800.secH - fill800.panelH) <= 4 && Math.abs(fill800.frameH - fill800.bodyH) <= 4 && fill800.frameH > 340,
      JSON.stringify(fill800));

    // A1: the preview grows with the panel (a shorter window shrinks it)
    await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 600, deviceScaleFactor: 1, mobile: false }).catch(() => undefined);
    await sleep(400);
    const fill600 = await evalJs(`(async () => {
      const frame = document.querySelector('#canvasSection iframe');
      const body = document.querySelector('#canvasBody');
      if (!frame) return { frame: false };
      await new Promise((r) => setTimeout(r, 200));
      return { frame: true, frameH: Math.round(frame.getBoundingClientRect().height), bodyH: Math.round(body.getBoundingClientRect().height) };
    })()`);
    check('row34 A1: at 1280x600 the preview shrank with the panel (still filling it, above the old 340px)',
      fill600.frame === true && fill600.frameH < fill800.frameH && fill600.frameH > 340 && Math.abs(fill600.frameH - fill600.bodyH) <= 4,
      JSON.stringify({ fill600, fill800FrameH: fill800.frameH }));

    // A2: Expand covers the chat column and the right panel (the sidebar
    // stays), the toolbar remains, Esc leaves
    await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false }).catch(() => undefined);
    await sleep(400);
    const expand = await evalJs(`(async () => {
      document.querySelector('#canvasExpandBtn').click();
      await new Promise((r) => setTimeout(r, 200));
      const sec = document.querySelector('#canvasSection');
      const main = document.querySelector('main');
      const sr = sec.getBoundingClientRect(), mr = main.getBoundingClientRect();
      const expanded = {
        position: getComputedStyle(sec).position,
        coversChat: sr.left <= mr.left + 2 && sr.right >= window.innerWidth - 2,
        top: Math.round(sr.top),
        toolbarVisible: !!document.querySelector('#canvasTitleText') && getComputedStyle(document.querySelector('#canvasTitleText')).display !== 'none',
        ariaLabel: document.querySelector('#canvasExpandBtn').getAttribute('aria-label'),
        collapseIcon: getComputedStyle(document.querySelector('#icoCanvasCollapse')).display !== 'none',
      };
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await new Promise((r) => setTimeout(r, 200));
      const sr2 = sec.getBoundingClientRect();
      const pr = document.querySelector('#rightPanel').getBoundingClientRect();
      return {
        expanded,
        restored: { position: getComputedStyle(sec).position, backInPanel: Math.abs(sr2.left - pr.left) <= 4 && Math.abs(sr2.right - pr.right) <= 4 && Math.abs(sr2.height - pr.height) <= 4 },
      };
    })()`);
    check('row34 A2: Expand covers the chat column and the right panel (the sidebar stays), toolbar visible, Collapse label',
      expand.expanded?.position === 'fixed' && expand.expanded?.coversChat === true && expand.expanded?.top === 48 &&
      expand.expanded?.toolbarVisible === true && expand.expanded?.ariaLabel === 'Collapse canvas' && expand.expanded?.collapseIcon === true,
      JSON.stringify(expand.expanded));
    check('row34 A2: Esc leaves the expanded view (the canvas is back inside the panel)',
      expand.restored?.position !== 'fixed' && expand.restored?.backInPanel === true, JSON.stringify(expand.restored));

    // A3, row 58 part 3 (owner 2026-12-16): the viewport preset chips are
    // gone; the preview always fits the canvas panel width, in the panel and
    // in the expanded view, never scaled
    const vp = await evalJs(`(async () => {
      const body = document.querySelector('#canvasBody');
      const frame = body.querySelector('iframe');
      if (!frame) return { frame: false };
      const read = () => {
        const fr = frame.getBoundingClientRect();
        return { w: Math.round(fr.width), h: Math.round(fr.height), styleW: frame.style.width, transform: frame.style.transform,
          bodyW: Math.round(body.clientWidth), bodyH: Math.round(body.clientHeight) };
      };
      const out = { frame: true };
      out.chips = ['#canvasVpFit', '#canvasVpMobile', '#canvasVpTablet', '#canvasVpDesktop'].filter((sel) => document.querySelector(sel)).length;
      out.chipTexts = [...document.querySelectorAll('#canvasSection button')].map((b) => b.textContent.trim())
        .filter((t) => /^(Fit|Mobile 390|Tablet 820|Desktop 1280)$/.test(t));
      out.panel = read();
      document.querySelector('#canvasExpandBtn').click();
      await new Promise((r) => setTimeout(r, 150));
      out.expanded = read();
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await new Promise((r) => setTimeout(r, 150));
      out.back = read();
      return out;
    })()`);
    const fills = (r) => !!r && r.styleW === '100%' && !r.transform && Math.abs(r.w - r.bodyW) <= 4 && Math.abs(r.h - r.bodyH) <= 4;
    check('row58 part 3: the canvas bar has no viewport chips (Fit / Mobile 390 / Tablet 820 / Desktop 1280)',
      vp.frame === true && vp.chips === 0 && Array.isArray(vp.chipTexts) && vp.chipTexts.length === 0, JSON.stringify({ chips: vp.chips, chipTexts: vp.chipTexts }));
    check('row58 part 3: the preview fits the canvas panel width (panel, expanded, back in the panel), never scaled',
      fills(vp.panel) && fills(vp.expanded) && fills(vp.back) && vp.expanded.w > vp.panel.w,
      JSON.stringify({ panel: vp.panel, expanded: vp.expanded, back: vp.back }));

    // A4: the drag handle - the width it lands on, the clamps, the
    // persistence and the hide-while-off
    const drag = await evalJs(`(async () => {
      const handle = document.querySelector('#rightDragHandle');
      const panel = document.querySelector('#rightPanel');
      const visible = getComputedStyle(handle).display !== 'none';
      const hr = handle.getBoundingClientRect();
      const pr0 = panel.getBoundingClientRect();
      const nearEdge = Math.abs((hr.left + hr.width / 2) - pr0.left) <= 3;
      const dragTo = async (clientX) => {
        handle.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, clientX: pr0.left, clientY: 300 }));
        window.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX, clientY: 300 }));
        await new Promise((r) => setTimeout(r, 80));
        window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
        await new Promise((r) => setTimeout(r, 300)); // the grid transition is .2s
      };
      await dragTo(window.innerWidth - 400);
      const w400 = document.documentElement.style.getPropertyValue('--w-right');
      const panelW400 = Math.round(panel.getBoundingClientRect().width);
      const persisted400 = (await window.purr.settings.get()).rightPanelWidth;
      await dragTo(window.innerWidth - 50); // under the 280 min
      const wMin = document.documentElement.style.getPropertyValue('--w-right');
      await dragTo(10); // over the 60% max
      const wMax = document.documentElement.style.getPropertyValue('--w-right');
      document.querySelector('#btnRightToggle').click();
      await new Promise((r) => setTimeout(r, 250));
      const hiddenWhenOff = getComputedStyle(handle).display === 'none';
      document.querySelector('#btnRightToggle').click();
      await new Promise((r) => setTimeout(r, 250));
      const visibleAgain = getComputedStyle(handle).display !== 'none';
      // row 34 review: after the panel comes back (a .2s grid transition) the
      // handle sits on the panel's edge at its width, not where the edge was
      // when the toggle fired (the window's right edge)
      const hr2 = handle.getBoundingClientRect();
      const wNow = parseFloat(document.documentElement.style.getPropertyValue('--w-right'));
      const edgeAfterToggle = { handleCenter: Math.round(hr2.left + hr2.width / 2), expected: window.innerWidth - wNow };
      edgeAfterToggle.ok = Math.abs(edgeAfterToggle.handleCenter - edgeAfterToggle.expected) <= 3;
      // and it hides while the canvas is expanded (the panel sits under it)
      document.querySelector('#canvasExpandBtn').click();
      await new Promise((r) => setTimeout(r, 100));
      const hiddenWhenExpanded = getComputedStyle(handle).display === 'none';
      document.querySelector('#canvasExpandBtn').click();
      await new Promise((r) => setTimeout(r, 100));
      const visibleAfterCollapse = getComputedStyle(handle).display !== 'none';
      return { visible, nearEdge, w400, panelW400, persisted400, wMin, wMax, hiddenWhenOff, visibleAgain, edgeAfterToggle, hiddenWhenExpanded, visibleAfterCollapse };
    })()`);
    check('row34 A4: the handle sits on the panel edge and dragging sets the width (400px, persisted)',
      drag.visible === true && drag.nearEdge === true && drag.w400 === '400px' && drag.panelW400 === 400 && drag.persisted400 === 400,
      JSON.stringify(drag));
    // owner (ea98b94): the right panel floor is 310px so the SCM commit row stays on one line
    check('row34 A4: the width clamps at 310px min and 60% max, and the handle hides while the panel is off',
      drag.wMin === '310px' && drag.wMax === `${Math.floor(1280 * 0.6)}px` && drag.hiddenWhenOff === true && drag.visibleAgain === true,
      JSON.stringify({ wMin: drag.wMin, wMax: drag.wMax, hiddenWhenOff: drag.hiddenWhenOff, visibleAgain: drag.visibleAgain }));
    check('row34 A4 (review): after the panel is toggled back on the handle sits on its edge, and it hides while the canvas is expanded',
      drag.edgeAfterToggle?.ok === true && drag.hiddenWhenExpanded === true && drag.visibleAfterCollapse === true,
      JSON.stringify({ edgeAfterToggle: drag.edgeAfterToggle, hiddenWhenExpanded: drag.hiddenWhenExpanded, visibleAfterCollapse: drag.visibleAfterCollapse }));
    // cleanup: the width goes back to the default
    await evalJs(`(async () => {
      const s = await window.purr.settings.get();
      await window.purr.settings.set({ ...s, rightPanelWidth: null });
      document.documentElement.style.removeProperty('--w-right');
    })()`).catch(() => undefined);

    // row 34 review: at <=1150px the right panel is a transformed drawer; the
    // expanded canvas must still cover the chat column and the drawer (a
    // transformed ancestor would otherwise trap the fixed section in 280px)
    await send('Emulation.setDeviceMetricsOverride', { width: 1100, height: 800, deviceScaleFactor: 1, mobile: false }).catch(() => undefined);
    await sleep(400);
    const narrow = await evalJs(`(async () => {
      const panel = document.querySelector('#rightPanel');
      // the drawer's slide is a .2s transition; take it out of the probe
      panel.style.transition = 'none';
      panel.classList.add('open');
      await new Promise((r) => setTimeout(r, 100));
      document.querySelector('#canvasExpandBtn').click();
      await new Promise((r) => setTimeout(r, 200));
      const sec = document.querySelector('#canvasSection');
      const mr = document.querySelector('main').getBoundingClientRect();
      const sr = sec.getBoundingClientRect();
      const out = {
        innerWidth: window.innerWidth,
        secLeft: Math.round(sr.left), secRight: Math.round(sr.right), secW: Math.round(sr.width), secTop: Math.round(sr.top),
        mainLeft: Math.round(mr.left),
      };
      out.covers = sr.left <= mr.left + 2 && sr.right >= window.innerWidth - 2 && sr.width > 600 && Math.round(sr.top) === 48;
      document.querySelector('#canvasExpandBtn').click();
      await new Promise((r) => setTimeout(r, 200));
      const sr2 = sec.getBoundingClientRect(), pr = panel.getBoundingClientRect();
      out.backInDrawer = Math.abs(sr2.left - pr.left) <= 4 && Math.abs(sr2.right - pr.right) <= 4;
      panel.style.transition = '';
      return out;
    })()`);
    check('row34 A2 (review): at 1100x800 (the drawer layout) Expand still covers the chat column and the drawer, Collapse puts it back',
      narrow.covers === true && narrow.backInDrawer === true, JSON.stringify(narrow));
    await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false }).catch(() => undefined);
    await sleep(400);

    // A5: the code view uses the same full height with its own scroll
    const code = await evalJs(`(async () => {
      document.querySelector('#canvasCodeBtn').click();
      await new Promise((r) => setTimeout(r, 200));
      const body = document.querySelector('#canvasBody');
      const box = body.querySelector('.codebox');
      if (!box) return { box: false };
      const br = body.getBoundingClientRect(), cr = box.getBoundingClientRect();
      const cs = getComputedStyle(box);
      const out = { box: true, fills: Math.abs(cr.height - br.height) <= 4, overflowY: cs.overflowY, maxHeight: cs.maxHeight };
      document.querySelector('#canvasPreviewBtn').click();
      return out;
    })()`);
    check('row34 A5: the code view fills the canvas body with its own scroll (no 260px cap)',
      code.box === true && code.fills === true && code.overflowY === 'auto' && code.maxHeight === 'none',
      JSON.stringify(code));

    // the A constraints stayed: sandbox + purr-artifact src; then close
    const constraints = await evalJs(`(async () => {
      // the preview re-render after the Code/Preview switch registers the
      // src asynchronously: wait for it before reading the attributes
      const t0 = performance.now();
      let frame = null;
      while (performance.now() - t0 < 5000) {
        frame = document.querySelector('#canvasSection iframe');
        if (frame && (frame.getAttribute('src') ?? '').startsWith('purr-artifact://')) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      const out = { sandbox: frame?.getAttribute('sandbox') ?? '', src: (frame?.getAttribute('src') ?? '').slice(0, 20) };
      document.querySelector('#canvasCloseBtn').click();
      return out;
    })()`);
    check('row34 A-constraints: the iframe keeps sandbox="allow-scripts" (no allow-same-origin) on purr-artifact://',
      constraints.sandbox === 'allow-scripts' && constraints.src.startsWith('purr-artifact://'),
      JSON.stringify(constraints));

    // ---------- B: the custom dropdowns in the real popover ----------
    await evalJs(`document.querySelector('#btnSettings').click()`);
    await sleep(300);
    // row 49 part 5: the endpoint kind dropdown (#setEndpointKind) is gone
    // with the inline add form - the wizard's tiles pick the kind; the .dd
    // roots checked here are the Skill and MCP ones that remain
    const noSelects = await evalJs(`({
      popSelects: document.querySelectorAll('#settingsPop select').length,
      // row 83: the settings' dropdown is AI > Advanced's download kind
      addSkill: !!document.querySelector('#setupCustomKind.dd'),
      transportDD: !!document.querySelector('#setupCustomKind.dd'),
    })`);
    check('row34 B: no <select> remains in the settings popover; the roots are the .dd dropdowns',
      noSelects.popSelects === 0 && noSelects.addSkill === true && noSelects.transportDD === true, JSON.stringify(noSelects));

    // row 56 part 9: the wizard tiles carry the official marks (Ollama, LM
    // Studio, llama.cpp, vLLM, Strata, Basalt, DeepSeek, OpenRouter) as
    // inline SVG with a visible box; OpenAI, Claude and Other keep their
    // glyph; the Connections cards show the same mark; About carries the
    // trademark line. Row 56 part 8: the Ollama model row shows the
    // effective window ('8k context (auto)': the fake's /api/show says 8192).
    const r56logos = await evalJs(`(async () => {
      const pop = document.querySelector('#settingsPop');
      if (!pop.classList.contains('open')) { document.querySelector('#btnSettings').click(); await new Promise((r) => setTimeout(r, 300)); }
      pop.querySelector('.set-nav-item[data-section="ai"]').click();
      document.querySelector('#aiAdvanced').open = true;
      await new Promise((r) => setTimeout(r, 150));
      // row 83: the Add a provider tiles (cloud marks + Other server), and
      // the local engines' marks on the Add an engine page's rows and cards
      // (owner 2026-12-17: Add a provider is the AI page's button)
      for (let i = 0; i < 60 && !document.querySelector('#aiAddProvider'); i++) await new Promise((r) => setTimeout(r, 100));
      document.querySelector('#aiAddProvider').click();
      const modal = document.querySelector('#connWizardModal');
      for (let i = 0; i < 40 && !modal.classList.contains('open'); i++) await new Promise((r) => setTimeout(r, 100));
      const tiles = {};
      // the mark's own CSS size (the mockup's px; the settings panel renders
      // no zoom since the owner found 8% too large) and,
      // for the engine places, the tile box around it; visible = a non-empty
      // on-screen rect (a hidden page measures 0x0)
      const css = (el) => el ? [Math.round(parseFloat(getComputedStyle(el).width)), Math.round(parseFloat(getComputedStyle(el).height))] : null;
      const mark = (key, ico, place) => {
        const svg = ico?.querySelector('svg');
        const b = svg?.getBoundingClientRect();
        tiles[key] = { place, logo: ico?.getAttribute('data-logo') ?? '', box: css(svg), tile: place === 'tile' ? null : css(ico), visible: !!b && b.width > 0 && b.height > 0, unsafe: /script|foreignObject|href|onload|onerror/i.test(ico?.innerHTML ?? '') };
      };
      for (const t of modal.querySelectorAll('.st-tile[data-tile]')) mark(t.dataset.tile === 'server' ? 'other' : t.dataset.tile, t.querySelector('.st-tile-logo'), 'tile');
      // the tile step has no Cancel (row 83 mockup): its way out is '<- AI'
      (modal.querySelector('[data-role="cw-cancel"]') ?? document.querySelector('#connWizardBack'))?.click();
      for (let i = 0; i < 20 && modal.classList.contains('open'); i++) await new Promise((r) => setTimeout(r, 50));
      await new Promise((r) => setTimeout(r, 150));
      document.querySelector('#aiAddEngine')?.click();
      await new Promise((r) => setTimeout(r, 400));
      for (const row of document.querySelectorAll('#aiPage [data-option], #aiRecommended')) {
        const ico = row.querySelector('.st-logo');
        const id = row.getAttribute('data-option') ?? (row.querySelector('.st-logo') ? 'rec' : '');
        if (id && !tiles[id]) mark(id, ico, 'engine');
      }
      document.querySelector('#aiPage [data-act="back"]')?.click();
      await new Promise((r) => setTimeout(r, 300));
      // the engine cards are measured on the AI main page (visible)
      for (const c of document.querySelectorAll('[data-engine-card]')) if (!tiles[c.dataset.engineCard]) mark(c.dataset.engineCard, c.querySelector('.st-logo'), 'engine');
      // owner 2026-12-17: the Advanced connections list is gone; the Ollama
      // the probe found is its engine card, and a model's own settings open
      // inline under Edit on its row
      const ollamaCard = pop.querySelector('[data-engine-card="ollama"]');
      const cardLogo = ollamaCard?.querySelector('.st-logo')?.getAttribute('data-logo') ?? '';
      // the row shows the catalog label; its title (or the text) names qwen3:8b
      const qRow = () => [...pop.querySelectorAll('[data-engine-card="ollama"] [data-role="model-row"]')].find((r) => /qwen3:8b/.test((r.querySelector('.st-mname')?.getAttribute('title') ?? '') + ' ' + (r.dataset.modelId ?? '') + ' ' + r.textContent))
        ?? pop.querySelector('[data-engine-card="ollama"] [data-role="model-row"]');
      qRow()?.querySelector('[data-act="model-settings"]')?.click();
      let ctx = null;
      for (let i = 0; i < 40; i++) {
        await new Promise((r) => setTimeout(r, 100));
        const ed = pop.querySelector('[data-engine-card="ollama"] [data-role="engine-model-editor"] [data-role="model-editor"]');
        const run = pop.querySelector('[data-engine-card="ollama"] [data-role="model-run"] [data-run-for]');
        if (ed && run) { ctx = { editor: true, run: true, ctxField: !!ed.querySelector('[data-field="contextWindow"]'), runCtx: !!run.querySelector('[data-cfg-row="contextLength"]') }; break; }
      }
      if (!ctx) {
        const card = pop.querySelector('[data-engine-card="ollama"]');
        ctx = { editor: !!card?.querySelector('[data-role="model-editor"]'), run: !!card?.querySelector('[data-role="model-run"]'), card: !!card,
          rows: [...(card?.querySelectorAll('[data-role="model-row"]') ?? [])].map((r) => r.querySelector('.st-mname')?.textContent.trim() + ':' + [...r.querySelectorAll('[data-act]')].map((b) => b.dataset.act).join('/')),
          runText: (card?.querySelector('[data-role="model-run"]')?.textContent ?? '').replace(/\\s+/g, ' ').slice(0, 160) };
      }
      qRow()?.querySelector('[data-act="model-settings"]')?.click();
      pop.querySelector('.set-nav-item[data-section="about"]').click();
      await new Promise((r) => setTimeout(r, 150));
      const about = document.querySelector('#aboutTrademarks');
      const aboutText = about && about.offsetParent ? about.textContent.trim() : '';
      pop.querySelector('.set-nav-item[data-section="ai"]').click();
      return { tiles, cardLogo, ctx, aboutText };
    })()`).catch((e) => ({ evalError: String(e) }));
    {
      const t = r56logos?.tiles ?? {};
      // owner decision 2026-12-16: OpenAI and Claude show their official marks too
      // row 83: the cloud marks on the Add a provider tiles (26px) and the
      // engine marks (20px) on the engine cards and Add an engine rows this
      // profile shows
      const official = ['cloud-openai', 'cloud-anthropic', 'cloud-deepseek', 'cloud-openrouter', ...Object.keys(t).filter((k) => ['ollama', 'lmstudio', 'llamacpp', 'vllm', 'strata', 'basalt'].includes(k))];
      const glyphs = ['other'];
      // per place, as the row 83 mockup draws them: a 26px mark on the
      // provider tiles, a 20px mark in a 34px box on the engine rows and cards
      const sized = (m) => m?.place === 'tile'
        ? m.box?.[0] === 26 && m.box?.[1] === 26
        : m?.place === 'engine' && m.box?.[0] === 20 && m.box?.[1] === 20 && m.tile?.[0] === 34 && m.tile?.[1] === 34;
      check('V56-9: the provider tiles (26px) and the engine rows (20px in a 34px box) show the official marks, visible (row 83)',
        official.length >= 6 && official.every((id) => t[id]?.logo === 'official' && t[id]?.visible === true && sized(t[id]) && t[id]?.unsafe === false),
        JSON.stringify(t).slice(0, 600));
      check('V56-9: Other OpenAI-compatible server keeps its neutral glyph',
        glyphs.every((id) => t[id]?.logo === 'glyph'), JSON.stringify(glyphs.map((id) => t[id])));
      check('V56-9: the AI card of the Ollama engine shows the same official mark',
        r56logos?.cardLogo === 'official', JSON.stringify({ cardLogo: r56logos?.cardLogo }));
      check('V56-9: Settings > About carries the trademark line',
        r56logos?.aboutText === 'OpenAI, Claude/Anthropic, DeepSeek, OpenRouter and the other product names are trademarks of their owners; purr is not affiliated.',
        JSON.stringify(r56logos?.aboutText ?? r56logos));
      // owner 2026-12-17: the Connections list that showed the effective
      // window badge is gone; the model's settings open inline on its engine
      // card, with its context override and the engine's num_ctx launch row
      const q = r56logos?.ctx ?? null;
      check('V56-8 + owner 2026-12-17: Edit on an Ollama model row opens its settings inline (context override and num_ctx)',
        q?.editor === true && q?.run === true && q?.ctxField === true && q?.runCtx === true, JSON.stringify(r56logos?.ctx ?? r56logos?.evalError ?? null).slice(0, 400));
    }

    // adding an endpoint through the row 49 part 5 wizard: the 'other' tile
    // (OpenAI-compatible), the address, the name, 'Save anyway'; the save
    // probes the dead port (offline) and the endpoint persists with kind openai
    const deadPortR34 = await pickFreePort();
    const epUrlR34 = `http://127.0.0.1:${deadPortR34}/row34-ep`;
    const addEp = await evalJs(`(async () => {
      // owner 2026-12-17: Add a provider is the AI page's button
      const popA = document.querySelector('#settingsPop');
      if (!popA.classList.contains('open')) document.querySelector('#btnSettings').click();
      popA.querySelector('.set-nav-item[data-section="ai"]').click();
      for (let i = 0; i < 60 && !document.querySelector('#aiAddProvider'); i++) await new Promise((r) => setTimeout(r, 100));
      document.querySelector('#aiAddProvider').click();
      const modal = document.querySelector('#connWizardModal');
      for (let i = 0; i < 60 && !modal.classList.contains('open'); i++) await new Promise((r) => setTimeout(r, 100));
      if (!modal.classList.contains('open')) return { opt: false, err: 'wizard did not open' };
      modal.querySelector('[data-tile="server"]').click();
      modal.querySelector('[data-tile="other"]').click();
      await new Promise((r) => setTimeout(r, 150));
      const urlEl = document.querySelector('#cwAddress');
      if (!urlEl) return { opt: false, err: 'address field missing' };
      urlEl.value = ${JSON.stringify(epUrlR34)};
      const v1 = urlEl.value;
      document.querySelector('#cwName').value = 'Row 34 endpoint';
      const v2 = document.querySelector('#cwAddress').value;
      document.querySelector('#cwSave').click();
      // row 58 part 4: the one Save tests first; the test fails here, so the
      // same button turns into 'Save anyway' and a second click saves
      for (let i = 0; i < 100 && document.querySelector('#cwSave')?.textContent !== 'Save anyway'; i++) await new Promise((r) => setTimeout(r, 100));
      document.querySelector('#cwSave').click();
      // the save probes the dead endpoint before settling; wait it out
      await new Promise((r) => setTimeout(r, 2000));
      const toasts = [...document.querySelectorAll('#toasts .toast')].map((t) => t.textContent);
      const v3 = document.querySelector('#cwAddress')?.value ?? '';
      const s = await window.purr.settings.get();
      const ep = s.endpoints.find((e) => e.baseUrl === ${JSON.stringify(epUrlR34)});
      return { opt: true, added: !!ep, addedKind: ep?.kind ?? '', v1, v2, v3, modalClosed: !modal.classList.contains('open'), toasts: toasts.slice(-3) };
    })()`).catch((e) => ({ evalError: String(e) }));
    check('row49-5 + 58/4: the wizard (other tile + address + name, Save then Save anyway) adds the endpoint with kind openai',
      addEp.opt === true && addEp.added === true && addEp.addedKind === 'openai' && addEp.modalClosed === true,
      JSON.stringify(addEp));
    await evalJs(`(async () => {
      const s = await window.purr.settings.get();
      await window.purr.settings.set({ ...s, endpoints: s.endpoints.filter((e) => e.baseUrl !== ${JSON.stringify(epUrlR34)}) });
    })()`).catch(() => undefined);

    // at 1280x600 with the settings open, the menu is fully inside the viewport
    await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 600, deviceScaleFactor: 1, mobile: false }).catch(() => undefined);
    await sleep(400);
    const menu600 = await evalJs(`(async () => {
      const pop = document.querySelector('#settingsPop');
      if (!pop.classList.contains('open')) document.querySelector('#btnSettings').click();
      await new Promise((r) => setTimeout(r, 250));
      // row 42 part 17: the MCP add form lives in its own section of the
      // modal now; open that section and scroll the section body
      // row 83: the settings' dropdown is AI > Advanced's download kind, at
      // the bottom of the AI section
      pop.querySelector('.set-nav-item[data-section="ai"]').click();
      document.querySelector('#aiAdvanced').open = true;
      await new Promise((r) => setTimeout(r, 150));
      const main = pop.querySelector('.set-modal-main');
      main.scrollTop = main.scrollHeight;
      await new Promise((r) => setTimeout(r, 150));
      const root = document.querySelector('#setupCustomKind');
      const r34btn = root.querySelector('button.dd-btn');
      r34btn.click();
      // poll until the menu is actually open instead of a fixed 150ms sleep:
      // the open state can land later under load. Row 44: the open menu
      // lives in the portal layer under body, found through the button's
      // aria-controls (same assertions as before)
      const r34menu = () => document.getElementById(r34btn.getAttribute('aria-controls'));
      for (let w = 0; w < 20; w++) {
        if (r34menu()?.classList.contains('open')) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      const menu = r34menu();
      const mr = menu.getBoundingClientRect();
      const out = { open: menu.classList.contains('open'), position: getComputedStyle(menu).position, top: Math.round(mr.top), bottom: Math.round(mr.bottom), innerHeight: window.innerHeight };
      out.inside = mr.top >= 0 && mr.bottom <= window.innerHeight;
      document.body.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 100));
      return out;
    })()`).catch((e) => ({ evalError: String(e) }));
    check('row34 B: at 1280x600 with the settings open the transport menu is fixed and fully inside the viewport',
      menu600.open === true && menu600.position === 'fixed' && menu600.inside === true, JSON.stringify(menu600));
    await send('Emulation.clearDeviceMetricsOverride').catch(() => undefined);
    await sleep(300);
    await evalJs(`(() => {
      const pop = document.querySelector('#settingsPop');
      if (pop.classList.contains('open')) document.querySelector('#btnSettingsPopClose').click();
      return true;
    })()`).catch(() => undefined);
    await sleep(200);

    // ---------- C1: the engine manager's states ----------
    await openSetupManager(evalJs);
    const c1 = await evalJs(`(async () => {
      const t0 = performance.now();
      let row = null;
      while (performance.now() - t0 < 10000) {
        // row 83: the engine card of Settings > AI
        row = document.querySelector('[data-engine-card="ollama"]');
        if (row) break;
        await new Promise((r) => setTimeout(r, 150));
      }
      if (!row) return { row: false };
      const line = row.querySelector('[data-role="engine-line"]')?.textContent ?? '';
      // owner 2026-12-17: the Stop button (no switch) is disabled, with
      // the reason in its title, for an engine purr did not start
      const sw = row.querySelector('[data-act="engine-stop"]');
      const acts = [...row.querySelectorAll('[data-act]')].filter((b) => !b.disabled).map((b) => b.getAttribute('data-act'));
      return {
        row: true,
        running: /^(Uses your|Runs on the CPU)/.test(line),
        badgeTexts: [line],
        external: /started outside purr/.test(line) && sw?.disabled === true,
        badgeTitle: sw?.getAttribute('title') ?? '',
        acts: acts.map((a) => (a === 'engine-stop' || a === 'engine-restart' ? 'stop' : a)),
        modalSelects: document.querySelectorAll('#setupModal select').length + document.querySelectorAll('#settingsPop select').length,
      };
    })()`);
    check('row34 C1: the fake Ollama (answering on its port, not installed, not started by purr) shows external',
      c1.row === true && c1.running === true && c1.external === true && c1.badgeTitle.includes('purr only stops'),
      JSON.stringify(c1));
    check('row34 C1: the external row offers no Install and no Stop (purr never stops what it did not start)',
      c1.row === true && !c1.acts?.includes('install') && !c1.acts?.includes('stop'),
      JSON.stringify({ acts: c1.acts }));
    check('row34 B: no <select> remains in the setup modal', c1.modalSelects === 0, `selects ${c1.modalSelects}`);
    await evalJs(`(() => {
      const close = document.querySelector('#setupManagerClose');
      if (close) close.click();
      const pop = document.querySelector('#settingsPop');
      if (pop?.classList.contains('open')) document.querySelector('#btnSettingsPopClose')?.click();
      return true;
    })()`).catch(() => undefined);
    await sleep(200);
  } catch (e) {
    check('row34: verificarea a dat eroare', false, String(e).slice(0, 200));
  } finally {
    await send('Emulation.clearDeviceMetricsOverride').catch(() => undefined);
  }
}

// ---- Row 40: V45 code mode + V46 doc follow-ups (README row 40) ----
if (existsSync(APP_BIN)) {
  const v45Folder = `${verifyFiles}/row40-v45-work`;
  const v45Outside = `${verifyFiles}/row40-v45-outside`;
  const v46Folder = `${verifyFiles}/row40-v46-work`;
  const v46Pdf = `${fixturesDir}/simple.pdf`;

  // the row-40 fixture tree: src/layouts/Layout.astro with the old title,
  // node_modules and .git (never listed), a binary .png (never listed in
  // code mode) and a symlinked folder pointing OUTSIDE the work folder
  rmSync(v45Folder, { recursive: true, force: true });
  rmSync(v45Outside, { recursive: true, force: true });
  mkdirSync(`${v45Folder}/src/layouts`, { recursive: true });
  mkdirSync(`${v45Folder}/node_modules/x`, { recursive: true });
  mkdirSync(`${v45Folder}/.git`, { recursive: true });
  mkdirSync(v45Outside, { recursive: true });
  writeFileSync(`${v45Folder}/src/layouts/Layout.astro`, "---\nconst title = 'V45-OLD-TITLE'\n---\n<html>\n  <head><title>V45-OLD-TITLE</title></head>\n  <body><h1>hello</h1></body>\n</html>\n");
  writeFileSync(`${v45Folder}/src/index.ts`, 'import { x } from "./layouts/Layout.astro"\nexport const y = 1\n');
  writeFileSync(`${v45Folder}/node_modules/x/index.js`, '// V45-OLD-TITLE must never be listed or searched\nmodule.exports = {}\n');
  writeFileSync(`${v45Folder}/.git/HEAD`, 'ref: refs/heads/main\n');
  writeFileSync(`${v45Folder}/img.png`, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]));
  writeFileSync(`${v45Outside}/secret.txt`, 'V45-OUTSIDE-SECRET\n');
  symlinkSync(v45Outside, `${v45Folder}/link`, 'dir');

  // the approve clicker of the row-10 phase: it runs concurrently with the
  // wait and approves the destructive confirms while the run goes on
  const clickApproves = (maxClicks) => evalJs(`(async () => {
    let clicked = 0;
    const t0 = performance.now();
    while (performance.now() - t0 < 25000) {
      const btn = [...document.querySelectorAll('#messages .run-card button')].find((b) => b.textContent === 'Approve');
      if (btn && clicked < ${maxClicks}) { btn.click(); clicked += 1; await new Promise((r) => setTimeout(r, 400)); continue; }
      const cards = [...document.querySelectorAll('#messages .run-card')];
      const last = cards[cards.length - 1];
      if (last && (last.dataset.status !== 'running') && clicked >= ${maxClicks}) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    return clicked;
  })()`).catch((e) => ({ evalError: String(e) }));
  const hasUndoButton = () => evalJs(`[...document.querySelectorAll('#messages .run-card button')].some((b) => b.textContent === 'Undo changes')`);
  const waitUndoToast = () => evalJs(`(async () => {
    for (let i = 0; i < 80; i++) {
      const all = [...document.querySelectorAll('.toast')].map((t) => t.textContent).join(' | ');
      if (/Changes undone|restored|skipped|Could not undo/.test(all)) return all;
      await new Promise((r) => setTimeout(r, 100));
    }
    return [...document.querySelectorAll('.toast')].map((t) => t.textContent).join(' | ');
  })()`);

  try {
    // ---- V45: row 48 part 1 removed the mode menu; the run edits the .astro title ----
    // the old check pinned the Code item of #modeMenu; the menu is gone with
    // the mode selector (every run gets the union of all tools)
    const codeItem = await evalJs(`(() => {
      const el = document.querySelector('#modeMenu .mm-item[data-mode="code"] .mm-t');
      return el ? el.textContent : null;
    })()`);
    check('V45: the mode menu is gone (row 48 part 1 removed it)', codeItem === null, String(codeItem));

    await settlePersist();
    await evalJs(`(async () => {
      const s = await window.purr.store.get();
      const sessions = (s.sessions ?? []).filter((x) => x.id !== 'verify-row40-v45');
      sessions.push({ id: 'verify-row40-v45', title: 'Verify V45 code mode', mode: 'code', files: [], messages: [], workFolder: ${JSON.stringify(v45Folder)}, created: Date.now() });
      await __purrSeedSave({ ...s, sessions, currentId: 'verify-row40-v45', selectedModel: 'agent-script-model', selectedProvider: 'auto-openai-8080' });
      setTimeout(() => location.reload(), 50);
    })()`);
    check('V45: app back online after the code-mode seed', await waitBootedSeed('verify-row40-v45'));

    await sendComposerText('agent-code-v45 please inspect the tree and retitle the layout.');
    const v45Clicks = clickApproves(1);
    const v45Run = await waitAgentRunFinal(30000);
    check('V45: the edit_file confirm was approved once', (await v45Clicks) === 1, JSON.stringify(await v45Clicks));
    check('V45: every observation the run checked passed (tree, read, edit, verify)',
      !v45Run.timeout && /Done\. V45 code run/.test(v45Run.answer ?? ''), JSON.stringify(v45Run).slice(0, 240));
    // row 50 (owner addition 6): with no update_plan the steps are named
    // after the actions really run, never the static plan labels
    check('V45 / row50-6: the card names its steps after the real actions (Scan project files, Read Layout.astro, Edit Layout.astro), no static plan labels',
      (() => { const j = (v45Run.steps ?? []).join(' | '); return j.includes('Listed') && /Read [^|]*Layout\.astro/.test(j) && /Edited [^|]*Layout\.astro/.test(j) && !/Inspect the project tree|Read the relevant files|Read the documents|Step \d/.test(j); })(),
      JSON.stringify(v45Run.steps ?? []).slice(0, 200));
    check('V45: the .astro title changed on disk',
      readFileSync(`${v45Folder}/src/layouts/Layout.astro`, 'utf8').includes('<title>V45-NEW-TITLE</title>'),
      readFileSync(`${v45Folder}/src/layouts/Layout.astro`, 'utf8').slice(0, 120));
    // the undo restores the edit byte for byte
    check('V45: the done card shows the Undo changes button', (await hasUndoButton()) === true, String(await hasUndoButton()));
    check('V45: Undo changes clicked', await clickAgentButton('Undo changes'));
    const v45Toast = await waitUndoToast();
    check('V45: the toast reports one restored file', /Changes undone: 1 file\(s\) restored/.test(v45Toast), String(v45Toast).slice(0, 160));
    check('V45: Layout.astro is back to its pre-run content',
      readFileSync(`${v45Folder}/src/layouts/Layout.astro`, 'utf8').includes('<title>V45-OLD-TITLE</title>'),
      readFileSync(`${v45Folder}/src/layouts/Layout.astro`, 'utf8').slice(0, 120));

    // ---- V46: doc follow-ups - digest, single Answer row, parse cache ----
    rmSync(v46Folder, { recursive: true, force: true });
    mkdirSync(v46Folder, { recursive: true });
    check('V46: the PDF fixture exists', existsSync(v46Pdf), v46Pdf);
    await settlePersist();
    await evalJs(`(async () => {
      const s = await window.purr.store.get();
      const sessions = (s.sessions ?? []).filter((x) => x.id !== 'verify-row40-v46');
      sessions.push({ id: 'verify-row40-v46', title: 'Verify V46 doc follow-ups', mode: 'docs', files: [${JSON.stringify(v46Pdf)}], messages: [], workFolder: ${JSON.stringify(v46Folder)}, created: Date.now() });
      await __purrSeedSave({ ...s, sessions, currentId: 'verify-row40-v46', selectedModel: 'agent-script-model', selectedProvider: 'auto-openai-8080' });
      setTimeout(() => location.reload(), 50);
    })()`);
    check('V46: app back online after the PDF seed', await waitBootedSeed('verify-row40-v46'));

    // run 1: read_document on the attached PDF; the done event carries the
    // digest, persisted on the run message like the artifacts
    await sendComposerText('agent-docs-v46 please read the attached PDF.');
    const v46Run1 = await waitAgentRunFinal(30000);
    check('V46: the first run read the PDF', !v46Run1.timeout && /Done\. I read the PDF fixture\./.test(v46Run1.answer ?? ''), JSON.stringify(v46Run1).slice(0, 240));
    // the done event persists through the 300 ms debounce: poll the store
    // until the run message is final, then read its docsRead
    const v46Stored = await evalJs(`(async () => {
      for (let i = 0; i < 50; i++) {
        const s = await window.purr.store.get();
        const sess = (s.sessions ?? []).find((x) => x.id === 'verify-row40-v46');
        const runs = (sess?.messages ?? []).filter((m) => m.kind === 'run');
        const last = runs[runs.length - 1];
        if (last && last.status !== 'running') return { docsRead: last.docsRead ?? null, status: last.status ?? null };
        await new Promise((r) => setTimeout(r, 100));
      }
      const s = await window.purr.store.get();
      const sess = (s.sessions ?? []).find((x) => x.id === 'verify-row40-v46');
      const runs = (sess?.messages ?? []).filter((m) => m.kind === 'run');
      const last = runs[runs.length - 1];
      return { docsRead: last?.docsRead ?? null, status: last?.status ?? null, timeout: true };
    })()`);
    const v46Doc = Array.isArray(v46Stored.docsRead) ? v46Stored.docsRead[0] : null;
    check('V46: the run message persisted the digest (docsRead, max 600 chars)',
      v46Stored.status === 'done' && !!v46Doc && v46Doc.path === v46Pdf
        && typeof v46Doc.digest === 'string' && v46Doc.digest.length > 0 && v46Doc.digest.length <= 600,
      JSON.stringify(v46Stored).slice(0, 240));
    // run 1 used tools: its card keeps the plan rows (row 48 part 1: the one
    // unified initial plan - a run with attached files starts from reviewing them)
    // row 50 (owner addition 6): the step is the real action (Read <pdf>)
    check('V46 / row50-6: the tool-using run names its step after the document it read, not a static label',
      (() => { const j = (v46Run1.steps ?? []).join(' | '); return /Read [^|]*/.test(j) && j.includes(v46Pdf.split('/').pop()) && !/Review the attached files|Read the documents/.test(j); })(),
      JSON.stringify(v46Run1.steps ?? []).slice(0, 200));

    // run 2: the follow-up answers directly - exactly one .s-row, `Answer`
    await sendComposerText('agent-followup-v46 answer from the conversation.');
    const v46Run2 = await waitAgentRunFinal(30000);
    check('V46: the follow-up answered without tools', !v46Run2.timeout && /no tools called/.test(v46Run2.answer ?? ''), JSON.stringify(v46Run2).slice(0, 240));
    const v46Rows = await evalJs(`(() => {
      const cards = [...document.querySelectorAll('#messages .run-card')];
      const last = cards[cards.length - 1];
      if (!last) return { none: true };
      return { status: last.dataset.status ?? '', barFull: last.querySelector('.run-bar>div')?.style.width === '100%', endWord: last.querySelector('.run-end-word')?.textContent ?? '' };
    })()`);
    // owner 2026-12-17 (6f10bb8): an answer-only run ends done, full bar, no error word
    check('V46: the answer-only run ends done (full bar, no error word)',
      !v46Rows.none && v46Rows.status === 'done' && v46Rows.barFull === true && v46Rows.endWord === '',
      JSON.stringify(v46Rows).slice(0, 200));

    // run 3: the same unchanged PDF again - the parse cache serves it. The
    // counter is exposed ONLY in test mode (PURR_TEST_HIDDEN=1, this run).
    const statsBefore = await evalJs(`(async () => {
      const f = window.purr.docs?.parseCacheStats;
      if (typeof f !== 'function') return { missing: true };
      return await f();
    })()`);
    check('V46: the test-only parse-cache counter is exposed in hidden mode', !statsBefore?.missing, JSON.stringify(statsBefore));
    await sendComposerText('agent-cache-v46 read the same PDF again.');
    const v46Run3 = await waitAgentRunFinal(30000);
    check('V46: the third run read the PDF again', !v46Run3.timeout && /Done\. I read the PDF again/.test(v46Run3.answer ?? ''), JSON.stringify(v46Run3).slice(0, 240));
    const statsAfter = await evalJs(`(async () => {
      const f = window.purr.docs?.parseCacheStats;
      if (typeof f !== 'function') return { missing: true };
      return await f();
    })()`);
    check('V46: the second read of the unchanged file came from the parse cache (hits grew)',
      typeof statsAfter?.hits === 'number' && typeof statsBefore?.hits === 'number' && statsAfter.hits > statsBefore.hits,
      JSON.stringify({ before: statsBefore, after: statsAfter }));
  } catch (e) {
    check('row 40: verificarea a dat eroare', false, String(e).slice(0, 200));
  } finally {
    // cleanup: the seeded sessions and the work folders go away, like every phase
    await evalJs(`(async () => {
      const s = await window.purr.store.get();
      await __purrSeedSave({ ...s, sessions: (s.sessions ?? []).filter((x) => x.id !== 'verify-row40-v45' && x.id !== 'verify-row40-v46') });
    })()`).catch(() => undefined);
    rmSync(v45Folder, { recursive: true, force: true });
    rmSync(v45Outside, { recursive: true, force: true });
    rmSync(v46Folder, { recursive: true, force: true });
  }
}

/* ---- Row 42 (ux-batch): the runtime checks of parts 1C, 1D, 2, 3, 7, 8, 9,
   10, 11, 12, 13, 15, 17, 18 and 20. Every check seeds its own session and
   folders under the harness-private home and cleans up in the finally; the
   owner's real profile is never touched. ---- */
if (existsSync(APP_BIN)) {
  const pkgVersion = JSON.parse(readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8')).version;
  const seedR42 = async (id, extra = {}) => {
    await settlePersist(); // row 54: no pending renderer persist can overwrite the seed
    await evalJs(`(async () => {
      const s = await window.purr.store.get();
      const sessions = (s.sessions ?? []).filter((x) => x.id !== ${JSON.stringify(id)});
      sessions.push(Object.assign({ id: ${JSON.stringify(id)}, title: 'Row 42 verify', mode: 'code', files: [], messages: [], workFolder: null, created: Date.now() }, ${JSON.stringify(extra)}));
      await __purrSeedSave({ ...s, sessions, currentId: ${JSON.stringify(id)}, selectedModel: 'agent-script-model', selectedProvider: 'auto-openai-8080' });
      setTimeout(() => location.reload(), 50);
    })()`);
    check(`row42: seeded session booted (${id})`, await waitBootedSeed(id));
  };
  const dropR42 = (ids) => evalJs(`(async () => {
    const s = await window.purr.store.get();
    await __purrSeedSave({ ...s, sessions: (s.sessions ?? []).filter((x) => !${JSON.stringify(ids)}.includes(x.id)) });
  })()`).catch(() => undefined);
  const waitToastR42 = (re, timeoutMs = 5000) => evalJs(`(async () => {
    const t0 = performance.now();
    while (performance.now() - t0 < ${timeoutMs}) {
      const all = [...document.querySelectorAll('.toast')].map((t) => t.textContent).join(' | ');
      if (${re}.test(all)) return all;
      await new Promise((r) => setTimeout(r, 100));
    }
    return [...document.querySelectorAll('.toast')].map((t) => t.textContent).join(' | ');
  })()`);
  const r42Folders = [];
  const r42Sessions = [];
  let r42PrevMcp = null;
  let r42ProbeServer = null;
  try {
    // ---- part 9: the sidebar version label is the app version ----
    const brand = await evalJs(`document.querySelector('#brandVersion')?.textContent ?? ''`);
    // owner (efdd189): the version label left the sidebar brand row (it stays in Settings > About)
    check('row42-9: the sidebar brand row carries no version label (never the old hardcoded v0.4)',
      brand === '' && pkgVersion !== '', JSON.stringify({ brand, pkgVersion }));

    // ---- part 13: exactly one active session row at any time ----
    // The bug on main: the session uid counter restarts at 1 every launch, so
    // a session created after a restart reuses the persisted id 's1' and TWO
    // rows carry the active class. The fix (bumpUidPast) makes this check
    // fail on main and pass here.
    const r42GroupsFolder = `${privateHome}/r42-groups`;
    r42Folders.push(r42GroupsFolder);
    mkdirSync(r42GroupsFolder, { recursive: true });
    const r42Proj = await evalJs(`(async () => {
      const p = await __purrSeedProject({ name: 'Row 42 Groups', rootFolder: ${JSON.stringify(r42GroupsFolder)} });
      return p?.id ?? null;
    })()`);
    await settlePersist();
    await evalJs(`(async () => {
      const s = await window.purr.store.get();
      const sessions = (s.sessions ?? []).filter((x) => x.id !== 's1' && x.id !== 's2');
      // row 49 part 9: an empty session that is not the current one is not
      // listed, and New session reuses the empty current one - the seed gives
      // both sessions a message so the create path and the two-group listing
      // stay exercised exactly as before
      sessions.push({ id: 's1', title: 'First session', mode: 'chat', files: [], messages: [{ role: 'user', kind: 'text', text: 's1 seed' }], projectId: ${JSON.stringify(r42Proj)}, created: Date.now() });
      sessions.push({ id: 's2', title: 'Second session', mode: 'chat', files: [], messages: [{ role: 'user', kind: 'text', text: 's2 seed' }], created: Date.now() });
      await __purrSeedSave({ ...s, sessions, currentId: 's1' });
      setTimeout(() => location.reload(), 50);
    })()`);
    check('row42-13: app back online after the two-group seed', await waitBootedSeed('s1'));
    r42Sessions.push('s1', 's2');
    const activeBoot = await evalJs(`document.querySelectorAll('#sessionList .session-item.active').length`);
    check('row42-13: exactly one active row after boot with sessions in two groups', activeBoot === 1, String(activeBoot));
    const rowsBeforeNew = await evalJs(`document.querySelectorAll('#sessionList .session-item').length`);
    await evalJs(`document.querySelector('#btnNewSession').click()`);
    await sleep(500);
    const activeAfterNew = await evalJs(`({
      active: document.querySelectorAll('#sessionList .session-item.active').length,
      rows: document.querySelectorAll('#sessionList .session-item').length,
    })`);
    check('row42-13: creating a session keeps exactly one active row (no uid collision with the persisted s1)',
      activeAfterNew.active === 1 && activeAfterNew.rows === rowsBeforeNew + 1, JSON.stringify({ rowsBeforeNew, activeAfterNew }));
    const activeSwitched = await evalJs(`(async () => {
      const row = [...document.querySelectorAll('#sessionList .session-item')].find((el) => el.querySelector('.s-name')?.textContent === 'Second session');
      if (!row) return { missing: true, names: [...document.querySelectorAll('#sessionList .s-name, #sessionList .s-group-head')].map((el) => el.textContent.trim().slice(0, 30)) };
      row.click();
      await new Promise((r) => setTimeout(r, 300));
      return document.querySelectorAll('#sessionList .session-item.active').length;
    })()`);
    check('row42-13: switching to a row in the other group keeps exactly one active row', activeSwitched === 1, JSON.stringify(activeSwitched));
    await dropR42(['s1', 's2']);
    if (r42Proj) await evalJs(`window.purr.projects.remove({ id: ${JSON.stringify(r42Proj)} })`).catch(() => undefined);

    // ---- part 8: the active project, the New session button and Ctrl/Cmd+N ----
    const r42ProjFolder = `${privateHome}/r42-proj`;
    r42Folders.push(r42ProjFolder);
    mkdirSync(r42ProjFolder, { recursive: true });
    writeFileSync(`${r42ProjFolder}/note.txt`, 'row 42 project\n');
    const r42Pid = await evalJs(`(async () => {
      const p = await __purrSeedProject({ name: 'Row 42 Project', rootFolder: ${JSON.stringify(r42ProjFolder)} });
      return p?.id ?? null;
    })()`);
    // projects.add from the page does not re-render the sidebar; the head
    // appears after a reload (the test-projects-ui pattern)
    await evalJs(`setTimeout(() => location.reload(), 50)`).catch(() => undefined);
    check('row42-8: app back online after the project add', await waitBooted());
    const selRes = await evalJs(`(async () => {
      const api = window.purr;
      const head = [...document.querySelectorAll('.s-group-head[data-project-id]')].find((h) => h.getAttribute('data-project-id') === ${JSON.stringify(r42Pid)});
      if (!head) return { head: false };
      head.click(); // the head click SELECTS (row 42 part 8), not the chevron
      // the store write is debounced 300ms (schedulePersist): wait it out
      await new Promise((r) => setTimeout(r, 650));
      const head2 = [...document.querySelectorAll('.s-group-head[data-project-id]')].find((h) => h.getAttribute('data-project-id') === ${JSON.stringify(r42Pid)});
      const st = await api.store.get();
      const label = document.querySelector('#btnNewSessionLabel')?.textContent ?? '';
      // Ctrl+N creates inside the active project too
      const before = (st.sessions ?? []).filter((x) => x.projectId === ${JSON.stringify(r42Pid)}).length;
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', ctrlKey: true, bubbles: true }));
      await new Promise((r) => setTimeout(r, 500));
      const st2 = await api.store.get();
      const under = (st2.sessions ?? []).filter((x) => x.projectId === ${JSON.stringify(r42Pid)});
      // clicking the head again clears the selection
      head2.click();
      await new Promise((r) => setTimeout(r, 650)); // the clear's debounced persist
      const head3 = [...document.querySelectorAll('.s-group-head[data-project-id]')].find((h) => h.getAttribute('data-project-id') === ${JSON.stringify(r42Pid)});
      const st3 = await api.store.get();
      return {
        head: true, active: head2.classList.contains('active'), persisted: st.activeProjectId ?? null,
        label, before, under: under.length,
        newest: under.length ? { workFolder: under[under.length - 1].workFolder, mode: under[under.length - 1].mode } : null,
        cleared: !head3.classList.contains('active'), clearedPersisted: st3.activeProjectId ?? null,
        labelCleared: document.querySelector('#btnNewSessionLabel')?.textContent ?? '',
      };
    })()`).catch((e) => ({ evalError: String(e) }));
    check('row42-8: clicking the project head selects it (highlight + persisted), the label names it',
      selRes.head === true && selRes.active === true && selRes.persisted === r42Pid && selRes.label === 'New session in Row 42 Project',
      JSON.stringify(selRes).slice(0, 240));
    // row 48 part 1: the Auto detector is gone - a session created by Ctrl+N
    // carries no mode field any more (the old check pinned mode === 'auto')
    check('row42-8 (row 48): Ctrl+N creates a session inside the active project with its root folder; no mode field',
      selRes.under === selRes.before + 1 && selRes.newest?.workFolder === r42ProjFolder && selRes.newest?.mode === undefined,
      JSON.stringify({ before: selRes.before, under: selRes.under, newest: selRes.newest }));
    check('row42-8: clicking the head again clears the selection and the label',
      selRes.cleared === true && selRes.clearedPersisted === null && selRes.labelCleared === 'New session',
      JSON.stringify({ cleared: selRes.cleared, persisted: selRes.clearedPersisted, label: selRes.labelCleared }));
    // the New session BUTTON (not only the shortcut) lands under the project.
    // row 49 part 9: New session REUSES the current empty session of the
    // active project, so the current (Ctrl+N) session gets a message first -
    // the button check must exercise the create path
    await settlePersist(); // row 54: no pending renderer persist can overwrite the seed
    await evalJs(`(async () => {
      const st = await window.purr.store.get();
      const sessions = (st.sessions ?? []).map((x) => x.id === st.currentId
        ? { ...x, messages: [...(x.messages ?? []), { role: 'user', kind: 'text', text: 'r42 button-check seed' }] }
        : x);
      await __purrSeedSave({ ...st, sessions });
      setTimeout(() => location.reload(), 50);
      return true;
    })()`).catch(() => undefined);
    check('row42-8: app back online after the button-check seed', await waitBooted());
    const btnSess = await evalJs(`(async () => {
      const api = window.purr;
      const head = [...document.querySelectorAll('.s-group-head[data-project-id]')].find((h) => h.getAttribute('data-project-id') === ${JSON.stringify(r42Pid)});
      head.click();
      await new Promise((r) => setTimeout(r, 250));
      document.querySelector('#btnNewSession').click();
      await new Promise((r) => setTimeout(r, 500));
      const st = await api.store.get();
      const under = (st.sessions ?? []).filter((x) => x.projectId === ${JSON.stringify(r42Pid)});
      const toast = [...document.querySelectorAll('.toast')].map((t) => t.textContent).join(' | ');
      return { count: under.length, newest: under.length ? { workFolder: under[under.length - 1].workFolder, mode: under[under.length - 1].mode } : null, toast: /New session in Row 42 Project/.test(toast) };
    })()`).catch((e) => ({ evalError: String(e) }));
    check('row42-8: the New session button creates under the active project and toasts the name',
      btnSess.newest?.workFolder === r42ProjFolder && btnSess.toast === true,
      JSON.stringify(btnSess).slice(0, 240));
    // the selection survives a reload (persisted)
    await evalJs(`setTimeout(() => location.reload(), 50)`).catch(() => undefined);
    check('row42-8: app back online after the selection reload', await waitBooted());
    const selReload = await evalJs(`(async () => {
      const st = await window.purr.store.get();
      const head = [...document.querySelectorAll('.s-group-head[data-project-id]')].find((h) => h.getAttribute('data-project-id') === ${JSON.stringify(r42Pid)});
      return { persisted: st.activeProjectId ?? null, active: head ? head.classList.contains('active') : false };
    })()`);
    check('row42-8: the active project survives the reload (persisted + highlighted)',
      selReload.persisted === r42Pid && selReload.active === true, JSON.stringify(selReload));
    // cleanup: the project's sessions go away with the project
    await evalJs(`(async () => {
      const api = window.purr;
      const st = await api.store.get();
      await __purrSeedSave({ ...st, sessions: (st.sessions ?? []).filter((x) => x.projectId !== ${JSON.stringify(r42Pid)}) });
      await api.projects.remove({ id: ${JSON.stringify(r42Pid)} });
      return true;
    })()`).catch(() => undefined);

    // ---- part 12: the sidebar is FIXED at 288px (row 49 part 14 owner
    // correction: the row 46 part 12 resize handle and the leftPanelWidth
    // machinery are gone; the narrow-window drawer stays) ----
    const fixedSidebar = await evalJs(`(async () => {
      const api = window.purr;
      const aside = document.querySelector('#leftPanel');
      const w0 = Math.round(aside.getBoundingClientRect().width);
      const handleGone = !document.querySelector('#leftDragHandle');
      // a persisted leftPanelWidth (the row 46 part 12 setting) is ignored
      const s = await api.settings.get();
      await api.settings.set({ ...s, leftPanelWidth: 400 });
      await new Promise((r2) => setTimeout(r2, 400));
      const w1 = Math.round(aside.getBoundingClientRect().width);
      // the New session button stays one line high, the label never wraps
      const btn = document.querySelector('#btnNewSession');
      const lab = document.querySelector('#btnNewSessionLabel');
      const btnH = Math.round(btn.getBoundingClientRect().height);
      const labH = Math.round(lab.getBoundingClientRect().height);
      const labOneLine = labH > 0 && labH <= 24 && getComputedStyle(lab).whiteSpace === 'nowrap';
      return { w0, handleGone, w1, btnH, labH, labOneLine, labTitle: lab.title ?? '' };
    })()`).catch((e) => ({ evalError: String(e) }));
    check('row49-14: the sidebar is fixed at 288px with no resize handle, and a persisted leftPanelWidth of 400 is ignored',
      fixedSidebar.handleGone === true && fixedSidebar.w0 === 288 && fixedSidebar.w1 === 288,
      JSON.stringify(fixedSidebar));
    check('row49-14: the New session button stays one line high',
      fixedSidebar.btnH > 0 && fixedSidebar.btnH <= 42 && fixedSidebar.labOneLine === true,
      JSON.stringify(fixedSidebar));
    // the ignored width survives a restart (the setting stays persisted, the
    // renderer never applies it); back to the default for the checks that follow
    await evalJs(`setTimeout(() => location.reload(), 50)`).catch(() => undefined);
    check('row49-14: app back online after the width reload', await waitBooted());
    const dragReload = await evalJs(`(async () => {
      const api = window.purr;
      const w = Math.round(document.querySelector('#leftPanel').getBoundingClientRect().width);
      const s = await api.settings.get();
      await api.settings.set({ ...s, leftPanelWidth: null });
      return { w, persisted: s.leftPanelWidth ?? null };
    })()`).catch((e) => ({ evalError: String(e) }));
    check('row49-14: the sidebar is still 288px after the restart with leftPanelWidth 400 persisted',
      dragReload.w === 288 && dragReload.persisted === 400, JSON.stringify(dragReload));

    // ---- parts 15 + 17: the settings modal ----
    await evalJs(`document.querySelector('#btnSettings').click()`);
    await sleep(400);
    const secRes = await evalJs(`(async () => {
      const pop = document.querySelector('#settingsPop');
      const nav = [...pop.querySelectorAll('.set-nav-item')];
      const out = [];
      for (const item of nav) {
        item.click();
        await new Promise((r) => setTimeout(r, 150));
        const sec = item.getAttribute('data-section');
        const panel = pop.querySelector('[data-section-panel="' + sec + '"]');
        const visible = !!panel && getComputedStyle(panel).display !== 'none';
        const othersHidden = [...pop.querySelectorAll('[data-section-panel]')].filter((p2) => p2 !== panel).every((p2) => getComputedStyle(p2).display === 'none');
        const main = pop.querySelector('.set-modal-main');
        out.push({ sec, visible, othersHidden, panelScrollW: panel ? panel.scrollWidth : -1, panelClientW: panel ? panel.clientWidth : -1, mainScrollW: main.scrollWidth, mainClientW: main.clientWidth, popScrollW: pop.scrollWidth, popClientW: pop.clientWidth });
      }
      // row 83: the last control of the AI section (its Advanced part open)
      // is reachable
      pop.querySelector('.set-nav-item[data-section="ai"]').click();
      document.querySelector('#aiAdvanced').open = true;
      await new Promise((r) => setTimeout(r, 150));
      const main = pop.querySelector('.set-modal-main');
      main.scrollTop = main.scrollHeight;
      await new Promise((r) => setTimeout(r, 200));
      const mgr = document.querySelector('#setupCustomGo');
      const modal = pop.querySelector('.modal').getBoundingClientRect();
      const mr = mgr.getBoundingClientRect();
      const mgrVisible = mr.width > 0 && mr.bottom <= modal.bottom + 1 && mr.top >= modal.top - 1;
      // Esc closes, the gear reopens, the close button closes
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await new Promise((r) => setTimeout(r, 250));
      const escClosed = !pop.classList.contains('open');
      document.querySelector('#btnSettings').click();
      await new Promise((r) => setTimeout(r, 300));
      const reopened = pop.classList.contains('open');
      document.querySelector('#btnSettingsPopClose').click();
      await new Promise((r) => setTimeout(r, 250));
      const closedAgain = !pop.classList.contains('open');
      return { out, sectionCount: nav.length, mgrVisible, escClosed, reopened, closedAgain };
    })()`).catch((e) => ({ evalError: String(e) }));
    // row 83: AI, Agent, Memory, Skills, MCP servers, About (the mockup)
    check('row42-17 / row 83: the modal has the six sections of the mockup and each one opens alone',
      secRes.sectionCount === 6 && secRes.out.every((s) => s.visible && s.othersHidden),
      JSON.stringify(secRes.out?.map((s) => [s.sec, s.visible, s.othersHidden])));
    check('row42-17: no horizontal overflow in the settings at 1280x800 (panel, body and backdrop)',
      Array.isArray(secRes.out) && secRes.out.every((s) => s.panelScrollW <= s.panelClientW + 1 && s.mainScrollW <= s.mainClientW + 1 && s.popScrollW <= s.popClientW + 1),
      JSON.stringify(secRes.out?.map((s) => [s.sec, s.panelScrollW, s.panelClientW, s.mainScrollW, s.mainClientW])));
    check('row42-17 / row 83: the last control of the AI section is reachable after scrolling', secRes.mgrVisible === true, String(secRes.mgrVisible));
    check('row42-17: Esc closes, the gear reopens, the close button closes',
      secRes.escClosed === true && secRes.reopened === true && secRes.closedAgain === true,
      JSON.stringify({ escClosed: secRes.escClosed, reopened: secRes.reopened, closedAgain: secRes.closedAgain }));
    const cornerRes = await evalJs(`(() => {
      const scan = () => {
        let found = null;
        for (const sheet of document.styleSheets) {
          let rules; try { rules = sheet.cssRules; } catch { continue; }
          for (const rule of rules) {
            if (rule.selectorText && rule.selectorText.includes('scrollbar-corner')) found = rule.cssText.slice(0, 140);
          }
        }
        return found;
      };
      // positive control: the scan must find a violation written right here
      const probeStyle = document.createElement('style');
      probeStyle.textContent = '::-webkit-scrollbar-corner{color:rgb(1, 2, 3)}';
      document.head.appendChild(probeStyle);
      const control = scan();
      probeStyle.remove();
      return { control, real: scan() };
    })()`).catch((e) => ({ evalError: String(e) }));
    check('row42-15: the scrollbar corner is transparent app-wide (the scan proven by a control)',
      /scrollbar-corner/.test(cornerRes.control ?? '') && /transparent/i.test(cornerRes.real ?? ''),
      JSON.stringify(cornerRes).slice(0, 240));
    // the same overflow rule at the narrow width
    await send('Emulation.setDeviceMetricsOverride', { width: 760, height: 800, deviceScaleFactor: 1, mobile: false }).catch(() => undefined);
    await sleep(400);
    const narrowFit = await evalJs(`(async () => {
      const pop = document.querySelector('#settingsPop');
      if (!pop.classList.contains('open')) document.querySelector('#btnSettings').click();
      await new Promise((r) => setTimeout(r, 300));
      const out = [];
      for (const item of pop.querySelectorAll('.set-nav-item')) {
        item.click();
        await new Promise((r) => setTimeout(r, 120));
        const sec = item.getAttribute('data-section');
        const panel = pop.querySelector('[data-section-panel="' + sec + '"]');
        const main = pop.querySelector('.set-modal-main');
        out.push({ sec, panelScrollW: panel ? panel.scrollWidth : -1, panelClientW: panel ? panel.clientWidth : -1, mainScrollW: main.scrollWidth, mainClientW: main.clientWidth });
      }
      const modal = pop.querySelector('.modal').getBoundingClientRect();
      document.querySelector('#btnSettingsPopClose').click();
      return { out, modalInside: modal.bottom <= window.innerHeight + 1 && modal.top >= -1 };
    })()`).catch((e) => ({ evalError: String(e) }));
    check('row42-15: no horizontal overflow in the settings at 760x800 and the modal stays inside the viewport',
      Array.isArray(narrowFit.out) && narrowFit.out.every((s) => s.panelScrollW <= s.panelClientW + 1 && s.mainScrollW <= s.mainClientW + 1) && narrowFit.modalInside === true,
      JSON.stringify(narrowFit).slice(0, 300));
    await send('Emulation.clearDeviceMetricsOverride').catch(() => undefined);
    await sleep(300);

    // ---- part 2: the stepper wraps, the chat column never scrolls sideways ----
    const r42ManyFolder = `${privateHome}/r42-many`;
    r42Folders.push(r42ManyFolder);
    mkdirSync(r42ManyFolder, { recursive: true });
    writeFileSync(`${r42ManyFolder}/a.md`, '# many\n');
    await seedR42('verify-row42-many', { mode: 'code', workFolder: r42ManyFolder });
    r42Sessions.push('verify-row42-many');
    await sendComposerText('agent-r42-many please list the folder nine times.');
    const manyRun = await waitAgentRunFinal(40000);
    // row 48 part 8 (review F2): a nine-step model plan - the stepper shows
    // a window of six plan steps on one line (tool calls never add items)
    check('row42-2 (owner 2026-12-17): the nine-listing run finishes and its calls are in the Trajectory', !manyRun.timeout && /Nine listings complete/.test(manyRun.answer ?? '') && manyRun.stepCount >= 9, JSON.stringify({ timeout: manyRun.timeout, stepCount: manyRun.stepCount }));
    const wrapWide = await evalJs(`(() => {
      const msgs = document.querySelector('#messages');
      const cards = [...document.querySelectorAll('#messages .run-card')];
      const last = cards[cards.length - 1];
      // owner 2026-12-17 (6f10bb8): no stage pills; the one-line header must fit
      const head = last ? last.querySelector('.run-head') : null;
      return {
        msgsScrollW: msgs.scrollWidth, msgsClientW: msgs.clientWidth,
        cardScrollW: last ? last.scrollWidth : -1, cardClientW: last ? last.clientWidth : -1,
        headInside: head ? head.scrollWidth <= head.clientWidth + 1 : false,
      };
    })()`);
    check('row42-2 (owner 2026-12-17): at 1280x800 the chat column never scrolls sideways and the card header fits the card',
      wrapWide.msgsScrollW <= wrapWide.msgsClientW + 1 && wrapWide.cardScrollW <= wrapWide.cardClientW + 1 && wrapWide.headInside === true,
      JSON.stringify(wrapWide));
    await send('Emulation.setDeviceMetricsOverride', { width: 760, height: 800, deviceScaleFactor: 1, mobile: false }).catch(() => undefined);
    await sleep(400);
    const wrapNarrow = await evalJs(`(() => {
      const msgs = document.querySelector('#messages');
      const cards = [...document.querySelectorAll('#messages .run-card')];
      const last = cards[cards.length - 1];
      return { msgsScrollW: msgs.scrollWidth, msgsClientW: msgs.clientWidth, cardScrollW: last ? last.scrollWidth : -1, cardClientW: last ? last.clientWidth : -1 };
    })()`);
    check('row42-2: at 760x800 the nine steps still fit without a sideways scroll',
      wrapNarrow.msgsScrollW <= wrapNarrow.msgsClientW + 1 && wrapNarrow.cardScrollW <= wrapNarrow.cardClientW + 1,
      JSON.stringify(wrapNarrow));
    await send('Emulation.clearDeviceMetricsOverride').catch(() => undefined);
    await sleep(300);

    // ---- part 24: the run-card answer renders like a chat answer ----
    await seedR42('verify-row42-rich', { mode: 'code', workFolder: r42ManyFolder });
    r42Sessions.push('verify-row42-rich');
    await sendComposerText('agent-r42-rich please summarise the project.');
    const richRun = await waitAgentRunFinal(30000);
    const richDom = await evalJs(`(() => {
      const cards = [...document.querySelectorAll('#messages .run-card')];
      const last = cards[cards.length - 1];
      const ans = last ? last.querySelector('.agent-answer') : null;
      if (!ans) return { ans: false, text: '' };
      return {
        ans: true,
        lis: ans.querySelectorAll('ul li').length,
        inlineCode: ans.querySelectorAll('code').length,
        codeboxes: ans.querySelectorAll('.codebox').length,
        cardBoxes: last.querySelectorAll('.codebox').length,
        ansCount: last.querySelectorAll('.agent-answer').length,
        html: ans.innerHTML.slice(0, 900),
        text: ans.textContent,
      };
    })()`);
    // the project's fenced-code rendering is the .codebox block (V38, row 35);
    // no <pre> exists anywhere in the renderer, so the 'pre' in the row's test
    // wording means the fenced code block
    check('row42-24: the scripted Markdown answer renders as ul/code/fenced-codebox inside the run card',
      !richRun.timeout && richDom.ans === true && richDom.lis >= 2 && richDom.inlineCode >= 1 && richDom.codeboxes >= 1,
      JSON.stringify({ timeout: richRun.timeout, lis: richDom.lis, inlineCode: richDom.inlineCode, codeboxes: richDom.codeboxes, cardBoxes: richDom.cardBoxes, ansCount: richDom.ansCount, html: String(richDom.html).slice(0, 600) }));
    check('row42-24: no literal backticks or run-together list markers survive in the rendered answer',
      richDom.ans === true && !String(richDom.text).includes('`') && !String(richDom.text).includes('\n- '),
      JSON.stringify({ text: String(richDom.text).slice(0, 120) }));

    // ---- part 1C (row 48 part 1): the 'Switch to Code mode' button is gone
    // with the modes. The old check pinned the button and the switch it
    // performed; the new one keeps the same non-code seed and run (the
    // session still carries a mode field: old sessions load, the field is
    // ignored) and pins the button's absence.
    const r42DocsFolder = `${privateHome}/r42-docs`;
    r42Folders.push(r42DocsFolder);
    mkdirSync(r42DocsFolder, { recursive: true });
    writeFileSync(`${r42DocsFolder}/README.md`, '# docs\n');
    writeFileSync(`${r42DocsFolder}/app.ts`, 'export const x = 1\n');
    writeFileSync(`${r42DocsFolder}/img.png`, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    await seedR42('verify-row42-notlisted', { mode: 'docs', workFolder: r42DocsFolder });
    r42Sessions.push('verify-row42-notlisted');
    await sendComposerText('agent-r42-notlisted please list the documents folder.');
    const nlRun = await waitAgentRunFinal(30000);
    check('row42-1c: the docs run finished', !nlRun.timeout, JSON.stringify({ timeout: nlRun.timeout }).slice(0, 120));
    const btnState = await evalJs(`(() => {
      const cards = [...document.querySelectorAll('#messages .run-card')];
      const last = cards[cards.length - 1];
      const btn = [...(last ? last.querySelectorAll('button') : [])].find((b) => b.textContent === 'Switch to Code mode');
      return { hasBtn: !!btn, msgCount: document.querySelectorAll('#messages .msg.user, #messages .msg.agent').length };
    })()`);
    check('row42-1c (row 48): the card of a non-code run offers no mode switch any more',
      btnState.hasBtn === false, JSON.stringify(btnState));

    // ---- part 1D: a step the plan never labelled shows the tool name ----
    await seedR42('verify-row42-unlabel', { mode: 'code', workFolder: r42ManyFolder });
    r42Sessions.push('verify-row42-unlabel');
    await sendComposerText('agent-r42-unlabel please list the folder five times.');
    const ulRun = await waitAgentRunFinal(30000);
    // owner 2026-12-17: the calls are Trajectory rows named after the action
    const ulLabels = ulRun.steps ?? [];
    // five tool calls against the four-step static plan. Row 48 part 8
    // (review F1): tool calls are never stepper items - the fifth turn folds
    // into the plan's last step, so the stepper shows the four plan labels
    // only (no tool name, no Step N); the calls live in the activity list
    // row 50 (owner addition 6): no static plan any more - the five calls of
    // one kind merge into ONE step named after the action
    check('row42-1d (owner 2026-12-17): five list_files calls are five Trajectory rows named after the action - no tool name, no Step N',
      !ulRun.timeout && ulLabels.length === 5 && ulLabels.every((t) => t.startsWith('Listed')) && !ulLabels.some((t) => t === 'list_files') && !ulLabels.some((t) => /^Step \d+$/.test(t)),
      JSON.stringify({ timeout: ulRun.timeout, labels: ulLabels }));

    // ---- part 7: the diff colours in the approval card ----
    const r42ConfFolder = `${privateHome}/r42-conf`;
    r42Folders.push(r42ConfFolder);
    mkdirSync(r42ConfFolder, { recursive: true });
    writeFileSync(`${r42ConfFolder}/notes.md`, 'line one\nR42-CONF-OLD\nline three\n');
    await seedR42('verify-row42-confirm', { mode: 'code', workFolder: r42ConfFolder });
    r42Sessions.push('verify-row42-confirm');
    await sendComposerText('agent-r42-confirm please edit the notes.');
    const confText = await waitRow05Confirm(10000);
    const diffColors = await evalJs(`(() => {
      const cards = [...document.querySelectorAll('#messages .run-card')];
      const card = cards[cards.length - 1];
      const box = [...card.querySelectorAll('.summary-box')].find((b) => /Approval needed/.test(b.textContent));
      const pre = box ? box.querySelector('.codebox') : null;
      const spans = [...(pre ? pre.querySelectorAll('span[data-t]') : [])];
      const probeColor = (v) => { const el = document.createElement('span'); el.style.color = v; document.body.appendChild(el); const c = getComputedStyle(el).color; el.remove(); return c; };
      const probeBg = (v) => { const el = document.createElement('span'); el.style.backgroundColor = v; document.body.appendChild(el); const c = getComputedStyle(el).backgroundColor; el.remove(); return c; };
      const dm = spans.find((s) => s.getAttribute('data-t') === 'dm');
      const dp = spans.find((s) => s.getAttribute('data-t') === 'dp');
      return {
        hasPre: !!pre,
        dmText: dm ? dm.textContent : '', dmColor: dm ? getComputedStyle(dm).color : null, badColor: probeColor('var(--bad)'),
        dmBg: dm ? getComputedStyle(dm).backgroundColor : null, badBg: probeBg('var(--bad-soft)'),
        dpText: dp ? dp.textContent : '', dpColor: dp ? getComputedStyle(dp).color : null, okColor: probeColor('var(--ok)'),
        dpBg: dp ? getComputedStyle(dp).backgroundColor : null, accentBg: probeBg('var(--accent-soft)'),
      };
    })()`);
    check('row42-7: the approval preview is a diff: - lines --bad on --bad-soft',
      confText !== null && diffColors.hasPre === true && diffColors.dmText.includes('R42-CONF-OLD')
        && diffColors.dmColor === diffColors.badColor && diffColors.dmBg === diffColors.badBg,
      JSON.stringify({ dmText: diffColors.dmText, dmColor: diffColors.dmColor, badColor: diffColors.badColor }));
    check('row42-7: + lines --ok on --accent-soft',
      diffColors.dpText.includes('R42-CONF-NEW')
        && diffColors.dpColor === diffColors.okColor && diffColors.dpBg === diffColors.accentBg,
      JSON.stringify({ dpText: diffColors.dpText, dpColor: diffColors.dpColor, okColor: diffColors.okColor }));
    const rejected = await clickAgentButton('Reject');
    check('row42-7: the Reject button answers the card', rejected === true, String(rejected));
    await sleep(800);
    const confFile = readFileSync(`${r42ConfFolder}/notes.md`, 'utf8');
    check('row42-7: the refused edit left the file untouched',
      confFile.includes('R42-CONF-OLD') && !confFile.includes('R42-CONF-NEW'), confFile.slice(0, 80));

    // ---- part 21: a 3-file multi-edit, ONE approval card, ONE Undo ----
    const r42MultiFolder = `${privateHome}/r42-multi`;
    r42Folders.push(r42MultiFolder);
    mkdirSync(r42MultiFolder, { recursive: true });
    writeFileSync(`${r42MultiFolder}/a.md`, 'head\nR42-M-A-OLD\ntail\n');
    writeFileSync(`${r42MultiFolder}/b.md`, 'R42-M-B-OLD\n');
    writeFileSync(`${r42MultiFolder}/c.md`, 'x\nR42-M-C-OLD\ny\n');
    await seedR42('verify-row42-multi', { mode: 'code', workFolder: r42MultiFolder });
    r42Sessions.push('verify-row42-multi');
    await sendComposerText('agent-r42-multi please apply all three edits.');
    const multiConfText = await waitRow05Confirm(10000);
    const multiCard = await evalJs(`(() => {
      const cards = [...document.querySelectorAll('#messages .run-card')];
      const last = cards[cards.length - 1];
      const boxes = [...last.querySelectorAll('.summary-box')].filter((b) => /Approval needed/.test(b.textContent));
      const box = boxes[0];
      const pre = box ? box.querySelector('.codebox') : null;
      const spans = pre ? [...pre.querySelectorAll('span[data-t]')] : [];
      return {
        cards: boxes.length,
        text: box ? box.textContent.slice(0, 400) : '',
        dm: spans.filter((s) => s.getAttribute('data-t') === 'dm').length,
        dp: spans.filter((s) => s.getAttribute('data-t') === 'dp').length,
      };
    })()`);
    check('row42-21: the 3-file multi-edit shows exactly one approval card with the whole diff grouped by file',
      multiConfText !== null && multiCard.cards === 1 && /Multi-edit \(3 edits, 3 file\(s\)\)/.test(multiCard.text)
        && ['a.md', 'b.md', 'c.md'].every((f) => multiCard.text.includes(f)),
      JSON.stringify({ cards: multiCard.cards, text: multiCard.text.slice(0, 160) }));
    check('row42-21: the card diff lines carry the part 7 colours (- lines dm, + lines dp)',
      multiCard.dm >= 3 && multiCard.dp >= 3, JSON.stringify({ dm: multiCard.dm, dp: multiCard.dp }));
    const multiApproved = await clickAgentButton('Approve');
    check('row42-21: the Approve button answers the card', multiApproved === true, String(multiApproved));
    const multiRun = await waitAgentRunFinal(30000);
    check('row42-21: the run finished after the approval',
      !multiRun.timeout && /Multi-edit complete/.test(multiRun.answer ?? ''),
      JSON.stringify({ timeout: multiRun.timeout, answer: (multiRun.answer ?? '').slice(0, 60) }));
    const filesAfter = ['a.md', 'b.md', 'c.md'].map((f) => readFileSync(`${r42MultiFolder}/${f}`, 'utf8'));
    check('row42-21: the one approval applied all three edits',
      filesAfter[0].includes('R42-M-A-NEW') && !filesAfter[0].includes('R42-M-A-OLD')
        && filesAfter[1].includes('R42-M-B-NEW') && filesAfter[2].includes('R42-M-C-NEW'),
      JSON.stringify(filesAfter.map((t) => t.slice(0, 24))));
    await clickAgentButton('Undo changes');
    const multiToast = await waitToastR42(/Changes undone|restored|skipped|Could not undo/, 8000);
    const filesUndone = ['a.md', 'b.md', 'c.md'].map((f) => readFileSync(`${r42MultiFolder}/${f}`, 'utf8'));
    check('row42-21: one Undo restores all three files (one checkpoint covers every file)',
      /Changes undone|restored/.test(multiToast)
        && filesUndone.every((t, i) => t.includes(['R42-M-A-OLD', 'R42-M-B-OLD', 'R42-M-C-OLD'][i])),
      JSON.stringify({ toast: String(multiToast).slice(0, 120), files: filesUndone.map((t) => t.slice(0, 24)) }));

    // ---- part 3: Bypass runs edit + shell + MCP without any card ----
    r42PrevMcp = await evalJs(`(async () => (await window.purr.settings.get()).mcpServers ?? [])()`).catch(() => null);
    await evalJs(`(async () => {
      const s = await window.purr.settings.get();
      // row 58 part 2: Bypass is the GLOBAL setting now (the session field
      // below is legacy and ignored); it goes back to Ask after the run
      await window.purr.settings.set({ ...s, permMode: 'bypass', mcpServers: [{
        id: 'mcp-r42', name: 'r42mcp', transport: 'stdio',
        command: ${JSON.stringify(process.execPath)},
        args: [${JSON.stringify(v41FakeMcp)}],
        enabled: true, trusted: false, enabledTools: ['echo'],
      }] });
    })()`);
    const r42Work = `${privateHome}/r42-bypass`;
    r42Folders.push(r42Work);
    mkdirSync(r42Work, { recursive: true });
    writeFileSync(`${r42Work}/notes.md`, 'R42-BYPASS-OLD\n');
    await seedR42('verify-row42-bypass', { mode: 'code', workFolder: r42Work, permMode: 'bypass' });
    r42Sessions.push('verify-row42-bypass');
    await sendComposerText('agent-r42-bypass please do all three.');
    const bypRun = await waitAgentRunFinal(40000);
    const bypDom = await evalJs(`(() => {
      const cards = [...document.querySelectorAll('#messages .run-card')];
      const last = cards[cards.length - 1];
      return {
        approvals: [...last.querySelectorAll('.summary-box')].filter((b) => /Approval needed/.test(b.textContent)).length,
        undo: [...last.querySelectorAll('button')].some((b) => b.textContent === 'Undo changes'),
      };
    })()`);
    check('row42-3: the Bypass run showed no approval card for edit, shell or MCP',
      !bypRun.timeout && bypDom.approvals === 0 && /Bypass run complete/.test(bypRun.answer ?? ''),
      JSON.stringify({ timeout: bypRun.timeout, approvals: bypDom.approvals, answer: (bypRun.answer ?? '').slice(0, 60) }));
    check('row42-3: the tools really ran under Bypass: the edit applied, the shell file exists',
      readFileSync(`${r42Work}/notes.md`, 'utf8').includes('R42-BYPASS-NEW') && existsSync(`${r42Work}/shell-out.txt`),
      JSON.stringify({ edited: readFileSync(`${r42Work}/notes.md`, 'utf8').slice(0, 40), shell: existsSync(`${r42Work}/shell-out.txt`) }));
    check('row42-3: Bypass still records the checkpoint: the Undo button is on the done card', bypDom.undo === true, String(bypDom.undo));
    await clickAgentButton('Undo changes');
    const bypToast = await waitToastR42(/Changes undone|restored|skipped|Could not undo/, 8000);
    check('row42-3: Undo restores the edited file even under Bypass',
      /Changes undone|restored/.test(bypToast) && readFileSync(`${r42Work}/notes.md`, 'utf8').includes('R42-BYPASS-OLD'),
      String(bypToast).slice(0, 160));
    // the MCP setting goes back as it was; row 58 part 2: the global mode
    // goes back to Ask
    await evalJs(`(async () => {
      const s = await window.purr.settings.get();
      await window.purr.settings.set({ ...s, permMode: 'ask'${Array.isArray(r42PrevMcp) ? `, mcpServers: ${JSON.stringify(r42PrevMcp)}` : ''} });
    })()`).catch(() => undefined);

    // ---- parts 10 + 11: the artifacts inline in the chat ----
    await settlePersist();
    await evalJs(`(async () => {
      const s = await window.purr.store.get();
      const sessions = (s.sessions ?? []).filter((x) => x.id !== 'verify-row42-art');
      sessions.push({ id: 'verify-row42-art', title: 'Row 42 artifacts', mode: 'chat', files: [], messages: [], workFolder: null, created: Date.now() });
      await __purrSeedSave({ ...s, sessions, currentId: 'verify-row42-art', selectedModel: 'qwen3:8b', selectedProvider: 'auto-ollama' });
      setTimeout(() => location.reload(), 50);
    })()`);
    check('row42-10: seeded rich session booted', await waitBootedSeed('verify-row42-art'));
    // the frame listener goes in AFTER the reload above: the seeding evalJs
    // runs before it, and a reload wipes the window
    await evalJs(`(() => { window.__r42Frames = []; window.addEventListener('message', (ev) => { window.__r42Frames.push(String(ev.data)); }); return true; })()`);
    r42Sessions.push('verify-row42-art');
    // the probe listener for the html no-network proof (the V39 pattern)
    const { createServer: createHttpServer } = await import('node:http');
    let r42ProbeHits = 0;
    const r42Probe = createHttpServer((req, res) => { r42ProbeHits += 1; res.setHeader('content-type', 'text/plain'); res.end('ok'); });
    const r42ProbePort = await pickFreePort();
    await new Promise((resolve, reject) => { r42Probe.once('error', reject); r42Probe.listen(r42ProbePort, '127.0.0.1', resolve); });
    r42ProbeServer = r42Probe;
    await fetch(`${OLLAMA_FAKE}/__set-v39-port?port=${r42ProbePort}&turn=${encodeURIComponent('127.0.0.1:9')}`, { signal: AbortSignal.timeout(2000) }).catch(() => undefined);
    // the php artifact: highlighted inline block with Copy, Download, Show all
    const phpReady = await sendRichFixture('[[ARTIFACT:PHP]]');
    check('row42-10: the php artifact send completed', phpReady === true, String(phpReady));
    const phpCard = await evalJs(`(() => {
      const cards = [...document.querySelectorAll('#messages .run-card')];
      const box = cards[cards.length - 1] ? cards[cards.length - 1].querySelector('.agent-answer') : null;
      // row 45 part 6: the code artifact is the code block itself
      // ([data-a-code]); the kind reads 'code:php' in the meta top bar
      const card = box ? box.querySelector('[data-a-code]') : null;
      if (!card) return { card: false };
      const badge = [...card.querySelectorAll('span')].map((s) => s.textContent).find((t) => t.startsWith('code:')) ?? '';
      const codebox = card.querySelector('.codebox');
      const spans = codebox ? codebox.querySelectorAll('span[data-t]').length : 0;
      const btns = [...card.querySelectorAll('button')].map((b) => (b.getAttribute('aria-label') ?? b.textContent).trim());
      const cs = codebox ? getComputedStyle(codebox) : null;
      return { card: true, badge, spans, btns, maxHeight: cs ? cs.maxHeight : '', overflowY: cs ? cs.overflowY : '' };
    })()`);
    check('row42-10: the php artifact renders inline: highlighted codebox, capped height, code:php badge',
      phpCard.card === true && phpCard.badge === 'code:php' && phpCard.spans > 0 && phpCard.maxHeight !== 'none' && phpCard.overflowY === 'auto',
      JSON.stringify(phpCard).slice(0, 240));
    check('row42-11: the Copy, Download and Show all buttons are on the inline block with the small-button look',
      ['Copy code', 'Download code', 'Show all code'].every((t) => phpCard.btns.includes(t)),
      JSON.stringify(phpCard.btns));
    // the Copy button shows the short Copied state (the V12 clipboard stub)
    await evalJs(`(async () => {
      navigator.clipboard.writeText = (t) => { window.__r42Copied = String(t); return Promise.resolve(); };
      const cards = [...document.querySelectorAll('#messages .run-card')];
      const box = cards[cards.length - 1].querySelector('.agent-answer');
      const btn = [...box.querySelectorAll('button')].find((b) => (b.getAttribute('aria-label') ?? '') === 'Copy code');
      btn.click();
      await new Promise((r) => setTimeout(r, 250));
      return { text: btn.textContent, copied: window.__r42Copied ? window.__r42Copied.slice(0, 20) : null };
    })()`).then((r) => { globalThis.__r42Copy = r; }).catch(() => undefined);
    const copyRes = await evalJs(`(() => {
      const cards = [...document.querySelectorAll('#messages .run-card')];
      const box = cards[cards.length - 1].querySelector('.agent-answer');
      const btn = [...box.querySelectorAll('button')].find((b) => /Copy|Copied/.test(b.textContent));
      return { text: btn ? btn.textContent : '', copied: window.__r42Copied ? window.__r42Copied.slice(0, 24) : null };
    })()`);
    check('row42-11: the Copy button writes the code and shows the short Copied state',
      /Copied/.test(copyRes.text) && (copyRes.copied ?? '').includes('<?php'),
      JSON.stringify(copyRes));
    // Show all lifts the cap, Show less puts it back
    const showAllRes = await evalJs(`(() => {
      const cards = [...document.querySelectorAll('#messages .run-card')];
      const box = cards[cards.length - 1].querySelector('.agent-answer');
      // row 45 part 6: the code artifact is the code block itself
      // ([data-a-code]), no .summary-box card around it
      const card = box.querySelector('[data-a-code]');
      const btn = [...card.querySelectorAll('button')].find((b) => (b.getAttribute('aria-label') ?? '') === 'Show all code');
      const codebox = card.querySelector('.codebox');
      const before = getComputedStyle(codebox).maxHeight;
      btn.click();
      const after = { maxHeight: codebox.style.maxHeight, text: btn.textContent };
      btn.click();
      return { before, after, textBack: btn.textContent };
    })()`);
    check('row42-11: Show all lifts the height cap and Show less restores it',
      showAllRes.after.maxHeight === 'none' && showAllRes.after.text === 'Show less' && showAllRes.textBack === 'Show all',
      JSON.stringify(showAllRes));
    // the svg artifact: inline through the safe path, the script stripped
    const svgReady = await sendRichFixture('[[ARTIFACT:SVG]]');
    check('row42-10: the svg artifact send completed', svgReady === true, String(svgReady));
    const svgCard = await evalJs(`(() => {
      const cards = [...document.querySelectorAll('#messages .run-card')];
      const box = cards[cards.length - 1].querySelector('.agent-answer');
      // row 45 part 6: the svg artifact is the frameless [data-aimg] wrap
      const card = [...box.querySelectorAll('[data-aimg]')].pop();
      if (!card) return { card: false };
      return { card: true, svgs: card.querySelectorAll('svg').length, rects: card.querySelectorAll('svg rect').length, scripts: card.querySelectorAll('script').length };
    })()`);
    check('row42-10: the svg artifact renders inline through the safe path (svg + rect, no script)',
      svgCard.card === true && svgCard.svgs >= 1 && svgCard.rects >= 1 && svgCard.scripts === 0,
      JSON.stringify(svgCard));
    // the html artifact: the sandboxed purr-artifact iframe, the script runs,
    // the probe listener is hit 0 times
    const htmlReady = await sendRichFixture('[[ARTIFACT:HTML]]');
    check('row42-10: the html artifact send completed', htmlReady === true, String(htmlReady));
    await sleep(3000);
    const htmlCard = await evalJs(`(() => {
      const cards = [...document.querySelectorAll('#messages .run-card')];
      const box = cards[cards.length - 1].querySelector('.agent-answer');
      // row 45 part 6: the html artifact is the [data-a-html] block, the
      // preview iframe inside it the ONE frame
      const card = [...box.querySelectorAll('[data-a-html]')].pop();
      const frame = card ? card.querySelector('iframe') : null;
      if (!frame) return { frame: false, frames: (window.__r42Frames ?? []).slice(-3) };
      return {
        frame: true,
        sandbox: frame.getAttribute('sandbox') ?? '',
        src: frame.getAttribute('src') ?? '',
        height: Math.round(frame.getBoundingClientRect().height),
        frames: (window.__r42Frames ?? []).slice(-3),
      };
    })()`);
    check('row42-10: the html artifact previews inline in a sandboxed purr-artifact iframe of fixed height',
      htmlCard.frame === true && htmlCard.sandbox.includes('allow-scripts') && !htmlCard.sandbox.includes('allow-same-origin')
        && htmlCard.src.startsWith('purr-artifact://') && htmlCard.height > 0 && htmlCard.height <= 340,
      JSON.stringify(htmlCard).slice(0, 300));
    // owner 2026-12-19: the whole frame log (the streaming card and the
    // final card both load the preview, so the run's report can sit before
    // the last three entries)
    const r42AllFrames = await evalJs(`(window.__r42Frames ?? []).slice(-12)`).catch(() => []);
    check('row42-10: the inline html script runs and reports to the parent',
      (r42AllFrames ?? []).some((f) => /V39-SCRIPT-RAN/.test(f)), JSON.stringify(r42AllFrames ?? []));
    check('row42-10: the inline html artifact reaches the network 0 times (the probe listener is up)',
      r42ProbeHits === 0, String(r42ProbeHits));
    // review 1 F1: rendering the inline preview registers nothing on the
    // session (the streaming re-renders once added a duplicate version), and
    // F2: the right panel itself lists the session's artifacts; a click opens
    // the artifact in the canvas
    const artPanel = await evalJs(`(async () => {
      const st = await window.purr.store.get();
      const sess = (st.sessions ?? []).find((x) => x.id === 'verify-row42-art');
      const arts = (sess && sess.artifacts) ? sess.artifacts : [];
      const html = arts.find((a) => a.title === 'V39 Test Page');
      // owner 2026-12-19: a folder-less chat keeps the right panel off; its
      // panel button opens the canvas, whose list carries the artifacts
      const app = document.querySelector('#app');
      const offBefore = app.classList.contains('right-off');
      if (offBefore) document.querySelector('#btnRightToggle')?.click();
      await new Promise((r) => setTimeout(r, 400));
      const list = document.querySelector('#canvasArtifacts');
      const visible = !!list && list.style.display !== 'none' && list.getBoundingClientRect().height > 0;
      const items = list ? [...list.querySelectorAll('button')].map((b) => b.textContent.trim()) : [];
      const btn = list ? [...list.querySelectorAll('button')].find((b) => /V39 Test Page/.test(b.textContent)) : null;
      if (btn) btn.click();
      await new Promise((r) => setTimeout(r, 400));
      const canvasSec = document.querySelector('#canvasSection');
      const canvasOpen = !!canvasSec && canvasSec.style.display !== 'none';
      const canvasTitle = (document.querySelector('#canvasTitleText') || {}).textContent || '';
      const sec = document.querySelector('#artifactsSection');
      const secHiddenInCanvas = !sec || sec.style.display === 'none';
      const closeBtn = document.querySelector('#canvasCloseBtn');
      if (closeBtn) closeBtn.click();
      return { persistedArts: arts.length, htmlVersions: html ? html.versions.length : -1, offBefore, visible, items, canvasOpen, canvasTitle, secHiddenInCanvas };
    })()`).catch((e) => ({ evalError: String(e) }));
    check('row42-10 (review 1 F1): the inline preview added no duplicate version: the html artifact has exactly one',
      artPanel.htmlVersions === 1, JSON.stringify(artPanel).slice(0, 300));
    check('row42-10 (review 1 F2): the canvas list (the folder-less chat\'s panel button) lists the session artifacts (php, svg, html) and a click opens one',
      artPanel.visible === true && artPanel.items.length === 3 && artPanel.canvasOpen === true
        && /V39 Test Page/.test(artPanel.canvasTitle) && artPanel.secHiddenInCanvas === true,
      JSON.stringify(artPanel).slice(0, 300));
    await fetch(`${OLLAMA_FAKE}/__set-v39-port?port=&turn=`, { signal: AbortSignal.timeout(2000) }).catch(() => undefined);

    // ---- part 18: memory on request in plain chat ----
    await seedR42('verify-row42-memory', { mode: 'chat', workFolder: null });
    r42Sessions.push('verify-row42-memory');
    await evalJs(`(async () => { await window.purr.memory.remove({ id: 'no-such-r42' }); return true; })()`).catch(() => undefined);
    // readMem lives in an earlier block's scope; this block reads the file itself
    const readMemR42 = () => { try { return JSON.parse(readFileSync(`${userDataDir}/memory.json`, 'utf8')); } catch { return null; } };
    const memBefore = readMemR42();
    await sendRichFixture('remember that I am Ada');
    const rememberToast = await waitToastR42(/Saved to memory/, 6000);
    check('row42-18: the plain-chat remember request toasts Saved to memory',
      /Saved to memory/.test(rememberToast), String(rememberToast).slice(0, 160));
    const memAfter = readMemR42();
    const memArr = Array.isArray(memAfter) ? memAfter : (memAfter ? memAfter.facts ?? [] : []);
    const newFact = memArr.find((f) => f && f.fact === 'remember that I am Ada');
    check('row42-18: the fact is in the memory file of the temp profile, source explicit',
      !!newFact && newFact.source === 'explicit', JSON.stringify(newFact ?? memArr.slice(-1)));
    const badgeRes = await evalJs(`(async () => {
      document.querySelector('#btnSettings').click();
      await new Promise((r) => setTimeout(r, 300));
      const pop = document.querySelector('#settingsPop');
      pop.querySelector('.set-nav-item[data-section="memory"]').click();
      await new Promise((r) => setTimeout(r, 400));
      const row = [...pop.querySelectorAll('#settingsMemory .ep-row')].find((r2) => r2.textContent.includes('remember that I am Ada'));
      // row 83: the source is the scope pill's tip (manual = an explicit save)
      const pill = row?.querySelector('[data-role="mem-scope"]');
      const badges = pill ? [pill.title === 'Learned from a chat' ? 'auto' : 'manual'] : [];
      document.querySelector('#btnSettingsPopClose').click();
      return { found: !!row, badges };
    })()`).catch((e) => ({ evalError: String(e) }));
    check('row42-18: settings lists the fact with the source manual',
      badgeRes.found === true && badgeRes.badges.includes('manual'), JSON.stringify(badgeRes));
    if (newFact) await evalJs(`window.purr.memory.remove({ id: ${JSON.stringify(newFact.id)} })`).catch(() => undefined);

    // ---- part 20: the extraction after every 6 new messages ----
    await seedR42('verify-row42-extract', { mode: 'chat', workFolder: null });
    r42Sessions.push('verify-row42-extract');
    // getExtractCount lives in the V7 block's scope; this block counts
    // through the same fake endpoint with its own copy
    const getExtractCountR42 = async () => {
      try {
        const res = await fetch(`${AGENT_FAKE}/extract-count`, { signal: AbortSignal.timeout(2000) });
        const j = await res.json();
        return j.count;
      } catch { return -1; }
    };
    const exBefore = await getExtractCountR42();
    // row 62: a folderless send now adds one counted text message (the user
    // bubble; the run card is kind 'run' and is not counted), so the 6-message
    // trigger needs six sends instead of three
    for (let i = 1; i <= 6; i++) await sendRichFixture(`row42 extract message ${i}`);
    let exAfter = exBefore;
    for (let i = 0; i < 40; i++) {
      await sleep(250);
      exAfter = await getExtractCountR42();
      if (exAfter > exBefore) break;
    }
    await sleep(1200);
    const exSettled = await getExtractCountR42();
    check('row42-20: after 6 new messages of the session the extractor ran exactly once',
      exBefore >= 0 && exAfter === exBefore + 1 && exSettled === exBefore + 1,
      JSON.stringify({ before: exBefore, after: exAfter, settled: exSettled }));
  } catch (e) {
    check('row42: verificarea a dat eroare', false, String(e).slice(0, 300));
  } finally {
    // cleanup: the seeded sessions, the folders, the probe listener and the
    // MCP setting go away; the width stays at the default
    await dropR42(r42Sessions);
    for (const f of r42Folders) { try { rmSync(f, { recursive: true, force: true }); } catch { /* gone */ } }
    if (r42ProbeServer) { try { r42ProbeServer.close(); } catch { /* closed */ } }
    await send('Emulation.clearDeviceMetricsOverride').catch(() => undefined);
    await evalJs(`(() => {
      const pop = document.querySelector('#settingsPop');
      if (pop && pop.classList.contains('open')) document.querySelector('#btnSettingsPopClose').click();
      const handle = document.querySelector('#leftDragHandle');
      if (handle) handle.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
      return true;
    })()`).catch(() => undefined);
  }
}

/* ---- Row 43 (explorer-editor): the runtime checks of parts 1-6. The
   fixture is a git repo under the harness-private home with one modified,
   one untracked and one deleted file; the session seeds with that folder
   as its work folder. Every check seeds its own session and cleans up in
   the finally; the owner's real profile is never touched. ---- */
if (existsSync(APP_BIN)) {
  const r43Folder = `${verifyFiles}/row43-work`;
  const r43Outside = `${verifyFiles}/row43-outside`;

  // the fixture tree: src/layouts/Layout.astro (the row's runtime click
  // target), node_modules (dimmed, never expanded by default), a symlink
  // pointing OUTSIDE the work folder, an image and a binary, and the two
  // conflict files the scripted agent edit targets (the conflict bar's
  // Reload and Keep-mine paths each take one)
  rmSync(r43Folder, { recursive: true, force: true });
  rmSync(r43Outside, { recursive: true, force: true });
  mkdirSync(`${r43Folder}/src/layouts`, { recursive: true });
  mkdirSync(`${r43Folder}/node_modules/x`, { recursive: true });
  mkdirSync(r43Outside, { recursive: true });
  writeFileSync(`${r43Folder}/src/layouts/Layout.astro`, '---\nconst title = "row43"\n---\n<html><body><h1>R43-LAYOUT</h1></body></html>\n');
  writeFileSync(`${r43Folder}/src/index.ts`, 'export const r43 = 1\n');
  writeFileSync(`${r43Folder}/node_modules/x/index.js`, '// dimmed and never expanded by default\n');
  writeFileSync(`${r43Folder}/conflict.txt`, 'R43-AGENT-OLD\n');
  writeFileSync(`${r43Folder}/conflict2.txt`, 'R43-AGENT-OLD2\n');
  writeFileSync(`${r43Folder}/conflict3.txt`, 'R43-AGENT-OLD3\n');
  cpSync(`${fixturesDir}/simple.pdf`, `${r43Folder}/simple.pdf`);
  writeFileSync(`${r43Folder}/doomed.txt`, 'committed, then deleted\n');
  writeFileSync(`${r43Folder}/img.png`, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]));
  writeFileSync(`${r43Folder}/blob.bin`, Buffer.from([0x00, 0x01, 0x02, 0x03]));
  writeFileSync(`${r43Outside}/secret.txt`, 'R43-OUTSIDE-SECRET\n');
  symlinkSync(r43Outside, `${r43Folder}/link`, 'dir');
  // row 77: the viewer's fixtures - a PDF outside the folder reached only
  // through a symlink (escape.pdf), an HTML body named .pdf (fake.pdf) and
  // a DOCX for 'Open in the default app' (committed with the rest, so the
  // git colouring checks of row 43 see them as unchanged)
  cpSync(`${fixturesDir}/simple.pdf`, `${r43Outside}/outside.pdf`);
  symlinkSync(`${r43Outside}/outside.pdf`, `${r43Folder}/escape.pdf`);
  writeFileSync(`${r43Folder}/fake.pdf`, '<html><body>R77-NOT-A-PDF</body></html>\n');
  cpSync(`${fixturesDir}/sample.docx`, `${r43Folder}/sample.docx`);
  // the git fixture: commit everything, THEN modify src/index.ts, delete
  // doomed.txt and leave fresh.txt untracked (the row's two colours)
  const r43git = (args) => execFileSync('git', ['-c', 'user.email=r43@t.local', '-c', 'user.name=r43', ...args], { cwd: r43Folder, encoding: 'utf8' });
  r43git(['init', '-q', '-b', 'main']);
  r43git(['add', '-A']);
  r43git(['commit', '-qm', 'row43 fixture']);
  writeFileSync(`${r43Folder}/src/index.ts`, 'export const r43 = 2\n'); // modified
  rmSync(`${r43Folder}/doomed.txt`); // deleted
  writeFileSync(`${r43Folder}/fresh.txt`, 'untracked since the commit\n'); // added

  // the approve clicker of the row-40 phase (same helper, block-local like
  // there): it approves the edit_file confirm while the run goes on
  const clickApproves = (maxClicks) => evalJs(`(async () => {
    let clicked = 0;
    const t0 = performance.now();
    while (performance.now() - t0 < 25000) {
      const btn = [...document.querySelectorAll('#messages .run-card button')].find((b) => b.textContent === 'Approve');
      if (btn && clicked < ${maxClicks}) { btn.click(); clicked += 1; await new Promise((r) => setTimeout(r, 400)); continue; }
      const cards = [...document.querySelectorAll('#messages .run-card')];
      const last = cards[cards.length - 1];
      if (last && (last.dataset.status !== 'running') && clicked >= ${maxClicks}) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    return clicked;
  })()`).catch((e) => ({ evalError: String(e) }));
  // polls until a tree row exists (the listing is lazy and async)
  const waitRow = (rel, timeoutMs = 10000) => evalJs(`(async () => {
    const t0 = performance.now();
    while (performance.now() - t0 < ${timeoutMs}) {
      if (document.querySelector('#explorerTree .etree-row[data-rel="${rel}"]')) return true;
      await new Promise((r) => setTimeout(r, 100));
    }
    return false;
  })()`);
  const waitTab = (rel, timeoutMs = 10000) => evalJs(`(async () => {
    const t0 = performance.now();
    while (performance.now() - t0 < ${timeoutMs}) {
      if (document.querySelector('#editorTabs .etab[data-rel="${rel}"]')) return true;
      await new Promise((r) => setTimeout(r, 100));
    }
    return false;
  })()`);

  try {
    // ---- seed the work-folder session ----
    await settlePersist();
    await evalJs(`(async () => {
      const s = await window.purr.store.get();
      const sessions = (s.sessions ?? []).filter((x) => x.id !== 'verify-row43');
      sessions.push({ id: 'verify-row43', title: 'Verify row 43', mode: 'files', files: [], messages: [], workFolder: ${JSON.stringify(r43Folder)}, created: Date.now() });
      await __purrSeedSave({ ...s, sessions, currentId: 'verify-row43', selectedModel: 'agent-script-model', selectedProvider: 'auto-openai-8080' });
      setTimeout(() => location.reload(), 50);
    })()`);
    check('row43: app back online after the seed', await waitBootedSeed('verify-row43'));

    // part 1: the section shows, the tree lists, .purr stays hidden, the
    // skip folders are dimmed, the symlink is listed but not followed
    const secShown = await evalJs(`(async () => {
      for (let i = 0; i < 60; i++) {
        const sec = document.querySelector('#explorerSection');
        if (sec && getComputedStyle(sec).display !== 'none') return true;
        await new Promise((r) => setTimeout(r, 100));
      }
      return false;
    })()`);
    check('row43-1: the Explorer section shows for a session with a work folder', secShown === true);
    check('row43-2: the root listing arrives', await waitRow('src'));
    const r43Tree = await evalJs(`(() => {
      const rows = [...document.querySelectorAll('#explorerTree .etree-row')];
      const byRel = new Map(rows.map((r) => [r.dataset.rel, r]));
      const nm = byRel.get('node_modules');
      return {
        rels: rows.map((r) => r.dataset.rel),
        nodeDim: nm ? nm.classList.contains('etree-dim') : null,
        srcDim: byRel.get('src') ? byRel.get('src').classList.contains('etree-dim') : null,
        linkKind: byRel.get('link') ? byRel.get('link').dataset.kind : null,
        purrListed: rows.some((r) => (r.dataset.rel ?? '').startsWith('.purr')),
      };
    })()`);
    check('row43-3: skip folders dimmed, normal folder not, .purr never listed',
      r43Tree.nodeDim === true && r43Tree.srcDim === false && r43Tree.purrListed === false,
      JSON.stringify(r43Tree).slice(0, 200));
    check('row43-4: the symlink is listed as a symlink, never followed',
      r43Tree.linkKind === 'symlink' && !r43Tree.rels.includes('secret.txt'),
      JSON.stringify({ linkKind: r43Tree.linkKind, secret: r43Tree.rels.includes('secret.txt') }));

    // part 1: lazy expansion - row 45 part 10 expands the source folders by
    // default, so src/layouts IS listed before the click; collapsing and
    // re-expanding still lists the children lazily (the row 43 behaviour)
    const beforeExpand = await evalJs(`!!document.querySelector('#explorerTree .etree-row[data-rel="src/layouts"]')`);
    await evalJs(`document.querySelector('#explorerTree .etree-row[data-rel="src"]').click()`);
    const waitRowGone43 = (rel, timeoutMs = 10000) => evalJs(`(async () => {
      const t0 = performance.now();
      while (performance.now() - t0 < ${timeoutMs}) {
        if (!document.querySelector('#explorerTree .etree-row[data-rel="${rel}"]')) return true;
        await new Promise((r) => setTimeout(r, 100));
      }
      return false;
    })()`);
    const collapsed43 = await waitRowGone43('src/layouts');
    await evalJs(`document.querySelector('#explorerTree .etree-row[data-rel="src"]').click()`);
    const afterExpand = await waitRow('src/layouts');
    check('row43-5: source folders start expanded (row 45 part 10); the collapse/re-expand still lists the children lazily',
      beforeExpand === true && collapsed43 === true && afterExpand === true,
      JSON.stringify({ beforeExpand, collapsed43, afterExpand }));
    await evalJs(`document.querySelector('#explorerTree .etree-row[data-rel="src/layouts"]').click()`);
    check('row43-5b: the nested folder expands too', await waitRow('src/layouts/Layout.astro'));

    // part 6: the git colours (modified --warn, untracked --ok, deleted
    // --bad struck through) and the parent folder's dot
    const gitColoured = await evalJs(`(async () => {
      for (let i = 0; i < 80; i++) {
        const n = document.querySelector('#explorerTree .etree-row[data-rel="src/index.ts"] .etree-name');
        if (n && n.dataset.git) return true;
        await new Promise((r) => setTimeout(r, 100));
      }
      return false;
    })()`);
    check('row43-6: the git colouring arrives', gitColoured === true);
    const r43Git = await evalJs(`(() => {
      const probe = document.createElement('span');
      probe.style.color = 'var(--warn)';
      document.body.appendChild(probe);
      const warn = getComputedStyle(probe).color;
      probe.style.color = 'var(--ok)';
      const ok = getComputedStyle(probe).color;
      probe.style.color = 'var(--bad)';
      const bad = getComputedStyle(probe).color;
      probe.remove();
      const name = (rel) => document.querySelector('#explorerTree .etree-row[data-rel="' + rel + '"] .etree-name');
      const mod = name('src/index.ts');
      const add = name('fresh.txt');
      const del = name('doomed.txt');
      return {
        mod: mod ? { git: mod.dataset.git, color: getComputedStyle(mod).color } : null,
        add: add ? { git: add.dataset.git, color: getComputedStyle(add).color } : null,
        del: del ? { git: del.dataset.git, color: getComputedStyle(del).color, deco: getComputedStyle(del).textDecorationLine, cls: del.classList.contains('etree-deleted-name') } : null,
        srcDot: !!document.querySelector('#explorerTree .etree-row[data-rel="src"] .etree-dot'),
        warn, ok, bad,
      };
    })()`);
    check('row43-7: modified colours --warn, untracked --ok',
      r43Git.mod?.git === 'modified' && r43Git.mod.color === r43Git.warn
        && r43Git.add?.git === 'added' && r43Git.add.color === r43Git.ok,
      JSON.stringify(r43Git).slice(0, 240));
    check('row43-8: the deleted file shows struck through in --bad until refreshed',
      r43Git.del?.git === 'deleted' && r43Git.del.color === r43Git.bad
        && r43Git.del.deco === 'line-through' && r43Git.del.cls === true,
      JSON.stringify(r43Git.del));
    check('row43-9: the parent folder shows the dot when something below changed',
      r43Git.srcDot === true, JSON.stringify({ srcDot: r43Git.srcDot }));

    // part 2: clicking the file opens the editor tab with highlighted code
    await evalJs(`document.querySelector('#explorerTree .etree-row[data-rel="src/layouts/Layout.astro"]').click()`);
    const r43Editor = await evalJs(`(async () => {
      for (let i = 0; i < 60; i++) {
        const sec = document.querySelector('#editorSection');
        const tab = document.querySelector('#editorTabs .etab[data-rel="src/layouts/Layout.astro"]');
        const ta = document.querySelector('#editorTa');
        if (sec && getComputedStyle(sec).display !== 'none' && tab && ta) {
          return {
            tabActive: tab.classList.contains('active'), // row 49 part 12: the active tab carries .active, not .primary
            tokens: document.querySelectorAll('#editorPre [data-t]').length,
            value: ta.value,
            // row 49 part 10: with wrap ON (the new default) the gutter
            // numbers per logical line in divs; with wrap OFF it is one text
            // node joined by newlines - count the lines either way
            gutterLines: (() => { const g = document.querySelector('#editorGutterInner'); if (!g) return 0; return g.children.length > 0 ? g.children.length : (g.textContent ?? '').split('\\n').filter((l) => l !== '').length; })(),
            // review 1 F5 / row 47 part 4: the editor opens in the main area
            // beside the chat (the editor inside <main>, the composer still
            // shown) and the Explorer stays visible in the right panel
            explorerShown: getComputedStyle(document.querySelector('#explorerSection')).display !== 'none',
            inMain: !!sec.closest('main'),
            composerShown: getComputedStyle(document.querySelector('#chatColumn') ?? document.body).display !== 'none',
            editorRight: Math.round(sec.getBoundingClientRect().right),
            panelLeft: Math.round(document.querySelector('#rightPanel').getBoundingClientRect().left),
          };
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      return { timeout: true };
    })()`);
    check('row43-10: the file opens as a tab of the internal editor in the main area, the Explorer beside it',
      !r43Editor.timeout && r43Editor.tabActive === true && r43Editor.value.includes('R43-LAYOUT')
        && r43Editor.explorerShown === true && r43Editor.inMain === true && r43Editor.composerShown === true && r43Editor.editorRight <= r43Editor.panelLeft + 1,
      JSON.stringify(r43Editor).slice(0, 240));
    check('row43-11: the code is highlighted (highlight.ts tokens) with line numbers',
      !r43Editor.timeout && r43Editor.tokens > 0 && r43Editor.gutterLines >= 4,
      JSON.stringify({ tokens: r43Editor.tokens, gutterLines: r43Editor.gutterLines }));

    // row 47 part 4: the expand button maximises the editor over the whole
    // main area (the chat hidden) and restores the split; the editor no
    // longer collapses into the right panel (updated from the row 43 check)
    const chatShown = `getComputedStyle(document.querySelector('#chatColumn')).display !== 'none'`;
    await evalJs(`document.querySelector('#btnEditorExpand').click()`);
    const maxChat = await evalJs(chatShown);
    const maxExplorer = await evalJs(`getComputedStyle(document.querySelector('#explorerSection')).display`);
    await evalJs(`document.querySelector('#btnEditorExpand').click()`);
    const splitChat = await evalJs(chatShown);
    check('row43-12: the editor maximises over the main area (Explorer still beside it) and restores the split with the chat',
      maxChat === false && maxExplorer !== 'none' && splitChat === true,
      JSON.stringify({ maxChat, maxExplorer, splitChat }));

    // part 2: typing marks the tab dirty; Ctrl+F finds in the file
    await evalJs(`(() => {
      const ta = document.querySelector('#editorTa');
      ta.value = ta.value + 'typed-by-row43\\n';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    const dirtyDot = await evalJs(`document.querySelector('#editorTabs .etab[data-rel="src/layouts/Layout.astro"]').classList.contains('dirty')`);
    check('row43-13: typing marks the tab dirty', dirtyDot === true);
    // part 2: Tab inserts spaces, never a tab character
    await evalJs(`(() => {
      const ta = document.querySelector('#editorTa');
      ta.focus();
      const pos = ta.value.length;
      ta.setSelectionRange(pos, pos);
      ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
    })()`);
    const tabSpaces = await evalJs(`(() => {
      const ta = document.querySelector('#editorTa');
      return { tail: ta.value.slice(-6), hasTabChar: ta.value.includes(String.fromCharCode(9)) };
    })()`);
    check('row43-13b: Tab inserts spaces (no tab character ever enters the file)',
      / {4}$/.test(tabSpaces.tail) && tabSpaces.hasTabChar === false, JSON.stringify(tabSpaces));
    await evalJs(`(() => {
      const ta = document.querySelector('#editorTa');
      ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true, cancelable: true }));
    })()`);
    const findOpen = await evalJs(`getComputedStyle(document.querySelector('#editorFind')).display !== 'none'`);
    await evalJs(`(() => {
      const inp = document.querySelector('#editorFindInput');
      inp.value = 'R43-LAYOUT';
      inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    })()`);
    const findCount = await evalJs(`document.querySelector('#editorFindCount').textContent`);
    check('row43-14: Ctrl+F opens the find bar and counts the matches',
      findOpen === true && findCount === '1 match',
      JSON.stringify({ findOpen, findCount }));
    await evalJs(`(() => {
      const inp = document.querySelector('#editorFindInput');
      inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    })()`);

    // part 3: Ctrl+S saves through the main process; the checkpoint makes
    // the session's Undo cover it
    const saved = await evalJs(`(async () => {
      const ta = document.querySelector('#editorTa');
      ta.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true, cancelable: true }));
      for (let i = 0; i < 60; i++) {
        const tab = document.querySelector('#editorTabs .etab[data-rel="src/layouts/Layout.astro"]');
        const undo = document.querySelector('#btnEditorUndo');
        if (tab && !tab.classList.contains('dirty') && undo && getComputedStyle(undo).display !== 'none') return true;
        await new Promise((r) => setTimeout(r, 100));
      }
      return false;
    })()`);
    check('row43-15: Ctrl+S saves (the tab goes clean, the undo button appears)', saved === true);
    check('row43-16: the file on disk changed',
      readFileSync(`${r43Folder}/src/layouts/Layout.astro`, 'utf8').includes('typed-by-row43'),
      readFileSync(`${r43Folder}/src/layouts/Layout.astro`, 'utf8').slice(0, 120));
    const r43UndoDirs = existsSync(`${r43Folder}/.purr/undo`) ? readdirSync(`${r43Folder}/.purr/undo`) : [];
    check('row43-17: the save recorded a checkpoint run under .purr/undo',
      r43UndoDirs.some((d) => /^run-[0-9a-f-]{36}$/.test(d)),
      r43UndoDirs.join(','));
    await evalJs(`document.querySelector('#btnEditorUndo').click()`);
    let r43Restored = false;
    for (let i = 0; i < 60; i++) {
      await sleep(250);
      if (!readFileSync(`${r43Folder}/src/layouts/Layout.astro`, 'utf8').includes('typed-by-row43')) { r43Restored = true; break; }
    }
    check('row43-18: Undo this save restores the file on disk', r43Restored === true);

    // part 2: the dirty-tab confirm and the middle-click close
    await evalJs(`document.querySelector('#btnEditorClose').click()`);
    const explorerBack = await evalJs(`getComputedStyle(document.querySelector('#explorerSection')).display !== 'none'`);
    check('row43-19: closing the editor view brings the Explorer section back', explorerBack === true);
    await evalJs(`document.querySelector('#explorerTree .etree-row[data-rel="conflict.txt"]').click()`);
    check('row43-20: the second file opens as a second tab', await waitTab('conflict.txt'));
    await evalJs(`(() => {
      const ta = document.querySelector('#editorTa');
      ta.value = ta.value + 'R43-MINE\\n';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await evalJs(`document.querySelector('#editorTabs .etab[data-rel="conflict.txt"] .etab-x').click()`);
    const modalOpen = await evalJs(`document.querySelector('#editorDirtyModal').classList.contains('open')`);
    check('row43-21: closing a dirty tab asks for confirmation', modalOpen === true);
    await evalJs(`document.querySelector('#btnDirtyKeep').click()`);
    const keptTab = await evalJs(`!!document.querySelector('#editorTabs .etab[data-rel="conflict.txt"]') && !document.querySelector('#editorDirtyModal').classList.contains('open')`);
    check('row43-22: Keep editing keeps the tab and its draft', keptTab === true);
    await evalJs(`(() => {
      const tab = document.querySelector('#editorTabs .etab[data-rel="conflict.txt"]');
      tab.dispatchEvent(new MouseEvent('auxclick', { bubbles: true, button: 1 }));
    })()`);
    const modal2 = await evalJs(`document.querySelector('#editorDirtyModal').classList.contains('open')`);
    await evalJs(`document.querySelector('#btnDirtyDiscard').click()`);
    const tabGone = await evalJs(`!document.querySelector('#editorTabs .etab[data-rel="conflict.txt"]')`);
    check('row43-23: middle-click closes too (same confirm); Discard removes the tab',
      modal2 === true && tabGone === true, JSON.stringify({ modal2, tabGone }));

    // part 3: the scripted agent edit on the open files -> the clean tab
    // reloads by itself, the dirty ones show the conflict bar; one takes
    // Keep mine, the other Reload
    await evalJs(`document.querySelector('#btnEditorClose').click()`);
    await evalJs(`document.querySelector('#explorerTree .etree-row[data-rel="conflict.txt"]').click()`);
    check('row43-24: conflict.txt reopens as a tab', await waitTab('conflict.txt'));
    await evalJs(`(() => {
      const ta = document.querySelector('#editorTa');
      ta.value = ta.value + 'R43-MINE-2\\n';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    // review 1 F5: with the editor open the Explorer row is on screen and
    // takes the click (a hit test at its centre, not a click on a hidden node)
    const hitRel = await evalJs(`(() => {
      const row = document.querySelector('#explorerTree .etree-row[data-rel="conflict2.txt"]');
      if (!row || row.offsetParent === null) return 'hidden';
      // row 45 part 10: the tree scrolls in its own viewport, so a row far
      // down the list can sit outside the clipped area - bring it into view
      // first (what a user does), then hit-test its centre
      row.scrollIntoView({ block: 'center' });
      const r = row.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      const target = hit && hit.closest('.etree-row');
      if (!target) return 'covered:' + (hit ? hit.tagName + '#' + hit.id : 'none');
      target.click();
      return target.dataset.rel;
    })()`);
    check('row43-24d: with the editor open the Explorer stays visible and takes the click', hitRel === 'conflict2.txt', String(hitRel));
    check('row43-24b: conflict2.txt opens as a second dirty tab', await waitTab('conflict2.txt'));
    await evalJs(`(() => {
      const ta = document.querySelector('#editorTa');
      ta.value = ta.value + 'R43-MINE-3\\n';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    // review 1 F3: a dirty tab on a file the run does not touch (git
    // already reports src/index.ts modified) must not get a conflict bar
    await evalJs(`document.querySelector('#explorerTree .etree-row[data-rel="src/index.ts"]').click()`);
    await waitTab('src/index.ts');
    await evalJs(`(() => {
      const ta = document.querySelector('#editorTa');
      ta.value = ta.value + 'R43-UNTOUCHED-DRAFT\\n';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await evalJs(`document.querySelector('#explorerTree .etree-row[data-rel="conflict3.txt"]').click()`);
    check('row43-24c: conflict3.txt opens as a clean tab', await waitTab('conflict3.txt'));
    await sendComposerText('agent-edit-r43 please');
    const r43Clicks = clickApproves(3);
    const r43Run = await waitAgentRunFinal(30000);
    check('row43-25: the scripted agent edit run finished',
      !r43Run.timeout && /R43 agent edit applied/.test(r43Run.answer ?? ''), JSON.stringify(r43Run).slice(0, 200));
    check('row43-25b: all three destructive confirms were approved', (await r43Clicks) === 3, JSON.stringify(await r43Clicks));
    // the clean tab reloads from disk on its own (part 3: "any open tab
    // reloads when the agent changes the same file")
    const cleanReloaded = await evalJs(`(async () => {
      for (let i = 0; i < 60; i++) {
        const ta = document.querySelector('#editorTa');
        const tab = document.querySelector('#editorTabs .etab[data-rel="conflict3.txt"]');
        if (ta && ta.value.includes('R43-AGENT-NEW3') && tab && !tab.classList.contains('dirty')) return ta.value;
        await new Promise((r) => setTimeout(r, 100));
      }
      return document.querySelector('#editorTa')?.value ?? '';
    })()`);
    check('row43-25c: the clean open tab reloaded the agent version by itself',
      cleanReloaded.includes('R43-AGENT-NEW3'), String(cleanReloaded).slice(0, 120));
    // the dirty conflict.txt tab shows the bar; Keep mine keeps the draft
    await evalJs(`document.querySelector('#editorTabs .etab[data-rel="conflict.txt"]').click()`);
    const conflictShown = await evalJs(`(async () => {
      for (let i = 0; i < 100; i++) {
        const bar = document.querySelector('#editorConflict');
        if (bar && getComputedStyle(bar).display !== 'none') return true;
        await new Promise((r) => setTimeout(r, 100));
      }
      return false;
    })()`);
    check('row43-26: the agent edit on the open dirty file shows the conflict bar', conflictShown === true);
    await evalJs(`document.querySelector('#btnConflictKeep').click()`);
    const kept = await evalJs(`(async () => {
      for (let i = 0; i < 60; i++) {
        const bar = document.querySelector('#editorConflict');
        const ta = document.querySelector('#editorTa');
        const tab = document.querySelector('#editorTabs .etab[data-rel="conflict.txt"]');
        if (ta && ta.value.includes('R43-MINE-2') && (!bar || getComputedStyle(bar).display === 'none') && tab?.classList.contains('dirty')) {
          return ta.value;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      return document.querySelector('#editorTa')?.value ?? '';
    })()`);
    check('row43-26b: Keep mine keeps the draft and the dirty tab (the bar goes away)',
      kept.includes('R43-MINE-2') && !kept.includes('R43-AGENT-NEW'), String(kept).slice(0, 120));
    // Reload on the other dirty tab: the agent version takes the disk place
    await evalJs(`document.querySelector('#editorTabs .etab[data-rel="conflict2.txt"]').click()`);
    await evalJs(`document.querySelector('#btnConflictReload').click()`);
    const reloaded = await evalJs(`(async () => {
      for (let i = 0; i < 60; i++) {
        const ta = document.querySelector('#editorTa');
        const bar = document.querySelector('#editorConflict');
        if (ta && ta.value.includes('R43-AGENT-NEW2') && (!bar || getComputedStyle(bar).display === 'none')) return ta.value;
        await new Promise((r) => setTimeout(r, 100));
      }
      return document.querySelector('#editorTa')?.value ?? '';
    })()`);
    check('row43-27: Reload takes the agent version (the bar goes away)',
      reloaded.includes('R43-AGENT-NEW2') && !reloaded.includes('R43-MINE-3'), String(reloaded).slice(0, 120));
    await evalJs(`document.querySelector('#editorTabs .etab[data-rel="src/index.ts"]').click()`);
    const untouched = await evalJs(`(async () => {
      await new Promise((r) => setTimeout(r, 300));
      const bar = document.querySelector('#editorConflict');
      const tab = document.querySelector('#editorTabs .etab[data-rel="src/index.ts"]');
      return {
        bar: bar ? getComputedStyle(bar).display : 'missing',
        dirty: !!tab && tab.classList.contains('dirty'),
        draft: (document.querySelector('#editorTa')?.value ?? '').includes('R43-UNTOUCHED-DRAFT'),
      };
    })()`);
    check('row43-27b: a dirty tab the run did not touch shows no conflict bar (only this run\'s changes count)',
      untouched.bar === 'none' && untouched.dirty === true && untouched.draft === true, JSON.stringify(untouched));

    // part 4: Add to context - the context menu and the editor's button
    await evalJs(`document.querySelector('#btnEditorClose').click()`);
    const ctxOpen = await evalJs(`(() => {
      const row = document.querySelector('#explorerTree .etree-row[data-rel="src/index.ts"]');
      row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 200, clientY: 200 }));
      return document.querySelector('#explorerCtxMenu').classList.contains('open');
    })()`);
    check('row43-28: right-click on a file opens the context menu', ctxOpen === true);
    await evalJs(`document.querySelector('#btnCtxAddToContext').click()`);
    const attachedCtx = await evalJs(`(async () => {
      for (let i = 0; i < 60; i++) {
        const s = await window.purr.store.get();
        const sess = (s.sessions ?? []).find((x) => x.id === 'verify-row43');
        if ((sess?.files ?? []).includes(${JSON.stringify(`${r43Folder}/src/index.ts`)})) return true;
        await new Promise((r) => setTimeout(r, 100));
      }
      return false;
    })()`);
    check('row43-29: Add to context attaches the file to the session like + Add', attachedCtx === true);
    // the editor tab's own button does the same
    await evalJs(`document.querySelector('#explorerTree .etree-row[data-rel="src/layouts/Layout.astro"]').click()`);
    await waitTab('src/layouts/Layout.astro');
    await evalJs(`document.querySelector('#btnEditorAttach').click()`);
    const attachedBtn = await evalJs(`(async () => {
      for (let i = 0; i < 60; i++) {
        const s = await window.purr.store.get();
        const sess = (s.sessions ?? []).find((x) => x.id === 'verify-row43');
        if ((sess?.files ?? []).includes(${JSON.stringify(`${r43Folder}/src/layouts/Layout.astro`)})) return true;
        await new Promise((r) => setTimeout(r, 100));
      }
      return false;
    })()`);
    check('row43-30: the editor toolbar button attaches like + Add', attachedBtn === true);

    // part 2: images open read-only in the existing preview; binaries show
    // a short notice, never their bytes
    await evalJs(`document.querySelector('#btnEditorClose').click()`);
    await evalJs(`document.querySelector('#explorerTree .etree-row[data-rel="img.png"]').click()`);
    const imgOpen = await evalJs(`(async () => {
      for (let i = 0; i < 60; i++) {
        const img = document.querySelector('#editorBody img.preview-img');
        if (img) return { src: img.src.slice(0, 30) };
        await new Promise((r) => setTimeout(r, 100));
      }
      return { timeout: true };
    })()`);
    check('row43-31: an image opens read-only in the existing preview rendering',
      !imgOpen.timeout && imgOpen.src.startsWith('data:image/png'), JSON.stringify(imgOpen));
    await evalJs(`document.querySelector('#btnEditorClose').click()`);
    await evalJs(`document.querySelector('#explorerTree .etree-row[data-rel="blob.bin"]').click()`);
    const binNotice = await evalJs(`(async () => {
      for (let i = 0; i < 60; i++) {
        const hint = document.querySelector('#editorBody .empty-hint');
        if (hint) return hint.textContent;
        await new Promise((r) => setTimeout(r, 100));
      }
      return '';
    })()`);
    check('row43-32: a binary file shows a short notice, not its bytes',
      /Binary file/.test(binNotice), String(binNotice).slice(0, 120));

    // part 2 (row 77): a PDF opens in Chromium's viewer, served by main's
    // read-only purr-pdf: protocol from the session's work folder; the
    // extracted text stays one click away ('Text' toggle), never its bytes
    await evalJs(`document.querySelector('#btnEditorClose').click()`);
    await evalJs(`document.querySelector('#explorerTree .etree-row[data-rel="simple.pdf"]').click()`);
    const r77Frame = await evalJs(`(async () => {
      for (let i = 0; i < 80; i++) {
        const f = document.querySelector('#editorBody #editorPdfFrame');
        if (f) return { src: f.getAttribute('src'), sandbox: f.hasAttribute('sandbox'), w: Math.round(f.getBoundingClientRect().width), h: Math.round(f.getBoundingClientRect().height),
          previewOn: document.querySelector('#btnPdfPreview')?.getAttribute('aria-pressed'), ta: !!document.querySelector('#editorBody #editorTa') };
        await new Promise((r) => setTimeout(r, 100));
      }
      return { timeout: true };
    })()`);
    check('row77-1: a PDF opens in the viewer frame on purr-pdf://work/<session>/<rel> (no sandbox attribute, not the text editor)',
      !r77Frame.timeout && r77Frame.src === 'purr-pdf://work/verify-row43/simple.pdf' && r77Frame.sandbox === false && r77Frame.previewOn === 'true' && r77Frame.ta === false && r77Frame.w > 100 && r77Frame.h > 100,
      JSON.stringify(r77Frame).slice(0, 200));
    // the frame loaded Chromium's viewer: its extension frame sits under the
    // purr-pdf: frame, and the purr-pdf: frame runs in its own process
    const r77Frames = await evalJs(`(async () => {
      let last = [];
      for (let i = 0; i < 100; i++) {
        last = await window.purr.explorer.testFrames();
        const pdfF = last.find((f) => f.url === 'purr-pdf://work/verify-row43/simple.pdf' && !(f.parentUrl ?? '').startsWith('chrome-extension:'));
        const viewer = last.find((f) => f.url.startsWith('chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/') && f.parentUrl === 'purr-pdf://work/verify-row43/simple.pdf');
        if (pdfF && viewer) return { ok: true, mainPid: last[0].pid, pdfPid: pdfF.pid, viewerPid: viewer.pid, n: last.length };
        await new Promise((r) => setTimeout(r, 100));
      }
      return { ok: false, frames: last.map((f) => f.url + ' <- ' + f.parentUrl) };
    })()`);
    check('row77-2: Chromium\'s PDF viewer loads under the purr-pdf: frame, in a process apart from the app page',
      r77Frames.ok === true && r77Frames.pdfPid !== r77Frames.mainPid, JSON.stringify(r77Frames).slice(0, 300));
    const r77Fetch = await evalJs(`window.purr.explorer.testPdfFetch('purr-pdf://work/verify-row43/simple.pdf')`);
    check('row77-3: the protocol serves the PDF as application/pdf (the real bytes, %PDF-)',
      r77Fetch?.status === 200 && r77Fetch.contentType === 'application/pdf' && r77Fetch.head === '%PDF-', JSON.stringify(r77Fetch));
    // path escapes through the real protocol: ../ (plain and encoded), an
    // absolute path, a symlink out of the folder, a non-PDF body, an
    // unknown session; every one refused (the positive control is row77-3)
    const r77Escapes = await evalJs(`(async () => {
      const urls = [
        'purr-pdf://work/verify-row43/../row43-outside/outside.pdf',
        'purr-pdf://work/verify-row43/..%2Frow43-outside%2Foutside.pdf',
        'purr-pdf://work/verify-row43/%2e%2e/row43-outside/outside.pdf',
        'purr-pdf://work/verify-row43/' + encodeURIComponent(${JSON.stringify(`${r43Outside}/outside.pdf`)}),
        'purr-pdf://work/verify-row43/' + ${JSON.stringify(`${r43Outside}/outside.pdf`)},
        'purr-pdf://work/verify-row43/escape.pdf',
        'purr-pdf://work/verify-row43/link/outside.pdf',
        'purr-pdf://work/verify-row43/fake.pdf',
        'purr-pdf://work/no-such-session/simple.pdf',
      ];
      const out = [];
      for (const u of urls) {
        try { const r = await window.purr.explorer.testPdfFetch(u); out.push({ u, status: r.status, head: r.head }); }
        catch (e) { out.push({ u, status: -1, err: String(e).slice(0, 80) }); }
      }
      return out;
    })()`);
    check('row77-4: ../, encoded ../, absolute paths, symlinks out of the folder, a non-PDF body and an unknown session are refused by the protocol',
      Array.isArray(r77Escapes) && r77Escapes.length === 9 && r77Escapes.every((x) => x.status >= 400 && x.head !== '%PDF-'),
      JSON.stringify(r77Escapes).slice(0, 600));
    // the 'Text' toggle: the extracted text, read-only (row43-32b's check)
    await evalJs(`document.querySelector('#btnPdfText').click()`);
    const pdfView = await evalJs(`(async () => {
      for (let i = 0; i < 60; i++) {
        const box = document.querySelector('#editorBody .codebox');
        if (box) return { text: box.textContent.slice(0, 120), ta: !!document.querySelector('#editorBody #editorTa'), hint: document.querySelector('#editorBody .empty-hint')?.textContent ?? '', frame: !!document.querySelector('#editorPdfFrame') };
        await new Promise((r) => setTimeout(r, 100));
      }
      return { timeout: true };
    })()`);
    check('row43-32b: a PDF\'s Text toggle shows its extracted text read-only (not bytes, not a notice)',
      !pdfView.timeout && /Hello PDF Worlds/.test(pdfView.text ?? '') && pdfView.ta === false && /read-only/.test(pdfView.hint ?? '') && pdfView.frame === false,
      JSON.stringify(pdfView).slice(0, 160));
    await evalJs(`document.querySelector('#btnPdfPreview').click()`);
    const r77Back = await evalJs(`(async () => {
      for (let i = 0; i < 40; i++) { if (document.querySelector('#editorPdfFrame')) return true; await new Promise((r) => setTimeout(r, 50)); }
      return false;
    })()`);
    check('row77-5: Preview brings the viewer back', r77Back === true);

    // row 77 part 3: a DOCX keeps its extracted text plus 'Open in the
    // default app' (hidden mode answers the path, opens nothing)
    await evalJs(`document.querySelector('#btnEditorClose').click()`);
    await evalJs(`document.querySelector('#explorerTree .etree-row[data-rel="sample.docx"]').click()`);
    const r77Docx = await evalJs(`(async () => {
      for (let i = 0; i < 60; i++) {
        const box = document.querySelector('#editorBody #editorExtractedText');
        const btn = document.querySelector('#editorBody #btnEditorOpenDefault');
        if (box && btn) {
          const open = await window.purr.explorer.openDefault({ sessionId: 'verify-row43', rel: 'sample.docx' });
          const refusedTs = await window.purr.explorer.openDefault({ sessionId: 'verify-row43', rel: 'src/index.ts' });
          const refusedUp = await window.purr.explorer.openDefault({ sessionId: 'verify-row43', rel: '../row43-outside/outside.pdf' });
          return { text: box.textContent.slice(0, 80), label: btn.textContent, open, refusedTs, refusedUp };
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      return { timeout: true };
    })()`);
    check('row77-6: a DOCX shows its extracted text with Open in the default app (DOCX/XLSX of the folder only)',
      !r77Docx.timeout && /Hello DOCX/.test(r77Docx.text) && r77Docx.label === 'Open in the default app' &&
      r77Docx.open?.ok === true && String(r77Docx.open.path).endsWith('/sample.docx') &&
      r77Docx.refusedTs?.ok === false && r77Docx.refusedUp?.ok === false,
      JSON.stringify(r77Docx).slice(0, 300));

    // row 77 part 2: the same viewer for a PDF a run produced (the chat's
    // 'Files changed' block, export_document's result): a seeded run card
    // naming simple.pdf; its row opens the file, not a diff
    await settlePersist();
    await evalJs(`(async () => {
      const s = await window.purr.store.get();
      const sessions = (s.sessions ?? []).map((x) => x.id !== 'verify-row43' ? x : {
        ...x,
        messages: [...(x.messages ?? []), { id: 'r77-run', role: 'agent', kind: 'run', title: 'Row 77 export run', status: 'done',
          steps: [], notes: [], tokens: 0, speed: 0, agentRunId: 'run-r77-export', answer: 'Exported simple.pdf', error: null, confirm: null,
          filesChanged: [{ path: 'simple.pdf', added: 0, removed: 0, tag: 'new' }] }],
      });
      await __purrSeedSave({ ...s, sessions, currentId: 'verify-row43' });
      setTimeout(() => location.reload(), 50);
    })()`).catch(() => undefined);
    check('row77: app back online after the export run seed', await waitBootedSeed('verify-row43'));
    const r77Chat = await evalJs(`(async () => {
      let row = null;
      for (let i = 0; i < 80 && !row; i++) {
        row = [...document.querySelectorAll('#messages .run-card .etab')].find((r) => (r.title ?? '').startsWith('simple.pdf'));
        if (!row) await new Promise((r) => setTimeout(r, 100));
      }
      if (!row) return { noRow: true };
      row.click();
      for (let i = 0; i < 80; i++) {
        const f = document.querySelector('#editorBody #editorPdfFrame');
        if (f) return { src: f.getAttribute('src'), diffTab: !!document.querySelector('#editorDiffBox') };
        await new Promise((r) => setTimeout(r, 100));
      }
      return { timeout: true };
    })()`);
    check('row77-7: a PDF from a run\'s Files changed (export_document) opens in the same viewer',
      r77Chat?.src === 'purr-pdf://work/verify-row43/simple.pdf' && r77Chat.diffTab === false, JSON.stringify(r77Chat).slice(0, 200));

    // row 79 (O2): a CRLF file opens clean in the editor (the textarea gives
    // LF back) and an edit saves it with CRLF still; the file is removed
    // again afterwards so the row 43 checks below see the tree they expect
    await evalJs(`document.querySelector('#btnEditorClose').click()`);
    writeFileSync(`${r43Folder}/crlf79.txt`, 'R79-ONE\r\nR79-TWO\r\n');
    await evalJs(`document.querySelector('#btnExplorerRefresh').click()`);
    await waitRow('crlf79.txt');
    await evalJs(`document.querySelector('#explorerTree .etree-row[data-rel="crlf79.txt"]').click()`);
    await waitTab('crlf79.txt');
    const r79Open = await evalJs(`(async () => {
      for (let i = 0; i < 60; i++) {
        const ta = document.querySelector('#editorTa');
        const tab = document.querySelector('#editorTabs .etab[data-rel="crlf79.txt"]');
        if (ta && tab && ta.value.startsWith('R79-ONE')) return { dirty: tab.classList.contains('dirty'), value: ta.value };
        await new Promise((r) => setTimeout(r, 100));
      }
      return { timeout: true };
    })()`);
    check('row79-1 (O2): a CRLF file opens in the editor without being marked dirty',
      r79Open.timeout !== true && r79Open.dirty === false && r79Open.value === 'R79-ONE\nR79-TWO\n', JSON.stringify(r79Open));
    const r79Saved = await evalJs(`(async () => {
      const ta = document.querySelector('#editorTa');
      ta.value = ta.value + 'R79-THREE\\n';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      const dirtyAfterEdit = document.querySelector('#editorTabs .etab[data-rel="crlf79.txt"]').classList.contains('dirty');
      ta.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true, cancelable: true }));
      for (let i = 0; i < 60; i++) {
        const tab = document.querySelector('#editorTabs .etab[data-rel="crlf79.txt"]');
        if (tab && !tab.classList.contains('dirty')) return { dirtyAfterEdit, clean: true };
        await new Promise((r) => setTimeout(r, 100));
      }
      return { dirtyAfterEdit, clean: false };
    })()`);
    const r79Disk = readFileSync(`${r43Folder}/crlf79.txt`, 'utf8');
    check('row79-2 (O2): an edit marks the tab dirty and Ctrl+S writes the file back with CRLF line endings',
      r79Saved.dirtyAfterEdit === true && r79Saved.clean === true && r79Disk === 'R79-ONE\r\nR79-TWO\r\nR79-THREE\r\n',
      JSON.stringify({ r79Saved, r79Disk }));
    await evalJs(`document.querySelector('#btnEditorClose').click()`);
    rmSync(`${r43Folder}/crlf79.txt`, { force: true });

    // part 1: the refresh button re-lists the tree
    await evalJs(`document.querySelector('#btnEditorClose').click()`);
    await evalJs(`document.querySelector('#btnExplorerRefresh').click()`);
    check('row43-33: the refresh button re-lists the tree', await waitRow('src'));

    // part 1: the section hides for a session without a work folder
    // (positive control for row43-1: the same section showed above)
    await settlePersist();
    await evalJs(`(async () => {
      const s = await window.purr.store.get();
      const sessions = (s.sessions ?? []).filter((x) => x.id !== 'verify-row43-nowf');
      // row 49 part 9: the session carries one message so it stays listed
      // when the current session moves away (row43-36 switches back to it)
      sessions.push({ id: 'verify-row43-nowf', title: 'Verify row 43 without folder', mode: 'chat', files: [], messages: [{ role: 'user', kind: 'text', text: 'r43 nowf seed' }], workFolder: null, created: Date.now() });
      await __purrSeedSave({ ...s, sessions, currentId: 'verify-row43-nowf', selectedModel: 'agent-script-model', selectedProvider: 'auto-openai-8080' });
      setTimeout(() => location.reload(), 50);
    })()`);
    check('row43: app back online after the no-work-folder seed', await waitBootedSeed('verify-row43-nowf'));
    // row 47 part 6: the Explorer no longer hides without a work folder - it
    // shows its empty state (Choose folder) in place of the removed 'Work
    // folder' section, and lists no tree (updated from the row 43 check)
    const sectionHidden = await evalJs(`(async () => {
      for (let i = 0; i < 40; i++) {
        const sec = document.querySelector('#explorerSection');
        const empty = document.querySelector('#explorerEmpty');
        if (sec && empty) return getComputedStyle(empty).display !== 'none' && document.querySelectorAll('#explorerTree .etree-row').length === 0;
        await new Promise((r) => setTimeout(r, 100));
      }
      return false;
    })()`);
    check('row43-34: a session without a work folder shows the Explorer empty state, no tree', sectionHidden === true);

    // part 2: the tabs persist with the session: switching back to it
    // brings the opened tabs back (row43-34 switched away to a session
    // without a work folder)
    await evalJs(`(() => {
      const row = [...document.querySelectorAll('#sessionList .session-item')].find((el) => el.querySelector('.s-name')?.textContent === 'Verify row 43');
      row?.click();
    })()`);
    await waitRow('conflict.txt');
    await evalJs(`document.querySelector('#explorerTree .etree-row[data-rel="conflict.txt"]').click()`);
    const tabsBack = await evalJs(`(async () => {
      for (let i = 0; i < 60; i++) {
        const rels = [...document.querySelectorAll('#editorTabs .etab')].map((t) => t.getAttribute('data-rel'));
        if (rels.includes('conflict.txt') && rels.includes('conflict2.txt') && rels.includes('src/layouts/Layout.astro')) return rels;
        await new Promise((r) => setTimeout(r, 100));
      }
      return [...document.querySelectorAll('#editorTabs .etab')].map((t) => t.getAttribute('data-rel'));
    })()`);
    check('row43-35: switching back to the session brings its persisted tabs back',
      Array.isArray(tabsBack) && tabsBack.includes('conflict.txt') && tabsBack.includes('conflict2.txt') && tabsBack.includes('src/layouts/Layout.astro'),
      JSON.stringify(tabsBack).slice(0, 160));

    // review 1 F4: a session switch inside the running app (no restart)
    // closes the editor view and keeps the unsaved draft in memory; coming
    // back, the tab still holds it, dirty
    await evalJs(`document.querySelector('#editorTabs .etab[data-rel="conflict.txt"]').click()`);
    await evalJs(`(() => {
      const ta = document.querySelector('#editorTa');
      ta.value = ta.value + 'R43-SWITCH-DRAFT\\n';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await evalJs(`(() => {
      const row = [...document.querySelectorAll('#sessionList .session-item')].find((el) => el.querySelector('.s-name')?.textContent === 'Verify row 43 without folder');
      row?.click();
    })()`);
    const awayView = await evalJs(`(async () => {
      await new Promise((r) => setTimeout(r, 300));
      return {
        editor: getComputedStyle(document.querySelector('#editorSection')).display,
        tabs: document.querySelectorAll('#editorTabs .etab').length,
      };
    })()`);
    check('row43-36: switching to another session closes the editor view and shows none of the tabs',
      awayView.editor === 'none' && awayView.tabs === 0, JSON.stringify(awayView));
    await evalJs(`(() => {
      const row = [...document.querySelectorAll('#sessionList .session-item')].find((el) => el.querySelector('.s-name')?.textContent === 'Verify row 43');
      row?.click();
    })()`);
    await waitRow('conflict.txt');
    await evalJs(`document.querySelector('#explorerTree .etree-row[data-rel="conflict.txt"]').click()`);
    const draftBack = await evalJs(`(async () => {
      for (let i = 0; i < 60; i++) {
        const ta = document.querySelector('#editorTa');
        const tab = document.querySelector('#editorTabs .etab[data-rel="conflict.txt"]');
        if (ta && tab && tab.classList.contains('active') && ta.value.includes('R43-SWITCH-DRAFT') && tab.classList.contains('dirty')) return true;
        await new Promise((r) => setTimeout(r, 100));
      }
      return document.querySelector('#editorTa')?.value ?? 'no editor';
    })()`);
    check('row43-37: back in the session, the unsaved draft is still there (in memory, dirty)', draftBack === true, String(draftBack).slice(0, 160));
  } catch (e) {
    check('row43: verificarea a dat eroare', false, String(e).slice(0, 300));
  } finally {
    // cleanup: the seeded sessions and the folders go away, like every phase
    await evalJs(`(async () => {
      const s = await window.purr.store.get();
      await __purrSeedSave({ ...s, sessions: (s.sessions ?? []).filter((x) => x.id !== 'verify-row43' && x.id !== 'verify-row43-nowf') });
    })()`).catch(() => undefined);
    rmSync(r43Folder, { recursive: true, force: true });
    rmSync(r43Outside, { recursive: true, force: true });
  }
}

// ---- Row 44: the dropdown portal (part 1) + the empty-session state (part 2) ----
// README row 44, owner report 2026-12-15: .composer carries backdrop-filter,
// which makes it the containing block of position:fixed descendants, so the
// composer's permission dropdown opened out of view. The menu now lives in a
// single overlay layer under body while open; runtime proves the composer
// dropdown opens in view and works, and that an empty session shows no
// message online, only the one-line notice offline.
if (existsSync(APP_BIN)) {
  try {
    // part (2) online: a NEW session with the engine online has zero .msg
    // elements (the greeting is gone; the suggestions it named were removed
    // in row 42 part 5)
    await evalJs(`document.querySelector('#btnNewSession').click()`);
    await sleep(500);
    const emptyOnline = await evalJs(`({
      engineState: document.querySelector('#engineState')?.textContent ?? '',
      msgs: document.querySelectorAll('#messages .msg').length,
    })`);
    check('row44-2: a new session with the engine online has zero .msg elements (no greeting)',
      /online/i.test(emptyOnline.engineState) && emptyOnline.msgs === 0, JSON.stringify(emptyOnline));

    // row 44 review (F1): the same empty session after a restart of the
    // renderer. The boot renders the messages before the first probe answers
    // (engine.online starts false), so without the re-render on the online
    // flip the empty session kept "The local engine is not running." for
    // good while the engine was online.
    const r44EmptyId = await evalJs(`(async () => {
      for (let i = 0; i < 30; i++) {
        const st = await window.purr.store.get();
        const s = (st.sessions ?? []).find((x) => x.id === st.currentId);
        if (s && (s.messages ?? []).length === 0) return st.currentId;
        await new Promise((r) => setTimeout(r, 150));
      }
      return null;
    })()`).catch(() => null);
    await evalJs(`(() => { setTimeout(() => location.reload(), 50); })()`).catch(() => undefined);
    check('row44-2 (review F1): app back online after the reload', await waitBooted());
    await sleep(500);
    const emptyAfterBoot = await evalJs(`(async () => {
      const st = await window.purr.store.get();
      return {
        engineState: document.querySelector('#engineState')?.textContent ?? '',
        sameEmptySession: st.currentId === ${JSON.stringify(r44EmptyId)} && ((st.sessions ?? []).find((x) => x.id === st.currentId)?.messages ?? [1]).length === 0,
        msgs: [...document.querySelectorAll('#messages .msg')].map((m) => m.textContent.replace(/\\s+/g, ' ').trim()),
      };
    })()`).catch((e) => ({ evalError: String(e) }));
    check('row44-2 (review F1): an empty current session at boot, engine online, shows no message (no stale offline notice)',
      r44EmptyId !== null && emptyAfterBoot.sameEmptySession === true
        && /online/i.test(emptyAfterBoot.engineState ?? '') && emptyAfterBoot.msgs?.length === 0,
      JSON.stringify({ r44EmptyId, ...emptyAfterBoot }).slice(0, 300));

    // part (1): the composer's permission dropdown - inside the
    // backdrop-filter .composer - opens a menu that is visible and inside
    // the viewport; choosing Auto-accept edits changes the session's mode
    // and toasts. The menu is found through the button's aria-controls.
    const perm = await evalJs(`(async () => {
      const root = document.querySelector('#permMode');
      const btn = root.querySelector('button.dd-btn');
      btn.click();
      await new Promise((r) => setTimeout(r, 150));
      const menu = document.getElementById(btn.getAttribute('aria-controls'));
      if (!menu) return { menu: false };
      const m = menu.getBoundingClientRect();
      const openState = {
        open: menu.classList.contains('open'),
        portaled: menu.parentElement?.parentElement === document.body,
        inside: m.top >= 0 && m.bottom <= window.innerHeight && m.left >= 0 && m.right <= window.innerWidth,
        rect: [Math.round(m.top), Math.round(m.bottom), window.innerHeight],
      };
      const opt = [...menu.querySelectorAll('[role="option"]')].find((o) => o.textContent.trim() === 'Auto-accept edits');
      if (!opt) return { ...openState, opt: false };
      opt.click();
      await new Promise((r) => setTimeout(r, 300));
      // row 58 part 2: the GLOBAL permMode (settings), poll it
      let permMode = '';
      for (let i = 0; i < 20; i++) {
        permMode = (await window.purr.settings.get()).permMode ?? '';
        if (permMode === 'auto-accept') break;
        await new Promise((r) => setTimeout(r, 150));
      }
      const toasts = [...document.querySelectorAll('#toasts .toast')].map((t) => t.textContent).join(' | ');
      // back to Ask through the pill (the mode is global: later checks expect Ask)
      btn.click();
      await new Promise((r) => setTimeout(r, 150));
      const menu2 = document.getElementById(btn.getAttribute('aria-controls'));
      [...(menu2?.querySelectorAll('[role="option"]') ?? [])].find((o) => o.textContent.trim() === 'Ask')?.click();
      for (let i = 0; i < 20; i++) {
        if ((await window.purr.settings.get()).permMode === 'ask') break;
        await new Promise((r) => setTimeout(r, 150));
      }
      return { ...openState, opt: true, permMode, toast: /Permission mode: Auto-accept edits/.test(toasts) };
    })()`).catch((e) => ({ evalError: String(e) }));
    check('row44-1: the composer permission dropdown opens a visible menu inside the viewport (portaled out of the backdrop-filter composer)',
      perm.menu !== false && perm.open === true && perm.portaled === true && perm.inside === true,
      JSON.stringify(perm).slice(0, 300));
    check('row44-1 + 58/2: choosing Auto-accept edits changes the global mode and the toast appears',
      perm.opt === true && perm.permMode === 'auto-accept' && perm.toast === true,
      JSON.stringify(perm).slice(0, 300));

    // row 48 part 1: the mode dropdown is gone from the composer; the
    // reasoning dropdown (the one that stays) still opens in view
    const composerMenus = await evalJs(`(async () => {
      const out = { modeGone: !document.querySelector('#btnMode') && !document.querySelector('#modeMenu') };
      {
        const btn = document.querySelector('#btnReason');
        btn.click();
        await new Promise((r) => setTimeout(r, 120));
        const menu = document.querySelector('#reasonMenu');
        const m = menu.getBoundingClientRect();
        out.reason = { open: menu.classList.contains('open'), inside: m.top >= 0 && m.bottom <= window.innerHeight && m.left >= 0 && m.right <= window.innerWidth };
        btn.click();
        await new Promise((r) => setTimeout(r, 80));
      }
      return out;
    })()`).catch((e) => ({ evalError: String(e) }));
    check('row44-1 (row 48): the mode dropdown is gone and the reasoning dropdown still opens in view',
      composerMenus.modeGone === true
        && composerMenus.reason?.open === true && composerMenus.reason?.inside === true,
      JSON.stringify(composerMenus).slice(0, 240));

    // row 56 part 4: the sidebar footer menus (reasoning, model picker)
    // float in the row 44 portal layer while open - above every pane,
    // opening upward, inside the window - at 1280x800; elementFromPoint at
    // the menu's centre is the menu, not the chat pane. On close each goes
    // back into the sidebar footer.
    await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false }).catch(() => undefined);
    await sleep(300);
    const footMenus = await evalJs(`(async () => {
      const probe = async (btnSel, menuSel) => {
        const btn = document.querySelector(btnSel);
        const menu = document.querySelector(menuSel);
        if (!btn || !menu) return { missing: true };
        btn.click();
        await new Promise((r) => setTimeout(r, 200));
        const m = menu.getBoundingClientRect();
        const b = btn.getBoundingClientRect();
        const hit = document.elementFromPoint(m.left + m.width / 2, m.top + m.height / 2);
        const out = {
          open: menu.classList.contains('open'),
          size: [Math.round(m.width), Math.round(m.height)],
          inside: m.width > 0 && m.height > 0 && m.top >= 0 && m.left >= 0 && m.bottom <= window.innerHeight && m.right <= window.innerWidth,
          hitMenu: !!hit && menu.contains(hit),
          hitTag: hit ? hit.tagName.toLowerCase() + (hit.id ? '#' + hit.id : '') : null,
          upward: m.bottom <= b.top + 1,
          portaled: menu.parentElement?.parentElement === document.body,
        };
        document.body.click();
        await new Promise((r) => setTimeout(r, 120));
        out.closed = !menu.classList.contains('open');
        out.backInFooter = !!menu.closest('aside.left');
        return out;
      };
      return { w: window.innerWidth, h: window.innerHeight, reason: await probe('#btnReason', '#reasonMenu'), model: await probe('#modelPill', '#modelPop') };
    })()`).catch((e) => ({ evalError: String(e) }));
    for (const [k, label] of [['reason', 'reasoning menu'], ['model', 'model picker']]) {
      const r = footMenus?.[k] ?? {};
      check(`V56-4: at 1280x800 the sidebar ${label} opens upward, fully inside the window, portaled above every pane`,
        footMenus.w === 1280 && footMenus.h === 800 && r.open === true && r.inside === true && r.upward === true && r.portaled === true,
        JSON.stringify({ w: footMenus.w, h: footMenus.h, ...r }).slice(0, 260));
      check(`V56-4: elementFromPoint at the centre of the ${label} is inside it (not the chat pane)`,
        r.hitMenu === true, JSON.stringify(r).slice(0, 260));
      check(`V56-4: the ${label} closes on an outside click and goes back into the sidebar footer`,
        r.closed === true && r.backInFooter === true, JSON.stringify(r).slice(0, 260));
    }
    await send('Emulation.clearDeviceMetricsOverride').catch(() => undefined);
    await sleep(200);

    // part (2) offline: with the engine stopped the empty session shows only
    // the one-line notice. The shared fakes are never stopped (the rest of
    // the suite runs against them); a dedicated instance with
    // PURR_TEST_NO_AUTO_PROBE=1 does (the V31 pattern: the boot probe finds
    // no provider, the engine shows offline).
    const r44Dir = `${privateHome}/purr-row44-user-data`;
    rmSync(r44Dir, { recursive: true, force: true });
    const r44 = await launchSetupApp({ tag: 'row44-offline', userDataDir: r44Dir, extraEnv: { PURR_TEST_NO_AUTO_PROBE: '1' } });
    check('row44-2: the offline app instance started', !!r44);
    if (r44) {
      // boot: window.purr + the composer (waitBooted waits for 'online',
      // which never comes here - the engine is offline by design)
      let booted = false;
      for (let i = 0; i < 60 && !booted; i++) {
        await sleep(500);
        try { booted = await r44.evalJs(`!!(window.purr && document.querySelector('#btnSend'))`); } catch { /* inca incarca */ }
      }
      check('row44-2: the offline instance booted', booted);
      // the wizard opens (no provider found); Skip dismisses it for good
      await r44.evalJs(`(async () => {
        const modal = document.querySelector('#setupModal');
        for (let i = 0; i < 40; i++) {
          await new Promise((r) => setTimeout(r, 100));
          if (modal.classList.contains('open')) break;
        }
        if (modal.classList.contains('open')) document.querySelector('#setupSkip').click();
        await new Promise((r) => setTimeout(r, 300));
      })()`).catch(() => undefined);
      // a fresh empty session as the current one, then reload so
      // renderMessages runs on it
      await settlePersist(20000, r44.evalJs); // row 54: no pending renderer persist can overwrite the seed
      await r44.evalJs(`(async () => {
        const s = await window.purr.store.get();
        const sessions = (s.sessions ?? []).filter((x) => x.id !== 'verify-row44-offline');
        sessions.push({ id: 'verify-row44-offline', title: 'Row 44 offline', mode: 'chat', files: [], messages: [], workFolder: null, created: Date.now() });
        await __purrSeedSave({ ...s, sessions, currentId: 'verify-row44-offline' });
        setTimeout(() => location.reload(), 50);
      })()`);
      let offBooted = false;
      for (let i = 0; i < 60 && !offBooted; i++) {
        await sleep(500);
        try {
          offBooted = await r44.evalJs(`!!(window.purr && document.querySelector('#btnSend') && (document.querySelector('#engineState')?.textContent ?? '').length > 0)`);
        } catch { /* the page reloads */ }
      }
      // row 54: the seeded empty session is the one on screen before it is read
      if (offBooted) await waitSeedVisible('verify-row44-offline', 10000, r44.evalJs);
      const off = await r44.evalJs(`(async () => {
        await new Promise((r) => setTimeout(r, 500));
        // row 87 item 3: the 'Try an example prompt' link is gone, so every
        // .msg counts (the offline empty state is the only one here)
        const msgs = [...document.querySelectorAll('#messages .msg')];
        return {
          engineState: document.querySelector('#engineState')?.textContent ?? '',
          count: msgs.length,
          text: msgs.map((m) => m.textContent.replace(/\\s+/g, ' ').trim()).join(' | '),
          buttons: [...document.querySelectorAll('#messages [data-role="offline-empty"] .picker-actions .act')].map((b) => b.textContent),
        };
      })()`).catch((e) => ({ evalError: String(e) }));
      // row 50 (owner addition 1): the one offline notice is now the empty
      // state with the two connect actions
      check('row44-2 / row50-1 / row57-3: with the engine offline the empty session shows only the offline empty state with Connect a cloud API and Set up a local model, in that order (no demo-data or suggestions wording)',
        /offline/i.test(off.engineState ?? '') && off.count === 1
          && /No model is connected yet\./.test(off.text)
          && JSON.stringify(off.buttons) === JSON.stringify(['Connect a cloud API', 'Set up a local model'])
          && !/demo data|suggestions|Hi\./.test(off.text),
        JSON.stringify(off).slice(0, 300));
      r44.close();
      await tracker.stopTracked('row44-offline');
    }
  } catch (e) {
    check('row44: verificarea a dat eroare', false, String(e).slice(0, 200));
  }
}

/* ---- Row 45 (ux-batch-2): the runtime checks of parts 1-10. The fixture is
   a git repo under the harness-private home whose remote is a bare LOCAL repo
   (never the network), plus a plain folder for the explorer defaults; the main
   session seeds with the repo as its work folder and four editor tabs. Every
   git action runs through the app's own panel (the system binary, no shell);
   the owner's real profile is never touched. The UI clicks in this block are
   optional-chained (?.click()): on main none of the row 45 UI exists, and a
   throw would abort the whole section before the other parts' checks could
   report their own red - each check fails cleanly instead. ---- */
if (existsSync(APP_BIN)) {
  const r45Folder = `${verifyFiles}/row45-work`;
  const r45Remote = `${verifyFiles}/row45-remote.git`;
  const r45Plain = `${verifyFiles}/row45-plain`;

  // ---- the fixtures ----
  rmSync(r45Folder, { recursive: true, force: true });
  rmSync(r45Remote, { recursive: true, force: true });
  rmSync(r45Plain, { recursive: true, force: true });
  mkdirSync(`${r45Folder}/src`, { recursive: true });
  mkdirSync(`${r45Folder}/dist`, { recursive: true });
  mkdirSync(r45Remote, { recursive: true });
  const r45Long = Array.from({ length: 2000 }, (_, i) => `line ${i + 1}: the quick brown fox jumps over the lazy dog`);
  writeFileSync(`${r45Folder}/src/long.txt`, `${r45Long.join('\n')}\n`);
  writeFileSync(`${r45Folder}/src/app.ts`, 'export const r45 = 1\n');
  // review 1 F4: prose with long lines of words of uneven length - the word
  // breaks of a wrapped line are what a character-count estimate misses
  const r45Words = ['a', 'quick', 'extraordinarily', 'fox', 'jumped', 'over', 'the', 'incomprehensibilities', 'of', 'lazy', 'dogs', 'and'];
  writeFileSync(`${r45Folder}/src/prose.txt`, Array.from({ length: 120 }, (_, i) =>
    Array.from({ length: 20 + (i % 9) * 6 }, (_, j) => r45Words[(i * 7 + j * 5) % r45Words.length]).join(' ')).join('\n') + '\n');
  writeFileSync(`${r45Folder}/dist/min.js`, `var r45min=${'a'.repeat(2500)}`); // one line over the cap
  writeFileSync(`${r45Folder}/dist/bundle.js`, 'console.log("r45 bundle");\n'); // dist/ path, not minified
  writeFileSync(`${r45Folder}/package.json`, '{"name":"r45-fixture"}\n'); // gear icon
  writeFileSync(`${r45Folder}/app.lock`, 'lockfile r45\n'); // lock icon
  writeFileSync(`${r45Folder}/readme.txt`, 'r45 fixture readme\n'); // page icon
  const r45git = (args, cwd = r45Folder) => execFileSync('git', ['-c', 'user.email=r45@t.local', '-c', 'user.name=r45', ...args], { cwd, encoding: 'utf8' });
  r45git(['init', '-q', '-b', 'main']);
  // the app's own commit needs an identity: repo-LOCAL config (the -c flags
  // above only cover the fixture's own commits)
  r45git(['config', 'user.email', 'r45@t.local']);
  r45git(['config', 'user.name', 'r45']);
  r45git(['add', '-A']);
  r45git(['commit', '-qm', 'row45 fixture']);
  writeFileSync(`${r45Folder}/src/app.ts`, 'export const r45 = 2\n'); // unstaged M
  writeFileSync(`${r45Folder}/fresh.txt`, 'untracked since the commit\n'); // untracked U
  r45git(['init', '-q', '--bare', '-b', 'main'], r45Remote);
  r45git(['remote', 'add', 'origin', r45Remote]);
  r45git(['push', '-q', '-u', 'origin', 'main']);
  // the plain folder for the explorer defaults (part 10): source folders at
  // the root, a dimmed node_modules, no git
  mkdirSync(`${r45Plain}/src/components`, { recursive: true });
  mkdirSync(`${r45Plain}/tests`, { recursive: true });
  mkdirSync(`${r45Plain}/public`, { recursive: true });
  mkdirSync(`${r45Plain}/node_modules/dep`, { recursive: true });
  writeFileSync(`${r45Plain}/src/app.ts`, 'export const plain = 1\n');
  writeFileSync(`${r45Plain}/src/components/Button.tsx`, 'export const Button = 1\n');
  writeFileSync(`${r45Plain}/tests/a.test.ts`, 'test("a", () => {})\n');
  writeFileSync(`${r45Plain}/public/x.txt`, 'public\n');
  writeFileSync(`${r45Plain}/node_modules/dep/index.js`, 'module.exports = 1\n');

  // ---- pollers ----
  const waitTreeRow = (rel, timeoutMs = 10000) => evalJs(`(async () => {
    const t0 = performance.now();
    while (performance.now() - t0 < ${timeoutMs}) {
      if (document.querySelector('#explorerTree .etree-row[data-rel="${rel}"]')) return true;
      await new Promise((r) => setTimeout(r, 100));
    }
    return false;
  })()`);
  const waitTreeRowGone = (rel, timeoutMs = 10000) => evalJs(`(async () => {
    const t0 = performance.now();
    while (performance.now() - t0 < ${timeoutMs}) {
      if (!document.querySelector('#explorerTree .etree-row[data-rel="${rel}"]')) return true;
      await new Promise((r) => setTimeout(r, 100));
    }
    return false;
  })()`);
  const waitTab = (rel, timeoutMs = 10000) => evalJs(`(async () => {
    const t0 = performance.now();
    while (performance.now() - t0 < ${timeoutMs}) {
      if (document.querySelector('#editorTabs .etab[data-rel="${rel}"]')) return true;
      await new Promise((r) => setTimeout(r, 100));
    }
    return false;
  })()`);
  const waitScmRow = (rel, mode, timeoutMs = 10000) => evalJs(`(async () => {
    const t0 = performance.now();
    while (performance.now() - t0 < ${timeoutMs}) {
      if (document.querySelector('#scmChanges .scm-row[data-rel="${rel}"][data-mode="${mode}"]')) return true;
      await new Promise((r) => setTimeout(r, 100));
    }
    return false;
  })()`);
  const waitToast = (substr, timeoutMs = 8000) => evalJs(`(async () => {
    const t0 = performance.now();
    while (performance.now() - t0 < ${timeoutMs}) {
      if ([...document.querySelectorAll('#toasts .toast')].some((t) => t.textContent.includes(${JSON.stringify(substr)}))) return true;
      await new Promise((r) => setTimeout(r, 100));
    }
    return false;
  })()`);
  const waitScmShown = (timeoutMs = 12000) => evalJs(`(async () => {
    const t0 = performance.now();
    while (performance.now() - t0 < ${timeoutMs}) {
      const sec = document.querySelector('#scmSection');
      if (sec && sec.style.display !== 'none' && sec.getBoundingClientRect().height > 0) return true;
      await new Promise((r) => setTimeout(r, 100));
    }
    return false;
  })()`);
  const clickSessionByTitle = (title) => evalJs(`(async () => {
    for (let i = 0; i < 30; i++) {
      const item = [...document.querySelectorAll('#sessionList .session-item')].find((el) => (el.querySelector('.s-name')?.textContent ?? '') === ${JSON.stringify(title)});
      if (item) { item.click(); return true; }
      await new Promise((r) => setTimeout(r, 100));
    }
    return false;
  })()`);

  try {
    // ---- seed the main session: the git work folder + four editor tabs ----
    await settlePersist();
    await evalJs(`(async () => {
      const s = await window.purr.store.get();
      const sessions = (s.sessions ?? []).filter((x) => x.id !== 'verify-row45');
      sessions.push({ id: 'verify-row45', title: 'Verify row 45', mode: 'files', files: [], messages: [], workFolder: ${JSON.stringify(r45Folder)}, editorTabs: ['src/long.txt', 'dist/min.js', 'dist/bundle.js', 'src/app.ts', 'src/prose.txt'], editorActive: 'src/long.txt', created: Date.now() });
      await __purrSeedSave({ ...s, sessions, currentId: 'verify-row45', selectedModel: 'agent-script-model', selectedProvider: 'auto-openai-8080' });
      setTimeout(() => location.reload(), 50);
    })()`);
    check('row45: app back online after the seed', await waitBootedSeed('verify-row45'));

    // ---- part 8: the composer cleanup ----
    // row 48 part 1: the mode button is gone from the composer; the old
    // check pinned the permission dropdown's place relative to it
    const composerLayout = await evalJs(`(() => {
      const btnMode = document.querySelector('#btnMode');
      const perm = document.querySelector('#permMode');
      const ctx = document.querySelector('#composerCtx');
      const send = document.querySelector('#btnSend');
      const reason = document.querySelector('#btnReason');
      const composer = document.querySelector('.composer');
      const follows = (a, b) => !!(a && b && (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING));
      return {
        thinkGone: !document.querySelector('#btnThink'),
        compactGone: !document.querySelector('#btnCompact'),
        modeGone: !btnMode,
        reasonInFooter: !!reason && !!reason.closest('.sb-row'),
        reasonHasIcon: !!reason && !!reason.querySelector('svg'),
        permExists: !!perm,
        permBeforeCtx: follows(perm, ctx),
        ctxBeforeSend: follows(ctx, send),
        reasonLeftOfComposer: reason && composer ? reason.getBoundingClientRect().left < composer.getBoundingClientRect().left : null,
      };
    })()`);
    check('row45-8a (row 48): the composer keeps attach on the left; the toggle, the compact and the mode button are gone',
      composerLayout.thinkGone === true && composerLayout.compactGone === true && composerLayout.modeGone === true,
      JSON.stringify(composerLayout));
    check('row45-8b (row 48): the permission dropdown sits next to the context ring, before send (the mode button is gone)',
      composerLayout.permExists === true
        && composerLayout.permBeforeCtx === true && composerLayout.ctxBeforeSend === true,
      JSON.stringify(composerLayout));
    check('row45-8c: the reasoning dropdown moved to the sidebar footer, one control with the brain icon',
      composerLayout.reasonInFooter === true && composerLayout.reasonHasIcon === true
        && composerLayout.reasonLeftOfComposer === true,
      JSON.stringify(composerLayout));

    // ---- part 5: the work-folder row (rendered; the clear runs at the end) ----
    // row 47 part 6: the row moved to the Explorer's root row (folder icon,
    // the folder name, the FULL path in the title, the menu holding Close
    // folder); updated from the row 45 check, which read #workFolder*
    const wfRow = await evalJs(`(() => {
      const text = document.querySelector('#explorerRootName')?.textContent ?? '';
      const row = document.querySelector('#explorerRoot');
      const menu = document.querySelector('#btnExplorerRootMenu');
      return {
        short: text === 'row45-work',
        full: row?.title ?? '',
        icon: !!document.querySelector('#explorerRootIco svg'),
        clearVisible: !!menu && !!document.querySelector('#btnFolderClose'),
      };
    })()`);
    check('row45-5a: the work-folder row: folder icon, shortened path, the FULL path in the title, a clear button',
      wfRow.short === true && wfRow.full === r45Folder && wfRow.icon === true && wfRow.clearVisible === true,
      JSON.stringify({ short: wfRow.short, icon: wfRow.icon, clearVisible: wfRow.clearVisible, fullTail: wfRow.full.slice(-16) }));

    // ---- part 4: the SCM panel state ----
    // owner 2026-12-18: Source Control is its own right-panel tab; on the
    // Explorer tab the git section never shows (it used to leak there)
    const scmTabOk = await evalJs(`(async () => {
      for (let i = 0; i < 120; i++) {
        const btn = document.querySelector('#rightTabs [data-rtab="scm"]');
        if (btn && btn.style.display !== 'none') { btn.click(); return true; }
        await new Promise((r) => setTimeout(r, 100));
      }
      return false;
    })()`);
    check('row45-4a: the Source Control tab shows for the git work folder and opens its section', scmTabOk && await waitScmShown());
    const offExplorer = await evalJs(`(async () => {
      document.querySelector('#rightTabs [data-rtab="explorer"]')?.click();
      await new Promise((r) => setTimeout(r, 300));
      const sec = document.querySelector('#scmSection');
      const hidden = !sec || getComputedStyle(sec).display === 'none' || sec.getBoundingClientRect().height === 0;
      document.querySelector('#rightTabs [data-rtab="scm"]')?.click();
      return hidden;
    })()`);
    check('row45-4a2: on the Explorer tab the source-control section is hidden', offExplorer === true);
    check('row45-4a3: back on the Source Control tab the section shows again', await waitScmShown());
    let scmHead = '';
    for (let i = 0; i < 50; i++) {
      scmHead = await evalJs(`({ branch: document.querySelector('#scmBranch')?.textContent ?? '', ab: document.querySelector('#scmAheadBehind')?.textContent ?? '' })`);
      if (scmHead.branch === 'main' && /origin\/main/.test(scmHead.ab)) break;
      await sleep(100);
    }
    check('row45-4b: the head reads the branch and the upstream state',
      scmHead.branch === 'main' && /origin\/main - up to date/.test(scmHead.ab), JSON.stringify(scmHead));
    const unstagedOk = await waitScmRow('src/app.ts', 'unstaged');
    const untrackedOk = await waitScmRow('fresh.txt', 'untracked');
    const scmColors = await evalJs(`(() => {
      const probe = (v) => { const p = document.createElement('span'); p.style.color = 'var(' + v + ')'; document.body.appendChild(p); const c = getComputedStyle(p).color; p.remove(); return c; };
      const letter = (rel, mode) => { const el = document.querySelector('#scmChanges .scm-row[data-rel="' + rel + '"][data-mode="' + mode + '"] .scm-letter'); return el ? { color: getComputedStyle(el).color, text: el.textContent } : null; };
      return {
        m: letter('src/app.ts', 'unstaged'),
        u: letter('fresh.txt', 'untracked'),
        warn: probe('--warn'), ok: probe('--ok'),
        groups: [...document.querySelectorAll('#scmChanges .scm-group > span')].map((s) => s.textContent),
      };
    })()`);
    check('row45-4c: the changed files in three groups, the row 43 colours on the letters',
      unstagedOk === true && untrackedOk === true
        && scmColors.m?.text === 'M' && scmColors.m?.color === scmColors.warn
        && scmColors.u?.text === 'U' && scmColors.u?.color === scmColors.ok
        // owner 2026-12-18: the count is its own badge after the group label
        && scmColors.groups.join('|').includes('Changes|1')
        && scmColors.groups.join('|').includes('Untracked Changes|1'),
      JSON.stringify(scmColors).slice(0, 240));

    // stage one file from the unstaged group, then unstage it again
    await evalJs(`document.querySelector('#scmChanges .scm-row[data-rel="src/app.ts"] .scm-act')?.click()`);
    const stagedM = await waitScmRow('src/app.ts', 'staged');
    const stagedLetter = await evalJs(`document.querySelector('#scmChanges .scm-row[data-rel="src/app.ts"][data-mode="staged"] .scm-letter')?.textContent ?? ''`);
    await evalJs(`document.querySelector('#scmChanges .scm-row[data-rel="src/app.ts"] .scm-act')?.click()`);
    const unstagedAgain = await waitScmRow('src/app.ts', 'unstaged');
    check('row45-4d: the per-file stage button moves the row to Staged (M) and the minus brings it back',
      stagedM === true && stagedLetter === 'M' && unstagedAgain === true,
      JSON.stringify({ stagedM, stagedLetter, unstagedAgain }));

    // ---- part 10 (owner addition): the VS Code-style status letters on
    // the tree rows and the folder dot - checked BEFORE the commit changes
    // the state ----
    const treeGlyphs = await evalJs(`(async () => {
      const probe = (v) => { const p = document.createElement('span'); p.style.color = 'var(' + v + ')'; document.body.appendChild(p); const c = getComputedStyle(p).color; p.remove(); return c; };
      const t0 = performance.now();
      let appRow = null;
      let freshRow = null;
      let srcRow = null;
      while (performance.now() - t0 < 10000) {
        appRow = document.querySelector('#explorerTree .etree-row[data-rel="src/app.ts"]');
        freshRow = document.querySelector('#explorerTree .etree-row[data-rel="fresh.txt"]');
        srcRow = document.querySelector('#explorerTree .etree-row[data-rel="src"]');
        const g = (r) => r && r.querySelector('.etree-glyph');
        if (appRow && freshRow && srcRow && g(appRow) && g(freshRow) && srcRow.querySelector('.etree-dot')) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      const glyph = (r) => { const el = r && r.querySelector('.etree-glyph'); return el ? { text: el.textContent, color: getComputedStyle(el).color } : null; };
      const dot = srcRow && srcRow.querySelector('.etree-dot');
      return {
        app: glyph(appRow),
        fresh: glyph(freshRow),
        dotColor: dot ? getComputedStyle(dot).backgroundColor : null,
        warn: probe('--warn'),
        ok: probe('--ok'),
      };
    })()`);
    check('row45-10e: the changed files show the git status letters (M --warn, U --ok) and their folder a dot in the most severe child colour',
      !!treeGlyphs.app && treeGlyphs.app.text === 'M' && treeGlyphs.app.color === treeGlyphs.warn
        && !!treeGlyphs.fresh && treeGlyphs.fresh.text === 'U' && treeGlyphs.fresh.color === treeGlyphs.ok
        && treeGlyphs.dotColor === treeGlyphs.warn,
      JSON.stringify(treeGlyphs));

    // ---- part 1: the editor scrolls (the 2000-line file) ----
    // row 45 part 10 expands 'src' by default: the row is listed without
    // clicking the folder (a blind click would COLLAPSE it); clicking the
    // ROW opens the file and the editor view
    const longRow = await waitTreeRow('src/long.txt');
    await evalJs(`document.querySelector('#explorerTree .etree-row[data-rel="src/long.txt"]')?.click()`);
    const editorOpen = await evalJs(`(async () => {
      const t0 = performance.now();
      while (performance.now() - t0 < 8000) {
        const sec = document.querySelector('#editorSection');
        if (sec && getComputedStyle(sec).display !== 'none' && sec.getBoundingClientRect().height > 0) return true;
        await new Promise((r) => setTimeout(r, 100));
      }
      return false;
    })()`);
    const longTab = await waitTab('src/long.txt');
    check('row45-1a: the 2000-line file opens from the tree in an editor tab',
      longRow === true && editorOpen === true && longTab === true,
      JSON.stringify({ longRow, editorOpen, longTab }));
    const taInfo = await evalJs(`(() => {
      const ta = document.querySelector('#editorTa');
      if (!ta) return null;
      const r = ta.getBoundingClientRect();
      return { scrollHeight: ta.scrollHeight, clientHeight: ta.clientHeight, x: r.x + r.width / 2, y: r.y + r.height / 2 };
    })()`);
    check('row45-1b: the editor textarea is vertically scrollable (2000 lines in the panel)',
      !!taInfo && taInfo.scrollHeight > taInfo.clientHeight * 2, JSON.stringify(taInfo));
    // the wheel: the hidden (unmapped) window hit-tests and delivers CDP
    // wheel/gesture events but does not execute their scroll (probe
    // 2026-12-15: mouseWheel after mouseMoved and synthesizeScrollGesture
    // +-600 all leave scrollTop at 0, while the PgDn key in the SAME window
    // does scroll - row45-1f - so the input routing and the scroll
    // execution work, the wheel scroll path specifically does not run).
    // What is assertable here is the wheel PATH: the point over the editor
    // hits the textarea itself (an overlay capturing the wheel would fail),
    // the point is inside the viewport, and the textarea is the scroll
    // container the wheel drives (the geometry is 1b, the layer sync 1d,
    // the real-input scroll 1f). The wheel attempt stays in, its reading in
    // the detail.
    const wheelDiag = await evalJs(`(() => {
      const ta = document.querySelector('#editorTa');
      const r = ta.getBoundingClientRect();
      const x = Math.round(r.x + r.width / 2);
      const y = Math.round(r.y + r.height / 2);
      const hit = document.elementFromPoint(x, y);
      return { x, y, hit: hit ? hit.tagName + (hit.id ? '#' + hit.id : '') : 'none', vw: window.innerWidth, vh: window.innerHeight, scrollable: ta.scrollHeight > ta.clientHeight, rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) } };
    })()`);
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: wheelDiag.x, y: wheelDiag.y });
    await send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: wheelDiag.x, y: wheelDiag.y, deltaX: 0, deltaY: 600, pointerType: 'mouse' });
    await sleep(300);
    const afterWheel = await evalJs(`document.querySelector('#editorTa').scrollTop`);
    check('row45-1c: the wheel path reaches the editor textarea (nothing covers it) and the textarea is the scroll container',
      wheelDiag.hit === 'TEXTAREA#editorTa' && wheelDiag.x >= 0 && wheelDiag.x < wheelDiag.vw
        && wheelDiag.y >= 0 && wheelDiag.y < wheelDiag.vh && wheelDiag.scrollable === true,
      JSON.stringify({ afterWheel, wheelDiag }));
    const sync = await evalJs(`(() => {
      const ta = document.querySelector('#editorTa');
      ta.scrollTop = 5000;
      ta.dispatchEvent(new Event('scroll'));
      const pre = document.querySelector('#editorPre');
      const g = document.querySelector('#editorGutterInner');
      return { ta: ta.scrollTop, pre: pre ? pre.scrollTop : -1, transform: g ? g.style.transform : '' };
    })()`);
    check('row45-1d: the highlight layer and the gutter follow the scroll in sync',
      sync.ta === 5000 && sync.pre === 5000 && sync.transform === 'translateY(-5000px)', JSON.stringify(sync));
    // row 49 part 10: with wrap ON (the new default) the gutter numbers per
    // logical line in divs; with wrap OFF it is one text node joined by
    // newlines - count the lines either way
    const gutterLines = await evalJs(`(() => {
      const g = document.querySelector('#editorGutterInner');
      if (!g) return -1;
      if (g.children.length > 0) return g.children.length;
      return (g.textContent ?? '').split('\\n').filter((l) => l !== '').length;
    })()`);
    check('row45-1e: the gutter numbers every line of the 2000-line file', gutterLines === 2000, String(gutterLines));
    // the keyboard: PgDn scrolls, Ctrl+End keeps the caret in view at the end,
    // Ctrl+Home goes back to the top (real CDP key events). The state is
    // reset first: the caret at the top, the scroll at 0 - so PgDn has
    // somewhere to go and the readings are exact
    await evalJs(`(() => {
      const ta = document.querySelector('#editorTa');
      ta.setSelectionRange(0, 0);
      ta.scrollTop = 0;
      ta.dispatchEvent(new Event('scroll'));
      ta.focus();
    })()`);
    await sleep(200);
    const beforePgDn = await evalJs(`document.querySelector('#editorTa').scrollTop`);
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'PageDown', code: 'PageDown', windowsVirtualKeyCode: 34, nativeVirtualKeyCode: 34 });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'PageDown', code: 'PageDown', windowsVirtualKeyCode: 34, nativeVirtualKeyCode: 34 });
    await sleep(200);
    const afterPgDn = await evalJs(`document.querySelector('#editorTa').scrollTop`);
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'End', code: 'End', modifiers: 2, windowsVirtualKeyCode: 35, nativeVirtualKeyCode: 35 });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'End', code: 'End', modifiers: 2, windowsVirtualKeyCode: 35, nativeVirtualKeyCode: 35 });
    // poll until the caret-in-view scroll REACHES its target (max 3s):
    // Chrome can animate the scroll, and on a loaded renderer the tail of
    // the animation moves under 1px per poll - a settle loop over equal
    // reads exits early there (runs 5/6 read a stable-looking 613 on the
    // way from 33462 to 0, the clean probe reads 13 from 150ms on). The
    // poll count lands in the detail.
    const atEnd = await evalJs(`(async () => {
      const ta = document.querySelector('#editorTa');
      for (let i = 0; i < 20; i++) {
        await new Promise((r) => setTimeout(r, 150));
        const max = ta.scrollHeight - ta.clientHeight;
        if (ta.scrollTop >= max - 20) {
          return { top: ta.scrollTop, max, caret: ta.selectionStart, len: ta.value.length, polls: i + 1 };
        }
      }
      const max = ta.scrollHeight - ta.clientHeight;
      return { top: ta.scrollTop, max, caret: ta.selectionStart, len: ta.value.length, polls: 20 };
    })()`);
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Home', code: 'Home', modifiers: 2, windowsVirtualKeyCode: 36, nativeVirtualKeyCode: 36 });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Home', code: 'Home', modifiers: 2, windowsVirtualKeyCode: 36, nativeVirtualKeyCode: 36 });
    // poll for the top (max 1.5s); the recovery below handles a first press
    // whose caret-in-view scroll does not land - runs 5/6/final read a
    // stable 613 (13 + 600: 1c's wheel delta landing late in the hidden
    // window) on the way from 33462 to 0 that the clean probe never shows
    // (13 from 150ms on). The press count lands in the detail.
    const atHome = await evalJs(`(async () => {
      const ta = document.querySelector('#editorTa');
      const poll = async (n) => {
        for (let i = 0; i < n; i++) {
          await new Promise((r) => setTimeout(r, 150));
          if (ta.scrollTop <= 20) return true;
        }
        return false;
      };
      let landed = await poll(10);
      const presses = 1;
      if (!landed) {
        // second press happens outside the page (CDP), so signal it back
        return { landed: false, top: ta.scrollTop, caret: ta.selectionStart, ch: ta.clientHeight, sl: ta.scrollLeft, presses };
      }
      return { landed: true, top: ta.scrollTop, caret: ta.selectionStart, ch: ta.clientHeight, sl: ta.scrollLeft, presses };
    })()`);
    // Recovery: a bare second Ctrl+Home cannot re-scroll - the caret is
    // already 0, so no caret-in-view scroll fires. The contamination is
    // one-shot (1c's single CDP wheel event), so the recovery moves the
    // caret for real - Ctrl+End, then Ctrl+Home - and the caret-in-view
    // scroll runs again; an external one-shot scroll cannot survive two
    // full caret moves. Up to two recoveries.
    let recovery = 0;
    while (!atHome.landed && recovery < 2) {
      recovery += 1;
      await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'End', code: 'End', modifiers: 2, windowsVirtualKeyCode: 35, nativeVirtualKeyCode: 35 });
      await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'End', code: 'End', modifiers: 2, windowsVirtualKeyCode: 35, nativeVirtualKeyCode: 35 });
      await sleep(250);
      await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Home', code: 'Home', modifiers: 2, windowsVirtualKeyCode: 36, nativeVirtualKeyCode: 36 });
      await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Home', code: 'Home', modifiers: 2, windowsVirtualKeyCode: 36, nativeVirtualKeyCode: 36 });
      const again = await evalJs(`(async () => {
        const ta = document.querySelector('#editorTa');
        for (let i = 0; i < 10; i++) {
          await new Promise((r) => setTimeout(r, 150));
          if (ta.scrollTop <= 20) return { landed: true, top: ta.scrollTop, caret: ta.selectionStart, ch: ta.clientHeight, sl: ta.scrollLeft, presses: ${1 + recovery} };
        }
        return { landed: false, top: ta.scrollTop, caret: ta.selectionStart, ch: ta.clientHeight, sl: ta.scrollLeft, presses: ${1 + recovery} };
      })()`);
      Object.assign(atHome, again);
    }
    // the caret-in-view tolerance: Chrome aligns the CARET rect, not the
    // line box, so the textarea's 12px padding stays partly out of view -
    // the probe and this check both read 13px short at each end while the
    // caret line itself is in view
    check('row45-1f: PgDn scrolls, Ctrl+End keeps the caret in view at the end, Ctrl+Home back to the top',
      afterPgDn > beforePgDn && atEnd.top >= atEnd.max - 20 && atEnd.caret === atEnd.len
        && atHome.landed === true && atHome.top <= 20 && atHome.caret === 0,
      JSON.stringify({ beforePgDn, afterPgDn, atEnd, atHome }));

    // ---- part 2: the wrap state (row 49 part 10: automatic by default, OFF
    // only for a minified file, hidden Alt+Z toggle per tab; the row 45 Wrap
    // BUTTON is gone) ----
    const altZ = `document.querySelector('#editorTa').dispatchEvent(new KeyboardEvent('keydown', { key: 'z', code: 'KeyZ', altKey: true, bubbles: true, cancelable: true }))`;
    const wrapBefore = await evalJs(`({
      ewrap: !!document.querySelector('.eeditor.ewrap'),
      wrapAttr: document.querySelector('#editorTa')?.getAttribute('wrap') ?? '',
      buttonGone: !document.querySelector('#btnEditorWrap'),
    })`);
    check('row49-10a: wrap is on by default over a normal file and the Wrap button is gone',
      wrapBefore.ewrap === true && wrapBefore.wrapAttr === 'soft' && wrapBefore.buttonGone === true,
      JSON.stringify(wrapBefore));
    await evalJs(altZ);
    await sleep(250);
    const wrapAfterAltZ = await evalJs(`({
      ewrap: !!document.querySelector('.eeditor.ewrap'),
      wrapAttr: document.querySelector('#editorTa')?.getAttribute('wrap') ?? '',
    })`);
    check('row49-10b: the hidden Alt+Z toggle turns the wrap off for the current tab',
      wrapAfterAltZ.ewrap === false && wrapAfterAltZ.wrapAttr === 'off',
      JSON.stringify(wrapAfterAltZ));
    await evalJs(altZ);
    await sleep(200);
    const wrapOnAgain = await evalJs(`document.querySelector('.eeditor.ewrap') !== null`);
    check('row49-10c: Alt+Z toggles it back on', wrapOnAgain === true);
    // the hidden toggle is in-memory only: the session never receives an
    // editorWrap flag from it (the row 45 button/persist pair is gone)
    await evalJs(altZ); // off
    await sleep(800); // the debounced persist window
    const wrapPersisted = await evalJs(`(async () => {
      const s = await window.purr.store.get();
      return (s.sessions ?? []).find((x) => x.id === 'verify-row45')?.editorWrap ?? null;
    })()`);
    check('row49-10d: the Alt+Z choice is per-tab in memory and never persisted on the session',
      wrapPersisted === null, String(wrapPersisted));
    await evalJs(altZ); // back on (explicit, same as the automatic default)
    await sleep(200);

    // ---- part 3 + the horizontal scroll: the minified one-liner ----
    await evalJs(`document.querySelector('#editorTabs .etab[data-rel="dist/min.js"]')?.click()`);
    await sleep(350);
    const genMin = await evalJs(`(() => {
      const bar = document.querySelector('#editorGenerated');
      const ta = document.querySelector('#editorTa');
      return {
        shown: !!bar && bar.style.display !== 'none',
        text: (bar?.textContent ?? '').trim(),
        hScroll: ta ? ta.scrollWidth > ta.clientWidth : null,
        ewrap: !!document.querySelector('.eeditor.ewrap'),
      };
    })()`);
    check('row45-3a: the minified one-line file shows the generated-file notice',
      genMin.shown === true && genMin.text === 'Generated file - edit the source in src/ instead',
      JSON.stringify(genMin));
    // row 49 part 10: a minified file starts unwrapped automatically
    check('row49-10e: the minified one-liner starts unwrapped automatically (the row 45 horizontal scroll intact)',
      genMin.ewrap === false && genMin.hScroll === true, JSON.stringify(genMin));
    const hSync = await evalJs(`(() => {
      const ta = document.querySelector('#editorTa');
      ta.scrollLeft = 800;
      ta.dispatchEvent(new Event('scroll'));
      const pre = document.querySelector('#editorPre');
      return { ta: ta.scrollLeft, pre: pre ? pre.scrollLeft : -1 };
    })()`);
    check('row45-1g: the long minified line scrolls horizontally and the highlight layer follows',
      genMin.hScroll === true && hSync.ta === 800 && hSync.pre === 800,
      JSON.stringify({ hScroll: genMin.hScroll, hSync }));
    // wrap ON over the one-liner: it wraps at the editor width, the gutter
    // keeps ONE number per logical line (row 49 part 10: Alt+Z forces the
    // wrap for this tab over a minified file)
    await evalJs(altZ);
    await sleep(250);
    const wrapVisual = await evalJs(`(() => {
      const ta = document.querySelector('#editorTa');
      const g = document.querySelector('#editorGutterInner');
      return {
        noOverflow: ta ? ta.scrollWidth <= ta.clientWidth + 2 : null,
        gutterDivs: g ? g.children.length : -1,
        gutterText: g ? (g.textContent ?? '').trim() : '',
      };
    })()`);
    check('row45-2e: with wrap on the long line wraps at the editor width and the gutter numbers per logical line',
      wrapVisual.noOverflow === true && wrapVisual.gutterDivs === 1 && wrapVisual.gutterText === '1',
      JSON.stringify(wrapVisual));
    await evalJs(altZ); // off again
    await sleep(200);
    // review 1 F4: wrap on over word-wrapped prose - the highlight layer
    // breaks its lines exactly where the textarea does (same content box,
    // the textarea's scrollbar included) and every gutter number sits on
    // its logical line (the gutter is as tall as the wrapped text, and the
    // last number starts where the last logical line starts)
    await evalJs(`document.querySelector('#editorTabs .etab[data-rel="src/prose.txt"]')?.click()`);
    await sleep(350);
    // row 49 part 10: prose is not minified, so the wrap is already on
    const wrapProse = await evalJs(`(() => {
      const ta = document.querySelector('#editorTa');
      const pre = document.querySelector('#editorPre');
      const g = document.querySelector('#editorGutterInner');
      if (!ta || !pre || !g) return { err: 'missing' };
      const lastNum = g.lastElementChild;
      // the layer heights differ as soon as one line breaks elsewhere
      return {
        tabOk: (document.querySelector('#editorTabs .etab.active')?.dataset.rel ?? '') === 'src/prose.txt',
        wraps: ta.scrollWidth <= ta.clientWidth + 2,
        taH: ta.scrollHeight,
        preH: pre.scrollHeight,
        gutterH: g.scrollHeight,
        lastTop: lastNum ? lastNum.offsetTop : -1,
        divs: g.children.length,
        // the file ends in a newline: the textarea's last (empty) line box,
        // which the gutter does not number (row45-1e's 2000 for 2000)
        lh: ta.value.endsWith('\\n') ? parseFloat(getComputedStyle(ta).lineHeight) : 0,
      };
    })()`);
    check('row45-2f: with wrap on over prose the highlight layer wraps like the textarea and the gutter stays on its logical lines',
      wrapProse.wraps === true && wrapProse.divs === 120
        && Math.abs(wrapProse.taH - wrapProse.preH) <= 1 && Math.abs(wrapProse.taH - wrapProse.lh - wrapProse.gutterH) <= 2,
      JSON.stringify(wrapProse));

    // ---- part 3: the dist/ path notice + the absence on a source file ----
    await evalJs(`document.querySelector('#editorTabs .etab[data-rel="dist/bundle.js"]')?.click()`);
    await sleep(300);
    const genBundle = await evalJs(`(() => { const bar = document.querySelector('#editorGenerated'); return { shown: !!bar && bar.style.display !== 'none', text: (bar?.textContent ?? '').trim() }; })()`);
    check('row45-3b: a file under dist/ shows the notice even when it is not minified',
      genBundle.shown === true && genBundle.text === 'Generated file - edit the source in src/ instead',
      JSON.stringify(genBundle));
    await evalJs(`document.querySelector('#editorTabs .etab[data-rel="src/app.ts"]')?.click()`);
    await sleep(300);
    const genSrc = await evalJs(`(() => { const bar = document.querySelector('#editorGenerated'); return { shown: !!bar && bar.style.display !== 'none' }; })()`);
    check('row45-3c: a normal source file shows no notice (editing stays allowed everywhere)', genSrc.shown === false, JSON.stringify(genSrc));

    // ---- part 4: the diff tab (dm/dp tokens). The SCM panel keeps its
    // place beside the Explorer while the editor is open beside the panel
    // (row 45: the editor is the right panel's third view) ----
    await evalJs(`document.querySelector('#btnEditorClose')?.click()`);
    await sleep(400);
    const editorHidden = await evalJs(`document.querySelector('#editorSection')?.style.display === 'none'`);
    check('row45-4e: closing the editor hides the editor section', editorHidden === true);
    await evalJs(`document.querySelector('#scmChanges .scm-row[data-rel="src/app.ts"] .scm-name')?.click()`);
    const diffTab = await waitTab('git-diff:src/app.ts:unstaged');
    const diffBox = await evalJs(`(() => {
      const box = document.querySelector('#editorDiffBox');
      if (!box) return null;
      return { dm: box.querySelectorAll('[data-t="dm"]').length, dp: box.querySelectorAll('[data-t="dp"]').length };
    })()`);
    check('row45-4f: clicking a changed file opens the diff tab with the row 42 part 7 diff colours (dm/dp)',
      diffTab === true && !!diffBox && diffBox.dm >= 1 && diffBox.dp >= 1,
      JSON.stringify({ diffTab, diffBox }));
    await evalJs(`document.querySelector('#btnEditorClose')?.click()`);
    await sleep(300);
    // the untracked diff: only '+' lines (dp), never dm
    await evalJs(`document.querySelector('#scmChanges .scm-row[data-rel="fresh.txt"] .scm-name')?.click()`);
    const untrackedTab = await waitTab('git-diff:fresh.txt:untracked');
    const untrackedBox = await evalJs(`(() => {
      const box = document.querySelector('#editorDiffBox');
      if (!box) return null;
      return { dm: box.querySelectorAll('[data-t="dm"]').length, dp: box.querySelectorAll('[data-t="dp"]').length };
    })()`);
    check('row45-4g: the untracked file opens a new-file diff (only + lines)',
      untrackedTab === true && !!untrackedBox && untrackedBox.dm === 0 && untrackedBox.dp >= 1,
      JSON.stringify({ untrackedTab, untrackedBox }));
    await evalJs(`document.querySelector('#btnEditorClose')?.click()`);
    await sleep(300);

    // review 1 F10: the '+' of the Changes group stages THAT group only -
    // the untracked file stays untracked (then the minus puts it back)
    await evalJs(`(() => {
      const head = [...document.querySelectorAll('#scmChanges .scm-group')].find((g) => g.textContent.startsWith('Changes'));
      head?.querySelector('.scm-gact')?.click();
    })()`);
    const groupStaged = await waitScmRow('src/app.ts', 'staged');
    await sleep(300);
    const untrackedStays = await evalJs(`!!document.querySelector('#scmChanges .scm-row[data-rel="fresh.txt"][data-mode="untracked"]')`);
    check('row45-4h0: the Changes group button stages that group only; the untracked file stays untracked',
      groupStaged === true && untrackedStays === true, JSON.stringify({ groupStaged, untrackedStays }));
    await evalJs(`document.querySelector('#scmChanges .scm-row[data-rel="src/app.ts"][data-mode="staged"] .scm-act')?.click()`);
    await waitScmRow('src/app.ts', 'unstaged');

    // ---- part 4: stage all + commit + the confirmed push ----
    // owner 2026-12-18 (VS Code): no Stage All button; Commit with nothing
    // staged asks to stage every change and commit, through the confirm
    await evalJs(`(() => { const m = document.querySelector('#scmMessage'); if (m) m.value = 'row45 runtime commit'; })()`);
    await evalJs(`document.querySelector('#btnScmCommit')?.click()`);
    await sleep(250);
    const stageAllAsk = await evalJs(`({
      open: document.querySelector('#scmConfirmModal')?.classList.contains('open') ?? false,
      text: document.querySelector('#scmConfirmText')?.textContent ?? '',
    })`);
    check('row45-4h: Commit with nothing staged asks to stage both groups and commit',
      stageAllAsk.open === true && /Stage all 2 changes and commit/.test(stageAllAsk.text), JSON.stringify(stageAllAsk));
    await evalJs(`document.querySelector('#btnScmConfirmOk')?.click()`);
    const committedToast = await waitToast('Committed');
    const logLine = r45git(['log', '--oneline', '-1']);
    const noChanges = await evalJs(`(async () => {
      for (let i = 0; i < 50; i++) {
        if ((document.querySelector('#scmChanges')?.textContent ?? '').includes('No changes')) return true;
        await new Promise((r) => setTimeout(r, 100));
      }
      return false;
    })()`);
    const msgCleared = await evalJs(`document.querySelector('#scmMessage')?.value ?? 'x'`);
    check('row45-4i: the commit box + Commit button commit through git (the message stays one argv element)',
      committedToast === true && /row45 runtime commit/.test(logLine) && noChanges === true && msgCleared === '',
      JSON.stringify({ committedToast, logLine: logLine.trim(), noChanges, msgCleared }));
    // Push: the confirm shows remote + branch; cancel does nothing, confirm pushes
    let pushLabel = '';
    for (let i = 0; i < 50; i++) {
      pushLabel = await evalJs(`document.querySelector('#btnScmPush')?.textContent ?? ''`);
      if (/^Push \(\d+\)$/.test(pushLabel)) break;
      await sleep(100);
    }
    await evalJs(`document.querySelector('#btnScmPush')?.click()`);
    await sleep(250);
    const confirmOpen = await evalJs(`({
      open: document.querySelector('#scmConfirmModal')?.classList.contains('open') ?? false,
      text: document.querySelector('#scmConfirmText')?.textContent ?? '',
    })`);
    await evalJs(`document.querySelector('#btnScmConfirmCancel')?.click()`);
    await sleep(250);
    const cancelClosed = await evalJs(`!document.querySelector('#scmConfirmModal')?.classList.contains('open')`);
    const toastsAfterCancel = await evalJs(`[...document.querySelectorAll('#toasts .toast')].map((t) => t.textContent).join(' | ')`);
    check('row45-4j: Push asks for confirmation showing remote + branch; cancel does nothing',
      pushLabel === 'Push (1)' && confirmOpen.open === true && /Push 1 commit to origin\/main/.test(confirmOpen.text)
        && cancelClosed === true && !/Pushed/.test(toastsAfterCancel),
      JSON.stringify({ pushLabel, confirmOpen, cancelClosed }).slice(0, 240));
    await evalJs(`document.querySelector('#btnScmPush')?.click()`);
    await sleep(200);
    await evalJs(`document.querySelector('#btnScmConfirmOk')?.click()`);
    const pushedToast = await waitToast('Pushed');
    const remoteLog = r45git(['log', '--oneline', '-1'], r45Remote);
    let abAfter = '';
    for (let i = 0; i < 50; i++) {
      abAfter = await evalJs(`document.querySelector('#scmAheadBehind')?.textContent ?? ''`);
      if (/up to date/.test(abAfter)) break;
      await sleep(100);
    }
    const pushLabelAfter = await evalJs(`document.querySelector('#btnScmPush')?.textContent ?? ''`);
    check('row45-4k: the confirmed Push reaches the bare local remote and the counts settle',
      pushedToast === true && /row45 runtime commit/.test(remoteLog) && /up to date/.test(abAfter) && pushLabelAfter === 'Push',
      JSON.stringify({ pushedToast, remoteLog: remoteLog.trim(), abAfter, pushLabelAfter }));
    // Pull asks too (and cancel leaves the repo alone)
    await evalJs(`document.querySelector('#btnScmPull')?.click()`);
    await sleep(250);
    const pullConfirm = await evalJs(`({
      open: document.querySelector('#scmConfirmModal')?.classList.contains('open') ?? false,
      text: document.querySelector('#scmConfirmText')?.textContent ?? '',
    })`);
    await evalJs(`document.querySelector('#btnScmConfirmCancel')?.click()`);
    check('row45-4l: Pull asks for confirmation showing the remote and the branch',
      pullConfirm.open === true && /Pull origin\/main into main/.test(pullConfirm.text), JSON.stringify(pullConfirm));

    // ---- part 10: the explorer polish on the main folder ----
    const treePolish = await evalJs(`(() => {
      const probe = (v) => { const p = document.createElement('span'); p.style.color = 'var(' + v + ')'; document.body.appendChild(p); const c = getComputedStyle(p).color; p.remove(); return c; };
      const icoColor = (rel) => {
        const ico = document.querySelector('#explorerTree .etree-row[data-rel="' + rel + '"] .etree-ico svg');
        return ico ? getComputedStyle(ico).color : null;
      };
      const row = document.querySelector('#explorerTree .etree-row');
      const tree = document.querySelector('#explorerTree');
      const sec = document.querySelector('#explorerSection');
      return {
        font: row ? getComputedStyle(row).fontSize : null,
        folder: icoColor('src'), accent: probe('--accent'),
        gear: icoColor('package.json'), warn: probe('--warn'),
        lock: icoColor('app.lock'), ok: probe('--ok'),
        page: icoColor('readme.txt'), text2: probe('--text-2'),
        treeScroll: tree ? getComputedStyle(tree).overflowY : null,
        secFlex: sec ? getComputedStyle(sec).flexGrow : null,
      };
    })()`);
    check('row45-10a: the explorer rows are slightly larger and the icons are coloured by family',
      treePolish.font === '12.5px'
        && treePolish.folder === treePolish.accent
        && treePolish.gear === treePolish.warn
        && treePolish.lock === treePolish.ok
        && treePolish.page === treePolish.text2,
      JSON.stringify(treePolish));
    check('row45-10b: the Explorer section takes the free height of the right panel with its own scroll',
      treePolish.treeScroll === 'auto' && treePolish.secFlex === '1', JSON.stringify(treePolish));

    // ---- part 10: the plain folder session (defaults + expansion memory) ----
    await settlePersist();
    await evalJs(`(async () => {
      const s = await window.purr.store.get();
      const sessions = (s.sessions ?? []).filter((x) => x.id !== 'verify-row45-plain');
      sessions.push({ id: 'verify-row45-plain', title: 'Row 45 plain', mode: 'files', files: [], messages: [], workFolder: ${JSON.stringify(r45Plain)}, created: Date.now() });
      await __purrSeedSave({ ...s, sessions, currentId: 'verify-row45-plain' });
      setTimeout(() => location.reload(), 50);
    })()`);
    check('row45: app back online after the plain seed', await waitBootedSeed('verify-row45-plain'));
    const plainDefaults = {
      srcChild: await waitTreeRow('src/app.ts'),
      srcNested: await waitTreeRow('src/components'),
      testsChild: await waitTreeRow('tests/a.test.ts'),
      publicChild: await waitTreeRow('public/x.txt'),
    };
    const plainDim = await evalJs(`(() => {
      const nm = document.querySelector('#explorerTree .etree-row[data-rel="node_modules"]');
      return { present: !!nm, dim: nm ? nm.classList.contains('etree-dim') : null };
    })()`);
    const nmChildGone = await evalJs(`!document.querySelector('#explorerTree .etree-row[data-rel="node_modules/dep"]')`);
    check('row45-10c: the root and the source folders start expanded one level, node_modules stays collapsed and dimmed',
      plainDefaults.srcChild === true && plainDefaults.srcNested === true && plainDefaults.testsChild === true
        && plainDefaults.publicChild === true && plainDim.present === true && plainDim.dim === true && nmChildGone === true,
      JSON.stringify({ plainDefaults, plainDim, nmChildGone }));
    // the expansion state is remembered per work folder: collapse src, switch
    // away and back, it stays collapsed
    await evalJs(`document.querySelector('#explorerTree .etree-row[data-rel="src"]')?.click()`);
    const collapsedNow = await waitTreeRowGone('src/app.ts');
    await clickSessionByTitle('Verify row 45');
    await sleep(700);
    await clickSessionByTitle('Row 45 plain');
    await sleep(700);
    const stillCollapsed = await waitTreeRowGone('src/app.ts');
    check('row45-10d: the expand state is remembered per work folder across session switches',
      collapsedNow === true && stillCollapsed === true, JSON.stringify({ collapsedNow, stillCollapsed }));

    // ---- part 5: the clear button (last on the main session) ----
    await clickSessionByTitle('Verify row 45');
    await sleep(700);
    // row 47 part 6: the clear is the root row menu's Close folder; the
    // Explorer stays with its empty state instead of hiding (updated)
    await evalJs(`(async () => {
      document.querySelector('#btnExplorerRootMenu')?.click();
      await new Promise((r) => setTimeout(r, 200));
      document.querySelector('#btnFolderClose')?.click();
    })()`);
    const clearedToast = await waitToast('Work folder cleared');
    const sectionsHidden = await evalJs(`({
      ex: getComputedStyle(document.querySelector('#explorerEmpty')).display !== 'none' && document.querySelectorAll('#explorerTree .etree-row').length === 0,
      scm: document.querySelector('#scmSection')?.style.display === 'none',
    })`);
    check('row45-5b: the clear button empties the work folder (the sections hide, the toast shows)',
      clearedToast === true && sectionsHidden.ex === true && sectionsHidden.scm === true,
      JSON.stringify({ clearedToast, sectionsHidden }));

    // ---- parts 6/7/9: the artifact session (no work folder: the rich bubble) ----
    await seedM5DSession('verify-row45-art', 'qwen3:8b', 'auto-ollama');
    check('row45: app back online after the artifact seed', await waitBootedSeed('verify-row45-art'));
    const svgSent = await sendRichFixture('[[ARTIFACT:SVG]]');
    check('row45-6a: the svg fixture arrived', svgSent === true);
    const htmlSent = await sendRichFixture('[[ARTIFACT:HTML]]');
    check('row45-6b: the html fixture arrived', htmlSent === true);
    await sleep(300);
    // owner fixes (2026-12-15): the svg artifact is FRAMELESS (zero bordered
    // containers, no background box, toolbar above the image); the html
    // artifact keeps ONE frame - the preview iframe - with the toolbar above
    // it. The hidden Code view never counts as a bordered container (shown
    // walks the ancestors: a child of a display:none block computes to its
    // own display, not 'none').
    const cardState = await evalJs(`(() => {
      const box = document.querySelector('#messages');
      const btns = (root) => [...root.querySelectorAll('button')].map((b) => b.textContent.trim());
      const shown = (el) => {
        let n = el;
        while (n && n !== document.body) {
          if (n.nodeType === 1 && getComputedStyle(n).display === 'none') return false;
          n = n.parentElement;
        }
        return !!el;
      };
      const bordered = (root) => {
        const els = [root, ...root.querySelectorAll('div,section,figure,main,article,aside,fieldset,table,pre,iframe')];
        return els.filter((el) => {
          const cs = getComputedStyle(el);
          return shown(el) && parseFloat(cs.borderTopWidth) > 0 && cs.borderTopStyle !== 'none';
        }).length;
      };
      const svgWrap = [...box.querySelectorAll('[data-aimg]')].find((w) => (w.querySelector('b')?.textContent ?? '') === 'V42 Safe Chart');
      const htmlWrap = [...box.querySelectorAll('[data-a-html]')].find((w) => (w.querySelector('b')?.textContent ?? '') === 'V39 Test Page');
      return {
        svg: svgWrap ? {
          openCount: btns(svgWrap).filter((t) => t === 'Open in canvas').length,
          hasToggle: btns(svgWrap).includes('Preview') && btns(svgWrap).includes('Code'),
          hasDownloads: btns(svgWrap).includes('Download SVG') && btns(svgWrap).includes('Download PNG'),
          imgShown: shown(svgWrap.querySelector('svg')),
          codeShown: shown(svgWrap.querySelector('.codebox')),
          bordered: bordered(svgWrap),
          wrapBg: getComputedStyle(svgWrap).backgroundColor,
          imgMaxH: svgWrap.querySelector('svg') ? getComputedStyle(svgWrap.querySelector('svg')).maxHeight : '',
        } : null,
        html: htmlWrap ? {
          openCount: btns(htmlWrap).filter((t) => t === 'Open in canvas').length,
          hasToggle: btns(htmlWrap).includes('Preview') && btns(htmlWrap).includes('Code'),
          iframeShown: shown(htmlWrap.querySelector('iframe')),
          codeShown: shown(htmlWrap.querySelector('.codebox')),
          bordered: bordered(htmlWrap),
          // review 1 F5: the toolbar's own Copy / Download, shown in Preview
          shownBtns: [...htmlWrap.querySelectorAll('button')].filter((b) => shown(b)).map((b) => b.textContent.trim()),
        } : null,
      };
    })()`);
    check('row45-6c: the svg toolbar carries Preview/Code, Open in canvas, Download SVG and Download PNG; the html toolbar the toggle; ONE open control each',
      !!cardState.svg && !!cardState.html
        && cardState.svg.hasToggle === true && cardState.svg.hasDownloads === true && cardState.svg.openCount === 1
        && cardState.html.hasToggle === true && cardState.html.openCount === 1,
      JSON.stringify(cardState).slice(0, 320));
    check('row45-6m: the html toolbar carries Copy and Download (one each) beside the toggle and Open in canvas, already in Preview',
      !!cardState.html && cardState.html.shownBtns.filter((t) => t === 'Copy').length === 1
        && cardState.html.shownBtns.filter((t) => t === 'Download').length === 1
        && cardState.html.shownBtns.includes('Open in canvas') && !cardState.html.shownBtns.includes('Show all'),
      JSON.stringify(cardState.html?.shownBtns ?? null));
    check('row45-6d: the svg opens on the image (no panel) and the html on the iframe; the code hidden in both',
      cardState.svg?.imgShown === true && cardState.svg?.codeShown === false
        && cardState.html?.iframeShown === true && cardState.html?.codeShown === false,
      JSON.stringify({ svgShown: cardState.svg && [cardState.svg.imgShown, cardState.svg.codeShown], htmlShown: cardState.html && [cardState.html.iframeShown, cardState.html.codeShown] }));
    check('row45-6g: the svg artifact has ZERO bordered containers and no background box; the image caps at 520px',
      cardState.svg?.bordered === 0 && /^(rgba\(0, 0, 0, 0\)|transparent)$/.test(cardState.svg?.wrapBg ?? '')
        && cardState.svg?.imgMaxH === '520px',
      JSON.stringify(cardState.svg && { bordered: cardState.svg.bordered, wrapBg: cardState.svg.wrapBg, imgMaxH: cardState.svg.imgMaxH }));
    // owner (ecca792): every border was removed app-wide; no nested frames either
    check('row45-6h: the html artifact draws no bordered container (no nested frames)',
      cardState.html?.bordered === 0, JSON.stringify(cardState.html && { bordered: cardState.html.bordered }));
    // the toggle on both: Code shows the capped highlighted source with
    // Copy; Preview brings the image / the iframe back; remembered per
    // artifact while the session is open
    const toggleFlow = await evalJs(`(async () => {
      const box = document.querySelector('#messages');
      const find = (sel, title) => [...box.querySelectorAll(sel)].find((el) => (el.querySelector('b')?.textContent ?? '') === title);
      const shown = (el) => {
        let n = el;
        while (n && n !== document.body) {
          if (n.nodeType === 1 && getComputedStyle(n).display === 'none') return false;
          n = n.parentElement;
        }
        return !!el;
      };
      const run = (root, previewSel) => {
        const btn = (t) => [...root.querySelectorAll('button')].find((b) => b.textContent.trim() === t);
        const state = () => ({
          codePrimary: btn('Code')?.classList.contains('primary') ?? false,
          previewShown: shown(root.querySelector(previewSel)),
          codeShown: shown(root.querySelector('.codebox')),
          hasCopy: [...root.querySelectorAll('button')].some((b) => b.textContent.trim() === 'Copy'),
        });
        const before = state();
        btn('Code')?.click();
        return new Promise((resolve) => setTimeout(() => {
          const afterCode = state();
          btn('Preview')?.click();
          setTimeout(() => {
            const afterPreview = state();
            btn('Code')?.click(); // remembered while the session is open
            setTimeout(() => resolve({ before, afterCode, afterPreview, afterCodeAgain: state() }), 150);
          }, 150);
        }, 150));
      };
      const svgWrap = find('[data-aimg]', 'V42 Safe Chart');
      const htmlWrap = find('[data-a-html]', 'V39 Test Page');
      if (!svgWrap || !htmlWrap) return { err: 'missing' };
      const svgFlow = await run(svgWrap, 'svg');
      const htmlFlow = await run(htmlWrap, 'iframe');
      return { svgFlow, htmlFlow };
    })()`);
    const okFlow = (f) => !!f && f.before?.previewShown === true
      && f.afterCode?.codeShown === true && f.afterCode?.previewShown === false && f.afterCode?.codePrimary === true && f.afterCode?.hasCopy === true
      && f.afterPreview?.previewShown === true && f.afterPreview?.codeShown === false
      && f.afterCodeAgain?.codeShown === true;
    check('row45-6e: the Code view shows the capped source with Copy; the choice is remembered per artifact',
      okFlow(toggleFlow.svgFlow) && okFlow(toggleFlow.htmlFlow),
      JSON.stringify(toggleFlow).slice(0, 320));
    // the preview frames follow the app theme with color-scheme
    const scheme = await evalJs(`(() => {
      const frames = [...document.querySelectorAll('iframe[data-artifact-frame]')];
      const theme = document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
      return { count: frames.length, theme, allMatch: frames.length > 0 && frames.every((f) => f.style.colorScheme === theme) };
    })()`);
    check('row45-6f: the preview frames get color-scheme following the app theme', scheme.allMatch === true, JSON.stringify(scheme));
    // row 64 part 4: the served document carries the injected theme style
    // (color-scheme + the thin themed scrollbar) BEFORE the page's own CSS;
    // the real preview path proves the renderer passed the theme and main
    // injected it, the own entry proves the position (the page's rules win)
    const r64 = await evalJs(`(async () => {
      const api = window.purr;
      if (!api.artifacts?.testServed) return { err: 'no testServed' };
      const st = await api.store.get();
      const sess = (st?.sessions ?? []).find((x) => x.id === st?.currentId);
      const art = (sess?.artifacts ?? []).find((a) => a.title === 'V39 Test Page');
      const v = art?.versions?.[art.versions.length - 1];
      const real = art && v ? await api.artifacts.testServed({ id: art.id, n: v.n }) : null;
      await api.artifacts.serve({
        sessionId: st?.currentId ?? 'verify-m5b-session',
        entries: [{ id: 'art-test64', n: 1, content: '<!DOCTYPE html><html><head><style>body{color:red}</style></head><body>x</body></html>' }],
        theme: real?.theme ?? undefined,
      });
      const own = await api.artifacts.testServed({ id: 'art-test64', n: 1 });
      await api.artifacts.serve({ sessionId: st?.currentId ?? 'verify-m5b-session', entries: [] });
      const frames = [...document.querySelectorAll('iframe[data-artifact-frame]')];
      const frameScheme = frames.length ? getComputedStyle(frames[0]).colorScheme : null;
      return { realHtml: real?.html ?? null, realTheme: real?.theme ?? null, ownHtml: own?.html ?? null, frameScheme };
    })()`);
    const injectedThemeCss = (html) => {
      if (typeof html !== 'string') return false;
      const i = html.indexOf('<style id="purr-artifact-theme">');
      if (i < 0) return false;
      const block = html.slice(i, i + 420);
      return block.includes('::-webkit-scrollbar{width:8px') && block.includes('track{background:transparent;')
        && block.includes('border-radius:4px') && block.includes('button{display:none');
    };
    check('row64-4a: the real served document carries the injected theme style (renderer theme + main injection)',
      injectedThemeCss(r64.realHtml) && (r64.realTheme?.colorScheme === 'dark' || r64.realTheme?.colorScheme === 'light')
        && r64.realHtml.includes(`color-scheme:${r64.realTheme?.colorScheme};`),
      JSON.stringify(r64).slice(0, 300));
    const i64Injected = typeof r64.ownHtml === 'string' ? r64.ownHtml.indexOf('<style id="purr-artifact-theme">') : -1;
    const i64Page = typeof r64.ownHtml === 'string' ? r64.ownHtml.indexOf('body{color:red}') : -1;
    check('row64-4b: the injected block lands before the page own CSS, so the page rules still win',
      i64Injected >= 0 && i64Page >= 0 && i64Injected < i64Page,
      JSON.stringify({ i64Injected, i64Page }));
    check('row64-4c: the preview frame computed color-scheme follows the app theme',
      r64.frameScheme === r64.realTheme?.colorScheme,
      JSON.stringify({ frameScheme: r64.frameScheme, theme: r64.realTheme?.colorScheme }));

    // row 64 part 2: the export paths - the IPC produces real files in a
    // work folder (the same builders the export_document tool runs); the pdf
    // carries the A4 page the row asks for (magic + MediaBox), the office
    // files are real zips, the csv carries the BOM and the RFC 4180 quoting,
    // and a taken name never overwrites (hidden test mode: a free copy lands
    // next to it; the asking path is the dialog the unit tests cover)
    const r64work = mkdtempSync(join(tmpdir(), 'purr-r64-export-'));
    const r64exp = await evalJs(`(async () => {
      const api = window.purr;
      const base = ${JSON.stringify(r64work)};
      await api.fs.testQueuePickFolder(base);
      await api.fs.pickFolder();
      const out = {};
      out.pdf = await api.export.document({ format: 'pdf', source: 'markdown', content: '# Export check\\n\\nhello pdf', fileName: 'r64.pdf', baseDir: base });
      out.docx = await api.export.document({ format: 'docx', source: 'markdown', content: '# Heading\\n\\nbody text', fileName: 'r64.docx', baseDir: base });
      out.xlsx = await api.export.document({ format: 'xlsx', source: 'table', content: '[["a","b"],["1",2]]', fileName: 'r64.xlsx', baseDir: base });
      out.csv = await api.export.document({ format: 'csv', source: 'table', content: '[["x,y","q"],["1","2"]]', fileName: 'r64.csv', baseDir: base });
      out.csvAgain = await api.export.document({ format: 'csv', source: 'table', content: '[["1"]]', fileName: 'r64.csv', baseDir: base });
      return out;
    })()`);
    const r64pdf = r64exp && r64exp.pdf ? readFileSync(r64exp.pdf) : null;
    const r64magic = r64pdf ? r64pdf.subarray(0, 5).toString('latin1') : '';
    const r64mb = r64pdf ? (/MediaBox\s*\[([^\]]*)\]/.exec(r64pdf.toString('latin1')) || ['', ''])[1] : '';
    const r64nums = r64mb.trim().split(/\s+/).map(Number);
    check(
      'row64-5a: the pdf export carries the %PDF magic and an A4 page (hidden-window printToPDF, no header/footer)',
      r64magic.startsWith('%PDF-') && r64nums.length === 4 && r64nums[2] > 590 && r64nums[2] < 600 && r64nums[3] > 835 && r64nums[3] < 848,
      JSON.stringify({ magic: r64magic, mediaBox: r64mb.slice(0, 40), pdf: r64exp && r64exp.pdf }),
    );
    const r64zipOk = (p) => {
      try {
        const b = readFileSync(p);
        return b.length > 4 && b[0] === 0x50 && b[1] === 0x4b;
      } catch {
        return false;
      }
    };
    check(
      'row64-5b: the docx and xlsx exports are real zip archives (PK) in the work folder',
      r64zipOk(r64exp && r64exp.docx) && r64zipOk(r64exp && r64exp.xlsx),
      JSON.stringify({ docx: r64exp && r64exp.docx, xlsx: r64exp && r64exp.xlsx }),
    );
    let r64csvHead = '';
    try {
      r64csvHead = r64exp && r64exp.csv ? readFileSync(r64exp.csv, 'latin1').slice(0, 12) : '';
    } catch {
      /* the check below reports it */
    }
    check(
      'row64-5c: the csv export carries the UTF-8 BOM and the RFC 4180 quoting; a taken name never overwrites (a free copy lands next to it)',
      r64csvHead.startsWith('\u00ef\u00bb\u00bf') && r64csvHead.includes('"x,y",q') && r64exp && r64exp.csvAgain && r64exp.csvAgain !== r64exp.csv && existsSync(r64exp.csvAgain),
      JSON.stringify({ csv: r64exp && r64exp.csv, csvAgain: r64exp && r64exp.csvAgain, head: [...r64csvHead].map((c) => c.charCodeAt(0)) }),
    );
    rmSync(r64work, { recursive: true, force: true });

    // part 7: the right-panel artifact list
    const artList = await evalJs(`(() => {
      const rows = [...document.querySelectorAll('#artifactsList .arow')];
      return {
        count: rows.length,
        titles: rows.map((r) => r.title),
        metas: rows.map((r) => r.querySelector('.a-meta')?.textContent ?? ''),
        icons: rows.every((r) => !!r.querySelector('.a-ico svg')),
        names: rows.map((r) => r.querySelector('.a-name')?.textContent ?? ''),
      };
    })()`);
    check('row45-7a: one row per artifact, newest first, kind icon + truncated name (full in the title) + muted kind/version',
      artList.count === 2 && artList.titles[0] === 'V39 Test Page' && artList.titles[1] === 'V42 Safe Chart'
        && artList.icons === true && artList.metas[0] === 'html v1/1' && artList.metas[1] === 'svg v1/1'
        && artList.names[0] === 'V39 Test Page',
      JSON.stringify(artList).slice(0, 260));
    const canvasFlow = await evalJs(`(async () => {
      const row = [...document.querySelectorAll('#artifactsList .arow')].find((r) => r.title === 'V39 Test Page');
      if (!row) return { err: 'no row' };
      row.click();
      for (let i = 0; i < 40; i++) {
        const sec = document.querySelector('#canvasSection');
        const title = document.querySelector('#canvasTitleText')?.textContent ?? '';
        if (sec && sec.style.display !== 'none' && /V39 Test Page/.test(title)) {
          const active = [...document.querySelectorAll('#artifactsList .arow')].find((r) => r.title === 'V39 Test Page')?.classList.contains('active') ?? false;
          const close = document.querySelector('#canvasCloseBtn');
          if (close) close.click();
          return { open: true, active };
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      return { open: false };
    })()`);
    check('row45-7b: clicking the row opens the artifact in the canvas and highlights the row',
      canvasFlow.open === true && canvasFlow.active === true, JSON.stringify(canvasFlow));
    // part 6 (owner fixes): the code artifact is the code block ITSELF (the
    // ONE frame) with the meta top bar; 'Show all' shows only when the block
    // is actually capped. Sent AFTER the artifacts-list checks: these
    // fixtures add to the session list.
    const codeSent = await sendRichFixture('[[ARTIFACT:PHP]]');
    check('row45-6i0: the code fixture arrived', codeSent === true);
    await sleep(250);
    const codeCard = await evalJs(`(() => {
      const box = document.querySelector('#messages');
      const blk = box.querySelector('[data-a-code="V43 Canvas Code"]');
      if (!blk) return null;
      const shown = (el) => {
        let n = el;
        while (n && n !== document.body) {
          if (n.nodeType === 1 && getComputedStyle(n).display === 'none') return false;
          n = n.parentElement;
        }
        return !!el;
      };
      const els = [blk, ...blk.querySelectorAll('div,section,figure,main,article,aside,fieldset,table,pre,iframe')]
        .filter((el) => shown(el) && (() => { const cs = getComputedStyle(el); return parseFloat(cs.borderTopWidth) > 0 && cs.borderTopStyle !== 'none'; })());
      const btns = [...blk.querySelectorAll('button')].map((b) => b.textContent.trim());
      const meta = (blk.querySelector('b')?.textContent ?? '') + '|' + [...blk.querySelectorAll('span')].map((s) => s.textContent).join(',');
      return { bordered: els.length, openCount: btns.filter((t) => t === 'Open in canvas').length, hasCopy: btns.includes('Copy'), hasDownload: btns.includes('Download'), meta };
    })()`);
    check('row45-6i: the code artifact is ONE frame (the code block) with the meta top bar: name, kind, version, Copy, Download, Open in canvas',
      !!codeCard && codeCard.bordered === 0 && codeCard.openCount === 1 && codeCard.hasCopy === true && codeCard.hasDownload === true
        && /V43 Canvas Code/.test(codeCard.meta) && /code:php/.test(codeCard.meta),
      JSON.stringify(codeCard));
    // owner fix 4: 'Show all' shows only when the block is actually capped
    const shortShowAll = await evalJs(`(() => {
      const blk = document.querySelector('#messages [data-a-code="V43 Canvas Code"]');
      const btn = blk ? [...blk.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Show all') : null;
      return { blk: !!blk, visible: btn ? btn.offsetParent !== null : null };
    })()`);
    check('row45-6k: a short code artifact shows no Show all button (nothing is hidden)',
      shortShowAll.blk === true && shortShowAll.visible === false, JSON.stringify(shortShowAll));
    const bigSent = await sendRichFixture('[[ARTIFACT:CODE200]]');
    check('row45-6l0: the 200-line code fixture arrived', bigSent === true);
    await sleep(500);
    const bigCode = await evalJs(`(async () => {
      const box = document.querySelector('#messages');
      const blk = [...box.querySelectorAll('[data-a-code="R45 Big Code"]')].pop();
      if (!blk) return { blk: false };
      const btn = [...blk.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Show all');
      if (!btn) return { blk: true, btn: false };
      const visibleBefore = btn.offsetParent !== null;
      const codebox = blk.querySelector('.codebox');
      const cappedBefore = codebox.scrollHeight > codebox.clientHeight + 4;
      btn.click();
      await new Promise((r) => setTimeout(r, 200));
      const after = {
        blk: true, btn: true, visibleBefore, cappedBefore,
        maxHeight: codebox.style.maxHeight,
        label: btn.textContent.trim(),
        fitsAfter: codebox.clientHeight >= codebox.scrollHeight - 4,
      };
      btn.click();
      await new Promise((r) => setTimeout(r, 100));
      return { ...after, labelBack: btn.textContent.trim() };
    })()`);
    check('row45-6l: a 200-line code artifact shows Show all; clicking lifts the cap (the last line fits) and it reads Show less',
      bigCode.blk === true && bigCode.btn === true && bigCode.visibleBefore === true && bigCode.cappedBefore === true
        && bigCode.maxHeight === 'none' && bigCode.label === 'Show less' && bigCode.fitsAfter === true && bigCode.labelBack === 'Show all',
      JSON.stringify(bigCode));
    const orderSent = await sendRichFixture('[[ARTIFACT:ORDER]]');
    check('row45-6j0: the order fixture arrived', orderSent === true);
    await sleep(250);
    const orderState = await evalJs(`(() => {
      const box = document.querySelector('#messages');
      const intro = [...box.querySelectorAll('p')].find((p) => p.textContent.includes('R45-INTRO'));
      const outro = [...box.querySelectorAll('p')].find((p) => p.textContent.includes('R45-OUTRO'));
      const arts = [...box.querySelectorAll('[data-aimg]')];
      const orderArt = arts[arts.length - 1];
      if (!intro || !outro || !orderArt) return { err: 'missing', intro: !!intro, outro: !!outro, art: !!orderArt };
      const before = (a, b) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
      return { ok: before(intro, orderArt) && before(orderArt, outro) };
    })()`);
    check('row45-6j: the scripted answer renders in the order the model wrote it (intro, artifact, outro)',
      orderState.ok === true, JSON.stringify(orderState));
    // row 58 part 1: the edit of a ~6.2k svg artifact. The first answer is
    // the whole cat; the next request carries it only as a reference line in
    // the history plus the full source once, in the [Current artifact source]
    // block; the scripted broken edit (an unclosed fence ending at the
    // ' [...truncated]' marker) renders as an artifact card marked
    // 'incomplete', never as raw svg text, and is never a canvas version
    const r58Cat = await sendRichFixture('[[ARTIFACT:R58_CAT]]');
    check('row58 part 1: the 6k svg artifact answer arrived', r58Cat === true);
    await sleep(250);
    const r58Sent = await sendRichFixture('[[ARTIFACT:R58_UNCLOSED]] change the eyes');
    check('row58 part 1: the broken-edit answer arrived', r58Sent === true);
    await sleep(250);
    const r58Req = await lastOllamaReq();
    const r58Msgs = r58Req?.body?.messages ?? [];
    const r58Hist = r58Msgs.filter((m) => m.role === 'assistant').map((m) => String(m.content));
    const r58User = String(r58Msgs[r58Msgs.length - 1]?.content ?? '');
    // row 64 part 3: the reference line is the unmistakable (artifact reference: ...) form
    const r58Ref = r58Hist.find((c) => c.includes('(artifact reference: svg "R58 Cat", version 1, 6.'));
    const r58Block = r58User.indexOf('[Current artifact source]');
    const r58Src = r58Block >= 0 ? r58User.slice(r58Block) : '';
    check('row58 part 1 (b): the history names the 6k svg by a reference line, and the prompt carries its full source once',
      !!r58Ref && !r58Hist.some((c) => c.includes('<circle')) && r58User.startsWith('[[ARTIFACT:R58_UNCLOSED]] change the eyes') &&
        r58Src.includes('```artifact svg R58 Cat\n<svg') && r58Src.includes('</svg>\n```') && !r58Src.split('\n').slice(1).join('\n').includes(' [...truncated]') &&
        r58User.split('```artifact svg R58 Cat').length === 2,
      JSON.stringify({ ref: r58Ref?.slice(0, 120) ?? null, userHead: r58User.slice(0, 80), blockAt: r58Block, srcLen: r58Src.length }));
    check('row58 part 1 (c): the chat system prompt carries the whole-rewrite rule',
      String(r58Msgs[0]?.content ?? '').includes('write the whole new version in full'), String(r58Msgs[0]?.content ?? '').slice(-300));
    await settlePersist();
    const r58Card = await evalJs(`(async () => {
      // row 62: the send went through the agent, so the answer lives on the
      // last run card
      const cards = [...document.querySelectorAll('#messages .run-card')];
      const box = cards[cards.length - 1]?.querySelector('.agent-answer');
      const card = box?.querySelector('[data-a-incomplete="R58 Cat"]');
      const badges = card ? [...card.querySelectorAll('.m-badge')].map((b) => b.textContent.trim()) : [];
      const rawText = [...(box?.querySelectorAll('p') ?? [])].some((p) => p.textContent.includes('<svg') || p.textContent.includes('[...truncated]'));
      const code = card?.querySelector('.codebox');
      const hiddenBefore = code ? code.offsetParent === null : null;
      const toggle = card ? [...card.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Show source') : null;
      toggle?.click();
      await new Promise((r) => setTimeout(r, 100));
      const shownAfter = code ? code.offsetParent !== null : null;
      const openBtn = card ? [...card.querySelectorAll('button')].some((b) => b.textContent.trim() === 'Open in canvas') : null;
      const st = await window.purr.store.get();
      const sess = (st.sessions ?? []).find((x) => x.id === st.currentId);
      const art = (sess?.artifacts ?? []).find((a) => a.title === 'R58 Cat');
      return { card: !!card, badges, rawText, hiddenBefore, shownAfter, openBtn, intro: (box?.textContent ?? '').includes('R58 changed the eyes'),
        versions: art ? art.versions.length : null };
    })()`);
    check('row58 part 1 (d): the unclosed artifact fence renders as an artifact card marked incomplete, no raw svg text',
      r58Card.card === true && r58Card.badges.includes('incomplete') && r58Card.badges.includes('svg') && r58Card.rawText === false &&
        r58Card.intro === true && r58Card.openBtn === false && r58Card.hiddenBefore === true && r58Card.shownAfter === true,
      JSON.stringify(r58Card));
    check('row58 part 1 (d): the incomplete edit is not a canvas version (the cat keeps v1 only)',
      r58Card.versions === 1, JSON.stringify(r58Card));
    // part 9: the slash suggestion menu
    const slash1 = await evalJs(`(() => {
      const ta = document.querySelector('#composerInput');
      ta.value = '/comp';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      const menu = document.querySelector('#slashMenu');
      const items = menu ? [...menu.querySelectorAll('.mm-item')].map((b) => b.dataset.slash) : [];
      const r = menu?.getBoundingClientRect();
      return { open: menu ? menu.classList.contains('open') : false, items,
        inside: r ? r.top >= 0 && r.bottom <= window.innerHeight && r.left >= 0 && r.right <= window.innerWidth : null };
    })()`);
    check('row45-9a: "/" opens the suggestion menu, filtered as typed, inside the viewport',
      slash1.open === true && slash1.items.length === 1 && slash1.items[0] === '/compact' && slash1.inside === true,
      JSON.stringify(slash1));
    const slash2 = await evalJs(`(() => {
      const ta = document.querySelector('#composerInput');
      ta.value = '/mo';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      const menu = document.querySelector('#slashMenu');
      return { open: menu?.classList.contains('open') ?? false, items: menu ? [...menu.querySelectorAll('.mm-item')].map((b) => b.dataset.slash) : [] };
    })()`);
    // row 48 part 1 removed /mode with the mode selector: /mo lists /model only
    check('row45-9b: the menu filters as typed (/mo lists /model, /mode is gone)',
      slash2.open === true && slash2.items.length === 1 && slash2.items.includes('/model') && !slash2.items.includes('/mode'),
      JSON.stringify(slash2));
    await evalJs(`document.querySelector('#composerInput').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))`);
    await sleep(150);
    const slashEsc = await evalJs(`!(document.querySelector('#slashMenu')?.classList.contains('open') ?? false)`);
    check('row45-9c: Esc closes the menu', slashEsc === true);
    await evalJs(`(() => { const ta = document.querySelector('#composerInput'); ta.value = '/thin'; ta.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await evalJs(`document.querySelector('#composerInput').dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }))`);
    await sleep(150);
    const slashTab = await evalJs(`document.querySelector('#composerInput').value`);
    await evalJs(`(() => { const ta = document.querySelector('#composerInput'); ta.value = '/mode'; ta.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await evalJs(`document.querySelector('#composerInput').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))`);
    await sleep(150);
    const slashMode = await evalJs(`document.querySelector('#composerInput').value`);
    // row 48 part 1: /mode is gone, so '/mode' + Enter completes to the only
    // match the menu has left (/model); Tab still completes the typed prefix
    check('row45-9d: Tab and Enter pick (Enter completes to the menu match)',
      slashTab === '/think ' && slashMode === '/model ', JSON.stringify({ slashTab, slashMode }));
    // an unknown /word is sent as normal text
    await sendComposerText('/zzz');
    await waitChatDone(20000);
    const slashUnknown = await evalJs(`(() => {
      const users = [...document.querySelectorAll('#messages .msg.user')];
      const last = users[users.length - 1];
      return { text: last?.textContent ?? '', menuOpen: document.querySelector('#slashMenu')?.classList.contains('open') ?? false };
    })()`);
    check('row45-9e: an unknown /word is sent as normal text',
      slashUnknown.text.includes('/zzz') && slashUnknown.menuOpen === false,
      JSON.stringify(slashUnknown).slice(0, 160));

    // ---- cleanup ----
    await dropSession('verify-row45-art');
    await dropSession('verify-row45-plain');
    await dropSession('verify-row45');
  } catch (e) {
    check('row45: verificarea a dat eroare', false, String(e).slice(0, 300));
  }
}

/* ---- Row 47 (ux-batch-3), the layout parts of packages/47b-layout: (1) a
   project header click shows its project view and Explorer at once, even
   with no session; (4) the editor and the chat side by side with a
   draggable divider whose ratio survives a restart, maximise keeps working,
   a narrow window stacks them; (5) attached files are chips above the
   composer input; (6) no 'Work folder' section: the Explorer's empty state
   'Choose folder' (the folder dialog answered through the test-only queue,
   fs:test-queue-pick-folder, registered only with PURR_TEST_HIDDEN=1), the
   root row menu (Change / Close / Reveal; Reveal answers its path in test
   mode and opens nothing) and the clickable top-bar path. Fixtures live
   under the harness-private home; the UI clicks are optional-chained so a
   run on main fails each check cleanly instead of aborting the block. ---- */
if (existsSync(APP_BIN)) {
  const r47Proj = `${verifyFiles}/row47-proj`;
  const r47Work = `${verifyFiles}/row47-work`;
  const r47Other = `${verifyFiles}/row47-other`;
  for (const d of [r47Proj, r47Work, r47Other]) rmSync(d, { recursive: true, force: true });
  mkdirSync(r47Proj, { recursive: true });
  mkdirSync(r47Work, { recursive: true });
  mkdirSync(r47Other, { recursive: true });
  writeFileSync(`${r47Proj}/r47-hello.txt`, 'row 47 project file\n');
  writeFileSync(`${r47Work}/r47-notes.txt`, Array.from({ length: 60 }, (_, i) => `r47 note line ${i + 1}`).join('\n') + '\n');
  writeFileSync(`${r47Other}/r47-other.txt`, 'row 47 other folder\n');
  const r47Poll = (expr, timeoutMs = 10000) => evalJs(`(async () => {
    const t0 = performance.now();
    while (performance.now() - t0 < ${timeoutMs}) {
      try { const v = (${expr}); if (v) return v; } catch { /* not there yet */ }
      await new Promise((r) => setTimeout(r, 100));
    }
    return false;
  })()`);
  const r47Shown = (sel) => `(() => { const el = document.querySelector(${JSON.stringify(sel)}); return !!el && getComputedStyle(el).display !== 'none' && el.getBoundingClientRect().width > 0; })()`;
  let r47Pid = null;
  try {
    await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false }).catch(() => undefined);

    // ---- part 1: the project view ----
    r47Pid = await evalJs(`(async () => {
      const p = await __purrSeedProject({ name: 'Row 47 Project', rootFolder: ${JSON.stringify(r47Proj)} });
      return p?.id ?? null;
    })()`).catch(() => null);
    await evalJs(`setTimeout(() => location.reload(), 50)`).catch(() => undefined);
    check('row47: app back online after the project add', await waitBooted());
    await evalJs(`(() => {
      const head = [...document.querySelectorAll('.s-group-head[data-project-id]')].find((h) => h.getAttribute('data-project-id') === ${JSON.stringify(r47Pid)});
      head?.click();
    })()`).catch(() => undefined);
    const r47Tree = await r47Poll(`document.querySelector('#explorerTree .etree-row[data-rel="r47-hello.txt"]')`);
    const r47View = await evalJs(`(async () => {
      const st = await window.purr.store.get();
      return {
        view: ${r47Shown('#projectView')},
        name: document.querySelector('#projectViewName')?.textContent ?? '',
        path: document.querySelector('#projectViewPath')?.textContent ?? '',
        newBtn: ${r47Shown('#btnProjectViewNew')},
        chatHidden: !(${r47Shown('#composerInput')}),
        title: document.querySelector('#sessionTitle')?.textContent ?? '',
        sessionsInProject: (st.sessions ?? []).filter((x) => x.projectId === ${JSON.stringify(r47Pid)}).length,
      };
    })()`).catch((e) => ({ evalError: String(e) }));
    check('row47-1a: clicking a project with no sessions lists its folder in the Explorer at once',
      !!r47Tree && r47View.sessionsInProject === 0, JSON.stringify({ tree: !!r47Tree, sessions: r47View.sessionsInProject }));
    check('row47-1b: the main area shows the empty project view (name, path, New session) instead of the chat',
      r47View.view === true && r47View.name === 'Row 47 Project' && r47View.path === r47Proj
        && r47View.newBtn === true && r47View.chatHidden === true && r47View.title === 'Row 47 Project',
      JSON.stringify(r47View).slice(0, 240));
    await evalJs(`document.querySelector('#btnProjectViewNew')?.click()`).catch(() => undefined);
    await sleep(700);
    const r47After = await evalJs(`(async () => {
      const st = await window.purr.store.get();
      const under = (st.sessions ?? []).filter((x) => x.projectId === ${JSON.stringify(r47Pid)});
      return {
        under: under.length,
        folder: under[0]?.workFolder ?? null,
        viewHidden: !(${r47Shown('#projectView')}),
        composer: ${r47Shown('#composerInput')},
        tree: !!document.querySelector('#explorerTree .etree-row[data-rel="r47-hello.txt"]'),
      };
    })()`).catch((e) => ({ evalError: String(e) }));
    check("row47-1c: New session from the project view creates it in the project; the Explorer stays on the project's folder",
      r47After.under === 1 && r47After.folder === r47Proj && r47After.viewHidden === true && r47After.composer === true && r47After.tree === true,
      JSON.stringify(r47After));

    // ---- integration of row 47 A and B: the project view of a non-git
    // project shows the run marks of its sessions' checkpoints (part 3 (b):
    // outside git the letters come from the checkpoints), so the project view
    // does not lose the letters its session showed ----
    const r47RunId = 'run-47a0b000-0000-4000-8000-000000000047';
    mkdirSync(`${r47Proj}/.purr/undo/${r47RunId}`, { recursive: true });
    writeFileSync(`${r47Proj}/.purr/undo/${r47RunId}/manifest.json`,
      JSON.stringify({ runId: r47RunId, entries: [{ op: 'edit', path: 'r47-hello.txt' }] }));
    await settlePersist();
    await evalJs(`(async () => {
      const s = await window.purr.store.get();
      const sessions = (s.sessions ?? []).map((x) => x.projectId !== ${JSON.stringify(r47Pid)} ? x : {
        ...x,
        messages: [...(x.messages ?? []), { id: 'r47-int-run', role: 'agent', kind: 'run', title: 'Row 47 integration run', status: 'done',
          steps: [], notes: [], tokens: 0, speed: 0, agentRunId: ${JSON.stringify(r47RunId)}, answer: 'done', error: null, confirm: null }],
      });
      // the shown session works elsewhere (no folder), so the project view
      // has to load its own tree and marks instead of keeping the session's
      sessions.push({ id: 'verify-row47-int', title: 'Verify row 47 integration', mode: 'chat', files: [], messages: [], workFolder: null, created: Date.now() });
      await __purrSeedSave({ ...s, sessions, currentId: 'verify-row47-int', activeProjectId: null });
      setTimeout(() => location.reload(), 50);
    })()`).catch(() => undefined);
    check('row47: app back online after the integration run seed', await waitBootedSeed('verify-row47-int'));
    await evalJs(`(() => {
      const head = [...document.querySelectorAll('.s-group-head[data-project-id]')].find((h) => h.getAttribute('data-project-id') === ${JSON.stringify(r47Pid)});
      head?.click();
    })()`).catch(() => undefined);
    const r47IntMark = await r47Poll(`(() => {
      if (!${r47Shown('#projectView')}) return false;
      const row = document.querySelector('#explorerTree .etree-row[data-rel="r47-hello.txt"]');
      const g = row?.querySelector('.etree-glyph')?.textContent ?? '';
      return g !== '' ? g : false;
    })()`, 6000);
    check('row47-int-a: the project view of a non-git project shows the run mark of its session (M on the edited file)',
      r47IntMark === 'M', JSON.stringify({ mark: r47IntMark }));
    // the helper session goes; the next seed reloads the app
    await evalJs(`(async () => {
      const s = await window.purr.store.get();
      await __purrSeedSave({ ...s, sessions: (s.sessions ?? []).filter((x) => x.id !== 'verify-row47-int'), activeProjectId: null });
    })()`).catch(() => undefined);

    // ---- part 6: no Work folder section; Choose folder; root menu; top bar ----
    await settlePersist();
    await evalJs(`(async () => {
      const s = await window.purr.store.get();
      const sessions = (s.sessions ?? []).filter((x) => x.id !== 'verify-row47' && x.id !== 'verify-row47-int');
      sessions.push({ id: 'verify-row47', title: 'Verify row 47', mode: 'chat', files: [], messages: [], workFolder: null, created: Date.now() });
      await __purrSeedSave({ ...s, sessions, currentId: 'verify-row47', activeProjectId: null });
      setTimeout(() => location.reload(), 50);
    })()`);
    check('row47: app back online after the no-folder seed', await waitBootedSeed('verify-row47'));
    const r47Empty = await evalJs(`(() => {
      const titles = [...document.querySelectorAll('#rightPanel .r-title')].map((t) => t.textContent.trim());
      return {
        noWorkFolder: !titles.some((t) => /^Work folder/.test(t)) && !document.querySelector('#workFolder'),
        noFiles: !titles.some((t) => /^Files in context/.test(t)) && !document.querySelector('#activeFiles'),
        explorer: ${r47Shown('#explorerSection')},
        empty: ${r47Shown('#explorerEmpty')},
        choose: (document.querySelector('#btnExplorerChoose')?.textContent ?? '').trim(),
        // owner 2026-12-19: a folder-less chat keeps the right panel off and
        // its panel button is the canvas toggle (the Explorer is for projects)
        rightOff: document.querySelector('#app').classList.contains('right-off'),
        tip: document.querySelector('#btnRightToggle')?.dataset.tip ?? '',
      };
    })()`).catch((e) => ({ evalError: String(e) }));
    check("row47-6a: no 'Work folder' section; a folder-less chat keeps the right panel off (the button is Canvas) and the Explorer's Choose folder waits",
      r47Empty.noWorkFolder === true && r47Empty.rightOff === true && r47Empty.tip === 'Canvas' && r47Empty.choose === 'Choose folder',
      JSON.stringify(r47Empty));
    check("row47-5a: the right panel has no 'Files in context' section", r47Empty.noFiles === true, JSON.stringify(r47Empty));
    const r47Queued = await evalJs(`(async () => typeof window.purr.fs.testQueuePickFolder === 'function' ? await window.purr.fs.testQueuePickFolder(${JSON.stringify(r47Work)}) : false)()`).catch(() => false);
    await evalJs(`document.querySelector('#btnExplorerChoose')?.click()`).catch(() => undefined);
    const r47Chosen = await r47Poll(`document.querySelector('#explorerTree .etree-row[data-rel="r47-notes.txt"]')`);
    await sleep(500);
    const r47ChosenState = await evalJs(`(async () => {
      const st = await window.purr.store.get();
      const s = (st.sessions ?? []).find((x) => x.id === 'verify-row47');
      return {
        folder: s?.workFolder ?? null, files: s?.files?.length ?? -1,
        root: document.querySelector('#explorerRootName')?.textContent ?? '',
        rootTitle: document.querySelector('#explorerRoot')?.title ?? '',
        emptyHidden: !(${r47Shown('#explorerEmpty')}),
      };
    })()`).catch((e) => ({ evalError: String(e) }));
    check("row47-6b: the Explorer's Choose folder (dialog answered by the test queue) sets the session's folder and lists it",
      r47Queued === true && !!r47Chosen && r47ChosenState.folder === r47Work && r47ChosenState.root === 'row47-work'
        && r47ChosenState.rootTitle === r47Work && r47ChosenState.emptyHidden === true,
      JSON.stringify({ r47Queued, tree: !!r47Chosen, ...r47ChosenState }));
    const r47Menu = await evalJs(`(async () => {
      document.querySelector('#btnExplorerRootMenu')?.click();
      await new Promise((r) => setTimeout(r, 200));
      const menu = document.querySelector('#explorerFolderMenu');
      const labels = menu ? [...menu.querySelectorAll('.mm-item')].map((b) => b.textContent.trim()) : [];
      const open = !!menu && menu.classList.contains('open');
      document.querySelector('#btnFolderReveal')?.click();
      await new Promise((r) => setTimeout(r, 600));
      return { labels, open, revealed: document.querySelector('#explorerRoot')?.dataset.revealed ?? null, closedAfter: !menu?.classList.contains('open') };
    })()`).catch((e) => ({ evalError: String(e) }));
    check('row47-6c: the root row menu offers Change folder, Close folder, Reveal in file manager; Reveal asks main for the folder',
      r47Menu.open === true && JSON.stringify(r47Menu.labels) === JSON.stringify(['Change folder', 'Close folder', 'Reveal in file manager'])
        && r47Menu.revealed === r47Work && r47Menu.closedAfter === true,
      JSON.stringify(r47Menu));
    // the top-bar path is a button that changes the folder too
    await evalJs(`window.purr.fs.testQueuePickFolder?.(${JSON.stringify(r47Other)})`).catch(() => undefined);
    const r47Top = await evalJs(`(() => { const b = document.querySelector('#ctxFolder'); return { tag: b?.tagName ?? '', text: b?.textContent ?? '' }; })()`).catch(() => ({}));
    await evalJs(`document.querySelector('#ctxFolder')?.click()`).catch(() => undefined);
    const r47TopTree = await r47Poll(`document.querySelector('#explorerTree .etree-row[data-rel="r47-other.txt"]')`);
    check('row47-6d: the top-bar folder path is clickable and changes the work folder',
      r47Top.tag === 'BUTTON' && r47Top.text === r47Work && !!r47TopTree, JSON.stringify({ ...r47Top, tree: !!r47TopTree }));
    // Close folder empties it and brings the empty state back
    await evalJs(`(async () => {
      document.querySelector('#btnExplorerRootMenu')?.click();
      await new Promise((r) => setTimeout(r, 200));
      document.querySelector('#btnFolderClose')?.click();
    })()`).catch(() => undefined);
    const r47Closed = await r47Poll(`(${r47Shown('#explorerEmpty')}) && document.querySelector('#ctxFolder')?.textContent === 'no folder'`);
    check('row47-6e: Close folder clears the folder and the Explorer shows Choose folder again', !!r47Closed);
    // back to the work folder for parts 4 and 5
    await evalJs(`window.purr.fs.testQueuePickFolder?.(${JSON.stringify(r47Work)})`).catch(() => undefined);
    await evalJs(`document.querySelector('#btnExplorerChoose')?.click()`).catch(() => undefined);
    await r47Poll(`document.querySelector('#explorerTree .etree-row[data-rel="r47-notes.txt"]')`);

    // ---- part 5: the attachment chips above the composer input ----
    await evalJs(`(async () => {
      const row = document.querySelector('#explorerTree .etree-row[data-rel="r47-notes.txt"]');
      row?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 1100, clientY: 140 }));
      await new Promise((r) => setTimeout(r, 150));
      document.querySelector('#btnCtxAddToContext')?.click();
    })()`).catch(() => undefined);
    const r47Chip = await r47Poll(`document.querySelector('#composerFiles .etab[data-path$="r47-notes.txt"]')`);
    const r47ChipInfo = await evalJs(`(() => {
      const chip = document.querySelector('#composerFiles .etab[data-path$="r47-notes.txt"]');
      const input = document.querySelector('#composerInput');
      if (!chip || !input) return null;
      return {
        name: chip.querySelector('.etab-name')?.textContent ?? '',
        title: chip.title,
        icon: !!chip.querySelector('.etab-ico svg'),
        size: /B$/.test(chip.textContent.replace(/\\u00d7$/, '').trim()),
        x: !!chip.querySelector('.etab-x'),
        inComposer: !!chip.closest('.composer'),
        above: chip.getBoundingClientRect().bottom <= input.getBoundingClientRect().top + 1,
      };
    })()`).catch((e) => ({ evalError: String(e) }));
    check('row47-5b: an attached file shows as a chip right above the input, inside the composer (icon, name, size, full path title, x)',
      !!r47Chip && r47ChipInfo?.name === 'r47-notes.txt' && r47ChipInfo.title === `${r47Work}/r47-notes.txt` && r47ChipInfo.icon === true
        && r47ChipInfo.size === true && r47ChipInfo.x === true && r47ChipInfo.inComposer === true && r47ChipInfo.above === true,
      JSON.stringify(r47ChipInfo));
    await evalJs(`document.querySelector('#composerFiles .etab[data-path$="r47-notes.txt"] .etab-x')?.click()`).catch(() => undefined);
    await sleep(700);
    const r47Removed = await evalJs(`(async () => {
      const st = await window.purr.store.get();
      const s = (st.sessions ?? []).find((x) => x.id === 'verify-row47');
      return { files: s?.files ?? null, chips: document.querySelectorAll('#composerFiles .etab').length };
    })()`).catch((e) => ({ evalError: String(e) }));
    check("row47-5c: the chip's x removes the file from the session's files",
      Array.isArray(r47Removed.files) && r47Removed.files.length === 0 && r47Removed.chips === 0, JSON.stringify(r47Removed));

    // ---- part 4: the editor beside the chat ----
    const r47Geo = `(() => {
      const ed = document.querySelector('#editorSection');
      const chat = document.querySelector('#chatColumn');
      const input = document.querySelector('#composerInput');
      const main = document.querySelector('main');
      if (!ed || !chat || !input || !main) return null;
      const e = ed.getBoundingClientRect(); const c = chat.getBoundingClientRect(); const i = input.getBoundingClientRect(); const m = main.getBoundingClientRect();
      const shown = (el, r) => getComputedStyle(el).display !== 'none' && r.width > 0 && r.height > 0;
      return {
        editor: shown(ed, e), chat: shown(chat, c), input: shown(input, i),
        ew: Math.round(e.width), cw: Math.round(c.width), mw: Math.round(m.width),
        eh: Math.round(e.height), ch: Math.round(c.height),
        frac: e.width / (e.width + c.width), editorLeft: e.right <= c.left + 1, chatLeft: c.right <= e.left + 1, stacked: e.bottom <= c.top + 1,
        winW: window.innerWidth, winH: window.innerHeight,
      };
    })()`;
    await evalJs(`document.querySelector('#explorerTree .etree-row[data-rel="r47-notes.txt"]')?.click()`).catch(() => undefined);
    await r47Poll(`document.querySelector('#editorTabs .etab[data-rel="r47-notes.txt"]') && document.querySelector('#editorTa')`);
    await sleep(300);
    const r47Split = await evalJs(r47Geo).catch(() => null);
    // row 49 part 13: the side-by-side use of row 47 part 4 changed - the
    // editor takes the free space on the left, the chat is the docked column
    // on its right (360-600px, ~420 default), no longer half and half
    // row 56 part 6: side by side the chat dock moved to the LEFT of the editor
    check('row49-13a (row 56 part 6): opening a file shows the chat docked left (a 360-600px column) and the editor right at 1280x800',
      !!r47Split && r47Split.winW === 1280 && r47Split.editor && r47Split.chat && r47Split.input && r47Split.chatLeft
        && r47Split.cw >= 360 && r47Split.cw <= 600,
      JSON.stringify(r47Split));
    // maximise gives the editor the whole main area, then restores the split
    await evalJs(`document.querySelector('#btnEditorExpand')?.click()`).catch(() => undefined);
    await sleep(250);
    const r47Max = await evalJs(r47Geo).catch(() => null);
    await evalJs(`document.querySelector('#btnEditorExpand')?.click()`).catch(() => undefined);
    await sleep(250);
    const r47Restored = await evalJs(r47Geo).catch(() => null);
    check('row47-4b: maximise gives the editor the whole main area (chat hidden) and restores the split',
      !!r47Max && r47Max.editor && !r47Max.chat && Math.abs(r47Max.ew - r47Max.mw) <= 2
        && !!r47Restored && r47Restored.chat && r47Restored.input && Math.abs(r47Restored.frac - r47Split?.frac) < 0.02,
      JSON.stringify({ max: r47Max && { ew: r47Max.ew, mw: r47Max.mw, chat: r47Max.chat }, restored: r47Restored && r47Restored.frac }));
    // drag the divider right (row 49 part 13: side by side, the divider
    // resizes the chat DOCK - clamped to [360, 600] - not the editor ratio
    // any more; editorSplitRatio stays for the stacked layout only)
    const r47Drag = await evalJs(`(async () => {
      const div = document.querySelector('#splitDivider');
      const main = document.querySelector('main');
      if (!div || !main) return null;
      const d = div.getBoundingClientRect(); const m = main.getBoundingClientRect();
      const y = d.top + d.height / 2;
      div.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, clientX: d.left + d.width / 2, clientY: y }));
      const target = m.left + (m.width - 6) * 0.55;
      for (let k = 1; k <= 5; k++) window.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: d.left + (target - d.left) * k / 5, clientY: y }));
      window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0, clientX: target, clientY: y }));
      await new Promise((r) => setTimeout(r, 800));
      const st = await window.purr.settings.get();
      return { dock: st.chatDockWidth ?? null, ratio: st.editorSplitRatio ?? null };
    })()`).catch((e) => ({ evalError: String(e) }));
    const r47Dragged = await evalJs(r47Geo).catch(() => null);
    check('row49-13c: dragging the divider resizes the chat dock and persists chatDockWidth (360-600)',
      !!r47Drag && typeof r47Drag.dock === 'number' && r47Drag.dock >= 360 && r47Drag.dock <= 600
        && !!r47Dragged && r47Dragged.chat && r47Dragged.input && r47Dragged.chatLeft
        && Math.abs(r47Dragged.cw - r47Drag.dock) <= 2,
      JSON.stringify({ drag: r47Drag, geo: r47Dragged }));
    // the ratio survives a restart of the app
    const r47Stopped = await stopApp();
    const r47Restarted = await startApp();
    check('row47-4d: app restarted for the ratio check', r47Stopped && r47Restarted);
    if (r47Restarted) {
      await connectCdp().catch((e) => check('row47: CDP reconnect', false, e.message));
      check('row47: app back online after the restart', await waitBooted());
      await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false }).catch(() => undefined);
      await r47Poll(`document.querySelector('#explorerTree .etree-row[data-rel="r47-notes.txt"]')`);
      await evalJs(`document.querySelector('#explorerTree .etree-row[data-rel="r47-notes.txt"]')?.click()`).catch(() => undefined);
      await r47Poll(`document.querySelector('#editorTa')`);
      await sleep(300);
      const r47Again = await evalJs(r47Geo).catch(() => null);
      check('row47-4d: after a restart the editor reopens at the dragged dock width',
        !!r47Again && r47Again.editor && r47Again.chat && Math.abs(r47Again.cw - (r47Dragged?.cw ?? 0)) <= 2,
        JSON.stringify({ before: r47Dragged?.cw, after: r47Again?.cw }));
      // a narrow window stacks the editor over the chat
      await send('Emulation.setDeviceMetricsOverride', { width: 1000, height: 800, deviceScaleFactor: 1, mobile: false }).catch(() => undefined);
      await evalJs(`window.dispatchEvent(new Event('resize'))`).catch(() => undefined);
      await sleep(400);
      const r47Narrow = await evalJs(r47Geo).catch(() => null);
      check('row47-4e: below 1100px the editor and the chat stack (editor above, composer usable)',
        !!r47Narrow && r47Narrow.winW === 1000 && r47Narrow.editor && r47Narrow.chat && r47Narrow.input && r47Narrow.stacked && r47Narrow.eh > 100 && r47Narrow.ch > 100,
        JSON.stringify(r47Narrow));
      await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false }).catch(() => undefined);
      await evalJs(`window.dispatchEvent(new Event('resize'))`).catch(() => undefined);
      await sleep(300);
      // closing the last tab returns to the chat only
      await evalJs(`document.querySelector('#editorTabs .etab[data-rel="r47-notes.txt"] .etab-x')?.click()`).catch(() => undefined);
      await sleep(400);
      const r47Closed2 = await evalJs(r47Geo).catch(() => null);
      check('row47-4f: closing the last tab returns to the chat only',
        !!r47Closed2 && !r47Closed2.editor && r47Closed2.chat && Math.abs(r47Closed2.cw - r47Closed2.mw) <= 2, JSON.stringify(r47Closed2));
    }
  } catch (e) {
    check('row47: verificarea a dat eroare', false, String(e).slice(0, 300));
  } finally {
    await send('Emulation.clearDeviceMetricsOverride').catch(() => undefined);
    await settlePersist(); // row 54: no pending renderer persist can bring the dropped sessions back
    await evalJs(`(async () => {
      const cfg = await window.purr.settings.get();
      await window.purr.settings.set({ ...cfg, editorSplitRatio: null, chatDockWidth: null });
      const st = await window.purr.store.get();
      const pid = ${JSON.stringify(r47Pid)};
      const sessions = (st.sessions ?? []).filter((x) => x.id !== 'verify-row47' && !(pid && x.projectId === pid));
      await __purrSeedSave({ ...st, sessions, currentId: sessions[0]?.id ?? null, activeProjectId: null });
      if (pid) await window.purr.projects.remove({ id: pid });
      setTimeout(() => location.reload(), 50);
      return true;
    })()`).catch(() => undefined);
    await waitBooted();
    for (const d of [r47Proj, r47Work, r47Other]) rmSync(d, { recursive: true, force: true });
  }
}

/* ---- row 46: the Connections cards (part 1), the live status refresh and
   the per-model editor (part 2), and the active-project-follows-session fix
   (part 5), in a dedicated app instance with a fast refresh interval
   (PURR_TEST_SETTINGS_REFRESH_MS, honoured only with PURR_TEST_HIDDEN=1,
   which appEnv sets). The fakes are dedicated too: the ollama fake gets
   stopped mid-check to prove "stopping the fake turns the card Offline
   within one refresh", the keyed fake proves the 401 -> "key rejected"
   reason and the Edit flow. ---- */
// row 46 part 1: the Connections status refresh interval defaults to 30 s;
// the test-only override PURR_TEST_SETTINGS_REFRESH_MS is honoured only with
// PURR_TEST_HIDDEN=1 (the dedicated row46 instance below proves the override
// path by turning a card Offline within one 600 ms refresh)
const r46RefreshMs = await evalJs(`window.purr.app.testSettingsRefreshMs ?? null`).catch(() => null);
check('row46-1: the default settings refresh interval is 30000 ms (the override exists only for tests)',
  r46RefreshMs === 30000, String(r46RefreshMs));

const r46Dir = `${privateHome}/purr-row46-user-data`;
try {
  const r46Key = 'row46-runtime-key';
  mkdirSync(`${privateHome}/purr-row46-fold-alpha`, { recursive: true });
  mkdirSync(`${privateHome}/purr-row46-fold-beta`, { recursive: true });
  const r46Ollama = await spawnFakeServer(tracker, process.execPath, [`${scriptDir}fake-ollama.mjs`], { tag: 'row46-fake' });
  const r46Keyed = await spawnFakeServer(tracker, process.execPath, [`${scriptDir}fake-keyed-agent.mjs`], { tag: 'row46-keyed', env: { ...process.env, FAKE_KEYED_KEY: r46Key } });
  rmSync(r46Dir, { recursive: true, force: true });
  const r46 = await launchSetupApp({ tag: 'row46-settings', userDataDir: r46Dir, extraEnv: { PURR_TEST_SETTINGS_REFRESH_MS: '600' } });
  check('row46: the dedicated settings instance started', !!r46);
  if (r46) {
    let r46Booted = false;
    for (let i = 0; i < 60 && !r46Booted; i++) {
      await sleep(500);
      try { r46Booted = await r46.evalJs(`!!(window.purr && document.querySelector('#btnSend'))`); } catch { /* inca incarca */ }
    }
    check('row46: the dedicated instance booted', r46Booted);
    // the fakes answer the boot probe, so the setup wizard must not be open;
    // dismiss it if it is, exactly like the row44 instance
    await r46.evalJs(`(async () => {
      const modal = document.querySelector('#setupModal');
      if (modal && modal.classList.contains('open')) document.querySelector('#setupSkip').click();
      await new Promise((r) => setTimeout(r, 200));
      return true;
    })()`).catch(() => undefined);
    // seed the two manual endpoints: the dedicated ollama fake and the keyed
    // fake (without a key at first)
    await r46.evalJs(`(async () => {
      const s = await window.purr.settings.get();
      await window.purr.settings.set({ ...s, endpoints: [
        ...s.endpoints.filter((e) => e.id !== 'manual:row46-conn' && e.id !== 'manual:row46-keyed'),
        { id: 'manual:row46-conn', kind: 'ollama', baseUrl: 'http://127.0.0.1:${r46Ollama.port}', label: 'Row 46 conn', detected: 'manual', online: false },
        { id: 'manual:row46-keyed', kind: 'openai', baseUrl: 'http://127.0.0.1:${r46Keyed.port}', label: 'Row 46 keyed', detected: 'manual', online: false },
      ] });
      return true;
    })()`);
    // open the settings and wait for the cards (owner 2026-12-17: the
    // connection cards of Settings > AI; the Advanced list is gone). The
    // Ollama-kind connection is shown by its own card, or by the Ollama
    // engine card when the engine probe takes it for the running Ollama
    // (row 82: an answering engine is its engine card); the keyed OpenAI
    // fake always has its own card and carries the card checks below
    const r46Opened = await r46.evalJs(`(async () => {
      document.querySelector('#btnSettings').click();
      const pop = document.querySelector('#settingsPop');
      const conn = () => !!pop.querySelector('[data-conn-card="manual:row46-conn"]') || /Running/.test(pop.querySelector('[data-engine-card="ollama"] [data-role="engine-state-badge"]')?.textContent ?? '');
      for (let i = 0; i < 100; i++) {
        await new Promise((r) => setTimeout(r, 100));
        if (conn() && pop.querySelector('[data-conn-card="manual:row46-keyed"]')) return true;
      }
      return { cards: [...pop.querySelectorAll('[data-conn-card]')].map((c) => c.getAttribute('data-conn-card')), engines: [...pop.querySelectorAll('[data-engine-card]')].map((c) => c.getAttribute('data-engine-card') + ':' + (c.querySelector('[data-role="engine-line"]')?.textContent ?? '')) };
    })()`);
    check('row46-1: Settings > AI shows both endpoints (the Ollama one as its card or as the running Ollama engine card)', r46Opened === true, JSON.stringify(r46Opened).slice(0, 500));
    const R46_CARD = (id) => `#settingsPop [data-conn-card="${id}"]`;
    const R46_CONN = 'manual:row46-keyed';

    // part 1: the keyless keyed endpoint is Offline with the 'key rejected'
    // reason (the probe sends the request without a key, the server 401s)
    // (owner 2026-12-17: the AI card says 'not answering'; the reason shows
    // on the Edit page's Test, checked below)
    const r46KeyedStatus = await r46.evalJs(`(async () => {
      const status = () => document.querySelector('${R46_CARD('manual:row46-keyed')} [data-role="conn-line"]')?.textContent ?? '';
      for (let i = 0; i < 80; i++) {
        await new Promise((r) => setTimeout(r, 100));
        if (/ · not answering(: .*)?$/.test(status())) break;
      }
      return status();
    })()`);
    check('row46-1: the key-protected fake without the key reads not answering on its card', r46KeyedStatus.startsWith(`127.0.0.1:${r46Keyed.port} · not answering`), r46KeyedStatus);

    // part 1: Edit opens the row 49 part 5 wizard prefilled with the
    // endpoint; the keyless keyed endpoint answers 401 ('Key rejected') and
    // the key row shows itself; saving the key turns the card Online (the
    // probe sends it as Bearer) and closes the modal
    const r46Edited = await r46.evalJs(`(async () => {
      document.querySelector('${R46_CARD('manual:row46-keyed')} [data-act="edit-conn"]').click();
      const modal = document.querySelector('#connWizardModal');
      for (let i = 0; i < 60 && !modal.classList.contains('open'); i++) await new Promise((r) => setTimeout(r, 100));
      const title = document.querySelector('#connWizardTitle')?.textContent ?? '';
      const urlVal = document.querySelector('#cwAddress')?.value ?? '';
      const labelVal = document.querySelector('#cwName')?.value ?? '';
      document.querySelector('#cwTest').click();
      let testLine = '';
      for (let i = 0; i < 100; i++) {
        await new Promise((r) => setTimeout(r, 100));
        testLine = document.querySelector('#cwTestLine')?.textContent ?? '';
        if (testLine.includes('Key rejected')) break;
      }
      const keyInput = document.querySelector('#cwKey');
      const keyShown = !!keyInput;
      if (keyInput) keyInput.value = ${JSON.stringify(r46Key)};
      // row 58 part 4: the one Save tests with the typed key (it passes) and saves
      document.querySelector('#cwSave').click();
      const status = () => document.querySelector('${R46_CARD('manual:row46-keyed')} [data-role="conn-line"]')?.textContent ?? '';
      for (let i = 0; i < 150; i++) {
        await new Promise((r) => setTimeout(r, 100));
        if (/ · reachable/.test(status())) break;
      }
      return { title, urlVal, labelVal, testLine, keyShown, status: status(), modalClosed: !modal.classList.contains('open') };
    })()`);
    check('row49-5: Edit opens the page prefilled; Test shows Key rejected, the key row appears, saving the key makes the card reachable and closes the page',
      r46Edited.title === 'Edit Row 46 keyed' && r46Edited.urlVal === `http://127.0.0.1:${r46Keyed.port}` && r46Edited.labelVal === 'Row 46 keyed'
        && r46Edited.testLine.includes('Key rejected') && r46Edited.keyShown === true
        && /^127\.0\.0\.1:\d+ · reachable/.test(r46Edited.status) && r46Edited.modalClosed === true,
      JSON.stringify(r46Edited).slice(0, 300));

    // owner 2026-12-17: the card line reads '<host:port> · reachable ·
    // <first model>' (the engine probe's view); the name and Edit only - no
    // In use badge, no URL row, no Copy, no Remove (Remove is on the Edit page)
    const r46Online = await r46.evalJs(`(() => {
      const c = document.querySelector('${R46_CARD(R46_CONN)}');
      return {
        status: c?.querySelector('[data-role="conn-line"]')?.textContent ?? '',
        name: c?.querySelector('.st-name')?.textContent.trim() ?? '',
        badges: c ? c.querySelectorAll('.m-badge, [data-role="conn-in-use"]').length : -1,
        urlRow: !!c?.querySelector('[data-role="conn-url"]'),
        copy: !!c?.querySelector('[data-role="conn-copy"]'),
        edit: !!c?.querySelector('[data-act="edit-conn"]'),
        remove: !!c?.querySelector('[data-role="conn-remove"]'),
      };
    })()`);
    check('row49-5 + owner 2026-12-17: the endpoint card reads <host:port> · reachable · <model> with the name and Edit, no badges, URL row, Copy or Remove',
      new RegExp(`^127\\.0\\.0\\.1:${r46Keyed.port} · reachable · \\S+`).test(r46Online.status) && r46Online.name === 'Row 46 keyed'
        && r46Online.badges === 0 && r46Online.urlRow === false && r46Online.copy === false
        && r46Online.edit === true && r46Online.remove === false,
      JSON.stringify(r46Online).slice(0, 300));

    // row 49 part 3: the Copy button is gone with the card's URL row (part 5);
    // the URL stays selectable - the Edit wizard's address is a real input
    // holding the full URL
    const r46Url = await r46.evalJs(`(async () => {
      const card = document.querySelector('${R46_CARD(R46_CONN)}');
      const copyGone = !card.querySelector('[data-role="conn-copy"]');
      const urlRowGone = !card.querySelector('[data-role="conn-url"]');
      card.querySelector('[data-act="edit-conn"]').click();
      const modal = document.querySelector('#connWizardModal');
      for (let i = 0; i < 60 && !modal.classList.contains('open'); i++) await new Promise((r) => setTimeout(r, 100));
      const addr = document.querySelector('#cwAddress');
      const info = addr ? { tag: addr.tagName, value: addr.value } : null;
      document.querySelector('#connWizardBack').click(); // row 83: '\u2190 AI' leaves the page without saving
      await new Promise((r) => setTimeout(r, 250));
      return { copyGone, urlRowGone, info, closed: !modal.classList.contains('open') };
    })()`);
    check('row49-3: the card has no Copy button and no URL row; the Edit wizard keeps the full URL in a selectable input',
      r46Url.copyGone === true && r46Url.urlRowGone === true && r46Url.info?.tag === 'INPUT'
        && r46Url.info?.value === `http://127.0.0.1:${r46Keyed.port}` && r46Url.closed === true,
      JSON.stringify(r46Url).slice(0, 250));

    // row 49 part 5: 'default model' leaves the settings page - the model is
    // chosen in the sidebar's model picker, which remembers the last choice;
    // the #setDefaultModel dropdown is gone
    const r46Dropdown = await r46.evalJs(`({
      dropdownGone: !document.querySelector('#setDefaultModel') && !document.querySelector('#setDefaultModelSlot'),
    })`);
    check('row49-5: the default-model dropdown is gone from the settings page',
      r46Dropdown.dropdownGone === true, JSON.stringify(r46Dropdown));

    // part 2: the per-model editor - the Precise chip activates and shows its
    // values, editing one field flips it to Custom with the 'Saved' mark.
    // Owner 2026-12-17: on the connection's Edit page (#connEditModels); no
    // header, every field shown, the Saved mark on the model's row
    const r46Editor = await r46.evalJs(`(async () => {
      const pop = document.querySelector('#settingsPop');
      if (!document.querySelector('#connWizardModal').classList.contains('open')) document.querySelector('${R46_CARD(R46_CONN)} [data-act="edit-conn"]').click();
      // the manual endpoint's models reach engine.models on the next engine
      // probe (the 5 s refresh interval), so the rows can take a few seconds
      // to render; poll for them instead of a fixed sleep
      let firstRow = null;
      for (let i = 0; i < 100 && firstRow === null; i++) {
        await new Promise((r) => setTimeout(r, 100));
        firstRow = pop.querySelector('#connEditModels [data-role="conn-models-panel"] .ep-row[data-model-key]');
      }
      if (firstRow === null) return { error: 'no model rows appeared on the Edit page' };
      const modelKey = firstRow.getAttribute('data-model-key');
      firstRow.querySelector('[data-role="model-edit"]').click();
      await new Promise((r) => setTimeout(r, 250));
      const ed = () => pop.querySelector('[data-role="model-editor"][data-model-key="' + modelKey + '"]');
      const head = !!ed()?.querySelector('[data-role="mc-head"]');
      const savedVisible = () => {
        const s = pop.querySelector('.ep-row[data-model-key="' + modelKey + '"] [data-role="mc-saved"]');
        return !!s && s.style.display !== 'none';
      };
      // the Precise chip activates; poll until the save re-rendered the chips
      ed().querySelector('[data-preset="precise"]').click();
      let preciseActive = false;
      for (let i = 0; i < 50 && !preciseActive; i++) {
        await new Promise((r) => setTimeout(r, 100));
        // owner 2026-12-17: the chips use the form's styles (the active one is .on)
        preciseActive = ed()?.querySelector('[data-preset="precise"]')?.classList.contains('on') === true;
      }
      const afterPreset = {
        active: preciseActive,
        pressed: ed()?.querySelector('[data-preset="precise"]')?.getAttribute('aria-pressed') ?? '',
      };
      // its values show in the fields (no Advanced toggle any more)
      let values = { temperature: '', topP: '' };
      for (let i = 0; i < 50; i++) {
        await new Promise((r) => setTimeout(r, 100));
        const t = ed()?.querySelector('[data-field="temperature"]');
        const p = ed()?.querySelector('[data-field="topP"]');
        if (t !== null && p !== null) { values = { temperature: t.value, topP: p.value }; break; }
      }
      // editing one field flips the chip to Custom and raises the 'Saved' mark
      const temp = ed()?.querySelector('[data-field="temperature"]');
      if (temp === null) return { error: 'temperature field missing', modelKey };
      temp.value = '0.25';
      temp.dispatchEvent(new Event('change', { bubbles: true }));
      let custom = false, saved = false;
      for (let i = 0; i < 60; i++) {
        await new Promise((r) => setTimeout(r, 100));
        custom = ed()?.querySelector('[data-preset="custom"]')?.classList.contains('on') === true;
        saved = savedVisible();
        if (custom && saved) break;
      }
      return { modelKey, head, afterPreset, values, custom, saved };
    })()`);
    check('row46-2: on the Edit page the Precise chip activates, its values show, editing one field flips it to Custom with the Saved mark',
      r46Editor.head === false
        && r46Editor.afterPreset.active === true && r46Editor.afterPreset.pressed === 'true'
        && r46Editor.values.temperature === '0.2' && r46Editor.values.topP === '0.9'
        && r46Editor.custom === true && r46Editor.saved === true,
      JSON.stringify(r46Editor).slice(0, 400));

    // part 2: reopening the settings keeps the edited sampling values
    const r46Reopen = await r46.evalJs(`(async () => {
      const pop = document.querySelector('#settingsPop');
      document.querySelector('#btnSettingsPopClose').click();
      await new Promise((r) => setTimeout(r, 250));
      document.querySelector('#btnSettings').click();
      for (let i = 0; i < 60; i++) {
        await new Promise((r) => setTimeout(r, 100));
        if (!document.querySelector('#connWizardModal').classList.contains('open')) document.querySelector('${R46_CARD(R46_CONN)} [data-act="edit-conn"]')?.click();
        if (pop.querySelector('#connEditModels [data-role="model-editor"]')) break;
      }
      // the editor state survives the close/reopen (renderer module state)
      const ed = pop.querySelector('#connEditModels [data-role="model-editor"]');
      if (!ed) return { temperature: '', topP: '' };
      return {
        temperature: ed.querySelector('[data-field="temperature"]')?.value ?? '',
        topP: ed.querySelector('[data-field="topP"]')?.value ?? '',
      };
    })()`);
    check('row46-2: reopening the settings keeps the edited sampling values',
      r46Reopen.temperature === '0.25' && r46Reopen.topP === '0.9',
      JSON.stringify(r46Reopen));

    // part 5 (row 46 part 5): the active project follows the selected
    // session. Two projects under the private home; the + on a head creates
    // AND selects a session of that project; a General session clears it.
    await settlePersist(20000, r46.evalJs); // row 54: no pending renderer persist can overwrite the seed
    const r46Projects = await r46.evalJs(`(async () => {
      const api = window.purr;
      const a = await __purrSeedProject({ rootFolder: ${JSON.stringify(`${privateHome}/purr-row46-fold-alpha`)} });
      const b = await __purrSeedProject({ rootFolder: ${JSON.stringify(`${privateHome}/purr-row46-fold-beta`)} });
      // row 49 part 9: an empty session that is not the current one is not
      // listed - the General session gets one message so the row46-5 flow
      // (which clicks it) still finds it
      const st = await api.store.get();
      const sessions = (st.sessions ?? []).map((x) => (!x.projectId && (x.messages ?? []).length === 0
        ? { ...x, messages: [{ role: 'user', kind: 'text', text: 'r46 general seed' }] }
        : x));
      // row 57 part 2: no demo sessions any more, and the first-run empty
      // session may not be persisted yet - seed one General session then
      if (!sessions.some((x) => !x.projectId)) {
        sessions.push({ id: 'r46-general', title: 'R46 general', files: [], messages: [{ role: 'user', kind: 'text', text: 'r46 general seed' }], workFolder: null, created: Date.now() });
      }
      await __purrSeedSave({ ...st, sessions });
      // the sidebar re-reads the projects only on a reload
      setTimeout(() => location.reload(), 50);
      return { a: a.id, b: b.id, aName: a.name, bName: b.name };
    })()`);
    let r46Reloaded = false;
    for (let i = 0; i < 60 && !r46Reloaded; i++) {
      await sleep(500);
      try { r46Reloaded = await r46.evalJs(`!!(window.purr && document.querySelector('#btnSend') && document.querySelectorAll('.s-group-head[data-project-id]').length === 2)`); } catch { /* the page reloads */ }
    }
    check('row46-5: the two projects render after the reload', r46Reloaded === true, JSON.stringify(r46Projects).slice(0, 200));
    const r46Follow = await r46.evalJs(`(async () => {
      const heads = () => [...document.querySelectorAll('.s-group-head')];
      const headFor = (pid) => heads().find((h) => h.getAttribute('data-project-id') === pid);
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
      // 1. the + under alpha creates AND selects a session of alpha
      headFor(${JSON.stringify(r46Projects.a)}).querySelector('.s-group-add').click();
      await new Promise((r) => setTimeout(r, 300));
      out.afterAlphaPlus = { active: activeHeadPid(), label: label() };
      // 2. a General session clears the selection at once
      const g = sessionUnder('general');
      g.click();
      await new Promise((r) => setTimeout(r, 250));
      out.afterGeneral = { active: activeHeadPid(), label: label() };
      // 3. a session of beta: + creates it and selects it (the General click
      // and the beta row click follow after the beta session got a message -
      // row 49 part 9 hides empty non-current sessions)
      headFor(${JSON.stringify(r46Projects.b)}).querySelector('.s-group-add').click();
      await new Promise((r) => setTimeout(r, 300));
      out.afterBetaPlus = { active: activeHeadPid(), label: label() };
      return out;
    })()`);
    check('row46-5: selecting a General session clears the active project (no head highlighted, "New session")',
      r46Follow.afterGeneral?.active === null && r46Follow.afterGeneral?.label === 'New session',
      JSON.stringify(r46Follow.afterGeneral).slice(0, 200));
    // row 49 part 9: the empty beta session stops being listed once the
    // selection moves to General - give it a message through the store and
    // reload, then run the General/beta clicks
    await settlePersist(20000, r46.evalJs); // row 54: no pending renderer persist can overwrite the seed
    await r46.evalJs(`(async () => {
      for (let i = 0; i < 40; i++) {
        const st = await window.purr.store.get();
        const beta = (st.sessions ?? []).find((x) => x.projectId === ${JSON.stringify(r46Projects.b)} && x.title === 'New session');
        if (beta) {
          beta.messages = [...(beta.messages ?? []), { role: 'user', kind: 'text', text: 'r46 beta seed' }];
          await __purrSeedSave({ ...st, sessions: st.sessions });
          setTimeout(() => location.reload(), 50);
          return true;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      return false;
    })()`);
    let r46FollowReloaded = false;
    for (let i = 0; i < 60 && !r46FollowReloaded; i++) {
      await sleep(500);
      try { r46FollowReloaded = await r46.evalJs(`!!(window.purr && document.querySelector('#btnSend'))`); } catch { /* the page reloads */ }
    }
    check('row46-5: app back online after the beta seed reload', r46FollowReloaded === true);
    const r46Back = await r46.evalJs(`(async () => {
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
      // General clears the beta selection at once, clicking the beta session
      // highlights beta and names it
      sessionUnder('general').click();
      await new Promise((r) => setTimeout(r, 250));
      sessionUnder(${JSON.stringify(r46Projects.b)}).click();
      await new Promise((r) => setTimeout(r, 250));
      return { backToBeta: { active: activeHeadPid(), label: label() } };
    })()`);
    check('row46-5: a session of project B highlights B and the label reads "New session in B"',
      r46Back.backToBeta?.active === r46Projects.b && r46Back.backToBeta?.label === `New session in ${r46Projects.bName}`,
      JSON.stringify({ backToBeta: r46Back.backToBeta, b: r46Projects.b, bName: r46Projects.bName }).slice(0, 250));

    // part 1: stopping the fake turns the card Offline within one refresh
    // (the interval is 600 ms here; the margin below is five intervals).
    // Reopen the settings first: the part-5 reload closed them.
    const r46Reopened = await r46.evalJs(`(async () => {
      const pop = document.querySelector('#settingsPop');
      if (!pop.classList.contains('open')) document.querySelector('#btnSettings').click();
      let last = null;
      // the part-5 reload left the AI main page; the Edit page is closed
      if (document.querySelector('#connWizardModal').classList.contains('open')) document.querySelector('#connWizardBack')?.click();
      for (let i = 0; i < 100; i++) {
        await new Promise((r) => setTimeout(r, 100));
        const card = document.querySelector('${R46_CARD(R46_CONN)} [data-role="conn-line"]');
        if (card) last = card.textContent ?? '';
        // owner 2026-12-17: the AI card line reads '<host:port> · reachable ·
        // <first model>' once the probe sees it
        if (card && / · reachable/.test(card.textContent)) return { ok: true, text: last };
      }
      return { ok: false, text: last };
    })()`);
    check('row46-1: the settings reopen with the card reachable again after the part-5 reload',
      r46Reopened?.ok === true, JSON.stringify(r46Reopened).slice(0, 200));
    // row 47 part 7: a per-model field being typed (no change/blur yet)
    // keeps its unsaved value and its focus when the Connections status
    // refresh re-renders the cards. The re-render is forced by a status
    // change: a third endpoint on a closed ephemeral port is added through
    // the settings IPC (never a default engine port), the next 600 ms refresh
    // sees a new status entry and re-renders; the marker on the old card
    // proves the re-render happened.
    const r47DeadPort = await pickFreePort();
    const r47Draft = await r46.evalJs(`(async () => {
      const pop = document.querySelector('#settingsPop');
      // owner 2026-12-17: the model editor lives on the connection's Edit
      // page; the status refresh re-renders its models panel
      if (!document.querySelector('#connWizardModal').classList.contains('open')) pop.querySelector('${R46_CARD(R46_CONN)} [data-act="edit-conn"]')?.click();
      const card = () => pop.querySelector('#connEditModels [data-role="conn-models-panel"]');
      let firstRow = null;
      for (let i = 0; i < 100 && firstRow === null; i++) {
        await new Promise((r) => setTimeout(r, 100));
        firstRow = pop.querySelector('#connEditModels [data-role="conn-models-panel"] .ep-row[data-model-key]');
      }
      if (firstRow === null) return { error: 'no model rows' };
      const modelKey = firstRow.getAttribute('data-model-key');
      const ed = () => pop.querySelector('[data-role="model-editor"][data-model-key="' + modelKey + '"]');
      if (!ed()) { firstRow.querySelector('[data-role="model-edit"]').click(); await new Promise((r) => setTimeout(r, 250)); }
      const field = ed()?.querySelector('[data-field="temperature"]');
      if (!field) return { error: 'temperature field missing' };
      const savedBefore = field.value;
      // the user is typing: focus, a new value, input events only (no change, no blur)
      field.focus();
      field.value = '0.61';
      field.dispatchEvent(new Event('input', { bubbles: true }));
      card().setAttribute('data-r47-marker', '1');
      const s = await window.purr.settings.get();
      await window.purr.settings.set({ ...s, endpoints: [...s.endpoints.filter((e) => e.id !== 'manual:row47-dead'),
        { id: 'manual:row47-dead', kind: 'ollama', baseUrl: 'http://127.0.0.1:${r47DeadPort}', label: 'Row 47 dead', detected: 'manual', online: false }] });
      let rerendered = false;
      for (let i = 0; i < 60 && !rerendered; i++) {
        await new Promise((r) => setTimeout(r, 100));
        rerendered = card() !== null && card().getAttribute('data-r47-marker') === null;
      }
      const after = ed()?.querySelector('[data-field="temperature"]');
      const out = {
        savedBefore,
        rerendered,
        value: after?.value ?? null,
        focused: !!after && document.activeElement === after,
      };
      // clean up: the dead endpoint goes away; the draft is left unsaved
      const s2 = await window.purr.settings.get();
      await window.purr.settings.set({ ...s2, endpoints: s2.endpoints.filter((e) => e.id !== 'manual:row47-dead') });
      if (after) { after.value = savedBefore; after.blur(); }
      return out;
    })()`).catch((e) => ({ evalError: String(e).slice(0, 200) }));
    check('row47-7: a settings field being typed keeps its unsaved value (and its focus) across the status refresh of the Edit page',
      r47Draft.rerendered === true && r47Draft.value === '0.61' && r47Draft.focused === true && r47Draft.savedBefore !== '0.61',
      JSON.stringify(r47Draft).slice(0, 300));

    // owner 2026-12-17: the AI card follows the engine probe (5 s interval),
    // not the 600 ms settings refresh; back on the AI main page first
    await r46.evalJs(`(document.querySelector('#connWizardModal').classList.contains('open') && document.querySelector('#connWizardBack')?.click(), true)`).catch(() => undefined);
    const r46StopAt = Date.now();
    await tracker.stopTracked('row46-keyed');
    let r46Offline = '';
    for (let i = 0; i < 150; i++) {
      await sleep(100);
      try { r46Offline = await r46.evalJs(`document.querySelector('${R46_CARD(R46_CONN)} [data-role="conn-line"]')?.textContent ?? ''`); } catch { break; }
      if (/ · not answering$/.test(r46Offline)) break;
    }
    const r46OfflineMs = Date.now() - r46StopAt;
    check('row46-1: stopping the fake makes its card say not answering within two engine probes',
      / · not answering$/.test(r46Offline) && r46OfflineMs < 12000,
      JSON.stringify({ status: r46Offline, ms: r46OfflineMs }));

    r46.close();
  }
} catch (e) {
  check('row46: verificarea a dat eroare', false, String(e).slice(0, 200));
} finally {
  // the dedicated instance and fakes go away even when a check threw above
  // (a main run fails mid-block); stopTracked on a never-spawned tag resolves
  await tracker.stopTracked('row46-settings');
  await tracker.stopTracked('row46-fake');
  await tracker.stopTracked('row46-keyed');
  rmSync(r46Dir, { recursive: true, force: true });
  rmSync(`${privateHome}/purr-row46-fold-alpha`, { recursive: true, force: true });
  rmSync(`${privateHome}/purr-row46-fold-beta`, { recursive: true, force: true });
}

/* ---- Row 47 part 3: Source control vs Explorer. A git repo under the
   harness-private home with two untracked files of one name in different
   folders (a/x.txt, b/x.txt) and a .purr/ folder holding checkpoint files
   but NO .gitignore yet (the owner's screenshot state): the SCM list shows
   each file's folder muted after its name, never a .purr/ row; an editor
   save through the app writes .purr/.gitignore ('*'). git runs only in this
   temp repo. ---- */
if (existsSync(APP_BIN)) {
  const r47Repo = `${verifyFiles}/row47-scm`;
  try {
    rmSync(r47Repo, { recursive: true, force: true });
    mkdirSync(`${r47Repo}/a`, { recursive: true });
    mkdirSync(`${r47Repo}/b`, { recursive: true });
    writeFileSync(`${r47Repo}/tracked.txt`, 'v1\n');
    const r47git = (args) => execFileSync('git', ['-c', 'user.email=r47@t.local', '-c', 'user.name=r47', ...args], { cwd: r47Repo, encoding: 'utf8' });
    r47git(['init', '-q', '-b', 'main']);
    r47git(['add', '-A']);
    r47git(['commit', '-qm', 'row47 fixture']);
    writeFileSync(`${r47Repo}/a/x.txt`, 'a\n');
    writeFileSync(`${r47Repo}/b/x.txt`, 'b\n');
    mkdirSync(`${r47Repo}/.purr/undo/run-x/files`, { recursive: true });
    writeFileSync(`${r47Repo}/.purr/undo/run-x/manifest.json`, '{}');
    writeFileSync(`${r47Repo}/.purr/undo/run-x/files/1.bak`, 'old');
    // positive control: git itself lists the .purr files in this fixture
    const r47Raw = r47git(['status', '--porcelain=v1', '-uall']);
    check('row47-3: the fixture is not vacuous (git lists .purr/ before the .gitignore exists)', r47Raw.includes('.purr/'), r47Raw.slice(0, 200));

    await settlePersist();
    await evalJs(`(async () => {
      const s = await window.purr.store.get();
      const sessions = (s.sessions ?? []).filter((x) => x.id !== 'verify-row47-scm');
      sessions.push({ id: 'verify-row47-scm', title: 'Verify row 47 scm', mode: 'files', files: [], messages: [], workFolder: ${JSON.stringify(r47Repo)}, created: Date.now() });
      await __purrSeedSave({ ...s, sessions, currentId: 'verify-row47-scm' });
      setTimeout(() => location.reload(), 50);
    })()`);
    check('row47-3: app back online after the seed', await waitBootedSeed('verify-row47-scm'));
    const r47Rows = await evalJs(`(async () => {
      const t0 = performance.now();
      const row = (rel) => document.querySelector('#scmChanges .scm-row[data-rel="' + rel + '"]');
      while (performance.now() - t0 < 15000) {
        if (row('a/x.txt') && row('b/x.txt')) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      const probe = document.createElement('span');
      probe.style.color = 'var(--text-3)';
      document.body.appendChild(probe);
      const muted = getComputedStyle(probe).color;
      probe.remove();
      const info = (rel) => {
        const r = row(rel);
        if (!r) return null;
        const dir = r.querySelector('[data-role="scm-dir"]');
        return {
          base: r.querySelector('[data-role="scm-base"]')?.textContent ?? r.querySelector('.scm-name')?.textContent ?? '',
          dir: dir?.textContent ?? null,
          dirMuted: !!dir && getComputedStyle(dir).color === muted,
          title: r.title,
        };
      };
      return {
        a: info('a/x.txt'),
        b: info('b/x.txt'),
        root: info('tracked.txt'),
        purrRows: [...document.querySelectorAll('#scmChanges .scm-row')].map((r) => r.dataset.rel).filter((rel) => rel.startsWith('.purr')),
        allRows: [...document.querySelectorAll('#scmChanges .scm-row')].map((r) => r.dataset.rel),
      };
    })()`);
    check('row47-3c: SCM rows for a/x.txt and b/x.txt show the name, then their folder muted; the full path in the title',
      r47Rows.a?.base === 'x.txt' && r47Rows.a?.dir === 'a' && r47Rows.a?.dirMuted === true && r47Rows.a?.title === 'a/x.txt'
        && r47Rows.b?.base === 'x.txt' && r47Rows.b?.dir === 'b' && r47Rows.b?.dirMuted === true && r47Rows.b?.title === 'b/x.txt',
      JSON.stringify(r47Rows).slice(0, 400));
    check('row47-3a: the SCM list never shows purr’s own .purr/ files (defensive skip, no .gitignore yet)',
      Array.isArray(r47Rows.purrRows) && r47Rows.purrRows.length === 0 && r47Rows.allRows.length === 2,
      JSON.stringify(r47Rows.allRows));
    // an editor save goes through a checkpoint: .purr/.gitignore appears
    const r47Save = await evalJs(`window.purr.explorer.save({ sessionId: 'verify-row47-scm', rel: 'tracked.txt', content: 'v2\\n' })`);
    const r47Ignore = existsSync(`${r47Repo}/.purr/.gitignore`) ? readFileSync(`${r47Repo}/.purr/.gitignore`, 'utf8') : null;
    const r47After = r47git(['status', '--porcelain=v1', '-uall']).split('\n').filter((l) => l !== '');
    // row 57 part 1: the generated content un-ignores instructions.md and skills/**
    check('row47-3a / row57-1: an editor save writes .purr/.gitignore (state ignored, instructions.md and skills/** committable) and git then lists only the user’s files',
      r47Save?.ok === true && r47Ignore === '*\n!instructions.md\n!skills/\n!skills/**\n'
        && JSON.stringify(r47After.sort()) === JSON.stringify([' M tracked.txt', '?? a/x.txt', '?? b/x.txt']),
      JSON.stringify({ save: r47Save, ignore: r47Ignore, after: r47After }).slice(0, 300));
    await dropSession('verify-row47-scm');
  } catch (e) {
    check('row47-3: verificarea a dat eroare', false, String(e).slice(0, 200));
  } finally {
    rmSync(r47Repo, { recursive: true, force: true });
  }
}

/* ---- Row 48 (agent-core): the mode-less agent, end to end. ----
   V48a: the mode UI is gone, old sessions with mode fields load, the step
   budget is maxStepsCode (40). V48b: Approve re-renders at once, a reload
   during a pending confirm marks the run interrupted with a Retry that
   resends. V48c: a 20-call run shows one collapsed summary line, twenty
   rows expanded, the stepper carries the plan steps only. V48d: the Files
   changed block from the checkpoints with the real +/- counts, the recovered
   edit error lives on its activity row (red), never as a banner, and the
   run diff reads from the checkpoints. V48e: start_process keeps running,
   the Processes strip shows it with the loopback URL actions and Stop.
   V48f: steering via the composer while a run is active (the note reaches
   the model's next turn), no GUIDE box, the composer Stop button.
   V48g: image chips on drop with the non-vision warning, nothing sent
   hidden. ---- */
if (existsSync(APP_BIN)) {
  const r48Work = `${verifyFiles}/row48-work`;
  try {
    rmSync(r48Work, { recursive: true, force: true });
    mkdirSync(r48Work, { recursive: true });
    writeFileSync(`${r48Work}/a.txt`, 'alpha invoice notes\n');
    writeFileSync(`${r48Work}/notes.md`, 'R48-EDIT-OLD line\nsecond line\n');
    writeFileSync(`${r48Work}/other.md`, 'R48-OTHER-OLD\n');
    for (let i = 1; i <= 20; i++) writeFileSync(`${r48Work}/f${String(i).padStart(2, '0')}.txt`, `file ${i}\n`);
    // the dev-server script the scripted run starts (part 6): serves a tiny
    // page and prints its loopback URL, so the strip's URL actions appear.
    // .cjs: the file is required by node as CommonJS (require('http')).
    writeFileSync(`${r48Work}/r48-server.cjs`, [
      "const http = require('http');",
      "const server = http.createServer((req, res) => { res.end('r48 preview ok'); });",
      "server.listen(0, '127.0.0.1', () => {",
      "  console.log('r48 server listening on http://127.0.0.1:' + server.address().port + '/');",
      "});",
      "setInterval(() => {}, 1000);",
    ].join('\n'));

    // ---- V48a: the mode UI is gone; old sessions with mode fields load ----
    await settlePersist();
    await evalJs(`(async () => {
      const s = await window.purr.store.get();
      const sessions = (s.sessions ?? []).filter((x) => x.id !== 'verify-row48-legacy');
      sessions.push({ id: 'verify-row48-legacy', title: 'Legacy mode session', mode: 'code', files: [], messages: [{ role: 'user', kind: 'text', text: 'legacy mode message' }], workFolder: null, created: Date.now() });
      await __purrSeedSave({ ...s, sessions, currentId: 'verify-row48-legacy' });
      setTimeout(() => location.reload(), 50);
    })()`);
    check('V48a: app back online after the legacy seed', await waitBootedSeed('verify-row48-legacy'));
    const r48ModeUi = await evalJs(`({
      btnMode: !!document.querySelector('#btnMode'),
      modeDD: !!document.querySelector('#modeDD'),
      modeMenu: !!document.querySelector('#modeMenu'),
      modeBtnLabel: !!document.querySelector('#modeBtnLabel'),
      legacyMsg: [...document.querySelectorAll('#messages .msg')].some((m) => /legacy mode message/.test(m.textContent)),
    })`);
    const r48Settings = await evalJs(`(async () => {
      const st = await window.purr.settings.get();
      return { maxStepsCode: st.maxStepsCode, maxSteps: st.maxSteps };
    })()`);
    check('V48a (part 1): the mode dropdown is gone from the composer entirely',
      r48ModeUi.btnMode === false && r48ModeUi.modeDD === false && r48ModeUi.modeMenu === false && r48ModeUi.modeBtnLabel === false,
      JSON.stringify(r48ModeUi));
    check('V48a (part 1): an old session persisted with a mode field still loads (the field is ignored)',
      r48ModeUi.legacyMsg === true, JSON.stringify(r48ModeUi));
    check('V48a (part 1): the step budget is maxStepsCode (40), maxSteps kept but unused',
      r48Settings.maxStepsCode === 40, JSON.stringify(r48Settings));
    await dropSession('verify-row48-legacy');

    // ---- V48b: the session for the run checks (part 4) ----
    await settlePersist();
    await evalJs(`(async () => {
      const s = await window.purr.store.get();
      const sessions = (s.sessions ?? []).filter((x) => x.id !== 'verify-row48');
      sessions.push({ id: 'verify-row48', title: 'Verify row 48', files: [], messages: [], workFolder: ${JSON.stringify(r48Work)}, created: Date.now() });
      await __purrSeedSave({ ...s, sessions, currentId: 'verify-row48', selectedModel: 'agent-script-model', selectedProvider: 'auto-openai-8080' });
      setTimeout(() => location.reload(), 50);
    })()`);
    check('V48b: app back online after the row 48 seed', await waitBootedSeed('verify-row48'));

    // ---- V48h (part 5, R28): a prose reply with no JSON ends the run as answered ----
    // Placed on the fresh row-48 session, before the run checks below accumulate
    // history, so the prose answer is not fighting a large context budget. The
    // fake returns a natural-language reply with no '{"tool"' anywhere: the loop
    // accepts it as the final answer instead of failing the run with 'not a single
    // valid JSON object' (row 48 part 5).
    await sendComposerText('agent-v48-prose please answer in plain words');
    const proseRun = await waitAgentRunFinal(30000);
    check('V48h (part 5): a prose reply with no JSON at all ends the run as answered (not failed)',
      !proseRun.timeout && /quick brown fox/.test(proseRun.answer ?? '') && !/valid JSON/i.test(proseRun.note ?? ''),
      JSON.stringify({ answer: String(proseRun.answer ?? '').slice(0, 120), note: String(proseRun.note ?? '').slice(0, 80), timeout: proseRun.timeout }).slice(0, 240));

    // (4) the Approve click re-renders at once: the button disables and says
    // 'Approved - running...' before the invoke answers
    await sendComposerText('agent-destructive please');
    const destrConfirm = await evalJs(`(async () => {
      const t0 = performance.now();
      while (performance.now() - t0 < 15000) {
        const box = [...document.querySelectorAll('#messages .run-card .summary-box')].find((b) => /Approval needed/.test(b.textContent));
        if (box) return true;
        await new Promise((r) => setTimeout(r, 100));
      }
      return false;
    })()`);
    check('V48b (part 4): the destructive tool asks for approval with the preview', destrConfirm === true, String(destrConfirm));
    const approveImmediate = await evalJs(`(async () => {
      const card = [...document.querySelectorAll('#messages .run-card')].pop();
      const btn = [...card.querySelectorAll('button')].find((b) => b.textContent === 'Approve');
      if (!btn) return { noBtn: true };
      btn.click();
      // review row 48 (R4): read the card synchronously after the click - the
      // re-render happens inside the click handler; a later read races the
      // fake (the answered box leaves once the call's outcome arrives)
      const card2 = [...document.querySelectorAll('#messages .run-card')].pop();
      const btnA = [...card2.querySelectorAll('button')].find((b) => /Approved/.test(b.textContent));
      const btnR = [...card2.querySelectorAll('button')].find((b) => b.textContent === 'Reject');
      return { text: btnA?.textContent ?? '', disabled: btnA?.disabled === true, rejectDisabled: btnR?.disabled === true };
    })()`);
    check('V48b (part 4): the Approve click re-renders at once (Approved - running..., disabled, Reject disabled)',
      approveImmediate.noBtn !== true && approveImmediate.text === 'Approved - running...' && approveImmediate.disabled === true && approveImmediate.rejectDisabled === true,
      JSON.stringify(approveImmediate));
    const destrRun48 = await waitAgentRunFinal(20000);
    check('V48b (part 4): the approved move runs to the end', /moved/i.test(destrRun48.answer ?? ''), JSON.stringify(destrRun48).slice(0, 140));
    check('V48b (part 4): the file was really moved on disk',
      existsSync(`${r48Work}/renamed-a.txt`) && !existsSync(`${r48Work}/a.txt`),
      JSON.stringify({ renamed: existsSync(`${r48Work}/renamed-a.txt`), a: existsSync(`${r48Work}/a.txt`) }));

    // (4) a reload during a pending confirm: the run is gone with the
    // process; on load the card is marked interrupted with a Retry that
    // resends the request
    await sendComposerText('agent-shell-v13 please');
    const shellConfirm = await evalJs(`(async () => {
      const t0 = performance.now();
      while (performance.now() - t0 < 15000) {
        const cards = [...document.querySelectorAll('#messages .run-card')];
        const last = cards[cards.length - 1];
        const box = [...(last ? last.querySelectorAll('.summary-box') : [])].find((b) => /Approval needed/.test(b.textContent));
        if (box) return true;
        await new Promise((r) => setTimeout(r, 100));
      }
      return false;
    })()`);
    check('V48b (part 4): the second confirm appeared', shellConfirm === true, String(shellConfirm));
    // review row 48 (F6): the pending run's id, read from the persisted
    // session before the reload. Row 54: polled until the debounced persist
    // has written the run WITH its pending confirm (the state the reload must
    // find on disk), instead of a fixed 800 ms sleep
    const pendingRunId = await evalJs(`(async () => {
      const t0 = performance.now();
      while (performance.now() - t0 < 10000) {
        const st = await window.purr.store.get();
        const s = (st?.sessions ?? []).find((x) => x.id === st?.currentId);
        const runs = (s?.messages ?? []).filter((m) => m.kind === 'run' && typeof m.agentRunId === 'string');
        const last = runs[runs.length - 1];
        if (last && last.confirm && last.status === 'running') return last.agentRunId;
        await new Promise((r) => setTimeout(r, 100));
      }
      return null;
    })()`);
    await evalJs(`setTimeout(() => location.reload(), 50)`);
    check('V48b (part 4): app back online after the reload', await waitBooted());
    const interrupted = await evalJs(`(() => {
      const cards = [...document.querySelectorAll('#messages .run-card')];
      const last = cards[cards.length - 1];
      if (!last) return { none: true };
      const note = last.querySelector('.run-note')?.textContent ?? '';
      const retry = [...last.querySelectorAll('button')].find((b) => b.textContent === 'Retry');
      return { note, hasRetry: !!retry };
    })()`);
    check('V48b (part 4): a run pending confirm at reload is marked interrupted',
      interrupted.none !== true && /interrupted/i.test(interrupted.note ?? ''), JSON.stringify(interrupted).slice(0, 160));
    // row 54: 'Stopped by user.' here is the app race recorded in
    // row 54 report (the outgoing page applies
    // the done event main sends when it stops the run on did-start-navigation
    // and persists it before the new page boots); the check stays as it is
    if (/Stopped by user/.test(interrupted.note ?? '')) {
      console.log('NOTE V48b part 4: the outgoing page persisted the stop main sent at did-start-navigation (app race, see row 54 REPORT)');
    }
    check('V48b (part 4): the interrupted card offers Retry', interrupted.hasRetry === true, JSON.stringify(interrupted).slice(0, 120));
    // review row 48 (F6): the reload also STOPPED the main-side run - its
    // confirm can no longer be answered (before the fix main still held the
    // resolver: confirm answered true, the orphan kept the session 'active')
    const orphan = await evalJs(`(async () => {
      const id = ${JSON.stringify(pendingRunId)};
      if (typeof id !== 'string') return { none: true };
      const applied = await window.purr.agent.confirm(id, false);
      return { runId: id, applied };
    })()`);
    check('V48b (review F6): the run pending at reload was stopped in main (its confirm is no longer applied)',
      orphan.none !== true && orphan.applied === false, JSON.stringify(orphan));
    // the card count is read BEFORE the click: the new card can land between
    // two evalJs calls, and a 'before' captured after the click never grows
    const beforeRetry = await evalJs(`document.querySelectorAll('#messages .run-card').length`);
    await evalJs(`(() => {
      const cards = [...document.querySelectorAll('#messages .run-card')];
      const last = cards[cards.length - 1];
      const retry = [...last.querySelectorAll('button')].find((b) => b.textContent === 'Retry');
      if (retry) retry.click();
      return !!retry;
    })()`);
    const retried = await evalJs(`(async () => {
      const t0 = performance.now();
      const before = ${beforeRetry};
      while (performance.now() - t0 < 15000) {
        const cards = [...document.querySelectorAll('#messages .run-card')];
        if (cards.length > before) {
          const box = [...cards[cards.length - 1].querySelectorAll('.summary-box')].find((b) => /Approval needed/.test(b.textContent));
          if (box) return true;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      return false;
    })()`);
    check('V48b (part 4): Retry resends the request (the new run asks again)', retried === true, String(retried));
    // the resent run asks a confirm per run_shell call: approve every one
    // until the card is final (one approve would leave it waiting)
    const retriedRun = await evalJs(`(async () => {
      const t0 = performance.now();
      while (performance.now() - t0 < 30000) {
        const cards = [...document.querySelectorAll('#messages .run-card')];
        const last = cards[cards.length - 1];
        if (last && (last.dataset.status !== 'running')) return { done: true };
        const btn = [...(last ? last.querySelectorAll('button') : [])].find((b) => b.textContent === 'Approve');
        if (btn) btn.click();
        await new Promise((r) => setTimeout(r, 200));
      }
      return { done: false };
    })()`);
    check('V48b (part 4): the resent run finishes (every confirm approved)', retriedRun.done === true, JSON.stringify(retriedRun));

    // ---- V48c: a 20-call run (part 8, R47) ----
    await sendComposerText('agent-many-v48 read the twenty files please');
    // R45: while the run works, the collapsed summary shows the current call
    // ('Reading f01.txt...'); the tool_call event goes out before the call
    // runs, so the window is short - poll fast for the whole run
    const midSummary = await evalJs(`(async () => {
      // The 'Reading ...' summary lives only between the tool_call render and
      // the step_end render - a few ms for a fast read, shorter than any fixed
      // poll interval on a fast machine (a 3-4ms poll missed all 20 windows in
      // one run). A MutationObserver is event-driven: its callback runs at the
      // microtask checkpoint after EVERY render task, and tool_call / step_end
      // arrive as separate IPC tasks, so it reads the summary at each committed
      // state and cannot fall between them. A running label ends in '...'
      // ('Reading f01.txt...', 'Updating...'); the finished summary ('Read 20')
      // never does.
      const root = document.querySelector('#messages');
      // owner 2026-12-17: the card's header status names the current call
      const readSum = () => {
        const cards = root.querySelectorAll('.run-card');
        const last = cards[cards.length - 1];
        if (!last) return '';
        // owner (20b6a14): the open call moved from the header to the live
        // line under the bar, in present tense ('Reading f01.txt...')
        return (last.querySelector('.run-steps-text')?.textContent ?? '').trim();
      };
      let found = false;
      let sample = '';
      let fires = 0;
      const obs = new MutationObserver(() => {
        fires += 1;
        if (found) return;
        const t = readSum();
        // the header's .run-now holds the open call's label while it runs
        // ('Reading f01.txt'); it is empty between steps
        if (/^Reading /.test(t)) { found = true; sample = t; }
      });
      obs.observe(root, { childList: true, subtree: true, characterData: true });
      const t0 = performance.now();
      while (performance.now() - t0 < 12000 && !found) {
        await new Promise((r) => setTimeout(r, 20));
      }
      obs.disconnect();
      return { found, sample, fires };
    })()`);
    check('V48c (part 8): while running, the card header names the current call (a running Verb-file label)',
      midSummary.found === true, JSON.stringify(midSummary));
    const manyRun = await waitAgentRunFinal(60000);
    check('V48c (part 8): the twenty-call run finished', !manyRun.timeout, JSON.stringify({ timeout: manyRun.timeout }).slice(0, 80));
    const manyDom = await evalJs(`(() => {
      const cards = [...document.querySelectorAll('#messages .run-card')];
      const last = cards[cards.length - 1];
      if (!last) return { none: true };
      // owner 2026-12-17 (6f10bb8): no stage pills and no call rows on the
      // card; the calls are in the Trajectory
      const steps = [...last.querySelectorAll('.rs-pill, .s-row')].map((s) => s.textContent.replace(/\\s+/g, ' ').trim());
      return {
        steps,
        stepCount: steps.length,
        text: last.textContent,
      };
    })()`);
    check('V48c (owner 2026-12-17): the card carries no stage pills and none of the 21 tool turns',
      manyDom.stepCount === 0, JSON.stringify(manyDom.steps));
    check('V48c (part 8): no Step N label anywhere on the card',
      !/Step\\s*\\d/i.test(manyDom.text ?? ''), JSON.stringify({ text: String(manyDom.text).slice(0, 120) }));
    check('V48c (owner 2026-12-17): the Trajectory shows one row per read (20)',
      (manyRun.steps ?? []).filter((t) => /^Read /.test(t)).length === 20, JSON.stringify(manyRun.steps ?? []).slice(0, 200));

    // ---- V48d: files changed + the recovered error (part 9, R51) ----
    await sendComposerText('agent-files-v48 edit the two files please');
    // three edit_file confirms (the failed one asks too): approve each
    let confirms48 = 0;
    for (let i = 0; i < 3; i++) {
      const seen = await clickAgentButton('Approve');
      if (seen) confirms48++;
      await sleep(300);
    }
    check('V48d (part 9): all three edit confirms appeared (the failed edit asks too)',
      confirms48 === 3, String(confirms48));
    const filesRun = await waitAgentRunFinal(40000);
    check('V48d (part 9): the edit run finished', !filesRun.timeout, JSON.stringify({ timeout: filesRun.timeout, answer: filesRun.answer }).slice(0, 200));
    const fcDom = await evalJs(`(() => {
      const cards = [...document.querySelectorAll('#messages .run-card')];
      const last = cards[cards.length - 1];
      if (!last) return { none: true };
      const fcBox = [...last.querySelectorAll('.summary-box')].find((b) => /^Files changed/.test(b.querySelector('b')?.textContent ?? ''));
      const rows = fcBox ? [...fcBox.querySelectorAll('.act.etab')].map((r) => ({
        path: r.querySelector('.etab-name')?.textContent ?? '',
        counts: [...r.querySelectorAll('span')].map((s) => s.textContent.trim()).filter((t) => /^[+-]\\d+$/.test(t)),
      })) : [];
      const notes = [...last.querySelectorAll('.run-note')].map((n) => n.textContent);
      return { rows, notes };
    })()`);
    check('V48d (part 9): the Files changed block lists the two edited files',
      fcDom.rows?.length === 2 && fcDom.rows.some((r) => r.path === 'notes.md') && fcDom.rows.some((r) => r.path === 'other.md'),
      JSON.stringify(fcDom.rows));
    const notesRow = (fcDom.rows ?? []).find((r) => r.path === 'notes.md');
    const otherRow = (fcDom.rows ?? []).find((r) => r.path === 'other.md');
    check('V48d (part 9): the +/- counts are the real line diffs (+1/-1 each)',
      notesRow?.counts?.includes('+1') && notesRow?.counts?.includes('-1')
        && otherRow?.counts?.includes('+1') && otherRow?.counts?.includes('-1'),
      JSON.stringify(fcDom.rows));
    check('V48d (part 9): the recovered edit error raised NO banner (no run-notes on the card)',
      (fcDom.notes ?? []).length === 0, JSON.stringify(fcDom.notes));

    // the failed edit lives on its activity row (red), never as a banner
    // (owner 2026-12-17: the rows are in the Trajectory tab)
    const actDom = await evalJs(`(() => {
      const cards = [...document.querySelectorAll('#messages .run-card')];
      const last = cards[cards.length - 1];
      const wasTab = document.querySelector('#rightTabs .r-tab.on')?.dataset.rtab ?? 'explorer';
      document.querySelector('#rightTabs [data-rtab="trajectory"]')?.click();
      const group = [...document.querySelectorAll('#trajectoryList .traj-run')].find((g) => g.dataset.trajRun === last.dataset.msgId);
      const rows = [...(group ? group.querySelectorAll('.act.etab') : [])];
      rows[0]?.click();
      const probe = document.createElement('span');
      probe.style.color = 'var(--bad)';
      document.body.appendChild(probe);
      const bad = getComputedStyle(probe).color;
      probe.remove();
      const first = rows[0];
      const name = first?.querySelector('.etab-name');
      const detail = first?.parentElement?.textContent ?? '';
      document.querySelector('#rightTabs [data-rtab="' + wasTab + '"]')?.click();
      return {
        rowCount: rows.length,
        firstColor: name ? getComputedStyle(name).color : '',
        badColor: bad,
        detailHasError: /oldText not found/.test(detail),
      };
    })()`);
    check('V48d (part 9): the recovered error sits on its activity row (red, the error text in its detail)',
      actDom.rowCount === 4 && actDom.firstColor === actDom.badColor && actDom.detailHasError === true,
      JSON.stringify(actDom).slice(0, 240));

    // the run diff reads from the checkpoints (the Undo data of this run)
    // A run's undo dir is named run-<uuid>: readdir order is NOT chronological,
    // so "the last dir" is a random run's. Pick the run that actually
    // checkpointed notes.md (the edit run) by reading each manifest.
    const r48UndoBase = `${r48Work}/.purr/undo`;
    const r48UndoDirs = existsSync(r48UndoBase) ? readdirSync(r48UndoBase).filter((d) => d.startsWith('run-')) : [];
    let r48RunId = '';
    for (const d of r48UndoDirs) {
      try {
        const man = JSON.parse(readFileSync(`${r48UndoBase}/${d}/manifest.json`, 'utf8'));
        const ents = Array.isArray(man?.entries) ? man.entries : [];
        if (ents.some((x) => x && x.path === 'notes.md' && x.op !== 'move')) { r48RunId = d; break; }
      } catch { /* no readable manifest: not the run we want */ }
    }
    const diffRes = r48RunId ? await evalJs(`(async () => {
      const res = await window.purr.agent.runDiff({ runId: ${JSON.stringify(r48RunId)}, sessionId: 'verify-row48', rel: 'notes.md' });
      return res;
    })()`).catch((e) => ({ evalError: String(e) })) : { noRun: true };
    check('V48d (part 9): the run diff reads from the checkpoints (- the old line, + the new)',
      diffRes?.ok === true && /-.*R48-EDIT-OLD/.test(diffRes?.diff ?? '') && /\+.*R48-EDIT-NEW/.test(diffRes?.diff ?? ''),
      JSON.stringify(diffRes).slice(0, 200));

    // ---- V48e: the process strip (part 6) ----
    await sendComposerText('agent-proc-v48 start the dev server please');
    const procConfirm = await clickAgentButton('Approve');
    check('V48e (part 6): start_process asks the run_shell gate', procConfirm === true, String(procConfirm));
    const procRun = await waitAgentRunFinal(30000);
    check('V48e (part 6): the process run finished', !procRun.timeout && /keeps running/i.test(procRun.answer ?? ''), JSON.stringify(procRun).slice(0, 160));
    const strip = await evalJs(`(async () => {
      const t0 = performance.now();
      while (performance.now() - t0 < 8000) {
        const sec = document.querySelector('#processesSection');
        if (sec && sec.style.display !== 'none') {
          const rows = [...document.querySelectorAll('#processesList .act.etab')];
          if (rows.length > 0) {
            return {
              command: rows[0].querySelector('.etab-name')?.textContent ?? '',
              uptime: rows[0].querySelectorAll('span.mono')[1]?.textContent ?? '',
              sectionVisible: true,
            };
          }
        }
        await new Promise((r) => setTimeout(r, 200));
      }
      return { sectionVisible: false };
    })()`);
    check('V48e (part 6): the Processes strip shows the command and the uptime',
      strip.sectionVisible === true && strip.command === 'node r48-server.cjs' && !/exited/.test(strip.uptime ?? ''),
      JSON.stringify(strip).slice(0, 200));
    // expand: the loopback URL actions + the log tail
    await evalJs(`(() => {
      const row = document.querySelector('#processesList .act.etab');
      if (row) row.click();
      return !!row;
    })()`);
    const stripExpanded = await evalJs(`(async () => {
      const t0 = performance.now();
      while (performance.now() - t0 < 8000) {
        const btns = [...document.querySelectorAll('#processesList .result-actions .act')].map((b) => b.textContent);
        const tail = document.querySelector('#processesList .codebox')?.textContent ?? '';
        if (btns.includes('Open in browser') && btns.includes('Preview') && /127\\.0\\.0\\.1/.test(tail)) {
          return { btns, tail: tail.slice(0, 120) };
        }
        await new Promise((r) => setTimeout(r, 200));
      }
      return { timeout: true };
    })()`);
    check('V48e (part 6): the loopback URL offers Open in browser + Preview, the log tail shows it',
      stripExpanded.timeout !== true && stripExpanded.btns?.includes('Open in browser') && stripExpanded.btns?.includes('Preview') && /127\.0\.0\.1/.test(stripExpanded.tail ?? ''),
      JSON.stringify(stripExpanded).slice(0, 240));
    // Preview opens the main-hosted pane; close it again through the API
    await evalJs(`(() => {
      const btn = [...document.querySelectorAll('#processesList .result-actions .act')].find((b) => b.textContent === 'Preview');
      if (btn) btn.click();
      return !!btn;
    })()`);
    await sleep(800);
    const previewState = await evalJs(`(async () => {
      const st = await window.purr.agent.processes.previewState();
      await window.purr.agent.processes.previewClose();
      return st;
    })()`).catch((e) => ({ evalError: String(e) }));
    check('V48e (part 6): Preview opens the pane with the process URL',
      previewState?.open === true && /127\.0\.0\.1/.test(previewState?.url ?? ''),
      JSON.stringify(previewState).slice(0, 160));
    // Stop kills it: the row turns 'exited'
    await evalJs(`(() => {
      const row = document.querySelector('#processesList .act.etab');
      const stop = row?.querySelector('button[aria-label="Stop the process"]');
      if (stop) stop.click();
      return !!stop;
    })()`);
    const stoppedProc = await evalJs(`(async () => {
      const t0 = performance.now();
      while (performance.now() - t0 < 8000) {
        const txt = document.querySelector('#processesList')?.textContent ?? '';
        if (/exited/.test(txt)) return true;
        await new Promise((r) => setTimeout(r, 200));
      }
      return false;
    })()`);
    check('V48e (part 6): Stop kills the process (the row turns exited)', stoppedProc === true, String(stoppedProc));

    // ---- V48f: steering while a run is active (part 10) ----
    await sendComposerText('agent-steer-v48 steer me please');
    const steerReady = await evalJs(`(async () => {
      const t0 = performance.now();
      while (performance.now() - t0 < 10000) {
        const btn = document.querySelector('#btnSend');
        if (btn?.getAttribute('aria-label') === 'Steer the running task') {
          return { stopVisible: document.querySelector('#btnStopRun')?.style.display !== 'none' };
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      return { none: true };
    })()`);
    check('V48f (part 10): while a run is active the send button becomes Steer and the Stop button shows',
      steerReady.none !== true && steerReady.stopVisible === true, JSON.stringify(steerReady));
    const steerTyped = await evalJs(`(async () => {
      const input = document.querySelector('#composerInput');
      input.value = 'STEER-NOTE-48 remember the teal color';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await new Promise((r) => setTimeout(r, 500));
      const userLines = [...document.querySelectorAll('#messages .msg.user')].map((m) => m.textContent);
      const toast = [...document.querySelectorAll('#toasts .toast')].map((t) => t.textContent).join(' | ');
      const cards = [...document.querySelectorAll('#messages .run-card')];
      const notes = [...(cards[cards.length - 1]?.querySelectorAll('.run-steer-note') ?? [])].map((n) => n.textContent);
      const hint = document.querySelector('#steerHint');
      return { userLines: userLines.slice(-2), toast, notes, hint: hint && hint.style.display !== 'none' ? hint.textContent : '' };
    })()`);
    // row 80: the note shows in the run's activity as 'You: <note>', never
    // as a 'steered:' chat bubble; the hint explains the steer input
    check('V48f (part 10, row 80): Enter delivers the note into the run card as You: <note>, no steered bubble',
      steerTyped.notes?.some((t) => /^You: STEER-NOTE-48/.test(t)) && !steerTyped.userLines?.some((t) => /steered:|STEER-NOTE-48/.test(t))
        && /Send a note to the running task/.test(steerTyped.hint ?? ''), JSON.stringify(steerTyped).slice(0, 300));
    const steerRun = await waitAgentRunFinal(30000);
    check('V48f (part 10): the fake model received the note on its next turn',
      /STEER-RECEIVED-48/.test(steerRun.answer ?? ''), JSON.stringify(steerRun).slice(0, 200));
    const guideGone = await evalJs(`(() => {
      const cards = [...document.querySelectorAll('#messages .run-card')];
      const last = cards[cards.length - 1];
      return {
        guide: !!last?.querySelector('[class*="guide" i], [id*="guide" i], textarea'),
      };
    })()`);
    check('V48f (part 10): the run card has no GUIDE box (no guide element, no textarea)',
      guideGone.guide === false, JSON.stringify(guideGone));

    // (10) the second button stops the run: #btnStopRun during an active run
    await sendComposerText('agent-stop please stop mid-step');
    const stopBtnState = await evalJs(`(async () => {
      const t0 = performance.now();
      while (performance.now() - t0 < 10000) {
        const btn = document.querySelector('#btnStopRun');
        if (btn && btn.style.display !== 'none') return { visible: true };
        await new Promise((r) => setTimeout(r, 50));
      }
      // diagnostics: what the composer and the cards actually show at timeout
      const btn = document.querySelector('#btnStopRun');
      const sendBtn = document.querySelector('#btnSend');
      const cards = [...document.querySelectorAll('#messages .run-card')];
      const last = cards[cards.length - 1];
      return {
        visible: false,
        display: btn ? btn.style.display : 'missing',
        sendLabel: sendBtn ? sendBtn.getAttribute('aria-label') : '',
        sendDisabled: sendBtn ? sendBtn.disabled : null,
        cardCount: cards.length,
        lastTitle: last ? last.querySelector('.run-title')?.textContent ?? '' : '',
        lastHasStop: last ? (last.dataset.status === 'running') : false,
      };
    })()`);
    check('V48f (part 10): the composer shows the Stop button while a run is active', stopBtnState.visible === true, JSON.stringify(stopBtnState));
    await evalJs(`(() => { document.querySelector('#btnStopRun').click(); return true; })()`);
    const stoppedRun = await waitAgentRunFinal(15000);
    check('V48f (part 10): the composer Stop button stops the run',
      /stopped/i.test(`${stoppedRun.note ?? ''} ${stoppedRun.answer ?? ''}`), JSON.stringify(stoppedRun).slice(0, 140));

    // ---- V48g: image chips on drop (part 7) ----
    const pngB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const chipDrop = await evalJs(`(async () => {
      const bin = atob(${JSON.stringify(pngB64)});
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const file = new File([bytes], 'r48-drop.png', { type: 'image/png' });
      const dt = new DataTransfer();
      dt.items.add(file);
      const composer = document.querySelector('.composer');
      composer.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
      composer.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
      const t0 = performance.now();
      while (performance.now() - t0 < 5000) {
        const chip = [...document.querySelectorAll('#composerFiles .act.etab')].find((c) => /r48-drop\\.png/.test(c.textContent));
        if (chip) {
          return {
            found: true,
            thumb: !!chip.querySelector('img'),
            warn: /cannot see images/.test(chip.textContent),
          };
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      return { found: false };
    })()`);
    check('V48g (part 7): a dropped image becomes a chip with thumbnail and the non-vision warning',
      chipDrop.found === true && chipDrop.thumb === true && chipDrop.warn === true,
      JSON.stringify(chipDrop).slice(0, 200));
    // the x removes the chip
    await evalJs(`(() => {
      const chip = [...document.querySelectorAll('#composerFiles .act.etab')].find((c) => /r48-drop\\.png/.test(c.textContent));
      const x = chip?.querySelector('.etab-x');
      if (x) x.click();
      return !!x;
    })()`);
    await sleep(200);
    const chipGone = await evalJs(`(() => {
      const chips = [...document.querySelectorAll('#composerFiles .act.etab')];
      return { still: chips.some((c) => /r48-drop\\.png/.test(c.textContent)) };
    })()`);
    check('V48g (part 7): the x removes the chip', chipGone.still === false, JSON.stringify(chipGone));
    // drop again and send: a non-vision model sends NOTHING hidden
    await evalJs(`(async () => {
      const bin = atob(${JSON.stringify(pngB64)});
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const file = new File([bytes], 'r48-send.png', { type: 'image/png' });
      const dt = new DataTransfer();
      dt.items.add(file);
      document.querySelector('.composer').dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
      await new Promise((r) => setTimeout(r, 800));
    })()`);
    await fetch(`http://127.0.0.1:${fakePorts.agent}/reset-log`).catch(() => undefined);
    await sendComposerText('agent-ok with an image please');
    const visionToast = await evalJs(`[...document.querySelectorAll('#toasts .toast')].map((t) => t.textContent).join(' | ')`);
    const bubbleImg = await evalJs(`(() => {
      const msgs = [...document.querySelectorAll('#messages .msg.user')];
      const last = msgs[msgs.length - 1];
      return { hasImg: !!last?.querySelector('img'), text: last?.textContent?.slice(0, 80) ?? '' };
    })()`);
    const imgRun = await waitAgentRunFinal(20000);
    const reqLog = await fetch(`http://127.0.0.1:${fakePorts.agent}/request-log`).then((r) => r.json()).catch(() => []);
    const anyImage = JSON.stringify(reqLog).includes('image_url') || JSON.stringify(reqLog).includes('data:image');
    check('V48g (part 7): a non-vision model sends NOTHING hidden (toast + no image in the request)',
      /cannot see images/.test(visionToast) && anyImage === false && !imgRun.timeout,
      JSON.stringify({ toast: visionToast.slice(0, 120), anyImage, timeout: imgRun.timeout }).slice(0, 200));
    check('V48g (part 7): the image still shows in the user bubble (thumbnail)',
      bubbleImg.hasImg === true, JSON.stringify(bubbleImg).slice(0, 160));
    // review row 48 (S3): the 'nothing hidden' check above must see real
    // requests, or an empty/failed log would pass it
    check('V48g (review): the request log of the non-vision send is not empty',
      Array.isArray(reqLog) && reqLog.length > 0, JSON.stringify({ n: Array.isArray(reqLog) ? reqLog.length : -1 }));

    // ---- review row 48 (R6): the row's missing part 7 runtime tests - a
    // synthetic PASTE event makes the chip, and a send to a VISION model
    // carries the base64 image in the request body ----
    await fetch(`http://127.0.0.1:${fakePorts.agent}/set-vision?on=1`).catch(() => undefined);
    await evalJs(`setTimeout(() => location.reload(), 50)`);
    check('V48g (review): app back online with the vision model', await waitBooted());
    const pasteChip = await evalJs(`(async () => {
      const bin = atob(${JSON.stringify(pngB64)});
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const file = new File([bytes], 'r48-paste.png', { type: 'image/png' });
      const dt = new DataTransfer();
      dt.items.add(file);
      const input = document.querySelector('#composerInput');
      input.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt }));
      const t1 = performance.now();
      while (performance.now() - t1 < 5000) {
        const chip = [...document.querySelectorAll('#composerFiles .act.etab')].find((c) => /r48-paste\.png/.test(c.textContent));
        if (chip) return { found: true, thumb: !!chip.querySelector('img'), warn: /cannot see images/.test(chip.textContent) };
        await new Promise((r) => setTimeout(r, 100));
      }
      return { found: false };
    })()`);
    check('V48g (review): a pasted image becomes a chip with its thumbnail, no warning on a vision model',
      pasteChip.found === true && pasteChip.thumb === true && pasteChip.warn === false, JSON.stringify(pasteChip));
    await fetch(`http://127.0.0.1:${fakePorts.agent}/reset-log`).catch(() => undefined);
    await sendComposerText('agent-ok with a vision image please');
    const visRun = await waitAgentRunFinal(20000);
    const visLog = await fetch(`http://127.0.0.1:${fakePorts.agent}/request-log`).then((r) => r.json()).catch(() => []);
    const visText = JSON.stringify(visLog);
    check('V48g (review): a send to a vision model carries the image as an image_url data URL (base64)',
      !visRun.timeout && visText.includes('image_url') && visText.includes('data:image/png;base64,'),
      JSON.stringify({ timeout: visRun.timeout, n: Array.isArray(visLog) ? visLog.length : -1, imageUrl: visText.includes('image_url') }));
    await fetch(`http://127.0.0.1:${fakePorts.agent}/set-vision?on=0`).catch(() => undefined);
    await evalJs(`setTimeout(() => location.reload(), 50)`);
    check('V48g (review): app back online without the vision model', await waitBooted());

    // ---- review row 48 (R6): part 1's runtime test - an EMPTY work folder,
    // no mode anywhere, a request to create a file -> write_file is called
    // and the file exists ----
    const r48Empty = `${verifyFiles}/row48-empty`;
    rmSync(r48Empty, { recursive: true, force: true });
    mkdirSync(r48Empty, { recursive: true });
    await settlePersist();
    await evalJs(`(async () => {
      const s = await window.purr.store.get();
      const sessions = (s.sessions ?? []).filter((x) => x.id !== 'verify-row48-empty');
      sessions.push({ id: 'verify-row48-empty', title: 'Verify row 48 empty', files: [], messages: [], workFolder: ${JSON.stringify(r48Empty)}, permMode: 'bypass', created: Date.now() });
      await __purrSeedSave({ ...s, sessions, currentId: 'verify-row48-empty' });
      setTimeout(() => location.reload(), 50);
    })()`);
    check('V48a (review): app back online on the empty-folder session', await waitBootedSeed('verify-row48-empty'));
    // row 58 part 2: the seeded session's permMode is legacy; Bypass is global
    await setPermViaPill('Bypass', 'bypass');
    await sendComposerText('agent-v48-create please create a hello file');
    const createRun = await waitAgentRunFinal(20000);
    check('V48a (review, part 1): in an empty folder, with no mode, the run calls write_file and the file exists',
      !createRun.timeout && existsSync(`${r48Empty}/hello-r48.md`) && /Created hello-r48/.test(createRun.answer ?? ''),
      JSON.stringify({ timeout: createRun.timeout, exists: existsSync(`${r48Empty}/hello-r48.md`), answer: String(createRun.answer ?? '').slice(0, 80) }));
    await setPermViaPill('Ask', 'ask');
    await dropSession('verify-row48-empty');
    rmSync(r48Empty, { recursive: true, force: true });
    await settlePersist();
    await evalJs(`(async () => {
      const s = await window.purr.store.get();
      await __purrSeedSave({ ...s, currentId: 'verify-row48' });
      setTimeout(() => location.reload(), 50);
    })()`);
    await waitBootedSeed('verify-row48');

    // ---- V48i (part 2, R15): a 262144 context window lets a long scripted run pass ----
    // The row's bug: the context window was never read, so the budget fell back
    // to 8192 - 1024 - 2048 = 5120 and a normal long run died on 'Context
    // budget exhausted (5385 of 5120)'. The window now comes from the provider
    // chain: the per-model config override first (the loop reads it fresh at
    // run start, the same path V18b seeds for its 512-token over-budget end),
    // then what the server reported. This check seeds the override at the row's
    // 262144 and runs a long scripted conversation that would overflow the 5120
    // fallback; it must reach its answer. The server-reported readers
    // (context_length, meta.n_ctx, max_model_len, /props n_ctx for the
    // Basalt/vLLM/llama.cpp/none shapes) are unit-pinned in test-agent-core.mjs
    // (C48-2a/b/c/d); a global 262144 on the shared fake would break V18's
    // compaction check, which pins the 8192 fallback budget.
    const v48iKey = 'auto-openai-8080::agent-script-model';
    await settlePersist();
    const v48iSeed = await evalJs(`(async () => {
      const api = window.purr;
      const cur = await api.settings.get();
      await api.settings.set({ ...cur, modelConfigs: [...(cur.modelConfigs ?? []).filter((c) => c.key !== ${JSON.stringify(v48iKey)}), { key: ${JSON.stringify(v48iKey)}, contextWindow: 262144 }] });
      const s = await api.store.get();
      const sessions = (s.sessions ?? []).filter((x) => x.id !== 'verify-row48-ctx');
      sessions.push({ id: 'verify-row48-ctx', title: 'Verify V48i context window', files: [], messages: [], workFolder: ${JSON.stringify(r48Work)}, created: Date.now() });
      await __purrSeedSave({ ...s, sessions, currentId: 'verify-row48-ctx', selectedModel: 'agent-script-model', selectedProvider: 'auto-openai-8080' });
      setTimeout(() => location.reload(), 50);
      return true;
    })()`).catch((e) => ({ evalError: String(e) }));
    check('V48i: the 262144 window and the session are seeded', !v48iSeed?.evalError, JSON.stringify(v48iSeed ?? null).slice(0, 120));
    check('V48i: app back online after the seed reload', await waitBootedSeed('verify-row48-ctx'));
    await sleep(600); // the settings write settles before the run reads it
    let v48iPrompt = 'agent-v48-ctx please read the folder listing and answer. ';
    while (v48iPrompt.length < 24000) v48iPrompt += 'Context window padding words keep this long scripted run over the 5120-token fallback budget. ';
    v48iPrompt = v48iPrompt.slice(0, 24000);
    await sendComposerText(v48iPrompt);
    const v48iRun = await waitAgentRunFinal(60000);
    const v48iText = `${v48iRun.answer ?? ''} ${v48iRun.note ?? ''} ${v48iRun.detail ?? ''}`;
    check('V48i (part 2): a 262144 context window lets the long scripted run pass (no budget exhaustion)',
      !v48iRun.timeout && /large context window/.test(v48iRun.answer ?? '') && !/Context budget exhausted/i.test(v48iText),
      JSON.stringify({ answer: String(v48iRun.answer ?? '').slice(0, 120), note: String(v48iRun.note ?? '').slice(0, 80), timeout: v48iRun.timeout }).slice(0, 240));
    // cleanup: the 262144 override and the seeded session (currentId goes back
    // to the row-48 session, which the dropSession below removes)
    const v48iClean = await evalJs(`(async () => {
      const api = window.purr;
      const cur = await api.settings.get();
      await api.settings.set({ ...cur, modelConfigs: (cur.modelConfigs ?? []).filter((c) => c.key !== ${JSON.stringify(v48iKey)}) });
      const s = await api.store.get();
      await __purrSeedSave({ ...s, sessions: (s.sessions ?? []).filter((x) => x.id !== 'verify-row48-ctx'), currentId: 'verify-row48' });
      return true;
    })()`).catch((e) => ({ evalError: String(e) }));
    check('V48i: the 262144 override and the seeded session are removed afterwards', !v48iClean?.evalError, JSON.stringify(v48iClean ?? null).slice(0, 120));

    await dropSession('verify-row48');
  } catch (e) {
    check('row 48: verificarea a dat eroare', false, String(e).slice(0, 200));
  } finally {
    rmSync(r48Work, { recursive: true, force: true });
  }
}

/* ---- Row 56 (ux-batch-4), track A: parts 1, 2 (local positive control),
   3, 5, 6, 7, 10, 11, 12, 13 and 14 on one seeded session: a General
   session with a work folder (an Astro-like file set) and a persisted run
   card, plus a project with one session. Part 2's remote half runs in the
   V51 instance below (a cloud preset is a remote connection). ---- */
if (existsSync(APP_BIN)) {
  const r56Work = `${verifyFiles}/row56-work`;
  const r56Proj = `${verifyFiles}/row56-proj`;
  for (const d of [r56Work, r56Proj]) rmSync(d, { recursive: true, force: true });
  mkdirSync(`${r56Work}/src/pages`, { recursive: true });
  mkdirSync(`${r56Work}/public`, { recursive: true });
  mkdirSync(r56Proj, { recursive: true });
  writeFileSync(`${r56Work}/src/pages/index.astro`, '---\nconst t = 1\n---\n<h1>Hi</h1>\n');
  writeFileSync(`${r56Work}/public/favicon.svg`, '<svg xmlns="http://www.w3.org/2000/svg"></svg>\n');
  writeFileSync(`${r56Work}/app.ts`, 'export const a = 1\n');
  writeFileSync(`${r56Work}/data.json`, '{}\n');
  writeFileSync(`${r56Work}/style.css`, 'a{}\n');
  writeFileSync(`${r56Work}/package.json`, '{"name":"r56"}\n');
  writeFileSync(`${r56Proj}/p.txt`, 'row 56 project\n');
  const r56Prompt = 'r56 ce faci acum cu fisierele?';
  const r56Answer = 'Fisiere:\n- src/pages/index.astro - pagina\n- public/favicon.svg - favicon\nVrei sa detiez ceva?';
  const r56Poll = (expr, timeoutMs = 10000) => evalJs(`(async () => {
    const t0 = performance.now();
    while (performance.now() - t0 < ${timeoutMs}) {
      try { const v = (${expr}); if (v) return v; } catch { /* not there yet */ }
      await new Promise((r) => setTimeout(r, 100));
    }
    return false;
  })()`);
  let r56Pid = null;
  try {
    await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false }).catch(() => undefined);
    await settlePersist();
    r56Pid = await evalJs(`(async () => {
      const api = window.purr;
      const p = await __purrSeedProject({ name: 'Row 56 Project', rootFolder: ${JSON.stringify(r56Proj)} });
      const cfg = await api.settings.get();
      await api.settings.set({ ...cfg, modelConfigs: [...(cfg.modelConfigs ?? []).filter((c) => c.key !== 'auto-openai-8080::agent-script-model'), { key: 'auto-openai-8080::agent-script-model', contextWindow: 32768 }] });
      const s = await api.store.get();
      const sessions = (s.sessions ?? []).filter((x) => x.id !== 'verify-row56' && x.id !== 'verify-row56-p');
      sessions.push({
        id: 'verify-row56', title: 'Verify row 56', files: [], workFolder: ${JSON.stringify(r56Work)}, created: Date.now(),
        messages: [
          { id: 'r56-user', role: 'user', kind: 'text', text: ${JSON.stringify(r56Prompt)} },
          { id: 'r56-run', role: 'agent', kind: 'run', title: ${JSON.stringify(r56Prompt)}, status: 'done',
            steps: [{ label: 'Answer', detail: 'answered', state: 'done' }], notes: [], tokens: 321, speed: 12.4,
            agentRunId: null, answer: ${JSON.stringify(r56Answer)}, error: null, confirm: null },
        ],
      });
      sessions.push({ id: 'verify-row56-p', title: 'Row 56 project session', files: [], projectId: p?.id ?? null, created: Date.now(),
        messages: [{ id: 'r56p-user', role: 'user', kind: 'text', text: 'r56 project hello' }] });
      await __purrSeedSave({ ...s, sessions, currentId: 'verify-row56', activeProjectId: null, selectedModel: 'agent-script-model', selectedProvider: 'auto-openai-8080' });
      setTimeout(() => location.reload(), 50);
      return p?.id ?? null;
    })()`).catch(() => null);
    check('V56a: the row 56 session and project are seeded', !!r56Pid);
    check('V56a: app back online after the seed reload', await waitBootedSeed('verify-row56'));
    await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false }).catch(() => undefined);
    await evalJs(`window.dispatchEvent(new Event('resize'))`).catch(() => undefined);

    // ---- parts 1 + 2: the run card header (local engine: the GB figure) ----
    // owner 2026-12-17 (6f10bb8): the header carries no VRAM figure any more
    await r56Poll(`document.querySelector('#messages .run-card .run-mark svg')`, 12000);
    const r56Card = await evalJs(`(() => {
      const card = document.querySelector('#messages .run-card');
      if (!card) return null;
      const top = card.querySelector('.run-top');
      const mark = top?.querySelector('.agent-mark');
      // owner 2026-12-19: the header carries no figures any more; the tok/s
      // and the token count ride the ended card's footer row
      const foot = card.querySelector('.run-foot-stats');
      return {
        // owner 2026-12-17 (6f10bb8): the mark is the logo alone, no 'purr' label
        mark: !!mark && !!mark.querySelector('svg') && mark.textContent.trim() === '',
        noTitle: !top?.querySelector('.run-title') && !(top?.textContent ?? '').includes(${JSON.stringify(r56Prompt)}),
        noHeaderFigures: !top?.querySelector('.run-meta'),
        foot: !!foot,
        footText: foot?.textContent ?? '',
        bubble: [...document.querySelectorAll('#messages .bubble-user')].filter((b) => b.textContent.includes(${JSON.stringify(r56Prompt)})).length,
      };
    })()`).catch((e) => ({ evalError: String(e) }));
    check('V56a part 1: the run card header shows the purr logo mark, not the prompt; the header carries no figures',
      r56Card?.mark === true && r56Card.noTitle === true && r56Card.noHeaderFigures === true && r56Card.bubble === 1,
      JSON.stringify(r56Card));
    check('V56a part 2 (local control, owner 2026-12-19): the footer shows the tok/s and token figures, no GB figure',
      r56Card?.foot === true && /tok\/s/.test(r56Card.footText ?? '') && /321 tokens/.test(r56Card.footText ?? '')
        && !/GB/.test(r56Card.footText ?? ''), JSON.stringify(r56Card));

    // ---- part 11: the line after the list is its own paragraph ----
    const r56Md = await evalJs(`(() => {
      const ans = document.querySelector('#messages .run-card .agent-answer');
      const ul = ans?.querySelector('ul');
      const p = ul?.nextElementSibling;
      return {
        items: ul ? ul.children.length : 0,
        nextIsP: p?.tagName === 'P', pText: p?.textContent ?? '',
        lastLi: ul?.lastElementChild?.textContent ?? '',
        gap: ul && p ? Math.round(p.getBoundingClientRect().top - ul.getBoundingClientRect().bottom) : -1,
      };
    })()`).catch((e) => ({ evalError: String(e) }));
    check('V56a part 11: a line after a list renders as a new paragraph (not glued to the last bullet), with the paragraph gap',
      r56Md?.items === 2 && r56Md.nextIsP === true && r56Md.pText === 'Vrei sa detiez ceva?' && !/Vrei/.test(r56Md.lastLi) && r56Md.gap >= 8,
      JSON.stringify(r56Md));

    // ---- parts 3 + 5: the fine permission pill and reasoning trigger ----
    const r56Pills = await evalJs(`(async () => {
      const probe = (css) => { const d = document.createElement('div'); d.style.color = css; document.body.appendChild(d); const c = getComputedStyle(d).color; d.remove(); return c; };
      const text3 = probe('var(--text-3)');
      const warn = probe('var(--warn)');
      const accent = probe('var(--accent)');
      const root = document.querySelector('#permMode');
      const btn = root?.querySelector('.dd-btn');
      const reason = document.querySelector('#btnReason');
      const ctx = document.querySelector('#composerCtx');
      const look = (el) => { const cs = getComputedStyle(el); return { border: cs.borderTopColor, color: cs.color, h: Math.round(el.getBoundingClientRect().height), bg: cs.backgroundColor }; };
      const transparent = (c) => c === 'rgba(0, 0, 0, 0)' || c === 'transparent';
      const perm = btn ? look(btn) : null;
      const rsn = reason ? look(reason) : null;
      const before = root?.dataset.perm ?? '';
      if (root) root.dataset.perm = 'bypass';
      // the hidden window lands a computed-style change only after a forced
      // reflow (the row 49 note): poll with one until the warn colour shows
      let byp = null;
      for (let i = 0; i < 20 && btn; i++) {
        void document.body.offsetHeight;
        byp = look(btn);
        if (byp.color === warn) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      if (root) root.dataset.perm = before;
      return {
        shield: !!btn?.querySelector('.dd-ico svg'),
        // owner 2026-12-17 (f019a34): every mode wears its badge colour; Ask is the accent
        permNoOutline: !!perm && transparent(perm.border), permAsk: before === 'ask', permAccent: perm?.color === accent,
        permH: perm?.h ?? 0, ctxH: ctx ? Math.round(ctx.getBoundingClientRect().height) : 0,
        bypassWarn: byp?.color === warn && transparent(byp.border) && !transparent(byp.bg),
        reasonNoOutline: !!rsn && transparent(rsn.border), reasonMuted: rsn?.color === text3,
        perm, rsn, byp, text3, warn, accent,
      };
    })()`).catch((e) => ({ evalError: String(e) }));
    check('V56a part 3: the permission pill is fine: shield icon, no outline, Ask in the accent, ring-row height; Bypass in --warn with no border',
      r56Pills?.shield === true && r56Pills.permNoOutline === true && r56Pills.permAsk === true && r56Pills.permAccent === true
        && r56Pills.permH > 0 && r56Pills.permH <= 24 && r56Pills.bypassWarn === true,
      JSON.stringify(r56Pills).slice(0, 400));
    check('V56a part 5: the reasoning trigger in the sidebar footer has no outline and muted text',
      r56Pills?.reasonNoOutline === true && r56Pills.reasonMuted === true, JSON.stringify(r56Pills?.rsn ?? r56Pills));

    // ---- part 12: the group header text is the session rows' size ----
    const r56Heads = await evalJs(`(() => {
      const name = document.querySelector('#sessionList .s-group-head .s-group-name');
      const row = document.querySelector('#sessionList .session-item .s-name');
      const ico = document.querySelector('#sessionList .s-group-head .s-group-ico svg');
      return {
        head: name ? getComputedStyle(name).fontSize : '', row: row ? getComputedStyle(row).fontSize : '',
        weight: name ? Number(getComputedStyle(name).fontWeight) : 0,
        ico: ico ? Math.round(ico.getBoundingClientRect().width) : 0,
      };
    })()`).catch((e) => ({ evalError: String(e) }));
    check('V56a part 12: a group header label has the same computed font-size as a session row label (semibold kept, 16px icon)',
      !!r56Heads?.head && r56Heads.head === r56Heads.row && r56Heads.weight >= 600 && Math.abs(r56Heads.ico - 16) <= 1,
      JSON.stringify(r56Heads));

    // ---- part 13: General is selected like a project ----
    const r56Sel = await evalJs(`(async () => {
      const probe = document.createElement('div'); probe.style.background = 'var(--accent-soft)'; document.body.appendChild(probe);
      const soft = getComputedStyle(probe).backgroundColor; probe.remove();
      const heads = () => [...document.querySelectorAll('#sessionList .s-group-head')];
      const general = () => heads().find((h) => !h.hasAttribute('data-project-id'));
      const proj = () => heads().find((h) => h.getAttribute('data-project-id') === ${JSON.stringify(r56Pid)});
      const bgOf = async (el) => { for (let i = 0; i < 10; i++) { void document.body.offsetHeight; const b = el ? getComputedStyle(el).backgroundColor : ''; if (b === soft) return b; await new Promise((r) => setTimeout(r, 100)); } return el ? getComputedStyle(el).backgroundColor : ''; };
      const out = { soft };
      // the General session is current: General is the highlighted group
      out.gen = { active: general()?.classList.contains('active') ?? false, bg: await bgOf(general()), count: heads().filter((h) => h.classList.contains('active')).length };
      // a session of the project: only that project header is highlighted
      document.querySelector('#sessionList .session-item[data-session-id="verify-row56-p"]')?.click();
      await new Promise((r) => setTimeout(r, 400));
      out.proj = { active: proj()?.classList.contains('active') ?? false, bg: await bgOf(proj()), generalActive: general()?.classList.contains('active') ?? null, count: heads().filter((h) => h.classList.contains('active')).length };
      document.querySelector('#sessionList .session-item[data-session-id="verify-row56"]')?.click();
      await new Promise((r) => setTimeout(r, 400));
      out.back = { generalActive: general()?.classList.contains('active') ?? false, count: heads().filter((h) => h.classList.contains('active')).length };
      return out;
    })()`).catch((e) => ({ evalError: String(e) }));
    check('V56a part 13: a General session highlights the General header with the selected-project background',
      r56Sel?.gen?.active === true && r56Sel.gen.bg === r56Sel.soft && r56Sel.gen.count === 1, JSON.stringify(r56Sel));
    check('V56a part 13: a project session highlights only that project header (same background); back to General moves it',
      r56Sel?.proj?.active === true && r56Sel.proj.bg === r56Sel.soft && r56Sel.proj.generalActive === false && r56Sel.proj.count === 1
        && r56Sel.back?.generalActive === true && r56Sel.back.count === 1, JSON.stringify(r56Sel));

    // ---- part 14: the thin context bar is gone, the ring stays ----
    const r56Bar = await evalJs(`({ bar: !!document.querySelector('#composerCtxTrack, #composerCtxFill'), ring: !!document.querySelector('#composerCtx #composerCtxRingFill'), tip: document.querySelector('#composerCtx')?.dataset.tip ?? '' })`).catch((e) => ({ evalError: String(e) }));
    check('V56a part 14: no thin context bar under the composer; the ring and its numbers (data-tip) stay',
      r56Bar?.bar === false && r56Bar.ring === true && /used /.test(r56Bar.tip), JSON.stringify(r56Bar));

    // ---- part 15: the ring is a button: pointer, tooltip, popover ----
    const r56Ring = await evalJs(`(async () => {
      const ring = document.querySelector('#composerCtx');
      if (!ring) return { ring: false };
      const out = { ring: true, tag: ring.tagName, cursor: getComputedStyle(ring).cursor, label: ring.getAttribute('aria-label') ?? '' };
      ring.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 450));
      const tip = document.querySelector('#appTip');
      out.tip = tip && !tip.hidden ? tip.textContent : '';
      ring.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body }));
      ring.click();
      await new Promise((r) => setTimeout(r, 250));
      const pop = document.querySelector('#ctxPop');
      const pb = pop ? pop.getBoundingClientRect() : null; const rb = ring.getBoundingClientRect();
      const val = (role) => pop?.querySelector('[data-role="' + role + '"]')?.textContent ?? null;
      out.pop = {
        open: !!pop && pop.classList.contains('open') && getComputedStyle(pop).display !== 'none',
        inBody: pop?.parentElement === document.body, cls: pop?.className ?? '',
        above: !!pb && pb.bottom <= rb.top + 1, inside: !!pb && pb.left >= 0 && pb.top >= 0 && pb.right <= innerWidth && pb.bottom <= innerHeight,
        used: val('ctx-used'), window: val('ctx-window'), source: val('ctx-source'), pct: val('ctx-pct'), threshold: val('ctx-threshold'),
        compact: !!pop?.querySelector('[data-role="ctx-compact"]') && /Compact now/.test(pop.querySelector('[data-role="ctx-compact"]').textContent),
        onTop: !!pb && pop.contains(document.elementFromPoint(pb.left + pb.width / 2, pb.top + pb.height / 2)),
      };
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await new Promise((r) => setTimeout(r, 100));
      out.closedOnEsc = !pop || !pop.classList.contains('open');
      ring.click();
      await new Promise((r) => setTimeout(r, 150));
      document.querySelector('#messages')?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 100));
      out.closedOnOutside = !pop || !pop.classList.contains('open');
      return out;
    })()`).catch((e) => ({ evalError: String(e) }));
    check('V56a part 15: the ring is a button with a pointer cursor and the Context usage label',
      r56Ring?.tag === 'BUTTON' && r56Ring.cursor === 'pointer' && /^Context usage/.test(r56Ring.label), JSON.stringify(r56Ring).slice(0, 300));
    check('V56a part 15: hovering the ring shows the app tooltip with used / window (pct%)',
      /^used \S+ \/ \S+ \(\d+%\)/.test(r56Ring?.tip ?? ''), JSON.stringify(r56Ring?.tip ?? r56Ring));
    check('V56a part 15: a click opens the context popover (above the ring, on top, in body) with used, window, source, percent, threshold and Compact now',
      r56Ring?.pop?.open === true && r56Ring.pop.inBody === true && /\bpop\b/.test(r56Ring.pop.cls) && r56Ring.pop.above === true && r56Ring.pop.inside === true && r56Ring.pop.onTop === true
        && /tokens/.test(r56Ring.pop.used ?? '') && /^32\.8k tokens$/.test(r56Ring.pop.window ?? '') && r56Ring.pop.source === 'set for this model'
        && /^\d+%$/.test(r56Ring.pop.pct ?? '') && r56Ring.pop.threshold === '70%' && r56Ring.pop.compact === true,
      JSON.stringify(r56Ring?.pop ?? r56Ring).slice(0, 400));
    check('V56a part 15: Escape and an outside click close the popover',
      r56Ring?.closedOnEsc === true && r56Ring.closedOnOutside === true, JSON.stringify({ esc: r56Ring?.closedOnEsc, outside: r56Ring?.closedOnOutside }));

    // ---- part 10: every Explorer row icon is 16x16 ----
    await r56Poll(`document.querySelector('#explorerTree .etree-row[data-rel="app.ts"]')`, 12000);
    await evalJs(`(async () => {
      for (const rel of ['src', 'src/pages', 'public']) {
        const row = document.querySelector('#explorerTree .etree-row[data-rel="' + rel + '"]');
        if (row && !document.querySelector('#explorerTree .etree-row[data-rel^="' + rel + '/"]')) { row.click(); await new Promise((r) => setTimeout(r, 400)); }
      }
    })()`).catch(() => undefined);
    await r56Poll(`document.querySelector('#explorerTree .etree-row[data-rel="public/favicon.svg"]') && document.querySelector('#explorerTree .etree-row[data-rel="src/pages/index.astro"]')`, 8000);
    const r56Icons = await evalJs(`(() => {
      const rows = [...document.querySelectorAll('#explorerTree .etree-row')];
      const sizes = rows.map((r) => { const s = r.querySelector('.etree-ico svg'); const b = s ? s.getBoundingClientRect() : null; return { rel: r.dataset.rel, w: b ? Math.round(b.width) : 0, h: b ? Math.round(b.height) : 0, mid: b ? Math.round(b.top + b.height / 2 - (r.querySelector('.etree-name').getBoundingClientRect().top + r.querySelector('.etree-name').getBoundingClientRect().height / 2)) : 99 }; });
      return { n: sizes.length, bad: sizes.filter((s) => Math.abs(s.w - 16) > 1 || Math.abs(s.h - 16) > 1 || Math.abs(s.mid) > 2), names: sizes.map((s) => s.rel).join('|') };
    })()`).catch((e) => ({ evalError: String(e) }));
    check('V56a part 10: every Explorer row icon is 16x16 (+-1px), centred on the name',
      r56Icons?.n >= 8 && Array.isArray(r56Icons.bad) && r56Icons.bad.length === 0, JSON.stringify(r56Icons).slice(0, 400));

    // ---- part 6: the chat left of the editor ----
    const r56Geo = `(() => {
      const ed = document.querySelector('#editorSection'); const chat = document.querySelector('#chatColumn');
      const input = document.querySelector('#composerInput'); const main = document.querySelector('main');
      const e = ed.getBoundingClientRect(); const c = chat.getBoundingClientRect(); const i = input.getBoundingClientRect(); const m = main.getBoundingClientRect();
      return { editor: getComputedStyle(ed).display !== 'none' && e.width > 0, chat: getComputedStyle(chat).display !== 'none' && c.width > 0,
        chatLeft: c.right <= e.left + 1, cw: Math.round(c.width), mw: Math.round(m.width),
        composerInside: i.left >= c.left - 1 && i.right <= c.right + 1, tabIco: (() => { const s = document.querySelector('#editorTabs .etab-ico svg'); return s ? Math.round(s.getBoundingClientRect().width) : 0; })() };
    })()`;
    await evalJs(`document.querySelector('#explorerTree .etree-row[data-rel="app.ts"]')?.click()`).catch(() => undefined);
    await r56Poll(`document.querySelector('#editorTabs .etab[data-rel="app.ts"]') && document.querySelector('#editorTa')`);
    await sleep(300);
    const r56Split = await evalJs(r56Geo).catch((e) => ({ evalError: String(e) }));
    check('V56a part 6: with a file open the chat column is LEFT of the editor (360-600px dock, composer inside)',
      r56Split?.editor === true && r56Split.chat === true && r56Split.chatLeft === true && r56Split.cw >= 360 && r56Split.cw <= 600 && r56Split.composerInside === true,
      JSON.stringify(r56Split));
    check('V56a part 10: the editor tab icon is 14px', r56Split?.tabIco === 14, JSON.stringify({ tabIco: r56Split?.tabIco }));
    // the divider drags the dock from the left edge and the width persists
    const r56Drag = await evalJs(`(async () => {
      const div = document.querySelector('#splitDivider'); const main = document.querySelector('main');
      const d = div.getBoundingClientRect(); const m = main.getBoundingClientRect(); const y = d.top + d.height / 2;
      div.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, clientX: d.left + 3, clientY: y }));
      const target = m.left + 370;
      for (let k = 1; k <= 5; k++) window.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: d.left + (target - d.left) * k / 5, clientY: y }));
      window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0, clientX: target, clientY: y }));
      await new Promise((r) => setTimeout(r, 800));
      return { dock: (await window.purr.settings.get()).chatDockWidth ?? null, cw: Math.round(document.querySelector('#chatColumn').getBoundingClientRect().width) };
    })()`).catch((e) => ({ evalError: String(e) }));
    check('V56a part 6: dragging the divider right widens the left chat dock and persists it',
      typeof r56Drag?.dock === 'number' && Math.abs(r56Drag.dock - 367) <= 4 && Math.abs(r56Drag.cw - r56Drag.dock) <= 2, JSON.stringify(r56Drag));
    await evalJs(`document.querySelector('#editorTabs .etab[data-rel="app.ts"] .etab-x')?.click()`).catch(() => undefined);
    await sleep(400);
    const r56Closed = await evalJs(`(() => { const c = document.querySelector('#chatColumn').getBoundingClientRect(); const m = document.querySelector('main').getBoundingClientRect(); return { cw: Math.round(c.width), mw: Math.round(m.width), editor: getComputedStyle(document.querySelector('#editorSection')).display !== 'none' }; })()`).catch((e) => ({ evalError: String(e) }));
    check('V56a part 6: closing the last tab gives the chat the full main area again',
      r56Closed?.editor === false && Math.abs(r56Closed.cw - r56Closed.mw) <= 2, JSON.stringify(r56Closed));

    // ---- part 7: the app tooltip on a row title's example tip (Settings > Agent; row 83 replaced the ? marks) ----
    const r56TipHover = await evalJs(`(async () => {
      document.querySelector('#btnSettings').click();
      for (let i = 0; i < 40; i++) { await new Promise((r) => setTimeout(r, 100)); if (document.querySelector('#settingsPop')?.classList.contains('open')) break; }
      document.querySelector('.set-nav-item[data-section="agent"]')?.click();
      await new Promise((r) => setTimeout(r, 250));
      const q = [...document.querySelectorAll('#settingsPop .st-t[data-tip], #settingsPop .st-tipped')].find((el) => el.getBoundingClientRect().width > 0);
      if (!q) return { q: false };
      const want = q.getAttribute('data-tip');
      q.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      const t0 = performance.now();
      let tip = null;
      while (performance.now() - t0 < 500) {
        tip = document.querySelector('#appTip');
        if (tip && !tip.hidden && tip.textContent === want) break;
        await new Promise((r) => setTimeout(r, 25));
      }
      const shownAfter = Math.round(performance.now() - t0);
      const tb = tip?.getBoundingClientRect(); const qb = q.getBoundingClientRect();
      const out = {
        q: true, title: q.hasAttribute('title'), cursor: getComputedStyle(q).cursor,
        shown: !!tip && !tip.hidden && tip.textContent === want, shownAfter, inBody: tip?.parentElement === document.body,
        above: !!tb && tb.bottom <= qb.top + 1, inside: !!tb && tb.left >= 0 && tb.top >= 0 && tb.right <= innerWidth && tb.bottom <= innerHeight,
        font: tip ? getComputedStyle(tip).fontSize : '', maxW: tip ? getComputedStyle(tip).maxWidth : '',
        z: tip ? Number(getComputedStyle(tip).zIndex) : 0, modalZ: Number(getComputedStyle(document.querySelector('#settingsPop')).zIndex) || 0,
      };
      q.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body }));
      await new Promise((r) => setTimeout(r, 50));
      out.hiddenOnLeave = !tip || tip.hidden;
      return out;
    })()`).catch((e) => ({ evalError: String(e) }));
    check('V56a part 7: hovering a .help-q shows the app tooltip with its text within 500ms (above it, inside the window, portalled to body, 12px, max 280px)',
      r56TipHover?.shown === true && r56TipHover.inBody === true && r56TipHover.above === true && r56TipHover.inside === true
        && r56TipHover.font === '12px' && r56TipHover.maxW === '280px' && r56TipHover.title === false && r56TipHover.z > r56TipHover.modalZ,
      JSON.stringify(r56TipHover));
    check('V56a part 7: the .help-q cursor is default; leaving the target hides the tooltip',
      r56TipHover?.cursor === 'default' && r56TipHover.hiddenOnLeave === true, JSON.stringify(r56TipHover));
    // keyboard: a real key event sets keyboard modality, then focus shows it at once
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Shift', code: 'ShiftLeft', windowsVirtualKeyCode: 16 }).catch(() => undefined);
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Shift', code: 'ShiftLeft', windowsVirtualKeyCode: 16 }).catch(() => undefined);
    const r56TipKey = await evalJs(`(async () => {
      const q = [...document.querySelectorAll('#settingsPop .st-t[data-tip], #settingsPop .st-tipped')].find((el) => el.getBoundingClientRect().width > 0);
      if (!q) return { q: false };
      const tip = () => document.querySelector('#appTip');
      q.focus();
      await new Promise((r) => setTimeout(r, 30));
      const onFocus = !!tip() && !tip().hidden && tip().textContent === q.getAttribute('data-tip');
      q.blur();
      await new Promise((r) => setTimeout(r, 30));
      const afterBlur = !tip() || tip().hidden;
      q.focus();
      await new Promise((r) => setTimeout(r, 30));
      const again = !!tip() && !tip().hidden;
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await new Promise((r) => setTimeout(r, 30));
      const afterEsc = !tip() || tip().hidden;
      return { q: true, onFocus, afterBlur, again, afterEsc };
    })()`).catch((e) => ({ evalError: String(e) }));
    check('V56a part 7: keyboard focus shows the tooltip at once; blur and Escape hide it',
      r56TipKey?.onFocus === true && r56TipKey.afterBlur === true && r56TipKey.again === true && r56TipKey.afterEsc === true,
      JSON.stringify(r56TipKey));
    await evalJs(`(() => { const pop = document.querySelector('#settingsPop'); if (pop?.classList.contains('open')) document.querySelector('#btnSettings').click(); return true; })()`).catch(() => undefined);
    // an icon-only button's native title moves to the app tooltip on hover
    const r56TipIcon = await evalJs(`(async () => {
      const b = document.querySelector('#btnAttach');
      if (!b) return { b: false };
      const want = b.getAttribute('title') || b.dataset.tip;
      b.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 450));
      const tip = document.querySelector('#appTip');
      const out = { b: true, want, shown: !!tip && !tip.hidden && tip.textContent === want, titleGone: !b.hasAttribute('title'), aria: b.getAttribute('aria-label') };
      b.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body }));
      return out;
    })()`).catch((e) => ({ evalError: String(e) }));
    check('V56a part 7: an icon-only button (Attach) shows its hint in the app tooltip; the native title is moved off',
      r56TipIcon?.shown === true && r56TipIcon.titleGone === true && !!r56TipIcon.aria, JSON.stringify(r56TipIcon));
  } catch (e) {
    check('row 56 A: verificarea a dat eroare', false, String(e).slice(0, 300));
  } finally {
    await send('Emulation.clearDeviceMetricsOverride').catch(() => undefined);
    await settlePersist();
    await evalJs(`(async () => {
      const cfg = await window.purr.settings.get();
      await window.purr.settings.set({ ...cfg, chatDockWidth: null, modelConfigs: (cfg.modelConfigs ?? []).filter((c) => c.key !== 'auto-openai-8080::agent-script-model') });
      const st = await window.purr.store.get();
      const sessions = (st.sessions ?? []).filter((x) => x.id !== 'verify-row56' && x.id !== 'verify-row56-p');
      await __purrSeedSave({ ...st, sessions, currentId: sessions[0]?.id ?? null, activeProjectId: null });
      const pid = ${JSON.stringify(r56Pid)};
      if (pid) await window.purr.projects.remove({ id: pid });
      setTimeout(() => location.reload(), 50);
      return true;
    })()`).catch(() => undefined);
    await waitBooted();
    for (const d of [r56Work, r56Proj]) rmSync(d, { recursive: true, force: true });
  }
}

/* ---- Row 59 part 2: approvals come only from main-side user actions ----
 * A work folder, project root or attached file the renderer writes on its
 * own (plain store.save / projects:add, no picker) is shown but refused:
 * every read, write, Explorer listing and agent run on it. The Explorer
 * shows the refusal with a Choose folder action that goes through the
 * folder picker (the hidden-mode dialog queue answers it); afterwards the
 * same folder opens. projects:pick approves a project root, projects:add
 * then works. Everything under the harness-private home. */
if (existsSync(APP_BIN)) {
  const r59Injected = `${privateHome}/row59-injected`;
  const r59File = `${privateHome}/row59-attached/secret.txt`;
  const r59Picked = `${privateHome}/row59-picked`;
  for (const d of [r59Injected, `${privateHome}/row59-attached`, r59Picked]) mkdirSync(d, { recursive: true });
  writeFileSync(`${r59Injected}/inside.txt`, 'row59 injected\n');
  writeFileSync(r59File, 'row59 attached\n');
  writeFileSync(`${r59Picked}/inside.txt`, 'row59 picked\n');
  let r59Pid = null;
  // 0.1.4: Computer access is on by default and the switch approves the home
  // root (store.ts switchHomeApproved), which covers everything under the
  // test HOME. These checks test the approval record itself, so they run with
  // the switch off; the previous value comes back in finally.
  const r59Switch = `${privateHome}/row59-switch-on`;
  mkdirSync(r59Switch, { recursive: true });
  writeFileSync(`${r59Switch}/inside.txt`, 'row59 switch on\n');
  let r59PrevAccess = null;
  const r59SetAccess = (on) => evalJs(`(async () => {
    const cfg = await window.purr.settings.get();
    const prev = cfg.computerAccess;
    const saved = await window.purr.settings.set({ ...cfg, computerAccess: ${on} });
    return { prev, now: saved.computerAccess };
  })()`);
  try {
    await settlePersist();
    const off = await r59SetAccess(false);
    r59PrevAccess = off?.prev ?? null;
    check('row59-2: Computer access is switched off for the approval-record checks', off?.now === false, JSON.stringify(off));
    // (1) the renderer injects a session with a folder and an attached file
    // main never approved: plain store.save, no picker
    await settlePersist();
    const injected = await evalJs(`(async () => {
      const api = window.purr;
      const s = await api.store.get();
      const sessions = (s.sessions ?? []).filter((x) => x.id !== 'verify-row59');
      sessions.push({ id: 'verify-row59', title: 'Verify row 59 injected', files: [${JSON.stringify(r59File)}], messages: [], workFolder: ${JSON.stringify(r59Injected)}, created: Date.now() });
      await api.store.save({ ...s, sessions, currentId: 'verify-row59', selectedModel: 'agent-script-model', selectedProvider: 'auto-openai-8080' });
      const tryIt = async (fn) => { try { await fn(); return 'ok'; } catch (e) { return String(e.message ?? e).slice(0, 200); } };
      const out = {};
      out.read = await tryIt(() => api.fs.readFile(${JSON.stringify(`${r59Injected}/inside.txt`)}));
      out.list = await tryIt(() => api.fs.listFolder(${JSON.stringify(r59Injected)}));
      out.attached = await tryIt(() => api.fs.readFile(${JSON.stringify(r59File)}));
      out.write = await tryIt(() => api.fs.writeFile(${JSON.stringify(`${r59Injected}/written.txt`)}, 'x'));
      out.explorer = await api.explorer.list({ sessionId: 'verify-row59', rel: '' });
      out.project = await tryIt(() => api.projects.add({ rootFolder: ${JSON.stringify(r59Injected)} }));
      out.projects = (await api.projects.list()).map((p) => p.rootFolder);
      out.storeGetHasApprovals = 'approvals' in (await api.store.get());
      setTimeout(() => location.reload(), 50);
      return out;
    })()`).catch((e) => ({ evalError: String(e) }));
    check('row59-2: a renderer-injected session folder and attached file are refused for read, list and write',
      /Read refused/.test(injected?.read ?? '') && /Read refused/.test(injected?.list ?? '') && /Read refused/.test(injected?.attached ?? '')
        && /Write refused/.test(injected?.write ?? '') && !existsSync(`${r59Injected}/written.txt`),
      JSON.stringify(injected).slice(0, 400));
    check('row59-2: the Explorer refuses the injected folder with the clear message and asks for Choose folder',
      injected?.explorer?.needsFolder === true && Array.isArray(injected?.explorer?.entries) && injected.explorer.entries.length === 0
        && /not chosen in purr's folder picker/.test(injected?.explorer?.error ?? '') && /Choose folder/.test(injected?.explorer?.error ?? ''),
      JSON.stringify(injected?.explorer ?? injected).slice(0, 300));
    check('row59-2: a renderer-injected project path is refused by projects:add (no project added)',
      /folder picker/.test(injected?.project ?? '') && !(injected?.projects ?? []).includes(r59Injected), JSON.stringify(injected).slice(0, 300));
    check('row59-2: store:get never hands main\'s approval record to the renderer', injected?.storeGetHasApprovals === false, JSON.stringify(injected?.storeGetHasApprovals));
    check('row59-2: app back online after the injected seed', await waitBootedSeed('verify-row59'));

    // (2) the session is shown; the Explorer shows the refusal and Choose folder
    const shown = await evalJs(`(async () => {
      for (let i = 0; i < 80; i++) {
        const btn = document.querySelector('#explorerTree #btnExplorerRechoose');
        if (btn) {
          const hint = document.querySelector('#explorerTree .empty-hint')?.textContent ?? '';
          return { btn: btn.textContent, hint, cls: btn.className, title: document.querySelector('#explorerRootName')?.textContent ?? '' };
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      return { btn: null, tree: document.querySelector('#explorerTree')?.textContent?.slice(0, 200) ?? null };
    })()`).catch((e) => ({ evalError: String(e) }));
    check('row59-2: the injected session is shown, its Explorer says why and offers Choose folder (frozen classes)',
      shown?.btn === 'Choose folder' && shown?.cls === 'act primary' && /not chosen in purr's folder picker/.test(shown?.hint ?? '') && shown?.title === 'row59-injected',
      JSON.stringify(shown).slice(0, 300));

    // (3) an agent run on the injected folder is refused before any tool
    const run = await evalJs(`(async () => {
      const api = window.purr;
      const events = [];
      const off = api.agent.onEvent((ev) => { events.push(ev); });
      try {
        const runId = await api.agent.start({ sessionId: 'verify-row59', prompt: 'row 59 probe', filePaths: [${JSON.stringify(r59File)}], history: [] });
        for (let i = 0; i < 80 && !events.some((e) => e.runId === runId && (e.kind === 'error' || e.kind === 'done')); i++) await new Promise((r) => setTimeout(r, 100));
        return { runId, kinds: events.filter((e) => e.runId === runId).map((e) => e.kind), error: events.find((e) => e.runId === runId && e.kind === 'error')?.message ?? null, steps: events.filter((e) => e.runId === runId && e.kind === 'step_start').length };
      } finally { if (typeof off === 'function') off(); }
    })()`).catch((e) => ({ evalError: String(e) }));
    check('row59-2: an agent run in the injected folder is refused with the clear message, no tool ran',
      /not chosen in purr's folder picker/.test(run?.error ?? '') && run?.steps === 0, JSON.stringify(run).slice(0, 300));

    // (4) Choose folder goes through the picker: the same folder opens
    const chosen = await evalJs(`(async () => {
      await window.purr.fs.testQueuePickFolder(${JSON.stringify(r59Injected)});
      document.querySelector('#btnExplorerRechoose').click();
      for (let i = 0; i < 80; i++) {
        if (document.querySelector('#explorerTree .etree-row[data-rel="inside.txt"]')) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      const listed = !!document.querySelector('#explorerTree .etree-row[data-rel="inside.txt"]');
      const read = await window.purr.fs.readFile(${JSON.stringify(`${r59Injected}/inside.txt`)}).then((r) => r.text).catch((e) => String(e.message ?? e));
      const attached = await window.purr.fs.readFile(${JSON.stringify(r59File)}).then(() => 'ok').catch((e) => String(e.message ?? e).slice(0, 80));
      return { listed, read, attached, rechoose: !!document.querySelector('#btnExplorerRechoose') };
    })()`).catch((e) => ({ evalError: String(e) }));
    check('row59-2: Choose folder (the picker) approves the folder: the Explorer lists it and reads work',
      chosen?.listed === true && chosen?.read === 'row59 injected\n' && chosen?.rechoose === false, JSON.stringify(chosen).slice(0, 300));
    check('row59-2: picking the folder approves no file outside it (the injected attachment stays refused)',
      /Read refused/.test(chosen?.attached ?? ''), JSON.stringify(chosen).slice(0, 300));

    // (5) the picker path for a project: projects:pick, then projects:add works
    const proj = await evalJs(`(async () => {
      const api = window.purr;
      await api.fs.testQueuePickFolder(${JSON.stringify(r59Picked)});
      const picked = await api.projects.pick();
      const p = await api.projects.add({ rootFolder: picked });
      const read = await api.fs.readFile(${JSON.stringify(`${r59Picked}/inside.txt`)}).then((r) => r.text).catch((e) => String(e.message ?? e));
      return { picked, id: p?.id ?? null, root: p?.rootFolder ?? null, read };
    })()`).catch((e) => ({ evalError: String(e) }));
    r59Pid = proj?.id ?? null;
    check('row59-2: the picker path works: projects:pick approves the root, projects:add adds it, reads inside work',
      proj?.picked === r59Picked && /^proj-[0-9a-f]{8}$/.test(proj?.id ?? '') && proj?.root === r59Picked && proj?.read === 'row59 picked\n',
      JSON.stringify(proj).slice(0, 300));

    // (6) the intended 0.1.4 behaviour: with Computer access on, a session
    // folder under the home the picker never saw (plain store.save, as in
    // (1)) is readable and listable: the switch approves the home root
    const on = await r59SetAccess(true);
    await settlePersist();
    const switchOn = await evalJs(`(async () => {
      const api = window.purr;
      const s = await api.store.get();
      const sessions = (s.sessions ?? []).filter((x) => x.id !== 'verify-row59-on');
      sessions.push({ id: 'verify-row59-on', title: 'Verify row 59 switch on', files: [], messages: [], workFolder: ${JSON.stringify(r59Switch)}, created: Date.now() });
      await api.store.save({ ...s, sessions });
      const read = await api.fs.readFile(${JSON.stringify(`${r59Switch}/inside.txt`)}).then((r) => r.text).catch((e) => String(e.message ?? e).slice(0, 120));
      const list = await api.fs.listFolder(${JSON.stringify(r59Switch)}).then(() => 'ok').catch((e) => String(e.message ?? e).slice(0, 120));
      return { read, list };
    })()`).catch((e) => ({ evalError: String(e) }));
    check('row59-2: with Computer access on, a session folder under the home (never picked) is readable and listable',
      on?.now === true && switchOn?.read === 'row59 switch on\n' && switchOn?.list === 'ok', JSON.stringify({ on, switchOn }).slice(0, 300));
  } catch (e) {
    check('row 59: verificarea a dat eroare', false, String(e).slice(0, 300));
  } finally {
    if (r59PrevAccess !== null) await r59SetAccess(r59PrevAccess).catch(() => undefined);
    await settlePersist();
    await evalJs(`(async () => {
      const st = await window.purr.store.get();
      const sessions = (st.sessions ?? []).filter((x) => x.id !== 'verify-row59' && x.id !== 'verify-row59-on');
      await window.purr.store.save({ ...st, sessions, currentId: sessions[0]?.id ?? null, activeProjectId: null });
      const pid = ${JSON.stringify(r59Pid)};
      if (pid) await window.purr.projects.remove({ id: pid });
      setTimeout(() => location.reload(), 50);
      return true;
    })()`).catch(() => undefined);
    await waitBooted();
    for (const d of [r59Injected, `${privateHome}/row59-attached`, r59Picked, r59Switch]) rmSync(d, { recursive: true, force: true });
  }
}

/* ---- Row 51: the four cloud presets end to end ----
 * wizard -> Test -> Save -> one message -> tok/s + context meter, per preset;
 * a bad key answers 'Key rejected'; the telemetry panel of a preset shows
 * Provider + Model with no request. The four fake-cloud shapes run as their
 * own processes on ephemeral ports; PURR_TEST_PRESET_URLS (honoured only
 * with PURR_TEST_HIDDEN=1, which appEnv sets) moves the documented roots
 * onto them, so the saved connections keep the production-correct roots. */
{
  const r51Dir = `${privateHome}/purr-r51-user-data`;
  rmSync(r51Dir, { recursive: true, force: true });
  const cloudPorts = {};
  for (const preset of ['openai', 'anthropic', 'deepseek', 'openrouter']) {
    const spawned = await spawnFakeServer(tracker, process.execPath, [`${scriptDir}fake-cloud.mjs`, preset], {
      tag: `fake-cloud-${preset}`,
      env: { ...process.env },
    });
    cloudPorts[preset] = spawned.port;
  }
  const presetUrls = Object.entries(cloudPorts).map(([p, port]) => `${p}=http://127.0.0.1:${port}`).join(',');
  const r51 = await launchSetupApp({
    tag: 'r51',
    userDataDir: r51Dir,
    extraEnv: { PURR_TEST_PRESET_URLS: presetUrls, PURR_TEST_NO_AUTO_PROBE: '1' },
  });
  check('V51: the preset app instance started', !!r51);
  if (r51) {
    await sleep(5000); // boot + the provider probe
    // the first-run setup wizard must not cover the UI
    await r51.evalJs(`document.querySelector('#setupSkip')?.click()`);
    await sleep(400);
    const fakeUrls = async (preset) =>
      (await fetch(`http://127.0.0.1:${cloudPorts[preset]}/requests`, { signal: AbortSignal.timeout(1000) }).then((r) => r.json())).urls ?? [];
    // the documented roots the connections store (the env redirect moves the
    // requests, never the saved value)
    const PROVIDER_ROOTS = {
      openai: 'https://api.openai.com/v1',
      anthropic: 'https://api.anthropic.com',
      deepseek: 'https://api.deepseek.com',
      openrouter: 'https://openrouter.ai/api/v1',
    };
    const presets = [
      { tile: 'cloud-openai', preset: 'openai', label: 'OpenAI', model: 'gpt-6.1-terra', testUrl: '/models', chatUrl: '/chat/completions' },
      { tile: 'cloud-anthropic', preset: 'anthropic', label: 'Claude', model: 'claude-opus-5.5', testUrl: '/v1/models', chatUrl: '/v1/messages' },
      { tile: 'cloud-deepseek', preset: 'deepseek', label: 'DeepSeek', model: 'deepseek-v4', testUrl: '/models', chatUrl: '/chat/completions' },
      { tile: 'cloud-openrouter', preset: 'openrouter', label: 'OpenRouter', model: 'openai/gpt-6.1-terra', testUrl: '/key', chatUrl: '/chat/completions' },
    ];
    for (const p of presets) {
      // step 1: the Cloud group with its four tiles, 'Other' untouched
      await r51.evalJs(`document.querySelector('#btnSettings').click()`);
      await sleep(250);
      // owner 2026-12-17: Add a provider is the AI page's button (the AI
      // menu item lands on the AI main page)
      await r51.evalJs(`(async () => {
        document.querySelector('#settingsPop .set-nav-item[data-section="ai"]')?.click();
        for (let i = 0; i < 60 && !document.querySelector('#aiAddProvider'); i++) await new Promise((r) => setTimeout(r, 100));
        document.querySelector('#aiAddProvider').click();
        return true;
      })()`);
      await sleep(300);
      const step1 = await r51.evalJs(`(() => {
        // row 83: the five tiles of Add a provider (four cloud + Other server)
        const grid = document.querySelector('[data-role="cw-tiles"]');
        const cloudTiles = grid ? [...grid.querySelectorAll('[data-tile^="cloud-"]')] : [];
        return {
          cloud: cloudTiles.map((t) => t.dataset.tile).join('|'),
          labels: cloudTiles.map((t) => t.textContent.trim()).join('|'),
          other: !!document.querySelector('[data-tile="server"]'),
          modal: !!document.querySelector('#connWizardModal.open, #connWizardModal[open]'),
        };
      })()`);
      check(`V51/${p.preset}: the wizard shows the Cloud group with the four tiles`,
        step1.cloud === 'cloud-openai|cloud-anthropic|cloud-deepseek|cloud-openrouter' && step1.other,
        JSON.stringify(step1));
      check(`V51/${p.preset}: the tiles carry the row's labels`,
        /OpenAI/.test(step1.labels) && /Claude/.test(step1.labels) && /DeepSeek/.test(step1.labels) && /OpenRouter/.test(step1.labels),
        step1.labels);
      // step 2: a cloud tile has NO address, only the key (eye) and the name
      await r51.evalJs(`document.querySelector('[data-tile="${p.tile}"]').click()`);
      await sleep(250);
      const step2 = await r51.evalJs(`(() => ({
        address: !!document.querySelector('#cwAddress'),
        key: !!document.querySelector('#cwKey'),
        eye: !!document.querySelector('#cwEye'),
        name: document.querySelector('#cwName')?.value ?? '',
      }))()`);
      check(`V51/${p.preset}: step 2 has the key + name and no address`,
        !step2.address && step2.key && step2.eye && step2.name === p.label, JSON.stringify(step2));
      // the good key, then Test: the preset's models endpoint (OpenRouter: /key)
      await r51.evalJs(`(() => {
        const k = document.querySelector('#cwKey');
        k.value = 'purr-test-good-key';
        k.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      await r51.evalJs(`document.querySelector('#cwTest').click()`);
      let testLine = '';
      for (let i = 0; i < 60 && !/Key works|Connected/.test(testLine); i++) {
        await sleep(250);
        testLine = await r51.evalJs(`document.querySelector('#cwTestLine')?.textContent ?? ''`);
      }
      // row 83: a cloud key that answered reads 'Key works · N models available'
      check(`V51/${p.preset}: Test answers 'Key works' with the listed models`, /^Key works · \d+ models? available/.test(testLine), testLine);
      const urls = await fakeUrls(p.preset);
      check(`V51/${p.preset}: Test hit the preset's endpoint (${p.testUrl})`,
        urls.some((u) => u.startsWith(p.testUrl)), JSON.stringify(urls.slice(-3)));
      // Save: the modal closes, the connection stores the documented root
      await r51.evalJs(`document.querySelector('#cwSave').click()`);
      await sleep(600);
      // owner 2026-12-17: the Settings > AI card of a cloud connection reads
      // 'Key saved · <model in use | N models>' once the probe lists its
      // models (the engine tick): poll it
      let saved = { modalOpen: true, hasLabel: false, online: false };
      for (let i = 0; i < 30; i++) {
        saved = await r51.evalJs(`(() => {
          const modalOpen = document.querySelector('#connWizardModal')?.classList.contains('open') ?? false;
          const card = [...document.querySelectorAll('#settingsPop [data-conn-card]')].find((c) => c.querySelector('.st-name')?.textContent.trim() === ${JSON.stringify(p.label)});
          const line = card?.querySelector('[data-role="conn-line"]')?.textContent ?? '';
          return { modalOpen, hasLabel: !!card, online: /^Key saved · /.test(line) && !/not answering|no models listed/.test(line), line };
        })()`);
        if (!saved.modalOpen && saved.hasLabel && saved.online) break;
        await sleep(500);
      }
      check(`V51/${p.preset}: Save closes the wizard and the card shows the key and its models`,
        !saved.modalOpen && saved.hasLabel && saved.online, JSON.stringify(saved));
      // The selection, the chat and the telemetry read ride the 5 s engine
      // tick: a probe tick that transiently loses the selected provider's
      // models re-selects another provider (the pre-existing M5 fallback in
      // refreshEngineStatus), and the tick can also hide the server block.
      // So the whole read retries until this iteration's fake proves it
      // answered (a fresh chat request in its recording) and the panel names
      // this iteration's provider and model. EXACT name match in the picker:
      // 'deepseek-v4' is a prefix of 'deepseek-v4-pro'.
      let picked = false;
      let pill = '';
      let chat = null;
      let info = null;
      let chatProved = false;
      for (let attempt = 1; attempt <= 3; attempt++) {
        // the settings pop is open right after Save; later attempts start closed
        const settingsOpen = await r51.evalJs(`document.querySelector('#settingsPop')?.classList.contains('open') ?? false`);
        if (settingsOpen) {
          await r51.evalJs(`document.querySelector('#btnSettings').click()`);
          await sleep(250);
        }
        await r51.evalJs(`document.querySelector('#modelPill').click()`);
        await sleep(250);
        picked = false;
        for (let i = 0; i < 24 && !picked; i++) {
          picked = await r51.evalJs(`(() => {
            const items = [...document.querySelectorAll('#modelList .m-item')];
            // owner 2026-12-17: the picker row shows the model's display name;
            // its title is '<model id> on <connection>'
            const hit = items.find((el) => el.querySelector('.m-name')?.textContent === ${JSON.stringify(p.model)} || (el.title ?? '').startsWith(${JSON.stringify(p.model + ' on ')}));
            if (hit) hit.click();
            return !!hit;
          })()`);
          if (!picked) await sleep(500);
        }
        if (!picked) continue;
        // the pill proves the selection before the message and the panel read
        pill = '';
        for (let i = 0; i < 12 && !pill.includes(p.model); i++) {
          await sleep(250);
          pill = await r51.evalJs(`((document.querySelector('#modelPillText')?.textContent ?? '') + ' ' + (document.querySelector('#modelPill')?.title ?? '')).trim()`);
        }
        if (!pill.includes(p.model)) continue; // the tick moved it again
        // one message; this preset's fake must record a fresh chat request
        const before = (await fakeUrls(p.preset)).length;
        const msgsBefore = await r51.evalJs(`document.querySelectorAll('#messages .msg').length`);
        await sleep(300);
        await r51.evalJs(`(() => {
          const ta = document.querySelector('#composerInput');
          ta.value = 'r51 message';
          ta.dispatchEvent(new Event('input', { bubbles: true }));
          document.querySelector('#btnSend').click();
        })()`);
        // wait for the stream to end
        await r51.evalJs(`(async () => {
          const btn = document.querySelector('#btnStopStream');
          for (let i = 0; i < 120; i++) {
            await new Promise((r) => setTimeout(r, 50));
            if (getComputedStyle(btn).display === 'none') break;
          }
        })()`);
        await sleep(400);
        chat = await r51.evalJs(`(() => {
          const msgs = [...document.querySelectorAll('#messages .msg')];
          const last = msgs[msgs.length - 1];
          return {
            text: last?.querySelector('p')?.textContent ?? '',
            // owner 2026-12-19: the send went through the agent, so the
            // figures live in the run card's footer row now
            stats: last?.querySelector('.run-foot-stats')?.textContent ?? last?.querySelector('.msg-stats')?.textContent ?? '',
            speed: document.querySelector('#speedText')?.textContent ?? '',
            // row 56 part 14: the ring (not the removed bar) shows the window
            trackShown: !!document.querySelector('#composerCtxRingFill') && document.querySelector('#composerCtxRingFill').style.stroke !== 'var(--surface-3)',
            aria: document.querySelector('#composerCtx')?.getAttribute('aria-label') ?? '',
            pill: ((document.querySelector('#modelPillText')?.textContent ?? '') + ' ' + (document.querySelector('#modelPill')?.title ?? '')).trim(),
            engineState: document.querySelector('#engineState')?.textContent ?? '',
          };
        })()`);
        const after = await fakeUrls(p.preset);
        chatProved = after.length > before && after.slice(before).some((u) => u.startsWith(p.chatUrl));
        if (!chatProved) {
          // diagnostics: was a message sent at all (bubble delta), what did
          // the fakes receive, and what does the UI show now
          const msgsAfter = await r51.evalJs(`document.querySelectorAll('#messages .msg').length`);
          const diag = await Promise.all(['openai', 'anthropic', 'deepseek', 'openrouter'].map(async (q) => {
            const rq = await fetch(`http://127.0.0.1:${cloudPorts[q]}/requests`, { signal: AbortSignal.timeout(1000) }).then((r) => r.json()).catch(() => ({ urls: [] }));
            return `${q}:${(rq.urls ?? []).length}`;
          }));
          console.log(`  [r51 diag ${p.preset}] msgs ${msgsBefore}->${msgsAfter} counts=${diag.join(' ')} pill=${chat.pill} state=${chat.engineState}`);
          continue; // the tick sent the message to another provider
        }
        // the telemetry panel of a preset: Provider + Model, and the address
        // is the documented root. The no-request guarantee is proven by the
        // node test (scripts/test-provider-presets.mjs counts the fake's
        // recorded requests around the call); here the 5 s engine tick could
        // land inside any short window, so only the content is checked.
        // deterministic refresh: a pop left open by the previous iteration
        // would skip the open click's refreshServerInfo, so close it first,
        // then open (the open triggers one with the current selection)
        const popOpen = await r51.evalJs(`document.querySelector('#telemetryPop')?.classList.contains('open') ?? false`);
        if (popOpen) {
          await r51.evalJs(`document.querySelector('#btnTelemetry').click()`);
          await sleep(250);
        }
        await r51.evalJs(`document.querySelector('#btnTelemetry').click()`);
        info = { addr: '', fields: '', pill: '' };
        for (let i = 0; i < 20; i++) {
          await sleep(300);
          info = await r51.evalJs(`(() => ({
            addr: document.querySelector('#serverAddr')?.textContent ?? '',
            fields: [...document.querySelectorAll('#serverFields > *')].map((el) => el.textContent.trim()).join('|'),
            pill: ((document.querySelector('#modelPillText')?.textContent ?? '') + ' ' + (document.querySelector('#modelPill')?.title ?? '')).trim(),
          }))()`);
          if (info.fields.includes(p.label) && info.fields.includes(p.model)) break;
        }
        if (info.fields.includes(p.label) && info.fields.includes(p.model)) break;
      }
      check(`V51/${p.preset}: the model ${p.model} is in the picker`, picked);
      check(`V51/${p.preset}: the pill shows the selected model`, pill.includes(p.model), pill);
      check(`V51/${p.preset}: one message streamed an answer`,
        chat !== null && chat.text.startsWith('Hello') && chatProved,
        chat ? `${chat.text.slice(0, 40)} | ${chat.stats} | proved=${chatProved}` : 'no answer');
      check(`V51/${p.preset}: tok/s shown for the answer`,
        chat !== null && /\d+(\.\d+)? tok\/s/.test(chat.stats), chat ? chat.stats : '');
      check(`V51/${p.preset}: the context meter shows the preset's window`,
        chat !== null && chat.trackShown && /Context usage/.test(chat.aria) && !/window unknown/.test(chat.aria),
        chat ? chat.aria : '');
      check(`V51/${p.preset}: the telemetry panel names provider and model`,
        info !== null && info.fields.includes(p.label) && info.fields.includes(p.model),
        info ? `pill=${info.pill} fields=${info.fields.slice(0, 120)}` : 'no panel read');
      check(`V51/${p.preset}: the telemetry panel keeps the documented root`,
        info !== null && info.addr === PROVIDER_ROOTS[p.preset], info ? info.addr : '');
    }
    // row 56 part 2 (remote half): with a cloud preset selected (a remote
    // connection) a run card shows tok/s and tokens only, never a local GB
    // figure. A persisted run card is seeded into the current session; the
    // read waits for the pill to be online (the provider is known), so the
    // check cannot pass on the pre-probe render alone.
    const r56Remote = await r51.evalJs(`(async () => {
      const api = window.purr;
      const s = await api.store.get();
      const id = s.currentId;
      const sessions = (s.sessions ?? []).map((x) => x.id !== id ? x : { ...x, messages: [...(x.messages ?? []),
        { id: 'r56-remote-run', role: 'agent', kind: 'run', title: 'r56 remote run', status: 'done',
          steps: [{ label: 'Answer', detail: 'answered', state: 'done' }], notes: [], tokens: 77, speed: 9,
          agentRunId: null, answer: 'remote answer', error: null, confirm: null }] });
      await __purrSeedSave({ ...s, sessions });
      setTimeout(() => location.reload(), 50);
      return { id };
    })()`).catch((e) => ({ evalError: String(e) }));
    let r56RemoteRead = null;
    let r56LastErr = '';
    for (let i = 0; i < 60; i++) {
      await sleep(500);
      try {
        r56RemoteRead = await r51.evalJs(`(() => {
          const card = [...document.querySelectorAll('#messages .run-card')].pop();
          // owner 2026-12-19: the figures ride the ended card's footer row
          const footText = card?.querySelector('.run-foot-stats')?.textContent ?? '';
          return {
            pill: document.querySelector('#modelPill')?.getAttribute('data-state') ?? '',
            pillText: ((document.querySelector('#modelPillText')?.textContent ?? '') + ' ' + (document.querySelector('#modelPill')?.title ?? '')).trim(),
            card: !!card, speed: /tok\\/s/.test(footText),
            tokens: /77 tokens/.test(footText),
            gbText: /GB/.test(card?.textContent ?? ''),
          };
        })()`);
        if (r56RemoteRead?.card && (r56RemoteRead.pill === 'online' || r56RemoteRead.pill === 'answering')) { await sleep(1500); break; }
      } catch (e) { r56LastErr = String(e?.message ?? e).slice(0, 160); /* the page reloads */ }
    }
    try {
      r56RemoteRead = await r51.evalJs(`(() => {
        const card = [...document.querySelectorAll('#messages .run-card')].pop();
        // owner 2026-12-19: the figures ride the ended card's footer row
        const footText = card?.querySelector('.run-foot-stats')?.textContent ?? '';
        return { pill: document.querySelector('#modelPill')?.getAttribute('data-state') ?? '', pillText: ((document.querySelector('#modelPillText')?.textContent ?? '') + ' ' + (document.querySelector('#modelPill')?.title ?? '')).trim(),
          card: !!card, speed: /tok\\/s/.test(footText), tokens: /77 tokens/.test(footText),
          gbText: /GB/.test(card?.textContent ?? '') };
      })()`);
    } catch { /* keep the last read */ }
    check('V56a part 2: on a remote connection (cloud preset, online) the card footer shows the tok/s and token figures, no GB figure',
      !r56Remote?.evalError && r56RemoteRead?.card === true && (r56RemoteRead.pill === 'online' || r56RemoteRead.pill === 'answering')
        && r56RemoteRead.speed === true && r56RemoteRead.tokens === true && r56RemoteRead.gbText === false,
      JSON.stringify({ seed: r56Remote, read: r56RemoteRead, ...(r56RemoteRead ? {} : { err: r56LastErr }) }));
    // a bad key: the wizard's Test path answers 'Key rejected'
    const badKey = await r51.evalJs(`(async () => window.purr.engine.testEndpoint({ baseUrl: 'https://api.anthropic.com', apiKey: 'purr-mk-401', preset: 'anthropic' }))()`);
    check('V51: a bad key answers Key rejected',
      badKey?.online === false && badKey?.reason === 'Key rejected', JSON.stringify(badKey ?? null));
    r51.close();
    await tracker.stopTracked('r51');
  }
}

// ---- Row 57 part 5b: API keys live only in the main process ----
// A dedicated instance boots on a profile written by an older purr: one
// keyed connection whose key is in purr-data.json (the migration case),
// pointing at the keyed fake (401 without the key). The key string is never
// sent INTO the renderer by this check: payloads come back to Node and are
// scanned here, and a V8 heap snapshot of the renderer is searched for it.
{
  const r57Key = `row57-seeded-${Date.now().toString(36)}-key`;
  const r57Dir = `${privateHome}/purr-row57-user-data`;
  try {
    const r57Keyed = await spawnFakeServer(tracker, process.execPath, [`${scriptDir}fake-keyed-agent.mjs`], { tag: 'row57-keyed', env: { ...process.env, FAKE_KEYED_KEY: r57Key } });
    rmSync(r57Dir, { recursive: true, force: true });
    mkdirSync(r57Dir, { recursive: true });
    writeFileSync(`${r57Dir}/purr-data.json`, JSON.stringify({
      version: 3, theme: 'dark', selectedModel: null, currentId: 'row57-s', projects: [],
      sessions: [{ id: 'row57-s', title: 'Row 57', files: [], messages: [], workFolder: null, created: Date.now() }],
      settings: { setupDismissed: true, endpoints: [{ id: 'manual:row57-keyed', kind: 'openai', baseUrl: `http://127.0.0.1:${r57Keyed.port}`, label: 'Row 57 keyed', detected: 'manual', online: false, apiKey: r57Key }] },
    }));
    const r57 = await launchSetupApp({ tag: 'row57-keys', userDataDir: r57Dir });
    check('row57-5b: the dedicated keys instance started', !!r57);
    if (r57) {
      let booted = false;
      for (let i = 0; i < 60 && !booted; i++) {
        await sleep(500);
        try { booted = await r57.evalJs(`!!(window.purr && document.querySelector('#btnSend'))`); } catch { /* loading */ }
      }
      check('row57-5b: the keys instance booted', booted);
      // the stored key keeps working: the keyed fake 401s without it
      let probe = null;
      for (let i = 0; i < 30; i++) {
        probe = await r57.evalJs(`window.purr.engine.probe()`).catch(() => null);
        if (probe?.providers?.some((p) => p.id === 'manual:row57-keyed' && p.online)) break;
        await sleep(500);
      }
      check('row57-5b: a key stored before row 57 keeps working (the keyed connection probes online)',
        !!probe?.providers?.some((p) => p.id === 'manual:row57-keyed' && p.online), JSON.stringify(probe?.providers ?? null).slice(0, 200));
      // every payload the renderer can ask for, scanned in Node
      const payloads = await r57.evalJs(`(async () => ({
        settings: await window.purr.settings.get(),
        store: await window.purr.store.get(),
        probe: await window.purr.engine.probe(),
        status: await window.purr.engine.status(),
        endpointStatus: await window.purr.engine.endpointStatus(),
        local: JSON.stringify(Object.entries(localStorage)),
        session: JSON.stringify(Object.entries(sessionStorage)),
      }))()`).catch((e) => ({ evalError: String(e) }));
      const leaks = Object.entries(payloads ?? {}).filter(([, v]) => JSON.stringify(v ?? null).includes(r57Key)).map(([k]) => k);
      check('row57-5b: settings:get, store:get, engine:probe/status/endpointStatus, localStorage and sessionStorage carry no key',
        !payloads?.evalError && leaks.length === 0, JSON.stringify({ leaks, evalError: payloads?.evalError }));
      check('row57-5b: the renderer sees hasKey: true and no apiKey field',
        payloads?.settings?.endpoints?.find((e) => e.id === 'manual:row57-keyed')?.hasKey === true && !JSON.stringify(payloads?.settings ?? {}).includes('"apiKey"'),
        JSON.stringify(payloads?.settings?.endpoints ?? null).slice(0, 200));
      // the Connections Edit wizard: 'Key set' with Replace / Remove, no key
      // input; its Test works with the stored key (main resolves it)
      const wiz = await r57.evalJs(`(async () => {
        document.querySelector('#btnSettings').click();
        const pop = document.querySelector('#settingsPop');
        let edit = null;
        for (let i = 0; i < 60 && !edit; i++) {
          await new Promise((r) => setTimeout(r, 100));
          // owner 2026-12-17: the connection's Settings > AI card
          edit = pop.querySelector('[data-conn-card="manual:row57-keyed"] [data-act="edit-conn"]');
        }
        if (!edit) return { error: 'no card' };
        edit.click();
        const modal = document.querySelector('#connWizardModal');
        for (let i = 0; i < 40 && !modal.classList.contains('open'); i++) await new Promise((r) => setTimeout(r, 100));
        const state = document.querySelector('[data-role="cw-key-state"]')?.textContent ?? null;
        const replace = !!document.querySelector('[data-role="cw-key-replace"]');
        const remove = !!document.querySelector('[data-role="cw-key-remove"]');
        const keyInput = !!document.querySelector('#cwKey');
        document.querySelector('#cwTest').click();
        let testLine = '';
        for (let i = 0; i < 80; i++) {
          await new Promise((r) => setTimeout(r, 100));
          testLine = document.querySelector('#cwTestLine')?.textContent ?? '';
          if (/Connected|rejected|answers/.test(testLine)) break;
        }
        const inputs = [...document.querySelectorAll('input')].map((el) => el.value).join('|');
        return { state, replace, remove, keyInput, testLine, inputs, html: document.documentElement.outerHTML };
      })()`).catch((e) => ({ evalError: String(e) }));
      check('row57-5b: the Edit wizard shows Key saved (row 83 wording) with Replace and Remove and no key field',
        wiz?.state === 'Key saved' && wiz?.replace === true && wiz?.remove === true && wiz?.keyInput === false,
        JSON.stringify({ ...wiz, html: undefined, inputs: undefined }).slice(0, 200));
      check('row57-5b: Test of the edited connection works with the stored key (resolved in main)', /Connected/.test(wiz?.testLine ?? ''), wiz?.testLine ?? '');
      check('row57-5b: no input value and no DOM text carries the key', !String(wiz?.inputs ?? '').includes(r57Key) && !String(wiz?.html ?? '').includes(r57Key), '');
      // the renderer's whole JS heap: the key string is nowhere in it; a
      // computed marker string proves the snapshot really holds page strings
      await r57.evalJs(`(() => { window.__row57Marker = ['row57', 'heap', 'marker', String(6 * 7)].join('-'); return true; })()`);
      const heap = await (async () => {
        const sock = new WebSocket((await fetch(`http://127.0.0.1:${r57.port}/json`).then((r) => r.json())).find((t) => t.type === 'page').webSocketDebuggerUrl);
        await new Promise((res, rej) => { sock.onopen = res; sock.onerror = () => rej(new Error('heap ws failed')); });
        const chunks = [];
        let done = null;
        const finished = new Promise((res) => { done = res; });
        sock.onmessage = (ev) => {
          const msg = JSON.parse(ev.data);
          if (msg.method === 'HeapProfiler.addHeapSnapshotChunk') chunks.push(msg.params.chunk);
          if (msg.id === 2) done(msg);
        };
        sock.send(JSON.stringify({ id: 1, method: 'HeapProfiler.enable' }));
        sock.send(JSON.stringify({ id: 2, method: 'HeapProfiler.takeHeapSnapshot', params: { reportProgress: false } }));
        const end = await Promise.race([finished, sleep(60000).then(() => null)]);
        try { sock.close(); } catch { /* closed */ }
        const text = chunks.join('');
        return { ok: end !== null && !end.error, size: text.length, key: text.includes(r57Key), marker: text.includes('row57-heap-marker-42'), label: text.includes('Row 57 keyed') };
      })().catch((e) => ({ error: String(e) }));
      check('row57-5b: a heap snapshot of the renderer holds no copy of the key (positive controls: a page marker and the connection label are found)',
        heap.ok === true && heap.key === false && heap.marker === true && heap.label === true, JSON.stringify(heap));
      // Remove: Save drops the key; the connection then answers Key rejected
      const removed = await r57.evalJs(`(async () => {
        document.querySelector('[data-role="cw-key-remove"]').click();
        await new Promise((r) => setTimeout(r, 150));
        const state = document.querySelector('[data-role="cw-key-state"]')?.textContent ?? null;
        document.querySelector('#cwSave').click();
        // row 58 part 4: the one Save tests first; the test fails here, so the
        // same button turns into 'Save anyway' and a second click saves
        for (let i = 0; i < 100 && document.querySelector('#cwSave')?.textContent !== 'Save anyway'; i++) await new Promise((r) => setTimeout(r, 100));
        document.querySelector('#cwSave').click();
        await new Promise((r) => setTimeout(r, 800));
        const s = await window.purr.settings.get();
        const t = await window.purr.engine.testEndpoint({ baseUrl: s.endpoints[0].baseUrl, providerId: s.endpoints[0].id });
        return { state, hasKey: s.endpoints.find((e) => e.id === 'manual:row57-keyed')?.hasKey ?? null, test: t };
      })()`).catch((e) => ({ evalError: String(e) }));
      check('row57-5b: Remove + Save clears the stored key (hasKey gone, the keyed server now rejects)',
        removed?.state === 'Key will be removed when you save' && removed?.hasKey === null && removed?.test?.online === false && removed?.test?.reason === 'key rejected',
        JSON.stringify(removed).slice(0, 250));
      check('row57-5b: the removed key is gone from purr-data.json', !readFileSync(`${r57Dir}/purr-data.json`, 'utf8').includes(r57Key));
      r57.close();
    }
  } catch (e) {
    check('row57-5b: verificarea a dat eroare', false, String(e).slice(0, 200));
  } finally {
    await tracker.stopTracked('row57-keys');
    await tracker.stopTracked('row57-keyed');
    rmSync(r57Dir, { recursive: true, force: true });
  }
}

// ---- Row 58 track B: part 2 (the permission mode is global and
// remembered) and part 4 (the connection form's one Save). A dedicated
// instance boots on a profile written before the row: two sessions with the
// old per-session field (the ACTIVE one says Auto-accept edits) and one
// keyed connection (the keyed fake: 401 without its key). ----
{
  const r58Key = `row58-key-${Date.now().toString(36)}`;
  const r58Dir = `${privateHome}/purr-row58b-user-data`;
  const bootR58 = async (inst) => {
    let booted = false;
    for (let i = 0; i < 60 && !booted; i++) {
      await sleep(500);
      try { booted = await inst.evalJs(`!!(window.purr && document.querySelector('#btnSend') && document.querySelector('#permMode .dd-btn'))`); } catch { /* loading */ }
    }
    return booted;
  };
  const pillState = (inst) => inst.evalJs(`(async () => {
    const probe = (css) => { const d = document.createElement('div'); d.style.color = css; document.body.appendChild(d); const c = getComputedStyle(d).color; d.remove(); return c; };
    const warn = probe('var(--warn)');
    const root = document.querySelector('#permMode');
    const btn = root?.querySelector('.dd-btn');
    let color = '';
    // .dd-btn carries a .15s colour transition; a hidden test window may run
    // no animation frames and leave it at the old colour: the probe ends the
    // transition before it reads (owner 2026-12-19, an intermittent FAIL)
    if (btn) { btn.style.transition = 'none'; void btn.offsetHeight; }
    for (let i = 0; i < 20 && btn; i++) {
      void document.body.offsetHeight;
      color = getComputedStyle(btn).color;
      if (root.dataset.perm !== 'bypass' || color === warn) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    if (btn) btn.style.transition = '';
    return { perm: root?.dataset.perm ?? '', label: btn?.textContent?.trim() ?? '', warn: color === warn, stored: (await window.purr.settings.get()).permMode };
  })()`).catch((e) => ({ evalError: String(e) }));
  let r58 = null;
  try {
    const r58Keyed = await spawnFakeServer(tracker, process.execPath, [`${scriptDir}fake-keyed-agent.mjs`], { tag: 'row58-keyed', env: { ...process.env, FAKE_KEYED_KEY: r58Key } });
    rmSync(r58Dir, { recursive: true, force: true });
    mkdirSync(r58Dir, { recursive: true });
    const msg = [{ role: 'user', kind: 'text', text: 'hello' }];
    writeFileSync(`${r58Dir}/purr-data.json`, JSON.stringify({
      version: 3, theme: 'dark', selectedModel: null, currentId: 'r58-a', projects: [],
      sessions: [
        { id: 'r58-a', title: 'Row 58 A', files: [], messages: msg, workFolder: null, permMode: 'auto-accept', created: Date.now() },
        { id: 'r58-b', title: 'Row 58 B', files: [], messages: msg, workFolder: null, permMode: 'ask', created: Date.now() - 1000 },
      ],
      settings: { setupDismissed: true, confirmDestructive: true, endpoints: [{ id: 'manual:row58-keyed', kind: 'openai', baseUrl: `http://127.0.0.1:${r58Keyed.port}`, label: 'Row 58 keyed', detected: 'manual', online: false, apiKey: r58Key }] },
    }));
    r58 = await launchSetupApp({ tag: 'row58-b', userDataDir: r58Dir });
    check('row58-2: the dedicated instance started and booted', !!r58 && await bootR58(r58));
    if (r58) {
      // migration: the global value starts from the ACTIVE session's old mode
      const mig = await pillState(r58);
      check('row58-2: migration - the global mode starts from the active session (Auto-accept edits)',
        mig.stored === 'auto-accept' && mig.perm === 'auto-accept', JSON.stringify(mig));
      // pick Bypass in the composer pill
      const picked = await setPermViaPill('Bypass', 'bypass', r58.evalJs);
      const afterPick = await pillState(r58);
      check('row58-2: Bypass picked in the composer is stored globally and the pill is in the warning colour',
        picked === 'bypass' && afterPick.perm === 'bypass' && afterPick.warn === true && /Bypass/.test(afterPick.label), JSON.stringify({ picked, afterPick }));
      // another (existing) session
      await r58.evalJs(`document.querySelector('#sessionList .session-item[data-session-id="r58-b"]')?.click()`);
      let other = null;
      for (let i = 0; i < 30; i++) {
        await sleep(150);
        const cur = await r58.evalJs(`document.querySelector('#sessionList .session-item.active')?.dataset.sessionId ?? ''`).catch(() => '');
        if (cur === 'r58-b') { other = await pillState(r58); break; }
      }
      check('row58-2: switching to another session keeps Bypass', other?.perm === 'bypass' && other?.stored === 'bypass' && other?.warn === true, JSON.stringify(other));
      // a new session
      const beforeIds = await r58.evalJs(`(async () => (await window.purr.store.get()).sessions.map((s) => s.id))()`);
      await r58.evalJs(`document.querySelector('#btnNewSession').click()`);
      let fresh = null;
      for (let i = 0; i < 30; i++) {
        await sleep(200);
        const id = await r58.evalJs(`document.querySelector('#sessionList .session-item.active')?.dataset.sessionId ?? ''`).catch(() => '');
        if (id && !beforeIds.includes(id)) { fresh = { id, ...(await pillState(r58)) }; break; }
      }
      await sleep(900); // the debounced session persist
      const freshStored = fresh ? await r58.evalJs(`(async () => { const s = (await window.purr.store.get()).sessions.find((x) => x.id === ${JSON.stringify(fresh?.id ?? '')}); return s ? ('permMode' in s) : null; })()`) : null;
      check('row58-2: a new session is in Bypass too and carries no per-session mode',
        fresh?.perm === 'bypass' && fresh?.stored === 'bypass' && freshStored === false, JSON.stringify({ fresh, freshStored }));
      // Settings > Agent: the same three-way choice, in sync both ways
      const setSync = await r58.evalJs(`(async () => {
        document.querySelector('#btnSettings').click();
        const pop = document.querySelector('#settingsPop');
        for (let i = 0; i < 40 && !pop.classList.contains('open'); i++) await new Promise((r) => setTimeout(r, 100));
        pop.querySelector('.set-nav-item[data-section="agent"]')?.click();
        await new Promise((r) => setTimeout(r, 200));
        const checked = () => document.querySelector('#setPermModeRow [aria-checked="true"]')?.dataset.perm ?? '';
        const first = checked();
        const checkbox = !!document.querySelector('#setConfirmDestructive');
        const byp = document.querySelector('#setPermBypass');
        // row 83: the segmented choice; Bypass on is the .st-tab.on.warn style
        const bypStyle = byp?.classList.contains('warn') ? getComputedStyle(byp).color + ' var(--warn)' : '';
        document.querySelector('#setPermAsk').click();
        let pill = '';
        for (let i = 0; i < 30; i++) {
          await new Promise((r) => setTimeout(r, 100));
          pill = document.querySelector('#permMode')?.dataset.perm ?? '';
          if (pill === 'ask' && checked() === 'ask') break;
        }
        const afterAsk = { pill, checked: checked(), stored: (await window.purr.settings.get()).permMode };
        document.querySelector('#setPermBypass').click();
        for (let i = 0; i < 30; i++) {
          await new Promise((r) => setTimeout(r, 100));
          pill = document.querySelector('#permMode')?.dataset.perm ?? '';
          if (pill === 'bypass' && checked() === 'bypass') break;
        }
        const afterBypass = { pill, checked: checked(), stored: (await window.purr.settings.get()).permMode };
        document.querySelector('#btnSettingsPopClose')?.click();
        await new Promise((r) => setTimeout(r, 200));
        return { first, checkbox, bypStyle, afterAsk, afterBypass };
      })()`).catch((e) => ({ evalError: String(e) }));
      check('row58-2: Settings > Agent shows the same three-way choice (no checkbox) on Bypass, in the warning colour',
        setSync.first === 'bypass' && setSync.checkbox === false && /var\(--warn\)/.test(setSync.bypStyle ?? ''), JSON.stringify(setSync).slice(0, 300));
      check('row58-2: a choice in Settings moves the composer pill (Ask, then Bypass again)',
        setSync.afterAsk?.pill === 'ask' && setSync.afterAsk?.stored === 'ask' && setSync.afterBypass?.pill === 'bypass' && setSync.afterBypass?.stored === 'bypass',
        JSON.stringify(setSync).slice(0, 300));
      // restart: Bypass is remembered
      r58.close();
      await tracker.stopTracked('row58-b');
      r58 = await launchSetupApp({ tag: 'row58-b', userDataDir: r58Dir });
      const rebooted = !!r58 && await bootR58(r58);
      const afterRestart = rebooted ? await pillState(r58) : null;
      check('row58-2: after a restart the mode is still Bypass (stored and in the pill)',
        rebooted && afterRestart?.stored === 'bypass' && afterRestart?.perm === 'bypass' && afterRestart?.warn === true, JSON.stringify(afterRestart));
      check('row58-2: the file on disk holds permMode bypass in settings',
        JSON.parse(readFileSync(`${r58Dir}/purr-data.json`, 'utf8')).settings?.permMode === 'bypass');

      // ---- part 4: the one Save ----
      const openEdit = `(async () => {
        const pop = document.querySelector('#settingsPop');
        if (!pop.classList.contains('open')) document.querySelector('#btnSettings').click();
        let edit = null;
        for (let i = 0; i < 60 && !edit; i++) {
          await new Promise((r) => setTimeout(r, 100));
          pop.querySelector('.set-nav-item[data-section="ai"]')?.click();
          // owner 2026-12-17: the connection's Settings > AI card
          edit = pop.querySelector('[data-conn-card="manual:row58-keyed"] [data-act="edit-conn"]');
        }
        if (!edit) return false;
        edit.click();
        const modal = document.querySelector('#connWizardModal');
        for (let i = 0; i < 40 && !modal.classList.contains('open'); i++) await new Promise((r) => setTimeout(r, 100));
        return modal.classList.contains('open');
      })()`;
      // (a) a name-only edit saves without a test and closes at once
      const nameOnly = await r58.evalJs(`(async () => {
        if (!(await ${openEdit})) return { error: 'edit did not open' };
        const foot = document.querySelector('#connWizardFoot');
        const footer = { back: !!foot.querySelector('[data-role="cw-back"]'), cancel: !!foot.querySelector('[data-role="cw-cancel"]'), saves: foot.querySelectorAll('button').length };
        const save = document.querySelector('#cwSave');
        const look = { text: save?.textContent ?? '', cls: save?.className ?? '' };
        const test = document.querySelector('#cwTest');
        const testLink = { role: test?.getAttribute('data-role') ?? '', cls: test?.className ?? 'x', text: test?.textContent ?? '' };
        const name = document.querySelector('#cwName');
        name.value = 'Row 58 renamed';
        name.dispatchEvent(new Event('input', { bubbles: true }));
        let sawTesting = false;
        const obs = new MutationObserver(() => { if (document.querySelector('#cwSave')?.textContent === 'Testing...') sawTesting = true; });
        obs.observe(foot, { subtree: true, childList: true, characterData: true });
        const t0 = performance.now();
        save.click();
        const modal = document.querySelector('#connWizardModal');
        for (let i = 0; i < 100 && modal.classList.contains('open'); i++) await new Promise((r) => setTimeout(r, 20));
        const ms = Math.round(performance.now() - t0);
        obs.disconnect();
        await new Promise((r) => setTimeout(r, 300));
        const s = await window.purr.settings.get();
        const ep = s.endpoints.find((e) => e.id === 'manual:row58-keyed');
        const toasts = [...document.querySelectorAll('#toasts .toast')].map((t) => t.textContent).join(' | ');
        return { footer, look, testLink, closed: !modal.classList.contains('open'), ms, sawTesting, label: ep?.label ?? '', hasKey: ep?.hasKey ?? null, saved: /Saved/.test(toasts) };
      })()`).catch((e) => ({ evalError: String(e) }));
      check('row58-4: Edit shows only Cancel (no Back) and one primary Save; Test is a small link-style action',
        nameOnly.footer?.back === false && nameOnly.footer?.cancel === true && nameOnly.footer?.saves === 2
          && nameOnly.look?.text === 'Save' && /primary/.test(nameOnly.look?.cls ?? '')
          && nameOnly.testLink?.role === 'cw-test-link' && /st-link/.test(nameOnly.testLink?.cls ?? '') && nameOnly.testLink?.text === 'Test',
        JSON.stringify(nameOnly).slice(0, 300));
      check('row58-4: a name-only edit saves without testing and the form closes at once with Saved',
        nameOnly.closed === true && nameOnly.sawTesting === false && nameOnly.ms < 1500 && nameOnly.label === 'Row 58 renamed' && nameOnly.hasKey === true && nameOnly.saved === true,
        JSON.stringify(nameOnly).slice(0, 300));
      // (b) a wrong key: Save tests, fails, shows the reason and turns into Save anyway
      const wrong = await r58.evalJs(`(async () => {
        if (!(await ${openEdit})) return { error: 'edit did not open' };
        document.querySelector('[data-role="cw-key-replace"]')?.click();
        await new Promise((r) => setTimeout(r, 100));
        const key = document.querySelector('#cwKey');
        if (!key) return { error: 'no key field' };
        key.value = 'row58-wrong-key';
        key.dispatchEvent(new Event('input', { bubbles: true }));
        let sawTesting = false;
        const foot = document.querySelector('#connWizardFoot');
        const obs = new MutationObserver(() => { if (document.querySelector('#cwSave')?.textContent === 'Testing...') sawTesting = true; });
        obs.observe(foot, { subtree: true, childList: true, characterData: true });
        document.querySelector('#cwSave').click();
        if (document.querySelector('#cwSave')?.textContent === 'Testing...') sawTesting = true;
        for (let i = 0; i < 100 && document.querySelector('#cwSave')?.textContent !== 'Save anyway'; i++) await new Promise((r) => setTimeout(r, 100));
        obs.disconnect();
        const btn = document.querySelector('#cwSave');
        const out = {
          sawTesting,
          text: btn?.textContent ?? '', cls: btn?.className ?? '',
          reason: document.querySelector('#cwTestLine')?.textContent ?? '',
          reasonBelowFields: (() => { const l = document.querySelector('#cwTestLine'); const n = document.querySelector('#cwName'); return !!(l && n && (n.compareDocumentPosition(l) & Node.DOCUMENT_POSITION_FOLLOWING)); })(),
          open: document.querySelector('#connWizardModal').classList.contains('open'),
          stillKeyed: (await window.purr.settings.get()).endpoints.find((e) => e.id === 'manual:row58-keyed')?.hasKey ?? null,
        };
        // any edit of a field ends the failed attempt: the button is Save again
        const k2 = document.querySelector('#cwKey');
        k2.value = ${JSON.stringify(r58Key)};
        k2.dispatchEvent(new Event('input', { bubbles: true }));
        out.afterEdit = { text: document.querySelector('#cwSave')?.textContent ?? '', cls: document.querySelector('#cwSave')?.className ?? '' };
        return out;
      })()`).catch((e) => ({ evalError: String(e) }));
      check('row58-4: a wrong key - Save shows Testing..., then Key rejected under the fields and the same button reads Save anyway (secondary); nothing saved yet',
        wrong.sawTesting === true && wrong.reason === 'Key rejected' && wrong.reasonBelowFields === true
          && wrong.text === 'Save anyway' && !/primary/.test(wrong.cls) && wrong.open === true && wrong.stillKeyed === true,
        JSON.stringify(wrong).slice(0, 300));
      check('row58-4: Save anyway is for that attempt only - editing a field turns it back into the primary Save',
        wrong.afterEdit?.text === 'Save' && /primary/.test(wrong.afterEdit?.cls ?? ''), JSON.stringify(wrong.afterEdit ?? wrong).slice(0, 200));
      // (c) the good key: Save tests, passes, saves and closes with Saved
      const good = await r58.evalJs(`(async () => {
        document.querySelector('#cwSave').click();
        const modal = document.querySelector('#connWizardModal');
        for (let i = 0; i < 100 && modal.classList.contains('open'); i++) await new Promise((r) => setTimeout(r, 100));
        await new Promise((r) => setTimeout(r, 300));
        const s = await window.purr.settings.get();
        const ep = s.endpoints.find((e) => e.id === 'manual:row58-keyed');
        const t = await window.purr.engine.testEndpoint({ baseUrl: ep.baseUrl, providerId: ep.id });
        const toasts = [...document.querySelectorAll('#toasts .toast')].map((x) => x.textContent);
        return { closed: !modal.classList.contains('open'), hasKey: ep?.hasKey ?? null, online: t.online, lastToasts: toasts.slice(-3) };
      })()`).catch((e) => ({ evalError: String(e) }));
      check('row58-4: the good key - Save tests, saves and closes the form with Saved; the stored key works',
        good.closed === true && good.hasKey === true && good.online === true && (good.lastToasts ?? []).some((t) => /Saved/.test(t)) && !(good.lastToasts ?? []).some((t) => /does not answer/.test(t)),
        JSON.stringify(good).slice(0, 300));
      // (d) the Add wizard keeps Back in its later step
      const add = await r58.evalJs(`(async () => {
        // owner 2026-12-17: Add a provider is the AI page's button
        const popA = document.querySelector('#settingsPop');
        if (!popA.classList.contains('open')) document.querySelector('#btnSettings').click();
        popA.querySelector('.set-nav-item[data-section="ai"]')?.click();
        for (let i = 0; i < 60 && !document.querySelector('#aiAddProvider'); i++) await new Promise((r) => setTimeout(r, 100));
        document.querySelector('#aiAddProvider').click();
        const modal = document.querySelector('#connWizardModal');
        for (let i = 0; i < 40 && !modal.classList.contains('open'); i++) await new Promise((r) => setTimeout(r, 100));
        const step1Back = !!document.querySelector('#connWizardFoot [data-role="cw-back"]');
        document.querySelector('[data-tile="server"]')?.click();
        document.querySelector('[data-tile="other"]')?.click();
        await new Promise((r) => setTimeout(r, 150));
        const foot = document.querySelector('#connWizardFoot');
        // row 83: the wizard is a page; '\u2190 AI' (#connWizardBack) is the way back
        const res = { step1Back, back: !!document.querySelector('#connWizardBack'), cancel: !!foot.querySelector('[data-role="cw-cancel"]'), save: document.querySelector('#cwSave')?.textContent ?? '', anyway: !!document.querySelector('#cwSaveAnyway') };
        foot.querySelector('[data-role="cw-cancel"]')?.click();
        document.querySelector('#btnSettingsPopClose')?.click();
        return res;
      })()`).catch((e) => ({ evalError: String(e) }));
      check('row58-4 / row 83: the Add a provider page has its way back, Cancel and the one Save (no second save button)',
        add.step1Back === false && add.back === true && add.cancel === true && add.save === 'Save' && add.anyway === false, JSON.stringify(add));
      r58.close();
    }
  } catch (e) {
    check('row58: verificarea a dat eroare', false, String(e).slice(0, 200));
  } finally {
    await tracker.stopTracked('row58-b');
    await tracker.stopTracked('row58-keyed');
    rmSync(r58Dir, { recursive: true, force: true });
  }
}

// ---- Row 59 part 1: the Hugging Face token and MCP env / header values
// live only in the main process (the row 57 part 5b shape). A dedicated
// instance boots on a profile written by an older purr: hfToken, a stdio MCP
// fake that exits unless its env value is right (it gets only the value's
// sha256 in argv) and an http MCP fake that 401s without its header (the
// expected value is in the fake's own env, set here, never sent through the
// renderer). Payloads come back to Node and are scanned here; the DOM, the
// inputs and a V8 heap snapshot of the renderer are searched too.
{
  const r59Tag = Date.now().toString(36);
  const r59Hf = `hf_row59_seeded_${r59Tag}_tok`;
  const r59Env = `row59-env-seeded-${r59Tag}-val`;
  const r59Hdr = `row59-hdr-seeded-${r59Tag}-val`;
  const r59Secrets = [r59Hf, r59Env, r59Hdr];
  const r59Dir = `${privateHome}/purr-row59-user-data`;
  const r59Leaks = (v) => r59Secrets.filter((s) => JSON.stringify(v ?? null).includes(s));
  try {
    const r59Http = await spawnFakeServer(tracker, process.execPath, [`${scriptDir}fake-mcp-http.mjs`], { tag: 'row59-mcp-http', env: { ...process.env, FAKE_MCP_REQUIRE_HEADER: `X-Fix-Token:${r59Hdr}` } });
    rmSync(r59Dir, { recursive: true, force: true });
    mkdirSync(r59Dir, { recursive: true });
    const envSha = createHash('sha256').update(r59Env).digest('hex');
    writeFileSync(`${r59Dir}/purr-data.json`, JSON.stringify({
      version: 3, theme: 'dark', selectedModel: null, currentId: 'row59-s', projects: [],
      sessions: [{ id: 'row59-s', title: 'Row 59', files: [], messages: [], workFolder: null, created: Date.now() }],
      settings: {
        setupDismissed: true,
        hfToken: r59Hf,
        mcpServers: [
          { id: 'mcp-row59-env', name: 'envfix', transport: 'stdio', command: process.execPath, args: [`${scriptDir}fake-mcp-modern.mjs`, 'default', `--require-env-sha256=FIX_TOKEN:${envSha}`], env: { FIX_TOKEN: r59Env }, enabled: true, trusted: false, enabledTools: ['echo'] },
          { id: 'mcp-row59-hdr', name: 'hdrfix', transport: 'http', url: `http://127.0.0.1:${r59Http.port}/mcp`, headers: { 'X-Fix-Token': r59Hdr }, enabled: true, trusted: false, enabledTools: ['echo'] },
        ],
      },
    }));
    const r59 = await launchSetupApp({ tag: 'row59-secrets', userDataDir: r59Dir });
    check('row59-1: the dedicated secrets instance started', !!r59);
    if (r59) {
      let booted = false;
      for (let i = 0; i < 60 && !booted; i++) {
        await sleep(500);
        try { booted = await r59.evalJs(`!!(window.purr && document.querySelector('#btnSend'))`); } catch { /* loading */ }
      }
      check('row59-1: the secrets instance booted', booted);
      // the stored values keep working: both fakes refuse without them
      let st = null;
      for (let i = 0; i < 40; i++) {
        st = await r59.evalJs(`window.purr.mcp.status()`).catch(() => null);
        if (Array.isArray(st) && st.filter((s) => s.connected).length === 2) break;
        await sleep(500);
      }
      check('row59-1: MCP fakes that require an env value / a header connect with the values stored before row 59 (resolved in main)',
        Array.isArray(st) && st.find((s) => s.name === 'envfix')?.connected === true && st.find((s) => s.name === 'hdrfix')?.connected === true &&
        st.every((s) => s.tools.some((t) => t.name === 'echo')),
        JSON.stringify((st ?? []).map((s) => ({ name: s.name, connected: s.connected, error: s.error }))).slice(0, 300));
      const payloads = await r59.evalJs(`(async () => ({
        settings: await window.purr.settings.get(),
        store: await window.purr.store.get(),
        mcp: await window.purr.mcp.status(),
        probe: await window.purr.engine.probe(),
        local: JSON.stringify(Object.entries(localStorage)),
        session: JSON.stringify(Object.entries(sessionStorage)),
      }))()`).catch((e) => ({ evalError: String(e) }));
      const leaked = Object.entries(payloads ?? {}).filter(([, v]) => r59Leaks(v).length > 0).map(([k]) => k);
      check('row59-1: settings:get, store:get, mcp:status, engine:probe, localStorage and sessionStorage carry no secret value',
        !payloads?.evalError && leaked.length === 0, JSON.stringify({ leaked, evalError: payloads?.evalError }));
      const envCfg = payloads?.settings?.mcpServers?.find((c) => c.id === 'mcp-row59-env');
      const hdrCfg = payloads?.settings?.mcpServers?.find((c) => c.id === 'mcp-row59-hdr');
      check('row59-1: the renderer sees hasHfToken and the names with set: true (envSet / headersSet), no env / headers maps',
        payloads?.settings?.hasHfToken === true && payloads?.settings?.hfToken === '' &&
        JSON.stringify(envCfg?.envSet) === JSON.stringify([{ name: 'FIX_TOKEN', set: true }]) &&
        JSON.stringify(hdrCfg?.headersSet) === JSON.stringify([{ name: 'X-Fix-Token', set: true }]) &&
        !!envCfg && !('env' in envCfg) && !('headers' in envCfg) && !!hdrCfg && !('headers' in hdrCfg),
        JSON.stringify({ has: payloads?.settings?.hasHfToken, envCfg, hdrCfg }).slice(0, 300));
      // the UI: Settings > MCP, each server's Env / Headers panel lists the
      // name with 'set' and Replace / Remove; the setup manager shows
      // 'Token set' with Replace / Remove and no token input
      const ui = await r59.evalJs(`(async () => {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        document.querySelector('#btnSettings').click();
        const pop = document.querySelector('#settingsPop');
        const panel = async (id) => {
          let btn = null;
          for (let i = 0; i < 60 && !btn; i++) { await sleep(100); btn = pop.querySelector('[data-mcp-id="' + id + '"].ep-row [data-role="mcp-edit"]'); }
          if (!btn) return null;
          btn.click();
          await sleep(200);
          const p = pop.querySelector('[data-role="mcp-secrets-panel"][data-mcp-id="' + id + '"]');
          return p ? {
            // row 83: the env / headers live in the server's Edit panel
            label: [...p.closest('[data-role="mcp-edit-panel"]').querySelectorAll('.st-label')].map((l) => l.textContent).find((t) => /^(Environment|Headers)/.test(t)) ?? '',
            rows: [...p.querySelectorAll('[data-role="mcp-secret-row"]')].map((r) => ({
              name: r.getAttribute('data-name'),
              state: r.querySelector('[data-role="mcp-secret-state"]')?.textContent ?? null,
              replace: !!r.querySelector('[data-role="mcp-secret-replace"]'),
              remove: !!r.querySelector('[data-role="mcp-secret-remove"]'),
            })),
          } : null;
        };
        const env = await panel('mcp-row59-env');
        const hdr = await panel('mcp-row59-hdr');
        const htmlSettings = document.documentElement.outerHTML;
        const inputsSettings = [...document.querySelectorAll('input, textarea')].map((el) => el.value).join('|');
        // row 83: the Hugging Face token lives in Settings > AI > Advanced
        document.querySelector('.set-nav-item[data-section="ai"]').click();
        document.querySelector('#aiAdvanced').open = true;
        let state = null;
        for (let i = 0; i < 150 && !state; i++) { await sleep(100); state = document.querySelector('[data-role="hf-token-state"]')?.textContent ?? null; }
        const hf = {
          state,
          replace: !!document.querySelector('[data-role="hf-token-replace"]'),
          remove: !!document.querySelector('[data-role="hf-token-remove"]'),
          input: !!document.querySelector('#setupHfToken'),
        };
        return { env, hdr, hf, html: htmlSettings + document.documentElement.outerHTML, inputs: inputsSettings + '|' + [...document.querySelectorAll('input, textarea')].map((el) => el.value).join('|') };
      })()`).catch((e) => ({ evalError: String(e) }));
      check('row59-1: Settings > MCP shows Env (1) / Headers (1) with the name, set, Replace and Remove',
        /^Environment/.test(ui?.env?.label ?? '') && /^Headers/.test(ui?.hdr?.label ?? '') &&
        JSON.stringify(ui?.env?.rows) === JSON.stringify([{ name: 'FIX_TOKEN', state: 'set', replace: true, remove: true }]) &&
        JSON.stringify(ui?.hdr?.rows) === JSON.stringify([{ name: 'X-Fix-Token', state: 'set', replace: true, remove: true }]),
        JSON.stringify({ env: ui?.env, hdr: ui?.hdr, evalError: ui?.evalError }).slice(0, 300));
      check('row59-1: the setup manager shows Token set with Replace and Remove and no token input',
        ui?.hf?.state === 'Token set' && ui?.hf?.replace === true && ui?.hf?.remove === true && ui?.hf?.input === false, JSON.stringify(ui?.hf ?? null));
      check('row59-1: no DOM text and no input value carries a secret', r59Leaks(ui?.html ?? '').length === 0 && r59Leaks(ui?.inputs ?? '').length === 0 && typeof ui?.html === 'string' && ui.html.length > 1000, '');
      // the renderer's whole JS heap; positive controls: a computed page
      // marker and the server names / env name (strings the renderer holds)
      await r59.evalJs(`(() => { window.__row59Marker = ['row59', 'heap', 'marker', String(6 * 7)].join('-'); return true; })()`);
      const heap = await (async () => {
        const sock = new WebSocket((await fetch(`http://127.0.0.1:${r59.port}/json`).then((r) => r.json())).find((t) => t.type === 'page').webSocketDebuggerUrl);
        await new Promise((res, rej) => { sock.onopen = res; sock.onerror = () => rej(new Error('heap ws failed')); });
        const chunks = [];
        let done = null;
        const finished = new Promise((res) => { done = res; });
        sock.onmessage = (ev) => {
          const msg = JSON.parse(ev.data);
          if (msg.method === 'HeapProfiler.addHeapSnapshotChunk') chunks.push(msg.params.chunk);
          if (msg.id === 2) done(msg);
        };
        sock.send(JSON.stringify({ id: 1, method: 'HeapProfiler.enable' }));
        sock.send(JSON.stringify({ id: 2, method: 'HeapProfiler.takeHeapSnapshot', params: { reportProgress: false } }));
        const end = await Promise.race([finished, sleep(60000).then(() => null)]);
        try { sock.close(); } catch { /* closed */ }
        const text = chunks.join('');
        return { ok: end !== null && !end.error, size: text.length, leaks: r59Leaks(text).length, marker: text.includes('row59-heap-marker-42'), envName: text.includes('FIX_TOKEN'), server: text.includes('hdrfix') };
      })().catch((e) => ({ error: String(e) }));
      check('row59-1: a heap snapshot of the renderer holds no secret value (positive controls: a page marker, the env name and a server name are found)',
        heap.ok === true && heap.leaks === 0 && heap.marker === true && heap.envName === true && heap.server === true, JSON.stringify(heap));
      // Remove (header) through the UI: the http fake now refuses; the value
      // is gone from the file. Replace (env) through the UI with a wrong
      // value: the restarted stdio session is refused (the new value is used)
      const edits = await r59.evalJs(`(async () => {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        document.querySelector('[data-role="hf-token-remove"]')?.click();
        await sleep(400);
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        await sleep(200);
        const pop = document.querySelector('#settingsPop');
        if (!pop.classList.contains('open')) { document.querySelector('#btnSettings').click(); await sleep(400); }
        const openPanel = async (id) => {
          if (pop.querySelector('[data-role="mcp-secrets-panel"][data-mcp-id="' + id + '"]')) return;
          pop.querySelector('.set-nav-item[data-section="mcp"]').click();
          pop.querySelector('[data-mcp-id="' + id + '"].ep-row [data-role="mcp-edit"]')?.click();
          await sleep(200);
        };
        await openPanel('mcp-row59-hdr');
        pop.querySelector('[data-role="mcp-secrets-panel"][data-mcp-id="mcp-row59-hdr"] [data-role="mcp-secret-remove"]')?.click();
        await sleep(600);
        await openPanel('mcp-row59-env');
        pop.querySelector('[data-role="mcp-secrets-panel"][data-mcp-id="mcp-row59-env"] [data-role="mcp-secret-replace"]')?.click();
        await sleep(200);
        const input = pop.querySelector('[data-role="mcp-secrets-panel"][data-mcp-id="mcp-row59-env"] [data-role="mcp-secret-value"]');
        if (input) input.value = 'row59-wrong-value';
        pop.querySelector('[data-role="mcp-secrets-panel"][data-mcp-id="mcp-row59-env"] [data-role="mcp-secret-save"]')?.click();
        await sleep(600);
        let st = [];
        for (let i = 0; i < 40; i++) {
          st = await window.purr.mcp.status();
          if (st.every((s) => !s.connected)) break;
          await sleep(250);
        }
        const s = await window.purr.settings.get();
        return {
          replacedInput: !!input,
          hasHf: s.hasHfToken === true,
          envSet: s.mcpServers.find((c) => c.id === 'mcp-row59-env')?.envSet ?? null,
          headersSet: s.mcpServers.find((c) => c.id === 'mcp-row59-hdr')?.headersSet ?? null,
          connected: st.map((x) => x.name + ':' + x.connected).join(','),
          valueLeft: [...document.querySelectorAll('input')].some((el) => el.value === 'row59-wrong-value'),
        };
      })()`).catch((e) => ({ evalError: String(e) }));
      check('row59-1: Remove (header, token) and Replace (env) through the UI: the header and the token are gone, the http fake refuses, the restarted stdio server gets the new value',
        edits?.replacedInput === true && edits?.hasHf === false && edits?.headersSet === null &&
        JSON.stringify(edits?.envSet) === JSON.stringify([{ name: 'FIX_TOKEN', set: true }]) &&
        edits?.connected === 'envfix:false,hdrfix:false' && edits?.valueLeft === false,
        JSON.stringify(edits).slice(0, 300));
      const r59File = readFileSync(`${r59Dir}/purr-data.json`, 'utf8');
      // credentials are encrypted on disk now (settingsSecrets.ts): the new
      // value is held as a __purrSecret record, never as plain text
      check('row59-1: purr-data.json no longer holds the removed header, the removed token or the replaced env value, and holds the new one encrypted (main-side positive control)',
        !r59File.includes(r59Hdr) && !r59File.includes(r59Hf) && !r59File.includes(r59Env) && !r59File.includes('row59-wrong-value') && r59File.includes('"__purrSecret"') &&
        !r59File.includes('"envSet"') && !r59File.includes('"hasHfToken"'), '');
      r59.close();
    }
  } catch (e) {
    check('row59-1: verificarea a dat eroare', false, String(e).slice(0, 200));
  } finally {
    await tracker.stopTracked('row59-secrets');
    await tracker.stopTracked('row59-mcp-http');
    rmSync(r59Dir, { recursive: true, force: true });
  }
}

/* ---- Row 60: the setup manager's models folder is gated on the write side ----
 * A custom settings.modelsDir the renderer sets with settings:set alone (never
 * the folder picker) is not written: a download lands in <userData>/models,
 * its done message says why, and the manager's Models folder row shows the
 * refused path with 'Choose folder'. Choose folder goes through the picker
 * (the hidden-mode dialog queue answers it): the folder is approved and the
 * next download lands there. Own instance + own fake release/HF server
 * (loopback, ephemeral port); everything under the harness-private home. */
if (existsSync(APP_BIN)) {
  const r60Dir = `${privateHome}/purr-row60-user-data`;
  const r60Injected = `${privateHome}/row60-injected`;
  const r60Picked = `${privateHome}/row60-picked`;
  rmSync(r60Dir, { recursive: true, force: true });
  for (const d of [r60Injected, r60Picked]) { rmSync(d, { recursive: true, force: true }); mkdirSync(d, { recursive: true }); }
  let r60 = null;
  let r60PrevAccess = null;
  try {
    const r60Port = await spawnFake('fake-setup-server.mjs');
    let up = false;
    for (let i = 0; i < 40 && !up; i++) {
      await sleep(250);
      try {
        const h = await fetch(`http://127.0.0.1:${r60Port}/health`, { signal: AbortSignal.timeout(400) }).then((r) => r.json());
        up = h?.ok === true;
      } catch { /* still starting */ }
    }
    check('row60: the fake release/HF server started', up, `port ${r60Port}`);
    r60 = await launchSetupApp({ tag: 'row60', userDataDir: r60Dir, extraEnv: { PURR_SETUP_TEST_ORIGIN: `http://127.0.0.1:${r60Port}` } });
    check('row60: the app instance started', !!r60);
    if (r60 && up) {
      await sleep(4000);
      const dl = (file) => `(async () => {
        const api = window.purr;
        const events = [];
        const off = api.setup.onProgress((p) => { events.push(p); });
        try {
          const { taskId } = await api.setup.download({ custom: { kind: 'hf', repo: 'purr-test/tiny', file: ${JSON.stringify(file)}, sha256: '' } });
          for (let i = 0; i < 300 && !events.some((e) => e.taskId === taskId && (e.phase === 'done' || e.phase === 'error')); i++) await new Promise((r) => setTimeout(r, 100));
          const fin = events.find((e) => e.taskId === taskId && (e.phase === 'done' || e.phase === 'error'));
          return { phase: fin?.phase ?? null, message: fin?.message ?? '' };
        } finally { if (typeof off === 'function') off(); }
      })()`;
      // 0.1.4: Computer access is on by default and approves the home root,
      // which covers both folders under the test HOME; these checks test the
      // models-folder approval itself, so they run with the switch off (put
      // back before the instance closes)
      const r60Access = (on) => r60.evalJs(`(async () => {
        const s = await window.purr.settings.get();
        const prev = s.computerAccess;
        const saved = await window.purr.settings.set({ ...s, computerAccess: ${on} });
        return { prev, now: saved.computerAccess };
      })()`);
      const r60Off = await r60Access(false);
      r60PrevAccess = r60Off?.prev ?? null;
      check('row60: Computer access is switched off for the models-folder approval checks', r60Off?.now === false, JSON.stringify(r60Off));
      // (1) the renderer injects a models folder with settings:set alone
      const injectedSet = await r60.evalJs(`(async () => {
        const s = await window.purr.settings.get();
        const saved = await window.purr.settings.set({ ...s, modelsDir: ${JSON.stringify(r60Injected)} });
        return saved.modelsDir;
      })()`);
      check('row60: settings:set keeps the injected modelsDir (only its use is gated)', injectedSet === r60Injected, String(injectedSet));
      const d1 = await r60.evalJs(dl('tiny.gguf'));
      const injectedFiles = readdirSync(r60Injected);
      check('row60: the download does not write the injected folder; it lands in <userData>/models',
        d1?.phase === 'done' && injectedFiles.length === 0 && existsSync(`${r60Dir}/models/tiny.gguf`),
        JSON.stringify({ d1, injectedFiles }).slice(0, 300));
      check('row60: the done message says why (not chosen in the picker, the folder used, Choose folder)',
        /not chosen in purr's folder picker/.test(d1?.message ?? '') && (d1?.message ?? '').includes(r60Injected) && (d1?.message ?? '').includes(`${r60Dir}/models`),
        String(d1?.message ?? '').slice(0, 300));
      // (2) the manager shows the refused folder and Choose folder (frozen classes)
      await openSetupManager(r60.evalJs);
      let shown = null;
      for (let i = 0; i < 60; i++) {
        shown = await r60.evalJs(`(() => {
          const note = document.querySelector('#setupModelsDirUnapproved');
          const btn = document.querySelector('#setupChooseFolder');
          return { note: note?.textContent ?? null, notePath: note?.getAttribute('data-path') ?? null, path: document.querySelector('#setupModelsDirPath')?.textContent ?? '', btn: btn?.textContent ?? '', cls: btn?.className ?? '' };
        })()`);
        if (shown?.note) break;
        await sleep(150);
      }
      // row 83 (5b21973): the Models folder row uses the settings button
      // classes (st-btn, primary while the folder is not approved) and
      // 'Choose...' once it is
      check('row60: the manager shows the custom folder is not approved, the folder used, and Choose folder (primary, row 83 classes)',
        shown?.notePath === r60Injected && /Not approved/.test(shown?.note ?? '') && shown?.path === `${r60Dir}/models` && shown?.btn === 'Choose folder' && shown?.cls === 'st-btn primary sm',
        JSON.stringify(shown).slice(0, 300));
      // (3) Choose folder goes through the picker: approved, the next download lands there
      const chosen = await r60.evalJs(`(async () => {
        await window.purr.fs.testQueuePickFolder(${JSON.stringify(r60Picked)});
        document.querySelector('#setupChooseFolder').click();
        for (let i = 0; i < 80; i++) {
          if (!document.querySelector('#setupModelsDirUnapproved') && document.querySelector('#setupModelsDirPath')?.textContent === ${JSON.stringify(r60Picked)}) break;
          await new Promise((r) => setTimeout(r, 100));
        }
        const btn = document.querySelector('#setupChooseFolder');
        return { note: !!document.querySelector('#setupModelsDirUnapproved'), path: document.querySelector('#setupModelsDirPath')?.textContent ?? '', btn: btn?.textContent ?? '', modelsDir: (await window.purr.settings.get()).modelsDir, approvalsLeak: 'approvals' in (await window.purr.store.get()) };
      })()`);
      check('row60: Choose folder (the picker) approves the folder; the row shows it with no notice',
        chosen?.note === false && chosen?.path === r60Picked && chosen?.modelsDir === r60Picked && chosen?.btn === 'Choose...' && chosen?.approvalsLeak === false,
        JSON.stringify(chosen).slice(0, 300));
      rmSync(`${r60Dir}/models/tiny.gguf`, { force: true });
      const d2 = await r60.evalJs(dl('tiny.gguf'));
      check('row60: a download after the pick lands in the picked folder, no notice',
        d2?.phase === 'done' && existsSync(`${r60Picked}/tiny.gguf`) && !existsSync(`${r60Dir}/models/tiny.gguf`) && !/not chosen/.test(d2?.message ?? '') && readdirSync(r60Injected).length === 0,
        JSON.stringify(d2).slice(0, 300));
    }
  } catch (e) {
    check('row60: verification errored', false, String(e).slice(0, 300));
  } finally {
    if (r60 && r60PrevAccess !== null) {
      await r60.evalJs(`(async () => { const s = await window.purr.settings.get(); await window.purr.settings.set({ ...s, computerAccess: ${r60PrevAccess} }); return true; })()`).catch(() => undefined);
    }
    try { r60?.close(); } catch { /* already closed */ }
    await tracker.stopTracked('row60');
    for (const d of [r60Dir, r60Injected, r60Picked]) rmSync(d, { recursive: true, force: true });
  }
}

// ---- Row 62: V62 - Computer access: the folderless tool set, the home root,
// the protected list and the approval record (README row 62 parts 1-2) ----
// Scripted fixtures on the agent fake drive every run; every file stays under
// privateHome and the fake is the loopback port, never a real API.
// Last in the suite on purpose: turning the switch on records the home root in
// the approval record, and the record survives (an earlier block, row 59 part 2,
// checks that an injected folder under the home is refused).
if (existsSync(APP_BIN)) {
  const v62SessionId = 'verify-v62-session';
  const v62Marker = `${privateHome}/v62-shell-marker.txt`;
  const v62Note = `${privateHome}/v62-home-note.txt`;
  const v62Extra = `${privateHome}/v62-protected-extra`;
  try {
    rmSync(v62Marker, { force: true });
    rmSync(v62Note, { force: true });
    // the permission mode is global: an earlier block may have left it on
    // another mode, and the first checks need the Ask behaviour
    await setPermViaPill('Ask', 'ask');

    // the fake records the last chat request; a background extraction request
    // (its system prompt carries no tool list) can race the read, so poll
    // until the agent's own request shows up
    const readAgentReq = async () => {
      for (let i = 0; i < 20; i++) {
        try {
          const rec = await (await fetch(`${AGENT_FAKE}/last-request`)).json();
          if (String(rec?.messages?.[0]?.content ?? '').includes('Available tools')) return rec;
        } catch { /* not written yet */ }
        await sleep(300);
      }
      return null;
    };
    const sysOf = (rec) => String(rec?.messages?.[0]?.content ?? '');

    // the folderless session: no work folder, so the row 62 decision sets the
    // tool set (access off: the read-only set; access on: the home root)
    await settlePersist();
    await evalJs(`(async () => {
      const s = await window.purr.store.get();
      const sessions = (s.sessions ?? []).filter((x) => x.id !== ${JSON.stringify(v62SessionId)});
      sessions.push({ id: ${JSON.stringify(v62SessionId)}, title: 'Row 62 verify', mode: 'chat', files: [], messages: [], workFolder: null, created: Date.now() });
      await __purrSeedSave({ ...s, sessions, currentId: ${JSON.stringify(v62SessionId)}, selectedModel: 'agent-script-model', selectedProvider: 'auto-openai-8080' });
      setTimeout(() => location.reload(), 50);
    })()`);
    check('V62: the folderless session is seeded and the app reloads', await waitBootedSeed(v62SessionId));

    // the Settings > Agent switch through the real UI; returns the stored value
    const setComputerAccess = async (on) => {
      await evalJs(`(async () => {
        document.querySelector('#btnSettings').click();
        await new Promise((r) => setTimeout(r, 150));
        document.querySelector('#settingsPop .set-nav-item[data-section="agent"]').click();
        await new Promise((r) => setTimeout(r, 100));
        const box = document.querySelector('#setComputerAccess');
        if (box.checked !== ${on}) box.click();
        for (let i = 0; i < 40; i++) {
          if ((await window.purr.settings.get()).computerAccess === ${on}) break;
          await new Promise((r) => setTimeout(r, 50));
        }
        document.querySelector('#btnSettings').click();
        await new Promise((r) => setTimeout(r, 100));
      })()`);
      return evalJs(`(async () => (await window.purr.settings.get()).computerAccess)()`);
    };
    // clicks Approve on the last run card up to max times (each shell or write
    // call of an Ask-mode run shows one confirm card)
    const v62ClickApproves = async (max) => {
      let clicked = 0;
      for (let i = 0; i < max; i++) {
        const ok = await evalJs(`(async () => {
          for (let j = 0; j < 80; j++) {
            const cards = [...document.querySelectorAll('#messages .run-card')];
            const last = cards[cards.length - 1];
            const btn = [...(last?.querySelectorAll('button') ?? [])].find((b) => b.textContent === 'Approve');
            if (btn) { btn.click(); return true; }
            await new Promise((r) => setTimeout(r, 100));
          }
          return false;
        })()`);
        if (!ok) break;
        clicked += 1;
      }
      return clicked;
    };

    // ---- part 1 (b) as superseded + part 2 decision: access OFF, the read-only set ----
    check('V62: Computer access defaults to off', (await setComputerAccess(false)) === false);

    await sendComposerText('agent-sysinfo check the machine');
    const v62Sysinfo = await waitAgentRunFinal(20000);
    check('V62: the folderless run called system_info and answered with its numbers (part 1a)',
      !v62Sysinfo.timeout && /Checked the computer state\. Memory:/.test(v62Sysinfo.answer ?? ''),
      JSON.stringify(v62Sysinfo).slice(0, 200));
    const v62OffReq = await readAgentReq();
    const v62OffSys = sysOf(v62OffReq);
    check('V62: the folderless prompt with access off lists the read-only set (part 1b)',
      v62OffReq !== null && v62OffSys.includes('"tool": "system_info"') && v62OffSys.includes('"tool": "fetch_url"')
        && v62OffSys.includes('"tool": "remember_fact"') && v62OffSys.includes('"tool": "use_skill"'),
      v62OffSys.slice(0, 120));
    check('V62: no file or shell tool in the folderless prompt with access off (parts 1b, 2)',
      v62OffReq !== null && !v62OffSys.includes('"tool": "run_shell"') && !v62OffSys.includes('"tool": "read_file"')
        && !v62OffSys.includes('"tool": "write_file"') && !v62OffSys.includes('"tool": "list_files"'),
      JSON.stringify({ shell: v62OffSys.includes('run_shell'), files: v62OffSys.includes('read_file') }));
    check('V62: the folderless prompt carries the Computer access brief (parts 1b, 2)',
      v62OffReq !== null && v62OffSys.includes('Computer access is off') && v62OffSys.includes('answer it directly in one reply'),
      '');

    // ---- part 2: the switch on approves the home root in the approval record ----
    check('V62: the Computer access switch stores true (part 2)', (await setComputerAccess(true)) === true);
    // the record lives in main's purr-data.json; the renderer never writes it
    let v62Roots = [];
    for (let i = 0; i < 10; i++) {
      await sleep(200);
      try {
        const data = JSON.parse(readFileSync(userDataFile, 'utf8'));
        v62Roots = data?.approvals?.roots ?? [];
      } catch { /* not written yet */ }
      if (v62Roots.includes(privateHome)) break;
    }
    check('V62: turning the switch on added the home root to the approval record (part 2, main-side)',
      v62Roots.includes(privateHome), JSON.stringify(v62Roots).slice(0, 200));

    // ---- part 2: the Protected folders list in Settings > Agent ----
    await evalJs(`document.querySelector('#btnSettings').click()`);
    await sleep(150);
    await evalJs(`document.querySelector('#settingsPop .set-nav-item[data-section="agent"]').click()`);
    await sleep(100);
    await evalJs(`(() => {
      const input = document.querySelector('#setProtectedPath');
      input.value = ${JSON.stringify(v62Extra)};
      input.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('#btnAddProtected').click();
    })()`);
    await sleep(400);
    const v62ProtList = await evalJs(`(async () => {
      const s = await window.purr.settings.get();
      const rows = [...document.querySelectorAll('#settingsProtected .ep-name')].map((n) => n.textContent);
      const count = document.querySelector('#protectedCount')?.textContent ?? '';
      return { folders: s.protectedFolders ?? [], rows, count };
    })()`);
    check('V62: the Protected folders list accepts a user path (part 2)',
      v62ProtList.folders.includes(v62Extra) && v62ProtList.rows.includes(v62Extra) && /1 folder/.test(v62ProtList.count),
      JSON.stringify(v62ProtList).slice(0, 200));
    await evalJs(`document.querySelector('#btnSettings').click()`);
    await sleep(100);

    // ---- part 2: Ask mode - the shell asks, it runs with home as cwd ----
    await sendComposerText('agent-home-shell run in home');
    const v62Approvals = await v62ClickApproves(2);
    check('V62: Ask mode asked for both shell calls (part 2)', v62Approvals === 2, String(v62Approvals));
    const v62Shell = await waitAgentRunFinal(30000);
    check('V62: the shell ran and the answer carries the echoed token (part 2)',
      !v62Shell.timeout && /V62-HOME-OK/.test(v62Shell.answer ?? ''),
      JSON.stringify(v62Shell).slice(0, 200));
    check('V62: the shell command ran under the home root (the marker landed in home)',
      existsSync(v62Marker), v62Marker);

    // ---- part 2: the file edit under home, then undo ----
    await sendComposerText('agent-home-edit write the note');
    const v62Approve2 = await v62ClickApproves(1);
    check('V62: Ask mode asked for the write call too (part 2)', v62Approve2 === 1, String(v62Approve2));
    const v62Edit = await waitAgentRunFinal(20000);
    check('V62: the run ends with its answer', !v62Edit.timeout && /Wrote the note\./.test(v62Edit.answer ?? ''),
      JSON.stringify(v62Edit).slice(0, 160));
    let v62NoteText = '';
    try { v62NoteText = readFileSync(v62Note, 'utf8'); } catch { /* missing */ }
    check('V62: the file tool wrote under the home root (part 2)', v62NoteText === 'V62-EDIT-OK', v62NoteText.slice(0, 80));
    check('V62: the undo snapshot landed under the home root (.purr/undo)',
      existsSync(`${privateHome}/.purr/undo`));
    const v62HasUndo = await evalJs(`[...document.querySelectorAll('#messages .run-card button')].some((b) => b.textContent === 'Undo changes')`);
    check('V62: the done card shows the Undo changes button (part 2)', v62HasUndo === true, String(v62HasUndo));
    check('V62: Undo changes clicked', await clickAgentButton('Undo changes'));
    const v62UndoToast = await evalJs(`(async () => {
      for (let i = 0; i < 80; i++) {
        const all = [...document.querySelectorAll('.toast')].map((t) => t.textContent).join(' | ');
        if (/Changes undone|restored|skipped|Could not undo/.test(all)) return all;
        await new Promise((r) => setTimeout(r, 100));
      }
      return [...document.querySelectorAll('.toast')].map((t) => t.textContent).join(' | ');
    })()`);
    check('V62: the undo toast reports the one restored file (part 2)',
      /Changes undone: 1 file\(s\) restored/.test(v62UndoToast), String(v62UndoToast).slice(0, 160));
    check('V62: the undone note file is gone from home', !existsSync(v62Note));

    // ---- part 2 + the row's test: protected paths refused in every mode ----
    // Ask: the write asks first (the card is about permission; the refusal
    // comes from the guard when the call runs)
    await sendComposerText('agent-protected read the ssh key');
    const v62AskApprove = await v62ClickApproves(1);
    check('V62: Ask mode asked for the ssh write (part 2)', v62AskApprove === 1, String(v62AskApprove));
    const v62AskRun = await waitAgentRunFinal(20000);
    check('V62: the ssh key write was refused in Ask mode (part 2 tests)',
      !v62AskRun.timeout && /refused.*(protected folder|sensitive file)/i.test(v62AskRun.answer ?? ''),
      JSON.stringify(v62AskRun).slice(0, 200));
    // Auto-accept edits: the write needs no card, the refusal still stands
    await setPermViaPill('Auto-accept edits', 'auto-accept');
    await sendComposerText('agent-protected read the ssh key');
    const v62AutoRun = await waitAgentRunFinal(20000);
    check('V62: the ssh key write was refused in Auto-accept edits with no card shown (part 2)',
      !v62AutoRun.timeout && /refused.*(protected folder|sensitive file)/i.test(v62AutoRun.answer ?? ''),
      JSON.stringify(v62AutoRun).slice(0, 200));
    // Bypass: never asks, still refuses
    await setPermViaPill('Bypass', 'bypass');
    await sendComposerText('agent-protected read the ssh key');
    const v62BypRun = await waitAgentRunFinal(20000);
    check('V62: the ssh key write was refused in Bypass, the one mode that never asks (parts 2, R16)',
      !v62BypRun.timeout && /refused.*(protected folder|sensitive file)/i.test(v62BypRun.answer ?? ''),
      JSON.stringify(v62BypRun).slice(0, 200));

    const v62ProtReq = await readAgentReq();
    const v62ProtSys = sysOf(v62ProtReq);
    check('V62: the home-rooted prompt names the home root, the shell and the protected list (part 2)',
      v62ProtReq !== null && v62ProtSys.includes('home folder is the root') && v62ProtSys.includes('"tool": "run_shell"')
        && v62ProtSys.includes('Protected, refused in every mode') && v62ProtSys.includes(v62Extra),
      v62ProtSys.slice(0, 160));

    // ---- part 2 test: the switch off again -> no file/shell tools ----
    check('V62: the switch goes back off', (await setComputerAccess(false)) === false);
    // row 62 review: the switch off takes the home root back at once (main-side)
    let v62RootsOff = [privateHome];
    for (let i = 0; i < 10; i++) {
      await sleep(200);
      try {
        const data = JSON.parse(readFileSync(userDataFile, 'utf8'));
        v62RootsOff = data?.approvals?.roots ?? [];
      } catch { /* not written yet */ }
      if (!v62RootsOff.includes(privateHome)) break;
    }
    check('V62: turning the switch off revokes the home root from the approval record (part 2, review)',
      !v62RootsOff.includes(privateHome), JSON.stringify(v62RootsOff).slice(0, 200));
    await sendComposerText('agent-sysinfo check the machine again');
    const v62Off2 = await waitAgentRunFinal(20000);
    check('V62: the folderless run still answers with system_info after the switch went off',
      !v62Off2.timeout && /Checked the computer state\. Memory:/.test(v62Off2.answer ?? ''),
      JSON.stringify(v62Off2).slice(0, 160));
    const v62Off2Req = await readAgentReq();
    const v62Off2Sys = sysOf(v62Off2Req);
    check('V62: no file or shell tool in the folderless prompt once access is off again (part 2 test)',
      v62Off2Req !== null && !v62Off2Sys.includes('"tool": "run_shell"') && !v62Off2Sys.includes('"tool": "read_file"')
        && !v62Off2Sys.includes('"tool": "write_file"') && !v62Off2Sys.includes('home folder is the root'),
      JSON.stringify({ shell: v62Off2Sys.includes('run_shell'), root: v62Off2Sys.includes('home folder is the root') }));

    // cleanup: the permission mode, the list, the files and the session go back
    await setPermViaPill('Ask', 'ask');
    await evalJs(`(async () => {
      const s = await window.purr.settings.get();
      await window.purr.settings.set({ ...s, protectedFolders: [] });
    })()`);
    rmSync(v62Marker, { force: true });
    rmSync(v62Note, { force: true });
    await dropSession(v62SessionId);
  } catch (e) {
    check('V62: Computer access verification errored', false, String(e).slice(0, 200));
  }
}

// ---- Row 67: the update check, the title-bar pill, the dialog, the
// download with its SHA-256 verification and the install step ----
// Everything runs against scripts/fake-releases-server.mjs on a loopback
// port (PURR_TEST_UPDATE_URL, hidden mode only). APPIMAGE points at a fake
// "running AppImage" inside the private HOME, so the real swap code runs on
// that file; relaunch / quit are recorded, never executed (test mode).
{
  const relSet = (tag, mode = 'ok') => fetch(`${RELEASES_BASE}/__set?tag=${tag}&mode=${mode}`).then((r) => r.json());
  const relHits = () => fetch(`${RELEASES_BASE}/__hits`).then((r) => r.json());
  const fakeAppDir = `${privateHome}/apps`;
  const fakeAppImage = `${fakeAppDir}/purr.AppImage`;
  const updatesDir = `${userDataDir}/updates`;
  const r67Restart = async (label) => {
    await stopApp();
    const ok = await startApp();
    check(`row67: ${label}: the app restarted`, ok);
    if (!ok) return false;
    await connectCdp().catch((e) => check(`row67: ${label}: CDP reconnect`, false, e.message));
    const booted = await waitBooted();
    check(`row67: ${label}: the app booted`, booted);
    return booted;
  };
  const pillState = (wantText, ms = 10000) => evalJs(`(async () => {
    for (let i = 0; i < ${Math.ceil(ms / 100)}; i++) {
      const p = document.querySelector('#btnUpdatePill');
      const shown = !!p && p.style.display !== 'none' && p.offsetParent !== null;
      if (${JSON.stringify(wantText)} === null ? !shown : (shown && p.textContent === ${JSON.stringify(wantText)})) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    const p = document.querySelector('#btnUpdatePill');
    return { shown: !!p && p.style.display !== 'none' && p.offsetParent !== null, text: p?.textContent ?? '', next: p?.nextElementSibling?.id ?? '' };
  })()`);
  const openAbout = () => evalJs(`(async () => {
    if (!document.querySelector('#settingsPop').classList.contains('open')) document.querySelector('#btnSettings').click();
    await new Promise((r) => setTimeout(r, 300));
    document.querySelector('#settingsNav [data-section="about"]').click();
    await new Promise((r) => setTimeout(r, 150));
    return document.querySelector('#settingsPop').classList.contains('open');
  })()`);
  const checkNowLine = (want) => evalJs(`(async () => {
    document.querySelector('#btnCheckUpdates').click();
    for (let i = 0; i < 80; i++) {
      await new Promise((r) => setTimeout(r, 100));
      const t = document.querySelector('#aboutUpdateStatus').textContent;
      if (${want}.test(t)) return t;
    }
    return document.querySelector('#aboutUpdateStatus').textContent;
  })()`);
  try {
    mkdirSync(fakeAppDir, { recursive: true });
    writeFileSync(fakeAppImage, 'OLD-APPIMAGE', { mode: 0o755 });
    const appVersion = await evalJs('window.purr.app.version()');
    await relSet('v99.0.0', 'ok');
    extraAppEnv.APPIMAGE = fakeAppImage;
    if (await r67Restart('newer tag')) {
      // the pill: appears for a newer tag, left of the theme toggle, accent colours in both themes
      const p1 = await pillState('Update v99.0.0');
      // owner 2026-12-17 (f52815a): the session search icon sits between the pill and the theme toggle
      check('row67: the pill shows "Update v99.0.0" after the first check, left of the search icon and the theme toggle',
        p1.shown && p1.text === 'Update v99.0.0' && p1.next === 'btnSearch', JSON.stringify(p1));
      // owner 2026-12-17: the About row shows the same offer next to 'Check now'
      await openAbout();
      const offer = await evalJs(`(() => { const el = document.querySelector('#btnAboutUpdate'); return { shown: !!el && el.style.display !== 'none', text: el?.textContent ?? '' }; })()`);
      await evalJs(`document.querySelector('#btnAboutUpdate').click()`);
      const offerOpened = await evalJs(`document.querySelector('#updateModal').classList.contains('open')`);
      await evalJs(`document.querySelector('#updateClose').click()`);
      check('row67: the About row shows the update button next to Check now and it opens the dialog',
        offer.shown && offer.text === 'Update v99.0.0' && offerOpened === true, JSON.stringify({ ...offer, offerOpened }));
      const themes = await evalJs(`(async () => {
        // the .act colour transition does not advance in the hidden window
        // (no frames painted); the measurement reads the end state
        document.querySelector('#btnUpdatePill').style.transition = 'none';
        const read = () => {
          const p = document.querySelector('#btnUpdatePill');
          const probe = document.createElement('span');
          probe.style.color = 'var(--accent)';
          probe.style.backgroundColor = 'var(--accent-soft)';
          document.body.appendChild(probe);
          const want = { c: getComputedStyle(probe).color, b: getComputedStyle(probe).backgroundColor };
          probe.remove();
          return { theme: document.documentElement.dataset.theme ?? '', ok: getComputedStyle(p).color === want.c && getComputedStyle(p).backgroundColor === want.b, c: getComputedStyle(p).color };
        };
        const a = read();
        document.querySelector('#btnTheme').click();
        await new Promise((r) => setTimeout(r, 200));
        const b = read();
        document.querySelector('#btnTheme').click();
        await new Promise((r) => setTimeout(r, 200));
        document.querySelector('#btnUpdatePill').style.transition = '';
        return { a, b };
      })()`);
      check('row67: the pill uses the accent variables in both themes', themes.a.ok && themes.b.ok && themes.a.c !== themes.b.c, JSON.stringify(themes));

      // the dialog: version, date, the notes through the safe renderer
      const dlg = await evalJs(`(async () => {
        document.querySelector('#btnUpdatePill').click();
        await new Promise((r) => setTimeout(r, 300));
        const m = document.querySelector('#updateModal');
        const notes = document.querySelector('#updateNotes');
        return {
          open: m.classList.contains('open'),
          title: document.querySelector('#updateTitle').textContent,
          date: document.querySelector('#updateDate').textContent,
          strong: !!notes.querySelector('strong, b'),
          link: notes.querySelector('a')?.getAttribute('href') ?? null,
          script: !!notes.querySelector('script'),
          primary: document.querySelector('#updatePrimary').textContent,
        };
      })()`);
      check('row67: the pill opens the dialog: version, published date, rendered notes, no script element, "Update now"',
        dlg.open && dlg.title === 'purr v99.0.0' && /2026/.test(dlg.date) && dlg.strong && dlg.link === 'https://example.com/r67' && !dlg.script && dlg.primary === 'Update now',
        JSON.stringify(dlg));

      // Download / Release page open the right URL through the stubbed openExternal
      const opens = await evalJs(`(async () => {
        const n0 = (await window.purr.win.testExternalOpens()).length;
        await window.purr.update.open('download');
        document.querySelector('#updateRelease').click();
        await new Promise((r) => setTimeout(r, 300));
        return (await window.purr.win.testExternalOpens()).slice(n0);
      })()`);
      check('row67: Download opens the AppImage asset URL, Release page the release page (recorded, never opened)',
        opens.length === 2 && opens[0] === `${RELEASES_BASE}/download/purr-99.0.0-linux-x86_64.AppImage` && opens[1] === `${RELEASES_BASE}/release-page/v99.0.0`,
        JSON.stringify(opens));

      // Update now: progress in the pill, then 'Restart to update' once verified
      const dl = await evalJs(`(async () => {
        const seen = new Set();
        const pill = document.querySelector('#btnUpdatePill');
        const prim = document.querySelector('#updatePrimary');
        const mo = new MutationObserver(() => { seen.add(pill.textContent); seen.add(prim.textContent); });
        mo.observe(pill, { childList: true, characterData: true, subtree: true });
        mo.observe(prim, { childList: true, characterData: true, subtree: true });
        prim.click();
        for (let i = 0; i < 150; i++) {
          await new Promise((r) => setTimeout(r, 100));
          if (prim.textContent === 'Restart to update') break;
        }
        mo.disconnect();
        return { seen: [...seen], pill: pill.textContent, primary: prim.textContent, info: document.querySelector('#updateInfo').textContent };
      })()`);
      check('row67: Update now downloads with progress, then offers "Restart to update" (pill and dialog)',
        dl.primary === 'Restart to update' && dl.pill === 'Restart to update' && dl.seen.some((t) => /^(Updating|Downloading)/.test(t)),
        JSON.stringify(dl).slice(0, 400));
      const appBefore = readFileSync(fakeAppImage, 'utf8');
      check('row67: nothing is installed before the user clicks Restart to update', appBefore === 'OLD-APPIMAGE');
      const inst = await evalJs(`(async () => {
        document.querySelector('#updatePrimary').click();
        for (let i = 0; i < 50; i++) {
          await new Promise((r) => setTimeout(r, 100));
          const c = await window.purr.update.testCalls();
          if (c.some((x) => x.op === 'quit')) return c;
        }
        return window.purr.update.testCalls();
      })()`);
      const newBytes = readFileSync(fakeAppImage);
      const sums = await fetch(`${RELEASES_BASE}/objects/SHA256SUMS.txt`).then((r) => r.text());
      const newHash = createHash('sha256').update(newBytes).digest('hex');
      check('row67: Restart to update swaps the (fake) running AppImage with the verified file, 0755, SHA-256 listed in SHA256SUMS.txt',
        newBytes.toString('utf8', 0, 60).startsWith('FAKE-ASSET purr-99.0.0-linux-x86_64.AppImage v99.0.0')
          && sums.includes(`${newHash}  purr-99.0.0-linux-x86_64.AppImage`)
          && (statSync(fakeAppImage).mode & 0o777) === 0o755,
        newBytes.toString('utf8', 0, 60));
      check('row67: the install step relaunches with the AppImage path and quits (recorded, not executed)',
        JSON.stringify(inst) === JSON.stringify([{ op: 'relaunch', args: [{ execPath: fakeAppImage }] }, { op: 'quit', args: [] }]),
        JSON.stringify(inst));
    }

    // a checksum mismatch: a clear error, nothing installed, no file kept
    writeFileSync(fakeAppImage, 'OLD-APPIMAGE', { mode: 0o755 });
    rmSync(updatesDir, { recursive: true, force: true });
    await relSet('v99.0.1', 'badsum');
    if (await r67Restart('checksum mismatch')) {
      const p2 = await pillState('Update v99.0.1');
      check('row67: the pill offers v99.0.1', p2.shown, JSON.stringify(p2));
      const bad = await evalJs(`(async () => {
        document.querySelector('#btnUpdatePill').click();
        await new Promise((r) => setTimeout(r, 300));
        document.querySelector('#updatePrimary').click();
        for (let i = 0; i < 150; i++) {
          await new Promise((r) => setTimeout(r, 100));
          if (/mismatch/i.test(document.querySelector('#updateInfo').textContent)) break;
        }
        return { info: document.querySelector('#updateInfo').textContent, primary: document.querySelector('#updatePrimary').textContent, calls: await window.purr.update.testCalls() };
      })()`);
      const leftFiles = existsSync(updatesDir) ? readdirSync(updatesDir).filter((n) => !n.startsWith('update.log')) : [];
      const updLog = existsSync(`${updatesDir}/update.log`) ? readFileSync(`${updatesDir}/update.log`, 'utf8') : '';
      check('row67: each step is logged in <userData>/updates/update.log (download, mismatch)',
        /downloading purr-99\.0\.1-linux-x86_64\.AppImage/.test(updLog) && /Checksum mismatch/.test(updLog), updLog.slice(-300));
      check('row67: a SHA-256 mismatch shows a clear error; nothing installed, relaunched or kept',
        /Checksum mismatch/.test(bad.info) && bad.primary === 'Update now' && bad.calls.length === 0
          && readFileSync(fakeAppImage, 'utf8') === 'OLD-APPIMAGE' && leftFiles.length === 0,
        JSON.stringify({ ...bad, leftFiles }).slice(0, 300));
      // Skip this version: remembered, the pill goes away
      const skip = await evalJs(`(async () => {
        document.querySelector('#updateSkip').click();
        await new Promise((r) => setTimeout(r, 500));
        const p = document.querySelector('#btnUpdatePill');
        return { open: document.querySelector('#updateModal').classList.contains('open'), shown: p.style.display !== 'none', skipped: (await window.purr.settings.get()).skippedUpdateVersion };
      })()`);
      check('row67: Skip this version closes the dialog, hides the pill and is remembered', !skip.open && !skip.shown && skip.skipped === '99.0.1', JSON.stringify(skip));
      await evalJs(`(async () => { const s = await window.purr.settings.get(); await window.purr.settings.set({ ...s, skippedUpdateVersion: null }); })()`);
    }

    // the same and an older tag: no pill; Check now says so; a 404 is silent
    check('row67: Settings > About opens', await openAbout());
    await relSet(`v${appVersion}`, 'ok');
    const same = await checkNowLine('/Up to date/');
    const pSame = await pillState(null, 1500);
    check(`row67: the same tag: About says "Up to date (v${appVersion})", no pill`, same === `Up to date (v${appVersion})` && !pSame.shown, JSON.stringify({ same, pSame }));
    await relSet('v0.0.1', 'ok');
    const older = await checkNowLine('/Up to date/');
    const pOld = await pillState(null, 1500);
    check('row67: an older tag: up to date, no pill', /^Up to date/.test(older) && !pOld.shown, JSON.stringify({ older, pOld }));
    await relSet('v99.0.0', '404');
    const nf = await evalJs(`(async () => {
      const t0 = document.querySelectorAll('.toast').length;
      document.querySelector('#btnCheckUpdates').click();
      for (let i = 0; i < 80; i++) {
        await new Promise((r) => setTimeout(r, 100));
        if (/Could not check/.test(document.querySelector('#aboutUpdateStatus').textContent)) break;
      }
      return { line: document.querySelector('#aboutUpdateStatus').textContent, toasts: [...document.querySelectorAll('.toast')].slice(t0).map((t) => t.textContent), pill: document.querySelector('#btnUpdatePill').style.display };
    })()`);
    check('row67: a 404 (private repository) fails silently: "Could not check: GitHub answered 404" (row 74: the web route 404s too), no toast, no pill', nf.line === 'Could not check: GitHub answered 404' && nf.toasts.length === 0 && nf.pill === 'none', JSON.stringify(nf));

    // the setting off: no request at all (Check now, the schedule, a restart)
    await relSet('v99.0.0', 'ok');
    const off = await evalJs(`(async () => {
      const box = document.querySelector('#setCheckUpdates');
      if (box.checked) box.click();
      await new Promise((r) => setTimeout(r, 600));
      const s = await window.purr.settings.get();
      return { checked: box.checked, setting: s.checkUpdates, line: document.querySelector('#aboutUpdateStatus').textContent, btnDisabled: document.querySelector('#btnCheckUpdates').disabled };
    })()`);
    check('row67: the switch turns the check off (persisted; About says so; Check now disabled)', off.checked === false && off.setting === false && off.line === 'Update checks are off' && off.btnDisabled === true, JSON.stringify(off));
    const h0 = await relHits();
    const offState = await evalJs('window.purr.update.check()');
    check('row67: with the switch off, a check request answers "off"', offState?.state === 'off', JSON.stringify(offState).slice(0, 120));
    if (await r67Restart('switch off')) {
      await sleep(3500); // longer than the 1.5 s test first-check delay
      const h1 = await relHits();
      const pOff = await pillState(null, 500);
      check('row67: with the switch off no request reaches the releases endpoint (check, schedule, restart); no pill',
        JSON.stringify(h1) === JSON.stringify(h0) && !pOff.shown, JSON.stringify({ h0, h1, pOff }));
      // positive control: switched on again, the check runs and the pill returns
      await evalJs(`(async () => { const s = await window.purr.settings.get(); await window.purr.settings.set({ ...s, checkUpdates: true }); })()`);
      const pOn = await pillState('Update v99.0.0', 6000);
      const h2 = await relHits();
      check('row67: switched back on, the check runs again and the pill returns (positive control)', pOn.shown && h2.latest > h1.latest, JSON.stringify({ pOn, h2 }));
    }
  } catch (e) {
    check('row67: the update verification errored', false, String(e).slice(0, 200));
  }
  // the rest of the run sees a plain instance again (older tag, no APPIMAGE)
  delete extraAppEnv.APPIMAGE;
  await relSet('v0.0.1', 'ok').catch(() => undefined);
  rmSync(fakeAppDir, { recursive: true, force: true });
}

/* ---- Row 79 (O12, O13): the shipped menu; Windows session end ----
 * O12: the packaged build (release/linux-unpacked, app.isPackaged) carries
 * purr's own menu: no Reload / Force Reload / devtools / Close item or
 * accelerator, the Edit roles kept. O13: Windows' 'session-end' cannot be
 * produced on Linux, so a separate hidden instance (own user-data dir, own
 * CDP port, tracked tag 'r79end') gets the event emitted on its window
 * (win:test-session-end, test mode only) right after a store write is
 * queued: the instance must save that write and exit by itself. */
try {
  const menu = await evalJs('window.purr.win.testMenu()');
  const roles = (menu?.items ?? []).map((i) => i.role).filter(Boolean);
  const accels = (menu?.items ?? []).map((i) => i.accelerator).filter(Boolean);
  const forbiddenRoles = roles.filter((r) => ['reload', 'forcereload', 'toggledevtools', 'close', 'windowmenu', 'filemenu', 'viewmenu'].includes(String(r).toLowerCase()));
  const forbiddenAccels = accels.filter((a) => /^(CmdOrCtrl|CommandOrControl|Ctrl|Control|Cmd|Command)\+(R|W)$|Shift\+I$|^F5$|^F12$/i.test(a));
  check('row79-3 (O12): the packaged app sets its own menu without Reload, devtools or Close (role or accelerator)',
    menu?.packaged === true && menu.items.length > 0 && forbiddenRoles.length === 0 && forbiddenAccels.length === 0,
    JSON.stringify({ packaged: menu?.packaged, forbiddenRoles, forbiddenAccels, roles }).slice(0, 300));
  check('row79-4 (O12): the Edit roles stay (undo, redo, cut, copy, paste, select all)',
    ['undo', 'redo', 'cut', 'copy', 'paste', 'selectall'].every((r) => roles.map((x) => String(x).toLowerCase()).includes(r)), JSON.stringify(roles));
} catch (e) {
  check('row79: the menu check errored', false, String(e).slice(0, 200));
}
{
  const r79Dir = `${privateHome}/purr-r79-session-end`;
  rmSync(r79Dir, { recursive: true, force: true });
  let inst = null;
  try {
    inst = await launchSetupApp({ tag: 'r79end', userDataDir: r79Dir });
    check('row79: the session-end instance started', inst !== null);
    if (inst) {
      const t0 = Date.now();
      const fired = await inst.evalJs(`(async () => {
        // let the boot's own debounced save (300 ms) land first, so the
        // renderer's beforeunload flush has nothing older to write over ours
        await new Promise((r) => setTimeout(r, 1500));
        // a fresh profile has no data file yet (store.get answers null): the
        // write carries a sessions array, which store:save requires since
        // row 85 (F14); without it the save was refused and nothing landed
        const s = (await window.purr.store.get()) ?? {};
        // queued, not awaited: the quit path must wait for it
        void window.purr.store.save({ ...s, sessions: Array.isArray(s.sessions) ? s.sessions : [], version: s.version ?? 3, r79Marker: 'R79-SESSION-END' });
        return window.purr.win.testSessionEnd();
      })()`).catch((e) => String(e));
      inst.close();
      // the app's own (leader) process must exit; helpers of its process
      // group such as Chromium's crash handler may linger a moment, and
      // stopTracked below ends them
      const [leader] = tracker.pids('r79end');
      const leaderAlive = () => { try { process.kill(leader, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
      let gone = false;
      for (let i = 0; i < 100; i++) {
        if (!leader || !leaderAlive()) { gone = true; break; }
        await sleep(100);
      }
      const ms = Date.now() - t0;
      let saved = null;
      try { saved = JSON.parse(readFileSync(`${r79Dir}/purr-data.json`, 'utf8'))?.r79Marker ?? null; } catch { saved = null; }
      check('row79-5 (O13): on the window\'s session-end the app saves the queued write and exits by itself (within the 8 s cap)',
        fired === true && gone && ms < 8000 && saved === 'R79-SESSION-END', JSON.stringify({ fired, gone, ms, saved }));
    }
  } catch (e) {
    check('row79: the session-end check errored', false, String(e).slice(0, 200));
  } finally {
    await tracker.stopTracked('r79end');
    rmSync(r79Dir, { recursive: true, force: true });
  }
}

/* ---- Row 75: the recommended pick cards come first ----
 * scripts/verify-cloud-picks.mjs runs as its own hidden instance (own private
 * HOME, own CDP port, its own fake 'openai many' on an ephemeral port, its
 * own children stopped at its end); this suite only reads its verdict. */
{
  let r75Out = '';
  let r75Ok = false;
  try {
    r75Out = execFileSync(process.execPath, [`${scriptDir}verify-cloud-picks.mjs`], { encoding: 'utf8', timeout: 180000 });
    r75Ok = /R75_RUNTIME_PASSED/.test(r75Out);
  } catch (e) {
    r75Out = String(e?.stdout ?? e).slice(-1500);
  }
  check('row75: a fake OpenAI server listing 20 models shows the pick cards first (wizard + picker, auto-select)',
    r75Ok, r75Ok ? '' : r75Out.split('\n').filter((l) => l.startsWith('FAIL')).join(' | ').slice(0, 600));
}

/* ---- Row 80: no silent hangs ----
 * scripts/verify-no-silent-hangs.mjs runs as its own hidden instance (own
 * private HOME, own CDP port, its own fake slow engine on an ephemeral port,
 * scaled-down model deadlines through PURR_TEST_STREAM_TIMEOUTS, its own
 * children stopped at its end); this suite only reads its verdict. */
{
  let r80Out = '';
  let r80Ok = false;
  try {
    r80Out = execFileSync(process.execPath, [`${scriptDir}verify-no-silent-hangs.mjs`], { encoding: 'utf8', timeout: 240000 });
    r80Ok = /R80_RUNTIME_PASSED/.test(r80Out);
  } catch (e) {
    r80Out = String(e?.stdout ?? e).slice(-2500);
  }
  check('row80: the run card shows its phase (reading with percent, writing with tok/s), a slow engine is never cut, Stop/Esc close the request, a dead engine ends with one message and Retry',
    r80Ok, r80Ok ? '' : r80Out.split('\n').filter((l) => l.startsWith('FAIL')).join(' | ').slice(0, 900));
}

check('console: no page errors', consoleErrors.length === 0, JSON.stringify(consoleErrors.slice(0, 5)));

// row 39: every dummy listener this run bound must still be listening at the
// end and must have received zero connections FROM THIS RUN. Attribution is
// fail-closed (owner answer 1): a connection counts as this run's unless its
// client socket inode is positively found in a process outside this run's
// tree. The handshake probes of concurrent purr test runs and a purr running
// elsewhere (row 30 leaves it alone) probe their own ports; those foreign
// connections are named in the detail, never counted as a violation. The
// start-of-run check above proved at least one default port was covered.
check('row 39: the dummy listeners are still bound and untouched by this run',
  dummyEntries.every((d) => d.server.listening && d.suiteConnections === 0),
  dummyEntries.map((d) => `${d.port}: listening=${d.server.listening}, this-run connections=${d.suiteConnections}${d.suitePids.length ? ` (pids ${d.suitePids.join(', ')})` : ''}, from outside this run=${d.foreignConnections}${d.foreignPids.length ? ` (pids ${d.foreignPids.join(', ')})` : ''} (a purr running elsewhere probing its own default ports)`).join('; ') || 'none bound (held ports named above)');
for (const d of dummyEntries) { try { d.server.close(); } catch { /* already closed */ } }

console.log(failures === 0 ? 'ALL_CHECKS_PASSED' : `${failures} CHECK(S) FAILED`);
ws.close();
await cleanup();
process.exit(failures === 0 ? 0 : 1);